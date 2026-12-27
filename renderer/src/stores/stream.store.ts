// renderer/src/stores/stream.store.ts
//
// A 子系统重写：基于 message_events 事件流聚合 StreamState。
//
// 数据来源（两条路径共用同一个折叠，UI 必然一致）：
//   - 实时：ipc.session.onMessageEventBatch 推送（主进程 MessageEventBuffer 每 50ms flush）
//   - 重启：ipc.session.getMessages 返回的 eventsByMessage（selectSession 时一次性拉取）
//
// 核心不变量：renderer 实时显示与重启后显示完全一致——因为两路共用同一个折叠
// （lib/stream-aggregator.ts）：实时路径走增量的 push + snapshot()，重启路径经 aggregateEvents
// 从头折叠同一份 MessageEventRow 数组。改聚合逻辑要改折叠的 push / snapshot()，不要只改
// aggregateEvents 这个薄包装——那样两路会分叉，而且没有锁会红。
//
// v2.0 A 子系统相对 v1.4 的根本变化：
//   - streams Map 改为 keyed by messageId（不再用 streamSessionId）
//   - 删除 ipc.agent.onStream 订阅（旧 StreamChunk 通道废弃）
//   - 删除 init() / clearCompleted()（聚合由 events 驱动，不再需要手动清理）
//   - StreamState extends AggregatedStream（共用聚合输出类型）
import { create } from 'zustand';
import type { MessageEventRow, StreamSnapshot } from '../ipc/types';
import {
  aggregateEvents,
  createStreamAggregator,
  createStreamAggregatorFromState,
  isSyntheticMarkerSeq,
  type AggregatedStream,
  type StreamAggregator,
  type StreamSegment,
} from '../lib/stream-aggregator';

export type { StreamSegment };

/**
 * v2.4.x net-off 拦截检测双条件（生产者：主进程 resolveShellSpawn 生成 tag、
 * shell-tools.ts 把 `sandbox: <tag>` 行紧跟 exit_code 写进 bash 结果文本）：
 * ① tag 为 net-off（bwrap/seatbelt——tag 在场=网络态权威）
 * ② 命中网络拒绝签名任一（监听 EPERM / connect·connection 近距 EPERM / DNS 解析失败 / curl 6·7）。
 * 仅 tag 不触发（未碰网络的命令不打扰）；仅签名不触发（非沙箱所致的网络错误）。
 */
// 生产契约（shell-tools / shell-background）：结果以 exit_code 行 + 空行 + sandbox 行开头；
// 只认头部，避免对巨型 stdout 全文跑找不到匹配的正则。
const SANDBOX_NET_OFF_HEADER = /^exit_code: [^\n]*\n\nsandbox: (?:seatbelt|bwrap)\/net-off/;
const NET_BLOCKED_SIGNATURES: readonly RegExp[] = [
  /listen EPERM/i,
  /(?:connect|connection)[^\n]{0,60}EPERM/i,
  /Could not resolve host/i,
  /cannot resolve [^\n]{0,60}Unknown host/i,
  /curl: \((?:6|7)\)/,
  // macOS seatbelt 真实形态（2026-09-13 真机实证，与主进程 network-trust.ts 同源成对修改）
  /(?:bind|connect|sendto|socket)[^\n]{0,60}(?:Operation not permitted|Permission denied|EPERM|unexpected error)/i,
  /getaddrinfo[^\n]{0,20}(?:EAI_AGAIN|ENOTFOUND|EPERM)/i,
];

function detectNetBlocked(resultText: string): boolean {
  return (
    SANDBOX_NET_OFF_HEADER.test(resultText) &&
    NET_BLOCKED_SIGNATURES.some((re) => re.test(resultText))
  );
}

