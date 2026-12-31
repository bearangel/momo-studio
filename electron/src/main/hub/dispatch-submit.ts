// electron/src/main/hub/dispatch-submit.ts
//
// M2.1 Task 8：路由提交链——新建弹窗「执行位置」三选的统一落点。
//   - local → 委托既有本地创建管道（task/ipc.handlers.ts createTaskFromForm，draft 语义单源）
//   - group → 组装 DispatchInput（T7 契约）→ pickWorker → 有候选走既有委派管道
//     （TASK_RPC.delegate，permissionTier 随载荷——协议 1.2.0 多字段向后兼容）→ 回写 delegation_id
//   - node  → 校验成员身份后直发指定节点（用户显式锁定，不 least-busy）
//
// 落库时序（外派路径）：行先落 pending（routing 保留、delegationId 空）→ 再派发 →
// 成功回写 delegation_id；派发瞬断（node_offline 等）不抛——行保留待处理，由看板
// 待派发卡手动「重试派发」驱动（RM-M21-5：无候选/失败不轮询）。
//
// 纯注入：本模块只做编排与校验，hub RPC / 本地 DB 全部经 DispatchSubmitPorts 注入
// （ipc.handlers.ts 接线，tests/hub/dispatch-submit.test.ts 注入 fake——mock 收窄铁律）。
// runningCount 口径 = 该节点活跃委派数（pending|running|interrupted；终态与 cancelled 不计）；
// mirroredBy 口径 = 登记表按工作空间名过滤（镜像真相在节点级，跨组——RM-M21-7）。
import { pickWorker } from './dispatch-scheduler';
import { isTaskRouting, type TaskRouting } from './task-routing';
import type { PermissionTier } from './run-policy';
import { blockedDispatchError } from '../task/dependency-gate';
import type { TaskRow } from '../storage/tasks/repo';
import {
  PEER_DELEGATION_REQUIRED_MINOR,
  TASK_HITL_REQUIRED_MINOR,
  TEAM_DELEGATION_REQUIRED_MINOR,
} from './protocol';
import { SESSION_OPEN_MEMBERS_MAX } from './session-wire';
import { logger } from '../logger';

/**
 * HITL 权限档位（T10 起单源迁移至 run-policy.ts——三档运行时语义在该模块；
 * 此处 re-export 维持 dispatch-submit / delegation-sync 既有导入路径）
 */
export type { PermissionTier } from './run-policy';

/** hub:submitRoutedTask 入参（group/node 路径的外派任务书 + 本地落库字段） */
export interface SubmitRoutedTaskInput {
  workspaceId: string;
  /** 工作空间名（镜像按名对账 + 委派载荷 workspaceName） */
  workspaceName: string;
  title: string;
  /** 任务书（委派载荷 prompt；空时以标题兜底） */
  description?: string;
  /** 看板分组（落库前三重校验，与 task.create 同源） */
  groupId?: string;
  routing: TaskRouting;
  /** 缺省 'confirm'（执行端确认）；T10 档位选择器接入后显式透传 */
  permissionTier?: PermissionTier;
  /**
   * M4.3 外派行 `::` 依赖语法：解析出的直接依赖 id 列表（CreateTaskDialog
   * 外派路径带出）。落库走 insertTaskWithRelations（存在 + 环检测单源）；
   * 建链后行 blocked 派生 → 派发闸管制（blocked 不 delegate）
   */
  dependsOn?: string[];
  /**
   * M5.3 团队派发：本地团队 id（renderer X3 团队下拉带出）。提交时主进程展开为
   * 成员名单快照（name=agentName，与镜像快照名对齐口径）随载荷 team 段（不带
   * agentSlug——协议互斥）；单 agent 路径缺省不带键（零变化）。批量链路不提供。
   */
  teamId?: string;
  /**
   * 1.10.0 平行模式草稿（spec 2026-11-05 §5.1）：true 时载荷仅 title/prompt/
   * priority（peer 组委派唯一合法形态——hub 白名单拒编排四键）；仅支持 node
   * 变体路由（指定节点点对点）；行 origin='peer_draft'。
   */
  draft?: boolean;
  /** 草稿优先级（仅 draft=true 合法；0..10 整数） */
  priority?: number;
}

export interface SubmitRoutedTaskResult {
  /** 本地落库行（dispatched=true 时已带 delegationId） */
  task: TaskRow;
  /** group/node 是否已发出委派（false=留待处理：无候选或发送瞬断） */
  dispatched: boolean;
  /** 委派目标节点（dispatched=true 时在场） */
  nodeId: string | null;
}

