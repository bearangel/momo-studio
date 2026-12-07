// electron/src/main/agent/availability-gates.ts
//
// 成员类入口的可用性闸（插件总闸覆盖插件智能体，设计 2026-12-05-plugin-master-switch-agents
// §3.3(b)「动作入口提前拒绝」）——两个断言的**唯一实现**。
//
// 为什么单独一个模块（整分支评审修复波，I-1）：这两个断言此前在界面入口（ipc.handlers.ts）与
// agent 工具入口（resource-ops.ts）各有一份逐字相同的实现——「无法加入」「不能加入团队或设为队长」
// 两句确认过的文案各有两份，循环与显示名回退也各写一遍，改一处漏一处。收敛到这里，两个调用方
// 从同一处导入。
// 为什么不放进 definition-availability.ts：那是零依赖叶子（只依赖 plugin/registry 与 storage/db，
// 设计 §3.1），而 agent-queries 要反过来从它取判定来映射成员行；团队闸要取成员的显示名
//（getMemberByInstanceId 在 agent-queries），放进去就成了 agent-queries → definition-availability →
// agent-queries 的加载期环。本模块依赖这两个叶子与类型文件，谁都不反向依赖它。
//
// 闸只设在这两类入口，不进服务层原语 addMember / createTeam / addTeamMember / setLeader（R3：
// 镜像落位 / 引导落库 / 预置团队直接调它们，必须原样复制配置）。
import { AgentUnavailableError, agentUnavailableReason, memberUnavailableReason } from './definition-availability';
import { getMemberByInstanceId } from './agent-queries';
import type { AgentDefinition } from './types';

/**
 * 加入工作空间入口的闸（agent:addMember / agent:assign / agent 工具 addMember；设计 §3.3(b)）：
 * 定义在该工作空间不可用（所属插件已停用）就抛「无法加入」那句——调用方把它排在模型兜底与
 * addMember 之前，半行都不写。
 */
export function assertDefJoinable(def: AgentDefinition, workspaceId: string): void {
  if (agentUnavailableReason(def.id, workspaceId) === null) return;
  throw new AgentUnavailableError(`所属插件在本工作空间已停用，无法加入：「${def.name}」`);
}

/**
 * 团队入口的闸（team:create / team:addMember / team:setLeader / agent 工具 createTeam）：成员与队长
 * 逐个判，遇到不可用的就抛团队那句——调用方把它排在建团 / 加成员 / 换队长之前，团队与成员关系零写入。
 * 显示名取成员行 JOIN 出来的定义名；取不到（成员行在、定义行却不在——外键下不会发生）时写「该智能体」。
 */
export function assertTeamEntrantsAvailable(instanceIds: readonly string[]): void {
  for (const instanceId of instanceIds) {
    if (memberUnavailableReason(instanceId) === null) continue;
    throw new AgentUnavailableError(
      `「${getMemberByInstanceId(instanceId)?.agentName ?? '该智能体'}」所属插件在本工作空间已停用，不能加入团队或设为队长`,
    );
  }
}
