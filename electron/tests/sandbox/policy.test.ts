// electron/tests/sandbox/policy.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPolicy, sensitiveCandidates, autostartProtectedPaths, FULL_DISK_WRITE_DENY_DARWIN, FULL_DISK_WRITE_DENY_LINUX, FULL_DISK_WRITE_REALLOW } from '../../src/main/sandbox/policy';

describe('buildPolicy', () => {
  // 每用例新建 tmp（原 describe 级单例 + afterEach 删除会让后续用例拿到已删
  // 路径——新增用例需在磁盘上真实建目录，故改为 beforeEach 重建）
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-test-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('workspace 路径 realpath 解析（符号链接归一）', () => {
    const link = path.join(tmp, 'ws-link');
    const real = path.join(tmp, 'ws-real');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    expect(buildPolicy(link, false).workspaceDir).toBe(fs.realpathSync(real));
  });

  it('敏感目录只保留磁盘上存在的（~/.ssh 存在场景模拟不了就断言过滤逻辑：不存在的 .gnupg 不出现）', () => {
    const policy = buildPolicy(tmp, false);
    for (const dir of policy.sensitiveDirs) expect(fs.existsSync(dir)).toBe(true);
  });

  it('敏感清单不再含 ~/.docker（Docker 默认可用，spec §6）', () => {
    const home = '/home/t';
    const list = sensitiveCandidates(home);
    expect(list).not.toContain(path.join(home, '.docker'));
    for (const seg of [['.ssh'], ['.gnupg'], ['.aws'], ['.config', 'gcloud'], ['.kube']]) {
      expect(list).toContain(path.join(home, ...seg));
    }
    expect(list).toContain(path.join(home, '.netrc'));
  });

  it('autostartProtectedPaths：固定超集 18 条、顺序锁定', () => {
    const home = '/home/t';
    // 期望值同样用 path.join 构造：被测函数走 path.join，写死的正斜杠字面量在
    // win32 上必红（CI 的 windows job 跑本套件）。条目与顺序即锁，逐条写死、不多不少。
    const expected = [
      ['Library', 'LaunchAgents'],
      ['.zshenv'], ['.zprofile'], ['.zshrc'], ['.zlogin'], ['.zlogout'],
      ['.bashrc'], ['.bash_profile'], ['.bash_login'], ['.profile'],
      ['.kshrc'],
      ['.tcshrc'], ['.cshrc'], ['.login'],
      ['.config', 'fish', 'config.fish'], ['.config', 'fish', 'conf.d'],
      ['.xonshrc'],
      ['.config', 'nushell'],
    ].map((seg) => path.join(home, ...seg));
    expect(autostartProtectedPaths(home)).toEqual(expected);
  });

  it('buildPolicy 把自启动清单透传进 protectedWritePaths，不做存在性过滤', () => {
    const p = buildPolicy(tmp, false);
    expect(p.protectedWritePaths).toEqual(autostartProtectedPaths(fs.realpathSync(os.homedir())));
    for (const x of p.protectedWritePaths) expect(x.startsWith(p.homeDir)).toBe(true);
  });

  it('networkEnabled 透传', () => {
    expect(buildPolicy(tmp, true).networkEnabled).toBe(true);
    expect(buildPolicy(tmp, false).networkEnabled).toBe(false);
  });

  it('tmpDir 是 realpath（macOS /var → /private/var 归一）', () => {
    expect(buildPolicy(tmp, false).tmpDir).toBe(fs.realpathSync(os.tmpdir()));
  });

  it('工具链目录不存在的条目原样透传（终审 F1：存在性过滤下沉 linux.ts——bwrap 特定顾虑，macOS 侧 pip:user 首装前不存在也须「授权即生效」）', () => {
    const ghost = path.join(tmp, 'toolchain-ghost');
    expect(buildPolicy(tmp, false, [ghost]).extraWriteDirs).toEqual([ghost]);
  });

  it('工具链目录 Set 去重后原样透传（存在/不存在条目混排不剔除）', () => {
    const real = path.join(tmp, 'toolchain-real');
    fs.mkdirSync(real);
    const ghost = path.join(tmp, 'toolchain-ghost');
    const policy = buildPolicy(tmp, false, [real, real, ghost, ghost]);
    expect(policy.extraWriteDirs).toEqual([real, ghost]);
  });
});

describe('writeScope + 核心目录清单（2026-11-05 全盘可写 spec §5.3）', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-ws-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('buildPolicy 第 4 参缺省 confined（既有调用方零改动）', () => {
    expect(buildPolicy(tmp, false).writeScope).toBe('confined');
  });

  it('full-disk 透传', () => {
    expect(buildPolicy(tmp, false, [], 'full-disk').writeScope).toBe('full-disk');
  });

  it('清单形态锁：darwin 七条 + linux 七条 + re-allow 常量（spec §5.3 定案不得增删）', () => {
    expect([...FULL_DISK_WRITE_DENY_DARWIN]).toEqual(['/System', '/bin', '/sbin', '/usr', '/etc', '/private/etc', '/Library']);
    expect([...FULL_DISK_WRITE_DENY_LINUX]).toEqual(['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib64', '/boot']);
    expect(FULL_DISK_WRITE_REALLOW).toBe('/usr/local');
  });
});
