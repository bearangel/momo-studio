// electron/src/main/task/update-service.ts
//
// task:update 的校验与写库主体（2026-12-24 agent 修改与取消看板任务 Task 1 抽取）。
// 界面通道（task/ipc.handlers.ts 的 task:update）与 agent 入口共用同一份校验主体——
// 行为与抽取前 handler 逐字一致（既有测试一个不改）。
// 叶子纪律：不 import electron（只依赖 storage / 任务域纯逻辑叶子）。
import { logger } from '../logger';
import { getTask, updateTask, type TaskRow } from '../storage/tasks/repo';
import { getGroup } from '../storage/task-groups/repo';
import { assertAssignTargetsAvailable } from './reception';
import { validateRecurrenceRule } from './recurrence-rule';
import { promoteDraftToPending } from './lifecycle-runs';
import { notifyExecutor } from './executor';
import { validateTaskRoutingInput } from '../hub/task-routing';

/**
 * D4 只读守卫（spec §3.5）：origin='dispatch' 簿记行由会话链管理，任务写通道
 * 一律拒绝（registry 是真相源；从看板取消子任务留后续交互）。
 * 派发链摘出任务看板 P3 后，派发行到不了看板、界面无写入口——本守卫保留作纵深防御
 * （IPC 是全进程共用的，插件 / 脚本仍可直接调用）。
 * 豁免（2026-11-12 看板治理）：归档域（task:archive / task:unarchive）不在本
 * 守卫范围——终态簿记行允许手动归档清理（archive handler 自有 isTerminal
 * 兜底）；followup 复用已归档行的复活纪律在 dispatch-task-ledger 侧。
 */
export function assertNotDispatchRow(id: string): void {
  const t = getTask(id);
  if (t?.origin === 'dispatch') {
    throw new Error('派发链由会话链管理，不可从任务接口编辑/移动/置顶');
  }
}

/** 分组三重校验（存在 / 同 ws / 未归档）——task.create 与 hub:submitRoutedTask 外派落库同源 */
export function assertBoardGroupValid(workspaceId: string, groupId: string): void {
  const group = getGroup(groupId);
  if (!group) {
    throw new Error(`任务分组 ${groupId} 不存在`);
  }
  if (group.workspaceId !== workspaceId) {
    throw new Error(`任务分组 ${groupId} 不属于当前工作空间，拒绝跨工作空间落组`);
  }
  if (group.archivedAt != null) {
    throw new Error(`任务分组 ${groupId} 已归档，不可作为新建任务的目标分组`);
  }
}

// 导出（本文件内部与 task/ipc.handlers.ts 的 createTaskFromForm 共用，单源）
/**
 * 跨节点执行的路由在场（mode 为 group / node）——入参取 unknown：IPC 边界的补丁未经校验。
 * 缺省与显式 {mode:"local"} 都是本机执行。异形值分两种：非对象值（undefined / null / 字符串 /
 * 数字等）不算在场；**对象形态**的异形值（`{}`、`{mode:'bogus'}`、数组）算在场（mode !== 'local'）——
 * 它只可能来自补丁的 routing 键，随后过不了 validateTaskRoutingInput（整笔补丁照样被拒，只是报错
 * 文案不同）；任务行上的 routing 经读侧 parseTaskRouting 兜底，永远是三个规范形状之一。
 */
export function isCrossNodeRouting(routing: unknown): boolean {
  if (routing === undefined || routing === null || typeof routing !== 'object') return false;
  return (routing as { mode?: unknown }).mode !== 'local';
}

/**
 * task:update 的指派目标闸（插件总闸，设计 §3.3 生效层·入口「任务指派」；口径见 handler 处注释）。
 * 只把**改动的**那一列交给 assertAssignTargetsAvailable：没带 / 清空 / 原样回传的列按 null 传（不校验）。
 */
