// electron/src/main/hub/view-frames.ts
//
// wire v2 帧聚合（spec 2026-11-17 §4）：message_events 行 → ViewFrame 序列的
// 纯函数投影单点。worker 侧 view-server 消费；thinking 整族在此丢弃（D2 裁剪
// 决策——带宽不出 worker）、text_delta 游程按消息聚合、工具调用 start/result
// 配对成结构化帧、steer 事件投影为带 kind='steer' 标记的 user 帧。
// 纯函数无 DB / 无副作用——全部可测性在此文件。
//
// 帧增量（设计 2026-12-25 §6.3，仅 ext 打开时启用）：ext 是默认关闭、当前没有
// 任何调用方的可选能力（view-server 目前也不传 ext：旧 hub 对未知 kind / 字段整批
// 拒收，默认输出必须与改前逐字相同）。打开 ext 时额外产出 message（生命周期）与
// thinking（占位）两类不带正文的帧，以及 messageId / senderSlug / senderName /
// origin / system / status / error 字段；firstRowid 走旁路（aggregateFramesDetailed /
// TailAggregate.firstRowids，帧页开窗用），线上帧不带。
import type { ViewFrame } from './protocol';
import type { RemoteViewFrame } from './session-wire';
import { TOOL_RESULT_WIRE_BUDGET } from '../storage/messages/event-projection';

/** 单事件 content 封顶（对齐 view-server CONTENT_MAX——帧正文同界） */
const CONTENT_MAX = 256 * 1024;
/** argsExcerpt 预算（字符）——折叠态摘要足够 */
const ARGS_EXCERPT_MAX = 200;

/** 聚合输入行（sessionEvents 查询行的解包形态；payload=null 表示载荷损坏） */
export interface FrameEventRow {
  /** 事件 rowid（全序单调——帧末行 rowid 成为帧 seq） */
  seq: number;
  at: number;
  messageId: string;
  sender: string;
  /** 消息行来源（'hub' = 远端经 session.send 发来；ext 打开时 owner 帧据此定 origin） */
  source?: string;
  eventType: string;
  payload: Record<string, unknown> | null;
}

/** 发言者标签（ext 打开且 view-server 注入 agentLabel 时给 agent 帧带 senderSlug / senderName） */
export interface AgentLabel {
  slug?: string;
  name?: string;
}

/** 聚合选项（ext 缺省 / 假时输出与改前逐字相同） */
export interface AggregateOptions {
  /** 是否输出 1.15 帧增量（message / thinking 帧与新字段） */
  ext?: boolean;
  /** 解析 agent 消息的发言者标签；返回 null 表示无标签（两键都不带） */
  agentLabel?: (sender: string) => AgentLabel | null;
}

/** 内部帧：线上帧 + 整帧首事件的 rowid（帧页开窗用，不上协议） */
export type AggregatedFrame = RemoteViewFrame & { firstRowid: number };

function clamp(text: string): string {
  return text.length > CONTENT_MAX ? text.slice(0, CONTENT_MAX) : text;
}

function isTerminalEvent(eventType: string, payload: Record<string, unknown> | null): boolean {
  if (eventType === 'final') return payload?.status !== 'streaming';
  if (eventType === 'status_change') {
    const s = payload?.status;
    return s === 'done' || s === 'failed' || s === 'aborted';
  }
  return false;
}

/** 消息正文帧的累加器（text/user 共用：owner 消息 → kind='user'）。
 *  段键（2026-11-20 T-070 拍板）：同消息正文遇工具调用边界分段——frameId 段 0
 *  无后缀（无穿插场景兼容既有 id），段 n≥1 为 `${messageId}#${n}`；A 端呈现
 *  与执行端流式视图（文本段/工具交错）一致，不再整合成单块。 */
