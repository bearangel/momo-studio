// electron/tests/agent/session-lane-claim.test.ts
//
// 会话车道同步占道（D20 / INV-2）：主 agent 的回合入口在派发前同步占道，
// 堵住「registerLane 后置于 executeTask resolve」造成的并发派发窗口。
// 占用按主 agent 计——别的 agent 的车道条目与占道标记都不挡（@ 其他成员照旧并行）。
// RouterService 夹具沿用 router-steer.test.ts 的 mkRunner / mkService 范式；
// 本文件不需要数据库（hasOpenCycle 等查询失败自兜底 {open:false}）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';
import { RouterService } from '../../src/main/agent/router-service';
import {
  registerLane,
  clearLaneIfMatch,
  getLane,
  tryClaimLane,
  hasLaneClaim,
  whenLaneRegistered,
  onLaneRegistered,
  __clearLaneForTest,
} from '../../src/main/agent/session-lane';

/** 等一个宏任务 tick：模拟 executeTask 的异步窗口（第二条消息要赶在
 * registerLane 之前到达，才能复现占道竞态） */
function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 最小 runner 桩（router-steer mkRunner 同族）：executeTask 记录最近一次收到的
 * 流 id 并按给定行为异步落定；steer 缺省恒 true（通道活），可替换实现 */
function mockRunner(opts: {
  /** 覆盖 executeTask 行为；缺省等一个 tick 后以入参流 id 落定 */
  executeTask?: () => Promise<unknown>;
  /** 覆盖 steer 实现；缺省恒 true */
  steer?: (streamSessionId: string, body: string, context?: unknown) => boolean;
} = {}): {
  runner: AgentRunner;
  readonly lastStreamSessionId: string;
  executeTask: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
} {
  const state = { lastStreamSessionId: '' };
  const steer = vi.fn(opts.steer ?? ((): boolean => true));
  const executeTask = vi.fn(async (task: TaskConfig): Promise<{ streamSessionId: string }> => {
    state.lastStreamSessionId = task.streamSessionId;
    if (opts.executeTask) {
      await opts.executeTask();
    } else {
      await nextTick();
    }
    return { streamSessionId: task.streamSessionId };
  });
  const runner = {
    steer,
    executeTask,
    abortTasksBySession: vi.fn((): boolean => false),
  } as unknown as AgentRunner;
  return {
    runner,
    get lastStreamSessionId(): string {
      return state.lastStreamSessionId;
    },
    executeTask,
    steer,
  };
}

const runners = new Map<string, AgentRunner>();

/** RouterService 构造（与 router-steer.test.ts 既有用法对齐：runners + dispatcher） */
function mkService(runner: AgentRunner): RouterService {
  runners.set('a', runner);
  return new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });
}

beforeEach(() => {
  runners.clear();
  __clearLaneForTest();
});

