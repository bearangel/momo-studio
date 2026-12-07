// electron/src/main/task/lifecycle.ts
//
// 任务生命周期三动作共享模块（看板重构 Task 4）。
//
// 从 ipc.handlers.ts 三个 handler（task:start / task:resume paused 分支 /
// task:cancel）机械搬运的语义单点——IPC handler 与 Task 5 的 move.ts（跨列
// 移动联动）同源消费，杜绝「IPC 一套语义、看板拖拽另一套」的契约漂移。
//
// 语义来源（搬运前注释随迁，行为逐字节不变）：
//   - startTaskAndKickoff = task:start handler（K9/K10）
//   - resumePausedTask    = task:resume handler 的 paused 分支（K7-5）
//   - cancelTask          = task:cancel handler
//   - abortTaskExecution  = 原 ipc.handlers.ts 私有 abortTaskExecutionIfAny
//     （Task 7 铺路：拆为可独立调用的单任务 abort——只中止运行时流，不携带
//     transition；cancelTask = 先 transition 再调它）
// v2 写路径白名单（T15 复核 B5，Task 18 确认）：transitionTaskStatus 在本文件
// 唯一调用点是 resumePausedTask（K7-5——paused→in_progress 恢复边，搬运语义
// 单源）。新增任务状态写入一律走 lifecycle-runs 服务函数，不得在本文件追加直调。
import { getTask, transitionTaskStatus, type TaskRow } from '../storage/tasks/repo';
import { notifyExecutor, buildKickoffBody } from './executor';
import { failRun, markTaskCancelled } from './lifecycle-runs';
import { startTask, type StartTaskOpts, type StartTaskResult } from './starter';
import { assertTaskReceptionAvailable } from './reception';
import { captureTaskScanBaseline } from '../journal/baseline';
import { abortTasksBySessionEverywhere } from '../agent/runtime-registry';
import { notifyTaskUserAction, type TaskUserAction } from '../agent/router-service';
import { abortTaskStreamByLane } from '../agent/session-lane';
import { sendUserMessage, broadcastSessionListChanged } from '../im/session-service';

export type { StartTaskOpts, StartTaskResult } from './starter';

/**
 * K7-4 + v2.3 精确中止（spec §6）：任务转 paused / cancelled 时联动中断 agent 执行。
 * 优先按 taskId 反查车道流精确 abort——同会话 dispatch 子流（未注册车道）
 * 与其他任务的流不受影响；车道无记录（两回合空档 / session_queued / 已暂停后
 * 再取消 / 旧数据）回退按 executionSessionId 广播（原 K7-4 语义兜底）——
 * 广播携带 taskId 做旁系隔离（2026-11-05，R1 相邻发现收口）：他链在途
 * dispatch 流豁免，本任务自有流与无链认领流照杀。
 *
 * Task 7 铺路：只 abort 运行时流，不携带任何 transition——调用方自行决定
 * 状态迁移（cancelTask = transition cancelled 后调它）。
 *
 * 任务级用户取消/暂停联动（W4 残留缺口）：全部调用方（cancelTask /
 * task:transition paused/cancelled 分支 / taskGroup:archive 级联）都先 transition
 * 再调本函数，故行状态在中止时已是权威终值——据此通知 RouterService 把该任务
 * 名下在途 dispatch 链以真实原因落终态（否则 233 秒后被 sweepDead 误判成心跳
 * 超时）。系统级暂停不经本函数（conflict-executor 只 transition），不会误挂
 * 「用户暂停」语义；无链任务经 registry 查空自然 no-op。
 */
export function abortTaskExecution(taskId: string): void {
  if (!abortTaskStreamByLane(taskId)) {
    const row = getTask(taskId);
    if (row?.executionSessionId) {
      abortTasksBySessionEverywhere(row.executionSessionId, taskId);
    }
  }
  settleDispatchChainOnUserAction(taskId);
}

/** 行状态（权威）→ 用户动作推导：cancelled/paused 之外的状态不联动（诚实措辞前提） */
function settleDispatchChainOnUserAction(taskId: string): void {
  const status = getTask(taskId)?.status;
  if (status !== 'cancelled' && status !== 'paused') return;
  notifyTaskUserAction(taskId, status as TaskUserAction);
}

