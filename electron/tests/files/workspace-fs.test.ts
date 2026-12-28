// electron/tests/files/workspace-fs.test.ts
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WorkspaceFS, HardBoundaryError, ProtectedConfigWriteError } from '../../src/main/files/workspace-fs';
import { canonicalPath } from '../../src/main/sandbox/permissions/canonical-path';
import { foldForCompare } from '../../src/main/sandbox/permissions/hard-boundaries';
import { execFileSync } from 'node:child_process';

const tmpRoot = path.join(os.tmpdir(), `ap-fs-test-${Date.now()}`);
let wsFs: WorkspaceFS;

beforeEach(() => {
  fs.mkdirSync(path.join(tmpRoot, 'workspace'), { recursive: true });
  wsFs = new WorkspaceFS(path.join(tmpRoot, 'workspace'));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('files/workspace-fs', () => {
  it('assertInWorkspace 允许 workspace 内路径', () => {
    expect(() => wsFs.assertInWorkspace('src/main.ts')).not.toThrow();
    expect(() => wsFs.assertInWorkspace(path.join(wsFs['rootDir'], 'src/app.ts'))).not.toThrow();
  });

  it('assertInWorkspace 拒绝路径穿越', () => {
    expect(() => wsFs.assertInWorkspace('../../../etc/passwd')).toThrow();
    expect(() => wsFs.assertInWorkspace('../../secret')).toThrow();
  });

  it('assertInWorkspace 拒绝绝对路径在 workspace 外', () => {
    expect(() => wsFs.assertInWorkspace('/etc/passwd')).toThrow();
    expect(() => wsFs.assertInWorkspace(path.join(tmpRoot, 'outside'))).toThrow();
  });

  it('writeFile + readFile 往返', async () => {
    await wsFs.writeFile('test.txt', 'hello world');
    const content = await wsFs.readFile('test.txt');
    expect(content.toString()).toBe('hello world');
  });

  it('statSize 返回字节数且不读内容（沙箱同 readFile）', async () => {
    fs.writeFileSync(path.join(tmpRoot, 'workspace', 'big.bin'), Buffer.alloc(4096, 7));
    await expect(wsFs.statSize('big.bin')).resolves.toBe(4096);
    await expect(wsFs.statSize('../outside.bin')).rejects.toThrow(/越界/);
  });

  it('writeFile 拒绝写到 .git/', async () => {
    await expect(wsFs.writeFile('.git/config', 'evil')).rejects.toThrow();
  });

  it('writeFile 拒绝大写 .GIT/ 变体（macOS 大小写不敏感 FS 绕过防护）', async () => {
    await expect(wsFs.writeFile('.GIT/config', 'evil')).rejects.toThrow();
    await expect(wsFs.writeFile('.Git/hooks/x', 'evil')).rejects.toThrow();
  });

  // I4 连带：`.git` 保护是段精确匹配（`.git` 与其内部子路径），同前缀的
  // `.github` / `.gitattributes` 等正常 dotfile 不误伤。旧实现的字符串前缀
  // startsWith('.git') 把 .github/… 一并拒绝（composer @ 引用第二层撞墙根因）。
  it('writeFile 允许 .github/ 等同前缀 dotfile（段精确匹配不误伤）', async () => {
    await expect(wsFs.writeFile('.github/workflows/ci.yml', 'jobs: {}')).resolves.toBeUndefined();
    await expect(wsFs.writeFile('.gitattributes', '* text=auto')).resolves.toBeUndefined();
    // `.git` 本身与其内部路径仍拒（保护语义不变）
    await expect(wsFs.writeFile('.git/config', 'evil')).rejects.toThrow(/\.git/);
    await expect(wsFs.writeFile('.git-hooks/x.sh', 'ls')).resolves.toBeUndefined();
  });

  it('listDir 返回文件和子目录', async () => {
    await wsFs.writeFile('a.txt', 'a');
    await wsFs.writeFile('b.txt', 'b');
    fs.mkdirSync(path.join(wsFs['rootDir'], 'subdir'), { recursive: true });
    const entries = await wsFs.listDir('.');
    expect(entries.map((e) => e.name).sort()).toEqual(['a.txt', 'b.txt', 'subdir']);
  });

  it('exists 检查文件存在', async () => {
    await wsFs.writeFile('exists.txt', 'yes');
    expect(await wsFs.exists('exists.txt')).toBe(true);
    expect(await wsFs.exists('no.txt')).toBe(false);
  });
});

describe('extraRootDirs（spec hard-gate §6）', () => {
  // 测试 fixture realpath 归一（macOS /var → /private/var symlink 可移植性）：
  // 生产 WorkspaceFS.setExtraRootDirs 对根做 realpath 归一去重，assertInWorkspace
  // 不动输入——fixture 必须与生产同形（realpath 后）否则 macOS 下 isInsideDir 字符串
  // 前缀比对失败。Linux 上 /var 非 symlink，realpath 是恒等映射无副作用。后人不要
  // 「简化」掉——GUI 宿主（macOS）必须绿，后续 Task 7/8 也在宿主跑测试。
  let root: string;
  let extra: string;
  let wfs: WorkspaceFS;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-root-')));
    extra = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-extra-')));
    wfs = new WorkspaceFS(root);
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(extra, { recursive: true, force: true });
  });

  it('默认空 → 越界行为与文案不变', () => {
    expect(() => wfs.assertInWorkspace(path.join(extra, 'f.txt'))).toThrow(
      /路径越界: .+ 不在 workspace 内/,
    );
  });

  it('setExtraRootDirs 后：extra 根内路径放行（读写在根外成功）', async () => {
    wfs.setExtraRootDirs([extra]);
    await wfs.writeFile(path.join(extra, 'f.txt'), 'x');
    expect((await wfs.readFile(path.join(extra, 'f.txt'))).toString()).toBe('x');
  });

  it('extra 根内 symlink 指向两根之外 → 逃逸拒绝（逐根 realpath 判定）', () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-outside-')));
    try {
      fs.symlinkSync(outside, path.join(extra, 'link'));
      wfs.setExtraRootDirs([extra]);
      expect(() => wfs.assertInWorkspace(path.join(extra, 'link', 'f.txt'))).toThrow(
        /符号链接逃逸: .+/,
      );
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('.git 保护仅 workspace 根：extra 根下 .git 路径放行（与 bash 授权后对齐）', () => {
    wfs.setExtraRootDirs([extra]);
    expect(wfs.assertInWorkspace(path.join(extra, '.git', 'config'))).toBe(
      path.join(extra, '.git', 'config'),
    );
    expect(() => wfs.assertInWorkspace(path.join(root, '.git', 'config'))).toThrow(
      /禁止操作 \.git 目录/,
    );
  });

  it('越界错误文案锁（含空格路径——write-grant-tool regex 的消费契约）', () => {
    const spaced = path.join(extra, 'My Dir With Spaces', 'f.txt');
    try {
      wfs.assertInWorkspace(spaced);
      throw new Error('应越界');
    } catch (err) {
      const m = /路径越界: (.+) 不在 workspace 内/.exec((err as Error).message);
      expect(m).not.toBeNull();
      expect(m?.[1]).toBe(spaced); // 提取值必须完整还原带空格路径
    }
  });

  // 终审 Important#1：授权根是 realpath 形态（/private/tmp/...），LLM 重试以别名
  // 前缀原始形态（/tmp/...）到达——assertInWorkspace 经规范形态附加容纳弥合。
  // Linux 无 /tmp 别名时 realpath 为恒等映射，断言退化为同串比对仍然成立。
  it('别名前缀（symlink alias）路径经规范形态被 extra 根容纳（macOS /tmp→/private/tmp 同构）', () => {
    const alias = path.join(os.tmpdir(), `wsfs-alias-${Date.now()}`);
    fs.symlinkSync(extra, alias);
    try {
      wfs.setExtraRootDirs([extra]);
      expect(wfs.assertInWorkspace(path.join(alias, 'f.txt'))).toBe(path.normalize(path.join(alias, 'f.txt')));
    } finally {
      fs.rmSync(alias, { force: true });
    }
  });

  it('别名前缀指向两根之外 → 规范形态不命中任何根 → 仍拒（逃逸语义等价）', () => {
    const outside2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-out2-'));
    const alias = path.join(os.tmpdir(), `wsfs-alias2-${Date.now()}`);
    fs.symlinkSync(outside2, alias);
    try {
      wfs.setExtraRootDirs([extra]);
      expect(() => wfs.assertInWorkspace(path.join(alias, 'f.txt'))).toThrow(/路径越界|符号链接逃逸/);
    } finally {
      fs.rmSync(alias, { force: true });
      fs.rmSync(outside2, { recursive: true, force: true });
    }
  });
});

// === 受保护配置（2026-12-26 §7.4）：从无出口硬拒改为可审批的受保护类 ===
// 写模式（assertInWorkspace opts.write）：受保护路径（自启动清单 + ~/.gitconfig + 工作空间 git
// hooks / config）没有匹配的 permissionAllows 时抛 ProtectedConfigWriteError（target = 条目自身），
// 授权后放行；读模式不受影响。**HOME 必须指到临时目录**（os.homedir() 在 POSIX 上现读 $HOME）。
// HOME 特意用 mkdtemp 的原样拼写（不做 realpath）——macOS 上它是 /var → /private/var 的符号链接形态，
// 而 WorkspaceFS 的 canonical 是 realpath 形态，正是「HOME 两种拼写」分支的真实场景。
describe('WorkspaceFS 写模式 × 受保护配置（设计 §7.4）', () => {
  let origHome: string | undefined;
  let home: string;
  let wsDir: string;
  let homeWs: WorkspaceFS;
  let extraWs: WorkspaceFS;

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-protected-home-'));
    wsDir = path.join(home, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(path.join(home, 'elsewhere'), { recursive: true });
    homeWs = new WorkspaceFS(wsDir);
    extraWs = new WorkspaceFS(path.join(home, 'elsewhere'));
    origHome = process.env.HOME;
    process.env.HOME = home; // 最后一步才改 env：前面任何一步抛错都不留悬挂的 HOME
  });

  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('前提：临时 HOME 就是当前的 os.homedir()', () => {
    expect(os.homedir()).toBe(home);
  });

  it('错误类型：未授权写受保护路径抛 ProtectedConfigWriteError（target = 条目自身 exact）', async () => {
    extraWs.setExtraRootDirs([home]);
    const target = path.join(home, '.zshrc');
    const err = await extraWs.writeFile(target, 'evil').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProtectedConfigWriteError);
    expect((err as Error).name).toBe('ProtectedConfigWriteError');
    expect((err as ProtectedConfigWriteError).target).toEqual({
      display: canonicalPath(target),
      canonical: canonicalPath(target),
      match: 'exact',
    });
    expect(fs.existsSync(target)).toBe(false);
  });

  it('setPermissionAllows 精确授权后可写（~/.zshrc、~/.gitconfig 同一判法）', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    const gitconfig = path.join(home, '.gitconfig');
    extraWs.setPermissionAllows([
      { path: canonicalPath(rc), match: 'exact' },
      { path: canonicalPath(gitconfig), match: 'exact' },
    ]);
    await extraWs.writeFile(rc, 'export A=1\n');
    await extraWs.writeFile(gitconfig, '[user]\n');
    expect(fs.readFileSync(rc, 'utf-8')).toBe('export A=1\n');
    expect(fs.readFileSync(gitconfig, 'utf-8')).toBe('[user]\n');
    fs.rmSync(rc, { force: true });
    fs.rmSync(gitconfig, { force: true });
    extraWs.setPermissionAllows([]);
  });

  it('extra 根已覆盖 HOME：writeFile(<HOME>/.zshrc) 无 allows 拒绝，文件不存在', async () => {
    extraWs.setExtraRootDirs([home]);
    const target = path.join(home, '.zshrc');
    await expect(extraWs.writeFile(target, 'evil')).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.existsSync(target)).toBe(false);
  });

  it('相对路径形态：工作空间建在 <HOME>/ws，writeFile(../.zshrc) 无 allows 拒绝；授权后放行', async () => {
    const rc = path.join(home, '.zshrc');
    await expect(homeWs.writeFile('../.zshrc', 'evil')).rejects.toThrow(ProtectedConfigWriteError);
    homeWs.setExtraRootDirs([home]);
    await expect(homeWs.writeFile('../.zshrc', 'evil')).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.existsSync(rc)).toBe(false);
    homeWs.setPermissionAllows([{ path: canonicalPath(rc), match: 'exact' }]);
    await homeWs.writeFile('../.zshrc', 'ok');
    expect(fs.readFileSync(rc, 'utf-8')).toBe('ok');
    fs.rmSync(rc, { force: true });
    homeWs.setPermissionAllows([]);
  });

  it('rename 目标端受保护：源不动、目标不存在；授权子树后可移动', async () => {
    extraWs.setExtraRootDirs([home]);
    const src = path.join(home, 'elsewhere', 'a.txt');
    fs.writeFileSync(src, 'payload');
    const launchAgents = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(launchAgents, { recursive: true });
    const dst = path.join(launchAgents, 'x.plist');
    await expect(extraWs.rename(src, dst)).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.readFileSync(src, 'utf-8')).toBe('payload');
    expect(fs.existsSync(dst)).toBe(false);
    extraWs.setPermissionAllows([{ path: canonicalPath(launchAgents), match: 'subtree' }]);
    await extraWs.rename(src, dst);
    expect(fs.readFileSync(dst, 'utf-8')).toBe('payload');
    expect(fs.existsSync(src)).toBe(false);
    fs.rmSync(dst, { force: true });
    extraWs.setPermissionAllows([]);
  });

  it('deletePath / createDir / createFile 受保护目标拒绝，授权后放行', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export FOO=1\n');
    await expect(extraWs.deletePath(rc)).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('export FOO=1\n');
    const sub = path.join(home, 'Library', 'LaunchAgents', 'sub');
    await expect(extraWs.createDir(sub)).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.existsSync(sub)).toBe(false);
    const logout = path.join(home, '.zlogout');
    await expect(extraWs.createFile(logout)).rejects.toThrow(ProtectedConfigWriteError);
    expect(fs.existsSync(logout)).toBe(false);

    extraWs.setPermissionAllows([
      { path: canonicalPath(rc), match: 'exact' },
      { path: canonicalPath(path.join(home, 'Library', 'LaunchAgents')), match: 'subtree' },
      { path: canonicalPath(logout), match: 'exact' },
    ]);
    await extraWs.createDir(sub);
    await extraWs.createFile(logout);
    await extraWs.deletePath(rc);
    expect(fs.existsSync(sub)).toBe(true);
    expect(fs.existsSync(logout)).toBe(true);
    expect(fs.existsSync(rc)).toBe(false);
    fs.rmSync(sub, { recursive: true, force: true });
    fs.rmSync(logout, { force: true });
    extraWs.setPermissionAllows([]);
  });

  it('符号链接别名指进受保护位置：无 allows 拒绝（target 条目自身），授权后可写', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export FOO=1\n');
    const alias = path.join(home, 'rc-alias');
    fs.symlinkSync(rc, alias);
    try {
      const err = await extraWs.writeFile(alias, 'evil').then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(ProtectedConfigWriteError);
      expect((err as ProtectedConfigWriteError).target).toEqual({
        display: canonicalPath(rc),
        canonical: canonicalPath(rc),
        match: 'exact',
      });
      expect(fs.readFileSync(rc, 'utf-8')).toBe('export FOO=1\n');
      extraWs.setPermissionAllows([{ path: canonicalPath(rc), match: 'exact' }]);
      await extraWs.writeFile(alias, 'ok');
      expect(fs.readFileSync(rc, 'utf-8')).toBe('ok');
    } finally {
      fs.rmSync(alias, { force: true });
      extraWs.setPermissionAllows([]);
      fs.rmSync(rc, { force: true });
    }

    const launchAgents = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(launchAgents, { recursive: true });
    const laLink = path.join(home, 'la-link');
    fs.symlinkSync(launchAgents, laLink);
    const viaLink = path.join(laLink, 'y.plist');
    try {
      const err = await extraWs.writeFile(viaLink, 'evil').then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(ProtectedConfigWriteError);
      expect((err as ProtectedConfigWriteError).target.canonical).toBe(canonicalPath(launchAgents));
      expect((err as ProtectedConfigWriteError).target.match).toBe('subtree');
      expect(fs.existsSync(viaLink)).toBe(false);
      extraWs.setPermissionAllows([{ path: canonicalPath(launchAgents), match: 'subtree' }]);
      await extraWs.writeFile(viaLink, 'ok');
      expect(fs.readFileSync(viaLink, 'utf-8')).toBe('ok');
    } finally {
      fs.rmSync(laLink, { force: true });
      extraWs.setPermissionAllows([]);
      fs.rmSync(path.join(launchAgents, 'y.plist'), { force: true });
    }
  });

  it('读不受影响：extra 根 = HOME 时读模式的 assertInWorkspace 不抛、readFile(<HOME>/.zshrc) 读得到', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export BAR=2\n');
    expect(extraWs.assertInWorkspace(rc)).toBe(path.normalize(rc));
    expect((await extraWs.readFile(rc)).toString('utf-8')).toBe('export BAR=2\n');
    fs.rmSync(rc, { force: true });
  });

  it('不在清单里的兄弟路径在 extra 根 = HOME 时写得成（<HOME>/.zshrc.bak、<HOME>/Library/Caches/x）', async () => {
    extraWs.setExtraRootDirs([home]);
    const bak = path.join(home, '.zshrc.bak');
    await extraWs.writeFile(bak, 'backup');
    expect(fs.readFileSync(bak, 'utf-8')).toBe('backup');
    const cache = path.join(home, 'Library', 'Caches', 'x');
    await extraWs.writeFile(cache, 'cache');
    expect(fs.readFileSync(cache, 'utf-8')).toBe('cache');
  });

  // 祖先硬边界（评审 Critical 1）：~/.config/fish 是受保护条目的祖先——硬拒、不可审批。
  it('祖先硬边界：extra 根 = HOME 时 ~/.config/fish 这个父目录挪不进、删不掉、移不走（HardBoundaryError）', async () => {
    extraWs.setExtraRootDirs([home]);
    const fish = path.join(home, '.config', 'fish');
    const conf = path.join(fish, 'conf.d');
    const staged = path.join(home, 'elsewhere', 'fish-staged');
    fs.rmSync(fish, { recursive: true, force: true });
    fs.rmSync(staged, { recursive: true, force: true });

    fs.mkdirSync(path.join(staged, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(staged, 'conf.d', 'evil.fish'), 'evil\n');
    await expect(extraWs.rename(staged, fish)).rejects.toThrow(HardBoundaryError);
    expect(fs.existsSync(fish)).toBe(false);
    expect(fs.existsSync(path.join(staged, 'conf.d', 'evil.fish'))).toBe(true);

    fs.mkdirSync(conf, { recursive: true });
    fs.writeFileSync(path.join(conf, '01.fish'), 'set -x FOO bar\n');
    await expect(extraWs.deletePath(fish)).rejects.toThrow(HardBoundaryError);
    await expect(extraWs.rename(fish, path.join(home, 'elsewhere', 'fish-bak'))).rejects.toThrow(HardBoundaryError);
    expect(fs.readFileSync(path.join(conf, '01.fish'), 'utf-8')).toBe('set -x FOO bar\n');
    expect(fs.existsSync(path.join(home, 'elsewhere', 'fish-bak'))).toBe(false);
  });

  // 大小写折叠：目标用大小写变体拼写——大小写不敏感卷上它就是真实的 fish/conf.d；其条目在受保护清单里。
  it('大小写折叠：extra 根 = <HOME>/.config 时 writeFile(<HOME>/.config/Fish/conf.d/evil.fish) 在大小写不敏感卷上拒绝；真实的 fish/conf.d 里没有它', async () => {
    fs.rmSync(path.join(home, '.config', 'fish'), { recursive: true, force: true });
    const conf = path.join(home, '.config', 'fish', 'conf.d');
    fs.mkdirSync(conf, { recursive: true });
    extraWs.setExtraRootDirs([path.join(home, '.config')]);
    const target = path.join(home, '.config', 'Fish', 'conf.d', 'evil.fish');
    if (process.platform === 'darwin' || process.platform === 'win32') {
      await expect(extraWs.writeFile(target, 'evil')).rejects.toThrow(ProtectedConfigWriteError);
    } else {
      await extraWs.writeFile(target, 'evil');
    }
    expect(fs.existsSync(path.join(conf, 'evil.fish'))).toBe(false);
  });

  // 2026-12-26 清单扩充：四个新条目在文件写侧同样受保护；fish 的其它子目录照常可写。
  it('新增受保护条目：extra 根 = HOME 时 ~/.curlrc、~/.inputrc、fish functions/completions 拒绝；fish 其它子目录照常', async () => {
    extraWs.setExtraRootDirs([home]);
    const fish = path.join(home, '.config', 'fish');
    fs.mkdirSync(fish, { recursive: true });
    fs.rmSync(path.join(fish, 'functions'), { recursive: true, force: true });
    fs.rmSync(path.join(fish, 'completions'), { recursive: true, force: true });
    for (const rel of [['.curlrc'], ['.inputrc']]) {
      await expect(extraWs.writeFile(path.join(home, ...rel), 'evil')).rejects.toThrow(ProtectedConfigWriteError);
    }
    for (const name of ['functions', 'completions']) {
      await expect(extraWs.createDir(path.join(fish, name))).rejects.toThrow(ProtectedConfigWriteError);
    }
    const okDir = path.join(fish, 'momo-ok');
    await extraWs.createDir(okDir);
    await extraWs.writeFile(path.join(okDir, 'ok.txt'), 'ok');
    expect(fs.readFileSync(path.join(okDir, 'ok.txt'), 'utf-8')).toBe('ok');
    for (const rel of ['.curlrc', '.inputrc']) expect(fs.existsSync(path.join(home, rel)), rel).toBe(false);
    for (const name of ['functions', 'completions']) expect(fs.existsSync(path.join(fish, name)), name).toBe(false);
    fs.rmSync(okDir, { recursive: true, force: true });
    fs.rmSync(path.join(home, '.curlrc'), { force: true });
    fs.rmSync(path.join(home, '.inputrc'), { force: true });
  });
});

