// electron/src/main/agent/ipc.handlers.ts
//
// Agent / 团队相关的 IPC handler 注册入口（v25 Task 6 通道面，spec §5）。
//
// 暴露给渲染进程的能力：
//   - agent:addMember —— 成员加入 + 启动（v25：无 role/parent）
//   - agent:createFromYaml / list / assign —— 低层
//   - agent:createCustom / updateDefinition / deleteDefinition —— def 管理
//   - agent:listMembers / removeMember / setMemberApiKeyOverride —— 成员制（原 assignment 系列平移）
//   - agent:getMemberDeltas / setMemberDeltas —— Layer 3 能力 delta
//   - agent:getEffectiveCapabilities —— 成员生效能力批量查询（与 spawn 同源合并，spec 2026-10-22 §6.1）
//   - agent:start / stop / isRunning / getBuiltinSuggestions
//   - team:list/create/rename/delete/setLeader/addMember/removeMember —— 团队（spec §4.2）
//
// v25（spec 2026-08-31）：去编排——角色指派/改角色通道随 role/parent 概念
// 退役删除；assignment 字样通道统一更名 member。
//
// v2（Task 10）：分配流程去 Matrix——本地身份生成（generateAgentUserId），
// agent:start 无 token。
import { ipcMain } from 'electron';
import { logger } from '../logger';
import { parseAgentManifest } from './manifest-parser';
import {
  saveAgentDefinition,
  listAgentDefinitions,
  getAgentDefinition,
  addMember,
  generateAgentUserId,
  listMembers,
  removeMember,
  type RemoveMemberResult,
  updateAssignmentApiKey as crudUpdateAssignmentApiKey,
  deleteDefinition as crudDeleteDefinition,
  disablePreset as crudDisablePreset,
  getDefinitionImpact,
  updateAgentDefinition,
  createCustomDef,
  listReconfigurableInstanceIdsByDefinition,
  reconfigureInstanceRuntimes,
  reconfigureRunningInstancesByDefinition,
} from './crud';
import {
  createTeam,
  renameTeam,
  setLeader,
  addTeamMember,
  removeTeamMember,
  deleteTeam,
  listTeams,
} from './team';
import {
  addTeamCapability,
  listTeamCapabilities,
  removeTeamCapability,
  type TeamCapabilityType,
} from './team-capabilities';
import { getWorkspace } from '../workspace/crud';
import { getGlobalSettings } from '../settings/crud';
import { getProvider } from './provider-crud';
import { deleteSecret } from '../storage/keychain';
import { isAgentRunning } from './runtime-status';
import {
  startAgentRuntime,
  stopAgentRuntime,
  liveScopesOfTeam,
  reconfigureTeamRuntime,
  reconfigureMemberRuntime,
} from './runtime-registry';
import { buildSpawnOpts, resolveApiKey } from './spawn-helpers';
// 成员配置模型（spec 2026-12-15-member-session-model-override §5.3 #3）：agent:start 按成员生效模型拉起
import { applyMemberModel, readMemberModelOverride } from './member-model';
// 成员配置模型的写入（同 spec §7.1）：agent:setMemberModel 只落成员行三列
import { writeMemberModelOverride } from './member-model-store';
// 成员行点查（listMembers 等仍从 ./crud 的再导出取；这个不在再导出面上）
import { getMemberByInstanceId } from './agent-queries';
import { getBuiltinSuggestionsMap } from './builtin';
import { enablePresetWithJoin, type EnablePresetWithJoinInput } from './preset';
// 预置团队运行期就绪触发（设计 2026-12-25-preset-team-auto-provision）：手动启用预置新加入成员后
// 就绪即补位——永不上抛，引导 pending / 无绑定来源由入口自己跳过
import { ensureShanhaiTeamWhenReady } from './preset-team-bootstrap';
import { broadcastRuntimeChanged, broadcastSessionListChanged } from '../im/session-service';
import {
  getAssignmentDeltas,
  setAssignmentDeltas,
  type AssignmentDeltas,
} from './assignment-capabilities';
import { getEffectiveCapabilities } from './effective-capabilities';
import { toolCatalogPayload } from './tools/catalog';
// 插件总闸的入口拒绝（2026-12-05 插件总闸覆盖插件智能体）：启动入口的闸直接用叶子模块的
// assertAgentDefAvailable；加入工作空间 / 团队入口的两个闸（唯一实现）在 availability-gates
import { assertAgentDefAvailable } from './definition-availability';
import { assertDefJoinable, assertTeamEntrantsAvailable } from './availability-gates';
import type { MemberModelRef, WorkspaceAgentMember } from './types';
import type { ThinkingConfig } from '../llm/provider-presets';

/** agent:addMember 入参（v25 spec §5：AddMemberInput；无 role/parent；同 ws 同 def 重复加入由 UNIQUE 约束报错） */
export interface AddMemberInput {
  workspaceId: string;
  agentDefinitionId: string;
  /** 可选；非空 = 写 keychain override；空 = 用供应商 key */
  apiKeyOverride?: string;
}

