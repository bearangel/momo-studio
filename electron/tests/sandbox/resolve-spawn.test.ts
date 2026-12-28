// electron/tests/sandbox/resolve-spawn.test.ts
//
// resolveShellSpawn 决策测试（v2.4.x 网络接线；2026-09-13 修订 B 双态化）：
//   - 双态推导：allow → net-on / deny → net-off
//   - opts.networkEnabled 显式覆盖（shell-tools 经策略查询桥解析 netOn 后传入——
//     接线锁：策略翻转后下一条 spawn 的 tag 随之变化）
//   - 既有基线：平台分支 / strict 阻断 / permissive 降级
// v2.5 工具链机制已整体移除（2026-10-04）：opts.toolchainEnabled 字段从契约下线，
// SandboxSettings 形如 { mode, networkPolicy }。本测试仅关注网络态与追加写授权
// 目录（extraDirs）两条接线。
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveShellSpawn, sandboxInstallHint } from '../../src/main/sandbox';
import { __setSandboxStateForTest } from '../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import { OPEN_EXTERNAL_DENY_SERVICES } from '../../src/main/sandbox/policy';

/** 测试用 settings 构造器：2026-11-05 起 SandboxSettings 含 mode/networkPolicy/writePolicy（默认 confined） */
function settings(mode: 'strict' | 'permissive', networkPolicy: 'deny' | 'allow') {
  return { mode, networkPolicy, writePolicy: 'confined' as const };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-spawn-'));
const linuxAvail = { platform: 'linux' as NodeJS.Platform, sandboxTool: 'bwrap' as const, toolVersion: 'bubblewrap 0.10',
  available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 };
const linuxMissing = { ...linuxAvail, sandboxTool: null, toolVersion: null, available: false, unavailableReason: 'bwrap 未安装' };
const winState = { platform: 'win32' as NodeJS.Platform, sandboxTool: null, toolVersion: null, available: false,
  unavailableReason: null, windowsShell: 'pwsh.exe', executionPolicy: 'Restricted', probedAt: 0 };
const darwinSeatbelt = { platform: 'darwin' as NodeJS.Platform, sandboxTool: 'seatbelt' as const, toolVersion: null,
  available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 };

beforeEach(() => { __setSandboxSettingsForTest(null); __setSandboxStateForTest(null); });

// process.platform mock（resolveShellSpawn 直读真实平台）：linux 分支用例在任意宿主可跑
// ——此前依赖「linux 容器天然命中」（darwin 真机上 wrapped 断言必红，2026-10-20 实证）
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(v: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: v });
}
function restorePlatform(): void {
  Object.defineProperty(process, 'platform', realPlatform);
}

// 注：win32 分支测试需 mock process.platform——用 Object.defineProperty；
// linux 容器天然走 linux 分支。darwin 分支无法在本平台触发 → 用 mock platform 测。

describe('resolveShellSpawn 网络双态推导（修订 B）', () => {
  beforeEach(() => { setPlatform('linux'); });
  afterEach(restorePlatform);
  it('policy=allow → net-on（bwrap args 无 --unshare-net）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'x');
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-on');
    expect(plan.args).not.toContain('--unshare-net');
  });

  it('policy=deny → net-off（--unshare-net 在 args 里）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    const plan = resolveShellSpawn(tmp, 'x');
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-off');
    expect(plan.args).toContain('--unshare-net');
  });

  it('接线锁：opts.networkEnabled 显式覆盖双态（deny 基线下显式 netOn 翻转下一条 spawn tag）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    // 主进程策略查询解析 netOn 后显式传入（deny → false；allow → true）
    const beforeFlip = resolveShellSpawn(tmp, 'x', { networkEnabled: false });
    const afterFlip = resolveShellSpawn(tmp, 'x', { networkEnabled: true });
    if (beforeFlip.kind !== 'wrapped' || afterFlip.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(beforeFlip.tag).toBe('bwrap/net-off');
    expect(afterFlip.tag).toBe('bwrap/net-on');
    expect(afterFlip.args).not.toContain('--unshare-net');
  });

  it('接线锁：opts 覆盖压过 allow 策略（显式 net-off 时代）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'x', { networkEnabled: false });
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-off');
  });
});

