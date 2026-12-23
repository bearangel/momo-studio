// electron/src/main/agent/runtime-config.ts
//
// Agent runtime 子进程配置类型——Task 13 从 runtime-manager.ts（v1 双轨，已删除）
// 迁出。spawn 站点（ipc.handlers / init-runtime）经 buildSpawnOpts 构造本配置，
// 经 AGENT_CONFIG 环境变量 JSON 序列化传入子进程（runtime-entry parseConfig 消费）。

import type { SubAgentRef, RuntimeSkillRef } from './builtin-tools';
import type { CycleTurnContext } from './dispatch';

/**
 * 插件系统 P2（spec §4.2）：启用插件的工具装配快照。buildSpawnOpts 定型、
 * 子进程据此 require 外部模块；插件工具不进 allowed/denied 精确白名单——
 * 可见性 = 装配面，deniedTools 支持 plugin:<id>/* 整插件禁用前缀。
 */
export interface PluginToolRef {
  pluginId: string;
  /** 插件根目录（zip=installed/<id>/<version>/；dev=源目录） */
  rootDir: string;
  /** components.tools 下待加载模块的绝对路径 */
  modulePaths: string[];
  /** 跨更新持久数据目录（pluginCtx.getDataDir()） */
  dataDir: string;
  /** manifest.config 的当前值（global 层 + multi 插件的 workspace 层合并；缺省 {}） */
  config: Record<string, unknown>;
  /** 工作空间维度 v1.1：装配定型的工作区上下文（ctx.workspace 注入源，spec §4.4） */
  workspace?: { id: string; directoryPath: string };
}
import type { LLMMessage } from './llm-provider';
import { isThinkingRequest, type ThinkingRequest } from '../llm/provider-presets';
import type { SandboxProbeSnapshot } from '../sandbox/probe';

