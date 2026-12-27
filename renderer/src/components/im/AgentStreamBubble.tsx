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
//   - 状态行计数族化：流式「处理中 · 已调用工具 X 次（含子链 Y） · Z 个子任务在途」，
//     终态保留「工具 X 次（含子链 Y）」摘要（数据来自 stream-family，roll 不归零）
// P3 气泡断开衔接（spec 2026-11-24-single-turn-response §9.1 衔接段，P3-R4/R5）：
//   - rolled 旧气泡（本行 ssi 被 '#roll<N>' 行覆盖）：状态标签改「已收到你的补充，
//     回应见下方」，内部条目 frozen 定格断开时刻（旧气泡视图不随链推进改写）
//   - 承接行（本行 ssi 带 '#roll<N>' 后缀）：气泡开头给「继续等待 N 个子 agent」
//     + 这些链的条目重复视图（live）；N=0（未闭合周期全部收口）整块隐藏
//   【Task 11 退役】上两条随 spec 2026-11-26-autonomous-leader-continuous-reply
//   §7.6 移除（承接块 / frozen 定格 / 进度行）——等待态由回复组组级状态行表达；
//   本文件保留「提出后的两个展示组件 + 精简气泡」（运行面板链卡经 MessageBubble
//   复用，链行无 roll 语境）。
// Task 11（2026-11-26-autonomous-leader-continuous-reply）重构拆分：
//   - AgentStreamSegments：内联 todo 区 + 五类段落（思考/工具/派发条目/上下文组/
//     正文）——对话流回复组内的行与本气泡（运行面板链卡经 MessageBubble）共用
//   - StreamStatusRow：底部状态行（徽章/计数/动作簇/续期卡/错误框）——labelOverride
//     供断开衔接文案覆盖；本气泡行为逐字不变
// 时间线虚拟化 A2（spec 2026-12-13 §2.4）：AgentStreamSegments 挂巨型回复折叠——
//   终态渲染段超 150 只挂尾部 100 段 + SegmentFoldBar；流中恒不折、展开单向跨
//   重挂保持、纯渲染层（store 零触碰）；段 key 改 baseIndex + i 全量稳定索引
// 时间线虚拟化 B + A3（spec 2026-12-13 §2.4，Task 9）：展开揭出的头部段落经
//   LazySegment 占位 → 共享 IO 命中视口才水合（折叠态尾部 100 段与流中/未折叠
//   消息不包裹——尾部段折→展按 key 复用保 DOM 身份）；text 段换 LazyMarkdownBody
//   （纯文本降级 → 视口升级不降级；流式活跃段仍 MarkdownBody deferHighlight）
import { useMemo, useState } from 'react';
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
import { SegmentFoldBar } from './SegmentFoldBar';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { BubbleToolbar } from './BubbleToolbar';
import { BudgetRenewalCard } from './BudgetRenewalCard';
import type { StreamSegment } from '../../stores/stream.store';
import type { AggregatedDispatch, AggregatedStream } from '../../lib/stream-aggregator';
import { groupToolSegments } from '../../lib/group-tool-segments';
import type { RenderSegment } from '../../lib/group-tool-segments';
import { foldPlan, foldTailFrom, expandSegmentFold, isSegmentFoldExpanded } from '../../lib/segment-fold';
import { LazySegment } from './LazySegment';
import { LazyMarkdownBody } from './LazyMarkdownBody';
import {
  deriveEntryState,
  isChainInFlight,
  isEntryInFlight,
} from '../../lib/sub-agent-entry';
import { sessionDerivations, familyToolCountsCached } from '../../lib/session-derivations';

/**
 * 流状态不变量告警（2026-12-24 排查「休眠恢复后气泡内容整块消失」时补的诊断面）：
 * aggregateEvents 里每个 tool_call_start 同时产 toolCalls 与 tool segment、每段
 * thinking_delta 都产 thinking segment——「有工具调用 / 思考内容但 segments 为空」
 * 在当前聚合器里不可达。真出现即说明内存态残缺：打一条 error（主进程
 * renderer-diagnostics 的 console-message 监听会把它落 main.log）；同一
 * messageId 只报一次，不改渲染行为。
 */
