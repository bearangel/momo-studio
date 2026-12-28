// electron/tests/storage/event-projection.test.ts
//
// thinking wire 截断（2026-10-14 会话切换延迟修复 P0-2）契约锁：
// 真机剖析 spring-mcp 39.5 万事件 / 10.4MB，thinking 全文 ≈ 4.8MB 全量跨 IPC
// 是切换延迟主因——历史加载路径对终态消息截断 thinking 至预算，展开经
// session:getMessageThinking 按需拉全量（renderer expandThinking 按 seq 归并）。
// 本文件锁投影规则本身；两端契约（截断版 → 聚合 → 展开 → 全量）由
// events-pruning.test.ts（electron 侧 round-trip）+ stream.store.test.ts
// （renderer 侧归并）分持。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  projectEventForWire,
  projectEventsForWire,
  truncateThinkingForWire,
  truncateToolResultsForWire,
  THINKING_WIRE_BUDGET,
  TOOL_RESULT_WIRE_BUDGET,
  THINKING_TRUNCATED_SEQ,
} from '../../src/main/storage/messages/event-projection';
import type { MessageEventRow } from '../../src/main/storage/messages/events-repo';

let seqCounter = 0;
function ev(
  eventType: MessageEventRow['eventType'],
  payload: Record<string, unknown>,
  messageId = 'm-1',
): MessageEventRow {
  return {
    id: `e${seqCounter++}`,
    messageId,
    seq: seqCounter,
    eventType,
    payload,
    createdAt: 1000 + seqCounter,
  };
}

