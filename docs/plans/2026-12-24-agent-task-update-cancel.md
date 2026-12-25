# agent 修改与取消看板任务（`update_task` / `cancel_task`）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 agent 两个能力工具 `update_task`（指派 / 改字段 / 草稿指派即入队）与 `cancel_task`（取消），校验与界面「编辑任务」共用同一个函数，按任务阶段分档。

**Architecture:** 子进程工具只收参数，经 `task-op` 桥转主进程；主进程侧新文件 `task/update-service.ts`（从 `task:update` 处理函数抽出的共用校验主体）、`task/targets.ts`（从 executor 抽出的指派目标校验）、`agent/tools/agent-task-edit.ts`（agent 入口：白名单、行守卫、分档闸、事务、入队）；状态写入经 `executeMove` → `enqueueTask` 与 `cancelTask` → `markTaskCancelled`。内置助手经迁移 099 带上两个新工具，界面零改动。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS）、better-sqlite3、vitest（经 `electron/scripts/test.mjs` 在 Electron node 模式跑）、Node 24。

**Spec:** `docs/specs/2026-12-24-agent-task-update-cancel-design.md`（执行者须与计划一并阅读；Q-1 已定：排队中全字段可改）。

## Global Constraints

- 中文注释 / 文档；Conventional Commits；特性提交**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（不裸 vitest / 裸 node）；改动的 test 文件手工 `cd electron && npx eslint tests/<file>` 0 error（electron 的 lint 脚本只扫 `src/`）。
- 测试夹具：临时 `AP_USER_DATA_DIR` + `runMigrations()` + `closeDb()`（照 `electron/tests/agent/tools/task-tools.test.ts` 顶部）；绝不写真实用户库。
- 写路径红线：`status` 只经 `executeMove` → `enqueueTask` / `cancelTask` → `markTaskCancelled`；agent 入口不直写 `TaskRow.status`。
- `task-tools.ts` 不静态 import `agent-task-edit`（只动态 `import()`，照 `defaultPorts()` 先例）；`update-service.ts` / `targets.ts` / `agent-task-edit.ts` 都不 import `electron`。
- 界面 `task:update` 处理函数与 executor 的行为**逐字不变**（既有测试一个不改）。
- 不放宽既有测试锁：目录数量锁（64 → 66）按先例更新为新事实。
- 在 worktree 执行（`using-git-worktrees`）；新 worktree 先 `nvm use 24 && npx pnpm@9.0.0 install && cd electron && npx electron-rebuild -f -o better-sqlite3,keytar && cd .. && npx pnpm@9.0.0 build`。
- 每任务一个 commit；提交前跑相关单测。
- 已知环境偶红：`tests/sandbox/win-process-view.test.ts`（深路径断言）与两条计时用例（`runtime-loop-guard-bg-read`、`shell-background`）——与本计划无关，单跑 3 次全过即非回归（见 AGENTS.md 常见陷阱）。

## Review Focus

1. **幻觉指派对象**：不存在的 agent id / 别的空间的 id / 别的空间的会话 → 拒绝、零写入、报错里列出可指派对象（Task 4）。
2. **依赖成环与未完成依赖**：同一笔补丁里改标题 + 加环依赖 → 整笔回滚、零写入；加未完成依赖 + 指派 → 留草稿并带 `note`（Task 5、Task 6）。
3. **跨节点行**：执行位置非本机、在账（`delegationId` 非空）、承接 / 外派（`delegationRole` 非空）、`pending` 状态 → 修改与取消都拒绝（Task 3、Task 7）。
4. **执行者自改任务书**：`in_progress` / `paused` / `waiting_human` / `session_queued` 的任务只能改标题 / 优先级 / 截止时间，描述、指派、依赖都被拒（Task 3）。
5. **界面通道不被改坏**：抽取后 `task:update` 处理函数行为逐字不变（既有测试不改全绿，Task 1）。

---

### Task 1: 抽出 `task/update-service.ts`（界面通道行为逐字不变）

**Files:**
- Create: `electron/src/main/task/update-service.ts`
- Modify: `electron/src/main/task/ipc.handlers.ts`（`task:update` handler、`assertNotDispatchRow`、`assertUpdatedAssignTargetsAvailable`、`isCrossNodeRouting`、`assertBoardGroupValid`）

**Interfaces:**
- Consumes: `logger`、`getTask` / `updateTask`（`storage/tasks/repo`）、`assertAssignTargetsAvailable`（`./reception`）、`validateRecurrenceRule`（`./recurrence-rule`）、`promoteDraftToPending`（`./lifecycle-runs`）、`notifyExecutor`（`./executor`）、`validateTaskRoutingInput`（`../hub/task-routing`）。
- Produces（供 Task 3 起的 agent 入口与既有 handler 共用）:
  ```ts
  // electron/src/main/task/update-service.ts（不 import electron）
  export function assertNotDispatchRow(id: string): void
  export function assertBoardGroupValid(workspaceId: string, groupId: string): void
  /** task:update 的校验主体：assertNotDispatchRow → assertUpdatedAssignTargetsAvailable → 受保护字段剥离与 warn → 循环规则校验（值变才校验，带 undefined 键视同未携带并删除）→ routing 分支（含草稿→pending 提级、提前 return）→ updateTask → notifyExecutor。 */
  export function applyTaskUpdate(id: string, patch: Parameters<typeof updateTask>[1] | undefined): void
  ```
  私有函数 `assertUpdatedAssignTargetsAvailable`、`isCrossNodeRouting` 随迁。

