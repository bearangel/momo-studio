// electron/tests/hub/session-page-budget.test.ts
//
// session.events 应答页的信封预算（hub 1.15 任务 5，设计 2026-12-27 §6.1）纯函数锁——四层防线与游标：
//   - wireBytes：序列化后的 UTF-8 字节数（引号、转义、多字节都算进去）
//   - capEventForWire（第 1 层）：单条事件序列化 > 2 MiB → 载荷换占位 { truncated, originalBytes }，
//     seq / messageId / eventType / createdAt 不动；≤ 上限原样
//   - capHeadForWire（第 2 层）：JSON.stringify(body) > 512 KiB → 截到上限内的最长前缀（截点不拆
//     代理对）+ bodyTruncated: true
//   - fitEventsPage（第 3、4 层 + 游标）：成员清单截到 64 条；整页序列化 > 2.5 MiB 从尾部丢事件
//     （每次至少留一条）、无引用的消息头一并丢、hasMore = true；游标三条——没丢事件 = 原始最大序号、
//     丢了 = 最后返回事件的原始序号、没有事件 = 原始最大序号
//
// 度量全是真字节、真 JSON：页、事件、正文的大小断言一律用 Buffer.byteLength(JSON.stringify(x), 'utf8')
// 的独立写法复算（jsonBytes），只有 wireBytes 自己那组用例才拿手算的字节数去对——不让被测函数自证。
import { describe, expect, it } from 'vitest';
import {
  capEventForWire,
  capHeadForWire,
  fitEventsPage,
  wireBytes,
  type SessionPageToFit,
} from '../../src/main/hub/session-page-budget';
import {
  SESSION_AGENTS_MAX,
  SESSION_EVENTS_PAGE_ENVELOPE_MAX,
  SESSION_EVENT_WIRE_MAX,
  SESSION_HEAD_BODY_MAX,
  type SessionEventWire,
  type SessionMessageHead,
  type SessionRemoteAgent,
} from '../../src/main/hub/session-wire';

const THREE_MIB = 3 * 1024 * 1024;
const KIB = 1024;
const MIB = 1024 * 1024;

/** 独立复算序列化后的 UTF-8 字节数（不经被测的 wireBytes） */
function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
}

function head(id: string, body: string): SessionMessageHead {
  return { id, sender: 'owner', source: 'local', status: 'done', body, createdAt: 1_700_000_000_000 };
}

/** 序列化后恰为 bytes 字节的事件（ASCII 文本填充——每个字符 1 字节、不转义） */
function wireEvent(bytes: number, seq: number, messageId: string): SessionEventWire {
  const skeleton: SessionEventWire = {
    seq,
    messageId,
    eventType: 'tool_call_result',
    payload: { text: '' },
    createdAt: 1_700_000_000_000,
  };
  const overhead = jsonBytes(skeleton);
  if (bytes < overhead) throw new Error(`测试夹具：目标字节数 ${bytes} 小于事件骨架的 ${overhead}`);
  return { ...skeleton, payload: { text: 'a'.repeat(bytes - overhead) } };
}

/** JSON.stringify(body) 恰为 bodyBytes 字节的消息头（两个引号各占 1 字节） */
function wireHead(id: string, bodyBytes: number): SessionMessageHead {
  return head(id, 'b'.repeat(bodyBytes - 2));
}

function makeAgents(count: number): SessionRemoteAgent[] {
  return Array.from({ length: count }, (_, i) => ({
    slug: `agent-${i}`,
    name: `成员 ${i}`,
    isLeader: i === 0,
    modelName: null,
  }));
}

/** 有没有孤立代理（码点被拆开） */
function isWellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** 定长混合正文：单字节 / 多字节 / 代理对 / 需转义字符按线性同余确定性铺开 */
function mixedBody(seed: number, length: number): string {
  const alphabet = ['a', 'Z', ' ', '汉', '字', '😀', '🎉', '"', '\n', '\\', '\t', '\u0001', 'é', '𝄞'];
  let state = seed >>> 0;
  let out = '';
  while (out.length < length) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[state % alphabet.length];
  }
  return out;
}

