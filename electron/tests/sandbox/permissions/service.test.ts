import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setElectronApisForTest } from '../../../src/main/electron-access';
import { closeDb, getDb, runMigrations } from '../../../src/main/storage/db';
import { getHumanRequest, listPendingBySession } from '../../../src/main/storage/tasks/human-requests-repo';
import { addPermissionGrant, appendUserRule, clearPermissionWorkspaceData, listSessionGrants, listWorkspaceGrants, readUserRulesDoc } from '../../../src/main/sandbox/permissions/store';
import { inspectEventBatch, listPendingWriteBlocked, markSessionReadonly, setPermissionPendingHooks } from '../../../src/main/sandbox/write-blocked-emit';
import { PERMISSION_REQUEST_TYPE, PERMISSION_RESULT_TYPE, PERMISSION_WAIT_MS } from '../../../src/main/sandbox/permissions/protocol';
import { setToolGateHumanSink, setToolGateRowSink, insertToolGateRow } from '../../../src/main/sandbox/permissions/gate-rows';
import { clearSessionGrants } from '../../../src/main/sandbox/write-grant';
import { isOpenExternalAllowed } from '../../../src/main/sandbox/open-state';
import type { OpenExternalCardPayload } from '../../../src/main/sandbox/open-external-protocol';
import { __resetPermissionServiceForTest, clearPendingPermissionOnDeny, clearPendingPermissionOnGrant, consumeOnceOpenExternal, getOpenExternalPending, grantOnceOpenExternal, handleChildPermissionRequest, hasPendingPermissionForStream, listPendingPermissions, registerOpenExternalPending, registerPermissionIpc, requestPermission, resolvePendingByChildExit, resolvePermissionToolGate } from '../../../src/main/sandbox/permissions/service';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-service-'));
const previousHome = process.env.HOME;
const previousEnv: NodeJS.ProcessEnv = { ...process.env };
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const windows: Array<{ isDestroyed(): boolean; webContents: { send: ReturnType<typeof vi.fn> } }> = [];
const resource = (target = path.join(root, 'outside', 'file')) => ({ kind: 'file_write' as const, targets: [{ display: target, canonical: target, match: 'exact' as const }] as [{ display: string; canonical: string; match: 'exact' }] });
const input = (id = 'req-1', target?: string) => ({ requestId: id, streamSessionId: 'stream-1', workspaceId: 'ws-1', childKey: 'child-1', toolName: 'write_file', command: 'write', resource: resource(target) });
function seed(): void {
  const db = getDb();
  db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('ws-1', '工作空间一', path.join(root, 'workspace'), 'owner');
  db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('session-1', 'ws-1', '会话一', 'chat', Date.now(), Date.now());
  db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('message-1', 'session-1', 'agent-test', 'message', '', 'stream-1', 'ws-1', Date.now(), Date.now());
}
function addWindow(): void { windows.push({ isDestroyed: () => false, webContents: { send: vi.fn() } }); }
function rowId(): string { const row = listPendingBySession('session-1')[0]; if (!row) throw new Error('缺少请求行'); return row.id; }
beforeAll(() => {
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
  process.env.GIT_CONFIG_SYSTEM = path.join(root, 'system-config');
  process.env.GIT_TEMPLATE_DIR = path.join(root, 'template');
  fs.mkdirSync(process.env.GIT_TEMPLATE_DIR, { recursive: true });
  fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
  execFileSync('git', ['-C', path.join(root, 'workspace'), 'init'], { stdio: 'pipe' });
  __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => windows }, ipcMain: { handle: (channel, fn) => { handlers.set(channel, fn as unknown as (...args: unknown[]) => unknown); } } });
});
afterAll(() => {
  __setElectronApisForTest(null);
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
  }
  for (const [key, value] of Object.entries(previousEnv)) {
    if ((key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') && value !== undefined) {
      process.env[key] = value;
    }
  }
  if (previousHome === undefined && process.env.HOME === undefined) delete process.env.HOME;
  fs.rmSync(root, { recursive: true, force: true });
});
beforeEach(() => { process.env.AP_USER_DATA_DIR = path.join(root, 'user'); fs.mkdirSync(process.env.AP_USER_DATA_DIR, { recursive: true }); runMigrations(); seed(); windows.length = 0; handlers.clear(); });
afterEach(() => { __resetPermissionServiceForTest(); setToolGateHumanSink(null); setToolGateRowSink(null); setPermissionPendingHooks(null); markSessionReadonly('session-1', false); vi.useRealTimers(); closeDb(); fs.rmSync(path.join(root, 'user'), { recursive: true, force: true }); delete process.env.AP_USER_DATA_DIR; });

