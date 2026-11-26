// renderer/src/lib/sub-agent-entry.test.ts
//
// 子 agent 条目数据层契约（P3 spec 2026-11-24-single-turn-response §9.1/§9.2/§9.3）：
//   - entryVisualFor 状态映射两表逐值断言（主路径 8 格 + 回落 7 格）
//   - deriveEntryState 三源优先级（task 终态 > live 推送 > fallback 工具结果）
//   - entryElapsedMs / entryToolCount（P3-R3 耗时与计数口径）
//   - isEntryInFlight（P3-R11：条目在途谓词单源——组件与气泡计数共用）
//   - buildStreamTaskIdMap（taskId 反查）/ collectRolledStreamIds（滚动行判定）
// 纯函数真实执行不 mock；错误路径（双缺/空窗/缺字段/瞬态错配）专项在场。
import { describe, it, expect } from 'vitest';
import type { AggregatedDispatch } from './stream-aggregator';
import type { ImMessage, LanePhase, LaneStatus, TaskRow, TaskStatus } from '../ipc/types';
import {
  deriveEntryState,
  entryElapsedMs,
  entryToolCount,
  entryVisualFor,
  formatElapsed,
  firstLine,
  isChainExecuting,
  isChainInFlight,
  isEntryInFlight,
  isRollStreamId,
  buildStreamTaskIdMap,
  collectRolledStreamIds,
  receiptRowModel,
  type EntryState,
  type EntryVisual,
} from './sub-agent-entry';

/** 链簿记行（origin='dispatch'——id 即链 id，与 MessageList 泳道分组同判定源） */
function makeTask(overrides: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    workspaceId: 'ws-1',
    title: '子任务标题',
    description: '',
    status: 'in_progress',
    sourceSessionId: 'ses-1',
    sourceMessageId: null,
    creatorUserId: 'u-leader',
    executionSessionId: 'ses-sub',
    assigneeAgentId: 'agent-coder',
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    recurrenceChainRoot: null,
    priority: 0,
    scheduledAt: null,
    recurrenceRule: null,
    deadlineAt: null,
    queuePosition: null,
    runtimeInstanceId: null,
    estimatedTokens: null,
    actualTokens: null,
    toolCallsUsed: 0,
    errorMessage: null,
    sourceNodeId: null,
    createdAt: 0,
    updatedAt: 0,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: null,
    routing: { mode: 'local' },
    delegationId: null,
    origin: 'dispatch',
    parentTaskId: null,
    ...overrides,
  };
}

function makeLane(overrides: Partial<LaneStatus> & { taskId: string }): LaneStatus {
  return {
    sessionId: 'ses-1',
    toolCalls: 0,
    fileChanges: 0,
    phase: 'active',
    updatedAt: 0,
    ...overrides,
  };
}

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1',
    sender: 'bot',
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
    ...overrides,
  };
}

