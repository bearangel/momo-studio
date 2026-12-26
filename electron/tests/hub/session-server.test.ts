// electron/tests/hub/session-server.test.ts
//
// 子节点远端会话应答器（session.send / stop / events，设计 2026-12-25 附录 B2）——
// 纯逻辑端口注入（fake ports，vi.fn 记录调用），请求信封照 view-server.test 的构造方式。
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionServer,
  SESSION_ERROR_TEXT,
  type SessionRawEvent,
  type SessionRawMessage,
  type SessionServerPorts,
} from '../../src/main/hub/session-server';
import { SESSION_RPC, SESSION_SEND_BODY_MAX, validateSessionSendBody, type SessionRemoteAgent } from '../../src/main/hub/session-wire';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_UUID = '11111111-2222-4333-8444-555555555555';

function req(method: string, payload: Record<string, unknown>) {
  return {
    v: 1 as const,
    kind: 'req' as const,
    id: 'req-session-test',
    method,
    payload,
  };
}

async function createServer(
  overrides: Partial<SessionServerPorts>,
): Promise<{ server: ReturnType<typeof createSessionServer>; ports: SessionServerPorts }> {
  const ports: SessionServerPorts = {
    acceptTasks: vi.fn<SessionServerPorts['acceptTasks']>(() => true),
    allowGroupView: vi.fn<SessionServerPorts['allowGroupView']>(() => true),
    isRemoteOwnedSession: vi.fn<SessionServerPorts['isRemoteOwnedSession']>(() => true),
    isTurnInFlight: vi.fn<SessionServerPorts['isTurnInFlight']>(() => false),
    agentLabel: vi.fn<SessionServerPorts['agentLabel']>(() => null),
    sessionAgents: vi.fn<SessionServerPorts['sessionAgents']>(() => []),
    sendRemoteMessage: vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {}),
    stopSession: vi.fn<SessionServerPorts['stopSession']>(),
    readEvents: vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    })),
    ...overrides,
  };
  // 显式读回创建的函数（fixture 用于断言）
  return { server: createSessionServer(ports), ports };
}

