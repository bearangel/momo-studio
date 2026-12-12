// renderer/src/lib/cycle-rows.test.ts
//
// 周期行解析契约（C3 T1）：锚点/汇总 body JSON 载荷与消息行判定。
// 载荷形状对齐 electron 侧 cycle-state.ts / cycle-summary.ts 写入契约
// （renderer 独立防御性解析——主进程写入是另一进程，坏形状按 null 降级）。
import { describe, it, expect } from 'vitest';
import type { ImMessage } from '../ipc/types';
import {
  isCycleAnchorRow,
  isCycleSummaryRow,
  parseCycleAnchorBody,
  parseCycleSummaryBody,
  buildCycleIndex,
  buildChainCycleNoMap,
  hasCycleAnchors,
  hasOpenCycle,
} from './cycle-rows';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-c',
    sender: 'system',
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
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

describe('parseCycleAnchorBody', () => {
  it('合法载荷 → 解析出 cycleNo/taskIds/status', () => {
    const body = parseCycleAnchorBody(JSON.stringify({ cycleNo: 3, taskIds: ['T-a', 'T-b'], status: 'open' }));
    expect(body).toEqual({ cycleNo: 3, taskIds: ['T-a', 'T-b'], status: 'open' });
  });

  it('缺 taskIds → 容错空集（对齐写入端 parseAnchorBody）；非法枚举 / 非 JSON / 非数字 cycleNo → null', () => {
    expect(parseCycleAnchorBody(JSON.stringify({ cycleNo: 1, status: 'open' }))).toEqual({
      cycleNo: 1,
      taskIds: [],
      status: 'open',
    });
    expect(parseCycleAnchorBody(JSON.stringify({ cycleNo: 1, taskIds: [], status: 'half' }))).toBeNull();
    expect(parseCycleAnchorBody('not-json')).toBeNull();
    expect(parseCycleAnchorBody(JSON.stringify({ cycleNo: 'x', taskIds: [], status: 'open' }))).toBeNull();
  });

  it('taskIds 混入非字符串条目 → 过滤保留字符串（主进程写入侧同法）', () => {
    const body = parseCycleAnchorBody(JSON.stringify({ cycleNo: 1, taskIds: ['T-a', 7, null], status: 'closed' }));
    expect(body).toEqual({ cycleNo: 1, taskIds: ['T-a'], status: 'closed' });
  });
});

describe('parseCycleSummaryBody', () => {
  const validSummary = JSON.stringify({
    cycleNo: 2,
    variant: 'user_ended',
    verdicts: [
      { taskId: 'T-a', outcome: 'accepted', note: '验收通过' },
      { taskId: 'T-b', outcome: 'escalated', note: '升级人工' },
    ],
    conclusion: '周期 #2 由用户结束',
    questionBundleRef: 42,
  });

  it('合法载荷 → 完整解析（含 questionBundleRef 可选键）', () => {
    const body = parseCycleSummaryBody(validSummary)!;
    expect(body.cycleNo).toBe(2);
    expect(body.variant).toBe('user_ended');
    expect(body.verdicts).toHaveLength(2);
    expect(body.questionBundleRef).toBe(42);
  });

  it('verdicts 逐条校验：outcome 枚举外 / 缺 note → 整卡 null（宁降级不造假）', () => {
    const bad = JSON.stringify({
      cycleNo: 1,
      variant: 'normal',
      verdicts: [{ taskId: 'T-a', outcome: 'maybe', note: 'x' }],
      conclusion: 'c',
    });
    expect(parseCycleSummaryBody(bad)).toBeNull();
    const noNote = JSON.stringify({
      cycleNo: 1,
      variant: 'normal',
      verdicts: [{ taskId: 'T-a', outcome: 'accepted' }],
      conclusion: 'c',
    });
    expect(parseCycleSummaryBody(noNote)).toBeNull();
  });

  it('variant 枚举外 / 缺 conclusion / 非 JSON → null', () => {
    expect(parseCycleSummaryBody(JSON.stringify({ cycleNo: 1, variant: 'weird', verdicts: [], conclusion: 'c' }))).toBeNull();
    expect(parseCycleSummaryBody(JSON.stringify({ cycleNo: 1, variant: 'normal', verdicts: [] }))).toBeNull();
    expect(parseCycleSummaryBody('oops')).toBeNull();
  });
});

