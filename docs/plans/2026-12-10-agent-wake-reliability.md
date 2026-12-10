# Agent 唤醒可靠性修复 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复两个「agent 没被叫醒」的缺陷：启动期的 MCP 发现把 runtime 握手拖过 30s；人工答复被 steer 进一个正在结束的回合而丢失。

**Architecture:** 甲（启动握手）只动子进程发现与父进程超时：`discoverMcpTools` 接受启动预算（单 server 10s / 总 20s），超时 / 跳过的 server 走既有失败登记、首回合重试；父进程就绪超时 30s → 60s。乙（人工答复）在 RouterService 新增 `routeHumanAnswer`：目标队长忙时不 steer，排队；回合结束的空闲边沿 flush 叫起新回合；新回合 task-config 发出后清掉更早的排队项（新回合历史已含答复行）。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS + runtime 子进程）、vitest（electron 套件跑在 Electron 二进制 node 模式）、真实 SQLite 夹具、fake child / child-ipc-sim。

**Spec:** `docs/specs/2026-12-10-agent-wake-reliability-design.md`（下称「设计」；裁定编号 A1–A9 / B1–B12 与本文一致）。消费面矩阵：`.omo/feature-matrices/2026-12-10-runtime-boot-mcp-budget.md`、`.omo/feature-matrices/2026-12-10-human-answer-wake.md`。

## Global Constraints

- 分支 `fix/agent-wake-reliability`，从 `main` 切出；Conventional Commits，提交说明用中文；**不动版本号**（修复不递增 alpha 号）。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。源码注释用中文。
- `electron/src/main/agent/mcp-bridge.ts` 是子进程侧叶子模块，**不得 import `runtime-entry`**；预算常量与接口留在本模块。
- 本次不改 IPC、数据库迁移、renderer、`human_requests` 状态机、任务 / run 状态机；`answerHuman` 的 live / `resumeFromWaiting` / 插件总闸判定不变。
- 有未闭合周期的会话保留既有 `routeUserChat` 注入路径（B2），不进入新队列。
- 回归锁只 mock 进程 / 时间 / DB 边界；子进程下行消息用 `electron/tests/agent/child-ipc-sim.ts` 的 `emitChildIpcMessage`，**不要** `process.emit('message', …)`（forks 池下会抛 TypeError）。
- 先红后绿。落地即绿的锁必须做变异验证：至少两种变异、每种恰好让目标用例变红、每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`；红 / 还原 / 绿的输出写进实现报告。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`；全量命令后面不加位置参数；两个 workspace 依次各跑一遍，核对汇总行的文件数与用例数。新 worktree 先 `cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`，取数前 `cd electron && npx pnpm@9.0.0 build`。
- 测试的用户数据目录经 `AP_USER_DATA_DIR` 指到临时目录；跑前跑后核对 `~/.momo-studio/state.db-wal` 的修改时间没变。
- 命令统一写 `npx pnpm@9.0.0`。typecheck：`npx pnpm@9.0.0 typecheck`；lint：`npx pnpm@9.0.0 lint`（electron 的 lint 不扫 tests，测试文件手工 `cd electron && npx eslint <文件>`）。

## Review Focus

设计隐含、但最容易伤到使用者的五类输入——每条都钉在拥有那段代码的任务里：

1. **多个慢 MCP 串行**：前两个各耗 10s，总预算 20s 用尽后剩下的 server 不能再发请求；它们必须被登记、首回合重试，而不是静默消失。→ 任务 1 的 B1 / B3。
2. **剩余预算小于单 server 预算**：请求超时必须取 `min(单 server, 剩余)`，不能超出总预算。→ 任务 1 的 B1。
3. **人工答复在回合结束前 1-2 秒到达**：不能 steer（那个回合不会再有下一轮 LLM 请求）；必须入队，回合结束立即叫起。→ 任务 3 的 B1 / B2。
4. **排队期间用户又发消息开了新回合**：新回合的历史已含答复行，不能再补叫一次。→ 任务 3 的 B3。
5. **会话急停 / 解散 / Router 停止**：队列必须清空，不能向死会话叫起。→ 任务 3 的 B4 / B7。
6. **同一 agent 的多会话并发**：A 的答复排队、A 先结束但 runner 仍忙于 B，B 的空闲边沿也必须把 A 的排队项叫起。→ 任务 3 的 B8。

---

### Task 1: 启动期 MCP 发现预算（子进程）

