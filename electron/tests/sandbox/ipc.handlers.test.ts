// electron/tests/sandbox/ipc.handlers.test.ts
//
// sandbox 命名空间通道（getState / reprobe / installBwrap / dismissPrompt）测试。
// ipcMain.handle mock 形态照抄 tests/files/ipc.handlers.test.ts
// （vi.hoisted + Map 捕获）；db fixture 复用 tests/sandbox/settings.test.ts 模式
// （AP_USER_DATA_DIR 临时目录 + runMigrations）。
//（2026-09-13 修订 B：answerNetworkTrust 通道已随 ask 信任门下线移除。）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// vi.mock 会被提升到所有 import 之前；被工厂引用的 mock 必须用 vi.hoisted 提前声明。
const { ipcHandlers, reprobeMock, detectPkgMock } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  reprobeMock: vi.fn(),
  detectPkgMock: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// reprobeSandbox 打桩：本文件只验证 IPC 接线（真实探测逻辑由 probe.test.ts 覆盖）。
// 保留 actual 的 getSandboxState / __setSandboxStateForTest——buildInfo 消费真实单例缓存。
vi.mock('../../src/main/sandbox/probe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/sandbox/probe')>();
  return { ...actual, reprobeSandbox: reprobeMock };
});

// detectPackageManager 打桩：容器/CI 上包管理器不确定，mock 保证 installCommand 断言确定性。
// probe.ts 也 import 本模块（detectWindowsShell / getExecutionPolicy），一并补占位避免缺导出。
vi.mock('../../src/main/sandbox/windows', () => ({
  detectPackageManager: detectPkgMock,
  detectWindowsShell: vi.fn(),
  getExecutionPolicy: vi.fn(),
}));

import {
  registerSandboxIpc,
  installBwrapViaPkexec,
  buildInfo,
  type SandboxInfo,
} from '../../src/main/sandbox/ipc.handlers';
import {
  __setSandboxStateForTest,
  type SandboxProbeState,
} from '../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import { grantSessionOpen, isSessionOpenGranted } from '../../src/main/sandbox/open-grant';
import { isOpenExternalAllowed } from '../../src/main/sandbox/open-state';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { __resetPermissionServiceForTest, listPendingPermissions, registerPermissionIpc, requestPermission } from '../../src/main/sandbox/permissions/service';
import { setPermissionPendingHooks } from '../../src/main/sandbox/write-blocked-emit';
import { answerHuman } from '../../src/main/task/lifecycle-runs';
import { listPendingBySession } from '../../src/main/storage/tasks/human-requests-repo';
import { listWorkspaceGrants as listPermissionWorkspaceGrants } from '../../src/main/sandbox/permissions/store';

const tmpRoot = path.join(os.tmpdir(), `ap-sandbox-ipc-test-${Date.now()}`);

const KV_BWRAP = 'sandbox_bwrap_prompt_dismissed';
const KV_WINPOLICY = 'sandbox_win_policy_prompt_dismissed';
const KV_NETOFF = 'sandbox_net_prompt_dismissed';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  ipcHandlers.clear();
  reprobeMock.mockReset();
  detectPkgMock.mockReset();
  // 默认按 apt 环境；需要 manager=null 等场景的用例自行覆盖
  detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });
  __setSandboxStateForTest(null);
  __setSandboxSettingsForTest(null);
  registerSandboxIpc();
});

