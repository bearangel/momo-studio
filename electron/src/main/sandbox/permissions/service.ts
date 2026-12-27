// 主进程权限申请服务（设计 2026-12-26 §8）：在途申请表、策略求值、人工审批结算与
// 子进程结果回写的单一入口。所有入口（子进程 permission:request / 文件工具 / 旧写授权
// IPC / 人工 tool_gate 答复 / hub 代答）都经这里收口，四粒度授权写统一权限存储。
import os from 'node:os';
import { loadElectronApis } from '../../electron-access';
import { logger } from '../../logger';
import { getDb } from '../../storage/db';
import { resolveStreamOwner } from '../../storage/messages/repo';
import { getSession } from '../../storage/sessions/repo';
import { getHumanRequest, markExpired, tryAnswer, type HumanRequestRow } from '../../storage/tasks/human-requests-repo';
import { getWorkspace } from '../../workspace/crud';
import { setPermissionPendingHooks } from '../write-blocked-emit';
import {
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_SETTLED_CHANNEL,
  OPEN_EXTERNAL_WAIT_MS,
  REQUEST_OPEN_EXTERNAL_TOOL_NAME,
  type OpenExternalCardPayload,
  type OpenExternalOutcome,
} from '../open-external-protocol';
import { insertPermissionRequestRow, notifyToolGateHuman } from './gate-rows';
import { resolveWorkspaceGitProtectedPaths } from './protected-configs';
import { isReadonlySession, recordReadonlyDenied } from './readonly';
import { evaluatePermission } from './rules';
import {
  addPermissionGrant,
  appendUserRule,
  getPermissionMode,
  listAllPermissionGrants,
  listSessionGrants,
  listWorkspaceGrants,
  readUserRulesDoc,
  removeUserRuleById,
  revokePermissionGrant,
  setPermissionSessionCleanupHook,
  setPermissionWorkspaceCleanupHook,
} from './store';
import {
  PERMISSION_RESULT_TYPE,
  PERMISSION_WAIT_MS,
  isPermissionScope,
  normalizePermissionChildRequest,
  type PermissionDecision,
} from './protocol';
import type {
  PermissionGrant,
  PermissionResource,
  PermissionResourceView,
  PermissionRule,
  PermissionScope,
} from './types';

export interface PermissionAskInput {
  requestId: string;
  streamSessionId: string;
  workspaceId?: string;
  childKey: string;
  toolName: string;
  command?: string;
  resource: PermissionResourceView;
}

export interface PermissionPendingView {
  kind: 'tool_gate' | 'open_external';
  requestId: string;
  humanRequestId?: string;
  sessionId: string | null;
  workspaceId: string | null;
  streamSessionId: string;
  toolName: string;
  resource: PermissionResourceView;
  scopes: PermissionScope[];
  childKey?: string;
  createdAt: number;
  /** 发起请求的成员展示名（hub 等待摘要 / 旧写授权信号用；缺省 null） */
  agentName?: string | null;
  /** 原始命令摘要（缺省取 resource.command） */
  command?: string;
}

interface Waiter {
  requestId: string;
  childKey: string;
  streamSessionId: string;
  resolve: (decision: PermissionDecision) => void;
}

interface Entry {
  kind: 'tool_gate';
  view: PermissionPendingView;
  key: string;
  waiters: Waiter[];
  timer: NodeJS.Timeout;
}

/** open_external 在途申请（与 tool_gate 同表另一 kind，不另建 pending 表） */
export interface OpenExternalPendingRecord {
  requestId: string;
  childKey: string;
  workspaceId: string | null;
  sessionId: string | null;
  payload: OpenExternalCardPayload;
  send: (payload: unknown) => void;
  timer: NodeJS.Timeout;
}

interface OpenExternalEntry {
  kind: 'open_external';
  record: OpenExternalPendingRecord;
}

type PendingEntry = Entry | OpenExternalEntry;

/** tool_gate 在途申请：按去重键索引（FIFO 展示） */
const entriesByKey = new Map<string, Entry>();
/** 统一在途表：按 requestId 索引（tool_gate 与 open_external 两种 kind） */
const entriesByRequest = new Map<string, PendingEntry>();

/** 打开外部应用「只这一次」租约：聊天会话 id → 过期时刻（2 分钟 TTL，内存态不落库） */
const OPEN_EXTERNAL_ONCE_TTL_MS = 120_000;
const onceOpenExternalLeases = new Map<string, number>();

function isGateEntry(entry: PendingEntry | undefined): entry is Entry {
  return entry?.kind === 'tool_gate';
}