/** 既有委派管道载荷（TASK_RPC.delegate 请求体；permissionTier / dependsOn 为向后兼容扩展字段） */
export interface DelegationTaskBrief {
  groupId: string;
  targetNodeId: string;
  workspaceName: string;
  task: {
    title: string;
    prompt: string;
    /** 档位（lf 委派必带；draft 变体禁止——hub peer 白名单互斥键，缺省不带） */
    permissionTier?: PermissionTier;
    /**
     * M4.3 协议 1.7.0：leader 本地依赖 id 清单——纯透传（展示/审计），hub 不
     * 校验存在性、worker 零消费（语义裁定 spec §2.1）；缺省不带键（1.6 兼容）
     */
    dependsOn?: string[];
    /**
     * M5.3 协议 1.9.0：外派团队段——成员名单快照（name=agent 定义名，恰一名
     * isLeader）；与 agentSlug 互斥（同场 hub 整包拒）；缺省不带键（1.8 兼容）
     */
    team?: { members: Array<{ name: string; isLeader: boolean }> };
    /**
     * 1.10.0 协议 1.10.0 平行模式：draft=true 时编排四键（agentSlug/team/
     * dependsOn/permissionTier）一律不带（hub peer 白名单整包拒）；priority
     * 仅 draft 在场合法。
     */
    draft?: true;
    priority?: number;
  };
}

/** 外派行落库入参（wiring 侧做分组三重校验后 insertTaskWithRelations） */
export interface RemoteCreateInput {
  workspaceId: string;
  title: string;
  description: string;
  groupId?: string;
  status: 'pending';
  routing: TaskRouting;
  /** M4.3：外派行 `::` 建链（同事务插边——存在 + 环检测在 relations 单源） */
  dependsOn?: string[];
  /**
   * M5.3：团队外派行的本地团队指向（tasks.target_team_id 列复用——外派行恒
   * pending，executor/starter 按状态门控不消费该列；重派 retryDispatch 据此
   * 重建 team 段，防「重派团队任务静默退化为单 agent 载荷」）。单 agent 缺省
   */
  targetTeamId?: string;
  /** 1.10.0：peer 草稿行标 origin='peer_draft'（方向判别/看板徽标/boot 对账互斥） */
  draft?: boolean;
}

/**
 * 进程/网络边界端口（唯一 mock 面）。生产接线见 hub/ipc.handlers.ts：
 *   - listGroups / listDelegations / delegate → hubRequest（hub RPC）
 *   - listMirrorRegistry → hubListMirrorRegistry（本地登记表，RM-M21-7）
 *   - createLocalTask → task/ipc.handlers.ts createTaskFromForm（draft 语义单源）
 *   - createRemoteTask / updateDelegationLink → storage/tasks/repo
 */
