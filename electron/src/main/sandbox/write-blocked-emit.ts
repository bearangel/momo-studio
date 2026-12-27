// electron/src/main/sandbox/write-blocked-emit.ts
// 主进程 writeBlocked 检测（spec 2026-10-03 §5.1/§5.3）：stream-relay onFlush
// 批次的唯一消费者——命中即推 sandbox:writeBlocked（renderer 直弹授权卡，
// 取代旧的「事件→renderer 扫子串→置标志」六环链）。
// callId→command 环形缓存跨批关联（start 与 result 可能不同批 flush）；
// sessionId/workspaceId 经 messages 行解析（ getMessage → streamSessionId →
// session 映射），解析失败降级 null——卡按钮据此禁用。
import os from 'node:os';
import type { MessageEventRow } from '../storage/messages/events-repo';
import { getMessage } from '../storage/messages/repo';
import { resolveStreamOwner } from '../storage/messages/repo';
import { getSession } from '../storage/sessions/repo';
import { loadElectronApis } from '../electron-access';
import { classifySandboxDenial } from './permissions/denial-classifier';
import { getWorkspace } from '../workspace/crud';
import { __resetReadonlyForTest, isReadonlySession, recordReadonlyDenied } from './permissions/readonly';
export { markSessionReadonly, isReadonlySession, consumeReadonlyDenied, __pushReadonlyDeniedForTest } from './permissions/readonly';
import { insertToolGateRow } from './permissions/gate-rows';
export { setToolGateRowSink, setToolGateHumanSink } from './permissions/gate-rows';
import { logger } from '../logger';
import {
  getHumanRequest,
  markExpired,
  listPendingByKind,
  type HumanRequestRow,
} from '../storage/tasks/human-requests-repo';
import { grantWriteDirs } from './write-grant';

const commandByCallId = new Map<string, string>();
const COMMAND_CACHE_MAX = 100;

/**
 * M2.1 T11 L1b：未决写授权登记（主进程真源——委派执行器 sessionWaiting 消费）。
 * 两条上报链（writeBlockedFromChildMsg 等待即报 / inspectEventBatch 迟到兜底）
 * 命中即登记；grantWrite / denyWrite 处置清除（dirs 相交匹配）；15min TTL 惰性
 * 过期（renderer write-grant.store F3 同款语义——covered 轮询路径主进程不可观测，
 * TTL 兜底；child 等待循环 10min 超时自弃，15min 覆盖其上）。
 */
const pendingWriteBlocked = new Map<string, { signal: WriteBlockedSignal; at: number }>();
const PENDING_TTL_MS = 15 * 60 * 1000;
// 主进程装配新服务；共享模块不反向静态依赖主进程服务。
let permissionHooks: {
  list: (sessionId: string) => WriteBlockedSignal[];
  grant: (scope: 'session' | 'workspace', key: string, dirs: string[]) => void;
  deny: (sessionId: string | null, dirs: string[]) => void;
  /** 该流上已有统一权限服务的在途申请：旧上报链跳过（不重复插行 / 弹卡） */
  hasPending?: (streamSessionId: string) => boolean;
} | null = null;
export function setPermissionPendingHooks(hooks: typeof permissionHooks): void { permissionHooks = hooks; }

/** 未决登记惰性清扫（查询路径顺带执行，不设独立计时器） */
function sweepExpired(now: number): void {
  for (const [key, entry] of pendingWriteBlocked) {
    if (now - entry.at > PENDING_TTL_MS) pendingWriteBlocked.delete(key);
  }
  for (const [key, entry] of toolGateRowByStreamKey) {
    if (now - entry.at > PENDING_TTL_MS) toolGateRowByStreamKey.delete(key);
  }
}

function registerPending(signal: WriteBlockedSignal): void {
  if (signal.streamSessionId === null) return; // 无流键无法清除——不登记（TTL 语义由 renderer 卡自弃承载）
  pendingWriteBlocked.set(signal.streamSessionId, { signal, at: Date.now() });
}

