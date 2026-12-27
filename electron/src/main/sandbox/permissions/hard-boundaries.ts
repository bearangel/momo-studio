import fs from 'node:fs';
import path from 'node:path';
import type { HardForbiddenHit } from './types';

export const HARD_SYSTEM_WRITE_DIRS_DARWIN: readonly string[] = ['/System', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/Library'];
export const HARD_SYSTEM_WRITE_DIRS_LINUX: readonly string[] = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot'];
export const HARD_SYSTEM_WRITE_REALLOW = '/usr/local';

export function nfcIfDarwin(s: string): string { return process.platform === 'darwin' ? s.normalize('NFC') : s; }
export function foldForCompare(s: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === 'darwin' ? s.normalize('NFC') : s;
  return platform === 'darwin' || platform === 'win32' ? normalized.toLowerCase() : normalized;
}
function credentialPaths(home: string, platform: NodeJS.Platform): string[] {
  const base = ['.ssh', '.gnupg', '.aws', '.config/gcloud', '.kube', '.netrc'].map((p) => path.join(home, p));
  if (platform === 'darwin') base.push(path.join(home, 'Library', 'Keychains'));
  return base;
}
export function hardCredentialPaths(home: string): string[] { return credentialPaths(home, process.platform); }
function canonical(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
function within(p: string, root: string): boolean { return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep); }
export function isHardForbiddenPath(raw: string, op: 'read' | 'write', ctx: { home: string; workspaceDir?: string; platform?: NodeJS.Platform }): HardForbiddenHit | null {
  const platform = ctx.platform ?? process.platform;
  const fold = (p: string) => foldForCompare(canonical(p), platform);
  const target = fold(raw);
  for (const entry of credentialPaths(ctx.home, platform)) if (within(target, fold(entry))) return { kind: 'credential', path: entry };
  if (op === 'write') {
    if (ctx.workspaceDir) {
      const project = path.join(canonical(ctx.workspaceDir), '.momo');
      if (within(target, fold(project))) return { kind: 'project_rules', path: project };
    }
    const systems = platform === 'darwin' ? HARD_SYSTEM_WRITE_DIRS_DARWIN : platform === 'linux' ? HARD_SYSTEM_WRITE_DIRS_LINUX : [];
    if (!within(target, fold(HARD_SYSTEM_WRITE_REALLOW))) {
      for (const entry of systems) {
        if (within(target, fold(entry)) || within(target, foldForCompare(path.resolve(entry), platform))) return { kind: 'system', path: entry };
      }
    }
  }
  return null;
}
