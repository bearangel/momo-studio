// renderer/src/lib/sub-agent-entry.ts
//
// 子 agent 条目数据层（P3 spec 2026-11-24-single-turn-response §9.1-§9.3）：
// 队长气泡派发段 → 条目行的状态映射 / 耗时 / 工具计数 / 定位键纯函数。
// Task 3（条目组件）/ Task 4（点击定位）/ Task 5（气泡衔接）消费——签名冻结。
//
// 为什么「条目代表链，不是那次工具调用」（spec §9.1）：
//   等待被用户补充或裁决请求打断后，原派发工具调用已经返回（段状态落
//   completed），但子 agent 链还在跑，等待转由 wait_chains 承接。若以工具
//   结果为准，这些条目会错误定格成「已完成」，而队长还要再等几十分钟。
//   所以条目状态取链的实时状态（task.store 任务行 + lane.store lane-status
//   经 deriveLanePhase 合成，与运行面板链卡同源）；取不到任务行时（派单
//   空窗、已归档的历史会话）才回落到工具结果里的段状态（§9.2 回落表）。
import type { AggregatedDispatch } from './stream-aggregator';
import { deriveLanePhase, type LaneStatusLike } from './task-status';
import type { ReceiptStatus } from './receipt-meta';
import type { ImMessage, LanePhase, LaneStatus, TaskRow, TaskStatus } from '../ipc/types';

/** 条目状态：chain = 链实时态（相位 + 任务行状态）；fallback = 工具结果段状态 */
export type EntryState =
  | { kind: 'chain'; phase: LanePhase; taskStatus: TaskStatus }
  | { kind: 'fallback'; status: AggregatedDispatch['status'] };

/**
 * 三源合成（权威度从高到低）：
 *   1. task 行终态（accepted/rejected 终局不经 lane 推送，live 可能停在
 *      waiting_leader 陈旧态——条目以任务行终态为准）
 *   2. live 推送（lane.store，不落库只覆盖在途链）
 *   3. task 行状态推导（切会话/重启后的历史态）
 * ①②③ 复用 deriveLanePhase 单源；取不到任务行（task 与 live 的 taskId 无
 * 簿记行可查：派单空窗 / 已归档）→ fallback。live 单独在场不构成 chain：
 * chain 态的 taskStatus 只能来自任务行（真值），lane 推送只携带 phase——
 * 宁降级不造假（spec §9.1「取不到任务行时回落到工具结果里的状态」）。
 */
export function deriveEntryState(
  task: TaskRow | undefined,
  live: LaneStatus | undefined,
  fallbackStatus: AggregatedDispatch['status'],
): EntryState {
  if (task === undefined) {
    return { kind: 'fallback', status: fallbackStatus };
  }
  return { kind: 'chain', phase: deriveLanePhase(task, live), taskStatus: task.status };
}

/**
 * 条目在途谓词（P3-R7 / §9.1 末条单源）：chain 模式看相位（非 terminal），
 * fallback 模式看段状态（executing|queued|dispatched）。**当前消费方 = 气泡在途计数**
 * （AgentStreamBubble 的「等待 N/M 子任务完成」与「Z 个子任务在途」）；条目
 * 侧对它的直接消费已随 P3-R11 归零（条目只按 entryVisualFor 渲染状态，不再
 * 用谓词做判断）——保留单源导出是为了计数口径不与视觉映射二次漂移。
 */
export function isEntryInFlight(state: EntryState): boolean {
  return state.kind === 'chain'
    ? state.phase !== 'terminal'
    : state.status === 'executing' ||
        state.status === 'queued' ||
        // 派发不等待（设计 2026-11-26 §6.2）：派出确认即子 agent 在途
        state.status === 'dispatched';
}

