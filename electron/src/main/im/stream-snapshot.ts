// electron/src/main/im/stream-snapshot.ts
//
// 生产端聚合快照状态（2026-12-27 第五批 Task 5，设计附录 G.2.13）。
//
// 镜像渲染层 StreamAggregatorImpl.push 的聚合语义：把事件流折成渲染层折叠的内部状态，
// 全部字段可 JSON 序列化（Map → [key, value][] 数组保插入序）。**不做** secrecy 剥离与
// 终态收敛——那些是渲染层 snapshot() 的投影：这里只保留原始未剥离正文（text / segs）
// 与原始状态，由渲染层 createStreamAggregatorFromState 原样装回后再投影。
//
// 与 renderer/src/lib/stream-aggregator.ts 的 StreamAggregatorImpl.push /
// StreamAggregatorState 逐字同形，由契约锁 electron/tests/im/stream-snapshot.test.ts 绑定
// ——改渲染层聚合规则必须同步此处（镜像纪律，同 text-hygiene 先例）。
//
// 叶子化：只依赖 events-repo 的类型、event-projection 的常量与主进程 TodoItem 类型，
// 不 import hub/index / router-bootstrap 等重模块（导入环零新增）。
import type { MessageEventRow } from '../storage/messages/events-repo';
import { THINKING_TRUNCATED_SEQ } from '../storage/messages/event-projection';
import type { TodoItem } from '../agent/tools/todo-types';

/** 派发状态的完整联合（与渲染层 AggregatedDispatch['status'] 同形）。 */
export type StreamSnapshotDispatchStatus =
  | 'queued'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'aborted'
  | 'delegated'
  | 'dispatched';

/** 快照状态里的段联合（与渲染层 StreamSegment 同形，text 为原始未剥离文本）。 */
export type StreamSnapshotSegment =
  | { kind: 'thinking'; text: string; placeholder?: boolean }
  | { kind: 'text'; text: string }
  | {
      kind: 'tool_call';
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
      result: string | null;
      success: boolean | null;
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
      status: StreamSnapshotDispatchStatus;
    };

/**
 * 可直接导入渲染层折叠的内部状态（与渲染层 StreamAggregatorState 逐字同形）：
 * 全部字段可 JSON 序列化；streamError / thinkingFullChars 未定义时省略键（不出现 undefined 值）；
 * 派生元数据（段 meta / 剥离状态）不传，由渲染层导入时从原始文本重建。
 */
export interface StreamSnapshotState {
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
  segs: StreamSnapshotSegment[];
  timeline: Array<{ seq: number; type: string; content?: string }>;
  markers: Array<{ seq: number; type: string; content?: string }>;
  realMonotonic: boolean;
  markersMonotonic: boolean;
  processedCount: number;
}

/** 消息级生产端快照（设计 §G.2.13）：渲染层导入 state 后再补尾部事件。 */
export interface StreamSnapshot {
  /** 快照覆盖到的消息原始事件最大真实 seq（不含合成标记） */
  coveredThroughSeq: number;
  /** 该消息第一条事件的 createdAt（startedAt 用；无事件 null） */
  firstCreatedAt: number | null;
  state: StreamSnapshotState;
}

interface DispatchStartState {
  callId: string;
  toolName: string;
  subStreamSessionId: string;
  subAgentName: string;
  subAgentAvatar?: string;
  task: string;
}

interface ToolResultState {
  result: string;
  success: boolean;
  resultTruncated?: boolean;
  resultFullLength?: number;
}

/**
 * 把给定事件流按渲染层 `StreamAggregatorImpl.push` 的同一语义折成原始状态。
 * 纯函数：不修改入参事件；不剥离 secrecy、不收敛终态（渲染层 snapshot() 负责）。
 */