**Files:**
- Modify: `electron/src/main/agent/mcp-bridge.ts:16-52`（常量与 `requestMcpListTools`）、`:102-124`（`discoverMcpTools`）
- Create: `electron/tests/agent/mcp-discovery-budget.test.ts`

**Interfaces:**
- Produces（任务 2 用）：`export const BOOT_MCP_DISCOVERY_PER_SERVER_MS = 10_000`；`export const BOOT_MCP_DISCOVERY_TOTAL_MS = 20_000`；`export interface McpBootDiscoveryBudget { perServerMs: number; totalMs: number }`。
- Produces（任务 2 用）：`requestMcpListTools(workspaceId: string, mcpName: string, timeoutMs?: number): Promise<McpToolInfo[]>`（缺省 `MCP_CALL_TIMEOUT_MS`）。
- Produces（任务 2 用）：`discoverMcpTools(config: RuntimeConfig, budget?: McpBootDiscoveryBudget): Promise<LLMToolDef[]>`。
- Consumes：既有 `reportDiscoveryFailure` / `toMcpToolDefs`；`retryFailedMcpDiscovery` 行为不变（仍用缺省 30s）。

- [ ] **Step 1: 写失败用例（`mcp-discovery-budget.test.ts`）**

夹具照 `electron/tests/agent/mcp-discovery-retry.test.ts` 头部（真实 `mcp-bridge`、`process.send` 桩、`emitChildIpcMessage`、`__resetMcpDiscoveryStateForTest`、`__setMcpDiscoveryClockForTest`）。新增：

```ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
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
let sent: Array<Record<string, unknown>> = [];
const isListTools = (m: Record<string, unknown>): boolean => m.type === 'mcp:listTools';
const cfg = (mcpNames: string[]): { workspaceId: string; mcpNames: string[] } => ({ workspaceId: 'ws', mcpNames });

async function waitForSentLists(n: number): Promise<Array<Record<string, unknown>>> {
  await vi.waitFor(() => expect(sent.filter(isListTools)).toHaveLength(n));
  return sent.filter(isListTools);
}
function answerListTools(req: Record<string, unknown>, payload: { tools?: unknown; error?: string }): void {
  emitChildIpcMessage({ id: req.id, ...payload });
}

beforeEach(() => {
  __resetMcpDiscoveryStateForTest();
  __setMcpDiscoveryClockForTest(() => 1_000_000_000_000);
  sent = [];
  process.send = ((msg: unknown): boolean => { sent.push(msg as Record<string, unknown>); return true; }) as NonNullable<typeof process.send>;
});
afterEach(() => { process.send = originalSend; });

it('B1 第一个 server 超时 + 总预算用尽：只发一条请求，两条都登记且到期', async () => {
  const p = discoverMcpTools(cfg(['slow-a', 'slow-b']) as never, { perServerMs: 20, totalMs: 20 });
  await waitForSentLists(1);
  await p; // 20ms 超时后返回；不回答第一条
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
```

- [ ] **Step 2: 跑红**

```bash
cd electron && node scripts/test.mjs tests/agent/mcp-discovery-budget.test.ts
```

Expected: 编译失败 / `discoverMcpTools` 第二个参数不存在、预算常量不存在。

- [ ] **Step 3: 实现预算**

`mcp-bridge.ts`：

```ts
/** 启动期单 server 发现预算（只在 boot 使用；回合起点重试 / 工具调用仍是 30s） */
export const BOOT_MCP_DISCOVERY_PER_SERVER_MS = 10_000;
/** 启动期发现总预算 */
export const BOOT_MCP_DISCOVERY_TOTAL_MS = 20_000;

export interface McpBootDiscoveryBudget {
  perServerMs: number;
  totalMs: number;
}

function requestMcpListTools(
  workspaceId: string,
  mcpName: string,
  timeoutMs: number = MCP_CALL_TIMEOUT_MS,
): Promise<McpToolInfo[]> { /* 现有实现，timer / 错误文本用 timeoutMs */ }

export async function discoverMcpTools(
  config: RuntimeConfig,
  budget?: McpBootDiscoveryBudget,
): Promise<LLMToolDef[]> {
  const defs: LLMToolDef[] = [];
  const startedAt = Date.now();
  for (const mcpName of config.mcpNames) {
    let timeoutMs = MCP_CALL_TIMEOUT_MS;
    if (budget) {
      const remaining = budget.totalMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        reportDiscoveryFailure(
          mcpName,
          new Error(`启动期发现预算已用尽（${budget.totalMs / 1000}s，将在回合起点重试）`),
        );
        continue;
      }
      timeoutMs = Math.min(budget.perServerMs, remaining);
    }
    try {
      const tools = await requestMcpListTools(config.workspaceId, mcpName, timeoutMs);
      defs.push(...toMcpToolDefs(mcpName, tools));
    } catch (err) {
      reportDiscoveryFailure(mcpName, err);
    }
  }
  return defs;
}
```

