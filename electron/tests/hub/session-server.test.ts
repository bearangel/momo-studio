// electron/tests/hub/session-server.test.ts
//
// 子节点远端会话应答器（session.send / stop / events，设计 2026-12-25 附录 B2）——
// 纯逻辑端口注入（fake ports，vi.fn 记录调用），请求信封照 view-server.test 的构造方式。
// session.events 的页信封预算接线（hub 1.15 任务 5，设计 2026-12-27 §6.1）在文件末尾的
// 「session.events · 页信封预算」组：四层防线经 handleSessionRequest 生效、游标三条、按游标续拉不卡死不跳过。
import { describe, expect, it, vi } from 'vitest';
import {
  createSessionServer,
  SESSION_ERROR_TEXT,
  type SessionRawEvent,
  type SessionRawMessage,
  type SessionServerPorts,
} from '../../src/main/hub/session-server';
import { wireBytes } from '../../src/main/hub/session-page-budget';
import {
  SESSION_AGENTS_MAX,
  SESSION_EVENTS_PAGE_ENVELOPE_MAX,
  SESSION_EVENT_WIRE_MAX,
  SESSION_HEAD_BODY_MAX,
  SESSION_OPEN_MEMBERS_MAX,
  SESSION_OPEN_TITLE_MAX,
  SESSION_OPEN_WORKSPACE_MAX,
  SESSION_RPC,
  SESSION_SEND_BODY_MAX,
  validateSessionSendBody,
  type SessionEventsRes,
  type SessionRemoteAgent,
} from '../../src/main/hub/session-wire';
import type { SessionRow } from '../../src/main/storage/sessions/repo';

// 复审后小项 ①：建会收尾两步各自兜底的留痕走 logger.warn——mock 掉 logger 模块，
// 用提升的 spy 断言「恰一条 warn」（本文件此前不加载 logger）
const { loggerWarnSpy } = vi.hoisted(() => ({ loggerWarnSpy: vi.fn() }));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: loggerWarnSpy, error: vi.fn(), debug: vi.fn() },
}));

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_UUID = '11111111-2222-4333-8444-555555555555';
/** 请求方核对用例的登记 owner（fake ports 的 remoteOwnerOf 返回值） */
const OWNER_NODE_ID = 'n-owner';

/** 独立复算序列化后的 UTF-8 字节数（不经被测的 wireBytes） */
function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
}

function makeAgents(count: number): SessionRemoteAgent[] {
  return Array.from({ length: count }, (_, i) => ({
    slug: `agent-${i}`,
    name: `成员 ${i}`,
    isLeader: i === 0,
    modelName: null,
  }));
}

function req(method: string, payload: Record<string, unknown>) {
  return {
    v: 1 as const,
    kind: 'req' as const,
    id: 'req-session-test',
    method,
    payload,
  };
}

/** session.open 应答里建会端口返回的会话行（形状按 SessionRow 全键给） */
function makeSessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 's-new',
    workspaceId: 'ws-1',
    title: '新会话',
    titleAuto: true,
    kind: 'chat',
    settingsJson: null,
    createdAt: 1,
    updatedAt: 1,
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    sessionType: 'quick',
    teamId: null,
    ...overrides,
  };
}

/** session.open 请求的合法载荷底座（open 组测试按需覆写） */
function openPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fromNodeId: 'n-master',
    groupId: 'g-1',
    workspaceName: '项目甲',
    target: { agentSlug: 'general-assistant' },
    ...overrides,
  };
}

