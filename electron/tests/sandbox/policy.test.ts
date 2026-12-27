// electron/tests/sandbox/policy.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPolicy, sensitiveCandidates, autostartProtectedPaths, autostartProtectedAncestorDirs, isProtectedWritePath, FULL_DISK_WRITE_DENY_DARWIN, FULL_DISK_WRITE_DENY_LINUX, FULL_DISK_WRITE_REALLOW, OPEN_EXTERNAL_DENY_SERVICES } from '../../src/main/sandbox/policy';
import { splitProtectedPaths } from '../../src/main/agent/tools/sandbox-write-hint';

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
    // 整分支评审 M5（台账 51）：只查整条不够——拦不住「只挡 ~/.docker/config.json」的回退；.docker 之下不得有任何条目
    const docker = path.join(home, '.docker');
    expect(list.filter((p) => p === docker || p.startsWith(`${docker}${path.sep}`))).toEqual([]);
    for (const seg of [['.ssh'], ['.gnupg'], ['.aws'], ['.config', 'gcloud'], ['.kube']]) {
      expect(list).toContain(path.join(home, ...seg));
    }
    expect(list).toContain(path.join(home, '.netrc'));
  });

  it('autostartProtectedPaths：固定超集 22 条、顺序锁定', () => {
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
      ['.config', 'fish', 'functions'], ['.config', 'fish', 'completions'],
      ['.curlrc'], ['.inputrc'],
      ['.xonshrc'],
      ['.config', 'nushell'],
    ].map((seg) => path.join(home, ...seg));
    expect(autostartProtectedPaths(home)).toEqual(expected);
  });

  it('buildPolicy 包含自启动清单与 gitconfig，不做存在性过滤', () => {
    const p = buildPolicy(tmp, false);
    expect(p.protectedConfigPaths).toEqual([...autostartProtectedPaths(fs.realpathSync(os.homedir())), path.join(p.homeDir, '.gitconfig')]);
    for (const x of p.protectedConfigPaths) expect(x.startsWith(p.homeDir)).toBe(true);
  });

  it('工作空间受保护配置、授权与项目规则目录按原样组装', () => {
    const hook = path.join(tmp, '.git/hooks');
    const allow = [{ path: hook, match: 'subtree' as const }];
    const p = buildPolicy(tmp, false, [], 'confined', false, { workspaceProtectedPaths: [hook], protectedAllowPaths: allow });
    expect(p.protectedConfigPaths).toContain(hook);
    expect(p.protectedConfigAllowPaths).toEqual([{ ...allow[0], path: path.join(fs.realpathSync(tmp), '.git/hooks') }]);
    expect(p.projectRulesDir).toBe(path.join(fs.realpathSync(tmp), '.momo'));
    expect(p.ancestorMode).toBe('literal');
    expect(p.hardOperationDenies).toEqual({ sysctlWrite: false, machPrivTaskPort: false });
  });

  it('受保护链接、项目规则链接与 Git 父目录都保留真实落点', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-home-'));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const resolvedHome = fs.realpathSync(home);
      const target = path.join(resolvedHome, 'rc-target');
      fs.symlinkSync(target, path.join(home, '.zshrc'));
      fs.symlinkSync('rules-target', path.join(tmp, '.momo'));
      const ws = fs.realpathSync(tmp);
      const p = buildPolicy(tmp, false, [], 'confined', false, { workspaceProtectedPaths: [path.join(ws, '.git/hooks'), path.join(ws, '.git/config')], protectedAllowPaths: [{ path: path.join(home, '.zshrc'), match: 'exact' }] });
      expect(p.protectedConfigPaths).toContain(path.join(resolvedHome, '.zshrc'));
      expect(p.protectedConfigPaths).toContain(target);
      expect(p.protectedConfigAllowPaths).toEqual([{ path: target, match: 'exact' }]);
      expect(p.projectRulesDir).toBe(path.join(ws, '.momo'));
      expect(p.projectRulesTargetDir).toBe(path.join(ws, 'rules-target'));
      expect(p.protectedConfigParentPaths).toEqual([path.join(ws, '.git')]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('显式规则编译过滤硬边界，保留 usr/local 例外与普通路径', () => {
    const home = fs.realpathSync(os.homedir());
    const bad = [path.join(home, '.ssh', 'key'), path.join(tmp, '.momo', 'permissions.json'), '/usr/bin/protected'];
    const good = ['/usr/local/bin/tool', path.join(tmp, 'ordinary')];
    const rules = [...bad, ...good].map((p) => ({ path: p, match: 'exact' as const }));
    const p = buildPolicy(tmp, false, [], 'confined', false, { ruleWriteAllowPaths: rules, ruleWriteDenyPaths: rules, protectedAllowPaths: rules });
    expect(p.ruleWriteAllowPaths).toEqual(rules.slice(bad.length));
    expect(p.ruleWriteDenyPaths).toEqual(rules.slice(bad.length));
    expect(p.protectedConfigAllowPaths).toEqual([rules[bad.length], { ...rules[bad.length + 1], path: path.join(fs.realpathSync(tmp), 'ordinary') }]);
  });

  // 整分支评审 I1（2026-12-22）：rename(2) 只在源路径与目标路径两个路径上授权——把备好的目录整体改名到
  // 某个条目的父 / 祖先目录上，授权落在祖先路径上、不碰任何条目路径，逐条目 subpath deny 盖不住。堵法是
  // 对「条目的真祖先目录」各一条 literal deny，祖先清单由 autostartProtectedPaths **派生**、不另写一份。
  it('autostartProtectedAncestorDirs：由清单派生——条目的全部真祖先目录去重，浅的在前（当前清单恰为 ~、~/Library、~/.config、~/.config/fish 四条）', () => {
    const home = '/home/t';
    const derived = autostartProtectedAncestorDirs(home);
    // 期望值用 path.join 构造（win32 上正斜杠字面量必红，CI 的 windows job 跑本套件）；条目与顺序即锁
    expect(derived).toEqual([
      path.join(home),
      path.join(home, 'Library'),
      path.join(home, '.config'),
      path.join(home, '.config', 'fish'),
    ]);
    // 派生关系：每条都至少是一个清单条目的真祖先（按段算），且每个清单条目的每个真祖先都在里面；
    // 不越过 home（home 之上的目录不进清单）
    const entries = autostartProtectedPaths(home);
    for (const a of derived) expect(entries.some((e) => e.startsWith(`${a}${path.sep}`)), a).toBe(true);
    for (const e of entries) {
      for (let cur = path.dirname(e); ; cur = path.dirname(cur)) {
        expect(derived, `${e} 的祖先 ${cur}`).toContain(cur);
        if (cur === home) break;
      }
    }
    expect(derived.every((a) => a === home || a.startsWith(`${home}${path.sep}`))).toBe(true);
    // 浅的在前：家目录第一；同一深度按清单里首次出现的次序（Library 来自第 1 条、.config 来自靠后的 fish / nushell 条目）
    expect(derived.indexOf(path.join(home))).toBe(0);
    expect(derived.indexOf(path.join(home, 'Library'))).toBeLessThan(derived.indexOf(path.join(home, '.config')));
    expect(derived.indexOf(path.join(home, '.config'))).toBeLessThan(derived.indexOf(path.join(home, '.config', 'fish')));
  });

  it('buildPolicy 把祖先清单透传进 protectedWriteAncestorDirs——与 protectedWritePaths 同源（同一个 home 派生）', () => {
    const p = buildPolicy(tmp, false);
    expect(p.protectedWriteAncestorDirs).toEqual(autostartProtectedAncestorDirs(p.homeDir));
    expect(p.protectedWriteAncestorDirs).toEqual(autostartProtectedAncestorDirs(fs.realpathSync(os.homedir())));
    for (const x of p.protectedWriteAncestorDirs) expect(x.startsWith(p.homeDir)).toBe(true);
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

// === Task 4b（2026-12-21 裁定）：文件写侧的自启动位置判定，住 policy.ts（叶子模块）===
// 唯一的调用点：WorkspaceFS 写模式的 assertInWorkspace（传 canonical）——工具的写意图预检与
// 写方法都从这里过。归一 realpath 优先、resolve 兜底。两条规则：等于条目或在条目之下、是条目的真祖先
//（两条 bash 侧的 splitProtectedPaths 都有——反向那条自残留修复 R2 起）；darwin / win32 上大小写折叠比较。
describe('isProtectedWritePath（文件写侧的自启动位置判定，Task 4b）', () => {
  it('自启动文件与目录前缀命中；兄弟路径不命中', () => {
    expect(isProtectedWritePath('/h/.zshrc', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/Library/LaunchAgents/x.plist', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/.zshrc.bak', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/Library/Caches', '/h')).toBe(false);
  });

  it('.. 段词法消解后再判（不存在的路径 realpath 兜底为 resolve）', () => {
    expect(isProtectedWritePath('/h/Library/Caches/../LaunchAgents/x.plist', '/h')).toBe(true);
  });

  // 反向规则（修复环第 1 轮，发现 1）：rm / mv 一个「包含条目」的父目录（~/.config/fish、~/.config、
  // ~/Library、~）同样改动自启动状态——只判「等于或在之下」的话 deletePath(~/.config/fish) 不命中
  // 任何检查。与条目无关的路径（含 ~/.config/<别的 app>）不受影响。
  it('反向规则：条目的真祖先也命中（/h、/h/Library、/h/.config、/h/.config/fish）；与条目无关的不命中', () => {
    expect(isProtectedWritePath('/h', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/Library', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/.config', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/.config/fish', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/dev', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/.config/foo', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/.config/foo/x.conf', '/h')).toBe(false);
    // 「真祖先」按段算：只是条目路径的字符串前缀、自己不是一个目录段的不算
    expect(isProtectedWritePath('/h/.config/f', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/L', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/.z', '/h')).toBe(false);
  });

  // 大小写折叠（修复环第 1 轮，发现 2）：macOS 默认 APFS 与 Windows 的卷大小写不敏感，而归一用的
  // fs.realpathSync（JS 实现）在大小写不敏感卷上保留输入拼写（.zshrc 存在时 realpathSync(~/.ZSHRC)
  // 返回 …/.ZSHRC）——不折叠的话 ~/.config/Fish/conf.d/x 对不上清单里的 fish/conf.d。清单条目里
  // Library / LaunchAgents 有大写，所以两侧都折。linux 精确比较。按 process.platform 写条件期望，
  // 不 mock process.platform。
  it('大小写折叠：/h/Library/LAUNCHagents/x.plist 在 darwin / win32 上命中，linux 上不命中', () => {
    const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
    expect(isProtectedWritePath('/h/Library/LAUNCHagents/x.plist', '/h')).toBe(caseInsensitive);
    expect(isProtectedWritePath('/h/.CONFIG/FISH/CONF.D/evil.fish', '/h')).toBe(caseInsensitive);
  });

  // Unicode 归一化（整分支评审 M2，2026-12-22）：APFS 归一化不敏感——家目录名含可分解字符时，HOME 取 NFC、
  // 路径用 NFD 拼写（或反过来）是同一个目录；只做小写折叠的话判成不命中，extra 根也用另一种拼写时
  // writeFile 把 conf.d/evil.fish 写了进去（评审探针）。darwin 上两侧一起归一到 NFC 再比；linux 精确比较、
  // win32 只折大小写，都不动。按 process.platform 写条件期望，不 mock process.platform。
  it('Unicode 归一化：家目录名的 NFC / NFD 两种拼写在 darwin 上是同一个路径——命中；linux / win32 不归一', () => {
    const nfcHome = '/Users/café';
    const nfdHome = '/Users/cafe\u0301';
    expect(nfcHome.normalize('NFD')).toBe(nfdHome); // 前提：确实是同一目录的两种拼写
    const normalize = process.platform === 'darwin';
    // 清单按一种拼写建、路径用另一种拼写（文件与目录两种条目）
    expect(isProtectedWritePath(`${nfdHome}/.zshrc`, nfcHome)).toBe(normalize);
    expect(isProtectedWritePath(`${nfcHome}/.config/fish/conf.d/evil.fish`, nfdHome)).toBe(normalize);
    // 归一化与大小写折叠叠加
    expect(isProtectedWritePath(`${nfdHome}/Library/LAUNCHagents/x.plist`, nfcHome)).toBe(normalize);
    // 邻居不算：归一化不改变「等于条目或在条目之下」的规则
    expect(isProtectedWritePath(`${nfdHome}/.zshrc.bak`, nfcHome)).toBe(false);
    expect(isProtectedWritePath(`${nfdHome}/.config/foo/x.conf`, nfcHome)).toBe(false);
  });

  // $HOME 可以是符号链接形态（macOS 的 /var → /private/var、Linux 的 /home → /data/home）。
  // 调用方 WorkspaceFS 传进来的是 realpath 形态的 canonical；直接传 $HOME 原样拼写下不存在的路径
  // （realpath 抛错、落到 resolve，仍是原样拼写）也认——清单只按一种拼写建的话另一种漏网。
  it('HOME 是符号链接形态时两种拼写都认：原样拼写（$HOME 前缀的路径）与 realpath（WorkspaceFS 的 canonical）', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-home-'));
    try {
      const real = path.join(tmp, 'real-home');
      fs.mkdirSync(real);
      const realCanon = fs.realpathSync(real); // 完全解析过的拼写——WorkspaceFS 的 canonical 形态
      const link = path.join(tmp, 'link-home');
      fs.symlinkSync(realCanon, link);
      expect(fs.realpathSync(link)).not.toBe(link); // 前提：确实是符号链接形态
      expect(isProtectedWritePath(path.join(link, '.zshrc'), link)).toBe(true); // $HOME 原样拼写
      expect(isProtectedWritePath(path.join(realCanon, '.zshrc'), link)).toBe(true); // realpath 拼写
      expect(isProtectedWritePath(path.join(realCanon, '.zshrc.bak'), link)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // 同步锁：命中规则在 sandbox-write-hint.ts 的 splitProtectedPaths 里还有一份——policy.ts 不能 import 它
  //（会成环）。正向那条（p === x || p.startsWith(x + '/')）与反向那条（条目的真祖先 x.startsWith(p + '/')）
  // 两侧都有：反向规则自残留修复 R2（2026-12-22）起 bash 侧同做——整分支评审修复波 A1 给祖先目录加了
  // literal 写 deny 之后，对祖先目录自身的操作被内核拒绝、报错行给的就是祖先路径，提示层不认它就弹一张
  // 放不开的授权卡。所以四类输入（等于条目 / 在条目之下 / 条目的真祖先 / 与条目无关）两侧必须同答案。
  // 大小写折叠只在文件写侧（bash 侧由 seatbelt 在内核层拦、不经这行比较），大小写变体的输入不在这张表里，
  // 由「大小写折叠」那条锁把守；Unicode 归一化两侧同做（修复波 A10），由下面那条锁把守。
  // home 取两种拼写各跑一遍：/h 与真实的 /Users/<user> 形态。
  it('与 splitProtectedPaths 的命中规则同步（含祖先形态的输入——两侧同一个答案）', () => {
    for (const home of ['/h', '/Users/u']) {
      const rel = [
        // 等于条目（文件与目录条目）
        '.zshrc',
        '.config/nushell',
        'Library/LaunchAgents',
        // 等于条目——2026-12-26 扩充
        '.curlrc', '.inputrc', '.config/fish/functions', '.config/fish/completions',
        // 在条目之下
        'Library/LaunchAgents/x.plist',
        '.config/fish/conf.d/01.fish',
        '.config/fish/functions/x.fish', '.config/fish/completions/x.fish',
        // 条目的真祖先（残留修复 R2）：~、~/Library、~/.config、~/.config/fish
        '',
        'Library',
        '.config',
        '.config/fish',
        // 与条目无关
        '.zshrc.bak',
        'Library/Caches',
        '.config/foo/x.conf',
        '.curlrc.bak', '.inputrc.bak', '.config/fish/momo-newdir',
        'dev',
      ];
      for (const r of rel) {
        const p = r === '' ? home : `${home}/${r}`;
        const fileSide = isProtectedWritePath(p, home);
        const bashSide = splitProtectedPaths([p], autostartProtectedPaths(home)).protectedHit;
        expect(fileSide, `${p} @ ${home}`).toBe(bashSide);
        // 祖先形态两侧都必须是真命中（不是「两侧都 false」的空转）
        if (r === '' || r === 'Library' || r === '.config' || r === '.config/fish') {
          expect(fileSide, `${p} @ ${home} 应命中反向规则`).toBe(true);
        }
      }
    }
  });

  // 整分支评审修复波 A10（2026-12-22）：bash 侧的 splitProtectedPaths 在 darwin 上同做 NFC 归一化——与文件写侧
  // 同一个 nfcIfDarwin、同一个判法。APFS 归一化不敏感：家目录名含可分解字符时，HOME 取 NFC、路径用 NFD 拼写
  //（或反过来）是同一个目录；提示层此前只做精确比较，另一种拼写的自启动路径认不出，写失败照常走授权卡
  //（授权卡放不开它）。linux 精确比较、win32 不动——两侧都不命中。按 process.platform 写条件期望，不 mock。
  it('同步锁（Unicode 归一化）：NFC / NFD 两种拼写的自启动路径两侧同一个答案——darwin 都命中，linux / win32 都不命中', () => {
    const nfcHome = '/Users/café';
    const nfdHome = '/Users/cafe\u0301';
    expect(nfcHome.normalize('NFD')).toBe(nfdHome); // 前提：确实是同一目录的两种拼写
    const crossSpelling = process.platform === 'darwin';
    const cases: Array<[home: string, p: string, expected: boolean]> = [
      // 清单按一种拼写建、路径用另一种拼写（文件与目录两种条目）
      [nfcHome, `${nfdHome}/.zshrc`, crossSpelling],
      [nfdHome, `${nfcHome}/.config/fish/conf.d/evil.fish`, crossSpelling],
      [nfcHome, `${nfdHome}/Library/LaunchAgents/x.plist`, crossSpelling],
      // 同一种拼写：与平台无关地命中
      [nfcHome, `${nfcHome}/.zshrc`, true],
      [nfdHome, `${nfdHome}/.zshrc`, true],
      // 邻居不算：归一化不改变「等于条目或在条目之下」的规则
      [nfcHome, `${nfdHome}/.zshrc.bak`, false],
      [nfcHome, `${nfdHome}/.config/foo/x.conf`, false],
    ];
    for (const [home, p, expected] of cases) {
      expect(isProtectedWritePath(p, home), `${p} @ ${JSON.stringify(home)}`).toBe(expected);
      expect(splitProtectedPaths([p], autostartProtectedPaths(home)).protectedHit, `${p} @ ${JSON.stringify(home)}`).toBe(expected);
    }
  });
});

// === 2026-12-24 设计 §5.2：沙箱「打开外部应用」开关 ===
describe('打开外部应用（2026-12-24 设计 §5.2）', () => {
  let tmp: string;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-open-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('OPEN_EXTERNAL_DENY_SERVICES 形态锁：恰为设计稿附录 A 定稿的那几个，顺序一致', () => {
    // 探针实测最小充分集是前两条，第三条按「只增不减」保留；顺序即 macos.ts 的渲染顺序
    expect([...OPEN_EXTERNAL_DENY_SERVICES]).toEqual([
      'com.apple.coreservices.quarantine-resolver',
      'com.apple.lsd.mapdb',
      'com.apple.lsd.modifydb',
    ]);
  });

  it('buildPolicy 缺省 allowOpenExternal=false；第 5 参为 true 时透传', () => {
    expect(buildPolicy(tmp, false).allowOpenExternal).toBe(false);
    expect(buildPolicy(tmp, true, [], 'full-disk').allowOpenExternal).toBe(false);
    expect(buildPolicy(tmp, false, [], 'confined', true).allowOpenExternal).toBe(true);
    expect(buildPolicy(tmp, false, [], 'full-disk', true).allowOpenExternal).toBe(true);
    expect(buildPolicy(tmp, false, [], 'confined', false).allowOpenExternal).toBe(false);
  });
});
