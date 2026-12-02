// electron/src/main/agent/runtime-registry.ts
//
// task-driven runtime 全局注册中心——持有 agentRunners / agentWarmPools / providerBuckets
// 三个全局 Map，供 main/index.ts、IPC handlers、RouterService 共享访问。
//
// 从 main/index.ts 提取到独立模块的原因：
//   - IPC handler（agent:addMember / agent:start 等）需要读写 agentRunners/agentWarmPools
//   - RouterService 需要只读访问 runners Map（构造时传入引用，后续动态添加可见）
//   - 避免循环依赖（main/index.ts ↔ ipc.handlers.ts）
//
// 关键函数：
//   - startAgentRuntime(opts)：IPC handler 调用入口——确保 WarmPool + AgentRunner 存在并预热
//     （Task 13 起 v1 spawnAgent 双轨已删除，本模块是唯一的 runtime 执行入口）
//   - createTaskDrivenRuntime(opts)：为单个 assignment 创建 WarmPool + AgentRunner + 注册
//     （与 ensureTaskDrivenRuntime 共享内层 registerTaskDrivenRuntime——minor-13 收敛）
//   - stopAgentRuntime(target, trigger)：统一停止入口（target = {kind:'member'} 成员全停 / {kind:'scope'} 单作用域；
//     销毁 runner/pool，成员级另写 DB last_running=0；trigger 透传触发源——AL-R21）
//   - destroyAllTaskDrivenRuntimes()：进程退出时清理（before-quit 调用）
//
// v2（Task 10）：dispatch_to/reply_to 值已是 assignmentId，RouterService 直接以 runners
// key 定位——findAssignmentByAgentUserId 反查已删除。
//
// C2 清理链：spawn 闭包的 onExit 不再只打日志——子进程退出时剔除池内僵尸条目
// （WarmPool.evict）+ 收尾 runner 活跃表上挂在该子进程的 task（streaming 消息
// 置 failed、in_progress 任务转 failed）。清理目标经全局 Map 实时查询：
// stop/重建循环后旧 pool/runner 已不在 Map，查不到即 no-op，天然幂等。

import { logger } from '../logger';
import { getDb } from '../storage/db';
import { pauseForTask } from '../task/lifecycle-runs';
import { notifyExecutor } from '../task/executor';
import type { AgentRuntimeOpts } from './runtime-config';
// 运行时作用域（2026-12-01 团队作用域设计 §4.1）：注册表键 = runtimeKey(scope)，
// 基础作用域键 = instanceId 本身——无团队会话下既有查找点零改动即正确
import { baseScope, parseRuntimeKey, runtimeKey, type RuntimeScope } from './runtime-scope';
// Task 6：chunk 中继（handleStreamChunk）由 stream-relay 承载
import { handleStreamChunk, setAbortResolver } from './stream-relay';
import { WarmPool } from './warm-pool';
import { AgentRunner, markShuttingDown, __resetShuttingDownForTest } from './agent-runner';
import { notifyRunnerIdle, notifyAgentStopped } from './router-service';
import { dispatchRegistry } from './dispatch-registry';
import { spawnForAgent, type SpawnedRuntime } from './runtime-spawner';
import { childKeyFor } from './resource-ops-bridge';
import { resolvePendingByChildExit } from './agent-op-confirm';
import { ensureSandboxProbe, sandboxProbeInFlight } from '../sandbox/probe';
import { ProviderTokenBucket } from './llm/token-bucket';

// ─── 全局注册表 ───────────────────────────────────────────────────────────

/** 运行键（runtimeKey）→ AgentRunner */
export const agentRunners = new Map<string, AgentRunner>();

/** 运行键（runtimeKey）→ WarmPool */
export const agentWarmPools = new Map<string, WarmPool>();

/** modelProviderId → ProviderTokenBucket（LLM 限流共享桶） */
export const providerBuckets = new Map<string, ProviderTokenBucket>();

// Task 6：注册按 streamSessionId 中断的解析器（注册反转，避免 stream-relay ↔ 本模块循环依赖）。
// 广播语义：遍历全部 runner 逐个调 abortStream，各 runner 内部按自身活跃表自然过滤——
// 只有持有该 streamSessionId 的 runner 会真正下发 abort IPC。
setAbortResolver((streamSessionId) => {
  for (const runner of agentRunners.values()) {
    runner.abortStream(streamSessionId);
  }
  return agentRunners.size > 0;
});

// ─── 核心函数 ─────────────────────────────────────────────────────────────

/**
 * IPC handler 调用入口——确保指定 assignment 的 task-driven runtime 就绪
 * （WarmPool + AgentRunner 不存在则创建），然后预热。
 *
 * 替代 IPC handler 中的直接 spawn 调用。
 * opts 已由调用方通过 buildSpawnOpts 构造完毕。
 *
 * @param opts 已构建的 AgentRuntimeOpts（含 instanceId / agentUserId / workspaceId 等）
 * @param scope 运行时作用域（缺省 = 基础作用域；团队作用域键 = `${instanceId}@${teamId}`，
 *   子进程身份不变——agentAssignmentId 仍是 instanceId）
 */
export async function startAgentRuntime(
  opts: AgentRuntimeOpts,
  scope: RuntimeScope = baseScope(opts.instanceId),
): Promise<void> {
  await ensureTaskDrivenRuntime(opts, scope);
}

/**
 * 确保指定 assignment 的 task-driven runtime 已就绪：
 *   1. WarmPool 不存在 → 创建（spawn 回调闭包捕获 opts）+ 注册
 *   2. AgentRunner 不存在 → 创建 + 注册
 *   3. 预热池（补到 poolSize）
 *
 * 幂等：已存在的 pool/runner 不会重建，仅触发 warm 补充。
 */