async function createServer(
  overrides: Partial<SessionServerPorts>,
): Promise<{ server: ReturnType<typeof createSessionServer>; ports: SessionServerPorts }> {
  const ports: SessionServerPorts = {
    acceptTasks: vi.fn<SessionServerPorts['acceptTasks']>(() => true),
    allowGroupView: vi.fn<SessionServerPorts['allowGroupView']>(() => true),
    isRemoteOwnedSession: vi.fn<SessionServerPorts['isRemoteOwnedSession']>(() => true),
    remoteOwnerOf: vi.fn<SessionServerPorts['remoteOwnerOf']>(() => OWNER_NODE_ID),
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
    // session.open 的五个端口（远端会话步 3）：默认全成功路径——工作空间按名命中 ws-1、
    // slug 命中 inst-general、按名解析默认 null（团队用例显式覆写）
    workspaceIdByName: vi.fn<SessionServerPorts['workspaceIdByName']>(() => 'ws-1'),
    resolveAgentBySlug: vi.fn<SessionServerPorts['resolveAgentBySlug']>(() => 'inst-general'),
    resolveAgentByName: vi.fn<SessionServerPorts['resolveAgentByName']>(() => null),
    createChatSession: vi.fn<SessionServerPorts['createChatSession']>(() => makeSessionRow()),
    registerOwner: vi.fn<SessionServerPorts['registerOwner']>(),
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
    // 登记判据先拒：请求方核对（remoteOwnerOf）不再读 owner 投影
    expect(ports.remoteOwnerOf).not.toHaveBeenCalled();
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
      peerNow?: number;
    };
    expect(Object.keys(payload).sort()).toEqual([
      'agents',
      'events',
      'hasMore',
      'messages',
      'pageMaxSeq',
      'peerNow',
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

  // 时钟偏移校正（计划 docs/plans/2026-12-29-remote-session-clock-skew.md）：成功应答在装配完
  // 这一页之后带子节点当下的时钟（peerNow），发起方按往返中点估出两机偏移——两机时钟差几秒
  // 时，复制行的 createdAt 不再以发起方时钟为准乱序。读页途中时钟走到 T + Δ，页里进了一条
  // createdAt = T + Δ 的消息头（装配时刻的头）：peerNow 若在读页之前取（那时还停在 T），就会
  // 既不等于 T + Δ、也小于这条头——锁「装配之后取」。
  it('events 应答带 peerNow，且不小于页内任何头的 createdAt', async () => {
    const T = 1_799_999_999_999;
    const T_ASSEMBLED = T + 2000;
    const rawMessages: SessionRawMessage[] = [
      {
        id: 'm-1',
        sender: 'owner',
        source: 'hub',
        status: 'done',
        body: '早一点的行',
        createdAt: T - 5000,
      },
      {
        id: 'm-2',
        sender: 'agent-coder',
        source: 'local',
        status: 'streaming',
        body: '',
        createdAt: T - 1000,
      },
      {
        id: 'm-3',
        sender: 'agent-coder',
        source: 'local',
        status: 'streaming',
        body: '',
        createdAt: T_ASSEMBLED,
      },
    ];
    const { server } = await createServer({
      readEvents: vi.fn<SessionServerPorts['readEvents']>(() => {
        // 读页途中子节点时钟前进：页里刚落了一条「此刻」的头
        vi.setSystemTime(T_ASSEMBLED);
        return {
          events: [],
          messages: rawMessages,
          hasMore: false,
        };
      }),
    });
    try {
      vi.useFakeTimers();
      vi.setSystemTime(T);
      const r = await server.handleSessionRequest(
        req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const res = r.payload as SessionEventsRes;
      expect(res.peerNow).toBe(T_ASSEMBLED);
      expect(res.peerNow).toBeGreaterThanOrEqual(Math.max(...res.messages.map((h) => h.createdAt)));
    } finally {
      vi.useRealTimers();
    }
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

// 页信封预算接线（hub 1.15 任务 5，设计 2026-12-27 §6.1）：经 handleSessionRequest 返回的页过四层防线，
// 度量全是真字节、真 JSON——大小断言另用 Buffer.byteLength(JSON.stringify(x), 'utf8') 复算。
// 「没丢事件 → pageMaxSeq = 原始最大序号」「整页被清洗掉 → 游标照常前进」两条由上面 session.events 组的
// 「合法请求…」「原始事件全被清洗掉…」两条既有用例把守（pageMaxSeq 4 / 7），这里不重复。
describe('session.events · 页信封预算（hub 1.15 任务 5）', () => {
  const KIB = 1024;
  const MIB = 1024 * 1024;

  it('四层防线经应答器生效：巨型事件占位、超长正文截断、成员清单截到 64、整页 ≤ 2.5 MiB；占位留痕不带载荷', async () => {
    // 巨型事件：清洗后序列化 > 2 MiB（tool_call_result 保留 result 文本并加 mirror，subStatus 被剥）
    const giantText = '汉'.repeat(800_000);
    const rawEvents: SessionRawEvent[] = [
      {
        seq: 1,
        messageId: 'm-giant',
        eventType: 'tool_call_result',
        payload: { callId: 'c-1', result: giantText, subStatus: 'done' },
        createdAt: 100,
      },
      ...Array.from({ length: 12 }, (_, i) => ({
        seq: i + 2,
        messageId: `m-${i}`,
        eventType: 'text_delta',
        payload: { delta: 'd'.repeat(10 * KIB) },
        createdAt: 101 + i,
      })),
    ];
    const rawMessages: SessionRawMessage[] = [
      { id: 'm-giant', sender: 'agent-coder', source: 'local', status: 'done', body: 'b'.repeat(600 * KIB), createdAt: 90 },
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `m-${i}`,
        sender: 'agent-coder',
        source: 'local',
        status: 'done' as const,
        body: 'c'.repeat(400 * KIB),
        createdAt: 91 + i,
      })),
    ];
    const onEventCapped = vi.fn<NonNullable<SessionServerPorts['onEventCapped']>>();
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: rawEvents,
      messages: rawMessages,
      hasMore: true,
    }));
    const { server } = await createServer({
      readEvents,
      sessionAgents: vi.fn<SessionServerPorts['sessionAgents']>(() => makeAgents(100)),
      onEventCapped,
    });

    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const payload = r.payload as SessionEventsRes;

    // 任务书的断言：整页 ≤ 2.5 MiB，或只剩一条事件时 < 3 MiB
    expect(
      wireBytes(payload) <= SESSION_EVENTS_PAGE_ENVELOPE_MAX ||
        (payload.events.length === 1 && wireBytes(payload) < 3 * MIB),
    ).toBe(true);
    expect(jsonBytes(payload)).toBe(wireBytes(payload));

    // 第 1 层：巨型事件的载荷换成占位，seq / messageId / eventType / createdAt 不动
    const giant = payload.events.find((e) => e.seq === 1);
    expect(giant).toBeDefined();
    expect(giant!.messageId).toBe('m-giant');
    expect(giant!.eventType).toBe('tool_call_result');
    expect(giant!.createdAt).toBe(100);
    expect(giant!.payload).toEqual({ truncated: true, originalBytes: expect.any(Number) });
    const originalBytes = giant!.payload.originalBytes;
    expect(originalBytes).toBeGreaterThan(SESSION_EVENT_WIRE_MAX);
    // originalBytes = 清洗后那条事件序列化的大小（手拼清洗结果复算，不经被测函数）
    const sanitizedGiant = {
      seq: 1,
      messageId: 'm-giant',
      eventType: 'tool_call_result',
      payload: { callId: 'c-1', result: giantText, mirror: true },
      createdAt: 100,
    };
    expect(originalBytes).toBe(jsonBytes(sanitizedGiant));
    // 没被占位的事件照常清洗（带 mirror）
    expect(payload.events.filter((e) => e.seq !== 1).every((e) => e.payload.mirror === true)).toBe(true);

    // 第 2 层：正文超过 512 KiB 的消息头被截断并带 bodyTruncated；没超的不带
    for (const m of payload.messages) {
      expect(jsonBytes(m.body)).toBeLessThanOrEqual(SESSION_HEAD_BODY_MAX);
    }
    const giantHead = payload.messages.find((m) => m.id === 'm-giant');
    expect(giantHead).toBeDefined();
    expect(giantHead!.bodyTruncated).toBe(true);
    expect(payload.messages.filter((m) => m.id !== 'm-giant').map((m) => m.bodyTruncated)).not.toContain(true);

    // 第 3 层：整页从尾部丢事件 → hasMore 为真、游标落在最后返回事件上、消息头只剩被返回事件引用的
    expect(payload.events.length).toBeGreaterThan(1);
    expect(payload.events.length).toBeLessThan(rawEvents.length);
    expect(payload.hasMore).toBe(true);
    expect(payload.pageMaxSeq).toBe(payload.events[payload.events.length - 1]!.seq);
    const referenced = new Set(payload.events.map((e) => e.messageId));
    expect(payload.messages.map((m) => m.id).sort()).toEqual([...referenced].sort());

    // 第 4 层：成员清单截到 64 条
    expect(payload.agents).toHaveLength(SESSION_AGENTS_MAX);

    // 占位留痕：恰一次、字段不带载荷内容
    expect(onEventCapped).toHaveBeenCalledTimes(1);
    expect(onEventCapped).toHaveBeenCalledWith({
      sessionId: 's-1',
      seq: 1,
      messageId: 'm-giant',
      eventType: 'tool_call_result',
      originalBytes,
    });
  });

  it('只剩一条事件的例外页经应答器也不丢：那一条 + 它的消息头 + 成员清单 < 3 MiB', async () => {
    // 清洗后恰为 2 MiB 的事件（不占位）+ 600 KiB 正文（截到 512 KiB）+ 后面 100 条小事件（约 1 MiB）
    const skeleton = {
      seq: 1,
      messageId: 'm-big',
      eventType: 'text_delta',
      payload: { delta: '', mirror: true },
      createdAt: 1,
    };
    const bigText = 'a'.repeat(SESSION_EVENT_WIRE_MAX - jsonBytes(skeleton));
    const rawEvents: SessionRawEvent[] = [
      { seq: 1, messageId: 'm-big', eventType: 'text_delta', payload: { delta: bigText }, createdAt: 1 },
      ...Array.from({ length: 100 }, (_, i) => ({
        seq: i + 2,
        messageId: 'm-small',
        eventType: 'text_delta',
        payload: { delta: 's'.repeat(10 * KIB) },
        createdAt: i + 2,
      })),
    ];
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: rawEvents,
      messages: [
        { id: 'm-big', sender: 'owner', source: 'local', status: 'done', body: 'b'.repeat(600 * KIB), createdAt: 1 },
        { id: 'm-small', sender: 'owner', source: 'local', status: 'done', body: '', createdAt: 2 },
      ],
      hasMore: false,
    }));
    const { server } = await createServer({
      readEvents,
      sessionAgents: vi.fn<SessionServerPorts['sessionAgents']>(() => makeAgents(100)),
    });

    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const payload = r.payload as SessionEventsRes;

    expect(
      wireBytes(payload) <= SESSION_EVENTS_PAGE_ENVELOPE_MAX ||
        (payload.events.length === 1 && wireBytes(payload) < 3 * MIB),
    ).toBe(true);
    expect(payload.events).toHaveLength(1);
    expect(payload.events[0]!.seq).toBe(1);
    expect(payload.events[0]!.payload).toEqual({ delta: bigText, mirror: true }); // 恰在上限：没被占位
    expect(payload.messages.map((m) => m.id)).toEqual(['m-big']);
    expect(payload.messages[0]!.bodyTruncated).toBe(true);
    expect(payload.agents).toHaveLength(SESSION_AGENTS_MAX);
    expect(payload.hasMore).toBe(true);
    expect(payload.pageMaxSeq).toBe(1);
    expect(wireBytes(payload)).toBeGreaterThan(SESSION_EVENTS_PAGE_ENVELOPE_MAX); // 例外页：一条就超页预算
    expect(wireBytes(payload)).toBeLessThan(3 * MIB);
    expect(jsonBytes(payload)).toBe(wireBytes(payload));
  });

  it('游标接线：丢了尾部事件 → pageMaxSeq = 最后返回事件的原始序号；主节点按它续拉，不卡死也不跳过', async () => {
    // 子节点：31 行里 30 条有效事件、各属一条消息（事件约 100 KiB、正文约 400 KiB——一页只装得下几条），
    // 中间夹一行 thinking_truncated（整行不发）
    const rows: SessionRawEvent[] = [];
    for (let seq = 1; seq <= 31; seq++) {
      rows.push(
        seq === 16
          ? { seq, messageId: 'm-15', eventType: 'thinking_truncated', payload: { delta: 'x' }, createdAt: seq }
          : { seq, messageId: `m-${seq}`, eventType: 'text_delta', payload: { delta: 'd'.repeat(100 * KIB) }, createdAt: seq },
      );
    }
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(({ afterSeq }) => {
      const events = rows.filter((e) => e.seq > afterSeq).slice(0, 500);
      const messageIds = [...new Set(events.map((e) => e.messageId))];
      return {
        events,
        messages: messageIds.map((id) => ({
          id,
          sender: 'owner',
          source: 'local',
          status: 'done' as const,
          body: 'c'.repeat(400 * KIB),
          createdAt: 1,
        })),
        hasMore: rows[rows.length - 1]!.seq > events[events.length - 1]!.seq,
      };
    });
    const { server } = await createServer({ readEvents });

    // 主节点的拉法：afterSeq = 上一页的 pageMaxSeq，拉到 hasMore 为假
    const received: number[] = [];
    const pages: Array<{ events: number; pageMaxSeq: number }> = [];
    let afterSeq = 0;
    let rounds = 0;
    for (;;) {
      rounds += 1;
      expect(rounds, '按游标续拉必须在有限页内追平（卡死保护）').toBeLessThan(50);
      const r = await server.handleSessionRequest(
        req(SESSION_RPC.events, { sessionId: 's-1', afterSeq, limit: 500 }),
      );
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const page = r.payload as SessionEventsRes;
      expect(
        wireBytes(page) <= SESSION_EVENTS_PAGE_ENVELOPE_MAX ||
          (page.events.length === 1 && wireBytes(page) < 3 * MIB),
      ).toBe(true);
      pages.push({ events: page.events.length, pageMaxSeq: page.pageMaxSeq });
      for (const e of page.events) received.push(e.seq);
      const previous = afterSeq;
      afterSeq = page.pageMaxSeq;
      expect(afterSeq, '游标每页都前进').toBeGreaterThan(previous);
      // 丢了尾部事件：游标落在最后返回事件的原始序号上
      if (page.events.length > 0) {
        expect(page.pageMaxSeq).toBe(page.events[page.events.length - 1]!.seq);
      }
      if (!page.hasMore) break;
    }

    // 确实是分多页、且每页都因页预算丢了尾部（数据库层的 500 条上限没碰到）
    expect(rounds).toBeGreaterThan(1);
    expect(pages.every((p) => p.events < 500)).toBe(true);
    expect(readEvents).toHaveBeenCalledTimes(rounds);
    // 不跳过、不重复：有效事件按序各到一次（thinking_truncated 那一行不在内）
    expect(received).toEqual(
      rows.filter((e) => e.eventType !== 'thinking_truncated').map((e) => e.seq),
    );
    expect(received[received.length - 1]).toBe(31);
  });

  it('没注入占位留痕端口时照常出页（可选端口）', async () => {
    const rawEvents: SessionRawEvent[] = [
      {
        seq: 3,
        messageId: 'm-1',
        eventType: 'tool_call_result',
        payload: { result: 'x'.repeat(SESSION_EVENT_WIRE_MAX + 10) },
        createdAt: 1,
      },
    ];
    const { server } = await createServer({
      readEvents: vi.fn<SessionServerPorts['readEvents']>(() => ({
        events: rawEvents,
        messages: [],
        hasMore: false,
      })),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200 }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const payload = r.payload as SessionEventsRes;
    expect(payload.events[0]!.payload).toEqual({
      truncated: true,
      originalBytes: expect.any(Number),
    });
    expect(payload.pageMaxSeq).toBe(3);
  });
});

