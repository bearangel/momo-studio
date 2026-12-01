// electron/src/main/agent/preset-team.ts
//
// 预置团队组建编排层（spec 2026-11-30-builtin-shanhai-team §7.2）。
//
// 背景：预置团队以「启动自动预置」就位（preset-team-bootstrap.ts——不加任何创建入口，
// renderer 团队面零改动）。本层只管 DB 编排，阵容以 TeamRoster 数据传入：团队名 / 图标 /
// 成员 slug / 队长 slug 不再是常量——山海小队只是 SHANHAI_ROSTER 这一份阵容；未来插件
// 递送预置团队 = manifest 解析 + 启停生命周期 + 调同一原语，纯增量（2026-12-01 泛化）。
// 团队名是幂等匹配键（「同名即已存在」），阵容一经发布不应改名。
//
// 裁定（评审 2026-11-30）：「幂等不覆盖」由本编排层负责，preset.ts / agent:enablePreset
// 冻结不动——enablePresetDef 的 UPDATE 路径总是用入参覆盖既有模型绑定，这是既有
// 「重新启用 = 换绑」语义（资源库预启用换绑流程依赖），不能改。本层因此按成员状态
// 分派，绕开它：
//   | def 未启用              | enablePresetWithJoin（启用 + 加入；绑定取入参）
//   | def 已启用、成员不在 ws | 仅 addMember（绑定保持既有）
//   | def 已启用、成员已在 ws | 复用，零动作
// 队长适用同一规则。
//
// 校验先于写库（对齐 preset.ts「源头拒绝，不留半启用态」）：阵容形状 + 逐成员状态判定 +
// 未启用成员的绑定预检（绑定在场 / 供应商存在 / 字段非空）全部完成后才开始写——缺一项
// 整批拒绝、零写入。执行期仍可能失败的理论路径只剩 YAML 缺失与 DB 错误；已落库的成员行
// 在重跑时按状态表自然复用，不产生重复成员 / 重复团队。
//
// 分工：本层纯 DB、不启动 runtime——成员按 addMember 的平台标准在线语义加入（与用户自建
// 团队的成员同待遇），运行时不在本层拉起：启动序列稍后的 initTaskDrivenRuntime 按在线恢复，
// 引导后补跑的新成员则于首条消息派发时由 RouterService 按需拉起（全文见
// preset-team-bootstrap.ts 头注「不预启动 runtime」段）。返回值 joinedInstanceIds 如实回报本次
// 新落 ws 的成员，供调用方按需消费。失败上抛：调用方（bootstrap）自己记 warn、不置一次性 flag。
import { logger } from '../logger';
import { getWorkspace, setDefaultAgent } from '../workspace/crud';
import { getAgentDefinition, listMembers } from './agent-queries';
import { addMember, generateAgentUserId } from './crud';
import { enablePresetWithJoin } from './preset';
import { getProvider } from './provider-crud';
import { createTeam, listTeams } from './team';
import type { AgentDefinition, Team, WorkspaceAgentMember } from './types';

/**
 * 预置团队阵容（数据化）：组建所需的全部身份信息。
 * memberSlugs 的 def id 规约 builtin-<slug>（preset.ts 确定性命名）。
 */
export interface TeamRoster {
  /** 团队名：建团幂等判定按此字符串匹配（spec §11：用户改名后启动预置不再复活，已接受） */
  name: string;
  iconEmoji: string;
  /** 阵容 slug 名单（队长在前） */
  memberSlugs: readonly string[];
  /** 队长 slug；同时是「工作空间无默认 agent 时」的默认 agent 人选 */
  leaderSlug: string;
}

/** 山海小队阵容：墨墨带队 + 驺吾 / 应龙 / 开明 */
export const SHANHAI_ROSTER: TeamRoster = {
  name: '山海小队',
  iconEmoji: '⛰️',
  memberSlugs: ['general-assistant', 'zouwu', 'yinglong', 'kaiming'],
  leaderSlug: 'general-assistant',
};

export interface PresetTeamBinding {
  slug: string; // roster.memberSlugs 之一
  modelProviderId: string; // 仅 def 未启用时消费
  modelName: string;
}

export interface EnablePresetTeamResult {
  team: Team; // agent/types.ts 的 Team
  created: boolean; // false = 同名团队已存在
  warnings: string[];
  joinedInstanceIds: string[]; // 本次新加入 ws 的成员
}

/** 单成员按状态表判定所需的现场：def 行 + 该 ws 的成员行（任一可缺） */
interface MemberState {
  def: AgentDefinition | null;
  member: WorkspaceAgentMember | null;
}

function builtinDefId(slug: string): string {
  return `builtin-${slug}`;
}

/** 同名团队已存在时的固定 warning（spec §7.2 文案，团队名取阵容） */
function teamExistsWarning(roster: TeamRoster): string {
  return `${roster.name}已存在，未重复创建`;
}

/**
 * 阵容形状校验——先于任何写入。队长不在名单内 / 名单不足两人等坏阵容若放到执行期才
 * 暴露，成员已逐个启用加入、建团前才失败，留下「成员在、团队无」的半启用态；这里把
 * 下游 createTeam 的建团约束（名非空 / 至少 leader + 1 名成员 / leader ∈ 成员集）前移。
 */
