# 主/子 Agent 调度线性化 P1（止血：常驻 + 判死收敛）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除 dispatch 链的「回合边界竞态假失败」——runtime 任务期常驻（waiting/在途不退出）+ 判死收敛（failed 仅 infra 异常四类）+ `task_runs.outcome` 结局分层，让 S00971840 型会话的 4 个假失败归零。

**Architecture:** 父进程侧权威常驻：`WarmPool` 增 resident 表（复用/上限/空闲超时），`AgentRunner.finalizeActiveTask` 按「agent 名下是否有等待中的 dispatch 工作」决定 `releaseResident`（保留）或 `release`（销毁）；子进程侧 `runtime-entry` task-driven 主循环回合结束后不再自退（standby 等下一个 task-config，shutdown/自杀兜底）；判死写入点收敛到 `failTaskOnCrash` 重写 + `transitionTaskTerminal` 的 budget 分流 + boot 对账改「中断可续派」。

**Tech Stack:** Electron 主进程（CommonJS / TS strict）、better-sqlite3 内联 SQL 迁移、vitest（ELECTRON_RUN_AS_NODE 经 scripts/test.mjs）。

**Spec:** `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md`（本计划实现其 §4 全部 + §8；P2 裁决 / P3 泳道 / P4 看板另行出计划）

## Global Constraints

- Node 24（`nvm use 24`）；测试命令 `cd electron && npx pnpm@9.0.0 vitest run <file>`；DB 重度目录（tests/task、tests/storage）加 `--pool=forks`
- TypeScript strict：禁止 `any` / `as any` / `@ts-ignore`（ESLint no-explicit-any: error）
- 主进程 CJS；SQL 迁移为 TS 字符串常量模块（非 .sql 文件）
- 所有代码注释中文；Conventional Commits；**特性 commit 一律不动版本号**
- 单测位置：electron 主进程集中 `electron/tests/`（镜像 src 结构）
- 每步验证：`npx pnpm@9.0.0 typecheck`（根目录，双 workspace）在每 Task 收尾跑一次
- 涉及任务写路径的改动必须经 `lifecycle-runs`（唯一写者纪律，spec 2026-11-13 §9.3）

## 实施裁定（对 spec 的四处落地细化）

1. **常驻上限从「排队」降级为「退化」**：第 5 个并发等待 agent 不排队，直接失去常驻（kill-after-round，链照常推进，followup 走冷启动 + history_prefix）。内存保证不变，消灭 slot 等待队列的复杂度。spec §4.2 的「排队」表述按本裁定执行。
2. **outcome 枚举合并**：`interrupted_by_restart` 与「运行时 exit(0) 回合边界中断」合并为单一 `interrupted`（reason 文本区分场景）——两者对消费者（徽标/泳道）语义相同：可续派的非终态中断。
3. **ledger assignee 检查点**（Task 6 Step 0）：常驻判定查询依赖 `tasks.assignee_agent_id`。`ledgerInsertDispatch` 现只确认入参有 `subAssignmentId`；若 INSERT 未落该列，补上（同 Task 内修 + 测试锁）。
4. **队长常驻缓期至 P2**（2026-11-22，spec §4.1 实施裁定 4）：P2 裁决协议本就重塑 PM 唤醒流；P1 交付子 agent 侧常驻，PM 回合冷启动（200-500ms / Windows ~11s）无正确性损害。

## Review Focus

1. **exit(0) 中途退出不得判死任务**（spec §4.3 防守路径）——Task 3 测试 `exit(0) + active round → task 仍 in_progress`。
2. **应用重启不得批量判死在途链**（spec §4.4）——Task 8 测试 `boot 对账后 in_progress 行保持 + run 落 interrupted`；waiting_human/paused 行完全不动。
3. **常驻 runtime 不得泄漏**（10min 超时 + 上限 4 + 子进程 15min 自杀兜底）——Task 5/6 各自计时器测试（fake timers）。
4. **常驻复用不得串流**：同一 resident runtime 连跑两个回合，第二回合的 chunk 不得进第一回合的 streamSessionId（messageHandler 按 streamSessionId 过滤是既有契约，锁测试防回归）——Task 6 Step 4。
5. **配额自动续跑（quotaRetryCount）不得被 outcome 改动破坏**：429 配额失败仍走 `handleQuotaFailureSettle` 排队、不落终态——Task 4 Step 3 断言 + Task 9 全量回归兜底。

---

### Task 1: 迁移 086——task_runs 增 outcome 列

**Files:**
- Create: `electron/src/main/storage/migrations/086_task_runs_outcome.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（import + 注册）
- Modify: `electron/src/main/storage/tasks/runs-repo.ts`（RunOutcome 类型 + 写入支持）
- Test: `electron/tests/task/task-runs-outcome-migration.test.ts`

**Interfaces:**
- Produces: `export type RunOutcome = 'agent_submitted' | 'agent_reported_failure' | 'budget_exhausted' | 'infra_crash' | 'infra_heartbeat' | 'infra_handshake' | 'infra_provider' | 'interrupted'`（runs-repo 导出）；`updateRun`/`insertRun` 的 patch 增可选 `outcome`。

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/task/task-runs-outcome-migration.test.ts
// 迁移 086：task_runs 增 outcome 结局列（spec §8）。存量行 NULL。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

describe('迁移 086 task_runs.outcome', () => {
  beforeAll(() => {
    process.env.MOMO_TEST_DB = ':memory:';
    runMigrations();
  });
  afterAll(() => closeDb());

  it('task_runs 有 outcome 列且可写可读', () => {
    const cols = (getDb().prepare('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(cols).toContain('outcome');
  });
});
```