/** 按聊天会话查未决写授权卡（T11 sessionWaiting 真源查询口） */
export function listPendingWriteBlocked(sessionId: string): WriteBlockedSignal[] {
  sweepExpired(Date.now());
  const out: WriteBlockedSignal[] = [];
  for (const { signal } of pendingWriteBlocked.values()) {
    if (signal.sessionId === sessionId) out.push(signal);
  }
  out.push(...(permissionHooks?.list(sessionId) ?? []));
  return out;
}

/** grantWrite 处置清除：scope 键匹配（session/ws）且授权目录与登记目录相交 */
export function clearPendingOnGrant(scope: 'session' | 'workspace', key: string, dirs: string[]): void {
  permissionHooks?.grant(scope, key, dirs);
  for (const [streamKey, entry] of pendingWriteBlocked) {
    const { signal } = entry;
    const scopeHit = scope === 'session' ? signal.sessionId === key : signal.workspaceId === key;
    if (scopeHit && signal.dirs.some((d) => dirs.includes(d))) pendingWriteBlocked.delete(streamKey);
  }
}

/** denyWrite 处置清除：sessionId 匹配（null = 未归属卡按目录全局匹配）且目录相交。
 *  dirs 空数组 = 全清意图（P2-2：拒绝未携带目录信息——按会话整体拒绝；旧实现
 *  相交匹配对空 dirs 恒 false，pending 滞留致 sessionWaiting 假阳）；dirs 非数组
 *  防御同全清（IPC 边界已校验，此处兜底直接调用/畸形载荷）。 */
export function clearPendingOnDeny(sessionId: string | null, dirs: string[]): void {
  permissionHooks?.deny(sessionId, dirs);
  const denyAll = !Array.isArray(dirs) || dirs.length === 0;
  for (const [streamKey, entry] of pendingWriteBlocked) {
    const { signal } = entry;
    const sessionHit = sessionId === null || signal.sessionId === sessionId;
    if (sessionHit && (denyAll || signal.dirs.some((d) => dirs.includes(d)))) pendingWriteBlocked.delete(streamKey);
  }
}

// ─── Task 13：tool_gate 持久化接线（spec §6.2 双写 / §6.8 重启恢复）────────────
// 信号产生处除内存注册表外同步落 human_requests 行（kind='tool_gate'、
// deny_and_wrap + 15min deadline 与 PENDING_TTL_MS 对齐）；面板 / sweeper 答复
// 经 answerHuman → setToolGateHandler 注册的 handler → 授权/拒绝原语。注册表
// 语义 100% 不变（covered 轮询子进程仍经原 grant 路径解除）。本模块为子进程
// 可达：不得顶层 import runtime-registry / lifecycle-runs（隔离锁），deny 广播
// 复用 setWriteDeniedBroadcaster 注入的 broadcaster（生产即 broadcastWriteGrantDenied，
// 与 sandbox:denyWrite 同一原语），答复类型本地结构化（type-only import 也会被
// 隔离锁的静态 BFS 当作图边）。

/** tool_gate 答复载荷（HumanAnswerInput 的结构宽型——decision 判别 + 可选理由） */
export type ToolGateAnswerLike = { decision?: string; reason?: string };

/** tool_gate 请求 title 内命令摘要截断上限 */

/**
 * 落库去重镜像（T13 评审必办 1）：streamKey → 已落库的 tool_gate 请求行
 * （镜像 pendingWriteBlocked 的键粒度）。两条上报链（childMsg 即报 /
 * inspectEventBatch 迟到兜底）常对同一 incident 双命中——不去重会落孪生行，
 * 用户批准其一后，存活孪生在 15min 被 sweeper deny_and_wrap 自动拒：
 * 幻影超时拒绝账 + deniedBroadcaster 目录域广播误杀已批准的写授权。
 * 镜像行已被答复/过期（真新 incident，如 deny 后重试）则照常落新行。
 */
const toolGateRowByStreamKey = new Map<string, { requestId: string; at: number }>();

