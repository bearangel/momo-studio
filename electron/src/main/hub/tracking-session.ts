// electron/src/main/hub/tracking-session.ts
//
// 委派跟踪会话（P2 S6，spec 2026-11-13 §8.5 发起方跟踪面）：外派任务
// （delegation_role='out'）的执行会话——sessions 行 kind='task_execution'、
// 无成员，tasks.execution_session_id 指向。S5 里程碑/镜像行（remote_
// intervention / remote_submitted + acceptance 镜像）从此有落点（此前无会话
// 常跳过）。
//
// 创建时机三入口（幂等单源在本模块 ensureTrackingSession）：
//   1. dispatch-submit submitRoutedTask 委派成功回写 delegation_id 时（经端口注入）
//   2. delegation-sync retryDispatch 重派成功时（经端口注入——首派失败留待处理
//      的行此前无会话，重派成功与首派同构补建）
//   3. boot/hub init 对账回填（P1 矩阵遗留项：S6 之前的外派行补建）
//
// DB 面生产直连真实库（remote-intervene-bridge 同款纪律）；唯一网络边界
// （组清单取目标节点名）经 TrackingSessionPorts 注入——tests/hub 注入 fake。
import { logger } from '../logger';
import { getTask, updateTask, findActiveOutboundWithoutSession } from '../storage/tasks/repo';
import { broadcastSessionListChanged } from '../im/session-service';
import { createSession } from '../im/session-ops';
import { outRowWorkerNodeId } from './remote-intervene-bridge';
import type { TaskRow } from '../storage/tasks/repo';
// 远端会话 · 步 1 任务 6：建跟踪会话时写绑定行；启动回填补升级前的绑定
import { getDb } from '../storage/db';
import { getWorkspace } from '../workspace/crud';
import { getSession } from '../storage/sessions/repo';
import {
  getRemoteBinding,
  insertRemoteBinding,
} from '../storage/sessions/remote-bindings';

/** 网络边界端口（唯一 mock 面）：组清单（目标节点名解析；不可达 → 标题降级） */
export interface TrackingSessionPorts {
  listGroups(): Promise<
    Array<{ members: Array<{ nodeId: string; name: string }> }>
  >;
}

/** 跟踪会话标题（CONTRACT #6 简化行）：`#T-<id> · → <节点名>`；节点名缺失 → 远端节点 */
export function trackingSessionTitle(taskId: string, nodeName: string | null): string {
  return `#${taskId} · → ${nodeName ?? '远端节点'}`;
}

/** 任务 routing 的组 id（group / node 变体带；local 路由为空串） */
function routingGroupIdOf(task: TaskRow): string {
  const r = task.routing;
  return r.mode === 'group' || r.mode === 'node' ? r.groupId : '';
}

/** 任务所在工作空间的名字（工作空间缺失兜底空串，不抛） */
function workspaceNameOf(task: TaskRow): string {
  return getWorkspace(task.workspaceId)?.name ?? '';
}

/**
 * 写一条委派来源的远端绑定行（幂等：已有行不动）。新建跟踪会话与复用既有
 * （升级前建的）会话两条路径都调——重试派发会复用升级前的跟踪会话，只在新建
 * 路径写会让这类会话永远绑不上。
 *
 * 只给仍存在且 kind === 'task_execution' 的会话写：`#T` 激活会把聊天会话写成
 * 任务的 execution_session_id，绑上带本地历史的聊天会话会被四道本机闸整体闸死；
 * 复用路径遇悬空的 execution_session_id（跟踪会话已解散但任务未置空，既有行为）
 * 不能因为写绑定而抛错。不满足 → 记 warn、返回 false。
 * 返回值 = 本次是否真正写入（回填按它计数，不重复查绑定行）。
 */
export function ensureRemoteBinding(input: {
  sessionId: string;
  nodeId: string | null;
  groupId: string;
  workspaceName: string;
}): boolean {
  if (getRemoteBinding(input.sessionId) !== null) return false;
  const session = getSession(input.sessionId);
  if (session === null || session.kind !== 'task_execution') {
    logger.warn('远端绑定未写入：会话不存在或不是任务执行会话', {
      sessionId: input.sessionId,
      reason: session === null ? 'session_missing' : 'not_task_execution',
      ...(session !== null ? { kind: session.kind } : {}),
    });
    return false;
  }
  insertRemoteBinding({
    sessionId: input.sessionId,
    origin: 'delegation',
    nodeId: input.nodeId,
    groupId: input.groupId,
    workspaceName: input.workspaceName,
  });
  return true;
}