/** 打开外部应用申请登记（timer 以 payload.expiresAt 为准，钳到 ≥ 0） */
export function registerOpenExternalPending(input: {
  requestId: string;
  childKey: string;
  workspaceId: string | null;
  sessionId: string | null;
  payload: OpenExternalCardPayload;
  send: (payload: unknown) => void;
  onTimeout: () => void;
}): void {
  const prior = entriesByRequest.get(input.requestId);
  if (prior !== undefined && prior.kind !== 'open_external') {
    // 跨 kind 同 requestId：不得覆盖既有 tool_gate 在途申请（调用方应先判冲突）
    logger.warn('打开外部应用申请 requestId 与在途权限申请冲突，忽略登记', {
      requestId: input.requestId,
    });
    return;
  }
  if (prior?.kind === 'open_external') {
    clearTimeout(prior.record.timer);
    entriesByRequest.delete(input.requestId);
  }
  const delay = Math.max(0, input.payload.expiresAt - Date.now());
  const timer = setTimeout(() => {
    const current = entriesByRequest.get(input.requestId);
    if (current?.kind !== 'open_external' || current.record.timer !== timer) return;
    input.onTimeout();
  }, delay);
  timer.unref?.();
  const record: OpenExternalPendingRecord = {
    requestId: input.requestId,
    childKey: input.childKey,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    payload: input.payload,
    send: input.send,
    timer,
  };
  entriesByRequest.set(input.requestId, { kind: 'open_external', record });
}

export function getOpenExternalPending(requestId: string): OpenExternalPendingRecord | undefined {
  const entry = entriesByRequest.get(requestId);
  return entry?.kind === 'open_external' ? entry.record : undefined;
}

export function deleteOpenExternalPending(requestId: string): OpenExternalPendingRecord | undefined {
  const entry = entriesByRequest.get(requestId);
  if (entry?.kind !== 'open_external') return undefined;
  clearTimeout(entry.record.timer);
  entriesByRequest.delete(requestId);
  return entry.record;
}

function allOpenExternalPending(): OpenExternalPendingRecord[] {
  const out: OpenExternalPendingRecord[] = [];
  for (const entry of entriesByRequest.values()) {
    if (entry.kind === 'open_external') out.push(entry.record);
  }
  return out;
}

/** 列出全部 open_external 在途申请（测试重置与统一列表合并用） */
export function listAllOpenExternalPending(): OpenExternalPendingRecord[] {
  return allOpenExternalPending();
}

export function listOpenExternalPendingByChild(childKey: string): OpenExternalPendingRecord[] {
  return allOpenExternalPending().filter((record) => record.childKey === childKey);
}

export function listOpenExternalPendingBySession(sessionId: string): OpenExternalPendingRecord[] {
  return allOpenExternalPending().filter((record) => record.sessionId === sessionId);
}

export function listOpenExternalPendingByWorkspace(workspaceId: string): OpenExternalPendingRecord[] {
  return allOpenExternalPending().filter((record) => record.workspaceId === workspaceId);
}

/** requestId 是否已被任一 kind 的在途申请占用（跨 kind 冲突守卫） */
export function isPendingRequestId(requestId: string): boolean {
  return entriesByRequest.has(requestId);
}

/** 下发「只这一次」租约（聊天会话键；2 分钟内有效） */
export function grantOnceOpenExternal(sessionId: string): void {
  onceOpenExternalLeases.set(sessionId, Date.now() + OPEN_EXTERNAL_ONCE_TTL_MS);
}

/** 消费一次性租约：有效则删除并 true；无租约 / 已过期 false（过期项一并删除） */
export function consumeOnceOpenExternal(sessionId: string): boolean {
  const expiresAt = onceOpenExternalLeases.get(sessionId);
  if (expiresAt === undefined) return false;
  onceOpenExternalLeases.delete(sessionId);
  return Date.now() < expiresAt;
}

export function clearOnceOpenExternal(sessionId: string): void {
  onceOpenExternalLeases.delete(sessionId);
}

/** 会话 / 工作空间清理时 open_external 在途结算钩子（open-external.ts 装载时注册；未注册时用本模块兜底） */
let openExternalSessionCleanupHook: ((sessionId: string) => void) | null = null;
let openExternalWorkspaceCleanupHook: ((workspaceId: string) => void) | null = null;
export function setOpenExternalSessionCleanupHook(fn: ((sessionId: string) => void) | null): void {
  openExternalSessionCleanupHook = fn;
}
export function setOpenExternalWorkspaceCleanupHook(fn: ((workspaceId: string) => void) | null): void {
  openExternalWorkspaceCleanupHook = fn;
}