describe('resolveShellSpawn 平台分支（既有基线）', () => {
  beforeEach(() => { setPlatform('linux'); });
  afterEach(restorePlatform);
  it('linux + bwrap 可用 → wrapped：bwrap 前缀 + bash -c 收尾 + 缓存 env 注入', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    const plan = resolveShellSpawn(tmp, 'echo hi');
    expect(plan.kind).toBe('wrapped');
    if (plan.kind !== 'wrapped') return;
    expect(plan.shell).toBe('bwrap');
    expect(plan.args[plan.args.length - 2]).toBe('-c');
    expect(plan.args[plan.args.length - 1]).toBe('echo hi');
    expect(plan.tag).toBe('bwrap/net-off');
    expect(plan.envAdditions.npm_config_cache).toContain('npm-cache');
    expect(plan.envAdditions.PIP_CACHE_DIR).toContain('pip-cache');
    expect(plan.envAdditions.CLANG_MODULE_CACHE_PATH).toContain('clang-module-cache');
  });

  it('网络开关驱动 bwrap args（关 → --unshare-net 在 args 里）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    const p1 = resolveShellSpawn(tmp, 'x');
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const p2 = resolveShellSpawn(tmp, 'x');
    if (p1.kind !== 'wrapped' || p2.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(p1.args).toContain('--unshare-net');
    expect(p2.args).not.toContain('--unshare-net');
  });

  it('linux + 不可用 + strict → blocked（文案含安装指引 + permissive 逃生门）', () => {
    __setSandboxStateForTest(linuxMissing);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'echo hi');
    expect(plan.kind).toBe('blocked');
    if (plan.kind !== 'blocked') return;
    expect(plan.reason).toContain('bubblewrap');
    expect(plan.reason).toContain('permissive');
  });

  it('linux + 不可用 + permissive → plain + unsandboxed tag', () => {
    __setSandboxStateForTest(linuxMissing);
    __setSandboxSettingsForTest(settings('permissive', 'deny'));
    const plan = resolveShellSpawn(tmp, 'echo hi');
    expect(plan.kind).toBe('plain');
    if (plan.kind !== 'plain') return;
    expect(plan.shell).toBe('/bin/bash');
    expect(plan.tag).toBe('unsandboxed:bwrap 未安装');
  });

  it('win32（platform mock）→ plain + powershell + 不带 -ExecutionPolicy Bypass（不消费网络态）', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      __setSandboxStateForTest(winState);
      __setSandboxSettingsForTest(settings('strict', 'allow'));
      const plan = resolveShellSpawn(tmp, 'Write-Output hi');
      expect(plan.kind).toBe('plain');
      if (plan.kind !== 'plain') return;
      expect(plan.shell).toBe('pwsh.exe');
      // 2026-11-02：命令前钉 UTF-8 输出序言（spec §5.2a，PS 5.1 默认 GBK），
      // 断言写字面量而非调 buildWindowsCommandLine——接线与序言内容各自独立上锁。
      expect(plan.args).toEqual([
        '-NoProfile', '-NonInteractive', '-Command',
        '$OutputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;\nWrite-Output hi',
      ]);
      expect(plan.tag).toBe('win-powershell');
    } finally { if (desc) Object.defineProperty(process, 'platform', desc); }
  });

  it('win32（platform mock）：无论双态/opts 如何，winpolicy 均不消费网络布尔（Windows 核实结论锁）', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      __setSandboxStateForTest(winState);
      // settings stub（R2 全局隔离补漏）：本用例此前漏 stub——getSandboxSettings
      // 落到真实 DB（全局隔离前读的是生产 kv_store，隔离后空库抛 no such table）
      __setSandboxSettingsForTest(settings('strict', 'allow'));
      for (const net of [true, false]) {
        const plan = resolveShellSpawn(tmp, 'x', { networkEnabled: net });
        expect(plan.kind).toBe('plain');
        if (plan.kind !== 'plain') return;
        expect(plan.tag).toBe('win-powershell'); // tag 恒定——无 net-off 概念，信任门永不触发
      }
    } finally { if (desc) Object.defineProperty(process, 'platform', desc); }
  });

  it('darwin（platform mock）+ seatbelt 可用 → wrapped + profile 文件已写 + 登记 cleanupFiles', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      __setSandboxStateForTest({ platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: null,
        available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 });
      __setSandboxSettingsForTest(settings('strict', 'deny'));
      const plan = resolveShellSpawn(tmp, 'echo hi');
      expect(plan.kind).toBe('wrapped');
      if (plan.kind !== 'wrapped') return;
      expect(plan.shell).toBe('sandbox-exec');
      expect(plan.tag).toBe('seatbelt/net-off');
      // -f = profile 从文件读（-p 是把参数当 SBPL 字符串解析——传文件路径会整串
      // 被当成未绑定变量，主机实测 exit 65「unbound variable」）
      expect(plan.args[0]).toBe('-f');
      const profile = plan.args[1]!;
      expect(fs.existsSync(profile)).toBe(true);
      expect(plan.cleanupFiles).toEqual([profile]);
      fs.rmSync(profile, { force: true });
    } finally { if (desc) Object.defineProperty(process, 'platform', desc); }
  });

  it('extraDirs 动态授权进 profile（授权后下一次调用立即生效，spec §6.2）', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      __setSandboxStateForTest({ platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: null,
        available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 });
      __setSandboxSettingsForTest(settings('strict', 'deny'));
      // 动态授权目录 → 进 profile（v2.5 起无预置清单）
      const plan = resolveShellSpawn(tmp, 'cargo build', { extraDirs: ['/tmp/granted-dir'] });
      expect(plan.kind).toBe('wrapped');
      if (plan.kind !== 'wrapped') return;
      const profile = fs.readFileSync(plan.args[1] as string, 'utf-8');
      expect(profile).toContain('(allow file-write* (subpath "/tmp/granted-dir"))');
      fs.rmSync(plan.args[1] as string, { force: true });
    } finally { if (desc) Object.defineProperty(process, 'platform', desc); }
  });
});

