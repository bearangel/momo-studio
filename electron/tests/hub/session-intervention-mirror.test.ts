// electron/tests/hub/session-intervention-mirror.test.ts
//
// 远端会话步 2 回归锁（设计 §6.2，任务 B4）：session.intervention 事件的主节点
// 镜像消费（handleSessionInterventionMirror）与 session.interventionAnswered 的
// 防御性收敛（handleSessionInterventionAnsweredMirror）：
//   1) 绑定行存在 → 落镜像人工请求行（字段逐一断言：delegationId null、
//      remoteSessionRef = 对端会话 id、originNodeId = 绑定 nodeId、remoteId =
//      interventionId）+ human:changed（kind='inserted'）推送
//   2) 载荷缺省字段：payloadJson / optionsJson / deadlineAt 落 SQL NULL（与任务键
//      镜像同形——不是字符串 "null"；载荷自带 remote 键被剥除）
//   3) 同一 interventionId 重复事件 → UNIQUE(origin_node_id, remote_id) 幂等，
//      只有一行（读侧判重守卫先行——零 warn；守卫缺失时 UNIQUE 冲突落 catch 的
//      warn，由 warn 锁把守）；同一 id 既有任务键镜像时以先落者为准（共用幂等键）
//   4) 绑定不存在（未知对端会话 id）→ 零行、不抛（logger.debug 收敛）
//   5) 绑定行缺 nodeId（步 1 回填窗口）→ 零行不抛（origin_node_id 不可空——
//      双 NULL 不幂等；nodeId 回填后由重连对账阶段四补镜像）
//   6) 异形载荷（intervention 缺字段 / kind 非法 / options 畸形）→ 零行、不抛
//   7) Answered 防御收敛：载荷带 sessionId → 绑定行反查本地镜像行仍 pending →
//      tryAnswer 落 answered + 推送；行不存在 / 已非 pending → 静默
//
// mock 边界（momo-test-rules #5）：只挂 human:changed sink spy；DB 真实
// （reconnect-reconcile.test.ts 同款 AP_USER_DATA_DIR 临时库）。载荷入参走
// handleSessionInterventionMirror 的 unknown 面——异形样本不需类型断言。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { logger } from '../../src/main/logger';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { insertRemoteBinding } from '../../src/main/storage/sessions/remote-bindings';
import {
  findRemoteMirrorRequest,
  insertHumanRequest,
  listPendingBySession,
} from '../../src/main/storage/tasks/human-requests-repo';
import { setHumanChangedSink, type HumanChangedEvent } from '../../src/main/task/lifecycle-runs';
import {
  handleSessionInterventionAnsweredMirror,
  handleSessionInterventionMirror,
} from '../../src/main/hub/session-intervention-mirror';
import type { InterventionRequest } from '../../src/main/hub/protocol';

const CHILD_NODE = 'node-child';
const REMOTE_SESSION = 'remote-s-mirror';
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-session-intervention-mirror-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let localSessionId = '';
const humanEvents: HumanChangedEvent[] = [];
const humanSinkSpy = (e: HumanChangedEvent): void => {
  humanEvents.push(e);
};

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  localSessionId = insertSession({ workspaceId: 'ws1', title: '远端', kind: 'chat' }).id;
  humanEvents.length = 0;
  setHumanChangedSink(humanSinkSpy);
});