- [ ] **Step 1: 跑基线**（先在 worktree 确认现有测试绿）

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts tests/task/reception.test.ts tests/task/move.test.ts tests/task/move-v2.test.ts`
Expected: 全绿

- [ ] **Step 2: 搬运**。把 `ipc.handlers.ts` 里 `task:update` handler（含 `assertNotDispatchRow`、`assertUpdatedAssignTargetsAvailable`、`isCrossNodeRouting`、`assertBoardGroupValid` 的定义与注释）原样搬进 `update-service.ts`；handler 主体（原 `:636`–`:761` 的 `assertNotDispatchRow(id)` 起至 `notifyExecutor()`）成为 `applyTaskUpdate` 的函数体。

- [ ] **Step 3: `ipc.handlers.ts` 改引用**：
  - 顶部 `import { applyTaskUpdate, assertNotDispatchRow, assertBoardGroupValid } from './update-service';`
  - 保留 `export { assertBoardGroupValid } from './update-service';`（`hub/dispatch-ports.ts:9` 从本文件导入它，不动 dispatch-ports）。
  - `task:update` handler 变成：
    ```ts
    ipcMain.handle('task:update', async (_evt, id: string, patch: Parameters<typeof updateTask>[1]): Promise<void> => {
      applyTaskUpdate(id, patch);
    });
    ```
  - 删掉本文件里不再使用的 import（`validateTaskRoutingInput` 若仅 `createTaskFromForm` 用则保留，以 typecheck / lint 为准）。

- [ ] **Step 4: 验证**

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts tests/task/reception.test.ts tests/task/move.test.ts tests/task/move-v2.test.ts tests/task/continue-ipc.test.ts tests/task/move-ipc.test.ts` 与 `npx pnpm@9.0.0 typecheck`
Expected: 全绿、0 error；**既有测试文件一个不改**。

- [ ] **Step 5: Commit** — `refactor: 抽出 task/update-service，task:update 校验主体与 agent 入口共用`

---

### Task 2: 抽出 `task/targets.ts`（executor 的指派目标校验 + 会话归属）

**Files:**
- Create: `electron/src/main/task/targets.ts`
- Modify: `electron/src/main/task/executor.ts`（删私有 `validateTarget`，改调 `taskTargetError`）
- Test: `electron/tests/task/targets.test.ts`

**Interfaces:**
- Consumes: `getDb`、`teamExists`（`../agent/team`）、`getSession`（`../storage/sessions/repo`，`SessionRow.workspaceId: string`）。
- Produces:
  ```ts
  // electron/src/main/task/targets.ts（不 import electron）
  export type TaskTargetColumns = Pick<TaskRow, 'assigneeAgentId' | 'targetTeamId' | 'targetSessionId' | 'workspaceId'>;
  /** 指派目标校验：返回错误文案（null = 通过）。文案与原 executor.validateTarget 逐字相同，仅新增会话归属一条。 */
  export function taskTargetError(task: TaskTargetColumns): string | null
  ```
  判据与原 `executor.ts:294-316` 相同（按序）：assignee 须是 `workspace_agent_members` 里该 workspace 的成员 → `指派 agent 已不在工作空间: …`；`targetTeamId && !teamExists` → `目标团队已解散: …`；`targetSessionId`：`getSession` 为空 → `目标会话不存在: …`，**新增** `s.workspaceId !== task.workspaceId` → `目标会话不属于本工作空间: …`；三目标全空 → `任务无委派目标，无法自动执行`；否则 `null`。（`id.slice(0, 12)` 截断照旧。）

- [ ] **Step 1: 写失败测试** `electron/tests/task/targets.test.ts`（夹具照既有 db 测试：临时 `AP_USER_DATA_DIR` + `runMigrations()`；直插 `workspace_agent_members` 行 / 调用 teams、sessions repo 建团队与会话）

```ts
describe('taskTargetError（executor 与 agent 入口共用）', () => {
  it('本空间成员 / 存在的团队 / 本空间会话 → null');
  it('agent 不在本空间 → 文案以「指派 agent 已不在工作空间: 」开头');
  it('团队不存在 → 文案以「目标团队已解散: 」开头');
  it('会话不存在 → 文案以「目标会话不存在: 」开头');
  it('会话在别的空间 → 文案以「目标会话不属于本工作空间: 」开头（新增判据）');
  it('三目标全空 → 「任务无委派目标，无法自动执行」');
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/task/targets.test.ts` → FAIL（模块不存在）

- [ ] **Step 3: 实现 `targets.ts`；`executor.ts` 删 `validateTarget` 并改调 `taskTargetError(task)`**（`launch` 里 `const invalid = taskTargetError(task);`）。`executor.ts` 里只为 `validateTarget` 存在的 import（如 `teamExists`）随之清理。

- [ ] **Step 4: 验证** — `cd electron && node scripts/test.mjs tests/task/targets.test.ts tests/task/executor.test.ts`（若 executor 测试文件名不同，按 `ls electron/tests/task | grep -i executor` 取）→ 全绿

- [ ] **Step 5: Commit** — `refactor: 抽出 task/targets 的 taskTargetError（executor 与 agent 入口共用，补会话归属）`

---

### Task 3: `agentUpdateTask` 的守卫、白名单、分档闸与基础字段

**Files:**
- Create: `electron/src/main/agent/tools/agent-task-edit.ts`
- Test: `electron/tests/agent/tools/agent-task-edit.test.ts`