/** 启动 agent 子进程所需的全部配置，会以 JSON 序列化后通过 AGENT_CONFIG 传递 */
export interface AgentRuntimeOpts {
  instanceId: string;
  workspaceId: string;
  workspaceDir: string;
  /**
   * v2（Task 10）：本地身份取代 Matrix 凭据
   * （botUserId/botAccessToken/homeserverUrl/ownerUserId/teamRoomId 已删除）。
   * agentAssignmentId 与 instanceId 同值（显式命名，供子进程侧区分语义）；
   * agentUserId 为展示名映射键。
   * v25（Task 15）：workspace 级团队会话 id 字段随团队会话概念退役删除——
   * dispatch/abort 目标会话一律用当前 executionSessionId（P0-8 语义定型）。
   */
  agentAssignmentId: string;
  agentUserId: string;
  systemPrompt: string;
  /** v1.3：传 modelName + modelBaseUrl + llmApiKey 给 runtime */
  modelName: string;
  /**
   * 有效定义的模型供应商 id——**主进程侧元数据，子进程不消费**（同 instanceId 的先例：随
   * AGENT_CONFIG 下发，runtime-entry 的 parseConfig 不读它）。buildSpawnOpts 从「成员配置 ??
   * 定义 ?? 会话临时 / 钉住的模型」压出来的有效定义上取。池内重配置给靠会话临时模型拉起的池
   * 钉住底座模型时（runtime-registry.doReconfigureScope）从该作用域现有配置上读它——opts 此前
   * 只带端点与模型名，而同一端点可以有多家供应商（各自的密钥），按端点反查会认错。
   * 旧构造 / 测试里手写的 opts 可以没有这个字段。
   */
  modelProviderId?: string;
  modelBaseUrl?: string;
  /**
   * P3 Task 1：显式透传供应商 platform（'openai' | 'anthropic'），
   * 由 spawn-helpers buildSpawnOpts 从 model_providers.platform 列读取并注入。
   * undefined 时保持 v1.3 兼容——createLLMProvider 按 baseUrl 启发式检测
   * （存量 RuntimeConfig / 老单元测试不入此字段）。
   */
  modelPlatform?: 'openai' | 'anthropic';
  llmApiKey: string;
  // === v1.3 重命名（原 agentType） ===
  /** agent 角色，决定是否注册 dispatch 工具与监听 dispatch 事件；缺省按 standalone 处理 */
  role?: 'standalone' | 'main' | 'sub';
  /** 主 agent 名下的子 agent 列表（仅 role='main' 时有意义），用于构建 dispatch:<slug> 工具 */
  subAgents?: SubAgentRef[];
  /** 已安装 skill 引用，子进程启动时据此初始化 SkillRegistry */
  skills?: RuntimeSkillRef[];
  /** 该 agent 可用的 MCP server 名列表，工具定义在启动时通过 IPC 向主进程发现 */
  mcpNames?: string[];
  /**
   * 插件系统 P2（spec §4.2）：启用插件的工具装配快照（buildSpawnOpts 定型；
   * 子进程据此 require 外部模块——插件工具不进 allowed/denied 白名单，
   * 可见性 = 装配面，deniedTools 支持 plugin:<id>/* 整插件禁用前缀）
   */
  pluginTools?: PluginToolRef[];
  /** 插件系统 P3（spec §5.2）：workspace 有 hooks 订阅可能——false 时子进程跳过 preToolUse 往返 */
  pluginHooks?: boolean;
  /**
   * 插件工具授权集全名（2026-11-19 粒度收口）：buildSpawnOpts 定型（merged.tools ∪
   * 成员插件勾选）。子进程 loader 据此对单文件多工具模块逐工具过滤 defs 并收口
   * handles——防「授权 query 可执行 write」的粒度放大。缺省 = 不过滤（旧
   * AGENT_CONFIG / 测试兼容；组模式 plugin:<id>/* 匹配全部等价全量）。
   */
  grantedPluginTools?: string[];
  // === M3 工具权限白名单 ===
  /** 允许的工具名列表；空/缺省 = 不启用白名单（全部放行） */
  allowedTools?: string[];
  /** 禁止的工具名列表（优先级高于 allowedTools） */
  deniedTools?: string[];
  // === v25 会话快照（原 v1.1 M2 isCoordinator 改名，语义更换） ===
  /**
   * 会话快照判定：本实例是至少一个「有效成员数 > 1」会话的 is_leader
   * （spec §4.7 dispatch 注入条件；由 buildDispatchSnapshot 在 spawn 时
   * 计算并随 AGENT_CONFIG 定型）。旧「workspace 默认 agent」语义
   * 已随 v25 接待路由切会话 leader 而退役。
   */
  isLeader?: boolean;
  /** 运行时作用域的团队归属（2026-12-01 团队作用域设计）；undefined / null = 基础作用域 */
  teamId?: string | null;
  /** dev 模式标志（由 spawn 侧根据 !app.isPackaged 自动注入） */
  devMode?: boolean;
  // === v1.4 嵌套流式 ===
  /** bot 展示名（子 agent 嵌套时 chip 头部显示，来自 agent_definitions.name） */
  botName?: string;
  /** bot emoji 头像（来自 agent_definitions.icon_emoji） */
  botAvatar?: string;
  // === 压缩重构（spec 2026-09-09 §2.3）===
  /** 模型上下文窗口（token）；0=未知（fail-safe：不做自动阈值压缩）。由 buildSpawnOpts 经 resolveModelLimits 解析后注入 */
  contextWindow?: number;
  /** 模型最大输出 token；0=未知 */
  outputTokens?: number;
  /**
   * B1（结果完整性 review 2026-09-24）：OpenAI 输出上限参数名（官方 reasoning
   * 模型 → max_completion_tokens）。由 buildSpawnOpts 经 resolveMaxTokensParam
   * 单点解析后注入。
   */
  modelMaxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  // === 供应商预设（spec 2026-09-09-provider-presets）===
  /** 思维模式配置（resolveThinkingConfig 产出；缺省=不发任何 thinking 参数） */
  thinking?: ThinkingRequest;
  /**
   * vision 能力（resolveVisionCapability 产出，spec 2026-09-26-image-input-multimodal
   * §7）：spawn 时快照，运行时图片剥除/降级注入的唯一判定位。
   * 缺省 = false（旧 spawn 站点 / 测试构造的载荷兼容）。
   */
  vision?: boolean;
  /**
   * 主进程 userData 目录绝对路径（spawn-helpers 从 electron app.getPath 注入）。
   * 子进程无 electron API——apply_patch 备份目录等落盘基准靠此字段定型；
   * 缺省时消费方回退 os.tmpdir()（旧 AGENT_CONFIG / 测试兼容）。
   */
  userDataDir?: string;
  /**
   * Windows 沙箱探测快照（主进程下发；见 runtime-spawner.spawnForAgent）。
   *
   * 起因（2026-11-09 Windows 性能排查）：win32 runtime 子进程 boot 时自行
   * `reprobeSandbox`，要 spawn `pwsh.exe` + `powershell.exe` 各一次；装有安全
   * 软件的机器上「Electron 进程冷启动 PowerShell」实测 5.4s / 3.7s，单个子进程
   * 白等 ~9-11s。WarmPool K=2 再翻倍 ⇒ 用户侧「加入工作空间 / 重启 agent」20s+。
   * 主进程 boot 已探测过，随 AGENT_CONFIG 下传即可让子进程零 spawn 拿到结果。
   * 缺省 undefined = 子进程自行探测（旧行为，posix 与测试路径不变）。
   */
  sandboxProbe?: SandboxProbeSnapshot;
  /**
   * 文件访问生效模式（spec 2026-11-11 §5.6）：spawn 时定型（resolveEffectiveMode
   * 产出 direct/proxy），运行中不随设置变更。缺省 = 子进程按 direct 装配
   * （旧 spawn 载荷兼容）。
   */
  fileIoMode?: 'direct' | 'proxy';
  /**
   * 供应商流空闲超时覆盖（spec 2026-12-14 §5.1）：由 buildSpawnOpts 经
   * resolveStreamIdleTimeoutMsOverride 单点解析注入。
   * 0=不限制（禁用自动超时），正数=自定义毫秒数，undefined=默认 600s。
   */
  streamIdleTimeoutMs?: number;
}