/** agent:setMemberModel 入参（spec 2026-12-15-member-session-model-override §7.1）。IPC 载荷不可信——形状先验见 normalizeSetMemberModelInput */
export interface SetMemberModelInput {
  instanceId: string;
  /** 成员配置的模型；null = 恢复跟随定义 */
  model: MemberModelRef | null;
}

/**
 * agent:setMemberModel 入参的形状先验（IPC 载荷不可信）：非法即抛人话错误、零写入。
 * 归一：model.thinkingJson 缺省（键不在）= null（跟随模型级）。思维配置的形状不在这里判——
 * 写入模块 member-model-store 是唯一校验点（所有写入方共用）。
 */
function normalizeSetMemberModelInput(input: unknown): SetMemberModelInput {
  const bad = (why: string): string => `入参格式不正确（应为 { instanceId, model }）：${why}`;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(bad('不是对象'));
  }
  const o = input as Record<string, unknown>;
  if (typeof o.instanceId !== 'string' || !o.instanceId) {
    throw new Error(bad('instanceId 须为非空字符串'));
  }
  const instanceId: string = o.instanceId;
  if (!('model' in o)) throw new Error(bad('缺 model（null = 恢复跟随定义）'));
  if (o.model === null) return { instanceId, model: null };
  const m = o.model;
  if (typeof m !== 'object' || m === null || Array.isArray(m)) {
    throw new Error('model 须为 { providerId, modelName, thinkingJson } 对象或 null');
  }
  const mm = m as Record<string, unknown>;
  if (typeof mm.providerId !== 'string' || !mm.providerId) {
    throw new Error(bad('model.providerId 须为非空字符串'));
  }
  if (typeof mm.modelName !== 'string' || !mm.modelName) {
    throw new Error(bad('model.modelName 须为非空字符串'));
  }
  const providerId: string = mm.providerId;
  const modelName: string = mm.modelName;
  // 思维配置的形状不在这里判——写入模块 member-model-store 是唯一校验点（所有写入方共用）
  const thinkingJson: unknown = mm.thinkingJson ?? null;
  return {
    instanceId,
    model: { providerId, modelName, thinkingJson: thinkingJson as MemberModelRef['thinkingJson'] },
  };
}

/**
 * 移除 agent 成员（v25 spec §4.1）：
 *  1. removeMember 内 leader 守卫 + 事务删除——blocked 时直接返回，零副作用
 *  2. 已删行后收尾：销毁 runtime（内存态；DB last_running 写已无行，天然 no-op）+
 *     清 keychain override（session_members/team_members 由 FK CASCADE 清理）
 * 返回结构化结果供 renderer 提示 blocked 原因。
 */
export async function removeAgentMember(instanceId: string): Promise<RemoveMemberResult> {
  const result = removeMember(instanceId);
  if (!result.ok) {
    return result;
  }
  // 用户动作：成员移除（AL-R21 触发源）——成员级停止（全部作用域）
  await stopAgentRuntime({ kind: 'member', instanceId }, { by: 'user', cause: '成员移除' });
  await deleteSecret(`agent.${instanceId}.api_key_override`).catch(() => {});
  logger.info('Agent 成员已移除', { instanceId });
  return result;
}

/**
 * 模板兜底回写之后的收尾（验收缺陷修复波，设计 2026-12-15-member-session-model-override 附录 C
 * R-P14）：定义被回写了模型 → 对该定义的**全部在线实例**池内重配置（fire-and-forget；与定义编辑
 * 路径 `agent:updateDefinition` 同一个入口，不排除任何实例）。
 *
 * 为什么现在需要：没配模型的定义此前不可能有在线运行时，「回写不重配置」无伤大雅。未配置成员可以
 * 靠会话临时模型被拉起（拉起链会话感知）之后，这样的池底座是临时模型——兜底回写让定义有了模型，
 * 池却不换底座：该会话的临时模型一清，回合解析到的是定义上刚补的模型（不按轮下发），子进程实际
 * 用的仍是底座上的临时模型。
 *
 * 失败只留痕（与 agent:setMemberModel 对 reconfigureMemberRuntime 的处理同款）：定义已写入、
 * handler 不报错不回滚——旧代际继续服务，下一次变更 / 下一次拉起自愈。
 */
