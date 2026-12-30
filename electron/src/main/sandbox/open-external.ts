// electron/src/main/sandbox/open-external.ts
//
// 沙箱「打开外部应用」申请的主进程侧处理（设计 2026-12-24 §5.4 / §5.5）：
// 在途申请表、卡片广播、先到先得结算、超时 / 运行时退出 / 取代清理与授权落地。
// 处理顺序照设计 §5.4 的 1–6 步，另加两条落地前复核（答复到达时重读状态）：
//   - 挂卡期间全局已变为 'always' → 无论点哪个按钮都按真实状态回 allowed/always/already，
//     不写第二份状态（Review Focus 2）；
//   - 选「本会话允许」时会话已不存在 → 不写授权键，回 session-gone（Review Focus 1）。
// electron API 一律经 electron-access 的 loadElectronApis() 惰性取用（子进程可达
// 模块禁止顶层 import 'electron'）。本模块不 import agent/*——childKey 由 spawner 传入。
import { logger } from '../logger';
import { loadElectronApis } from '../electron-access';
// 托盘监听口（spec 2026-12-29-system-tray §5.2.3）：监听器集的共享小助手（叶子）
import { createListenerSet } from '../util/listener-set';
import { addPermissionGrant, appendUserRule } from './permissions/store';
import {
  deleteOpenExternalPending,
  getOpenExternalPending,
  grantOnceOpenExternal,
  isPendingRequestId,
  listAllOpenExternalPending,
  listOpenExternalPendingByChild,
  listOpenExternalPendingBySession,
  listOpenExternalPendingByWorkspace,
  registerOpenExternalPending,
  setOpenExternalSessionCleanupHook,
  setOpenExternalWorkspaceCleanupHook,
  type OpenExternalPendingRecord,
} from './permissions/service';
import type { PermissionScope } from './permissions/types';
import { evaluateOpenExternal } from './open-state';
import { isReadonlySession } from './write-blocked-emit';
import { resolveStreamOwner } from '../storage/messages/repo';
import { getSession, type SessionRow } from '../storage/sessions/repo';
import { getWorkspace } from '../workspace/crud';
import {
  OPEN_EXTERNAL_CARD_CHANNEL,
  OPEN_EXTERNAL_REPLY_INVOKE,
  OPEN_EXTERNAL_REQUEST_TYPE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_SETTLED_CHANNEL,
  OPEN_EXTERNAL_WAIT_MS,
  normalizeOpenExternalChoice,
  normalizeOpenReason,
  normalizeOpenTarget,
  type OpenExternalCardPayload,
  type OpenExternalChoice,
  type OpenExternalFailureReason,
  type OpenExternalOutcome,
  type OpenExternalSettledPayload,
} from './open-external-protocol';

export interface OpenExternalRequestContext {
  workspaceId: string;
  agentName: string;
  childKey: string;
}

// 托盘监听器集（spec §5.2.1 #4 / §5.2.3）：只在卡确实弹出（live > 0 且登记进
// 在途表）之后发射——已允许 / 无可用窗口被立即回包的路径没有卡，不通知。
// 载荷是卡片展示用的归属三元组（与 registerOpenExternalPending 的入参同源）。
const openExternalListeners = createListenerSet<{
  requestId: string;
  sessionId: string | null;
  workspaceId: string | null;
}>();

/** 打开外部应用申请卡弹出监听口（托盘订阅；登记在途之后的发射面） */
export function addOpenExternalRequestListener(
  fn: (info: { requestId: string; sessionId: string | null; workspaceId: string | null }) => void,
): () => void {
  return openExternalListeners.add(fn);
}

/** 测试清扫：清空托盘监听器集（用例隔离） */
export function __clearOpenExternalListenersForTest(): void {
  openExternalListeners.clear();
}

// 失败原因清单单点住在协议叶子（M5）；这里只提供主进程侧的中文文案表
// （Record 的穷举性由类型保证：协议叶子新增原因而这里漏文案会直接编译不过）
type FailureReason = OpenExternalFailureReason;

const FAILURE_MESSAGES: Record<FailureReason, string> = {
  denied: '用户拒绝了这次申请。',
  timeout: '申请 10 分钟内未处置，已按拒绝处理。',
  'no-window': '当前没有可用的应用窗口，无法向用户申请，已按拒绝处理。',
  'runtime-exit': '请求方运行时已退出，申请已取消，按拒绝处理。',
  superseded: '这次申请已被同一会话的新申请取代，按拒绝处理。',
  readonly: '当前会话是只读的委派会话，不能申请打开外部应用。',
  'session-gone': '会话已不存在，无法记录「本会话允许」，已按拒绝处理。',
  'bad-request': '打开外部应用申请载荷非法：target 须为 1–200 个字符的非空字符串，reason 最多 300 个字符。',
};

