# agent 唤醒可靠性延后小项修复批次 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 agent 唤醒可靠性修复分支评审分诊出的 14 条延后小项全部修掉——补回归锁、清理测试整洁项、取整一处超时文案。

**Architecture:** 生产代码只动 `mcp-bridge.ts` 的超时文案（新增私有函数 `formatTimeoutSeconds`），其余全部是测试文件。运行时行为不变；两个真实 fork 用例的夹具由「恒 400」改为「回一帧合法补全」。

**Tech Stack:** vitest 3（fake timers / `vi.spyOn`）、node:http（fork 夹具）、ESLint 9（测试文件手工跑）。

**Spec:** `docs/specs/2026-12-10-agent-wake-reliability-design.md` 附录 C

## Global Constraints

- 注释、文档、提交信息用中文；TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。
- electron 测试一律 `cd electron && node scripts/test.mjs <测试文件…>`，不用裸 `vitest` / 裸 `node`。
- 落地即绿的新增回归锁必须做变异验证（规则见 `.opencode/skills/momo-test-rules/SKILL.md`）：每种变异跑**整个**测试文件，同一个运行里要看到「新用例红、旧用例绿」（旧用例漏网 = 盲区坐实）；至少两种变异形态；每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`；红 / 还原 / 绿的输出写进报告。
- Mock 只落在进程边界；断言生产行为，不断言 mock 自身。
- 测试输出保持干净。
- 只改任务书列出的文件；提交只 `git add` 这些文件，不要 `git add -A`；提交信息用 Conventional Commits；不动版本号。
- 不跑全量套件（控制器统一跑）；只跑任务书列出的测试文件，外加 `npx pnpm@9.0.0 typecheck`。
- 不调用 `aoci_*` / `codegraph_*`（worktree 里没有索引）。
- 不要自己拼 `~/.momo-studio` 路径。

## Review Focus

1. 结束会话有未闭合周期且有排队项：叫起要走通（`routeUserChat` 进周期注入分支但车道已清，落穿派发），周期不闭合——Task 2 的 B13。
2. 合并叫起时中间一条排队项没有流 id：流 id 取最后一条带的——Task 2 的 B11。
3. 取整的进位与一位小数：`9_987` → `10s`、`4_320` → `4.3s`——Task 1 的 B7。
4. 叫起失败不得变成未处理拒绝——Task 2 的 B15。
5. fork 夹具改成功补全后回合仍只发一次模型请求、start 与 end 正常到达——Task 3。

---

### Task 1: MCP 发现预算——补两把锁、静音 stderr、超时文案取整

**Files:**
- Modify: `electron/src/main/agent/mcp-bridge.ts:45-48`（超时文案）
- Test: `electron/tests/agent/mcp-discovery-budget.test.ts`

**Interfaces:**
- Produces: `mcp-bridge.ts` 的内部函数 `formatTimeoutSeconds(timeoutMs: number): string`（不导出）
- Consumes: 既有 `discoverMcpTools` / `retryFailedMcpDiscovery` / `mcpDiscoveryFailureOf` / `__resetMcpDiscoveryStateForTest`

- [ ] **Step 1: 静音 stderr（B1–B4 行为不变）**

`beforeEach` 里 `vi.spyOn(process.stderr, 'write').mockImplementation(() => true)`，`afterEach` 里 `mockRestore()`（写法同 `tests/agent/mcp-turn-start-refresh.test.ts:157-162`）。文件头注释的「夹具」段补一句说明。

- [ ] **Step 2: 新增 B5（落地即绿，变异验证）**

```typescript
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
```

变异①：`retryFailedMcpDiscovery` 里 `requestMcpListTools(config.workspaceId, mcpName)` 加第三参 `1_000`。变异②：`MCP_CALL_TIMEOUT_MS` 改成 `20_000`。两次都应是 B5 红、其余用例绿。

- [ ] **Step 3: 新增 B6（落地即绿，变异验证）**

```typescript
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
  await p;
  expect(settled).toBe(true);
  expect(mcpDiscoveryFailureOf('slow-b')).not.toBeNull();
});
```

变异①：只在第一个 server 上钳制（循环加 `first` 标记，后续 server 直接用 `budget.perServerMs`）——旧用例应全绿，B6 在 49ms 处红。变异②：钳制改成 `Math.max(1, remaining)`——B6 在 `slow-a` 的登记断言处红。

- [ ] **Step 4: 新增 B7（先红后绿）**

```typescript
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
```

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-discovery-budget.test.ts`
Expected: B7 红（`4.32s` 与 `9.987s`），其余绿。

