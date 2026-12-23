// electron/src/main/agent/resource-ops.ts
//
// resource-ops 主进程服务层（spec 2026-11-09-resource-creation-skills §5/§6）：
// 会话内资源创建的白名单 op。全部复用主进程既有服务（与 UI 创建同链——单一
// 真相源）。workspaceId 由桥的主进程侧从 spawn 上下文注入，本层入参不含
// workspaceId——子进程不可伪造归属。
import { createCustomDef, addMember, generateAgentUserId, updateAgentDefinition, reconfigureRunningInstancesByDefinition } from './crud';
import { listAgentDefinitions, getAgentDefinition, listMembers, listAvailableMembers, getMemberByInstanceId } from './agent-queries';
import { mergeCapabilities, readAllocationLayer, readAssignmentDeltas, union, subtract, type MergedCapabilities } from './capability-merger';
import { setAssignmentDeltas } from './assignment-capabilities';
import { applyCapabilityDelta, hasCapabilityAdditions, type CapabilityDeltaInput } from './resource-ops-delta';
import { isAgentRunning } from './runtime-status';
import { buildDispatchSnapshot } from './spawn-helpers';
// 模型解析链与成员配置写入（spec 2026-12-15-member-session-model-override §5.3 #12 / §7.3）：
// describe 报成员的实际模型、update_profile 的 model 块落成员配置。两者都是叶子模块
// （member-model 的静态闭包不含本模块，不构成环）
import { resolveMemberModel, resolveTurnModel } from './member-model';
import { writeMemberModelOverride } from './member-model-store';
import { toolRefMatches } from '../plugin/assembly';
import { listAssembledToolDefs } from '../plugin/tool-catalog';
import type { AgentDefinition, MemberModelRef, WorkspaceAgentMember, McpRef, SkillRef } from './types';
import { getProvider, listProviders, listProviderModels } from './provider-crud';
import type { ModelKind } from '../llm/provider-presets';
import { getGlobalSettings } from '../settings/crud';
import { parseAgentManifest } from './manifest-parser';
import { createTeam, listTeams } from './team';
// 插件总闸（2026-12-05 插件总闸覆盖插件智能体）：名单排除按判定函数现判（resource_list 的 agents 段）；
// addMember / createTeam 两个 op 的入口闸与界面入口（agent/ipc.handlers.ts）是同一份实现——
// assertDefJoinable / assertTeamEntrantsAvailable（availability-gates，文案逐字只此一处）
import { agentUnavailableReason } from './definition-availability';
import { assertDefJoinable, assertTeamEntrantsAvailable } from './availability-gates';
import {
  getSkillsDir,
  listInstalled as listInstalledSkills,
} from '../skill/zip-uploader';
import { loadSkillCategoryDeps } from '../skill/category';
import { normalizeOptionalSkillCategory, resolveSkillCategory } from '../skill/category-rules';
import { upsertSkillCategory } from '../storage/skill-categories/repo';
// install_skill 的归档安装核与下载（技能包安装通道设计 2026-12-22 §6.4）。两个模块的静态闭包
//（paths / zip-uploader / category-rules / archive-install / skill-archive-base / plugin/assembly）
// 都在本文件已有的静态闭包里，静态 import 不新增导入环（按编译产物的 require 图核对过）；它们对
// agent/runtime-registry 没有静态依赖（设计 §4）
import {
  installSkillArchive,
  scanSkillArchive,
  validateSkillPlans,
  type ArchiveOrigin,
  type InstalledSkill,
  type InstallOutcome,
  type SkillPlan,
} from '../skill/archive-install';
import { archiveLabelOf, archiveOriginOf, fetchSkillArchive, resolveSkillSourceUrl } from '../skill/git-import';
import { MAX_SKILL_ARCHIVE_BYTES } from '../skill/skill-archive-base';
import { resolveTmpDir } from '../paths';
import { parseSkillMd } from '../skill/loader';
import { listRegistered, registerMcpDefinition } from '../mcp/host-manager';
import { McpClient } from '../mcp/client';
import { HttpMcpClient, McpHttpError } from '../mcp/http-client';
import type { McpServerConfig, McpToolInfo, RegisteredMcp, McpEntryUpdateInput } from '../mcp/types';
import { updateMcpEntry } from '../resource/mcp-config';
import { getWorkspace } from '../workspace/crud';
import { installedSkillLibrarySource } from '../resource/library';
import { getDb } from '../storage/db';
import { isValidSlug } from '../marketplace/types';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logger } from '../logger';
import type { AgentOpConfirmPayload } from './agent-op-confirm';

/** 白名单 op 枚举——桥面只放行这十三个入口（spec §6：桥不是通用 RPC 面） */
export const RESOURCE_OP_NAMES = [
  'list',
  'createAgent',
  'addMember',
  'createSkill',
  'updateSkill',
  'createMcp',
  'updateMcp',
  'createTeam',
  'listModels',
  'describeAgent',
  'updateCapabilities',
  'updateProfile',
  'installSkill',
] as const;

/** op 执行上下文（spec 2026-11-12 §6）：background=后台派发；callerInstanceId=
 *  触发本次 op 的成员自身（restart=auto 时的「绝不 mid-call 杀自己」判定依据）。
 *  桥接线（Task 10）从 spawn 上下文填充；缺省视为前台且无自身调用。
 *  sessionId（spec 2026-12-15-member-session-model-override §5.3 #12）= 发起本次 op 的
 *  回合所在会话：describeAgent 据此报该成员在**本会话**的实际模型（会话临时 ?? 成员配置 ??
 *  定义）；缺省 = 不知道会话，只报到成员配置这一层。
 *  installPrep（技能包安装通道设计 2026-12-22 §6.4）= installSkill 专属：确认桥卡前阶段的
 *  暂存，用户同意后随 ctx 交给 op——op 读它指向的暂存归档落盘。只有桥会填；缺省 = 没有暂存，
 *  opInstallSkill 自己走一遍卡前阶段（op 保持可独立调用） */
export interface OpContext {
  background: boolean;
  callerInstanceId?: string;
  sessionId?: string;
  installPrep?: InstallPrep;
}

// ── 确认档位与确认载荷（spec 2026-11-12 §5.6/§7.1——桥面确认门的单一真相源）──

/** 确认档位矩阵（spec §5.6）：updateProfile / updateSkill / updateMcp / installSkill 恒确认；
 *  updateCapabilities 含任一非空 add（含加 skill）或 scope='definition' 需确认，
 *  纯 member 纯 remove（纯减权，方向安全可逆）免确认；其余 op（含全部既有
 *  create 族与只读族）一律 none。args 宽容读取（桥面在形状先验之前判档）。
 *  installSkill 恒确认（技能包安装通道设计 §6.4）：安装第三方技能 = 把别人的指令与脚本写到
 *  本机——卡在下载与扫描之后弹，但一次都不免确认 */
export function confirmTierForOp(op: string, args: Record<string, unknown>): 'required' | 'none' {
  if (op === 'updateProfile' || op === 'updateSkill' || op === 'updateMcp' || op === 'installSkill') return 'required';
  if (op === 'updateCapabilities') {
    if (args['scope'] === 'definition') return 'required';
    // add 类别集单源自 delta 模块（2026-11-13 审查跟进）：delta 未来扩容新
    // 类别时档位矩阵自动跟随，杜绝「新增类别静默绕过确认门」的锁步漂移
    return hasCapabilityAdditions(args['add']) ? 'required' : 'none';
  }
  return 'none';
}

/** op → 确认卡展示的工具名（requester.toolName） */
const OP_TOOL_NAMES: Readonly<Record<string, string>> = {
  describeAgent: 'describe_agent',
  updateCapabilities: 'update_agent_capabilities',
  updateProfile: 'update_agent_profile',
  updateSkill: 'update_skill',
  updateMcp: 'update_mcp',
  installSkill: 'install_skill',
};

/**
 * updateProfile 里**写定义**的那一组字段。model 不在其中——它是成员级配置（spec
 * 2026-12-15-member-session-model-override §7.3），改的是本工作空间该成员。
 * 两个消费点共用同一条规则 `profileTouchesDefinition`：opUpdateProfile 据此决定写不写定义，
 * buildConfirmPayload 据此定确认卡的目标（只带 model = 成员目标）——卡片说的影响面与
 * 实际写入面必须是同一次判定。
 */
const PROFILE_DEFINITION_FIELDS = ['name', 'description', 'systemPrompt', 'iconEmoji', 'deniedTools'] as const;

/**
 * updateProfile 的入参是否带定义级字段：键出现（!== undefined）即算。值的形状由 opUpdateProfile
 * 严格校验（非法即拒）；确认载荷在裁决**之前**构建，形状不对的入参也按「带了」算——
 * 卡片宁可把影响面说大，不说小。
 */
function profileTouchesDefinition(a: Record<string, unknown>): boolean {
  return PROFILE_DEFINITION_FIELDS.some((k) => a[k] !== undefined);
}

/** 混合调用（同一次既带定义级字段又带 model）时确认卡 model 行的落位说明 */
const MODEL_ROW_MEMBER_SCOPE_NOTE = '（仅本工作空间该成员，不动定义）';

/** 确认载荷构建的宽容小工具（diff 是展示面不是校验面——非法形状降级展示，
 *  严格形状先验仍由 executeResourceOp 在裁决通过后执行） */
function optStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function deltaEntries(v: unknown): Array<{ field: 'skills' | 'mcps' | 'tools' | 'pluginTools'; ref: string }> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return [];
  const r = v as Record<string, unknown>;
  const out: Array<{ field: 'skills' | 'mcps' | 'tools' | 'pluginTools'; ref: string }> = [];
  for (const k of ['skills', 'mcps', 'tools', 'pluginTools'] as const) {
    const arr = r[k];
    if (Array.isArray(arr)) {
      for (const ref of arr) if (typeof ref === 'string') out.push({ field: k, ref });
    }
  }
  return out;
}
/** 确认卡长文本预览截断（systemPrompt / skillMd 不入卡全文） */
function preview(v: string, max = 120): string {
  return v.length <= max ? v : v.slice(0, max - 1) + '…';
}
/** agent 目标名解析（容忍失败：查无 / DB 异常 → undefined，卡面降级展示） */
function agentTargetNames(agent: unknown, workspaceId: string): { memberName?: string; defName?: string } {
  const key = optStr(agent);
  if (!key) return {};
  try {
    const t = resolveAgentTarget(key, workspaceId);
    return t ? { memberName: t.member.agentName, defName: t.def.name } : {};
  } catch {
    return {};
  }
}
/** workspace 名（可选展示字段；容忍 DB 异常 → 缺席） */
function workspaceNameOf(workspaceId: string): string | undefined {
  try {
    return getWorkspace(workspaceId)?.name ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * 确认卡结构化 diff（spec §7.1）——主进程真相源，renderer 只渲染。
 * 只对 tier=required 的 5 个 op 产出非 null；其余返回 null（桥面判档在前，
 * 不会对 none 档调用）。before 值一律省略（只展示 after，避免回显 prompt
 * 全文翻倍）；systemPrompt / skillMd 经 preview 截断。
 * prep（技能包安装通道设计 2026-12-22 §6.4）= installSkill 的卡前结果：将安装 / 将覆盖 /
 * 将跳过的技能都从它来。installSkill 没有 prep → 返回 null（桥按「确认载荷构建失败」
 * fail-closed——卡前列不出的东西不给确认）。
 */
export function buildConfirmPayload(
  op: string,
  args: Record<string, unknown>,
  workspaceId: string,
  prep?: InstallPrep,
): Omit<AgentOpConfirmPayload, 'requestId' | 'expiresAt'> | null {
  const toolName = OP_TOOL_NAMES[op] ?? op;
  const wsName = workspaceNameOf(workspaceId);
  const targetWith = (kind: 'member' | 'definition' | 'skill' | 'mcp', name: string) => ({
    kind, name, ...(wsName !== undefined && { workspaceName: wsName }),
  });

  if (op === 'updateCapabilities') {
    const names = agentTargetNames(args['agent'], workspaceId);
    const scope = args['scope'] === 'definition' ? 'definition' : 'member';
    const adds = deltaEntries(args['add']);
    const removes = deltaEntries(args['remove']);
    const risks: string[] = [];
    if (adds.some((e) => e.field === 'tools' || e.field === 'pluginTools')) risks.push('将授予新工具（扩权）');
    if (scope === 'definition') risks.push('将修改 agent 定义（全局生效）');
    return {
      workspaceId,
      requester: {
        agentName: names.memberName ?? names.defName ?? '(unknown)',
        op, toolName,
      },
      diff: {
        target: targetWith(scope === 'definition' ? 'definition' : 'member',
          names.memberName ?? names.defName ?? optStr(args['agent']) ?? '(unknown)'),
        scope,
        adds, removes,
      },
      ...(risks.length > 0 && { riskNote: risks.join('；') }),
    };
  }

  if (op === 'updateProfile') {
    const names = agentTargetNames(args['agent'], workspaceId);
    // 与 opUpdateProfile 同一条规则：带了定义级字段 → 目标是定义；只带 model（或不带任何
    // 定义级字段）→ 改的是本工作空间该成员的配置，目标是成员
    const touchesDefinition = profileTouchesDefinition(args);
    const fieldChanges: Array<{ field: string; after?: string }> = [];
    const name = optStr(args['name']);
    if (name !== undefined) fieldChanges.push({ field: 'name', after: name });
    const description = optStr(args['description']);
    if (description !== undefined) fieldChanges.push({ field: 'description', after: preview(description) });
    const systemPrompt = optStr(args['systemPrompt']);
    if (systemPrompt !== undefined) fieldChanges.push({ field: 'systemPrompt', after: preview(systemPrompt) });
    const iconEmoji = optStr(args['iconEmoji']);
    if (iconEmoji !== undefined) fieldChanges.push({ field: 'iconEmoji', after: iconEmoji });
    const deniedTools = args['deniedTools'];
    if (Array.isArray(deniedTools) && deniedTools.every((x) => typeof x === 'string')) {
      fieldChanges.push({ field: 'deniedTools', after: JSON.stringify(deniedTools) });
    }
    if (typeof args['model'] === 'object' && args['model'] !== null) {
      const m = args['model'] as Record<string, unknown>;
      const providerId = optStr(m['providerId']);
      const modelName = optStr(m['modelName']);
      if (providerId !== undefined && modelName !== undefined) {
        // 混合时目标行说的是定义——model 这一行标出它落的是成员配置，别让它看着像定义的字段变更
        fieldChanges.push({
          field: 'model',
          after: touchesDefinition
            ? `${providerId} / ${modelName}${MODEL_ROW_MEMBER_SCOPE_NOTE}`
            : `${providerId} / ${modelName}`,
        });
      }
    }
    return {
      workspaceId,
      requester: {
        agentName: names.memberName ?? names.defName ?? '(unknown)',
        op, toolName,
      },
      diff: {
        target: touchesDefinition
          ? targetWith('definition', names.defName ?? names.memberName ?? optStr(args['agent']) ?? '(unknown)')
          : targetWith('member', names.memberName ?? names.defName ?? optStr(args['agent']) ?? '(unknown)'),
        adds: [], removes: [],
        ...(fieldChanges.length > 0 && { fieldChanges }),
      },
    };
  }

  if (op === 'updateSkill') {
    const slug = optStr(args['slug']) ?? '(unknown)';
    const skillMd = optStr(args['skillMd']);
    return {
      workspaceId,
      requester: { agentName: slug, op, toolName },
      diff: {
        target: targetWith('skill', slug),
        adds: [], removes: [],
        ...(skillMd !== undefined && { fieldChanges: [{ field: 'skillMd', after: preview(skillMd) }] }),
      },
    };
  }

  if (op === 'updateMcp') {
    const name = optStr(args['name']) ?? '(unknown)';
    const fieldChanges: Array<{ field: string; after?: string }> = [];
    const t = args['transport'];
    if (typeof t === 'object' && t !== null && !Array.isArray(t)) {
      const r = t as Record<string, unknown>;
      if (r['kind'] === 'http') {
        const url = optStr(r['url']);
        if (url !== undefined) fieldChanges.push({ field: 'transport', after: `http ${url}` });
      } else if (r['kind'] === 'stdio') {
        const command = optStr(r['command']);
        if (command !== undefined) {
          // 凭证不回显：headers / env 只入配置不进卡（spec §5.5/§11）
          const extra = Array.isArray(r['args']) && r['args'].every((x) => typeof x === 'string')
            ? ` ${(r['args'] as string[]).join(' ')}`
            : '';
          fieldChanges.push({ field: 'transport', after: `stdio ${command}${extra}` });
        }
      }
    }
    return {
      workspaceId,
      requester: { agentName: name, op, toolName },
      diff: {
        target: targetWith('mcp', name),
        adds: [], removes: [],
        ...(fieldChanges.length > 0 && { fieldChanges }),
      },
      riskNote: '连接与凭证变更',
    };
  }

  if (op === 'installSkill') {
    if (!prep) return null;
    // 分类只是展示（diff 是展示面）：归一与校验在 prepareInstallSkill 已经做过
    const category = optStr(args['category'])?.trim();
    // 字段变更只列有才列的分类（2026-12-23 裁定）：来源已在 target——卡上的来源行——不再在这里
    // 重复占一行；没有可列的就不带 fieldChanges 键（照 updateProfile / updateMcp 分支的写法）
    const fieldChanges = category ? [{ field: 'category', after: category }] : [];
    const risks = ['将安装第三方技能（含指令与脚本）到本机'];
    if (prep.overwrite.length > 0) risks.push(`将覆盖已装技能：${prep.overwrite.join('、')}`);
    // 全部与已装内容相同才说「将跳过」；有新有旧时只报覆盖清单
    if (prep.plans.length > 0 && prep.unchanged.length === prep.plans.length) risks.push('内容与已装版本相同，将跳过');
    return {
      workspaceId,
      // 照 updateSkill 的既有做法：agentName 一栏放这次操作的对象（这里是来源地址或路径）
      requester: { agentName: prep.source, op, toolName },
      diff: {
        target: targetWith('skill', prep.source),
        // 卡片按既有渲染显示为「+ 技能 <slug>」——载荷形状与渲染层都不改
        adds: prep.plans.map((p) => ({ field: 'skills' as const, ref: p.slug })),
        removes: [],
        ...(fieldChanges.length > 0 && { fieldChanges }),
      },
      riskNote: risks.join('；'),
    };
  }

  return null;
}

/** resource_list 聚合清单（缺省全量；type 过滤时仅填对应段） */
export interface ResourceListResult {
  agents?: Array<{ id: string; slug: string; name: string; source: string; modelConfigured: boolean }>;
  members?: Array<{ instanceId: string; definitionId: string; name: string; running: boolean }>;
  skills?: Array<{ slug: string; name: string; source: string; category: string }>;
  mcps?: Array<{ name: string; transport: RegisteredMcp['transport']; enabled: boolean }>;
  teams?: Array<{ id: string; name: string; leaderInstanceId: string; memberInstanceIds: string[] }>;
  /** 插件工具清单（2026-11-19）：fullName 即 update_agent_capabilities 的授权 ref */
  pluginTools?: Array<{ pluginId: string; pluginName: string; toolName: string; fullName: string }>;
}

/** create_agent 返回（addToWorkspace=true 时附带成员 instanceId） */
export interface CreateAgentResult {
  definitionId: string;
  slug: string;
  member?: { instanceId: string };
}

/** add_agent_member 返回（幂等：同 ws 同 def 已存在时返回既有成员） */
export interface AddMemberResult {
  instanceId: string;
  agentName: string;
}

/** create_skill 返回（category=创建后读侧派生的生效分类，与 resource_list 同一个
 *  派生函数——agent 的建完报告以此为准，不再可能说错分类，F3 修复波） */
export interface CreateSkillResult {
  slug: string;
  name: string;
  category: string;
}

/** create_mcp 返回（toolNames 为首层工具名摘要，截断至前 20）。
 *  needsAuthorization：服务器返回 OAuth 挑战（401/403）——已落库未绑定，
 *  工具面为空，用户须在资源库完成授权后可用（R14）。 */
export interface CreateMcpResult {
  name: string;
  toolCount: number;
  toolNames: string[];
  needsAuthorization?: boolean;
  notice?: string;
}

/** update_mcp 返回（与 CreateMcpResult 同形，spec §5.5。needsAuthorization =
 *  R14 OAuth 例外——新配置已落库但连接被 401/403 挑战，工具面为空待用户授权） */
export interface UpdateMcpResult {
  name: string;
  toolCount: number;
  toolNames: string[];
  needsAuthorization?: boolean;
  notice?: string;
}

/** create_team 返回（team.ts 原事务，错误信息原样透出） */
export interface CreateTeamResult {
  teamId: string;
  name: string;
  memberCount: number;
}

/** list_models 返回（最小暴露面：绝不携带 baseUrl / apiKey / api_key_ref） */
export interface ListModelsResult {
  providers: Array<{
    providerId: string; name: string; platform: string; isDefault: boolean;
    verified: boolean; defaultModel: string | null;
    /** contextWindow / vision 是 resolve 生效值（列→预设→目录），非用户原始列；
     *  kind 为 resolve 生效类别（列→预设→正则→'chat'）——不按 kind 过滤，
     *  由工具描述引导「为 agent 选对话模型时只应选 kind=chat 的行」（spec §7.4） */
    models: Array<{
      modelId: string; enabled: boolean; contextWindow: number | null; vision: boolean; kind: ModelKind;
    }>;
  }>;
  globalDefault: { providerId: string; modelId: string } | null;
}

/** op 分发。args 一律视为不可信输入（形状先验，非法即抛中文错误）。
 *  ctx（Task 5 起）：background / callerInstanceId——桥接线在 Task 10 填充，
 *  既有 4 参调用缺省 undefined，行为不变 */
export async function executeResourceOp(
  op: string,
  args: unknown,
  workspaceId: string,
  deps?: ResourceOpDeps,
  ctx?: OpContext,
): Promise<unknown> {
  if (!(RESOURCE_OP_NAMES as readonly string[]).includes(op)) {
    throw new Error(`未知 resource op: ${op}`);
  }
  const a = (args ?? {}) as Record<string, unknown>;
  switch (op) {
    case 'list': return opList(a['type'], workspaceId);
    case 'createAgent': return opCreateAgent(a, workspaceId);
    case 'addMember': return opAddMember(a, workspaceId);
    case 'createSkill': return opCreateSkill(a);
    case 'updateSkill': return opUpdateSkill(a);
    case 'createMcp': return opCreateMcp(a, deps);
    case 'updateMcp': return opUpdateMcp(a, deps);
    case 'createTeam': return opCreateTeam(a, workspaceId);
    case 'listModels': return opListModels();
    case 'describeAgent': return opDescribeAgent(a, workspaceId, ctx);
    case 'updateCapabilities': return opUpdateCapabilities(a, workspaceId, ctx);
    case 'updateProfile': return opUpdateProfile(a, workspaceId, ctx);
    case 'installSkill': return opInstallSkill(a, workspaceId, ctx?.installPrep);
    default: throw new Error(`未知 resource op: ${op}`);
  }
}

// ── list ──
// MCP 段用 listRegistered（mcp_definitions 全量同步读）而非 resource/library 的
// listResources——后者是 async 且会触发 catalog/hub 目录聚合（浏览面语义），
// 会话内 op 只需要「已配」清单（配置面语义），同步读零网络依赖。
function opList(typeFilter: unknown, workspaceId: string): ResourceListResult {
  const t = typeof typeFilter === 'string' ? typeFilter : undefined;
  const need = (x: string): boolean => t === undefined || t === x;
  const result: ResourceListResult = {};
  // 插件总闸的名单排除（2026-12-05 插件总闸覆盖插件智能体，设计 §3.3(c)）：所属插件在本工作空间
  // 已停用的插件智能体不列（agents 与 members 两段）。agents 段的清单是全库的定义（listAgentDefinitions
  // 不传工作空间时没带原因），所以按本 op 的 workspaceId 现判——定义是全局的、启停按工作空间。
  if (need('agents')) {
    result.agents = listAgentDefinitions()
      .filter((d) => agentUnavailableReason(d.id, workspaceId) === null)
      .map((d) => ({
        id: d.id, slug: d.slug, name: d.name, source: d.source,
        modelConfigured: Boolean(d.modelProviderId),
      }));
  }
  if (need('members')) {
    // 只列可用成员（listAvailableMembers——可用性过滤表达式只此一份；成员行自带现算的 unavailableReason，
    // listMembers 只回本工作空间的成员）
    result.members = listAvailableMembers(workspaceId)
      .map((m) => ({
        instanceId: m.instanceId, definitionId: m.agentDefinitionId,
        name: m.agentName, running: m.lastRunning,
      }));
  }
  if (need('skills')) {
    // 分类经 loadSkillCategoryDeps 一次装配（分类表 + 插件清单各自降级），逐行派生；
    // 走读侧 resolveSkillCategory 而不是 setSkillCategory——后者是写入口会广播。
    // 来源标签经 library 的单点换算（F1）：skill_definitions 行可能是 hub 已装，
    // 分类键必须与资源库行 id（详情面板写分类用的那个）同源。
    const categoryDeps = loadSkillCategoryDeps();
    result.skills = listInstalledSkills().map((s) => {
      const source = installedSkillLibrarySource(s);
      return {
        slug: s.slug, name: s.name, source,
        category: resolveSkillCategory(source, s.slug, categoryDeps),
      };
    });
  }
  if (need('mcps')) {
    // spec §5.1：name + transport + 启停态（字段名对齐 RegisteredMcp 真实形状）
    result.mcps = listRegistered().map((m) => ({
      name: m.name,
      transport: m.transport,
      enabled: m.enabled,
    }));
  }
  if (need('teams')) {
    result.teams = listTeams(workspaceId).map((tm) => ({
      id: tm.id, name: tm.name, leaderInstanceId: tm.leaderInstanceId,
      memberInstanceIds: tm.members.map((m) => m.instanceId),
    }));
  }
  if (need('pluginTools')) {
    // 2026-11-19：插件工具清单暴露（授权 ref 即 fullName）——此前 agent 只能
    // 靠 grep 文档猜插件工具名（用户实证卡死链路的起点）
    result.pluginTools = listAssembledToolDefs(workspaceId).map((t) => ({
      pluginId: t.pluginId, pluginName: t.pluginName,
      toolName: t.toolName, fullName: t.fullName,
    }));
  }
  return result;
}

// ── describeAgent（读面，spec §5.1）──
/** describe_agent 里「该成员用哪个模型」的一段（spec 2026-12-15-member-session-model-override §5.3 #12） */
export interface DescribeAgentModel {
  providerId: string;
  modelName: string;
  /** 命中那一层的思维配置；null = 该层留空（跟随模型级） */
  thinkingJson: MemberModelRef['thinkingJson'];
  /** 会话临时 / 成员配置 / 定义——三层里命中的那一层 */
  source: 'session' | 'member' | 'definition';
}

export interface DescribeAgentResult {
  /** 定义自身的档案——模型两个字段是**定义上**的值（成员单独配置了模型时与实际使用的不一致，实际模型看 model） */
  definition: { id: string; slug: string; name: string; source: string; modelProviderId: string | null; modelName: string;
    defaultTools: Array<{ kind: string; ref: string }>; defaultMcps: McpRef[]; defaultSkills: SkillRef[];
    deniedTools: string[] };
  member: { instanceId: string; running: boolean };
  /**
   * 该成员实际使用的模型（spec 2026-12-15-member-session-model-override §5.3 #12）：ctx 带
   * sessionId 时 = 它在**本会话**的实际模型（会话临时 ?? 成员配置 ?? 定义），否则到成员配置
   * 这一层（会话临时模型按会话存，不知道会话就不报）；三层都没有 → null（未配置）。
   */
  model: DescribeAgentModel | null;
  /** 成员单独配置的模型（工作空间级）；null = 跟随定义 */
  modelOverride: MemberModelRef | null;
  effective: { tools: string[]; mcps: string[]; skills: string[] };
  attribution: { fromDefinition: string[]; fromWorkspace: string[]; memberAdded: string[]; memberRemoved: string[] };
  otherWorkspaceMembers: number;
}

/** agent 入参解析（describe/updateCapabilities/updateProfile 共用）：instanceId → 成员表 definitionId 匹配 → slug 反查 */
export function resolveAgentTarget(agent: string, workspaceId: string): { member: WorkspaceAgentMember; def: AgentDefinition } | null {
  const byInstance = getMemberByInstanceId(agent);
  if (byInstance) {
    const def = getAgentDefinition(byInstance.agentDefinitionId);
    if (def) return { member: byInstance, def };
    return null;
  }
  const byDefId = listMembers(workspaceId).find((m) => m.agentDefinitionId === agent);
  if (byDefId) {
    const def = getAgentDefinition(byDefId.agentDefinitionId);
    if (def) return { member: byDefId, def };
  }
  const bySlugDef = listAgentDefinitions().find((d) => d.slug === agent);
  if (bySlugDef) {
    const m = listMembers(workspaceId).find((x) => x.agentDefinitionId === bySlugDef.id);
    if (m) return { member: m, def: bySlugDef };
  }
  return null;
}

/**
 * 该成员「实际使用的模型」——模型字段只经解析链取（不读定义的模型字段）：
 * 知道发起 op 的会话 → resolveTurnModel（会话临时 ?? 成员配置 ?? 定义）；不知道 →
 * resolveMemberModel（成员配置 ?? 定义）。
 */
function describeAgentModel(instanceId: string, sessionId: string | undefined): DescribeAgentModel | null {
  const resolved = sessionId !== undefined ? resolveTurnModel(sessionId, instanceId) : resolveMemberModel(instanceId);
  if (!resolved) return null;
  return {
    providerId: resolved.providerId,
    modelName: resolved.modelName,
    thinkingJson: resolved.thinkingJson,
    source: resolved.source,
  };
}

function opDescribeAgent(a: Record<string, unknown>, workspaceId: string, ctx?: OpContext): DescribeAgentResult {
  const key = str(a['agent'], 'agent');
  const target = resolveAgentTarget(key, workspaceId);
  if (!target) throw new Error(`未找到 agent 成员: ${key}（可先 resource_list 查询真实 instanceId/slug）`);
  const { member, def } = target;
  const alloc = readAllocationLayer(member.workspaceId);
  const deltas = readAssignmentDeltas(member.instanceId);
  const merged = mergeCapabilities(def, alloc, deltas);
  const defRefs = [
    ...def.defaultTools.map((t) => t.ref),
    ...def.defaultMcps.map((m) => m.ref),
    ...def.defaultSkills.map((s) => s.ref),
  ];
  const wsRefs = [...alloc.tools, ...alloc.mcps, ...alloc.skills];
  const otherWs = getDb()
    .prepare('SELECT COUNT(DISTINCT workspace_id) AS n FROM workspace_agent_members WHERE agent_definition_id = ? AND workspace_id != ?')
    .get(def.id, member.workspaceId) as { n: number };
  return {
    definition: {
      id: def.id, slug: def.slug, name: def.name, source: def.source,
      modelProviderId: def.modelProviderId, modelName: def.modelName,
      defaultTools: def.defaultTools, defaultMcps: def.defaultMcps, defaultSkills: def.defaultSkills,
      deniedTools: def.deniedTools ?? [],
    },
    member: { instanceId: member.instanceId, running: member.lastRunning },
    model: describeAgentModel(member.instanceId, ctx?.sessionId),
    // 成员单独配置的模型：成员行读取时已现算（rowToMember），不再点查
    modelOverride: member.modelOverride ?? null,
    effective: { tools: merged.tools, mcps: merged.mcps, skills: merged.skills },
    attribution: {
      fromDefinition: defRefs,
      fromWorkspace: wsRefs.filter((r) => !defRefs.includes(r)),
      memberAdded: [...deltas.addedTools, ...deltas.addedMcps, ...deltas.addedSkills, ...deltas.addedPluginTools],
      memberRemoved: [...deltas.removedTools, ...deltas.removedMcps, ...deltas.removedSkills, ...deltas.removedPluginTools],
    },
    otherWorkspaceMembers: otherWs.n,
  };
}

// ── updateCapabilities（写面，spec 2026-11-12 §5.2/§6/§8——member delta 落
//    Layer 3 / definition 落 def.default*，restart 三行接线）──

/** update_capabilities 返回。restart 相关键互斥出现（2026-12-02 池内换芯设计 §3.3）：
 *  deferred → needsRestart:true；auto+自身 → effectiveFrom:'next-turn'；
 *  auto+他人在跑 → restarted:true（含义 = 运行时已重配置，不再停机）；
 *  auto+未在跑 → needsRestart:false */
export interface UpdateCapabilitiesResult {
  appliedTo: 'member' | 'definition';
  changed: { adds: string[]; removes: string[] };
  effective: { tools: string[]; mcps: string[]; skills: string[]; deniedTools: string[]; grantedPlugin: string[] };
  /** true = 运行时已池内重配置（2026-12-02 设计 D10：字段名与值不变，不再停机） */
  restarted?: boolean;
  needsRestart?: boolean;
  effectiveFrom?: 'next-turn';
  /** 部分作用域重配置失败时的如实提示（D19）——字段可加，D10 允许 */
  notice?: string;
  /**
   * OBS-1：目标是「有效成员 >1 会话」的 leader 且本次重配置（或 deferred
   * 且仍在跑）时，给出「派发工具面随重配置生效」提示。dispatch 快照随 spawn
   * 定型（spec §4.7），重配置在换能力面的同时按新配置重算派发面。
   */
  dispatchNotice?: string;
  /** 已尝试重配置的实例数（候选口径——部分作用域失败时计数同样偏大，D10 字段名不变） */
  stoppedInstances?: number;
  otherWorkspaceMembers: number;
}

/** add/remove 归一：四字段缺省空数组，出现即须为字符串数组（返回全字段必填形状） */
function normDelta(v: unknown, field: string): Required<CapabilityDeltaInput> {
  if (v === undefined) return { skills: [], mcps: [], tools: [], pluginTools: [] };
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new Error(`${field} 必须为 { skills?, mcps?, tools?, pluginTools? } 对象`);
  }
  const r = v as Record<string, unknown>;
  const refs = (x: unknown, k: string): string[] => (x === undefined ? [] : strArray(x, `${field}.${k}`));
  return {
    skills: refs(r['skills'], 'skills'),
    mcps: refs(r['mcps'], 'mcps'),
    tools: refs(r['tools'], 'tools'),
    pluginTools: refs(r['pluginTools'], 'pluginTools'),
  };
}

/** 成员级插件授权基线（spec §6 公式）：授权通道（ws allocation ∪ def.defaultTools）
 *  中的 plugin: refs，剔除被 def.deniedTools 模式串命中者（toolRefMatches 同款语义） */
function pluginGrantBaseline(def: AgentDefinition, allocTools: string[]): string[] {
  const denied = def.deniedTools ?? [];
  return [...new Set([...allocTools, ...def.defaultTools.map((t) => t.ref)])]
    .filter((r) => r.startsWith('plugin:') && !toolRefMatches(r, denied));
}

/** 成员级插件授权现状——与 spawn 真值同源（spawn-helpers grant-set 口径）：
 *  候选 = merged.tools 的 plugin: refs ∪ addedPluginTools（re-enable 行），
 *  deny 侧 = merged.deniedTools = (def禁 ∪ removed) − added（added 可抵消
 *  def 禁——另拼 removed ∪ defDenied 会擦除 re-enable 行）。
 *  applyCapabilityDelta 的 EffectiveState.grantedPlugin 入参 */
function pluginGrantedFrom(merged: MergedCapabilities, addedPluginTools: string[]): string[] {
  const candidates = [...new Set([...merged.tools.filter((r) => r.startsWith('plugin:')), ...addedPluginTools])];
  return candidates.filter((p) => !toolRefMatches(p, merged.deniedTools));
}

/** 重配置部分失败时的 LLM 可见提示（D19：如实告知，不谎报「已重配置」）。
 *  失败详情在主进程日志（按作用域 key warn 留痕），这里只给结论与后果。 */
const RECONFIG_PARTIAL_FAILURE_NOTICE =
  '部分作用域重配置失败（见主进程日志），下一回合可能仍是旧配置';

/** `callerReconfigureNow` 的返回：即时重配置已发起（`'next-turn'` 语义立即成立）+
 *  失败的作用域键清单（D19：非空 = 调用方须给结果附 notice，不谎报「已重配置」） */
interface CallerReconfigureResult {
  effectiveFrom: 'next-turn';
  failed: string[];
}

/** 发起者豁免时的即时重配置（2026-12-02 池内换芯设计 §3.3——原 respawn-on-idle
 *  归零边沿已退役）：caller 是该定义的运行成员 → 动态 import 池内重配置并返回
 *  `{ effectiveFrom: 'next-turn', failed }`（在跑回合不受影响，下一轮生效——'next-turn'
 *  语义立即成立；failed 非空表示部分作用域重算失败，调用方据此附 notice，D19）；
 *  否则返回 undefined。member 分支自改同款模式（动态 import 打破
 *  runtime-registry → runtime-spawner → resource-ops-bridge → 本模块 回环） */
async function callerReconfigureNow(defId: string, ctx: OpContext | undefined): Promise<CallerReconfigureResult | undefined> {
  const caller = ctx?.callerInstanceId;
  if (caller === undefined) return undefined;
  if (getMemberByInstanceId(caller)?.agentDefinitionId !== defId) return undefined;
  if (!isAgentRunning(caller)) return undefined;
  const { reconfigureMemberRuntime } = await import('./runtime-registry');
  const failed = await reconfigureMemberRuntime(caller);
  return { effectiveFrom: 'next-turn', failed };
}

/** 技能更新后的全局池内重配置（触发源补全，2026-12-02 设计附录 A 已知限制
 *  收口——此前只靠冷启动生效）：写操作已成功返回给调用方，重配置 fire-and-forget
 *  后台进行——在线成员经 reconfigureAllRunningMembers 池内换芯，尚未建立的
 *  作用域首次拉起自然读到新配置。失败不回滚、不让 op 报错：逐作用域失败已在
 *  runtime-registry 留痕，这里补一条失败清单汇总 warn（T2 口径）；意外拒绝走
 *  catch 兜底 warn。动态 import 打破 runtime-registry → runtime-spawner →
 *  resource-ops-bridge → 本模块 回环。（曾是技能 / MCP 更新共用出口——MCP 的
 *  两个调用点已随修复波 Important 1 拆除：MCP 连接字段编辑对 AGENT_CONFIG 是
 *  零增量，生效靠 updateMcpEntry 内的池驱逐，重配置是无效代际。） */
function reconfigureAfterResourceWrite(
  subject: '技能更新',
  target: { slug?: string },
): void {
  void import('./runtime-registry')
    .then(({ reconfigureAllRunningMembers }) => reconfigureAllRunningMembers())
    .then((failed) => {
      if (failed.length === 0) return;
      logger.warn(`${subject}后的重配置部分失败（已写入，下一轮可能仍是旧配置）`, {
        ...target,
        failedScopeCount: failed.length,
        failedScopes: failed.slice(0, 3),
      });
    })
    .catch((err) =>
      logger.warn(`${subject}后的重配置失败（已写入）`, {
        ...target,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
}

/** 能力引用校验（单一真相源，F3 前置）：聚合 add/remove 全部非法引用一次抛出
 *  （零写库）。两个消费点共用——桥侧确认门前置（幽灵 ref 直接回错不弹卡，
 *  用户不为注定失败的变更做裁决）与本 op 内部（纵深防御：executor 直调路径
 *  仍 fail-fast）。入参取原始 unknown：内部先经 normDelta 形状归一，形状错误
 *  与非法引用同口径先验 */
export async function validateCapabilityRefs(addRaw: unknown, removeRaw: unknown, workspaceId: string): Promise<void> {
  const add = normDelta(addRaw, 'add');
  const remove = normDelta(removeRaw, 'remove');
  const invalid: string[] = [];
  const toolLike = [...add.tools, ...remove.tools, ...add.pluginTools, ...remove.pluginTools];
  if (toolLike.length > 0) {
    // 动态 import：known-tool-names 静态链牵 plugin 装配目录，沿本文件 runtime 边界动态纪律
    const { collectKnownToolNames } = await import('./known-tool-names');
    const known = collectKnownToolNames(workspaceId);
    for (const t of [...add.tools, ...remove.tools]) if (!known.has(t)) invalid.push(`tool=${t}`);
    for (const p of [...add.pluginTools, ...remove.pluginTools]) if (!known.has(p)) invalid.push(`pluginTool=${p}`);
  }
  if (add.skills.length + remove.skills.length > 0) {
    const slugs = new Set(listInstalledSkills().map((s) => s.slug));
    for (const s of [...add.skills, ...remove.skills]) if (!slugs.has(s)) invalid.push(`skill=${s}`);
  }
  if (add.mcps.length + remove.mcps.length > 0) {
    const names = new Set(listRegistered().map((m) => m.name));
    for (const m of [...add.mcps, ...remove.mcps]) if (!names.has(m)) invalid.push(`mcp=${m}`);
  }
  if (invalid.length > 0) {
    // 2026-11-19：pluginTool 非法给专属可执行指引——用户实证 agent 被「resource_list
    // 查可用清单」指去后仍查不到插件工具名（清单里没有该 type），转而 grep 文档卡死
    const hasPluginTool = invalid.some((x) => x.startsWith('pluginTool='));
    const hint = hasPluginTool
      ? '（插件工具清单用 resource_list type=pluginTools 获取，授权 ref 用 fullName，如 plugin:db-pro/query；整插件授权可用 plugin:<id>/*）'
      : '（可先 resource_list 查询可用清单）';
    throw new Error(`非法引用: ${invalid.join(', ')}${hint}`);
  }
}

async function opUpdateCapabilities(
  a: Record<string, unknown>,
  workspaceId: string,
  ctx?: OpContext,
): Promise<UpdateCapabilitiesResult> {
  const key = str(a['agent'], 'agent');
  // 形状先验：scope / restart 枚举值非法即抛（缺省 member / auto）
  const scope = a['scope'] === undefined ? 'member' : a['scope'];
  if (scope !== 'member' && scope !== 'definition') throw new Error(`scope 必须为 'member' 或 'definition'`);
  const restart = a['restart'] === undefined ? 'auto' : a['restart'];
  if (restart !== 'auto' && restart !== 'deferred') throw new Error(`restart 必须为 'auto' 或 'deferred'`);
  const add = normDelta(a['add'], 'add');
  const remove = normDelta(a['remove'], 'remove');
  const totalRefs =
    add.tools.length + add.mcps.length + add.skills.length + add.pluginTools.length +
    remove.tools.length + remove.mcps.length + remove.skills.length + remove.pluginTools.length;
  if (totalRefs === 0) throw new Error('add 与 remove 至少其一须含非空引用（skills/mcps/tools/pluginTools）');

  const target = resolveAgentTarget(key, workspaceId);
  if (!target) throw new Error(`未找到 agent 成员: ${key}（可先 resource_list 查询真实 instanceId/slug）`);
  const { member, def } = target;

  // ref 校验 fail-fast（零写库）：validateCapabilityRefs 单一真相源——桥侧确认
  // 门已前置同一校验，此处纵深防御（executor 直调 / 前置漏网路径仍到位）
  await validateCapabilityRefs(add, remove, workspaceId);

  const otherWs = getDb()
    .prepare('SELECT COUNT(DISTINCT workspace_id) AS n FROM workspace_agent_members WHERE agent_definition_id = ? AND workspace_id != ?')
    .get(def.id, member.workspaceId) as { n: number };
  const changed = {
    adds: [...add.tools, ...add.mcps, ...add.skills, ...add.pluginTools],
    removes: [...remove.tools, ...remove.mcps, ...remove.skills, ...remove.pluginTools],
  };

  if (scope === 'definition') {
    if (def.source === 'builtin') {
      throw new Error('builtin 预设定义只读。给成员调整能力用默认 member scope 即可；改定义请在资源库 UI（自定义 agent）');
    }
    if (add.pluginTools.length + remove.pluginTools.length > 0) {
      throw new Error('definition scope 不支持 pluginTools（插件工具授权是成员级语义，请用默认 member scope）');
    }
    // 终态 = (def 现有 refs ∪ add) − remove；映射回 {kind,ref} 时既有条目保原形状
    const toolByRef = new Map(def.defaultTools.map((t) => [t.ref, t]));
    const mcpByRef = new Map(def.defaultMcps.map((m) => [m.ref, m]));
    const skillByRef = new Map(def.defaultSkills.map((s) => [s.ref, s]));
    const nextTools = subtract(union(def.defaultTools.map((t) => t.ref), add.tools), remove.tools);
    const nextMcps = subtract(union(def.defaultMcps.map((m) => m.ref), add.mcps), remove.mcps);
    const nextSkills = subtract(union(def.defaultSkills.map((s) => s.ref), add.skills), remove.skills);
    updateAgentDefinition({
      id: def.id,
      defaultTools: nextTools.map((r) => toolByRef.get(r) ?? { kind: 'builtin', ref: r }),
      defaultMcps: nextMcps.map((r) => mcpByRef.get(r) ?? { kind: 'mcp', ref: r }),
      defaultSkills: nextSkills.map((r) => skillByRef.get(r) ?? { kind: 'skill', ref: r }),
    });
    // 定义级配置变更只进 AGENT_CONFIG（2026-12-02 池内换芯设计 §3.3）——运行
    // 实例池内重配置、不再停机；发起者自身若是该定义的运行成员则豁免批量
    // 重配置（caller 正等 op 回包），由 callerReconfigureNow 即时重配置
    const reconfigured = await reconfigureRunningInstancesByDefinition(def.id, { excludeInstanceId: ctx?.callerInstanceId });
    const callerReconfig = await callerReconfigureNow(def.id, ctx);
    const effectiveFrom = callerReconfig?.effectiveFrom;
    // D19 / T2：批量重配置（其它运行实例）或发起者自身即时重配置任一有失败，都
    // 如实附 notice；同一句文案最多出现一次（两处都失败不重复）
    const hasPartialFailure =
      reconfigured.failedScopes.length > 0
      || (callerReconfig !== undefined && callerReconfig.failed.length > 0);
    const partialFailureNotice = hasPartialFailure ? RECONFIG_PARTIAL_FAILURE_NOTICE : undefined;
    // 审计（F3 T5③）：对齐 member 分支审计面，definition 分支补记 op/defId/重配置实例数
    logger.info('会话内更新定义能力', {
      op: 'updateCapabilities', defId: def.id, reconfiguredInstances: reconfigured.attempted.length,
      ...(effectiveFrom !== undefined && { effectiveFrom }),
    });
    const defDenied = def.deniedTools ?? [];
    const result: UpdateCapabilitiesResult = {
      appliedTo: 'definition',
      changed,
      effective: {
        tools: nextTools,
        mcps: nextMcps,
        skills: nextSkills,
        deniedTools: defDenied,
        grantedPlugin: nextTools.filter((r) => r.startsWith('plugin:') && !toolRefMatches(r, defDenied)),
      },
      stoppedInstances: reconfigured.attempted.length,
      otherWorkspaceMembers: otherWs.n,
      ...(effectiveFrom !== undefined && { effectiveFrom }),
    };
    if (a['restart'] !== undefined) {
      const restartNotice = 'definition 分支只重配置不停机：restart 参数已忽略（其它运行实例池内重配置，下一轮生效）'
        + (effectiveFrom !== undefined ? '；发起者自身已即时重配置，在跑回合不受影响' : '');
      // 两个来源都要保留：restart 参数被忽略的说明 + 失败如实提示（不互相覆盖）
      result.notice = partialFailureNotice !== undefined
        ? `${restartNotice}；${partialFailureNotice}`
        : restartNotice;
    } else if (partialFailureNotice !== undefined) {
      result.notice = partialFailureNotice;
    }
    return result;
  }

  // member 分支：基线 = def ∪ ws allocation；现状 = 三层合并后的生效面（读面同链）
  const alloc = readAllocationLayer(member.workspaceId);
  const oldDeltas = readAssignmentDeltas(member.instanceId);
  const merged = mergeCapabilities(def, alloc, oldDeltas);
  const baseGrantedPlugin = pluginGrantBaseline(def, alloc.tools);
  const grantedPlugin = pluginGrantedFrom(merged, oldDeltas.addedPluginTools);
  const newDeltas = applyCapabilityDelta(
    {
      tools: union(def.defaultTools.map((t) => t.ref), alloc.tools),
      mcps: union(def.defaultMcps.map((m) => m.ref), alloc.mcps),
      skills: union(def.defaultSkills.map((s) => s.ref), alloc.skills),
      baseGrantedPlugin,
    },
    { tools: merged.tools, mcps: merged.mcps, skills: merged.skills, grantedPlugin },
    { add, remove },
  );
  setAssignmentDeltas(member.instanceId, newDeltas);

  // 写后重算生效面（Layer 3 已换新 deltas——与 describeAgent 读面同口径）
  const mergedAfter = mergeCapabilities(def, alloc, newDeltas);
  const grantedAfter = pluginGrantedFrom(mergedAfter, newDeltas.addedPluginTools);

  // restart 三行接线（2026-12-02 池内换芯设计 §3.3 / D10，仅 member 分支）：
  // 配置变更不再停机——自改与他人一律池内重配置；restarted 含义 = 运行时已重配置
  let restarted: boolean | undefined;
  let needsRestart: boolean | undefined;
  let effectiveFrom: 'next-turn' | undefined;
  // D19：重算失败时如实附 notice（此前 restarted / 'next-turn' 会在 keytar 失败
  // 或 def 无 provider 时对 agent 说谎）
  let reconfigNotice: string | undefined;
  if (restart === 'deferred') {
    needsRestart = true;
  } else if (ctx?.callerInstanceId === member.instanceId) {
    // 自改：绝不 mid-call 杀自己——池内重配置（在跑回合跑完旧配置，下一轮生效）
    const { reconfigureMemberRuntime } = await import('./runtime-registry');
    const failed = await reconfigureMemberRuntime(member.instanceId);
    if (failed.length > 0) reconfigNotice = RECONFIG_PARTIAL_FAILURE_NOTICE;
    effectiveFrom = 'next-turn';
  } else if (isAgentRunning(member.instanceId)) {
    // 他人在跑：池内重配置（新配置下一轮生效；在跑回合不中断）。
    // 动态 import 打破 runtime-registry → runtime-spawner → resource-ops-bridge →
    // 本模块 回环
    const { reconfigureMemberRuntime } = await import('./runtime-registry');
    const failed = await reconfigureMemberRuntime(member.instanceId);
    if (failed.length > 0) reconfigNotice = RECONFIG_PARTIAL_FAILURE_NOTICE;
    restarted = true;
  } else {
    needsRestart = false;
  }

  // OBS-1 提示层：目标是多成员会话 leader 且本次重配置（或 deferred 且
  // 仍在跑）时，告知派发工具面随重配置生效——不触发任何停机机制
  let dispatchNotice: string | undefined;
  if (
    restarted === true ||
    effectiveFrom !== undefined ||
    (needsRestart === true && isAgentRunning(member.instanceId))
  ) {
    if (buildDispatchSnapshot(member.workspaceId, member.instanceId).isLeader) {
      dispatchNotice =
        restarted === true
          ? '该成员是团队 leader：运行时已按新配置重配置——dispatch 快照随新配置进程重算，下一回合起生效'
          : effectiveFrom !== undefined
            ? '该成员是团队 leader：本回合结束后下一回合即按新配置运行（运行时已重配置，dispatch 快照随新配置进程重算）'
            : '该成员是团队 leader：本次为延后生效（restart=deferred，未重配置）——派发（dispatch）工具面待下次重配置后生效';
    }
  }

  logger.info('会话内更新成员能力', { instanceId: member.instanceId, defId: def.id, appliedTo: 'member' });
  return {
    appliedTo: 'member',
    changed,
    effective: {
      tools: mergedAfter.tools,
      mcps: mergedAfter.mcps,
      skills: mergedAfter.skills,
      deniedTools: mergedAfter.deniedTools,
      grantedPlugin: grantedAfter,
    },
    ...(restarted !== undefined && { restarted }),
    ...(needsRestart !== undefined && { needsRestart }),
    ...(effectiveFrom !== undefined && { effectiveFrom }),
    ...(reconfigNotice !== undefined && { notice: reconfigNotice }),
    ...(dispatchNotice !== undefined && { dispatchNotice }),
    otherWorkspaceMembers: otherWs.n,
  };
}

// ── updateProfile（写面，spec §5.3——定义档案/禁用串整列覆盖；builtin 只读保护；
//    写后运行实例池内重配置、不再停机，无 restart 接线故不需要 ctx）──
//    2026-12-15（成员级模型配置 §7.3）：model 块改写**调用目标成员的配置**（工作空间级，
//    不碰定义）；其余字段仍写定义。

/** update_profile 对 builtin 定义的拒绝理由（updateCapabilities 的 definition 分支有自己更贴切的指路文案，不共用这一句） */
const BUILTIN_DEFINITION_READ_ONLY =
  'builtin 预设定义只读。给成员调整能力请用 update_agent_capabilities（默认 member scope）；改定义请在资源库 UI（自定义 agent）';

/** update_profile 返回（definition=写后读回行，本次没改定义级字段时即当前行；
 *  stoppedInstances=已尝试重配置的实例数——候选口径，部分失败时计数同样偏大，字段名保持
 *  原名——2026-12-02 设计 D10） */
export interface UpdateProfileResult {
  definition: AgentDefinition;
  stoppedInstances: number;
  /** 发起者自身是该定义的运行成员时出现：已即时池内重配置，在跑回合不受影响 */
  effectiveFrom?: 'next-turn';
  /** 部分作用域重配置失败时的如实提示（D19；D10 允许加字段） */
  notice?: string;
  /**
   * model 块的落位（spec 2026-12-15-member-session-model-override §7.3）：模型是成员级配置，
   * 写的是该成员在本工作空间的配置、不是定义——出现即表示本次写入了。向用户复述时以它
   * 为准，不要拿 definition 上的模型字段当结果。
   */
  model?: { appliedTo: 'member'; instanceId: string; providerId: string; modelName: string };
}

async function opUpdateProfile(a: Record<string, unknown>, workspaceId: string, ctx?: OpContext): Promise<UpdateProfileResult> {
  const key = str(a['agent'], 'agent');
  const target = resolveAgentTarget(key, workspaceId);
  if (!target) throw new Error(`未找到 agent 成员: ${key}（可先 resource_list 查询真实 instanceId/slug）`);
  const { member, def } = target;

  // 形状先验：可选字段出现即须为字符串（undefined=不改，透传 updateAgentDefinition 同语义）
  const name = a['name'] === undefined ? undefined : str(a['name'], 'name');
  const description = a['description'] === undefined ? undefined : str(a['description'], 'description');
  const systemPrompt = a['systemPrompt'] === undefined ? undefined : str(a['systemPrompt'], 'systemPrompt');
  const iconEmoji = a['iconEmoji'] === undefined ? undefined : str(a['iconEmoji'], 'iconEmoji');
  const deniedTools = a['deniedTools'] === undefined ? undefined : strArray(a['deniedTools'], 'deniedTools');
  const definitionFields = {
    ...(name !== undefined && { name }),
    ...(description !== undefined && { description }),
    ...(systemPrompt !== undefined && { systemPrompt }),
    ...(iconEmoji !== undefined && { iconEmoji }),
    ...(deniedTools !== undefined && { deniedTools }),
  };
  // 是否带定义级字段——与确认载荷同一条规则（profileTouchesDefinition）：卡片说的是「成员目标」
  // 的那次调用，这里就一定是定义零写入
  const touchesDefinition = profileTouchesDefinition(a);
  // builtin 预设定义只读：带了任何定义级字段一律拒绝（在 model 校验之前——与此前同序，
  // 拒绝理由不因 model 写得对不对而变）
  if (def.source === 'builtin' && touchesDefinition) {
    throw new Error(BUILTIN_DEFINITION_READ_ONLY);
  }

  // model 块：出现即整体生效——providerId 必非空且须存在（友好报错优于 FK 中止，opCreateAgent 同口径）。
  // 落成员配置（spec 2026-12-15 §7.3）：思维配置留空 = 跟随模型级（工具入参不带思维配置）
  let model: MemberModelRef | undefined;
  if (a['model'] !== undefined) {
    if (typeof a['model'] !== 'object' || a['model'] === null || Array.isArray(a['model'])) {
      throw new Error('model 必须为 { providerId, modelName } 对象');
    }
    const m = a['model'] as Record<string, unknown>;
    model = {
      providerId: str(m['providerId'], 'model.providerId'),
      modelName: str(m['modelName'], 'model.modelName'),
      thinkingJson: null,
    };
    if (!getProvider(model.providerId)) throw new Error(`供应商不存在: ${model.providerId}`);
  }
  // builtin 只带 model 放行（模型是成员级配置，与成员级调整能力同性质——定义零写入）；
  // 一个字段都不带仍拒：放行的只有「只带 model」
  if (def.source === 'builtin' && model === undefined) {
    throw new Error(BUILTIN_DEFINITION_READ_ONLY);
  }

  // 先校验后写（上面全部通过才落库）；定义级字段有才写
  const updated = touchesDefinition
    ? updateAgentDefinition({ id: def.id, ...definitionFields })
    : def;
  if (model !== undefined) writeMemberModelOverride(member.instanceId, model);

  // 重配置（改配置不停机——2026-12-02 设计 §3.3；在跑回合不变，下一轮生效）：
  //   1. 写了定义级字段 → 该定义的全部运行成员池内重配置（发起者除外，见 2）
  //   2. 发起者自身是该定义的运行成员 → 即时池内重配置（caller 正等回包，绝不 mid-call 杀自己）
  //   3. model 落在**别的**成员上且本次没写定义级字段（写了的话第 1 步已按新配置重配过它）
  //      → 目标在线才需要即时重配置
  const callerIsTarget = ctx?.callerInstanceId === member.instanceId;
  const reconfigured = touchesDefinition
    ? await reconfigureRunningInstancesByDefinition(def.id, { excludeInstanceId: ctx?.callerInstanceId })
    : { attempted: [] as string[], failedScopes: [] as string[] };
  const callerReconfig = await callerReconfigureNow(def.id, ctx);
  const effectiveFrom = callerReconfig?.effectiveFrom;
  let targetReconfigured = false;
  let targetFailed: string[] = [];
  if (model !== undefined && !touchesDefinition && !callerIsTarget && isAgentRunning(member.instanceId)) {
    // 动态 import 打破 runtime-registry → runtime-spawner → resource-ops-bridge → 本模块 回环
    const { reconfigureMemberRuntime } = await import('./runtime-registry');
    targetFailed = await reconfigureMemberRuntime(member.instanceId);
    targetReconfigured = true;
  }
  // D19 / T2：批量重配置（其它运行实例）、发起者自身即时重配置、目标成员即时重配置任一有
  // 失败，都如实附 notice；同一句文案最多出现一次（与 member / definition 分支同一常量）
  const hasPartialFailure =
    reconfigured.failedScopes.length > 0
    || (callerReconfig !== undefined && callerReconfig.failed.length > 0)
    || targetFailed.length > 0;
  const partialFailureNotice = hasPartialFailure ? RECONFIG_PARTIAL_FAILURE_NOTICE : undefined;
  const stoppedInstances = reconfigured.attempted.length + (targetReconfigured ? 1 : 0);
  logger.info('会话内更新 agent 档案', {
    op: 'updateProfile', defId: def.id, memberId: member.instanceId,
    touchesDefinition, modelChanged: model !== undefined,
    reconfiguredInstances: stoppedInstances,
    ...(effectiveFrom !== undefined && { effectiveFrom }),
  });
  return {
    definition: updated,
    stoppedInstances,
    ...(effectiveFrom !== undefined && { effectiveFrom }),
    ...(partialFailureNotice !== undefined && { notice: partialFailureNotice }),
    ...(model !== undefined && {
      model: {
        appliedTo: 'member',
        instanceId: member.instanceId,
        providerId: model.providerId,
        modelName: model.modelName,
      },
    }),
  };
}

// ── createAgent（与 UI 导入链 agent.createFromYaml 同语义：parse → 冲突拒绝 →
//    createCustomDef（含 defaultChatModel 兜底 + SAFE_MINIMUM_TOOLS 缺省））──
async function opCreateAgent(a: Record<string, unknown>, workspaceId: string): Promise<CreateAgentResult> {
  const manifestYaml = str(a['manifestYaml'], 'manifestYaml');
  const addToWorkspace = a['addToWorkspace'] === true;
  const parsed = parseAgentManifest(manifestYaml); // 校验失败抛逐字段错误（agent 可修后重试）
  if (!isValidSlug(parsed.slug)) throw new Error(`非法 slug: ${parsed.slug}`);
  // v25 定义全局化：任何 source 同 slug 即冲突（spec §5.2）——不做静默后缀
  const clash = listAgentDefinitions().find((d) => d.slug === parsed.slug);
  if (clash) {
    throw new Error(`slug 已存在: ${parsed.slug}（id=${clash.id}, source=${clash.source}）——请换 slug 或先在资源库管理既有定义`);
  }
  // 显式模型入参可选；providerId 显式时校验存在（友好报错优于 FK 中止）
  let modelProviderId = '';
  let modelName = '';
  if (typeof a['modelProviderId'] === 'string' && a['modelProviderId']) {
    modelProviderId = a['modelProviderId'];
    modelName = str(a['modelName'], 'modelName');
    if (!getProvider(modelProviderId)) throw new Error(`供应商不存在: ${modelProviderId}`);
  }
  const def = createCustomDef(null, {
    name: parsed.name,
    slug: parsed.slug,
    description: parsed.description,
    systemPrompt: parsed.systemPrompt,
    iconEmoji: parsed.iconEmoji,
    modelProviderId, // 空 → createCustomDef 走 defaultChatModel 兜底
    modelName,
    defaultTools: parsed.defaultTools,
    defaultMcps: parsed.defaultMcps,
    defaultSkills: parsed.defaultSkills,
  });
  let member: { instanceId: string } | undefined;
  if (addToWorkspace) {
    const m = await opAddMember({ definitionIdOrSlug: def.id }, workspaceId);
    member = { instanceId: m.instanceId };
  }
  logger.info('会话内创建 agent 定义', { slug: def.slug, id: def.id, addToWorkspace });
  return { definitionId: def.id, slug: def.slug, member };
}

// ── addMember（幂等：同 ws 同 def 已存在返回既有成员）──
async function opAddMember(
  a: Record<string, unknown>,
  workspaceId: string,
): Promise<AddMemberResult> {
  const key = str(a['definitionIdOrSlug'], 'definitionIdOrSlug');
  const def = getAgentDefinition(key) ?? listAgentDefinitions().find((d) => d.slug === key);
  if (!def) throw new Error(`未找到 agent 定义: ${key}（可先 resource_list 查询真实 id/slug）`);
  // 插件总闸的入口拒绝：所属插件在本工作空间已停用的插件智能体加不进来，成员行零写入。放在
  // 幂等返回之前——「已是成员」也不返回既有成员：它在这个工作空间用不了，照拒。与界面入口
  //（agent:addMember）同一句文案（assertDefJoinable，唯一实现）；服务层原语 addMember 本身不加闸（R3）
  assertDefJoinable(def, workspaceId);
  const existing = listMembers(workspaceId).find((m) => m.agentDefinitionId === def.id);
  if (existing) return { instanceId: existing.instanceId, agentName: existing.agentName };
  const member = await addMember(workspaceId, def.id, generateAgentUserId(def.slug));
  return { instanceId: member.instanceId, agentName: member.agentName };
}

// ── createSkill（与 zip 上传 / resource:createSkill 表单链同布局：目录 + SKILL.md +
//    .sha256 标记；skill_definitions 表是 marketplace 安装专用——写入会被 listInstalled
//    误标 marketplace 源，故不落库）──
interface SkillFileInput {
  path: string;
  content: string;
}

/** 解析后的路径必须仍在 skill 目录内（防 ../ 与绝对路径穿越——readSkillResource 同款纪律） */
function safeJoin(dir: string, rel: string): string {
  if (path.isAbsolute(rel)) throw new Error(`references 路径越界: ${rel}`);
  const full = path.resolve(dir, rel);
  if (full !== dir && !full.startsWith(dir + path.sep)) {
    throw new Error(`references 路径越界: ${rel}`);
  }
  return full;
}

/**
 * 技能写盘 IO 错误翻译（2026-11-19）：Windows 杀软/同步盘瞬时锁目录实测抛裸
 * EPERM（22s 后失败，栈指 asar 产物）——对 LLM/用户零可行动信息。统一翻译为
 * 中文 + 重试指引（实证：agent 收到可行动错误后重试即成功）。
 */
function translateSkillIoError(dir: string, err: unknown): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
    return new Error(
      `写入技能目录失败（${code}——目录可能被杀毒软件或同步盘临时锁定）：${dir}。请稍候重试本操作`,
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

function opCreateSkill(a: Record<string, unknown>): CreateSkillResult {
  // 形状先验（2026-11-19）：缺 slug/skillMd 时附带期望形状与实际收到的键——
  // 用户实证 agent 把载荷包进 _raw 后连吃裸报错「slug 必须为非空字符串」盲试
  if (typeof a['slug'] !== 'string' || typeof a['skillMd'] !== 'string') {
    throw new Error(
      `create_skill 需要 slug（英文短名）与 skillMd（SKILL.md 全文含 frontmatter）两个字符串字段；` +
        `可选 references: Array<{path, content}>。实际收到的键: [${Object.keys(a).join(', ') || '(空)'}]`,
    );
  }
  const slug = str(a['slug'], 'slug'); // 显式必填——中文 name 无法可靠派生英文 slug（spec §5.4）
  const skillMd = str(a['skillMd'], 'skillMd');
  const rawRefs = Array.isArray(a['references']) ? a['references'] : [];
  const refs: SkillFileInput[] = rawRefs.map((r): SkillFileInput => {
    if (typeof r !== 'object' || r === null) {
      throw new Error('references 条目须含 path 与 content 字符串');
    }
    const rec = r as Record<string, unknown>;
    if (typeof rec['path'] !== 'string' || rec['path'].length === 0 || typeof rec['content'] !== 'string') {
      throw new Error('references 条目须含 path 与 content 字符串');
    }
    return { path: rec['path'], content: rec['content'] };
  });
  if (!isValidSlug(slug)) throw new Error(`非法 slug: ${slug}`);
  const dup = listInstalledSkills().find((s) => s.slug === slug);
  if (dup) throw new Error(`skill 已存在: ${slug}（source=${dup.source}）——如需覆盖请先在资源库删除`);
  // 可选分类：留空（null / undefined / 空白）= 不写行；非空过 normalizeSkillCategory
  // 唯一校验点。校验排在写盘之前——非法名时目录与分类表零变化（与表单 / zip / Git
  // 三入口同口径）。null 与 undefined 同义（F2：模型传 null 视同留空，不再报
  // 「分类名必须是字符串」）。
  const category = normalizeOptionalSkillCategory(a['category'] as string | null | undefined);

  const dir = path.join(getSkillsDir(), slug);
  const def = parseSkillMd(skillMd, dir); // name/description 必填校验（缺则抛）
  // 全部校验（含 references 越界）先于任何写盘——错误路径零落盘
  const targets = refs.map((r) => safeJoin(dir, r.path));
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd, 'utf-8');
    refs.forEach((r, i) => {
      fs.mkdirSync(path.dirname(targets[i]!), { recursive: true });
      fs.writeFileSync(targets[i]!, r.content, 'utf-8');
    });
    // .sha256 标记 = custom 源标识（zip-uploader / form-create 同款）：listInstalled 据此识别
    fs.writeFileSync(
      path.join(dir, '.sha256'),
      createHash('sha256').update(skillMd, 'utf-8').digest('hex'),
    );
  } catch (err) {
    throw translateSkillIoError(dir, err);
  }
  // 文件已落盘、技能一定存在：直接写分类行（轻量路径，不经 setSkillCategory 的
  // 存在性校验与广播；也避开 category → locate → zip-uploader 那条成环链）
  if (category !== undefined) upsertSkillCategory('custom', slug, category);
  // 生效分类与 resource_list 同一个读侧派生函数（F3）：显式分类即写值；留空沿用
  // 该 slug 此前的分类（同名重建语义），从没归类过才是「未分类」
  const effectiveCategory = resolveSkillCategory('custom', slug, loadSkillCategoryDeps());
  logger.info('会话内安装 skill', { slug });
  return { slug, name: def.name, category: effectiveCategory };
}

// ── updateSkill（写面，spec 2026-11-12 §5.4——仅 custom 源可更新；全部校验
//    （含 references 越界）先于任何写盘，错误路径零部分写、旧内容原样保留。
//    references 省略 = 只换 SKILL.md，附属文件原样保留（undefined=不改，对齐
//    工具描述承诺与 updateProfile 先例）；显式提供（含 []）= 全量替换，[] 即
//    有意清空。引用面计数跨 workspace 全量：def.default_skills ∪ 成员 delta add 行）──

/** update_skill 返回（agentsUsingIt=引用该 skill 的成员数，任意 workspace；
 *  refCount=references 提供时为其长度、省略时为实际保留的附属文件数；
 *  needsRestart=引用该技能的成员数 > 0 时为 true——更新已自动触发在线成员
 *  池内重配置、下一轮生效，不再需要重启进程（2026-12-02 池内换芯 + 触发源补全）） */
export interface UpdateSkillResult {
  slug: string;
  name: string;
  refCount: number;
  agentsUsingIt: number;
  needsRestart: boolean;
}

/** 引用面成员计数：def.default_skills JSON 含该 slug 的成员 ∪ delta add 行
 *  （capability_type='skill' AND mode='add'）的成员。LIKE 初筛 + JS 精确解析复核
 *  ——防 substring 误报（slug="skill" 不得命中 "my-skill"）；delta 侧 ref 精确等值。 */
function countSkillMembers(slug: string): number {
  const likeRows = getDb()
    .prepare(
      `SELECT m.instance_id AS instance_id, d.default_skills AS default_skills
       FROM workspace_agent_members m
       JOIN agent_definitions d ON d.id = m.agent_definition_id
       WHERE d.default_skills LIKE ?`,
    )
    .all(`%"${slug}"%`) as Array<{ instance_id: string; default_skills: string }>;
  const ids = new Set<string>();
  for (const row of likeRows) {
    try {
      const skills: unknown = JSON.parse(row.default_skills ?? '[]');
      if (Array.isArray(skills) && skills.some((s) => (s as { ref?: unknown })?.ref === slug)) {
        ids.add(row.instance_id);
      }
    } catch {
      // 非法 JSON 行不计入（与能力合并层解析失败容忍同口径）
    }
  }
  const deltaRows = getDb()
    .prepare(
      `SELECT m.instance_id AS instance_id
       FROM agent_assignment_capabilities c
       JOIN workspace_agent_members m ON m.instance_id = c.assignment_id
       WHERE c.capability_type = 'skill' AND c.mode = 'add' AND c.ref = ?`,
    )
    .all(slug) as Array<{ instance_id: string }>;
  for (const row of deltaRows) ids.add(row.instance_id);
  return ids.size;
}

/** 递归统计 skill 目录附属文件数（排除 SKILL.md 与 .sha256 标记）——references
 *  省略分支 refCount 的诚实口径（反映实际保留现状） */
function countAttachmentFiles(dir: string): number {
  let n = 0;
  const walk = (p: string): void => {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(p, e.name));
      else if (e.name !== 'SKILL.md' && e.name !== '.sha256') n += 1;
    }
  };
  walk(dir);
  return n;
}

function opUpdateSkill(a: Record<string, unknown>): UpdateSkillResult {
  const slug = str(a['slug'], 'slug');
  const skillMd = str(a['skillMd'], 'skillMd');
  if (!isValidSlug(slug)) throw new Error(`非法 slug: ${slug}`);
  // 省略 = 保留附属文件（undefined=不改）；显式提供（含 []）= 全量替换。
  // 形状先验：非数组值若放行会走全量替换分支 rmSync 清空全部附属文件（静默数据销毁）
  if (a['references'] !== undefined && !Array.isArray(a['references'])) {
    throw new Error('references 必须为数组（每项 {path, content}），省略则保留既有附属文件');
  }
  const refsProvided = a['references'] !== undefined;
  const rawRefs = Array.isArray(a['references']) ? a['references'] : [];
  const refs: SkillFileInput[] = rawRefs.map((r): SkillFileInput => {
    if (typeof r !== 'object' || r === null) {
      throw new Error('references 条目须含 path 与 content 字符串');
    }
    const rec = r as Record<string, unknown>;
    if (typeof rec['path'] !== 'string' || rec['path'].length === 0 || typeof rec['content'] !== 'string') {
      throw new Error('references 条目须含 path 与 content 字符串');
    }
    return { path: rec['path'], content: rec['content'] };
  });

  const dir = path.join(getSkillsDir(), slug);
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    throw new Error(`skill 不存在: ${slug}（新建请用 create_skill）`);
  }
  // .sha256 标记缺失 = builtin/marketplace 源——只读，引导用户去资源库 UI
  if (!fs.existsSync(path.join(dir, '.sha256'))) {
    throw new Error(`仅 custom 源技能可更新（请在 资源库 → 技能 管理: ${slug}）`);
  }
  const def = parseSkillMd(skillMd, dir); // name/description 必填校验（缺则抛）
  // 全部校验先于任何写盘——越界等错误路径零落盘（rm 在此之后，旧内容原样保留）
  const targets = refs.map((r) => safeJoin(dir, r.path));

  if (!refsProvided) {
    // 省略分支：只覆写 SKILL.md + 重算 .sha256，附属文件原样保留（目录不 rm）
    try {
      fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd, 'utf-8');
      fs.writeFileSync(
        path.join(dir, '.sha256'),
        createHash('sha256').update(skillMd, 'utf-8').digest('hex'),
      );
    } catch (err) {
      throw translateSkillIoError(dir, err);
    }
    const agentsUsingIt = countSkillMembers(slug);
    logger.info('会话内更新 skill（保留附属文件）', { slug, agentsUsingIt });
    // 写盘成功 → 全部在线成员池内重配置（触发源补全：技能内容下一轮生效）
    reconfigureAfterResourceWrite('技能更新', { slug });
    return {
      slug, name: def.name, refCount: countAttachmentFiles(dir),
      agentsUsingIt, needsRestart: agentsUsingIt > 0,
    };
  }

  // 全量替换分支：显式 references（含 [] = 有意清空）
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skillMd, 'utf-8');
    refs.forEach((r, i) => {
      fs.mkdirSync(path.dirname(targets[i]!), { recursive: true });
      fs.writeFileSync(targets[i]!, r.content, 'utf-8');
    });
    fs.writeFileSync(
      path.join(dir, '.sha256'),
      createHash('sha256').update(skillMd, 'utf-8').digest('hex'),
    );
  } catch (err) {
    throw translateSkillIoError(dir, err);
  }

  const agentsUsingIt = countSkillMembers(slug);
  logger.info('会话内更新 skill', { slug, agentsUsingIt });
  // 写盘成功 → 全部在线成员池内重配置（触发源补全：技能内容下一轮生效）
  reconfigureAfterResourceWrite('技能更新', { slug });
  return { slug, name: def.name, refCount: refs.length, agentsUsingIt, needsRestart: agentsUsingIt > 0 };
}

