// renderer/src/lib/stream-aggregator.ts
//
// message_events → AggregatedStream 的可续算折叠与它的薄包装。
//
// 这是 A 子系统的核心不变量：
//   实时显示（增量 events 推送）和重启显示（一次性 loadAll events）
//   共用同一个折叠——实时走 push + snapshot()，重启经 aggregateEvents 从头折叠——保证 UI 完全一致。
//   改聚合逻辑要改折叠的 push / snapshot()，不要只改 aggregateEvents 这个薄包装（那样两路会分叉）。
//
// 输入约定：events 必须按 seq 升序（DB 层 ORDER BY seq ASC 已保证）。
// 输出：聚合后的 StreamState-like 结构（与 stream.store 的 StreamState 兼容字段）。
import type { MessageEventRow, TodoItem } from '../ipc/types';
import { HiddenContextStripper } from './text-hygiene';

/**
 * 合成标记事件的序号阈值（镜像主进程 `storage/messages/event-projection.ts` 的同名常量）：
 * 序号达到这个阈值的事件不是数据库里落盘的真实事件，而是线协议合成的标记
 * （生产上只有 `thinking_truncated`）；真实事件的序号由数据库计数器分配，是小整数。
 * 两侧数值由 `stream-aggregator.test.ts` 的同步锁钉住——必须同一次提交一起改。
 */
export const THINKING_TRUNCATED_SEQ = 1_000_000_000;

/** 判定事件序号是否为合成标记（序号 ≥ 阈值）。 */
export function isSyntheticMarkerSeq(seq: number): boolean {
  return seq >= THINKING_TRUNCATED_SEQ;
}

/**
 * 只看「前文尾部 8 个字符 + 本增量」判断是否出现 `<secrecy>` 开标签：
 * 开标签长 9，被增量边界切开的开标签一定完整落在这个窗口里（§4.5）。
 */
function windowHasOpenTag(tail: string, delta: string): boolean {
  return (tail + delta).includes('<secrecy>');
}

/**
 * 在单独维护的尾部短串上追加增量并保留末 8 个字符。
 * 不对正在累积的长正文做 `slice(-8)`——那会把整串拍平，每次都是 O(正文长度)。
 */
function nextTail(tail: string, delta: string): string {
  return delta.length >= 8 ? delta.slice(-8) : (tail + delta).slice(-8);
}

/** 段的旁路元数据（与 segs 并排存放）。 */
interface SegmentMeta {
  /** 是否已对外暴露：修改前必须先克隆（写时复制） */
  exposed: boolean;
  /** 正文是否出现过 `<secrecy>` 开标签（一旦为真不回退；thinking 段恒假） */
  hasHiddenTag: boolean;
  /** 正文尾部 8 个字符（跨增量边界识别被切开的开标签；thinking 段不用） */
  tail: string;
  /** 正文的增量剥离状态机（首次检测到开标签时用当前全文构造；无状态重跑已弃用） */
  stripper: HiddenContextStripper | null;
  /** 正文剥离结果缓存（段再被修改时清空） */
  stripped: string | null;
}

export interface AggregatedToolCall {
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  result: string | null; // null = 执行中
  success: boolean | null; // null = 执行中
  /** wire 截断标志（历史加载路径）：result 是预览，展开经 getMessageToolResults 补全量 */
  resultTruncated?: boolean;
  /** 截断前的全量字符数（截断事件的 fullLength 携带；未截断为 undefined） */
  resultFullLength?: number;
}

export interface AggregatedDispatch {
  callId: string;
  /** 委派工具名（dispatch:<slug> 同步 / dispatch_bg:<slug> 后台）——终态收敛区分 delegated/aborted 的判别键（F2） */
  toolName: string;
  subStreamSessionId: string;
  subAgentName: string;
  subAgentAvatar?: string;
  task: string;
  /**
   * aborted = 流到达终态时仍未收到回执的同步委派（用户停止 / 流失败）。
   * runtime 中断路径刻意不回填 dispatch result（防「中断-重试」死循环），
   * 由 aggregateEvents 终态收敛把 executing/queued 改写为 aborted——
   * 与 tool_call 段的 '(已中断)' 收敛同源。
   * delegated = dispatch_bg 后台委派在流终态时仍未收割（F2）——派发成功、
   * 后台任务可能在途或已完成后未收割，诚实展示「已派出」，不再误判中断。
   * dispatched = 派发不等待（设计 2026-11-26 §6.2）的派出确认——非终态：
   * 子 agent 仍在跑，终态收敛不触碰（只改写 executing / queued）。
   */
  status:
    | 'queued'
    | 'executing'
    | 'completed'
    | 'failed'
    | 'timeout'
    | 'aborted'
    | 'delegated'
    | 'dispatched';
}

