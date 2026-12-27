// electron/tests/im/stream-snapshot.test.ts
//
// 生产端聚合快照状态契约锁（2026-12-27 第五批 Task 5，设计附录 G.2.13）：
// 主进程 buildStreamSnapshotState 折出的原始状态导入渲染层折叠后，
// snapshot() / JSON 往返 / 续流 / 压缩续流都必须与渲染层直接 push 逐字段一致。
// 快照状态是渲染层折叠内部状态的可序列化镜像——主进程不做 secrecy 剥离与终态收敛。
import { describe, it, expect } from 'vitest';
import {
  buildStreamSnapshotState,
  type StreamSnapshotState,
} from '../../src/main/im/stream-snapshot';
import { compactEventDeltas } from '../../src/main/storage/messages/event-compaction';
import { THINKING_TRUNCATED_SEQ } from '../../src/main/storage/messages/event-projection';
import type { MessageEventRow } from '../../src/main/storage/messages/events-repo';
import {
  aggregateEvents,
  createStreamAggregator,
  createStreamAggregatorFromState,
} from '../../../renderer/src/lib/stream-aggregator';
import { stripHiddenContext } from '../../../renderer/src/lib/text-hygiene';

let eventIdCounter = 0;

/** 构造一条事件行（id / createdAt 只求唯一，聚合不消费）。 */
function ev(
  seq: number,
  eventType: MessageEventRow['eventType'],
  payload: Record<string, unknown>,
): MessageEventRow {
  eventIdCounter += 1;
  return {
    id: `ev-${eventIdCounter}`,
    messageId: 'm-snapshot',
    seq,
    eventType,
    payload,
    createdAt: 1_700_000_000_000 + eventIdCounter,
  };
}

