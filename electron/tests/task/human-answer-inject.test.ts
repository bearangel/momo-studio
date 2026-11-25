// electron/tests/task/human-answer-inject.test.ts
//
// deliverHumanAnswer 载荷契约回归锁（2026-11-24 单回合响应 P1 Task 10）。
// 人工答复投递从「无条件 systemKickoff 唤醒新回合」改为注入分流：队长回合
// 存续时经 routeUserChat 既有分流（周期注入合批 / steer）进入当前回合；
// 回合已结束时回落 dispatchChatTask 开启下一周期新回合（既有语义）。
//
// 本文件只锁 deliverHumanAnswer 自身的两个事实（分流本体由
// router-steer / router-service / cycle-inject 既有测试覆盖，不重测）：
//   1) 队长在位（router 在位 + 会话有 leader）→ routeUserChat 被调用且
//      **不带 systemKickoff**（载荷含 sessionId / body / streamSessionId /
//      assignmentId=leader；sourceTaskId 不携带——周期注入分支保持可达）
//   2) 无 RouterService / 会话无 leader → 只落行不抛（错误路径专项）
//
// mock 边界（momo-test-rules #5，lifecycle-runs-human.test.ts 同款）：router /
// push 打桩（routeUserChat 仿真真实签名返回 Promise）；DB 真实
// （AP_USER_DATA_DIR 临时库，member 解析走真实 getSessionMembersInfo）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// router 边界打桩：getRouterService 单例换 mock；真实语义是 RouterService 未
// 启动时返回 null——经开关切换「mock router / null」两种形态（无 router 用例）
const { routeUserChatMock, pushSessionMessageMock, routerAvailability } = vi.hoisted(() => ({
  routeUserChatMock: vi.fn<(input: unknown) => Promise<void>>(),
  pushSessionMessageMock: vi.fn<(msg: unknown) => void>(),
  routerAvailability: { on: true },
}));
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: () => (routerAvailability.on ? { routeUserChat: routeUserChatMock } : null),
}));
// push 边界打桩：保真 spread 真实模块（其余导出原样），只替换推送函数供断言
vi.mock('../../src/main/agent/stream-relay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/stream-relay')>()),
  pushSessionMessage: (msg: unknown) => pushSessionMessageMock(msg),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { deliverHumanAnswer } from '../../src/main/task/human-answer-inject';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-human-answer-inject-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
  sessId = insertSession({ workspaceId: 'ws1', title: 'HITL', kind: 'chat' }).id;
  routerAvailability.on = true;
  routeUserChatMock.mockReset().mockResolvedValue(undefined);
  pushSessionMessageMock.mockClear();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 会话种一个 leader 成员（lifecycle-runs-human.test.ts 同款；assignee 即 leader） */
function seedSessionLeader(sessionId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, icon_emoji)
     VALUES ('def-1', 'Worker', 'worker', '1', 'p', 'm', '🤖')`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES ('inst-leader', 'ws1', 'def-1', '@inst-leader:s', 1)`,
  ).run();
  addSessionMember(sessionId, 'inst-leader', true);
}

/** 会话内 human_answer 系统行（落库断言载体） */
function humanAnswerRows(sessionId: string): Array<{
  sender: string;
  event_type: string;
  body: string;
  stream_session_id: string;
  context_json: string | null;
}> {
  return getDb()
    .prepare(
      `SELECT sender, event_type, body, stream_session_id, context_json FROM messages
       WHERE session_id = ? AND event_type = 'human_answer'`,
    )
    .all(sessionId) as Array<{
    sender: string;
    event_type: string;
    body: string;
    stream_session_id: string;
    context_json: string | null;
  }>;
}

describe('1) 队长在位：routeUserChat 注入分流载荷（不带 systemKickoff）', () => {
  it('落行 + push + routeUserChat({sessionId, body, streamSessionId})——systemKickoff / sourceTaskId 均不携带', () => {
    seedSessionLeader(sessId);

    expect(() => deliverHumanAnswer(sessId, '答复内容')).not.toThrow();

    // 落行 + 推送（三步链前两步语义不变）
    const rows = humanAnswerRows(sessId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.sender).toBe('system');
    expect(rows[0]!.body).toBe('答复内容');
    expect(rows[0]!.stream_session_id).toBeTruthy();
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);

    // Task 10 核心锁：不带 systemKickoff（分流交给 routeUserChat 既有分支——
    // 周期注入合批 / steer / 回落新回合；systemKickoff=true 会无条件开并行
    // ephemeral 回合撕裂在途队长流）
    expect(routeUserChatMock).toHaveBeenCalledTimes(1);
    const call = routeUserChatMock.mock.calls[0]![0] as {
      sessionId: string;
      assignmentId: string;
      body: string;
      streamSessionId?: string;
      sourceTaskId?: string | null;
      systemKickoff?: boolean;
    };
    expect(call.sessionId).toBe(sessId);
    expect(call.assignmentId).toBe('inst-leader');
    expect(call.body).toBe('答复内容');
    // 回合标识共享：消息行与投递载合同一 streamSessionId
    expect(call.streamSessionId).toBe(rows[0]!.stream_session_id);
    expect(call.systemKickoff).toBeUndefined();
    // 不携带 sourceTaskId：周期注入分支（!systemKickoff && sourceTaskId == null）
    // 对人工答复保持可达
    expect(call.sourceTaskId).toBeUndefined();
  });

  it('metaJson 透传 context_json（结构化元信息随行落库）', () => {
    seedSessionLeader(sessId);

    deliverHumanAnswer(sessId, '答复内容', JSON.stringify({ requestId: 'hr-1' }));

    const rows = humanAnswerRows(sessId);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.context_json!)).toEqual({ requestId: 'hr-1' });
  });
});

describe('2) 无 RouterService / 会话无队长：只落行不抛（错误路径专项）', () => {
  it('RouterService 未启动（getRouterService 返回 null）→ 行落库 + push、零 routeUserChat、不抛', () => {
    seedSessionLeader(sessId);
    routerAvailability.on = false;

    expect(() => deliverHumanAnswer(sessId, '答复')).not.toThrow();

    expect(humanAnswerRows(sessId)).toHaveLength(1);
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    expect(routeUserChatMock).not.toHaveBeenCalled();
  });

  it('会话无 leader 接待目标 → 行落库 + push、零 routeUserChat、不抛', () => {
    // 会话存在但无成员（resolveDeliveryTarget → null，warn 跳过不抛）
    expect(() => deliverHumanAnswer(sessId, '答复')).not.toThrow();

    expect(humanAnswerRows(sessId)).toHaveLength(1);
    expect(pushSessionMessageMock).toHaveBeenCalledTimes(1);
    expect(routeUserChatMock).not.toHaveBeenCalled();
  });
});
