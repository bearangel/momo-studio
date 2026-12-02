// electron/tests/agent/warm-pool-generation.test.ts
//
// WarmPool 配置代际测试（设计 docs/specs/2026-12-02-warm-pool-config-generation-design.md
// §3.1、§7 锁 1–5 与附录 A D16）：reconfigure 同步抬代际 → 等在途 warming → 清旧代际且
// 无人借的预热 / 常驻条目 → 后台补预热；destroyAll 终态化（晚到 child 立即 kill、acquire
// 抛错）。常驻条目的借出标记是**借用计数**（D16）——并发回合共用一个常驻子进程时，
// 最后一个借者归还才重武装计时器、才按代际销毁（锁 2d）。
// 不调 reconfigure 时行为与改动前一致——既有 warm-pool*.test.ts 全绿是硬门槛（锁 7）。
// 夹具照既有 warm-pool 测试：注入假 spawn 返回假 child，kill 用 vi.fn() 记录；
// 没有任何用例真的 spawn 子进程。

import { describe, it, expect, vi, afterEach } from 'vitest';
import { WarmPool, type WarmRuntime } from '../../src/main/agent/warm-pool';
import type { ChildProcess } from 'node:child_process';

/** 构造 mock 子进程——只暴露 WarmPool 用到的接口（默认存活），kill 用 vi.fn() 记录 */
function fakeChild(): ChildProcess {
  const c = {
    kill: vi.fn(),
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(),
    // 真实 fork 语义：运行中 exitCode 为 null、IPC connected 为 true
    connected: true,
    exitCode: null,
  };
  return c as unknown as ChildProcess;
}

/** 手控 spawn 队列：第 n 次调用挂在第 n 个 gate 上，测试精确控制子进程何时孵出 */
function gatedSpawn() {
  const calls: Array<{ child: ChildProcess; open: () => void }> = [];
  const spawn = vi.fn((): Promise<ChildProcess> => {
    let open!: () => void;
    const done = new Promise<void>((resolve) => {
      open = resolve;
    });
    const child = fakeChild();
    calls.push({ child, open });
    return done.then(() => child);
  });
  /** 收尾放开全部闸门——未落定的 spawn promise 不得跨用例悬挂 */
  const openAll = (): void => {
    for (const c of calls) c.open();
  };
  return { spawn, calls, openAll };
}

