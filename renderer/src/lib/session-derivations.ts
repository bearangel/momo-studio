// renderer/src/lib/session-derivations.ts
//
// 会话级共享派生（A1 性能刀，spec 2026-12-12-session-render-perf §3.1）：
// 五个组件（MessageList / AgentReplyGroup / AgentStreamSegments /
// StreamStatusRow / RunPanelBody）各自在 useMemo 里对「全会话消息数组」跑的
// 同款派生（周期索引 / 链周期号 / 流任务反查表 / 滚动集 / 族索引），量级 =
// 组件实例数 × 全量扫描（O(N²)）——收敛成按引用共享的会话级缓存：一次变更
// 算一份，全树共享，消费点 O(1) 命中。派生逻辑全部复用既有纯函数
// （cycle-rows / sub-agent-entry）或按其语义一遍归类（familyIndex /
// familyToolCountsCached），本模块只加缓存，不改任何语义。
//
// 缓存键契约（勿破坏，回归锁 session-derivations.test.ts）：
//   1. sessionDerivations：WeakMap 按 messages 数组**引用**键（task.store 的
//      selectBoardTasks 同款惯例）。session.store 的消息写入恒换数组引用
//      （append / 翻页前置拼接 / 同 id 原位替换 / 重载覆写四路都是 new 数组），
//      引用键成立。
//   2. dispatchSegmentByTaskIdCached / familyToolCountsCached：读 streams 的
//      派生用**双层 WeakMap**（messages 引用 → WeakMap<streams 引用 → 值>）。
//      stream.store 每次写入都 new Map(state.streams)（applyEventBatch /
//      hydrateFromEvents / expandThinking / expandToolResults），streams 引用
//      一换缓存即失效，不会拿陈旧流（spec §3.1 必守细节 2）。
//   3. `undefined` 入参返回**模块级共享空常量**——调用侧把 undefined 原样
//      传入，不要 `?? []`（每次造新数组会击穿引用缓存，spec §3.1 细节 1）。
//
// 行为不变量：缓存命中与直算逐字段深度相等；messages 数组引用一换即整体
// 失效重建。旧缓存对象由各消费点自持快照（WeakMap 不可枚举，重置走
// __resetSessionDerivationsForTest 重建表引用）。
import type { ImMessage } from '../ipc/types';
import type { AggregatedDispatch } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import { buildChainCycleNoMap, buildCycleIndex, type CycleIndex } from './cycle-rows';
import { buildStreamTaskIdMap, collectRolledStreamIds } from './sub-agent-entry';
import { baseSsi } from './stream-family';

export interface SessionDerivations {
  cycleIndex: CycleIndex;
  chainCycleNoMap: Map<string, number>;
  streamTaskIdMap: Map<string, string>;
  rolledStreamIds: Set<string>;
  /** baseSsi → 族内行 id 集（segmentOf=null 且（parent=null 且 base(ssi)=base，或 parent≠null 且 base(parent)=base）） */
  familyIndex: Map<string, string[]>;
}

/** 模块级共享空派生（undefined 入参的返回——各容器恒空，引用恒定） */
const EMPTY_DERIVATIONS: SessionDerivations = {
  cycleIndex: new Map(),
  chainCycleNoMap: new Map(),
  streamTaskIdMap: new Map(),
  rolledStreamIds: new Set(),
  familyIndex: new Map(),
};

let derivationsCache = new WeakMap<readonly ImMessage[], SessionDerivations>();

export function sessionDerivations(messages: readonly ImMessage[] | undefined): SessionDerivations {
  if (messages === undefined) return EMPTY_DERIVATIONS;
  const cached = derivationsCache.get(messages);
  if (cached !== undefined) return cached;
  const cycleIndex = buildCycleIndex(messages);
  const chainCycleNoMap = buildChainCycleNoMap(cycleIndex);
  const streamTaskIdMap = buildStreamTaskIdMap([...messages]);
  const rolledStreamIds = collectRolledStreamIds([...messages]);
  // 族索引：单次线性归类——每个非分段行恰属一个族（parent≠null 归父族，
  // 否则归自身 ssi 的 base；与旧 AgentReplyGroup.familyRowIds /
  // StreamStatusRow.familyMessageIds 的逐 base 全量扫描同口径，集相等）
  const familyIndex = new Map<string, string[]>();
  for (const m of messages) {
    if (m.segmentOf !== null) continue; // 分段行是 body 快照，不入族
    const key =
      m.parentStreamSessionId !== null
        ? baseSsi(m.parentStreamSessionId)
        : m.streamSessionId !== null
          ? baseSsi(m.streamSessionId)
          : null;
    if (key === null) continue; // 无 ssi 且无 parent 的行不在任何族
    const list = familyIndex.get(key);
    if (list !== undefined) list.push(m.id);
    else familyIndex.set(key, [m.id]);
  }
  const derivs: SessionDerivations = {
    cycleIndex,
    chainCycleNoMap,
    streamTaskIdMap,
    rolledStreamIds,
    familyIndex,
  };
  derivationsCache.set(messages, derivs);
  return derivs;
}

// ── streams 依赖的派生（双层 WeakMap：messages 引用 → streams 引用 → 值）──