describe('entryVisualFor：§9.2 主路径表（8 格逐值——链实时状态）', () => {
  it('排队格：draft/pending/assigned/session_queued 全落 phase=queued → clock/排队/neutral', () => {
    for (const status of ['draft', 'pending', 'assigned', 'session_queued'] as const) {
      const state = deriveEntryState(makeTask({ id: 't1', status }), undefined, 'executing');
      expect(state).toEqual({ kind: 'chain', phase: 'queued', taskStatus: status });
      expect(entryVisualFor(state)).toEqual({ icon: 'clock', label: '排队', tone: 'neutral' });
    }
  });

  it('执行中格：in_progress → loader/执行中/accent', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'active' }), 'completed');
    expect(state).toEqual({ kind: 'chain', phase: 'active', taskStatus: 'in_progress' });
    expect(entryVisualFor(state)).toEqual({ icon: 'loader', label: '执行中', tone: 'accent' });
  });

  it('等待答复格：waiting_human → hourglass/等待答复/warning', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'waiting_human' }), undefined, 'executing');
    expect(state).toEqual({ kind: 'chain', phase: 'waiting_human', taskStatus: 'waiting_human' });
    expect(entryVisualFor(state)).toEqual({ icon: 'hourglass', label: '等待答复', tone: 'warning' });
  });

  it('等待裁决格：submitted → circle-check/等待裁决/warning', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'submitted' }), undefined, 'executing');
    expect(state).toEqual({ kind: 'chain', phase: 'waiting_leader', taskStatus: 'submitted' });
    expect(entryVisualFor(state)).toEqual({ icon: 'circle-check', label: '等待裁决', tone: 'warning' });
  });

  it('暂停格：paused → pause-circle/暂停/violet', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'paused' }), undefined, 'executing');
    expect(state).toEqual({ kind: 'chain', phase: 'standby', taskStatus: 'paused' });
    expect(entryVisualFor(state)).toEqual({ icon: 'pause-circle', label: '暂停', tone: 'violet' });
  });

  it('已验收格：terminal+completed → circle-check/已验收/success', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'completed' }), undefined, 'completed');
    expect(state).toEqual({ kind: 'chain', phase: 'terminal', taskStatus: 'completed' });
    expect(entryVisualFor(state)).toEqual({ icon: 'circle-check', label: '已验收', tone: 'success' });
  });

  it('已中断格：terminal+cancelled → circle-slash/已中断/neutral', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'cancelled' }), undefined, 'aborted');
    expect(state).toEqual({ kind: 'chain', phase: 'terminal', taskStatus: 'cancelled' });
    expect(entryVisualFor(state)).toEqual({ icon: 'circle-slash', label: '已中断', tone: 'neutral' });
  });

  it('失败格：terminal+failed → circle-x/失败/error', () => {
    const state = deriveEntryState(makeTask({ id: 't1', status: 'failed' }), undefined, 'failed');
    expect(state).toEqual({ kind: 'chain', phase: 'terminal', taskStatus: 'failed' });
    expect(entryVisualFor(state)).toEqual({ icon: 'circle-x', label: '失败', tone: 'error' });
  });

  it('瞬态错配专项（lane 终态推送先于任务行刷新到达）：terminal + 非终态 taskStatus → 泛化终态不崩不造假', () => {
    // deriveLanePhase 权威度序：task 非终态时 live 相位生效——live.phase='terminal'
    // 而任务行仍停 in_progress 的瞬态窗口内，终态细分（验收/中断/失败）无从判定，
    // 回落与链卡 lanePhaseStyle('terminal') 同口径的泛化终态（终态/中性）。
    const state = deriveEntryState(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'terminal' }), 'executing');
    expect(state).toEqual({ kind: 'chain', phase: 'terminal', taskStatus: 'in_progress' });
    expect(entryVisualFor(state)).toEqual({ icon: 'circle-slash', label: '终态', tone: 'neutral' });
  });
});

describe('entryVisualFor：§9.2 回落表（8 格逐值——工具结果段状态）', () => {
  const cases: Array<[AggregatedDispatch['status'], EntryVisual]> = [
    ['queued', { icon: 'clock', label: '排队', tone: 'neutral' }],
    ['executing', { icon: 'loader', label: '执行中', tone: 'warning' }],
    ['completed', { icon: 'circle-check', label: '已结束', tone: 'success' }],
    ['failed', { icon: 'circle-x', label: '失败', tone: 'error' }],
    // P3-R9：timeout 独立格（不与 failed 归并——旧 chip 的 timeout→failed 归并已随 P3 退役）
    ['timeout', { icon: 'circle-x', label: '超时', tone: 'error' }],
    ['aborted', { icon: 'circle-slash', label: '已中断', tone: 'neutral' }],
    ['delegated', { icon: 'send', label: '已派出', tone: 'neutral' }],
    // 派发不等待（设计 2026-11-26 §6.2）：派出确认是非终态——子 agent 仍在跑
    ['dispatched', { icon: 'loader', label: '执行中', tone: 'warning' }],
  ];

  it.each(cases)('%s → %j', (status, visual) => {
    const state: EntryState = { kind: 'fallback', status };
    expect(entryVisualFor(state)).toEqual(visual);
  });
});

