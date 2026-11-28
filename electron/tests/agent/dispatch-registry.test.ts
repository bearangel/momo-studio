// electron/tests/agent/dispatch-registry.test.ts
//
// v2.9 事件驱动 dispatch（spec 2026-09-24）：主进程 DispatchRegistry 单元测试。
// 纯逻辑模块 + fake clock——覆盖：
//   1. register：首注册 / 同链在途重复拒绝 / settle 后复用（round+1、状态重置）
//   2. heartbeat：仅 in_flight 链续命；settled / 未知链幂等 false
//   3. settle：completed / failed → done；needs_input → 裁决等待态（in_flight +
//      outcome='needs_input'，P2 裁决协议）；迟到回执幂等忽略（终态/等待态不覆盖）
//   4. cancel：在途 → cancelled；终态幂等；cancelled 恒不投递
//   （2026-11-26 投递队列接线：markPmIdle / takeNextDeliverable / requeueUndelivered
//    / awaitWake 随补投机器退役——落行与投递去重改由 RouterService.deliverReceipt
//    与 ReceiptDelivery 承担，原 5/8 项的用例同步退役或收窄）
//   5. sweepDead：阈值内不误杀；超阈值判死（fake clock 推进）
//   6. settled 容量驱逐（CHAIN_SETTLED_CAP）：最旧 settled 逐出、in_flight 永不逐出
//   7. markConsumed：内联消费置 delivered（settle 不覆盖）
//   8. 级联原语（P0-B1）：cancelBySession 会话级联取消（回合级 cancelByPmStream
//      已随 P4 清场退役——生产零消费）/
//      listInFlight 在途视图（可选 session 过滤）/ findBySubStream 链级反查
//   9. 出口监听（并发上限 spec 2026-11-28 §5.5）：5 个出口逐链触发一次；
//      needs_input / heartbeat 与幂等路径零触发；监听器抛错就地隔离
//      （logger.error 记痕，不抛穿——状态已翻转后抛错会断掉回执投递路径）
//  10. 排队标记（并发上限 spec 2026-11-28 §5.7）：markQueued 仅在途可标 /
//      clearQueued 双刷计时基准（fake clock）/ sweepDead 排队豁免与出队重计 /
//      listInFlight 透传 queued（仅 true 时携带）/ 复用链重置 queued
import { describe, it, expect, vi } from 'vitest';
import {
  DispatchRegistry,
  HEARTBEAT_DEAD_THRESHOLD_MS,
  CHAIN_SETTLED_CAP,
  type ChainExit,
} from '../../src/main/agent/dispatch-registry';
import { logger } from '../../src/main/logger';

/** fake clock：手动推进的毫秒计数器 */
function mkClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

function mkRegistry(start = 1_000_000): { reg: DispatchRegistry; clock: ReturnType<typeof mkClock> } {
  const clock = mkClock(start);
  return { reg: new DispatchRegistry({ now: clock.now }), clock };
}

const CHAIN_INPUT = {
  taskId: 'T-1',
  pmAssignmentId: 'inst-pm',
  subAssignmentId: 'inst-sub',
  sessionId: 'sess-1',
  isFollowupRound: false,
} as const;

describe('DispatchRegistry register', () => {
  it('首注册 → in_flight、round=1、lastHeartbeatAt=startedAt', () => {
    const { reg } = mkRegistry();
    expect(reg.register({ ...CHAIN_INPUT })).toBe(true);
    const h = reg.get('T-1');
    expect(h?.status).toBe('in_flight');
    expect(h?.round).toBe(1);
    expect(h?.lastHeartbeatAt).toBe(h?.startedAt);
  });

  it('同链在途重复注册 → false（重复轮拒绝）；settle 后复用 → true 且 round+1、状态重置', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    expect(reg.register({ ...CHAIN_INPUT, isFollowupRound: true })).toBe(false);

    reg.settle('T-1', 'completed', '答', 3);
    expect(reg.register({ ...CHAIN_INPUT, isFollowupRound: true })).toBe(true);
    const h = reg.get('T-1');
    expect(h?.status).toBe('in_flight');
    expect(h?.round).toBe(2);
    expect(h?.isFollowupRound).toBe(true);
    expect(h?.body).toBeUndefined();
    expect(h?.delivered).toBe(false);
  });
});