- [ ] **Step 4: 跑绿**

```bash
cd electron && node scripts/test.mjs tests/agent/mcp-discovery-budget.test.ts
cd electron && node scripts/test.mjs tests/agent/mcp-discovery-retry.test.ts
```

Expected: 两个文件全绿；既有重试用例不受影响。

- [ ] **Step 5: 变异验证**

1. 删掉 `remaining <= 0` 的跳过分支（改成总是发请求）→ B1 / B3 必须红；`git checkout -- electron/src/main/agent/mcp-bridge.ts` 还原。
2. 把 `retryFailedMcpDiscovery` 也改成传预算（或把 `discoverMcpTools` 的预算做成模块级强制）→ B4 必须红；还原。
3. 核对 `git status --porcelain` 只剩本任务新增 / 修改。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/mcp-bridge.ts electron/tests/agent/mcp-discovery-budget.test.ts
git commit -m "fix: 启动期 MCP 发现加预算（避免拖垮 runtime 握手）"
```

---

### Task 2: boot 传预算 + 父进程握手超时 60s

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts:889`（传预算）、`electron/src/main/agent/runtime-spawner.ts:64-68`（超时 60s 并导出）
- Modify: `electron/tests/agent/runtime-boot-handshake.test.ts`（加关系锁）

**Interfaces:**
- Consumes（任务 1）：`BOOT_MCP_DISCOVERY_PER_SERVER_MS` / `BOOT_MCP_DISCOVERY_TOTAL_MS` / `McpBootDiscoveryBudget`。
- Produces：`export const RUNTIME_READY_TIMEOUT_MS = 60_000`。
- Produces：`runtime-entry.ts` 顶部 `const BOOT_MCP_DISCOVERY_BUDGET: McpBootDiscoveryBudget = { perServerMs: BOOT_MCP_DISCOVERY_PER_SERVER_MS, totalMs: BOOT_MCP_DISCOVERY_TOTAL_MS }`。

- [ ] **Step 1: 写常量关系锁（红）**

`runtime-boot-handshake.test.ts` 顶部加：

```ts
import { RUNTIME_READY_TIMEOUT_MS } from '../../src/main/agent/runtime-spawner';
import { BOOT_MCP_DISCOVERY_TOTAL_MS } from '../../src/main/agent/mcp-bridge';

it('默认握手超时覆盖启动发现预算 + 30s 余量', () => {
  expect(RUNTIME_READY_TIMEOUT_MS).toBeGreaterThanOrEqual(BOOT_MCP_DISCOVERY_TOTAL_MS + 30_000);
});
```

- [ ] **Step 2: 跑红**

```bash
cd electron && node scripts/test.mjs tests/agent/runtime-boot-handshake.test.ts
```

Expected: `RUNTIME_READY_TIMEOUT_MS` 未导出（编译失败）。

- [ ] **Step 3: 实现**

- `runtime-spawner.ts`：`const RUNTIME_READY_TIMEOUT_MS = 30_000;` → `export const RUNTIME_READY_TIMEOUT_MS = 60_000;`；注释改为「子进程 boot（启动 + 有界 MCP 发现 + 装配）远短于此值；发现预算见 mcp-bridge」。
- `runtime-entry.ts` 顶部 import 预算常量与类型；`buildRuntimeContext` 里 `...(await discoverMcpTools(config))` → `...(await discoverMcpTools(config, BOOT_MCP_DISCOVERY_BUDGET))`。

- [ ] **Step 4: 跑绿 + 类型检查**

```bash
cd electron && node scripts/test.mjs tests/agent/runtime-boot-handshake.test.ts
cd electron && node scripts/test.mjs tests/agent/runtime-boot-handshake-fork.test.ts
npx pnpm@9.0.0 typecheck
```

Expected: 全绿；fork 用例在 dist 缺失时 skip（不因 skip 判失败）。

- [ ] **Step 5: 变异验证**

