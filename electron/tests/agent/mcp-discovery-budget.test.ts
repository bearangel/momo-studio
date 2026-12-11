// electron/tests/agent/mcp-discovery-budget.test.ts
//
// 启动期 MCP 发现预算（agent-wake-reliability · 子进程侧）回归锁。
//
// 契约（mcp-bridge.ts）：
//   - discoverMcpTools 可带预算 { perServerMs, totalMs }：单 server 超时钳在
//     min(perServerMs, 总预算剩余)；总预算用尽后不再发请求，逐个按
//     「启动期发现预算已用尽」登记（回合起点退避重试兜底）
//   - 不带预算时行为不变（仍 30s 缺省超时）
//   - retryFailedMcpDiscovery 不吃预算（回合起点重试仍是 30s）——预算只在
//     boot 那一轮生效，不泄漏进重试路径
//
// 夹具照 mcp-discovery-retry.test.ts：真实 mcp-bridge、process.send 桩、
// emitChildIpcMessage 下行投递、__resetMcpDiscoveryStateForTest /
// __setMcpDiscoveryClockForTest。预算的流逝用 Date.now（不注入时钟——注入
// 时钟只管退避表）；B1 / B5 / B6 / B7 用 fake timers 让时钟与到点严格同步
// （真钟下零裕量或要实等 30s，见 B1 用例内注释），B2–B4 走真实可等的小预算。
// process.stderr.write 在 beforeEach 静音（发现失败会真实写 stderr，测试
// 输出保持干净），afterEach 还原——写法同 mcp-turn-start-refresh.test.ts。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  discoverMcpTools,
  retryFailedMcpDiscovery,
  hasDueMcpDiscoveryRetry,
  mcpDiscoveryFailureOf,
  __resetMcpDiscoveryStateForTest,
  __setMcpDiscoveryClockForTest,
} from '../../src/main/agent/mcp-bridge';
import { emitChildIpcMessage } from './child-ipc-sim';

const originalSend = process.send;

/** process.send 桩收到的上行消息（子 → 主） */
let sent: Array<Record<string, unknown>> = [];

const isListTools = (m: Record<string, unknown>): boolean => m.type === 'mcp:listTools';

/** 任务书夹具：cfg = { workspaceId: 'ws', mcpNames: [...] } */
const cfg = (mcpNames: string[]): { workspaceId: string; mcpNames: string[] } => ({
  workspaceId: 'ws',
  mcpNames,
});

/** 等到恰好 n 条 mcp:listTools 已发出，返回它们（配对 id 用） */
async function waitForSentLists(n: number): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => expect(sent.filter(isListTools)).toHaveLength(n));
  return sent.filter(isListTools);
}

/** 以 {id, tools} / {id, error} 应答一条 mcp:listTools 请求（id 取发出的消息） */
function answerListTools(req: Record<string, unknown>, payload: { tools?: unknown; error?: string }): void {
  emitChildIpcMessage({ id: req.id, ...payload });
}

let restoreStderr: (() => void) | undefined;

