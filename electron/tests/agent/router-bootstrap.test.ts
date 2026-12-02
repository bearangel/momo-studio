// electron/tests/agent/router-bootstrap.test.ts
//
// RouterService lazy 启动器（router-bootstrap.ts）单元测试。
//
// 覆盖 6 个用例：
//   1. 首次调用：启动 RouterService + setBridgeRouter（内部事件桥注入）
//   2. 二次调用：no-op（currentRouterService 已存在）
//   3. runners.size === 0 也创建（Task 9 修复：router 携带 ensureRunner 自动拉起，
//      零 runner——用户停掉全部 agent 后重启——时 router 必须在位）
//   4. destroyRouterService：清理 + setBridgeRouter(null)
//   5. destroyRouterService 在 currentRouterService=null 时 no-op
//   6. AL-R21/F-1：生产停止钩子把 trigger 原样透传给 settleChainsOnAgentStop
//      （经真实 ensureRouterService 绑定的 lambda——此前该接线零覆盖，
//      钩子写死固定 trigger 也全绿）
//
// v2（P1 Task 5）：RouterService 注入目标由 sync-manager 的 setRouterService
// 改为 internal-event-bridge 的 setBridgeRouter（dispatch/task_reply 脱离 Matrix
// 传输），断言同步替换；sync-manager 侧导出保留但 router-bootstrap 不再调用。
//
// v2.0.1（spec §9）：TaskDispatcher pickup 链路砍除——router-bootstrap 不再
// 构造 TaskDispatcher，ensureRouterService 签名收敛为单参数（runners Map）。
//
// setBridgeRouter（internal-event-bridge）/ logger 全部 mock，
// 测试聚焦于 router-bootstrap 模块自身的状态机。
// RouterService 经 vi.mock 在模块级整体替换为记录型 fake（捕获每个实例——
// 钩子是 bootstrap 内部绑定的闭包，只能经实例方法观测透传结果），
// 全部用例的 handler 绑定都在 fake 上观测。

import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

// 记录 bootstrap 创建的 RouterService fake 实例（vi.hoisted 保证 mock 工厂可见）
const { fakeRouterInstances } = vi.hoisted(() => ({
  fakeRouterInstances: [] as Array<{
    settleChainsOnAgentStop: Mock;
    start: Mock;
    stop: Mock;
    routeEvent: Mock;
  }>,
}));

// Mock setBridgeRouter（internal-event-bridge 模块）避免模块级 router 状态污染
vi.mock('../../src/main/agent/internal-event-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/internal-event-bridge')>();
  return { ...actual, setBridgeRouter: vi.fn() };
});

// Mock logger（不输出噪声）
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// RouterService 换成记录型 fake：仅 bootstrap 用到的面（start / stop / routeEvent /
// settleChainsOnAgentStop）；setAgentStopHandler / notifyAgentStopped 等 handler
// 机制保持真实导出——用例 6 经真实 handler 观测 bootstrap lambda 的透传行为。
vi.mock('../../src/main/agent/router-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/router-service')>();
  class FakeRouterService {
    settleChainsOnAgentStop: Mock = vi.fn();
    start: Mock = vi.fn();
    stop: Mock = vi.fn();
    routeEvent: Mock = vi.fn();
    constructor(_opts: unknown) {
      fakeRouterInstances.push(this);
    }
  }
  return { ...actual, RouterService: FakeRouterService };
});

import {
  ensureRouterService,
  destroyRouterService,
  __resetRouterServiceForTest,
} from '../../src/main/agent/router-bootstrap';
import { notifyAgentStopped } from '../../src/main/agent/router-service';
import { setBridgeRouter } from '../../src/main/agent/internal-event-bridge';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

// 测试用 fake runner（不依赖真实 spawn）
function makeFakeRunner(id: string): AgentRunner {
  return {
    assignmentId: id,
    agentUserId: `agent-${id}`,
    workspaceId: 'ws-test',
    executeTask: vi.fn(),
    abortStream: vi.fn(),
    activeTaskCount: vi.fn().mockReturnValue(0),
    notifyTaskReply: vi.fn(),
    destroy: vi.fn(),
  } as unknown as AgentRunner;
}

