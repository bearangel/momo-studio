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
//   - agent:enablePresetTeam —— 山海小队一键组建（编排层 preset-team.ts；spec 2026-11-30 §7.2）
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
  stopRunningInstancesByDefinition,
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
import { getWorkspace } from '../workspace/crud';
import { getGlobalSettings } from '../settings/crud';
import { getProvider } from './provider-crud';
import { deleteSecret } from '../storage/keychain';
import { isAgentRunning } from './runtime-status';
import { startAgentRuntime, stopAgentRuntime } from './runtime-registry';
import { buildSpawnOpts, resolveApiKey } from './spawn-helpers';
import { getBuiltinSuggestionsMap } from './builtin';
import { enablePresetWithJoin, type EnablePresetWithJoinInput } from './preset';
import {
  enablePresetTeam,
  SHANHAI_MEMBER_SLUGS,
  type EnablePresetTeamResult,
  type PresetTeamBinding,
} from './preset-team';
import { broadcastSessionListChanged } from '../im/session-service';
import {
  getAssignmentDeltas,
  setAssignmentDeltas,
  type AssignmentDeltas,
} from './assignment-capabilities';
import { getEffectiveCapabilities } from './effective-capabilities';
import { selectableToolCatalog } from './tools/catalog';
import type { AgentDefinition, WorkspaceAgentMember } from './types';
import type { ThinkingConfig } from '../llm/provider-presets';

/** agent:addMember 入参（v25 spec §5：AddMemberInput；无 role/parent；同 ws 同 def 重复加入由 UNIQUE 约束报错） */
export interface AddMemberInput {
  workspaceId: string;
  agentDefinitionId: string;
  /** 可选；非空 = 写 keychain override；空 = 用供应商 key */
  apiKeyOverride?: string;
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
  // 用户动作：成员移除（AL-R21 触发源）
  await stopAgentRuntime(instanceId, { by: 'user', cause: '成员移除' });
  await deleteSecret(`agent.${instanceId}.api_key_override`).catch(() => {});
  logger.info('Agent 成员已移除', { instanceId });
  return result;
}

/**
 * agent:enablePresetTeam 入参名单守卫（spec 2026-11-30-builtin-shanhai-team §7.2）。
 * 编排层只按 SHANHAI_MEMBER_SLUGS 消费绑定——名单外的项会被无声丢弃，调用方漂移
 * （slug 拼错 / 阵容改版后沿用旧名）因此不可见；这里直接拒绝而非静默忽略。
 * 必须先于任何写入调用（enablePresetTeam 一旦落库再报错，用户会拿到「报错但团队已建成」）。
 */
function assertPresetTeamBindings(bindings: PresetTeamBinding[]): void {
  const allowed = new Set<string>(SHANHAI_MEMBER_SLUGS);
  for (const binding of bindings) {
    if (!allowed.has(binding.slug)) {
      throw new Error(
        `山海小队成员名单外 slug: ${binding.slug}（允许：${SHANHAI_MEMBER_SLUGS.join(', ')}）`,
      );
    }
  }
}

