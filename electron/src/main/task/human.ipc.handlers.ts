// electron/src/main/task/human.ipc.handlers.ts
//
// human: 命名空间 IPC（任务生命周期 v2 Task 16，spec §6 HITL IPC 面）+
// 生命周期服务装配点。三通道 + 两推送 + 定时器：
//   - human:list      人工请求列表（sessionId/taskId 过滤 + status pending|all）
//   - human:answer    答复（question / manual_action / tool_gate；acceptance 走
//                     task:accept / task:reject——answerHuman 通道守卫）
//   - human:attention 会话注意力聚合（waiting / submitted / executorSubmitted / failed）
//   - 推送 human:changed / task:runChanged：sink 注册（lifecycle-runs setter 注入，
//     服务层零 electron 依赖——子进程可达隔离约束）
//   - 装配：boot recoverOrphanToolGates（重启孤儿 tool_gate 置 expired）+
//     60s interval sweepHumanTimeouts（人工请求超时五策略）
//
// 本模块顶层 import electron（ipcMain），铁定主进程专属——不进 runtime 子进程图
// （write-blocked-emit 禁入断言的隔离锁同款先例）。
import { ipcMain } from 'electron';
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { loadElectronApis } from '../electron-access';
import { createHubConfigStore } from '../hub/config-store';
import {
  answerHuman,
  emitHumanChanged,
  setHumanChangedSink,
  setTaskRunChangedSink,
  type HumanAnswerInput,
} from './lifecycle-runs';
import { sweepHumanTimeouts } from './human-timeout-sweeper';
import { sweepRunOrphans } from './run-orphan-sweeper';
// Q4（2026-11-20 拍板）：远端代答成功后留痕里程碑（bridge 单源——delegation_milestone 写入面）
import { writeOriginAnsweredMilestone } from '../hub/remote-intervene-bridge';
import { recoverOrphanToolGates, setToolGateHumanSink } from '../sandbox/write-blocked-emit';
import {
  getHumanRequest,
  listRequests,
  tryAnswer,
  type HumanRequestRow,
} from '../storage/tasks/human-requests-repo';
import { findRemoteBindingByRemoteSessionId } from '../storage/sessions/remote-bindings';
import { SESSION_ANSWER_TEXT_MAX } from '../hub/session-wire';
import { toInterventionAnswer } from './intervention-answer-mapping';
import { getTask } from '../storage/tasks/repo';

/** 推送到当前主窗口 renderer（session-service pushToMainWindow 同法：按推送时点
 *  动态解析当前窗口——窗口销毁重建不断链；非主进程环境静默跳过） */
function pushToMainWindow(channel: string, ...args: unknown[]): void {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return;
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  win.webContents.send(channel, ...args);
}

/** 未配置 hub 时的本地答复节点标识（answered_by_node_id 落账） */
const LOCAL_NODE_ID = 'local';

/** 答复者节点标识：hub 已配置且有 nodeId 用自身节点 id，否则 'local' */
function resolveLocalNodeId(): string {
  try {
    return createHubConfigStore(getDb()).read()?.nodeId ?? LOCAL_NODE_ID;
  } catch {
    return LOCAL_NODE_ID;
  }
}

/** attention 单会话聚合值（HumanApiSurface.attention 的 Record 值形状） */
export interface SessionAttention {
  waiting: number;
  submitted: boolean;
  executorSubmitted: boolean;
  failed: boolean;
  /** 会话存在未闭合周期（open cycle_anchor 行）——徽标「运行中」优先信号 */
  cycleOpen: boolean;
}

/**
 * 会话注意力聚合（human:attention 数据面，导出供测试直调）。
 * 三条轻量 SQL 内存合并（避免巨型 JOIN，brief Step 3）：
 *   1) waiting：pending 人工请求（kind != 'acceptance'——验收单不折叠加急）
 *      按 session 计数，JOIN sessions 限定 workspace
 *   2) 任务面：workspace 内 execution_session_id 非空且 status 属
 *      submitted / failed 的任务行（归档排除）。submitted 的验收方判定：
 *      delegation_role IS NULL（本机任务）或 'out'（外派他人——本机是验收方）
 *      → submitted=true；delegation_role='in'（承接外派——本机是执行方）
 *      → executorSubmitted=true；failed（非派发链）→ failed=true。
 *      origin='dispatch' 的行一律不设标记：submitted 是违反不变量（T5-R3），
 *      failed 是链自己的结局（2026-11-30 裁定 B）——链失败由队长汇总卡 / 失败
 *      回执 / 运行面板呈现，会话徽标只留给看板任务与等人 / 待验收。否则子 agent
 *      抖动一次、队长重派成功后旧链会永久挂红（验收测试 1-6 实录）
 *   3) 周期面：workspace 会话的 cycle_anchor 行（JOIN sessions 限定 workspace）
 *      body JSON 解析出 status='open' → cycleOpen=true（锚点行数=周期数，
 *      个位到十位数，内存解析无压力；坏载荷行跳过——宁降级不造假）
 * 只输出至少有一个信号的会话（零信号会话不占位）。
 */