**Interfaces:**
- Consumes: `getTask` / `updateTask`（`../../storage/tasks/repo`）、`getDb`（`../../storage/db`）、`applyTaskUpdate` / `assertNotDispatchRow`（`../../task/update-service`）、`isTerminal`（`../../storage/tasks/state-machine`）。
- Produces（后续任务沿用）:
  ```ts
  export interface AgentUpdateTaskInput {
    taskId: string;
    workspaceId: string;
    roomId?: string;
    queue?: boolean;                 // undefined = 未传；true / false = 显式
    patch: Record<string, unknown>;  // LLM 原始补丁（不含 taskId / queue），由本函数做白名单与类型归一
  }
  export interface AgentTaskUpdateResult {
    id: string; title: string; status: string;
    assigneeAgentId: string | null; targetTeamId: string | null; targetSessionId: string | null;
    priority: number; scheduledAt: number | null; deadlineAt: number | null;
    recurrenceRule: string | null; groupId: string | null;
    queued: boolean; note?: string; schedule?: unknown;
  }
  export function agentUpdateTask(input: AgentUpdateTaskInput): Promise<AgentTaskUpdateResult>
  ```
- 校验次序（全部纯读、先于任何写）：
  1. `getTask(taskId)` 为空 → 抛 `任务 ${taskId} 不存在——先用 list_tasks 查真实 ID`。
  2. `task.workspaceId !== workspaceId` → 抛 `该任务不属于当前工作空间，不能修改`。
  3. 行类守卫：`assertNotDispatchRow(taskId)`；`task.archivedAt !== null` → 抛 `任务已归档，请先在看板恢复`；跨节点 / 待派发 → 抛 `跨节点任务不支持修改，请到看板处理`（判据 `task.routing.mode !== 'local' || task.delegationId !== null || task.delegationRole !== null || task.status === 'pending'`，Task 3 先落 `pending` 以外判据的骨架、Task 4 前补齐也成——本任务直接写全）。
  4. 白名单：可改键 `title / description / priority / deadlineAt / scheduledAt / recurrenceRule / groupId / dependsOn / parentTaskId / assigneeAgentId / targetTeamId / targetSessionId`。三个带原因的拒绝：`status` → `状态不能直接改：给草稿指派对象即入队，撤回请用 cancel_task`；`acceptancePolicy` 或 `autoAccept` → `验收方式创建后不可改`；`routing` → `执行位置不可改`。其余未列出的键 → `不支持修改字段：<k1>、<k2>`。
  5. 分档闸（按 `task.status`，按键判、不看值）：
     - `draft` → 全键可改；
     - `assigned` → 全键可改（**Q-1：保持宽**）；
     - `session_queued` / `in_progress` / `waiting_human` / `paused` → 只许 `title` / `priority` / `deadlineAt`；携带其余键 → 抛 `任务已开工（${status}），只能改标题、优先级、截止时间；${keys} 改不了。补充要求请在会话里直接说（插话）；要换人先取消再新建`；
     - `submitted` → 抛 `任务待验收，修改由用户在看板上处理`；
     - `completed` / `failed` / `cancelled` → 抛 `任务已结束（${status}），不能再修改`。
  6. 类型 / 取值：`title` 非字符串或 trim 为空 → `标题不能为空`；`description` 非字符串 → 拒；`priority` 非整数 → `priority 必须是整数`（**不设上下限**，界面「高」是 10）；`deadlineAt` / `scheduledAt` 须为 `null` 或有限数字；本任务只交付基础字段（`title / description / priority / deadlineAt / scheduledAt / recurrenceRule`）落库：组装 `fieldPatch`（只带出现过的键；`scheduledAt: null` 之类原样）→ `applyTaskUpdate(taskId, fieldPatch)`（循环规则的校验与归一由它做，值变才校验）。`groupId` / 三个指派键 / `dependsOn` / `parentTaskId` 已在白名单里但本任务不处理：出现即 `throw new Error('该字段尚未接入')`，Task 4 / Task 5 替换为正式实现。
  7. 读回 `getTask(taskId)!` 组装 `AgentTaskUpdateResult`（`queued: false`；`recurrenceRule` 非空时 `schedule: scheduleEcho(final.recurrenceRule, final.scheduledAt)`，`scheduleEcho` 从 `./task-tools` 导入——Task 6 才接 `scheduleEcho`，本任务只回字段）。

- [ ] **Step 1: 写失败测试**（新文件 `electron/tests/agent/tools/agent-task-edit.test.ts`；夹具照 `tests/agent/tools/task-tools.test.ts`：临时 `AP_USER_DATA_DIR`、`runMigrations()`、`closeDb()`，种 ws + 成员 + 一个分组 + 任务）

