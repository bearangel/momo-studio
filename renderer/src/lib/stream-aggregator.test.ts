// renderer/src/lib/stream-aggregator.test.ts
//
// aggregateEvents 聚合规则单测。
// 回归锁（2.0.0 主机验收 P0-3）：final 事件的 payload.status 必须被尊重——
// 此前硬编码 status='done'，失败流的错误状态与 error 文本被整个丢弃，
// agent 失败时 UI 只剩一个空的"流式中"气泡，真实错误不可见。
import { describe, it, expect } from 'vitest';
import { aggregateEvents } from './stream-aggregator';
import type { MessageEventRow } from '../ipc/types';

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
});