/**
 * tool_gate 行外发 sink（P2 S2）：registerToolGateRequest 落行成功后回调
 * （载荷=落库行）。注册反转（setWriteDeniedBroadcaster 先例——本模块为子进程
 * 可达，不得顶层 import lifecycle-runs 的 emitRemoteIntervene，隔离锁）；生产
 * 装配在 hub/index ensureRemoteInterveneBridge（主进程），把行包成
 * RemoteInterveneEvent{kind:'request_created'} 外发。未注册 no-op。
 */

/**
 * tool_gate 落行 → human:changed 推送 sink（P2 S7 终审 Finding #1：inserted
 * 即时推——面板实时性原先靠 runChanged 兜底轮询）。沿 P1 setHumanChangedSink
 * 容器的注入纪律（本模块为子进程可达，不得顶层 import lifecycle-runs——隔离
 * 锁），生产装配在 registerHumanIpc（主进程）：行 → emitHumanChanged →
 * pushToMainWindow。未注册 no-op。与 toolGateRowSink（hub 远端桥）互不影响。
 */

/**
 * 写授权卡持久化（Task 13 双写）：信号产生处插 kind='tool_gate' 请求行。
 * sessionId null（未归属卡）不落库——human_requests.session_id NOT NULL，等待
 * 语义由内存注册表 + renderer 卡自弃承载。DB 异常只 warn 不阻断消息主路径
 * （归属解析降级同款防线）。
 */