afterEach(() => {
  __resetPermissionServiceForTest();
  setPermissionPendingHooks(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 直接写 kv_store（模拟旧库/其他写入方） */
function setKv(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

function readKv(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function mkRunner(result: { code: number | null; stdout: string; stderr: string }) {
  return vi.fn().mockResolvedValue(result);
}

describe('sandbox/ipc.handlers 通道注册', () => {
  it('注册 sandbox:getState / reprobe / installBwrap / dismissPrompt 四通道', () => {
    expect(ipcHandlers.has('sandbox:getState')).toBe(true);
    expect(ipcHandlers.has('sandbox:reprobe')).toBe(true);
    expect(ipcHandlers.has('sandbox:installBwrap')).toBe(true);
    expect(ipcHandlers.has('sandbox:dismissPrompt')).toBe(true);
    // 修订 B：ask 信任门通道已下线——不再注册（防幽灵复活）
    expect(ipcHandlers.has('sandbox:answerNetworkTrust')).toBe(false);
  });
});

describe('旧授权 IPC 与统一服务接线', () => {
  it.each(['grant', 'deny'] as const)('%s 实际处置在途请求', async (action) => {
    const db = getDb();
    db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('w', '空间', path.join(tmpRoot, 'workspace'), 'owner');
    db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('s', 'w', '会话', 'chat', Date.now(), Date.now());
    db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('m', 's', 'agent-test', 'message', '', 'stream', 'w', Date.now(), Date.now());
    __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: () => {} } }] }, ipcMain: { handle: (name, fn) => { ipcHandlers.set(name, fn as unknown as (...args: unknown[]) => unknown); } } });
    registerPermissionIpc();
    const target = path.join(tmpRoot, 'outside', 'file');
    const promise = requestPermission({ requestId: 'req', childKey: 'child', streamSessionId: 'stream', workspaceId: 'w', toolName: 'write_file', resource: { kind: 'file_write', targets: [{ display: target, canonical: target, match: 'exact' }] } });
    expect(listPendingPermissions('s')).toHaveLength(1);
    if (action === 'grant') ipcHandlers.get('sandbox:grantWrite')!(undefined, { scope: 'session', key: 's', dirs: [target] });
    else ipcHandlers.get('sandbox:denyWrite')!(undefined, { sessionId: 's', dirs: [target] });
    await expect(promise).resolves.toMatchObject({ kind: action === 'grant' ? 'allow' : 'deny' });
    expect(listPendingPermissions('s')).toEqual([]);
  });
  it('人工答复从生命周期入口透传 workspace 粒度', async () => {
    const db = getDb();
    db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('w', '空间', path.join(tmpRoot, 'workspace'), 'owner');
    db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('s', 'w', '会话', 'chat', Date.now(), Date.now());
    db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('m', 's', 'agent-test', 'message', '', 'stream', 'w', Date.now(), Date.now());
    __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: () => {} } }] } });
    const target = path.join(tmpRoot, 'outside', 'file');
    const promise = requestPermission({ requestId: 'req', childKey: 'child', streamSessionId: 'stream', workspaceId: 'w', toolName: 'write_file', resource: { kind: 'file_write', targets: [{ display: target, canonical: target, match: 'exact' }] } });
    const row = listPendingBySession('s')[0]!;
    expect(answerHuman(row.id, { decision: 'approve', scope: 'workspace' }, 'node')).toEqual({ disposition: 'answered' });
    await expect(promise).resolves.toMatchObject({ kind: 'allow', scope: 'workspace' });
    expect(listPermissionWorkspaceGrants('w')).toHaveLength(1);
  });
});

describe('sandbox:getState', () => {
  it('默认 settings（strict/allow）+ 探测状态 null + 提示卡均未关闭', async () => {
    detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });
    const handler = ipcHandlers.get('sandbox:getState')!;

    const info = (await handler()) as SandboxInfo;

    expect(info.settings).toEqual({
      mode: 'strict',
      networkPolicy: 'allow',
      writePolicy: 'confined',
      openExternalPolicy: 'request',
    });
    expect(info.state).toBeNull();
    expect(info.installCommand).toBe('sudo apt install bubblewrap');
    expect(info.bwrapPromptDismissed).toBe(false);
    expect(info.winPolicyPromptDismissed).toBe(false);
    expect(info.netPromptDismissed).toBe(false);
  });

  it('kv 提示卡 flag 读取：winPolicy=1 → 仅 winPolicyPromptDismissed=true', async () => {
    detectPkgMock.mockReturnValue({ manager: null, installCommand: null });
    setKv(KV_WINPOLICY, '1');

    const info = (await ipcHandlers.get('sandbox:getState')!()) as SandboxInfo;

    expect(info.winPolicyPromptDismissed).toBe(true);
    expect(info.bwrapPromptDismissed).toBe(false);
    // manager=null 时 installCommand 结构完整返回 null
    expect(info.installCommand).toBeNull();
  });

  it('探测状态单例反映到 state 字段', async () => {
    const st: SandboxProbeState = {
      platform: 'linux',
      sandboxTool: 'bwrap',
      toolVersion: 'bubblewrap 0.10.0',
      available: true,
      unavailableReason: null,
      windowsShell: null,
      executionPolicy: null,
      probedAt: 42,
    };
    __setSandboxStateForTest(st);

    const info = (await ipcHandlers.get('sandbox:getState')!()) as SandboxInfo;

    expect(info.state).toEqual(st);
  });

  it('settings 含 openExternalPolicy（默认 request；写入 always 后返回 always）', async () => {
    const handler = ipcHandlers.get('sandbox:getState')!;
    const dflt = (await handler()) as SandboxInfo;
    expect(dflt.settings.openExternalPolicy).toBe('request');

    updateGlobalSettings({ sandboxOpenExternalPolicy: 'always' });
    const info = (await handler()) as SandboxInfo;
    expect(info.settings.openExternalPolicy).toBe('always');
  });
});

