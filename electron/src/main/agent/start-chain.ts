// electron/src/main/agent/start-chain.ts
//
// agent start 链共享入口（v25 Task 9，spec §4.6「目标成员离线时自动拉起」）。
// 把 ipc.handlers 的 agent:start 内联链（成员行 → def 校验 → apiKey 解析 →
// buildSpawnOpts → startAgentRuntime）抽为按 instanceId 可调用的函数，
// 供接待路由在 runner 缺失时自动拉起后派发（RouterServiceOpts.ensureRunner）。
//
// 与 agent:start handler 的差异：入参只有 instanceId（成员行自查 DB）；
// 校验失败（成员/def/provider/workspace 缺失）照常 throw，由调用方
// （RouterService.routeUserChat）catch 后 warn 放弃派发——消息发送链不中断。
//
// 2026-12-02 池内换芯设计 §3.2：AGENT_CONFIG 重算链抽出为 buildMemberRuntimeOpts，
// ensureMemberRuntime（首次拉起）与 runtime-registry.reconfigureScopeRuntime
// （配置变更池内重配置）共用同一条链，不复制。

import { getDb } from '../storage/db';
import { getWorkspace } from '../workspace/crud';
import { getAgentDefinition } from './crud';
import { resolveApiKey, buildSpawnOpts } from './spawn-helpers';
import { startAgentRuntime, agentRunners } from './runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from './runtime-scope';
import { logger } from '../logger';
import type { AgentRuntimeOpts } from './runtime-config';

interface MemberRow {
  workspace_id: string;
  agent_definition_id: string;
  agent_user_id: string;
}

/** 成员行 → def（须配 provider）→ workspace → resolveApiKey → buildSpawnOpts 的
 *  校验链（零 DB 写）。def / provider / workspace 缺失照常 throw，由调用方
 *  （ensureMemberRuntime → RouterService / reconfigureScopeRuntime → warn）各自处置。
 *  注意：本函数须留在 start-chain，registry 侧只能「调用期动态 import」它——
 *  start-chain 静态 import 本模块；若它（静态或经第三方静态）进入 registry 的
 *  求值期模块图，start-chain 会在 importOriginal 期间被连带物化、绑到未 mock 的
 *  注册表命名空间上（实测破坏 tests/agent/team-scope-regression.test.ts 的
 *  startAgentRuntime 替身绑定）。 */
export async function buildMemberRuntimeOpts(
  instanceId: string,
  teamId: string | null,
): Promise<AgentRuntimeOpts> {
  const row = getDb()
    .prepare(
      'SELECT workspace_id, agent_definition_id, agent_user_id FROM workspace_agent_members WHERE instance_id = ?',
    )
    .get(instanceId) as MemberRow | undefined;
  if (!row) throw new Error(`未找到 agent 成员: ${instanceId}`);

  const def = getAgentDefinition(row.agent_definition_id);
  if (!def) throw new Error(`未找到 agent 定义: ${row.agent_definition_id}`);
  if (!def.modelProviderId) {
    throw new Error(`agent 定义「${def.name}」未配置 modelProviderId，请到 Agent 库配置`);
  }

  const workspace = getWorkspace(row.workspace_id);
  if (!workspace) throw new Error(`未找到 workspace: ${row.workspace_id}`);

  const llmApiKey = await resolveApiKey(instanceId, def.modelProviderId);
  return buildSpawnOpts({
    instanceId,
    agentUserId: row.agent_user_id,
    workspaceId: row.workspace_id,
    workspaceDir: workspace.directoryPath,
    def,
    llmApiKey,
    teamId,
  });
}

/**
 * 确保指定成员的 runtime 就绪（幂等：runner 已在 Map 时 no-op）。
 * 幂等守卫按运行键判定（runtimeKey(scope)：基础作用域键 = instanceId 本身，
 * 团队作用域键 = `${instanceId}@${teamId}`——团队作用域不误判基础作用域已就绪）。
 * 装配链与 agent:start handler 一致（buildMemberRuntimeOpts 共享链），
 * startAgentRuntime 内部会写 last_running=1（registerTaskDrivenRuntime），
 * 与用户手动 start 的运行态语义完全一致。
 */
export async function ensureMemberRuntime(
  instanceId: string,
  scope: RuntimeScope = baseScope(instanceId),
): Promise<void> {
  if (scope.instanceId !== instanceId) throw new Error('作用域与成员不一致');
  if (agentRunners.has(runtimeKey(scope))) return;

  await startAgentRuntime(await buildMemberRuntimeOpts(instanceId, scope.teamId), scope);
  logger.info('接待路由自动拉起 agent runtime 完成', { instanceId });
}