- [ ] **Step 5: 实现 `formatTimeoutSeconds`**

在 `requestMcpListTools` 上方新增，并把超时文案里的 `${timeoutMs / 1000}s` 换成 `${formatTimeoutSeconds(timeoutMs)}`：

```typescript
/**
 * 超时秒数的展示文本：至多一位小数、整秒不带小数点。启动期发现的超时会被钳到
 * 总预算剩余（任意毫秒数，见 discoverMcpTools），不取整会出现「9.987s」这类
 * 文案——它会进 stderr、mcp-discovery-failed 上报与 R15 的模型侧拒绝说明。
 */
function formatTimeoutSeconds(timeoutMs: number): string {
  const tenths = Math.round(timeoutMs / 100);
  return tenths % 10 === 0 ? `${tenths / 10}s` : `${(tenths / 10).toFixed(1)}s`;
}
```

- [ ] **Step 6: 验证**

Run: `cd electron && node scripts/test.mjs tests/agent/mcp-discovery-budget.test.ts tests/agent/mcp-discovery-retry.test.ts tests/agent/mcp-discovery-notice.test.ts tests/agent/mcp-turn-start-refresh.test.ts`，再 `npx pnpm@9.0.0 typecheck`
Expected: 全绿；单跑预算文件时输出里不再有 `MCP slow` / `MCP a 工具发现失败` / `MCP b 工具发现失败` 行。

- [ ] **Step 7: Commit**

`git add electron/src/main/agent/mcp-bridge.ts electron/tests/agent/mcp-discovery-budget.test.ts`
`git commit -m "fix: MCP 发现超时文案取整，预算用例补重试超时与钳制两把锁"`

### Task 2: 人工答复排队的回归锁与 `stop()` 接线锁

**Files:**
- Test: `electron/tests/agent/router-human-answer.test.ts`（B11–B15，追加在 B10 之后）
- Test: `electron/tests/agent/cycle-inject.test.ts`（一条，追加在「③-续 会话清理钩子」用例之后）

**Interfaces:**
- Consumes: `router-human-answer.test.ts` 既有夹具 `leaderBusyWithStream` / `leaderRoundEnded` / `idle` / `flushWake` / `pm`；`cycle-inject.test.ts` 既有 `setupLane` / `sessChatId` / `INJECT_DEBOUNCE_MS`
- 新增 import：`router-human-answer.test.ts` 加 `import { logger } from '../../src/main/logger';`

本任务全部是落地即绿的新增锁：每条都按 Global Constraints 做变异验证（整文件运行里新用例红、旧用例绿）。

- [ ] **Step 1: B11 合并与顺序**

```typescript
it('B11 同一会话多条排队项：合并成一次叫起，正文按入队顺序拼接，流 id 取最后一条带的', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第一条', streamSessionId: 's-ans-1' });
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第二条' });
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】第三条', streamSessionId: 's-ans-3' });
  expect(__pendingHumanAnswersForTest().get(sess1)).toHaveLength(3);
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1);
  const task = pm.executeTask.mock.calls[0]![0] as TaskConfig;
  expect(task.body).toBe('【人工答复】第一条\n\n【人工答复】第二条\n\n【人工答复】第三条');
  expect(task.streamSessionId).toBe('s-ans-3');
  expect(__pendingHumanAnswersForTest().size).toBe(0);
});
```

变异①：`flushPendingHumanAnswers` 里拼接正文的 `items.map((i) => i.body)` 改成倒序（`[...items].reverse()`）。变异②：流 id 改成取第一条带的（`items.find(...)`）。

- [ ] **Step 2: B12 两个会话都有排队项**

```typescript
it('B12 同一 agent 的两个会话都有排队项：空闲边沿把两个会话都叫起，各用自己的正文', async () => {
  leaderBusyWithStream('s-a', sess1);
  leaderBusyWithStream('s-b', sess2);
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】给 A' });
  await svc.routeHumanAnswer({ sessionId: sess2, assignmentId: 'inst-pm', body: '【人工答复】给 B' });
  leaderRoundEnded('s-a', sess1); // A 的回合先结束，runner 仍忙 → 没有 A 的空闲边沿
  idle(sess2);
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(2);
  const bySession = new Map(
    pm.executeTask.mock.calls
      .map((c) => c[0] as TaskConfig)
      .map((t): [string, string] => [t.executionSessionId, t.body]),
  );
  expect(bySession).toEqual(new Map([[sess1, '【人工答复】给 A'], [sess2, '【人工答复】给 B']]));
  expect(__pendingHumanAnswersForTest().size).toBe(0);
});
```