describe('sandbox:dismissPrompt', () => {
  it("dismissPrompt('bwrap') 写 kv='1'，getState 反映 true（winPolicy 不受影响）", async () => {
    const dismiss = ipcHandlers.get('sandbox:dismissPrompt')!;
    await dismiss({}, 'bwrap');

    expect(readKv(KV_BWRAP)).toBe('1');
    const info = (await ipcHandlers.get('sandbox:getState')!()) as SandboxInfo;
    expect(info.bwrapPromptDismissed).toBe(true);
    expect(info.winPolicyPromptDismissed).toBe(false);
  });

  it("dismissPrompt('winPolicy') 写独立 key；重复调用幂等（upsert 不报错）", async () => {
    const dismiss = ipcHandlers.get('sandbox:dismissPrompt')!;
    await dismiss({}, 'winPolicy');
    await dismiss({}, 'winPolicy');

    expect(readKv(KV_WINPOLICY)).toBe('1');
    expect(readKv(KV_BWRAP)).toBeNull();
  });

  it("dismissPrompt('netOff') 写独立 kv='1'，getState 反映 netPromptDismissed=true（bwrap/winPolicy 不受影响）", async () => {
    const dismiss = ipcHandlers.get('sandbox:dismissPrompt')!;
    await dismiss({}, 'netOff');

    expect(readKv(KV_NETOFF)).toBe('1');
    expect(readKv(KV_BWRAP)).toBeNull();
    expect(readKv(KV_WINPOLICY)).toBeNull();
    const info = (await ipcHandlers.get('sandbox:getState')!()) as SandboxInfo;
    expect(info.netPromptDismissed).toBe(true);
    expect(info.bwrapPromptDismissed).toBe(false);
    expect(info.winPolicyPromptDismissed).toBe(false);
  });

  it('三 kind 全 dismiss 幂等落 kv + getState 回读全部 true（契约锁：kind → kv 键不串写）', async () => {
    const dismiss = ipcHandlers.get('sandbox:dismissPrompt')!;
    // 每 kind 重复 dismiss 两次——幂等（upsert 不报错、值恒 '1'）
    for (const kind of ['bwrap', 'winPolicy', 'netOff'] as const) {
      await dismiss({}, kind);
      await dismiss({}, kind);
    }

    expect(readKv(KV_BWRAP)).toBe('1');
    expect(readKv(KV_WINPOLICY)).toBe('1');
    expect(readKv(KV_NETOFF)).toBe('1');
    const info = (await ipcHandlers.get('sandbox:getState')!()) as SandboxInfo;
    expect(info.bwrapPromptDismissed).toBe(true);
    expect(info.winPolicyPromptDismissed).toBe(true);
    expect(info.netPromptDismissed).toBe(true);
  });

  it("netOff dismiss 时 kv 预置过 '0'（其他写入方）→ getState 仍读回 true（dismiss 写值以 dismiss 为准）", async () => {
    setKv(KV_NETOFF, '0');
    const dismiss = ipcHandlers.get('sandbox:dismissPrompt')!;
    await dismiss({}, 'netOff');

    expect(readKv(KV_NETOFF)).toBe('1');
  });
});

