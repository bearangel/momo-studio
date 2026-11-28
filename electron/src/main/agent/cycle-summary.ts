// electron/src/main/agent/cycle-summary.ts
//
// 对话周期模型 C2 Task 4：汇总卡数据层（spec §6「汇总卡生成」/ §8.4）。
// 汇总卡 = messages 表原生承载（与周期锚点同法，零新表零新列）：
//   sender='system'、event_type='cycle_summary'、taskId=NULL、
//   body=JSON {cycleNo, variant, verdicts[], conclusion, questionBundleRef?}
//
// 职责三件：
//   1. buildCycleVerdicts：逐链周期终态裁决——verdicts 四值
//      （accepted / rejected / escalated / interrupted。前三值 = spec §6.1
//      三态模型的默认判定序；interrupted 为 P2 停止切片（2026-11-25）第四值：
//      endCycle('user') 停止时未收口链的裁决，判定序独立见
//      buildUserStopCycleVerdicts 头注释）。默认真相源优先序：
//      任务行 completed（lifecycle accept 记录）＞ escalationRegistry（本周期
//      登记，按 cycleNo 过滤）＞ 任务行 failed/cancelled（负面终态归 rejected）
//      ＞ 任务行 assigned（链已 done = 打回返工）＞ 过渡态兜底 escalated
//   2. insertCycleSummary：闭合即产卡（endCycle 各 reason 分支在锚点 closed
//      前调用——汇总卡是闭合的组成部）。幂等：同周期已有 summary 行 no-op
//      （endCycle 崩溃重入 / 二次调用不重复产卡、不清写首卡）
//   3. getCycleSummary：读侧（测试与 C3 渲染层消费），载荷损坏 → null
//
// questionBundleRef（问题包引用）：本周期存在升级链时置为锚点行 rowid——
// 与周期内问题卡 payloadJson.cycleRef.anchorRowId 同键（Task 4 问题包锚点
// 引用），C3 聚合渲染按此对账「多张卡同锚点引用」。
//
// 消费边界备查：本模块只活在主进程（endCycle / RouterService 调用面）；
// escalationRegistry 是主进程内存态，子进程侧不可见（问题卡锚点引用因此
// 走 DB 载荷而非内存登记，见 task-tools.ts 周期语境注释）。
import { getDb } from '../storage/db';
import { insertMessage } from '../storage/messages/repo';
import { getTask } from '../storage/tasks/repo';
import { listRuns } from '../storage/tasks/runs-repo';
import { logger } from '../logger';
import { cycleTaskIds, pushCycleRow } from './cycle-state';
import { listCycleEscalations } from './cycle-guard';

/** 汇总卡变体：normal=自然闭合（空闲边沿）/ user_ended=用户停止（P2 语义）/ timeout=硬超时——
 * 现行闭合路径三值；guard=升级闭合（守卫已随 Task 7 退役，仅为历史卡读侧兼容保留） */
export type CycleSummaryVariant = 'normal' | 'user_ended' | 'timeout' | 'guard';

/** 逐链周期终态（spec §6.1 三态 + P2 停止第四值 interrupted——user 停止时未收口链） */
export interface CycleVerdict {
  taskId: string;
  outcome: 'accepted' | 'rejected' | 'escalated' | 'interrupted';
  note: string;
}

/** 汇总卡 body JSON 载荷形状（读侧解析的单一契约） */
export interface CycleSummaryBody {
  cycleNo: number;
  variant: CycleSummaryVariant;
  verdicts: CycleVerdict[];
  conclusion: string;
  /** 本周期有升级链时 = 锚点行 rowid（问题包对账键；无升级链缺省） */
  questionBundleRef?: number;
}

/** insertCycleSummary 返回：inserted=本次产卡；exists=幂等 no-op（同周期已有卡）；
 * failed=落库失败（fail-soft 留痕——锚点闭合仍是周期终态权威信号） */
