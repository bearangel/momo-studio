// electron/src/main/agent/llm-provider.ts
//
// 统一的 LLM provider 抽象层。对外暴露 createLLMProvider 工厂 + LLMProvider 接口，
// 内部按 platform（显式传入或 baseUrl 自动检测）分派到 OpenAI / Anthropic 两个实现。
// 两家实现都直接走 fetch + 各自的 REST API（不引入官方 SDK），便于裁剪依赖、统一错误处理。
// Anthropic 的两点特殊语义已在此封装：
//   1. system 是请求体顶层字段，不在 messages 数组里
//   2. tool_use 返回在 content 数组中（type: 'tool_use'），需扁平化为 LLMToolCall

import { Agent as UndiciAgent } from 'undici';
import type { ThinkingRequest } from '../llm/provider-presets';

/** 对话消息（system / user / assistant / tool_result 四种角色的统一表示） */
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** role='tool' 时关联的 tool call id（OpenAI 必填，Anthropic 映射为 tool_use_id） */
  toolCallId?: string;
  /** role='assistant' 时附带的工具调用列表 */
  toolCalls?: LLMToolCall[];
  /**
   * 多模态图片附件（T3 / spec §7）：base64 + mime 直达 LLM 请求体。
   * 双平台 mapper 据此切换 content 为 parts 数组；provider 层不做 vision
   * 能力判定（gating 在 runtime / Task 8），调用方需自行保证非视觉模型不带图。
   * w/h 仅供 token 估算（Task 6 / §9）消费，provider 映射忽略。
   * path（Task 9）可选：workspace 相对路径，供 compaction 占位（§9）与
   * 降级提示回溯；provider 映射同样忽略。
   */
  images?: Array<{ mime: string; base64: string; w: number; h: number; path?: string }>;
}

/** 一次工具调用（id + name + 已解析的参数对象） */
export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** 工具定义（JSON Schema 风格的输入参数） */
export interface LLMToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * provider 上报的单次请求 token 用量（R3 真实 token 遥测，2026-11-05）。
 * 只承载 provider 报文里的真实数据——缺席即 undefined，本地不做任何估算。
 */
export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
}

/** provider.chat 的返回值（已归一化，屏蔽 OpenAI / Anthropic 的差异） */
export interface LLMResponse {
  content: string;
  toolCalls: LLMToolCall[];
  finishReason: 'stop' | 'tool_use';
  /** provider 响应携带 usage 时归一化输出；缺席为 undefined（不伪造 0） */
  usage?: LLMUsage;
}

/** 流式 delta（从 SSE stream 归一化） */
export type StreamDelta =
  | { type: 'thinking'; content: string }
  | { type: 'text'; content: string }
  | { type: 'tool_use'; toolCall: LLMToolCall }
  | { type: 'done'; finishReason: 'stop' | 'tool_use'; usage?: LLMUsage };

/** 统一 provider 接口 */
export interface LLMProvider {
  /** 可选 signal：调用方限时（如 onboarding 60s）真中断底层请求——不是丢弃结果的 race */
  chat(messages: LLMMessage[], tools?: LLMToolDef[], signal?: AbortSignal): Promise<LLMResponse>;
  /** 流式接口；signal 用于中断 */
  chatStream(
    messages: LLMMessage[],
    tools: LLMToolDef[] | undefined,
    signal: AbortSignal,
  ): AsyncIterable<StreamDelta>;
}

/**
 * 工具名 wire 编解码：OpenAI（tools[].function.name）与 Anthropic（tools[].name）
 * 双平台的工具名契约同为 ^[a-zA-Z0-9_-]+$。内部动态工具名（dispatch:<slug> /
 * dispatch_bg:<slug>）含冒号——直接出站会被供应商整请求 400 拒收（用户实测：
 * 智谱网关 Invalid 'tools[N].function.name'）。内部名（runtime 匹配 / UI / 存储）
 * 保持不变，仅在本层出站消毒、入站回映。
 */
const WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * 内部名 → wire 名的消毒规则单源（真机验收 D2 抽出）：合法名原样返回，非法字符
 * 统一替换为下划线（冒号 → 下划线，连字符保留）。ToolNameCodec（出站消毒）与
 * runtime-entry 的 R15 拒绝分支（对线协议名反查登记了发现失败的服务器）共用
 * 这一份，不得各写一套——两处规则漂移会让拒绝分支反查不到服务器。
 */