function assertUpdatedAssignTargetsAvailable(id: string, patch: Partial<TaskRow> | undefined): void {
  if (!patch) return;
  const row = getTask(id);
  // 任务行不存在：不另造一条报错，交给 updateTask 既有的「task … 不存在」
  if (row === null) return;
  // 跨节点执行的任务不在本机执行，本地目标的可用性与它无关 → 跳过（控制器裁定）。
  // 看**补丁之后**的实际执行位置：补丁带了 routing 键（非 undefined）以补丁为准，否则以任务行现值为准
  // ——与 handler 落库的口径一致（带 undefined 的 routing 键 = 不改）。只看任务行、或对两者取「或」
  // 会漏掉「外派行被改回本机、同时指派了不可用的智能体」这一格（任务评审修复轮 1）
  const effectiveRouting = patch.routing !== undefined ? patch.routing : row.routing;
  if (isCrossNodeRouting(effectiveRouting)) return;
  assertAssignTargetsAvailable(row.workspaceId, {
    assigneeAgentId:
      patch.assigneeAgentId != null && patch.assigneeAgentId !== row.assigneeAgentId
        ? patch.assigneeAgentId
        : null,
    targetTeamId:
      patch.targetTeamId != null && patch.targetTeamId !== row.targetTeamId ? patch.targetTeamId : null,
  });
}

