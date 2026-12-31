// electron/tests/hub/worker-intervene-bridge.test.ts
//
// 任务生命周期 v2 P2 S2 回归锁（spec 2026-11-13 §8.6 worker 侧桥）：
// worker 节点上 delegation-bound 本地任务（delegation_id 非空 + 本机执行方）的
// lifecycle 事件（request_human / tool_gate 落行 / submitRun 提交）经
// remote-intervene sink 桥到 hub：
//   - request_created → task.intervene（载荷逐字段：interventionId/runNo/kind/
//     title/prompt/payload/options/deadlineAt；RPC 失败降级本地等待不抛）
//   - run_submitted → task.report {status:'submitted', runNo, reason=deliverable JSON}
//     （版本门 minor≥11；失败/旧 hub 降级 P1 旧行为：本地验收兜底收口 completed）
//   - 幂等：同 (taskId, runNo) 的重复 run_submitted 零重复 report（重放防护）
//
// mock 边界（momo-test-rules #5）：hub client（ws RPC/sendRes）mock；DB 真实
// （lifecycle-event-forwarding.test.ts 同款 AP_USER_DATA_DIR 临时库）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, getTask, type TaskRow } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import {
  insertHumanRequest,
  getHumanRequest,
} from '../../src/main/storage/tasks/human-requests-repo';import {
  setRemoteInterveneSink,
  requestHuman,
  startRun,
  submitRun,
  acceptTask,
} from '../../src/main/task/lifecycle-runs';
import { TASK_RPC } from '../../src/main/hub/protocol';
import { TASK_WIRE } from '../../src/main/hub/delegation-wire';
import { SESSION_RPC, SESSION_INTERVENTIONS_REQUIRED_MINOR } from '../../src/main/hub/session-wire';
import { RpcRemoteError, type HubClient } from '../../src/main/hub/client';
import {
  __resetSessionInterveneResenderForTest,
  createRemoteInterveneHandler,
  handleInterventionAnswered,
  resendPendingSessionIntervenes,
  type RemoteInterveneBridgePorts,
  type RemoteInterveneEventInput,
} from '../../src/main/hub/remote-intervene-bridge';

// 自身协议版本替身（reconnect-reconcile.test.ts 同款——小修 A）：预检读协议包的
// PROTOCOL_VERSION，真 pin 0.7.8 = 1.15.0 过不了 minor 16——缺省 1.16.0（既有用例
// 全部按「自身支持」跑），负向用例现改成 1.15.0 验跳过。
const m = vi.hoisted(() => ({
  selfProtoVer: '1.16.0',
}));

vi.mock('../../src/main/hub/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/hub/protocol')>();
  return {
    ...actual,
    get PROTOCOL_VERSION(): string {
      return m.selfProtoVer;
    },
  };
});

const SELF_NODE = 'node-self';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-worker-intervene-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let execSessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  execSessionId = insertSession({ workspaceId: 'ws1', title: '执行', kind: 'chat' }).id;
});

afterEach(() => {
  setRemoteInterveneSink(null);
  __resetSessionInterveneResenderForTest(); // 重发装配槽复位：防跨用例用到上一个用例的桥
  m.selfProtoVer = '1.16.0'; // 自身版本替身复位：负向用例改掉的值不漏到后面的用例
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  vi.restoreAllMocks();
});

/** fake hub client（mock 边界唯一面）：request / sendRes / state / hubProtoVer */
function mkFakeClient(opts?: {
  protoVer?: string;
  online?: boolean;
  requestImpl?: (method: string, payload: unknown) => Promise<unknown>;
  sendResOk?: boolean;
}): HubClient {
  return {
    start: () => undefined,
    stop: () => undefined,
    state: () => (opts?.online === false ? ('disconnected' as const) : ('online' as const)),
    hubProtoVer: () => opts?.protoVer ?? '1.11.0',
    request: vi.fn(
      opts?.requestImpl ??
        (async () => ({ interventionId: 'x' })),
    ) as unknown as HubClient['request'],
    sendRes: vi.fn(
      ((_id: string, _method: string, _payload: unknown) => opts?.sendResOk ?? true) as HubClient['sendRes'],
    ),
  } as HubClient;
}

/** handler 工厂：DB 面全真（getTask/getActiveRun/acceptTask 直连真实库），
 *  仅 hub client 与节点身份注入。acceptTask 包记录供降级路径断言。
 *  会话键端口（remoteOwnerOf / lfGroupOfOwner）按 opts 可选注入——不注入时
 *  桥按「未装配」处理（会话键路径静默），与生产旧装配同形。 */
