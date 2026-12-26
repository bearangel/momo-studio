// renderer/src/components/im/AgentReplyGroup.tsx
//
// 回复组组级逻辑（spec 2026-11-26-autonomous-leader-continuous-reply §7.1-§7.4、
// §7.7）：同一主 agent 的连续回应行（连同夹在中间的回执行）在视觉上装进同一
// 个外框——「合为一谈」呈现（用户批准的预览方案二 + 外框描边 + 浅底）。用户
// 插话、里程碑行等打断分组，新的回应开一个新框（分组规则在 lib/reply-group.ts
// 单源）。
//
// 行级渲染重组（时间线虚拟化 spec 2026-12-13 §2.1，Task 5）：组不再是整块
// 组件——MessageList 经 flattenTimeline 把分组结果展平成行级 flat rows，组外框
// 拆为行级装饰（AgentReplyRow.tsx：首行带组框头〔头像/名字/时间〕、中间行左
// 右框、末行带框底 + 组级状态行）。本文件承担组级计算与呈现件，全部由行组件
// 消费：
//   - GroupAgentRow（memo）：组内单个 agent 行的内容（§7.7 空行不渲染占位）
//   - useReplyGroupDerivations：组态派生（blankKey / 聚合计数 / runState /
//     continuedLabel / §7.7 空组抑制）——**只在组末行的组件里跑一次**
//     （末行 = group.index === group.total - 1；改前整组组件跑一次，重组后
//     末行组件跑一次，每组件同阶无新增）
//   - GroupStatusRow：组级状态行（§7.4 三态徽章 + continuedBelow 断开衔接文案
//     + 一份动作簇〔复制取整组正文〕+ 软续期卡 / 末行错误框），随组末行渲染
//   - useReceiptRowInfo：组内回执行的名字 / 周期号解析（原组组件三源）
//   - useGroupHasContent：§7.7 空组抑制的行级门（首行 / 组内回执行行用；
//     末行走 useReplyGroupDerivations 的 allBlank）
//   - hasAgentRowAfter：GroupAgentRow 的 showInlineError 判定（非末 agent 行的
//     失败错误框在行内挂，末 agent 行的归组级状态行——I1）
//
// 结构（§7.2 外框定值——行级拆分后的等价呈现，装饰见 AgentReplyRow.tsx）：
// 头像、名字、时间取首行（框外左上、整组一次）；外框 1px border-subtle、圆角
// 8px、内边距上下 8px 左右 12px、底色 surface-2、列宽 90% 撑满；组内逐行渲
// 染——回执行 → ReceiptRow（上下外边距 AL-R28：上 12px 下 8px，由锚点容器落
// 实）、agent 行有流内容 → AgentStreamSegments、只有正文 → LazyMarkdownBody、空行
// → 不渲染；末行带组级状态行（§7.4 三态 + continuedBelow 断开衔接文案）与一
// 份 BubbleToolbar（复制取整组正文）。框内不画任何分隔线。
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
import { LazyMarkdownBody } from './LazyMarkdownBody';
import { BubbleToolbar } from './BubbleToolbar';
import { BudgetRenewalCard } from './BudgetRenewalCard';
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
  deriveEntryState,
  isChainExecuting,
  isEntryInFlight,
} from '../../lib/sub-agent-entry';
import { sessionDerivations, dispatchSegmentByTaskIdCached, familyToolCountsCached } from '../../lib/session-derivations';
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
 * （streaming / failed / 带错误 / thinking / 工具 / 派发段 / 远端思考占位任一在场）——
 * done 的纯文本流不算（走静态正文渲染，呈现不变）。占位段不写 thinking 平铺字段，
 * hasThinkingPlaceholder 单列一项（远端回合 done 后占位行仍挂 ThinkingSection）。
 */
function hasStreamContent(stream: StreamState | undefined): stream is StreamState {
  return (
    stream !== undefined &&
    (stream.status === 'streaming' ||
      stream.status === 'failed' ||
      stream.error !== undefined ||
      stream.thinking.length > 0 ||
      stream.toolCalls.length > 0 ||
      stream.dispatches.length > 0 ||
      stream.hasThinkingPlaceholder === true)
  );
}

