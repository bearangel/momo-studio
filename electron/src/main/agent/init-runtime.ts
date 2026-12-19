// electron/src/main/agent/init-runtime.ts
//
// task-driven runtime 初始化——从 main/index.ts 抽取到独立模块。
//
// 抽取原因：
//   1. 便于单元/集成测试（避免 import index.ts 触发 app.whenReady 等重副作用）。
//   2. 关注点分离——index.ts 只负责 app 生命周期编排，不承载 runtime 遍历细节。
//
// 核心逻辑：
//   遍历所有 workspace 的成员，为每个 last_running=1 的
//   agent 创建 WarmPool + AgentRunner → 预热 → 经 router-bootstrap 统一入口
//   ensureRouterService 启动 RouterService。
//   last_running=0：跳过（用户主动下线意图，不自动恢复）。
//   所属插件在本工作空间已停用的插件智能体：跳过（可用性每次现算，2026-12-05 插件
//   总闸覆盖插件智能体；在线意图不动，info 留痕）。
//   团队作用域不预热——首次有消息 / 任务时由 RouterService 懒拉起（设计 §4.4 / U4）。
//   模型取成员生效模型（spec 2026-12-15-member-session-model-override §5.3 #2）：成员在本
//   工作空间自己配了模型时恢复用它——定义没有模型、成员配了的成员照常恢复。
//
// 启动 RouterService 由 router-bootstrap 内部完成（setRouterService 调用同步发生）；
// 本函数返回 void，调用方无需拿到 RouterService 实例。

import { logger } from '../logger';
import { listMembers, getAgentDefinition } from './crud';
import { listWorkspaces } from '../workspace/crud';
import {
  agentRunners,
  createTaskDrivenRuntime,
  populateProviderBuckets,
} from './runtime-registry';
import { buildSpawnOpts, resolveApiKey } from './spawn-helpers';
import { memberUnavailableReason } from './definition-availability';
import { applyMemberModel, readMemberModelOverride } from './member-model';

/**
 * task-driven runtime 初始化：遍历所有 workspace 的成员，
 * 为每个 last_running=1 的 agent 创建 WarmPool + AgentRunner → 预热 →
 * 触发 RouterService 统一 lazy 启动入口。
 *
 * 过滤层级（全部 AND）：
 *   1. agentRunners 已存在 → 跳过（幂等）
 *   2. member.lastRunning === false → 跳过（用户主动下线意图，不自动恢复）
 *   3. 成员不可用（所属插件在本工作空间已停用）→ 跳过（info 留痕；在线意图不动）
 *   4. def 不存在 → 跳过
 *   5. 成员生效模型没有供应商（定义与成员配置都没有模型）→ 跳过（未配置 provider）
 */
export async function initTaskDrivenRuntime(): Promise<void> {
  for (const ws of listWorkspaces()) {
    for (const member of listMembers(ws.id)) {
      if (agentRunners.has(member.instanceId)) continue;
      if (!member.lastRunning) continue; // ← 仅恢复用户意图为「在线」的 agent
      // 开机恢复跳过：所属插件在本工作空间已停用的插件智能体不恢复（可用性每次现算）。
      // 只是跳过——在线意图（last_running）不动；真正的闸在 buildSpawnOpts 首行与
      // 注册时复核，这里提前拦下是为了留一条说得出原因的痕，而不是落成「初始化失败」
      if (memberUnavailableReason(member.instanceId) !== null) {
        logger.info('开机恢复跳过：所属插件在本工作空间已停用', { instanceId: member.instanceId });
        continue;
      }
      const def = getAgentDefinition(member.agentDefinitionId);
      if (!def) continue;
      // 有效定义：成员配置压在定义的模型三字段上（没有成员配置时就是定义本身）
      const effectiveDef = applyMemberModel(def, readMemberModelOverride(member.instanceId));
      if (!effectiveDef.modelProviderId) {
        logger.warn('Agent 未配置 modelProviderId，跳过 task-driven 初始化', {
          instanceId: member.instanceId, slug: def.slug,
        });
        continue;
      }

      try {
        // v2（Task 10）：agent 无 Matrix 凭据，仅需解析 LLM API key——按实际使用的供应商
        //（spec 2026-12-15 §5.4）
        const llmApiKey = await resolveApiKey(member.instanceId, effectiveDef.modelProviderId);

        const runtimeConfig = await buildSpawnOpts({
          instanceId: member.instanceId,
          agentUserId: member.agentUserId,
          workspaceId: ws.id,
          workspaceDir: ws.directoryPath,
          def: effectiveDef,
          llmApiKey,
        });

        const pool = createTaskDrivenRuntime(runtimeConfig);

        await pool.warm(member.instanceId).catch((err) => {
          logger.warn('WarmPool 预热失败', {
            instanceId: member.instanceId, error: String(err),
          });
        });

        logger.info('task-driven agent 已初始化', {
          slug: def.slug, instanceId: member.instanceId,
        });
      } catch (err) {
        logger.warn('task-driven agent 初始化失败', {
          instanceId: member.instanceId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  populateProviderBuckets();

  // v2 修复：使用 router-bootstrap 统一 lazy 启动入口（替代手动创建 RouterService + 注入）。
  // ensureRouterService 内部已做 null 检查 + 幂等，重复调用 no-op（Task 5 起注入
  // 目标为 internal-event-bridge 的 setBridgeRouter）。动态 import 避开
  // router-bootstrap → router-service → runtime-registry 顶层循环依赖。
  // Task 9 修复：零 runner 也启动——router 携带 ensureRunner 自动拉起能力，
  // 用户停掉全部 agent 后重启的会话消息仍可经接待路由拉起派发。
  const { ensureRouterService } = await import('./router-bootstrap');
  // v2.0.1（spec §9）：dispatcher pickup 链路砍除后 ensureRouterService 只收 runners
  await ensureRouterService(agentRunners);
  logger.info('initTaskDrivenRuntime 完成', { runnerCount: agentRunners.size });
}
