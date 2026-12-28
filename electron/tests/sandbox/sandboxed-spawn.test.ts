// electron/tests/sandbox/sandboxed-spawn.test.ts
//
// resolveSandboxedSpawn 锁（spec 2026-11-03 §5.2）：任意 argv 包裹、网络恒关、
// 三态语义与 resolveShellSpawn 对齐。平台分支用 skipIf 保证跨宿主绿。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveSandboxedSpawn } from '../../src/main/sandbox';
import { __setSandboxStateForTest } from '../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import { OPEN_EXTERNAL_DENY_SERVICES } from '../../src/main/sandbox/policy';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { appendUserRule, readUserRulesDoc, removeUserRuleById } from '../../src/main/sandbox/permissions/store';
import { updateGlobalSettings } from '../../src/main/settings/crud';

const ARGV = [process.execPath, '/tmp/momo-boot-fake.js', '/ws'];
let dataDir: string;
let oldHome: string | undefined;
let oldDataDir: string | undefined;

/** 测试用探测状态构造器（SandboxProbeState 全 8 字段；沙箱不可用 = sandboxTool null） */
function probeState(sandboxTool: 'seatbelt' | 'bwrap' | null, unavailableReason: string | null) {
  return {
    platform: process.platform, sandboxTool, toolVersion: null,
    available: sandboxTool !== null, unavailableReason, windowsShell: null,
    executionPolicy: null, probedAt: 0,
  };
}

beforeEach(() => {
  oldHome = process.env.HOME;
  oldDataDir = process.env.AP_USER_DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sandboxed-spawn-'));
  process.env.HOME = dataDir;
  process.env.AP_USER_DATA_DIR = dataDir;
  runMigrations();
  // 语义默认：strict + 拒网（blocked 分支依赖；permissive 用例内显式覆盖）
  __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' });
});

afterEach(() => {
  __setSandboxStateForTest(null);
  __setSandboxSettingsForTest(null);
  closeDb();
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldDataDir === undefined) delete process.env.AP_USER_DATA_DIR; else process.env.AP_USER_DATA_DIR = oldDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('resolveSandboxedSpawn（任意 argv 包裹，net-off 固定）', () => {
  it('空 argv → 抛错', () => {
    expect(() => resolveSandboxedSpawn('/ws', [])).toThrow('argv');
  });

  it('沙箱不可用 + strict → blocked（含安装指引）', () => {
    __setSandboxStateForTest(probeState(null, '单测模拟不可用'));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    expect(plan.kind).toBe('blocked');
    if (plan.kind === 'blocked') expect(plan.reason).toContain('沙箱');
  });

  it('沙箱不可用 + permissive → plain 直跑（tag 标注 unsandboxed）', () => {
    __setSandboxStateForTest(probeState(null, '单测模拟不可用'));
    __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    expect(plan.kind).toBe('plain');
    if (plan.kind === 'plain') {
      expect(plan.shell).toBe(ARGV[0]);
      expect(plan.args).toEqual(ARGV.slice(1));
      expect(plan.tag).toContain('unsandboxed');
    }
  });

  it.skipIf(process.platform !== 'darwin')('darwin+seatbelt → wrapped：-f profile + argv 透传 + cleanupFiles', () => {
    __setSandboxStateForTest(probeState('seatbelt', null));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    expect(plan.kind).toBe('wrapped');
    if (plan.kind === 'wrapped') {
      expect(plan.tag).toBe('seatbelt/net-off');
      expect(plan.args[0]).toBe('-f');
      expect(fs.existsSync(plan.args[1]!)).toBe(true); // profile 已写盘
      expect(plan.args.slice(2)).toEqual(ARGV);
      expect(plan.cleanupFiles).toHaveLength(1);
      // net-off 的 OS 层断言：profile 默认放行，断网靠末尾的 (deny network*)
      const profile = fs.readFileSync(plan.args[1]!, 'utf-8');
      expect(profile).toContain('(allow default)');
      expect(profile.trimEnd().endsWith('(deny network*)')).toBe(true);
      try { fs.unlinkSync(plan.args[1]!); } catch { /* 清理容错 */ }
    }
  });

  it.skipIf(process.platform !== 'linux')('linux+bwrap → wrapped：bwrapArgs + argv 透传', () => {
    __setSandboxStateForTest(probeState('bwrap', null));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    expect(plan.kind).toBe('wrapped');
    if (plan.kind === 'wrapped') {
      expect(plan.tag).toBe('bwrap/net-off');
      expect(plan.args.slice(-ARGV.length)).toEqual(ARGV);
      // net-off 的 OS 层断言（终审 triage）：bwrap 必须带 --unshare-net
      expect(plan.args).toContain('--unshare-net');
    }
  });

  it('profile 落盘于 os.tmpdir（不污染 workspace）', () => {
    __setSandboxStateForTest(
      process.platform === 'darwin'
        ? probeState('seatbelt', null)
        : probeState(null, '非 darwin'),
    );
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    if (plan.kind === 'wrapped' && plan.cleanupFiles.length > 0) {
      expect(plan.cleanupFiles[0]!.startsWith(os.tmpdir())).toBe(true);
    }
  });
});

describe('resolveSandboxedSpawn 写域接线（2026-11-05 spec §5.5：主进程直读 settings）', () => {
  it.skipIf(process.platform !== 'linux')('linux+bwrap + writePolicy=full-disk → bwrap/net-off/fdw + 首段 --bind / /', () => {
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'full-disk' });
    __setSandboxStateForTest(probeState('bwrap', null));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-off/fdw');
    expect(plan.args.slice(0, 3)).toEqual(['--bind', '/', '/']);
  });

  it.skipIf(process.platform !== 'darwin')('darwin+seatbelt + writePolicy=full-disk → seatbelt/net-off/fdw + profile 含全盘写剖面', () => {
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'full-disk' });
    __setSandboxStateForTest(probeState('seatbelt', null));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('seatbelt/net-off/fdw');
    // full-disk 写剖面：没有 confined 的全盘写 deny 行，全盘写由 (allow default) 放开、
    // 靠系统目录 deny 逐条收窄（2026-12-19 设计 §5.2）
    const profile = fs.readFileSync(plan.args[1]!, 'utf-8');
    expect(profile).toContain('(deny file-write* (subpath "/System"))');
    expect(profile).not.toContain('(deny file-write* (subpath "/"))');
    try { fs.unlinkSync(plan.args[1]!); } catch { /* 清理容错 */ }
  });
});

