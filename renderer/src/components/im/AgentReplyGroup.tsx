// renderer/src/components/im/AgentReplyGroup.tsx
//
// 回复组容器（spec 2026-11-26-autonomous-leader-continuous-reply §7.1-§7.4、§7.7）：
// 同一主 agent 的连续回应行（连同夹在中间的回执行）装进同一个外框——「合为一谈」
// 呈现（用户批准的预览方案二 + 外框描边 + 浅底）。用户插话、里程碑行等打断分组，
// 新的回应开一个新框（分组规则在 lib/reply-group.ts 单源）。
//
// 结构（§7.2 外框定值）：MessageFrame 外壳（头像、名字、时间取首行，框外左上、
// 整组一次）包住外框（1px border-subtle、圆角 8px、内边距上下 8px 左右 12px、
// 底色 surface-2、列宽 90% 撑满）；组内逐行渲染——回执行 → ReceiptRow（上下外
// 边距 AL-R28：上 12px 下 8px，由锚点容器落实）、agent 行有流内容 →
// AgentStreamSegments、只有正文 → MarkdownBody、空行 → 不渲染；末尾一条组级
// 状态行（§7.4 三态 + continuedBelow 断开衔接文案）与一份 BubbleToolbar（复制
// 取整组正文）。框内不画任何分隔线。
//
// 数据纪律：
//   - 状态色不重造：waiting 徽章 warning 淡底引 BADGE_TONE_CLASSES（徽章同源），
//     流状态徽章/文案/图标引 AgentStreamBubble 的 STATUS_* 表（同源常量）
//   - 在途口径单源（AL-R31）：isChainExecuting（lib）= 链「仍在执行」——等待
//     态的 N 与流式文案的「K 个子任务在途」都数它；已提交待验收（waiting_leader）、
//     等用户答复（waiting_human）、被用户暂停（standby）、终态的链不算在途
//     （与主进程攒齐判定同口径；standby 是其上的收紧——用户暂停时主进程已
//     结算该链并立即投递）。派单空窗（无任务行）回落段状态；
//     **不改 isChainInFlight**（气泡 isDispatchInFlight 的在途计数口径不变
//     ——条目不消费谓词，唯一消费方是 AgentStreamBubble）
//   - 终态优先（I1）：末行 failed / aborted / awaiting_renewal 优先于等待态——
//     错误框与续期卡是用户能继续任务的入口，不被「等待 N 个子 agent」压掉；
//     非末行的失败回合在该行内挂错误框（改动前每个气泡都有自己的错误框）
//   - 等待态的作用域（AL-R32，经复审修正）：只作用于与当前周期有交集的回复
//     组。交集判定两条满足其一：组的末行不早于周期锚点，**或组内的派发段命中
//     了当前周期的链**（主 agent 消息行在流开始时就落库、锚点到首次派发才落，
//     只看末行会漏掉派出本周期链的组）——周期开始之前、与本周期链无关的老组
//     保持原终态
//   - 回执行名（AL-R29 之外的组内呈现）：派发段反查优先、成员表兜底、未知成员
//     垫底——原 fallbackCarrySegment 的取法
import { memo, useMemo } from 'react';
import { Hourglass, Loader2 } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { StreamState } from '../../stores/stream.store';
import type { AggregatedDispatch } from '../../lib/stream-aggregator';
import type { ImMessage, LaneStatus, TaskRow } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useStreamStore } from '../../stores/stream.store';
import { useTaskStore } from '../../stores/task.store';
import { useLaneStore } from '../../stores/lane.store';
import { useAgentNameByInstance } from '../../lib/useBotNames';
import { MessageFrame } from './MessageFrame';
import { MarkdownBody } from './MarkdownBody';
import { BubbleToolbar } from './BubbleToolbar';
import { BudgetRenewalCard } from './BudgetRenewalCard';
import { ReceiptRow } from './ReceiptRow';
import { ChangesChip } from './ChangesChip';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import {
  AgentStreamSegments,
  StreamErrorBox,
  STATUS_ICON,
  STATUS_TEXT,
  STATUS_TONE,
} from './AgentStreamBubble';
import {
  buildStreamTaskIdMap,
  collectRolledStreamIds,
  deriveEntryState,
  isChainExecuting,
  isEntryInFlight,
} from '../../lib/sub-agent-entry';
import { countFamilyToolCalls } from '../../lib/stream-family';
import { buildChainCycleNoMap, buildCycleIndex } from '../../lib/cycle-rows';
import { isReceiptRow } from '../../lib/receipt-meta';