export function toWireToolName(name: string): string {
  return WIRE_TOOL_NAME_RE.test(name) ? name : name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 请求级编解码器：一次 chat/chatStream 构造一个，tools 面即回映表 */
class ToolNameCodec {
  private readonly wireToInternal = new Map<string, string>();

  constructor(tools: LLMToolDef[] | undefined) {
    for (const t of tools ?? []) {
      let wire = toWireToolName(t.name);
      // 消毒名与另一工具原生名撞车（理论态：原生名本就合法且恰等于他人消毒名）——
      // 追加后缀保唯一，decode 靠本表所以无歧义
      while (this.wireToInternal.has(wire) && this.wireToInternal.get(wire) !== t.name) {
        wire = `${wire}_x`;
      }
      this.wireToInternal.set(wire, t.name);
    }
  }

  /** 内部名 → wire 名（tools 定义与 assistant 历史 toolCalls 回放共用） */
  encode(name: string): string {
    const wire = toWireToolName(name);
    if (wire === name) return name;
    for (const [w, internal] of this.wireToInternal) {
      if (internal === name) return w;
    }
    // 不在本次 tools 面的历史名（工具已移除等）——无表可查，按同规则消毒兜底
    return wire;
  }

  /** wire 名 → 内部名（响应 tool_call / tool_use 名回映；未知名透传） */
  decode(name: string): string {
    return this.wireToInternal.get(name) ?? name;
  }
}

/** 默认流空闲超时（秒，2026-12-14 由 120s 抬升至 600s 并按供应商可配置） */
export const DEFAULT_STREAM_IDLE_TIMEOUT_SEC = 600;

/**
 * 流空闲看门狗默认阈值（毫秒，与 DEFAULT_STREAM_IDLE_TIMEOUT_SEC 单源对齐）：
 * 流式生成期 chunk 持续到达，连续零字节超过阈值 = 死连接（socket 静默死亡无 FIN/RST，
 * read 永不返回）——判死。SSE keep-alive ping 字节同样算活性（读循环按「任何 read 返回」重置）。
 * 供应商可在「设置 → 模型服务」覆写为 30–3600s 或 0（不限制）。
 */
export const STREAM_IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000;

/** 对 LLM API 的默认响应头超时（毫秒）——与流空闲默认阈值对齐，避免建连阶段早于看门狗超时 */
const LLM_REQUEST_TIMEOUT_MS = STREAM_IDLE_TIMEOUT_MS;

/**
 * LLM 专用 undici Agent 配置：
 *   - bodyTimeout=0（2026-09-26 terminated P0）：关闭 Node 全局 fetch 默认 300s body 空闲超时，
 *     防止深度推理模型思考静默超 5 分钟被底层掐流；
 *   - headersTimeout=0（2026-12-14 可配置流空闲超时）：解除固定响应头天花板，避免用户配置
 *     >600s 或 0（不限制）时被 undici 暗杀；响应头阶段超时统一由 fetchWithRetry 单点执法。
 * 仅作用于 LLM 请求（fetchWithRetry 单点注入），不影响其余全局 fetch。
 */
const LLM_FETCH_AGENT_OPTIONS = { bodyTimeout: 0, headersTimeout: 0 } as const;
const llmFetchAgent = new UndiciAgent(LLM_FETCH_AGENT_OPTIONS);

/** 测试钩子：断言 fetch 请求携带 LLM 专用 dispatcher（实例同一性契约锁） */
export const __llmFetchAgentForTest = llmFetchAgent;

/** 测试钩子：断言 LLM 专用 undici Agent 构造配置同时禁用 bodyTimeout 与 headersTimeout */
export const __llmFetchAgentOptionsForTest: {
  readonly bodyTimeout: number;
  readonly headersTimeout: number;
} = LLM_FETCH_AGENT_OPTIONS;

/**
 * 归一化单次 provider 实例的有效超时阈值（毫秒）：
 *   - 0：明确禁用响应头与流空闲自动超时（仅受调用方 AbortSignal 中断）
 *   - 有限正数：按自定义毫秒数生效
 *   - 其余（undefined / 负数 / NaN / Infinity）：安全回落默认 STREAM_IDLE_TIMEOUT_MS（600s）
 */
function resolveEffectiveStreamTimeoutMs(raw: number | undefined): number {
  if (raw === 0) return 0;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  return STREAM_IDLE_TIMEOUT_MS;
}

/** 最大重试次数（初次请求 + 重试 = maxRetries+1 次总尝试） */
const MAX_LLM_RETRIES = 5;
/** 指数退避延迟：1s → 2s → 4s → 8s → 16s（429 场景服务端过载，1s 档偏激进但保证响应性） */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
/** 可重试的 HTTP 状态码（服务端错误 + 限流） */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503]);
/** Retry-After 封顶：服务端给超大值时不无限等（60s） */
const MAX_RETRY_AFTER_MS = 60_000;

/** 重试抖动的随机源（模块级，默认 Math.random；测试经 __setRetryJitterForTest 注入） */
let retryJitterRand: () => number = Math.random;

/**
 * 测试钩子：替换重试抖动的随机源（默认 Math.random）；传 () => 1 即得到
 * 未加抖动时的固定延迟。
 */
export function __setRetryJitterForTest(rand: () => number): void {
  retryJitterRand = rand;
}

/**
 * 流式错误消息的技术详情分段标记（renderer 据此切分主文案/技术详情双层呈现）。
 * 主文案在人话层（用户可直接理解并获恢复指引），details 段为原始 HTTP 状态与
 * 响应体（排障用）。
 */
export const STREAM_ERROR_DETAILS_SEP = '\n||details||\n';

/** HTTP 状态码 → 用户态主文案（CFO 走查 D1：原始错误串不再裸露给用户） */
function streamErrorUserMessage(status: number): string {
  if (status === 401 || status === 403) return 'API Key 无效或无权限，请到设置中检查供应商密钥';
  if (status === 404) return '模型或接口地址不存在，请检查模型名与 Base URL';
  if (status === 429) return '服务繁忙（限流），请稍后重试';
  if (status >= 500) return '模型服务暂时不可用';
  return `请求被拒绝（HTTP ${status}）`;
}

/**
 * 组装双层流式错误消息：主文案（人话 + 重试披露 + 断点恢复指引）+ details 段。
 * retries 为 fetchWithRetry 实际消耗的重试次数（0 表示未及重试——如 401 直抛类）。
 */
export function buildStreamErrorMessage(
  status: number,
  details: string,
  retries: number,
): string {
  const retryNote = retries > 0 ? `（已自动重试 ${retries} 次）` : '';
  const main = `模型服务连接失败：${streamErrorUserMessage(status)}${retryNote}。本轮未完成，发送「继续」可从断点恢复`;
  const trimmed = details.trim().slice(0, 2000);
  return `${main}${STREAM_ERROR_DETAILS_SEP}HTTP ${status} ${trimmed}`;
}

/** 安全读取未知异常对象的 name 字段（避免对非对象/null 异常做不安全类型断言） */
function getErrorName(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    return String((err as { name: unknown }).name);
  }
  return undefined;
}