export interface CycleSummaryInsertOutcome {
  status: 'inserted' | 'exists' | 'failed';
}

/** buildCycleVerdicts 可选参（P2 停止切片）：userStop = 按「user = 停止」判定序裁决 */
export interface BuildCycleVerdictsOpts {
  userStop?: boolean;
}

/** failed 链的 rejected note（默认 / userStop 两判定序共用——真实失败终局保留） */
function failedNote(errorMessage: string | null): string {
  return `任务失败：${errorMessage ?? '未记录原因'}`;
}

/**
 * assigned 链的 rejected 打回 verdict（两判定序共用）：返工理由取末次
 * rejected run 的 reject_reason，缺记录时如实标注（错误路径不吞状态）。
 */
function assignedRejectVerdict(taskId: string): CycleVerdict {
  const rejectReason = listRuns(taskId)
    .filter((r) => r.status === 'rejected' && r.rejectReason !== null)
    .at(-1)?.rejectReason;
  return {
    taskId,
    outcome: 'rejected',
    note: rejectReason !== undefined ? `打回返工：${rejectReason}` : '打回返工（未见打回理由记录）',
  };
}

/**
 * userStop 判定序（P2-R2 裁定，先命中先判；与默认模式的差异仅在后四桶）：
 *   1. 任务行 completed → accepted（已验收保留——验收是真实终局，不随停止改写）
 *   2. 任务行 failed → rejected（真实失败终局早于停止发生——误记「已中断」会
 *      抹掉真实历史，故保留 rejected 而非并入 interrupted 桶）
 *   3. 任务行 assigned → rejected 打回返工（已打回保留原结论——同上理由）
 *   4. 其余全部 → interrupted「已中断（用户停止）」：cancelled / paused /
 *      waiting_human / submitted / in_progress / 无任务行 / 已登记 escalation
 *      的链（问题已随停止关闭，不再记 escalated——停止不升级）
 */
function buildUserStopCycleVerdicts(sessionId: string, cycleNo: number): CycleVerdict[] {
  const verdicts: CycleVerdict[] = [];
  for (const taskId of cycleTaskIds(sessionId, cycleNo)) {
    const task = getTask(taskId);
    if (task?.status === 'completed') {
      verdicts.push({ taskId, outcome: 'accepted', note: '验收通过' });
      continue;
    }
    if (task?.status === 'failed') {
      verdicts.push({ taskId, outcome: 'rejected', note: failedNote(task.errorMessage) });
      continue;
    }
    if (task?.status === 'assigned') {
      verdicts.push(assignedRejectVerdict(taskId));
      continue;
    }
    verdicts.push({ taskId, outcome: 'interrupted', note: '已中断（用户停止）' });
  }
  return verdicts;
}

/**
 * 逐链裁决周期终态（verdicts 数据源）。默认判定序（先命中先判——不传 opts
 * 时逐位与 P2 前一致，回归方向锁）：
 *   1. 任务行 completed → accepted（lifecycle accept 记录——验收是最终真相，
 *      早于升级登记：队长升级后又完成验收的链按实际验收记）
 *   2. escalationRegistry（本周期登记，cycleNo 过滤）→ escalated
 *   3. 任务行 failed → rejected（errorMessage 入 note）
 *   4. 任务行 cancelled → rejected（链已取消，周期三态无 cancelled 桶）
 *   5. 任务行 assigned（链已 done/cancelled 而任务回 assigned）→ rejected
 *      （打回返工——返工理由取末次 rejected run 的 reject_reason，缺记录时
 *      如实标注）
 *   6. 其余过渡态（submitted / waiting_human / in_progress 等未收口残态）
 *      → escalated 兜底（周期闭合时未获验收结论——宁升人工不静默吞）
 *
 * userStop 模式（P2 停止切片，endCycle('user') 专用）判定序独立，见
 * buildUserStopCycleVerdicts 头注释。
 */
