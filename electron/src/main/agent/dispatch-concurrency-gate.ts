// electron/src/main/agent/dispatch-concurrency-gate.ts
//
// 派发并发闸门（并发上限 spec 2026-11-28 §5.3/§5.12）：按模型供应商限制同时在跑的
// 派发轮数量，超出上限的派发排队，名额归还后按先进先出同步补位。纯内存，无定时器。
//
// 依赖方向（防环）：本模块只 import storage/db、logger 与叶子模块 agent-model-ref；
// **不 import provider-crud**——provider-crud 要在 updateProvider 末尾通知本模块
// （providerCapChanged），反向再 import 即成环，故 capFor 直接查库。
// **也不 import 解析链 member-model**——本模块在它的静态 import 闭包里（member-model →
// provider-crud → 本模块），反向引用即成环。所以：
//   - 准入（admitOrEnqueue）的供应商由调用方解析好传进来（routeDispatch 经解析链
//     resolveTurnModel 认「会话临时 ?? 成员配置 ?? 定义」，spec 2026-12-15 §6.4）；
//   - 让位判定（isBlockedForResume）与在跑数 SQL 只认到「成员配置 ?? 定义」——与
//     agent-model-ref 的同一份判据（调用方 executor 在解析链的闭包里，没有会话上下文
//     可传，见该函数注释）。
//
// 术语（spec §5.1）：在跑 = 已通过闸门并启动、持有一个名额；排队 = 已注册、未启动、
// 不占名额。有效在跑数 = 并集口径（2026-11-28 控制方裁定，修订设计附录 C12 原「取最大值」）：
// |闸门在跑集合| + 库口径里 taskId 不在闸门在跑集合中的轮数——闸门放行且库行也在跑的链
// 只数一次（记在闸门这边）；闸门里等裁决的链记在闸门这边；配额续跑这类仅库口径的轮次
// 记在库这边。取最大值两个方向都失真：库口径偏大时补位循环看不到拉起增量（超发，
// 真实在跑超过上限），闸门在跑偏大时（等裁决的链）少数实际负载。
//
// 「记在闸门这边」记的是**准入时传入的实际供应商**（2026-12-15 §6.4）：链的供应商可能是
// 成员配置或会话临时模型的，与库里按「成员配置 ?? 定义」归账的那一列不一定相同。所以库
// 口径的排除集合是**全部供应商**的闸门在跑集合——一条已按 prov-b 登记在跑的链，它的库行
// 即便归在 prov-a，也不能在 prov-a 的库口径里再数一次（否则 prov-a 虚高一格，在 prov-a 上
// 排队的链要等一条根本不用 prov-a 的链落定）。

import { getDb } from '../storage/db';
import { logger } from '../logger';
import { MEMBER_OR_DEFINITION_PROVIDER_SQL, resolveAgentModelRef } from './agent-model-ref';
import type { DispatchRegistry } from './dispatch-registry';

/** 上限缺省值：列 NULL（未设置）或供应商行不存在时按 3（与任务看板默认一致，保守值） */
export const DEFAULT_PROVIDER_MAX_CONCURRENCY = 3;

