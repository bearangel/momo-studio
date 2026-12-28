// renderer/src/lib/stream-aggregator.test.ts
//
// aggregateEvents 聚合规则单测。
// 回归锁（2.0.0 主机验收 P0-3）：final 事件的 payload.status 必须被尊重——
// 此前硬编码 status='done'，失败流的错误状态与 error 文本被整个丢弃，
// agent 失败时 UI 只剩一个空的"流式中"气泡，真实错误不可见。
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { aggregateEvents, createStreamAggregator, THINKING_TRUNCATED_SEQ, isSyntheticMarkerSeq } from './stream-aggregator';
import type {
  AggregatedDispatch,
  AggregatedStream,
  AggregatedToolCall,
  StreamSegment,
} from './stream-aggregator';
import type { MessageEventRow, TodoItem } from '../ipc/types';
import { stripHiddenContext } from './text-hygiene';

// 给依赖包一层可计数的替身（包装真实实现）——用于断言「没有开标签时不调用剥离」，
// 不是 mock 被测对象（聚合器本身直接驱动）。
vi.mock('./text-hygiene', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./text-hygiene')>();
  return { ...actual, stripHiddenContext: vi.fn(actual.stripHiddenContext) };
});

function ev(seq: number, eventType: MessageEventRow['eventType'], payload: Record<string, unknown>): MessageEventRow {
  return { id: `e${seq}`, messageId: 'm1', seq, eventType, payload, createdAt: seq * 1000 };
}

describe('aggregateEvents：final 事件的 status/error 处理', () => {
  it('final{status:"failed", error} → 聚合为 failed 且捕获 error 文本', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'final', { status: 'failed', error: 'LLM 请求无法连接 https://x/v1：ECONNREFUSED' }),
    ]);
    expect(result.status).toBe('failed');
    expect(result.error).toBe('LLM 请求无法连接 https://x/v1：ECONNREFUSED');
  });

  it('软续期：final{failed, reason:"budget_exhausted"} → awaiting_renewal 且保留 error', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'final', { status: 'failed', error: '工具调用预算已耗尽', reason: 'budget_exhausted' }),
    ]);
    expect(result.status).toBe('awaiting_renewal');
    expect(result.error).toBe('工具调用预算已耗尽');
  });

  it('软续期兼容：无 reason 的预算旧事件仍为 failed', () => {
    const result = aggregateEvents([
      ev(1, 'final', { status: 'failed', error: '工具调用预算已耗尽' }),
    ]);
    expect(result.status).toBe('failed');
  });

  it('final{status:"aborted"} → 聚合为 aborted', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'final', { status: 'aborted' }),
    ]);
    expect(result.status).toBe('aborted');
  });

  it('final{status:"done"} → done（成功路径不回归）', () => {
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: '你好' }),
      ev(2, 'final', { status: 'done' }),
    ]);
    expect(result.status).toBe('done');
    expect(result.text).toBe('你好');
  });

  it('final 无合法 status 字段（分段边界旧形状 final{body}）→ 保持 done 兜底', () => {
    const result = aggregateEvents([ev(1, 'final', { body: '第一段' })]);
    expect(result.status).toBe('done');
  });

  it('final 携带非法 status 字符串 → 不覆盖（保持事件序列推导结果）', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'final', { status: 'weird-value' }),
    ]);
    expect(result.status).toBe('streaming');
  });
});

describe('aggregateEvents：终态收敛（停止/崩溃后 pending 段不再永久执行中）', () => {
  // 回归锁（用户报障）：runtime 中断路径刻意不回填 tool_result（防「中断-重试」
  // 死循环，runtime-entry v1.5.2 决策），事件序列里 tool_call_start / dispatch
  // start 之后直接跟 final。聚合层若不收敛这些 pending 段，UI 会永久显示
  // 「执行中」+ dispatch chip 计时器持续跳动（实时与重启两路径共用本函数）。

  it('aborted 终态：pending 工具段收敛为 (已中断)+success=false（bug 1 回归锁）', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'thinking_delta', { delta: '先查一下' }),
      ev(3, 'tool_call_start', { callId: 'c1', toolName: 'grep', args: { pattern: 'foo' } }),
      ev(4, 'final', { status: 'aborted' }),
    ]);
    expect(result.status).toBe('aborted');
    // 段（UI 时间线渲染依据）
    const tool = result.segments.find((s) => s.kind === 'tool_call') as Extract<
      typeof result.segments[number],
      { kind: 'tool_call' }
    >;
    expect(tool.result).toBe('(已中断)');
    expect(tool.success).toBe(false);
    // 平铺 toolCalls 与段一致
    expect(result.toolCalls[0]).toMatchObject({ callId: 'c1', result: '(已中断)', success: false });
  });

  it('aborted 终态：pending dispatch 段收敛为 aborted（bug 2 回归锁）', () => {
    // 生产链路真实形状：dispatch 委派以 tool_call_start(isDispatch) 落库（P0-6），
    // 中断后无 tool_call_result —— chip 不应停在 executing（计时器永久跳动）
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'tool_call_start', {
        callId: 'd1',
        toolName: 'dispatch:coder',
        args: { task: '写代码' },
        isDispatch: true,
        subStreamSessionId: 'ss-sub-9',
        subAgentName: '码农',
      }),
      ev(3, 'final', { status: 'aborted' }),
    ]);
    expect(result.status).toBe('aborted');
    const dispatch = result.segments.find((s) => s.kind === 'dispatch') as Extract<
      typeof result.segments[number],
      { kind: 'dispatch' }
    >;
    expect(dispatch.status).toBe('aborted');
    expect(result.dispatches[0]).toMatchObject({ callId: 'd1', status: 'aborted' });
  });

  it('failed 终态（崩溃收尾 final{failed}）：pending 工具收敛为 (未返回结果)', () => {
    // finalizeStreamOnCrash 崩溃路径：tool 执行中子进程退出 → final{failed}，
    // tool_call_start 无配对 result
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { cmd: 'sleep 100' } }),
      ev(2, 'final', { status: 'failed', error: 'agent 运行时异常退出（exit code=1）' }),
    ]);
    const tool = result.segments.find((s) => s.kind === 'tool_call') as Extract<
      typeof result.segments[number],
      { kind: 'tool_call' }
    >;
    expect(tool.result).toBe('(未返回结果)');
    expect(tool.success).toBe(false);
    expect(result.toolCalls[0]).toMatchObject({ result: '(未返回结果)', success: false });
  });

  it('终态收敛不覆盖已配对的真实结果（正常工具不受影响）', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: {} }),
      ev(2, 'tool_call_result', { callId: 'c1', result: '真实结果', success: true }),
      ev(3, 'final', { status: 'aborted' }),
    ]);
    expect(result.toolCalls[0]).toMatchObject({ result: '真实结果', success: true });
  });

  it('final 之后迟到的 tool_call_result（seq 更大）不丢失真实结果', () => {
    // 事件按 seq 升序处理：迟到的 result 在循环内正常配对，终态收敛只处理
    // 仍为 null 的段——两道防线叠加时真实结果优先
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: {} }),
      ev(2, 'final', { status: 'aborted' }),
      ev(3, 'tool_call_result', { callId: 'c1', result: '迟到结果', success: true }),
    ]);
    expect(result.toolCalls[0]).toMatchObject({ result: '迟到结果', success: true });
  });

  it('流式中（无终态事件）不收敛——执行中显示保持', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'grep', args: {} }),
      ev(2, 'tool_call_start', {
        callId: 'd1',
        toolName: 'dispatch:coder',
        args: {},
        isDispatch: true,
        subStreamSessionId: 'ss-sub-10',
        subAgentName: '码农',
      }),
    ]);
    expect(result.status).toBe('streaming');
    expect(result.toolCalls[0]!.result).toBeNull();
    expect(result.dispatches[0]!.status).toBe('executing');
  });

  it('aborted 终态：queued dispatch 同样收敛为 aborted', () => {
    // dispatch_start 事件路径（历史形状）创建的 queued 段在终态后不再停留
    const result = aggregateEvents([
      ev(1, 'dispatch_start', { callId: 'd1', subStreamSessionId: 'ss-q', subAgentName: '码农', task: '排队中' }),
      ev(2, 'final', { status: 'aborted' }),
    ]);
    expect(result.dispatches[0]!.status).toBe('aborted');
  });

  it('F2：dispatch_bg 流终态仍未收割 → 收敛为 delegated（段与平铺一致，不误判中断）', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'tool_call_start', {
        callId: 'b1',
        toolName: 'dispatch_bg:coder',
        args: { task: '后台' },
        isDispatch: true,
        subStreamSessionId: 'ss-bg-1',
        subAgentName: '码农',
      }),
      ev(3, 'final', { status: 'done' }),
    ]);
    const dispatch = result.segments.find((s) => s.kind === 'dispatch') as Extract<
      typeof result.segments[number],
      { kind: 'dispatch' }
    >;
    expect(dispatch.status).toBe('delegated');
    expect(result.dispatches[0]).toMatchObject({ callId: 'b1', status: 'delegated', toolName: 'dispatch_bg:coder' });
  });

  it('F2：gather 回链 patch（tool_result subStatus）把 bg 委派翻为 completed', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', {
        callId: 'b1',
        toolName: 'dispatch_bg:coder',
        args: {},
        isDispatch: true,
        subStreamSessionId: 'ss-bg-2',
        subAgentName: '码农',
      }),
      ev(2, 'tool_call_start', { callId: 'g1', toolName: 'dispatch_gather', args: { handles: ['b1'] } }),
      ev(3, 'tool_call_result', { callId: 'g1', result: '{"done":[…]}', success: true }),
      ev(4, 'tool_call_result', { callId: 'b1', result: '后台任务完成', success: true, subStatus: 'completed' }),
      ev(5, 'final', { status: 'done' }),
    ]);
    const dispatch = result.segments.find((s) => s.kind === 'dispatch') as Extract<
      typeof result.segments[number],
      { kind: 'dispatch' }
    >;
    expect(dispatch.status).toBe('completed');
    expect(result.dispatches[0]!.status).toBe('completed');
  });
});