describe('sandbox:grantWrite / revokeWrite（spec 2026-10-03 §6.3）', () => {
  it('grantWrite 写 KV（归一后）+ revokeWrite 移除', () => {
    const grant = ipcHandlers.get('sandbox:grantWrite') as (e: unknown, a: unknown) => void;
    grant(null, { scope: 'session', key: 's-1', dirs: ['/tmp/grant-a'] });
    const row = getDb()
      .prepare("SELECT value FROM kv_store WHERE key='permission_grant_session_s-1'")
      .get() as { value: string };
    expect(JSON.parse(row.value)).toMatchObject([{ resource: { kind: 'file_write', path: '/tmp/grant-a' }, match: 'subtree' }]);
    const revoke = ipcHandlers.get('sandbox:revokeWrite') as (e: unknown, a: unknown) => void;
    revoke(null, { scope: 'session', key: 's-1', dir: '/tmp/grant-a' });
    // revoke 是数组过滤写回——行以 '[]' 残留（空行无害，授权读取语义等价空）
    const after = getDb()
      .prepare("SELECT value FROM kv_store WHERE key='permission_grant_session_s-1'")
      .get() as { value: string };
    expect(JSON.parse(after.value)).toEqual([]);
  });

  it('非法载荷（scope 越界 / key 空 / dirs 非串数组）→ 抛错不写', () => {
    const grant = ipcHandlers.get('sandbox:grantWrite') as (e: unknown, a: unknown) => void;
    expect(() => grant(null, { scope: 'global', key: 'k', dirs: ['/tmp/a'] })).toThrow();
    expect(() => grant(null, { scope: 'session', key: '', dirs: ['/tmp/a'] })).toThrow();
    expect(() => grant(null, { scope: 'session', key: 'k', dirs: ['/tmp/a', 42] })).toThrow();
    expect(
      getDb().prepare("SELECT COUNT(*) c FROM kv_store WHERE key LIKE 'sandbox_write_grant_%' OR key LIKE 'permission_grant_%'").get(),
    ).toEqual({ c: 0 });
  });

  it('grantWrite 恒不注入唤醒消息——resumeSessionId 契约已废弃（硬门控修订）', () => {
    // 硬门控下「等待中授权 → 等待循环 ≤2s 轮询 covered → 原地重执行」是唯一恢复
    // 路径；旧【授权完成】唤醒注入与原地重执行双路径并发，会经 steer 让 LLM 把
    // 已自动重试成功的命令再跑一遍（双重副作用）。载荷残留 resumeSessionId
    // （旧 renderer 瞬态 / HMR 半更新）一律忽略——不注入，授权照常生效。
    // 夹具：目标会话行必须存在——否则旧代码的注入会在 getSession 处同步抛错
    // 被 .catch 吞掉，测试失去判别力（假绿）。
    getDb()
      .prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
      .run('ws-wake', '唤醒夹具', '/tmp/none', 'u-test');
    getDb()
      .prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run('sess-wake', 'ws-wake', '唤醒测试', 'chat', Date.now(), Date.now());
    const before = getDb().prepare('SELECT COUNT(*) c FROM messages').get() as { c: number };
    const grant = ipcHandlers.get('sandbox:grantWrite') as (e: unknown, a: unknown) => void;
    grant(null, { scope: 'session', key: 'sess-wake', dirs: ['/tmp/wake-a'], resumeSessionId: 'sess-wake' });
    grant(null, { scope: 'workspace', key: 'w-silent', dirs: ['/tmp/silent'] });
    const after = getDb().prepare('SELECT COUNT(*) c FROM messages').get() as { c: number };
    expect(after.c).toBe(before.c);
    // 授权本身照常落 KV（恢复路径交给等待循环轮询）
    expect(
      JSON.parse(
        (getDb().prepare("SELECT value FROM kv_store WHERE key='permission_grant_session_sess-wake'").get() as { value: string }).value,
      ),
    ).toMatchObject([{ resource: { kind: 'file_write', path: '/tmp/wake-a' }, match: 'subtree' }]);
  });

  it('sandbox:listWriteGrants 列出全部工作空间持久授权（spec §8）', () => {
    const grant = ipcHandlers.get('sandbox:grantWrite') as (e: unknown, a: unknown) => void;
    grant(null, { scope: 'workspace', key: 'w-1', dirs: ['/tmp/a'] });
    grant(null, { scope: 'workspace', key: 'w-2', dirs: ['/tmp/b'] });
    const list = ipcHandlers.get('sandbox:listWriteGrants') as () => Array<{ workspaceId: string; dirs: string[] }>;
    expect(list().sort((x, y) => x.workspaceId.localeCompare(y.workspaceId))).toEqual([
      { workspaceId: 'w-1', dirs: ['/tmp/a'] },
      { workspaceId: 'w-2', dirs: ['/tmp/b'] },
    ]);
  });

  it('sandbox:grantToolchain 通道已下线（grants 布尔模型退役）', () => {
    expect(ipcHandlers.has('sandbox:grantToolchain')).toBe(false);
  });

  it('SandboxInfo 不再含 toolchainPromptDismissed（事件驱动卡）', () => {
    expect('toolchainPromptDismissed' in buildInfo()).toBe(false);
  });
});

