// electron/src/main/agent/runtime-roles.ts
//
// 运行时角色判定与各角色的协作机制工具集（P2：协作机制按角色注入，计划 Task 1，
// 设计 docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md §5.3 / §7 锁 13）。
//
// 设计要点：
//   - 三种角色可叠加：队长（会话里有成员且它是 leader）/ 子 agent（本轮带派发上下文）/
//     执行者（本 agent 指派有一条在跑的看板任务，或未指派时它是执行会话的队长）
//   - resolveRuntimeRoles 是纯函数：不做任何 I/O，判定全靠入参；本模块唯一的读库
//     函数是执行者探针 hasActiveBoardTask，由调用方（Task 2 的 runChatLoop）先做再传入
//   - MECHANISM_TOOLS_BY_ROLE 逐字照计划 Global Constraints 的「角色 → 工具」表写死；
//     「表内名字 ⊆ MECHANISM_TOOL_NAMES」的回归锁在 runtime-roles.test.ts
//   - complete_task（submit_task 的废弃别名）不在任何角色的表里——对任何角色都不可见，
//     执行体保留为别名一个版本周期
//   - mechanismToolsFor 并集顺序稳定：先按角色序 leader → sub_agent → executor，
//     再按各表内顺序，去重——同一角色组合在任何一轮都得到同一个数组
import { getDb } from '../storage/db';
import { listTasks, type TaskRow } from '../storage/tasks/repo';
import { getActiveRun } from '../storage/tasks/runs-repo';
import { isTerminal } from '../storage/tasks/state-machine';
import { listSessionMembers } from '../storage/sessions/repo';

export type RuntimeRole = 'leader' | 'sub_agent' | 'executor';

export type RuntimeRoles = ReadonlySet<RuntimeRole>;

/**
 * 协作机制工具名单——唯一真相源在工具目录的叶子模块 `tools/catalog-entry.ts`
 * （`MECHANISM_TOOL_NAMES`，ReadonlySet；Task 5 自本文件的局部常量迁出）。这里再导出
 * 是为了让既有消费方（启动白名单 / 启动可见面剔除）的 import 路径不变。
 * 与目录层字段（ToolCatalogEntry.tier === 'mechanism'）的关系由 tools-catalog 测试双向锁死。
 */
export { MECHANISM_TOOL_NAMES } from './tools/catalog-entry';

/** 角色规范序：resolveRuntimeRoles 的集合展开序与 mechanismToolsFor 的并集序都按它 */
const ROLE_ORDER: readonly RuntimeRole[] = ['leader', 'sub_agent', 'executor'];

/**
 * 判定本轮运行时角色（纯函数）。入参三个布尔（读库探针由调用方先做）：
 *   - dispatchContext：本轮带派发上下文（Task 2 接线时 = config.chainTaskId !== undefined）
 *   - hasSessionSubs：当前会话有成员且本 agent 是 leader（既有 getSessionDispatchScope 非空）
 *   - executorTaskActive：本 agent 是某条在跑看板任务的执行者（hasActiveBoardTask 的结果）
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
 * 本 agent 是否为某条在跑看板任务的执行者（执行者角色的读库探针，只读）。
 *
 * 执行者判据（P2-R6：会话级收窄为执行者级）——存在任务 T 满足：
 *   T.execution_session_id === sessionId
 *   && !isTerminal(T.status)
 *   && T.origin !== 'dispatch'（派发链不是看板任务）
 *   && getActiveRun(T.id)?.status ∈ {running, waiting_human}
 *   && isExecutorOf(T, agentInstanceId)：
 *        T.assigneeAgentId === agentInstanceId
 *        ||（T.assigneeAgentId == null && 本 agent 是该会话的 leader）
 *
 * 为什么按 agent 收窄（设计 §5.3「这个 runtime 是为执行一条看板任务而启动的」）：
 * 看板任务的执行会话常常是多成员的（新房路径 assignee 即成员并标 leader；团队目标
 * 走团队快照成员）——会话级判定会把被派出的子 agent、与用户聊天的非指派成员都误判
 * 成执行者。依据：startTask 把 assigneeAgentId 加为执行会话成员（新房路径标 leader）；
 * 团队目标任务任务行没有指派人，非 @ 消息只由 is_leader 成员接待执行，故未指派时
 * 以「会话队长」兜底。
 *
 * submitted 不算：已交回待验收，同一会话的后续回合不再有提交 / 提问工具
 * （计划 Review Focus 2）。归档行不排除（archived: 'all'）——执行者判定只看
 * 上述条件，不叠列表默认的归档过滤。
 *
 * 查询顺序：先 listTasks；每条候选先比对 assigneeAgentId（不读库），仅未指派时才查
 * 会话成员表（每调用至多一次）——零候选（库空）直接 false。
 */
export function hasActiveBoardTask(input: { sessionId: string; agentInstanceId?: string }): boolean {
  return findOwnBoardTask(input.sessionId, input.agentInstanceId) !== null;
}

/** 某个机制工具允许调用的角色——由 MECHANISM_TOOLS_BY_ROLE 反转得出（complete_task 是 submit_task 的废弃别名，同角色） */
export function mechanismToolAllowedRoles(tool: string): ReadonlySet<RuntimeRole> {
  const base = tool === 'complete_task' ? 'submit_task' : tool;
  const out = new Set<RuntimeRole>();
  for (const role of ROLE_ORDER) {
    if (MECHANISM_TOOLS_BY_ROLE[role].includes(base)) out.add(role);
  }
  return out;
}