export function aggregateAttention(workspaceId: string): Record<string, SessionAttention> {
  const out: Record<string, SessionAttention> = {};
  const ensure = (sessionId: string): SessionAttention => {
    const existing = out[sessionId];
    if (existing) return existing;
    const fresh: SessionAttention = {
      waiting: 0,
      submitted: false,
      executorSubmitted: false,
      failed: false,
      cycleOpen: false,
    };
    out[sessionId] = fresh;
    return fresh;
  };

  const waitingRows = getDb()
    .prepare(
      `SELECT hr.session_id AS sessionId, COUNT(*) AS n
       FROM human_requests hr JOIN sessions s ON s.id = hr.session_id
       WHERE s.workspace_id = ? AND hr.status = 'pending' AND hr.kind != 'acceptance'
       GROUP BY hr.session_id`,
    )
    .all(workspaceId) as Array<{ sessionId: string; n: number }>;
  for (const row of waitingRows) ensure(row.sessionId).waiting = row.n;

  const taskRows = getDb()
    .prepare(
      `SELECT execution_session_id AS sessionId, status, delegation_role AS role, origin
       FROM tasks
       WHERE workspace_id = ? AND execution_session_id IS NOT NULL
         AND status IN ('submitted', 'failed') AND archived_at IS NULL`,
    )
    .all(workspaceId) as Array<{
    sessionId: string;
    status: string;
    role: string | null;
    origin: string;
  }>;
  for (const row of taskRows) {
    // 派发链的行一律零标记，且跳过挪到 ensure 之前（T5-R4 推迟项一并做掉）：
    // 只有派发链信号的会话不该占一条零信号条目
    if (row.origin === 'dispatch') continue;
    if (row.status === 'failed') {
      ensure(row.sessionId).failed = true;
      continue;
    }
    if (row.role === 'in') ensure(row.sessionId).executorSubmitted = true;
    else ensure(row.sessionId).submitted = true; // 本机任务（NULL）或外派他人（'out'）——本机是验收方
  }

  // 周期面：open 锚点行 → cycleOpen（锚点 body 与 cycle-state.ts 写入端同契约；
  // 独立防御解析——status 枚举外 / 非 JSON 一律跳过，不因坏行误标运行中）
  const anchorRows = getDb()
    .prepare(
      `SELECT m.session_id AS sessionId, m.body AS body
       FROM messages m JOIN sessions s ON s.id = m.session_id
       WHERE s.workspace_id = ? AND m.sender = 'system' AND m.event_type = 'cycle_anchor'`,
    )
    .all(workspaceId) as Array<{ sessionId: string; body: string }>;
  for (const row of anchorRows) {
    let body: unknown;
    try {
      body = JSON.parse(row.body);
    } catch {
      continue;
    }
    if (
      typeof body === 'object' &&
      body !== null &&
      (body as Record<string, unknown>)['status'] === 'open'
    ) {
      ensure(row.sessionId).cycleOpen = true;
    }
  }
  // 零信号条目一律不占位（模块头契约；派发链跳过 ensure 后仍兜底防回归）
  for (const [sessionId, att] of Object.entries(out)) {
    if (
      att.waiting === 0 &&
      !att.submitted &&
      !att.executorSubmitted &&
      !att.failed &&
      !att.cycleOpen
    ) {
      delete out[sessionId];
    }
  }
  return out;
}

