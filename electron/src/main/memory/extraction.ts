// electron/src/main/memory/extraction.ts
//
// v2.2 记忆 P2 Task 3：自动提取管线核心 + 会话压缩（spec §6.4 / §6.5）。
//
// 设计要点：
//   - LLM 解析链与会话命名同一取法（findReceptionAgent → 成员配置模型〔解析链〕→
//     getProvider → resolveApiKey → createLLMProvider → chat）。模型只经解析链取
//     （spec 2026-12-15-member-session-model-override §5.3 #10 / #11）：记忆提取用成员配置
//     模型、不认会话临时；压缩摘要（resolveTurnLlm）跟随发起回合的成员在本会话的实际模型。
//   - ADD-only prompt（Mem0 模式）：只产出候选，不下达更新/删除指令，降低幻觉成本。
//   - 9 步行为（spec §6.4 逐条）：gate → debounce → window → single LLM chat →
//     ADD-only JSON → fault-tolerant parse → BM25 dedup → insertMemory(source='auto') →
//     session_summaries upsert + covered_until cursor。
//   - 铁律（spec §8）：绝不阻塞会话/任务主链路。runExtraction 自身有 try/catch 兜底，
//     scheduleExtraction 再包一层 catch（双保险，logger 降级）。
//   - 失败不占去抖窗口：失败路径 delete debounce mark，下个触发点自然重试（spec §8）。
//   - memoryExtractionEnabled 由 Task 5 正式接入 GlobalSettings（crud.ts 返回该字段）；
//     本模块按 `getGlobalSettings()` 直接读取 + 缺省 ?? true 兜底，未写入时视为启用。
import { getDb } from '../storage/db';
import { getSession } from '../storage/sessions/repo';
// 模型解析链（叶子模块；传递依赖不含本模块，不构成环）
import { resolveMemberModel, resolveTurnModel, type ResolvedModel } from '../agent/member-model';
import { getProvider, resolveBoundedStreamIdleTimeoutMsOverride } from '../agent/provider-crud';
import { resolveApiKey } from '../agent/spawn-helpers';
import { createLLMProvider, type LLMMessage, type LLMProvider } from '../agent/llm-provider';
import { getGlobalSettings } from '../settings/crud';
import { insertMemory } from '../storage/memories/repo';
import { getMemoryProvider } from './index';
import { messageToContext } from './context-map';
import type { ConversationContext } from './types';
import { logger } from '../logger';

/** 同会话两次提取间最短间隔（毫秒；spec §6.4 去抖） */
export const EXTRACTION_DEBOUNCE_MS = 10 * 60 * 1000;
/** 会话压缩阈值：会话总消息数超过此值时要求 LLM 顺带产出 session_summary */
export const SESSION_COMPRESS_THRESHOLD = 40;
/** 触发点轮次间隔（任务收尾 / 用户消息 % 此值 === 0；供 Task 4 接线引用） */
export const TRIGGER_TURN_INTERVAL = 20;

/** 对话窗口条数上限（spec §6.4 拉取窗口「最近 50 条」） */
const WINDOW_LIMIT = 50;
/** 进入 LLM 流程所需的窗口内最小用户消息数 */
const MIN_USER_MESSAGES = 2;
/** 去重前缀长度：取候选 content 前 N 字作为 BM25 检索的 query */
const DEDUP_PREFIX_LEN = 40;
/** 去重比对命中条数：top-N 逐条双向包含判定（P3 M-5：非仅首位） */
const DEDUP_HITS = 3;
/** 去重重叠判定长度：命中条目与候选的前 N 字双向包含关系 */
const OVERLAP_LEN = 20;
/** 自动提取产出的固定 confidence（spec §5.3：自动 0.7） */
const AUTO_CONFIDITY = 0.7;
/** 单条消息正文在 prompt 中的截断上限：防止 50×大消息打爆 LLM 上下文 */
const TRANSCRIPT_LINE_MAX = 1000;
/** session_summary 文本上限：spec §6.4 要求「200 字以内」；此处 500 为防 LLM 异常超长输出的安全硬帽。
 *  压缩改造（spec §4.3）起与 compaction/service 共用——结构化摘要同样以此值为落库硬帽 */
export const SUMMARY_MAX_LEN = 500;