/**
 * 某回合能否调用某机制工具——**可见面与执行体闸共用的唯一判定**（评审 Minor M-5：此前闸的
 * 角色表是第二份手写，只有用例矩阵钉着今日的表）。规则来自角色表，外加一条覆盖：
 * 子 agent 不直连用户——request_human 对带 sub_agent 角色的回合一律不放行，即便同时带执行者角色（P2-R12）。
 */
export function isMechanismToolCallable(tool: string, roles: RuntimeRoles): boolean {
  if (tool === 'request_human' && roles.has('sub_agent')) return false;
  for (const role of mechanismToolAllowedRoles(tool)) {
    if (roles.has(role)) return true;
  }
  return false;
}

/**
 * 本回合向模型展示的机制工具：角色表并集里「可调」的，再减去已关闭的裁决通道
 * （配额续跑轮）。可见即可调、不可见即拒——与 isMechanismToolCallable 同源。
 */
export function visibleMechanismTools(
  roles: RuntimeRoles,
  opts: { adjudicationClosed: boolean },
): string[] {
  return mechanismToolsFor(roles).filter(
    (name) => isMechanismToolCallable(name, roles) && !(opts.adjudicationClosed && name === 'request_adjudication'),
  );
}

/**
 * 本 agent 在该会话里「自己的看板任务」——执行者判据的唯一落点（可见面与代问绑卡共用，一义一名）：
 * 该会话在跑的非派发任务中，指派给本实例、或未指派且本实例是该会话 `is_leader` 成员（团队目标 /
 * 目标会话 / 无指派的任务由队长接待执行；跨节点承接行不写指派人，靠后半句），且活动 run 处于
 * `running` 或 `waiting_human`。多条时取最新创建的一条。空会话 / 身份未知 → null；读库失败 → null
 * （库未初始化静默，其余留痕——理由见下方 catch）。
 */
export function findOwnBoardTask(sessionId: string, agentInstanceId: string | undefined): TaskRow | null {
  // 空守卫先于任何读库：sessionId 空串等于不过滤（跨会话泄漏——与同类探针
  // getSessionDispatchScope 的空 id 守卫同一先例）；agentInstanceId 缺省 / 空串
  // 拿不到「本 runtime 的身份」，指派比对无从做起——两者都保守 null
  if (!sessionId) return null;
  if (!agentInstanceId) return null;
  try {
    const candidates = listTasks({
      executionSessionId: sessionId,
      excludeOrigin: 'dispatch',
      archived: 'all',
    });
    // 会话队长只查一次（多条未指派任务不重复读成员表）
    let leaderChecked = false;
    let isLeader = false;
    let own: TaskRow | null = null;
    for (const task of candidates) {
      if (isTerminal(task.status)) continue;
      const run = getActiveRun(task.id);
      if (!run || (run.status !== 'running' && run.status !== 'waiting_human')) continue;
      // 执行者级判据：先比指派人（纯内存比对），未指派才查会话队长
      const isOwn = task.assigneeAgentId === agentInstanceId;
      if (!isOwn && task.assigneeAgentId == null) {
        if (!leaderChecked) {
          isLeader = isSessionLeader(sessionId, agentInstanceId);
          leaderChecked = true;
        }
      }
      const ownTask = isOwn || (task.assigneeAgentId == null && isLeader);
      if (ownTask && (own === null || task.createdAt > own.createdAt)) own = task;
    }
    return own;
  } catch (err) {
    // 库未初始化（tasks 表不存在）只出现在没跑迁移的测试环境——静默返回 null，
    // 不刷 stderr；生产里迁移先于任何 agent 回合执行，读库失败一律走下面的留痕
    if (!tasksTablePresent()) return null;
    // 读库失败留痕（P2-R9：不再静默吞错）——保守视为无在跑任务、不阻塞 chat
    // loop，但排障需要知道「探针为什么判了 false」。stderr 单行：sessionId /
    // agentInstanceId / 错误消息（先例：runtime-entry 子进程侧变更账本降级留痕）。
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `执行者探针读库失败（保守视为无在跑任务）: sessionId=${sessionId} agentInstanceId=${agentInstanceId} ${message}\n`,
    );
    return null;
  }
}

/**
 * 子 agent 回合的系统提示尾部（派发链摘出任务看板 P2 §5.3；runChatLoop 在本回合带派发
 * 上下文时追加）。交回即完成——子 agent 的交付就是最后一条回复，不调任何提交工具；
 * 拿不定主意回头问主 agent，无法完成报失败。
 * adjudicationClosed = true（配额续跑轮：裁决通道已关闭，见 resume.ts）时不提裁决通道。
 */
export function subAgentRoundHint(adjudicationClosed: boolean): string {
  const head =
    '你正作为子 agent 执行主 agent 派发的一项任务。做完即结束回合——你的最后一条回复就是交回给主 agent 的结果，不需要调用任何提交工具';
  return adjudicationClosed
    ? `${head}；确实无法完成时用 fail_task 说明原因。`
    : `${head}。拿不定主意时用 request_adjudication 把问题呈报主 agent；确实无法完成时用 fail_task 说明原因。`;
}

/** tasks 表是否存在（sqlite_master 元数据）。库本身打不开（getDb 抛错）时无从判断——返回 true：
 * 「库未初始化的静默」只认 sqlite_master 明确说没有表；库打不开在生产里只会是真实故障，要留痕 */
function tasksTablePresent(): boolean {
  try {
    return (
      getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get() !==
      undefined
    );
  } catch {
    return true;
  }
}

/** 本 agent 是否为会话 leader（读 session_members，经既有 listSessionMembers——不自行写 SQL） */
function isSessionLeader(sessionId: string, instanceId: string): boolean {
  return listSessionMembers(sessionId).some((m) => m.instanceId === instanceId && m.isLeader);
}
