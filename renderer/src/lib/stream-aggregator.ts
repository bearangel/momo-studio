// renderer/src/lib/stream-aggregator.ts
//
// message_events → AggregatedStream 共用聚合函数。
//
// 这是 A 子系统的核心不变量：
//   实时显示（增量 events 推送）和重启显示（一次性 loadAll events）
//   都用同一份 events 数组 + 这个函数，保证 UI 完全一致。
//
// 输入约定：events 必须按 seq 升序（DB 层 ORDER BY seq ASC 已保证）。
// 输出：聚合后的 StreamState-like 结构（与 stream.store 的 StreamState 兼容字段）。
import type { MessageEventRow, TodoItem } from '../ipc/types';
import { stripHiddenContext } from './text-hygiene';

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
 * 把一串按 seq 升序的 MessageEventRow 聚合成完整的 stream 状态。
 *
 * 关键配对规则：
 * - tool_call_start / tool_call_result 按 callId 配对（用 Map 暂存 start payload）
 * - dispatch_start / dispatch_result 按 callId 配对（同上）
 * - todo_update 全量替换（最后一次写入胜出）
 * - status_change 显式覆盖 status；final 事件固定为 'done'
 * - segment_boundary 仅写入 events 时间线，不参与任何聚合
 */
export function aggregateEvents(events: MessageEventRow[]): AggregatedStream {
  let thinking = '';
  let text = '';
  let status: AggregatedStream['status'] = 'streaming';
  let streamError: string | undefined;
  let thinkingTruncated = false;
  let thinkingFullChars: number | undefined;
  let todos: TodoItem[] = [];

  // tool_call / dispatch 按 callId 暂存 start payload，再被 result 配对
  const toolStarts = new Map<string, { toolName: string; args: Record<string, unknown> }>();
  const toolResults = new Map<
    string,
    { result: string; success: boolean; resultTruncated?: boolean; resultFullLength?: number }
  >();
  const dispatchStarts = new Map<string, Omit<AggregatedDispatch, 'status'>>();
  const dispatchStatuses = new Map<string, AggregatedDispatch['status']>();

  // 时间线分段（UI 线性渲染的数据源）
  const segments: StreamSegment[] = [];
  const appendTextSegment = (kind: 'thinking' | 'text', delta: string): void => {
    const last = segments[segments.length - 1];
    if (last !== undefined && last.kind === kind) {
      last.text += delta;
    } else {
      segments.push({ kind, text: delta });
    }
  };

  const timeline: AggregatedStream['events'] = [];

  for (const e of events) {
    timeline.push({ seq: e.seq, type: e.eventType });
    const p = e.payload;
    switch (e.eventType) {
      case 'thinking_delta':
      case 'thinking':
        // 两种事件共用镜像占位分支：步 1 线协议对 thinking / thinking_delta 的出口
        // 清洗同分支（载荷整体替换成 { mirror: true }，无 delta）——镜像复制可带来
        // 旧 schema 的 'thinking' 行，渲染层静默丢弃就是两端契约不对齐
        if (p.mirror === true) {
          // 远端镜像思考事件：取或建「当前思考段」并标占位——思考正文不出子节点
          // （spec §7.7），mirror / remoteSeq 键不进段；其后镜像 text_delta 走既有
          // 路径自然另起新文本段
          const last = segments[segments.length - 1];
          if (last !== undefined && last.kind === 'thinking') {
            last.placeholder = true;
          } else {
            segments.push({ kind: 'thinking', text: '', placeholder: true });
          }
          break;
        }
        // 非 mirror：thinking_delta 走本地正文追加；legacy 'thinking' 维持现状不处理
        if (e.eventType === 'thinking_delta' && typeof p.delta === 'string') {
          thinking += p.delta;
          appendTextSegment('thinking', p.delta);
        }
        break;
      case 'text_delta':
        if (typeof p.delta === 'string') {
          text += p.delta;
          appendTextSegment('text', p.delta);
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
            dispatchStarts.set(p.callId, start);
            dispatchStatuses.set(p.callId, 'executing');
            segments.push({ kind: 'dispatch', ...start, status: 'executing' });
            break;
          }
          toolStarts.set(p.callId, {
            toolName: p.toolName,
            args: (p.args as Record<string, unknown>) ?? {},
          });
          segments.push({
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
            dispatchStatuses.set(p.callId, p.subStatus);
            for (let i = segments.length - 1; i >= 0; i--) {
              const seg = segments[i]!;
              if (seg.kind === 'dispatch' && seg.callId === p.callId) {
                seg.status = p.subStatus;
                break;
              }
            }
            break;
          }
          toolResults.set(p.callId, {
            result: typeof p.result === 'string' ? p.result : '',
            success: p.success === true,
            // wire 截断标志透传（未截断事件无 truncated 键 → undefined）
            ...(p.truncated === true
              ? { resultTruncated: true, ...(typeof p.fullLength === 'number' ? { resultFullLength: p.fullLength } : {}) }
              : {}),
          });
          // 从尾部找最近的未配对同 callId tool 段（result 总在 start 之后）
          for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i]!;
            if (seg.kind === 'tool_call' && seg.callId === p.callId) {
              if (seg.result === null) {
                seg.result = typeof p.result === 'string' ? p.result : '';
                seg.success = p.success === true;
                if (p.truncated === true) {
                  seg.resultTruncated = true;
                  if (typeof p.fullLength === 'number') seg.resultFullLength = p.fullLength;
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
          todos = p.todos as TodoItem[];
        }
        break;
      case 'dispatch_start':
        if (typeof p.callId === 'string' && typeof p.subStreamSessionId === 'string') {
          dispatchStarts.set(p.callId, {
            callId: p.callId,
            toolName: '',
            subStreamSessionId: p.subStreamSessionId,
            subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
            ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
            task: typeof p.task === 'string' ? p.task : '',
          });
          dispatchStatuses.set(p.callId, 'executing');
          segments.push({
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
          dispatchStatuses.set(p.callId, p.status);
          for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i]!;
            if (seg.kind === 'dispatch' && seg.callId === p.callId) {
              seg.status = p.status;
              break;
            }
          }
        }
        break;
      case 'segment_boundary':
        // 仅时间线记录，不参与聚合
        break;
      case 'thinking_truncated':
        thinkingTruncated = true;
        if (typeof p.fullChars === 'number') thinkingFullChars = p.fullChars;
        break;
      case 'status_change':
        if (
          p.status === 'streaming' ||
          p.status === 'done' ||
          p.status === 'failed' ||
          p.status === 'aborted'
        ) {
          status = p.status;
        }
        break;
      case 'final':
        if (
          p.status === 'streaming' ||
          p.status === 'done' ||
          p.status === 'failed' ||
          p.status === 'aborted'
        ) {
          status = p.status;
        } else if (p.status === undefined) {
          // 旧形状 final（segment_boundary 落的 final{body}）无 status 字段——保持 done 兜底
          status = 'done';
        }
        // 软续期（2026-10-10）：预算耗尽的 final 带 reason——呈现层覆盖为待续期
        // （DB status 是 failed，此处仅改前端聚合态；旧事件无 reason 不受影响）
        if (p.reason === 'budget_exhausted') status = 'awaiting_renewal';
        if (typeof p.error === 'string') streamError = p.error;
        break;
    }
  }

  // 终态收敛：流到达 done/failed/aborted 后，runtime 因「防中断-重试死循环」
  // 刻意不回填的 tool_result / dispatch result 必须在此收敛为终态展示，
  // 否则 UI 永久显示「执行中」、dispatch chip 计时器持续跳动
  // （实时与重启两路径共用本函数，收敛在这里做一次即两路一致）。
  // F2：dispatch_bg 的后台完成走 gather 旁路（已被 gather 回链 patch 的段已是终态），
  // 仍未收割的 bg 委派收敛为 delegated（已派出），只有同步 dispatch 才收敛 aborted。
  if (status !== 'streaming') {
    const pendingToolResult =
      status === 'aborted' ? '(已中断)' : '(未返回结果)';
    for (const seg of segments) {
      if (seg.kind === 'tool_call' && seg.result === null) {
        seg.result = pendingToolResult;
        seg.success = false;
      } else if (seg.kind === 'dispatch' && (seg.status === 'executing' || seg.status === 'queued')) {
        seg.status = seg.toolName.startsWith('dispatch_bg:') ? 'delegated' : 'aborted';
      }
    }
    // 平铺字段（toolCalls / dispatches）与 segments 保持一致
    for (const callId of toolStarts.keys()) {
      if (!toolResults.has(callId)) {
        toolResults.set(callId, { result: pendingToolResult, success: false });
      }
    }
    for (const [callId, start] of dispatchStarts) {
      const s = dispatchStatuses.get(callId);
      if (s === 'executing' || s === 'queued') {
        dispatchStatuses.set(callId, start.toolName.startsWith('dispatch_bg:') ? 'delegated' : 'aborted');
      }
    }
  }

  // F3：实时 UI 是用户可见面——正文剥离 <secrecy> 隐藏上下文（事件库原文保真不动）；
  // thinking 不剥离（折叠区本就是模型私有推理展示位）
  text = stripHiddenContext(text);
  for (const seg of segments) {
    if (seg.kind === 'text') seg.text = stripHiddenContext(seg.text);
  }

  // 配对 tool calls
  const toolCalls: AggregatedToolCall[] = Array.from(toolStarts.entries()).map(
    ([callId, start]) => {
      const result = toolResults.get(callId);
      return {
        callId,
        toolName: start.toolName,
        args: start.args,
        result: result?.result ?? null,
        success: result?.success ?? null,
        ...(result?.resultTruncated === true
          ? { resultTruncated: true, ...(result.resultFullLength !== undefined ? { resultFullLength: result.resultFullLength } : {}) }
          : {}),
      };
    },
  );

  // 配对 dispatches
  const dispatches: AggregatedDispatch[] = Array.from(dispatchStarts.values()).map((start) => ({
    ...start,
    status: dispatchStatuses.get(start.callId) ?? 'queued',
  }));

  // 时间线按 seq 升序输出（即使调用方传入乱序 events 也保证稳定顺序，
  // 便于 UI 渲染和调试时间线对比）。DB 层 ORDER BY seq ASC 通常已保证，
  // 这里做防御性排序以容忍批量回填或合并场景。
  // D14：原地排序替代 [...timeline] 防御拷贝——timeline 为本函数局部数组无别名，
  // 大回合桶（数万事件）下每次聚合省一次全量拷贝
  timeline.sort((a, b) => a.seq - b.seq);

  return {
    thinking,
    text,
    toolCalls,
    todos,
    dispatches,
    status,
    ...(streamError !== undefined ? { error: streamError } : {}),
    ...(thinkingTruncated ? { thinkingTruncated: true, thinkingFullChars } : {}),
    events: timeline,
    segments,
    // 占位段在场即真（远端回合 done 后 thinking 平铺字段为空，门控靠它认出占位回合）
    hasThinkingPlaceholder: segments.some((s) => s.kind === 'thinking' && s.placeholder === true),
  };
}
