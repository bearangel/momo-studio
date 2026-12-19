// electron/src/main/im/session-naming.ts
//
// 会话动态命名服务（v25 Task 8，spec §4.5 / D4）——两段式命名：
//   1. applyFirstMessageTitle：首条用户消息落库后，截断占位
//      （去换行后前 20 字）。只在「占位态」（title=新会话 且 title_auto=1）
//      生效；title_auto 保持 1，给 LLM 替换留通道（截断标题本身也是占位）。
//   2. scheduleLlmTitle：接待 agent（is_leader 快照）首次 final 后 fire-and-forget，
//      用接待成员的成员配置模型（成员配置 ?? 定义，经解析链；不认会话临时模型）生成
//      ≤12 字中文标题替换；
//      rename 守卫 `WHERE title_auto=1` 是竞态锁——changes=0 即用户已手动
//      改名 / 另一次命名已生效，放弃。
//
// 接线说明：两函数的调用点（消息落库后 / 首次 final 后）由 Task 9 路由改造接入，
// 本模块只负责命名语义本身。
import { getDb } from '../storage/db';
import { getSession } from '../storage/sessions/repo';
import { getMessage, listMessagesBySession } from '../storage/messages/repo';
// 模型解析链（叶子模块；传递依赖不含本模块，不构成环）
import { resolveMemberModel } from '../agent/member-model';
import { getProvider, resolveBoundedStreamIdleTimeoutMsOverride } from '../agent/provider-crud';
import { resolveApiKey } from '../agent/spawn-helpers';
import { createLLMProvider, type LLMMessage } from '../agent/llm-provider';
import { logger } from '../logger';

/** 占位标题：与 session-ops 同源 re-export（单一真相，防两处字面量漂移） */
export { PLACEHOLDER_TITLE } from './session-ops';
import { PLACEHOLDER_TITLE } from './session-ops';

/** 截断占位长度（spec §4.5：首条消息前 20 字符） */
const TRUNCATE_LIMIT = 20;
/** 首次回复摘录长度（仅控制 prompt 体积） */
const REPLY_EXCERPT_LIMIT = 200;

/**
 * 首条用户消息截断占位。守卫语义（AND，缺一不可）：
 *   - title_auto=1：用户未手动改名、LLM 未替换过
 *   - title=占位：截断尚未发生过（首条消息语义，重复调用不覆盖）
 * 两个条件同时满足才更新；title_auto 保持 1（LLM 仍可接管替换）。
 */
export function applyFirstMessageTitle(sessionId: string, body: string): void {
  const truncated = truncateForTitle(body);
  if (!truncated) return; // 空消息保持占位（空串/纯空白/纯换行）
  getDb()
    .prepare(
      `UPDATE sessions SET title = ?, updated_at = ?
       WHERE id = ? AND title_auto = 1 AND title = ?`,
    )
    .run(truncated, Date.now(), sessionId, PLACEHOLDER_TITLE);
}

/** 去换行后取前 20 字符；首尾空白剔除，结果为空则返回空串（调用方跳过） */
function truncateForTitle(body: string): string {
  return body
    .replace(/[\r\n]/g, '')
    .slice(0, TRUNCATE_LIMIT)
    .trim();
}

/**
 * LLM 异步命名（fire-and-forget）。内部 catch 全部错误静默（logger.warn），
 * 永不向调用方抛出/拒绝——命名失败不影响会话主流程。
 * 失败时写稳定回退名（OBS-2）：消息原文截断（可能含命令标记）只是临时占位，
 * 不得充当永久标题。
 */