describe('sandbox:listOpenGrants / revokeOpenGrant（2026-12-24 打开外部应用设计 §5.6）', () => {
  it('注册两通道；列表带会话标题；撤销后列表消失', () => {
    expect(ipcHandlers.has('sandbox:listOpenGrants')).toBe(true);
    expect(ipcHandlers.has('sandbox:revokeOpenGrant')).toBe(true);

    getDb()
      .prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
      .run('ws-open', '打开授权测试', '/tmp/none', 'u-test');
    getDb()
      .prepare(
        'INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
      )
      .run('s-open', 'ws-open', '打开授权会话', 'chat', Date.now(), Date.now());
    grantSessionOpen('s-open');
    grantSessionOpen('s-ghost'); // 会话行不存在：标题回落 null

    const list = ipcHandlers.get('sandbox:listOpenGrants') as () => Array<{
      sessionId: string;
      title: string | null;
      grantedAt: string | null;
    }>;
    const rows = list();
    const openRow = rows.find((r) => r.sessionId === 's-open');
    expect(openRow).toMatchObject({ sessionId: 's-open', title: '打开授权会话' });
    expect(typeof openRow!.grantedAt).toBe('string');
    expect(rows.find((r) => r.sessionId === 's-ghost')).toMatchObject({ sessionId: 's-ghost', title: null });

    const revoke = ipcHandlers.get('sandbox:revokeOpenGrant') as (e: unknown, a: unknown) => void;
    revoke(null, { sessionId: 's-open' });
    expect(isSessionOpenGranted('s-open')).toBe(false);
    expect(isOpenExternalAllowed('s-open')).toBe(false);
    expect(list().some((r) => r.sessionId === 's-open')).toBe(false);
    expect(list().some((r) => r.sessionId === 's-ghost')).toBe(true);

    // 非法载荷抛中文错误、不误删
    expect(() => revoke(null, { sessionId: '' })).toThrow();
    expect(() => revoke(null, {})).toThrow();
    expect(() => revoke(null, null)).toThrow();
    expect(isSessionOpenGranted('s-ghost')).toBe(true);
  });
});