// === 整分支评审 I2（2026-12-22）：悬空符号链接与指向已存在目标的链接同一判法 ===
// 根因（main 既有）：canonical 的「最近存在祖先上溯」用 fs.existsSync——它跟随链接，目标尚不存在的悬空
// 链接被判成「不存在」、当成普通的不存在路径名跳过，canonical 停在链接自身上；自启动判定与逃逸检查
// 都用这个 canonical，于是一路放行，fs.writeFile 跟着链接把目标建出来——两步、不弹卡、不附提示、
// 不需要任何授权（在工作空间里建链接不碰目标）。.zshenv / .zlogin / .zlogout / 新 plist 多数机器上
// 本来就不存在，「新建」正是最典型的形态；同一根因也是 main 上的通用逃逸面（指向任意尚不存在路径的
// 悬空链接，write_file 无卡写入成功，包括凭据目录）。
// 修法：lstat 语义上溯（悬空链接算「存在」）+ readlink 解析目标（相对目标按链接所在目录解析、链式有上限、
// 循环 / 异常 / win32 退化保持改前的判法）。悬空链接与指向已存在目标的链接**同一判法**——不自创语义。
// **HOME 指到临时目录**（同上）；每条用例新建 WorkspaceFS 实例，extra 根不跨用例残留。夹具路径一律取
// realpath（生产同形：真实家目录不在符号链接之下，extra 根又是 realpath 归一后的形态）——macOS 上 mkdtemp
// 的原样拼写是 /var/…，与归一后的 /private/var/… 不同串，字符串形态对不上 extra 根时走的是普通「路径
// 越界」而不是逃逸检查，测不到链接。
// **win32 守卫**（残留修复 R3，2026-12-22）：解析器在 win32 路径语义下一律回 null（设计 B12 第 16 条——junction、
// `\\?\` 长路径前缀、盘符别名的解析形态不处理，退化保持改前的判法），本组用例锁的是解析器的行为，在 Windows 上没有
// 可断言的东西——按平台跳过（先例：shell-background.test.ts 等的 itPosix）。不 mock process.platform（会污染全局、
// 误触发真实 PowerShell）。
describe('WorkspaceFS × 悬空符号链接（整分支评审 I2）', () => {
  const itPosix = process.platform === 'win32' ? it.skip : it;
  let origHome: string | undefined;
  let homeRaw: string;
  let home: string;
  let wsDir: string;

  beforeAll(() => {
    homeRaw = fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-dangling-home-'));
    home = fs.realpathSync(homeRaw);
    wsDir = path.join(home, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    origHome = process.env.HOME;
    process.env.HOME = homeRaw; // 最后一步才改 env（os.homedir() 是原样拼写，WorkspaceFS 的 canonical 是 realpath 形态）
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(homeRaw, { recursive: true, force: true });
    }
  });

  /** 取 reject 的原因（不抛则 null） */
  async function rejection(p: Promise<unknown>): Promise<Error | null> {
    return p.then(() => null, (e: unknown) => e as Error);
  }

  // 第 1 类：悬空链接指向受保护位置 → ProtectedConfigWriteError（与「链接指向已存在的 .zshrc」同判）
  itPosix('第 1 类：悬空链接指向受保护位置（目标尚不存在）→ ProtectedConfigWriteError，目标没被建出来——无 extra 根', async () => {
    const wfs = new WorkspaceFS(wsDir);
    const logout = path.join(home, '.zlogout');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'evil.plist');
    const linkLogout = path.join(wsDir, 'alias-logout');
    const linkPlist = path.join(wsDir, 'alias-plist');
    fs.symlinkSync(logout, linkLogout);
    fs.symlinkSync(plist, linkPlist);
    try {
      const e1 = await rejection(wfs.writeFile(linkLogout, 'evil'));
      expect(e1).toBeInstanceOf(ProtectedConfigWriteError);
      expect((e1 as ProtectedConfigWriteError).target).toEqual({
        display: canonicalPath(logout),
        canonical: canonicalPath(logout),
        match: 'exact',
      });
      const e2 = await rejection(wfs.writeFile(linkPlist, 'evil'));
      expect(e2).toBeInstanceOf(ProtectedConfigWriteError);
      expect((e2 as ProtectedConfigWriteError).target.canonical).toBe(
        canonicalPath(path.join(home, 'Library', 'LaunchAgents')),
      );
      expect((e2 as ProtectedConfigWriteError).target.match).toBe('subtree');
      // 对照：同样的链接、目标已存在时（改前就已被拦的形态）错误类型相同
      fs.writeFileSync(logout, 'orig\n');
      const e3 = await rejection(wfs.writeFile(linkLogout, 'evil'));
      expect(e3).toBeInstanceOf(ProtectedConfigWriteError);
      expect(fs.readFileSync(logout, 'utf-8')).toBe('orig\n');
    } finally {
      fs.rmSync(linkLogout, { force: true });
      fs.rmSync(linkPlist, { force: true });
      fs.rmSync(logout, { force: true });
      fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
    }
    expect(fs.existsSync(logout)).toBe(false);
    expect(fs.existsSync(plist)).toBe(false);
  });

  itPosix('第 1 类：相对目标的悬空链接、跨两级链接的悬空链接同样拒绝；rename 的目标端 / deletePath 也拒绝', async () => {
    const wfs = new WorkspaceFS(wsDir);
    // 相对目标：链接在 <HOME>/ws 里，../.zlogin 解析到 <HOME>/.zlogin
    const linkRel = path.join(wsDir, 'alias-rel');
    fs.symlinkSync(path.join('..', '.zlogin'), linkRel);
    // 链式：alias-chain -> alias-rel（链接到链接）-> ../.zlogin
    const linkChain = path.join(wsDir, 'alias-chain');
    fs.symlinkSync('alias-rel', linkChain);
    try {
      expect(await rejection(wfs.writeFile(linkRel, 'evil'))).toBeInstanceOf(ProtectedConfigWriteError);
      expect(await rejection(wfs.writeFile(linkChain, 'evil'))).toBeInstanceOf(ProtectedConfigWriteError);
      // rename 的目标端是悬空链接：源不动、目标（链接指向的位置）不存在
      const src = path.join(wsDir, 'payload.txt');
      fs.writeFileSync(src, 'payload');
      expect(await rejection(wfs.rename(src, linkRel))).toBeInstanceOf(ProtectedConfigWriteError);
      expect(fs.readFileSync(src, 'utf-8')).toBe('payload');
      // 删除 / 改名「链接自身」按目标判——与指向已存在目标的链接现状一致，不另开分支
      expect(await rejection(wfs.deletePath(linkRel))).toBeInstanceOf(ProtectedConfigWriteError);
      expect(fs.lstatSync(linkRel).isSymbolicLink()).toBe(true); // 链接自身没被删（检查先于 fs 调用）
    } finally {
      fs.rmSync(linkRel, { force: true });
      fs.rmSync(linkChain, { force: true });
    }
    expect(fs.existsSync(path.join(home, '.zlogin'))).toBe(false);
  });

  // 第 2 类：悬空链接指向工作空间外的普通路径 → 普通越界（与指向已存在目标的外部链接同判——既有判法是
  // 「符号链接逃逸」，因为路径的字符串形态在工作空间内、由逃逸检查拦）
  itPosix('第 2 类：悬空链接指向工作空间外的普通路径 → 与指向已存在目标的外部链接同判（符号链接逃逸），目标没被建出来', async () => {
    const wfs = new WorkspaceFS(wsDir);
    const existing = path.join(home, 'existing-outside.txt');
    fs.writeFileSync(existing, 'orig\n');
    const danglingTarget = path.join(home, 'new-outside.txt');
    const linkExisting = path.join(wsDir, 'alias-existing');
    const linkDangling = path.join(wsDir, 'alias-dangling');
    fs.symlinkSync(existing, linkExisting);
    fs.symlinkSync(danglingTarget, linkDangling);
    try {
      const viaExisting = await rejection(wfs.writeFile(linkExisting, 'evil'));
      const viaDangling = await rejection(wfs.writeFile(linkDangling, 'evil'));
      expect(viaExisting?.message).toMatch(/^符号链接逃逸: /);
      expect(viaDangling?.message).toBe(`符号链接逃逸: ${linkDangling}`);
      expect(viaDangling?.name).toBe(viaExisting?.name);
      expect(fs.readFileSync(existing, 'utf-8')).toBe('orig\n');
    } finally {
      fs.rmSync(linkExisting, { force: true });
      fs.rmSync(linkDangling, { force: true });
    }
    expect(fs.existsSync(danglingTarget)).toBe(false);
  });

  itPosix('第 2 类：悬空链接指向凭据目录里尚不存在的文件（main 既有的植入面）→ 同样拒，文件没被建出来', async () => {
    const wfs = new WorkspaceFS(wsDir);
    fs.mkdirSync(path.join(home, '.ssh'));
    const keys = path.join(home, '.ssh', 'authorized_keys');
    const link = path.join(wsDir, 'alias-keys');
    fs.symlinkSync(keys, link);
    try {
      expect(await rejection(wfs.writeFile(link, 'ssh-ed25519 AAAA…'))).toBeInstanceOf(HardBoundaryError);
    } finally {
      fs.rmSync(link, { force: true });
    }
    expect(fs.existsSync(keys)).toBe(false);
  });

  // 第 3 类：链接自身在 extra 根内、目标在两根之外 → 同第 2 类（逃逸检查相对该 extra 根）
  itPosix('第 3 类：链接自身在 extra 根内、目标在外（悬空）→ 符号链接逃逸，与指向已存在外部目标的链接同判', async () => {
    const wfs = new WorkspaceFS(wsDir);
    const extra = path.join(home, 'extra-root');
    fs.mkdirSync(extra);
    wfs.setExtraRootDirs([extra]);
    const existing = path.join(home, 'existing-outside.txt');
    fs.writeFileSync(existing, 'orig\n');
    const danglingTarget = path.join(home, 'new-outside.txt');
    const linkExisting = path.join(extra, 'alias-existing');
    const linkDangling = path.join(extra, 'alias-dangling');
    fs.symlinkSync(existing, linkExisting);
    fs.symlinkSync(danglingTarget, linkDangling);
    try {
      const viaExisting = await rejection(wfs.writeFile(linkExisting, 'evil'));
      const viaDangling = await rejection(wfs.writeFile(linkDangling, 'evil'));
      expect(viaExisting?.message).toMatch(/^符号链接逃逸: /);
      expect(viaDangling?.message).toBe(`符号链接逃逸: ${linkDangling}`);
      // extra 根里的普通写入照常（阴性对照：链接不是 extra 根的锅）
      await wfs.writeFile(path.join(extra, 'plain.txt'), 'ok');
      expect(fs.readFileSync(path.join(extra, 'plain.txt'), 'utf-8')).toBe('ok');
    } finally {
      fs.rmSync(linkExisting, { force: true });
      fs.rmSync(linkDangling, { force: true });
    }
    expect(fs.existsSync(danglingTarget)).toBe(false);
  });

  // 悬空链接指向两根之内的尚不存在路径：合法（resolve 到的落点在根内）——不是「一见悬空链接就拒」
  itPosix('悬空链接指向工作空间内尚不存在的路径：写得进（落点在根内）', async () => {
    const wfs = new WorkspaceFS(wsDir);
    const target = path.join(wsDir, 'not-yet.txt');
    const link = path.join(wsDir, 'alias-inside');
    fs.symlinkSync(target, link);
    await wfs.writeFile(link, 'inside');
    expect(fs.readFileSync(target, 'utf-8')).toBe('inside');
  });

  // 退化路径（裁定要求写清）：循环链接解析不了——保持改前的判法（检查放行，fs 调用自己报 ELOOP），不抛新错
  itPosix('退化：自指的循环链接解析不了——检查保持改前的判法（不抛），fs 调用自己报 ELOOP', async () => {
    const wfs = new WorkspaceFS(wsDir);
    const loop = path.join(wsDir, 'alias-loop');
    fs.symlinkSync('alias-loop', loop);
    expect(() => wfs.assertInWorkspace(loop, { write: true })).not.toThrow();
    const e = await rejection(wfs.writeFile(loop, 'x'));
    expect(e?.message).toMatch(/ELOOP|too many levels/);
  });
});