export interface AggregatedStream {
  thinking: string;
  text: string;
  toolCalls: AggregatedToolCall[];
  todos: TodoItem[];
  dispatches: AggregatedDispatch[];
  status: 'streaming' | 'done' | 'failed' | 'aborted' | 'awaiting_renewal';
  /**
   * final 事件携带的错误文本（status='failed'/'awaiting_renewal' 时存在）；
   * 成功/中断流为 undefined。
   * awaiting_renewal（软续期）：预算耗尽的流 DB 行仍为 failed，但 final 事件
   * 带 reason='budget_exhausted'——呈现层以待续期卡替代错误框。
   */
  error?: string;
  /**
   * thinking wire 截断标志（2026-10-14 P0-2）：历史加载时终态消息的 thinking
   * 只送了预览（THINKING_WIRE_BUDGET 字符）——thinking_truncated marker 置位。
   * 展开折叠区经 getMessageThinking 拉全量、expandThinking 归并后标志清除。
   */
  thinkingTruncated?: boolean;
  /** 截断前的 thinking 全量字符数（marker 携带；未截断为 undefined） */
  thinkingFullChars?: number;
  /**
   * 时间线事件列表。
   * 约束（设计 2026-12-25 §4.3）：无合成标记时快照返回的是内部共享的活数组，
   * 后续 push 会继续往里追加——新增消费者不得用它的引用做缓存依赖，
   * 需要稳定快照就自己拷贝。
   */
  events: Array<{ seq: number; type: string; content?: string }>;
  /**
   * 时间线分段：thinking / text / tool_call / dispatch 按事件实际发生顺序交错。
   * UI 据此线性渲染（先想 → 再调工具 → 后说话），而非按类型分块堆叠。
   */
  segments: StreamSegment[];
  /**
   * 远端镜像思考占位在场（远端会话 · 步 1 任务 10 修复波）：占位段不写 thinking
   * 平铺字段（mirror 思考事件无 delta 载荷）——门控（MessageBubble / AgentReplyGroup
   * 的 hasStreamContent）据此在流终态后仍走流渲染，占位段不因 done 被静态正文吞掉。
   * 可选：手搓流夹具（测试）缺省 = 无占位；聚合器恒产出真值。
   */
  hasThinkingPlaceholder?: boolean;
}

export type StreamSegment =
  | {
      kind: 'thinking';
      text: string;
      /**
       * 远端镜像思考占位（远端会话 · 步 1 任务 10，spec §7.7）：载荷带 mirror 的
       * thinking_delta 取或建本段——思考正文不出子节点，占位段给「远端未传输」；
       * 本地思考事件并入本段时只追加文字、不改本标记。
       */
      placeholder?: boolean;
    }
  | { kind: 'text'; text: string }
  | {
      kind: 'tool_call';
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
      result: string | null;
      success: boolean | null;
      /** wire 截断标志（与 AggregatedToolCall 同义，chip 展开拉全量用） */
      resultTruncated?: boolean;
      resultFullLength?: number;
    }
  | {
      kind: 'dispatch';
      callId: string;
      toolName: string;
      subStreamSessionId: string;
      subAgentName: string;
      subAgentAvatar?: string;
      task: string;
      status: AggregatedDispatch['status'];
    };

