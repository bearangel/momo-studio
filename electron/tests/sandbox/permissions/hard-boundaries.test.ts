import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hardCredentialPaths, isHardForbiddenPath, HARD_SYSTEM_WRITE_DIRS_DARWIN, HARD_SYSTEM_WRITE_DIRS_LINUX, HARD_SYSTEM_WRITE_REALLOW } from '../../../src/main/sandbox/permissions/hard-boundaries';

describe('权限硬边界', () => {
  const ctx = { home: '/Users/test', workspaceDir: '/work/project', platform: 'darwin' as const };
  it('凭据读写均不可用，文件与目录都受保护', () => {
    for (const op of ['read', 'write'] as const) {
      expect(isHardForbiddenPath('/Users/test/.ssh/id', op, ctx)?.kind).toBe('credential');
      expect(isHardForbiddenPath('/Users/test/.netrc', op, ctx)?.kind).toBe('credential');
    }
    expect(hardCredentialPaths(ctx.home)).toContain(path.join(ctx.home, '.netrc'));
    expect(isHardForbiddenPath('/Users/test/Library/Keychains/a', 'read', { ...ctx, platform: 'linux' })).toBeNull();
  });
  it('系统目录仅拒写并保留 usr local 例外', () => {
    expect(HARD_SYSTEM_WRITE_DIRS_DARWIN).toEqual(['/System', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/Library']);
    expect(HARD_SYSTEM_WRITE_DIRS_LINUX).toEqual(['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot']);
    expect(HARD_SYSTEM_WRITE_REALLOW).toBe('/usr/local');
    for (const p of ['/System/x', '/usr/bin/x', '/etc/x', '/SYSTEM/X']) expect(isHardForbiddenPath(p, 'write', ctx)?.kind).toBe('system');
    for (const p of ['/usr/local', '/usr/local/bin/x', '/Users/test/Library/x']) expect(isHardForbiddenPath(p, 'write', ctx)).toBeNull();
    expect(isHardForbiddenPath('/System/x', 'read', ctx)).toBeNull();
  });
  it('项目规则自身及子树只拒写，并按平台归一 Unicode', () => {
    for (const p of ['/work/project/.momo', '/work/project/.momo/permissions.json']) expect(isHardForbiddenPath(p, 'write', ctx)?.kind).toBe('project_rules');
    expect(isHardForbiddenPath('/work/project/.momo/x', 'read', ctx)).toBeNull();
    expect(isHardForbiddenPath('/Users/cafe\u0301/.ssh/key', 'read', { ...ctx, home: '/Users/café' })?.kind).toBe('credential');
  });
});