export function buildStreamSnapshotState(events: MessageEventRow[]): StreamSnapshotState {
  let thinking = '';
  let text = '';
  let status: StreamSnapshotState['status'] = 'streaming';
  let streamError: string | undefined;
  let thinkingTruncated = false;
  let thinkingFullChars: number | undefined;
  let todos: TodoItem[] = [];
  let thinkingPlaceholder = false;

  const toolStarts = new Map<string, { toolName: string; args: Record<string, unknown> }>();
  const toolResults = new Map<string, ToolResultState>();
  const dispatchStarts = new Map<string, DispatchStartState>();
  const dispatchStatuses = new Map<string, StreamSnapshotDispatchStatus>();

  const segs: StreamSnapshotSegment[] = [];
  const timeline: Array<{ seq: number; type: string; content?: string }> = [];
  const markers: Array<{ seq: number; type: string; content?: string }> = [];
  let realMonotonic = true;
  let markersMonotonic = true;
  let processedCount = 0;

  /** 追加/并入连续同类正文段（镜像渲染层 appendTextSegment；无写时复制，状态为新建）。 */
  const appendTextSegment = (kind: 'thinking' | 'text', delta: string): void => {
    const last = segs[segs.length - 1];
    if (last !== undefined && last.kind === kind) {
      if (last.kind === 'thinking' || last.kind === 'text') last.text += delta;
    } else {
      segs.push({ kind, text: delta });
    }
  };

  for (const event of events) {
    const p = event.payload;
    switch (event.eventType) {
      case 'thinking_delta':
      case 'thinking': {
        // 镜像占位分支（与渲染层同序：先于本地正文累加，镜像载荷没有 delta）
        if (p.mirror === true) {
          const last = segs[segs.length - 1];
          if (last !== undefined && last.kind === 'thinking') {
            last.placeholder = true;
          } else {
            segs.push({ kind: 'thinking', text: '', placeholder: true });
          }
          thinkingPlaceholder = true;
          break;
        }
        // 非 mirror：thinking_delta 走本地正文；legacy 'thinking' 维持现状不处理
        if (event.eventType === 'thinking_delta' && typeof p.delta === 'string') {
          thinking += p.delta;
          appendTextSegment('thinking', p.delta);
        }
        break;
      }
      case 'text_delta':
        if (typeof p.delta === 'string') {
          text += p.delta;
          appendTextSegment('text', p.delta);
        }
        break;
      case 'tool_call_start': {
        if (typeof p.callId === 'string' && typeof p.toolName === 'string') {
          // dispatch 委派按 isDispatch 分流为 dispatch 段
          if (p.isDispatch === true && typeof p.subStreamSessionId === 'string') {
            const args = (p.args as Record<string, unknown>) ?? {};
            const start: DispatchStartState = {
              callId: p.callId,
              toolName: typeof p.toolName === 'string' ? p.toolName : '',
              subStreamSessionId: p.subStreamSessionId,
              subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
              ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
              task: typeof args.task === 'string' ? args.task : '',
            };
            dispatchStarts.set(p.callId, start);
            dispatchStatuses.set(p.callId, 'executing');
            segs.push({ kind: 'dispatch', ...start, status: 'executing' });
            break;
          }
          toolStarts.set(p.callId, {
            toolName: p.toolName,
            args: (p.args as Record<string, unknown>) ?? {},
          });
          segs.push({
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
          // dispatch 回执（subStatus）：更新 dispatch 段状态，不进普通 toolResults
          if (
            p.subStatus === 'completed' ||
            p.subStatus === 'failed' ||
            p.subStatus === 'timeout' ||
            p.subStatus === 'dispatched'
          ) {
            const nextStatus = p.subStatus;
            dispatchStatuses.set(p.callId, nextStatus);
            for (let i = segs.length - 1; i >= 0; i--) {
              const seg = segs[i]!;
              if (seg.kind === 'dispatch' && seg.callId === p.callId) {
                seg.status = nextStatus;
                break;
              }
            }
            break;
          }
          toolResults.set(p.callId, {
            result: typeof p.result === 'string' ? p.result : '',
            success: p.success === true,
            ...(p.truncated === true
              ? {
                  resultTruncated: true,
                  ...(typeof p.fullLength === 'number' ? { resultFullLength: p.fullLength } : {}),
                }
              : {}),
          });
          // 从尾部找最近的未配对同 callId tool 段（result 总在 start 之后）
          for (let i = segs.length - 1; i >= 0; i--) {
            const seg = segs[i]!;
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
          const start: DispatchStartState = {
            callId: p.callId,
            toolName: '',
            subStreamSessionId: p.subStreamSessionId,
            subAgentName: typeof p.subAgentName === 'string' ? p.subAgentName : '',
            ...(typeof p.subAgentAvatar === 'string' ? { subAgentAvatar: p.subAgentAvatar } : {}),
            task: typeof p.task === 'string' ? p.task : '',
          };
          dispatchStarts.set(p.callId, start);
          dispatchStatuses.set(p.callId, 'executing');
          segs.push({ kind: 'dispatch', ...start, status: 'executing' });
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
          const nextStatus = p.status;
          dispatchStatuses.set(p.callId, nextStatus);
          for (let i = segs.length - 1; i >= 0; i--) {
            const seg = segs[i]!;
            if (seg.kind === 'dispatch' && seg.callId === p.callId) {
              seg.status = nextStatus;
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
          // 旧形状 final（segment_boundary 落的 final{body}）无 status——保持 done 兜底
          status = 'done';
        }
        if (p.reason === 'budget_exhausted') status = 'awaiting_renewal';
        if (typeof p.error === 'string') streamError = p.error;
        break;
    }

    // 合成标记（seq ≥ THINKING_TRUNCATED_SEQ）与真实事件分开登记、各自判单调
    if (event.seq >= THINKING_TRUNCATED_SEQ) {
      if (markers.length > 0 && markers[markers.length - 1]!.seq >= event.seq) {
        markersMonotonic = false;
      }
      markers.push({ seq: event.seq, type: event.eventType });
    } else {
      if (timeline.length > 0 && timeline[timeline.length - 1]!.seq >= event.seq) {
        realMonotonic = false;
      }
      timeline.push({ seq: event.seq, type: event.eventType });
    }
    processedCount += 1;
  }

  return {
    thinking,
    text,
    status,
    ...(streamError !== undefined ? { streamError } : {}),
    thinkingTruncated,
    ...(thinkingFullChars !== undefined ? { thinkingFullChars } : {}),
    todos,
    thinkingPlaceholder,
    toolStarts: Array.from(toolStarts.entries()),
    toolResults: Array.from(toolResults.entries()),
    dispatchStarts: Array.from(dispatchStarts.entries()),
    dispatchStatuses: Array.from(dispatchStatuses.entries()),
    segs,
    timeline,
    markers,
    realMonotonic,
    markersMonotonic,
    processedCount,
  };
}
