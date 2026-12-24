// electron/src/main/agent/turn-reconstructor.ts
//
// 回合重建器（v2.6.0 断点续跑 §5.3 核心纯函数）。
//
// 职责：中断流的 message_events → LLMMessage[] 重建段。重启恢复时由
// task/resume.ts 调用，把断点回合的已发生内容（文本 / 工具对 / steer）
// 还原成 runChatLoop 可接续的 messages 形状——已完成工具对 verbatim 保留
// 不重跑；孤儿 tool_call（有 call 无 result，含 dispatch）合成中断 result
// 补齐协议对，LLM 看到事实自行决策是否重试。
//
// 纯读取（零写入）、同步。任何异常整体降级 degenerate（安全方向——
// 重建失败等价全新回合，见 spec §5.3 降级阶梯）。
//
// v2.8.0：事件聚合状态机抽为可复用辅助（createAssistantRoundAggregator），
// 与子会话重建器（sub-history-reconstructor）共享聚合语义，不复制代码。
//
// 重建形状对齐 runChatLoop 自身的 messages 组装（协议保真）：
//   - 一轮 LLM 输出 = 单条 assistant 消息（content=本轮累积文本，
//     toolCalls=本轮全部调用，runtime-entry:841）
//   - 每个工具调用 = 紧随的一条 role='tool' 消息（content=结果字符串，
//     toolCallId=call id，按原 call 顺序）
//   - steer drain = { role:'user', content:'[用户中途补充] <body 或 renderTurnBody(body, context)>' }
//     （runtime-entry drain 同语义；展开按重建模式分流——resume 同回合全量重放展开、
//      session 后续回合重建只重放 skills（按引用重展开），其余引用仍一次性——spec 2026-12-24）
//
// 事件形态（照抄 stream-relay.routeChunkToBuffer 落库映射）：
//   text → text_delta{delta}；tool_call → tool_call_start{callId,toolName,args}
//   tool_result → tool_call_result{callId,result,success}；steer → steer{body, context?, receipt?, respond?}，
//   只有带 respond / receipt 的 drain 项落库
//   （2026-12-16 前转发白名单漏 'steer'，生产链从未落库；自此只落两类）
//   thinking / todo_update / status_change / final / message_roll /
//   segment_boundary / 未知 kind → 跳过（不进 LLM 上下文 / 前向兼容）
import type { LLMMessage, LLMToolCall } from './llm-provider';
import { repairDanglingToolCalls } from './llm-history-repair';
import type { SteerReplayItem, ExpandedImageItem } from './runtime-config';
import { renderTurnBody, isExpandedContext } from './turn-context';
import {
  expandMessageContext,
  expandSkillsForHistory,
  MAX_IMAGES_PER_REQUEST,
} from '../im/context-expander';
import { logger } from '../logger';
import { getDb } from '../storage/db';
import {
  getMessageByStreamSessionId,
  listMessagesByStreamSessionId,
  listRecentMessagesBySession,
  type MessageRow,
} from '../storage/messages/repo';
import { TOOL_RESULT_MAX_LEN, TRUNCATED_MARKER } from '../compaction/serialize';
import { listEventsByMessage, type MessageEventRow } from '../storage/messages/events-repo';
import { mapsToUserRole } from './sender-role';
// 回执结构化标记的解析 / 校验单源（AL 补充 7）：读侧不再自抄四枚举——
// context_json 标记与 steer 载荷内嵌标记都走 receipt-meta 的解析器，
// 写侧将来加枚举值时读侧自动跟进（不会静默判假）
import { parseReceiptMeta, parseSteerReceiptMeta, parseHandoffMeta, receiptInjectLabel } from './receipt-meta';
import { receiptIdentity } from './receipt-delivery';
import { steerEventRendersRow } from './steer-evidence';
import type { MessageContext } from '../../../../renderer/src/ipc/types';

/** 孤儿 tool_call（中断时未回 result）的合成 tool result 文案 */
export const INTERRUPTED_TOOL_RESULT =
  '[执行中断：进程重启，该工具未完成或结果未知。请自行判断是否重试]';

/** 重建结果（spec §5.3） */
export interface RebuiltTurn {
  /** 本轮重建段（不含 system / 前轮 convCtx）；首条 = 原 user 消息 */
  messages: LLMMessage[];
  /** 已消耗工具预算（= 已发出 tool_call 事件数） */
  toolCallsUsed: number;
  /** 中断前未消费的中途补充（随恢复载荷重放进 pendingSteers；原文+context 元数据，消费点渲染） */
  steers: SteerReplayItem[];
  /** true = 本轮尚无任何 assistant 输出（等价全新回合） */
  degenerate: boolean;
}

/** 全空降级形态（流行不存在 / 重建抛错的统一兜底；每次新对象防调用方改动污染） */
function emptyDegenerate(): RebuiltTurn {
  return { messages: [], toolCallsUsed: 0, steers: [], degenerate: true };
}

/** 本轮已开（可能已配对）的工具调用 */
interface PendingCall {
  call: LLMToolCall;
  /** 已配对的 result 内容；null = 未配对（流末合成中断文案） */
  result: string | null;
}

/**
 * 单 assistant 轮聚合状态机（可复用聚合辅助）。
 *
 * v2.8.0 从 rebuildTurn 内联状态抽出：rebuildTurn 自身与子会话重建器
 * （sub-history-reconstructor）共享同一事件聚合语义——text_delta 拼接 /
 * tool_call+tool_result 按 callId 配对 / 孤儿 call 流末合成
 * INTERRUPTED_TOOL_RESULT / 其余事件类型一律跳过（前向兼容）。
 *
 * 轮边界（closeRound 语义，对齐 runChatLoop 的 messages 组装序）：
 *   - text_delta 出现在本轮 tool 活动之后 = 新一轮开始（先收口再累积）
 *   - 调用方显式收口（steer drain / followup user 追问 / 链末 flush）
 *
 * appendMessage 供调用方在轮间插入非 assistant 产出的消息（回合起始
 * user / steer 补充 / followup 追问），保持链内时序。
 */
export interface AssistantRoundAggregator {
  /** 送入一个事件（text_delta / tool_call_start / tool_call_result；其余跳过） */
  push(ev: MessageEventRow): void;
  /** 收口当前轮：assistant(toolCalls) + 逐 call tool 消息；幂等（空轮无输出） */
  closeRound(): void;
  /** 追加非 assistant 产出的消息（user 起始 / steer 补充 / followup 追问） */
  appendMessage(m: LLMMessage): void;
  /** 流末收口（等价 closeRound） */
  flush(): void;
  /** 已聚合的全部消息（含 appendMessage 追加的，按链内时序） */
  readonly messages: LLMMessage[];
  /** 已发出 tool_call 事件数（预算消耗口径） */
  readonly toolCallsUsed: number;
}

