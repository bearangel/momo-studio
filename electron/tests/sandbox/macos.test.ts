// electron/tests/sandbox/macos.test.ts
// Seatbelt 无法在 Linux 容器实测——快照测试锁 profile 字符串，
// macOS 主机验收（spec §8）负责真机迭代。
// 2026-12-19 设计起 profile 是「默认放行加四条核心拒绝」（设计 §3 / §5.1）：本文件锁
// 骨架、四条核心各自的规则与四条顺序约束，外加原则锁（不得出现兼容性的逐项 allow，
// 设计 §2.3 反目标）。真实 sandbox-exec 的行为不在这里验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renderSeatbeltProfile } from '../../src/main/sandbox/macos';
import { buildPolicy, OPEN_EXTERNAL_DENY_SERVICES } from '../../src/main/sandbox/policy';
import type { ShellSandboxPolicy } from '../../src/main/sandbox/types';

/** 自启动位置夹具：一个目录 + 一个文件，覆盖清单（policy.ts 的 autostartProtectedPaths）里的两种形态 */
const AUTOSTART_PATHS = ['/Users/dev/Library/LaunchAgents', '/Users/dev/.zshrc'];
/** 自启动条目的真祖先目录夹具（policy.ts 的 autostartProtectedAncestorDirs 对上面两条的派生结果，浅的在前）：
 *  rename 落位的授权落在祖先路径上，逐条目 subpath deny 盖不住——每个祖先各一条 literal deny（整分支评审 I1） */
const AUTOSTART_ANCESTOR_DIRS = ['/Users/dev', '/Users/dev/Library'];
const PROTECTION = { protectedConfigAllowPaths: [], protectedConfigParentPaths: [], grantWriteAllowPaths: [], ruleWriteAllowPaths: [], ruleWriteDenyPaths: [], projectRulesDir: '/Users/dev/snapshot-ws/.momo', projectRulesTargetDir: '/Users/dev/snapshot-ws/.momo', ancestorMode: 'literal' as const, hardOperationDenies: { sysctlWrite: false, machPrivTaskPort: false } };

function mkPolicy(over: Partial<ShellSandboxPolicy> = {}): ShellSandboxPolicy {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-'));
  createdTmpDirs.push(tmp);
  return {
    workspaceDir: tmp, homeDir: '/Users/dev', tmpDir: '/private/var/folders/xx/T',
    sensitiveDirs: ['/Users/dev/.ssh'], networkEnabled: false, extraWriteDirs: [], writeScope: 'confined',
    ...PROTECTION, protectedConfigPaths: AUTOSTART_PATHS, protectedWriteAncestorDirs: AUTOSTART_ANCESTOR_DIRS, allowOpenExternal: false, ...over,
  };
}