/** 组运行态（§7.4 状态行三态）：streaming 组内有行在输出 / waiting 等子链返回 / ended 已收口 */
export type GroupRunState =
  | { kind: 'streaming' }
  | { kind: 'waiting'; inFlight: number }
  | { kind: 'ended' };

/**
 * 组运行态判定（§7.4 表格化）：组内任一行仍在输出 → streaming；各行都已结束、
 * 未闭合周期仍有在途链 → waiting（inFlight = 在途链条数）；否则 ended。
 * streams 传入组内各 agent 行的 StreamState（回执行不算行；undefined = 无流内容
 * 的静态行——它不构成 streaming，也不阻挡 waiting / ended 判定）。
 */
export function deriveGroupRunState(
  streams: Array<StreamState | undefined>,
  openCycleInFlight: number,
): GroupRunState {
  if (streams.some((s) => s?.status === 'streaming')) return { kind: 'streaming' };
  if (openCycleInFlight > 0) return { kind: 'waiting', inFlight: openCycleInFlight };
  return { kind: 'ended' };
}

/** 断开衔接文案（§7.4 既有文案，逐字——原 rolled 旧气泡的状态标签文案） */
const CONTINUED_LABEL = '已收到你的补充，回应见下方';

/**
 * 行有流内容（富内容）判定：与 MessageBubble 的 AgentStreamBubble 分流口径一致
 * （streaming / failed / 带错误 / thinking / 工具 / 派发段任一在场）——done 的
 * 纯文本流不算（走静态正文渲染，呈现不变）。
 */
function hasStreamContent(stream: StreamState | undefined): stream is StreamState {
  return (
    stream !== undefined &&
    (stream.status === 'streaming' ||
      stream.status === 'failed' ||
      stream.error !== undefined ||
      stream.thinking.length > 0 ||
      stream.toolCalls.length > 0 ||
      stream.dispatches.length > 0)
  );
}

/** 空回合行（§7.7）：无流内容且正文为空——不渲染任何占位 */
function isBlankAgentRow(message: ImMessage, stream: StreamState | undefined): boolean {
  return !hasStreamContent(stream) && message.body.trim() === '';
}

/**
 * 组级派发段的在途判定（AL-R31 口径，R-1）：任务行在场走 isChainExecuting
 * （仍在执行——已提交待验收 / 等用户答复 / 被用户暂停 / 终态不算）；派单空窗
 * （无任务行）回落段状态——与 isDispatchInFlight 同构，仅链口径换新谓词。
 */
function isDispatchExecuting(
  task: TaskRow | undefined,
  live: LaneStatus | undefined,
  status: AggregatedDispatch['status'],
): boolean {
  if (task !== undefined) return isChainExecuting(task, live);
  return isEntryInFlight(deriveEntryState(undefined, live, status));
}

/**
 * 会话派发段反查表（回执行名第一来源）：扫会话全部行的流派发段，taskId → 段
 * （同 taskId 取首见段）。streams 非响应式读取（段的名字在派发时已定型，且
 * 回执行落库晚于派发段到达——mount 后段集稳定）；供组内回执行与 MessageList
 * 的独立回执行共用。
 */
export function buildDispatchSegmentByTaskId(messages: readonly ImMessage[]): Map<string, AggregatedDispatch> {
  const streams = useStreamStore.getState().streams;
  const streamTaskIdMap = buildStreamTaskIdMap([...messages]);
  const map = new Map<string, AggregatedDispatch>();
  for (const m of messages) {
    for (const d of streams.get(m.id)?.dispatches ?? []) {
      const tid = streamTaskIdMap.get(d.subStreamSessionId);
      if (tid !== undefined && !map.has(tid)) map.set(tid, d);
    }
  }
  return map;
}

/**
 * 回执行名解析（原 fallbackCarrySegment 的取法）：派发段反查（subAgentName）
 * 优先 → 任务行 assignee 成员名兜底 → 「未知成员」垫底。
 */
