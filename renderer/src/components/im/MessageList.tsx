// renderer/src/components/im/MessageList.tsx
//
// 消息流：读取当前激活 room 的消息列表，自动滚动到底部。
// 空态分三种：未选 room / 加载中 / 无消息——v2.1 P2 Task 13 接 EmptyState 原子件
// （MessageSquare 图标，token 化语义色）。
//
// v2.0 A 子系统：不再在列表底部追加 activeRoomStreams（旧 v1.4 逻辑）。
// 每条 message 是否流式由 MessageBubble 内部按 message.id 查 stream.store 判断——
// streaming 时 MessageBubble 渲染 AgentStreamBubble，否则渲染静态消息。
// Task 11（2026-11-26-autonomous-leader-continuous-reply §7.1）：顶层行经
// groupTimelineRows 分成「回复组」与「独立行」——组内行由 AgentReplyGroup 直接
// 渲染（外框 + 段落 + 组级状态行，不经 MessageBubble）；独立行保持原形态。
// Task 5（2026-12-13 时间线虚拟化 §2.1 行级展平）：分组结果再经 flattenTimeline
// 展平成行级 flat rows——组行由 AgentReplyRow 逐行渲染（组外框拆为行级装饰，
// 组级状态行随末行），独立行形态不变。滚动逻辑（贴底 / 翻页 / 定位锚点）本步
// 零改动——仍是普通滚动容器（Task 6 才接 Virtuoso）。
import { useEffect, useMemo, useRef } from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBotNameMap, useAgentNameByInstance } from '../../lib/useBotNames';
import { MessageBubble } from './MessageBubble';
import { TaskChip } from './TaskChip';
import { EmptyState } from '../ui/EmptyState';
import { MessageFlashStyle } from '../common/MessageFlash';
import { isTopLevelMessage, isLaneMilestoneRow } from '../../lib/locate-message';
import {
  isCycleAnchorRow,
  isCycleSummaryRow,
  parseCycleAnchorBody,
  parseCycleSummaryBody,
} from '../../lib/cycle-rows';
import { groupTimelineRows, type TimelineItem } from '../../lib/reply-group';
import { flattenTimeline, type FlatRow } from '../../lib/timeline-items';
import { isReceiptRow } from '../../lib/receipt-meta';
import { resolveReceiptAgentName } from './AgentReplyGroup';
import { AgentReplyRow } from './AgentReplyRow';
import { sessionDerivations, dispatchSegmentByTaskIdCached } from '../../lib/session-derivations';
import { ReceiptRow } from './ReceiptRow';
import { isTurnAnchor } from '../../lib/sender';
import { PendingDispatchBubble } from './PendingDispatchBubble';
import type { ImMessage, TaskRow } from '../../ipc/types';

/** 顶层时间线行：普通消息（open 周期内 owner 行带「已送达队长 · 周期进行中」标记）；
 *  链过程行不进对话流，呈现全在运行面板。 */
type TimelineRow = {
  message: ImMessage;
  /** open 周期内发出的用户消息——气泡带「已送达队长 · 周期进行中」标记（C3 T3） */
  cycleDelivered?: boolean;
};