/** 可中断退避睡眠：调用方 abort 时立即以 AbortError 拒绝（不睡完剩余时间） */
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * 带指数退避重试的 fetch 包装（请求建立阶段）。
 *
 * 可重试错误（429/500/502/503 + 瞬态网络异常）按指数退避重试；429 尊重
 * Retry-After 头（退避取 max(指数档位, Retry-After)，封顶 60s）。
 *
 * signal 与超时语义：
 *   - 调用方 signal（可选）全程有效：建连 / 退避等待 / body 读取均可中断；
 *     与响应头超时同拍竞争时调用方中断优先（抛出 AbortError，不误报超时、不重试）
 *   - 响应头超时只覆盖「建连 + 响应头」：timeoutMs === 0 时不挂计时器（仅透传
 *     callerSignal）；timeoutMs > 0 时经 AbortSignal.any 合并，响应头到达即 clearTimeout，
 *     流式 body 读取改由 SSE 读循环看门狗与调用方 signal 控制
 *   - 响应头阶段超时直接抛出类型化错误 StreamIdleTimeout 且绝不重试（避免向慢网关
 *     重复提交大请求、成倍消耗 token）
 *   - 真实网络异常的 cause（ECONNREFUSED 等）提升到错误消息
 *
 * 重试耗尽语义：可重试状态码耗尽 → 返回最后的 response（调用方统一按
 * !response.ok 抛带响应体文案的业务错，用户能看到「访问量过大」类原因）；
 * 网络异常耗尽 → 抛最后一个错误。
 */
async function fetchWithRetry(
  url: string,
  options: RequestInit,
  opts?: {
    maxRetries?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    /** 重试计数透出（引用传出）：耗尽返回 lastResponse 时调用方读 count 组装错误披露 */
    observeRetries?: { count: number };
  },
): Promise<Response> {
  const maxRetries = opts?.maxRetries ?? MAX_LLM_RETRIES;
  const timeoutMs = opts?.timeoutMs ?? LLM_REQUEST_TIMEOUT_MS;
  const callerSignal = opts?.signal;
  const retryCounter = opts?.observeRetries ?? { count: 0 };
  let lastError: Error | null = null;
  let lastResponse: Response | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    retryCounter.count = attempt;
    // 超时 controller 在响应头到达后 clear（见下）——只保护建连与响应头阶段；
    // timeoutMs === 0 时不创建计时器，避免挂起任何自动超时
    const timeoutCtrl = timeoutMs > 0 ? new AbortController() : undefined;
    const timer = timeoutCtrl ? setTimeout(() => timeoutCtrl.abort(), timeoutMs) : undefined;
    const signal = timeoutCtrl
      ? callerSignal
        ? AbortSignal.any([callerSignal, timeoutCtrl.signal])
        : timeoutCtrl.signal
      : callerSignal;
    try {
      // dispatcher 为 undici 扩展字段（全局 fetch 透传读取）——类型层用交集断言，
      // 不落入 any
      const response = await fetch(url, {
        ...options,
        ...(signal ? { signal } : {}),
        dispatcher: llmFetchAgent,
      } as RequestInit & { dispatcher: UndiciAgent });
      if (timer !== undefined) clearTimeout(timer);
      if (response.ok || !RETRYABLE_STATUS.has(response.status)) {
        return response;
      }
      // 可重试状态：记下 response 供耗尽后返回（保留响应体给调用方抛业务错）
      lastResponse = response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      if (timer !== undefined) clearTimeout(timer);
      const errObj = err instanceof Error ? err : undefined;
      const errName = getErrorName(err);
      // 调用方主动中断优先（含与 timeoutCtrl 同拍竞争）：立即上抛 AbortError，不消耗重试配额
      if (callerSignal?.aborted) {
        if (errName === 'AbortError') throw err;
        throw new DOMException('Aborted', 'AbortError');
      }
      // 响应头阶段超时：立即抛类型化 StreamIdleTimeout，绝不重试
      if (timeoutCtrl?.signal.aborted) {
        const timeoutErr = new Error(
          `响应超时（${Math.round(timeoutMs / 1000)}s 未收到服务响应，疑似等待过久或连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）`,
        );
        timeoutErr.name = 'StreamIdleTimeout';
        throw timeoutErr;
      }
      // 底层 fetch 自行抛出非超时 AbortError 时原样上抛（不吞中断语义）
      if (errName === 'AbortError') throw err;
      // 网络层失败：把 undici 藏在 cause 里的真实原因提升到消息（保留原始 message）
      const message = errObj ? errObj.message : String(err);
      const cause = errObj?.cause instanceof Error ? `：${errObj.cause.message}` : '';
      lastError = new Error(`LLM 请求无法连接 ${url}：${message}${cause}`);
      lastResponse = null;
    }
    if (attempt < maxRetries) {
      // 对半抖动（spec 2026-11-28 §5.10）：delay = base/2 + rand()*base/2，落在
      // [base/2, base]——五档上界相加不变（最坏仍 31s），多路同时失败时重试
      // 时刻错开，不再同拍撞供应商限额。每次重试各取一次随机数；Retry-After
      // 仍在抖动后的 delay 上取 max，封顶不变。
      const base = RETRY_DELAYS_MS[attempt] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!;
      let delay = Math.floor(base / 2 + retryJitterRand() * base / 2);
      const retryAfter = lastResponse?.headers?.get('retry-after');
      if (retryAfter !== null && Number.isFinite(Number(retryAfter))) {
        delay = Math.max(delay, Math.min(Number(retryAfter) * 1000, MAX_RETRY_AFTER_MS));
      }
      const statusCode = lastError.message.match(/HTTP (\d+)/)?.[1] ?? '网络异常';
      process.stdout.write(`→ LLM 重试 #${attempt + 1} (status=${statusCode}, 退避=${delay}ms)\n`);
      await sleepAbortable(delay, callerSignal);
    }
  }
  if (lastResponse) return lastResponse;
  throw lastError ?? new Error('LLM 请求失败（重试耗尽）');
}

/**
 * OpenAI 方言 thinking 注入（spec §5.2 映射表唯一实现）。
 * auto / kind=none / undefined → 不发任何参数（厂商默认）。
 */
export function applyOpenAIThinking(
  body: Record<string, unknown>,
  t: ThinkingRequest | undefined,
): void {
  if (!t || t.kind === 'none' || t.mode === 'auto') return;
  const sendToggle = t.wire === 'toggle' || t.wire === 'toggle-effort';
  if (t.mode === 'off') {
    // 仅开关型方言有显式关闭；effort 方言关闭 = 不发参数
    if (sendToggle) body.thinking = { type: 'disabled' };
    return;
  }
  if (sendToggle) body.thinking = { type: 'enabled' };
  if (t.kind === 'effort' && t.effort) body.reasoning_effort = t.effort;
}