export function resolveReceiptAgentName(
  message: ImMessage,
  segmentByTaskId: Map<string, AggregatedDispatch>,
  agentNameByInstance: Map<string, string>,
  taskById: Map<string, TaskRow>,
): string {
  const segment = message.taskId !== null ? segmentByTaskId.get(message.taskId) : undefined;
  if (segment !== undefined) return segment.subAgentName;
  const task = message.taskId !== null ? taskById.get(message.taskId) : undefined;
  return agentNameByInstance.get(task?.assigneeAgentId ?? '') ?? '未知成员';
}

/**
 * 组内单个 agent 行（自订阅该行流，50ms flush 只重渲染自己——不拖整组）：
 * 有流内容 → AgentStreamSegments；只有正文 → MarkdownBody；空行 → 不渲染
 * （§7.7 空回合行不渲染占位）。锚点 `msg-<id>` 逐行保留（§7.9）。
 * memo（I3）：props（message / showInlineError）在组重渲染时引用稳定——流式
 * 增量批次只重渲染组容器与输出中的行，已结束行（及其 Markdown 解析）零跟随。
 */
const GroupAgentRow = memo(function GroupAgentRow({ message, showInlineError }: {
  message: ImMessage;
  /** 非末行 = true：该行自身的失败错误框在行内挂（末行走组级状态行，不重复） */
  showInlineError: boolean;
}) {
  const stream = useStreamStore((s) => s.streams.get(message.id));
  if (isBlankAgentRow(message, stream)) return null;
  return (
    <div id={`msg-${message.id}`}>
      {hasStreamContent(stream) ? (
        <>
          <AgentStreamSegments
            stream={stream}
            message={message}
            isStreaming={stream.status === 'streaming'}
          />
          {/* 行内错误框（I1）：非末行的失败回合——改动前每个气泡都有自己的
              错误框；末行的错误框在组级状态行（不重复渲染） */}
          {showInlineError &&
            stream.status !== 'streaming' &&
            stream.status !== 'awaiting_renewal' &&
            stream.error && <StreamErrorBox error={stream.error} />}
          {/* 变更 chip（AL-R30）：与改动前的气泡同位同行级——该行内容底部、
              下一行之前；条件与气泡一致（不在输出中且非 aborted）。纯正文行
              走静态气泡口径，不挂（气泡今天的静态分支同样不挂） */}
          {stream.status !== 'streaming' && stream.status !== 'aborted' && (
            <ChangesChip message={message} />
          )}
        </>
      ) : (
        message.body.trim() !== '' && <MarkdownBody>{message.body}</MarkdownBody>
      )}
    </div>
  );
});

interface Props {
  /** 组的 agent sender（分组规则记下的 agent） */
  sender: string;
  /** bot 配置名（优先于 shortName 显示） */
  senderName?: string;
  /** 组内行（agent 行与回执行，保持原有先后次序） */
  messages: ImMessage[];
  /** 末行是滚动承接基行且下一条目是用户消息（MessageList 算好传入） */
  continuedBelow: boolean;
}