describe('周期行判定与索引', () => {
  it('isCycleAnchorRow/isCycleSummaryRow：事件类型 + sender=system 双条件', () => {
    expect(isCycleAnchorRow(makeMsg({ id: 'a', eventType: 'cycle_anchor', body: '{}' }))).toBe(true);
    expect(isCycleSummaryRow(makeMsg({ id: 's', eventType: 'cycle_summary', body: '{}' }))).toBe(true);
    // 事件类型对但 sender 非 system → 不判定（防御异形行）
    expect(isCycleAnchorRow(makeMsg({ id: 'a2', eventType: 'cycle_anchor', sender: 'owner', body: '{}' }))).toBe(false);
    expect(isCycleAnchorRow(makeMsg({ id: 'a3', eventType: 'm.room.message', body: 'cycle_anchor' }))).toBe(false);
  });

  it('buildCycleIndex：锚点+同号汇总配对；坏载荷行不入索引', () => {
    const msgs = [
      makeMsg({ id: 'a1', eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo: 1, taskIds: ['T-a'], status: 'closed' }) }),
      makeMsg({ id: 's1', eventType: 'cycle_summary', body: JSON.stringify({ cycleNo: 1, variant: 'normal', verdicts: [], conclusion: '周期 #1 正常收尾' }) }),
      makeMsg({ id: 'a2', eventType: 'cycle_anchor', body: 'broken' }),
      makeMsg({ id: 'a3', eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo: 2, taskIds: ['T-b'], status: 'open' }) }),
    ];
    const index = buildCycleIndex(msgs);
    expect(index.size).toBe(2);
    expect(index.get(1)?.anchor?.id).toBe('a1');
    expect(index.get(1)?.summaryBody?.conclusion).toBe('周期 #1 正常收尾');
    expect(index.get(2)?.summary).toBeNull();
    // 坏锚点行（a2）不占号段索引
    expect([...index.keys()].includes(0)).toBe(false);
  });
});

describe('hasCycleAnchors / hasOpenCycle（C3 T3 输入区周期语义判定）', () => {
  const anchor = (id: string, status: 'open' | 'closed'): ImMessage =>
    makeMsg({ id, eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo: 1, taskIds: ['T-a'], status }) });

  it('open 锚点在场 → hasOpenCycle=true；全部闭合 → false（闭合=原行改写）', () => {
    expect(hasOpenCycle([anchor('a1', 'closed'), anchor('a2', 'open')])).toBe(true);
    expect(hasOpenCycle([anchor('a1', 'closed')])).toBe(false);
    expect(hasOpenCycle([])).toBe(false);
  });

  it('坏载荷 / 非锚点行不误判（防御降级——宁降级不造假）', () => {
    expect(hasOpenCycle([makeMsg({ id: 'bad', eventType: 'cycle_anchor', body: '{oops' })])).toBe(false);
    expect(hasOpenCycle([makeMsg({ id: 'chat', eventType: 'm.room.message', body: '{"status":"open"}' })])).toBe(false);
    expect(hasCycleAnchors([anchor('a1', 'open')])).toBe(true);
    expect(hasCycleAnchors([makeMsg({ id: 'bad', eventType: 'cycle_anchor', body: '{oops' })])).toBe(false);
  });
});