把 `RUNTIME_READY_TIMEOUT_MS` 改回 `30_000` → 关系锁红；还原。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/runtime-spawner.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent/runtime-boot-handshake.test.ts
git commit -m "fix: runtime 握手超时提到 60s，boot 发现改用预算"
```

---

### Task 3: Router 人工答复队列（核心）

**Files:**
- Modify: `electron/src/main/agent/router-service.ts`（模块级队列 + `routeHumanAnswer` + flush + 清队列 + 测试钩子）
- Create: `electron/tests/agent/router-human-answer.test.ts`

**Interfaces:**
- Produces（任务 4 用）：`routeHumanAnswer(input: RouteHumanAnswerInput): Promise<void>`；`export interface RouteHumanAnswerInput { sessionId: string; assignmentId: string; body: string; streamSessionId?: string }`。
- Produces（任务 4 用）：`export function clearPendingHumanAnswers(sessionId: string): void`；`__pendingHumanAnswersForTest()` / `__resetPendingHumanAnswersForTest()`。
- Produces（内部）：`PendingHumanAnswer { body; streamSessionId?; queuedAt; assignmentId }`；`flushPendingHumanAnswers(endingSessionId: string, assignmentId: string): boolean` 按 assignmentId 遍历**所有**有排队项的会话，返回值只表示**结束会话本身**是否被叫起（兄弟会话的叫起不跳过结束会话的闭合 / 提醒）。
- Consumes：`getLaneOf` / `hasLaneClaim` / `hasOpenCycle` / `receiptDelivery.onLeaderIdle` / `routeUserChat` / `dispatchChatTask` 的 `registerLane` 收尾点。

- [ ] **Step 1: 写失败用例（`router-human-answer.test.ts`）**

夹具照 `electron/tests/agent/cycle-idle-edge.test.ts` 的 `beforeEach`（真实 SQLite、workspace / agent_definitions / workspace_agent_members / session + leader、`mkRunner`、`runners`、`new RouterService({ runners, ensureRunner })`、`vi.useFakeTimers()`、`idle()` / `flushWake()` / `leaderBusyWithStream()` helper）。`beforeEach` 额外调用 `__resetPendingHumanAnswersForTest()`，`afterEach` 调用 `__resetPendingHumanAnswersForTest()`。

```ts
it('B1 队长回合在跑：不入 steer、不派发，队列 1 条', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({
    sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准', streamSessionId: 's-ans',
  });
  expect(pm.steer).not.toHaveBeenCalled();
  expect(pm.executeTask).not.toHaveBeenCalled();
  expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
});

it('B2 回合结束的空闲边沿：叫起新回合，正文与流 id 取自排队项', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({
    sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准', streamSessionId: 's-ans',
  });
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1);
  const task = pm.executeTask.mock.calls[0]![0] as TaskConfig;
  expect(task.body).toBe('【人工答复】批准');
  expect(task.streamSessionId).toBe('s-ans');
  expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
});

it('B3 排队期间用户消息开了新回合：历史已含答复行，不再补叫', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  leaderRoundEnded('s-live');
  await svc.routeUserChat({ sessionId: sess1, assignmentId: 'inst-pm', body: '用户新消息' });
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1); // 只有用户消息那一回合
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1); // 队列已被新回合清除
});

it('B4 stopAll 清空队列：idle 不再叫起', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  svc.stopAll(sess1);
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).not.toHaveBeenCalled();
  expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
});

it('B5 空闲时直接答复：立即派发，队列空', async () => {
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1);
  expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
});

it('B6 未闭合周期：走既有 routeUserChat 注入路径，不进入新队列', async () => {
  insertCycleAnchor(sess1, []);
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
  expect(pm.executeTask).not.toHaveBeenCalled(); // 8s 合批窗口未到期
});

it('B7 会话解散清队列：idle 不再叫起', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  clearPendingHumanAnswers(sess1);
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).not.toHaveBeenCalled();
});

it('B8 同一 agent 的多会话：A 的回合先结束、B 仍在跑 → B 的空闲边沿也 flush A 的排队答复，且不吞掉 B 的周期闭合', async () => {
  // A（sess1）排队一条；B（sess2）也登记一个在跑回合，模拟「A 先结束但 runner 仍忙」
  leaderBusyWithStream('s-a', sess1);
  leaderBusyWithStream('s-b', sess2);
  insertCycleAnchor(sess2, []); // B 有未闭合周期——兄弟会话的叫起不能跳过 B 的闭合
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】A 的答复' });
  // A 的回合结束，但 runner 仍有 B 的回合 → 没有 A 的 onPmIdle
  leaderRoundEnded('s-a', sess1);
  // B 的回合结束 → runner 空闲，onPmIdle(sess2) 也要把 A 的排队项叫起
  idle(sess2);
  await flushWake();
  const bodies = pm.executeTask.mock.calls.map((c) => (c[0] as TaskConfig).body);
  expect(bodies).toContain('【人工答复】A 的答复');
  expect(__pendingHumanAnswersForTest().get(sess1)).toBeUndefined();
  // 兄弟会话的叫起不跳过结束会话（B）的周期闭合
  expect(hasOpenCycle(sess2).open).toBe(false);
});

