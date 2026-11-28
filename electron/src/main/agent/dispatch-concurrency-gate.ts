// electron/src/main/agent/dispatch-concurrency-gate.ts
//
// 派发并发闸门（并发上限 spec 2026-11-28 §5.3/§5.12）：按模型供应商限制同时在跑的
// 派发轮数量，超出上限的派发排队，名额归还后按先进先出同步补位。纯内存，无定时器。
//
// 依赖方向（防环）：本模块只 import storage/db、logger 与叶子模块 agent-model-ref；
// **不 import provider-crud**——provider-crud 要在 updateProvider 末尾通知本模块
// （providerCapChanged），反向再 import 即成环，故 capFor 直接查库。
// isBlockedForResume 需要的 instance→provider 解析走叶子模块 agent-model-ref
// （只依赖 storage/db，无环）；spawn-helpers.resolveDispatchProviderId 同源。
//
// 术语（spec §5.1）：在跑 = 已通过闸门并启动、持有一个名额；排队 = 已注册、未启动、
// 不占名额。有效在跑数 = max(闸门在跑集合大小, countActiveDispatchRounds)——取最大值
// 而非相加（裁定 C12）：闸门放行的链两边都会数到；配额续跑的任务只有数据库这边数得到。

import { getDb } from '../storage/db';
import { logger } from '../logger';
import { resolveAgentModelRef } from './agent-model-ref';
import type { DispatchRegistry } from './dispatch-registry';

/** 上限缺省值：列 NULL（未设置）或供应商行不存在时按 3（与任务看板默认一致，保守值） */
export const DEFAULT_PROVIDER_MAX_CONCURRENCY = 3;

export interface GateAdmitInput {
  taskId: string;
  /** null = 目标 agent 的供应商无法解析 → 不限、不计数 */
  providerId: string | null;
  /** 只在「排队后被补位」时由闸门调用；立即启动不由闸门调用（调用方沿用现有代码启动） */
  start: () => Promise<void>;
}

export interface GateAdmitResult {
  queued: boolean;
  /** 本次调用是否为该任务新占了一个名额 */
  acquired: boolean;
  /** 仅 queued 时：前面还有几个（0 = 下一个开始） */
  position?: number;
  running?: number;
  cap?: number;
}

/** 排队条目：准入入参 + 入队时刻（先进先出的次序证据） */
interface GateQueueEntry extends GateAdmitInput {
  enqueuedAt: number;
}

/** 每个供应商一份状态 */
interface ProviderGateState {
  running: Set<string>;
  queue: GateQueueEntry[];
}

const states = new Map<string, ProviderGateState>();

let capacityFreedListener: (() => void) | null = null;
let queueChangedListener: ((providerId: string) => void) | null = null;

function stateFor(providerId: string): ProviderGateState {
  let s = states.get(providerId);
  if (!s) {
    s = { running: new Set(), queue: [] };
    states.set(providerId, s);
  }
  return s;
}

/** 空状态条目随手回收，防 Map 随供应商增删无界累积 */
function pruneIfEmpty(providerId: string): void {
  const s = states.get(providerId);
  if (s && s.running.size === 0 && s.queue.length === 0) {
    states.delete(providerId);
  }
}

/**
 * 供应商上限（migration 088）。直接查库、不读 provider-crud（防环，见文件头）。
 * 语义：NULL / 行不存在 → 默认 3；0 → 不限制；1–64 → 上限。
 * 查询失败 fail-safe 按默认 3（warn 不抛——准入判定不值得炸派发路径，
 * 同 resolveTargetVision 的降级口径）。
 */
