// electron/src/main/sandbox/permissions/denial-classifier.ts
// 沙箱拒绝分类器（设计 2026-12-26 §6.4）：单一判定点，子进程收尾与主进程迟到兜底共用。
// 顺序：只对沙箱化 tag 生效（seatbelt/* / bwrap/*，非 unsandboxed:*）→ 先判非写拒绝
// （信号 / 进程查询 / setuid / Apple Events / 无写语义证据）→ 提取路径 → 硬边界 →
// 受保护配置（目标为条目自身）→ 祖先结构性保护 → 普通越界最近存在目录；full-disk /
// read-only 不把普通写拒绝当 approvable。零 electron 依赖、纯函数。
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath } from './canonical-path';
import { foldForCompare, isHardForbiddenPath, nfcIfDarwin } from './hard-boundaries';
import {
  autostartProtectedAncestorDirs,
  protectedConfigEntries,
  resolveWorkspaceGitProtectedPaths,
} from './protected-configs';
import type { HardForbiddenHit, PermissionPathTarget } from './types';

export interface DenialContext {
  tag: string;
  command: string;
  stderr: string;
  stdout: string;
  cwd?: string;
  home: string;
  workspaceDir?: string;
  writeScope?: 'confined' | 'full-disk' | 'read-only';
}

export type SandboxDenial =
  | { kind: 'none' }
  | { kind: 'not-write' }
  | { kind: 'hard-forbidden'; target: string; hard: HardForbiddenHit }
  | { kind: 'approvable'; targets: PermissionPathTarget[] };

/** 写拒绝签名（合并扫描 stderr+stdout——cargo 家族错误打 stdout，实录教训） */
const WRITE_DENY_SIGNATURES: readonly RegExp[] = [
  /EPERM/i,
  /Operation not permitted/i,
  /Permission denied/i,
  /Read-only file system/i,
];

/** 沙箱化 tag 前缀（seatbelt/bwrap；win/plain/unsandboxed 不检） */
const SANDBOXED_TAG = /^(?:seatbelt|bwrap)\//;

/** full-disk 写域 tag 段（sandbox/index.ts 的 /fdw 后缀） */
const FULL_DISK_TAG = /\/fdw(?:\/|$)/;

