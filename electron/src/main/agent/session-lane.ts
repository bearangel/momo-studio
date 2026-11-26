// electron/src/main/agent/session-lane.ts
//
// 会话执行车道（v2.3 spec §4）——同一会话同一时刻至多一条顶层活跃流。
//
// 设计要点：
//   - 内存态 Map<sessionId, LaneEntry>：routeUserChat 派发顶层流时注册，
//     AgentRunner 流收尾时清除（按 streamSessionId 匹配，防迟到收尾误清）
//   - 占道判定双层：内存活跃流 ∪ 该会话 in_progress 任务行（DB 兜底——
//     重启后内存为空，孤儿 in_progress 行继续占道防插队，spec §4.2）
//   - 精确中止（K7-3 修复）：按 taskId 反查流 id 走 abortStreamBySessionId，
//     不再按 executionSessionId 广播——同会话 dispatch 子流不被误杀
//   - 同步占道标记（autonomous-leader D20 / INV-2）：dispatchChatTask 派发前先
//     占道（按 (sessionId, assignmentId) 计，只挡本 agent），registerLane 时清除
//     并唤醒等待方——堵住「registerLane 后置于 executeTask resolve」造成的
//     两个入口前后脚各开一个回合的窗口
//   - 独立模块不 import runtime-registry / agent-runner（避免环）：
//     registry 与 runner 都 import 本模块
import { listTasks } from '../storage/tasks/repo';
import { abortStreamBySessionId } from './stream-relay';
import { logger } from '../logger';

/** 车道条目：会话 → 活跃顶层流 */
export interface LaneEntry {
  /** kickoff 来源任务 id；用户手输派发的流为 null */
  taskId: string | null;
  streamSessionId: string;
  assignmentId: string;
}

const lane = new Map<string, LaneEntry>();

/**
 * 注册（upsert）车道条目。
 * kickoff=true 时无条件覆盖——executor 已保证放行前车道空闲，覆盖仅发生在
 * 「手输流恰好先注册」的极窄竞态窗口，退化并行 + warn（spec §7）。
 * 末尾三件事（同步占道 D20）：清 entry.assignmentId 的占道标记、唤醒该
 * (sessionId, assignmentId) 的等待方、依次通知监听方——监听方抛错只记日志，
 * 不影响登记。
 */
export function registerLane(
  sessionId: string,
  entry: LaneEntry,
  opts?: { kickoff?: boolean },
): void {
  const prev = lane.get(sessionId);
  if (prev && opts?.kickoff && prev.streamSessionId !== entry.streamSessionId) {
    logger.warn('kickoff 到达时车道被占（手输流竞态窗口），覆盖注册退化为并行', {
      sessionId,
      prevStreamSessionId: prev.streamSessionId,
    });
  }
  lane.set(sessionId, entry);
  clearClaim(sessionId, entry.assignmentId);
  wakeWaiters(sessionId, entry.assignmentId);
  notifyListeners(sessionId, entry);
}

/** 清除车道——仅当当前条目的 streamSessionId 匹配（防迟到收尾清掉新注册） */
export function clearLaneIfMatch(sessionId: string, streamSessionId: string): void {
  const cur = lane.get(sessionId);
  if (cur && cur.streamSessionId === streamSessionId) {
    lane.delete(sessionId);
  }
}

/** 查询车道条目（steer 分流目标判定用） */
export function getLane(sessionId: string): LaneEntry | null {
  return lane.get(sessionId) ?? null;
}

/** 占道判定：内存活跃流 ∪ DB in_progress 兜底（spec §4.2） */
export function isLaneOccupied(sessionId: string): boolean {
  if (lane.has(sessionId)) return true;
  return listTasks({ executionSessionId: sessionId, status: 'in_progress', limit: 1 }).length > 0;
}

/**
 * K7-3 精确中止（spec §6）：按 taskId 反查车道流并 abort。
 * 返回是否命中（未命中时调用方回退按 executionSessionId 广播）。
 * dispatch 子流不经 routeDispatch 注册车道——天然不受影响。
 */
export function abortTaskStreamByLane(taskId: string): boolean {
  for (const entry of lane.values()) {
    if (entry.taskId === taskId) {
      return abortStreamBySessionId(entry.streamSessionId);
    }
  }
  return false;
}

// ═══ 同步占道（autonomous-leader D20 / INV-2）═══
// 占道标记按 (sessionId, assignmentId) 存，值是只属于这一次占道的令牌——
// 释放按令牌比对，迟到的释放不能清掉别人后来登记的占道。占用只按主 agent 计：
// 别的 agent 的车道条目或占道标记都不挡（@ 其他成员照旧并行派发）。

