// electron/src/main/agent/runtime-entry.ts
//
// Agent runtime 子进程入口（task-driven 单轨）。由 runtime-spawner.ts fork 启动，
// 配置经 AGENT_CONFIG（JSON）传入；入站经 task-config / shutdown IPC（task-reply
// IPC handler 仍注册、生产无发送方——直推已退役，见 createTaskMessageListener），
// 出站 dispatch/task_reply/abort 经内部事件桥（child IPC → 主进程 RouterService），
// 最终消息由 chunk 路径落 SQLite。
//
// 能力线：Skill（SkillRegistry + 虚拟工具）/ MCP（IPC 桥发现与调用，见 mcp-bridge.ts）/
// Dispatch（dispatch:<slug> 工具 + pending 等待，见 dispatch-wait.ts）。
// chat loop：组装上下文 → 循环 LLM + 工具执行（预算 -1/0/N）→ 流式 chunk。
//
// 注意：此入口运行在独立子进程中，不要 import 主进程模块（logger / MCP Host / DB）。
// 统一用 process.stdout/stderr 输出，由父进程 runtime-spawner 转发到主日志。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WorkspaceFS, setDefaultContentIo } from '../files/workspace-fs';
import { BridgeContentIo, handleFileIoResp } from '../files/file-io/file-io-bridge';
import { DirectContentIo } from '../files/file-io/content-io';
import { createLLMProvider, toWireToolName, type LLMMessage, type LLMToolCall, type LLMToolDef } from './llm-provider';
import type { ThinkingRequest } from '../llm/provider-presets';
import {
  parseConfig,
  parseTurnModelOverride,
  type RuntimeConfig,
  type TaskConfig,
  type ExpandedContext,
  type ExpandedImageItem,
} from './runtime-config';
import { formatBudgetHint, formatDispatchHint, formatTaskHint, buildMandateHint, buildSteerRespondHint, formatClockHint, formatWorkspaceHygieneHint } from './prompt-hints';
import { logToolCall } from './tools/shared/audit';

import {
  requestPreToolUse,
  notifyPostToolUse,
  type PreToolUseDecision,
} from './plugin-hook-bridge';

/** preToolUse 桥注入点（测试用；生产恒为 requestPreToolUse——fail-open 语义） */
let preToolUseHook: typeof requestPreToolUse = requestPreToolUse;

export function __setPreToolUseHookForTest(
  fn:
    | ((payload: { workspaceId: string; toolName: string; args: Record<string, unknown> }) => Promise<PreToolUseDecision | null>)
    | null,
): void {
  preToolUseHook = fn ?? requestPreToolUse;
}
import {
  assertToolAllowed,
  filterVisibleToolDefs,
  ToolNotAllowedError,
} from './tools/shared/permission';
import {
  estimateTokens,
  estimateConversation,
  COMPACTION_BUFFER_TOKENS,
  COMPACTION_KEEP_TOKENS,
  COMPACTION_MIN_TRIGGER,
} from './tools/shared/token-estimate';
import { serializeMessages } from '../compaction/serialize';
import { getWorkspace } from '../workspace/crud';
import {
  getVirtualToolDefs,
  getDispatchToolDefs,
  getOrchestrationToolDefs,
  getBuiltinLoopToolDefs,
} from './builtin-tools';
import { buildToolRegistry, executeTool as executeToolModule, getAllToolDefs } from './tools';
// bash 后台命令表（设计 2026-12-07-bash-background-tasks R13 / §7）：聊天循环的
// 两处消费——循环检测的豁免判定（真在等的读取不进签名窗口）与流收尾清理
// （end chunk 发出后清掉本流的后台命令表），另由 disconnect 收尾读取全表
import { disposeBgCommands, isExemptBgReadCall, listAllBgCommands } from './tools/background-tasks';
import { killProcessGroupSync } from './tools/shell-background';
import {
  createDisconnectHandler,
  DISCONNECT_CLEANUP_BUDGET_MS,
  filterLiveBgForDisconnect,
} from './tools/disconnect-exit';
// 协作机制按角色注入（设计 2026-11-29-dispatch-chain-off-task-board §5.3 / D2）：
// 角色判定（Task 1）+ 每轮可见面的机制工具名单
import {
  MECHANISM_TOOL_NAMES,
  hasActiveBoardTask,
  subAgentRoundHint,
  visibleMechanismTools,
  resolveRuntimeRoles,
  type RuntimeRoles,
} from './runtime-roles';
import { assembleToolModules, toolSourceFor } from './tools/plugin-tools';
import type { ToolModule, ToolContext, AdjudicationSignalPayload } from './tools/types';
import { ReadTracker } from './tools/shared/read-tracker';
import { execSandboxed } from './tools/shared/sandboxed-exec';
import { buildRecordCtx, recordChangeSafe, toJournalRelPath } from './tools/shared/change-journal';
import { SkillRegistry } from '../skill/registry';
import { sendStreamChunk, type StreamChunk } from './stream-chunk';
// v2.6.0 断点续跑取 RebuiltTurn 类型；会话连续性 B 段（spec 2026-09-14 §4）取
// rebuildSessionContext 运行时值——其传递依赖 logger / storage 与本入口既有的
// memory / storage/db 运行时引入同源，无新增耦合
import {
  rebuildSessionContext,
  applyRecentImageReplay,
  type RebuiltTurn,
  type RebuiltSessionContext,
} from './turn-reconstructor';
import { MAX_IMAGES_PER_REQUEST } from '../im/context-expander';
import {
  discoverMcpTools,
  requestMcpCall,
  hasDueMcpDiscoveryRetry,
  retryFailedMcpDiscovery,
  mcpDiscoveryFailureOf,
  listMcpDiscoveryFailures,
  // 启动期发现预算（agent-wake-reliability）：boot 的 discoverMcpTools 只给它
  // 有界预算（单 server 10s / 总 20s），慢 MCP 不再把 boot 拖进握手超时
  BOOT_MCP_DISCOVERY_PER_SERVER_MS,
  BOOT_MCP_DISCOVERY_TOTAL_MS,
  type McpBootDiscoveryBudget,
} from './mcp-bridge';
// 回合起点的停止闩（设计 2026-12-09 mcp-session-recovery · R16）：补发现的等待
// 发生在 runChatLoop 的 abort 监听器注册之前，等待期间点停止要靠它接住
import { createTurnAbortLatch } from './turn-abort-latch';
import { McpToolError } from '../mcp/types';
import { buildTaskReply } from './dispatch';
// v2（P1 Task 5）：内部事件桥——dispatch/task_reply/abort_dispatch 经 child IPC
// 直达主进程 RouterService，取代 Matrix 自定义 event 传输
import { sendTaskReplyEvent, sendReceiptReadEvent, hasChildIpcChannel } from './internal-event';
// 回执状态枚举守卫（裁量③：入站载荷校验不另造一份枚举——runtime-entry 的
// receipt 字面量联合与 isReceiptStatus 判定都收敛到写侧单源，将来加第五个
// 状态时此处自动跟进，不会把合法回执静默判非法、拒收 + 反复补投）
import { isReceiptStatus, receiptInjectLabel, type ReceiptStatus } from './receipt-meta';
// 派发回执状态判定（设计稿 D12）：回合末回执状态的单点纯函数——判定序
// adjudication → needs_input、failed/aborted → failed、finalText 兜底，
// 判定表整体单测锁定（tests/agent/dispatch-reply-status.test.ts）
import { resolveDispatchReplyStatus } from './dispatch-reply-status';
// 任务生命周期 v2（P1 修复 2026-11-14）：agent 工具（submit_task / request_human
// / fail_task）在本子进程内 emit 的 run/human 推送事件，经消息泵转发主进程——
// boot 时把 lifecycle-runs 的两 sink 接到 process.send
import { forwardLifecycleEvents } from '../task/lifecycle-runs';
import {
  executeDispatch,
  executeFollowup,
  executeWaitChains,
  handleTaskReplyIpc,
  handleCycleContextIpc,
  handleCycleClosedIpc,
  sessionCycleCtx,
  resolveCycleInject,
  cacheReadReceipt,
  resolveCycleEnded,
  dispatchAckText,
  setDispatchTraceEnabled,
  getSessionDispatchScope,
  applyCycleContext,
  cacheReplayReceipts,
  clearLocalInFlight,
  clearLocalInFlightOfSession,
} from './dispatch-wait';
// v2.9 事件驱动 dispatch：仅取心跳间隔契约常量（与主进程 DispatchRegistry
// 死亡检测共享同一数值源；模块为纯逻辑，子进程引入无副作用）
import { HEARTBEAT_INTERVAL_MS } from './dispatch-registry';
import { getMemoryProvider, type TaskContext } from '../memory';
import { getTodosForSession, completeInProgressTodos } from './tools/todo-tools';
import type { TodoItem } from './tools/todo-types';
import { getDb } from '../storage/db';
// 任务回合对账门禁（spec 2026-09-28 §3.1）：子进程直读任务行开态——文件级
// WAL 多进程访问是 memory 工具 / 变更账本既有先例；查询包 try/catch 降级
//（钩子是软提醒，绝不因存储故障阻塞回合终止路径）
import { getTask } from '../storage/tasks/repo';
import { setJournalStore } from '../journal/recorder';
import {
  reprobeSandbox,
  hydrateSandboxProbeFromParent,
  type SandboxProbeSnapshot,
} from '../sandbox/probe';
import { createJournalStore } from '../journal/store';
// 浏览器工具 IPC 桥（主机验收 P0 修复）：BrowserManager 持 WebContentsView 只能
// 活在主进程——子进程以 IPC 代理端口注入 initBrowserTools，见 browser-ipc-bridge.ts
import { createBrowserToolsIpcBridge, handleBrowserOpResult } from './tools/browser-ipc-bridge';
import { initBrowserTools } from './tools/browser-tools';
// v2.4.x 网络信任门 IPC 桥（net-trust-bridge.ts）：信任门状态活在主进程
// （grants 随 agent-runner 任务生命周期 + 信任卡推送需 webContents），子进程
// shell-tools 经此桥往返 effective / wait 两 op
import { handleNetTrustOpResult } from './tools/net-trust-bridge';
// 打开外部应用申请子进程侧桥（2026-12-24 设计 §5.4）：主进程 open-external:result 应答
// 经 createTaskMessageListener 分发到 handleOpenExternalResult；类型常量用协议叶子
import { handleOpenExternalResult } from './tools/open-external-bridge';
import { OPEN_EXTERNAL_RESULT_TYPE } from '../sandbox/open-external-protocol';
import { handlePermissionResult } from './tools/permission-bridge';
import { PERMISSION_RESULT_TYPE } from '../sandbox/permissions/protocol';
import { handleProcessOpResult } from './tools/process-bridge';
import { handleTaskOpResult } from './tools/task-ipc-bridge';
// 写授权硬门控拒绝广播（spec 2026-10-03 hard-gate §4.4）：主进程经
// runtime-registry.broadcastWriteGrantDenied → child.send(write-grant-denied) →
// runtime-entry 此分支路由至 write-grant-wait 的通知器。
import { notifyWriteGrantDenied } from './tools/write-grant-wait';
// v2.11 输入框上下文（spec 2026-09-16 §5.5）：task-config.context / steer.context
// 经 renderTurnBody 包装进本轮用户正文；isExpandedContext 收窄 steer 载荷形状
import { renderTurnBody, isExpandedContext } from './turn-context';

/**
 * chat loop 运行时上下文：在启动时构建一次，后续每轮对话复用。
 * 把 SkillRegistry / 工具列表 / system prompt 等可复用状态集中管理，
 * 避免每条消息都重新发现工具或重新注册 skill。
 */
export interface RuntimeContext {
  wsFs: WorkspaceFS;
  skillRegistry: SkillRegistry;
  tools: LLMToolDef[];
  /** 含 skill 索引的完整 system prompt（Layer 1 已注入） */
  systemPrompt: string;
  // === v1.5 工具库共享上下文（与 ToolContext 对齐，子集） ===
  /** workspace UUID——FileTools 不消费，Phase 2+ 的 git/lsp/todo 按 workspace 索引 store */
  workspaceId: string;
  /** workspace 绝对路径——Phase 2+ 的 ShellTools 的 cwd */
  workspaceDir: string;
  /** 当前 Matrix room ID；Phase 1 FileTools 不消费 */
  roomId: string;
  /** 流式会话 ID（每条用户消息分配新 UUID）；Phase 1 FileTools 不消费 */
  streamSessionId: string;
  /** 父 agent 流式会话 ID（v1.4 dispatch 嵌套场景）；非嵌套时为 undefined */
  parentStreamSessionId?: string;
  /** 流式 chunk 推送回调（兼容 v1.4 wire format：直接 process.send(chunk)） */
  sendStreamChunk: (chunk: StreamChunk) => void;
  /** 工具模块注册表（启动时构建一次，doExecuteTool 复用） */
  toolModules: ToolModule[];
  /** v2.3 任务工具注入：creatorUserId 从 workspaces.owner_id 派生，LLM 不可覆盖 */
  creatorUserId: string;
  /**
   * v1.5.1：当前 chat loop 的 abortSignal。
   * executeDispatch 监听此 signal，被中断时立即 reject（否则 PM 在 await dispatch
   * 阻塞 6 分钟渐进式超时期间无法响应停止按钮）。
   */
  abortSignal?: AbortSignal;
  /**
   * P2 裁决协议（spec 2026-11-22 §5.2）：回合级信号——dispatch 子 agent 调
   * request_adjudication 时置位。runTaskChatLoop 注入（仅 dispatchContext 场景），
   * 工具调用后回合以 needs_input 收尾（task_reply body 携带 adjudication 载荷）。
   * 非 dispatch 场景缺省——request_adjudication 据此报错引导 request_human。
   */
  signalAdjudication?: (payload: AdjudicationSignalPayload) => void;
  /**
   * 失败回执信号（设计稿 D12，2026-11-29）：回合级信号——dispatch 子 agent 调
   * fail_task 时置位。runTaskChatLoop 注入（仅 dispatchContext 场景），回合收尾
   * 据此把 task_reply 状态判为 failed（子 agent 已自报失败，回执不再错报
   * completed）。非 dispatch 场景缺省——fail_task 落账行为不受影响。
   */
  signalTaskFailure?: () => void;
  /**
   * 协作机制按角色注入（设计 2026-11-29-dispatch-chain-off-task-board §5.3 / D2）：
   * 本回合的运行时角色集合（队长 / 子 agent / 执行者，可叠加）。runChatLoop 开头
   * 每回合算一次并写在本 ctx 上（runTaskChatLoop 传入的 per-run 变体——与
   * ctx.abortSignal 同一做法）；消费方：chatTools 组装层（每轮可见面按角色追加
   * 机制工具定义）与 doExecuteTool（随 toolCtx 透传，Task 3 服务端闸读它）。
   * 缺省（测试直调旧形态 / 未进 runChatLoop 的路径）= 无角色信息，机制工具
   * 可见面照旧缺失（启动面已剔除）。
   */
  mechanismRoles?: RuntimeRoles;
}

let traceEnabled = false;

/** 错误带栈前 3 帧（工具/压缩错误可观测性——D-P5-2 排障依据，审查 I1） */
/** 回合中断统一错误（name='AbortError' 是批次边界中断退出的识别约定） */
function abortErr(): Error {
  const e = new Error('用户停止');
  e.name = 'AbortError';
  return e;
}

/**
 * 在途工具执行的 abort race（spec 2026-11-19 abort-tool-inflight §3.1）：
 * signal 触发即以 AbortError reject——不依赖工具自身监听 signal。
 * 用户实证：grep 不监听 signal，abort 广播后在途执行照跑 5 分钟（回合不死、
 * 13 次停止完成而 UI 悬转——时代入 abortTurn，该入口已随 P2 停止切片退役，
 * 现停止走 stopAll 急停）。race 只是快速返回：原工具 Promise 无法
 * 强杀，其残留执行随回合退出 / 主进程 5s 强杀保底回收。
 * race 先于 abort 完成/失败时移除监听，防 listener 泄漏。
 */
function raceToolWithAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortErr());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(abortErr());
    };
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        cleanup();
        resolve(v);
      },
      (e) => {
        cleanup();
        reject(e);
      },
    );
  });
}

function errWithTrace(err: unknown): string {
  if (err instanceof Error) {
    const frames = String(err.stack ?? '')
      .split('\n')
      .slice(1, 4)
      .join(' <= ');
    return frames ? `${err.message}\n[at] ${frames}` : err.message;
  }
  return String(err);
}

// v2.3 Read-before-Edit：进程级 ReadTracker 单例。
// task-driven runtime = 一任务一进程（WarmPool.release 也是销毁不复用），进程退出即
// 生命周期终点，故无需 clear()。buildRuntimeContext 与 doExecuteTool 两处 ctx 组装点
// 共用此实例，保证 read 标记（read_file）与守门判定（edit_file / write_file）落在
// 同一存储上——此前两处均未注入，可选链静默失效导致守门在生产 no-op（终审 C1）。
const readTracker = new ReadTracker();

// 启动期 MCP 发现预算（agent-wake-reliability）：boot 的 discoverMcpTools 只拿
// 有界预算（数值单源在 mcp-bridge），父进程握手超时（runtime-spawner 的
// RUNTIME_READY_TIMEOUT_MS = 60s）必须覆盖本预算 + 余量——关系由
// tests/agent/runtime-boot-handshake.test.ts 的常量锁钉死。
const BOOT_MCP_DISCOVERY_BUDGET: McpBootDiscoveryBudget = {
  perServerMs: BOOT_MCP_DISCOVERY_PER_SERVER_MS,
  totalMs: BOOT_MCP_DISCOVERY_TOTAL_MS,
};

// ─── 压缩合成条前缀（spec §6.1/§6.2 + Task 4 审查交接） ─────────────────────
//
// 需要 isSyntheticUserMessage 认作「合成条」的几类 role=user 消息的前缀登记表
// ——压缩产出的摘要（两种）与 harness 自己压入的系统提示（auto 压缩后的续行
// 合成条、F1 收尾校验、任务回合对账、回应轮之后的续作提示；行尾注释指向产出点）。
// runCompaction 里三处判定共用本清单（防漂移）：
//   1. head 序列化跳过：主进程已从 DB 读 prior 摘要合并进新摘要——再序列化
//      摘要条 = prior 双重计入；系统提示是 harness 的样板文字，不进摘要；
//   2. 尾部选择锚定跳过： mandate 锚点取最后一条「真实」user 消息，锚到合成条
//      会把当前 user 消息误判进可压缩区（切断 mandate 所在轮）；
//   3. coveredUntil 取 head 末条「真实消息」的已知时刻——合成条没有 DB 行，跳过。
// 不在本表、也不该进本表的 role=user 消息：steer 注入（不带回执标记的 drain 项
// ——用户插话、裁决材料、周期超时聚合——标签都是 [用户中途补充]）、回执注入
// （[子 agent 已返回] / [子 agent 请求裁决]）、溢出恢复重放的 mandate.userBody
// 与 steer——它们承载的是对话内容，要进摘要，也允许锚落在它们上面（其后的
// 内容整段留在尾部）。
// 增删一类合成条时：改本数组，并让产出点与这里互指（产出点的文案常量旁注明
// 「前缀登记在 COMPACTION_SYNTHETIC_USER_PREFIXES」）；类数不写死在别处。
const COMPACTION_SYNTHETIC_USER_PREFIXES = [
  '[此前对话压缩摘要]',   // rebuildSessionContext 读 session_compactions 注入的 prior 摘要（T4）
  '[历史压缩摘要]',       // 本回合内压缩产出的摘要条
  '[系统] 上下文已自动压缩', // auto 压缩后的续行合成条（spec §6.2）
  '[系统] 待办收尾校验',  // F1 收尾校验轮注入的合成条（见 buildTodoReconcileNotice）
  '[系统] 回合收尾核对',  // 任务回合对账门禁注入的合成条（见 buildTurnReconcileNotice）
  '[系统] 上述回应已发给用户',  // 用户插话回应轮之后的续作提示（见 STEER_RESPONDED_NOTICE）
] as const;

/** mandate 锚点/序列化共用的合成条判定：role=user 且 content 命中任一前缀 */
function isSyntheticUserMessage(m: LLMMessage): boolean {
  return (
    m.role === 'user' &&
    COMPACTION_SYNTHETIC_USER_PREFIXES.some((p) => m.content.startsWith(p))
  );
}

/** auto 压缩后的续行合成条全文（spec §6.2 逐字） */
const AUTO_COMPACT_NOTICE =
  '[系统] 上下文已自动压缩。若仍有未完成的用户请求步骤请继续；否则输出总结并停下。';

/**
 * 用户插话回应轮之后的续作提示（设计 2026-12-16 R2 实施期修订）：回应轮分支把回应
 * 压回上下文后再压这一条，使下一次 LLM 请求以 user 消息收尾——不以 assistant 收尾
 *（runChatLoop 里其余的请求都以 user / tool 消息收尾，续跑重建段以 assistant 收尾的
 * 既有形态除外；Anthropic 方言下尾部 assistant 是 prefill、与 thinking 同开时供应商
 * 可能拒收），显式提示对「答完就停」的模型也更稳。回应为空时同样压（分支里
 * 「空文本不 push assistant」不变）。前缀登记在 COMPACTION_SYNTHETIC_USER_PREFIXES
 * （防成为压缩锚点）。
 */
const STEER_RESPONDED_NOTICE =
  '[系统] 上述回应已发给用户，请继续完成原任务；用户插话里如有新要求，一并处理。';

/**
 * F1（mandate 死锁）收尾校验合成条：终文前仍有 user-source in_progress 待办时注入。
 *
 * 根因背景（2026-09-18 会话实测）：mandate 每轮重写、未完成判定完全依赖 agent 手动
 * todowrite 状态；agent 忘记中途标完成 → mandate 每轮宣称「用户请求未完成」→ 模型把
 * 滞留状态误读为新的用户请求，同一条指令被完整执行两遍。本合成条在回合收尾前强制
 * 模型先核对 todowrite 状态再输出终文（一次性，防循环）。
 */
function buildTodoReconcileNotice(items: Array<{ subject: string }>): string {
  const list = items.map((t) => `  - ${t.subject}`).join('\n');
  return (
    '[系统] 待办收尾校验：以下用户请求的待办仍标记为进行中，但本轮即将结束：\n' +
    `${list}\n` +
    '请核对实际进度：确已完成的项立即用 todowrite 标记 completed；确未完成的项保留状态并在总结中说明原因。' +
    '随后输出最终总结结束本轮。这是状态核对提醒，不是新的任务请求——严禁重复执行已完成的工作。'
  );
}

/**
 * 对账注入轮的未执行 tool_call 合成响应文案（2026-11-04 配对不变量兜底）：
 * 部分 OpenAI 兼容网关 finish_reason=stop 仍附带 tool_calls——这些调用未执行、
 * 无结果，注入轮直接 push 会造成「assistant 带 toolCalls 但无 tool 响应」的
 * 悬空对，下一轮请求被供应商整发 400（与 llm-history-repair 同族防线）。
 */
const RECONCILE_UNEXECUTED_TOOL_RESULT = '[收尾核对注入轮，本条工具调用未执行]';

/**
 * 任务回合对账门禁合成条前缀（turn reconciliation spec 2026-09-28 §3.2）。
 * 导出供 renderer「一键催」镜像同步测试按文件路径引用（board-columns 双镜像
 * TS6059 先例）——措辞改动必须双侧同步，本前缀同时登记在
 * COMPACTION_SYNTHETIC_USER_PREFIXES（防成为压缩锚点）。
 */
export const TURN_RECONCILE_NOTICE_PREFIX = '[系统] 回合收尾核对';

/** 未清项状态中文标注（仅未清项 + 当前状态进入提醒列表，spec §3.2） */
const TODO_STATUS_LABEL: Record<TodoItem['status'], string> = {
  pending: '待处理',
  in_progress: '进行中',
  completed: '已完成',
};

/**
 * 任务回合收尾核对合成条全文（任务生命周期 v2 Task 14：三选一措辞——
 * submit_task / fail_task / request_human）。
 * 覆盖 T-060 割裂面：pending 未清 / 闭合工具 0 次调用均在旧 F1 覆盖外。
 * items 为空（待办全 completed 但任务未收尾）时列表行降级为占位说明——
 * 闭合言语行为缺失单独触发是 spec §3.1 明确要求的触发分支。
 * 双镜像：renderer/src/lib/turn-reconcile.ts 同名模板逐字同步，由
 * turn-reconcile.test.ts 文件读取 + 正则提取锁死。
 */