/** runtime-spawner 通过 AGENT_CONFIG 传入的完整配置 */
export interface RuntimeConfig {
  /** v2（Task 10）：本地身份三件套（取代 botUserId/botAccessToken/homeserverUrl/teamRoomId/ownerUserId） */
  agentAssignmentId: string;
  /** agent 本地身份（agent_user_id；展示名映射 + 内部事件 sender） */
  agentUserId: string;
  systemPrompt: string;
  // v1.3 曾移除 modelProvider；P3 起 platform 经 modelPlatform 显式传入，缺省时才回退 baseUrl 启发式检测
  modelName: string;
  modelBaseUrl?: string;
  /**
   * P3 Task 1：显式透传供应商 platform，由 spawn-helpers 从 model_providers.platform 注入。
   * undefined 时回退到 v1.3 行为——createLLMProvider 按 baseUrl 启发式检测（兼容存量配置）。
   */
  modelPlatform?: 'openai' | 'anthropic';
  llmApiKey: string;
  workspaceDir: string;
  // === M2 集成 ===
  workspaceId: string;
  /** v1.3 重命名（原 agentType） */
  role: 'standalone' | 'main' | 'sub';
  subAgents: SubAgentRef[];
  skills: RuntimeSkillRef[];
  mcpNames: string[];
  /** 插件系统 P2：装配快照（可选——存量配置/测试夹具无此字段；子进程按 [] 处理） */
  pluginTools?: PluginToolRef[];
  /** 插件系统 P3：hooks 存在标志（缺省 false——子进程零往返） */
  pluginHooks?: boolean;
  /** 插件工具授权集全名（缺省 undefined = 不过滤；语义见 AgentRuntimeOpts 同名字段） */
  grantedPluginTools?: string[];
  // === M3 工具权限白名单 ===
  /** 允许的工具名列表；空数组表示不启用白名单（全部放行，仅 deniedTools 生效） */
  allowedTools: string[];
  /** 禁止的工具名列表（优先级高于 allowedTools，命中即拒绝） */
  deniedTools: string[];
  // === v25 会话快照（原 v1.1 M2 isCoordinator 改名） ===
  /** dispatch 注入条件：多成员会话 leader（spawn 时会话快照，spec §4.7） */
  isLeader: boolean;
  devMode: boolean;
  // === v1.4 流式 + 工具预算 ===
  /** 工具调用上限。-1=无限, 0=禁用, N=上限。2026-11-22 起不被 dispatchContext.tool_budget 覆盖（预算跟随用户预设） */
  maxToolCalls: number;
  // === v1.4 嵌套流式 ===
  /** v1.4 嵌套：bot 展示名（子 agent 嵌套 chip 头部显示，来自 agent_definitions.name） */
  botName?: string;
  /** v1.4 嵌套：bot emoji 头像（来自 agent_definitions.icon_emoji） */
  botAvatar?: string;
  // === v1.5 工具库共享上下文 ===
  /** 当前活跃的 Matrix room ID；运行时未必可知，FileTools 不消费，留空字符串兼容 */
  roomId?: string;
  /** 流式会话 ID（每条用户消息分配新 UUID）；同 roomId——读账本等按会话维度消费 roomId */
  streamSessionId?: string;
  /** 父 agent 流式会话 ID（v1.4 dispatch 嵌套场景）；非嵌套时为 undefined */
  parentStreamSessionId?: string;
  /** v2（B 子系统 Task B11）：当前关联的任务 ID（来自 task-driven runtime 派发），用于向 MemoryProvider 拉 task 上下文注入 system prompt */
  currentTaskId?: string;
  /**
   * v2.8.0 Orchestration（Task 5 链路打标）：dispatch 链 ID（TaskConfig.dispatchContext.task_id，
   * runTaskChatLoop 织入）。与 currentTaskId 分属两个 ID 空间（任务板任务 vs dispatch 链），
   * 禁止混用（boundary-rules 一义一名）——本字段不参与 MemoryProvider 注入，仅作 start chunk
   * 的 taskId 来源，由 stream-relay 落到该流全部消息行的 task_id 列。
   */
  chainTaskId?: string;
  /**
   * 裁决通道已关闭（runtime 内部字段，runTaskChatLoop 从 TaskConfig.dispatchContext
   * .adjudicationClosed 织入；不经 IPC 单独下发）：true 时 runChatLoop 不向模型展示
   * request_adjudication。派发链配额续跑轮专用。
   */
  adjudicationClosed?: boolean;
  /**
   * 任务宿主回合标记（turn reconciliation spec 2026-09-28 §6 前置小改）：
   * kickoff 委派注入触发的回合所宿主的任务板任务 ID（runTaskChatLoop 织入）。
   * 与 currentTaskId 分属两个语义（boundary-rules 一义一名）——currentTaskId =
   * task-driven 生命周期任务（mandate 门控 / 账本挂靠 / task-end 终态转换全套）；
   * hostTaskId 仅标记「本回合由任务简报触发」，供终文前收尾对账门禁与 sweep
   * 门控消费，不改变 ephemeral chat 生命周期。ID 单点仍是 executor 放行链的
   * 任务主键（sourceTaskId 透传），本字段只是其回合级载体，禁止中途再生成。
   */
  hostTaskId?: string;
  // === 压缩重构（spec 2026-09-09 §2.3）===
  /** 模型上下文窗口（token）；0=未知（auto 阈值压缩 fail-safe 跳过） */
  contextWindow: number;
  /** 模型最大输出 token；0=未知 */
  outputTokens: number;
  /**
   * B1（结果完整性 review 2026-09-24）：OpenAI 方言输出上限参数名。
   * 'max_completion_tokens' = 官方 reasoning 模型（gpt-5/o 系，无自定义 baseUrl）；
   * 缺省/其它 = max_tokens。spawn-helpers 经 resolveMaxTokensParam 单点解析，
   * 子进程 llm-provider 只消费不判别（boundary-rules：单一真相源）。
   */
  modelMaxTokensParam?: 'max_tokens' | 'max_completion_tokens';
  /** 思维模式配置；undefined=不发任何 thinking 参数（旧配置兼容） */
  thinking?: ThinkingRequest;
  /**
   * vision 能力（AGENT_CONFIG 定型快照，spec 2026-09-26-image-input-multimodal §7）。
   * 类型可选以兼容旧 wire 载荷与存量测试构造；parseConfig 产物恒携带解析值
   * （缺省/非布尔 → false），消费方一律 `vision === true` 判定。
   */
  vision?: boolean;
  /** 主进程 userData 绝对路径（AGENT_CONFIG 定型）；缺省=消费方回退 os.tmpdir() */
  userDataDir?: string;
  /**
   * Windows 沙箱探测快照（主进程下发；语义见 AgentRuntimeOpts.sandboxProbe）。
   * 缺省 = 子进程自行探测（旧行为）。
   */
  sandboxProbe?: SandboxProbeSnapshot;
  /**
   * 文件访问生效模式（AGENT_CONFIG 定型快照，spec 2026-11-11 §5.4/§5.6）：
   * runtime-entry boot 时据此装配子进程内容通道（proxy=BridgeContentIo，
   * direct=DirectContentIo）。类型可选以兼容存量测试构造；parseConfig 产物
   * 恒携带解析值（缺省/非法 → direct，旧 AGENT_CONFIG 兼容），消费方一律
   * `=== 'proxy'` 判定（vision 字段同款纪律）。
   */
  fileIoMode?: 'direct' | 'proxy';
  /**
   * 供应商流空闲超时覆盖（AGENT_CONFIG 定型快照，spec 2026-12-14 §5.1）：
   * 0=不限制（禁用自动超时），正数=自定义毫秒数，undefined=默认 600s。
   * 子进程 runChatLoop 原样透传给 createLLMProvider，不重复判别。
   */
  streamIdleTimeoutMs?: number;
}

