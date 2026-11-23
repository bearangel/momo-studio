// renderer/src/components/im/MessageList.tsx
//
// 消息流：读取当前激活 room 的消息列表，自动滚动到底部。
// 空态分三种：未选 room / 加载中 / 无消息——v2.1 P2 Task 13 接 EmptyState 原子件
// （MessageSquare 图标，token 化语义色）。
//
// v2.0 A 子系统：不再在列表底部追加 activeRoomStreams（旧 v1.4 逻辑）。
// 每条 message 是否流式由 MessageBubble 内部按 message.id 查 stream.store 判断——
// streaming 时 MessageBubble 渲染 AgentStreamBubble，否则渲染静态消息。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, MessageSquare } from 'lucide-react';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useBotNameMap, useAgentNameByInstance } from '../../lib/useBotNames';
import { MessageBubble } from './MessageBubble';
import { LaneBlock } from './LaneBlock';
import { TaskChip } from './TaskChip';
import { CycleAnchorRow } from './CycleAnchorRow';
import { CycleSummaryCard } from './CycleSummaryCard';
import { EmptyState } from '../ui/EmptyState';
import { MessageFlashStyle } from '../common/MessageFlash';
import { isTopLevelMessage, isLaneMilestoneRow } from '../../lib/locate-message';
import {
  buildCycleIndex,
  isCycleAnchorRow,
  isCycleSummaryRow,
  parseCycleAnchorBody,
  parseCycleSummaryBody,
  type CycleAnchorBody,
  type CycleSummaryBody,
} from '../../lib/cycle-rows';
import { isTurnAnchor } from '../../lib/sender';
import { PendingDispatchBubble } from './PendingDispatchBubble';
import type { ImMessage, TaskRow } from '../../ipc/types';