describe('deriveEntryState：三源优先级（task 终态 > live > fallback）', () => {
  it('task 终态 > live：任务行 completed、live 停在 waiting_leader 陈旧态 → chain/terminal（Review Focus 3：accepted 终局不经 lane 推送）', () => {
    const state = deriveEntryState(
      makeTask({ id: 't1', status: 'completed' }),
      makeLane({ taskId: 't1', phase: 'waiting_leader' }),
      'executing',
    );
    expect(state).toEqual({ kind: 'chain', phase: 'terminal', taskStatus: 'completed' });
  });

  it('live 推送 > task 行推导：task in_progress + live standby → chain/standby', () => {
    const state = deriveEntryState(
      makeTask({ id: 't1', status: 'in_progress' }),
      makeLane({ taskId: 't1', phase: 'standby' }),
      'executing',
    );
    expect(state).toEqual({ kind: 'chain', phase: 'standby', taskStatus: 'in_progress' });
  });

  it('链数据在场 > fallback：段 status=completed（回执先回）但链仍 active → chain/active（Review Focus 5 计数口径的数据源）', () => {
    const state = deriveEntryState(
      makeTask({ id: 't1', status: 'in_progress' }),
      makeLane({ taskId: 't1', phase: 'active' }),
      'completed',
    );
    expect(state).toEqual({ kind: 'chain', phase: 'active', taskStatus: 'in_progress' });
  });

  it('task 与 live 双缺 → fallback 工具结果状态（锁 12：归档/重启后的历史会话）', () => {
    expect(deriveEntryState(undefined, undefined, 'executing')).toEqual({ kind: 'fallback', status: 'executing' });
    expect(deriveEntryState(undefined, undefined, 'timeout')).toEqual({ kind: 'fallback', status: 'timeout' });
  });

  it('空窗无任务行 → fallback：任务行缺 = 无链身份，taskStatus 无真值来源（宁降级不造假——spec §9.1「取不到任务行时回落」）', () => {
    // live 单独在场（任务行归档后的残余推送）不构成 chain 模式
    const state = deriveEntryState(undefined, makeLane({ taskId: 't1', phase: 'active' }), 'completed');
    expect(state).toEqual({ kind: 'fallback', status: 'completed' });
  });

  it('STATUS_TO_LANE_PHASE 全枚举经 deriveLanePhase 复用：11 态逐一落格', () => {
    const expected: Array<[TaskStatus, LanePhase]> = [
      ['draft', 'queued'],
      ['pending', 'queued'],
      ['assigned', 'queued'],
      ['session_queued', 'queued'],
      ['in_progress', 'active'],
      ['waiting_human', 'waiting_human'],
      ['submitted', 'waiting_leader'],
      ['paused', 'standby'],
      ['completed', 'terminal'],
      ['cancelled', 'terminal'],
      ['failed', 'terminal'],
    ];
    for (const [status, phase] of expected) {
      expect(deriveEntryState(makeTask({ id: 't1', status }), undefined, 'executing')).toEqual({
        kind: 'chain',
        phase,
        taskStatus: status,
      });
    }
  });
});