/** 主进程展开后下发给子进程的上下文项——skill（loadFull 正文） */
export interface ExpandedSkillItem {
  slug: string;
  name: string;
  /** SKILL.md 正文 */
  body: string;
  /**
   * 技能目录绝对路径（SKILL.md 所在目录，spec 2026-12-22 §6.7）：SKILL.md 里的相对路径都相对它。
   * 可选——不可用占位项（body 为 `[skill 已不可用]`）与旧载荷没有；消费点（turn-context 的
   * renderUserContext）只在它在场时于正文前拼技能目录头部，没有时逐字不变。
   */
  dir?: string;
}

/** 主进程展开后下发给子进程的上下文项——文件（content=null = 超 64KB/读取失败/总量超限降级） */
export interface ExpandedFileItem {
  path: string;
  content: string | null;
}

/**
 * 主进程展开后的文件夹引用项（选择 1：受控目录结构清单 + 工具聚焦指引，
 * spec 2026-12-13 §4.4.3）；missing=true 为目录不存在 / 非目录 / 路径越界降级。
 */
export interface ExpandedFolderItem {
  path: string;
  /** 相对该文件夹的条目清单（子目录带尾 '/'，浅层优先，最多 MAX_FOLDER_MANIFEST_ENTRIES 条） */
  entries: string[];
  /** 过滤忽略规则后的文件总数（预算截断时为已扫描数） */
  totalFiles: number;
  /** 过滤忽略规则后的子目录总数 */
  totalDirs: number;
  /** 清单是否因条目上限或扫描预算被截断 */
  truncated: boolean;
  /** 目录不存在 / 非目录 / 路径越界 → true */
  missing: boolean;
}

/** 主进程展开后下发给子进程的上下文项——图片（base64 内联；失败/超限项不进数组，见 ExpandedContext.droppedImages） */
export interface ExpandedImageItem {
  /** workspace 相对路径（占位渲染 / 调试回溯） */
  path: string;
  /** 扩展名映射产物（image/png · image/jpeg · image/webp · image/gif · image/bmp） */
  mime: string;
  /** 图片字节 base64（单图文本 ≤8MB，expander 契约） */
  base64: string;
  /** 降采样后宽度 px（token 估算消费，spec §9） */
  w: number;
  /** 降采样后高度 px */
  h: number;
}

/** 主进程展开后的会话引用项——指针级（spec 2026-09-30 §6）；missing=true 为已删 / 跨 workspace 降级 */
export interface ExpandedSessionItem {
  sessionId: string;
  /** @ 选择时快照标题（missing 时保留原值供回溯） */
  title: string;
  kind: 'chat' | 'task_execution';
  memberNames: string[];
  messageCount: number;
  lastMessageAt: number | null;
  missing: boolean;
}

/**
 * task-config / steer 线协议的上下文载荷（不回 renderer）。落不落库分两路：随 task-config 下发的不落；
 * 随 steer 事件走的——带 respond 的用户插话与带 receipt 的回执注入——会把整个 context 落
 * message_events（stream-relay 的落库闸门），所以这里面的技能正文 / 文件内容 / 技能目录路径是会进库的
 */
export interface ExpandedContext {
  skills: ExpandedSkillItem[];
  files: ExpandedFileItem[];
  /** 文件夹引用展开项（可选：旧载荷 / 无引用 → 缺省视为 []，消费方 `?? []`） */
  folders?: ExpandedFolderItem[];
  /** 图片展开成功项（多模态 Task 5；旧消息 / 无图 → 空数组） */
  images: ExpandedImageItem[];
  /** 被剔除图片的 path 清单（读取失败 / 超限 / 路径非法 / 未知扩展名）；runtime 注入 `[图片加载失败: path]` 占位（Task 8 消费） */
  droppedImages: string[];
  /** 会话引用展开项（跨会话引用；旧载荷 / 无引用 → 缺省视为 []，消费方 `?? []`） */
  sessions?: ExpandedSessionItem[];
}

/**
 * steer 线协议 / resume 载荷携带的待重放 steer 项（Task 6 审查修复）。
 * 线上只传原文 + context 元数据，`<user-context>` 包装收口到消费点
 * （注入 / 重建时 renderTurnBody 渲染）——包装体若在 push 点定型会随
 * steer 事件落 message_events，在每一后续回合的会话重建里重复注入
 * skill/文件展开（违反 spec D2「一次性注入」）。
 */