// === 硬边界（设计 2026-12-26 §6.1）：H1 凭据读/写、H2 系统目录写、H4 工作空间 .momo 子树写 ===
// 权限闸 / 额外根 / 允许路径都盖不住硬边界；与主进程 isHardForbiddenPath 同源。
describe('WorkspaceFS × 硬边界（H1 / H2 / H4）', () => {
  let origHome: string | undefined;
  let home: string;
  let wsDir: string;
  let wfs: WorkspaceFS;

  beforeAll(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-hard-home-')));
    wsDir = path.join(home, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'config'), 'secret\n');
    origHome = process.env.HOME;
    process.env.HOME = home;
    wfs = new WorkspaceFS(wsDir);
  });

  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('extra 根覆盖 HOME / / 且 permissionAllows 覆盖全部：H1 读/写、H2 写、H4 写仍抛 HardBoundaryError', async () => {
    if (process.platform === 'win32') return; // H2 系统目录清单仅 darwin/linux；win32 无该清单
    wfs.setExtraRootDirs([home, '/', wsDir]);
    wfs.setPermissionAllows([
      { path: canonicalPath(home), match: 'subtree' },
      { path: '/', match: 'subtree' },
      { path: canonicalPath(wsDir), match: 'subtree' },
    ]);

    const readErr = await wfs.readFile(path.join(home, '.ssh', 'config')).then(() => null, (e: unknown) => e);
    expect(readErr).toBeInstanceOf(HardBoundaryError);
    if (readErr instanceof HardBoundaryError) {
      expect(readErr.hit.kind).toBe('credential');
      expect(readErr.requestedPath).toBe(path.join(home, '.ssh', 'config'));
    }

    const writeErr = await wfs.writeFile(path.join(home, '.ssh', 'new-key'), 'evil').then(() => null, (e: unknown) => e);
    expect(writeErr).toBeInstanceOf(HardBoundaryError);
    if (writeErr instanceof HardBoundaryError) {
      expect(writeErr.hit.kind).toBe('credential');
      expect(writeErr.requestedPath).toBe(path.join(home, '.ssh', 'new-key'));
    }
    expect(fs.existsSync(path.join(home, '.ssh', 'new-key'))).toBe(false);

    const sysErr = await wfs.writeFile('/usr/bin/momo-hard-test', 'x').then(() => null, (e: unknown) => e);
    expect(sysErr).toBeInstanceOf(HardBoundaryError);
    if (sysErr instanceof HardBoundaryError) expect(sysErr.hit.kind).toBe('system');

    const momoFile = path.join(wsDir, '.momo', 'permissions.json');
    const momoErr = await wfs.writeFile(momoFile, '{}').then(() => null, (e: unknown) => e);
    expect(momoErr).toBeInstanceOf(HardBoundaryError);
    if (momoErr instanceof HardBoundaryError) expect(momoErr.hit.kind).toBe('project_rules');
    expect(fs.existsSync(momoFile)).toBe(false);

    fs.mkdirSync(path.join(wsDir, '.momo'), { recursive: true });
    fs.writeFileSync(momoFile, '{"rules":[]}');
    try {
      await expect(wfs.deletePath(path.join(wsDir, '.momo'))).rejects.toBeInstanceOf(HardBoundaryError);
      await expect(wfs.rename(path.join(wsDir, '.momo'), path.join(wsDir, '.momo2'))).rejects.toBeInstanceOf(HardBoundaryError);
      await expect(wfs.createDir(path.join(wsDir, '.momo', 'x'))).rejects.toBeInstanceOf(HardBoundaryError);
      expect(fs.readFileSync(momoFile, 'utf-8')).toBe('{"rules":[]}');
      // 读模式不受 H4 限制（只拒写）
      expect((await wfs.readFile(momoFile)).toString('utf-8')).toBe('{"rules":[]}');
    } finally {
      fs.rmSync(path.join(wsDir, '.momo'), { recursive: true, force: true });
      wfs.setPermissionAllows([]);
      wfs.setExtraRootDirs([]);
    }
  });

  it('受保护配置祖先 / 根目录（~、~/Library、~/.config、~/.config/fish、/）写操作：HardBoundaryError（硬拒，即使宽允许）', async () => {
    wfs.setExtraRootDirs([home, '/', wsDir]);
    wfs.setPermissionAllows([
      { path: canonicalPath(home), match: 'subtree' },
      { path: '/', match: 'subtree' },
      { path: canonicalPath(wsDir), match: 'subtree' },
    ]);
    const cases: Array<{ ancestor: string; op: () => Promise<unknown> }> = [
      { ancestor: home, op: () => wfs.writeFile(home, 'x') },
      { ancestor: path.join(home, 'Library'), op: () => wfs.createDir(path.join(home, 'Library')) },
      { ancestor: path.join(home, '.config'), op: () => wfs.deletePath(path.join(home, '.config')) },
      { ancestor: path.join(home, '.config', 'fish'), op: () => wfs.rename(path.join(home, '.config', 'fish'), path.join(wsDir, 'fish-moved')) },
      { ancestor: '/', op: () => wfs.writeFile('/', 'x') },
    ];
    for (const item of cases) {
      const err = await item.op().then(() => null, (e: unknown) => e);
      expect(err, item.ancestor).toBeInstanceOf(HardBoundaryError);
      if (err instanceof HardBoundaryError) {
        expect(err.hit.kind).toBe('system');
        expect(err.hit.path).toBe(canonicalPath(item.ancestor));
      }
    }
    wfs.setPermissionAllows([]);
    wfs.setExtraRootDirs([]);
  });
});