export function MessageList() {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const messages = useSessionStore((s) =>
    activeSessionId ? s.messagesBySession.get(activeSessionId) : undefined,
  );
  const loading = useSessionStore((s) => s.loading);
  const loadingOlder = useSessionStore((s) =>
    activeSessionId ? s.loadingOlderBySession.get(activeSessionId) ?? false : false,
  );
  const hasMore = useSessionStore((s) =>
    activeSessionId ? s.hasMoreBySession.get(activeSessionId) ?? true : true,
  );
  // 启动期排队占位（spec 2026-11-13）：RouterService 未就绪时用户消息入队，
  // 主进程推 pendingDispatch → 底部渲染「正在启动智能体」气泡，就绪后移除。
  const pendingDispatch = useSessionStore((s) =>
    activeSessionId ? s.pendingDispatchBySession.get(activeSessionId) : undefined,
  );
  const loadOlder = useSessionStore((s) => s.loadOlder);
  // v2.0 P1 Task 11：无登录概念——单用户本地应用，本地用户消息 sender 固定 'owner'
  // （session-service.sendUserMessage 写入侧约定），气泡左右对齐据此判定
  const currentUserId = 'owner';
  const botNameByUserId = useBotNameMap();
  const scrollRef = useRef<HTMLDivElement>(null);
  const isFirstRender = useRef(true);
  const prevRoomIdRef = useRef<string | null>(activeSessionId);
  const isNearBottomRef = useRef(true);
  const pendingScrollRestore = useRef<number | null>(null);
  // 上一次渲染时列表末条消息 id——用于识别「自己发送的消息刚追加」
  const prevLastMsgIdRef = useRef<string | null>(null);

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

  // ── Task 11 回复组 → Task 5 行级展平（spec 2026-12-13-timeline-virtualization
  //    §2.1「行级展平虚拟化」）──
  // 顶层行 → 条目（回复组与独立行，纯函数单源）→ 行级 flat rows：组条目展平
  // 为逐行（组区间带 index/total/messages 引用），组外框视觉由 AgentReplyRow 按
  // 行位装饰（首行框头/中间行左右框/末行框底 + 组级状态行）——虚拟化粒度 =
  // 单条消息行（本任务仍是普通滚动容器，Task 6 才接 Virtuoso）。
  const items = useMemo<TimelineItem[]>(
    () => groupTimelineRows(rows.map((row) => row.message)),
    [rows],
  );
  const flatRows = useMemo<FlatRow[]>(() => flattenTimeline(items), [items]);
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

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (el.scrollTop === 0 && activeSessionId && !loadingOlder && hasMore) {
      pendingScrollRestore.current = el.scrollHeight;
      void loadOlder(activeSessionId);
    }
  };

  useEffect(() => {
    if (pendingScrollRestore.current === null) return;
    const el = scrollRef.current;
    if (!el) return;
    const prevHeight = pendingScrollRestore.current;
    pendingScrollRestore.current = null;
    const delta = el.scrollHeight - prevHeight;
    if (delta > 0) {
      el.scrollTop = delta;
    }
  }, [messages, loadingOlder]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const isRoomChange = prevRoomIdRef.current !== activeSessionId;
    prevRoomIdRef.current = activeSessionId;
    if (pendingScrollRestore.current !== null) {
      isFirstRender.current = false;
      return;
    }

    // 2026-09-06 UI 修复：自己发送的消息追加时无条件贴底。原实现仅
    // isNearBottom 时贴底——用户在上方浏览历史时发送，新消息落在视野外，
    // 需手动滚动。agent 消息追加仍维持原策略（不打断浏览历史）。
    // spec §5.3：贴底锚点口径放宽为 isTurnAnchor——owner 或 system 行
    // （回执唤醒回合）出现即贴底，统一消费 A1 的锚点判定。
    // （2026-11-22 P3：【进度分段】行已退役——原贴底豁免随之删除；存量
    // 分段行仅在历史加载出现，无实时追加面）
    const lastMsg = messages?.[messages.length - 1];
    const isNewOwnMessage =
      lastMsg !== undefined &&
      isTurnAnchor(lastMsg.sender) &&
      lastMsg.id !== prevLastMsgIdRef.current;
    prevLastMsgIdRef.current = lastMsg?.id ?? null;

    if (isFirstRender.current || isRoomChange || isNewOwnMessage || isNearBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      isNearBottomRef.current = true;
    }
    isFirstRender.current = false;
  }, [messages, activeSessionId]);

  // v2.2 bug 修复：agent 生成过程中内容增长发生在 stream.store（applyEventBatch
  // 聚合后由各 AgentStreamBubble 自行渲染），messages 引用不变——上方 effect 只依赖
  // [messages, activeSessionId]，流式期间永不触发，滚动条停在上一次的位置。
  // 经 useStreamStore.subscribe 订阅聚合更新（不触发本组件重渲染，长会话不为流式
  // 付整列表 re-render 成本）；rAF 等 React 把新内容提交进 DOM 后再贴底。
  useEffect(() => {
    const unsubscribe = useStreamStore.subscribe(() => {
      const el = scrollRef.current;
      if (!el || !isNearBottomRef.current || pendingScrollRestore.current !== null) return;
      requestAnimationFrame(() => {
        const current = scrollRef.current;
        if (!current || !isNearBottomRef.current || pendingScrollRestore.current !== null) {
          return;
        }
        current.scrollTo({ top: current.scrollHeight, behavior: 'auto' });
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

  // v1.4 嵌套：dispatch/task_reply/子 agent 回复（含 parent_stream_session_id）
  // 不作为顶层独立消息渲染——它们已嵌套在 PM 气泡的 dispatch chip 内。
  // 2026-09-08 修复：task_complete 分段行（segmentOf 非空）同样不渲染——
  // v2.0 契约下分段行只是 body 文本快照，thinking/tool_call/dispatch events
  // 全挂父 messageId；旧 groupBySegment 用分段行替换父消息会让富信息在
  // 实时/切回/重启三路全部丢失。父消息是唯一显示主体（end 时 body 已是
  // 全部 text_delta 聚合，内容无损）。
  // G2 spec §4.2 单源：顶层渲染口径统一消费 isTopLevelMessage（与定位链路
  // 同源）；链行剔除在其上收窄（rows 构造见组件上半部）。
  return (
    <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto overflow-x-hidden py-4">
      {activeSessionId && loadingOlder && (
        <div className="text-center text-xs text-tertiary py-2">加载历史中…</div>
      )}
      {activeSessionId && !hasMore && !loadingOlder && (messages?.length ?? 0) > 0 && (
        <div className="text-center text-xs text-tertiary py-2">— 已到顶部 —</div>
      )}
      {/* 消息锚点归一（G2 spec §4.2）：全部顶层可见行由包装 div 提供 `msg-<id>` 锚点
          （owner 静态气泡此前无锚点）；闪烁 keyframes 常驻挂载，供定位视觉共用。
          Task 5（时间线虚拟化 §2.1）：顶层行经 flattenTimeline 展平成行级 flat
          rows——组行的锚点与 `data-ml-row` 由 AgentReplyRow 的行容器提供（组外框
          拆为行级装饰），独立行容器同样带 `data-ml-row`（§2.5 DOM 行数锁的计数锚） */}
      <MessageFlashStyle />
      {flatRows.map((row, index) => {
        if (row.group !== null) {
          const group = row.group;
          const isGroupLast = group.index === group.total - 1;
          return (
            <AgentReplyRow
              key={row.message.id}
              row={row}
              senderName={botNameByUserId.get(group.sender)}
              continuedBelow={isGroupLast ? continuedBelowOf(index, row) : false}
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
            <div key={message.id} id={`msg-${message.id}`} data-ml-row className="px-4 py-1">
              <ReceiptRow
                message={message}
                name={resolveReceiptAgentName(message, segmentByTaskId, agentNameByInstance, dispatchTaskById)}
                cycleNo={message.taskId !== null ? (chainCycleNoByTask.get(message.taskId) ?? null) : null}
              />
            </div>
          );
        }
        return (
          <div key={message.id} id={`msg-${message.id}`} data-ml-row>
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
      })}
      {/* 启动期排队占位（spec 2026-11-13）：位于消息流末尾，就绪后由真实流式回复接管 */}
      {activeSessionId && pendingDispatch && <PendingDispatchBubble state={pendingDispatch} />}
    </div>
  );
}