describe('isEntryInFlight（P3-R7/P3-R11 单源：在途判定谓词）', () => {
  it('chain 非终态五相位 → 在途', () => {
    for (const phase of ['queued', 'active', 'waiting_human', 'waiting_leader', 'standby'] as const) {
      expect(isEntryInFlight({ kind: 'chain', phase, taskStatus: 'in_progress' })).toBe(true);
    }
  });

  it('chain terminal（任意任务行状态）→ 不在途', () => {
    for (const taskStatus of ['completed', 'cancelled', 'failed'] as const) {
      expect(isEntryInFlight({ kind: 'chain', phase: 'terminal', taskStatus })).toBe(false);
    }
  });

  it('fallback executing / queued / dispatched → 在途；其余四值 → 不在途', () => {
    expect(isEntryInFlight({ kind: 'fallback', status: 'executing' })).toBe(true);
    expect(isEntryInFlight({ kind: 'fallback', status: 'queued' })).toBe(true);
    // 派发不等待（设计 2026-11-26 §6.2）：派出确认即子 agent 在途
    expect(isEntryInFlight({ kind: 'fallback', status: 'dispatched' })).toBe(true);
    for (const status of ['completed', 'failed', 'timeout', 'aborted', 'delegated'] as const) {
      expect(isEntryInFlight({ kind: 'fallback', status })).toBe(false);
    }
  });

  it('回落状态 dispatched 显示执行中并计入在途（形状锁）', () => {
    expect(entryVisualFor({ kind: 'fallback', status: 'dispatched' })).toMatchObject({ label: '执行中' });
    expect(isEntryInFlight({ kind: 'fallback', status: 'dispatched' })).toBe(true);
  });
});

describe('isChainInFlight（Task 5 评审 Minor ②：链口径在途谓词，承接块与派发段计数共用）', () => {
  it('任务行非终态 → 在途；任务行终态压过 live 陈旧态 → 不在途', () => {
    expect(isChainInFlight(makeTask({ id: 't1', status: 'in_progress' }), undefined)).toBe(true);
    expect(isChainInFlight(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'active' }))).toBe(true);
    // 任务行终态权威（accepted/rejected 终局不经 lane 推送——live 可能停在旧相位）
    expect(isChainInFlight(makeTask({ id: 't1', status: 'completed' }), makeLane({ taskId: 't1', phase: 'active' }))).toBe(false);
    expect(isChainInFlight(makeTask({ id: 't1', status: 'cancelled' }), undefined)).toBe(false);
    expect(isChainInFlight(makeTask({ id: 't1', status: 'failed' }), undefined)).toBe(false);
  });

  it('任务行缺 + live 在场 → 按 live 相位；双缺 → queued 兜底（非终端，消费方需自辨空窗）', () => {
    expect(isChainInFlight(undefined, makeLane({ taskId: 't1', phase: 'waiting_human' }))).toBe(true);
    expect(isChainInFlight(undefined, makeLane({ taskId: 't1', phase: 'terminal' }))).toBe(false);
    // 双缺回落 queued：本谓词无从分辨「还没开始」与「无从查证」——空窗段状态
    // 回落由 AgentStreamBubble.isDispatchInFlight 承担（评审 Minor ② 的收敛方式）
    expect(isChainInFlight(undefined, undefined)).toBe(true);
  });
});