/** args 形态防御：非普通对象（损坏行）按空参数处理，不中断重建 */
function toPlainArgs(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

/** 创建一轮聚合状态机（闭包实现，状态私有） */
export function createAssistantRoundAggregator(): AssistantRoundAggregator {
  const messages: LLMMessage[] = [];
  let textBuffer = '';
  let pendingCalls: PendingCall[] = [];
  let roundHasCalls = false;
  let toolCallsUsed = 0;

  /** 收口当前轮：assistant(toolCalls) + 逐 call tool 消息（对齐 runChatLoop 组装序） */
  const closeRound = (): void => {
    if (roundHasCalls) {
      messages.push({
        role: 'assistant',
        content: textBuffer,
        toolCalls: pendingCalls.map((p) => p.call),
      });
      for (const p of pendingCalls) {
        messages.push({
          role: 'tool',
          content: p.result ?? INTERRUPTED_TOOL_RESULT,
          toolCallId: p.call.id,
        });
      }
    } else if (textBuffer !== '') {
      // 半截文本收尾为完整 assistant 消息（协议合法，spec §1 关键洞察）
      messages.push({ role: 'assistant', content: textBuffer });
    }
    textBuffer = '';
    pendingCalls = [];
    roundHasCalls = false;
  };

  return {
    push(ev: MessageEventRow): void {
      // eventType 实为 TEXT 列（可含未来类型 / 未知 kind），repo 联合类型是
      // 欠近似——放宽到 string 再分发
      switch (ev.eventType as string) {
        case 'text_delta': {
          // tool 活动后的 text = 新一轮开始，先收口上一轮
          if (roundHasCalls) closeRound();
          const delta = ev.payload.delta;
          if (typeof delta === 'string') textBuffer += delta;
          break;
        }
        case 'tool_call_start': {
          const callId = ev.payload.callId;
          const toolName = ev.payload.toolName;
          // 形态坏损（非字符串 id/name）无法构成协议对，跳过且不计预算
          if (typeof callId !== 'string' || typeof toolName !== 'string') break;
          pendingCalls.push({
            call: { id: callId, name: toolName, arguments: toPlainArgs(ev.payload.args) },
            result: null,
          });
          roundHasCalls = true;
          toolCallsUsed++;
          break;
        }
        case 'tool_call_result': {
          const callId = ev.payload.callId;
          const result = ev.payload.result;
          if (typeof callId !== 'string' || typeof result !== 'string') break;
          // 孤儿 result（无对应 start，生产不可能出现）无法构造协议对，跳过
          const pending = pendingCalls.find((p) => p.call.id === callId);
          if (pending) pending.result = result;
          break;
        }
        default:
          // thinking / todo_update / status_change / final / message_roll /
          // segment_boundary / steer / dispatch_start|result（历史遗留）/ 未知
          // kind：跳过（steer 由调用方按自身语义处理，不进 assistant 聚合）
          break;
      }
    },
    closeRound,
    appendMessage(m: LLMMessage): void {
      messages.push(m);
    },
    flush: closeRound,
    get messages(): LLMMessage[] {
      return messages;
    },
    get toolCallsUsed(): number {
      return toolCallsUsed;
    },
  };
}

/**
 * 取回合起始 user 消息行（body + context_json + workspace_id）。
 *
 * messages 表无「流 ↔ user 消息」直接外键——生产写入路径
 * （session-service.sendUserMessage）的 user 行特征：同 session_id、
 * sender='owner'、stream_session_id 为空。回合起始消息 = 流行（start chunk
 * INSERT 的 agent 行）创建时刻之前最近的一条 owner 行；created_at 用 <=
 * （同毫秒插入的 kickoff 与流行不丢）。steer 产生的 owner 行创建时刻必然
 * 晚于流行，天然被时间窗排除。
 */
function findTurnUserRow(
  baseRow: MessageRow,
): { body: string; contextJson: string | null; workspaceId: string | null } | null {
  const row = getDb()
    .prepare(
      `SELECT body, context_json AS contextJson, workspace_id AS workspaceId FROM messages
       WHERE session_id = ? AND sender = 'owner' AND created_at <= ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(baseRow.sessionId, baseRow.createdAt) as
    | { body: string; contextJson: string | null; workspaceId: string | null }
    | undefined;
  return row ?? null;
}

/**
 * context_json → MessageContext 防御解析（I1）：损坏 / 形状非法 / NULL → null。
 * 与 renderer parseMessageContext 同款语义——resume 重放侧的单点收口，
 * 不让坏行炸 rebuildTurn（其 catch 会整体降级 degenerate，丢整段重建）。
 * folders（文件夹引用 spec 2026-12-13 §4.4.2）、images（多模态 Task 9 D2）与
 * sessions（跨会话引用）均为可选字段，各自独立做形状校验：合法才携带，
 * 缺省 / 非法 → 视为无该类引用，绝不连累合法的 skills / files 及其他可选字段。
 */
function parseContextJson(raw: string | null): MessageContext | null {
  if (raw === null) return null;
  try {
    const v = JSON.parse(raw) as {
      skills?: unknown;
      files?: unknown;
      folders?: unknown;
      images?: unknown;
      sessions?: unknown;
    };
    if (
      typeof v !== 'object' ||
      v === null ||
      !Array.isArray(v.skills) ||
      !Array.isArray(v.files)
    ) {
      return null;
    }
    const folders = shapeValidFolders(v.folders);
    const images = shapeValidImages(v.images);
    const sessions = shapeValidSessions(v.sessions);
    // 逐字段独立组装：folders / images / sessions 各自合法才携带，互不牵连
    return {
      skills: v.skills,
      files: v.files,
      ...(folders !== null ? { folders } : {}),
      ...(images !== null ? { images } : {}),
      ...(sessions !== null ? { sessions } : {}),
    };
  } catch {
    return null;
  }
}

/** folders 字段形状校验：合法数组原样返回；缺省 / 非数组 / 含畸形元素（非对象或 path 非非空字符串）→ null（视为无文件夹引用） */
function shapeValidFolders(v: unknown): MessageContext['folders'] | null {
  if (!Array.isArray(v)) return null;
  const ok = v.every(
    (f) =>
      typeof f === 'object' &&
      f !== null &&
      typeof (f as { path: unknown }).path === 'string' &&
      (f as { path: string }).path.trim() !== '',
  );
  return ok ? (v as MessageContext['folders']) : null;
}

/** images 字段形状校验（renderer message-context.shapeValidImages 同款）：合法数组原样返回；缺省/非数组/含畸形元素 → null（视为无图） */
function shapeValidImages(v: unknown): MessageContext['images'] | null {
  if (!Array.isArray(v)) return null;
  const ok = v.every(
    (i) =>
      typeof i === 'object' &&
      i !== null &&
      typeof (i as { path: unknown }).path === 'string' &&
      typeof (i as { w: unknown }).w === 'number' &&
      (i as { w: number }).w > 0 &&
      typeof (i as { h: unknown }).h === 'number' &&
      (i as { h: number }).h > 0,
  );
  return ok ? (v as MessageContext['images']) : null;
}

/** sessions 字段形状校验（renderer message-context.shapeValidSessions 同款）：合法数组原样返回；缺省 / 非数组 / 含畸形元素 → null（视为无会话引用） */
function shapeValidSessions(v: unknown): MessageContext['sessions'] | null {
  if (!Array.isArray(v)) return null;
  const ok = v.every(
    (s) =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as { sessionId: unknown }).sessionId === 'string' &&
      (s as { sessionId: string }).sessionId.trim() !== '' &&
      typeof (s as { title: unknown }).title === 'string',
  );
  return ok ? (v as MessageContext['sessions']) : null;
}

/**
 * 回执行 context_json 结构化标记解析：走 receipt-meta.parseReceiptMeta 单源
 * （AL 补充 7）——形状不合返回 null（按无标记处理，与读侧「形状不合按无标记」
 * 纪律一致）。消费点：① rebuildSessionContext 步骤② 的回执行同键去重判定；
 * ② 构造 imageReplayTargets 时跳过回执行——回执行虽是用户轮进对话流，但其
 * context_json 不是 MessageContext，不得占「近 2 轮图片重发」窗口位（否则
 * 派发收工后的汇总回合，用户上一条带图消息会被挤出窗口）。
 */
const parseReceiptContext = parseReceiptMeta;

/** 交接行 context_json 结构化标记解析：走 receipt-meta.parseHandoffMeta 单源
 * （AL-R23——窗内 steer 行去重的豁免判定；形状不合按无标记处理） */
const parseHandoffContext = parseHandoffMeta;

/** steer 事件载荷内嵌回执标记解析：走 receipt-meta.parseSteerReceiptMeta 单源 */
const parseSteerReceipt = parseSteerReceiptMeta;

/**
 * 只读 images 的 expander 复用入口（Task 9 共享读取 helper）：
 * {skills:[], files:[], images} 形状调 expandMessageContext——workspace 解析 /
 * WorkspaceFS 路径防御 / 8MB base64 上限 / 失败剔除+warn 全部同源，
 * 不另立第二套读图语义（防两处漂移）。
 */
async function expandImagesOnly(
  workspaceId: string | null,
  images: MessageContext['images'],
): Promise<ExpandedImageItem[]> {
  return (await expandMessageContext(workspaceId, { skills: [], files: [], images })).images;
}

/**
 * 历史重放（session 后续回合）：把技能引用按引用重新展开（当前 SKILL.md 内容，
 * spec 2026-12-24 §4.1–§4.2）并渲染回 user 正文——files / folders / images /
 * sessions 仍一次性不重放；空引用 / 全被防御剔除时原文返回。
 */
function renderSkillsReplay(
  body: string,
  refs: ReadonlyArray<{ slug?: unknown; name?: unknown }>,
): string {
  if (refs.length === 0) return body;
  const skills = expandSkillsForHistory(refs);
  if (skills.length === 0) return body;
  return renderTurnBody(body, { skills, files: [], images: [], droppedImages: [] });
}

/**
 * 回合起始 user 消息的 resume 重放内容（I1，与 steer 语义对称）。
 *
 * 有 context → expandMessageContext 重放后 renderTurnBody 包装（块在前正文
 * 在后）；无 / 损坏 context → 原文。content=null = 跳过该条 user 消息（M3：
 * 重放后内容为空串——空 body 且无 context，对齐发送侧 titleSource 回退，
 * 不向续跑模型注入空 user 消息）。
 * images（Task 9 D2）：parsed context 带合法 images 时随展开读盘带出
 * （base64）；vision 门控与 6 张上限在 runtime 子进程侧（AGENT_CONFIG 快照
 * 单一真相源，resume.ts 主进程不判能力——base64 过一次 IPC 的代价可接受）。
 */
async function expandTurnUserContent(
  baseRow: MessageRow,
): Promise<{ content: string | null; images: ExpandedImageItem[] }> {
  const row = findTurnUserRow(baseRow);
  if (!row) return { content: null, images: [] };
  const parsed = parseContextJson(row.contextJson);
  if (!parsed) return { content: row.body === '' ? null : row.body, images: [] };
  const expanded = await expandMessageContext(row.workspaceId, parsed);
  const content = renderTurnBody(row.body, expanded);
  return { content: content === '' ? null : content, images: expanded.images };
}

/**
 * 收集断点流的全部事件，按流全序排列。
 *
 * 关联行 = stream_session_id 精确命中（base 流行）或 `#` 后缀命中
 * （message_roll 换行产生的 `#roll{n}` 行——roll 后的事件落在新行）；
 * `#seg{n}` 分段行只是 body 快照（segment_of 非空），排除。
 * 行间序 = 行 created_at（repo 保证 ASC）；行内序 = seq（repo 保证 ASC，
 * 与插入顺序无关）。两者拼接即事件全序。
 */
function collectStreamEvents(streamSessionId: string): MessageEventRow[] {
  const rows = listMessagesByStreamSessionId(streamSessionId).filter((r) => !r.segmentOf);
  const events: MessageEventRow[] = [];
  for (const row of rows) {
    events.push(...listEventsByMessage(row.id));
  }
  return events;
}

/** 是否为 assistant 输出事件（steer drain 判定 / degenerate 判定的口径） */
function isOutputEvent(ev: MessageEventRow): boolean {
  return ev.eventType === 'text_delta' || ev.eventType === 'tool_call_start';
}

/** rebuildTurn / rebuildSessionContext 共享的流重建选项 */
interface StreamRebuildOptions {
  /**
   * 头部是否 prepend 回合起始 user 消息（resume 用 true；会话重建的 walk 已渲染 owner 行，用 false）。
   * true 时配 turnUserContent（调用侧预解析——resume 路径含 context 重放，见 expandTurnUserContent）。
   */
  includeUser: boolean;
  /**
   * 预解析的回合起始 user 消息内容（I1）：string = 原样/重放展开后的正文；
   * null = 跳过该条 user 消息（M3 空内容）。共享核心保持同步——context 的
   * async 展开收口在 rebuildTurn 侧完成后传入。
   */
  turnUserContent?: string | null;
  /**
   * 回合起始 user 消息的图片附件（Task 9 D2）：rebuildTurn 经
   * expandTurnUserContent 读盘带出的 base64；非空时附到首条 user 消息的
   * images 字段（vision 门控在 runtime 子进程侧）。缺省不附。
   */
  turnUserImages?: ExpandedImageItem[];
  /**
   * 流末未 drain 的 steer 是否也渲染为 [用户中途补充] user 消息。
   * resume 用 false（收集进 steers[] 随载荷重放进 pendingSteers）；
   * 会话重建用 true（不存在 pendingSteers 消费者，行内渲染语义等价）。
   */
  undrainedSteersAsUser: boolean;
  /**
   * 已 drain 的 steer 渲染时是否展开 context 元数据为 <user-context> 块
   * （renderTurnBody）。resume 同回合重放用 true（断点续跑的模型需要
   * steer 的 skill/文件上下文才能继续——全量重放快照）；session 后续回合
   * 重建用 false：只重放 skills（按引用重展开取当前 SKILL.md），files /
   * images / folders / sessions 仍一次性不重放（spec 2026-12-24）。缺省
   * false（保守：不走全量展开）。
   */
  expandSteerContext?: boolean;
}

/** 共享核心返回形状（RebuiltTurn 超集） */
interface StreamRebuildResult {
  messages: LLMMessage[];
  toolCallsUsed: number;
  steers: SteerReplayItem[];
  degenerate: boolean;
  /** 流末 DB 时刻 = 全部关联事件 createdAt 最大值（无事件回落流行 createdAt）——会话重建 steer 时间窗右端点 */
  endTs: number;
  /**
   * 族内回执注入事件的同键清单（receiptIdentity：taskId#round#status 三元组，
   * AL-R16）——步骤② 据此判定回执行是否已被注入呈现：会话里存在同键注入
   * 事件即跳过落库行，**不限时间窗**（13-D1c 修复环裁定——窗外的第 2 轮
   * 回执行同键也去重，防双份呈现）。
   */
  receiptSteerKeys: string[];
  /**
   * 族内每条用户 steer 事件的正文字符串（payload.body 为字符串、且不带回执
   * 标记的都算；drained 与未 drain 都算——会话重建模式下两者都会渲染成
   * [用户中途补充] user 消息）。步骤② 窗内 owner 行去重的证据输入（设计
   * 2026-12-16 用户插话回应义务 R8）：行只有在时间窗包含它的族里确有 steer 事件
   * 渲染过它时才跳过——正文相等，或事件正文是周期合批体且行正文还原为其中
   * 一段（判定单点 steer-evidence.ts；子串不算证据）。回执注入事件不计（它渲染成
   * 回执标签，替不了用户行）。
   */
  steerBodies: string[];
}

/**
 * 单流 events → LLMMessage 重建共享核心（rebuildTurn 与 rebuildSessionContext
 * 的同一语义实现：text_delta 拼接 / tool 对按 callId 配对 / 孤儿 call 合成
 * INTERRUPTED_TOOL_RESULT / steer 按 drain 语义分支）。
 */
function rebuildStreamMessages(
  streamSessionId: string,
  opts: StreamRebuildOptions,
): StreamRebuildResult {
  // 流行定位失败 = 从未执行（assigned 等）→ 纯重派降级
  const baseRow = getMessageByStreamSessionId(streamSessionId);
  if (!baseRow) {
    return {
      messages: [],
      toolCallsUsed: 0,
      steers: [],
      degenerate: true,
      endTs: 0,
      receiptSteerKeys: [],
      steerBodies: [],
    };
  }

  const agg = createAssistantRoundAggregator();
  const steers: SteerReplayItem[] = [];
  /** 族内回执注入事件的同键清单（步骤② 回执行去重输入） */
  const receiptSteerKeys: string[] = [];
  /** 族内 steer 事件正文字符串清单（步骤② 窗内 owner 行去重的证据输入，R8） */
  const steerBodies: string[] = [];
  let endTs = baseRow.createdAt;

  if (opts.includeUser) {
    // I1：起始 user 内容由调用方预解析传入（context 重放的 async 部分在
    // rebuildTurn 侧完成）——空串防御性跳过（正常不应出现，expandTurnUserContent 已过滤）
    if (typeof opts.turnUserContent === 'string' && opts.turnUserContent !== '') {
      agg.appendMessage({
        role: 'user',
        content: opts.turnUserContent,
        // Task 9 D2：图片随首条 user 消息重放（payload 保留；子进程侧门控）
        ...(opts.turnUserImages && opts.turnUserImages.length > 0
          ? { images: opts.turnUserImages.map(toLLMImage) }
          : {}),
      });
    }
  }

  const events = collectStreamEvents(streamSessionId);

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.createdAt > endTs) endTs = ev.createdAt;
    // eventType 实为 TEXT 列（可含未来类型 / T2 的 'steer' / 未知 kind），
    // repo 联合类型是欠近似——放宽到 string 再分发
    switch (ev.eventType as string) {
      case 'steer': {
        const body = ev.payload.body;
        if (typeof body !== 'string') break;
        // Task 6 二轮：线协议携带原文 + context 元数据（历史载荷无 context
        // 字段 → undefined，renderTurnBody 原样回退）。展开按重建模式分流：
        // resume 同回合重放展开（expandSteerContext=true，全量快照）；session
        // 后续回合重建只重放 skills（按引用重展开）；其余引用仍一次性——
        // spec 2026-12-24
        const context = isExpandedContext(ev.payload.context) ? ev.payload.context : undefined;
        // 回执注入标记（设计 §6.8）：按状态贴标签并记同键（taskId#round#status
        // 三元组，AL-R16——同链同轮先需裁决后取消是两条不同回执，两键会让
        // 其中一条的落库行被另一条的注入误跳）——步骤② 的回执行去重判定
        const receipt = parseSteerReceipt(ev.payload.receipt);
        if (receipt !== null) {
          receiptSteerKeys.push(receiptIdentity(receipt.taskId, receipt.round, receipt.status));
        }
        // R8 证据：drained 与未 drain 的用户 steer 事件都计入——会话重建模式下
        // 两者都会渲染成 [用户中途补充] user 消息（其后有输出按位渲染；流末
        // 未 drain 也渲染），窗内的 owner 行无需再出现。回执注入事件不计：
        // 它渲染成 [子 agent 已返回] 等回执标签，替不了用户行
        if (receipt === null) steerBodies.push(body);
        // 其后是否仍有输出（drain 判定）；会话重建模式下未 drain 也渲染
        //（其后无任何输出，事件位渲染与流末渲染时序等价）
        const drained = events.slice(i + 1).some(isOutputEvent);
        if (drained || opts.undrainedSteersAsUser) {
          agg.closeRound();
          const steerBody =
            opts.expandSteerContext === true
              ? renderTurnBody(body, context)
              : context && context.skills.length > 0
                ? renderSkillsReplay(body, context.skills)
                : body;
          // 标签分流（设计 §6.8）：用户补充 → [用户中途补充]；回执按状态贴
          // 标签（[子 agent 已返回] / [子 agent 请求裁决]）——标签映射单一
          // 来源 receiptInjectLabel（D1 收敛，与 runtime-entry drain 同一组）
          const label =
            receipt === null ? '[用户中途补充] ' : receiptInjectLabel(receipt.status);
          agg.appendMessage({ role: 'user', content: `${label}${steerBody}` });
        } else {
          // 未 drain → 随 resume 载荷重放（C10）：回执标记透传（剥 ReceiptMeta
          // 的 kind 键——与落库 payload 三键同型），drain 走回执分支而非
          // [用户中途补充] 重放。respond 标记（设计 2026-12-16 R5）同款透传：
          // 断点前未读完的用户插话续跑后仍带回应义务（=== true 才算，老载荷无此键）
          steers.push({
            body,
            ...(context ? { context } : {}),
            ...(receipt !== null
              ? { receipt: { taskId: receipt.taskId, round: receipt.round, status: receipt.status } }
              : {}),
            ...(ev.payload.respond === true ? { respond: true } : {}),
          });
        }
        break;
      }
      default:
        // text / tool 事件进共享聚合状态机；其余（thinking / todo_update /
        // status_change / final / message_roll / segment_boundary / 未知 kind）跳过
        agg.push(ev);
    }
  }
  // 流末 flush：残留文本收尾 + 未配对 call 合成中断 result
  agg.flush();

  // 悬空 tool_call 修复门（2026-11-04 生产 HTTP-400 P0，任务 a07252ba /
  // cec28988）：组装出口的配对不变量兜底——聚合器构造上恒配对，此门防御
  // DB 事件残缺 / 既有脏数据等未枚举形态，保证重建段不再因「assistant 带
  // toolCalls 而无对应 tool 响应」被 OpenAI 兼容供应商整请求 400 拒收。
  const messages = repairDanglingToolCalls(agg.messages);
  const degenerate = !messages.some((m) => m.role !== 'user');
  return {
    messages,
    toolCallsUsed: agg.toolCallsUsed,
    steers,
    degenerate,
    endTs,
    receiptSteerKeys,
    steerBodies,
  };
}

/**
 * 重建断点回合（async；纯读取。唯一生产调用方 task/resume.ts）。
 *
 * 聚合状态机（plan Task 1 Step 2 绑定算法）：
 *   按 seq 序处理事件 → text_delta 累积为当前 assistant 文本缓冲 →
 *   tool_call_start 开 pending 对（同轮可多 call 并发）→ tool_call_result
 *   按 callId 配对 → 流末 flush：残留文本收尾为完整 assistant 消息 +
 *   未配对 call 合成 INTERRUPTED_TOOL_RESULT 的 tool 消息。
 *
 * 轮边界判定：任一 text_delta 出现在本轮 tool 活动之后 = 新一轮开始
 * （生产时序保证：轮内全部 text 先落，tool chunk 在流结束后按执行序落，
 * 故 tool 之后出现的 text 必属下一轮）。
 *
 * steer 消费语义：其后仍有输出事件 = 已 drain（按位重建
 * [用户中途补充] user 消息）；位于流末无后续输出 = 未 drain（进 steers[]
 * 随载荷重放——重放进 pendingSteers 后由下轮 drain 注入，语义等价）。
 *
 * I1：起始 user 消息的 context_json 经 expandMessageContext 重放展开
 * （与 steer 的 expandSteerContext 对称——中断前用户挂的 skill/文件，
 * 续跑模型同样需要）；context 损坏/空 → 原文；重放后空内容 → 跳过（M3）。
 */
export async function rebuildTurn(streamSessionId: string): Promise<RebuiltTurn> {
  try {
    // 起始 user 内容预解析（async：context 重放展开）；流行不存在时共享核心
    // 自有 baseRow 缺失降级，此处直接置空即可
    const baseRow = getMessageByStreamSessionId(streamSessionId);
    const turnUser = baseRow ? await expandTurnUserContent(baseRow) : { content: null, images: [] };
    const r = rebuildStreamMessages(streamSessionId, {
      includeUser: true,
      turnUserContent: turnUser.content,
      ...(turnUser.images.length > 0 ? { turnUserImages: turnUser.images } : {}),
      undrainedSteersAsUser: false,
      // resume 同回合重放：steer 的 context 必须展开（模型续跑依赖其 skill/文件）
      expandSteerContext: true,
    });
    return {
      messages: r.messages,
      toolCallsUsed: r.toolCallsUsed,
      steers: r.steers,
      degenerate: r.degenerate,
    };
  } catch (err) {
    // 降级阶梯（spec §5.3）：重建任何抛错 → catch 降级 degenerate（安全方向）
    logger.warn('rebuildTurn 重建失败，降级为全新回合', {
      streamSessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return emptyDegenerate();
  }
}

// ══ 会话连续性（spec 2026-09-14 §4）：主会话跨轮上下文 events 级重建 ══
//
// 与 rebuildTurn（单流断点续跑）/ rebuildSubConversation（子 agent 链续聊）同源的
// 第三条重建路径——主会话「下一轮」的 convCtx。此前该路径走 memory provider 的
// messages.body 启发式拼接（最早 20 行、无工具层、中断轮空正文），本函数对齐
// events 级保真：message_events 是事件溯源单一真相源，UI 与模型可见性拉平。

/** 会话重建选项 */
export interface SessionContextOptions {
  /** 窗口内「回合单位」数上限（owner 单位与流族单位同权计数），默认 20 */
  limitTurns?: number;
  /**
   * 剔除当前轮输入（runtime-entry 的 turnMessages 已含，不剔除则当前指令双拼）。
   * 剔谁按形态分两种（步骤③）：
   *   - 普通形态（未传 excludeFamilySsi）：rendered 里时序最后的 owner 单位
   *     （基线口径，不跳过任何行——窗内、无事件的行分不出没被读到的插话和
   *     当前轮输入：事件批量落盘，当前轮输入行同样会落在上一族窗内）；时序
   *     最后的是周期汇总行时，紧邻它之前的 sender='owner' 行随它一并剔——那一行
   *     通常是周期闭合后的回落派发派成的本轮输入（验收缺陷 D1；生效条件只有
   *     「汇总行是最后一个 owner 单位」，不限定本回合是回落派发）；
   *   - 续跑形态（excludeFamilySsi 有值）：被续跑回合自己的输入行，即
   *     resumeTurn 首条 user 携带的那条（族基行之前最近的一条 sender='owner'
   *     行）；rendered 里没有它则什么都不剔。
   * 顶层 chat / resume 路径恒传 true。
   */
  excludeTrailingOwnerRow?: boolean;
  /**
   * 排除该流族（base streamSessionId）的展开内容——resume 断点续跑专用：
   * 被中断族已由 resumeTurn（rebuildTurn 产物）verbatim 携带，convCtx 再展开
   * 即整族双拼 + user 指令时序倒置（C1）。实现上该族以零消息族单位入场：
   * 内容经步骤② 的 messages.length>0 过滤天然剔除，但 [startTs, endTs]
   * 时间窗与族内 steer 事件正文清单保留参与步骤② 的证据式去重（R8）——族内
   * 有事件的 steer 内容已随 resumeTurn（drain 渲染 / steers[] 重放）呈现，
   * owner 行再渲染 = 双份。seenFamilies 照常登记（防后续 #roll 行复活该族）。
   * 步骤③ 据该族单位定位被续跑回合的输入行（excludeTrailingOwnerRow 同为真时）。
   */
  excludeFamilySsi?: string;
}

/** 会话重建结果 */
export interface RebuiltSessionContext {
  /** LLM 消息序列（含 tool 角色），可直接拼进 LLM 请求 */
  messages: LLMMessage[];
  /**
   * 与 messages 平行的时刻，供 compaction coveredUntil 精确化；序列单调不减。
   * 不恒等于行的 DB created_at：族消息统一取族末事件时刻 endTs（I1）；owner
   * 单位取 max(行的 created_at, 前一条已压入的时刻) 的单调钳制值（被证据式
   * 去重保留的窗内行排在族之后、created_at 却早于族的 endTs）；合成条取语义
   * 等价值。
   */
  timestamps: number[];
  /**
   * owner 轮 user 消息的定位元数据（Task 9 D1，spec §9 近 2 轮重发窗口输入）。
   * 升序（时序）；无 owner 轮时缺省。rebuildSessionContext 同步、无 DB IO；
   * 窗口内被 @ 的 SKILL.md 会同步读（小文件、只读），图片仍延后到
   * applyRecentImageReplay（调用方持 AGENT_CONFIG.vision）。
   */
  imageReplayTargets?: SessionImageReplayTarget[];
}

/** 近 2 轮重发的窗口输入：owner 轮在 messages 中的下标 + 读图所需的行元数据 */
export interface SessionImageReplayTarget {
  /** messages 数组下标（含 ⑦ 摘要头 unshift 位移修正后的最终值） */
  msgIndex: number;
  /** owner 行 workspace_id（expander 读图基准；NULL → 全部剔除降级） */
  workspaceId: string | null;
  /** owner 行 context_json 原文（消费点 parseContextJson 防御解析） */
  contextJson: string | null;
}

/** 行拉取上限：两次 compaction 之间行数超此值的会话，窗口退化为最近 200 行内分组 */
const SESSION_ROW_FETCH_MARGIN = 200;
/** 默认窗口单位数 */
const DEFAULT_LIMIT_TURNS = 20;

/**
 * 周期汇总行（cycle-summary.ts insertCycleSummary 的落库形状：sender='system' +
 * event_type='cycle_summary'、无流 id）——步骤③ 普通形态据此认出「时序最后的
 * owner 单位是周期闭合产的卡，不是当前轮输入」。
 */
function isCycleSummaryRow(row: MessageRow): boolean {
  return row.sender === 'system' && row.eventType === 'cycle_summary';
}

/** 回合单位：user 轮消息行（owner / system 等，kind 名沿用 owner）| agent 流族（base + #roll，#seg 排除） */
type SessionUnit =
  | { kind: 'owner'; row: MessageRow }
  | {
      kind: 'family';
      baseSsi: string;
      startTs: number;
      endTs: number;
      messages: LLMMessage[];
      /** 族内回执注入事件的同键清单（步骤② 回执行同键去重输入） */
      receiptSteerKeys: string[];
      /** 族内 steer 事件正文字符串清单（步骤② 窗内 owner 行证据式去重的输入，R8） */
      steerBodies: string[];
    };

/**
 * 重建会话跨轮 LLM 上下文（同步；纯读取）。
 *
 * 单位分组（spec §4.2）：ASC 行序遍历——owner 行为 user 单位；agent 流族首行触发
 * rebuildStreamMessages({includeUser:false}) 展开为 assistant/tool 消息族；#seg 快照行、
 * #roll 后续行、子 agent 流行（parent 非空且非 owner——子 agent 回复经父流 dispatch
 * 工具结果事件进入上下文）跳过。
 *
 * steer 行去重（证据式，设计 2026-12-16 用户插话回应义务 R8）：owner 行落在某族
 * 时间窗 [族首行 created_at, 族末事件 created_at] 内、**且该族的 steer 事件渲染
 * 过它**（正文相等，或事件正文是周期合批体、行正文还原为其中一段；已 drain 与未
 * drain 的事件都算；回执注入事件不计——它渲染成回执标签，替不了用户行）= 已由
 * 事件渲染 [用户中途补充]，walk 层跳过防双渲染；
 * 窗内没有这样的证据（没被读到的插话——没有事件，或只是别的事件正文的子串）或
 * 落在全部族窗之外 → 只剩 owner 行，照常渲染。system 等非 owner 行维持「窗内即
 * 跳过 + 交接行豁免」。
 *
 * 窗内、无事件而被保留的 owner 行（下称「救回」）排在族之后、created_at 却落在
 * 族窗内，带来一处收口：步骤⑤ 平行时间戳对 owner 单位单调钳制
 *（max(自身, 前一条)）——不钳制则序列回落，压缩游标落进族窗内、已摘要族复活。
 * 当前轮输入的剔除（步骤③）不靠位置或标记区分救回行：事件批量落盘使当前轮
 * 输入行同样会落在上一族窗内，普通形态只能照基线剔时序最后一条，续跑形态靠
 * 被排除的族定位（见步骤③ 注释与 excludeTrailingOwnerRow 选项注释）。唯一的
 * 追加在周期闭合后的回落派发：时序最后的是周期汇总行时，紧邻它之前的用户行
 * 随它一并剔——那通常是回落派发的本轮输入（验收缺陷 D1，2026-12-19 修复波；
 * 规则本身不限定本回合是回落派发，见步骤③）。
 *
 * 降级：单族重建抛错跳过该族（warn）；整体抛错返回空上下文（fresh-session 形态，
 * 安全方向）。
 */
export function rebuildSessionContext(
  sessionId: string,
  opts?: SessionContextOptions,
): RebuiltSessionContext {
  try {
    // 直读 session_compactions（provider 既有先例：避免与 compaction/service 的静态循环依赖）
    const compaction = getDb()
      .prepare(
        'SELECT summary, covered_until AS coveredUntil FROM session_compactions WHERE session_id = ?',
      )
      .get(sessionId) as { summary: string; coveredUntil: number } | undefined;

    const rows = listRecentMessagesBySession(
      sessionId,
      SESSION_ROW_FETCH_MARGIN,
      compaction ? { afterTs: compaction.coveredUntil } : undefined,
    );

    // ① 骨架 + 族展开
    const units: SessionUnit[] = [];
    const seenFamilies = new Set<string>();
    for (const row of rows) {
      if (row.segmentOf !== null) continue; // #seg 快照行：事件在父行，快照无增量信息
      const mapsToUser = mapsToUserRole(row.sender); // spec §5.4：owner/system/remote → user 轮
      // 子 agent 流行跳过（父流 dispatch 工具结果已携带其回复）；
      // user 轮行（owner 手输 / system 追问行）带 parent（dispatch_followup）保留为 user 单位
      if (row.parentStreamSessionId !== null && !mapsToUser) continue;
      // 人工答复行（human-answer-inject 落库形状：sender='system' +
      // eventType='human_answer' + 带 streamSessionId——该流 id 只在回落新
      // 回合路径构成回合标识）同样按 user 单位呈现：终审 N2 修复波——不带
      // 此豁免它被当「无输出流族」整行丢弃，答复回合看不到它前面的回执行
      //（回执行被 excludeTrailingOwnerRow 当「当前轮输入」剔掉），后续回合
      // 也看不到答复文本
      if (mapsToUser && (!row.streamSessionId || row.eventType === 'human_answer')) {
        units.push({ kind: 'owner', row });
        continue;
      }
      const ssi = row.streamSessionId;
      if (!ssi) continue; // 防御：agent 行无流 id（契约外形态）
      const baseSsi = ssi.split('#')[0] ?? ssi;
      if (seenFamilies.has(baseSsi)) continue; // #roll 换行 / 族内重复行
      seenFamilies.add(baseSsi);
      // 单族降级：族重建抛错只跳过该族（warn），不牵连其余单位触发整体空上下文降级
      try {
        const rebuilt = rebuildStreamMessages(baseSsi, {
          includeUser: false,
          undrainedSteersAsUser: true,
          // expandSteerContext 不传（缺省 false）：后续回合重建 steer 只重放
          // skills（按引用重展开）；其余引用仍一次性——spec 2026-12-24
        });
        // C1：resume 断点族排除——零消息族单位（时间窗与 steer 事件正文清单保留
        // 供步骤② 的证据式去重，内容侧复用零输出族的既成剔除路径）
        const excluded =
          opts?.excludeFamilySsi !== undefined && baseSsi === opts.excludeFamilySsi;
        units.push({
          kind: 'family',
          baseSsi,
          startTs: row.createdAt,
          endTs: rebuilt.endTs,
          messages: excluded ? [] : rebuilt.messages,
          receiptSteerKeys: rebuilt.receiptSteerKeys,
          steerBodies: rebuilt.steerBodies,
        });
      } catch (err) {
        logger.warn('rebuildSessionContext 单族重建失败，跳过该族', {
          baseSsi,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // ② steer 行去重 + 空轮流剔除
    const families = units.filter(
      (u): u is Extract<SessionUnit, { kind: 'family' }> => u.kind === 'family',
    );
    let rendered = units.filter((u) => {
      if (u.kind === 'owner') {
        // 回执行去重（设计 2026-11-26 §6.3 去重口径 / D18「每条回执在后续回合
        // 的上下文里恰好一次」；13-D1c 修复环 Important 2 放开）：回执行是
        // 用户轮，注入事件带全文自包含——**只要会话里存在同键（taskId + 轮次
        // + 状态）的回执注入事件就跳过这条回执行**，不再要求它落在回合窗内。
        // 生产撞车（S2：占道在握时回执落定 → 叫起等登记 → 第 2 趟注入）下
        // 回执行早于该回合首行（窗外），旧的「窗内才去重」会双份呈现（评审
        // 探针 S2：回执行与 [子 agent 已返回] 注入各一份）。经叫起送达的回执
        // （无注入事件）仍从回执行呈现——不跳过（D18：空闲期落库行是唯一
        // 呈现形态）；S1 形态（窗内同键）本就跳过，行为不变；交接行带自己的
        // 结构化标记（AL-R23），不在本判定内（下方原序保留）
        const receipt = parseReceiptContext(u.row.contextJson);
        if (receipt !== null) {
          const key = receiptIdentity(receipt.taskId, receipt.round, receipt.status);
          return !families.some((f) => f.receiptSteerKeys.includes(key));
        }
        // 用户插话行去重改证据式（设计 2026-12-16 用户插话回应义务 R8）——只对
        // sender='owner' 的行。此前只认时间窗：行落在某族 [族首行, 族末事件] 内
        // 就当成「已由族内 steer 事件渲染」跳过，不看族内有没有事件。生产实录：
        // steer 事件自 9 月起从未落库，用户在回合进行中插的话只有这一行，被跳过
        // 后又没有任何东西替它渲染，从之后每个回合的模型上下文里消失；没被读到
        // 的插话（预算耗尽 / 循环检测终止 / 进程崩溃——不产生事件）至今仍是只有
        // 行、没有事件。改为：只有在某个「时间窗包含它」的族里确有 steer 事件
        // 渲染过它时才跳过。
        // - 匹配不按「包含」（2026-12-19 整分支终审修复波收紧，判定单点
        //   steer-evidence.ts）：正文相等，或事件正文是周期合批体
        //   （`[用户补充 i/n] 原文` 按 `\n\n` 拼接）且行正文还原为其中一段——
        //   一句很短的未读插话（「继续」）恰是同族另一条事件正文的子串时不算
        //   证据，否则与本分支修的生产问题同一类（行被跳过、没有东西替它渲染）；
        // - 空正文（只带引用、无文字的消息）按相等判定——空串是任何字符串的子串；
        // - 只认窗内的族：别的族的同文事件不替它渲染；
        // - 回执注入事件不是证据：它渲染成回执标签，替不了用户行。
        // 时间窗谓词（owner / 非 owner 两支共用）：行落在族的 [族首行 created_at,
        // 族末事件 created_at] 内。事件的 created_at 是批量落盘时刻——回合进行中
        // 插入的用户行，时刻必然早于该族之后任何一次落盘，所以「窗内」远比字面
        // 上宽：没被读到的插话、乃至当前轮输入行（周期注入回落 / 并行派发）都在内
        const inWindow = (f: Extract<SessionUnit, { kind: 'family' }>): boolean =>
          u.row.createdAt >= f.startTs && u.row.createdAt <= f.endTs;
        if (u.row.sender === 'owner') {
          const hosts = families.filter(inWindow);
          if (hosts.length === 0) return true;
          const body = u.row.body;
          const evidenced = hosts.some((f) =>
            f.steerBodies.some((s) => steerEventRendersRow(s, body)),
          );
          return !evidenced;
        }
        // 非 owner 的行（system 等：交接行、周期顺延行、【需裁决】等）维持既有
        // 「窗内即跳过 + 交接行豁免」——它们的豁免另有专门裁定（AL-R23）
        if (!families.some(inWindow)) return true;
        // 收尾交接行豁免（AL-R23，修复环 1）：交接行（sender='system'、无流 id、
        // context_json 带 handoff 标记）在收尾调用链里**同步**落库，常与前一流族
        // 末事件同一毫秒——窗内判定会把它误当 steer 消息行跳过，从主 agent 后续
        // 上下文消失。带标记即保留（无注入事件可对账——它本来就不走注入通道，
        // 落库行是唯一呈现形态）
        if (parseHandoffContext(u.row.contextJson) !== null) return true;
        // 非 owner 行的既有窗内去重：窗内 system 行跳过
        return false;
      }
      return u.messages.length > 0; // 零输出事件的族（含 aborted 空转）整体跳过
    });

    // ③ 剔除当前轮输入（turnMessages 已含，不剔则当前指令双拼）。按形态分两种——
    // 「窗内、无证据」的 owner 行分不出没被读到的插话和当前轮输入（事件批量落盘：
    // 回合进行中插入的行必落在上一族窗内），靠位置或标记都区分不了。
    //   · 普通形态（未传 excludeFamilySsi）：照基线——剔 rendered 里时序最后的
    //     owner 单位，不跳过任何行。周期闭合后的回落派发补一条（验收缺陷 D1，
    //     2026-12-19 修复波）：被剔的是周期汇总行（闭合产卡；system 行同样映射为
    //     user 轮）且它在 rendered 里**紧邻**的前一个单位是 sender='owner' 的行 →
    //     那一行一并剔掉。闭合时仍待注入的用户消息由 endCycle 回流派发新回合
    //    （router-service.endCycle → dispatchCycleInjectFallback），本轮正文就是它；
    //     它的行在上一回合收尾期间落库、落在上一族窗内且没有 steer 事件（没赶上
    //     8 秒合批）——基线里被只认时间窗的去重跳掉，R8 改证据式后被救回，留在
    //     rendered 末尾与本轮正文双拼。紧邻的那一行落在族窗内，基线同样不渲染
    //     它：回落回合的上下文与基线一致。
    //     生效条件只有「周期汇总行是 rendered 里最后一个 owner 单位」，不限定本
    //     回合就是回落派发——那一行通常、但不总是本轮输入：回落回合在跑时用户
    //     在面板答复，其后的人工答复叫起回合（普通派发，答复行藏在回落回合窗
    //     内）里汇总行之后只有族、它仍是最后一个 owner 单位，上一回合的输入行
    //     被再剔一次（与基线相同）；汇总行之前的族被步骤② 整族跳过时，被剔的
    //     是那一族的指令行（比基线少一条）。全表见设计稿「已接受的取舍与已知限制」。
    //     只认紧邻——不跳过族、不越过系统行：
    //     - 不跳过族：汇总行之后只跟着叫起回合的族时（硬超时闭合时队长闲 → 超时
    //       收尾叫起 → 其间用户在面板答复），下一个普通形态的回合是人工答复叫起
    //      （routeUserChat 派发；答复行落在叫起回合窗内、被窗内去重藏起来），它
    //       的输入不是汇总行之前那条更早的用户行——跳过族往前找会把一条已被
    //       回答过的旧指令当成输入剔掉；
    //     - 不越过系统行（控制者裁定）：交接行 / 叫起送达的回执行夹在输入行与
    //       汇总行之间时到此为止，那一行仍与本轮正文双拼——记录在案的边界
    //      （R8-22）；要覆盖它得拿本轮正文与行正文比对（正向证据），位置规则不够。
    //   · 续跑形态（excludeFamilySsi 有值）：剔被续跑回合自己的输入行，即
    //     resumeTurn 首条 user 携带的那条——findTurnUserRow 取族基行之前最近的
    //     一条 sender='owner' 行，这里在 units 序里从被排除的族单位往前找同一个
    //     目标（只认 sender='owner'：族的基行之前可能紧邻着 human_answer 等系统
    //     行，剔它原指令就与 resumeTurn 双拼、答复反而丢失）。族之后被救回的
    //     插话行照常渲染。rendered 里没有它（已被证据式判定为已渲染），或被排除
    //     族之前没有这样的单位（如原指令已被压缩游标滤掉）→ 什么都不剔。
    if (opts?.excludeTrailingOwnerRow) {
      const excludedSsi = opts.excludeFamilySsi;
      if (excludedSsi === undefined) {
        for (let i = rendered.length - 1; i >= 0; i--) {
          const last = rendered[i]!;
          if (last.kind !== 'owner') continue;
          rendered = rendered.slice(0, i).concat(rendered.slice(i + 1));
          // 验收缺陷 D1：被剔的是周期汇总行 → 紧邻它之前的用户行一并剔
          //（通常是当前轮输入；只认紧邻的 sender='owner' 行：不跳过族、不越过
          // 系统行，见上）
          const prev = i >= 1 ? rendered[i - 1] : undefined;
          if (
            isCycleSummaryRow(last.row) &&
            prev !== undefined &&
            prev.kind === 'owner' &&
            prev.row.sender === 'owner'
          ) {
            rendered = rendered.slice(0, i - 1).concat(rendered.slice(i));
          }
          break;
        }
      } else {
        const excludedIdx = units.findIndex(
          (u) => u.kind === 'family' && u.baseSsi === excludedSsi,
        );
        // 晚锚加固（整分支终审修复波）：族基行可能已被行窗口或压缩游标滤掉（族内
        // 更晚的 #roll 行仍在拉取范围里），被排除的族单位因此锚在比基行晚的行上
        // ——从它往前找到的第一条 owner 行可能是基行**之后**的未读插话。
        // findTurnUserRow 选输入行只认 created_at <= 族基行时刻（与这里是同一个
        // baseRow），晚于基行的 owner 行不可能是它选中的那条：跳过、继续往前找。
        const baseRow = getMessageByStreamSessionId(excludedSsi);
        for (let i = excludedIdx - 1; i >= 0; i--) {
          const unit = units[i]!;
          if (unit.kind !== 'owner' || unit.row.sender !== 'owner') continue;
          if (baseRow !== null && unit.row.createdAt > baseRow.createdAt) continue; // 晚于族基行的 owner 行是基行之后的插话，不可能是 findTurnUserRow 选中的输入行
          const at = rendered.indexOf(unit);
          if (at >= 0) rendered = rendered.slice(0, at).concat(rendered.slice(at + 1));
          break;
        }
      }
    }

    // ④ 窗口裁剪：最后 limitTurns 个单位（下限 1 防 limitTurns=0 时 slice(-0) 全量退化）
    const limitTurns = Math.max(1, opts?.limitTurns ?? DEFAULT_LIMIT_TURNS);
    const windowed = rendered.slice(-limitTurns);

    // ⑤ 展平 + 平行时间戳（族消息统一取族末事件时刻 endTs ≥ 全部族行
    // created_at——压缩游标粒度与族对齐（I1）：coveredUntil 落在族上时下一轮
    // afterTs 严格大于使整族（含 #roll 行 / steer 行）干净出局，防已摘要族
    // 经 roll 行复活；runCompaction 的 turnStart-1 兜底语义不受影响——endTs
    // 只会更保守，多排除不会少排除）
    // owner 单位的时刻单调钳制：取 max(自身 created_at, 前一条已压入的时刻)
    //（首条取自身）。被证据式去重救回的行排在族之后、created_at 却小于族的
    // endTs——不钳制则序列回落（[280, 240]），而 runCompaction 的 coveredUntil
    // 取 head 末条真实消息的已知时刻：切点落在救回行之后时游标落进族窗内，
    // 下一轮 afterTs 过滤后族里更晚的 #roll 行幸存 → walk 复活已摘要的整族
    //（与摘要头双内容）。窗内被保留的 system 行（回执行 / 交接行）同受钳制
    const messages: LLMMessage[] = [];
    const timestamps: number[] = [];
    const imageReplayTargets: SessionImageReplayTarget[] = [];
    for (const u of windowed) {
      if (u.kind === 'owner') {
        // @技能跨回合重放（spec 2026-12-24）：owner 行 context_json.skills 非空时
        // 按引用重新展开（当前 SKILL.md）并渲染；仅 files 等其余引用仍一次性不重放。
        // 回执行 / 交接行的 context_json 不是 MessageContext → parseContextJson 返回 null。
        const parsed = parseContextJson(u.row.contextJson);
        const content =
          parsed && parsed.skills.length > 0
            ? renderSkillsReplay(u.row.body, parsed.skills)
            : u.row.body;
        messages.push({ role: 'user', content });
        const prevTs = timestamps[timestamps.length - 1];
        timestamps.push(
          prevTs === undefined ? u.row.createdAt : Math.max(u.row.createdAt, prevTs),
        );
        // 回执行也是用户轮，但它的 context_json 是回执结构化标记（§8）而非
        // MessageContext——不得占「近 2 轮图片重发」窗口位（I-2：否则用户带图
        // 消息 → 两条回执落库后，汇总回合里该图被挤出窗口不再重发）。
        // 收尾交接行同理（N-6，AL-R23 标记）：它是用户轮但不带 MessageContext
        // ——闭合后用户发新消息时，上一条带图消息会被交接行挤出窗口
        if (
          parseReceiptContext(u.row.contextJson) === null &&
          parseHandoffContext(u.row.contextJson) === null
        ) {
          imageReplayTargets.push({
            msgIndex: messages.length - 1,
            workspaceId: u.row.workspaceId,
            contextJson: u.row.contextJson,
          });
        }
      } else {
        messages.push(...u.messages);
        for (let i = 0; i < u.messages.length; i++) timestamps.push(u.endTs);
      }
    }

    // ⑥ prune：最后一条 user 消息之前的旧轮 tool 结果截断（常量与 compaction 同源，
    // 防 双份漂移；与 provider pruneOldToolResults 同规则）
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    const cutoff = lastUserIdx === -1 ? messages.length : lastUserIdx;
    for (let i = 0; i < cutoff; i++) {
      const m = messages[i]!;
      if (m.role === 'tool' && m.content.length > TOOL_RESULT_MAX_LEN) {
        m.content = `${m.content.slice(0, TOOL_RESULT_MAX_LEN)}\n${TRUNCATED_MARKER}`;
      }
    }

    // ⑦ compaction 摘要头注入（合成条不参与 ⑥ 的截断与锚点判定）
    if (compaction) {
      messages.unshift({
        role: 'user',
        content: `[此前对话压缩摘要]\n${compaction.summary}`,
      });
      timestamps.unshift(compaction.coveredUntil);
      // 摘要头使 messages 整体后移一位——重发窗口下标同步修正
      for (const t of imageReplayTargets) t.msgIndex += 1;
    }

    return {
      messages,
      timestamps,
      ...(imageReplayTargets.length > 0 ? { imageReplayTargets } : {}),
    };
  } catch (err) {
    logger.warn('rebuildSessionContext 重建失败，降级为空上下文（fresh-session 形态）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { messages: [], timestamps: [] };
  }
}

/** ExpandedImageItem → LLMMessage.images 元素（path 保留供占位/回溯，provider 映射忽略） */
function toLLMImage(i: ExpandedImageItem): {
  mime: string;
  base64: string;
  w: number;
  h: number;
  path: string;
} {
  return { mime: i.mime, base64: i.base64, w: i.w, h: i.h, path: i.path };
}

/**
 * 近 2 轮图片重发（Task 9 D1，spec 2026-09-26-image-input-multimodal §9）。
 *
 * 对 rebuildSessionContext 产物就地附图：窗口 = imageReplayTargets 末 2 个
 * owner 轮（时序最新两条 user 轮次；当前轮由 Task 8 注入、调用方已在
 * rebuildSessionContext 侧剔除，不占窗口位）。逐轮经 expandImagesOnly 读盘
 * （失败/超限剔除 + warn，绝不阻塞）；预算跨窗口 + 当前轮共享（≤
 * MAX_IMAGES_PER_REQUEST），从最新轮向最旧轮分配，超预算的最先丢（oldest
 * dropped）——只 warn 不改写正文（[图片: name] 锚点由 T7 序列化承载）。
 *
 * vision=false / 无 targets / 预算耗尽 → no-op（无图请求逐字节不变）。
 * 永不抛错（读图失败全部降级为跳过该轮）。
 */
export async function applyRecentImageReplay(
  ctx: RebuiltSessionContext,
  opts: { vision: boolean; budget: number },
): Promise<void> {
  if (!opts.vision || opts.budget <= 0) return;
  const allTargets = ctx.imageReplayTargets;
  if (!allTargets || allTargets.length === 0) return;
  // 窗口 = 时序最后 2 个 owner 轮（更早轮不恢复——正文 [图片: name] 锚点承载）
  const windowTargets = allTargets.slice(-2);
  let budget = Math.min(opts.budget, MAX_IMAGES_PER_REQUEST);
  for (let i = windowTargets.length - 1; i >= 0 && budget > 0; i--) {
    const t = windowTargets[i]!;
    if (t.msgIndex >= ctx.messages.length) continue; // 防御：调用方裁剪过 messages
    const parsed = parseContextJson(t.contextJson);
    if (!parsed?.images || parsed.images.length === 0) continue;
    try {
      const read = await expandImagesOnly(t.workspaceId, parsed.images);
      if (read.length === 0) continue;
      const take = read.slice(0, budget);
      if (take.length < read.length) {
        logger.warn('applyRecentImageReplay：超出请求图片预算，丢弃最旧轮 surplus 图片', {
          path: t.contextJson,
          kept: take.length,
          dropped: read.length - take.length,
        });
      }
      const msg = ctx.messages[t.msgIndex]!;
      msg.images = [...(msg.images ?? []), ...take.map(toLLMImage)];
      budget -= take.length;
    } catch (err) {
      logger.warn('applyRecentImageReplay：窗口轮读图失败，跳过该轮', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 会话近 2 轮图片窗口读取（Task 9 D3，spec §8 dispatch 自动附图的主进程侧）。
 *
 * 取 sessionId 时序最后 windowSize（默认 2）条 owner 轮，逐轮读图合并；
 * 总量 ≤ maxImages（默认 6），从最新轮向最旧轮分配（超限的最先丢 + warn）。
 * 返回按时序升序（旧→新，贴合阅读序）。永不抛错（DB / 读盘失败 → 空数组）。
 */
export async function collectRecentSessionImages(
  sessionId: string,
  opts?: { windowSize?: number; maxImages?: number },
): Promise<ExpandedImageItem[]> {
  const windowSize = opts?.windowSize ?? 2;
  const maxImages = opts?.maxImages ?? MAX_IMAGES_PER_REQUEST;
  try {
    const rows = getDb()
      .prepare(
        `SELECT context_json AS contextJson, workspace_id AS workspaceId FROM messages
         WHERE session_id = ? AND sender = 'owner'
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(sessionId, windowSize) as Array<{ contextJson: string | null; workspaceId: string | null }>;
    const collected: ExpandedImageItem[] = [];
    for (const row of rows) {
      if (collected.length >= maxImages) break;
      const parsed = parseContextJson(row.contextJson);
      if (!parsed?.images || parsed.images.length === 0) continue;
      const read = await expandImagesOnly(row.workspaceId, parsed.images);
      const room = maxImages - collected.length;
      const take = read.slice(0, room);
      if (take.length < read.length) {
        logger.warn('collectRecentSessionImages：超出附图上限，丢弃 surplus 图片', {
          sessionId,
          kept: take.length,
          dropped: read.length - take.length,
        });
      }
      collected.push(...take);
    }
    // 收集序为最新→最旧；反转为时序升序（旧→新）
    return collected.reverse();
  } catch (err) {
    logger.warn('collectRecentSessionImages：窗口读取失败，降级为空（不阻塞 dispatch）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}
