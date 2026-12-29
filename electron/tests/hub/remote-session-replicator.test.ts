// electron/tests/hub/remote-session-replicator.test.ts
//
// 远端事件复制器（远端会话 · 步 1 任务 7）行为锁：真库（迁移链 + 仓库直连）做端口，
// 覆盖建行 / 幂等 / 续投 / 状态单向 / remoteSeq 单调 / 无条件覆盖镜像标记 /
// 主节点自己的 owner 行不动 / 时间钳制与首次同步例外 / 首次同步旧指令去重 /
// 缺头事件防御 / maxSeq / 发送者映射。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runMigrations, closeDb } from '../../src/main/storage/db';
import { createWorkspace } from '../../src/main/workspace/crud';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  insertMessage,
  updateMessageStatus,
  getMessage,
  maxMessageCreatedAt,
  maxReplicatedMessageCreatedAt,
  hasSystemRowEndingWith,
} from '../../src/main/storage/messages/repo';
import {
  insertEvent,
  nextSeqForMessage,
  listEventsByMessage,
  lastRemoteSeqOf,
} from '../../src/main/storage/messages/events-repo';
import {
  insertRemoteBinding,
  type RemoteBindingRow,
} from '../../src/main/storage/sessions/remote-bindings';
import {
  replicateEvents,
  remoteSenderOf,
  REMOTE_STREAM_PREFIX,
  REMOTE_LEADER_HINT_PREFIX,
  type ReplicatorPorts,
  type ReplicateOptions,
} from '../../src/main/hub/remote-session-replicator';
import type {
  SessionEventsRes,
  SessionEventWire,
  SessionMessageHead,
} from '../../src/main/hub/session-wire';

const tmpRoot = path.join(os.tmpdir(), `momo-remote-repl-${Date.now()}-${process.pid}`);
let wsId = '';
let sessionId = '';
let binding: RemoteBindingRow;