/**
 * 生产端聚合快照状态（2026-12-27 第五批 Task 5，设计 §G.2.13）：渲染层折叠内部状态的
 * 可序列化镜像。与 electron/src/main/im/stream-snapshot.ts 的 StreamSnapshotState
 * 逐字同形（契约锁 electron/tests/im/stream-snapshot.test.ts 绑定）——改字段必须两侧同步。
 *
 * 全部字段可 JSON 序列化（Map 用 [key, value][] 数组保插入序）；派生元数据（meta /
 * 剥离状态）不传，由构造函数从原始文本重建。streamError / thinkingFullChars 未定义时
 * 省略键（不出现 undefined 值）。
 */
export interface StreamAggregatorState {
  thinking: string;
  text: string;
  status: 'streaming' | 'done' | 'failed' | 'aborted' | 'awaiting_renewal';
  streamError?: string;
  thinkingTruncated: boolean;
  thinkingFullChars?: number;
  todos: TodoItem[];
  thinkingPlaceholder: boolean;
  toolStarts: Array<[string, { toolName: string; args: Record<string, unknown> }]>;
  toolResults: Array<
    [
      string,
      { result: string; success: boolean; resultTruncated?: boolean; resultFullLength?: number },
    ]
  >;
  dispatchStarts: Array<
    [
      string,
      {
        callId: string;
        toolName: string;
        subStreamSessionId: string;
        subAgentName: string;
        subAgentAvatar?: string;
        task: string;
      },
    ]
  >;
  dispatchStatuses: Array<
    [
      string,
      'queued' | 'executing' | 'completed' | 'failed' | 'timeout' | 'aborted' | 'delegated' | 'dispatched',
    ]
  >;
  segs: StreamSegment[];
  timeline: Array<{ seq: number; type: string; content?: string }>;
  markers: Array<{ seq: number; type: string; content?: string }>;
  realMonotonic: boolean;
  markersMonotonic: boolean;
  processedCount: number;
}

export interface StreamAggregator {
  /** 按到达顺序处理一个事件 */
  push(event: MessageEventRow): void;
  /** 当前聚合结果；对聚合语义是纯投影（终态收敛与隐藏上下文剥离都输出新对象，不写回段与聚合状态——
   *  只写剥离缓存与「已暴露」标记），可重复调用 */
  snapshot(): AggregatedStream;
  /** 已处理的事件数（含合成标记） */
  readonly size: number;
  /** 累计 push 次数（回归锁用）；当前与 size 是同一个计数，只为回归锁保留 */
  readonly processed: number;
}

/**
 * 流终态时仍未落定的派发段收敛成什么（F2）：`dispatch_bg:` 的后台委派走 gather 旁路，
 * 仍未收割的收敛为 delegated（已派出）；同步 dispatch 才收敛 aborted。
 * 「是否处于终态且未落定」由调用处判断——两处的状态来源不同（段上的状态 / Map 里的状态或缺省）。
 */
function convergeStaleDispatch(toolName: string): 'delegated' | 'aborted' {
  return toolName.startsWith('dispatch_bg:') ? 'delegated' : 'aborted';
}

/** 可续算折叠的内部实现（设计 2026-12-25 §4.1–§4.3）。 */
class StreamAggregatorImpl implements StreamAggregator {
  // 折叠的内部状态：原 aggregateEvents 的局部变量
  private thinking = '';
  private text = '';
  private status: AggregatedStream['status'] = 'streaming';
  private streamError: string | undefined;
  private thinkingTruncated = false;
  private thinkingFullChars: number | undefined;
  private todos: TodoItem[] = [];
  /**
   * 远端镜像思考占位在场（远端会话 · 步 1 任务 10）：只在 push 的镜像思考分支置真、
   * 不清——与「段里存在 placeholder 思考段」恒等（占位标记只加不删，写时复制原样带上）
   */
  private thinkingPlaceholder = false;

  // tool_call / dispatch 按 callId 暂存 start payload，再被 result 配对
  private toolStarts = new Map<string, { toolName: string; args: Record<string, unknown> }>();
  private toolResults = new Map<
    string,
    { result: string; success: boolean; resultTruncated?: boolean; resultFullLength?: number }
  >();
  private dispatchStarts = new Map<string, Omit<AggregatedDispatch, 'status'>>();
  private dispatchStatuses = new Map<string, AggregatedDispatch['status']>();

  // 时间线分段（UI 线性渲染的数据源）；meta 与 segs 并排存放
  private segs: StreamSegment[] = [];
  private meta: SegmentMeta[] = [];

