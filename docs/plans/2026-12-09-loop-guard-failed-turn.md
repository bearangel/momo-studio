# 循环检测终止按失败回合收尾 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 聊天循环被防循环守卫强制终止时，按「出错的回合」收尾——界面显示「出错」与原因，看板任务与派发回执按失败收尾，不再被记成成功。

**Architecture:** 只改运行时子进程的两处循环检测终止点（结束信号 `stop` → `error` 并带说明、`stats.loopTerminated`、返回文本恒含说明）和派发回执的判定纯函数；主进程与渲染层零改动——它们对 `finishReason: 'error'` 都已有现成分支。线协议取值集合不变。

**Tech Stack:** TypeScript（Electron 主进程的运行时子进程，CommonJS）；vitest（electron 套件经 `scripts/test.mjs` 跑在 Electron 的 node 模式下）。

**Spec:** `docs/specs/2026-12-09-loop-guard-failed-turn-design.md`（取舍一句话：「循环检测终止的回合是失败的回合——带上原因，走现成的出错路径」）。消费面矩阵：`.omo/feature-matrices/2026-12-09-loop-guard-failed-turn.md`（gitignored）。

## Global Constraints

- 所有代码注释、文档、说明使用中文；代码标识符保持英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件…>`（不用裸 `vitest` / 裸 `node`）；全量命令后面什么都不加。
- **主进程与渲染层零改动**：不改 `electron/src/main/agent/agent-runner.ts`、`stream-relay.ts`、`router-service.ts`、`electron/src/main/storage/**`、`renderer/**` 的产品代码（`agent-runner.ts` 的文档注释除外）。任务 / run 的状态只经既有的 `lifecycle-runs.ts` 路径（`failRun`）落库，禁止新增任何直写状态的代码。
- **线协议**：`StreamChunk` 的 `end` 分支 `finishReason` 取值集合保持 `'stop' | 'budget_exhausted' | 'interrupted' | 'error'`，不新增取值、不新增 chunk 类型。
- **防循环的判定规则不变**：阈值（3）、签名（工具名 + 参数 JSON）、bash 后台读取的豁免（`isExemptBgReadCall`）都不动。
- 说明文案逐字：`检测到连续 3 次重复调用 <工具名>，回合已强制终止（防循环保护）`（`3` 取自既有的 `MAX_DUPLICATE_TOOLS`）。
- 测试不得写用户真实库与真实钥匙串：用户数据目录一律经 `electron/src/main/paths.ts` 的解析函数与测试钩子取；会触到钥匙串门面的测试先装假实现。mock 要仿真真实运行时语义（`momo-test-rules`：`process.send` 替身校验 `this`、ID 真实唯一）。
- 变异验证：先提交、再变异；每次变异后还原并核对 `git status --short` 为空。工作树里有未提交的预期改动时不要用 `git checkout -- <文件>` 还原。
- Conventional Commits（`fix:` / `test:` / `docs:` / `chore:`）；不动版本号。
- 不调用任何 aoci 工具；不改 `AGENTS.md` 的 AOCI 区块与「取数清单」长行。
- 主检出 `/Users/stbearangel/dev/AiProject/moo-studio` 只读：所有改动落在 worktree。

## Review Focus

1. 模型先输出了正文再卡死——说明不能丢（返回文本与回执正文都要带上）→ 任务 1 步骤 1 的用例 d、任务 2 步骤 1 的回合级锁。
2. 同一轮里连续派发段的预检是第二处终止点，容易只改一处 → 任务 1 步骤 1 的用例 e。
3. 预算截断与循环检测共用 `exitAfterSegment`，不能被误标成循环终止 → 任务 1 步骤 1 的用例 f。
4. 合法的带等待读取豁免不受影响 → 任务 1 步骤 1 的用例 b。
5. 以任务身份启动的回合（非派发链）的失败原因就是那句说明、不经 `chain-failure-text` 改写（派发链那条才剥掉续跑提示）→ 任务 3 步骤 1 的用例。

---

### Task 1: 运行时的两处循环检测终止点

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts`——`RunChatLoopStats`（约 849–859 行）、串行路径的循环检测终止（约 2195–2203 行）、派发段预检的 `exitAfterSegment`（约 2357–2374 行）与它的消费点（约 2421–2427 行）
- Test: `electron/tests/agent/runtime-loop-guard-bg-read.test.ts`、`electron/tests/agent/interrupt-cascade-e2e.test.ts`、`electron/tests/agent/dispatch-parallel.test.ts`

**Interfaces:**
- Produces: `RunChatLoopStats.loopTerminated?: boolean`（回合被循环检测强制终止时为 `true`；任务 2 消费）。`end` chunk 的形状不变，只是循环检测出口的 `finishReason` 变为 `'error'` 并带 `error: 说明`。

- [ ] **Step 1: 写红的用例**

`runtime-loop-guard-bg-read.test.ts`，在 `describe('bash 后台读取的循环检测豁免与流收尾清理…')` 里加常量与简写：

```ts
const LOOP_GUARD_TEXT = '检测到连续 3 次重复调用 bash，回合已强制终止（防循环保护）';

/** 本流的 end chunk（没发过则 undefined） */
function endChunkOf(): { finishReason: string; error?: string } | undefined {
  return streamChunks().find((c) => c.type === 'end') as
    | { finishReason: string; error?: string }
    | undefined;
}
```

- a. 三条终止用例（「不带等待时间的即时轮询连续 3 次…」「对已结束命令带等待读取连续 3 次…」「带多余参数的畸形读取连续 3 次…」）：给 `runChatLoop` 的第 5 个参数传 `const stats = { toolCallsUsed: 0 };`，把 `expect(result).toContain('已强制终止防循环');` 换成：

```ts
expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
expect(stats.loopTerminated).toBe(true);
expect(result).toBe(LOOP_GUARD_TEXT);
```

- b. 「带等待的读取连续 4 次不触发循环检测，回合正常收尾」：同样传入 `stats`，追加：

```ts
expect(endChunkOf()).toMatchObject({ finishReason: 'stop' });
expect(endChunkOf()?.error).toBeUndefined();
expect(stats.loopTerminated).toBeUndefined();
```

- c. 新用例「模型先说了话再卡死 → 返回文本 = 已积累正文 + 空行 + 说明，说明不丢」：用该文件顶部那个按轮次数组喂 delta 的 provider 辅助（不是 `bgReadProvider`；最后一轮会重复），轮次为——第 1 轮：`{ type: 'text', content: '我先看看。' }`、一条 `tool_use`（`name: 'bash'`、`arguments: { command: 'echo hi' }`）、`{ type: 'done', finishReason: 'tool_use' }`；第 2 轮（之后重复）：与第 1 轮完全相同的那条 `tool_use` + `done tool_use`（`toolCall.id` 可以每轮不同，不参与签名）。断言：

```ts
expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
expect(result).toBe('我先看看。\n\n' + LOOP_GUARD_TEXT);
```

- d. `interrupt-cascade-e2e.test.ts` 约 391–396 行：把「`finishReason=stop`」那句注释改准（现在是 `error` + 说明，两格仍是被锁对象），断言改成：

```ts
expect(result).toContain('回合已强制终止（防循环保护）');
const endChunk = streamChunks().find((c) => c.type === 'end') as { finishReason: string; error?: string };
expect(endChunk?.finishReason).toBe('error');
expect(endChunk?.error).toContain('回合已强制终止（防循环保护）');
```

- e. `dispatch-parallel.test.ts` 的「重复检测在段内截断——3 个相同 dispatch 执行 2 个后终止」：给 `runChatLoop` 传 `stats`，追加断言——end chunk 的 `finishReason` 为 `'error'`、`error` 等于 `检测到连续 3 次重复调用 <该用例实际发的 dispatch 工具全名>，回合已强制终止（防循环保护）`、`stats.loopTerminated` 为 `true`。
- f. 同文件「预算不足截断——budget=1 段长 2 只发 1 个 + budget_exhausted，被截成员无 chip」：传 `stats`，追加断言——end chunk 的 `finishReason` 仍为 `'budget_exhausted'`、`error` 为 `undefined`、`stats.loopTerminated` 为 `undefined`。

- [ ] **Step 2: 跑三个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/runtime-loop-guard-bg-read.test.ts tests/agent/interrupt-cascade-e2e.test.ts tests/agent/dispatch-parallel.test.ts`
Expected: a / c / d / e 红（end chunk 是 `stop`、没有 `error`、文案是旧的、`loopTerminated` 不存在）；b / f 绿。