/** 未注册钩子时（或钩子未覆盖时）的直接结算：回写指定失败结果并广播撤回 */
function settleOrphanOpenExternalPending(
  records: OpenExternalPendingRecord[],
  choiceTag: string,
  outcome: Extract<OpenExternalOutcome, { ok: false }>,
): void {
  for (const record of records) {
    clearTimeout(record.timer);
    deleteOpenExternalPending(record.requestId);
    logger.info('打开外部应用申请结算', {
      requestId: record.requestId,
      choice: choiceTag,
      result: outcome.reason,
    });
    try {
      record.send({
        type: OPEN_EXTERNAL_RESULT_TYPE,
        requestId: record.requestId,
        outcome,
      });
    } catch (error) {
      logger.warn('打开外部应用申请结果回写失败（通道已关闭）', {
        requestId: record.requestId,
        error: errorText(error),
      });
    }
    for (const window of liveWindows()) {
      try {
        window.webContents.send(OPEN_EXTERNAL_SETTLED_CHANNEL, { requestId: record.requestId });
      } catch (error) {
        logger.warn('打开外部应用申请撤回广播失败', {
          requestId: record.requestId,
          error: errorText(error),
        });
      }
    }
  }
}

/** 安全读取会话行是否存在（DB 异常时保守视为仍存在，不误结算在途申请） */
function safeSessionExists(sessionId: string): boolean {
  try {
    return getSession(sessionId) !== null;
  } catch {
    return true;
  }
}

function denied(
  reason: Extract<PermissionDecision, { kind: 'deny' }>['reason'],
  message: string,
): PermissionDecision {
  return { kind: 'deny', reason, message, ...(reason === 'hard' ? { hard: true } : {}) };
}