`TaskConfig` 上放会话 id 的字段名以 `electron/src/main/agent/agent-runner.ts` 的定义为准；若派发链没有把 `input.sessionId` 放进去，改用对 `svc.routeUserChat` 的 spy 断言会话 id，并在报告里说明。

变异①：flush 循环里叫起第一个会话后 `break`。变异②：叫起时的 `sessionId` 一律用 `endingSessionId`。

- [ ] **Step 3: B13 先叫起、不闭合**

```typescript
it('B13 结束会话有未闭合周期且有排队项：先叫起，周期闭合留给叫起回合自己的空闲边沿', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  insertCycleAnchor(sess1, []); // 回合进行中周期被打开
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).toHaveBeenCalledTimes(1);
  expect(hasOpenCycle(sess1).open).toBe(true);
});
```

变异①：把 `onPmIdle` 里 2.5 步的 flush 调用挪到第 4 步 `closeOrRemindOnIdle` 之后。变异②：`flushPendingHumanAnswers` 末尾 `return wokeEnding` 改成 `return false`。

- [ ] **Step 4: B14 `stop()` 清队列**

```typescript
it('B14 服务级 stop() 清空队列：之后到达的空闲边沿不再叫起', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  expect(__pendingHumanAnswersForTest().size).toBe(1);
  svc.stop();
  expect(__pendingHumanAnswersForTest().size).toBe(0);
  idle(sess1);
  await flushWake();
  expect(pm.executeTask).not.toHaveBeenCalled();
});
```

变异①：删掉 `RouterService.stop()` 里的 `pendingHumanAnswers.clear();`。变异②：把这行挪进 `if (this.sweepTimer) { … }` 块。

- [ ] **Step 5: B15 叫起失败只留痕**

```typescript
it('B15 叫起失败：只 warn 留痕、不产生未处理拒绝，排队项已出队', async () => {
  leaderBusyWithStream('s-live');
  await svc.routeHumanAnswer({ sessionId: sess1, assignmentId: 'inst-pm', body: '【人工答复】批准' });
  const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  // 故障注入落在进程边界（runner 的 executeTask 拒绝）——真实的叫起失败从这里上抛
  pm.executeTask.mockRejectedValueOnce(new Error('boom'));
  idle(sess1);
  await flushWake();
  expect(warnSpy).toHaveBeenCalledWith(
    '人工答复叫起失败（答复行已落库）',
    expect.objectContaining({ sessionId: sess1, error: 'boom' }),
  );
  expect(pm.executeTask).toHaveBeenCalledTimes(1);
  expect(__pendingHumanAnswersForTest().size).toBe(0);
  warnSpy.mockRestore();
});
```

变异①：删掉 flush 里叫起后面的整段 `.catch(...)`（运行因未处理拒绝判红）。变异②：`.catch` 里改成 `logger.error(...)`。

（2026-12-11 修订：初稿把故障注入打在 `svc.routeUserChat` 上——被测对象自己的方法，不在进程边界，只证明了「`routeUserChat` 拒绝时会 warn」；改到 runner 边界后锁的才是真实的叫起失败路径。）

- [ ] **Step 6: `cycle-inject.test.ts` 的 `stop()` 接线锁**

```typescript
it('③-续 服务级停服：窗口内 stop() → 到期不注入不派发（RouterService.stop() 接线锁）', async () => {
  const { svc, steer, exec } = setupLane(true);
  await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '随停服而去' });
  svc.stop();
  await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);
  expect(steer).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
});
```

变异①：删掉 `RouterService.stop()` 里 `for (const sessionId of [...cycleInjectTimers.keys()]) clearPendingCycleInject(sessionId);` 三行。变异②：循环体换成 `void sessionId;`。

- [ ] **Step 7: 验证**

Run: `cd electron && node scripts/test.mjs tests/agent/router-human-answer.test.ts tests/agent/cycle-inject.test.ts`，再 `npx pnpm@9.0.0 typecheck`
Expected: 全绿，输出干净。

- [ ] **Step 8: Commit**

`git add electron/tests/agent/router-human-answer.test.ts electron/tests/agent/cycle-inject.test.ts`
`git commit -m "test: 人工答复排队补合并、多会话、停服与叫起失败的回归锁"`

