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

  // 终审 C1 回归锁：计时器唯一武装点是 releaseResident——acquire 借出期间
  // 不武装。修复前 acquire 命中常驻即重武装 10min 计时，回合进行中无刷新点，
  // 到点 SIGTERM → runtime-entry 无 handler → handleChildExit(null) →
  // infra_crash 假失败（request_human → followup 复用回合 >10min 场景）
  it('常驻 acquire 借出期间不武装空闲计时——活跃回合 >10min 不被父侧误杀', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    const borrowed = await pool.acquire('agent-a'); // 模拟回合借出
    expect(borrowed.child).toBe(rt.child);
    vi.advanceTimersByTime(10 * 60_001); // 回合进行中，无刷新点
    expect(rt.child.kill).not.toHaveBeenCalled(); // 不 SIGTERM——假失败源头消灭
    expect(pool.residentCount()).toBe(1); // 条目保留在表（借出语义），计时已解除
    // 归还（回合结束）→ releaseResident 重新武装——唯一武装点
    pool.releaseResident('agent-a', rt);
    vi.advanceTimersByTime(10 * 60_001);
    expect(rt.child.kill).toHaveBeenCalled();
    expect(pool.residentCount()).toBe(0);
  });

  // M2：exit 事件投递窗口竞态——常驻 child 已死但 evict 未及清理时 acquire
  // 到来，绝不外发死亡子进程（与池路径健康检查不变量对齐）
  it('死亡常驻在 acquire 被丢弃（清条目），另取池条目/冷启动', async () => {
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    const rt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', rt);
    (rt.child as { connected: boolean }).connected = false; // 模拟已退出（evict 未跑到）
    (rt.child as { exitCode: number | null }).exitCode = 1;
    const rt2 = await pool.acquire('agent-a');
    expect(rt2.child).not.toBe(rt.child); // 死亡常驻不外发
    expect(pool.residentCount()).toBe(0); // 条目已清（计时器连带解除）
  });

  // T5a：同 agentId 换 runtime 覆盖归还——旧计时器必须清理，不得悬挂到点
  // 误杀新条目（修复前 Map.set 只覆盖引用，旧 timer 仍armed）
  it('releaseResident 覆盖同 agentId 旧条目——旧计时器清理，不误杀', async () => {
    vi.useFakeTimers();
    const pool = new WarmPool({ spawn: async () => fakeChild() });
    pool.setResidentIdleMs(10 * 60_000);
    const oldRt = await pool.acquire('agent-a');
    pool.releaseResident('agent-a', oldRt); // 旧条目 + 计时器 #1
    const newRt: WarmRuntime = { child: fakeChild(), spawnedAt: Date.now(), agentId: 'agent-a', generation: 0 };
    pool.releaseResident('agent-a', newRt); // 覆盖归还（计时器 #2）
    expect(pool.residentCount()).toBe(1);
    vi.advanceTimersByTime(10 * 60_001);
    expect(newRt.child.kill).toHaveBeenCalled(); // 新条目按自身计时回收
    expect(oldRt.child.kill).not.toHaveBeenCalled(); // 旧计时器已清理——悬挂会在此刻误杀
    expect(pool.residentCount()).toBe(0);
  });
});