/**
 * 工具链写拦截固定子串（spec 2026-10-01 §7/§8）。与 electron 侧 WRITE_BLOCKED_HINT
 * （sandbox-write-hint.ts，Task 4 逐字锁）同源——跨进程无共享模块，renderer 硬编码
 * 同一子串，两端测试各自逐字锁死。主进程 detectHomeWriteBlocked 命中时把完整提示段
 * 追加到 bash 结果尾部，renderer 据此置引导卡标志。
 */
/**
 * A 子系统 StreamState。
 *
 * extends AggregatedStream（A5 共用聚合函数输出）+ 补充会话上下文字段。
 *
 * A5 的 AggregatedStream 缺 3 个会话上下文字段（streamSessionId / botUserId /
 * parentStreamSessionId）——这些不在 events 里（events 只描述内容），需要从 message
 * 推断。本 task 在 StreamState 内补齐为可选字段，消费方按需从 message 关联。
 */
export interface StreamState extends AggregatedStream {
  /** 关联 SQLite messages.id（streams Map 的 key，A 子系统改用 messageId 索引） */
  messageId: string;
  /** 第一条 event 的 createdAt（用于消息混合排序） */
  startedAt: number;
  /** A5 缺失字段补齐：从 message.streamSessionId 推断 */
  streamSessionId?: string;
  /** A5 缺失字段补齐：从 message.sender 推断 */
  botUserId?: string;
  /** A5 缺失字段补齐：从 message.parentStreamSessionId 推断 */
  parentStreamSessionId?: string;
  /**
   * D8（2026-10-31 dispatch 卡透明化）：该流最后一个实时事件的应用时刻。
   * 仅 applyEventBatch（实时推送）刷新——历史回放（hydrateFromEvents）与用户
   * 触发展开（expand*）只保留既有值、不算活动；流终态后冻结。
   * dispatch 卡/在途面板的「活动 Ns 前」停滞指示数据源。
   */
  lastEventAt?: number;
}

interface StreamStoreState {
  /** messageId → 聚合状态（A 子系统：keyed by messageId，不再用 streamSessionId） */
  streams: Map<string, StreamState>;
  /**
   * v2.4.x net-off 拦截一次性标志：实时批次检测到「沙箱断网导致 bash 网络失败」即置位。
   * 每 app 运行至多置一次、不自动复位（reset 也不清）——卡由用户 dismiss 或重启自然消失。
   */
  netBlockedSeen: boolean;
  /**
   * 接收主进程 MessageEventBuffer flush 推送的批量 events。
   * 累积到内部 eventLog；序号递增的批次只把新事件推进折叠，其余情况从头重新聚合受影响的 messageId。
   *（v2.5 工具链子串扫描链已于 2026-10-03 随事件驱动授权卡废除——写拦截信号
   *  走 sandbox:writeBlocked 推送 + write-grant.store，见 spec §5.4）
   */
  applyEventBatch: (batch: MessageEventRow[]) => void;
  /**
   * 重启场景：从 IPC im.getMessages 拉到的 events 初始化指定 messageId 的 StreamState。
   * 与实时路径走同一个折叠（这里经 aggregateEvents 从头折叠），保证重启后聚合一致。
   *
   * fallbackBody（事件裁剪回退，2026-09-25）：getMessages 对更早/巨型消息只回
   * 结构事件（无 text_delta）——终态且聚合正文为空时用 message.body 回填，
   * 缺省（旧调用方）行为不变。
   */
  hydrateFromEvents: (messageId: string, events: MessageEventRow[], fallbackBody?: string) => void;
  /**
   * 生产端聚合快照水合（2026-12-27 第五批 Task 7，设计 §G.2.13）：巨型消息在
   * getMessages / loadOlder 改走 streamSnapshots——把主进程折叠状态原样导入
   * （createStreamAggregatorFromState），并入先到的实时尾部（既有日志里真实事件且
   * seq > coveredThroughSeq，按 seq 升序去重）并逐条 push；此后该消息可继续吃实时批次
   * （快照基线分支）。与 hydrateFromEvents 同款正文回退逻辑，不触发断网检测。
   */
  hydrateFromSnapshot: (messageId: string, snapshot: StreamSnapshot, fallbackBody?: string) => void;
  /**
   * thinking 全量展开（2026-10-14 P0-2，wire 截断配套）：用 getMessageThinking
   * 拉回的全量游程（seq 与截断版同源）替换 eventLog 里的截断 thinking 与
   * marker，重新聚合——截断标志自然消失，交错顺序（seq 序）保真。
   * fallbackBody 语义同 hydrateFromEvents（零 text_delta 终态消息的正文回退）。
   */
  expandThinking: (
    messageId: string,
    runs: Array<{ seq: number; delta: string }>,
    fallbackBody?: string,
  ) => void;
  /**
   * 工具结果全量展开（wire 截断第二刀）：用 getMessageToolResults 拉回的全量
   * （seq 与截断版同源）按 seq 替换 eventLog 里的截断 tool_call_result——新事件
   * 不带 truncated 键，重聚合后标志自然消失；success 等兄弟 payload 字段从
   * 原事件保留。零 text_delta 终态消息的正文回退从上次聚合结果继承（防洗白）。
   */
  expandToolResults: (
    messageId: string,
    results: Array<{ seq: number; callId: string; result: string }>,
  ) => void;
  /**
   * v2.4.x 网络信任卡路径置位入口（spec §6 防双弹）：ask 策略下网络失败由信任卡
   * 负责，本标志由信任卡出现时一并置位——与实时批次检测共用同一一次性语义。
   */
  markNetBlockedSeen: () => void;
  /** 清空所有 streams + 累积 events（切换 workspace / 登出时调用） */
  reset: () => void;
}