describe('aggregateEvents：基础聚合（无 final）', () => {
  it('text/thinking delta 拼接；无终态事件时保持 streaming', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { delta: '想' }),
      ev(2, 'text_delta', { delta: '你好' }),
      ev(3, 'text_delta', { delta: '世界' }),
    ]);
    expect(result.thinking).toBe('想');
    expect(result.text).toBe('你好世界');
    expect(result.status).toBe('streaming');
  });

  it('F3：正文剥离 <secrecy> 隐藏上下文（平铺 text 与 segments 同步），thinking 不剥离', () => {
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: '正文。' }),
      ev(2, 'text_delta', { delta: '<secrecy>工具预算 50 次</secrecy>' }),
      ev(3, 'text_delta', { delta: '收尾。' }),
      ev(4, 'thinking_delta', { delta: '<secrecy>thinking 里的同类块保留</secrecy>' }),
    ]);
    expect(result.text).toBe('正文。收尾。');
    const textSeg = result.segments.find((s): s is Extract<typeof s, { kind: 'text' }> => s.kind === 'text');
    expect(textSeg?.text).toBe('正文。收尾。');
    expect(result.thinking).toContain('thinking 里的同类块保留');
  });
});

describe('aggregateEvents：segments 时间线（思考/工具/正文按实际发生顺序交错）', () => {
  it('thinking → tool → text → thinking → tool → text 交错保序', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { delta: '先想一想' }),
      ev(2, 'tool_call_start', { callId: 'c1', toolName: 'list_files', args: { path: '.' } }),
      ev(3, 'tool_call_result', { callId: 'c1', result: 'a.md', success: true }),
      ev(4, 'text_delta', { delta: '看到文件了，' }),
      ev(5, 'thinking_delta', { delta: '再确认一下' }),
      ev(6, 'tool_call_start', { callId: 'c2', toolName: 'read_file', args: { path: 'a.md' } }),
      ev(7, 'tool_call_result', { callId: 'c2', result: '内容', success: true }),
      ev(8, 'text_delta', { delta: '内容如下' }),
    ]);

    expect(result.segments.map((s) => s.kind)).toEqual([
      'thinking', 'tool_call', 'text', 'thinking', 'tool_call', 'text',
    ]);
    const texts = result.segments.filter((s): s is Extract<typeof s, { kind: 'text' }> => s.kind === 'text');
    expect(texts[0]!.text).toBe('看到文件了，');
    expect(texts[1]!.text).toBe('内容如下');
    const tools = result.segments.filter((s): s is Extract<typeof s, { kind: 'tool_call' }> => s.kind === 'tool_call');
    expect(tools[0]!.toolName).toBe('list_files');
    expect(tools[0]!.result).toBe('a.md');
    expect(tools[1]!.toolName).toBe('read_file');
  });

  it('连续同类 delta 归并到同段（不产生碎片）', () => {
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: 'a' }),
      ev(2, 'text_delta', { delta: 'b' }),
      ev(3, 'text_delta', { delta: 'c' }),
    ]);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ kind: 'text', text: 'abc' });
  });

  it('tool_call 未收到 result 时段内 result/success 为 null（执行中）', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'grep', args: {} }),
    ]);
    const tool = result.segments[0] as Extract<typeof result.segments[0], { kind: 'tool_call' }>;
    expect(tool.result).toBeNull();
    expect(tool.success).toBeNull();
  });

  it('dispatch 段按时间线穿插且状态更新', () => {
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: '派活' }),
      ev(2, 'dispatch_start', { callId: 'd1', subStreamSessionId: 'ss-sub', subAgentName: '码农', task: '写代码' }),
      ev(3, 'dispatch_result', { callId: 'd1', status: 'completed' }),
      ev(4, 'text_delta', { delta: '完成了' }),
    ]);
    expect(result.segments.map((s) => s.kind)).toEqual(['text', 'dispatch', 'text']);
    const dispatch = result.segments[1] as Extract<typeof result.segments[1], { kind: 'dispatch' }>;
    expect(dispatch.status).toBe('completed');
    expect(dispatch.subAgentName).toBe('码农');
  });

  it('status_change / final / segment_boundary 不产生 segments 条目', () => {
    const result = aggregateEvents([
      ev(1, 'status_change', { status: 'streaming' }),
      ev(2, 'text_delta', { delta: 'x' }),
      ev(3, 'segment_boundary', {}),
      ev(4, 'final', { status: 'done' }),
    ]);
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ kind: 'text', text: 'x' });
  });

  it('regression（P0-6）：isDispatch 的 tool_call_start 产生 dispatch 段而非普通工具段', () => {
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: '派活' }),
      ev(2, 'tool_call_start', {
        callId: 'c1',
        toolName: 'dispatch:ui-designer',
        args: { task: '画个按钮' },
        isDispatch: true,
        subStreamSessionId: 'ss-sub-1',
        subAgentName: 'UI设计师',
        subAgentAvatar: '🎨',
      }),
      ev(3, 'tool_call_result', { callId: 'c1', result: '完成', success: true, subStatus: 'completed' }),
      ev(4, 'text_delta', { delta: '收工' }),
    ]);

    // dispatch 段（非 tool_call 段）——chip + 子流嵌套渲染的依据
    expect(result.segments.map((s) => s.kind)).toEqual(['text', 'dispatch', 'text']);
    const dispatch = result.segments[1] as Extract<typeof result.segments[1], { kind: 'dispatch' }>;
    expect(dispatch.subStreamSessionId).toBe('ss-sub-1');
    expect(dispatch.subAgentName).toBe('UI设计师');
    expect(dispatch.task).toBe('画个按钮');
    expect(dispatch.status).toBe('completed');
    // 平铺字段同步：dispatches 命中（MessageBubble 分发条件依赖）
    expect(result.dispatches).toHaveLength(1);
    // 普通 toolCalls 不含 dispatch 调用（避免双重渲染）
    expect(result.toolCalls).toHaveLength(0);
  });

  it('regression（P0-6）：dispatch result 的 subStatus=failed 映射失败状态', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', {
        callId: 'c1',
        toolName: 'dispatch:coder',
        args: {},
        isDispatch: true,
        subStreamSessionId: 'ss-sub-2',
        subAgentName: '码农',
      }),
      ev(2, 'tool_call_result', { callId: 'c1', result: '', success: false, subStatus: 'failed' }),
    ]);
    const dispatch = result.segments[0] as Extract<typeof result.segments[0], { kind: 'dispatch' }>;
    expect(dispatch.status).toBe('failed');
  });

  it('regression（P0-6）：dispatch 执行中（有 start 无 result）status=executing', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', {
        callId: 'c1',
        toolName: 'dispatch:coder',
        args: {},
        isDispatch: true,
        subStreamSessionId: 'ss-sub-3',
        subAgentName: '码农',
      }),
    ]);
    const dispatch = result.segments[0] as Extract<typeof result.segments[0], { kind: 'dispatch' }>;
    expect(dispatch.status).toBe('executing');
  });

  it('非 dispatch 的普通 tool_call 不受影响', () => {
    const result = aggregateEvents([
      ev(1, 'tool_call_start', { callId: 'c2', toolName: 'read_file', args: { path: 'a' } }),
    ]);
    expect(result.segments[0]).toMatchObject({ kind: 'tool_call', toolName: 'read_file' });
    expect(result.toolCalls).toHaveLength(1);
  });

  it('regression（v2.6.0 T2）：steer 事件不污染聚合，仅入 events 时间线（meta-only）', () => {
    // 与 message_roll / segment_boundary 同级 meta-only 处理：聚合器不参与
    // steer→text/thinking/tool/toolCalls/dispatches/todos 任何累积。
    // 锁未来加 steer case 时不会污染 UI（若某天 renderer 要给 steer 加 UI，
    // 此回归锁会提醒「先想清楚 chunks/timeline 含义再改」）。
    const result = aggregateEvents([
      ev(1, 'text_delta', { delta: '分析中' }),
      ev(2, 'steer', { body: '优先处理样式' }),
      ev(3, 'text_delta', { delta: '好的' }),
    ]);

    // 聚合字段全保持「steer 缺席」语义：只 text_delta 拼接，steer 不注入
    expect(result.text).toBe('分析中好的');
    expect(result.thinking).toBe('');
    expect(result.toolCalls).toHaveLength(0);
    expect(result.dispatches).toHaveLength(0);
    expect(result.todos).toHaveLength(0);
    // segments 只反映聚合出 text 段；steer 不产生新段
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0]).toMatchObject({ kind: 'text', text: '分析中好的' });
    // 时间线按 seq 升序记录（与 message_roll / segment_boundary 同级 meta-only）
    expect(result.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(result.events[1]).toMatchObject({ seq: 2, type: 'steer' });
    expect(result.status).toBe('streaming'); // 无 final 仍是 streaming
  });
});

