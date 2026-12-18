// renderer/src/stores/agent.store.ts
//
// Agent 状态管理（v25 Task 11，spec §5）：
//   - definitions：agent 定义（v25 定义全局化，workspaceId 恒 null）
//   - members：当前 workspace 内的 agent 成员实例（WorkspaceAgentMember，
//     无 role/parent——v25 去编排；由 v1.3 assignments 更名）
//   - teams：当前 workspace 的团队（spec §3.2）；变更 action 成功后按
//     teamsWorkspaceId 自动 reload（单一真相源 = DB，不做本地 patch）
//   - builtinSuggestions：builtin YAML 的 platform 建议（UI 预填用）
//
// 「agent 在线」唯一权威源 = member.lastRunning（从 DB 同步）；
// startMember/stopMember 后 reload members 反映新状态。
//
// setDefaultAgent 在 workspace.store（Task 6 已实现）——单一入口防漂移。
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { useWorkspaceStore } from './workspace.store';
import type {
  AgentDefinition,
  AssignmentDeltas,
  BuiltinSuggestionMap,
  TeamCapabilities,
  TeamCapabilityType,
  Team,
  WorkspaceAgentMember,
  MemberModelRef,
} from '../ipc/types';

/** team:create 入参（与 types.d.ts team.create 对齐） */
export interface CreateTeamInput {
  name: string;
  iconEmoji?: string;
  memberInstanceIds: string[];
  leaderInstanceId: string;
}

interface AgentState {
  definitions: AgentDefinition[];
  members: WorkspaceAgentMember[];
  teams: Team[];
  /** 最近一次 loadTeams 的 workspaceId——team 变更 action 后按它自动刷新 */
  teamsWorkspaceId?: string;
  builtinSuggestions: BuiltinSuggestionMap;
  loading: boolean;
  error: string | null;

  loadDefinitions: (workspaceId?: string) => Promise<void>;
  loadMembers: (workspaceId: string) => Promise<void>;
  loadBuiltinSuggestions: () => Promise<void>;
  addMember: (
    workspaceId: string,
    defId: string,
    apiKeyOverride?: string,
  ) => Promise<WorkspaceAgentMember>;
  /** 移除成员；leader 守卫命中时返回 `{ ok: false, blockedTeams }`（UI 提示先转移/解散） */
  removeMember: (
    instanceId: string,
  ) => Promise<{ ok: true } | { ok: false; blockedTeams: string[] }>;
  deleteDefinition: (defId: string) => Promise<void>;
  updateMemberApiKey: (instanceId: string, apiKey: string | null) => Promise<void>;
  /**
   * 成员配置模型（2026-12-15 成员级模型配置，spec §7.1）：model 为 null = 恢复跟随定义。
   * 只落该成员的配置（不动定义）；成功后刷新成员清单——成员卡显示的生效模型来自清单。
   */
  setMemberModel: (instanceId: string, model: MemberModelRef | null) => Promise<void>;
  /** v1.6：读取某成员的能力 delta（Layer 3） */
  getMemberDeltas: (instanceId: string) => Promise<AssignmentDeltas>;
  /** v1.6：全量替换某成员的能力 delta（幂等） */
  setMemberDeltas: (instanceId: string, deltas: AssignmentDeltas) => Promise<void>;
  stopMember: (instanceId: string) => Promise<void>;
  startMember: (member: WorkspaceAgentMember, workspaceId: string) => Promise<void>;

  loadTeams: (workspaceId: string) => Promise<void>;
  createTeam: (workspaceId: string, input: CreateTeamInput) => Promise<Team>;
  renameTeam: (teamId: string, name: string, iconEmoji?: string) => Promise<void>;
  deleteTeam: (teamId: string) => Promise<void>;
  setLeader: (teamId: string, leaderInstanceId: string) => Promise<void>;
  addTeamMember: (teamId: string, instanceId: string) => Promise<void>;
  removeTeamMember: (teamId: string, instanceId: string) => Promise<void>;
  /** 团队附加能力（只在从该团队建立的会话里生效）：读取不缓存，随用随取 */
  listTeamCapabilities: (teamId: string) => Promise<TeamCapabilities>;
  addTeamCapability: (
    teamId: string,
    type: TeamCapabilityType,
    ref: string,
  ) => Promise<void>;
  removeTeamCapability: (
    teamId: string,
    type: TeamCapabilityType,
    ref: string,
  ) => Promise<void>;

  /**
   * 资源创建六工具 Task 8：订阅 resource:changed 推送——资源域写操作可能改变
   * agent 定义面（经工具创建/安装 agent），成员与团队视图据此重拉。幂等：
   * 模块级 flag 防重复订阅，订阅生命周期 = 应用进程。无活跃 workspace 时跳过
   * （members/teams 均 per-workspace，无 ws 可拉即空操作）。
   */
  initResourceChanged: () => void;

  reset: () => void;
}

/** resource:changed 是否已订阅（幂等防重复订阅——见 initResourceChanged） */
let agentResourceChangedSubscribed = false;