  // 平铺正文的隐藏上下文标志、尾部短串与增量剥离状态（只对正文增量更新，畸形载荷忽略）
  private textHasHiddenTag = false;
  private textTail = '';
  private textStripper: HiddenContextStripper | null = null;
  private textStripped: string | null = null;

  // 真实事件与合成标记分开登记（合成标记的序号恒大于真实序号）
  private timeline: AggregatedStream['events'] = [];
  private markers: AggregatedStream['events'] = [];
  private realMonotonic = true;
  private markersMonotonic = true;

  private processedCount = 0;

  /**
   * 不传 state 时从空状态开始（createStreamAggregator）；传入快照状态时原样恢复全部
   * 聚合字段与原始段/时间线，旁路元数据从原始文本重建（hasHiddenTag / tail / stripper；
   * exposed=false、stripped=null）——之后 push / snapshot 与从头折叠完全一致。
   */
  constructor(state?: StreamAggregatorState) {
    if (state === undefined) return;
    this.thinking = state.thinking;
    this.text = state.text;
    this.status = state.status;
    this.streamError = state.streamError;
    this.thinkingTruncated = state.thinkingTruncated;
    this.thinkingFullChars = state.thinkingFullChars;
    this.todos = state.todos;
    this.thinkingPlaceholder = state.thinkingPlaceholder;
    this.toolStarts = new Map(state.toolStarts);
    this.toolResults = new Map(state.toolResults);
    this.dispatchStarts = new Map(state.dispatchStarts);
    this.dispatchStatuses = new Map(state.dispatchStatuses);
    this.segs = state.segs.map((seg): StreamSegment => ({ ...seg }));
    // 段元数据逐个从原始文本重建：thinking / tool_call / dispatch 段没有隐藏上下文状态
    this.meta = this.segs.map((seg) => {
      if (seg.kind !== 'text') {
        return { exposed: false, hasHiddenTag: false, tail: '', stripper: null, stripped: null };
      }
      const hasHiddenTag = seg.text.includes('<secrecy>');
      return {
        exposed: false,
        hasHiddenTag,
        tail: nextTail('', seg.text),
        stripper: hasHiddenTag ? new HiddenContextStripper(seg.text) : null,
        stripped: null,
      };
    });
    // 平铺正文的同类状态从原始文本重建
    this.textHasHiddenTag = state.text.includes('<secrecy>');
    this.textTail = nextTail('', state.text);
    this.textStripper = this.textHasHiddenTag ? new HiddenContextStripper(state.text) : null;
    this.textStripped = null;
    this.timeline = state.timeline.map((e) => ({ ...e }));
    this.markers = state.markers.map((e) => ({ ...e }));
    this.realMonotonic = state.realMonotonic;
    this.markersMonotonic = state.markersMonotonic;
    this.processedCount = state.processedCount;
  }

  get size(): number {
    return this.processedCount;
  }

  get processed(): number {
    return this.processedCount;
  }

  private pushSegment(seg: StreamSegment): void {
    this.segs.push(seg);
    this.meta.push({ exposed: false, hasHiddenTag: false, tail: '', stripper: null, stripped: null });
  }

  /**
   * 段的写时复制：修改已有段之前先调它——对外暴露过的对象永不被就地修改。
   * 元数据里的开标签标志与尾部短串随段带到新段上，只清剥离缓存。
   */
  private segForWrite(i: number): StreamSegment {
    if (this.meta[i]!.exposed) {
      this.segs[i] = { ...this.segs[i]! } as StreamSegment;
      const old = this.meta[i]!;
      this.meta[i] = {
        exposed: false,
        hasHiddenTag: old.hasHiddenTag, // 按构造恒为 false：带标志的正文段经快照恒返回剥离副本、不会被标已暴露；防御性携带
        tail: old.tail,
        // 可直接沿用：旧 meta 随即被替换、对象无其他引用；后续 append 只写状态机、旧快照持有的是字符串
        stripper: old.stripper,
        stripped: null,
      };
    }
    return this.segs[i]!;
  }