export interface SteerReplayItem {
  /** 用户补充正文原文（不含包装） */
  body: string;
  /** steer 到达时的展开上下文；undefined = 无上下文 / 历史载荷（向后兼容） */
  context?: ExpandedContext;
  /**
   * 回执注入标记（autonomous-leader Task 5 C10，设计 §6.8）：三键落库形状
   * （与 stream-relay steer 分支的 payload.receipt 同型，toolCallsUsed 不进
   * 历史）。断点续跑重放时随项透传——drain 走回执分支（贴回执标签 / 清本地
   * 在途 / 回已读），而非按 [用户中途补充] 重放（不确认、不清在途——历史里
   * 双份）。历史载荷无此字段 → undefined（向后兼容）。
   */
  receipt?: { taskId: string; round: number; status: import('./receipt-meta').ReceiptStatus };
  /**
   * 回应义务标记（设计 2026-12-16-user-interjection-response R1 / R5）：这条未读完
   * 的 steer 是用户插话——断点续跑重放进 pendingSteers 时随项透传，drain 发的
   * steer chunk 照带 respond。历史载荷无此字段 → undefined（向后兼容）。
   */
  respond?: true;
}

/**
 * 本轮使用的模型（spec 2026-12-15-member-session-model-override §6.2）：会话临时模型在场时由
 * 主进程解析（member-model.ts 的 buildTurnModelOverride）并随 task-config 按轮下发；缺省 =
 * 用 AGENT_CONFIG 的模型。字段名与 AGENT_CONFIG（AgentRuntimeOpts）的同名字段一致，接收侧
 * 把它并入本轮配置（`{ ...config, ...model }`）。
 *
 * 十个字段**全部必填**（评审 Important #1）：接收侧的形状守卫按「缺任一字段即整块拒收」
 * 处理，主进程是唯一生产者、发送前保证形状齐全。全部派生值由主进程用 spawn 同一套
 * resolve 系列算好；`llmApiKey` 走的是和 AGENT_CONFIG 同一条父子 IPC，不新增信任边界，
 * 不进日志。
 */
export interface TurnModelOverride {
  modelName: string;
  modelBaseUrl: string;
  modelPlatform: 'openai' | 'anthropic';
  llmApiKey: string;
  /** 思维配置（resolveThinkingConfig 产出；mode=auto 请求层不发参数） */
  thinking: ThinkingRequest;
  /** 模型上下文窗口（token）；0=未知（fail-safe：不做自动阈值压缩） */
  contextWindow: number;
  /** 模型最大输出 token；0=未知 */
  outputTokens: number;
  /** OpenAI 输出上限参数名（官方 reasoning 模型 → max_completion_tokens） */
  modelMaxTokensParam: 'max_tokens' | 'max_completion_tokens';
  /**
   * 供应商流空闲超时的有效值（毫秒）：**恒发**——0=不限制，正数=自定义或默认；缺省 = 600000。
   * 并入本轮配置时要压过 AGENT_CONFIG 里配置模型供应商的那一份，所以临时模型换到别的
   * 供应商也不会沿用原供应商的超时。线协议是 JSON，值为 undefined 的键会被丢掉，
   * 「不带键」表达不了「用默认」——这也是它不能是可选字段的原因。
   */
  streamIdleTimeoutMs: number;
  /** vision 能力（运行时图片剥除 / 降级注入的唯一判定位） */
  vision: boolean;
}

/**
 * v2（task-driven 切换 Task T3）：task-config IPC 消息体。
 *
 * 由主进程 AgentRunner.executeTask 通过 child.send({ type: 'task-config', ... }) 注入，
 * runtime 收到后调用 runTaskChatLoop 启动 chat loop。
 *
 * 与 agent-runner.ts 的 TaskConfig 字段保持兼容（taskId / executionSessionId / body /
 * streamSessionId / mentions），额外加 dispatchContext 承载 PM dispatch 时的父 agent 上下文。
 */