function assertRosterShape(roster: TeamRoster): void {
  if (!roster.name.trim()) throw new Error('预置团队阵容名称不能为空');
  if (roster.memberSlugs.length < 2) {
    throw new Error(`预置团队阵容名单至少 2 人（队长 + 至少 1 名成员）: ${roster.name}`);
  }
  if (!roster.memberSlugs.includes(roster.leaderSlug)) {
    throw new Error(`预置团队阵容缺少队长 ${roster.leaderSlug}（leaderSlug 不在 memberSlugs 内）: ${roster.name}`);
  }
}

function resolveMemberState(slug: string, members: WorkspaceAgentMember[]): MemberState {
  const def = getAgentDefinition(builtinDefId(slug));
  return {
    def,
    member: def ? (members.find((m) => m.agentDefinitionId === def.id) ?? null) : null,
  };
}

function missingBindingError(roster: TeamRoster, slug: string): Error {
  return new Error(
    `${roster.name}成员缺少模型绑定: ${slug}（未启用的成员须提供 modelProviderId 与 modelName）`,
  );
}

/**
 * 未启用成员的绑定预检——与 enablePresetDef 的源头校验同文案，但先于任何写入
 * （enablePresetDef 自身的校验仍在，纵深防御）。
 */
function assertBindingUsable(roster: TeamRoster, slug: string, binding: PresetTeamBinding | undefined): void {
  if (!binding) throw missingBindingError(roster, slug);
  const providerId = binding.modelProviderId.trim();
  const modelName = binding.modelName.trim();
  if (!providerId) throw new Error('modelProviderId 不能为空');
  if (!modelName) throw new Error('modelName 不能为空');
  if (!getProvider(providerId)) {
    throw new Error(`供应商不存在: ${providerId}（可能已被删除，请刷新供应商列表）`);
  }
}

/**
 * 按阵容组建预置团队（DB 层；不启动 runtime）。
 * - 同名团队已存在：原样返回该团队 + warning，created=false，不动其成员集
 * - 否则按状态表逐成员处置 → 工作空间无默认 agent 时把队长设默认 → createTeam
 * - 失败上抛（预检阶段的阵容 / 绑定 / 供应商错误零写入；执行期已落库的成员不回滚，重试安全）
 */
export async function assemblePresetTeam(
  workspaceId: string,
  roster: TeamRoster,
  bindings: PresetTeamBinding[],
): Promise<EnablePresetTeamResult> {
  // 0. 阵容形状（先于一切读写）
  assertRosterShape(roster);

  // 1. 工作空间校验 + 同名团队幂等
  const workspace = getWorkspace(workspaceId);
  if (!workspace) throw new Error(`未找到 workspace: ${workspaceId}`);
  const existingTeam = listTeams(workspaceId).find((t) => t.name === roster.name);
  if (existingTeam) {
    return {
      team: existingTeam,
      created: false,
      warnings: [teamExistsWarning(roster)],
      joinedInstanceIds: [],
    };
  }

  // 2. 预检（只读）：未启用成员逐个确认绑定在场且可用；已启用的成员绑定不消费、不校验
  const bindingBySlug = new Map<string, PresetTeamBinding>();
  for (const binding of bindings) bindingBySlug.set(binding.slug, binding);
  const snapshot = listMembers(workspaceId);
  for (const slug of roster.memberSlugs) {
    const { def } = resolveMemberState(slug, snapshot);
    if (def) continue;
    assertBindingUsable(roster, slug, bindingBySlug.get(slug));
  }

  // 3. 逐成员分派（每个成员在动作前重新判定现场——前面成员的 await 可能让出事件循环）
  const joinedInstanceIds: string[] = [];
  const members: WorkspaceAgentMember[] = [];
  for (const slug of roster.memberSlugs) {
    const { def, member } = resolveMemberState(slug, listMembers(workspaceId));
    if (!def) {
      // def 未启用：启用 + 加入（绑定取入参）；启用链自身的校验仍是源头
      const binding = bindingBySlug.get(slug);
      if (!binding) throw missingBindingError(roster, slug);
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
      members.push(outcome.member);
      if (outcome.joinedNow) joinedInstanceIds.push(outcome.member.instanceId);
      continue;
    }
    if (member) {
      // def 已启用、成员已在 ws：复用，零动作
      members.push(member);
      continue;
    }
    // def 已启用、成员不在 ws：仅加入，绑定保持既有（镜像 preset.ts 自己的 addMember 用法）
    const added = await addMember(workspaceId, def.id, generateAgentUserId(def.slug));
    members.push(added);
    joinedInstanceIds.push(added.instanceId);
  }

  // 4. 工作空间无默认 agent 时把队长成员设默认（已有默认不覆盖）
  const leaderDefId = builtinDefId(roster.leaderSlug);
  const leader = members.find((m) => m.agentDefinitionId === leaderDefId);
  if (!leader) throw new Error(`阵容缺少队长 ${roster.leaderSlug}（memberSlugs 与 leaderSlug 漂移）`);
  const current = getWorkspace(workspaceId);
  if (!current) throw new Error(`未找到 workspace: ${workspaceId}`);
  if (!current.defaultAgentInstanceId) {
    setDefaultAgent(workspaceId, leader.instanceId);
  }

  // 5. 建团（单事务；成员 = 全部阵容成员，leader = 队长）
  const team = createTeam(
    workspaceId,
    roster.name,
    roster.iconEmoji,
    members.map((m) => m.instanceId),
    leader.instanceId,
  );
  logger.info('预置团队已组建', {
    name: roster.name,
    workspaceId,
    teamId: team.id,
    memberCount: members.length,
    joinedCount: joinedInstanceIds.length,
  });
  return { team, created: true, warnings: [], joinedInstanceIds };
}
