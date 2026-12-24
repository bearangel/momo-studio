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
import { getSandboxSettings } from './settings';
import { updateGlobalSettings } from '../settings/crud';
import { grantSessionOpen, isSessionOpenGranted } from './open-grant';
import { isReadonlySession } from './write-blocked-emit';
import { resolveStreamOwner } from '../storage/messages/repo';
import { getSession, type SessionRow } from '../storage/sessions/repo';
import {
  OPEN_EXTERNAL_CARD_CHANNEL,
  OPEN_EXTERNAL_REPLY_INVOKE,
  OPEN_EXTERNAL_REQUEST_TYPE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_WAIT_MS,
  normalizeOpenReason,
  normalizeOpenTarget,
  type OpenExternalCardPayload,
  type OpenExternalChoice,
  type OpenExternalOutcome,
} from './open-external-protocol';

export interface OpenExternalRequestContext {
  workspaceId: string;
  agentName: string;
  childKey: string;
}

interface PendingEntry {
  payload: OpenExternalCardPayload;
  childKey: string;
  /** 命令所属的聊天会话（解析失败 / 跨工作空间时为 null）：取代与落地都按它判定 */
  sessionId: string | null;
  timer: NodeJS.Timeout;
  send: (payload: unknown) => void;
}

const pending = new Map<string, PendingEntry>();

type FailureReason = Extract<OpenExternalOutcome, { ok: false }>['reason'];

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

function allowed(scope: 'session' | 'always', already: boolean): OpenExternalOutcome {
  return { ok: true, kind: 'allowed', scope, already };
}