describe('session.send', () => {
  it('会话不在登记表 → not_found + notFound，其余端口未被调', async () => {
    const isRemoteOwnedSession = vi.fn<SessionServerPorts['isRemoteOwnedSession']>(() => false);
    const { server, ports } = await createServer({ isRemoteOwnedSession });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound },
    });
    expect(isRemoteOwnedSession).toHaveBeenCalledWith('s-1');
    expect(ports.acceptTasks).not.toHaveBeenCalled();
    expect(ports.isTurnInFlight).not.toHaveBeenCalled();
    expect(ports.sendRemoteMessage).not.toHaveBeenCalled();
  });

  it('登记在但 acceptTasks() 假 → forbidden + acceptOff，sendRemoteMessage 未被调', async () => {
    const { server, ports } = await createServer({
      acceptTasks: vi.fn<SessionServerPorts['acceptTasks']>(() => false),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'forbidden', message: SESSION_ERROR_TEXT.acceptOff },
    });
    expect(ports.sendRemoteMessage).not.toHaveBeenCalled();
  });

  it('正文全空白 → bad_request + bodyInvalid，sendRemoteMessage 未被调', async () => {
    const { server, ports } = await createServer({});
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '  \n\t  ', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'bad_request', message: SESSION_ERROR_TEXT.bodyInvalid },
    });
    expect(ports.sendRemoteMessage).not.toHaveBeenCalled();
  });

  it('正文 32769 字节 → bad_request + bodyTooLarge，sendRemoteMessage 未被调', async () => {
    const { server, ports } = await createServer({});
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, {
        sessionId: 's-1',
        body: 'a'.repeat(SESSION_SEND_BODY_MAX + 1),
        clientMessageId: VALID_UUID,
      }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'bad_request', message: SESSION_ERROR_TEXT.bodyTooLarge },
    });
    expect(ports.sendRemoteMessage).not.toHaveBeenCalled();
  });

  it('正文上限按 UTF-8 字节：10923 个汉字（32769 字节）→ bodyTooLarge；32768 个 ASCII 字符 → 通过', async () => {
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {});
    const { server } = await createServer({ sendRemoteMessage });

    const tooLarge = await server.handleSessionRequest(
      req(SESSION_RPC.send, {
        sessionId: 's-1',
        body: '汉'.repeat(10923), // 10923 × 3 = 32769 字节
        clientMessageId: VALID_UUID,
      }),
    );
    expect(tooLarge).toEqual({
      ok: false,
      payload: { code: 'bad_request', message: SESSION_ERROR_TEXT.bodyTooLarge },
    });
    expect(sendRemoteMessage).not.toHaveBeenCalled();

    const atMax = await server.handleSessionRequest(
      req(SESSION_RPC.send, {
        sessionId: 's-1',
        body: 'a'.repeat(32768),
        clientMessageId: VALID_UUID,
      }),
    );
    expect(atMax.ok).toBe(true);
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);
  });

  // 终审修复波 F6：正文校验单点 validateSessionSendBody（hub/session-wire）——应答器的拒绝
  // 文案就是它的返回值；主节点 session:send 的远端分支在发 RPC 之前调同一个函数（两端同文）
  it('正文校验走校验单点：拒绝文案与 validateSessionSendBody 的返回值逐字相同；合法正文照常落到 sendRemoteMessage', async () => {
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {});
    const { server } = await createServer({ sendRemoteMessage });

    const rejected = ['  \n\t  ', 'a'.repeat(SESSION_SEND_BODY_MAX + 1), '汉'.repeat(10923)];
    for (const body of rejected) {
      const expected = validateSessionSendBody(body);
      expect(expected, `正文 ${JSON.stringify(body.slice(0, 8))}… 应判非法`).not.toBeNull();
      const r = await server.handleSessionRequest(
        req(SESSION_RPC.send, { sessionId: 's-1', body, clientMessageId: VALID_UUID }),
      );
      expect(r).toEqual({ ok: false, payload: { code: 'bad_request', message: expected } });
    }
    expect(sendRemoteMessage).not.toHaveBeenCalled();

    expect(validateSessionSendBody('你好')).toBeNull();
    const ok = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(ok).toEqual({ ok: true, payload: { accepted: true, mode: 'turn' } });
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);
  });

  it('合法请求：isTurnInFlight 真 → mode=steer；模式在调用 sendRemoteMessage 之前算出', async () => {
    let inFlight = true;
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {
      // 发送之后车道状态就变了——mode 必须在发送之前定下来
      inFlight = false;
    });
    const isTurnInFlight = vi.fn<SessionServerPorts['isTurnInFlight']>(() => inFlight);
    const { server } = await createServer({ isTurnInFlight, sendRemoteMessage });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({ ok: true, payload: { accepted: true, mode: 'steer' } });
    expect(isTurnInFlight).toHaveBeenCalledWith('s-1');
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);
    expect(sendRemoteMessage).toHaveBeenCalledWith({
      sessionId: 's-1',
      body: '你好',
      messageId: VALID_UUID,
    });
  });

  it('合法请求：isTurnInFlight 假 → mode=turn', async () => {
    const { server, ports } = await createServer({
      isTurnInFlight: vi.fn<SessionServerPorts['isTurnInFlight']>(() => false),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({ ok: true, payload: { accepted: true, mode: 'turn' } });
    expect(ports.sendRemoteMessage).toHaveBeenCalledWith({
      sessionId: 's-1',
      body: '你好',
      messageId: VALID_UUID,
    });
  });

  it('clientMessageId 不是合法 UUID → 传给 sendRemoteMessage 的 messageId 是合法 UUID 且不等于原值', async () => {
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {});
    const { server } = await createServer({ sendRemoteMessage });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: 'not-a-uuid' }),
    );
    expect(r.ok).toBe(true);
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);
    const passed = sendRemoteMessage.mock.calls[0]![0];
    expect(UUID_PATTERN.test(passed.messageId)).toBe(true);
    expect(passed.messageId).not.toBe('not-a-uuid');
  });

  it('sendRemoteMessage 抛错 → ok:false，code=internal，message 为原错误原文', async () => {
    const { server } = await createServer({
      sendRemoteMessage: vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {
        throw new Error('RouterService 未就绪');
      }),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'internal', message: 'RouterService 未就绪' },
    });
  });
});