beforeEach(async () => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const ws = await createWorkspace({ name: 'WS', directoryPath: path.join(tmpRoot, 'ws') }, 'owner');
  wsId = ws.id;
  sessionId = insertSession({ workspaceId: wsId, title: '远端会话' }).id;
  binding = insertRemoteBinding({
    sessionId,
    origin: 'delegation',
    nodeId: 'node-a',
    groupId: 'g-1',
    workspaceName: 'WS',
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function makePorts(): ReplicatorPorts {
  return {
    getMessage,
    insertMessage,
    updateMessageStatus,
    appendEvent: (evt) => {
      insertEvent({
        messageId: evt.messageId,
        seq: nextSeqForMessage(evt.messageId),
        eventType: evt.eventType,
        payload: evt.payload,
      });
    },
    lastRemoteSeqOf,
    maxMessageCreatedAt,
    maxReplicatedCreatedAt: maxReplicatedMessageCreatedAt,
    hasSystemRowEndingWith,
    workspaceIdOfSession: (sid) => (sid === sessionId ? wsId : null),
  };
}

const NOT_FIRST: ReplicateOptions = { firstSync: false };
const FIRST: ReplicateOptions = { firstSync: true };

function agentHead(extra: Partial<SessionMessageHead> = {}): SessionMessageHead {
  return {
    id: 'm-agent',
    sender: 'agent-1',
    senderSlug: 'coder',
    senderName: 'Coder',
    source: 'local',
    status: 'streaming',
    body: '',
    createdAt: 1000,
    ...extra,
  };
}

function ownerHead(extra: Partial<SessionMessageHead> = {}): SessionMessageHead {
  return {
    id: 'm-owner',
    sender: 'owner',
    source: 'hub',
    status: 'done',
    body: '对端文本',
    createdAt: 2000,
    ...extra,
  };
}

function evt(
  seq: number,
  messageId: string,
  eventType: string,
  payload: Record<string, unknown> = {},
): SessionEventWire {
  return { seq, messageId, eventType, payload, createdAt: seq * 10 };
}

function page(extra: Partial<SessionEventsRes> = {}): SessionEventsRes {
  return { events: [], messages: [], agents: [], hasMore: false, pageMaxSeq: 0, ...extra };
}

describe('remoteSenderOf 发送者映射（设计附录 B3）', () => {
  it('agent 带 senderSlug → remote-agent:<slug>', () => {
    expect(remoteSenderOf(agentHead(), 'node-a')).toBe('remote-agent:coder');
  });

  it('agent 只有 senderName → 用它', () => {
    const head = agentHead();
    delete head.senderSlug;
    head.senderName = '老码';
    expect(remoteSenderOf(head, 'node-a')).toBe('remote-agent:老码');
  });

  it('agent 既无 slug 也无 name → remote-agent:unknown', () => {
    const head = agentHead();
    delete head.senderSlug;
    delete head.senderName;
    expect(remoteSenderOf(head, 'node-a')).toBe('remote-agent:unknown');
  });

  it("owner + source:'hub' → owner（含主节点自己发的）", () => {
    expect(remoteSenderOf(ownerHead(), 'node-a')).toBe('owner');
  });

  it('owner + 其它来源（子节点本机输入）→ remote-operator:<nodeId>', () => {
    expect(remoteSenderOf(ownerHead({ source: 'local' }), 'node-a')).toBe('remote-operator:node-a');
    expect(remoteSenderOf(ownerHead({ source: 'matrix' }), 'node-a')).toBe('remote-operator:node-a');
  });

  it('owner + source 缺键 → 按非 hub 处理', () => {
    const head = {
      id: 'm-x',
      sender: 'owner',
      status: 'done',
      body: '',
      createdAt: 1,
    } as SessionMessageHead;
    expect(remoteSenderOf(head, 'node-a')).toBe('remote-operator:node-a');
  });

  it("owner + nodeId 为 null → remote-operator:unknown", () => {
    expect(remoteSenderOf(ownerHead({ source: 'local' }), null)).toBe('remote-operator:unknown');
  });

  it('system → system', () => {
    expect(remoteSenderOf(ownerHead({ sender: 'system', source: 'local' }), 'node-a')).toBe('system');
  });
});

describe('建行与事件原样落库', () => {
  it('一页两条消息：agent 流式事件 + owner 终态直落行 → 两行与四条事件', () => {
    const ports = makePorts();
    const res = replicateEvents(
      binding,
      page({
        events: [
          evt(1, 'm-agent', 'thinking_delta', { delta: '想' }),
          evt(2, 'm-agent', 'text_delta', { delta: '你好' }),
          evt(3, 'm-agent', 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
          evt(4, 'm-agent', 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
          evt(5, 'm-owner', 'direct_body', { body: '对端文本' }),
        ],
        messages: [agentHead(), ownerHead()],
      }),
      NOT_FIRST,
      ports,
    );

    const agentRow = getMessage('m-agent')!;
    expect(agentRow.id).toBe('m-agent');
    expect(agentRow.source).toBe('hub');
    expect(agentRow.streamSessionId).toBe(`${REMOTE_STREAM_PREFIX}m-agent`);
    expect(agentRow.streamSessionId).toBe('s-remote-m-agent');
    expect(agentRow.parentStreamSessionId).toBeNull();
    expect(agentRow.workspaceId).toBe(wsId);
    expect(agentRow.sender).toBe('remote-agent:coder');
    expect(agentRow.status).toBe('streaming');
    expect(agentRow.body).toBe('');

    const ownerRow = getMessage('m-owner')!;
    expect(ownerRow.sender).toBe('owner');
    expect(ownerRow.status).toBe('done');
    expect(ownerRow.body).toBe('对端文本');
    expect(ownerRow.source).toBe('hub');
    expect(ownerRow.streamSessionId).toBe('s-remote-m-owner');

    const agentEvents = listEventsByMessage('m-agent');
    expect(agentEvents.map((e) => e.eventType)).toEqual([
      'thinking_delta',
      'text_delta',
      'tool_call_start',
      'tool_call_result',
    ]);
    expect(agentEvents.map((e) => e.seq)).toEqual([0, 1, 2, 3]);
    expect(agentEvents.map((e) => e.payload.remoteSeq)).toEqual([1, 2, 3, 4]);
    for (const e of agentEvents) expect(e.payload.mirror).toBe(true);
    expect(agentEvents[0]?.payload.delta).toBe('想');
    expect(agentEvents[1]?.payload.delta).toBe('你好');
    expect(agentEvents[2]?.payload.toolName).toBe('bash');
    expect(agentEvents[2]?.payload.args).toEqual({ command: 'ls' });
    expect(agentEvents[3]?.payload.result).toBe('ok');
    expect(agentEvents[3]?.payload.success).toBe(true);

    // direct_body 事件不落
    expect(listEventsByMessage('m-owner')).toEqual([]);

    expect(res.maxSeq).toBe(5);
    expect(res.touchedMessageIds).toEqual(['m-agent', 'm-owner']);
  });

  it('幂等：同一页投两次 → 行数、事件数、maxSeq 不变，第二次 touched 为空', () => {
    const ports = makePorts();
    const p = page({
      events: [
        evt(1, 'm-agent', 'text_delta', { delta: '你好' }),
        evt(2, 'm-owner', 'direct_body', { body: '对端文本' }),
      ],
      messages: [agentHead(), ownerHead()],
    });
    const first = replicateEvents(binding, p, NOT_FIRST, ports);
    expect(first.touchedMessageIds).toEqual(['m-agent', 'm-owner']);

    const second = replicateEvents(binding, p, NOT_FIRST, ports);
    expect(second.maxSeq).toBe(first.maxSeq);
    expect(second.touchedMessageIds).toEqual([]);

    expect(getMessage('m-agent')!.status).toBe('streaming');
    expect(getMessage('m-owner')!.body).toBe('对端文本');
    expect(listEventsByMessage('m-agent')).toHaveLength(1);
    expect(listEventsByMessage('m-owner')).toHaveLength(0);
  });

  it('续投：后一页带终态头与 final 事件 → 行终态、正文写上、final 落上', () => {
    const ports = makePorts();
    replicateEvents(
      binding,
      page({
        events: [evt(1, 'm-agent', 'text_delta', { delta: '你' })],
        messages: [agentHead()],
      }),
      NOT_FIRST,
      ports,
    );
    const res = replicateEvents(
      binding,
      page({
        events: [evt(2, 'm-agent', 'final', { status: 'done', body: '全文' })],
        messages: [agentHead({ status: 'done', body: '全文' })],
      }),
      NOT_FIRST,
      ports,
    );

    const row = getMessage('m-agent')!;
    expect(row.status).toBe('done');
    expect(row.body).toBe('全文');
    const events = listEventsByMessage('m-agent');
    expect(events.map((e) => e.eventType)).toEqual(['text_delta', 'final']);
    expect(events[1]?.payload).toMatchObject({ status: 'done', body: '全文', mirror: true, remoteSeq: 2 });
    expect(res.touchedMessageIds).toContain('m-agent');
  });
});

describe('status 只朝终态走', () => {
  it('done 之后再投 streaming 头 → 仍是 done、body 不变', () => {
    const ports = makePorts();
    replicateEvents(
      binding,
      page({ messages: [agentHead({ status: 'done', body: '完成' })] }),
      NOT_FIRST,
      ports,
    );
    const res = replicateEvents(
      binding,
      page({ messages: [agentHead({ status: 'streaming', body: '' })] }),
      NOT_FIRST,
      ports,
    );
    const row = getMessage('m-agent')!;
    expect(row.status).toBe('done');
    expect(row.body).toBe('完成');
    expect(res.touchedMessageIds).toEqual([]);
  });

  it('failed 的头照常落（错误在 final 事件里）；之后 streaming 头不再翻回', () => {
    const ports = makePorts();
    replicateEvents(binding, page({ messages: [agentHead()] }), NOT_FIRST, ports);
    const res = replicateEvents(
      binding,
      page({
        events: [evt(2, 'm-agent', 'final', { status: 'failed', error: 'boom' })],
        messages: [agentHead({ status: 'failed', body: '失败' })],
      }),
      NOT_FIRST,
      ports,
    );
    let row = getMessage('m-agent')!;
    expect(row.status).toBe('failed');
    expect(row.body).toBe('失败');
    const finalEvt = listEventsByMessage('m-agent').find((e) => e.eventType === 'final');
    expect(finalEvt?.payload).toMatchObject({ status: 'failed', error: 'boom', mirror: true });
    expect(res.touchedMessageIds).toContain('m-agent');

    replicateEvents(
      binding,
      page({ messages: [agentHead({ status: 'streaming', body: '' })] }),
      NOT_FIRST,
      ports,
    );
    row = getMessage('m-agent')!;
    expect(row.status).toBe('failed');
    expect(row.body).toBe('失败');
  });
});

describe('remoteSeq 单调与镜像标记无条件覆盖', () => {
  it('对端补发 remoteSeq 更小的事件（同一条消息）→ 不落', () => {
    const ports = makePorts();
    replicateEvents(
      binding,
      page({
        events: [evt(5, 'm-agent', 'text_delta', { delta: '晚段' })],
        messages: [agentHead()],
      }),
      NOT_FIRST,
      ports,
    );
    const res = replicateEvents(
      binding,
      page({
        events: [evt(3, 'm-agent', 'text_delta', { delta: '早段' })],
        messages: [agentHead()],
      }),
      NOT_FIRST,
      ports,
    );
    const events = listEventsByMessage('m-agent');
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.remoteSeq).toBe(5);
    expect(res.touchedMessageIds).toEqual([]);
  });

  it('线上载荷自带 mirror:false 与伪造 remoteSeq → 落库仍是 mirror:true 与对端 seq', () => {
    const ports = makePorts();
    replicateEvents(
      binding,
      page({
        events: [evt(7, 'm-agent', 'text_delta', { delta: 'x', mirror: false, remoteSeq: 999 })],
        messages: [agentHead()],
      }),
      NOT_FIRST,
      ports,
    );
    const events = listEventsByMessage('m-agent');
    expect(events).toHaveLength(1);
    expect(events[0]?.payload.mirror).toBe(true);
    expect(events[0]?.payload.remoteSeq).toBe(7);
    expect(events[0]?.payload.delta).toBe('x');
  });
});

describe('主节点自己写的 owner 行不动', () => {
  it("本地已有 owner 行（source:'local'）→ 不重建、body 与 createdAt 不变，steer 事件照常落并带 mirror", () => {
    const ports = makePorts();
    const own = insertMessage({
      id: 'c-own',
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '原文本',
      status: 'done',
      source: 'local',
      createdAt: 500,
    });
    const res = replicateEvents(
      binding,
      page({
        events: [evt(9, 'c-own', 'steer', { body: '插一句' })],
        messages: [ownerHead({ id: 'c-own', body: '对端文本', createdAt: 900 })],
      }),
      NOT_FIRST,
      ports,
    );

    const row = getMessage('c-own')!;
    expect(row.body).toBe('原文本');
    expect(row.sender).toBe('owner');
    expect(row.source).toBe('local');
    expect(row.createdAt).toBe(own.createdAt);
    const events = listEventsByMessage('c-own');
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe('steer');
    expect(events[0]?.payload).toMatchObject({ body: '插一句', mirror: true, remoteSeq: 9 });
    expect(res.touchedMessageIds).toEqual(['c-own']);
  });
});

describe('时间规则', () => {
  it('firstSync:true → 不钳制，createdAt 等于头里的对端时间（即使本地有更晚的行）', () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '本地系统卡',
      createdAt: 5000,
    });
    replicateEvents(
      binding,
      page({
        messages: [
          ownerHead({ id: 'm-old', sender: 'owner', source: 'local', body: '旧', createdAt: 1000 }),
          ownerHead({ id: 'm-old-2', sender: 'owner', source: 'local', body: '旧2', createdAt: 1200 }),
        ],
      }),
      FIRST,
      ports,
    );
    expect(getMessage('m-old')!.createdAt).toBe(1000);
    expect(getMessage('m-old-2')!.createdAt).toBe(1200);
  });

  it('firstSync:false → 不晚于本地最大值的钳为最大值 + 1 且同轮严格递增；更晚的取对端时间；按头 createdAt 升序处理', () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '本地系统卡',
      createdAt: 2000,
    });
    const make = (id: string, createdAt: number): SessionMessageHead =>
      ownerHead({ id, sender: 'owner', source: 'local', body: id, createdAt });
    replicateEvents(
      binding,
      page({
        // 故意乱序：实现须按 createdAt 升序建行
        messages: [make('m-c', 5000), make('m-a', 1500), make('m-b', 1600), make('m-d', 3000)],
      }),
      NOT_FIRST,
      ports,
    );
    expect(getMessage('m-a')!.createdAt).toBe(2001);
    expect(getMessage('m-b')!.createdAt).toBe(2002);
    expect(getMessage('m-d')!.createdAt).toBe(3000);
    expect(getMessage('m-c')!.createdAt).toBe(5000);
  });

  it('firstSync:false 且会话原本为空 → 对端时间更晚，取对端时间', () => {
    const ports = makePorts();
    replicateEvents(
      binding,
      page({ messages: [agentHead({ id: 'm-empty', createdAt: 1234 })] }),
      NOT_FIRST,
      ports,
    );
    expect(getMessage('m-empty')!.createdAt).toBe(1234);
  });
});

