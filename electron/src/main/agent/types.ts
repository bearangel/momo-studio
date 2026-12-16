// electron/src/main/agent/types.ts
//
// Agent 定义相关类型 — Declarative agent 的 YAML manifest 解析产物。
//
// v25 重构（spec 2026-08-31 §3）：去编排——角色/父子关系从 schema 消失，
// `agent_assignments` → `workspace_agent_members`（成员制，无 role/parent/enabled）。

import type { ThinkingConfig } from '../llm/provider-presets';
import type { AgentUnavailableReason } from './definition-availability';

/** Agent 工具引用 */
export interface ToolRef {
  kind: 'builtin';
  ref: string;
}

/** MCP server 引用 */
export interface McpRef {
  kind: 'mcp';
  /** MCP server 名（对应 McpDefinition.name） */
  ref: string;
  /** 版本范围（semver），如 "^1.0.0"，默认 "latest" */
  versionRange?: string;
}

/** Skill 引用 */
export interface SkillRef {
  kind: 'skill';
  /** skill slug */
  ref: string;
  versionRange?: string;
}

/** Declarative agent 定义（仅含身份/能力/模型配置，不含角色与父子关系） */
export interface AgentDefinition {
  id: string;
  name: string;
  slug: string;
  version: string;
  runtime: 'declarative';
  systemPrompt: string;
  defaultTools: ToolRef[];
  source: 'builtin' | 'custom' | 'marketplace' | 'plugin';
  description: string;
  iconEmoji: string;

  /** MCP server 引用列表 */
  defaultMcps: McpRef[];
  /** Skill 引用列表 */
  defaultSkills: SkillRef[];

  // === v1.3 新增（migration v12） ===
  /** NULL=全局共享；非 NULL=该 workspace 私有（builtin 与显式 global custom 为 NULL） */
  workspaceId: string | null;
  /** NULL=builtin 未配置；custom 必填。引用 model_providers.id */
  modelProviderId: string | null;
  /** 模型名（如 gpt-4o, claude-3-opus） */
  modelName: string;

  // === v1.7 新增 ===
  /**
   * 创建时间 ISO 字符串（DB 列 created_at，行入库时由 datetime('now') 默认填充）。
   * builtin 内联 YAML 加载时为 undefined（无 DB 记录）。v1.7 resource/custom.ts
   * 用作 ResourceItem.custom.installedAt。
   */
  createdAt?: string;

  // === v2 task-driven runtime 切换（migration v22） ===
  /**
   * 是否使用 task-driven runtime（v2 架构）。
   * - true / undefined（缺省）= task-driven：runtime 由 WarmPool + AgentRunner 管理
   * - false = v1 长存进程模式（Task 13 起已删除，列值恒 1，保留做历史数据兼容）
   *
   * DB 列 task_driven（INTEGER NOT NULL DEFAULT 1），rowToDef 映射为 boolean。
   * undefined 表示 builtin YAML 未写 DB 的场景（按 task-driven 处理）。
   */
  taskDriven?: boolean;

  // === 供应商预设（migration v31） ===
  /** agent 级思维模式覆盖；NULL/undefined=继承模型级（provider_models.thinking_json） */
  thinkingJson?: ThinkingConfig | null;
  /** 工作空间维度 v1.1（spec §7.1，migration 061）：工具禁用模式串（plugin:<id>/* 前缀 + 精确名）；缺省 [] */
  deniedTools?: string[];

  /**
   * 不可用原因（spec 2026-12-05-plugin-master-switch-agents §3.2）：插件自带的智能体在所属插件
   * 停用的工作空间里为 'plugin_disabled'，其余为 null。每次读清单时现算、不落库——只有
   * listAgentDefinitions(workspaceId) 带工作空间上下文时才附；键不出现（undefined）= 可用。
   */
  unavailableReason?: AgentUnavailableReason | null;
}

/**
 * 模型引用（spec 2026-12-15-member-session-model-override §5.1 / §8）：成员配置、会话临时模型
 * 与解析结果共用的形状。`thinkingJson` 是**该层**的思维配置；null = 该层留空（跟随模型级，
 * 不继承定义的 thinking_json，spec §5.2）。
 */