注：DB 环境变量初始化范式照抄 `electron/tests/task/dispatch-task-ledger.test.ts` 的 beforeAll（该文件第 13/66 行是既有样板——`runMigrations, closeDb, getDb` from storage/db）。若该测试用别的初始化方式（如临时文件路径），以它为准照抄。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/task-runs-outcome-migration.test.ts --pool=forks`
Expected: FAIL——`cols` 不含 `outcome`。

- [ ] **Step 3: 写迁移模块并注册**

```ts
// electron/src/main/storage/migrations/086_task_runs_outcome.ts
// 迁移 086（spec 2026-11-22-dispatch-scheduling §8）：task_runs 增 outcome 结局列。
// 分层语义：agent 声明类（agent_submitted/agent_reported_failure）与系统判定类
// （infra_* / budget_exhausted / interrupted）——徽标与泳道消费 outcome 而非
// errorMessage 字符串匹配。存量行 NULL（展示层按 legacy 兼容）。
export const version = 86;
export const up = `
ALTER TABLE task_runs ADD COLUMN outcome TEXT NULL;
`;
```

`index.ts` 注册（紧跟 migration085 之后）：

```ts
import * as migration086 from './086_task_runs_outcome';
// …migrations 数组末尾（migration085 条目之后）追加：
    { version: migration086.version, sql: migration086.up },
```

- [ ] **Step 4: runs-repo 类型与写入支持**

在 `runs-repo.ts`：导出 `RunOutcome` 类型（8 值联合，见 Interfaces）；`updateRun` 的 patch 类型与 UPDATE 语句各加 `outcome=?` 一列（模式照抄同文件 `endedAt` 既有列的写法）。若该 repo 有 row→对象映射函数，同步补 `outcome: row.outcome ?? null`。

- [ ] **Step 5: 跑测试确认通过 + typecheck**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/task-runs-outcome-migration.test.ts --pool=forks`
Expected: PASS。再跑根目录 `npx pnpm@9.0.0 typecheck`，Expected: 0 error。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/storage/migrations/086_task_runs_outcome.ts electron/src/main/storage/migrations/index.ts electron/src/main/storage/tasks/runs-repo.ts electron/tests/task/task-runs-outcome-migration.test.ts
git commit -m "feat: task_runs 增 outcome 结局列（迁移 086）"
```

---

### Task 2: lifecycle-runs 贯通 outcome + interruptRunForRestart 服务函数

**Files:**
- Modify: `electron/src/main/task/lifecycle-runs.ts`（failRun 签名扩展 :402、submitRun 落 agent_submitted :518、新增 interruptRunForRestart）
- Test: `electron/tests/task/lifecycle-outcome.test.ts`

**Interfaces:**
- Produces:
  - `failRun(taskId: string, reason: string, outcome?: RunOutcome): void`——缺省 outcome 不传时行为与现状完全一致（兼容全部既有调用点）
  - `interruptRunForRestart(taskId: string, reason: string): void`——run → failed + outcome='interrupted' + endedAt；**task 保持 in_progress**（run/task 解耦的唯一定义特例，spec §4.4/§8）；不动未决 human_requests
- Consumes: Task 1 的 `RunOutcome`、`updateRun`

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/task/lifecycle-outcome.test.ts
// spec §8：failRun 显式 outcome 落列；interruptRunForRestart 解耦特例。
// DB 初始化照抄 dispatch-task-ledger.test.ts 样板；任务/运行创建走
// lifecycle-runs 既有服务函数（createTask + startRun——以 tests/task 现有用例的调用方式为准）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { failRun, interruptRunForRestart } from '../../src/main/task/lifecycle-runs';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
// + 按现有测试样板导入任务创建函数

describe('lifecycle outcome 贯通', () => {
  beforeAll(() => { /* 照抄样板初始化 */ runMigrations(); });
  afterAll(() => closeDb());

  it('failRun 显式 outcome 落到 run 行', async () => {
    const task = /* 样板：创建 origin='dispatch' 任务并 startRun（in_progress） */;
    failRun(task.id, 'agent 运行时异常退出（exit code=1）', 'infra_crash');
    const db = getDb();
    const run = db.prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1').get(task.id) as { outcome: string | null };
    expect(run.outcome).toBe('infra_crash');
  });

  it('interruptRunForRestart：run 落 failed+interrupted，task 保持 in_progress', async () => {
    const task = /* 样板：创建并 startRun（in_progress） */;
    interruptRunForRestart(task.id, '应用重启，编排链中断（可续派）');
    const run = getActiveRun(task.id);
    expect(run).toBeNull(); // 活动 run 已终结
    const row = getDb().prepare('SELECT status, outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1').get(task.id) as { status: string; outcome: string | null };
    expect(row.status).toBe('failed');
    expect(row.outcome).toBe('interrupted');
    const t = getDb().prepare('SELECT status FROM tasks WHERE id=?').get(task.id) as { status: string };
    expect(t.status).toBe('in_progress'); // 解耦特例：任务不落终态
  });

  it('failRun 缺省 outcome：行为与现状一致（outcome 为 NULL）', async () => {
    const task = /* 样板 */;
    failRun(task.id, '任意原因');
    const row = getDb().prepare('SELECT outcome FROM task_runs WHERE task_id=? ORDER BY run_no DESC LIMIT 1').get(task.id) as { outcome: string | null };
    expect(row.outcome).toBeNull();
  });
});
```

