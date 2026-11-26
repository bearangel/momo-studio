// renderer/src/components/im/AgentStreamBubble.tsx
//
// 流式响应临时气泡：把一次 agent 流式响应（thinking + 工具调用 + 正文 + dispatch）
// 聚合渲染成单个消息气泡。数据来自 stream.store 的 StreamState（A 子系统：基于
// message_events 聚合）。
//
// v2.0 A 子系统重写：
//   - StreamState extends AggregatedStream（按字段渲染，不再按 events 时间线）
//   - 加 message props：从 message 取 sessionId/sender（stream 不再携带这些）
//   - stream.dispatches 替代旧 stream.dispatchChildren（段直接消费 AggregatedDispatch）
//   - status 枚举改为 streaming/done/failed/aborted
//   - dispatch 段不再内联展开：子 agent 过程看运行面板链卡；条目经 taskId
//     反查链状态（§9.3 buildStreamTaskIdMap——不再有 streamSessionId→messageId 反查）
// v2.1 会话渲染优化：
//   - 正文经 MarkdownBody 统一入口（SafeAnchor/CodeBlock/表格滚动容器一致）
//   - segments 先经 groupToolSegments 分组（连续只读工具合并 context-group）
//   - MessageFrame 补时间戳；终态显示消息级复制按钮（hover 气泡显形）
// v2.1 D4 计数聚合（spec 2026-10-13 §8.2）：
//   - 状态行计数族化：流式「处理中 · 已调用工具 X 次（含子链 Y）· Z 个子任务在途」，
//     终态保留「工具 X 次（含子链 Y）」摘要（数据来自 stream-family，roll 不归零）
// P3 气泡断开衔接（spec 2026-11-24-single-turn-response §9.1 衔接段，P3-R4/R5）：
//   - rolled 旧气泡（本行 ssi 被 '#roll<N>' 行覆盖）：状态标签改「已收到你的补充，
//     回应见下方」，内部条目 frozen 定格断开时刻（旧气泡视图不随链推进改写）
//   - 承接行（本行 ssi 带 '#roll<N>' 后缀）：气泡开头给「继续等待 N 个子 agent」
//     + 这些链的条目重复视图（live）；N=0（未闭合周期全部收口）整块隐藏
// Task 11（2026-11-26-autonomous-leader-continuous-reply）重构拆分：
//   - AgentStreamSegments：内联 todo 区 + 五类段落（思考/工具/派发条目/上下文组/
//     正文）——对话流回复组内的行与本气泡（运行面板链卡经 MessageBubble）共用
//   - StreamStatusRow：底部状态行（徽章/计数/动作簇/续期卡/错误框）——labelOverride
//     供断开衔接文案覆盖；本气泡行为逐字不变
import { useMemo } from 'react';
import { Hourglass, CircleCheck, CircleX, CircleSlash, Loader2, PauseCircle } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { StreamState } from '../../stores/stream.store';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { MessageFrame } from './MessageFrame';
import { ThinkingSection } from './ThinkingSection';
import { ToolCallChip } from './ToolCallChip';
import { ContextGroupChip } from './ContextGroupChip';
import { MarkdownBody } from './MarkdownBody';
import { TodoSection } from './TodoSection';
import { SubAgentEntry } from './SubAgentEntry';
import { ChangesChip } from './ChangesChip';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { BubbleToolbar } from './BubbleToolbar';
import { BudgetRenewalCard } from './BudgetRenewalCard';
import type { StreamSegment } from '../../stores/stream.store';
import type { AggregatedDispatch, AggregatedStream } from '../../lib/stream-aggregator';
import { groupToolSegments } from '../../lib/group-tool-segments';
import { countFamilyToolCalls } from '../../lib/stream-family';
import {
  buildStreamTaskIdMap,
  collectRolledStreamIds,
  deriveEntryState,
  isChainInFlight,
  isEntryInFlight,
  isRollStreamId,
} from '../../lib/sub-agent-entry';
import { buildChainCycleNoMap, buildCycleIndex } from '../../lib/cycle-rows';
import { useAgentNameByInstance } from '../../lib/useBotNames';

interface Props {
  stream: StreamState;
  /** 关联的 ImMessage：A 子系统补充会话上下文（roomId/sender 从 message 取） */
  message: ImMessage;
  /** bot 配置名（优先于 shortName 显示） */
  senderName?: string;
}

/**
 * 旧气泡（已被用户补充消息断开）的状态标签覆盖（预览 D 组定值，逐字）：
 * 滚动把旧行终态化成 done，但回合其实还在继续（子链在跑）——原「已结束」
 * 会让用户以为工作收口（turn reconciliation spec §3.7 的反面误导）。
 */
const ROLLED_STATUS_TEXT = '已收到你的补充，回应见下方';