async function ensureTaskDrivenRuntime(opts: AgentRuntimeOpts, scope: RuntimeScope): Promise<void> {
  const instanceId = scope.instanceId;
  const key = runtimeKey(scope);

  if (!agentWarmPools.has(key)) {
    registerTaskDrivenRuntime(opts, scope);
    logger.info('task-driven runtime 已创建', { instanceId, agentUserId: opts.agentUserId });

    // v2 修复：第一次 runner 注册时 lazy 启动 RouterService
    // （ensureRouterService 内部已 null 检查，幂等安全）。动态 import 避免顶层循环依赖
    // （router-bootstrap → sync-manager → 间接触达 runtime-registry）。
    try {
      const { ensureRouterService } = await import('./router-bootstrap');
      await ensureRouterService(agentRunners);
    } catch (err) {
      logger.warn('ensureRouterService 失败（runner 已注册但 router 未启动）', {
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    // 幂等命中已有池（评审 I-2）：清掉该作用域的待触发空闲回收计时器——新的
    // 拉起意图到达，旧计时器作废；随后按当前忙闲重新武装，保证「ensure 只是
    // 预热、没有新回合」的空闲团队作用域不从此失去回收计时器
    clearTeamScopeIdleTimer(key);
    const existingRunner = agentRunners.get(key);
    if (existingRunner && !existingRunner.busy) armTeamScopeIdleTimer(scope);
  }

  const pool = agentWarmPools.get(key)!;
  // Windows（2026-11-09）：boot 探测仍在途时先等它——一次性 ~5-10s，换来每个
  // runtime 子进程免于自行 spawn pwsh（单个 ~11s）。不在途/无缓存则不等（宁可
  // 子进程自探，也不让启动路径被 PowerShell 卡住）。
  if (process.platform === 'win32' && sandboxProbeInFlight()) {
    await ensureSandboxProbe().catch(() => undefined);
  }
  await pool.warm(instanceId).catch((err) => {
    logger.warn('WarmPool 预热失败', { instanceId, error: String(err) });
  });
  // 建新分支同样武装空闲回收（评审残留 ③）：首建路径此前只在归零边沿 / 幂等
  // 命中 / 换芯重建三处武装——拉起后在 activeTasks.set 之前 return 的路径
  //（routeDispatch 拉起后 B2/B3 校验拒绝、wakeLeader 拉起后 stoppedSessions 命中、
  // routeUserChat 拉起后 expandMessageContext 抛错）会留下「有预热 child、无计时器」
  // 的团队作用域。幂等：与幂等命中处同一函数，重复武装覆盖旧计时器；busy 的
  // 误武装到点复核自然失效；基础作用域 armTeamScopeIdleTimer 直接返回，行为不变。
  // 修复轮小项：has(key) 守卫——warm 期间键被并发停止销毁（同键换芯重叠）时不给
  // 已销毁的键挂计时器（原来到点守卫 + unref 兜底，纯收紧）。
  if (agentRunners.has(key) && !agentRunners.get(key)?.busy) armTeamScopeIdleTimer(scope);
}

/**
 * 非幂等内层（minor-13 收敛）：创建 pool + runner 并注册到全局 Map。
 * ensureTaskDrivenRuntime（幂等入口 + RouterService 启动）与
 * createTaskDrivenRuntime（同步幂等入口，init-runtime 启动遍历用）共用本路径，
 * 消除两份近乎重复的构造代码各自漂移的风险。
 */
function registerTaskDrivenRuntime(opts: AgentRuntimeOpts, scope: RuntimeScope): WarmPool {
  // T5 minor 守卫：作用域与 runtime 配置必须是同一成员——buildSpawnOpts 按
  // opts.instanceId 装配子进程身份，作用域漂移会造出「键挂着 inst@team、子进程
  // 却是别人」的错位运行时，这里在注册入口直接拒绝
  if (scope.instanceId !== opts.instanceId) {
    throw new Error('作用域与 runtime 配置的成员不一致');
  }
  // 子进程身份不变：spawn / runner / DB 全部仍用 instanceId；变的只有主进程
  // 内存注册表的键（runtimeKey(scope)，基础作用域键 = instanceId）
  const instanceId = scope.instanceId;
  const { agentUserId, workspaceId } = opts;
  const key = runtimeKey(scope);
  // 停止记录作废（评审残留 ①）：同成员的新登记 = 用户重新启动，早前的成员级
  // 停止记录就此作废。换芯窗口（respawnWindows，引用计数）内的登记是换芯自己的
  // 幽灵登记，不算重启——不作废，否则幽灵销毁分支失去 last_running 回写依据。
  if (lastMemberStops.has(instanceId) && !respawnWindows.has(key)) {
    lastMemberStops.delete(instanceId);
  }

  const pool = new WarmPool({
    spawn: async (agentId) => {
      // P0 boot 握手：spawnForAgent 现在等 runtime-ready 才 resolve——握手期间
      // 子进程可能退出（exit handler 触发 spawn reject）。onExit 闭包不得解引用
      // 尚未赋值的 runtime（const + await 的 TDZ 会抛 ReferenceError 变 uncaught），
      // 用 holder 空值防御：握手期退出时尚未入池/入活跃表，无物可清。
      let spawned: SpawnedRuntime | null = null;
      const runtime = await spawnForAgent({
        assignmentId: agentId,
        runtimeConfig: opts,
        onChunk: (chunk) => handleStreamChunk(chunk),
        onExit: (code) => {
          logger.info('task-driven runtime 退出', { agentId, code });
          // C2 清理链：池剔除 + runner 活跃收尾。经全局 Map 实时查询保证幂等
          // （此闭包可能比 pool/runner 自身存活更久）。
          if (!spawned) return;
          // 确认通道 child 退出出口（spec §7.2）：该 child 在途确认按拒绝收敛。
          // 键与 runtime-spawner 请求侧同源（childKeyFor 单点派生）
          resolvePendingByChildExit(childKeyFor(agentId, spawned.child));
          const poolNow = agentWarmPools.get(key);
          if (poolNow) poolNow.evict(agentId, spawned.child);
          const runnerNow = agentRunners.get(key);
          if (runnerNow) runnerNow.handleChildExit(spawned.child, code);
        },
      });
      spawned = runtime;
      return runtime.child;
    },
  });
  agentWarmPools.set(key, pool);

  const runner = new AgentRunner({
    agentAssignmentId: instanceId,
    agentUserId,
    workspaceId,
    // 回合收尾逃逸清扫的扫描根（2026-09-25 生命周期立项）——与 spawn 用的
    // workspaceDir 同值单源
    workspaceDir: opts.workspaceDir,
    warmPool: pool,
    // v2.9 事件驱动 dispatch：回合归零边沿 → RouterService PM 空闲快照 +
    // 未消费回执落行（模块级 handler 注入，避免构造期循环依赖）
    onIdle: (assignmentId, forcedExit, roundStartedAt, executionSessionId, finishReason) => {
      notifyRunnerIdle(assignmentId, forcedExit, roundStartedAt, executionSessionId, finishReason);
      // respawn-on-idle：先走既有空闲通知，再驱动待定的 stop+拉起（fire-and-forget，
      // 失败只记日志——不拖垮 idle 收尾链路）。第二参把本 runner 的作用域传下
      //（T7 评审 Important 1）：作用域级换芯只挂在「正在归零的作用域」自己的边沿，
      // 防成员其他作用域的归零把回合在跑的本作用域 mid-turn 杀掉
      void drainRespawnQueue(assignmentId, parseRuntimeKey(key) ?? baseScope(instanceId));
      // 空闲回收（评审 I-2）：归零边沿武装团队作用域的空闲回收计时器（基础作用域
      // 不武装——成员级启停已覆盖）。到点回调对 busy / 换芯待办逐项复核，
      // 「忙」的误武装自然失效
      armTeamScopeIdleTimer(scope);
    },
  });
  agentRunners.set(key, runner);

  // 与 stopAgentRuntime 对称——写 last_running=1。否则 stop（写 0）→ start
  // 循环后 DB 仍为 0，renderer reload 看到 lastRunning=false，UI 显示离线
  // 而 runner 实际在运行。（v25：agent_assignments → workspace_agent_members）
  getDb()
    .prepare('UPDATE workspace_agent_members SET last_running = 1 WHERE instance_id = ?')
    .run(instanceId);

  // v2 修复（final review M1）：补齐 init/lazy 路径不对称——init 路径也要
  // populate buckets，否则 dispatcher 对缺失 bucket 不限流放行（潜伏点）。
  // 幂等：重复调用安全（Map 覆盖写）。
  populateProviderBuckets();

  return pool;
}

/**
 * 为单个 assignment 创建 task-driven runtime——由 initTaskDrivenRuntime 在启动时遍历调用。
 * 幂等入口：已存在时返回已有 pool；不存在则经共享内层 registerTaskDrivenRuntime 创建。
 *
 * @returns 创建的（或已有的）WarmPool
 */
export function createTaskDrivenRuntime(
  opts: AgentRuntimeOpts,
  scope: RuntimeScope = baseScope(opts.instanceId),
): WarmPool {
  const existing = agentWarmPools.get(runtimeKey(scope));
  if (existing) return existing;
  return registerTaskDrivenRuntime(opts, scope);
}

/**
 * 从 model_providers 表填充 providerBuckets（I1 修复）。
 * 只有 max_rpm 或 max_tpm 非空的 provider 才创建桶（NULL = 不限流，无需桶）。
 * 已存在的桶不覆盖（支持运行时动态新增 provider 后幂等调用）。
 */
export function populateProviderBuckets(): void {
  const rows = getDb()
    .prepare('SELECT id, max_rpm, max_tpm FROM model_providers')
    .all() as Array<{ id: string; max_rpm: number | null; max_tpm: number | null }>;

  for (const row of rows) {
    if (row.max_rpm === null && row.max_tpm === null) continue;
    if (providerBuckets.has(row.id)) continue;
    providerBuckets.set(
      row.id,
      new ProviderTokenBucket({
        ...(row.max_rpm !== null ? { maxRpm: row.max_rpm } : {}),
        ...(row.max_tpm !== null ? { maxTpm: row.max_tpm } : {}),
      }),
    );
  }
}

/**
 * 销毁所有 task-driven runtime——进程退出（before-quit）时调用。
 * 反注册全部 runner + 销毁全部 pool + 清空 Map。
 */
export function destroyAllTaskDrivenRuntimes(): void {
  // v2.6.0 关机保态（计划补强裁定 1）：先置关机标志——本轮 destroy 触发的 child
  // exit 收尾链据此跳过 failTaskOnCrash（in_progress 任务保留待启动恢复）；
  // 消息行仍走 finalizeStreamOnCrash 标 failed（UI 诚实呈现中断）。
  markShuttingDown();
  // 空闲回收计时器一并撤干净（评审 I-2）：关机后迟到的到点回调不得触碰任何 Map
  for (const timer of teamScopeIdleTimers.values()) clearTimeout(timer);
  teamScopeIdleTimers.clear();
  for (const runner of agentRunners.values()) runner.destroy();
  for (const pool of agentWarmPools.values()) pool.destroyAll();
  agentRunners.clear();
  agentWarmPools.clear();
}

/**
 * 销毁单个成员的全部 task-driven runtime（runner + WarmPool），从全局 Map 移除。
 * 语义 =「销毁该成员的全部运行时」（2026-12-01 团队作用域设计）：遍历注册表键，
 * 凡 parseRuntimeKey(key)?.instanceId === instanceId 的作用域（基础 + 各团队）都
 * 销毁并删除——基础作用域的键就是 instanceId 本身，所以旧用例行为不变。
 *
 * - runner.destroy() 反注册 handler + release 活跃 runtime
 * - pool.destroyAll() kill 池中所有 warm 子进程
 * - 从 agentRunners + agentWarmPools Map 移除
 *
 * 不存在 instanceId 的任何作用域时 no-op。
 */
export function destroyTaskDrivenRuntime(instanceId: string): void {
  const hitKeys = new Set<string>();
  for (const key of [...agentRunners.keys(), ...agentWarmPools.keys()]) {
    if (parseRuntimeKey(key)?.instanceId === instanceId) hitKeys.add(key);
  }
  for (const key of hitKeys) {
    // 空闲回收计时器随作用域一起撤销（评审 I-2）
    clearTeamScopeIdleTimer(key);
    const runner = agentRunners.get(key);
    if (runner) {
      runner.destroy();
      agentRunners.delete(key);
    }
    const pool = agentWarmPools.get(key);
    if (pool) {
      pool.destroyAll();
      agentWarmPools.delete(key);
    }
  }
}

/**
 * 该成员当前在注册表里的全部活作用域（含基础作用域）。
 * 只认注册表里的活键（设计 D8），不按 team_members 推导。
 */
export function liveScopesOfMember(instanceId: string): RuntimeScope[] {
  const scopes: RuntimeScope[] = [];
  const seen = new Set<string>();
  for (const key of [...agentRunners.keys(), ...agentWarmPools.keys()]) {
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseRuntimeKey(key);
    if (parsed && parsed.instanceId === instanceId) scopes.push(parsed);
  }
  return scopes;
}

/** 该团队当前在注册表里的全部活作用域（设计 D8：只认注册表活键） */
export function liveScopesOfTeam(teamId: string): RuntimeScope[] {
  const scopes: RuntimeScope[] = [];
  const seen = new Set<string>();
  for (const key of [...agentRunners.keys(), ...agentWarmPools.keys()]) {
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseRuntimeKey(key);
    if (parsed && parsed.teamId === teamId) scopes.push(parsed);
  }
  return scopes;
}

// ── respawn-on-idle（spec §8）：自改场景的回合后换芯 ──────────────────────
// 能力管理 op 改动成员定义后登记；该成员回合归零（idle 边沿）时自动 stop+拉起。
// 无超时：长任务合法延迟 respawn，标记不设 TTL。
//
// 两态队列（2026-12-01 团队作用域设计 §4.6）：成员级（自改类 op，OpContext 拿不到
// 会话）与作用域级（团队能力增删，§6.3）各一个集合——前者换芯面是「该成员全部活
// 作用域 + 基础」，任一作用域归零即触发；后者只换芯单个团队作用域，且只挂在该
// 作用域**自己的**归零边沿（空闲作用域在登记时立即换芯，T7 评审裁定 2）。
// 键形状均按运行键 / instanceId 单点产出。

/** 停止代际（评审 I-4 / M-1）：stopAgentRuntime 每次执行自增。respawnScopeNow
 *  在 stop 与重新拉起之间复核代际——期间发生了（并发）停止即放弃拉起，防
 *  「用户刚停、换芯又把作用域拉起来」的幽灵进程。 */
let stopEpoch = 0;

/** 成员 → 最近一次成员级停止的代际（评审残留 ①；修复轮小项：全局单槽会被紧接着
 *  的其他成员停止覆盖——批量系统停止如改定义触发的多成员停止，叠加某成员的团队
 *  能力换芯在途时可达，只漏写不误写，改 Map 按成员隔离）。stopAgentRuntime 的
 *  member 分支在代际自增后留痕（scope 分支不记——作用域级停止不动成员在线态）。
 *  幽灵销毁分支据此判定「换芯窗口内发生过成员级停止」并回写 last_running=0，
 *  回写后即删（记录一次性消费）。作废时机：同成员的新登记（用户重新启动，见
 *  registerTaskDrivenRuntime）。陈旧记录由代际单调性天然失效——回写条件要求
 *  record.epoch 严格大于当前换芯窗口的快照，旧窗口的记录不可能大于新窗口的快照。 */
const lastMemberStops = new Map<string, number>();

/** 换芯窗口在途的运行键 → 重入计数（respawnScopeNow 自停后 → 幽灵复核前，评审
 *  残留 ①；修复轮 Important ① 改引用计数）：同键换芯可重叠——addCapability /
 *  removeCapability 均 fire-and-forget，R1 在 pool.warm 期间 R2 进入同键换芯，
 *  R1 以幽灵路径 return 时 R2 仍在窗口内，布尔窗会被先退出的一方提前关闭，
 *  R2 的幽灵登记看到「无窗口」而误作废停止记录 → 幽灵分支无依据回写，
 *  last_running 停在 1。引用计数：进入 +1，finally -1、归零删键。 */
const respawnWindows = new Map<string, number>();

const pendingRespawn = new Set<string>();
/** 作用域级换芯待办（值 = 运行键；D8：只登记注册表活作用域） */
const pendingScopeRespawn = new Set<string>();

/** 标记成员回合归零后自动 stop+拉起（spec §8 自改场景）。幂等。 */
export function requestRespawnAfterIdle(instanceId: string): void {
  pendingRespawn.add(instanceId);
  logger.info('登记回合后 respawn', { instanceId });
}

/**
 * 团队能力增删后让该团队活作用域换芯（2026-12-01 设计 §4.6 / §6.3；T7 评审裁定 2）：
 * 只认注册表活作用域（D8——不按 team_members 推导）。逐个顺序处理：
 *  - 作用域空闲（无活跃回合）→ **立即换芯**（stop + 按作用域拉起）——否则该作用域
 *    要等下一次回合结束才换芯，「加了能力立刻问」那一回合还跑旧工具面；
 *  - 作用域有活跃回合（runner.busy）→ 登记进 pendingScopeRespawn，等**它自己**的
 *    回合归零边沿换芯（绝不 mid-turn 杀正在跑的回合）。
 * 任一作用域失败只 warn、继续其余（下次派发自然拉起新配置兜底）。
 */
export async function requestRespawnForTeamScopes(teamId: string): Promise<void> {
  for (const scope of liveScopesOfTeam(teamId)) {
    const key = runtimeKey(scope);
    const runner = agentRunners.get(key);
    if (runner?.busy) {
      // 有回合在跑：登记，等该作用域自己的归零边沿（评审 Important 2）
      pendingScopeRespawn.add(key);
      logger.info('团队作用域回合在跑，登记归零后换芯', { teamId, key });
      continue;
    }
    // 并发停止窗口复核（评审 I-4 / M-1）：快照可能在处理前半程失效——该作用域
    // 已被别的路径停掉（不在册）时跳过，不凭空拉起
    if (!agentRunners.has(key) && !agentWarmPools.has(key)) continue;
    try {
      await respawnScopeNow(scope);
      logger.info('团队作用域空闲，已立即换芯', { teamId, key });
    } catch (err) {
      logger.warn('团队作用域立即换芯失败（其余作用域继续）', {
        teamId,
        key,
        error: String(err),
      });
    }
  }
}

/** 清掉 pendingScopeRespawn 里属于该成员的全部条目（成员级停止 / 成员级换芯已覆盖作用域） */
function dropPendingScopeRespawnOfMember(instanceId: string): void {
  for (const key of [...pendingScopeRespawn]) {
    if (parseRuntimeKey(key)?.instanceId === instanceId) pendingScopeRespawn.delete(key);
  }
}

/** 单作用域换芯内核：stop 该作用域 + 按作用域拉起（登记排干与立即换芯共用一条路径；
 *  动态 import 打破 start-chain ↔ runtime-registry 回环，resource-ops-bridge 同款纪律） */
async function respawnScopeNow(scope: RuntimeScope): Promise<void> {
  // 系统动作：团队能力变更（AL-R21 触发源；作用域级停止不动成员在线态）
  await stopAgentRuntime({ kind: 'scope', scope }, { by: 'system', cause: '团队能力变更' });
  // 并发停止窗口（评审 I-4 / M-1）：代际快照取在**自家 stop 之后**——自家 stop
  // 的自增不构成「期间停止」；此后任何新增量都是别的 stopAgentRuntime 落了进来。
  // 两道复核：拉起前（动态 import 的 await 点）放弃拉起；拉起期间落进来的
  //（ensure 的 await 点）销毁刚建出的「幽灵」作用域。
  const epoch = stopEpoch;
  const key = runtimeKey(scope);
  // 换芯窗口标记（评审残留 ①；修复轮 Important ① 改引用计数）：窗口内的登记是
  // 换芯自己的幽灵登记而非用户重启——registerTaskDrivenRuntime 据此跳过
  // lastMemberStops 作废。同键换芯可重叠（R1 幽灵路径 return 时 R2 仍在窗口内），
  // 先退出的一方只减计数、归零才摘键。finally 保证放弃拉起 / 幽灵销毁 / 正常
  // 完成三条出口都出窗。
  respawnWindows.set(key, (respawnWindows.get(key) ?? 0) + 1);
  try {
    const { ensureMemberRuntime } = await import('./start-chain');
    if (stopEpoch !== epoch) {
      logger.warn('换芯期间发生停止，放弃重新拉起', {
        instanceId: scope.instanceId,
        teamId: scope.teamId,
      });
      return;
    }
    await ensureMemberRuntime(scope.instanceId, scope);
    if (stopEpoch !== epoch) {
      logger.warn('换芯重新拉起期间发生停止，销毁刚拉起的作用域', {
        instanceId: scope.instanceId,
        teamId: scope.teamId,
      });
      destroyScopeRuntime(scope);
      // 幽灵回写（评审残留 ①）：换芯重新拉起期间发生过成员级停止时，幽灵登记
      // 已把 last_running 写回 1（成员级停止写的 0 在它之前落库）。该成员已无
      // 任何活作用域（防「停止后用户又点了启动」被误写 0）时回写 0——否则
      // init-runtime 按 lastRunning 开机恢复会把刚停掉的成员拉回在线。
      const memberStopEpoch = lastMemberStops.get(scope.instanceId);
      if (
        memberStopEpoch !== undefined &&
        memberStopEpoch > epoch &&
        liveScopesOfMember(scope.instanceId).length === 0
      ) {
        getDb()
          .prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?')
          .run(scope.instanceId);
        // 回写后清记录（修复轮小项：一次性消费，不留陈旧条目）
        lastMemberStops.delete(scope.instanceId);
        logger.info('换芯期间成员已被停止：幽灵作用域已销毁，last_running 回写 0', {
          instanceId: scope.instanceId,
          teamId: scope.teamId,
        });
      }
      return;
    }
    // 空闲回收（评审 I-2）：换芯重建完成即按当前空闲态武装回收计时器——重建的
    // 作用域同样要被回收面覆盖（ensure 失败抛错时不武装，走调用方的 warn 留痕）
    armTeamScopeIdleTimer(scope);
  } finally {
    // 出窗只减计数，归零才摘键（修复轮 Important ①）——先退出的一方不得关闭
    // 仍在窗口内的重叠换芯
    const remaining = (respawnWindows.get(key) ?? 1) - 1;
    if (remaining <= 0) respawnWindows.delete(key);
    else respawnWindows.set(key, remaining);
  }
}

/** idle 边沿处理（runner onIdle 末尾调用；测试后门 __drainRespawnQueueForTest 同体）。
 *  两态次序（设计 §4.6）：先看成员级条目（命中即成员级换芯——自改类 op 的既有语义
 *  就是「该成员任一作用域归零」触发全量换芯，停的是全部作用域）；否则只排干
 *  **正在归零的这个作用域**（scope 参由 onIdle 闭包按本 runner 的运行键反解传入，
 *  T7 评审 Important 1：成员其他作用域的待办留给它们自己的归零边沿，防别的边沿
 *  mid-turn 杀掉回合在跑的作用域）。任一失败只 warn、不拖垮 idle 收尾链路。 */
export async function drainRespawnQueue(
  instanceId: string,
  scope: RuntimeScope = baseScope(instanceId),
): Promise<void> {
  // 1. 成员级（自改类 op 的既有语义）：全停 + 按最新配置拉起基础作用域
  if (pendingRespawn.has(instanceId)) {
    pendingRespawn.delete(instanceId);
    dropPendingScopeRespawnOfMember(instanceId);
    try {
      // 系统动作：空闲换芯（回合归零后 stop + 按最新配置拉起，spec §8 自改场景——AL-R21 触发源）
      await stopAgentRuntime({ kind: 'member', instanceId }, { by: 'system', cause: '空闲换芯' });
      // 动态 import 打破 start-chain ↔ runtime-registry 回环（resource-ops-bridge 同款纪律）
      const { ensureMemberRuntime } = await import('./start-chain');
      await ensureMemberRuntime(instanceId);
      logger.info('respawn 完成（idle 边沿，成员级）', { instanceId });
    } catch (err) {
      logger.warn('respawn 失败（保留停止态，下次派发自然拉起）', { instanceId, error: String(err) });
    }
    return;
  }
  // 2. 作用域级：只处理正在归零的这个作用域的条目
  const key = runtimeKey(scope);
  if (!pendingScopeRespawn.has(key)) return;
  pendingScopeRespawn.delete(key);
  try {
    await respawnScopeNow(scope);
    logger.info('respawn 完成（idle 边沿，团队作用域）', { instanceId, teamId: scope.teamId });
  } catch (err) {
    logger.warn('团队作用域 respawn 失败（留在停止态，下次派发自然拉起）', {
      instanceId,
      key,
      error: String(err),
    });
  }
}

/** 测试后门：不经真实 runner 直接驱动 idle 处理。不传参 = 两个集合全排干（成员级
 *  逐个排干；作用域级条目各按其**自己的作用域**作为归零边沿排干）；传 instanceId =
 *  按「正在归零的作用域」处理，scope 缺省按基础作用域（既有用例都是基础作用域场景） */
export async function __drainRespawnQueueForTest(
  instanceId?: string,
  scope?: RuntimeScope,
): Promise<void> {
  if (instanceId) return drainRespawnQueue(instanceId, scope ?? baseScope(instanceId));
  for (const id of [...pendingRespawn]) await drainRespawnQueue(id);
  for (const key of [...pendingScopeRespawn]) {
    const parsed = parseRuntimeKey(key);
    if (parsed) await drainRespawnQueue(parsed.instanceId, parsed);
  }
}

/** 测试后门：作用域级换芯队列的只读探针（返回运行键快照） */
export function __pendingScopeRespawnForTest(): string[] {
  return [...pendingScopeRespawn];
}

/** 测试后门：直接登记作用域级换芯待办（驱动空闲回收回调的 pending 守卫分支用——
 *  生产里该集合只在 runner.busy 时登记，计时器到点窗口与 busy 窗口互斥，无法经
 *  公开入口构造「计时器已武装 + 待办在场 + 回合已归零」的状态） */
export function __addPendingScopeRespawnForTest(key: string): void {
  pendingScopeRespawn.add(key);
}

// ── 空闲团队作用域回收（评审 I-2；设计 §4.4 用户裁定 U4「无活动的队伍不占进程」）──
// 团队作用域的 runner / pool 在空闲（无活跃回合）满 10 分钟后销毁——下次使用经
// ensureMemberRuntime / pullUpRunner 懒拉起，waiting_human / paused 的任务恢复
// 不需要进程。基础作用域不参与（成员级启停已覆盖，行为不变）。
//
// 武装时机（保持不变式「注册表里的空闲团队作用域恒有计时器」）：
//   - runner 归零边沿（registerTaskDrivenRuntime 的 onIdle 闭包）
//   - 换芯重建完成（respawnScopeNow 的 ensureMemberRuntime 之后——重建的空闲
//     作用域同样要被回收面覆盖）
//   - ensureTaskDrivenRuntime 幂等命中已有池（清旧计时器 + 按当前忙闲重武装）
//   - ensureTaskDrivenRuntime 建新分支（首建 + 预热完成后按忙闲武装——评审残留 ③：
//     拉起后未进回合就 return 的路径不再漏武装）
// 失效时机：destroy 路径（作用域级 / 成员级 / 全量）clearTimeout；到点回调对
// 「回合在跑 / 换芯待办在场 / 键已不在册」逐项复核后放弃。

/** 团队作用域空闲回收阈值：10 分钟（与 WarmPool 常驻空闲回收同量级） */
const TEAM_SCOPE_IDLE_MS = 10 * 60_000;

/** 运行键 → 待触发的空闲回收计时器（destroy / ensure 时 clearTimeout） */
const teamScopeIdleTimers = new Map<string, NodeJS.Timeout>();

/** 计时器缝（测试注入）：缺省 setTimeout + unref（不阻塞进程退出）。传 null 还原缺省。 */
let scheduleTeamScopeIdleTimer: ((cb: () => void, ms: number) => NodeJS.Timeout) | null = null;

/** 测试注入 / 还原空闲回收计时器实现（全部用例不真等 10 分钟） */
export function __setTeamScopeIdleTimerForTest(
  fn: ((cb: () => void, ms: number) => NodeJS.Timeout) | null,
): void {
  scheduleTeamScopeIdleTimer = fn;
}

function clearTeamScopeIdleTimer(key: string): void {
  const timer = teamScopeIdleTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  teamScopeIdleTimers.delete(key);
}

/** 武装（或重置）团队作用域的空闲回收计时器。基础作用域直接返回（行为不变）。 */
function armTeamScopeIdleTimer(scope: RuntimeScope): void {
  if (scope.teamId === null) return;
  const key = runtimeKey(scope);
  clearTeamScopeIdleTimer(key);
  const fire = (): void => {
    teamScopeIdleTimers.delete(key);
    const runnerNow = agentRunners.get(key);
    // 键已不在册（被停止 / 换芯 / 关机清理）→ 无物可回收
    if (!runnerNow) return;
    // 回合在跑 → 什么都不做（下一次归零边沿会重新武装）
    if (runnerNow.busy) return;
    // 换芯待办在场 → 什么都不做（该作用域自己的归零边沿马上换芯，不在这里抢）
    if (pendingScopeRespawn.has(key)) return;
    logger.info('团队作用域空闲回收（无活动回合满 10 分钟，销毁 runtime；下次使用懒拉起）', {
      instanceId: scope.instanceId,
      teamId: scope.teamId,
    });
    destroyScopeRuntime(scope);
  };
  const schedule =
    scheduleTeamScopeIdleTimer ??
    ((cb: () => void, ms: number): NodeJS.Timeout => {
      const timer = setTimeout(cb, ms);
      timer.unref?.();
      return timer;
    });
  teamScopeIdleTimers.set(key, schedule(fire, TEAM_SCOPE_IDLE_MS));
}


/**
 * agent 停止触发源（AL-R21）：stopAgentRuntime 的必填参。
 * 停止 runtime 不只由用户「停止」触发——插件重载 / 成员能力变更 / 空闲换芯 /
 * 配置更新等系统动作同样走这里，而在途链的止损回执必须如实归因（系统触发
 * 写「已被系统重启（原因）」，用户触发沿用「用户已主动停止」W4 正文）。
 */
export interface AgentStopTrigger {
  /** 触发方：user = 用户动作（停止按钮 / 移除成员 / 删除定义）；system = 系统动作 */
  by: 'user' | 'system';
  /** 简短中文原因（系统触发时进止损回执与任务暂停原因，如「插件重载」「配置变更」「空闲换芯」；用户动作的原因不进文案——W4 正文按触发方区分） */
  cause: string;
}

/**
 * 停止目标（2026-12-01 团队作用域设计 §4.5）：成员 = 全部作用域全停；scope = 单个
 * 作用域（团队解散 / 团队能力换芯）。与 AL-R21 的 trigger 必填同款——判别联合
 * 用类型逼出全部调用点逐个声明语义，防「停一个作用域误停全部 / 停成员留半个」。
 */
export type AgentStopTarget =
  | { kind: 'member'; instanceId: string }
  | { kind: 'scope'; scope: RuntimeScope };

/**
 * 统一的 agent 停止入口（目标判别联合）。
 *
 * kind 'member'：销毁该成员**全部** task-driven runtime（基础 + 各团队作用域）+
 * 写 DB last_running=0（成员在线态是成员级启停的结果，设计 §4.3）。
 * kind 'scope'：只销毁该运行键的 runner + pool，不动 last_running、不写 DB——
 * 停一个团队作用域（团队解散 / 团队能力换芯）不波及其他作用域（设计 §4.5）。
 *
 * K7-1：销毁前先把作用域面内 in_progress 的任务转 paused——destroy()
 * 清空活跃表 + runner 出 Map 后，exit 事件的 failTaskOnCrash 双重不可达，
 * 不主动转状态任务将永远卡 in_progress。转 paused（非 failed/cancelled）
 * 保留任务价值，用户可经「恢复」重启执行链。
 *
 * AL-R21：trigger 必填——类型检查逼出全部调用点逐个声明触发源，禁止
 * 「默认当作用户动作」的错误归因回潮。
 *
 * @param target 停止目标（成员 / 单作用域）
 * @param trigger 停止触发源（user / system + 中文原因）
 */
export async function stopAgentRuntime(target: AgentStopTarget, trigger: AgentStopTrigger): Promise<void> {
  // 停止代际前进（评审 I-4 / M-1）：进行中的换芯在「重新拉起」半程复核代际，
  // 期间发生过任何停止即放弃拉起
  stopEpoch += 1;
  if (target.kind === 'scope') {
    const { scope } = target;
    const key = runtimeKey(scope);
    // 作用域级停止撤销该作用域待定的自动换芯（防 stop→idle→重复 respawn）
    pendingScopeRespawn.delete(key);
    // 只暂停本作用域名下在跑的任务（执行会话 team_id 过滤——设计 §4.5 崩溃归因）
    pauseRunningTasksForAgent(scope.instanceId, trigger, scope.teamId);
    destroyScopeRuntime(scope);
    // 停止联动（2026-11-04 事故 A 面）按作用域收口（D9）：只落定该团队会话的在途链；
    // 触发源沿线透传（AL-R21）。不动 last_running——成员在线态是成员级启停的结果
    notifyAgentStopped(scope.instanceId, trigger, scope.teamId);
    logger.info('stopAgentRuntime 完成（作用域级：销毁单作用域 runtime，成员在线态不动）', {
      instanceId: scope.instanceId,
      teamId: scope.teamId,
      by: trigger.by,
      cause: trigger.cause,
    });
    return;
  }
  const { instanceId } = target;
  // 停止记录（评审残留 ①；修复轮小项：Map 按成员隔离，批量多成员停止互不覆盖）：
  // member 分支留痕供幽灵销毁分支回写判定；代际已在本函数首行自增，记录的 epoch
  // 即本次停止的代际。scope 分支不记（上方已 return）——作用域级停止不动成员
  // 在线态，自然也没有回写可言。
  lastMemberStops.set(instanceId, stopEpoch);
  // 首行清 respawn 标记（spec §8）：防 stop→idle→重复 respawn——用户手动停止
  // 即撤销待定的自动换芯，成员保持停止态；成员全停同时覆盖作用域级待办
  pendingRespawn.delete(instanceId);
  dropPendingScopeRespawnOfMember(instanceId);
  pauseRunningTasksForAgent(instanceId, trigger, undefined);
  destroyTaskDrivenRuntime(instanceId);
  getDb()
    .prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?')
    .run(instanceId);
  // 停止联动（2026-11-04 事故 A 面）：该 agent 名下在途 dispatch 链立即落终态并
  // 投递真实产出回执——不留给 sweepDead 误判成心跳超时；成员级不按团队过滤
  //（全部作用域的链一起落定）；触发源沿线透传（AL-R21），系统触发的止损回执如实写明原因
  notifyAgentStopped(instanceId, trigger);
  logger.info('stopAgentRuntime 完成（成员级：销毁全部作用域 runtime + DB 同步）', {
    instanceId,
    by: trigger.by,
    cause: trigger.cause,
  });
}

/**
 * 销毁单个作用域的 task-driven runtime（runner + WarmPool），从全局 Map 移除
 * （2026-12-01 团队作用域设计 §4.5）。不存在该运行键时 no-op。与
 * destroyTaskDrivenRuntime（成员级全作用域）互补——本函数只碰 runtimeKey(scope) 一把键。
 */
export function destroyScopeRuntime(scope: RuntimeScope): void {
  const key = runtimeKey(scope);
  // 空闲回收计时器随作用域一起撤销（评审 I-2）——成员级停止 / 作用域级停止 /
  // 换芯 stop 都经本函数（或 destroyTaskDrivenRuntime）收口，两条停止路径全覆盖
  clearTeamScopeIdleTimer(key);
  const runner = agentRunners.get(key);
  if (runner) {
    runner.destroy();
    agentRunners.delete(key);
  }
  const pool = agentWarmPools.get(key);
  if (pool) {
    pool.destroyAll();
    agentWarmPools.delete(key);
  }
}

/** K7-1：该 agent 的 in_progress 任务逐个转 paused（pauseForTask 服务单点，
 *  §9.3 行6——run 状态不动；非法转换吞错记日志——行可能被并发改态）。
 *  AL-R25/I-2：暂停原因按触发源如实写明——该字段在任务详情面板对任意状态
 *  渲染、read_task 原样返回，与对话里的止损回执必须同源一致。
 *  作用域过滤（2026-12-01 团队作用域设计 §4.5 崩溃归因）：teamFilter 三态——
 *  undefined = 成员级停止，全部 in_progress 任务；null = 基础作用域，只暂停
 *  执行会话为空、或执行会话 team_id IS NULL 的任务；'t1' = 团队作用域，只暂停
 *  执行会话挂该团队的任务。LEFT JOIN sessions 按执行会话团队归属判定。 */
function pauseRunningTasksForAgent(
  instanceId: string,
  trigger: AgentStopTrigger,
  teamFilter: string | null | undefined,
): void {
  // user 文案逐字保留（stop-task-pause 回归锁）；system 写明重启原因
  const pauseReason =
    trigger.by === 'system'
      ? `agent 运行时已被系统重启（${trigger.cause}）`
      : 'agent 运行已被用户停止';
  // 团队过滤条件三选一（undefined 不拼条件 = 成员级全停，既有行为逐字不变）
  const scopeCondition =
    teamFilter === undefined
      ? ''
      : teamFilter === null
        ? ' AND (t.execution_session_id IS NULL OR s.team_id IS NULL)'
        : ' AND s.team_id = ?';
  const params = teamFilter !== undefined && teamFilter !== null ? [instanceId, teamFilter] : [instanceId];
  const rows = getDb()
    .prepare(
      `SELECT t.id FROM tasks t LEFT JOIN sessions s ON s.id = t.execution_session_id
       WHERE t.assignee_agent_id = ? AND t.status = 'in_progress'${scopeCondition}`,
    )
    .all(...params) as Array<{ id: string }>;
  for (const r of rows) {
    try {
      pauseForTask(r.id, pauseReason);
    } catch (err) {
      logger.warn('停止 agent 时任务转 paused 失败（并发改态）', {
        taskId: r.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (rows.length > 0) {
    notifyExecutor();
  }
}

/**
 * K7-4：任务暂停/取消联动中断入口——遍历全部 runner，按执行会话匹配活跃流
 * 发 abort。fire-and-forget 语义：无匹配（agent 未在跑该任务）返回 false。
 *
 * 旁系隔离（2026-11-05，R1 相邻发现收口）：车道未命中的 fallback 广播历史上
 * 按会话全杀——同会话在途 dispatch 链的子流 / PM 源流属另一任务链，被误杀后
 * 233 秒遭 sweepDead 误判「心跳超时」（错误死因 + 僵尸窗口）。ownedTaskId 提供
 * 时，他链（taskId ≠ 本任务）在途流的 id 组成豁免集下传 runner 逐流跳过；
 * 本任务名下链不豁免（取消 dispatch 任务本尊 = 其子流该杀，链终态由
 * settleChainForTaskUserAction 落）。未提供（旧调用方）豁免集为空，行为不变。
 */
export function abortTasksBySessionEverywhere(
  executionSessionId: string,
  ownedTaskId?: string,
): boolean {
  const exemptStreamIds = new Set<string>();
  if (ownedTaskId !== undefined) {
    for (const chain of dispatchRegistry.listInFlight()) {
      if (chain.taskId === ownedTaskId) continue;
      if (chain.subStreamSessionId !== undefined) exemptStreamIds.add(chain.subStreamSessionId);
      if (chain.pmStreamSessionId !== undefined) exemptStreamIds.add(chain.pmStreamSessionId);
    }
  }
  let hit = false;
  for (const runner of agentRunners.values()) {
    if (runner.abortTasksBySession(executionSessionId, exemptStreamIds)) hit = true;
  }
  return hit;
}

/**
 * 写授权拒绝广播入口（spec 2026-10-03 hard-gate §4.4）：sandbox:denyWrite IPC →
 * 遍历全部 runner 的活跃流推送。fire-and-forget：无活跃流返回 false。
 */
export function broadcastWriteGrantDenied(dirs: string[]): boolean {
  let hit = false;
  for (const runner of agentRunners.values()) {
    if (runner.activeTaskCount() > 0) {
      runner.notifyWriteGrantDenied(dirs);
      hit = true;
    }
  }
  return hit;
}

/** 测试用：直接注入 stub runner（广播链单测——绕过 startTask 重组件 fixture） */
export function __pushRunnerForTest(runner: AgentRunner): void {
  agentRunners.set(runner.assignmentId, runner);
}

/** 任一 runner 在该会话上有活跃回合（chat / task 执行统一判定） */
export function isSessionRunning(sessionId: string): boolean {
  for (const runner of agentRunners.values()) {
    if (runner.hasActiveForSession(sessionId)) return true;
  }
  return false;
}

// ─── 测试辅助 ─────────────────────────────────────────────────────────────

/** 测试用：清空全部全局 Map（避免跨用例污染）。两态换芯队列一并清空——
 *  登记 / 排干不配对的用例不得把待办带进下一用例。空闲回收计时器与计时器缝
 *  同步还原（评审 I-2）——待触发计时器与注入的假实现都不得跨用例残留。 */
export function __clearRuntimeRegistryForTest(): void {
  agentRunners.clear();
  agentWarmPools.clear();
  providerBuckets.clear();
  pendingRespawn.clear();
  pendingScopeRespawn.clear();
  for (const timer of teamScopeIdleTimers.values()) clearTimeout(timer);
  teamScopeIdleTimers.clear();
  __setTeamScopeIdleTimerForTest(null);
  stopEpoch = 0;
  // 停止记录与换芯窗口计数一并清空（评审残留 ①；修复轮改 Map/引用计数）——
  // 不得跨用例残留
  lastMemberStops.clear();
  respawnWindows.clear();
  // v2.6.0 关机保态：清 Map 时同时复位 shutdown 标志——否则 destroyAll 之后
  // 标志位跨用例残留会污染 C2 崩溃收尾语义回归锁（shutdown-preserve.test.ts）
  __resetShuttingDownForTest();
}