interface TextAgg {
  frameId: string;
  messageId: string;
  seg: number;
  firstRowid: number;
  lastRowid: number;
  at: number;
  owner: boolean;
  deltas: string[];
  /** final.body 到达后以其为准（单一真相源语义，沿 aggregateTextDeltas）——
   *  分段模式下仅段 0（无穿插）使用；多段消息全文校验见 aggregate 输出段 */
  finalized: string | null;
  terminal: boolean;
  /** 发言者（ext 打开时给 agent 正文帧查 agentLabel） */
  sender: string;
  /** system 行（ext 打开时帧带 system: true） */
  system: boolean;
  /** 消息行来源（ext 打开时 owner 帧据此定 origin） */
  source: string;
}

interface ToolAgg {
  frameId: string;
  firstRowid: number;
  lastRowid: number;
  at: number;
  name: string;
  argsExcerpt?: string;
  result?: string;
  success?: boolean;
  truncated?: boolean;
  /** 所属消息（ext 打开时工具帧带 messageId） */
  messageId: string;
  /** 发言者（ext 打开时查 agentLabel） */
  sender: string;
}

/** message 生命周期帧状态（沿用 RemoteViewFrame['status'] 的非空并集） */
type MessageFrameStatus = NonNullable<RemoteViewFrame['status']>;

/** message 生命周期帧累加器（按 messageId，仅 ext 打开时维护；只收 agent 消息） */
interface MessageAgg {
  messageId: string;
  /** 本次聚合窗口里该消息第一个事件的 rowid（帧 seq 与首事件旁路共用） */
  firstRowid: number;
  at: number;
  sender: string;
  /** 窗口里至少有一个非 direct_body 事件（没有就不出生命周期帧） */
  hasNonDirectBody: boolean;
  status: MessageFrameStatus;
  error?: string;
  /** 该消息最近一个事件是否思考增量（thinking 帧 streaming 的判据之一） */
  lastEventIsThinking: boolean;
}

/** thinking 占位帧累加器（按 messageId，仅 ext 打开时维护；只收 agent 消息） */
interface ThinkingAgg {
  messageId: string;
  /** 第一条思考事件的 rowid（帧页开窗 / openStarts 锚点） */
  firstRowid: number;
  /** 最近一条思考事件的 rowid（帧 seq） */
  lastRowid: number;
  at: number;
  sender: string;
}

/** final 载荷 → message 帧终态（三态之外一律按 done） */
function finalStatusOf(payload: Record<string, unknown>): MessageFrameStatus {
  const s = payload.status;
  return s === 'done' || s === 'failed' || s === 'aborted' ? s : 'done';
}

/** status_change 载荷 → 终态（非终态返回 null，沿 isTerminalEvent 口径） */
function terminalStatusOf(payload: Record<string, unknown> | null): MessageFrameStatus | null {
  const s = payload?.status;
  return s === 'done' || s === 'failed' || s === 'aborted' ? s : null;
}