### Task 3: 测试整洁项——载荷精确断言、注释与 SQL、未用导入、fork 夹具

**Files:**
- Modify: `electron/tests/task/human-answer-inject.test.ts:9-14, 122-136`
- Modify: `electron/tests/task/lifecycle-runs-human.test.ts:153-158, 250-267, 419-434`
- Modify: `electron/tests/hub/worker-answer-consume.test.ts:42, 60`
- Create: `electron/tests/agent/fake-llm-sse.ts`（共用夹具件）
- Modify: `electron/tests/agent/runtime-boot-handshake-fork.test.ts:10-12, 55-73, 136-138`
- Modify: `electron/tests/agent/mcp-turn-start-refresh-fork.test.ts:118-133`

- [ ] **Step 1: `human-answer-inject.test.ts` 载荷改精确断言**

把逐字段断言那段（取 `mock.calls[0]![0]` 后的四个 `expect(call.…)`）换成：

```typescript
expect(routeHumanAnswerMock).toHaveBeenCalledTimes(1);
expect(routeHumanAnswerMock).toHaveBeenCalledWith({
  sessionId: sessId,
  assignmentId: 'inst-leader',
  body: '答复内容',
  streamSessionId: rows[0]!.stream_session_id,
});
// 载荷形状：恰好这四个键——多出任何字段（包括值为 undefined 的）都红
expect(Object.keys(routeHumanAnswerMock.mock.calls[0]![0] as object).sort()).toEqual([
  'assignmentId',
  'body',
  'sessionId',
  'streamSessionId',
]);
```

文件头注释与用例内注释同步改成「载荷含且只含这四个字段」。有牙验证：临时给 `human-answer-inject.ts` 的调用载荷各加一个字段——① `systemKickoff: true`（两条断言都红）；② `context: undefined`（只有键集断言红）——还原。

- [ ] **Step 2: `lifecycle-runs-human.test.ts` 注释与 SQL**

- `systemRows` 的返回类型与 SELECT 多带 `stream_session_id`；两处内联的 `SELECT stream_session_id FROM messages …` 删掉，改用 `systemRows(hitlSessionId)[0]!.stream_session_id`。
- 第一处（`T11 评审顺手项` 那段注释下方的 `toHaveBeenCalledWith`）改成不带 `objectContaining` 的精确对象（正文用 `sys[0]!.body`）。
- 第二处保留 `expect.objectContaining`（正文是合成文本，用 `stringContaining('批准')`），另加与 Step 1 同款的键集断言。
- 两处注释改成自洽的说法：删掉「——P4 测试补强 S6 口径收紧）」这个旧句子尾巴并让括号闭合；「新载荷没有 systemKickoff 字段，不断言」改成不提已删断言的说法。

- [ ] **Step 3: `worker-answer-consume.test.ts` 删两个未用的类型导入**

第 42 行去掉 `type TaskRow`；第 60 行整行删掉 `type RemoteInterveneEventInput,`。

- [ ] **Step 4: 两个 fork 夹具改回一帧合法补全**

先建共用夹具件 `electron/tests/agent/fake-llm-sse.ts`（文件名不带 `.test.`，不会被 vitest 当测试收集；同目录 `child-ipc-sim.ts` 的先例）：

```typescript
// electron/tests/agent/fake-llm-sse.ts
//
// 真实 fork 用例的本地 LLM 夹具共用件：回一帧合法补全（OpenAI 兼容 SSE：纯文本
// + finish_reason=stop + [DONE]），帧形状同 runtime-history-toolcalls.test.ts。
import type { ServerResponse } from 'node:http';

/** 以一帧合法补全应答模型请求（回合正常收尾，子进程不打错误日志） */
export function writeOkCompletion(res: ServerResponse, content = 'ok'): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}
```

`runtime-boot-handshake-fork.test.ts`：`startFailingLlm` 改名 `startOkLlm`，请求处理器改成 `writeOkCompletion(res)`；断言 `finishReason` 由 `'error'` 改成 `'stop'`；文件头第 10–12 行、函数注释、第 136 行注释同步改写（说明：此前的恒 400 会让子进程往继承的 stderr 打 `runTaskChatLoop 异常…HTTP 400`，全量输出里像报错）。

`mcp-turn-start-refresh-fork.test.ts`：`makeLlmServer` 记完请求体后调 `writeOkCompletion(res)`，函数注释同步改写。

- [ ] **Step 5: 验证**

