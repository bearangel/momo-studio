// electron/src/main/agent/mcp-bridge.ts
//
// 子进程 → 主进程的 MCP IPC 桥（Task 13 自 runtime-entry.ts 迁出）。
// MCP Host 运行在主进程，agent 子进程通过 process.send/on('message') 请求
// 工具发现与调用，按随机 id 配对响应。工具名格式 mcp:<server>:<tool>。
// 另登记 boot 以来的工具发现失败（2026-12-09 mcp-session-recovery：退避表
// + 重试入口，回合起点由 runtime-entry 的 refreshFailedMcpDiscovery 调用；
// R19 恢复成功发 mcp-discovery-recovered 让主进程撤回待发的失败提示）。

import { randomUUID } from 'node:crypto';
import type { LLMToolDef } from './llm-provider';
import type { McpToolInfo, McpToolCallOutcome } from '../mcp/types';
import type { RuntimeConfig } from './runtime-config';

/** 单次 MCP IPC 调用的超时时间（毫秒） */
const MCP_CALL_TIMEOUT_MS = 30_000;

/** 启动期单 server 发现预算（只在 boot 使用；回合起点重试 / 工具调用仍是 30s） */
export const BOOT_MCP_DISCOVERY_PER_SERVER_MS = 10_000;
/** 启动期发现总预算 */
export const BOOT_MCP_DISCOVERY_TOTAL_MS = 20_000;

/** 启动期发现预算（agent-wake-reliability）：单 server 超时与总预算，见 discoverMcpTools */
export interface McpBootDiscoveryBudget {
  perServerMs: number;
  totalMs: number;
}

/**
 * 超时秒数的展示文本：至多一位小数、整秒不带小数点。启动期发现的超时会被钳到
 * 总预算剩余（任意毫秒数，见 discoverMcpTools），不取整会出现「9.987s」这类
 * 文案——它会进 stderr、mcp-discovery-failed 上报与 R15 的模型侧拒绝说明。
 */