/**
 * 断开徽章色调（P3-R14，预览 D 组 After 的 `.chip.plain` 定值）：中性
 * surface-3 + text-secondary——done 的 success 绿配上 Hourglass 等于「绿底
 * 绿沙漏还在喊完成」，与「回合仍在继续」自相矛盾。
 *
 * 直接引 `BADGE_TONE_CLASSES.neutral` 同源常量（Task 6 顺带项）：本串此前在
 * 徽章表、SubAgentEntry tone 表、本文件各存一份，第三份拷贝即漂移面——
 * P3-R12 改 neutral 时漏改一处就会出现「同语义两色」。
 */
const ROLLED_TONE_CLS = BADGE_TONE_CLASSES.neutral;

/** 承接块空 taskIds（isRollRow=false 时保持 selector 输入引用稳定，零订阅开销） */
const NO_TASK_IDS: readonly string[] = [];

/** 承接块一行：链 id + 该链的派发段（段缺失时为兜底段） */
interface CarryEntryRow {
  taskId: string;
  segment: AggregatedDispatch;
}

/**
 * 承接块「段缺失」兜底段（派单空窗 / 历史归档：链在未闭合周期里，但旧气泡流
 * 没有对应派发段可反查）：名字取 assignee 成员名；摘要由 SubAgentEntry 走
 * TaskRow.title（taskId 在场即链态优先，段只在名字兜底时被读到）。
 */
function fallbackCarrySegment(
  taskId: string,
  task: TaskRow | undefined,
  agentNameByInstance: Map<string, string>,
): AggregatedDispatch {
  return {
    callId: `carry-${taskId}`,
    toolName: 'dispatch',
    // 无子流 ssi 可回指（本兜底形态即「反查 miss」）——SubAgentEntry 不消费该字段
    subStreamSessionId: '',
    subAgentName: agentNameByInstance.get(task?.assigneeAgentId ?? '') ?? '未知成员',
    task: '',
    // 只收在途链 → 段状态取「执行中」；任务行在场时该状态不参与渲染（链态优先）
    status: 'executing',
  };
}

/**
 * 段级在途判定（气泡侧唯一入口，评审 Minor ②）：任务行在场走链口径
 * `isChainInFlight`（相位 ≠ terminal，与承接块同源）；派单空窗 / 历史归档
 * （无任务行）才回落工具结果段状态（executing|queued）。
 *
 * 为什么不直接一律 isChainInFlight：`deriveLanePhase(undefined, undefined)`
 * 回落 'queued'（非终端）——空窗段若已 completed 会被误计入途，「等待 0/1
 * 子任务完成」将永久挂在已结束的段上。本函数与换源前口径逐字等价
 * （deriveEntryState 的 chain 分支就是 isChainInFlight），只是把相位判定收敛
 * 到 lib 单源。
 */
function isDispatchInFlight(
  task: TaskRow | undefined,
  live: LaneStatus | undefined,
  status: AggregatedDispatch['status'],
): boolean {
  if (task !== undefined) return isChainInFlight(task, live);
  return isEntryInFlight(deriveEntryState(undefined, live, status));
}

const STATUS_TEXT: Record<StreamState['status'], string> = {
  streaming: '处理中',
  // 词汇专用原则(turn reconciliation spec §3.7):「完成」全系统保留给任务状态机,
  // 流式正常结束只说「已结束」——措辞不得暗示工作已完成(T-060 割裂面之一)
  done: '已结束',
  failed: '出错',
  aborted: '已中断',
  // 软续期：预算耗尽待用户决策（续期卡承载动作）
  awaiting_renewal: '待续期',
};

/** 状态展示：tone class + lucide 图标（streaming 用旋转 Loader） */
const STATUS_TONE: Record<StreamState['status'], string> = {
  streaming: 'bg-status-warning-tint text-status-warning',
  done: 'bg-status-success-tint text-status-success',
  failed: 'bg-status-error-tint text-status-error',
  aborted: 'bg-status-warning-tint text-status-warning',
  awaiting_renewal: 'bg-status-warning-tint text-status-warning',
};

const STATUS_ICON: Record<StreamState['status'], typeof Loader2> = {
  streaming: Loader2,
  done: CircleCheck,
  failed: CircleX,
  aborted: CircleSlash,
  awaiting_renewal: PauseCircle,
};

/**
 * 单个 dispatch 段的渲染单元（P3：SubAgentEntry 不可展开行）。
 * 反查链（§9.3）：subStreamSessionId → 子 agent 消息行 taskId（条目状态走
 * task/lane store 链实时态——与运行面板链卡同源）；子消息未到达（派单空窗）
 * 时 taskId 为 undefined——条目回落工具结果段状态。
 */