/** 占道标记：sessionId → assignmentId → 本次占道令牌 */
const claims = new Map<string, Map<string, object>>();
/** 等待方：sessionId → assignmentId → resolve 回调集合（只等本 agent 的事件） */
const waiters = new Map<string, Map<string, Set<() => void>>>();
/** 车道登记完成监听方（Task 5 投递 / 叫起订阅） */
const laneListeners = new Set<(sessionId: string, entry: LaneEntry) => void>();

/** 本 agent 在该会话上有在途派发或已登记的回合，占不到车道时由 dispatchChatTask 抛出 */
export class LaneBusyError extends Error {
  readonly sessionId: string;
  readonly assignmentId: string;

  constructor(sessionId: string, assignmentId: string) {
    super(`会话车道被本 agent 占用（sessionId=${sessionId}, assignmentId=${assignmentId}）`);
    this.name = 'LaneBusyError';
    this.sessionId = sessionId;
    this.assignmentId = assignmentId;
  }
}

/** 本 agent 的车道条目或占道标记在场 → null；否则登记占道并返回释放函数 */
export function tryClaimLane(sessionId: string, assignmentId: string): (() => void) | null {
  if (lane.get(sessionId)?.assignmentId === assignmentId) return null;
  if (hasLaneClaim(sessionId, assignmentId)) return null;
  const token: object = {};
  let byAssignment = claims.get(sessionId);
  if (!byAssignment) {
    byAssignment = new Map();
    claims.set(sessionId, byAssignment);
  }
  byAssignment.set(assignmentId, token);
  return () => releaseClaim(sessionId, assignmentId, token);
}

/** 释放占道（令牌比对——令牌不符即迟到释放，no-op），并唤醒该键的等待方 */
function releaseClaim(sessionId: string, assignmentId: string, token: object): void {
  const byAssignment = claims.get(sessionId);
  if (!byAssignment || byAssignment.get(assignmentId) !== token) return;
  byAssignment.delete(assignmentId);
  if (byAssignment.size === 0) claims.delete(sessionId);
  wakeWaiters(sessionId, assignmentId);
}

/** 清除占道标记（无条件——registerLane 时登记完成，在途占道随之收口） */
function clearClaim(sessionId: string, assignmentId: string): void {
  const byAssignment = claims.get(sessionId);
  if (!byAssignment) return;
  byAssignment.delete(assignmentId);
  if (byAssignment.size === 0) claims.delete(sessionId);
}

/** 本 agent 在该会话上是否有在途派发（占道标记在场） */
export function hasLaneClaim(sessionId: string, assignmentId: string): boolean {
  return claims.get(sessionId)?.has(assignmentId) ?? false;
}

/** 唤醒该 (sessionId, assignmentId) 的全部等待方（等待方集合取走即清，不重复唤醒） */
function wakeWaiters(sessionId: string, assignmentId: string): void {
  const byAssignment = waiters.get(sessionId);
  const set = byAssignment?.get(assignmentId);
  if (!byAssignment || !set) return;
  byAssignment.delete(assignmentId);
  if (byAssignment.size === 0) waiters.delete(sessionId);
  for (const resolve of set) resolve();
}

/** 等到本 agent 在该会话的车道完成登记，或占道被释放 */
export function whenLaneRegistered(sessionId: string, assignmentId: string): Promise<void> {
  // 本 agent 的车道条目已在场 → 立即完成（等一个已经发生的事件只会白等）
  if (lane.get(sessionId)?.assignmentId === assignmentId) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let byAssignment = waiters.get(sessionId);
    if (!byAssignment) {
      byAssignment = new Map();
      waiters.set(sessionId, byAssignment);
    }
    let set = byAssignment.get(assignmentId);
    if (!set) {
      set = new Set();
      byAssignment.set(assignmentId, set);
    }
    set.add(resolve);
  });
}

/** 车道登记完成的监听；返回退订函数 */
export function onLaneRegistered(
  listener: (sessionId: string, entry: LaneEntry) => void,
): () => void {
  laneListeners.add(listener);
  return () => {
    laneListeners.delete(listener);
  };
}

/** 依次通知监听方；抛错只记日志，不影响登记 */
function notifyListeners(sessionId: string, entry: LaneEntry): void {
  for (const listener of laneListeners) {
    try {
      listener(sessionId, entry);
    } catch (err) {
      logger.warn('车道登记监听方抛错（已忽略，不影响登记）', {
        sessionId,
        streamSessionId: entry.streamSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 测试用：清空车道 */
export function __clearLaneForTest(): void {
  lane.clear();
  // 占道标记与监听方一并清空；等待方直接丢弃（不 resolve）——
  // 否则前一个用例的残留占道会把同文件后面的用例挡死
  claims.clear();
  waiters.clear();
  laneListeners.clear();
}