/** 路径 token：绝对路径（负向后顾防 ~/x、URL、变量拼接形态误吞） */
const PATH_TOKEN = /(?<![\w~])(\/[^\s'"`:,;|<>()[\]]+)/g;

/**
 * 工具错误行 `<path>: <errno 文案>` 的路径捕获（相对/绝对皆可；取 errno 冒号前
 * 紧邻 token，兼容 sed 的 `couldn't open temporary file <path>: <errno>` 多词形态）。
 * errno 词后面紧跟冒号的不是这种形态（Node 的 `Error: EPERM: operation not permitted, open ...`
 * 是 `<词>: <错误码>: <说明>`——不排除会把 `Error` 当路径按 cwd 归一；路径交给后面的
 * 绝对路径 token 提取）。
 */
const UTILITY_ERROR_PATH =
  /(?:^|\s)([^\s:]+):\s*(?:Operation not permitted|Permission denied|Read-only file system|EPERM)(?!:)/;

/** 只从「错误相关行」提路径：签名/失败动词所在行 */
const ERROR_LINE = /(error|caused by|failed|cannot|denied|not permitted|permission|read-only)/i;

/**
 * 永不接受为授权目录的系统根（精确命中；子路径不受限——/opt/homebrew 合法）。
 * 错误行里的工具路径（/usr/bin/cc 等）上溯会到这些根——拒绝展示。
 */
export const SYSTEM_ROOT_DENYLIST: ReadonlySet<string> = new Set([
  '/', '/bin', '/sbin', '/etc', '/var', '/usr', '/usr/bin', '/usr/sbin', '/usr/lib',
  '/opt', '/System', '/Library', '/private/etc', '/private/var',
]);

/** 归一目标是否命中系统根拒绝清单（供权限闸普通越界归一复用） */
export function isSystemRootDeniedPath(raw: string): boolean {
  return SYSTEM_ROOT_DENYLIST.has(safeCanonical(raw));
}

/** shell 工具错误前缀（`/bin/bash: line 0: ` 等形态；只用于剥掉壳前缀再认程序名） */
const SHELL_PREFIX = '(?:(?:\\S*\\/)?(?:ba|z|k|tc|da|fi)?sh:\\s*(?:line \\d+:\\s*)?)?(?:line \\d+:\\s*)?';

/** 非写拒绝：信号 / 进程查询 / setuid / Apple Events（有些形态没有 EPERM 字面） */
const NON_WRITE_UNSIGNED_PATTERNS: readonly RegExp[] = [
  /forbidden-exec-sugid/i,
  /forbidden-launchd-operation/i,
  /Not authorized to send Apple events/i,
  /errAEEventNotPermitted/i,
  /execution error:[^\n]*Apple events/i,
];

const NON_WRITE_SIGNED_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:${SHELL_PREFIX})?(?:\\S*\\/)?osascript:\\s[^\\n]*`, 'im'),
  new RegExp(`^(?:${SHELL_PREFIX})?(?:\\S*\\/)?(?:ps|sudo|top|su|crontab|traceroute|launchctl):\\s[^\\n]*`, 'im'),
  new RegExp(`^(?:${SHELL_PREFIX})?(?:\\S*\\/)?kill:\\s(?:\\(\\d+\\)\\s*-\\s*)?[^\\n]*(?:Operation not permitted|Permission denied|EPERM)`, 'im'),
];

/** 写语义线索词（用于区分裸 EPERM 与真实写拒绝） */
const WRITE_EVIDENCE_WORD =
  /\b(?:write|writ(?:e|es|ing)|created?|mkdir|rename|unlink|remove|rm|rmdir|copy|cp|mv|move|touch|append|truncate|install|tee|chmod|chown|utimensat|xattr|sed|save|edit|patch|upload|download|redirect|open)\b/i;

/** 设置 / 信号类可执行名（命令文本兜底判定用） */
const NON_WRITE_COMMANDS = new Set(['ps', 'sudo', 'top', 'su', 'crontab', 'traceroute', 'launchctl', 'osascript', 'kill']);

function safeCanonical(p: string): string {
  try {
    return canonicalPath(p);
  } catch {
    return path.resolve(p);
  }
}

function hasSignature(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return WRITE_DENY_SIGNATURES.some((re) => re.test(combined));
}

/** 沙箱化 tag 下输出命中写拒绝签名（供调用方区分「无拒绝」与「写拒绝但无目标」） */
export function hasSandboxDenialOutput(tag: string, stderr: string, stdout = ''): boolean {
  if (!SANDBOXED_TAG.test(tag)) return false;
  return hasSignature(stderr, stdout);
}

/**
 * 提取被拦路径（最多 3 条）。cwd 提供时，相对路径按 cwd 归一为绝对路径；
 * 缺省时相对 token 跳过。`~` 前缀保留原样，交调用方按 home 展开。
 */
export function extractDenialPaths(
  command: string,
  stderr: string,
  stdout = '',
  cwd?: string,
): string[] {
  const combined = `${stderr}\n${stdout}`;
  if (!WRITE_DENY_SIGNATURES.some((re) => re.test(combined))) return [];
  const out: string[] = [];
  const resolveToken = (raw: string): string | null => {
    if (raw === '~' || raw.startsWith('~/')) return raw;
    if (raw.startsWith('/')) return raw;
    if (cwd !== undefined && raw.length > 0 && !raw.startsWith('-')) {
      return path.resolve(cwd, raw);
    }
    return null;
  };
  const collect = (text: string): void => {
    for (const line of text.split('\n')) {
      // 剥掉 shell 错误前缀（`/bin/bash: ` / `bash: line 0: `）再提路径：壳可执行文件本身
      // 不是被拦目标（旧逻辑靠系统根拒绝清单吞掉，现在硬边界会把它认成 /bin 系统目录）
      const body = line.replace(/^(?:\/bin\/)?(?:ba|z|k|tc|da|fi)?sh:\s*(?:line \d+:\s*)?/i, '');
      if (!ERROR_LINE.test(body)) continue;
      const utilMatch = UTILITY_ERROR_PATH.exec(body);
      if (utilMatch !== null && utilMatch[1] !== undefined) {
        const resolved = resolveToken(utilMatch[1]);
        if (resolved !== null && !out.includes(resolved)) out.push(resolved);
        if (out.length >= 3) return;
      }
      for (const m of body.matchAll(PATH_TOKEN)) {
        const p = m[1];
        if (p === undefined) continue;
        if (!out.includes(p)) out.push(p);
        if (out.length >= 3) return;
      }
    }
  };
  collect(stderr);
  collect(stdout);
  // 命令参数兜底（写命令目标）：仅当输出里一条路径都提不到时才看命令文本——
  // 输出里已有路径时再扫命令会把回显式错误里的壳前缀 / 重复目标带进来。
  if (out.length === 0) collect(command);
  return out.slice(0, 3);
}

function expandPath(raw: string, ctx: { home: string; cwd?: string }): string | null {
  if (raw === '~') return ctx.home;
  if (raw.startsWith('~/')) return path.join(ctx.home, raw.slice(2));
  if (path.isAbsolute(raw)) return raw;
  if (ctx.cwd !== undefined && raw.length > 0 && !raw.startsWith('-')) return path.resolve(ctx.cwd, raw);
  return null;
}

function homeVariants(home: string): string[] {
  const canonical = safeCanonical(home);
  return canonical === home ? [home] : [home, canonical];
}

/**
 * 旧 splitProtectedPaths 语义（受保护清单命中判定，保留给 policy.ts 同步锁与过渡消费方）：
 * 精确等于条目 / 在条目之下 / 是条目的真祖先（词法消解 + Unicode 归一化，只用于比较）。
 */
export function splitProtectedPaths(
  paths: string[],
  protectedPaths: readonly string[],
): { others: string[]; protectedHit: boolean } {
  const protectedFolded = protectedPaths.map((x) => nfcIfDarwin(path.resolve(x)));
  const others: string[] = [];
  let protectedHit = false;
  for (const p of paths) {
    const folded = nfcIfDarwin(path.resolve(p));
    const hit = protectedFolded.some(
      (x) => folded === x || folded.startsWith(`${x}/`) || x.startsWith(`${folded}/`),
    );
    if (hit) protectedHit = true;
    else others.push(p);
  }
  return { others, protectedHit };
}

/**
 * 普通越界归一（旧 normalizeGrantDirs 语义）：HOME 下归并到 HOME 第一级；非 HOME 取最近
 * 存在目录；系统根拒绝清单过滤；realpath 优先保证「显示即所授」。最多 3 条。
 */
export function normalizeOrdinaryGrantDirs(paths: string[], home: string): string[] {
  const out: string[] = [];
  const homes = homeVariants(home).map((h) => path.resolve(h));
  const canonicalHomes = homeVariants(home).map((h) => safeCanonical(h));
  for (const raw of paths) {
    let dir: string | null = null;
    let matchedHome = false;
    for (const h of homes) {
      if (raw.startsWith(`${h}/`)) {
        const firstSeg = raw.slice(h.length + 1).split('/')[0];
        if (firstSeg !== undefined && firstSeg.length > 0) {
          dir = path.join(h, firstSeg);
          matchedHome = true;
        }
        break;
      }
    }
    if (!matchedHome) {
      for (const h of canonicalHomes) {
        if (raw.startsWith(`${h}/`)) {
          const firstSeg = raw.slice(h.length + 1).split('/')[0];
          if (firstSeg !== undefined && firstSeg.length > 0) {
            dir = path.join(h, firstSeg);
            matchedHome = true;
          }
          break;
        }
      }
    }
    if (!matchedHome) {
      let cur = path.resolve(raw);
      while (cur !== '/' && cur !== '') {
        try {
          const st = fs.statSync(cur);
          if (st.isDirectory()) {
            dir = cur;
            break;
          }
        } catch {
          // 不存在 → 继续上溯
        }
        const next = path.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
    if (dir === null || dir === '') continue;
    const normalized = safeCanonical(dir);
    if (SYSTEM_ROOT_DENYLIST.has(normalized)) continue;
    if (!out.includes(normalized)) out.push(normalized);
    if (out.length >= 3) break;
  }
  return out;
}

interface ProtectedEntryCanonical {
  path: string;
  canonical: string;
  match: 'exact' | 'subtree';
}

function isNonWriteDenial(stderr: string, stdout: string, command: string, signed: boolean): boolean {
  const combined = `${stderr}\n${stdout}`;
  if (NON_WRITE_UNSIGNED_PATTERNS.some((re) => re.test(combined))) return true;
  if (signed && NON_WRITE_SIGNED_PATTERNS.some((re) => re.test(combined))) return true;
  if (!signed) return false;
  // 命令本身是进程 / 信号 / Apple Events 类程序且输出只有 EPERM 类签名：按非写拒绝处理
  const firstWord = command.trim().split(/\s+/)[0] ?? '';
  const base = path.basename(firstWord.replace(/^['"]|['"]$/g, ''));
  if (NON_WRITE_COMMANDS.has(base) && extractDenialPaths(command, stderr, stdout, undefined).length === 0) {
    return true;
  }
  return false;
}

function matchProtectedEntry(
  canonical: string,
  entries: readonly ProtectedEntryCanonical[],
  platform: NodeJS.Platform,
): ProtectedEntryCanonical | undefined {
  const folded = foldForCompare(canonical, platform);
  for (const entry of entries) {
    const root = foldForCompare(entry.canonical, platform);
    if (folded === root) return entry;
    if (entry.match === 'subtree' && folded.startsWith(`${root}${path.sep}`)) return entry;
  }
  return undefined;
}

function isProtectedAncestor(
  canonical: string,
  ancestorDirs: readonly string[],
  autostartEntries: readonly ProtectedEntryCanonical[],
  platform: NodeJS.Platform,
): boolean {
  const folded = foldForCompare(canonical, platform);
  if (ancestorDirs.some((dir) => foldForCompare(dir, platform) === folded)) return true;
  const prefix = folded.endsWith(path.sep) ? folded : `${folded}${path.sep}`;
  return autostartEntries.some((entry) => {
    const root = foldForCompare(entry.canonical, platform);
    return root !== folded && root.startsWith(prefix);
  });
}

export function classifySandboxDenial(input: DenialContext): SandboxDenial {
  if (!SANDBOXED_TAG.test(input.tag)) return { kind: 'none' };
  const { stderr, stdout, command, home } = input;
  const combined = `${stderr}\n${stdout}`;
  const signed = hasSignature(stderr, stdout);
  if (isNonWriteDenial(stderr, stdout, command, signed)) return { kind: 'not-write' };
  if (!signed) return { kind: 'none' };

  const extracted = extractDenialPaths(command, stderr, stdout, input.cwd);
  const errorLines = combined.split('\n').filter((line) => ERROR_LINE.test(line));
  const writeEvidence =
    /Read-only file system/i.test(combined) ||
    extracted.length > 0 ||
    [...errorLines, command].some((text) => WRITE_EVIDENCE_WORD.test(text));
  if (!writeEvidence) return { kind: 'not-write' };
  if (extracted.length === 0) return { kind: 'none' };

  const platform = process.platform;
  const homeVars = homeVariants(home);
  const canonicalHome = safeCanonical(home);
  const canonicalWorkspace = input.workspaceDir !== undefined ? safeCanonical(input.workspaceDir) : undefined;
  const resolved: string[] = [];
  for (const raw of extracted) {
    const expanded = expandPath(raw, { home, cwd: input.cwd });
    if (expanded !== null) resolved.push(expanded);
  }
  if (resolved.length === 0) return { kind: 'none' };

  // 硬边界优先（凭据 / 系统目录 / 项目规则目录）
  for (const target of resolved) {
    const canonical = safeCanonical(target);
    const hard = isHardForbiddenPath(canonical, 'write', {
      home: canonicalHome,
      workspaceDir: canonicalWorkspace,
    });
    if (hard !== null) return { kind: 'hard-forbidden', target: canonical, hard };
  }

  // 受保护配置条目（受保护但可审批）：目标为条目自身，绝不归并到 HOME 或工作空间根
  let workspaceProtected: string[] = [];
  if (canonicalWorkspace !== undefined && fs.existsSync(path.join(canonicalWorkspace, '.git'))) {
    try {
      workspaceProtected = resolveWorkspaceGitProtectedPaths(canonicalWorkspace);
    } catch {
      workspaceProtected = [];
    }
  }
  const entries: ProtectedEntryCanonical[] = [];
  const seenEntries = new Set<string>();
  for (const h of homeVars) {
    for (const entry of protectedConfigEntries(h, workspaceProtected)) {
      const canonical = safeCanonical(entry.path);
      const key = foldForCompare(canonical, platform);
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      entries.push({ path: entry.path, canonical, match: entry.match });
    }
  }
  const autostartEntries: ProtectedEntryCanonical[] = [];
  for (const h of homeVars) {
    for (const entry of protectedConfigEntries(h, [])) {
      const canonical = safeCanonical(entry.path);
      autostartEntries.push({ path: entry.path, canonical, match: entry.match });
    }
  }
  const ancestorDirs = homeVars.flatMap((h) => autostartProtectedAncestorDirs(h).map((dir) => safeCanonical(dir)));

  const targets: PermissionPathTarget[] = [];
  const addTarget = (target: PermissionPathTarget): void => {
    if (targets.length >= 3) return;
    if (targets.some((t) => t.canonical === target.canonical && t.match === target.match)) return;
    targets.push(target);
  };
  const ordinaryRaw: string[] = [];

  for (const target of resolved) {
    const canonical = safeCanonical(target);
    const entry = matchProtectedEntry(canonical, entries, platform);
    if (entry !== undefined) {
      addTarget({ display: entry.path, canonical: entry.canonical, match: entry.match });
      continue;
    }
    if (isProtectedAncestor(canonical, ancestorDirs, autostartEntries, platform)) {
      // 祖先结构性保护属硬边界：不外泄为可授权目标
      return {
        kind: 'hard-forbidden',
        target: canonical,
        hard: { kind: 'system', path: canonical },
      };
    }
    ordinaryRaw.push(target);
  }

  const scope = input.writeScope ?? (FULL_DISK_TAG.test(input.tag) ? 'full-disk' : 'confined');
  if (scope === 'confined' && ordinaryRaw.length > 0) {
    for (const dir of normalizeOrdinaryGrantDirs(ordinaryRaw, home)) {
      addTarget({ display: dir, canonical: dir, match: 'subtree' });
    }
  }

  return targets.length > 0 ? { kind: 'approvable', targets } : { kind: 'none' };
}