export function scheduleLlmTitle(sessionId: string): void {
  void generateLlmTitle(sessionId).catch((err: unknown) => {
    logger.warn('LLM 会话命名失败（回退稳定名）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    applyFallbackTitle(sessionId);
  });
}

/** 命名失败稳定回退名：「新会话 · YYYY-MM-DD」（前缀与占位标题同源） */
function fallbackTitle(): string {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  return `${PLACEHOLDER_TITLE} · ${now.getFullYear()}-${mm}-${dd}`;
}

/**
 * 命名失败回退（OBS-2）：LLM 命名失败时把标题换成稳定回退名。守卫沿用
 * stage-2 竞态锁（title_auto=1）——用户已手动命名则 0 行命中放弃；title_auto
 * 保持 1：回退名本身仍是占位（与 stage-1 截断同语义），后续 leader final
 * 可再次触发 LLM 命名接管。写失败仅 warn（命名永不影响会话主流程）。
 */
function applyFallbackTitle(sessionId: string): void {
  try {
    getDb()
      .prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title_auto = 1`)
      .run(fallbackTitle(), Date.now(), sessionId);
  } catch (err) {
    logger.warn('会话命名回退写入失败（不影响会话）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function generateLlmTitle(sessionId: string): Promise<void> {
  const session = getSession(sessionId);
  if (!session || !session.titleAuto) return; // 会话不存在 / 用户已命名 → 无需 LLM

  const reception = findReceptionAgent(sessionId);
  if (!reception) {
    logger.warn('LLM 会话命名：会话无接待成员（is_leader），跳过', { sessionId });
    return;
  }

  // 接待成员的成员配置模型（成员配置 ?? 定义，经解析链 resolveMemberModel）——不认会话
  // 临时模型（spec 2026-12-15-member-session-model-override §5.3 #10：会话里临时切到别的
  // 模型，命名照旧用成员自己的配置）
  const model = resolveMemberModel(reception.instanceId);
  if (!model) {
    logger.warn('LLM 会话命名：接待成员没有配置模型（成员配置与定义都没有），跳过', {
      sessionId,
      instanceId: reception.instanceId,
    });
    return;
  }
  const provider = getProvider(model.providerId);
  if (!provider) {
    logger.warn('LLM 会话命名：供应商不存在（ghost provider），跳过', {
      sessionId,
      providerId: model.providerId,
    });
    return;
  }

  const messages = listMessagesBySession(sessionId);
  const firstUser = messages.find((m) => m.sender === 'owner');
  if (!firstUser) {
    logger.warn('LLM 会话命名：无首条用户消息，跳过', { sessionId });
    return;
  }
  const firstReply = messages.find((m) => m.sender !== 'owner');

  // 接待成员的模型链：解析链得出的模型 → model_providers(platform/baseUrl)；
  // key 解析复用生产 resolveApiKey，传**实际使用的供应商**（成员的覆盖密钥只在绑定
  // 该供应商时才用，spec §5.4）
  const apiKey = await resolveApiKey(reception.instanceId, model.providerId);
  // 后台标题生成无前端取消入口，按有界解析：30–3600s 透传，0 / null / 脏值回落 600s 兜底（spec §5.2）
  const streamIdleTimeoutMs = resolveBoundedStreamIdleTimeoutMsOverride(
    provider.streamIdleTimeoutSec,
  );
  const llm = createLLMProvider(
    { provider: provider.platform, model: model.modelName, baseUrl: provider.baseUrl },
    apiKey,
    // 内网「仅流式」网关只接受 stream:true（非流式 400/11101），标题生成
    // 属后台调用，强制流式后由 provider 聚合为一次性响应
    {
      forceStreaming: true,
      ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    },
  );
  const res = await llm.chat(buildTitleMessages(firstUser.body, firstReply?.body ?? null));

  const title = sanitizeLlmTitle(res.content);
  if (!title) {
    applyFallbackTitle(sessionId); // LLM 输出空白 → 视为失败，稳定回退名接管
    return;
  }

  // 竞态锁：title_auto 已被置 0（用户手动改名 / 另一次命名已生效）则 0 行命中，放弃
  getDb()
    .prepare(
      `UPDATE sessions SET title = ?, title_auto = 0, updated_at = ?
       WHERE id = ? AND title_auto = 1`,
    )
    .run(title, Date.now(), sessionId);
}

/**
 * 接待成员 final 钩子（Task 9 接线入口，spec §4.5「接待 agent 首次回复 final 后」）：
 * stream-relay 在 eventType='final' 事件落库后回调（router-bootstrap 注册）。
 * 仅当该 final 所属消息的 sender 是会话 leader 成员的 agent_user_id 时触发
 * scheduleLlmTitle——@ 直答成员 / dispatch 子 agent 的 final 不触发。
 * scheduleLlmTitle 内部守卫（title_auto=1 等）保证重复触发幂等、成功后不再覆盖。
 * 本函数永不抛错（DB 异常仅 warn）——命名失败不影响会话主流程。
 */
export function onLeaderFinal(messageId: string): void {
  try {
    const msg = getMessage(messageId);
    if (!msg) return;
    const leader = getDb()
      .prepare(
        `SELECT a.agent_user_id AS agentUserId
         FROM session_members m
         JOIN workspace_agent_members a ON m.instance_id = a.instance_id
         WHERE m.session_id = ? AND m.is_leader = 1
         ORDER BY m.added_at ASC
         LIMIT 1`,
      )
      .get(msg.sessionId) as { agentUserId: string } | undefined;
    if (!leader || msg.sender !== leader.agentUserId) return;
    scheduleLlmTitle(msg.sessionId);
  } catch (err) {
    logger.warn('接待 final 命名钩子失败（不影响会话）', {
      messageId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 接待成员 = session_members.is_leader 建会快照（spec §3.3） */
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

/** 极简 prompt：首条用户消息 + 首次回复摘录 → ≤12 字中文标题，只输出标题 */
function buildTitleMessages(userBody: string, replyBody: string | null): LLMMessage[] {
  const excerpt =
    replyBody === null
      ? null
      : replyBody.replace(/[\r\n]/g, '').slice(0, REPLY_EXCERPT_LIMIT);
  const content =
    excerpt === null
      ? `用户消息：${userBody}`
      : `用户消息：${userBody}\n首次回复：${excerpt}`;
  return [
    {
      role: 'system',
      content: '为以下对话生成一个不超过12个字的中文标题，只输出标题本身，不要解释、引号或标点。',
    },
    { role: 'user', content },
  ];
}

/** LLM 输出规整：trim + 折叠空白；空结果返回空串（调用方放弃） */
function sanitizeLlmTitle(raw: string): string {
  const title = raw.replace(/\s+/g, ' ').trim();
  return title.length > 0 ? title : '';
}