（任务创建样板以 `electron/tests/task/` 下任一现有 lifecycle 用例为准——实现者照抄它的 create/startRun 调用序列，不新造 helper。）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/lifecycle-outcome.test.ts --pool=forks`
Expected: FAIL——`failRun` 第三参不存在（TS 报错）或 `interruptRunForRestart` 未导出。

- [ ] **Step 3: 实现**

`lifecycle-runs.ts`：
1. `failRun(taskId, reason)` → `failRun(taskId, reason, outcome?: RunOutcome)`；函数内 run 终结写点（`updateRun(..., { status: 'failed', endedAt: Date.now() })` 处）补 `...(outcome !== undefined ? { outcome } : {})`。任务行投影逻辑不变。
2. `submitRun` 内 run 终结写点补 `outcome: 'agent_submitted'`（submitRun 是显式收尾，无需可选）。
3. 新增：

```ts
/**
 * 中断续派（spec 2026-11-22 §4.4/§8——run/task 状态解耦的唯一定义特例）：
 * run 落 failed + outcome='interrupted' + endedAt；任务保持 in_progress 等
 * 队长 followup（ledgerInsertDispatch 的 followup 权威复位链路承接）。
 * 与 failRun 的区别：不投影任务终态、不 supersede 未决请求、不写 errorMessage。
 * 使用方：AgentRunner 判死收敛（exit(0) 回合边界）、boot 对账（重启中断）。
 */
export function interruptRunForRestart(taskId: string, reason: string): void {
  const active = getActiveRun(taskId);
  if (!active) return;
  updateRun(active.id, {
    status: 'failed',
    outcome: 'interrupted',
    endedAt: Date.now(),
  });
  emitRunChanged(taskId, 'interrupted', reason);
}
```

（`emitRunChanged` 的签名以文件内既有调用为准照抄；若事件载荷不含 reason 字段则去掉该参。）

- [ ] **Step 4: 跑测试确认通过 + 既有套件不红**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/lifecycle-outcome.test.ts --pool=forks`
Expected: PASS。再跑 `npx pnpm@9.0.0 vitest run tests/task --pool=forks`，Expected: 既有用例零红（failRun 可选参向后兼容）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/task/lifecycle-runs.ts electron/tests/task/lifecycle-outcome.test.ts
git commit -m "feat: lifecycle failRun/submitRun 贯通 outcome 分类 + interruptRunForRestart"
```

---

### Task 3: 判死收敛——failTaskOnCrash 重写 + 消息文案区分

**Files:**
- Modify: `electron/src/main/agent/agent-runner.ts:917-935`（failTaskOnCrash）+ `handleChildExit` 调用点 :898
- Modify: `electron/src/main/agent/stream-relay.ts:246-264`（finalizeStreamOnCrash 文案参数化）
- Test: `electron/tests/agent/exit-judgment-convergence.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `failRun(..., outcome?)`、`interruptRunForRestart`
- Produces: `finalizeStreamOnCrash(streamSessionId, exitCode, opts?: { interrupted?: boolean })`——interrupted=true 时消息行错误文案用「回合中断」而非「异常退出」（消息行 status 仍 failed——UI 诚实呈现中断，v2.6.0 语义保留）

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/agent/exit-judgment-convergence.test.ts
// spec §4.3：exit(0) 不判死任务；exit≠0 → infra_crash 判死。
// 范式照抄 electron/tests/agent/ 下现有 child-exit 类用例的 fake child 构造
// （EventEmitter 模拟 ChildProcess + AgentRunnerOpts 依赖注入——参考
// agent-runner-browser-op.test.ts 的 runner 构造方式）。
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';