export function registerToolGateRequest(signal: WriteBlockedSignal): HumanRequestRow | null {
  if (signal.sessionId === null) return null;
  let row: HumanRequestRow | null = null;
  try {
    const key = signal.streamSessionId;
    if (key !== null) {
      const seen = toolGateRowByStreamKey.get(key);
      if (seen !== undefined && Date.now() - seen.at <= PENDING_TTL_MS) {
        // 同 streamKey 且镜像行仍 pending → 同一道闸的第二链命中，跳过落库
        if (getHumanRequest(seen.requestId)?.status === 'pending') return null;
      }
    }
    row = insertToolGateRow({
      sessionId: signal.sessionId,
      toolName: 'bash', command: signal.command, dirs: signal.dirs,
      deadlineAt: Date.now() + PENDING_TTL_MS,
    });
    if (key !== null) toolGateRowByStreamKey.set(key, { requestId: row.id, at: Date.now() });
  } catch (err) {
    logger.warn('tool_gate 请求落库失败（不阻断授权卡推送）', {
      sessionId: signal.sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  return row;
}

/** 解析请求行 payload 的 toolGate 体（畸形/缺失 → null） */
function parseToolGatePayload(row: HumanRequestRow): { command: string; dirs: string[] } | null {
  if (row.payloadJson === null) return null;
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    const gate =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { toolGate?: unknown }).toolGate
        : null;
    if (typeof gate !== 'object' || gate === null) return null;
    const g = gate as { command?: unknown; dirs?: unknown };
    if (typeof g.command !== 'string') return null;
    if (!Array.isArray(g.dirs) || g.dirs.some((d) => typeof d !== 'string')) return null;
    return { command: g.command, dirs: g.dirs };
  } catch {
    return null;
  }
}

/** db-pro 载荷判定（spec 2026-11-17 §7-3）：payloadJson 解析为对象且含 db 键 */
function isDbGatePayload(payloadJson: string | null): boolean {
  if (!payloadJson) return false;
  try {
    const parsed = JSON.parse(payloadJson) as { db?: unknown };
    return typeof parsed.db === 'object' && parsed.db !== null;
  } catch {
    return false;
  }
}

/**
 * tool_gate 答复处理（Task 13：sandbox IPC 装配处经 setToolGateHandler 注册进
 * lifecycle-runs 的 answerHuman 分派）。approve → grantWriteDirs('session') +
 * clearPendingOnGrant（covered 轮询子进程原地重执行解除）；deny → deny 广播 +
 * clearPendingOnDeny。dirs 取自请求行 payload（注册表清理按 session+目录相交，
 * 无需流键）。同步语义与钩子签名一致；畸形 payload 只 warn（答复本身已经
 * answerHuman 落库）。
 */
export function handleToolGateAnswer(requestId: string, answer: ToolGateAnswerLike): boolean {
  const row = getHumanRequest(requestId);
  if (!row || row.kind !== 'tool_gate') {
    logger.warn('tool_gate 答复回调收到不存在或非 tool_gate 请求', { requestId });
    return true; // 防御路径（answerHuman 已保证 kind）——按已消费处理，不触发唤醒
  }
  // db-pro（spec 2026-11-17 §7-3）：db 形态载荷（{db:{connection,sql,opClass}}）
  // 无 dirs 可授——沙箱授予链路旁路；返回未消费（false）——答复走 answerHuman
  // 兜底投递（2026-11-20 批准后续跑链：agent 回合已结束，靠注入【人工答复】续跑）
  if (isDbGatePayload(row.payloadJson)) {
    logger.info('tool_gate db 载荷——沙箱授予链路旁路（answerHuman 向会话兜底投递）', { requestId });
    return false;
  }
  const gate = parseToolGatePayload(row);
  if (gate === null) {
    logger.warn('tool_gate 请求 payload 畸形——授权/拒绝原语跳过', { requestId });
    return false; // 畸形也无人接——唤醒兜底（答复总要有人接）
  }
  if (answer.decision === 'approve') {
    grantWriteDirs('session', row.sessionId, gate.dirs);
    clearPendingOnGrant('session', row.sessionId, gate.dirs);
    logger.info('tool_gate 已批准：会话级写授权落账', {
      requestId,
      sessionId: row.sessionId,
      count: gate.dirs.length,
    });
    return true; // 在途等待方（covered 轮询）已接——已消费
  }
  if (answer.decision === 'deny') {
    deniedBroadcaster?.(gate.dirs);
    clearPendingOnDeny(row.sessionId, gate.dirs);
    logger.info('tool_gate 已拒绝：deny 广播解除子进程等待', { requestId, sessionId: row.sessionId });
    return true; // 在途等待方（deny 广播解除）已接——已消费
  }
  logger.warn('tool_gate 答复 decision 未识别（仅处理 approve/deny）', {
    requestId,
    decision: answer.decision,
  });
  return false; // 无有效决定——无人接，唤醒兜底让 agent 感知异常答复
}

/**
 * 重启恢复（spec §6.8）：扫 pending tool_gate 请求，会话在本进程无未决写等待
 * 登记 → markExpired。内存注册表即「有子进程正等这道闸」的主进程真源（T11）
 * ——重启后恒空，boot 调用即把重启前全部授权卡置 expired（子进程已随主进程
 * 消亡，无人能再答复）；本进程内仍有活等待的行保留（covered 轮询子进程仍经
原 grant 路径解除）。「授权请求已失效」steer/系统消息注入由 Task 14 恢复链
处理；装配调用点（boot）在 Task 16，本模块只导出。
 */
export function recoverOrphanToolGates(): { expired: number } {
  sweepExpired(Date.now());
  const liveSessions = new Set<string>();
  for (const { signal } of pendingWriteBlocked.values()) {
    if (signal.sessionId !== null) liveSessions.add(signal.sessionId);
  }
  let expired = 0;
  for (const req of listPendingByKind('tool_gate')) {
    if (liveSessions.has(req.sessionId)) continue;
    // db-pro 载荷行豁免（spec 2026-11-17 §7-3）：消费方是插件 service 轮询，
    // 不经沙箱内存注册表生命周期——误扫会让 pending 写批准静默失效（验收 P0 实证）
    if (isDbGatePayload(req.payloadJson)) continue;
    if (markExpired(req.id) > 0) expired += 1;
  }
  return { expired };
}

// ─── M2.2 P2-1：readonly 档即时拒 ────────────────────────────────────────────
// readonly 会话（applyRunPolicy 产物——delegation-runner 在档位预配后标记）的
// 越界写工具调用不再走授权卡等待/HITL 超时链：两条上报链命中即广播 denied 解除
// 子进程等待 + 登记 denial 事件（runner tick 消费为 kind='denied' 拍）。裁定演进
// 注见 run-policy.ts（2026-10-26 降级裁定的部分翻转）。

/** readonly 会话标记（进程内模块态——delegation-runner 消费 applyRunPolicy 产物写入。
 *  不落 kv：delegation-ports 不可侵入（T3 边界），且 getDb 惰性开真实库会污染
 *  runner 单测的隔离 DB——进程重启后回落约束段承载语义（降级可接受，事件面见
 *  task-3-report）。会话 id 唯一且量级=进程内委派数，无 TTL 必要。 */

/**
 * 两条上报链共用的即时拒判定与处置：readonly 命中 → 登记 denial 事件 + 广播
 * denied 解除子进程等待（dirs 原样回传——与子进程等待登记同源，denialMatches
 * 必命中）。调用方据此跳过 pending 登记与授权卡推送。
 *
 * deny 广播经注册反转注入（setAbortResolver 先例）：本模块经 stream-relay 为
 * runtime 子进程可达（electron-access 隔离约束），顶层 import runtime-registry
 * 会把 agent 运行时全图（含 electron 顶层引用）拉进子进程——隔离回归锁
 * runtime-child-electron-isolation 会红。生产接线在 delegation-runner 模块
 * 装载时（hub/index 主进程侧，恒先于任何委派回合）。
 */
let deniedBroadcaster: ((dirs: string[]) => void) | null = null;

export function setWriteDeniedBroadcaster(broadcast: (dirs: string[]) => void): void {
  deniedBroadcaster = broadcast;
}

function handleReadonlyDeny(signal: WriteBlockedSignal): boolean {
  if (signal.sessionId === null || !isReadonlySession(signal.sessionId)) return false;
  recordReadonlyDenied(signal.sessionId, signal.command);
  deniedBroadcaster?.(signal.dirs);
  return true;
}

/** result 文本中的沙箱 tag 行（子进程 shell-tools 拼入 `sandbox: ${plan.tag}`）——主进程侧的沙箱化判定（终审 I2） */
const SANDBOX_TAG_LINE = /^sandbox: ((?:seatbelt|bwrap)\/[^\n]*)$/m;

/** 安全解析工作空间目录（分类器需要 workspaceDir 判 .momo 硬边界与受保护 Git 路径） */
function workspaceDirOf(workspaceId: string | null): string | undefined {
  if (workspaceId === null) return undefined;
  try {
    return getWorkspace(workspaceId)?.directoryPath ?? undefined;
  } catch {
    return undefined;
  }
}

/** 该流上是否已有统一权限服务的在途申请（是则旧链跳过，不重复插行 / 弹卡） */
function hasPendingForStream(streamSessionId: string | null): boolean {
  if (streamSessionId === null) return false;
  return permissionHooks?.hasPending?.(streamSessionId) === true;
}

/** 命令预览截断上限（spec §5.3，与旧 lastToolchainBlockedCommand 同档） */
const COMMAND_PREVIEW_MAX = 200;

export interface WriteBlockedSignal {
  sessionId: string | null;
  workspaceId: string | null;
  dirs: string[];
  command: string;
  /** F4（2026-10-14 后台链授权卡死配套）：来源标注三件套——卡片据此指明
   * 「谁在哪条流的哪个会话里等授权」，后台链场景用户才知道该不该放行 */
  streamSessionId: string | null;
  sourceAgentName: string | null;
  sessionTitle: string | null;
}

/**
 * F4 来源标注 + 归属解析（两条上报链共用，2026-10-15 会话验收修复合并）：
 * 换用 resolveStreamOwner（不排除子链行）——dispatch 子链场景 sessionId/
 * workspaceId/sourceAgentName/sessionTitle 四件套全解出；sender `agent-<slug>-<rand>`
 * 提取 slug 作展示名。解析失败降级 null（sessionId null → 卡按钮禁用，防线不变）。
 */
function resolveStreamContext(streamSessionId: string | null): {
  sessionId: string | null;
  workspaceId: string | null;
  sourceAgentName: string | null;
  sessionTitle: string | null;
} {
  try {
    if (streamSessionId === null) {
      return { sessionId: null, workspaceId: null, sourceAgentName: null, sessionTitle: null };
    }
    const owner = resolveStreamOwner(streamSessionId);
    if (!owner) {
      return { sessionId: null, workspaceId: null, sourceAgentName: null, sessionTitle: null };
    }
    const senderMatch = /^agent-([a-z0-9-]+?)(?:-[a-z0-9]{6})?$/i.exec(owner.sender);
    const sourceAgentName = senderMatch !== null && senderMatch[1] !== undefined ? senderMatch[1] : null;
    const sessionTitle = getSession(owner.sessionId)?.title ?? null;
    return {
      sessionId: owner.sessionId,
      workspaceId: owner.workspaceId,
      sourceAgentName,
      sessionTitle,
    };
  } catch {
    return { sessionId: null, workspaceId: null, sourceAgentName: null, sessionTitle: null };
  }
}

export function __resetInspectStateForTest(): void {
  commandByCallId.clear();
  pendingWriteBlocked.clear();
  __resetReadonlyForTest();
  toolGateRowByStreamKey.clear();
}

export function inspectEventBatch(events: MessageEventRow[]): WriteBlockedSignal | null {
  // 1) 缓存 tool_call_start 的 command（start 必先于 result 到达）
  for (const e of events) {
    if (e.eventType !== 'tool_call_start') continue;
    const callId = e.payload.callId;
    const cmd = (e.payload.args as Record<string, unknown> | undefined)?.command;
    if (typeof callId === 'string' && callId !== '' && typeof cmd === 'string' && cmd !== '') {
      if (commandByCallId.size >= COMMAND_CACHE_MAX) {
        const oldest = commandByCallId.keys().next().value;
        if (oldest !== undefined) commandByCallId.delete(oldest);
      }
      commandByCallId.set(callId, cmd);
    }
  }
  // 2) bash 结果检测——沙箱化判定取自 result 文本的 sandbox tag 行（终审 I2：
  //    主进程无 plan.tag，硬编码恒过会让 permissive/unsandboxed 下的真实系统
  //    权限错误误弹授权卡且授权无效循环——文本里有子进程拼入的权威 tag）
  for (const e of events) {
    if (e.eventType !== 'tool_call_result') continue;
    if (e.payload.toolName !== 'bash') continue;
    const result = e.payload.result;
    if (typeof result !== 'string') continue;
    const tagMatch = SANDBOX_TAG_LINE.exec(result);
    if (tagMatch === null) continue;
    const tag = tagMatch[1]!.trim();
    const callId = e.payload.callId;
    const command = typeof callId === 'string' ? commandByCallId.get(callId) ?? '' : '';
    // 3) 归属解析（resolveStreamContext——含子链行，2026-10-15 P1-1 修复）——
    //    异常降级 null，绝不阻断消息主路径
    const streamSessionId = (() => {
      try {
        return getMessage(e.messageId)?.streamSessionId ?? null;
      } catch {
        return null;
      }
    })();
    // 统一权限服务的在途申请已覆盖该流：旧迟到兜底跳过（不重复插行 / 弹卡）
    if (hasPendingForStream(streamSessionId)) continue;
    const ctx = resolveStreamContext(streamSessionId);
    // 单一拒绝分类器（设计 2026-12-26 §6.4）：D1 非写拒绝 / hard 不产信号；受保护配置
    // 是可审批资源（不再被剔除）；普通越界按最近存在目录归一。主进程无 cwd（相对 token 跳过）。
    const classified = classifySandboxDenial({
      tag,
      command,
      stderr: result,
      stdout: '',
      cwd: undefined,
      home: os.homedir(),
      workspaceDir: workspaceDirOf(ctx.workspaceId),
    });
    if (classified.kind !== 'approvable') continue;
    const signal: WriteBlockedSignal = {
      sessionId: ctx.sessionId,
      workspaceId: ctx.workspaceId,
      dirs: classified.targets.map((target) => target.canonical),
      command: command.length > COMMAND_PREVIEW_MAX ? command.slice(0, COMMAND_PREVIEW_MAX) : command,
      streamSessionId,
      sourceAgentName: ctx.sourceAgentName,
      sessionTitle: ctx.sessionTitle,
    };
    // P2-1 readonly 即时拒：不登记 pending、不推卡（等待卡即时 denied 而非挂起）
    if (handleReadonlyDeny(signal)) return null;
    registerPending(signal);
    registerToolGateRequest(signal);
    return signal;
  }
  return null;
}


/**
 * 子进程等待上报的消费入口（spec §12——runtime-spawner messageHandler 调用，
 * 照 process-registry.registerFromChildMsg 形态）：bash 被拦进入有界等待时
 * fire-and-forget 上报，此处解析聊天会话（roll 流族最新行语义）后立即推
 * sandbox:writeBlocked——等待开始即弹卡（inspectEventBatch 降级为迟到兜底）。
 * 载荷形状不符返回 false（消息原样落回其他分支）。
 */
export function writeBlockedFromChildMsg(msg: unknown): boolean {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as {
    type?: unknown; streamSessionId?: unknown; workspaceId?: unknown;
    dirs?: unknown; command?: unknown;
  };
  if (m.type !== 'write-blocked-report') return false;
  if (typeof m.streamSessionId !== 'string' || m.streamSessionId === '') return false;
  if (!Array.isArray(m.dirs) || m.dirs.some((d) => typeof d !== 'string')) return false;
  if (typeof m.command !== 'string') return false;
  // 统一权限服务的在途申请已覆盖该流：旧上报链跳过（不重复插行 / 弹卡）
  if (hasPendingForStream(m.streamSessionId)) return true;
  // 新形态载荷（可选字段）：子进程携带分类上下文 / 显式 denial 时同样经分类器把关；
  // D1 非写拒绝 / hard 不产生信号；legacy 载荷（只有 dirs + command）原样回落。
  const m2 = m as {
    denial?: unknown; tag?: unknown; stderr?: unknown; stdout?: unknown; cwd?: unknown;
  };
  const allowedByDenialField = typeof m2.denial === 'string' && m2.denial === 'approvable';
  if (typeof m2.denial === 'string' && !allowedByDenialField) return true;
  const classified = typeof m2.tag === 'string'
    ? classifySandboxDenial({
        tag: m2.tag,
        command: m.command,
        stderr: typeof m2.stderr === 'string' ? m2.stderr : '',
        stdout: typeof m2.stdout === 'string' ? m2.stdout : '',
        cwd: typeof m2.cwd === 'string' ? m2.cwd : undefined,
        home: os.homedir(),
        workspaceDir: workspaceDirOf(typeof m.workspaceId === 'string' ? m.workspaceId : null),
      })
    : null;
  if (classified !== null && classified.kind !== 'approvable') return true;
  // 归属解析（resolveStreamContext 含子链行——2026-10-15 P1-1：旧 getLatest
  // 对子链流恒 null，会话允许禁用 + covered 查不到 session 授权）
  const ctx = resolveStreamContext(m.streamSessionId);
  // 若带分类上下文，用分类器归一后的目标作为 dirs（legacy 载荷保持来料 dirs）
  const signal: WriteBlockedSignal = {
    sessionId: ctx.sessionId,
    workspaceId: typeof m.workspaceId === 'string' ? m.workspaceId : ctx.workspaceId,
    dirs: classified !== null && classified.kind === 'approvable'
      ? classified.targets.map((target) => target.canonical)
      : m.dirs,
    command: m.command.length > 200 ? m.command.slice(0, 200) : m.command,
    streamSessionId: m.streamSessionId,
    sourceAgentName: ctx.sourceAgentName,
    sessionTitle: ctx.sessionTitle,
  };
  // P2-1 readonly 即时拒：不登记 pending、不推授权卡（deny 广播已解除子进程等待）
  if (handleReadonlyDeny(signal)) return true;
  registerPending(signal);
  registerToolGateRequest(signal);
  const { BrowserWindow } = loadElectronApis();
  const win = BrowserWindow?.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    win.webContents.send('sandbox:writeBlocked', signal);
  }
  return true;
}
