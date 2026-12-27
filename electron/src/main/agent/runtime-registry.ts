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
//   - reconfigureScopeRuntime / reconfigureMemberRuntime / reconfigureTeamRuntime /
//     reconfigureWorkspaceRuntime / reconfigureAllRunningMembers：配置变更入口
//     （2026-12-02 池内换芯设计 §3.2）——重算 AGENT_CONFIG 喂给池子（scopeConfigs），
//     pool.reconfigure() 池内换芯；runner / 注册表键不动、零停机
//   - stopAgentRuntime(target, trigger)：统一停止入口（target = {kind:'member'} 成员全停 / {kind:'scope'} 单作用域；
//     销毁 runner/pool，成员级另写 DB last_running=0；trigger 透传触发源——AL-R21）
//   - suspendAgentRuntime(instanceId, trigger)：成员级停止的运行时面（挂起，2026-12-05 插件总闸
//     设计 §3.3(f) / R4）——与 stopAgentRuntime 成员分支共用同三步（暂停在跑任务 → 销毁全部
//     作用域 → 停止联动），但不写 last_running：用户的在线意图保留，插件重新启用后原样恢复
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
import { resolvePendingOpenByChildExit } from '../sandbox/open-external';
import { resolvePendingByChildExit as resolvePermissionOnExit } from '../sandbox/permissions/service';
// 注册时复核的可用性判定（2026-12-05 插件总闸覆盖插件智能体）——叶子模块，
// 只依赖 plugin/registry 与 storage/db
import { AgentUnavailableError, memberUnavailableReason } from './definition-availability';
import { ensureSandboxProbe, sandboxProbeInFlight } from '../sandbox/probe';
import { ProviderTokenBucket } from './llm/token-bucket';
// AGENT_CONFIG 重算链（T6 迁出）：叶子模块，静态依赖只有若干纯读 / 装配模块与零依赖叶子
//（清单以 member-runtime-opts.ts 头注为准，2026-12-18 起七个），不触及 start-chain / router-*
// ——静态 import 不引入新模块环（迁出前的「调用期动态 import start-chain + 物化次序纪律」
// 随动态边一并删除）
import { buildMemberRuntimeOpts } from './member-runtime-opts';
// 「未配置 modelProviderId」的类型化错误（辨认钉住模型的触发条件）取自零依赖叶子
import { ModelNotConfiguredError } from './model-not-configured-error';

// ─── 全局注册表 ───────────────────────────────────────────────────────────

/** 运行键（runtimeKey）→ AgentRunner */
export const agentRunners = new Map<string, AgentRunner>();

/** 运行键（runtimeKey）→ WarmPool */
export const agentWarmPools = new Map<string, WarmPool>();

/** 每个运行键当前的 AGENT_CONFIG——池的 spawn 闭包按 key 读这里（不再捕获构造时的
 *  opts，2026-12-02 池内换芯设计 §3.2）。注册时写入，reconfigure 换新，销毁时摘除 */
const scopeConfigs = new Map<string, AgentRuntimeOpts>();

/** 每运行键的在途重配置串行链（后发起者赢，2026-12-02 评审 Important 1）：同键
 *  重配置重叠时后发起者排在前一次落定之后——重算读到的 DB 快照不早于前一次的
 *  写入，scopeConfigs 写入次序与发起次序一致（否则先发起者的慢 resolveApiKey 会
 *  把旧配置后写，池里常驻比 DB 旧的配置直到下一次变更才自愈）。链环带结构性防御
 *  （D20：`prev.then(runIt, runIt)`）——前一环无论落定还是拒绝，后一环照跑，
 *  不断链不依赖被调方的 catch-all；单个作用域的重算失败仍只 warn（D3）。 */
const scopeReconfigureChains = new Map<string, Promise<unknown>>();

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
  // 命中两处武装——拉起后在 activeTasks.set 之前 return 的路径
  //（routeDispatch 拉起后 B2/B3 校验拒绝、wakeLeader 拉起后 stoppedSessions 命中、
  // routeUserChat 拉起后 expandMessageContext 抛错）会留下「有预热 child、无计时器」
  // 的团队作用域。幂等：与幂等命中处同一函数，重复武装覆盖旧计时器；busy 的
  // 误武装到点复核自然失效；基础作用域 armTeamScopeIdleTimer 直接返回，行为不变。
  // 修复轮小项：has(key) 守卫——warm 期间键被并发停止销毁时不给已销毁的键挂计时器
  //（原来到点守卫 + unref 兜底，纯收紧）。
  if (agentRunners.has(key) && !agentRunners.get(key)?.busy) armTeamScopeIdleTimer(scope);
}

