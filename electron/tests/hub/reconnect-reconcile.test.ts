// electron/tests/hub/reconnect-reconcile.test.ts
//
// 任务生命周期 v2 P2 S7 回归锁（spec 2026-11-13 §8.6 断连窗口补偿）：
// 重连对账 reconcileOnReconnect（hub/index onStateChange(online) 装配）：
//   1) worker 断线期 answered → task.interventions {} 补应用（S3 同一函数——
//      行 answered + 注入【人工答复】+ 投递 routeHumanAnswer（忙时排队 / 闲时派发）
//      ——P1 Task 10 注入分流）
//   2) 发起方断线期 pending → 补镜像行（S5 语义，UNIQUE 幂等键；Q4 起零请求里程碑）；
//      answered → 镜像行 tryAnswer 收敛（不注入不投递——投递在 worker 侧）
//   3) 幂等：二次对账零重复（行/里程碑计数不变，首答保留）
//   4) submitted 漏事件补收（task.list → S5 镜像语义，remote_id 幂等键）
//   5) 对账 RPC 失败 → logger.warn 不抛不阻塞（fire-and-forget 装配语义）
//   6) findTaskByDelegationId 角色限定（S4 review Minor#1——S7 落地）：
//      自委派双行共存（'out' 镜像 + 'in' 承接共享 delegation_id）时
//      worker 消费取 'in'、发起方镜像取 'out'，消除任意取行
//   7) worker 终态断线对账（阶段 1.5）：accepted-miss（hub done → completed +
//      停靠出清）/ rejected-miss（hub running runNo 超前 → run rejected + 回
//      assigned + 降级理由——跨节点死锁解除）/ 幂等二次对账零重复（计数级）
//   8) A2（F4 RPC 放大收敛）：workstation 解析按 nodeId 轮内缓存（不跨轮——
//      第二轮重查计数递增）；阶段 2 task.interventions 同 delegation 多行合并单次
//
// mock 边界（momo-test-rules #5）：hub client fake（request 按 method/payload
// 分发快照）/ router / push / deny 广播 / human:changed sink spy；DB 真实
// （worker-answer-consume.test.ts 同款 AP_USER_DATA_DIR 临时库）。
import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// router 边界打桩（worker-answer-consume.test.ts 同款）：唤醒链经 getRouterService
const { routeHumanAnswerMock, pushSessionMessageMock, mockBroadcastDeny } = vi.hoisted(() => ({
  routeHumanAnswerMock: vi.fn<(input: unknown) => Promise<void>>(),
  pushSessionMessageMock: vi.fn<(msg: unknown) => void>(),
  mockBroadcastDeny: vi.fn((): boolean => false),
}));

/** 自身协议版本替身（阶段四预检读协议包的 PROTOCOL_VERSION，与引擎生产端口同源）；
 *  真协议包 pin 0.7.8 = 1.15.0 过不了 minor 16 预检——缺省 1.16.0，负向用例现改 */
const m = vi.hoisted(() => ({
  selfProtoVer: '1.16.0',
}));

// 协议包版本替身（remote-session-engine-wiring.test.ts 同款）：只换 PROTOCOL_VERSION，
// 其余导出原样——阶段四的自身版本预检读同一绑定，负向用例换成 1.15.0 验跳过
vi.mock('../../src/main/hub/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/hub/protocol')>();
  return {
    ...actual,
    get PROTOCOL_VERSION(): string {
      return m.selfProtoVer;
    },
  };
});
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: () => ({ routeHumanAnswer: routeHumanAnswerMock }),
}));
vi.mock('../../src/main/agent/stream-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/stream-relay')>()),
  pushSessionMessage: (msg: unknown) => pushSessionMessageMock(msg),
}));

// electron API 假件（worker-answer-consume.test.ts 同款）
const mockSend = vi.fn();
import { __setElectronApisForTest } from '../../src/main/electron-access';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertTask, updateTask, getTask, type TaskRow } from '../../src/main/storage/tasks/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { logger } from '../../src/main/logger';
import { getActiveRun, listRuns } from '../../src/main/storage/tasks/runs-repo';
import { getHumanRequest, insertHumanRequest, findRemoteMirrorRequest } from '../../src/main/storage/tasks/human-requests-repo';
import {
  requestHuman,
  startRun,
  submitRun,
  setHumanAnswerDelivery,
  setHumanChangedSink,
  type HumanChangedEvent,
} from '../../src/main/task/lifecycle-runs';
import { deliverHumanAnswer } from '../../src/main/task/human-answer-inject';
import { reconcileOnReconnect } from '../../src/main/hub/reconnect-reconcile';
import { SESSION_RPC } from '../../src/main/hub/session-wire';
import { insertRemoteBinding } from '../../src/main/storage/sessions/remote-bindings';
import {
  handleTaskAccepted,
  handleTaskSubmittedMirror,
  type WorkerTerminalConsumePorts,
} from '../../src/main/hub/remote-intervene-bridge';
import { TASK_RPC, type InterventionRecord, type TaskRecord } from '../../src/main/hub/protocol';
import { setWriteDeniedBroadcaster } from '../../src/main/sandbox/write-blocked-emit';
import type { HubClient } from '../../src/main/hub/client';

const SELF_NODE = 'node-self';
const WORKER_NODE = 'node-worker';
const DELEGATION_ID = 'dl-recon-1';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-reconnect-reconcile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

setWriteDeniedBroadcaster(mockBroadcastDeny);

beforeAll(() => {
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
    ipcMain: { handle: vi.fn() },
  });
});
afterAll(() => {
  __setElectronApisForTest(null);
});