// ── installSkill（技能包安装通道设计 2026-12-22 §6.4）——三个阶段 ──
//   ① 卡前 prepareInstallSkill：形状先验 → 取归档（下载，或读本地 zip）→ 扫描 + 撞名校验 →
//      归档暂存到 <userData>/tmp。只读技能目录、只写临时目录；注定失败的请求在这一步回错，
//      不弹卡。确认桥在判档、后台链 fail-closed 之后调它，钩子抛错原样回子进程。
//   ② 确认卡：桥用暂存里的 plans / overwrite / unchanged 建卡（buildConfirmPayload），
//      逐个列出将安装与将覆盖的技能。
//   ③ 用户同意之后 opInstallSkill：读暂存的归档交安装核落盘，删暂存。暂存文件不在就不装
//（不重新下载——卡上列的是当时扫描到的那一份），让 agent 重新发起。
// op 保持可独立调用：没有暂存（直接调 executeResourceOp、不经桥）时自己走一遍卡前阶段。
// 识别 / 校验 / 落盘的语义都在安装核（skill/archive-install.ts），这里只管取归档、暂存与结果形状。

/** install_skill 卡前阶段的产物：确认卡的依据，也是用户同意后安装的来源 */
export interface InstallPrep {
  /** 用户给的 url 原文，或解析后的 zipPath 绝对路径——确认卡上「来源」那一行 */
  source: string;
  /** 安装核的标签（根级 SKILL.md 没有 name 时取 slug）与来源规则（决定顶层目录怎么剥） */
  label: string;
  origin: ArchiveOrigin;
  /** 暂存的归档：<tmpDir>/skill-install-<随机 id>.zip */
  archivePath: string;
  /**
   * 卡前扫描的那份归档字节的 SHA-256（终审修复波，I2）：执行阶段读完暂存重算比对，确认卡承诺的就是
   * 落盘的那一份。只在有 prep（即有确认卡）时比对；字段缺失按不等处理（桥的形状闸不查它）
   */
  archiveSha256: string;
  /** 扫描到的技能 */
  plans: SkillPlan[];
  /** 已装且内容不同的 slug——确认卡说「将覆盖」 */
  overwrite: string[];
  /** 已装且内容相同的 slug——确认卡说「将跳过」 */
  unchanged: string[];
}