export interface MemberModelRef {
  providerId: string;
  modelName: string;
  thinkingJson: ThinkingConfig | null;
}

/**
 * Agent 在 workspace 中的成员关系（v25：取代 v1.3 的 AgentAssignment——
 * 去编排，无 role/parentInstanceId/enabled；同 ws 同 def 唯一）。
 */
export interface WorkspaceAgentMember {
  instanceId: string;
  workspaceId: string;
  agentDefinitionId: string;
  agentUserId: string;
  /**
   * 展示名（JOIN agent_definitions.name；def 缺失兜底 agentUserId）。
   * v2.2 bug 修复：由后端 JOIN 产出——此前 renderer 注入的设计从未接线，
   * 协作会话/团队/Picker/任务指派等列表在 definitions 未加载时全部显示 ID。
   */
  agentName: string;
  /** 展示 emoji（JOIN agent_definitions.icon_emoji；无 emoji 时空串） */
  iconEmoji: string;
  /**
   * 对当前生效模型的供应商有没有覆盖密钥（spec 2026-12-15-member-session-model-override §5.4）：
   * = 成员行 api_key_override = 1 **且** api_key_override_provider_id === effectiveModel.providerId。
   * 实际 key 在 keychain agent.<instanceId>.api_key_override；为别的供应商录的覆盖密钥不算
   * （它属于哪个供应商见 apiKeyOverrideProviderId）。
   */
  hasApiKeyOverride: boolean;
  /**
   * 用户最近运行意图——"agent 在线"的唯一权威源。
   *  - true  = 用户启动过（在线）
   *  - false = 用户主动停止或从未启动（离线）
   */
  lastRunning: boolean;
  createdAt: string;
  /**
   * 不可用原因（spec 2026-12-05-plugin-master-switch-agents §3.2）：成员的定义是插件自带的
   * 智能体、且该插件在本成员所在工作空间停用 → 'plugin_disabled'；否则 null（含非插件定义）。
   * 每次读清单时现算（rowToMember），不落库。lastRunning 的语义不变（仍是 DB 里的在线意图），
   * 展示与候选筛选先看本字段。可选只为兼容旧载荷与存量夹具——缺省 = 可用。
   */
  unavailableReason?: AgentUnavailableReason | null;
  /**
   * 成员配置的模型（成员行三列，spec 2026-12-15-member-session-model-override §8）；null = 跟随定义。
   * 读清单时现算（rowToMember），不落库。不含会话临时模型——那是按会话的，
   * 见 SessionMemberInfo.sessionModel。
   * 下面三个字段可选只为兼容旧载荷与存量夹具：主进程读清单时恒带键，缺键按 null 消费（spec §13）。
   */
  modelOverride?: MemberModelRef | null;
  /** 生效模型 = 成员配置 ?? 定义；null = 定义也没有模型（未配置——model_provider_id 可空） */
  effectiveModel?: MemberModelRef | null;
  /** 覆盖密钥所属的供应商（spec §5.4）；null = 没有覆盖密钥（含存量未回填的归属） */
  apiKeyOverrideProviderId?: string | null;
}

/** 团队（ws 级，spec §3.2；leader 必须同时在 members 内，建团/换 leader 同事务保证） */
export interface Team {
  id: string;
  workspaceId: string;
  name: string;
  iconEmoji: string;
  leaderInstanceId: string;
  members: WorkspaceAgentMember[];
  createdAt: string;
}

/** Builtin YAML 的 platform 建议（不进 DB，仅 UI 默认值；v25 起无角色建议） */
export interface BuiltinSuggestion {
  /** 建议的父 def ID（仅历史编排用；v25 去编排后仅作 UI 过渡展示） */
  suggestedParentDefId?: string;
  /** builtin YAML 的 platform 信息；UI 据此在 provider 下拉预选匹配项 */
  suggestedPlatform?: 'openai' | 'anthropic';
}

/** key = defId，value = builtin 建议 Map */
export type BuiltinSuggestionMap = Record<string, BuiltinSuggestion>;
