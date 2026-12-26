// electron/tests/hub/session-server-wire.test.ts
//
// 远端会话出口清洗与消息头投影的纯函数锁（设计 2026-12-25 附录 B2）：
//   - sanitizeEventForWire：思考正文永不出子节点、thinking_truncated 整行不发、
//     steer 剥 context、工具事件剥派发嵌套标记、保留事件一律加 mirror:true，
//     入参对象与载荷不被改动
//   - projectMessageHeads：字段逐一对应、agent 发送者按成员表解析 slug / name、
//     owner / system 不带、source 非法值按 local
//   - backfillRemoteOwnersFromDelegations：非空 sessionId 逐条 upsert、空串跳过
import { describe, expect, it, vi } from 'vitest';
import {
  projectMessageHeads,
  sanitizeEventForWire,
  backfillRemoteOwnersFromDelegations,
  type SessionRawEvent,
  type SessionRawMessage,
} from '../../src/main/hub/session-server';
import {
  SESSION_EVENTS_PAGE_BYTES_MAX,
  SESSION_EVENTS_PAGE_MAX,
  SESSION_RPC,
} from '../../src/main/hub/session-wire';

function rawEvent(
  eventType: string,
  payload: Record<string, unknown>,
  extra?: Partial<SessionRawEvent>,
): SessionRawEvent {
  return {
    seq: 7,
    messageId: 'm-1',
    eventType,
    payload,
    createdAt: 1700000000000,
    ...extra,
  };
}

describe('session-wire 常量镜像', () => {
  it('SESSION_RPC 含 events 方法，页大小上限为 500、载荷字节上限 2 MiB', () => {
    expect(SESSION_RPC.events).toBe('session.events');
    expect(SESSION_EVENTS_PAGE_MAX).toBe(500);
    expect(SESSION_EVENTS_PAGE_BYTES_MAX).toBe(2 * 1024 * 1024);
  });
});

describe('sanitizeEventForWire', () => {
  it('thinking_delta / thinking → 载荷恰为 { mirror: true }（思考正文永不出子节点）', () => {
    for (const eventType of ['thinking_delta', 'thinking']) {
      const out = sanitizeEventForWire(rawEvent(eventType, { delta: '秘密' }));
      expect(out).not.toBeNull();
      expect(out).toEqual({
        seq: 7,
        messageId: 'm-1',
        eventType,
        payload: { mirror: true },
        createdAt: 1700000000000,
      });
    }
  });

  it('thinking_truncated → 整行不发（null）', () => {
    expect(sanitizeEventForWire(rawEvent('thinking_truncated', { delta: 'x' }))).toBeNull();
  });

  it('steer 只留 body / respond / receipt（剥掉 context），并加 mirror: true', () => {
    const out = sanitizeEventForWire(
      rawEvent('steer', {
        body: '补充一句',
        context: { files: [{ path: 'a.ts', content: '全文' }] },
        respond: true,
        receipt: 1,
      }),
    );
    expect(out?.payload).toEqual({ body: '补充一句', respond: true, receipt: 1, mirror: true });
  });

  it('steer 未带的键不带（只给 body）', () => {
    const out = sanitizeEventForWire(rawEvent('steer', { body: '只有正文', context: { x: 1 } }));
    expect(out?.payload).toEqual({ body: '只有正文', mirror: true });
  });

  it('tool_call_start 剥掉派发嵌套标记（isDispatch / subStreamSessionId / subAgentName / subAgentAvatar）', () => {
    const out = sanitizeEventForWire(
      rawEvent('tool_call_start', {
        callId: 'c-1',
        toolName: 'bash',
        args: { command: 'ls' },
        isDispatch: true,
        subStreamSessionId: 'sub-stream-1',
        subAgentName: 'Coder',
        subAgentAvatar: '🤖',
      }),
    );
    expect(out?.payload).toEqual({
      callId: 'c-1',
      toolName: 'bash',
      args: { command: 'ls' },
      mirror: true,
    });
  });

  it('tool_call_result 剥掉 subStatus，并加 mirror: true', () => {
    const out = sanitizeEventForWire(
      rawEvent('tool_call_result', {
        callId: 'c-1',
        toolName: 'bash',
        result: 'ok',
        success: true,
        subStatus: 'dispatched',
      }),
    );
    expect(out?.payload).toEqual({
      callId: 'c-1',
      toolName: 'bash',
      result: 'ok',
      success: true,
      mirror: true,
    });
  });

  it('其余事件（text_delta）载荷原样 + mirror: true', () => {
    const out = sanitizeEventForWire(rawEvent('text_delta', { delta: '你好' }));
    expect(out?.payload).toEqual({ delta: '你好', mirror: true });
  });

  it('入参对象与载荷未被改动（返回新对象）', () => {
    const payload: Record<string, unknown> = {
      callId: 'c-1',
      toolName: 'bash',
      args: { command: 'ls' },
      isDispatch: true,
      subStreamSessionId: 'sub-1',
      subAgentName: 'Coder',
      subAgentAvatar: '🤖',
    };
    const snapshot = structuredClone(payload);
    const evt = rawEvent('tool_call_start', payload);
    const out = sanitizeEventForWire(evt);
    expect(payload).toEqual(snapshot);
    expect(evt.payload).toEqual(snapshot);
    expect(out?.payload).not.toBe(payload);
  });
});