- [ ] **Step 3: 实现**

- `RunChatLoopStats` 加可选字段 `loopTerminated?: boolean`（注释：回合被循环检测强制终止——收尾据此把派发回执判为 failed）。
- `runChatLoop` 内加局部简写 `loopGuardNotice(toolName)`，返回说明文案（`3` 用 `MAX_DUPLICATE_TOOLS`）。
- 串行路径命中处：`const notice = loopGuardNotice(tc.name);` → `if (stats) stats.loopTerminated = true;` → `sendEndChunk({ type: 'end', streamSessionId, finishReason: 'error', error: notice });` → `return buildFinalText(notice, notice);`（`process.off` 与 `stats.toolCallsUsed` 两行保持原样）。
- 派发段预检：`exitAfterSegment` 的类型加 `finishReason: 'stop' | 'budget_exhausted' | 'error'` 与可选 `error?: string`；重复检测命中时填 `{ finishReason: 'error', error: loopGuardNotice(next.name), fallbackText: loopGuardNotice(next.name) }`。消费点：`error` 存在时才算循环终止——`stats.loopTerminated = true`、返回 `buildFinalText(fallbackText, fallbackText)`，结束信号带上 `error`；预算截断那一支逐字不变。
- `agent-runner.ts` 不改。

- [ ] **Step 4: 跑三个文件，确认绿**