  /** 记录正文段收到一次增量：推进增量剥离状态机、更新尾部短串，并清掉剥离缓存。 */
  private noteTextSegmentDelta(i: number, delta: string): void {
    const meta = this.meta[i]!;
    if (meta.hasHiddenTag) {
      meta.stripper!.append(delta);
    } else if (windowHasOpenTag(meta.tail, delta)) {
      meta.hasHiddenTag = true;
      const seg = this.segs[i];
      meta.stripper = new HiddenContextStripper(seg !== undefined && seg.kind === 'text' ? seg.text : delta);
    }
    meta.tail = nextTail(meta.tail, delta);
    meta.stripped = null;
  }

  private appendTextSegment(kind: 'thinking' | 'text', delta: string): void {
    const lastIndex = this.segs.length - 1;
    const last = this.segs[lastIndex];
    if (last !== undefined && last.kind === kind) {
      const seg = this.segForWrite(lastIndex);
      if (seg.kind === 'thinking' || seg.kind === 'text') seg.text += delta;
      if (kind === 'text') this.noteTextSegmentDelta(lastIndex, delta);
    } else {
      this.pushSegment({ kind, text: delta });
      if (kind === 'text') this.noteTextSegmentDelta(this.segs.length - 1, delta);
    }
  }

  push(event: MessageEventRow): void {
    const p = event.payload;
    switch (event.eventType) {
      case 'thinking_delta':
      case 'thinking':
        // 两种事件共用镜像占位分支：步 1 线协议对 thinking / thinking_delta 的出口
        // 清洗同分支（载荷整体替换成 { mirror: true }，无 delta）——镜像复制可带来
        // 旧 schema 的 'thinking' 行，渲染层静默丢弃就是两端契约不对齐
        if (p.mirror === true) {
          // 远端镜像思考事件：取或建「当前思考段」并标占位——思考正文不出子节点
          // （spec §7.7），mirror / remoteSeq 键不进段；其后镜像 text_delta 走既有
          // 路径自然另起新文本段。改已有段走写时复制（已暴露的段不就地修改）。
          // 镜像载荷没有 delta：本分支先于本地正文累加，不会被喂进 thinking / 段正文
          const lastIndex = this.segs.length - 1;
          const last = this.segs[lastIndex];
          if (last !== undefined && last.kind === 'thinking') {
            const seg = this.segForWrite(lastIndex);
            if (seg.kind === 'thinking') seg.placeholder = true;
          } else {
            this.pushSegment({ kind: 'thinking', text: '', placeholder: true });
          }
          // 占位只置不清：标志恒等于「段里有 placeholder 思考段」
          this.thinkingPlaceholder = true;
          break;
        }
        // 非 mirror：thinking_delta 走本地正文追加；legacy 'thinking' 维持现状不处理
        if (event.eventType === 'thinking_delta' && typeof p.delta === 'string') {
          this.thinking += p.delta;
          this.appendTextSegment('thinking', p.delta);
        }
        break;
      case 'text_delta':
        if (typeof p.delta === 'string') {
          this.text += p.delta;
          if (this.textHasHiddenTag) {
            this.textStripper!.append(p.delta);
          } else if (windowHasOpenTag(this.textTail, p.delta)) {
            this.textHasHiddenTag = true;
            this.textStripper = new HiddenContextStripper(this.text);
          }
          this.textTail = nextTail(this.textTail, p.delta);
          this.textStripped = null;
          this.appendTextSegment('text', p.delta);
        }
        break;
      case 'tool_call_start': {
        if (typeof p.callId === 'string' && typeof p.toolName === 'string') {
          // P0-6：dispatch 委派在 v2 生产链路以 tool_call_start(isDispatch) 落库
          //（dispatch_start 事件类型从不产生）——按 isDispatch 分流为 dispatch 段，
          // 否则委派被渲染成普通工具卡片，chip/子流嵌套永远不出现。
          if (p.isDispatch === true && typeof p.subStreamSessionId === 'string') {
            const args = (p.args as Record<string, unknown>) ?? {};
            const start = {
              callId: p.callId,
              toolName: typeof p.toolName === 'string' ? p.toolName : '',
              subStreamSessionId: p.subStreamSessionId,
              subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
              ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
              task: typeof args.task === 'string' ? args.task : '',
            };
            this.dispatchStarts.set(p.callId, start);
            this.dispatchStatuses.set(p.callId, 'executing');
            this.pushSegment({ kind: 'dispatch', ...start, status: 'executing' });
            break;
          }
          this.toolStarts.set(p.callId, {
            toolName: p.toolName,
            args: (p.args as Record<string, unknown>) ?? {},
          });
          this.pushSegment({
            kind: 'tool_call',
            callId: p.callId,
            toolName: p.toolName,
            args: (p.args as Record<string, unknown>) ?? {},
            result: null,
            success: null,
          });
        }
        break;
      }
      case 'tool_call_result': {
        if (typeof p.callId === 'string') {
          // dispatch 回执：subStatus 携带完成/失败/超时/已派出——更新 dispatch 段状态，
          // 不进普通 toolResults（避免 dispatch 出现在平铺 toolCalls 造成双重渲染）
          if (
            p.subStatus === 'completed' ||
            p.subStatus === 'failed' ||
            p.subStatus === 'timeout' ||
            p.subStatus === 'dispatched'
          ) {
            this.dispatchStatuses.set(p.callId, p.subStatus);
            for (let i = this.segs.length - 1; i >= 0; i--) {
              const seg = this.segs[i]!;
              if (seg.kind === 'dispatch' && seg.callId === p.callId) {
                const target = this.segForWrite(i);
                if (target.kind === 'dispatch') target.status = p.subStatus;
                break;
              }
            }
            break;
          }
          this.toolResults.set(p.callId, {
            result: typeof p.result === 'string' ? p.result : '',
            success: p.success === true,
            // wire 截断标志透传（未截断事件无 truncated 键 → undefined）
            ...(p.truncated === true
              ? { resultTruncated: true, ...(typeof p.fullLength === 'number' ? { resultFullLength: p.fullLength } : {}) }
              : {}),
          });
          // 从尾部找最近的未配对同 callId tool 段（result 总在 start 之后）
          for (let i = this.segs.length - 1; i >= 0; i--) {
            const seg = this.segs[i]!;
            if (seg.kind === 'tool_call' && seg.callId === p.callId) {
              if (seg.result === null) {
                const target = this.segForWrite(i);
                if (target.kind === 'tool_call') {
                  target.result = typeof p.result === 'string' ? p.result : '';
                  target.success = p.success === true;
                  if (p.truncated === true) {
                    target.resultTruncated = true;
                    if (typeof p.fullLength === 'number') target.resultFullLength = p.fullLength;
                  }
                }
              }
              break;
            }
          }
        }
        break;
      }
      case 'todo_update':
        if (Array.isArray(p.todos)) {
          this.todos = p.todos as TodoItem[];
        }
        break;
      case 'dispatch_start':
        if (typeof p.callId === 'string' && typeof p.subStreamSessionId === 'string') {
          this.dispatchStarts.set(p.callId, {
            callId: p.callId,
            toolName: '',
            subStreamSessionId: p.subStreamSessionId,
            subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
            ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
            task: typeof p.task === 'string' ? p.task : '',
          });
          this.dispatchStatuses.set(p.callId, 'executing');
          this.pushSegment({
            kind: 'dispatch',
            callId: p.callId,
            toolName: '',
            subStreamSessionId: p.subStreamSessionId,
            subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
            ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
            task: typeof p.task === 'string' ? p.task : '',
            status: 'executing',
          });
        }
        break;
      case 'dispatch_result':
        if (
          typeof p.callId === 'string' &&
          (p.status === 'completed' ||
            p.status === 'failed' ||
            p.status === 'timeout' ||
            p.status === 'dispatched')
        ) {
          this.dispatchStatuses.set(p.callId, p.status);
          for (let i = this.segs.length - 1; i >= 0; i--) {
            const seg = this.segs[i]!;
            if (seg.kind === 'dispatch' && seg.callId === p.callId) {
              const target = this.segForWrite(i);
              if (target.kind === 'dispatch') target.status = p.status;
              break;
            }
          }
        }
        break;
      case 'segment_boundary':
        // 仅时间线记录，不参与聚合
        break;
      case 'thinking_truncated':
        this.thinkingTruncated = true;
        if (typeof p.fullChars === 'number') this.thinkingFullChars = p.fullChars;
        break;
      case 'status_change':
        if (
          p.status === 'streaming' ||
          p.status === 'done' ||
          p.status === 'failed' ||
          p.status === 'aborted'
        ) {
          this.status = p.status;
        }
        break;
      case 'final':
        if (
          p.status === 'streaming' ||
          p.status === 'done' ||
          p.status === 'failed' ||
          p.status === 'aborted'
        ) {
          this.status = p.status;
        } else if (p.status === undefined) {
          // 旧形状 final（segment_boundary 落的 final{body}）无 status 字段——保持 done 兜底
          this.status = 'done';
        }
        // 软续期（2026-10-10）：预算耗尽的 final 带 reason——呈现层覆盖为待续期
        // （DB status 是 failed，此处仅改前端聚合态；旧事件无 reason 不受影响）
        if (p.reason === 'budget_exhausted') this.status = 'awaiting_renewal';
        if (typeof p.error === 'string') this.streamError = p.error;
        break;
    }

    // 合成标记与真实事件分开登记，只有各自分组参与「到达序是否递增」的判断
    // （合成标记的序号恒大于真实序号，恢复续流时日志里标记后面还会跟着真实事件）
    if (isSyntheticMarkerSeq(event.seq)) {
      if (this.markers.length > 0 && this.markers[this.markers.length - 1]!.seq >= event.seq) {
        this.markersMonotonic = false;
      }
      this.markers.push({ seq: event.seq, type: event.eventType });
    } else {
      if (this.timeline.length > 0 && this.timeline[this.timeline.length - 1]!.seq >= event.seq) {
        this.realMonotonic = false;
      }
      this.timeline.push({ seq: event.seq, type: event.eventType });
    }
    this.processedCount++;
  }