/** Anthropic budget 阶梯（medium=10000 沿用旧硬编码成本档，升级前后行为连续） */
const ANTHROPIC_BUDGET_TOKENS: Record<string, number> = { low: 4096, medium: 10000, high: 32768 };

/**
 * Anthropic 方言 thinking 注入：档位 → budget_tokens。
 * max_tokens 必须严格大于 budget_tokens 否则 400——按 budget+4096 抬升。
 * auto / off → 不发 thinking（Anthropic 缺省即关闭，无显式 disabled）。
 */
export function applyAnthropicThinking(
  body: Record<string, unknown>,
  t: ThinkingRequest | undefined,
): void {
  if (!t || t.kind === 'none' || t.mode !== 'on') return;
  const budget = ANTHROPIC_BUDGET_TOKENS[t.effort ?? 'medium'] ?? 10000;
  body.thinking = { type: 'enabled', budget_tokens: budget };
  const base = typeof body.max_tokens === 'number' ? body.max_tokens : 4096;
  body.max_tokens = Math.max(base, budget + 4096);
}

/** 按 baseUrl 启发式检测 platform：anthropic.com 域名 → anthropic，其余 → openai（OpenAI 兼容） */
function detectPlatform(baseUrl?: string): 'openai' | 'anthropic' {
  if (baseUrl && baseUrl.includes('anthropic.com')) return 'anthropic';
  return 'openai';
}

/**
 * usage 单值校验：有限非负整数（Number.isInteger 已蕴含 finite）；非法返回 undefined。
 */
function parseNonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/**
 * usage 对象整体校验（R3）：兼容 OpenAI（prompt_tokens/completion_tokens）与
 * Anthropic（input_tokens/output_tokens）两种字段命名，双字段齐备且合法才返回
 * 归一化形状；任何缺失/类型不符（字符串、负数、NaN、小数）一律 undefined——
 * 单轮坏报文只损失本轮遥测，绝不抛错影响回合。
 */
export function parseUsageObject(raw: unknown): LLMUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const u = raw as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
  };
  const prompt = parseNonNegInt(u.prompt_tokens ?? u.input_tokens);
  const completion = parseNonNegInt(u.completion_tokens ?? u.output_tokens);
  if (prompt === undefined || completion === undefined) return undefined;
  return { promptTokens: prompt, completionTokens: completion };
}

/** 把统一 LLMMessage 映射为 OpenAI 的 messages 元素格式 */
function toOpenAIMessage(m: LLMMessage, codec: ToolNameCodec): Record<string, unknown> {
  if (m.role === 'tool' && m.toolCallId) {
    return { role: 'tool', content: m.content, tool_call_id: m.toolCallId };
  }
  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: m.content || null,
      tool_calls: m.toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: codec.encode(tc.name), arguments: JSON.stringify(tc.arguments) },
      })),
    };
  }
  // 多模态（T3 / spec §7）：images 非空 → content 切 parts 数组；text part 在前，
  // image_url parts 在后，data URL `data:<mime>;base64,<b64>`。无 images → content
  // 保持字符串，字节等于 m.content（回归锁保证）。
  if (m.images && m.images.length > 0) {
    return {
      role: m.role,
      content: [
        { type: 'text', text: m.content },
        ...m.images.map((i) => ({
          type: 'image_url' as const,
          image_url: { url: `data:${i.mime};base64,${i.base64}` },
        })),
      ],
    };
  }
  return { role: m.role, content: m.content };
}

/**
 * 把统一 LLMMessage 映射为 Anthropic 的 messages 元素格式。
 * - tool 角色 → user + tool_result content block
 * - assistant + toolCalls → assistant + content 数组（text + tool_use blocks）
 * - 其它 → 直接 role + content
 *
 * 提取为模块级函数，chat() 和 chatStream() 共用，避免流式路径丢失 toolCalls（M5 修复）。
 */
function toAnthropicMessage(m: LLMMessage, codec: ToolNameCodec): Record<string, unknown> {
  if (m.role === 'tool') {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: m.content,
        },
      ],
    };
  }
  if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
    return {
      role: 'assistant',
      content: [
        ...(m.content ? [{ type: 'text', text: m.content }] : []),
        ...m.toolCalls.map((tc) => ({
          type: 'tool_use',
          id: tc.id,
          name: codec.encode(tc.name),
          input: tc.arguments,
        })),
      ],
    };
  }
  // 多模态（T3 / spec §7）：images 非空 → content 切 parts 数组；image blocks 在前
  // （Anthropic 官方示例顺序，text block 殿后）。无 images → content 保持字符串，
  // 字节等于 m.content（回归锁保证）。
  if (m.images && m.images.length > 0) {
    return {
      role: m.role,
      content: [
        ...m.images.map((i) => ({
          type: 'image' as const,
          source: { type: 'base64' as const, media_type: i.mime, data: i.base64 },
        })),
        { type: 'text', text: m.content },
      ],
    };
  }
  return { role: m.role, content: m.content };
}

/**
 * 把流式增量聚合为一次性响应（forceStreaming 的 chat() 内部使用）。
 *
 * 只聚合文本 / 工具调用 / finishReason / usage——thinking delta 丢弃，
 * 与非流式 chat() 的返回形状保持一致。空文本原样返回空串，由调用方决定
 * 是否视为失败（例如压缩服务把空摘要当显式错误）。
 */
async function collectStream(stream: AsyncIterable<StreamDelta>): Promise<LLMResponse> {
  let content = '';
  const toolCalls: LLMToolCall[] = [];
  let finishReason: 'stop' | 'tool_use' = 'stop';
  let usage: LLMUsage | undefined;
  for await (const d of stream) {
    if (d.type === 'text') content += d.content;
    else if (d.type === 'tool_use') toolCalls.push(d.toolCall);
    else if (d.type === 'done') {
      finishReason = d.finishReason;
      usage = d.usage;
    }
  }
  return { content, toolCalls, finishReason, ...(usage ? { usage } : {}) };
}