const createdTmpDirs: string[] = [];
afterEach(() => {
  for (const dir of createdTmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('renderSeatbeltProfile', () => {
  it('受保护子树批准后仍须服从显式 deny 与硬边界', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-home-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ws-'));
    createdTmpDirs.push(home, workspace);
    const oldHome = process.env.HOME;
    try {
      process.env.HOME = home;
      fs.mkdirSync(path.join(home, '.ssh'));
      const hooks = path.join(fs.realpathSync(workspace), '.git/hooks');
      const policy = buildPolicy(workspace, false, [home], 'confined', false, {
        workspaceProtectedPaths: [hooks],
        protectedAllowPaths: [{ path: hooks, match: 'subtree' }],
        ruleWriteAllowPaths: [{ path: '/private/ordinary-file', match: 'exact' }],
        ruleWriteDenyPaths: [{ path: `${hooks}/pre-commit`, match: 'exact' }],
      });
      const profile = renderSeatbeltProfile(policy);
      const expected = [
        '(allow file-write* (literal "/private/ordinary-file"))',
        '(deny file-write* (subpath "/usr"))',
        `(deny file-write* (subpath "${hooks}"))`,
        `(allow file-write* (subpath "${hooks}"))`,
        `(deny file-write* (literal "${hooks}/pre-commit"))`,
        `(deny file-write* (subpath "${fs.realpathSync(home)}/.ssh"))`,
        `(deny file-write* (subpath "${fs.realpathSync(workspace)}/.momo"))`,
      ];
      const positions = expected.map((line) => profile.indexOf(line));
      expect(positions.every((p) => p >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
    }
  });
  it('usr/local 下的显式拒绝排在重放行之后', () => {
    const p = renderSeatbeltProfile(mkPolicy({ writeScope: 'full-disk', ruleWriteDenyPaths: [{ path: '/usr/local/example', match: 'exact' }] }));
    const allow = p.indexOf('(allow file-write* (subpath "/usr/local"))');
    const deny = p.indexOf('(deny file-write* (literal "/usr/local/example"))');
    expect(allow).toBeGreaterThan(-1);
    expect(deny).toBeGreaterThan(allow);
  });
  it('confined 只在 H2 后放行明确批准的 usr/local 路径，保护与拒绝覆盖批准', () => {
    const p = renderSeatbeltProfile(mkPolicy({
      extraWriteDirs: ['/', '/usr/local/bin', '/usr/locality/no'],
      ruleWriteAllowPaths: [{ path: '/usr/local/exact', match: 'exact' }, { path: '/usr/local/tree', match: 'subtree' }, { path: '/Users/dev', match: 'subtree' }],
      protectedConfigPaths: ['/usr/local/tree/config'],
      protectedConfigAllowPaths: [{ path: '/usr/local/tree/config', match: 'exact' }],
      ruleWriteDenyPaths: [{ path: '/usr/local/tree/config', match: 'exact' }],
    }));
    expect(p).not.toContain('(allow file-write* (subpath "/usr/local"))');
    const lines = [
      '(allow file-write* (subpath "/Users/dev"))',
      '(deny file-write* (subpath "/usr"))',
      '(allow file-write* (subpath "/usr/local/bin"))',
      '(allow file-write* (literal "/usr/local/exact"))',
      '(allow file-write* (subpath "/usr/local/tree"))',
      '(deny file-write* (subpath "/usr/local/tree/config"))',
      '(allow file-write* (literal "/usr/local/tree/config"))',
      '(deny file-write* (literal "/usr/local/tree/config"))',
      '(deny file-write* (subpath "/Users/dev/.ssh"))',
      '(deny file-write* (subpath "/Users/dev/snapshot-ws/.momo"))',
      '(deny file-write* (literal "/Users/dev"))',
    ];
    const indexes = lines.map((line) => p.indexOf(line));
    expect(indexes.every((index) => index >= 0)).toBe(true);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(p.indexOf('(allow file-write* (subpath "/"))')).toBeLessThan(p.indexOf('(deny file-write* (subpath "/usr"))'));
    expect(p.indexOf('(allow file-write* (subpath "/usr/locality/no"))')).toBeLessThan(p.indexOf('(deny file-write* (subpath "/usr"))'));
  });
  it('full-disk 的 usr/local 例外在保护项之前，显式拒绝在批准之后', () => {
    const p = renderSeatbeltProfile(mkPolicy({ writeScope: 'full-disk', protectedConfigPaths: ['/usr/local/protected'], protectedConfigAllowPaths: [{ path: '/usr/local/protected', match: 'subtree' }], ruleWriteDenyPaths: [{ path: '/usr/local/protected/no', match: 'exact' }] }));
    const lines = ['(deny file-write* (subpath "/usr"))', '(allow file-write* (subpath "/usr/local"))', '(deny file-write* (subpath "/usr/local/protected"))', '(allow file-write* (subpath "/usr/local/protected"))', '(deny file-write* (literal "/usr/local/protected/no"))'];
    const indexes = lines.map((line) => p.indexOf(line));
    expect(indexes.every((index) => index >= 0)).toBe(true);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
  });
  it('骨架：allow default 居首，不再有 deny default', () => {
    const p = renderSeatbeltProfile(mkPolicy({ networkEnabled: true }));
    const rules = p.split('\n').filter((l) => l !== '' && !l.startsWith(';'));
    expect(rules.slice(0, 2)).toEqual(['(version 1)', '(allow default)']);
    expect(p).not.toContain('(deny default)');
  });

  it('原则锁：allow 行只有 default / 写域放行 / 三目标 signal 三类，不留任何兼容性的逐项 allow（设计 §2.3 反目标）', () => {
    // 白名单而不是拼写黑名单——(allow mach*)、(allow process-fork) 这类不在任何拼写清单里的
    // 兼容放行也要拦。两段快照只盖住 net-off × 空 extraWriteDirs 的两种写域，这里把
    // networkEnabled × writeScope × extraWriteDirs 的八种组合都检一遍。
    const signalAllow = '(allow signal (target self) (target children) (target same-sandbox))';
    for (const networkEnabled of [true, false]) {
      for (const writeScope of ['confined', 'full-disk'] as const) {
        for (const extraWriteDirs of [[], ['/Users/dev/.rustup']]) {
          const combo = `networkEnabled=${networkEnabled} writeScope=${writeScope} extraWriteDirs=${extraWriteDirs.length} 个`;
          const p = renderSeatbeltProfile(mkPolicy({ networkEnabled, writeScope, extraWriteDirs }));
          const allowLines = p.split('\n').map((l) => l.trim())
            .filter((l) => l !== '' && !l.startsWith(';') && l.startsWith('(allow '));
          // 非空转：过滤器至少要认出 (allow default)，否则下面的循环一次都不跑
          expect(allowLines, `${combo}：没有认出任何 allow 行`).toContain('(allow default)');
          for (const line of allowLines) {
            const whitelisted = line === '(allow default)' || line.startsWith('(allow file-write* ') || line === signalAllow;
            expect(whitelisted, `${combo}：出现白名单之外的 allow 行「${line}」`).toBe(true);
          }
          // allow 不藏在别的行里（`(deny x) (allow y)` 同一行两条时行首检查看不见）：全文出现次数 = 行首 allow 行数
          const occurrences = p.split('(allow ').length - 1;
          expect(occurrences, `${combo}：有 allow 不在行首`).toBe(allowLines.length);
          // 「不得有全盘写放行」在八种组合上都断言（整分支评审 I3）：原则锁对 (allow file-write* 是前缀放行，
          // 两段快照都是 net-off，行为锁的写用例也都是 net-off——新装实例的默认配置是 net-on × confined，
          // 一条只在 net-on 时追加的全盘写 allow（或只在 net-on 时漏渲染的拒全盘写）此前能穿过全部用例
          if (writeScope === 'confined') {
            expect(p, `${combo}：confined 缺拒全盘写`).toContain('(deny file-write* (subpath "/"))');
            expect(p, `${combo}：confined 出现全盘写放行`).not.toContain('(allow file-write* (subpath "/"))');
          } else {
            expect(p, `${combo}：full-disk 不渲染拒全盘写`).not.toContain('(deny file-write* (subpath "/"))');
          }
        }
      }
    }
  });

  it('凭据目录读 deny 在 allow default 之后', () => {
    const p = renderSeatbeltProfile(mkPolicy({ sensitiveDirs: ['/Users/dev/.ssh', '/Users/dev/.gnupg'] }));
    expect(p.indexOf('(deny file-read* (subpath "/Users/dev/.ssh"))')).toBeGreaterThan(p.indexOf('(allow default)'));
    expect(p).toContain('(deny file-read* (subpath "/Users/dev/.gnupg"))');
  });

  it('confined：先拒全盘写，再放行 workspace / tmp、/dev/null、伪终端节点', () => {
    const policy = mkPolicy();
    const p = renderSeatbeltProfile(policy);
    // 前一项缺失时 indexOf 得 -1、`-1 < X` 恒真——先钉住它在（整分支评审 M5）
    const denyAll = p.indexOf('(deny file-write* (subpath "/"))');
    expect(denyAll).toBeGreaterThan(-1);
    expect(denyAll).toBeLessThan(p.indexOf('(allow file-write*'));
    expect(p).toContain(`(allow file-write* (subpath "${policy.workspaceDir}")`);
    expect(p).toContain('(allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))');
    expect(p).toContain('(allow file-write* (regex #"^/dev/ttys[0-9]+"))');
    expect(p).not.toContain('(allow file-write* (subpath "/"))');
  });

  it('网络开 → 无任何 network 规则；关 → (deny network*) 是最后一条规则', () => {
    expect(renderSeatbeltProfile(mkPolicy({ networkEnabled: true }))).not.toContain('network');
    const off = renderSeatbeltProfile(mkPolicy({ networkEnabled: false }));
    expect(off.trimEnd().endsWith('(deny network*)')).toBe(true);
    expect(off).not.toContain('(allow network');
  });

  it('路径含空格/引号转义', () => {
    const p = renderSeatbeltProfile(mkPolicy({ workspaceDir: '/Users/dev/My "Work" Space' }));
    expect(p).toContain('My \\"Work\\" Space');
  });

  it('完整快照（网络关）', () => {
    // 固定路径避免 mkdtempSync 后缀漂移——只锁 profile 字符串结构
    const p: ShellSandboxPolicy = {
      workspaceDir: '/Users/dev/snapshot-ws',
      homeDir: '/Users/dev',
      tmpDir: '/private/var/folders/xx/T',
      sensitiveDirs: ['/Users/dev/.ssh'],
      networkEnabled: false,
      extraWriteDirs: [],
      writeScope: 'confined',
      ...PROTECTION, protectedConfigPaths: AUTOSTART_PATHS, protectedWriteAncestorDirs: AUTOSTART_ANCESTOR_DIRS,
      allowOpenExternal: false,
    };
    expect(renderSeatbeltProfile(p)).toMatchInlineSnapshot(`
      "(version 1)
      (allow default)
      (deny file-write* (subpath "/"))
      (allow file-write* (subpath "/Users/dev/snapshot-ws") (subpath "/private/var/folders/xx/T") (subpath "/private/tmp"))
      (allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))
      (allow file-write* (regex #"^/dev/ttys[0-9]+"))
      (deny file-write* (subpath "/System"))
      (deny file-write* (subpath "/bin"))
      (deny file-write* (subpath "/sbin"))
      (deny file-write* (subpath "/usr"))
      (deny file-write* (subpath "/etc"))
      (deny file-write* (subpath "/private/etc"))
      (deny file-write* (subpath "/Library"))
      (deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))
      (deny file-write* (subpath "/Users/dev/.zshrc"))
      (deny file-read* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev"))
      (deny file-write* (literal "/Users/dev/Library"))
      (deny signal)
      (allow signal (target self) (target children) (target same-sandbox))
      (deny appleevent-send)
      (deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver"))
      (deny mach-lookup (global-name "com.apple.lsd.mapdb"))
      (deny mach-lookup (global-name "com.apple.lsd.modifydb"))
      (deny network*)
      "
    `);
  });

  it('Git 父目录结构保护在全部授权之后且不阻止后代写入', () => {
    const p = renderSeatbeltProfile(mkPolicy({
      protectedConfigParentPaths: ['/Users/dev/ws/.git'],
      protectedConfigAllowPaths: [{ path: '/Users/dev/ws/.git/config', match: 'exact' }],
      grantWriteAllowPaths: [{ path: '/usr/local/bin/one', match: 'exact' }],
      projectRulesTargetDir: '/Users/dev/rules-target',
    }));
    const structural = '(deny file-write-create (literal "/Users/dev/ws/.git"))';
    expect(p).toContain('(deny file-write-unlink (literal "/Users/dev/ws/.git"))');
    expect(p.indexOf(structural)).toBeGreaterThan(p.indexOf('(allow file-write* (literal "/Users/dev/ws/.git/config"))'));
    expect(p.indexOf('(allow file-write* (literal "/usr/local/bin/one"))')).toBeGreaterThan(p.indexOf('(deny file-write* (subpath "/usr"))'));
    expect(p).toContain('(deny file-write* (subpath "/Users/dev/rules-target"))');
    expect(p).toContain('(deny file-write* (literal "/Users/dev/rules-target"))');
  });

  it('授权态：工具链目录逐个出现在 allow file-write*，凭据读 deny 不受影响', () => {
    const p = mkPolicy({
      networkEnabled: true,
      extraWriteDirs: ['/Users/dev/.rustup', '/Users/dev/.cargo'],
    });
    const prof = renderSeatbeltProfile(p);
    expect(prof).toContain('(allow file-write* (subpath "/Users/dev/.rustup"))');
    expect(prof).toContain('(allow file-write* (subpath "/Users/dev/.cargo"))');
    // 凭据读 deny 与写授权是两种操作（file-read* / file-write*），互不影响——授权只扩写维度，不动读遮蔽
    expect(prof).toContain('(deny file-read* (subpath "/Users/dev/.ssh"))');
  });

  it('未授权（空数组）：profile 无任何工具链目录行（默认安全方向）', () => {
    const prof = renderSeatbeltProfile(mkPolicy({ extraWriteDirs: [] }));
    expect(prof).not.toContain('.rustup');
    expect(prof).not.toContain('.cargo');
  });

  it('授权目录不存在仍渲染 allow 行（终审 F1：macOS 全量渲染语义——pip:user 首装前 ~/Library/Python 不存在，安装动作会创建它，spec §9「授权即生效」）', () => {
    const prof = renderSeatbeltProfile(mkPolicy({ extraWriteDirs: ['/Users/dev/Library/Python'] }));
    expect(prof).toContain('(allow file-write* (subpath "/Users/dev/Library/Python"))');
  });

  it('受保护配置拒绝排在一般写入放行之后', () => {
    for (const scope of ['confined', 'full-disk'] as const) {
      const p = renderSeatbeltProfile(mkPolicy({ writeScope: scope, extraWriteDirs: ['/Users/dev/.rustup'] }));
      const lastAllowWrite = p.indexOf(scope === 'full-disk' ? '(allow file-write* (subpath "/usr/local"))' : '(allow file-write* (subpath "/Users/dev/.rustup"))');
      expect(lastAllowWrite).toBeGreaterThan(-1);
      expect(p.indexOf('(deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))')).toBeGreaterThan(lastAllowWrite);
      expect(p.indexOf('(deny file-write* (subpath "/Users/dev/.zshrc"))')).toBeGreaterThan(lastAllowWrite);
    }
  });

  // 整分支评审 I1（2026-12-22）：条目的真祖先目录各一条 literal deny（堵目录改名落位）——同样必须排在
  // 全部写 allow 之后（含动态授权与 /usr/local re-allow），且跟在逐条目 subpath deny 之后（同一段）。
  // 前一项缺失时 indexOf 得 -1、`-1 < X` 恒真——两处 indexOf 先钉住 > -1（整分支评审 M5 同款）。
  it('祖先目录 literal deny：每个祖先一条、排在逐条目 deny 之后、全部写 allow 之后（两种写域）', () => {
    for (const scope of ['confined', 'full-disk'] as const) {
      const p = renderSeatbeltProfile(mkPolicy({ writeScope: scope, extraWriteDirs: ['/Users/dev/.rustup'] }));
      const lastAllowWrite = p.lastIndexOf('(allow file-write*');
      const lastSubpathDeny = p.lastIndexOf('(deny file-write* (subpath "/Users/dev/.zshrc"))');
      expect(lastAllowWrite).toBeGreaterThan(-1);
      expect(lastSubpathDeny).toBeGreaterThan(-1);
      for (const a of AUTOSTART_ANCESTOR_DIRS) {
        const at = p.indexOf(`(deny file-write* (literal "${a}"))`);
        expect(at, `${scope}：缺祖先 ${a} 的 literal deny`).toBeGreaterThan(-1);
        expect(at, `${scope}：祖先 ${a} 的 literal deny 不在全部写 allow 之后`).toBeGreaterThan(lastAllowWrite);
        expect(at, `${scope}：祖先 ${a} 的 literal deny 不在逐条目 deny 之后`).toBeGreaterThan(lastSubpathDeny);
        // 只用 literal、不用 subpath：subpath 会连祖先之下的全部路径一起拒（~/.config/<别的 app>、~/Library/Caches 都写不了）
        expect(p).not.toContain(`(deny file-write* (subpath "${a}"))`);
      }
    }
  });

  it('信号：先 deny signal，再放行 self / children / same-sandbox；没有 target others', () => {
    const p = renderSeatbeltProfile(mkPolicy());
    // 两头都先钉住在（整分支评审 M5）：`(deny signal)` 缺失时 `-1 < X` 恒真，此前只有两段快照兜住
    const denySignal = p.indexOf('(deny signal)');
    expect(denySignal).toBeGreaterThan(-1);
    expect(denySignal).toBeLessThan(p.indexOf('(allow signal (target self) (target children) (target same-sandbox))'));
    expect(p).not.toContain('target others');
    expect(p).not.toContain('(allow signal (target self))');
  });

  it('Apple Events：(deny appleevent-send) 在位，位于信号段之后', () => {
    const p = renderSeatbeltProfile(mkPolicy());
    expect(p.indexOf('(deny appleevent-send)')).toBeGreaterThan(-1); // 整分支评审 M5：缺失时 `-1 > X` 之外没有别的兜底
    expect(p.indexOf('(deny appleevent-send)')).toBeGreaterThan(p.indexOf('(allow signal (target self)'));
  });
});


// === 2026-12-24 设计 §5.2：沙箱「打开外部应用」开关 ===
describe('打开外部应用（2026-12-24 设计 §5.2）', () => {
  /** 允许态完整快照用的固定策略 */
  const allowedSnapshot: ShellSandboxPolicy = {
    workspaceDir: '/Users/dev/snapshot-ws',
    homeDir: '/Users/dev',
    tmpDir: '/private/var/folders/xx/T',
    sensitiveDirs: ['/Users/dev/.ssh'],
    networkEnabled: false,
    extraWriteDirs: [],
    writeScope: 'confined',
    ...PROTECTION, protectedConfigPaths: AUTOSTART_PATHS, protectedWriteAncestorDirs: AUTOSTART_ANCESTOR_DIRS,
    allowOpenExternal: true,
  };

  /** 三条拒绝服务规则行（顺序与 OPEN_EXTERNAL_DENY_SERVICES 一致） */
  const orderedDenyLines = OPEN_EXTERNAL_DENY_SERVICES.map((s) => `(deny mach-lookup (global-name "${s}"))`);

  it('未允许：每个拒绝服务恰一条 (deny mach-lookup (global-name "…"))，位于 (deny appleevent-send) 之后、network 规则之前（两种写域各一）', () => {
    for (const writeScope of ['confined', 'full-disk'] as const) {
      for (const networkEnabled of [true, false]) {
        const p = renderSeatbeltProfile(mkPolicy({ writeScope, networkEnabled, allowOpenExternal: false }));
        const lines = p.split('\n');
        const tag = `writeScope=${writeScope} networkEnabled=${networkEnabled}`;
        // 两条锚点都先钉住在（缺失时 indexOf 得 -1、`-1 < X` 恒真）
        const appleEventAt = p.indexOf('(deny appleevent-send)');
        expect(appleEventAt, `${tag}：缺 (deny appleevent-send)`).toBeGreaterThan(-1);
        const denyLines = lines.filter((l) => l.includes('(deny mach-lookup '));
        // 恰三条、顺序与清单一致（每服务恰好一条）
        expect(denyLines, tag).toEqual(orderedDenyLines);
        for (const [i, line] of orderedDenyLines.entries()) {
          expect(lines.filter((l) => l === line), `${tag}：${line} 应恰出现一条`).toHaveLength(1);
          const at = p.indexOf(line);
          expect(at, `${tag}：${line} 缺失`).toBeGreaterThan(appleEventAt);
          if (!networkEnabled) {
            const networkAt = p.indexOf('(deny network*)');
            expect(networkAt, `${tag}：缺 (deny network*)`).toBeGreaterThan(-1);
            expect(at, `${tag}：${line} 应位于 network 规则之前`).toBeLessThan(networkAt);
          }
          // 顺序：第 i 条规则在第 i-1 条之后（清单顺序即渲染顺序）
          const prev = orderedDenyLines[i - 1];
          if (i > 0 && prev !== undefined) {
            expect(at, `${tag}：第 ${i} 条应在第 ${i - 1} 条之后`).toBeGreaterThan(p.indexOf(prev));
          }
        }
      }
    }
  });

  it('允许：profile 里不出现任何拒绝服务名（两种写域各一）', () => {
    for (const writeScope of ['confined', 'full-disk'] as const) {
      for (const networkEnabled of [true, false]) {
        const p = renderSeatbeltProfile(mkPolicy({ writeScope, networkEnabled, allowOpenExternal: true }));
        const tag = `writeScope=${writeScope} networkEnabled=${networkEnabled}`;
        for (const svc of OPEN_EXTERNAL_DENY_SERVICES) {
          expect(p, `${tag}：允允许态仍出现 ${svc}`).not.toContain(svc);
        }
        expect(p, `${tag}：允许态出现 mach-lookup 规则`).not.toContain('mach-lookup');
      }
    }
  });

  it('network 规则仍是最后一条（未允许时）', () => {
    for (const writeScope of ['confined', 'full-disk'] as const) {
      const p = renderSeatbeltProfile(mkPolicy({ writeScope, networkEnabled: false, allowOpenExternal: false }));
      const lines = p.split('\n').filter((l) => l !== '');
      expect(lines[lines.length - 1], writeScope).toBe('(deny network*)');
      // network 开时没有 network 规则（既有语义不变），最后一条是 mach-lookup deny
      const on = renderSeatbeltProfile(mkPolicy({ writeScope, networkEnabled: true, allowOpenExternal: false }));
      expect(on).not.toContain('network');
      const onLines = on.split('\n').filter((l) => l !== '');
      expect(onLines[onLines.length - 1], writeScope).toBe(orderedDenyLines[orderedDenyLines.length - 1]);
    }
  });

  it('完整快照（打开外部应用已允许）', () => {
    expect(renderSeatbeltProfile(allowedSnapshot)).toMatchInlineSnapshot(`
      "(version 1)
      (allow default)
      (deny file-write* (subpath "/"))
      (allow file-write* (subpath "/Users/dev/snapshot-ws") (subpath "/private/var/folders/xx/T") (subpath "/private/tmp"))
      (allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))
      (allow file-write* (regex #"^/dev/ttys[0-9]+"))
      (deny file-write* (subpath "/System"))
      (deny file-write* (subpath "/bin"))
      (deny file-write* (subpath "/sbin"))
      (deny file-write* (subpath "/usr"))
      (deny file-write* (subpath "/etc"))
      (deny file-write* (subpath "/private/etc"))
      (deny file-write* (subpath "/Library"))
      (deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))
      (deny file-write* (subpath "/Users/dev/.zshrc"))
      (deny file-read* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev"))
      (deny file-write* (literal "/Users/dev/Library"))
      (deny signal)
      (allow signal (target self) (target children) (target same-sandbox))
      (deny appleevent-send)
      (deny network*)
      "
    `);
  });
});

describe('renderSeatbeltProfile full-disk 写域（2026-11-05 spec §5.4）', () => {
  const fd: ShellSandboxPolicy = {
    workspaceDir: '/Users/dev/snapshot-ws', homeDir: '/Users/dev',
    tmpDir: '/private/var/folders/xx/T', sensitiveDirs: ['/Users/dev/.ssh'],
    networkEnabled: false, extraWriteDirs: [], writeScope: 'full-disk',
    ...PROTECTION, protectedConfigPaths: AUTOSTART_PATHS, protectedWriteAncestorDirs: AUTOSTART_ANCESTOR_DIRS,
    allowOpenExternal: false,
  };

  it('快照：allow default 已放开全盘写 → 系统目录 deny 逐条 → 凭据写 deny → /usr/local re-allow（后匹配优先——次序即正确性）', () => {
    expect(renderSeatbeltProfile(fd)).toMatchInlineSnapshot(`
      "(version 1)
      (allow default)
      (deny file-write* (subpath "/System"))
      (deny file-write* (subpath "/bin"))
      (deny file-write* (subpath "/sbin"))
      (deny file-write* (subpath "/usr"))
      (deny file-write* (subpath "/etc"))
      (deny file-write* (subpath "/private/etc"))
      (deny file-write* (subpath "/Library"))
      (allow file-write* (subpath "/usr/local"))
      (deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))
      (deny file-write* (subpath "/Users/dev/.zshrc"))
      (deny file-read* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/.ssh"))
      (deny file-write* (subpath "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev/snapshot-ws/.momo"))
      (deny file-write* (literal "/Users/dev"))
      (deny file-write* (literal "/Users/dev/Library"))
      (deny signal)
      (allow signal (target self) (target children) (target same-sandbox))
      (deny appleevent-send)
      (deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver"))
      (deny mach-lookup (global-name "com.apple.lsd.mapdb"))
      (deny mach-lookup (global-name "com.apple.lsd.modifydb"))
      (deny network*)
      "
    `);
  });

  it('次序锁：/usr/local re-allow 在 deny /usr 之后', () => {
    const p = renderSeatbeltProfile(fd);
    const denyUsr = p.indexOf('(deny file-write* (subpath "/usr"))');
    expect(denyUsr).toBeGreaterThan(-1); // 整分支评审 M5：`/usr` 的 deny 缺失时 `X > -1` 恒真
    expect(p.indexOf('(allow file-write* (subpath "/usr/local"))')).toBeGreaterThan(denyUsr);
  });

  it('sensitiveDirs 读遮蔽共存（写域与读遮蔽正交）', () => {
    expect(renderSeatbeltProfile(fd)).toContain('(deny file-read* (subpath "/Users/dev/.ssh"))');
  });

  it('confined 态无全盘写行（既有行为反证）', () => {
    const c = { ...fd, writeScope: 'confined' as const };
    expect(renderSeatbeltProfile(c)).not.toContain('(allow file-write* (subpath "/"))');
  });

  it('full-disk 态 extraWriteDirs 授权行不渲染（全盘可写已覆盖，spec §5.4 省略语义）', () => {
    const p = renderSeatbeltProfile({ ...fd, extraWriteDirs: ['/Users/dev/.rustup'] });
    expect(p).not.toContain('.rustup');
  });
});

describe('renderSeatbeltProfile full-disk 凭据写遮蔽（终审 F1 修复，2026-11-05）', () => {
  // 主机实证：file-read* deny 不拦写——新建/覆写/整目录替换三向量全部穿透
  //（authorized_keys 植入面）。full-disk 下全盘写由 (allow default) 放开，所以对
  // sensitiveDirs 另渲染 file-write* deny，与 Linux tmpfs 遮蔽语义对齐（读写双遮蔽）。
  const fd: ShellSandboxPolicy = {
    workspaceDir: '/Users/dev/ws', homeDir: '/Users/dev',
    tmpDir: '/private/var/folders/xx/T', sensitiveDirs: ['/Users/dev/.ssh', '/Users/dev/.gnupg'],
    networkEnabled: false, extraWriteDirs: [], writeScope: 'full-disk',
    ...PROTECTION, protectedConfigPaths: AUTOSTART_PATHS, protectedWriteAncestorDirs: AUTOSTART_ANCESTOR_DIRS,
    allowOpenExternal: false,
  };

  it('sensitiveDirs 逐条生成 file-write* deny（读写双遮蔽）', () => {
    const p = renderSeatbeltProfile(fd);
    expect(p).toContain('(deny file-write* (subpath "/Users/dev/.ssh"))');
    expect(p).toContain('(deny file-write* (subpath "/Users/dev/.gnupg"))');
  });

  it('次序锁：写 deny 在 (allow default) 之后（后匹配优先才压得住全盘写）', () => {
    const p = renderSeatbeltProfile(fd);
    expect(p.indexOf('(deny file-write* (subpath "/Users/dev/.ssh"))'))
      .toBeGreaterThan(p.indexOf('(allow default)'));
  });

  it('confined 态同样明确拒绝凭据目录写入', () => {
    const p = renderSeatbeltProfile({ ...fd, writeScope: 'confined' as const });
    expect(p).toContain('(deny file-write* (subpath "/Users/dev/.ssh"))');
    expect(p).toContain('(deny file-write* (subpath "/Users/dev/.gnupg"))');
  });
});