function allowFor(view: PermissionResourceView, scope: PermissionScope): PermissionDecision {
  return {
    kind: 'allow',
    scope,
    allows: view.targets.map((target) => ({ path: target.canonical, match: target.match })),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 把资源视图投影成求值器消费的资源列表（多目标 → 多条，命令 / 网络 / 打开应用单条） */
function resourcesOf(view: PermissionResourceView): PermissionResource[] {
  switch (view.kind) {
    case 'file_read':
      return view.targets.map((target) => ({ kind: 'file_read', path: target.canonical }));
    case 'file_write':
      return view.targets.map((target) => ({ kind: 'file_write', path: target.canonical }));
    case 'external_directory':
      return view.targets.map((target) => ({ kind: 'external_directory', path: target.canonical, op: 'write' }));
    case 'command':
      return [{ kind: 'command', command: view.command ?? '' }];
    case 'network':
      return [{ kind: 'network', host: view.host ?? '' }];
    case 'open_external':
      return [{ kind: 'open_external' }];
  }
}

/** 持久化审批结果：session / workspace 写作用域 grant，forever 追加用户全局 allow 规则 */
function saveApproval(entry: Entry, scope: PermissionScope): void {
  if (scope === 'once') return;
  const { view } = entry;
  const values = resourcesOf(view.resource);
  if (scope === 'session' || scope === 'workspace') {
    const key = scope === 'session' ? view.sessionId : view.workspaceId;
    if (!key) throw new Error('授权范围不存在');
    values.forEach((resource, index) => {
      const target = view.resource.targets[index];
      addPermissionGrant(scope, key, {
        effect: 'allow',
        resource,
        ...(target ? { match: target.match, display: target.display } : {}),
        requestId: view.requestId,
      });
    });
    return;
  }
  for (const [index, resource] of values.entries()) {
    const target = view.resource.targets[index];
    let rule: PermissionRule;
    switch (resource.kind) {
      case 'file_read':
      case 'file_write':
        rule = {
          type: 'file',
          op: resource.kind === 'file_read' ? 'read' : 'write',
          path: resource.path,
          match: target?.match ?? 'exact',
          effect: 'allow',
        };
        break;
      case 'external_directory':
        rule = { type: 'external_directory', path: resource.path, op: resource.op, effect: 'allow' };
        break;
      case 'command':
        rule = { type: 'command', prefix: resource.command, effect: 'allow' };
        break;
      case 'network':
        rule = { type: 'network', host: resource.host, port: resource.port, effect: 'allow' };
        break;
      case 'open_external':
        rule = { type: 'open_external', effect: 'allow' };
        break;
    }
    appendUserRule(rule);
  }
}

/** 主动过期时更新 human_requests 行并推 human:changed（行已答复 / 已过期时不重推） */
function expireRow(entry: Entry): void {
  const rowId = entry.view.humanRequestId;
  if (!rowId) return;
  try {
    if (markExpired(rowId) > 0) {
      const row = getHumanRequest(rowId);
      if (row) notifyToolGateHuman(row, 'expired');
    }
  } catch (error) {
    logger.warn('权限请求行过期失败', { requestId: entry.view.requestId, error: errorText(error) });
  }
}

/** 结算一个在途申请：清定时器、移表、回写所有等待方（同一去重组的多个子进程各自按 requestId 配对） */
function settle(entry: Entry, decision: PermissionDecision, expire = false): void {
  if (entriesByKey.get(entry.key) !== entry) return;
  clearTimeout(entry.timer);
  entriesByKey.delete(entry.key);
  for (const waiter of entry.waiters) entriesByRequest.delete(waiter.requestId);
  if (expire) expireRow(entry);
  for (const waiter of entry.waiters) waiter.resolve(decision);
}

function approve(entry: Entry, scope: PermissionScope, expire = false): void {
  if (!entry.view.scopes.includes(scope)) {
    settle(entry, denied('invalid', '授权范围不可用'), expire);
    return;
  }
  try {
    getDb().transaction(() => saveApproval(entry, scope)).immediate();
  } catch (error) {
    logger.warn('权限授权保存失败', { requestId: entry.view.requestId, scope, error: errorText(error) });
    settle(entry, denied('error', '权限授权保存失败'), expire);
    return;
  }
  logger.info('权限申请已批准', {
    requestId: entry.view.requestId,
    scope,
    kind: entry.view.resource.kind,
  });
  settle(entry, allowFor(entry.view.resource, scope), expire);
}

/** 安全读取会话行（DB 异常降级 null，不阻断申请主路径） */
function safeSessionTitle(sessionId: string): string | null {
  try {
    return getSession(sessionId)?.title ?? null;
  } catch (error) {
    logger.warn('权限申请读取会话标题失败', { sessionId, error: errorText(error) });
    return null;
  }
}

/** 解析会话归属；跨工作空间的流视为非法（子进程不能借别人的流拿会话授权） */
function resolveOwnerSession(input: PermissionAskInput): { sessionId: string | null } | { denied: PermissionDecision } {
  try {
    const owner = resolveStreamOwner(input.streamSessionId);
    if (owner && owner.workspaceId !== null && input.workspaceId && owner.workspaceId !== input.workspaceId) {
      return { denied: denied('invalid', '权限申请的会话不属于当前工作空间') };
    }
    return { sessionId: owner?.sessionId ?? null };
  } catch (error) {
    logger.warn('权限申请解析会话归属失败', { error: errorText(error) });
    return { sessionId: null };
  }
}

/** 同会话 + 同资源 + 同目标的单飞去重键（目标按规范路径 / 匹配形排序） */
function dedupeKey(sessionId: string | null, workspaceId: string | null, resource: PermissionResourceView): string {
  return JSON.stringify([
    sessionId ?? 'anonymous',
    workspaceId,
    resource.kind,
    resource.targets.map((target) => [target.canonical, target.match] as const).sort(),
    resource.command ?? '',
    resource.host ?? '',
  ]);
}

function liveWindows(): Array<{ isDestroyed(): boolean; webContents: { send(channel: string, ...args: unknown[]): void } }> {
  try {
    return loadElectronApis().BrowserWindow?.getAllWindows().filter((window) => !window.isDestroyed()) ?? [];
  } catch (error) {
    logger.warn('权限申请读取窗口列表失败', { error: errorText(error) });
    return [];
  }
}

async function request(input: PermissionAskInput, agentName: string | null): Promise<PermissionDecision> {
  const owner = resolveOwnerSession(input);
  if ('denied' in owner) return owner.denied;
  const sessionId = owner.sessionId;
  const workspaceId = input.workspaceId ?? null;

  // requestId 已被其它 kind 的在途申请占用（跨 kind 冲突）：不得覆盖，直接拒绝
  if (entriesByRequest.has(input.requestId)) {
    return denied('invalid', '权限请求编号重复');
  }

  // readonly 会话（hub 只读委派）：所有申请直接拒绝，不弹卡不落行
  if (sessionId !== null && isReadonlySession(sessionId)) {
    recordReadonlyDenied(sessionId, input.command ?? input.toolName);
    return denied('readonly', '只读会话不能申请权限');
  }

  try {
    const workspace = workspaceId ? getWorkspace(workspaceId) : null;
    const workspaceDir = workspace?.directoryPath;
    let protectedPaths: string[] = [];
    if (workspaceDir) {
      try {
        protectedPaths = resolveWorkspaceGitProtectedPaths(workspaceDir);
      } catch (error) {
        logger.warn('权限申请解析工作空间受保护路径失败', { workspaceId, error: errorText(error) });
      }
    }
    const targets = resourcesOf(input.resource);
    if (targets.length === 0) return denied('invalid', '权限申请资源为空');
    const shared = {
      home: os.homedir(),
      workspaceDir,
      workspaceProtectedPaths: protectedPaths,
      preset: getPermissionMode(),
      sessionGrants: sessionId ? listSessionGrants(sessionId) : [],
      workspaceGrants: workspaceId ? listWorkspaceGrants(workspaceId) : [],
      userRules: readUserRulesDoc(),
    };
    const results = targets.map((resource) => evaluatePermission({ ...shared, resource }));
    // 优先级：硬边界 > 显式 deny 规则 > 全部 allow > ask（进入审批）
    if (results.some((result) => result.reason === 'hard')) {
      return denied('hard', '请求命中禁止访问的安全边界');
    }
    if (results.some((result) => result.effect === 'deny')) {
      return denied('denied', '权限规则拒绝此请求');
    }
    if (results.every((result) => result.effect === 'allow')) {
      return allowFor(input.resource, 'once');
    }

    const key = dedupeKey(sessionId, workspaceId, input.resource);
    const existing = entriesByKey.get(key);
    if (existing) {
      return new Promise<PermissionDecision>((resolve) => {
        existing.waiters.push({
          requestId: input.requestId,
          childKey: input.childKey,
          streamSessionId: input.streamSessionId,
          resolve,
        });
        entriesByRequest.set(input.requestId, existing);
      });
    }

    const windows = liveWindows();
    if (windows.length === 0) return denied('no-window', '没有可用窗口审批权限申请');
    const scopes: PermissionScope[] = [
      'once',
      ...(sessionId ? ['session' as const] : []),
      ...(workspaceId ? ['workspace' as const] : []),
      'forever',
    ];
    const now = Date.now();
    const expiresAt = now + PERMISSION_WAIT_MS;
    const sessionTitle = sessionId ? safeSessionTitle(sessionId) : null;
    const view: PermissionPendingView = {
      kind: 'tool_gate',
      requestId: input.requestId,
      sessionId,
      workspaceId,
      streamSessionId: input.streamSessionId,
      toolName: input.toolName,
      resource: input.resource,
      scopes,
      childKey: input.childKey,
      createdAt: now,
      agentName,
      command: input.command,
    };
    if (sessionId !== null) {
      try {
        const row = insertPermissionRequestRow({
          sessionId,
          requestId: input.requestId,
          toolName: input.toolName,
          command: input.command ?? '',
          targets: input.resource.targets,
          resource: input.resource,
          scopes,
          expiresAt,
        });
        view.humanRequestId = row.id;
      } catch (error) {
        logger.warn('权限申请落行失败', { requestId: input.requestId, error: errorText(error) });
        return denied('error', '权限申请保存失败');
      }
    }

    return new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => settle(entry, denied('timeout', '权限申请已超时'), true), PERMISSION_WAIT_MS);
      timer.unref?.();
      const entry: Entry = {
        kind: 'tool_gate',
        view,
        key,
        timer,
        waiters: [
          {
            requestId: input.requestId,
            childKey: input.childKey,
            streamSessionId: input.streamSessionId,
            resolve,
          },
        ],
      };
      entriesByKey.set(key, entry);
      entriesByRequest.set(input.requestId, entry);

      // 兼容旧写授权卡载荷：sandbox:writeBlocked 供 InFlightPanel waiting 与旧 write-grant.store 消费
      const signal = {
        sessionId,
        workspaceId,
        dirs: input.resource.targets.map((target) => target.display),
        command: input.command ?? '',
        streamSessionId: input.streamSessionId,
        sourceAgentName: agentName,
        sessionTitle,
      };
      let delivered = 0;
      for (const window of windows) {
        try {
          window.webContents.send('sandbox:writeBlocked', signal);
          delivered += 1;
        } catch (error) {
          logger.warn('权限申请推送失败', { requestId: input.requestId, error: errorText(error) });
        }
      }
      // 所有窗口投递失败（窗口已关闭等竞态）：视同没有可用窗口，拒绝并过期请求行，不留下 pending
      if (delivered === 0) {
        settle(entry, denied('no-window', '没有可用窗口审批权限申请'), true);
      }
    });
  } catch (error) {
    logger.warn('权限申请处理失败', { requestId: input.requestId, error: errorText(error) });
    return denied('error', '权限申请处理失败');
  }
}