/** install_skill 返回：安装核的结果 + 一句下一步（装完的技能还没挂到任何智能体） */
export interface InstallSkillResult {
  source: string;
  imported: InstalledSkill[];
  failures: InstallOutcome['failures'];
  nextStep: string;
}

/** 装完之后 agent 的下一步（配置代际：正在跑的那一轮不变，挂载后从下一轮起可用） */
export const INSTALL_NEXT_STEP =
  '技能已安装但未挂到任何智能体；要让当前智能体使用，请调用 update_agent_capabilities（add.skills 含上面的 slug）——挂载后从下一轮起可用。';

/** 卡前阶段的注入口（仅测试）：下载实现与暂存目录 */
export interface InstallPrepareDeps {
  fetchZip?: (url: string) => Promise<Buffer>;
  tmpDir?: string;
}

/** 暂存归档的文件名前缀（<tmpDir>/skill-install-<uuid>.zip） */
const INSTALL_ARCHIVE_PREFIX = 'skill-install-';
/**
 * 残留暂存的龄期门槛：文件 mtime 距今满这么久才回收。按龄不按「见到就删」——确认要等用户
 *（最长 10 分钟），别的 agent 的安装请求可能正有一个在途的暂存；见了就删，那次请求会在用户
 * 同意之后因暂存失效被拒——用户白确认一次、agent 白等一场。
 */