// ── 跨节点代答路由（P2 S6，spec 2026-11-13 §8.6 发起方侧）───────────────────
//
// 镜像行（origin_node_id 非空——S5 发起方镜像消费落的行）的答复不投本地
// answerHuman（本地无执行、注入无落点），改转 hub task.answer（结构化
// interventionId+answer；hub 权威校验 + first_wins 收敛）→ 对端 worker 经
// interventionAnswered 事件统一路由。远端会话步 2（设计 §6.3）增会话键分支：
// session.intervention 镜像落卡的行（delegation_id 空 ∧ remote_session_ref 非空）
// 经 session.answer 送回所有者节点。两个转发器与 presence 快照均由 hub 域注入
// （ipc/index.ts 装配——两域模块零 import hub/index，防循环）；未注入（hub 域
// 未装配，测试/单机）时镜像行人话拒 / originNodeName 降级 null。

/** 镜像行代答转发入参（hub task.answer 新形态载荷的发起方投影） */
export interface MirrorAnswerForwardInput {
  delegationId: string;
  remoteId: string;
  answer: HumanAnswerInput;
}

/** hub task.answer 响应 disposition（协议 TaskAnswerRes） */
export type MirrorAnswerDisposition = 'granted' | 'denied' | 'stale' | 'answered';

let mirrorAnswerForwarder:
  | ((input: MirrorAnswerForwardInput) => Promise<MirrorAnswerDisposition>)
  | null = null;

/** hub 域注入点（ipc/index.ts 装配；null 注销） */
export function setMirrorAnswerForwarder(
  fn: ((input: MirrorAnswerForwardInput) => Promise<MirrorAnswerDisposition>) | null,
): void {
  mirrorAnswerForwarder = fn;
}

/** 会话键镜像行代答转发入参（session.answer 载荷的发起方投影，远端会话步 2） */
export interface SessionAnswerForwardInput {
  groupId: string;
  /** 所有者节点 id（绑定行 node_id——hub 按 targetNodeId 鉴权） */
  targetNodeId: string;
  /** 对端会话 id（镜像行 remote_session_ref → session.answer 的 sessionId） */
  remoteSessionRef: string;
  /** 对端 interventionId（镜像行 remote_id） */
  remoteId: string;
  answer: HumanAnswerInput;
}

let sessionAnswerForwarder:
  | ((input: SessionAnswerForwardInput) => Promise<'answered' | 'stale'>)
  | null = null;

/** hub 域注入点（ipc/index.ts 装配；null 注销） */
export function setSessionAnswerForwarder(
  fn: ((input: SessionAnswerForwardInput) => Promise<'answered' | 'stale'>) | null,
): void {
  sessionAnswerForwarder = fn;
}

/** hub 在线节点快照提供者（hub/index hubGetPresenceNodes 同形；A3/F3 注入化——
 *  原顶层 import hub/index 违反两域零 import 纪律） */
export type HubPresenceProvider = () => Array<{ nodeId: string; nodeName: string; at?: number }>;

let presenceProvider: HubPresenceProvider | null = null;

/** hub 域注入点（ipc/index.ts 装配；null 注销；未注入 → originNodeName 降级 null） */
export function setPresenceNodesProvider(fn: HubPresenceProvider | null): void {
  presenceProvider = fn;
}

/** hub 在线节点快照名解析（presence seed；离线/未知节点 → null） */
function originNodeNameOf(nodeId: string): string | null {
  try {
    return presenceProvider?.().find((n) => n.nodeId === nodeId)?.nodeName ?? null;
  } catch {
    return null;
  }
}

/** human:list 线上行（repo 行 + S6 镜像行附加键；renderer types.d.ts 同形可选） */
export type HumanRequestWireRow = HumanRequestRow & {
  /** 镜像行来源节点名（presence 快照解析；离线/未知 → null） */
  originNodeName?: string | null;
  /** 镜像行属平行组（peer 判定见 projectHumanListRows 头注） */
  peerMirror?: boolean;
  /** 本端是否可裁决（spec 2026-11-18 DEC-2）：仅 acceptance 行有 false 值
   *  （任务 delegation_role='in' = 执行方，等待发起方）；其他 kind 恒 true。 */
  canDecide?: boolean;
};

/** 验收裁决权判定（spec 2026-11-18 DEC-1）：执行方（role='in'）无裁决权 */
function canDecideRow(row: HumanRequestRow): boolean {
  if (row.kind !== 'acceptance' || row.taskId === null) return true;
  const task = getTask(row.taskId);
  return task?.delegationRole !== 'in';
}