```ts
describe('agentUpdateTask：守卫与白名单', () => {
  it('任务不存在 → 抛「任务 T-999 不存在——先用 list_tasks 查真实 ID」');
  it('任务属于别的工作空间 → 抛「该任务不属于当前工作空间，不能修改」');
  it('派发链簿记行（origin=dispatch）→ 沿用 assertNotDispatchRow 的文案，零写入');
  it('已归档任务 → 抛「任务已归档，请先在看板恢复」');
  it('跨节点行（routing 非本机 / delegationId 非空 / delegationRole 非空 / status=pending）→ 抛「跨节点任务不支持修改，请到看板处理」');
  it('status / acceptancePolicy / autoAccept / routing / 未知键 → 各自人话拒绝，整笔零写入');
});
describe('agentUpdateTask：分档闸（Q-1：排队中全字段可改）', () => {
  it('draft / assigned：六个基础字段都能改');
  it('in_progress：改 title / priority / deadlineAt 成功；改 description → 拒且文案含「只能改标题、优先级、截止时间」与出路（插话 / 先取消）');
  it('session_queued / waiting_human / paused：同 in_progress（各一条）');
  it('submitted：任何键都拒「任务待验收，修改由用户在看板上处理」');
  it('completed / failed / cancelled：任何键都拒「任务已结束（…），不能再修改」');
});
describe('agentUpdateTask：基础字段', () => {
  it('改 title / description / priority(10 也通过) / deadlineAt(null 清空) / scheduledAt → 行上生效、返回体字段一致');
  it('title 空白 → 「标题不能为空」；priority 非整数 → 拒；整笔零写入');
  it('recurrenceRule 非法 → 拒「循环规则无效：…」零写入；合法裸 cron 归一成 cron: 串入库');
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/agent/tools/agent-task-edit.test.ts` → FAIL
- [ ] **Step 3: 实现 `agent-task-edit.ts` 的 `agentUpdateTask`（上述 1–6）**
- [ ] **Step 4: 验证** — 同上命令 → PASS；`npx pnpm@9.0.0 typecheck`
- [ ] **Step 5: Commit** — `feat: agentUpdateTask 的守卫、白名单、分档闸与基础字段修改`

---

### Task 4: `agentUpdateTask` 的指派对象（替换语义、存在与归属、清空拒绝、候选清单）

**Files:**
- Modify: `electron/src/main/agent/tools/agent-task-edit.ts`
- Test: `electron/tests/agent/tools/agent-task-edit.test.ts`

**Interfaces:**
- Consumes: `taskTargetError`（`../../task/targets`）、`assertAssignTargetsAvailable`（`../../task/reception`）、`listDelegationTargets`（`./task-tools`）。
- 行为：
  - **替换语义**：补丁里出现三个指派键任一（`assigneeAgentId` / `targetTeamId` / `targetSessionId`）→ 本次三列以传入为准：`next = { assigneeAgentId: norm(p), targetTeamId: norm(p), targetSessionId: norm(p) }`；`norm(v)`：`null` 或 `''` → `null`；非空字符串 → 原样；其它类型 → 抛 `指派对象必须是字符串或 null`。没传的两个置 null。三键都没传 → 不动指派列。
  - **清空拒绝（D6）**：`task.status !== 'draft'` 且替换后三列全 null → 抛 `排队的任务不能取消指派；要撤回请取消任务`（`assigned` 与已开工档都适用；已开工档的指派键本来就被分档闸拒）。
  - **存在与归属（D11）**：替换后任一非 null → `const err = taskTargetError({ ...next, workspaceId: task.workspaceId })`；有错 → 抛 `err + '\n可指派的对象（agent / 团队 / 会话）：' + formatTargets(listDelegationTargets(task.workspaceId, input.roomId ?? ''))`，其中 `formatTargets` 把 agents 写 `名称（instanceId）`、teams 写 `名称（teamId）`、sessions 写 `title（id）`，各条 `；` 连接（列表为空写「（无）」）。
  - **可用性**：交给 `applyTaskUpdate` 里的 `assertUpdatedAssignTargetsAvailable`（只校验变化的列）——把替换后的三列原样放进 `fieldPatch` 交给 `applyTaskUpdate`（`assigneeAgentId` / `targetTeamId` / `targetSessionId` 三键）。
  - 写入：`fieldPatch` 含三个指派键（替换后的值）→ `applyTaskUpdate`。

- [ ] **Step 1: 写失败测试**（追加 describe `agentUpdateTask：指派对象`）

```ts
it('草稿指派 agent → 三列只有 assigneeAgentId，其余清空（替换语义）');
it('已有 targetTeamId 的任务改派 agent → 团队列被清空');
it('传 assigneeAgentId: null 清空草稿的指派 → 三列全 null、仍为 draft');
it('assigned 任务清空指派 → 拒「排队的任务不能取消指派；要撤回请取消任务」，零写入');
it('不存在的 assigneeAgentId → 拒，文案含「指派 agent 已不在工作空间」与「可指派的对象」及一个真实候选');
it('别的空间的成员 id / 别的空间的 targetSessionId → 拒（候选清单不含它们）');
it('目标会话不存在 → 拒「目标会话不存在」');
it('停用插件所属的智能体（沿用 reception 夹具做法）→ 拒「指派的智能体「…」所属插件在本工作空间已停用」');
it('原样回传不变的指派对象（与现值相同）不触发可用性校验（存量已停用成员的任务可保存其它字段）');
it('空串指派键按 null 归一');
```

