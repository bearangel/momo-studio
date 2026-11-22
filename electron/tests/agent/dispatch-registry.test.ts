// electron/tests/agent/dispatch-registry.test.ts
//
// v2.9 事件驱动 dispatch（spec 2026-09-24）：主进程 DispatchRegistry 单元测试。
// 纯逻辑模块 + fake clock——覆盖：
//   1. register：首注册 / 同链在途重复拒绝 / settle 后复用（round+1、状态重置）
//   2. heartbeat：仅 in_flight 链续命；settled / 未知链幂等 false
//   3. settle：completed / failed → done；needs_input → 裁决等待态（in_flight +
//      outcome='needs_input'，P2 裁决协议）；迟到回执幂等忽略（终态/等待态不覆盖）
//   4. cancel：在途 → cancelled；终态幂等；cancelled 恒不投递
//   5. markPmIdle + takeDeliverable：awaitWake 快照 / followup 恒投递 /
//      delivered 一次性 take / 非 followup 未快照不投递
//   6. sweepDead：阈值内不误杀；超阈值判死（fake clock 推进）
//   7. settled 容量驱逐（CHAIN_SETTLED_CAP）：最旧 settled 逐出、in_flight 永不逐出
//   8. markConsumed：内联消费置 delivered（settle 不覆盖）；takeNextDeliverable 不再取走
//   9. 级联原语（P0-B1）：cancelByPmStream / cancelBySession 回合·会话级联取消 /
//      listInFlight 在途视图（可选 session 过滤）/ findBySubStream 链级反查
import { describe, it, expect } from 'vitest';
import {
  DispatchRegistry,
  HEARTBEAT_DEAD_THRESHOLD_MS,
  CHAIN_SETTLED_CAP,
} from '../../src/main/agent/dispatch-registry';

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
    expect(h?.awaitWake).toBe(false);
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
    expect(h1?.awaitWake).toBe(true);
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

describe('DispatchRegistry 投递语义（markPmIdle / takeDeliverable）', () => {
  it('非 followup 链：PM 未空闲快照前 settle → 不投递（回合内 gather 消费模型）', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    reg.settle('T-1', 'completed', '答', 1);
    expect(reg.takeDeliverable('inst-pm')).toEqual([]);
  });

  it('非 followup 链：PM 空闲快照后 settle → 投递一次（delivered 幂等）', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    reg.markPmIdle('inst-pm');
    expect(reg.get('T-1')?.awaitWake).toBe(true);
    reg.settle('T-1', 'completed', '答', 1);
    const got = reg.takeDeliverable('inst-pm');
    expect(got).toHaveLength(1);
    expect(got[0]?.taskId).toBe('T-1');
    // take 语义：第二次取不再返回
    expect(reg.takeDeliverable('inst-pm')).toEqual([]);
  });

  it('followup 轮恒投递（无需空闲快照）；cancelled 恒不投递', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT, isFollowupRound: true });
    reg.settle('T-1', 'completed', '追答', 4);
    expect(reg.takeDeliverable('inst-pm')).toHaveLength(1);

    reg.register({ taskId: 'T-2', pmAssignmentId: 'inst-pm', subAssignmentId: 'inst-sub', sessionId: 'sess-1', isFollowupRound: true });
    reg.cancel('T-2');
    expect(reg.takeDeliverable('inst-pm')).toEqual([]);
  });

  it('markPmIdle 只影响该 PM 的链', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT });
    reg.register({ taskId: 'T-o', pmAssignmentId: 'inst-other', subAssignmentId: 'inst-sub', sessionId: 'sess-1', isFollowupRound: false });
    reg.markPmIdle('inst-other');
    expect(reg.get('T-1')?.awaitWake).toBe(false);
    expect(reg.get('T-o')?.awaitWake).toBe(true);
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

  it('已消费链 takeNextDeliverable 不再取走；未消费 followup 链仍可取（对照锁）', () => {
    const { reg } = mkRegistry();
    reg.register({ ...CHAIN_INPUT, isFollowupRound: true }); // 已消费链
    reg.register({ ...CHAIN_INPUT, taskId: 'T-2', isFollowupRound: true }); // 对照：未消费
    reg.markConsumed('T-1');
    reg.settle('T-1', 'completed', 'done', 5);
    reg.settle('T-2', 'completed', 'done', 5);
    expect(reg.takeNextDeliverable('inst-pm')?.taskId).toBe('T-2');
    expect(reg.takeNextDeliverable('inst-pm')).toBeUndefined();
  });
});