/**
 * 非幂等内层（minor-13 收敛）：创建 pool + runner 并注册到全局 Map。
 * ensureTaskDrivenRuntime（幂等入口 + RouterService 启动）与
 * createTaskDrivenRuntime（同步幂等入口，init-runtime 启动遍历用）共用本路径，
 * 消除两份近乎重复的构造代码各自漂移的风险。
 *
 * 注册时复核（2026-12-05 插件总闸覆盖插件智能体）：成员不可用（所属插件在本工作
 * 空间已停用）→ 首行抛 AgentUnavailableError，不建池、不写注册表。
 */
function registerTaskDrivenRuntime(opts: AgentRuntimeOpts, scope: RuntimeScope): WarmPool {
  // 注册时复核：首行闸（buildSpawnOpts）与注册之间隔着 await，插件可能刚好停用——
  // 按实例再判一次（每次现算）。不可用就抛，池、runner、配置缓存、last_running
  // 一概不写（「不可用的成员不可能有在册运行时」）
  if (memberUnavailableReason(opts.agentAssignmentId) !== null) {
    throw new AgentUnavailableError('无法启动：所属插件在本工作空间已停用');
  }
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
  // 注册时写入该键的 AGENT_CONFIG——池的 spawn 闭包按 key 读这里（换配置经
  // reconfigureScopeRuntime 换新，不再停池重建；2026-12-02 设计 §3.2）
  scopeConfigs.set(key, opts);

  const pool = new WarmPool({
    spawn: async (agentId) => {
      // P0 boot 握手：spawnForAgent 现在等 runtime-ready 才 resolve——握手期间
      // 子进程可能退出（exit handler 触发 spawn reject）。onExit 闭包不得解引用
      // 尚未赋值的 runtime（const + await 的 TDZ 会抛 ReferenceError 变 uncaught），
      // 用 holder 空值防御：握手期退出时尚未入池/入活跃表，无物可清。
      let spawned: SpawnedRuntime | null = null;
      const runtime = await spawnForAgent({
        assignmentId: agentId,
        runtimeConfig: scopeConfigs.get(key) ?? opts,
        onChunk: (chunk) => handleStreamChunk(chunk),
        onExit: (code) => {
          logger.info('task-driven runtime 退出', { agentId, code });
          // C2 清理链：池剔除 + runner 活跃收尾。经全局 Map 实时查询保证幂等
          // （此闭包可能比 pool/runner 自身存活更久）。
          if (!spawned) return;
          // 确认通道 child 退出出口（spec §7.2）：该 child 在途确认按拒绝收敛。
          // 键与 runtime-spawner 请求侧同源（childKeyFor 单点派生）
          resolvePendingByChildExit(childKeyFor(agentId, spawned.child));
          // 打开外部应用申请的在途卡随请求方运行时退出按拒绝收敛（childKey 与请求侧同源）
          resolvePendingOpenByChildExit(childKeyFor(agentId, spawned.child));
          resolvePermissionOnExit(childKeyFor(agentId, spawned.child));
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
      // 空闲回收（评审 I-2）：归零边沿武装团队作用域的空闲回收计时器（基础作用域
      // 不武装——成员级启停已覆盖）。到点回调对 busy 逐项复核，
      // 「忙」的误武装自然失效
      armTeamScopeIdleTimer(scope);
    },
    // 常驻判定作用域化（T6）：等待工作按本作用域的团队归属过滤——团队作用域
    // runner 不替基础作用域 / 别队认领等待链（undefined 语义保留给旧构造 / 测试）
    teamId: scope.teamId,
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
  scopeConfigs.clear();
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
    scopeConfigs.delete(key);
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

// ── 配置变更入口（2026-12-02 池内换芯设计 §3.2）──────────────────────────
// 改配置不再「停掉进程池重建」：重算 AGENT_CONFIG 写 scopeConfigs（池的 spawn
// 闭包按运行键读这里）→ pool.reconfigure() 池内换芯（同步抬代际 → 清旧代际空闲
// 条目 → 后台补预热）。runner / 注册表键不动、在跑回合不受影响、零停机。
// 调用点分类规则（设计 §3.3 / D1）：只有 AGENT_CONFIG 变了的路径走这里；
// AgentRunner 构造参数（agentUserId / workspaceId / workspaceDir）变了的路径
// 仍走 stopAgentRuntime（这三者今天没有可变的写路径）；撤销类变更自 T4
// （2026-12-02 插件停用桥侧守卫，见 mcp/host-manager getOrStartMcp）起也走
// 池内重配置——停用插件已由桥侧拒绝拉起，不再停机（设计附录 A 的 D9 被取代）。

/**
 * 重算某作用域的 AGENT_CONFIG 并喂给它的池（runner / 注册表键不动）。
 * **后发起者赢**：同键两次重配置重叠时，后者在本函数入口排队到前者**落定之后**
 * 才开始重算（scopeReconfigureChains 串行链）——重算读到的 DB 快照不早于前一次
 * 的写入，scopeConfigs 的写入次序与发起次序一致（否则先发起者的慢 resolveApiKey
 * 会把旧配置后写，池里常驻比 DB 旧的配置直到下一次变更才自愈）。
 * 顺序不可反（设计 D4）：先写配置、再抬代际——两步之间来取进程的回合会拿到
 * 「新配置、旧代际」的子进程（只是归还时被多销毁一次，无害）；反过来会出现
 * 「旧配置、新代际」的子进程常驻池中，那是真 bug。
 * 未建立的作用域不处理（首次拉起自然读到新配置）；重算失败只 warn（旧代际继续
 * 服务，下次拉起 / 下次换配置自愈，链不断），并**如实返回失败**（D19：返回 false
 * ——调用方据此给 LLM 可见结果附 notice，不谎报「已重配置」）；每个 await 之后
 * 复核池仍在册——期间作用域已被停止 / 解散即放弃后续步骤（配合 WarmPool 终态，
 * 不会留下幽灵进程）。
 *
 * @returns true = 该作用域已按新配置重配（或本来就没有活运行时，无需重配）；
 *   false = 重算 / 换芯失败，旧代际继续服务
 */
export async function reconfigureScopeRuntime(scope: RuntimeScope): Promise<boolean> {
  const key = runtimeKey(scope);
  // 链环结构性防御（D20）：前一环无论落定还是拒绝，后一环照跑——不断链不再
  // 依赖被调方的 catch-all
  const prev = scopeReconfigureChains.get(key) ?? Promise.resolve();
  const runIt = (): Promise<boolean> => doReconfigureScope(scope);
  const run = prev.then(runIt, runIt);
  scopeReconfigureChains.set(key, run);
  try {
    return await run;
  } finally {
    // 链尾出清：仅当自己仍是链尾时摘键（期间又有新发起则保留新链尾）
    if (scopeReconfigureChains.get(key) === run) scopeReconfigureChains.delete(key);
  }
}

/** 同键串行链的执行体（reconfigureScopeRuntime 的排队段）。返回是否成功（D19）。
 *
 *  钉住的模型（评审 Minor 8 / 控制者裁定 46，设计附录 C R-P14 ⑥）：常规重算只认「成员配置 ?? 定义」
 *  ——成员配置与定义此刻都没有模型的池必抛「未配置」，此前之后**所有**池内重配置都到不了它
 *  （技能、MCP、钩子、成员能力，不只是模型；要等池回收后下一次按需拉起才读到新配置）。走到这里的
 *  有两种池：靠会话临时模型拉起的（成员配置与定义一直没有模型），和建模时成员 / 定义**曾有**模型、
 *  之后三层里都没有模型了的（定点复审 Minor ②）。后一种的入口按界面上走不走得到排：成员配置恢复
 *  跟随而定义也没有模型（成员编辑弹窗的「恢复跟随定义」）；marketplace 重装把定义模型置 null（同 id
 *  的 saveAgentDefinition upsert）；清空定义的模型不是界面路径（智能体配置弹窗要求供应商与模型名
 *  非空、updateAgentDefinition 的入参类型不收 null）。
 *  常规重算抛 ModelNotConfiguredError、且该作用域已有带供应商的配置可钉时，以现有底座的模型为
 *  「钉住的模型」再算一次：其余配置按当前状态重算，模型沿用底座的。底座只是兜底——轮级显带模型
 *  或失败关闭的保证在回合起点（AgentRunner.resolveTurnModelOverride），两种池都一样安全；唯一
 *  差别在后一种池：钉住后底座的思维配置回落到模型级（keepModel 不带思维配置），只在解析链抛错、
 *  不带 model 派发（R-P5）时可观测。
 *  两次都不成才走下面的 warn 并返回 false；成功时与其余成员一致，不再有「部分失败」的返回。 */
async function doReconfigureScope(scope: RuntimeScope): Promise<boolean> {
  const key = runtimeKey(scope);
  const pool = agentWarmPools.get(key);
  if (!pool) return true; // 未建立的作用域首次拉起自然读到新配置——无需重配即成功
  try {
    let newOpts: AgentRuntimeOpts;
    let pinned = false; // 新配置是不是以钉住的底座模型算出来的——「沿用」的留痕等复核之后再打
    try {
      // 重算链走叶子模块 member-runtime-opts（T6 迁出）：静态 import 不成环（见
      // 顶部 import 处注释）；start-chain 不再承载重算函数，registry 也不经由它取。
      newOpts = await buildMemberRuntimeOpts(scope.instanceId, scope.teamId);
    } catch (err) {
      // 只认「未配置」这一种失败，且该作用域得有带供应商的现有配置可钉（旧构造的 opts 没有
      // modelProviderId）；其余错误原样上抛，走下面的 warn
      const base = scopeConfigs.get(key);
      if (!(err instanceof ModelNotConfiguredError) || base?.modelProviderId === undefined) throw err;
      newOpts = await buildMemberRuntimeOpts(scope.instanceId, scope.teamId, {
        keepModel: { providerId: base.modelProviderId, modelName: base.modelName },
      });
      pinned = true;
    }
    // await 之后复核：期间该作用域已被停止 / 解散（不在册）→ 放弃，不凭空喂配置
    if (agentWarmPools.get(key) !== pool) return true;
    // 「沿用」的留痕与确实生效同点：第二次重算在途时作用域被停掉的不留这条（它并没有生效）
    if (pinned) logger.info('成员未配置模型，池内重配置沿用现有底座的模型', { key });
    scopeConfigs.set(key, newOpts); // 先写配置（D4——顺序不可反）
    await pool.reconfigure(); // 再抬代际
    // 之后同样复核池仍在册（不在也无妨：reconfigure 自身不再依赖注册表——
    // 终态池不会外发晚到的子进程），此处仅留痕
    if (agentWarmPools.get(key) !== pool) {
      logger.info('重配置完成时作用域已不在册（期间被停止，终态池兜底）', { key });
    }
    return true;
  } catch (err) {
    logger.warn('运行时重配置失败（旧代际继续服务）', {
      key,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** 该成员的全部活作用域逐个重配置（每个作用域按自己的 teamId 重算——团队作用域
 *  保留团队能力；顺序处理，单个作用域失败只 warn、继续其余）。
 *  @returns 失败的作用域键清单（D19：空数组 = 全部成功；调用方据此附 notice） */
export async function reconfigureMemberRuntime(instanceId: string): Promise<string[]> {
  const failed: string[] = [];
  for (const scope of liveScopesOfMember(instanceId)) {
    const ok = await reconfigureScopeRuntime(scope);
    if (!ok) failed.push(runtimeKey(scope));
  }
  return failed;
}

/** 某团队的全部活作用域逐个重配置（D8：只认注册表活作用域，不按 team_members 推导；
 *  顺序处理，单个作用域失败只 warn、继续其余）。
 *  @returns 失败的作用域键清单（空数组 = 全部成功；T2：调用方据此如实留痕，不再丢弃） */
export async function reconfigureTeamRuntime(teamId: string): Promise<string[]> {
  const failed: string[] = [];
  for (const scope of liveScopesOfTeam(teamId)) {
    const ok = await reconfigureScopeRuntime(scope);
    if (!ok) failed.push(runtimeKey(scope));
  }
  return failed;
}

/** 某 workspace 全部在线成员逐个重配置（工作空间能力分配增删的生效通道，
 *  2026-12-02 设计 §3.3 / D11——Layer 2 也是下一轮生效）。
 *  @returns 失败的作用域键清单（空数组 = 全部成功；T2：跨成员聚合并如实回传） */
export async function reconfigureWorkspaceRuntime(workspaceId: string): Promise<string[]> {
  // 在线成员清单直查 DB（last_running = 1；与 isAgentRunning 同一口径）。
  // 旧注释的「不经 agent-queries 保物化次序」理由已随 start-chain 迁出（T6）删除；
  // 保留直查是行为等价的最小改动——在线口径就地一条 SQL，不需要清单函数。
  const rows = getDb()
    .prepare(
      'SELECT instance_id FROM workspace_agent_members WHERE workspace_id = ? AND last_running = 1',
    )
    .all(workspaceId) as Array<{ instance_id: string }>;
  const failed: string[] = [];
  for (const row of rows) {
    failed.push(...(await reconfigureMemberRuntime(row.instance_id)));
  }
  return failed;
}

/** 全部在线成员逐个池内重配置（资源 / 供应商级变更的生效通道——技能 / MCP /
 *  供应商 key 更新触达的成员面不限于单 workspace 单团队，这里全量扫一遍。
 *  顺序处理，单个作用域失败只 warn、继续其余。
 *  @returns 失败的作用域键清单（D19/T2 口径：空数组 = 全部成功；调用方据此留痕） */
export async function reconfigureAllRunningMembers(): Promise<string[]> {
  // 在线成员清单单条 SQL 直查（T6 改准：先前经调用期动态 import listWorkspaces
  // 再逐 workspace 查成员，是 N+1 且注释失实——真实理由只是清单来源；last_running
  // 全表口径与 isAgentRunning 同源，不需要 workspace 清单做桥）。
  const rows = getDb()
    .prepare('SELECT instance_id FROM workspace_agent_members WHERE last_running = 1')
    .all() as Array<{ instance_id: string }>;
  const failed: string[] = [];
  for (const row of rows) {
    failed.push(...(await reconfigureMemberRuntime(row.instance_id)));
  }
  return failed;
}

// ── 空闲团队作用域回收（评审 I-2；设计 §4.4 用户裁定 U4「无活动的队伍不占进程」）──
// 团队作用域的 runner / pool 在空闲（无活跃回合）满 10 分钟后销毁——下次使用经
// ensureMemberRuntime / pullUpRunner 懒拉起，waiting_human / paused 的任务恢复
// 不需要进程。基础作用域不参与（成员级启停已覆盖，行为不变）。
//
// 武装时机（保持不变式「注册表里的空闲团队作用域恒有计时器」）：
//   - runner 归零边沿（registerTaskDrivenRuntime 的 onIdle 闭包）
//   - ensureTaskDrivenRuntime 幂等命中已有池（清旧计时器 + 按当前忙闲重武装）
//   - ensureTaskDrivenRuntime 建新分支（首建 + 预热完成后按忙闲武装——评审残留 ③：
//     拉起后未进回合就 return 的路径不再漏武装）
// 失效时机：destroy 路径（作用域级 / 成员级 / 全量）clearTimeout；到点回调对
// 「回合在跑 / 键已不在册」逐项复核后放弃。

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
    // 键已不在册（被停止 / 关机清理）→ 无物可回收
    if (!runnerNow) return;
    // 回合在跑 → 什么都不做（下一次归零边沿会重新武装）
    if (runnerNow.busy) return;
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
 * agent 停止触发源（AL-R21）：stopAgentRuntime / suspendAgentRuntime 的必填参。
 * 停止 runtime 不只由用户「停止」触发——团队解散等系统动作同样走这里，而在途链
 * 的止损回执必须如实归因（系统触发写「已被系统重启（原因）」，用户触发沿用
 * 「用户已主动停止」W4 正文）。定义删除 / 成员移除走的是用户动作
 * （`by: 'user'`），不是系统触发。
 * 配置类变更自 2026-12-02 池内换芯起不再停止运行时（改接 reconfigure* 入口）；
 * 插件重载自 T4（桥侧守卫落地）起同样改池内重配置，不再经此入口；插件停用自
 * 2026-12-05（插件总闸覆盖插件智能体，设计 §3.3(f)）起对其自带的智能体成员走
 * suspendAgentRuntime（挂起，带 suspended 标记）。
 */
export interface AgentStopTrigger {
  /** 触发方：user = 用户动作（停止按钮 / 移除成员 / 删除定义）；system = 系统动作 */
  by: 'user' | 'system';
  /** 简短中文原因（系统触发时进止损回执与任务暂停原因，如「团队解散」；用户动作的原因不进文案——W4 正文按触发方区分） */
  cause: string;
  /**
   * 挂起变体（2026-12-05 插件总闸设计 §3.3(f)，R16 / R21）：true = 所属插件停用导致的挂起。
   * 只在系统触发下有意义——任务暂停原因与止损回执换成挂起文案（「已被系统停止
   * （所属插件已停用）」），不写「系统重启」；其余组合的文案逐字不变。
   */
  suspended?: boolean;
}

/**
 * 停止目标（2026-12-01 团队作用域设计 §4.5）：成员 = 全部作用域全停；scope = 单个
 * 作用域（团队解散等真停止）。与 AL-R21 的 trigger 必填同款——判别联合
 * 用类型逼出全部调用点逐个声明语义，防「停一个作用域误停全部 / 停成员留半个」。
 * 配置类变更不走这里（2026-12-02 池内换芯设计 §3.3——改接 reconfigure* 入口），
 * 本入口只留给真正的停止：用户停止 / 成员移除 / 定义删除（用户动作）、团队解散
 * （系统动作）。插件重载改池内重配置；插件停用对其智能体成员走 suspendAgentRuntime
 * （不写 last_running）——两者都不是本入口的调用方。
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
 * 停一个团队作用域（团队解散）不波及其他作用域（设计 §4.5）。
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
  if (target.kind === 'scope') {
    const { scope } = target;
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
  runMemberStopSteps(instanceId, trigger, () => {
    // 成员在线态是成员级启停的结果（设计 §4.3）——只有真正的停止写 0；挂起
    // （suspendAgentRuntime）不传这一步，写不到这里。位置在停止联动之前，与抽取前
    // 的语句次序一致
    getDb()
      .prepare('UPDATE workspace_agent_members SET last_running = 0 WHERE instance_id = ?')
      .run(instanceId);
  });
  logger.info('stopAgentRuntime 完成（成员级：销毁全部作用域 runtime + DB 同步）', {
    instanceId,
    by: trigger.by,
    cause: trigger.cause,
  });
}

/**
 * 成员级停止的运行时面三步（stopAgentRuntime 的成员分支与 suspendAgentRuntime 共用）：
 *   ① 该成员名下在跑的看板任务转 paused（pauseForTask 服务单点；原因随触发源）
 *   ② 销毁该成员**全部**作用域的运行时（基础 + 各团队）
 *   ③ 停止联动（2026-11-04 事故 A 面）：名下在途 dispatch 链立即落终态并投递真实产出
 *      回执——不留给 sweepDead 误判成心跳超时；成员级不按团队过滤（全部作用域的链
 *      一起落定）；触发源沿线透传（AL-R21），系统触发的止损回执如实写明原因
 * afterDestroy 在 ② 与 ③ 之间执行——只有成员级停止传它（写 last_running = 0）；挂起
 * 不传，结构上就写不到在线意图。
 */
function runMemberStopSteps(
  instanceId: string,
  trigger: AgentStopTrigger,
  afterDestroy?: () => void,
): void {
  pauseRunningTasksForAgent(instanceId, trigger, undefined);
  destroyTaskDrivenRuntime(instanceId);
  afterDestroy?.();
  notifyAgentStopped(instanceId, trigger);
}

/**
 * 挂起一个成员的运行时（2026-12-05 插件总闸设计 §3.3(f) / R4）：成员级停止的运行时面，
 * 不写在线意图。
 *
 * 与 stopAgentRuntime({ kind: 'member' }) 走同三步（暂停在跑任务 → 销毁全部作用域 →
 * 停止联动），区别只在不写 last_running：停用插件不是用户的下线动作，在线意图保留，
 * 所属插件重新启用后原样恢复（下一次拉起 / 开机恢复都读得到）。已暂停的任务不自动
 * 续跑（R5）。调用方（plugin/reload.ts 阶段零）传带 `suspended: true` 的系统触发源，
 * 暂停原因与止损回执据此换挂起文案（R16 / R21）。
 *
 * 没有运行时 / 没有任务的成员是安全 no-op。
 */
export async function suspendAgentRuntime(instanceId: string, trigger: AgentStopTrigger): Promise<void> {
  runMemberStopSteps(instanceId, trigger);
  logger.info('suspendAgentRuntime 完成（成员级挂起：销毁全部作用域 runtime，在线意图不动）', {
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
  // 空闲回收计时器随作用域一起撤销（评审 I-2）——作用域级停止 / 成员级停止都经
  // 本函数（或 destroyTaskDrivenRuntime）收口，两条停止路径全覆盖
  clearTeamScopeIdleTimer(key);
  // 该键的 AGENT_CONFIG 随作用域一起摘除（下次注册时由 registerTaskDrivenRuntime 重写）
  scopeConfigs.delete(key);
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
 *  执行会话挂该团队的任务。LEFT JOIN sessions 按执行会话团队归属判定。
 *  挂起变体（2026-12-05 插件总闸设计 §3.3(f) / R21）：系统触发且带 suspended 标记 →
 *  「agent 运行时已被系统停止（所属插件已停用）」；其余组合逐字不变。 */
function pauseRunningTasksForAgent(
  instanceId: string,
  trigger: AgentStopTrigger,
  teamFilter: string | null | undefined,
): void {
  // user 文案逐字保留（stop-task-pause 回归锁）；system 写明重启原因；挂起变体
  //（系统触发 + suspended）运行时是被停掉而不是重启——不写「重启」
  const pauseReason =
    trigger.by === 'system'
      ? trigger.suspended === true
        ? 'agent 运行时已被系统停止（所属插件已停用）'
        : `agent 运行时已被系统重启（${trigger.cause}）`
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

/** 任一 runner 在该会话上有活跃回合（chat / task 执行统一判定） */
export function isSessionRunning(sessionId: string): boolean {
  for (const runner of agentRunners.values()) {
    if (runner.hasActiveForSession(sessionId)) return true;
  }
  return false;
}

// ─── 测试辅助 ─────────────────────────────────────────────────────────────

/** 测试用：直接注入 stub runner（广播链单测——绕过 startTask 重组件 fixture） */
export function __pushRunnerForTest(runner: AgentRunner): void {
  agentRunners.set(runner.assignmentId, runner);
}

/** 测试后门（生产零引用）：读同键串行链的当前链尾 Promise——同键重配置用例
 *  用它同步断言「后发起者已排队到链上」（替代原 1.5s 超时探测，T6 测试卫生）。
 *  链尾出清后返回 undefined。 */
export function __scopeReconfigureChainTailForTest(key: string): Promise<unknown> | undefined {
  return scopeReconfigureChains.get(key);
}


/** 测试用：清空全部全局 Map（避免跨用例污染）。每键配置缓存一并清空——注册 /
 *  重配置不配对的用例不得把旧配置带进下一用例。空闲回收计时器与计时器缝
 *  同步还原（评审 I-2）——待触发计时器与注入的假实现都不得跨用例残留。 */
export function __clearRuntimeRegistryForTest(): void {
  agentRunners.clear();
  agentWarmPools.clear();
  providerBuckets.clear();
  scopeConfigs.clear();
  scopeReconfigureChains.clear();
  for (const timer of teamScopeIdleTimers.values()) clearTimeout(timer);
  teamScopeIdleTimers.clear();
  __setTeamScopeIdleTimerForTest(null);
  // v2.6.0 关机保态：清 Map 时同时复位 shutdown 标志——否则 destroyAll 之后
  // 标志位跨用例残留会污染 C2 崩溃收尾语义回归锁（shutdown-preserve.test.ts）
  __resetShuttingDownForTest();
}