beforeEach(() => {
  // 真实实现会写 stderr 的「发现失败（已跳过）」行——测试输出保持干净
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  restoreStderr = () => stderrSpy.mockRestore();
  __resetMcpDiscoveryStateForTest();
  __setMcpDiscoveryClockForTest(() => 1_000_000_000_000);
  sent = [];
  process.send = ((msg: unknown): boolean => {
    sent.push(msg as Record<string, unknown>);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  // B1 / B5 / B6 / B7 启用了 fake timers；无论用例成败都还原真钟，B2–B4 与后续文件保持真定时器行为
  vi.useRealTimers();
  process.send = originalSend;
  restoreStderr?.();
});

describe('启动期 MCP 发现预算（agent-wake-reliability · 子进程侧）', () => {
  it('B1 第一个 server 超时 + 总预算用尽：只发一条请求，两条都登记且到期', async () => {
    // 评审 Important 1 修订：总预算（10ms）严格小于单 server 超时（20ms），
    // 但真钟下「只发一条」零裕量——第一条请求被钳到剩余预算，iteration-2 的
    // remaining 恰好压在 0 上；且 Node 定时器唤醒走 libuv 时钟、与 Date.now()
    // 不同源，唤醒快过时钟偏移时 remaining 可能算出 1（slow-b 会拿到请求）。
    // 改用 fake timers：时钟与到点严格同步，advance 10ms 后 remaining 恰为 0，
    // 断言逐字节确定，不依赖唤醒延迟与时钟偏移的赛跑。
    vi.useFakeTimers();
    const p = discoverMcpTools(cfg(['slow-a', 'slow-b']) as never, { perServerMs: 20, totalMs: 10 });
    // 第一条请求在 discoverMcpTools 的首个 await 之前同步发出——同步断言，
    // 不经 vi.waitFor（fake timers 下 waitFor 的轮询定时器也被 fake，没必要）
    expect(sent.filter(isListTools)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10); // 10ms 到点：第一条超时落地、时钟同步 +10
    await p; // iteration-2 remaining = 0：slow-b 零请求、按预算用尽登记
    expect(sent.filter(isListTools)).toHaveLength(1);
    expect(mcpDiscoveryFailureOf('slow-a')).toMatch(/工具发现超时/);
    expect(mcpDiscoveryFailureOf('slow-b')).toMatch(/启动期发现预算已用尽/);
    expect(hasDueMcpDiscoveryRetry(cfg(['slow-a', 'slow-b']) as never)).toBe(true);
  });

  it('B2 快速 server：两条都返回、无失败登记', async () => {
    const p = discoverMcpTools(cfg(['fast-a', 'fast-b']) as never, { perServerMs: 1000, totalMs: 2000 });
    const first = await waitForSentLists(1);
    answerListTools(first[0]!, { tools: [{ name: 't0', description: 'd', inputSchema: {} }] });
    const second = await waitForSentLists(2);
    answerListTools(second[1]!, { tools: [{ name: 't1', description: 'd', inputSchema: {} }] });
    expect((await p).map((d) => d.name)).toEqual(['mcp:fast-a:t0', 'mcp:fast-b:t1']);
    expect(mcpDiscoveryFailureOf('fast-a')).toBeNull();
    expect(mcpDiscoveryFailureOf('fast-b')).toBeNull();
  });

  it('B3 总预算 0：零请求，全部按预算用尽登记', async () => {
    const p = discoverMcpTools(cfg(['a', 'b']) as never, { perServerMs: 10, totalMs: 0 });
    expect(await p).toEqual([]);
    expect(sent.filter(isListTools)).toHaveLength(0);
    expect(mcpDiscoveryFailureOf('a')).toMatch(/启动期发现预算已用尽/);
    expect(mcpDiscoveryFailureOf('b')).toMatch(/启动期发现预算已用尽/);
  });

  it('B4 预算跳过 → 回合起点重试仍发请求并恢复（预算不泄漏到重试路径）', async () => {
    const boot = discoverMcpTools(cfg(['slow']) as never, { perServerMs: 20, totalMs: 20 });
    await waitForSentLists(1);
    await boot; // 第一条超时
    const rp = retryFailedMcpDiscovery(cfg(['slow']) as never);
    const reqs = await waitForSentLists(2);
    answerListTools(reqs[1]!, { tools: [{ name: 'q', description: 'd', inputSchema: {} }] });
    expect(await rp).toEqual([{ name: 'mcp:slow:q', description: 'd', inputSchema: {} }]);
    expect(mcpDiscoveryFailureOf('slow')).toBeNull();
  });

  it('B5 回合起点重试不吃预算：重试超时仍是缺省 30s', async () => {
    vi.useFakeTimers();
    const boot = discoverMcpTools(cfg(['slow']) as never, { perServerMs: 20, totalMs: 20 });
    await vi.advanceTimersByTimeAsync(20);
    await boot; // 启动期 20ms 预算到点：登记失败，首次失败立即到期
    const rp = retryFailedMcpDiscovery(cfg(['slow']) as never);
    expect(sent.filter(isListTools)).toHaveLength(2); // 重试请求已发出；不应答
    const bootFailure = mcpDiscoveryFailureOf('slow');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mcpDiscoveryFailureOf('slow')).toBe(bootFailure); // 29.999s 未到点
    await vi.advanceTimersByTimeAsync(1);
    await rp;
    expect(mcpDiscoveryFailureOf('slow')).toMatch(/工具发现超时（30s）$/);
  });

  it('B6 后续 server 的超时钳到总预算剩余', async () => {
    vi.useFakeTimers();
    let settled = false;
    const p = discoverMcpTools(cfg(['slow-a', 'slow-b']) as never, { perServerMs: 100, totalMs: 150 });
    void p.then(() => {
      settled = true;
    });
    expect(sent.filter(isListTools)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100); // A 按单 server 预算 100ms 超时
    expect(mcpDiscoveryFailureOf('slow-a')).not.toBeNull();
    expect(sent.filter(isListTools)).toHaveLength(2); // B 的请求此时才发出
    await vi.advanceTimersByTimeAsync(49); // B 的超时 = min(100, 剩余 50) = 50ms
    expect(settled).toBe(false);
    expect(mcpDiscoveryFailureOf('slow-b')).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // 断言在 await p 之前：钳制失效（B 拿满单 server 预算 100ms）时 settled 保持
    // false——这里先红（expected false to be true），而不是 await p 永不结算挂到
    // 用例超时、失败信息只剩 "Test timed out"；await p 留在后面照常让 promise 结算
    expect(settled).toBe(true);
    await p;
    expect(mcpDiscoveryFailureOf('slow-b')).not.toBeNull();
  });

  it('B7 超时文案的秒数至多一位小数、整秒不带小数点', async () => {
    vi.useFakeTimers();
    // x：单 server 预算 10s 没被钳 → 10s；y：只剩 4.32s → 4.3s
    const p = discoverMcpTools(cfg(['x', 'y']) as never, { perServerMs: 10_000, totalMs: 14_320 });
    await vi.advanceTimersByTimeAsync(14_320);
    await p;
    expect(mcpDiscoveryFailureOf('x')).toBe('MCP x 工具发现超时（10s）');
    expect(mcpDiscoveryFailureOf('y')).toBe('MCP y 工具发现超时（4.3s）');
    __resetMcpDiscoveryStateForTest();
    // z：钳到 9.987s → 进位成 10s
    const q = discoverMcpTools(cfg(['z']) as never, { perServerMs: 10_000, totalMs: 9_987 });
    await vi.advanceTimersByTimeAsync(9_987);
    await q;
    expect(mcpDiscoveryFailureOf('z')).toBe('MCP z 工具发现超时（10s）');
  });
});