describe('DispatchRegistry markPmIdle 补投窗口（spec §6.2，A8 ack 丢失兜底）', () => {
  // 窗口语义：deliverSettledUndelivered 补投只翻「本回合窗口内」（completedAt >=
  // roundStartedAt）settle 的链——老回合遗留链零补投（修复 spring-mcp 重复轰炸：
  // forcedExit 补投把陈年 settled 链再次唤醒）。mkRegistry 的注入 clock 等价表达
  // brief 的 fake timers 方案（settle 用 this.nowFn()，clock.advance 即时间推进）。
  it('roundStartedAt 窗口：只翻本回合内 settle 的链——老链零补投、新链补投', () => {
    const { reg, clock } = mkRegistry();
    // 老回合链：completedAt = 1_000_000（早于窗口起点）
    reg.register({ taskId: 't-old', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's', isFollowupRound: false });
    reg.settle('t-old', 'completed', 'old');
    const roundStartedAt = clock.now() + 30_000; // 窗口起点：两条链 settle 时刻之间
    clock.advance(60_000);
    reg.register({ taskId: 't-new', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's', isFollowupRound: false });
    reg.settle('t-new', 'completed', 'new'); // completedAt = 1_060_000，窗口内
    reg.markPmIdle('pm', { deliverSettledUndelivered: true, roundStartedAt });
    expect(reg.get('t-old')?.awaitWake).toBe(false); // 老链零补投
    expect(reg.get('t-new')?.awaitWake).toBe(true); // 本回合链补投
  });

  it('roundStartedAt 缺省（0）保持 B4(i) 全量补投兼容；边界 completedAt === roundStartedAt 计入窗口（>=）', () => {
    const { reg } = mkRegistry();
    // 缺省窗口：不传 roundStartedAt → 全量补投（旧调用方语义不变）
    reg.register({ taskId: 't-a', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's', isFollowupRound: false });
    reg.settle('t-a', 'completed', 'a');
    reg.markPmIdle('pm', { deliverSettledUndelivered: true });
    expect(reg.get('t-a')?.awaitWake).toBe(true);

    // 边界：completedAt 恰等于 roundStartedAt → 计入（>=，窗口留在安全侧）
    reg.register({ taskId: 't-b', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's', isFollowupRound: false });
    reg.settle('t-b', 'completed', 'b'); // completedAt = 1_000_000
    reg.markPmIdle('pm', { deliverSettledUndelivered: true, roundStartedAt: 1_000_000 });
    expect(reg.get('t-b')?.awaitWake).toBe(true);
  });

  it('窗口只收紧 else-if 补投分支：in_flight → awaitWake 主路径不受窗口影响', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-flight', pmAssignmentId: 'pm', subAssignmentId: 'sub', sessionId: 's', isFollowupRound: false });
    reg.markPmIdle('pm', { deliverSettledUndelivered: true, roundStartedAt: 9_999_999 }); // 远期窗口
    expect(reg.get('t-flight')?.awaitWake).toBe(true); // 在途链照常置 awaitWake
  });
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
  it('cancelByPmStream：取消该 PM 流派生的全部在途链，返回清单；跨流/终态链不动', () => {
    const { reg } = mkRegistry();
    reg.register({ taskId: 't-a', pmAssignmentId: 'pm', subAssignmentId: 'sub1', sessionId: 's1', isFollowupRound: false, pmStreamSessionId: 'pm-ssi-1' });
    reg.register({ taskId: 't-b', pmAssignmentId: 'pm', subAssignmentId: 'sub2', sessionId: 's1', isFollowupRound: false, pmStreamSessionId: 'pm-ssi-2' });
    // 同流但已终态（done）——级联不动终态链
    reg.register({ taskId: 't-done', pmAssignmentId: 'pm', subAssignmentId: 'sub3', sessionId: 's1', isFollowupRound: false, pmStreamSessionId: 'pm-ssi-1' });
    reg.settle('t-done', 'completed', 'done', 0);

    expect(reg.cancelByPmStream('pm-ssi-1')).toEqual(['t-a']);
    expect(reg.get('t-a')?.status).toBe('cancelled');
    expect(reg.get('t-b')?.status).toBe('in_flight'); // 跨流不动
    expect(reg.get('t-done')?.status).toBe('done'); // 终态不动
    // 幂等：已取消 / 无匹配 → 空清单
    expect(reg.cancelByPmStream('pm-ssi-1')).toEqual([]);
    expect(reg.cancelByPmStream('pm-ssi-none')).toEqual([]);
  });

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
    expect(reg.takeDeliverable('pm')).toEqual([]);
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