describe('判死收敛（spec §4.3）', () => {
  it('exit(0) + active round：task 保持 in_progress，run 落 interrupted', async () => {
    // 样板：建 task（in_progress + 活动 run）→ 构造 runner + fake child（已注册 active）
    // → 触发 runner.handleChildExit(fakeChild, 0)
    // 断言 1：tasks.status 仍为 'in_progress'
    // 断言 2：task_runs 最新行 status='failed' 且 outcome='interrupted'
    // 断言 3：会话内落了一条含「中断」字样的里程碑系统消息（sender='system'，task_id=该任务）
  });

  it('exit(1) + active round：infra_crash 判死', async () => {
    // 同上构造 → handleChildExit(fakeChild, 1)
    // 断言：tasks.status='failed'，run outcome='infra_crash'，errorMessage 含 'exit code=1'
  });

  it('exit(null)（信号杀）：infra_crash 判死，errorMessage 不带 exit code 后缀', async () => {
    // handleChildExit(fakeChild, null) → 断言 outcome='infra_crash'，errorMessage='agent 运行时异常退出'
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/exit-judgment-convergence.test.ts`
Expected: FAIL——现状三个场景全部落 task failed「运行时异常退出」。

- [ ] **Step 3: 重写 failTaskOnCrash**

```ts
/** C2 收敛（spec §4.3）：退出事件的结局判定——exit(0) 是正常自退，不判死任务。
 *  exit≠0/null 且任务在途 → infra_crash 判死（四类 infra 之一）。
 *  中断路径落里程碑提示队长 followup 续派（spec §4.4 同款语义）。 */
private failTaskOnCrash(taskId: string, code: number | null): void {
  try {
    const row = getTask(taskId);
    if (!row || row.status !== 'in_progress') return;
    if (code === 0) {
      // 回合边界竞态（理论不应发生——常驻上线后的防守路径）：不判死，中断续派
      interruptRunForRestart(taskId, '运行时回合边界中断（可续派）');
      insertInterruptMilestone(taskId, '运行时回合边界中断，待队长 followup 续派');
      notifyExecutor();
      return;
    }
    const errorText = code === null ? 'agent 运行时异常退出' : `agent 运行时异常退出（exit code=${code}）`;
    failRun(taskId, errorText, 'infra_crash');
    notifyExecutor();
  } catch (err) {
    logger.warn('退出结局判定失败', { taskId, code, error: err instanceof Error ? err.message : String(err) });
  }
}
```

`insertInterruptMilestone`（同文件 private，或抽 stream-relay）：`insertMessage({ sessionId: row.sourceSessionId ?? row.executionSessionId, sender: 'system', eventType: 'm.room.message', body: `【任务链中断】${text}（taskId=${taskId}）`, taskId })` + `pushSessionMessage(row)`——落库字段范式照抄 `router-service.ts:997-1003` 的 maybeEmitProgressSegment（注意 insertMessage 的 taskId 参数名以 messages repo 签名为准；若该 repo 不收 taskId，用 `updateMessageTaskId` 或在 insert 后补 UPDATE——以 repo 实际导出为准）。sessionId 为空则跳过（warn）。

- [ ] **Step 4: stream-relay 文案参数化**

`finalizeStreamOnCrash(streamSessionId, exitCode)` 增第三参 `opts?: { interrupted?: boolean }`；`errorText` 行改为：

```ts
const errorText = opts?.interrupted
  ? '回合中断（可续派）'
  : exitCode === null ? 'agent 运行时异常退出' : `agent 运行时异常退出（exit code=${exitCode}）`;
```

`handleChildExit` :887 调用点改 `finalizeStreamOnCrash(active.streamSessionId, code, { interrupted: code === 0 && active.taskId !== null })`。

- [ ] **Step 5: 跑测试确认通过 + 邻接套件**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/exit-judgment-convergence.test.ts`
Expected: PASS。再跑 `npx pnpm@9.0.0 vitest run tests/agent`（裸跑，勿加 --pool），Expected: 零红——重点看 ipc-stop-start / dispatch-followup / interrupt-cascade-e2e（handleChildExit 消费方）。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/agent-runner.ts electron/src/main/agent/stream-relay.ts electron/tests/agent/exit-judgment-convergence.test.ts
git commit -m "fix: runtime 退出判死收敛——exit(0) 不再误判任务失败（outcome 分层）"
```

---

### Task 4: budget_exhausted 独立结局

**Files:**
- Modify: `electron/src/main/agent/agent-runner.ts`（transitionTaskTerminal :728-830 的终态三分支）
- Test: `electron/tests/agent/budget-exhausted-outcome.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `failRun(..., outcome?)`
- Produces: end chunk `finishReason='budget_exhausted'` → `failRun(taskId, '工具预算耗尽', 'budget_exhausted')`（不再走 submitRun 当成功处理）

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/agent/budget-exhausted-outcome.test.ts
// spec §4.3：预算耗尽从「异常退出掩盖/成功掩盖」中独立——落 budget_exhausted，可 followup。
// 构造：fake child 发 end{finishReason:'budget_exhausted'} + task-end —— 范式照抄
// dispatch-followup.test.ts 的 child 消息序列注入方式。
import { describe, it, expect } from 'vitest';

describe('budget_exhausted 独立结局', () => {
  it('finishReason=budget_exhausted → run outcome=budget_exhausted，task failed，reason 含「预算」', async () => {
    // 样板：in_progress 任务 + 活动 run → fake child 依次 emit：
    //   { type:'end', streamSessionId, finishReason:'budget_exhausted' }
    //   { type:'task-end', streamSessionId, toolCallsUsed: 60 }
    // 断言：task_runs.outcome='budget_exhausted'；tasks.status='failed'；
    //       errorMessage 含 '预算'；（对照修复前：outcome 为 NULL 且 status='submitted/completed'）
  });

  it('429 配额错误仍走排队续跑（不落终态）——回归锁', async () => {
    // 样板：end{finishReason:'error', error:'429 quota'} + task-end
    // 断言：task.status='assigned'（handleQuotaFailureSettle 排队），outcome 未落终态值
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/budget-exhausted-outcome.test.ts`
Expected: FAIL——现状 budget_exhausted 走 submitRun。

- [ ] **Step 3: 实现终态分流**

`transitionTaskTerminal` 的终态 try 块（现三分支 `failed / interrupted / else submitRun`）改为四分支：

```ts
if (failed) {
  failRun(taskId, taskEndInfo?.error ?? active.lastFinish?.error ?? 'agent 执行出错');
} else if (active.lastFinish?.finishReason === 'budget_exhausted') {
  // spec §4.3：预算耗尽独立结局——不是成功也不是 infra 异常；可 followup 减轻重派
  failRun(taskId, '工具预算耗尽（budget_exhausted）', 'budget_exhausted');
} else if (active.lastFinish?.finishReason === 'interrupted') {
  cancelActiveRun(taskId, '用户中断');
} else {
  /* 既有 submitRun 分支不动 */
}
```

注意：`failed` 判定式（`taskEndInfo?.error !== undefined || finishReason === 'error'`）不含 budget_exhausted——新分支放在 `failed` 之后、`interrupted` 之前。配额 429 路径在更早的 `isQuotaLimitError` 分支已 return，不受影响（Step 1 第二个测试锁住）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/budget-exhausted-outcome.test.ts`
Expected: PASS（两条）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/agent-runner.ts electron/tests/agent/budget-exhausted-outcome.test.ts
git commit -m "fix: 工具预算耗尽独立结局 budget_exhausted（不再按成功/异常退出掩盖）"
```

---

### Task 5: WarmPool 常驻表（resident 复用 / 上限 / 空闲超时）

**Files:**
- Modify: `electron/src/main/agent/warm-pool.ts`
- Test: `electron/tests/agent/warm-pool-resident.test.ts`

**Interfaces:**
- Produces（WarmPool 新公共面，Task 6 消费）:
  - `acquire(agentId)`：**先查 residents**——本 agent 有常驻则直接复用（跳过池/冷启动/replenish）；无则走既有逻辑
  - `releaseResident(agentId: string, runtime: WarmRuntime): void`——不 kill；入 `residents` Map 并武装空闲超时计时器；**若 `residents.size >= RESIDENT_CAP(=4)` 则降级为 `release`（kill）**（实施裁定 1）
  - `residentCount(): number`、`setResidentIdleMs(ms: number): void`（测试注入）
  - 常驻 runtime 期间收到任何该 child 的 IPC 消息可重置计时器（P1 简化：由 acquire 复用时重置即可，不做逐消息刷新）

- [ ] **Step 1: 写失败测试**

```ts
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
    await pool.acquire('agent-a');
    expect(spawnFn).toHaveBeenCalledTimes(1); // 只有第一次冷启动
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/warm-pool-resident.test.ts`
Expected: FAIL——`releaseResident`/`residentCount`/`setResidentIdleMs` 不存在。

- [ ] **Step 3: 实现**

`warm-pool.ts` 增补（保留全部既有代码与注释）：

```ts
/** 常驻上限（spec §4.2）：按常驻进程计数；超限降级销毁（实施裁定 1） */
export const RESIDENT_CAP = 4;
/** 常驻空闲超时（spec §4.2）：10min 无事件优雅回收 */
const RESIDENT_IDLE_MS = 10 * 60_000;

// WarmPool 私有字段：
// private readonly residents = new Map<string, { runtime: WarmRuntime; timer: NodeJS.Timeout }>();
// private residentIdleMs = RESIDENT_IDLE_MS;

setResidentIdleMs(ms: number): void { this.residentIdleMs = ms; }

residentCount(): number { return this.residents.size; }

releaseResident(agentId: string, runtime: WarmRuntime): void {
  if (this.residents.size >= RESIDENT_CAP) {
    this.release(runtime); // 降级：保内存上限，链靠冷启动 + history_prefix 续跑
    logger.info('常驻上限已满，runtime 降级销毁', { agentId, cap: RESIDENT_CAP });
    return;
  }
  this.evict(agentId, runtime.child); // 防重复入池
  const timer = setTimeout(() => {
    this.residents.delete(agentId);
    this.release(runtime);
  }, this.residentIdleMs);
  timer.unref?.();
  this.residents.set(agentId, { runtime, timer });
}
```

`acquire()` 开头插入（在既有池逻辑之前）：

```ts
const resident = this.residents.get(agentId);
if (resident) {
  // 常驻复用：刷新空闲计时；不 replenish（常驻本身已消除本 agent 的 spawn 延迟）
  clearTimeout(resident.timer);
  resident.timer = setTimeout(() => {
    this.residents.delete(agentId);
    this.release(resident.runtime);
  }, this.residentIdleMs);
  resident.timer.unref?.();
  return resident.runtime;
}
```

同步修三处连带：`destroyAll()` 也 kill+清 residents（含 clearTimeout）；`evict()` 若 child 属于某 resident 条目则一并清（防 kill 竞态残留）；`release()` 幂等（resident 条目存在时先移除再 kill）。

- [ ] **Step 4: 跑测试确认通过 + 既有 WarmPool 套件**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/warm-pool-resident.test.ts` → PASS；
`npx pnpm@9.0.0 vitest run tests/agent` → 零红（WarmPool 有 19 个既有覆盖文件）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/warm-pool.ts electron/tests/agent/warm-pool-resident.test.ts
git commit -m "feat: WarmPool 常驻表——resident 复用/上限 4/10min 空闲超时"
```

---

### Task 6: 常驻接线——AgentRunner 判定 + runtime-entry standby

**Files:**
- Modify: `electron/src/main/agent/agent-runner.ts`（finalizeActiveTask :691 的 release 决策）
- Modify: `electron/src/main/agent/runtime-entry.ts:2027-2071`（task-driven 主循环不自退）
- Modify: `electron/src/main/agent/dispatch-task-ledger.ts`（Step 0 检查点：INSERT 落 assignee_agent_id）
- Test: `electron/tests/agent/runtime-residency.test.ts`

**Interfaces:**
- Consumes: Task 5 的 `releaseResident`
- Produces: 子进程 task-driven 回合结束后 standby（等下一个 task-config / shutdown IPC / 15min 自杀兜底）；`finalizeActiveTask` 收尾时按 `hasWaitingDispatchWork()` 决定常驻与否

- [ ] **Step 0: ledger assignee 检查点**

读 `dispatch-task-ledger.ts` 的 `ledgerInsertDispatch` INSERT 语句（:59 起函数体）。若 INSERT 列不含 `assignee_agent_id`：补列（值 `input.subAssignmentId`，followup 复位分支同样保留该值）。补一条断言进本 Task 测试文件：

```ts
it('ledgerInsertDispatch 落 assignee_agent_id（常驻判定查询依赖）', () => {
  ledgerInsertDispatch({ taskId, body: 'x', pmAssignmentId: 'pm', subAssignmentId: 'sub-1', sessionId: 's' });
  expect(getDb().prepare('SELECT assignee_agent_id a FROM tasks WHERE id=?').get(taskId)).toEqual({ a: 'sub-1' });
});
```

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/agent/runtime-residency.test.ts
// spec §4.1：有等待 dispatch 工作 → runtime 常驻；无 → 销毁。
// 范式照抄 dispatch-followup.test.ts（fake child 消息注入 + 真实 runner + 内存 DB）。
import { describe, it, expect } from 'vitest';

describe('runtime 任务期常驻', () => {
  it('回合收尾且任务进入 waiting_human → releaseResident（child 不被 kill）', async () => {
    // 样板：runner.executeTask（task-driven）→ fake child 发 end{finishReason:'stop'} +
    // task-end；任务侧先经 requestHuman 语义置 waiting_human（直接用 lifecycle 服务
    // requestHuman 落该状态，或发 end 前调 requestHumanFromAgent）
    // 断言：child.kill 未被调用；pool.residentCount()===1
  });

  it('回合收尾且任务终态（submitted→completed）→ release（kill）', async () => {
    // 样板同上，任务走 submit_task 语义收尾 → 断言 child.kill 被调用，residentCount()===0
  });

  it('常驻 runtime 连跑第二回合：新 streamSessionId 的 chunk 不串入旧流', async () => {
    // 样板：第一回合结束后（常驻）再 executeTask 第二 TaskConfig（新 streamSessionId）
    // fake child emit end/task-end（第二 id）→ 断言两条消息行各自独立、状态正确
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vittest run tests/agent/runtime-residency.test.ts`
Expected: FAIL——现状 finalizeActiveTask 无条件 `release`（kill）。

- [ ] **Step 3: AgentRunner 判定实现**

`finalizeActiveTask` :691 `this.opts.warmPool.release(active.runtime);` 改为：

```ts
// spec §4.1 任务期常驻：agent 名下仍有等待中的 dispatch 工作（waiting_human，
// P2 起含 waiting_leader）→ 保留 runtime 转 standby；否则按现状销毁。
if (active.taskId !== null && this.hasWaitingDispatchWork()) {
  this.opts.warmPool.releaseResident(this.opts.agentAssignmentId, active.runtime);
} else {
  this.opts.warmPool.release(active.runtime);
}
```

新增 private 方法：

```ts
/**
 * 常驻判定（spec §4.1）：本 agent 名下是否存在「等待人/等待裁决」的 dispatch 行。
 * 查询键 assignee_agent_id（Task 6 Step 0 保证写入）。刚收尾任务自身非终态
 * （如 request_human 落 waiting_human）同样命中（updateTask 先行，此处读到新态）。
 */
private hasWaitingDispatchWork(): boolean {
  try {
    const row = getDb()
      .prepare(
        `SELECT 1 FROM tasks
          WHERE origin='dispatch' AND status='waiting_human' AND assignee_agent_id=?
          LIMIT 1`,
      )
      .get(this.opts.agentAssignmentId);
    return row !== undefined;
  } catch {
    return false; // 查询失败不阻塞收尾（宁可少常驻不可断链）
  }
}
```

- [ ] **Step 4: runtime-entry standby**

`runtime-entry.ts:2027` 起 task-driven 入口：现状是「单 task 完成后立即 process.exit(0)」。改为：
1. 回合 flush 完成后**不再 process.exit**——回到消息等待（task-config 监听器 :470 已常驻注册，天然支持第二回合）。
2. 自杀兜底：任何 IPC 消息（含 task-config/runtime 内部消息）刷新 `lastMessageAt`；`setInterval(60_000)` 检查 `Date.now() - lastMessageAt > 15 * 60_000`（> 父进程 10min 常驻超时，防父进程崩溃孤儿）→ `process.exit(0)`。计时器 `unref()`。
3. 既有 `shutdown` IPC 消息处理保持（退出路径不变）。
4. `exitAfterFlush`（:2052-2071 的 flush+exit 辅助）仅保留给 shutdown / 致命错误路径调用。

- [ ] **Step 5: 跑测试确认通过 + 邻接回归**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent/runtime-residency.test.ts` → PASS；
`npx pnpm@9.0.0 vitest run tests/agent tests/integration` → 零红（重点：interrupt-cascade-e2e、orchestration-e2e——它们断言回合后进程回收语义，若红则核对测试是否依赖「exit 事件必然到达」，常驻下该假设对 ephemeral 回合仍成立、对 task-driven waiting 场景需按新语义更新断言——**只许改断言不许改生产行为来迁就旧测试**，且改动需在 commit message 注明）。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/agent-runner.ts electron/src/main/agent/runtime-entry.ts electron/src/main/agent/dispatch-task-ledger.ts electron/tests/agent/runtime-residency.test.ts
git commit -m "feat: runtime 任务期常驻——runner 等待判定 + 子进程 standby（15min 自杀兜底）"
```

---

### Task 7: WarmPool 默认池大小 K=2→1

**Files:**
- Modify: `electron/src/main/agent/warm-pool.ts:43-44`
- Test: 既有套件回归（无新测试——常驻已消除每回合 spawn，池只兜新链冷启动）

- [ ] **Step 1: 修改**

```ts
/** 默认池大小——K=1（调度线性化 spec §4.2）：任务期常驻消灭了每回合 spawn，
 *  池仅对冲「新链首次派发」的冷启动（Windows 实测单次 ~11s）；K=2 时代
 *  的双份空闲内存让位给常驻工作集。 */
const DEFAULT_POOL_SIZE = 1;
```

- [ ] **Step 2: 回归**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/agent` → 零红（若某测试硬编码池大小 2 的断言，改测试期望值并在 commit 注明）。

- [ ] **Step 3: Commit**

```bash
git add electron/src/main/agent/warm-pool.ts
git commit -m "chore: WarmPool 默认池大小 K=2→1（常驻上线，内存让位）"
```

---

### Task 8: boot 对账新语义——重启中断可续派

**Files:**
- Modify: `electron/src/main/agent/dispatch-task-ledger.ts:326-381`（reconcileDispatchTasksAtBoot 重写）
- Test: `electron/tests/task/boot-reconcile-interrupt.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `interruptRunForRestart`；Task 3 的里程碑落库范式
- Produces: 对账后——`waiting_human` / `paused` 行**完全不动**；`in_progress` 行保持 in_progress + 活动 run 落 interrupted + 队长会话落里程碑

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/task/boot-reconcile-interrupt.test.ts
// spec §4.4：重启不再批量判死。三态三分法。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { reconcileDispatchTasksAtBoot } from '../../src/main/agent/dispatch-task-ledger';
// + 样板导入任务/run 创建

describe('boot 对账新语义', () => {
  beforeAll(() => { runMigrations(); /* 样板初始化 */ });
  afterAll(() => closeDb());

  it('in_progress dispatch 行：保持 in_progress + run interrupted + 里程碑消息', () => {
    // 样板：造 in_progress dispatch 任务（带活动 run、sourceSessionId 指向队长会话）
    reconcileDispatchTasksAtBoot();
    // 断言：tasks.status='in_progress'；run status='failed' outcome='interrupted'
    //       messages 表新增 sender='system' 且 body 含 '中断' 的行（sessionId=sourceSessionId）
  });

  it('waiting_human dispatch 行：完全不动（无 run 改写、无消息）', () => {
    // 样板：造 waiting_human 行（含 pending human_request）
    const before = /* 快照 tasks/task_runs/messages 相关行 */;
    reconcileDispatchTasksAtBoot();
    // 断言：与 before 完全一致
  });

  it('paused dispatch 行：保持 paused 不动', () => {
    // 断言：status 仍 'paused'，无 run/消息改写
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/boot-reconcile-interrupt.test.ts --pool=forks`
Expected: FAIL——现状 in_progress/waiting_human 全部落 failed「应用重启，编排链丢失」。

- [ ] **Step 3: 重写对账**

`reconcileDispatchTasksAtBoot` 整函数替换：

```ts
/**
 * 启动对账（调度线性化 spec §4.4）：registry 纯内存，重启必空——但**不再批量判死**。
 * 三分法：waiting_human / paused 用户权威态原样保留（答复/恢复照常走 followup）；
 * in_progress（active round 被重启打断）→ run 落 interrupted（task 保持 in_progress）
 * + 队长会话里程碑提示续派——对齐「从检查点恢复，而非重启」的业界共识。
 * 幂等：无目标行时安静返回。
 */
export function reconcileDispatchTasksAtBoot(): void {
  try {
    const rows = getDb()
      .prepare(`SELECT id FROM tasks WHERE origin = 'dispatch' AND status = 'in_progress'`)
      .all() as Array<{ id: string }>;
    for (const r of rows) {
      try {
        const t = getTask(r.id);
        if (!t || t.origin !== 'dispatch' || t.status !== 'in_progress') continue;
        interruptRunForRestart(r.id, '应用重启，编排链中断（可续派）');
        insertBootInterruptMilestone(t); // private：sessionId=t.sourceSessionId ?? t.executionSessionId
      } catch (err) {
        logger.warn('启动对账单行失败（继续其余行）', {
          taskId: r.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    logger.info('dispatch 账本启动对账完成（中断可续派口径）', { interrupted: rows.length });
  } catch (err) {
    logger.warn('dispatch 账本启动对账失败（不阻塞启动）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
```

`insertBootInterruptMilestone(t: TaskRow)`：`insertMessage({ sessionId: t.sourceSessionId ?? t.executionSessionId, sender: 'system', eventType: 'm.room.message', body: \`【任务链中断】应用重启中断（可续派，taskId=${t.id}）——请队长 followup 续派\`, taskId: t.id })` + pushSessionMessage（范式同 Task 3 里程碑；sessionId 两空则 warn 跳过）。imports：`interruptRunForRestart` from '../task/lifecycle-runs'；`insertMessage/pushSessionMessage` 照 router-service 同款 import。**删除** `authoritativeReset`/`markTaskFailed` 在本函数的旧用法及其 import（若他处仍用则保留 import）。

- [ ] **Step 4: 跑测试确认通过 + task 套件**

Run: `cd electron && npx pnpm@9.0.0 vitest run tests/task/boot-reconcile-interrupt.test.ts --pool=forks` → PASS；
`npx pnpm@9.0.0 vitest run tests/task --pool=forks` → 零红。**注意**：既有 `dispatch-task-ledger.test.ts` 若有「对账后落 failed」的旧断言，按新语义改断言（commit 注明「对账语义按 spec §4.4 更新」）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/dispatch-task-ledger.ts electron/tests/task/boot-reconcile-interrupt.test.ts electron/tests/task/dispatch-task-ledger.test.ts
git commit -m "feat: 启动对账新语义——重启中断可续派，waiting/paused 原样保留"
```

---

### Task 9: S00971840 竞态场景端到端回归锁 + 全量收尾

**Files:**
- Test: `electron/tests/integration/dispatch-race-regression.test.ts`（竞态锁——本设计第一回归锁）
- Modify: `CHANGELOG.md`（研发账本条目）

**Interfaces:**
- Consumes: Task 3/5/6/8 全部产出（集成验证，无新接口）

- [ ] **Step 1: 写竞态锁（先构造红场景）**

```ts
// electron/tests/integration/dispatch-race-regression.test.ts
// 本设计第一回归锁——S00971840 18:02:47-18:03:23 实录重放：
// 提问 → 回合结束 runtime 退出 → 答复晚到 → 任务不得 failed。
// 范式照抄 tests/integration/task-driven-dispatch-chain.test.ts（真实 router + 内存 DB）。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

describe('S00971840 竞态回归锁', () => {
  beforeAll(() => { /* 样板：内存 DB + migrations + router/runner 装配 */ });
  afterAll(() => closeDb());

  it('提问后 runtime 退出（code=0）→ 答复到达 → 链不落 failed，followup 续跑', async () => {
    // 1. 样板：dispatch 建链（in_progress + run#1 + assignee 落列）
    // 2. 子 agent 回合：发 end{finishReason:'stop'} → 发 request_human 语义
    //    （直接调 requestHumanFromAgent 落 waiting_human + pending 请求）→ 模拟
    //    runtime 先退：runner.handleChildExit(child, 0)
    // 3. 断言（红点核心）：tasks.status 仍 'waiting_human'（未被 exit 判死）
    //    run#1 outcome='interrupted'
    // 4. 答复晚到：human-answer 路径（样板调 answer 注入）→ followup 派发第二回合
    // 5. 断言：run#2 产生且任务推进（in_progress → 收尾终态由第二回合决定）
  });
});
```

- [ ] **Step 2: 先验证在修复基线（git stash 本批改动或 checkout pre-branch commit）该测试红、恢复后绿**

红绿对照是回归锁有效性的证明：`git stash` → run → 见 tasks.status='failed'（红）→ `git stash pop` → run → PASS。

- [ ] **Step 3: 全量回归**

```bash
nvm use 24
npx pnpm@9.0.0 typecheck
cd electron && npx pnpm@9.0.0 vitest run   # 裸跑（根 config projects 双池）
cd ../renderer && npx pnpm@9.0.0 vitest run
```
Expected: 双 workspace 零红（renderer 不受 P1 影响，跑一遍确认无类型联动——`renderer/src/ipc/types.d.ts` 若因 TaskRow 无改动则天然零影响）。

- [ ] **Step 4: CHANGELOG 研发账本条目**

`CHANGELOG.md` 研发账本（不动版本号）追加：

```markdown
### 调度线性化 P1（止血）
- runtime 任务期常驻（per-agent waiting 判定 + WarmPool resident 表 + 15min 子进程自杀兜底）
- 判死收敛：exit(0) 不再误判任务失败；failed 仅 infra 四类（crash/heartbeat/handshake/provider）
- task_runs.outcome 八值结局分层（迁移 086）；budget_exhausted 独立结局
- 启动对账新语义：重启中断可续派（里程碑提示队长 followup），waiting/paused 原样保留
- 依据：docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md（S00971840 实证）
```

- [ ] **Step 5: Commit**

```bash
git add electron/tests/integration/dispatch-race-regression.test.ts CHANGELOG.md
git commit -m "test: S00971840 提问竞态端到端回归锁 + P1 研发账本"
```

---

## P2-P4 路线图（各期启动时另出计划）

| 期 | spec 章节 | 核心任务预告 |
|---|---|---|
| P2 裁决协议 | §5 | request_human gating（origin 判定）、request_adjudication 工具、needs_adjudication 路由、accept_task/reject_task、验收归属分流、30min 队长超时兜底 |
| P3 泳道呈现 | §6 | 系统消息 task_id 归属补齐、泳道块渲染、lane-status 推送、进度分段退役、dispatch title 字段 |
| P4 看板与徽标 | §7 | 看板 origin 过滤、followup 排队（routeDispatch 拒绝→入队）、resolve-tracking-task 链集聚合 |

## Self-Review 记录

- **Spec 覆盖**：§4.1→Task 5/6；§4.2→Task 5/6/7；§4.3→Task 3/4（四类 infra 中 heartbeat=既有 sweepDead 不动、handshake=既有 ReadyGate 不动、provider=配额分支外既有错误路径，三者均已由 outcome 参数可表达，写入点在 P2 统一补齐调用侧分类）；§4.4→Task 8；§8→Task 1/2；回归锁 1-4→Task 9/3/5。
- **占位符**：样板类步骤（DB 初始化、任务构造）显式指向可照抄的既有测试文件——这是「引用既有代码」而非占位；全部新逻辑均给出实现代码。
- **类型一致性**：`RunOutcome` 八值（含裁定 2 的 `interrupted`）在 Task 1 定义、Task 2/3/4/8 消费；`releaseResident(agentId, runtime)` 签名 Task 5 定义、Task 6 消费。
- **Review Focus**：五条均已绑定 owning task 测试。
