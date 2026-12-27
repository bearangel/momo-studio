import path from 'node:path';
import { canonicalPath } from './canonical-path';
import { foldForCompare, isHardForbiddenPath } from './hard-boundaries';
import { matchProtectedConfigAncestor, matchProtectedConfigEntry, type MatchedProtectedConfigEntry } from './protected-configs';
import { presetDefaults } from './presets';
import type { HardForbiddenHit, PermissionEffect, PermissionGrant, PermissionPreset, PermissionResource, PermissionRule, PermissionRulesDoc } from './types';

export interface PermissionEvalInput {
  resource: PermissionResource; preset: PermissionPreset; readonly?: boolean; networkDefault?: 'allow' | 'deny';
  sessionGrants?: PermissionGrant[]; workspaceGrants?: PermissionGrant[]; onceGrants?: PermissionGrant[];
  userRules?: PermissionRulesDoc; projectRules?: { trusted: boolean; doc: PermissionRulesDoc };
  home: string; workspaceDir?: string; workspaceProtectedPaths?: string[]; platform?: NodeJS.Platform;
}
export interface PermissionEvalResult { effect: PermissionEffect; reason: 'hard' | 'deny' | 'allow' | 'ask' | 'default'; hard?: HardForbiddenHit; matchedRule?: PermissionRule }
type Context = { home: string; workspaceDir?: string; platform?: NodeJS.Platform };
function resolved(p: string, ctx: Context): string {
  const expanded = p === '~' ? ctx.home : p.startsWith('~/') ? `${ctx.home}${path.sep}${p.slice(2)}` : path.isAbsolute(p) ? p : `${ctx.workspaceDir ?? ctx.home}${path.sep}${p}`;
  return canonicalPath(expanded);
}
function normalized(p: string, ctx: Context): string { return foldForCompare(resolved(p, ctx), ctx.platform); }
function inside(p: string, root: string): boolean { return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep); }
function pathMatches(pattern: string, target: string, match: 'exact' | 'subtree', ctx: Context): boolean {
  if (!pattern.includes('*')) {
    const p = normalized(pattern, ctx); const t = normalized(target, ctx);
    return match === 'subtree' ? inside(t, p) : t === p;
  }
  const marker = pattern.indexOf('*');
  const slash = pattern.lastIndexOf('/', marker);
  const prefix = normalized(slash < 0 ? '.' : pattern.slice(0, slash) || '/', ctx);
  const tail = foldForCompare(pattern.slice(slash + 1), ctx.platform);
  let re = '';
  for (let i = 0; i < tail.length; i++) {
    const ch = tail.charAt(i);
    if (ch === '*') {
      if (tail[i + 1] === '*') {
        if (tail[i + 2] === '/') { re += '(?:[^/]+/)*'; i += 2; }
        else { re += '.*'; i++; }
      } else re += '[^/]*';
    }
    else re += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  const separator = prefix.endsWith('/') ? '' : '/';
  const suffix = match === 'subtree' ? '(?:/.*)?' : '';
  return new RegExp(`^${prefix.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}${separator}${re}${suffix}$`).test(normalized(target, ctx));
}
// 命令匹配仅供提示与策略约束，变量展开、脚本等不会被解析，不是安全边界。
function shellWords(command: string): string[][] {
  const segments: string[][] = []; let words: string[] = []; let word = ''; let started = false;
  let quote: "'" | '"' | null = null; let escaped = false;
  const pushWord = () => { if (started) words.push(word); word = ''; started = false; };
  const pushSegment = () => { pushWord(); if (words.length) segments.push(words); words = []; };
  for (const ch of command) {
    if (escaped) { word += ch; started = true; escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; started = true; continue; }
    if (quote) { if (ch === quote) quote = null; else word += ch; started = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') { pushSegment(); continue; }
    if (/\s/.test(ch)) { pushWord(); continue; }
    word += ch; started = true;
  }
  if (escaped || quote) return [];
  pushSegment(); return segments;
}
function commandMatches(prefix: string, command: string, segment?: string[]): boolean {
  const parsed = shellWords(prefix); const expected = parsed.length === 1 ? parsed[0] : undefined;
  if (!expected?.length) return false;
  return (segment ? [segment] : shellWords(command)).some((words) => expected.length <= words.length && expected.every((word, i) => word === '*' || word === words[i]));
}
export function permissionRuleMatches(rule: PermissionRule, resource: PermissionResource, ctx: Context): boolean {
  if (rule.type === 'file' && (resource.kind === 'file_read' || resource.kind === 'file_write')) return rule.op === (resource.kind === 'file_read' ? 'read' : 'write') && pathMatches(rule.path, resource.path, rule.match ?? 'exact', ctx);
  if (rule.type === 'external_directory' && resource.kind === 'external_directory') return (!rule.op || !resource.op || rule.op === resource.op) && pathMatches(rule.path, resource.path, 'subtree', ctx);
  if (rule.type === 'command' && resource.kind === 'command') return commandMatches(rule.prefix, resource.command);
  if (rule.type === 'network' && resource.kind === 'network') {
    const host = resource.host.toLowerCase(); const pattern = rule.host.toLowerCase();
    return (rule.port === undefined || rule.port === resource.port) && (pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1 : host === pattern);
  }
  return rule.type === 'open_external' && resource.kind === 'open_external';
}
function grantMatches(grant: PermissionGrant, resource: PermissionResource, ctx: Context, segment?: string[]): boolean {
  const g = grant.resource;
  if ((g.kind === 'file_read' || g.kind === 'file_write' || g.kind === 'external_directory') && resource.kind === g.kind) return pathMatches(g.path, resource.path, grant.match ?? (g.kind === 'external_directory' ? 'subtree' : 'exact'), ctx) && (g.kind !== 'external_directory' || resource.kind !== 'external_directory' || !g.op || !resource.op || g.op === resource.op);
  if (g.kind === 'command' && resource.kind === 'command') return commandMatches(g.command, resource.command, segment);
  if (g.kind === 'network' && resource.kind === 'network') return g.host.toLowerCase() === resource.host.toLowerCase() && (g.port === undefined || g.port === resource.port);
  return g.kind === 'open_external' && resource.kind === 'open_external';
}

/**
 * 受保护配置独立于更宽的允许（设计 2026-12-26 §7.4；评审 Important 2）：对受保护目标，只有把授权
 * 锚定在条目自身或条目之内的 allow 才算数——宽路径（~、~/.config、~/Library、工作空间根、/）不自动
 * 放开受保护条目。glob 保守判：取通配符前的目录前缀，必须落在条目内。
 */
function allowPathAnchoredInEntry(pattern: string, entry: MatchedProtectedConfigEntry, ctx: Context): boolean {
  const entryFold = foldForCompare(entry.canonical, ctx.platform);
  const entryPrefix = entryFold.endsWith(path.sep) ? entryFold : `${entryFold}${path.sep}`;
  const withinEntry = (folded: string): boolean => entry.match === 'exact'
    ? folded === entryFold
    : folded === entryFold || folded.startsWith(entryPrefix);
  if (!pattern.includes('*')) return withinEntry(normalized(pattern, ctx));
  const marker = pattern.indexOf('*');
  const slash = pattern.lastIndexOf('/', marker);
  const prefixRaw = slash < 0 ? '.' : pattern.slice(0, slash) || '/';
  return withinEntry(normalized(prefixRaw, ctx));
}
function ruleAnchorsProtected(rule: PermissionRule, entry: MatchedProtectedConfigEntry, ctx: Context): boolean {
  if (rule.type !== 'file') return false;
  return allowPathAnchoredInEntry(rule.path, entry, ctx);
}
function grantAnchorsProtected(grant: PermissionGrant, entry: MatchedProtectedConfigEntry, ctx: Context): boolean {
  if (grant.resource.kind !== 'file_write') return false;
  return allowPathAnchoredInEntry(grant.resource.path, entry, ctx);
}
function evaluate(input: PermissionEvalInput, segment?: string[]): PermissionEvalResult {
  let { resource } = input; const { preset } = input; const ctx: Context = input;
  if (resource.kind === 'command' && (!resource.command.trim() || resource.command.includes('\0'))) return { effect: 'deny', reason: 'deny' };
  if (resource.kind === 'network' && (!resource.host.trim() || resource.host.includes('\0') || (resource.port !== undefined && (!Number.isInteger(resource.port) || resource.port < 1 || resource.port > 65535)))) return { effect: 'deny', reason: 'deny' };
  if ((resource.kind === 'file_read' || resource.kind === 'file_write' || resource.kind === 'external_directory') && (!resource.path.trim() || resource.path.includes('\0'))) return { effect: 'deny', reason: 'deny' };
  let protectedEntry: MatchedProtectedConfigEntry | null = null;
  if (resource.kind === 'file_read' || resource.kind === 'file_write' || resource.kind === 'external_directory') {
    resource = { ...resource, path: resolved(resource.path, ctx) };
    const writeOp = resource.kind === 'file_write' || (resource.kind === 'external_directory' && resource.op !== 'read');
    const hard = isHardForbiddenPath(resource.path, resource.kind === 'file_read' ? 'read' : writeOp ? 'write' : 'read', ctx);
    if (hard) return { effect: 'deny', reason: 'hard', hard };
    // 受保护配置祖先 / 根目录（硬边界，仅写）：精确命中即拒绝——不可审批、不落受保护默认 ask
    if (writeOp) {
      const ancestor = matchProtectedConfigAncestor(resource.path, input.home, ctx.platform);
      if (ancestor !== null) return { effect: 'deny', reason: 'hard', hard: { kind: 'system', path: ancestor } };
    }
    if (input.workspaceDir && writeOp) {
      const projectRulesPath = path.join(input.workspaceDir, '.momo');
      if (inside(normalized(projectRulesPath, ctx), normalized(resource.path, ctx))) {
        return { effect: 'deny', reason: 'hard', hard: { kind: 'project_rules', path: projectRulesPath } };
      }
    }
    if (resource.kind === 'file_write') {
      protectedEntry = matchProtectedConfigEntry(resource.path, input.home, input.workspaceProtectedPaths, ctx.platform);
    }
  }
  const rules = [...(input.userRules?.rules ?? []), ...(input.projectRules?.doc.rules ?? []).filter((r) => input.projectRules?.trusted || r.effect !== 'allow')].filter((r) => segment && r.type === 'command' && resource.kind === 'command' ? commandMatches(r.prefix, resource.command, segment) : permissionRuleMatches(r, resource, ctx));
  const deny = rules.find((r) => r.effect === 'deny');
  if (deny) return { effect: 'deny', reason: 'deny', matchedRule: deny };
  const allow = rules.find((r) => r.effect === 'allow' && (protectedEntry === null || ruleAnchorsProtected(r, protectedEntry, ctx)));
  const grantAllow = [...(input.sessionGrants ?? []), ...(input.workspaceGrants ?? []), ...(input.onceGrants ?? [])].some((g) => grantMatches(g, resource, ctx, segment) && (protectedEntry === null || grantAnchorsProtected(g, protectedEntry, ctx)));
  if (allow || grantAllow) return { effect: 'allow', reason: 'allow', ...(allow ? { matchedRule: allow } : {}) };
  const ask = rules.find((r) => r.effect === 'ask');
  const transform = (effect: PermissionEffect): PermissionEffect => effect === 'ask' ? input.readonly ? 'deny' : preset === 'full-allow' ? 'allow' : 'ask' : effect;
  if (ask) return { effect: transform('ask'), reason: 'ask', matchedRule: ask };
  let effect = presetDefaults(preset)[resource.kind];
  if (resource.kind === 'network' && preset !== 'read-only' && input.networkDefault) effect = input.networkDefault;
  if (resource.kind === 'file_write' || resource.kind === 'file_read') {
    const target = normalized(resource.path, ctx);
    if (input.workspaceDir && inside(target, normalized(input.workspaceDir, ctx)) && preset !== 'read-only') effect = 'allow';
    if (resource.kind === 'file_write' && protectedEntry !== null) effect = preset === 'read-only' ? 'deny' : preset === 'full-allow' ? 'allow' : 'ask';
  }
  effect = input.userRules?.defaults?.[resource.kind] ?? effect;
  const project = input.projectRules?.doc.defaults?.[resource.kind];
  const severity = { allow: 0, ask: 1, deny: 2 };
  if (project && severity[project] > severity[effect]) effect = project;
  return { effect: transform(effect), reason: 'default' };
}
export function evaluatePermission(input: PermissionEvalInput): PermissionEvalResult {
  try {
    if (input.resource.kind !== 'command') return evaluate(input);
    if (input.resource.command.includes('\0')) return { effect: 'deny', reason: 'deny' };
    const segments = shellWords(input.resource.command);
    if (!segments.length) return { effect: 'deny', reason: 'deny' };
    const results = segments.map((segment) => evaluate(input, segment));
    return results.find((result) => result.effect === 'deny') ?? results.find((result) => result.effect === 'ask') ?? results[0]!;
  } catch { return { effect: 'deny', reason: 'deny' }; }
}