// run_js 通道没有会话上下文，只跟随全局权限规则。
describe('resolveSandboxedSpawn 打开外部应用', () => {
  it.skipIf(process.platform !== 'darwin')('全局规则允许与撤销即时生效，不再受迁移后的旧设置影响', () => {
    __setSandboxStateForTest(probeState('seatbelt', null));
    readUserRulesDoc();
    updateGlobalSettings({ sandboxOpenExternalPolicy: 'always' });
    // 默认 request：未允许 → 三条拒绝服务在 profile 里，tag 不带 /open
    const off = resolveSandboxedSpawn('/ws', ARGV);
    if (off.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(off.tag).toBe('seatbelt/net-off');
    const offProfile = fs.readFileSync(off.args[1]!, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(offProfile).toContain(service);
    try { fs.unlinkSync(off.args[1]!); } catch { /* 清理容错 */ }

    appendUserRule({ type: 'open_external', effect: 'allow' });
    const on = resolveSandboxedSpawn('/ws', ARGV);
    if (on.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(on.tag).toBe('seatbelt/net-off/open');
    const onProfile = fs.readFileSync(on.args[1]!, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(onProfile).not.toContain(service);
    try { fs.unlinkSync(on.args[1]!); } catch { /* 清理容错 */ }

    // full-disk + always：/fdw 与 /open 次序固定
    __setSandboxSettingsForTest({
      mode: 'strict', networkPolicy: 'deny', writePolicy: 'full-disk', openExternalPolicy: 'always',
    });
    const onFdw = resolveSandboxedSpawn('/ws', ARGV);
    if (onFdw.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(onFdw.tag).toBe('seatbelt/net-off/fdw/open');
    try { fs.unlinkSync(onFdw.args[1]!); } catch { /* 清理容错 */ }
    const rule = readUserRulesDoc().rules.find((r) => r.type === 'open_external' && r.effect === 'allow');
    if (!rule?.id) throw new Error('全局规则缺失');
    expect(removeUserRuleById(rule.id)).toBe(true);
    const revoked = resolveSandboxedSpawn('/ws', ARGV);
    if (revoked.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(revoked.tag).toBe('seatbelt/net-off/fdw');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(fs.readFileSync(revoked.args[1]!, 'utf-8')).toContain(service);
    fs.unlinkSync(revoked.args[1]!);
  });

  it.skipIf(process.platform !== 'linux')('linux / bwrap：全局 always 也不追加 /open', () => {
    __setSandboxSettingsForTest({
      mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined', openExternalPolicy: 'always',
    });
    __setSandboxStateForTest(probeState('bwrap', null));
    const plan = resolveSandboxedSpawn('/ws', ARGV);
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-off');
  });
});