/** 断言 cut 是 body 按「序列化后字节 ≤ SESSION_HEAD_BODY_MAX」截出的最长合法前缀 */
function expectMaximalCappedPrefix(body: string, cut: string): void {
  expect(body.startsWith(cut)).toBe(true);
  expect(cut.length).toBeLessThan(body.length);
  expect(jsonBytes(cut)).toBeLessThanOrEqual(SESSION_HEAD_BODY_MAX);
  // 截点在码点边界：没有孤立代理（真 JSON 里孤立代理会被转义成 \udXXX）
  expect(isWellFormed(cut)).toBe(true);
  expect(JSON.stringify(cut)).not.toMatch(/\\u[dD][0-9a-fA-F]{3}/);
  // 最长：再放进下一个码点就超
  const next = String.fromCodePoint(body.codePointAt(cut.length)!);
  expect(jsonBytes(cut + next)).toBeGreaterThan(SESSION_HEAD_BODY_MAX);
}

describe('wireBytes', () => {
  it('wireBytes = 序列化后的 UTF-8 字节数：引号、转义、多字节都算；不可序列化的顶层值记 0', () => {
    expect(wireBytes('a')).toBe(3); // "a"
    expect(wireBytes('汉')).toBe(5); // 两个引号 + 3 字节
    expect(wireBytes('"')).toBe(4); // "\""
    expect(wireBytes('\n')).toBe(4); // "\n"
    expect(wireBytes('\u0000')).toBe(8); // "\u0000"
    expect(wireBytes({})).toBe(2);
    expect(wireBytes(null)).toBe(4);
    expect(wireBytes([1, { a: 'b' }])).toBe(13); // [1,{"a":"b"}]
    expect(wireBytes(undefined)).toBe(0);
    // 与独立写法一致
    const sample = { s: '汉"\\\n😀', n: 1, b: true, a: [null, 'x'] };
    expect(wireBytes(sample)).toBe(jsonBytes(sample));
  });
});

describe('capEventForWire（第 1 层：单条事件上限）', () => {
  it('单条事件序列化 > 2 MiB → payload 换成占位、其余字段不变；≤ 上限的原样', () => {
    // 恰在上限：原样（同一引用，不复制）
    const atMax = wireEvent(SESSION_EVENT_WIRE_MAX, 7, 'm-1');
    expect(jsonBytes(atMax)).toBe(SESSION_EVENT_WIRE_MAX);
    expect(capEventForWire(atMax)).toBe(atMax);
    expect(atMax.payload.text).toHaveLength(SESSION_EVENT_WIRE_MAX - jsonBytes({ ...atMax, payload: { text: '' } }));

    // 多 1 字节：占位
    const over = wireEvent(SESSION_EVENT_WIRE_MAX + 1, 7, 'm-1');
    expect(jsonBytes(over)).toBe(SESSION_EVENT_WIRE_MAX + 1);
    const out = capEventForWire(over);
    expect(out).not.toBe(over);
    expect(out).toEqual({
      seq: 7,
      messageId: 'm-1',
      eventType: 'tool_call_result',
      payload: { truncated: true, originalBytes: SESSION_EVENT_WIRE_MAX + 1 },
      createdAt: 1_700_000_000_000,
    });
    expect(Object.keys(out.payload)).toEqual(['truncated', 'originalBytes']);
    expect(Object.keys(out)).toEqual(Object.keys(over));
    expect(jsonBytes(out)).toBeLessThan(1024);
    // 入参不被改动
    expect(jsonBytes(over)).toBe(SESSION_EVENT_WIRE_MAX + 1);
    expect(over.payload.truncated).toBeUndefined();
    // 幂等：占位后的事件再过一遍不变
    expect(capEventForWire(out)).toBe(out);
  });

  it('originalBytes 是序列化后的字节数，不是字符串长度：多字节汉字、需转义的引号都按线上字节算', () => {
    // 70 万个汉字：字符串长度 70 万（远小于 2 MiB），线上 2.1 MB + 信封
    const cjk: SessionEventWire = {
      seq: 1,
      messageId: 'm-1',
      eventType: 'tool_call_result',
      payload: { result: '汉'.repeat(700_000) },
      createdAt: 1,
    };
    const text = cjk.payload.result as string;
    expect(text.length).toBeLessThan(SESSION_EVENT_WIRE_MAX);
    expect(jsonBytes(cjk)).toBeGreaterThan(SESSION_EVENT_WIRE_MAX);
    const cjkOut = capEventForWire(cjk);
    expect(cjkOut.payload).toEqual({ truncated: true, originalBytes: jsonBytes(cjk) });
    expect(cjkOut.payload.originalBytes as number).toBeGreaterThan(text.length);

    // 110 万个引号：每个线上占 2 字节
    const quotes: SessionEventWire = {
      ...cjk,
      payload: { result: '"'.repeat(1_100_000) },
    };
    expect(jsonBytes(quotes)).toBe(2 * 1_100_000 + jsonBytes({ ...quotes, payload: { result: '' } }));
    const quotesOut = capEventForWire(quotes);
    expect(quotesOut.payload).toEqual({ truncated: true, originalBytes: jsonBytes(quotes) });
  });
});