describe('DispatchRegistry heartbeat / settle / cancel', () => {
  it('heartbeat 仅 in_flight 生效；推进时钟后 lastHeartbeatAt 更新', () => {
    const { reg, clock } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    clock.advance(30_000);
    expect(reg.heartbeat('T-1')).toBe(true);
    expect(reg.get('T-1')?.lastHeartbeatAt).toBe(1_030_000);

    reg.settle('T-1', 'completed', '答', 0);
    expect(reg.heartbeat('T-1')).toBe(false);
    expect(reg.heartbeat('T-unknown')).toBe(false);
  });

  it('settle：needs_input → 裁决等待态（in_flight + outcome）；迟到/重复回执幂等忽略（等待态不覆盖）', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    const h1 = reg.settle('T-1', 'needs_input', '需要输入', 2);
    // P2 裁决协议：链不进 done——保持 in_flight 等待队长拍板 followup 接管
    expect(h1?.status).toBe('in_flight');
    expect(h1?.outcome).toBe('needs_input');
    expect(h1?.body).toBe('需要输入');
    expect(h1?.toolCallsUsed).toBe(2);

    // 等待期间迟到终态 / 重复 needs_input 回执一律幂等忽略
    expect(reg.settle('T-1', 'completed', '迟到', 9)).toBeUndefined();
    expect(reg.settle('T-1', 'needs_input', '重复', 9)).toBeUndefined();
    const h = reg.get('T-1');
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBe('needs_input');
    expect(h?.body).toBe('需要输入');
  });

  it('cancel：在途 → cancelled；已终态幂等 undefined', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    expect(reg.cancel('T-1')?.status).toBe('cancelled');
    expect(reg.cancel('T-1')).toBeUndefined();
    expect(reg.settle('T-1', 'completed', '迟到', 0)).toBeUndefined();
  });
});

describe('DispatchRegistry markConsumed（spec §6.1 内联消费 = 已投递）', () => {
  it('在途链 markConsumed → delivered=true；settle 不覆盖该标志；不存在句柄 no-op 不抛错', () => {
    const { reg } = mkRegistry();
    expect(reg.register({ ...CHAIN_INPUT })).toBe(true);
    reg.markConsumed('T-1'); // 在途即可置（settle 不覆盖 delivered）
    expect(reg.get('T-1')?.delivered).toBe(true);
    reg.settle('T-1', 'completed', 'done', 5);
    expect(reg.get('T-1')?.delivered).toBe(true);
    reg.markConsumed('T-1'); // 已结算链重复消费幂等
    expect(reg.get('T-1')?.delivered).toBe(true);
    expect(() => reg.markConsumed('t-evicted')).not.toThrow(); // 迟到/被驱逐 no-op
  });

  // 「已消费链 takeNextDeliverable 不再取走」用例随补投机器（takeNextDeliverable）
  // 退役——delivered 标志的置位与幂等面已由上一用例锁定；投递去重现由
  // ReceiptDelivery 按 (taskId, round, status) 三元组承担（AL-R16）。
});