function isOpenExternalChoice(v: unknown): v is OpenExternalChoice {
  return v === 'deny' || v === 'session' || v === 'always';
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 向全部窗口广播（送达数只含未销毁的窗口；全部已毁视同无人在场） */
function broadcast(channel: string, payload: unknown): number {
  const { BrowserWindow } = loadElectronApis();
  if (!BrowserWindow) return 0;
  let live = 0;
  for (const w of BrowserWindow.getAllWindows()) {
    // 析构竞态守卫：send 打在已毁窗口上会抛「Object has been destroyed」
    if (w.isDestroyed()) continue;
    w.webContents.send(channel, payload);
    live++;
  }
  return live;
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

function isGlobalAlways(): boolean {
  try {
    return getSandboxSettings().openExternalPolicy === 'always';
  } catch (err) {
    // 读失败按「需要时询问」处理（fail-safe 方向：仍然弹卡，不让请求静默放行）
    logger.warn('打开外部应用申请读取沙箱设置失败', { error: errorText(err) });
    return false;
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

function safeSessionGranted(sessionId: string): boolean {
  try {
    return isSessionOpenGranted(sessionId);
  } catch (err) {
    logger.warn('打开外部应用申请读取会话授权失败', { sessionId, error: errorText(err) });
    return false;
  }
}

/** 先到先得结算：清定时器、移出在途表、记日志、回写结果。已结算 / 不存在的 id 静默 no-op */
function settle(requestId: string, outcome: OpenExternalOutcome, choice?: OpenExternalChoice): void {
  const e = pending.get(requestId);
  if (!e) return;
  clearTimeout(e.timer);
  pending.delete(requestId);
  logger.info('打开外部应用申请结算', {
    requestId,
    ...(choice !== undefined ? { choice } : {}),
    result: outcome.ok
      ? outcome.kind === 'allowed'
        ? `allowed/${outcome.scope}${outcome.already ? '/already' : ''}`
        : outcome.kind
      : outcome.reason,
  });
  deliverResult(e.send, requestId, outcome);
}

/**
 * 按用户的按钮选择落地授权（仅对仍在途的 entry 调用）。
 * 落地前复核：先重读全局状态——挂卡期间已变 'always' 时无论点哪个按钮都回
 * allowed/always/already 且不写第二份状态。写入失败时抛出（调用方不结算，在途保留可重试）。
 */
function outcomeForChoice(e: PendingEntry, choice: OpenExternalChoice): OpenExternalOutcome {
  if (isGlobalAlways()) return allowed('always', true);
  if (choice === 'deny') return failure('denied');
  if (choice === 'always') {
    updateGlobalSettings({ sandboxOpenExternalPolicy: 'always' });
    return allowed('always', false);
  }
  // choice === 'session'：只在会话归属解析成功时可用
  if (e.sessionId === null || !e.payload.canSession) {
    return failure('bad-request', '无法确定这条申请属于哪个会话，不能授予本会话授权。');
  }
  // 落地前复核：会话已不存在 → 不写授权键（否则留下永不清除的孤儿键）
  if (safeGetSession(e.sessionId) === null) {
    return failure('session-gone');
  }
  grantSessionOpen(e.sessionId);
  return allowed('session', false);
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

  // 同一 requestId 已在途：拒绝新请求，不覆盖在途表
  if (pending.has(requestId)) {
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

  // 3. 已经允许就不再弹卡
  if (isGlobalAlways()) {
    deliverResult(send, requestId, allowed('always', true));
    return true;
  }
  if (sessionId !== null && safeSessionGranted(sessionId)) {
    deliverResult(send, requestId, allowed('session', true));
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
    expiresAt: Date.now() + OPEN_EXTERNAL_WAIT_MS,
  };
  const live = broadcast(OPEN_EXTERNAL_CARD_CHANNEL, payload);
  if (live === 0) {
    deliverResult(send, requestId, failure('no-window'));
    return true;
  }
  // 取代规则（OE-R5）：同一 runtime（childKey）且同一聊天会话的新申请 → 旧在途按拒绝结算；
  // 跨会话或跨运行时的申请不取代（可同时在途）。
  if (sessionId !== null) {
    for (const [id, e] of [...pending]) {
      if (e.childKey === ctx.childKey && e.sessionId === sessionId) {
        settle(id, failure('superseded'));
      }
    }
  }
  const timer = setTimeout(() => settle(requestId, failure('timeout')), OPEN_EXTERNAL_WAIT_MS);
  timer.unref?.();
  pending.set(requestId, { payload, childKey: ctx.childKey, sessionId, timer, send });
  logger.info('打开外部应用申请已弹卡', {
    requestId,
    workspaceId: ctx.workspaceId,
    childKey: ctx.childKey,
    sessionId,
    canSession,
    live,
  });
  return true;
}

/** 请求方运行时退出：该 childKey 全部在途申请按拒绝收敛（Review Focus：运行时不悬着） */
export function resolvePendingOpenByChildExit(childKey: string): void {
  for (const [id, e] of [...pending]) {
    if (e.childKey === childKey) settle(id, failure('runtime-exit'));
  }
}

/** 注册界面答复通道（open-external:reply）：先到先得，非法载荷返回 skipped 且不碰在途表 */
export function registerOpenExternalIpc(): void {
  const { ipcMain } = loadElectronApis();
  if (!ipcMain) return;
  ipcMain.handle(
    OPEN_EXTERNAL_REPLY_INVOKE,
    (_evt, input: { requestId?: unknown; choice?: unknown }) => {
      if (typeof input?.requestId !== 'string' || !isOpenExternalChoice(input.choice)) {
        return { skipped: true };
      }
      return resolveByChoice(input.requestId, input.choice);
    },
  );
}

function resolveByChoice(requestId: string, choice: OpenExternalChoice): { skipped: boolean } {
  const e = pending.get(requestId);
  if (!e) return { skipped: true };
  // outcomeForChoice 可能写库；抛错时在途保留（不先删表，避免丢掉未结算的请求）
  const outcome = outcomeForChoice(e, choice);
  settle(requestId, outcome, choice);
  return { skipped: false };
}

// 测试后门
export async function __resolveOpenForTest(
  requestId: string,
  choice: OpenExternalChoice,
): Promise<{ skipped: boolean }> {
  if (!isOpenExternalChoice(choice)) return { skipped: true };
  return resolveByChoice(requestId, choice);
}

export function __resetOpenPendingForTest(): void {
  for (const [id, e] of pending) {
    clearTimeout(e.timer);
    deliverResult(e.send, id, failure('denied', '测试重置'));
  }
  pending.clear();
}