function rawMessage(overrides: Partial<SessionRawMessage> = {}): SessionRawMessage {
  return {
    id: 'm-1',
    sender: 'owner',
    source: 'local',
    status: 'done',
    body: '正文',
    createdAt: 1700000000000,
    ...overrides,
  };
}

describe('projectMessageHeads', () => {
  it('字段逐一对应：id / sender / source / status / body / createdAt', () => {
    const msgs: SessionRawMessage[] = [
      rawMessage({ id: 'm-1', sender: 'owner', source: 'hub', status: 'done', body: '用户消息', createdAt: 100 }),
      rawMessage({ id: 'm-2', sender: 'system', source: 'local', status: 'done', body: '系统消息', createdAt: 200 }),
      rawMessage({ id: 'm-3', sender: 'agent-abc', source: 'local', status: 'streaming', body: '', createdAt: 300 }),
    ];
    const label = vi.fn((sender: string) => (sender === 'agent-abc' ? { slug: 'coder', name: 'Coder' } : null));
    const heads = projectMessageHeads(msgs, label);
    expect(heads).toHaveLength(3);
    expect(heads[0]).toEqual({
      id: 'm-1',
      sender: 'owner',
      source: 'hub',
      status: 'done',
      body: '用户消息',
      createdAt: 100,
    });
    expect(heads[1]).toEqual({
      id: 'm-2',
      sender: 'system',
      source: 'local',
      status: 'done',
      body: '系统消息',
      createdAt: 200,
    });
    expect(heads[2]).toEqual({
      id: 'm-3',
      sender: 'agent-abc',
      source: 'local',
      status: 'streaming',
      body: '',
      createdAt: 300,
      senderSlug: 'coder',
      senderName: 'Coder',
    });
    // owner / system 不查成员表
    expect(label.mock.calls.map((c) => c[0])).toEqual(['agent-abc']);
  });

  it('agentLabel 返回 null → 两键都不带；给出哪个带哪个', () => {
    const noLabel = projectMessageHeads([rawMessage({ id: 'a', sender: 'agent-x' })], () => null);
    expect(noLabel[0]).toEqual({
      id: 'a',
      sender: 'agent-x',
      source: 'local',
      status: 'done',
      body: '正文',
      createdAt: 1700000000000,
    });
    expect('senderSlug' in noLabel[0]!).toBe(false);
    expect('senderName' in noLabel[0]!).toBe(false);

    const slugOnly = projectMessageHeads([rawMessage({ id: 'b', sender: 'agent-x' })], () => ({ slug: 'x' }));
    expect(slugOnly[0]).toMatchObject({ senderSlug: 'x' });
    expect('senderName' in slugOnly[0]!).toBe(false);

    const nameOnly = projectMessageHeads([rawMessage({ id: 'c', sender: 'agent-x' })], () => ({ name: 'X' }));
    expect(nameOnly[0]).toMatchObject({ senderName: 'X' });
    expect('senderSlug' in nameOnly[0]!).toBe(false);
  });

  it('source 不在并集里 → 按 local', () => {
    const heads = projectMessageHeads(
      [rawMessage({ source: 'unknown-source' })],
      () => null,
    );
    expect(heads[0]!.source).toBe('local');
  });
});

describe('backfillRemoteOwnersFromDelegations', () => {
  it('非空 sessionId 逐条 upsert（groupId 缺省 → null），空串跳过，返回写入条数', () => {
    const upsert = vi.fn();
    const count = backfillRemoteOwnersFromDelegations(
      [
        { sessionId: 's-1', byNode: 'node-a' },
        { sessionId: '', byNode: 'node-b' },
        { sessionId: 's-2', byNode: 'node-c', groupId: 'grp-9' },
      ],
      upsert,
    );
    expect(count).toBe(2);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenNthCalledWith(1, {
      sessionId: 's-1',
      ownerNodeId: 'node-a',
      groupId: null,
    });
    expect(upsert).toHaveBeenNthCalledWith(2, {
      sessionId: 's-2',
      ownerNodeId: 'node-c',
      groupId: 'grp-9',
    });
  });

  it('已登记的会话跳过：不再 upsert、也不计入返回值', () => {
    const upsert = vi.fn();
    const count = backfillRemoteOwnersFromDelegations(
      [
        { sessionId: 's-1', byNode: 'node-a' },
        { sessionId: 's-2', byNode: 'node-b', groupId: 'grp-2' },
      ],
      upsert,
      (sessionId) => sessionId === 's-1',
    );
    expect(count).toBe(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith({
      sessionId: 's-2',
      ownerNodeId: 'node-b',
      groupId: 'grp-2',
    });
  });
});