Run: 同步骤 2。Expected: 全部通过。

- [ ] **Step 5: 变异证明（先提交代码，再变异）**

| 变异 | 改法 | 应变红 |
|---|---|---|
| M1 | 串行路径的结束信号改回 `finishReason: 'stop'`、去掉 `error` | a 的三条、c、d |
| M2 | 派发段命中时不填 `error`（回到只设 `fallbackText`） | e |
| M3 | 串行路径返回值改回 `buildFinalText(notice)` | c |

每次变异后还原并核对 `git status --short` 为空；红 / 还原 / 绿的原始输出写进报告。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/runtime-entry.ts electron/tests/agent/runtime-loop-guard-bg-read.test.ts \
  electron/tests/agent/interrupt-cascade-e2e.test.ts electron/tests/agent/dispatch-parallel.test.ts
git commit -m "fix: 循环检测终止按出错收尾——结束信号带说明、回合标记 loopTerminated、返回文本恒含说明"
```

---

### Task 2: 派发回执按失败收尾

**Files:**
- Modify: `electron/src/main/agent/dispatch-reply-status.ts`、`electron/src/main/agent/runtime-entry.ts`（回执判定的调用点，约 2916–2921 行）
- Test: `electron/tests/agent/dispatch-reply-status.test.ts`、`electron/tests/agent/adjudication-tool.test.ts`

**Interfaces:**
- Consumes: `RunChatLoopStats.loopTerminated`（任务 1）。
- Produces: `resolveDispatchReplyStatus` 的入参加必填的 `terminated: boolean`；头注释的判定序补一条。

- [ ] **Step 1: 写红的用例**

- `dispatch-reply-status.test.ts`：`it.each` 表里每一行的入参对象都加 `terminated: false`，并追加两行——

```ts
[
  // 2026-12-09 循环检测：回合被强制终止、终文非空——此前按终文非空错报 completed
  { adjudication: false, failed: false, aborted: false, terminated: true, hasFinalText: true },
  'failed',
],
[
  // 同回合既裁决又被循环检测终止：裁决优先（裁决通道优先于失败通道）
  { adjudication: true, failed: false, aborted: false, terminated: true, hasFinalText: true },
  'needs_input',
],
```

- `adjudication-tool.test.ts`：照「fail_task 的回合级回执状态锁」那个 `describe`（同样的 hook、`seedRunningTask(sess, 'dispatch')`、`findReplyEvent`）新增一个 `describe`「循环检测终止的回合级回执状态锁」，一条用例「回合被循环检测强制终止（终文非空）→ task_reply status=failed、正文带终止说明，不再错报 completed」：mock LLM 每一轮都发**完全相同**的一条无副作用工具调用（从 `makeContext()` 已注册的工具里挑一个，`toolCall.id` 每轮不同、`name` 与 `arguments` 相同；报告里写明挑了哪个），三轮后在第 3 次执行前回合被终止。断言：`findReplyEvent('failed')` 存在、`content.status === 'failed'`、回执正文含 `回合已强制终止（防循环保护）`、`findReplyEvent('completed')` 为 `undefined`。

- [ ] **Step 2: 跑两个文件，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/dispatch-reply-status.test.ts tests/agent/adjudication-tool.test.ts`
Expected: 判定表里 `terminated: true` 的那一行红（得到 `completed`）；回合级用例红（回执是 `completed`）。

