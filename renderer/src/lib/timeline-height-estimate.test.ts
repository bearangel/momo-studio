// renderer/src/lib/timeline-height-estimate.test.ts
//
// 时间线行高估算回归锁（2026-12-25「底部弹跳」修复）。
//
// 背景：Virtuoso 对未测量行只用末行实测高做估算，行高方差大时 scrollHeight 被
// 严重低估 → 向上滚动时每批测量跳涨数千 px → 向上补偿把 scrollTop 拉回底部
// （果冻/底部弹跳）。修法是给 Virtuoso 传 heightEstimates；本文件锁估算函数的
// 数值精度（对齐 2026-12-25 隔离夹具 2500 行的真机实测：owner 103 / 单行 agent
// 组 741 / 巨型折叠行 ~5700）。
//
// 说明：jsdom 量不了布局——这里的期望值来自真实 Electron 窗口（scroller
// clientWidth=804）的 offsetHeight 实测；未知消息类型只锁「非负有限数」。
import { describe, it, expect } from 'vitest';
import type { ImMessage, MessageEventRow } from '../ipc/types';
import { aggregateEvents } from './stream-aggregator';
import { flattenTimeline } from './timeline-items';
import type { FlatRow } from './timeline-items';
import { __resetSegmentFoldForTest, expandSegmentFold } from './segment-fold';
import {
  estimateMarkdownHeight,
  estimateTextWidth,
  estimateTimelineHeights,
  type HeightEstimateStream,
} from './timeline-height-estimate';

const VIEWPORT_W = 804;

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'sess-1',
    sender: 'owner',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 1,
    updatedAt: 1,
    rowId: 1,
    ...overrides,
  };
}

/** 单条消息 → 独立行 FlatRow */
function singleRow(message: ImMessage): FlatRow[] {
  return flattenTimeline([{ kind: 'row', message }]);
}

/** 一组连续 agent 消息 → 组行 FlatRow[]（groupTimelineRows 的组形态） */
function groupRows(messages: ImMessage[]): FlatRow[] {
  return flattenTimeline([{ kind: 'group', sender: messages[0]?.sender ?? 'perf-agent', messages }]);
}

function ev(messageId: string, seq: number, eventType: MessageEventRow['eventType'], payload: Record<string, unknown>): MessageEventRow {
  return { id: `ev-${messageId}-${seq}`, messageId, seq, eventType, payload, createdAt: 1 };
}

// ── 与 electron/scripts/perf-seed.mjs 同源的夹具文案（实测对齐用）────────────
const OWNER_BODY_1 =
  '第 1 条用户消息：请继续推进标书第 1 章的内容，注意术语与前面章节保持一致，引用的参数表要核对最新版本。完成后给出变更摘要，便于评审。引用的参数表要核对最新版本。完成后给出变更摘要，便于评审。';
const THINK_BASE =
  '正在分析当前模块的输入输出与依赖关系，核对上一轮工具结果的一致性，并规划下一步需要读取的文件范围与验证方式，避免遗漏关键路径。';
const TEXT_BASE =
  '本段正文汇报阶段性进展。**已完成**：\n- 模块 A 的接口对齐与冒烟验证\n- 用例补齐，回归全绿\n\n**进行中**：\n- 集成联调与边界补测\n\n**风险**：外部依赖版本约束待确认，已列入跟踪清单，后续按计划推进并同步。';
const RESULT_BASE =
  '命令执行完成，退出码 0。输出摘要：构建产物 12 个文件，无错误无警告；类型检查通过；测试 48 项全绿，耗时 1.8s。下一步将继续核对覆盖率与产物体积。';

function thinkingText(i: number): string {
  const prefix = `思考段 #${i + 1}：`;
  return prefix + THINK_BASE.repeat(3).slice(0, 120 - prefix.length);
}
function textDeltaText(i: number): string {
  const prefix = `第 ${i + 1} 段正文。`;
  return prefix + TEXT_BASE.repeat(2).slice(0, 200 - prefix.length);
}
function toolResultText(i: number): string {
  return `#${i + 1} ` + RESULT_BASE.repeat(2).slice(0, 200 - String(i + 1).length - 3);
}