export interface DispatchSubmitPorts {
  /** 本节点所在组清单（presence 融合后的成员在线态；protoVer 为 1.9.0 起在线
   *  成员携带的协议版本——M5.3 派发闸 / nodeCaps 数据源，离线成员缺省不带；
   *  1.10.0 起 peer 组另带 mode 与成员绑定态——draft 派发闸数据源） */
  listGroups(): Promise<
    Array<{
      groupId: string;
      groupName: string;
      mode?: 'leader-follower' | 'peer';
      /** 组长节点（1.10.1 agent 路由面——非组长早拒判定；旧 hub 缺省不带） */
      leaderNodeId?: string;
      members: Array<{
        nodeId: string;
        name: string;
        online: boolean;
        protoVer?: string;
        bound?: boolean;
        boundWorkspaceName?: string;
      }>;
    }>
  >;
  /**
   * M5.3 团队快照展开：本地团队当前成员 + leader 标记（name=agentName——外派
   * team 段名单与镜像按名对齐同口径）。团队不存在/已解散 → null（提交时人话拒）。
   */
  getTeamSnapshot(
    workspaceId: string,
    teamId: string,
  ): { name: string; members: Array<{ agentName: string; isLeader: boolean }> } | null;
  /**
   * 当前连接协商到的 hub 协议版本（client.hubProtoVer——M3.0-P2 版本管道）；
   * 未连接/未协商为 null。团队派发 hub 闸数据源（静默换班第 4 处：旧 hub 白名单
   * 剥 team 段 → 目标按默认 agent 单跑而 A 侧自显成功——节点 presence 数据无法
   * 揭示 hub 自身过旧，故先于节点闸校验 hub 协商版本）
   */
  hubProtoVer(): string | null;
  /** 组内委派账本（runningCount 数据源） */
  listDelegations(groupId: string): Promise<Array<{ taskId: string; targetNodeId: string; status: string }>>;
  /** 镜像登记表（按工作空间名过滤） */
  listMirrorRegistry(
    workspaceName: string,
  ): Array<{ groupId: string; targetNodeId: string; workspaceName: string }>;
  /** 既有委派管道（leader-only；目标离线即拒 node_offline） */
  delegate(brief: DelegationTaskBrief): Promise<{ taskId: string }>;
  /** local 模式：既有本地创建（draft 落库 + notifyExecutor） */
  createLocalTask(input: SubmitRoutedTaskInput): TaskRow;
  /** group/node 模式：外派行落库（pending + routing 保留 + dependsOn 建链） */
  createRemoteTask(input: RemoteCreateInput): TaskRow;
  /**
   * M4.3 派发闸数据源：M3.3 blocked 派生单源（deriveBlockedBy——仅 completed
   * 解锁）；返回未完成直接依赖 id 列表，空 = 不阻塞
   */
  deriveBlockedBy(taskId: string): string[];
  /**
   * 委派成功后回写 tasks 行 delegation_id + 已解析目标 routing（D5：group
   *  变体带上调度解析的 targetNodeId——外派卡节点徽标持久源）+ delegation_role
   *  行戳。S8 版本门（spec §8.5）：delegation_role='out' 恒戳（判向单源）；auto_accept
   *  仅 <1.11 象限强制（P1 降级守卫——提交即验收的旧单方语义），双端 ≥1.11
   *  两段式象限不带键（验收模式用户可配）
   */
  updateDelegationLink(
    taskId: string,
    delegationId: string,
    routing: TaskRouting,
    delegationStamp: { delegationRole: 'out'; autoAccept?: true },
  ): void;
  /**
   * P2 S6 跟踪会话创建（可选——生产接线 dispatch-ports；tests 注入 fake）：
   * 委派成功后为外派行建跟踪会话（sessions kind='task_execution' 无成员 +
   * execution_session_id 指向）。幂等在实现单源（hub/tracking-session.ts——
   * 已有指向即复用）；异常由 submitRoutedTask 兜底吞掉（委派已成功，会话属
   * 辅助面），不翻转 dispatched 结果。
   */
  ensureTrackingSession?(input: { taskId: string; targetNodeId: string | null }): Promise<unknown>;
}

/** 活跃委派口径：pending|running|interrupted（未终态且未取消——interrupted 会重连续跑，占负载） */
const ACTIVE_DELEGATION = new Set(['pending', 'running', 'interrupted']);

/**
 * protoVer minor 解析（'1.9.0' → 9；缺省/异形 → null）。M5.3 派发闸按
 * minor 与 TEAM_DELEGATION_REQUIRED_MINOR（协议包单源）比对；缺省视为旧——
 * 在线但不带 protoVer 的成员即旧版 studio（1.9.0 起在线成员恒带）。
 */
function protoVerMinor(v: string | undefined): number | null {
  if (v === undefined) return null;
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(v.trim());
  if (!m) return null;
  return Number(m[2]);
}

/** 节点是否支持团队派发（minor ≥ 协议包门槛；缺省/异形视为旧） */
export function supportsTeamDelegation(protoVer: string | undefined): boolean {
  const minor = protoVerMinor(protoVer);
  return minor !== null && minor >= TEAM_DELEGATION_REQUIRED_MINOR;
}

/** 节点是否支持平行草稿接收（1.10.0 minor ≥ 10；缺省/异形视为旧——draft 能力门） */
export function supportsPeerDelegation(protoVer: string | undefined): boolean {
  const minor = protoVerMinor(protoVer);
  return minor !== null && minor >= PEER_DELEGATION_REQUIRED_MINOR;
}

/**
 * S8 版本门·发起方象限（spec 2026-11-13 §8.5 四象限）：hub 协商版本与目标
 * worker 协议版本（group.list 成员 hello 上报）双方 minor ≥ TASK_HITL_REQUIRED_MINOR
 * 时启用跨节点两段式（submitted→发起方验收）；任一侧 <1.11 或未知（null/
 * undefined/异形）→ P1 降级（dispatch 强制 auto_accept + done 单方完成）。
 * 缺省视为旧与 team/draft 门同款保守取向——不静默启用半套语义。
 */
export function twoPhaseDelegationActive(
  hubProtoVer: string | null,
  workerProtoVer: string | undefined,
): boolean {
  const hubMinor = protoVerMinor(hubProtoVer ?? undefined);
  const workerMinor = protoVerMinor(workerProtoVer);
  return (
    hubMinor !== null && hubMinor >= TASK_HITL_REQUIRED_MINOR &&
    workerMinor !== null && workerMinor >= TASK_HITL_REQUIRED_MINOR
  );
}