describe('truncateThinkingForWire', () => {
  it('终态消息 thinking 超预算 → 截断至预算 + 末尾追加 marker（携全量字符数）', () => {
    const big = 'x'.repeat(THINKING_WIRE_BUDGET + 500);
    const events = [
      ev('thinking_delta', { delta: big }),
      ev('text_delta', { delta: '正文' }),
      ev('final', { status: 'done' }),
    ];
    const out = truncateThinkingForWire(events);
    const thinking = out.filter((e) => e.eventType === 'thinking_delta');
    expect(thinking).toHaveLength(1);
    expect((thinking[0]!.payload as { delta: string }).delta).toHaveLength(THINKING_WIRE_BUDGET);
    // 非 thinking 事件原样保留（保序）
    expect(out.map((e) => e.eventType)).toEqual(['thinking_delta', 'text_delta', 'final', 'thinking_truncated']);
    const marker = out[out.length - 1]!;
    expect(marker.eventType).toBe('thinking_truncated');
    expect(marker.seq).toBe(THINKING_TRUNCATED_SEQ);
    expect(marker.payload.fullChars).toBe(THINKING_WIRE_BUDGET + 500);
  });

  it('多个 thinking 游程：预算跨游程切分——首游程全保留，次游程切，后续丢弃', () => {
    const events = [
      ev('thinking_delta', { delta: 'a'.repeat(THINKING_WIRE_BUDGET - 10) }),
      ev('text_delta', { delta: '中间正文' }),
      ev('thinking_delta', { delta: 'b'.repeat(100) }),
      ev('thinking_delta', { delta: 'c'.repeat(50) }),
      ev('final', { status: 'done' }),
    ];
    const out = truncateThinkingForWire(events);
    const thinking = out.filter((e) => e.eventType === 'thinking_delta');
    expect(thinking).toHaveLength(2);
    expect((thinking[0]!.payload as { delta: string }).delta).toHaveLength(THINKING_WIRE_BUDGET - 10);
    expect((thinking[1]!.payload as { delta: string }).delta).toHaveLength(10); // 只剩 10 字符预算
    const marker = out[out.length - 1]!;
    expect(marker.payload.fullChars).toBe(THINKING_WIRE_BUDGET - 10 + 100 + 50);
  });

  it('终态但 thinking 未超预算 → 原样返回（零截断零 marker）', () => {
    const events = [
      ev('thinking_delta', { delta: '短思考' }),
      ev('final', { status: 'done' }),
    ];
    expect(truncateThinkingForWire(events)).toBe(events);
  });

  it('流式消息（无 final / status_change 终态）不截断——实时 thinking 不动', () => {
    const events = [
      ev('thinking_delta', { delta: 'x'.repeat(THINKING_WIRE_BUDGET * 3) }),
      ev('text_delta', { delta: '进行中' }),
    ];
    expect(truncateThinkingForWire(events)).toBe(events);
  });

  it('旧形状 final（无 status 字段）按终态判定（与聚合器 done 兜底同口径）', () => {
    const events = [
      ev('thinking_delta', { delta: 'y'.repeat(THINKING_WIRE_BUDGET + 1) }),
      ev('final', {}),
    ];
    const out = truncateThinkingForWire(events);
    expect(out[out.length - 1]!.eventType).toBe('thinking_truncated');
  });

  it('status_change=aborted 终态同样截断；status_change=streaming 不算终态', () => {
    const aborted = [ev('thinking_delta', { delta: 'z'.repeat(THINKING_WIRE_BUDGET + 1) }), ev('status_change', { status: 'aborted' })];
    expect(truncateThinkingForWire(aborted).at(-1)!.eventType).toBe('thinking_truncated');
    const live = [ev('thinking_delta', { delta: 'z'.repeat(THINKING_WIRE_BUDGET + 1) }), ev('status_change', { status: 'streaming' })];
    expect(truncateThinkingForWire(live)).toBe(live);
  });

  it('无 thinking 事件的终态消息 → 原样返回（快路径）', () => {
    const events = [ev('text_delta', { delta: '纯正文' }), ev('final', { status: 'done' })];
    expect(truncateThinkingForWire(events)).toBe(events);
  });

  it('恢复续流（final{done} 后 status_change{streaming}）：不截断 thinking、不截断工具结果、不加 marker', () => {
    const events = [
      ev('thinking_delta', { delta: 'x'.repeat(THINKING_WIRE_BUDGET + 100) }),
      ev('tool_call_result', { callId: 'c1', result: 'r'.repeat(TOOL_RESULT_WIRE_BUDGET + 100), success: true }),
      ev('final', { status: 'done' }),
      ev('status_change', { status: 'streaming' }),
      ev('text_delta', { delta: '续流正文' }),
    ];
    const thinkingOut = truncateThinkingForWire(events);
    expect(thinkingOut).toBe(events);
    expect(thinkingOut.some((e) => e.eventType === 'thinking_truncated')).toBe(false);
    expect(truncateToolResultsForWire(events)).toBe(events);
  });

  it('终态后翻回 streaming 又再终态（status_change{done}）：仍截断 thinking 与工具结果', () => {
    const events = [
      ev('thinking_delta', { delta: 'x'.repeat(THINKING_WIRE_BUDGET + 100) }),
      ev('tool_call_result', { callId: 'c1', result: 'r'.repeat(TOOL_RESULT_WIRE_BUDGET + 100), success: true }),
      ev('final', { status: 'done' }),
      ev('status_change', { status: 'streaming' }),
      ev('text_delta', { delta: '续流正文' }),
      ev('status_change', { status: 'done' }),
    ];
    const thinkingOut = truncateThinkingForWire(events);
    expect((thinkingOut[0]!.payload as { delta: string }).delta).toHaveLength(THINKING_WIRE_BUDGET);
    expect(thinkingOut.at(-1)!.eventType).toBe('thinking_truncated');
    const toolOut = truncateToolResultsForWire(events);
    expect(toolOut[1]!.payload.truncated).toBe(true);
    expect((toolOut[1]!.payload as { result: string }).result).toHaveLength(TOOL_RESULT_WIRE_BUDGET);
  });

  it('未知 final status 不覆盖之前状态（与聚合器收敛一致）', () => {
    const bigThinking = 'y'.repeat(THINKING_WIRE_BUDGET + 1);
    const streamingThenWeird = [
      ev('thinking_delta', { delta: bigThinking }),
      ev('status_change', { status: 'streaming' }),
      ev('final', { status: 'weird-status' }),
    ];
    expect(truncateThinkingForWire(streamingThenWeird)).toBe(streamingThenWeird);
    const doneThenWeird = [
      ev('thinking_delta', { delta: bigThinking }),
      ev('status_change', { status: 'done' }),
      ev('final', { status: 'weird-status' }),
    ];
    expect(truncateThinkingForWire(doneThenWeird).at(-1)!.eventType).toBe('thinking_truncated');
  });
});