function mkBridge(
  client: HubClient,
  opts?: {
    selfNodeId?: string | null;
    remoteOwnerOf?: RemoteInterveneBridgePorts['remoteOwnerOf'];
    lfGroupOfOwner?: RemoteInterveneBridgePorts['lfGroupOfOwner'];
  },
): {
  handler: (e: RemoteInterveneEventInput) => void;
  acceptCalls: string[];
} {
  const acceptCalls: string[] = [];
  const ports: RemoteInterveneBridgePorts = {
    clientGetter: () => client,
    selfNodeId: () => (opts?.selfNodeId === undefined ? SELF_NODE : opts.selfNodeId),
    getTask: (id) => getTask(id),
    getActiveRun: (id) => getActiveRun(id),
    findActiveTaskByExecutionSession: (sessionId) =>
      (getDb()
        .prepare(
          'SELECT id FROM tasks WHERE execution_session_id = ? ORDER BY created_at DESC LIMIT 5',
        )
        .all(sessionId) as Array<{ id: string }>)
        .map((r) => getTask(r.id))
        .filter(
          (t): t is TaskRow =>
            t !== null && !['completed', 'failed', 'cancelled'].includes(t.status),
        )[0] ?? null,
    acceptTask: async (id) => {
      acceptCalls.push(id);
      await acceptTask(id);
    },
    ...(opts?.remoteOwnerOf !== undefined ? { remoteOwnerOf: opts.remoteOwnerOf } : {}),
    ...(opts?.lfGroupOfOwner !== undefined ? { lfGroupOfOwner: opts.lfGroupOfOwner } : {}),
  };
  return { handler: createRemoteInterveneHandler(ports), acceptCalls };
}

/** wireBridge：注册进 lifecycle-runs sink（生产装配同形——submitRun/requestHuman 直接触发） */
function wireBridge(
  client: HubClient,
  opts?: {
    selfNodeId?: string | null;
    remoteOwnerOf?: RemoteInterveneBridgePorts['remoteOwnerOf'];
    lfGroupOfOwner?: RemoteInterveneBridgePorts['lfGroupOfOwner'];
  },
): {
  handler: (e: RemoteInterveneEventInput) => void;
  acceptCalls: string[];
} {
  const bridge = mkBridge(client, opts);
  setRemoteInterveneSink(bridge.handler);
  return bridge;
}

/** 种 delegation-bound 任务（peer-draft 承接形：delegation_id 挂接 + routing 指向本机）。
 *  sessionId 缺省 = 全局执行会话（既有用例同形）；重发用例按会话分侧传显式 id。 */
function seedDelegatedTask(delegationId: string | null, sessionId: string = execSessionId): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title: '委派任务',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-1',
    status: 'assigned',
    executionSessionId: sessionId,
    ...(delegationId !== null
      ? {
          delegationId,
          routing: { mode: 'node' as const, groupId: 'g-1', targetNodeId: SELF_NODE },
        }
      : {}),
  });
  return t.id;
}

/** 等待 fire-and-forget 的 RPC promise 链收敛（intervene 是 void promise） */
async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// ── 1) request_created → task.intervene ─────────────────────────────────────

describe('request_created → task.intervene', () => {
  it('delegation-bound 任务（question 带选项/载荷/期限）→ 载荷逐字段精确', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-1');
    const run = startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    const row = requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '需要确认',
      prompt: '选 A 还是 B',
      taskId,
      runId: run.id,
      optionsJson: JSON.stringify([
        { id: 'a', label: '方案A' },
        { id: 'b', label: '方案B', description: '保守' },
      ]),
      payloadJson: JSON.stringify({ context: { stage: 2 } }),
      deadlineMinutes: 30,
    });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method, payload] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(TASK_RPC.intervene);
    expect(payload).toEqual({
      taskId: 'dl-1',
      intervention: {
        interventionId: row.id,
        runNo: 1,
        kind: 'question',
        title: '需要确认',
        prompt: '选 A 还是 B',
        payload: { context: { stage: 2 } },
        options: [
          { id: 'a', label: '方案A' },
          { id: 'b', label: '方案B', description: '保守' },
        ],
        deadlineAt: row.deadlineAt,
      },
    });
  });

  it('tool_gate 行（taskId 空，按执行会话定位 delegation-bound 任务）→ kind/payload 映射', async () => {
    const client = mkFakeClient();
    const { handler } = mkBridge(client);

    const taskId = seedDelegatedTask('dl-2');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    const row = insertHumanRequest({
      sessionId: execSessionId,
      kind: 'tool_gate',
      title: '写授权：npm run build',
      prompt: 'bash 命令需要写入以下目录，请审批：',
      payloadJson: JSON.stringify({
        toolGate: { toolName: 'bash', command: 'npm run build', dirs: ['/tmp/w'] },
      }),
      deadlineAt: Date.now() + 15 * 60_000,
      timeoutPolicy: 'deny_and_wrap',
    });
    // write-blocked-emit 生产装配（setToolGateRowSink）触发面在此以同形事件直发
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [, payload] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(payload).toEqual({
      taskId: 'dl-2',
      intervention: {
        interventionId: row.id,
        runNo: 1,
        kind: 'tool_gate',
        title: '写授权：npm run build',
        prompt: 'bash 命令需要写入以下目录，请审批：',
        payload: { toolGate: { toolName: 'bash', command: 'npm run build', dirs: ['/tmp/w'] } },
        deadlineAt: row.deadlineAt,
      },
    });
  });

  it('本地任务（delegation_id null）→ 零 RPC', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const taskId = seedDelegatedTask(null);
    const run = startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    requestHuman({
      sessionId: execSessionId,
      kind: 'manual_action',
      title: '请重启服务',
      prompt: '重启后点完成',
      taskId,
      runId: run.id,
    });
    await flushAsync();

    expect(client.request).not.toHaveBeenCalled();
    expect(client.sendRes).not.toHaveBeenCalled();
  });

  it('外派镜像行（routing 指向远端）→ 零 RPC（只桥本机执行方）', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const t = insertTask({
      workspaceId: 'ws1',
      title: '外派行',
      creatorUserId: '@owner:home',
      status: 'assigned',
      executionSessionId: execSessionId,
      delegationId: 'dl-3',
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: 'node-other' },
    });
    const run = startRun(t.id, { trigger: 'initial', executionSessionId: execSessionId });
    requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: 'q',
      prompt: 'p',
      taskId: t.id,
      runId: run.id,
    });
    await flushAsync();
    expect(client.request).not.toHaveBeenCalled();
  });

  it('intervene 失败（unsupported_method）→ 不抛、请求行保留 pending（本地等待降级）', async () => {
    const client = mkFakeClient({
      requestImpl: async () => {
        throw new RpcRemoteError('unsupported_method', '节点不支持的方法: task.intervene');
      },
    });
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-4');
    const run = startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    const row = requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '需要确认',
      prompt: '选 A',
      taskId,
      runId: run.id,
    });
    await flushAsync();

    expect(getHumanRequest(row.id)?.status).toBe('pending'); // 降级：本地等待照旧
    expect(getTask(taskId)?.status).toBe('waiting_human'); // 等人体不被降级破坏
  });
});