function argsToExcerpt(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw.slice(0, ARGS_EXCERPT_MAX);
  if (raw !== null && raw !== undefined && typeof raw === 'object') {
    try {
      return JSON.stringify(raw).slice(0, ARGS_EXCERPT_MAX);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface TailAggregate {
  /** 帧序列（帧末行 rowid 升序） */
  frames: RemoteViewFrame[];
  /** 未终态帧（streaming text / 在途 tool / 未终态 message / 未终态 thinking）frameId → 帧首 rowid——tick 重读下限依据 */
  openStarts: ReadonlyMap<string, number>;
  /** 每个输出帧 frameId → 该帧首事件 rowid（帧页开窗用；与 ext 无关） */
  firstRowids: ReadonlyMap<string, number>;
}

/** 消息级终态标记：该消息全部段 terminal。不推段位（seq=段末事件行——final
 *  行不是正文段的定位事件，推位会打乱段/工具交错序，T-070 实测）。 */
function markMessageTerminal(
  texts: Map<string, TextAgg>,
  messageId: string,
): void {
  for (const agg of texts.values()) {
    if (agg.messageId === messageId) agg.terminal = true;
  }
}

/** 核心聚合（aggregateFrames / aggregateFramesDetailed / aggregateTail 共用）。 */
function aggregate(rows: FrameEventRow[], opts?: AggregateOptions): TailAggregate {
  const ext = opts?.ext === true;
  /** ext 打开时给 agent 帧附发言者字段（owner / system 与无标签时两键都不带） */
  const applyAgentLabel = (frame: RemoteViewFrame, sender: string): void => {
    if (!ext || opts?.agentLabel === undefined) return;
    if (sender === 'owner' || sender === 'system') return;
    const label = opts.agentLabel(sender);
    if (label === null || label === undefined) return;
    if (typeof label.slug === 'string') frame.senderSlug = label.slug;
    if (typeof label.name === 'string') frame.senderName = label.name;
  };
  const texts = new Map<string, TextAgg>();
  const tools = new Map<string, ToolAgg>();
  /** message 生命周期帧累加器（ext 打开时按 messageId 维护） */
  const messageAggs = new Map<string, MessageAgg>();
  /** thinking 占位帧累加器（ext 打开时按 messageId 维护） */
  const thinkingAggs = new Map<string, ThinkingAgg>();
  /** 无 callId 工具的栈序配对（同消息内 start/result 依序匹配） */
  const unpairedStack: string[] = [];
  /** steer 帧（独立于消息帧：frameId = messageId:steer:rowid） */
  const steers: RemoteViewFrame[] = [];
  /** 里程碑正文（system 行 body 承载的直落行，过 clamp——与帧正文同界）：
   *  同文的 steer 帧在并入 frames 时丢弃（设计 2026-12-16 R7）。只收非空正文：
   *  空正文的里程碑行不成帧，没有帧能替掉同文的 steer 帧 */
  const milestoneBodies = new Set<string>();
  /** 同消息活动段号（工具边界递增——正文分段聚合） */
  const curSeg = new Map<string, number>();
  /** final 全文（消息级单一真相源：分段一致性校验用） */
  const msgFinalBody = new Map<string, string>();

  const segKey = (messageId: string, seg: number): string =>
    seg === 0 ? messageId : `${messageId}#${seg}`;

  for (const r of rows) {
    const p = r.payload;
    // 帧增量（ext）：agent 消息的生命周期 / 思考占位累加（ext 关闭时完全不进）
    if (ext && r.sender !== 'owner' && r.sender !== 'system') {
      let msg = messageAggs.get(r.messageId);
      if (msg === undefined) {
        msg = {
          messageId: r.messageId, firstRowid: r.seq, at: r.at, sender: r.sender,
          hasNonDirectBody: false, status: 'streaming', lastEventIsThinking: false,
        };
        messageAggs.set(r.messageId, msg);
      }
      if (r.eventType !== 'direct_body') msg.hasNonDirectBody = true;
      const isThinking = r.eventType === 'thinking_delta' || r.eventType === 'thinking';
      msg.lastEventIsThinking = isThinking;
      if (isThinking) {
        const thinking = thinkingAggs.get(r.messageId);
        if (thinking === undefined) {
          thinkingAggs.set(r.messageId, {
            messageId: r.messageId, firstRowid: r.seq, lastRowid: r.seq, at: r.at, sender: r.sender,
          });
        } else {
          thinking.lastRowid = r.seq;
          thinking.at = r.at;
        }
      }
    }
    switch (r.eventType) {
      // 裁剪面：thinking 整族丢弃（含旧 'thinking' 类型——legacy 投影同款宽容）
      case 'thinking_delta':
      case 'thinking':
        continue;
      case 'steer': {
        const body = p !== null && typeof p.body === 'string' ? p.body : null;
        if (body === null) continue;
        const frameId = `${r.messageId}:steer:${r.seq}`;
        steers.push({
          frameId, seq: r.seq, at: r.at, role: 'user', kind: 'steer', content: clamp(body),
        });
        continue;
      }
      case 'tool_call_start': {
        if (p === null) continue;
        const name = typeof p.toolName === 'string' ? p.toolName : 'unknown';
        const callId = typeof p.callId === 'string' && p.callId !== '' ? p.callId : null;
        const frameId = callId ?? `tool:${r.seq}`;
        if (tools.has(frameId)) continue; // 幂等：重复 start 忽略
        // 正文分段边界：同消息工具开始 → 后续 delta 开新段（段 0 无后缀兼容）
        curSeg.set(r.messageId, (curSeg.get(r.messageId) ?? 0) + 1);
        tools.set(frameId, {
          frameId, firstRowid: r.seq, lastRowid: r.seq, at: r.at,
          name, argsExcerpt: argsToExcerpt(p.args),
          messageId: r.messageId, sender: r.sender,
        });
        if (callId === null) unpairedStack.push(frameId);
        continue;
      }
      case 'tool_call_result': {
        if (p === null) continue;
        const callId = typeof p.callId === 'string' && p.callId !== '' ? p.callId : null;
        const target = callId !== null ? tools.get(callId) : undefined;
        const frameId = target?.frameId ?? (callId !== null ? callId : unpairedStack.shift());
        if (frameId === undefined) continue; // 孤 result：丢弃不炸
        const agg = tools.get(frameId);
        if (agg === undefined) continue;
        agg.lastRowid = r.seq;
        agg.at = r.at;
        const result = typeof p.result === 'string' ? p.result : null;
        if (result !== null) {
          if (result.length > TOOL_RESULT_WIRE_BUDGET) {
            agg.result = result.slice(0, TOOL_RESULT_WIRE_BUDGET);
            agg.truncated = true;
          } else {
            agg.result = result;
          }
        }
        if (typeof p.success === 'boolean') agg.success = p.success;
        continue;
      }
      case 'text_delta': {
        const delta = p !== null && typeof p.delta === 'string' ? p.delta : null;
        if (delta === null) continue;
        const seg = curSeg.get(r.messageId) ?? 0;
        const key = segKey(r.messageId, seg);
        const agg = texts.get(key) ?? {
          frameId: key, messageId: r.messageId, seg, firstRowid: r.seq, lastRowid: r.seq, at: r.at,
          owner: r.sender === 'owner', deltas: [], finalized: null, terminal: false,
          sender: r.sender, system: r.sender === 'system', source: r.source ?? '',
        };
        agg.deltas.push(delta);
        agg.lastRowid = r.seq;
        agg.at = r.at;
        texts.set(key, agg);
        continue;
      }
      case 'final': {
        if (p === null) continue; // corrupt final：不定稿不建帧（误判终态=空气泡+假收敛）
        if (typeof p?.body === 'string') msgFinalBody.set(r.messageId, p.body);
        if (isTerminalEvent(r.eventType, p)) markMessageTerminal(texts, r.messageId);
        if (ext) {
          const msg = messageAggs.get(r.messageId);
          if (msg !== undefined) {
            msg.status = finalStatusOf(p);
            if (typeof p.error === 'string') msg.error = p.error;
          }
        }
        continue;
      }
      case 'status_change': {
        if (isTerminalEvent(r.eventType, p)) {
          markMessageTerminal(texts, r.messageId);
          if (ext) {
            const msg = messageAggs.get(r.messageId);
            const status = terminalStatusOf(p);
            if (msg !== undefined && status !== null) msg.status = status;
          }
        }
        continue;
      }
      default: {
        // body 承载的直落行：owner=任务书原文（user 帧）；system=里程碑行
        // （【发起方指令】/【打回理由】等——legacy 投影可见，wire2 对齐不丢行）
        if (typeof p?.body === 'string' && (r.sender === 'owner' || r.sender === 'system')) {
          // 空正文的里程碑行不成帧（emit 处空正文不占帧）——进集合会误丢空正文的 steer 帧
          if (r.sender === 'system' && p.body !== '') milestoneBodies.add(clamp(p.body));
          const agg = texts.get(r.messageId) ?? {
            frameId: r.messageId, messageId: r.messageId, seg: 0, firstRowid: r.seq, lastRowid: r.seq, at: r.at,
            owner: r.sender === 'owner', deltas: [], finalized: null, terminal: true,
            sender: r.sender, system: r.sender === 'system', source: r.source ?? '',
          };
          agg.finalized = p.body;
          agg.lastRowid = Math.max(agg.lastRowid, r.seq);
          agg.at = r.at;
          texts.set(r.messageId, agg);
        }
        // 其余事件类型（todo_update/dispatch_start/segment_boundary/…）丢弃
        continue;
      }
    }
  }

  const frames: RemoteViewFrame[] = [];
  const openStarts = new Map<string, number>();
  const firstRowids = new Map<string, number>();

  // 帧增量（ext）：message 生命周期帧 → thinking 占位帧（先于既有帧推入，同 seq
  // 平手时稳定排序保持「生命周期 → 思考 → 正文 / 工具」；ext 关闭时完全不进）
  if (ext) {
    for (const msg of messageAggs.values()) {
      if (!msg.hasNonDirectBody) continue;
      const frame: RemoteViewFrame = {
        frameId: `msg:${msg.messageId}`, seq: msg.firstRowid, at: msg.at,
        role: 'assistant', kind: 'message', messageId: msg.messageId, status: msg.status,
      };
      if (msg.error !== undefined) frame.error = msg.error;
      applyAgentLabel(frame, msg.sender);
      if (msg.status === 'streaming') openStarts.set(frame.frameId, msg.firstRowid);
      firstRowids.set(frame.frameId, msg.firstRowid);
      frames.push(frame);
    }
    for (const thinking of thinkingAggs.values()) {
      const msg = messageAggs.get(thinking.messageId);
      if (msg === undefined) continue;
      const terminal = msg.status !== 'streaming';
      const frame: RemoteViewFrame = {
        frameId: `think:${thinking.messageId}`, seq: thinking.lastRowid, at: thinking.at,
        role: 'assistant', kind: 'thinking', messageId: thinking.messageId,
        streaming: !terminal && msg.lastEventIsThinking,
      };
      applyAgentLabel(frame, thinking.sender);
      // 未终态的思考帧恒进 openStarts——否则正文开始 / 消息收尾时思考事件滑出
      // 尾部重读窗口，主节点永远收不到「思考结束」；终态后不再登记
      if (!terminal) openStarts.set(frame.frameId, thinking.firstRowid);
      firstRowids.set(frame.frameId, thinking.firstRowid);
      frames.push(frame);
    }
  }

  // 消息分组（段序输出）；final 全文校验：分段拼接 ≠ final.body（delta 丢失/损坏）
  // → 该消息退化为单帧全文（单一真相源兜底——段级没有权威数据）
  const byMessage = new Map<string, TextAgg[]>();
  for (const agg of texts.values()) {
    const list = byMessage.get(agg.messageId) ?? [];
    list.push(agg);
    byMessage.set(agg.messageId, list);
  }
  const emit = (agg: TextAgg, contentOverride?: string): void => {
    const content = contentOverride ?? agg.finalized ?? agg.deltas.join('');
    if (content === '') return; // 空正文不占帧（未终态=尚无内容；终态=tool-only 回合零气泡）
    const streaming = !agg.owner && !agg.terminal;
    const frame: RemoteViewFrame = {
      frameId: agg.frameId, seq: agg.lastRowid, at: agg.at,
      role: agg.owner ? 'user' : 'assistant',
      kind: agg.owner ? 'user' : 'text',
      content: clamp(content),
    };
    if (ext) {
      if (agg.owner) frame.origin = agg.source === 'hub' ? 'owner' : 'local';
      else if (agg.system) frame.system = true;
      else applyAgentLabel(frame, agg.sender);
    }
    if (streaming) {
      frame.streaming = true;
      openStarts.set(agg.frameId, agg.firstRowid);
    }
    firstRowids.set(frame.frameId, agg.firstRowid);
    frames.push(frame);
  };

  for (const [messageId, segs] of byMessage) {
    segs.sort((a, b) => a.seg - b.seg);
    const finalBody = msgFinalBody.get(messageId);
    if (finalBody !== undefined) {
      const joined = segs.map((x) => x.deltas.join('')).join('');
      if (joined !== finalBody) {
        // 退化：全文单帧挂段 0 位（final.body 权威——delta 丢失/乱序兜底；
        // 单段消息即旧「final 定稿」行为；段 1+ 半截帧由 wire 替换消解）
        emit({ ...segs[0]!, deltas: [finalBody], finalized: finalBody, terminal: true });
        continue;
      }
    }
    for (const agg of segs) emit(agg);
  }
  for (const agg of tools.values()) {
    const tool: NonNullable<RemoteViewFrame['tool']> = { name: agg.name };
    if (agg.argsExcerpt !== undefined) tool.argsExcerpt = agg.argsExcerpt;
    if (agg.result !== undefined) tool.result = agg.result;
    if (agg.success !== undefined) tool.success = agg.success;
    if (agg.truncated === true) tool.truncated = true;
    const frame: RemoteViewFrame = {
      frameId: agg.frameId, seq: agg.lastRowid, at: agg.at,
      role: 'assistant', kind: 'tool', tool,
    };
    if (ext) {
      frame.messageId = agg.messageId;
      applyAgentLabel(frame, agg.sender);
    }
    if (agg.result === undefined) openStarts.set(agg.frameId, agg.firstRowid); // 在途工具
    firstRowids.set(frame.frameId, agg.firstRowid);
    frames.push(frame);
  }
  // steer 帧单行自终态：不入 openStarts（终审 C2——入列会永久锚定 tick 重读窗口，
  // 窗口一旦超 TAIL_BATCH_MAX 即冻结实时流）
  // 防御性规则（设计 2026-12-16 R7 / 附录 B3）：同一聚合内 steer 帧正文与里程碑
  // 文本帧（sender='system'、body 承载的直落行）完全相同时丢弃 steer 帧。执行方的
  // 里程碑行只 insertMessage、没有事件行，真实链路上不触发；里程碑行将来带上
  // 事件行时生效。按成帧后的正文比较（两边都过 clamp）、完全相等才丢；判定放在
  // 并入 frames 的这一步——里程碑行可能排在 steer 行之后，rows 的顺序不保证，
  // 收集阶段判不到后到的里程碑行。
  for (const f of steers) {
    if (f.content !== undefined && milestoneBodies.has(f.content)) continue;
    firstRowids.set(f.frameId, f.seq);
    frames.push(f);
  }
  frames.sort((a, b) => a.seq - b.seq);
  return { frames, openStarts, firstRowids };
}

/** 事件行 → 帧序列（渲染投影用）。ext 缺省 / 关时只出既有 wire v2 帧种（ViewFrame[]，既有调用方零感知）。 */
export function aggregateFrames(rows: FrameEventRow[], opts?: AggregateOptions & { ext?: false }): ViewFrame[];
/** 事件行 → 帧序列（ext 打开时含 1.15 的 message / thinking 帧与新字段）。 */
export function aggregateFrames(rows: FrameEventRow[], opts?: AggregateOptions): RemoteViewFrame[];
export function aggregateFrames(rows: FrameEventRow[], opts?: AggregateOptions): RemoteViewFrame[] {
  return aggregate(rows, opts).frames;
}

/** 帧页开窗用：每帧附加整帧首事件 rowid（上线前剥掉 firstRowid）。 */
export function aggregateFramesDetailed(rows: FrameEventRow[], opts?: AggregateOptions): AggregatedFrame[] {
  const { frames, firstRowids } = aggregate(rows, opts);
  return frames.map((frame) => {
    const firstRowid = firstRowids.get(frame.frameId);
    if (firstRowid === undefined) throw new Error(`帧缺首事件 rowid：${frame.frameId}`);
    return { ...frame, firstRowid };
  });
}

/** tick 伴生形态：帧序列 + 未终态帧重读下限 + 每帧首事件 rowid（游标语义见 view-server tick 注释）。 */
export function aggregateTail(rows: FrameEventRow[], opts?: AggregateOptions): TailAggregate {
  return aggregate(rows, opts);
}