const INSTALL_STALE_MS = 60 * 60 * 1000;

/** 形状先验里报错用的期望形状 */
const INSTALL_SHAPE_HINT =
  'install_skill 需要 url（GitHub / GitLab 仓库地址或 Release 的 zip 地址）与 zipPath（本地 zip 文件路径）二选一，都须为非空字符串；可选 category';

/** install_skill 的来源：url 与 zipPath 之一（非空字符串） */
interface InstallSource {
  kind: 'url' | 'zipPath';
  value: string;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 入参值的人话描述（形状错误里点名收到了什么） */
function describeArgValue(v: unknown): string {
  if (Array.isArray(v)) return '数组';
  if (typeof v === 'object') return '对象';
  return typeof v === 'number' ? '数字' : typeof v === 'boolean' ? '布尔值' : typeof v;
}

function installShapeError(detail: string, a: Record<string, unknown>): Error {
  return new Error(
    `${detail}。期望形状：${INSTALL_SHAPE_HINT}。实际收到的键: [${Object.keys(a).join(', ') || '(空)'}]`,
  );
}

/**
 * 形状先验：url 与 zipPath 恰有一个非空字符串。null / undefined / 空白串都算没给（模型把
 * 没用的那个写成空串是常态，不该因此报错）；出现了却不是字符串 → 报错并点名。
 */
function parseInstallSource(a: Record<string, unknown>): InstallSource {
  const isGiven: Record<'url' | 'zipPath', boolean> = { url: false, zipPath: false };
  for (const key of ['url', 'zipPath'] as const) {
    const v = a[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') throw installShapeError(`${key} 必须为字符串（收到${describeArgValue(v)}）`, a);
    isGiven[key] = v.trim() !== '';
  }
  if (isGiven.url === isGiven.zipPath) {
    throw installShapeError(
      isGiven.url ? 'url 与 zipPath 只能提供一个' : 'url 与 zipPath 须提供其中一个',
      a,
    );
  }
  const key = isGiven.url ? 'url' : 'zipPath';
  // 判「给了」用的是 trim 后的串，交出去的也必须是它——模型给的参数带首尾空白是常态，
  // ' ~/Downloads/x.zip ' 此前被当成相对路径（不以 ~ 开头）去工作空间目录下找、报「zip 文件不存在」
  return { kind: key, value: (a[key] as string).trim() };
}

/**
 * zipPath → 绝对路径：`~` 按家目录展开（os.homedir()，POSIX 上现读 $HOME）；相对路径按**调用方
 * 工作空间的目录**解析——工作空间不存在就拒绝，不落到进程当前目录（那是主进程启动时所在的
 * 位置，对用户毫无意义）。然后逐项校验：存在的普通文件、.zip 扩展名、不超过归档体积上限。
 */
function resolveZipPath(raw: string, workspaceId: string): string {
  let p = raw;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) {
    const workspaceDir = getWorkspace(workspaceId)?.directoryPath;
    if (!workspaceDir) {
      throw new Error(
        `找不到工作空间 ${workspaceId}，无法按工作空间目录解析相对路径：${raw}（zipPath 请传绝对路径）`,
      );
    }
    p = path.resolve(workspaceDir, p);
  }
  // 绝对路径也过一遍 resolve：只是字符串归一（消掉 .. 与多余分隔符，不碰文件系统），确认卡上的来源是规范写法
  p = path.resolve(p);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`zip 文件不存在：${p}`);
    throw new Error(`无法访问 zip 文件：${p}（${code ?? errorMessage(err)}）`);
  }
  if (!stat.isFile()) throw new Error(`zipPath 必须指向普通文件（这里不是文件）：${p}`);
  if (path.extname(p).toLowerCase() !== '.zip') throw new Error(`zipPath 必须是 .zip 文件：${p}`);
  if (stat.size > MAX_SKILL_ARCHIVE_BYTES) throw new Error(`zip 文件超过大小上限（100MB）：${p}`);
  return p;
}