describe('installBwrapViaPkexec', () => {
  it('fake runner 注入 → pkexec apt-get install -y bubblewrap 被调用，code 0 → ok:true', async () => {
    detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });
    const runner = mkRunner({ code: 0, stdout: 'Setting up bubblewrap', stderr: '' });

    const r = await installBwrapViaPkexec(runner);

    expect(runner).toHaveBeenCalledWith('pkexec', ['apt-get', 'install', '-y', 'bubblewrap']);
    expect(r.ok).toBe(true);
  });

  it('pkexec 缺失（runner 返回 ENOENT，code null）→ ok:false，output 含 pkexec', async () => {
    detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });
    const runner = mkRunner({ code: null, stdout: '', stderr: 'spawn pkexec ENOENT' });

    const r = await installBwrapViaPkexec(runner);

    expect(r.ok).toBe(false);
    expect(r.output).toContain('pkexec');
  });

  it('未识别包管理器（manager=null）→ ok:false 且不调 runner（错误路径）', async () => {
    detectPkgMock.mockReturnValue({ manager: null, installCommand: null });
    const runner = mkRunner({ code: 0, stdout: '', stderr: '' });

    const r = await installBwrapViaPkexec(runner);

    expect(r.ok).toBe(false);
    expect(r.output).toContain('未识别');
    expect(runner).not.toHaveBeenCalled();
  });

  it('dnf / pacman / zypper 分支的 pkexec 安装参数映射', async () => {
    const runner = mkRunner({ code: 0, stdout: '', stderr: '' });

    detectPkgMock.mockReturnValue({ manager: 'dnf', installCommand: 'sudo dnf install bubblewrap' });
    await installBwrapViaPkexec(runner);
    expect(runner).toHaveBeenLastCalledWith('pkexec', ['dnf', 'install', '-y', 'bubblewrap']);

    detectPkgMock.mockReturnValue({ manager: 'pacman', installCommand: 'sudo pacman -S bubblewrap' });
    await installBwrapViaPkexec(runner);
    expect(runner).toHaveBeenLastCalledWith('pkexec', ['pacman', '-S', '--noconfirm', 'bubblewrap']);

    detectPkgMock.mockReturnValue({ manager: 'zypper', installCommand: 'sudo zypper install bubblewrap' });
    await installBwrapViaPkexec(runner);
    expect(runner).toHaveBeenLastCalledWith('pkexec', ['zypper', '--non-interactive', 'install', 'bubblewrap']);
  });

  it('安装输出为空时兜底文案（ok / fail 两分支）', async () => {
    detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });

    const ok = await installBwrapViaPkexec(mkRunner({ code: 0, stdout: '', stderr: '' }));
    expect(ok.ok).toBe(true);
    expect(ok.output).toBe('安装成功');

    const fail = await installBwrapViaPkexec(mkRunner({ code: 1, stdout: '', stderr: '' }));
    expect(fail.ok).toBe(false);
    expect(fail.output).toBe('安装失败');
  });

  it('回归锁：装包缺省 runner 用 120s 超时，不复用探测的 2s defaultRunner（防 review Finding P0）', () => {
    // 不真跑 120s——读源码 ipc.handlers.ts 锁定 120_000 超时常量，且断言 defaultRunner（2s）未被引用。
    // 这是 review Finding 的根因防护：probe.ts defaultRunner 是 2s（bwrap --version 毫秒级探测），
    // 装包（polkit 密码弹窗 + 包下载）秒~分钟级，复用必然 SIGKILL。
    const src = fs.readFileSync(
      path.join(__dirname, '../../src/main/sandbox/ipc.handlers.ts'),
      'utf-8',
    );
    expect(src).toMatch(/120_000/);
    // 防止某天有人把 defaultRunner 重新塞回缺省——确保两个语义不再合并。
    expect(src).not.toMatch(/runner:\s*CmdRunner\s*=\s*defaultRunner/);
  });
});

describe('sandbox:reprobe', () => {
  it('注入 fake 探测（bwrap 可用）→ 单例更新且返回 info.state.available=true', async () => {
    detectPkgMock.mockReturnValue({ manager: 'apt', installCommand: 'sudo apt install bubblewrap' });
    reprobeMock.mockImplementation(async () => {
      const st: SandboxProbeState = {
        platform: process.platform,
        sandboxTool: 'bwrap',
        toolVersion: 'bubblewrap 0.10.0',
        available: true,
        unavailableReason: null,
        windowsShell: null,
        executionPolicy: null,
        probedAt: Date.now(),
      };
      __setSandboxStateForTest(st);
      return st;
    });

    const info = (await ipcHandlers.get('sandbox:reprobe')!()) as SandboxInfo;

    expect(reprobeMock).toHaveBeenCalledTimes(1);
    expect(info.state?.available).toBe(true);
    expect(info.state?.sandboxTool).toBe('bwrap');
  });
});