// ── 3) 降级里程碑持久记录（评审轮 1：delegation_milestone 系统消息） ─────────

interface MilestoneRow {
  sender: string;
  event_type: string;
  body: string;
  task_id: string | null;
  context_json: string | null;
}

function milestoneRows(): MilestoneRow[] {
  return getDb()
    .prepare(
      "SELECT sender, event_type, body, task_id, context_json FROM messages WHERE event_type = 'delegation_milestone'",
    )
    .all() as MilestoneRow[];
}

describe('降级里程碑（Review Focus #1——降级原因落执行会话）', () => {
  it('intervene 降级（unsupported_method）→ 会话出现 delegation_milestone 行（meta kind/reason/code）', async () => {
    const client = mkFakeClient({
      requestImpl: async () => {
        throw new RpcRemoteError('unsupported_method', '节点不支持的方法: task.intervene');
      },
    });
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-10');
    const run = startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '需要确认',
      prompt: '选 A',
      taskId,
      runId: run.id,
    });
    await flushAsync();

    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sender).toBe('system');
    expect(rows[0]!.event_type).toBe('delegation_milestone');
    expect(rows[0]!.task_id).toBe(taskId);
    expect(rows[0]!.body).toContain('干预上报降级');
    expect(rows[0]!.body).toContain('已转本地等待，节点所有者可在请求面板处理');
    expect(JSON.parse(rows[0]!.context_json!)).toEqual({
      kind: 'intervene_degraded',
      reason: 'task.intervene 失败：节点不支持的方法: task.intervene',
      code: 'unsupported_method',
    });
  });

  it('report 降级（sendRes false）→ 同款 delegation_milestone 行（meta kind=submit_degraded/reason）', async () => {
    const client = mkFakeClient({ sendResOk: false });
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-11');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '交付' });
    await flushAsync();

    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sender).toBe('system');
    expect(rows[0]!.task_id).toBe(taskId);
    expect(rows[0]!.body).toContain('提交上报降级');
    expect(rows[0]!.body).toContain('任务按旧语义完成');
    expect(JSON.parse(rows[0]!.context_json!)).toEqual({
      kind: 'submit_degraded',
      reason: 'sendRes 失败（连接半关）',
    });
  });

  it('任务无执行会话（execution_session_id 空）→ 降级零写入不抛（logger 兜底）', async () => {
    const client = mkFakeClient({ online: false });
    const { handler } = mkBridge(client);

    const t = insertTask({
      workspaceId: 'ws1',
      title: '无会话委派任务',
      creatorUserId: '@owner:home',
      status: 'assigned',
      delegationId: 'dl-12',
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: SELF_NODE },
    });
    startRun(t.id, { trigger: 'initial' });
    getDb().prepare("UPDATE tasks SET status = 'submitted' WHERE id = ?").run(t.id);

    expect(() =>
      handler({ kind: 'run_submitted', taskId: t.id, runNo: 1, deliverable: { summary: '交付' } }),
    ).not.toThrow();
    await flushAsync();
    expect(milestoneRows()).toHaveLength(0);
  });
});

// ── 2) run_submitted → task.report submitted ────────────────────────────────