export const useAgentStore = create<AgentState>((set, get) => ({
  definitions: [],
  members: [],
  teams: [],
  builtinSuggestions: {},
  loading: false,
  error: null,

  loadDefinitions: async (workspaceId) => {
    set({ loading: true, error: null });
    try {
      const defs = await ipc.agent.list(workspaceId);
      set({ definitions: defs, loading: false });
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },

  loadMembers: async (workspaceId) => {
    set({ loading: true, error: null });
    try {
      const list = await ipc.agent.listMembers(workspaceId);
      set({ members: list, loading: false });
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },

  loadBuiltinSuggestions: async () => {
    try {
      const map = await ipc.agent.getBuiltinSuggestions();
      set({ builtinSuggestions: map });
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },

  addMember: async (workspaceId, defId, apiKeyOverride) => {
    set({ error: null });
    try {
      const member = await ipc.agent.addMember({
        workspaceId,
        agentDefinitionId: defId,
        apiKeyOverride,
      });
      set((state) => ({
        members: [...state.members, member],
      }));
      return member;
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  removeMember: async (instanceId) => {
    set({ error: null });
    try {
      const result = await ipc.agent.removeMember(instanceId);
      if (result.ok) {
        const wsId = get().members.find((m) => m.instanceId === instanceId)?.workspaceId;
        if (wsId) await get().loadMembers(wsId);
      }
      return result;
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  deleteDefinition: async (defId) => {
    set({ error: null });
    try {
      await ipc.agent.deleteDefinition(defId);
      set((state) => ({
        definitions: state.definitions.filter((d) => d.id !== defId),
      }));
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  updateMemberApiKey: async (instanceId, apiKey) => {
    set({ error: null });
    try {
      // 覆盖密钥绑定「成员 + 供应商」（2026-12-15 成员级模型配置，spec §5.4）：传该成员当前生效模型的
      // 供应商（定义与成员都没有模型 → null，主进程拒绝设置；清除不受影响）
      const providerId =
        get().members.find((m) => m.instanceId === instanceId)?.effectiveModel?.providerId ?? null;
      await ipc.agent.setMemberApiKeyOverride(instanceId, apiKey, providerId);
      const wsId = get().members.find((m) => m.instanceId === instanceId)?.workspaceId;
      if (wsId) await get().loadMembers(wsId);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  getMemberDeltas: async (instanceId) => {
    set({ error: null });
    try {
      return await ipc.agent.getMemberDeltas(instanceId);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  setMemberModel: async (instanceId, model) => {
    set({ error: null });
    try {
      await ipc.agent.setMemberModel({ instanceId, model });
      // 与 updateMemberApiKey 同款：IPC 成功后重拉成员清单（单一真相源 = DB，不做本地 patch）
      const wsId = get().members.find((m) => m.instanceId === instanceId)?.workspaceId;
      if (wsId) await get().loadMembers(wsId);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  setMemberDeltas: async (instanceId, deltas) => {
    set({ error: null });
    try {
      await ipc.agent.setMemberDeltas(instanceId, deltas);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  stopMember: async (instanceId) => {
    set({ error: null });
    try {
      await ipc.agent.stop(instanceId);
      const stopped = get().members.find((m) => m.instanceId === instanceId);
      if (stopped) {
        await get().loadMembers(stopped.workspaceId);
      }
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  startMember: async (member, workspaceId) => {
    set({ error: null });
    try {
      await ipc.agent.start({ member, workspaceId });
      await get().loadMembers(workspaceId);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  loadTeams: async (workspaceId) => {
    set({ error: null });
    try {
      const teams = await ipc.team.list(workspaceId);
      set({ teams, teamsWorkspaceId: workspaceId });
    } catch (err) {
      set({ error: (err as Error).message });
    }
  },

  createTeam: async (workspaceId, input) => {
    set({ error: null });
    try {
      const team = await ipc.team.create(workspaceId, input);
      if (get().teamsWorkspaceId === workspaceId) {
        await get().loadTeams(workspaceId);
      }
      return team;
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  renameTeam: async (teamId, name, iconEmoji) => {
    set({ error: null });
    try {
      await ipc.team.rename(teamId, name, iconEmoji);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  deleteTeam: async (teamId) => {
    set({ error: null });
    try {
      await ipc.team.delete(teamId);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  setLeader: async (teamId, leaderInstanceId) => {
    set({ error: null });
    try {
      await ipc.team.setLeader(teamId, leaderInstanceId);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  addTeamMember: async (teamId, instanceId) => {
    set({ error: null });
    try {
      await ipc.team.addMember(teamId, instanceId);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  removeTeamMember: async (teamId, instanceId) => {
    set({ error: null });
    try {
      await ipc.team.removeMember(teamId, instanceId);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  listTeamCapabilities: async (teamId) => {
    return ipc.team.listCapabilities(teamId);
  },

  addTeamCapability: async (teamId, type, ref) => {
    set({ error: null });
    try {
      await ipc.team.addCapability(teamId, type, ref);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  removeTeamCapability: async (teamId, type, ref) => {
    set({ error: null });
    try {
      await ipc.team.removeCapability(teamId, type, ref);
      await refreshTeams(get);
    } catch (err) {
      set({ error: (err as Error).message });
      throw err;
    }
  },

  initResourceChanged: () => {
    if (agentResourceChangedSubscribed) return;
    agentResourceChangedSubscribed = true;
    ipc.resource.onResourceChanged(() => {
      const wsId = useWorkspaceStore.getState().activeWorkspaceId;
      if (!wsId) return;
      void get().loadMembers(wsId);
      void get().loadTeams(wsId);
    });
  },

  reset: () =>
    set({
      definitions: [],
      members: [],
      teams: [],
      teamsWorkspaceId: undefined,
      builtinSuggestions: {},
      loading: false,
      error: null,
    }),
}));

/** team 变更后按最近一次 loadTeams 的 workspaceId 刷新（未加载过则跳过） */
async function refreshTeams(get: () => AgentState): Promise<void> {
  const wsId = get().teamsWorkspaceId;
  if (wsId) await get().loadTeams(wsId);
}