/**
 * human:list 投影（S6 renderer 数据面）：镜像行附 `originNodeName`（远端来源
 * 徽标「来自 {节点}」文案源——presence 快照名解析，离线节点缺省）与
 * `peerMirror`（peer 判定 = 外派行 origin='peer_draft'——平行组草稿行唯一
 * 携带该 origin〔draft 仅 peer 组合法，组模式建组时定型不可变〕，本地持久、
 * 零 hub RPC 依赖；与 delegation-sync isPeerGroup 判组语义一致）。本地行零附加键。
 */
export function projectHumanListRows(rows: HumanRequestRow[]): HumanRequestWireRow[] {
  return rows.map((row) => {
    const canDecide = canDecideRow(row);
    if (row.originNodeId === null || row.remoteId === null) {
      return canDecide ? row : { ...row, canDecide: false };
    }
    const task = row.taskId !== null ? getTask(row.taskId) : null;
    return {
      ...row,
      originNodeName: originNodeNameOf(row.originNodeId),
      ...(task?.origin === 'peer_draft' ? { peerMirror: true } : {}),
      ...(canDecide ? {} : { canDecide: false }),
    };
  });
}

/**
 * 代答路由（human:answer 通道单点，导出供测试直调）：
 *   - 本地行（origin_node_id 空）→ 既有 answerHuman 直达（零变化）
 *   - 会话键镜像行（delegation_id 空 ∧ remote_session_ref 非空——session.intervention
 *     镜像落卡，远端会话步 2）→ session.answer 转发器送回所有者节点；成功后本地
 *     镜像行落 answered（无任务行、不写留痕里程碑）
 *   - 镜像行 × 平行组（外派行 origin='peer_draft'）→ 人话拒（双层防线主进程
 *     层——UI 无入口 + hub forbidden 三层兜底）
 *   - 镜像行 × 主从组 → hub task.answer { taskId: delegation_id,
 *     interventionId: remote_id, answer }；成功后本地镜像行落 answered
 *     （tryAnswer 原子门闩 + human:changed 推送——面板原地收敛）；hub stale /
 *     对端错误人话回 renderer（面板 ErrorLine），行保持 pending 可重试。
 */
