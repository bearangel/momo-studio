// renderer/src/lib/session-derivations.test.ts
//
// A1 会话级共享派生的行为锁（spec 2026-12-12-session-render-perf §3.1）：
//   1. 等价锁——缓存命中与直算（cycle-rows / sub-agent-entry / 旧内联族扫描
//      参考实现）逐字段相等；familyIndex 按**集相等**断言（消费方只做计数
//      key 与求和，不依赖并集去重后的迭代序）
//   2. 引用缓存——同数组引用返回同一对象；内容相等的新数组重算
//   3. undefined 入参——模块级共享空常量（引用恒定、各容器恒空）
//   4. familyToolCountsCached——逐 base 与 countFamilyToolCalls 直算逐值相等；
//      streams 换引用（内容已变）→ 结果反映新值（缓存失效）
//   5. dispatchSegmentByTaskIdCached——与 buildDispatchSegmentByTaskId 直算
//      相等；streams 换引用且派发段有变 → 反映新值
//   6. __resetSessionDerivationsForTest——同引用重算（缓存清空）
import { describe, it, expect, beforeEach } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { buildChainCycleNoMap, buildCycleIndex } from './cycle-rows';
import { buildStreamTaskIdMap, collectRolledStreamIds } from './sub-agent-entry';
import { countFamilyToolCalls } from './stream-family';
import { buildDispatchSegmentByTaskId } from './dispatch-segment';
import { aggregateEvents } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import {
  sessionDerivations,
  dispatchSegmentByTaskIdCached,
  familyToolCountsCached,
  __resetSessionDerivationsForTest,
} from './session-derivations';

/** 自增构造时刻——夹具内时序唯一，行序即数组序 */
let seq = 0;
function mk(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  seq += 1;
  return {
    sessionId: 'ses-1',
    sender: 'agent-pm',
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
    createdAt: seq,
    updatedAt: seq,
    rowId: 1,
    ...overrides,
  };
}

/**
 * 夹具消息集：周期锚点（open）/ 汇总行 / owner 行 / 带 #roll1 后缀的流行 /
 * parentStreamSessionId 子行（含父带 roll 后缀）/ 孙代行（parent=子流——归
 * 子流族不归祖父族）/ segmentOf 分段行 / 多种 ssi（两族 + 子链流）/ 坏载荷
 * 锚点行（不入周期索引）。
 */
function buildFixture(): ImMessage[] {
  return [
    // 周期 1 锚点（open，两条链）+ 坏载荷锚点（不入索引）
    mk({
      id: 'a-1',
      sender: 'system',
      eventType: 'cycle_anchor',
      body: JSON.stringify({ cycleNo: 1, taskIds: ['T-1', 'T-2'], status: 'open' }),
    }),
    mk({ id: 'a-bad', sender: 'system', eventType: 'cycle_anchor', body: '{oops' }),
    // owner 行
    mk({ id: 'u-1', sender: 'owner', body: '写标书' }),
    // 族 ssi-1：基行 + 滚动承接行 + 子链行；孙代归子流族；分段行排除
    mk({ id: 'm-1', streamSessionId: 'ssi-1', taskId: 'T-1' }),
    mk({ id: 'm-1r', streamSessionId: 'ssi-1#roll1', taskId: 'T-1' }),
    mk({
      id: 'c-1',
      sender: 'agent-sub',
      streamSessionId: 'ssi-sub1',
      parentStreamSessionId: 'ssi-1',
      taskId: 'T-1',
    }),
    mk({
      id: 'g-1',
      sender: 'agent-gc',
      streamSessionId: 'ssi-gc',
      parentStreamSessionId: 'ssi-sub1',
      taskId: 'T-1',
    }),
    mk({ id: 'seg-1', streamSessionId: 'ssi-1#seg1', segmentOf: 'm-1', segmentIndex: 0 }),
    // 族 ssi-2：基行 + 滚动行 + 父带 roll 后缀的子链行
    mk({ id: 'm-2', streamSessionId: 'ssi-2', taskId: 'T-2' }),
    mk({ id: 'm-2r', streamSessionId: 'ssi-2#roll2', taskId: 'T-2' }),
    mk({
      id: 'c-2',
      sender: 'agent-sub',
      streamSessionId: 'ssi-sub2',
      parentStreamSessionId: 'ssi-2#roll1',
      taskId: 'T-2',
    }),
    // 无 ssi 行（不在任何族）
    mk({ id: 'plain-1', sender: 'system', body: '普通系统行' }),
    // 周期 1 汇总行
    mk({
      id: 'sum-1',
      sender: 'system',
      eventType: 'cycle_summary',
      body: JSON.stringify({ cycleNo: 1, variant: 'normal', verdicts: [], conclusion: '收尾' }),
    }),
  ];
}