function capFor(providerId: string): number {
  try {
    const row = getDb()
      .prepare('SELECT max_concurrency FROM model_providers WHERE id = ?')
      .get(providerId) as { max_concurrency: number | null } | undefined;
    const value = row?.max_concurrency;
    if (value === null || value === undefined) return DEFAULT_PROVIDER_MAX_CONCURRENCY;
    return value;
  } catch (err) {
    logger.warn('供应商并发上限查询失败，按默认值放行', {
      providerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return DEFAULT_PROVIDER_MAX_CONCURRENCY;
  }
}

/**
 * 数据库口径的在跑派发轮数（spec §5.12）：origin=dispatch、任务 in_progress、
 * 当前 run running 的行，按目标 agent 定义的供应商归账。被中断的链不计入
 * （run 已 failed、任务行停在 in_progress 等续派）；等待裁决/答复的链不计入
 * （任务行 waiting_human / submitted）。
 *
 * excludeTaskId（仅 release 传）：把刚归还的这条链排除在数据库口径之外——链落定时
 * registry.settle（归还名额）先于 ledgerSettleDispatch（账本落定），归还那一刻
 * 该链的库行仍是 in_progress + run running，不排除则补位判定永远等于上限，
 * 「一个子任务做完、下一个开始」要等下一次 pumpAll（最长 30 秒）。
 */
function countActiveDispatchRounds(providerId: string, excludeTaskId?: string): number {
  try {
    const row =
      excludeTaskId === undefined
        ? (getDb()
            .prepare(
              `SELECT COUNT(*) AS n
               FROM tasks t
               JOIN task_runs r ON r.id = t.current_run_id
               JOIN workspace_agent_members m ON m.instance_id = t.assignee_agent_id
               JOIN agent_definitions d ON d.id = m.agent_definition_id
               WHERE t.origin = 'dispatch' AND t.status = 'in_progress' AND r.status = 'running'
                 AND d.model_provider_id = ?`,
            )
            .get(providerId) as { n: number })
        : (getDb()
            .prepare(
              `SELECT COUNT(*) AS n
               FROM tasks t
               JOIN task_runs r ON r.id = t.current_run_id
               JOIN workspace_agent_members m ON m.instance_id = t.assignee_agent_id
               JOIN agent_definitions d ON d.id = m.agent_definition_id
               WHERE t.origin = 'dispatch' AND t.status = 'in_progress' AND r.status = 'running'
                 AND d.model_provider_id = ? AND t.id <> ?`,
            )
            .get(providerId, excludeTaskId) as { n: number });
    return row.n;
  } catch (err) {
    logger.warn('在跑派发轮计数查询失败，按 0 处理', {
      providerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/** 有效在跑数 = max(闸门在跑集合大小, 数据库口径)——取最大值而非相加（裁定 C12） */
function effectiveRunning(providerId: string, excludeTaskId?: string): number {
  const gateRunning = states.get(providerId)?.running.size ?? 0;
  return Math.max(gateRunning, countActiveDispatchRounds(providerId, excludeTaskId));
}

/** 该供应商此刻是否有空位（0 = 不限制视为永远有空位）；excludeTaskId 语义同 countActiveDispatchRounds */
function hasFreeCapacity(providerId: string, excludeTaskId?: string): boolean {
  const cap = capFor(providerId);
  if (cap === 0) return true;
  return effectiveRunning(providerId, excludeTaskId) < cap;
}

function notifyQueueChanged(providerId: string): void {
  try {
    queueChangedListener?.(providerId);
  } catch (err) {
    // 监听器异常隔离：绝不顺着归还栈向外抛（pump 在条目已出队后通知，抛出会让
    // 该条目占着名额却永远不启动；判定④先入队再通知，抛出会把异常甩给派发调用方）
    logger.error('队列变化监听器抛错（已隔离，不影响闸门结果）', {
      providerId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function notifyCapacityFreed(providerId: string): void {
  try {
    capacityFreedListener?.();
  } catch (err) {
    logger.error('容量释放监听器抛错（已隔离，不影响闸门结果）', {
      providerId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 补位启动不走直接调用——补位发生在归还名额的调用栈里，那里接不住启动抛出的异常 */
function launchQueued(providerId: string, entry: GateQueueEntry): void {
  void Promise.resolve()
    .then(entry.start)
    .catch((err: unknown) => {
      logger.error('闸门补位启动失败，归还名额', {
        providerId,
        taskId: entry.taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      // 启动失败即未占住名额：归还并继续补位下一个（release 幂等，按 taskId 查找）
      release(entry.taskId);
    });
}

/**
 * 补位是同步的：归还名额 / 上限调大后立即评估，只要队列非空且有空位就拉起到上限为止。
 * 先 launchQueued 再通知队列变化——通知若未被隔离也会先保住「条目已启动」这一事实。
 */
function pump(providerId: string, excludeTaskId?: string): void {
  const s = states.get(providerId);
  if (!s || s.queue.length === 0) return;
  const cap = capFor(providerId);
  while (s.queue.length > 0 && (cap === 0 || effectiveRunning(providerId, excludeTaskId) < cap)) {
    const entry = s.queue.shift()!;
    s.running.add(entry.taskId);
    launchQueued(providerId, entry);
    notifyQueueChanged(providerId);
  }
  pruneIfEmpty(providerId);
}

/** 四步准入判定（spec §5.3）。同步；立即准入时闸门不调用 start。 */
function admitOrEnqueue(input: GateAdmitInput): GateAdmitResult {
  // 1. 已在某供应商的在跑集合里（上一轮以 needs_input 挂起、名额一直占着、followup 续轮）→ 不重复计数、不排队
  for (const s of states.values()) {
    if (s.running.has(input.taskId)) {
      return { queued: false, acquired: false };
    }
  }
  // 1b. 已在某供应商的队列里（不变量 I2：一条链要么在跑、要么排队，只居其一）→
  // 返回当前位次，不重复入队
  for (const s of states.values()) {
    const idx = s.queue.findIndex((entry) => entry.taskId === input.taskId);
    if (idx >= 0) {
      return { queued: true, acquired: false, position: idx };
    }
  }
  // 2. 供应商无法解析，或上限为「不限」（0）→ 放行、不计数
  if (input.providerId === null) {
    return { queued: false, acquired: false };
  }
  const cap = capFor(input.providerId);
  if (cap === 0) {
    return { queued: false, acquired: false };
  }
  const s = stateFor(input.providerId);
  const effective = effectiveRunning(input.providerId);
  // 3+4. 队列非空 → 一律入队尾（设计 §5.3：补位是同步的，队列非空时在跑数必等于上限；
  // 数据库口径下降——配额续跑落定——闸门收不到事件，从那一刻到下一次 pumpAll 之间
  // 有效在跑数会小于上限，此处若仍按「< 上限即准入」就会插到更早排队的链前面）；
  // 队列为空且有效在跑数 < 上限 → 记入在跑（闸门不调 start，调用方继续现有启动流程）
  if (s.queue.length > 0 || effective >= cap) {
    s.queue.push({ ...input, enqueuedAt: Date.now() });
    notifyQueueChanged(input.providerId);
    return { queued: true, acquired: false, position: s.queue.length - 1, running: effective, cap };
  }
  s.running.add(input.taskId);
  return { queued: false, acquired: true };
}

/**
 * 归还名额（幂等）：在所有供应商里查找该 taskId——既可能移除在跑的（归还 → 补位 →
 * 仍有空位则通知容量释放监听），也可能移除排队中的（仅出队通知）。
 * 不在闸门里是空操作。
 */
function release(taskId: string): void {
  for (const [providerId, s] of states) {
    if (s.running.delete(taskId)) {
      // 补位与空位判断都把刚归还的链排除在数据库口径之外（链落定时账本行尚未落定，
      // 不排除则有效在跑数永远等于上限——见 countActiveDispatchRounds 注释）
      pump(providerId, taskId);
      if (hasFreeCapacity(providerId, taskId)) notifyCapacityFreed(providerId);
      pruneIfEmpty(providerId);
      return;
    }
    const idx = s.queue.findIndex((entry) => entry.taskId === taskId);
    if (idx >= 0) {
      s.queue.splice(idx, 1);
      notifyQueueChanged(providerId);
      pruneIfEmpty(providerId);
      return;
    }
  }
}

/**
 * 供应商上限变更（updateProvider 末尾通知）：只补位，不抢占。上限调小后在跑的
 * 继续跑完，队列等在跑数降到新上限以下；调大立即生效。
 */
function providerCapChanged(providerId: string): void {
  pump(providerId);
  if (hasFreeCapacity(providerId)) notifyCapacityFreed(providerId);
}

/** 对每个有排队条目的供应商重新评估一次容量（executor admitOnce 循环末尾调用） */
function pumpAll(): void {
  for (const [providerId, s] of [...states]) {
    if (s.queue.length === 0) continue;
    pump(providerId);
    if (hasFreeCapacity(providerId)) notifyCapacityFreed(providerId);
  }
}

/**
 * 排队中的 taskId 的位次（0 = 下一个开始）；不在任何队列里返回 undefined。
 */
function queuePositionOf(taskId: string): number | undefined {
  for (const s of states.values()) {
    const idx = s.queue.findIndex((entry) => entry.taskId === taskId);
    if (idx >= 0) return idx;
  }
  return undefined;
}

/**
 * 配额续跑的让位判定（spec §5.12）：供应商无法解析或上限 0 → 不让位；
 * 否则有效在跑数达上限 → 让位（行保持 assigned，等容量释放监听 / 30 秒兜底扫描重试）。
 * 供应商解析走叶子模块，查询异常 fail-safe 按不让位（warn 不抛——让位判定不值得炸续跑路径）。
 */
function isBlockedForResume(assigneeInstanceId: string): boolean {
  let providerId: string | null;
  try {
    providerId = resolveAgentModelRef(assigneeInstanceId)?.providerId ?? null;
  } catch (err) {
    logger.warn('配额续跑供应商解析失败，按不让位处理', {
      assigneeInstanceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  if (providerId === null) return false;
  const cap = capFor(providerId);
  if (cap === 0) return false;
  return effectiveRunning(providerId) >= cap;
}

/**
 * 自愈（spec §5.3 防 A4；RouterService.sweepOnce 每 60 秒调用）：闸门里每个在跑的
 * taskId，若链表里该链已不是 in_flight（出口漏了归还）→ 归还并 warn；队列里链已
 * 不在 in_flight 的条目直接丢弃。漏归还的最长存活时间因此是 60 秒。
 * 先丢弃在途已断的排队条目、再归还在跑条目——防止中间态 pump 把注定丢弃的条目拉起。
 */
function reconcile(registry: Pick<DispatchRegistry, 'get'>): void {
  for (const [providerId, s] of [...states]) {
    for (const entry of [...s.queue]) {
      if (registry.get(entry.taskId)?.status !== 'in_flight') {
        logger.warn('闸门自愈：排队条目的链已不在途，丢弃', {
          providerId,
          taskId: entry.taskId,
          status: registry.get(entry.taskId)?.status ?? null,
        });
        release(entry.taskId);
      }
    }
    for (const taskId of [...s.running]) {
      if (registry.get(taskId)?.status !== 'in_flight') {
        logger.warn('闸门自愈：在跑条目的链已不在途，归还名额', {
          providerId,
          taskId,
          status: registry.get(taskId)?.status ?? null,
        });
        release(taskId);
      }
    }
  }
}

/** 该链此刻是否在本闸门的「在跑」集合里（任意供应商） */
function isRunning(taskId: string): boolean {
  for (const s of states.values()) {
    if (s.running.has(taskId)) return true;
  }
  return false;
}

/** 某供应商的队列，按先进先出顺序 */
function queuedTaskIds(providerId: string): string[] {
  return (states.get(providerId)?.queue ?? []).map((entry) => entry.taskId);
}

/**
 * 容量释放监听（spec §5.12）：归还名额并补位之后该供应商若仍有空位，或上限被调大时
 * 调用（无参数）。装配点在 task/runtime-init.ts，传 notifyExecutor。传 null 注销。
 */
function setCapacityFreedListener(fn: (() => void) | null): void {
  capacityFreedListener = fn;
}

/**
 * 队列变化监听：某供应商的队列入队、出队、被移除之后调用，参数是该 providerId
 * （位次推送用，裁定 C10 不受节流窗约束——装配在后续接入任务）。传 null 注销。
 */
function setQueueChangedListener(fn: ((providerId: string) => void) | null): void {
  queueChangedListener = fn;
}

/** 测试专用：清空全部供应商状态与监听器，防用例之间串状态 */
export function __resetDispatchGateForTest(): void {
  states.clear();
  capacityFreedListener = null;
  queueChangedListener = null;
}

/**
 * 闸门唯一出口（控制方裁定）：全部方法挂一个对象导出，不另导出同名顶层函数——
 * release 这类泛名会污染调用方命名空间。
 */
export const dispatchGate = {
  capFor,
  countActiveDispatchRounds,
  effectiveRunning,
  admitOrEnqueue,
  release,
  providerCapChanged,
  pumpAll,
  queuePositionOf,
  isBlockedForResume,
  reconcile,
  setCapacityFreedListener,
  isRunning,
  queuedTaskIds,
  setQueueChangedListener,
};