export function buildCycleVerdicts(
  sessionId: string,
  cycleNo: number,
  opts?: BuildCycleVerdictsOpts,
): CycleVerdict[] {
  if (opts?.userStop === true) {
    return buildUserStopCycleVerdicts(sessionId, cycleNo);
  }
  const escalations = new Map(
    listCycleEscalations(sessionId, cycleNo).map((e) => [e.taskId, e] as const),
  );
  const verdicts: CycleVerdict[] = [];
  for (const taskId of cycleTaskIds(sessionId, cycleNo)) {
    const task = getTask(taskId);
    const escalated = escalations.get(taskId);
    if (task?.status === 'completed') {
      verdicts.push({ taskId, outcome: 'accepted', note: '验收通过' });
      continue;
    }
    if (escalated !== undefined) {
      verdicts.push({ taskId, outcome: 'escalated', note: escalated.note });
      continue;
    }
    if (task?.status === 'failed') {
      verdicts.push({ taskId, outcome: 'rejected', note: failedNote(task.errorMessage) });
      continue;
    }
    if (task?.status === 'cancelled') {
      verdicts.push({ taskId, outcome: 'rejected', note: '任务已取消' });
      continue;
    }
    if (task?.status === 'assigned') {
      verdicts.push(assignedRejectVerdict(taskId));
      continue;
    }
    verdicts.push({ taskId, outcome: 'escalated', note: '周期闭合时未获验收结论，升级人工' });
  }
  return verdicts;
}

/**
 * 按 variant 汇总结论文案（含逐链四值计数）。P2 停止切片：stat 扩四段计数
 * （含「N 已中断」）；user_ended 变体 = 用户停止——文案改「由用户停止」且
 * 删「未决链已升级人工」尾注（停止不升级，未收口链以 interrupted 计数呈现；
 * 历史卡的旧尾注按落库原文渲染，不被本函数重写）。
 */
function buildConclusion(variant: CycleSummaryVariant, cycleNo: number, verdicts: CycleVerdict[]): string {
  const count = (outcome: CycleVerdict['outcome']): number =>
    verdicts.filter((v) => v.outcome === outcome).length;
  const stat = `${verdicts.length} 条链：${count('accepted')} 验收 / ${count('rejected')} 驳回 / ${count('escalated')} 升级人工 / ${count('interrupted')} 已中断`;
  switch (variant) {
    case 'normal':
      return `周期 #${cycleNo} 正常收尾——${stat}。`;
    case 'user_ended':
      return `周期 #${cycleNo} 由用户停止——${stat}。`;
    case 'timeout':
      return `周期 #${cycleNo} 硬超时收尾——${stat}，部分结果聚合。`;
    case 'guard':
      return `周期 #${cycleNo} 升级闭合（守卫连续拦截 3 次）——${stat}。`;
  }
}

/**
 * 落一条周期汇总卡（闭合即产卡）。幂等：同 (sessionId, cycleNo) 已有
 * cycle_summary 行 → exists no-op（不重复产卡、不清写首卡、不重推）。
 * 产卡落库后经 pushCycleRow 推送全行（实时推送契约见 cycle-state 模块头）。
 * 产卡失败不抛（fail-soft，与 endCycle 各步同纪律）→ 返回 failed——锚点闭合
 * 仍是周期终态权威信号，缺卡由 warn 留痕（C3 渲染按锚点行降级呈现）。
 */