/**
 * 旧内联族扫描参考实现（改线前 AgentReplyGroup.familyRowIds /
 * StreamStatusRow.familyMessageIds 的内循环，逐字抄进测试作等价基准）：
 * 给定 base 收集族内行 id（segmentOf=null 且（parent≠null 且 base(parent)=base，
 * 或 parent=null 且 base(ssi)=base））。
 */
function referenceFamilyIds(sessionMessages: ImMessage[], base: string): string[] {
  const ids: string[] = [];
  for (const sm of sessionMessages) {
    if (sm.segmentOf !== null) continue;
    const inFamily =
      (sm.parentStreamSessionId !== null && sm.parentStreamSessionId.split('#')[0] === base) ||
      (sm.parentStreamSessionId === null &&
        sm.streamSessionId !== null &&
        sm.streamSessionId.split('#')[0] === base);
    if (inFamily && !ids.includes(sm.id)) ids.push(sm.id);
  }
  return ids;
}

/** 夹具里可被查询的全部候选 base（行 ssi 的 base ∪ 行 parent 的 base） */
function candidateBases(msgs: ImMessage[]): string[] {
  const bases = new Set<string>();
  for (const m of msgs) {
    if (m.streamSessionId !== null) bases.add(m.streamSessionId.split('#')[0]!);
    if (m.parentStreamSessionId !== null) bases.add(m.parentStreamSessionId.split('#')[0]!);
  }
  return [...bases];
}

const streamsFixture = (): Map<string, { toolCalls: unknown[] }> =>
  new Map([
    ['m-1', { toolCalls: [1, 2, 3] }],
    ['m-1r', { toolCalls: [1] }],
    ['c-1', { toolCalls: new Array(5) }],
    ['g-1', { toolCalls: [1] }],
    ['m-2', { toolCalls: [1, 2] }],
    ['m-2r', { toolCalls: new Array(4) }],
    ['c-2', { toolCalls: [1] }],
    // 分段行有 streams 条目——族计数须排除（防双计）
    ['seg-1', { toolCalls: new Array(9) }],
  ]);

/** 聚合一个 dispatch 段流（events 形状与 dispatch-segment.test.ts 同款） */
function dispatchStream(messageId: string, task: string, subStreamSessionId: string) {
  const events = [
    {
      id: 'e1',
      messageId,
      seq: 1,
      eventType: 'tool_call_start' as const,
      payload: {
        callId: 'c1',
        toolName: 'dispatch:coder',
        isDispatch: true,
        subStreamSessionId,
        subAgentName: 'coder',
        args: { task },
      },
      createdAt: 1,
    },
  ];
  return { ...aggregateEvents(events), messageId, startedAt: 1 };
}

/** 注入流派发表（每次新 Map——streams 引用即缓存键） */
function seedDispatchStreams(taskOfM1: string): void {
  useStreamStore.setState({
    streams: new Map([
      ['m-1', dispatchStream('m-1', taskOfM1, 'ssi-sub1')],
      ['m-2', dispatchStream('m-2', '第二任务书', 'ssi-sub2')],
    ]),
  });
}

beforeEach(() => {
  __resetSessionDerivationsForTest();
  useStreamStore.setState({ streams: new Map() });
});

describe('sessionDerivations 等价锁（缓存命中与直算相等）', () => {
  it('四字段与直调 buildCycleIndex / buildChainCycleNoMap / buildStreamTaskIdMap / collectRolledStreamIds 深度相等', () => {
    const msgs = buildFixture();
    const d = sessionDerivations(msgs);
    expect(d.cycleIndex).toEqual(buildCycleIndex(msgs));
    expect(d.chainCycleNoMap).toEqual(buildChainCycleNoMap(buildCycleIndex(msgs)));
    expect(d.streamTaskIdMap).toEqual(buildStreamTaskIdMap([...msgs]));
    expect(d.rolledStreamIds).toEqual(collectRolledStreamIds([...msgs]));
  });

  it('familyIndex 每个 base 的 id 集合与旧内联族扫描参考实现一致（含缺键方向）', () => {
    const msgs = buildFixture();
    const d = sessionDerivations(msgs);
    // 双向：familyIndex 的每个键，与候选 base 的每个键（含不在索引里的）
    for (const base of new Set([...d.familyIndex.keys(), ...candidateBases(msgs)])) {
      expect(new Set(d.familyIndex.get(base) ?? [])).toEqual(new Set(referenceFamilyIds(msgs, base)));
    }
    // 夹具形状 sanity：三族在场（ssi-1 / ssi-sub1 / ssi-2），子链自身族无行不在键里
    expect(new Set(d.familyIndex.keys())).toEqual(new Set(['ssi-1', 'ssi-sub1', 'ssi-2']));
    expect(d.familyIndex.get('ssi-1')).toEqual(['m-1', 'm-1r', 'c-1']);
    expect(d.familyIndex.get('ssi-sub1')).toEqual(['g-1']);
    expect(d.familyIndex.get('ssi-2')).toEqual(['m-2', 'm-2r', 'c-2']);
  });
});