// —— 以下自 renderer/tests/lib/stream-aggregator.test.ts 迁入（2026-08 目录规范统一：renderer 单测贴源存放）——
// 基础行为锁：与上方 final/终态收敛/P0-6 回归锁互补，覆盖 todo_update 全量替换、
// 乱序输入 seq 排序健壮性、空事件初始态、多 tool_call 交错配对等基础路径。
function mkEvent(
  seq: number,
  eventType: MessageEventRow['eventType'],
  payload: Record<string, unknown>,
): MessageEventRow {
  return { id: `e${seq}`, messageId: 'm1', seq, eventType, payload, createdAt: seq };
}

describe('aggregateEvents：基础行为', () => {
  it('空事件返回初始态', () => {
    const s = aggregateEvents([]);
    expect(s.thinking).toBe('');
    expect(s.text).toBe('');
    expect(s.toolCalls).toEqual([]);
    expect(s.todos).toEqual([]);
    expect(s.dispatches).toEqual([]);
    expect(s.status).toBe('streaming'); // 默认 streaming，final 才转 done
  });

  it('thinking_delta 拼接', () => {
    const s = aggregateEvents([
      mkEvent(0, 'thinking_delta', { delta: 'Hello' }),
      mkEvent(1, 'thinking_delta', { delta: ' world' }),
    ]);
    expect(s.thinking).toBe('Hello world');
  });

  it('text_delta 拼接', () => {
    const s = aggregateEvents([
      mkEvent(0, 'text_delta', { delta: 'foo' }),
      mkEvent(1, 'text_delta', { delta: 'bar' }),
    ]);
    expect(s.text).toBe('foobar');
  });

  it('tool_call_start + tool_call_result 配对', () => {
    const s = aggregateEvents([
      mkEvent(0, 'tool_call_start', { toolName: 'read_file', args: { path: '/a.ts' }, callId: 'c1' }),
      mkEvent(1, 'tool_call_result', { callId: 'c1', result: 'file content', success: true }),
    ]);
    expect(s.toolCalls.length).toBe(1);
    expect(s.toolCalls[0]).toEqual({
      callId: 'c1',
      toolName: 'read_file',
      args: { path: '/a.ts' },
      result: 'file content',
      success: true,
    });
  });

  it('多个 tool_call 互不干扰（按 callId 配对）', () => {
    const s = aggregateEvents([
      mkEvent(0, 'tool_call_start', { toolName: 'a', args: {}, callId: 'c1' }),
      mkEvent(1, 'tool_call_start', { toolName: 'b', args: {}, callId: 'c2' }),
      mkEvent(2, 'tool_call_result', { callId: 'c2', result: 'rb', success: true }),
      mkEvent(3, 'tool_call_result', { callId: 'c1', result: 'ra', success: false }),
    ]);
    expect(s.toolCalls.length).toBe(2);
    const a = s.toolCalls.find((t) => t.callId === 'c1');
    const b = s.toolCalls.find((t) => t.callId === 'c2');
    expect(a?.success).toBe(false);
    expect(b?.success).toBe(true);
  });

  it('tool_call_start 但无 result（执行中）', () => {
    const s = aggregateEvents([
      mkEvent(0, 'tool_call_start', { toolName: 'a', args: {}, callId: 'c1' }),
    ]);
    expect(s.toolCalls.length).toBe(1);
    expect(s.toolCalls[0]).toMatchObject({ callId: 'c1', result: null, success: null });
  });

  it('todo_update 全量替换（最后一次为准）', () => {
    const s = aggregateEvents([
      mkEvent(0, 'todo_update', { todos: [{ id: '1', subject: 'a', status: 'pending' }] }),
      mkEvent(1, 'todo_update', { todos: [{ id: '2', subject: 'b', status: 'in_progress' }] }),
    ]);
    expect(s.todos.length).toBe(1);
    expect(s.todos[0]?.id).toBe('2');
  });

  it('dispatch_start + dispatch_result 配对', () => {
    const s = aggregateEvents([
      mkEvent(0, 'dispatch_start', {
        callId: 'd1',
        subStreamSessionId: 'sss1',
        subAgentName: 'Programmer',
        subAgentAvatar: '🤖',
        task: '写登录页',
      }),
      mkEvent(1, 'dispatch_result', { callId: 'd1', status: 'completed' }),
    ]);
    expect(s.dispatches.length).toBe(1);
    expect(s.dispatches[0]).toMatchObject({
      callId: 'd1',
      subStreamSessionId: 'sss1',
      subAgentName: 'Programmer',
      status: 'completed',
    });
  });

  it('segment_boundary 标记（保留在 events 时间线，不参与聚合）', () => {
    const s = aggregateEvents([
      mkEvent(0, 'text_delta', { delta: 'a' }),
      mkEvent(1, 'segment_boundary', { index: 0, total: 3 }),
      mkEvent(2, 'text_delta', { delta: 'b' }),
    ]);
    expect(s.text).toBe('ab'); // 跨 segment 仍拼接
    expect(s.events.some((e) => e.type === 'segment_boundary')).toBe(true);
  });

  it('status_change 变更状态', () => {
    const s = aggregateEvents([
      mkEvent(0, 'status_change', { status: 'streaming' }),
      mkEvent(1, 'status_change', { status: 'failed' }),
    ]);
    expect(s.status).toBe('failed');
  });

  it('final 事件转 status=done', () => {
    const s = aggregateEvents([
      mkEvent(0, 'text_delta', { delta: 'a' }),
      mkEvent(1, 'final', { body: 'a' }),
    ]);
    expect(s.status).toBe('done');
  });

  it('events 时间线按 seq 升序', () => {
    const s = aggregateEvents([
      mkEvent(2, 'text_delta', { delta: 'c' }),
      mkEvent(0, 'thinking_delta', { delta: 'a' }),
      mkEvent(1, 'text_delta', { delta: 'b' }),
    ]);
    expect(s.events.map((e) => e.seq)).toEqual([0, 1, 2]);
  });
});

