// electron/src/main/compaction/service.ts
//
// 主进程 CompactionService（spec §4.3，压缩改造 Task 3）：
//   - generateCompaction：结构化摘要生成（prior 自读 session_compactions 滚动合并）
//   - upsertSessionCompaction / getSessionCompaction：session_compactions 表读写
//     （migration v30；与 session_summaries 的 extraction 背景摘要语义分离）
//
// 设计要点：
//   - 失败一律 throw 中文错误（显式路径显式反馈）——/compact 命令路径直接透传给
//     renderer；子进程 IPC 路径由 runtime-spawner 分支捕获后回写 ok:false
//   - covered_until 由调用方决定（/compact 命令传最后被覆盖消息 createdAt；子进程
//     请求自带尾部起始消息 createdAt）——本模块不猜测游标语义
//   - LLM 解析链复用 extraction 的 resolveTurnLlm：跟随**发起本次压缩的成员在本会话的
//     实际模型**（会话临时 ?? 成员配置 ?? 定义，spec 2026-12-15-member-session-model-
//     override §5.3 #11 / D7——回合用哪个模型跑，摘要就用哪个模型生成；不引入 compaction
//     专用模型）。两个调用方各自给出成员：子进程压缩请求 = 发起请求的子进程所属成员
//     （runtime-spawner），/compact 命令没有发起回合 = 会话接待成员（session-service）

import { getDb } from '../storage/db';
import { resolveTurnLlm } from '../memory/extraction';
import { buildCompactionMessages } from './prompt';

/**
 * 结构化压缩摘要长度帽（spec §4.3 — 五节结构化摘要）。
 *
 * 解耦于 extraction 背景摘要的 SUMMARY_MAX_LEN = 500——结构化模板要求保留精确
 * 路径/符号/命令/错误串（spec §4.1），需要更大预算；extraction 的「背景摘要」
 * 是用户偏好摘要，不约束上述字段。两个常量并存，按用途各取。
 */
export const COMPACTION_SUMMARY_MAX_LEN = 4_000;

/** 会话压缩摘要行（session_compactions 单行 upsert 的读形状） */
export interface SessionCompaction {
  summary: string;
  /** 已被摘要覆盖的最后一条消息 createdAt（毫秒）——历史收缩游标 */
  coveredUntil: number;
}

/** 主进程 → 子进程的压缩结果线协议形状（spec §4.4；消费方 runtime-entry 按宽松形状解析） */
export interface CompactionResultMsg {
  type: 'compaction:result';
  /** 配对键：compaction:request 生成并由结果原样回传（单点生成沿线透传） */
  streamSessionId: string;
  ok: boolean;
  summary?: string;
  error?: string;
}

/**
 * 读取会话压缩摘要（prior）。不存在返回 null。
 */
export function getSessionCompaction(sessionId: string): SessionCompaction | null {
  const row = getDb()
    .prepare('SELECT summary, covered_until AS coveredUntil FROM session_compactions WHERE session_id = ?')
    .get(sessionId) as SessionCompaction | undefined;
  return row ?? null;
}

/**
 * 会话压缩摘要 upsert（每会话单行；ON CONFLICT 整行替换）。
 * summary 落库前截断到 COMPACTION_SUMMARY_MAX_LEN 硬帽（防 LLM 异常超长输出）。
 */
export function upsertSessionCompaction(sessionId: string, summary: string, coveredUntil: number): void {
  getDb()
    .prepare(
      `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         summary = excluded.summary,
         covered_until = excluded.covered_until,
         updated_at = excluded.updated_at`,
    )
    .run(sessionId, summary.slice(0, COMPACTION_SUMMARY_MAX_LEN), coveredUntil, Date.now());
}

/** generateCompaction 的入参 */
export interface CompactionInput {
  sessionId: string;
  /** 已序列化的头部对话（serializeMessages 产出） */
  conversation: string;
  /**
   * 发起本次压缩的成员（workspace_agent_members.instance_id）：摘要跟随它在**本会话**的
   * 实际模型（会话临时 ?? 成员配置 ?? 定义）。子进程的压缩请求传发起请求的子进程所属
   * 成员；/compact 命令没有发起回合，传会话接待成员（没有接待成员时传空串——三层都
   * 解析不出模型，按「未配置可用模型服务」报错）。
   */
  instanceId: string;
}