describe('projectEventsForWire（I2 steer 剥离回归 + 与截断可组合）', () => {
  it('steer 事件剥离 context，其余透传（既有契约不回归）', () => {
    const steer = ev('steer', { body: 'b', context: { skills: [], files: [] } });
    const text = ev('text_delta', { delta: 'x' });
    const out = projectEventsForWire([steer, text]);
    expect(out[0]!.payload).toEqual({ body: 'b' });
    expect(out[1]).toBe(text);
  });

  it('projectEventForWire 非 steer 零拷贝透传', () => {
    const e = ev('thinking_delta', { delta: 'd' });
    expect(projectEventForWire(e)).toBe(e);
  });

  it('截断可组合在投影之后（events-pruning 调用序契约）', () => {
    const events = [
      ev('steer', { body: 'b', context: { skills: [], files: [] } }),
      ev('thinking_delta', { delta: 'k'.repeat(THINKING_WIRE_BUDGET + 5) }),
      ev('final', { status: 'done' }),
    ];
    const out = truncateThinkingForWire(projectEventsForWire(events));
    expect(out[0]!.payload).not.toHaveProperty('context');
    expect(out.at(-1)!.eventType).toBe('thinking_truncated');
  });

  // 验收缺陷 D3（2026-12-27，步 1 回归）：direct_body 只为远端通道服务（主节点经
  // session.events 复制时靠它取行正文与序号位置），不得进本机渲染层——聚合器对它
  // 没有分支，推过去只会给 owner / system 行建出一个永远「处理中」的空流。
  it('direct_body 不进本机渲染层出口：同批剔除，其余事件保序、原引用透传；整批都是它 → 空数组', () => {
    const directOwner = ev('direct_body', { body: '任务书正文' });
    const text = ev('text_delta', { delta: 'x' });
    const directSystem = ev('direct_body', { body: '系统卡正文' });
    const steer = ev('steer', { body: 'b', context: { skills: [], files: [] } });
    const input = [directOwner, text, directSystem, steer];
    const out = projectEventsForWire(input);
    expect(out.map((e) => e.eventType)).toEqual(['text_delta', 'steer']);
    expect(out[0]).toBe(text); // 原引用（零拷贝）
    expect(out[1]!.payload).toEqual({ body: 'b' }); // steer 剥离 context 照旧
    expect(projectEventsForWire([directOwner])).toEqual([]);
    // 投影不动输入（onFlush 的 pending 行与 repo 查询行共用本函数；落库行照旧）
    expect(input.map((e) => e.eventType)).toEqual(['direct_body', 'text_delta', 'direct_body', 'steer']);
    expect(directOwner.payload).toEqual({ body: '任务书正文' });
  });
});

// ── 整分支终审修复波 S7：单行旁路的机械护栏 ──
// direct_body 的剔除只在批量的 projectEventsForWire 里（验收缺陷 D3）。单行的 projectEventForWire
// 不做批级剔除——任何 renderer 出口若逐行拿它拼一个新出口，direct_body 就会漏回去（任务书 /
// 发起方插话成了空气泡 +「处理中」）。这把锁数生产代码里的调用形态：恰 1 处，且就是批内那一行。
// 注释里出现的名字不算（先去注释再数）；声明（function 名(）不算调用。
describe('projectEventForWire 的生产调用点（源码读取型）', () => {
  const SRC_ROOT = path.resolve(__dirname, '../../src');

  /** 目录下全部 .ts（不含 .d.ts——那是给 renderer 的类型引用） */
  function walk(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.isFile() && full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
    }
    return out;
  }

  /**
   * 去注释并保留字符位置（换行保留、注释字符换空格）：只在 code 态里认 `//` 与 `/* *\/`，
   * 跳过引号 / 模板串里的同形字符——注释里提到名字不算，而字符串里的 `//`（如 URL）不能把
   * 同一行后面的真调用一起吞掉。
   */
  function stripComments(src: string): string {
    let out = '';
    let mode: 'code' | 'line' | 'block' | 'quote' = 'code';
    let quote = '';
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i]!;
      const next = src[i + 1];
      if (mode === 'code') {
        if (ch === '/' && next === '/') { mode = 'line'; out += '  '; i += 1; continue; }
        if (ch === '/' && next === '*') { mode = 'block'; out += '  '; i += 1; continue; }
        if (ch === "'" || ch === '"' || ch === '`') { mode = 'quote'; quote = ch; }
        out += ch;
        continue;
      }
      if (mode === 'line') {
        if (ch === '\n') { mode = 'code'; out += '\n'; } else out += ' ';
        continue;
      }
      if (mode === 'block') {
        if (ch === '*' && next === '/') { mode = 'code'; out += '  '; i += 1; continue; }
        out += ch === '\n' ? '\n' : ' ';
        continue;
      }
      // 引号串：转义原样跳过，遇到同种引号结束
      if (ch === '\\' && next !== undefined) { out += ch + next; i += 1; continue; }
      if (ch === quote) mode = 'code';
      out += ch;
    }
    return out;
  }

  /** 生产代码里的调用点：名字后紧跟 `(`、前一字符不是标识符 / `$` / `.`（成员访问不算），声明不算 */
  function callSites(): Array<{ file: string; line: string }> {
    const hits: Array<{ file: string; line: string }> = [];
    for (const file of walk(SRC_ROOT)) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      for (const m of code.matchAll(/(?<![\w$.])projectEventForWire\s*\(/g)) {
        const before = code.slice(Math.max(0, m.index - 9), m.index);
        if (/\bfunction\s*$/.test(before)) continue;
        const lineStart = code.lastIndexOf('\n', m.index - 1) + 1;
        const lineEnd = code.indexOf('\n', m.index);
        hits.push({ file: path.relative(SRC_ROOT, file), line: code.slice(lineStart, lineEnd).trim() });
      }
    }
    return hits;
  }

  it('electron/src 下恰 1 处——projectEventsForWire 批内那一行；声明与注释不计', () => {
    const hits = callSites();
    expect(hits).toEqual([{ file: 'main/storage/messages/event-projection.ts', line: 'out.push(projectEventForWire(ev));' }]);
  });

  it('扫描面有效：electron/src 下确有 .ts 源文件、且投影模块自身在扫描面内（不是空集合恒绿）', () => {
    const files = walk(SRC_ROOT).map((f) => path.relative(SRC_ROOT, f));
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain('main/storage/messages/event-projection.ts');
  });
});