/**
 * 链口径在途谓词（chain 口径，Task 5 评审 Minor ②）：任务行 / live 推送经
 * deriveLanePhase 合成的相位 ≠ terminal。唯一消费方 = AgentStreamBubble 的
 * isDispatchInFlight（链状态接线 / 空窗回落的在途计数；条目组件本身不消费
 * 谓词，只按 entryVisualFor 渲染）——相位口径只此一处，杜绝手写
 * `!== 'terminal'` 的复制。
 *
 * 注意：任务行与 live 双缺（派单空窗/归档）时 deriveLanePhase 回落 'queued'
 * （非终端）——本谓词无从分辨「还没开始」与「无从查证」，消费方需自己对
 * 无任务行的形态保留段状态回落（见 AgentStreamBubble.isDispatchInFlight）。
 */
export function isChainInFlight(
  task: Pick<TaskRow, 'status'> | undefined,
  live: LaneStatusLike | undefined,
): boolean {
  return deriveLanePhase(task, live) !== 'terminal';
}

/**
 * 链「仍在执行」谓词（AL-R31 + R-8 补充裁定，回复组等待态单源）：相位不属于
 * { terminal, waiting_leader（等裁决）, waiting_human（等用户答复）, standby
 * （用户暂停）}。已提交待验收、等用户答复、被用户暂停、终态的链都不算在途
 * ——与主进程攒齐判定同口径（链一落定即不在途，否则攒齐叫起永远不会触发）；
 * standby 一格是主进程口径之外的收紧：用户暂停时主进程已结算该链并立即投递
 * （Task 6），不再等它。
 *
 * ⚠️ 单一消费方 = 回复组等待态的 N 与组级流式文案的「K 个子任务在途」
 * （AgentReplyGroup）。**不要**用它替换 isChainInFlight——运行面板链卡的
 * 在途计数口径不在本裁定范围内变。
 */
export function isChainExecuting(
  task: Pick<TaskRow, 'status'> | undefined,
  live: LaneStatusLike | undefined,
): boolean {
  const phase = deriveLanePhase(task, live);
  return (
    phase !== 'terminal' &&
    phase !== 'waiting_leader' &&
    phase !== 'waiting_human' &&
    phase !== 'standby'
  );
}

/** 条目状态色（与徽章 tone / ToolCallChip 色调同源——§9.2 不新造色） */
export type EntryTone = 'neutral' | 'accent' | 'warning' | 'violet' | 'success' | 'error';

/** 条目状态图标（lucide 名——Clock/Loader2/Hourglass/CircleCheck/PauseCircle/CircleSlash/CircleX/Send） */
export type EntryIcon =
  | 'clock'
  | 'loader'
  | 'hourglass'
  | 'circle-check'
  | 'pause-circle'
  | 'circle-slash'
  | 'circle-x'
  | 'send';

export interface EntryVisual {
  icon: EntryIcon;
  label: string;
  tone: EntryTone;
}

/** §9.2 主路径表（非终态相位五格——文案与色调复用 lanePhaseStyle 口径） */
const CHAIN_VISUAL: Record<Exclude<LanePhase, 'terminal'>, EntryVisual> = {
  queued: { icon: 'clock', label: '排队', tone: 'neutral' },
  active: { icon: 'loader', label: '执行中', tone: 'accent' },
  waiting_human: { icon: 'hourglass', label: '等待答复', tone: 'warning' },
  waiting_leader: { icon: 'circle-check', label: '等待裁决', tone: 'warning' },
  standby: { icon: 'pause-circle', label: '暂停', tone: 'violet' },
};

/** §9.2 主路径表终态三格：相位 terminal 后再按任务行细分 */
const TERMINAL_VISUAL: Partial<Record<TaskStatus, EntryVisual>> = {
  completed: { icon: 'circle-check', label: '已验收', tone: 'success' },
  cancelled: { icon: 'circle-slash', label: '已中断', tone: 'neutral' },
  failed: { icon: 'circle-x', label: '失败', tone: 'error' },
};

/**
 * 瞬态错配兜底：live 终态推送先于任务行刷新到达（task 非终态 + live.phase
 * = terminal）时终态细分无从判定——回落与链卡 lanePhaseStyle('terminal')
 * 同口径的泛化终态（中性），不猜验收/中断/失败。
 */