/**
 * S8 版本门·worker 侧象限（spec §8.5 裁定）：worker 只知 hub 版本（hello 回执），
 * 发起方版本不可知也无需知——发起方旧则 hub 不会把 intervention 事件转发过来
 * （S2 桥的 intervene 在 hub 侧按发起方版本降级中性），故 worker 以 hub 版本
 * 单边判定两段式（承接行不强制 auto_accept）；hub <1.11/未知 → P1 降级原样。
 */
export function workerTwoPhaseActive(hubProtoVer: string | null): boolean {
  const minor = protoVerMinor(hubProtoVer ?? undefined);
  return minor !== null && minor >= TASK_HITL_REQUIRED_MINOR;
}

/**
 * 组内目标节点的协议版本（group.list 成员 hello 上报——M5.3 派发闸同源数据）。
 * S8 版本门 worker 侧判据单源；组清单不可达 / 节点缺席（已离线）→ undefined
 * （视为未知 → P1 降级，保守）。
 */
export async function memberProtoVerOf(
  groupId: string,
  nodeId: string,
  ports: Pick<DispatchSubmitPorts, 'listGroups'>,
): Promise<string | undefined> {
  try {
    const groups = await ports.listGroups();
    return groups.find((g) => g.groupId === groupId)?.members.find((m) => m.nodeId === nodeId)
      ?.protoVer;
  } catch {
    return undefined;
  }
}

/** 版本门人话（文案口径对齐 hub node_unsupported：含节点名与对方版本） */
function nodeTooOldMessage(nodeName: string, protoVer: string | undefined): string {
  return `目标节点 ${nodeName} 版本过旧（协议 ${protoVer ?? '未知'}），不支持团队派发——需对方升级到 v0.5.0+`;
}

/**
 * M5.3 团队快照展开：teamId → 成员名单 payload（name=agentName + leader 标记）。
 * 提交时早失败（零落库零派发）：团队不存在/形态不满足 hub 校验锚点（2..8 名、
 * 恰一名 leader）→ 人话 throw。导出供 delegation-sync.retryDispatch 复用
 * （重派即新派发——展开当前快照，与首派同构单源）。
 */
export function expandTeamPayload(
  input: { workspaceId: string; workspaceName: string; teamId: string },
  ports: Pick<DispatchSubmitPorts, 'getTeamSnapshot'>,
): { members: Array<{ name: string; isLeader: boolean }> } {
  const snap = ports.getTeamSnapshot(input.workspaceId, input.teamId);
  if (!snap) {
    throw new Error(`团队不存在或已解散: ${input.teamId}（工作空间 ${input.workspaceName}）`);
  }
  const leaderCount = snap.members.filter((m) => m.isLeader).length;
  if (snap.members.length < 2 || snap.members.length > 8 || leaderCount !== 1) {
    throw new Error(
      `团队 ${snap.name} 形态不满足团队派发（当前 ${snap.members.length} 名成员、${leaderCount} 名 leader——须 2..8 名且恰一名 leader）`,
    );
  }
  return { members: snap.members.map((m) => ({ name: m.agentName, isLeader: m.isLeader })) };
}

/**
 * session.open 的临时组队展开（远端会话步 3，设计 docs/specs/2026-12-30-remote-session-
 * step2-step3-design.md §5.2 第 2 条）：多选成员 + 主 agent → 协议 members 名单
 * （name=agentName——与 expandTeamPayload 同一取法）。提交时早失败（零落库零发请求）：
 * 队长不在所选成员里、成员解析不到、人数不在 1..SESSION_OPEN_MEMBERS_MAX（hub 同限，
 * 协议 1.16 上限 8——协议包单源常量，不写死数字）→ 人话 throw。导出供
 * hub/remote-session-open.ts 复用（与 expandTeamPayload 同源，不各写一份展开）。
 * 终审修复 B8：先按 Set 去重再校验——同一成员重复选择此前会按多份计数挤占人数上限、
 * 展开名单也出现重名两行。终审修复 B10：加 listMembers(workspaceId) 端口做成员归属
 * 校验——getMemberByInstanceId 只按 instance_id 全局查、不看工作空间，跨空间的成员
 * id 此前会被照常展开并转发（hub 按名字转发，对端建出别空间智能体的会话）。
 */