let execSessionId = '';
let originSessionId = '';
const humanEvents: HumanChangedEvent[] = [];
const humanSinkSpy = vi.fn((e: HumanChangedEvent) => humanEvents.push(e));

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  execSessionId = insertSession({ workspaceId: 'ws1', title: '执行', kind: 'chat' }).id;
  originSessionId = insertSession({ workspaceId: 'ws1', title: '跟踪', kind: 'chat' }).id;
  setHumanAnswerDelivery(deliverHumanAnswer);
  humanEvents.length = 0;
  humanSinkSpy.mockClear();
  setHumanChangedSink(humanSinkSpy);
  routeHumanAnswerMock.mockReset().mockResolvedValue(undefined);
  pushSessionMessageMock.mockClear();
  mockBroadcastDeny.mockClear();
  mockSend.mockClear();
  m.selfProtoVer = '1.16.0';
});

afterEach(() => {
  setHumanChangedSink(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种 worker 承接任务 + 活动 run（peer-draft 承接形：role NULL + routing 指向本机） */
function seedWorkerTask(): { taskId: string; runId: string } {
  const t = insertTask({
    workspaceId: 'ws1',
    title: '承接任务',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-1',
    status: 'assigned',
    executionSessionId: execSessionId,
    delegationId: DELEGATION_ID,
    routing: { mode: 'node', groupId: 'g-1', targetNodeId: SELF_NODE },
  });
  const run = startRun(t.id, { trigger: 'initial', executionSessionId: execSessionId });
  return { taskId: t.id, runId: run.id };
}

/** 种发起方外派行（'out' + 跟踪会话 + routing 回写执行节点——镜像行 origin 锚）。
 *  delegation_role 不在 insertTask 列集（生产由 dispatch-submit 回执 updateTask 补戳）——同款补戳。
 *  origin 缺省 'user'；workstation 解析仅 peer_draft 行发起（A2 lf 短路）。 */
function seedOriginTask(opts?: { origin?: TaskRow['origin'] }): string {
  const t = insertTask({
    workspaceId: 'ws1',
    title: '外派任务',
    creatorUserId: '@owner:home',
    status: 'pending',
    executionSessionId: originSessionId,
    delegationId: DELEGATION_ID,
    routing: { mode: 'node', groupId: 'g-1', targetNodeId: WORKER_NODE },
    origin: opts?.origin,
  });
  updateTask(t.id, { delegationRole: 'out' });
  return t.id;
}

/** 会话种 leader 成员（唤醒目标——worker-answer-consume.test.ts 同款） */
function seedSessionLeader(sessionId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, icon_emoji)
     VALUES ('def-1', 'Worker', 'worker', '1', 'p', 'm', '🤖')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('inst-1', 'ws1', 'def-1', '@inst-1:s', 1)`,
  ).run();
  addSessionMember(sessionId, 'inst-1', true);
}

function systemRows(sessionId: string): Array<{ sender: string; event_type: string; body: string }> {
  return getDb()
    .prepare(`SELECT sender, event_type, body FROM messages WHERE session_id = ? AND sender = 'system'`)
    .all(sessionId) as Array<{ sender: string; event_type: string; body: string }>;
}

function milestoneCount(): number {
  return (
    getDb()
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE event_type = 'delegation_milestone'`)
      .get() as { n: number }
  ).n;
}

/** hub 干预账本行快照（协议 InterventionRecord 投影形状） */
function rec(overrides: Partial<InterventionRecord> & Pick<InterventionRecord, 'interventionId' | 'kind' | 'status'>): InterventionRecord {
  return {
    runNo: 1,
    title: '确认方案',
    prompt: 'A 还是 B？',
    createdAt: Date.now() - 60_000,
    ...overrides,
  };
}

/** hub 委派账本行快照（协议 TaskRecord 投影形状——阶段 1.5 全量拉取响应项） */
function hubRec(overrides: Partial<TaskRecord> & Pick<TaskRecord, 'status'>): TaskRecord {
  return {
    taskId: DELEGATION_ID,
    workspaceName: 'Test',
    targetNodeId: SELF_NODE,
    title: '承接任务',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    runNo: 1,
    ...overrides,
  };
}

/** fake hub client：request 按 method/payload 分发快照；fail=true 模拟对账 RPC 全挂 */
function mkClient(snapshot: {
  all?: InterventionRecord[];
  byTask?: Record<string, InterventionRecord[]>;
  submitted?: TaskRecord[];
  /** 阶段 1.5 全量 task.list 响应（不带 status 过滤的调用） */
  tasks?: TaskRecord[];
  /** 阶段四（远端会话步 2）：session.interventions 按 payload.sessionId（对端会话
   *  id）分发的快照 + 调用记录（calls 由调用方提供数组，断言「哪些绑定被请求」） */
  session?: {
    byRemoteSessionId?: Record<string, InterventionRecord[]>;
    calls?: Array<{ groupId: string; sessionId: string }>;
  };
  fail?: boolean;
}): HubClient {
  return {
    start: () => undefined,
    stop: () => undefined,
    state: () => 'online',
    hubProtoVer: () => '1.11.0',
    sendRes: () => true,
    request: vi.fn(async (method: string, payload: unknown) => {
      if (snapshot.fail) throw new Error('hub rpc down');
      if (method === TASK_RPC.interventions) {
        const p = payload as { taskId?: string } | null;
        if (p && typeof p.taskId === 'string') {
          return { interventions: snapshot.byTask?.[p.taskId] ?? [] };
        }
        return { interventions: snapshot.all ?? [] };
      }
      if (method === SESSION_RPC.interventions) {
        const p = payload as { groupId?: string; sessionId?: string } | null;
        snapshot.session?.calls?.push({
          groupId: p?.groupId ?? '',
          sessionId: p?.sessionId ?? '',
        });
        return {
          interventions:
            (p && typeof p.sessionId === 'string'
              ? snapshot.session?.byRemoteSessionId?.[p.sessionId]
              : undefined) ?? [],
        };
      }
      if (method === TASK_RPC.list) {
        // 阶段 3（submitted 补收）带 status:'submitted' 过滤；阶段 1.5（worker
        // 终态对账）全量拉取——按载荷分叉快照
        const p = payload as { status?: string } | null;
        return {
          tasks: p?.status === 'submitted' ? snapshot.submitted ?? [] : snapshot.tasks ?? [],
        };
      }
      throw new Error(`unexpected rpc method: ${method}`);
    }),
  } as unknown as HubClient;
}