/** 统一的 LLM provider 工厂。
 *  platform 显式传入时优先用；缺省时按 baseUrl 自动检测（OpenAI 兼容为默认）。
 *  maxTokens（P0-3，spec 2026-09-24 §6）：输出 token 上限——OpenAI 方言按
 *  配置携带（未配置不携带，沿用模型默认）；Anthropic 方言为必填参数，配置值
 *  替换旧硬编码（非流式 4096 / 流式 16384）。来源是 model-catalog 的
 *  outputTokens（resolveModelLimits 解析，>0 才透传）。
 *  maxTokensParam（review B1）：OpenAI 方言参数名——官方 reasoning 模型
 *  （gpt-5/o 系）须用 max_completion_tokens（发 max_tokens 即 400）。
 *  forceStreaming（2026-12-10 内网网关 11101）：为 true 时 chat() 内部走
 *  chatStream() 并把 SSE 增量聚合为一次性响应——内网 WorkBuddy/CodeBuddy
 *  系网关只接受 stream:true，非流式请求会被 400 code 11101 拒绝。
 *  streamIdleTimeoutMs（2026-12-14 可配置流空闲超时）：响应头与 SSE 流空闲
 *  统一超时阈值（毫秒）；0 表示禁用自动超时，缺省/非法值回落 600s 默认。 */
export function createLLMProvider(
  model: { provider?: 'openai' | 'anthropic'; model: string; baseUrl?: string },
  apiKey: string,
  opts?: {
    thinking?: ThinkingRequest;
    maxTokens?: number;
    maxTokensParam?: 'max_tokens' | 'max_completion_tokens';
    forceStreaming?: boolean;
    streamIdleTimeoutMs?: number;
  },
): LLMProvider {
  const provider = model.provider ?? detectPlatform(model.baseUrl);
  const streamIdleTimeoutMs = resolveEffectiveStreamTimeoutMs(opts?.streamIdleTimeoutMs);
  if (provider === 'openai') {
    return new OpenAIProvider(
      model.model,
      apiKey,
      model.baseUrl,
      opts?.thinking,
      opts?.maxTokens,
      opts?.maxTokensParam,
      opts?.forceStreaming ?? false,
      streamIdleTimeoutMs,
    );
  }
  if (provider === 'anthropic') {
    return new AnthropicProvider(
      model.model,
      apiKey,
      model.baseUrl,
      opts?.thinking,
      opts?.maxTokens,
      opts?.forceStreaming ?? false,
      streamIdleTimeoutMs,
    );
  }
  throw new Error(`不支持的 LLM provider: ${provider}`);
}

// --- OpenAI 实现 ---

class OpenAIProvider implements LLMProvider {
  constructor(
    private model: string,
    private apiKey: string,
    private baseUrl?: string,
    private thinking?: ThinkingRequest,
    private maxTokens?: number,
    private maxTokensParam: 'max_tokens' | 'max_completion_tokens' = 'max_tokens',
    private forceStreaming = false,
    private streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  ) {}

  async chat(messages: LLMMessage[], tools?: LLMToolDef[], signal?: AbortSignal): Promise<LLMResponse> {
    // 内网「仅流式」网关：非流式请求回 400/11101；改走 SSE 后聚合回同样形状
    if (this.forceStreaming) {
      return collectStream(
        this.chatStream(messages, tools, signal ?? new AbortController().signal),
      );
    }
    const apiUrl = this.baseUrl
      ? `${this.baseUrl}/chat/completions`
      : 'https://api.openai.com/v1/chat/completions';
    const nameCodec = new ToolNameCodec(tools);
    const body: Record<string, unknown> = {
      model: this.model,
      messages: messages.map((m) => toOpenAIMessage(m, nameCodec)),
    };
    if (this.maxTokens && this.maxTokens > 0) {
      body[this.maxTokensParam] = this.maxTokens;
    }
    if (tools && tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: nameCodec.encode(t.name),
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
    }
    applyOpenAIThinking(body, this.thinking);

    const response = await fetchWithRetry(
      apiUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: this.streamIdleTimeoutMs, ...(signal ? { signal } : {}) },
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`OpenAI API 错误 ${response.status}: ${errText}`);
    }

    const data = (await response.json()) as {
      choices: Array<{
        message: {
          content: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
        finish_reason: string;
      }>;
      usage?: unknown;
    };

    const choice = data.choices[0]!;
    const toolCalls: LLMToolCall[] = (choice.message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: nameCodec.decode(tc.function.name),
      arguments: JSON.parse(tc.function.arguments) as Record<string, unknown>,
    }));
    const usage = parseUsageObject(data.usage);

    return {
      content: choice.message.content ?? '',
      toolCalls,
      finishReason: choice.finish_reason === 'tool_calls' ? 'tool_use' : 'stop',
      ...(usage ? { usage } : {}),
    };
  }

  async *chatStream(
    messages: LLMMessage[],
    tools: LLMToolDef[] | undefined,
    signal: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    yield* chatStreamOpenAI(
      this.model,
      this.baseUrl,
      this.apiKey,
      messages,
      tools,
      signal,
      this.thinking,
      this.maxTokens,
      this.maxTokensParam,
      this.streamIdleTimeoutMs,
    );
  }
}

// --- Anthropic 实现 ---

class AnthropicProvider implements LLMProvider {
  constructor(
    private model: string,
    private apiKey: string,
    private baseUrl?: string,
    private thinking?: ThinkingRequest,
    private maxTokens?: number,
    private forceStreaming = false,
    private streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
  ) {}

