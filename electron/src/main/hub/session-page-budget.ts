// electron/src/main/hub/session-page-budget.ts
//
// session.events 应答页的信封预算（hub 1.15 任务 5，设计 2026-12-27 §6.1）——叶子模块：
// 只依赖 ./session-wire 的常量与类型，不碰 DB、不 import electron、不 import 别的 hub 模块
// （不进任何导入环，由 tests/scripts/import-cycle-lock.test.ts 把门）。
//
// 为什么要有它：hub 的 WS 信封上限是 4 MiB，`ws` 对超限帧的处理是断开连接——一页超限就是子节点
// 整个掉线、主节点重试同一页、再断的死循环。数据库层的粗筛（条数 ≤ 500、payload_json 合计 ≤ 2 MiB，
// session-server-ports.ts 的 readEventsFromDb）管不到消息头正文与单条事件，这里补四层防线，
// 把「任何一页 < 3 MiB」变成按构造成立：
//   1. 单条事件：序列化后 > SESSION_EVENT_WIRE_MAX（2 MiB）→ 载荷换成 { truncated: true, originalBytes }
//   2. 消息头正文：JSON.stringify(body) > SESSION_HEAD_BODY_MAX（512 KiB）→ 截到上限内 + bodyTruncated: true
//   3. 整页：应答载荷序列化后 ≤ SESSION_EVENTS_PAGE_ENVELOPE_MAX（2.5 MiB），超了从尾部丢事件，
//      直到达标或只剩一条（每次至少前进一条）
//   4. 成员清单：超过 SESSION_AGENTS_MAX（64）条截断
// 第 1、2、4 层把「只剩一条」的例外页封在 2 MiB + 512 KiB + 成员清单之内——仍 < 3 MiB。
//
// 度量纪律：所有「大小」一律是序列化后的 UTF-8 字节数（wireBytes）——原始字符串长度是 UTF-16
// 码元数，会被 JSON 转义（引号、反斜杠、控制字符各翻倍）和多字节字符打穿。
//
// 游标（pageMaxSeq）——最容易做错的地方（计划评审重点 2）：
//   - 没丢事件 → rawPageMaxSeq（原始行的最大序号）。取原始行而不是线上事件，是为了「整页都被清洗掉」
//     （全是 thinking_truncated）时主节点的游标也能前进——按线上事件算会卡在同一页上。
//   - 丢了尾部事件 → 已返回事件的原始序号的最大值（即最后返回那一条的）。不能用 rawPageMaxSeq：
//     那会越过没返回的事件，主节点再也拉不到它们。
//   - 没有事件（整页被清洗掉）→ rawPageMaxSeq，同第一条。
import {
  SESSION_AGENTS_MAX,
  SESSION_EVENTS_PAGE_ENVELOPE_MAX,
  SESSION_EVENT_WIRE_MAX,
  SESSION_HEAD_BODY_MAX,
  type SessionEventWire,
  type SessionEventsRes,
  type SessionMessageHead,
  type SessionRemoteAgent,
} from './session-wire';

/** 序列化后的 UTF-8 字节数——所有线上大小的唯一度量。JSON.stringify 不出字的顶层值（undefined）记 0。 */
export function wireBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
}

/**
 * 第 1 层：单条事件线上上限。序列化后 > SESSION_EVENT_WIRE_MAX → 载荷换成占位
 * { truncated: true, originalBytes }（seq / messageId / eventType / createdAt 不动）。
 * 返回约定（应答器按它对账留痕）：不超限 → 入参本身（同一引用）；超限 → 新对象。幂等：占位后再过一遍不变。
 * 只改线上这一份，落库的原始行不动；主节点收到占位载荷的事件照常落库，eventType 不变。
 */
export function capEventForWire(event: SessionEventWire): SessionEventWire {
  const bytes = wireBytes(event);
  if (bytes <= SESSION_EVENT_WIRE_MAX) return event;
  return { ...event, payload: { truncated: true, originalBytes: bytes } };
}

/**
 * 第 2 层：消息头正文线上上限。JSON.stringify(body) > SESSION_HEAD_BODY_MAX → 正文换成上限内的最长前缀
 * （连引号与转义一起算；截点退到码点边界，不拆代理对）并带 bodyTruncated: true。
 * 返回约定与幂等同 capEventForWire。主节点副本的正文就是截断后的这份（有损显示副本）。
 */
export function capHeadForWire(head: SessionMessageHead): SessionMessageHead {
  if (wireBytes(head.body) <= SESSION_HEAD_BODY_MAX) return head;
  return { ...head, body: truncateToWireBytes(head.body, SESSION_HEAD_BODY_MAX), bodyTruncated: true };
}

