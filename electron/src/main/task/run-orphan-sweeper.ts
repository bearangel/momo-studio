// electron/src/main/task/run-orphan-sweeper.ts
//
// run 悬挂根治 sweeper（P2 Task 5 Failsafe，计划 2026-11-22-dispatch-scheduling-p2）。
// 纯函数 sweepRunOrphans(now?)——interval 注册点在 human.ipc.handlers.ts（60s，
// 与 sweepHumanTimeouts 同款 + unref），本模块不自起定时器（时刻经入参注入）。
//
// 两类悬挂形态（诊断实录 ba995fa8：manual_action 答复唤醒队长而非子链 → run
// resume 后无驱动者 → 永久 running）：
//   ① run 孤儿：task_runs.status='running' 且任务 origin='dispatch' 且无 pending
//      人工请求 且 started_at 距今 >15min（run 级静默判据）且 silence 窗口内该
//      任务无新鲜 message_events（活性交叉——健康长回合持续落流式事件即豁免，
//      误判方向安全：漏收不误杀）且 dispatchRegistry 链心跳停滞（终审 I-2——
//      心跳新鲜（距今 <3×60s，与 sweepDead 同参）说明子 agent 仍在定时上报，
//      事件停滞可能只是长思考无输出，本轮不收）→ interruptRunForRestart
//      （run failed/outcome=interrupted；任务保持 in_progress 可续派）+ 队长会话
//      里程碑提示 followup 续派
//   ② 裁决等待超时：task_runs.status='waiting_human' 且 dispatch 且无 pending
//      人工请求（裁决路由不建 human_requests 行——队长不是 human）且进入等待
//      超 30min（起点判据 = run.updated_at：由 enterWaitingHuman 的 updateRun
//      落定，waiting 态下无其他写入方）→ PM 再催【需裁决·超时提醒】+ 用户顶层
//      里程碑兜底。同任务同轮只催一次（messages 表 system 行查重——无 deadline
//      周期可依托，重启后也不重复催）
//
// 纪律（照抄 human-timeout-sweeper）：逐行 try/catch 防毒行；paused 是用户
// 权威态零触碰（两扫描的任务侧前置状态天然排除）；里程碑范式 = insertMessage
// 系统行 + pushSessionMessage（P1 insertBootInterruptMilestone 同款——sessionId
// 取 task.sourceSessionId ?? executionSessionId，两空则 warn 跳过）。
import { getDb } from '../storage/db';
import { getTask } from '../storage/tasks/repo';
import { insertMessage } from '../storage/messages/repo';
import { pushSessionMessage } from '../agent/stream-relay';
import { dispatchRegistry, HEARTBEAT_DEAD_THRESHOLD_MS } from '../agent/dispatch-registry';
import { logger } from '../logger';
import { interruptRunForRestart } from './lifecycle-runs';

/** run 孤儿静默阈值：running 且无等待请求且无新鲜流式事件超过此时长判悬挂 */
const ORPHAN_SILENCE_MS = 15 * 60_000;
/** 裁决等待超时阈值：waiting_human 且无等待请求超过此时长触发双通道提醒 */
const ADJUDICATION_TIMEOUT_MS = 30 * 60_000;
/** 孤儿收口的 run 中断理由（reject_reason 落账 + 里程碑正文共用） */
const ORPHAN_REASON = 'run 孤儿扫描：长时间无进展且无等待请求（可续派）';
/** 裁决超时 PM 再催通道的消息前缀（查重依据） */
const ADJUDICATION_REMINDER_PREFIX = '【需裁决·超时提醒】';

/** 悬挂候选行（两扫描共形） */
interface StaleRunRow {
  taskId: string;
  runId: string;
  runNo: number;
}

/** 「无 pending 人工请求」子句——等待语义归 HITL 链/队长裁决，扫描不越权 */
const NO_PENDING_REQUEST = `NOT EXISTS (
  SELECT 1 FROM human_requests h WHERE h.task_id = r.task_id AND h.status = 'pending'
)`;

/**
 * 「silence 窗口内该任务有新鲜流式事件」子句（活性交叉）——健康长回合的 chunk
 * 经 MessageEventBuffer 持续落 message_events（子 agent 流行带 task_id），事件
 * 新鲜即豁免；真孤儿无输出、事件停滞则收口。误判方向安全：漏收（下轮重扫）
 * 不误杀。绑定值与 started_at 判据的 silenceDeadline 同值。
 */
const HAS_FRESH_ACTIVITY = `NOT EXISTS (
  SELECT 1 FROM message_events e
  JOIN messages m ON m.id = e.message_id
  WHERE m.task_id = r.task_id AND e.created_at > ?
)`;

/**
 * 孤儿候选：running + dispatch + 无 pending + started_at 越过静默线 + 事件停滞
 * ∧ 心跳停滞（终审 I-2）——SQL 只判事件面；链心跳交叉在处置前做：registry 里
 * 在途链的 lastHeartbeatAt 新鲜（距今 < HEARTBEAT_DEAD_THRESHOLD_MS，与
 * sweepDead 同参）说明子 agent 进程活着仍在定时上报，事件停滞可能只是长思考
 * 无输出 → 本轮不收（下轮重扫）。链不在 registry（重启后内存清空）或已
 * settled → 无豁免，照常进候选。
 */