/**
 * 卡前阶段：取归档 → 扫描 → 撞名校验 → 暂存，回确认卡的依据（InstallPrep）。
 * 只读技能目录、只写临时目录。任何一步失败都抛中文错误，且不留暂存——注定失败的请求
 *（白名单外、路径不存在、下载失败、包里没有技能、撞名……）到不了确认卡。
 * 同步的形状校验（来源二选一、地址解析、分类名）全部排在取归档之前：注定失败的请求不下载。
 */
export async function prepareInstallSkill(
  a: Record<string, unknown>,
  workspaceId: string,
  deps: InstallPrepareDeps = {},
): Promise<InstallPrep> {
  const picked = parseInstallSource(a);
  // category 留空（undefined / null / 空串 / 纯空白）同义，校验点唯一（normalizeOptionalSkillCategory）。
  // 这里只校验、不带走归一结果：安装时仍从入参取，安装核落盘前会再归一一次
  normalizeOptionalSkillCategory(a['category'] as string | null | undefined);

  let label: string;
  let origin: ArchiveOrigin;
  let source: string;
  let getArchive: () => Promise<Buffer>;
  if (picked.kind === 'url') {
    // 地址解析：仓库地址 → 默认分支归档；Release / archive 直链原样下载。白名单外、非 https、
    // 缺 owner/repo 在这里拒
    const resolved = resolveSkillSourceUrl(picked.value);
    label = archiveLabelOf(resolved);
    origin = archiveOriginOf(resolved);
    source = picked.value;
    const archiveUrl = resolved.url;
    const fetchZip = deps.fetchZip ?? fetchSkillArchive;
    getArchive = () => fetchZip(archiveUrl);
  } else {
    const zipPath = resolveZipPath(picked.value, workspaceId);
    label = path.basename(zipPath).replace(/\.zip$/i, '');
    origin = 'zip';
    source = zipPath;
    getArchive = async (): Promise<Buffer> => {
      try {
        return await fs.promises.readFile(zipPath);
      } catch (err) {
        throw new Error(`读取 zip 文件失败：${zipPath}（${errorMessage(err)}）`);
      }
    };
  }

  const tmpDir = deps.tmpDir ?? resolveTmpDir();
  sweepStaleInstallArchives(tmpDir);
  const buffer = await getArchive();
  // 归档摘要先于一切：下面扫描与暂存的都是这一份字节
  const archiveSha256 = sha256Hex(buffer);
  const archivePath = path.join(tmpDir, `${INSTALL_ARCHIVE_PREFIX}${randomUUID()}.zip`);
  try {
    // 识别 + 撞名校验（插件已提供 / 系统预置 / 包内重名）都在安装核；不过就抛
    const plans = scanSkillArchive(buffer, label, origin);
    validateSkillPlans(plans);
    fs.mkdirSync(tmpDir, { recursive: true });
    // 异步写：归档最大 100MB，同步写会占住主进程（与上面读 zipPath 的异步读同一口径）
    await fs.promises.writeFile(archivePath, buffer);
    const { overwrite, unchanged } = classifyAgainstInstalled(plans);
    return { source, label, origin, archivePath, archiveSha256, plans, overwrite, unchanged };
  } catch (err) {
    removeFileQuietly(archivePath);
    throw err;
  }
}