describe('capHeadForWire（第 2 层：消息头正文上限）', () => {
  it('正文 JSON.stringify 后 > 512 KiB → 截到上限内、bodyTruncated=true、截点在 UTF-8 字符边界（含emoji）；含大量引号/换行的正文按转义后字节算', () => {
    // 边界：wireBytes(body) 恰为上限 → 原样（同一引用）；多 1 字节 → 截
    const fits = wireHead('m-1', SESSION_HEAD_BODY_MAX);
    expect(jsonBytes(fits.body)).toBe(SESSION_HEAD_BODY_MAX);
    expect(capHeadForWire(fits)).toBe(fits);

    const oneOver = wireHead('m-1', SESSION_HEAD_BODY_MAX + 1);
    const cut = capHeadForWire(oneOver);
    expect(cut).not.toBe(oneOver);
    expect(cut).toEqual({ ...oneOver, body: 'b'.repeat(SESSION_HEAD_BODY_MAX - 2), bodyTruncated: true });
    expect(Object.keys(cut)).toEqual([...Object.keys(oneOver), 'bodyTruncated']);
    expect(jsonBytes(cut.body)).toBe(SESSION_HEAD_BODY_MAX);
    // 入参不被改动
    expect(oneOver.bodyTruncated).toBeUndefined();
    expect(jsonBytes(oneOver.body)).toBe(SESSION_HEAD_BODY_MAX + 1);
    // 幂等
    expect(capHeadForWire(cut)).toBe(cut);

    // emoji：一个码点 2 个码元、线上 4 字节——截点必须落在码点边界
    const emojiBody = '😀'.repeat(131_072 + 1000);
    const emojiCut = capHeadForWire(head('m-emoji', emojiBody));
    expect(emojiCut.body).toBe('😀'.repeat(131_071)); // 4 × 131071 + 2 = 上限 − 2，再多一个就超
    expect(emojiCut.bodyTruncated).toBe(true);
    expectMaximalCappedPrefix(emojiBody, emojiCut.body);

    // 引号 / 换行：每个线上占 2 字节。131072 对 = 上限 + 2 字节 → 截；字符串长度只有上限的一半
    const quoteBody = '"\n'.repeat(SESSION_HEAD_BODY_MAX / 4);
    expect(quoteBody.length).toBeLessThan(SESSION_HEAD_BODY_MAX);
    const quoteCut = capHeadForWire(head('m-quote', quoteBody));
    expect(quoteCut.body).toBe(`${'"\n'.repeat(131_071)}"`); // 131071 对 + 1 个引号 = 恰为上限
    expect(jsonBytes(quoteCut.body)).toBe(SESSION_HEAD_BODY_MAX);
    expect(quoteCut.bodyTruncated).toBe(true);
    expectMaximalCappedPrefix(quoteBody, quoteCut.body);

    // 其余字段不动
    const labeled: SessionMessageHead = {
      ...head('m-keep', 'x'.repeat(600 * KIB)),
      sender: 'agent-coder',
      senderSlug: 'coder',
      senderName: 'Coder',
      status: 'streaming',
      source: 'hub',
    };
    const labeledCut = capHeadForWire(labeled);
    expect(labeledCut).toEqual({ ...labeled, body: labeledCut.body, bodyTruncated: true });
    expect(labeledCut.body.length).toBe(SESSION_HEAD_BODY_MAX - 2);
    expectMaximalCappedPrefix(labeled.body, labeledCut.body);
  });

  it('混合正文（多字节 / emoji / 转义字符交错）：截出的都是上限内的最长合法前缀', () => {
    const bodies = [
      mixedBody(1, 600_000),
      mixedBody(2, 700_000),
      mixedBody(3, SESSION_HEAD_BODY_MAX + 1),
      // 代理对落在奇数位上：二分的中点更容易切进代理对中间
      `a${mixedBody(4, 700_000)}`,
      `ab${'😀'.repeat(140_000)}`,
    ];
    for (const [i, body] of bodies.entries()) {
      const original = head(`m-${i}`, body);
      const cut = capHeadForWire(original);
      expect(cut.bodyTruncated, `第 ${i} 份正文应被截断`).toBe(true);
      expect(cut).toEqual({ ...original, body: cut.body, bodyTruncated: true });
      expectMaximalCappedPrefix(body, cut.body);
    }
  });

  it('二分的中点落进代理对时不拿它当截点：a + 131072 个 emoji → 截出 a + 131071 个（最长），不少一个', () => {
    // 这份正文里位置 262142（拆开一个代理对）序列化后是 524289 字节、放不下，而它后面一位 262143 是
    // 524287 字节、放得下——字节数在拆对的位置上不单调。不做对齐的二分会停在前一个合法截点
    // 262141（a + 131070 个 emoji，少一个），对齐后拿到最长的 262143。
    const body = `a${'😀'.repeat(131_072)}`;
    expect(jsonBytes(body)).toBe(SESSION_HEAD_BODY_MAX + 3);
    const cut = capHeadForWire(head('m-emoji-odd', body));
    expect(cut.body).toBe(`a${'😀'.repeat(131_071)}`);
    expect(cut.body.length).toBe(262_143);
    expect(jsonBytes(cut.body)).toBe(SESSION_HEAD_BODY_MAX - 1);
    expectMaximalCappedPrefix(body, cut.body);
  });
});