/**
 * 模块级累积 events 缓冲（按 messageId 分桶）。
 *
 * 放在模块级而非 store state：events 缓冲本身不需要触发 React 重渲染（只有聚合后的
 * streams Map 变化才需要），避免每次 set 都深拷贝大数组。
 */
const eventLogByMessage = new Map<string, MessageEventRow[]>();

/**
 * 每条消息的增量折叠缓存（设计 2026-12-25 §4.4），与 eventLogByMessage 同生命周期。
 * 序号严格递增的批次把新事件直接推进折叠；重复 / 乱序 / 水合或展开后的第一批
 * 回退到从头折叠整条日志。三条全量路径改写日志后 delete 对应条目，reset 清空。
 */
const aggregators = new Map<string, StreamAggregator>();

/** 折叠的「重建代数」：每次 rebuildAggregator 加一；只增不减，reset() 不归零（跨 reset 仍有区分度）。 */
let aggregatorEpoch = 0;
/** 折叠对象 → 它被重建时的代数。以对象为键，所以不需要随 aggregators.delete 清理。 */
const builtEpochs = new WeakMap<StreamAggregator, number>();

/**
 * 生产端聚合快照基线（设计 §G.2.13）：该消息由快照水合而来时记下。
 * 快照模式下 eventLogByMessage 只存尾部事件（seq > coveredThroughSeq 且非合成标记），
 * 折叠大小 = baseSize + log.length；lastRealSeq 随尾部推进（重复批丢弃的判据）。
 * 与 eventLogByMessage / aggregators 同生命周期，hydrateFromEvents 与 reset 清除。
 */
interface SnapshotBase {
  baseSize: number;
  lastRealSeq: number;
  startedAt: number;
}
const snapshotBases = new Map<string, SnapshotBase>();
/**
 * 每条消息最近一次水合传入的正文回退（hydrateFromEvents / hydrateFromSnapshot 在
 * fallbackBody !== undefined 时记录）：展开懒拉重建不传 fallbackBody 时也能保住
 * 零 text_delta 终态消息的正文回退。reset 清空。
 */
const fallbackBodyByMessage = new Map<string, string | undefined>();

