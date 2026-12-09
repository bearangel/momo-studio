// electron/tests/agent/mcp-discovery-retry.test.ts
//
// MCP 工具发现失败登记与退避重试（2026-12-09 mcp-session-recovery ·乙·子进程侧）回归锁。
//
// 契约（mcp-bridge.ts）：
//   - discoverMcpTools 失败经 reportDiscoveryFailure 登记 {error, failures, nextRetryAt}，
//     stderr 一行与 mcp-discovery-failed 消息形状逐字不变
//   - 首次失败立即到期（failures=1 → nextRetryAt=0）；之后 60s → 5min → 15min（封顶）退避
//   - retryFailedMcpDiscovery 对到期服务器并行各重试一次：成功删登记并发
//     {type:'mcp-discovery-recovered', serverName}（R19：主进程撤回待发提示），
//     失败走同一登记路径；永不抛错
//   - 错误文本收敛：非 Error / message 为空时 String() 化，不再出现 'undefined'
//
// 夹具：forks 池下 tests/setup/forks-ipc-guard.ts 已把 process.send 置 undefined——
// beforeEach 换成「把消息推进 sent 数组并返回 true」的桩（保存 / 还原照
// cycle-turn-start.test.ts 的 originalSend 做法）；应答一律经 child-ipc-sim 的
// emitChildIpcMessage（forks 池下 process.emit('message') 会撞 vitest 反序列化
// 监听抛 TypeError）。只 mock IPC 进程边界，mcp-bridge 全真。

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

/** 注入时钟的当前值（用例内推进，走退避节奏断言） */
let clock = 1_000_000_000_000;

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
  await vi.waitFor(() => {
    expect(sent.filter(isListTools)).toHaveLength(n);
  });
  return sent.filter(isListTools);
}

/** 以 {id, tools} / {id, error} 应答一条 mcp:listTools 请求（id 取发出的消息；
 * tools 形状故意收宽成 unknown——X4 要发的就是畸形形状） */
function answerListTools(req: Record<string, unknown>, payload: { tools?: unknown; error?: string }): void {
  emitChildIpcMessage({ id: req.id, ...payload });
}

/** 让 ms 以给定 error 登记一次启动失败（failures=1 → 立即到期） */
async function seedBootFailure(error: string): Promise<void> {
  // discoverMcpTools 收全量 RuntimeConfig——裁剪形状与既有 notice 测试同款 as never
  const p = discoverMcpTools(cfg(['ms']) as never);
  const [req] = await waitForSentLists(1);
  answerListTools(req!, { error });
  await p;
}