describe('会话车道同步占道（routeUserChat 派发前）', () => {
  it('两条用户消息前后脚到达只开一个回合', async () => {
    const h = mockRunner({ executeTask: () => nextTick() });
    const router = mkService(h.runner);
    const p1 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第一条' });
    const p2 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第二条' });
    await Promise.all([p1, p2]);
    expect(h.executeTask).toHaveBeenCalledTimes(1);
    // 第二条等车道登记完成后注入第一回合（steer 六参：流 id / 正文 / 上下文 /
    // 缺省 / 缺省 / 回应义务——2026-12-16 R1 起 a 步用户 steer 带 respond）
    expect(h.steer).toHaveBeenCalledWith(h.lastStreamSessionId, '第二条', undefined, undefined, undefined, {
      respond: true,
    });
  });

  it('占道在派发失败时释放', async () => {
    const h = mockRunner({ executeTask: () => Promise.reject(new Error('启动失败')) });
    const router = mkService(h.runner);
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '一' }).catch(() => undefined);
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '二' }).catch(() => undefined);
    expect(h.executeTask).toHaveBeenCalledTimes(2);
  });

  it('无周期的单 agent 会话：第一回合结束后第二条消息照常开新回合', async () => {
    const h = mockRunner({ executeTask: async () => undefined });
    const router = mkService(h.runner);
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '一' });
    clearLaneIfMatch('s', h.lastStreamSessionId); // 模拟第一回合收尾
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '二' });
    expect(h.executeTask).toHaveBeenCalledTimes(2);
  });

  it('registerLane 唤醒等待方并清除占道', async () => {
    const release = tryClaimLane('s', 'a');
    expect(release).not.toBeNull();
    expect(tryClaimLane('s', 'a')).toBeNull();
    const waiting = whenLaneRegistered('s', 'a');
    registerLane('s', { taskId: null, streamSessionId: 'ssi', assignmentId: 'a' });
    await waiting;
    expect(tryClaimLane('s', 'a')).toBeNull(); // 车道已登记，仍不可再占
  });

  it('别的 agent 的车道条目与占道标记都不挡本 agent 派发（@ 其他成员照旧并行）', async () => {
    const h = mockRunner();
    const router = mkService(h.runner);

    // 形态一：另一个 agent 的车道条目在场
    registerLane('s', { taskId: null, streamSessionId: 'ssi-other', assignmentId: 'b' });
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '问一下' });
    expect(h.executeTask).toHaveBeenCalledTimes(1);
    expect(h.steer).not.toHaveBeenCalled();

    __clearLaneForTest();

    // 形态二：另一个 agent 的占道标记在场
    const releaseOther = tryClaimLane('s', 'b');
    expect(releaseOther).not.toBeNull();
    await router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '再问一下' });
    expect(h.executeTask).toHaveBeenCalledTimes(2);
    expect(h.steer).not.toHaveBeenCalled();
    releaseOther?.();
  });

  it('死通道条目 + 本 agent 在途派发 → 收掉死条目，等登记后注入新回合', async () => {
    const h = mockRunner({ steer: (ssi: string) => ssi !== 'ssi-dead' });
    const router = mkService(h.runner);
    // 上一回合的流已收场但条目还没被清（死条目）
    registerLane('s', { taskId: null, streamSessionId: 'ssi-dead', assignmentId: 'a' });
    const p1 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第一条' });
    const p2 = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '第二条' });
    await Promise.all([p1, p2]);
    // 死条目被收掉：两条消息只开一个回合，第二条注入第一条的流
    expect(h.executeTask).toHaveBeenCalledTimes(1);
    expect(h.steer).toHaveBeenCalledWith(h.lastStreamSessionId, '第二条', undefined, undefined, undefined, {
      respond: true,
    });
    expect(getLane('s')?.streamSessionId).toBe(h.lastStreamSessionId);
  });

  it('3 趟仍占不到道 → 回落直接派发（消息不丢）', async () => {
    // 模拟一次永不登记的在途派发持有占道
    let release = tryClaimLane('s', 'a');
    expect(release).not.toBeNull();
    const h = mockRunner();
    const router = mkService(h.runner);
    const p = router.routeUserChat({ sessionId: 's', assignmentId: 'a', body: '独占' });
    // 连续两轮「release() 之后立刻重新 tryClaimLane」——等待方被唤醒时占道
    // 又被持有，烧掉重试预算；第 3 趟回落直接派发
    void (async () => {
      release?.();
      release = tryClaimLane('s', 'a');
      await nextTick(); // 让等待方进入下一趟并重新挂到 whenLaneRegistered
      release?.();
      release = tryClaimLane('s', 'a');
      await nextTick();
      release?.();
    })();
    await p;
    expect(h.executeTask).toHaveBeenCalledTimes(1);
    expect(h.steer).not.toHaveBeenCalled();
    expect(getLane('s')?.streamSessionId).toBe(h.lastStreamSessionId);
  });
});

describe('占道等待与登记通知（session-lane 原语）', () => {
  it('等待方只被本 agent 的登记唤醒（别的 agent 的登记不唤醒）', async () => {
    const waiting = whenLaneRegistered('s', 'a');
    let woken = false;
    void waiting.then(() => {
      woken = true;
    });
    // 别的 agent 登记——不唤醒
    registerLane('s', { taskId: null, streamSessionId: 'ssi-b', assignmentId: 'b' });
    await nextTick();
    await nextTick();
    expect(woken).toBe(false);
    // 本 agent 登记——才完成
    registerLane('s', { taskId: null, streamSessionId: 'ssi-a', assignmentId: 'a' });
    await waiting;
    expect(woken).toBe(true);
  });

  it('onLaneRegistered：登记时通知、退订后不再通知、监听方抛错不影响登记', () => {
    const seen: string[] = [];
    const unsubscribe = onLaneRegistered((sessionId, entry) => {
      seen.push(`${sessionId}:${entry.streamSessionId}`);
    });
    registerLane('s', { taskId: null, streamSessionId: 'ssi-1', assignmentId: 'a' });
    expect(seen).toEqual(['s:ssi-1']);

    unsubscribe();
    registerLane('s', { taskId: null, streamSessionId: 'ssi-2', assignmentId: 'a' });
    expect(seen).toEqual(['s:ssi-1']);
    expect(getLane('s')?.streamSessionId).toBe('ssi-2');

    const unsubscribeThrowing = onLaneRegistered(() => {
      throw new Error('监听方故障');
    });
    registerLane('s', { taskId: null, streamSessionId: 'ssi-3', assignmentId: 'a' });
    expect(getLane('s')?.streamSessionId).toBe('ssi-3'); // 登记不受监听方抛错影响
    unsubscribeThrowing();
  });

  it('迟到的释放不清掉后来登记的占道（令牌比对）', () => {
    const releaseFirst = tryClaimLane('s', 'a');
    expect(releaseFirst).not.toBeNull();
    releaseFirst?.();
    const releaseSecond = tryClaimLane('s', 'a');
    expect(releaseSecond).not.toBeNull();
    releaseFirst?.(); // 迟到的释放
    expect(hasLaneClaim('s', 'a')).toBe(true);
    releaseSecond?.();
    expect(hasLaneClaim('s', 'a')).toBe(false);
  });
});