/** 夹具普通 agent 消息的 8 事件（同 perf-seed.smallAgentEvents） */
function smallAgentEvents(messageId: string, i: number): MessageEventRow[] {
  return [
    ev(messageId, 0, 'segment_boundary', {}),
    ev(messageId, 1, 'thinking_delta', { delta: thinkingText(i) }),
    ev(messageId, 2, 'tool_call_start', { callId: `call-small-${i}`, toolName: 'bash', args: { command: `npm test --silent # ${i}` } }),
    ev(messageId, 3, 'tool_call_result', { callId: `call-small-${i}`, result: toolResultText(i), success: true }),
    ev(messageId, 4, 'segment_boundary', {}),
    ev(messageId, 5, 'text_delta', { delta: textDeltaText(i) }),
    ev(messageId, 6, 'text_delta', { delta: textDeltaText(i + 1000) }),
    ev(messageId, 7, 'final', { status: 'done' }),
  ];
}

function streamFor(messageId: string, events: MessageEventRow[]): Map<string, HeightEstimateStream> {
  const agg = aggregateEvents(events);
  return new Map([[messageId, agg]]);
}

describe('estimateTextWidth / estimateMarkdownHeight', () => {
  it('CJK 全角按 1em 计宽，ASCII 更窄', () => {
    expect(estimateTextWidth('中文')).toBe(28);
    expect(estimateTextWidth('ab')).toBeLessThan(20);
    expect(estimateTextWidth('')).toBe(0);
  });

  it('空文本 / 纯空白 → 0', () => {
    expect(estimateMarkdownHeight('', 500)).toBe(0);
    expect(estimateMarkdownHeight('   \n\n ', 500)).toBe(0);
  });

  it('夹具 owner 正文在气泡宽度 516 下 → 60px（真机实测 md-body 60）', () => {
    expect(estimateMarkdownHeight(OWNER_BODY_1, 516)).toBe(60);
  });

  it('夹具 agent 文本在 669px 宽下 ≈ 602px（真机实测 602，容差 ±12）', () => {
    const text = textDeltaText(0) + textDeltaText(1000);
    const h = estimateMarkdownHeight(text, 669);
    expect(h).toBeGreaterThan(590);
    expect(h).toBeLessThan(614);
  });

  it('列表块带 4/8 上下外边距；多行列表按 24px/行', () => {
    // 两个单行列表项合成一个 ul：2×24 + 4 + 8 = 60
    expect(estimateMarkdownHeight('- 第一项\n- 第二项', 500)).toBe(60);
  });

  it('围栏代码块：语言标签行 29 + pre(22 + 20px/行) + 边框 2 + 上下外边距 8/8', () => {
    const md = '```ts\nconst a = 1;\nconst b = 2;\n```';
    // 2 + 29 + 22 + 2×20 + 8 + 8 = 109
    expect(estimateMarkdownHeight(md, 500)).toBe(109);
    // 无语言标签不出现标签行
    const noLang = '```\nconst a = 1;\n```';
    expect(estimateMarkdownHeight(noLang, 500)).toBe(2 + 22 + 20 + 16);
  });

  it('混合 markdown（有序列表 + 无序列表 + bash 围栏代码块 + 引用 + 段落）：669px 下 ≈ 260px（真机实测 260，容差 ±6）', () => {
    const md =
      '1. **阶段性汇报**：\n\n已完成以下改动：\n- 修改了文件 A 的接口\n- 补齐自动化用例\n- 更新了文档\n\n```bash\nnpm test -- --run\n```\n\n> 注意：后续仍需确认兼容性。\n\n风险点：外部依赖版本约束待确认，已列入跟踪清单。';
    const h = estimateMarkdownHeight(md, 669);
    expect(h).toBeGreaterThan(254);
    expect(h).toBeLessThan(266);
  });

  it('宽度越窄折行越多、估算只增不减', () => {
    const long = '这不是一个很短的段落，用来验证不同宽度下的折行估算行为。'.repeat(3);
    const wide = estimateMarkdownHeight(long, 600);
    const narrow = estimateMarkdownHeight(long, 200);
    expect(narrow).toBeGreaterThan(wide);
  });
});

