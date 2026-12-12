// renderer/src/lib/timeline-items.test.ts
//
// 时间线展平数据模型的等价锁（spec 2026-12-13-timeline-virtualization §2.1
// 「行级展平虚拟化」关键决策——组级整块 item 是反目标）：
//   ① 展平零丢失零重排——flattenTimeline(groupTimelineRows(rows)) 的
//      message 序列与 rows 逐行相等（引用级：展平只重组，不碰消息本体）
//   ② 每组 index / total / messages 自洽——index 连续 0..total-1、
//      total = 组行数、messages 即组原数组（引用共享，不复制）
//   ③ 独立行（用户 / 里程碑 / 单行回执行 / 周期行）group === null
//   ④ flatIndexOf 正反查——命中给 flat 索引、miss 返回 -1
// 夹具覆盖全形态：用户行 / 连续 agent 组（含回执行并入）/ 不同 agent 换组 /
// 里程碑打断 / 单行回执行 / 周期行（构造惯例沿用 reply-group.test.ts）。
import { describe, it, expect } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { groupTimelineRows, type TimelineItem } from './reply-group';
import { flattenTimeline, flatIndexOf, type FlatRow } from './timeline-items';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'system', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: 'ws-1', taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, rowId: 1, ...overrides,
  };
}

/** 回执行的结构化标记（与主进程 buildReceiptMeta 同一键序） */
const meta = (taskId: string, round: number): string =>
  JSON.stringify({ kind: 'receipt', taskId, round, status: 'completed' });

/** agent 回应行（agent-* sender） */
const agent = (id: string, sender: string, body = `${id} 的回应`): ImMessage =>
  makeMsg({ id, sender, body });

/** 回执行（带结构化标记——分组规则里归入当前组） */
const receipt = (id: string): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    taskId: 't-1',
    body: '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成。',
    contextJson: meta('t-1', 1),
  });

/** 用户插话行（打断分组） */
const user = (id: string): ImMessage => makeMsg({ id, sender: 'owner', body: '用户插话' });

/** 里程碑行（打断分组） */
const milestone = (id: string): ImMessage =>
  makeMsg({ id, sender: 'system', taskId: 't-1', body: '【需裁决】任务链 t-1（第 1 轮）：样式取舍' });

/** 周期锚点行（cycle_anchor：system 会话级顶层行，taskId 恒 null——cycle-rows.ts 契约） */
const cycleAnchor = (id: string): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    eventType: 'cycle_anchor',
    body: JSON.stringify({ cycleNo: 1, taskIds: ['t-1'], status: 'open' }),
  });

/** 周期汇总行（cycle_summary：同上，会话级） */
const cycleSummary = (id: string): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    eventType: 'cycle_summary',
    body: JSON.stringify({ cycleNo: 1, variant: 'normal', verdicts: [], conclusion: '周期 1 已闭合' }),
  });