- [ ] **Step 2: 跑测试** → FAIL
- [ ] **Step 3: 实现**（上面行为；`applyTaskUpdate` 接线）
- [ ] **Step 4: 验证** — 该测试文件 PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: update_task 指派对象替换语义、存在与归属校验、候选清单`

---

### Task 5: 分组、父子与依赖（同一事务，整笔不落）

**Files:**
- Modify: `electron/src/main/agent/tools/agent-task-edit.ts`
- Test: `electron/tests/agent/tools/agent-task-edit.test.ts`

**Interfaces:**
- Consumes: `assertBoardGroupValid`（`../../task/update-service`）、`setTaskRelations`（`../../task/relations`）、`getDb`（better-sqlite3 `db.transaction`）。
- 行为：
  - `groupId`：`null` 或非空字符串；非 null 先 `assertBoardGroupValid(task.workspaceId, groupId)`（纯读，先于写）；**不放进 `applyTaskUpdate` 的补丁**（它会把 `groupId` 当受保护字段剥离），在事务里直接 `updateTask(taskId, { groupId })`。
  - `dependsOn`：必须是字符串数组（异形抛 `dependsOn 必须是字符串数组`）；`parentTaskId`：`null` 或非空字符串。
  - **一个事务**：`getDb().transaction(() => { if (Object.keys(fieldPatch).length) applyTaskUpdate(taskId, fieldPatch); if (groupIdTouched) updateTask(taskId, { groupId }); if (relationsTouched) setTaskRelations({ taskId, ...(dependsOnTouched ? { dependsOn } : {}), ...(parentTouched ? { parentTaskId } : {}) }); })()`。`setTaskRelations` 抛的环 / 不存在错误原样上抛，事务回滚 → 整笔零写入。

- [ ] **Step 1: 写失败测试**（追加 describe `agentUpdateTask：分组与关系`）

```ts
it('改 groupId 为合法组 → 生效；不存在 / 别的空间 / 已归档组 → 拒、零写入');
it('dependsOn 全量替换 → 生效；依赖不存在 → 拒「依赖任务 T-999 不存在」');
it('同笔补丁「改标题 + 加一条成环的依赖」→ 抛「存在依赖环：…」且标题也没被改（回滚）');
it('同笔补丁「改标题 + 自依赖」→ 拒「任务不能依赖自身」且标题未改');
it('parentTaskId 设为存在任务 → 生效；设为自身 → 拒');
```

- [ ] **Step 2: 跑测试** → FAIL
- [ ] **Step 3: 实现**（事务 + 前置校验）
- [ ] **Step 4: 验证** — 该测试文件 PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: update_task 分组与关系写入（同一事务，失败整笔回滚）`

---

### Task 6: 入队（三种触发、依赖未完成留草稿带 note）与返回体

**Files:**
- Modify: `electron/src/main/agent/tools/agent-task-edit.ts`
- Test: `electron/tests/agent/tools/agent-task-edit.test.ts`

**Interfaces:**
- Consumes: `executeMove`（`../../task/move`，`MoveTarget = { column: BoardColumnKey, groupId: string | null }`）、`scheduleEcho`（`./task-tools`）。
- 行为（设计 §6 第 7 步）：
  - `hasAssignKey` = 补丁里出现过三个指派键任一；`hasTarget` = 替换后三列任一非 null。
  - 触发入队 ⇔ `task.status === 'draft' && hasTarget && input.queue !== false && (hasAssignKey || input.queue === true)`。
  - 触发时：读回 `after = getTask(taskId)!`；`after.blocked` → 不入队，`queued = false`，`note = \`依赖未完成（${after.blockedBy?.join('、') ?? ''}），任务仍在草稿；依赖完成后需再次调用或到看板入队\``；否则 `await executeMove(taskId, { column: 'assigned', groupId: after.groupId })` → `queued = true`（`executeMove` 自带首跑对齐与 `enqueueTask`，返回后不再读旧值）。
  - 不触发时 `queued = false`、无 `note`；对非草稿任务 `queue` 无意义（忽略）。
  - 返回体：读回 `final = getTask(taskId)!`，字段取 `final` 的十一个字段 + `queued` + `note?` + `schedule?`（`final.recurrenceRule` 非空时 `scheduleEcho(final.recurrenceRule, final.scheduledAt)`）。

- [ ] **Step 1: 写失败测试**（追加 describe `agentUpdateTask：入队`）

```ts
it('草稿 + 指派键 → status=assigned、queued=true');
it('草稿 + 只改 title（无指派键、不带 queue）→ 仍有指派的草稿也不被放出去：status=draft、queued=false');
it('草稿（已有指派）+ queue:true 只改 title → 入队（status=assigned）');
it('草稿 + 指派键 + queue:false → 仍为 draft、queued=false');
it('草稿带 cron 规则（scheduledAt 为空）+ 指派 → 入队且 scheduledAt 对齐到下一个时间点（同 executeMove）');
it('草稿带未完成依赖 + 指派 → 留在 draft、queued=false、note 含「依赖未完成」与依赖 id');
it('assigned 任务改派 → 仍为 assigned、queued=false（不重复入队）');
it('返回体带 schedule 回显（规则非空时），不带时为 undefined');
```

- [ ] **Step 2: 跑测试** → FAIL
- [ ] **Step 3: 实现**
- [ ] **Step 4: 验证** — 该测试文件 PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: update_task 指派即入队与依赖未完成留草稿提示`

---

### Task 7: `agentCancelTask`

**Files:**
- Modify: `electron/src/main/agent/tools/agent-task-edit.ts`
- Test: `electron/tests/agent/tools/agent-task-edit.test.ts`

**Interfaces:**
- Consumes: `cancelTask`（`../../task/lifecycle`，`async`）、`assertNotDispatchRow`、`isTerminal`。
- Produces:
  ```ts
  export interface AgentCancelTaskInput { taskId: string; workspaceId: string; roomId?: string }
  export function agentCancelTask(input: AgentCancelTaskInput): Promise<{ id: string; status: 'cancelled' }>
  ```
- 次序：存在（同 Task 3 文案）→ 工作空间（同 Task 3）→ `assertNotDispatchRow` → 跨节点 / `pending`（`跨节点任务不支持取消，请到看板处理`）→ `submitted` 拒 `任务待验收，不能由 agent 取消——请用户在看板通过或打回` → 终态拒 `任务已结束（${status}），不能取消` → `await cancelTask(taskId)` → 返回 `{ id: taskId, status: 'cancelled' }`。

- [ ] **Step 1: 写失败测试**（追加 describe `agentCancelTask`）

```ts
it('draft / assigned 取消 → status=cancelled');
it('in_progress 取消 → status=cancelled（走 cancelTask）');
it('submitted 拒「待验收」；completed / failed / cancelled 拒「已结束」');
it('派发链簿记行 / 跨节点行 / pending 拒；别的空间拒；不存在拒');
```

- [ ] **Step 2: 跑测试** → FAIL
- [ ] **Step 3: 实现**
- [ ] **Step 4: 验证** — 该测试文件 PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: cancel_task（agent 取消任务入口与分档）`