export function buildTurnReconcileNotice(
  taskId: string,
  items: Array<{ subject: string; status: TodoItem['status'] }>,
): string {
  const list =
    items.length > 0
      ? items.map((t) => `  - ${t.subject}（${TODO_STATUS_LABEL[t.status]}）`).join('\n')
      : '  （无未清待办——但任务尚未调用 submit_task / fail_task / request_human 收尾）';
  return (
    `${TURN_RECONCILE_NOTICE_PREFIX}（非新任务请求）：任务 ${taskId} 仍处于 in_progress，待办存在未清项：\n` +
    `${list}\n` +
    '请三选一：\n' +
    '(a) 实现已完成：调用 todowrite 如实更新，并调用 submit_task 提交验收（你没有完成权限，只有提交权限）；\n' +
    '(b) 技术性失败无法继续：调用 fail_task 并说明原因（需要人帮助改用 request_human）；\n' +
    '(c) 需要人提供信息/决策/系统外操作：调用 request_human，调用后立即结束本回合等待【人工答复】。\n' +
    '严禁重复执行已完成的事项。本提醒一次性，不会再触发。'
  );
}

/**
 * 任务行开态读取（spec §3.1 / §3.4 共用谓词的数据源）：仍 in_progress 时
 * 返回该 id。DB 不可读 / 任务行缺失 / 已闭合一律返回 undefined——门禁是软
 * 提醒，绝不因存储故障阻塞回合终止路径（与入场 journal store 同降级纪律）。
 */