export interface TaskConfig {
  type: 'task-config';
  /** task 主键；null = ephemeral chat（非 task 调度的即时对话） */
  taskId: string | null;
  /**
   * 任务宿主回合标记（turn reconciliation spec 2026-09-28 §6）：kickoff 来源
   * 任务 ID（RouteService 从 sourceTaskId 透传）。与 taskId 语义分立——taskId
   * 非空 = task-driven 生命周期（task-end 终态自动转换），hostTaskId 仅供
   * runtime 收尾对账门禁消费，ephemeral 生命周期不变。缺省 = 手输消息回合。
   */
  hostTaskId?: string;
  /** 执行房间 ID（agent 在此房间输出流式回复 + 持久化最终 m.room.message） */
  executionSessionId: string;
  /** 用户输入的正文（替代 v1 的 Matrix event body） */
  body: string;
  /** 流式会话 ID（贯穿 start→end chunk 的唯一标识；由 AgentRunner 分配，不在此处 randomUUID） */
  streamSessionId: string;
  /** 消息 metadata（mentions 等）；当前 runTaskChatLoop 不消费，留给后续 RouterService 扩展 */
  mentions?: string[];
  /**
   * 多模态能力（2026-09-26 P0 修复）：主进程按 (provider, model) 现解析的
   * vision 位，每条消息派发时随 task-config 下发——用户改「视觉输入」开关或
   * 模型目录后**下一条消息即生效**，不受 warm runtime AGENT_CONFIG 定型影响
   * （同 v2.2 maxToolCalls 接线教义）。缺省时 runtime 回退 AGENT_CONFIG.vision
   * 快照；仅带图消息附带（无图零开销）。
   */
  vision?: boolean;
  /**
   * v2.11 输入框上下文（spec 2026-09-16 §5.4）：主进程展开后的用户指定
   * skill 正文与文件内容。设置时 runTaskChatLoop 把 <user-context> 块包装进
   * 本轮用户正文（一次性注入，不落库）。
   */
  context?: ExpandedContext;
  /**
   * 本轮使用的模型（spec 2026-12-15-member-session-model-override §6.2）：会话临时模型在场时
   * 由主进程 AgentRunner.executeTask 解析（解析点只有一个，§6.3）并随 task-config 按轮下发。
   * 缺省 = 用 AGENT_CONFIG 的模型——不带该键的旧载荷零变化。接收侧（runtime-entry
   * runTaskChatLoop）只经 parseTurnModelOverride 整块采用：形状不合法整块忽略并回落，
   * 绝不因本字段抛错（D20）。
   */
  model?: TurnModelOverride;
  /**
   * 多模态团队路由提示（spec 2026-09-26-image-input-multimodal §8 场景 2）：
   * 团队协作会话 + 接待者模型非 vision + 消息带图 + 存在其它 vision 成员时由
   * routeUserChat 构造（成员 vision 经解析链 resolveTurnModel 取该会话里各成员的实际
   * 模型，再按 resolveVisionCapability 解析）。runtime 据此向 leader 注入一次性系统
   * 提示（不落库）。缺省不附。
   */
  visionHint?: { members: Array<{ name: string; model: string }> };
  /**
   * dispatch 模式：父 agent（PM）派来的任务上下文。
   * 设置时本 task 是 sub-agent 收到 PM 的 dispatch；
   * 未设置时是顶层用户消息触发的即时对话。
   */
  dispatchContext?: {
    /** PM 的 assignmentId（dispatch event 的 dispatch_from） */
    fromAssignmentId: string;
    /** dispatch event 的 task_id（用于回 task_reply 关联） */
    task_id: string;
    /**
     * **2026-11-22 起废弃**：历史线协议字段，类型保留仅为兼容（测试可构造残值
     * 验证不覆盖）；runtime 不再消费——子任务预算一律跟随用户预设解析链。
     */
    tool_budget?: number;
    /** PM 的 streamSessionId（用于 renderer 把子 agent 流嵌套渲染到 PM 气泡内对应 dispatch chip 下方） */
    tool_stream_session_id?: string;
    /**
     * 裁决通道已关闭（派发链配额续跑轮，主进程 resumeTask 写入）：runtime 不展示
     * request_adjudication、不注入 signalAdjudication；幻觉调用得到人话说明。
     * 缺省 = 通道开放。与 agent-runner.ts 的 AgentTaskConfig.dispatchContext 同型。
     */
    adjudicationClosed?: boolean;
  };
  /**
   * v2.2 修复（会话工具预算接线）：主进程按 executionSessionId 现解析的有效
   * 工具预算（sessions.settings_json.maxToolCalls → global_settings.maxToolCalls），
   * 每条消息派发时随 task-config 下发——修改会话/全局设置后下一条消息即生效，
   * 不受 warm runtime AGENT_CONFIG 定型影响。2026-11-22 起为子任务预算唯一来源
   * （dispatchContext.tool_budget 废弃不再覆盖）；缺省时回退 AGENT_CONFIG 的
   * maxToolCalls（parseConfig 默认 -1 无限）。
   */
  maxToolCalls?: number;
  /**
   * v2.6.0 断点续跑（spec §5.2/§5.4）：断点回合重建段载荷。设置时
   * runTaskChatLoop 把 messages 拼到 LLM 请求（不重复发 currentBody）、
   * 预算续扣 toolCallsUsed、未消费 steers 重放进 pendingSteers。
   * 缺省时 runChatLoop 行为与历史版本一致（既有 11 个调用点零改动）。
   */
  resume?: {
    /** 重建段 LLMMessage[]；首条 role=user 即原回合指令 */
    messages: import('./llm-provider').LLMMessage[];
    /** 断点前已消耗的工具预算（rebuildTurn.toolCallsUsed） */
    toolCallsUsed: number;
    /** 中断前未消费的中途补充（spec §5.3：流末无后续输出的 steer 入此数组；原文+context 元数据，消费点再渲染） */
    steers: SteerReplayItem[];
    /** 主进程 rebuildTurn 已评估；runtime 侧无需再判（沿用 main 决议） */
    degenerate: boolean;
  };
  /**
   * v2.8.0 Orchestration 元语（Task 2）：followup 续聊前缀——与 resumeTurn
   * 互斥，派发侧保证。设置时 runChatLoop 把前缀拼接在 system 之后、会话历史
   * 之前（fresh session 实际形态 [system, ...前缀, user(body)]）；同现 resume
   * 时 resumeTurn 优先（前缀忽略 + warn）。缺省时行为与历史版本一致。
   */
  historyPrefix?: LLMMessage[];
  /**
   * P1 Task 8（设计 2026-11-24 §6.7）：新回合周期语境与已有回执。主进程
   * AgentRunner.executeTask 经 child.send({ type: 'task-config' }) 条件透传
   * （缺省不带）；runTaskChatLoop 在首次 LLM 请求前经
   * applyCycleCtxFromTaskConfig 消费。与 agent-runner.ts 的
   * TaskConfig.cycleCtx 同型。
   */
  cycleCtx?: CycleTurnContext;
  /**
   * 叫起回合标记（设计 2026-11-26-autonomous-leader-continuous-reply §6.7）：
   * 'wake' = 主进程回执投递叫起的回合——回合结束时既无产出文本也无工具调用
   * → 安静收工（终文空串，不填「(空回复)」，D9）；历史重建不带
   * excludeTrailingOwnerRow（时序最后的用户轮正是最新一条回执行）。缺省 =
   * 普通回合，旧线协议零变化。与 agent-runner.ts 的 TaskConfig.turnKind 同型。
   */
  turnKind?: 'wake';
}