// === thinking wire 截断 marker（2026-10-14 P0-2，与 electron event-projection 同 commit）===
describe('aggregateEvents：thinking_truncated marker', () => {
  it('marker 置 thinkingTruncated + thinkingFullChars；thinking 正文不受影响', () => {
    const s = aggregateEvents([
      mkEvent(0, 'thinking_delta', { delta: '预览文本' }),
      mkEvent(1, 'text_delta', { delta: '正文' }),
      mkEvent(2, 'final', { status: 'done' }),
      mkEvent(1_000_000_000, 'thinking_truncated', { fullChars: 8000 }),
    ]);
    expect(s.thinkingTruncated).toBe(true);
    expect(s.thinkingFullChars).toBe(8000);
    expect(s.thinking).toBe('预览文本');
    expect(s.text).toBe('正文');
  });

  it('无 marker → 两字段均 undefined（流式/未截断路径零影响）', () => {
    const s = aggregateEvents([mkEvent(0, 'thinking_delta', { delta: '完整思考' })]);
    expect(s.thinkingTruncated).toBeUndefined();
    expect(s.thinkingFullChars).toBeUndefined();
  });

  it('marker 缺 fullChars（畸形载荷防御）→ 只置标志不抛错', () => {
    const s = aggregateEvents([mkEvent(1_000_000_000, 'thinking_truncated', {})]);
    expect(s.thinkingTruncated).toBe(true);
    expect(s.thinkingFullChars).toBeUndefined();
  });
});