export async function answerHumanRouted(
  requestId: string,
  answer: HumanAnswerInput,
  message?: string,
): Promise<{ disposition: 'answered' | 'stale' }> {
  if (typeof requestId !== 'string' || requestId === '') throw new Error('requestId 缺失');
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    throw new Error('answer 非法');
  }
  if (message !== undefined && typeof message !== 'string') throw new Error('message 非法');
  const merged: HumanAnswerInput =
    message !== undefined && message !== ''
      ? { ...answer, text: answer.text !== undefined && answer.text !== '' ? `${answer.text}\n${message}` : message }
      : answer;

  const req = getHumanRequest(requestId);
  if (req === null) throw new Error(`人工请求 ${requestId} 不存在`);
  // 直接条件（非布尔旗标）保住 originNodeId/remoteId 的 else 路径类型收窄
  if (req.kind === 'acceptance' || req.originNodeId === null || req.remoteId === null) {
    // 本地行直达；acceptance kind（含镜像 acceptance）由 answerHuman 通道守卫
    // 人话拒——验收走 task:accept / task:reject（S6 路由见 task/ipc.handlers）
    return answerHuman(requestId, merged, resolveLocalNodeId());
  }

  // ── 远端转发的人话预检（终审修复 A4）：线上 answer.text 有 512 码元上限
  //    （hub delegations.ts 的 ANSWER_MESSAGE_MAX——协议包未导出，镜像常量在
  //    session-wire.ts）。text / reason / message 三处拼接后的线上长度超限时在
  //    转发前拒绝（行保持 pending、卡不动），不再把 hub 的「answer 非法（…）」
  //    原话包进「代答发送失败」抛给用户。只判远端分支——本地行的答复不进线上，
  //    仍走 answerHuman 的既有截断语义。映射单源 toInterventionAnswer（叶子）：
  //    预检的长度 = 真正上线的 text 长度（reason 并入后的），不是 merged.text。
  const wireTextLength = toInterventionAnswer(merged).text?.length ?? 0;
  if (wireTextLength > SESSION_ANSWER_TEXT_MAX) {
    throw new Error(`代答备注过长（最多 ${SESSION_ANSWER_TEXT_MAX} 字符），请缩短后重试`);
  }

  const task = req.taskId !== null ? getTask(req.taskId) : null;

  // ── 会话键镜像行分支（远端会话步 2，设计 §6.3）：插在 peer_draft 判定之前——
  //    会话键行 taskId 恒 null，外派 origin 判定对它不适用；与任务键分支互斥
  //    （任务键行 delegation_id 非空、remote_session_ref 恒 NULL）。originNodeId /
  //    remoteId 非空已由上方镜像行守卫收窄。
  if (req.delegationId === null && req.remoteSessionRef !== null) {
    const binding = findRemoteBindingByRemoteSessionId(req.remoteSessionRef);
    if (binding === null || binding.nodeId === null) {
      // 绑定行被删（解散 / 删除工作空间收尾）或 nodeId 缺失——卡已无处可答
      throw new Error('远端会话绑定已不存在');
    }
    const forwardSession = sessionAnswerForwarder;
    if (forwardSession === null) {
      // 与任务键分支同一句（hub 域未接线——单机 / 测试形态）
      throw new Error('hub 未接入，无法代答远端请求——请在执行节点处理或重新接入 momo-hub');
    }
    let sessionDisposition: 'answered' | 'stale';
    try {
      sessionDisposition = await forwardSession({
        groupId: binding.groupId,
        targetNodeId: binding.nodeId,
        remoteSessionRef: req.remoteSessionRef,
        remoteId: req.remoteId,
        answer: merged,
      });
    } catch (err) {
      // 对端离线 / RPC 错误 → 人话回 renderer（面板 toast），行保持 pending 可重试
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`代答发送失败：${detail}`);
    }
    if (sessionDisposition === 'stale') return { disposition: 'stale' };

    // 本地镜像行落 answered（幂等门闩：并发窗口内已被处置 → stale 透传）；
    // 会话键无任务行——不写留痕里程碑（Q4 留痕仅任务键分支）
    const res = tryAnswer(requestId, JSON.stringify(merged), resolveLocalNodeId());
    if (!res.ok) return { disposition: 'stale' };
    emitHumanChanged({ sessionId: req.sessionId, requestId, kind: 'answered' });
    return { disposition: 'answered' };
  }

  if (task?.origin === 'peer_draft') {
    throw new Error('平行组不转发人工请求，请在执行节点处理');
  }
  const forward = mirrorAnswerForwarder;
  if (forward === null || req.delegationId === null) {
    throw new Error('hub 未接入，无法代答远端请求——请在执行节点处理或重新接入 momo-hub');
  }

  let hubDisposition: MirrorAnswerDisposition;
  try {
    hubDisposition = await forward({
      delegationId: req.delegationId,
      remoteId: req.remoteId,
      answer: merged,
    });
  } catch (err) {
    // 对端离线 / RPC 错误 → 人话回 renderer（面板 toast），行保持 pending 可重试
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`代答发送失败：${detail}`);
  }
  if (hubDisposition === 'stale') return { disposition: 'stale' };

  // 本地镜像行落 answered（幂等门闩：并发窗口内已被处置 → stale 透传）
  const res = tryAnswer(requestId, JSON.stringify(merged), resolveLocalNodeId());
  if (!res.ok) return { disposition: 'stale' };
  emitHumanChanged({ sessionId: req.sessionId, requestId, kind: 'answered' });
  // Q4：应答成功留痕（pending 期已不再写请求里程碑——操作面收敛到卡+徽标）
  if (task !== null) {
    writeOriginAnsweredMilestone(task, req.kind, req.title, answerSummaryText(merged));
  }
  return { disposition: 'answered' };
}


/** sweeper 扫描间隔（spec §6 超时策略；oauth lifecycle 60s 同档） */
const SWEEP_INTERVAL_MS = 60_000;

/** 注册幂等 flag + 定时器句柄（重复调用 no-op——brief Step 1 用例 5） */
let registered = false;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

/**
 * 注册 human 命名空间 + 生命周期装配（boot 时 ipc/index.ts 调用一次；
 * 重复调用幂等 no-op）。装配顺序：sink → boot 孤儿回收 → 定时器 → handlers
 * （sink 先于一切可能触发推送的动作）。
 */