describe('DispatchRegistry sweepDead（fake clock）', () => {
  it('阈值内不误杀；超阈值判死（outcome=failed + reason 文案）', () => {
    const { reg, clock } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });

    // 恰好等于阈值：不判死（严格大于判死——边界留在安全侧）
    clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS);
    expect(reg.sweepDead()).toEqual([]);

    clock.advance(1);
    const dead = reg.sweepDead();
    expect(dead).toHaveLength(1);
    expect(dead[0]?.taskId).toBe('T-1');
    expect(dead[0]?.pmAssignmentId).toBe('inst-pm');
    expect(dead[0]?.reason).toContain('心跳超时');
    expect(reg.get('T-1')?.outcome).toBe('failed');
  });

  it('心跳续命防误杀：阈值内持续 heartbeat → 永不判死', () => {
    const { reg, clock } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    for (let i = 0; i < 10; i++) {
      clock.advance(60_000);
      expect(reg.heartbeat('T-1')).toBe(true);
      expect(reg.sweepDead()).toEqual([]);
    }
  });
});

describe('DispatchRegistry settled 容量驱逐', () => {
  it('settled 超 CHAIN_SETTLED_CAP → 最旧 settled 逐出；in_flight 永不逐出', () => {
    const { reg } = mkRegistry();
    // 先留一条 in_flight（绝不可被驱逐）
    reg.register({ taskId: 'T-keep-inflight', pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: 's', isFollowupRound: false });
    // 灌满 CAP+1 条 settled
    for (let i = 0; i <= CHAIN_SETTLED_CAP; i++) {
      const id = `T-settled-${String(i).padStart(3, '0')}`;
      reg.register({ taskId: id, pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: 's', isFollowupRound: false });
      reg.settle(id, 'completed', 'x', 0);
    }
    // 最旧一条（T-settled-000）已被逐出；其余与新 settle 可查
    expect(reg.get('T-settled-000')).toBeUndefined();
    expect(reg.get(`T-settled-${String(CHAIN_SETTLED_CAP).padStart(3, '0')}`)).toBeDefined();
    expect(reg.get('T-keep-inflight')?.status).toBe('in_flight');
  });
});

describe('DispatchRegistry 级联原语（P0-B1，spec §7.3/§7.5/§7.6/§9）', () => {
  it('cancelBySession：session 维度同构取消；幂等；cancelled 恒不投递、迟到回执不覆盖', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-s1a', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's1', isFollowupRound: true });
    reg.register({ taskId: 't-s1b', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's1', isFollowupRound: false });
    reg.register({ taskId: 't-s2', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's2', isFollowupRound: false });

    expect(reg.cancelBySession('s1').sort()).toEqual(['t-s1a', 't-s1b']);
    expect(reg.get('t-s1a')?.status).toBe('cancelled');
    expect(reg.get('t-s1b')?.status).toBe('cancelled');
    expect(reg.get('t-s2')?.status).toBe('in_flight'); // 跨会话不动
    // 幂等：非在途不重复取消
    expect(reg.cancelBySession('s1')).toEqual([]);
    // cancelled 恒不投递（followup 轮也拦下）+ 迟到回执不覆盖 cancelled
    expect(reg.settle('t-s1a', 'completed', '迟到', 0)).toBeUndefined();
    expect(reg.get('t-s1a')?.outcome).toBeUndefined();
  });

  it('listInFlight：只列 in_flight；可选按 session 过滤；快照仅含视图字段（内部态不外泄）', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-1', pmAssignmentId: 'pm', subAssignmentId: 'sub1', sessionId: 's1', isFollowupRound: false, subStreamSessionId: 'sub-ssi-1', pmStreamSessionId: 'pm-ssi-1' });
    reg.register({ taskId: 't-2', pmAssignmentId: 'pm', subAssignmentId: 'sub2', sessionId: 's2', isFollowupRound: false });
    reg.settle('t-2', 'completed', 'done', 0);
    reg.register({ taskId: 't-3', pmAssignmentId: 'pm', subAssignmentId: 'sub3', sessionId: 's2', isFollowupRound: false });
    reg.cancel('t-3');

    const all = reg.listInFlight();
    expect(all).toHaveLength(1);
    expect(all[0]).toEqual({
      taskId: 't-1',
      round: 1,
      sessionId: 's1',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub1',
      subStreamSessionId: 'sub-ssi-1',
      pmStreamSessionId: 'pm-ssi-1',
      startedAt: expect.any(Number),
    });

    expect(reg.listInFlight('s1')).toHaveLength(1);
    expect(reg.listInFlight('s2')).toEqual([]); // s2 仅剩 settled/cancelled
    expect(reg.listInFlight('s-none')).toEqual([]);
  });

  it('findBySubStream：命中返回链句柄；未命中 undefined；链 settled 后仍可反查（调用方判状态）', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-1', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's1', isFollowupRound: false, subStreamSessionId: 'sub-ssi-1' });
    const hit = reg.findBySubStream('sub-ssi-1');
    expect(hit?.taskId).toBe('t-1');
    expect(hit?.sessionId).toBe('s1');
    expect(reg.findBySubStream('sub-ssi-none')).toBeUndefined();

    reg.settle('t-1', 'completed', 'done', 0);
    expect(reg.findBySubStream('sub-ssi-1')?.status).toBe('done');
  });
});