---

### Task 8: `task-op` 桥两端（`update_task` / `cancel_task`）

**Files:**
- Modify: `electron/src/main/agent/tools/task-ipc-bridge.ts`（`sendTaskOp` 的 `op` 并集、两个请求函数、类型）
- Modify: `electron/src/main/agent/agent-runner.ts`（`routeTaskOpToChild` 两个分支）
- Test: `electron/tests/agent/tools/task-ipc-bridge.test.ts`

**Interfaces:**
- Produces（桥）:
  ```ts
  import type { AgentCancelTaskInput, AgentTaskUpdateResult, AgentUpdateTaskInput } from './agent-task-edit';
  export type TaskUpdateOpInput = AgentUpdateTaskInput;
  export type TaskCancelOpInput = AgentCancelTaskInput;
  export function requestUpdateTask(input: TaskUpdateOpInput): Promise<AgentTaskUpdateResult>
  export function requestCancelTask(input: TaskCancelOpInput): Promise<{ id: string; status: 'cancelled' }>
  ```
  线协议：`{ type: 'task-op', requestId, op: 'update_task' | 'cancel_task', input }`；应答同现有 `task-op:result`。
- `agent-runner.ts` 的 `routeTaskOpToChild`：`else if (m.op === 'update_task' || m.op === 'cancel_task')` → `const mod = await import('./tools/agent-task-edit')` → 对应调用（`m.op === 'update_task'` 调 `mod.agentUpdateTask(m.input as never)`，否则 `mod.agentCancelTask(m.input as never)`）；`Promise` 由既有 `await` 处理（`await mod.agentUpdateTask(...)` 来承接 await）。

- [ ] **Step 1: 写失败测试**（追加到 `task-ipc-bridge.test.ts`，照文件内 `stubProcessSend` 模式）

```ts
it('update_task 往返：请求 type=task-op / op=update_task / 带 input → 应答 payload 原样 resolve');
it('cancel_task 失败透传：ok:false error 文本成 Error');
```