/** 该消息当前是否处于快照基线模式（组件展开前据此先懒拉 wire 事件）。 */
export function isSnapshotHydrated(messageId: string): boolean {
  return snapshotBases.has(messageId);
}

/** 测试钩子：读某条消息折叠的计数与重建代数（没有折叠时返回 undefined）。 */
export function __aggregatorStatsForTest(
  messageId: string,
): { size: number; processed: number; epoch: number } | undefined {
  const agg = aggregators.get(messageId);
  // 折叠只经 rebuildAggregator 进表，所以必有代数
  return agg === undefined
    ? undefined
    : { size: agg.size, processed: agg.processed, epoch: builtEpochs.get(agg)! };
}

/**
 * 日志里最后一个「真实事件」的序号（从末尾往前跳过合成标记；没有真实事件时为 -Infinity）。
 *
 * 不能用日志末尾的序号：历史加载会给终态消息追加序号 10 亿的合成标记，恢复任务后
 * 真实事件续写在它后面（日志形如「真实事件…、合成标记、真实事件…」）。若按末尾
 * 序号判，这条路径的每一批都会落进回退分支，增量修复在「重启后恢复任务」上静默失效。
 * 合成标记至多一两个，向前跳过的成本是 O(1)。
 */
function lastRealEventSeq(log: MessageEventRow[]): number {
  for (let i = log.length - 1; i >= 0; i--) {
    const seq = log[i]!.seq;
    if (!isSyntheticMarkerSeq(seq)) return seq;
  }
  return -Infinity;
}

/**
 * 快路径判据（设计 2026-12-25 §4.4）：折叠与日志同步、本批全是真实事件、
 * 批内序号严格递增、且第一个序号大于日志最后一个真实事件的序号。
 */
function canAppendIncrementally(
  agg: StreamAggregator,
  log: MessageEventRow[],
  events: MessageEventRow[],
): boolean {
  if (agg.size !== log.length) return false;
  let prev = lastRealEventSeq(log);
  for (const e of events) {
    // 新事件是合成标记（生产上不会随实时推送进入）→ 走回退路径；
    // 用 !(seq > prev) 同时覆盖回退、相等与 NaN
    if (isSyntheticMarkerSeq(e.seq) || !(e.seq > prev)) return false;
    prev = e.seq;
  }
  return true;
}

/** 从头折叠整条日志并登记为新缓存。 */
function rebuildAggregator(msgId: string, log: MessageEventRow[]): StreamAggregator {
  const rebuilt = createStreamAggregator();
  for (const e of log) rebuilt.push(e);
  aggregatorEpoch += 1;
  builtEpochs.set(rebuilt, aggregatorEpoch);
  aggregators.set(msgId, rebuilt);
  return rebuilt;
}