describe('flattenTimeline 等价锁（全形态夹具）', () => {
  const u1 = user('u1');
  const a1 = agent('a1', 'agent-x');
  const r1 = receipt('r1');
  const a2 = agent('a2', 'agent-x');
  const a3 = agent('a3', 'agent-y');
  const r2 = receipt('r2');
  const m1 = milestone('m1');
  const a4 = agent('a4', 'agent-x');
  const u2 = user('u2');
  const r3 = receipt('r3');
  const c1 = cycleAnchor('c1');
  const c2 = cycleSummary('c2');
  // 全形态夹具（时间序）：用户行开场 → agent-x 组（回执行并入）→ agent-y
  // 换组（回执行并入）→ 里程碑打断 → agent-x 新组 → 用户行打断 → 单行
  // 回执行（无当前组，不自己开组）→ 周期锚点行 / 周期汇总行
  const rows: ImMessage[] = [u1, a1, r1, a2, a3, r2, m1, a4, u2, r3, c1, c2];
  const grouped: TimelineItem[] = groupTimelineRows(rows);
  const flat: FlatRow[] = flattenTimeline(grouped);

  it('① 展平零丢失零重排：message 序列与输入 rows 逐行引用相等', () => {
    expect(flat.length).toBe(rows.length);
    flat.forEach((row, i) => {
      expect(row.message).toBe(rows[i]);
    });
  });

  it('② 每组 index/total/messages 自洽（lockstep 重建：与分组结果逐行对走）', () => {
    let fi = 0;
    for (const item of grouped) {
      if (item.kind === 'row') {
        // ③ 独立行在此一并锁：group === null、message 即该行
        const row = flat[fi]!;
        expect(row.group).toBeNull();
        expect(row.message).toBe(item.message);
        fi += 1;
        continue;
      }
      for (const [i, groupMsg] of item.messages.entries()) {
        const row = flat[fi]!;
        // index 连续 0..total-1、total = 组行数、sender 与组一致
        expect(row.group?.index).toBe(i);
        expect(row.group?.total).toBe(item.messages.length);
        expect(row.group?.sender).toBe(item.sender);
        // messages 即组原数组——引用共享不复制（组内每行同一引用，
        // 组态聚合与 §7.7 空组抑制按它算，P1 派生缓存按引用命中）
        expect(row.group?.messages).toBe(item.messages);
        // 组内第 i 行恰好是 messages[i]（组内保原序）
        expect(row.message).toBe(groupMsg);
        fi += 1;
      }
    }
    // lockstep 恰好走完全部 flat 行（无多余 / 无遗漏）——上面的 [fi]! 以此为不变量
    expect(fi).toBe(flat.length);
  });

  it('③ 独立行 group === null：用户 / 里程碑 / 单行回执行 / 周期行点名', () => {
    const standaloneIds = new Set([u1.id, m1.id, u2.id, r3.id, c1.id, c2.id]);
    for (const row of flat) {
      if (standaloneIds.has(row.message.id)) {
        expect(row.group).toBeNull();
      } else {
        expect(row.group).not.toBeNull();
      }
    }
  });

  it('③+② 点名快照：Task 5/6/7 消费的 flat 行形状（组行区间 / 独立行 null）', () => {
    // 组首行（index 0）、组中行（回执行并入，index 1）、组末行
    expect(flat[1]).toEqual({
      message: a1,
      group: { sender: 'agent-x', index: 0, total: 3, messages: [a1, r1, a2] },
    });
    expect(flat[2]).toEqual({
      message: r1,
      group: { sender: 'agent-x', index: 1, total: 3, messages: [a1, r1, a2] },
    });
    expect(flat[3]).toEqual({
      message: a2,
      group: { sender: 'agent-x', index: 2, total: 3, messages: [a1, r1, a2] },
    });
    // 换组后的 agent-y 组首行
    expect(flat[4]).toEqual({
      message: a3,
      group: { sender: 'agent-y', index: 0, total: 2, messages: [a3, r2] },
    });
    // 里程碑 / 单行回执行 / 周期行：独立
    expect(flat[6]).toEqual({ message: m1, group: null });
    expect(flat[9]).toEqual({ message: r3, group: null });
    expect(flat[10]).toEqual({ message: c1, group: null });
    expect(flat[11]).toEqual({ message: c2, group: null });
  });

  it('④ flatIndexOf 正查：夹具每条消息的 id 命中其 flat 索引', () => {
    rows.forEach((msg, i) => {
      expect(flatIndexOf(flat, msg.id)).toBe(i);
    });
  });

  it('④ flatIndexOf 反查：不在的 id 返回 -1（含空表）', () => {
    expect(flatIndexOf(flat, 'no-such-id')).toBe(-1);
    expect(flatIndexOf([], 'no-such-id')).toBe(-1);
  });
});

describe('flattenTimeline 边界', () => {
  it('空输入 → 空输出', () => {
    expect(flattenTimeline([])).toEqual([]);
  });

  it('纯独立行输入：每行 group=null、次序不变', () => {
    const rows = [user('u1'), milestone('m1'), receipt('r1'), cycleAnchor('c1')];
    const flat = flattenTimeline(groupTimelineRows(rows));
    expect(flat.length).toBe(rows.length);
    flat.forEach((row, i) => {
      expect(row.message).toBe(rows[i]);
      expect(row.group).toBeNull();
    });
  });

  it('单组单行（孤立 agent 行成组）：index=0 / total=1、messages 即该行数组', () => {
    const a1 = agent('a1', 'agent-x');
    const flat = flattenTimeline(groupTimelineRows([a1]));
    expect(flat).toEqual([
      { message: a1, group: { sender: 'agent-x', index: 0, total: 1, messages: [a1] } },
    ]);
  });
});
