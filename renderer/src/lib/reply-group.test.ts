// renderer/src/lib/reply-group.test.ts
//
// 回复组分组规则（spec 2026-11-26-autonomous-leader-continuous-reply §7.1，
// 表格化纯函数）：
//   - agent 行（agent-* sender）→ 归入当前组（同一 agent）；没有当前组则开新组并记下 agent
//   - 回执行（isReceiptRow：带结构化标记）→ 归入当前组；没有当前组则单独成行（不自己开组）
//   - 其他行（用户消息 / 里程碑行 / 其他系统行 / 周期行）→ 结束当前组、各自成行
//   - 组内行保持原有先后次序
// 交接行（【待验收】/【需裁决】前缀 + handoff 标记，AL-R23）不是回执行：在分组
// 规则里属于「其他行」——打断当前组、各自成行（§7.5「它们是里程碑行，按 §7.1
// 的规则打断外框」）；顶层与否沿用 isLaneMilestoneRow 的既有口径（前缀命中即顶层）。
import { describe, it, expect, beforeEach } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { groupTimelineRows } from './reply-group';
import { isReceiptRow } from './receipt-meta';
import { isLaneMilestoneRow, isTopLevelMessage } from './locate-message';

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

/** 交接行（收尾交接系统行：handoff 标记——不是回执行，AL-R23） */
const handoff = (id: string, prefix: string): ImMessage =>
  makeMsg({
    id,
    sender: 'system',
    taskId: 't-1',
    body: `${prefix}任务链 t-1 ……`,
    contextJson: '{"kind":"handoff","taskId":"t-1","state":"submitted"}',
  });

beforeEach(() => {
  // locate-message 顶层 import store/组件链路——import 期安全桩（同 locate-message.test.ts）
  (globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api = {};
});

describe('groupTimelineRows（§7.1 表格）', () => {
  const a1 = agent('a1', 'agent-x');
  const r1 = receipt('r1');
  const u1 = user('u1');
  const m1 = milestone('m1');
  const a2 = agent('a2', 'agent-x');

  it('groupTimelineRows 表', () => {
    // agent 行 + 回执行 + agent 行 → 同一组（组内保原序）
    expect(groupTimelineRows([a1, r1, a2])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1, r1, a2] },
    ]);
    // 用户插话打断：前后 agent 行分属两组，插话单独成行
    expect(groupTimelineRows([a1, u1, a2])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
      { kind: 'row', message: u1 },
      { kind: 'group', sender: 'agent-x', messages: [a2] },
    ]);
    // 里程碑行打断：前后 agent 行分属两组
    expect(groupTimelineRows([a1, m1, a2])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
      { kind: 'row', message: m1 },
      { kind: 'group', sender: 'agent-x', messages: [a2] },
    ]);
    // 无当前组的回执行单独成行（不自己开组）
    expect(groupTimelineRows([r1])).toEqual([{ kind: 'row', message: r1 }]);
  });

  it('连续两条回执行（无当前组）：各自单独成行、不自己开组（L20 补格）', () => {
    // 首条开组会让第二条归入它——AL-R29 的「回执行不套外框」被绕开
    const r2 = receipt('r2');
    expect(groupTimelineRows([r1, r2])).toEqual([
      { kind: 'row', message: r1 },
      { kind: 'row', message: r2 },
    ]);
  });

  it('单条 agent 行：开新组（一组恰一行）——「孤立 agent 行不成组」的回归在此红（L20 补格）', () => {
    expect(groupTimelineRows([a1])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
    ]);
  });

  it('回执行后首条 agent 行开启新组（回执行在其前单独在场）', () => {
    expect(groupTimelineRows([r1, a1])).toEqual([
      { kind: 'row', message: r1 },
      { kind: 'group', sender: 'agent-x', messages: [a1] },
    ]);
  });

  it('同一 agent 的多行并组；不同 agent 的行不并组（§3「同一 agent 的连续消息行」）', () => {
    const a1b = agent('a1b', 'agent-x');
    const a3 = agent('a3', 'agent-y');
    expect(groupTimelineRows([a1, a1b])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1, a1b] },
    ]);
    expect(groupTimelineRows([a1, a3])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
      { kind: 'group', sender: 'agent-y', messages: [a3] },
    ]);
  });

  it('其他系统行（非回执行、非里程碑前缀）打断分组', () => {
    const sys = makeMsg({ id: 'sys-1', sender: 'system', body: '【配额受限自动续跑】任务 #t-1 因配额上限暂停。' });
    expect(groupTimelineRows([a1, sys, a2])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
      { kind: 'row', message: sys },
      { kind: 'group', sender: 'agent-x', messages: [a2] },
    ]);
  });

  it('空输入 → 空输出', () => {
    expect(groupTimelineRows([])).toEqual([]);
  });
});

describe('交接行（handoff 标记）的分组与顶层口径', () => {
  const a1 = agent('a1', 'agent-x');
  const a2 = agent('a2', 'agent-x');

  it('isReceiptRow(交接行) 为假（handoff 标记不是回执标记）', () => {
    expect(isReceiptRow(handoff('h1', '【待验收】'))).toBe(false);
    expect(isReceiptRow(handoff('h2', '【需裁决】'))).toBe(false);
  });

  it('groupTimelineRows([agent 行, 交接行, agent 行]) → 三段（交接行打断组、各自成行）', () => {
    const h1 = handoff('h1', '【待验收】');
    expect(groupTimelineRows([a1, h1, a2])).toEqual([
      { kind: 'group', sender: 'agent-x', messages: [a1] },
      { kind: 'row', message: h1 },
      { kind: 'group', sender: 'agent-x', messages: [a2] },
    ]);
  });

  it('交接行是顶层行（沿用 isLaneMilestoneRow 既有口径：前缀命中即顶层——本用例只锁这两个谓词；「渲染时带链入口」还要链的 dispatch 簿记行在 task store，不在本用例断言面）', () => {
    for (const prefix of ['【待验收】', '【需裁决】']) {
      const h = handoff('h1', prefix);
      expect(isLaneMilestoneRow(h)).toBe(true);
      expect(isTopLevelMessage(h, () => true)).toBe(true);
    }
  });
});
