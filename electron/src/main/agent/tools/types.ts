// electron/src/main/agent/tools/types.ts
// 工具模块统一接口 + 共享上下文。每个工具模块实现 ToolModule，
// 由 tools/index.ts 聚合并路由。

import type { WorkspaceFS } from '../../files/workspace-fs';
import type { SkillRegistry } from '../../skill/registry';
import type { RuntimeRoles } from '../runtime-roles';
import type { LLMToolDef } from '../llm-provider';
import type { StreamChunk } from '../stream-chunk';
import type { ToolCatalogEntry } from './catalog-entry';
import type { ToolPermissionConfig } from './shared/permission';
import type { ReadTracker } from './shared/read-tracker';
import type { SandboxedExecRequest, SandboxedExecResult } from './shared/sandboxed-exec';

/**
 * request_human / request_adjudication 的候选方案项（D9 收敛——原在
 * AdjudicationSignalPayload 与 requestHumanFromAgent 各内联一份逐字相同的
 * 字面量）。形状即线协议载荷（P2 裁决协议 / request_human 工具入参），别名
 * 透明：既有调用方与线协议形状零变化。
 */
export interface HumanOptionItem {
  id: string;
  label: string;
  description?: string;
}

/**
 * P2 裁决协议（spec 2026-11-22 §5.2）：request_adjudication 的裁决载荷
 * （子 agent → 队长，options 与 request_human 同形）。不落 human_requests——
 * 队长不是 human，不占用户请求面；随 task_reply needs_input 回执投递。
 */
export interface AdjudicationSignalPayload {
  /** 裁决标题（≤40 字，用作【需裁决】行标题与泳道里程碑呈现；不产生唤醒消息） */
  title: string;
  /** 问题全文 + 证据摘要（队长据此拍板或转述给用户） */
  prompt: string;
  /** 候选方案（可选） */
  options?: HumanOptionItem[];
}

/** 工具执行时的共享上下文。runtime-entry 在每次工具调用前组装并传入。 */
export interface ToolContext {
  wsFs: WorkspaceFS;
  workspaceId: string;
  workspaceDir: string;
  skillRegistry: SkillRegistry;
  streamSessionId: string;
  parentStreamSessionId?: string;
  roomId: string;
  sendStreamChunk: (chunk: StreamChunk) => void;
  permissionConfig: ToolPermissionConfig;
  /**
   * v2.3 任务工具：创建者 user ID（从 workspaces.owner_id 注入）。
   * LLM 不必填、也禁止覆盖 args 中的同名键——避免 FK 违约 + 跨用户冒名。
   */
  creatorUserId: string;
  /**
   * v1.5.1：当前 chat loop 的 abortSignal。
   * 长任务工具（bash/webfetch）应监听此 signal，被中断时立即清理（SIGKILL 子进程 / abort fetch）
   * 并 resolve "已中断"，否则会等到自身 timeout 才返回，期间用户停止按钮无效。
   */
  abortSignal?: AbortSignal;
  /**
   * v2.3 Read-before-Edit：维护 streamSession 维度已读取文件集合。
   * 文件写工具（edit_file / write_file 覆盖场景）写盘前必须 assertRead；
   * 可选——未注入时跳过守门（向后兼容旧调用方）。
   */
  readTracker?: ReadTracker;
  /**
   * v2.5 变更账本：当前关联任务 id（task-driven runtime 派发，快速会话等
   * 场景无任务 → undefined，记账时归一为 null）。写工具记账（RecordCtx.taskId）
   * 消费；可选——未注入不影响既有流程（向后兼容旧调用方）。
   */
  taskId?: string;
  /**
   * 归属制（spec 2026-09-15 §5.1）：当前 runtime 的 agent 实例 ID
   * （workspace_agent_members.instance_id）。runtime-entry 从 AGENT_CONFIG
   * 的 agentAssignmentId 注入；浏览器工具据此路由专属 tab。缺省（测试直调
   * 无 runner）由消费方归一为 'user'。
   */
  agentInstanceId?: string;
  /**
   * 主进程 userData 目录绝对路径（spawn-helpers 经 AGENT_CONFIG 定型注入）。
   * 工具在 runtime 子进程执行——无 electron API，apply_patch 备份等落盘位置
   * 以此为基准；缺省（测试直调 / 旧配置）由消费方回退 os.tmpdir()。
   */
  userDataDir?: string;
  /**
   * v2.1 office-pro（spec 2026-11-03 §5.2）：受管沙箱执行（决策 + 收集 + 超时/
   * 中止强杀 + 输出截断）。插件工具无法 import 内部模块，经 ctx 注入；未注入
   * （旧调用方/单测直调）时消费方必须拒绝执行，不得降级裸 spawn。
   */
  execSandboxed?: (req: SandboxedExecRequest) => Promise<SandboxedExecResult>;
  /** v2.1 office-pro：变更账本记账薄封装（recordChangeSafe 同参语义；toolName 用完整工具名） */
  recordFileChange?: (
    toolName: string,
    relPath: string,
    op: 'create' | 'modify' | 'delete',
    before: string | Buffer | null,
    after: string | Buffer | null,
  ) => unknown;
  /**
   * P2 裁决协议（spec 2026-11-22 §5.2）：回合级信号，由 runTaskChatLoop 注入
   * （仅 dispatchContext 场景），request_adjudication 工具调用置位；工具调用后
   * 回合以 needs_input 收尾（task_reply body 携带 adjudication 载荷）。缺省
   * （非 dispatch 场景 / 测试直调）时该工具人话报错引导 request_human。
   */
  signalAdjudication?: (payload: AdjudicationSignalPayload) => void;
  /**
   * 失败回执信号（设计稿 D12，2026-11-29）：回合级信号，由 runTaskChatLoop
   * 注入（仅 dispatchContext 场景），fail_task 工具调用置位；回合收尾据此把
   * task_reply 状态判为 failed（fail_task 是子 agent 的失败通道，回执不再
   * 错报 completed）。缺省（非 dispatch 场景 / 测试直调）不影响 fail_task
   * 既有落账行为。
   */
  signalTaskFailure?: () => void;
  /**
   * 协作机制按角色注入（设计 2026-11-29-dispatch-chain-off-task-board §5.3 / D2）：
   * 本回合运行时角色集合（队长 / 子 agent / 执行者，可叠加），runChatLoop 开头
   * 每回合算一次、doExecuteTool 组装 toolCtx 时随 ctx 透传。Task 3 的服务端闸
   * 读它核对机制工具调用者的角色（可见面注入是第一道闸，这是第二道）。
   * 缺省（测试直调旧形态 / 未进 runChatLoop）= 无角色信息。
   */
  mechanismRoles?: RuntimeRoles;
}

/** 工具模块统一接口。每个类别一个实现。 */
export interface ToolModule {
  getDefs(): LLMToolDef[];
  /** 目录自描述（v2.x 单一真相源）：与 getDefs() 一一对应的目录条目 */
  getCatalog(): ToolCatalogEntry[];
  handles(name: string): boolean;
  execute(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

export class UnknownToolError extends Error {
  constructor(name: string) {
    super(`未知工具: ${name}`);
    this.name = 'UnknownToolError';
  }
}
