// renderer/src/stores/open-external.store.test.ts
// 沙箱「打开外部应用」申请队列（2026-12-24 设计 §5.5）：先进先出 + 乐观出队 + 回执失败放回 + TTL 清扫。
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useOpenExternalStore } from './open-external.store';
import { ipc } from '../ipc/client';
import type { OpenExternalCardPayload } from '../ipc/types';

vi.mock('../ipc/client', () => ({
  ipc: { sandbox: { replyOpenExternal: vi.fn(async () => ({ skipped: false })) } },
}));

const replyMock = vi.mocked(ipc.sandbox.replyOpenExternal);

function payload(overrides?: Partial<OpenExternalCardPayload>): OpenExternalCardPayload {
  return {
    requestId: 'req-1',
    agentName: '通用助手',
    sessionTitle: '重构登录页的表单校验',
    target: '用 VS Code 打开 /Users/me/proj',
    reason: '你让我在 VS Code 里看这个项目的改动',
    canSession: true,
    canWorkspace: true,
    scopes: ['once', 'session', 'workspace', 'forever'],
    expiresAt: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

beforeEach(() => {
  useOpenExternalStore.getState().__resetForTest();
  replyMock.mockReset();
  replyMock.mockResolvedValue({ skipped: false });
});

describe('open-external.store（2026-12-24 设计 §5.5）', () => {
  it('先进先出：两张申请依次入队，队首是最早的', () => {
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-2' }));
    const queue = useOpenExternalStore.getState().queue;
    expect(queue.map((p) => p.requestId)).toEqual(['req-1', 'req-2']);
  });

  it('到达即过期 → 不入队；requestId 重复 → 不入队', () => {
    // 边界：到达即过期（推送延迟等）——不弹卡，主进程侧超时兜底拒绝
    useOpenExternalStore
      .getState()
      .receive(payload({ requestId: 'req-expired', expiresAt: Date.now() - 1 }));
    expect(useOpenExternalStore.getState().queue).toEqual([]);

    // 边界：同一个 requestId 重复推送 → 丢弃，先到的那张不被顶替
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1', target: '另一个目标' }));
    const queue = useOpenExternalStore.getState().queue;
    expect(queue.map((p) => p.requestId)).toEqual(['req-1']);
    expect(queue[0]?.target).toBe('用 VS Code 打开 /Users/me/proj');
  });

  it('reply 乐观出队并调用 replyOpenExternal；回执 { skipped: true } 静默出队', async () => {
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-2' }));
    let resolveReply!: (value: { skipped: boolean }) => void;
    replyMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );
    const replyPromise = useOpenExternalStore.getState().reply('deny');
    // 乐观出队：不等 invoke 回包，下一张立刻顶到队首
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-2']);
    expect(replyMock).toHaveBeenCalledWith('req-1', 'deny');
    resolveReply({ skipped: true });
    await replyPromise;
    // 回执 skipped=true（他窗先到 / 已超时）静默收敛，不把原申请放回
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-2']);
  });

  it('回执 { skipped: true } 静默出队（队列只剩这一张时清空）', async () => {
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    replyMock.mockResolvedValue({ skipped: true });
    await useOpenExternalStore.getState().reply('always');
    expect(useOpenExternalStore.getState().queue).toEqual([]);
  });

  it('回执 reject → 放回：队列空放回队首；队首已变则排在当前队首之后（不覆盖新卡，仍可重答；M4）', async () => {
    // 队列空（只有这一张被乐观出队）→ 放回队首供重试
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    replyMock.mockRejectedValueOnce(new Error('通道不可用'));
    await useOpenExternalStore.getState().reply('session');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-1']);

    // 队列里已有下一张 → 原申请插在当前队首之后（不丢弃、不覆盖新卡）
    useOpenExternalStore.getState().__resetForTest();
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-2' }));
    replyMock.mockRejectedValueOnce(new Error('通道不可用'));
    await useOpenExternalStore.getState().reply('session');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-2', 'req-1']);
    // 仍可重答：先答完队首 req-2，req-1 回到队首后可再次答复并成功
    await useOpenExternalStore.getState().reply('deny');
    expect(replyMock).toHaveBeenLastCalledWith('req-2', 'deny');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-1']);
    await useOpenExternalStore.getState().reply('session');
    expect(replyMock).toHaveBeenLastCalledWith('req-1', 'session');
    expect(useOpenExternalStore.getState().queue).toEqual([]);

    // 出队在途期间新申请到达并落到队首 → 原申请排在它之后
    useOpenExternalStore.getState().__resetForTest();
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    let rejectReply!: (err: Error) => void;
    replyMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectReply = reject;
        }),
    );
    const replyPromise = useOpenExternalStore.getState().reply('deny');
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-new' }));
    rejectReply(new Error('通道不可用'));
    await replyPromise;
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-new', 'req-1']);
  });

  it('withdraw（I1）：移除任意位置的申请；死卡不在队首也能删掉；不存在的 id no-op 不推进结算信号', () => {
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-2' }));
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-3' }));
    expect(useOpenExternalStore.getState().settledSeq).toBe(0);

    // 死卡不在队首（被取代 / 运行时退出 / 他窗已裁决）：从队列中间移除，并推进结算信号
    useOpenExternalStore.getState().withdraw('req-2');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-1', 'req-3']);
    expect(useOpenExternalStore.getState().settledSeq).toBe(1);

    // 队首被撤回：下一张顶上
    useOpenExternalStore.getState().withdraw('req-1');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-3']);
    expect(useOpenExternalStore.getState().settledSeq).toBe(2);

    // 不存在的 id（含对同一张重复撤回）：no-op，队列不变、结算信号不推进
    useOpenExternalStore.getState().withdraw('req-1');
    useOpenExternalStore.getState().withdraw('ghost');
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-3']);
    expect(useOpenExternalStore.getState().settledSeq).toBe(2);
  });

  it('reply 成功结算推进结算信号 settledSeq（含 skipped=true）；reject 不推进（I2）', async () => {
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-1' }));
    await useOpenExternalStore.getState().reply('deny');
    expect(useOpenExternalStore.getState().settledSeq).toBe(1);

    // skipped=true 意味着主进程侧已结算（他窗先到 / 已超时）：同样算结算
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-2' }));
    replyMock.mockResolvedValueOnce({ skipped: true });
    await useOpenExternalStore.getState().reply('always');
    expect(useOpenExternalStore.getState().settledSeq).toBe(2);

    // reject：没有结算，原申请放回，结算信号不动
    useOpenExternalStore.getState().receive(payload({ requestId: 'req-3' }));
    replyMock.mockRejectedValueOnce(new Error('通道不可用'));
    await useOpenExternalStore.getState().reply('session');
    expect(useOpenExternalStore.getState().settledSeq).toBe(2);
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-3']);
  });

  it('dismissExpired 清掉已过期的；全未过期时不动', () => {
    const live = payload({ requestId: 'req-live' });
    const expired = payload({ requestId: 'req-expired', expiresAt: Date.now() - 1 });
    useOpenExternalStore.setState({ queue: [expired, live] });
    useOpenExternalStore.getState().dismissExpired();
    expect(useOpenExternalStore.getState().queue.map((p) => p.requestId)).toEqual(['req-live']);

    const before = useOpenExternalStore.getState().queue;
    useOpenExternalStore.getState().dismissExpired();
    // 全未过期时不动：同一数组引用（不触发无谓重渲染）
    expect(useOpenExternalStore.getState().queue).toBe(before);
    expect(before.map((p) => p.requestId)).toEqual(['req-live']);
  });

  it('receive 保留四粒度新字段（canWorkspace / scopes）入队', () => {
    useOpenExternalStore.getState().receive(
      payload({
        requestId: 'req-new-fields',
        canSession: false,
        canWorkspace: true,
        scopes: ['workspace', 'forever'],
      }),
    );
    const queued = useOpenExternalStore.getState().queue[0];
    expect(queued?.canWorkspace).toBe(true);
    expect(queued?.scopes).toEqual(['workspace', 'forever']);
  });

  it('reply 四粒度 choice（once / session / workspace / forever）逐字透传 IPC；旧 always 仍透传兼容', async () => {
    for (const choice of ['once', 'session', 'workspace', 'forever', 'always'] as const) {
      useOpenExternalStore.getState().__resetForTest();
      replyMock.mockClear();
      useOpenExternalStore.getState().receive(payload({ requestId: `req-${choice}` }));
      await useOpenExternalStore.getState().reply(choice);
      expect(replyMock).toHaveBeenCalledWith(`req-${choice}`, choice);
      expect(useOpenExternalStore.getState().queue).toEqual([]);
    }
  });

  it('无申请时 reply → 不调 IPC', async () => {
    await useOpenExternalStore.getState().reply('deny');
    expect(replyMock).not.toHaveBeenCalled();
  });
});