export function requestPermission(input: PermissionAskInput): Promise<PermissionDecision> {
  return request(input, null);
}

export async function handleChildPermissionRequest(
  msg: unknown,
  ctx: { childKey: string; workspaceId: string; agentName: string | null },
  send: (payload: unknown) => void,
): Promise<boolean> {
  const parsed = normalizePermissionChildRequest(msg);
  if (!parsed) {
    logger.warn('权限申请消息载荷非法，已忽略');
    return false;
  }
  const decision = await request(
    { ...parsed, workspaceId: ctx.workspaceId, childKey: ctx.childKey },
    ctx.agentName,
  );
  try {
    send({ type: PERMISSION_RESULT_TYPE, requestId: parsed.requestId, decision });
  } catch (error) {
    logger.warn('权限申请结果回写失败（通道已关闭）', {
      requestId: parsed.requestId,
      error: errorText(error),
    });
  }
  return true;
}

/** 解析行 payload 的 permission 段：合法（含 requestId 字符串）才返回，畸形 / 缺失按 legacy 行处理 */
function rowPermissionRequestId(row: HumanRequestRow | null): string | null {
  if (!row || row.kind !== 'tool_gate' || row.payloadJson === null) return null;
  try {
    const parsed: unknown = JSON.parse(row.payloadJson);
    if (!isRecord(parsed) || !isRecord(parsed.permission)) return null;
    return typeof parsed.permission.requestId === 'string' ? parsed.permission.requestId : null;
  } catch {
    return null;
  }
}