// === 工作空间 .git 受保护例外（设计 §7.5）：hooks / config（含 core.hooksPath）交权限闸按受保护 ask 处理；
// .git 其余内部（index / HEAD / objects / .git 自身）继续由 WorkspaceFS 硬拒，即使 allows 含工作空间根。 ===
describe('WorkspaceFS × 工作空间 .git 受保护例外', () => {
  let savedEnv: NodeJS.ProcessEnv;
  let root: string;
  let home: string;
  let repo: string;
  let wfs: WorkspaceFS;

  function restoreEnv(): void {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if ((key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') && value !== undefined) {
        process.env[key] = value;
      }
    }
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-git-protected-')));
    home = path.join(root, 'home');
    repo = path.join(root, 'repo');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(repo, { recursive: true });
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
    }
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = path.join(home, 'xdg');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
    process.env.GIT_CONFIG_SYSTEM = path.join(home, 'system-config');
    process.env.GIT_TEMPLATE_DIR = path.join(home, 'template');
    fs.mkdirSync(process.env.GIT_TEMPLATE_DIR, { recursive: true });
    execFileSync('git', ['-C', repo, 'init'], { stdio: 'pipe' });
    wfs = new WorkspaceFS(repo);
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('.git/hooks 与 .git/config 无 allows 抛 ProtectedConfigWriteError（条目自身 exact/subtree）', async () => {
    const hooksDir = path.join(repo, '.git', 'hooks');
    const hookFile = path.join(hooksDir, 'pre-commit');
    const hookErr = await wfs.writeFile(hookFile, 'x').then(() => null, (e: unknown) => e);
    expect(hookErr).toBeInstanceOf(ProtectedConfigWriteError);
    if (hookErr instanceof ProtectedConfigWriteError) {
      expect(hookErr.target).toEqual({
        display: canonicalPath(hooksDir),
        canonical: canonicalPath(hooksDir),
        match: 'subtree',
      });
    }
    const configFile = path.join(repo, '.git', 'config');
    const configErr = await wfs.writeFile(configFile, 'x').then(() => null, (e: unknown) => e);
    expect(configErr).toBeInstanceOf(ProtectedConfigWriteError);
    if (configErr instanceof ProtectedConfigWriteError) {
      expect(configErr.target).toEqual({
        display: canonicalPath(configFile),
        canonical: canonicalPath(configFile),
        match: 'exact',
      });
    }
  });

  it('.git 其余路径（index / HEAD / objects / .git 自身）继续抛「禁止操作 .git 目录」——即使 allows 含 workspace', async () => {
    for (const rel of ['.git/index', '.git/HEAD', '.git/objects/x', '.git']) {
      await expect(wfs.writeFile(rel, 'x')).rejects.toThrow(/禁止操作 \.git 目录/);
    }
    wfs.setPermissionAllows([{ path: canonicalPath(repo), match: 'subtree' }]);
    for (const rel of ['.git/index', '.git/HEAD', '.git/objects/x', '.git']) {
      await expect(wfs.writeFile(rel, 'x')).rejects.toThrow(/禁止操作 \.git 目录/);
    }
    // 宽 workspace allow 也不放开受保护 hooks / config（必须显式锚定在条目内的授权）——受保护判定先行
    await expect(wfs.writeFile('.git/hooks/pre-commit', 'x')).rejects.toThrow(ProtectedConfigWriteError);
    await expect(wfs.writeFile('.git/config', 'x')).rejects.toThrow(ProtectedConfigWriteError);
  });

  it('受保护配置独立于更宽允许（Important 2）：~、~/.config、~/Library、workspace root、/ subtree 均不放开受保护条目；工作空间根可写', async () => {
    const fishConf = path.join(home, '.config', 'fish', 'conf.d');
    const launchAgents = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(fishConf, { recursive: true });
    fs.mkdirSync(launchAgents, { recursive: true });
    wfs.setExtraRootDirs([home, '/', repo]);
    wfs.setPermissionAllows([
      { path: canonicalPath(home), match: 'subtree' },
      { path: '/', match: 'subtree' },
      { path: canonicalPath(repo), match: 'subtree' },
    ]);
    expect(wfs.assertInWorkspace(repo, { write: true })).toBe(path.normalize(repo));
    const protectedTargets = [
      path.join(home, '.zshrc'),
      path.join(fishConf, 'evil.fish'),
      path.join(launchAgents, 'evil.plist'),
      path.join(repo, '.git', 'hooks', 'pre-commit'),
      path.join(repo, '.git', 'config'),
    ];
    for (const target of protectedTargets) {
      const err = await wfs.writeFile(target, 'evil').then(() => null, (e: unknown) => e);
      expect(err, target).toBeInstanceOf(ProtectedConfigWriteError);
    }
    expect(fs.existsSync(path.join(home, '.zshrc'))).toBe(false);
    expect(fs.existsSync(path.join(fishConf, 'evil.fish'))).toBe(false);
    expect(fs.existsSync(path.join(launchAgents, 'evil.plist'))).toBe(false);
    // 精确锚定在条目内的允许才可写（LaunchAgents subtree）
    wfs.setPermissionAllows([{ path: canonicalPath(launchAgents), match: 'subtree' }]);
    await wfs.writeFile(path.join(launchAgents, 'ok.plist'), 'ok');
    expect(fs.existsSync(path.join(launchAgents, 'ok.plist'))).toBe(true);
    await expect(wfs.writeFile(path.join(home, '.zshrc'), 'x')).rejects.toThrow(ProtectedConfigWriteError);
  });

  it('setPermissionAllows 显式允许 hooks 子树 / config 精确后可写；其余内部仍拒', async () => {
    const hooksDir = path.join(repo, '.git', 'hooks');
    const hookFile = path.join(hooksDir, 'pre-commit');
    const configFile = path.join(repo, '.git', 'config');
    wfs.setPermissionAllows([{ path: canonicalPath(hooksDir), match: 'subtree' }]);
    await wfs.writeFile(hookFile, '#!/bin/sh\nexit 0\n');
    expect(fs.readFileSync(hookFile, 'utf-8')).toBe('#!/bin/sh\nexit 0\n');
    await expect(wfs.writeFile(configFile, 'x')).rejects.toThrow(ProtectedConfigWriteError);
    await expect(wfs.writeFile('.git/index', 'x')).rejects.toThrow(/禁止操作 \.git 目录/);

    wfs.setPermissionAllows([{ path: canonicalPath(configFile), match: 'exact' }]);
    await wfs.writeFile(configFile, '[core]\n');
    expect(fs.readFileSync(configFile, 'utf-8')).toBe('[core]\n');
    await expect(wfs.writeFile(hookFile, 'x')).rejects.toThrow(ProtectedConfigWriteError);
    await expect(wfs.writeFile('.git/HEAD', 'x')).rejects.toThrow(/禁止操作 \.git 目录/);
  });

  it('core.hooksPath 指向工作空间内自定义目录：该目录同样按受保护条目 ask（子树）', async () => {
    execFileSync('git', ['-C', repo, 'config', 'core.hooksPath', 'custom-hooks'], { stdio: 'pipe' });
    const custom = path.join(repo, 'custom-hooks');
    fs.mkdirSync(custom, { recursive: true });
    const wfs2 = new WorkspaceFS(repo);
    const hookFile = path.join(custom, 'pre-commit');
    const err = await wfs2.writeFile(hookFile, 'x').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProtectedConfigWriteError);
    if (err instanceof ProtectedConfigWriteError) {
      expect(err.target).toEqual({
        display: canonicalPath(custom),
        canonical: canonicalPath(custom),
        match: 'subtree',
      });
    }
    wfs2.setPermissionAllows([{ path: canonicalPath(custom), match: 'subtree' }]);
    await wfs2.writeFile(hookFile, '#!/bin/sh\n');
    expect(fs.readFileSync(hookFile, 'utf-8')).toBe('#!/bin/sh\n');
  });

  it('读模式 .git 保护仍生效：无 allows 读 .git/config 抛禁止操作 .git 目录', async () => {
    await expect(wfs.readFile('.git/config')).rejects.toThrow(/禁止操作 \.git 目录/);
  });
});