describe('时钟偏移校正（设计附录 C）', () => {
  // 对端时钟比本机快 77_307 ms（线上实录量级）；A 是本机时间帧的基准毫秒
  const SKEW = 77_307;
  const A = 1_000_000;

  it('对端快 77307 ms · 首次同步：三个终态头换算回本机帧，里程碑行落在回复与验收之间', () => {
    const ports = makePorts();
    // 本机里程碑行（回执行）：换算前对端原始时间会把回复排到它之后，换算后各归其位
    const milestone = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '里程碑',
      createdAt: A + 69_000,
    });
    replicateEvents(
      binding,
      page({
        messages: [
          agentHead({ id: 'm-start', status: 'done', body: '任务启动', createdAt: A + SKEW }),
          agentHead({ id: 'm-reply', status: 'done', body: '回复', createdAt: A + SKEW }),
          ownerHead({
            id: 'm-accept',
            sender: 'system',
            body: '验收通过',
            createdAt: A + 93_000 + SKEW,
          }),
        ],
      }),
      { firstSync: true, peerOffsetMs: SKEW },
      ports,
    );
    expect(getMessage('m-start')!.createdAt).toBe(A);
    expect(getMessage('m-reply')!.createdAt).toBe(A);
    expect(getMessage('m-accept')!.createdAt).toBe(A + 93_000);
    // 里程碑落在回复与验收之间（A < A + 69_000 < A + 93_000，用真实行断言）
    expect(getMessage('m-reply')!.createdAt).toBeLessThan(milestone.createdAt);
    expect(milestone.createdAt).toBeLessThan(getMessage('m-accept')!.createdAt);
  });

  it('对端快 · 非首次同步 · 两条直发之间的回复各归其位：游标只看镜像行', () => {
    const ports = makePorts();
    const first = insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '第一条',
      createdAt: 5_000_000,
    });
    const mirror = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '旧镜像',
      createdAt: 4_000_000,
      source: 'hub',
    });
    const second = insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '第二条',
      createdAt: 5_040_000,
    });
    replicateEvents(
      binding,
      page({
        messages: [
          agentHead({ id: 'm-r1', status: 'done', body: '回复一', createdAt: 5_001_000 + SKEW }),
          agentHead({ id: 'm-r2', status: 'done', body: '回复二', createdAt: 5_052_000 + SKEW }),
        ],
      }),
      { firstSync: false, peerOffsetMs: SKEW },
      ports,
    );
    expect(getMessage('m-r1')!.createdAt).toBe(5_001_000);
    expect(getMessage('m-r2')!.createdAt).toBe(5_052_000);
    // 各归其位：旧游标（含本机行 5_040_000）会把第一条回复钳到 5_040_001；换算后的
    // 时间线里第一条回复落在两条直发之间、第二条在第二条直发之后
    expect(getMessage('m-r1')!.createdAt).toBeGreaterThan(first.createdAt);
    expect(getMessage('m-r1')!.createdAt).toBeLessThan(second.createdAt);
    expect(getMessage('m-r1')!.createdAt).toBeGreaterThan(mirror.createdAt);
    expect(getMessage('m-r2')!.createdAt).toBeGreaterThan(second.createdAt);
  });

  it('在途回复落在第二条用户消息之前：换算后不钳到本机行之后（旧游标会钳成 6_001_001）', () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '甲',
      createdAt: 6_000_000,
    });
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '乙',
      createdAt: 6_001_000,
    });
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '旧镜像',
      createdAt: 5_000_000,
      source: 'hub',
    });
    replicateEvents(
      binding,
      page({
        messages: [
          agentHead({ id: 'm-inflight', status: 'done', body: '在途回复', createdAt: 6_000_500 + SKEW }),
        ],
      }),
      { firstSync: false, peerOffsetMs: SKEW },
      ports,
    );
    expect(getMessage('m-inflight')!.createdAt).toBe(6_000_500);
    expect(getMessage('m-inflight')!.createdAt).toBeLessThan(6_001_000);
  });

  it('对端慢 5000 ms：换算把对端时间拨回本机帧（落库晚于本机行）', () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '本机行',
      createdAt: 7_000_000,
    });
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '旧镜像',
      createdAt: 6_000_000,
      source: 'hub',
    });
    // 对端慢 5000（peerOffsetMs = -5_000）：本机时刻 7_007_000 在对端时钟上是 7_002_000
    replicateEvents(
      binding,
      page({
        messages: [agentHead({ id: 'm-slow', status: 'done', body: '慢回复', createdAt: 7_002_000 })],
      }),
      { firstSync: false, peerOffsetMs: -5_000 },
      ports,
    );
    expect(getMessage('m-slow')!.createdAt).toBe(7_007_000);
    expect(getMessage('m-slow')!.createdAt).toBeGreaterThan(7_000_000);
  });

  it('对端时钟回拨 → 镜像行游标兜单调：游标不看本地行', () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '镜像顶',
      createdAt: 8_100_000,
      source: 'hub',
    });
    // 本机行更晚（9_000_000）：旧游标（全会话最大值）会把两个头钳成 9_000_001 / 9_000_002
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '本地更晚',
      createdAt: 9_000_000,
    });
    replicateEvents(
      binding,
      page({
        messages: [
          agentHead({ id: 'm-back-1', status: 'done', body: '回拨一', createdAt: 8_050_000 }),
          agentHead({ id: 'm-back-2', status: 'done', body: '回拨二', createdAt: 8_060_000 }),
        ],
      }),
      // peerOffsetMs: 0 也算「带偏移」——游标选型看值是不是 undefined（键恒在），不看数值真值
      { firstSync: false, peerOffsetMs: 0 },
      ports,
    );
    expect(getMessage('m-back-1')!.createdAt).toBe(8_100_001);
    expect(getMessage('m-back-2')!.createdAt).toBe(8_100_002);
  });

  it('不带 peerOffsetMs → 旧规则逐字不变（不换算、游标看全会话最大值）', () => {
    const ports = makePorts();
    // 与「在途回复」同一本机场景：不带偏移时对端时钟即本机帧，头 6_000_500 落在两条
    // 用户消息之间——旧规则钳成本地最大值 + 1；新代码不传偏移时必须逐字走旧路径
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '甲',
      createdAt: 6_000_000,
    });
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '乙',
      createdAt: 6_001_000,
    });
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '旧镜像',
      createdAt: 5_000_000,
      source: 'hub',
    });
    replicateEvents(
      binding,
      page({
        messages: [agentHead({ id: 'm-oldrule', status: 'done', body: '旧规则', createdAt: 6_000_500 })],
      }),
      NOT_FIRST,
      ports,
    );
    expect(getMessage('m-oldrule')!.createdAt).toBe(6_001_001);
  });

  it('主节点自己的 owner 行不被换算：头不改写本机行', () => {
    const ports = makePorts();
    const local = insertMessage({
      id: 'm-own',
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '本机发言',
      createdAt: 9_000_000,
    });
    const res = replicateEvents(
      binding,
      page({
        messages: [
          ownerHead({ id: 'm-own', source: 'hub', body: '对端回来', createdAt: 9_077_307 }),
        ],
      }),
      { firstSync: false, peerOffsetMs: SKEW },
      ports,
    );
    expect(getMessage('m-own')!.createdAt).toBe(9_000_000);
    expect(getMessage('m-own')!.body).toBe(local.body);
    expect(getMessage('m-own')!.createdAt).toBe(local.createdAt);
    expect(res.touchedMessageIds).not.toContain('m-own');
  });

  it('跨两次 replicateEvents 的镜像行单调：第 2 次的游标取到第 1 次自己落的 hub 行', () => {
    const ports = makePorts();
    // 第 1 页：首次同步 + 偏移，落一个终态头 → 落库时间记为 X（第 1 次调用自己落的镜像行）
    replicateEvents(
      binding,
      page({
        messages: [agentHead({ id: 'm-cross-1', status: 'done', body: '第一页', createdAt: A + SKEW })],
      }),
      { firstSync: true, peerOffsetMs: SKEW },
      ports,
    );
    const x = getMessage('m-cross-1')!.createdAt;
    // 本机行更晚（另一个时间帧）：它是「镜像行游标」与「全会话游标」的分水岭——
    // 游标若混入本机行会取到它，两个头就会被钳到它之后而不是 X + 1 / X + 2
    insertMessage({
      sessionId,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '本机更晚',
      createdAt: x + 60_000,
    });
    // 第 2 页：非首次同步 + 偏移；两个头换算后（x − 500、x − 400）都早于 X
    replicateEvents(
      binding,
      page({
        messages: [
          agentHead({ id: 'm-cross-2a', status: 'done', body: '页二头一', createdAt: x - 500 + SKEW }),
          agentHead({ id: 'm-cross-2b', status: 'done', body: '页二头二', createdAt: x - 400 + SKEW }),
        ],
      }),
      { firstSync: false, peerOffsetMs: SKEW },
      ports,
    );
    expect(getMessage('m-cross-2a')!.createdAt).toBe(x + 1);
    expect(getMessage('m-cross-2b')!.createdAt).toBe(x + 2);
  });
});