// 请求方核对（hub 1.15 任务 6，设计 2026-12-27 §6.2）：hub 转发 session.* 时在载荷里权威置位
// fromNodeId（覆盖客户端携带值）；子节点读到字符串就核对它等于登记表里该会话的 owner_node_id，
// 不等按「未登记」同码同文应答（not_found，不泄露会话存在性）；载荷不带 → 维持只校验已登记。
describe('请求方核对（payload.fromNodeId）', () => {
  it('session.send：fromNodeId 等于登记的 owner → 照常；不等 → not_found（与未登记同码同文、零副作用）；缺失 → 维持只校验已登记', async () => {
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {});
    const { server } = await createServer({ sendRemoteMessage });
    const payload = (fromNodeId: string | number | undefined): Record<string, unknown> =>
      fromNodeId === undefined
        ? { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID }
        : { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID, fromNodeId };

    // 等于 owner → 照常发送
    expect(
      await server.handleSessionRequest(req(SESSION_RPC.send, payload(OWNER_NODE_ID))),
    ).toEqual({ ok: true, payload: { accepted: true, mode: 'turn' } });
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);

    // 不等于 owner → not_found，与「未登记」同码同文（不泄露），发送零副作用
    expect(
      await server.handleSessionRequest(req(SESSION_RPC.send, payload('n-not-the-owner'))),
    ).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
    expect(sendRemoteMessage).toHaveBeenCalledTimes(1);

    // 缺失 → 维持只校验已登记，照常发送
    expect(await server.handleSessionRequest(req(SESSION_RPC.send, payload(undefined)))).toEqual({
      ok: true,
      payload: { accepted: true, mode: 'turn' },
    });
    expect(sendRemoteMessage).toHaveBeenCalledTimes(2);
  });

  it('session.stop：fromNodeId 等于登记的 owner → 照常；不等 → not_found（stopSession 未被调）；缺失 → 维持只校验已登记', async () => {
    const stopSession = vi.fn<SessionServerPorts['stopSession']>();
    const { server } = await createServer({ stopSession });

    expect(
      await server.handleSessionRequest(req(SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: OWNER_NODE_ID })),
    ).toEqual({ ok: true, payload: { ok: true } });
    expect(
      await server.handleSessionRequest(req(SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: 'n-not-the-owner' })),
    ).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
    expect(await server.handleSessionRequest(req(SESSION_RPC.stop, { sessionId: 's-1' }))).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(stopSession).toHaveBeenCalledTimes(2);
    expect(stopSession).toHaveBeenNthCalledWith(1, 's-1');
    expect(stopSession).toHaveBeenNthCalledWith(2, 's-1');
  });

  it('session.events：fromNodeId 等于登记的 owner → 照常；不等 → not_found（readEvents 未被调）；缺失 → 维持只校验已登记', async () => {
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    }));
    const { server } = await createServer({ readEvents });
    const payload = (fromNodeId: string | undefined): Record<string, unknown> =>
      fromNodeId === undefined ? { sessionId: 's-1', afterSeq: 0, limit: 200 } : { sessionId: 's-1', afterSeq: 0, limit: 200, fromNodeId };

    expect(await server.handleSessionRequest(req(SESSION_RPC.events, payload(OWNER_NODE_ID)))).toEqual({
      ok: true,
      payload: { events: [], messages: [], agents: [], hasMore: false, pageMaxSeq: 0, peerNow: expect.any(Number) },
    });
    expect(
      await server.handleSessionRequest(req(SESSION_RPC.events, payload('n-not-the-owner'))),
    ).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
    expect(await server.handleSessionRequest(req(SESSION_RPC.events, payload(undefined)))).toEqual({
      ok: true,
      payload: { events: [], messages: [], agents: [], hasMore: false, pageMaxSeq: 0, peerNow: expect.any(Number) },
    });
    expect(readEvents).toHaveBeenCalledTimes(2);
    expect(readEvents).toHaveBeenNthCalledWith(1, { sessionId: 's-1', afterSeq: 0, limit: 200 });
    expect(readEvents).toHaveBeenNthCalledWith(2, { sessionId: 's-1', afterSeq: 0, limit: 200 });
  });

  it('fromNodeId 非字符串（旧 hub / 畸形载荷）→ 按「缺失」处理，维持只校验已登记', async () => {
    const { server } = await createServer({});
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID, fromNodeId: 42 }),
    );
    expect(r.ok).toBe(true);
  });

  it('载荷带 fromNodeId 但 owner 投影读不到（两判据同源，生产只在登记行被删的竞态分叉）→ fail-closed 按 not_found 拒绝', async () => {
    const { server } = await createServer({
      remoteOwnerOf: vi.fn<SessionServerPorts['remoteOwnerOf']>(() => null),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID, fromNodeId: OWNER_NODE_ID }),
    );
    expect(r).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
  });

  // 请求方不匹配的留痕（设计 2026-12-27 §6.2 配套）：应答仍是 not_found（同码同文、不泄露），
  // 子节点侧经可选端口 onRequesterMismatch 留痕——只带 method / sessionId / fromNodeId
  it('onRequesterMismatch：fromNodeId 是字符串且不等于 owner → 三方法各调一次，参数恰为 method / sessionId / fromNodeId；应答照旧 not_found', async () => {
    const onRequesterMismatch = vi.fn<NonNullable<SessionServerPorts['onRequesterMismatch']>>();
    const sendRemoteMessage = vi.fn<SessionServerPorts['sendRemoteMessage']>(async () => {});
    const stopSession = vi.fn<SessionServerPorts['stopSession']>();
    const readEvents = vi.fn<SessionServerPorts['readEvents']>(() => ({
      events: [],
      messages: [],
      hasMore: false,
    }));
    const { server } = await createServer({ onRequesterMismatch, sendRemoteMessage, stopSession, readEvents });
    const notTheOwner = 'n-not-the-owner';
    const cases: Array<[string, Record<string, unknown>]> = [
      [SESSION_RPC.send, { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID, fromNodeId: notTheOwner }],
      [SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: notTheOwner }],
      [SESSION_RPC.events, { sessionId: 's-1', afterSeq: 0, limit: 200, fromNodeId: notTheOwner }],
    ];

    for (const [method, payload] of cases) {
      const pending = server.handleSessionRequest(req(method, payload));
      // 留痕在应答之前：handleSessionRequest 返回时（应答 Promise 还没兑现）端口已被调
      expect(onRequesterMismatch).toHaveBeenLastCalledWith({ method, sessionId: 's-1', fromNodeId: notTheOwner });
      expect(await pending).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
    }
    expect(onRequesterMismatch).toHaveBeenCalledTimes(3);
    expect(onRequesterMismatch.mock.calls.map(([input]) => Object.keys(input).sort())).toEqual([
      ['fromNodeId', 'method', 'sessionId'],
      ['fromNodeId', 'method', 'sessionId'],
      ['fromNodeId', 'method', 'sessionId'],
    ]);
    // 不匹配的请求零副作用
    expect(sendRemoteMessage).not.toHaveBeenCalled();
    expect(stopSession).not.toHaveBeenCalled();
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('onRequesterMismatch：匹配（= owner）与缺失（不带 / 非字符串）→ 不调', async () => {
    const onRequesterMismatch = vi.fn<NonNullable<SessionServerPorts['onRequesterMismatch']>>();
    const { server } = await createServer({ onRequesterMismatch });
    const sendBase = { sessionId: 's-1', body: '你好', clientMessageId: VALID_UUID };
    const eventsBase = { sessionId: 's-1', afterSeq: 0, limit: 200 };

    const matched: Array<[string, Record<string, unknown>]> = [
      [SESSION_RPC.send, { ...sendBase, fromNodeId: OWNER_NODE_ID }],
      [SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: OWNER_NODE_ID }],
      [SESSION_RPC.events, { ...eventsBase, fromNodeId: OWNER_NODE_ID }],
    ];
    const missing: Array<[string, Record<string, unknown>]> = [
      [SESSION_RPC.send, sendBase],
      [SESSION_RPC.stop, { sessionId: 's-1' }],
      [SESSION_RPC.events, eventsBase],
      [SESSION_RPC.send, { ...sendBase, fromNodeId: 42 }],
      [SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: null }],
    ];
    for (const [method, payload] of [...matched, ...missing]) {
      expect((await server.handleSessionRequest(req(method, payload))).ok).toBe(true);
    }
    expect(onRequesterMismatch).not.toHaveBeenCalled();
  });

  it('onRequesterMismatch：owner 投影读不到而载荷带字符串 fromNodeId（fail-closed 分支）→ 同样留痕', async () => {
    const onRequesterMismatch = vi.fn<NonNullable<SessionServerPorts['onRequesterMismatch']>>();
    const { server } = await createServer({
      onRequesterMismatch,
      remoteOwnerOf: vi.fn<SessionServerPorts['remoteOwnerOf']>(() => null),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.stop, { sessionId: 's-1', fromNodeId: OWNER_NODE_ID }),
    );
    expect(r).toEqual({ ok: false, payload: { code: 'not_found', message: SESSION_ERROR_TEXT.notFound } });
    expect(onRequesterMismatch).toHaveBeenCalledTimes(1);
    expect(onRequesterMismatch).toHaveBeenCalledWith({
      method: SESSION_RPC.stop,
      sessionId: 's-1',
      fromNodeId: OWNER_NODE_ID,
    });
  });
});

