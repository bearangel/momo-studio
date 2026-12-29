// electron/tests/tray/tray-signals.test.ts
//
// 信号汇总 connectTraySignals（spec 2026-12-29-system-tray §5.2）：订阅六路既有
// 监听口，按规则过滤后转发 notify。mock 边界（momo-test-rules）：只 mock electron
// 边界（__setElectronApisForTest 注入假窗口——vi.mock 拦不到 loadElectronApis 的
// raw require）与 logger（静音输出）；六个监听口、过滤逻辑、任务仓库、SQLite 全部
// 真实实现（AP_USER_DATA_DIR 临时库 + runMigrations，夹具同 task/human-ipc.test.ts
// 与 sandbox/open-external-listener.test.ts）。
//
// 弹卡路径（open-external 一路）只在 darwin 存在——整条用例 describe.skipIf 包裹，
// 不 mock process.platform（仓库纪律）。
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
import { connectTraySignals } from '../../src/main/tray/tray-signals';
import {
  emitHumanChanged,
  emitRunChanged,
  __clearLifecycleListenersForTest,
} from '../../src/main/task/lifecycle-runs';
import {
  requestAgentOpConfirm,
  addAgentOpConfirmListener,
  __clearAgentOpConfirmListenersForTest,
  __resetPendingForTest,
  __resolveForTest,
  type AgentOpConfirmPayload,
} from '../../src/main/agent/agent-op-confirm';
import {
  handleOpenExternalRequest,
  __resetOpenPendingForTest,
  __clearOpenExternalListenersForTest,
} from '../../src/main/sandbox/open-external';
import { __resetPermissionServiceForTest } from '../../src/main/sandbox/permissions/service';
import { createBrowserPushHooks, __clearBrowserNoticeListenersForTest } from '../../src/main/browser/ipc';
import { notifySessionQuiet, __resetIdleEdgeStateForTest } from '../../src/main/agent/router-service';
import { insertTask } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const windows: Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> = [];
const ipcMainHandleMock = vi.fn();

beforeAll(() => {
  // electron 边界：假主窗口（agent-op-confirm 的 broadcast / open-external 的弹卡
  // 探测）+ ipcMain.handle 捕获（handleOpenExternalRequest 内部装配路径）
  __setElectronApisForTest({
    BrowserWindow: { getAllWindows: () => windows },
    ipcMain: { handle: ipcMainHandleMock },
  });
});
afterAll(() => { __setElectronApisForTest(null); });

const tmpRoot = path.join(os.tmpdir(), `ap-tray-signals-${Date.now()}`);

let notify: ReturnType<typeof vi.fn>;
let disconnect: (() => void) | null = null;

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT OR IGNORE INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', '托盘信号测试工作空间', '/tmp/none', 'u-test');
  windows.length = 0;
  ipcMainHandleMock.mockClear();
  // 六路监听器集 + 在途状态全部清空（用例隔离——各模块的测试清扫后门）
  __clearLifecycleListenersForTest();
  __clearAgentOpConfirmListenersForTest();
  __clearOpenExternalListenersForTest();
  __clearBrowserNoticeListenersForTest();
  __resetIdleEdgeStateForTest();
  __resetOpenPendingForTest();
  __resetPermissionServiceForTest();
  __resetPendingForTest();
  notify = vi.fn();
});