describe('run_submitted → task.report submitted', () => {
  it('提交 → report 载荷精确（status/runNo/reason=deliverable JSON）', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-5');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, {
      summary: '交付完成',
      files: ['a.ts'],
      artifacts: [{ label: '测试', value: '通过' }],
    });
    await flushAsync();

    expect(client.sendRes).toHaveBeenCalledTimes(1);
    const [id, method, payload] = vi.mocked(client.sendRes).mock.calls[0] as [
      string,
      string,
      unknown,
    ];
    expect(id).toBe('dl-5');
    expect(method).toBe(TASK_WIRE.report);
    expect(payload).toEqual({
      status: 'submitted',
      runNo: 1,
      reason: JSON.stringify({
        summary: '交付完成',
        files: ['a.ts'],
        artifacts: [{ label: '测试', value: '通过' }],
      }),
      deliverable: {
        summary: '交付完成',
        files: ['a.ts'],
        artifacts: [{ label: '测试', value: '通过' }],
      },
    });
  });

  it('本地任务（delegation_id null）提交 → 零 report', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const taskId = seedDelegatedTask(null);
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '本地交付' });
    await flushAsync();

    expect(client.sendRes).not.toHaveBeenCalled();
  });

  it('report 失败（sendRes false）→ 降级：本地验收兜底（acceptTask）收口 completed', async () => {
    const client = mkFakeClient({ sendResOk: false });
    const { acceptCalls } = wireBridge(client);

    const taskId = seedDelegatedTask('dl-6');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '交付' });
    await flushAsync();

    expect(acceptCalls).toEqual([taskId]); // P1 旧行为：单方完成
    expect(getTask(taskId)?.status).toBe('completed');
  });

  it('旧 hub（protoVer 1.10.0）在线 → 版本门拦截：零 report + 同款降级收口', async () => {
    const client = mkFakeClient({ protoVer: '1.10.0' });
    const { acceptCalls } = wireBridge(client);

    const taskId = seedDelegatedTask('dl-7');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '交付' });
    await flushAsync();

    expect(client.sendRes).not.toHaveBeenCalled(); // 不发半套语义的 submitted
    expect(acceptCalls).toEqual([taskId]);
    expect(getTask(taskId)?.status).toBe('completed');
  });

  it('幂等：同 (taskId, runNo) 重复 run_submitted → 零重复 report', async () => {
    const client = mkFakeClient();
    const { handler } = wireBridge(client);

    const taskId = seedDelegatedTask('dl-8');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '交付' });
    await flushAsync();
    expect(client.sendRes).toHaveBeenCalledTimes(1);

    // 重放同形事件（重连风暴/消息重投递形态——同一 handler 幂等拦截，
    // 生产装配面 ensureRemoteInterveneBridge 恒为单 handler 实例）
    handler({ kind: 'run_submitted', taskId, runNo: 1, deliverable: { summary: '交付' } });
    await flushAsync();
    expect(client.sendRes).toHaveBeenCalledTimes(1); // 不变
  });

  it('超长 deliverable → reason 截断至 ≤512 且保留 files/artifacts（1.14 结构化通道兜底）', async () => {
    const client = mkFakeClient();
    wireBridge(client);

    const taskId = seedDelegatedTask('dl-9');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(taskId, { summary: '长'.repeat(800) });
    await flushAsync();

    expect(client.sendRes).toHaveBeenCalledTimes(1);
    const payload = vi.mocked(client.sendRes).mock.calls[0]![2] as {
      reason: string;
      deliverable: { summary: string };
    };
    expect(payload.reason.length).toBeLessThanOrEqual(512);
    const parsed = JSON.parse(payload.reason) as { summary: string; files: unknown[]; artifacts: unknown[] };
    expect(parsed.summary.length).toBeLessThan(800);
    expect(parsed.files).toEqual([]);
    expect(parsed.artifacts).toEqual([]);
    expect(payload.deliverable.summary).toBe('长'.repeat(800));
  });
});

// ── 4) 会话键分流（远端会话步 2，设计 2026-12-30 §6.1）────────────────────────
//
// 任务键不可用（submitted 待验收 / 终态 / 无任务）但会话在 session_remote_owners
// 登记了所有者 → 经 session.intervene 转发；载荷 { groupId, ownerNodeId, sessionId,
// intervention }（interventionId = 本机 human_requests.id、runNo 恒 1，其余字段与
// 任务键路径同形）。groupId 取登记行；为空回落 lfGroupOfOwner；回落不到 / hub 离线 /
// 请求失败 → 会话级降级里程碑（按会话 id 落系统行，正文含「已转本地等待」）。

const OWNER_NODE = 'node-owner';

/** 登记会话所有者（session_remote_owners 直写——分流判据的 DB 半边） */
function registerOwner(sessionId: string, groupId: string | null): void {
  upsertRemoteOwner({ sessionId, ownerNodeId: OWNER_NODE, groupId });
}

describe('会话键分流：任务键可用 → 既有 task.intervene 逐字不变', () => {
  it('任务 in_progress ∧ 会话已登记 → 只发 task.intervene，零 session.intervene', async () => {
    const client = mkFakeClient();
    registerOwner(execSessionId, 'g-9');
    wireBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    const taskId = seedDelegatedTask('dl-20');
    const run = startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '需要确认',
      prompt: '选 A 还是 B',
      taskId,
      runId: run.id,
    });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(TASK_RPC.intervene);
  });
});