describe('首次同步旧指令去重', () => {
  it("firstSync:true → 本地已有同文系统行时不建行、事件不落、不 touched；firstSync:false → 建行", () => {
    const ports = makePorts();
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body: `${REMOTE_LEADER_HINT_PREFIX}先别动`,
      createdAt: 3000,
    });
    const p = page({
      events: [
        evt(1, 'm-dup', 'direct_body', { body: '先别动' }),
        evt(2, 'm-dup', 'steer', { body: '插一句' }),
      ],
      messages: [ownerHead({ id: 'm-dup', body: '先别动', createdAt: 1000 })],
    });

    const first = replicateEvents(binding, p, FIRST, ports);
    expect(getMessage('m-dup')).toBeNull();
    expect(listEventsByMessage('m-dup')).toEqual([]);
    expect(first.touchedMessageIds).not.toContain('m-dup');

    const second = replicateEvents(binding, p, NOT_FIRST, ports);
    expect(getMessage('m-dup')).not.toBeNull();
    expect(getMessage('m-dup')!.sender).toBe('owner');
    expect(getMessage('m-dup')!.body).toBe('先别动');
    expect(listEventsByMessage('m-dup').map((e) => e.eventType)).toEqual(['steer']);
    expect(second.touchedMessageIds).toContain('m-dup');
  });
});