/** unknown 异常 → 可读 message（agent:enablePresetTeam 各 catch 的日志 / warning 文案共用） */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 注册全部 agent: / team: 命名空间的 IPC handler。在 app ready 后由 registerIpcHandlers 统一调用。 */
export function registerAgentHandlers(): void {
  // 成员加入 workspace：本地身份生成 + 启动 runtime（v25：无 role/parent/自动入团）
  ipcMain.handle(
    'agent:addMember',
    async (_evt, input: AddMemberInput) => {
      const { workspaceId, agentDefinitionId, apiKeyOverride } = input;

      const def = getAgentDefinition(agentDefinitionId);
      if (!def) throw new Error(`未找到 agent 定义: ${agentDefinitionId}`);
      // 插件 agent（yaml 预配模型非宿主 provider，注册落 null）：消费全局默认模型兜底并回写
      // 定义——「设置 → 默认模型」已配即可直接添加（装即用；与 createCustomDef P3 语义对齐）
      if (!def.modelProviderId) {
        const ref = getGlobalSettings().defaultChatModel;
        if (ref && getProvider(ref.providerId)) {
          updateAgentDefinition({ id: def.id, modelProviderId: ref.providerId, modelName: ref.modelId });
          logger.info('addMember 消费 defaultChatModel 兜底（插件/预配 agent）', {
            defId: def.id, providerId: ref.providerId, modelId: ref.modelId,
          });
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

      const apiKey = await resolveApiKey(
        member.instanceId,
        def.modelProviderId ?? getGlobalSettings().defaultChatModel?.providerId ?? '',
      );
      await startAgentRuntime(
        await buildSpawnOpts({
          instanceId: member.instanceId,
          agentUserId: member.agentUserId,
          workspaceId,
          workspaceDir: workspace.directoryPath,
          def,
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
    logger.info('预设 agent 已启用', {
      slug: input.slug,
      joinedNow: outcome.joinedNow,
      instanceId: outcome.member?.instanceId,
    });
    return { def: outcome.def, member: outcome.member };
  });

  // 山海小队一键组建（spec 2026-11-30-builtin-shanhai-team §7.2）：DB 编排在
  // preset-team.ts（可测）；此处 = 名单守卫 + 参数透传 + 对本次新加入 ws 的成员逐个
  // 启动 runtime（与 agent:addMember 同款调用：resolveApiKey → buildSpawnOpts →
  // startAgentRuntime；子进程 spawn 属外部边界）。已在 ws 的成员不动其运行态。
  //
  // 契约：已落库 ⇒ 必 resolve、未启动者进 warnings。enablePresetTeam 返回后团队已在库里，
  // 此时任何失败都不能拒绝整个 IPC——拒绝会让用户拿到「报错但团队已建成」，且重试时
  // 编排层幂等返回 joinedInstanceIds=[]，未启动的成员永远不会被启动、也无提示。
  // 所以两道校验（名单 / workspace）都在写入之前；写入之后只有「跳过 + warning」一条出路：
  //   - listMembers 读失败            → 无一可启动，全部新成员各进一条 warning 后收尾
  //   - getAgentDefinition 抛错       → 该成员跳过。不只是 DB 读：rowToDef 对
  //                                     default_tools / default_mcps / default_skills 做
  //                                     无容错 JSON.parse，单行坏数据即成员级故障
  //   - def 缺失 / 缺模型绑定          → 该成员跳过（判定后跳过，刻意不进 try——见下）
  //   - 启动链（keychain / spawn /
  //     runtime）抛错                  → 该成员跳过
  ipcMain.handle(
    'agent:enablePresetTeam',
    async (_evt, workspaceId: string, bindings: PresetTeamBinding[]) => {
      // 两道校验都先于任何写入
      assertPresetTeamBindings(bindings);
      const workspace = getWorkspace(workspaceId);
      if (!workspace) throw new Error(`未找到 workspace: ${workspaceId}`);

      const result = await enablePresetTeam(workspaceId, bindings);
      const runtimeWarnings: string[] = [];
      /** 跳过一名成员的 runtime 启动：warn 日志 + 进返回值 warnings（全部跳过路径同形） */
      const skipRuntime = (instanceId: string, displayName: string, reason: string, hint: string): void => {
        runtimeWarnings.push(`成员「${displayName}」未启动（${reason}），${hint}`);
        logger.warn('enablePresetTeam：跳过成员 runtime 启动', { workspaceId, instanceId, reason });
      };
      /** 收尾：日志 + 把 runtime 跳过追加进 warnings（编排层 warning 在前） */
      const finish = (): EnablePresetTeamResult => {
        logger.info('山海小队 IPC：组建流程已处理', {
          workspaceId,
          teamId: result.team.id,
          created: result.created,
          joinedCount: result.joinedInstanceIds.length,
          skippedCount: runtimeWarnings.length,
        });
        return runtimeWarnings.length > 0
          ? { ...result, warnings: [...result.warnings, ...runtimeWarnings] }
          : result;
      };

      if (result.joinedInstanceIds.length > 0) {
        let memberById: Map<string, WorkspaceAgentMember>;
        try {
          memberById = new Map(listMembers(workspaceId).map((m) => [m.instanceId, m]));
        } catch (err) {
          // 成员行读不出来 ⇒ 无一可启动。团队已落库，IPC 仍 resolve：每名新成员各进一条
          // warning（拿不到展示名，退化为 instanceId）后收尾，不再进循环
          const reason = `读取成员行失败：${errorMessage(err)}`;
          for (const instanceId of result.joinedInstanceIds) {
            skipRuntime(instanceId, instanceId, reason, '请稍后在成员列表手动启动');
          }
          return finish();
        }
        for (const instanceId of result.joinedInstanceIds) {
          const member = memberById.get(instanceId);
          if (!member) {
            // 成员行缺失由 FK 保证不可达（理论态）
            skipRuntime(instanceId, instanceId, '成员行不存在', '请稍后在成员列表手动启动');
            continue;
          }
          let def: AgentDefinition | null;
          try {
            def = getAgentDefinition(member.agentDefinitionId);
          } catch (err) {
            skipRuntime(
              instanceId,
              member.agentName,
              `读取 agent 定义失败：${errorMessage(err)}`,
              '请稍后在成员列表手动启动',
            );
            continue;
          }
          // 硬守卫（Task 3 边界笔记 ②）：走到这里的成员 def 必然已启用且带模型绑定
          // （未启用者由 enablePresetWithJoin 写入入参绑定；已启用者绑定保持既有），
          // def 为 null（不存在）/ provider 为空属理论态。这是「判定后跳过」而非错误，
          // 刻意留在下方启动链 try 之外——若改成 throw 会直接穿透、不被 catch 伪装成启动失败
          if (!def || !def.modelProviderId) {
            const reason = def ? '未配置 modelProviderId' : 'agent 定义不存在';
            skipRuntime(instanceId, member.agentName, reason, '请到 Agent 库配置后手动启动');
            continue;
          }
          try {
            const apiKey = await resolveApiKey(instanceId, def.modelProviderId);
            await startAgentRuntime(
              await buildSpawnOpts({
                instanceId,
                agentUserId: member.agentUserId,
                workspaceId,
                workspaceDir: workspace.directoryPath,
                def,
                llmApiKey: apiKey,
              }),
            );
          } catch (err) {
            // keychain / spawn opts / runtime 启动链的任何失败只影响本成员，其余成员照常
            skipRuntime(
              instanceId,
              member.agentName,
              `启动失败：${errorMessage(err)}`,
              '请稍后在成员列表手动启动',
            );
          }
        }
      }

      return finish();
    },
  );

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
      const stopped = await stopRunningInstancesByDefinition(input.id);
      if (stopped.length > 0) {
        logger.info('Agent 定义更新，已停止运行中实例', { id: input.id, stopped: stopped.length });
      }
      // P4 Task 4：定义更新成功 → 广播资源目录（全量重扫；非 custom def 更新无害）
      return { definition: updated, stoppedInstanceIds: stopped };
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
      return addMember(workspaceId, agentDefinitionId, agentUserId);
    },
  );

  ipcMain.handle('agent:listMembers', async (_evt, workspaceId: string) => {
    return listMembers(workspaceId);
  });

  ipcMain.handle('agent:stop', async (_evt, instanceId: string) => {
    // 用户动作：停止按钮（AL-R21 触发源）
    await stopAgentRuntime(instanceId, { by: 'user', cause: '用户停止' });
    return { ok: true };
  });

  ipcMain.handle('agent:removeMember', async (_evt, instanceId: string) => {
    return removeAgentMember(instanceId);
  });

  ipcMain.handle('agent:isRunning', async (_evt, instanceId: string) => {
    return isAgentRunning(instanceId);
  });

  // 设置/清除成员的 API key override（原 agent:updateAssignmentApiKey 平移更名）
  ipcMain.handle(
    'agent:setMemberApiKeyOverride',
    async (_evt, instanceId: string, apiKey: string | null) => {
      await crudUpdateAssignmentApiKey(instanceId, apiKey);
      return { ok: true };
    },
  );

  // 返回 builtin 建议 Map（UI 添加 builtin 时预填 platform）
  ipcMain.handle('agent:getBuiltinSuggestions', async () => {
    return getBuiltinSuggestionsMap();
  });

  // v2.x 工具目录下发（单一真相源，spec §4.3）：renderer 创建/编辑界面据此渲染
  ipcMain.handle('tools:getCatalog', () => {
    // 只下发能力工具（派发链摘出任务看板 P2 §5.3）：协作机制工具由平台按运行时角色
    // 注入，不进编辑器勾选列表
    return selectableToolCatalog();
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
      // 与 agent:addMember 同款兜底（插件/预配 agent 的 modelProviderId 空态消费默认模型）
      if (!def.modelProviderId) {
        const ref = getGlobalSettings().defaultChatModel;
        if (ref && getProvider(ref.providerId)) {
          updateAgentDefinition({ id: def.id, modelProviderId: ref.providerId, modelName: ref.modelId });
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

      const llmApiKey = await resolveApiKey(
        member.instanceId,
        def.modelProviderId ?? getGlobalSettings().defaultChatModel?.providerId ?? '',
      );

      await startAgentRuntime(
        await buildSpawnOpts({
          instanceId: member.instanceId,
          agentUserId: member.agentUserId,
          workspaceId,
          workspaceDir: workspace.directoryPath,
          def,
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
    deleteTeam(teamId);
    return { ok: true } as const;
  });

  ipcMain.handle(
    'team:setLeader',
    async (_evt, teamId: string, leaderInstanceId: string) => {
      setLeader(teamId, leaderInstanceId);
      return { ok: true } as const;
    },
  );

  ipcMain.handle('team:addMember', async (_evt, teamId: string, instanceId: string) => {
    addTeamMember(teamId, instanceId);
    return { ok: true } as const;
  });

  ipcMain.handle('team:removeMember', async (_evt, teamId: string, instanceId: string) => {
    removeTeamMember(teamId, instanceId);
    return { ok: true } as const;
  });

  logger.info('Agent/Team IPC handlers 已注册');
}