describe('会话键分流：任务键不可用 → session.intervene', () => {
  /** 会话键分流用桥（已登记 execSessionId → OWNER_NODE，groupId 可控） */
  function mkSessionKeyBridge(
    client: HubClient,
    opts?: { groupId?: string | null; lfGroupId?: string | null },
  ): { handler: (e: RemoteInterveneEventInput) => void } {
    const groupId = opts?.groupId === undefined ? 'g-9' : opts.groupId;
    const lfGroupId = opts?.lfGroupId;
    return mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId } : null,
      ...(lfGroupId !== undefined ? { lfGroupOfOwner: async () => lfGroupId } : {}),
    });
  }

  it('任务 submitted（待验收）∧ 会话已登记 → 发 session.intervene（载荷与任务键路径同形、runNo=1），零 task.intervene', async () => {
    const client = mkFakeClient();
    const { handler } = mkSessionKeyBridge(client);

    const taskId = seedDelegatedTask('dl-21');
    startRun(taskId, { trigger: 'initial', executionSessionId: execSessionId });
    getDb().prepare("UPDATE tasks SET status = 'submitted' WHERE id = ?").run(taskId);
    const row = insertHumanRequest({
      sessionId: execSessionId,
      kind: 'question',
      title: '需要确认',
      prompt: '选 A 还是 B',
      payloadJson: JSON.stringify({ context: { stage: 2 } }),
      optionsJson: JSON.stringify([{ id: 'a', label: '方案A' }]),
      deadlineAt: Date.now() + 30 * 60_000,
    });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method, payload] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(SESSION_RPC.intervene);
    expect(payload).toEqual({
      groupId: 'g-9',
      ownerNodeId: OWNER_NODE,
      sessionId: execSessionId,
      intervention: {
        interventionId: row.id,
        runNo: 1,
        kind: 'question',
        title: '需要确认',
        prompt: '选 A 还是 B',
        payload: { context: { stage: 2 } },
        options: [{ id: 'a', label: '方案A' }],
        deadlineAt: row.deadlineAt,
      },
    });
  });

  it('无任务（taskId null、无活动任务）∧ 已登记 → 同样发 session.intervene', async () => {
    const client = mkFakeClient();
    const { handler } = mkSessionKeyBridge(client);

    const row = insertHumanRequest({
      sessionId: execSessionId,
      kind: 'tool_gate',
      title: '写授权：npm run build',
      prompt: 'bash 命令需要写入以下目录，请审批：',
      payloadJson: JSON.stringify({
        toolGate: { toolName: 'bash', command: 'npm run build', dirs: ['/tmp/w'] },
      }),
      deadlineAt: Date.now() + 15 * 60_000,
      timeoutPolicy: 'deny_and_wrap',
    });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method, payload] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(SESSION_RPC.intervene);
    expect(payload).toEqual({
      groupId: 'g-9',
      ownerNodeId: OWNER_NODE,
      sessionId: execSessionId,
      intervention: {
        interventionId: row.id,
        runNo: 1,
        kind: 'tool_gate',
        title: '写授权：npm run build',
        prompt: 'bash 命令需要写入以下目录，请审批：',
        payload: { toolGate: { toolName: 'bash', command: 'npm run build', dirs: ['/tmp/w'] } },
        deadlineAt: row.deadlineAt,
      },
    });
  });

  it('未登记所有者 → 静默返回、零请求、零里程碑（含任务键不可用的新分流形态）', async () => {
    const client = mkFakeClient();
    const { handler } = mkBridge(client, { remoteOwnerOf: () => null });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();
    expect(client.request).not.toHaveBeenCalled();
    expect(client.sendRes).not.toHaveBeenCalled();
    expect(milestoneRows()).toHaveLength(0); // 静默 = 连降级里程碑都不落
  });

  it('非 worker 执行（外派镜像行）∧ 会话已登记所有者 → 零请求、零里程碑（显式早退，不落会话键）', async () => {
    const client = mkFakeClient();
    registerOwner(execSessionId, 'g-9');
    const { handler } = mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    // 外派镜像行（routing 指向远端）：任务解析得到任务行、非本机执行方
    const t = insertTask({
      workspaceId: 'ws1',
      title: '外派行',
      creatorUserId: '@owner:home',
      status: 'assigned',
      executionSessionId: execSessionId,
      delegationId: 'dl-40',
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: 'node-other' },
    });
    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(getTask(t.id)?.delegationId).toBe('dl-40'); // 前提：任务行存在且非 worker 执行
    expect(client.request).not.toHaveBeenCalled(); // 零请求（不落会话键）
    expect(milestoneRows()).toHaveLength(0); // 零里程碑（显式早退，不落降级行）
  });

  it('登记行 groupId null → lfGroupOfOwner 回落 lf 组 id', async () => {
    const client = mkFakeClient();
    const { handler } = mkSessionKeyBridge(client, { groupId: null, lfGroupId: 'g-lf' });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'manual_action', title: '重启', prompt: '重启后点完成' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method, payload] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(SESSION_RPC.intervene);
    expect((payload as { groupId: string }).groupId).toBe('g-lf');
    expect((payload as { ownerNodeId: string }).ownerNodeId).toBe(OWNER_NODE);
  });

  it('lf 组回落不到 → 会话级降级里程碑、零请求', async () => {
    const client = mkFakeClient();
    const { handler } = mkSessionKeyBridge(client, { groupId: null, lfGroupId: null });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).not.toHaveBeenCalled();
    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sender).toBe('system');
    expect(rows[0]!.event_type).toBe('delegation_milestone');
    expect(rows[0]!.task_id).toBeNull(); // 会话键：按会话 id 落行，无任务绑定
    expect(rows[0]!.body).toContain('干预上报降级');
    expect(rows[0]!.body).toContain('已转本地等待');
    expect(JSON.parse(rows[0]!.context_json!)).toMatchObject({ kind: 'intervene_degraded' });
  });

  it('hub 非 online → 会话级降级里程碑（正文含「已转本地等待」）、零请求', async () => {
    const client = mkFakeClient({ online: false });
    const { handler } = mkSessionKeyBridge(client);

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).not.toHaveBeenCalled();
    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.task_id).toBeNull();
    expect(rows[0]!.body).toContain('已转本地等待');
  });

  it('session.intervene 失败 → 会话级降级里程碑（meta reason/code 与任务键降级同形）', async () => {
    const client = mkFakeClient({
      requestImpl: async () => {
        throw new RpcRemoteError('unsupported_method', '节点不支持的方法: session.intervene');
      },
    });
    const { handler } = mkSessionKeyBridge(client);

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(getHumanRequest(row.id)?.status).toBe('pending'); // 降级：本地等待照旧
    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('已转本地等待');
    expect(JSON.parse(rows[0]!.context_json!)).toEqual({
      kind: 'intervene_degraded',
      reason: 'session.intervene 失败：节点不支持的方法: session.intervene',
      code: 'unsupported_method',
    });
  });

  it('应答 accepted:false 且非补答形态（conflict）→ 按失败降级（里程碑 + 行仍 pending），不当成功', async () => {
    const client = mkFakeClient({
      requestImpl: async () => ({ accepted: false, delivered: false, disposition: 'conflict' }),
    });
    const { handler } = mkSessionKeyBridge(client);

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(getHumanRequest(row.id)?.status).toBe('pending'); // 未被当成功、未补答
    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toContain('已转本地等待');
    expect(JSON.parse(rows[0]!.context_json!)).toEqual({
      kind: 'intervene_degraded',
      reason: 'session.intervene 失败：hub 拒绝（disposition=conflict）',
    });
  });
});