describe('isChainExecuting（AL-R31：回复组等待态单源——链「仍在执行」谓词）', () => {
  it('执行相两值（active / queued）与 standby → 仍在执行；waiting_leader / waiting_human 是「等人」→ 不算', () => {
    // active：仍在跑（附录 A 第 3 步的 coder-fix）
    expect(isChainExecuting(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'active' }))).toBe(true);
    // queued / standby：非终态且非等人——仍在执行侧（待续期链按主进程口径仍算在途）
    expect(isChainExecuting(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'queued' }))).toBe(true);
    expect(isChainExecuting(makeTask({ id: 't1', status: 'in_progress' }), makeLane({ taskId: 't1', phase: 'standby' }))).toBe(true);
    // 已提交待验收（submitted → waiting_leader）：不算在途
    expect(isChainExecuting(makeTask({ id: 't1', status: 'submitted' }), makeLane({ taskId: 't1', phase: 'waiting_leader' }))).toBe(false);
    // 等用户答复（waiting_human）：不算在途
    expect(isChainExecuting(makeTask({ id: 't1', status: 'waiting_human' }), makeLane({ taskId: 't1', phase: 'waiting_human' }))).toBe(false);
  });

  it('终态三值 → 不在执行；任务行终态压过 live 陈旧执行态', () => {
    expect(isChainExecuting(makeTask({ id: 't1', status: 'completed' }), undefined)).toBe(false);
    expect(isChainExecuting(makeTask({ id: 't1', status: 'failed' }), undefined)).toBe(false);
    expect(isChainExecuting(makeTask({ id: 't1', status: 'cancelled' }), undefined)).toBe(false);
    expect(isChainExecuting(makeTask({ id: 't1', status: 'completed' }), makeLane({ taskId: 't1', phase: 'active' }))).toBe(false);
  });

  it('任务行缺 + live 在场 → 按 live 相位（口径与 isChainInFlight 同构，仅排除「等人」）', () => {
    expect(isChainExecuting(undefined, makeLane({ taskId: 't1', phase: 'active' }))).toBe(true);
    expect(isChainExecuting(undefined, makeLane({ taskId: 't1', phase: 'waiting_leader' }))).toBe(false);
    expect(isChainExecuting(undefined, makeLane({ taskId: 't1', phase: 'waiting_human' }))).toBe(false);
    expect(isChainExecuting(undefined, makeLane({ taskId: 't1', phase: 'terminal' }))).toBe(false);
    // 双缺 → queued 兜底（非终态非等人）：与 isChainInFlight 同款保守回落
    expect(isChainExecuting(undefined, undefined)).toBe(true);
  });
});

describe('isRollStreamId（Task 5 评审 Minor ③：滚动后缀判定单源）', () => {
  it('#roll<N> 后缀命中（含二次滚动）；普通 ssi / 形近后缀不命中', () => {
    expect(isRollStreamId('pm-1#roll1')).toBe(true);
    expect(isRollStreamId('pm-1#roll12')).toBe(true);
    expect(isRollStreamId('pm-1#roll1#roll2')).toBe(true);
    expect(isRollStreamId('pm-1')).toBe(false);
    expect(isRollStreamId('plan#rollback')).toBe(false);
    expect(isRollStreamId('a#roll')).toBe(false);
  });
});

describe('entryElapsedMs（P3-R3：TaskRow.startedAt → 终态界点）', () => {
  it('task 缺 → null；startedAt 缺 → null（旧链缺数据不显示）', () => {
    expect(entryElapsedMs(undefined, 5000)).toBeNull();
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: null }), 5000)).toBeNull();
  });

  it('completedAt 界点 → completedAt - startedAt', () => {
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, completedAt: 4000 }), 9000)).toBe(3000);
  });

  it('acceptedAt 兜底（completedAt 缺）→ acceptedAt - startedAt', () => {
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, acceptedAt: 3500 }), 9000)).toBe(2500);
  });

  it('submittedAt 兜底（completed/accepted 缺）→ submittedAt - startedAt（两段式验收：提交即定格总耗时）', () => {
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, submittedAt: 3000 }), 9000)).toBe(2000);
  });

  it('界点优先级 completedAt > acceptedAt > submittedAt（全设取 completedAt）', () => {
    const task = makeTask({ id: 't1', startedAt: 1000, completedAt: 8000, acceptedAt: 7000, submittedAt: 6000 });
    expect(entryElapsedMs(task, 9000)).toBe(7000);
  });

  it('执行中（三界点全缺）→ now - startedAt', () => {
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000 }), 5000)).toBe(4000);
  });

  it('P3-R10：终态且三界点全缺 → null（不再随 now 增长渲染「越等越久」的已终条目）', () => {
    // 旧实现 end ?? now：终态条目耗时 = now - startedAt 随时间无限增长——
    // spec §17 缺数据不显示；cancelled/failed 同口径（completed/accepted/submitted 全缺）
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, status: 'completed' }), 9000)).toBeNull();
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, status: 'cancelled' }), 9000)).toBeNull();
    expect(entryElapsedMs(makeTask({ id: 't1', startedAt: 1000, status: 'failed' }), 9000)).toBeNull();
  });
});

