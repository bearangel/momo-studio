// electron/tests/agent/router-steer.test.ts
//
// routeUserChat steer 分流（v2.3 spec §5.1）：活跃期手输注入，空闲正常派发
// 2026-12-16 用户插话回应义务（设计 2026-12-16-user-interjection-response R1 / R6）：
// a 步用户 steer 带 respond、叫起回合撞车不带、注入成功记一条 info
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import { RouterService } from '../../src/main/agent/router-service';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { logger } from '../../src/main/logger';

/** 最小 runner 桩：steer / executeTask 可分别断言 */
function mkRunner() {
  return {
    steer: vi.fn(() => true),
    executeTask: vi.fn(async () => ({ streamSessionId: 's-new' })),
    abortTasksBySession: vi.fn(() => false),
  };
}

const runners = new Map<string, AgentRunner>();

/** RouterService 构造（与 router-service.test.ts 既有用法对齐：runners + dispatcher） */
function mkService(): RouterService {
  return new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });
}

beforeEach(() => {
  runners.clear();
  __clearLaneForTest();
});

describe('routeUserChat steer 分流', () => {
  it('车道占用且目标 runner 匹配 → steer 注入，不派发新流', async () => {
    const runner = mkRunner();
    runners.set('asg-1', runner as unknown as AgentRunner);
    registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-1' });

    await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-1', body: '补充：用 pnpm' });

    // v2.11：steer 签名加第 3 参 context（无上下文时为 undefined——恒传）；
    // 2026-12-16 用户插话回应义务（R1，调用点矩阵第 2 行）：a 步 steer 恒六参——
    // 第 3 参上下文缺省为 undefined、第 4 / 5 参缺省、第 6 参显式带 respond
    expect(runner.steer).toHaveBeenCalledWith('s-a', '补充：用 pnpm', undefined, undefined, undefined, {
      respond: true,
    });
    expect(runner.executeTask).not.toHaveBeenCalled();
  });

  it('叫起回合（turnKind: wake）撞上在跑回合 → steer 仍是三参、无 respond，且不记「用户消息已注入当前回合」', async () => {
    const runner = mkRunner();
    runners.set('asg-1', runner as unknown as AgentRunner);
    registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-1' });

    // R6 反向锁：注入成功的 info 文案说的是用户消息——叫起回合不是用户插话，
    // 注入成功也不记（上方正向用例锁普通插话必记；此处锁叫起必不记）
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      // 入参形状与 wakeLeader 撞车时交给共享占道循环的一致（收尾提醒 / 超时收尾
      // 的叫起——不是用户插话，设计 2026-12-16 调用点矩阵第 2 行「叫起回合否」）
      await mkService().routeUserChat({
        sessionId: 'room-1', assignmentId: 'asg-1', body: '【收尾提醒】请汇总', turnKind: 'wake',
      });

      expect(runner.steer).toHaveBeenCalledTimes(1);
      expect(runner.steer).toHaveBeenCalledWith('s-a', '【收尾提醒】请汇总', undefined);
      expect((runner.steer.mock.calls[0] as unknown[]).length).toBe(3);
      expect(runner.executeTask).not.toHaveBeenCalled();
      expect(
        infoSpy.mock.calls.some(
          (c) => typeof c[0] === 'string' && c[0].startsWith('用户消息已注入当前回合'),
        ),
      ).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('注入成功记一条 info：用户消息已注入当前回合（带 sessionId / streamSessionId）', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const runner = mkRunner();
      runners.set('asg-1', runner as unknown as AgentRunner);
      registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-1' });

      await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-1', body: '补充：用 pnpm' });

      // R6 可观测性：文案逐字、字段只有会话与流
      expect(infoSpy).toHaveBeenCalledWith('用户消息已注入当前回合', {
        sessionId: 'room-1',
        streamSessionId: 's-a',
      });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('注入失败（死通道）不记「用户消息已注入当前回合」', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const runner = mkRunner();
      runner.steer = vi.fn(() => false);
      runners.set('asg-1', runner as unknown as AgentRunner);
      registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-1' });

      await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-1', body: '流刚结束' });

      expect(infoSpy).not.toHaveBeenCalledWith('用户消息已注入当前回合', expect.anything());
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('车道空闲 → 正常派发（现有行为不变）', async () => {
    const runner = mkRunner();
    runners.set('asg-1', runner as unknown as AgentRunner);

    await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-1', body: '新问题' });

    expect(runner.executeTask).toHaveBeenCalledTimes(1);
    expect(runner.steer).not.toHaveBeenCalled();
  });

  it('车道被占但目标是另一 runner（@ 其他成员）→ 正常派发', async () => {
    const leader = mkRunner();
    const other = mkRunner();
    runners.set('asg-leader', leader as unknown as AgentRunner);
    runners.set('asg-other', other as unknown as AgentRunner);
    registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-leader' });

    await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-other', body: '问你一下' });

    expect(other.executeTask).toHaveBeenCalledTimes(1);
    expect(leader.steer).not.toHaveBeenCalled();
  });

  it('systemKickoff 消息不做 steer（车道注册覆盖语义归 Task 3）', async () => {
    const runner = mkRunner();
    runners.set('asg-1', runner as unknown as AgentRunner);
    registerLane('room-1', { taskId: 'T-manual', streamSessionId: 's-a', assignmentId: 'asg-1' });

    await mkService().routeUserChat({
      sessionId: 'room-1', assignmentId: 'asg-1', body: '【任务启动】#T-2',
      systemKickoff: true, sourceTaskId: 'T-2',
    });

    expect(runner.steer).not.toHaveBeenCalled();
    expect(runner.executeTask).toHaveBeenCalledTimes(1);
  });

  it('steer 发送失败（死通道）→ 回退正常派发（spec §5.4）', async () => {
    const runner = mkRunner();
    runner.steer = vi.fn(() => false);
    runners.set('asg-1', runner as unknown as AgentRunner);
    registerLane('room-1', { taskId: 'T-1', streamSessionId: 's-a', assignmentId: 'asg-1' });

    await mkService().routeUserChat({ sessionId: 'room-1', assignmentId: 'asg-1', body: '流刚结束' });

    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(runner.executeTask).toHaveBeenCalledTimes(1);
  });
});