describe('session.stop', () => {
  it('登记在 → stopSession 被调、{ ok:true, payload:{ ok:true } }', async () => {
    const stopSession = vi.fn<SessionServerPorts['stopSession']>();
    const { server, ports } = await createServer({ stopSession });
    const r = await server.handleSessionRequest(req(SESSION_RPC.stop, { sessionId: 's-1' }));
    expect(r).toEqual({ ok: true, payload: { ok: true } });
    expect(stopSession).toHaveBeenCalledWith('s-1');
    expect(ports.acceptTasks).not.toHaveBeenCalled();
  });

  it('未登记 → not_found + notFound，stopSession 未被调', async () => {
    const stopSession = vi.fn<SessionServerPorts['stopSession']>();
    const { server } = await createServer({
      isRemoteOwnedSession: vi.fn<SessionServerPorts['isRemoteOwnedSession']>(() => false),
      stopSession,
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.stop, { sessionId: 's-1' }));
    expect(r).toEqual({
      ok: false,
      payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound },
    });
    expect(stopSession).not.toHaveBeenCalled();
  });
});

describe('session.events', () => {
  it('isRemoteOwnedSession 假 → not_found，allowGroupView / readEvents 未被调', async () => {
    const allowGroupView = vi.fn<SessionServerPorts['allowGroupView']>(() => true);
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    }));
    const { server } = await createServer({
      isRemoteOwnedSession: vi.fn<SessionServerPorts['isRemoteOwnedSession']>(() => false),
      allowGroupView,
      readEvents,
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound },
    });
    expect(allowGroupView).not.toHaveBeenCalled();
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('allowGroupView() 假 → forbidden + viewOff，readEvents 未被调（不读取事件内容）', async () => {
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    }));
    const { server } = await createServer({
      allowGroupView: vi.fn<SessionServerPorts['allowGroupView']>(() => false),
      readEvents,
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'forbidden', message: SESSION_ERROR_TEXT.viewOff },
    });
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('readEvents 回 null → not_found', async () => {
    const { server } = await createServer({
      readEvents: vi.fn<SessionServerPorts['readEvents']>(() => null),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r).toEqual({
      ok: false,
      payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound },
    });
  });

  it('参数归一：afterSeq 缺省 / 负数 / NaN → 0；limit 缺省 / 非正整数 → 200，超过 500 → 500', async () => {
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    }));
    const { server } = await createServer({ readEvents });

    await server.handleSessionRequest(req(SESSION_RPC.events, { sessionId: 's-1' }));
    expect(readEvents).toHaveBeenLastCalledWith({ sessionId: 's-1', afterSeq: 0, limit: 200 });

    await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: -5, limit: 0 }),
    );
    expect(readEvents).toHaveBeenLastCalledWith({ sessionId: 's-1', afterSeq: 0, limit: 200 });

    await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: Number.NaN, limit: 2.5 }),
    );
    expect(readEvents).toHaveBeenLastCalledWith({ sessionId: 's-1', afterSeq: 0, limit: 200 });

    await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 12, limit: 900 }),
    );
    expect(readEvents).toHaveBeenLastCalledWith({ sessionId: 's-1', afterSeq: 12, limit: 500 });
  });

  it('合法请求：事件逐条清洗（thinking_truncated 不在内）、消息头投影、agents 快照、hasMore 原样', async () => {
    const rawEvents: SessionRawEvent[] = [
      {
        seq: 1,
        messageId: 'm-owner',
        eventType: 'direct_body',
        payload: { body: '用户直落行' },
        createdAt: 100,
      },
      {
        seq: 2,
        messageId: 'm-agent',
        eventType: 'thinking_delta',
        payload: { delta: '不应外泄' },
        createdAt: 101,
      },
      {
        seq: 3,
        messageId: 'm-agent',
        eventType: 'thinking_truncated',
        payload: { delta: 'x' },
        createdAt: 102,
      },
      {
        seq: 4,
        messageId: 'm-agent',
        eventType: 'steer',
        payload: { body: '插话', context: { files: [] }, respond: true },
        createdAt: 103,
      },
    ];
    const rawMessages: SessionRawMessage[] = [
      {
        id: 'm-owner',
        sender: 'owner',
        source: 'hub',
        status: 'done',
        body: '用户直落行',
        createdAt: 100,
      },
      {
        id: 'm-agent',
        sender: 'agent-coder',
        source: 'local',
        status: 'streaming',
        body: '',
        createdAt: 90,
      },
    ];
    // fake 多带一个键：应答里的每项必须恰为四键（投影剥离多余键）
    const agentsWithExtra: Array<SessionRemoteAgent & { extra: string }> = [
      { slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5', extra: '不应上线' },
      { slug: 'coder', name: 'Coder', isLeader: false, modelName: null, extra: '不应上线' },
    ];
    const expectedAgents: SessionRemoteAgent[] = [
      { slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5' },
      { slug: 'coder', name: 'Coder', isLeader: false, modelName: null },
    ];
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: rawEvents,
      messages: rawMessages,
      hasMore: true,
    }));
    const agentLabel = vi.fn<SessionServerPorts['agentLabel']>((sender: string) =>
      sender === 'agent-coder' ? { slug: 'coder', name: 'Coder' } : null,
    );
    const sessionAgents = vi.fn<SessionServerPorts['sessionAgents']>(() => agentsWithExtra);
    const { server } = await createServer({
      readEvents,
      agentLabel,
      sessionAgents,
    });

    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 12, limit: 100 }),
    );
    expect(readEvents).toHaveBeenCalledWith({ sessionId: 's-1', afterSeq: 12, limit: 100 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const payload = r.payload as {
      events: unknown[];
      messages: unknown[];
      agents: unknown[];
      hasMore: boolean;
      pageMaxSeq: number;
    };
    expect(Object.keys(payload).sort()).toEqual([
      'agents',
      'events',
      'hasMore',
      'messages',
      'pageMaxSeq',
    ]);
    expect(payload.events).toEqual([
      {
        seq: 1,
        messageId: 'm-owner',
        eventType: 'direct_body',
        payload: { body: '用户直落行', mirror: true },
        createdAt: 100,
      },
      {
        seq: 2,
        messageId: 'm-agent',
        eventType: 'thinking_delta',
        payload: { mirror: true },
        createdAt: 101,
      },
      {
        seq: 4,
        messageId: 'm-agent',
        eventType: 'steer',
        payload: { body: '插话', respond: true, mirror: true },
        createdAt: 103,
      },
    ]);
    expect(payload.messages).toEqual([
      {
        id: 'm-owner',
        sender: 'owner',
        source: 'hub',
        status: 'done',
        body: '用户直落行',
        createdAt: 100,
      },
      {
        id: 'm-agent',
        sender: 'agent-coder',
        source: 'local',
        status: 'streaming',
        body: '',
        createdAt: 90,
        senderSlug: 'coder',
        senderName: 'Coder',
      },
    ]);
    expect(payload.agents).toEqual(expectedAgents);
    for (const agent of payload.agents as Array<Record<string, unknown>>) {
      expect(Object.keys(agent).sort()).toEqual(['isLeader', 'modelName', 'name', 'slug']);
    }
    expect(payload.hasMore).toBe(true);
    expect(payload.pageMaxSeq).toBe(4);
  });

  it('原始事件全被清洗掉 → events 为空、hasMore 原样、pageMaxSeq 等于原始最大 seq', async () => {
    const rawEvents: SessionRawEvent[] = [
      {
        seq: 5,
        messageId: 'm-agent',
        eventType: 'thinking_truncated',
        payload: { delta: 'x' },
        createdAt: 105,
      },
      {
        seq: 7,
        messageId: 'm-agent',
        eventType: 'thinking_truncated',
        payload: { delta: 'y' },
        createdAt: 107,
      },
    ];
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: rawEvents,
      messages: [],
      hasMore: true,
    }));
    const { server } = await createServer({ readEvents });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 4, limit: 100 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload).toMatchObject({ events: [], hasMore: true, pageMaxSeq: 7 });
  });

  it('未知方法 → unknown_method', async () => {
    const { server } = await createServer({});
    const r = await server.handleSessionRequest(req('session.nope', {}));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.payload.code).toBe('unknown_method');
  });
});