function DispatchSegment({
  segment,
  taskId,
  cycleNo,
  frozen = false,
}: {
  segment: Extract<StreamSegment, { kind: 'dispatch' }>;
  taskId: string | undefined;
  cycleNo: number | null;
  /** rolled 旧气泡内的条目定格（capture-on-flip，Task 5 气泡衔接） */
  frozen?: boolean;
}) {
  return (
    <div style={{ marginBottom: 8 }}>
      <SubAgentEntry segment={segment} taskId={taskId} cycleNo={cycleNo} frozen={frozen} />
    </div>
  );
}

/**
 * 段落渲染（Task 11 自气泡提出，两处共用）：内联 todo 区 + 五类段落（思考 /
 * 工具 / 派发条目 / 上下文组 / 正文）按流内时序交错。派发段反查两表与周期语境
 * （§9.3）由本组件自行构建——签名只收 stream/message/isStreaming，取数口径与
 * 原气泡内联实现逐字一致；流式光标的 keyframes 一并随迁（组件内注入，仓库惯例）。
 */
export function AgentStreamSegments({ stream, message, isStreaming }: {
  stream: AggregatedStream;
  message: ImMessage;
  isStreaming: boolean;
}): JSX.Element {
  // 会话消息全量（子 agent 消息行带 parentStreamSessionId，被 MessageList 过滤
  // 出顶层列表，但仍留在 messagesBySession——下方反查两表全量取用）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(message.sessionId));
  // P3 条目反查两表（§9.3）：子 agent 消息行 streamSessionId → 链 taskId
  // （条目状态/点击定位键）；锚点行 taskIds → 周期号（focusChain 的 cycleNo）。
  const streamTaskIdMap = useMemo(() => buildStreamTaskIdMap(sessionMessages ?? []), [sessionMessages]);
  const cycleIndex = useMemo(() => buildCycleIndex(sessionMessages ?? []), [sessionMessages]);
  const chainCycleNoMap = useMemo(() => buildChainCycleNoMap(cycleIndex), [cycleIndex]);

  // rolled 行判定（P3-R5）：本行 ssi 出现在某条 '#roll<N>' 行的前缀里 = 本气泡
  // 已被用户补充消息断开——派发段条目定格断开时刻（frozen，capture-on-flip）。
  const rolledStreamIds = useMemo(
    () => collectRolledStreamIds(sessionMessages ?? []),
    [sessionMessages],
  );
  const isRolledRow =
    message.streamSessionId !== null && rolledStreamIds.has(message.streamSessionId);

  /**
   * 派单空窗的组级定位键（终审 I-1）：派发必然发生在当前 open 周期内（写入端
   * appendCycleTask 在派发时即写 taskIds、锚点行先于子 agent 首行到达），空窗
   * 一律回落「最大 open 周期号」；无 open 周期（后台派发 / 存量会话）为 null，
   * 条目走无目标 no-op 形态。
   */
  const openCycleNo = useMemo(() => {
    let no: number | null = null;
    for (const [cycleNo, entry] of cycleIndex) {
      if (entry.anchorBody?.status === 'open' && (no === null || cycleNo > no)) no = cycleNo;
    }
    return no;
  }, [cycleIndex]);

  // v2.1：渲染前分段分组（连续只读工具合并为 context-group / todowrite 去冗余）
  const renderSegments = useMemo(() => groupToolSegments(stream.segments), [stream.segments]);

  return (
    <>
      {stream.todos.length > 0 && <TodoSection todos={stream.todos} isStreaming={isStreaming} />}
      {renderSegments.map((seg, i) => {
        const isLastSegment = i === renderSegments.length - 1;
        switch (seg.kind) {
          case 'thinking':
            return (
              <ThinkingSection
                key={`seg-thinking-${i}`}
                content={seg.text}
                isStreaming={isStreaming && isLastSegment}
                truncated={stream.thinkingTruncated}
                messageId={message.id}
                fallbackBody={message.body}
              />
            );
          case 'tool_call':
            return (
              <ToolCallChip
                key={`seg-tool-${seg.callId}-${i}`}
                toolName={seg.toolName}
                args={seg.args}
                result={seg.result ?? undefined}
                success={seg.success ?? true}
                isExecuting={seg.result === null}
                defaultExpanded={false}
                resultTruncated={seg.resultTruncated}
                messageId={message.id}
              />
            );
          case 'dispatch': {
            // 反查一次、本段复用：taskId（条目状态/链级定位键）→ 周期号（组级定位键）
            const tid = streamTaskIdMap.get(seg.subStreamSessionId);
            return (
              <DispatchSegment
                key={`seg-dispatch-${seg.callId}-${i}`}
                segment={seg}
                taskId={tid}
                cycleNo={tid !== undefined ? (chainCycleNoMap.get(tid) ?? null) : openCycleNo}
                frozen={isRolledRow}
              />
            );
          }
          case 'context-group':
            return <ContextGroupChip key={`seg-ctx-${i}`} group={seg} />;
          case 'text':
            return (
              <div key={`seg-text-${i}`} style={{ marginBottom: 8 }}>
                <MarkdownBody deferHighlight={isStreaming && isLastSegment}>{seg.text}</MarkdownBody>
                {isStreaming && isLastSegment && (
                  <span
                    aria-label="流式光标"
                    className="bg-accent-500"
                    style={{
                      display: 'inline-block',
                      width: 2,
                      height: 14,
                      marginLeft: 2,
                      verticalAlign: 'text-bottom',
                      animation: 'momo-stream-blink 1s infinite',
                    }}
                  />
                )}
              </div>
            );
        }
      })}
      <style>{`@keyframes momo-stream-blink{0%,50%{opacity:1}51%,100%{opacity:0}}`}</style>
    </>
  );
}