/** 派发段反查表的内层缓存键（stream.store 的 streams Map 结构面） */
type StreamsForDispatch = ReadonlyMap<string, { dispatches: AggregatedDispatch[] }>;

/** 模块级共享空表（undefined 入参的返回） */
const EMPTY_DISPATCH_MAP: Map<string, AggregatedDispatch> = new Map();

let dispatchSegmentCache = new WeakMap<
  readonly ImMessage[],
  WeakMap<StreamsForDispatch, Map<string, AggregatedDispatch>>
>();

/**
 * 会话派发段反查表（缓存版 buildDispatchSegmentByTaskId）：taskId → 段（同
 * taskId 取首见段）。内部复用 sessionDerivations 的共享 streamTaskIdMap（派生
 * 单源），streams 取当前 store 快照作内层缓存键——引用一换（流终态 / expand*
 * / 实时批次都换 Map）即重算。段的名字在派发时已定型，mount 后段集稳定
 * （streams 非响应式读取的既有惯例不变）。
 */
export function dispatchSegmentByTaskIdCached(
  messages: readonly ImMessage[] | undefined,
): Map<string, AggregatedDispatch> {
  if (messages === undefined) return EMPTY_DISPATCH_MAP;
  const streams = useStreamStore.getState().streams;
  let byStreams = dispatchSegmentCache.get(messages);
  if (byStreams === undefined) {
    byStreams = new WeakMap();
    dispatchSegmentCache.set(messages, byStreams);
  }
  const cached = byStreams.get(streams);
  if (cached !== undefined) return cached;
  const streamTaskIdMap = sessionDerivations(messages).streamTaskIdMap;
  const map = new Map<string, AggregatedDispatch>();
  for (const m of messages) {
    for (const d of streams.get(m.id)?.dispatches ?? []) {
      const tid = streamTaskIdMap.get(d.subStreamSessionId);
      if (tid !== undefined && !map.has(tid)) map.set(tid, d);
    }
  }
  byStreams.set(streams, map);
  return map;
}

/** familyToolCountsCached 的 streams 入参结构（消费方传 stream.store 的 streams Map） */
type StreamsForCounts = ReadonlyMap<string, { toolCalls: unknown[] }>;

/** 模块级共享空表（undefined 入参的返回） */
const EMPTY_FAMILY_COUNTS: Map<string, { own: number; sub: number }> = new Map();

let familyCountsCache = new WeakMap<
  readonly ImMessage[],
  WeakMap<StreamsForCounts, Map<string, { own: number; sub: number }>>
>();

/**
 * 全族工具计数缓存（countFamilyToolCalls 的逐 base 参数化）：
 * 键 = baseSsi，值 = {own, sub} 与直调 countFamilyToolCalls(messages, streams,
 * <族内任一 ssi>) 逐值相等——其 ownBases 恒为单元素集 {base}（循环只 add 与
 * base 相同的值，inFamily(x) ≡ base(x)===base），可直接按 base 一遍归类：
 *   - own：segmentOf=null、parent=null、base(ssi)=base 的行 toolCalls 之和
 *     （含 #roll 换行行——roll 不归零）
 *   - sub：segmentOf=null、parent≠null、base(parent)=base 的行之和（直接
 *     子链；孙代 parent=子流归子流族）；streams 无条目的行按 0 计（历史
 *     裁剪降级，不伪造合计）；#seg 分段行排除（事件挂父行，防双计）
 * 空族（无任何归属行）的 base 不在键里——消费方 miss 时按 {own:0, sub:0}
 * 兜底，与直调空族返回值一致。
 */
export function familyToolCountsCached(
  messages: readonly ImMessage[] | undefined,
  streams: StreamsForCounts,
): Map<string, { own: number; sub: number }> {
  if (messages === undefined) return EMPTY_FAMILY_COUNTS;
  let byStreams = familyCountsCache.get(messages);
  if (byStreams === undefined) {
    byStreams = new WeakMap();
    familyCountsCache.set(messages, byStreams);
  }
  const cached = byStreams.get(streams);
  if (cached !== undefined) return cached;
  const countOf = (id: string): number => streams.get(id)?.toolCalls.length ?? 0;
  const counts = new Map<string, { own: number; sub: number }>();
  for (const m of messages) {
    if (m.segmentOf !== null) continue; // 分段行快照，防双计
    if (m.parentStreamSessionId !== null) {
      const key = baseSsi(m.parentStreamSessionId);
      const c = counts.get(key) ?? { own: 0, sub: 0 };
      c.sub += countOf(m.id); // 直接子链（孙代 parent=子流，归子流族）
      counts.set(key, c);
    } else if (m.streamSessionId !== null) {
      const key = baseSsi(m.streamSessionId);
      const c = counts.get(key) ?? { own: 0, sub: 0 };
      c.own += countOf(m.id); // own = base 全族（含 #roll 换行行）
      counts.set(key, c);
    }
  }
  byStreams.set(streams, counts);
  return counts;
}

/** 测试隔离：清空全部缓存（WeakMap 不可枚举——重建表引用，旧表随键 GC） */
export function __resetSessionDerivationsForTest(): void {
  derivationsCache = new WeakMap();
  dispatchSegmentCache = new WeakMap();
  familyCountsCache = new WeakMap();
}