export function registerHumanIpc(): void {
  if (registered) return;
  registered = true;

  setHumanChangedSink((e) => pushToMainWindow('human:changed', e));
  setTaskRunChangedSink((e) => pushToMainWindow('task:runChanged', e));
  // S7 终审 Finding #1：tool_gate 落行即时推 human:changed（面板实时性——此前
  // 靠 runChanged 兜底）。write-blocked-emit 禁 import 本模块域（子进程隔离锁），
  // 经 sink 反转注入（与 setHumanChangedSink 同款容器，装配点唯一在此）
  setToolGateHumanSink((row, kind) =>
    emitHumanChanged({ sessionId: row.sessionId, requestId: row.id, kind }),
  );

  // 重启恢复（Task 13 §6.8）：内存注册表重启恒空 → 重启前全部授权卡置 expired
  try {
    const res = recoverOrphanToolGates();
    if (res.expired > 0) logger.info('boot tool_gate 孤儿回收完成', res);
  } catch (err) {
    logger.warn('boot tool_gate 孤儿回收失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  sweepTimer = setInterval(() => {
    try {
      sweepHumanTimeouts();
    } catch (err) {
      logger.warn('人工请求超时扫描失败（下轮重试）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // P2 Task 5：run 悬挂根治同档扫（60s；独立 try/catch——两类扫描失败互不连坐）
    try {
      sweepRunOrphans();
    } catch (err) {
      logger.warn('run 悬挂扫描失败（下轮重试）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }, SWEEP_INTERVAL_MS);
  // 定时器不得单独保活进程（oauth lifecycle 同纪律）
  sweepTimer.unref();

  ipcMain.handle('human:list', (_evt, input: { sessionId?: unknown; taskId?: unknown; status?: unknown }) => {
    const a = input ?? {};
    if (a.sessionId !== undefined && typeof a.sessionId !== 'string') throw new Error('sessionId 非法');
    if (a.taskId !== undefined && typeof a.taskId !== 'string') throw new Error('taskId 非法');
    if (a.status !== undefined && a.status !== 'pending' && a.status !== 'all') {
      throw new Error('status 只支持 pending / all');
    }
    return projectHumanListRows(
      listRequests({
        sessionId: a.sessionId as string | undefined,
        taskId: a.taskId as string | undefined,
        status: a.status as 'pending' | 'all' | undefined,
      }),
    );
  });

  /**
   * 答复人工请求（P2 S6 起经 answerHumanRouted 跨节点路由）：message 附言并入
   * answer.text（换行拼接）；acceptance kind 人话拒（验收走 task:accept /
   * task:reject）；镜像行走 hub task.answer（详见 answerHumanRouted 头注）。
   */
  ipcMain.handle(
    'human:answer',
    (
      _evt,
      requestId: string,
      answer: HumanAnswerInput,
      message?: string,
    ): Promise<{ disposition: 'answered' | 'stale' }> =>
      answerHumanRouted(requestId, answer, message),
  );

  ipcMain.handle('human:attention', (_evt, workspaceId: string) => {
    if (typeof workspaceId !== 'string' || workspaceId === '') throw new Error('workspaceId 缺失');
    return aggregateAttention(workspaceId);
  });

  logger.info('Human IPC handlers 已注册');
}

/** 测试拆卸端：还原模块级装配态（幂等） */
export function __teardownHumanIpcForTest(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  registered = false;
  mirrorAnswerForwarder = null;
  presenceProvider = null;
  setHumanChangedSink(null);
  setTaskRunChangedSink(null);
  setToolGateHumanSink(null);
}

/** Q4：应答决定 → 留痕摘要文案（决定关键词 + 补充文本截断） */
function answerSummaryText(answer: HumanAnswerInput): string {
  const parts: string[] = [];
  if (answer.completed === true) parts.push('已完成');
  else if (answer.completed === false) parts.push('未完成/转交');
  if (answer.decision === 'approve') parts.push('批准');
  else if (answer.decision === 'deny') parts.push('拒绝');
  if (Array.isArray(answer.selected) && answer.selected.length > 0) {
    parts.push(`选择 ${answer.selected.length} 项`);
  }
  if (typeof answer.text === 'string' && answer.text.trim() !== '') {
    const t = answer.text.trim();
    parts.push(t.length > 60 ? `${t.slice(0, 60)}…` : t);
  }
  return parts.length > 0 ? parts.join(' · ') : '已答复';
}