describe('entryToolCount（live 优先 → task.toolCallsUsed 兜底 → 双缺 null）', () => {
  it('live 优先：live.toolCalls 覆盖 task.toolCallsUsed', () => {
    expect(entryToolCount(makeLane({ taskId: 't1', toolCalls: 7 }), makeTask({ id: 't1', toolCallsUsed: 3 }))).toBe(7);
  });

  it('live.toolCalls=0 是真值（链启动零调用）不落兜底', () => {
    expect(entryToolCount(makeLane({ taskId: 't1', toolCalls: 0 }), makeTask({ id: 't1', toolCallsUsed: 5 }))).toBe(0);
  });

  it('live 缺 → task.toolCallsUsed 兜底', () => {
    expect(entryToolCount(undefined, makeTask({ id: 't1', toolCallsUsed: 3 }))).toBe(3);
  });

  it('双缺 → null（缺数据不显示）', () => {
    expect(entryToolCount(undefined, undefined)).toBeNull();
  });
});

describe('buildStreamTaskIdMap（spec §9.3 taskId 反查：子 agent 行 streamSessionId → taskId）', () => {
  it('命中：子 agent 消息行携带链 id（chainTaskId ID 空间）', () => {
    const map = buildStreamTaskIdMap([
      makeMsg({ id: 'm1', streamSessionId: 'ssi-1', taskId: 'chain-1' }),
      makeMsg({ id: 'm2', streamSessionId: 'ssi-2', taskId: 'chain-2' }),
    ]);
    expect(map.get('ssi-1')).toBe('chain-1');
    expect(map.get('ssi-2')).toBe('chain-2');
    expect(map.size).toBe(2);
  });

  it('miss：无该 ssi 的行 → undefined（派单空窗：子 agent 首行还没落库）', () => {
    const map = buildStreamTaskIdMap([makeMsg({ id: 'm1', streamSessionId: 'ssi-1', taskId: 'chain-1' })]);
    expect(map.get('ssi-x')).toBeUndefined();
  });

  it('roll 行 taskId 继承：ssi#roll2 键同样入表（stream-relay roll 换行不丢标）', () => {
    const map = buildStreamTaskIdMap([
      makeMsg({ id: 'm1', streamSessionId: 'ssi-1', taskId: 'chain-1' }),
      makeMsg({ id: 'm2', streamSessionId: 'ssi-1#roll2', taskId: 'chain-1' }),
    ]);
    expect(map.get('ssi-1#roll2')).toBe('chain-1');
    expect(map.get('ssi-1')).toBe('chain-1');
  });

  it('taskId null 的行 / streamSessionId null 的行不污染表；空数组 → 空表', () => {
    const map = buildStreamTaskIdMap([
      makeMsg({ id: 'm1', streamSessionId: 'ssi-1', taskId: null }),
      makeMsg({ id: 'm2', streamSessionId: null, taskId: 'chain-1' }),
    ]);
    expect(map.size).toBe(0);
    expect(buildStreamTaskIdMap([]).size).toBe(0);
  });
});