/** 顶层时间线行：普通消息 / 泳道块（链首条消息时序位置）/ 周期行（锚点±汇总） */
type TimelineRow =
  | {
      kind: 'message';
      message: ImMessage;
      /** open 周期内发出的用户消息——气泡带「已送达队长 · 周期进行中」标记（C3 T3） */
      cycleDelivered?: boolean;
    }
  | { kind: 'lane'; taskId: string; task: TaskRow; messages: ImMessage[] }
  | {
      kind: 'cycle';
      anchor: ImMessage | null;
      anchorBody: CycleAnchorBody | null;
      summary: ImMessage | null;
      summaryBody: CycleSummaryBody | null;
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
  // UX rev2 ③：泳道头 agent 名解析表（instanceId → agentName）
  const agentNameByInstance = useAgentNameByInstance();
  const scrollRef = useRef<HTMLDivElement>(null);
  const isFirstRender = useRef(true);
  const prevRoomIdRef = useRef<string | null>(activeSessionId);
  const isNearBottomRef = useRef(true);
  const pendingScrollRestore = useRef<number | null>(null);
  // 上一次渲染时列表末条消息 id——用于识别「自己发送的消息刚追加」
  const prevLastMsgIdRef = useRef<string | null>(null);

  // ── P3 任务泳道分组（spec 2026-11-22-dispatch-scheduling-linearization §6.2）──
  // 链集合 = 消息行 taskId 命中 task store origin='dispatch' 簿记行（簿记行
  // id 即链 id——两 ID 空间经此对账；origin='user' 的 kickoff T-xxx 不归泳道）。
  const dispatchTasks = useTaskStore((s) => s.tasks);
  const dispatchTaskById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const t of dispatchTasks) {
      if (t.origin === 'dispatch') map.set(t.id, t);
    }
    return map;
  }, [dispatchTasks]);
  const laneStatusByTask = useLaneStore((s) => s.laneStatusByTask);
  const [expandedLanes, setExpandedLanes] = useState<ReadonlySet<string>>(() => new Set());

  // ── 周期语境派生（组件级单源：rows 构造 / 里程碑 chip 双语境共用）──
  // 周期会话 = 存在合法锚点行（泳道降级隐藏的判定键，C3 T2 裁定）
  const cycleIndex = useMemo(() => buildCycleIndex(messages ?? []), [messages]);
  const cycleSession = useMemo(() => [...cycleIndex.values()].some((e) => e.anchor !== null), [cycleIndex]);
  /** 链 → 所属周期分组号（里程碑 chip「在面板查看」的定位查找表） */
  const chainCycleNoByTask = useMemo(() => {
    const map = new Map<string, number>();
    for (const [cycleNo, entry] of cycleIndex) {
      if (entry.anchorBody === null) continue;
      for (const id of entry.anchorBody.taskIds) map.set(id, cycleNo);
    }
    return map;
  }, [cycleIndex]);
  const focusChain = useRunPanelStore((s) => s.focusChain);

  const toggleLane = (taskId: string) => {
    setExpandedLanes((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  /** 里程碑链入口 chip：展开对应泳道并滚动到位（双 rAF 等 React 提交 DOM） */
  const enterLane = (taskId: string) => {
    setExpandedLanes((prev) => (prev.has(taskId) ? prev : new Set(prev).add(taskId)));
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        document
          .getElementById(`lane-${taskId}`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }),
    );
  };

  /**
   * 里程碑链入口 chip（周期会话语境，C4）：对话流无内联泳道（降级隐藏），
   * 「展开泳道」是死交互——改「在面板查看」语义：focusChain 定位面板对应
   * 链卡片（链不在任何锚点下 → 未分组兜底组，cycleNo=null）。
   */
  const enterPanelChain = (taskId: string) => {
    focusChain(taskId, chainCycleNoByTask.get(taskId) ?? null);
  };

  /**
   * 顶层时间线行构造（单次线性扫描）。泳道归属口径 = isTopLevelMessage 单源
   * （终审 C2 消除双口径）：链命中且按顶层口径非顶层的行才归泳道——
   *   - 归泳道：过程行（【dispatch 回执自动送达】前缀）、子 agent 流行
   *     （parentStreamSessionId）、dispatch/task_reply/分段行；每条链在首条
   *     泳道行的时序位置渲染一个 LaneBlock
   *   - 保持顶层：里程碑行（isLaneMilestoneRow，渲染时带链入口 chip）与
   *     其余系统行——配额续跑 / 裁决超时提醒 / 用户兜底行（spec §5.5 明文
   *     顶层，黑名单降级会埋掉用户可见性）
   *   - 周期行（C3，spec §8.2/§8.4）：锚点行与同号汇总行按 cycleNo 配对——
   *     闭合周期合并呈现为一张卡（锚点头 + 汇总体，渲染层合并、数据两行
   *     保留），汇总行不再独立占位；孤儿汇总行（锚点缺失）独立渲染；
   *     坏载荷行不入周期分组，按普通 system 行平铺降级（不吞可见性）
   *   - 其余行按 isTopLevelMessage 单源口径平铺（无 taskId 旧行/系统行
   *     兼容不回填）
   */
  const rows = useMemo<TimelineRow[]>(() => {
    // C3 T2 泳道降级裁定：周期会话（存在合法锚点行）对话流不再内联泳道——
    // 过程全进 RunPanel；非周期旧会话泳道照旧（spec §10 零迁移裁定）。
    // 里程碑行不受影响（laneTaskIdOf 对其返回 null，保持顶层）。
    const emittedCycles = new Set<number>();
    const isDispatchChain = (id: string) => dispatchTaskById.has(id);
    /** 链命中且非顶层（按单源口径）→ 归泳道 body；返回链 id，否则 null */
    const laneTaskIdOf = (m: ImMessage): string | null =>
      m.taskId !== null && isDispatchChain(m.taskId) && !isTopLevelMessage(m, isDispatchChain)
        ? m.taskId
        : null;
    const chainRows = new Map<string, ImMessage[]>();
    for (const m of messages ?? []) {
      const laneId = laneTaskIdOf(m);
      if (laneId === null) continue;
      const list = chainRows.get(laneId);
      if (list !== undefined) list.push(m);
      else chainRows.set(laneId, [m]);
    }
    const emitted = new Set<string>();
    const out: TimelineRow[] = [];
    // open 周期游标（C3 T3）：锚点行翻转——闭合是原行改写，扫描至最新锚点后
    // open=true 表示后续用户消息都在进行中周期内（标记「已送达队长」）
    let inOpenCycle = false;
    for (const m of messages ?? []) {
      if (isCycleAnchorRow(m)) {
        const body = parseCycleAnchorBody(m.body);
        if (body !== null) {
          emittedCycles.add(body.cycleNo);
          inOpenCycle = body.status === 'open';
          const entry = cycleIndex.get(body.cycleNo);
          out.push({
            kind: 'cycle',
            anchor: m,
            anchorBody: body,
            summary: entry?.summary ?? null,
            summaryBody: entry?.summaryBody ?? null,
          });
          continue;
        }
      } else if (isCycleSummaryRow(m)) {
        const body = parseCycleSummaryBody(m.body);
        if (body !== null) {
          // 锚点已在首遇时合并消费（emittedCycles 命中）→ 跳过；
          // 孤儿汇总行（锚点不在已加载窗口/缺失）独立渲染
          if (!emittedCycles.has(body.cycleNo)) {
            emittedCycles.add(body.cycleNo);
            out.push({ kind: 'cycle', anchor: null, anchorBody: null, summary: m, summaryBody: body });
          }
          continue;
        }
      }
      const laneId = laneTaskIdOf(m);
      if (laneId !== null) {
        if (cycleSession) continue;
        if (!emitted.has(laneId)) {
          emitted.add(laneId);
          out.push({
            kind: 'lane',
            taskId: laneId,
            task: dispatchTaskById.get(laneId)!,
            messages: chainRows.get(laneId) ?? [],
          });
        }
        continue;
      }
      if (isTopLevelMessage(m, isDispatchChain))
        out.push({
          kind: 'message',
          message: m,
          ...(m.sender === 'owner' && inOpenCycle ? { cycleDelivered: true } : {}),
        });
    }
    return out;
  }, [messages, dispatchTaskById, cycleIndex, cycleSession]);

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

  if (loading) {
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
  // 同源）；P3 泳道在其上叠加链分组（rows 构造见组件上半部）。
  return (
    <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto overflow-x-hidden py-4">
      {activeSessionId && loadingOlder && (
        <div className="text-center text-xs text-tertiary py-2">加载历史中…</div>
      )}
      {activeSessionId && !hasMore && !loadingOlder && (messages?.length ?? 0) > 0 && (
        <div className="text-center text-xs text-tertiary py-2">— 已到顶部 —</div>
      )}
      {/* 消息锚点归一（G2 spec §4.2）：全部顶层可见行由包装 div 提供 `msg-<id>` 锚点
          （owner 静态气泡此前无锚点）；闪烁 keyframes 常驻挂载，供定位视觉共用 */}
      <MessageFlashStyle />
      {rows.map((row) => {
        if (row.kind === 'lane') {
          return (
            <LaneBlock
              key={`lane-${row.taskId}`}
              taskId={row.taskId}
              task={row.task}
              messages={row.messages}
              status={laneStatusByTask.get(row.taskId)}
              expanded={expandedLanes.has(row.taskId)}
              onToggle={() => toggleLane(row.taskId)}
              botNameByUserId={botNameByUserId}
              agentName={agentNameByInstance.get(row.task.assigneeAgentId ?? '') ?? null}
            />
          );
        }
        if (row.kind === 'cycle') {
          const cycleId = (row.anchor ?? row.summary)!.id;
          return (
            <div key={`cycle-${cycleId}`} id={`msg-${cycleId}`}>
              {row.summaryBody !== null ? (
                <CycleSummaryCard
                  summary={row.summaryBody}
                  anchorBody={row.anchorBody}
                  tasksById={dispatchTaskById}
                  laneStatusByTask={laneStatusByTask}
                />
              ) : (
                <CycleAnchorRow
                  message={row.anchor!}
                  anchorBody={row.anchorBody!}
                  tasksById={dispatchTaskById}
                  laneStatusByTask={laneStatusByTask}
                />
              )}
            </div>
          );
        }
        const message = row.message;
        const milestoneTask =
          message.taskId !== null && isLaneMilestoneRow(message)
            ? dispatchTaskById.get(message.taskId)
            : undefined;
        return (
          <div key={message.id} id={`msg-${message.id}`}>
            {/* 里程碑行链入口（P3 spec §6.2）：chip 点击展开对应泳道并滚动到位。
                周期会话（C4）改「在面板查看」——对话流无内联泳道，focusChain
                定位面板链卡片；非周期会话保持展开泳道原行为 */}
            {milestoneTask !== undefined && (
              <div
                className="mb-0.5 flex items-center justify-center gap-1"
                title={cycleSession ? '在面板查看' : '展开任务泳道'}
              >
                <TaskChip
                  task={milestoneTask}
                  onClick={cycleSession ? enterPanelChain : enterLane}
                />
                <ChevronRight size={11} strokeWidth={1.75} aria-hidden className="text-tertiary" />
              </div>
            )}
            <MessageBubble
              message={message}
              isSelf={message.sender === currentUserId}
              senderName={botNameByUserId.get(message.sender)}
              cycleDelivered={row.cycleDelivered}
            />
          </div>
        );
      })}
      {/* 启动期排队占位（spec 2026-11-13）：位于消息流末尾，就绪后由真实流式回复接管 */}
      {activeSessionId && pendingDispatch && <PendingDispatchBubble state={pendingDispatch} />}
    </div>
  );
}