/** 全事件类型 + 边界夹具：镜像占位、legacy thinking、secrecy 切开、畸形载荷、各形态 final。 */
function allTypesFixture(): MessageEventRow[] {
  return [
    ev(0, 'thinking_delta', { delta: '先想' }),
    ev(1, 'thinking_delta', { mirror: true }), // 末段是 thinking：并入并标占位
    ev(2, 'thinking_delta', { delta: '继续想' }), // 本地正文并入占位段，占位标记保留
    // secrecy 开标签与 </secrecy> 都被增量边界切开
    ev(3, 'text_delta', { delta: '可见开头<sec' }),
    ev(4, 'text_delta', { delta: 'recy>隐藏甲</secrecy' }),
    ev(5, 'text_delta', { delta: '>可见续写' }),
    ev(6, 'thinking', { delta: 'legacy 思考应忽略' }),
    ev(7, 'thinking_delta', { delta: '第二段思考' }),
    ev(8, 'text_delta', { delta: '另起正文' }),
    ev(9, 'thinking_delta', { mirror: true }), // 末段是 text：新建占位思考段
    ev(10, 'thinking_delta', { delta: '占位后本地思考并入' }),
    ev(11, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: { path: 'a.ts' } }),
    ev(12, 'tool_call_result', { callId: 'c1', result: '文件内容', success: true }),
    ev(13, 'text_delta', { delta: '工具后正文' }),
    ev(14, 'tool_call_start', { callId: 'c2', toolName: 'bash', args: { command: 'ls' } }),
    ev(15, 'tool_call_result', {
      callId: 'c2',
      result: '截断预览',
      success: true,
      truncated: true,
      fullLength: 12345,
    }),
    ev(16, 'tool_call_start', { callId: 'c3', toolName: 'grep' }), // args 缺省 → {}
    ev(17, 'tool_call_result', { callId: 'c3', result: '匹配', success: false }),
    ev(18, 'tool_call_start', {
      callId: 'd1',
      toolName: 'dispatch:research',
      isDispatch: true,
      subStreamSessionId: 'sub-1',
      subAgentName: '研究员',
      subAgentAvatar: 'avatar-x',
      args: { task: '调研' },
    }),
    ev(19, 'tool_call_result', {
      callId: 'd1',
      subStatus: 'completed',
      result: '派发回执的 result 不进 toolResults',
    }),
    ev(20, 'tool_call_start', {
      callId: 'd2',
      toolName: 'dispatch_bg:bg',
      isDispatch: true,
      subStreamSessionId: 'sub-2',
      args: {},
    }),
    ev(21, 'dispatch_result', { callId: 'd2', status: 'failed' }),
    ev(22, 'dispatch_start', {
      callId: 'd3',
      subStreamSessionId: 'sub-3',
      subAgentName: '旧派发',
      subAgentAvatar: 'avatar-y',
      task: '旧任务',
    }),
    ev(23, 'dispatch_result', { callId: 'd3', status: 'dispatched' }),
    ev(24, 'todo_update', {
      todos: [
        { id: 't1', subject: '步骤一', status: 'in_progress', source: 'user' },
        { id: 't2', subject: '步骤二', status: 'pending', source: 'agent' },
      ],
    }),
    ev(25, 'segment_boundary', { body: '边界' }),
    ev(26, 'steer', { body: '插话' }),
    ev(27, 'direct_body', { body: '直落行' }),
    ev(28, 'thinking_delta', { delta: 42 }), // 畸形 delta 忽略
    ev(29, 'text_delta', { delta: 42 }),
    ev(30, 'tool_call_start', { toolName: '缺 callId' }),
    ev(31, 'tool_call_result', { result: '缺 callId', success: true }),
    ev(32, 'dispatch_start', { callId: 'd-bad' }), // 缺 subStreamSessionId
    ev(33, 'dispatch_result', { callId: 'd3', status: 'bogus' }),
    ev(34, 'todo_update', { todos: '不是数组' }),
    ev(35, 'status_change', { status: 'unknown' }),
    ev(36, 'status_change', { status: 'streaming' }),
    // 未配对的在途工具与派发：终态收敛只在渲染层 snapshot 做
    ev(37, 'tool_call_start', { callId: 'c-open', toolName: 'read_file', args: { path: 'open.ts' } }),
    ev(38, 'tool_call_start', {
      callId: 'd-open-sync',
      toolName: 'dispatch:sync',
      isDispatch: true,
      subStreamSessionId: 'sub-open-1',
      subAgentName: '同步',
      args: { task: '等' },
    }),
    ev(39, 'tool_call_start', {
      callId: 'd-open-bg',
      toolName: 'dispatch_bg:bg',
      isDispatch: true,
      subStreamSessionId: 'sub-open-2',
      subAgentName: '后台',
      args: { task: '继续' },
    }),
    ev(40, 'status_change', { status: 'failed' }),
    ev(41, 'final', { status: 'done' }),
    ev(42, 'final', { status: 'unknown' }), // 未知 status 忽略
    ev(43, 'final', { body: '旧形状无 status' }), // 无 status → done
    ev(44, 'final', { status: 'failed', error: '模型出错' }),
    ev(45, 'final', { status: 'failed', error: '模型出错（预算耗尽）', reason: 'budget_exhausted' }),
    ev(THINKING_TRUNCATED_SEQ, 'thinking_truncated', { fullChars: 54321 }),
  ];
}

/** 不含 streamError / thinkingFullChars 的最小夹具（验证可选键省略）。 */
function minimalFixture(): MessageEventRow[] {
  return [
    ev(0, 'thinking_delta', { delta: '想' }),
    ev(1, 'text_delta', { delta: '正文' }),
    ev(2, 'tool_call_start', { callId: 'c1', toolName: 'bash', args: { command: 'pwd' } }),
    ev(3, 'tool_call_result', { callId: 'c1', result: '/tmp', success: true }),
    ev(4, 'final', { status: 'done' }),
  ];
}

/** 把事件按顺序直接 push 进渲染层折叠。 */
function directSnapshot(events: MessageEventRow[]) {
  const agg = createStreamAggregator();
  for (const e of events) agg.push(e);
  return agg.snapshot();
}