beforeEach(() => {
  __resetMcpDiscoveryStateForTest();
  __setMcpDiscoveryClockForTest(() => clock);
  sent = [];
  process.send = ((msg: unknown): boolean => {
    sent.push(msg as Record<string, unknown>);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  process.send = originalSend;
});

describe('MCP 发现失败登记与退避重试（mcp-session-recovery ·乙·子进程侧）', () => {
  it('B1. 启动失败登记 → 到期重试成功 → 删登记、发 recovered、不再发 failed', async () => {
    await seedBootFailure('连不上');
    expect(mcpDiscoveryFailureOf('ms')).toBe('连不上');
    expect(hasDueMcpDiscoveryRetry(cfg(['ms']))).toBe(true);

    const rp = retryFailedMcpDiscovery(cfg(['ms']));
    const retryReqs = await waitForSentLists(2);
    answerListTools(retryReqs[1]!, {
      tools: [{ name: 'query', description: 'd', inputSchema: {} }],
    });
    expect(await rp).toEqual([
      { name: 'mcp:ms:query', description: 'd', inputSchema: {} },
    ]);
    expect(mcpDiscoveryFailureOf('ms')).toBeNull();
    // 重试成功不再发 mcp-discovery-failed（仍是 boot 那一条）
    expect(sent.filter((m) => m.type === 'mcp-discovery-failed')).toHaveLength(1);
    // 发了一条 mcp-discovery-recovered（R19 线协议，追加型）
    expect(sent.filter((m) => m.type === 'mcp-discovery-recovered')).toEqual([
      { type: 'mcp-discovery-recovered', serverName: 'ms' },
    ]);
  });

  it('B2. 重试仍失败 → 返回空、登记更新、再发一条 failed（serverName/error 精确）、此刻不到期', async () => {
    await seedBootFailure('连不上');

    const rp = retryFailedMcpDiscovery(cfg(['ms']));
    const retryReqs = await waitForSentLists(2);
    answerListTools(retryReqs[1]!, { error: '还是连不上' });
    expect(await rp).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms')).toBe('还是连不上');
    const failedMsgs = sent.filter((m) => m.type === 'mcp-discovery-failed');
    expect(failedMsgs).toHaveLength(2);
    expect(failedMsgs[1]).toEqual({
      type: 'mcp-discovery-failed',
      serverName: 'ms',
      error: '还是连不上',
    });
    // failures=2 → 退避 60s 未到，此刻不到期
    expect(hasDueMcpDiscoveryRetry(cfg(['ms']))).toBe(false);
  });

  it('B3. 退避节奏：首次失败立即到期；之后 60s → 5min → 15min；再失败两次仍 15min（封顶）', async () => {
    // boot 失败（failures=1 → nextRetryAt=0）：立即到期
    await seedBootFailure('e1');
    expect(hasDueMcpDiscoveryRetry(cfg(['ms']))).toBe(true);

    /** 重试失败一次并断言冷却窗口：advance < 冷却 不到期、advance ≥ 冷却 到期 */
    async function expectCooldown(ms: number): Promise<void> {
      const t = clock;
      // 数量要在调用重试之前取——重试请求是同步发出的
      const before = sent.filter(isListTools).length;
      const rp = retryFailedMcpDiscovery(cfg(['ms']));
      const reqs = await waitForSentLists(before + 1);
      answerListTools(reqs[reqs.length - 1]!, { error: `e-${ms}` });
      expect(await rp).toEqual([]);
      clock = t + ms - 1;
      expect(hasDueMcpDiscoveryRetry(cfg(['ms']))).toBe(false);
      clock = t + ms;
      expect(hasDueMcpDiscoveryRetry(cfg(['ms']))).toBe(true);
    }

    await expectCooldown(60_000); // failures=2
    await expectCooldown(300_000); // failures=3
    await expectCooldown(900_000); // failures=4
    await expectCooldown(900_000); // failures=5（封顶）
    await expectCooldown(900_000); // failures=6（仍封顶）
  });

  it('B4. 两个到期服务器：任何应答之前，两条 mcp:listTools 都已发出（并行）', async () => {
    // boot 循环是逐个 await 的：先应答 a 的请求，b 的请求才会发出
    const p = discoverMcpTools(cfg(['a', 'b']) as never);
    const [reqA] = await waitForSentLists(1);
    answerListTools(reqA!, { error: 'ea' });
    const bootReqs = await waitForSentLists(2);
    answerListTools(bootReqs[1]!, { error: 'eb' });
    await p;

    const rp = retryFailedMcpDiscovery(cfg(['a', 'b']));
    // 不给任何应答：两条重试请求应已发出（Promise.all 并行，不排队）
    await vi.waitFor(() => {
      const retryReqs = sent.filter(isListTools).slice(2);
      expect(retryReqs).toHaveLength(2);
      expect(new Set(retryReqs.map((m) => m.mcpName))).toEqual(new Set(['a', 'b']));
    });
    // 收尾应答（两条都失败即可），避免悬挂 30s 超时器
    for (const req of sent.filter(isListTools).slice(2)) {
      answerListTools(req, { error: 'x' });
    }
    expect(await rp).toEqual([]);
  });

  it('X1. process.send 对 mcp:listTools 同步抛字符串 → 不抛；登记与上报 error 都是 boom（非 undefined）', async () => {
    process.send = ((msg: unknown): boolean => {
      const m = msg as { type?: string };
      if (m.type === 'mcp:listTools') throw 'boom';
      sent.push(m);
      return true;
    }) as NonNullable<typeof process.send>;

    // 不抛：字符串抛出物经 Promise executor 变 rejection，catch 路径收敛
    const defs = await discoverMcpTools(cfg(['ms']) as never);
    expect(defs).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms')).toBe('boom');
    expect(sent.filter((m) => m.type === 'mcp-discovery-failed')).toEqual([
      { type: 'mcp-discovery-failed', serverName: 'ms', error: 'boom' },
    ]);
  });

  it('X2. process.send 为 undefined → 重试不抛、返回空、登记文本含「工具发现不可用」', async () => {
    await seedBootFailure('连不上');

    process.send = originalSend; // forks 守卫置的 undefined
    expect(await retryFailedMcpDiscovery(cfg(['ms']))).toEqual([]);
    expect(mcpDiscoveryFailureOf('ms')).toContain('工具发现不可用');
  });

  it('X3. 登记了 ms 的失败但 mcpNames 为空 → hasDue=false、不发请求', async () => {
    await seedBootFailure('连不上');

    expect(hasDueMcpDiscoveryRetry({ workspaceId: 'ws', mcpNames: [] })).toBe(false);
    const before = sent.length;
    expect(await retryFailedMcpDiscovery({ workspaceId: 'ws', mcpNames: [] })).toEqual([]);
    expect(sent.length).toBe(before);
  });

  it('X4. 重试应答的工具列表形状畸形（{} / 字符串）→ 不抛、登记保留、无 recovered、各补一条 failed（整分支评审修复波）', async () => {
    // 主进程回 `{ id, tools: {} }` 或 `'abc'` 时旧写法在 try 外抛
    // `tools.map is not a function`——登记已删、recovered 已发：函数层
    // 「永不抛错」被破坏，待发提示被撤回而工具缺失。修法：取结果 → 形状校验 →
    // 删登记 → 发 recovered → map 整体进 try，畸形走既有失败路径。
    for (const bad of [{}, 'abc'] as const) {
      __resetMcpDiscoveryStateForTest();
      sent = [];
      await seedBootFailure('连不上');

      const rp = retryFailedMcpDiscovery(cfg(['ms']));
      const retryReqs = await waitForSentLists(2);
      answerListTools(retryReqs[1]!, { tools: bad });
      expect(await rp).toEqual([]); // 不抛、返回空
      // 登记保留且换成形状错误的文本（走既有失败路径）
      expect(mcpDiscoveryFailureOf('ms')).toContain('不是数组');
      expect(mcpDiscoveryFailureOf('ms')).toBe('主进程返回的工具列表不是数组');
      // 不发 recovered（恢复没有发生，待发提示不被撤回）
      expect(sent.filter((m) => m.type === 'mcp-discovery-recovered')).toHaveLength(0);
      // boot 一条 + 重试一条 mcp-discovery-failed（重试那条是形状错误的文本）
      const failedMsgs = sent.filter((m) => m.type === 'mcp-discovery-failed');
      expect(failedMsgs).toHaveLength(2);
      expect(failedMsgs[1]).toEqual({
        type: 'mcp-discovery-failed',
        serverName: 'ms',
        error: '主进程返回的工具列表不是数组',
      });
    }
  });
});