describe('WarmPool 配置代际', () => {
  afterEach(() => vi.useRealTimers());
  // 设计 §7 锁 1：reconfigure 杀空闲旧代际（预热 + 未借出常驻）、代际同步 +1、后台补新代际
  it('锁 1：reconfigure 杀空闲旧代际（预热 + 未借出常驻），代际同步 +1，后台补新代际', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ poolSize: 2, spawn: g.spawn });
    const w = pool.warm('agent-a'); // 预热 2 个（gen 0）
    g.calls[0]!.open();
    g.calls[1]!.open();
    await w;
    expect(pool.size('agent-a')).toBe(2);
    // 常驻 1 个（未借出，gen 0）——手搓字面量直接入表，不经过 acquire（免 replenish 噪声）
    const residentRt: WarmRuntime = {
      child: fakeChild(),
      spawnedAt: Date.now(),
      agentId: 'agent-a',
      generation: 0,
    };
    pool.releaseResident('agent-a', residentRt);
    expect(pool.residentCount()).toBe(1);

    await pool.reconfigure();
    expect(pool.currentGeneration).toBe(1);
    // 三者 kill 各被调 1 次：两个预热条目 + 未借出常驻
    expect(g.calls[0]!.child.kill).toHaveBeenCalledTimes(1);
    expect(g.calls[1]!.child.kill).toHaveBeenCalledTimes(1);
    expect(residentRt.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0); // 未借出常驻一并清出常驻表
    // 后台补预热完成 → 池里有新代际条目，acquire 拿到 gen 1
    g.calls[2]!.open();
    g.calls[3]!.open();
    await vi.waitFor(() => expect(pool.size('agent-a')).toBe(2));
    const rt = await pool.acquire('agent-a');
    expect(rt.generation).toBe(1);
    g.openAll();
    pool.destroyAll();
  });

  // 设计 §7 锁 2 前半：acquire 只发当前代际；旧代际预热条目被销毁而非发出
  it('锁 2：acquire 只发当前代际——旧代际预热条目被销毁而非发出（补预热未完成时现孵新代际）', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ poolSize: 1, spawn: g.spawn });
    const w = pool.warm('agent-a');
    g.calls[0]!.open();
    await w;
    expect(pool.size('agent-a')).toBe(1);

    // reconfigure：同步抬代际 → 清旧代际（k0 被 kill）→ 后台补预热（spawn #2 挂着不放开）
    await pool.reconfigure();
    expect(pool.currentGeneration).toBe(1);
    expect(g.calls[0]!.child.kill).toHaveBeenCalledTimes(1); // 旧代际预热条目被销毁
    expect(g.calls.length).toBe(2); // 后台补预热已发起但未完成

    // 补预热未完成 → acquire 现孵新代际（spawn #3），旧代际条目未被发出
    const p = pool.acquire('agent-a');
    expect(g.calls.length).toBe(3);
    g.calls[2]!.open();
    const rt = await p;
    expect(rt.generation).toBe(1);
    expect(rt.child).toBe(g.calls[2]!.child);
    expect(rt.child).not.toBe(g.calls[0]!.child);
    g.openAll();
    pool.destroyAll();
  });

  // 设计 §7 锁 2 后半：旧代际且仍被借（borrowCount > 0）的常驻条目被跳过而非销毁
  // （在跑回合不受 reconfigure 影响）
  it('锁 2b：旧代际且仍在借（borrowCount > 0）的常驻条目被跳过——不销毁、不外发，归还时才按代际销毁', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ spawn: g.spawn });
    const first = pool.acquire('agent-a'); // 冷启动 k0（gen 0，挂在 gate 上）
    g.calls[0]!.open();
    const rt0 = await first;
    // 等 acquire 触发的 replenish 入池（spawn #2），保持后续 spawn 计数确定
    await vi.waitFor(() => expect(g.calls.length).toBe(2));
    g.calls[1]!.open();
    await vi.waitFor(() => expect(pool.size('agent-a')).toBe(1));
    pool.releaseResident('agent-a', rt0); // 入常驻表（borrowCount = 0）
    const borrowed = await pool.acquire('agent-a'); // 借出 k0（borrowCount = 1）
    expect(borrowed.child).toBe(rt0.child);
    expect(pool.residentBorrowCount('agent-a')).toBe(1);

    await pool.reconfigure(); // gen→1：池中 k1（旧代际）被清；k0 在借 → 跳过不杀
    expect(rt0.child.kill).not.toHaveBeenCalled(); // 在跑回合的子进程未被 kill
    expect(pool.residentCount()).toBe(1); // 在借条目保留在表（既有锁语义）

    // 再 acquire：常驻旧代际且在借 → 跳过（不外发 k0）；池空 → 现孵新代际
    const p = pool.acquire('agent-a');
    expect(g.calls.length).toBe(4); // calls[2]=后台补预热（挂起）、calls[3]=现孵冷启动
    g.calls[3]!.open();
    const next = await p;
    expect(next.generation).toBe(1);
    expect(next.child).not.toBe(rt0.child);
    expect(rt0.child.kill).not.toHaveBeenCalled(); // 仍未被销毁
    expect(pool.residentCount()).toBe(1); // 旧条目仍在表且未被销毁
    g.openAll();
    pool.destroyAll();
  });

  // 设计附录 A D16 / 整分支评审 Important 1：借出标记是**计数**而不是布尔。
  // 时序：A 借出 → B 共用同一常驻子进程（既有共享行为）→ reconfigure → A 先归还。
  // 布尔版本在这条时序上会把 B 的进程当作「已归还」：A 归还时直接按旧代际销毁，
  // 或先重武装 10min 空闲计时器让 B 的活跃回合被父侧 SIGTERM 误杀。
  it('锁 2d：两个回合共用一个常驻——A 归还不杀不重武装，B（最后借者）归还才按旧代际销毁', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    const rt = await pool.acquire('agent-a'); // 冷启动 R（gen 0）
    pool.releaseResident('agent-a', rt); // 入常驻表（borrowCount = 0，武装计时器）
    const a = await pool.acquire('agent-a'); // A 借出（计数 1，解计时）
    const b = await pool.acquire('agent-a'); // B 共用同一条目（计数 2）
    expect(a.child).toBe(rt.child);
    expect(b.child).toBe(rt.child);

    await pool.reconfigure(); // gen→1：R 仍在借（计数 2）→ 只跳过不杀
    expect(rt.child.kill).not.toHaveBeenCalled();

    pool.releaseResident('agent-a', rt); // A 归还（计数 1）——B 还在用
    expect(rt.child.kill).not.toHaveBeenCalled(); // 不杀（布尔语义会在这里按旧代际销毁 B 的进程）
    vi.advanceTimersByTime(10 * 60_001); // 计时器若被（误）重武装，此刻会 SIGTERM B 的进程
    expect(rt.child.kill).not.toHaveBeenCalled();
    expect(pool.residentCount()).toBe(1); // 条目仍在表（B 借出中，既有锁语义）
    expect(pool.residentBorrowCount('agent-a')).toBe(1); // 计数形状：A 归还只 −1

    pool.releaseResident('agent-a', rt); // B 归还（计数 0）——旧代际最后一个借者 → 销毁
    expect(rt.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0); // 旧代际不入常驻表
    expect(pool.residentBorrowCount('agent-a')).toBe(0); // 计数随条目消失
    vi.advanceTimersByTime(10 * 60_001); // 计时器随条目清除——不再有到点副作用
    expect(rt.child.kill).toHaveBeenCalledTimes(1);
    pool.destroyAll();
  });

  // 锁 2d 对照组：不 reconfigure 时同样的「A 先归还」时序——A 归还后计时器不武装
  // （B 的回合不被 10min 误杀），B 归还才入表并武装一次
  it('锁 2d 对照：不 reconfigure——A 归还后计时器不武装，B（最后借者）归还才入表并武装', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    await pool.acquire('agent-a'); // A 借出（1）
    await pool.acquire('agent-a'); // B 共用（2）

    pool.releaseResident('agent-a', rt); // A 归还（1）
    vi.advanceTimersByTime(10 * 60_001); // 计时器未武装——B 的进程不被误杀
    expect(rt.child.kill).not.toHaveBeenCalled(); // 布尔语义会在这里重武装计时器并回收
    expect(pool.residentCount()).toBe(1);
    expect(pool.residentBorrowCount('agent-a')).toBe(1); // 计数形状：A 归还只 −1

    pool.releaseResident('agent-a', rt); // B 归还（0）——新代际入表 + 武装计时器
    expect(pool.residentBorrowCount('agent-a')).toBe(0);
    expect(pool.residentCount()).toBe(1);
    expect(rt.child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10 * 60_001); // 唯一一次武装到点 → 回收
    expect(rt.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0);
    pool.destroyAll();
  });

  // 设计 §7 锁 3：releaseResident 按代际——旧代际归还即销毁；新代际入表且计数归零
  it('锁 3：releaseResident 按代际——旧代际归还即销毁不入表；新代际入表且借用计数为 0', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ spawn: g.spawn });
    const first = pool.acquire('agent-a'); // 冷启动 k0（gen 0，挂在 gate 上）
    g.calls[0]!.open();
    const old = await first;
    await vi.waitFor(() => expect(g.calls.length).toBe(2));
    g.calls[1]!.open();
    await vi.waitFor(() => expect(pool.size('agent-a')).toBe(1));
    await pool.reconfigure(); // gen→1；池中 k1 被清；k0 由调用方持有、不受影响
    expect(g.calls[1]!.child.kill).toHaveBeenCalledTimes(1);

    pool.releaseResident('agent-a', old); // 旧代际（gen 0）归还 → 直接销毁
    expect(old.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0); // 不入表

    // 新代际：池已被清空、后台补预热未放开 → acquire 现孵 gen 1
    const p = pool.acquire('agent-a');
    expect(g.calls.length).toBe(4); // calls[2]=后台补预热（挂起）、calls[3]=冷启动
    g.calls[3]!.open();
    const fresh = await p;
    expect(fresh.generation).toBe(1);
    pool.releaseResident('agent-a', fresh); // 新代际 → 入表
    expect(pool.residentCount()).toBe(1);
    expect(pool.residentBorrowCount('agent-a')).toBe(0); // 入表即无借者
    expect(fresh.child.kill).not.toHaveBeenCalled();

    // 「借用计数为 0」的行为学证明：放开后台补预热（避免下次 reconfigure 等在途
    // fill），再抬一次代际——无人借的旧代际常驻必被 reconfigure 清掉
    g.calls[2]!.open();
    await vi.waitFor(() => expect(pool.size('agent-a')).toBe(1));
    await pool.reconfigure(); // gen→2
    expect(fresh.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0);
    g.openAll();
    pool.destroyAll();
  });

  // 设计 §7 锁 4：在途 warm() 晚于代际自增孵出的 child 标旧代际，被 reconfigure 清掉
  it('锁 4：在途 warm 晚于代际自增孵出的 child 标旧代际——reconfigure 等在途 warming 后清掉', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ poolSize: 1, spawn: g.spawn });
    void pool.warm('agent-a'); // spawn #0 挂起（在途 warming）
    await vi.waitFor(() => expect(g.calls.length).toBe(1));
    const rec = pool.reconfigure(); // gen→1；等在途 warming（挂在 spawn 上）
    g.calls[0]!.open(); // 放开 → child 孵出（spawn 开始时捕获的是 gen 0）
    await rec; // reconfigure 等 fill 落定 → 清旧代际
    expect(pool.currentGeneration).toBe(1);
    expect(g.calls[0]!.child.kill).toHaveBeenCalledTimes(1); // 旧代际标记成立且被清
    expect(pool.size('agent-a')).toBe(0); // 未留在池中

    // 后台补预热（reconfigure 发起，spawn 开始时已是 gen 1）：放开后入池，acquire 拿到新代际
    await vi.waitFor(() => expect(g.calls.length).toBe(2));
    g.calls[1]!.open();
    await vi.waitFor(() => expect(pool.size('agent-a')).toBe(1));
    const rt = await pool.acquire('agent-a');
    expect(rt.generation).toBe(1);
    g.openAll();
    pool.destroyAll();
  });

  // 设计 §7 锁 5：destroyAll 终态——在途 warm 晚到的 child 被 kill 不入池；acquire 抛「已销毁」
  it('锁 5：destroyAll 终态——在途 warm 晚到的 child 被 kill 不入池；acquire 抛「已销毁」', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ poolSize: 1, spawn: g.spawn });
    const w = pool.warm('agent-a'); // spawn #0 挂起
    await vi.waitFor(() => expect(g.calls.length).toBe(1));
    pool.destroyAll();
    expect(pool.isDisposed).toBe(true);
    g.calls[0]!.open(); // 放开 → 晚到 child
    await w; // warm 静默落定：晚到 child 被 kill、不入池
    expect(g.calls[0]!.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.size('agent-a')).toBe(0); // pools 为空
    await expect(pool.acquire('agent-a')).rejects.toThrow(/已销毁/);
    g.openAll();
    pool.destroyAll();
  });

  // 锁 5b：冷启动 acquire 的 await 后 disposed 复核（评审 Important 1）——用户在
  // 首回合冷启动途中点停止（executeTask 挂在 acquire 上）时，晚到的 child 必须
  // 立即销毁、绝不外发，acquire 本身以「已销毁」拒绝
  it('锁 5b：冷启动 acquire 挂起时 destroyAll——晚到的 child 被 kill 不入池，acquire 抛「已销毁」', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ spawn: g.spawn });
    const p = pool.acquire('agent-a'); // 冷启动挂在 gated spawn 上
    await vi.waitFor(() => expect(g.calls.length).toBe(1));
    pool.destroyAll(); // 终态化（acquire 仍在途）
    g.calls[0]!.open(); // 放开 → 晚到 child
    await expect(p).rejects.toThrow(/已销毁/); // acquire 本身拒绝，绝不外发
    expect(g.calls[0]!.child.kill).toHaveBeenCalledTimes(1); // 晚到 child 立即销毁
    expect(pool.size('agent-a')).toBe(0); // 不入池
  });

  // 锁 5c：终态池不接收归还（评审 Important 2）——在跑回合越过 destroyAll
  // 归还的子进程直接销毁，防孤儿
  it('锁 5c：destroyAll 后 releaseResident 直接销毁、不入常驻表', async () => {
    const g = gatedSpawn();
    const pool = new WarmPool({ spawn: g.spawn });
    const first = pool.acquire('agent-a'); // 冷启动 k0（在跑回合持有中）
    g.calls[0]!.open();
    const rt = await first;
    pool.destroyAll(); // 终态化（rt 仍在回合手上）
    pool.releaseResident('agent-a', rt); // 越过 destroyAll 归还
    expect(rt.child.kill).toHaveBeenCalledTimes(1); // 直接销毁，防孤儿
    expect(pool.residentCount()).toBe(0); // 不入表
  });
});
