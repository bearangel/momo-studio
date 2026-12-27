// electron/tests/sandbox/open-external.test.ts
// 沙箱「打开外部应用」申请的主进程侧处理（设计 2026-12-24 §5.4 / §5.5）：
// 处理顺序、先到先得、取代规则、超时、运行时退出、两条落地前复核、授权落地与 IPC 答复。
// electron API 经 __setElectronApisForTest 注入（照 tests/agent/resource-op-confirm.test.ts）。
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
  resolvePendingOpenByChildExit,
  registerOpenExternalIpc,
  __resolveOpenForTest,
  __resetOpenPendingForTest,
} from '../../src/main/sandbox/open-external';
import {
  OPEN_EXTERNAL_CARD_CHANNEL,
  OPEN_EXTERNAL_FAILURE_REASONS,
  OPEN_EXTERNAL_REPLY_INVOKE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_SETTLED_CHANNEL,
  OPEN_EXTERNAL_WAIT_MS,
  OPEN_TARGET_MAX,
  OPEN_REASON_MAX,
  isOpenExternalFailureReason,
  normalizeOpenTarget,
  normalizeOpenReason,
  type OpenExternalCardPayload,
  type OpenExternalOutcome,
} from '../../src/main/sandbox/open-external-protocol';
import {
  grantSessionOpen,
  isSessionOpenGranted,
  listSessionOpenGrants,
} from '../../src/main/sandbox/open-grant';
import { clearSessionGrants, clearWorkspaceGrants } from '../../src/main/sandbox/write-grant';
import { isOpenExternalAllowed } from '../../src/main/sandbox/open-state';
import {
  addPermissionGrant,
  appendUserRule,
  ensureLegacyPermissionMigration,
  listSessionGrants,
  listWorkspaceGrants,
  readUserRulesDoc,
  removeUserRuleById,
} from '../../src/main/sandbox/permissions/store';
import {
  consumeOnceOpenExternal,
  deleteOpenExternalPending,
  getOpenExternalPending,
  grantOnceOpenExternal,
  listOpenExternalPendingByChild,
  listOpenExternalPendingBySession,
  listPendingPermissions,
  registerOpenExternalPending,
  __resetPermissionServiceForTest,
} from '../../src/main/sandbox/permissions/service';
import { getSandboxSettings } from '../../src/main/sandbox/settings';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { markSessionReadonly } from '../../src/main/sandbox/write-blocked-emit';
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