function findPendingForRow(rowId: string, permissionRequestId: string): Entry | undefined {
  for (const entry of entriesByKey.values()) {
    if (entry.view.humanRequestId === rowId) return entry;
  }
  const direct = entriesByRequest.get(permissionRequestId);
  return isGateEntry(direct) ? direct : undefined;
}

/**
 * tool_gate 行的权限答复入口（ipc.handlers.ts 经 setToolGateHandler 先调这里再回落 legacy）。
 * 无 permission 载荷（旧 tool_gate / db-pro）→ false 交给 handleToolGateAnswer；
 * 有合法 permission 载荷但已无在途（已结算 / 已退出）→ true（消费掉，不再退回 legacy）；
 * 非 approve/deny → false 让 answerHuman 兜底投递。
 */
export function resolvePermissionToolGate(
  rowId: string,
  answer: { decision?: string; scope?: PermissionScope; text?: string; reason?: string },
): boolean {
  let row: HumanRequestRow | null = null;
  try {
    row = getHumanRequest(rowId);
  } catch (error) {
    logger.warn('权限答复读取人工请求行失败', { rowId, error: errorText(error) });
    return false;
  }
  const permissionRequestId = rowPermissionRequestId(row);
  if (permissionRequestId === null) return false;
  if (answer.decision !== 'approve' && answer.decision !== 'deny') return false;
  const entry = findPendingForRow(rowId, permissionRequestId);
  if (!entry) return true; // 新形态行已无等待方：不落到旧 handleToolGateAnswer 再授权一次
  // 正常链路 answerHuman 已在回调前把行落 answered；这里只在直接调用（测试 / 兼容旁路）
  // 遇到仍 pending 的行时补齐状态，避免旧 pending 行滞留干扰后续答复。
  if (row?.status === 'pending') {
    try {
      tryAnswer(rowId, JSON.stringify(answer), 'permission-service');
    } catch (error) {
      logger.warn('权限答复落行失败', { requestId: entry.view.requestId, error: errorText(error) });
    }
  }
  if (answer.decision === 'deny') {
    logger.info('权限申请已拒绝', { requestId: entry.view.requestId, kind: entry.view.resource.kind });
    settle(entry, denied('denied', answer.reason || '用户拒绝权限申请'));
    return true;
  }
  const scope: PermissionScope = isPermissionScope(answer.scope)
    ? answer.scope
    : answer.text === 'scope:session'
      ? 'session'
      : 'session';
  approve(entry, scope);
  return true;
}

/** 请求方运行时退出：该 childKey 的等待方按 runtime-exit 拒绝；共享组里其余等待方仍可审批 */
export function resolvePendingByChildExit(childKey: string): void {
  for (const entry of [...entriesByKey.values()]) {
    const leaving = entry.waiters.filter((waiter) => waiter.childKey === childKey);
    if (leaving.length === 0) continue;
    if (leaving.length === entry.waiters.length) {
      settle(entry, denied('runtime-exit', '申请方运行时已退出'), true);
      continue;
    }
    entry.waiters = entry.waiters.filter((waiter) => waiter.childKey !== childKey);
    for (const waiter of leaving) {
      entriesByRequest.delete(waiter.requestId);
      waiter.resolve(denied('runtime-exit', '申请方运行时已退出'));
    }
  }
}

/** 把 open_external 在途记录投影成统一待审批视图（与 tool_gate 同列表合并展示） */
function openExternalPendingView(record: OpenExternalPendingRecord): PermissionPendingView {
  const payload = record.payload;
  return {
    kind: 'open_external',
    requestId: record.requestId,
    sessionId: record.sessionId,
    workspaceId: record.workspaceId,
    streamSessionId: '',
    toolName: REQUEST_OPEN_EXTERNAL_TOOL_NAME,
    resource: { kind: 'open_external', targets: [] },
    scopes: payload.scopes,
    childKey: record.childKey,
    createdAt: Math.max(0, payload.expiresAt - OPEN_EXTERNAL_WAIT_MS),
    agentName: payload.agentName,
    command: payload.target,
  };
}