/**
 * task-config 的 `model` 块的接收侧形状守卫（spec 2026-12-15 §6.2 / D20）。
 *
 * **对任何输入都不抛错**：task-config 监听（runtime-entry createTaskMessageListener）里的
 * 异常会 `process.exit(1)`，连带杀掉同一常驻进程里其它会话的在跑回合——所以读 model 块
 * 只能经由本函数。十个字段**全部必填**（R-P1）：任一字段缺失或类型错即整块拒收（返回
 * null），由调用方回落 AGENT_CONFIG 的模型，不做部分采用（半块并入会沿用原供应商的旧值：
 * 比如 key 换了、超时还是原供应商的）。主进程是唯一生产者，发送前保证形状。
 *
 * 只查缺字段与类型错，不查取值是否合理（空串按类型合法放行，与 parseConfig 对
 * AGENT_CONFIG 的口径一致）；数值须为非负有限数。`streamIdleTimeoutMs` 恒在且合法的
 * `0`（不限制）照常接受——不能把 0 当缺省。
 *
 * @returns 形状合法时返回只含十个字段的新对象（块外的键不透传）；否则 null
 */
export function parseTurnModelOverride(raw: unknown): TurnModelOverride | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.modelName !== 'string' ||
    typeof o.modelBaseUrl !== 'string' ||
    typeof o.llmApiKey !== 'string'
  ) {
    return null;
  }
  if (o.modelPlatform !== 'openai' && o.modelPlatform !== 'anthropic') return null;
  if (!isThinkingRequest(o.thinking)) return null;
  if (!isNonNegativeFinite(o.contextWindow)) return null;
  if (!isNonNegativeFinite(o.outputTokens)) return null;
  if (!isNonNegativeFinite(o.streamIdleTimeoutMs)) return null;
  if (o.modelMaxTokensParam !== 'max_tokens' && o.modelMaxTokensParam !== 'max_completion_tokens') {
    return null;
  }
  if (typeof o.vision !== 'boolean') return null;
  return {
    modelName: o.modelName,
    modelBaseUrl: o.modelBaseUrl,
    modelPlatform: o.modelPlatform,
    llmApiKey: o.llmApiKey,
    thinking: o.thinking,
    contextWindow: o.contextWindow,
    outputTokens: o.outputTokens,
    modelMaxTokensParam: o.modelMaxTokensParam,
    streamIdleTimeoutMs: o.streamIdleTimeoutMs,
    vision: o.vision,
  };
}

/** 形状守卫用：非负有限数（NaN / Infinity / 负数都不算） */
function isNonNegativeFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

/**
 * 从 AGENT_CONFIG 的 JSON 解析结果中抽取并校验配置字段。
 * M2 新增字段（agentType/subAgents/skills/mcpNames）缺省时给安全默认值，
 * 使旧版 AGENT_CONFIG 仍能正常运行（渐进式集成）。
 */