describe('parseCycleSummaryBody interrupted 第四值（P2 停止切片 Task 2）', () => {
  it('interrupted verdict 解析通过（四值枚举——electron 产端第四值的 renderer 读侧半边）', () => {
    const body = parseCycleSummaryBody(
      JSON.stringify({
        cycleNo: 5,
        variant: 'user_ended',
        verdicts: [
          { taskId: 'T-a', outcome: 'accepted', note: '验收通过' },
          { taskId: 'T-i', outcome: 'interrupted', note: '已中断（用户停止）' },
        ],
        conclusion: '周期 #5 由用户停止——2 条链：1 验收 / 0 驳回 / 0 升级人工 / 1 已中断。',
      }),
    )!;
    expect(body.cycleNo).toBe(5);
    expect(body.verdicts.map((v) => v.outcome)).toEqual(['accepted', 'interrupted']);
    expect(body.verdicts[1]!.note).toBe('已中断（用户停止）');
  });

  it('旧三值卡照旧解析（历史会话零迁移——三值混合 + 旧「由用户结束」conclusion 原文）', () => {
    const legacy = parseCycleSummaryBody(
      JSON.stringify({
        cycleNo: 1,
        variant: 'user_ended',
        verdicts: [
          { taskId: 'T-a', outcome: 'accepted', note: '验收通过' },
          { taskId: 'T-b', outcome: 'rejected', note: '任务已取消' },
          { taskId: 'T-c', outcome: 'escalated', note: '升级人工' },
        ],
        conclusion: '周期 #1 由用户结束——3 条链：1 验收 / 1 驳回 / 1 升级人工，未决链已升级人工。',
      }),
    )!;
    expect(legacy.verdicts.map((v) => v.outcome)).toEqual(['accepted', 'rejected', 'escalated']);
    // 旧文案原文渲染（Review Focus 7——新产卡才用新文案，历史卡不被重写）
    expect(legacy.conclusion).toContain('未决链已升级人工');
  });

  it('枚举外 outcome 仍整卡 null（宁降级不造假——第四值不放宽校验）', () => {
    const bad = JSON.stringify({
      cycleNo: 1,
      variant: 'user_ended',
      verdicts: [{ taskId: 'T-a', outcome: 'stopped', note: 'x' }],
      conclusion: 'c',
    });
    expect(parseCycleSummaryBody(bad)).toBeNull();
  });

  it('buildCycleIndex：interrupted 汇总卡照常入索引配对（RunPanel 历史组渲染的数据源）', () => {
    const msgs = [
      makeMsg({
        id: 'an-1',
        eventType: 'cycle_anchor',
        body: JSON.stringify({ cycleNo: 1, taskIds: ['T-i'], status: 'closed' }),
      }),
      makeMsg({
        id: 'sm-1',
        eventType: 'cycle_summary',
        body: JSON.stringify({
          cycleNo: 1,
          variant: 'user_ended',
          verdicts: [{ taskId: 'T-i', outcome: 'interrupted', note: '已中断（用户停止）' }],
          conclusion: '周期 #1 由用户停止——1 条链：0 验收 / 0 驳回 / 0 升级人工 / 1 已中断。',
        }),
      }),
    ];
    const index = buildCycleIndex(msgs);
    expect(index.get(1)?.anchor?.id).toBe('an-1');
    expect(index.get(1)?.summaryBody?.verdicts[0]?.outcome).toBe('interrupted');
    expect(index.get(1)?.summaryBody?.conclusion).toContain('由用户停止');
  });
});

describe('buildChainCycleNoMap（P3 条目定位：锚点 taskIds → 周期号表）', () => {
  const anchor = (id: string, cycleNo: number, taskIds: string[]): ImMessage =>
    makeMsg({ id, eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo, taskIds, status: 'closed' }) });

  it('多周期锚点 taskIds → cycleNo 映射；未分组链不含', () => {
    const index = buildCycleIndex([
      anchor('an-1', 1, ['T-a']),
      anchor('an-2', 2, ['T-b', 'T-c']),
      makeMsg({ id: 'm1', streamSessionId: 'ssi-1', taskId: 'T-un' }),
    ]);
    const map = buildChainCycleNoMap(index);
    expect(map.get('T-a')).toBe(1);
    expect(map.get('T-b')).toBe(2);
    expect(map.get('T-c')).toBe(2);
    // 未分组链（不在任何锚点 taskIds 下）不在表中——消费方按 null 走未分组兜底
    expect(map.has('T-un')).toBe(false);
    expect(map.size).toBe(3);
  });

  it('anchorBody 缺（汇总-only 周期）不含；空索引 → 空表', () => {
    const index = buildCycleIndex([
      makeMsg({
        id: 'sm-1',
        eventType: 'cycle_summary',
        body: JSON.stringify({ cycleNo: 3, variant: 'normal', verdicts: [], conclusion: '周期 #3 收尾' }),
      }),
    ]);
    expect(index.get(3)?.anchorBody).toBeNull();
    expect(buildChainCycleNoMap(index).size).toBe(0);
    expect(buildChainCycleNoMap(new Map()).size).toBe(0);
  });

  it('与 MessageList 抽走前的局部表逐字等价：同 taskId 重复出现于两周期（数据异常）→ 后写胜', () => {
    // MessageList 原局部表 = 同序遍历 cycleIndex + 逐条 map.set——后周期覆盖先周期
    const index = buildCycleIndex([anchor('an-1', 1, ['T-x']), anchor('an-2', 2, ['T-x'])]);
    expect(buildChainCycleNoMap(index).get('T-x')).toBe(2);
  });
});