/** 空回合行（§7.7）：无流内容且正文为空——不渲染任何占位 */
export function isBlankAgentRow(message: ImMessage, stream: StreamState | undefined): boolean {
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
 * 有流内容 → AgentStreamSegments；只有正文 → LazyMarkdownBody（A3 懒渲染）；空行 → 不渲染
 * （§7.7 空回合行不渲染占位）。memo（I3）：props（message / showInlineError）
 * 在行级化后引用依旧稳定——流式增量批次只重渲染输出中的行，已结束行（及其
 * Markdown 解析）零跟随。
 * 行级化（Task 5）：`msg-<id>` 锚点迁到行容器（AgentReplyRow 的 RowFrame——
 * 每行恰一个锚点），本组件的内容渲染分支零改动。
 */
export const GroupAgentRow = memo(function GroupAgentRow({ message, showInlineError }: {
  message: ImMessage;
  /** 非末行 = true：该行自身的失败错误框在行内挂（末行走组级状态行，不重复） */
  showInlineError: boolean;
}) {
  const stream = useStreamStore((s) => s.streams.get(message.id));
  if (isBlankAgentRow(message, stream)) return null;
  return (
    <div>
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
              走静态气泡口径，不挂（气泡今天的静态分支同样不挂）。镜像行
              （source='hub'，任务 12）不挂——镜像行的变更账在对端，本机恒空，
              省一次 journal.list 懒查 */}
          {message.source !== 'hub' &&
            stream.status !== 'streaming' &&
            stream.status !== 'aborted' && <ChangesChip message={message} />}
        </>
      ) : (
        // 静态正文走 A3 懒渲染（spec 2026-12-13 §2.4 A3）：纯文本降级 → 视口命中
        // 升级 MarkdownBody 不降级；cacheKey = message.id（跨重挂保持）
        message.body.trim() !== '' && (
          <LazyMarkdownBody cacheKey={message.id}>{message.body}</LazyMarkdownBody>
        )
      )}
    </div>
  );
});

/**
 * 本行之后是否还有 agent 行——GroupAgentRow 的 showInlineError 判定（原组组件
 * 的 lastAgentRow 对照：末 agent 行的错误框归组级状态行不重复挂，其余行行内
 * 挂）。短路扫描：下一行是 agent 行即 O(1) 命中（纯 agent 组全 O(1)），长扫描
 * 只发生在尾部连串回执行的窄场景。
 */
export function hasAgentRowAfter(messages: readonly ImMessage[], index: number): boolean {
  for (let i = index + 1; i < messages.length; i += 1) {
    if (!isReceiptRow(messages[i]!)) return true;
  }
  return false;
}

/**
 * §7.7 空组抑制的行级门（首行 / 组内回执行行用；末行走组级派生的 allBlank）：
 * 组内存在任一非空 agent 行 → 组非全空（allBlank 的反命题，判定面一致——
 * 回执行不参与空组判定，与改前 agentRows.every 口径同源）。布尔 selector，
 * 翻转才重渲染；some 短路——健康组首行（恒为 agent 行）即命中 O(1)。
 */
export function useGroupHasContent(messages: readonly ImMessage[]): boolean {
  return useStreamStore((s) =>
    messages.some((m) => !isReceiptRow(m) && !isBlankAgentRow(m, s.streams.get(m.id))),
  );
}

/**
 * 组内回执行的名字与周期号解析（原组组件的三源：派发段反查 → 任务行
 * assignee 成员名 → 「未知成员」垫底；周期号经链周期索引）。行级化后由
 * 回执行行自持（中间行 / 末行共用同一解析）。
 */
export function useReceiptRowInfo(message: ImMessage): { name: string; cycleNo: number | null } {
  // 会话消息全量（派发段反查 / 链周期号共用——A1 会话级共享缓存，同 messages
  // 引用 O(1) 命中）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(message.sessionId));
  const derivs = useMemo(() => sessionDerivations(sessionMessages), [sessionMessages]);
  const segmentByTaskId = useMemo(
    () => dispatchSegmentByTaskIdCached(sessionMessages),
    [sessionMessages],
  );
  const agentNameByInstance = useAgentNameByInstance();
  const allTasks = useTaskStore((s) => s.tasks);
  const taskById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const t of allTasks) map.set(t.id, t);
    return map;
  }, [allTasks]);
  return {
    name: resolveReceiptAgentName(message, segmentByTaskId, agentNameByInstance, taskById),
    cycleNo: message.taskId !== null ? (derivs.chainCycleNoMap.get(message.taskId) ?? null) : null,
  };
}

/** 组级派生结果（末行组件消费：§7.7 抑制门 + §7.4 状态行渲染输入） */
export interface ReplyGroupDerivations {
  /** §7.7：整组只有空行 → 组行全部不渲染（无外框、无头部） */
  allBlank: boolean;
  /** 组态判定（§7.4 三态）＋ 终态优先（I1）＋ 周期作用域（AL-R32）之后的运行态 */
  runState: GroupRunState;
  /** 末行流终态（无流末行 → done）——状态徽章与文案取它 */
  endedStatus: StreamState['status'];
  /** 断开衔接文案在场（§7.4：continuedBelow 且末行已断开且不在输出中） */
  continuedLabel: boolean;
  /** 流式文案（计数含子链 + 在途数；零工具降级纯「处理中」） */
  streamingLabel: string;
  /** 组正文（复制取整组正文——回执行不是正文） */
  groupBody: string;
  /** 组级聚合计数（§7.4「计数跨组聚合」：族计数 + 派发段在途求和） */
  aggregate: { own: number; sub: number; inFlight: number; total: number };
  /** 末条 agent 行（动作簇 / 续期卡挂点；组恒有 agent 行——分组规则由 agent 行开组） */
  lastAgentRow: ImMessage | undefined;
  /** 末条 agent 行的流（终态字 / 错误框 / 续期卡的输入） */
  lastStream: StreamState | undefined;
}