- [ ] **Step 2: 跑测试** → FAIL
- [ ] **Step 3: 实现桥与 `routeTaskOpToChild` 分支**
- [ ] **Step 4: 验证** — `cd electron && node scripts/test.mjs tests/agent/tools/task-ipc-bridge.test.ts` PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: task-op 桥增 update_task / cancel_task 两操作`

---

### Task 9: 注册两个工具（定义、目录元数据、执行分支、未挂靠警示、`create_task` 描述）+ 目录数量锁

**Files:**
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`getDefs()`、`TASK_CATALOG_META`、`handles()`、`execute()`、`create_task` 描述）
- Test: `electron/tests/agent/tools/task-tools-edit.test.ts`（新）、`electron/tests/agent/tools-catalog.test.ts`（64 → 66）

**Interfaces:**
- `execute` 两个分支（照 `create_task` 的 `parseStringArg` 风格；非 fork 环境照 `defaultPorts()` 动态 import）：
  ```ts
  case 'update_task': {
    const taskId = parseStringArg(args.taskId, 'taskId');
    if (args.queue !== undefined && typeof args.queue !== 'boolean') throw new Error('queue 必须是布尔值');
    const { taskId: _t, queue: _q, ...patch } = args;
    const input = { taskId, workspaceId: ctx.workspaceId, roomId: ctx.roomId,
      ...(typeof args.queue === 'boolean' ? { queue: args.queue } : {}), patch };
    const result = inRuntimeChild()
      ? await requestUpdateTask(input)
      : await (await import('./agent-task-edit')).agentUpdateTask(input);
    return JSON.stringify(hasPendingUserTodos(ctx.streamSessionId) ? { ...result, warning: SIDEEFFECT_UNLINKED_WARNING } : result);
  }
  case 'cancel_task': {
    const taskId = parseStringArg(args.taskId, 'taskId');
    const input = { taskId, workspaceId: ctx.workspaceId, roomId: ctx.roomId };
    const result = inRuntimeChild()
      ? await requestCancelTask(input)
      : await (await import('./agent-task-edit')).agentCancelTask(input);
    return JSON.stringify(hasPendingUserTodos(ctx.streamSessionId) ? { ...result, warning: SIDEEFFECT_UNLINKED_WARNING } : result);
  }
  ```
- `TASK_CATALOG_META` 增（`tier` 缺省即 capability）：
  ```ts
  update_task: { displayName: '修改任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  cancel_task: { displayName: '取消任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' },
  ```
- `getDefs()`：两个定义插在 `create_task` 定义之后（顺序进目录、进 099 冻结名单）。描述必须含：何时用（用户让把已有任务指派给谁 / 改内容 / 取消）、**「不要用 create_task 重复创建」**、`queue` 三种写法（缺省只在带指派键时入队 / `true` / `false`）、分档摘要（未开工全改、已开工只能改标题·优先级·截止时间、待验收与已结束不能改）、验收方式与执行位置改不了、换人=先取消再新建；`cancel_task` 写明在跑会中断执行、`submitted` 不能取消。`create_task` 描述末尾补一句：「已有任务要改指派对象或内容（或要取消）用 update_task / cancel_task，不要用 create_task 重复创建。」

- [ ] **Step 1: 写失败测试**：新文件 `task-tools-edit.test.ts`（夹具照 `task-tools.test.ts`：临时库 + `ToolContext` 构造）

```ts
it('handles / getCatalog：两个工具在列，displayName 修改任务 / 取消任务，tier=capability，defaultOn=false');
it('execute update_task（非 fork 走本地入口）：改 title 生效；无挂靠时返回带 warning=SIDEEFFECT_UNLINKED_WARNING，有挂靠时无 warning');
it('execute update_task：queue 非布尔 → 抛「queue 必须是布尔值」');
it('execute cancel_task：取消成功返回 { id, status } 且同样附未挂靠警示');
```
以及 `tools-catalog.test.ts`：两处 `toHaveLength(64)` → `toHaveLength(66)`，并加 `ALL_BUILTIN_TOOLS` 含 `update_task`、`cancel_task` 的断言。

- [ ] **Step 2: 跑测试** → FAIL（catalog 数量锁先红）
- [ ] **Step 3: 实现**（定义、meta、handles、execute、import `requestUpdateTask/requestCancelTask` 与 `SIDEEFFECT_UNLINKED_WARNING` 若未导入）
- [ ] **Step 4: 验证** — `cd electron && node scripts/test.mjs tests/agent/tools/task-tools-edit.test.ts tests/agent/tools-catalog.test.ts tests/agent/tools/task-tools.test.ts` PASS + `typecheck`
- [ ] **Step 5: Commit** — `feat: 注册 update_task / cancel_task 两个能力工具`

---

### Task 10: 内置助手预置与迁移 099、`create_agent` 速查表

**Files:**
- Create: `electron/src/main/storage/migrations/099_momo_task_edit_tools.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（注册 `migration099`，照 `migration098` 的条目）
- Modify: `electron/resources/agents/general-assistant.yaml`（`version: 2.7.0`；`defaultTools` 在 `create_task` 后插两个 ref）
- Modify: `electron/tests/storage/{074,077,078,080,083,085,087,migration-090}*.test.ts` 共 8 个（导入从 `098_momo_install_skill_tool` 的 `MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS` 改为 `099_momo_task_edit_tools` 的 `MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS`，`toHaveLength(64)` → `toHaveLength(66)`）——`098` 自己的测试不动
- Create: `electron/tests/storage/099-momo-task-edit-tools.test.ts`（照 `098-momo-install-skill-tool.test.ts`）
- Modify: `electron/resources/skills/create-agent/references/tool-catalog.md`（`create_task` 行后加两行）

**Interfaces:**
- Produces:
  ```ts
  // 099_momo_task_edit_tools.ts
  export const MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS = [ /* 66 项：098 的 64 项 + update_task、cancel_task，插在「任务」段 create_task 之后 */ ] as const;
  export const migration099: Migration; // version: 99，SQL 与 098 同式（整列替换，只命中 source='builtin' AND slug='general-assistant'）
  ```
- 速查表两行：`- update_task：修改已有任务（改派 / 改字段 / 入队）`、`- cancel_task：取消已有任务`。

- [ ] **Step 1: 写实现（迁移 + yaml + 速查表）与测试更新**
- [ ] **Step 2: 跑** — `cd electron && node scripts/test.mjs tests/storage/099-momo-task-edit-tools.test.ts tests/storage/074-momo-all-builtin-tools.test.ts tests/storage/098-momo-install-skill-tool.test.ts tests/agent/builtin-yaml-tier1.test.ts tests/agent/preset-consistency.test.ts tests/skill/preset-consistency.test.ts`（以 `ls electron/tests/agent | grep -i preset` 为准）→ 全绿；若有顺序不一致按测试报错把冻结名单 / `getDefs()` / yaml 三处顺序对齐
- [ ] **Step 3: Commit** — `feat: 内置助手默认工具加 update_task / cancel_task（迁移 099，预置 2.7.0）`

---

### Task 11: 源码读取型锁、文档与全量门禁

**Files:**
- Create: `electron/tests/agent/tools/task-edit-source-lock.test.ts`
- Modify: `AGENTS.md`（「架构关键点」新条目 + 「关键文档」加设计稿 / 计划）、`CHANGELOG.md`（对应小节）

**Interfaces:**
- 锁（`readFileSync` 读源码，照 `runner-lookup-lock.test.ts` 的读源码型锁先例）：
  ```ts
  it('agent-task-edit.ts 不直写 status：源码不含 transitionTaskStatus，也不含 updateTask(…status 的写法');
  it('task-tools.ts 只动态 import agent-task-edit（无 from \'./agent-task-edit\' 的静态 import）');
  it('agent-task-edit.ts / update-service.ts / targets.ts 不 import electron');
  it('renderer/src/lib/tool-companions.ts 的 ROW_COMPANIONS 不含 update_task / cancel_task（D12：不挂多宿主伴随）');
  ```

- [ ] **Step 1: 写锁测试并跑** — `cd electron && node scripts/test.mjs tests/agent/tools/task-edit-source-lock.test.ts` → PASS（若实现里确有违规先改实现）
- [ ] **Step 2: 文档回填**（AGENTS.md 条目写清取舍一句话、桥两端、分档表、Q-1 保持宽、存量自定义智能体要手动勾选、已知限制；CHANGELOG 记研发账本）
- [ ] **Step 3: 全量门禁**（先重建 `electron/dist`，两个 workspace 依次各跑一遍）
  ```bash
  nvm use 24
  npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && npx pnpm@9.0.0 build
  cd electron && npx eslint tests/agent/tools/agent-task-edit.test.ts tests/agent/tools/task-edit-source-lock.test.ts tests/agent/tools/task-tools-edit.test.ts tests/task/targets.test.ts tests/agent/tools/task-ipc-bridge.test.ts tests/storage/099-momo-task-edit-tools.test.ts
  cd electron && node scripts/test.mjs
  cd ../renderer && npx pnpm@9.0.0 vitest run
  ```
  Expected: typecheck / lint 0 error；electron 全量零失败（已知的平台必要条件跳过与偶红见 Global Constraints）；renderer 全绿（本分支不改 renderer 源码）
- [ ] **Step 4: Commit** — `docs: agent 修改与取消看板任务——源码锁、AGENTS 条目与研发账本`

---

## 交接备注

- 计划完成后由负责人走隔离真机验收（设计 §11 的十项）与最终评审；真实模型下「选 update_task 而不是 create_task」需负责人用真实模型确认。
- 扫描面之外本次不动：`renderer/` 源码、`task-companions`、`preload` / `types.d.ts`、hub 跨节点同步。

---

## 执行期核对（2026-12-25）

11 个任务全部完成，逐任务独立评审通过（0 Critical / 0 Important；Task 5 经一轮修复）。代码提交 `b8f81c1b..508c5fdd`（含终审修复波 `508c5fdd`，其后为文档回填）；设计稿附录 C 已回填实施期修订。各任务提交段：T1 `da890ea3..b8f81c1b`、T2 `b8f81c1b..16cad507`、T3 `16cad507..4c2bad67`、T4 `4c2bad67..f99c4ed7`、T5 `f99c4ed7..3b0f83d8`（含修复轮）、T6 `3b0f83d8..a109d5e6`、T7 `a109d5e6..c4a15175`、T8 `c4a15175..b12752e7`、T9 `b12752e7..fd7d9841`、T10 `fd7d9841..c6ab9a3c`、T11 `c6ab9a3c..c63c23ca`。

与计划的出入（均已记入设计稿附录 C）：

- **F1**：`taskTargetError` 新增会话归属判据（并随终审修复波补团队归属判据），executor 对跨空间目标转 `failed`——既有被测行为不变，只新增这一条拒绝。
- `isCrossNodeRouting` 从 `task/update-service.ts` 导出（`createTaskFromForm` 仍用）。
- **T5（R-T5-1）**：事务内次序定为 `setTaskRelations` → `groupId` → `applyTaskUpdate`（关系写失败 / 回滚不通知调度器），关系被触碰且提交成功后事务外补一次 `notifyExecutor`；字段 + 关系同笔成功时通知两次（去抖无害）。`groupId` / `parentTaskId` 空白串也拒（比 brief 略严）。T5 修复轮另补回滚鉴别力锁（关系 + 分组已写后非法循环规则抛错 → 一并回滚）与变异自证。
- **T9-1**：`execute` 里未挂靠警示应为 `!hasPendingUserTodos(ctx.streamSessionId)`（brief 代码片段漏 `!`，按 brief 测试要求与 `create_task` 先例实现）。
- **T10-1**：098 测试的 D/E/F 与末位哨兵改指 099（A–C 断言不动）；另更新 3 个 builtin 版本锁测试与 9 个末位迁移哨兵测试（新事实更新，非放宽）。F2：preset 测试按实际存在的 `builtin-yaml-tier1` / `preset-consistency` 执行。
- **终审修复波（`508c5fdd`）**：D11 团队归属判据（`team.ts` 导出 `getTeamWorkspaceId`；`目标团队不属于本工作空间` 人话拒绝；去掉 assignee 早退）+ 三选一互斥闸（不让 SQLite 触发器文案冒到用户面前）；`queue: true` 无指派对象 → 不入队 + `note`；cancel 路径工作空间拒绝文案改「不能取消」；外层事务改 `.immediate()`（BEGIN IMMEDIATE）；补 W3 消费面锁（`task-tools-context.test.ts` update_task / cancel_task 的 workspaceId 只认 `ToolContext`）、源码锁正锚与任意前缀静态导入扫描；补 targets 跨空间团队、queue 无目标 note、cron 对齐后 `schedule.nextRuns` 断言。
- **门禁（2026-12-25 终审修复波之后在 `508c5fdd` 上；先 `pnpm build`，两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；改动的 4 个测试文件手工 eslint 0/0；electron 824 文件 / 10170 用例（820 文件 / 10149 用例通过，1 失败 = 既有环境问题 `seatbelt-behavior.darwin.test.ts` 打开外部应用探针、本分支零 sandbox 改动，3 文件 / 20 用例平台条件跳过）；renderer 319 文件 / 5347 用例全绿。

原计划文末的「交接备注」仍有效：隔离真机验收、真实模型下的工具选型与 Windows 实机待负责人执行。