const reportedEmptySegmentStreams = new Set<string>();

/** 测试复位（生产零调用） */
export function __resetStreamInvariantDiagForTest(): void {
  reportedEmptySegmentStreams.clear();
}

function reportEmptySegmentInvariant(
  stream: AggregatedStream,
  isStreaming: boolean,
  messageId: string,
): void {
  if (stream.segments.length > 0) return;
  if (stream.toolCalls.length === 0 && stream.thinking.length === 0) return;
  if (reportedEmptySegmentStreams.has(messageId)) return;
  reportedEmptySegmentStreams.add(messageId);
  console.error('[diag] 流状态不变量违例：有工具/思考内容但 segments 为空', {
    messageId,
    status: stream.status,
    isStreaming,
    toolCalls: stream.toolCalls.length,
    thinkingChars: stream.thinking.length,
    todos: stream.todos.length,
    hasError: stream.error !== undefined,
  });
}

interface Props {
  stream: StreamState;
  /** 关联的 ImMessage：A 子系统补充会话上下文（roomId/sender 从 message 取） */
  message: ImMessage;
  /** bot 配置名（优先于 shortName 显示） */
  senderName?: string;
  /** 紧凑形态（运行面板链卡展开体）：转交 MessageFrame——无头像/身份行、12px */
  compact?: boolean;
}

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

/**
 * 段级在途判定（气泡流式文案「Z 个子任务在途」的计数入口，评审 Minor ②）：
 * 任务行在场走链口径 `isChainInFlight`（相位 ≠ terminal）；派单空窗 / 历史
 * 归档（无任务行）才回落工具结果段状态（executing|queued|dispatched）。
 *
 * AL-R31 分叉注（设计 §7.4 修订）：回复组组级等待态的 N **不再**走本函数——
 * 组级口径是 isChainExecuting（已提交待验收 / 等用户答复 / 被用户暂停不算
 * 在途，与主进程攒齐判定一致）；本函数保留气泡侧「非 terminal 即在途」口径，
 * 两者并存。「与未闭合周期链集同源」的旧说法随分叉失效。
 *
 * 为什么不直接一律 isChainInFlight：`deriveLanePhase(undefined, undefined)`
 * 回落 'queued'（非终端）——空窗段若已 completed 会被误计入途，「在途」计数
 * 将永久挂在已结束的段上。任务行在场时 chain 分支就是 isChainInFlight，
 * 相位判定收敛在 lib 单源。
 */
export function isDispatchInFlight(
  task: TaskRow | undefined,
  live: LaneStatus | undefined,
  status: AggregatedDispatch['status'],
): boolean {
  if (task !== undefined) return isChainInFlight(task, live);
  return isEntryInFlight(deriveEntryState(undefined, live, status));
}

/** 流状态文案（§7.4 状态行沿用；组级状态行同源引用，不另造一份） */
export const STATUS_TEXT: Record<StreamState['status'], string> = {
  streaming: '处理中',
  // 词汇专用原则(turn reconciliation spec §3.7):「完成」全系统保留给任务状态机,
  // 流式正常结束只说「已结束」——措辞不得暗示工作已完成(T-060 割裂面之一)
  done: '已结束',
  failed: '出错',
  aborted: '已中断',
  // 软续期：预算耗尽待用户决策（续期卡承载动作）
  awaiting_renewal: '待续期',
};

/** 状态展示：tone class + lucide 图标（streaming 用旋转 Loader；组级状态行同源引用） */
export const STATUS_TONE: Record<StreamState['status'], string> = {
  streaming: 'bg-status-warning-tint text-status-warning',
  done: 'bg-status-success-tint text-status-success',
  failed: 'bg-status-error-tint text-status-error',
  aborted: 'bg-status-warning-tint text-status-warning',
  awaiting_renewal: 'bg-status-warning-tint text-status-warning',
};

/** 状态图标表（streaming 用旋转 Loader；组级状态行同源引用） */
export const STATUS_ICON: Record<StreamState['status'], typeof Loader2> = {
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
}: {
  segment: Extract<StreamSegment, { kind: 'dispatch' }>;
  taskId: string | undefined;
  cycleNo: number | null;
}) {
  return (
    <div style={{ marginBottom: 8 }}>
      <SubAgentEntry segment={segment} taskId={taskId} cycleNo={cycleNo} />
    </div>
  );
}

