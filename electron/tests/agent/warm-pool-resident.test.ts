// electron/tests/agent/warm-pool-resident.test.ts
// spec §4.1/§4.2：resident 复用、10min 空闲超时、上限 4 退化。
// fake spawn 注入范式照抄既有 WarmPool 测试（ipc-stop-start.test.ts 等 14 个覆盖文件）。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { WarmPool, type WarmRuntime } from '../../src/main/agent/warm-pool';

function fakeChild() {
  const c = new EventEmitter() as unknown as import('node:child_process').ChildProcess;
  (c as { connected: boolean }).connected = true;
  (c as { exitCode: number | null }).exitCode = null;
  c.kill = vi.fn();
  return c;
}

describe('WarmPool 常驻表', () => {
  afterEach(() => vi.useRealTimers());

  it('releaseResident 不 kill；下次 acquire 复用同一 child', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    expect(rt.child.kill).not.toHaveBeenCalled();
    const rt2 = await pool.acquire('agent-a');
    expect(rt2.child).toBe(rt.child); // 常驻复用，不再 spawn
    expect(pool.residentCount()).toBe(1);
  });

  it('空闲超时后常驻被回收（kill + 移出表）', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    expect(pool.residentCount()).toBe(1);
    vi.advanceTimersByTime(10 * 60_001);
    expect(rt.child.kill).toHaveBeenCalled();
    expect(pool.residentCount()).toBe(0);
  });

  it('上限 4：第 5 个常驻降级为销毁', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    for (let i = 0; i < 4; i++) {
      const rt = await pool.acquire(`agent-${i}`);
      pool.releaseResident(`agent-${i}`, rt);
    }
    expect(pool.residentCount()).toBe(4);
    const fifth = await pool.acquire('agent-4');
    pool.releaseResident('agent-4', fifth);
    expect(fifth.child.kill).toHaveBeenCalled(); // 降级销毁
    expect(pool.residentCount()).toBe(4); // 不变
  });

  it('acquire 复用常驻时不触发 replenish（不 spawn 池补位）', async () => {
    const spawnFn = vi.fn(async () => fakeChild());
    const pool = new WarmPool({ spawn: spawnFn });
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    // 首次冷启动的 replenish（既有 warm 语义，与本任务无关）先清零计数，
    // 只度量第二次 acquire 的增量
    spawnFn.mockClear();
    await pool.acquire('agent-a');
    expect(spawnFn).not.toHaveBeenCalled(); // 常驻复用零 spawn
  });
});