- [ ] **Step 3: 实现**

- `resolveDispatchReplyStatus`：入参加 `terminated: boolean`（注释：回合被循环检测强制终止——没有完成工作，与 fail_task 同级，不得按终文非空报 completed）；判定序第 2 条改为 `input.failed || input.aborted || input.terminated` → `'failed'`；头注释同步。
- `runtime-entry.ts` 的调用点加一行 `terminated: stats.loopTerminated === true,`。
- 该纯函数的其它调用点：`grep -rn "resolveDispatchReplyStatus(" electron/src` 确认只有这一处生产调用（其余是测试）。

- [ ] **Step 4: 跑两个文件，确认绿**

Run: 同步骤 2。Expected: 全部通过。

- [ ] **Step 5: 变异证明（先提交代码，再变异）**

| 变异 | 改法 | 应变红 |
|---|---|---|
| M1 | 判定里去掉 `|| input.terminated` | 判定表那一行、回合级用例 |
| M2 | 调用点改回不传（传 `terminated: false`） | 回合级用例 |

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/dispatch-reply-status.ts electron/src/main/agent/runtime-entry.ts \
  electron/tests/agent/dispatch-reply-status.test.ts electron/tests/agent/adjudication-tool.test.ts
git commit -m "fix: 被循环检测终止的派发回执按 failed 投递（不再按终文非空报 completed）"
```

---

### Task 3: 主进程侧的回归锁与文档

**Files:**
- Test: `electron/tests/agent/agent-runner-quota.test.ts`（加一条用例）
- Docs: `AGENTS.md`、`CHANGELOG.md`、`docs/specs/2026-12-07-bash-background-tasks-design.md`、`.opencode/skills/momo-test-rules/SKILL.md`、`docs/specs/2026-12-09-loop-guard-failed-turn-design.md`（状态与附录 A）、`electron/src/main/agent/agent-runner.ts`（只改 `transitionTaskTerminal` 上方那段文档注释）

**Interfaces:**
- Consumes: 任务 1 发出的 `end` chunk 形状（`{ finishReason: 'error', error: 说明 }`）。
- Produces: 无代码改动——锁的是主进程对这种结束信号的现成行为。

- [ ] **Step 1: 写一条回归锁**

`agent-runner-quota.test.ts` 新用例「循环检测终止的 end chunk（finishReason=error + 说明）→ 以任务身份启动的回合 failed、失败原因就是那句说明、不进待验收」：照该文件既有夹具（`mkMockChild` / `mkRunner` / `executeOnRunner` / `getMessageHandler`）跑一个 `origin` 为 `'user'` 的 `in_progress` 任务，由 mock 子进程发 `end` chunk `{ type: 'end', streamSessionId: 'ss-quota', finishReason: 'error', error: '检测到连续 3 次重复调用 bash，回合已强制终止（防循环保护）' }`，再发 `task-end`。断言：任务行 `status === 'failed'`、`errorMessage` 等于那句说明（不经 `chain-failure-text` 加工——这不是派发链）、不是 `submitted` / `waiting_human`。该用例落地即绿（锁的是现成行为）——按 `momo-test-rules` 做一次变异证明：把 `agent-runner.ts:906` 的 `active.lastFinish?.error ??` 去掉（失败原因回落成「agent 执行出错」）→ 这条用例必须红；还原后再提交。

- [ ] **Step 2: 跑该文件，确认绿（变异时红）**

Run: `cd electron && node scripts/test.mjs tests/agent/agent-runner-quota.test.ts`

- [ ] **Step 3: 文档联动**

- `AGENTS.md`：
  1. 「架构关键点」里 bash 长命令转后台那一条，把「**循环检测终止时界面没有提示**是既有行为——终止文案只走 `runChatLoop` 的返回值、不进任何 chunk（v1.5.6 起如此，本分支未改）。」整句换成：「**循环检测终止按失败回合收尾**（2026-12-09，设计 `docs/specs/2026-12-09-loop-guard-failed-turn-design.md`）——结束信号发 `error` 并带说明「检测到连续 3 次重复调用 X，回合已强制终止（防循环保护）」，界面显示「出错」+ 说明，看板任务与派发回执按失败收尾；此前发的是 `stop`：界面绿勾、看板任务进「待验收」、回执报「已完成」。」
  2. 「常见陷阱」表「把循环检测的终止误判成运行时被杀」一行里的「界面只显示「已结束」」后面加注「（2026-12-09 起显示「出错」+ 终止说明）」。
  3. 「关键文档」列表在循环规则那两行之后加两行：新设计与本计划。
  4. AOCI 区块与「取数清单」长行一个字都不要动。
- `CHANGELOG.md`：在文件最上面（「bash 长命令转后台」条目之前）新增一条 `## [未发布] — 循环检测终止按失败回合收尾`，三小段：问题（改动前的四个消费面）、改动（带提交号）、已知限制（指向设计 §5）。
- `docs/specs/2026-12-07-bash-background-tasks-design.md` §9 第 20 条里「循环检测终止时界面没有任何提示（终止文案只走 `runChatLoop` 返回值，v1.5.6 起的既有行为，本分支未改）」后面加一句「——**2026-12-09 起已改**：按失败回合收尾，见 `docs/specs/2026-12-09-loop-guard-failed-turn-design.md`」。
- `.opencode/skills/momo-test-rules/SKILL.md`「案例摘要」末尾加一行：回合被防循环守卫强制终止时发的是 `finishReason: 'stop'` → 界面绿勾、看板任务进「待验收」、派发回执报「已完成」（P0-3 同型：非成功的终态被当成功）；2026-12-09 修成发 `error` + 说明，回归锁列在 `runtime-loop-guard-bg-read` / `dispatch-parallel` / `adjudication-tool` / `agent-runner-quota` 四个测试文件里。
- 新设计稿：状态行改成「已实施」；附录 A 记实施期修订（含偏离设计的任何一处）。
- `agent-runner.ts` `transitionTaskTerminal` 上方的文档注释清单里加一行：循环检测终止（`finishReason=error` + `error` 说明）→ 走 failed 分支，原因就是那句说明。