  /**
   * 把单个内部段投影为对外输出段；需要改写时返回新对象，否则返回原段。
   * 终态收敛与隐藏上下文剥离都在这里做：需要改写时输出新对象，不写回段与聚合状态
   * （只写该段的剥离缓存）——流到终态后可能翻回 streaming 续流。
   */
  private projectSegment(
    seg: StreamSegment,
    index: number,
    pendingToolResult: string | null,
  ): StreamSegment {
    if (pendingToolResult !== null) {
      // 终态收敛：流到达 done/failed/aborted 后，runtime 因「防中断-重试死循环」
      // 刻意不回填的 tool_result / dispatch result 必须在此收敛为终态展示，
      // 否则 UI 永久显示「执行中」、dispatch chip 计时器持续跳动。
      // F2：dispatch_bg 的后台完成走 gather 旁路（已被 gather 回链 patch 的段已是终态），
      // 仍未收割的 bg 委派收敛为 delegated（已派出），只有同步 dispatch 才收敛 aborted。
      if (seg.kind === 'tool_call' && seg.result === null) {
        return { ...seg, result: pendingToolResult, success: false };
      }
      if (seg.kind === 'dispatch' && (seg.status === 'executing' || seg.status === 'queued')) {
        return { ...seg, status: convergeStaleDispatch(seg.toolName) };
      }
    }
    // F3：实时 UI 是用户可见面——正文剥离 <secrecy> 隐藏上下文（事件库原文保真不动）；
    // thinking 不剥离（折叠区本就是模型私有推理展示位）。
    // 没有出现过开标签就不扫描；剥离结果缓存到段元数据上，段再被修改时清空。
    if (seg.kind === 'text') {
      const meta = this.meta[index]!;
      if (!meta.hasHiddenTag) return seg;
      let stripped = meta.stripped;
      if (stripped === null) {
        stripped = meta.stripper!.value();
        meta.stripped = stripped;
      }
      if (stripped !== seg.text) return { ...seg, text: stripped };
    }
    return seg;
  }

