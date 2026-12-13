// renderer/src/components/im/MessageList.tsx
//
// 消息流：读取当前激活会话的消息列表，滚动模型 = react-virtuoso 行级虚拟化。
// 空态分三种：未选会话 / 加载中 / 无消息——v2.1 P2 Task 13 接 EmptyState 原子件
// （MessageSquare 图标，token 化语义色）。
//
// v2.0 A 子系统：不在列表底部追加 activeRoomStreams（旧 v1.4 逻辑）。每条
// message 是否流式由行组件按 message.id 查 stream.store 判断——streaming 时
// 渲染 AgentStreamBubble，否则渲染静态消息。
// Task 11（2026-11-26-autonomous-leader-continuous-reply §7.1）：顶层行经
// groupTimelineRows 分成「回复组」与「独立行」——组内行由 AgentReplyRow 逐行
// 渲染（外框拆为行级装饰，组级状态行随末行），独立行保持原形态。
// Task 5（2026-12-13 时间线虚拟化 §2.1）：分组结果再经 flattenTimeline 展平成
// 行级 flat rows，行容器带 `data-ml-row` + `id=msg-<id>` 锚。
// Task 6（本提交，spec 2026-12-13 §2.2 滚动语义映射表）：Virtuoso 正式接管
// 滚动模型——DOM 只挂视口附近行（O(视口) 挂载），全部滚动语义按下表重接：
//
//   §2.2 映射表（逐行，旧行 → 新机制）：
//   1. 首渲染 / 会话切换 / 自己发消息无条件贴底
//      → 首渲染 + 会话切换：`key={activeSessionId}` 重挂 + initialTopMostItemIndex
//        落末行（align 'end'——对齐旧 scrollTo(scrollHeight) 的「见末行尾部」）
//      → 自己发消息：forceSticky ref 置位（末行是新 turn anchor——owner 或
//        system 回执唤醒，§5.3 口径），followOutput 消费一次后清
//   2. agent 追加只在底部时跟随 → followOutput 的 isAtBottom 分支
//      （followPolicy；atBottomThreshold 显式 120px = 旧 isNearBottomRef 口径，
//        默认 4px 会把 4~119px 的跟随带静默收窄）
//   3. 流式内容增长贴底 → Virtuoso 内建路径（atBottom 状态下 item 增高经
//      ResizeObserver 重测 → SIZE_INCREASED 自动贴底，Task 1 判定②真机实证；
//      旧 useStreamStore.subscribe + rAF 手动 scrollToBottom 随之退役——
//      spec 已知限制 3 的兜底不需要）
//   4. scrollTop === 0 触发翻页 → startReached（防抖 / 到底短路在 store 的
//      loadOlder；increaseViewportBy 提前量 ~600px）
//   5. 翻页前置拼接锚定 → firstItemIndex 递减（净增行数 = 旧首行 id 在新数组
//      中的位次；锚定由 virtuoso 内建，旧 pendingScrollRestore 高度差手算退役）
//   6. getElementById + scrollIntoView 定位 → timeline-scroll-bridge 桥
//      （scrollToMessage = flatIndexOf 查表 → scrollToIndex 居中 → 双 rAF →
//      flash；Task 7 的两个锚点消费）
//
// 旧机制删除对照（删除前逐条确认有等价新机制）：handleScroll（scrollTop===0
// 检测 → startReached；近底 120px 判定 → atBottomThreshold）、
// pendingScrollRestore（高度差锚定 → firstItemIndex 内建锚定）、isNearBottomRef
// （在底部判定由 Virtuoso 内部维护——followOutput 的 isAtBottom 参数即其输
// 出；2026-12-13 收口：曾用 atBottomStateChange 回调镜像进 atBottomRef，全
// 程零读者，删）、isFirstRender / prevRoomIdRef（→ key 重挂 +
// initialTopMostItemIndex）、useStreamStore.subscribe 的 rAF 贴底
// effect（→ Virtuoso SIZE_INCREASED 内建路径，见上表第 3 行）。
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
import { Virtuoso, type Components, type VirtuosoHandle } from 'react-virtuoso';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBotNameMap, useAgentNameByInstance } from '../../lib/useBotNames';
import { MessageBubble } from './MessageBubble';
import { TaskChip } from './TaskChip';
import { EmptyState } from '../ui/EmptyState';
import { MessageFlashStyle, flashMessage } from '../common/MessageFlash';
import { isTopLevelMessage, isLaneMilestoneRow } from '../../lib/locate-message';
import {
  isCycleAnchorRow,
  isCycleSummaryRow,
  parseCycleAnchorBody,
  parseCycleSummaryBody,
} from '../../lib/cycle-rows';
import { groupTimelineRows, type TimelineItem } from '../../lib/reply-group';
import { flattenTimeline, flatIndexOf, type FlatRow } from '../../lib/timeline-items';
import { isReceiptRow } from '../../lib/receipt-meta';
import { resolveReceiptAgentName } from './AgentReplyGroup';
import { AgentReplyRow } from './AgentReplyRow';
import { sessionDerivations, dispatchSegmentByTaskIdCached } from '../../lib/session-derivations';
import { ReceiptRow } from './ReceiptRow';
import { isTurnAnchor } from '../../lib/sender';
import { PendingDispatchBubble } from './PendingDispatchBubble';
import {
  followPolicy,
  nextFirstItemIndex,
  INITIAL_FIRST_ITEM_INDEX,
  type FollowPolicyResult,
} from '../../lib/timeline-scroll';
import {
  registerTimelineScroll,
  unregisterTimelineScroll,
  type TimelineScrollApi,
} from '../../lib/timeline-scroll-bridge';
import type { ImMessage, TaskRow } from '../../ipc/types';