- [ ] **Step 4: 静态门禁与提交**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && cd electron && npx eslint tests/agent/runtime-loop-guard-bg-read.test.ts tests/agent/interrupt-cascade-e2e.test.ts tests/agent/dispatch-parallel.test.ts tests/agent/dispatch-reply-status.test.ts tests/agent/adjudication-tool.test.ts tests/agent/agent-runner-quota.test.ts`
Expected: 全部 exit 0。

```bash
git add electron/tests/agent/agent-runner-quota.test.ts electron/src/main/agent/agent-runner.ts
git commit -m "test: 锁住循环检测终止的回合在看板任务上落 failed（原因 = 结束信号里的说明）"
git add AGENTS.md CHANGELOG.md docs/specs docs/plans .opencode/skills/momo-test-rules/SKILL.md
git commit -m "docs: 循环检测终止按失败回合收尾——设计状态、研发账本、AGENTS.md 要点与测试规则案例"
```

---

### Task 4: 真机验收与回填（隔离实例 + mock 模型）

**Files:**
- Create: `.omo/qa-reports/2026-12-09-loop-guard-failed-turn/`（RUN_DIR：夹具副本、`cmd/`、`evidence/`、`report.md`、`progress.md`）
- Modify（回填）: 该目录的 `report.md`；`.omo/feature-matrices/2026-12-09-loop-guard-failed-turn.md` 第八节；`CHANGELOG.md` 本特性的条目追加「真机验收」一段；设计稿 §6 回填。

**Interfaces:**
- Consumes: `.omo/qa-reports/2026-12-07-bash-background-tasks/` 的夹具源（**只读取用**；若主检出里已有 `.omo/qa-reports/2026-12-09-bash-bg-fixwave-recheck/`，优先以它为源）；`momo-acceptance` 技能；本分支重建后的 `electron/dist` 与 `renderer/dist`。

- [ ] **Step 1: 另起 RUN_DIR、夹具自测、起隔离实例**（做法与 `docs/plans/2026-12-09-bash-bg-log-permissions.md` 任务 2 的步骤 1–2 相同：记下真实库 `~/.momo-studio/state.db-wal` 的修改时间，独立 profile、独立用户数据目录、mock 供应商、CDP 端口避开被占用的默认端口。）

- [ ] **Step 2: 逐条执行并留证**

| 编号 | 场景 | 操作 | 判据 |
|---|---|---|---|
| L1 | 顶层会话被终止 | 快速会话里 mock 连发 3 次同参的无副作用工具调用 | 状态行是红色「出错」；错误框文字 = `检测到连续 3 次重复调用 <工具名>，回合已强制终止（防循环保护）`；`location.reload()` 后仍显示同样的「出错」与文字 |
| L2 | 看板任务的执行回合被终止 | 建一个看板任务、指派给 mock 驱动的执行者，执行回合连发 3 次同参调用 | 任务列在「失败」、失败原因是那句说明；不在「待验收」 |
| L3 | 派发链的子 agent 被终止 | 队长派发，子 agent 连发 3 次同参调用 | 队长收到失败回执、正文含那句说明；链任务失败；子 agent 条目是失败态 |
| L4 | 回归：合法豁免 | 显式后台起一条命令，带等待的读取连发 4 次 | 4 次都执行，回合正常收尾（「已结束」） |

每条留：`cmd/` 驱动命令与结果、mock 日志（`GET /__log`）、界面快照（a11y）与截图。L2 / L3 若夹具一时造不出来，如实写成 blocked 并说明卡在哪一步，不要改成 pass。

- [ ] **Step 3: 收尾与隔离核对**（做法与同一计划的步骤 4 相同：端口全 0、无残留进程、真实库修改时间与开跑前一致、`git status --short` 干净。）

- [ ] **Step 4: 写报告并回填**

`report.md`：逐条 pass / fail / blocked / n-a 与证据编号、未验项与原因、收尾核对输出。回填：消费面矩阵第八节每格的证据；`CHANGELOG.md` 本特性条目加「真机验收」一段；设计稿 §6 加回填句。提交：`docs: 循环检测终止按失败回合收尾——真机验收回填`。

---

## 执行期修订

- 用例 c 的夹具（正文先以 text delta 出现）造不出「已积累正文」——`accumulatedText` 每轮清空，改用分段工具落段（已有）。
- 不准确的表述只在设计稿 §3.1（§1 表格没有）——已改准。
- **本次真机验收 D1 的判据改准与根因**（详见设计附录 A3）：原 L2 判据「任务列在失败」来自错误前提——看板任务的**开场 kickoff 回合**是 ephemeral（`router-service.ts` 明写会话消息启动的回合 `taskId: null`、不发 taskId），`dispatcher` 未接线、`agent-runner` 对 `taskId === null` 不做任务终态转换，所以此前与现在都不会在回合结束时自动转换任务终态（此前界面绿勾 + 任务停在进行中，现在界面出错 + 说明 + 任务同样停在进行中并带待收尾提示）。**重启后的断点续跑**（`resumeTask`，task-driven、任务处于 `in_progress`）才是本改动影响到的路径——被终止时任务落 `failed`、原因即说明，改动前按 `stop` 收尾进 `submitted`（待验收）。L2 新判据 = 执行会话显示「出错」+ 说明、任务停在进行中并带「待收尾」提示（不自动落失败——与任何出错回合一致）；派发链（taskId 非空）的失败路径真实生效。维持行为、只改文档口径（不改产品代码让看板任务自动落失败——那会动「kickoff 流必须保持 ephemeral」的回合调和设计）。