/** 位置 n 是否落在一个代理对中间（前一位是高代理、后一位是低代理）——这里不是合法截点 */
function splitsSurrogatePair(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const prev = text.charCodeAt(at - 1);
  const next = text.charCodeAt(at);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/**
 * 把正文截到「序列化后的 UTF-8 字节数 ≤ maxBytes」的最长前缀，截点不拆代理对。
 * 二分：f(n) = wireBytes(text.slice(0, n)) 在合法截点上随 n 严格递增（每多一个完整码点至少多 1 字节）。
 * 拆开代理对的位置不参与评估——孤立代理会被 JSON.stringify 转义成 \udXXX（6 字节），字节数在那一格
 * 不单调，而且那种截点本身就不合法；中点落在这种位置时改看它后面那一位（mid + 1）。
 * 前置条件：text 自身已超限（调用方判过），于是 text.length 不可行、0 可行（空串序列化为 ""）。
 */
function truncateToWireBytes(text: string, maxBytes: number): string {
  let lo = 0; // 可行
  let hi = text.length; // 不可行
  while (hi - lo > 1) {
    let mid = Math.floor((lo + hi) / 2);
    if (splitsSurrogatePair(text, mid)) mid += 1;
    if (mid >= hi) break; // lo 与 hi 之间没有别的合法截点：lo 就是答案
    if (wireBytes(text.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid;
  }
  return text.slice(0, lo);
}

/** 待过预算的一页（应答器清洗 / 成头 / 成员快照之后的全部材料） */
export interface SessionPageToFit {
  /** 清洗后的线上事件（按 seq 升序） */
  events: SessionEventWire[];
  /** rawSeqs[i] = events[i] 对应的原始行序号（与 events 等长；清洗掉的行不记） */
  rawSeqs: number[];
  /** 事件所属消息的头（projectMessageHeads 的输出） */
  messages: SessionMessageHead[];
  agents: SessionRemoteAgent[];
  /** 数据库层是否还有没读到的行 */
  hasMore: boolean;
  /** 本页原始行（数据库层截断之后、清洗之前）的最大序号；空页为 0 */
  rawPageMaxSeq: number;
}

/**
 * 第 3、4 层 + 游标：把一页装配成可以上线的 SessionEventsRes。
 *   - 四层防线各就各位（事件占位 / 正文截断 / 成员清单截断 / 整页预算）；
 *   - 整页不超预算时一条不丢——事件、消息头、成员清单、hasMore 原样出去，pageMaxSeq = rawPageMaxSeq
 *     （调用方把它传得比已返回事件的原始序号还小时，取后者——游标不落到已返回事件之前）；
 *   - 超预算（且事件多于一条）：从尾部丢事件，消息头重算成「被剩下的事件引用的」（没有事件引用的消息头
 *     一并丢），hasMore 翻成 true，pageMaxSeq = 已返回事件的原始序号的最大值；丢到达标为止，只剩一条时
 *     不再丢（每次至少前进一条——按构造这一页仍 < 3 MiB）；
 *   - 只剩一条或没有事件却仍超预算：从尾部丢没有事件引用的消息头，游标不变（没有事件被丢）。
 *     生产里这一步基本恒为 no-op：头取自本页（清洗前）事件的 message_id，只有某消息在本页的事件
 *     全是 thinking_truncated 时才有可丢的头；一条事件顶着 2 MiB、其消息头顶着 512 KiB 的例外页
 *     会调到这里（那条头正被那条事件引用着，丢不了，页原样出去、仍 < 3 MiB）。
 * 返回对象的 events / messages / agents 里的元素是入参里的同一对象（不复制、不改写；入参不被改动）。
 */
export function fitEventsPage(page: SessionPageToFit): SessionEventsRes {
  const { events, rawSeqs } = page;
  if (rawSeqs.length !== events.length) {
    throw new Error(
      `fitEventsPage：rawSeqs 与 events 必须等长（${rawSeqs.length} ≠ ${events.length}）——游标靠它落到被丢事件之前`,
    );
  }
  const cappedEvents = events.map(capEventForWire);
  const cappedHeads = page.messages.map(capHeadForWire);
  const agents =
    page.agents.length > SESSION_AGENTS_MAX ? page.agents.slice(0, SESSION_AGENTS_MAX) : page.agents;

  /** 前 kept 条已返回事件的原始序号的最大值 */
  const rawMaxUpTo = (kept: number): number => {
    let max = 0;
    for (let i = 0; i < kept; i++) {
      const seq = rawSeqs[i]!;
      if (seq > max) max = seq;
    }
    return max;
  };
  const build = (
    kept: number,
    messages: SessionMessageHead[],
    hasMore: boolean,
    pageMaxSeq: number,
  ): SessionEventsRes => ({
    events: cappedEvents.slice(0, kept),
    messages,
    agents,
    hasMore,
    pageMaxSeq,
  });

  // 没丢事件：游标 = 原始最大序号（整页被清洗掉时也照常前进）。
  // 与已返回事件的原始序号取大：rawPageMaxSeq 本就该 ≥ 每一个 rawSeqs；调用方接小时游标也不能落到
  // 已返回事件之前——否则主节点会反复拉到同一批事件。
  const whole = build(events.length, cappedHeads, page.hasMore, Math.max(page.rawPageMaxSeq, rawMaxUpTo(events.length)));
  if (wireBytes(whole) <= SESSION_EVENTS_PAGE_ENVELOPE_MAX) return whole;

  if (cappedEvents.length > 1) {
    const referencedHeads = (kept: number): SessionMessageHead[] => {
      const ids = new Set<string>();
      for (let i = 0; i < kept; i++) ids.add(cappedEvents[i]!.messageId);
      return cappedHeads.filter((h) => ids.has(h.id));
    };
    const buildKept = (kept: number): SessionEventsRes =>
      build(kept, referencedHeads(kept), true, rawMaxUpTo(kept));
    // 二分找放得下的最大保留条数。保留 k 条时的页字节数随 k 单调不减（事件只增、被引用的消息头只增、
    // 游标的位数不减），所以「放得下」在 [1, n] 上是一段前缀——二分的结果与「从尾部逐条丢、丢到达标
    // 为止」相同，只是不必每丢一条就把几 MiB 的载荷重新序列化一遍（那是子节点主进程的同步工作）。
    // k = 1 恒保留，哪怕它自己就超预算（每次至少前进一条）。
    let lo = 1;
    // hi = n 标为不可行的依据是「整页（whole）放不下」——但 buildKept(n) 与 whole 不是同一个对象：
    // hasMore 恒为 true（whole 用 page.hasMore，为 false 时比 true 长 1 字节）、游标取 rawMaxUpTo(n)
    // 而非 max(rawPageMaxSeq, …)（只在本页尾部事件被清洗掉时更小，位数差常态为 0）、消息头只留被
    // 事件引用的（生产里基本没有未引用的头，见 dropUnreferencedHeads）。没有未引用的头时两者之差
    // = hasMore=false 省的 1 字节 + 游标位数差，常态恰 1 字节。所以 whole 超出预算的量不超过这个差时
    // buildKept(n) 其实放得下，而二分把 n 标成了不可行：此时最后一条事件被多推后一页
    // （hasMore=true，无丢失）。
    let hi = cappedEvents.length;
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (wireBytes(buildKept(mid)) <= SESSION_EVENTS_PAGE_ENVELOPE_MAX) lo = mid;
      else hi = mid;
    }
    return buildKept(lo);
  }

  return dropUnreferencedHeads(whole, cappedEvents);
}

/**
 * 只剩一条 / 没有事件却仍超预算时的兜底：从尾部丢没有事件引用的消息头，直到达标或没有可丢的。
 * 有事件引用的头不动（每条返回事件的消息头必须与它同页——主节点靠消息头建行）。
 * 这个分支生产里基本恒为 no-op：头取自本页（清洗前）事件的 message_id，只有某消息在本页的事件
 * 全是 thinking_truncated 时才有可丢的头；一条事件顶着 2 MiB（SESSION_EVENT_WIRE_MAX）、其消息头
 * 顶着 512 KiB（SESSION_HEAD_BODY_MAX）的例外页会调到这里——单条上限之和已等于整页预算，加上信封
 * 结构就超了，而那条头正被那条事件引用着、丢不了，页原样返回（仍 < 3 MiB）。所以它只为任意输入
 * 兜底，不参与上面的单调性与二分论证。
 */
function dropUnreferencedHeads(
  page: SessionEventsRes,
  keptEvents: readonly SessionEventWire[],
): SessionEventsRes {
  const referenced = new Set(keptEvents.map((e) => e.messageId));
  let kept = page.messages;
  let dropped = false;
  while (
    kept.length > 0 &&
    wireBytes({ ...page, messages: kept, hasMore: true }) > SESSION_EVENTS_PAGE_ENVELOPE_MAX
  ) {
    let lastUnreferenced = -1;
    for (let i = kept.length - 1; i >= 0; i--) {
      if (!referenced.has(kept[i]!.id)) {
        lastUnreferenced = i;
        break;
      }
    }
    if (lastUnreferenced < 0) break; // 剩下的都有事件引用：没有可丢的
    kept = kept.filter((_, i) => i !== lastUnreferenced);
    dropped = true;
  }
  return dropped ? { ...page, messages: kept, hasMore: true } : page;
}