afterEach(() => {
  disconnect?.();
  disconnect = null;
  __clearLifecycleListenersForTest();
  __clearAgentOpConfirmListenersForTest();
  __clearOpenExternalListenersForTest();
  __clearBrowserNoticeListenersForTest();
  __resetIdleEdgeStateForTest();
  __resetOpenPendingForTest();
  __resetPermissionServiceForTest();
  __resetPendingForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function fakeWindow(): { isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } } {
  return { isDestroyed: () => false, webContents: { send: vi.fn() } };
}

/** 种聊天会话 + 一条 agent 消息流（open-external 的 resolveStreamOwner 命中必需） */
function seedChat(streamSessionId: string, sessionId: string, workspaceId = 'ws-open'): void {
  const db = getDb();
  db.prepare(
    'INSERT OR IGNORE INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)',
  ).run(workspaceId, '打开测试工作空间', '/tmp/none', 'u-test');
  db.prepare(
    'INSERT OR IGNORE INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
  ).run(sessionId, workspaceId, '打开测试会话', 'chat', Date.now(), Date.now());
  db.prepare(
    `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(`m-${streamSessionId}`, sessionId, 'agent-x', 'message', '', streamSessionId, workspaceId, Date.now(), Date.now());
}

/** 打开外部应用申请载荷（形状对齐 sandbox/open-external-listener.test.ts） */
function commitRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'open-external:request',
    requestId: 'req-1',
    streamSessionId: 'ss-1',
    target: '用 VS Code 打开 /tmp/proj',
    ...overrides,
  };
}
const OPEN_CTX = { workspaceId: 'ws-open', agentName: '小开', childKey: 'inst-1:12345' };

/** 扩权确认卡载荷底座（requestId / expiresAt 由 requestAgentOpConfirm 补齐） */
const OP_BASE: Omit<AgentOpConfirmPayload, 'requestId' | 'expiresAt'> = {
  workspaceId: 'ws1',
  requester: { agentName: '小扩', op: 'capabilities:update', toolName: 'update_agent_capabilities' },
  diff: { target: { kind: 'member', name: '成员甲' }, adds: [], removes: [] },
};

describe('connectTraySignals（spec §5.2，六路 → notify）', () => {
  it('human:changed inserted → notify({ source: "human-request", sessionId })；answered / expired 不通知', () => {
    disconnect = connectTraySignals(notify);

    emitHumanChanged({ sessionId: 'sess-h', kind: 'inserted' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'human-request', sessionId: 'sess-h' });

    // 已答复 / 已过期不点亮托盘
    emitHumanChanged({ sessionId: 'sess-h', kind: 'answered', requestId: 'r1' });
    emitHumanChanged({ sessionId: 'sess-h', kind: 'expired' });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('task:runChanged failed / submitted → notify({ source: "run-status" })；dispatch 来源与其余状态不通知', () => {
    const sExec = insertSession({ workspaceId: 'ws1', title: '执行会话', kind: 'chat' }).id;
    const sSrc = insertSession({ workspaceId: 'ws1', title: '来源会话', kind: 'chat' }).id;
    // 看板任务：带执行会话
    const userTask = insertTask({ workspaceId: 'ws1', title: '看板任务', creatorUserId: 'u', executionSessionId: sExec });
    // 只有来源会话的任务：sessionId 退而取 sourceSessionId
    const srcTask = insertTask({ workspaceId: 'ws1', title: '来源会话任务', creatorUserId: 'u', sourceSessionId: sSrc });
    // 派发链簿记行：不点亮托盘
    const dispTask = insertTask({ workspaceId: 'ws1', title: '链簿记', creatorUserId: 'u', origin: 'dispatch' });
    disconnect = connectTraySignals(notify);

    emitRunChanged(userTask.id, 'run-1', 'failed');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'run-status', sessionId: sExec });

    emitRunChanged(userTask.id, 'run-2', 'submitted');
    expect(notify).toHaveBeenCalledTimes(2);

    // 其余状态（running / waiting_human / accepted…）不通知
    emitRunChanged(userTask.id, 'run-3', 'running');
    expect(notify).toHaveBeenCalledTimes(2);

    // sessionId 退而取 sourceSessionId
    emitRunChanged(srcTask.id, 'run-4', 'failed');
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ source: 'run-status', sessionId: sSrc });

    // 派发链簿记行：failed / submitted 都不通知
    emitRunChanged(dispTask.id, 'run-5', 'submitted');
    emitRunChanged(dispTask.id, 'run-6', 'failed');
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('requestAgentOpConfirm 弹卡 → notify({ source: "agent-op-confirm", sessionId: null })', async () => {
    windows.push(fakeWindow());
    disconnect = connectTraySignals(notify);
    // 旁挂一个监听器记下 requestId（notify 只收 AttentionInfo，不含载荷）
    let requestId = '';
    addAgentOpConfirmListener((p) => { requestId = p.requestId; });

    void requestAgentOpConfirm(OP_BASE, 'ck-confirm');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'agent-op-confirm', sessionId: null });

    // 收敛挂起的确认（否则要等 10 分钟超时）
    await __resolveForTest(requestId, false);
  });

  it('浏览器 trust-request / agent-waiting-release → notify({ source: "browser-notice" })；crash-reloaded 不通知', () => {
    disconnect = connectTraySignals(notify);
    const hooks = createBrowserPushHooks({ send: vi.fn() });

    hooks.pushNotice('trust-request', '要信任该站点吗', 'ws1');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'browser-notice', sessionId: null });

    // 其余 kind（崩溃自动重载）不点亮托盘
    hooks.pushNotice('crash-reloaded', '页面渲染进程崩溃，已自动重载', 'ws1');
    expect(notify).toHaveBeenCalledTimes(1);

    hooks.pushNotice('agent-waiting-release', '浏览器在等待释放', 'ws1');
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith({ source: 'browser-notice', sessionId: null });
  });

  it('notifySessionQuiet(s, "done") → notify({ source: "session-quiet", sessionId: s })', () => {
    disconnect = connectTraySignals(notify);

    notifySessionQuiet('sess-q', 'done');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'session-quiet', sessionId: 'sess-q' });
  });

  // R-12 fail-open：任务行不存在（getTask 回 null，如已被清理的簿记行）时不得把
  // 「读不到行」误判成 dispatch 来源过滤掉，也不得抛错——仍通知、sessionId: null
  it('任务行不存在（getTask 回 null）+ failed → 仍通知 { source: "run-status", sessionId: null }', () => {
    disconnect = connectTraySignals(notify);

    expect(() => emitRunChanged('t-gone', 'run-1', 'failed')).not.toThrow();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'run-status', sessionId: null });
  });

  it('任务行不存在 + submitted → 仍通知 sessionId: null（不误判 dispatch 过滤）', () => {
    disconnect = connectTraySignals(notify);

    emitRunChanged('t-gone', 'run-2', 'submitted');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'run-status', sessionId: null });
  });

  it('任务行不存在 → 连续触发每次都通知（fail-open 稳定、不被首读 null 短路）', () => {
    disconnect = connectTraySignals(notify);

    emitRunChanged('t-gone', 'run-3', 'failed');
    emitRunChanged('t-gone', 'run-4', 'submitted');
    emitRunChanged('t-gone', 'run-5', 'failed');
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith({ source: 'run-status', sessionId: null });
  });

  it('断开之后六路都不再通知', async () => {
    const sExec = insertSession({ workspaceId: 'ws1', title: '断开用例执行会话', kind: 'chat' }).id;
    const userTask = insertTask({ workspaceId: 'ws1', title: '断开用例任务', creatorUserId: 'u', executionSessionId: sExec });
    seedChat('ss-1', 'sess-dc');
    windows.push(fakeWindow());
    const off = connectTraySignals(notify);
    off();

    // 六路照常触发（前提自证：发射点真实走到——open-external 一路在非 darwin 上
    // 有平台门〔弹卡路径仅 darwin，见文件尾 describe.skipIf〕，那里实际五路）
    emitHumanChanged({ sessionId: 'sess-h2', kind: 'inserted' });
    emitRunChanged(userTask.id, 'run-x', 'failed');
    let requestId = '';
    addAgentOpConfirmListener((p) => { requestId = p.requestId; });
    void requestAgentOpConfirm(OP_BASE, 'ck-dc');
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), OPEN_CTX, send);
    createBrowserPushHooks({ send: vi.fn() }).pushNotice('trust-request', '信任卡', 'ws1');
    notifySessionQuiet('sess-q2', 'done');
    await __resolveForTest(requestId, false);

    expect(notify).not.toHaveBeenCalled();
  });
});

// 弹卡路径只在 darwin 存在（handleOpenExternalRequest 第 1 步平台门）；不 mock
// process.platform（仓库纪律），非 darwin 上整条跳过。
describe.skipIf(process.platform !== 'darwin')('open-external 一路（弹卡路径仅 darwin）', () => {
  it('弹卡后 → notify({ source: "open-external", sessionId })', async () => {
    seedChat('ss-1', 'sess-oe');
    windows.push(fakeWindow());
    disconnect = connectTraySignals(notify);

    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), OPEN_CTX, send);
    // 前提自证：卡确实弹出（没有立即回包）
    expect(send).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith({ source: 'open-external', sessionId: 'sess-oe' });
  });
});
