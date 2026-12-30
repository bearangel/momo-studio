// electron/tests/sandbox/open-external-listener.test.ts
//
// 「打开外部应用」申请卡的托盘监听口（spec 2026-12-29-system-tray §5.2.1 #4 /
// §5.2.3）：只在卡确实弹出（live > 0 且 registerOpenExternalPending 之后）发射
// ——已允许 / 无可用窗口被立即回包的路径不通知。弹卡路径只在 darwin 存在
//（handleOpenExternalRequest 第 1 步平台门），整组 describe.skipIf 包裹；
// 不 mock process.platform（仓库纪律）。夹具沿用 open-external.test.ts
//（__setElectronApisForTest + 真实 SQLite）。
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 日志静音（info / warn 全部走主体逻辑，不污染测试输出）
vi.mock('../../src/main/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/logger')>();
  const fake = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { ...actual, logger: fake, default: fake };
});

import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  handleOpenExternalRequest,
  __resolveOpenForTest,
  __resetOpenPendingForTest,
  addOpenExternalRequestListener,
  __clearOpenExternalListenersForTest,
} from '../../src/main/sandbox/open-external';
import { OPEN_EXTERNAL_RESULT_TYPE, type OpenExternalOutcome } from '../../src/main/sandbox/open-external-protocol';
import { grantSessionOpen } from '../../src/main/sandbox/open-grant';
import { __resetPermissionServiceForTest } from '../../src/main/sandbox/permissions/service';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const windows: Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> = [];
const ipcMainHandleMock = vi.fn();

beforeAll(() => {
  __setElectronApisForTest({
    BrowserWindow: { getAllWindows: () => windows },
    ipcMain: { handle: ipcMainHandleMock },
  });
});
afterAll(() => { __setElectronApisForTest(null); });

const tmpRoot = path.join(os.tmpdir(), `ap-open-external-listener-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  windows.length = 0;
  ipcMainHandleMock.mockClear();
  __resetPermissionServiceForTest();
  __resetOpenPendingForTest();
  __clearOpenExternalListenersForTest();
});

afterEach(() => {
  __resetOpenPendingForTest();
  __resetPermissionServiceForTest();
  __clearOpenExternalListenersForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function addWindow() {
  const w = { isDestroyed: () => false, webContents: { send: vi.fn() } };
  windows.push(w);
  return w;
}

const CTX = { workspaceId: 'ws-open', agentName: '小开', childKey: 'inst-1:12345' };

function commitRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'open-external:request',
    requestId: 'req-1',
    streamSessionId: 'ss-1',
    target: '用 VS Code 打开 /tmp/proj',
    ...overrides,
  };
}

/** 种一个聊天会话 + 一条 agent 消息流（resolveStreamOwner 命中必需） */
function seedChat(streamSessionId: string, sessionId: string, title = '打开测试会话', workspaceId = 'ws-open'): void {
  const db = getDb();
  db.prepare(
    'INSERT OR IGNORE INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)',
  ).run(workspaceId, '打开测试工作空间', '/tmp/none', 'u-test');
  db.prepare(
    'INSERT OR IGNORE INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
  ).run(sessionId, workspaceId, title, 'chat', Date.now(), Date.now());
  db.prepare(
    `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`m-${streamSessionId}`, sessionId, 'agent-x', 'message', '', streamSessionId, workspaceId, Date.now(), Date.now());
}

/** 结果回包（send 收到的 OPEN_EXTERNAL_RESULT_TYPE） */
function lastResult(send: ReturnType<typeof vi.fn>): { requestId: string; outcome: OpenExternalOutcome } {
  const calls = send.mock.calls.filter(
    (c) => (c[0] as { type?: unknown } | undefined)?.type === OPEN_EXTERNAL_RESULT_TYPE,
  );
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]![0] as { requestId: string; outcome: OpenExternalOutcome };
}

describe.skipIf(process.platform !== 'darwin')('addOpenExternalRequestListener（spec §5.2.1 #4，弹卡路径仅 darwin）', () => {
  it('弹卡后监听器收到 { requestId, sessionId, workspaceId }', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const listener = vi.fn();
    addOpenExternalRequestListener(listener);
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    // 前提自证：卡确实弹出（没有立即回包）
    expect(send).not.toHaveBeenCalled();
    // 登记在途之后发射；workspaceId 是卡片实际可达的工作空间
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ requestId: 'req-1', sessionId: 'sess-1', workspaceId: 'ws-open' });
  });

  it('已允许 / 无可用窗口被立即回包 → 不通知', async () => {
    // 已允许：直接回 allowed/session/already，不弹卡
    seedChat('ss-1', 'sess-1');
    grantSessionOpen('sess-1');
    addWindow();
    const listener = vi.fn();
    addOpenExternalRequestListener(listener);
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(lastResult(send).outcome).toMatchObject({ ok: true, kind: 'allowed', already: true });
    expect(listener).not.toHaveBeenCalled();
    // 无可用窗口：no-window 回包、不登记在途（用未授权的会话，否则会命中「已允许」分支）
    windows.length = 0;
    const send2 = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-2', streamSessionId: 'ss-2' }), CTX, send2);
    expect(lastResult(send2).outcome).toMatchObject({ ok: false, reason: 'no-window' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('监听器抛错不影响申请登记', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    addOpenExternalRequestListener(() => {
      throw new Error('监听器坏了');
    });
    const send = vi.fn();
    // 监听器异常被隔离——handleOpenExternalRequest 不抛，申请照常登记在途
    await expect(handleOpenExternalRequest(commitRequest(), CTX, send)).resolves.toBe(true);
    expect(send).not.toHaveBeenCalled(); // 卡正常挂着（没有立即回包）
    // 在途可正常结算（登记未被监听器异常破坏）
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toMatchObject({ ok: true, kind: 'allowed', scope: 'session' });
  });
});