/** 顶层时间线行：普通消息（open 周期内 owner 行带「已送达队长 · 周期进行中」标记）；
 *  链过程行不进对话流，呈现全在运行面板。 */
type TimelineRow = {
  message: ImMessage;
  /** open 周期内发出的用户消息——气泡带「已送达队长 · 周期进行中」标记（C3 T3） */
  cycleDelivered?: boolean;
};

/** 近底阈值（px）——旧 isNearBottomRef 的「距底 < 120」口径（agent 追加跟随与
 *  流式贴底的判定带）。Virtuoso 的 atBottomThreshold 默认 4px，不显式设会把
 *  4~119px 区间的跟随行为静默收窄（Task 1 防雷情报）。 */
const AT_BOTTOM_THRESHOLD = 120;

/** 视口外预渲染量（px）：上下各 600 ≈ 一屏——startReached 的翻页提前量（§2.2
 *  第 4 行「含 overscan 提前量」）+ 快速滚动时空白缓冲。同时钉住 DOM 行数锁
 *  （§2.5：视口 ~20 行 × 3 ≤ 60 行）的量级。 */
const INCREASE_VIEWPORT_BY = { top: 600, bottom: 600 } as const;

/**
 * 列表头（§2.2 第 4 行的翻页状态位 + 旧容器 py-4 的上沿）：「加载历史中…」/
 * 「— 已到顶部 —」随首行滚动（非 sticky，对齐旧容器顶部的两条提示位）。
 * 自订阅 store（components 需模块级稳定引用——身份变化会整头重挂）。
 */
function TimelineHeader(): JSX.Element {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const loadingOlder = useSessionStore((s) =>
    activeSessionId ? s.loadingOlderBySession.get(activeSessionId) ?? false : false,
  );
  const hasMore = useSessionStore((s) =>
    activeSessionId ? s.hasMoreBySession.get(activeSessionId) ?? true : true,
  );
  const messageCount = useSessionStore(
    (s) => (activeSessionId ? s.messagesBySession.get(activeSessionId)?.length ?? 0 : 0),
  );
  return (
    <div>
      {loadingOlder && <div className="text-center text-xs text-tertiary py-2">加载历史中…</div>}
      {!hasMore && !loadingOlder && messageCount > 0 && (
        <div className="text-center text-xs text-tertiary py-2">— 已到顶部 —</div>
      )}
      {/* 旧滚动容器 py-4 的上内边距等价物 */}
      <div className="h-4" aria-hidden />
    </div>
  );
}

/**
 * 列表脚（启动期排队占位 + 旧容器 py-4 的下沿）：占位气泡位于消息流末尾，
 * 就绪后由真实流式回复接管（spec 2026-11-13）；自订阅理由同 TimelineHeader。
 */