export function expandMembersPayload(
  workspaceId: string,
  instanceIds: string[],
  leaderInstanceId: string,
  ports: {
    getMemberByInstanceId(instanceId: string): { agentName: string } | null;
    /** 本工作空间的成员清单（B10 归属校验——渲染层传来的 instanceIds 不信任） */
    listMembers(workspaceId: string): ReadonlyArray<{ instanceId: string }>;
  },
): { members: Array<{ name: string; isLeader: boolean }> } {
  // 终审修复 B8：先去重再校验（人数上限与队长判定都按去重后的名单）
  const ids = [...new Set(instanceIds)];
  if (ids.length < 1 || ids.length > SESSION_OPEN_MEMBERS_MAX) {
    throw new Error(
      `所选成员人数须在 1..${SESSION_OPEN_MEMBERS_MAX} 人（当前 ${ids.length} 人）`,
    );
  }
  if (!ids.includes(leaderInstanceId)) {
    throw new Error('主 agent 必须是所选成员之一');
  }
  // 终审修复 B10：归属校验——不属于该工作空间的成员 id 人话拒绝（零转发）
  const owned = new Set(ports.listMembers(workspaceId).map((m) => m.instanceId));
  for (const instanceId of ids) {
    if (!owned.has(instanceId)) {
      throw new Error(`所选成员不属于工作空间（工作空间 ${workspaceId}）: ${instanceId}`);
    }
  }
  const members = ids.map((instanceId) => {
    const member = ports.getMemberByInstanceId(instanceId);
    if (member === null) {
      throw new Error(`所选成员不存在或不可用: ${instanceId}（工作空间 ${workspaceId}）`);
    }
    return { name: member.agentName, isLeader: instanceId === leaderInstanceId };
  });
  return { members };
}

/**
 * 路由提交主链。routing 异形人话拒绝（与 task.create IPC 同哲学：想外派被静默
 * 降级本机，错误更晚更贵）；组不存在 / 非成员目标同样响亮拒绝（零落库零派发）。
 */