/** 归档字节的 SHA-256（十六进制）——卡前算一次存进 prep，执行阶段读完暂存重算比对 */
function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 将覆盖 / 将跳过：与安装核落盘时的判据同一条——已装的 `.sha256` 内容等于技能的内容 hash
 * → 内容相同（跳过）；不等 → 覆盖。目录在而没有 `.sha256`（手工拷进技能目录的）也算覆盖：
 * 安装核会把它整个换掉，卡片宁可把影响面说大、不说小。
 */
function classifyAgainstInstalled(plans: SkillPlan[]): { overwrite: string[]; unchanged: string[] } {
  const overwrite: string[] = [];
  const unchanged: string[] = [];
  for (const plan of plans) {
    const dir = path.join(getSkillsDir(), plan.slug);
    if (readInstalledHash(dir) === plan.hash) unchanged.push(plan.slug);
    else if (fs.existsSync(dir)) overwrite.push(plan.slug);
  }
  return { overwrite, unchanged };
}

/** 已装技能的内容 hash（安装核写的 `.sha256`）；没有标记文件 / 读不了 → undefined */
function readInstalledHash(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, '.sha256'), 'utf-8').trim();
  } catch {
    return undefined;
  }
}

/**
 * 用户同意之后：读暂存的归档交安装核落盘，删暂存。
 *  - 没有暂存（直接调 op、不经桥）→ 自己走一遍卡前阶段：op 保持可独立调用。
 *  - 有暂存而暂存文件读不到 → fail-closed，报「安装暂存已失效，请重新发起安装」。确认卡列出的
 *    是当时扫描到的那一份，重新下载的内容可能不同——不兜底重取；agent 重新发起会得到新的下载
 *    与新的确认卡（修复环 R25，2026-12-22 评审）。
 *  - 有暂存而读回的归档与卡前扫描的不是同一份字节（SHA-256 不等）→ 同一句 fail-closed（终审修复波，
 *    I2）：卡与同意之间暂存被换成另一份合法归档时，装上的会是未经确认的内容。只在有 prep 时比对
 *    （没有 prep 的直调路径没有「被确认过的那一份」）；字段缺失按不等处理。不重扫比对——那是第三遍
 *    同步扫描，证明的命题还更弱（要保证两遍的 label / origin / 剥顶层规则一致才可比）。
 * 安装成功、安装抛错、暂存失效——暂存路径下的东西都不留。
 */
export async function opInstallSkill(
  a: Record<string, unknown>,
  workspaceId: string,
  prep?: InstallPrep,
): Promise<InstallSkillResult> {
  const archive = prep ?? (await prepareInstallSkill(a, workspaceId));
  try {
    let buffer: Buffer;
    try {
      buffer = await fs.promises.readFile(archive.archivePath);
    } catch (err) {
      if (prep !== undefined) {
        logger.warn('安装暂存已失效，已拒绝安装', { archivePath: archive.archivePath, error: errorMessage(err) });
        throw new Error('安装暂存已失效，请重新发起安装');
      }
      throw new Error(`读取安装暂存失败：${archive.archivePath}（${errorMessage(err)}）`);
    }
    if (prep !== undefined && sha256Hex(buffer) !== prep.archiveSha256) {
      logger.warn('安装暂存与卡前扫描的不是同一份归档，已拒绝安装', { archivePath: prep.archivePath });
      throw new Error('安装暂存已失效，请重新发起安装');
    }
    const outcome = await installSkillArchive(buffer, archive.label, archive.origin, {
      category: a['category'] as string | undefined,
    });
    logger.info('会话内安装技能包', {
      label: archive.label,
      imported: outcome.imported.map((s) => s.slug),
      failures: outcome.failures.map((f) => f.slug),
    });
    return {
      source: archive.source,
      imported: outcome.imported,
      failures: outcome.failures,
      nextStep: INSTALL_NEXT_STEP,
    };
  } finally {
    // 安装成功、安装抛错、暂存失效——暂存都不留
    removeFileQuietly(archive.archivePath);
  }
}

/** 删一个文件，不在不报错；删不掉只 warn（暂存文件留在 tmp，下次卡前阶段按龄清扫回收） */
function removeFileQuietly(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    logger.warn('删除安装暂存文件失败（留在 tmp，按龄清扫会回收）', { file, error: errorMessage(err) });
  }
}

/**
 * 残留暂存的清扫：上次崩溃 / 请求落定后没删干净的 skill-install-*，文件 mtime 距今满
 * INSTALL_STALE_MS 才回收。尽力而为——读不了目录就当没有，删不掉只 warn，不让安装失败。
 */
function sweepStaleInstallArchives(tmpDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return; // 目录还没有 / 读不了 = 没有可清的
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(INSTALL_ARCHIVE_PREFIX)) continue;
    const file = path.join(tmpDir, entry.name);
    try {
      if (now - fs.statSync(file).mtimeMs < INSTALL_STALE_MS) continue;
      fs.rmSync(file, { force: true });
    } catch (err) {
      logger.warn('安装暂存残留清理失败', { file, error: errorMessage(err) });
    }
  }
}

/**
 * 卡前阶段的暂存表（主进程内存；键 = `${childKey}:${请求 id}`，由确认桥写）。暂存的是
 * 「用户确认的就是这一份归档」的那一份：同意后 op 读它落盘，其余出口（拒绝 / 超时 /
 * 子进程退出 / 载荷构建失败 / 执行抛错）由桥 dropInstallPrep 删表项与临时文件。
 */