// ── session.open（远端会话步 3「直接新建」的子节点一侧，设计 2026-12-30 §5.3）──────────
//
// 处理次序（任务书 C2）：形状校验（常量上限、members 1..8 恰一队长、fromNodeId fail-closed）
// → acceptTasks → allowGroupView → 同名工作空间 → 目标解析 → 建会话 → 登记所有者 → 应答。
// 请求方核对跳过：此刻还没有登记行（会话正在被创建），发起方身份由 hub 的组长 → 组员授权兜底；
// 建会成功后才把 fromNodeId 登记为所有者（session.send 的授权与步 2 的会话键转发都靠这张表）。
describe('session.open（远端会话步 3，设计 2026-12-30 §5.3）', () => {
  it('合法 agent 目标：建会话 → 登记所有者 → 成员快照 → 应答 { session: { sessionId, title, agents } }；title 缺省与 null 传 null、给定原样', async () => {
    const createChatSession = vi.fn<SessionServerPorts['createChatSession']>(() =>
      makeSessionRow({ id: 's-new', title: '投标', titleAuto: false }),
    );
    const sessionAgents = vi.fn<SessionServerPorts['sessionAgents']>(() => makeAgents(2));
    const registerOwner = vi.fn<SessionServerPorts['registerOwner']>();
    const { server, ports } = await createServer({ createChatSession, registerOwner, sessionAgents });

    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({
      ok: true,
      payload: { session: { sessionId: 's-new', title: '投标', agents: makeAgents(2) } },
    });
    expect(ports.workspaceIdByName).toHaveBeenCalledWith('项目甲');
    expect(ports.resolveAgentBySlug).toHaveBeenCalledWith('ws-1', 'general-assistant');
    expect(createChatSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: null,
      target: { type: 'agent', instanceId: 'inst-general' },
    });
    expect(registerOwner).toHaveBeenCalledWith({ sessionId: 's-new', ownerNodeId: 'n-master', groupId: 'g-1' });
    expect(sessionAgents).toHaveBeenCalledWith('s-new');
    // 次序锁：建会话 → 登记所有者 → 成员快照（应答前的最后一步）
    expect(createChatSession.mock.invocationCallOrder[0]).toBeLessThan(registerOwner.mock.invocationCallOrder[0]!);
    expect(registerOwner.mock.invocationCallOrder[0]).toBeLessThan(sessionAgents.mock.invocationCallOrder[0]!);

    // title: null 显式携带 → 同样按 null 传给建会（协议 title 可选，null 与缺省同义）
    await server.handleSessionRequest(req(SESSION_RPC.open, openPayload({ title: null })));
    expect(createChatSession).toHaveBeenLastCalledWith(expect.objectContaining({ title: null }));
    // title 给定 → 原样透传（不做 trim——主节点发起侧已按 createCollabSession 同款归一）
    await server.handleSessionRequest(req(SESSION_RPC.open, openPayload({ title: '投标' })));
    expect(createChatSession).toHaveBeenLastCalledWith(expect.objectContaining({ title: '投标' }));
  });

  it('团队目标：成员逐个按名解析 → createChatSession 收到 { type: members, instanceIds, leaderInstanceId = 队长的实例 }', async () => {
    const resolveAgentByName = vi.fn<SessionServerPorts['resolveAgentByName']>((_ws, name) =>
      name === '甲' ? 'inst-a' : name === '乙' ? 'inst-b' : null,
    );
    const { server, ports } = await createServer({ resolveAgentByName });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({
        target: { team: { members: [{ name: '甲', isLeader: true }, { name: '乙', isLeader: false }] } },
      })),
    );
    expect(r.ok).toBe(true);
    expect(resolveAgentByName).toHaveBeenCalledWith('ws-1', '甲');
    expect(resolveAgentByName).toHaveBeenCalledWith('ws-1', '乙');
    expect(ports.createChatSession).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: null,
      target: { type: 'members', instanceIds: ['inst-a', 'inst-b'], leaderInstanceId: 'inst-a' },
    });
  });

  it('同名工作空间不存在 → not_found「工作空间「X」不存在」，零建会话、零登记', async () => {
    const { server, ports } = await createServer({
      workspaceIdByName: vi.fn<SessionServerPorts['workspaceIdByName']>(() => null),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ workspaceName: '不存在' })),
    );
    expect(r).toEqual({ ok: false, payload: { code: 'not_found', message: '工作空间「不存在」不存在' } });
    expect(ports.createChatSession).not.toHaveBeenCalled();
    expect(ports.registerOwner).not.toHaveBeenCalled();
  });

  // 终审修复 B1 / B2（= 验收 D4 / D3）：建会收尾两步——广播会话列表 + 无团多成员
  // leader 基础作用域重配。可选端口：生产装配（session-server-ports）提供，不注入时
  // 行为不变（上方既有用例即不注入形态——旧装配零感知）。
  it('建会收尾两步：登记成功后调 notifySessionListChanged 与 reconfigureBaseLeader（次序在登记之后、应答之前）', async () => {
    const notifySessionListChanged = vi.fn<NonNullable<SessionServerPorts['notifySessionListChanged']>>();
    const reconfigureBaseLeader = vi.fn<NonNullable<SessionServerPorts['reconfigureBaseLeader']>>();
    const registerOwner = vi.fn<SessionServerPorts['registerOwner']>();
    const { server } = await createServer({ registerOwner, notifySessionListChanged, reconfigureBaseLeader });

    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r.ok).toBe(true);
    expect(notifySessionListChanged).toHaveBeenCalledTimes(1);
    expect(reconfigureBaseLeader).toHaveBeenCalledTimes(1);
    expect(reconfigureBaseLeader).toHaveBeenCalledWith('s-new');
    // 次序锁：登记所有者 → 广播 → 重配
    expect(registerOwner.mock.invocationCallOrder[0]).toBeLessThan(notifySessionListChanged.mock.invocationCallOrder[0]!);
    expect(notifySessionListChanged.mock.invocationCallOrder[0]).toBeLessThan(reconfigureBaseLeader.mock.invocationCallOrder[0]!);
  });

  it('登记所有者失败（internal 出口）→ 收尾两步零调用（不广播、不重配）', async () => {
    const notifySessionListChanged = vi.fn<NonNullable<SessionServerPorts['notifySessionListChanged']>>();
    const reconfigureBaseLeader = vi.fn<NonNullable<SessionServerPorts['reconfigureBaseLeader']>>();
    const { server } = await createServer({
      registerOwner: vi.fn<SessionServerPorts['registerOwner']>(() => {
        throw new Error('db locked');
      }),
      notifySessionListChanged,
      reconfigureBaseLeader,
    });

    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({ ok: false, payload: { code: 'internal', message: 'db locked' } });
    expect(notifySessionListChanged).not.toHaveBeenCalled();
    expect(reconfigureBaseLeader).not.toHaveBeenCalled();
  });

  // 复审后小项 ①：收尾两步各自兜底——此刻会话与所有者登记已落库，任一步抛错若上抛
  // 会落到应答器包装（client.ts）的 catch 变成 internal，主节点把「已成功」当失败重试
  // （open 无幂等是已知限制，对端再建一个会话）。失败只留一条 warn、应答照常 ok；
  // 两步互不牵连（一步抛错另一步照走）。
  it('收尾两步各自兜底：广播抛错 → 仍回 ok、重配照常调用、恰一条 warn', async () => {
    loggerWarnSpy.mockClear();
    const notifySessionListChanged = vi.fn<NonNullable<SessionServerPorts['notifySessionListChanged']>>(() => {
      throw new Error('broadcast boom');
    });
    const reconfigureBaseLeader = vi.fn<NonNullable<SessionServerPorts['reconfigureBaseLeader']>>();
    const { server } = await createServer({ notifySessionListChanged, reconfigureBaseLeader });

    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r.ok).toBe(true);
    expect(notifySessionListChanged).toHaveBeenCalledTimes(1);
    expect(reconfigureBaseLeader).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('广播'),
      expect.objectContaining({ sessionId: 's-new' }),
    );
  });

  it('收尾两步各自兜底：重配抛错 → 仍回 ok（广播已发）、恰一条 warn', async () => {
    loggerWarnSpy.mockClear();
    const notifySessionListChanged = vi.fn<NonNullable<SessionServerPorts['notifySessionListChanged']>>();
    const reconfigureBaseLeader = vi.fn<NonNullable<SessionServerPorts['reconfigureBaseLeader']>>(() => {
      throw new Error('reconfigure boom');
    });
    const { server } = await createServer({ notifySessionListChanged, reconfigureBaseLeader });

    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r.ok).toBe(true);
    expect(notifySessionListChanged).toHaveBeenCalledTimes(1);
    expect(reconfigureBaseLeader).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('重配'),
      expect.objectContaining({ sessionId: 's-new' }),
    );
  });

  it('slug 解析不到 → not_found「智能体「X」不可用」，零建会话', async () => {
    const { server, ports } = await createServer({
      resolveAgentBySlug: vi.fn<SessionServerPorts['resolveAgentBySlug']>(() => null),
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({
      ok: false,
      payload: { code: 'not_found', message: '智能体「general-assistant」不可用' },
    });
    expect(ports.createChatSession).not.toHaveBeenCalled();
  });

  it('成员名解析不到 → not_found「智能体「X」不存在或不可用」，零建会话', async () => {
    const { server, ports } = await createServer({
      resolveAgentByName: vi.fn<SessionServerPorts['resolveAgentByName']>(() => null),
    });
    const r = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({
        target: { team: { members: [{ name: '甲', isLeader: true }] } },
      })),
    );
    expect(r).toEqual({ ok: false, payload: { code: 'not_found', message: '智能体「甲」不存在或不可用' } });
    expect(ports.createChatSession).not.toHaveBeenCalled();
  });

  it('acceptTasks 假 → forbidden「该节点未开启「接受任务委派」」；查看开关与后续端口未被调（次序在形状校验之后、工作空间之前）', async () => {
    const { server, ports } = await createServer({
      acceptTasks: vi.fn<SessionServerPorts['acceptTasks']>(() => false),
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({ ok: false, payload: { code: 'forbidden', message: SESSION_ERROR_TEXT.openAcceptOff } });
    expect(ports.allowGroupView).not.toHaveBeenCalled();
    expect(ports.workspaceIdByName).not.toHaveBeenCalled();
    expect(ports.createChatSession).not.toHaveBeenCalled();
    expect(ports.registerOwner).not.toHaveBeenCalled();
  });

  it('allowGroupView 假 → forbidden「该节点关闭了「允许本组查看」…」且零建会话——否则会话建得成、此后 events 恒 forbidden，每次发起都在对端留看不到的会话', async () => {
    const { server, ports } = await createServer({
      allowGroupView: vi.fn<SessionServerPorts['allowGroupView']>(() => false),
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({ ok: false, payload: { code: 'forbidden', message: SESSION_ERROR_TEXT.openViewOff } });
    expect(ports.workspaceIdByName).not.toHaveBeenCalled();
    expect(ports.createChatSession).not.toHaveBeenCalled();
    expect(ports.registerOwner).not.toHaveBeenCalled();
  });

  it('形状校验：title 201 字符 / workspaceName 256 字符 / members 9 人 / 两个队长 / 零队长 → bad_request，零建会话；恰在上限的通过形状校验（多字节中文的边界见下面两条）', async () => {
    // 工作空间按真实名字命中（边界用例要区分「形状没过」与「形状过了但空间不存在」）
    const { server, ports } = await createServer({
      workspaceIdByName: vi.fn<SessionServerPorts['workspaceIdByName']>((name) =>
        name === '项目甲' ? 'ws-1' : null,
      ),
    });
    const bad = async (payload: Record<string, unknown>, message?: RegExp): Promise<void> => {
      const r = await server.handleSessionRequest(req(SESSION_RPC.open, payload));
      expect(r.ok, JSON.stringify(Object.keys(payload))).toBe(false);
      if (r.ok) return;
      expect(r.payload.code).toBe('bad_request');
      if (message !== undefined) expect(r.payload.message).toMatch(message);
    };

    await bad(openPayload({ title: 'a'.repeat(SESSION_OPEN_TITLE_MAX + 1) })); // title 201 字符
    await bad(openPayload({ workspaceName: 'a'.repeat(SESSION_OPEN_WORKSPACE_MAX + 1) })); // 256 字符
    await bad(openPayload({
      target: {
        team: {
          members: Array.from({ length: SESSION_OPEN_MEMBERS_MAX + 1 }, (_, i) => ({
            name: `成员${i}`,
            isLeader: i === 0,
          })),
        },
      },
    })); // members 9 人（上限 8）
    await bad(openPayload({
      target: { team: { members: [{ name: '甲', isLeader: true }, { name: '乙', isLeader: true }] } },
    }), /恰有一个队长/);
    await bad(openPayload({
      target: { team: { members: [{ name: '甲', isLeader: false }] } },
    }), /恰有一个队长/);

    // 边界：恰在上限的 title 通过形状校验并建会；恰在上限的 workspaceName 形状通过、
    // 落到「同名工作空间不存在」的 not_found（不再是 bad_request）
    const titleAtMax = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ title: 'a'.repeat(SESSION_OPEN_TITLE_MAX) })),
    );
    expect(titleAtMax.ok).toBe(true);
    const wsAtMax = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ workspaceName: 'a'.repeat(SESSION_OPEN_WORKSPACE_MAX) })),
    );
    expect(wsAtMax.ok).toBe(false);
    if (!wsAtMax.ok) expect(wsAtMax.payload.code).toBe('not_found');
    expect(ports.createChatSession).toHaveBeenCalledTimes(1);
  });

  // 上限口径与 hub 的 boundedStr 同口径——码元（length），不是 UTF-8 字节：hub 是线上上限的
  // 权威，子节点不得比 hub 更严。多字节中文是区分两种口径的探针：150 个汉字 = 150 码元 /
  // 450 字节，按码元放行、按字节会 bad_request——这条用例钉住码元口径。
  it('上限按码元计：150 / 200 个汉字的标题过形状校验（按字节计它们会被误拒）；201 个汉字 → bad_request', async () => {
    const { server, ports } = await createServer({});
    for (const chars of [150, SESSION_OPEN_TITLE_MAX]) {
      const r = await server.handleSessionRequest(
        req(SESSION_RPC.open, openPayload({ title: '汉'.repeat(chars) })),
      );
      expect(r.ok, `${chars} 个汉字 = ${chars} 码元（UTF-8 ${chars * 3} 字节）应放行`).toBe(true);
    }
    expect(ports.createChatSession).toHaveBeenCalledTimes(2);

    const over = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ title: '汉'.repeat(SESSION_OPEN_TITLE_MAX + 1) })),
    );
    expect(over).toMatchObject({ ok: false, payload: { code: 'bad_request' } });
    expect(ports.createChatSession).toHaveBeenCalledTimes(2); // 零建会话
  });

  it('工作空间名上限按码元计：255 个汉字形状通过（落到 not_found）；256 个汉字 → bad_request', async () => {
    const { server, ports } = await createServer({
      workspaceIdByName: vi.fn<SessionServerPorts['workspaceIdByName']>(() => null),
    });
    const atMax = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ workspaceName: '空'.repeat(SESSION_OPEN_WORKSPACE_MAX) })),
    );
    expect(atMax.ok).toBe(false);
    if (!atMax.ok) expect(atMax.payload.code).toBe('not_found'); // 形状已过、空间不存在
    const over = await server.handleSessionRequest(
      req(SESSION_RPC.open, openPayload({ workspaceName: '空'.repeat(SESSION_OPEN_WORKSPACE_MAX + 1) })),
    );
    expect(over).toMatchObject({ ok: false, payload: { code: 'bad_request' } });
    expect(ports.createChatSession).not.toHaveBeenCalled();
  });

  it('fromNodeId 缺失 / 非字符串 / 空串 / null → bad_request（fail-closed：拿不到发起方就不能登记所有者，不建会话）', async () => {
    const { server, ports } = await createServer({});
    for (const fromNodeId of [undefined, 42, '', null]) {
      const payload = { ...openPayload() };
      if (fromNodeId === undefined) delete payload.fromNodeId;
      else payload.fromNodeId = fromNodeId;
      const r = await server.handleSessionRequest(req(SESSION_RPC.open, payload));
      expect(r.ok, `fromNodeId = ${String(fromNodeId)}`).toBe(false);
      if (!r.ok) expect(r.payload.code).toBe('bad_request');
    }
    expect(ports.createChatSession).not.toHaveBeenCalled();
    expect(ports.registerOwner).not.toHaveBeenCalled();
  });

  it('target 形状非法（两形态同场 / 都缺 / agentSlug 非法 / members 非数组 / 成员项缺名字或 isLeader 非布尔）→ bad_request', async () => {
    const { server, ports } = await createServer({});
    const bad = async (target: Record<string, unknown>, message?: RegExp): Promise<void> => {
      const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload({ target })));
      expect(r.ok, JSON.stringify(target)).toBe(false);
      if (r.ok) return;
      expect(r.payload.code).toBe('bad_request');
      if (message !== undefined) expect(r.payload.message).toMatch(message);
    };

    await bad({ agentSlug: 'x', team: { members: [{ name: '甲', isLeader: true }] } }, /二选一/);
    await bad({}, /二选一/);
    await bad({ agentSlug: '' });
    await bad({ agentSlug: 42 });
    await bad({ team: { members: 'not-array' } }, /必须是数组/);
    await bad({ team: { members: [{ name: '', isLeader: true }] } }, /name/);
    await bad({ team: { members: [{ name: '甲', isLeader: 'yes' }] } }, /isLeader/);
    expect(ports.createChatSession).not.toHaveBeenCalled();
  });

  it('open 不走请求方核对（还没有登记行，hub 的组长授权兜底）：isRemoteOwnedSession / remoteOwnerOf 未被调', async () => {
    const { server, ports } = await createServer({});
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r.ok).toBe(true);
    expect(ports.isRemoteOwnedSession).not.toHaveBeenCalled();
    expect(ports.remoteOwnerOf).not.toHaveBeenCalled();
  });

  it('createChatSession 抛错 → internal + 错误原文，registerOwner 未被调', async () => {
    const { server, ports } = await createServer({
      createChatSession: vi.fn<SessionServerPorts['createChatSession']>(() => {
        throw new Error('成员不存在或不属于当前工作空间');
      }),
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({
      ok: false,
      payload: { code: 'internal', message: '成员不存在或不属于当前工作空间' },
    });
    expect(ports.registerOwner).not.toHaveBeenCalled();
  });

  it('registerOwner 抛错 → internal + 错误原文（会话已建、登记失败——hub 照常结算失败应答但不落归属行，子节点留下无登记的普通本机会话；主节点可重试，open 不做幂等是已知限制）', async () => {
    const { server } = await createServer({
      registerOwner: vi.fn<SessionServerPorts['registerOwner']>(() => {
        throw new Error('FOREIGN KEY constraint failed');
      }),
    });
    const r = await server.handleSessionRequest(req(SESSION_RPC.open, openPayload()));
    expect(r).toEqual({
      ok: false,
      payload: { code: 'internal', message: 'FOREIGN KEY constraint failed' },
    });
  });
});