describe('会话键补答与 scope 解析（远端会话步 2）', () => {
  it('应答 accepted:false + disposition answered → 立即对本机请求 answerHuman，答案含 scope', async () => {
    const client = mkFakeClient({
      requestImpl: async () => ({
        accepted: false,
        delivered: true,
        disposition: 'answered',
        answer: { decision: 'approve', scope: 'workspace' },
      }),
    });
    const { handler } = mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    const after = getHumanRequest(row.id)!;
    expect(after.status).toBe('answered');
    expect(JSON.parse(after.answerJson!)).toEqual({ decision: 'approve', scope: 'workspace' });
    expect(after.answeredByNodeId).toBe('remote:hub'); // 补答路径的留痕标记
  });

  it('handleInterventionAnswered 会话键载荷 { sessionId, interventionId, answer, answeredBy } → 按 interventionId 落答案、来源 remote:<answeredBy>', () => {
    const row = insertHumanRequest({
      sessionId: execSessionId,
      kind: 'manual_action',
      title: '重启服务',
      prompt: '重启后点完成',
    });
    handleInterventionAnswered({
      sessionId: execSessionId,
      interventionId: row.id,
      answer: { completed: true },
      answeredBy: OWNER_NODE,
    });
    const after = getHumanRequest(row.id)!;
    expect(after.status).toBe('answered');
    expect(after.answeredByNodeId).toBe(`remote:${OWNER_NODE}`);
    expect(JSON.parse(after.answerJson!)).toEqual({ completed: true });
  });

  it('answeredBy 缺失 / 空串 → 整包丢弃不消费（必填——既有任务键事件路径的形状守卫）', () => {
    const absent = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q1', prompt: 'p' });
    handleInterventionAnswered({ sessionId: execSessionId, interventionId: absent.id, answer: { text: '好' } });
    const blank = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q2', prompt: 'p' });
    handleInterventionAnswered({ sessionId: execSessionId, interventionId: blank.id, answer: { text: '好' }, answeredBy: '' });
    // 两行都保持 pending、零留痕（缺失/异形不消费——控制者裁定恢复既有行为）
    expect(getHumanRequest(absent.id)!.status).toBe('pending');
    expect(getHumanRequest(absent.id)!.answeredByNodeId).toBeNull();
    expect(getHumanRequest(blank.id)!.status).toBe('pending');
    expect(getHumanRequest(blank.id)!.answeredByNodeId).toBeNull();
    // 补答路径自带 answeredBy:'hub' → 照常消费（上一用例已断言 remote:hub）
  });

  it('parseInterventionAnswer scope 白名单：四字面量透传 / 非法值丢键 / 缺省不带键', () => {
    // 经公共消费路径 handleInterventionAnswered → answerHuman 落 answer_json 断言
    //（parseInterventionAnswer 是该路径唯一的答复解析点——变异删 scope 透传此组必红）
    const answered = (answer: Record<string, unknown>): string => {
      const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
      handleInterventionAnswered({
        sessionId: execSessionId,
        interventionId: row.id,
        answer,
        answeredBy: OWNER_NODE,
      });
      return row.id;
    };
    for (const scope of ['once', 'session', 'workspace', 'forever']) {
      const id = answered({ decision: 'approve', scope });
      expect(JSON.parse(getHumanRequest(id)!.answerJson!)).toEqual({ decision: 'approve', scope });
    }
    const bogus = answered({ decision: 'approve', scope: 'bogus' });
    expect(JSON.parse(getHumanRequest(bogus)!.answerJson!)).toEqual({ decision: 'approve' });
    const absent = answered({ text: '自由作答' });
    expect(JSON.parse(getHumanRequest(absent)!.answerJson!)).toEqual({ text: '自由作答' });
  });
});

