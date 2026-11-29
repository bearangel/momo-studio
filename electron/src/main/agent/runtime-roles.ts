// electron/src/main/agent/runtime-roles.ts
//
// 运行时角色判定与各角色的协作机制工具集（P2：协作机制按角色注入，计划 Task 1，
// 设计 docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md §5.3 / §7 锁 13）。
//
// 设计要点：
//   - 三种角色可叠加：队长（会话里有成员且它是 leader）/ 子 agent（本轮带派发上下文）/
//     执行者（本会话挂着一条在跑的看板任务）
//   - resolveRuntimeRoles 是纯函数：不做任何 I/O，判定全靠入参；本模块唯一的读库
//     函数是执行者探针 hasActiveBoardTask，由调用方（Task 2 的 runChatLoop）先做再传入
//   - MECHANISM_TOOLS_BY_ROLE 逐字照计划 Global Constraints 的「角色 → 工具」表写死；
//     Task 5 落目录分层后会加一条「表内名字 ⊆ MECHANISM_TOOL_NAMES」的回归锁
//   - complete_task（submit_task 的废弃别名）不在任何角色的表里——对任何角色都不可见，
//     执行体保留为别名一个版本周期
//   - mechanismToolsFor 并集顺序稳定：先按角色序 leader → sub_agent → executor，
//     再按各表内顺序，去重——同一角色组合在任何一轮都得到同一个数组
import { listTasks } from '../storage/tasks/repo';
import { getActiveRun } from '../storage/tasks/runs-repo';
import { isTerminal } from '../storage/tasks/state-machine';

export type RuntimeRole = 'leader' | 'sub_agent' | 'executor';

export type RuntimeRoles = ReadonlySet<RuntimeRole>;

/**
 * 协作机制工具全名清单（P2 Task 2 局部常量；Task 5 迁至工具目录叶子模块并加锁）。
 * 五个工具恒进启动白名单（注入即授权——与 dispatch:* / 编排工具同一先例），
 * spawn-helpers 的恒注入与 buildRuntimeContext 的启动可见面剔除都读本名单，
 * 不各写一份。complete_task（submit_task 的废弃别名）恒注入执行体保留一个
 * 版本周期，但不在任何角色的可见面表里——对任何角色都不可见。
 */
export const MECHANISM_TOOL_NAMES: readonly string[] = [
  'submit_task',
  'fail_task',
  'request_human',
  'complete_task',
  'request_adjudication',
];

/** 角色规范序：resolveRuntimeRoles 的集合展开序与 mechanismToolsFor 的并集序都按它 */
const ROLE_ORDER: readonly RuntimeRole[] = ['leader', 'sub_agent', 'executor'];

/**
 * 判定本轮运行时角色（纯函数）。入参三个布尔（读库探针由调用方先做）：
 *   - dispatchContext：本轮带派发上下文（Task 2 接线时 = config.chainTaskId !== undefined）
 *   - hasSessionSubs：当前会话有成员且本 agent 是 leader（既有 getSessionDispatchScope 非空）
 *   - executorTaskActive：本会话挂着一条在跑的看板任务（hasActiveBoardTask 的结果）
 */
export function resolveRuntimeRoles(input: {
  dispatchContext: boolean;
  hasSessionSubs: boolean;
  executorTaskActive: boolean;
}): RuntimeRoles {
  // 各角色的判定入参一览——展开序由 ROLE_ORDER 单点决定（与 mechanismToolsFor 同源，不分叉）
  const flagByRole: Record<RuntimeRole, boolean> = {
    leader: input.hasSessionSubs,
    sub_agent: input.dispatchContext,
    executor: input.executorTaskActive,
  };
  const roles = new Set<RuntimeRole>();
  for (const role of ROLE_ORDER) {
    if (flagByRole[role]) roles.add(role);
  }
  return roles;
}

/**
 * 角色 → 机制工具对照表（逐字照计划 Global Constraints；本任务写死，Task 5 收口）。
 */
export const MECHANISM_TOOLS_BY_ROLE: Record<RuntimeRole, readonly string[]> = {
  leader: ['request_human'],
  sub_agent: ['request_adjudication', 'fail_task'],
  executor: ['submit_task', 'fail_task', 'request_human'],
};

/** 角色集合 → 机制工具并集（顺序稳定：角色序 → 表内序，去重） */
export function mechanismToolsFor(roles: RuntimeRoles): string[] {
  const out: string[] = [];
  for (const role of ROLE_ORDER) {
    if (!roles.has(role)) continue;
    for (const tool of MECHANISM_TOOLS_BY_ROLE[role]) {
      if (!out.includes(tool)) out.push(tool);
    }
  }
  return out;
}

/**
 * 本会话是否挂着一条「在跑」的看板任务（执行者角色的读库探针，只读）：
 * tasks.execution_session_id = ?、非终态（isTerminal）、origin <> 'dispatch'
 * （派发链不是看板任务）、其活动 run（getActiveRun）状态 ∈ {running, waiting_human}
 * ——submitted 不算：已交回待验收，同一会话的后续回合不再有提交 / 提问工具
 * （计划 Review Focus 2）。归档行不排除（archived: 'all'）——执行者判定只看
 * 上述四个条件，不叠列表默认的归档过滤。
 */
export function hasActiveBoardTask(sessionId: string): boolean {
  // 空串守卫：listTasks 对 executionSessionId 做真值判断，空串等于不过滤（跨会话泄漏）
  // ——与同类探针 getSessionDispatchScope 的空 id 守卫同一先例
  if (!sessionId) return false;
  // 库不可用 / 表缺失（如测试空库）——保守视为无在跑任务，不阻塞 chat loop
  //（与同类探针 getSessionDispatchScope 的 catch 容错同一先例）
  try {
    const candidates = listTasks({
      executionSessionId: sessionId,
      excludeOrigin: 'dispatch',
      archived: 'all',
    });
    for (const task of candidates) {
      if (isTerminal(task.status)) continue;
      const run = getActiveRun(task.id);
      if (run && (run.status === 'running' || run.status === 'waiting_human')) return true;
    }
    return false;
  } catch {
    return false;
  }
}