/** 主进程 llm-provider 的流式错误双层分隔符（契约：electron/src/main/agent/llm-provider.ts） */
const STREAM_ERROR_DETAILS_SEP = '\n||details||\n';

function StreamErrorBox({ error }: { error: string }) {
  const sepIdx = error.indexOf(STREAM_ERROR_DETAILS_SEP);
  const main = sepIdx > 0 ? error.slice(0, sepIdx) : error;
  const details = sepIdx > 0 ? error.slice(sepIdx + STREAM_ERROR_DETAILS_SEP.length) : null;
  return (
    <div className="rounded border border-status-error/40 bg-status-error-tint px-2.5 py-1.5">
      <p className="break-words text-xs text-status-error">{main}</p>
      {details !== null && (
        <details className="mt-1">
          <summary className="cursor-pointer select-none text-[11px] text-tertiary hover:text-secondary">
            技术详情
          </summary>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-tertiary">
            {details}
          </pre>
        </details>
      )}
    </div>
  );
}

/**
 * 底部状态行（Task 11 自气泡提出，两处共用）：上边线壳 + 状态徽章（文案/图标/
 * tone 按流状态；labelOverride 覆盖为断开衔接文案——中性 tone + Hourglass）+
 * 终态计数摘要 + 动作簇（终态）+ 软续期卡 + 错误框。族计数与在途计数的取数
 * 门控（P1-1 惯例：selector 原始值字符串 key）自气泡原样随迁。
 */