describe('会话键重发（重连重发，设计 §6.1）', () => {
  it('pending ∧ 已登记 ∧ 无可用任务键 → 各重发一次；有可用任务键 / 未登记的不重发', async () => {
    // ① 会话级 pending（无任务）→ 重发
    const sA = insertSession({ workspaceId: 'ws1', title: 'A', kind: 'chat' }).id;
    const a = insertHumanRequest({ sessionId: sA, kind: 'question', title: 'q-a', prompt: 'p' });
    // ② 任务 submitted 的 pending → 重发
    const sB = insertSession({ workspaceId: 'ws1', title: 'B', kind: 'chat' }).id;
    const tB = seedDelegatedTask('dl-30', sB);
    startRun(tB, { trigger: 'initial', executionSessionId: sB });
    getDb().prepare("UPDATE tasks SET status = 'submitted' WHERE id = ?").run(tB);
    const b = insertHumanRequest({ sessionId: sB, kind: 'tool_gate', title: 'g-b', prompt: 'p' });
    // ③ 任务 in_progress（可用任务键）的 pending → 不重发
    const sC = insertSession({ workspaceId: 'ws1', title: 'C', kind: 'chat' }).id;
    const tC = seedDelegatedTask('dl-31', sC);
    startRun(tC, { trigger: 'initial', executionSessionId: sC });
    insertHumanRequest({ sessionId: sC, kind: 'question', title: 'q-c', prompt: 'p' });
    // ④ 未登记会话的 pending → 不重发
    const sD = insertSession({ workspaceId: 'ws1', title: 'D', kind: 'chat' }).id;
    insertHumanRequest({ sessionId: sD, kind: 'question', title: 'q-d', prompt: 'p' });
    // ⑤ acceptance kind（验收通道，不进会话键）→ 不重发
    const sE = insertSession({ workspaceId: 'ws1', title: 'E', kind: 'chat' }).id;
    const e = insertHumanRequest({ sessionId: sE, kind: 'acceptance', title: '验收', prompt: 'p' });

    const client = mkFakeClient();
    const owned = new Set([execSessionId, sA, sB, sC, sE]);
    mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        owned.has(sessionId) ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    await resendPendingSessionIntervenes();
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(2);
    const sent = vi.mocked(client.request).mock.calls.map((call) => {
      const [method, payload] = call as [string, unknown];
      const p = payload as { sessionId: string; intervention: { interventionId: string } };
      return { method, sessionId: p.sessionId, interventionId: p.intervention.interventionId };
    });
    expect(sent.every((s) => s.method === SESSION_RPC.intervene)).toBe(true);
    expect(sent.map((s) => s.interventionId).sort()).toEqual([a.id, b.id].sort());
    expect(sent.every((s) => s.sessionId === sA || s.sessionId === sB)).toBe(true);
    // acceptance 行（已登记、无任务键）不在重发名单里——kind 过滤有牙
    expect(sent.map((s) => s.interventionId)).not.toContain(e.id);
  });
});

// ── 5) 自身版本预检与非 worker 重发早退（小修 A / B）────────────────────────────
//
// pin 窗口期（自身 1.15.0）的不变量「自身协议过旧时 session.* 一个都不发」在桥侧：
// 首发走既有降级出口（会话级降级里程碑 + 请求保留 pending，零网络请求）；重发静默
// 跳过（零请求、零新里程碑）。自身 1.16.0 时既有路径不变（本文件全部既有用例的
// 前提——替身缺省 1.16.0，负向用例现改成 1.15.0）。