function reconfigureDefinitionAfterTemplateFallback(defId: string): void {
  void reconfigureRunningInstancesByDefinition(defId)
    .then(({ failedScopes }) => {
      if (failedScopes.length === 0) return;
      logger.warn('模板兜底回写后的重配置部分失败（定义已写入，受影响的在线成员下一回合可能仍用旧底座）', {
        defId,
        failedScopeCount: failedScopes.length,
        failedScopes: failedScopes.slice(0, 3),
      });
    })
    .catch((err: unknown) =>
      logger.warn('模板兜底回写后的重配置失败（定义已写入）', {
        defId,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
}

/*
 * 加入工作空间 / 团队入口的闸（设计 2026-12-05-plugin-master-switch-agents §3.3(b)）：
 * assertDefJoinable（「无法加入」那句，agent:addMember / agent:assign）与 assertTeamEntrantsAvailable
 * （「不能加入团队或设为队长」那句，team:create / team:addMember / team:setLeader）的实现在
 * availability-gates.ts（唯一实现，agent 工具入口 resource-ops.ts 从同一处导入）。闸只设在这些
 * 入口，不进服务层原语 addMember / createTeam 等（R3：镜像落位 / 引导落库 / 预置团队直接调它们，
 * 必须原样复制配置）。
 */

/** 注册全部 agent: / team: 命名空间的 IPC handler。在 app ready 后由 registerIpcHandlers 统一调用。 */
export function registerAgentHandlers(): void {
  // 成员加入 workspace：本地身份生成 + 启动 runtime（v25：无 role/parent/自动入团）
  ipcMain.handle(
    'agent:addMember',
    async (_evt, input: AddMemberInput) => {
      const { workspaceId, agentDefinitionId, apiKeyOverride } = input;

      const def = getAgentDefinition(agentDefinitionId);
      if (!def) throw new Error(`未找到 agent 定义: ${agentDefinitionId}`);
      // 插件总闸的入口拒绝：必须在这里拦——往下走先改写模型绑定、再写成员行，才轮到拉起总闸
      assertDefJoinable(def, workspaceId);
      // 拉起用的定义。成员刚建立、必然还没有成员配置，所以它就是「有效定义」——不另走
      // applyMemberModel（buildSpawnOpts 要的是有效定义；直接传定义只适用于刚建立的成员）
      let effectiveDef = def;
      // 插件 agent（yaml 预配模型非宿主 provider，注册落 null）：消费全局默认模型兜底并回写
      // 定义——「设置 → 默认模型」已配即可直接添加（装即用；与 createCustomDef P3 语义对齐）
      if (!def.modelProviderId) {
        const ref = getGlobalSettings().defaultChatModel;
        if (ref && getProvider(ref.providerId)) {
          updateAgentDefinition({ id: def.id, modelProviderId: ref.providerId, modelName: ref.modelId });
          // 回写值并入拉起用的定义：手上的 def 是回写前读的（modelProviderId 仍为空），拿它去
          // buildSpawnOpts 必抛「未配置 modelProviderId」——成员行此时已经插入，用户得再点一次
          // 启动才成功
          effectiveDef = { ...def, modelProviderId: ref.providerId, modelName: ref.modelId };
          logger.info('addMember 消费 defaultChatModel 兜底（插件/预配 agent）', {
            defId: def.id, providerId: ref.providerId, modelId: ref.modelId,
          });
          // 回写等于「定义被改了」→ 重配置该定义的全部在线实例（见 reconfigureDefinitionAfterTemplateFallback）。
          // 发起在插成员行之前：候选清单在调用那一刻同步取定，新成员此刻还不存在——既不跟自己随后的
          // 拉起抢同一个作用域键，也不会被重复重配置一遍（它的底座本来就是回写值）
          reconfigureDefinitionAfterTemplateFallback(def.id);
          // 回写也等于「跟随该定义的成员生效模型变了」→ 让界面重拉会话列表与激活会话的成员
          //（与 agent:setMemberModel 同一条通道，评审 Minor 1 / 裁定 47）：头部的模型芯片与成员面板
          // 第二行读的是会话成员清单，不广播就停在「未配置」直到切会话 / 打开浮层 / 来系统行
          broadcastSessionListChanged();
        } else {
          throw new Error(
            `agent 定义「${def.name}」未配置模型——请在「设置 → 默认模型」设置后重试，或先编辑该 agent 选择供应商`,
          );
        }
      }

      const workspace = getWorkspace(workspaceId);
      if (!workspace) throw new Error(`未找到 workspace: ${workspaceId}`);

      // v2（Task 10）：本地身份生成，取代 bot 注册 + 房间邀请；
      // apiKeyOverride 一并由 addMember 落 keychain + DB 标志
      const member = await addMember(
        workspaceId, agentDefinitionId, generateAgentUserId(def.slug), apiKeyOverride,
      );

      // 密钥按 effectiveDef 的供应商解析；后面的兜底链与回写值是同一个供应商（类型上仍可能为 null）
      const apiKey = await resolveApiKey(
        member.instanceId,
        effectiveDef.modelProviderId ?? getGlobalSettings().defaultChatModel?.providerId ?? '',
      );
      await startAgentRuntime(
        await buildSpawnOpts({
          instanceId: member.instanceId,
          agentUserId: member.agentUserId,
          workspaceId,
          workspaceDir: workspace.directoryPath,
          def: effectiveDef,
          llmApiKey: apiKey,
        }),
      );

      logger.info('Agent 已加入 workspace 并启动', {
        slug: def.slug, workspaceId, instanceId: member.instanceId,
      });

      return member;
    },
  );

  // 预设 agent 按需启用（spec 2026-09-22）：def 入库 + 模型写入 +（可选）加入并启动。
  // DB 语义在 preset.ts（可测）；此处仅补 runtime 启动（与 agent:addMember 同模式）。
  ipcMain.handle('agent:enablePreset', async (_evt, input: EnablePresetWithJoinInput) => {
    const outcome = await enablePresetWithJoin(input);
    if (outcome.joinedNow && outcome.member && input.joinWorkspaceId) {
      const workspace = getWorkspace(input.joinWorkspaceId);
      if (!workspace) throw new Error(`未找到 workspace: ${input.joinWorkspaceId}`);
      const providerId = outcome.def.modelProviderId;
      // 硬守卫：enablePresetDef 已校验 providerId 非空且供应商存在（throw 路径），
      // 此处若未配置 modelProviderId 即为契约漂移，禁止静默吞状态让用户拿到一个
      // 看似启用但成员永远无法启动的僵尸成员。
      if (!providerId) {
        throw new Error(`agent 定义「${outcome.def.name}」未配置 modelProviderId，请先到 Agent 库配置`);
      }
      const apiKey = await resolveApiKey(outcome.member.instanceId, providerId);
      await startAgentRuntime(
        await buildSpawnOpts({
          instanceId: outcome.member.instanceId,
          agentUserId: outcome.member.agentUserId,
          workspaceId: input.joinWorkspaceId,
          workspaceDir: workspace.directoryPath,
          def: outcome.def,
          llmApiKey: apiKey,
        }),
      );
    }
    // 手动启用预置作为模型来源的兜底触发（设计 §「触发点」6）：仅本次新加入成员时触发；
    // 已加入（joinedNow=false）不触发。入口永不上抛，补位失败不影响启用应答
    if (outcome.joinedNow && input.joinWorkspaceId) {
      await ensureShanhaiTeamWhenReady(input.joinWorkspaceId, 'preset-enabled');
    }
    logger.info('预设 agent 已启用', {
      slug: input.slug,
      joinedNow: outcome.joinedNow,
      instanceId: outcome.member?.instanceId,
    });
    return { def: outcome.def, member: outcome.member };
  });

  // 从 YAML 创建 agent 定义。v1.3：不再做 parentAgentId slug→UUID 解析
  //（角色/父子关系已移到 assignment 级，def 不再存这些字段）
  ipcMain.handle('agent:createFromYaml', async (_evt, yamlContent: string) => {
    const def = parseAgentManifest(yamlContent);
    saveAgentDefinition(def);
    logger.info('Agent 定义已创建（来自 YAML）', { slug: def.slug });
    return def;
  });

  // 创建自定义 agent 定义（v1.3：scope + modelProviderId + modelName；v1.6：可选 defaultTools/Mcps/Skills）
  ipcMain.handle(
    'agent:createCustom',
    async (_evt, input: {
      name: string;
      slug: string;
      description?: string;
      systemPrompt: string;
      iconEmoji?: string;
      scope: 'global' | 'workspace';
      modelProviderId: string;
      modelName: string;
      /** v1.6：可选 workspaceId（scope='workspace' 时必传，调用方负责）；缺省 = null */
      workspaceId?: string;
      /** v1.6：可选默认工具集，缺省由 createCustomDef 走 SAFE_MINIMUM_TOOLS */
      defaultTools?: Array<{ kind: 'builtin'; ref: string }>;
      defaultMcps?: Array<{ kind: 'mcp'; ref: string; versionRange?: string }>;
      defaultSkills?: Array<{ kind: 'skill'; ref: string; versionRange?: string }>;
      /** v31：agent 级思维模式覆盖；缺省/null=继承模型级 */
      thinkingJson?: ThinkingConfig | null;
      /** 工作空间维度 v1.1：工具禁用模式串；缺省 = [] */
      deniedTools?: string[];
    }) => {
      const workspaceId = input.scope === 'workspace'
        ? input.workspaceId ?? null
        : null;
      const def = createCustomDef(workspaceId, input);
      // P4 Task 4：自定义 agent 创建成功 → 广播资源目录（fire-and-forget）
      return def;
    },
  );

  // 编辑 agent 定义（v1.3：scope + modelProviderId + modelName；v1.6：可选 defaultTools/Mcps/Skills）
  ipcMain.handle(
    'agent:updateDefinition',
    async (_evt, input: {
      id: string;
      name?: string;
      description?: string;
      systemPrompt?: string;
      iconEmoji?: string;
      scope?: 'global' | 'workspace';
      modelProviderId?: string;
      modelName?: string;
      /** v1.6：可选 workspaceId（v25 定义全局化后语义退役，仅向后兼容接收） */
      workspaceId?: string;
      /** v1.6：undefined=不改；传值（含 []）= 覆盖 */
      defaultTools?: Array<{ kind: 'builtin'; ref: string }>;
      defaultMcps?: Array<{ kind: 'mcp'; ref: string; versionRange?: string }>;
      defaultSkills?: Array<{ kind: 'skill'; ref: string; versionRange?: string }>;
      /** v31：undefined=不改；null=清除（继承模型级）；传值=覆盖 */
      thinkingJson?: ThinkingConfig | null;
      /** 工作空间维度 v1.1：工具禁用模式串；undefined=不改（含则整体覆盖） */
      deniedTools?: string[];
    }) => {
      // v25 定义全局化：scope/workspaceId 不再持久化（列已 DROP），仅接收不消费
      const updated = updateAgentDefinition({
        id: input.id,
        name: input.name,
        description: input.description,
        systemPrompt: input.systemPrompt,
        iconEmoji: input.iconEmoji,
        modelProviderId: input.modelProviderId,
        modelName: input.modelName,
        defaultTools: input.defaultTools,
        defaultMcps: input.defaultMcps,
        defaultSkills: input.defaultSkills,
        thinkingJson: input.thinkingJson,
        deniedTools: input.deniedTools,
      });
      // 改了模型三字段任一（供应商 / 模型名 / 思维配置）→ 让激活会话重拉成员（验收缺陷修复波，
      // 2026-12-18）：跟随定义的成员在会话头部的芯片与会话成员面板上显示的就是定义的模型——
      // 智能体配置弹窗 / 定义编辑保存之后，此前同样停在旧值。不带模型字段的保存（只改名称 / 能力）
      // 不广播；写入抛错时走不到这里
      if (
        input.modelProviderId !== undefined ||
        input.modelName !== undefined ||
        input.thinkingJson !== undefined
      ) {
        broadcastSessionListChanged();
      }
      // 定义级配置变更（2026-12-02 池内换芯设计 §3.3 / D10 / D18）：运行实例池内
      // 重配置、不再停机——stoppedInstanceIds 恒空数组（字段名保留，renderer
      // 契约不变）；reconfiguredInstanceIds 返回**候选**清单（在线成员），重配置
      // 已发起、不等待握手（与 team:addCapability 同款 fire-and-forget——IPC 不
      // 被 keytar / 子进程 spawn 拖住）。**返回候选清单不承诺成功**：逐作用域失败
      // 在 runtime-registry 留痕，这里补一条带失败数与键的汇总 warn（T2）；下一次
      // 变更自然自愈，返回体不新增失败字段
      const candidates = listReconfigurableInstanceIdsByDefinition(input.id);
      void reconfigureInstanceRuntimes(candidates)
        .then(({ failedScopes }) => {
          if (failedScopes.length === 0) return;
          logger.warn('Agent 定义更新后的重配置部分失败（定义已写入，下一轮可能仍是旧配置）', {
            id: input.id,
            failedScopeCount: failedScopes.length,
            failedScopes: failedScopes.slice(0, 3),
          });
        })
        .catch((err) => {
          logger.warn('Agent 定义更新后的重配置失败（定义已写入）', {
            id: input.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      if (candidates.length > 0) {
        logger.info('Agent 定义更新，已发起运行中实例重配置（不等待握手）', {
          id: input.id,
          candidates: candidates.length,
        });
      }
      // P4 Task 4：定义更新成功 → 广播资源目录（全量重扫；非 custom def 更新无害）
      return { definition: updated, stoppedInstanceIds: [], reconfiguredInstanceIds: candidates };
    },
  );

  // 删除自定义 agent 定义（builtin 不可删——停用走 agent:disablePreset；级联清理 assignment）
  ipcMain.handle(
    'agent:deleteDefinition',
    async (_evt, defId: string) => {
      const result = await crudDeleteDefinition(defId);
      // P4 Task 4：自定义 agent 删除成功 → 广播资源目录（fire-and-forget）
      // 级联可能清空会话成员（FK CASCADE）→ 通知 renderer 刷新会话列表
      broadcastSessionListChanged();
      return result;
    },
  );

  // 定义删除/停用影响面预查（2026-10-10 披露式级联——确认框文案数据源，只读）
  ipcMain.handle('agent:definitionImpact', (_evt, defId: string) => {
    return getDefinitionImpact(defId);
  });

  // 停用预设 agent（回到未启用态；级联内核与 deleteDefinition 共用）
  ipcMain.handle('agent:disablePreset', async (_evt, defId: string) => {
    const result = await crudDisablePreset(defId);
    broadcastSessionListChanged();
    return result;
  });

  // 列出 agent 定义（v1.3：可选 workspaceId 过滤）
  ipcMain.handle('agent:list', async (_evt, workspaceId?: string) => {
    return listAgentDefinitions(workspaceId);
  });

  ipcMain.handle(
    'agent:assign',
    async (_evt, workspaceId: string, agentDefinitionId: string, agentUserId: string) => {
      // 插件总闸的入口拒绝：与 agent:addMember 同一句。定义行不存在时不在这里拒（轮不到可用性），
      // 照旧由 addMember 的外键报错
      const def = getAgentDefinition(agentDefinitionId);
      if (def) assertDefJoinable(def, workspaceId);
      return addMember(workspaceId, agentDefinitionId, agentUserId);
    },
  );

  ipcMain.handle('agent:listMembers', async (_evt, workspaceId: string) => {
    return listMembers(workspaceId);
  });

  ipcMain.handle('agent:stop', async (_evt, instanceId: string) => {
    // 用户动作：停止按钮（AL-R21 触发源）——成员级停止（全部作用域）
    await stopAgentRuntime({ kind: 'member', instanceId }, { by: 'user', cause: '用户停止' });
    return { ok: true };
  });

  ipcMain.handle('agent:removeMember', async (_evt, instanceId: string) => {
    return removeAgentMember(instanceId);
  });

  ipcMain.handle('agent:isRunning', async (_evt, instanceId: string) => {
    return isAgentRunning(instanceId);
  });

  // 设置/清除成员的 API key override（原 agent:updateAssignmentApiKey 平移更名）。
  // providerId = 这把密钥属于哪个供应商（覆盖密钥绑定「成员 + 供应商」，spec
  // 2026-12-15-member-session-model-override §5.4）：设置时必填（缺了由 updateAssignmentApiKey
  // 拒绝，密钥环零写入），清除时忽略、传 null
  ipcMain.handle(
    'agent:setMemberApiKeyOverride',
    async (_evt, instanceId: string, apiKey: string | null, providerId: string | null) => {
      await crudUpdateAssignmentApiKey(instanceId, apiKey, apiKey === null ? null : providerId);
      // 写成功才重配置（key 已落 keychain + DB 标志）；该成员池内重配置后台进行，
      // 不阻塞 IPC（team:addCapability 同款 fire-and-forget；触发源补全——override
      // key 此前只靠冷启动生效）。逐作用域失败已在 runtime-registry 留痕，这里补
      // 一条失败清单汇总 warn（T2 口径），不回滚、不让 IPC 报错、不改返回形状
      void reconfigureMemberRuntime(instanceId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('成员 API key 更新后的重配置部分失败（key 已写入，下一轮可能仍是旧配置）', {
            instanceId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('成员 API key 更新后的重配置失败（key 已写入）', {
            instanceId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return { ok: true };
    },
  );

  // 成员配置模型（spec 2026-12-15-member-session-model-override §7.1）：model 为 null = 恢复跟随定义。
  // 只落 workspace_agent_members 的模型三列，定义零写入；模型名不校验是否在供应商的模型列表里
  //（与 updateAgentDefinition 一致）。
  // 写库前没有 await（与 resource:setSkillCategory 同款纪律）：IPC 按到达顺序同步写，连续两次改的
  // 终值 = 最后一次——回归锁在 tests/agent/set-member-model.test.ts。
  ipcMain.handle('agent:setMemberModel', async (_evt, input: SetMemberModelInput) => {
    const normalized = normalizeSetMemberModelInput(input);
    const member = getMemberByInstanceId(normalized.instanceId);
    if (!member) throw new Error(`成员不存在: ${normalized.instanceId}`);
    if (normalized.model !== null && !getProvider(normalized.model.providerId)) {
      throw new Error(`供应商不存在: ${normalized.model.providerId}`);
    }
    writeMemberModelOverride(normalized.instanceId, normalized.model);

    // 写成功才重配置（成员在线 = 用户最近启动过）：池内重配置后台进行，不阻塞 IPC；在跑回合不变，
    // 下一轮生效（team:addCapability 同款 fire-and-forget）。失败只留痕、不回滚、不让 IPC 报错
    if (member.lastRunning) {
      void reconfigureMemberRuntime(normalized.instanceId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('成员模型配置更新后的重配置部分失败（已写入，下一回合可能仍是旧模型）', {
            instanceId: normalized.instanceId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('成员模型配置更新后的重配置失败（已写入）', {
            instanceId: normalized.instanceId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    }
    // 刷新成员列表（成员卡 / 选择类界面显示的生效模型跟着变）
    broadcastRuntimeChanged();
    // 让激活会话重拉成员（验收缺陷修复波，2026-12-18）：会话头部的模型芯片与会话成员面板读的是
    // 会话成员清单（sessionModel / configuredModel），agent:runtimeChanged 只重拉工作空间成员——
    // 此前在成员编辑弹窗改了模型之后，仍处于激活态的会话里芯片停在旧值，切一次会话才变。
    // 渲染层既有的 session:listChanged 处理器会重拉会话列表与激活会话的成员（与删供应商清临时行
    // 同一个先例）。写在写库之后、与之同一个同步段——重拉读到的就是新值
    broadcastSessionListChanged();
    return getMemberByInstanceId(normalized.instanceId)!;
  });

  // 返回 builtin 建议 Map（UI 添加 builtin 时预填 platform）
  ipcMain.handle('agent:getBuiltinSuggestions', async () => {
    return getBuiltinSuggestionsMap();
  });

  // v2.x 工具目录下发（单一真相源，spec §4.3）：renderer 创建/编辑界面据此渲染
  ipcMain.handle('tools:getCatalog', () => {
    // 只下发能力工具（派发链摘出任务看板 P2 §5.3）：协作机制工具由平台按运行时角色
    // 注入，不进编辑器勾选列表；名单另作只读字段下发，供「未识别」判定排除它们（R-P33）
    return toolCatalogPayload();
  });

  // 读取某成员的能力 delta（Layer 3）。无 delta 时返回全空对象。
  ipcMain.handle('agent:getMemberDeltas', async (_evt, instanceId: string) => {
    return getAssignmentDeltas(instanceId);
  });

  // 全量替换某成员的能力 delta（幂等；事务内 DELETE + INSERT）。
  ipcMain.handle(
    'agent:setMemberDeltas',
    async (_evt, instanceId: string, deltas: AssignmentDeltas) => {
      setAssignmentDeltas(instanceId, deltas);
    },
  );

  // 批量查成员生效能力（spec 2026-10-22 §6.1）：与 spawn 同源三层合并；
  // 未知 instanceId 在服务层省略条目（renderer 降级 def 级徽标）
  ipcMain.handle('agent:getEffectiveCapabilities', (_evt, instanceIds: string[]) => {
    return getEffectiveCapabilities(instanceIds);
  });

  // 重启 agent：解析 apiKey 后 spawn runtime（v2 Task 10：无 Matrix token）
  ipcMain.handle(
    'agent:start',
    async (
      _evt,
      opts: {
        member: WorkspaceAgentMember;
        workspaceId: string;
      },
    ) => {
      const { member, workspaceId } = opts;

      const def = getAgentDefinition(member.agentDefinitionId);
      if (!def) {
        throw new Error(`未找到 agent 定义: ${member.agentDefinitionId}`);
      }
      // 插件总闸的入口拒绝：与 buildSpawnOpts 首行同一句判定，提前到这里——不可用就先拒，
      // 下面的模型兜底不改写定义（拉起总闸仍兜底）
      assertAgentDefAvailable(def.id, workspaceId, def.name);
      // 成员配置模型（spec 2026-12-15-member-session-model-override §5.3 #3）：成员在本工作空间
      // 自己配了模型时，拉起与密钥都用它的
      const memberOverride = readMemberModelOverride(member.instanceId);
      // 有效定义：成员配置压在定义的模型三字段上（没有成员配置时就是定义本身）
      let effectiveDef = applyMemberModel(def, memberOverride);
      // 与 agent:addMember 同款兜底（插件/预配 agent 的 modelProviderId 空态消费默认模型）。
      // 成员自己配了模型时不需要兜底——拉起用得上的是成员配置，不要求设过默认模型，
      // 也不替模板补一个用不上的默认模型
      if (!def.modelProviderId && !memberOverride) {
        const ref = getGlobalSettings().defaultChatModel;
        if (ref && getProvider(ref.providerId)) {
          updateAgentDefinition({ id: def.id, modelProviderId: ref.providerId, modelName: ref.modelId });
          // 回写值并入有效定义（走进这个分支时没有成员配置，有效定义就是定义本身）：手上的 def 是
          // 回写前读的（modelProviderId 仍为空），拿它去 buildSpawnOpts 必抛「未配置 modelProviderId」
          effectiveDef = { ...effectiveDef, modelProviderId: ref.providerId, modelName: ref.modelId };
          // 回写等于「定义被改了」→ 重配置该定义的全部在线实例（见 reconfigureDefinitionAfterTemplateFallback）。
          // 被启动的成员若已有池（靠会话临时模型拉起的那种），startAgentRuntime 对它是 no-op、不会换
          // 底座——它是在线成员、在候选清单内，必须落在这次重配置里；没有池的成员不在候选里，
          // 照旧由下面的拉起用带上回写值的有效定义
          reconfigureDefinitionAfterTemplateFallback(def.id);
          // 回写让**被启动的成员自己**从「未配置」变成默认模型（分支条件含 !memberOverride）——它就在
          // 当前工作空间、可能正是激活会话的成员：让界面重拉会话列表与激活会话的成员，否则芯片与
          // 成员面板第二行仍是「未配置」（与 agent:setMemberModel 同一条通道，评审 Minor 1 / 裁定 47）
          broadcastSessionListChanged();
        } else {
          throw new Error(
            `agent 定义「${def.name}」未配置模型——请在「设置 → 默认模型」设置后重试，或先编辑该 agent 选择供应商`,
          );
        }
      }

      const workspace = getWorkspace(workspaceId);
      if (!workspace) {
        throw new Error(`未找到 workspace: ${workspaceId}`);
      }

      // 密钥按实际使用的供应商解析（spec 2026-12-15 §5.4）：成员配置的供应商；没有成员
      // 配置时是定义的供应商（兜底回写后有效定义已带上回写值，与下面 buildSpawnOpts 用的是
      // 同一个对象；类型上 modelProviderId 仍可能为 null，兜底链只为收窄类型）
      const llmApiKey = await resolveApiKey(
        member.instanceId,
        effectiveDef.modelProviderId ?? getGlobalSettings().defaultChatModel?.providerId ?? '',
      );

      await startAgentRuntime(
        await buildSpawnOpts({
          instanceId: member.instanceId,
          agentUserId: member.agentUserId,
          workspaceId,
          workspaceDir: workspace.directoryPath,
          def: effectiveDef,
          llmApiKey,
        }),
      );

      return { instanceId: member.instanceId };
    },
  );

  // ─── team: 命名空间（spec §4.2，委托 team.ts 服务层） ──────────────────────

  ipcMain.handle('team:list', async (_evt, workspaceId: string) => {
    return listTeams(workspaceId);
  });

  ipcMain.handle(
    'team:create',
    async (
      _evt,
      workspaceId: string,
      input: {
        name: string;
        iconEmoji?: string;
        memberInstanceIds: string[];
        leaderInstanceId: string;
      },
    ) => {
      // 插件总闸的入口拒绝：成员与队长里有不可用的就整笔拒绝（队长也算成员，零写入）
      assertTeamEntrantsAvailable([...input.memberInstanceIds, input.leaderInstanceId]);
      // 显式映射，杜绝多余属性混入（契约漂移防线）
      return createTeam(
        workspaceId,
        input.name,
        input.iconEmoji ?? '👥',
        input.memberInstanceIds,
        input.leaderInstanceId,
      );
    },
  );

  ipcMain.handle(
    'team:rename',
    async (_evt, teamId: string, name: string, iconEmoji?: string) => {
      renameTeam(teamId, name, iconEmoji);
      return { ok: true } as const;
    },
  );

  ipcMain.handle('team:delete', async (_evt, teamId: string) => {
    // 团队解散（2026-12-01 设计 §6.3 / D3）：先停该队全部活作用域（逐个隔离——
    // 单个停止失败只 warn 继续删行，解散不该被一个进程卡住；FK 会把
    // sessions.team_id 置 NULL、team_capabilities 级联清空），再删团队行。
    // 系统动作：团队解散（AL-R21 触发源；作用域级停止不动成员在线态）
    for (const scope of liveScopesOfTeam(teamId)) {
      try {
        await stopAgentRuntime({ kind: 'scope', scope }, { by: 'system', cause: '团队解散' });
      } catch (err) {
        logger.warn('团队解散停止作用域失败（继续删行）', {
          teamId,
          instanceId: scope.instanceId,
          scopeTeamId: scope.teamId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    deleteTeam(teamId);
    // 停-删窗口清扫（评审 I-4 / M-1，至多两轮：前置停止一轮 + 本清扫一轮）：
    // 停循环与删行之间可能有 pull-up 竞态懒拉起的新作用域，删行后再扫一遍收尾；
    // 删行后 FK 已把 sessions.team_id 置 NULL，新的拉起只会落基础作用域——
    // 团队键不会再增长，一轮清扫即收敛
    for (const scope of liveScopesOfTeam(teamId)) {
      try {
        await stopAgentRuntime({ kind: 'scope', scope }, { by: 'system', cause: '团队解散' });
      } catch (err) {
        logger.warn('团队解散清扫残余作用域失败（忽略）', {
          teamId,
          instanceId: scope.instanceId,
          scopeTeamId: scope.teamId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ok: true } as const;
  });

  ipcMain.handle(
    'team:setLeader',
    async (_evt, teamId: string, leaderInstanceId: string) => {
      // 插件总闸的入口拒绝：不可用的成员不能设为队长
      assertTeamEntrantsAvailable([leaderInstanceId]);
      setLeader(teamId, leaderInstanceId);
      return { ok: true } as const;
    },
  );

  ipcMain.handle('team:addMember', async (_evt, teamId: string, instanceId: string) => {
    // 插件总闸的入口拒绝：不可用的成员不能加入团队
    assertTeamEntrantsAvailable([instanceId]);
    addTeamMember(teamId, instanceId);
    return { ok: true } as const;
  });

  ipcMain.handle('team:removeMember', async (_evt, teamId: string, instanceId: string) => {
    removeTeamMember(teamId, instanceId);
    return { ok: true } as const;
  });

  // ─── 团队附加能力（2026-12-01 团队作用域设计 §8；生效通道改池内重配置
  //     ——2026-12-02 池内换芯设计 §3.3）─────────────────────────────────────
  // DB 写入 + 生效两步：写成功即返回 { ok: true }，重配置经
  // reconfigureTeamRuntime 在后台进行（IPC 不阻塞在池内换芯上；尚未建立的
  // 作用域首次 spawn 自然读到新能力，不处理）。逐作用域失败已在 runtime-registry
  // 留痕，这里补一条带失败数与键的汇总 warn（T2；能力已写入，下次派发自然拉起新
  // 配置兜底），不回滚、不让 IPC 报错、不改返回形状。

  ipcMain.handle('team:listCapabilities', async (_evt, teamId: string) => {
    return listTeamCapabilities(teamId);
  });

  ipcMain.handle(
    'team:addCapability',
    async (_evt, teamId: string, type: TeamCapabilityType, ref: string) => {
      addTeamCapability(teamId, type, ref);
      // 写成功才重配置（校验抛错零副作用）；重配置后台进行不阻塞 IPC
      void reconfigureTeamRuntime(teamId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('团队能力变更后的重配置部分失败（能力已写入，下一轮可能仍是旧配置）', {
            teamId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('团队能力变更后的重配置失败（能力已写入）', {
            teamId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return { ok: true } as const;
    },
  );

  ipcMain.handle(
    'team:removeCapability',
    async (_evt, teamId: string, type: TeamCapabilityType, ref: string) => {
      removeTeamCapability(teamId, type, ref);
      // 同 addCapability：重配置后台进行（生效与失效同通道），失败只 warn 留痕
      void reconfigureTeamRuntime(teamId)
        .then((failed) => {
          if (failed.length === 0) return;
          logger.warn('团队能力变更后的重配置部分失败（能力已写入，下一轮可能仍是旧配置）', {
            teamId,
            failedScopeCount: failed.length,
            failedScopes: failed.slice(0, 3),
          });
        })
        .catch((err) =>
          logger.warn('团队能力变更后的重配置失败（能力已写入）', {
            teamId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return { ok: true } as const;
    },
  );

  logger.info('Agent/Team IPC handlers 已注册');
}