/**
 * 段落渲染（Task 11 自气泡提出，两处共用）：内联 todo 区 + 五类段落（思考 /
 * 工具 / 派发条目 / 上下文组 / 正文）按流内时序交错。派发段反查两表与周期语境
 * （§9.3）由本组件自行构建——签名只收 stream/message/isStreaming；流式光标的
 * keyframes 组件内注入（仓库惯例）。
 */
export function AgentStreamSegments({ stream, message, isStreaming }: {
  stream: AggregatedStream;
  message: ImMessage;
  isStreaming: boolean;
}): JSX.Element {
  // 会话消息全量（子 agent 消息行带 parentStreamSessionId，被 MessageList 过滤
  // 出顶层列表，但仍留在 messagesBySession——下方反查两表全量取用）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(message.sessionId));
  // A1 短路先行：这组派生（streamTaskIdMap / cycleIndex / chainCycleNoMap /
  // openCycleNo）只被 DispatchSegment 消费——无派发段的消息（大多数）整组
  // 跳过，不计算也不进共享缓存（短路与缓存并存：短路先判，命中才走共享派生）
  const hasDispatches = stream.dispatches.length > 0;
  // P3 条目反查两表（§9.3）：子 agent 消息行 streamSessionId → 链 taskId
  // （条目状态/点击定位键）；锚点行 taskIds → 周期号（focusChain 的 cycleNo）。
  const derivs = useMemo(
    () => (hasDispatches ? sessionDerivations(sessionMessages) : null),
    [hasDispatches, sessionMessages],
  );
  const streamTaskIdMap = derivs?.streamTaskIdMap;
  const chainCycleNoMap = derivs?.chainCycleNoMap;

  /**
   * 派单空窗的组级定位键（终审 I-1）：派发必然发生在当前 open 周期内（写入端
   * appendCycleTask 在派发时即写 taskIds、锚点行先于子 agent 首行到达），空窗
   * 一律回落「最大 open 周期号」；无 open 周期（后台派发 / 存量会话）为 null，
   * 条目走无目标 no-op 形态。
   */
  const openCycleNo = useMemo(() => {
    // 无派发段（短路）恒 null——本值只在 DispatchSegment 渲染分支被消费
    if (derivs === null) return null;
    let no: number | null = null;
    for (const [cycleNo, entry] of derivs.cycleIndex) {
      if (entry.anchorBody?.status === 'open' && (no === null || cycleNo > no)) no = cycleNo;
    }
    return no;
  }, [derivs]);

  // v2.1：渲染前分段分组（连续只读工具合并为 context-group / todowrite 去冗余）
  const renderSegments = useMemo(() => groupToolSegments(stream.segments), [stream.segments]);
  // 诊断：有工具/思考内容但 segments 为空是不可能态（见文件上部注释）
  reportEmptySegmentInvariant(stream, isStreaming, message.id);

  // ── A2 巨型回复折叠（spec 2026-12-13 §2.4）──
  // 终态 + 渲染段数超 FOLD_THRESHOLD → 只挂尾部 FOLD_TAIL 段 + 折叠条；流中恒
  // 不折（段数跨阈值翻转抖动防护）；展开单向、模块级 Set 跨重挂保持（重启回
  // 折叠）。折叠是纯渲染层切片——聚合与 store 零触碰。
  const plan = foldPlan(renderSegments.length, isStreaming, message.id);
  // 展开态在模块级 Set（非响应式）——点击展开后本地 bump 一次驱动重渲染
  const [, setFoldTick] = useState(0);
  const onExpand = (): void => {
    expandSegmentFold(message.id);
    setFoldTick((t) => t + 1);
  };
  // 全量稳定索引基准：折叠时可见段的 i 从 renderFrom 起算——baseIndex + i 恒等
  // 于该段在全量 renderSegments 中的下标（折叠/展开两态下同段同 key；Task 9
  // 段级懒水合的 cacheKey 消费同一索引）
  const baseIndex = plan.folded ? plan.renderFrom : 0;
  const visibleSegments = plan.folded ? renderSegments.slice(plan.renderFrom) : renderSegments;

  // ── B 段级懒水合（spec 2026-12-13 §2.4）──
  // 展开态（模块 Set 命中）下、展开揭出的**头部**段落（idx < 边界）经
  // LazySegment 占位 → 共享 IO 命中视口才水合、已见键跨重挂不降级；尾部
  // FOLD_TAIL 段两态都直渲——折叠态直渲的延续（baseIndex 稳定 key 令折→展
  // 按 key 复用保 DOM 身份，Task 8 设计意图）；流中与从未折叠的消息不包裹
  // （流式活跃段本就不走懒路径）。边界 = 折叠 renderFrom 的同式单源
  // （foldTailFrom——两处同不变量一份计算，Task 9 评审传导）。
  const lazyWrap = !plan.folded && isSegmentFoldExpanded(message.id);
  const lazyBoundary = lazyWrap ? foldTailFrom(renderSegments.length) : 0;

  /**
   * 单段渲染（Task 9 自 map 提出以便统一包占位）：五类段落与改前逐字一致，
   * 唯二变化——text 段的 MarkdownBody 换 LazyMarkdownBody（流式活跃段除外：
   * 它本就 deferHighlight，不走懒路径）；外层按 lazyBoundary 包 LazySegment。
   */
  const renderSeg = (seg: RenderSegment, idx: number, isLastSegment: boolean): JSX.Element => {
    switch (seg.kind) {
      case 'thinking':
        return (
          <ThinkingSection
            key={`seg-thinking-${idx}`}
            content={seg.text}
            isStreaming={isStreaming && isLastSegment}
            truncated={stream.thinkingTruncated}
            messageId={message.id}
            fallbackBody={message.body}
            // 远端镜像思考段占位标记透传（远端会话 · 步 1 任务 10）
            placeholder={seg.placeholder}
          />
        );
      case 'tool_call':
        return (
          <ToolCallChip
            key={`seg-tool-${seg.callId}-${idx}`}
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
        // 反查一次、本段复用：taskId（条目状态/链级定位键）→ 周期号（组级定位键）。
        // 无派发段时 derivs 为 null（短路）——本分支只在有派发段时到达
        const tid = streamTaskIdMap?.get(seg.subStreamSessionId);
        return (
          <DispatchSegment
            key={`seg-dispatch-${seg.callId}-${idx}`}
            segment={seg}
            taskId={tid}
            cycleNo={tid !== undefined ? (chainCycleNoMap?.get(tid) ?? null) : openCycleNo}
          />
        );
      }
      case 'context-group':
        return <ContextGroupChip key={`seg-ctx-${idx}`} group={seg} />;
      case 'text':
        return (
          <div key={`seg-text-${idx}`} style={{ marginBottom: 8 }}>
            {isStreaming && isLastSegment ? (
              // 流式活跃段不懒渲染（P1 设计 §3.3 已知取舍原文口径）
              <MarkdownBody deferHighlight>{seg.text}</MarkdownBody>
            ) : (
              <LazyMarkdownBody cacheKey={`${message.id}:seg:${idx}`}>{seg.text}</LazyMarkdownBody>
            )}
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
  };

  return (
    <>
      {stream.todos.length > 0 && <TodoSection todos={stream.todos} isStreaming={isStreaming} />}
      {plan.folded && <SegmentFoldBar hiddenCount={plan.hiddenCount} onExpand={onExpand} />}
      {visibleSegments.map((seg, i) => {
        const idx = baseIndex + i;
        const isLastSegment = i === visibleSegments.length - 1;
        const segEl = renderSeg(seg, idx, isLastSegment);
        // 展开揭出的头部段落包占位（水合前 ~30px、命中后原样渲染）；尾部与
        // 非展开态直渲（key 不变——与占位路径互斥，DOM 身份锁锚定的路径）
        return idx < lazyBoundary ? (
          <LazySegment key={`seg-lazy-${idx}`} cacheKey={`${message.id}:seg:${idx}`}>
            {segEl}
          </LazySegment>
        ) : (
          segEl
        );
      })}
      <style>{`@keyframes momo-stream-blink{0%,50%{opacity:1}51%,100%{opacity:0}}`}</style>
    </>
  );
}

/** 主进程 llm-provider 的流式错误双层分隔符（契约：electron/src/main/agent/llm-provider.ts） */
const STREAM_ERROR_DETAILS_SEP = '\n||details||\n';

/** 流错误双层框（人话主文案 + 技术详情折叠；组级状态行同源引用） */
export function StreamErrorBox({ error }: { error: string }) {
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
  const familyMessageIds = useMemo(
    () =>
      // A1 族索引查表：逐气泡扫全会话改为共享 familyIndex 按 base 查表
      message.streamSessionId
        ? (sessionDerivations(sessionMessages).familyIndex.get(
            message.streamSessionId.split('#')[0]!,
          ) ?? [])
        : [],
    [sessionMessages, message.streamSessionId],
  );
  const familyCountKey = useStreamStore((s) => {
    let key = '';
    for (const id of familyMessageIds) key += `${(s.streams.get(id)?.toolCalls.length ?? 0).toString()},`;
    return key;
  });

  // 派发段反查表（在途计数：streamSessionId → 链 taskId，§9.3；A1 共享派生）
  const streamTaskIdMap = useMemo(
    () => sessionDerivations(sessionMessages).streamTaskIdMap,
    [sessionMessages],
  );

  // spec §8 族计数：own 含 roll 族（roll 不归零），sub 为直接子链求和（裁剪行
  // 如实降级 0）。streamSessionId 为空 → 无族概念，降级显示本行可见值
  // （spec §8.2 降级条款：不伪造合计）
  const familyCount = useMemo(
    () =>
      message.streamSessionId
        ? // A1 族计数缓存：按 base 查表（streams 现取，引用即缓存键）；空族
          // （无任何归属行，如子链自身 ssi 的族）miss 时按 {own:0, sub:0} 兜底，
          // 与直调空族一致
          familyToolCountsCached(sessionMessages, useStreamStore.getState().streams).get(
            message.streamSessionId.split('#')[0]!,
          ) ?? { own: 0, sub: 0 }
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
      ? `处理中 · ${countText}` + (inFlightSubs > 0 ? ` · ${inFlightSubs} 个子任务在途` : '')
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

export function AgentStreamBubble({ stream, message, senderName, compact }: Props) {
  const isStreaming = stream.status === 'streaming';

  // Task 11 退役（spec 2026-11-26-autonomous-leader-continuous-reply §7.6）：
  // 承接块（「继续等待 N 个子 agent」+ 条目重复视图）、「等待 N/M 子任务完成」
  // 进度行与 rolled 断开定格全部移除——等待态由回复组组级状态行表达
  // （AgentReplyGroup），本气泡只保留段落 + 变更 chip + 状态行（运行面板链卡
  // 经 MessageBubble 复用，链行无 roll 语境）。
  return (
    <MessageFrame
      sender={message.sender}
      isSelf={false}
      senderName={senderName}
      bubbleClassName="group bg-surface-2 text-primary border border-subtle"
      maxWidthPct={90}
      fillWidth
      timestamp={message.createdAt}
      compact={compact}
    >
      {/* Task 11：内联 todo 区 + 五类段落（思考/工具/派发条目/上下文组/正文）
          提出为 AgentStreamSegments（两处共用） */}
      <AgentStreamSegments stream={stream} message={message} isStreaming={isStreaming} />

      {/* v2.5 变更 chip：纯查看（diff 浏览），终态（非 streaming 且非 aborted）才挂载懒查；
          无变更时组件自渲染 null。不进工具条——工具条是动作区，chip 是查看元素。
          镜像行（source='hub'，任务 12）不挂——镜像行的变更账在对端，本机恒空，
          省一次 journal.list 懒查 */}
      {!isStreaming && stream.status !== 'aborted' && message.source !== 'hub' && (
        <ChangesChip message={message} />
      )}

      {/* Task 11：底部状态行（徽章/计数/动作簇/续期卡/错误框）提出为 StreamStatusRow
          （两处共用） */}
      <StreamStatusRow stream={stream} message={message} />
    </MessageFrame>
  );
}