describe('estimateFlatRowHeight（对齐 2026-12-25 隔离夹具真机实测）', () => {
  it('owner 独立行：宽 804 下 → 103px（实测 103）', () => {
    const msg = makeMsg({ id: 'owner-1', sender: 'owner', body: OWNER_BODY_1 });
    const [h] = estimateTimelineHeights(singleRow(msg), { streams: new Map(), viewportWidth: VIEWPORT_W });
    expect(h).toBe(103);
  });

  it('单行 agent 回复组（thinking + tool + text）：宽 804 下 ≈ 741px（实测 741，容差 ±12）', () => {
    const msg = makeMsg({ id: 'agent-1', sender: 'perf-agent', body: '已按第 2 条要求推进：' });
    const streams = streamFor(msg.id, smallAgentEvents(msg.id, 0));
    const [h] = estimateTimelineHeights(groupRows([msg]), { streams, viewportWidth: VIEWPORT_W });
    expect(h).toBeGreaterThan(729);
    expect(h).toBeLessThan(753);
  });

  it('组首 / 中 / 末行的组框差异：首行有头部、末行有状态行、中间无边框内距', () => {
    const msgs = [
      makeMsg({ id: 'a1', sender: 'perf-agent', body: '第一行正文。' }),
      makeMsg({ id: 'a2', sender: 'perf-agent', body: '第二行正文。' }),
      makeMsg({ id: 'a3', sender: 'perf-agent', body: '第三行正文。' }),
    ];
    const rows = groupRows(msgs);
    const [first, middle, last] = estimateTimelineHeights(rows, { streams: new Map(), viewportWidth: VIEWPORT_W });
    // 中间行没有头像列之外的外边距 / 头部 / 状态行；首行 > 中间行、末行 > 中间行
    expect(first).toBeGreaterThan(middle ?? 0);
    expect(last).toBeGreaterThan(middle ?? 0);
    // 首行与末行都含组框 + 内容，差值只来自「头部 16+2+pt 差」与「状态行 27」
    expect(first).not.toBe(last);
  });

  it('空 agent 行：整组全空 → 0；组内有其它内容时只保留 chrome', () => {
    const blank = makeMsg({ id: 'b1', sender: 'perf-agent', body: '' });
    const [h0] = estimateTimelineHeights(groupRows([blank]), { streams: new Map(), viewportWidth: VIEWPORT_W });
    expect(h0).toBe(0);

    const withBody = makeMsg({ id: 'b2', sender: 'perf-agent', body: '有内容' });
    const [, h2] = estimateTimelineHeights(groupRows([blank, withBody]), { streams: new Map(), viewportWidth: VIEWPORT_W });
    expect(h2).toBeGreaterThan(0);
  });

  it('远端思考占位行（只有占位段、正文为空）不算空白行：按占位思考条 + 状态行估算（前置小项 D）', () => {
    // 门控与 AgentReplyGroup / MessageBubble 的 hasStreamContent 同口径——
    // hasThinkingPlaceholder 并入后，只有占位、正文为空的远端回合行仍走流渲染
    //（ThinkingSection 占位行），估算不得把它当空白行算成 0 / 纯空气泡。
    // 事件形状：mirror thinking（载荷 { mirror: true }）+ final done——聚合产物
    // hasThinkingPlaceholder = true、segments = [thinking 占位]。
    const id = 'ph-1';
    const events = [
      ev(id, 0, 'segment_boundary', {}),
      ev(id, 1, 'thinking', { mirror: true }),
      ev(id, 2, 'final', { status: 'done' }),
    ];
    const msg = makeMsg({ id, sender: 'perf-agent', body: '' });
    const streams = streamFor(id, events);
    // 自证聚合产物：占位段在场、thinking 平铺正文为空
    const agg = streams.get(id);
    expect(agg?.hasThinkingPlaceholder).toBe(true);
    expect(agg?.thinking).toBe('');

    // 回复组行（单行组，常量推导而非夹具实测）：组框 chrome 44 + 占位思考条 24 + 状态行 27，
    // 相邻外边距折叠只计一次（思考条 mb 8 与状态行 mt 8 取 max）→ 44 + 24 + 8 + 27 = 103
    const [groupH] = estimateTimelineHeights(groupRows([msg]), { streams, viewportWidth: VIEWPORT_W });
    expect(groupH).toBe(103);

    // 独立行（同名分支）：名字行 + 气泡 chrome + 占位思考条 + 状态行
    const [standaloneH] = estimateTimelineHeights(singleRow(msg), { streams, viewportWidth: VIEWPORT_W });
    expect(standaloneH).toBe(103);
  });

  it('系统事件卡 / 回执行 / 里程碑行：返回合理正数', () => {
    const sys = makeMsg({
      id: 'sys-1',
      sender: 'system',
      body: '【dispatch 回执自动送达】任务链 T-abc（第 1 轮）已完成（工具调用 3 次）。',
    });
    const receipt = makeMsg({
      id: 'rc-1',
      sender: 'system',
      body: '【dispatch 回执自动送达】任务链 T-abc（第 1 轮）已完成（工具调用 3 次）。',
      contextJson: JSON.stringify({ kind: 'receipt', taskId: 'T-abc', round: 1, status: 'completed' }),
    });
    const heights = estimateTimelineHeights([...singleRow(sys), ...singleRow(receipt)], {
      streams: new Map(),
      viewportWidth: VIEWPORT_W,
    });
    expect(heights[0]).toBeGreaterThan(0);
    expect(heights[1]).toBeGreaterThan(0);
  });
});