const TERMINAL_UNKNOWN_VISUAL: EntryVisual = { icon: 'circle-slash', label: '终态', tone: 'neutral' };

/** §9.2 回落表八格（工具结果段状态；timeout 独立格——P3-R9 不与 failed 归并） */
const FALLBACK_VISUAL: Record<AggregatedDispatch['status'], EntryVisual> = {
  queued: { icon: 'clock', label: '排队', tone: 'neutral' },
  executing: { icon: 'loader', label: '执行中', tone: 'warning' },
  completed: { icon: 'circle-check', label: '已结束', tone: 'success' },
  failed: { icon: 'circle-x', label: '失败', tone: 'error' },
  timeout: { icon: 'circle-x', label: '超时', tone: 'error' },
  aborted: { icon: 'circle-slash', label: '已中断', tone: 'neutral' },
  delegated: { icon: 'send', label: '已派出', tone: 'neutral' },
  // 派发不等待（设计 2026-11-26 §6.2）：派出确认是非终态——子 agent 仍在跑
  dispatched: { icon: 'loader', label: '执行中', tone: 'warning' },
};

/** §9.2 两表逐字映射：chain 按 phase（terminal 按 taskStatus 细分） / fallback 按段状态 */
export function entryVisualFor(state: EntryState): EntryVisual {
  if (state.kind === 'fallback') {
    return FALLBACK_VISUAL[state.status];
  }
  if (state.phase !== 'terminal') {
    return CHAIN_VISUAL[state.phase];
  }
  return TERMINAL_VISUAL[state.taskStatus] ?? TERMINAL_UNKNOWN_VISUAL;
}

/**
 * 条目耗时（P3-R3）：LaneStatus 无 startedAt——主取 TaskRow.startedAt →
 * 终态界点（completedAt > acceptedAt > submittedAt，两段式验收的提交也定
 * 格总耗时）；执行中取 now 差值；startedAt 缺（旧链/簿记行）→ null 不显示。
 * P3-R10：终态但三界点全缺（旧库/异常簿记）→ null——若回落 now 会随时间
 * 增长渲染出「越等越久」的已终条目（spec §17：缺数据不显示）。
 */
export function entryElapsedMs(task: TaskRow | undefined, now: number): number | null {
  if (task === undefined || task.startedAt === null) return null;
  const end = task.completedAt ?? task.acceptedAt ?? task.submittedAt;
  if (end !== null) return end - task.startedAt;
  const terminal =
    task.status === 'completed' || task.status === 'cancelled' || task.status === 'failed';
  if (terminal) return null;
  return now - task.startedAt;
}

/**
 * 条目工具次数：live 推送是审计管道累计（更实时）优先；任务行 toolCallsUsed
 * 兜底；双缺 → null（缺数据不显示）。
 */
export function entryToolCount(live: LaneStatus | undefined, task: TaskRow | undefined): number | null {
  return live?.toolCalls ?? task?.toolCallsUsed ?? null;
}

// ===== 呈现 helpers（从 SubAgentEntry 上移——条目与回执行两处共用，杜绝同格式两份漂移）=====

/** 摘要/原因取首个非空行（超宽由 CSS truncate 收口——与旧 chip 结果摘要同纪律） */
export function firstLine(text: string): string | null {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? null;
}