  async chat(messages: LLMMessage[], tools?: LLMToolDef[], signal?: AbortSignal): Promise<LLMResponse> {
    // 内网「仅流式」网关：非流式请求回 400/11101；改走 SSE 后聚合回同样形状
    if (this.forceStreaming) {
      return collectStream(
        this.chatStream(messages, tools, signal ?? new AbortController().signal),
      );
    }
    // Anthropic 把 system 单独传，messages 只含 user/assistant
    const systemMsg = messages.find((m) => m.role === 'system');
    const conversationMessages = messages.filter((m) => m.role !== 'system');

    const nameCodec = new ToolNameCodec(tools);
    const body: Record<string, unknown> = {
      model: this.model,
      // P0-3：配置值替换硬编码 4096（Anthropic max_tokens 必填——缺省回退旧值）
      max_tokens: this.maxTokens && this.maxTokens > 0 ? this.maxTokens : 4096,
      messages: conversationMessages.map((m) => toAnthropicMessage(m, nameCodec)),
    };
    if (systemMsg) {
      body.system = systemMsg.content;
    }
    if (tools && tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: nameCodec.encode(t.name),
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }
    applyAnthropicThinking(body, this.thinking);

    const apiUrl = `${this.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`;
    const response = await fetchWithRetry(
      apiUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: this.streamIdleTimeoutMs, ...(signal ? { signal } : {}) },
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Anthropic API 错误 ${response.status}: ${errText}`);
    }

    const data = (await response.json()) as {
      content: Array<
        | { type: 'text'; text: string }
        | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
      >;
      stop_reason: string;
      usage?: unknown;
    };

    const textParts = data.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text);
    const toolUses = data.content.filter((c) => c.type === 'tool_use');
    const usage = parseUsageObject(data.usage);

    return {
      content: textParts.join('\n'),
      toolCalls: toolUses.map((tu) => {
        const t = tu as { id: string; name: string; input: Record<string, unknown> };
        return { id: t.id, name: nameCodec.decode(t.name), arguments: t.input };
      }),
      finishReason: data.stop_reason === 'tool_use' ? 'tool_use' : 'stop',
      ...(usage ? { usage } : {}),
    };
  }

  async *chatStream(
    messages: LLMMessage[],
    tools: LLMToolDef[] | undefined,
    signal: AbortSignal,
  ): AsyncIterable<StreamDelta> {
    yield* chatStreamAnthropic(
      this.model,
      this.baseUrl,
      this.apiKey,
      messages,
      tools,
      signal,
      this.thinking,
      this.maxTokens,
      this.streamIdleTimeoutMs,
    );
  }
}

// --- 流式实现（chatStream） ---

/**
 * OpenAI 兼容 SSE 流式解析。
 *
 * 建立阶段（建连 + 响应头）走 fetchWithRetry 指数退避——429/5xx 在此阶段
 * 失败时零 delta 已发出，重试安全（2026-09-08 修复：此前刻意绕过重试导致
 * 429 直停，绕过原因是旧的 signal 覆盖缺陷，已修）。进入流消费阶段后不再
 * 重试（部分 delta 已发，重试会产生重复内容）。
 *
 * abort 支持通过 Promise.race 实现：将 reader.read() 与一个在 signal abort 时 reject 的 promise 竞速。
 * （fetch 被 mock 时不连接 signal 到 response.body，必须显式竞速才能中断读取。）
 */
async function* chatStreamOpenAI(
  model: string,
  baseUrl: string | undefined,
  apiKey: string,
  messages: LLMMessage[],
  tools: LLMToolDef[] | undefined,
  signal: AbortSignal,
  thinking: ThinkingRequest | undefined,
  maxTokens?: number,
  maxTokensParam: 'max_tokens' | 'max_completion_tokens' = 'max_tokens',
  streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
): AsyncIterable<StreamDelta> {
  const url = `${baseUrl ?? 'https://api.openai.com/v1'}/chat/completions`;
  const nameCodec = new ToolNameCodec(tools);
  const body: Record<string, unknown> = {
    model,
    messages: messages.map((m) => toOpenAIMessage(m, nameCodec)),
    stream: true,
  };
  if (maxTokens && maxTokens > 0) {
    body[maxTokensParam] = maxTokens;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: { name: nameCodec.encode(t.name), description: t.description, parameters: t.inputSchema },
    }));
  }
  applyOpenAIThinking(body, thinking);

  const retryCounter = { count: 0 };
  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
    { signal, timeoutMs: streamIdleTimeoutMs, observeRetries: retryCounter },
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(buildStreamErrorMessage(response.status, errText, retryCounter.count));
  }

  // 非 SSE → 降级到非流式解析（整条 JSON 一次性返回）
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    const json = (await response.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: unknown;
    };
    const content = json.choices?.[0]?.message?.content ?? '';
    if (content) yield { type: 'text', content };
    const fallbackUsage = parseUsageObject(json.usage);
    yield { type: 'done', finishReason: 'stop', ...(fallbackUsage ? { usage: fallbackUsage } : {}) };
    return;
  }

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // tool_calls 累积器：按 index 合并 arguments fragment（OpenAI 把参数拆成多个 delta 发送）
  const toolCallMap = new Map<number, { id: string; name: string; argsBuffer: string }>();
  let finishReason: 'stop' | 'tool_use' = 'stop';
  // usage 机会式解析（R3）：请求刻意不带 stream_options: {include_usage: true}——
  // OpenAI 兼容网关（智谱等 15 家预设共用本适配器）对未知请求字段可能整请求 400，
  // 且本层无 per-provider 请求塑形机制，安全起见只解析网关主动携带的末包 usage
  let usage: LLMUsage | undefined;

  const abort = createAbortWatcher(signal);
  // streamIdleTimeoutMs === 0 表示禁用空闲超时，不挂看门狗定时器
  const idle = streamIdleTimeoutMs > 0 ? createIdleWatchdog(streamIdleTimeoutMs) : undefined;

  try {
    while (true) {
      if (signal.aborted) {
        const e = new Error('流式请求被中断');
        e.name = 'AbortError';
        throw e;
      }
      const { done, value } = await (idle
        ? Promise.race([reader.read(), abort.promise, idle.promise])
        : Promise.race([reader.read(), abort.promise]));
      idle?.reset(); // 任何字节到达即重置（keep-alive ping 同样算活性）
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // 最后一条可能不完整，留到下次拼接

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;
        let parsed: { choices?: { delta?: Record<string, unknown>; finish_reason?: string }[]; usage?: unknown };
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        // usage 解析须先于下方 choice 空数组短路——usage-only 末包（stream_options
        // 或网关主动携带）的 choices 为 []，走 choice 守卫会被整包跳过
        const chunkUsage = parseUsageObject(parsed.usage);
        if (chunkUsage) usage = chunkUsage;
        const choice = parsed.choices?.[0];
        if (!choice) continue;

        // thinking（reasoning_content —— GLM/DeepSeek/Kimi；reasoning —— 部分网关别名）
        const delta = choice.delta as { reasoning_content?: string; reasoning?: string } | undefined;
        const reasoning = delta?.reasoning_content ?? delta?.reasoning;
        if (typeof reasoning === 'string' && reasoning.length > 0) {
          yield { type: 'thinking', content: reasoning };
        }

        // 正文文本
        const text = (choice.delta as { content?: string })?.content;
        if (typeof text === 'string' && text.length > 0) {
          yield { type: 'text', content: text };
        }

        // tool_calls 累积（按 index 合并 id / name / arguments fragments）
        const toolCallsRaw = (
          choice.delta as {
            tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
          }
        )?.tool_calls;
        if (Array.isArray(toolCallsRaw)) {
          for (const tc of toolCallsRaw) {
            const existing = toolCallMap.get(tc.index);
            if (existing) {
              existing.argsBuffer += tc.function?.arguments ?? '';
            } else {
              toolCallMap.set(tc.index, {
                id: tc.id ?? '',
                name: tc.function?.name ?? '',
                argsBuffer: tc.function?.arguments ?? '',
              });
            }
          }
        }

        if (choice.finish_reason === 'tool_calls') finishReason = 'tool_use';
        if (choice.finish_reason === 'stop') finishReason = 'stop';
      }
    }
  } catch (err) {
    // 同拍竞争兜底：看门狗刚触发超时同时调用方也发出了 abort 时，调用方中断优先
    if (signal.aborted && getErrorName(err) !== 'AbortError') {
      const e = new Error('流式请求被中断');
      e.name = 'AbortError';
      throw e;
    }
    throw err;
  } finally {
    idle?.dispose(); // 收尾解除看门狗（迟到火情防护）
    abort.dispose(); // 收尾移除 abort 监听（防 signal 跨轮复用泄漏与迟到 unhandledRejection）
    reader.cancel().catch(() => {});
  }

  // 流结束后发出累积完整的 tool_use delta
  for (const [, tc] of toolCallMap) {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.argsBuffer || '{}');
    } catch {
      args = { _raw: tc.argsBuffer };
    }
    yield { type: 'tool_use', toolCall: { id: tc.id, name: nameCodec.decode(tc.name), arguments: args } };
  }

  yield { type: 'done', finishReason, ...(usage ? { usage } : {}) };
}

/**
 * Anthropic SSE 流式解析（含 thinking 支持）。
 * Anthropic 的 SSE 事件类型：
 *  - content_block_start: 标记 text / thinking / tool_use 块开始
 *  - content_block_delta: 增量内容（thinking_delta / text_delta / input_json_delta）
 *  - message_stop: 消息结束
 */
async function* chatStreamAnthropic(
  model: string,
  baseUrl: string | undefined,
  apiKey: string,
  messages: LLMMessage[],
  tools: LLMToolDef[] | undefined,
  signal: AbortSignal,
  thinking: ThinkingRequest | undefined,
  maxTokens?: number,
  streamIdleTimeoutMs = STREAM_IDLE_TIMEOUT_MS,
): AsyncIterable<StreamDelta> {
  const url = `${baseUrl ?? 'https://api.anthropic.com'}/v1/messages`;
  const nameCodec = new ToolNameCodec(tools);
  const body: Record<string, unknown> = {
    model,
    // P0-3：配置值替换硬编码 16384；开启 thinking 时由 applyAnthropicThinking
    // 按 budget+4096 抬升（严格大于 budget_tokens，否则 400）
    max_tokens: maxTokens && maxTokens > 0 ? maxTokens : 16384,
    stream: true,
    messages: messages
      .filter((m) => m.role !== 'system')
      .map((m) => toAnthropicMessage(m, nameCodec)),
  };
  const systemMsg = messages.find((m) => m.role === 'system');
  if (systemMsg) body.system = systemMsg.content;

  // 思维模式按方言配置注入（取代旧硬编码 always-on 10000；spec §5.2）
  applyAnthropicThinking(body, thinking);

  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: nameCodec.encode(t.name),
      description: t.description,
      input_schema: t.inputSchema,
    }));
  }

  // 建立阶段重试语义与 OpenAI 路径一致（见 chatStreamOpenAI 注释）
  const anthropicRetries = { count: 0 };
  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    },
    { signal, timeoutMs: streamIdleTimeoutMs, observeRetries: anthropicRetries },
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(buildStreamErrorMessage(response.status, errText, anthropicRetries.count));
  }

  // 非 SSE → 降级
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('text/event-stream')) {
    const json = (await response.json()) as { content?: { type: string; text?: string }[]; usage?: unknown };
    const text = json.content?.find((b) => b.type === 'text')?.text ?? '';
    if (text) yield { type: 'text', content: text };
    const fallbackUsage = parseUsageObject(json.usage);
    yield { type: 'done', finishReason: 'stop', ...(fallbackUsage ? { usage: fallbackUsage } : {}) };
    return;
  }

  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // tool_use 累积：content_block index → { id, name, argsBuffer }
  const toolUseMap = new Map<number, { id: string; name: string; argsBuffer: string }>();
  let finishReason: 'stop' | 'tool_use' = 'stop';
  // usage 双事件累积（R3）：message_start 报 input_tokens，message_delta 报
  // output_tokens（累计值，后到覆盖）；任一在场即产出 usage，缺席一侧按 0
  // （真实缺席语义，非估算）
  let usagePrompt: number | undefined;
  let usageCompletion: number | undefined;

  const abort = createAbortWatcher(signal);
  // streamIdleTimeoutMs === 0 表示禁用空闲超时，不挂看门狗定时器
  const idle = streamIdleTimeoutMs > 0 ? createIdleWatchdog(streamIdleTimeoutMs) : undefined;

  try {
    while (true) {
      if (signal.aborted) {
        const e = new Error('流式请求被中断');
        e.name = 'AbortError';
        throw e;
      }
      const { done, value } = await (idle
        ? Promise.race([reader.read(), abort.promise, idle.promise])
        : Promise.race([reader.read(), abort.promise]));
      idle?.reset(); // 任何字节到达即重置（keep-alive ping 同样算活性）
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (!data) continue;
        let event: {
          type: string;
          delta?: Record<string, unknown>;
          content_block?: Record<string, unknown>;
          index?: number;
        };
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }

        if (event.type === 'content_block_delta') {
          const deltaType = (event.delta as { type?: string })?.type;
          if (deltaType === 'thinking_delta') {
            const thinking = (event.delta as { thinking?: string })?.thinking;
            if (thinking) yield { type: 'thinking', content: thinking };
          }
          if (deltaType === 'text_delta') {
            const text = (event.delta as { text?: string })?.text;
            if (text) yield { type: 'text', content: text };
          }
          if (deltaType === 'input_json_delta') {
            const partial = (event.delta as { partial_json?: string })?.partial_json;
            if (partial && event.index !== undefined) {
              const existing = toolUseMap.get(event.index);
              if (existing) existing.argsBuffer += partial;
            }
          }
        }

        // usage（R3）：message_start.message.usage.input_tokens +
        // message_delta.usage.output_tokens（累计值，后到覆盖）
        if (event.type === 'message_start') {
          const input = parseNonNegInt(
            ((event as { message?: { usage?: { input_tokens?: unknown } } }).message?.usage)?.input_tokens,
          );
          if (input !== undefined) usagePrompt = input;
        }
        if (event.type === 'message_delta') {
          const output = parseNonNegInt(
            (event as { usage?: { output_tokens?: unknown } }).usage?.output_tokens,
          );
          if (output !== undefined) usageCompletion = output;
        }

        // tool_use 块开始——记录 id / name，后续 input_json_delta 填充 arguments
        if (event.type === 'content_block_start' && event.content_block) {
          const cb = event.content_block as { type?: string; id?: string; name?: string };
          if (cb.type === 'tool_use' && event.index !== undefined) {
            toolUseMap.set(event.index, {
              id: cb.id ?? '',
              name: cb.name ?? '',
              argsBuffer: '',
            });
            finishReason = 'tool_use';
          }
        }
      }
    }
  } catch (err) {
    // 同拍竞争兜底：看门狗刚触发超时同时调用方也发出了 abort 时，调用方中断优先
    if (signal.aborted && getErrorName(err) !== 'AbortError') {
      const e = new Error('流式请求被中断');
      e.name = 'AbortError';
      throw e;
    }
    throw err;
  } finally {
    idle?.dispose(); // 收尾解除看门狗（迟到火情防护）
    abort.dispose(); // 收尾移除 abort 监听（防 signal 跨轮复用泄漏与迟到 unhandledRejection）
    reader.cancel().catch(() => {});
  }

  for (const [, tc] of toolUseMap) {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.argsBuffer || '{}');
    } catch {
      args = { _raw: tc.argsBuffer };
    }
    yield { type: 'tool_use', toolCall: { id: tc.id, name: nameCodec.decode(tc.name), arguments: args } };
  }

  const anthropicUsage: LLMUsage | undefined =
    usagePrompt !== undefined || usageCompletion !== undefined
      ? { promptTokens: usagePrompt ?? 0, completionTokens: usageCompletion ?? 0 }
      : undefined;
  yield { type: 'done', finishReason, ...(anthropicUsage ? { usage: anthropicUsage } : {}) };
}

/**
 * 流空闲看门狗（D2）：读循环与本 promise 竞速——任何字节到达即 reset 重置计时；
 * 超时 reject 类型化错误（name='StreamIdleTimeout'）→ 走既有错误路径：回合 failed →
 * dispatch 链 settle failed → 失败回执送达（同步/bg 天然统一）。dispose 在流收尾
 * （正常/异常皆然）调用清计时器；promise 预挂 no-op catch——竞速方退出后的迟到
 * reject 不构成 unhandledRejection。
 */
function createIdleWatchdog(timeoutMs: number): {
  promise: Promise<never>;
  reset: () => void;
  dispose: () => void;
} {
  let timer: NodeJS.Timeout | undefined;
  let rejectFn: ((e: Error) => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    rejectFn = reject;
  });
  promise.catch(() => {}); // 迟到 reject 兜底（不炸进程）
  const arm = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      const err = new Error(
        `流空闲超时（${Math.round(timeoutMs / 1000)}s 无数据，疑似连接中断；可在「设置 → 模型服务」调整该供应商的流空闲超时）`,
      );
      err.name = 'StreamIdleTimeout';
      rejectFn?.(err);
    }, timeoutMs);
    timer.unref?.();
  };
  arm();
  return {
    promise,
    reset: arm,
    dispose: (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/**
 * 构造一个在 signal abort 时 reject 的监听器，用于与 reader.read() 竞速实现中断。
 * 如果 signal 已 abort，promise 立即 reject；dispose 在流收尾时移除监听，避免跨轮复用
 * signal 时泄漏监听或事后 abort 触发 unhandledRejection。
 */
function createAbortWatcher(signal: AbortSignal): {
  promise: Promise<never>;
  dispose: () => void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<never>((_, reject) => {
    if (signal.aborted) {
      const e = new Error('流式请求被中断');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    onAbort = () => {
      const e = new Error('流式请求被中断');
      e.name = 'AbortError';
      reject(e);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => {}); // 防止极窄窗口或收尾后的迟到 reject 构成 unhandledRejection
  return {
    promise,
    dispose: (): void => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    },
  };
}