/** 模块级去抖表：sessionId → 上次成功启动提取的时间戳（毫秒） */
const lastRunAtBySession = new Map<string, number>();

/** 测试用：清空去抖表与重置相关模块级状态（每个用例 fresh 起跑） */
export function __resetExtractionStateForTest(): void {
  lastRunAtBySession.clear();
}

/**
 * fire-and-forget 调度包装。void + 全 catch + logger.warn，
 * 永不向调用方抛出/拒绝（spec §8：绝不阻塞会话/任务主链路）。
 */
export function scheduleExtraction(sessionId: string, opts?: { taskId?: string | null }): void {
  void runExtraction(sessionId, opts).catch((err: unknown) => {
    logger.warn('记忆提取未捕获异常（不影响会话）', {
      sessionId,
      taskId: opts?.taskId ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * 主入口：执行一次完整提取 + 会话压缩流程。导出供触发接线（Task 4）与测试调用。
 *
 * 行为（spec §6.4 逐条，编号对应 plan 步骤）：
 *  1. gate：memoryEnabled && memoryExtractionEnabled 任一为假 → 直接返回
 *  2. 去抖：同会话 10 分钟内已启动 → 跳过
 *  3. 窗口：getConversationContext(sessionId, {limit:50})；用户消息 <2 → 跳过
 *  4. LLM：一次 chat() 调用，system prompt 要求 JSON-only（ADD-only）
 *  5. 解析容错：平衡块 → 失败 → 逐对象扫描 salvage；非白名单 kind 丢弃
 *  6. 去重：无 touch 检索 top3（{touch:false}——探测不污染 use_count；P3 I-1/M-5）；
 *           任一命中与候选前 20 字双向包含 → 跳过
 *  7. 落库：insertMemory({source:'auto', pinned:0, confidence:0.7, tags})
 *  8. 会话压缩：总消息数 >40 且 session_summary 非空 → upsert session_summaries
 *  9. logger.info 计数（提取 N / 跳过 M / 压缩 yes|no）
 *
 * 失败语义：catch 兜底（spec §8）；失败路径 delete debounce mark，下个触发点自然重试。
 * 注意 runExtraction 本身不向调用方抛错，但导出 async 是为了测试用 await 串行断言；
 * scheduleExtraction 是真实生产入口（fire-and-forget）。
 */
export async function runExtraction(sessionId: string, opts?: { taskId?: string | null }): Promise<void> {
  try {
    await runExtractionInner(sessionId, opts);
  } catch (err) {
    // 失败不占去抖窗口（spec §8：下个触发点自然重试）
    lastRunAtBySession.delete(sessionId);
    logger.error('记忆提取失败（不影响会话/任务）', {
      sessionId,
      taskId: opts?.taskId ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// ─── 内部实现 ────────────────────────────────────────────────────────────────

async function runExtractionInner(sessionId: string, opts?: { taskId?: string | null }): Promise<void> {
  // 1. gate：总开关 + 提取开关（memoryExtractionEnabled 未写入时按 ?? true 视为启用）
  const settings = getGlobalSettings();
  if (!settings.memoryEnabled) return;
  if (!(settings.memoryExtractionEnabled ?? true)) return;

  // 2. 去抖
  const now = Date.now();
  const last = lastRunAtBySession.get(sessionId);
  if (last !== undefined && now - last < EXTRACTION_DEBOUNCE_MS) return;

  // 3. 窗口与会话上下文
  const session = getSession(sessionId);
  if (!session) {
    logger.warn('记忆提取：会话不存在，跳过', { sessionId });
    return;
  }
  // 取最近 WINDOW_LIMIT 条窗口（spec §6.4「最近 50 条」语义）。
  // 直接 DESC LIMIT 取最新 50 条，再反转保 ASC 时间序（与 provider getConversationContext
  // 返回形态对齐）；reviewer 初版建议的 `beforeTs: MAX+1` 实测 ASC LIMIT 仍返回最早 50
  // （ASC + 上界 = 过滤后取最小），无法实现「最近 50」意图。本实现走 SQL 直读，复用
  // messageToContext 做 sender→role 映射（与 sqlite-provider 同款语义）。
  const ctx = await fetchLatestWindow(sessionId);
  const userMsgCount = ctx.messages.filter((m) => m.role === 'user').length;
  if (userMsgCount < MIN_USER_MESSAGES) return;

  const totalMessages = countSessionMessages(sessionId);
  const compressing = totalMessages > SESSION_COMPRESS_THRESHOLD;
  const priorSummary = compressing ? readPriorSummary(sessionId) : null;

  // 通过 gate + 窗口后立即占用去抖 mark：防同会话并发双跑；
  // 后续 LLM/解析/落库任一抛错由 runExtraction 兜底并 delete 本 mark。
  lastRunAtBySession.set(sessionId, Date.now());

  // 4. LLM：接待成员的成员配置模型（解析链；不认会话临时）
  const llm = await resolveSessionLlm(sessionId);
  if (!llm) return; // resolveSessionLlm 已 warn；不解 mark——10 分钟内的重复触发同样会因同一 leader
  // / provider 配置缺失而失败，连续打满错误日志与无谓 DB 查询；防锤击有意保留去抖 mark。
  const res = await llm.chat(buildExtractionMessages(ctx.messages, compressing, priorSummary));

  // 5. 解析容错
  const parsed = parseExtractionOutput(res.content);

  // 6+7. 去重 + 落库（单候选 try/catch：单条异常不中断批处理）
  let extracted = 0;
  let skipped = 0;
  for (const cand of parsed.candidates) {
    try {
      if (await isDuplicate(cand, session.workspaceId)) {
        skipped++;
        logger.info('记忆提取：去重跳过候选', {
          sessionId,
          kind: cand.kind,
          scope: cand.scope,
          contentPrefix: cand.content.slice(0, OVERLAP_LEN),
        });
        continue;
      }
      insertMemory({
        scope: cand.scope,
        workspaceId: cand.scope === 'workspace' ? session.workspaceId : null,
        sessionId: null, // 自动提取不落会话层（spec §6.4）
        kind: cand.kind,
        content: cand.content,
        tags: cand.tags,
        pinned: false,
        source: 'auto',
        sourceDetail: `extraction${opts?.taskId ? `:task:${opts.taskId}` : ''}`,
        confidence: AUTO_CONFIDITY,
      });
      extracted++;
    } catch (err) {
      logger.error('候选记忆落库失败，跳过该条', {
        sessionId,
        kind: cand.kind,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 8. 会话压缩：仅 >40 且 LLM 返回非空 session_summary 时 upsert
  let compressed = false;
  if (compressing && parsed.sessionSummary && parsed.sessionSummary.trim()) {
    const coveredUntil = ctx.messages[ctx.messages.length - 1]?.timestamp ?? now;
    upsertSessionSummary(sessionId, parsed.sessionSummary.trim(), coveredUntil);
    compressed = true;
  }

  // 9. 完成日志
  logger.info('记忆提取完成', {
    sessionId,
    taskId: opts?.taskId ?? null,
    totalMessages,
    extracted,
    skipped,
    compressed: compressed ? 'yes' : 'no',
  });
}

// ─── LLM 解析链（与会话命名同一取法：接待成员 → 模型解析链 → 建客户端） ──────────

/** 接待成员 = session_members.is_leader 建会快照（与 session-naming.findReceptionAgent 同源） */
function findReceptionAgent(sessionId: string): { instanceId: string } | null {
  const row = getDb()
    .prepare(
      `SELECT m.instance_id AS instanceId
       FROM session_members m
       JOIN workspace_agent_members a ON m.instance_id = a.instance_id
       WHERE m.session_id = ? AND m.is_leader = 1
       ORDER BY m.added_at ASC
       LIMIT 1`,
    )
    .get(sessionId) as { instanceId: string } | undefined;
  return row ?? null;
}

/**
 * 按解析链得出的模型建后台调用的 LLM 客户端（记忆提取 / 压缩摘要共用）。
 *   - 模型所在供应商不存在、密钥解析失败 → 返回 null 并 warn（调用方决定跳过还是报错）
 *   - 密钥经 resolveApiKey(instanceId, 实际供应商)：成员的覆盖密钥只在绑定该供应商时才用
 *     （spec 2026-12-15 §5.4——换到别的供应商的模型不会带出为原供应商录的密钥）
 *   - 后台调用无前端取消入口，流空闲超时按有界解析：30–3600s 透传，0 / null / 脏值回落 600s 兜底
 */
async function createLlmForMemberModel(input: {
  instanceId: string;
  model: ResolvedModel;
  sessionId: string;
}): Promise<LLMProvider | null> {
  const { instanceId, model, sessionId } = input;
  const provider = getProvider(model.providerId);
  if (!provider) {
    logger.warn('后台调用：模型所在供应商不存在（ghost provider），跳过', {
      sessionId,
      instanceId,
      providerId: model.providerId,
      modelName: model.modelName,
    });
    return null;
  }
  try {
    const apiKey = await resolveApiKey(instanceId, model.providerId);
    const streamIdleTimeoutMs = resolveBoundedStreamIdleTimeoutMsOverride(
      provider.streamIdleTimeoutSec,
    );
    return createLLMProvider(
      { provider: provider.platform, model: model.modelName, baseUrl: provider.baseUrl },
      apiKey,
      // 内网「仅流式」网关只接受 stream:true（非流式 400/11101）；本链同时
      // 服务记忆提取与压缩摘要，统一强制流式
      {
        forceStreaming: true,
        ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
      },
    );
  } catch (err) {
    logger.warn('后台调用：解析 API key 失败，跳过', {
      sessionId,
      instanceId,
      providerId: model.providerId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 记忆提取用的 LLM：接待成员的**成员配置模型**（成员配置 ?? 定义，经解析链
 * resolveMemberModel），**不认会话临时模型**（spec 2026-12-15 §5.3 #10、D7——会话里临时
 * 切到别的模型，记忆提取照旧用成员自己的配置）。
 * 任一环节缺失/抛错返回 null 并 warn；调用方据此静默跳过本轮提取。
 */
export async function resolveSessionLlm(sessionId: string): Promise<LLMProvider | null> {
  const reception = findReceptionAgent(sessionId);
  if (!reception) {
    logger.warn('记忆提取：会话无接待成员（is_leader），跳过', { sessionId });
    return null;
  }
  const model = resolveMemberModel(reception.instanceId);
  if (!model) {
    logger.warn('记忆提取：接待成员没有配置模型（成员配置与定义都没有），跳过', {
      sessionId,
      instanceId: reception.instanceId,
    });
    return null;
  }
  return createLlmForMemberModel({
    instanceId: reception.instanceId,
    model,
    sessionId,
  });
}

/**
 * 压缩摘要用的 LLM：**发起该回合的成员在本会话的实际模型**（会话临时 ?? 成员配置 ??
 * 定义，经解析链 resolveTurnModel；spec 2026-12-15 §5.3 #11、D7——回合用哪个模型跑，
 * 摘要就用哪个模型生成）。成员三层都没有模型、供应商不存在、密钥解析失败 → null；
 * 调用方（compaction/service）转显式报错「未配置可用模型服务」。
 */
export async function resolveTurnLlm(sessionId: string, instanceId: string): Promise<LLMProvider | null> {
  const model = resolveTurnModel(sessionId, instanceId);
  if (!model) {
    logger.warn('压缩摘要：成员在本会话没有可用模型（会话临时、成员配置、定义三层都没有），跳过', {
      sessionId,
      instanceId,
    });
    return null;
  }
  return createLlmForMemberModel({ instanceId, model, sessionId });
}

// ─── prompt 拼装 ─────────────────────────────────────────────────────────────

function buildExtractionMessages(
  messages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>,
  compressing: boolean,
  priorSummary: string | null,
): LLMMessage[] {
  const transcript = messages
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content.slice(0, TRANSCRIPT_LINE_MAX)}`)
    .join('\n');

  const summaryField = compressing ? ',"session_summary":"..."' : '';
  const summaryRules = compressing
    ? `- session_summary：用不超过 200 字的中文总结整个会话（目标/已做决策/未完成事项/关键文件与标识符）
- 若提供了既有摘要，请在既有基础上融合续写为一份完整摘要（不是追加两段独立摘要）`
    : '本会话消息数未达压缩阈值，不要输出 session_summary 字段';

  const system =
    `你是记忆提取器，分析对话窗口提取值得长期保留的用户偏好与新知识${compressing ? '，并为长会话生成滚动摘要' : ''}。
只输出一个 JSON 对象，不要任何解释、Markdown 代码块或其他文本，格式：
{"memories":[{"kind":"preference|knowledge|summary","content":"...","tags":["..."],"scope":"global"|"workspace"}]${summaryField}}
提取规则（ADD-only）：
- 只提取新信息：只产候选记忆，绝不输出更新或删除既有记忆的指令
- kind 白名单：preference=用户偏好；knowledge=事实知识；summary=任务/阶段要点
- scope：跨项目通用的偏好/知识选 global，仅与当前项目相关选 workspace（缺省 workspace）
- content 为简洁中文陈述句；没有值得提取的内容时 memories 为空数组
${summaryRules}`;

  const userSections: string[] = [];
  if (priorSummary) {
    userSections.push(`既有会话摘要（融合续写基础）：\n${priorSummary}`);
  }
  userSections.push(`对话窗口（按时间升序，共 ${messages.length} 条）：\n${transcript}`);
  if (compressing) {
    userSections.push('请同时输出 session_summary 字段。');
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: userSections.join('\n\n') },
  ];
}

// ─── 解析（平衡块 + 逐对象扫描 salvage） ─────────────────────────────────────

interface ExtractedCandidate {
  kind: 'preference' | 'knowledge' | 'summary';
  content: string;
  tags: string[];
  scope: 'global' | 'workspace';
}

interface ParsedExtraction {
  candidates: ExtractedCandidate[];
  sessionSummary: string | null;
}

const ALLOWED_KINDS: ReadonlySet<ExtractedCandidate['kind']> = new Set([
  'preference',
  'knowledge',
  'summary',
]);

function parseExtractionOutput(raw: string): ParsedExtraction {
  // 优先：首个平衡 {...} 块直接 JSON.parse（覆盖纯 JSON 与含噪声的合法 JSON）
  const block = extractFirstBalancedBlock(raw);
  if (block !== null) {
    try {
      const obj = JSON.parse(block) as unknown;
      if (isRecord(obj)) {
        // memories 必须是数组才按外层结构收货（P3 M-1）：合法 JSON 但 memories 非数组
        // （LLM 写错形态）时不能直接返回空——候选继续走 fallback 扫描 salvage
        if (Array.isArray(obj.memories)) {
          const sessionSummary =
            typeof obj.session_summary === 'string' && obj.session_summary.trim()
              ? obj.session_summary
              : null;
          return {
            candidates: obj.memories.flatMap(coerceCandidate).filter((c): c is ExtractedCandidate => c !== null),
            sessionSummary,
          };
        }
        // 外层 JSON 合法 → session_summary 仍可信（>40 压缩路径不因 memories 形态错误丢摘要）；
        // 候选交给 fallback 扫描
        if (typeof obj.session_summary === 'string' && obj.session_summary.trim()) {
          return { candidates: scanCandidates(raw), sessionSummary: obj.session_summary };
        }
      }
    } catch {
      // 平衡块 parse 失败 → 落 fallback 逐对象扫描（spec §6.4 解析容错）
    }
  }
  return { candidates: scanCandidates(raw), sessionSummary: null };
}

/** fallback：扫描全部平衡对象，挑选含 kind 的（内层 memory 对象） */
function scanCandidates(raw: string): ExtractedCandidate[] {
  return scanBalancedObjects(raw).flatMap((obj) => {
    const cand = isRecord(obj) ? coerceCandidate(obj) : null;
    return cand ? [cand] : [];
  });
}

/** 抽取首个顶层平衡 {...} 块（含 JSON 字符串转义处理） */
function extractFirstBalancedBlock(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inStr = false; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * 扫描全文中所有平衡 {...} 块并尝试 JSON.parse 每一个（fault-tolerant salvage）。
 *
 * 实现要点：对每个 `{` 位置独立计算其深度归零的闭合位置（最近 `}`）。
 * 外层对象 close 会包裹内层对象——内层 slice 落在外层 slice 内部——但每个 slice
 * 独立 JSON.parse，外层坏 JSON 不会污染内层合法对象的提取。
 * 重复扫描同样安全（同一内层对象至多贡献一次有效结果）。
 */
function scanBalancedObjects(text: string): unknown[] {
  const results: unknown[] = [];
  const seen: Set<number> = new Set();
  let idxStart = 0;
  while (idxStart < text.length) {
    const start = text.indexOf('{', idxStart);
    if (start === -1) break;
    if (seen.has(start)) { idxStart = start + 1; continue; }
    const close = matchClosingBrace(text, start);
    if (close === -1) break;
    seen.add(start);
    const slice = text.slice(start, close + 1);
    try {
      const parsed = JSON.parse(slice) as unknown;
      if (isRecord(parsed)) results.push(parsed);
    } catch {
      // 单块坏 JSON 静默丢弃，继续
    }
    idxStart = start + 1;
  }
  return results;
}

/** 找与 text[start] 匹配的 '}' 位置（处理字符串与转义） */
function matchClosingBrace(text: string, start: number): number {
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') { inStr = false; }
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验并归一化单个候选：kind 白名单、content 非空、tags 字符串数组、scope 缺省 workspace */
function coerceCandidate(raw: unknown): ExtractedCandidate | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind;
  if (typeof kind !== 'string' || !ALLOWED_KINDS.has(kind as ExtractedCandidate['kind'])) return null;
  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) return null;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string')
    : [];
  const scope: ExtractedCandidate['scope'] = raw.scope === 'global' ? 'global' : 'workspace';
  return { kind: kind as ExtractedCandidate['kind'], content, tags, scope };
}

// ─── 去重（BM25 + 包含关系） ─────────────────────────────────────────────────

async function isDuplicate(cand: ExtractedCandidate, workspaceId: string): Promise<boolean> {
  const prefix = cand.content.slice(0, DEDUP_PREFIX_LEN);
  if (!prefix) return false;
  // 无 touch 检索（P3 I-1）：去重探测不得递增 use_count/last_used_at（污染陈旧度信号）
  const hits = await getMemoryProvider().searchMemories(
    prefix,
    { workspaceId, sessionId: null },
    DEDUP_HITS,
    { touch: false },
  );
  const candHead = cand.content.slice(0, OVERLAP_LEN);
  // top3 逐条双向包含判定（P3 M-5）：任一命中即重复（重复条目未必排首位）
  return hits.some((hit) => {
    const hitHead = hit.content.slice(0, OVERLAP_LEN);
    return hit.content.includes(candHead) || cand.content.includes(hitHead);
  });
}

// ─── 直接 SQL 辅助（spec §6.4 需要的 totalMessages / priorSummary） ───────────

function countSessionMessages(sessionId: string): number {
  const row = getDb()
    .prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?')
    .get(sessionId) as { n: number };
  return row.n;
}

function readPriorSummary(sessionId: string): string | null {
  const row = getDb()
    .prepare('SELECT summary FROM session_summaries WHERE session_id = ?')
    .get(sessionId) as { summary: string } | undefined;
  return row?.summary ?? null;
}

/** 会话滚动摘要 upsert（extraction 与 /compact 命令共用；SQL 语义与 v2.2 一致） */
export function upsertSessionSummary(sessionId: string, summary: string, coveredUntil: number): void {
  getDb()
    .prepare(
      `INSERT INTO session_summaries (session_id, summary, covered_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         summary = excluded.summary,
         covered_until = excluded.covered_until,
         updated_at = excluded.updated_at`,
    )
    .run(sessionId, summary.slice(0, SUMMARY_MAX_LEN), coveredUntil, Date.now());
}

/**
 * 取最近 WINDOW_LIMIT 条会话消息（spec §6.4「最近 50 条」窗口），保持 ASC 时间序。
 * 实现：直接 SQL `ORDER BY created_at DESC LIMIT WINDOW_LIMIT` 取最新 N 条，
 * 再反转保 ASC 与 provider getConversationContext 同款形态。sender → role 映射
 * 复用 context-map.messageToContext 共享启发式（P3 M-7：与 sqlite-provider 单点同源）。
 * system 行（spec §5.5 系统管道噪声）在行循环处跳过——A12 调用点分流：
 * messageToContext 被 provider 上下文与 /compact 序列化共用，不能在共享映射里改。
 */
async function fetchLatestWindow(sessionId: string): Promise<ConversationContext> {
  const rows = getDb()
    .prepare(
      `SELECT sender, body, created_at AS createdAt FROM messages WHERE session_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .all(sessionId, WINDOW_LIMIT) as Array<{ sender: string; body: string; createdAt: number }>;
  const messages = rows
    .reverse()
    .filter((r) => r.sender !== 'system')
    .map(messageToContext);
  return { messages };
}