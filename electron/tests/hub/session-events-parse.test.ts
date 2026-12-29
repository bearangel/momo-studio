// electron/tests/hub/session-events-parse.test.ts
//
// session.events 应答解析（远端会话 · 步 1 任务 7）纯函数锁：
//   - 页对象本身与 { ok:true, payload:<页> } 两种合法输入各解析成一页、字段逐一保留
//   - 结构不成形 → { ok:false, code:'malformed', message }
//   - eventType 任意非空字符串都接受（未知类型向前兼容）
//   - 消息头 source 缺键或不在并集里 → 归一为非 hub（local）
//   - 消息头 bodyTruncated 布尔或缺失合法（true / false 都原样保留）、其它类型（含 null）→ malformed（hub 1.15 任务 4）
//   - 可选字段 peerNow（子节点装配完这一页后的时钟，时钟偏移校正）：非负安全整数才带出，
//     其余（浮点 / 字符串 / 负数 / 超出安全整数）静默丢弃、页不判畸形
import { describe, expect, it } from 'vitest';
import {
  parseSessionEventsResponse,
  parseSessionSendResponse,
  type SessionEventsRes,
} from '../../src/main/hub/session-wire';

function validPage(): SessionEventsRes {
  return {
    events: [
      {
        seq: 11,
        messageId: 'm-1',
        eventType: 'text_delta',
        payload: { delta: '你好', n: 1 },
        createdAt: 1700000000000,
      },
      {
        seq: 12,
        messageId: 'm-1',
        eventType: 'future_event_type',
        payload: {},
        createdAt: 1700000000001,
      },
    ],
    messages: [
      {
        id: 'm-1',
        sender: 'agent-x',
        senderSlug: 'coder',
        senderName: 'Coder',
        source: 'local',
        status: 'streaming',
        body: '',
        createdAt: 1700000000000,
      },
      {
        id: 'm-2',
        sender: 'owner',
        source: 'hub',
        status: 'done',
        body: '在',
        createdAt: 1700000000002,
      },
    ],
    agents: [{ slug: 'coder', name: 'Coder', isLeader: false, modelName: 'gpt-5' }],
    hasMore: true,
    pageMaxSeq: 12,
  };
}

describe('parseSessionEventsResponse 合法输入', () => {
  it('页对象本身解析成一页，字段逐一保留', () => {
    const page = validPage();
    expect(parseSessionEventsResponse(page)).toEqual({ ok: true, page });
  });

  it('{ ok:true, payload:<页> } 解析成同一页', () => {
    const page = validPage();
    expect(parseSessionEventsResponse({ ok: true, payload: page })).toEqual({ ok: true, page });
  });

  it('未知 eventType 原样通过（向前兼容）', () => {
    const page = validPage();
    const parsed = parseSessionEventsResponse(page);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.events[1]?.eventType).toBe('future_event_type');
  });

  it('缺省 pageMaxSeq（旧子节点不带）→ 用页内事件最大 seq 补齐', () => {
    const { pageMaxSeq: _omitted, ...withoutField } = validPage();
    const parsed = parseSessionEventsResponse(withoutField);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.pageMaxSeq).toBe(12);
  });

  it('缺省 pageMaxSeq 且页内无事件 → 补齐为 0', () => {
    const parsed = parseSessionEventsResponse({
      events: [],
      messages: [],
      agents: [],
      hasMore: false,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.pageMaxSeq).toBe(0);
  });

  it('pageMaxSeq 为 0 合法（原样保留）', () => {
    const parsed = parseSessionEventsResponse({ ...validPage(), pageMaxSeq: 0 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.pageMaxSeq).toBe(0);
  });

  it('消息头 bodyTruncated: true 合法且字段保留（hub 1.15 任务 4）', () => {
    const parsed = parseSessionEventsResponse({
      events: [],
      messages: [
        {
          id: 'm-1',
          sender: 'agent-x',
          source: 'hub',
          status: 'done',
          body: '正文前半段……',
          createdAt: 1,
          bodyTruncated: true,
        },
      ],
      agents: [],
      hasMore: false,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.messages[0]?.bodyTruncated).toBe(true);
  });

  it('消息头 bodyTruncated: false 合法且原样保留——键还在、值仍是 false（与缺键分得清，hub 1.15 任务 9a）', () => {
    const head = {
      id: 'm-1',
      sender: 'agent-x',
      source: 'hub' as const,
      status: 'done' as const,
      body: '正文',
      createdAt: 1,
      bodyTruncated: false,
    };
    const parsed = parseSessionEventsResponse({ events: [], messages: [head], agents: [], hasMore: false });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.messages).toEqual([head]);
  });

  it('消息头 source 缺键或非法值 → 归一为 local（非 hub）', () => {
    const parsed = parseSessionEventsResponse({
      events: [],
      messages: [
        { id: 'm-a', sender: 'owner', status: 'done', body: 'x', createdAt: 1 },
        { id: 'm-b', sender: 'owner', source: 'weird', status: 'done', body: 'y', createdAt: 2 },
      ],
      agents: [],
      hasMore: false,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.page.messages[0]?.source).toBe('local');
      expect(parsed.page.messages[1]?.source).toBe('local');
    }
  });
});