export function parseConfig(raw: unknown): RuntimeConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('AGENT_CONFIG 不是合法 JSON 对象');
  }
  const r = raw as Record<string, unknown>;
  const {
    agentAssignmentId,
    agentUserId,
    systemPrompt,
    modelName,
    modelBaseUrl,
    llmApiKey,
    modelPlatform,
    workspaceDir,
    workspaceId,
    role,
    subAgents,
    skills,
    mcpNames,
    pluginTools,
    pluginHooks,
    grantedPluginTools,
    allowedTools,
    deniedTools,
    isLeader,
    devMode,
  } = r;
  if (
    typeof agentAssignmentId !== 'string' ||
    typeof agentUserId !== 'string' ||
    typeof systemPrompt !== 'string' ||
    typeof modelName !== 'string' ||
    typeof llmApiKey !== 'string' ||
    typeof workspaceDir !== 'string' ||
    typeof workspaceId !== 'string'
  ) {
    throw new Error(
      'AGENT_CONFIG 缺少必要字段（agentAssignmentId/agentUserId/' +
        'systemPrompt/modelName/llmApiKey/workspaceDir/workspaceId）',
    );
  }
  // v1.3 字段：role（原 agentType 重命名）；缺省/不合法时按 standalone 处理
  const resolvedRole =
    role === 'main' || role === 'sub' ? role : 'standalone';
  const resolvedSubAgents = Array.isArray(subAgents)
    ? (subAgents.filter(isSubAgentRef) as SubAgentRef[])
    : [];
  const resolvedSkills = Array.isArray(skills)
    ? (skills.filter(isRuntimeSkillRef) as RuntimeSkillRef[])
    : [];
  const resolvedMcpNames = Array.isArray(mcpNames)
    ? mcpNames.filter((n): n is string => typeof n === 'string')
    : [];
  // 插件系统 P2：pluginTools 形状过滤（坏条目剔除不炸启动——子进程降级面）
  const resolvedPluginTools = Array.isArray(pluginTools)
    ? (pluginTools.filter(
        (p): p is PluginToolRef =>
          typeof p === 'object' &&
          p !== null &&
          typeof (p as PluginToolRef).pluginId === 'string' &&
          typeof (p as PluginToolRef).rootDir === 'string' &&
          Array.isArray((p as PluginToolRef).modulePaths),
      ) as PluginToolRef[])
    : [];
  // 2026-11-19：grantedPluginTools 缺省/坏形状按「不过滤」处理（旧配置兼容）
  const resolvedGrantedPluginTools = Array.isArray(grantedPluginTools)
    ? grantedPluginTools.filter((n): n is string => typeof n === 'string')
    : undefined;
  // M3 工具权限：缺省/不合法时按"不限制"处理（空 allowedTools = 全放行，空 deniedTools = 无禁用）
  const resolvedAllowedTools = Array.isArray(allowedTools)
    ? allowedTools.filter((n): n is string => typeof n === 'string')
    : [];
  const resolvedDeniedTools = Array.isArray(deniedTools)
    ? deniedTools.filter((n): n is string => typeof n === 'string')
    : [];
  return {
    agentAssignmentId,
    agentUserId,
    systemPrompt,
    modelName,
    modelBaseUrl: typeof modelBaseUrl === 'string' ? modelBaseUrl : undefined,
    // P3 Task 1：modelPlatform 仅在合法字面量时透传，否则保持 undefined 触发 baseUrl 启发式
    modelPlatform:
      modelPlatform === 'openai' || modelPlatform === 'anthropic'
        ? modelPlatform
        : undefined,
    llmApiKey,
    workspaceDir,
    workspaceId,
    role: resolvedRole,
    subAgents: resolvedSubAgents,
    skills: resolvedSkills,
    mcpNames: resolvedMcpNames,
    pluginTools: resolvedPluginTools,
    pluginHooks: pluginHooks === true ? true : undefined,
    grantedPluginTools:
      resolvedGrantedPluginTools !== undefined && resolvedGrantedPluginTools.length > 0
        ? resolvedGrantedPluginTools
        : undefined,
    allowedTools: resolvedAllowedTools,
    deniedTools: resolvedDeniedTools,
    // v25：isLeader 缺省/类型不符时按「非 leader」处理（旧配置无旧兼容负担）
    isLeader: typeof isLeader === 'boolean' ? isLeader : false,
    devMode: typeof devMode === 'boolean' ? devMode : false,
    // 默认 -1（无限，2026-11-09 与 DEFAULT_MAX_TOOL_CALLS 对齐）；2026-11-22 起 dispatch 任务同样跟随此解析链（tool_budget 废弃不覆盖）
    maxToolCalls: typeof r.maxToolCalls === 'number' ? r.maxToolCalls : -1,
    botName: typeof r.botName === 'string' ? r.botName : undefined,
    botAvatar: typeof r.botAvatar === 'string' ? r.botAvatar : undefined,
    // v1.5：roomId/streamSessionId 缺省空字符串（spawn 时不带 per-message 状态）；
    //   parentStreamSessionId 缺省 undefined（非嵌套场景）。FileTools 不消费此三字段。
    roomId: typeof r.roomId === 'string' ? r.roomId : '',
    streamSessionId: typeof r.streamSessionId === 'string' ? r.streamSessionId : '',
    parentStreamSessionId:
      typeof r.parentStreamSessionId === 'string' ? r.parentStreamSessionId : undefined,
    currentTaskId:
      typeof r.currentTaskId === 'string' && r.currentTaskId.length > 0
        ? r.currentTaskId
        : undefined,
    // 压缩重构：窗口元数据缺省/非法按 0（未知）处理——旧 AGENT_CONFIG 兼容 + fail-safe
    contextWindow: typeof r.contextWindow === 'number' && r.contextWindow > 0 ? r.contextWindow : 0,
    outputTokens: typeof r.outputTokens === 'number' && r.outputTokens > 0 ? r.outputTokens : 0,
    // B1：输出上限参数名（仅合法字面量透传；缺省 = max_tokens 旧语义）
    modelMaxTokensParam:
      r.modelMaxTokensParam === 'max_completion_tokens' ? 'max_completion_tokens' : undefined,
    // 供应商预设：thinking 结构守卫失败 → undefined（不发参数，fail-safe）
    thinking: isThinkingRequest(r.thinking) ? r.thinking : undefined,
    // vision：缺省/非布尔按 false（旧 AGENT_CONFIG 兼容 + fail-safe 剥图）
    vision: r.vision === true,
    // 子进程落盘基准（apply_patch 备份等）：仅非空字符串透传，否则回退消费方缺省
    userDataDir:
      typeof r.userDataDir === 'string' && r.userDataDir.length > 0
        ? r.userDataDir
        : undefined,
    // Windows 沙箱探测快照：形状守卫失败 → undefined（子进程回退自行探测，fail-safe）
    sandboxProbe: isSandboxProbeSnapshot(r.sandboxProbe) ? r.sandboxProbe : undefined,
    // 文件访问生效模式：仅 'proxy' 透传，缺省/其它一律 direct（旧 AGENT_CONFIG 兼容）
    fileIoMode: r.fileIoMode === 'proxy' ? 'proxy' : 'direct',
    // 流空闲超时覆盖（spec 2026-12-14 §5.1）：非负有限数字透传（含 0=不限制），其余/缺省归一 undefined（默认 600s）
    streamIdleTimeoutMs:
      typeof r.streamIdleTimeoutMs === 'number' &&
      Number.isFinite(r.streamIdleTimeoutMs) &&
      r.streamIdleTimeoutMs >= 0
        ? r.streamIdleTimeoutMs
        : undefined,
  };
}

/** 运行时类型守卫：沙箱探测快照两字段均为 string | null */
function isSandboxProbeSnapshot(v: unknown): v is SandboxProbeSnapshot {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  const ok = (x: unknown): boolean => x === null || typeof x === 'string';
  return ok(o.windowsShell) && ok(o.executionPolicy);
}

/** 运行时类型守卫：SubAgentRef 必须含 slug/assignmentId/description 三个字符串字段 */
function isSubAgentRef(v: unknown): v is SubAgentRef {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.slug === 'string' &&
    typeof o.assignmentId === 'string' &&
    typeof o.description === 'string'
  );
}

/** 运行时类型守卫：RuntimeSkillRef 必须含 slug/cachePath 两个字符串字段 */
function isRuntimeSkillRef(v: unknown): v is RuntimeSkillRef {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.slug === 'string' && typeof o.cachePath === 'string';
}

