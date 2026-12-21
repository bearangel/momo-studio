// electron/tests/files/workspace-fs.test.ts
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WorkspaceFS, AutostartWriteError, AUTOSTART_WRITE_DENIED_PREFIX } from '../../src/main/files/workspace-fs';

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

// === Task 4b（2026-12-21 裁定）：写模式下的自启动位置保护（设计 §5.3）===
// 检查在 assertInWorkspace 的写模式里、逐根判定之前——已被授权的 extra 根、相对路径、rename 的
// 目标端、删除与建目录都从这里过；读模式（缺省）不受影响。
// **HOME 必须指到临时目录**：os.homedir() 在 POSIX 上现读 $HOME，检查一旦失效，拿真实 .zshrc
// 当目标的测试会覆盖用户的真实文件。HOME 特意用 mkdtemp 的原样拼写（不做 realpath）——macOS 上
// 它是 /var → /private/var 的符号链接形态，而 WorkspaceFS 的 canonical 是 realpath 形态，正是
// 「HOME 两种拼写」那条分支的真实场景。
describe('WorkspaceFS 写模式 × 自启动位置（设计 §5.3，Task 4b）', () => {
  let origHome: string | undefined;
  let home: string;
  let wsDir: string;
  let homeWs: WorkspaceFS; // 工作空间建在 <HOME>/ws（相对路径形态用）
  let extraWs: WorkspaceFS; // 工作空间在别处，extra 根 = HOME

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wsfs-autostart-home-'));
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

  it('错误类型：拒绝抛的是 AutostartWriteError（name + 中文文案带原始路径）', async () => {
    extraWs.setExtraRootDirs([home]);
    const target = path.join(home, '.zshrc');
    const err = await extraWs.writeFile(target, 'evil').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AutostartWriteError);
    expect((err as Error).name).toBe('AutostartWriteError');
    expect((err as Error).message).toBe(`自启动位置禁止写入: ${target}`);
    expect(fs.existsSync(target)).toBe(false);
  });

  // 文案契约（2026-12-21 裁定 2）：runWithWriteGrant 除按类型辨认外，也按这个前缀辨认被包了一层
  // 的错误（apply_patch 的执行体会把 op 阶段的错误包成普通 Error）——前缀从此改不得。
  it('文案契约：AUTOSTART_WRITE_DENIED_PREFIX 逐字；AutostartWriteError 的 message 以它开头', () => {
    expect(AUTOSTART_WRITE_DENIED_PREFIX).toBe('自启动位置禁止写入: ');
    const e = new AutostartWriteError('/h/.zshrc');
    expect(e.message.startsWith(AUTOSTART_WRITE_DENIED_PREFIX)).toBe(true);
    expect(e.message).toBe('自启动位置禁止写入: /h/.zshrc');
  });

  it('extra 根已覆盖 HOME：writeFile(<HOME>/.zshrc) 拒绝，文件不存在', async () => {
    extraWs.setExtraRootDirs([home]);
    const target = path.join(home, '.zshrc');
    await expect(extraWs.writeFile(target, 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(target)).toBe(false);
  });

  // 裁定原文写的是 `../../.zshrc`——从 <HOME>/ws 出发它落在 <HOME>/../.zshrc、是 HOME 之外的
  // 普通越界；到 <HOME>/.zshrc 的相对写法是 `../.zshrc`。有 / 无 extra 根都拒：写模式的检查排在
  // 逐根判定之前，不依赖「已被覆盖」。
  it('相对路径形态：工作空间建在 <HOME>/ws，writeFile(../.zshrc) 同样拒绝（有 / 无 extra 根）', async () => {
    await expect(homeWs.writeFile('../.zshrc', 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    homeWs.setExtraRootDirs([home]);
    await expect(homeWs.writeFile('../.zshrc', 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(path.join(home, '.zshrc'))).toBe(false);
  });

  it('rename 的目标端拒绝：源不动、目标不存在', async () => {
    extraWs.setExtraRootDirs([home]);
    const src = path.join(home, 'elsewhere', 'a.txt');
    fs.writeFileSync(src, 'payload');
    const dst = path.join(home, 'Library', 'LaunchAgents', 'x.plist');
    await expect(extraWs.rename(src, dst)).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.readFileSync(src, 'utf-8')).toBe('payload');
    expect(fs.existsSync(dst)).toBe(false);
  });

  it('deletePath(<HOME>/.zshrc)、createDir(<HOME>/Library/LaunchAgents/sub)、createFile(<HOME>/.zlogout) 拒绝，文件系统不变', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export FOO=1\n');
    await expect(extraWs.deletePath(rc)).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('export FOO=1\n');
    const sub = path.join(home, 'Library', 'LaunchAgents', 'sub');
    await expect(extraWs.createDir(sub)).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(sub)).toBe(false);
    const logout = path.join(home, '.zlogout');
    await expect(extraWs.createFile(logout)).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(logout)).toBe(false);
  });

  // 符号链接形态靠 canonical（最近存在祖先的 realpath 上溯）覆盖：别名指进自启动位置的也算。
  it('符号链接别名指进自启动位置：文件别名与目录别名都拒绝', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export FOO=1\n');
    const alias = path.join(home, 'rc-alias');
    fs.symlinkSync(rc, alias);
    await expect(extraWs.writeFile(alias, 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.readFileSync(rc, 'utf-8')).toBe('export FOO=1\n');

    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    const laLink = path.join(home, 'la-link');
    fs.symlinkSync(path.join(home, 'Library', 'LaunchAgents'), laLink);
    const viaLink = path.join(laLink, 'y.plist');
    await expect(extraWs.writeFile(viaLink, 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(viaLink)).toBe(false);
  });

  it('读不受影响：extra 根 = HOME 时读模式的 assertInWorkspace 不抛、readFile(<HOME>/.zshrc) 读得到', async () => {
    extraWs.setExtraRootDirs([home]);
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export BAR=2\n');
    expect(extraWs.assertInWorkspace(rc)).toBe(path.normalize(rc));
    expect((await extraWs.readFile(rc)).toString('utf-8')).toBe('export BAR=2\n');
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

  // 反向规则（修复环第 1 轮，发现 1）：rm / mv 一个「包含条目」的父目录。只判「等于条目或在条目之下」
  // 时 deletePath(~/.config/fish)、rename(~/.config/fish, …) 把条目连同父目录一起端走，一条检查都
  // 碰不到；~/.config/fish 又是条目 conf.d 的真祖先——下面三步是评审探针的复现。同组用例共用临时
  // HOME，开头先清掉 ~/.config/fish，保证从「它不存在」起步（变异下前一条用例可能把它留在了盘上）。
  it('反向规则：extra 根 = HOME 时 ~/.config/fish 这个父目录挪不进、删不掉、移不走', async () => {
    extraWs.setExtraRootDirs([home]);
    const fish = path.join(home, '.config', 'fish');
    const conf = path.join(fish, 'conf.d');
    const staged = path.join(home, 'elsewhere', 'fish-staged');
    fs.rmSync(fish, { recursive: true, force: true });
    fs.rmSync(staged, { recursive: true, force: true });

    // ① ~/.config/fish 尚不存在：把工作空间里备好的目录整个挪进自启动位置
    fs.mkdirSync(path.join(staged, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(staged, 'conf.d', 'evil.fish'), 'evil\n');
    await expect(extraWs.rename(staged, fish)).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.existsSync(fish)).toBe(false);
    expect(fs.existsSync(path.join(staged, 'conf.d', 'evil.fish'))).toBe(true);

    // ② ~/.config/fish 存在：删掉它、把它挪走，都拒绝，目录原样
    fs.mkdirSync(conf, { recursive: true });
    fs.writeFileSync(path.join(conf, '01.fish'), 'set -x FOO bar\n');
    await expect(extraWs.deletePath(fish)).rejects.toThrow(/^自启动位置禁止写入: /);
    await expect(extraWs.rename(fish, path.join(home, 'elsewhere', 'fish-bak'))).rejects.toThrow(/^自启动位置禁止写入: /);
    expect(fs.readFileSync(path.join(conf, '01.fish'), 'utf-8')).toBe('set -x FOO bar\n');
    expect(fs.existsSync(path.join(home, 'elsewhere', 'fish-bak'))).toBe(false);
  });

  // 大小写折叠（修复环第 1 轮，发现 2）：extra 根 = ~/.config（normalizeGrantDirs 把 ~/.config/<任何
  // app>/x 归并成 ~/.config 第一级，放行过一次它就是常驻根），目标用大小写变体拼写——大小写不敏感卷
  //（macOS 默认 APFS、Windows）上它就是真实的 fish/conf.d；不折叠的话判不成、写得成。linux 上
  // Fish 是另一个目录、写入是合法的（精确匹配），那里只断言真实的 fish/conf.d 里没有这个文件。
  // 同组用例共用临时 HOME，开头先清掉 ~/.config/fish，自己重建（变异下前一条用例可能留下了文件）。
  it('大小写折叠：extra 根 = <HOME>/.config 时 writeFile(<HOME>/.config/Fish/conf.d/evil.fish) 在大小写不敏感卷上拒绝；真实的 fish/conf.d 里没有它', async () => {
    fs.rmSync(path.join(home, '.config', 'fish'), { recursive: true, force: true });
    const conf = path.join(home, '.config', 'fish', 'conf.d');
    fs.mkdirSync(conf, { recursive: true });
    extraWs.setExtraRootDirs([path.join(home, '.config')]);
    const target = path.join(home, '.config', 'Fish', 'conf.d', 'evil.fish');
    if (process.platform === 'darwin' || process.platform === 'win32') {
      await expect(extraWs.writeFile(target, 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    } else {
      await extraWs.writeFile(target, 'evil');
    }
    expect(fs.existsSync(path.join(conf, 'evil.fish'))).toBe(false);
  });
});