describe('权限服务', () => {
  it('登记请求、兼容载荷并以一次性授权结算', async () => {
    addWindow();
    const promise = requestPermission(input());
    const [pending] = listPendingPermissions('session-1');
    expect(pending).toMatchObject({ kind: 'tool_gate', requestId: 'req-1', sessionId: 'session-1', workspaceId: 'ws-1' });
    expect(pending?.scopes).toEqual(expect.arrayContaining(['once', 'session', 'workspace', 'forever']));
    expect(hasPendingPermissionForStream('stream-1')).toBe(true);
    const row = getHumanRequest(rowId());
    expect(JSON.parse(row!.payloadJson!)).toMatchObject({ toolGate: { toolName: 'write_file', command: 'write', dirs: [resource().targets[0].display] }, permission: { version: 1, requestId: 'req-1', resource: resource(), scopes: pending?.scopes, expiresAt: expect.any(Number) } });
    expect(resolvePermissionToolGate(row!.id, { decision: 'approve', scope: 'once' })).toBe(true);
    await expect(promise).resolves.toEqual({ kind: 'allow', scope: 'once', allows: [{ path: resource().targets[0].canonical, match: 'exact' }] });
    expect(listSessionGrants('session-1')).toEqual([]);
    expect(listPendingPermissions()).toEqual([]);
  });
  it.each(['session', 'workspace', 'forever'] as const)('%s 授权落地并使下一次同资源放行', async (scope) => {
    addWindow();
    const promise = requestPermission(input());
    expect(resolvePermissionToolGate(rowId(), { decision: 'approve', scope })).toBe(true);
    await expect(promise).resolves.toMatchObject({ kind: 'allow', scope });
    if (scope === 'session') expect(listSessionGrants('session-1')).toHaveLength(1);
    if (scope === 'workspace') expect(listWorkspaceGrants('ws-1')).toHaveLength(1);
    if (scope === 'forever') expect(readUserRulesDoc().rules).toEqual([expect.objectContaining({ type: 'file', op: 'write', path: resource().targets[0].canonical, match: 'exact', effect: 'allow' })]);
    await expect(requestPermission(input('req-2'))).resolves.toMatchObject({ kind: 'allow' });
    expect(listPendingPermissions()).toHaveLength(0);
  });
  it('硬边界优先拒绝；明确拒绝、只读、没有窗口均不落行', async () => {
    addWindow();
    await expect(requestPermission(input('hard', path.join(root, '.ssh', 'id_rsa')))).resolves.toMatchObject({ kind: 'deny', reason: 'hard' });
    appendUserRule({ type: 'file', op: 'write', path: resource().targets[0].canonical, effect: 'deny' });
    await expect(requestPermission(input())).resolves.toMatchObject({ kind: 'deny', reason: 'denied' });
    markSessionReadonly('session-1', true);
    await expect(requestPermission(input('ro'))).resolves.toMatchObject({ kind: 'deny', reason: 'readonly' });
    markSessionReadonly('session-1', false);
    windows.length = 0;
    await expect(requestPermission(input('no-window', path.join(root, 'other')))).resolves.toMatchObject({ kind: 'deny', reason: 'no-window' });
    expect(listPendingBySession('session-1')).toEqual([]);
  });
  it('同资源单飞，同意后两个子进程请求分别以自己的编号收到应答', async () => {
    addWindow();
    const send = vi.fn();
    const ctx = { childKey: 'child-1', workspaceId: 'ws-1', agentName: '成员' };
    const a = handleChildPermissionRequest({ ...input('one'), type: PERMISSION_REQUEST_TYPE, workspaceId: '伪造' }, ctx, send);
    const b = handleChildPermissionRequest({ ...input('two'), type: PERMISSION_REQUEST_TYPE }, ctx, send);
    expect(listPendingBySession('session-1')).toHaveLength(1);
    expect(resolvePermissionToolGate(rowId(), { decision: 'approve' })).toBe(true);
    await expect(a).resolves.toBe(true); await expect(b).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: PERMISSION_RESULT_TYPE, requestId: 'one', decision: expect.objectContaining({ scope: 'session' }) }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: PERMISSION_RESULT_TYPE, requestId: 'two', decision: expect.objectContaining({ scope: 'session' }) }));
  });
  it('超时与进程退出使请求过期，兼容旧授权和拒绝清理', async () => {
    vi.useFakeTimers(); addWindow();
    let p = requestPermission(input()); let id = rowId();
    await vi.advanceTimersByTimeAsync(PERMISSION_WAIT_MS);
    await expect(p).resolves.toMatchObject({ kind: 'deny', reason: 'timeout' });
    expect(getHumanRequest(id)?.status).toBe('expired');
    p = requestPermission(input('exit')); id = rowId(); resolvePendingByChildExit('child-1');
    await expect(p).resolves.toMatchObject({ kind: 'deny', reason: 'runtime-exit' }); expect(getHumanRequest(id)?.status).toBe('expired');
    p = requestPermission(input('grant')); clearPendingPermissionOnGrant('session', 'session-1', [resource().targets[0].display]);
    await expect(p).resolves.toMatchObject({ kind: 'allow', scope: 'session' });
    p = requestPermission(input('deny', path.join(root, 'different'))); clearPendingPermissionOnDeny('session-1', []);
    await expect(p).resolves.toMatchObject({ kind: 'deny', reason: 'denied' });
  });
  it('授权列表和撤销 IPC 校验参数并列出名称与规则', async () => {
    addWindow(); const p = requestPermission(input()); resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'session' }); await p;
    const workspaceTarget = path.join(root, 'outside-workspace');
    const wsPromise = requestPermission(input('req-ws', workspaceTarget));
    resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'workspace' });
    await expect(wsPromise).resolves.toMatchObject({ kind: 'allow', scope: 'workspace' });
    appendUserRule({ type: 'file', op: 'write', path: path.join(root, 'rule'), effect: 'allow' });
    registerPermissionIpc();
    const call = (name: string, arg?: unknown): unknown => { const fn = handlers.get(name); if (!fn) throw new Error(`缺少 ${name}`); return fn(undefined, arg); };
    const listing = call('permissions:listGrants') as { sessions: Array<{ title: string; grants: Array<{ id: string }> }>; workspaces: Array<{ workspaceId: string; name: string; grants: Array<{ id: string }> }>; rules: Array<{ id: string }> };
    expect(listing.sessions[0]?.title).toBe('会话一');
    expect(listing.workspaces[0]).toMatchObject({ workspaceId: 'ws-1', name: '工作空间一' });
    expect(listing.workspaces[0]!.grants).toHaveLength(1);
    expect(() => call('permissions:revokeGrant', null)).toThrow();
    expect(() => call('permissions:revokeGrant', { scope: 'global', key: 'session-1', grantId: 'x' })).toThrow('scope');
    call('permissions:revokeGrant', { scope: 'session', key: 'session-1', grantId: listing.sessions[0]!.grants[0]!.id });
    expect(listSessionGrants('session-1')).toEqual([]);
    call('permissions:revokeGrant', { scope: 'workspace', key: 'ws-1', grantId: listing.workspaces[0]!.grants[0]!.id });
    expect(listWorkspaceGrants('ws-1')).toEqual([]);
    // D3：撤销最后一条授权后，IPC 列表不再返回空的会话 / 工作空间组（规则仍返回）
    const afterRevokeListing = call('permissions:listGrants') as {
      sessions: Array<{ sessionId: string; grants: unknown[] }>;
      workspaces: Array<{ workspaceId: string; grants: unknown[] }>;
      rules: unknown[];
    };
    expect(afterRevokeListing.sessions.some((item) => item.sessionId === 'session-1')).toBe(false);
    expect(afterRevokeListing.workspaces.some((item) => item.workspaceId === 'ws-1')).toBe(false);
    expect(afterRevokeListing.rules).toHaveLength(1);
    // 撤销后下一次同资源不再直接 allow（回到审批 pending）
    const afterRevoke = requestPermission(input('req-after-revoke', workspaceTarget));
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(afterRevoke).resolves.toMatchObject({ kind: 'deny' });
    call('permissions:revokeRule', { ruleId: listing.rules[0]!.id });
    expect(readUserRulesDoc().rules).toEqual([]);
    expect(() => call('permissions:revokeRule', null)).toThrow('权限规则参数无效');
    expect(() => call('permissions:revokeRule', { ruleId: '不存在' })).toThrow('权限规则不存在');
  });
  it('旧写授权只覆盖部分目标时不得批准整个多目标申请', async () => {
    addWindow();
    const first = path.join(root, 'outside', 'first');
    const second = path.join(root, 'outside', 'second');
    const p = requestPermission({ ...input(), resource: { kind: 'file_write', targets: [first, second].map((target) => ({ display: target, canonical: target, match: 'exact' as const })) } });
    clearPendingPermissionOnGrant('session', 'session-1', [first]);
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    expect(listSessionGrants('session-1')).toEqual([]);
    clearPendingPermissionOnDeny('session-1', []);
    await expect(p).resolves.toMatchObject({ kind: 'deny' });
  });
  it('多目标永久授权写入失败时不留下部分规则', async () => {
    addWindow();
    for (let i = 0; i < 499; i++) appendUserRule({ type: 'file', op: 'write', path: path.join(root, `rule-${i}`), effect: 'allow' });
    const targets = ['first', 'second'].map((name) => { const p = path.join(root, 'outside', name); return { display: p, canonical: p, match: 'exact' as const }; });
    const promise = requestPermission({ ...input(), resource: { kind: 'file_write', targets } });
    resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'forever' });
    await expect(promise).resolves.toMatchObject({ kind: 'deny', reason: 'error' });
    expect(readUserRulesDoc().rules).toHaveLength(499);
  });
  it('兼容查询只包含写权限申请', async () => {
    addWindow(); registerPermissionIpc();
    const readPromise = requestPermission({ ...input('read-compat'), resource: { kind: 'file_read', targets: resource().targets } });
    expect(listPendingWriteBlocked('session-1')).toEqual([]);
    const compatTarget = path.join(root, 'outside', 'compat');
    const writePromise = requestPermission(input('write-compat', compatTarget));
    expect(listPendingWriteBlocked('session-1')).toEqual([
      expect.objectContaining({ dirs: [compatTarget], command: 'write', sourceAgentName: null, sessionTitle: '会话一' }),
    ]);
    clearPendingPermissionOnDeny('session-1', []);
    await Promise.all([readPromise, writePromise]);
    expect(listPendingPermissions()).toEqual([]);
  });
  it('多目标任一命中硬边界拒绝整笔；任一 ask 进入卡片并列出全部目标与旧载荷', async () => {
    addWindow();
    const normal = path.join(root, 'outside', 'first');
    const hard = path.join(root, '.ssh', 'id_rsa');
    await expect(requestPermission({
      ...input('multi-hard'),
      resource: { kind: 'file_write', targets: [normal, hard].map((target) => ({ display: target, canonical: target, match: 'exact' as const })) },
    })).resolves.toMatchObject({ kind: 'deny', reason: 'hard' });
    expect(listPendingBySession('session-1')).toEqual([]);
    const protectedPath = path.join(root, '.zshrc');
    const pending = requestPermission({
      ...input('multi-ask'),
      resource: { kind: 'file_write', targets: [normal, protectedPath].map((target) => ({ display: target, canonical: target, match: 'exact' as const })) },
    });
    const view = listPendingPermissions('session-1')[0]!;
    expect(view.resource.targets.map((target) => target.display)).toEqual([normal, protectedPath]);
    const id = rowId();
    expect(JSON.parse(getHumanRequest(id)!.payloadJson!).toolGate.dirs).toEqual([normal, protectedPath]);
    resolvePermissionToolGate(id, { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });
    expect(listPendingPermissions('session-1')).toEqual([]);
  });
  it('已有显式 allow 用户规则直接放行且不落行', async () => {
    addWindow();
    const target = path.join(root, 'outside', 'rule-allow');
    appendUserRule({ type: 'file', op: 'write', path: target, effect: 'allow' });
    await expect(requestPermission(input('rule-allow', target))).resolves.toEqual({
      kind: 'allow',
      scope: 'once',
      allows: [{ path: target, match: 'exact' }],
    });
    expect(listPendingBySession('session-1')).toEqual([]);
  });
  it('legacy 正文 scope:session 默认落会话级授权；非 approve/deny 答返回 false 交给旧分派', async () => {
    addWindow();
    const p = requestPermission(input('legacy-text'));
    expect(resolvePermissionToolGate(rowId(), { decision: 'approve', text: 'scope:session' })).toBe(true);
    await expect(p).resolves.toMatchObject({ kind: 'allow', scope: 'session' });
    expect(listSessionGrants('session-1')).toHaveLength(1);
    const pending = requestPermission(input('invalid-decision', path.join(root, 'outside', 'second')));
    expect(resolvePermissionToolGate(rowId(), { decision: 'maybe' })).toBe(false);
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });
  });
  it('旧 tool_gate 行（无 permission 载荷）返回 false 交给 legacy 处理器', () => {
    const row = insertToolGateRow({
      sessionId: 'session-1', toolName: 'bash', command: 'old', dirs: ['/old'], deadlineAt: Date.now() + 60_000,
    });
    expect(resolvePermissionToolGate(row.id, { decision: 'approve' })).toBe(false);
    expect(listSessionGrants('session-1')).toEqual([]);
  });
  it('通知外发失败不使已经落库的申请变成孤儿', async () => {
    addWindow();
    setToolGateRowSink(() => { throw new Error('推送失败'); });
    const promise = requestPermission(input());
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    expect(resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'once' })).toBe(true);
    await expect(promise).resolves.toMatchObject({ kind: 'allow' });
  });
  it('超时发送过期通知而不是插入通知', async () => {
    vi.useFakeTimers(); addWindow();
    const sink = vi.fn(); setToolGateHumanSink(sink);
    const promise = requestPermission(input());
    await vi.advanceTimersByTimeAsync(PERMISSION_WAIT_MS);
    await promise;
    expect(sink.mock.calls.map((call) => call[1])).toEqual(['inserted', 'expired']);
  });
  it('子进程不能借用其他工作空间的流取得会话授权', async () => {
    addWindow();
    const send = vi.fn();
    const promise = handleChildPermissionRequest({ ...input(), type: PERMISSION_REQUEST_TYPE }, { childKey: 'other', workspaceId: 'other-workspace', agentName: null }, send);
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ decision: expect.objectContaining({ kind: 'deny' }) }));
    expect(listPendingPermissions()).toEqual([]);
    await promise;
  });
  it('共享申请的一方退出时只拒绝该方，另一方仍可审批', async () => {
    addWindow();
    const first = requestPermission(input('one'));
    const second = requestPermission({ ...input('two'), childKey: 'child-2' });
    resolvePendingByChildExit('child-1');
    await expect(first).resolves.toMatchObject({ kind: 'deny', reason: 'runtime-exit' });
    expect(listPendingPermissions()).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'once' });
    await expect(second).resolves.toMatchObject({ kind: 'allow' });
  });
  it('新权限请求失去等待方后不能退回旧写授权处理', async () => {
    addWindow();
    const promise = requestPermission(input());
    const id = rowId();
    resolvePendingByChildExit('child-1');
    await promise;
    expect(resolvePermissionToolGate(id, { decision: 'approve', scope: 'session' })).toBe(true);
    expect(listSessionGrants('session-1')).toEqual([]);
  });
  it('会话授权清理撤销新存储并拒绝在途请求', async () => {
    addWindow(); registerPermissionIpc();
    const granted = requestPermission(input());
    resolvePermissionToolGate(rowId(), { decision: 'approve', scope: 'session' });
    await granted;
    const promise = requestPermission(input('pending', path.join(root, 'other')));
    clearSessionGrants('session-1');
    await expect(promise).resolves.toMatchObject({ kind: 'deny' });
    expect(listSessionGrants('session-1')).toEqual([]);
    expect(listPendingPermissions('session-1')).toEqual([]);
  });
  it('在途权限申请使旧迟到兜底链跳过（hasPendingPermissionForStream 装配）', async () => {
    addWindow();
    registerPermissionIpc();
    const promise = requestPermission(input());
    expect(hasPendingPermissionForStream('stream-1')).toBe(true);
    const start = { id: 'ev-start', messageId: 'message-1', seq: 1, eventType: 'tool_call_start', payload: { callId: 'call-1', toolName: 'bash', args: { command: 'true >> ~/.zshrc' } }, createdAt: Date.now() };
    const result = {
      id: 'ev-result', messageId: 'message-1', seq: 2, eventType: 'tool_call_result',
      payload: {
        callId: 'call-1', toolName: 'bash', success: false,
        result: 'exit_code: 1\n\nsandbox: seatbelt/net-on\n\nstderr:\n/bin/bash: /tmp/none/.zshrc: Operation not permitted',
      },
      createdAt: Date.now(),
    };
    expect(inspectEventBatch([start, result] as unknown as Parameters<typeof inspectEventBatch>[0])).toBeNull();
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(promise).resolves.toMatchObject({ kind: 'deny' });
  });
  it('所有窗口推送失败时拒绝并过期请求行', async () => {
    windows.push({ isDestroyed: () => false, webContents: { send: vi.fn(() => { throw new Error('窗口已关闭'); }) } });
    const promise = requestPermission(input());
    await expect(promise).resolves.toMatchObject({ kind: 'deny', reason: 'no-window' });
    expect(listPendingPermissions()).toEqual([]);
    expect(listPendingBySession('session-1')).toEqual([]);
  });

  it('受保护配置独立于更宽授权（Important 2）：宽 session / workspace grant 与 allow 规则不自动放行；精确规则放行；显式 deny 胜出', async () => {
    addWindow();
    const protectedTarget = path.join(root, '.zshrc');
    addPermissionGrant('session', 'session-1', { effect: 'allow', resource: { kind: 'file_write', path: root }, match: 'subtree' });
    let pending = requestPermission(input('protected-broad-session', protectedTarget));
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });

    addPermissionGrant('workspace', 'ws-1', { effect: 'allow', resource: { kind: 'file_write', path: root }, match: 'subtree' });
    pending = requestPermission(input('protected-broad-workspace', protectedTarget));
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });

    appendUserRule({ type: 'file', op: 'write', path: root, match: 'subtree', effect: 'allow' });
    pending = requestPermission(input('protected-broad-rule', protectedTarget));
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });

    // 精确锚定在条目自身的 allow 规则才自动放行（不弹卡、不落行）
    appendUserRule({ type: 'file', op: 'write', path: protectedTarget, effect: 'allow' });
    await expect(requestPermission(input('protected-precise-rule', protectedTarget))).resolves.toMatchObject({ kind: 'allow' });
    expect(listPendingPermissions('session-1')).toEqual([]);

    // 显式 deny 压过精确 allow
    appendUserRule({ type: 'file', op: 'write', path: protectedTarget, effect: 'deny' });
    await expect(requestPermission(input('protected-deny-wins', protectedTarget))).resolves.toMatchObject({ kind: 'deny', reason: 'denied' });
  });

  it('授权列表与撤销涵盖 open_external 会话 / 工作空间授权，撤销后有效态关闭', () => {
    addWindow();
    addPermissionGrant('session', 'session-1', { effect: 'allow', resource: { kind: 'open_external' }, display: '打开外部应用' });
    addPermissionGrant('workspace', 'ws-1', { effect: 'allow', resource: { kind: 'open_external' }, display: '打开外部应用' });
    expect(isOpenExternalAllowed('session-1', 'ws-1')).toBe(true);
    registerPermissionIpc();
    const call = (name: string, arg?: unknown): unknown => { const fn = handlers.get(name); if (!fn) throw new Error(`缺少 ${name}`); return fn(undefined, arg); };
    const listing = call('permissions:listGrants') as {
      sessions: Array<{ sessionId: string; grants: Array<{ id: string; kind: string; display: string }> }>;
      workspaces: Array<{ workspaceId: string; grants: Array<{ id: string; kind: string; display: string }> }>;
      rules: Array<{ id: string }>;
    };
    const sessionGrant = listing.sessions.find((item) => item.sessionId === 'session-1')?.grants.find((grant) => grant.kind === 'open_external');
    expect(sessionGrant).toMatchObject({ kind: 'open_external', display: '打开外部应用' });
    const workspaceGrant = listing.workspaces.find((item) => item.workspaceId === 'ws-1')?.grants.find((grant) => grant.kind === 'open_external');
    expect(workspaceGrant).toMatchObject({ kind: 'open_external', display: '打开外部应用' });
    if (!sessionGrant || !workspaceGrant) throw new Error('缺少 open_external 授权');
    call('permissions:revokeGrant', { scope: 'session', key: 'session-1', grantId: sessionGrant.id });
    expect(isOpenExternalAllowed('session-1', 'ws-1')).toBe(true);
    call('permissions:revokeGrant', { scope: 'workspace', key: 'ws-1', grantId: workspaceGrant.id });
    expect(isOpenExternalAllowed('session-1', 'ws-1')).toBe(false);
  });

  it('open_external pending 并入统一列表，会话清理清掉 pending 与 once 租约', () => {
    addWindow();
    const send = vi.fn();
    const payload: OpenExternalCardPayload = {
      requestId: 'open-1',
      agentName: '成员',
      sessionTitle: '会话一',
      target: '打开 Safari',
      canSession: true,
      canWorkspace: true,
      scopes: ['once', 'session', 'workspace', 'forever'],
      expiresAt: Date.now() + 600_000,
    };
    registerOpenExternalPending({
      requestId: 'open-1',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      payload,
      send,
      onTimeout: vi.fn(),
    });
    expect(getOpenExternalPending('open-1')?.requestId).toBe('open-1');
    const view = listPendingPermissions('session-1').find((item) => item.kind === 'open_external');
    expect(view).toMatchObject({
      kind: 'open_external',
      requestId: 'open-1',
      toolName: 'request_open_external',
      resource: { kind: 'open_external', targets: [] },
      scopes: ['once', 'session', 'workspace', 'forever'],
    });
    expect(listPendingPermissions('other-session')).toEqual([]);
    grantOnceOpenExternal('session-1');
    grantOnceOpenExternal('session-2');
    clearSessionGrants('session-1');
    expect(getOpenExternalPending('open-1')).toBeUndefined();
    expect(listPendingPermissions('session-1')).toEqual([]);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'open-1',
        outcome: expect.objectContaining({ ok: false, reason: 'session-gone' }),
      }),
    );
    expect(consumeOnceOpenExternal('session-1')).toBe(false);
    expect(consumeOnceOpenExternal('session-2')).toBe(true);
  });

  it('__resetPermissionServiceForTest 清掉 open_external pending 与 once 租约', () => {
    registerOpenExternalPending({
      requestId: 'open-reset',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      payload: {
        requestId: 'open-reset',
        agentName: '成员',
        sessionTitle: '会话一',
        target: '打开 Safari',
        canSession: true,
        canWorkspace: true,
        scopes: ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 600_000,
      },
      send: vi.fn(),
      onTimeout: vi.fn(),
    });
    grantOnceOpenExternal('session-1');
    __resetPermissionServiceForTest();
    expect(getOpenExternalPending('open-reset')).toBeUndefined();
    expect(consumeOnceOpenExternal('session-1')).toBe(false);
    expect(listPendingPermissions()).toEqual([]);
  });

  it('open_external pending 不污染 tool_gate 的展示 / 拒绝清理 / 流等待判定', async () => {
    addWindow();
    const sendOpen = vi.fn();
    registerOpenExternalPending({
      requestId: 'open-only',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      payload: {
        requestId: 'open-only',
        agentName: '成员',
        sessionTitle: '会话一',
        target: '打开 Safari',
        canSession: true,
        canWorkspace: true,
        scopes: ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 600_000,
      },
      send: sendOpen,
      onTimeout: vi.fn(),
    });
    // 只有 open_external pending 时流等待判定不把流视为 tool_gate 在途
    expect(hasPendingPermissionForStream('stream-1')).toBe(false);
    const gatePromise = requestPermission(input('req-gate-mixed'));
    expect(listPendingPermissions('session-1').map((item) => item.kind).sort()).toEqual([
      'open_external',
      'tool_gate',
    ]);
    expect(hasPendingPermissionForStream('stream-1')).toBe(true);
    // 旧写授权拒绝 / 授权清理只动 tool_gate，不动 open_external pending
    clearPendingPermissionOnDeny('session-1', []);
    await expect(gatePromise).resolves.toMatchObject({ kind: 'deny' });
    expect(getOpenExternalPending('open-only')?.requestId).toBe('open-only');
    expect(sendOpen).not.toHaveBeenCalled();
    expect(listPendingPermissions('session-1').map((item) => item.kind)).toEqual(['open_external']);
  });

  it('requestId 跨 kind 冲突：tool_gate 申请不覆盖 open_external pending，open_external 登记不覆盖 tool_gate', async () => {
    addWindow();
    const sendOpen = vi.fn();
    registerOpenExternalPending({
      requestId: 'req-collide',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      payload: {
        requestId: 'req-collide',
        agentName: '成员',
        sessionTitle: '会话一',
        target: '打开 Safari',
        canSession: true,
        canWorkspace: true,
        scopes: ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 600_000,
      },
      send: sendOpen,
      onTimeout: vi.fn(),
    });
    // tool_gate 用相同 requestId：拒绝且不覆盖 open_external 记录
    await expect(requestPermission(input('req-collide'))).resolves.toMatchObject({
      kind: 'deny',
      reason: 'invalid',
    });
    expect(getOpenExternalPending('req-collide')?.sessionId).toBe('session-1');
    expect(sendOpen).not.toHaveBeenCalled();

    // 反向：已有 tool_gate pending 时登记同 requestId 的 open_external 被忽略
    const gatePromise = requestPermission(input('req-gate-only'));
    registerOpenExternalPending({
      requestId: 'req-gate-only',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: 'session-1',
      payload: {
        requestId: 'req-gate-only',
        agentName: '成员',
        sessionTitle: '会话一',
        target: '打开 Safari',
        canSession: true,
        canWorkspace: true,
        scopes: ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 600_000,
      },
      send: vi.fn(),
      onTimeout: vi.fn(),
    });
    expect(getOpenExternalPending('req-gate-only')).toBeUndefined();
    expect(listPendingPermissions('session-1').find((item) => item.requestId === 'req-gate-only')?.kind).toBe('tool_gate');
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(gatePromise).resolves.toMatchObject({ kind: 'deny' });
  });

  it('工作空间清理 hook 结算该空间的 open_external pending（无会话）与已删会话的 tool_gate，并清租约', async () => {
    addWindow();
    const sendOpen = vi.fn();
    registerOpenExternalPending({
      requestId: 'open-ws-1',
      childKey: 'child-open',
      workspaceId: 'ws-1',
      sessionId: null,
      payload: {
        requestId: 'open-ws-1',
        agentName: '成员',
        sessionTitle: null,
        target: '打开 Safari',
        canSession: false,
        canWorkspace: true,
        scopes: ['workspace', 'forever'],
        expiresAt: Date.now() + 600_000,
      },
      send: sendOpen,
      onTimeout: vi.fn(),
    });
    grantOnceOpenExternal('session-1');
    // 先挂一个 tool_gate（会话仍在 → 不应被工作空间清理结算），随后删会话行模拟拆除级联
    const gatePromise = requestPermission(input('req-ws-gate'));
    expect(listPendingPermissions().map((item) => item.kind).sort()).toEqual([
      'open_external',
      'tool_gate',
    ]);
    getDb().prepare('DELETE FROM sessions WHERE id = ?').run('session-1');
    clearPermissionWorkspaceData('ws-1');
    await expect(gatePromise).resolves.toMatchObject({ kind: 'deny', reason: 'runtime-exit' });
    expect(getOpenExternalPending('open-ws-1')).toBeUndefined();
    expect(sendOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'open-ws-1',
        outcome: expect.objectContaining({ ok: false, reason: 'bad-request' }),
      }),
    );
    expect(listPendingPermissions()).toEqual([]);
    expect(consumeOnceOpenExternal('session-1')).toBe(false);
  });

  it('git 仓库受保护 hooks 不被宽 workspace grant 自动放行（Important 2），精确规则 / 条目 grant 才放行', async () => {
    addWindow();
    const workspaceDir = path.join(root, 'workspace');
    const hookTarget = path.join(workspaceDir, '.git', 'hooks', 'pre-commit');
    addPermissionGrant('workspace', 'ws-1', { effect: 'allow', resource: { kind: 'file_write', path: workspaceDir }, match: 'subtree' });
    const pending = requestPermission(input('hook-broad-workspace', hookTarget));
    expect(listPendingPermissions('session-1')).toHaveLength(1);
    resolvePermissionToolGate(rowId(), { decision: 'deny' });
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });

    // 精确锚定在条目自身的 session grant 放行
    addPermissionGrant('session', 'session-1', {
      effect: 'allow',
      resource: { kind: 'file_write', path: path.join(workspaceDir, '.git', 'hooks') },
      match: 'subtree',
    });
    await expect(requestPermission(input('hook-precise-grant', path.join(workspaceDir, '.git', 'hooks', 'pre-push')))).resolves.toMatchObject({ kind: 'allow' });
    expect(listPendingPermissions('session-1')).toEqual([]);

    // 永久批准写出的是条目自身 subtree 规则 → 下一次同目标直接 allow
    appendUserRule({ type: 'file', op: 'write', path: path.join(workspaceDir, '.git', 'hooks'), match: 'subtree', effect: 'allow' });
    await expect(requestPermission(input('hook-precise-rule', hookTarget))).resolves.toMatchObject({ kind: 'allow' });
    expect(listPendingPermissions('session-1')).toEqual([]);
  });

  it('打开外部应用策略 IPC：始终允许去重写用户规则，需要时询问只清 open_external allow 规则并校验载荷', () => {
    registerPermissionIpc();
    const call = (name: string, arg?: unknown): unknown => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`缺少 ${name}`);
      return fn(undefined, arg);
    };
    appendUserRule({ type: 'file', op: 'write', path: path.join(root, 'keep-me'), effect: 'allow' });

    expect(() => call('permissions:setOpenExternalPolicy', null)).toThrow('权限策略参数无效');
    expect(() => call('permissions:setOpenExternalPolicy', { policy: 'sometimes' })).toThrow('request 或 always');
    expect(() => call('permissions:setOpenExternalPolicy', {})).toThrow('request 或 always');

    call('permissions:setOpenExternalPolicy', { policy: 'always' });
    call('permissions:setOpenExternalPolicy', { policy: 'always' });
    expect(
      readUserRulesDoc().rules.filter((rule) => rule.type === 'open_external' && rule.effect === 'allow'),
    ).toHaveLength(1);
    expect(isOpenExternalAllowed('session-1', 'ws-1')).toBe(true);

    call('permissions:setOpenExternalPolicy', { policy: 'request' });
    expect(
      readUserRulesDoc().rules.filter((rule) => rule.type === 'open_external' && rule.effect === 'allow'),
    ).toEqual([]);
    expect(isOpenExternalAllowed('session-1', 'ws-1')).toBe(false);
    // 其它类型的用户规则不受影响
    expect(readUserRulesDoc().rules).toEqual([
      expect.objectContaining({ type: 'file', path: path.join(root, 'keep-me') }),
    ]);
    // 再查一次幂等，不抛
    call('permissions:setOpenExternalPolicy', { policy: 'request' });
  });
});