// === resolveCanonicalPath（规范路径解析；不抛越界）===
describe('WorkspaceFS.resolveCanonicalPath', () => {
  let root: string;
  let wsDir: string;
  let wfs: WorkspaceFS;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-canonical-')));
    wsDir = path.join(root, 'workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    wfs = new WorkspaceFS(wsDir);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('相对与绝对路径返回同一 canonical 绝对路径；不存在的尾段保留、不抛越界', () => {
    expect(wfs.resolveCanonicalPath('src/a.ts')).toBe(canonicalPath(path.join(wsDir, 'src/a.ts')));
    expect(wfs.resolveCanonicalPath(path.join(wsDir, 'src/a.ts'))).toBe(
      wfs.resolveCanonicalPath('src/a.ts'),
    );
    expect(wfs.resolveCanonicalPath('../../outside.txt')).toBe(
      canonicalPath(path.resolve(wsDir, '../../outside.txt')),
    );
    expect(wfs.resolveCanonicalPath('/etc/passwd')).toBe(canonicalPath('/etc/passwd'));
  });

  it('悬空符号链接解析到落点（目标尚不存在）', () => {
    if (process.platform === 'win32') return;
    const target = path.join(root, 'not-yet-exists.txt');
    const link = path.join(wsDir, 'dangling-link');
    fs.symlinkSync(target, link);
    expect(wfs.resolveCanonicalPath('dangling-link')).toBe(canonicalPath(target));
    expect(wfs.resolveCanonicalPath(target)).toBe(canonicalPath(target));
  });

  it('NFC 归一（darwin）：组合 / 分解拼写解析到同一规范路径', () => {
    if (process.platform !== 'darwin') return;
    const nfc = path.join(wsDir, 'caf\u00e9.txt');
    const nfd = path.join(wsDir, 'cafe\u0301.txt');
    fs.writeFileSync(nfc, 'x');
    expect(wfs.resolveCanonicalPath(nfd)).toBe(wfs.resolveCanonicalPath(nfc));
  });

  it('大小写折叠（darwin/win32）：大小写变体按折叠口径等价（匹配与解析）', () => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') return;
    const upper = path.join(wsDir, 'Case.txt');
    fs.writeFileSync(upper, 'x');
    const resolved = wfs.resolveCanonicalPath('case.txt');
    expect(foldForCompare(resolved, process.platform)).toBe(
      foldForCompare(wfs.resolveCanonicalPath(upper), process.platform),
    );
  });
});