function readOpenTaskId(config: RuntimeConfig): string | undefined {
  const taskId = config.hostTaskId;
  if (taskId === undefined) return undefined;
  try {
    return getTask(taskId)?.status === 'in_progress' ? taskId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * provider 上下文溢出错误特征（spec §7，T6）：错误信息命中即视为「上下文超限」，
 * 可尝试压缩恢复。措辞覆盖 OpenAI（maximum context length / too many tokens）与
 * Anthropic（prompt is too long / token limit exceeded）的典型 4xx 报错。
 * `.{0,20}` 有界距离：避免 'token ... 一大段无关文本 ... limit' 的过拟合误吞。
 */
const OVERFLOW_ERROR_RE = /context|token.{0,20}(limit|exceed)|maximum.{0,20}length|too (long|many)/i;

/**
 * 流中断错误特征（2026-09-26 terminated P0）：undici body 中断（terminated）/
 * 连接层闪断。命中即指数退避重发本轮请求——已完成工具轮次全在 transcript，
 * 仅当前生成步重来；供应商网关 60s 空闲掐流与网络抖动全覆盖。
 * ECONNREFUSED 不入列（服务不可达——建连层 fetchWithRetry 已有独立重试）。
 */
const STREAM_INTERRUPTED_RE =
  /terminated|ECONNRESET|EPIPE|socket hang up|other side closed/i;
/** 单一生成步的流中断重试上限（每步独立计数；回合内多步各自享有全额度） */
const STREAM_RETRY_MAX = 3;
/** 重试退避：2s → 8s → 30s（网关空闲掐流后立即重发通常已恢复）；测试可注入缩短 */
let streamRetryDelaysMs: readonly number[] = [2_000, 8_000, 30_000];

/** 测试钩子：缩短重试退避（生产禁用——经模块导出面约束） */
export function __setStreamRetryDelaysForTest(delays: readonly number[]): void {
  streamRetryDelaysMs = delays;
}

/** 可中断休眠（流中断重试退避用）：abort 即时返回，由下一轮循环的 abort 分支收口 */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** runCompaction 的结果：成功携带计数与双态判定（tool result 文案消费） */
type CompactionRunResult =
  | { ok: true; beforeCount: number; tailCount: number; mandateGated: boolean; pendingUser: boolean }
  | { ok: false; error: string };

function trace(event: string, fields?: Record<string, unknown>): void {
  if (!traceEnabled) return;
  const parts = fields
    ? ' ' + Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')
    : '';
  process.stdout.write(`${event}${parts}\n`);
}

// ─── 压缩 IPC 桥（spec §4.4） ────────────────────────────────────────────────
//
// 桥实现已迁出至 compaction-ipc.ts（压缩改造 Task 5：requestCompaction 是
// compact 工具/auto 阈值共用的 IPC 副作用边界，独立模块便于测试在边界 mock）。
// 此处 re-export 维持既有导入路径（tests/compaction/ipc-bridge.test.ts 经
// runtime-entry 导入三符号）——不改变任何行为。
export {
  requestCompaction,
  handleCompactionResultIpc,
  COMPACTION_REQUEST_TIMEOUT_MS,
} from './compaction-ipc';
import { requestCompaction, handleCompactionResultIpc } from './compaction-ipc';

/**
 * boot 期运行时上下文构建：**沙箱探测先于工具定义定型**。
 *
 * 顺序即契约（spec 2026-11-02 §5.5 + 终审必修 1）：`buildRuntimeContext` 内
 * `getAllToolDefs` → `ShellTools.getDefs()` 在**调用瞬间**读
 * `getSandboxState()?.windowsShell` 定稿 bash 描述。runtime 是独立子进程，
 * sandbox/probe 的 `cached` 初值 null——若探测晚于此处，pwsh.exe /
 * powershell.exe 两支永远进不去，模型恒拿到「未探测 → 回退 5.1」文案；而执行侧
 * （sandbox/index.ts 的 resolveShellSpawn）此时已有值且**优先 pwsh.exe**。
 * 结果就是「命令真跑 pwsh（支持 &&），描述却说 5.1 不支持」——spec §5.5 要消灭的
 * 错误事实。ensureSandboxProbed 是单飞幂等（sandboxProbePromise ??= …），
 * runTaskChatLoop 里那次调用因此退化为 no-op，保留无害。
 */
export async function bootRuntimeContext(config: RuntimeConfig): Promise<RuntimeContext> {
  await ensureSandboxProbed(config.sandboxProbe);
  return buildRuntimeContext(config);
}

/** spec §4.1 常驻 standby 自杀阈值：15min 无 IPC 消息（> 父进程 10min 常驻空闲回收） */
const STANDBY_SUICIDE_MS = 15 * 60_000;
/** standby 自杀兜底巡检粒度（unref 计时器——不持有事件循环） */
const STANDBY_WATCHDOG_INTERVAL_MS = 60_000;

/**
 * standby 自杀兜底控制器（spec §4.1；评审 Important 修正后按回合解/装）。
 * notifyActivity：刷新活动时间戳；arm：刷新 + 确保巡检计时器在位（unref）；
 * disarm：清计时器（活跃回合期间不巡检——「零入站 IPC」≠「空闲」）。
 */
export interface StandbyWatchdogController {
  notifyActivity(): void;
  arm(): void;
  disarm(): void;
}

/**
 * main() 装配的活跃控制器。宿主/测试进程（main 未运行）为 null——
 * runTaskChatLoop 直调的单测经可选链 no-op，不产生任何计时器。
 */
let activeStandbyWatchdog: StandbyWatchdogController | null = null;
/**
 * 活跃的 task-config 回合引用计数（spec §5.4 / G6）：
 * 常驻子进程允许经 WarmPool borrowCount 并发执行多回合，仅当全部活跃回合
 * 退出、计数归零时才重新武装 standby 看门狗，防止短回合收尾提前 arm() 在
 * 15min 处误杀仍在等待慢流的并发回合。
 */
let activeTaskTurnCount = 0;

/** 测试注入/复位活跃控制器（WarmPool setResidentIdleMs 先例；同步清零活跃回合计数防用例串态）。 */
export function __setActiveStandbyWatchdogForTest(
  ctl: StandbyWatchdogController | null,
): void {
  activeStandbyWatchdog = ctl;
  activeTaskTurnCount = 0;
}

/**
 * 构造 standby 自杀兜底：超过 suicideMs 无活动（入站消息 notifyActivity /
 * arm 重置）则 exit(0)。now / suicideMs / intervalMs / exit 可注入——测试以
 * 可控时钟快进 15min+（避免 60s 真实粒度的假时钟工程）。
 */
export function createStandbyWatchdog(
  opts: {
    now?: () => number;
    suicideMs?: number;
    intervalMs?: number;
    exit?: (code: number) => never;
  } = {},
): StandbyWatchdogController {
  const now = opts.now ?? Date.now;
  const suicideMs = opts.suicideMs ?? STANDBY_SUICIDE_MS;
  const intervalMs = opts.intervalMs ?? STANDBY_WATCHDOG_INTERVAL_MS;
  // 包装而非解构引用 process.exit——同 sendTaskEndAndExit 的 this 绑定纪律
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let lastActivityAt = now();
  let timer: NodeJS.Timeout | null = null;
  const check = (): void => {
    if (now() - lastActivityAt > suicideMs) {
      process.stdout.write('standby 无 IPC 消息超阈值，runtime 自杀退出\n');
      exit(0);
    }
  };
  return {
    notifyActivity() {
      lastActivityAt = now();
    },
    arm() {
      lastActivityAt = now();
      if (timer === null) {
        timer = setInterval(check, intervalMs);
        timer.unref();
      }
    },
    disarm() {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}

/**
 * 子进程下行 IPC 消息监听器工厂（main() 装配 + 进程内集成测试复用）。
 * 分发表：task-config 起回合 / task-reply 回执（通道仍注册、生产无发送方——
 * 直推已退役，消费函数 handleTaskReplyIpc 为保留实体）/ cycle-context 周期
 * 语境 / cycle-closed 周期闭合 / 各 op result / shutdown——其余消费函数均为
 * 生产实体。
 * 工厂形态使 main() 之外的宿主（测试进程 process.on('message', ...)）能注册
 * 与生产逐字节一致的分发面，IPC 消费链路不再依赖 main() 才可达。
 *
 * task-config 的 `model` 块（会话临时模型，spec 2026-12-15 §6.2）在 runTaskChatLoop 入口
 * 经 parseTurnModelOverride 整块采用——该守卫对任何输入不抛错，坏块不会走到下方
 * process.exit(1)（D20：一个坏载荷不得杀掉共用进程里其它会话的在跑回合）。
 */
export function createTaskMessageListener(
  config: RuntimeConfig,
  ctx: RuntimeContext,
): (msg: unknown) => Promise<void> {
  return async (msg: unknown): Promise<void> => {
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as { type?: string };

    if (m.type === 'task-config') {
      try {
        await runTaskChatLoop(msg as TaskConfig, config, ctx);
      } catch (err) {
        process.stderr.write(`task-config 处理失败: ${(err as Error).message}\n`);
        process.exit(1);
      }
    } else if (m.type === 'task-reply') {
      handleTaskReplyIpc(msg);
    } else if (m.type === 'cycle-context') {
      // C1 Task 2：主进程锚点通知（routeDispatch 落锚点后经
      // AgentRunner.notifyCycleContext 下发）——会话入周期语境表 + disarm
      // 该会话已注册 pending 的 stage 计时器
      handleCycleContextIpc(msg);
    } else if (m.type === 'cycle-closed') {
      // C1 Task 5：主进程周期闭合通知（endCycle 经 AgentRunner.notifyCycleClosed
      // 下发）——会话出周期语境表，后续 dispatch 恢复 stage 超时语义
      handleCycleClosedIpc(msg);
    } else if (m.type === 'browser-op:result') {
      handleBrowserOpResult(msg);
    } else if (m.type === 'net-trust-op:result') {
      handleNetTrustOpResult(msg);
    } else if (m.type === OPEN_EXTERNAL_RESULT_TYPE) {
      handleOpenExternalResult(msg);
    } else if (m.type === PERMISSION_RESULT_TYPE) {
      handlePermissionResult(msg);
    } else if (m.type === 'write-grant-denied') {
      notifyWriteGrantDenied(msg);
    } else if (m.type === 'process-op:result') {
      handleProcessOpResult(msg);
    } else if (m.type === 'file-io:resp') {
      handleFileIoResp(msg);
    } else if (m.type === 'task-op:result') {
      handleTaskOpResult(msg);
    } else if (m.type === 'compaction:result') {
      handleCompactionResultIpc(msg);
    } else if (m.type === 'shutdown') {
      process.stdout.write('收到 shutdown 信号，退出 runtime\n');
      process.exit(0);
    }
  };
}

async function main(): Promise<void> {
  const config = parseConfig(JSON.parse(process.env.AGENT_CONFIG ?? '{}'));
  traceEnabled = config.devMode;
  setDispatchTraceEnabled(config.devMode);

  // 生命周期推送 sink 转发（P1 修复 2026-11-14）：先于一切可能触发工具执行的
  // 路径（task-config 监听器在后）。哨兵门同 internal-event——宿主/测试进程
  // （如 vitest forks worker 的 tinypool IPC）禁发，只有真实 runtime 子进程接线。
  if (hasChildIpcChannel()) {
    // IPC 断开收尾退出（设计 D11）：主进程被强杀或崩溃时自己收尾，
    // 同步收掉本子进程登记的全部后台命令（保留的服务也收），预算内完成后退出。
    // 放在 bootRuntimeContext 之前，确保启动期主进程被强杀时子进程同样能自清退出。
    process.once(
      'disconnect',
      createDisconnectHandler({
        listAll: () => filterLiveBgForDisconnect(listAllBgCommands()),
        killByPid: (pid, remainingMs) =>
          killProcessGroupSync(pid, remainingMs ?? DISCONNECT_CLEANUP_BUDGET_MS),
        exit: (code) => process.exit(code),
      }),
    );
    forwardLifecycleEvents((channel, payload) => {
      process.send?.({ type: 'lifecycle-event', channel, payload });
    });
  }

  // 子进程内容通道装配（spec 2026-11-11 §5.4）：proxy 模式经 file-io 桥走主进程
  // FileIoService（E-SafeNet 密文代理读取），direct 模式本地 fs + 密文硬失败
  // （strict）。先于 bootRuntimeContext——WorkspaceFS 首次内容读写前必须就位。
  setDefaultContentIo(
    config.fileIoMode === 'proxy' ? new BridgeContentIo() : new DirectContentIo(true),
  );

  // v2.5 变更账本：子进程内直接开 SQLite WAL 连接记账（MemoryTools getDb()
  // 同款生产形态——audit 桥注释的「无法访问主进程连接」指内存单例不可跨进程，
  // 文件级 WAL 多进程访问是 memory 工具既有先例）。注入失败仅降级跳过记账
  // （change-journal 的 warn-once 路径），不阻塞 agent 启动——安全网自身
  // 不能变成故障点。
  try {
    setJournalStore(createJournalStore(getDb()));
  } catch (err) {
    process.stderr.write(`变更账本 store 初始化失败（记账降级）: ${(err as Error).message}\n`);
  }

  const ctx = await bootRuntimeContext(config);
  process.stdout.write('Agent runtime 已启动（task-driven 模式）\n');

  // task-config IPC handler：主进程 AgentRunner.executeTask 通过 child.send({type:'task-config',...})
  // 注入 task 配置，runtime 收到后调 runTaskChatLoop 跑一回合 chat loop；回合结束后
  // standby 等待下一个 task-config / shutdown（spec §4.1 任务期常驻——监听器常驻
  // 注册，天然支持多回合）。
  // task-reply IPC handler：经 handleTaskReplyIpc 消费（resolve 本进程
  // pendingReplies 里的 dispatch promise）。通道保留但**生产无发送方**——旧
  // 发送方 AgentRunner.notifyTaskReply 直推已退役（生产零调用点），生产回执由
  // 主进程投递队列统一送达（忙注入 / 闲叫起 + 回合启动重放），本通道现仅测试
  // 触达。
  // shutdown handler：runtime-spawner.stopRuntime 发此消息优雅退出。
  //
  // C1 Task 6：本体抽出为 createTaskMessageListener 工厂（main() 装配不变）——
  // 进程内集成测试注册同款生产监听器，cycle-context / cycle-closed 的 IPC 消费
  // 面得以在真实监听器上锁定（T5 评审 2b）。
  process.on('message', createTaskMessageListener(config, ctx));

  // spec §4.1 常驻 standby 自杀兜底（评审 Important 修正：按回合解/装）。
  // 「零入站 IPC」≠「空闲」——活跃回合（长 bash / 长 LLM，无 steer/回执/op
  // 入站）自 task-config 起入站为零，恒定 wall-clock 阈值会误杀健康回合。
  // 故 task-config 回合入口（runTaskChatLoop 首句）递增计数并 disarm，所有并发
  // 活跃回合退出（runTaskChatLoop finally 计数归零边沿）才重新 arm；standby 段（等下一回合 / 等人工答复）
  // 维持 15min 自杀兜底。任何入站 IPC 消息同样刷新活动时间戳。15min >
  // 父进程 WarmPool 10min 常驻空闲回收：父进程存活时父侧先收；父进程崩溃
  // 成孤儿时父侧计时不可达，本兜底保证孤儿最终退出（回合中孤儿由回合收尾
  // 后的 standby 巡检收口）。60s 巡检；计时器 unref（不持有事件循环）。
  const watchdog = createStandbyWatchdog();
  process.on('message', () => {
    watchdog.notifyActivity();
  });
  watchdog.arm();
  activeStandbyWatchdog = watchdog;

  // P0 修复（boot 完成握手）：监听器注册完毕后向主进程发一次性 runtime-ready 信号。
  // 主进程 spawnForAgent 在收到本信号前不 resolve——否则 WarmPool.acquire会把
  // 「已 fork 但 boot 未完成」的子进程交给 AgentRunner 立即 send(task-config)，
  // 消息在上方监听器注册前的事件循环窗口（MCP 发现 await 等）内被 channel
  // parser emit 而永久丢弃，回合静默死亡（零 chunk / 零消息行 / 零错误）。
  // 必须置于 process.on('message', createTaskMessageListener(...)) 之后：ready 即承诺
  // 「task-config 监听器已就位」。
  // 哨兵门（internal-event.ts hasChildIpcChannel）：宿主/测试进程不发 ready
  if (process.env.MOMO_RUNTIME_CHILD === '1') {
    process.send?.({ type: 'runtime-ready' });
  }
}


/**
 * v2.x 白名单修复（spec §4.1）：把动态工具（非 ToolModule 注册的虚拟 / MCP /
 * dispatch / builtin loop 工具，即 Tier 0 平台机制）并入 allowedTools 白名单。
 *
 * v1.7.1 的实现把 getAllToolDefs 的全部内置工具也并了进来，导致白名单被扩成
 * 全集、per-agent 工具配置完全失效（任何 agent 实际都能调全部工具，P0）。
 * 本函数只放行 Tier 0；内置工具是否可用完全由 def/workspace/delta 三层配置决定。
 *
 * 注意：MCP 工具名与内置工具同名时，会被保守排除出动态并集（deny 方向，
 * 安全语义）——同名 MCP 工具不会借 Tier 0 放行规则绕过白名单。此处是有意
 * 的保守取舍，勿「修」。
 */
export function unionDynamicToolNames(
  allowedTools: string[],
  allTools: LLMToolDef[],
  builtinNames: ReadonlySet<string>,
): string[] {
  if (allowedTools.length === 0) return allowedTools;
  const dynamic = allTools
    .filter((t) => !builtinNames.has(t.name))
    .map((t) => t.name);
  return [...new Set([...allowedTools, ...dynamic])];
}

/** 在途的回合起点补发现（设计 R17 单飞：并发的回合起点共用一次重试与一次合并）。
 * 单飞是进程级的，等待方不合并、只等结果——前提是一个 runtime 进程只服务一份 config / ctx。 */
let mcpRefreshInFlight: Promise<void> | null = null;

/**
 * 把一次等待包成可被 signal 中止的 Promise（设计 R16 / R17）：中止只结束本回合
 * 的等待，被等的刷新本身照常进行——并发的其它回合还要用它的结果。signal 缺省时
 * 原样返回 work（无闩路径）；刷新内部整体 try/catch，实际不会 reject，这里也不把
 * 它的结果抛给等待方（中止先到时它的后续结果无人消费）。
 */
function abortableWait(work: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void work.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

/**
 * 回合起点补发现（2026-12-09 mcp-session-recovery ·乙，设计 R9 / R10 / R12 / R16 / R17）：
 * 启动时发现失败的 MCP server 由 mcp-bridge 按退避登记；本函数在每个回合起点
 * 对到期的服务器重试一次，恢复出来的工具并入**启动时的** config 与 ctx
 * （后续回合浅拷贝时自然继承）。任何情况下不抛错——补发现失败不阻塞回合。
 *
 * 单飞放在这里而非重试函数上（R17）：并发的回合起点若各自合并，会把同一批
 * 工具往 ctx.tools 里追加两次；在途时后到者只等结果，不再发请求也不再合并。
 * 没有到期的重试且没有在途刷新时同步返回（R10：零 IPC、零等待）。
 *
 * `signal` 是回合起点的停止闩（R16）：本回合已中止时不再等待；等待期间收到
 * 中止只结束等待，刷新本身不被取消（R17）。
 */
export async function refreshFailedMcpDiscovery(
  config: RuntimeConfig,
  ctx: RuntimeContext,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted === true) return;
  if (mcpRefreshInFlight !== null) {
    await abortableWait(mcpRefreshInFlight, signal);
    return;
  }
  if (!hasDueMcpDiscoveryRetry(config)) return;

  const refresh = (async (): Promise<void> => {
    try {
      const recovered = await retryFailedMcpDiscovery(config);
      if (recovered.length === 0) return;
      // R12：合并规则与启动发现同源——白名单经 unionDynamicToolNames（规则
      // 单一来源在本文件），可见面经 filterVisibleToolDefs。两者都换新数组、
      // 不就地改：并发回合里已经在跑的回合手里的旧数组不受影响。
      config.allowedTools = unionDynamicToolNames(
        config.allowedTools,
        recovered,
        new Set(getAllToolDefs(ctx.toolModules).map((t) => t.name)),
      );
      const alreadyVisible = new Set(ctx.tools.map((t) => t.name));
      const additions = filterVisibleToolDefs(
        recovered,
        config.allowedTools,
        config.deniedTools,
      ).filter((t) => !alreadyVisible.has(t.name));
      if (additions.length > 0) ctx.tools = [...ctx.tools, ...additions];
    } catch (err) {
      // R9：重试通道异常只留一行 stderr——登记与退避由 mcp-bridge 维护，
      // 下一回合照常再试
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`MCP 工具发现回合起点重试失败（已跳过）: ${msg}\n`);
    }
  })().finally(() => {
    // 单飞标记跟着刷新本身走：某个回合被停止只是不再等，刷新要继续跑完——
    // 在这里清，后到的回合才不会重发一次重试、把同一批工具追加两次（R17）
    mcpRefreshInFlight = null;
  });
  mcpRefreshInFlight = refresh;
  await abortableWait(refresh, signal);
}

/** 测试钩子：清空在途刷新（与 __resetMcpDiscoveryStateForTest 配套使用） */
export function __resetMcpRefreshForTest(): void {
  mcpRefreshInFlight = null;
}

/**
 * 构建运行时上下文：初始化 SkillRegistry、发现 MCP 工具定义、合并全部工具列表、
 * 把 skill 索引注入 system prompt、构建工具模块注册表（v1.5）。单个 skill 注册失败或
 * MCP 发现失败均不致命——记录日志后跳过，保证 agent 仍能以剩余能力上线。
 *
 * v25 Task 10 导出：dispatch 快照契约测试以本函数为真实消费者
 * （生产者 buildSpawnOpts 产出 → AGENT_CONFIG 线协议 → 此处注册 dispatch 工具）。
 */
export async function buildRuntimeContext(config: RuntimeConfig): Promise<RuntimeContext> {
  const wsFs = new WorkspaceFS(config.workspaceDir);

  const skillRegistry = new SkillRegistry();
  for (const skill of config.skills) {
    try {
      skillRegistry.register(skill.cachePath);
    } catch (err) {
      process.stderr.write(
        `Skill ${skill.slug} 注册失败（已跳过）: ${(err as Error).message}\n`,
      );
    }
  }

  const basePrompt = config.systemPrompt;

  // Layer 1 渐进式披露：把 skill 索引注入 system prompt
  const skillIndex = skillRegistry.getIndex();
  const systemPrompt = skillIndex
    ? `${basePrompt}

## 已安装技能索引
以下是你可用的技能。当任务匹配某技能描述时，应主动调用 loadSkill('<slug>') 加载完整指令（slug 见各条目末尾方括号）。

${skillIndex}`
    : basePrompt;

  // v1.5：在 buildRuntimeContext 内一次性构建工具注册中心；permissionConfig 在
  //   doExecuteTool 前置 assertToolAllowed 时校验（注册中心仅持有模块列表，不重复）。
  //   wire format 必须保持 { type, ... }——主进程 handleChildMessage 据 m.type
  //   分发，包成 { type: 'stream:chunk', chunk } 会丢 type 导致不转发。
  const toolModules = assembleToolModules(
    buildToolRegistry({
      wsFs,
      workspaceId: config.workspaceId,
      workspaceDir: config.workspaceDir,
      skillRegistry,
      streamSessionId: config.streamSessionId ?? '',
      parentStreamSessionId: config.parentStreamSessionId,
      roomId: config.roomId ?? '',
      sendStreamChunk,
      permissionConfig: { allowedTools: config.allowedTools, deniedTools: config.deniedTools },
      // v2.3 任务工具注入：creatorUserId 从 workspaces.owner_id 派生，LLM 不可覆盖
      creatorUserId: getWorkspace(config.workspaceId)?.ownerId ?? 'unknown',
      // v2.3 Read-before-Edit：进程级单例注入（终审 C1——缺此字段守门静默失效）
      readTracker,
    }),
    config.pluginTools ?? [],
    (msg, meta) => process.stderr.write(`${msg} ${JSON.stringify(meta ?? {})}\n`),
    // 2026-11-19 粒度收口：授权集随装配下发——单文件多工具模块逐工具过滤 defs/handles
    { grantedPluginTools: config.grantedPluginTools },
  ).modules;

  const tools: LLMToolDef[] = [
    ...getAllToolDefs(toolModules),
    ...getVirtualToolDefs(skillRegistry),
    ...(await discoverMcpTools(config, BOOT_MCP_DISCOVERY_BUDGET)),
    // v25 Task 10（spec §4.7）：dispatch 注入条件 = 会话快照判定
    // （isLeader && subAgents 非空，取代 v1 role==='main'）
    ...(config.isLeader && config.subAgents.length > 0
      ? getDispatchToolDefs(config.subAgents)
      : []),
    ...getBuiltinLoopToolDefs(),
  ];

  // v2.x 白名单修复（spec §4.1）：把动态工具（非 ToolModule 注册的虚拟 / MCP /
  // dispatch / builtin loop 工具，即 Tier 0 平台机制）并入 allowedTools 白名单。
  // 这些工具的暴露本身已受控（有 skill 才暴露 loadSkill；leader 才有 dispatch:*；
  // 配置 MCP 才有 mcp:*），并入不削弱安全模型；内置工具一律按三层配置白名单执行。
  //
  // 历史背景：v1.7.1 把 `tools.map(t => t.name)` 整体并入（`tools` 首项是全部
  // 内置工具），结果白名单永远被扩成全集，per-agent 工具配置完全失效——任何 agent
  // 实际都能调全部工具（P0）。本函数只放行 Tier 0；内置工具是否可用完全由
  // def/workspace/delta 三层配置决定。
  config.allowedTools = unionDynamicToolNames(
    config.allowedTools,
    tools,
    new Set(getAllToolDefs(toolModules).map((t) => t.name)),
  );

  // v2.x 展示层过滤（GUI 终验缺陷修复）：LLM 请求里的工具 schema（ctx.tools，
  // 唯一消费点是 chatStream）按白名单收敛——「所配即所得」必须在模型可见面成立。
  // 修复前：31 工具配置的 agent 自报 65 全集（模型看到什么报什么），且每个
  // agent 白白背负全量工具 schema 的 token。
  // 顺序契约：必须先并入 Tier 0 动态名（上文 unionDynamicToolNames）再过滤——
  // 否则 loadSkill / mcp:* / dispatch:* / task_complete 会被先滤掉而进不了白名单。
  // 执行期 assertToolAllowed（doExecuteTool 每次现读 config.allowedTools）仍是
  // 独立兜底——两道闸互不依赖。
  // 协作机制按角色注入（设计 2026-11-29-dispatch-chain-off-task-board §5.3 / D2）：
  // 启动可见面整体剔除五个机制工具（含 complete_task 废弃别名）——白名单恒含
  //（spawn-helpers 恒注入，执行期授权放行），但模型看到的机制工具由 runChatLoop
  // 每回合按当时角色追加（chatTools 组装层）。权限面与可见面分离：启动时点
  // 无从判定「这一轮」的角色（执行者探针依赖回合时的 roomId 与任务状态）。
  const visibleTools: LLMToolDef[] = filterVisibleToolDefs(
    tools,
    config.allowedTools,
    config.deniedTools,
  ).filter((t) => !MECHANISM_TOOL_NAMES.has(t.name));

  return {
    wsFs,
    skillRegistry,
    tools: visibleTools,
    systemPrompt,
    workspaceId: config.workspaceId,
    workspaceDir: config.workspaceDir,
    roomId: config.roomId ?? '',
    streamSessionId: config.streamSessionId ?? '',
    parentStreamSessionId: config.parentStreamSessionId,
    sendStreamChunk,
    toolModules,
    creatorUserId: getWorkspace(config.workspaceId)?.ownerId ?? 'unknown',
  };
}

/**
 * runChatLoop 的统计输出（handleDispatch 据此上报 task_reply.tool_calls_used）。
 * endChunkSent / aborted 是 runChatLoop → runTaskChatLoop 的单向出参：
 *   - endChunkSent：本轮是否已发过 end chunk（runTaskChatLoop 错误兜底
 *     据此防重——旧实现 LLM 错误路径连发两个 end chunk，renderer 聚合混乱）
 *   - aborted：是否因 abort（AbortError / 外部 signal）提前返回
 *     （runTaskChatLoop 据此把 dispatch 回执 status 从 completed 改为 failed）
 */
export interface RunChatLoopStats {
  toolCallsUsed: number;
  endChunkSent?: boolean;
  aborted?: boolean;
  /**
   * 回合被循环检测强制终止（同名 + 同参数连续重复 MAX_DUPLICATE_TOOLS 次）——
   * 收尾据此把派发回执判为 failed（设计 2026-12-09 §3.2）。
   */
  loopTerminated?: boolean;
  /**
   * R3（2026-11-05）真实 token 遥测：本轮运行累计的 provider 上报 usage
   * （跨全部 LLM 轮次整数直加）。provider 未报 usage 时保持 undefined——
   * 下游（task-end / task_reply）不携带该字段，tasks.actual_tokens 保持 NULL。
   */
  usageTotal?: { promptTokens: number; completionTokens: number };
}

/**
 * 图片输入回合载荷（多模态 Task 8，spec 2026-09-26-image-input-multimodal §7/§8）。
 * runTaskChatLoop 从 TaskConfig.context（宽进归一，旧线载荷缺字段按空数组）与
 * TaskConfig.visionHint 组装，透传给 runChatLoop 做当前轮一次性注入。
 */
export interface ImageTurnPayload {
  /** 展开成功的图片（base64 内联；vision=true 时附到当前轮 user LLMMessage） */
  images: ExpandedImageItem[];
  /** 读取失败/超限被剔除的 path 清单（正文注入占位行） */
  droppedImages: string[];
  /** 团队路由提示（leader 非 vision 且存在 vision 成员时 routeUserChat 附带） */
  visionHint?: TaskConfig['visionHint'];
}

/**
 * 图片降级/路由提示文本组装（纯函数，spec §7 非 vision 降级 + §8 场景 2）：
 *   - 非 vision 且带图：N 张 N 条 `[图片已省略：当前模型不支持视觉]` 行
 *   - droppedImages：每条一行 `[图片加载失败: path]` 占位（vision 两分支都注入）
 *   - visionHint 在场且非 vision 且带图：leader 系统提示行（成员「名」（模型）拼接）
 * 返回空串 = 无任何注入（无图消息字节零变化）。
 * 产物只作当前轮 user 消息尾注（LLM 请求组装 seam，一次性注入不落库）。
 */
export function buildImageTurnNotice(
  imageTurn: ImageTurnPayload | undefined,
  vision: boolean,
): string {
  if (!imageTurn) return '';
  const lines: string[] = [];
  if (!vision && imageTurn.images.length > 0) {
    for (let i = 0; i < imageTurn.images.length; i++) {
      lines.push('[图片已省略：当前模型不支持视觉]');
    }
  }
  for (const p of imageTurn.droppedImages) {
    lines.push(`[图片加载失败: ${p}]`);
  }
  if (
    !vision &&
    imageTurn.images.length > 0 &&
    imageTurn.visionHint &&
    imageTurn.visionHint.members.length > 0
  ) {
    const paths = imageTurn.images.map((im) => im.path).join('、');
    const members = imageTurn.visionHint.members
      .map((m) => `「${m.name}」（${m.model}）`)
      .join('、');
    lines.push(
      `[系统提示：用户消息附带 ${imageTurn.images.length} 张图片（${paths}）。` +
        `你当前模型不支持视觉。团队成员${members}可识别图片——` +
        `直接 dispatch 任务给它，子任务会自动附上会话近期图片。]`,
    );
  }
  return lines.join('\n');
}

/**
 * 回执注入标记（设计 2026-11-26-autonomous-leader-continuous-reply §6.8）：
 * steer 载荷里 receipt 字段的形状；status 枚举沿用 receipt-meta 的
 * ReceiptStatus（单源，裁量③）。toolCallsUsed 只在 abortListener 入口校验
 * 消费（回合内预算追扣账），不随 steer 事件落库。
 */
interface ReceiptSteerMeta {
  taskId: string;
  round: number;
  status: ReceiptStatus;
  toolCallsUsed: number;
}

/**
 * steer 载荷 receipt 字段形状校验（§6.8）：合法返回规范化载荷，非法返回 null。
 * status 判定走 receipt-meta.isReceiptStatus 单点守卫（裁量③——不在本文件
 * 复刻四枚举）。校验纪律（D19 不丢不误读）：不合法不入队、不发已读确认——
 * 主进程按未读补投兜底，宁重投不误读。
 */
function parseSteerReceiptPayload(value: unknown): ReceiptSteerMeta | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as { taskId?: unknown; round?: unknown; status?: unknown; toolCallsUsed?: unknown };
  if (typeof v.taskId !== 'string' || v.taskId.length === 0) return null;
  if (typeof v.round !== 'number' || !Number.isInteger(v.round) || v.round < 1) return null;
  if (!isReceiptStatus(v.status)) return null;
  if (typeof v.toolCallsUsed !== 'number' || !Number.isFinite(v.toolCallsUsed) || v.toolCallsUsed < 0) {
    return null;
  }
  return { taskId: v.taskId, round: v.round, status: v.status, toolCallsUsed: v.toolCallsUsed };
}

/**
 * resume 重建段的图片门控（Task 9 D2，spec §9「断点续跑」）。
 *
 * 断点消息是 resume 语义的「当前轮」：rebuildTurn 侧无条件保留 base64 载荷
 * （主进程不判能力），此处按 AGENT_CONFIG.vision 定型——
 *   vision=true  → 保留 images，全局钳制 ≤ MAX_IMAGES_PER_REQUEST（防御
 *                  rebuildTurn 侧未来引入多消息附图时的预算漂移）
 *   vision=false → 剥除 images + 首个带图 user 消息尾注降级行（文案与 T8
 *                  buildImageTurnNotice 同源，模型可知图被省略）
 * 无图载荷原引用返回（逐字节不变，不触发浅拷贝）。
 */
function gateResumeTurnImages(messages: LLMMessage[], vision: boolean): LLMMessage[] {
  if (!messages.some((m) => m.images && m.images.length > 0)) return messages;
  if (vision) {
    let budget = MAX_IMAGES_PER_REQUEST;
    return messages.map((m) => {
      if (!m.images || m.images.length === 0) return m;
      const take = m.images.slice(0, Math.max(0, budget));
      budget -= take.length;
      return take.length === m.images.length ? m : { ...m, images: take };
    });
  }
  let noticed = false;
  return messages.map((m) => {
    if (!m.images || m.images.length === 0) return m;
    const rest: LLMMessage = { role: m.role, content: m.content };
    if (m.toolCallId !== undefined) rest.toolCallId = m.toolCallId;
    if (m.toolCalls !== undefined) rest.toolCalls = m.toolCalls;
    if (!noticed && m.role === 'user') {
      noticed = true;
      const lines = Array.from(
        { length: m.images.length },
        () => '[图片已省略：当前模型不支持视觉]',
      ).join('\n');
      rest.content = m.content === '' ? lines : `${m.content}\n${lines}`;
    }
    return rest;
  });
}

/**
 * 完整 chat loop（流式）：组装上下文 → 循环调用 chatStream → 逐 chunk 通过
 * process.send 推送（renderer 中继 + SQLite 落盘由主进程 chunk 路径承载）。
 *
 * 返回值：最终文本（runTaskChatLoop 据此构建 task_reply body）。
 * 副作用：发送流式 chunk（start/thinking/text/tool_call/tool_result/end）。
 *
 * 预算管理：maxToolCalls=-1 映射 Infinity（无限），0 禁用工具（传 undefined 给 LLM），
 * N>0 递减，耗尽时发 end(budget_exhausted)。
 * 中断支持：监听 process('message') 的 abort 指令，触发 AbortController.abort()。
 */
export async function runChatLoop(
  roomId: string,
  currentBody: string,
  config: RuntimeConfig,
  ctx: RuntimeContext,
  stats?: RunChatLoopStats,
  /** 嵌套：子 agent 收到 dispatch 时传入 PM 的 streamSessionId，start chunk 据此关联 */
  parentStreamSessionId?: string,
  /**
   * v1.5.3：外部 abort signal。被触发时转发到本地 abortController，
   * 统一走原有的 abort 路径（chatStream reject / 工具 catch 跳出）。
   */
  externalAbortSignal?: AbortSignal,
  /**
   * v2（task-driven 切换 T3）：由 AgentRunner 分配的 streamSessionId。
   * 优先级：streamSessionIdOverride > parentStreamSessionId > randomUUID()。
   */
  streamSessionIdOverride?: string,
  /**
   * v2.6.0 断点续跑（plan Task 4）：断点回合重建段（T1 rebuildTurn 产物，由
   * T5 resumeTask 经 TaskConfig.resume 载荷透传到这里）。存在且重建段非空时：
   * messages 直接拼重建段（不追加 currentBody）、预算续扣 toolCallsUsed、
   * 未消费 steer 重放；缺省或重建段为空时行为与历史版本一致。
   */
  resumeTurn?: RebuiltTurn,
  /**
   * v2.8.0 Orchestration 元语（Task 2）：followup 续聊前缀——上游把先前回合
   * 上下文（LLMMessage[]）拼进本轮请求。无 resumeTurn 时拼接在 system 之后、
   * convMessages 之前（fresh session 下 convMessages 恒空，实际形态
   * [system, ...前缀, user(currentBody)]）；与 resumeTurn 互斥（派发侧保证），
   * 同现时 resumeTurn 优先、前缀忽略 + warn。缺省时行为与历史版本逐字节一致。
   */
  historyPrefix?: LLMMessage[],
  /**
   * 图片输入回合载荷（多模态 Task 8，spec 2026-09-26-image-input-multimodal
   * §7/§8）：vision=true 时 images 附到当前轮 user LLMMessage（path 剥除）；
   * vision=false 时正文尾注降级提示 + visionHint 的 leader 系统提示（一次性
   * 注入，不落库）。缺省时行为与历史版本逐字节一致（无图消息零变化）。
   */
  imageTurn?: ImageTurnPayload,
  /**
   * 叫起回合标记（设计 2026-11-26-autonomous-leader-continuous-reply §6.7）：
   * 'wake' = 回执投递叫起的回合——① 历史重建不带 excludeTrailingOwnerRow
   * （该选项剔掉时序最后的用户轮；对叫起回合来说那正是最新一条回执行，
   * 剔掉它回执就不进上下文）；② 终文兜底空串（安静收工 D9——无文本无工具
   * 时不产「(空回复)」）。缺省 undefined = 普通回合，既有行为零变化。
   */
  turnKind?: 'wake',
): Promise<string> {
  // 供应商预设：思维配置随 AGENT_CONFIG 定型（缺省 = 不发参数）；
  // P0-3：outputTokens 透传为 LLM max_tokens（model-catalog 单点配置，
  // 0=未知不透传——OpenAI 沿用模型默认，Anthropic 回退内置缺省）；
  // B1：官方 reasoning 模型参数名分流（max_completion_tokens）；
  // 2026-12-14：供应商流空闲超时覆盖（含 0=不限制，缺省不附键）。
  // 全部缺省时保持 undefined 第三参（P3 接线锁锁定的旧 wire 形态）
  const llmOpts: {
    thinking?: ThinkingRequest;
    maxTokens?: number;
    maxTokensParam?: 'max_completion_tokens';
    streamIdleTimeoutMs?: number;
  } = {
    ...(config.thinking ? { thinking: config.thinking } : {}),
    ...(config.outputTokens > 0 ? { maxTokens: config.outputTokens } : {}),
    ...(config.modelMaxTokensParam === 'max_completion_tokens'
      ? { maxTokensParam: 'max_completion_tokens' as const }
      : {}),
    ...(config.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: config.streamIdleTimeoutMs }
      : {}),
  };
  const llm = createLLMProvider(
    // P3 Task 1：modelPlatform 显式透传（来自 buildSpawnOpts provider.platform）。
    // undefined 时 createLLMProvider 退回到 baseUrl 启发式（v1.3 兼容路径）。
    { model: config.modelName, baseUrl: config.modelBaseUrl, ...(config.modelPlatform ? { provider: config.modelPlatform } : {}) },
    config.llmApiKey,
    Object.keys(llmOpts).length > 0 ? llmOpts : undefined,
  );

  const budgetHint = formatBudgetHint(config.maxToolCalls);
  // 会话边界二段修复（2026-09-07）：dispatch 工具集与教学 prompt 按「当前会话」
  // （roomId）动态过滤——spawn 快照是实例级（跨会话并集），单成员快速会话若只靠
  // 执行时拒绝，agent 仍会以为自己能委派（先 brag 再被拒，浪费一轮 + 误导用户）。
  // 不满足会话边界时工具与指南根本不注入，LLM 不知道自己有这能力。
  const sessionSubs = getSessionDispatchScope(roomId, config);
  // 注入门统一 length 判定（T7 Minor 修正）：getSessionDispatchScope 的 filter
  // 可返回空数组（多成员会话 + 自己是 leader + subAgents 快照与会话成员交集为空），
  // 而 [] 在 JS 为 truthy——若 hint 门判 length、工具门判 truthy，即出现
  // 「无教学 hint 却注入 4 个静态编排工具」的门不一致。全部注入门收敛到同一布尔。
  const hasSessionSubs = sessionSubs !== null && sessionSubs.length > 0;
  const dispatchHint = formatDispatchHint({
    ...config,
    isLeader: hasSessionSubs,
    subAgents: sessionSubs ?? [],
  });
  // 编排工具 defs（dispatch_followup / wait_chains 两个静态工具）——与
  // dispatch:<slug> 同门（sessionSubs 非空才注入，非 leader 会话工具与教学
  // prompt 均不出现，LLM 不知道自己有这能力）。
  const orchestrationDefs = hasSessionSubs ? getOrchestrationToolDefs(sessionSubs) : [];
  // 协作机制按角色注入（设计 2026-11-29-dispatch-chain-off-task-board §5.3 / D2）：
  // 本回合角色每回合算一次（进循环前），写在本 ctx 上——runChatLoop 对 ctx 的
  // 赋值落在 runTaskChatLoop 传入的 per-run 变体上（与 ctx.abortSignal 同一做法），
  // doExecuteTool 组装 toolCtx 时随 ctx 透传（Task 3 服务端闸消费）。
  //   - dispatchContext：本轮带派发上下文（chainTaskId 由 runTaskChatLoop 织入）
  //   - hasSessionSubs：会话成员 >1 且本 agent 是 leader（上方 getSessionDispatchScope）
  //   - executorTaskActive：本 agent 是在跑看板任务的执行者（读库探针，P2-R6 执行者级
  //     判据——指派给本实例，或未指派时本实例是会话队长）。身份读 config.agentAssignmentId
  //     （与 doExecuteTool 的 agentInstanceId 同源；runChatLoop 的入参 config 是
  //     runTaskChatLoop 以启动配置展开的 per-turn RuntimeConfig，身份字段原样保留）。
  //     看板任务只有开场回合带 hostTaskId，人工答复 / 追问 / 叫起回合都不带——执行者
  //     角色只能靠探针判定，而执行会话常是多成员的（团队快照 / assignee 入会），按
  //     会话判会把被派出的子 agent、非指派成员也误判成执行者
  const mechanismRoles = resolveRuntimeRoles({
    dispatchContext: config.chainTaskId !== undefined,
    hasSessionSubs,
    //   - executorTaskActive：执行者探针（任务指派给本实例 / 未指派且本实例是会话队长）；
    //     看板任务的开场回合带可信的 hostTaskId（路由层由 sourceTaskId 织入）——它是正信号，
    //     探针读库降级时开场回合也必须是执行者（否则提交不了任务、行一直 in_progress，评审 Minor M-4）
    executorTaskActive:
      config.hostTaskId !== undefined ||
      hasActiveBoardTask({ sessionId: roomId, agentInstanceId: config.agentAssignmentId }),
  });
  ctx.mechanismRoles = mechanismRoles;
  // 本角色可见的机制工具定义：从注册中心各模块 getDefs() 按名字过滤（启动面
  // 已整体剔除，这里按角色补回）——def 取自真实模块，不手抄 schema。
  // deniedTools 照旧生效（评审 Minor 2 / P2-R10）：mechanismDefs 不走启动面的
  // filterVisibleToolDefs，进了 deniedTools 的机制工具会变成「可见但调用即拒」
  // （执行期 assertToolAllowed 仍认 deniedTools）——改动之前它们是被隐藏的。
  // 这里补一道可见面过滤：allowedTools 传本角色的机制工具名单——白名单不再
  // 适用（注入即授权，凡角色表内的名字都视同授权），禁用面照旧。
  // 可见面与角色闸同源（runtime-roles visibleMechanismTools / isMechanismToolCallable）：
  // 角色表并集里「可调」的，减去子 agent 不直连用户的 request_human（评审 Minor M-3）、
  // 减去已关闭的裁决通道（配额续跑轮）——可见即可能用，不可见的闸一律拒
  const mechanismNames = visibleMechanismTools(mechanismRoles, {
    adjudicationClosed: config.adjudicationClosed === true,
  });
  const mechanismNameSet = new Set(mechanismNames);
  const mechanismDefs: LLMToolDef[] = filterVisibleToolDefs(
    ctx.toolModules.flatMap((m) => m.getDefs()).filter((d) => mechanismNameSet.has(d.name)),
    mechanismNames,
    config.deniedTools,
  );
  // 白名单同步：编排工具仅在下方 chatTools 组装层注入（逐轮），不经
  // buildRuntimeContext 的动态工具名扩充（那里只覆盖启动时静态快照）——带
  // allowedTools 白名单的 leader 若不同步，调用编排工具会被 assertToolAllowed
  // 拒绝。注入即授权，同 dispatch:* 白名单先例（v1.7.1）。
  if (hasSessionSubs && config.allowedTools.length > 0) {
    config.allowedTools = [
      ...new Set([...config.allowedTools, ...orchestrationDefs.map((t) => t.name)]),
    ];
  }

  // v2（B 子系统 Task B11）：MemoryProvider 取代 loadRecentHistory。
  // 会话连续性 B 段（spec 2026-09-14 §4）：顶层/resume 的 convCtx 从 provider
  // body 拼接切换为 events 级重建（工具对跨轮可见 / 中断轮合成结果 / 最近窗口 /
  // 剔除当前指令行防双拼）。子 agent（parentStreamSessionId 非空）走 fresh
  // session 不拉房间历史——fresh 行为由空上下文自然实现。
  // C1：resume 断点续跑时排除当前流族——被中断族已由 resumeTurn（rebuildTurn
  // 产物）verbatim 携带，convCtx 再展开 = 整族双拼 + user 指令夹在两份族内容
  // 之间。此处 streamSessionId 变量尚未计算（其后才 ?? randomUUID()），直接用
  // 第 8 参 streamSessionIdOverride（resume 派发侧 = 断点 base id，与族 baseSsi 同源）。
  const memory = getMemoryProvider();
  const [taskCtx, sessionCtx]: [TaskContext | null, RebuiltSessionContext | null] =
    await Promise.all([
      config.currentTaskId ? memory.getTaskContext(config.currentTaskId) : Promise.resolve(null),
      parentStreamSessionId
        ? Promise.resolve(null)
        : Promise.resolve(rebuildSessionContext(roomId, {
            limitTurns: 20,
            // 叫起回合（设计 §6.7）不带 excludeTrailingOwnerRow：时序最后的
            // 用户轮正是最新一条回执行，剔除它回执就不进本回合上下文；
            // 普通回合保持既有剔除（当前轮输入由 turnMessages 携带，防双拼）
            ...(turnKind === 'wake' ? {} : { excludeTrailingOwnerRow: true }),
            ...(resumeTurn && resumeTurn.messages.length > 0 && streamSessionIdOverride
              ? { excludeFamilySsi: streamSessionIdOverride }
              : {}),
          })),
    ]);

  const taskHint = taskCtx ? formatTaskHint(taskCtx) : '';
  // 子 agent 回合提示（派发链摘出任务看板 P2 §5.3 / Task 7）：带派发上下文的回合在系统
  // 提示尾部明示「做完即结束回合、最后一条回复就是交回的结果」——取代「调提交工具交付」
  const subAgentHint =
    config.chainTaskId !== undefined ? subAgentRoundHint(config.adjudicationClosed === true) : '';
  // v2.2：三层记忆常驻注入（spec §6.3）——每轮现拉，UI 修改下一条消息即生效；
  // 子 agent（parentStreamSessionId 非空）不带会话记忆（fresh-session 语义对齐）
  const pinnedMem = await memory.getPinnedContext({
    workspaceId: config.workspaceId,
    sessionId: parentStreamSessionId ? null : roomId,
  });
  // 子 agent（dispatch 模式）复用 PM 分配的 subStreamSessionId 作为自身 session ID，
  // 使 renderer 的子 agent 条目（SubAgentEntry）能通过子 agent 消息行（streamSessionId）
  // 反查链 taskId（P3 §9.3）。
  // 顶层 agent（普通消息）生成新 UUID。
  // v2 task-driven：AgentRunner 通过 streamSessionIdOverride 传入预分配的 session ID（替代 randomUUID）。
  // turn-mandate Task 3：提前到此处声明，让 assembly 区 buildMandateHint 闭包可引用。
  const streamSessionId = streamSessionIdOverride ?? parentStreamSessionId ?? randomUUID();
  // turn-mandate Task 3（spec §2「每轮重写」）：static 段一次组装；
  // mandate 尾段每轮基于 mandate 状态对象重写——
  // 「中途补充」与「未完成项」保持实时跨压缩存活
  const staticSystem =
    ctx.systemPrompt +
    formatClockHint(new Date()) +
    formatWorkspaceHygieneHint() +
    budgetHint +
    dispatchHint +
    taskHint +
    pinnedMem.hint +
    subAgentHint;
  // v2.6.0 断点续跑：mandate.userBody 取重建段首条 user 消息正文（原回合指令）；
  // 首条非 user（dispatch 子流重建段可能 assistant 开头，T1 兜底语义）或重建段
  // 为空时回退 currentBody（恢复载荷的 body 兜底）
  const resumeFirst = resumeTurn?.messages[0];
  const mandate = {
    userBody: resumeFirst && resumeFirst.role === 'user' ? resumeFirst.content : currentBody,
    steers: [] as string[],
  };
  // 用户插话回应义务（设计 2026-12-16 R2）：回合级标记——drain 读到带 respond 的
  // 插话即置位，其后第一次 LLM 请求不带 tools、system 在 mandate 段后追加回应
  // 指令；回应轮返回即清除。声明必须早于 refreshSystem 的首个调用点（下方
  // messages 组装后立即调用），故不与循环里的 wrapUpMode 等回合级标记相邻。
  let respondOwed = false;
  const refreshSystem = (): void => {
    messages[0] = {
      role: 'system',
      // 回应轮指令（R2）：只在欠回应时追加在 mandate 段之后（既有 drain 后的调用点原样复用）
      content:
        staticSystem +
        buildMandateHint({ ...mandate, streamSessionId }) +
        (respondOwed ? `\n\n${buildSteerRespondHint()}` : ''),
    };
  };
  // turn mandate（spec §5.1/§5.2）：与 todo-tools.hasPendingUserTodos 同谓词的本地取数
  // 闭包——compact 双态的布尔判定与文案里的条数 K 共用同一份过滤（单一来源，
  // 防两份过滤条件漂移导致「判定说有、文案说无」）。谓词：source=user 且未完成。
  const pendingUserItems = (): TodoItem[] =>
    getTodosForSession(streamSessionId).filter(
      (t) => t.status !== 'completed' && t.source === 'user',
    );

  // ─── 压缩统一执行体（spec §6.1，compact 工具触发与 auto 阈值共用） ──────────
  /** 单条消息估算成本：content + assistant 工具调用 JSON（与 estimateConversation 同口径） */
  const messageTokens = (m: LLMMessage): number => {
    let t = estimateTokens(m.content ?? '');
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) {
        t += estimateTokens(tc.name) + estimateTokens(JSON.stringify(tc.arguments));
      }
    }
    return t;
  };

  /**
   * 执行一次完整压缩流程（spec §6.1 五步）：
   *   ① 尾部选择：从 messages 末尾向前按 KEEP 预算累计——锚点（最后一条真实
   *      user 消息，跳过合成条）未覆盖前预算不截断（不得切断当前 user 消息与
   *      mandate 所在轮），覆盖后超预算即停（保护最近若干轮完整回合 verbatim）；
   *      切点不得落在 role:'tool' 消息上（工具对原子性——孤儿 tool 消息会被
   *      provider 400 拒绝）
   *   ② head 序列化（跳过合成摘要条——主进程已读 DB prior，防双重计入）
   *   ③ coveredUntil = head 末条真实消息的已知 createdAt（见下），随
   *      requestCompaction IPC 上报主进程 upsert
   *   ④ 成功：messages = [system, user(摘要+双态尾部指令), ...尾部 verbatim]，
   *      按 mandate 双态置 wrapUpMode，refreshSystem 重建 mandate 段
   *   ⑤ 失败：messages 原样不动，返回 ok:false（调用方决定报错/降级）
   *
   * head 为空（全部消息落尾部保留预算内）时无物可压，返回 ok:false——
   * auto 路径自然跳过，工具路径向 LLM 报「无需压缩」。
   *
   * coveredUntil 语义（T5 遗留 Important-1 修复）：created_at ≤ coveredUntil 的
   * 历史已被摘要覆盖，下轮收缩（rebuildSessionContext 读 session_compactions
   * 后的 afterTs 过滤）不再拉取。取「尾部起始前一条（head 末条）的已知时刻」
   * 而非压缩时刻 Date.now()——
   * 压缩时刻必然晚于本轮已落库的尾部消息，用当下时刻会把未摘要的尾部消息一并
   * 过滤（未摘要却消失）。head 末条：convCtx 来源 → 精确 timestamp（convTimes
   * 命中）；回合内消息 → turnStart - 1（回合内消息 createdAt ≥ turnStart，
   * -1 保证严格小于恒安全；锚点保护下当前 user 消息若入 head 则已被摘要，
   * 覆盖它语义正确）。合成条无 DB 行，跳过。
   */
  const runCompaction = async (): Promise<CompactionRunResult> => {
    const body = messages.slice(1); // system（messages[0]）不参与尾部选择，永不压缩

    // mandate 锚点：最后一条真实 user 消息（跳过 COMPACTION_SYNTHETIC_USER_PREFIXES
    // 里的合成条，防锚到摘要条上）
    let anchorIdx = -1;
    for (let i = body.length - 1; i >= 0; i--) {
      if (body[i]!.role === 'user' && !isSyntheticUserMessage(body[i]!)) {
        anchorIdx = i;
        break;
      }
    }

    let acc = 0;
    let tailStart = body.length;
    for (let i = body.length - 1; i >= 0; i--) {
      const cost = messageTokens(body[i]!);
      const anchorCovered = anchorIdx < 0 || tailStart <= anchorIdx;
      if (anchorCovered && acc + cost > COMPACTION_KEEP_TOKENS) {
        // 工具对原子性（审查 Critical）：切点（tailStart = i+1）落在 role:'tool'
        // 消息上 = 制造孤儿——协议中 tool 结果紧随所属 assistant，其 assistant
        // 必在 head 侧，OpenAI/Anthropic 请求体均硬性 400。此情形不 break，
        // 继续纳入直到切点移出 tool 边界（不计预算，同锚点保护语义——
        // 正确性优先于预算上限）。
        if (body[i + 1]?.role !== 'tool') break;
      }
      acc += cost;
      tailStart = i;
    }

    const head = body.slice(0, tailStart).filter((m) => !isSyntheticUserMessage(m));
    if (head.length === 0) {
      return { ok: false, error: '无可压缩的更早历史（当前轮已全部位于尾部保留预算内）' };
    }

    // coveredUntil：从切点向前找 head 末条真实消息（跳过合成条）的已知时刻。
    // head 非空保证循环必然命中；防御性兜底取 turnStart - 1。
    let coveredUntil = turnStart - 1;
    for (let i = tailStart - 1; i >= 0; i--) {
      const m = body[i]!;
      if (isSyntheticUserMessage(m)) continue;
      coveredUntil = convTimes.get(m) ?? turnStart - 1;
      break;
    }

    let summary: string;
    try {
      summary = await requestCompaction(roomId, serializeMessages(head), coveredUntil);
    } catch (err) {
      return { ok: false, error: errWithTrace(err) };
    }

    // 双态判定（沿 turn-mandate spec §5.1）：仅顶层 chat 路径 mandate 门控；
    // task 域 / dispatch 子路径维持「基于总结继续当前任务」中性语义
    const mandateGated = parentStreamSessionId == null && !config.currentTaskId;
    const pendingItems = pendingUserItems();
    const pendingUser = mandateGated && pendingItems.length > 0;
    wrapUpMode = mandateGated && !pendingUser;

    const tailDirective = pendingUser
      ? '[历史已压缩。本轮仍有用户请求的未完成工作，请继续完成]'
      : mandateGated
        ? '[本轮用户请求已无未完成项，请输出简短总结后结束本轮，不要开始新工作]'
        : '[历史已压缩。请基于总结继续当前任务]';

    const beforeCount = messages.length;
    const tail = body.slice(tailStart);
    const systemMsg = messages[0]!;
    messages.length = 0;
    messages.push(systemMsg);
    messages.push({
      role: 'user',
      content: `[历史压缩摘要]\n${summary}\n\n${tailDirective}`,
    });
    messages.push(...tail);
    // 压缩清空了历史，基于当前 todo 状态重写 system（mandate 段实时，spec §2）
    refreshSystem();
    return { ok: true, beforeCount, tailCount: tail.length, mandateGated, pendingUser };
  };

  const convMessages: LLMMessage[] = sessionCtx?.messages ?? [];

  // ─── coveredUntil 精确化支撑（T5 遗留 Important-1，T6 修复） ────────────────
  // 回合开始时刻：回合内生成消息（assistant/tool/steer）的 DB 落库时刻下界——
  // LLM 首轮请求发生在 turnStart 之后，chunk 路径落库只会更晚。
  const turnStart = Date.now();
  // convCtx 来源消息的 DB createdAt（rebuildSessionContext 的平行 timestamps）。
  // WeakMap 按引用跟随：runCompaction 重建 messages 数组后，尾部的 convCtx 条目
  // 仍携带精确时刻；查不到 = 回合内消息 / 重建降级 → 保守取 turnStart - 1（见
  // runCompaction）。
  const convTimes = new WeakMap<LLMMessage, number>();
  convMessages.forEach((m, i) =>
    convTimes.set(m, sessionCtx?.timestamps[i] ?? turnStart - 1),
  );

  // v2.6.0 断点续跑：resumeTurn 存在且重建段非空 → 重建段 verbatim 拼接
  // （首条即原 user 消息，T1 保证），不追加 currentBody（防指令重复）；
  // 重建段为空（degenerate 兜底，等价全新回合）或无 resumeTurn → currentBody
  // 作为本轮 user 消息（与历史行为逐字节一致）
  //
  // 多模态（Task 8，spec 2026-09-26 §7/§8）：全新回合的当前轮 user 消息在此
  // 一次性注入图片与降级提示。注入点 = LLM 请求组装 seam（本数组只进
  // llm.chatStream 请求），与 renderTurnBody 同一持久化语义——用户消息行已由
  // 主进程在派发前落库，runtime 侧的任何追加都不回流 DB / chunk 线协议（不落
  // 库）；mandate.userBody 不受染（系统提示段与溢出重放保持原文）。resume
  // 重建段 verbatim 拼接不经此分支（近 2 轮图片恢复归 Task 9）。
  const imageAttach =
    imageTurn && config.vision === true && imageTurn.images.length > 0
      ? imageTurn.images.map(({ mime, base64, w, h }) => ({ mime, base64, w, h }))
      : undefined;
  const imageNotice = buildImageTurnNotice(imageTurn, config.vision === true);
  const turnMessages: LLMMessage[] =
    resumeTurn && resumeTurn.messages.length > 0
      ? gateResumeTurnImages(resumeTurn.messages, config.vision === true)
      : [
          {
            role: 'user',
            content: imageNotice === '' ? currentBody : `${currentBody}\n${imageNotice}`,
            ...(imageAttach ? { images: imageAttach } : {}),
          },
        ];
  // 多模态近 2 轮重发（Task 9 D1，spec §9）：convCtx（排除当前轮后的会话历史）
  // 的最后 2 个 owner 轮按余量附图——预算 = 6 - 当前轮图片数（T8 注入或 resume
  // 重建段），从最新轮向最旧轮分配。vision=false 时 no-op。须在 messages 组装
  // （...convMessages 展开复制引用）之前完成就地附图。
  if (sessionCtx) {
    const currentTurnImageCount = turnMessages.reduce(
      (n, m) => n + (m.images?.length ?? 0),
      0,
    );
    await applyRecentImageReplay(sessionCtx, {
      vision: config.vision === true,
      budget: MAX_IMAGES_PER_REQUEST - currentTurnImageCount,
    });
  }
  // v2.8.0 Orchestration 元语（Task 2）：followup 续聊前缀拼接。与 resumeTurn
  // 互斥由派发侧保证，此处防御性兜底：同现时 resumeTurn 优先（前缀忽略 +
  // warn 不抛错——断点续跑的重建段语义完整自洽，与「全新回合的上下文补充」
  // 混拼会产生双重历史）；空数组等价无前缀（展开零副作用）
  let effectivePrefix: LLMMessage[] = [];
  if (historyPrefix) {
    if (resumeTurn) {
      process.stderr.write(
        'historyPrefix 与 resumeTurn 同现：resumeTurn 优先，historyPrefix 前缀已忽略\n',
      );
    } else {
      effectivePrefix = historyPrefix;
    }
  }
  const messages: LLMMessage[] = [
    { role: 'system', content: '' }, // 占位，refreshSystem 立即填充
    ...effectivePrefix,
    ...convMessages,
    ...turnMessages,
  ];
  refreshSystem();
  const maxToolCalls = config.maxToolCalls;
  // v2.6.0 断点续跑：预算续扣——断点前已消耗的 toolCallsUsed 预先扣除
  // （Math.max 钳制 ≥0，防 toolCallsUsed 越过上限时出现负预算）；-1 无限保持
  let budgetRemaining =
    maxToolCalls === -1
      ? Infinity
      : resumeTurn
        ? Math.max(0, maxToolCalls - resumeTurn.toolCallsUsed)
        : maxToolCalls;
  let toolCallCount = 0;
  // v1.5.6 task_complete 分段计数：每调一次 +1，超 MAX_TASK_SEGMENTS 强制结束
  let segmentCount = 0;
  let accumulatedText = '';
  // P0-1（结果完整性，spec 2026-09-24 §6）：已持久化段全文收集——终态回执
  // 重组「全部段 + 末段尾巴」。旧实现只回传 accumulatedText（最后一次
  // task_complete 之后的文本）——长报告分段后 task_reply.body 只剩收尾句，
  // 前段内容全部丢失（会话 e7f8ec7e 实测：14 项报告回执只剩 1 行摘要）。
  const completedSegments: string[] = [];
  /**
   * 终态全文组装：全部已持久化段（task_complete 顺序）+ 末段累积文本 + 出口
   * 特有的额外段（如分段上限时未持久化的 summary），空段过滤、双换行连接。
   * @param fallback 全部为空时的出口占位文案（语义同旧 `|| '(空回复)'`）
   */
  const buildFinalText = (fallback: string, ...extras: string[]): string => {
    const parts = [...completedSegments, accumulatedText.trim(), ...extras.map((e) => e.trim())];
    const joined = parts.filter((p) => p.length > 0).join('\n\n');
    return joined.length > 0 ? joined : fallback;
  };
  // turn mandate（spec §5.1）：收尾模式标记——置位后下一轮 LLM 请求不传 tools，
  // 模型无工具可调只能输出终文，回合机械终止。仅顶层 chat 路径的 compact 分支
  // 置位；steer drain 出新指令时清除（新指令优先于收尾）。回合级内存状态，
  // 随回合结束消亡。
  let wrapUpMode = false;
  // F1（mandate 死锁）：收尾校验轮是否已注入过——一次性门，防「校验→终文→校验」循环
  let todoReconciled = false;
  // 溢出恢复标记（spec §7，T6）：回合级——本回合内只允许一次「溢出 → 压缩 →
  // 重放」恢复，二次溢出按原错误路径终止（防「压缩-重放-再溢出」死循环）。
  let overflowRecovered = false;
  // 流中断重试计数（循环外声明——continue 不清零防无限重试；成功步后复位）
  let streamRetries = 0;

  const abortController = new AbortController();
  // v1.5.1：把 signal 暴露给 ctx，doExecuteTool 调 executeDispatch 时透传，
  // 使 PM 在 await dispatch 期间也能响应中断
  ctx.abortSignal = abortController.signal;
  // 2026-11-19 abort-tool-inflight §3.3：本回合「已发 start、未发 result」的
  // 工具调用账本——中断退出时逐个补合成 tool_result chip（success=false）。
  // 用户实证：中断退出不回填 result → message_events 悬空 start → UI 聚合器
  // 永远等不到配对 result（悬转）。合成 chip 只进账本/UI，不 push 进 LLM
  // messages——「中断-重试」死循环防线（v1.5.2 语义）保持不变。
  const pendingToolResults = new Map<string, { toolName: string; isDispatch: boolean }>();
  const flushPendingToolResults = (): void => {
    for (const [callId, info] of pendingToolResults) {
      sendStreamChunk({
        type: 'tool_result',
        streamSessionId,
        callId,
        toolName: info.toolName,
        result: '用户停止（回合中断）',
        success: false,
        ...(info.isDispatch ? ({ subStatus: 'failed' } as const) : {}),
      });
    }
    pendingToolResults.clear();
  };
  // v1.5.3：转发外部 abort signal（如 handleDispatch 监听 team_room 的 abort_dispatch event）
  if (externalAbortSignal) {
    if (externalAbortSignal.aborted) abortController.abort();
    else externalAbortSignal.addEventListener('abort', () => abortController.abort(), { once: true });
  }
  // v2.3 steer：与 abort 同监听器（共享全部 process.off 清理点）——
  // push 进闭包队列，chat loop 每轮构建 LLM 请求前 drain（spec §5.2）。
  // Task 6 审查修复：队列元素 = {orig, context}——push 点只存原文与上下文
  // 元数据，<user-context> 包装收口到 drain 消费点（注入渲染 / mandate /
  // steer chunk emit 原文）。包装体若在 push 点定型会随 steer 事件落库，
  // 在每一后续回合的会话重建里重复注入 skill/文件展开（spec D2 一次性注入）。
  // 回执注入（设计 2026-11-26 §6.8）：元素扩 receipt / forceRoll 两个可选字段
  // ——drain 据此贴标签、清本地在途、追扣预算、回已读确认与强制滚动。
  // 用户插话回应义务（设计 2026-12-16 R1）：元素再扩 respond 可选字段——取自
  // steer 消息 / 重放项，drain 发 steer chunk 时随带（=== true 才算）。
  const pendingSteers: {
    orig: string;
    context?: ExpandedContext;
    /** 回执注入标记（形状已在 abortListener 入口校验） */
    receipt?: ReceiptSteerMeta;
    /** 强制滚动（§6.8）：无新文本也先换行——回执行落在两行之间（INV-6） */
    forceRoll?: true;
    /** 回应义务标记（R1）：这条 steer 是用户插话；只在为 true 时携带 */
    respond?: true;
  }[] = [];
  // v2.6.0 断点续跑：未消费 steer 重放——断点前到达但从未进入 LLM 上下文的
  // 中途补充重放进 pendingSteers，经既有 drain 路径注入（user 消息 / mandate
  // 同步 / steer 事件落库三件事由 drain 统一完成）。不在此预写 mandate.steers：
  // drain 循环自身会 push，预写 = mandate 段与溢出重放双份重复
  if (resumeTurn && resumeTurn.steers.length > 0) {
    // C10（Task 5）：回执标记随重放透传——历史载荷三键（无 toolCallsUsed），
    // 补位 0 成 ReceiptSteerMeta（drain 追扣分支 0 不扣：用量经主进程重投面
    // 记账，此处不凭空补扣）；drain 据此走回执分支（贴标签 / 清在途 / 回已读）
    // respond 标记同样随项透传（R1）：断点前未读完的用户插话续跑后仍带回应义务
    pendingSteers.push(
      ...resumeTurn.steers.map((s) => ({
        orig: s.body,
        context: s.context,
        ...(s.receipt
          ? { receipt: { ...s.receipt, toolCallsUsed: 0 as number } }
          : {}),
        ...(s.respond === true ? { respond: s.respond } : {}),
      })),
    );
  }
  // v2.3.1 消息滚动：自上次 roll 后是否产过新文本——drain 时据此决定是否换行
  //（防「连续 steer 在同一等待期」产生空新行，spec §2.2）
  let hasNewTextSinceLastRoll = false;
  const abortListener = (msg: unknown): void => {
    const m = msg as {
      type?: string;
      streamSessionId?: string;
      body?: unknown;
      context?: unknown;
      injectKind?: unknown;
      cycleEnded?: unknown;
      receipt?: unknown;
      forceRoll?: unknown;
      respond?: unknown;
    };
    if (m.streamSessionId !== streamSessionId) return;
    if (m.type === 'abort') {
      abortController.abort();
      return;
    }
    if (m.type === 'steer' && typeof m.body === 'string') {
      // C1 Task 3（spec §5.3 裁定 1「注入=可中断等待」）：注入型 steer
      // （injectKind 在场）先唤醒挂起——本流的 pending dispatch 批 race
      // resolve 为 injected 标记（非挂起时 resolveCycleInject 空转，退化为
      // 纯排队）；随后照旧 pendingSteers 排队——下一轮 drain 是注入内容进入
      // 上下文的唯一通道（复用自然循环决策，不造轮内 mini-LLM）。
      // C1 Task 5（spec §5.4）：cycleEnded 在场（周期中止标记）时挂起批改
      // resolve 为 {"status":"cycle_ended","reason"}——回合进入聚合（部分
      // 结果语境），不走 injected 路径。
      if (m.cycleEnded === 'user' || m.cycleEnded === 'timeout') {
        resolveCycleEnded(streamSessionId, m.cycleEnded);
      } else if (m.injectKind === 'receipt') {
        // 回执注入（设计 2026-11-26 §6.8/D19）：载荷形状校验不过不入队、
        // 不发已读确认（主进程按未读补投兜底——宁重投不误读）；合法回执一律
        // 先唤醒挂起等待批（injected 标记——AL-R15 起不限 needs_input），再入队
        // 等 drain 贴标签进上下文
        const receipt = parseSteerReceiptPayload(m.receipt);
        if (receipt === null) {
          process.stderr.write(
            `回执注入载荷形状非法（已忽略：不入队、不回已读确认，主进程按未读补投）: ${JSON.stringify(m.receipt)}\n`,
          );
          return;
        }
        // AL-R15（裁定）：任何状态的合法回执注入一律先解除本流全部在册等待
        //（resolveCycleInject，与裁决注入同一机制）再入队——回执只经注入呈现
        // 一次，等待永不悬挂（只解除 needs_input 会让 completed / failed 注入
        // 后的 wait_chains 挂到无超时的周期语境里），预算也只记 drain 一处。
        // needs_input 保持既有文案（含「裁决请求已注入」——既有用例依赖）；
        // 其它状态另写准确的解除说明。
        const snippet = m.body.length > 60 ? `${m.body.slice(0, 60)}…` : m.body;
        resolveCycleInject(
          streamSessionId,
          receipt.status === 'needs_input'
            ? `裁决请求已注入（${snippet}）——本等待被中断标记，裁决材料见本轮 [子 agent 请求裁决] 注入内容，拍板后以 dispatch_followup 下达决定`
            : `子 agent 结果已注入（${snippet}）——本等待被解除标记，回执全文见本轮 [子 agent 已返回] 注入内容，请基于该结果继续`,
        );
        pendingSteers.push({
          orig: m.body,
          context: isExpandedContext(m.context) ? m.context : undefined,
          receipt,
          ...(m.forceRoll === true ? { forceRoll: true } : {}),
        });
        return;
      } else if (m.injectKind === 'adjudication' || m.injectKind === 'user_note') {
        const snippet = m.body.length > 60 ? `${m.body.slice(0, 60)}…` : m.body;
        resolveCycleInject(
          streamSessionId,
          m.injectKind === 'adjudication'
            ? `裁决请求已注入（${snippet}）——本等待被中断标记，裁决材料见本轮注入内容，拍板后以 dispatch_followup 下达决定`
            : `用户输入已注入（${snippet}）——本等待被中断标记，内容见本轮 [用户中途补充]，请结合其决策`,
        );
      }
      // v2.11 输入框上下文（spec 2026-09-16 §5.5）：steer context 与 task-config
      // 同一语义，但包装收口到 drain 消费点——此处只存原文 + 收窄后的 context
      //（isExpandedContext 防漂移载荷注入垃圾块）
      // respond 标记取自消息、=== true 才算（设计 2026-12-16 R1：显式声明，子进程
      // 不按 injectKind 推断）。上方回执分支不带——回执不触发回应轮（INV-R5），
      // 主进程 injectReceipt 也从不下发 respond。
      pendingSteers.push({
        orig: m.body,
        context: isExpandedContext(m.context) ? m.context : undefined,
        ...(m.respond === true ? { respond: true } : {}),
      });
    }
  };
  process.on('message', abortListener);

  // minor-7：end chunk 统一经此发送并标记 stats.endChunkSent——
  // runTaskChatLoop 的错误兜底据此防重（否则 LLM 错误路径连发两个 end）
  const sendEndChunk = (chunk: Extract<StreamChunk, { type: 'end' }>): void => {
    sendStreamChunk(chunk);
    if (stats) stats.endChunkSent = true;
    // 流收尾清理（设计 §6.6）：end chunk 落定后清掉本流的后台命令表（未保留的
    // 显式后台日志目录一并删除）。键用 ctx.streamSessionId——后台命令表按工具
    // 上下文的流 id 归属（toolCtx.streamSessionId 取的就是它）。清理失败不能
    // 带崩收尾路径：防重标记已先落，warn 一行即可。
    try {
      disposeBgCommands(ctx.streamSessionId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[bash 后台] 流收尾清理后台命令失败（流 ${ctx.streamSessionId}）：${reason}\n`);
    }
  };

  // v2.8.0 链路打标（Task 5）：任务板任务（currentTaskId）或 dispatch 链（chainTaskId）——
  // start chunk 携带 taskId，主进程 stream-relay 据此给该流全部消息行落 messages.task_id
  // （rebuildSubConversation / read_task_progress 的查询键）。普通 chat 流（两者皆无）
  // 不带字段，wire 协议零变化。currentTaskId 优先（同设时任务板语义为准）。
  const tagTaskId = config.currentTaskId ?? config.chainTaskId;

  sendStreamChunk({
    type: 'start',
    streamSessionId,
    // Task 6 字段迁移：roomId→sessionId、botUserId→senderAgentId。
    // v2（Task 10）：值 = agent 本地身份 agentUserId（messages.sender 落库 +
    // renderer botNameMap 据此解析展示名）
    sessionId: roomId,
    senderAgentId: config.agentUserId,
    ...(tagTaskId ? { taskId: tagTaskId } : {}),
    // v1.4 嵌套：子 agent 携带父 session ID + 自身展示信息，renderer 据此把子流
    // 嵌套渲染到 PM 气泡内对应 dispatch chip 下方
    ...(parentStreamSessionId
      ? {
          parentStreamSessionId,
          subAgentName: config.botName,
          subAgentAvatar: config.botAvatar,
        }
      : {}),
  });

  // v1.5.6: 循环检测——记录最近工具调用，连续重复 N 次强制终止
  const recentToolCallSignatures: string[] = [];
  const MAX_DUPLICATE_TOOLS = 3;
  /**
   * 循环检测终止说明（设计 2026-12-09 §3.1）：结束信号的 error、返回文本、
   * 派发回执正文三个出口共用同一句——阈值取 MAX_DUPLICATE_TOOLS，不另写一份。
   */
  const loopGuardNotice = (toolName: string): string =>
    `检测到连续 ${MAX_DUPLICATE_TOOLS} 次重复调用 ${toolName}，回合已强制终止（防循环保护）`;

  // 任务回合对账门禁（spec 2026-09-28 §3.1）：本回合是否调用过宿主任务的闭合
  // 言语行为（complete_task / fail_task 且 taskId 参数指向 hostTaskId）——
  // 终文前触发判定第二条件的数据源。闭合他任务不算（宿主任务仍未关闭，提醒
  // 语义成立）；只记调用意图不判成功（失败的工具结果已回显模型，提醒措辞
  // 本身会引导其核对状态）。
  let taskClosureInvoked = false;

  /**
   * v2 dispatch 并行（docs/specs/2026-08-25-dispatch-parallel-design.md §4.1）：
   * 单个 dispatch 工具调用的执行体——并发批次的成员。
   * 同步段：预生成 subStreamSessionId + 发 tool_call chip（批次启动时 K 个 chip 即刻全部出现，
   *   P0-7 查找键语义不变——renderer 子 agent 条目据此反查链 taskId 关联子流）。
   * 异步段：executeTool（内部 executeDispatch 派出即返回，不等 task_reply）→
   *   随即发 tool_result chip，subStatus='dispatched'（非终态——子 agent 仍在跑，
   *   终态由回执路径后续标注）。
   * 非 abort 错误转 result 字符串返回（allSettled 不短路，LLM 下一轮可见自行纠正，与串行语义一致）；
   * abort 错误原样 reject（批次边界统一走中断退出，不回填 tool result——防「中断-重试」死循环）。
   */
  const execDispatchCall = (
    tc: LLMToolCall,
  ): Promise<string> => {
    const subStreamSessionId = randomUUID();
    const subSlug = tc.name.slice('dispatch:'.length);
    const subRef = config.subAgents.find((s) => s.slug === subSlug);
    // P2-2（2026-10-15 会话验收）：chip 显示名优先 name（agent_definitions.name），
    // 描述全文不再冒充名字；description 兜底链保留给无 name 的旧快照
    const subAgentName = subRef?.name ?? subRef?.slug ?? tc.name;
    sendStreamChunk({
      type: 'tool_call',
      streamSessionId,
      callId: tc.id,
      toolName: tc.name,
      args: tc.arguments,
      isDispatch: true,
      subStreamSessionId,
      subAgentName,
      subAgentAvatar: '🤖',
    });
    pendingToolResults.set(tc.id, { toolName: tc.name, isDispatch: true });
    // 2026-11-19 abort-tool-inflight：race 兜底——dispatch 成员的子任务链可能
    // 卡在任何环节（sub agent 工具不监听 signal 同款病理），signal 触发即 reject
    return raceToolWithAbort(
      executeTool(tc, ctx, config, subStreamSessionId, streamSessionId, roomId),
      abortController.signal,
    )
      .then((result) => {
        pendingToolResults.delete(tc.id);
        sendStreamChunk({
          type: 'tool_result',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          result,
          success: true,
          // 派发不等待（设计 2026-11-26 §6.2）：成功结果是非终态 dispatched——
          // 子 agent 仍在跑，renderer 据此显示「执行中」而非终态；终态由
          // 回执路径后续标注（聚合器只把 executing / queued 收敛为中断）
          subStatus: 'dispatched' as const,
        });
        return result;
      })
      .catch((err: unknown) => {
        if ((err as Error).name === 'AbortError' || abortController.signal.aborted) throw err;
        pendingToolResults.delete(tc.id);
        const errMsg = errWithTrace(err); // I1：工具失败带栈（LLM 侧可见真因）
        const result = `工具执行失败: ${errMsg}`;
        // 错误文案含「超时」→ 'timeout'；其它 → 'failed'（C18 改准：本 catch
        // 只包 dispatch:* 调用，executeDispatch 的渐进式计时器已随等待面退役，
        // executeFollowup 的三类校验文案也不含「超时」——该分支目前没有已知
        // 来源，按形状门保留，非 abort 错误统一落 'failed'）
        const subStatus = errMsg.includes('超时') ? ('timeout' as const) : ('failed' as const);
        sendStreamChunk({
          type: 'tool_result',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          result,
          success: false,
          subStatus,
        });
        return result;
      });
  };

  for (let round = 0; ; round++) {
    // turn-mandate Task 3（spec §2「每轮重写」）：每轮构建 LLM 请求前先把
    // system 消息重写到最新 mandate 状态——未完成项可能已被 todowrite 工具
    // 推进/完成，跨压缩存活也走此路径保证 mandate 视图一致。
    refreshSystem();
    // v2.3 steer 注入（spec §5.2）：每轮构建 LLM 请求前 drain——上一轮工具
    // 执行期间到达的用户补充在此进入上下文。最后一轮自然结束后仍未消费的项：
    // 回执与带 respond 的用户插话不收工（下方回合末判定）——插话再走的那一轮
    // 就是回应轮，回执的下一轮仍是带工具的普通轮；其余裸 steer（排队 / 重复
    // 派发拒绝 / 周期超时聚合）不重派发——它们没有消息行、不落事件，未被
    // drain 就在该回合内消失。
    // 回执注入（设计 2026-11-26 §6.8）同一通道：队列仍有项时按下方规则消费。
    if (pendingSteers.length > 0) {
      // v2.3.1 消息滚动（spec §2.2）+ D12（设计 §6.8）：有新文本 **或** 队列里
      // 有 forceRoll 项先换行——旧行定格，新行承接本轮（切点安全：drain 在
      // 工具循环结束后，无悬空 tool_call 事件对）。回执行正好落在两行之间。
      const hasForceRoll = pendingSteers.some((s) => s.forceRoll === true);
      // 用户插话回应义务 R3：队列里有带 respond 的插话时同样先换行——不看有没有
      // 新文本（用户消息行落库在前、换行段创建在后，回应因此显示在用户消息
      // 下方；不换行则回应并进上方旧段）
      const hasRespond = pendingSteers.some((s) => s.respond === true);
      if (hasNewTextSinceLastRoll || hasForceRoll || hasRespond) {
        sendStreamChunk({ type: 'message_roll', streamSessionId });
        hasNewTextSinceLastRoll = false;
      }
    }
    let drained = false;
    while (pendingSteers.length > 0) {
      // turn-mandate Task 3：把 steer 同步进 mandate 状态对象——
      // 下一次 refreshSystem 即把补充纳入 mandate 尾段，
      // 跨压缩存活路径同步生效。
      const item = pendingSteers.shift()!;
      // 展开收口点：本回合内 LLM 视图渲染包装体（块在前正文在后，与
      // task-config.context 注入语义一致）；线协议 emit 原文 + context 元数据
      const rendered = renderTurnBody(item.orig, item.context);
      // mandate.steers 的取舍：既有用户补充走 mandate 是为了跨回合内压缩
      // 逐字存活（压缩吃掉早前 user 行后，中途补充清单仍把指令带回 system
      // 段）。回执注入**不**进去——①它已是独立 user 消息进上下文，再进清单
      // 即双份呈现；②溢出重放会把 mandate.steers 按 [用户中途补充] 标签复
      // 读，回执被贴错标签。代价：回合内压缩后，更早的回执只剩压缩摘要——
      // 回合结束后从 DB 历史（回执行落库行）完整回来，不丢。
      if (item.receipt === undefined) mandate.steers.push(rendered);
      // 多模态（Task 9 D6，spec §7/§9）：steer 载荷 context.images 消费——
      // 此前无消费点（中途补充的图静默丢）。vision=true 附到本条合成 user
      // 消息（同 T8 当前轮语义：LLM 请求组装 seam，不落库）；vision=false 走
      // buildImageTurnNotice 降级行。无图载荷路径零变化（notice='' 且不附字段）。
      const steerImages = item.context?.images ?? [];
      const steerNotice = buildImageTurnNotice(
        {
          images: steerImages,
          droppedImages: item.context?.droppedImages ?? [],
        },
        config.vision === true,
      );
      // 预算共享（fix I1）：「6 张/请求」是请求级不变量——当前轮（T8 注入）+
      // 重放窗口 + 已 drain steer 已占用的额度全部从 messages 现值反推，
      // steer 只附余量内的图片（超出部分静默丢弃：降级行未覆盖的部分由
      // 下一次会话重建的 [图片: name] 锚点兜底，不破坏请求形状）。
      const attached = messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
      const room = Math.max(0, MAX_IMAGES_PER_REQUEST - attached);
      const steerAttach =
        config.vision === true && steerImages.length > 0 && room > 0
          ? steerImages.slice(0, room).map(({ mime, base64, w, h, path }) => ({
              mime, base64, w, h, ...(path !== undefined ? { path } : {}),
            }))
          : undefined;
      // 标签分流（设计 §6.8）：用户补充 → [用户中途补充]；回执按状态 →
      // [子 agent 已返回]（完成/失败/中断）或 [子 agent 请求裁决]（需裁决）
      const label = item.receipt === undefined ? '[用户中途补充] ' : receiptInjectLabel(item.receipt.status);
      const steerContent =
        steerNotice === '' ? `${label}${rendered}` : `${label}${rendered}\n${steerNotice}`;
      messages.push({
        role: 'user',
        content: steerContent,
        ...(steerAttach ? { images: steerAttach } : {}),
      });
      // 回执消费三件事（设计 §6.8 / D19 / AL-R14）：① 清本地在途链标记（终态
      // 回执已被读进上下文，同链追问的「无在途轮」校验解除）；② 凡
      // toolCallsUsed > 0 的回执一律追扣预算——**不分状态**（设计 §6.4：
      // 「子 agent 的用量不得在主 agent 的预算约束里凭空消失」，只认 completed
      // 的旧口径会让失败/取消链的工具消耗凭空蒸发；预算无限不扣）；③ 回已读
      // 确认（主进程据此标记送达，回合末未确认的回执会被重投——确认即幂等键）
      if (item.receipt !== undefined) {
        clearLocalInFlight(item.receipt.taskId);
        // C9（Task 5）：已读回执写进子进程缓存（ack 身份留空——已读确认已在
        // 上方发出）。链落定后到周期闭合前仍在周期链集内，同回合再次
        // wait_chains 的准入只查缓存 / 周期链集 / 在册——无缓存会在册命中并
        // 注册一个没有任何生产者的等待（主进程不会重投已确认的回执）；
        // 写缓存后命中即返
        cacheReadReceipt(item.receipt.taskId, {
          status: item.receipt.status,
          body: item.orig,
          toolCallsUsed: item.receipt.toolCallsUsed,
        });
        if (item.receipt.toolCallsUsed > 0 && budgetRemaining !== Infinity) {
          budgetRemaining -= item.receipt.toolCallsUsed;
        }
        sendReceiptReadEvent(roomId, config.agentUserId, {
          task_id: item.receipt.taskId,
          round: item.receipt.round,
        });
      }
      // v2.6.0 断点续跑：steer 事件持久化（spec §2 + v2.5 C1 教训）。
      // 子进程对所有 drain 项照发 chunk；落库闸在主进程 stream-relay 的 steer 分支
      // （event_type='steer'，payload={body: 原文, context?, receipt?, respond?}）——
      // 只有带 respond 或 receipt 的项落事件，裸 steer 到主进程即丢弃。落库的事件
      // 重启后由 turn-reconstructor 重建为 user 消息
      // （重建点按 receipt 状态贴标签），已 drain steer 不会进 steers[]，未
      // drain 由流末判定入 steers[]。纯事件追加（不动消息行状态），与
      // thinking/text/todo_update 同型。回执注入随带 receipt 标记（落库形状
      // 三键，toolCallsUsed 不进历史）——历史重建的标签分流与同键去重输入。
      // respond 标记随带（设计 2026-12-16 R5）：stream-relay 落库 payload.respond，
      // turn-reconstructor 重放进 steers[] 时透传。同一标记在此登记回应义务（R2）
      // ——本条插话已读入上下文，其后的第一次 LLM 请求不带工具。
      if (item.respond === true) respondOwed = true;
      sendStreamChunk({
        type: 'steer',
        streamSessionId,
        body: item.orig,
        ...(item.context ? { context: item.context } : {}),
        ...(item.receipt
          ? {
              receipt: {
                taskId: item.receipt.taskId,
                round: item.receipt.round,
                status: item.receipt.status,
              },
            }
          : {}),
        ...(item.respond === true ? { respond: true } : {}),
      });
      drained = true;
    }
    if (drained) {
      wrapUpMode = false; // 新指令优先于收尾（spec §5.1）——清除后下一轮恢复工具
      refreshSystem();
    }

    // 会话边界二段修复：静态快照注入的 dispatch:* 剔除，换成当前会话命中成员
    // （与 hint / 白名单同步同一 hasSessionSubs 门——sessionSubs=[] 时不注入）
    const chatTools: LLMToolDef[] = hasSessionSubs
      ? [
          ...ctx.tools.filter((t) => !t.name.startsWith('dispatch:')),
          ...getDispatchToolDefs(sessionSubs),
          // v2.8.0：编排工具同门注入（现役 dispatch_followup / wait_chains——
          // bg 族四工具已退役，见 builtin-tools getOrchestrationToolDefs）
          ...orchestrationDefs,
          // 协作机制按角色注入（设计 2026-11-29 §5.3 / D2）：本角色可见的机制
          // 工具追加在编排工具之后（每轮同面——角色回合内不变，mechanismDefs
          // 在循环外按本回合角色算好）
          ...mechanismDefs,
        ]
      : [
          ...ctx.tools.filter((t) => !t.name.startsWith('dispatch:')),
          // 非 leader 会话同样按角色追加（子 agent / 执行者回合在此）
          ...mechanismDefs,
        ];

    // ─── auto 阈值自动压缩（spec §6.2，置于每轮 refreshSystem 后） ─────────────
    //
    // 窗口未知（0）整体跳过（fail-safe）；收尾模式不重复压缩；task 域
    // （currentTaskId 非空）跳过（非目标——mandate=task + complete_task 终态
    // 已足够，仅保留 NL compact 工具路径）。估算对象 = system + 全部 messages
    // + 工具定义；超阈值即机械执行与 compact 工具相同的压缩流程（不经 LLM 决策）。
    if (config.contextWindow > 0 && !wrapUpMode && !config.currentTaskId) {
      const est = estimateConversation({
        system: messages[0]!.content,
        messages,
        tools: chatTools,
      });
      if (
        est > config.contextWindow - Math.max(config.outputTokens, COMPACTION_BUFFER_TOKENS) &&
        est > COMPACTION_MIN_TRIGGER
      ) {
        // coveredUntil 由 runCompaction 内部按 head 末条已知时刻计算（T5 Important-1）
        const autoResult = await runCompaction();
        if (autoResult.ok) {
          if (autoResult.pendingUser) {
            // 有 user 挂靠 → 注入续行合成条后继续（工具照常，spec §6.2）
            messages.push({ role: 'user', content: AUTO_COMPACT_NOTICE });
          }
          // 无挂靠 → runCompaction 内已置 wrapUpMode（下一轮无工具，机械收口）
        } else {
          // auto 失败不阻塞回合（spec §9）：warn 后按原 messages 继续，下轮再试
          process.stderr.write(`auto 压缩失败（已跳过，下轮再试）: ${autoResult.error}\n`);
        }
      }
    }

    // turn mandate（spec §5.1）：收尾模式不传工具——模型无工具可调只能输出终文，
    // finishReason=stop 机械退出（先例：预算耗尽同样传 undefined）
    // 用户插话回应轮（设计 2026-12-16 R2）与之同一出口：欠回应的那一次请求不传工具
    const tools = respondOwed || wrapUpMode || budgetRemaining <= 0 ? undefined : chatTools;
    trace(`→ LLM #${round + 1}`, { model: config.modelName, msg: messages.length, tools: tools?.length ?? 0 });
    if (respondOwed) trace('用户插话回应轮：本次请求不提供工具', { round: round + 1 });

    const toolCalls: LLMToolCall[] = [];
    let finishReason: 'stop' | 'tool_use' = 'stop';
    // 流中断重试快照：中断重发时 accumulatedText 回滚到本步起点——被掐的
    // 半截文本不进 transcript（transcript 无重复），UI 侧孤儿文本由重试提示
    // 标注。thinking 不累积（每响应独立显示），无需快照。
    const textAtStepStart = accumulatedText;
    const rollFlagAtStepStart: boolean = hasNewTextSinceLastRoll;

    try {
      for await (const delta of llm.chatStream(messages, tools, abortController.signal)) {
        switch (delta.type) {
          case 'thinking':
            sendStreamChunk({ type: 'thinking', streamSessionId, delta: delta.content });
            break;
          case 'text':
            accumulatedText += delta.content;
            hasNewTextSinceLastRoll = true;
            sendStreamChunk({ type: 'text', streamSessionId, delta: delta.content });
            break;
          case 'tool_use':
            toolCalls.push(delta.toolCall);
            break;
          case 'done': {
            finishReason = delta.finishReason;
            // R3 usage 聚合：done delta 携带 usage 时累计进 stats（累积点直写——
            // runChatLoop 全部出口共享同一 stats 引用，单点写入即覆盖所有出口，
            // 无需逐出口补写；被中断的流不产 done，天然无重复计入）
            if (delta.usage && stats) {
              const prev = stats.usageTotal ?? { promptTokens: 0, completionTokens: 0 };
              stats.usageTotal = {
                promptTokens: prev.promptTokens + delta.usage.promptTokens,
                completionTokens: prev.completionTokens + delta.usage.completionTokens,
              };
            }
            break;
          }
        }
      }
    } catch (err) {
      if ((err as Error).name === 'AbortError' || abortController.signal.aborted) {
        process.off('message', abortListener);
        flushPendingToolResults();
        sendEndChunk({ type: 'end', streamSessionId, finishReason: 'interrupted' });
        if (stats) {
          stats.toolCallsUsed = toolCallCount;
          stats.aborted = true;
        }
        return accumulatedText;
      }
      // ─── 溢出恢复（spec §7，T6）：abort 分支之后、原错误终止之前 ────────────
      // provider 上下文溢出（错误信息特征匹配）且本回合未恢复过、仍有可压内容
      // （est > MIN_TRIGGER）→ 压缩一次后重放本轮授权继续本轮。压缩失败或二次
      // 溢出 → 落入下方原错误路径终止（end error + throw，错误不吞不改）。
      const errMsg = err instanceof Error ? err.message : String(err);
      // ─── 流中断自动重试（2026-09-26 terminated P0）───────────────────────
      // terminated / 连接闪断 → 指数退避重发本步请求。已完成工具轮次全在
      // transcript 不受影响；半截文本回滚（见快照注释），重试提示入正文留痕。
      if (streamRetries < STREAM_RETRY_MAX && STREAM_INTERRUPTED_RE.test(errMsg)) {
        streamRetries += 1;
        accumulatedText = textAtStepStart;
        hasNewTextSinceLastRoll = rollFlagAtStepStart;
        sendStreamChunk({
          type: 'text',
          streamSessionId,
          delta: `\n\n（连接中断：${errMsg}。自动重试 ${streamRetries}/${STREAM_RETRY_MAX}，已完成的步骤不受影响）\n\n`,
        });
        trace(`流中断重试 ${streamRetries}/${STREAM_RETRY_MAX}`, { error: errMsg });
        await abortableSleep(streamRetryDelaysMs[streamRetries - 1] ?? 30_000, abortController.signal);
        continue;
      }
      if (
        !overflowRecovered &&
        OVERFLOW_ERROR_RE.test(errMsg) &&
        estimateConversation({
          system: messages[0]!.content,
          messages,
          tools: chatTools,
        }) > COMPACTION_MIN_TRIGGER
      ) {
        const recovered = await runCompaction();
        if (recovered.ok) {
          overflowRecovered = true;
          // 重放本轮授权（mandate 双要素 verbatim 逐条 push 为 user 消息）：
          // 压缩可能已把本轮首条 user 消息 / 早前 steer 摘要走，模型需要以
          // user 回合形态重新拿到授权才能继续。只 push 消息、绝不回写 mandate
          // 状态对象——steers 再进 mandate.steers 会令 system 授权提示段翻倍
          // （重放≠再授权）。
          messages.push({ role: 'user', content: mandate.userBody });
          for (const steer of mandate.steers) {
            messages.push({ role: 'user', content: `[用户中途补充] ${steer}` });
          }
          // 重放 = 用户指令重新到达：清除收尾模式（沿 steer drain「新指令优先
          // 于收尾」先例）——恢复的语义是重试本轮，而非机械收口后浪费这次压缩
          wrapUpMode = false;
          continue;
        }
      }
      process.off('message', abortListener);
      sendEndChunk({
        type: 'end',
        streamSessionId,
        finishReason: 'error',
        error: errMsg,
      });
      if (stats) stats.toolCallsUsed = toolCallCount;
      throw err;
    }

    // 本步完整生成（未被中断）→ 重试额度复位，下一步重新享有全额度
    streamRetries = 0;

    // ─── 用户插话回应轮（设计 2026-12-16 R2 / INV-R1 / INV-R2）──────────────────
    // 欠回应的那一次请求返回即算回应完毕：回应压回上下文（空文本不 push）、清除
    // 标记、进入下一轮（恢复工具）。必须排在下方回合结束判定与收尾校验（F1 /
    // 任务对账）之前——否则回应正文会被当作终文或对账材料，下一轮又无工具，模型
    // 没法调 todowrite。本轮若仍返回 tool_calls，在此丢弃（assistant 消息只保留
    // 正文）、不重试——回应轮不执行任何工具。
    // 回应之后再压一条续作提示（空回应也压）：下一次请求以 user 消息收尾，而不是
    // 以无 tool_calls 的 assistant 收尾（见 STEER_RESPONDED_NOTICE）。
    if (respondOwed) {
      if (accumulatedText.trim() !== '') {
        messages.push({ role: 'assistant', content: accumulatedText });
      }
      accumulatedText = '';
      respondOwed = false;
      messages.push({ role: 'user', content: STEER_RESPONDED_NOTICE });
      continue;
    }

    if (finishReason === 'stop' || toolCalls.length === 0) {
      // 任务宿主回合开态前置判定：旧 F1 与任务回合对账门禁的分界——任务 open 的
      // 宿主回合未清项（含 in_progress）统一由新门接管（旧模板无闭合义务措辞，
      // 先跑会占掉一次性闩）；任务已闭合 / 非任务回合回落旧行为。
      const hostOpenTaskId = readOpenTaskId(config);
      // F1（mandate 死锁）收尾校验轮：终文前仍有 user-source in_progress 待办时，
      // 注入一次性合成校验消息，让模型先 todowrite 对齐状态再收尾。否则 mandate
      // 每轮都宣称「用户请求未完成」，模型会把滞留状态误读为新请求并整轮重跑
      // （2026-09-18 实测：一条请求被完整执行两遍）。仅顶层 chat 路径（与
      // runCompaction 的 mandateGated 同谓词）且预算未耗尽（模型需要 todowrite 工具）。
      const staleUserItems = pendingUserItems().filter((t) => t.status === 'in_progress');
      if (
        !todoReconciled &&
        staleUserItems.length > 0 &&
        hostOpenTaskId === undefined &&
        parentStreamSessionId == null &&
        config.currentTaskId === undefined &&
        budgetRemaining > 0
      ) {
        todoReconciled = true;
        messages.push({
          role: 'assistant',
          content: accumulatedText,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        for (const tc of toolCalls) {
          messages.push({ role: 'tool', content: RECONCILE_UNEXECUTED_TOOL_RESULT, toolCallId: tc.id });
        }
        messages.push({ role: 'user', content: buildTodoReconcileNotice(staleUserItems) });
        accumulatedText = '';
        continue;
      }
      // 任务回合对账门禁（turn reconciliation spec 2026-09-28 §3.1）：任务宿主
      // 回合（kickoff 注入触发）且任务行仍 in_progress 时，终文前注入一次性
      // 收尾核对合成条。触发三条件任一命中即注入：① user-source 待办存在未清项
      // （pending 此前在旧 F1 覆盖外，T-060 割裂面）② 本回合未调用过闭合言语
      // 行为（complete_task / fail_task 且 taskId 指向宿主任务）。拒绝硬续跑
      // （仓库 P0：同一指令重复执行两遍），软提醒双逃生门措辞见
      // buildTurnReconcileNotice。与旧 F1 共用 todoReconciled 一次性门（同流
      // 不重复，防循环）；任务已闭合（complete_task 已生效 / 行缺失 / DB 降级）
      // 不注入，非任务回合不注入。
      const uncleanUserItems = pendingUserItems();
      if (
        !todoReconciled &&
        hostOpenTaskId !== undefined &&
        (uncleanUserItems.length > 0 || !taskClosureInvoked) &&
        parentStreamSessionId == null &&
        budgetRemaining > 0
      ) {
        todoReconciled = true;
        messages.push({
          role: 'assistant',
          content: accumulatedText,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        });
        for (const tc of toolCalls) {
          messages.push({ role: 'tool', content: RECONCILE_UNEXECUTED_TOOL_RESULT, toolCallId: tc.id });
        }
        messages.push({
          role: 'user',
          content: buildTurnReconcileNotice(hostOpenTaskId, uncleanUserItems),
        });
        accumulatedText = '';
        continue;
      }
      // 未读项不收工（设计 2026-11-26 §6.8 INV-6 回执；2026-12-16
      // user-interjection-response R4 / INV-R3 用户插话——两者同一体）：回合正要
      // 结束时队列里仍有回执项 **或** 带回应义务的用户插话（respond）→ 先把本轮
      // 终文压回上下文（不压则本轮产物从后续请求的上下文里消失），置「需要
      // 滚动」（注入行落新行）后 continue 再走一轮。对插话而言那一轮就是回应轮
      //（下一轮 drain 读到 respond 项即置 respondOwed，请求不带 tools）——覆盖
      //「回合正写最后一段时到达的插话」：不收工则插话必得回应，取代 09-08 §5.4
      //「流末未消费的补充不重派发」与 11-26「用户中途补充不触发」两处裁定。
      // 不触发（有意，勿扩）：裁决注入、周期超时聚合（cycleEnded）、裸 steer /
      // 系统提示都不带 respond——它们没有消息行、不落事件（落库闸只放行带 respond
      // 或 receipt 的两类），流末未被 drain 就在该回合内消失，与此前一致；它们的
      // 消费本就依赖下一轮带工具。
      // C11（Task 5）：静默回合（正文与 toolCalls 皆空——叫起回合的常见形态）
      // 不 push、不置滚动位——push 空正文 assistant 会让下一请求含
      // `assistant content: ''` 并把一个空行定格；回执行自身落新行（下一轮
      // drain 时 forceRoll 已带滚动语义；respond 项同理，见上方 R3），无需空
      // assistant 占位。
      if (pendingSteers.some((s) => s.receipt !== undefined || s.respond === true)) {
        const silentRound = accumulatedText === '' && toolCalls.length === 0;
        if (!silentRound) {
          messages.push({
            role: 'assistant',
            content: accumulatedText,
            ...(toolCalls.length > 0 ? { toolCalls } : {}),
          });
          for (const tc of toolCalls) {
            messages.push({ role: 'tool', content: RECONCILE_UNEXECUTED_TOOL_RESULT, toolCallId: tc.id });
          }
          hasNewTextSinceLastRoll = true;
        }
        accumulatedText = '';
        continue;
      }
      process.off('message', abortListener);
      // 终文兜底按回合类型分流（设计 §6.7 D9）：叫起回合安静收工——无文本无
      // 工具时终文为空串，不产「(空回复)」；普通回合保持既有占位文案
      const finalText = buildFinalText(turnKind === 'wake' ? '' : '(空回复)');
      // 回合收尾 todo 收敛（P0「最后一项永不完成」）：LLM 的 todowrite 是转移
      // 驱动，最后一项的完成动作与终文重合、无下一项触发簿记——终文即交付，
      // in_progress 项由 harness 机械标 completed。收敛 chunk 必须先于 end：
      // message_events 按 seq 重放（后写胜出），实时面板与重载还原都拿到终态。
      // pending 不动（未启动 ≠ 完成）；强停路径（interrupted / error /
      // budget_exhausted / 重复检测截断）不经此块，in_progress 保持原状供断点续跑。
      // sweep 门控（turn reconciliation spec §3.4）：任务宿主回合且任务未关闭时
      // 跳过机械清——「终文即交付」前提在任务未关闭时不成立，机械清会制造
      // 「todo 说完成 / 任务说没完成」的四态割裂（T-060）。任务已关闭（模型在
      // 核对轮调了 complete_task）或非任务回合时行为不变，照旧机械清。
      const reconciled =
        hostOpenTaskId !== undefined
          ? { changed: false, todos: getTodosForSession(streamSessionId) }
          : completeInProgressTodos(streamSessionId);
      if (reconciled.changed) {
        sendStreamChunk({
          type: 'todo_update',
          streamSessionId,
          sessionId: roomId,
          todos: reconciled.todos,
          ...(parentStreamSessionId ? { parentStreamSessionId } : {}),
        });
      }
      // 预算耗尽的收尾统一（设计 2026-11-24 §6.10）：预算扣完后模型已无工具
      // 可用（本轮请求不传 tools），终文不是「做完了」——收尾 B（回执追扣到
      // 0/负后模型机械 stop，回合直接收尾、无续期卡）并入收尾 A（工具前耗尽
      // 出续期卡）：finishReason 统一 budget_exhausted，下游 stream-relay →
      // renderer awaiting_renewal 续期卡走既有链路。恰为 0 同判（模型无工具
      // 可用，收尾不是完成）；Infinity（-1 无限）恒为 stop 不受影响。
      // R21（裁定 f7938c3e）：maxToolCalls=0 是「禁用工具」档而非耗尽——
      // budgetRemaining 恒 0 但全程无追扣（本轮请求本就不传 tools），终文按
      // stop 收尾；若误报 budget_exhausted，选了该档的会话每回合误弹续期卡，
      // 且续期卡「继续任务」会把用户的禁用选择静默覆盖成无限制（-1）。
      sendEndChunk({
        type: 'end',
        streamSessionId,
        finishReason: budgetRemaining <= 0 && maxToolCalls !== 0 ? 'budget_exhausted' : 'stop',
      });
      if (stats) stats.toolCallsUsed = toolCallCount;
      return finalText;
    }

    messages.push({ role: 'assistant', content: accumulatedText, toolCalls });

    // v1.5.6: 每轮 push 后重置累积文本——否则 accumulatedText 跨轮叠加，
    // 后续轮次的 assistant content 会包含之前所有轮的文本。
    // LLM 看到大量重复的自己说过的话 → 模仿 → 无限重复输出。
    // 根因不是上下文长度（1M tokens 17 轮用不到 2%），是文本累积导致 LLM 行为退化。
    accumulatedText = '';

    // v2 dispatch 并行（spec §4）：游标推进三段式。
    //   ① 预检逐位原顺序（重复检测 / 预算耗尽 / task_complete / compact 内联处理）
    //   ② 非 dispatch 工具：原路径串行执行（零行为差异）
    //   ③ 极大连续 dispatch 段：一次 Promise.allSettled 并发（段长 1 行为与原路径逐位一致）
    let ti = 0;
    while (ti < toolCalls.length) {
      const tc = toolCalls[ti]!;
      // 闭合言语行为标记（spec §3.1）：工具游标统一收口点——task_complete /
      // compact / dispatch / 串行工具各执行路径都经此游标，前置标记零路径遗漏
      if (
        !taskClosureInvoked &&
        config.hostTaskId !== undefined &&
        (tc.name === 'complete_task' || tc.name === 'fail_task') &&
        tc.arguments.taskId === config.hostTaskId
      ) {
        taskClosureInvoked = true;
      }
      // v1.5.6: 循环检测——同名 + 同参数连续重复 MAX_DUPLICATE_TOOLS 次强制终止。
      // 防 LLM 上下文爆炸后失忆，每轮重复相同操作（如反复 list_files 同一目录）。
      // bash 后台读取豁免（设计 R13）：真在等的读取（bgId + waitMs>0 + 命令未
      // 结束 + 未到上限 + 上次有进展或确实等过）不进签名窗口——等一条跑几分钟的
      // 后台命令时模型会反复读同一条，照常计数会把回合截断、命令随回合被回收。
      // 键用 ctx.streamSessionId：后台命令表按工具上下文的流 id 归属。
      if (!isExemptBgReadCall(tc.name, tc.arguments, ctx.streamSessionId)) {
        const sig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
        recentToolCallSignatures.push(sig);
        if (recentToolCallSignatures.length > MAX_DUPLICATE_TOOLS) {
          recentToolCallSignatures.shift();
        }
        const dupCount = recentToolCallSignatures.filter((s) => s === sig).length;
        if (dupCount >= MAX_DUPLICATE_TOOLS) {
          process.off('message', abortListener);
          // 循环检测终止 = 失败的回合（设计 2026-12-09 §3.1）：结束信号从 stop 改
          // 走 error 并带说明——界面、看板任务、派发回执沿现成的出错分支收尾，
          // 不再把被强制掐断的一轮当成功。返回文本用 buildFinalText(说明, 说明)：
          // 已积累正文在前、说明在后（此前正文非空时说明会被整个挤掉）。
          const notice = loopGuardNotice(tc.name);
          if (stats) stats.loopTerminated = true;
          sendEndChunk({ type: 'end', streamSessionId, finishReason: 'error', error: notice });
          if (stats) stats.toolCallsUsed = toolCallCount;
          return buildFinalText(notice, notice);
        }
      }

      if (budgetRemaining <= 0) {
        process.off('message', abortListener);
        const finalText = buildFinalText('(工具预算耗尽)');
        sendEndChunk({ type: 'end', streamSessionId, finishReason: 'budget_exhausted' });
        if (stats) stats.toolCallsUsed = toolCallCount;
        return finalText;
      }

      // v1.5.6：task_complete 主动分段——LLM 调此工具时持久化当前累积 text 为一条
      // Matrix 消息，然后重置 accumulatedText 继续下一段。chat loop 不退出。
      // 防止 LLM 单次回复超 PDU 64KB 触发 4 级截断丢 thinking/tool_calls/dispatches。
      // D5 更名（2026-11-19）：reply_segment（原名 task_complete——名字误导 LLM
      // 当「完成任务」用，实测 T-034 副因之一）；旧名保留兼容别名（存量
      // 会话记忆/旧模型提示里仍可能引用）
      if (tc.name === 'reply_segment' || tc.name === 'task_complete') {
        const summary = typeof tc.arguments.summary === 'string' ? tc.arguments.summary : '';
        const nextStep = typeof tc.arguments.nextStep === 'string' ? tc.arguments.nextStep : '';
        segmentCount++;
        if (segmentCount > MAX_TASK_SEGMENTS) {
          // 防无限分段：超过上限时强制结束 chat loop。
          // 溢出段未持久化——summary 作为额外段并入终态全文（不丢）
          process.off('message', abortListener);
          const finalText = buildFinalText('(分段上限)', summary);
          sendEndChunk({ type: 'end', streamSessionId, finishReason: 'stop' });
          if (stats) stats.toolCallsUsed = toolCallCount;
          return finalText;
        }

        // 持久化当前段：summary（如有）优先，否则用 accumulatedText
        const segText = summary || accumulatedText.trim() || '(空段)';
        // P0-1：段全文收集——终态回执重组用
        completedSegments.push(segText);
        // 分段持久化的 session id 加后缀，避免与最终消息冲突
        const segSessionId = `${streamSessionId}#seg${segmentCount}`;
        // 分段行由 segment_boundary chunk 经主进程 routeChunkToBuffer 落 SQLite。
        // A7 fix：通知主进程为这段创建独立的 SQLite message row（segment_of/segment_index）。
        // 主进程 routeChunkToBuffer 据此 INSERT 分段行；后续 events 仍关联父 message。
        sendStreamChunk({
          type: 'segment_boundary',
          streamSessionId,
          segmentIndex: segmentCount,
          segmentBody: segText,
          segmentStreamSessionId: segSessionId,
        });

        // 重置累积，让 LLM 下一轮生成新段
        accumulatedText = '';

        // 推 stream chunk 让 renderer 知道分段了（可选 UI 提示）
        sendStreamChunk({
          type: 'tool_call',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          args: tc.arguments,
        });
        sendStreamChunk({
          type: 'tool_result',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          result: `第 ${segmentCount}/${MAX_TASK_SEGMENTS} 段已持久化。${nextStep ? `继续：${nextStep}` : '请继续输出当前回复的下一段'}`,
          success: true,
        });

        // tool_result 推回 LLM，提示继续。
        // 不补 push assistant(toolCalls)——响应级 push（上方 messages.push({
        // role:'assistant', content, toolCalls })）已含全量 tool_calls；此处再插
        // 一条 assistant 会阻断其 tool 响应序列，DeepSeek 等严格校验 provider
        // 直接 400（2026-11-08 事故，回归锁 runtime-history-toolcalls.test.ts）
        messages.push({
          role: 'tool',
          content: `第 ${segmentCount}/${MAX_TASK_SEGMENTS} 段已发送。${nextStep ? `下一步：${nextStep}` : '请继续输出当前回复的下一段'}`,
          toolCallId: tc.id,
        });
        toolCallCount++;
        budgetRemaining--;
        ti++; continue;
      }

      // 压缩改造（spec §6.1）：compact 工具 harness 化——LLM 只声明动机（可选
      // note），摘要由主进程 CompactionService 结构化链路生成。执行 = 尾部选择
      // （verbatim 保留近几轮 + mandate 锚点保护）→ head 序列化 → IPC 摘要 →
      // messages 替换 + 双态续行。失败 tool result 报错可重试、messages 原样。
      if (tc.name === 'compact') {
        const before = messages.length;
        const note = typeof tc.arguments.note === 'string' ? tc.arguments.note : '';
        // coveredUntil 由 runCompaction 内部按 head 末条已知时刻计算（T5 Important-1）
        const result = await runCompaction();

        sendStreamChunk({
          type: 'tool_call',
          streamSessionId,
          callId: tc.id,
          toolName: 'compact',
          args: tc.arguments,
        });

        // 双态/作用域三态回执文案（沿 turn-mandate spec §5.6 #3）
        const stateMsg = result.ok
          ? result.pendingUser
            ? `仍有 ${pendingUserItems().length} 项用户待办，请继续完成。`
            : result.mandateGated
              ? '无用户待办，请输出总结收尾。'
              : '请基于总结继续当前任务。'
          : '';

        if (result.ok) {
          sendStreamChunk({
            type: 'tool_result',
            streamSessionId,
            callId: tc.id,
            toolName: 'compact',
            result: `上下文已压缩：${before} → 1+尾部 ${result.tailCount} 条。${stateMsg}`,
            success: true,
          });
          // 回填 LLM：恰一条 tool result（旧实现的第二份前进指令消息已删，
          // spec §5.6 #4——指令合并进压缩条尾部指令 + 本条回执）。
          // 不补 push assistant(toolCalls)——响应级 push 已含全量 tool_calls，
          // 穿插第二条 assistant 会被 DeepSeek 等严格校验 provider 拒 400
          // （2026-11-08 事故，回归锁 runtime-history-toolcalls.test.ts）
          messages.push({
            role: 'tool',
            content: `上下文已压缩：${before} → 1+尾部 ${result.tailCount} 条消息。${stateMsg}`,
            toolCallId: tc.id,
          });
        } else {
          // 失败路径（spec §6.1 #5 / §9）：报错可重试，压缩不生效
          sendStreamChunk({
            type: 'tool_result',
            streamSessionId,
            callId: tc.id,
            toolName: 'compact',
            result: `压缩失败：${result.error}，可重试`,
            success: false,
          });
          messages.push({
            role: 'tool',
            content: `压缩失败：${result.error}，可重试。消息历史未改动${note ? `（备注：${note}）` : ''}。`,
            toolCallId: tc.id,
          });
        }
        toolCallCount++;
        budgetRemaining--;
        ti++; continue;
      }

      if (tc.name.startsWith('dispatch:')) {
        // === ③ dispatch 段：向后扫描极大连续 dispatch 段（spec §4.3 截断规则） ===
        // 段内逐位预检（原顺序）：重复检测截断 / 预算截断——被截断的成员不发 tool_call chip
        let segEnd = ti + 1;
        // exitAfterSegment 的三族出口：stop（无）/ budget_exhausted / error（循环检测
        // 终止，设计 2026-12-09 §3.1）——error 在场即循环终止，收尾按失败回合走
        let exitAfterSegment: {
          finishReason: 'stop' | 'budget_exhausted' | 'error';
          error?: string;
          fallbackText: string;
        } | null = null;
        while (segEnd < toolCalls.length && toolCalls[segEnd]!.name.startsWith('dispatch:')) {
          const next = toolCalls[segEnd]!;
          // 重复检测同串行路径（规则同源）：dispatch 段只会有 dispatch: 调用，
          // 豁免判定恒 false——包一层是为将来两处判定不漂移
          if (!isExemptBgReadCall(next.name, next.arguments, ctx.streamSessionId)) {
            const nextSig = `${next.name}:${JSON.stringify(next.arguments)}`;
            recentToolCallSignatures.push(nextSig);
            if (recentToolCallSignatures.length > MAX_DUPLICATE_TOOLS) {
              recentToolCallSignatures.shift();
            }
            const nextDup = recentToolCallSignatures.filter((s) => s === nextSig).length;
            if (nextDup >= MAX_DUPLICATE_TOOLS) {
              const notice = loopGuardNotice(next.name);
              exitAfterSegment = { finishReason: 'error', error: notice, fallbackText: notice };
              break;
            }
          }
          // 纳入本成员后段长 = segEnd - ti + 1，须 ≤ 剩余预算；否则截断（§4.3）
          if (budgetRemaining !== Infinity && budgetRemaining < segEnd - ti + 1) {
            exitAfterSegment = { finishReason: 'budget_exhausted', fallbackText: '(工具预算耗尽)' };
            break;
          }
          segEnd++;
        }

        const seg = toolCalls.slice(ti, segEnd);
        // 段开始一次性预扣 K（spec §5.2）；子链回执的工具数追扣由回执注入
        // drain 统一承载（设计 2026-11-26 §6.8——派发不等待后回执不再回工具
        // 结果，逐成员的 dispatchInfos 计数管线随之退役）
        if (budgetRemaining !== Infinity) {
          budgetRemaining -= seg.length;
        }

        // 并发执行（§4.1）：execDispatchCall 同步段先发全部 K 个 tool_call chip（派出即返回）
        const settled = await Promise.allSettled(
          seg.map((member) => execDispatchCall(member)),
        );

        // 中断（§6.1）：任一成员 AbortError / 信号已触发 → 统一中断退出，不回填 tool result
        // （与原串行 catch 分支语义一致，防「中断-重试」死循环）
        if (abortController.signal.aborted || settled.some((r) => r.status === 'rejected')) {
          process.off('message', abortListener);
          flushPendingToolResults();
          const finalText = buildFinalText('(中断)');
          sendEndChunk({ type: 'end', streamSessionId, finishReason: 'interrupted' });
          if (stats) {
            stats.toolCallsUsed = toolCallCount;
            stats.aborted = true;
          }
          return finalText;
        }

        // 消息回填（§4.2）：按原 toolCalls 顺序（协议要求与 assistant.toolCalls 的 id 一一对应，
        // 不按完成顺序）
        for (let idx = 0; idx < seg.length; idx++) {
          const r = settled[idx] as PromiseFulfilledResult<string>;
          messages.push({ role: 'tool', content: r.value, toolCallId: seg[idx]!.id });
          toolCallCount++;
        }

        // 段内截断（§4.3）：已执行成员的回执已发，按截断原因退出。
        // 循环检测终止（error 在场）= 失败的回合（设计 2026-12-09 §3.1）：结束信号
        // 带说明、回合打标记、终文把说明并进正文；预算截断那一支逐字不变。
        if (exitAfterSegment) {
          process.off('message', abortListener);
          const finalText = exitAfterSegment.error
            ? buildFinalText(exitAfterSegment.fallbackText, exitAfterSegment.fallbackText)
            : buildFinalText(exitAfterSegment.fallbackText);
          sendEndChunk({
            type: 'end',
            streamSessionId,
            finishReason: exitAfterSegment.finishReason,
            ...(exitAfterSegment.error ? { error: exitAfterSegment.error } : {}),
          });
          if (stats) {
            stats.toolCallsUsed = toolCallCount;
            if (exitAfterSegment.error) stats.loopTerminated = true;
          }
          return finalText;
        }

        ti = segEnd;
        continue;
      }

      // === ② 非 dispatch 工具：原路径串行执行（v2 并行仅作用于连续 dispatch 段） ===
      sendStreamChunk({
        type: 'tool_call',
        streamSessionId,
        callId: tc.id,
        toolName: tc.name,
        args: tc.arguments,
      });
      pendingToolResults.set(tc.id, { toolName: tc.name, isDispatch: false });

      let result: string;
      try {
        // 2026-11-19 abort-tool-inflight：race 兜底——不依赖工具自身监听
        // signal（grep 等未接 signal 的工具在 abort 后照跑到自然返回）
        result = await raceToolWithAbort(
          executeTool(tc, ctx, config, undefined, streamSessionId, roomId),
          abortController.signal,
        );
        pendingToolResults.delete(tc.id);
        sendStreamChunk({
          type: 'tool_result',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          result,
          success: true,
        });
      } catch (err) {
        // v1.5.2: 工具因 abort 失败立即跳出整个 chat loop，不推 tool_result 给 LLM
        // （否则 LLM 看到失败结果后重试，形成「中断-重试-中断」死循环）
        if ((err as Error).name === 'AbortError' || abortController.signal.aborted) {
          process.off('message', abortListener);
          flushPendingToolResults();
          const finalText = buildFinalText('(中断)');
          sendEndChunk({ type: 'end', streamSessionId, finishReason: 'interrupted' });
          if (stats) {
            stats.toolCallsUsed = toolCallCount;
            stats.aborted = true;
          }
          return finalText;
        }

        pendingToolResults.delete(tc.id);
        // P2 修复：McpToolError 文本即服务端语义文案（含错误码），原样回填——
        // 加「工具执行失败:」前缀会破坏模型对错误码/重试提示的解析
        result = toolFailureText(err);
        sendStreamChunk({
          type: 'tool_result',
          streamSessionId,
          callId: tc.id,
          toolName: tc.name,
          result,
          success: false,
        });
      }

      toolCallCount++;
      budgetRemaining--;
      messages.push({ role: 'tool', content: result, toolCallId: tc.id });
      ti++;
    }
  }
}

/**
 * task-driven 模式入口——接收主进程通过 task-config IPC 注入的 TaskConfig，
 * 构造 chat loop 上下文，调用 runChatLoop 跑完整 LLM + 工具循环，结束后回执
 * （dispatch 任务）+ 通知主进程 + 退出 runtime 子进程。
 *
 * 要点：
 *   - 输入源：TaskConfig IPC（用户消息经 RouterService，dispatch 经 routeDispatch）
 *   - 出站：dispatch/task_reply 经内部事件桥；最终消息由 chunk 路径落 SQLite
 *   - streamSessionId：由 AgentRunner 预分配（cfg.streamSessionId），不再 randomUUID
 *   - 任务关联：cfg.taskId 注入 RuntimeConfig.currentTaskId → MemoryProvider.getTaskContext 拉 task 上下文
 *   - dispatch 嵌套：cfg.dispatchContext 设置时把 tool_stream_session_id 作为 parentStreamSessionId 传入
 *   - 生命周期（spec §4.1 任务期常驻）：单 task 完成后不退出——发 task-end 后
 *     回到 task-config 消息等待（standby），下一回合零冷启动续跑；退出路径仅
 *     shutdown IPC / 致命错误（exit 1）/ standby 段 15min 无消息自杀兜底
 *     （活跃回合解除巡检——评审 Important）
 *
 * 主进程 → runtime IPC 契约：
 *   - 入：{ type: 'task-config', ... }；{ type: 'task-reply', reply } 通道保留
 *     但生产无发送方（dispatch 派出即返回不等待回执、旧直推 notifyTaskReply
 *     已退役——生产回执走内部事件桥 → 主进程投递队列），现仅测试触达
 *   - 出：{ type: 'task-end', streamSessionId, taskId }（task 完成或 abort 后发）
 *   - 出：dispatch / task_reply / abort_dispatch 内部事件（momo-internal-event 信封）
 *   - chunk 流：sendStreamChunk（start/thinking/text/tool_call/tool_result/todo_update/segment_boundary/message_roll/steer/end）
 *
 * 错误处理：try/catch 包裹 runChatLoop，失败时发 end(error) chunk + task-end IPC + exit(1)。
 * 不重试——上层 RouterService / AgentRunner 可在 task-end 后决定是否重新派发。
 */

/**
 * I3 修复：发送 task-end IPC 后等 IPC channel flush 再 exit，避免 exit 抢先丢弃消息。
 *
 * process.send 是异步 IPC 写——紧接 process.exit 可能导致 task-end 未 flush 就退出。
 * Node.js 的 process.send 支持回调（flushed 后触发），故：
 *   1. process.send(msg, callback) → callback 内 exit
 *   2. 2 秒兜底超时防 callback 永不触发（极端情况如 IPC channel 已断）
 *   3. process.send 不存在（非 fork 模式）时直接 exit
 *
 * spec §4.1 常驻化后仅剩 shutdown / 致命错误路径调用（成功路径改走
 * sendTaskEndFlushed——回合结束不退出，子进程 standby 等下一 task-config）。
 */
function sendTaskEndAndExit(msg: Record<string, unknown>, exitCode: number): void {
  // 必须以 process.send(...) 方法调用形式发送：Node 内部实现读取 this.connected，
  // 解构后裸调用（const send = process.send; send(...)）在严格模式下 this=undefined，
  // 抛 "Cannot read properties of undefined (reading 'connected')" 令错误路径整体崩溃
  // （2.0.0 主机验收 P0：LLM 请求失败 → 错误处理崩溃 → agent 永不回复）。
  // 哨兵门：宿主/测试进程不发也不退出（MOMO_RUNTIME_CHILD 见 spawnForAgent）
  if (process.env.MOMO_RUNTIME_CHILD !== '1') {
    return;
  }
  if (!process.send) {
    process.exit(exitCode);
    return;
  }
  const forceTimer = setTimeout(() => process.exit(exitCode), 2000);
  process.send(msg, () => {
    clearTimeout(forceTimer);
    process.exit(exitCode);
  });
}

/**
 * task-end IPC 发送（flush 语义但不退出——spec §4.1 常驻 standby）：
 * 与 sendTaskEndAndExit 同款「以方法调用形式发送」纪律（this 绑定，P0 教训）。
 * 回合结束后子进程回到消息等待（fork 的 IPC channel 引用持有事件循环），
 * 进程存活本身保证写队列冲刷——I3 的「exit 抢先丢消息」竞态随 exit 一并
 * 消失，无需 2s 兜底等待，也不阻塞回合返回。回调仅吞异步写失败（通道
 * 半关——父进程已死/已 kill 时本进程由 standby 自杀兜底收尾）。
 * 注：standby 看门狗重装已统一收口到 runTaskChatLoop 的 finally 归零边沿
 * （spec §5.4 并发引用计数），此处不再无条件 arm()。
 */
function sendTaskEndFlushed(msg: Record<string, unknown>): void {
  // 哨兵门：宿主/测试进程不发（MOMO_RUNTIME_CHILD 见 spawnForAgent）
  if (process.env.MOMO_RUNTIME_CHILD !== '1') {
    return;
  }
  if (!process.send) {
    return;
  }
  process.send(msg, (err) => {
    if (err !== null) {
      process.stderr.write(`task-end IPC 写失败（standby 等待自杀兜底）: ${err.message}\n`);
    }
  });
}

/**
 * 子进程侧沙箱探测（单飞）：主进程 boot 的 reprobeSandbox 与本进程的模块级
 * 单例不在同一地址空间，而 bash 工具的 resolveShellSpawn 在本进程消费
 * getSandboxState()——不本地探测则恒 null，strict 模式误拦「沙箱未探测」
 * （macOS 主机验收实测暴露；探测失败仅影响 bash 可用性，与主进程降级语义一致）。
 */
let sandboxProbePromise: Promise<void> | null = null;
/**
 * @param snapshot 主进程下发的探测快照（win32）——有则直接填充本地单例，零 spawn。
 *   见 runtime-spawner.spawnForAgent 注释：Windows 上子进程自探 PowerShell 每次
 *   boot 白等 ~9-11s（Electron 进程冷启动 pwsh 尤其慢）。
 */
function ensureSandboxProbed(snapshot?: SandboxProbeSnapshot): Promise<void> {
  if (snapshot) {
    hydrateSandboxProbeFromParent(snapshot);
    sandboxProbePromise ??= Promise.resolve();
    return sandboxProbePromise;
  }
  sandboxProbePromise ??= reprobeSandbox()
    .then(() => undefined)
    .catch((err: unknown) => {
      process.stderr.write(`OS 沙箱探测失败（仅影响 bash 可用性）: ${(err as Error).message}\n`);
    });
  return sandboxProbePromise;
}

/** 测试钩子：重置探测单飞（__setSandboxStateForTest 配套——同进程多用例各自从零起） */
export function __resetSandboxProbeForTest(): void {
  sandboxProbePromise = null;
}

/**
 * 子进程 browser 工具 IPC 桥接线（once-guard 单飞）：initBrowserTools 只在主进程
 * boot 调用过，而本进程的 BrowserTools 模块态恒未初始化（BrowserManager 持
 * WebContentsView 只能活在主进程）——以 IPC 代理端口注入后，12 个浏览器工具
 * 的调用经 process.send 往返主进程 op-router 分发到真实编排面。
 */
let browserBridgeDone = false;
function ensureBrowserToolsBridged(): void {
  if (browserBridgeDone) return;
  browserBridgeDone = true;
  const bridge = createBrowserToolsIpcBridge();
  initBrowserTools(bridge.policy, bridge.manager);
}

/** 测试钩子：重置桥接线单飞（__resetBrowserToolsForTest 配套——同进程多用例各自从零起） */
export function __resetBrowserBridgeForTest(): void {
  browserBridgeDone = false;
}

/**
 * v2.9 事件驱动 dispatch：dispatch 任务心跳上报器（runTaskChatLoop 消费）。
 *
 * 60s 周期 in_progress task_reply（HEARTBEAT_INTERVAL_MS 与主进程 DispatchRegistry
 * 死亡检测共享同一数值源）。主进程据 lastHeartbeatAt 判活：静默超
 * HEARTBEAT_DEAD_THRESHOLD_MS 判无响应，经统一回传路径 settle failed（PM 侧
 * 同步等待立即 reject，替代盲等 9 分钟）。
 *
 * 首拍立即发送——注册即证明子 agent 已启动，消除「派发后排队/首 LLM 调用慢」
 * 期间的死亡误判窗口。timer unref：不阻塞进程自然退出。
 *
 * @returns 停止函数（终态回执发送前必须调用——防迟拍 in_progress 翻活已 settle 的链）
 */
export function startDispatchHeartbeat(
  roomId: string,
  config: RuntimeConfig,
  dispatchContext: NonNullable<TaskConfig['dispatchContext']>,
  stats: { toolCallsUsed: number },
  maxToolCalls: number | undefined,
): () => void {
  const emitHeartbeat = (): void => {
    sendTaskReplyEvent(roomId, config.agentUserId, {
      body: `子任务运行中（已用 ${stats.toolCallsUsed} 次工具调用）`,
      task_id: dispatchContext.task_id,
      status: 'in_progress',
      ...(typeof maxToolCalls === 'number' && maxToolCalls > 0
        ? { progress_pct: Math.min(99, Math.floor((stats.toolCallsUsed / maxToolCalls) * 100)) }
        : {}),
      tool_calls_used: stats.toolCallsUsed,
      reply_to: dispatchContext.fromAssignmentId,
    });
  };
  emitHeartbeat();
  const timer = setInterval(emitHeartbeat, HEARTBEAT_INTERVAL_MS);
  timer.unref();
  return (): void => clearInterval(timer);
}

/** P0-2（结果完整性，spec 2026-09-24 §6）：dispatch 回执落盘阈值（字节）——超过则全文写盘、body 换引用 */
export const DISPATCH_BODY_SPILL_THRESHOLD_BYTES = 8 * 1024;
/** 落盘引用里的头部摘录长度（字符） */
const SPILL_EXCERPT_CHARS = 1500;

/**
 * P0-2：dispatch 终态回执超长落盘 + 摘要引用回传。
 *
 * 全文写入 `<workspaceDir>/.momo-scratch/dispatch/<chainId>.md`（scratch 约定
 * 目录 + workspace 沙箱内——PM 的 read_file 可直接 offset/limit 分页读取），
 * body 替换为「落盘说明 + 头部摘录 + 相对路径」。生产点在子进程发送 task_reply
 * 前（单点收口——同步等待、v2.9 注入送达两种消费路径拿到同一形态）。
 *
 * 写盘失败降级返回原文（回执绝不因落盘失败而丢失）。阈值内原样返回（零开销）。
 */
export function spillDispatchBodyIfNeeded(
  body: string,
  chainTaskId: string,
  workspaceDir: string,
): string {
  const totalBytes = Buffer.byteLength(body, 'utf8');
  if (totalBytes <= DISPATCH_BODY_SPILL_THRESHOLD_BYTES) return body;
  // B3（安全 review）：taskId 来自 dispatch 事件 content（子进程自报字段）——
  // 非法形状（路径穿越字符 / 超长）不得进入文件名，fallback 随机名（原文仍完整落盘）
  const SAFE_CHAIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const fileStem = SAFE_CHAIN_ID_RE.test(chainTaskId) ? chainTaskId : `unsafe-${randomUUID()}`;
  const relPath = `.momo-scratch/dispatch/${fileStem}.md`;
  try {
    const absDir = path.join(workspaceDir, '.momo-scratch', 'dispatch');
    fs.mkdirSync(absDir, { recursive: true });
    fs.writeFileSync(path.join(absDir, `${fileStem}.md`), body, 'utf8');
  } catch (err) {
    process.stderr.write(
      `[dispatch] 回执落盘失败（回传原文）: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return body;
  }
  const excerpt = body.slice(0, SPILL_EXCERPT_CHARS);
  return (
    `【结果过长已落盘】全文 ${body.length} 字符（约 ${Math.round(totalBytes / 1024)}KB），已写入 ${relPath}（可用 read_file 的 offset/limit 分页读取）。\n` +
    `--- 头部摘录（前 ${SPILL_EXCERPT_CHARS} 字符）---\n${excerpt}\n--- 摘要结束 ---\n` +
    `需要完整内容时读取 ${relPath}。`
  );
}

/**
 * TaskConfig → ImageTurnPayload 组装（多模态 Task 8）。
 * 宽进归一：旧线协议 context 可能缺 images/droppedImages 字段（?? 空数组）；
 * 全空且无 visionHint → undefined（runChatLoop 缺省参 = 无图消息字节零变化）。
 */
function buildImageTurnPayload(cfg: TaskConfig): ImageTurnPayload | undefined {
  const images = cfg.context?.images ?? [];
  const droppedImages = cfg.context?.droppedImages ?? [];
  if (images.length === 0 && droppedImages.length === 0 && !cfg.visionHint) return undefined;
  return {
    images,
    droppedImages,
    ...(cfg.visionHint ? { visionHint: cfg.visionHint } : {}),
  };
}

/**
 * P1 Task 8（设计 2026-11-24 §6.7）：新回合周期语境应用——task-config 携带的
 * cycleCtx 在**首次 LLM 请求前**消费（runTaskChatLoop 回合入口调用；调用点早
 * 于 runChatLoop——LLM 请求全部发生在其内部）：
 *   1) applyCycleContext：周期语境 + 链集快照入子进程会话表（本回合 dispatch
 *      的等待注册即刻免 stage 超时 / wait_chains 的链集准入判定数据源）
 *   2) cacheReplayReceipts：非在途链回执灌入缓存（wait_chains 命中即返，已出
 *      结果的链绝不空等）
 * executionSessionId 空串（旧 task-config / WarmPool 预 spawn 占位）→ no-op
 * 不抛。缺 cycleCtx 时（AL-R41，终审修复波）：顶层回合（taskId === null）
 * 清掉本会话的全部本地在途标记——会话没有未闭合周期，不可能有合法在途链;
 * 子任务派发回合（taskId 非空）no-op。幂等：applyCycleContext 同值 no-op、
 * 缓存同 taskId 重写即覆盖（与主进程 cycle-context IPC 通知互通——先到的
 * 通知先立语境，重放的链集快照按锚点行幂等替换）。
 */
export function applyCycleCtxFromTaskConfig(cfg: TaskConfig): void {
  const { cycleCtx, executionSessionId, taskId } = cfg;
  if (executionSessionId === '') return;
  if (cycleCtx === undefined) {
    // 终审 N1（修复波）：无 cycleCtx 的顶层回合（taskId=null）启动 = 该会话
    // 没有未闭合周期——不可能有合法在途链，整会话清除本地在途标记。会话
    // 停止（D14 不落回执、不投递）后被停链的标记没有常规清除点可达（drain
    // 碰不到、重放仅当周期未闭合），不清则常驻运行时回收前对被停链的追问
    // 一律被「上一轮仍在进行中」拒绝。子任务派发回合（taskId 非空）的在途
    // 链不属于顶层会话语境，不清。
    if (taskId === null) clearLocalInFlightOfSession(executionSessionId);
    return;
  }
  applyCycleContext(executionSessionId, cycleCtx.cycleNo, cycleCtx.taskIds);
  cacheReplayReceipts(cycleCtx.receipts);
}

export async function runTaskChatLoop(
  cfg: TaskConfig,
  config: RuntimeConfig,
  ctx: RuntimeContext,
): Promise<void> {
  // 评审 Important + 2026-12-14 并发引用计数（spec §5.4）：回合入口递增计数并
  // 解除 standby 自杀兜底——活跃回合零入站 IPC ≠ 空闲（长 bash / 长 LLM 回合），
  // wall-clock 阈值不得中途击杀健康回合；所有并发活跃回合退出、finally 计数
  // 归零边沿才重新武装。
  activeTaskTurnCount += 1;
  activeStandbyWatchdog?.disarm();
  try {
    await ensureSandboxProbed();
    ensureBrowserToolsBridged();
    const { taskId, hostTaskId, executionSessionId: roomId, body, streamSessionId, dispatchContext, resume, historyPrefix, context, turnKind } = cfg;

    // P1 Task 8（设计 §6.7）：新回合周期语境应用——必须在首次 LLM 请求前
    //（runChatLoop 内部发起全部 LLM 请求）：周期语境表先立，本回合 dispatch 的
    // 等待注册即刻免 stage 超时；非在途链回执先入缓存，wait_chains 命中即返。
    // 无 cycleCtx：顶层回合清本会话的在途标记（AL-R41），子任务派发回合 no-op。
    // 接线锁：
    // tests/agent/cycle-turn-start.test.ts「runTaskChatLoop 接线锁」两用例——
    // 应用点晚于首次 LLM 请求则红。
    applyCycleCtxFromTaskConfig(cfg);

    // 2026-12-09 mcp-session-recovery ·乙（设计 R9 / R10 / R12 / R16 / R17）：回合起点
    // 补做启动时失败的 MCP 工具发现——恢复出来的工具并入启动时的 config / ctx。
    // 必须早于下方 taskConfig / runCtx 的浅拷贝，本回合才用得上；接线锁：
    // tests/agent/mcp-turn-start-refresh.test.ts「B7」——晚于浅拷贝则红。
    // 等待期间装停止闩（R16）：这段等待最长 30 秒（服务器挂起不响应），而处理
    // abort 的监听器在 runChatLoop 内部才注册——不装闩，等待期间点停止的消息会
    // 丢、落到主进程 5 秒强杀，常驻进程上并发的其它回合一起被杀。闩命中即打断
    // 等待，信号随后经 runChatLoop 第 7 参走既有「已中断」路径；等待结束摘闩。
    const abortLatch = createTurnAbortLatch(streamSessionId);
    try {
      await refreshFailedMcpDiscovery(config, ctx, abortLatch.signal);
    } finally {
      abortLatch.detach();
    }

    // 会话临时模型（spec 2026-12-15-member-session-model-override §6.2）：主进程按轮下发的
    // model 块整块并入本轮配置——模型不是绑在子进程上的：runChatLoop 每轮用该轮 config
    // 新建 LLM 客户端、自动压缩阈值读该轮 config.contextWindow，所以同一个常驻进程并发
    // 服务多个会话互不串扰。必须早于下方 taskConfig 的浅拷贝（本回合才用得上）。
    // 接收侧不抛错（D20）：本函数跑在 task-config 监听里，监听里的异常会 process.exit(1)、
    // 连带杀掉同进程其它会话的在跑回合——形状守卫（parseTurnModelOverride）失败即整块
    // 忽略、回落 AGENT_CONFIG 的模型、stderr 一行告警，回合照常进行；不做部分采用。
    // 告警不写块的内容（llmApiKey 在里面）。
    const turnModel = parseTurnModelOverride(cfg.model);
    if (cfg.model !== undefined && turnModel === null) {
      process.stderr.write(
        '[会话临时模型] task-config 的 model 块形状不合法（缺字段或类型错），已整块忽略，本回合回落 AGENT_CONFIG 的模型\n',
      );
    }

    // 1. 构造 task-driven 专用的 RuntimeConfig：
    //    - currentTaskId：taskId 非空时设置（runChatLoop 据此向 MemoryProvider 拉 task 上下文注入 system prompt）
    //    - hostTaskId：kickoff 委派回合的宿主任务标记（turn reconciliation spec
    //      §6——与 currentTaskId 语义分立见 runtime-config 字段注释），收尾对账
    //      门禁与 sweep 门控的唯一任务开态数据源
    //    - chainTaskId：dispatchContext 设置时织入链 ID（Task 5 链路打标——start chunk 据此
    //      把 dispatch 链 ID 落到该流全部消息行的 task_id；与 currentTaskId 语义分立，见
    //      runtime-config 字段注释）
    //    - maxToolCalls：一律 cfg.maxToolCalls（主进程按 executionSessionId 解析的
    //      会话/全局预算，v2.2 接线；2026-11-22 起子任务预算跟随用户预设，不再被
    //      dispatchContext.tool_budget 覆盖——该字段废弃仅兼容），缺省时沿用
    //      config（AGENT_CONFIG 默认）
    //    - 十个模型字段：会话临时模型在场时压过 AGENT_CONFIG 快照（modelName / 端点 /
    //      平台 / 密钥 / 思维配置 / 窗口 / 输出上限 / 输出上限参数名 / 流空闲超时 / vision）
    const taskConfig: RuntimeConfig = {
      ...config,
      ...(turnModel ?? {}),
      ...(taskId ? { currentTaskId: taskId } : {}),
      ...(hostTaskId ? { hostTaskId } : {}),
      ...(dispatchContext ? { chainTaskId: dispatchContext.task_id } : {}),
      ...(dispatchContext?.adjudicationClosed === true ? { adjudicationClosed: true } : {}),
      ...(cfg.maxToolCalls !== undefined ? { maxToolCalls: cfg.maxToolCalls } : {}),
      // 多模态能力每消息覆盖（2026-09-26 P0）：主进程现解析值压过 AGENT_CONFIG
      // 快照——用户改「视觉输入」开关/模型目录后下一条消息即生效（v2.2 教义）。
      // 排在 model 块之后：同在时每消息现解析的 vision 专字段优先
      ...(cfg.vision !== undefined ? { vision: cfg.vision } : {}),
    };

    // 2. parentStreamSessionId：dispatchContext 设置时为 PM 的 streamSessionId，
    //    用于 renderer 把子 agent 流嵌套渲染到 PM 气泡内对应 dispatch chip 下方；
    //    sub-agent 自身用 cfg.streamSessionId（两者解耦）。
    const parentStreamSessionId = dispatchContext?.tool_stream_session_id;

    // 3. per-run ctx 变体（v2.5 终审 C1）：boot ctx 的 streamSessionId/roomId 是
    //    WarmPool 预 spawn 期占位空串（真实值经 task-config IPC 后置注入）——不回写
    //    则 doExecuteTool 组装的 toolCtx 恒空串，账本 streamSessionId/session_id 记
    //    空值，chip 查询永不命中。只织入变体不改 boot ctx；runChatLoop 对
    //    ctx.abortSignal 的赋值落在本变体上，与工具链共享同对象，中断语义不变。
    //    P2 裁决协议（spec §5.2）：dispatch 场景注入 signalAdjudication——工具
    //    request_adjudication 经它置位回合局部 state（roundAdjudication），回合
    //    收尾据此把 task_reply 翻成 needs_input。非 dispatch 场景不注入（工具
    //    侧据此人话报错引导 request_human，见 task-tools gating）。
    //    失败回执信号（设计稿 D12）：同形态注入 signalTaskFailure——工具 fail_task
    //    经它置位 roundTaskFailed，回合收尾据此把 task_reply 判为 failed（此前
    //    该路径回执错报 completed）。非 dispatch 场景不注入（fail_task 落账
    //    不受影响）。
    let roundAdjudication: AdjudicationSignalPayload | null = null;
    let roundTaskFailed = false;
    const runCtx: RuntimeContext = {
      ...ctx,
      streamSessionId,
      roomId,
      ...(dispatchContext
        ? {
            // 裁决通道已关闭的回合（配额续跑轮）不注入 signalAdjudication：注入了，
            // request_adjudication 就会把链落成 needs_input / waiting_human，而队长侧的
            // 链早已落定、不会被叫起——链静默挂起（执行体对幻觉调用给人话说明）
            ...(dispatchContext.adjudicationClosed === true
              ? {}
              : {
                  signalAdjudication: (payload: AdjudicationSignalPayload): void => {
                    roundAdjudication = payload;
                  },
                }),
            signalTaskFailure: (): void => {
              roundTaskFailed = true;
            },
          }
        : {}),
    };

    // 4. 跑 chat loop——runChatLoop 内部完成 system prompt 构造 / MemoryProvider 拉 / 工具循环 / abort 处理。
    //    stats 用于在 task-end IPC 里上报工具调用次数。
    const stats: RunChatLoopStats = { toolCallsUsed: 0 };

    // v2.9 事件驱动 dispatch：dispatch 任务心跳上报（emitDispatchHeartbeat 首拍
    // 立即发送 + 60s 周期；终态回执前停止——见 runChatLoop 返回后清理）
    const stopHeartbeat = dispatchContext
      ? startDispatchHeartbeat(roomId, config, dispatchContext, stats, taskConfig.maxToolCalls)
      : undefined;

    try {
      const finalText = await runChatLoop(
        roomId,
        // v2.11 输入框上下文（spec 2026-09-16 §5.5）：context 包装进本轮用户正文
        //（一次性注入——DB body 保持原文，后续轮次会话重建不含 skill/文件展开，token 经济）
        renderTurnBody(body, context),
        taskConfig,
        runCtx,
        stats,
        parentStreamSessionId,
        // R16：等待期间已收到的停止——信号已中止时 runChatLoop 走既有「已中断」
        // 路径；未中止时这个信号永不触发（闩已摘），回合进行中行为与现在逐字相同
        abortLatch.signal,
        streamSessionId, // AgentRunner 预分配的 streamSessionId，覆盖 randomUUID
        // v2.6.0 断点续跑（plan Task 4/Task 5 第 9 参接线）：resume 载荷
        // 经 cfg.resume 解构透传到 runChatLoop.resumeTurn；runChatLoop 据此接续
        // messages / 续扣预算 / 重放 steers。缺省 undefined 时既有行为零改动
        // （spec §5.4 「最小侵入，不动既有 11 个调用点」）。
        // 消费侧接线锁：tests/agent/runtime-task-driven.test.ts「v2.6.0 接线锁」
        // 用例——摘掉本解构/传参该锁必红（resume 静默丢失不报错）。
        resume,
        // v2.8.0 Orchestration 元语（Task 2）：followup 续聊前缀经 cfg.historyPrefix
        // 透传到 runChatLoop 第 10 参（与 resume 互斥由派发侧保证，runChatLoop 内
        // 防御兜底）。接线锁：tests/agent/runtime-history-prefix.test.ts「接线锁」
        // 用例——摘掉本解构/传参该锁必红（前缀静默丢失不报错）。
        historyPrefix,
        // 多模态（Task 8，spec 2026-09-26 §7/§8）：当前轮图片载荷。宽进归一——
        // 旧线协议载荷可能缺 images/droppedImages 字段，?? 空数组兜底；全空且无
        // visionHint 时传 undefined（无图消息零变化）。
        buildImageTurnPayload(cfg),
        // 叫起回合标记（设计 2026-11-26 §6.7）：cfg.turnKind 透传——wake 回合
        // 安静收工（终文空串兜底）+ 历史重建带最新回执行（不剔时序末位用户轮）。
        // 缺省 undefined = 普通回合，既有行为零变化。
        turnKind,
      );
      // 心跳先停再发终态回执——防终态 reply 后 timer 再发 in_progress 翻活主进程链
      stopHeartbeat?.();
      // dispatch 任务完成 → 经内部事件桥回 task_reply（reply_to 精确路由回队长
      // 会话；RouterService routeTaskReply → 注册表翻转 + 投递队列统一送达：忙
      // 注入 / 闲叫起 + 回合启动重放。旧「notifyTaskReply 直推 → PM 子进程
      // handleTaskReply resolve dispatch」链路已退役）
      if (dispatchContext) {
        // P2 裁决协议（spec §5.2）：回合内 request_adjudication 置位 → 回合以
        // needs_input 收尾，body 换装 adjudication 载荷（主进程侧队长路由分流
        // 在后续任务接线）。
        // 失败回执（设计稿 D12）：回合内调过 fail_task → 回执按 failed 投递——
        // fail_task 是子 agent 的失败通道（任务行与 run 已落 failed），此前终文
        // 非空时回执错报 completed。判定序收敛到 dispatch-reply-status 单点
        // 纯函数（判定表整体单测锁定）：adjudication 之后依次 failed/aborted/
        // terminated → failed（含 minor-6 的 abort → failed 语义与 2026-12-09 的
        // 循环检测终止 → failed 语义）、finalText → completed、空终文兜底 failed。
        // stats.aborted / stats.loopTerminated 为可选 boolean，`=== true` 归一
        //（undefined → 未命中，语义同旧三元的 falsy 分支）。
        const replyStatus = resolveDispatchReplyStatus({
          adjudication: roundAdjudication !== null,
          failed: roundTaskFailed,
          aborted: stats.aborted === true,
          terminated: stats.loopTerminated === true,
          hasFinalText: finalText.length > 0,
        });
        const replyBody = roundAdjudication
          ? JSON.stringify({ adjudication: roundAdjudication })
          : spillDispatchBodyIfNeeded(finalText, dispatchContext.task_id, config.workspaceDir);
        const reply = buildTaskReply({
          // P0-2：超长回执落盘 + 摘要引用（单点收口——同步等待 / v2.9
          // 注入送达两种消费路径拿到同一形态）
          body: replyBody,
          taskId: dispatchContext.task_id,
          status: replyStatus,
          toolCallsUsed: stats.toolCallsUsed,
          // R3：本轮 provider 真实 token 用量随终态回执上报（无 usage 时字段缺席）
          ...(stats.usageTotal ? { usageTotal: stats.usageTotal } : {}),
          replyTo: dispatchContext.fromAssignmentId,
        });
        sendTaskReplyEvent(roomId, config.agentUserId, { ...reply.content });
      }
    } catch (err) {
      // 心跳与终态失败回执同纪律——先停再发
      stopHeartbeat?.();
      // runChatLoop 抛错：仅当本轮未发过 end 时补一条 end(error)（minor-7 防重），
      // 再 task-end + exit(1)。runChatLoop 的内部 try/catch 在大多数错误路径
      // 已 sendEndChunk(error) 后才 throw（endChunkSent=true）；某些早期抛错
      // （如 memory provider 取数失败）未经此处理则兜底发 end。
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`runTaskChatLoop 异常: ${msg}\n`);
      if (!stats.endChunkSent) {
        sendStreamChunk({
          type: 'end',
          streamSessionId,
          finishReason: 'error',
          error: msg,
        });
      }
      // dispatch 任务失败也要回执（status=failed）——否则 PM 的 dispatch promise
      // 挂到渐进式超时才 reject，主子调度不可用
      if (dispatchContext) {
        const reply = buildTaskReply({
          body: msg,
          taskId: dispatchContext.task_id,
          status: 'failed',
          toolCallsUsed: stats.toolCallsUsed,
          // R3：失败回执同样上报已发生消耗（主进程 failed 终态照常累积写）
          ...(stats.usageTotal ? { usageTotal: stats.usageTotal } : {}),
          replyTo: dispatchContext.fromAssignmentId,
        });
        sendTaskReplyEvent(roomId, config.agentUserId, { ...reply.content });
      }
      sendTaskEndAndExit(
        {
          type: 'task-end',
          streamSessionId,
          taskId,
          error: msg,
          ...(stats.usageTotal ? { usageTotal: stats.usageTotal } : {}),
        },
        1,
      );
      return;
    }

    // spec §4.1 常驻 standby：成功回合只发 task-end 不退出——回到 task-config
    // 消息等待（监听器常驻注册，天然支持多回合）；进程存活保证 flush。退出留给
    // shutdown IPC / 致命错误（exit 1）/ 15min 自杀兜底三条路径。
    sendTaskEndFlushed(
      {
        type: 'task-end',
        streamSessionId,
        taskId,
        toolCallsUsed: stats.toolCallsUsed,
        ...(stats.usageTotal ? { usageTotal: stats.usageTotal } : {}),
      },
    );
  } finally {
    // 仅在最后一个活跃回合退出、引用计数归零时重新武装 standby 看门狗（spec §5.4）
    activeTaskTurnCount = Math.max(0, activeTaskTurnCount - 1);
    if (activeTaskTurnCount === 0) activeStandbyWatchdog?.arm();
  }
}

/**
 * v1.5.6 task_complete 最大分段次数。
 * 防止 LLM 误用（每次 task_complete 都触发 sendEvent + 重置上下文，无限分段会浪费 token + 持久化垃圾）。
 * 5 段足够覆盖典型长任务（每段 ~5KB → 总 25KB，仍在 PDU 内但已分批）。
 */
const MAX_TASK_SEGMENTS = 5;

/**
 * 统一工具执行路由（含审计插桩）：计时 + try/finally 包装 doExecuteTool，
 * 无论成功或失败都通过 IPC 发送审计日志。原路由逻辑见 doExecuteTool。
 */
async function executeTool(
  call: LLMToolCall,
  ctx: RuntimeContext,
  config: RuntimeConfig,
  /** dispatch 工具的子 agent 流 id（PM 预生成） */
  toolStreamSessionId?: string,
  /** PM 自身流 id（runChatLoop 作用域——子 agent 消息 parentStreamSessionId 的来源） */
  pmStreamSessionId?: string,
  /** 当前执行会话（dispatch 内部事件的路由目标，P0-8） */
  executionSessionId?: string,
): Promise<string> {
  const startTime = Date.now();
  let success = true;
  let output = '';
  // preToolUse 决策容器：doExecuteTool 前置钩子写入，本层 finally 审计消费
  const decisionSink: { decision: PreToolUseDecision | null; effectiveArgs: Record<string, unknown> | null } = {
    decision: null,
    effectiveArgs: null,
  };
  trace(`→ 工具: ${call.name}`, { input: `${JSON.stringify(call.arguments).length}字` });
  try {
    output = await doExecuteTool(call, ctx, config, toolStreamSessionId, pmStreamSessionId, executionSessionId, decisionSink);
    trace(`← 工具: ${call.name}`, { ms: Date.now() - startTime, ok: '✓' });
    return output;
  } catch (err) {
    success = false;
    // I1：抛出的错误保留原对象（栈在 chat loop 层带）；审计终值带栈（D-P5-2 定位依据）
    output = errWithTrace(err);
    trace(`← 工具: ${call.name}`, { ms: Date.now() - startTime, ok: '✗' });
    throw err;
  } finally {
    logToolCall({
      toolName: call.name,
      inputSummary: JSON.stringify(call.arguments),
      outputSummary: output,
      success,
      durationMs: Date.now() - startTime,
      // 任务遥测（2026-11-04）：归因链与 change-journal 记账同源
      // （currentTaskId → hostTaskId 回退），tool_calls.task_id 与
      // journal_entries.task_id 落同一 id 空间——回执计数据此对账
      taskId: config.currentTaskId ?? config.hostTaskId ?? null,
      source: toolSourceFor(call.name, ctx.toolModules),
      preToolUse: decisionSink.decision ? JSON.stringify(decisionSink.decision) : null,
    });
    notifyPostToolUse({
      workspaceId: config.workspaceId,
      toolName: call.name,
      args: call.arguments,
      success,
      durationMs: Date.now() - startTime,
    });
  }
}

/**
 * 统一工具执行路由：按工具名前缀分派到 builtin / 虚拟(skill) / dispatch / MCP 四类执行器。
 * 未知工具抛错（由 chat loop 捕获转成 tool result，LLM 可见并自我纠正）。
 */
export async function doExecuteTool(
  call: LLMToolCall,
  ctx: RuntimeContext,
  config: RuntimeConfig,
  toolStreamSessionId?: string,
  pmStreamSessionId?: string,
  executionSessionId?: string,
  /** preToolUse 决策容器（executeTool 注入——审计终值消费；直调测试不传则跳过审计面） */
  decisionSink?: { decision: PreToolUseDecision | null; effectiveArgs?: Record<string, unknown> | null },
): Promise<string> {
  let name = call.name;

  // 插件 preToolUse waterfall（spec §5.2 顺序：插件 → 内置权限 → 执行）。
  // deny 抛错走 executeTool 审计失败路径；rewrite 就地替换 call.arguments
  // （下游工具与审计均记改写后生效值）。无 IPC 环境 fail-open 直通。
  // 零往返短路（P3）：装配面无 hooks 订阅可能时跳过跨进程问询——
  // 无插件 workspace 不为每次工具调用白付 IPC 往返（测试 mock send 场景实证）
  const hookDecision = config.pluginHooks
    ? await preToolUseHook({
        workspaceId: config.workspaceId,
        toolName: name,
        args: call.arguments,
      })
    : null;
  if (decisionSink) decisionSink.decision = hookDecision;
  if (hookDecision?.action === 'deny') {
    throw new Error(`工具 ${name} 被插件钩子拒绝：${hookDecision.reason ?? '未给出原因'}`);
  }
  if (hookDecision?.action === 'rewrite' && hookDecision.args) {
    call = { ...call, arguments: hookDecision.args };
    name = call.name;
    if (decisionSink) decisionSink.effectiveArgs = call.arguments;
  }

  // M3 工具权限强制：deniedTools 优先于 allowedTools。抛错由 executeTool 的审计
  // 包装捕获并记为失败，再回传给 LLM 自我纠正。判定逻辑见 tools/shared/permission.ts。
  // R15（设计 2026-12-09 §6.2）：只有「白名单拒绝 + 该 MCP 服务器登记了发现失败」
  // 才换成说明真实原因的一句话——启动发现失败的服务器本回合本就没有这些工具，
  // 权限口吻的「不在允许列表中」会把缺陷方带偏。deniedTools 命中的拒绝类型不同
  // （ToolNotAllowedError 之外），原样上抛；没有登记失败的服务器也原样上抛。
  try {
    assertToolAllowed(name, config);
  } catch (err) {
    if (err instanceof ToolNotAllowedError) {
      // 服务器名解析两路（真机验收 D2）：内部名 `mcp:<server>:…` 直接切段；
      // 工具不在本回合工具表时模型用的是消毒后的线协议名（decode 查不到映射
      // 原样透传），对每个登记了失败的服务器按同一消毒规则（toWireToolName，
      // 单源）反查前缀——多服务器都匹配时取登记表里的第一个（插入序，稳定）。
      const server =
        name.startsWith('mcp:')
          ? name.split(':')[1]
          : listMcpDiscoveryFailures().find((s) => name.startsWith(toWireToolName(`mcp:${s}:`)));
      // 畸形名字（mcp: 后没有服务器名）按没有登记处理，原样上抛
      const failure = server ? mcpDiscoveryFailureOf(server) : null;
      if (failure !== null) {
        throw new Error(
          `MCP "${server}" 的工具本回合不可用：工具发现失败（${failure}）。请把这个情况告诉用户，不要重复调用。`,
        );
      }
    }
    throw err;
  }

  // v1.5：内置工具统一委托给 tools/index.ts 注册中心。按 ToolModule.handles() 路由——
  //   覆盖 file/search/shell/git/web/todo/lsp 全部 7 类 24 个工具（含 21 个 v1.5 新增：
  //   edit_file/mkdir/rm/mv/exists/grep/glob/bash/git_*/webfetch/todowrite/lsp_*）。
  //   必须置于 loadSkill/readResource/dispatch:/mcp: 之前——后者是带特殊路由需求的虚拟/
  //   前缀工具，与注册中心正交，不存在名字冲突（注册中心不含这些名字），故前置不会误吞。
  //   permissionConfig 在前置 assertToolAllowed 已校验，注册中心内不再重复。
  if (ctx.toolModules.some((m) => m.handles(name))) {
    const toolCtx: ToolContext = {
      wsFs: ctx.wsFs,
      workspaceId: ctx.workspaceId,
      workspaceDir: ctx.workspaceDir,
      skillRegistry: ctx.skillRegistry,
      streamSessionId: ctx.streamSessionId,
      parentStreamSessionId: ctx.parentStreamSessionId,
      roomId: ctx.roomId,
      sendStreamChunk: ctx.sendStreamChunk,
      permissionConfig: { allowedTools: config.allowedTools, deniedTools: config.deniedTools },
      // v2.3 任务工具注入：creatorUserId 透传 ctx（同一 workspace 内所有工具调用共享）
      creatorUserId: ctx.creatorUserId,
      // v1.5.1：长任务工具（bash/webfetch）监听此 signal，停止按钮立即生效
      abortSignal: ctx.abortSignal,
      // v2.3 Read-before-Edit：进程级单例注入（终审 C1——缺此字段守门静默失效）
      readTracker,
      // v2.5 变更账本：task-driven 派发的任务 id（快速会话无任务 → undefined，
      // 记账层归一为 null）。删此注入 → journal-wiring 接线锁的 taskId 用例变红。
      // 2026-09-29 归因回填：kickoff ephemeral 流（f36f1a2a 起 taskId=null 只带
      // hostTaskId）的文件变更也归因到宿主任务——回退链 currentTaskId → hostTaskId。
      // 仅影响记账归因：toolCtx.taskId 消费面只有 change-journal 记账层，
      // task-driven 生命周期语义读 config.currentTaskId，不受此回退影响。
      // 双缺省保持 undefined（ToolContext.taskId 类型 string | undefined），
      // 记账层 buildRecordCtx 归一为 null——与快速会话既有语义一致。
      taskId: config.currentTaskId ?? config.hostTaskId,
      // P2 裁决协议：回合级信号透传（runTaskChatLoop 仅 dispatch 场景注入）——
      // request_adjudication 消费；缺省时该工具报错引导 request_human
      ...(ctx.signalAdjudication ? { signalAdjudication: ctx.signalAdjudication } : {}),
      // 失败回执信号（设计稿 D12）：同上透传（仅 dispatch 场景注入）——
      // fail_task 消费置位回合局部 roundTaskFailed；缺省不影响落账
      ...(ctx.signalTaskFailure ? { signalTaskFailure: ctx.signalTaskFailure } : {}),
      // 协作机制按角色注入（设计 2026-11-29 §5.3 / D2）：本回合角色随工具上下文
      // 透传（runChatLoop 开头每回合算一次写在本 ctx 变体上）——Task 3 服务端闸
      // 读它核对调用者角色；缺省（测试直调旧形态）= 无角色信息
      ...(ctx.mechanismRoles ? { mechanismRoles: ctx.mechanismRoles } : {}),
      // 归属制：AGENT_CONFIG 已强校验携带 agentAssignmentId（runtime-config parse）
      agentInstanceId: config.agentAssignmentId,
      // 子进程落盘基准（apply_patch 备份）：主进程经 AGENT_CONFIG 定型注入；
      // 缺省（旧配置）由 apply-patch-tools 回退 os.tmpdir()
      userDataDir: config.userDataDir,
      // v2.1 office-pro：受管沙箱执行 + 变更账本记账注入（插件 run_js 经
      // ToolContext 消费，未注入时明确报错拒跑、不降级裸 spawn）。此处是
      // 生产接线闭合点——曾漏装被「测试自 mock ctx」掩盖（2026-11-03 验收
      // 发现），接线回归锁见 tests/agent/tools/officepro/runtime-wiring.test.ts。
      execSandboxed,
      // 闭包引用 toolCtx 自身（工具执行期才调用，初始化早已完成）：记账上下文
      // 与工具实际拿到的 ctx 完全同源（含上方 taskId 回退链定型值与 roomId/
      // streamSessionId），与 office-tools.ts 直调 buildRecordCtx 的形态一致。
      recordFileChange: (toolName, relPath, op, before, after) => {
        recordChangeSafe(
          buildRecordCtx(toolName, toolCtx),
          toJournalRelPath(toolCtx, relPath),
          op,
          before,
          after,
        );
      },
    };
    return executeToolModule(name, call.arguments, toolCtx, ctx.toolModules);
  }
  if (name === 'loadSkill') {
    return ctx.skillRegistry.loadFull(argToString(call.arguments.name, 'name'));
  }
  if (name === 'readResource') {
    const skill = argToString(call.arguments.skill, 'skill');
    const resPath = argToString(call.arguments.path, 'path');
    return ctx.skillRegistry.loadResource(skill, resPath);
  }
  if (name.startsWith('dispatch:')) {
    const subSlug = name.slice('dispatch:'.length);
    const task = argToString(call.arguments.task, 'task');
    // P3 §6.2：短标题可选实参（≤20 字）——缺省不携带（账本层截断简报兜底）
    const title = typeof call.arguments.title === 'string' ? call.arguments.title : undefined;
    // 派发不等待（设计 2026-11-26 §6.2）：executeDispatch 派出即返回——工具
    // 结果是一句确认文案，主 agent 回合不再被挂起；子 agent 的结果由系统随后
    // 自动送回（回执注入，§6.8），子链的工具数消耗在回执被读进上下文时由
    // drain 处追扣预算（本文件 runChatLoop drain 循环——回执追扣的唯一账位）。
    const reply = await executeDispatch(
      subSlug,
      task,
      config,
      toolStreamSessionId,
      pmStreamSessionId,
      executionSessionId,
      ctx.abortSignal,
      title,
      sessionCycleCtx(executionSessionId),
    );
    return dispatchAckText(reply.taskId, reply.subName);
  }
  // === 编排工具路由（设计 2026-11-24 §6.1） ===
  // 后台派发族（dispatch_bg / dispatch_gather / dispatch_status / dispatch_cancel）
  // 已退役——队长工具面只保留 dispatch_followup 与 wait_chains 两个静态工具。
  // 实参形态照 executeDispatch 既有调用点：pmStreamSessionId = PM 当前流 id、
  // executionSessionId = 当前执行会话、ctx.abortSignal = 停止按钮级联。
  if (name === 'dispatch_followup') {
    const taskId = argToString(call.arguments.taskId, 'taskId');
    const question = argToString(call.arguments.question, 'question');
    // 派发不等待（设计 2026-11-26 §6.2）：校验与追问行落库照旧，发出追问事件
    // 后立即返回确认文案（executeFollowup 内部）——回复不再占用本回合。
    // 第 6 参 subStreamSessionId 缺省 undefined（执行体自生成——每轮新 chip
    // 查找键）；第 7 参 abort 信号保留位置（无等待可中断，形状兼容）。
    return executeFollowup(
      taskId,
      question,
      config,
      executionSessionId,
      pmStreamSessionId,
      undefined,
      ctx.abortSignal,
    );
  }
  // C2 Task 1（C1 终审 Important-1）：wait_chains——对既有链恢复等待（注入
  // 中断后的纯确认场景原语）。实参 taskIds 数组校验；执行体复用
  // waitForTaskReply 注册表语义（周期语境无 stage 超时）。
  if (name === 'wait_chains') {
    const taskIds = call.arguments.taskIds;
    if (!Array.isArray(taskIds) || !taskIds.every((t) => typeof t === 'string')) {
      throw new Error('参数 "taskIds" 缺失或不是字符串数组');
    }
    const waitResult = await executeWaitChains(
      taskIds,
      config,
      executionSessionId,
      pmStreamSessionId,
      ctx.abortSignal,
    );
    return JSON.stringify(waitResult);
  }
  if (name.startsWith('mcp:')) {
    // P2 isError 透传：服务端 isError:true 时 doExecuteTool 抛 McpToolError
    // （message = 服务端错误文本）；chat loop catch 据此原样回填到
    // tool_result chunk（success=false）而不加「工具执行失败:」前缀——模型
    // 仍看到 raw 错误语义文案（保留 S4 实测行为），回合不崩。
    const parts = name.split(':');
    const mcpName = parts[1];
    const toolName = parts.slice(2).join(':');
    if (!mcpName || !toolName) throw new Error(`非法 MCP 工具名: ${name}`);
    const outcome = await requestMcpCall(config.workspaceId, mcpName, toolName, call.arguments);
    if (outcome.isError) throw new McpToolError(outcome.text);
    return outcome.text;
  }
  throw new Error(`未知工具: ${name}`);
}

/**
 * P2 工具失败结果文本决策（McpToolError 原样回填 / 其他错误加前缀）
 * ——抽离为可单元测试的纯函数（iserror-propagation 契约锁）。
 * McpToolError 的 message 本身即服务端语义文案（可能含错误码/重试提示），
 * 加「工具执行失败:」前缀会破坏模型对原始文本的解析能力。
 */
export function toolFailureText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return err instanceof McpToolError ? msg : `工具执行失败: ${msg}`;
}

/** 从 unknown 取 string，缺失/类型不符时抛错（给 LLM 明确反馈） */
function argToString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(`参数 "${field}" 缺失或不是字符串`);
  }
  return value;
}

// 仅在被 runtime-spawner fork（注入 AGENT_CONFIG 环境变量）时启动主流程；
// 其它场景（如单测 import 本模块）不触发 main()，避免在缺少配置时
// parseConfig 抛错 → process.exit(1) 把测试进程一并杀掉。
if (process.env.AGENT_CONFIG !== undefined) {
  main().catch((err: unknown) => {
    process.stderr.write(`Fatal: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