describe('collectRolledStreamIds（气泡滚动判定：#roll<N> 后缀行 → 基础 ssi 集）', () => {
  it('#roll2 后缀解析 → 基础 ssi 入集（旧气泡「已收到你的补充」的判定键）', () => {
    const rolled = collectRolledStreamIds([
      makeMsg({ id: 'm1', streamSessionId: 'ssi-1' }),
      makeMsg({ id: 'm2', streamSessionId: 'ssi-1#roll2' }),
    ]);
    expect(rolled.has('ssi-1')).toBe(true);
    expect(rolled.size).toBe(1);
  });

  it('无 roll 行 → 空集（普通会话零影响）', () => {
    expect(
      collectRolledStreamIds([
        makeMsg({ id: 'm1', streamSessionId: 'ssi-1' }),
        makeMsg({ id: 'm2', streamSessionId: 'ssi-2' }),
      ]).size,
    ).toBe(0);
    expect(collectRolledStreamIds([]).size).toBe(0);
  });

  it('多链滚动分别入集；二次滚动（a#roll1 再滚 a#roll1#roll2）两代前缀都入集', () => {
    const rolled = collectRolledStreamIds([
      makeMsg({ id: 'm1', streamSessionId: 'a#roll1' }),
      makeMsg({ id: 'm2', streamSessionId: 'a#roll1#roll2' }),
      makeMsg({ id: 'm3', streamSessionId: 'b#roll3' }),
    ]);
    expect([...rolled].sort()).toEqual(['a', 'a#roll1', 'b']);
  });

  it('形近后缀不误判（#rollback 等非纯数字尾缀不入集）', () => {
    expect(collectRolledStreamIds([makeMsg({ id: 'm1', streamSessionId: 'plan#rollback' })]).size).toBe(0);
  });
});

describe('receiptRowModel（设计 2026-11-26-autonomous-leader-continuous-reply §7.3：回执行四态定值表）', () => {
  it('receiptRowModel 表', () => {
    expect(receiptRowModel('completed', undefined, 0)).toMatchObject({ statusWord: '已返回', tone: 'success', icon: 'circle-check', summary: null, elapsedMs: null });
    expect(receiptRowModel('failed', undefined, 0)).toMatchObject({ statusWord: '失败', tone: 'error', icon: 'circle-x' });
    expect(receiptRowModel('cancelled', undefined, 0)).toMatchObject({ statusWord: '已中断', tone: 'neutral', icon: 'circle-slash' });
    expect(receiptRowModel('needs_input', undefined, 0)).toMatchObject({ statusWord: '待你裁决', tone: 'warning', icon: 'hourglass' });
  });

  it('摘要取任务行标题的首行（多行压首行）；没有任务行 → summary 为 null', () => {
    expect(receiptRowModel('completed', makeTask({ id: 't1', title: '修复回调\n第二行补充' }), 0).summary).toBe('修复回调');
    expect(receiptRowModel('completed', makeTask({ id: 't1', title: '' }), 0).summary).toBeNull();
  });

  it('耗时口径同 entryElapsedMs：终态界点定格（两段式验收），非执行态不随 now 增长', () => {
    const task = makeTask({ id: 't1', startedAt: 1_000, submittedAt: 1_000 + 125_000 });
    expect(receiptRowModel('completed', task, 999_999)).toMatchObject({ elapsedMs: 125_000 });
    // 终态且三界点全缺 → null（P3-R10 同纪律：缺数据不显示）
    expect(receiptRowModel('completed', makeTask({ id: 't1', startedAt: 1_000, status: 'completed' }), 999_999).elapsedMs).toBeNull();
  });
});

describe('formatElapsed / firstLine（从 SubAgentEntry 上移的呈现 helpers——条目与回执行共用）', () => {
  it('formatElapsed：「X分 Y秒」，秒补零（预览 A/B 组定值）', () => {
    expect(formatElapsed(125_000)).toBe('2分 05秒');
    expect(formatElapsed(0)).toBe('0分 00秒');
    expect(formatElapsed(754_000)).toBe('12分 34秒');
  });

  it('firstLine：取首个非空行；仅空白 → null（与条目摘要同纪律）', () => {
    expect(firstLine('修复回调\n第二行')).toBe('修复回调');
    expect(firstLine('  \n 修复回调 \n')).toBe('修复回调');
    expect(firstLine('  \n\t\n ')).toBeNull();
  });
});
