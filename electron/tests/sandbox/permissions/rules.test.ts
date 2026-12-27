import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePermission, permissionRuleMatches } from '../../../src/main/sandbox/permissions/rules';
import type { PermissionGrant, PermissionRulesDoc } from '../../../src/main/sandbox/permissions/types';

const home = '/Users/tester';
const workspaceDir = `${home}/project`;
const doc = (rules: PermissionRulesDoc['rules']): PermissionRulesDoc => ({ version: 1, rules });
const grant: PermissionGrant = { id: 'g', effect: 'allow', resource: { kind: 'command', command: 'git push' }, createdAt: '2026-01-01' };

describe('权限规则求值', () => {
  it('复合命令的每一段独立求值，不能用一段的允许覆盖另一段的询问或拒绝', () => {
    const base = { home, preset: 'workspace' as const, resource: { kind: 'command' as const, command: 'git status && git push origin' } };
    const status = { type: 'command', prefix: 'git status', effect: 'allow' } as const;
    const push = { type: 'command', prefix: 'git push', effect: 'ask' } as const;
    expect(evaluatePermission({ ...base, userRules: doc([status, push]) }).effect).toBe('ask');
    expect(evaluatePermission({ ...base, sessionGrants: [grant], userRules: doc([status, push]) }).effect).toBe('allow');
    expect(evaluatePermission({ ...base, userRules: doc([status, { ...push, effect: 'deny' }]) }).effect).toBe('deny');
    expect(evaluatePermission({ ...base, resource: { kind: 'command', command: "echo 'unfinished" } }).effect).toBe('deny');
  });
  it('相对路径按工作空间或家目录解析后检查凭据硬边界', () => {
    for (const kind of ['file_read', 'file_write', 'external_directory'] as const) {
      expect(evaluatePermission({ home, workspaceDir, preset: 'broad', resource: { kind, path: '../.ssh/id' } })).toMatchObject({ effect: 'deny', reason: 'hard' });
      expect(evaluatePermission({ home, preset: 'broad', resource: { kind, path: '.ssh/id' } })).toMatchObject({ effect: 'deny', reason: 'hard' });
    }
  });
  it('硬边界高于允许，拒绝高于授权，授权高于询问', () => {
    expect(evaluatePermission({ home, workspaceDir, preset: 'broad', resource: { kind: 'file_read', path: `${home}/.ssh/id` }, userRules: doc([{ type: 'file', op: 'read', path: `${home}/.ssh`, match: 'subtree', effect: 'allow' }]) }).reason).toBe('hard');
    const ask = { type: 'command', prefix: 'git push', effect: 'ask' } as const;
    const deny = { ...ask, effect: 'deny' } as const;
    const base = { home, preset: 'workspace' as const, resource: { kind: 'command' as const, command: 'git push origin' }, sessionGrants: [grant] };
    expect(evaluatePermission({ ...base, userRules: doc([ask]) }).effect).toBe('allow');
    expect(evaluatePermission({ ...base, userRules: doc([ask, deny]) }).effect).toBe('deny');
  });
  it('项目规则文件祖先不可通过删除或改名覆盖', () => {
    const result = evaluatePermission({ home, workspaceDir, preset: 'full-allow', resource: { kind: 'file_write', path: workspaceDir } });
    expect(result).toMatchObject({ effect: 'deny', reason: 'hard' });
  });
  it('项目规则仅信任后允许，默认值只收紧', () => {
    const base = { home, preset: 'workspace' as const, resource: { kind: 'open_external' as const } };
    const project = doc([{ type: 'open_external', effect: 'allow' }]);
    expect(evaluatePermission({ ...base, projectRules: { trusted: false, doc: project } }).effect).toBe('ask');
    expect(evaluatePermission({ ...base, projectRules: { trusted: true, doc: project } }).effect).toBe('allow');
    expect(evaluatePermission({ ...base, userRules: { version: 1, rules: [], defaults: { open_external: 'deny' } }, projectRules: { trusted: true, doc: { version: 1, rules: [], defaults: { open_external: 'allow' } } } }).effect).toBe('deny');
  });
  it('路径感知默认值与受保护配置', () => {
    const evaluate = (preset: 'read-only' | 'workspace' | 'broad' | 'full-allow', target: string) => evaluatePermission({ home, workspaceDir, workspaceProtectedPaths: [`${workspaceDir}/.git/hooks`], preset, resource: { kind: 'file_write', path: target } }).effect;
    expect(evaluate('workspace', `${workspaceDir}/ordinary`)).toBe('allow');
    expect(evaluate('workspace', `${home}/outside`)).toBe('ask');
    expect(evaluate('broad', `${home}/outside`)).toBe('allow');
    expect(evaluate('read-only', `${home}/outside`)).toBe('deny');
    for (const p of [`${home}/.zshrc`, `${home}/.gitconfig`, `${workspaceDir}/.git/hooks/pre-commit`]) {
      expect(evaluate('workspace', p)).toBe('ask');
      expect(evaluate('broad', p)).toBe('ask');
      expect(evaluate('full-allow', p)).toBe('allow');
    }
  });
  it('路径、命令和域名匹配有明确边界', () => {
    const ctx = { home, workspaceDir, platform: 'darwin' as const };
    expect(permissionRuleMatches({ type: 'file', op: 'write', path: '~/Project/**', effect: 'allow' }, { kind: 'file_write', path: `${workspaceDir}/sub/a` }, ctx)).toBe(true);
    expect(permissionRuleMatches({ type: 'command', prefix: 'git push', effect: 'ask' }, { kind: 'command', command: 'git pushx' }, ctx)).toBe(false);
    expect(permissionRuleMatches({ type: 'network', host: '*.example.com', effect: 'deny' }, { kind: 'network', host: 'badexample.com' }, ctx)).toBe(false);
  });
  it('按 shell 顶层操作符拆分，保留引号内的操作符和空格', () => {
    const ctx = { home, workspaceDir };
    const rule = { type: 'command', prefix: 'git push', effect: 'deny' } as const;
    expect(permissionRuleMatches(rule, { kind: 'command', command: 'echo "a; git push" && git push origin' }, ctx)).toBe(true);
    expect(permissionRuleMatches(rule, { kind: 'command', command: 'echo "a; git push"' }, ctx)).toBe(false);
    expect(permissionRuleMatches(rule, { kind: 'command', command: "echo ok | git 'push' origin" }, ctx)).toBe(true);
  });
  it('符号链接循环或非法路径拒绝而不是放行', () => {
    expect(evaluatePermission({ home, preset: 'broad', resource: { kind: 'file_write', path: '\0bad' } }).effect).toBe('deny');
    expect(evaluatePermission({ home, preset: 'workspace', resource: { kind: 'command', command: '' } }).effect).toBe('deny');
    expect(evaluatePermission({ home, preset: 'workspace', resource: { kind: 'network', host: '' } }).effect).toBe('deny');
  });
  it('只读覆盖完全放行，显式拒绝始终拒绝', () => {
    const base = { home, preset: 'full-allow' as const, resource: { kind: 'open_external' as const } };
    expect(evaluatePermission({ ...base, readonly: true, userRules: doc([{ type: 'open_external', effect: 'ask' }]) }).effect).toBe('deny');
    expect(evaluatePermission({ ...base, userRules: doc([{ type: 'open_external', effect: 'deny' }]) }).effect).toBe('deny');
  });
  it('双星匹配零层与多层目录，单星不跨目录', () => {
    const ctx = { home, workspaceDir };
    const resource = (p: string) => ({ kind: 'file_write' as const, path: `${workspaceDir}/${p}` });
    const rule = { type: 'file', op: 'write', path: 'src/**/a.ts', effect: 'deny' } as const;
    expect(permissionRuleMatches(rule, resource('src/a.ts'), ctx)).toBe(true);
    expect(permissionRuleMatches(rule, resource('src/x/y/a.ts'), ctx)).toBe(true);
    expect(permissionRuleMatches({ ...rule, path: 'src/*/a.ts' }, resource('src/x/y/a.ts'), ctx)).toBe(false);
  });
  it('循环符号链接无法解析时拒绝', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-loop-'));
    try {
      fs.symlinkSync('b', path.join(dir, 'a'));
      fs.symlinkSync('a', path.join(dir, 'b'));
      expect(evaluatePermission({ home: dir, preset: 'broad', resource: { kind: 'file_write', path: path.join(dir, 'a') } }).effect).toBe('deny');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('符号链接后的上级目录按真实路径解析，不能词法消解', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-canonical-'));
    try {
      fs.mkdirSync(path.join(dir, 'workspace'));
      fs.mkdirSync(path.join(dir, 'outside', 'nested'), { recursive: true });
      fs.symlinkSync(path.join(dir, 'outside', 'nested'), path.join(dir, 'workspace', 'link'));
      const resource = { kind: 'file_write' as const, path: path.join(dir, 'outside', 'file') };
      const rule = { type: 'file' as const, op: 'write' as const, path: 'link/../file', effect: 'deny' as const };
      expect(permissionRuleMatches(rule, resource, { home: dir, workspaceDir: path.join(dir, 'workspace') })).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('根目录 glob 与子树匹配', () => {
    const ctx = { home, workspaceDir };
    expect(permissionRuleMatches({ type: 'file', op: 'read', path: '/**/name', effect: 'deny' }, { kind: 'file_read', path: '/one/name' }, ctx)).toBe(true);
    expect(permissionRuleMatches({ type: 'file', op: 'read', path: '/one/*', match: 'subtree', effect: 'deny' }, { kind: 'file_read', path: '/one/two/three' }, ctx)).toBe(true);
  });
  it('全放开不覆盖网络总默认 deny', () => {
    expect(evaluatePermission({ home, preset: 'full-allow', networkDefault: 'deny', resource: { kind: 'network', host: 'example.com' } }).effect).toBe('deny');
  });
  it('各授权作用域均压过询问，拒绝规则压过所有作用域', () => {
    const base = { home, preset: 'workspace' as const, resource: { kind: 'command' as const, command: 'git push origin' } };
    const ask = { type: 'command', prefix: 'git push', effect: 'ask' } as const;
    for (const scope of ['sessionGrants', 'workspaceGrants', 'onceGrants'] as const) {
      expect(evaluatePermission({ ...base, [scope]: [grant], userRules: doc([ask]) }).effect).toBe('allow');
      expect(evaluatePermission({ ...base, [scope]: [grant], userRules: doc([ask, { ...ask, effect: 'deny' }]) }).effect).toBe('deny');
    }
    expect(evaluatePermission({ ...base, userRules: doc([ask]) }).effect).toBe('ask');
    expect(evaluatePermission(base).effect).toBe('allow');
  });
  it('外部目录、端口、星号与路径边界准确匹配', () => {
    const ctx = { home, workspaceDir, platform: 'darwin' as const };
    expect(permissionRuleMatches({ type: 'external_directory', path: '../shared', effect: 'allow' }, { kind: 'external_directory', path: `${home}/shared/doc` }, ctx)).toBe(true);
    expect(permissionRuleMatches({ type: 'external_directory', path: '../shared', effect: 'allow' }, { kind: 'external_directory', path: `${home}/shared2` }, ctx)).toBe(false);
    const rule = { type: 'network', host: '*.example.com', port: 443, effect: 'deny' } as const;
    expect(permissionRuleMatches(rule, { kind: 'network', host: 'a.example.com', port: 443 }, ctx)).toBe(true);
    expect(permissionRuleMatches(rule, { kind: 'network', host: 'example.com', port: 443 }, ctx)).toBe(false);
    expect(permissionRuleMatches(rule, { kind: 'network', host: 'a.example.com', port: 80 }, ctx)).toBe(false);
    expect(permissionRuleMatches({ type: 'file', op: 'write', path: '~/PROJECT', match: 'subtree', effect: 'allow' }, { kind: 'file_write', path: `${workspaceDir}2/a` }, ctx)).toBe(false);
    expect(permissionRuleMatches({ type: 'file', op: 'write', path: '~/PROJECT', effect: 'allow' }, { kind: 'file_write', path: workspaceDir }, ctx)).toBe(true);
  });
  it('用户默认值覆盖预设、项目默认值只收紧', () => {
    const base = { home, preset: 'workspace' as const, resource: { kind: 'open_external' as const } };
    expect(evaluatePermission({ ...base, userRules: { version: 1, rules: [], defaults: { open_external: 'allow' } }, projectRules: { trusted: false, doc: { version: 1, rules: [], defaults: { open_external: 'deny' } } } }).effect).toBe('deny');
    expect(evaluatePermission({ ...base, userRules: { version: 1, rules: [], defaults: { open_external: 'deny' } }, projectRules: { trusted: true, doc: { version: 1, rules: [], defaults: { open_external: 'allow' } } } }).effect).toBe('deny');
  });

  it('受保护配置祖先 / 根目录写硬边界（Critical 1）：精确命中 deny hard system', () => {
    for (const target of ['/', home, `${home}/Library`, `${home}/.config`, `${home}/.config/fish`]) {
      const result = evaluatePermission({
        home, workspaceDir, preset: 'broad',
        resource: { kind: 'file_write', path: target },
      });
      expect(result, target).toMatchObject({ effect: 'deny', reason: 'hard', hard: { kind: 'system' } });
    }
    // 下面普通路径不是祖先——照常按预设 / 受保护条目（不误伤）
    expect(evaluatePermission({ home, workspaceDir, preset: 'broad', resource: { kind: 'file_write', path: `${home}/.config/Code/settings.json` } }).effect).toBe('allow');
    // 读模式不受祖先硬边界影响
    expect(evaluatePermission({ home, workspaceDir, preset: 'broad', resource: { kind: 'file_read', path: `${home}/.config` } }).effect).toBe('allow');
  });

  it('workspaceProtectedPaths 不参与反向判定：git 仓库工作空间根不误判受保护（Critical 1）', () => {
    const protectedPaths = [`${workspaceDir}/.git/hooks`, `${workspaceDir}/.git/config`];
    // 不传 workspaceDir 时 broad 预设默认 allow（旧反向 inside(entry.path,target) 会把它改成 ask）
    const root = evaluatePermission({
      home, preset: 'broad', workspaceProtectedPaths: protectedPaths,
      resource: { kind: 'file_write', path: workspaceDir },
    });
    expect(root.effect).toBe('allow');
    // 受保护条目本身（forward）仍按受保护默认 ask
    expect(evaluatePermission({
      home, preset: 'broad', workspaceProtectedPaths: protectedPaths,
      resource: { kind: 'file_write', path: `${workspaceDir}/.git/hooks/pre-commit` },
    }).effect).toBe('ask');
  });

  it('受保护配置独立于更宽允许（Important 2）：宽规则 / grant 不自动放行，精确锚定才放行，显式 deny 优先', () => {
    const target = `${home}/.zshrc`;
    const base = { home, workspaceDir, preset: 'workspace' as const };
    const broadRules = doc([{ type: 'file', op: 'write', path: home, match: 'subtree', effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: target }, userRules: broadRules }).effect).toBe('ask');
    const broadConfigRule = doc([{ type: 'file', op: 'write', path: `${home}/.config`, match: 'subtree', effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: `${home}/.config/fish/config.fish` }, userRules: broadConfigRule }).effect).toBe('ask');
    // 通配保守：前缀在祖先 / 之上不算
    const broadGlob = doc([{ type: 'file', op: 'write', path: `${home}/.config/**`, effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: `${home}/.config/fish/conf.d/evil.fish` }, userRules: broadGlob }).effect).toBe('ask');

    // 工作空间根 / `/` 宽允许同样不放开受保护条目（含 workspaceProtectedPaths 的 .git/hooks）
    const workspaceBroad = doc([{ type: 'file', op: 'write', path: workspaceDir, match: 'subtree', effect: 'allow' }]);
    expect(evaluatePermission({
      home, workspaceDir, preset: 'broad', workspaceProtectedPaths: [`${workspaceDir}/.git/hooks`],
      resource: { kind: 'file_write', path: `${workspaceDir}/.git/hooks/pre-commit` }, userRules: workspaceBroad,
    }).effect).toBe('ask');
    const rootBroad = doc([{ type: 'file', op: 'write', path: '/', match: 'subtree', effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: target }, userRules: rootBroad }).effect).toBe('ask');
    // 工作空间受保护 hooks 的精确条目规则（subtree 锚定在 hooks 自身）放行
    const preciseHooks = doc([{ type: 'file', op: 'write', path: `${workspaceDir}/.git/hooks`, match: 'subtree', effect: 'allow' }]);
    expect(evaluatePermission({
      home, workspaceDir, preset: 'broad', workspaceProtectedPaths: [`${workspaceDir}/.git/hooks`],
      resource: { kind: 'file_write', path: `${workspaceDir}/.git/hooks/pre-commit` }, userRules: preciseHooks,
    }).effect).toBe('allow');

    const broadGrant = (path: string, match: 'exact' | 'subtree' = 'subtree'): PermissionGrant => ({
      id: `g-${path}`, effect: 'allow', resource: { kind: 'file_write', path }, match, createdAt: '2026-01-01',
    });
    for (const scope of ['sessionGrants', 'workspaceGrants', 'onceGrants'] as const) {
      expect(evaluatePermission({
        ...base, resource: { kind: 'file_write', path: target }, [scope]: [broadGrant(home)],
      }).effect).toBe('ask');
      expect(evaluatePermission({
        ...base, resource: { kind: 'file_write', path: target }, [scope]: [broadGrant(target, 'exact')],
      }).effect).toBe('allow');
    }

    // 工作空间根 / `/` 宽 grant 不放开受保护 hooks / .zshrc；条目子树 grant 放行
    expect(evaluatePermission({
      home, workspaceDir, preset: 'broad', workspaceProtectedPaths: [`${workspaceDir}/.git/hooks`],
      resource: { kind: 'file_write', path: `${workspaceDir}/.git/hooks/pre-commit` },
      workspaceGrants: [broadGrant(workspaceDir)],
    }).effect).toBe('ask');
    expect(evaluatePermission({
      ...base, resource: { kind: 'file_write', path: target }, onceGrants: [broadGrant('/')],
    }).effect).toBe('ask');
    expect(evaluatePermission({
      home, workspaceDir, preset: 'broad', workspaceProtectedPaths: [`${workspaceDir}/.git/hooks`],
      resource: { kind: 'file_write', path: `${workspaceDir}/.git/hooks/pre-commit` },
      sessionGrants: [broadGrant(`${workspaceDir}/.git/hooks`)],
    }).effect).toBe('allow');

    // 精确 allow 规则（条目自身）、精确 glob 前缀（条目之内）放行
    const preciseRule = doc([{ type: 'file', op: 'write', path: target, effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: target }, userRules: preciseRule }).effect).toBe('allow');
    const preciseGlob = doc([{ type: 'file', op: 'write', path: `${home}/.config/fish/conf.d/*.fish`, effect: 'allow' }]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: `${home}/.config/fish/conf.d/evil.fish` }, userRules: preciseGlob }).effect).toBe('allow');

    // 显式 deny 仍压过精确 allow
    const denyAndAllow = doc([
      { type: 'file', op: 'write', path: target, effect: 'allow' },
      { type: 'file', op: 'write', path: target, effect: 'deny' },
    ]);
    expect(evaluatePermission({ ...base, resource: { kind: 'file_write', path: target }, userRules: denyAndAllow }).effect).toBe('deny');
  });
});