it('B9 同一会话里别的成员开回合：不清队长的排队项', async () => {
  // 队长排队一条；同一会话的成员 inst-sub 被 kickoff（systemKickoff）→ 不能清队长的队列
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  leaderRoundEnded('s-live');
  await svc.routeUserChat({
    sessionId: sess1, assignmentId: 'inst-sub', body: '成员 kickoff', systemKickoff: true,
  });
  await flushWake();
  expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
  idle(sess1);
  await flushWake();
  const bodies = pm.executeTask.mock.calls.map((c) => (c[0] as TaskConfig).body);
  expect(bodies).toContain('【人工答复】批准');
});

it('B10 flush 时只有另一作用域的在跑车道、没有本会话的在途派发：保留队列不丢', async () => {
  // 模拟：A 的 base-scope 回合仍在跑（车道在场），team-scope 的空闲边沿到达
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  // 不经 idle() 清车道；直接调 onPmIdle，让 flush 看到 getLaneOf 在场但没有 claim
  svc.onPmIdle(sess1, 'inst-pm', false, 0, 'stop');
  await flushWake();
  expect(pm.executeTask).not.toHaveBeenCalled();
  expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(1);
});
```

> `flushWake()` 用 `await vi.advanceTimersByTimeAsync(20)`（与 `cycle-idle-edge.test.ts` 同款）；`routeHumanAnswer` 的 flush 是 async fire-and-forget，必须等一拍再断言。B8 依赖「`onPmIdle` 按 assignmentId 遍历全部有排队项的会话」，不要只 flush 结束的会话；B8 的 `hasOpenCycle(sess2).open === false` 锁「兄弟会话的叫起不跳过结束会话的闭合」。B9 锁「清除块按 assignmentId 过滤」；B10 锁「只有 `getLaneOf` 在场时保留队列」。

- [ ] **Step 2: 跑红**

```bash
cd electron && node scripts/test.mjs tests/agent/router-human-answer.test.ts
```

Expected: `routeHumanAnswer` / `__pendingHumanAnswersForTest` / `clearPendingHumanAnswers` 不存在。

- [ ] **Step 3: 实现**

1. `router-service.ts` 模块级（放在 `pendingCycleInjects` / `cycleInjectTimers` 附近）：

```ts
export interface RouteHumanAnswerInput {
  sessionId: string;
  assignmentId: string;
  body: string;
  streamSessionId?: string;
}

interface PendingHumanAnswer {
  body: string;
  streamSessionId?: string;
  queuedAt: number;
  /** 目标队长实例 id：空闲边沿按它挑出本 leader 名下所有有排队项的会话 */
  assignmentId: string;
}

const pendingHumanAnswers = new Map<string, PendingHumanAnswer[]>();

/** 会话解散时清（与 clearPendingCycleInject 同位置；导出给 im/session-ops） */
export function clearPendingHumanAnswers(sessionId: string): void {
  pendingHumanAnswers.delete(sessionId);
}

/** 测试钩子：浅拷贝快照（不暴露 live Map）/ 复位 */
export function __pendingHumanAnswersForTest(): ReadonlyMap<string, readonly PendingHumanAnswer[]> {
  return new Map([...pendingHumanAnswers].map(([k, v]) => [k, [...v] as const]));
}