describe('peerNow（对端时钟，时钟偏移校正）', () => {
  it('peerNow 是非负安全整数 → 带出', () => {
    // 值须不早于页内任何头的 createdAt（诚实子节点的形状：装配时刻 ≥ 每一行的落库时刻）
    const parsed = parseSessionEventsResponse({ ...validPage(), peerNow: 1_700_000_000_003 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.peerNow).toBe(1_700_000_000_003);
  });

  it('peerNow 为 0 → 带出（下界：非负安全整数含 0；页内无头，一致性闸无约束）', () => {
    const parsed = parseSessionEventsResponse({
      events: [],
      messages: [],
      agents: [],
      hasMore: false,
      peerNow: 0,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.peerNow).toBe(0);
  });

  it('peerNow 小于某个头的 createdAt（不自洽）→ 丢弃且不判畸形（一致性闸，设计附录 C.5）', () => {
    // 第二个头的 createdAt 是 1_700_000_000_002 > peerNow——诚实子节点不会出现：
    // 装配时刻比页内某行的落库时刻还早，说明时钟回拨或值不可信，按「无偏移」处理
    const parsed = parseSessionEventsResponse({ ...validPage(), peerNow: 1_700_000_000_001 });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect('peerNow' in parsed.page).toBe(false);
  });

  it('全部头的 createdAt 恰等于 peerNow → 带出（一致性闸边界：装配时刻取到最后一行的时刻）', () => {
    const page = validPage();
    const peerNow = 1_700_000_000_002;
    const parsed = parseSessionEventsResponse({
      ...page,
      peerNow,
      messages: page.messages.map((m) => ({ ...m, createdAt: peerNow })),
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.page.peerNow).toBe(peerNow);
  });

  it.each([
    ['浮点数', 1.5],
    ['字符串', '1700000000000'],
    ['负数', -1],
    ['超出安全整数', Number.MAX_SAFE_INTEGER + 1],
  ])('peerNow 是%s → 丢弃且不判畸形', (_label, bad) => {
    // 用无头空页：页内有头时 1.5 / -1 会被一致性闸先丢掉，删掉类型 / 下界检查这两例也不再红
    //（闸的锁在上一组）；空页让每例只考自己那一道检查
    const parsed = parseSessionEventsResponse({ events: [], messages: [], agents: [], hasMore: false, peerNow: bad });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect('peerNow' in parsed.page).toBe(false);
  });
});

describe('parseSessionEventsResponse 不成形', () => {
  const page = validPage;

  const cases: Array<{ name: string; input: unknown }> = [
    { name: '原始值 null', input: null },
    { name: '原始值不是对象', input: 'not a page' },
    { name: '包装 ok:true 但 payload 不是对象', input: { ok: true, payload: null } },
    { name: '包装 ok:false', input: { ok: false, code: 'not_found', message: 'x' } },
    { name: 'events 不是数组', input: { ...page(), events: {} } },
    { name: 'messages 不是数组', input: { ...page(), messages: 'x' } },
    { name: 'agents 不是数组', input: { ...page(), agents: {} } },
    { name: 'hasMore 不是布尔值', input: { ...page(), hasMore: 'yes' } },
    { name: 'pageMaxSeq 为负', input: { ...page(), pageMaxSeq: -1 } },
    { name: 'pageMaxSeq 不是整数', input: { ...page(), pageMaxSeq: 1.5 } },
    { name: 'pageMaxSeq 不是数字', input: { ...page(), pageMaxSeq: '12' } },
    { name: 'pageMaxSeq 为 null', input: { ...page(), pageMaxSeq: null } },
    { name: 'pageMaxSeq 存在但 undefined', input: { ...page(), pageMaxSeq: undefined } },
    {
      name: 'pageMaxSeq 不是安全整数',
      input: { ...page(), pageMaxSeq: Number.MAX_SAFE_INTEGER + 1 },
    },
    {
      name: '单个事件缺 seq',
      input: {
        ...page(),
        events: [{ messageId: 'm-1', eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 seq 为 0',
      input: {
        ...page(),
        events: [{ seq: 0, messageId: 'm-1', eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 seq 为负',
      input: {
        ...page(),
        events: [{ seq: -1, messageId: 'm-1', eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 seq 不是安全整数',
      input: {
        ...page(),
        events: [{ seq: 1.5, messageId: 'm-1', eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 messageId 为空串',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: '', eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件缺 messageId',
      input: {
        ...page(),
        events: [{ seq: 1, eventType: 'text_delta', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 eventType 为空串',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: 'm-1', eventType: '', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件缺 eventType',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: 'm-1', payload: {}, createdAt: 1 }],
      },
    },
    {
      name: '事件 payload 为数组',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: 'm-1', eventType: 'text_delta', payload: [], createdAt: 1 }],
      },
    },
    {
      name: '事件 payload 为 null',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: 'm-1', eventType: 'text_delta', payload: null, createdAt: 1 }],
      },
    },
    {
      name: '事件 payload 为字符串',
      input: {
        ...page(),
        events: [{ seq: 1, messageId: 'm-1', eventType: 'text_delta', payload: 'x', createdAt: 1 }],
      },
    },
    {
      name: '消息头 id 为空串',
      input: {
        ...page(),
        messages: [
          { id: '', sender: 'owner', source: 'local', status: 'done', body: '', createdAt: 1 },
        ],
      },
    },
    {
      name: '消息头 status 不在四值之内',
      input: {
        ...page(),
        messages: [
          { id: 'm-1', sender: 'owner', source: 'local', status: 'unknown', body: '', createdAt: 1 },
        ],
      },
    },
    {
      name: '消息头缺 status',
      input: {
        ...page(),
        messages: [{ id: 'm-1', sender: 'owner', source: 'local', body: '', createdAt: 1 }],
      },
    },
    {
      name: '消息头 bodyTruncated 不是布尔值（hub 1.15 任务 4）',
      input: {
        ...page(),
        messages: [
          {
            id: 'm-1',
            sender: 'owner',
            source: 'local',
            status: 'done',
            body: 'x',
            createdAt: 1,
            bodyTruncated: 'yes',
          },
        ],
      },
    },
    {
      name: '消息头 bodyTruncated 为 null（不是「缺键」，hub 1.15 任务 9a）',
      input: {
        ...page(),
        messages: [
          {
            id: 'm-1',
            sender: 'owner',
            source: 'local',
            status: 'done',
            body: 'x',
            createdAt: 1,
            bodyTruncated: null,
          },
        ],
      },
    },
    {
      name: '成员项形状不成形',
      input: { ...page(), agents: [{ slug: 'coder', name: 'Coder', isLeader: 'yes', modelName: null }] },
    },
  ];

  for (const c of cases) {
    it(c.name + ' → malformed', () => {
      const parsed = parseSessionEventsResponse(c.input);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.code).toBe('malformed');
        expect(parsed.message.length).toBeGreaterThan(0);
      }
    });
  }
});

describe('parseSessionSendResponse（session.send 应答解析）', () => {
  it('{ accepted:true, mode:"steer" } → { ok:true, mode:"steer" }', () => {
    expect(parseSessionSendResponse({ accepted: true, mode: 'steer' })).toEqual({
      ok: true,
      mode: 'steer',
    });
  });

  it('{ ok:true, payload:{ accepted:true, mode:"turn" } } 兼容包装', () => {
    expect(
      parseSessionSendResponse({ ok: true, payload: { accepted: true, mode: 'turn' } }),
    ).toEqual({ ok: true, mode: 'turn' });
  });

  it('mode 缺省 → { ok:true }（不产生 mode 键）', () => {
    const parsed = parseSessionSendResponse({ accepted: true });
    expect(parsed).toEqual({ ok: true });
    if (parsed.ok) expect('mode' in parsed).toBe(false);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['字符串', 'accepted'],
    ['数组', []],
    ['空对象', {}],
    ['accepted 非 true', { accepted: false }],
    ['accepted 缺键', { mode: 'turn' }],
    ['mode 非法', { accepted: true, mode: 'wait' }],
    ['失败包装 ok:false', { ok: false, code: 'node_offline', message: '对端离线' }],
    ['包装 payload 缺失', { ok: true }],
  ])('不成形（%s）→ { ok:false, code:"malformed", message }', (_label, raw) => {
    const parsed = parseSessionSendResponse(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.code).toBe('malformed');
      expect(parsed.message.length).toBeGreaterThan(0);
    }
  });
});