export function insertCycleSummary(
  sessionId: string,
  cycleNo: number,
  verdicts: CycleVerdict[],
  variant: CycleSummaryVariant,
): CycleSummaryInsertOutcome {
  const db = getDb();
  try {
    const existing = db
      .prepare(
        `SELECT id FROM messages
         WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_summary'
           AND json_extract(body, '$.cycleNo') = ? LIMIT 1`,
      )
      .get(sessionId, cycleNo) as { id: string } | undefined;
    if (existing) return { status: 'exists' };

    const escalations = listCycleEscalations(sessionId, cycleNo);
    let questionBundleRef: number | undefined;
    if (escalations.length > 0) {
      const anchor = db
        .prepare(
          `SELECT rowid AS rid FROM messages
           WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'
             AND json_extract(body, '$.cycleNo') = ? LIMIT 1`,
        )
        .get(sessionId, cycleNo) as { rid: number } | undefined;
      if (anchor) questionBundleRef = anchor.rid;
    }

    const body: CycleSummaryBody = {
      cycleNo,
      variant,
      verdicts,
      conclusion: buildConclusion(variant, cycleNo, verdicts),
      ...(questionBundleRef !== undefined ? { questionBundleRef } : {}),
    };
    const row = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'cycle_summary',
      body: JSON.stringify(body),
    });
    // 实时推送契约（cycle-state 模块头同款）：只落库不推送时，live 打开的
    // 会话永远收不到汇总卡——产卡即推送全行；幂等 exists 分支在上方提前
    // return，不重推已有卡。
    pushCycleRow(row);
    return { status: 'inserted' };
  } catch (err) {
    logger.warn('周期汇总卡落库失败（不影响闭合——锚点行为终态权威信号）', {
      sessionId,
      cycleNo,
      variant,
      error: err instanceof Error ? err.message : String(err),
    });
    return { status: 'failed' };
  }
}

/**
 * 读取周期汇总卡载荷（读侧单一契约）。行不存在 / 载荷损坏 → null
 * （消费方按无卡降级，不抛——与 hasOpenCycle 同纪律）。损坏判定含 verdicts
 * 逐条校验：taskId/note 为字符串、outcome 属四值枚举（accepted / rejected /
 * escalated / interrupted——P2 停止切片扩第四值，历史三值卡照旧通过）——部分
 * 损坏整卡判废，不做条目过滤（过滤会从残缺数据里捏造「看似合法」的卡，
 * 宁降级不造假）。
 */
export function getCycleSummary(sessionId: string, cycleNo: number): CycleSummaryBody | null {
  let raw: unknown;
  try {
    raw = getDb()
      .prepare(
        `SELECT body FROM messages
         WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_summary'
           AND json_extract(body, '$.cycleNo') = ? LIMIT 1`,
      )
      .get(sessionId, cycleNo);
  } catch {
    return null;
  }
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse((raw as { body: string }).body);
  } catch {
    logger.warn('周期汇总卡载荷解析失败，按无卡处理', { sessionId, cycleNo });
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const r = parsed as Record<string, unknown>;
  const variants: CycleSummaryVariant[] = ['normal', 'user_ended', 'timeout', 'guard'];
  if (typeof r.cycleNo !== 'number' || !variants.includes(r.variant as CycleSummaryVariant)) {
    return null;
  }
  if (!Array.isArray(r.verdicts) || typeof r.conclusion !== 'string') return null;
  const outcomes: CycleVerdict['outcome'][] = ['accepted', 'rejected', 'escalated', 'interrupted'];
  const verdictsOk = (r.verdicts as unknown[]).every((v) => {
    if (typeof v !== 'object' || v === null) return false;
    const e = v as Record<string, unknown>;
    return (
      typeof e.taskId === 'string' &&
      outcomes.includes(e.outcome as CycleVerdict['outcome']) &&
      typeof e.note === 'string'
    );
  });
  if (!verdictsOk) {
    logger.warn('周期汇总卡 verdicts 载荷损坏，按无卡处理', { sessionId, cycleNo });
    return null;
  }
  return {
    cycleNo: r.cycleNo,
    variant: r.variant as CycleSummaryVariant,
    verdicts: r.verdicts as CycleVerdict[],
    conclusion: r.conclusion,
    ...(typeof r.questionBundleRef === 'number' ? { questionBundleRef: r.questionBundleRef } : {}),
  };
}