describe('契约 1：主进程状态导入渲染层后 snapshot() 与直接 push 整对象深相等（含 events 时间线）', () => {
  it('全事件类型 + 边界夹具（含 streamError 与 thinkingFullChars）', () => {
    const events = allTypesFixture();
    const before = JSON.stringify(events);
    const state = buildStreamSnapshotState(events);
    // 不修改入参事件
    expect(JSON.stringify(events)).toBe(before);

    // 主进程在 state 里保留原始未剥离正文与原始段；剥离只在渲染层 snapshot 发生
    expect(state.text).toContain('<secrecy>');
    expect(state.segs.some((seg) => seg.kind === 'text' && seg.text.includes('<secrecy>'))).toBe(
      true,
    );

    // 原始状态不做终态收敛：在途工具 / 派发保持原始值，收敛只属于渲染层 snapshot 投影
    const openToolSeg = state.segs.find(
      (seg) => seg.kind === 'tool_call' && seg.callId === 'c-open',
    );
    expect(openToolSeg).toBeDefined();
    if (openToolSeg?.kind === 'tool_call') {
      expect(openToolSeg.result).toBeNull();
      expect(openToolSeg.success).toBeNull();
    }
    for (const callId of ['d-open-sync', 'd-open-bg']) {
      const openDispatchSeg = state.segs.find(
        (seg) => seg.kind === 'dispatch' && seg.callId === callId,
      );
      expect(openDispatchSeg).toBeDefined();
      if (openDispatchSeg?.kind === 'dispatch') {
        expect(openDispatchSeg.status).toBe('executing');
      }
    }
    expect(
      state.dispatchStatuses.filter(
        ([callId]) => callId === 'd-open-sync' || callId === 'd-open-bg',
      ),
    ).toEqual([
      ['d-open-sync', 'executing'],
      ['d-open-bg', 'executing'],
    ]);
    const stateJson = JSON.stringify(state);
    expect(stateJson).not.toContain('(未返回结果)');
    expect(stateJson).not.toContain('(已中断)');

    const direct = directSnapshot(events);
    const restored = createStreamAggregatorFromState(state);
    expect(restored.snapshot()).toStrictEqual(direct);
    // 折叠事件计数随状态恢复（size / processed = processedCount）
    expect(restored.size).toBe(events.length);
    expect(restored.processed).toBe(events.length);
    // 平铺正文剥离结果与独立剥离函数一致
    expect(restored.snapshot().text).toBe(stripHiddenContext(state.text));
    // 时间线（events）与状态内的登记完全对齐
    expect(restored.snapshot().events).toEqual(direct.events);
    expect(state.processedCount).toBe(events.length);
    // 含可选字段时键确实在场
    expect(state.streamError).toBe('模型出错（预算耗尽）');
    expect(state.thinkingFullChars).toBe(54321);
  });

  it('最小夹具（无可选字段，不产生多余的 undefined 键）', () => {
    const events = minimalFixture();
    const state = buildStreamSnapshotState(events);
    const direct = directSnapshot(events);
    const restored = createStreamAggregatorFromState(state);
    expect(restored.snapshot()).toStrictEqual(direct);
    expect(restored.size).toBe(events.length);
    expect(restored.processed).toBe(events.length);
    expect(Object.prototype.hasOwnProperty.call(state, 'streamError')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(state, 'thinkingFullChars')).toBe(false);
    expect(state.thinkingTruncated).toBe(false);
  });
});

describe('契约 2：JSON 往返不丢字段', () => {
  it('全事件类型夹具与最小夹具往返后快照仍深相等', () => {
    for (const events of [allTypesFixture(), minimalFixture()]) {
      const state = buildStreamSnapshotState(events);
      const round = JSON.parse(JSON.stringify(state)) as StreamSnapshotState;
      expect(round).toStrictEqual(state);
      const restored = createStreamAggregatorFromState(round);
      expect(restored.snapshot()).toStrictEqual(directSnapshot(events));
      expect(restored.size).toBe(events.length);
      expect(restored.processed).toBe(events.length);
    }
  });
});