describe('sandboxInstallHint（blocked 文案按平台分支，主机验收 P0 修复）', () => {
  it('darwin → 系统内置指引，不含 Linux 安装命令', () => {
    const hint = sandboxInstallHint('darwin');
    expect(hint).toContain('内置');
    expect(hint).toContain('permissive'); // 逃生门两平台共有
    expect(hint).not.toContain('apt install');
    expect(hint).not.toContain('bubblewrap');
  });

  it('linux → bwrap 安装指引保持原样（既有断言的文案基线）', () => {
    const hint = sandboxInstallHint('linux');
    expect(hint).toContain('bubblewrap');
    expect(hint).toContain('permissive');
  });

  it('darwin（platform mock）+ 未探测 + strict → blocked 文案走 darwin 分支', () => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      __setSandboxStateForTest(null);
      __setSandboxSettingsForTest(settings('strict', 'deny'));
      const plan = resolveShellSpawn(tmp, 'echo hi');
      expect(plan.kind).toBe('blocked');
      if (plan.kind !== 'blocked') return;
      expect(plan.reason).toContain('沙箱未探测');
      expect(plan.reason).toContain('内置');
      expect(plan.reason).not.toContain('apt install');
    } finally { if (desc) Object.defineProperty(process, 'platform', desc); }
  });
});

describe('resolveShellSpawn 写域接线（2026-11-05 spec §5.5：opts.writeScope 过桥优先 / settings 推导回退）', () => {
  beforeEach(() => { setPlatform('linux'); });
  afterEach(restorePlatform);

  it('opts.writeScope=full-disk（settings confined 基线）→ bwrap/net-on/fdw + args 首段 --bind / /', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'x', { networkEnabled: true, extraDirs: [], writeScope: 'full-disk' });
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-on/fdw');
    expect(plan.args.slice(0, 3)).toEqual(['--bind', '/', '/']);
  });

  it('未传 opts.writeScope → settings 双态推导（writePolicy=full-disk → tag 带 /fdw；回退语义与 networkEnabled 同构）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'allow', writePolicy: 'full-disk' });
    const plan = resolveShellSpawn(tmp, 'x');
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-on/fdw');
  });

  it('settings confined（默认）→ tag 无 /fdw 后缀（既有断言零改动的反证）', () => {
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'x');
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('bwrap/net-on');
  });
});