// === tool_call_result wire 截断标志透传（第二刀，与 electron event-projection 同 commit）===
describe('aggregateEvents：tool 结果截断标志', () => {
  it('truncated/fullLength → 段级与平铺 toolCalls 都带标志；result 为预览', () => {
    const s = aggregateEvents([
      mkEvent(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent(1, 'tool_call_result', { callId: 'c1', result: '预'.repeat(800), success: true, truncated: true, fullLength: 20000 }),
      mkEvent(2, 'final', { status: 'done' }),
    ]);
    const flat = s.toolCalls[0]!;
    expect(flat.resultTruncated).toBe(true);
    expect(flat.resultFullLength).toBe(20000);
    expect(flat.result).toHaveLength(800);
    const seg = s.segments[0]!;
    expect(seg.kind).toBe('tool_call');
    if (seg.kind === 'tool_call') {
      expect(seg.resultTruncated).toBe(true);
      expect(seg.resultFullLength).toBe(20000);
    }
  });

  it('未截断事件（无 truncated 键）→ 标志 undefined；畸形 fullLength 防御不抛错', () => {
    const s = aggregateEvents([
      mkEvent(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent(1, 'tool_call_result', { callId: 'c1', result: 'ok', success: true }),
    ]);
    expect(s.toolCalls[0]!.resultTruncated).toBeUndefined();
    const s2 = aggregateEvents([
      mkEvent(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      mkEvent(1, 'tool_call_result', { callId: 'c1', result: 'p', truncated: true }),
    ]);
    expect(s2.toolCalls[0]!.resultTruncated).toBe(true);
    expect(s2.toolCalls[0]!.resultFullLength).toBeUndefined();
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 派发不等待（设计 2026-11-26 §6.2）：非终态 dispatched 形状锁
// ══════════════════════════════════════════════════════════════════════════

/** 生产事件形状的 dispatch 开始行（isDispatch tool_call_start——v2 生产链路唯一产生形态） */
function dispatchStart(callId: string): MessageEventRow {
  return mkEvent(1, 'tool_call_start', {
    callId,
    toolName: 'dispatch:coder',
    args: { task: '写代码' },
    isDispatch: true,
    subStreamSessionId: 'ss-' + callId,
    subAgentName: '码农',
  });
}

/** 生产事件形状的 dispatch 结果行（subStatus 携带状态） */
function dispatchResult(callId: string, status: 'completed' | 'failed' | 'timeout' | 'dispatched'): MessageEventRow {
  return mkEvent(2, 'tool_call_result', { callId, result: '', success: status !== 'failed', subStatus: status });
}

/** 流终态行 */
function final(streamStatus: 'done' | 'aborted' | 'failed'): MessageEventRow {
  return mkEvent(3, 'final', { status: streamStatus });
}

describe('aggregateEvents：非终态 dispatched（派发不等待）', () => {
  it('subStatus=dispatched 的派发段：状态为 dispatched，流终态后不收敛为 aborted', () => {
    const s = aggregateEvents([dispatchStart('c1'), dispatchResult('c1', 'dispatched'), final('done')]);
    expect(s.dispatches[0]!.status).toBe('dispatched');
    expect(s.segments[0]).toMatchObject({ kind: 'dispatch', status: 'dispatched' });
  });
});

// ── 远端镜像思考占位（远端会话 · 步 1 任务 10，spec §7.7）──
// 思考正文永远不出子节点（出口清洗后镜像思考事件载荷只剩 mirror 标记，无 delta）——
// 聚合器对这类事件取或建「当前思考段」并标 placeholder，UI 给「远端未传输」占位。
describe('aggregateEvents：远端镜像思考占位（mirror）', () => {
  it('thinking_delta { mirror: true, remoteSeq }（无 delta）→ 一段空思考占位段', () => {
    const result = aggregateEvents([ev(1, 'thinking_delta', { mirror: true, remoteSeq: 12 })]);
    expect(result.thinking).toBe('');
    expect(result.segments).toEqual([{ kind: 'thinking', text: '', placeholder: true }]);
  });

  it('其后再来一条同形镜像事件 → 不增段（取或建当前思考段）', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { mirror: true, remoteSeq: 12 }),
      ev(2, 'thinking_delta', { mirror: true, remoteSeq: 13 }),
    ]);
    expect(result.segments).toEqual([{ kind: 'thinking', text: '', placeholder: true }]);
  });

  it('占位段之后镜像 text_delta → 新增文本段 text===\'a\'（mirror / remoteSeq 键不进段）', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { mirror: true, remoteSeq: 12 }),
      ev(2, 'text_delta', { delta: 'a', mirror: true, remoteSeq: 13 }),
    ]);
    expect(result.text).toBe('a');
    expect(result.segments).toEqual([
      { kind: 'thinking', text: '', placeholder: true },
      { kind: 'text', text: 'a' },
    ]);
  });

  it('本地 thinking_delta（载荷没有 mirror）→ 现有行为不变：正文追加、段没有 placeholder', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { delta: '想' }),
      ev(2, 'thinking_delta', { delta: '想' }),
    ]);
    expect(result.thinking).toBe('想想');
    expect(result.segments).toEqual([{ kind: 'thinking', text: '想想' }]);
    const seg = result.segments[0]!;
    if (seg.kind === 'thinking') expect(seg.placeholder).toBeUndefined();
  });

  it('占位段之后紧跟一条本地思考事件 → 并入同一占位段、保持 placeholder', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { mirror: true, remoteSeq: 12 }),
      ev(2, 'thinking_delta', { delta: '想' }),
    ]);
    expect(result.thinking).toBe('想');
    expect(result.segments).toEqual([{ kind: 'thinking', text: '想', placeholder: true }]);
  });

  it("镜像 'thinking' 事件（步 1 线协议形态：出口清洗对 thinking 与 thinking_delta 同分支）→ 同款占位段", () => {
    const result = aggregateEvents([ev(1, 'thinking', { mirror: true, remoteSeq: 1 })]);
    expect(result.segments).toEqual([{ kind: 'thinking', text: '', placeholder: true }]);
  });

  it("legacy 'thinking'（非 mirror）维持现状：不产段、不进正文（不处理）", () => {
    const result = aggregateEvents([ev(1, 'thinking', { delta: '旧形态' })]);
    expect(result.thinking).toBe('');
    expect(result.segments).toEqual([]);
  });

  it('hasThinkingPlaceholder：占位段在场 → true；本地 thinking 回合（无占位段）→ false', () => {
    const remote = aggregateEvents([
      ev(1, 'thinking_delta', { mirror: true, remoteSeq: 1 }),
      ev(2, 'text_delta', { delta: 'a', mirror: true, remoteSeq: 2 }),
    ]);
    expect(remote.hasThinkingPlaceholder).toBe(true);
    const local = aggregateEvents([
      ev(1, 'thinking_delta', { delta: '想' }),
      ev(2, 'text_delta', { delta: 'a' }),
    ]);
    expect(local.hasThinkingPlaceholder).toBe(false);
  });

  // ── 与流式事件增量聚合（main，2026-12-25）的交互锁：占位逻辑搬进 push 之后 ──
  // 新结构里段可能已被快照对外暴露（对象身份规则：暴露过的段不就地修改）；增量标志
  // hasThinkingPlaceholder 取自私有布尔而不是每次扫段——下面几条把等价性钉住。

  it('本地思考段之后来一条镜像思考事件 → 取当前思考段标占位、已累积的文字保留', () => {
    const result = aggregateEvents([
      ev(1, 'thinking_delta', { delta: '想' }),
      ev(2, 'thinking_delta', { mirror: true, remoteSeq: 12 }),
    ]);
    expect(result.thinking).toBe('想');
    expect(result.segments).toEqual([{ kind: 'thinking', text: '想', placeholder: true }]);
    expect(result.hasThinkingPlaceholder).toBe(true);
  });

  it('增量路径：快照已暴露的本地思考段再被镜像事件标占位 → 写时复制，旧快照不变、新快照标占位', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'thinking_delta', { delta: '想' }));
    const s1 = agg.snapshot();
    expect(s1.hasThinkingPlaceholder).toBe(false);
    agg.push(ev(1, 'thinking_delta', { mirror: true, remoteSeq: 5 }));
    const s2 = agg.snapshot();
    // 旧快照未被就地修改（与「折叠快照的对象身份」同一规则）
    expect(s1.segments[0]).toEqual({ kind: 'thinking', text: '想' });
    expect(s1.hasThinkingPlaceholder).toBe(false);
    // 走了克隆：新快照的段是新对象，带占位标记、文字保留
    expect(s2.segments[0]).not.toBe(s1.segments[0]);
    expect(s2.segments[0]).toEqual({ kind: 'thinking', text: '想', placeholder: true });
    expect(s2.hasThinkingPlaceholder).toBe(true);
  });

  it('增量路径与全量路径对镜像序列一致（逐事件 push + 快照 == aggregateEvents）', () => {
    const events = [
      ev(0, 'thinking_delta', { mirror: true, remoteSeq: 1 }),
      ev(1, 'text_delta', { delta: '甲', mirror: true, remoteSeq: 2 }),
      ev(2, 'thinking', { mirror: true, remoteSeq: 3 }),
      ev(3, 'text_delta', { delta: '乙', mirror: true, remoteSeq: 4 }),
      ev(4, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {}, mirror: true, remoteSeq: 5 }),
      ev(5, 'tool_call_result', { callId: 'c1', result: '出', success: true, mirror: true, remoteSeq: 6 }),
      ev(6, 'final', { status: 'done', mirror: true, remoteSeq: 7 }),
    ];
    const full = aggregateEvents(events);
    expect(full.hasThinkingPlaceholder).toBe(true);
    expect(full.segments.map((s) => s.kind)).toEqual(['thinking', 'text', 'thinking', 'text', 'tool_call']);
    // 每条事件单独一块（每次 push 之间都有快照——走的是「已暴露的段再被改」的路径）
    expect(foldOf(events.map((e) => [e]))).toEqual(full);
  });

  it('hasThinkingPlaceholder 与「段里有 placeholder 思考段」恒等（增量标志的等价锁，含 false 一侧）', () => {
    const sequences: MessageEventRow[][] = [
      [],
      [ev(0, 'text_delta', { delta: '甲' })],
      [ev(0, 'thinking_delta', { delta: '想' })],
      [ev(0, 'thinking_delta', { mirror: true, remoteSeq: 1 })],
      [ev(0, 'thinking_delta', { mirror: true, remoteSeq: 1 }), ev(1, 'text_delta', { delta: '甲' })],
      [ev(0, 'text_delta', { delta: '甲' }), ev(1, 'thinking', { mirror: true, remoteSeq: 2 })],
    ];
    for (const events of sequences) {
      const stream = aggregateEvents(events);
      const anyPlaceholder = stream.segments.some((s) => s.kind === 'thinking' && s.placeholder === true);
      expect(stream.hasThinkingPlaceholder, JSON.stringify(events)).toBe(anyPlaceholder);
      // 恒产出：字段总在（不是 undefined）
      expect(typeof stream.hasThinkingPlaceholder, JSON.stringify(events)).toBe('boolean');
    }
  });

  it('镜像思考事件即使带了 delta 也不进正文（占位分支先行——思考正文不出子节点）', () => {
    const result = aggregateEvents([ev(1, 'thinking_delta', { delta: '不该出现', mirror: true, remoteSeq: 1 })]);
    expect(result.thinking).toBe('');
    expect(result.segments).toEqual([{ kind: 'thinking', text: '', placeholder: true }]);
  });
});