describe('契约 3：可续流（prefix 末含 </secrecy，suffix 为 >）', () => {
  it('prefix 末尾闭标签被切开、中间含未完成 tool_call，suffix 补齐后与一次 push 全量深相等', () => {
    const prefix: MessageEventRow[] = [
      ev(0, 'thinking_delta', { delta: '思考前缀' }),
      ev(1, 'tool_call_start', { callId: 'c-cont', toolName: 'read_file', args: { path: 'x' } }),
      ev(2, 'text_delta', { delta: '第一段可见<secrecy>隐藏甲' }),
      ev(3, 'text_delta', { delta: '隐藏乙</secrecy' }), // 末尾闭标签缺 '>'
    ];
    const suffix: MessageEventRow[] = [
      ev(4, 'text_delta', { delta: '>可见恢复续写' }),
      ev(5, 'tool_call_result', { callId: 'c-cont', result: '工具结果', success: true }),
      ev(6, 'final', { status: 'done' }),
    ];

    const prefixState = buildStreamSnapshotState(prefix);
    expect(prefixState.text.endsWith('</secrecy')).toBe(true);
    const cont = createStreamAggregatorFromState(prefixState);
    for (const e of suffix) cont.push(e);
    expect(cont.snapshot()).toStrictEqual(aggregateEvents([...prefix, ...suffix]));
  });

  it('prefix 末尾开标签被切开（尾串重建），suffix 以 > 补齐后与一次 push 全量深相等', () => {
    const prefix: MessageEventRow[] = [
      ev(0, 'thinking_delta', { delta: '想' }),
      ev(1, 'text_delta', { delta: '可见<sec' }),
      ev(2, 'text_delta', { delta: 'recy' }), // 开标签在 prefix 末尾被切开（缺 '>'）
    ];
    const suffix: MessageEventRow[] = [
      ev(3, 'text_delta', { delta: '>隐藏</secrecy>可见续写' }),
      ev(4, 'final', { status: 'done' }),
    ];

    const prefixState = buildStreamSnapshotState(prefix);
    expect(prefixState.text).toBe('可见<secrecy');
    const cont = createStreamAggregatorFromState(prefixState);
    for (const e of suffix) cont.push(e);
    expect(cont.snapshot()).toStrictEqual(aggregateEvents([...prefix, ...suffix]));
  });

  it('prefix 以终态 final 结尾且含在途工具与派发，suffix 以 status_change streaming 恢复后续流', () => {
    const prefix: MessageEventRow[] = [
      ev(0, 'thinking_delta', { delta: '先思考' }),
      ev(1, 'tool_call_start', { callId: 'c-late', toolName: 'bash', args: { command: 'run' } }),
      ev(2, 'dispatch_start', {
        callId: 'd-late',
        subStreamSessionId: 'sub-late',
        subAgentName: '执行者',
        task: '长任务',
      }),
      ev(3, 'text_delta', { delta: '工具已发起' }),
      ev(4, 'final', { status: 'failed', error: '暂时断开' }),
    ];
    const suffix: MessageEventRow[] = [
      ev(5, 'status_change', { status: 'streaming' }),
      ev(6, 'tool_call_result', { callId: 'c-late', result: '迟到结果', success: true }),
      ev(7, 'dispatch_result', { callId: 'd-late', status: 'completed' }),
      ev(8, 'text_delta', { delta: '恢复后继续' }),
      ev(9, 'final', { status: 'done' }),
    ];

    const prefixState = buildStreamSnapshotState(prefix);
    expect(prefixState.status).toBe('failed');
    const cont = createStreamAggregatorFromState(prefixState);
    for (const e of suffix) cont.push(e);
    const got = cont.snapshot();
    expect(got).toStrictEqual(aggregateEvents([...prefix, ...suffix]));
    // 迟到结果确实补回工具段（不是终态前缀的「未返回结果」占位）
    expect(got.toolCalls.find((call) => call.callId === 'c-late')).toMatchObject({
      result: '迟到结果',
      success: true,
    });
  });
});