/**
 * 启动任务并注入 kickoff（= 原 task:start handler 主体，K9 全语义）。
 *
 * K9：手动启动与 executor 自动放行等价——startTask 只建会话/转状态，
 * kickoff 消息注入才是驱动 agent 开始执行的指令（旧实现漏了这半步，
 * 手动启动后新会话空转无任何执行）。启动前快照区分「新启动」与
 * 「幂等返回」：仅新启动注入，重复点击不重复驱动。
 *
 * kickoff 失败 = 无执行驱动（半启动状态不可恢复）——与 executor
 * failQuietly 同语义转 failed，错误信息透出给 UI。
 *
 * 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3 生效层，R20）：接待者所属插件在本工作空间
 * 已停用 → 在 startTask 之前拒绝（任务留在原状态、零副作用）；executor 对同一类行是原地等待。
 */
export async function startTaskAndKickoff(
  id: string,
  opts?: StartTaskOpts,
): Promise<StartTaskResult> {
  const before = getTask(id);
  // M3.3 派发闸：存在未完成依赖 → 拒绝启动（task:start IPC 与 move→active 双入口
  // 同闸；blocked 为 getTask 派生态，与 executor peek 的 SQL NOT EXISTS 同口径）
  if (before?.blocked) {
    throw new Error(
      `任务存在未完成依赖（${before.blockedBy?.join('、') ?? ''}），依赖完成前不可启动`,
    );
  }
  // 接待者（指派成员 / 目标团队队长 / 目标会话队长）所属插件在本工作空间已停用 → 改状态之前拒绝
  assertTaskReceptionAvailable(before, '启动');
  const result = await startTask(id, opts);
  // K10：新建执行会话 → 通知 renderer 刷新会话列表（停留 IM 视图可见）
  if (result.createdNewRoom) broadcastSessionListChanged();
  const newlyStarted =
    before != null && before.status !== 'in_progress' && result.task.executionSessionId != null;
  if (newlyStarted) {
    try {
      await sendUserMessage({
        sessionId: result.executionSessionId,
        body: buildKickoffBody(result.task),
        mentionedInstanceIds: result.task.assigneeAgentId
          ? [result.task.assigneeAgentId]
          : undefined,
        systemKickoff: true,
      });
    } catch (err) {
      // kickoff 失败 = 无执行驱动（半启动状态不可恢复）——与 executor
      // failQuietly 同语义：failRun（run failed + 任务 failed，errorMessage
      // 透出给 UI；§9.3 行5 收敛，Task 15）
      const reason = err instanceof Error ? err.message : String(err);
      try {
        failRun(id, `kickoff 注入失败: ${reason}`);
      } catch {
        // 并发改态——终态以先到者为准
      }
      throw err;
    }
  }
  notifyExecutor();
  return result;
}

/**
 * 恢复 paused 任务（= 原 task:resume handler 的 paused 分支，K7-5 逐字节保持）：
 * transition paused→in_progress + kickoff 重注入执行会话 + broadcast/notify。
 */
export async function resumePausedTask(id: string): Promise<TaskRow> {
  // 插件总闸（spec 2026-12-05-plugin-master-switch-agents §3.3 生效层，R20）：接待者所属插件在本工作空间
  // 已停用 → transition 之前拒绝，任务留在 paused。任务行不存在时闸不抛，照旧是下方既有的报错
  assertTaskReceptionAvailable(getTask(id), '恢复');
  // K7-5 既有行为逐字节保持：transition + kickoff 重注入
  const row = transitionTaskStatus(id, 'in_progress');
  // paused→in_progress 补基线捕获（未入账误归因根治，2026-09-29）：幂等守卫下
  // 首次 startTask 已建基线则 no-op；仅防「首次启动早于本功能上线的 paused
  // 任务 resume」漏网（此时任务已暂停多时，补建的是当前瞬时基线，best-effort）。
  // 必须先于下方 kickoff 重注入——agent 恢复执行后的写入会污染基线。捕获失败
  // 内部 warn 不抛，不阻塞恢复。
  await captureTaskScanBaseline(row.workspaceId, id);
  if (row.executionSessionId) {
    await sendUserMessage({
      sessionId: row.executionSessionId,
      body: buildKickoffBody(row),
      mentionedInstanceIds: row.assigneeAgentId ? [row.assigneeAgentId] : undefined,
      systemKickoff: true,
    });
  }
  notifyExecutor();
  return row;
}

/**
 * 取消任务（= 原 task:cancel handler 主体）：
 * markTaskCancelled（§9.3 行10 状态面单点：有活动 run → cancelActiveRun，
 * 无 run 排队行投影 cancelled；挂起人工请求联动 cancelled——repo 现有
 * cancelPendingByTask API 语义「任务取消即全部请求失效」，含 acceptance，
 * 不另造 superseded 通路）→ 联动中止运行时执行 → broadcast/notify。
 */
export async function cancelTask(id: string): Promise<void> {
  markTaskCancelled(id);
  abortTaskExecution(id);
  notifyExecutor();
}