  snapshot(): AggregatedStream {
    const pendingToolResult =
      this.status === 'streaming' ? null : this.status === 'aborted' ? '(已中断)' : '(未返回结果)';

    // 投影段：每次快照返回新数组；只有原段被直接输出时才标「已暴露」（此后修改前先克隆）
    const segments = this.segs.map((seg, i) => {
      const projected = this.projectSegment(seg, i, pendingToolResult);
      // 就地赋值——不给每段每次快照新建元数据对象
      if (projected === seg) this.meta[i]!.exposed = true;
      return projected;
    });

    // 平铺正文同样剥离隐藏上下文（内部保存未剥离原文）；没出现过开标签直接返回原串
    const text = !this.textHasHiddenTag
      ? this.text
      : (this.textStripped ??= this.textStripper!.value());

    // 配对 tool calls（平铺字段与 segments 保持一致）
    const toolCalls: AggregatedToolCall[] = Array.from(this.toolStarts.entries()).map(
      ([callId, start]) => {
        const result = this.toolResults.get(callId);
        const effective =
          result ??
          (pendingToolResult !== null ? { result: pendingToolResult, success: false } : undefined);
        return {
          callId,
          toolName: start.toolName,
          args: start.args,
          result: effective?.result ?? null,
          success: effective?.success ?? null,
          ...(result?.resultTruncated === true
            ? { resultTruncated: true, ...(result.resultFullLength !== undefined ? { resultFullLength: result.resultFullLength } : {}) }
            : {}),
        };
      },
    );

    // 配对 dispatches
    const dispatches: AggregatedDispatch[] = Array.from(this.dispatchStarts.values()).map((start) => {
      const raw = this.dispatchStatuses.get(start.callId);
      let status: AggregatedDispatch['status'] = raw ?? 'queued';
      if (pendingToolResult !== null && (raw === 'executing' || raw === 'queued')) {
        status = convergeStaleDispatch(start.toolName);
      }
      return { ...start, status };
    });

    // 时间线：两部分各自到达序递增时无需排序（合成标记序号恒大于真实序号，放末尾即升序）；
    // 任一部分乱序时整体按 seq 升序（与改前的防御性排序同比较器、同为稳定排序）。
    const events =
      !this.realMonotonic || !this.markersMonotonic
        ? [...this.timeline, ...this.markers].sort((a, b) => a.seq - b.seq)
        : this.markers.length > 0
          ? [...this.timeline, ...this.markers]
          : this.timeline;

    return {
      thinking: this.thinking,
      text,
      toolCalls,
      todos: this.todos,
      dispatches,
      status: this.status,
      ...(this.streamError !== undefined ? { error: this.streamError } : {}),
      ...(this.thinkingTruncated ? { thinkingTruncated: true, thinkingFullChars: this.thinkingFullChars } : {}),
      events,
      segments,
      // 占位段在场即真（远端回合 done 后 thinking 平铺字段为空，门控靠它认出占位回合）；
      // 恒产出布尔值，取自增量标志
      hasThinkingPlaceholder: this.thinkingPlaceholder,
    };
  }
}