describe('契约 4：压缩等价 + 续流（流式巨型形态）', () => {
  it('compactEventDeltas 前缀导入后续流，渲染消费字段与全量一次 push 逐项相等（不比较 events）', () => {
    const prefix: MessageEventRow[] = [];
    let seq = 0;
    for (let i = 0; i < 80; i++) {
      prefix.push(ev(seq++, 'thinking_delta', { delta: `思${i};` }));
    }
    prefix.push(ev(seq++, 'dispatch_start', {
      callId: 'd-cont',
      subStreamSessionId: 'sub-cont',
      subAgentName: '执行者',
      task: '继续任务',
    }));
    prefix.push(ev(seq++, 'tool_call_start', { callId: 'c1', toolName: 'read_file', args: { path: 'a' } }));
    prefix.push(ev(seq++, 'tool_call_result', { callId: 'c1', result: '内容', success: true }));
    prefix.push(ev(seq++, 'tool_call_start', { callId: 'c-open', toolName: 'bash', args: { command: 'long' } }));
    prefix.push(ev(seq++, 'text_delta', { delta: '开头<secrecy>隐藏甲' }));
    prefix.push(ev(seq++, 'text_delta', { delta: '隐藏乙</secrecy' })); // 末尾闭标签缺 '>'
    const suffix: MessageEventRow[] = [
      ev(seq++, 'text_delta', { delta: '>可见恢复续写' }),
      ev(seq++, 'tool_call_result', { callId: 'c-open', result: '长任务结束', success: true }),
      ev(seq++, 'dispatch_result', { callId: 'd-cont', status: 'completed' }),
      ev(seq++, 'thinking_delta', { delta: '续想' }),
      ev(seq++, 'final', { status: 'done' }),
    ];

    const compactedPrefix = compactEventDeltas(prefix);
    expect(compactedPrefix.length).toBeLessThan(prefix.length);

    const cont = createStreamAggregatorFromState(buildStreamSnapshotState(compactedPrefix));
    for (const e of suffix) cont.push(e);
    const got = cont.snapshot();
    const full = aggregateEvents([...prefix, ...suffix]);

    expect(got.thinking).toBe(full.thinking);
    expect(got.text).toBe(full.text);
    expect(got.status).toBe(full.status);
    expect(got.error).toBe(full.error);
    expect(got.toolCalls).toEqual(full.toolCalls);
    expect(got.dispatches).toEqual(full.dispatches);
    expect(got.todos).toEqual(full.todos);
    expect(got.segments).toEqual(full.segments);
    expect(got.thinkingTruncated).toBe(full.thinkingTruncated);
    expect(got.thinkingFullChars).toBe(full.thinkingFullChars);
    expect(got.hasThinkingPlaceholder).toBe(full.hasThinkingPlaceholder);
  });
});

/** 确定性随机数（mulberry32）。 */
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