describe('DispatchRegistry 出口监听（并发上限 spec 2026-11-28 §5.5）', () => {
  /** 5 个出口的驱动步骤——真实调用各出口方法（状态真正翻转），exit 为监听器应收到的出口类别 */
  const EXIT_CASES: Array<{
    case: string;
    exit: ChainExit;
    act: (reg: DispatchRegistry, clock: ReturnType<typeof mkClock>) => void;
  }> = [
    {
      case: 'settle-completed',
      exit: 'settle',
      act: (reg) => {
        reg.settle('T-1', 'completed', '答', 1);
      },
    },
    {
      case: 'settle-failed',
      exit: 'settle',
      act: (reg) => {
        reg.settle('T-1', 'failed', '败', 1);
      },
    },
    {
      case: 'user_stop',
      exit: 'user_stop',
      act: (reg) => {
        reg.settleUserStop('T-1', '停');
      },
    },
    {
      case: 'cancel',
      exit: 'cancel',
      act: (reg) => {
        reg.cancel('T-1');
      },
    },
    {
      case: 'session_cancel',
      exit: 'session_cancel',
      act: (reg) => {
        reg.cancelBySession('sess-1');
      },
    },
    {
      case: 'dead',
      exit: 'dead',
      act: (reg, clock) => {
        clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS + 1);
        reg.sweepDead();
      },
    },
  ];

  it.each(EXIT_CASES.map((c) => [c.case]))('出口 %s 触发监听一次', (testCase) => {
    const { reg, clock } = mkRegistry();
    const calls: Array<[string, ChainExit]> = [];
    reg.setExitListener((taskId, exit) => {
      calls.push([taskId, exit]);
    });
    reg.register({ ...CHAIN_INPUT });

    const c = EXIT_CASES.find((x) => x.case === testCase)!;
    c.act(reg, clock);
    expect(calls).toEqual([['T-1', c.exit]]);
  });

  it('needs_input 与 heartbeat 不触发监听（链保持 in_flight，不是出口）', () => {
    const { reg } = mkRegistry();
    const calls: Array<[string, ChainExit]> = [];
    reg.setExitListener((taskId, exit) => {
      calls.push([taskId, exit]);
    });
    reg.register({ ...CHAIN_INPUT });

    expect(reg.heartbeat('T-1')).toBe(true);
    const h = reg.settle('T-1', 'needs_input', '需要裁决', 0);
    expect(h?.status).toBe('in_flight'); // 裁决等待态：链未离开 in_flight
    expect(calls).toEqual([]);
  });

  it('对已不在途的链再调用不触发监听（幂等早退路径零出口）', () => {
    const { reg } = mkRegistry();
    const calls: Array<[string, ChainExit]> = [];
    reg.setExitListener((taskId, exit) => {
      calls.push([taskId, exit]);
    });
    reg.register({ ...CHAIN_INPUT });
    reg.cancel('T-1'); // 唯一真出口
    expect(calls).toEqual([['T-1', 'cancel']]);

    // 此后全部幂等 / 早退调用：不新增回调
    expect(reg.cancel('T-1')).toBeUndefined(); // 已 cancelled
    expect(reg.settle('T-1', 'completed', '迟到', 0)).toBeUndefined(); // 已 cancelled
    expect(reg.settleUserStop('T-1', '迟到')).toBeUndefined(); // 已 cancelled
    expect(reg.settle('T-none', 'failed', '未知链', 0)).toBeUndefined(); // 链不存在
    expect(reg.cancelBySession('sess-1')).toEqual([]); // 无在途可取消
    expect(reg.sweepDead()).toEqual([]); // 无死链

    // needs_input 等待态被终态回执命中：settle 早退 undefined，同样不是出口
    reg.register({ taskId: 'T-ni', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 'sess-1', isFollowupRound: false });
    reg.settle('T-ni', 'needs_input', '等', 0);
    expect(reg.settle('T-ni', 'completed', '等待态不被覆盖', 0)).toBeUndefined();

    expect(calls).toEqual([['T-1', 'cancel']]);
  });

  it('监听器抛错被就地隔离：各出口照常返回句柄、状态照常翻转，logger.error 记痕（带 taskId 与 exit）', () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const { reg, clock } = mkRegistry();
      reg.setExitListener(() => {
        throw new Error('监听器炸了');
      });
      for (const [i, sessionId] of ['sess-1', 'sess-1', 'sess-1', 'sess-1', 'sess-2'].entries()) {
        reg.register({ taskId: `T-${i + 1}`, pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId, isFollowupRound: false });
      }

      expect(reg.settle('T-1', 'completed', '答', 0)?.status).toBe('done');
      expect(reg.settleUserStop('T-2', '停')?.userStopped).toBe(true);
      expect(reg.cancel('T-3')?.status).toBe('cancelled');
      expect(reg.cancelBySession('sess-1')).toEqual(['T-4']); // T-5 在另一会话不受牵连
      clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS + 1);
      expect(reg.sweepDead()).toHaveLength(1); // T-5 照常判死

      // 5 个出口各记痕一次，taskId / exit 入日志上下文
      expect(errorSpy).toHaveBeenCalledTimes(5);
      const loggedExits = errorSpy.mock.calls.map((call) => (call[1] as { exit: ChainExit }).exit);
      expect(loggedExits.sort()).toEqual(['cancel', 'dead', 'session_cancel', 'settle', 'user_stop']);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('setExitListener(null) 注销后不再触发；重复注册为替换不叠加', () => {
    const { reg } = mkRegistry();
    const first: Array<[string, ChainExit]> = [];
    reg.setExitListener((taskId, exit) => {
      first.push([taskId, exit]);
    });
    reg.register({ ...CHAIN_INPUT });
    reg.cancel('T-1');
    expect(first).toEqual([['T-1', 'cancel']]);

    reg.setExitListener(null);
    reg.register({ ...CHAIN_INPUT, isFollowupRound: true });
    reg.cancel('T-1');
    expect(first).toEqual([['T-1', 'cancel']]); // 无新增

    const second: Array<[string, ChainExit]> = [];
    reg.setExitListener((taskId, exit) => {
      second.push([taskId, exit]);
    });
    reg.register({ ...CHAIN_INPUT, isFollowupRound: true });
    reg.cancel('T-1');
    expect(second).toEqual([['T-1', 'cancel']]);
    expect(first).toEqual([['T-1', 'cancel']]); // 旧监听器不再被调（替换不叠加）
  });
});