/**
 * 生成结构化压缩摘要（spec §4.3）。
 *
 * 流程：读 prior（getSessionCompaction）→ resolveTurnLlm（null → throw 指向
 * 模型服务配置）→ buildCompactionMessages（system + user；prior 滚动合并指令）→
 * llm.chat → 空/失败 throw → slice(0, COMPACTION_SUMMARY_MAX_LEN) 硬帽。
 *
 * 注意：本函数只生成不落库——covered_until 由调用方决定后自行 upsert。
 */
export async function generateCompaction(input: CompactionInput): Promise<{ summary: string }> {
  const prior = getSessionCompaction(input.sessionId);

  const llm = await resolveTurnLlm(input.sessionId, input.instanceId);
  if (!llm) {
    throw new Error('未配置可用模型服务（设置 → 模型服务），无法生成压缩摘要');
  }

  const messages = buildCompactionMessages({
    conversation: input.conversation,
    ...(prior ? { previousSummary: prior.summary } : {}),
  });

  let summary: string;
  try {
    const res = await llm.chat(messages);
    summary = res.content.trim();
  } catch (err) {
    throw new Error(`压缩摘要生成失败：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!summary) {
    throw new Error('压缩摘要生成为空，请重试');
  }

  return { summary: summary.slice(0, COMPACTION_SUMMARY_MAX_LEN) };
}

// ─── C2：压缩后技能引用清单（spec 2026-12-24 §5.2） ─────────────────────────────

/** 压缩摘要时收集到的一条技能引用（slug 唯一、name 为展示名） */
export interface CompactedSkillRef {
  slug: string;
  name: string;
}

/** 清单默认条数上限（按最近出现优先保留，防长会话无限增长） */
const COMPACTED_SKILL_REFS_DEFAULT_LIMIT = 12;

/** 宽松解析 JSON 对象；解析失败 / 非对象（含数组）返回 null（调用方静默跳过） */
function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 从 skills 候选数组里提取 { slug, name }：
 *   - skills 非数组 → 空
 *   - 元素非对象 / slug 非非空字符串 → 跳过
 *   - name 非字符串或空串 → 回落 slug
 * 任何形状不符静默跳过、绝不抛。
 */
function extractSkillRefs(rawSkills: unknown): Array<{ slug: string; name: string }> {
  if (!Array.isArray(rawSkills)) return [];
  const out: Array<{ slug: string; name: string }> = [];
  for (const item of rawSkills) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const slug = record.slug;
    if (typeof slug !== 'string' || slug === '') continue;
    const rawName = record.name;
    const name = typeof rawName === 'string' && rawName !== '' ? rawName : slug;
    out.push({ slug, name });
  }
  return out;
}

/**
 * 扫被摘要覆盖（created_at ≤ coveredUntil）的历史，收集 @ 过的技能引用（slug + name）。
 *
 * 数据源两处（真实 DB 读；任何 JSON 解析失败 / 形状不符静默跳过、绝不抛）：
 *   1. messages.context_json.skills（owner / 投递消息行），时间 = 行 created_at
 *   2. message_events（event_type='steer'）payload.context.skills，时间 = 事件 created_at
 *
 * 合并后以 slug 去重（保留最近一次的 name 与时间）；按最近出现时间倒序取前 limit 条
 * （缺省 12），再反转成正序（最早 → 最近）返回。
 */
export function collectCompactedSkillRefs(
  sessionId: string,
  coveredUntil: number,
  limit: number = COMPACTED_SKILL_REFS_DEFAULT_LIMIT,
): CompactedSkillRef[] {
  const db = getDb();
  const collected: Array<{ slug: string; name: string; ts: number }> = [];

  // 来源 1：messages.context_json.skills
  const messageRows = db
    .prepare(
      `SELECT created_at AS ts, context_json AS contextJson FROM messages
       WHERE session_id = ? AND created_at <= ? AND context_json IS NOT NULL
       ORDER BY created_at ASC`,
    )
    .all(sessionId, coveredUntil) as Array<{ ts: number; contextJson: string }>;
  for (const row of messageRows) {
    const context = parseJsonObject(row.contextJson);
    if (!context) continue;
    for (const ref of extractSkillRefs(context.skills)) collected.push({ ...ref, ts: row.ts });
  }

  // 来源 2：steer 事件 payload.context.skills
  const eventRows = db
    .prepare(
      `SELECT e.created_at AS ts, e.payload_json AS payloadJson
       FROM message_events e JOIN messages m ON m.id = e.message_id
       WHERE m.session_id = ? AND e.event_type = 'steer' AND e.created_at <= ?
       ORDER BY e.created_at ASC, e.id ASC`,
    )
    .all(sessionId, coveredUntil) as Array<{ ts: number; payloadJson: string }>;
  for (const row of eventRows) {
    const payload = parseJsonObject(row.payloadJson);
    if (!payload) continue;
    const context = payload.context;
    if (typeof context !== 'object' || context === null || Array.isArray(context)) continue;
    for (const ref of extractSkillRefs((context as Record<string, unknown>).skills)) {
      collected.push({ ...ref, ts: row.ts });
    }
  }

  // slug 去重：保留最近一次（ts 更大者；同刻以后出现者为准，name 也取最近）
  const latestBySlug = new Map<string, { slug: string; name: string; ts: number }>();
  for (const ref of collected) {
    const prev = latestBySlug.get(ref.slug);
    if (prev === undefined || ref.ts >= prev.ts) latestBySlug.set(ref.slug, ref);
  }

  // 最近优先取前 limit 条（时间倒序），再反转回正序（最早 → 最近）
  // limit 非有限值（NaN / Infinity 等）→ 回落默认 12 条，避免 slice(0, NaN) 静默清空
  const effectiveLimit = Number.isFinite(limit) ? limit : COMPACTED_SKILL_REFS_DEFAULT_LIMIT;
  const maxCount = Math.max(0, Math.floor(effectiveLimit));
  const ordered = [...latestBySlug.values()].sort((a, b) => b.ts - a.ts);
  return ordered
    .slice(0, maxCount)
    .reverse()
    .map((r) => ({ slug: r.slug, name: r.name }));
}

/**
 * 把技能引用清单追加到摘要末尾；清单为空 → 原样返回 summary。
 *
 * 预算规则（spec 2026-12-24 §5.2）：摘要总长仍守 COMPACTION_SUMMARY_MAX_LEN（4,000 字符）——
 * 摘要正文预算 = 上限 − 分隔符（`\n\n`）− 清单块长度；追加清单后若超出，截的是 LLM 摘要
 * 正文的尾部，清单块整块保留（结果长度 ≤ 上限）。返回的 finalSummary 即 upsert / 回传 /
 * ack 同一份（现场摘要与落库摘要同文；upsertSessionCompaction 自身的 slice 因此不会再截掉块）。
 *
 * 不读旧 summary 里是否已有块——调用方只传 generateCompaction 的新摘要，每次从 DB
 * 重算（covered_until 单调递增，清单是「本会话至此被覆盖历史里 @ 过的技能」的累计
 * 去重，连续压缩不叠加块）。
 */
export function appendCompactedSkillRefs(summary: string, sessionId: string, coveredUntil: number): string {
  const refs = collectCompactedSkillRefs(sessionId, coveredUntil);
  if (refs.length === 0) return summary;
  const items = refs
    .map((r) => (r.name !== '' && r.name !== r.slug ? `${r.name}（${r.slug}）` : r.slug))
    .join('、');
  const block = `[压缩时移出上下文的技能引用] ${items}。这些技能已随被摘要的历史移出当前上下文，完整指令不在上下文中；若其中某项仍在本会话生效（如流程规范、检查清单），请再次 @ 该技能引用它，或调用 loadSkill 重新加载。`;
  const sep = '\n\n';
  const baseBudget = Math.max(0, COMPACTION_SUMMARY_MAX_LEN - sep.length - block.length);
  const base = summary.length <= baseBudget ? summary : summary.slice(0, baseBudget);
  return `${base}${sep}${block}`;
}