describe('router-bootstrap (Task 1)', () => {
  beforeEach(() => {
    __resetRouterServiceForTest();
    fakeRouterInstances.length = 0;
    vi.clearAllMocks();
  });

  it('首次调用：启动 RouterService + setBridgeRouter', async () => {
    const runners = new Map<string, AgentRunner>();
    runners.set('inst-1', makeFakeRunner('inst-1'));

    await ensureRouterService(runners);

    expect(setBridgeRouter).toHaveBeenCalledOnce();
    // 验证传入的是 RouterService 实例（或 duck-type 兼容对象）
    const svc = (setBridgeRouter as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0];
    expect(svc).toBeDefined();
    expect(typeof (svc as { routeEvent: unknown }).routeEvent).toBe('function');
  });

  it('二次调用：no-op（currentRouterService 已存在）', async () => {
    const runners = new Map<string, AgentRunner>();
    runners.set('inst-1', makeFakeRunner('inst-1'));

    await ensureRouterService(runners);
    await ensureRouterService(runners);  // 第二次

    // setBridgeRouter 应只被调用 1 次（首次启动时）
    expect(setBridgeRouter).toHaveBeenCalledOnce();
  });

  it('runners.size === 0 也创建 RouterService（Task 9 修复：零 runner 状态恰是自动拉起最需要的）', async () => {
    const runners = new Map<string, AgentRunner>();

    await ensureRouterService(runners);

    expect(setBridgeRouter).toHaveBeenCalledOnce();
  });

  it('destroyRouterService：清理 + setBridgeRouter(null)', async () => {
    const runners = new Map<string, AgentRunner>();
    runners.set('inst-1', makeFakeRunner('inst-1'));
    await ensureRouterService(runners);
    vi.clearAllMocks();

    destroyRouterService();

    expect(setBridgeRouter).toHaveBeenCalledWith(null);
  });

  it('destroyRouterService 在 currentRouterService=null 时 no-op', () => {
    expect(() => destroyRouterService()).not.toThrow();
    // setBridgeRouter 不应被调用（无 service 可销毁）
    expect(setBridgeRouter).not.toHaveBeenCalled();
  });

  it('AL-R21/F-1：生产停止钩子把 trigger 原样透传给 settleChainsOnAgentStop', async () => {
    const runners = new Map<string, AgentRunner>();
    await ensureRouterService(runners);

    // 生产入口（stopAgentRuntime → notifyAgentStopped）：带 system trigger 调停止钩子
    notifyAgentStopped('inst-sub', { by: 'system', cause: '插件重载' });

    // 经 bootstrap 真实绑定的 lambda 到达 RouterService 实例——instanceId 与
    // trigger 原样（钩子若写死固定 trigger 或丢参，本用例即红）
    expect(fakeRouterInstances).toHaveLength(1);
    expect(fakeRouterInstances[0]!.settleChainsOnAgentStop).toHaveBeenCalledWith('inst-sub', {
      by: 'system',
      cause: '插件重载',
    });

    // 收尾解绑（模块级 handler 跨用例共享——与 dispatch-cancelled-receipt 同纪律）
    destroyRouterService();
  });

  it('D9：生产停止钩子把作用域过滤参数（teamFilter）三参透传给 settleChainsOnAgentStop', async () => {
    // 作用域级停止（2026-12-01 团队作用域设计 §4.5 / D9；T7 评审 Important 4）：
    // bootstrap 绑定的 lambda 必须把第三参 teamFilter 原样带到
    // settleChainsOnAgentStop——漏传即作用域级停止退化成全量止损（别作用域的
    // 在途链被误落定），全部下游用例仍绿，只有本条能抓住这一跳
    const runners = new Map<string, AgentRunner>();
    await ensureRouterService(runners);

    notifyAgentStopped('inst-sub', { by: 'system', cause: '团队解散' }, 'team-1');

    expect(fakeRouterInstances).toHaveLength(1);
    expect(fakeRouterInstances[0]!.settleChainsOnAgentStop).toHaveBeenCalledWith(
      'inst-sub',
      { by: 'system', cause: '团队解散' },
      'team-1',
    );
    // null（基础作用域）同样透传
    notifyAgentStopped('inst-sub', { by: 'system', cause: '团队解散' }, null);
    expect(fakeRouterInstances[0]!.settleChainsOnAgentStop).toHaveBeenLastCalledWith(
      'inst-sub',
      { by: 'system', cause: '团队解散' },
      null,
    );

    destroyRouterService();
  });
});