// 这里读主进程源码而不 import 主进程模块：主进程依赖原生模块（better-sqlite3 / keytar 等），
// 渲染层测试环境加载不了；同步锁只比对常量声明行本身（理由同 member-status.test.ts 文件头）。
describe('合成标记阈值（镜像主进程 event-projection.ts）', () => {
  it('THINKING_TRUNCATED_SEQ 与主进程同名常量数值相等（同步锁——两侧必须同一次提交一起改）', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(
      path.join(here, '../../..', 'electron/src/main/storage/messages/event-projection.ts'),
      'utf-8',
    );
    // 锚到声明行（^ 与 m 标志）——注释里提到同名常量不算数
    const m = /^export const THINKING_TRUNCATED_SEQ = ([\d_]+);/m.exec(src);
    expect(m).not.toBeNull();
    expect(THINKING_TRUNCATED_SEQ).toBe(Number(m![1]!.replace(/_/g, '')));
  });

  it('isSyntheticMarkerSeq：小于阈值为 false，大于等于阈值为 true', () => {
    expect(isSyntheticMarkerSeq(THINKING_TRUNCATED_SEQ - 1)).toBe(false);
    expect(isSyntheticMarkerSeq(THINKING_TRUNCATED_SEQ)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 改前实现的黄金参照，原样取自 52a67d1f，不得修改
// （它是有意为之的原样拷贝——不重构、不调用生产函数、不复用新代码，
//  否则就失去了与改前实现逐字比对的鉴别力）
// ══════════════════════════════════════════════════════════════════════════

function legacyAggregateEvents(events: MessageEventRow[]): AggregatedStream {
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
        if (typeof p.delta === 'string') {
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
  };
}

function foldOf(chunks: MessageEventRow[][]): AggregatedStream {
  const agg = createStreamAggregator();
  for (const chunk of chunks) for (const e of chunk) agg.push(e);
  return agg.snapshot();
}

/**
 * 黄金参照 + 现行折叠恒产出的 `hasThinkingPlaceholder`（远端会话 · 步 1 任务 10）。
 *
 * 黄金参照取自 52a67d1f——远端镜像思考占位落地之前的实现，不产出该字段；黄金参照函数
 * 本身按约定不改。本文件的黄金参照用例（含随机差分）都不含镜像思考事件——镜像事件是
 * 有意偏离黄金参照的新行为（见上方「远端镜像思考占位」块），所以对这些输入
 * 现行折叠 = 黄金参照 + `hasThinkingPlaceholder: false`。写成包装而不是在各比对点散写：
 * 比对仍是逐字段的精确相等（不放宽任何既有字段），并且把新字段钉死为 false（不是忽略）。
 */
function golden(events: MessageEventRow[]): AggregatedStream {
  return { ...legacyAggregateEvents(events), hasThinkingPlaceholder: false };
}

describe('折叠与全量等价（黄金参照）', () => {
  it('空序列：折叠与全量都等于黄金参照', () => {
    expect(foldOf([])).toEqual(golden([]));
    expect(aggregateEvents([])).toEqual(golden([]));
  });

  it('交错序列分三块推进，等于黄金参照', () => {
    const events = [
      ev(0, 'thinking_delta', { delta: '先想' }),
      ev(1, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' } }),
      ev(2, 'tool_call_result', { callId: 'c1', result: '内容', success: true }),
      ev(3, 'text_delta', { delta: '正文' }),
      ev(4, 'final', { status: 'done' }),
    ];
    expect(foldOf([events.slice(0, 2), events.slice(2, 4), events.slice(4)])).toEqual(golden(events));
    expect(aggregateEvents(events)).toEqual(golden(events));
  });

  it('终态收敛：aborted 终态带未配对工具与派发，等于黄金参照', () => {
    const events = [
      ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev(1, 'tool_call_start', { callId: 'c2', toolName: 'dispatch:bg', args: { task: 'x' }, isDispatch: true, subStreamSessionId: 's1', subAgentName: '甲' }),
      ev(2, 'final', { status: 'aborted' }),
    ];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(golden(events));
  });

  it('终态后翻回 streaming 再来事件：收敛不得写回内部状态（每次快照都等于黄金参照）', () => {
    const events = [
      ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev(1, 'final', { status: 'failed', error: '出错' }),
      ev(2, 'status_change', { status: 'streaming' }),
      ev(3, 'tool_call_result', { callId: 'c1', result: '迟到的真实结果', success: true }),
      ev(4, 'final', { status: 'done' }),
    ];
    const agg = createStreamAggregator();
    agg.push(events[0]!);
    agg.push(events[1]!);
    expect(agg.snapshot()).toEqual(golden(events.slice(0, 2)));
    agg.push(events[2]!);
    agg.push(events[3]!);
    expect(agg.snapshot()).toEqual(golden(events.slice(0, 4)));
    agg.push(events[4]!);
    expect(agg.snapshot()).toEqual(golden(events));
    expect(agg.size).toBe(5);
    expect(agg.processed).toBe(5);
  });

  it('乱序到达：折叠输出与全量对同一到达序的输出一致（防御性排序）', () => {
    const events = [ev(2, 'text_delta', { delta: '丙' }), ev(0, 'text_delta', { delta: '甲' }), ev(1, 'text_delta', { delta: '乙' })];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(golden(events));
    expect(aggregateEvents(events)).toEqual(golden(events));
  });

  it('合成标记夹在两批真实事件之间：时间线上标记在末尾，等于黄金参照', () => {
    const events = [
      ev(0, 'thinking_delta', { delta: '思考' }),
      ev(1, 'text_delta', { delta: '正文' }),
      ev(THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 }),
      ev(2, 'text_delta', { delta: '续写' }),
    ];
    const out = foldOf([events.slice(0, 2), events.slice(2, 3), events.slice(3)]);
    expect(out).toEqual(golden(events));
    expect(out.events.map((e) => e.seq)).toEqual([0, 1, 2, THINKING_TRUNCATED_SEQ]);
  });

  it('含 <secrecy> 的正文（完整块与未闭合尾段）分块推进，等于黄金参照', () => {
    const events = [
      ev(0, 'text_delta', { delta: '可见<secrecy>隐藏</secrecy>后续' }),
      ev(1, 'text_delta', { delta: '结尾<secrecy>未闭合' }),
    ];
    expect(foldOf([events.slice(0, 1), events.slice(1)])).toEqual(golden(events));
  });
});

/** 确定性伪随机数发生器（同一种子产生同一串数），随机差分测试用。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 正文增量片段池：混有完整的 <secrecy> / </secrecy> 与被切开的两半，覆盖增量边界切分。 */
const DELTA_PIECES = [
  '甲',
  '乙',
  '丙',
  '可见',
  '续写',
  'a',
  ' ',
  '<secrecy>',
  '</secrecy>',
  '<sec',
  'cy>',
  '<secrecy>x</secrecy>',
];

function randomDelta(rnd: () => number): string {
  const n = 1 + Math.floor(rnd() * 3);
  let s = '';
  for (let i = 0; i < n; i++) s += DELTA_PIECES[Math.floor(rnd() * DELTA_PIECES.length)]!;
  return s;
}

/**
 * 随机事件序列生成器：覆盖 11 种真实事件类型 + 合成标记、序号回退乱序、
 * 多个（含同序号的）合成标记、畸形 delta、isDispatch / subStatus / 截断标志、
 * 终态后再翻回 streaming 等形态。
 */
function randomEvents(rnd: () => number, count: number): MessageEventRow[] {
  const events: MessageEventRow[] = [];
  let maxRealSeq = -1;
  const seenCallIds: string[] = [];
  const dispatchCallIds: string[] = [];
  const dispatchStatuses: Array<'completed' | 'failed' | 'timeout' | 'dispatched'> = [
    'completed',
    'failed',
    'timeout',
    'dispatched',
  ];
  for (let i = 0; i < count; i++) {
    const r = rnd();
    if (r < 0.05) {
      // 合成标记：序号取阈值，不推进真实序号
      events.push({
        id: `r${THINKING_TRUNCATED_SEQ}`,
        messageId: 'm1',
        seq: THINKING_TRUNCATED_SEQ,
        eventType: 'thinking_truncated',
        payload: { fullChars: Math.floor(rnd() * 100000) },
        createdAt: THINKING_TRUNCATED_SEQ,
      });
      continue;
    }
    let seq: number;
    if (r < 0.1 && maxRealSeq > 0) {
      // 乱序：序号回退到已有区间（不推进最大真实序号）
      seq = Math.floor(rnd() * maxRealSeq);
    } else {
      seq = maxRealSeq + 1;
      maxRealSeq = seq;
    }
    const payload: Record<string, unknown> = {};
    const t = rnd();
    let eventType: MessageEventRow['eventType'];
    if (t < 0.26) {
      eventType = 'thinking_delta';
      if (rnd() < 0.05) {
        if (rnd() < 0.5) payload.delta = 42;
      } else {
        payload.delta = randomDelta(rnd);
      }
    } else if (t < 0.56) {
      eventType = 'text_delta';
      // 约 5% 畸形载荷：delta 是数字或缺失
      if (rnd() < 0.05) {
        if (rnd() < 0.5) payload.delta = 42;
      } else {
        payload.delta = randomDelta(rnd);
      }
    } else if (t < 0.66) {
      eventType = 'tool_call_start';
      const callId = `c${Math.floor(rnd() * 5)}`;
      if (!seenCallIds.includes(callId)) seenCallIds.push(callId);
      const isDispatch = rnd() < 0.3;
      payload.callId = callId;
      payload.args = isDispatch ? { task: '写代码' } : { cmd: 'ls' };
      if (isDispatch) {
        payload.toolName = rnd() < 0.5 ? 'dispatch:coder' : 'dispatch_bg:coder';
        payload.isDispatch = true;
        payload.subStreamSessionId = `ss-${callId}`;
        payload.subAgentName = '码农';
      } else {
        payload.toolName = rnd() < 0.5 ? 'bash' : 'read_file';
      }
    } else if (t < 0.78) {
      eventType = 'tool_call_result';
      // callId 取已有的或没出现过的
      const callId =
        seenCallIds.length > 0 && rnd() < 0.7
          ? seenCallIds[Math.floor(rnd() * seenCallIds.length)]!
          : `c${Math.floor(rnd() * 5)}`;
      payload.callId = callId;
      payload.result = rnd() < 0.5 ? '输出' : randomDelta(rnd);
      payload.success = rnd() < 0.8;
      if (rnd() < 0.1) {
        payload.truncated = true;
        if (rnd() < 0.8) payload.fullLength = Math.floor(rnd() * 20000);
      }
      if (rnd() < 0.2) {
        payload.subStatus = dispatchStatuses[Math.floor(rnd() * dispatchStatuses.length)]!;
      }
    } else if (t < 0.84) {
      eventType = 'dispatch_start';
      const callId = `d${Math.floor(rnd() * 3)}`;
      if (!dispatchCallIds.includes(callId)) dispatchCallIds.push(callId);
      payload.callId = callId;
      payload.subStreamSessionId = `ssd-${callId}`;
      payload.subAgentName = '码农';
      payload.task = '委派任务';
      if (rnd() < 0.2) payload.subAgentAvatar = 'avatar.png';
    } else if (t < 0.89) {
      eventType = 'dispatch_result';
      const callId =
        dispatchCallIds.length > 0 && rnd() < 0.8
          ? dispatchCallIds[Math.floor(rnd() * dispatchCallIds.length)]!
          : `d${Math.floor(rnd() * 3)}`;
      payload.callId = callId;
      payload.status = dispatchStatuses[Math.floor(rnd() * dispatchStatuses.length)]!;
    } else if (t < 0.92) {
      eventType = 'todo_update';
      const todoStatuses: Array<TodoItem['status']> = ['pending', 'in_progress', 'completed'];
      const n = Math.floor(rnd() * 3);
      const todos: TodoItem[] = [];
      for (let j = 0; j < n; j++) {
        todos.push({
          id: `t${j}`,
          subject: '步骤',
          status: todoStatuses[Math.floor(rnd() * todoStatuses.length)]!,
        });
      }
      payload.todos = todos;
    } else if (t < 0.95) {
      eventType = 'status_change';
      const statuses: Array<'streaming' | 'done' | 'failed' | 'aborted'> = [
        'streaming',
        'done',
        'failed',
        'aborted',
      ];
      payload.status = statuses[Math.floor(rnd() * statuses.length)]!;
    } else if (t < 0.98) {
      eventType = 'final';
      const f = rnd();
      if (f < 0.25) {
        payload.status = 'weird-status';
      } else if (f < 0.5) {
        payload.status = 'failed';
      } else if (f < 0.7) {
        payload.status = 'failed';
        payload.reason = 'budget_exhausted';
      } else if (f < 0.85) {
        payload.status = 'done';
      }
      if (rnd() < 0.3) payload.error = '出错了';
      if (rnd() < 0.15) payload.reason = 'budget_exhausted';
    } else if (t < 0.99) {
      eventType = 'segment_boundary';
      payload.body = '分段';
    } else {
      eventType = 'steer';
      payload.delta = '补充指令';
    }
    events.push({ id: `r${seq}`, messageId: 'm1', seq, eventType, payload, createdAt: seq });
  }
  return events;
}

/** 保持顺序随机分块，每块 1 到 6 条。 */
function randomChunks(rnd: () => number, events: MessageEventRow[]): MessageEventRow[][] {
  const chunks: MessageEventRow[][] = [];
  let i = 0;
  while (i < events.length) {
    const size = 1 + Math.floor(rnd() * 6);
    chunks.push(events.slice(i, i + size));
    i += size;
  }
  return chunks;
}

describe('隐藏上下文标志（没有开标签就不扫描）', () => {
  it('正文从没出现 <secrecy>：追加多批后快照不调用 stripHiddenContext', () => {
    vi.mocked(stripHiddenContext).mockClear();
    const agg = createStreamAggregator();
    for (let i = 0; i < 50; i++) agg.push(ev(i, 'text_delta', { delta: `第${i}段` }));
    agg.snapshot();
    expect(stripHiddenContext).not.toHaveBeenCalled();
  });

  it('开标签被增量边界切开（<sec | re | cy>）：仍然被识别并剥离，等于黄金参照', () => {
    const events = ['可见<sec', 're', 'cy>隐藏</secrecy>续写'].map((delta, i) => ev(i, 'text_delta', { delta }));
    const out = foldOf(events.map((e) => [e]));
    expect(out.text).toBe('可见续写');
    expect(out).toEqual(golden(events));
  });

  it('payload.delta 不是字符串（畸形载荷）：忽略、不抛错、尾部串不被污染', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '甲<sec' }));
    agg.push(ev(1, 'text_delta', { delta: 42 }));
    agg.push(ev(2, 'text_delta', {}));
    agg.push(ev(3, 'text_delta', { delta: 're' }));
    agg.push(ev(4, 'text_delta', { delta: 'cy>隐藏' }));
    const out = agg.snapshot();
    expect(out.text).toBe('甲');
    expect(out).toEqual(golden([
      ev(0, 'text_delta', { delta: '甲<sec' }),
      ev(1, 'text_delta', { delta: 42 }),
      ev(2, 'text_delta', {}),
      ev(3, 'text_delta', { delta: 're' }),
      ev(4, 'text_delta', { delta: 'cy>隐藏' }),
    ]));
  });

  it('快照之后继续追加：剥离副本对外输出、内部原文继续追加仍被剥离，等于黄金参照', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '可见<secrecy>隐藏' }));
    const s1 = agg.snapshot();
    // 首次快照返回剥离后的副本（内部段未暴露）；下一次追加直接续在内部原文上，旧快照副本不受影响
    expect(s1.segments[0]).toEqual({ kind: 'text', text: '可见' });
    agg.push(ev(1, 'text_delta', { delta: '更多</secrecy>后续' }));
    const out = agg.snapshot();
    expect(out.text).toBe('可见后续');
    expect(out).toEqual(golden([
      ev(0, 'text_delta', { delta: '可见<secrecy>隐藏' }),
      ev(1, 'text_delta', { delta: '更多</secrecy>后续' }),
    ]));
  });

  it('含开标签的正文续批后快照不再调用 stripHiddenContext（读增量结果缓存）', () => {
    vi.mocked(stripHiddenContext).mockClear();
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '可见<secrecy>隐藏' }));
    const s1 = agg.snapshot();
    expect(s1.text).toBe('可见');
    agg.push(ev(1, 'text_delta', { delta: '</secrecy>续写还在' }));
    const s2 = agg.snapshot();
    expect(s2.text).toBe('可见续写还在');
    expect(stripHiddenContext).not.toHaveBeenCalled();
  });

  it('闭标签被切成 </secrecy + >：快照仍剥离', () => {
    vi.mocked(stripHiddenContext).mockClear();
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '甲<secrecy>隐</secrecy' }));
    const s1 = agg.snapshot();
    expect(s1.text).toBe('甲');
    agg.push(ev(1, 'text_delta', { delta: '>乙' }));
    const s2 = agg.snapshot();
    expect(s2.text).toBe('甲乙');
    expect(s2.segments[0]).toEqual({ kind: 'text', text: '甲乙' });
    expect(stripHiddenContext).not.toHaveBeenCalled();
    const full = aggregateEvents([
      ev(0, 'text_delta', { delta: '甲<secrecy>隐</secrecy' }),
      ev(1, 'text_delta', { delta: '>乙' }),
    ]);
    expect(s2.text).toBe(full.text);
    expect(s2.segments).toEqual(full.segments);
  });

  it('已暴露的正文段后续才出现开标签（跨增量边界）：写时复制保留尾部短串并剥离，等于黄金参照', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'text_delta', { delta: '可见<sec' }));     // 开标签未完成，快照原样暴露该段
    const s1 = agg.snapshot();
    agg.push(ev(1, 'text_delta', { delta: 're' }));
    agg.push(ev(2, 'text_delta', { delta: 'cy>隐藏</secrecy>续写' }));
    const s2 = agg.snapshot();
    expect(s2.segments[0]).not.toBe(s1.segments[0]);          // 确实走了克隆
    expect(s1.segments[0]).toEqual({ kind: 'text', text: '可见<sec' }); // 旧快照不被后续 push 改写
    expect(s2.segments[0]).toEqual({ kind: 'text', text: '可见续写' });
    expect(s2.text).toBe('可见续写');
    expect(s1.text).toBe('可见<sec');
    expect(s2).toEqual(golden([
      ev(0, 'text_delta', { delta: '可见<sec' }),
      ev(1, 'text_delta', { delta: 're' }),
      ev(2, 'text_delta', { delta: 'cy>隐藏</secrecy>续写' }),
    ]));
  });
});

