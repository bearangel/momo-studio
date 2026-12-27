// electron/tests/sandbox/policy.test.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPolicy, sensitiveCandidates, autostartProtectedPaths, autostartProtectedAncestorDirs, FULL_DISK_WRITE_DENY_DARWIN, FULL_DISK_WRITE_DENY_LINUX, FULL_DISK_WRITE_REALLOW, OPEN_EXTERNAL_DENY_SERVICES } from '../../src/main/sandbox/policy';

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