function formatTimeoutSeconds(timeoutMs: number): string {
  const tenths = Math.round(timeoutMs / 100);
  return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`;
}

/**
 * 请求主进程列出某 MCP server 暴露的工具（启动时发现工具定义用）。
 * 通过 process.send 发送 mcp:listTools，监听 process('message') 等待配对响应。
 * timeoutMs 缺省 30s；启动期发现经 discoverMcpTools 的预算钳到更小的值。
 */
function requestMcpListTools(
  workspaceId: string,
  mcpName: string,
  timeoutMs: number = MCP_CALL_TIMEOUT_MS,
): Promise<McpToolInfo[]> {
  return new Promise<McpToolInfo[]>((resolve, reject) => {
    if (!process.send) {
      reject(new Error('MCP 工具发现不可用：子进程未建立 IPC 通道'));
      return;
    }
    const id = randomId();
    const timer = setTimeout(() => {
      process.off('message', handler);
      reject(new Error(`MCP ${mcpName} 工具发现超时（${formatTimeoutSeconds(timeoutMs)}）`));
    }, timeoutMs);
    const handler = (msg: unknown): void => {
      const m = msg as {
        type?: string;
        id?: string;
        tools?: McpToolInfo[];
        error?: string;
      };
      if (m.id !== id) return;
      process.off('message', handler);
      clearTimeout(timer);
      if (m.error !== undefined) {
        reject(new Error(m.error));
      } else {
        resolve(m.tools ?? []);
      }
    };
    process.on('message', handler);
    process.send({ type: 'mcp:listTools', id, workspaceId, mcpName });
  });
}

/** 请求主进程调用某 MCP 工具；语义同 requestMcpListTools 但走 mcp:callTool 通道。
 * P2 修复：返回 McpToolCallOutcome { text, isError }——isError 透传 MCP 失败标位，
 * 消费点（doExecuteTool mcp: 分支）据此置 tool_call_result.success=false；
 * 模型仍收到 text 内容（保留语义文案）。 */
export function requestMcpCall(
  workspaceId: string,
  mcpName: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpToolCallOutcome> {
  return new Promise<McpToolCallOutcome>((resolve, reject) => {
    if (!process.send) {
      reject(new Error('MCP 调用不可用：子进程未建立 IPC 通道'));
      return;
    }
    const id = randomId();
    const timer = setTimeout(() => {
      process.off('message', handler);
      reject(new Error(`MCP ${mcpName}.${toolName} 调用超时（${MCP_CALL_TIMEOUT_MS / 1000}s）`));
    }, MCP_CALL_TIMEOUT_MS);
    const handler = (msg: unknown): void => {
      const m = msg as {
        id?: unknown;
        result?: unknown;
        isError?: unknown;
        error?: unknown;
      };
      if (m.id !== id) return;
      process.off('message', handler);
      clearTimeout(timer);
      if (m.error !== undefined) {
        reject(new Error(String(m.error)));
      } else {
        resolve({
          text: typeof m.result === 'string' ? m.result : '',
          isError: m.isError === true,
        });
      }
    };
    process.on('message', handler);
    process.send({ type: 'mcp:callTool', id, workspaceId, mcpName, toolName, args });
  });
}

/**
 * 启动时发现全部配置 MCP server 的工具定义，转为 LLMToolDef（name 格式 mcp:<server>:<tool>）。
 * 单个 MCP 发现失败只记录日志并跳过，不阻塞 agent 上线。
 * 带预算时（agent-wake-reliability，只在 boot 传）：单 server 超时钳在
 * min(perServerMs, 总预算剩余)，总预算用尽后不再发请求、逐个按「预算已用尽」
 * 登记（回合起点退避重试兜底）；不带预算时行为不变（仍 30s 缺省超时）。
 * 预算流逝用真实 Date.now（不用注入时钟——注入时钟只管退避表，见 reportDiscoveryFailure）。
 */
export async function discoverMcpTools(
  config: RuntimeConfig,
  budget?: McpBootDiscoveryBudget,
): Promise<LLMToolDef[]> {
  const defs: LLMToolDef[] = [];
  const startedAt = Date.now();
  for (const mcpName of config.mcpNames) {
    let timeoutMs = MCP_CALL_TIMEOUT_MS;
    if (budget) {
      const remaining = budget.totalMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        // 总预算用尽：不发请求，按预算用尽登记（与发现失败同一登记路径，
        // 回合起点的退避重试照常兜底）
        reportDiscoveryFailure(
          mcpName,
          new Error(`启动期发现预算已用尽（${budget.totalMs / 1000}s，将在回合起点重试）`),
        );
        continue;
      }
      timeoutMs = Math.min(budget.perServerMs, remaining);
    }
    try {
      const tools = await requestMcpListTools(config.workspaceId, mcpName, timeoutMs);
      defs.push(...toMcpToolDefs(mcpName, tools));
    } catch (err) {
      // P1 可观测性修复：除了 stderr 一行 + 静默跳过，还向主进程发一次性
      // mcp-discovery-failed 事件。主进程 logger.warn + 待首个 start chunk 时
      // 落 message_events status_change 事件——只落库与日志（渲染层没有
      // notice 的消费者，界面上不渲染，真机验收 D1 查出的既有缺口；模型侧
      // 的可诊断由 R15 的说明文案补，见 runtime-entry 的拒绝分支）。
      // 之前只走 stderr：主进程无痕 / DB 无痕——agent 正常上线但工具面缺
      // 一块，无从诊断（缺陷 #2）。
      // 2026-12-09 起 catch 抽成 reportDiscoveryFailure：除 stderr + 上报外还
      // 登记失败（failures / nextRetryAt），回合起点的退避重试（R10 / R11）与
      // 恢复登记（mcpDiscoveryFailureOf）都以它为准——启动与重试共用一条路径，
      // 文本与消息形状不会分叉。
      reportDiscoveryFailure(mcpName, err);
    }
  }
  return defs;
}

// ─── 发现失败登记与退避重试（2026-12-09 mcp-session-recovery ·乙） ──────────

/** 发现失败登记表的一行（设计 R13：模块级，一个 runtime 进程只服务一份配置） */
interface DiscoveryFailureRecord {
  /** 最近一次失败的错误文本（mcpDiscoveryFailureOf / R15 文案消费） */
  error: string;
  /** 累计失败次数（退避档位的依据） */
  failures: number;
  /** 下次允许重试的时刻（nowMs 口径）；0 = 立即到期 */
  nextRetryAt: number;
}

/** key = serverName（设计 R13：与 todoStore / readTracker 同形态，不进 RuntimeContext） */
const discoveryFailures = new Map<string, DiscoveryFailureRecord>();

/** 重试退避表（设计 R11）：首次失败立即到期，之后 60s → 5min → 15min（封顶） */
const MCP_DISCOVERY_RETRY_BACKOFF_MS = [60_000, 300_000, 900_000];

/** 时钟：测试经 __setMcpDiscoveryClockForTest 注入，缺省 Date.now */
let nowMs: () => number = Date.now;

/**
 * MCP 工具 → LLM 工具定义（name 格式 mcp:<server>:<tool>）。启动发现与回合起点
 * 重试的成功分支共用这一份映射（2026-12-09 整分支评审抽的小函数），文本不会分叉。
 */
function toMcpToolDefs(mcpName: string, tools: McpToolInfo[]): LLMToolDef[] {
  return tools.map((t) => ({
    name: `mcp:${mcpName}:${t.name}`,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

/** 收敛任意 throwable 为消息文本：Error 且 message 非空取 message，否则 String()。
 * 非 Error 抛出物（如测试桩抛的字符串）旧写法会得到 'undefined'。 */
function discoveryErrorText(err: unknown): string {
  return err instanceof Error && err.message !== '' ? err.message : String(err);
}

/**
 * 登记一次工具发现失败（启动发现与回合起点重试共用）：failures 加一，并按
 * 退避表算下次到期时间——failures=1 时 nextRetryAt=0（boot 失败后的第一次
 * 重试不等），否则 now + 退避表[Math.min(failures-2, 表长-1)]（封顶）。
 * stderr 一行与 mcp-discovery-failed 消息保持原形状。
 */
function reportDiscoveryFailure(mcpName: string, err: unknown): void {
  const error = discoveryErrorText(err);
  const failures = (discoveryFailures.get(mcpName)?.failures ?? 0) + 1;
  const nextRetryAt =
    failures === 1
      ? 0
      : nowMs() +
        // Math.min 已把下标钳在表长内（failures≥2 时下标 ∈ [0, 表长-1]）
        MCP_DISCOVERY_RETRY_BACKOFF_MS[
          Math.min(failures - 2, MCP_DISCOVERY_RETRY_BACKOFF_MS.length - 1)
        ]!;
  discoveryFailures.set(mcpName, { error, failures, nextRetryAt });
  process.stderr.write(`MCP ${mcpName} 工具发现失败（已跳过）: ${error}\n`);
  process.send?.({
    type: 'mcp-discovery-failed',
    serverName: mcpName,
    error,
  });
}

/** 重试配置：与 RuntimeConfig 的 MCP 相关两字段同形（调用方传裁剪后的对象） */
export type McpDiscoveryRetryConfig = Pick<RuntimeConfig, 'workspaceId' | 'mcpNames'>;

/** 到期谓词：这个服务器登记了发现失败且退避已到期（R10 判断与重试共用） */
function isMcpDiscoveryDue(mcpName: string): boolean {
  const record = discoveryFailures.get(mcpName);
  return record !== undefined && nowMs() >= record.nextRetryAt;
}

/** 到期的服务器名子集（保持 config.mcpNames 的顺序；2026-12-09 整分支评审抽的小函数） */
function dueMcpNames(config: McpDiscoveryRetryConfig): string[] {
  return config.mcpNames.filter(isMcpDiscoveryDue);
}

/**
 * 同步判断：有没有「登记了失败、仍在 config.mcpNames 里、退避已到期」的服务器
 * （设计 R10：没有到期重试时调用方同步返回，零 IPC、零等待）。
 */
export function hasDueMcpDiscoveryRetry(config: McpDiscoveryRetryConfig): boolean {
  return dueMcpNames(config).length > 0;
}

/** 最近一次发现失败的错误文本；没有登记返回 null（设计 R15 的文案消费） */
export function mcpDiscoveryFailureOf(mcpName: string): string | null {
  return discoveryFailures.get(mcpName)?.error ?? null;
}

/**
 * 当前登记了发现失败的服务器名只读快照（新数组；插入序、保持稳定）。R15 拒绝
 * 分支的线协议名反查消费（真机验收 D2）：工具不在本回合工具表时模型用的是消毒
 * 后的线协议名（编解码器无从回映），按登记表逐个做前缀反查挑出服务器。
 */
export function listMcpDiscoveryFailures(): readonly string[] {
  return [...discoveryFailures.keys()];
}

/**
 * 对到期的服务器并行各重试一次 mcp:listTools（设计 R10 / R11）：成功的删登记
 * 并发 {type:'mcp-discovery-recovered', serverName}（R19：主进程据此撤回待发的
 * 失败提示）；失败的走 reportDiscoveryFailure（与启动共用一条登记路径）。
 * 永不抛错；单飞由调用方（runtime-entry 的 refreshFailedMcpDiscovery）负责。
 */
export async function retryFailedMcpDiscovery(
  config: McpDiscoveryRetryConfig,
): Promise<LLMToolDef[]> {
  const due = dueMcpNames(config);
  if (due.length === 0) return [];
  const perServer = await Promise.all(
    due.map(async (mcpName): Promise<LLMToolDef[]> => {
      try {
        const tools = await requestMcpListTools(config.workspaceId, mcpName);
        if (!Array.isArray(tools)) {
          // 主进程回的载荷形状畸形（如 `{tools:{}}` 经 IPC 进来）：按 R19 的失败
          // 路径走——登记保留、照常上报 mcp-discovery-failed、不发 recovered、
          // 返回值里不含它（2026-12-09 整分支评审：此前 `tools.map` 在 try 外，
          // 畸形形状会抛 `tools.map is not a function`，而此时登记已删、
          // recovered 已发，「永不抛错」被破坏）
          throw new Error('主进程返回的工具列表不是数组');
        }
        // 成功：删登记；恢复通知发不出去（通道关闭等）不翻回失败——登记已删，
        // 工具面照常返回，主进程只是少撤一条待发提示
        discoveryFailures.delete(mcpName);
        try {
          process.send?.({ type: 'mcp-discovery-recovered', serverName: mcpName });
        } catch {
          // 通知通道异常：静默（与主进程 sendMcpResponse 的通道关闭防御同纪律）
        }
        return toMcpToolDefs(mcpName, tools);
      } catch (err) {
        try {
          reportDiscoveryFailure(mcpName, err);
        } catch {
          // 上报通道异常不破「永不抛错」：登记已在 reportDiscoveryFailure 内
          // 完成（先 set 后 send），这里只吞 stderr / send 的同步抛错
        }
        return [];
      }
    }),
  );
  return perServer.flat();
}

/** 测试钩子：清空发现失败登记表 */
export function __resetMcpDiscoveryStateForTest(): void {
  discoveryFailures.clear();
}

/** 测试钩子：注入时钟（缺省 Date.now） */
export function __setMcpDiscoveryClockForTest(now: () => number): void {
  nowMs = now;
}

/** 生成短随机 id，用于 IPC 请求/响应配对 */
function randomId(): string {
  return randomUUID().slice(0, 8);
}