export function __resetPendingHumanAnswersForTest(): void {
  pendingHumanAnswers.clear();
}
```

2. `RouterService.routeHumanAnswer`（B2 / B3）：

```ts
async routeHumanAnswer(input: RouteHumanAnswerInput): Promise<void> {
  if (hasOpenCycle(input.sessionId).open) {
    await this.routeUserChat(input);
    return;
  }
  const busy =
    getLaneOf(input.sessionId, input.assignmentId) !== null ||
    hasLaneClaim(input.sessionId, input.assignmentId);
  if (!busy) {
    await this.routeUserChat(input);
    return;
  }
  const item: PendingHumanAnswer = {
    body: input.body,
    ...(input.streamSessionId !== undefined ? { streamSessionId: input.streamSessionId } : {}),
    queuedAt: Date.now(),
    assignmentId: input.assignmentId,
  };
  const cur = pendingHumanAnswers.get(input.sessionId);
  if (cur) cur.push(item);
  else pendingHumanAnswers.set(input.sessionId, [item]);
  logger.info('人工答复已排队（目标回合在跑）', {
    sessionId: input.sessionId,
    assignmentId: input.assignmentId,
    count: pendingHumanAnswers.get(input.sessionId)!.length,
  });
}
```

3. `flushPendingHumanAnswers`（B5 / B6）与 `onPmIdle` 调用点：

```ts
private flushPendingHumanAnswers(endingSessionId: string, assignmentId: string): boolean {
  // B5：同一 agent 可能在多个会话各有回合；空闲边沿时它的全部回合已归零，
  // 逐会话复核并叫起——不能只处理最后结束的那个会话。
  // 返回值只看结束会话本身是否被叫起：兄弟会话的叫起不跳过结束会话的闭合 / 提醒。
  let wokeEnding = false;
  for (const [sessionId, items] of [...pendingHumanAnswers]) {
    if (!items.some((i) => i.assignmentId === assignmentId)) continue;
    // B6：本会话该 agent 的在途派发 → 它的清除块会处理；另一作用域的在跑回合 / 陈旧条目 → 保留
    if (hasLaneClaim(sessionId, assignmentId)) {
      pendingHumanAnswers.delete(sessionId);
      logger.info('人工答复排队项让位给并发新回合', { sessionId, assignmentId, count: items.length });
      continue;
    }
    if (getLaneOf(sessionId, assignmentId)) continue;
    pendingHumanAnswers.delete(sessionId);
    const body = items.map((i) => i.body).join('\n\n');
    const streamSessionId = [...items].reverse().find((i) => i.streamSessionId)?.streamSessionId;
    logger.info('人工答复排队项叫起新回合', { sessionId, assignmentId, count: items.length });
    if (sessionId === endingSessionId) wokeEnding = true;
    void this.routeUserChat({
      sessionId,
      assignmentId,
      body,
      ...(streamSessionId !== undefined ? { streamSessionId } : {}),
    }).catch((err: unknown) => {
      logger.warn('人工答复叫起失败（答复行已落库）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return wokeEnding;
}
```

`onPmIdle` 内、`if (this.receiptDelivery.onLeaderIdle(sessionId)) return;` 之后、`if (forcedExit) return;` 之前插入：

```ts
if (this.flushPendingHumanAnswers(sessionId, assignmentId)) return;
```

4. `dispatchChatTask` 里 `await runner.executeTask(task)` 返回后、`registerLane(...)` 之前或之后（同一同步块）：

```ts
const dispatchedAt = Date.now();
const queued = pendingHumanAnswers.get(input.sessionId);
if (queued) {
  // 只清本回合 agent 的、且在 task-config 发出前入队的项；别的 agent 的排队项
  //（如同会话其他成员的 kickoff）与更晚入队的保留
  const keep = queued.filter(
    (i) => i.queuedAt > dispatchedAt || i.assignmentId !== input.assignmentId,
  );
  const removed = queued.length - keep.length;
  if (keep.length === 0) pendingHumanAnswers.delete(input.sessionId);
  else pendingHumanAnswers.set(input.sessionId, keep);
  if (removed > 0) {
    logger.info('新回合已开启，清除更早的人工答复排队项', {
      sessionId: input.sessionId,
      removed,
    });
  }
}
```

5. `stopAll` 步骤 ⓪（`this.receiptDelivery.clear(sessionId);` 旁）加 `clearPendingHumanAnswers(sessionId);`；`stop()` 末尾加 `pendingHumanAnswers.clear();`。

- [ ] **Step 4: 跑绿**

```bash
cd electron && node scripts/test.mjs tests/agent/router-human-answer.test.ts
cd electron && node scripts/test.mjs tests/agent/cycle-idle-edge.test.ts
cd electron && node scripts/test.mjs tests/agent/router-steer.test.ts
```

Expected: 全绿；既有周期 / steer 用例不回归。

- [ ] **Step 5: 变异验证**

1. B1 变异：忙时仍调 `steer`（把 `routeHumanAnswer` 的 busy 分支改成 `await this.routeUserChat(input)`）→ B1 红；还原。
2. B2 变异：删掉 `onPmIdle` 的 flush 调用 → B2 红；还原。
3. B3 变异：删掉 `dispatchChatTask` 的清除块 → B3 红；还原。
4. B4 / B7 变异：删掉 `stopAll` / `clearPendingHumanAnswers` 的删除 → B4 / B7 红；还原。
5. B8 变异：把 flush 改回只处理结束会话（`pendingHumanAnswers.get(sessionId)`）→ B8 红；还原。
6. B9 变异：把清除块的 `assignmentId` 过滤去掉（只按 `queuedAt`）→ B9 红；还原。
7. B10 变异：把「只有 `getLaneOf` 在场时保留」改成删除 → B10 红；还原。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/router-service.ts electron/tests/agent/router-human-answer.test.ts
git commit -m "fix: 人工答复忙时排队、空闲边沿叫起（避免 steer 丢答复）"
```

---

### Task 4: deliverHumanAnswer 换路由 + 会话解散清队列 + 既有测试更新

**Files:**
- Modify: `electron/src/main/task/human-answer-inject.ts:56-69`
- Modify: `electron/src/main/im/session-ops.ts:338-341`（`deleteSessionOp` 清队列）
- Modify: `electron/tests/task/human-answer-inject.test.ts`
- Modify: `electron/tests/task/lifecycle-runs-human.test.ts`

**Interfaces:**
- Consumes（任务 3）：`routeHumanAnswer`；`clearPendingHumanAnswers`。
- Produces：`deliverHumanAnswer` 的对外签名 `(sessionId: string, body: string, metaJson?: string) => void` 不变；落行 / push / 无 router / 无 leader 行为不变。

- [ ] **Step 1: 更新测试（红）**

`human-answer-inject.test.ts`：
- `vi.hoisted` 里 `routeUserChatMock` → `routeHumanAnswerMock`（签名 `vi.fn<(input: unknown) => Promise<void>>()`）。
- `getRouterService` mock 返回 `{ routeHumanAnswer: routeHumanAnswerMock }`。
- B1 断言：调用一次，载荷 `{ sessionId: sessId, assignmentId: 'inst-leader', body: '答复内容', streamSessionId: rows[0].stream_session_id }`；不再断言 `systemKickoff` / `sourceTaskId`（新方法没有这两个字段）。
- 无 router 用例：`routeHumanAnswerMock` 未调用。

`lifecycle-runs-human.test.ts`：
- 同款 mock 改名；所有 `routeUserChatMock` 断言改为 `routeHumanAnswerMock`。
- tool_gate 未消费用例：`routeHumanAnswerMock` 调用 1 次，载荷含 `sessionId` / `assignmentId` / `body`（含「批准」）/ `streamSessionId`（等于行中的 stream id）。
- 已消费 / stale / acceptance 用例：`routeHumanAnswerMock` 未调用。
- 第 8 组「无注册回调」的 1 次投递断言保留；「回调消费」的零投递断言保留。

- [ ] **Step 2: 跑红**

```bash
cd electron && node scripts/test.mjs tests/task/human-answer-inject.test.ts
cd electron && node scripts/test.mjs tests/task/lifecycle-runs-human.test.ts
```

Expected: mock 方法名 / 载荷断言失败。

- [ ] **Step 3: 实现**

`human-answer-inject.ts`：

```ts
void router
  .routeHumanAnswer({ sessionId, assignmentId: target, body, streamSessionId })
  .catch((err: unknown) => {
    logger.warn('【人工答复】投递派发失败', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
```

`session-ops.ts`：

```ts
import { clearPendingCycleInject, clearPendingHumanAnswers } from '../agent/router-service';
...
export function deleteSessionOp(id: string): void {
  clearPendingCycleInject(id);
  clearPendingHumanAnswers(id);
  deleteSession(id);
}
```

- [ ] **Step 4: 跑绿 + 相邻套件**

```bash
cd electron && node scripts/test.mjs tests/task/human-answer-inject.test.ts
cd electron && node scripts/test.mjs tests/task/lifecycle-runs-human.test.ts
cd electron && node scripts/test.mjs tests/task/human-timeout-sweeper.test.ts
cd electron && node scripts/test.mjs tests/agent/router-human-answer.test.ts
npx pnpm@9.0.0 typecheck
```

Expected: 全绿。

- [ ] **Step 5: 变异验证**

把 `deliverHumanAnswer` 改回 `router.routeUserChat(...)` → `human-answer-inject.test.ts` / `lifecycle-runs-human.test.ts` 的 `routeHumanAnswerMock` 断言红；还原。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/task/human-answer-inject.ts electron/src/main/im/session-ops.ts electron/tests/task/human-answer-inject.test.ts electron/tests/task/lifecycle-runs-human.test.ts
git commit -m "fix: 人工答复注入改走 routeHumanAnswer，会话解散清队列"
```

---

### Task 5: 文档回填 + 全量门禁

**Files:**
- Modify: `AGENTS.md`（架构关键点 / 关键文档 / 测试基线）
- Modify: `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（§6.3 / AL-R42 加注）
- Modify: `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md`（答复注入段加注）
- Modify: `docs/specs/2026-12-09-mcp-session-recovery-design.md`（§6.2 / §9 加注）
- Modify: `docs/specs/2026-12-10-agent-wake-reliability-design.md`（状态改「已实施」+ 实际取数）
- Modify: `.omo/feature-matrices/2026-12-10-runtime-boot-mcp-budget.md`、`.omo/feature-matrices/2026-12-10-human-answer-wake.md`（W5 回填）

- [ ] **Step 1: 文档回填**

按设计 §10 更新；AGENTS 新增一条「启动握手与人工答复唤醒」要点（预算 / 队列 / 入口 / 已知限制），「关键文档」加本设计。

- [ ] **Step 2: 全量门禁**

```bash
npx pnpm@9.0.0 typecheck
cd electron && node scripts/test.mjs
cd ../renderer && npx pnpm@9.0.0 vitest run
npx pnpm@9.0.0 lint
```

Expected: typecheck / lint 零错；electron 与 renderer 全量全绿（记录文件数与用例数；有平台条件跳过时记录跳过的文件 / 用例数）。

- [ ] **Step 3: 真机复验（Windows，由负责人执行）**

1. 用慢 MCP（本地延迟代理 / 临时把 jt-dap 响应延迟 >10s）启动 App：不再报 `runtime 启动握手超时`；首回合最多多等一次发现重试，日志可见 `mcp-discovery-failed` / recovered。
2. 在 agent 输出收尾前几秒于面板批准 / 选择：回合结束后自动新回合，无需用户再发消息；日志出现「人工答复已排队」+「叫起新回合」。
3. 回归：用户消息 steer、回执重投、周期注入、任务 / run 状态、面板 / 消息流形状不变。

- [ ] **Step 4: 提交**

```bash
git add AGENTS.md docs/specs docs/plans .omo/feature-matrices
git commit -m "docs: 回填 agent 唤醒可靠性修复"
```

---

## 自审记录（写计划后）

- 规格覆盖：设计 A1–A9 → 任务 1 / 2；B1–B12 → 任务 3 / 4；§10 文档回填 → 任务 5；§9 已知限制写进设计，未列为任务（非目标）。
- 类型一致性：`McpBootDiscoveryBudget`（任务 1 定义，任务 2 消费）；`RouteHumanAnswerInput` / `clearPendingHumanAnswers`（任务 3 定义，任务 4 消费）；`TaskConfig` 既有类型。
- Review Focus 五条各自有测试：任务 1 B1/B3/B4、任务 3 B1–B4/B7。
- 比例：计划长度约为设计的 1.5 倍；代码块集中在签名、测试断言与关键算法，无逐行转录。

## 执行期修订（2026-12-10）

> 正文按写计划时的原稿保留（任务文本不改）；本节记录执行中的偏差，以台账
> `.superpowers/sdd/2026-12-10-agent-wake-reliability/progress.md`（gitignored）与设计
> 附录 B 为准。

- Review Focus 实为**六**条（正文写「五类输入」是笔误，列表本身有 6 项）；第 6 条（多会话并发）在 R-P6 落地后有 B8 锁。
- 任务 1 的 B1 预算用例最终用 `vi.useFakeTimers()` + `{ perServerMs: 20, totalMs: 10 }`（时钟锁步断言，不靠定时器精度——正文 Step 1 片段的 20/20 与 `vi.waitFor` 写法被 R-P1 及其后续评审修复取代）；测试文件相应补 `import { vi } from 'vitest'`（正文片段漏写）。
- 任务 3 较正文扩充：B8 增加闭合半边（`insertCycleAnchor(sess2, [])` + 断言 `hasOpenCycle(sess2).open === false`），新增 B9（清除块按 assignmentId 过滤）与 B10（只有 lane 无 claim 时保留队列）两条用例（R-P9 / R-P10 / R-P11）。
- 任务 4 实际还改了三个 hub 套件（`worker-answer-consume` / `reconnect-reconcile` / `simhub-interventions`）——同款机械改名（R-P12；设计 §7 第 6 条已补列）。
- 实施期裁定 R-P1–R-P12 收录在台账与设计附录 B（正文与源码注释里的 R-P 编号以此解析）。
- 任务 5 的 AGENTS 要点实际落在「项目概述」（正文写「架构关键点」）；设计 §10 同一指针已订正。