describe('折叠快照的对象身份', () => {
  it('segments 每次是新数组；被追加的段是新对象，未变的段是同一对象，旧快照不被后续 push 改动', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'thinking_delta', { delta: '思考' }));
    agg.push(ev(1, 'text_delta', { delta: '甲' }));
    const s1 = agg.snapshot();
    agg.push(ev(2, 'text_delta', { delta: '乙' }));
    const s2 = agg.snapshot();
    expect(s2.segments).not.toBe(s1.segments);
    expect(s2.segments[0]).toBe(s1.segments[0]);
    expect(s2.segments[1]).not.toBe(s1.segments[1]);
    expect(s1.segments[1]).toEqual({ kind: 'text', text: '甲' });
    expect(s2.segments[1]).toEqual({ kind: 'text', text: '甲乙' });
  });

  it('工具结果到达：对应工具段换成新对象，旧快照里的仍是执行中', () => {
    const agg = createStreamAggregator();
    agg.push(ev(0, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }));
    const s1 = agg.snapshot();
    agg.push(ev(1, 'tool_call_result', { callId: 'c1', result: '输出', success: true }));
    const s2 = agg.snapshot();
    expect(s2.segments[0]).not.toBe(s1.segments[0]);
    expect(s1.segments[0]).toEqual({ kind: 'tool_call', callId: 'c1', toolName: 'bash', args: {}, result: null, success: null });
    expect(s2.toolCalls[0]).toEqual({ callId: 'c1', toolName: 'bash', args: {}, result: '输出', success: true });
  });

  it('events：没有合成标记时是同一个活数组；有合成标记时每次是新数组且标记在末尾', () => {
    const plain = createStreamAggregator();
    plain.push(ev(0, 'text_delta', { delta: 'a' }));
    const p1 = plain.snapshot();
    plain.push(ev(1, 'text_delta', { delta: 'b' }));
    const p2 = plain.snapshot();
    expect(p2.events).toBe(p1.events);
    expect(p2.events).toEqual([{ seq: 0, type: 'text_delta' }, { seq: 1, type: 'text_delta' }]);

    const marked = createStreamAggregator();
    marked.push(ev(0, 'text_delta', { delta: 'a' }));
    marked.push(ev(THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 8000 }));
    marked.push(ev(1, 'text_delta', { delta: 'b' }));
    const m1 = marked.snapshot();
    const m2 = marked.snapshot();
    expect(m1.events).not.toBe(m2.events);
    expect(m1.events.map((e) => e.seq)).toEqual([0, 1, THINKING_TRUNCATED_SEQ]);
  });
});