export interface GateAdmitInput {
  taskId: string;
  /**
   * 该链本轮实际使用的供应商（调用方解析：会话临时 ?? 成员配置 ?? 定义，spec 2026-12-15 §6.4）。
   * null = 供应商无法解析 → 不限、不计数。放行时记进该供应商的在跑集合（= 该链的在跑
   * 登记），在跑数按登记值计。
   */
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
 *
 * 降级方向（整分支评审 FR-4 定案，不改行为）：按**默认 3**，不是 0（不限）也不是 1。
 * 查询失败多半是瞬时的环境性问题，默认值就是「没设置时的正常上限」——与绝大多数
 * 供应商的实际配置一致：既不像按 0 那样在故障期间放开全部并发，也不像按 1 那样把
 * 正常的 2–3 路并发误判成超限而排队。方向锁在
 * tests/agent/dispatch-concurrency-gate.test.ts「dispatchGate 降级分支」。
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
 * 当前 run running 的行，按目标 agent 的**成员配置 ?? 定义**的供应商归账（2026-12-15
 * §5.3 #6 / §6.4：成员配置换过供应商的链计入它实际使用的那个供应商；判据与解析链同一份，
 * 半截行跟随定义）。被中断的链不计入（run 已 failed、任务行停在 in_progress 等续派）；
 * 等待裁决/答复的链不计入（任务行 waiting_human / submitted）。
 *
 * 这一列只认得到「成员配置 ?? 定义」：会话临时模型换的供应商库里没有列——经闸门准入的
 * 链由闸门按传入的实际供应商登记（排除集合把它们从库口径里摘出去，见 effectiveRunning）；
 * 不经闸门的轮次（断点续跑 / 存量配额续跑）在这一列上按成员配置 ?? 定义归账。
 *
 * excludeTaskIds（模块内部参数，不进公开契约）：并集口径（修订 C12）下库这边只数
 * 「闸门在跑集合之外」的轮次——调用方传入**全部供应商**的闸门在跑集合（allRunningTaskIds），
 * 闸门放行的链只由闸门这边数一次（记在它准入时传入的实际供应商上，不管它的库行按哪一列
 * 归账）。另加「刚归还、账本行尚未落定」的一条（仅 release 传）：
 * 链落定时 registry.settle（归还名额）先于 ledgerSettleDispatch（账本落定），归还那一刻
 * 该链的库行仍是 in_progress + run running，不排除则补位判定永远等于上限，
 * 「一个子任务做完、下一个开始」要等下一次 pumpAll（最长 30 秒）。
 * NOT IN 的占位符按集合大小动态拼接，值全部走参数绑定；集合为空不拼这一句。
 *
 * 查询失败降级方向（整分支评审 FR-4 定案，不改行为）：按 **0**——fail-open，查询失败
 * 不妨碍派发。闸门在跑集合仍是准确的下界（放行的链只数一次），按 0 只会让仅库口径的
 * 轮次（配额续跑）在失败的那一次判定里被漏数；反过来若按「满」处理，一次查询故障就会
 * 把该供应商的派发全部排队。方向锁在 tests/agent/dispatch-concurrency-gate.test.ts
 * 「dispatchGate 降级分支」。
 */
function countActiveDispatchRounds(providerId: string, excludeTaskIds?: ReadonlySet<string>): number {
  try {
    const exclusions = excludeTaskIds ? [...excludeTaskIds] : [];
    const excludeClause =
      exclusions.length > 0 ? `AND t.id NOT IN (${exclusions.map(() => '?').join(', ')})` : '';
    const row = getDb()
      .prepare(
        `SELECT COUNT(*) AS n
         FROM tasks t
         JOIN task_runs r ON r.id = t.current_run_id
         JOIN workspace_agent_members m ON m.instance_id = t.assignee_agent_id
         JOIN agent_definitions d ON d.id = m.agent_definition_id
         WHERE t.origin = 'dispatch' AND t.status = 'in_progress' AND r.status = 'running'
           AND ${MEMBER_OR_DEFINITION_PROVIDER_SQL} = ? ${excludeClause}`,
      )
      .get(providerId, ...exclusions) as { n: number };
    return row.n;
  } catch (err) {
    logger.warn('在跑派发轮计数查询失败，按 0 处理', {
      providerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}

/**
 * 全部供应商的闸门在跑集合之并（taskId 集合）。库口径的排除集合用它：一条链在哪个
 * 供应商的在跑集合里，就已经记在那个（准入时传入的实际）供应商名下，库行按
 * 「成员配置 ?? 定义」归在哪一列都不该再数。
 */
function allRunningTaskIds(): Set<string> {
  const all = new Set<string>();
  for (const s of states.values()) {
    for (const taskId of s.running) all.add(taskId);
  }
  return all;
}

/**
 * 有效在跑数 = 并集口径（2026-11-28 控制方裁定，修订 C12 原「取最大值」）：
 * |闸门在跑集合| + 库口径里 taskId 不在闸门在跑集合（全部供应商）中的轮数。
 * justReleasedTaskId（模块内部参数）：刚归还、账本行尚未落定的那条链——它刚离开
 * 闸门在跑集合、库行还满口径，两边都不能数（仅 release 传）。
 */
function effectiveRunning(providerId: string, justReleasedTaskId?: string): number {
  const running = states.get(providerId)?.running;
  const exclude = allRunningTaskIds();
  if (justReleasedTaskId !== undefined) exclude.add(justReleasedTaskId);
  return (running?.size ?? 0) + countActiveDispatchRounds(providerId, exclude);
}

/** 该供应商此刻是否有空位（0 = 不限制视为永远有空位）；justReleasedTaskId 语义同 effectiveRunning */
function hasFreeCapacity(providerId: string, justReleasedTaskId?: string): boolean {
  const cap = capFor(providerId);
  if (cap === 0) return true;
  return effectiveRunning(providerId, justReleasedTaskId) < cap;
}

function notifyQueueChanged(providerId: string): void {
  try {
    queueChangedListener?.(providerId);
  } catch (err) {
    // 监听器异常隔离：绝不顺着归还栈向外抛（pump 在条目已出队后通知，此刻抛出不会让
    // 该条目丢启动——launchQueued 已把它排进微任务、终会执行；真正丢的是本轮剩余队列
    // 的补位。判定④先入队再通知，抛出会把异常甩给派发调用方）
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
 * 循环条件对重入稳健（2026-11-28 第三轮裁定）：循环前只查一次库——dbOnly = 库口径里
 * 不在闸门在跑集合中的轮数，排除集合沿用现有逻辑 = 全部供应商的闸门在跑集合 + release
 * 传进来的刚归还那条（与 effectiveRunning 同口径；cap 为 0 不限时条件恒真，不查库）；
 * 循环内不再重查库，每轮对 s.running.size 实时求值，判 dbOnly + s.running.size < cap。
 * 语义与并集口径一致：新启动的条目此刻已在在跑集合里（配额记在闸门这边），自然被计入；
 * notifyQueueChanged 是扩展点，监听器若同步重入 release 把在跑数拉小、或重入准入把它
 * 拉大，条件都跟着实时变化——不再依赖「循环内没有别的代码改在跑集合」的假设（修前
 * 「起点快照 base + 已启动计数 launched」在该假设被监听器打破时会超发：复审探针上限 4、
 * 队列 8 条、监听器每轮归还一条 → 在跑数被拉到 6，超上限 2）。
 * 先 launchQueued 再通知队列变化：launchQueued 只是把启动排进微任务，通知那一刻
 * 条目还没有真正启动——这里的先后保证的是「条目已出队、名额已记账」先于监听器
 * 执行（监听器另有异常隔离，顺序不再是异常安全性的依赖）。
 */
function pump(providerId: string, justReleasedTaskId?: string): void {
  const s = states.get(providerId);
  if (!s || s.queue.length === 0) return;
  const cap = capFor(providerId);
  const exclude = allRunningTaskIds();
  if (justReleasedTaskId !== undefined) exclude.add(justReleasedTaskId);
  const dbOnly = cap === 0 ? 0 : countActiveDispatchRounds(providerId, exclude);
  while (s.queue.length > 0 && (cap === 0 || dbOnly + s.running.size < cap)) {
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
  // 记进该链的在跑登记：落在调用方传入的实际供应商名下（会话临时 / 成员配置换过供应商的
  // 链与定义模型的链在同一个供应商上计入同一个上限），归还与补位按 taskId 跨供应商查找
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
 *
 * 供应商只认到「成员配置 ?? 定义」（2026-12-15 §5.3 #7 的会话一层不在这里）：调用方是
 * executor——它在解析链的 import 闭包里，拿不到 resolveTurnModel，也没有会话上下文可传；
 * 本判定只服务升级前排下的配额续跑标记行（调度入口 2026-11-30 已退役），与在跑数的库口径
 * 同一层，两者自洽。
 *
 * 降级方向（整分支评审 FR-4 定案，不改行为）：按**不让位**（false）——fail-open，与
 * routeDispatch 的供应商解析失败同向（按无法解析 → 不限）。让位是公平性优化而不是保护
 * （上限只约束派发，续跑行到点后照常走 startTask）；解析失败时若按让位，一条坏成员行
 * 会让续跑每一轮评估都失败、永远停在 assigned。方向锁在
 * tests/agent/dispatch-concurrency-gate.test.ts「dispatchGate 降级分支」。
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

/** 该 taskId 是否在某个供应商的排队队列里（不含在跑的；sweepOnce 反向核对消费） */
function isQueued(taskId: string): boolean {
  for (const s of states.values()) {
    if (s.queue.some((entry) => entry.taskId === taskId)) return true;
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
  // 公开契约（任务书 Interfaces）只收 providerId：排除集合（闸门在跑集合 + 刚归还链）
  // 是模块内部补位用的修正量，不进公开签名——委托内部函数时不传
  countActiveDispatchRounds: (providerId: string): number => countActiveDispatchRounds(providerId),
  effectiveRunning: (providerId: string): number => effectiveRunning(providerId),
  admitOrEnqueue,
  release,
  providerCapChanged,
  pumpAll,
  queuePositionOf,
  isBlockedForResume,
  reconcile,
  setCapacityFreedListener,
  isRunning,
  isQueued,
  queuedTaskIds,
  setQueueChangedListener,
};