const tmpRoot = path.join(os.tmpdir(), `ap-open-external-test-${Date.now()}`);
const readonlyIds: string[] = [];

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  windows.length = 0;
  ipcMainHandleMock.mockClear();
  __resetPermissionServiceForTest();
  __resetOpenPendingForTest();
});
afterEach(() => {
  __resetOpenPendingForTest();
  __resetPermissionServiceForTest();
  for (const id of readonlyIds.splice(0)) markSessionReadonly(id, false);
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

function kvCountLike(prefix: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS c FROM kv_store WHERE key LIKE ?')
    .get(`${prefix}%`) as { c: number };
  return row.c;
}

function lastResult(send: ReturnType<typeof vi.fn>): { requestId: string; outcome: OpenExternalOutcome } {
  const calls = send.mock.calls.filter(
    (c) => (c[0] as { type?: unknown } | undefined)?.type === OPEN_EXTERNAL_RESULT_TYPE,
  );
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]![0] as { requestId: string; outcome: OpenExternalOutcome };
}

/** 某窗口收到的 open-external:settled 撤回载荷列表 */
function settledPayloads(w: { webContents: { send: ReturnType<typeof vi.fn> } }): unknown[] {
  return w.webContents.send.mock.calls
    .filter((c) => c[0] === OPEN_EXTERNAL_SETTLED_CHANNEL)
    .map((c) => c[1]);
}

describe('open-external-protocol 归属与规范化边界（控制者裁定）', () => {
  it('normalizeOpenTarget：非字符串 / 空白 / 超长（码点）→ null；前后空白 trim；200 码点通过、201 拒绝', () => {
    expect(normalizeOpenTarget('  打开项目  ')).toBe('打开项目');
    expect(normalizeOpenTarget(42)).toBeNull();
    expect(normalizeOpenTarget(undefined)).toBeNull();
    expect(normalizeOpenTarget('   ')).toBeNull();
    expect(normalizeOpenTarget('a'.repeat(OPEN_TARGET_MAX))).toBe('a'.repeat(OPEN_TARGET_MAX));
    expect(normalizeOpenTarget('a'.repeat(OPEN_TARGET_MAX + 1))).toBeNull();
    // 码点口径：代理对（emoji）算一个码点
    expect(normalizeOpenTarget('😀'.repeat(OPEN_TARGET_MAX))).toBe('😀'.repeat(OPEN_TARGET_MAX));
    expect(normalizeOpenTarget('😀'.repeat(OPEN_TARGET_MAX + 1))).toBeNull();
  });

  it('normalizeOpenReason：null / undefined / 空白 → undefined；非字符串或超长 → null；300 码点通过、301 拒绝', () => {
    expect(normalizeOpenReason(null)).toBeUndefined();
    expect(normalizeOpenReason(undefined)).toBeUndefined();
    expect(normalizeOpenReason('   ')).toBeUndefined();
    expect(normalizeOpenReason('  需要改代码  ')).toBe('需要改代码');
    expect(normalizeOpenReason(123)).toBeNull();
    expect(normalizeOpenReason({})).toBeNull();
    expect(normalizeOpenReason('r'.repeat(OPEN_REASON_MAX))).toBe('r'.repeat(OPEN_REASON_MAX));
    expect(normalizeOpenReason('r'.repeat(OPEN_REASON_MAX + 1))).toBeNull();
    expect(normalizeOpenReason('😀'.repeat(OPEN_REASON_MAX + 1))).toBeNull();
  });

  it('FAILURE_REASONS 单点（M5）：协议叶子列全八种失败原因，判定函数只认它们', () => {
    expect([...OPEN_EXTERNAL_FAILURE_REASONS]).toEqual([
      'denied',
      'timeout',
      'no-window',
      'runtime-exit',
      'superseded',
      'readonly',
      'session-gone',
      'bad-request',
    ]);
    for (const reason of OPEN_EXTERNAL_FAILURE_REASONS) {
      expect(isOpenExternalFailureReason(reason)).toBe(true);
    }
    expect(isOpenExternalFailureReason('mystery')).toBe(false);
    expect(isOpenExternalFailureReason('')).toBe(false);
    expect(isOpenExternalFailureReason(42)).toBe(false);
    expect(isOpenExternalFailureReason(null)).toBe(false);
    expect(isOpenExternalFailureReason(undefined)).toBe(false);
  });
});

describe('isOpenExternalAllowed 有效态单点（M3）', () => {
  it('迁移完成后旧全局字段不再决定授权', () => {
    expect(isOpenExternalAllowed(null)).toBe(false);
    expect(isOpenExternalAllowed('sess-1')).toBe(false);
    grantSessionOpen('sess-1');
    expect(isOpenExternalAllowed('sess-1')).toBe(true);
    expect(isOpenExternalAllowed('sess-2')).toBe(false);
    expect(isOpenExternalAllowed(null)).toBe(false);
    updateGlobalSettings({ sandboxOpenExternalPolicy: 'always' });
    expect(isOpenExternalAllowed(null)).toBe(false);
    expect(isOpenExternalAllowed('sess-2')).toBe(false);
  });
  it('迁移后永久批准写规则，撤销规则后不再允许', async () => {
    ensureLegacyPermissionMigration();
    expect(readUserRulesDoc().rules).toEqual([]);
    addWindow();
    seedChat('ss-1', 'sess-1');
    await handleOpenExternalRequest(commitRequest(), CTX, vi.fn());
    await __resolveOpenForTest('req-1', 'always');
    const rule = readUserRulesDoc().rules.find((r) => r.type === 'open_external' && r.effect === 'allow');
    expect(rule?.id).toBeTruthy();
    expect(isOpenExternalAllowed(null)).toBe(true);
    if (!rule?.id) throw new Error('永久规则缺失');
    expect(removeUserRuleById(rule.id)).toBe(true);
    expect(isOpenExternalAllowed(null)).toBe(false);
  });
});

describe('handleOpenExternalRequest 处理顺序与授权落地', () => {
  it('工作空间授权按实际工作空间生效，挂卡期间新增的授权也被复核', async () => {
    seedChat('ss-1', 'sess-1');
    addPermissionGrant('workspace', CTX.workspaceId, { effect: 'allow', resource: { kind: 'open_external' } });
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toMatchObject({ ok: true, kind: 'allowed', already: true });
    seedChat('ss-2', 'sess-2', '二', 'ws-other');
    const send2 = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-2', streamSessionId: 'ss-2' }), { ...CTX, workspaceId: 'ws-other' }, send2);
    expect(send2).not.toHaveBeenCalled();
    addPermissionGrant('workspace', 'ws-other', { effect: 'allow', resource: { kind: 'open_external' } });
    await __resolveOpenForTest('req-2', 'session');
    expect(lastResult(send2).outcome).toMatchObject({ ok: true, kind: 'allowed', already: true });
    expect(isSessionOpenGranted('sess-2')).toBe(false);
  });
  it('默认拒绝由统一求值器阻止申请及在途授权', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    getDb().prepare('INSERT OR REPLACE INTO kv_store (key,value) VALUES (?,?)').run('permission_rules_user_v1', JSON.stringify({ version: 1, rules: [], defaults: { open_external: 'deny' } }));
    await __resolveOpenForTest('req-1', 'always');
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'denied' });
    const send2 = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-2' }), CTX, send2);
    expect(lastResult(send2).outcome).toMatchObject({ ok: false, reason: 'denied' });
    expect(w.webContents.send.mock.calls.filter((c) => c[0] === OPEN_EXTERNAL_CARD_CHANNEL)).toHaveLength(1);
  });
  it('平台不是 darwin → 不弹卡，回 not-applicable', async () => {
    const w = addWindow();
    const send = vi.fn();
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const consumed = await handleOpenExternalRequest(commitRequest(), CTX, send);
      expect(consumed).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({
      type: OPEN_EXTERNAL_RESULT_TYPE,
      requestId: 'req-1',
      outcome: { ok: true, kind: 'not-applicable' },
    });
  });

  it('全局 always → 不弹卡，回 allowed/always/already', async () => {
    seedChat('ss-1', 'sess-1');
    updateGlobalSettings({ sandboxOpenExternalPolicy: 'always' });
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: true });
  });

  it('会话已授权 → 不弹卡，回 allowed/session/already', async () => {
    seedChat('ss-1', 'sess-1');
    grantSessionOpen('sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: true });
  });

  it('显式拒绝优先于已有会话授权，不得静默回报已允许', async () => {
    seedChat('ss-1', 'sess-1');
    grantSessionOpen('sess-1');
    appendUserRule({ type: 'open_external', effect: 'deny' });
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'denied' });
    expect(w.webContents.send).not.toHaveBeenCalled();
  });

  it('只读委派会话 → 回 readonly，不弹卡', async () => {
    seedChat('ss-1', 'sess-ro');
    markSessionReadonly('sess-ro', true);
    readonlyIds.push('sess-ro');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'readonly' });
    if (!outcome.ok) expect(outcome.message).toContain('只读');
  });

  it('正常申请：广播一张卡，载荷字段逐项正确；点「本会话允许」后 send 收到结果、会话授权键已写', async () => {
    seedChat('ss-1', 'sess-1', '我的会话');
    const w = addWindow();
    const send = vi.fn();
    const before = Date.now();
    const consumed = await handleOpenExternalRequest(
      commitRequest({ target: '  用 VS Code 打开 /tmp/a  ', reason: '  需要改代码  ' }),
      CTX,
      send,
    );
    expect(consumed).toBe(true);
    // 广播：通道与载荷字段逐项
    expect(w.webContents.send).toHaveBeenCalledTimes(1);
    expect(w.webContents.send.mock.calls[0]![0]).toBe(OPEN_EXTERNAL_CARD_CHANNEL);
    const card = w.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card).toMatchObject({
      requestId: 'req-1',
      agentName: '小开',
      sessionTitle: '我的会话',
      target: '用 VS Code 打开 /tmp/a',
      reason: '需要改代码',
      canSession: true,
    });
    expect(card.expiresAt).toBeGreaterThanOrEqual(before + OPEN_EXTERNAL_WAIT_MS);
    expect(card.expiresAt).toBeLessThanOrEqual(Date.now() + OPEN_EXTERNAL_WAIT_MS);
    // 尚未答复：不写授权
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    // 点「本会话允许」
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(send).toHaveBeenCalledWith({
      type: OPEN_EXTERNAL_RESULT_TYPE,
      requestId: 'req-1',
      outcome: { ok: true, kind: 'allowed', scope: 'session', already: false },
    });
    expect(isSessionOpenGranted('sess-1')).toBe(true);
    expect(listSessionOpenGrants().map((g) => g.sessionId)).toContain('sess-1');
    // 结算即撤回（I1）：卡片结算后向全部窗口广播 open-external:settled，载荷 { requestId }
    expect(w.webContents.send).toHaveBeenCalledTimes(2);
    expect(w.webContents.send.mock.calls[1]).toEqual([
      OPEN_EXTERNAL_SETTLED_CHANNEL,
      { requestId: 'req-1' },
    ]);
  });

  it('没给 reason 时卡片载荷不带 reason 键', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    await handleOpenExternalRequest(commitRequest(), CTX, vi.fn());
    const card = w.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect('reason' in card).toBe(false);
  });

  it('点「永久允许」→ 写全局规则，会话键不写', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'always')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: false });
    expect(isOpenExternalAllowed(null)).toBe(true);
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
  });

  it('点「拒绝」→ 什么都不写，且结算后广播撤回（I1）', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'deny')).resolves.toEqual({ skipped: false });
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'denied' });
    if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
    expect(getSandboxSettings().openExternalPolicy).toBe('request');
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-1' }]);
  });

  it('会话解析失败：canSession=false；此时答复 session 按 bad-request 处理、不写', async () => {
    // 不种 messages 行 → resolveStreamOwner 返回 null
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest({ streamSessionId: 'ss-missing' }), CTX, send);
    const card = w.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card.canSession).toBe(false);
    expect(card.sessionTitle).toBeNull();
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'bad-request' });
    if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
    expect(getSandboxSettings().openExternalPolicy).toBe('request');
  });

  it('先到先得：第二次答复 skipped，授权键未重复写（Review Focus 3）', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    // 第二次答复（换成 always）必须被忽略，且不得写全局设置
    await expect(__resolveOpenForTest('req-1', 'always')).resolves.toEqual({ skipped: true });
    expect(getSandboxSettings().openExternalPolicy).toBe('request');
    expect(kvCountLike('permission_grant_session_')).toBe(1);
    // 只有一次结果回写
    const results = send.mock.calls.filter(
      (c) => (c[0] as { type?: unknown } | undefined)?.type === OPEN_EXTERNAL_RESULT_TYPE,
    );
    expect(results).toHaveLength(1);
    // 只有一次撤回广播（skipped 的迟到答复不重复广播）
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-1' }]);
  });

  it('超时（假定时器推进 10 分钟）→ timeout、零写入、广播撤回（I1）', async () => {
    vi.useFakeTimers();
    try {
      seedChat('ss-1', 'sess-1');
      const w = addWindow();
      const send = vi.fn();
      await handleOpenExternalRequest(commitRequest(), CTX, send);
      vi.advanceTimersByTime(OPEN_EXTERNAL_WAIT_MS + 1);
      const outcome = lastResult(send).outcome;
      expect(outcome).toMatchObject({ ok: false, reason: 'timeout' });
      if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
      expect(isSessionOpenGranted('sess-1')).toBe(false);
      expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
      expect(getSandboxSettings().openExternalPolicy).toBe('request');
      expect(settledPayloads(w)).toEqual([{ requestId: 'req-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('超时后迟到答复：skipped、零写入（Review Focus 5）', async () => {
    vi.useFakeTimers();
    try {
      seedChat('ss-1', 'sess-1');
      const w = addWindow();
      const send = vi.fn();
      await handleOpenExternalRequest(commitRequest(), CTX, send);
      vi.advanceTimersByTime(OPEN_EXTERNAL_WAIT_MS + 1);
      expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'timeout' });
      await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: true });
      await expect(__resolveOpenForTest('req-1', 'always')).resolves.toEqual({ skipped: true });
      expect(isSessionOpenGranted('sess-1')).toBe(false);
      expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
      expect(getSandboxSettings().openExternalPolicy).toBe('request');
      const results = send.mock.calls.filter(
        (c) => (c[0] as { type?: unknown } | undefined)?.type === OPEN_EXTERNAL_RESULT_TYPE,
      );
      expect(results).toHaveLength(1);
      // 迟到答复不再广播撤回（只有超时那一次）
      expect(settledPayloads(w)).toEqual([{ requestId: 'req-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('没有可用窗口 → no-window（不登记在途）', async () => {
    seedChat('ss-1', 'sess-1');
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'no-window' });
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: true });
    expect(isSessionOpenGranted('sess-1')).toBe(false);
  });

  it('请求方运行时退出 → 在途申请回 runtime-exit、广播撤回（其它 childKey 不受影响）', async () => {
    seedChat('ss-1', 'sess-a');
    seedChat('ss-2', 'sess-b');
    const w = addWindow();
    const sendA = vi.fn();
    const sendB = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-a', streamSessionId: 'ss-1' }), { ...CTX, childKey: 'c-a' }, sendA);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-b', streamSessionId: 'ss-2' }), { ...CTX, childKey: 'c-b' }, sendB);
    resolvePendingOpenByChildExit('c-a');
    const outcomeA = lastResult(sendA).outcome;
    expect(outcomeA).toMatchObject({ ok: false, reason: 'runtime-exit' });
    if (!outcomeA.ok) expect(outcomeA.message.length).toBeGreaterThan(0);
    // 只撤回退出的那个申请；另一个 childKey 仍在途，可正常结算
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-a' }]);
    expect(sendB).not.toHaveBeenCalled();
    await expect(__resolveOpenForTest('req-b', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(sendB).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: false });
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-a' }, { requestId: 'req-b' }]);
  });

  it('同运行时同会话的新申请 → 旧申请回 superseded；先撤回旧卡再广播新卡（I1）', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-old' }), CTX, send);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-new' }), CTX, send);
    // 旧申请被结算为 superseded
    expect(send).toHaveBeenCalledWith({
      type: OPEN_EXTERNAL_RESULT_TYPE,
      requestId: 'req-old',
      outcome: expect.objectContaining({ ok: false, reason: 'superseded' }),
    });
    // 顺序：旧卡 → 旧卡撤回 → 新卡（新卡先到会被撤回消息短暂遮住，不能反过来）
    const calls = w.webContents.send.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toEqual([
      [OPEN_EXTERNAL_CARD_CHANNEL, expect.objectContaining({ requestId: 'req-old' })],
      [OPEN_EXTERNAL_SETTLED_CHANNEL, { requestId: 'req-old' }],
      [OPEN_EXTERNAL_CARD_CHANNEL, expect.objectContaining({ requestId: 'req-new' })],
    ]);
    // 新申请在途：旧 id 再答复 skipped，新 id 正常结算
    await expect(__resolveOpenForTest('req-old', 'session')).resolves.toEqual({ skipped: true });
    await expect(__resolveOpenForTest('req-new', 'session')).resolves.toEqual({ skipped: false });
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-old' }, { requestId: 'req-new' }]);
    expect(isSessionOpenGranted('sess-1')).toBe(true);
  });

  it('同运行时不同会话 → 两个都在途，互不取代', async () => {
    seedChat('ss-1', 'sess-a');
    seedChat('ss-2', 'sess-b');
    addWindow();
    const sendA = vi.fn();
    const sendB = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-a', streamSessionId: 'ss-1' }), CTX, sendA);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-b', streamSessionId: 'ss-2' }), CTX, sendB);
    expect(sendA).not.toHaveBeenCalled();
    expect(sendB).not.toHaveBeenCalled();
    await expect(__resolveOpenForTest('req-a', 'session')).resolves.toEqual({ skipped: false });
    await expect(__resolveOpenForTest('req-b', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(sendA).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: false });
    expect(lastResult(sendB).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: false });
  });

  it('不同运行时同会话 → 两个都在途，互不取代', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const sendA = vi.fn();
    const sendB = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-a' }), { ...CTX, childKey: 'c-a' }, sendA);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-b' }), { ...CTX, childKey: 'c-b' }, sendB);
    expect(sendA).not.toHaveBeenCalled();
    expect(sendB).not.toHaveBeenCalled();
    await expect(__resolveOpenForTest('req-a', 'deny')).resolves.toEqual({ skipped: false });
    await expect(__resolveOpenForTest('req-b', 'deny')).resolves.toEqual({ skipped: false });
    expect(lastResult(sendA).outcome).toMatchObject({ ok: false, reason: 'denied' });
    expect(lastResult(sendB).outcome).toMatchObject({ ok: false, reason: 'denied' });
  });

  it('落地前复核：会话已不存在 → 不写、回 session-gone（Review Focus 1）', async () => {
    seedChat('ss-1', 'sess-gone');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    // 挂卡期间会话被删（直接删行，模拟授权键尚未/未能随会话清理的情形）
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run('sess-gone');
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'session-gone' });
    if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
    expect(isSessionOpenGranted('sess-gone')).toBe(false);
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
  });

  it('落地前复核：挂卡期间全局已变 always → 回 allowed/always/already、不写（Review Focus 2）', async () => {
    seedChat('ss-1', 'sess-1');
    seedChat('ss-2', 'sess-2');
    seedChat('ss-3', 'sess-3');
    addWindow();
    // 挂三张卡（不同会话，互不取代），挂卡期间在设置里改成 always
    const send1 = vi.fn();
    const send2 = vi.fn();
    const send3 = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-1', streamSessionId: 'ss-1' }), CTX, send1);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-2', streamSessionId: 'ss-2' }), CTX, send2);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-3', streamSessionId: 'ss-3' }), CTX, send3);
    appendUserRule({ type: 'open_external', effect: 'allow' });
    // 无论点哪个按钮，都按真实状态回 allowed/always/already，不写会话键
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    await expect(__resolveOpenForTest('req-2', 'deny')).resolves.toEqual({ skipped: false });
    await expect(__resolveOpenForTest('req-3', 'always')).resolves.toEqual({ skipped: false });
    for (const send of [send1, send2, send3]) {
      expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: true });
    }
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(isSessionOpenGranted('sess-2')).toBe(false);
    expect(isSessionOpenGranted('sess-3')).toBe(false);
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
  });

  it('落地前复核：挂卡期间会话已获授权 → 点「本会话允许」回 allowed/session/already=true，不重写 updated_at（M3）', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    // 挂卡期间会话已在别处获得授权（例如另一运行时的卡片先一步点了「本会话允许」）
    grantSessionOpen('sess-1');
    getDb()
      .prepare("UPDATE kv_store SET updated_at = '2000-01-01 00:00:00' WHERE key = ?")
      .run('permission_grant_session_sess-1');
    const before = getDb()
      .prepare('SELECT value, updated_at FROM kv_store WHERE key = ?')
      .get('permission_grant_session_sess-1') as { value: string; updated_at: string };
    expect(JSON.parse(before.value)).toMatchObject([{ resource: { kind: 'open_external' } }]);
    expect(before.updated_at).toBe('2000-01-01 00:00:00');

    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: true });
    const after = getDb()
      .prepare('SELECT value, updated_at FROM kv_store WHERE key = ?')
      .get('permission_grant_session_sess-1');
    // 幂等：已授权不再 upsert，updated_at 保持原值（不再刷新授权时间）
    expect(after).toEqual(before);
    expect(kvCountLike('permission_grant_session_')).toBe(1);
    expect(settledPayloads(w)).toEqual([{ requestId: 'req-1' }]);
  });

  it('broadcast 逐窗口防御（M2）：某窗口 send 抛错不阻塞其它窗口收到卡片；全部抛错按无窗口（不登记在途）', async () => {
    seedChat('ss-1', 'sess-1');
    const broken = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    broken.webContents.send.mockImplementation(() => {
      throw new Error('Object has been destroyed');
    });
    const healthy = addWindow();
    windows.unshift(broken);
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    // 坏窗口抛错被吞、健康窗口照常收到卡片；live 计数只算成功送达的窗口（1 > 0 正常登记）
    expect(healthy.webContents.send).toHaveBeenCalledWith(
      OPEN_EXTERNAL_CARD_CHANNEL,
      expect.objectContaining({ requestId: 'req-1' }),
    );
    expect(send).not.toHaveBeenCalled();
    await expect(__resolveOpenForTest('req-1', 'deny')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'denied' });

    // 全部窗口 send 都抛错 → live 为 0，按无窗口结算、不登记在途
    windows.length = 0;
    const broken2 = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    broken2.webContents.send.mockImplementation(() => {
      throw new Error('Object has been destroyed');
    });
    windows.push(broken2);
    const send2 = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-2' }), CTX, send2);
    expect(lastResult(send2).outcome).toMatchObject({ ok: false, reason: 'no-window' });
    await expect(__resolveOpenForTest('req-2', 'session')).resolves.toEqual({ skipped: true });
  });

  it('载荷形状非法（缺 target、target 超长、reason 超长、非字符串）→ bad-request，不弹卡', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const badPayloads: Array<Record<string, unknown>> = [
      { target: undefined },
      { target: '' },
      { target: '   ' },
      { target: 42 },
      { target: 'a'.repeat(OPEN_TARGET_MAX + 1) },
      { reason: 'r'.repeat(OPEN_REASON_MAX + 1) },
      { reason: 42 },
      { streamSessionId: undefined },
      { streamSessionId: 42 },
    ];
    for (let i = 0; i < badPayloads.length; i++) {
      const send = vi.fn();
      const reqId = `req-bad-${i}`;
      const consumed = await handleOpenExternalRequest(
        { ...commitRequest({ requestId: reqId }), ...badPayloads[i]! },
        CTX,
        send,
      );
      expect(consumed).toBe(true);
      const outcome = lastResult(send).outcome;
      expect(outcome).toMatchObject({ ok: false, reason: 'bad-request' });
      if (!outcome.ok) expect(outcome.message.length).toBeGreaterThan(0);
      expect(lastResult(send).requestId).toBe(reqId);
    }
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(kvCountLike('sandbox_open_grant_session_')).toBe(0);
  });

  it('type 不匹配或非对象 → 返回 false（不消费、不回写）', async () => {
    const send = vi.fn();
    await expect(handleOpenExternalRequest({ type: 'other', requestId: 'x' }, CTX, send)).resolves.toBe(false);
    await expect(handleOpenExternalRequest(null, CTX, send)).resolves.toBe(false);
    await expect(handleOpenExternalRequest('nope', CTX, send)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('权限库读取失败 → 拒绝，不弹卡或授予权限', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    const send = vi.fn();
    getDb().exec('DROP TABLE kv_store');
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'denied' });
  });

  it('回写通道已关闭（send 抛错）→ 不崩、在途正常结算且不重复', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn(() => { throw new Error('channel closed'); });
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(isSessionOpenGranted('sess-1')).toBe(true);
    await expect(__resolveOpenForTest('req-1', 'deny')).resolves.toEqual({ skipped: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('registerOpenExternalIpc / open-external:reply 答复出口', () => {
  it('注册通道；答复载荷非法（choice 非枚举 / requestId 非字符串）→ skipped:true，在途申请不受影响', async () => {
    registerOpenExternalIpc();
    expect(ipcMainHandleMock).toHaveBeenCalledWith(OPEN_EXTERNAL_REPLY_INVOKE, expect.any(Function));
    const handler = ipcMainHandleMock.mock.calls.find(
      (c) => c[0] === OPEN_EXTERNAL_REPLY_INVOKE,
    )![1] as (evt: unknown, input: unknown) => { skipped: boolean };

    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);

    expect(handler({}, { requestId: 'req-1', choice: 'bogus' })).toEqual({ skipped: true });
    expect(handler({}, { requestId: 'req-1' })).toEqual({ skipped: true });
    expect(handler({}, { requestId: 42, choice: 'session' })).toEqual({ skipped: true });
    expect(handler({}, { requestId: 'ghost', choice: 'session' })).toEqual({ skipped: true });
    expect(handler({}, null)).toEqual({ skipped: true });
    expect(send).not.toHaveBeenCalled();
    expect(isSessionOpenGranted('sess-1')).toBe(false);

    // 在途申请仍在：合法答复正常结算
    expect(handler({}, { requestId: 'req-1', choice: 'session' })).toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: false });
    expect(isSessionOpenGranted('sess-1')).toBe(true);
    // 再答一次 skipped
    expect(handler({}, { requestId: 'req-1', choice: 'session' })).toEqual({ skipped: true });
  });

  it('IPC 答复接受新粒度 once / workspace / forever 与 legacy always 别名', async () => {
    registerOpenExternalIpc();
    const handler = ipcMainHandleMock.mock.calls.find(
      (c) => c[0] === OPEN_EXTERNAL_REPLY_INVOKE,
    )![1] as (evt: unknown, input: unknown) => { skipped: boolean };

    seedChat('ss-once', 'sess-once');
    addWindow();
    const sendOnce = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-once', streamSessionId: 'ss-once' }), CTX, sendOnce);
    expect(handler({}, { requestId: 'req-once', choice: 'once' })).toEqual({ skipped: false });
    expect(lastResult(sendOnce).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'once', already: false });
    expect(consumeOnceOpenExternal('sess-once')).toBe(true);

    seedChat('ss-ws', 'sess-ws', '我的会话', 'ws-ipc-ws');
    const sendWs = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-ipc-ws', streamSessionId: 'ss-ws' }), { ...CTX, workspaceId: 'ws-ipc-ws' }, sendWs);
    expect(handler({}, { requestId: 'req-ipc-ws', choice: 'workspace' })).toEqual({ skipped: false });
    expect(lastResult(sendWs).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'workspace', already: false });
    expect(listWorkspaceGrants('ws-ipc-ws').some((g) => g.resource.kind === 'open_external')).toBe(true);

    seedChat('ss-f', 'sess-f');
    const sendF = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-ipc-forever', streamSessionId: 'ss-f' }), CTX, sendF);
    expect(handler({}, { requestId: 'req-ipc-forever', choice: 'forever' })).toEqual({ skipped: false });
    expect(lastResult(sendF).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: false });
    expect(readUserRulesDoc().rules.some((r) => r.type === 'open_external' && r.effect === 'allow')).toBe(true);
  });
});