/** S4 消费端口（阶段 1.5——settleDocked spy 断言面；selfNodeId 判向本机） */
function consumePorts(): { ports: WorkerTerminalConsumePorts; settleDocked: ReturnType<typeof vi.fn> } {
  const settleDocked = vi.fn();
  return {
    ports: {
      selfNodeId: () => SELF_NODE,
      settleDocked: (taskId: string, outcome: 'accepted' | 'rejected') => settleDocked(taskId, outcome),
    },
    settleDocked,
  };
}

/** delegation_milestone 结构化行（meta 断言载体——simhub 套件同款） */
function milestoneRows(): Array<{ task_id: string | null; meta: Record<string, unknown> }> {
  return (
    getDb()
      .prepare(`SELECT task_id, context_json FROM messages WHERE event_type = 'delegation_milestone'`)
      .all() as Array<{ task_id: string | null; context_json: string | null }>
  ).map((r) => ({
    task_id: r.task_id,
    meta: r.context_json === null ? {} : (JSON.parse(r.context_json) as Record<string, unknown>),
  }));
}

/** 幂等计数快照（里程碑 / human_requests / run 行三维） */
function snapshotCounts(): { milestones: number; humans: number; runs: number } {
  const db = getDb();
  return {
    milestones: milestoneRows().length,
    humans: (db.prepare(`SELECT COUNT(*) AS n FROM human_requests`).get() as { n: number }).n,
    runs: (db.prepare(`SELECT COUNT(*) AS n FROM task_runs`).get() as { n: number }).n,
  };
}

// ── 1) worker 断线期 answered → 补应用（S3 断言面）────────────────────────────

describe('1) worker 断线期 answered → 重连对账应用', () => {
  it('行 answered + answer_json/answered_by=remote:xxx + 注入【人工答复】+ 唤醒（S3 同款）', async () => {
    const { taskId } = seedWorkerTask();
    seedSessionLeader(execSessionId);
    const req = requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: 'A 还是 B？',
      taskId,
      runId: getActiveRun(taskId)!.id,
      optionsJson: JSON.stringify(['A', 'B']),
    });
    expect(getTask(taskId)!.status).toBe('waiting_human');

    // 断线形态：本地行 pending、hub 账本已 answered（答方=发起方节点）
    await reconcileOnReconnect({
      client: mkClient({
        all: [
          rec({
            interventionId: req.id,
            kind: 'question',
            status: 'answered',
            answer: { selected: ['A'], text: '就用 A' },
            answeredBy: 'node-leader',
            answeredAt: Date.now(),
          }),
        ],
      }),
      consumePorts: consumePorts().ports,
    });

    const row = getHumanRequest(req.id)!;
    expect(row.status).toBe('answered');
    expect(JSON.parse(row.answerJson!)).toEqual({ selected: ['A'], text: '就用 A' });
    expect(row.answeredByNodeId).toBe('remote:node-leader');
    expect(getTask(taskId)!.status).toBe('in_progress'); // 等人体恢复
    const sys = systemRows(execSessionId);
    expect(sys).toHaveLength(1);
    expect(sys[0]!.event_type).toBe('human_answer');
    expect(sys[0]!.body.startsWith('【人工答复】')).toBe(true);
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
    // Task 4（2026-12-10）：投递走 routeHumanAnswer——忙时排队 / 闲时派发取代
    // steer（载荷含会话与接待目标即可，分流本体由 router 侧既有测试覆盖）
    expect(routeHumanAnswerMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: execSessionId, assignmentId: 'inst-1' }),
    );
  });

  it('S8 补锁（S7 评审遗留）：worker answered 二次对账计数级幂等——systemRows 仍 1、routeHumanAnswer 仍 1 次', async () => {
    const { taskId } = seedWorkerTask();
    seedSessionLeader(execSessionId);
    const req = requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: 'A 还是 B？',
      taskId,
      runId: getActiveRun(taskId)!.id,
    });
    const deps = {
      client: mkClient({
        all: [
          rec({
            interventionId: req.id,
            kind: 'question',
            status: 'answered',
            answer: { text: '首答' },
            answeredBy: 'node-leader',
            answeredAt: Date.now(),
          }),
        ],
      }),
      consumePorts: consumePorts().ports,
    };
    await reconcileOnReconnect(deps);
    expect(systemRows(execSessionId)).toHaveLength(1);
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);

    // 同快照二次对账：行已非 pending → handleInterventionAnswered 静默丢弃——
    // 不二次注入【人工答复】、不二次唤醒（计数级断言，首答保留）
    await reconcileOnReconnect(deps);

    const row = getHumanRequest(req.id)!;
    expect(row.status).toBe('answered');
    expect(JSON.parse(row.answerJson!)).toEqual({ text: '首答' });
    expect(systemRows(execSessionId)).toHaveLength(1);
    expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
  });
});

// ── 2) 发起方断线期：pending 补镜像 / answered 镜像行收敛 ─────────────────────