// === tool_call_result wire 截断（第二刀）契约锁 ===
describe('truncateToolResultsForWire', () => {
  it('终态消息超预算结果 → 截至预算 + payload 内嵌 truncated/fullLength（无 marker 事件）', () => {
    const big = 'r'.repeat(TOOL_RESULT_WIRE_BUDGET + 300);
    const events = [
      ev('tool_call_start', { callId: 'c1', toolName: 'bash', args: {} }),
      ev('tool_call_result', { callId: 'c1', result: big, success: true }),
      ev('final', { status: 'done' }),
    ];
    const out = truncateToolResultsForWire(events);
    expect(out).toHaveLength(3); // 无追加事件
    const res = out[1]!;
    expect((res.payload as { result: string }).result).toHaveLength(TOOL_RESULT_WIRE_BUDGET);
    expect(res.payload.truncated).toBe(true);
    expect(res.payload.fullLength).toBe(TOOL_RESULT_WIRE_BUDGET + 300);
    // 兄弟字段保留
    expect(res.payload.success).toBe(true);
    expect(res.payload.callId).toBe('c1');
    // 其余事件原引用透传
    expect(out[0]).toBe(events[0]);
    expect(out[2]).toBe(events[2]);
  });

  it('多条超预算结果各自独立截断；短结果与无 result 事件不动', () => {
    const events = [
      ev('tool_call_result', { callId: 'a', result: 'x'.repeat(TOOL_RESULT_WIRE_BUDGET + 1) }),
      ev('tool_call_result', { callId: 'b', result: 'short' }),
      ev('tool_call_result', { callId: 'c', subStatus: 'completed' }), // dispatch 回执：无 result 字符串
      ev('tool_call_result', { callId: 'd', result: 'y'.repeat(TOOL_RESULT_WIRE_BUDGET + 2) }),
      ev('final', { status: 'done' }),
    ];
    const out = truncateToolResultsForWire(events);
    expect(out[0]!.payload.truncated).toBe(true);
    expect(out[1]).toBe(events[1]);
    expect(out[2]).toBe(events[2]);
    expect(out[3]!.payload.truncated).toBe(true);
    expect((out[3]!.payload as { result: string }).result).toHaveLength(TOOL_RESULT_WIRE_BUDGET);
  });

  it('全部未超预算 / 流式消息 → 原引用返回（零拷贝快路径）', () => {
    const done = [ev('tool_call_result', { callId: 'a', result: 'ok' }), ev('final', { status: 'done' })];
    expect(truncateToolResultsForWire(done)).toBe(done);
    const live = [ev('tool_call_result', { callId: 'a', result: 'z'.repeat(TOOL_RESULT_WIRE_BUDGET * 3) })];
    expect(truncateToolResultsForWire(live)).toBe(live);
  });

  it('恢复续流（final{done} 后 status_change{streaming}）：工具结果不截断', () => {
    const events = [
      ev('tool_call_result', { callId: 'a', result: 'r'.repeat(TOOL_RESULT_WIRE_BUDGET + 100), success: true }),
      ev('final', { status: 'done' }),
      ev('status_change', { status: 'streaming' }),
      ev('text_delta', { delta: '续流正文' }),
    ];
    expect(truncateToolResultsForWire(events)).toBe(events);
  });

  it('未知 final status 不覆盖之前状态：streaming 后不截断、done 后截断', () => {
    const bigResult = 'r'.repeat(TOOL_RESULT_WIRE_BUDGET + 1);
    const streamingThenWeird = [
      ev('tool_call_result', { callId: 'a', result: bigResult }),
      ev('status_change', { status: 'streaming' }),
      ev('final', { status: 'weird-status' }),
    ];
    expect(truncateToolResultsForWire(streamingThenWeird)).toBe(streamingThenWeird);
    const doneThenWeird = [
      ev('tool_call_result', { callId: 'a', result: bigResult }),
      ev('status_change', { status: 'done' }),
      ev('final', { status: 'weird-status' }),
    ];
    expect(truncateToolResultsForWire(doneThenWeird)[0]!.payload.truncated).toBe(true);
  });
});