describe('open_external 四粒度与 once 租约（2026-12-26 设计 §8.2）', () => {
  it('申请先求值：已有会话 / 工作空间 / 用户规则允许直接回 already，不弹卡不写额外状态', async () => {
    seedChat('ss-session', 'sess-session');
    grantSessionOpen('sess-session');
    const w = addWindow();
    const sendSession = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-already-s', streamSessionId: 'ss-session' }), CTX, sendSession);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(sendSession).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: true });

    seedChat('ss-ws', 'sess-ws');
    addPermissionGrant('workspace', CTX.workspaceId, { effect: 'allow', resource: { kind: 'open_external' }, display: '打开外部应用' });
    const sendWs = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-already-ws', streamSessionId: 'ss-ws' }), CTX, sendWs);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(sendWs).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'workspace', already: true });

    seedChat('ss-rule', 'sess-rule');
    appendUserRule({ type: 'open_external', effect: 'allow' });
    const sendRule = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-already-rule', streamSessionId: 'ss-rule' }), CTX, sendRule);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(sendRule).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: true });
    expect(kvCountLike('permission_grant_session_sess-rule')).toBe(0);
  });

  it('deny 用户规则 → 直接拒绝不弹卡；默认 ask → 弹卡', async () => {
    seedChat('ss-1', 'sess-1');
    appendUserRule({ type: 'open_external', effect: 'deny' });
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'denied' });
    expect(listSessionGrants('sess-1')).toEqual([]);
    expect(listWorkspaceGrants(CTX.workspaceId)).toEqual([]);
    expect(readUserRulesDoc().rules.filter((r) => r.effect === 'allow')).toEqual([]);
  });

  it('申请卡载荷含 scopes / canWorkspace：按会话与工作空间可达性过滤', async () => {
    seedChat('ss-1', 'sess-1');
    const w = addWindow();
    await handleOpenExternalRequest(commitRequest(), CTX, vi.fn());
    const card = w.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card.canSession).toBe(true);
    expect(card.canWorkspace).toBe(true);
    expect(card.scopes).toEqual(['once', 'session', 'workspace', 'forever']);

    // 无会话（消息行不存在）→ 无 once / session
    windows.length = 0;
    const w2 = addWindow();
    await handleOpenExternalRequest(
      commitRequest({ requestId: 'req-nosession', streamSessionId: 'ss-missing' }),
      CTX,
      vi.fn(),
    );
    const card2 = w2.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card2.canSession).toBe(false);
    expect(card2.canWorkspace).toBe(true);
    expect(card2.scopes).toEqual(['workspace', 'forever']);

    // 无工作空间（spawn 闭包 workspaceId 空）→ 无 workspace；无会话时只剩 forever
    windows.length = 0;
    const w3 = addWindow();
    await handleOpenExternalRequest(
      commitRequest({ requestId: 'req-noworkspace', streamSessionId: 'ss-missing' }),
      { ...CTX, workspaceId: '' },
      vi.fn(),
    );
    const card3 = w3.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card3.canSession).toBe(false);
    expect(card3.canWorkspace).toBe(false);
    expect(card3.scopes).toEqual(['forever']);

    // 工作空间行不存在（已删除 / 未建）→ canWorkspace=false、scopes 不含 workspace
    windows.length = 0;
    const w4 = addWindow();
    await handleOpenExternalRequest(
      commitRequest({ requestId: 'req-missing-ws', streamSessionId: 'ss-missing' }),
      { ...CTX, workspaceId: 'ws-does-not-exist' },
      vi.fn(),
    );
    const card4 = w4.webContents.send.mock.calls[0]![1] as OpenExternalCardPayload;
    expect(card4.canSession).toBe(false);
    expect(card4.canWorkspace).toBe(false);
    expect(card4.scopes).toEqual(['forever']);
  });

  it('once：回 allowed/once 并给同聊天会话一次性租约，不写任何 grant 或规则', async () => {
    seedChat('ss-1', 'sess-1');
    seedChat('ss-2', 'sess-2');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'once')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'once', already: false });
    expect(listSessionGrants('sess-1')).toEqual([]);
    expect(listWorkspaceGrants(CTX.workspaceId)).toEqual([]);
    expect(readUserRulesDoc().rules).toEqual([]);
    expect(kvCountLike('permission_grant_session_')).toBe(0);
    expect(kvCountLike('permission_grant_workspace_')).toBe(0);
    // 租约按聊天会话隔离：别的会话无租约；同会话首次消费 true、第二次 false
    expect(consumeOnceOpenExternal('sess-2')).toBe(false);
    expect(consumeOnceOpenExternal('sess-1')).toBe(true);
    expect(consumeOnceOpenExternal('sess-1')).toBe(false);
  });

  it('once 租约 2 分钟后自动失效（未消费也过期）', async () => {
    vi.useFakeTimers();
    try {
      seedChat('ss-1', 'sess-1');
      addWindow();
      const send = vi.fn();
      await handleOpenExternalRequest(commitRequest(), CTX, send);
      await __resolveOpenForTest('req-1', 'once');
      vi.advanceTimersByTime(120_000);
      expect(consumeOnceOpenExternal('sess-1')).toBe(false);
      // 2 分钟内仍有效
      grantOnceOpenExternal('sess-1');
      vi.advanceTimersByTime(119_999);
      expect(consumeOnceOpenExternal('sess-1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('once 无会话归属（canSession=false）→ bad-request，不建租约', async () => {
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest({ streamSessionId: 'ss-missing' }), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'once')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(consumeOnceOpenExternal('sess-anything')).toBe(false);
  });

  it('workspace 无工作空间可达（canWorkspace=false）→ bad-request，不写授权', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), { ...CTX, workspaceId: '' }, send);
    await expect(__resolveOpenForTest('req-1', 'workspace')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'bad-request' });
    expect(kvCountLike('permission_grant_workspace_')).toBe(0);
  });

  it('session 粒度 → 写会话级 open_external grant，回 allowed/session', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'session', already: false });
    const grants = listSessionGrants('sess-1');
    expect(grants).toHaveLength(1);
    expect(grants[0]?.resource).toEqual({ kind: 'open_external' });
    expect(grants[0]?.display).toBe('打开外部应用');
    expect(readUserRulesDoc().rules).toEqual([]);
    expect(isOpenExternalAllowed('sess-1', CTX.workspaceId)).toBe(true);
  });

  it('workspace 粒度 → 写工作空间级 open_external grant，回 allowed/workspace', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', 'workspace')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'workspace', already: false });
    const grants = listWorkspaceGrants(CTX.workspaceId);
    expect(grants).toHaveLength(1);
    expect(grants[0]?.resource).toEqual({ kind: 'open_external' });
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(readUserRulesDoc().rules).toEqual([]);
    expect(isOpenExternalAllowed('sess-1', CTX.workspaceId)).toBe(true);
    expect(isOpenExternalAllowed('other-session', CTX.workspaceId)).toBe(true);
  });

  it('挂卡期间工作空间被删除 → 点 workspace 回 bad-request、不写工作空间授权', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    // 挂卡期间工作空间（及其级联会话）被删
    getDb().prepare('DELETE FROM workspaces WHERE id = ?').run(CTX.workspaceId);
    await expect(__resolveOpenForTest('req-1', 'workspace')).resolves.toEqual({ skipped: false });
    const outcome = lastResult(send).outcome;
    expect(outcome).toMatchObject({ ok: false, reason: 'bad-request' });
    if (!outcome.ok) expect(outcome.message).toContain('工作空间已不存在');
    expect(kvCountLike('permission_grant_workspace_')).toBe(0);
    expect(kvCountLike('permission_grant_session_')).toBe(0);
  });

  it('已有会话授权但会话行已不存在 → 申请回 session-gone，不谎报 allowed/session/already', async () => {
    seedChat('ss-1', 'sess-1');
    addPermissionGrant('session', 'sess-1', { effect: 'allow', resource: { kind: 'open_external' } });
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run('sess-1');
    const w = addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    expect(w.webContents.send).not.toHaveBeenCalled();
    expect(lastResult(send).outcome).toMatchObject({ ok: false, reason: 'session-gone' });
    expect(kvCountLike('permission_grant_session_')).toBe(1);
  });

  it.each(['forever', 'always'] as const)('%s → 写全局 open_external allow 用户规则，对外 outcome scope 为 always', async (choice) => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    await expect(__resolveOpenForTest('req-1', choice)).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: false });
    expect(readUserRulesDoc().rules).toContainEqual(
      expect.objectContaining({ type: 'open_external', effect: 'allow', id: expect.any(String) }),
    );
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(listWorkspaceGrants(CTX.workspaceId)).toEqual([]);
    expect(isOpenExternalAllowed(null, null)).toBe(true);
  });

  it('挂卡期间工作空间已获授权：点「本会话」按真实状态回 allowed/workspace/already，不写会话授权', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    addPermissionGrant('workspace', CTX.workspaceId, { effect: 'allow', resource: { kind: 'open_external' } });
    await expect(__resolveOpenForTest('req-1', 'session')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'workspace', already: true });
    expect(isSessionOpenGranted('sess-1')).toBe(false);
    expect(readUserRulesDoc().rules).toEqual([]);
    expect(kvCountLike('permission_grant_session_')).toBe(0);
  });

  it('已有持久 allow 时点 once 不建租约，按真实状态回 already', async () => {
    seedChat('ss-1', 'sess-1');
    addWindow();
    const send = vi.fn();
    await handleOpenExternalRequest(commitRequest(), CTX, send);
    appendUserRule({ type: 'open_external', effect: 'allow' });
    await expect(__resolveOpenForTest('req-1', 'once')).resolves.toEqual({ skipped: false });
    expect(lastResult(send).outcome).toEqual({ ok: true, kind: 'allowed', scope: 'always', already: true });
    expect(consumeOnceOpenExternal('sess-1')).toBe(false);
  });

  it('超时与运行时退出清掉 pending，不落任何授权或租约', async () => {
    vi.useFakeTimers();
    try {
      seedChat('ss-1', 'sess-1');
      seedChat('ss-2', 'sess-2');
      addWindow();
      const sendTimeout = vi.fn();
      await handleOpenExternalRequest(commitRequest({ requestId: 'req-timeout', streamSessionId: 'ss-1' }), CTX, sendTimeout);
      vi.advanceTimersByTime(OPEN_EXTERNAL_WAIT_MS + 1);
      expect(lastResult(sendTimeout).outcome).toMatchObject({ ok: false, reason: 'timeout' });
      expect(getOpenExternalPending('req-timeout')).toBeUndefined();
      expect(listOpenExternalPendingBySession('sess-1')).toEqual([]);
      expect(listSessionGrants('sess-1')).toEqual([]);
      expect(listWorkspaceGrants(CTX.workspaceId)).toEqual([]);
      expect(readUserRulesDoc().rules).toEqual([]);
      expect(consumeOnceOpenExternal('sess-1')).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    const sendA = vi.fn();
    const sendB = vi.fn();
    addWindow();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-a', streamSessionId: 'ss-1' }), { ...CTX, childKey: 'c-a' }, sendA);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-b', streamSessionId: 'ss-2' }), { ...CTX, childKey: 'c-b' }, sendB);
    resolvePendingOpenByChildExit('c-a');
    expect(lastResult(sendA).outcome).toMatchObject({ ok: false, reason: 'runtime-exit' });
    expect(getOpenExternalPending('req-a')).toBeUndefined();
    expect(listOpenExternalPendingByChild('c-a')).toEqual([]);
    expect(getOpenExternalPending('req-b')).toBeDefined();
    expect(listSessionGrants('sess-1')).toEqual([]);
    expect(listWorkspaceGrants(CTX.workspaceId)).toEqual([]);
    expect(consumeOnceOpenExternal('sess-1')).toBe(false);
  });

  it('同 childKey + 同会话 supersede 旧卡，先撤回旧卡再广播新卡；不同会话不取代', async () => {
    seedChat('ss-1', 'sess-1');
    seedChat('ss-2', 'sess-2');
    const w = addWindow();
    const sendA = vi.fn();
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-old', streamSessionId: 'ss-1' }), CTX, sendA);
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-other', streamSessionId: 'ss-2' }), CTX, vi.fn());
    await handleOpenExternalRequest(commitRequest({ requestId: 'req-new', streamSessionId: 'ss-1' }), CTX, vi.fn());
    expect(lastResult(sendA).outcome).toMatchObject({ ok: false, reason: 'superseded' });
    expect(getOpenExternalPending('req-old')).toBeUndefined();
    expect(getOpenExternalPending('req-other')).toBeDefined();
    expect(getOpenExternalPending('req-new')).toBeDefined();
    const calls = w.webContents.send.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toEqual([
      [OPEN_EXTERNAL_CARD_CHANNEL, expect.objectContaining({ requestId: 'req-old' })],
      [OPEN_EXTERNAL_CARD_CHANNEL, expect.objectContaining({ requestId: 'req-other' })],
      [OPEN_EXTERNAL_SETTLED_CHANNEL, { requestId: 'req-old' }],
      [OPEN_EXTERNAL_CARD_CHANNEL, expect.objectContaining({ requestId: 'req-new' })],
    ]);
  });
});