/** 回查旧快照用：`events` 按设计是共享的活数组（后续 push 会往里追加），不参与「旧快照不随之改变」的比对 */
function withoutEvents(stream: AggregatedStream): Omit<AggregatedStream, 'events'> {
  const { events: _events, ...rest } = stream;
  return rest;
}

describe('折叠与全量等价（随机差分，固定种子）', () => {
  it('200 个随机序列 × 随机分块：每推一块快照一次，旧快照不随后续 push 改变，折叠与全量都等于黄金参照', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rnd = mulberry32(seed);
      const events = randomEvents(rnd, 4 + Math.floor(rnd() * 60));
      const chunks = randomChunks(rnd, events);
      const agg = createStreamAggregator();
      let n = 0;
      let prev: AggregatedStream | null = null;
      let prevN = 0;
      for (const chunk of chunks) {
        for (const e of chunk) agg.push(e);
        n += chunk.length;
        // 之后的 push 不得改动已对外暴露的段对象（写时复制）——先回查上一份快照
        if (prev !== null) {
          expect(withoutEvents(prev), `seed=${seed} 前缀 ${prevN} 在推入 ${n} 个事件之后`).toEqual(
            withoutEvents(golden(events.slice(0, prevN))),
          );
        }
        prev = agg.snapshot();
        prevN = n;
        // 每块之后快照：之后的 push 会走到「已暴露的段被修改 → 先克隆」这条分支
        expect(prev, `seed=${seed} 前缀 ${n}`).toEqual(golden(events.slice(0, n)));
      }
      expect(aggregateEvents(events), `seed=${seed}`).toEqual(golden(events));
    }
  });
});