afterEach(() => {
  setHumanChangedSink(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 种绑定行（direct 形——步 3 直建；delegation 形字段同构） */
function seedBinding(overrides?: { nodeId?: string | null; remoteSessionId?: string }): void {
  insertRemoteBinding({
    sessionId: localSessionId,
    origin: 'direct',
    nodeId: overrides?.nodeId !== undefined ? overrides.nodeId : CHILD_NODE,
    groupId: 'g-1',
    workspaceName: 'Test',
    remoteSessionId: overrides?.remoteSessionId ?? REMOTE_SESSION,
  });
}

/** 会话键干预载荷（hub session.intervene 登记行的镜像投影） */
function interventionPayload(
  overrides?: Partial<InterventionRequest>,
): { sessionId: string; intervention: InterventionRequest } {
  return {
    sessionId: REMOTE_SESSION,
    intervention: {
      interventionId: 'iv-mirror-1',
      runNo: 1,
      kind: 'question',
      title: '确认方案',
      prompt: 'A 还是 B？',
      ...overrides,
    },
  };
}

// ── 1) 绑定行存在 → 落镜像行 + 推送 ──────────────────────────────────────────

describe('1) session.intervention → 绑定行存在 → 镜像落卡', () => {
  it('字段逐一断言：delegationId null / remoteSessionRef = 对端会话 id / originNodeId = 绑定 nodeId / remoteId = interventionId', async () => {
    seedBinding();
    await handleSessionInterventionMirror(interventionPayload());

    const rows = listPendingBySession(localSessionId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(row.delegationId).toBeNull();
    expect(row.remoteSessionRef).toBe(REMOTE_SESSION);
    expect(row.originNodeId).toBe(CHILD_NODE);
    expect(row.remoteId).toBe('iv-mirror-1');
    expect(row.kind).toBe('question');
    expect(row.title).toBe('确认方案');
    expect(row.prompt).toBe('A 还是 B？');
    expect(row.status).toBe('pending');
    expect(findRemoteMirrorRequest(CHILD_NODE, 'iv-mirror-1')!.id).toBe(row.id);
    expect(humanEvents).toEqual([
      { sessionId: localSessionId, requestId: row.id, kind: 'inserted' },
    ]);
  });

  it('payload / options / deadlineAt 透传（payloadJson 还原为载荷对象）', async () => {
    seedBinding();
    const deadline = Date.now() + 60_000;
    await handleSessionInterventionMirror(
      interventionPayload({
        kind: 'tool_gate',
        payload: { tool: 'bash', command: 'echo hi' },
        options: [{ id: 'a', label: 'A', description: '选 A' }],
        deadlineAt: deadline,
      }),
    );

    const row = listPendingBySession(localSessionId)[0]!;
    expect(row.kind).toBe('tool_gate');
    expect(JSON.parse(row.payloadJson!)).toEqual({ tool: 'bash', command: 'echo hi' });
    expect(JSON.parse(row.optionsJson!)).toEqual([{ id: 'a', label: 'A', description: '选 A' }]);
    expect(row.deadlineAt).toBe(deadline);
  });

  it('载荷缺省字段：payloadJson / optionsJson / deadlineAt 落 SQL NULL（与任务键镜像同形——不是字符串 "null"）', async () => {
    seedBinding();
    await handleSessionInterventionMirror(interventionPayload());

    const row = listPendingBySession(localSessionId)[0]!;
    expect(row.payloadJson).toBeNull();
    expect(row.optionsJson).toBeNull();
    expect(row.deadlineAt).toBeNull();
  });

  it('载荷自带 remote 键 → 落库剥离（不留执行方伪造面——任务键 withRemoteSegment 同款语义），其余键照常透传', async () => {
    seedBinding();
    await handleSessionInterventionMirror(
      interventionPayload({
        kind: 'tool_gate',
        payload: {
          tool: 'bash',
          command: 'echo hi',
          remote: { workstation: CHILD_NODE, truncated: true },
        },
      }),
    );

    const row = listPendingBySession(localSessionId)[0]!;
    expect(JSON.parse(row.payloadJson!)).toEqual({ tool: 'bash', command: 'echo hi' });
  });
});

// ── 2) 幂等：同一 id 重复事件 → 只有一行 ─────────────────────────────────────

describe('2) 同一 interventionId 重复事件 → UNIQUE 幂等只有一行', () => {
  it('二次消费零重复行、零重复推送、零 warn（读侧判重守卫先行——守卫缺失时 UNIQUE 冲突落 catch 的 warn）', async () => {
    seedBinding();
    const warnSpy = vi.spyOn(logger, 'warn');
    try {
      await handleSessionInterventionMirror(interventionPayload());
      await handleSessionInterventionMirror(interventionPayload());

      expect(listPendingBySession(localSessionId)).toHaveLength(1);
      expect(humanEvents).toHaveLength(1);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      // 恢复必须在 finally（小修 F）——断言先红时 mockRestore 不执行，本用例的 spy
      // 会漏到同一 worker 里后面的用例（别人的 warn 计数被它污染）
      warnSpy.mockRestore();
    }
  });

  it('同一 id 既有任务键镜像时以先落者为准（共用幂等键）', async () => {
    seedBinding();
    // 先落的「任务键镜像」（同 originNodeId + remoteId）
    insertHumanRequest({
      sessionId: localSessionId,
      taskId: null,
      kind: 'question',
      title: '先落的任务键镜像',
      prompt: 'x',
      delegationId: 'dl-1',
      originNodeId: CHILD_NODE,
      remoteId: 'iv-mirror-1',
    });
    await handleSessionInterventionMirror(interventionPayload());

    const rows = listPendingBySession(localSessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title).toBe('先落的任务键镜像');
    expect(rows[0]!.delegationId).toBe('dl-1');
    expect(rows[0]!.remoteSessionRef).toBeNull();
  });
});

// ── 3) 绑定不存在 / 缺 nodeId / 异形载荷 → 零行、不抛 ────────────────────────

describe('3) 绑定不存在 → 零行、不抛（logger.debug 收敛）', () => {
  it('未知对端会话 id', async () => {
    await handleSessionInterventionMirror(interventionPayload());
    expect(listPendingBySession(localSessionId)).toHaveLength(0);
    expect(humanEvents).toHaveLength(0);
  });
});

describe('3b) 绑定行缺 nodeId（步 1 回填窗口）→ 零行、不抛', () => {
  it('origin_node_id 不可空（双 NULL 不幂等）——跳过镜像，待重连对账补', async () => {
    seedBinding({ nodeId: null });
    await handleSessionInterventionMirror(interventionPayload());
    expect(listPendingBySession(localSessionId)).toHaveLength(0);
    expect(humanEvents).toHaveLength(0);
  });
});

describe('3c) 异形载荷 → 零行、不抛（载荷面 unknown——异形样本直传）', () => {
  it('intervention 缺 interventionId / kind 非法 / title 非字符串', async () => {
    seedBinding();
    await handleSessionInterventionMirror({ sessionId: REMOTE_SESSION, intervention: {} });
    await handleSessionInterventionMirror({
      sessionId: REMOTE_SESSION,
      intervention: { interventionId: 'iv-x', runNo: 1, kind: 'acceptance', title: 't', prompt: 'p' },
    });
    await handleSessionInterventionMirror({
      sessionId: REMOTE_SESSION,
      intervention: { interventionId: 'iv-y', runNo: 1, kind: 'question', title: 42, prompt: 'p' },
    });
    expect(listPendingBySession(localSessionId)).toHaveLength(0);
  });

  it('options 畸形（条目缺 id）→ 整包丢弃', async () => {
    seedBinding();
    await handleSessionInterventionMirror({
      sessionId: REMOTE_SESSION,
      intervention: {
        interventionId: 'iv-opt',
        runNo: 1,
        kind: 'question',
        title: 't',
        prompt: 'p',
        options: [{ label: '缺 id' }],
      },
    });
    expect(listPendingBySession(localSessionId)).toHaveLength(0);
  });

  it('载荷不是对象 / sessionId 缺失 / intervention 缺失 → 零行、不抛', async () => {
    seedBinding();
    await handleSessionInterventionMirror(null);
    await handleSessionInterventionMirror('nope');
    await handleSessionInterventionMirror({ intervention: interventionPayload().intervention });
    expect(listPendingBySession(localSessionId)).toHaveLength(0);
  });
});

// ── 4) Answered 防御收敛（设计 §6.2「今天不会发生」）─────────────────────────

describe('4) session.interventionAnswered 防御收敛', () => {
  it('载荷带 sessionId → 本地镜像行仍 pending → tryAnswer 落 answered + 推送', () => {
    seedBinding();
    handleSessionInterventionMirror(interventionPayload());
    const mirror = listPendingBySession(localSessionId)[0]!;
    humanEvents.length = 0;

    handleSessionInterventionAnsweredMirror({
      sessionId: REMOTE_SESSION,
      interventionId: 'iv-mirror-1',
      answer: { text: '就用 A', scope: 'session' },
      answeredBy: CHILD_NODE,
    });

    expect(listPendingBySession(localSessionId)).toHaveLength(0); // 已非 pending
    expect(humanEvents).toEqual([
      { sessionId: localSessionId, requestId: mirror.id, kind: 'answered' },
    ]);
  });

  it('行已非 pending / 行不存在 / 无 sessionId → 静默零动作', () => {
    seedBinding();
    handleSessionInterventionMirror(interventionPayload());
    const mirror = listPendingBySession(localSessionId)[0]!;
    handleSessionInterventionAnsweredMirror({
      sessionId: REMOTE_SESSION,
      interventionId: 'iv-mirror-1',
      answer: {},
      answeredBy: CHILD_NODE,
    });
    // 已收敛（answered）——二次防御事件零动作
    humanEvents.length = 0;
    handleSessionInterventionAnsweredMirror({
      sessionId: REMOTE_SESSION,
      interventionId: 'iv-mirror-1',
      answer: {},
      answeredBy: CHILD_NODE,
    });
    expect(humanEvents).toHaveLength(0);
    expect(mirror.id).toBeDefined();

    humanEvents.length = 0;
    handleSessionInterventionAnsweredMirror({
      sessionId: REMOTE_SESSION,
      interventionId: 'iv-unknown',
      answer: {},
    });
    handleSessionInterventionAnsweredMirror({ interventionId: 'iv-z', answer: {} });
    handleSessionInterventionAnsweredMirror(null);
    expect(humanEvents).toHaveLength(0);
  });
});
