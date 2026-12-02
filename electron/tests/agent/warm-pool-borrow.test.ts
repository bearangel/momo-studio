// electron/tests/agent/warm-pool-borrow.test.ts
//
// WarmPool「覆盖归还」借用计数保真测试（设计
// docs/specs/2026-12-02-warm-pool-config-generation-design.md 附录 A 已知限制第一条）：
// `releaseResident` 发现同 agentId 已有常驻条目、且不是本次归还的 runtime 时走「覆盖
// 归还」。修复前它无条件清计时器 + 把旧条目从表里删掉——旧条目若仍被别的回合借用
// （borrowCount > 0），计数信息随之丢失：其借者归还时已不是当前条目，代际判定退化为
// 「旧代际 → 销毁」，杀掉仍在跑的回合。
//
// 修复后：有借者的条目不被顶掉，本次归还的进程直接销毁、不进常驻；无借者的覆盖归还
// 维持原语义。夹具照 warm-pool-generation.test.ts：注入假 spawn 返回假 child，kill 用
// vi.fn() 记录；没有任何用例真的 spawn 子进程。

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

describe('WarmPool 覆盖归还与借用计数', () => {
  afterEach(() => vi.useRealTimers());

  // 已知限制第一条的覆盖归还契约：A、B 共借旧代际常驻 R1（计数 2）→ reconfigure 跳过
  // R1 → C 拿到新代际 R2 并归还——此时 R1 仍被借，覆盖归还不得顶掉它（R2 销毁、
  // R1 保留且计数不丢）。（T6 测试卫生：原四轮时序单 it 拆成两个——本用例锁
  // 覆盖归还契约本身，后续借者时序在下一用例单列。）
  it('覆盖归还契约：有借者的常驻条目不被顶掉——R2 销毁、R1 保留且计数不丢', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    const r1 = await pool.acquire('agent-a'); // 冷启动 R1（gen 0）
    pool.releaseResident('agent-a', r1); // R1 入常驻表（计数 0）
    const a = await pool.acquire('agent-a'); // A 借出 R1（计数 1）
    const b = await pool.acquire('agent-a'); // B 共用同一常驻（计数 2）
    expect(a.child).toBe(r1.child);
    expect(b.child).toBe(r1.child);
    expect(pool.residentBorrowCount('agent-a')).toBe(2);

    await pool.reconfigure(); // gen→1：R1 仍在借（计数 2）→ 只跳过不杀
    expect(r1.child.kill).not.toHaveBeenCalled();

    const r2 = await pool.acquire('agent-a'); // C 只拿到新代际（R1 不外发）
    expect(r2.generation).toBe(1);
    expect(r2.child).not.toBe(r1.child);

    // C 归还新代际 R2：R1 在表内有借者 → 不顶掉条目；R2 直接销毁、不进常驻
    pool.releaseResident('agent-a', r2);
    expect(r2.child.kill).toHaveBeenCalledTimes(1); // 本次归还的进程不进入常驻
    expect(r1.child.kill).not.toHaveBeenCalled(); // 仍在跑的 B 的进程未被杀
    expect(pool.residentCount()).toBe(1); // 常驻表里仍是 R1（若被 R2 顶掉，计数会归零）
    expect(pool.residentBorrowCount('agent-a')).toBe(2); // 借用计数不许丢失

    pool.destroyAll();
  });

  // 覆盖归还的后半段时序单列：A 归还（计数 2→1，不杀不重武装）、B（最后一个借者）
  // 归还才按旧代际销毁——借者进程不被误杀。
  it('借者进程不被误杀：A 归还只减计数，最后一个借者归还才按代际销毁', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    const r1 = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', r1);
    const a = await pool.acquire('agent-a'); // 计数 1
    const b = await pool.acquire('agent-a'); // 计数 2
    await pool.reconfigure(); // gen→1：R1 在借，跳过不杀

    // A 归还（计数 2 → 1）：不杀、不重武装
    pool.releaseResident('agent-a', r1);
    expect(r1.child.kill).not.toHaveBeenCalled();
    expect(pool.residentBorrowCount('agent-a')).toBe(1);
    expect(pool.residentCount()).toBe(1);

    // B（最后一个借者）归还：旧代际 → 销毁一次、移出常驻表
    pool.releaseResident('agent-a', r1);
    expect(r1.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0);
    expect(pool.residentBorrowCount('agent-a')).toBe(0);
    expect(a.child).toBe(r1.child); // A/B 共用的正是 R1——两个借者进程都不曾被误杀
    expect(b.child).toBe(r1.child);

    pool.destroyAll();
  });

  // 显式锁「覆盖归还分支只对**不同** runtime 生效」（existing.runtime !== runtime）：
  // 同一 runtime 的末次归还（计数 1 → 0）必须照常入表 + 重武装空闲计时器、不销毁
  //——多借分支（borrowCount > 1）不触发、覆盖分支也不该触发。
  it('同一 runtime、borrowCount === 1 的归还 → 入表 + 重武装、不销毁（T6）', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(1_000);
    const r1 = await pool.acquire('agent-a'); // 冷启动 R1
    pool.releaseResident('agent-a', r1); // 入表（计数 0，计时器武装）
    const borrowed = await pool.acquire('agent-a'); // 借出（计数 1，计时器解除）
    expect(borrowed.child).toBe(r1.child);
    expect(pool.residentBorrowCount('agent-a')).toBe(1);

    // 末次归还：计数减到 0 → 走「同一 runtime 的入表 + 武装」路径（非覆盖归还）
    pool.releaseResident('agent-a', r1);
    expect(r1.child.kill).not.toHaveBeenCalled(); // 不销毁
    expect(pool.residentCount()).toBe(1); // 仍在常驻表
    expect(pool.residentBorrowCount('agent-a')).toBe(0);

    // 重武装证明：快进一个空闲周期 → 空闲回收照常到点（入表时计时器确实重新武装）
    vi.advanceTimersByTime(1_000);
    expect(r1.child.kill).toHaveBeenCalledTimes(1);
    expect(pool.residentCount()).toBe(0);

    pool.destroyAll();
  });

  // 修复波 M10：无借者的覆盖归还——旧条目整条销毁（release：清计时器 + 摘表 +
  // kill）。改前「摘表不 kill」把旧子进程留成孤儿：条目已摘、空闲计时器随之消失，
  // 15 分钟空闲窗内再没有任何路径会回收它；新归还的 runtime 照常入表。
  it('无借者的覆盖归还——旧条目销毁（不再摘表留孤儿），新归还的 runtime 入表', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    const oldRt = await pool.acquire('agent-a'); // 冷启动（gen 0）
    pool.releaseResident('agent-a', oldRt); // 入表（计数 0，无人借）
    expect(pool.residentBorrowCount('agent-a')).toBe(0);

    const newRt: WarmRuntime = {
      child: fakeChild(),
      spawnedAt: Date.now(),
      agentId: 'agent-a',
      generation: pool.currentGeneration,
    };
    pool.releaseResident('agent-a', newRt); // 覆盖归还

    expect(oldRt.child.kill).toHaveBeenCalledTimes(1); // 旧条目销毁（M10 前是「摘表不杀」留孤儿）
    expect(pool.residentCount()).toBe(1);
    expect(pool.residentBorrowCount('agent-a')).toBe(0);

    // 后续 acquire 复用新条目（旧条目已销毁出表）
    const next = await pool.acquire('agent-a');
    expect(next.child).toBe(newRt.child);

    pool.destroyAll();
  });
});