export function StreamStatusRow({ stream, message, labelOverride }: {
  stream: AggregatedStream;
  message: ImMessage;
  /** 断开衔接文案覆盖（rolled 旧行「已收到你的补充，回应见下方」）：终态徽章换中性 + Hourglass */
  labelOverride?: string;
}): JSX.Element | null {
  const isStreaming = stream.status === 'streaming';

  // 会话消息全量（子 agent 消息行被 MessageList 过滤出顶层列表，但仍留在
  // messagesBySession——族计数与派发段反查全量取用）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(message.sessionId));
  // P1-1（2026-10-14 流式期 O(n²) 修复）：不再整表订阅 rawStreams（每 50ms flush
  // 换 Map 引用 → 全部已挂载气泡重渲染 + 族计数重算）。改为 selector 返回原始值
  // 字符串——族内各流工具数不变时 Object.is 命中，零重渲染；计数变化只重渲染
  // 受影响气泡。countFamilyToolCalls 的全量扫描由 key 变化门控。
  const familyMessageIds = useMemo(() => {
    if (!message.streamSessionId) return [];
    const base = message.streamSessionId.split('#')[0]!;
    const ids: string[] = [];
    for (const m of sessionMessages ?? []) {
      if (m.segmentOf !== null) continue;
      const inFamily =
        (m.parentStreamSessionId !== null && m.parentStreamSessionId.split('#')[0] === base) ||
        (m.parentStreamSessionId === null && m.streamSessionId !== null && m.streamSessionId.split('#')[0] === base);
      if (inFamily) ids.push(m.id);
    }
    return ids;
  }, [sessionMessages, message.streamSessionId]);
  const familyCountKey = useStreamStore((s) => {
    let key = '';
    for (const id of familyMessageIds) key += `${(s.streams.get(id)?.toolCalls.length ?? 0).toString()},`;
    return key;
  });

  // 派发段反查表（在途计数：streamSessionId → 链 taskId，§9.3）
  const streamTaskIdMap = useMemo(() => buildStreamTaskIdMap(sessionMessages ?? []), [sessionMessages]);

  // spec §8 族计数：own 含 roll 族（roll 不归零），sub 为直接子链求和（裁剪行
  // 如实降级 0）。streamSessionId 为空 → 无族概念，降级显示本行可见值
  // （spec §8.2 降级条款：不伪造合计）
  const familyCount = useMemo(
    () =>
      message.streamSessionId
        ? countFamilyToolCalls(sessionMessages ?? [], useStreamStore.getState().streams, message.streamSessionId)
        : { own: stream.toolCalls.length, sub: 0 },
    // familyCountKey 门控：族内工具数无变化时不重算（streams 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionMessages, message.streamSessionId, stream.toolCalls.length, familyCountKey],
  );
  const familyTotal = familyCount.own + familyCount.sub;

  // ── 在途/完成计数换源（§9.1 末条，P3-R7）──
  // 旧口径按 AggregatedDispatch.status 工具结果算：等待被打断（用户补充/裁决
  // 请求）后段已落 completed 而链还在跑 → 误判「已完成」。新口径按段逐条
  // deriveEntryState 取链实时态：在途 = chain 模式 phase ≠ terminal / fallback
  // 模式 status ∈ executing|queued（fallback 即历史会话——与旧口径行为一致）。
  // key 门控（P1-1 惯例，同 familyCountKey）：相关链的 task 状态 / lane phase
  // 无变化不重算（派发段逐条 find 是低频路径；非响应式读取 getState）
  const dispatchTaskKey = useTaskStore((s) => {
    let key = '';
    for (const d of stream.dispatches) {
      const id = streamTaskIdMap.get(d.subStreamSessionId);
      const t = id !== undefined ? s.tasks.find((row) => row.id === id) : undefined;
      key += `${id ?? '?'}:${t?.status ?? 'none'};`;
    }
    return key;
  });
  const dispatchLaneKey = useLaneStore((s) => {
    let key = '';
    for (const d of stream.dispatches) {
      const id = streamTaskIdMap.get(d.subStreamSessionId);
      key += `${id ?? '?'}:${(id !== undefined ? s.laneStatusByTask.get(id)?.phase : undefined) ?? 'none'};`;
    }
    return key;
  });
  const inFlightSubs = useMemo(() => {
    const tasks = useTaskStore.getState().tasks;
    const lanes = useLaneStore.getState().laneStatusByTask;
    let n = 0;
    for (const d of stream.dispatches) {
      const taskId = streamTaskIdMap.get(d.subStreamSessionId);
      const task = taskId !== undefined ? tasks.find((row) => row.id === taskId) : undefined;
      const live = taskId !== undefined ? lanes.get(taskId) : undefined;
      // 在途谓词单源（isDispatchInFlight → lib isChainInFlight / isEntryInFlight）
      if (isDispatchInFlight(task, live, d.status)) n += 1;
    }
    return n;
    // dispatchTaskKey/dispatchLaneKey 门控：链状态无变化不重算（tasks/lanes 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.dispatches, streamTaskIdMap, dispatchTaskKey, dispatchLaneKey]);

  // 流式态进度线索（spec §8.2，D6 计数的族化扩展）：计数含子链 + 在途数。
  // sub=0 不拼「含子链」段（单 agent 无子链不加噪声，保留 D6 旧文案形态）；
  // 零工具降级纯「处理中」
  const countText =
    familyCount.sub > 0
      ? `已调用工具 ${familyCount.own} 次（含子链 ${familyCount.sub}）`
      : `已调用工具 ${familyCount.own} 次`;
  const streamingLabel =
    familyTotal > 0
      ? `处理中 · ${countText}` + (inFlightSubs > 0 ? `· ${inFlightSubs} 个子任务在途` : '')
      : '处理中';

  // 断开衔接文案覆盖（rolled 旧行）：文案覆盖要求 stream.status 已落 done，而
  // 冻结只看 isRolledRow——两者之间存在一帧差（roll 行先到、旧行终态化事件后到）：
  // 这一帧里条目已冻结、文案还是「处理中」。方向是安全的——冻早不冻晚。
  const showRolledLabel = labelOverride !== undefined && stream.status === 'done';
  const statusText = showRolledLabel && labelOverride !== undefined ? labelOverride : STATUS_TEXT[stream.status];
  const StatusIcon = showRolledLabel ? Hourglass : STATUS_ICON[stream.status];

  return (
    <div className="mt-2 flex flex-col gap-1 border-t border-subtle pt-1.5 text-[11px]">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span
          className={cn(
            'inline-flex h-5 items-center gap-1 rounded px-2 font-medium',
            // P3-R14：断开标注的中性徽章（预览 D 组 After 的 plain）优先于流状态色
            showRolledLabel ? ROLLED_TONE_CLS : STATUS_TONE[stream.status],
          )}
        >
          <StatusIcon
            size={11}
            strokeWidth={1.75}
            aria-hidden
            className={isStreaming ? 'animate-spin' : undefined}
          />
          {isStreaming ? streamingLabel : statusText}
        </span>
        {/* spec §8.2 终态摘要：计数不随流式结束消失（roll/子链工作量留痕） */}
        {!isStreaming && familyTotal > 0 && (
          <span className="text-tertiary">
            工具 {familyCount.own} 次{familyCount.sub > 0 ? `（含子链 ${familyCount.sub}）` : ''}
          </span>
        )}
        {/* P2 停止切片：streaming 不渲染气泡工具条（停止按钮退役——停止收敛
            输入框会话级急停；终态才挂撤回/复制动作簇，预览 C 组 After） */}
        {!isStreaming && (
          <BubbleToolbar message={message} canUndo={stream.status !== 'aborted'} />
        )}
      </div>
      {/* 软续期卡：预算耗尽待决策（错误框与卡片互斥——卡片自身承载完整语义） */}
      {!isStreaming && stream.status === 'awaiting_renewal' && (
        <BudgetRenewalCard sessionId={message.sessionId} toolCallsUsed={stream.toolCalls.length} />
      )}

      {!isStreaming && stream.error && stream.status !== 'awaiting_renewal' && (
        <StreamErrorBox error={stream.error} />
      )}
    </div>
  );
}

export function AgentStreamBubble({ stream, message, senderName }: Props) {
  const isStreaming = stream.status === 'streaming';

  // 会话消息全量（子 agent 消息行带 parentStreamSessionId，被 MessageList 过滤
  // 出顶层列表，但仍留在 messagesBySession——下方 P3 反查两表全量取用）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(message.sessionId));
  // P1-1（2026-10-14 流式期 O(n²) 修复）：不再整表订阅 rawStreams（每 50ms flush
  // 换 Map 引用 → 全部已挂载气泡重渲染 + 族计数重算）。改为 selector 返回原始值
  // 字符串——族内各流工具数不变时 Object.is 命中，零重渲染；计数变化只重渲染
  // 受影响气泡。countFamilyToolCalls 的全量扫描由 key 变化门控。
  const familyMessageIds = useMemo(() => {
    if (!message.streamSessionId) return [];
    const base = message.streamSessionId.split('#')[0]!;
    const ids: string[] = [];
    for (const m of sessionMessages ?? []) {
      if (m.segmentOf !== null) continue;
      const inFamily =
        (m.parentStreamSessionId !== null && m.parentStreamSessionId.split('#')[0] === base) ||
        (m.parentStreamSessionId === null && m.streamSessionId !== null && m.streamSessionId.split('#')[0] === base);
      if (inFamily) ids.push(m.id);
    }
    return ids;
  }, [sessionMessages, message.streamSessionId]);

  // P3 条目反查两表（§9.3）：子 agent 消息行 streamSessionId → 链 taskId
  // （条目状态/点击定位键）；锚点行 taskIds → 周期号（focusChain 的 cycleNo）。
  // 子 agent 消息行带 parentStreamSessionId，被 MessageList 过滤出顶层列表，
  // 但仍留在 messagesBySession——此处全量取用。
  const streamTaskIdMap = useMemo(() => buildStreamTaskIdMap(sessionMessages ?? []), [sessionMessages]);
  // 周期索引单次构建（Task 5 评审 Minor ④）：承接块「未闭合周期」取数面。
  const cycleIndex = useMemo(() => buildCycleIndex(sessionMessages ?? []), [sessionMessages]);

  // ── 气泡断开衔接（§9.1 衔接段，P3-R4/R5）──
  // rolled 行判定（P3-R5）：本行 ssi 出现在某条 '#roll<N>' 行的前缀里 = 本气泡
  // 已被用户补充消息断开（写入端 stream-relay 换行：旧行终态化 + 新行带 roll
  // 后缀承接）；历史加载同构（roll 行也在 messages 里）。
  const rolledStreamIds = useMemo(
    () => collectRolledStreamIds(sessionMessages ?? []),
    [sessionMessages],
  );
  const isRolledRow =
    message.streamSessionId !== null && rolledStreamIds.has(message.streamSessionId);
  // 本行自身即承接行（ssi 带 '#roll<N>' 后缀）
  const isRollRow =
    message.streamSessionId !== null && isRollStreamId(message.streamSessionId);
  /** 本行同时是「最新一代承接行」——承接块只在这一代渲染（评审 I-1） */
  const isLatestCarryRow = isRollRow && !isRolledRow;
  const agentNameByInstance = useAgentNameByInstance();

  // 未闭合周期（承接块取数面 + 派单空窗定位键）：单会话至多一个 open 周期
  // （写入端保证）；异常多开取号最大者。与 chainCycleNoMap 同源复用 cycleIndex
  // 单次 useMemo（不重复扫描会话消息）。
  const openCycleEntry = useMemo(() => {
    let found: { cycleNo: number; taskIds: readonly string[] } | null = null;
    for (const [cycleNo, entry] of cycleIndex) {
      if (entry.anchorBody?.status !== 'open') continue;
      if (found === null || cycleNo > found.cycleNo) {
        found = { cycleNo, taskIds: entry.anchorBody.taskIds };
      }
    }
    return found;
  }, [cycleIndex]);
  // 中间代承接行（isRolledRow）已不再承接后续输出——live 承接块按 isLatestCarryRow
  // 收口（P3-R5「旧气泡定格」）：既不渲染承接块，也省掉该行的段反查与 N 计算。
  const openCycle = isLatestCarryRow ? openCycleEntry : null;
  const openCycleTaskIds = openCycle?.taskIds ?? NO_TASK_IDS;

  // 本行正文已渲染的链（P3-R13）：这些链不再进承接块（同气泡二次视图），
  // 也不计入 N——「继续等待 N 个子 agent」= 从这个气泡之后仍要继续等待的链。
  const bodyTaskIds = useMemo(() => {
    const ids = new Set<string>();
    if (!isRollRow) return ids;
    for (const d of stream.dispatches) {
      const taskId = streamTaskIdMap.get(d.subStreamSessionId);
      if (taskId !== undefined) ids.add(taskId);
    }
    return ids;
  }, [isRollRow, stream.dispatches, streamTaskIdMap]);

  // key 门控（同 familyCountKey / dispatchTaskKey 惯例：tasks/lanes 非响应式读取，
  // 相关链无变化不重算、不换引用）
  const carryTaskKey = useTaskStore((s) => {
    let key = '';
    for (const id of openCycleTaskIds) {
      key += `${id}:${s.tasks.find((row) => row.id === id)?.status ?? 'none'};`;
    }
    return key;
  });
  const carryLaneKey = useLaneStore((s) => {
    let key = '';
    for (const id of openCycleTaskIds) {
      key += `${id}:${s.laneStatusByTask.get(id)?.phase ?? 'none'};`;
    }
    return key;
  });

  /**
   * 承接块条目（live 重复视图）：只收未闭合周期内的在途链，且排除本行正文
   * 已渲染的链（P3-R13）——收口即离场，N=0 整块隐藏。名字/摘要来源 =
   * taskId → 段反查（旧气泡流里的派发段；族内各行 streams 非响应式读取——
   * 本气泡流式期持续重渲染，段内容稳定）；段缺失回落 TaskRow.title + assignee 名。
   */
  const carryRows = useMemo(() => {
    if (openCycle === null) return [];
    const tasks = useTaskStore.getState().tasks;
    const lanes = useLaneStore.getState().laneStatusByTask;
    const streams = useStreamStore.getState().streams;
    const segmentByTaskId = new Map<string, AggregatedDispatch>();
    for (const messageId of familyMessageIds) {
      for (const d of streams.get(messageId)?.dispatches ?? []) {
        const taskId = streamTaskIdMap.get(d.subStreamSessionId);
        if (taskId !== undefined && !segmentByTaskId.has(taskId)) segmentByTaskId.set(taskId, d);
      }
    }
    const rows: CarryEntryRow[] = [];
    for (const taskId of openCycle.taskIds) {
      if (bodyTaskIds.has(taskId)) continue;
      const task = tasks.find((row) => row.id === taskId);
      const live = lanes.get(taskId);
      const segment = segmentByTaskId.get(taskId) ?? fallbackCarrySegment(taskId, task, agentNameByInstance);
      if (!isDispatchInFlight(task, live, segment.status)) continue;
      rows.push({ taskId, segment });
    }
    return rows;
    // carryTaskKey/carryLaneKey 门控（同 inFlightSubs：链状态无变化不重算）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    openCycle,
    bodyTaskIds,
    familyMessageIds,
    streamTaskIdMap,
    agentNameByInstance,
    carryTaskKey,
    carryLaneKey,
  ]);

  // rolled 旧气泡：状态标签覆盖为断开衔接文案（回合仍在继续，不是「已结束」）。
  // 文案覆盖要求 stream.status 已落 done，而冻结只看 isRolledRow——两者之间
  // 存在一帧差（roll 行先到、旧行终态化事件后到）：这一帧里条目已冻结、文案
  // 还是「处理中」。方向是安全的——冻早不冻晚（早冻结最多损失一帧推进，
  // 晚冻结会让旧气泡跟着链跑，正是 §9.1 要禁的）。
  const showRolledLabel = isRolledRow && stream.status === 'done';

  // ── 在途/完成计数换源（§9.1 末条，P3-R7）──
  // 旧口径按 AggregatedDispatch.status 工具结果算：等待被打断（用户补充/裁决
  // 请求）后段已落 completed 而链还在跑 → 误判「已完成」。新口径按段逐条
  // deriveEntryState 取链实时态：在途 = chain 模式 phase ≠ terminal / fallback
  // 模式 status ∈ executing|queued（fallback 即历史会话——与旧口径行为一致）。
  // key 门控（P1-1 惯例，同 familyCountKey）：相关链的 task 状态 / lane phase
  // 无变化不重算（派发段逐条 find 是低频路径；非响应式读取 getState）
  const dispatchTaskKey = useTaskStore((s) => {
    let key = '';
    for (const d of stream.dispatches) {
      const id = streamTaskIdMap.get(d.subStreamSessionId);
      const t = id !== undefined ? s.tasks.find((row) => row.id === id) : undefined;
      key += `${id ?? '?'}:${t?.status ?? 'none'};`;
    }
    return key;
  });
  const dispatchLaneKey = useLaneStore((s) => {
    let key = '';
    for (const d of stream.dispatches) {
      const id = streamTaskIdMap.get(d.subStreamSessionId);
      key += `${id ?? '?'}:${(id !== undefined ? s.laneStatusByTask.get(id)?.phase : undefined) ?? 'none'};`;
    }
    return key;
  });
  const dispatchTotal = stream.dispatches.length;
  const inFlightSubs = useMemo(() => {
    const tasks = useTaskStore.getState().tasks;
    const lanes = useLaneStore.getState().laneStatusByTask;
    let n = 0;
    for (const d of stream.dispatches) {
      const taskId = streamTaskIdMap.get(d.subStreamSessionId);
      const task = taskId !== undefined ? tasks.find((row) => row.id === taskId) : undefined;
      const live = taskId !== undefined ? lanes.get(taskId) : undefined;
      // 在途谓词单源（isDispatchInFlight → lib isChainInFlight / isEntryInFlight）
      if (isDispatchInFlight(task, live, d.status)) n += 1;
    }
    return n;
    // dispatchTaskKey/dispatchLaneKey 门控：链状态无变化不重算（tasks/lanes 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream.dispatches, streamTaskIdMap, dispatchTaskKey, dispatchLaneKey]);
  const dispatchCompleted = dispatchTotal - inFlightSubs;
  const showProgress = inFlightSubs > 0;

  return (
    <MessageFrame
      sender={message.sender}
      isSelf={false}
      senderName={senderName}
      bubbleClassName="group bg-surface-2 text-primary border border-subtle"
      maxWidthPct={90}
      fillWidth
      timestamp={message.createdAt}
    >
      {/* 气泡断开衔接（§9.1，P3-R4/R5）：本行是**最新一代**承接行时，气泡最开头
          先给「继续等待 N 个子 agent」一行 + 这些链的条目重复视图（live）——
          用户不必往上翻旧气泡就知道子 agent 还在跑；全部收口（N=0）整块隐藏。
          中间代承接行（再被滚开的 a#roll1）不再挂本块：它已转入「旧气泡」身份
          （断开标注 + 定格条目），否则同一行会同时是 live 承接块与定格视图。 */}
      {isLatestCarryRow && carryRows.length > 0 && (
        <div className="mb-2" data-testid="roll-carry-block">
          <div
            className="flex items-center gap-[6px] pb-2 pt-[2px] text-[11.5px] text-secondary"
            data-testid="roll-carry-line"
          >
            <Hourglass
              size={12}
              strokeWidth={1.75}
              aria-hidden
              className="shrink-0 text-status-warning"
            />
            <span>
              继续等待 <span className="font-semibold">{carryRows.length}</span> 个子 agent
            </span>
          </div>
          {carryRows.map((row, i) => (
            <div key={row.taskId} style={{ marginBottom: i === carryRows.length - 1 ? 0 : 4 }}>
              <SubAgentEntry
                segment={row.segment}
                taskId={row.taskId}
                cycleNo={openCycle !== null ? openCycle.cycleNo : null}
              />
            </div>
          ))}
        </div>
      )}
      {/* Task 11：内联 todo 区 + 五类段落（思考/工具/派发条目/上下文组/正文）
          提出为 AgentStreamSegments（两处共用）——DOM 结构与拆分前逐字一致 */}
      <AgentStreamSegments stream={stream} message={message} isStreaming={isStreaming} />

      {/* P3-R15（终审 M-1）：rolled 旧气泡不渲染进度行——旧气泡条目已定格，
          仍在跳的「等待 N/M 子任务完成」与静态条目自相矛盾；在途信息由新气泡
          承接块（「继续等待 N 个子 agent」）承接。非 rolled 行照常。 */}
      {showProgress && !isRolledRow && (
        <div className="my-1 flex items-center gap-1 text-[11px] text-tertiary">
          <Hourglass size={11} strokeWidth={1.75} aria-hidden /> 等待 {dispatchCompleted}/{dispatchTotal} 子任务完成
        </div>
      )}

      {/* v2.5 变更 chip：纯查看（diff 浏览），终态（非 streaming 且非 aborted）才挂载懒查；
          无变更时组件自渲染 null。不进工具条——工具条是动作区，chip 是查看元素 */}
      {!isStreaming && stream.status !== 'aborted' && <ChangesChip message={message} />}

      {/* Task 11：底部状态行（徽章/计数/动作簇/续期卡/错误框）提出为 StreamStatusRow
          （两处共用）；rolled 旧气泡的断开衔接文案经 labelOverride 覆盖 */}
      <StreamStatusRow
        stream={stream}
        message={message}
        labelOverride={showRolledLabel ? ROLLED_STATUS_TEXT : undefined}
      />
    </MessageFrame>
  );
}