const installPreps = new Map<string, InstallPrep>();

export function stashInstallPrep(key: string, prep: InstallPrep): void {
  // 同键不该有第二份；真有就先丢掉旧的，别让它的临时文件漏在 tmp 里
  dropInstallPrep(key);
  installPreps.set(key, prep);
}

/** 删表项 + 临时文件（文件不在不报错；表里没有这个键 = 无事可做） */
export function dropInstallPrep(key: string): void {
  const prep = installPreps.get(key);
  if (!prep) return;
  installPreps.delete(key);
  removeFileQuietly(prep.archivePath);
}

/** 【仅测试】暂存表里的条目数 */
export function installPrepCountForTest(): number {
  return installPreps.size;
}

// ── createMcp（先测后落库，spec §5.5：瞬态客户端不经进程池、失败零落库）──

/** MCP 连通握手超时——对齐 mcp-bridge 既有 30s 常量 */
export const MCP_TEST_TIMEOUT_MS = 30_000;

/** 瞬态客户端最小面（McpClient / HttpMcpClient 均满足） */
export interface TransientMcpClient {
  connect(): Promise<void>;
  listTools(): Promise<McpToolInfo[]>;
  disconnect(): Promise<void>;
}

/** 测试注入点（makeClient）：生产缺省真实工厂（stdio→McpClient / http→HttpMcpClient） */
export interface ResourceOpDeps {
  makeClient: (config: McpServerConfig) => TransientMcpClient;
}

function opCreateMcp(a: Record<string, unknown>, deps?: ResourceOpDeps): Promise<CreateMcpResult> {
  const name = str(a['name'], 'name');
  if (!isValidSlug(name)) throw new Error(`非法 MCP name: ${name}`);
  const taken = getDb().prepare('SELECT 1 FROM mcp_definitions WHERE name = ?').get(name);
  if (taken) throw new Error(`MCP 已存在: ${name}`);
  const raw = a['transport'];
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('transport 必须为 { kind: "stdio", command, args?, env? } 或 { kind: "http", url, headers? }');
  }
  const t = raw as Record<string, unknown>;
  const kind = t['kind'];
  if (kind !== 'stdio' && kind !== 'http') {
    throw new Error('transport 必须为 { kind: "stdio", command, args?, env? } 或 { kind: "http", url, headers? }');
  }

  // 配置形状：逐字段对齐 resource/ipc.handlers.ts resource:registerMcp 的 RegisterMcpInput
  // 组装（id/version 主进程补全、source 固定 'custom'；http 形态 command 空串占位）
  let config: McpServerConfig;
  if (kind === 'stdio') {
    config = {
      id: randomUUID(),
      name,
      version: '1.0.0',
      transport: 'stdio',
      command: str(t['command'], 'transport.command'),
      args: t['args'] === undefined ? [] : strArray(t['args'], 'transport.args'),
      env: optStrMap(t['env'], 'transport.env') ?? {},
      source: 'custom',
    };
  } else {
    config = {
      id: randomUUID(),
      name,
      version: '1.0.0',
      transport: 'streamable_http',
      command: '',
      args: [], // http 形态无启动参数——handler 同款空数组占位（args 列 NOT NULL）
      url: str(t['url'], 'transport.url'),
      headers: optStrMap(t['headers'], 'transport.headers') ?? {},
      source: 'custom',
    };
  }

  return (async (): Promise<CreateMcpResult> => {
    const makeClient =
      deps?.makeClient ??
      ((cfg: McpServerConfig): TransientMcpClient =>
        cfg.transport === 'streamable_http' ? new HttpMcpClient(cfg) : new McpClient(cfg));
    const client = makeClient(config);
    let toolNames: string[];
    try {
      await withTimeout(client.connect(), MCP_TEST_TIMEOUT_MS, `MCP ${name} 连接超时`);
      const tools = await withTimeout(client.listTools(), MCP_TEST_TIMEOUT_MS, `MCP ${name} 工具发现超时`);
      toolNames = tools.map((tool) => tool.name);
    } catch (err) {
      // R14：OAuth 挑战例外（判定口径与 host-manager getOrStartMcp 一致——401/403 的
      // McpHttpError 即「服务器要求授权」，不依赖 wwwAuthenticate 存在性）。授权码+
      // PKCE 须用户在浏览器完成，agent 无法代劳，故落库未绑定 + 返回引导而非报错，
      // 避免用户被迫手工重建同一 server
      if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
        registerMcpDefinition(config);
        logger.info('会话内注册 MCP（待 OAuth 授权）', { name });
        return {
          name,
          toolCount: 0,
          toolNames: [],
          needsAuthorization: true,
          notice:
            `MCP ${name} 需要 OAuth 授权，已注册但暂未连接（工具面为空）。` +
            '授权须由用户在应用内完成，agent 无法代为操作：请在 资源库 → MCP → ' +
            `${name} → 编辑，提交后点「去授权」完成认证。完成后即可直接使用，无需重新创建。`,
        };
      }
      throw err;
    } finally {
      await client.disconnect().catch(() => undefined);
    }
    registerMcpDefinition(config);
    logger.info('会话内注册 MCP', { name, toolCount: toolNames.length });
    return { name, toolCount: toolNames.length, toolNames: toolNames.slice(0, 20) };
  })();
}

/** Promise 竞速超时（定时器 unref——不阻塞进程退出） */
function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(msg)), ms);
      timer.unref?.();
    }),
  ]);
}

// ── updateMcp（先测后落库，spec §5.5：复用 createMcp 的瞬态客户端连通验证，
//    失败零落库；落库走 updateMcpEntry——保 id/source/installed_at/config_schema，
//    连接参数变化时其内部驱逐池连接，下回合 getOrStartMcp 按新定义重建）──

async function opUpdateMcp(a: Record<string, unknown>, deps?: ResourceOpDeps): Promise<UpdateMcpResult> {
  const name = str(a['name'], 'name');
  // 存在性校验（listRegistered 同步读）。查无即指路 create_mcp，不静默新建；
  // 顺带取 id/version——瞬态客户端要 McpServerConfig 全形状，落库要保 version
  //（updateMcpEntryDefinition 对缺省 version 会重置为 '1.0.0'，不透传即降级）
  const existing = listRegistered().find((m) => m.name === name);
  if (!existing) throw new Error(`MCP 不存在: ${name}（新建请用 create_mcp）`);
  const raw = a['transport'];
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('transport 必须为 { kind: "stdio", command, args?, env?, cwd? } 或 { kind: "http", url, headers? }');
  }
  const t = raw as Record<string, unknown>;
  const kind = t['kind'];
  if (kind !== 'stdio' && kind !== 'http') {
    throw new Error('transport 必须为 { kind: "stdio", command, args?, env?, cwd? } 或 { kind: "http", url, headers? }');
  }

  // 配置形状：逐字段对齐 opCreateMcp 同款先验（id/version 取现存行——客户端不
  // 消费，仅为满足 McpServerConfig 形状；http 形态 command 空串占位，DB 列 NOT NULL）
  let config: McpServerConfig;
  if (kind === 'stdio') {
    config = {
      id: existing.id,
      name,
      version: existing.version,
      transport: 'stdio',
      command: str(t['command'], 'transport.command'),
      args: t['args'] === undefined ? [] : strArray(t['args'], 'transport.args'),
      env: optStrMap(t['env'], 'transport.env') ?? {},
      cwd: t['cwd'] === undefined ? undefined : str(t['cwd'], 'transport.cwd'),
    };
  } else {
    config = {
      id: existing.id,
      name,
      version: existing.version,
      transport: 'streamable_http',
      command: '',
      args: [],
      url: str(t['url'], 'transport.url'),
      headers: optStrMap(t['headers'], 'transport.headers') ?? {},
    };
  }
  const input: McpEntryUpdateInput = {
    transport: config.transport,
    version: config.version,
    command: config.command,
    args: config.args,
    env: config.env,
    cwd: config.cwd,
    url: config.url,
    headers: config.headers,
  };

  const makeClient =
    deps?.makeClient ??
    ((cfg: McpServerConfig): TransientMcpClient =>
      cfg.transport === 'streamable_http' ? new HttpMcpClient(cfg) : new McpClient(cfg));
  const client = makeClient(config);
  let toolNames: string[];
  try {
    await withTimeout(client.connect(), MCP_TEST_TIMEOUT_MS, `MCP ${name} 连接超时`);
    const tools = await withTimeout(client.listTools(), MCP_TEST_TIMEOUT_MS, `MCP ${name} 工具发现超时`);
    toolNames = tools.map((tool) => tool.name);
  } catch (err) {
    // R14：OAuth 挑战例外（判定口径与 opCreateMcp / host-manager getOrStartMcp
    // 一致——401/403 的 McpHttpError 即「服务器要求授权」）。与 create 场景的
    // 差异：新配置本就是要写入库的值，照常落库（已更新但未连接），返回引导而非报错
    if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
      // 生效通道是 updateMcpEntry 内的池驱逐（连接字段变化时 evictMcpByName）。
      // 不接全量重配置（修复波 Important 1 拆除）：AGENT_CONFIG 只带 mcpNames，
      // 编辑连接字段重算出的配置逐字节相同——抬代际只付「全员冷启动」，是无效代际
      await updateMcpEntry(name, input);
      logger.info('会话内更新 MCP（已更新配置但未连接，待 OAuth 授权）', { name });
      return {
        name,
        toolCount: 0,
        toolNames: [],
        needsAuthorization: true,
        notice:
          `MCP ${name} 的新配置已保存，但连接时服务器要求 OAuth 授权，暂未连通（工具面为空）。` +
          '授权须由用户在应用内完成，agent 无法代为操作：请在 资源库 → MCP → ' +
          `${name} → 编辑，提交后点「去授权」完成认证。完成后即可直接使用，无需再次更新。`,
      };
    }
    throw err;
  } finally {
    await client.disconnect().catch(() => undefined);
  }
  // 生效通道同 OAuth 出口：updateMcpEntry 内的池驱逐，不接全量重配置
  //（修复波 Important 1 拆除——编辑连接字段对 AGENT_CONFIG 是零增量）
  await updateMcpEntry(name, input);
  logger.info('会话内更新 MCP', { name, toolCount: toolNames.length });
  return { name, toolCount: toolNames.length, toolNames: toolNames.slice(0, 20) };
}

// ── createTeam（复用 team.ts 事务，错误原样透出）──
function opCreateTeam(a: Record<string, unknown>, workspaceId: string): CreateTeamResult {
  const name = str(a['name'], 'name');
  const icon = typeof a['iconEmoji'] === 'string' && a['iconEmoji'].trim() ? a['iconEmoji'] : '👥';
  const memberInstanceIds = strArray(a['memberInstanceIds'], 'memberInstanceIds');
  const leaderInstanceId = str(a['leaderInstanceId'], 'leaderInstanceId');
  // 插件总闸的入口拒绝：成员与队长里有不可用的就整笔拒绝（队长也算成员，团队与成员关系零写入）。
  // 与界面入口（team:create）同一句文案（assertTeamEntrantsAvailable，唯一实现）；服务层原语 createTeam
  // 本身不加闸（R3）
  assertTeamEntrantsAvailable([...memberInstanceIds, leaderInstanceId]);
  const team = createTeam(workspaceId, name, icon, memberInstanceIds, leaderInstanceId);
  return { teamId: team.id, name: team.name, memberCount: team.members.length };
}

// ── listModels（只读：agent 建号选模型的真清单——与 UI 供应商页同链。输出白名单
//    字段——baseUrl/apiKey/api_key_ref 在此层显式丢弃，不进会话上下文。
//    口径：contextWindow / vision 取 resolve 生效值（T4 ProviderModel.effectiveWindow /
//    effectiveVision），不读用户原始列——种子行两列为 NULL，读 raw 会把预设的
//    vision:true 误报成 false、把预设窗口误报成 null。字段名保持不变（改值不改名），
//    减小对既有提示词的冲击。kind 为增量透传字段；不做服务端硬过滤——本工具同时
//    服务「建号选模型」与「用户问有哪些模型」，过滤会让后者答案失真）──
function opListModels(): ListModelsResult {
  const providers = listProviders().map((p) => ({
    providerId: p.id,
    name: p.name,
    platform: p.platform,
    isDefault: p.isDefault,
    verified: p.lastVerifiedAt !== null,
    defaultModel: p.defaultModel,
    models: listProviderModels(p.id).map((m) => ({
      modelId: m.modelId,
      enabled: m.enabled,
      contextWindow: m.effectiveWindow,
      vision: m.effectiveVision,
      kind: m.kind,
    })),
  }));
  return { providers, globalDefault: getGlobalSettings().defaultChatModel ?? null };
}

// ── 入参形状小工具（no any：unknown 先验后窄化）──
function str(v: unknown, field: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new Error(`${field} 必须为非空字符串`);
  return v;
}
function strArray(v: unknown, field: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${field} 必须为字符串数组`);
  }
  return v as string[];
}
function optStrMap(v: unknown, field: string): Record<string, string> | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new Error(`${field} 必须为字符串键值对象`);
  }
  for (const val of Object.values(v)) {
    if (typeof val !== 'string') throw new Error(`${field} 必须为字符串键值对象`);
  }
  return v as Record<string, string>;
}