export async function submitRoutedTask(
  input: SubmitRoutedTaskInput,
  ports: DispatchSubmitPorts,
): Promise<SubmitRoutedTaskResult> {
  if (!isTaskRouting(input.routing)) {
    throw new Error(
      'routing 形状非法：须为 {mode:"local"} | {mode:"group",groupId} | {mode:"node",groupId,targetNodeId} 之一',
    );
  }
  if (input.routing.mode === 'local') {
    const task = ports.createLocalTask(input);
    return { task, dispatched: false, nodeId: null };
  }

  // 1.10.0 平行草稿分流（spec 2026-11-05 §5.1）：仅 node 变体（指定节点点对
  // 对）；teamId 与草稿互斥（团队执行编排与「接收方自定安排」语义矛盾）；
  // draft 变体不携带 dependsOn（跨节点 T-id 无意义，协议已互斥）。
  if (input.draft === true) {
    if (input.routing.mode !== 'node') {
      throw new Error('平行组草稿委派仅支持指定节点（点对点交接给人，无组内调度）');
    }
    if (input.teamId !== undefined) {
      throw new Error('草稿委派不能携带团队执行编排（接收方自行安排）');
    }
  }

  // M5.3 团队展开（提交时早失败——团队不存在/形态非法零落库零派发）
  const teamPayload =
    input.teamId !== undefined
      ? expandTeamPayload(
          { workspaceId: input.workspaceId, workspaceName: input.workspaceName, teamId: input.teamId },
          ports,
        )
      : undefined;
  const targetNodeId = await resolveRemoteTarget(input.routing, input.workspaceName, ports, {
    team: teamPayload !== undefined,
    ...(input.draft === true ? { draft: true } : {}),
  });
  // 行先落库再派发：外派前先有账，发送失败不丢单（RM-M21-5 手动重试面）；
  // M4.3：dependsOn 随行建链（存在 + 环检测在 relations 单源）
  const task = ports.createRemoteTask({
    workspaceId: input.workspaceId,
    title: input.title,
    description: input.description ?? '',
    ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
    status: 'pending',
    routing: input.routing,
    ...(input.dependsOn !== undefined && input.dependsOn.length > 0
      ? { dependsOn: input.dependsOn }
      : {}),
    // M5.3：团队指向随行落库（重派重建 team 段的依据——expandTeamPayload 已
    // 在上方 throw，走到此处 teamId 必为有效团队）
    ...(input.teamId !== undefined ? { targetTeamId: input.teamId } : {}),
    ...(input.draft === true ? { draft: true } : {}),
  });
  // M4.3 派发闸（spec §2.3.1 核心）：建链后 blocked 派生 → 拒绝委派。行保留
  // pending 待处理（建链账不回滚——重试入口在待派发卡，依赖完成后放行）；
  // 文案单源 task/dependency-gate.ts（与 retryDispatch 闸逐字同源）
  const unmetDeps = ports.deriveBlockedBy(task.id);
  if (unmetDeps.length > 0) throw blockedDispatchError(unmetDeps);
  // 无候选：行照落待处理（routing 保留、delegationId 空），不轮询（RM-M21-5）
  if (targetNodeId === null) {
    return { task, dispatched: false, nodeId: null };
  }
  try {
    const { taskId: delegationId } = await ports.delegate({
      groupId: input.routing.groupId,
      targetNodeId,
      workspaceName: input.workspaceName,
      task:
        input.draft === true
          ? {
              // 平行草稿载荷：仅三键（hub peer 白名单——任何编排键整包拒，
              // permissionTier 亦省略——草稿执行档位由接收方本地决定）
              title: input.title,
              prompt: input.description?.trim() || input.title,
              draft: true,
              ...(typeof input.priority === 'number' ? { priority: input.priority } : {}),
            }
          : {
              title: input.title,
              prompt: input.description?.trim() || input.title,
              permissionTier: input.permissionTier ?? 'confirm',
              // M4.3 协议 1.7.0：依赖元数据随任务书透传（hub 不校验存在性——展示/审计）
              ...(input.dependsOn !== undefined && input.dependsOn.length > 0
                ? { dependsOn: input.dependsOn }
                : {}),
              // M5.3 协议 1.9.0：团队段随任务书透传（不带 agentSlug——协议互斥；
              // 单 agent 路径缺省不带键，1.8 载荷零变化）
              ...(teamPayload !== undefined ? { team: teamPayload } : {}),
            },
    });
    // D5：已解析目标随 delegation_id 一并回写行（group 变体补 targetNodeId；
    // node 变体本就携带——幂等同值）。S8 版本门（spec §8.5 四象限）：双端
    // protoVer ≥1.11 → 两段式行戳（out，不设 auto_accept——submitted→发起方
    // 验收，验收模式回到用户可配）；任一侧 <1.11/未知 → P1 降级守卫原样
    // （out + 强制 auto_accept=1，提交即验收的旧单方语义）
    const resolvedRouting: TaskRouting =
      input.routing.mode === 'group' ? { ...input.routing, targetNodeId } : input.routing;
    const workerProtoVer = await memberProtoVerOf(input.routing.groupId, targetNodeId, ports);
    const delegationStamp: { delegationRole: 'out'; autoAccept?: true } =
      twoPhaseDelegationActive(ports.hubProtoVer(), workerProtoVer)
        ? { delegationRole: 'out' }
        : { delegationRole: 'out', autoAccept: true };
    ports.updateDelegationLink(task.id, delegationId, resolvedRouting, delegationStamp);
    // S6 跟踪会话：委派成功即建（幂等在实现单源）。会话属辅助面——创建失败
    // 不翻转 dispatched（warn 留痕，boot 回填兜底）
    try {
      await ports.ensureTrackingSession?.({ taskId: task.id, targetNodeId });
    } catch (err) {
      logger.warn('跟踪会话创建失败（委派已成功，boot 回填兜底）', {
        taskId: task.id,
        targetNodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { task: { ...task, delegationId }, dispatched: true, nodeId: targetNodeId };
  } catch (err) {
    // 瞬断（node_offline / 网络抖动）：行保留待处理，不向上抛——弹窗提交不该
    // 因单节点瞬断整体失败；重试入口在待派发卡（T9）。防静默死路纪律：拒因
    // 落 warn 留痕（taskId + 原文——hub node_unsupported 等永久拒因可据此排查）
    logger.warn('外派委派失败（行保留待处理）', {
      taskId: task.id,
      targetNodeId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { task, dispatched: false, nodeId: null };
  }
}

/**
 * 外派目标解析：node 模式锁定直发（成员身份校验）；group 模式组装 T7 DispatchInput
 * 走 pickWorker（无候选返回 null → 调用方落待处理）。
 * 导出供 delegation-sync.retryDispatch 复用（T9 重派单点——调度逻辑单源）。
 *
 * M5.3 派发闸（opts.team=true 时生效，早失败零落库）：
 *   - 指定节点：在线成员 protoVer（缺省视为旧）minor < 门槛 → 人话拒（含节点名
 *     与对方版本）；离线成员无 protoVer 可查——不在此闸拦（hub 兜底 node_offline/
 *     node_unsupported）
 *   - 组内调度：least-busy 候选池额外排除协议过旧节点；本可有候选（在线∧已镜像）
 *     但全被版本排除 → 人话拒并列全部落后节点名；无候选（本就无在线/镜像）→
 *     维持 null 留待处理（既有语义零变化）
 */
export async function resolveRemoteTarget(
  routing: Exclude<TaskRouting, { mode: 'local' }>,
  workspaceName: string,
  ports: DispatchSubmitPorts,
  opts?: { team?: boolean; draft?: boolean },
): Promise<string | null> {
  // M5.3 hub 闸（先于节点闸——指定节点离线时节点闸无 protoVer 可查会放行，
  // 而旧 hub 白名单剥 team 段的静默换班只有 hub 协商版本能揭示；组内调度同因
  // 前移：旧 hub 不回 group.list protoVer → 池空文案误导为节点问题）
  if (opts?.team === true && !supportsTeamDelegation(ports.hubProtoVer() ?? undefined)) {
    throw new Error(
      `hub 服务器协议过旧（${ports.hubProtoVer() ?? '未知'}，需 1.${TEAM_DELEGATION_REQUIRED_MINOR}.0 及以上），不支持团队派发——请先升级 momo-hub 到 v0.5.0+`,
    );
  }
  // 1.10.0 平行草稿 hub 闸（同 team 门前移理据）：旧 hub 不识 draft 键——载荷
  // 到达旧 worker 会被当普通任务书自动执行（静默换班），hub 协商版本先拒。
  if (opts?.draft === true) {
    const hubVer = ports.hubProtoVer();
    const minor = hubVer === null ? null : protoVerMinor(hubVer);
    if (minor === null || minor < PEER_DELEGATION_REQUIRED_MINOR) {
      throw new Error(
        `hub 服务器协议过旧（${hubVer ?? '未知'}，需 1.${PEER_DELEGATION_REQUIRED_MINOR}.0 及以上），不支持平行组草稿委派——请先升级 momo-hub`,
      );
    }
  }
  const groups = await ports.listGroups();
  const group = groups.find((g) => g.groupId === routing.groupId);
  if (!group) {
    throw new Error(`工作组 ${routing.groupId} 不存在或已退出，无法外派任务`);
  }
  if (routing.mode === 'node') {
    const member = group.members.find((m) => m.nodeId === routing.targetNodeId);
    if (!member) {
      throw new Error(
        `指定节点 ${routing.targetNodeId} 不是工作组 ${group.groupName}（${group.groupId}）的成员`,
      );
    }
    if (opts?.team === true && member.online && !supportsTeamDelegation(member.protoVer)) {
      throw new Error(nodeTooOldMessage(member.name, member.protoVer));
    }
    // 1.10.0 平行草稿节点闸：版本门（draft 能力——旧节点自动执行即静默换班）+
    // 绑定预检（hub 会权威拒；此处早失败省一轮 RPC，错误更早更便宜）
    if (opts?.draft === true) {
      if (member.online && !supportsPeerDelegation(member.protoVer)) {
        throw new Error(
          `目标节点 ${member.name} 版本过旧（协议 ${member.protoVer ?? '未知'}），不支持接收草稿——需对方升级到 v0.6.0+`,
        );
      }
      if (member.bound !== true) {
        throw new Error(`目标节点 ${member.name} 未绑定承接空间，无法接收草稿（提醒对方在组设置中绑定）`);
      }
    }
    return routing.targetNodeId;
  }
  const delegations = await ports.listDelegations(routing.groupId);
  const runningCount = new Map<string, number>();
  for (const d of delegations) {
    if (!ACTIVE_DELEGATION.has(d.status)) continue;
    runningCount.set(d.targetNodeId, (runningCount.get(d.targetNodeId) ?? 0) + 1);
  }
  const mirroredBy = new Set(
    ports.listMirrorRegistry(workspaceName).map((r) => r.targetNodeId),
  );
  const onlineMembers = group.members.filter((m) => m.online);
  if (opts?.team === true) {
    // 版本排除前的真实候选池（在线 ∧ 已镜像——pickWorker 语义同款）
    const baseCandidates = onlineMembers.filter((m) => mirroredBy.has(m.nodeId));
    const eligible = baseCandidates.filter((m) => supportsTeamDelegation(m.protoVer));
    if (eligible.length === 0 && baseCandidates.length > 0) {
      const laggards = baseCandidates
        .filter((m) => !supportsTeamDelegation(m.protoVer))
        .map((m) => m.name);
      throw new Error(
        `组内候选节点协议均过旧（${laggards.join('、')}），不支持团队派发——需对方升级到 v0.5.0+`,
      );
    }
    return pickWorker({
      groupId: routing.groupId,
      workspaceName,
      members: eligible.map((m) => ({
        nodeId: m.nodeId,
        name: m.name,
        online: m.online,
        runningCount: runningCount.get(m.nodeId) ?? 0,
      })),
      mirroredBy,
    });
  }
  return pickWorker({
    groupId: routing.groupId,
    workspaceName,
    // DispatchInput 契约：members 为 presence 过滤后的在线成员（pickWorker 自带
    // online 复核，此处过滤是契约遵守而非冗余）
    members: onlineMembers.map((m) => ({
      nodeId: m.nodeId,
      name: m.name,
      online: m.online,
      runningCount: runningCount.get(m.nodeId) ?? 0,
    })),
    mirroredBy,
  });
}

// ── 预检概要（新建弹窗「执行位置」区数据源；hub:routingPrecheck） ─────────

export interface RoutingMemberSummary {
  nodeId: string;
  name: string;
  online: boolean;
  /** 该节点是否已镜像本工作空间（登记表按空间名口径，与调度 mirroredBy 同源） */
  mirrored: boolean;
  /** 1.10.0：组模式为 peer 时的绑定态（bound=已绑定；boundWorkspaceName=空间名——
   *  委派选择器「已绑定✓空间名 / 未绑定✗」标记；lf 组不带键） */
  bound?: boolean;
  boundWorkspaceName?: string;
}

export interface RoutingGroupSummary {
  groupId: string;
  groupName: string;
  /** 1.10.0：组模式（peer=平行——创建弹窗执行位置按组分流草稿形态；缺省 lf 兜底） */
  mode?: 'leader-follower' | 'peer';
  /** 在线成员数（预检行「N 节点在线」） */
  onlineCount: number;
  /** 已镜像本空间的成员数（预检行「M 已镜像」；与在线口径独立——离线已镜像也计入） */
  mirroredCount: number;
  members: RoutingMemberSummary[];
}

export interface RoutingPrecheckResult {
  /** 本空间是否有任何镜像登记（Review Focus #1 守门信号：false → 弹窗仅「本机」） */
  mirrored: boolean;
  groups: RoutingGroupSummary[];
  /**
   * M5.3 节点能力面：组内在线成员的协议版本（group.list protoVer 派生，跨组按
   * nodeId 去重）——renderer 预检黄字/派发闸 UI（X3）数据源。运行时恒携带；
   * renderer 侧 types.d.ts 对应字段为可选（旧 fixture 兼容，消费面 X3 另行接线）
   */
  nodeCaps: Array<{ nodeId: string; name: string; protoVer: string }>;
}

/**
 * 预检概要：镜像登记表（本地，可信）× 组清单（hub RPC，不可达时降级空数组——
 * 预检炸弹窗不可接受）。守门判定由 renderer RunRoutingField 按 mirrored/groups 消费。
 */
export async function routingPrecheck(
  workspaceName: string,
  ports: Pick<DispatchSubmitPorts, 'listGroups' | 'listMirrorRegistry'>,
): Promise<RoutingPrecheckResult> {
  const mirroredNodes = new Set(
    ports.listMirrorRegistry(workspaceName).map((r) => r.targetNodeId),
  );
  let groups: Awaited<ReturnType<typeof ports.listGroups>> = [];
  try {
    groups = await ports.listGroups();
  } catch {
    // hub 不可达：组信息缺失 → 组内调度/指定节点无数据可显，降级空清单（不抛）
  }
  // nodeCaps：在线成员携带的 protoVer（1.9.0 起在线恒带；离线/旧节点不带），
  // 跨组同 nodeId 去重（首见保留——节点能力与组无关）
  const nodeCaps: Array<{ nodeId: string; name: string; protoVer: string }> = [];
  const seenNodes = new Set<string>();
  for (const g of groups) {
    for (const m of g.members) {
      if (!m.online || typeof m.protoVer !== 'string' || seenNodes.has(m.nodeId)) continue;
      seenNodes.add(m.nodeId);
      nodeCaps.push({ nodeId: m.nodeId, name: m.name, protoVer: m.protoVer });
    }
  }
  return {
    mirrored: mirroredNodes.size > 0,
    groups: groups.map((g) => {
      const members = g.members.map((m) => ({
        nodeId: m.nodeId,
        name: m.name,
        online: m.online,
        mirrored: mirroredNodes.has(m.nodeId),
        // 1.10.0：peer 组成员带绑定态（lf 组投影不带键——旧消费方零影响）
        ...(g.mode === 'peer'
          ? { bound: m.bound === true, ...(typeof m.boundWorkspaceName === 'string' ? { boundWorkspaceName: m.boundWorkspaceName } : {}) }
          : {}),
      }));
      return {
        groupId: g.groupId,
        groupName: g.groupName,
        ...(g.mode !== undefined ? { mode: g.mode } : {}),
        onlineCount: members.filter((m) => m.online).length,
        mirroredCount: members.filter((m) => m.mirrored).length,
        members,
      };
    }),
    nodeCaps,
  };
}
