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
});