describe('防御与返回值', () => {
  it('页里有事件但无消息头且本地无该行 → 跳过不抛；maxSeq 仍取页内最大 seq', () => {
    const ports = makePorts();
    let res: ReturnType<typeof replicateEvents> | null = null;
    expect(() => {
      res = replicateEvents(
        binding,
        page({ events: [evt(3, 'm-ghost', 'text_delta', { delta: 'x' })] }),
        NOT_FIRST,
        ports,
      );
    }).not.toThrow();
    expect(listEventsByMessage('m-ghost')).toEqual([]);
    expect(res!.touchedMessageIds).toEqual([]);
    expect(res!.maxSeq).toBe(3);
  });

  it('maxSeq 等于页内事件的最大 seq（乱序页）；没有事件 → 0', () => {
    const ports = makePorts();
    const withEvents = replicateEvents(
      binding,
      page({
        events: [
          evt(4, 'm-ghost', 'text_delta', { delta: 'a' }),
          evt(9, 'm-ghost', 'text_delta', { delta: 'b' }),
          evt(7, 'm-ghost', 'text_delta', { delta: 'c' }),
        ],
      }),
      NOT_FIRST,
      ports,
    );
    expect(withEvents.maxSeq).toBe(9);
    const empty = replicateEvents(binding, page(), NOT_FIRST, ports);
    expect(empty.maxSeq).toBe(0);
    expect(empty.touchedMessageIds).toEqual([]);
  });
});