/** 耗时格式（预览 A/B 组定值：「X分 Y秒」，秒补零） */
export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}分 ${String(sec).padStart(2, '0')}秒`;
}

// ===== 回执行模型（设计 2026-11-26-autonomous-leader-continuous-reply §7.3）=====

/**
 * §7.3 定值表：回执行四态 → 状态词/色调/图标。状态词是回执落定时刻的快照
 * （结构化标记携带），不随链实时态改写——回执行的语义是「那次结果如何」。
 * tone/icon 与 §9.2 条目口径同源（EntryTone/EntryIcon 既有值，不新造色）。
 */
const RECEIPT_VISUAL: Record<ReceiptStatus, EntryVisual> = {
  completed: { icon: 'circle-check', label: '已返回', tone: 'success' },
  failed: { icon: 'circle-x', label: '失败', tone: 'error' },
  cancelled: { icon: 'circle-slash', label: '已中断', tone: 'neutral' },
  needs_input: { icon: 'hourglass', label: '待你裁决', tone: 'warning' },
};

/** 回执行一行的展示模型（ReceiptRow 组件的渲染输入——§7.3 定值的单源产出） */
export interface ReceiptRowModel {
  statusWord: string;
  tone: EntryTone;
  icon: EntryIcon;
  summary: string | null;
  elapsedMs: number | null;
}

/**
 * 回执行展示模型（§7.3）：状态词/色调/图标取结构化标记四态定值表；摘要取
 * 任务行标题的首行（没有任务行 → null——派单空窗/归档时如实省略）；耗时
 * 口径同条目（entryElapsedMs：终态界点定格，执行态取 now 差值）。
 */
export function receiptRowModel(status: ReceiptStatus, task: TaskRow | undefined, now: number): ReceiptRowModel {
  const visual = RECEIPT_VISUAL[status];
  return {
    statusWord: visual.label,
    tone: visual.tone,
    icon: visual.icon,
    summary: firstLine(task?.title ?? ''),
    elapsedMs: entryElapsedMs(task, now),
  };
}

/**
 * streamSessionId → taskId 反查表（spec §9.3：派发段只有 subStreamSessionId，
 * 子 agent 消息行的 streamSessionId 就是它，取该行的 taskId——不改 wire 协议）。
 * 不变量：streamSessionId 与 taskId 双非空的行恰为链行（agent 回复行落 dispatch
 * 链 id）——kickoff 用户消息行虽带 taskId 但 streamSessionId 恒 null，不会混入
 * 本表；该不变量是「双非空即链行」快捷判定的安全性前提（类型注释见
 * ipc/types.d.ts ImMessage.taskId）。
 * miss（子 agent 首行还没落库的派单空窗）由消费方按 undefined 走回落；
 * roll 后缀行（'<ssi>#roll<N>'，stream-relay 换行 taskId 继承不丢标）同样入表。
 */
export function buildStreamTaskIdMap(messages: ImMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (m.streamSessionId === null || m.taskId === null) continue;
    map.set(m.streamSessionId, m.taskId);
  }
  return map;
}

/** 消息滚动后缀（stream-relay L579：'<ssi>#roll<N>'，N 从 1 起自增） */
const ROLL_SUFFIX_RE = /^(.+)#roll\d+$/;

/**
 * 本行 streamSessionId 是否带滚动后缀（即「承接行」——被滚动切开后承接后续
 * 输出的新行）。Task 5 评审 Minor ③：判定口径只在 lib 定义一次，气泡侧
 * 不再自备一份正则（二次滚动 `a#roll1#roll2` 同样命中——后缀在最右端）。
 */
export function isRollStreamId(streamSessionId: string): boolean {
  return ROLL_SUFFIX_RE.test(streamSessionId);
}

/**
 * 已滚动的基础 streamSessionId 集（Task 5 旧气泡定格判定键）：行 ssi 带
 * '#roll<N>' 后缀 → 其前缀（被滚动的那一代 ssi）入集。二次滚动时两代前缀
 * 都在集（a#roll1 滚为 a#roll1#roll2 → 'a' 与 'a#roll1' 都视为已滚动）。
 * 无 roll 行 → 空集（普通会话零影响）。
 */
export function collectRolledStreamIds(messages: ImMessage[]): Set<string> {
  const rolled = new Set<string>();
  for (const m of messages) {
    if (m.streamSessionId === null) continue;
    const base = ROLL_SUFFIX_RE.exec(m.streamSessionId)?.[1];
    if (base !== undefined) rolled.add(base);
  }
  return rolled;
}