export function listPendingPermissions(sessionId?: string): PermissionPendingView[] {
  const gateViews = [...entriesByKey.values()].map((entry) => entry.view);
  const openViews = allOpenExternalPending().map(openExternalPendingView);
  return [...gateViews, ...openViews]
    .filter((view) => sessionId === undefined || view.sessionId === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function hasPendingPermissionForStream(streamSessionId: string): boolean {
  return [...entriesByKey.values()].some((entry) =>
    entry.waiters.some((waiter) => waiter.streamSessionId === streamSessionId),
  );
}

/** 旧写授权 IPC 兼容：按作用域键与目录匹配在途写权限申请，命中即以对应 scope 结算 */
export function clearPendingPermissionOnGrant(
  scope: 'session' | 'workspace',
  key: string,
  dirs: string[],
): void {
  for (const entry of [...entriesByKey.values()]) {
    const { resource } = entry.view;
    if (resource.kind !== 'file_write' && resource.kind !== 'external_directory') continue;
    const ownerKey = scope === 'session' ? entry.view.sessionId : entry.view.workspaceId;
    if (ownerKey !== key) continue;
    // 必须覆盖全部目标（多目标申请只覆盖其中一部分时不得批准整张卡）
    if (resource.targets.length === 0) continue;
    if (!resource.targets.every((target) => dirs.includes(target.display) || dirs.includes(target.canonical))) {
      continue;
    }
    approve(entry, scope, true);
  }
}

/** 旧写授权拒绝 / 会话清理兼容：sessionId 匹配（null = 所有会话）且目录相交（空 = 全清）即拒绝 */
export function clearPendingPermissionOnDeny(sessionId: string | null, dirs: string[]): void {
  const patterns = Array.isArray(dirs) ? dirs : [];
  for (const entry of [...entriesByKey.values()]) {
    if (sessionId !== null && entry.view.sessionId !== sessionId) continue;
    const targets = entry.view.resource.targets;
    if (
      patterns.length > 0 &&
      targets.length > 0 &&
      !targets.some((target) => patterns.includes(target.display) || patterns.includes(target.canonical))
    ) {
      continue;
    }
    settle(entry, denied('denied', '用户拒绝权限申请'), true);
  }
}

export function __resetPermissionServiceForTest(): void {
  for (const entry of [...entriesByKey.values()]) {
    settle(entry, denied('runtime-exit', '权限服务已重置'), true);
  }
  for (const entry of [...entriesByRequest.values()]) {
    if (entry.kind === 'open_external') clearTimeout(entry.record.timer);
  }
  entriesByKey.clear();
  entriesByRequest.clear();
  onceOpenExternalLeases.clear();
}

function grantView(grant: PermissionGrant): {
  id: string;
  kind: string;
  display: string;
  match?: string;
  createdAt: string;
} {
  const resource = grant.resource;
  const fallback = 'path' in resource
    ? resource.path
    : resource.kind === 'command'
      ? resource.command
      : resource.kind === 'network'
        ? resource.host
        : '打开外部应用';
  return {
    id: grant.id,
    kind: resource.kind,
    display: grant.display ?? fallback,
    ...(grant.match ? { match: grant.match } : {}),
    createdAt: grant.createdAt,
  };
}

function ruleSummary(rule: PermissionRule): string {
  if (rule.type === 'file') return `${rule.op === 'read' ? '读取' : '写入'} ${rule.path}`;
  if (rule.type === 'external_directory') return `外部目录 ${rule.path}`;
  if (rule.type === 'command') return `命令 ${rule.prefix}`;
  if (rule.type === 'network') return `网络 ${rule.host}`;
  return '打开外部应用';
}

/** 装配权限服务与旧写授权 / 会话清理的互操作挂钩（模块装载即生效，IPC 注册时再确认一次） */
function bindIntegrationHooks(): void {
  setPermissionSessionCleanupHook((sessionId) => {
    clearPendingPermissionOnDeny(sessionId, []);
    clearOnceOpenExternal(sessionId);
    openExternalSessionCleanupHook?.(sessionId);
    // 兜底：open-external.ts 未装载（或无钩子）时也把该会话的 open_external pending 结算掉
    settleOrphanOpenExternalPending(
      listOpenExternalPendingBySession(sessionId),
      'session-cleanup',
      {
        ok: false,
        reason: 'session-gone',
        message: '会话已不存在，无法记录「本会话允许」，已按拒绝处理。',
      },
    );
  });
  setPermissionWorkspaceCleanupHook((workspaceId) => {
    // 工作空间内已删会话的在途 tool_gate 一并结算（工作空间拆除后无会话可答复）
    for (const entry of [...entriesByKey.values()]) {
      if (entry.view.workspaceId !== workspaceId) continue;
      if (entry.view.sessionId !== null && safeSessionExists(entry.view.sessionId)) continue;
      settle(entry, denied('runtime-exit', '工作空间已不存在，权限申请已取消'), true);
    }
    // 工作空间内 open_external 在途：关联会话的一次性租约同清，再结算申请并广播撤回
    for (const record of listOpenExternalPendingByWorkspace(workspaceId)) {
      if (record.sessionId !== null) clearOnceOpenExternal(record.sessionId);
    }
    // 已不存在会话残留的 once 租约一并清掉（拆除后会话行已删）
    for (const sessionId of [...onceOpenExternalLeases.keys()]) {
      if (!safeSessionExists(sessionId)) clearOnceOpenExternal(sessionId);
    }
    openExternalWorkspaceCleanupHook?.(workspaceId);
    settleOrphanOpenExternalPending(listOpenExternalPendingByWorkspace(workspaceId), 'workspace-cleanup', {
      ok: false,
      reason: 'bad-request',
      message: '工作空间已不存在，申请已取消，按拒绝处理。',
    });
  });
  setPermissionPendingHooks({
    list: (sessionId) =>
      listPendingPermissions(sessionId)
        .filter((view) => view.resource.kind === 'file_write' || view.resource.kind === 'external_directory')
        .map((view) => ({
          sessionId: view.sessionId,
          workspaceId: view.workspaceId,
          streamSessionId: view.streamSessionId,
          dirs: view.resource.targets.map((target) => target.display),
          command: view.command ?? '',
          sourceAgentName: view.agentName ?? null,
          sessionTitle: view.sessionId ? safeSessionTitle(view.sessionId) : null,
        })),
    grant: clearPendingPermissionOnGrant,
    deny: clearPendingPermissionOnDeny,
    hasPending: hasPendingPermissionForStream,
  });
}

export function registerPermissionIpc(): void {
  const ipc = loadElectronApis().ipcMain;
  if (!ipc) {
    logger.warn('权限 IPC 未注册（ipcMain 不可用）');
    bindIntegrationHooks();
    return;
  }
  ipc.handle('permissions:listGrants', () => {
    const all = listAllPermissionGrants();
    return {
      sessions: all.sessions.map((item) => ({
        sessionId: item.sessionId,
        title: safeSessionTitle(item.sessionId),
        grants: item.grants.map(grantView),
      })),
      workspaces: all.workspaces.map((item) => ({
        workspaceId: item.workspaceId,
        name: getWorkspace(item.workspaceId)?.name ?? null,
        grants: item.grants.map(grantView),
      })),
      rules: all.rules.map((rule) => ({
        id: rule.id,
        type: rule.type,
        effect: rule.effect,
        summary: ruleSummary(rule),
      })),
    };
  });
  ipc.handle('permissions:revokeGrant', (_event, arg: unknown) => {
    if (!arg || typeof arg !== 'object') throw new Error('授权参数无效');
    const data = arg as { scope?: unknown; key?: unknown; grantId?: unknown };
    if (data.scope !== 'session' && data.scope !== 'workspace') throw new Error('授权参数无效：scope 须为 session 或 workspace');
    if (typeof data.key !== 'string' || data.key.trim() === '') throw new Error('授权参数无效：key 缺失');
    if (typeof data.grantId !== 'string' || data.grantId.trim() === '') {
      throw new Error('授权参数无效：grantId 缺失');
    }
    if (!revokePermissionGrant(data.scope, data.key, data.grantId)) throw new Error('授权不存在');
    logger.info('权限授权已撤销', { scope: data.scope, key: data.key });
  });
  ipc.handle('permissions:revokeRule', (_event, arg: unknown) => {
    if (!arg || typeof arg !== 'object') throw new Error('权限规则参数无效');
    const data = arg as { ruleId?: unknown };
    if (typeof data.ruleId !== 'string' || data.ruleId.trim() === '') {
      throw new Error('权限规则编号无效');
    }
    if (!removeUserRuleById(data.ruleId)) throw new Error('权限规则不存在');
    logger.info('权限规则已撤销', { ruleId: data.ruleId });
  });
  ipc.handle('permissions:setOpenExternalPolicy', (_event, arg: unknown) => {
    if (!arg || typeof arg !== 'object') throw new Error('权限策略参数无效');
    const data = arg as { policy?: unknown };
    if (data.policy !== 'request' && data.policy !== 'always') {
      throw new Error('权限策略参数无效：policy 须为 request 或 always');
    }
    if (data.policy === 'always') {
      const doc = readUserRulesDoc();
      if (!doc.rules.some((rule) => rule.type === 'open_external' && rule.effect === 'allow')) {
        appendUserRule({ type: 'open_external', effect: 'allow' });
      }
    } else {
      const doc = readUserRulesDoc();
      for (const rule of doc.rules) {
        if (rule.type === 'open_external' && rule.effect === 'allow' && typeof rule.id === 'string') {
          removeUserRuleById(rule.id);
        }
      }
    }
    logger.info('打开外部应用策略已更新', { policy: data.policy });
  });
  bindIntegrationHooks();
}

// 模块装载即挂互操作挂钩：applyRunPolicy(readonly) / 会话删除 / 工作空间拆除直接经
// write-grant 的 clearSessionGrants 清在途申请，不依赖 IPC 注册先后顺序。
bindIntegrationHooks();