function TimelineFooter(): JSX.Element {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const pendingDispatch = useSessionStore((s) =>
    activeSessionId ? s.pendingDispatchBySession.get(activeSessionId) : undefined,
  );
  return (
    <div>
      {activeSessionId && pendingDispatch ? <PendingDispatchBubble state={pendingDispatch} /> : null}
      {/* 旧滚动容器 py-4 的下内边距等价物 */}
      <div className="h-4" aria-hidden />
    </div>
  );
}

/** components 常量（引用稳定——内联对象每渲染新身份会不必要地重挂头脚） */
const TIMELINE_COMPONENTS: Components<FlatRow, unknown> = {
  Header: TimelineHeader,
  Footer: TimelineFooter,
};

/** 双 rAF：先等 React commit 再查 DOM（revealMessage 同款口径） */
function nextFrame(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

export function MessageList() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const messages = useSessionStore((s) =>
    activeSessionId ? s.messagesBySession.get(activeSessionId) : undefined,
  );
  const loading = useSessionStore((s) => s.loading);
  const loadOlder = useSessionStore((s) => s.loadOlder);
  // v2.0 P1 Task 11：无登录概念——单用户本地应用，本地用户消息 sender 固定 'owner'
  // （session-service.sendUserMessage 写入侧约定），气泡左右对齐据此判定
  const currentUserId = 'owner';
  const botNameByUserId = useBotNameMap();
  const virtuosoRef = useRef<VirtuosoHandle | null>(null);
  /** 无条件贴底位（自己发消息，§2.2 第 1 行末条）——followOutput 消费一次后清 */
  const forceStickyRef = useRef(false);
  /**
   * 流式贴底门控位（M2 兜底回接）：Virtuoso atBottomStateChange 维护的「在底部」
   * 态（120px 窗 = 旧 isNearBottomRef 语义）。流 store 批次到达时读它决定跟不跟。
   * 初值 true：挂载即贴底（initialTopMostItemIndex），首次状态通知前视作在底。
   */
  const atBottomRef = useRef(true);
  /** 末条消息 id（识别「自己发送的消息刚追加」——同旧 prevLastMsgIdRef） */
  const prevLastMsgIdRef = useRef<string | null>(null);
  /** 渲染期 flat rows 快照（桥的 scrollToMessage 稳定回调读最新值——闭包会过期） */
  const flatRowsRef = useRef<readonly FlatRow[]>([]);
  /** 已见会话（切换检测——贴底与基准重置的判据，旧 prevRoomIdRef 的职责拆分） */
  const prevSessionRef = useRef<string | null>(activeSessionId);
  /** firstItemIndex 派生基准（渲染期更新——见下方 (c) 段注释的时序论证） */
  const scrollBaseRef = useRef<{
    session: string | null;
    rows: readonly FlatRow[];
    firstItemIndex: number;
  } | null>(null);

  // ── P3 链集合对账（spec 2026-11-22-dispatch-scheduling-linearization §6.2）──
  // 链集合 = 消息行 taskId 命中 task store origin='dispatch' 簿记行（簿记行
  // id 即链 id——两 ID 空间经此对账；origin='user' 的 kickoff T-xxx 不归链）。
  // 命中的非顶层行不进对话流（呈现全在运行面板），本表承担链行剔除与
  // 里程碑 chip 的对账。
  const dispatchTasks = useTaskStore((s) => s.tasks);
  const dispatchTaskById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const t of dispatchTasks) {
      if (t.origin === 'dispatch') map.set(t.id, t);
    }
    return map;
  }, [dispatchTasks]);

  // ── 周期语境派生（A1 会话级共享缓存：同 messages 引用全树共享，O(1) 命中；
  //    rows 构造 / 里程碑 chip 双语境共用，undefined 走共享空常量）──
  const derivs = useMemo(() => sessionDerivations(messages), [messages]);
  /** 链 → 所属周期分组号（里程碑 chip「在面板查看」的定位查找表——共享纯函数，与 P3 条目定位同源） */
  const chainCycleNoByTask = derivs.chainCycleNoMap;
  const focusChain = useRunPanelStore((s) => s.focusChain);

  /**
   * 里程碑链入口 chip：「在面板查看」——focusChain 定位面板对应链卡片
   * （链不在任何锚点下 → 未分组兜底组，cycleNo=null）。
   */
  const enterPanelChain = (taskId: string) => {
    focusChain(taskId, chainCycleNoByTask.get(taskId) ?? null);
  };

  /**
   * 顶层时间线行构造（单次线性扫描）。链行剔除口径 = isTopLevelMessage 单源
   * （终审 C2 消除双口径）：链命中且按顶层口径非顶层的行不进对话流——
   *   - 剔除（呈现进运行面板）：**没有结构化标记的旧回执行**（【dispatch 回执
   *     自动送达】前缀且无 receipt 标记——维持旧口径 §7.8）、子 agent 流行
   *     （parentStreamSessionId）、dispatch/task_reply/分段行。带合法标记的
   *     回执行按 isReceiptRow 顶层进对话流（Task 11 回复组，locate-message
   *     §7.8 口径），不在剔除之列。
   *   - 保持顶层：里程碑行（isLaneMilestoneRow，渲染时带链入口 chip；交接行
   *     handoff 标记 AL-R23 沿用此路径）与其余系统行——配额续跑 / 裁决超时
   *     提醒 / 用户兜底行（spec §5.5 明文顶层，黑名单降级会埋掉用户可见性）
   *   - 周期行（C3，spec §8.2/§8.4；UX rev2 ①方案 B 收敛后）：对话流零周期行
   *     ——锚点行只维护 open 周期游标后跳过，汇总行（含锚点缺失的孤儿汇总
   *     行）一律跳过，不再合并成卡也不独立占位（周期呈现全在右侧运行面板；
   *     数据层锚点/汇总两行保留不动）；坏载荷行不入周期分组，按普通
   *     system 行平铺降级（不吞可见性）
   *   - 其余行按 isTopLevelMessage 单源口径平铺（无 taskId 旧行/系统行
   *     兼容不回填）
   */
  const rows = useMemo<TimelineRow[]>(() => {
    // 链行剔除：链命中且非顶层（按单源口径）→ 不进对话流（呈现进运行面板）；
    // 里程碑行不受影响（其按顶层口径恒为顶层，保持原地）。
    const isDispatchChain = (id: string) => dispatchTaskById.has(id);
    const out: TimelineRow[] = [];
    // open 周期游标（C3 T3）：锚点行翻转——闭合是原行改写，扫描至最新锚点后
    // open=true 表示后续用户消息都在进行中周期内（标记「已送达队长」）
    let inOpenCycle = false;
    for (const m of messages ?? []) {
      if (isCycleAnchorRow(m)) {
        const body = parseCycleAnchorBody(m.body);
        if (body !== null) {
          inOpenCycle = body.status === 'open';
          // UX rev2 ①方案 B：对话流零周期行——锚点行只维护游标后跳过
          //（周期呈现全在右侧运行面板；数据层 cycle-rows 不动）
          continue;
        }
      } else if (isCycleSummaryRow(m)) {
        const body = parseCycleSummaryBody(m.body);
        if (body !== null) {
          // 同上：汇总行跳过（孤儿汇总行也不渲染——信息全在面板）
          continue;
        }
      }
      if (!isTopLevelMessage(m, isDispatchChain)) continue; // 链过程行不进对话流（呈现进面板）
      out.push({
        message: m,
        ...(m.sender === 'owner' && inOpenCycle ? { cycleDelivered: true } : {}),
      });
    }
    return out;
  }, [messages, dispatchTaskById]);

  // ── Task 11 回复组 → Task 5 行级展平（spec §2.1「行级展平虚拟化」）──
  // 顶层行 → 条目（回复组与独立行，纯函数单源）→ 行级 flat rows：组条目展平
  // 为逐行（组区间带 index/total/messages 引用），组外框视觉由 AgentReplyRow 按
  // 行位装饰（首行框头/中间行左右框/末行框底 + 组级状态行）——虚拟化粒度 =
  // 单条消息行（Task 6：data = flatRows 升序交 Virtuoso）。
  const items = useMemo<TimelineItem[]>(
    () => groupTimelineRows(rows.map((row) => row.message)),
    [rows],
  );
  const flatRows = useMemo<FlatRow[]>(() => flattenTimeline(items), [items]);
  flatRowsRef.current = flatRows; // 渲染期快照（桥读最新值——见声明处注释）
  // row 条目的附加标记查回表（cycleDelivered 只在 owner 行——组条目不含 owner 行）
  const rowById = useMemo(() => new Map(rows.map((row) => [row.message.id, row])), [rows]);
  // 已滚动基础 ssi 集（continuedBelow 的「末行已断开」判定数据源；A1 共享派生）
  const rolledStreamIds = derivs.rolledStreamIds;
  // 回执行名解析（独立回执行 AL-R29；组内回执行名在组行内解析）
  const agentNameByInstance = useAgentNameByInstance();
  const segmentByTaskId = useMemo(
    () => dispatchSegmentByTaskIdCached(messages),
    [messages],
  );
  /**
   * continuedBelow（§7.4 断开衔接）：组的末行是滚动承接基行（其 ssi 在已滚动集）
   * 且下一条目是用户消息——用户插话把它的回应断开，回应在新组（下方）。
   * 行级化：末行的下一条 flat 行即下一条目的首行（组首行带 group、独立行
   * group=null——用户消息恒为独立行）。
   */
  const continuedBelowOf = (flatIndex: number, row: FlatRow): boolean => {
    const next = flatRows[flatIndex + 1];
    if (next === undefined || next.group !== null || next.message.sender !== currentUserId) {
      return false;
    }
    const last = row.group?.messages[row.group.messages.length - 1];
    return last !== undefined && last.streamSessionId !== null && rolledStreamIds.has(last.streamSessionId);
  };

  // ── 渲染期滚动派生（§2.2 第 1 / 5 行）───────────────────────────────────────
  // 为什么在渲染期而不是 useEffect：Virtuoso 的 props 在**子组件**的
  // useLayoutEffect 里发布（dist 源码实证：`ye(() => { u(y, v) })`，
  // useLayoutEffect），followOutput / firstItemIndex 的消费先于父组件任何
  // effect——晚一拍设置会丢同一次提交的贴底 / 锚定。
  const lastMsg = messages?.[messages.length - 1];

  // (a) 会话切换：贴底由 key 重挂 + initialTopMostItemIndex 接管（§2.2 第 1 行
  //     前两条）。就地重置强制位与末行游标——不留给下一次追加误消费（否则：
  //     切会话后用户上滑浏览、agent 追加到达 → 残留 forceSticky 把用户拽回底部）。
  if (prevSessionRef.current !== activeSessionId) {
    prevSessionRef.current = activeSessionId;
    prevLastMsgIdRef.current = lastMsg?.id ?? null;
    forceStickyRef.current = false;
  }
  // (b) 同会话内末行变化（自己发消息，§2.2 第 1 行末条）：新末行是 turn anchor
  //     （owner / system 回执唤醒，§5.3 口径）→ 置 forceSticky（followOutput
  //     消费一次后清，见 followOutput 定义）；agent 行不置——只在底部时跟随
  //     （isAtBottom 分支，不打断浏览历史）。
  //     prevLastMsgIdRef 为 null = 首个数据渲染（空会话→首条消息 / 会话切换），
  //     贴底由挂载时的 initialTopMostItemIndex 覆盖，不置位（防残留）。
  //     边角（Task 6 评审传导，记录不改行为）：新末行若被 rows 构造过滤出
  //     flatRows（链簿记行 / 周期行等），data 不变 → followOutput 不触发 →
  //     置位残留，由下一次**可见**数据变化的 followOutput 消费。语义与旧行为
  //     同向（自己发起的回合终会以贴底收尾），且触发面极窄（被过滤的末行 +
  //     用户恰在其间上滑 + 后续才有可见追加三者同时成立），不视为缺陷。
  if (lastMsg !== undefined && lastMsg.id !== prevLastMsgIdRef.current) {
    const isFirstData = prevLastMsgIdRef.current === null;
    prevLastMsgIdRef.current = lastMsg.id;
    if (!isFirstData && isTurnAnchor(lastMsg.sender)) {
      forceStickyRef.current = true;
    }
  }

  // (c) firstItemIndex（§2.2 第 5 行）：数据窗口前置拼接 K 行 ↔ 基准递减 K，
  //     锚定由 virtuoso 内建（旧 pendingScrollRestore 高度差手算退役）。
  //     会话切换重置满容量基准（key 重挂 = Virtuoso 全新实例，首个基准无 delta
  //     语义）；旧首行 id 在新数组中的位次 = 净增行数（store 已按 id 去重）。
  //     位次查不到（行被过滤改派生，如链簿记行迟到剔除顶部行）→ 基准不动
  //     （锚定降级但不崩）。
  const prev = scrollBaseRef.current;
  let firstItemIndex: number;
  if (prev === null || prev.session !== activeSessionId) {
    firstItemIndex = INITIAL_FIRST_ITEM_INDEX;
  } else if (prev.rows === flatRows) {
    firstItemIndex = prev.firstItemIndex;
  } else {
    const prevFirstId = prev.rows[0]?.message.id;
    const prepended =
      prevFirstId !== undefined ? flatRows.findIndex((row) => row.message.id === prevFirstId) : -1;
    firstItemIndex =
      prepended > 0 ? nextFirstItemIndex(prev.firstItemIndex, prepended) : prev.firstItemIndex;
  }
  scrollBaseRef.current = { session: activeSessionId, rows: flatRows, firstItemIndex };

  // ── 滚动回调（props 形态，身份稳定减少行重渲）──────────────────────────────
  /**
   * followOutput 贴底策略（§2.2 第 1 / 2 行；Task 1 followPolicy 纯函数锁）：
   * forceSticky（自己发消息）压过 isAtBottom；否则按 isAtBottom（Virtuoso 内部
   * 以 atBottomThreshold=120 判定）决定跟随与否。消费一次后清（置位只吃一次）。
   */
  const followOutput = useCallback((isAtBottom: boolean): FollowPolicyResult => {
    const force = forceStickyRef.current;
    if (force) {
      forceStickyRef.current = false;
    }
    return followPolicy(isAtBottom, force);
  }, []);

  /** atBottomStateChange（M2 兜底门控）：Virtuoso 的在底部态通知（120px 窗）——写 atBottomRef 供流式贴底读取 */
  const onAtBottomChange = useCallback((atBottom: boolean) => {
    atBottomRef.current = atBottom;
  }, []);

  /** startReached（§2.2 第 4 行）：顶部触底翻页——防抖 / 到底短路在 store */
  const onStartReached = useCallback(() => {
    if (activeSessionId !== null) {
      void loadOlder(activeSessionId);
    }
  }, [activeSessionId, loadOlder]);

  /**
   * 定位桥实现（§2.2 第 6 行；Task 7 的 revealMessage / TaskProgressButton 消费）：
   * flatIndexOf 查表（data 空间索引）→ scrollToIndex 居中（scrollToIndex 收
   * **data 空间**索引——Task 1 判定①：与 computeItemKey / itemContent 的绝对
   * 空间不对称，勿混用）→ 等行挂载（双 rAF 起 + 有界重试——远距离跳转经
   * 偏移估算落点，目标行的挂载要几帧）→ DOM 锚点闪一次。
   * 空会话早退分支（Virtuoso 未挂载）或查表 miss / 行始终未挂载 → false
   * （调用方降级）。
   */
  const scrollToMessage = useCallback(async (messageId: string): Promise<boolean> => {
    const virtuoso = virtuosoRef.current;
    if (virtuoso === null) return false;
    const dataIdx = flatIndexOf(flatRowsRef.current, messageId);
    if (dataIdx < 0) return false;
    virtuoso.scrollToIndex({ index: dataIdx, align: 'center' });
    await nextFrame();
    // 有界重试（10 次 × nextFrame 双 rAF = ≤ 20 帧 ≈ 320ms）：目标行经
    // 估算跳转后的挂载有帧延迟——
    // 不重试会把可定位误报成 miss，把调用方送进降级路径
    for (let i = 0; i < 10 && document.getElementById(`msg-${messageId}`) === null; i += 1) {
      await nextFrame();
    }
    const el = document.getElementById(`msg-${messageId}`);
    if (el === null) return false;
    flashMessage(el);
    return true;
  }, []);

  // 桥注册（挂载注册 / 卸载注销——单实例时间线；注销只认自己防竞态）
  useEffect(() => {
    const api: TimelineScrollApi = { scrollToMessage };
    registerTimelineScroll(api);
    return () => {
      unregisterTimelineScroll(api);
    };
  }, [scrollToMessage]);

  // ── 流式增长贴底（M2 兜底回接，spec 已知限制 3 的锚点）──────────────────────
  // 为什么兜底是必须的：Virtuoso 的 SIZE_INCREASED realign 只在数据 / prop 变化后
  // 的 ~100ms 武装窗内生效（dist 源码实证：realign 订阅 setTimeout(100) 自毁、
  // 武装事件仅 totalCount / followOutput / autoscrollToBottom prop）——持续流式
  // 期间（行集不变、无 prop 变化）武装窗早已过期，纯内容增长永远不触发 realign
  // （真机探针实证：15 批 text_delta 增长，漂移 21→481px 无一次回贴）。
  // 兜底按旧实现的同语义接回：stream store 订阅（组件不为此重渲染——与 v2.2
  // 流式性能注同源）→ rAF 等 React 提交 → atBottom（120px 窗）为真才
  // scrollToIndex 末行。rAF 内二次门控（批次与帧之间用户上滑翻假 → 该帧不滚）。
  useEffect(() => {
    const unsubscribe = useStreamStore.subscribe(() => {
      if (!atBottomRef.current) return;
      requestAnimationFrame(() => {
        if (!atBottomRef.current) return;
        virtuosoRef.current?.scrollToIndex({ index: 'LAST', align: 'end' });
      });
    });
    return unsubscribe;
  }, []);

  if (!activeSessionId) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState icon={MessageSquare} title="未选择会话" description="在会话列表中选择一个房间开始对话" />
      </div>
    );
  }

  // 全局 loading 同时服务「会话列表刷新」（handleSend → loadSessions）；
  // 当前会话已有消息缓存时，后台刷新不得拆掉时间线（2026-12-09 发送后白屏）。
  if (loading && messages === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState icon={MessageSquare} title="加载中…" />
      </div>
    );
  }

  if (!messages || messages.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState icon={MessageSquare} title="暂无消息" description="发送第一条消息开始对话" />
      </div>
    );
  }

  /**
   * 行渲染（itemContent 的载荷）：与改前 flatRows.map 的逐行分支一致——组行
   * 经 AgentReplyRow（行容器 data-ml-row + id 锚 + 组边界标记在 RowFrame），
   * 独立行（气泡 / 回执行）各自带行容器。`data-ml-row` 是 §2.5 DOM 行数锁的
   * 计数锚（视口外行不挂载 = O(视口) 的操作定义）。
   */
  const renderRow = (row: FlatRow, dataIdx: number): JSX.Element | null => {
    if (row.group !== null) {
      const group = row.group;
      const isGroupLast = group.index === group.total - 1;
      return (
        <AgentReplyRow
          row={row}
          senderName={botNameByUserId.get(group.sender)}
          continuedBelow={isGroupLast ? continuedBelowOf(dataIdx, row) : false}
        />
      );
    }
    const message = row.message;
    const milestoneTask =
      message.taskId !== null && isLaneMilestoneRow(message)
        ? dispatchTaskById.get(message.taskId)
        : undefined;
    // 独立回执行（AL-R29）：不在任何组里的回执行用回执行组件作为单独的行
    // 渲染——不套外框、不单独成组（今天的通用系统卡只认旧标题，其余状态
    // 的回执行会降级成一段摘要）
    if (isReceiptRow(message)) {
      return (
        <div id={`msg-${message.id}`} data-ml-row className="px-4 py-1">
          <ReceiptRow
            message={message}
            name={resolveReceiptAgentName(message, segmentByTaskId, agentNameByInstance, dispatchTaskById)}
            cycleNo={message.taskId !== null ? (chainCycleNoByTask.get(message.taskId) ?? null) : null}
          />
        </div>
      );
    }
    return (
      <div id={`msg-${message.id}`} data-ml-row>
        {/* 里程碑行链入口（P3 spec §6.2）：chip 点击「在面板查看」——focusChain
            定位面板链卡片（链不在任何锚点下 → 未分组兜底组，cycleNo=null）。
            交接行（handoff 标记，AL-R23）沿用此路径——打断外框并带链入口（§7.5） */}
        {milestoneTask !== undefined && (
          <div
            className="mb-0.5 flex items-center justify-center gap-1"
            title="在面板查看"
          >
            <TaskChip
              task={milestoneTask}
              onClick={enterPanelChain}
            />
            <ChevronRight size={11} strokeWidth={1.75} aria-hidden className="text-tertiary" />
          </div>
        )}
        <MessageBubble
          message={message}
          isSelf={message.sender === currentUserId}
          senderName={botNameByUserId.get(message.sender)}
          cycleDelivered={rowById.get(message.id)?.cycleDelivered}
        />
      </div>
    );
  };

  // v1.4 嵌套：dispatch/task_reply/子 agent 回复（含 parent_stream_session_id）
  // 不作为顶层独立消息渲染——它们已嵌套在 PM 气泡的 dispatch chip 内。
  // 2026-09-08 修复：task_complete 分段行（segmentOf 非空）同样不渲染——
  // v2.0 契约下分段行只是 body 文本快照，thinking/tool_call/dispatch events
  // 全挂父 messageId；旧 groupBySegment 用分段行替换父消息会让富信息在
  // 实时/切回/重启三路全部丢失。父消息是唯一显示主体（end 时 body 已是
  // 全部 text_delta 聚合，内容无损）。
  // G2 spec §4.2 单源：顶层渲染口径统一消费 isTopLevelMessage（与定位链路
  // 同源）；链行剔除在其上收窄（rows 构造见组件上半部）。
  //
  // 消息锚点归一（G2 spec §4.2）：全部顶层可见行由行容器提供 `msg-<id>` 锚点
  // （owner 静态气泡此前无锚点）；闪烁 keyframes 常驻挂载，供定位视觉共用。
  return (
    <>
      <MessageFlashStyle />
      <Virtuoso
        // 会话切换重挂：① initialTopMostItemIndex 只在挂载时生效——换数据不重挂
        // 则贴底退化为 followOutput（行数恰好相等时不触发，§2.2 第 1 行语义漏）；
        // ② Virtuoso 内部尺寸缓存按索引记，换会话沿用旧索引的测量值会先错高再
        // 重测；③ firstItemIndex 基准自然重置（scrollBaseRef 的会话分支同步）。
        key={activeSessionId}
        ref={virtuosoRef}
        data={flatRows}
        // 索引空间（Task 1 判定①，勿混用）：initialTopMostItemIndex / scrollToIndex
        // 收 **data 空间**；computeItemKey / itemContent / rangeChanged 的 index
        // 收**绝对空间**（dataIdx + firstItemIndex）。
        initialTopMostItemIndex={flatRows.length > 0 ? { index: flatRows.length - 1, align: 'end' } : 0}
        firstItemIndex={firstItemIndex}
        computeItemKey={(_, row) => row.message.id}
        itemContent={(index, row) => {
          // itemContent 的 index 是绝对空间（fii + dataIdx）——换回 data 空间才能
          // 索引 flatRows（continuedBelow 查下一行；行内容只用 row 本体）
          const dataIdx = index - firstItemIndex;
          return renderRow(row, dataIdx);
        }}
        followOutput={followOutput}
        startReached={onStartReached}
        atBottomThreshold={AT_BOTTOM_THRESHOLD}
        atBottomStateChange={onAtBottomChange}
        increaseViewportBy={INCREASE_VIEWPORT_BY}
        components={TIMELINE_COMPONENTS}
        // className 落在滚动容器上（dist 源码核实：根组件把剩余 props 透传给
        // Scroller）。overflow-x-hidden 对齐旧滚动容器（Task 6 前的
        // `flex-1 overflow-y-auto overflow-x-hidden py-4`）——宽内容（超宽代码
        // 块 / 长不可断行串）不撑出横向滚动条；overflow-y 由 Virtuoso 内联
        // style 给（auto），横轴交给我们。
        className="flex-1 min-w-0 overflow-x-hidden"
      />
    </>
  );
}
