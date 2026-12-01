// electron/src/main/agent/preset-team.ts
//
// 山海小队一键组建编排层（spec 2026-11-30-builtin-shanhai-team §7.2）。
//
// 背景：山海小队是预置通用协作团队（墨墨带队 + 驺吾 / 应龙 / 开明），存量用户与后建
// 工作空间经「组建山海小队」入口一步成型。团队名与图标是常量（不经 IPC 传参），
// 保预置身份与「同名即已存在」的幂等匹配稳定。
//
// 裁定（评审 2026-11-30）：「幂等不覆盖」由本编排层负责，preset.ts / agent:enablePreset
// 冻结不动——enablePresetDef 的 UPDATE 路径总是用入参覆盖既有模型绑定，这是既有
// 「重新启用 = 换绑」语义（资源库预启用换绑流程依赖），不能改。本层因此按成员状态
// 分派，绕开它：
//   | def 未启用              | enablePresetWithJoin（启用 + 加入；绑定取入参）
//   | def 已启用、成员不在 ws | 仅 addMember（绑定保持既有）
//   | def 已启用、成员已在 ws | 复用，零动作
// 墨墨（队长）适用同一规则。
//
// 校验先于写库（对齐 preset.ts「源头拒绝，不留半启用态」）：逐成员状态判定 + 未启用
// 成员的绑定预检（绑定在场 / 供应商存在 / 字段非空）全部完成后才开始写——缺一项整批
// 拒绝、零写入。执行期仍可能失败的理论路径只剩 YAML 缺失与 DB 错误；已落库的成员行
// 在重跑时按状态表自然复用，不产生重复成员 / 重复团队。
//
// 分工：DB 语义在此层可测；新建成员的 runtime 启动留在 IPC handler——返回值
// joinedInstanceIds 只含本次新加入 ws 的成员，IPC 层据此启动（与 agent:addMember /
// agent:enablePreset 同模式：子进程 spawn 属外部边界）。
import { logger } from '../logger';
import { getWorkspace, setDefaultAgent } from '../workspace/crud';
import { getAgentDefinition, listMembers } from './agent-queries';
import { addMember, generateAgentUserId } from './crud';
import { enablePresetWithJoin } from './preset';
import { getProvider } from './provider-crud';
import { createTeam, listTeams } from './team';
import type { AgentDefinition, Team, WorkspaceAgentMember } from './types';

/** 团队名：建团幂等判定按此字符串匹配（spec §11：用户改名后一键入口会再建一支，已接受） */
export const SHANHAI_TEAM_NAME = '山海小队';
export const SHANHAI_TEAM_ICON = '⛰️';
/** 阵容 slug（墨墨在前）；def id 规约 builtin-<slug>（preset.ts 确定性命名） */
export const SHANHAI_MEMBER_SLUGS = ['general-assistant', 'zouwu', 'yinglong', 'kaiming'] as const;
/** 队长 slug：墨墨；同时是「工作空间无默认 agent 时」的默认 agent 人选 */
export const SHANHAI_LEADER_SLUG = 'general-assistant';

export interface PresetTeamBinding {
  slug: string; // SHANHAI_MEMBER_SLUGS 之一
  modelProviderId: string; // 仅 def 未启用时消费
  modelName: string;
}

export interface EnablePresetTeamResult {
  team: Team; // agent/types.ts 的 Team
  created: boolean; // false = 同名团队已存在
  warnings: string[];
  joinedInstanceIds: string[]; // 本次新加入 ws 的成员（IPC 层据此启动 runtime）
}

/** 同名团队已存在时的固定 warning（spec §7.2 文案） */
const TEAM_EXISTS_WARNING = `${SHANHAI_TEAM_NAME}已存在，未重复创建`;

function builtinDefId(slug: string): string {
  return `builtin-${slug}`;
}

/** 单成员按状态表判定所需的现场：def 行 + 该 ws 的成员行（任一可缺） */
interface MemberState {
  def: AgentDefinition | null;
  member: WorkspaceAgentMember | null;
}

function resolveMemberState(slug: string, members: WorkspaceAgentMember[]): MemberState {
  const def = getAgentDefinition(builtinDefId(slug));
  return {
    def,
    member: def ? (members.find((m) => m.agentDefinitionId === def.id) ?? null) : null,
  };
}

function missingBindingError(slug: string): Error {
  return new Error(
    `山海小队成员缺少模型绑定: ${slug}（未启用的成员须提供 modelProviderId 与 modelName）`,
  );
}

/**
 * 未启用成员的绑定预检——与 enablePresetDef 的源头校验同文案，但先于任何写入
 * （enablePresetDef 自身的校验仍在，纵深防御）。
 */