describe('open_external pending 统一表（PermissionService）', () => {
  function directPayload(requestId: string, overrides: Partial<OpenExternalCardPayload> = {}): OpenExternalCardPayload {
    return {
      requestId,
      agentName: '小开',
      sessionTitle: '打开测试会话',
      target: '打开 Safari',
      canSession: true,
      canWorkspace: true,
      scopes: ['once', 'session', 'workspace', 'forever'],
      expiresAt: Date.now() + 5000,
      ...overrides,
    };
  }

  it('registerOpenExternalPending 进入 listPendingPermissions（kind=open_external）并按会话 / 子进程查询', () => {
    seedChat('ss-1', 'sess-1');
    const send = vi.fn();
    registerOpenExternalPending({
      requestId: 'req-reg',
      childKey: 'c-1',
      workspaceId: CTX.workspaceId,
      sessionId: 'sess-1',
      payload: directPayload('req-reg'),
      send,
      onTimeout: vi.fn(),
    });
    expect(getOpenExternalPending('req-reg')?.payload.target).toBe('打开 Safari');
    expect(listOpenExternalPendingBySession('sess-1').map((r) => r.requestId)).toEqual(['req-reg']);
    expect(listOpenExternalPendingBySession('sess-other')).toEqual([]);
    expect(listOpenExternalPendingByChild('c-1').map((r) => r.requestId)).toEqual(['req-reg']);
    expect(listOpenExternalPendingByChild('c-other')).toEqual([]);
    const view = listPendingPermissions('sess-1').find((v) => v.requestId === 'req-reg');
    expect(view).toMatchObject({
      kind: 'open_external',
      requestId: 'req-reg',
      sessionId: 'sess-1',
      workspaceId: CTX.workspaceId,
      toolName: 'request_open_external',
      resource: { kind: 'open_external', targets: [] },
      scopes: ['once', 'session', 'workspace', 'forever'],
      childKey: 'c-1',
      agentName: '小开',
    });
    expect(listPendingPermissions('sess-other')).toEqual([]);
    expect(listPendingPermissions().some((v) => v.requestId === 'req-reg')).toBe(true);
    expect(deleteOpenExternalPending('req-reg')?.requestId).toBe('req-reg');
    expect(getOpenExternalPending('req-reg')).toBeUndefined();
    expect(deleteOpenExternalPending('req-reg')).toBeUndefined();
  });

  it('定时器按 payload.expiresAt 触发 onTimeout；删除后不再触发', () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      registerOpenExternalPending({
        requestId: 'req-timer',
        childKey: 'c-1',
        workspaceId: null,
        sessionId: null,
        payload: directPayload('req-timer', { canSession: false, canWorkspace: false, scopes: ['forever'] }),
        send: vi.fn(),
        onTimeout,
      });
      vi.advanceTimersByTime(4999);
      expect(onTimeout).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onTimeout).toHaveBeenCalledTimes(1);

      // 已过期的 expiresAt 立即触发（钳到 0）
      const onExpired = vi.fn();
      registerOpenExternalPending({
        requestId: 'req-expired',
        childKey: 'c-1',
        workspaceId: null,
        sessionId: null,
        payload: directPayload('req-expired', { expiresAt: Date.now() - 10 }),
        send: vi.fn(),
        onTimeout: onExpired,
      });
      vi.advanceTimersByTime(1);
      expect(onExpired).toHaveBeenCalledTimes(1);

      // 删除清掉定时器
      const onDeleted = vi.fn();
      registerOpenExternalPending({
        requestId: 'req-deleted',
        childKey: 'c-1',
        workspaceId: null,
        sessionId: null,
        payload: directPayload('req-deleted'),
        send: vi.fn(),
        onTimeout: onDeleted,
      });
      deleteOpenExternalPending('req-deleted');
      vi.advanceTimersByTime(5000);
      expect(onDeleted).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('会话清理 hook 清掉该会话的 open_external pending 与 once 租约，不影响别的会话', () => {
    seedChat('ss-1', 'sess-1');
    seedChat('ss-2', 'sess-2');
    const w = addWindow();
    const send1 = vi.fn();
    const send2 = vi.fn();
    registerOpenExternalPending({
      requestId: 'req-1',
      childKey: 'c-1',
      workspaceId: CTX.workspaceId,
      sessionId: 'sess-1',
      payload: directPayload('req-1'),
      send: send1,
      onTimeout: vi.fn(),
    });
    registerOpenExternalPending({
      requestId: 'req-2',
      childKey: 'c-2',
      workspaceId: CTX.workspaceId,
      sessionId: 'sess-2',
      payload: directPayload('req-2', { sessionTitle: '另一个会话' }),
      send: send2,
      onTimeout: vi.fn(),
    });
    grantOnceOpenExternal('sess-1');
    grantOnceOpenExternal('sess-2');
    clearSessionGrants('sess-1');
    expect(getOpenExternalPending('req-1')).toBeUndefined();
    expect(getOpenExternalPending('req-2')).toBeDefined();
    expect(listPendingPermissions('sess-1')).toEqual([]);
    expect(send1).toHaveBeenCalledWith(
      expect.objectContaining({
        type: OPEN_EXTERNAL_RESULT_TYPE,
        requestId: 'req-1',
        outcome: expect.objectContaining({ ok: false, reason: 'session-gone' }),
      }),
    );
    expect(send2).not.toHaveBeenCalled();
    expect(settledPayloads(w)).toContainEqual({ requestId: 'req-1' });
    expect(consumeOnceOpenExternal('sess-1')).toBe(false);
    expect(consumeOnceOpenExternal('sess-2')).toBe(true);
  });

  it('工作空间清理 hook 清掉该空间的 open_external pending（含无会话申请）与租约，不影响别的空间', () => {
    seedChat('ss-1', 'sess-1');
    seedChat('ss-2', 'sess-2');
    const db = getDb();
    db.prepare('INSERT OR IGNORE INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('ws-other', '另一个空间', '/tmp/other', 'u-test');
    const w = addWindow();
    const send1 = vi.fn();
    const send2 = vi.fn();
    registerOpenExternalPending({
      requestId: 'req-ws-a',
      childKey: 'c-1',
      workspaceId: CTX.workspaceId,
      sessionId: null,
      payload: directPayload('req-ws-a', { sessionTitle: null, canSession: false, scopes: ['workspace', 'forever'] }),
      send: send1,
      onTimeout: vi.fn(),
    });
    registerOpenExternalPending({
      requestId: 'req-ws-b',
      childKey: 'c-2',
      workspaceId: 'ws-other',
      sessionId: 'sess-2',
      payload: directPayload('req-ws-b'),
      send: send2,
      onTimeout: vi.fn(),
    });
    grantOnceOpenExternal('sess-2');
    addPermissionGrant('workspace', CTX.workspaceId, { effect: 'allow', resource: { kind: 'open_external' } });
    clearWorkspaceGrants(CTX.workspaceId);
    expect(getOpenExternalPending('req-ws-a')).toBeUndefined();
    expect(getOpenExternalPending('req-ws-b')).toBeDefined();
    expect(send1).toHaveBeenCalledWith(
      expect.objectContaining({
        type: OPEN_EXTERNAL_RESULT_TYPE,
        requestId: 'req-ws-a',
        outcome: expect.objectContaining({ ok: false, reason: 'bad-request' }),
      }),
    );
    expect(send2).not.toHaveBeenCalled();
    expect(settledPayloads(w)).toContainEqual({ requestId: 'req-ws-a' });
    // 别的空间授权键与租约不受影响
    expect(consumeOnceOpenExternal('sess-2')).toBe(true);
    expect(kvCountLike('permission_grant_workspace_')).toBe(0);
  });
});