describe('会话键转发的自身版本预检（小修 A——窗口期 session.* 一个都不发）', () => {
  /** 已登记所有者的桥（会话键必经分流点） */
  function mkOwnedBridge(client: HubClient): { handler: (e: RemoteInterveneEventInput) => void } {
    return mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });
  }

  it('自身 1.15.0：首发零请求、落会话级降级里程碑、请求保留 pending', async () => {
    const client = mkFakeClient();
    const { handler } = mkOwnedBridge(client);
    m.selfProtoVer = '1.15.0';

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    // 零网络请求（预检在 client 检查之前——连 hub 在线与否都不看）
    expect(client.request).not.toHaveBeenCalled();
    expect(client.sendRes).not.toHaveBeenCalled();
    // 与「hub 拒绝」同一降级出口：会话级里程碑 + 请求保留本地等待
    const rows = milestoneRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.task_id).toBeNull();
    expect(rows[0]!.body).toContain('已转本地等待');
    expect(JSON.parse(rows[0]!.context_json!)).toMatchObject({
      kind: 'intervene_degraded',
      // 终审修复 A5：门槛 minor 插值——常量升版时文案自动跟上（此处一并钉住插值形态）
      reason: expect.stringContaining(
        `自身协议版本不支持（1.15.0，session.intervene 需 1.${SESSION_INTERVENTIONS_REQUIRED_MINOR}+）`,
      ),
    });
    expect(getHumanRequest(row.id)?.status).toBe('pending');
  });

  it('自身 1.15.0：重发静默跳过——零请求、零新里程碑、请求保留', async () => {
    const client = mkFakeClient();
    mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });
    m.selfProtoVer = '1.15.0';
    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });

    await resendPendingSessionIntervenes();
    await flushAsync();

    expect(client.request).not.toHaveBeenCalled();
    expect(milestoneRows()).toHaveLength(0); // 静默：重发不落里程碑
    expect(getHumanRequest(row.id)?.status).toBe('pending'); // 请求保留，pin 升级后下次重连再补
  });

  it('自身 1.16.0：既有路径不变（首发照发 session.intervene）', async () => {
    const client = mkFakeClient();
    const { handler } = mkOwnedBridge(client); // 替身缺省 1.16.0

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(client.request).toHaveBeenCalledTimes(1);
    const [method] = vi.mocked(client.request).mock.calls[0] as [string, unknown];
    expect(method).toBe(SESSION_RPC.intervene);
  });
});

// ── 终审修复 A3 / A8（远端会话步 2 / 3 整分支终审修复波）──────────────────────

describe('终审 A3：重发失败不重复落降级里程碑（首发失败已落过一条）', () => {
  it('首发失败落一条里程碑；此后重发再失败 → 零新增（只 warn），行保留 pending', async () => {
    const client = mkFakeClient({
      requestImpl: async () => {
        throw new Error('boom');
      },
    });
    const { handler } = mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    // 首发失败：照旧落一条降级里程碑、行保留 pending
    expect(milestoneRows()).toHaveLength(1);
    expect(getHumanRequest(row.id)?.status).toBe('pending');

    // 重发同样失败：不再新增里程碑（此前每次 handleOnline 都会再写一条，同一次故障
    // 在会话里刷成多条系统行）
    await resendPendingSessionIntervenes();
    await flushAsync();
    expect(client.request).toHaveBeenCalledTimes(2); // 重发确实又发了（失败路径走到了）
    expect(milestoneRows()).toHaveLength(1); // 不再新增——A3 的目标行为
    expect(getHumanRequest(row.id)?.status).toBe('pending');
  });
});

describe('终审 A8：补答路径的留痕用 hub 应答的 answeredBy（没有才回落 hub）', () => {
  it('hub 幂等重投应答带 answeredBy → answeredByNodeId 记 remote:<answeredBy>', async () => {
    const client = mkFakeClient({
      requestImpl: async () => ({
        accepted: false,
        delivered: true,
        disposition: 'answered',
        answer: { decision: 'approve', text: '允许' },
        answeredBy: OWNER_NODE,
      }),
    });
    const { handler } = mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    const after = getHumanRequest(row.id)!;
    expect(after.status).toBe('answered');
    expect(after.answeredByNodeId).toBe(`remote:${OWNER_NODE}`);
  });

  it('旧 hub 不带 answeredBy → 回落 remote:hub（与既有口径一致）', async () => {
    const client = mkFakeClient({
      requestImpl: async () => ({
        accepted: false,
        delivered: true,
        disposition: 'answered',
        answer: { decision: 'approve' },
      }),
    });
    const { handler } = mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });
    handler({ kind: 'request_created', request: row });
    await flushAsync();

    expect(getHumanRequest(row.id)!.answeredByNodeId).toBe('remote:hub');
  });
});

describe('会话键重发对非 worker 执行的行早退（小修 B——与首发显式早退同口径）', () => {
  it('非 worker 执行（外派镜像行）∧ 会话已登记所有者 → 重发零请求、零里程碑', async () => {
    // 外派镜像行：delegation_id 挂接 + routing 指向远端——任务解析得到任务行、非本机执行方
    insertTask({
      workspaceId: 'ws1',
      title: '外派行',
      creatorUserId: '@owner:home',
      status: 'assigned',
      executionSessionId: execSessionId,
      delegationId: 'dl-50',
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: 'node-other' },
    });
    const row = insertHumanRequest({ sessionId: execSessionId, kind: 'question', title: 'q', prompt: 'p' });

    const client = mkFakeClient();
    mkBridge(client, {
      remoteOwnerOf: (sessionId) =>
        sessionId === execSessionId ? { ownerNodeId: OWNER_NODE, groupId: 'g-9' } : null,
    });

    await resendPendingSessionIntervenes();
    await flushAsync();

    // 变异：去掉重发闭包的同款早退 → 这类行按 usable=false 落会话键、请求发出，本用例红
    expect(client.request).not.toHaveBeenCalled();
    expect(milestoneRows()).toHaveLength(0);
    expect(getHumanRequest(row.id)?.status).toBe('pending');
  });
});