describe('2) 发起方断线期 pending → 补镜像 + 里程碑', () => {
  it('镜像行落库（origin/remote 幂等键）+ human:changed inserted（Q4：零请求里程碑）；任务态不动', async () => {
    const originTaskId = seedOriginTask();

    await reconcileOnReconnect({
      client: mkClient({
        byTask: {
          [DELEGATION_ID]: [
            rec({ interventionId: 'iv-remote-1', kind: 'tool_gate', status: 'pending', title: '写授权：cargo build' }),
          ],
        },
      }),
      consumePorts: consumePorts().ports,
    });

    const mirror = findRemoteMirrorRequest(WORKER_NODE, 'iv-remote-1');
    expect(mirror).not.toBeNull();
    expect(mirror!.kind).toBe('tool_gate');
    expect(mirror!.status).toBe('pending');
    expect(mirror!.sessionId).toBe(originSessionId);
    expect(mirror!.taskId).toBe(originTaskId);
    expect(getTask(originTaskId)!.status).toBe('pending'); // 任务态不动（等待角标由镜像行派生）
    expect(humanEvents).toContainEqual({ sessionId: originSessionId, requestId: mirror!.id, kind: 'inserted' });
    expect(milestoneCount()).toBe(0); // Q4：pending 期恒零请求里程碑（留痕移到代答后）
  });

  it('answered 且本地镜像行 pending → tryAnswer 收敛（answered_by=remote:xxx）不注入不唤醒', async () => {
    const originTaskId = seedOriginTask();
    const mirror = insertHumanRequest({
      sessionId: originSessionId,
      taskId: originTaskId,
      kind: 'question',
      title: '确认方案',
      prompt: '继续吗',
      delegationId: DELEGATION_ID,
      originNodeId: WORKER_NODE,
      remoteId: 'iv-remote-2',
    });

    await reconcileOnReconnect({
      client: mkClient({
        byTask: {
          [DELEGATION_ID]: [
            rec({
              interventionId: 'iv-remote-2',
              kind: 'question',
              status: 'answered',
              answer: { text: '继续' },
              answeredBy: 'node-other-leader',
              answeredAt: Date.now(),
            }),
          ],
        },
      }),
      consumePorts: consumePorts().ports,
    });

    const after = getHumanRequest(mirror.id)!;
    expect(after.status).toBe('answered');
    expect(JSON.parse(after.answerJson!)).toEqual({ text: '继续' });
    expect(after.answeredByNodeId).toBe('remote:node-other-leader');
    expect(humanEvents).toContainEqual({ sessionId: originSessionId, requestId: mirror.id, kind: 'answered' });
    expect(systemRows(originSessionId)).toHaveLength(0); // 发起方不注入
    expect(routeHumanAnswerMock).not.toHaveBeenCalled(); // 不唤醒
    expect(milestoneCount()).toBe(0); // 收敛不打里程碑
  });
});

// ── 3) 幂等：二次对账零重复 ───────────────────────────────────────────────────

