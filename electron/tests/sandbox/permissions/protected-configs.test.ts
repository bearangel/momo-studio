import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { autostartProtectedPaths, autostartProtectedAncestorDirs, protectedConfigEntries, isProtectedConfigPath, resolveWorkspaceGitProtectedPaths } from '../../../src/main/sandbox/permissions/protected-configs';

describe('受保护配置', () => {
  it('固定清单与祖先顺序不变，文件和目录各有匹配模式', () => {
    const home = '/home/test';
    const parts = ['Library/LaunchAgents', '.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout', '.bashrc', '.bash_profile', '.bash_login', '.profile', '.kshrc', '.tcshrc', '.cshrc', '.login', '.config/fish/config.fish', '.config/fish/conf.d', '.config/fish/functions', '.config/fish/completions', '.curlrc', '.inputrc', '.xonshrc', '.config/nushell'];
    expect(autostartProtectedPaths(home)).toEqual(parts.map((p) => path.join(home, ...p.split('/'))));
    expect(autostartProtectedAncestorDirs(home)).toEqual([home, path.join(home, 'Library'), path.join(home, '.config'), path.join(home, '.config/fish')]);
    const entries = protectedConfigEntries(home, ['/repo/.git/hooks', '/repo/.git/config']);
    expect(entries).toHaveLength(25);
    expect(entries).toContainEqual({ path: path.join(home, '.gitconfig'), match: 'exact' });
    expect(entries).toContainEqual({ path: '/repo/.git/hooks', match: 'subtree' });
    expect(entries).toContainEqual({ path: '/repo/.git/config', match: 'exact' });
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
      fs.mkdirSync(path.join(repo, 'config'));
      git('config', 'core.hooksPath', 'config');
      const paths = resolveWorkspaceGitProtectedPaths(repo);
      expect(paths).toEqual([path.join(realRepo, 'config'), path.join(realRepo, '.git/config')]);
      const entries = protectedConfigEntries('/home/test', paths);
      expect(entries).toContainEqual({ path: path.join(realRepo, 'config'), match: 'subtree' });
      expect(entries).toContainEqual({ path: path.join(realRepo, '.git/config'), match: 'exact' });
      expect(isProtectedConfigPath(path.join(realRepo, 'config', 'pre-commit'), '/home/test', paths)).toBe(true);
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
});