function listOrphanRuns(silenceDeadline: number, now: number): StaleRunRow[] {
  return (
    getDb()
      .prepare(
        `SELECT r.task_id AS taskId, r.id AS runId, r.run_no AS runNo
         FROM task_runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'running' AND t.origin = 'dispatch' AND t.status = 'in_progress'
           AND r.started_at <= ? AND ${NO_PENDING_REQUEST} AND ${HAS_FRESH_ACTIVITY}`,
      )
      .all(silenceDeadline, silenceDeadline) as StaleRunRow[]
  ).filter((row) => {
    const chain = dispatchRegistry.get(row.taskId);
    const heartbeatFresh =
      chain !== undefined &&
      chain.status === 'in_flight' &&
      now - chain.lastHeartbeatAt < HEARTBEAT_DEAD_THRESHOLD_MS;
    if (heartbeatFresh) {
      logger.info('run 孤儿扫描跳过：链心跳新鲜（子 agent 仍在定时上报）', {
        taskId: row.taskId,
        runId: row.runId,
      });
      return false;
    }
    return true;
  });
}

function listAdjudicationOverdue(deadline: number): StaleRunRow[] {
  return getDb()
    .prepare(
      `SELECT r.task_id AS taskId, r.id AS runId, r.run_no AS runNo
       FROM task_runs r JOIN tasks t ON t.id = r.task_id
       WHERE r.status = 'waiting_human' AND t.origin = 'dispatch' AND t.status = 'waiting_human'
         AND r.updated_at <= ? AND ${NO_PENDING_REQUEST}`,
    )
    .all(deadline) as StaleRunRow[];
}

/** 队长/用户会话里程碑（P1 里程碑范式：system 行 + 实时推送；失败只 warn） */
function insertStaleMilestone(taskId: string, body: string): void {
  const task = getTask(taskId);
  if (!task) {
    logger.warn('run 悬挂里程碑跳过：任务行不存在', { taskId });
    return;
  }
  const sessionId = task.sourceSessionId ?? task.executionSessionId ?? null;
  if (!sessionId) {
    logger.warn('run 悬挂里程碑跳过：任务无可用会话落点', { taskId });
    return;
  }
  const message = insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'm.room.message',
    body,
    taskId,
  });
  pushSessionMessage(message);
}

/** 裁决超时是否已催过（同任务同轮一次——messages 行查重，跨重启持久） */
function alreadyReminded(taskId: string, runNo: number): boolean {
  const rows = getDb()
    .prepare(
      `SELECT body FROM messages
       WHERE task_id = ? AND sender = 'system' AND body LIKE '${ADJUDICATION_REMINDER_PREFIX}%'`,
    )
    .all(taskId) as Array<{ body: string }>;
  return rows.some((r) => r.body.includes(`（第 ${runNo} 轮）`));
}

/**
 * 扫描两类 run 悬挂并处置。
 * @param now 当前时刻（注入便于测试；生产缺省 Date.now()）
 * @returns interrupted = 本轮孤儿收口数；reminded = 本轮裁决超时实际催促数
 */
export function sweepRunOrphans(now: number = Date.now()): { interrupted: number; reminded: number } {
  let interrupted = 0;
  for (const row of listOrphanRuns(now - ORPHAN_SILENCE_MS, now)) {
    // 逐行 try/catch——单条毒行不得饿死本轮其余候选（状态停留原样，下轮重扫）
    try {
      interruptRunForRestart(row.taskId, ORPHAN_REASON);
      insertStaleMilestone(
        row.taskId,
        `【任务链中断】${ORPHAN_REASON}（taskId=${row.taskId}）——请队长 dispatch_followup 续派`,
      );
      interrupted += 1;
    } catch (err) {
      logger.warn('run 孤儿收口单行失败（跳过继续本轮）', {
        taskId: row.taskId,
        runId: row.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let reminded = 0;
  for (const row of listAdjudicationOverdue(now - ADJUDICATION_TIMEOUT_MS)) {
    try {
      if (alreadyReminded(row.taskId, row.runNo)) continue;
      // 双通道：PM 再催（带 followup 指引）+ 用户顶层兜底（队长失联时用户可介入）
      insertStaleMilestone(
        row.taskId,
        `${ADJUDICATION_REMINDER_PREFIX}任务链 ${row.taskId}（第 ${row.runNo} 轮）等待裁决已超 30 分钟` +
          `——请队长尽快拍板并以 dispatch_followup(${row.taskId}) 下达决定续作`,
      );
      insertStaleMilestone(
        row.taskId,
        `链 ${row.taskId} 等待队长裁决超时（第 ${row.runNo} 轮，已超 30 分钟）` +
          '——队长未响应裁决请求，请用户留意介入（催促队长或在任务卡手动处理）',
      );
      reminded += 1;
    } catch (err) {
      logger.warn('裁决超时提醒单行失败（跳过继续本轮）', {
        taskId: row.taskId,
        runId: row.runId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { interrupted, reminded };
}