/**
 * 组态派生（原 AgentReplyGroup 组件体的全部组态计算，行为逐字迁移）——
 * **只在组末行的组件里跑一次**（AgentReplyRow 的末行分件；改前整组组件一次，
 * 重组后每组件一次，同阶无新增）。blankKey / 聚合计数 / 组态判定 / 断开衔接
 * 的门控与口径全部保持原样（含非响应式读取的既有重算门注释）。
 */
export function useReplyGroupDerivations(
  messages: readonly ImMessage[],
  continuedBelow: boolean,
): ReplyGroupDerivations {
  const firstMessage = messages[0]!;
  const agentRows = useMemo(() => messages.filter((m) => !isReceiptRow(m)), [messages]);

  // 会话消息全量（周期语境 / 反查表 / 滚动集共用；组内行被 MessageList 收进
  // 组，但会话其余行——锚点行 / 子 agent 行 / roll 行——仍只在这里可见）
  const sessionMessages = useSessionStore((s) => s.messagesBySession.get(firstMessage.sessionId));
  // A1 会话级共享派生：周期索引 / 链周期号 / 流任务反查 / 滚动集 / 族索引
  // （同 messages 引用全树共享，O(1) 命中；undefined 走共享空常量）
  const derivs = useMemo(() => sessionDerivations(sessionMessages), [sessionMessages]);
  const cycleIndex = derivs.cycleIndex;
  const streamTaskIdMap = derivs.streamTaskIdMap;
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
  const rolledStreamIds = derivs.rolledStreamIds;

  // 组内行流引用（判空 / 组态判定共用）。key 门控覆盖判空谓词全部输入
  // （status/error 布尔/三段长度/远端思考占位标志）——输入不变 selector 返回同串，
  // streams 非响应式读取不重算（P1-1 惯例）
  const blankKey = useStreamStore((s) => {
    let key = '';
    for (const m of agentRows) {
      const st = s.streams.get(m.id);
      key += st === undefined
        ? `${m.id}:-;`
        : `${m.id}:${st.status}:${st.error !== undefined ? 1 : 0}:${st.thinking.length}:${st.toolCalls.length}:${st.dispatches.length}:${st.hasThinkingPlaceholder === true ? 1 : 0};`;
    }
    return key;
  });
  const rowStreams = useMemo(
    () => agentRows.map((m) => useStreamStore.getState().streams.get(m.id)),
    // blankKey 门控：判空输入无变化不重算（streams 非响应式读取）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentRows, blankKey],
  );

  // §7.7：整组只有空行 → 组行全部不渲染（无外框、无头部——回执行不参与判定，
  // 与改前 agentRows.every 口径一致）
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
  // A1 族索引查表：旧实现逐组逐行扫全会话（双重循环）；现按 derivs.familyIndex
  // 的 base 查表并集去重——序不保证与旧实现一致（消费方 familyCountKey /
  // 求和只依赖集合，不依赖并集去重后的迭代序）
  const familyRowIds = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const m of agentRows) {
      if (m.streamSessionId === null) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          ids.push(m.id); // 无 ssi 行：本行即计数面（R-5）
        }
        continue;
      }
      for (const id of derivs.familyIndex.get(m.streamSessionId.split('#')[0]!) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }, [agentRows, derivs]);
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
          // A1 族计数缓存：按 base 查表（streams 现取，引用即缓存键）；空族
          // （无任何归属行）miss 时按 {own:0, sub:0} 兜底，与直调空族一致
          const fam = familyToolCountsCached(sessionMessages, streams).get(base) ?? { own: 0, sub: 0 };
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

  return { allBlank, runState, endedStatus, continuedLabel, streamingLabel, groupBody, aggregate, lastAgentRow, lastStream };
}

/**
 * 组级状态行（§7.4，整组一条——随组末行渲染）+ 一份动作簇（复制取整组正文）。
 * 输入全部来自 useReplyGroupDerivations（末行组件跑一次的组态派生）。
 */
export function GroupStatusRow({ derivs }: { derivs: ReplyGroupDerivations }): JSX.Element {
  const { runState, endedStatus, continuedLabel, streamingLabel, groupBody, aggregate, lastAgentRow, lastStream } = derivs;
  const EndedStatusIcon = STATUS_ICON[endedStatus];

  return (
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
  );
}