export function AgentReplyGroup({ sender, senderName, messages, continuedBelow }: Props): JSX.Element {
  const firstMessage = messages[0]!;
  const agentRows = useMemo(() => messages.filter((m) => !isReceiptRow(m)), [messages]);

  // 会话消息全量（周期语境 / 反查表 / 滚动集共用；组内行被 MessageList 收进
  // 组，但会话其余行——锚点行 / 子 agent 行 / roll 行——仍只在这里可见）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(firstMessage.sessionId));
  const cycleIndex = useMemo(() => buildCycleIndex(sessionMessages ?? []), [sessionMessages]);
  const chainCycleNoMap = useMemo(() => buildChainCycleNoMap(cycleIndex), [cycleIndex]);
  const streamTaskIdMap = useMemo(() => buildStreamTaskIdMap(sessionMessages ?? []), [sessionMessages]);
  // 未闭合周期（§7.4 waiting 的链集）：单会话至多一个 open 周期（写入端保证）；
  // 异常多开取号最大者。anchorAt = 锚点行落库时刻（AL-R32 的组周期交集判定）
  const openCycleEntry = useMemo(() => {
    let found: { cycleNo: number; taskIds: readonly string[]; anchorAt: number | null } | null = null;
    for (const [cycleNo, entry] of cycleIndex) {
      if (entry.anchorBody?.status !== 'open') continue;
      if (found === null || cycleNo > found.cycleNo) {
        found = {
          cycleNo,
          taskIds: entry.anchorBody.taskIds,
          anchorAt: entry.anchor?.createdAt ?? null,
        };
      }
    }
    return found;
  }, [cycleIndex]);
  const rolledStreamIds = useMemo(
    () => collectRolledStreamIds(sessionMessages ?? []),
    [sessionMessages],
  );

  // 回执行名解析三源（段反查 / 任务行 / 成员表）
  const agentNameByInstance = useAgentNameByInstance();
  const allTasks = useTaskStore((s) => s.tasks);
  const taskById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const t of allTasks) map.set(t.id, t);
    return map;
  }, [allTasks]);
  const segmentByTaskId = useMemo(
    () => buildDispatchSegmentByTaskId(sessionMessages ?? []),
    [sessionMessages],
  );

  // 组内行流引用（判空 / 组态判定共用）。key 门控覆盖判空谓词全部输入
  // （status/error 布尔/三段长度）——输入不变 selector 返回同串，streams 非响应
  // 式读取不重算（P1-1 惯例）
  const blankKey = useStreamStore((s) => {
    let key = '';
    for (const m of agentRows) {
      const st = s.streams.get(m.id);
      key += st === undefined
        ? `${m.id}:-;`
        : `${m.id}:${st.status}:${st.error !== undefined ? 1 : 0}:${st.thinking.length}:${st.toolCalls.length}:${st.dispatches.length};`;
    }
    return key;
  });
  const rowStreams = useMemo(
    () => agentRows.map((m) => useStreamStore.getState().streams.get(m.id)),
    // blankKey 门控：判空输入无变化不重算（streams 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentRows, blankKey],
  );

  // §7.7：整组只有空行 → 不渲染该组（无外框、无头部）
  const allBlank = agentRows.every((m, i) => isBlankAgentRow(m, rowStreams[i]));

  // 链状态门控 key（R-4）：覆盖「锚点 taskIds ∪ 组内派发段命中的链 id」——
  // 链不在锚点里（无锚点会话 / 锚点维护失败 / 硬超时中途闭合）时，链状态变化
  // 也能触发聚合重算（tasks/lanes 非响应式读取的重算门，P1-1 惯例）
  const aggregateTaskKey = useTaskStore((s) => {
    let key = '';
    const streams = useStreamStore.getState().streams;
    for (const m of agentRows) {
      for (const d of streams.get(m.id)?.dispatches ?? []) {
        const id = streamTaskIdMap.get(d.subStreamSessionId);
        const t = id !== undefined ? s.tasks.find((row) => row.id === id) : undefined;
        key += `${id ?? '?'}:${t?.status ?? 'none'};`;
      }
    }
    for (const id of openCycleEntry?.taskIds ?? []) {
      key += `${id}:${s.tasks.find((row) => row.id === id)?.status ?? 'none'};`;
    }
    return key;
  });
  const aggregateLaneKey = useLaneStore((s) => {
    let key = '';
    const streams = useStreamStore.getState().streams;
    for (const m of agentRows) {
      for (const d of streams.get(m.id)?.dispatches ?? []) {
        const id = streamTaskIdMap.get(d.subStreamSessionId);
        key += `${id ?? '?'}:${(id !== undefined ? s.laneStatusByTask.get(id)?.phase : undefined) ?? 'none'};`;
      }
    }
    for (const id of openCycleEntry?.taskIds ?? []) {
      key += `${id}:${s.laneStatusByTask.get(id)?.phase ?? 'none'};`;
    }
    return key;
  });

  // 未闭合周期链集的在途数（§7.4 waiting N，AL-R31）：**仍在执行**的链条数
  //（isChainExecuting——已提交待验收 / 等用户答复 / 被用户暂停 / 终态不算）。
  const openCycleInFlight = useMemo(() => {
    if (openCycleEntry === null) return 0;
    const tasks = useTaskStore.getState().tasks;
    const lanes = useLaneStore.getState().laneStatusByTask;
    let n = 0;
    for (const taskId of openCycleEntry.taskIds) {
      const task = tasks.find((row) => row.id === taskId);
      if (isChainExecuting(task, lanes.get(taskId))) n += 1;
    }
    return n;
    // aggregateTaskKey/aggregateLaneKey 门控：链状态无变化不重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openCycleEntry, aggregateTaskKey, aggregateLaneKey]);

  // 组级聚合计数（§7.4「计数跨组聚合」）：族计数 + 派发段在途求和。
  // R-3：族级去重——基行与 #roll 承接行同属一个流族（baseSsi 相同），族计数
  // 只算一次（逐行累加会把同一族算两遍：基行 2 次 + 承接行 1 次 → 6 而非 3）。
  // R-1：派发段在途走「仍在执行」口径（isDispatchExecuting）。
  // I4：key 覆盖流族各行的工具数——子链流新增工具调用时计数实时跟随。
  // R-5：streamSessionId 为 null 的组内行按消息 id 纳入 key（计数走工具数回落）。
  const familyRowIds = useMemo(() => {
    const ids: string[] = [];
    for (const m of agentRows) {
      if (m.streamSessionId === null) {
        ids.push(m.id); // 无 ssi 行：本行即计数面（R-5）
        continue;
      }
      const base = m.streamSessionId.split('#')[0]!;
      for (const sm of sessionMessages ?? []) {
        if (sm.segmentOf !== null) continue;
        const inFamily =
          (sm.parentStreamSessionId !== null && sm.parentStreamSessionId.split('#')[0] === base) ||
          (sm.parentStreamSessionId === null && sm.streamSessionId !== null && sm.streamSessionId.split('#')[0] === base);
        if (inFamily && !ids.includes(sm.id)) ids.push(sm.id);
      }
    }
    return ids;
  }, [agentRows, sessionMessages]);
  const familyCountKey = useStreamStore((s) => {
    let key = '';
    for (const id of familyRowIds) key += `${s.streams.get(id)?.toolCalls.length ?? 0},`;
    return key;
  });
  const aggregate = useMemo(() => {
    const streams = useStreamStore.getState().streams;
    const tasks = useTaskStore.getState().tasks;
    const lanes = useLaneStore.getState().laneStatusByTask;
    let own = 0;
    let sub = 0;
    let inFlight = 0;
    const familyBaseDone = new Set<string>();
    for (const m of agentRows) {
      const st = streams.get(m.id);
      if (st === undefined) continue;
      if (m.streamSessionId !== null) {
        // 族计数（streamSessionId 缺失降级本行可见值——同 StreamStatusRow 口径）；
        // 同族（base 相同）只算一次（R-3：基行 + 承接行不重复）
        const base = m.streamSessionId.split('#')[0]!;
        if (!familyBaseDone.has(base)) {
          familyBaseDone.add(base);
          const fam = countFamilyToolCalls(sessionMessages ?? [], streams, m.streamSessionId);
          own += fam.own;
          sub += fam.sub;
        }
      } else {
        own += st.toolCalls.length;
      }
      for (const d of st.dispatches) {
        const taskId = streamTaskIdMap.get(d.subStreamSessionId);
        const task = taskId !== undefined ? tasks.find((row) => row.id === taskId) : undefined;
        const live = taskId !== undefined ? lanes.get(taskId) : undefined;
        if (isDispatchExecuting(task, live, d.status)) inFlight += 1;
      }
    }
    return { own, sub, inFlight, total: own + sub };
    // familyCountKey/aggregateTaskKey/aggregateLaneKey 门控（streams/tasks/lanes 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentRows, sessionMessages, streamTaskIdMap, familyCountKey, aggregateTaskKey, aggregateLaneKey]);

  // 末行与末行流（组态判定与终态字共用）
  const lastAgentRow = agentRows[agentRows.length - 1];
  const lastStream = rowStreams[rowStreams.length - 1];
  // 终态字（§7.4）：末行流状态（无流末行 → 已结束）
  const endedStatus: StreamState['status'] = lastStream?.status ?? 'done';

  // 组态判定（§7.4 三态）＋ 终态优先（I1）：末行 failed / aborted / awaiting_renewal
  // 优先于等待态——错误框与续期卡是用户能继续任务的入口，任何时候不被
  // 「等待 N 个子 agent」压掉（组内仍有行在输出时 streaming 仍最优先）。
  // AL-R32（修订，C-1）：与当前周期有交集的判定有两条，满足其一即算——
  // ① 组的末行不早于周期锚点行；② 组内派发段命中当前周期的链。**生产时序**
  // （stream-relay / router-service 复审核实）：主 agent 行在流 start 落库、
  // 锚点在第一次派发时才落库——派出本周期链的组，其主 agent 行必然早于锚点，
  // 只看末行时刻会把这一组判成周期外。锚点行缺失/坏载荷（不入索引）时
  // openCycleEntry 为 null、在途数为 0，组显示「已结束」（不存在「显示等待」
  // 的路径）；「不在周期内」只压 waiting——组里仍有行在输出时照常显示流式文案
  const hasStreamingRow = rowStreams.some((s) => s?.status === 'streaming');
  const lastTerminalCritical =
    !hasStreamingRow &&
    (endedStatus === 'failed' || endedStatus === 'aborted' || endedStatus === 'awaiting_renewal');
  const anchorAt = openCycleEntry?.anchorAt ?? null;
  const lastMessageAt = messages[messages.length - 1]?.createdAt ?? 0;
  const lastRowInCycle = anchorAt === null || lastMessageAt >= anchorAt;
  const dispatchesHitCycle = useMemo(() => {
    if (openCycleEntry === null) return false;
    const streams = useStreamStore.getState().streams;
    const cycleChainIds = new Set(openCycleEntry.taskIds);
    for (const m of agentRows) {
      for (const d of streams.get(m.id)?.dispatches ?? []) {
        if (cycleChainIds.has(streamTaskIdMap.get(d.subStreamSessionId) ?? '')) return true;
      }
    }
    return false;
  }, [openCycleEntry, agentRows, streamTaskIdMap]);
  const groupInCycle = lastRowInCycle || dispatchesHitCycle;
  const runState = (() => {
    if (hasStreamingRow) return deriveGroupRunState(rowStreams, openCycleInFlight);
    if (lastTerminalCritical) return { kind: 'ended' as const };
    if (!groupInCycle) return { kind: 'ended' as const }; // AL-R32：周期外的组只压等待
    return deriveGroupRunState(rowStreams, openCycleInFlight);
  })();

  // 断开衔接（§7.4）：continuedBelow 为真且末行已断开（末行 ssi 在滚动集里）、
  // 且末行不在输出中——流式文案优先（「处理中」不该被覆盖）
  const continuedLabel =
    continuedBelow &&
    lastAgentRow !== undefined &&
    lastAgentRow.streamSessionId !== null &&
    rolledStreamIds.has(lastAgentRow.streamSessionId) &&
    lastStream?.status !== 'streaming';
  // 组正文（复制取整组正文——回执行不是正文）
  const groupBody = agentRows
    .map((m) => m.body.trim())
    .filter((b) => b.length > 0)
    .join('\n\n');
  // 流式文案（沿用今天的形态：计数含子链 + 在途数；零工具降级纯「处理中」）
  const countText =
    aggregate.sub > 0
      ? `已调用工具 ${aggregate.own} 次（含子链 ${aggregate.sub}）`
      : `已调用工具 ${aggregate.own} 次`;
  const streamingLabel =
    aggregate.total > 0
      ? `处理中 · ${countText}` + (aggregate.inFlight > 0 ? ` · ${aggregate.inFlight} 个子任务在途` : '')
      : '处理中';
  const EndedStatusIcon = STATUS_ICON[endedStatus];

  if (allBlank) return <></>;

  return (
    <MessageFrame
      sender={sender}
      isSelf={false}
      senderName={senderName}
      testId="reply-group-box"
      bubbleClassName="group bg-surface-2 text-primary border border-subtle"
      maxWidthPct={90}
      fillWidth
      timestamp={firstMessage.createdAt}
    >
      {/* 组内逐行：回执行 → ReceiptRow（锚点容器带上 12px 下 8px 外边距——AL-R28
          由容器落实，不改 ReceiptRow 自己的样式）；agent 行 → GroupAgentRow。
          锚点 `msg-<id>` 逐行保留（§7.9）；框内不画任何分隔线 */}
      {messages.map((m) =>
        isReceiptRow(m) ? (
          <div key={m.id} id={`msg-${m.id}`} className="mt-3 mb-2">
            <ReceiptRow
              message={m}
              name={resolveReceiptAgentName(m, segmentByTaskId, agentNameByInstance, taskById)}
              cycleNo={m.taskId !== null ? (chainCycleNoMap.get(m.taskId) ?? null) : null}
            />
          </div>
        ) : (
          <GroupAgentRow
            key={m.id}
            message={m}
            showInlineError={lastAgentRow === undefined || m.id !== lastAgentRow.id}
          />
        ),
      )}

      {/* 组级状态行（§7.4，整组一条）+ 一份动作簇（复制取整组正文） */}
      <div
        className="mt-2 flex flex-col gap-1 border-t border-subtle pt-1.5 text-[11px]"
        data-testid="reply-group-status"
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {runState.kind === 'streaming' && (
            <span
              className={cn('inline-flex h-5 items-center gap-1 rounded px-2 font-medium', STATUS_TONE.streaming)}
            >
              <Loader2 size={11} strokeWidth={1.75} aria-hidden className="animate-spin" />
              {streamingLabel}
            </span>
          )}
          {runState.kind === 'waiting' && (
            <>
              {/* 等待徽章：warning 淡底 + Hourglass（§7.4；引徽章同源常量） */}
              <span
                className={cn(
                  'inline-flex h-5 items-center gap-1 rounded px-2 font-medium',
                  BADGE_TONE_CLASSES.warning,
                )}
              >
                <Hourglass size={11} strokeWidth={1.75} aria-hidden />
                等待 {runState.inFlight} 个子 agent 返回
              </span>
              <span className="text-tertiary">结果到了主 agent 会自动接着回复</span>
              {lastAgentRow !== undefined && (
                <BubbleToolbar
                  message={lastAgentRow}
                  canUndo={endedStatus !== 'aborted'}
                  copyText={groupBody}
                />
              )}
            </>
          )}
          {runState.kind === 'ended' && (
            <>
              <span
                className={cn(
                  'inline-flex h-5 items-center gap-1 rounded px-2 font-medium',
                  continuedLabel ? BADGE_TONE_CLASSES.neutral : STATUS_TONE[endedStatus],
                )}
              >
                {continuedLabel ? (
                  <Hourglass size={11} strokeWidth={1.75} aria-hidden />
                ) : (
                  <EndedStatusIcon size={11} strokeWidth={1.75} aria-hidden />
                )}
                {continuedLabel ? CONTINUED_LABEL : STATUS_TEXT[endedStatus]}
              </span>
              {/* §7.4 终态摘要：聚合计数不随流式结束消失（断开衔接覆盖时不再
                  叠加「已结束」语义的计数行） */}
              {!continuedLabel && aggregate.total > 0 && (
                <span className="text-tertiary">
                  工具 {aggregate.own} 次{aggregate.sub > 0 ? `（含子链 ${aggregate.sub}）` : ''}
                </span>
              )}
              {lastAgentRow !== undefined && (
                <BubbleToolbar
                  message={lastAgentRow}
                  canUndo={endedStatus !== 'aborted'}
                  copyText={groupBody}
                />
              )}
            </>
          )}
        </div>
        {/* 软续期卡：末行待续期时挂（错误框与卡片互斥——同 StreamStatusRow 口径） */}
        {runState.kind === 'ended' && endedStatus === 'awaiting_renewal' && lastAgentRow !== undefined && (
          <BudgetRenewalCard
            sessionId={lastAgentRow.sessionId}
            toolCallsUsed={lastStream?.toolCalls.length ?? 0}
          />
        )}
        {runState.kind === 'ended' && lastStream?.error && endedStatus !== 'awaiting_renewal' && (
          <StreamErrorBox error={lastStream.error} />
        )}
      </div>
    </MessageFrame>
  );
}
