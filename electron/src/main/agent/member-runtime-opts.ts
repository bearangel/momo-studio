// electron/src/main/agent/member-runtime-opts.ts
//
// AGENT_CONFIG 重算链（2026-12-02 池内换芯设计 §3.2）：成员行 → def → 成员配置模型压上去
// （applyMemberModel）→ workspace → resolveApiKey → buildSpawnOpts 的校验链（零 DB 写）。
// 首次拉起（start-chain.ensureMemberRuntime）与配置变更池内重配置
//（runtime-registry.doReconfigureScope）共用同一条链，不复制。
//
// 模型取成员生效模型（spec 2026-12-15-member-session-model-override §5.3 #1）：成员在本工作
// 空间自己配了模型时，定义的模型三字段换成成员配置的——定义没有模型、成员配了也算配上
//（下面的校验看的是有效定义）。没配时 applyMemberModel 原样返回同一个 def 对象，这一支
// 与改造前逐字相同。密钥按实际使用的供应商解析（§5.4）。
//
// 叶子纪律（T6 迁出）：本模块静态依赖只有五个纯读 / 装配模块（storage/db、
// workspace/crud、agent-queries、member-model、spawn-helpers），**不得 import
// runtime-registry / start-chain / router-***——注册表侧经静态 import 本模块取重算链
//（迁出前是「调用期动态 import start-chain」，迁移同时删除该动态边与「物化次序」纪律）。
// 五个依赖的静态闭包（只算静态边，不含仅类型的 import 与动态 import）不触及注册表 /
// start-chain / router-*——member-model 是解析链叶子，2026-12-16 加入时 depwalk 复核
//（242 文件 CLEAN，与加入前只差它自己），静态 import 不引入新模块环。

import { getDb } from '../storage/db';
import { getWorkspace } from '../workspace/crud';
import { getAgentDefinition } from './agent-queries';
import { applyMemberModel, readMemberModelOverride } from './member-model';
import { resolveApiKey, buildSpawnOpts } from './spawn-helpers';
import type { AgentRuntimeOpts } from './runtime-config';

interface MemberRow {
  workspace_id: string;
  agent_definition_id: string;
  agent_user_id: string;
}

/** 成员行 → def → 成员配置模型压上去 → workspace → resolveApiKey → buildSpawnOpts 的
 *  校验链（零 DB 写）。def / provider / workspace 缺失照常 throw，由调用方
 *  （ensureMemberRuntime → RouterService / doReconfigureScope → warn）各自处置。 */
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
  const effectiveDef = applyMemberModel(def, readMemberModelOverride(instanceId));
  if (!effectiveDef.modelProviderId) {
    throw new Error(`agent 定义「${effectiveDef.name}」未配置 modelProviderId，请到 Agent 库配置`);
  }

  const workspace = getWorkspace(row.workspace_id);
  if (!workspace) throw new Error(`未找到 workspace: ${row.workspace_id}`);

  // 密钥按实际使用的供应商解析（spec 2026-12-15 §5.4）：成员配置换到别的供应商时，
  // 为原供应商录的覆盖密钥不生效
  const llmApiKey = await resolveApiKey(instanceId, effectiveDef.modelProviderId);
  return buildSpawnOpts({
    instanceId,
    agentUserId: row.agent_user_id,
    workspaceId: row.workspace_id,
    workspaceDir: workspace.directoryPath,
    def: effectiveDef,
    llmApiKey,
    teamId,
  });
}