function assertBindingUsable(slug: string, binding: PresetTeamBinding | undefined): void {
  if (!binding) throw missingBindingError(slug);
  const providerId = binding.modelProviderId.trim();
  const modelName = binding.modelName.trim();
  if (!providerId) throw new Error('modelProviderId 不能为空');
  if (!modelName) throw new Error('modelName 不能为空');
  if (!getProvider(providerId)) {
    throw new Error(`供应商不存在: ${providerId}（可能已被删除，请刷新供应商列表）`);
  }
}

/**
 * 一键组建山海小队（DB 层；不启动 runtime）。
 * - 同名团队已存在：原样返回该团队 + warning，created=false，不动其成员集
 * - 否则按状态表逐成员处置 → 工作空间无默认 agent 时把墨墨设默认 → createTeam
 * - 失败上抛（预检阶段的绑定 / 供应商错误零写入；执行期已落库的成员不回滚，重试安全）
 */
export async function enablePresetTeam(
  workspaceId: string,
  bindings: PresetTeamBinding[],
): Promise<EnablePresetTeamResult> {
  // 1. 工作空间校验 + 同名团队幂等
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未找到 workspace: ${workspaceId}`);
  const existingTeam = listTeams(workspaceId).find((t) => t.name === SHANHAI_TEAM_NAME);
  if (existingTeam) {
    return {
      team: existingTeam,
      created: false,
      warnings: [TEAM_EXISTS_WARNING],
      joinedInstanceIds: [],
    };
  }

  // 2. 预检（只读）：未启用成员逐个确认绑定在场且可用；已启用的成员绑定不消费、不校验
  const bindingBySlug = new Map<string, PresetTeamBinding>();
  for (const binding of bindings) bindingBySlug.set(binding.slug, binding);
  const snapshot = listMembers(workspaceId);
  for (const slug of SHANHAI_MEMBER_SLUGS) {
    const { def } = resolveMemberState(slug, snapshot);
    if (def) continue;
    assertBindingUsable(slug, bindingBySlug.get(slug));
  }

  // 3. 逐成员分派（每个成员在动作前重新判定现场——前面成员的 await 可能让出事件循环）
  const joinedInstanceIds: string[] = [];
  const roster: WorkspaceAgentMember[] = [];
  for (const slug of SHANHAI_MEMBER_SLUGS) {
    const { def, member } = resolveMemberState(slug, listMembers(workspaceId));
    if (!def) {
      // def 未启用：启用 + 加入（绑定取入参）；启用链自身的校验仍是源头
      const binding = bindingBySlug.get(slug);
      if (!binding) throw missingBindingError(slug);
      const outcome = await enablePresetWithJoin({
        slug,
        modelProviderId: binding.modelProviderId,
        modelName: binding.modelName,
        joinWorkspaceId: workspaceId,
        setAsDefault: false,
      });
      if (!outcome.member) {
        // 带 joinWorkspaceId 时 member 恒非空——为空即契约漂移，不静默吞
        throw new Error(`预设 ${slug} 启用后未加入 workspace ${workspaceId}（契约漂移）`);
      }
      roster.push(outcome.member);
      if (outcome.joinedNow) joinedInstanceIds.push(outcome.member.instanceId);
      continue;
    }
    if (member) {
      // def 已启用、成员已在 ws：复用，零动作
      roster.push(member);
      continue;
    }
    // def 已启用、成员不在 ws：仅加入，绑定保持既有（镜像 preset.ts 自己的 addMember 用法）
    const added = await addMember(workspaceId, def.id, generateAgentUserId(def.slug));
    roster.push(added);
    joinedInstanceIds.push(added.instanceId);
  }

  // 4. 工作空间无默认 agent 时把墨墨成员设默认（已有默认不覆盖）
  const leader = roster.find((m) => m.agentDefinitionId === builtinDefId(SHANHAI_LEADER_SLUG));
  if (!leader) throw new Error(`阵容缺少队长 ${SHANHAI_LEADER_SLUG}（SHANHAI_MEMBER_SLUGS 漂移）`);
  const current = getWorkspace(workspaceId);
  if (!current) throw new Error(`未找到 workspace: ${workspaceId}`);
  if (!current.defaultAgentInstanceId) {
    setDefaultAgent(workspaceId, leader.instanceId);
  }

  // 5. 建团（单事务；成员 = 全部四名预置成员，leader = 墨墨）
  const team = createTeam(
    workspaceId,
    SHANHAI_TEAM_NAME,
    SHANHAI_TEAM_ICON,
    roster.map((m) => m.instanceId),
    leader.instanceId,
  );
  logger.info('山海小队已组建', {
    workspaceId,
    teamId: team.id,
    memberCount: roster.length,
    joinedCount: joinedInstanceIds.length,
  });
  return { team, created: true, warnings: [], joinedInstanceIds };
}
