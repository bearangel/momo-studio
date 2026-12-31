// 委派执行器生产端口装配（M2e T10/T11）——全部边界实装，delegation-runner 保持纯端口消费。
// 会话执行复用既有入口：createCollabSession（单 agent 目标 is_leader=1——路由接待
// 语义要求）/ sendUserMessage（systemKickoff：任务书非用户手输，跳过冲突检测与
// #T 激活两个用户语义钩子）/ RouterService.stopAll（会话级急停，三级中断既有入口）。
// 完成观测：轮询会话最新 agent 流行 status（messages 表是回合终态单一真相源——
// stream-relay end 路径回写 done/failed/aborted；重启后 sweepStaleStreaming 兜底）。
import { getDb } from '../storage/db';
import { listWorkspaces, getWorkspace } from '../workspace/crud';
import { listAvailableMembers, getAgentDefinition } from '../agent/agent-queries';
// 名单排除（2026-12-05 插件总闸设计 §3.3(c)，R9）：委派进站的两次成员解析都只看可用成员——
// listAvailableMembers（agent-queries，过滤表达式只此一份）滤掉所属插件在本工作空间已停用的
// 插件智能体；接待者判定只经 definition-availability（可用性判定的唯一入口）
import { memberUnavailableReason } from '../agent/definition-availability';
import { createCollabSession } from '../im/session-ops';
import { sendUserMessage, broadcastSessionListChanged, maybeReconfigureBaseLeader } from '../im/session-service';
import { getRouterService } from '../agent/router-bootstrap';
import { getSession } from '../storage/sessions/repo';
import {
  getRemoteOwner,
  isRemoteOwnedSession,
  upsertRemoteOwner,
} from '../storage/sessions/remote-owners';
import { backfillDirectBodyEvents } from '../storage/messages/direct-body-backfill';
import { insertTask, updateTask } from '../storage/tasks/repo';
import { countPendingNonAcceptanceByTask } from '../storage/tasks/human-requests-repo';
import { startRun } from '../task/lifecycle-runs';
import { submitRun } from '../task/lifecycle-runs';
import { clearSessionGrants, grantWriteDirs } from '../sandbox/write-grant';
import { listPendingWriteBlocked } from '../sandbox/write-blocked-emit';
import { listPendingPermissions } from '../sandbox/permissions/service';
import { createGroupBindingStore } from './group-binding-store';
import { planRunPolicy, type PermissionTier } from './run-policy';
import {
  findTaskByDelegationId,
  resendPendingSessionIntervenes,
  type RemoteInterveneBridgePorts,
} from './remote-intervene-bridge';
import type { DelegationRunPorts, DelegationTail, TurnTerminal } from './delegation-runner';
import type { HubDelegationSettings } from './delegation-settings';
import { TASK_WIRE, type TaskReportPayload } from './delegation-wire';
import { RPC, TASK_RPC, type GroupListRes } from './protocol';
import type { HubClient } from './client';
import { logger } from '../logger';

/** agent 流行终态轮询周期（1s——messages.status 单一真相源，非高频面） */
const TURN_POLL_MS = 1000;

/**
 * startTurn 的接待者不可用拒绝文案（2026-12-05 插件总闸，设计 §3.3）：建会之后、注入之前
 * 插件被停用时显式失败，而不是「kickoff 落库、startTurn resolve、永无回合」。
 */
const RECEIVER_UNAVAILABLE_MSG = '会话无可用的接待智能体，回合未注入';

type Row = { id: string; sender: string; status: string; stream_session_id: string | null };

/** 会话 attach 基线：当前最大 messages.rowid（attach 之后新落的行才属本回合观测面） */
function sessionMaxRowId(sessionId: string): number {
  const r = getDb()
    .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM messages WHERE session_id = ?')
    .get(sessionId) as { max_rowid: number };
  return r.max_rowid;
}

/** 会话内最新 agent 流行（sender 非 owner 的顶层流行）——回合终态判定对象。
 *  sinceRowIdExclusive：F1 回合界定下界——只观测 attach 基线之后新落的行。 */
