import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { foldForCompare } from './hard-boundaries';
import { canonicalPath } from './canonical-path';

export interface ProtectedConfigEntry { path: string; match: 'exact' | 'subtree' }
export function autostartProtectedPaths(home: string): string[] {
  return [
    'Library/LaunchAgents', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout',
    '.bashrc', '.bash_profile', '.bash_login', '.profile', '.kshrc', '.tcshrc', '.cshrc', '.login',
    '.config/fish/config.fish', '.config/fish/conf.d', '.config/fish/functions', '.config/fish/completions',
    '.curlrc', '.inputrc', '.xonshrc', '.config/nushell',
  ].map((p) => path.join(home, ...p.split('/')));
}
export function autostartProtectedAncestorDirs(home: string): string[] {
  const base = path.resolve(home);
  const basePrefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  const seen = new Set<string>();
  const byDepth = new Map<number, string[]>();
  for (const entry of autostartProtectedPaths(home)) {
    if (!entry.startsWith(basePrefix)) continue;
    let cur = path.dirname(entry);
    for (;;) {
      if (!seen.has(cur)) {
        seen.add(cur);
        const depth = cur.split(path.sep).filter((seg) => seg.length > 0).length;
        const bucket = byDepth.get(depth);
        if (bucket !== undefined) bucket.push(cur); else byDepth.set(depth, [cur]);
      }
      if (cur === base) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return [...byDepth.entries()].sort(([a], [b]) => a - b).flatMap(([, dirs]) => dirs);
}
export function protectedConfigEntries(home: string, workspaceProtectedPaths: string[] = []): ProtectedConfigEntry[] {
  const dirs = new Set(['Library/LaunchAgents', '.config/fish/conf.d', '.config/fish/functions', '.config/fish/completions', '.config/nushell'].map((p) => path.join(home, ...p.split('/'))));
  return [
    ...autostartProtectedPaths(home).map((p): ProtectedConfigEntry => ({ path: p, match: dirs.has(p) ? 'subtree' : 'exact' })),
    { path: path.join(home, '.gitconfig'), match: 'exact' },
    ...workspaceProtectedPaths.map((p): ProtectedConfigEntry => ({ path: p, match: workspaceMatch(p) })),
  ];
}
function workspaceMatch(p: string): 'exact' | 'subtree' {
  try { return fs.statSync(p).isDirectory() ? 'subtree' : 'exact'; } catch {
    // 路径不存在或不可访问时无法区分用途，保守保护整棵子树。
    return 'subtree';
  }
}
export interface MatchedProtectedConfigEntry { path: string; canonical: string; match: 'exact' | 'subtree' }
/** 安全规范路径：循环链接 / 异常退化 path.resolve，不抛到调用方 */
function safeCanonical(p: string): string {
  try { return canonicalPath(p); } catch { return path.resolve(p); }
}
function homeVariantsOf(home: string): string[] {
  const realHome = safeCanonical(home);
  return realHome === home ? [home] : [home, realHome];
}
/**
 * 受保护配置的祖先 / 根目录硬边界（设计 2026-12-26 §6.2 / §6.6）：autostartProtectedAncestorDirs(home)
 * 的规范路径 + 文件系统根 `/`（规范 / 折叠比对，**精确相等**匹配——不做 subtree）。这些路径对文件工具
 * 是硬边界（不可审批、不弹卡）：删 / 改名 / 建目录落在这里会端走整组受保护条目。
 */
export function protectedConfigAncestorPaths(home: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    const canonical = safeCanonical(p);
    const key = foldForCompare(canonical);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(canonical);
  };
  for (const h of homeVariantsOf(home)) {
    for (const dir of autostartProtectedAncestorDirs(h)) add(dir);
  }
  add('/');
  return out;
}
/** 目标规范路径是否精确命中受保护配置祖先 / 根目录；命中返回该祖先的规范路径 */
export function matchProtectedConfigAncestor(
  raw: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const target = foldForCompare(safeCanonical(raw), platform);
  for (const ancestor of protectedConfigAncestorPaths(home)) {
    if (foldForCompare(ancestor, platform) === target) return ancestor;
  }
  return null;
}
/** 命中受保护条目的正向匹配（target 落在条目自身 / subtree 子树内）；返回条目自身规范路径与 match */
export function matchProtectedConfigEntry(
  raw: string,
  home: string,
  workspaceProtectedPaths: string[] = [],
  platform: NodeJS.Platform = process.platform,
): MatchedProtectedConfigEntry | null {
  const target = foldForCompare(safeCanonical(raw), platform);
  const realHome = safeCanonical(home);
  const homes = realHome === home ? [home] : [home, realHome];
  for (const h of homes) {
    for (const entry of protectedConfigEntries(h, workspaceProtectedPaths)) {
      const entryCanonical = safeCanonical(entry.path);
      const root = foldForCompare(entryCanonical, platform);
      const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
      if (target === root || (entry.match === 'subtree' && target.startsWith(prefix))) {
        return { path: entry.path, canonical: entryCanonical, match: entry.match };
      }
    }
  }
  return null;
}
/**
 * 是否命中受保护配置（正向 + 仅 home 自启动条目的反向祖先）。
 * - 正向：条目自身或 subtree 条目之下（含 workspaceProtectedPaths 条目与 ~/.gitconfig）；
 * - 反向：只限 home 自启动条目（autostartProtectedPaths）——`workspaceProtectedPaths` **不参与反向**，
 *   否则 git 仓库的工作空间根会被当成 `.git/hooks` 的祖先误判成受保护（评审 Critical 1）。
 */
export function isProtectedConfigPath(raw: string, home: string, workspaceProtectedPaths: string[] = []): boolean {
  const p = foldForCompare(safeCanonical(raw));
  const pPrefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return homeVariantsOf(home).some((h) => {
    const forward = protectedConfigEntries(h, workspaceProtectedPaths).some((entry) => {
      const x = foldForCompare(safeCanonical(entry.path));
      const prefix = x.endsWith(path.sep) ? x : `${x}${path.sep}`;
      return p === x || (entry.match === 'subtree' && p.startsWith(prefix));
    });
    if (forward) return true;
    return autostartProtectedPaths(h).some((entry) => {
      const x = foldForCompare(safeCanonical(entry));
      return x !== p && x.startsWith(pPrefix);
    });
  });
}
export function resolveWorkspaceGitProtectedPaths(workspaceDir: string): string[] {
  const result: string[] = [];
  for (const item of ['hooks', 'config']) {
    const run = spawnSync('git', ['-C', workspaceDir, 'rev-parse', '--git-path', item], { encoding: 'utf8', timeout: 1000, windowsHide: true });
    if (run.status !== 0 || !run.stdout.trim()) return [];
    result.push(canonicalPath(path.resolve(canonicalPath(workspaceDir), run.stdout.trim())));
  }
  return result;
}