export const useStreamStore = create<StreamStoreState>((set, get) => ({
  streams: new Map(),
  netBlockedSeen: false,

  applyEventBatch: (batch) => {
    if (batch.length === 0) return;
    // net-off 检测只看实时批次；hydrateFromEvents 回放历史不触发（「重启自然消失」语义）
    // 只扫描本批（批很小），不回看整条消息日志。
    // 镜像事件（payload.mirror=true，远端复制）豁免：沙箱 tag 与拒绝签名描述的是对端
    // 节点的环境，与主节点的沙箱 / 网络无关——不触发本机的断网通知卡（步 1 任务 10）；
    // 镜像事件照常进事件日志与重聚合，豁免的只有这道检测
    // netBlockedSeen 已置位后整批跳过扫描（一次性标志只置不清，置位后不再需要检测）
    const netBlocked =
      !get().netBlockedSeen &&
      batch.some(
        (e) =>
          e.eventType === 'tool_call_result' &&
          e.payload.mirror !== true &&
          typeof e.payload.result === 'string' &&
          detectNetBlocked(e.payload.result),
      );
    // 按 messageId 分组，保持批内顺序与批内首次出现的顺序
    const grouped = new Map<string, MessageEventRow[]>();
    for (const e of batch) {
      const group = grouped.get(e.messageId);
      if (group === undefined) grouped.set(e.messageId, [e]);
      else group.push(e);
    }
    const snapshots = new Map<string, AggregatedStream>();
    for (const [msgId, events] of grouped) {
      const log = eventLogByMessage.get(msgId) ?? [];
      const agg = aggregators.get(msgId);
      const snapBase = snapshotBases.get(msgId);
      let active: StreamAggregator;
      if (snapBase !== undefined && agg !== undefined) {
        // 快照基线分支（设计 §G.2.13）：只收批内真实事件且 seq > lastRealSeq 的（≤ 已覆盖
        // 的视为重复丢弃；同 seq 首见胜出），按 seq 升序推进尾部日志与折叠并抬高 lastRealSeq。
        // 维护不变量 agg.size === baseSize + log.length（尾部日志只存快照之后事件）。
        const freshBySeq = new Map<number, MessageEventRow>();
        for (const e of events) {
          if (isSyntheticMarkerSeq(e.seq) || e.seq <= snapBase.lastRealSeq) continue;
          if (!freshBySeq.has(e.seq)) freshBySeq.set(e.seq, e);
        }
        const fresh = [...freshBySeq.values()].sort((a, b) => a.seq - b.seq);
        if (fresh.length > 0) {
          if (!eventLogByMessage.has(msgId)) eventLogByMessage.set(msgId, log);
          for (const e of fresh) {
            log.push(e);
            agg.push(e);
          }
          snapBase.lastRealSeq = fresh[fresh.length - 1]!.seq;
        }
        active = agg;
      } else if (agg !== undefined && canAppendIncrementally(agg, log, events)) {
        // 快路径：不扫描、不排序，只把本批新事件推进日志与折叠
        for (const e of events) {
          log.push(e);
          agg.push(e);
        }
        // 折叠只在登记日志之后创建——走到这里日志必已在表里，这一行只是防御
        if (!eventLogByMessage.has(msgId)) eventLogByMessage.set(msgId, log);
        active = agg;
      } else {
        // 回退路径：按 seq 去重后并入、整体按 seq 排序，再从头折叠整条日志
        // D14（验收报告）：去重按 seq（桶内唯一、由 DB 计数器分配）而非 id——
        // 流式事件与重启 hydrate 的 id 生成时机不同，按 id 去重在 id 缺失/占位时
        // 会误杀后续批次（P0-5）
        let changed = false;
        for (const e of events) {
          if (log.some((x) => x.seq === e.seq)) continue;
          log.push(e);
          changed = true;
        }
        if (changed) {
          // seq 已由批内有序 + 桶内单调，单次排序足够——不要挪回去重循环（D14 修掉的 O(N·batch·logN)）
          log.sort((a, b) => a.seq - b.seq);
          eventLogByMessage.set(msgId, log);
          active = rebuildAggregator(msgId, log);
        } else if (agg === undefined || agg.size !== log.length) {
          // 纯重复批但折叠缺失 / 失步（如水合或展开后的第一批）：补建一次；
          // 日志未变且折叠仍同步时保留原折叠，不重建
          eventLogByMessage.set(msgId, log);
          active = rebuildAggregator(msgId, log);
        } else {
          active = agg;
        }
      }
      snapshots.set(msgId, active.snapshot());
    }
    set((state) => {
      const newStreams = new Map(state.streams);
      for (const [msgId, aggregated] of snapshots) {
        const events = eventLogByMessage.get(msgId) ?? [];
        // 快照基线模式用记下的 startedAt（尾部日志首事件不是消息起点）
        const snapStartedAt = snapshotBases.get(msgId)?.startedAt;
        newStreams.set(msgId, {
          ...aggregated,
          messageId: msgId,
          startedAt: snapStartedAt ?? events[0]?.createdAt ?? Date.now(),
          // D8 最后活动：实时批即活动；终态后冻结（保留此前值）
          lastEventAt:
            aggregated.status === 'streaming'
              ? Date.now()
              : state.streams.get(msgId)?.lastEventAt,
        });
      }
      return {
        streams: newStreams,
        // 一次性标志只置不清（netBlocked=false 时不写入，保持现值）
        ...(netBlocked ? { netBlockedSeen: true } : {}),
      };
    });
  },

  hydrateFromEvents: (messageId, events, fallbackBody) => {
    // 空 events 防御（P0-4）：零事件消息（用户消息）不创建 streams 条目——
    // aggregateEvents([]) 的默认 status 是 'streaming'，写入会让 MessageBubble
    // 把静态消息渲染成空的"流式中"气泡，消息文本不可见。
    if (events.length === 0) return;
    // 完整事件权威覆盖快照基线（设计 §G.2.13）：展开懒拉拿回 wire 事件后退出快照模式
    snapshotBases.delete(messageId);
    // 正文回退表：缺省 fallbackBody 时取用该消息最近一次水合记下的值（展开懒拉重建
    // 不传 fallbackBody 也能保住零 text_delta 终态消息的静态正文）
    const effectiveFallbackBody = fallbackBody ?? fallbackBodyByMessage.get(messageId);
    if (fallbackBody !== undefined) fallbackBodyByMessage.set(messageId, fallbackBody);
    // 按 seq 归并而非整体覆盖（2026-09-26 任务框丢失 P0）：同 seq 以 hydrate
    // （DB 权威）为准；已积累的更大 seq 实时事件保留——截断载荷（如流中快照）
    // 不得抹掉实时视图
    const bySeq = new Map((eventLogByMessage.get(messageId) ?? []).map((e) => [e.seq, e]));
    for (const e of events) bySeq.set(e.seq, e);
    const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    eventLogByMessage.set(messageId, merged);
    aggregators.delete(messageId);
    set((state) => {
      const newStreams = new Map(state.streams);
      const aggregated = aggregateEvents(eventLogByMessage.get(messageId) ?? []);
      // 事件裁剪回退（2026-09-25）：getMessages 对更早/巨型消息只回结构事件
      //（无 text_delta）——终态消息正文以 message.body 为单一真相源，聚合
      // 正文为空且给了 fallbackBody 时回填，保证带工具卡的历史消息文本可见；
      // segments 末尾补 text 段（AgentStreamBubble 按 segments 线性渲染）。
      // 仅终态生效：流式消息正文以 delta 为准，回退会盖掉进行中的空窗。
      const useFallback =
        effectiveFallbackBody !== undefined &&
        effectiveFallbackBody.trim() !== '' &&
        aggregated.status !== 'streaming' &&
        aggregated.text === '';
      const text = useFallback ? effectiveFallbackBody : aggregated.text;
      const segments = useFallback
        ? [...aggregated.segments, { kind: 'text' as const, text: effectiveFallbackBody }]
        : aggregated.segments;
      newStreams.set(messageId, {
        ...aggregated,
        text,
        segments,
        messageId,
        startedAt: merged[0]?.createdAt ?? Date.now(),
        // D8：历史回放不算实时活动——保留实时路径积累的值，不刷新
        lastEventAt: state.streams.get(messageId)?.lastEventAt,
      });
      return { streams: newStreams };
    });
  },

  hydrateFromSnapshot: (messageId, snapshot, fallbackBody) => {
    // 畸形快照状态防御（设计 §G.2.13 闭环裁定）：线协议载荷不可信——构造失败时只告警、
    // 不建快照基线、不写 stream（该消息回退静态气泡），其余消息水合不受影响
    let agg: StreamAggregator;
    let baseSize: number;
    try {
      const state = snapshot.state;
      if (state === null || typeof state !== 'object' || Array.isArray(state)) {
        throw new Error('快照状态不是对象');
      }
      agg = createStreamAggregatorFromState(state);
      baseSize = state.processedCount;
      if (typeof baseSize !== 'number' || !Number.isFinite(baseSize)) {
        throw new Error('快照 processedCount 非法');
      }
    } catch (err) {
      console.warn('快照状态畸形，跳过水合（消息保持静态气泡）', err);
      return;
    }
    // 保留先到的尾部：既有日志里真实事件且 seq > coveredThroughSeq，按 seq 升序、同 seq 保首见
    const existing = eventLogByMessage.get(messageId) ?? [];
    const tailBySeq = new Map<number, MessageEventRow>();
    for (const e of existing) {
      if (isSyntheticMarkerSeq(e.seq) || e.seq <= snapshot.coveredThroughSeq) continue;
      if (!tailBySeq.has(e.seq)) tailBySeq.set(e.seq, e);
    }
    const tail = [...tailBySeq.values()].sort((a, b) => a.seq - b.seq);
    for (const e of tail) agg.push(e);
    const lastRealSeq = tail.length > 0 ? tail[tail.length - 1]!.seq : snapshot.coveredThroughSeq;
    eventLogByMessage.set(messageId, tail);
    aggregators.set(messageId, agg);
    aggregatorEpoch += 1;
    builtEpochs.set(agg, aggregatorEpoch);
    const startedAt = snapshot.firstCreatedAt ?? Date.now();
    snapshotBases.set(messageId, { baseSize, lastRealSeq, startedAt });
    if (fallbackBody !== undefined) fallbackBodyByMessage.set(messageId, fallbackBody);
    set((state) => {
      const newStreams = new Map(state.streams);
      const aggregated = agg.snapshot();
      const effectiveFallback = fallbackBody ?? fallbackBodyByMessage.get(messageId);
      const useFallback =
        effectiveFallback !== undefined &&
        effectiveFallback.trim() !== '' &&
        aggregated.status !== 'streaming' &&
        aggregated.text === '';
      const text = useFallback ? effectiveFallback : aggregated.text;
      const segments = useFallback
        ? [...aggregated.segments, { kind: 'text' as const, text: effectiveFallback }]
        : aggregated.segments;
      newStreams.set(messageId, {
        ...aggregated,
        text,
        segments,
        messageId,
        startedAt,
        // D8：历史回放不算实时活动——保留实时路径积累的值，不刷新
        lastEventAt: state.streams.get(messageId)?.lastEventAt,
      });
      return { streams: newStreams };
    });
  },

  expandThinking: (messageId, runs, fallbackBody) => {
    const log = eventLogByMessage.get(messageId);
    if (!log || runs.length === 0) return;
    // 快照基线模式下日志只有尾部事件，尚未懒拉完整事件（组件展开前先 hydrateFromEvents）
    if (snapshotBases.has(messageId)) return;
    // seq → createdAt 保留映射：全量游程不携带 createdAt，沿用截断版的对应值
    const createdAtBySeq = new Map(log.map((e) => [e.seq, e.createdAt]));
    const lastCreatedAt = log[log.length - 1]?.createdAt ?? Date.now();
    // 剔除截断版 thinking 与 marker，换入全量游程，按 seq 归并（交错顺序保真）
    const kept = log.filter(
      (e) => e.eventType !== 'thinking_delta' && e.eventType !== 'thinking_truncated',
    );
    const full = runs.map((r) => ({
      id: `expand-${messageId}-${r.seq}`,
      messageId,
      seq: r.seq,
      eventType: 'thinking_delta' as const,
      payload: { delta: r.delta },
      createdAt: createdAtBySeq.get(r.seq) ?? lastCreatedAt,
    }));
    const merged = [...kept, ...full].sort((a, b) => a.seq - b.seq);
    eventLogByMessage.set(messageId, merged);
    aggregators.delete(messageId);
    set((state) => {
      const newStreams = new Map(state.streams);
      const aggregated = aggregateEvents(merged);
      // 正文回退语义与 hydrateFromEvents 一致：零 text_delta 终态消息正文以
      // message.body 为单一真相源，防展开重聚合把静态正文洗掉
      const useFallback =
        fallbackBody !== undefined &&
        fallbackBody.trim() !== '' &&
        aggregated.status !== 'streaming' &&
        aggregated.text === '';
      const text = useFallback ? fallbackBody : aggregated.text;
      const segments = useFallback
        ? [...aggregated.segments, { kind: 'text' as const, text: fallbackBody }]
        : aggregated.segments;
      newStreams.set(messageId, {
        ...aggregated,
        text,
        segments,
        messageId,
        startedAt: merged[0]?.createdAt ?? Date.now(),
        // D8：用户触发展开不算 agent 活动——保留既有值
        lastEventAt: state.streams.get(messageId)?.lastEventAt,
      });
      return { streams: newStreams };
    });
  },

  expandToolResults: (messageId, results) => {
    const log = eventLogByMessage.get(messageId);
    if (!log || results.length === 0) return;
    // 快照基线模式下日志只有尾部事件，尚未懒拉完整事件（组件展开前先 hydrateFromEvents）
    if (snapshotBases.has(messageId)) return;
    // seq → 全量替换事件：payload 从原事件继承兄弟字段（success 等），
    // 剥掉 truncated/fullLength 截断键——重聚合后标志自然消失
    const oldBySeq = new Map(log.map((e) => [e.seq, e]));
    const replaceBySeq = new Map<number, MessageEventRow>();
    for (const r of results) {
      const old = oldBySeq.get(r.seq);
      const { truncated: _t, fullLength: _f, ...rest } = (old?.payload ?? {}) as Record<string, unknown>;
      replaceBySeq.set(r.seq, {
        id: old?.id ?? `expand-${messageId}-${r.seq}`,
        messageId,
        seq: r.seq,
        eventType: 'tool_call_result',
        payload: { ...rest, callId: r.callId, result: r.result },
        createdAt: old?.createdAt ?? (log[log.length - 1]?.createdAt ?? Date.now()),
      });
    }
    const merged = log.map((e) => replaceBySeq.get(e.seq) ?? e);
    eventLogByMessage.set(messageId, merged);
    aggregators.delete(messageId);
    set((state) => {
      const newStreams = new Map(state.streams);
      const aggregated = aggregateEvents(merged);
      // 零 text_delta 终态消息的正文回退继承上次聚合（expandThinking 的
      // fallbackBody 同款语义，此处无 body props——从 prev stream 继承）
      const prev = state.streams.get(messageId);
      const keepFallback =
        aggregated.status !== 'streaming' && aggregated.text === '' && prev !== undefined && prev.text !== '';
      const text = keepFallback ? prev.text : aggregated.text;
      const segments = keepFallback
        ? [...aggregated.segments, { kind: 'text' as const, text: prev.text }]
        : aggregated.segments;
      newStreams.set(messageId, {
        ...aggregated,
        text,
        segments,
        messageId,
        startedAt: merged[0]?.createdAt ?? Date.now(),
        // D8：用户触发展开不算 agent 活动——保留既有值
        lastEventAt: state.streams.get(messageId)?.lastEventAt,
      });
      return { streams: newStreams };
    });
  },

  reset: () => {
    eventLogByMessage.clear();
    aggregators.clear();
    snapshotBases.clear();
    fallbackBodyByMessage.clear();
    // 刻意不清 netBlockedSeen：一次性标志每 app 运行至多置一次，workspace 切换不重置
    set({ streams: new Map() });
  },

  markNetBlockedSeen: () => {
    // 一次性标志只置不清（与 applyEventBatch 检测路径同一语义）
    set((state) => (state.netBlockedSeen ? {} : { netBlockedSeen: true }));
  },

}));