function failure(reason: FailureReason, message?: string): OpenExternalOutcome {
  return { ok: false, reason, message: message ?? FAILURE_MESSAGES[reason] };
}

function allowed(scope: 'once' | 'session' | 'workspace' | 'always', already: boolean): OpenExternalOutcome {
  return { ok: true, kind: 'allowed', scope, already };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 向全部窗口广播（送达数只含未销毁且 send 成功的窗口；全部已毁视同无人在场）。
 * 逐窗口 try/catch（M2）：一个窗口的 webContents 抛错只警告、不阻塞其它窗口收到，
 * 也不让调用方（结算 / 弹卡）因单个坏窗口中断。
 */
function broadcast(channel: string, payload: unknown): number {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return 0;
  let live = 0;
  for (const w of BrowserWindow.getAllWindows()) {
    // 析构竞态守卫：send 打在已毁窗口上会抛「Object has been destroyed」
    if (w.isDestroyed()) continue;
    try {
      w.webContents.send(channel, payload);
      live++;
    } catch (err) {
      logger.warn('向窗口发送打开外部应用消息失败', {
        channel,
        error: errorText(err),
      });
    }
  }
  return live;
}

/** 是否还有未销毁的窗口（没有可用窗口时不弹卡、也不取代旧申请） */
function hasLiveWindow(): boolean {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return false;
  return BrowserWindow.getAllWindows().some((w) => !w.isDestroyed());
}

/** 回写结果给请求方（通道关闭等异常只警告，不影响主进程与其它在途申请） */
function deliverResult(
  send: (payload: unknown) => void,
  requestId: string,
  outcome: OpenExternalOutcome,
): void {
  try {
    send({ type: OPEN_EXTERNAL_RESULT_TYPE, requestId, outcome });
  } catch (err) {
    logger.warn('打开外部应用申请结果回写失败（通道已关闭）', {
      requestId,
      error: errorText(err),
    });
  }
}

function safeOpenDecision(sessionId: string | null, workspaceId: string | null) {
  try {
    return evaluateOpenExternal(sessionId, workspaceId);
  } catch (err) {
    logger.warn('打开外部应用申请读取权限失败', { error: errorText(err) });
    return { effect: 'deny' as const, reason: 'deny' as const };
  }
}

function safeResolveOwner(streamSessionId: string): ReturnType<typeof resolveStreamOwner> {
  try {
    return resolveStreamOwner(streamSessionId);
  } catch (err) {
    logger.warn('打开外部应用申请解析会话归属失败', { error: errorText(err) });
    return null;
  }
}

function safeGetSession(sessionId: string): SessionRow | null {
  try {
    return getSession(sessionId);
  } catch (err) {
    logger.warn('打开外部应用申请读取会话行失败', { sessionId, error: errorText(err) });
    return null;
  }
}

/** 安全读取工作空间行；不存在 / 读取异常均按不可达处理（不提供 workspace 粒度） */
function safeGetWorkspace(workspaceId: string): { id: string } | null {
  try {
    return getWorkspace(workspaceId);
  } catch (err) {
    logger.warn('打开外部应用申请读取工作空间行失败', { workspaceId, error: errorText(err) });
    return null;
  }
}

/**
 * 先到先得结算：清定时器、移出在途表、记日志、向界面广播撤回、回写结果。
 * 已结算 / 不存在的 id 静默 no-op（不广播撤回——未入在途表的路径没有卡可撤）。
 * 撤回统一在这里广播（I1）：正常答复 / 超时 / 运行时退出 / 被取代都走这一处。
 */
function settle(requestId: string, outcome: OpenExternalOutcome, choice?: OpenExternalChoice): void {
  const e = getOpenExternalPending(requestId);
  if (!e) return;
  clearTimeout(e.timer);
  deleteOpenExternalPending(requestId);
  logger.info('打开外部应用申请结算', {
    requestId,
    ...(choice !== undefined ? { choice } : {}),
    result: outcome.ok
      ? outcome.kind === 'allowed'
        ? `allowed/${outcome.scope}${outcome.already ? '/already' : ''}`
        : outcome.kind
      : outcome.reason,
  });
  const settledPayload: OpenExternalSettledPayload = { requestId };
  broadcast(OPEN_EXTERNAL_SETTLED_CHANNEL, settledPayload);
  deliverResult(e.send, requestId, outcome);
}

/**
 * 已允许状态的真实粒度复核：全局规则 → always；会话授权 → session（需会话行仍在）；
 * 工作空间授权 → workspace。返回 null 表示持久状态并未 allow（由调用方按选择继续）。
 */
function alreadyAllowedOutcome(
  sessionId: string | null,
  workspaceId: string | null,
): OpenExternalOutcome | null {
  if (safeOpenDecision(null, null).effect === 'allow') return allowed('always', true);
  if (sessionId !== null && safeOpenDecision(sessionId, null).effect === 'allow') {
    return safeGetSession(sessionId) !== null ? allowed('session', true) : null;
  }
  if (workspaceId !== null && safeOpenDecision(null, workspaceId).effect === 'allow') {
    return allowed('workspace', true);
  }
  return null;
}

/**
 * 按用户的按钮选择落地授权（仅对仍在途的 entry 调用）。
 * 落地前复核：先重读持久状态——挂卡期间已获允许时无论点哪个按钮都按真实粒度回
 * already 且不写第二份状态。写入失败时抛出（调用方不结算，在途保留可重试）。
 */
function outcomeForChoice(e: OpenExternalPendingRecord, choice: OpenExternalChoice): OpenExternalOutcome {
  const decision = safeOpenDecision(e.sessionId, e.workspaceId);
  if (decision.effect === 'deny') return failure('denied', '打开外部应用已被权限规则拒绝。');
  if (decision.effect === 'allow') {
    const already = alreadyAllowedOutcome(e.sessionId, e.workspaceId);
    if (already !== null) return already;
  }
  const normalized = normalizeOpenExternalChoice(choice);
  if (normalized === null) return failure('bad-request');
  if (normalized === 'deny') return failure('denied');
  if (normalized === 'once') {
    // 只这一次：一次性命令租约键 = 聊天会话 id；没有会话归属时无法绑定
    if (e.sessionId === null || !e.payload.canSession) {
      return failure('bad-request', '无法确定这条申请属于哪个会话，不能授予一次性许可。');
    }
    if (safeGetSession(e.sessionId) === null) return failure('session-gone');
    grantOnceOpenExternal(e.sessionId);
    return allowed('once', false);
  }
  if (normalized === 'session') {
    // 本会话：只在会话归属解析成功时可用
    if (e.sessionId === null || !e.payload.canSession) {
      return failure('bad-request', '无法确定这条申请属于哪个会话，不能授予本会话授权。');
    }
    // 落地前复核：会话已不存在 → 不写授权键（否则留下永不清除的孤儿键）
    if (safeGetSession(e.sessionId) === null) {
      return failure('session-gone');
    }
    addPermissionGrant('session', e.sessionId, {
      effect: 'allow',
      resource: { kind: 'open_external' },
      display: '打开外部应用',
      requestId: e.requestId,
    });
    return allowed('session', false);
  }
  if (normalized === 'workspace') {
    if (e.workspaceId === null || !e.payload.canWorkspace) {
      return failure('bad-request', '无法确定这条申请属于哪个工作空间，不能授予本工作空间授权。');
    }
    // 落地前复核：工作空间已不存在（拆除 / 删除）→ 不写工作空间授权（否则留下孤儿键）
    if (safeGetWorkspace(e.workspaceId) === null) {
      return failure('bad-request', '工作空间已不存在，不能授予本工作空间授权。');
    }
    addPermissionGrant('workspace', e.workspaceId, {
      effect: 'allow',
      resource: { kind: 'open_external' },
      display: '打开外部应用',
      requestId: e.requestId,
    });
    return allowed('workspace', false);
  }
  // normalized === 'forever'（含旧版 'always' 别名）：写全局 open_external allow 用户规则
  appendUserRule({ type: 'open_external', effect: 'allow' });
  return allowed('always', false);
}

/** 处理子进程的 open-external:request 消息。消费了返回 true（非本类型返回 false） */
export async function handleOpenExternalRequest(
  msg: unknown,
  ctx: OpenExternalRequestContext,
  send: (payload: unknown) => void,
): Promise<boolean> {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as {
    type?: unknown;
    requestId?: unknown;
    streamSessionId?: unknown;
    target?: unknown;
    reason?: unknown;
  };
  if (m.type !== OPEN_EXTERNAL_REQUEST_TYPE) return false;
  // 无合法 requestId 无法配对回写：消息已消费、只留日志
  if (typeof m.requestId !== 'string' || m.requestId === '') {
    logger.warn('打开外部应用申请缺少合法 requestId，已忽略');
    return true;
  }
  const requestId = m.requestId;

  // 1. 平台不是 darwin：不弹卡，直接回不需要申请
  if (process.platform !== 'darwin') {
    deliverResult(send, requestId, { ok: true, kind: 'not-applicable' });
    return true;
  }

  // 载荷形状先验：target / reason 规范化 + streamSessionId 必须为非空字符串
  const target = normalizeOpenTarget(m.target);
  const reason = normalizeOpenReason(m.reason);
  const streamSessionId =
    typeof m.streamSessionId === 'string' && m.streamSessionId !== '' ? m.streamSessionId : null;
  if (target === null || reason === null || streamSessionId === null) {
    logger.info('打开外部应用申请载荷非法', { requestId, workspaceId: ctx.workspaceId });
    deliverResult(send, requestId, failure('bad-request'));
    return true;
  }

  // 同一 requestId 已在途（含 tool_gate 等其它 kind）：拒绝新请求，不覆盖在途表
  if (isPendingRequestId(requestId)) {
    logger.warn('打开外部应用申请 requestId 重复', { requestId });
    deliverResult(send, requestId, failure('bad-request', '请求编号重复。'));
    return true;
  }

  // 2. 解析命令所属的聊天会话；归属校验按 spawn 闭包 workspaceId（消息体里的 workspaceId 一律不信任）
  const owner = safeResolveOwner(streamSessionId);
  let sessionId: string | null = owner?.sessionId ?? null;
  let session: SessionRow | null = null;
  if (sessionId !== null) {
    session = safeGetSession(sessionId);
    const sessionWorkspaceId = session?.workspaceId ?? owner?.workspaceId ?? null;
    if (sessionWorkspaceId !== null && sessionWorkspaceId !== ctx.workspaceId) {
      // 会话不属于本子进程的工作空间：按解析失败处理（不展示标题、不提供「本会话允许」）
      sessionId = null;
      session = null;
    }
  }
  const sessionTitle = session?.title ?? null;
  const canSession = sessionId !== null;
  // 工作空间可达且仍存在才提供 workspace 粒度（空串 / 已删除工作空间不可用）
  const pendingWorkspaceId =
    ctx.workspaceId !== '' && safeGetWorkspace(ctx.workspaceId) !== null ? ctx.workspaceId : null;
  const canWorkspace = pendingWorkspaceId !== null;
  // 可用粒度：无会话不含 once/session（无键可绑一次性租约）；无工作空间不含 workspace；forever 恒在
  const scopes: PermissionScope[] = [
    ...(sessionId !== null ? ['once' as const, 'session' as const] : []),
    ...(canWorkspace ? ['workspace' as const] : []),
    'forever',
  ];

  // 3. 已经允许就不再弹卡
  const decision = safeOpenDecision(sessionId, pendingWorkspaceId);
  if (decision.effect === 'deny') {
    deliverResult(send, requestId, failure('denied', '打开外部应用已被权限规则拒绝。'));
    return true;
  }
  if (decision.effect === 'allow') {
    const already = alreadyAllowedOutcome(sessionId, pendingWorkspaceId);
    if (already !== null) {
      deliverResult(send, requestId, already);
    } else if (sessionId !== null && safeGetSession(sessionId) === null) {
      // 已允许仅来自会话授权但会话行已不存在：不谎报 allowed/session/already
      deliverResult(send, requestId, failure('session-gone'));
    } else {
      deliverResult(send, requestId, allowed('session', true));
    }
    return true;
  }

  // 4. 只读委派会话：回拒绝，不弹卡
  if (sessionId !== null && isReadonlySession(sessionId)) {
    deliverResult(send, requestId, failure('readonly'));
    return true;
  }

  // 5. 登记在途并向全部窗口广播卡片
  const payload: OpenExternalCardPayload = {
    requestId,
    agentName: ctx.agentName,
    sessionTitle,
    target,
    ...(reason !== undefined ? { reason } : {}),
    canSession,
    canWorkspace,
    scopes,
    expiresAt: Date.now() + OPEN_EXTERNAL_WAIT_MS,
  };
  // 没有可用窗口 → 拒绝（不弹卡、不取代旧申请）
  if (!hasLiveWindow()) {
    deliverResult(send, requestId, failure('no-window'));
    return true;
  }
  // 取代规则（OE-R5）：同一 runtime（childKey）且同一聊天会话的新申请 → 旧在途按拒绝结算；
  // 跨会话或跨运行时的申请不取代（可同时在途）。先结算旧卡并广播撤回，再广播新卡
  // （终审修复波 I1：顺序反过来时新卡会先到、再被旧卡的撤回消息短暂遮住）。
  if (sessionId !== null) {
    for (const e of listOpenExternalPendingByChild(ctx.childKey)) {
      if (e.sessionId === sessionId) settle(e.requestId, failure('superseded'));
    }
  }
  const live = broadcast(OPEN_EXTERNAL_CARD_CHANNEL, payload);
  if (live === 0) {
    deliverResult(send, requestId, failure('no-window'));
    return true;
  }
  registerOpenExternalPending({
    requestId,
    childKey: ctx.childKey,
    workspaceId: pendingWorkspaceId,
    sessionId,
    payload,
    send,
    onTimeout: () => settle(requestId, failure('timeout')),
  });
  // 托盘监听口（spec §5.2.1 #4）：卡确实弹出（登记在途之后）才通知；监听器
  // 异常单独隔离——申请登记主路径不受托盘订阅方影响
  openExternalListeners.emit(
    { requestId, sessionId, workspaceId: pendingWorkspaceId },
    (err) =>
      logger.warn('open-external 监听器抛错（已隔离）', {
        requestId,
        error: errorText(err),
      }),
  );
  logger.info('打开外部应用申请已弹卡', {
    requestId,
    workspaceId: pendingWorkspaceId,
    childKey: ctx.childKey,
    sessionId,
    canSession,
    canWorkspace,
    scopes,
    live,
  });
  return true;
}

/** 请求方运行时退出：该 childKey 全部在途申请按拒绝收敛（Review Focus：运行时不悬着） */
export function resolvePendingOpenByChildExit(childKey: string): void {
  for (const e of listOpenExternalPendingByChild(childKey)) {
    settle(e.requestId, failure('runtime-exit'));
  }
}

/** 注册界面答复通道（open-external:reply）：先到先得，非法载荷返回 skipped 且不碰在途表 */
export function registerOpenExternalIpc(): void {
  const { ipcMain } = loadElectronApis();
  if (!ipcMain) return;
  ipcMain.handle(
    OPEN_EXTERNAL_REPLY_INVOKE,
    (_evt, input: { requestId?: unknown; choice?: unknown }) => {
      if (typeof input?.requestId !== 'string' || normalizeOpenExternalChoice(input.choice) === null) {
        return { skipped: true };
      }
      return resolveByChoice(input.requestId, input.choice);
    },
  );
}

function resolveByChoice(requestId: string, rawChoice: unknown): { skipped: boolean } {
  const normalized = normalizeOpenExternalChoice(rawChoice);
  if (normalized === null) return { skipped: true };
  const e = getOpenExternalPending(requestId);
  if (!e) return { skipped: true };
  // outcomeForChoice 可能写库；抛错时在途保留（不先删表，避免丢掉未结算的请求）
  const outcome = outcomeForChoice(e, normalized);
  settle(requestId, outcome, normalized);
  return { skipped: false };
}

// 测试后门
export async function __resolveOpenForTest(
  requestId: string,
  choice: OpenExternalChoice,
): Promise<{ skipped: boolean }> {
  if (normalizeOpenExternalChoice(choice) === null) return { skipped: true };
  return resolveByChoice(requestId, choice);
}

export function __resetOpenPendingForTest(): void {
  for (const e of [...listAllOpenExternalPending()]) {
    clearTimeout(e.timer);
    deleteOpenExternalPending(e.requestId);
    deliverResult(e.send, e.requestId, failure('denied', '测试重置'));
  }
}

// 会话清理（删除会话 / 工作空间拆除 / 只读委派）：该会话的 open_external 在途按 session-gone 结算
setOpenExternalSessionCleanupHook((sessionId) => {
  for (const e of listOpenExternalPendingBySession(sessionId)) {
    settle(e.requestId, failure('session-gone'));
  }
});

// 工作空间清理（工作空间拆除）：该工作空间的 open_external 在途按 bad-request 结算（不留下孤儿申请）
setOpenExternalWorkspaceCleanupHook((workspaceId) => {
  for (const e of listOpenExternalPendingByWorkspace(workspaceId)) {
    settle(e.requestId, failure('bad-request', '工作空间已不存在，申请已取消，按拒绝处理。'));
  }
});