describe('DispatchRegistry 排队标记（并发上限 spec 2026-11-28 §5.7）', () => {
  it('markQueued：在途链 → true；链不存在 / 已落定 → false 且不改任何东西', () => {
    const { reg } = mkRegistry();
    expect(reg.markQueued('T-none')).toBe(false);

    reg.register({ ...CHAIN_INPUT });
    expect(reg.markQueued('T-1')).toBe(true);
    expect(reg.get('T-1')?.queued).toBe(true);

    reg.settle('T-1', 'completed', '答', 0);
    // 已落定链句柄保留 queued 值（不清理——listInFlight 只列在途）
    expect(reg.get('T-1')?.queued).toBe(true);
    // 已落定再 markQueued → false，且保留原值（不改任何东西，而非错置 false）
    expect(reg.markQueued('T-1')).toBe(false);
    expect(reg.get('T-1')?.queued).toBe(true);
  });

  it('clearQueued：链存在 → 置 false 并把 lastHeartbeatAt / startedAt 刷为当前时刻；链不存在 → false', () => {
    const { reg, clock } = mkRegistry();
    expect(reg.clearQueued('T-none')).toBe(false);

    reg.register({ ...CHAIN_INPUT }); // 注册 @ t=1_000_000
    reg.markQueued('T-1');
    clock.advance(200_000); // 排队 200 秒
    expect(reg.clearQueued('T-1')).toBe(true); // 出队 @ t=1_200_000

    const h = reg.get('T-1')!;
    expect(h.queued).toBe(false);
    // 双刷（注入时钟）：静默基准从出队重计；已运行从出队起算（排队时间不算执行时长）
    expect(h.lastHeartbeatAt).toBe(1_200_000);
    expect(h.startedAt).toBe(1_200_000);
  });

  it('sweepDead 跳过排队中的链（静默远超阈值也不判死）；clearQueued 之后重新计时、超阈值照常判死', () => {
    const { reg, clock } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    reg.markQueued('T-1');

    clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS * 2); // 排队期静默远超 3 分钟阈值
    expect(reg.sweepDead()).toEqual([]); // 排队豁免：无心跳是排队常态，不判死

    reg.clearQueued('T-1'); // 出队——静默基准从此刻重计
    clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS); // 恰好阈值：不判死（与现有边界口径一致）
    expect(reg.sweepDead()).toEqual([]);

    clock.advance(1); // 超阈值 1ms
    const dead = reg.sweepDead();
    expect(dead).toHaveLength(1);
    expect(dead[0]?.taskId).toBe('T-1');
    expect(reg.get('T-1')?.outcome).toBe('failed');
  });

  it('listInFlight 透传 queued：排队链快照带 queued:true；非排队链不带该字段（仅 true 时携带）', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-1', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's1', isFollowupRound: false });
    reg.markQueued('t-1');
    reg.register({ taskId: 't-2', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's1', isFollowupRound: false });

    const views = reg.listInFlight('s1');
    expect(views[0]).toEqual({
      taskId: 't-1',
      round: 1,
      sessionId: 's1',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub',
      startedAt: expect.any(Number),
      queued: true,
    });
    expect(views[1]).toEqual({
      taskId: 't-2',
      round: 1,
      sessionId: 's1',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub',
      startedAt: expect.any(Number),
    });
    expect('queued' in views[1]!).toBe(false);
  });

  it('register 复用重置 queued：上一轮排队豁免不带入新轮（未排队直启路径无 clearQueued，必须在此复位）', () => {
    const { reg, clock } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    reg.markQueued('T-1');
    reg.cancel('T-1'); // 排队中被取消——句柄带 queued=true 落定（按裁定不清理）
    expect(reg.get('T-1')?.queued).toBe(true);

    reg.register({ ...CHAIN_INPUT, isFollowupRound: true }); // 队长 followup 复用链
    expect(reg.get('T-1')?.queued).toBeUndefined(); // 新轮未排队——豁免不得继承

    clock.advance(HEARTBEAT_DEAD_THRESHOLD_MS + 1);
    expect(reg.sweepDead()).toHaveLength(1); // 新轮不在豁免——静默照常判死
  });
});
