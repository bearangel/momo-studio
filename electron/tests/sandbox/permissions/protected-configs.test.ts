import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { autostartProtectedPaths, autostartProtectedAncestorDirs, protectedConfigEntries, isProtectedConfigPath, protectedConfigAncestorPaths, matchProtectedConfigAncestor, resolveWorkspaceGitProtectedPaths } from '../../../src/main/sandbox/permissions/protected-configs';
import { canonicalPath } from '../../../src/main/sandbox/permissions/canonical-path';

describe('受保护配置', () => {
  let isolatedHome: string;
  let savedEnv: NodeJS.ProcessEnv;
  beforeEach(() => {
    isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-git-home-'));
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) if (key.startsWith('GIT_') || key === 'XDG_CONFIG_HOME') delete process.env[key];
    process.env.HOME = isolatedHome;
    process.env.XDG_CONFIG_HOME = path.join(isolatedHome, 'xdg');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = path.join(isolatedHome, 'gitconfig');
    process.env.GIT_CONFIG_SYSTEM = path.join(isolatedHome, 'system-config');
    process.env.GIT_TEMPLATE_DIR = path.join(isolatedHome, 'template');
    fs.mkdirSync(process.env.GIT_TEMPLATE_DIR);
  });
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
    for (const [key, value] of Object.entries(savedEnv)) if ((key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') && value !== undefined) process.env[key] = value;
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  });
  it('固定清单与祖先顺序不变，文件和目录各有匹配模式', () => {
    const home = '/private/tmp/momo-protected-home-test';
    const parts = ['Library/LaunchAgents', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.bashrc', '.bash_profile', '.bash_login', '.profile', '.kshrc', '.tcshrc', '.cshrc', '.login', '.config/fish/config.fish', '.config/fish/conf.d', '.config/fish/functions', '.config/fish/completions', '.curlrc', '.inputrc', '.xonshrc', '.config/nushell'];
    expect(autostartProtectedPaths(home)).toEqual(parts.map((p) => path.join(home, ...p.split('/'))));
    expect(autostartProtectedAncestorDirs(home)).toEqual([home, path.join(home, 'Library'), path.join(home, '.config'), path.join(home, '.config/fish')]);
    const entries = protectedConfigEntries(home, ['/repo/.git/hooks', '/repo/.git/config']);
    expect(entries).toHaveLength(25);
    expect(entries).toContainEqual({ path: path.join(home, '.gitconfig'), match: 'exact' });
    expect(entries).toContainEqual({ path: '/repo/.git/hooks', match: 'subtree' });
    expect(entries).toContainEqual({ path: '/repo/.git/config', match: 'subtree' });
    expect(isProtectedConfigPath('/repo/.git/hooks/pre-commit', home, ['/repo/.git/hooks'])).toBe(true);
    expect(isProtectedConfigPath('/home/test/.gitconfig.bak', home)).toBe(false);
  });
  it('解析普通仓库、worktree 与自定义 hooks，非仓库返回空', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-git-'));
    try {
      const repo = path.join(tmp, 'repo'); const wt = path.join(tmp, 'wt');
      fs.mkdirSync(repo);
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
      git('init'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'fixture');
      git('worktree', 'add', '--detach', wt);
      const realRepo = fs.realpathSync(repo);
      expect(resolveWorkspaceGitProtectedPaths(repo)).toEqual([path.join(realRepo, '.git/hooks'), path.join(realRepo, '.git/config')]);
      expect(resolveWorkspaceGitProtectedPaths(wt)).toEqual([path.join(realRepo, '.git/hooks'), path.join(realRepo, '.git/config')]);
      git('config', 'core.hooksPath', 'custom-hooks');
      expect(resolveWorkspaceGitProtectedPaths(repo)).toEqual([path.join(realRepo, 'custom-hooks'), path.join(realRepo, '.git/config')]);
      git('config', 'core.hooksPath', 'config');
      const missing = resolveWorkspaceGitProtectedPaths(repo);
      expect(protectedConfigEntries('/private/tmp/momo-protected-home-test', missing)).toContainEqual({ path: path.join(realRepo, 'config'), match: 'subtree' });
      expect(isProtectedConfigPath(path.join(realRepo, 'config', 'pre-commit'), '/private/tmp/momo-protected-home-test', missing)).toBe(true);
      fs.mkdirSync(path.join(repo, 'config'));
      const paths = resolveWorkspaceGitProtectedPaths(repo);
      expect(paths).toEqual([path.join(realRepo, 'config'), path.join(realRepo, '.git/config')]);
      const entries = protectedConfigEntries('/private/tmp/momo-protected-home-test', paths);
      expect(entries).toContainEqual({ path: path.join(realRepo, 'config'), match: 'subtree' });
      expect(entries).toContainEqual({ path: path.join(realRepo, '.git/config'), match: 'exact' });
      expect(isProtectedConfigPath(path.join(realRepo, 'config', 'pre-commit'), '/private/tmp/momo-protected-home-test', paths)).toBe(true);
      expect(resolveWorkspaceGitProtectedPaths(tmp)).toEqual([]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
  it('子模块的 git 文件指向真实 hooks 与 config', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-submodule-'));
    try {
      const child = path.join(tmp, 'child'); const parent = path.join(tmp, 'parent');
      fs.mkdirSync(child); fs.mkdirSync(parent);
      for (const dir of [child, parent]) {
        execFileSync('git', ['-C', dir, 'init'], { stdio: 'pipe' });
        execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'fixture'], { stdio: 'pipe' });
      }
      execFileSync('git', ['-C', parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', child, 'sub'], { stdio: 'pipe' });
      const gitdir = path.join(fs.realpathSync(parent), '.git', 'modules', 'sub');
      expect(resolveWorkspaceGitProtectedPaths(path.join(parent, 'sub'))).toEqual([path.join(gitdir, 'hooks'), path.join(gitdir, 'config')]);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === 'win32')('受保护文件和目录的符号链接目标与条目使用同一规范路径', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-config-link-'));
    try {
      const home = path.join(tmp, 'home'); const targets = path.join(tmp, 'targets');
      fs.mkdirSync(path.join(home, 'Library'), { recursive: true }); fs.mkdirSync(targets);
      fs.writeFileSync(path.join(targets, 'gitconfig'), '');
      fs.symlinkSync(path.join(targets, 'gitconfig'), path.join(home, '.gitconfig'));
      fs.symlinkSync(path.join(targets, 'missing-zsh'), path.join(home, '.zshrc'));
      fs.mkdirSync(path.join(targets, 'agents'));
      fs.symlinkSync(path.join(targets, 'agents'), path.join(home, 'Library', 'LaunchAgents'));
      expect(isProtectedConfigPath(path.join(targets, 'gitconfig'), home)).toBe(true);
      expect(isProtectedConfigPath(path.join(targets, 'missing-zsh'), home)).toBe(true);
      expect(isProtectedConfigPath(path.join(targets, 'agents', 'new.plist'), home)).toBe(true);
      expect(isProtectedConfigPath(path.join(targets, 'unrelated'), home)).toBe(false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('受保护配置祖先 / 根目录（Critical 1）：autostartProtectedAncestorDirs 规范路径 + `/`，精确相等匹配', () => {
    const home = '/private/tmp/momo-protected-home-test';
    expect(protectedConfigAncestorPaths(home)).toEqual([
      canonicalPath(home),
      canonicalPath(path.join(home, 'Library')),
      canonicalPath(path.join(home, '.config')),
      canonicalPath(path.join(home, '.config/fish')),
      '/',
    ]);
    for (const p of ['/', home, path.join(home, 'Library'), path.join(home, '.config'), path.join(home, '.config', 'fish')]) {
      expect(matchProtectedConfigAncestor(p, home), p).not.toBeNull();
    }
    expect(matchProtectedConfigAncestor(path.join(home, '.config', 'foo'), home)).toBeNull();
    expect(matchProtectedConfigAncestor(path.join(home, 'Library', 'Caches'), home)).toBeNull();
    expect(matchProtectedConfigAncestor(path.join(home, '.zshrc'), home)).toBeNull();
    expect(matchProtectedConfigAncestor('/repo', home)).toBeNull();
  });

  it('workspaceProtectedPaths 不参与反向判定：git 仓库工作空间根不是受保护条目/祖先（Critical 1）', () => {
    const home = '/private/tmp/momo-protected-home-test';
    const ws = '/repo/project';
    const protectedPaths = [`${ws}/.git/hooks`, `${ws}/.git/config`];
    expect(isProtectedConfigPath(ws, home, protectedPaths)).toBe(false);
    expect(isProtectedConfigPath(path.join(ws, '.git', 'hooks', 'pre-commit'), home, protectedPaths)).toBe(true);
    expect(isProtectedConfigPath(path.join(ws, '.git', 'index'), home, protectedPaths)).toBe(false);
    // home 自启动祖先反向仍成立（但它们是硬边界，不进可审批）
    expect(isProtectedConfigPath(path.join(home, '.config'), home)).toBe(true);
    expect(isProtectedConfigPath(path.join(home, '.config', 'fish'), home)).toBe(true);
  });
});