describe('resolveShellSpawn 打开外部应用接线（2026-12-24 §5.3：opts.openExternal 过桥优先 / settings 推导回退）', () => {
  beforeEach(() => { setPlatform('darwin'); });
  afterEach(restorePlatform);

  it('接线锁：opts.openExternal=true → tag 以 /open 结尾、profile 不含拒绝服务', () => {
    __setSandboxStateForTest(darwinSeatbelt);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const plan = resolveShellSpawn(tmp, 'x', { openExternal: true });
    if (plan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(plan.tag).toBe('seatbelt/net-on/open');
    expect(plan.tag.endsWith('/open')).toBe(true);
    const profile = fs.readFileSync(plan.args[1] as string, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(profile).not.toContain(service);
    fs.rmSync(plan.args[1] as string, { force: true });
    // full-disk + 允许：两段后缀按 /fdw/open 次序
    const fdwPlan = resolveShellSpawn(tmp, 'x', { openExternal: true, writeScope: 'full-disk' });
    if (fdwPlan.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(fdwPlan.tag).toBe('seatbelt/net-on/fdw/open');
    fs.rmSync(fdwPlan.args[1] as string, { force: true });
  });

  it('opts.openExternal=false → tag 逐字不变（confined 与 full-disk 各一）', () => {
    __setSandboxStateForTest(darwinSeatbelt);
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const confined = resolveShellSpawn(tmp, 'x', { openExternal: false });
    if (confined.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(confined.tag).toBe('seatbelt/net-on');
    const confinedProfile = fs.readFileSync(confined.args[1] as string, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(confinedProfile).toContain(service);
    fs.rmSync(confined.args[1] as string, { force: true });
    const fullDisk = resolveShellSpawn(tmp, 'x', { openExternal: false, writeScope: 'full-disk' });
    if (fullDisk.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(fullDisk.tag).toBe('seatbelt/net-on/fdw');
    fs.rmSync(fullDisk.args[1] as string, { force: true });
  });

  it('未传 opts → 按全局设置推导（always → /open 且无拒绝服务；request → 不追加且含拒绝服务）', () => {
    __setSandboxStateForTest(darwinSeatbelt);
    __setSandboxSettingsForTest({
      mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'always',
    });
    const on = resolveShellSpawn(tmp, 'x');
    if (on.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(on.tag).toBe('seatbelt/net-on/open');
    const onProfile = fs.readFileSync(on.args[1] as string, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(onProfile).not.toContain(service);
    fs.rmSync(on.args[1] as string, { force: true });
    __setSandboxSettingsForTest({
      mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'request',
    });
    const off = resolveShellSpawn(tmp, 'x');
    if (off.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(off.tag).toBe('seatbelt/net-on');
    const offProfile = fs.readFileSync(off.args[1] as string, 'utf-8');
    for (const service of OPEN_EXTERNAL_DENY_SERVICES) expect(offProfile).toContain(service);
    fs.rmSync(off.args[1] as string, { force: true });
  });

  it('linux / bwrap：即使允许也不追加 /open', () => {
    setPlatform('linux');
    __setSandboxStateForTest(linuxAvail);
    __setSandboxSettingsForTest({
      mode: 'strict', networkPolicy: 'allow', writePolicy: 'confined', openExternalPolicy: 'always',
    });
    const fromSettings = resolveShellSpawn(tmp, 'x');
    if (fromSettings.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(fromSettings.tag).toBe('bwrap/net-on');
    const fromOpts = resolveShellSpawn(tmp, 'x', { openExternal: true });
    if (fromOpts.kind !== 'wrapped') throw new Error('应 wrapped');
    expect(fromOpts.tag).toBe('bwrap/net-on');
  });
});