Run: `cd electron && node scripts/test.mjs tests/task/human-answer-inject.test.ts tests/task/lifecycle-runs-human.test.ts tests/hub/worker-answer-consume.test.ts tests/agent/runtime-boot-handshake-fork.test.ts tests/agent/mcp-turn-start-refresh-fork.test.ts`
Expected: 全绿；输出里 `runTaskChatLoop 异常` 与 `HTTP 400` 出现 0 次（把输出重定向到文件后 `grep -c`）。

Run（仓库根目录）: `npx eslint --no-ignore electron/tests/task/human-answer-inject.test.ts electron/tests/task/lifecycle-runs-human.test.ts electron/tests/hub/worker-answer-consume.test.ts electron/tests/agent/fake-llm-sse.ts electron/tests/agent/runtime-boot-handshake-fork.test.ts electron/tests/agent/mcp-turn-start-refresh-fork.test.ts`，再 `npx pnpm@9.0.0 typecheck`
Expected: eslint 0 问题，typecheck 零错误。

- [ ] **Step 6: Commit**

`git add electron/tests/task/human-answer-inject.test.ts electron/tests/task/lifecycle-runs-human.test.ts`
`git commit -m "test: 人工答复载荷改精确断言，清理悬空注释与重复 SQL"`

`git add electron/tests/agent/fake-llm-sse.ts electron/tests/hub/worker-answer-consume.test.ts electron/tests/agent/runtime-boot-handshake-fork.test.ts electron/tests/agent/mcp-turn-start-refresh-fork.test.ts`
`git commit -m "test: 删除未用的类型导入，fork 夹具改回合法补全消除 HTTP 400 日志"`

### Task 4: 文档回填与全量门禁（控制器执行）

**Files:**
- Modify: `AGENTS.md`（项目概述的 12-10 条目、陷阱表的测试基线、关键文档）
- Modify: `docs/specs/2026-12-10-agent-wake-reliability-design.md`（附录 C 标注已实施）

- [ ] **Step 1:** 重建 `electron/dist`（Task 1 动了 `mcp-bridge.ts`），依次跑 electron 全量与 renderer 全量，再 `typecheck` 与 `lint`；核对真实库 `state.db-wal` 修改时间未变。
- [ ] **Step 2:** 回填 AGENTS 与设计附录；提交 `docs: 回填 agent 唤醒可靠性延后小项修复批次`。

---

## 执行期修订（2026-12-11）

以台账 `.superpowers/sdd/2026-12-11-agent-wake-reliability-followups/progress.md` 为准，计划正文除注明处不改。落地与正文的出入：

- **Task 2 的 B15**：初稿把故障注入打在被测方法 `svc.routeUserChat` 上，任务级评审判为不在进程边界；改到 runner 边界（`pm.executeTask.mockRejectedValueOnce`），断言 `executeTask` 恰好调用一次。正文 Step 5 已就地订正。
- **Task 3 的夹具件**：成功帧不在两个 fork 文件里各写一遍，抽成共用件 `tests/agent/fake-llm-sse.ts`（预检时改）。
- **Task 3 Step 2 第一处**：正文只要求「改精确对象」，设计附录 C.1 却说两处都加了键集断言——整分支评审判为 Important，修复波在第一处也补了键集断言。
- **最终评审修复波**（正文不改，落地为准）：B6 的 `settled` 断言提到 `await p` 之前（钳制失效的红是断言失败而不是 15s 挂起）；B13 钉 `cycleNo`（`toMatchObject({ open: true, cycleNo })`）；B11 的三条排队项改为「带 `s-ans-1` / 带 `s-ans-2` / 不带」、期望 `s-ans-2`（分得出「倒序找最后一条带的」与「只看最后一条」）；`mcp-turn-start-refresh-fork` 的请求次数由 `toBeGreaterThan(0)` 收紧为 `toBe(1)`；`systemRows` 的 `stream_session_id` 类型改准为 `string | null`；`router-human-answer.test.ts` 文件头清单同步到 B15。
- **入档的已知限制**：设计 §9 新增第 9 条（人工答复叫起失败后周期不闭合、界面无提示）——整分支评审「放下未判」的既有运行时行为，本批不改运行时，但写进已知限制。
- **推迟、未做**：`cycle-inject.test.ts` 的 `stop()` 接线锁只覆盖定时器这一半（缓冲与「全部会话」没断言），另行立项；B7 对钳制类变异的红仍是挂起式。