describe('fitEventsPage · 成员清单（第 4 层）', () => {
  it('成员清单 > 64 条截断', () => {
    const agents = makeAgents(100);
    const out = fitEventsPage({
      events: [],
      rawSeqs: [],
      messages: [],
      agents,
      hasMore: false,
      rawPageMaxSeq: 0,
    });
    expect(out.agents).toHaveLength(SESSION_AGENTS_MAX);
    expect(out.agents).toEqual(agents.slice(0, SESSION_AGENTS_MAX));
    expect(out.agents[0]).toBe(agents[0]);
    expect(agents).toHaveLength(100); // 入参不动

    // 恰好 64 条：原样（同一数组）
    const exact = makeAgents(SESSION_AGENTS_MAX);
    expect(fitEventsPage({ events: [], rawSeqs: [], messages: [], agents: exact, hasMore: false, rawPageMaxSeq: 0 }).agents).toBe(exact);
  });
});

describe('fitEventsPage · 整页预算（第 3 层）', () => {
  it('整页序列化 > 2.5 MiB → 从尾部丢事件、无引用的消息头一并丢、hasMore=true；丢后 ≤ 2.5 MiB', () => {
    // 10 条事件各属一条消息：事件约 10 KiB、正文约 400 KiB（都在各自的单条上限内）→ 整页约 4.1 MiB
    const events = Array.from({ length: 10 }, (_, i) => wireEvent(10 * KIB, i + 1, `m-${i}`));
    const heads = events.map((e) => head(e.messageId, 'b'.repeat(400 * KIB)));
    const orphan = head('m-orphan', '没有线上事件引用的消息头');
    const input: SessionPageToFit = {
      events,
      rawSeqs: events.map((e) => e.seq),
      messages: [...heads, orphan],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 10,
    };
    expect(jsonBytes({ events, messages: input.messages, agents: [], hasMore: false, pageMaxSeq: 10 })).toBeGreaterThan(
      SESSION_EVENTS_PAGE_ENVELOPE_MAX,
    );
    const inputSnapshot = JSON.stringify({ ...input, agents: [] });

    const out = fitEventsPage(input);

    const kept = out.events.length;
    expect(kept).toBeGreaterThan(1);
    expect(kept).toBeLessThan(events.length);
    // 保留的是前缀，且是入参里的同一对象（不复制、不改写）
    expect(out.events.every((e, i) => e === events[i])).toBe(true);
    expect(out.messages).toEqual(heads.slice(0, kept));
    expect(out.messages.every((h, i) => h === heads[i])).toBe(true);
    expect(out.messages.some((h) => h.id === 'm-orphan')).toBe(false);
    expect(out.hasMore).toBe(true);
    expect(wireBytes(out)).toBe(jsonBytes(out));
    expect(jsonBytes(out)).toBeLessThanOrEqual(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    // 丢到刚好达标：多留一条就超
    const oneMore = {
      ...out,
      events: events.slice(0, kept + 1),
      messages: heads.slice(0, kept + 1),
      pageMaxSeq: kept + 1,
    };
    expect(jsonBytes(oneMore)).toBeGreaterThan(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    // 入参不被改动
    expect(JSON.stringify({ ...input, agents: [] })).toBe(inputSnapshot);
  });

  it('页预算量的就是应答载荷序列化后的字节：恰好 2.5 MiB 不丢，多 1 字节就丢尾部', () => {
    // 大事件 + 它的消息头（正文 500 KiB，都在各自的单条上限内）；尾部再补一条小事件
    const big = wireEvent(SESSION_EVENT_WIRE_MAX - 4 * KIB, 5, 'm-1');
    const smallHead = wireHead('m-1', 500 * KIB);
    const aloneBytes = jsonBytes({ events: [big], messages: [smallHead], agents: [], hasMore: false, pageMaxSeq: 5 });

    // 尾部事件连同它前面的逗号恰好把页补到 2.5 MiB
    const filler = wireEvent(SESSION_EVENTS_PAGE_ENVELOPE_MAX - aloneBytes - 1, 6, 'm-1');
    const exact = fitEventsPage({
      events: [big, filler],
      rawSeqs: [5, 6],
      messages: [smallHead],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 6,
    });
    expect(jsonBytes(exact)).toBe(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(exact.events.map((e) => e.seq)).toEqual([5, 6]);
    expect(exact.hasMore).toBe(false);
    expect(exact.pageMaxSeq).toBe(6);

    // 多 1 字节：丢尾部那一条（hasMore 翻成 true、游标落到留下那一条的原始序号）
    const oneOver = wireEvent(SESSION_EVENTS_PAGE_ENVELOPE_MAX - aloneBytes, 6, 'm-1');
    expect(
      jsonBytes({ events: [big, oneOver], messages: [smallHead], agents: [], hasMore: false, pageMaxSeq: 6 }),
    ).toBe(SESSION_EVENTS_PAGE_ENVELOPE_MAX + 1);
    const trimmed = fitEventsPage({
      events: [big, oneOver],
      rawSeqs: [5, 6],
      messages: [smallHead],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 6,
    });
    const expectedTrimmed = { events: [big], messages: [smallHead], agents: [], hasMore: true, pageMaxSeq: 5 };
    expect(trimmed).toEqual(expectedTrimmed);
    expect(jsonBytes(trimmed)).toBe(jsonBytes(expectedTrimmed));
  });

  it('没丢事件时一切原样：事件、消息头（含没有线上事件引用的）、成员清单、hasMore 都是入参里的同一对象', () => {
    const e1 = wireEvent(300, 1, 'm-1');
    const h1 = head('m-1', 'x');
    const orphan = head('m-orphan', 'y');
    const agents = makeAgents(3);
    const out = fitEventsPage({
      events: [e1],
      rawSeqs: [1],
      messages: [h1, orphan],
      agents,
      hasMore: false,
      rawPageMaxSeq: 4,
    });
    expect(Object.keys(out)).toEqual(['events', 'messages', 'agents', 'hasMore', 'pageMaxSeq']);
    expect(out).toEqual({ events: [e1], messages: [h1, orphan], agents, hasMore: false, pageMaxSeq: 4 });
    expect(out.events[0]).toBe(e1);
    expect(out.messages[0]).toBe(h1);
    expect(out.messages[1]).toBe(orphan);
    expect(out.agents).toBe(agents);
  });
});

describe('fitEventsPage · 游标', () => {
  it('游标：没丢事件 → pageMaxSeq = rawPageMaxSeq；丢了 → 等于最后返回事件的 rawSeqs；events 为空 → rawPageMaxSeq', () => {
    // 没丢：原始最大序号大于所有已返回事件的序号（尾部有被清洗掉的行）——游标照常越过它们
    const whole = fitEventsPage({
      events: [wireEvent(200, 10, 'm-1'), wireEvent(200, 11, 'm-1')],
      rawSeqs: [10, 11],
      messages: [head('m-1', '')],
      agents: [],
      hasMore: true,
      rawPageMaxSeq: 13,
    });
    expect(whole.pageMaxSeq).toBe(13);
    expect(whole.hasMore).toBe(true);

    // 丢了：5 条各约 1 MiB 的事件只留得下前 2 条——游标 = 第 2 条的原始序号
    //（不是被丢事件的序号、不是原始最大序号；下一次从它往后拉，被丢的 event 3–5 一条不跳）
    const bigs = Array.from({ length: 5 }, (_, i) => wireEvent(MIB, 100 + i * 10, 'm-1'));
    const rawSeqs = [100, 200, 300, 400, 500];
    const trimmed = fitEventsPage({
      events: bigs,
      rawSeqs,
      messages: [head('m-1', '')],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 550,
    });
    expect(trimmed.events).toHaveLength(2);
    expect(trimmed.pageMaxSeq).toBe(200);
    expect(trimmed.hasMore).toBe(true);

    // events 为空（整页都被清洗掉）：游标照常前进到原始最大序号，否则主节点会反复拉同一页
    const emptyHead = head('m-1', '');
    const empty = fitEventsPage({
      events: [],
      rawSeqs: [],
      messages: [emptyHead],
      agents: [],
      hasMore: true,
      rawPageMaxSeq: 7,
    });
    expect(empty).toEqual({ events: [], messages: [emptyHead], agents: [], hasMore: true, pageMaxSeq: 7 });
  });

  it('只剩一条事件时不丢（至少前进一条），且该页序列化 < 3 MiB', () => {
    // 第一条事件恰在单条上限（2 MiB，不占位）+ 它的超长正文（截到 512 KiB）——这一条自己就把 2.5 MiB
    // 的页预算占满；后面再跟 100 条小事件（约 10 KiB 一条）→ 未丢之前约 3.65 MiB
    const first = wireEvent(SESSION_EVENT_WIRE_MAX, 1, 'm-big');
    const rest = Array.from({ length: 100 }, (_, i) => wireEvent(10 * KIB, i + 2, 'm-small'));
    const agents = makeAgents(SESSION_AGENTS_MAX);
    const smallHead = head('m-small', '');
    const input: SessionPageToFit = {
      events: [first, ...rest],
      rawSeqs: [1, ...rest.map((e) => e.seq)],
      messages: [head('m-big', 'b'.repeat(600 * KIB)), smallHead],
      agents,
      hasMore: false,
      rawPageMaxSeq: 101,
    };
    // 夹具有牙：四层防线各自生效之后、不丢事件的话，整页仍超过 3 MiB
    expect(
      jsonBytes({
        events: [first, ...rest],
        messages: [wireHead('m-big', SESSION_HEAD_BODY_MAX), smallHead],
        agents,
        hasMore: false,
        pageMaxSeq: 101,
      }),
    ).toBeGreaterThan(THREE_MIB);

    const out = fitEventsPage(input);

    expect(out.events).toHaveLength(1);
    expect(out.events[0]).toBe(first);
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.id).toBe('m-big');
    expect(out.messages[0]!.bodyTruncated).toBe(true);
    expect(jsonBytes(out.messages[0]!.body)).toBe(SESSION_HEAD_BODY_MAX);
    expect(out.agents).toHaveLength(SESSION_AGENTS_MAX);
    expect(out.hasMore).toBe(true);
    expect(out.pageMaxSeq).toBe(1);
    // 例外页：只剩这一条时仍超 2.5 MiB 的页预算，但不再丢——按构造 < 3 MiB
    expect(jsonBytes(out)).toBeGreaterThan(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(jsonBytes(out)).toBeLessThan(THREE_MIB);
  });

  it('丢到只剩一条就停：这一条在预算内时页 ≤ 2.5 MiB', () => {
    // 两条各约 1.2 MiB 的事件（同一消息，正文 500 KiB）：两条放不下、一条放得下
    const a = wireEvent(1_200_000, 5, 'm-1');
    const b = wireEvent(1_200_000, 6, 'm-1');
    const out = fitEventsPage({
      events: [a, b],
      rawSeqs: [5, 6],
      messages: [head('m-1', 'c'.repeat(500 * KIB))],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 6,
    });
    expect(out.events.map((e) => e.seq)).toEqual([5]);
    expect(out.events[0]).toBe(a);
    expect(jsonBytes(out)).toBeLessThanOrEqual(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(out.pageMaxSeq).toBe(5);
    expect(out.hasMore).toBe(true);
  });
});

describe('fitEventsPage · 契约与防御', () => {
  it('rawSeqs 与 events 不等长 → 抛错（游标靠 rawSeqs 落到被丢事件之前，不能错位）', () => {
    expect(() =>
      fitEventsPage({ events: [wireEvent(300, 1, 'm-1')], rawSeqs: [], messages: [], agents: [], hasMore: false, rawPageMaxSeq: 1 }),
    ).toThrow(/等长/);
    expect(() =>
      fitEventsPage({
        events: [],
        rawSeqs: [1],
        messages: [],
        agents: [],
        hasMore: false,
        rawPageMaxSeq: 1,
      }),
    ).toThrow(/等长/);
  });

  it('rawPageMaxSeq 小于已返回事件的原始序号（调用方接错）→ 游标不低于最后返回的事件，不卡死', () => {
    const out = fitEventsPage({
      events: [wireEvent(300, 10, 'm-1'), wireEvent(300, 11, 'm-1')],
      rawSeqs: [10, 11],
      messages: [],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 3,
    });
    expect(out.pageMaxSeq).toBe(11);
  });

  it('只剩一条 / 没有事件却仍超预算 → 从尾部丢没有事件引用的消息头，有事件引用的留着', () => {
    // 生产里这一步基本恒为 no-op（头取自本页清洗前事件的 message_id，只有某消息在本页的事件全是
    // thinking_truncated 时才有可丢的头）——这里是叶子函数对任意输入的兜底：
    // 一条事件 + 它的头 + 8 个无引用的大头（各约 400 KiB）
    const keep = head('m-keep', 'k');
    const orphans = Array.from({ length: 8 }, (_, i) => head(`m-orphan-${i}`, 'o'.repeat(400 * KIB)));
    const keptEvent = wireEvent(1024, 1, 'm-keep');
    const out = fitEventsPage({
      events: [keptEvent],
      rawSeqs: [1],
      messages: [orphans[0]!, keep, ...orphans.slice(1)],
      agents: [],
      hasMore: false,
      rawPageMaxSeq: 1,
    });
    expect(out.events).toEqual([keptEvent]);
    // 8 × 400 KiB = 3.2 MiB 放不下；6 个 = 2.4 MiB 放得下——尾部两个无引用的头被丢，中间有引用的留着
    expect(out.messages.map((h) => h.id)).toEqual([
      'm-orphan-0',
      'm-keep',
      'm-orphan-1',
      'm-orphan-2',
      'm-orphan-3',
      'm-orphan-4',
      'm-orphan-5',
    ]);
    expect(jsonBytes(out)).toBeLessThanOrEqual(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(out.hasMore).toBe(true);
    expect(out.pageMaxSeq).toBe(1);

    // 没有事件：全是无引用的头
    const out0 = fitEventsPage({
      events: [],
      rawSeqs: [],
      messages: orphans,
      agents: [],
      hasMore: true,
      rawPageMaxSeq: 9,
    });
    expect(out0.events).toEqual([]);
    expect(out0.messages).toEqual(orphans.slice(0, 6));
    expect(jsonBytes(out0)).toBeLessThanOrEqual(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    expect(out0.pageMaxSeq).toBe(9);
    expect(out0.hasMore).toBe(true);
  });

  // 整分支终审修复波 S17：兜底分支里「没有可丢的 → 原样返回」那一出口（dropUnreferencedHeads 的
  // break）此前没有直接用例——上面两条例外页的头全是可丢的。这里让头正被那条唯一的事件引用着。
  it('S17：只剩一条、头正被它引用——单条恰 2 MiB 的事件 + 恰 512 KiB 的头（两者之和恰等于页预算，再加信封即超）→ 没有可丢的：原样返回、hasMore 不变、整页仍 < 3 MiB', () => {
    // 夹具前提：两个单条上限之和恰是整页预算——于是「各自都顶着上限」的一页必然超出信封那点开销
    expect(SESSION_EVENT_WIRE_MAX + SESSION_HEAD_BODY_MAX).toBe(SESSION_EVENTS_PAGE_ENVELOPE_MAX);
    for (const hasMore of [false, true]) {
      const event = wireEvent(SESSION_EVENT_WIRE_MAX, 42, 'm-big');
      const head = wireHead('m-big', SESSION_HEAD_BODY_MAX);
      // 事件与头各自恰在上限之内（不占位、不截断——第 1、2 层不改写它们）
      expect(jsonBytes(event)).toBe(SESSION_EVENT_WIRE_MAX);
      expect(jsonBytes(head.body)).toBe(SESSION_HEAD_BODY_MAX);
      const whole = { events: [event], messages: [head], agents: [], hasMore, pageMaxSeq: 42 };
      // 夹具有牙：整页超预算 → 进兜底分支
      expect(jsonBytes(whole)).toBeGreaterThan(SESSION_EVENTS_PAGE_ENVELOPE_MAX);

      const out = fitEventsPage({ events: [event], rawSeqs: [42], messages: [head], agents: [], hasMore, rawPageMaxSeq: 42 });

      // 原样返回：事件与头是入参里的同一对象（逐字段亦相等），字节数与整页相同
      expect(out.events[0]).toBe(event);
      expect(out.messages[0]).toBe(head);
      expect(out).toEqual(whole);
      expect(jsonBytes(out)).toBe(jsonBytes(whole));
      // hasMore 不变（没有事件被丢）、游标不动、仍 < 3 MiB；用例能跑完即不死循环
      expect(out.hasMore).toBe(hasMore);
      expect(out.pageMaxSeq).toBe(42);
      expect(jsonBytes(out)).toBeLessThan(THREE_MIB);
    }
  });
});