function latestAgentStreamRow(sessionId: string, sinceRowIdExclusive: number): Row | null {
  const row = getDb()
    .prepare(
      `SELECT id, sender, status, stream_session_id FROM messages
       WHERE session_id = ? AND rowid > ? AND stream_session_id IS NOT NULL
         AND parent_stream_session_id IS NULL AND segment_of IS NULL
         AND sender != 'owner'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sessionId, sinceRowIdExclusive) as Row | undefined;
  return row ?? null;
}

/** 终态行对应的错误原文（M2.4 T2）：读该消息最后一条 final 事件的 payload.error。
 *  provider 401/模型不存在/配额等原文由 llm-provider → runtime-entry end chunk →
 *  stream-relay final 事件落库（message_events），此前 watchTurn 只映射 status
 *  导致 TurnTerminal.error 恒 undefined → 委派卡「未知错误」。
 *  T2 最小修点 = 读侧映射补 error（不改协议/不加通道/不动 renderer）。
 *  无 final 事件（sweepStaleStreaming 等兜底终态）或载荷异形 → undefined，
 *  交回消费侧真兜底。 */
function terminalErrorFor(messageId: string): string | undefined {
  try {
    const row = getDb()
      .prepare(
        `SELECT payload_json FROM message_events
         WHERE message_id = ? AND event_type = 'final'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(messageId) as { payload_json: string } | undefined;
    if (!row) return undefined;
    const payload = JSON.parse(row.payload_json) as { error?: unknown };
    return typeof payload.error === 'string' && payload.error.length > 0 ? payload.error : undefined;
  } catch (err) {
    // 事件读取失败不阻断终态判定（错误原文缺失时消费侧兜底「未知错误」）
    logger.warn('终态错误原文读取失败（降级为无原因）', {
      messageId,
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * 回合终态订阅：轮询最新 agent 流行 status。
 * 'streaming'=在跑（继续等）；终态行（done/failed/aborted）回调一次；
 * 无流行（用户消息已落、agent 尚未开始）继续等——路由失败时 sendUserMessage
 * 链路已写启动失败气泡（writeStreamStartFailure，failed 行），轮询可捕获。
 *
 * F1 回合界定（T10/T11 评审 Important）：attach 时刻记录 rowid 基线，查询加
 * `rowid >` 下界。idle 续传路径（handleOnline 复用同一会话注入续跑回合）上，
 * 上一回合的陈旧终态行仍是 ORDER BY 首位——无下界时新回合首个流行落库前它就
 * 胜出 → 假 failed 立即回调。基线在 watchTurn 调用（= runner attachWatcher）
 * 时捕获，先于 startTurn 注入，新回合全部行必在基线之后。
 */
export function watchTurnProduct(
  sessionId: string,
  onTerminal: (t: TurnTerminal) => void,
  baselineOverride?: number,
): () => void {
  let settled = false;
  // 基线覆盖（1.10.0 draft 接管）：缺省 = attach 时刻最大 rowid（F1 回合界定——自动
  // 执行链 attach 先于 startTurn，基线之上必然只有本回合行）；覆盖 = 显式值（draft
  // 接管在回合开始后才 attach——warm 池秒级开流，attach 基线会吞掉在途流行；执行
  // 会话是 startTask 新建的单任务会话，无历史 agent 行，基线 0 安全）
  const baseline = baselineOverride ?? sessionMaxRowId(sessionId);
  const timer = setInterval(() => {
    if (settled) return;
    const row = latestAgentStreamRow(sessionId, baseline);
    if (!row || row.status === 'streaming') return;
    settled = true;
    clearInterval(timer);
    const error = terminalErrorFor(row.id);
    onTerminal({
      status: row.status === 'done' ? 'done' : row.status === 'failed' ? 'failed' : 'aborted',
      ...(error !== undefined ? { error } : {}),
    });
  }, TURN_POLL_MS);
  timer.unref?.();
  return () => {
    settled = true;
    clearInterval(timer);
  };
}

type EventRow = { rid: number; event_type: string; payload_json: string };

/**
 * 会话尾部增量（进度拍原料）：message_events 按 rowid 单调游标（RF#5 lastSeq——
 * rowid 是插入序全序键，天然单调不丢）。excerpt 取批内末条可读文本
 * （text_delta / final.body / tool_call_start 工具名），恒非空兜底占位。
 * 导出供真 DB 回归锁直测（delegation-ports.test）。
 */
export function sessionTailProduct(sessionId: string, afterRowId: number): DelegationTail | null {
  const rows = getDb()
    .prepare(
      `SELECT e.rowid AS rid, e.event_type, e.payload_json FROM message_events e
       JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.rowid > ?
       ORDER BY e.rowid ASC`,
    )
    .all(sessionId, afterRowId) as EventRow[];
  if (rows.length === 0) return null;
  let lastSeq = afterRowId;
  let excerpt = '';
  for (const r of rows) {
    lastSeq = r.rid;
    const p = JSON.parse(r.payload_json) as Record<string, unknown>;
    if (r.event_type === 'text_delta' && typeof p.delta === 'string' && p.delta.trim()) {
      excerpt = p.delta;
    } else if (r.event_type === 'final' && typeof p.body === 'string' && p.body.trim()) {
      excerpt = p.body;
    } else if (r.event_type === 'tool_call_start' && typeof p.toolName === 'string') {
      excerpt = `调用工具 ${p.toolName}`;
    }
  }
  return { lastSeq, excerpt: excerpt.trim() || '（无文本增量）' };
}

export interface WireDelegationPortsOpts {
  /** 当前连接惰性取用（连接随 hubConfigure/Forget 重建——端口不持有过期引用） */
  clientGetter: () => HubClient | null;
  /** 本机 nodeId（task.list 结果过滤——hub 返回所在组全部中断任务，只恢复派给本机的） */
  selfNodeId: () => string | null;
  /** 设置实时读取（hub/index 持 settings store——开关/并发上限即时生效） */
  settings: () => HubDelegationSettings;
}

/**
 * agent 实例解析：agentSlug 匹配工作空间成员（按定义 slug）；缺省 → 工作空间默认
 * agent（须仍是在册成员——跨空间脏默认值拒绝）；均无 → null。
 * 名单排除（§3.3(c)，R9）：不可用的成员不参与解析——slug 命中与默认智能体兜底两条都
 * 「当作找不到」返回 null，由委派执行器既有的「找不到智能体」拒绝分支接管。
 * 导出供真 DB 回归锁直测（delegation-ports.test）。
 */
export function resolveAgentInstanceProduct(workspaceId: string, agentSlug: string | undefined): string | null {
  const members = listAvailableMembers(workspaceId);
  if (agentSlug !== undefined) {
    const hit = members.find((m) => getAgentDefinition(m.agentDefinitionId)?.slug === agentSlug);
    return hit?.instanceId ?? null;
  }
  const fallback = getWorkspace(workspaceId)?.defaultAgentInstanceId ?? null;
  return fallback && members.some((m) => m.instanceId === fallback) ? fallback : null;
}

/**
 * M5.3 团队成员按名解析：目标 ws 成员表按 agentName 匹配（镜像成员以 agentName
 * 为键——外派 team.members 名单与快照名同口径）；无 → null。
 * 名单排除（§3.3(c)，R9）同上：不可用的成员当作找不到。
 * 导出供真 DB 回归锁直测（delegation-ports-session.test）。
 */
export function resolveAgentInstanceByNameProduct(workspaceId: string, agentName: string): string | null {
  return listAvailableMembers(workspaceId).find((m) => m.agentName === agentName)?.instanceId ?? null;
}

/**
 * L0 权限档位生产接线（T10）：接既有写授权管理器（sandbox/write-grant.ts——授权卡
 * sandbox:grantWrite / sandbox:denyWrite 同一 API 面，不新造权限子系统）。三档映射
 * 单源 run-policy.planRunPolicy：
 *   readonly → clearSessionGrants（零会话级写授权显式化；行为约束在 runner 侧
 *              prompt 前缀——任务书降级裁定，见 run-policy.ts 头注）
 *   sandbox  → grantWriteDirs('session', sid, [镜像工作空间目录])——会话级预授予，
 *              随 deleteSession 清理；经 handleNetTrustOp 两层合成（session ∪
 *              workspace，含 dispatch 子链流）流进运行时 extraDirs
 *   confirm  → 不动授权面（不自动拒，现状默认）
 * 悬挂 sessionId / 工作空间缺失 → 静默跳过（预配不阻断委派链，越界写自然回落
 * 既有授权卡等待语义）。导出供真 DB 回归锁直测（delegation-ports.test）。
 */
export function applyRunPolicyProduct(sessionId: string, tier: PermissionTier): void {
  const plan = planRunPolicy(tier);
  if (plan.grant === 'none') return;
  if (plan.grant === 'clear-session') {
    clearSessionGrants(sessionId);
    return;
  }
  const session = getSession(sessionId);
  const wsDir = session ? (getWorkspace(session.workspaceId)?.directoryPath ?? null) : null;
  if (wsDir === null) {
    logger.warn('权限档位预授予跳过（会话或工作空间目录缺失）', { sessionId, tier });
    return;
  }
  grantWriteDirs('session', sessionId, [wsDir]);
}

/**
 * L1b 等待信号生产接线（M2.1 T11）：真源=write-blocked-emit 未决写授权登记
 * （主进程镜像，grant/deny 处置清除 + 15min TTL）；门控=会话最新顶层 agent 流行
 * status='streaming'——回合已终态的陈旧登记不误报（TTL 窗口内 covered 轮询路径
 * 主进程不可观测，此门控消化其残留）。信号源探索结论详见 task-11-report.md：
 * 写授权 pending 此前无主进程查询口（pending 态只在 renderer store 与子进程
 * 等待循环），本接线即「最小真源」——不造新 IPC 面。导出供真 DB 回归锁直测。
 */
export function sessionWaitingProduct(sessionId: string): { waiting: boolean; summary: string } {
  try {
    const pending = listPendingPermissions(sessionId);
    const legacy = pending.length === 0 ? listPendingWriteBlocked(sessionId) : [];
    if (pending.length === 0 && legacy.length === 0) return { waiting: false, summary: '' };
    const row = latestAgentStreamRow(sessionId, 0);
    if (!row || row.status !== 'streaming') return { waiting: false, summary: '' };
    const s = pending[0];
    const name = s?.agentName ?? legacy[0]?.sourceAgentName ?? null;
    const who = name !== null ? `${name} 等待写授权` : '等待写授权';
    const command = s?.command ?? legacy[0]?.command ?? '';
    const what = command !== '' ? command : s ? s.resource.targets.map((target) => target.display).join('、') : legacy[0]!.dirs.join('、');
    return { waiting: true, summary: `${who}：${what}` };
  } catch (err) {
    logger.warn('等待信号查询失败（降级不检测）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { waiting: false, summary: '' };
  }
}

// ── v2 生命周期接线产品（P2 worker-runner）───────────────────────────────────
//
// lifecycle-runs 经本装配进入委派链（delegation-runner 零 import——S2 端口注入
// 纪律，fake-ports 可测性保持）。隔离面：lifecycle-runs 本就是 runtime 子进程
// 静态图内模块（task-tools 链，sink 容器未装配时 no-op 的子进程安全设计），
// 此处新增 import 不引入 electron 运行期依赖（runtime-child-electron-isolation
// 锁保持绿）。taskId 形参一律是 runner 的 taskId（= delegation id），行解析复用
// S4 的 role 感知反查单源。

/**
 * delegation id → 本地承接行回写 execution_session_id（幂等；同值零写）。
 * request_human 按执行会话反查任务的锚点——缺它请求落会话级（task_id NULL）、
 * S2 桥 delegation 判定失败、task.intervene 永不上行（E2E 实证根因 1）。
 * 导出供真 DB 回归锁直测。
 */
export function linkExecutionSessionProduct(delegationId: string, sessionId: string): void {
  const row = findTaskByDelegationId(delegationId, 'worker');
  if (row === null) {
    logger.warn('v2 接线跳过：delegation 无本地承接行', { delegationId, sessionId });
    return;
  }
  if (row.executionSessionId === sessionId) return;
  updateTask(row.id, { executionSessionId: sessionId });
}

/**
 * 本地承接行 startRun {trigger:'initial', executionSessionId}（幂等 ensure 语义
 * 由 lifecycle-runs 保证；in_progress 投影与 wrapWorkerStore 收敛无冲突——
 * ensureRow 落行即 in_progress，同态跳过）。导出供真 DB 回归锁直测。
 */
export function startLifecycleRunProduct(delegationId: string, sessionId: string): void {
  const row = findTaskByDelegationId(delegationId, 'worker');
  if (row === null) {
    logger.warn('v2 接线跳过：delegation 无本地承接行', { delegationId, sessionId });
    return;
  }
  startRun(row.id, { trigger: 'initial', executionSessionId: sessionId });
}

/**
 * 任务未决非验收人工请求计数（settleRun done 守卫数据源——等待人工的回合不
 * 误报 done）。按 task 键计数（覆盖 run 绑定与 task 绑定两种落行形态）；
 * 无承接行 / 无请求 → 0。导出供真 DB 回归锁直测。
 */
export function pendingHumanRequestsProduct(delegationId: string): number {
  const row = findTaskByDelegationId(delegationId, 'worker');
  if (row === null) return 0;
  return countPendingNonAcceptanceByTask(row.id);
}

/**
 * 兜底提交（2026-11-19 D3-C）：回合正常结束但承接行仍 in_progress（执行 agent
 * 没调 submit_task——工具缺失/模型遗忘）时，以回合摘要自动提交，再走停靠等
 * 发起方验收。此前直接上报 done → 发起方兜底 completed，两段式永不发生
 * （实测 T-034）。返回 false = 无可提交（无承接行 / 非执行态）。
 */
export function autoSubmitWorkerTaskProduct(
  delegationId: string,
  summary: string,
): boolean {
  const row = findTaskByDelegationId(delegationId, 'worker');
  if (row === null) return false;
  if (row.status !== 'in_progress' && row.status !== 'waiting_human') return false;
  try {
    submitRun(row.id, { summary });
    return true;
  } catch (err) {
    // 迟到/竞态（已 submitted/已终态）——落 warn 不阻断既有终态链
    logger.warn('兜底提交失败（状态以先落者为准）', {
      delegationId,
      taskId: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// ── 远端会话步 2：干预桥会话键端口的产品实现 ─────────────────────────────────
//
// 桥的 RemoteInterveneBridgePorts 在步 2 增 remoteOwnerOf / lfGroupOfOwner 两个可选
// 会话键端口（未装配时会话键路径静默，与「未登记」同形）。产品实现单点住本文件；
// 装配点 hub/index.ts 的 ensureRemoteInterveneBridge（该文件归步 2 的 B4 任务，接线
// 随其落地——wireSessionKeyBridgePorts 供其一行展开）。

/** 会话归属查询（session_remote_owners 直读——storage 层单源 getRemoteOwner） */
export function remoteOwnerOfProduct(
  sessionId: string,
): { ownerNodeId: string; groupId: string | null } | null {
  return getRemoteOwner(sessionId);
}

/**
 * lf 组解析产品：会话归属行 group_id 为空（步 1 回填路径）时回落——「本机是成员 ∧
 * leaderNodeId === ownerNodeId ∧ mode !== 'peer'」的组 id。组清单唯一来源是 hub RPC
 * group.list（网络边界）——离线 / 失败一律 null 降级不抛（桥按「回落不到」落降级
 * 里程碑转本地等待）。mode 缺省按 leader-follower 兜底（协议 GroupInfo.mode 旧 hub
 * 不回该字段的既有口径）。
 */
export function lfGroupOfOwnerProduct(input: {
  clientGetter: () => HubClient | null;
  selfNodeId: () => string | null;
}): (ownerNodeId: string) => Promise<string | null> {
  return async (ownerNodeId) => {
    const client = input.clientGetter();
    const self = input.selfNodeId();
    if (client === null || client.state() !== 'online' || self === null) return null;
    try {
      const res = await client.request<GroupListRes>(RPC.group.list, {});
      const hit = res.groups.find(
        (g) =>
          g.leaderNodeId === ownerNodeId &&
          (g.mode ?? 'leader-follower') !== 'peer' &&
          g.members.some((m) => m.nodeId === self),
      );
      return hit?.groupId ?? null;
    } catch (err) {
      logger.warn('lf 组解析失败（降级为找不到，会话键干预转本地等待）', {
        ownerNodeId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };
}

/** 干预桥会话键端口的装配对（ensureRemoteInterveneBridge 一行展开用）；
 *  NonNullable 收紧——本装配恒提供两个端口（接口上的可选性面向旧装配） */
export function wireSessionKeyBridgePorts(input: {
  clientGetter: () => HubClient | null;
  selfNodeId: () => string | null;
}): {
  remoteOwnerOf: NonNullable<RemoteInterveneBridgePorts['remoteOwnerOf']>;
  lfGroupOfOwner: NonNullable<RemoteInterveneBridgePorts['lfGroupOfOwner']>;
} {
  return {
    remoteOwnerOf: remoteOwnerOfProduct,
    lfGroupOfOwner: lfGroupOfOwnerProduct(input),
  };
}

export function wireDelegationRunnerPorts(opts: WireDelegationPortsOpts): DelegationRunPorts {
  const { clientGetter, selfNodeId, settings } = opts;
  return {
    settings,
    findWorkspaceByName(name) {
      return listWorkspaces().find((w) => w.name === name) ?? null;
    },
    resolveAgentInstance: resolveAgentInstanceProduct,
    resolveAgentInstanceByName: resolveAgentInstanceByNameProduct,
    applyRunPolicy: applyRunPolicyProduct,
    createDelegatedSession(input) {
      // M5.3 多成员版（团队外派）：members 在场 → kind='task_execution' 多成员
      // collab 会话（createCollabSession members 目标：去重 + leader 越集 +
      // 成员存在性校验 + is_leader 快照写入——与本地建会临时组队同链路）
      let sessionId: string;
      if (input.members) {
        const leader = input.members.find((m) => m.isLeader);
        if (!leader) throw new Error('团队委派建会缺少 leader（runner 侧已校验恰一名——不可达防御）');
        sessionId = createCollabSession(input.workspaceId, input.title, {
          type: 'members',
          instanceIds: input.members.map((m) => m.instanceId),
          leaderInstanceId: leader.instanceId,
        }, { kind: 'task_execution' }).id;
      } else {
        // MC1：单 agent 目标（is_leader=1）+ 标题=任务书摘要。kind 必须显式
        // task_execution（2026-11-19 实机：此前漏传 → 建 chat 会话，执行 agent
        // 无任务上下文/零工具调用，回合结束直接上报 done——发起方兜底 completed，
        // 两段式验收永不发生。团队分支 241950b2 起已正确传 kind，单 agent 分支同齐）
        sessionId = createCollabSession(input.workspaceId, input.title, {
          type: 'agent',
          instanceId: input.memberInstanceId!,
        }, { kind: 'task_execution' }).id;
      }
      // 不可删：与 executor K10 同口径——外派建会不广播则 IM 视图看不到新会话（用户实测报障）
      broadcastSessionListChanged();
      // 终审修复 B2：无团多成员会话的 leader 基础作用域重配与两个 IPC handler、
      // 子节点 session.open 同口径（multi-member 分支建的是多成员 collab 会话；
      // 单 agent 分支由实现内部按成员数跳过——同一函数、零特判）。
      // 复审后小项 ①：同形各自兜底——会话已建、广播已发，重配抛错再上抛会让本次
      // 委派整体失败（执行方把委派重来一遍、再建一个会话）。失败只留痕、建会照常生效。
      try {
        maybeReconfigureBaseLeader(sessionId);
      } catch (err) {
        logger.warn('外派建会收尾 leader 重配失败（会话已建，忽略）', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return sessionId;
    },
    registerRemoteOwner(input) {
      // 复验缺陷 D8（hub 1.15 Task 13）：平行草稿接管的时序是「任务书行先落库、会话后登记」
      // ——本机 executor 安排执行时落的 owner 行，直落行挂钩不认（那时会话还没登记），
      // 这一行零事件、主节点 session.events 的第一页拿不到任务书头。首次登记后立刻给该
      // 会话登记之前已落库的零事件 owner / system 行补 direct_body（叶子直写库、不推送）。
      // 只在首次登记时补：已登记的会话从登记起就被挂钩覆盖，行一落库 direct_body 就进了
      // 事件缓冲（50ms 批落盘）——此时再按「库里零事件」补一条，会和缓冲里那条待落盘的
      // 挂钩事件重复：同一条消息线上有两份 direct_body（补写的那条直接落库、落成 seq 0；缓冲里
      // 那条挂钩事件在落盘时才按 MAX(seq)+1 算 seq、落成 seq 1——不会撞 UNIQUE）。重启后的再次
      // 接管（adoptDraftExecution 续跑）会再登记一次，正是这条路径；挂钩追加失败而缺事件的行
      // 由每次启动先于再次接管的启动回填兜住。
      const alreadyRegistered = isRemoteOwnedSession(input.sessionId);
      upsertRemoteOwner(input);
      if (alreadyRegistered) return;
      try {
        const result = backfillDirectBodyEvents({ sessionId: input.sessionId });
        for (const failure of result.failures) {
          logger.warn('登记所有者后补直落行事件失败（跳过该行继续）', {
            sessionId: input.sessionId,
            messageId: failure.messageId,
            error: failure.error instanceof Error ? failure.error.message : String(failure.error),
          });
        }
      } catch (err) {
        // 登记已经生效：补事件是存量行的补全，失败只留痕（下次启动的回填会再补）
        logger.warn('登记所有者后补直落行事件失败（登记已生效，忽略）', {
          sessionId: input.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    startTurn: async (input) => {
      // D6 boot 竞态守卫：RouterService lazy 启动前 sendUserMessage 会「路由目标已解析
      // 但 RouterService 未就绪，消息跳过派发」——消息落库但永无回合（幽灵 running）。
      // 此处显式拒绝，把等待/重试责任交还 delegation-runner（退避重试）。
      if (!getRouterService()) {
        throw new Error('RouterService 未就绪（boot 竞态），回合未注入');
      }
      // 接待者不可用 → 显式失败（2026-12-05 插件总闸，设计 §3.3）：系统 kickoff 的路由目标不可用时
      // sendUserMessage 只跳过派发、不抛（启动 / 恢复在入口拒绝）——放到这里就是「消息落库、
      // startTurn resolve、永无回合」。两处判定：
      //   发送前：mention 的成员（团队外派首回合 = 队长）里有一个不可用就拒绝——kickoff 不发，零副作用
      //   发送后：sendUserMessage 返回 readOnly（会话没有可用成员——单智能体会话的执行者不可用，
      //          或成员行已全部失效）→ 拒绝；此时 kickoff 行已落库，是这条裁定接受的代价
      // 抛错即可：退避重试 / 上报失败由 delegation-runner 既有机制接管。
      const mentioned = input.mentionedInstanceIds ?? [];
      if (mentioned.some((id) => memberUnavailableReason(id) !== null)) {
        throw new Error(RECEIVER_UNAVAILABLE_MSG);
      }
      const result = await sendUserMessage({
        sessionId: input.sessionId,
        body: input.body,
        systemKickoff: true,
        // M5.3 团队外派首回合：mention leader 显式路由接待（pickRoutingTarget
        // mention 优先——与本地 executor sendKickoff 同机制接入 delegated 链路）
        ...(input.mentionedInstanceIds !== undefined
          ? { mentionedInstanceIds: input.mentionedInstanceIds }
          : {}),
      });
      if (result.readOnly) {
        throw new Error(RECEIVER_UNAVAILABLE_MSG);
      }
    },
    injectSteer: (sessionId, body) => {
      // T11 超时保守指令注入：复用 routeUserChat 的 steer 分流（活跃流期间
      // !systemKickoff 用户消息注入当前流——systemKickoff:true 会开新回合反而
      // 违背「注入当前等待中的回合」语义）。fire-and-forget，异常仅记日志
      // （双倍超时兜底链不依赖本注入的成功送达）。
      void sendUserMessage({ sessionId, body }).catch((err: unknown) => {
        logger.warn('超时保守指令注入失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    sessionWaiting: sessionWaitingProduct,
    stopSession(sessionId) {
      const stopped = getRouterService()?.stopAll(sessionId);
      logger.info('委派取消停跑', { sessionId, stopped });
    },
    watchTurn: watchTurnProduct,
    sessionTail: sessionTailProduct,
    report: (taskId: string, payload: TaskReportPayload) => {
      const client = clientGetter();
      return Promise.resolve(client ? client.sendRes(taskId, TASK_WIRE.report, payload) : false);
    },
    listInterruptedDelegations: async () => {
      const client = clientGetter();
      if (!client) return [];
      const res = await client.request<{
        tasks: Array<{ taskId: string; title: string; workspaceName: string; targetNodeId: string }>;
      }>(TASK_RPC.list, { status: 'interrupted' });
      const me = selfNodeId();
      return res.tasks
        .filter((t) => me === null || t.targetNodeId === me)
        .map((t) => ({ taskId: t.taskId, title: t.title, workspaceName: t.workspaceName }));
    },
    // ── 1.10.0 平行模式草稿端口（spec 2026-11-05 §5.2）────────────────────────
    resolveBindingWorkspace(groupId) {
      const binding = createGroupBindingStore(getDb()).get(groupId);
      if (binding === null) return null;
      const ws = getWorkspace(binding.workspaceId);
      return ws ? { workspaceId: ws.id, workspaceName: ws.name } : null;
    },
    insertDraftTaskRow(input) {
      try {
        const row = insertTask({
          workspaceId: input.workspaceId,
          title: input.title,
          description: input.description,
          status: 'draft',
          priority: input.priority,
          creatorUserId: 'owner',
          origin: 'peer_draft',
          delegationId: input.delegationId,
          routing: { mode: 'node', groupId: input.groupId, targetNodeId: selfNodeId() ?? '' },
        });
        return { localTaskId: row.id };
      } catch (err) {
        logger.warn('平行草稿落板失败', {
          taskId: input.delegationId,
          workspaceId: input.workspaceId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    },
    findDraftRow(delegationId) {
      const row = getDb()
        .prepare('SELECT id, status, execution_session_id FROM tasks WHERE delegation_id = ?')
        .get(delegationId) as { id: string; status: string; execution_session_id: string | null } | undefined;
      return row ? { id: row.id, status: row.status, executionSessionId: row.execution_session_id } : null;
    },
    selfNodeId,
    linkExecutionSession: linkExecutionSessionProduct,
    startLifecycleRun: startLifecycleRunProduct,
    pendingHumanRequests: pendingHumanRequestsProduct,
    autoSubmitWorkerTask: autoSubmitWorkerTaskProduct,
    // 远端会话步 2：重连重发会话键 pending 干预（桥导出；armed 槽未装配时 no-op——
    // ensureRemoteInterveneBridge 先于 startClient 装配，handleOnline 触发时已在册）
    resendPendingSessionIntervenes: () => resendPendingSessionIntervenes(),
  };
}