/** 确定性随机语料：复用类型池、包含乱序 / 重复序号与重复合成标记。 */
function randomEvents(seed: number, count: number): MessageEventRow[] {
  const rnd = mulberry32(seed);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const textPieces = ['可见', '<secrecy>', '</secrecy>', '<sec', 'recy>', '</secrecy', '>', '隐藏', '续'];
  const callIds = ['c-a', 'c-b', 'c-c'];
  const dispatchIds = ['d-a', 'd-b'];
  const statuses = ['streaming', 'done', 'failed', 'aborted'] as const;
  const subStatuses = ['completed', 'failed', 'timeout', 'dispatched'] as const;
  const out: MessageEventRow[] = [];
  let seq = 0;

  for (let i = 0; i < count; i++) {
    // 大多数递增，偶尔回退或重复当前序号——覆盖非单调回退与稳定排序分支
    if (i === 100) {
      seq = Math.max(0, seq - 5);
    } else if (rnd() < 0.12) {
      seq = Math.max(0, seq - 1 - int(3));
    } else if (rnd() < 0.85) {
      seq += 1 + int(2);
    }
    const kind = i === 0 || i === 150 ? 13 : int(14);
    const callId = pick(callIds);
    const dispatchId = pick(dispatchIds);
    let eventType: MessageEventRow['eventType'];
    let payload: Record<string, unknown>;
    switch (kind) {
      case 0:
        eventType = 'thinking_delta';
        payload = rnd() < 0.2 ? { mirror: true } : { delta: `思${i}` };
        break;
      case 1:
        eventType = 'thinking';
        payload = rnd() < 0.5 ? { mirror: true } : { delta: 'legacy' };
        break;
      case 2:
      case 3:
      case 4:
        eventType = 'text_delta';
        payload =
          rnd() < 0.08
            ? { delta: 42 }
            : {
                delta: pick(textPieces) + (rnd() < 0.5 ? pick(textPieces) : ''),
              };
        break;
      case 5:
        eventType = 'tool_call_start';
        payload =
          rnd() < 0.1
            ? { toolName: '缺 callId' }
            : {
                callId,
                toolName: pick(['read_file', 'bash', 'dispatch:x']),
                ...(rnd() < 0.8 ? { args: { path: 'p', task: 't' } } : {}),
              };
        break;
      case 6:
        eventType = 'tool_call_result';
        if (rnd() < 0.25) {
          payload = { callId: dispatchId, subStatus: pick(subStatuses) };
        } else if (rnd() < 0.1) {
          payload = { result: '缺 callId', success: true };
        } else {
          payload = {
            callId,
            result: rnd() < 0.5 ? 'ok' : 'fail',
            success: rnd() < 0.5,
            ...(rnd() < 0.3
              ? { truncated: true, ...(rnd() < 0.5 ? { fullLength: 100 } : {}) }
              : {}),
          };
        }
        break;
      case 7:
        eventType = 'todo_update';
        payload =
          rnd() < 0.2
            ? { todos: '不是数组' }
            : {
                todos: [
                  {
                    id: `t${i}`,
                    subject: `步骤${i}`,
                    status: pick(['pending', 'in_progress', 'completed'] as const),
                    source: pick(['user', 'agent'] as const),
                  },
                ],
              };
        break;
      case 8:
        eventType = 'dispatch_start';
        payload =
          rnd() < 0.15
            ? { callId: dispatchId }
            : {
                callId: dispatchId,
                subStreamSessionId: `sub-${dispatchId}`,
                subAgentName: '子代理',
                ...(rnd() < 0.5 ? { subAgentAvatar: 'av' } : {}),
                task: '任务',
              };
        break;
      case 9:
        eventType = 'dispatch_result';
        payload = {
          callId: dispatchId,
          status: rnd() < 0.85 ? pick(subStatuses) : 'bogus',
        };
        break;
      case 10:
        eventType = pick(['segment_boundary', 'steer', 'direct_body'] as const);
        payload = { body: `b${i}` };
        break;
      case 11:
        eventType = 'status_change';
        payload = { status: rnd() < 0.85 ? pick(statuses) : 'unknown' };
        break;
      case 12: {
        eventType = 'final';
        const finalKind = int(6);
        if (finalKind === 0) payload = { status: pick(statuses), reason: 'budget_exhausted' };
        else if (finalKind === 1) payload = { body: '旧形状无 status' };
        else if (finalKind === 2) payload = { status: 'unknown' };
        else if (finalKind === 3) payload = { status: pick(statuses), error: `错误${i}` };
        else payload = { status: pick(statuses) };
        break;
      }
      default:
        eventType = 'thinking_truncated';
        payload = rnd() < 0.6 ? { fullChars: 5000 + i } : {};
        break;
    }
    const eventSeq =
      eventType === 'thinking_truncated' ? THINKING_TRUNCATED_SEQ : seq;
    out.push(ev(eventSeq, eventType, payload));
  }
  return out;
}

describe('契约 5：随机语料（契约 1 + JSON 往返）', () => {
  for (const seed of [1, 20261227, 424242]) {
    it(`种子 ${seed}：~300 事件乱序 / 重复合成标记下快照与直接 push 深相等`, () => {
      const events = randomEvents(seed, 300);
      const state = buildStreamSnapshotState(events);
      const direct = directSnapshot(events);
      expect(createStreamAggregatorFromState(state).snapshot()).toStrictEqual(direct);

      // 随机语料确实覆盖了非单调与合成标记分支（保证用例有牙）
      expect(state.markers.length).toBeGreaterThan(1);
      expect(state.markersMonotonic).toBe(false);
      expect(state.timeline.length + state.markers.length).toBe(events.length);
      expect(state.processedCount).toBe(events.length);

      const round = JSON.parse(JSON.stringify(state)) as StreamSnapshotState;
      expect(round).toStrictEqual(state);
      expect(createStreamAggregatorFromState(round).snapshot()).toStrictEqual(direct);
    });
  }
});