/**
 * 确保外派任务有跟踪会话（幂等）：已有指向（execution_session_id 非空）即复用
 * 返回既有 id，不重建不改题；行缺失 / 非 'out' → null（调用方零副作用）。
 * 返回新建（或复用）的 sessionId。
 */
export async function ensureTrackingSession(
  input: { taskId: string; targetNodeId: string | null },
  ports: TrackingSessionPorts,
): Promise<string | null> {
  const task = getTask(input.taskId);
  if (task === null || task.delegationRole !== 'out') return null;
  if (task.executionSessionId !== null && task.executionSessionId !== '') {
    // 幂等复用（retryDispatch 不重建）；升级前建的会话没有绑定行，在此补上
    ensureRemoteBinding({
      sessionId: task.executionSessionId,
      nodeId: input.targetNodeId,
      groupId: routingGroupIdOf(task),
      workspaceName: workspaceNameOf(task),
    });
    return task.executionSessionId;
  }
  let nodeName: string | null = null;
  if (input.targetNodeId !== null) {
    try {
      const groups = await ports.listGroups();
      nodeName =
        groups.flatMap((g) => g.members).find((m) => m.nodeId === input.targetNodeId)?.name ??
        null;
    } catch {
      // hub 不可达 → 标题降级「远端节点」（会话可改名，标题非权威面）
    }
  }
  const session = createSession({
    workspaceId: task.workspaceId,
    title: trackingSessionTitle(task.id, nodeName),
    kind: 'task_execution',
  });
  updateTask(task.id, { executionSessionId: session.id });
  // 远端会话 · 步 1 §7.5：跟踪会话建好即写绑定行（origin='delegation'、对端会话
  // id 待定位）；与新建会话同刻落库。
  ensureRemoteBinding({
    sessionId: session.id,
    nodeId: input.targetNodeId,
    groupId: routingGroupIdOf(task),
    workspaceName: workspaceNameOf(task),
  });
  // K10 通道接线（spec §12.1）：停留 IM 视图的侧栏即时见到新跟踪会话——
  // 不广播则用户须切走再切回（面板直连的入口可见性依赖此推送）
  broadcastSessionListChanged();
  logger.info('跟踪会话已创建', { taskId: task.id, sessionId: session.id, targetNodeId: input.targetNodeId });
  return session.id;
}

/**
 * 装配对账回填（boot / hub init）：既有 active 外派行（已派发、非终态、无执行
 * 会话）逐行补建跟踪会话。单行失败不断链（warn 继续——回填是辅助面，行状态
 * 不受影响）。返回补建数。
 */
export async function backfillTrackingSessions(ports: TrackingSessionPorts): Promise<number> {
  const candidates: TaskRow[] = findActiveOutboundWithoutSession();
  let created = 0;
  for (const task of candidates) {
    try {
      const sid = await ensureTrackingSession(
        { taskId: task.id, targetNodeId: outRowWorkerNodeId(task) },
        ports,
      );
      if (sid !== null) created += 1;
    } catch (err) {
      logger.warn('跟踪会话回填单任务失败（继续）', {
        taskId: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return created;
}

/**
 * 启动对账回填（hub init）：给升级前就有的外派行执行会话补绑定行——范围是
 * delegation_role='out'、execution_session_id 仍存在且 kind === 'task_execution'
 * （悬空链接 / 聊天会话不进入，免得每次启动都撞外键各记一条 warn）、没有绑定行、
 * 且执行节点能定（outRowWorkerNodeId 非 null）的任务（含终态行：对端会话仍可
 * 继续对话）。已有绑定行不动；单行失败不断链（warn 继续）。返回实际补写行数。
 */
export function backfillRemoteBindings(): number {
  const rows = getDb()
    .prepare(
      `SELECT t.id FROM tasks t
        WHERE t.delegation_role = 'out'
          AND t.execution_session_id IS NOT NULL
          AND t.execution_session_id <> ''
          AND EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.id = t.execution_session_id AND s.kind = 'task_execution'
          )
        ORDER BY t.created_at ASC`,
    )
    .all() as Array<{ id: string }>;
  let created = 0;
  for (const r of rows) {
    const task = getTask(r.id);
    if (task === null) continue;
    const sessionId = task.executionSessionId;
    if (sessionId === null || sessionId === '') continue;
    const nodeId = outRowWorkerNodeId(task);
    if (nodeId === null) continue;
    try {
      if (
        ensureRemoteBinding({
          sessionId,
          nodeId,
          groupId: routingGroupIdOf(task),
          workspaceName: workspaceNameOf(task),
        })
      ) {
        created += 1;
      }
    } catch (err) {
      logger.warn('远端会话绑定回填单任务失败（继续）', {
        taskId: task.id,
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return created;
}