describe('sessionDerivations 引用缓存', () => {
  it('同数组引用两次调用返回同一对象', () => {
    const msgs = buildFixture();
    expect(sessionDerivations(msgs)).toBe(sessionDerivations(msgs));
  });

  it('内容相等的新数组 → 重算（非同一对象，内容相等）', () => {
    const msgs = buildFixture();
    const d1 = sessionDerivations(msgs);
    const d2 = sessionDerivations([...msgs]);
    expect(d2).not.toBe(d1);
    expect(d2.cycleIndex).toEqual(d1.cycleIndex);
    expect(d2.chainCycleNoMap).toEqual(d1.chainCycleNoMap);
    expect(d2.streamTaskIdMap).toEqual(d1.streamTaskIdMap);
    expect(d2.rolledStreamIds).toEqual(d1.rolledStreamIds);
    expect(d2.familyIndex).toEqual(d1.familyIndex);
  });

  it('undefined 入参返回模块级共享空常量（两次同一引用、各容器恒空）', () => {
    const d1 = sessionDerivations(undefined);
    const d2 = sessionDerivations(undefined);
    expect(d1).toBe(d2);
    expect(d1.cycleIndex.size).toBe(0);
    expect(d1.chainCycleNoMap.size).toBe(0);
    expect(d1.streamTaskIdMap.size).toBe(0);
    expect(d1.rolledStreamIds.size).toBe(0);
    expect(d1.familyIndex.size).toBe(0);
  });
});

describe('familyToolCountsCached（族工具计数缓存）', () => {
  it('每个 distinct base 的值与直调 countFamilyToolCalls（族内任一 ssi）逐值相等', () => {
    const msgs = buildFixture();
    const streams = streamsFixture();
    const counts = familyToolCountsCached(msgs, streams);
    for (const base of new Set(sessionDerivations(msgs).familyIndex.keys())) {
      // base 自身即「族内任一 ssi」（baseSsi(base) === base，无 # 后缀）
      expect(counts.get(base)).toEqual(countFamilyToolCalls(msgs, streams, base));
    }
    // 带 roll 后缀的族内 ssi 与 base 同族同值（roll 不归零口径由直算锁）
    expect(counts.get('ssi-1')).toEqual(countFamilyToolCalls(msgs, streams, 'ssi-1#roll1'));
    expect(counts.get('ssi-1')).toEqual({ own: 4, sub: 5 });
    expect(counts.get('ssi-sub1')).toEqual({ own: 0, sub: 1 });
    expect(counts.get('ssi-2')).toEqual({ own: 6, sub: 1 });
  });

  it('同 (messages, streams) 引用两次返回同一 Map；streams 换引用且内容已变 → 反映新值', () => {
    const msgs = buildFixture();
    const streams1 = streamsFixture();
    const c1 = familyToolCountsCached(msgs, streams1);
    expect(familyToolCountsCached(msgs, streams1)).toBe(c1);
    // 新 streams Map：m-1 的 toolCalls 变多
    const streams2 = streamsFixture();
    streams2.set('m-1', { toolCalls: new Array(10) });
    const c2 = familyToolCountsCached(msgs, streams2);
    expect(c2).not.toBe(c1);
    expect(c2.get('ssi-1')?.own).toBe(11); // 10 + m-1r(1)
    expect(c1.get('ssi-1')?.own).toBe(4); // 旧缓存对象不受影响（各消费点自持快照）
  });
});

describe('dispatchSegmentByTaskIdCached（派发段反查缓存）', () => {
  it('与直调 buildDispatchSegmentByTaskId 相等', () => {
    seedDispatchStreams('任务书一');
    const msgs = buildFixture();
    expect(dispatchSegmentByTaskIdCached(msgs)).toEqual(buildDispatchSegmentByTaskId(msgs));
  });

  it('同 (messages, streams) 引用两次返回同一 Map；streams 换引用且派发段有变 → 反映新值', () => {
    const msgs = buildFixture();
    seedDispatchStreams('任务书一');
    const m1 = dispatchSegmentByTaskIdCached(msgs);
    expect(m1.get('T-1')?.task).toBe('任务书一');
    expect(dispatchSegmentByTaskIdCached(msgs)).toBe(m1);
    seedDispatchStreams('任务书二');
    const m2 = dispatchSegmentByTaskIdCached(msgs);
    expect(m2).not.toBe(m1);
    expect(m2.get('T-1')?.task).toBe('任务书二');
    expect(m1.get('T-1')?.task).toBe('任务书一'); // 旧对象不受影响
  });
});

describe('__resetSessionDerivationsForTest', () => {
  it('重置后同引用重算（非同一对象、内容仍相等）', () => {
    const msgs = buildFixture();
    const d1 = sessionDerivations(msgs);
    expect(sessionDerivations(msgs)).toBe(d1);
    __resetSessionDerivationsForTest();
    const d2 = sessionDerivations(msgs);
    expect(d2).not.toBe(d1);
    expect(d2).toEqual(d1);
  });
});