export function createStreamAggregator(): StreamAggregator {
  return new StreamAggregatorImpl();
}

/**
 * 从生产端快照状态构造聚合器（设计 §G.2.13）：原样装回内部状态，不重放事件。
 * 与从头创建并依次 push 原事件后的 push / snapshot 行为完全一致。
 */
export function createStreamAggregatorFromState(state: StreamAggregatorState): StreamAggregator {
  return new StreamAggregatorImpl(state);
}

/**
 * 把一串按 seq 升序的 MessageEventRow 聚合成完整的 stream 状态。
 *
 * 关键配对规则：
 * - tool_call_start / tool_call_result 按 callId 配对（用 Map 暂存 start payload）
 * - dispatch_start / dispatch_result 按 callId 配对（同上）
 * - todo_update 全量替换（最后一次写入胜出）
 * - status_change 显式覆盖 status；final 事件固定为 'done'
 * - segment_boundary 仅写入 events 时间线，不参与任何聚合
 *
 * 实现为「创建折叠 → 依次 push → snapshot」，与实时增量路径共用同一个折叠。
 */
export function aggregateEvents(events: MessageEventRow[]): AggregatedStream {
  const aggregator = createStreamAggregator();
  for (const e of events) aggregator.push(e);
  return aggregator.snapshot();
}