describe('3) 幂等：二次对账零重复', () => {
  it('同快照重跑：镜像行/里程碑计数不变；answered 首答保留', async () => {
    const originTaskId = seedOriginTask();
    const mirror = insertHumanRequest({
      sessionId: originSessionId,
      taskId: originTaskId,
      kind: 'question',
      title: '确认方案',
      prompt: '继续吗',
      delegationId: DELEGATION_ID,
      originNodeId: WORKER_NODE,
      remoteId: 'iv-dup-1',
    });
    const snapshot = {
      all: [] as InterventionRecord[],
      byTask: {
        [DELEGATION_ID]: [
          rec({ interventionId: 'iv-dup-2', kind: 'question', status: 'pending' }),
          rec({
            interventionId: 'iv-dup-1',
            kind: 'question',
            status: 'answered',
            answer: { text: '首答' },
            answeredBy: 'node-leader',
            answeredAt: Date.now(),
          }),
        ],
      },
    };
    const deps = { client: mkClient(snapshot), consumePorts: consumePorts().ports };
    await reconcileOnReconnect(deps);
    expect(milestoneCount()).toBe(0); // Q4：pending 补镜像恒零请求里程碑
    const answeredRow = getHumanRequest(mirror.id)!;
    expect(answeredRow.status).toBe('answered');

    await reconcileOnReconnect(deps);

    expect(milestoneCount()).toBe(0); // Q4：请求里程碑已移除，恒零
    expect(
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM human_requests WHERE origin_node_id = ?`)
        .get(WORKER_NODE),
    ).toEqual({ n: 2 }); // 镜像行不重复（收敛行 + 补镜像行各一）
    expect(JSON.parse(getHumanRequest(mirror.id)!.answerJson!)).toEqual({ text: '首答' }); // 首答保留
  });
});

// ── 4) submitted 漏事件补收（S5 键幂等）──────────────────────────────────────

describe('4) submitted 漏事件补收', () => {
  it('task.list 见 submitted 而本地非 submitted → run 懒建 + 行态直写 + acceptance 镜像行（remote_id 幂等键）', async () => {
    const originTaskId = seedOriginTask();
    const deps = {
      client: mkClient({
        submitted: [
          {
            taskId: DELEGATION_ID,
            workspaceName: 'Test',
            targetNodeId: WORKER_NODE,
            status: 'submitted',
            title: '外派任务',
            createdAt: Date.now() - 1000,
            updatedAt: Date.now(),
            runNo: 2,
          },
        ],
      }),
      consumePorts: consumePorts().ports,
    };
    await reconcileOnReconnect(deps);

    const t = getTask(originTaskId)!;
    expect(t.status).toBe('submitted');
    expect(t.currentRunId).not.toBeNull();
    const acc = findRemoteMirrorRequest(WORKER_NODE, `${DELEGATION_ID}#2`);
    expect(acc).not.toBeNull();
    expect(acc!.kind).toBe('acceptance');
    expect(milestoneCount()).toBe(1);

    // 二次对账：镜像行存在 → 整单跳过（零重复行/里程碑）
    await reconcileOnReconnect(deps);
    expect(milestoneCount()).toBe(1);
    expect(
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM human_requests WHERE kind = 'acceptance'`)
        .get(),
    ).toEqual({ n: 1 });
  });
});

// ── 5) 对账 RPC 失败不阻塞 ───────────────────────────────────────────────────

describe('5) 对账 RPC 失败容忍', () => {
  it('三阶段 RPC 全挂 → 不抛、本地零变更', async () => {
    const { taskId } = seedWorkerTask();
    const req = requestHuman({
      sessionId: execSessionId,
      kind: 'question',
      title: '确认方案',
      prompt: '继续吗',
      taskId,
      runId: getActiveRun(taskId)!.id,
    });

    await expect(
      reconcileOnReconnect({ client: mkClient({ fail: true }), consumePorts: consumePorts().ports }),
    ).resolves.toBeUndefined();

    expect(getHumanRequest(req.id)!.status).toBe('pending'); // 零变更（下次重连再对账）
    expect(systemRows(execSessionId)).toHaveLength(0);
    expect(milestoneCount()).toBe(0);
  });
});

// ── 6) findTaskByDelegationId 角色限定（S4 review Minor#1——S7 落地）─────────

describe('6) 自委派双行共存：worker 消费取 in、发起方镜像取 out', () => {
  it('handleTaskAccepted 落 in 行；handleTaskSubmittedMirror 落 out 行（互不串扰）', async () => {
    // 同 delegation_id 双行：'in' 承接行 + 'out' 镜像行（同节点自委派形态）
    const worker = insertTask({
      workspaceId: 'ws1',
      title: '承接行',
      creatorUserId: '@owner:home',
      assigneeAgentId: 'inst-1',
      status: 'assigned',
      executionSessionId: execSessionId,
      delegationId: DELEGATION_ID,
    });
    updateTask(worker.id, { delegationRole: 'in' });
    const origin = insertTask({
      workspaceId: 'ws1',
      title: '外派镜像行',
      creatorUserId: '@owner:home',
      status: 'pending',
      executionSessionId: originSessionId,
      delegationId: DELEGATION_ID,
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: SELF_NODE }, // 自委派：目标即本机
    });
    updateTask(origin.id, { delegationRole: 'out' });
    startRun(worker.id, { trigger: 'initial', executionSessionId: execSessionId });
    await submitRun(worker.id, { summary: '交付' });
    expect(getTask(worker.id)!.status).toBe('submitted');

    // worker 侧验收消费 → 'in' 行收口 completed；'out' 行不动
    await handleTaskAccepted({ taskId: DELEGATION_ID, runNo: 1 }, {
      selfNodeId: () => SELF_NODE,
      settleDocked: () => undefined,
    });
    expect(getTask(worker.id)!.status).toBe('completed');
    expect(getTask(origin.id)!.status).toBe('pending');

    // 发起方侧 submitted 镜像 → 'out' 行直写 submitted；'in' 行已终态不受影响
    handleTaskSubmittedMirror({ taskId: DELEGATION_ID, runNo: 1 });
    expect(getTask(origin.id)!.status).toBe('submitted');
    expect(getTask(worker.id)!.status).toBe('completed');
  });
});

// ── 7) worker 终态断线对账（S7 阶段 1.5）──────────────────────────────────────

describe('7) worker 终态断线对账（阶段 1.5）', () => {
  it('accepted-miss：断线期发起方验收（hub done）→ 重连收口 completed + 停靠出清', async () => {
    const { taskId } = seedWorkerTask();
    updateTask(taskId, { delegationRole: 'in' }); // classic lf 承接形
    await submitRun(taskId, { summary: '交付' });
    expect(getTask(taskId)!.status).toBe('submitted');

    const { ports, settleDocked } = consumePorts();
    await reconcileOnReconnect({
      client: mkClient({ tasks: [hubRec({ status: 'done', runNo: 1 })] }),
      consumePorts: ports,
    });

    const t = getTask(taskId)!;
    expect(t.status).toBe('completed');
    expect(t.acceptedAt).not.toBeNull();
    expect(listRuns(taskId).map((r) => r.status)).toEqual(['accepted']);
    // 提交时生成的 acceptance 请求随收口答复（remote:origin）
    const acceptance = getDb()
      .prepare(`SELECT status, answered_by_node_id FROM human_requests WHERE kind = 'acceptance' AND task_id = ?`)
      .get(taskId) as { status: string; answered_by_node_id: string | null };
    expect(acceptance.status).toBe('answered');
    expect(acceptance.answered_by_node_id).toBe('remote:origin');
    expect(settleDocked).toHaveBeenCalledWith(DELEGATION_ID, 'accepted');
    expect(milestoneRows().some((m) => m.meta['kind'] === 'accepted' && m.task_id === taskId)).toBe(true);
  });

  it('rejected-miss：hub running runNo=2 → 本地 run rejected + rework run 自动重驱（死锁解除）+ 降级理由', async () => {
    const { taskId } = seedWorkerTask(); // peer 承接形（role NULL + routing 指向本机）
    await submitRun(taskId, { summary: '首版交付' });
    expect(getTask(taskId)!.status).toBe('submitted');

    const { ports, settleDocked } = consumePorts();
    await reconcileOnReconnect({
      client: mkClient({ tasks: [hubRec({ status: 'running', runNo: 2 })] }),
      consumePorts: ports,
    });

    // rejectTask 复用 + rework run 自动重驱（P3 S6 打回闭环——阶段 1.5 经
    // handleTaskRejected 同函数天然继承）
    expect(getTask(taskId)!.status).toBe('in_progress'); // 返工已重驱（非 assigned 滞留）
    const runs = listRuns(taskId);
    expect(runs.map((r) => [r.runNo, r.status, r.trigger])).toEqual([
      [1, 'rejected', 'initial'],
      [2, 'running', 'rework'],
    ]);
    expect(runs[0]!.rejectReason).toBe('发起方已打回（断线补收，理由见发起方会话）');
    expect(settleDocked).toHaveBeenCalledWith(DELEGATION_ID, 'rejected');
    const ms = milestoneRows();
    expect(ms.some((m) => m.meta['kind'] === 'rejected' && m.task_id === taskId)).toBe(true);
    expect(ms.find((m) => m.meta['kind'] === 'rejected')!.meta['reason']).toBe(
      '发起方已打回（断线补收，理由见发起方会话）',
    );
    // 跨节点死锁解除的实证：返工通道复活由消费函数自动闭环——rework run#2 已建
    // 且对齐 hub run_no=2（本地 run 计数自治，不依赖对齐但此处自然一致）
    expect(getActiveRun(taskId)!.runNo).toBe(2);
    // 打回理由注入行照落（降级文案随返工回合进 agent 上下文）
    expect(ms.some((m) => m.meta['kind'] === 'rework_injected' && m.task_id === taskId)).toBe(true);
  });

  it('在途正常：hub running 且 runNo==本地活动 run → no-op（不误判打回）', async () => {
    const { taskId } = seedWorkerTask();
    await submitRun(taskId, { summary: '交付' });
    expect(getTask(taskId)!.status).toBe('submitted');

    const { ports, settleDocked } = consumePorts();
    await reconcileOnReconnect({
      client: mkClient({ tasks: [hubRec({ status: 'running', runNo: 1 })] }),
      consumePorts: ports,
    });

    expect(getTask(taskId)!.status).toBe('submitted'); // 在途回合不动
    expect(listRuns(taskId).map((r) => r.status)).toEqual(['submitted']);
    expect(settleDocked).not.toHaveBeenCalled();
    expect(milestoneRows()).toHaveLength(0);
  });

  it('幂等：二次对账零重复（计数级——里程碑/acceptance 行/run 行/settleDocked 均不变）', async () => {
    const { taskId } = seedWorkerTask();
    updateTask(taskId, { delegationRole: 'in' });
    await submitRun(taskId, { summary: '交付' });
    const { ports, settleDocked } = consumePorts();
    const deps = {
      client: mkClient({ tasks: [hubRec({ status: 'done' })] }),
      consumePorts: ports,
    };
    await reconcileOnReconnect(deps);
    expect(getTask(taskId)!.status).toBe('completed');
    expect(settleDocked).toHaveBeenCalledTimes(1);

    // 同快照二次对账：行已非 submitted → 枚举空，零重复写（计数级断言）
    const counts = snapshotCounts();
    await reconcileOnReconnect(deps);
    expect(snapshotCounts()).toEqual(counts);
    expect(settleDocked).toHaveBeenCalledTimes(1);
  });
});

// ── 8) A2 对账轮内缓存（F4 RPC 放大收敛）──────────────────────────────────────

describe('8) A2 对账轮内缓存：workstation 按 nodeId 轮内合并、不跨轮', () => {
  it('轮内同 nodeId 两条 pending 干预 → workstationOf 单次；第二轮新干预重查（计数递增）', async () => {
    seedOriginTask({ origin: 'peer_draft' });
    const snapshot = {
      byTask: {
        [DELEGATION_ID]: [
          rec({ interventionId: 'iv-ws-1', kind: 'question', status: 'pending' }),
          rec({ interventionId: 'iv-ws-2', kind: 'question', status: 'pending' }),
        ],
      },
    };
    const workstationOf = vi.fn(async () => 'peer-ws');
    const deps = {
      client: mkClient(snapshot),
      consumePorts: consumePorts().ports,
      mirrorPorts: { workstationOf },
    };

    await reconcileOnReconnect(deps);

    // 轮内缓存：两条镜像行共享一次组清单解析
    expect(workstationOf).toHaveBeenCalledTimes(1);
    for (const iv of ['iv-ws-1', 'iv-ws-2']) {
      const mirror = findRemoteMirrorRequest(WORKER_NODE, iv);
      expect(mirror).not.toBeNull();
      expect(JSON.parse(mirror!.payloadJson!)).toEqual({ remote: { workstation: 'peer-ws' } });
    }

    // 第二轮：快照新增一条 pending（新镜像行触发解析）——缓存不跨轮，重查
    snapshot.byTask[DELEGATION_ID]!.push(
      rec({ interventionId: 'iv-ws-3', kind: 'question', status: 'pending' }),
    );
    await reconcileOnReconnect(deps);
    expect(workstationOf).toHaveBeenCalledTimes(2);
    expect(findRemoteMirrorRequest(WORKER_NODE, 'iv-ws-3')).not.toBeNull();
  });

  it('阶段 2 同 delegation 双外派行 → task.interventions 按 delegation 合并单次拉取', async () => {
    seedOriginTask({ origin: 'peer_draft' });
    const second = insertTask({
      workspaceId: 'ws1',
      title: '外派任务重复行',
      creatorUserId: '@owner:home',
      status: 'pending',
      executionSessionId: originSessionId,
      delegationId: DELEGATION_ID,
      routing: { mode: 'node', groupId: 'g-1', targetNodeId: WORKER_NODE },
    });
    updateTask(second.id, { delegationRole: 'out' });

    const client = mkClient({
      byTask: {
        [DELEGATION_ID]: [
          rec({ interventionId: 'iv-merge-1', kind: 'question', status: 'pending' }),
        ],
      },
    });
    await reconcileOnReconnect({ client, consumePorts: consumePorts().ports });

    const requestMock = client.request as unknown as ReturnType<typeof vi.fn>;
    const perDelegationCalls = requestMock.mock.calls.filter(
      ([method, payload]) =>
        method === TASK_RPC.interventions &&
        typeof (payload as { taskId?: unknown } | null)?.taskId === 'string',
    );
    expect(perDelegationCalls).toHaveLength(1); // 双行共享单次 RPC（delegationId 分组合并）
    expect(findRemoteMirrorRequest(WORKER_NODE, 'iv-merge-1')).not.toBeNull();
  });
});

// ── 9) 阶段四：会话键镜像对账（远端会话步 2，设计 §6.4，任务 B4）──────────────
//
// 按绑定行（两种 origin）枚举：hub 仍 pending 的干预补镜像（UNIQUE 幂等）、
// 本地 pending 镜像行不在 hub 清单 → markExpired（对端已答 / 已超时——
// session.interventions 只回 pending）；gone / remoteSessionId null 的绑定行
// 不请求；单绑定 RPC 失败只 debug、不 expiry。

/** 种远端会话绑定行（挂在发起方跟踪会话上；nodeId = 执行节点） */
function seedRemoteBinding(opts?: {
  sessionId?: string;
  nodeId?: string | null;
  remoteSessionId?: string | null;
  gone?: boolean;
  origin?: 'delegation' | 'direct';
}): string {
  const sessionId = opts?.sessionId ?? originSessionId;
  insertRemoteBinding({
    sessionId,
    origin: opts?.origin ?? 'direct',
    nodeId: opts?.nodeId !== undefined ? opts.nodeId : WORKER_NODE,
    groupId: 'g-1',
    workspaceName: 'Test',
    remoteSessionId: opts?.remoteSessionId !== undefined ? opts.remoteSessionId : 'remote-s-1',
  });
  if (opts?.gone === true) {
    getDb()
      .prepare(`UPDATE session_remote_bindings SET gone = 1 WHERE session_id = ?`)
      .run(sessionId);
  }
  return sessionId;
}

/** 种本地会话键 pending 镜像行（挂在该绑定的本地会话上） */
function seedSessionMirrorRow(remoteSessionId: string, remoteId: string): string {
  return seedSessionMirrorRowOn(originSessionId, remoteSessionId, remoteId);
}

/** 种指定会话上的会话键 pending 镜像行（清算隔离用例的多绑定形态） */
function seedSessionMirrorRowOn(
  sessionId: string,
  remoteSessionId: string,
  remoteId: string,
): string {
  return insertHumanRequest({
    sessionId,
    taskId: null,
    kind: 'question',
    title: '会话键镜像',
    prompt: 'p',
    delegationId: null,
    originNodeId: WORKER_NODE,
    remoteId,
    remoteSessionRef: remoteSessionId,
  }).id;
}

describe('9) 阶段四：hub pending 干预 → 补镜像（幂等）', () => {
  it('session.interventions 返回 pending → 经 handleSessionInterventionMirror 落行 + 推送', async () => {
    seedRemoteBinding();
    await reconcileOnReconnect({
      client: mkClient({
        session: {
          byRemoteSessionId: {
            'remote-s-1': [
              rec({ interventionId: 'iv-s9-1', kind: 'question', status: 'pending' }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    });

    const mirror = findRemoteMirrorRequest(WORKER_NODE, 'iv-s9-1');
    expect(mirror).not.toBeNull();
    expect(mirror!.sessionId).toBe(originSessionId);
    expect(mirror!.delegationId).toBeNull();
    expect(mirror!.remoteSessionRef).toBe('remote-s-1');
    expect(mirror!.originNodeId).toBe(WORKER_NODE);
    expect(mirror!.status).toBe('pending');
    expect(humanEvents.some((e) => e.requestId === mirror!.id && e.kind === 'inserted')).toBe(true);
  });

  it('幂等：二次对账零重复（同 id 不重复落行）', async () => {
    seedRemoteBinding();
    const deps = {
      client: mkClient({
        session: {
          byRemoteSessionId: {
            'remote-s-1': [
              rec({ interventionId: 'iv-s9-idem', kind: 'question', status: 'pending' }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    };
    await reconcileOnReconnect(deps);
    await reconcileOnReconnect(deps);
    expect(findRemoteMirrorRequest(WORKER_NODE, 'iv-s9-idem')).not.toBeNull();
    expect(
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM human_requests WHERE remote_id = 'iv-s9-idem'`)
        .get() as { n: number },
    ).toEqual({ n: 1 });
    expect(
      humanEvents.filter((e) => e.kind === 'inserted' && e.sessionId === originSessionId),
    ).toHaveLength(1);
  });

  it('answered 记录不镜像（session.interventions 只回 pending——生产契约，防御过滤）', async () => {
    seedRemoteBinding();
    await reconcileOnReconnect({
      client: mkClient({
        session: {
          byRemoteSessionId: {
            'remote-s-1': [
              rec({
                interventionId: 'iv-s9-ans',
                kind: 'question',
                status: 'answered',
                answer: { text: 'A' },
              }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    });
    expect(findRemoteMirrorRequest(WORKER_NODE, 'iv-s9-ans')).toBeNull();
  });
});

describe('9b) 阶段四：本地 pending 镜像行不在 hub 清单 → markExpired', () => {
  it('hub 清单里没有的本地行 → expired；在清单里的保持 pending', async () => {
    seedRemoteBinding();
    const goneId = seedSessionMirrorRow('remote-s-1', 'iv-s9-gone');
    const keepId = seedSessionMirrorRow('remote-s-1', 'iv-s9-keep');
    await reconcileOnReconnect({
      client: mkClient({
        session: {
          byRemoteSessionId: {
            'remote-s-1': [
              rec({ interventionId: 'iv-s9-keep', kind: 'question', status: 'pending' }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    });

    expect(getHumanRequest(goneId)!.status).toBe('expired');
    expect(getHumanRequest(keepId)!.status).toBe('pending');
    // 过期清算同样推 human:changed（修复轮 1 Important）：翻 expired 的行推一条
    // { kind: 'expired' }（渲染层只靠推送重拉）；在清单里保持 pending 的行不推
    expect(humanEvents.filter((e) => e.kind === 'expired')).toEqual([
      { sessionId: originSessionId, requestId: goneId, kind: 'expired' },
    ]);
    expect(humanEvents.some((e) => e.requestId === keepId && e.kind === 'expired')).toBe(false);
  });

  it('清算按绑定行隔离：本地非镜像行（remoteSessionRef NULL）不动；别的绑定的镜像行只看自己清单', async () => {
    seedRemoteBinding({ remoteSessionId: 'remote-s-1' });
    const otherSessionId = insertSession({ workspaceId: 'ws1', title: '另一远端', kind: 'chat' }).id;
    seedRemoteBinding({ sessionId: otherSessionId, remoteSessionId: 'remote-s-2' });
    // 本地非镜像行（origin_node_id / remote_session_ref 双 NULL）——同会话有绑定也不清
    const localRowId = insertHumanRequest({
      sessionId: originSessionId,
      taskId: null,
      kind: 'question',
      title: '本地提问',
      prompt: 'p',
    }).id;
    const otherMirrorId = seedSessionMirrorRowOn(otherSessionId, 'remote-s-2', 'iv-other-1');
    await reconcileOnReconnect({
      client: mkClient({
        session: {
          byRemoteSessionId: {
            // remote-s-1 清单为空（该绑定下无 pending——只清它自己的镜像行）
            'remote-s-1': [],
            'remote-s-2': [
              rec({ interventionId: 'iv-other-1', kind: 'question', status: 'pending' }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    });

    expect(getHumanRequest(localRowId)!.status).toBe('pending');
    expect(getHumanRequest(otherMirrorId)!.status).toBe('pending');
  });
});

describe('9c) 阶段四：绑定行过滤（gone / remoteSessionId null 不请求）', () => {
  it('gone=true 与 remoteSessionId=null 的绑定行零请求；有效绑定行照常请求', async () => {
    seedRemoteBinding({ sessionId: originSessionId, remoteSessionId: 'remote-s-live' });
    const deadSessionId = insertSession({ workspaceId: 'ws1', title: '已结束', kind: 'chat' }).id;
    seedRemoteBinding({
      sessionId: deadSessionId,
      remoteSessionId: 'remote-s-dead',
      gone: true,
    });
    const orphanSessionId = insertSession({ workspaceId: 'ws1', title: '未定位', kind: 'chat' }).id;
    seedRemoteBinding({ sessionId: orphanSessionId, remoteSessionId: null });
    const calls: Array<{ groupId: string; sessionId: string }> = [];
    await reconcileOnReconnect({
      client: mkClient({
        session: {
          calls,
          byRemoteSessionId: {
            'remote-s-live': [
              rec({ interventionId: 'iv-s9-live', kind: 'question', status: 'pending' }),
            ],
          },
        },
      }),
      consumePorts: consumePorts().ports,
    });

    expect(calls).toEqual([{ groupId: 'g-1', sessionId: 'remote-s-live' }]);
    expect(findRemoteMirrorRequest(WORKER_NODE, 'iv-s9-live')).not.toBeNull();
  });

  it('RPC 失败 → 不抛、该绑定不清算本地行（下次重连再对账）', async () => {
    seedRemoteBinding();
    const keepId = seedSessionMirrorRow('remote-s-1', 'iv-s9-fail');
    await expect(
      reconcileOnReconnect({
        client: mkClient({ fail: true }),
        consumePorts: consumePorts().ports,
      }),
    ).resolves.toBeUndefined();
    expect(getHumanRequest(keepId)!.status).toBe('pending');
  });
});

describe('9d) 阶段四：自身版本预检（自身过旧时 session.* 一个都不发——D6 不变量）', () => {
  it('自身协议 1.15.0（不支持 minor 16）→ 阶段四零请求、零清算、跳过留痕 info（小修 C——写明自身版本与所需 minor）', async () => {
    seedRemoteBinding();
    const keepId = seedSessionMirrorRow('remote-s-1', 'iv-s9-old');
    m.selfProtoVer = '1.15.0';
    const infoSpy = vi.spyOn(logger, 'info');
    try {
      const calls: Array<{ groupId: string; sessionId: string }> = [];
      await reconcileOnReconnect({
        client: mkClient({ session: { calls, byRemoteSessionId: {} } }),
        consumePorts: consumePorts().ports,
      });

      expect(calls).toEqual([]);
      // 本地镜像行不清算（预检在枚举之前——整个阶段四跳过，清单拿不到）
      expect(getHumanRequest(keepId)!.status).toBe('pending');
      expect(humanEvents.some((e) => e.kind === 'expired')).toBe(false);
      // 跳过留痕 info（小修 C——生产日志级别是 info，窗口期不该静默无痕）：
      // 消息写明自身版本与所需 minor（排障一眼可判是 pin 没升）
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining('session.interventions'),
        expect.objectContaining({ ownProtoVer: '1.15.0', requiredMinor: 16 }),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe('9e) 阶段四：空 groupId 的绑定照常进对账（小修 E——hub 对 groupId 不校验也不消费）', () => {
  it("group_id = '' 的绑定行 → 仍发出一条 session.interventions（groupId 原样空串透传）", async () => {
    insertRemoteBinding({
      sessionId: originSessionId,
      origin: 'direct',
      nodeId: WORKER_NODE,
      groupId: '',
      workspaceName: 'Test',
      remoteSessionId: 'remote-s-empty-g',
    });
    const calls: Array<{ groupId: string; sessionId: string }> = [];
    await reconcileOnReconnect({
      client: mkClient({
        session: { calls, byRemoteSessionId: { 'remote-s-empty-g': [] } },
      }),
      consumePorts: consumePorts().ports,
    });

    // 绑定行的过滤只认 gone / remoteSessionId / nodeId——groupId 空串不剔除
    //（变异：把 b.groupId !== '' 过滤加回去 → 本用例红，calls 变空）
    expect(calls).toEqual([{ groupId: '', sessionId: 'remote-s-empty-g' }]);
  });
});