describe('巨型回复折叠行的估算', () => {
  it('折叠态只按尾部 FOLD_TAIL 段估算，展开态估得更高', () => {
    const id = 'giant-1';
    // 260 个段落（超过 FOLD_THRESHOLD=150）——用短文本段避免测试依赖具体排版
    const events: MessageEventRow[] = [];
    let seq = 0;
    for (let i = 0; i < 260; i += 1) {
      events.push(ev(id, seq++, 'segment_boundary', {}));
      events.push(ev(id, seq++, 'thinking_delta', { delta: `思考 ${i}` }));
      events.push(ev(id, seq++, 'tool_call_start', { callId: `c-${i}`, toolName: 'bash', args: { command: 'echo x' } }));
      events.push(ev(id, seq++, 'tool_call_result', { callId: `c-${i}`, result: 'ok', success: true }));
    }
    events.push(ev(id, seq++, 'final', { status: 'done' }));
    const msg = makeMsg({ id, sender: 'perf-agent', body: '巨型回复' });
    const streams = streamFor(id, events);
    const rows = groupRows([msg]);

    __resetSegmentFoldForTest();
    const folded = estimateTimelineHeights(rows, { streams, viewportWidth: VIEWPORT_W })[0] ?? 0;
    // 260 组（thinking + tool）→ 520 渲染段 → 折叠后只估算尾部 100 段 + 折叠条
    expect(folded).toBeGreaterThan(100 * 24);
    expect(folded).toBeLessThan(100 * 60);

    expandSegmentFold(id);
    const expanded = estimateTimelineHeights(rows, { streams, viewportWidth: VIEWPORT_W })[0] ?? 0;
    expect(expanded).toBeGreaterThan(folded * 2);
    __resetSegmentFoldForTest();
  });
});

describe('estimateTimelineHeights 契约', () => {
  it('与输入等长、同序，全部为非负有限数（零宽 / 畸形输入也不抛）', () => {
    const rows = groupRows([
      makeMsg({ id: 'c1', sender: 'perf-agent', body: '第一段' }),
      makeMsg({ id: 'c2', sender: 'perf-agent', body: '' }),
    ]);
    for (const width of [0, -10, 1, 804, 5000]) {
      const hs = estimateTimelineHeights(rows, { streams: new Map(), viewportWidth: width });
      expect(hs).toHaveLength(rows.length);
      for (const h of hs) {
        expect(Number.isFinite(h)).toBe(true);
        expect(h).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