/** task:update 的校验主体：assertNotDispatchRow → assertUpdatedAssignTargetsAvailable → 受保护字段剥离与 warn → 循环规则校验（值变才校验，带 undefined 键视同未携带并删除）→ routing 分支（含草稿→pending 提级、提前 return）→ updateTask → notifyExecutor。 */
export function applyTaskUpdate(
  id: string,
  patch: Parameters<typeof updateTask>[1] | undefined,
): void {
  assertNotDispatchRow(id);
  // 插件总闸的入口拒绝（设计 §3.3「任务指派」）：补丁把指派**改成**所属插件在本工作空间已停用
  // 的智能体、或把目标**改成**队长不可用的团队 → 拒绝，任务行不动。三条边界（控制器裁定）：
  //   - 只在补丁值与任务行现值**不同**时校验（两列各自比）——编辑弹窗每次保存都原样回传三列
  //     目标，原样回传不算新指派：已指派的存量任务原地等待（U5），不在这道闸里处理；清空不校验
  //   - 跨节点执行的任务不做本地校验：按补丁之后的实际执行位置判——补丁带 routing 键以补丁为准、
  //     否则以任务行现值为准，实际是跨节点才跳过（外派行被改回本机的那一笔照常校验）
  //   - 任务行不存在 → 不在这里报，交给下面 updateTask 既有的「不存在」
  assertUpdatedAssignTargetsAvailable(id, patch);
  // minor-11 + 看板重构 Task 8 契约洞加固：task:update 是部分字段补丁通道，
  // 但 status / pinnedAt / archivedAt / groupId 四字段各有专属通道，
  // 直接写会绕过 move / pin / archive 的不变式（Task 7 review 发现通用 update
  // 可绕过分组位与归档域校验）。状态走 task:transition / task:submit /
  // task:accept / task:reject（v2 收窄：transition 仅 paused/cancelled，
  // 完成必经验收链——renderer 误传/恶意传 status 一律忽略），
  // 分组走 task:move，顶置走 task:setPinned，
  // 归档走 task:archive / task:unarchive，分组管理走 taskGroup 通道。
  // M3.3 追加：parentTaskId / dependsOn 走 task:setRelations（存在性 + 环检测
  // 专属校验），blocked / blockedBy 为只读派生态——五字段同样剥离。
  // 整分支评审修复波（M-2）追加：routingJson 是 routing_json 列原文的载体（配额续跑
  // 计数等非 hub 附加键的主进程内部写侧），不是执行位置的编辑入口——执行位置只能经
  // 下面的 routing 键改（形状校验 + 在账守卫 + 指派目标闸都看它）。补丁带 routingJson
  // 会原样写进列：绕过守卫与形状校验改道，跨节点行还能在本闸看不见的情况下变回本机。
  // 渲染层零使用，只有直连 IPC 能带——与 status 同款剥离
  // renderer 误传时记 warn 帮助定位，受保护字段静默丢弃
  let applied: Partial<TaskRow>;
  // 抽取前 handler 的 patch 参数类型不含 undefined（运行时可能收到）；保留原样传递语义
  const rawPatch: Parameters<typeof updateTask>[1] | undefined = patch;
  if (patch) {
    // 边界放宽说明：dependsOn / parentId 非 TaskRow 字段，但 renderer 误传时
    // 也须剥离——按关系字段一并接收处理
    const patchRecord = patch as Partial<TaskRow> & {
      dependsOn?: unknown;
      parentId?: unknown;
    };
    const {
      status: _status,
      pinnedAt: _pinnedAt,
      archivedAt: _archivedAt,
      groupId: _groupId,
      parentTaskId: _parentTaskId,
      blocked: _blocked,
      blockedBy: _blockedBy,
      dependsOn: _dependsOn,
      parentId: _parentId,
      routingJson: _routingJson,
      ...rest
    } = patchRecord;
    const protectedKeys = (
      [
        'status',
        'pinnedAt',
        'archivedAt',
        'groupId',
        'parentTaskId',
        'dependsOn',
        'parentId',
        'blocked',
        'blockedBy',
        'routingJson',
      ] as const
    ).filter((k) => Object.prototype.hasOwnProperty.call(patchRecord, k));
    if (protectedKeys.length > 0) {
      logger.warn(
        `task:update 携带受保护字段已剥离（${protectedKeys.join('/')}）——` +
          '状态走 task:transition / task:submit / task:accept / task:reject，分组请用 task:move，' +
          '顶置请用 task:setPinned，归档请用 task:archive / task:unarchive，' +
          '分组管理请走 taskGroup 通道，任务关系（父任务/依赖）请用 task:setRelations，' +
          '执行位置请用补丁的 routing 键，' +
          'blocked/blockedBy 为只读派生态',
        { id },
      );
    }
    applied = rest;
    // 循环规则写入即校验（cron 化设计 R1/R5）：只在补丁带 recurrenceRule 键、
    // 且值与任务行现值不同（!==）时校验——与「指派目标只在变化时校验」同一口径：
    // 编辑弹窗原样回传的旧编码串不动、清空不校验。通过则以归一后的形态覆盖补丁值；
    // 失败人话拒绝、整笔补丁不落（排在任何写库之前——含下方 routing 分支的提前写）。
    // 任务行不存在不在这里报，交给 updateTask 既有的「不存在」
    if (Object.prototype.hasOwnProperty.call(patchRecord, 'recurrenceRule')) {
      if (patchRecord.recurrenceRule === undefined) {
        // 带键但值 undefined → 视同键不在（本文件对补丁 undefined 的惯例 = 不改）：
        // 不校验，并把 rest 里带的 undefined 键删掉——rest 原样进 updateTask 的
        // 全字段 UPDATE，undefined 展开进合并会把规则清成 null（静默清空）
        delete applied.recurrenceRule;
      } else {
        const currentRow = getTask(id);
        if (currentRow !== null && patchRecord.recurrenceRule !== currentRow.recurrenceRule) {
          const v = validateRecurrenceRule(patchRecord.recurrenceRule);
          if (!v.ok) throw new Error(`循环规则无效：${v.error}`);
          applied.recurrenceRule = v.rule;
        }
      }
    }
    // 1.10.0 编辑对齐（spec §6）：执行位置（routing）可在「未派发态」修改——
    // 校验形状（异形人话拒）+ 在账行（delegation_id 非空且非 failed）拒改道
    // （重派换道走既有失败重派语义）。切到外派路由的 draft 行原子提级 pending
    // （与 createRemoteTask 同语义；status 专属通道纪律不变——此为服务端派生）
    if (Object.prototype.hasOwnProperty.call(patchRecord, 'routing')) {
      const t = getTask(id);
      if (patchRecord.routing === undefined) {
        delete (applied as Partial<TaskRow>).routing;
      } else if (t && t.delegationId !== null && t.status !== 'failed') {
        throw new Error('任务已派发在账，不能改执行位置（失败后可重派换道）');
      } else {
        const routing = validateTaskRoutingInput(patchRecord.routing) ?? { mode: 'local' as const };
        (applied as Partial<TaskRow>).routing = routing;
        const wasDraft = t?.status === 'draft';
        updateTask(id, applied);
        if (wasDraft && routing.mode !== 'local') {
          // v2 收敛（消费面 ①-23，Task 15）：draft→pending 提级走服务投影单点
          promoteDraftToPending(id);
        }
        applied = {};
        notifyExecutor();
        return;
      }
    }
  } else {
    // 抽取前 handler 的 else 分支：patch 为 undefined 时原样交给 updateTask（不在服务里另造空补丁）
    applied = rawPatch as Partial<TaskRow>;
  }
  updateTask(id, applied);
  // K3（P0 修复）：与 create/transition/cancel/start 四写通道对齐——
  // 编辑可能改 assignee/目标（排队任务的执行对象变化），
  // 成功后必须触发调度重评估 + P2P 快照广播
  notifyExecutor();
}
