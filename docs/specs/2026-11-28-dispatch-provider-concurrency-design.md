# 2026-11-28 派发按供应商并发上限设计（派发准入闸门 + 限流重试抖动）

> 状态：待评审（设计稿，未实现）
> 前置：`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（派发不等待 / 回执投递队列）。**本设计不改变它的任何语义。**
> 触发事件：会话「验收测试1-5」（2026-11-28 19:54–19:56）
> 文中「用户裁定」= 用户在对话里明确决定的；「控制方裁定」= 设计者替用户做的决定，用户可否决（汇总见附录 C）。
> 状态更新（2026-11-29）：**已实施**（提交 `608ff271` … `b0afba8f`）；整分支评审后的修复波 `608dd6c8` … `a8638a88`（代码与用例；本节的文档回写随修复波的文档提交）；修复波复审之后的补充修复 `4344a865`（三个窄窗口残留——启动失败的轮次 / 句柄守卫、补位复核的句柄身份比较、派发窗口内落定的链按终态投影账本行；就地修订 DPC-R15 / R16 / R17，各条内以「补充修复」标出）。实施期与本文不一致之处以**附录 D**（DPC-R1–DPC-R18）为准，受影响的节内有行内注；正文保持设计评审时的原貌、未删改（§5.3 接口块内新增的四个成员已标注）。

## 0. 一句话

每个供应商一个「并发上限」。主进程在启动子任务之前，按供应商数正在执行的派发；超出的派发**排队**（任务卡显示「排队」和位次），有空位自动开始。`dispatch` 工具照旧立即返回，「派发不等待」不变。因额度用完而自动续跑的派发，启动前也按同一个上限让位。附带把模型请求的重试退避加上随机抖动。

## 1. 背景

### 1.1 事件（落库记录，只读查询 `~/.momo-studio/state.db`）

- 会话「验收测试1-5」是协作会话，队长是 `dev-lead`。19:54:58 队长在一秒内发出 6 个 `dispatch:code-reviewer`（FC 评审 A–F 包，全部派给同一个 code-reviewer）。6 个子任务同时启动，加上队长自己的一路，共 7 路几乎同时向智谱发出首个请求。
- 19:55:33，B 包和队长自己的回合都以 HTTP 429 结束：`{"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}`，界面提示「已自动重试 5 次」。
- 其余 5 个任务在 19:56:24 用户手动结束时被打断。

### 1.2 为什么会这样（代码核实）

1. 派发路径上没有任何并发控制。`RouterService.routeDispatch`（`electron/src/main/agent/router-service.ts`）校验并注册链之后，直接 `await runner.executeTask(task)`。
2. 仓库里现有的「并发上限」只管任务看板。`global_settings.max_concurrent_tasks`（当前值 3）由 `electron/src/main/task/executor.ts` 消费，而 `countInProgress` 与 `peekNextAssigned` 都把 `origin='dispatch'` 的行排除在外——这是有意的隔离（见 executor.ts 文件头）。renderer 对这个设置只读展示，没有编辑入口。
3. 模型请求在各个 agent 自己的 runtime 子进程里发出（`electron/src/main/agent/llm-provider.ts` 的 `fetchWithRetry`），主进程看不到此刻有几路请求在途。
4. 重试是同步的。退避固定为 1/2/4/8/16 秒，没有随机抖动，多路请求在相同时刻一起重试、一起再撞。

### 1.3 用户要什么，为什么

- 每个供应商各有一个并发上限，并且能在界面上改。
- **用户裁定**：上限按供应商算，不做全局共享。理由是系统支持多种供应商，全局共享一个上限会让别的供应商有额度也用不了。

## 2. 目标 / 非目标 / 反目标

### 目标

- **G1** 同一供应商上**同时执行的派发子任务**不超过该供应商的上限；超出的派发排队，先到先开始。
- **G2** 一个供应商的队列不阻塞另一个供应商的派发。
- **G3** 「派发不等待」不变：`dispatch` / `dispatch_followup` 仍立即返回。排队对队长可见（系统提示），对用户可见（任务卡「排队」+ 位次）。
- **G4** 上限在供应商设置里可改；改大之后，排队中的任务立即补位。
- **G5** 模型请求的重试退避带随机抖动，多路同时重试不再同拍。
- **G6** 因额度用完而自动续跑的派发，启动前也按同一个供应商上限让位，不在重置时刻一起启动。

### 非目标

- **N1** 不限制「模型请求数」。队长自己的请求、普通会话、任务看板任务、其他应用用同一个账户，都不计入这个上限（见 §3 方案 2）。
- **N2** 不改任务看板的并发闸门，不把派发行并入看板并发槽。
- **N3** 不新增任务状态、泳道相位或状态色。排队沿用现有的 `assigned` 状态和 `queued` 相位。
- **N4** 跨节点（momo-hub 委派、远端介入）不纳入。远端节点按它自己的供应商设置。
- **N5** 不改 `dispatch` 工具的确认文案（`dispatchAckText`）。
- **N6** 不在界面上新增「某供应商并发 x/y」的汇总行。

### 反目标（做成了也算失败）

- **A1** 正在执行的子任务因为闸门出问题而卡死或被误杀。
- **A2** 排队中的派发被任务看板的 executor 当成看板任务拾起。那会给子 agent 一个没有上下文的空任务头，并与链驱动双跑——executor.ts 文件头记录过这种竞态。
- **A3** 排队中的任务 3 分钟后被「心跳超时判死」。
- **A4** 名额泄漏：链已经结束但名额没还，之后的派发永远排队。

## 3. 方案取舍

| | 方案 1：派发准入闸门 | 方案 2：模型请求信号量 |
|---|---|---|
| 在哪拦 | 主进程收到派发、启动子任务之前 | 每个 agent 进程发模型请求之前，先向主进程要名额 |
| 数的是什么 | 该供应商上正在执行的派发子任务数 | 该供应商上正在进行的模型请求数 |
| 谁被排队 | 超出的派发任务，任务卡显示「排队」 | 请求本身：agent 看起来在跑但不出活，要另造状态；队长自己也要排队 |
| 管不到的 | 队长自己的请求、普通会话、看板任务、别的应用用同一账户 | 基本没有 |
| 出错时 | 排队任务迟迟不开始（看得见、可取消），正在跑的不受影响 | 名额漏还会让所有 agent 一起停摆 |
| 改动面 | 主进程派发链路 + 排队的呈现 | 新增一套跨进程协议，所有模型请求依赖它 |
| 规模 | 中 | 大 |

**用户裁定：走方案 1。** 要点：

- 它拆的是这次的根子——同一秒启动的突发。子 agent 启动后大部分时间在跑工具，并不一直占着请求。
- 它不给系统加新的跨进程约定。本仓库 2.0.0 验收的 8 个 P0 里有 4 个来自跨模块契约漂移，方案 2 正是这类问题的高发区。
- 排队的是任务，看得见、能取消。
- 设置里的数是「同时有几个子 agent 在干活」，对着套餐的承受能力就能定。
- 日后若多个会话同时跑、或看板任务仍经常撞限额，可以在同一个设置项上再加方案 2，不用返工。

另有一个被否决的方向：只改重试。它便宜，但挡不住突发，达不到 G1 / G2，只作为方案 1 的附带项保留（G5）。

**方案 1 的已知弱点**：它不是对供应商的硬上限（N1）。所以 G5 必须一起做，上限也应设得比套餐的真实限额低一两个。

## 4. 现状事实

实现前请按表核对。行号以 2026-11-28 main `77fa3f54` 为准。

| 事实 | 位置 |
|---|---|
| `routeDispatch`：校验 → `dispatchRegistry.register` → `maintainCycleAnchor` → `ledgerInsertDispatch` → `maybePushLaneStatus` → 组装 `TaskConfig` → `await runner.executeTask(task)` | `router-service.ts:1287–1527` |
| 链状态只有 `in_flight` / `done` / `cancelled`；离开 `in_flight` 的出口恰好 5 个：`settle`、`settleUserStop`、`cancel`、`cancelBySession`、`sweepDead` | `agent/dispatch-registry.ts:25, 214, 246, 289, 299, 346` |
| `settle(…, 'needs_input')` 不改 `status`，链仍是 `in_flight`；`sweepDead` 对它豁免 | `dispatch-registry.ts:223–227, 354` |
| 心跳判死阈值：3 分钟无信号 | `dispatch-registry.ts:82` |
| `ledgerInsertDispatch`：新链直插 `in_progress` + `startRun`；followup 复用链走 `authoritativeReset` + `startRun` | `agent/dispatch-task-ledger.ts:70–156` |
| 任务状态机 11 态；`assigned → in_progress / session_queued / failed / cancelled` | `storage/tasks/state-machine.ts:6, 64–65` |
| `rejectTask` 把派发行置回 `assigned`，等队长 followup | `task/lifecycle-runs.ts:699` |
| `startRun` 内部经 `ensureRunBookkeeping` 把任务投影为 `in_progress` | `task/lifecycle-runs.ts:291–299, 312–358` |
| `markTaskCancelled` / `markTaskFailed` 对「没有活动 run 的排队行」直接投影终态 | `task/lifecycle-runs.ts:907–950` |
| executor 的拾取谓词：`status IN ('assigned','session_queued') AND (origin <> 'dispatch' OR routing_json LIKE '%"quotaRetryCount"%')`；每 30 秒兜底扫描 | `task/executor.ts:214–242`（谓词在 223 行） |
| 配额续跑用 `routing_json` 里的 `quotaRetryCount` 键作标记；「瞬时限流」（1302 这种）不算配额 | `task/quota-resume.ts:57, 91–94` |
| 写路径回归锁：`electron/src` 内禁止 `updateTask({status…})` 直调和 `transitionTaskStatus(` 直调，白名单外 | `electron/tests/task/write-path-consolidation.test.ts` |
| 泳道相位主进程侧推导：`assigned` / `session_queued` → `queued` | `router-service.ts:2067–2095` |
| `LanePhase` 已含 `'queued'`；`assigned` / `session_queued` 的文案都是「排队中」；看板「排队中」列含这两个状态 | `renderer/src/ipc/types.d.ts:2054`、`renderer/src/lib/task-status.ts:15–16, 144–157`、`renderer/src/ipc/board-columns.ts:42` |
| 子 agent 条目的 `queued` 相位已有视觉：时钟图标 + 「排队」 | `renderer/src/lib/sub-agent-entry.ts:131` |
| `lane.store` 按 `phase / toolCalls / fileChanges` 三值去重 | `renderer/src/stores/lane.store.ts:20–36` |
| 重试：`MAX_LLM_RETRIES = 5`，`RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000]`，`RETRYABLE_STATUS = {429, 500, 502, 503}`，Retry-After 封顶 60 秒 | `agent/llm-provider.ts:147–153, 274–283` |
| 重试测试用假时钟断言精确的 1000ms / 35s | `electron/tests/agent/llm-provider-retry.test.ts` |
| agent 的供应商 = `agent_definitions.model_provider_id`，没有回退；为空的 agent 启动即报错 | `agent/start-chain.ts:44–45` |
| 供应商 CRUD 与类型：`ModelProviderRow`、`ModelProvider`、`createProvider`、`updateProvider`（显式列清单） | `agent/provider-crud.ts:22–50, 144–215` |
| renderer 里有一份手写的 `ModelProvider`，与主进程那份靠人工同步 | `renderer/src/ipc/types.d.ts:1086–1100` |
| `provider:create` / `provider:update` 直接透传 CRUD 入参 | `agent/provider-ipc.ts:85–91` |
| `max_rpm` / `max_tpm` 两列存在于库里，但 CRUD 和界面都没露出，只有 `populateProviderBuckets` 读 | `agent/runtime-registry.ts:212` |
| 最新的迁移是独立模块 `087_momo_acceptance_tools.ts`；单 nullable 列的写法见 `036_v2_11_message_context.ts` | `electron/src/main/storage/migrations/` |
| 通知队长用普通 `steer`，无活跃流时返回 false（重复派发拒绝提示就是这么做的） | `agent/agent-runner.ts:1208`、`router-service.ts:1430–1436` |
| hub 快照里的 `providerRefs` 只取 platform 与 defaultModel | `hub/snapshot-builder.ts:26` |
| 看板对派发行只读：详情面板隐藏启动 / 暂停 / 恢复 / 取消；看板写通道对派发行一律拒绝 | `renderer/src/components/task-board/TaskDetailPanel.tsx:337`、`task/ipc.handlers.ts:82–87` |
| 取消单条链的入口：在途面板的停止按钮 → `dispatch:cancelChain` → `RouterService.cancelChain` | `renderer/src/components/im/InFlightPanel.tsx:163`、`router-service.ts:1942–1963` |
| `stopAll` 的步骤顺序：② `cancelBySession` 逐链取消 → ③ 中止流 | `router-service.ts:1845–1927` |
| 子 agent 运行时被停止时：`settleChainsOnAgentStop` 落定链、推 lane-status、投回执，不写账本；账本由 `pauseRunningTasksForAgent` 处理，而它只暂停 `in_progress` 的行 | `router-service.ts:2579–2623`、`agent/runtime-registry.ts:348–368` |
| lane-status 节流：同相位 5 秒窗，相位翻转即时 | `router-service.ts:2119–2126` |
| 配额续跑：链先在 `applyRegistryReply` 落定，账本行经 `resetForQuotaRetry` 复位为 `assigned` + `scheduled_at` + `quotaRetryCount`；到点由 executor → `startTask`（trigger `quota_retry`）→ `resumeTask` 直接续跑，不经 `routeDispatch` **〔已退役 2026-11-30：配额自动续跑随产品裁定 A 下线——LLM 失败 / 配额上限一律「失败并停止」，`resetForQuotaRetry` 已删除，本行仅存历史〕** | `router-service.ts:2017`、`task/lifecycle-runs.ts:985`、`task/starter.ts:159–162`、`task/runtime-init.ts:44` |
| 「瞬时限流」的 1302 文案不含配额措辞，不进配额续跑 | `task/quota-resume.ts:39, 57` |

## 5. 设计

### 5.1 术语与不变量

- **名额**：某供应商上一个「正在执行的派发轮」的占用。
- **在跑**：已通过闸门并启动的派发轮，持有一个名额。
- **排队**：已注册到链表、尚未启动的派发轮，不占名额。

不变量（每条都要有测试锁住）：

- **I1** 任意时刻，同一供应商上**有效在跑**的派发轮数 ≤ 该供应商上限（口径见 5.12）。上限为 0 或供应商无法解析时不限。
- **I2** 一条链在 `in_flight` 期间至多持有一个名额：要么在跑，要么排队，二者只居其一。
- **I3** 名额在链离开 `in_flight` 的 5 个出口之一归还，且只归还一次。
- **I4** 排队中的链不参与心跳判死。
- **I5** 排队中的账本行永远不会被 executor 的 `peekNextAssigned` 选中。
- **I6** `dispatch` / `dispatch_followup` 的返回时机与文案不变。

### 5.2 设置：供应商并发上限

**存储**

- 新迁移 `088_model_providers_max_concurrency.ts`，照 036 的写法：

  ```ts
  export const migration088: Migration = {
    version: 88,
    sql: `ALTER TABLE model_providers ADD COLUMN max_concurrency INTEGER NULL;`,
  };
  ```

  在 `migrations/index.ts` 的 087 之后登记，注释引用本设计。存量行为 NULL。
- 语义：`NULL` = 未设置，按默认值 **3**；`0` = 不限制；正整数 = 上限。合法域 0–64。
- 不动 `max_rpm` / `max_tpm` 两列。

**控制方裁定**

- 默认值 3：与任务看板的默认值一致，也是保守值。用户撞限额的是 7 路。
- 保留 `0 = 不限制`：本地或自建供应商不需要节流。

**读写**

- `ModelProviderRow` 加 `max_concurrency: number | null`；主进程 `ModelProvider` 与 renderer `types.d.ts` 的 `ModelProvider` 各加 `maxConcurrency: number | null`。这两份类型靠人工同步，必须同一次提交里都改。
- `createProvider` 入参加 `maxConcurrency?: number | null`；INSERT 列清单加一列。
- `updateProvider` 入参加 `maxConcurrency?: number | null`：`undefined` = 不改，`null` = 清空（回到默认）。UPDATE 语句多设一列。
- 校验在 CRUD 层：必须是 0–64 的整数，否则抛错「并发上限必须是 0–64 的整数（0 = 不限制）」。
- `updateProvider` 成功后调用闸门的 `providerCapChanged(id)`（见 5.3），让改大的上限立即生效。

**界面**（P1，先出静态预览，用户确认后再实现——见 §6）

- 设置 → 供应商：每个供应商一项「并发上限」。新建对话框（`ProviderDialog.tsx`）和已有供应商（`ProviderSettings.tsx`）都要能设。
- 建议文案：标签「并发上限」；说明「同时执行的派发子任务数上限，超出时自动排队。0 = 不限制，留空 = 3」。
- 具体落在卡片的哪个位置、输入框的样式，以预览为准。

> **实施期修订（DPC-R11）**：界面已按用户确认的静态预览定值实现——输入框是文本框（`type="text" inputMode="numeric"`，不设 `min` / `max` / `step`）、宽度 `w-24`、占位「3（默认）」，标签与说明文案逐字同上；已有供应商的并发上限在「供应商配置」卡底部独立一行，失焦或回车即存、只送该字段；该字段的校验错误内联显示在字段下方，其他保存错误仍走 `alert`。详见附录 D。

### 5.3 闸门模块

新文件 `electron/src/main/agent/dispatch-concurrency-gate.ts`，纯内存，无定时器。

```ts
export const DEFAULT_PROVIDER_MAX_CONCURRENCY = 3;

export interface GateAdmitInput {
  taskId: string;
  providerId: string | null;   // null = 目标 agent 的供应商无法解析 → 不限、不计数
  start: () => Promise<void>;   // 只在「排队后被补位」时由闸门调用；立即启动不由闸门调用
}
export interface GateAdmitResult {
  queued: boolean;
  /** 本次调用是否为该任务新占了一个名额 */
  acquired: boolean;
  /** 仅 queued 时：前面还有几个（0 = 下一个开始） */
  position?: number;
  running?: number;
  cap?: number;
}

export function admitOrEnqueue(input: GateAdmitInput): GateAdmitResult;   // 同步
export function release(taskId: string): void;                            // 从在跑或队列移除，然后补位
export function providerCapChanged(providerId: string): void;             // 设置变更后补位
export function queuePositionOf(taskId: string): number | undefined;
export function reconcile(registry: DispatchRegistry): void;              // 自愈，见下
export function __resetDispatchGateForTest(): void;
export function effectiveRunning(providerId: string): number;              // max(闸门在跑, 数据库口径)，见 5.12
// ↑ 实施期修订（DPC-R3）：上一行的 max(…) 口径已作废，现为并集口径——闸门在跑集合的大小 + 库口径里不在该集合中的轮数，见 5.12
export function isBlockedForResume(assigneeInstanceId: string): boolean;   // executor 对配额续跑行的让位判定
export function pumpAll(): void;                                             // 重新评估所有有排队条目的供应商
export function setCapacityFreedListener(fn: (() => void) | null): void;
// —— 以下四项为实施期新增（DPC-R1），按实施后的签名誊写 ——
export function isRunning(taskId: string): boolean;                          // 该链是否在闸门「在跑」集合里（补位启动的复核消费）
export function isQueued(taskId: string): boolean;                           // 该 taskId 是否在某个供应商的排队队列里（sweepOnce 反向核对消费）
export function queuedTaskIds(providerId: string): string[];                 // 某供应商的队列，按先进先出（位次推送消费）
export function setQueueChangedListener(fn: ((providerId: string) => void) | null): void;  // 队列入队 / 出队 / 被移除之后通知（位次推送）
```

> **实施期修订（DPC-R1）**：上面四项为实施期新增（块内已补，按实施后的签名誊写）。实施后的导出形态与本块不同——闸门的全部方法挂在单一对象 `dispatchGate` 上导出（不另导出同名顶层函数，`release` 这类泛名会污染调用方命名空间），顶层导出是 `dispatchGate` 对象本身、两个类型 `GateAdmitInput` / `GateAdmitResult`，以及 `DEFAULT_PROVIDER_MAX_CONCURRENCY` 与 `__resetDispatchGateForTest`；`capFor` 与 `countActiveDispatchRounds` 随之公开，但后者的公开签名只收 `providerId`（排除集合是模块内部的修正量，不进公开契约）；`reconcile` 的入参收窄为 `Pick<DispatchRegistry, 'get'>`。详见附录 D。

`admitOrEnqueue` 按顺序判定：

1. **taskId 已经在某个供应商的「在跑」集合里** → `{ queued: false, acquired: false }`。这是「上一轮以 `needs_input` 等待、名额一直占着，现在队长 followup 续轮」的形态（见 5.4 的裁定）：不重复计数，不排队。
2. **`providerId` 为 `null`，或该供应商的上限是「不限」** → `{ queued: false, acquired: false }`，不计数。
3. **有效在跑数 < 上限**（口径见 5.12）→ 记入「在跑」，返回 `{ queued: false, acquired: true }`。闸门**不**在此时调用 `start`，调用方沿用现有代码继续启动。
4. **其余** → 入队尾，返回 `{ queued: true, acquired: false, position, running, cap }`。`start` 留给补位时调用。

> **实施期修订（DPC-R2）**：判定③之前先看该供应商的队列——队列非空时新来的直接入队尾（不插队不变量的防御：数据库口径先于补位下降时会出现「队列非空但判定③成立」的瞬态）；判定①同时扫队列，taskId 已在某队列里则返回 `{ queued: true, acquired: false, position }`、不重复入队。详见附录 D。

其他规则：

- 每个供应商一份状态：`running: Set<taskId>` 与一个先进先出的 `queue`。
- `capFor(providerId)`：读 `getProvider(id)?.maxConcurrency`；`undefined` / `null` → 3；`0` → 不限；供应商行不存在 → 默认 3。
- 补位（pump）是同步的：只要队列非空，在跑数一定等于上限。所以新到的派发只有在有空位时才会启动，不会插到队列前面。
- 闸门调用 `start` 时不直接调用，而是 `Promise.resolve().then(start).catch(记 error 日志)`。补位发生在归还名额的调用栈里（链表出口监听），那里接不住启动抛出的异常。
- `providerCapChanged`：只补位，不抢占。上限调小后，在跑的继续跑完，队列等在跑数降到新上限以下。
- `release` 幂等，并且在所有供应商里查找该 taskId。

> **实施期修订（DPC-R5）**：两类监听器（容量释放、队列变化）的调用都做异常隔离（`try/catch` + error 日志）——补位的调用栈接不住异常；`pump` 里先启动补位再通知。供应商解析抽到只依赖 `storage/db` 的叶子模块 `electron/src/main/agent/agent-model-ref.ts`（`resolveAgentModelRef`），闸门与 `spawn-helpers.resolveDispatchProviderId` 共用。详见附录 D。

**自愈（防 A4）**：`RouterService.sweepOnce` 每 60 秒调用一次 `reconcile(dispatchRegistry)`。对闸门里每个在跑的 taskId，若链表里该链已不是 `in_flight`，说明有出口漏了归还——归还并打 warn 日志；队列里链已不在 `in_flight` 的条目直接丢弃。漏归还的最长存活时间因此是 60 秒。

> **实施期修订（DPC-R9）**：`sweepOnce` 在 `dispatchGate.reconcile` 之后增加反向核对——链带 `queued === true` 却既不在任何供应商的排队队列里、也不在闸门的在跑集合里 → 清掉排队标记并打 warn（`sweepDead` 豁免带排队标记的链，闸门队列一旦丢了条目，这条链永远不会被判死、周期永不能闭合）。`reconcile` 先丢弃在途已断的排队条目、再归还在跑条目。详见附录 D。

### 5.4 接入 `routeDispatch`

以 `register` 成功为前提。现状的顺序是：`register` → `maintainCycleAnchor` → `ledgerInsertDispatch` → `maybePushLaneStatus` → 组装 `TaskConfig` → `await runner.executeTask(task)`。

1. `register` 与 `maintainCycleAnchor` 不变。排队中的链照常进周期锚点。
2. 解析目标 agent 的供应商：`resolveDispatchProviderId(assignmentId)`。新帮助函数，放在 `spawn-helpers.ts`，查询与 `resolveTargetVision`（`router-service.ts:1254`）同一条 JOIN，取 `d.model_provider_id`；查不到返回 `null`。
3. 组装 `TaskConfig`。代码不变，只是挪到闸门判定之前——这一步只读，不影响账本与推送的先后。
4. 调 `admitOrEnqueue({ taskId, providerId, start: () => this.startDispatchRound(…) })`。`start` 的闭包捕获第 3 步的 `TaskConfig`。
   - **未排队**：`ledgerInsertDispatch` → `maybePushLaneStatus` → `await runner.executeTask(task)`。这三步的相对顺序与现状一致。唯一的差别：`acquired` 为 true 时，`executeTask` 外面包一层——抛错先 `release(taskId)` 再原样上抛，保持现状的失败语义。
   - **排队**：
     1. `ledgerEnqueueDispatch(...)`（见 5.6）——账本行以 `assigned` 落库，带标记，不建 run。
     2. `dispatchRegistry.markQueued(taskId)`——链句柄置 `queued: true`。
     3. `maybePushLaneStatus(taskId)`——此时账本行已是 `assigned`，推出的相位是 `queued`，并带 `queuePosition`（见 5.9）。
     4. 给队长发系统提示（见 5.8）。

`startDispatchRound` 只服务补位启动：

0. **先复核**：链在链表里仍是 `in_flight`，并且仍在闸门的「在跑」集合里；任一不成立就归还名额并直接返回。补位走微任务，而停止会话（`stopAll` 第 ② 步的 `cancelBySession`）与周期结束（`endCycle`）是同步循环——归还名额触发的补位，可能在同一个调用栈里排到一条即将被取消的链。没有这一步，停止会话之后它会启动成一个没人管的回合。
1. 重新取 runner（`this.opts.runners.get`，没有则 `ensureRunner`）。取不到 → 走现有的「子 agent 未能启动」失败回执路径（`router-service.ts:1356–1407` 那一段的逻辑），链以 `failed` 落定。归还名额由那次落定触发的出口监听完成。
2. `ledgerStartDispatch(taskId, sessionId)`（见 5.6）。账本投影失败只 warn，不阻塞启动——与现有纪律一致。
3. `dispatchRegistry.clearQueued(taskId)`。
4. `maybePushLaneStatus(taskId)`，然后为同一供应商里仍在排队的链各推一次 lane-status（位次都减了 1）。
5. `await runner.executeTask(task)`；抛错 → `release(taskId)` 并记 error 日志，不上抛（调用方是 5.3 里的 `.catch`）。

> **实施期修订（DPC-R5）**：第 2 步的 `resolveDispatchProviderId` 保留名字、一行委托叶子模块 `electron/src/main/agent/agent-model-ref.ts` 的 `resolveAgentModelRef`（原来闸门与 `spawn-helpers` 各有一份逐字拷贝、已漂移）。详见附录 D。

> **实施期修订（DPC-R7）**：第 0 步的复核抽成私有方法 `recheckDispatchRound(taskId)`，在第 0 步与 `await ensureRunner` 返回之后各调一次——自动拉起是真实的进程拉起、可能耗时数秒，这段等待与微任务窗口同属「落定与启动的竞态」；第二次不成立时直接返回（名额已由出口监听归还）。已知残留：复核只认 taskId，窗口内同一 taskId 被 `dispatch_followup` 复用链时存在 ABA 残留——**已由 DPC-R17 修掉**（第二次复核比较轮次）。详见附录 D。

> **实施期修订（DPC-R8）**：`routeDispatch` 里解析供应商抛错时降级为 warn + `providerId = null`（不计数、不排队，与 `capFor` 的 fail-safe 同向）；第 1 步失败路径的 `deliverReceipt` 包 `try/catch` 只 warn。详见附录 D。

> **实施期修订（DPC-R16）**：`routeDispatch` 在 `collectRecentSessionImages` 的 `await` 之后、`admitOrEnqueue` 之前复核链仍在途（`dispatchRegistry.get(taskId)?.status === 'in_flight'`），不成立直接返回——不准入、不提示队长。账本投影在本设计里挪到了准入判定之后，这次异步读库的窗口内链被 `stopAll` / `endCycle` / `cancelChain` / 判死落定时投影不到行：排队形态留下 `assigned` + 标记的僵尸行，直启形态给已取消的行建 run 并启动。**补充修复（`4344a865`）**：返回之前账本行按链的终态补投影——先用 `ledgerEnqueueDispatch` 建出「从未执行」的行（`assigned` + 标记、不建 run、不设 `startedAt`），再走出口投影：`cancelChain` / `stopAll` / `endCycle` / `abort_dispatch` → `cancelled`，子 agent 运行时被停止 / 重启 → `failed`（可续派原因）；未识别的终态不投影、记 warn。详见附录 D。

> **实施期修订（DPC-R17）**：第 0 步的复核在 `await ensureRunner` 之前记下链身份，第二次复核要求**同一个句柄对象且轮次相等**——同一 taskId 在等待期间被 `dispatch_followup` 复用成新一轮时，旧续体只返回、**不归还名额**（名额属于新一轮）。`recheckDispatchRound(taskId, launch?)` 拆成「链已落定 → 归还」「同 id 新轮或句柄已换 → 只返回」「名额已不在 → 放弃」三种情况。**补充修复（`4344a865`）**：链身份 = 轮次 + 句柄对象本身（`DispatchRoundIdentity`）——只比轮次对「句柄被注册表的已落定容量上限驱逐后同一 taskId 重新注册、轮次从 1 重新起算」无效，两个条件互补。详见附录 D。

> **实施期修订（DPC-R15，对既有失败语义的有意变更）**：`executeTask` 抛错不再只是归还名额——运行时根本没收到任务（抛错主站点在 `warmPool.acquire`，早于 `child.send`），照「runner 不可用」路径立即以 `failed` 落定链、投影账本、投递回执（私有方法 `failDispatchRoundOnStartError`，名额由落定触发的出口监听归还）。**补充修复（`4344a865`）**：收口带轮次 / 句柄守卫——两个调用点在 `await executeTask` 之前记下链身份（`DispatchRoundIdentity`），等待期间「取消 → followup 同一 taskId」之后迟到的失败属于旧轮次，只记 info、不落定、不归还、不上抛。上面「未排队」一步的「抛错先 `release(taskId)` 再原样上抛，保持现状的失败语义」与第 5 步的「抛错 → `release(taskId)` 并记 error 日志，不上抛」两句自此作废：未排队分支本轮的失败落定后仍原样上抛（`routeEvent` 的边界照旧留痕），补位路径落定后不上抛。理由与代价见附录 D。

**控制方裁定：排队的那一轮用派发那一刻的上下文。** 现状是派发那一刻采集「近 2 轮」的图片。排队几分钟后启动时如果重采，窗口会漂到用户后来的消息上。沿用派发那一刻的 `TaskConfig`，子 agent 拿到的仍是队长派它时看到的上下文。

**控制方裁定：等待裁决期间不让出名额。** 子 agent 以 `needs_input` 进入等待（等队长裁决，或向用户提问）时链仍是 `in_flight`，名额继续占着。原因：向用户提问的那条恢复路径（用户答复 → 子 agent 续跑）不经过 `routeDispatch`，闸门看不到它重新开始，让出之后再限就会失准（破坏 I1）。代价是等待期间这一份额度闲置。第一版取「绝不超过上限」。

### 5.5 名额的归还

在 `DispatchRegistry` 上加一个出口监听，而不是在每个调用点手工归还——调用点有 9 处以上，漏一处就是 A4。

- `DispatchRegistry.setExitListener(fn)`，`fn(taskId)`。
- 在 `settle`（completed / failed）、`settleUserStop`、`cancel`、`cancelBySession`（逐链）、`sweepDead`（逐链）里，**状态真正翻转之后**调用。这些方法在链本就不在 `in_flight` 时返回 `undefined`，那种情况不触发。
- `needs_input` 不是出口，不触发。
- `RouterService.start()` 里注册：`dispatchRegistry.setExitListener((taskId) => dispatchGate.release(taskId))`。

> **实施期修订（DPC-R4、DPC-R9）**：`release(taskId)` 归还在跑的链时，这一次的补位与空位判断把该 taskId 排除在数据库口径之外——链落定时归还名额先于账本落定，归还那一刻该链的库行仍是 `in_progress` + run `running`，不排除则补位判定永远等于上限；链落定后、账本行落定前公开的在跑数会暂时超限，这不是「超限」信号。出口监听在注册表内部做异常隔离（监听器一抛会让 `settle` 在状态已翻转之后抛出，回执路径就此断掉）；回调带两个参数 `(taskId, exit)`，`exit` 是出口类别（`settle` / `user_stop` / `cancel` / `session_cancel` / `dead`）。`RouterService.stop()` 里注销出口监听与队列变化监听。详见附录 D。

### 5.6 账本

`dispatch-task-ledger.ts` 新增两个投影，原有 `ledgerInsertDispatch` 保留给立即启动的路径。

**标记**：`routing_json` 里加一个键 `dispatchQueue: { providerId: string | null, enqueuedAt: number }`。写入时与现有键合并（做法同 `quota-resume.ts` 的 `mergeRetryCount`），并且**删掉 `quotaRetryCount` 键**。标记的用途有两个：

1. executor 排除（I5）：`peekNextAssigned` 的谓词改为

   ```sql
   AND (t.origin <> 'dispatch'
        OR (t.routing_json LIKE '%"quotaRetryCount"%'
            AND t.routing_json NOT LIKE '%"dispatchQueue"%'))
   ```

   没有这个排除，一条链先因配额排队、随后队长 followup 又被闸门排队时，行会带着旧的 `quotaRetryCount` 留在 `assigned`，被 executor 当成配额续跑拾起（A2）。
2. 启动对账识别（见下）。不能用「`assigned` 且没有 `quotaRetryCount`」来识别——`rejectTask` 之后的派发行也是这个形态。

**为什么用 `routing_json` 而不是新列**（控制方裁定）：`quotaRetryCount` 已有同样的先例（「与 hub 路由三选一共存于同一 JSON 对象，互不解析」），不必为它再加一列迁移。

**`ledgerEnqueueDispatch(input)`**

- 新链：`insertTask({ …, status: 'assigned', autoAccept: true, routingJson: 带标记 })`。不设 `startedAt`，不建 run。
- followup 复用链：按现有写法先终结滞留的活动 run，然后 `authoritativeReset(taskId, { status: 'assigned', title, errorMessage: null, startedAt: null, completedAt / submittedAt / acceptedAt / archivedAt: null, assigneeAgentId, scheduledAt: null, routingJson })`，不建 run。`authoritativeReset` 要求调用点注明权威来源——这里是「注册表链复用」，与现有的 followup 复位同源，注释写明。

> **实施期修订（DPC-R6）**：新链的标记不是经 `insertTask` 入参落列的——`insertTask` 写侧不透传 `routingJson`（只认 `routing` canonical），实际是 `insertTask` 之后紧接着 `updateTask({ routingJson: 带标记 })`，两步在同一同步调用栈内、无「`assigned` 且无标记」的窗口。详见附录 D。

**`ledgerStartDispatch(taskId, sessionId)`**

- 调用 `task/lifecycle-runs.ts` 新增的服务函数 `startRunFromQueue(taskId, { executionSessionId })`：
  1. `startRun(taskId, { trigger: 'initial', executionSessionId })`——它内部把任务从 `assigned` 投影为 `in_progress`。
  2. `updateTask(taskId, { startedAt: now, scheduledAt: null, errorMessage: null, routingJson: 去掉标记 })`。
- 顺序不能反：先 `startRun` 再去标记。两步都是同步的，中间不会有 executor 插进来，所以任何时刻都不会出现「`assigned` 且无标记」的窗口。
- 写路径回归锁：新函数在 `lifecycle-runs.ts` 内，属于白名单文件；`updateTask` 这一处不带 status。

> **实施期修订（DPC-R6）**：排队标记的出口补全（设计只规定了写入与「启动时清除」）——(a) 账本在「启动对账的排队段」「`ledgerFailDispatch`」「`ledgerCancelDispatch`」三处清除标记（`updateTask({ routingJson: withoutDispatchQueueMarker(…) })`，非 status 写）；(b) `ledgerInsertDispatch` 的 followup 复位补丁在该行带标记时追加去标记的 `routingJson`（不带标记时不加这个键，对存量行零行为变化）。标记的辅助函数放叶子模块 `electron/src/main/task/dispatch-queue-marker.ts`。详见附录 D。

**`ledgerSettleDispatch` 的小改**：迟到的 `failed` 投影遇到 `assigned` / `session_queued` 行时现有逻辑是忽略并记一条「行已排队配额自动续跑」。这个行为对闸门排队行同样正确，只需把日志文案改成两种排队都说得通的说法。

**启动对账**：`reconcileDispatchTasksAtBoot` 增加一段。选 `origin='dispatch' AND routing_json LIKE '%"dispatchQueue"%' AND status IN ('assigned','session_queued')` 的行，逐行 `markTaskFailed(id, '应用重启时任务仍在供应商并发队列中，未开始执行（可续派）')`，并向队长会话落一条系统行，文案仿照现有的重启中断里程碑：「【任务链中断】应用重启时任务仍在排队，未执行（可续派，taskId=…）——请队长 followup 续派」。

**控制方裁定：重启后排队中的任务标失败，不自动续排。** 队列只在内存里，重启后链表、队长的本地在途标记都没了。标失败并提示续派，与现有「重启中断可续派」的口径一致，也不会在用户没预期的时候自己跑起来。

### 5.7 心跳判死豁免与收口路径

- `DispatchChainHandle` 加 `queued?: boolean`；新增 `markQueued(taskId)` 与 `clearQueued(taskId)`。
- `sweepDead` 跳过 `h.queued === true` 的链，写法与现有的 `needs_input` 豁免并列。
- 链开始执行时 `clearQueued`，从那一刻起 `lastHeartbeatAt` 才开始有意义（`register` 时已置为当时，需在 `clearQueued` 里刷新为当前时刻，否则刚启动的链可能带着排队期间累积的静默时长被判死）。

> **实施期修订（DPC-R9）**：`clearQueued` 除了刷新 `lastHeartbeatAt`，也把 `startedAt` 刷成出队时刻——排队中的链 `startedAt` 是入队时刻，不刷新的话启动后在途视图会把排队时间算进「已运行」；`InFlightChainView.startedAt` 的语义是「本轮开始执行的时刻（排队链为出队时刻）」。另外 `register` 复用链时复位 `queued`（排队豁免是单轮瞬态，未排队直启路径不经过 `clearQueued`，不复位会把判死豁免泄漏进新轮）。详见附录 D。

**规则：凡是把排队中的链落定的路径，都必须同时给账本行一个终态。** 有两处现成机制都不会替你收尾：`ledgerSettleDispatch(failed)` 对 `assigned` 行是忽略的；`pauseRunningTasksForAgent` 只管 `in_progress` 的行。漏掉的话，行会永远停在「排队中」，而它已经不在队列里了。

| 路径 | 链 | 账本行 | 闸门 |
|---|---|---|---|
| 在途面板停止单条链（`cancelChain`） | `settleUserStop` | `ledgerCancelDispatch` → `cancelled`（现有） | 出口监听移出队列 |
| `abort_dispatch`（`routeAbortDispatch`） | `cancel` | `ledgerCancelDispatch`（现有） | 同上 |
| 停止会话（`stopAll`）、周期结束（`endCycle`） | `cancelBySession` / `cancel` | `ledgerCancelDispatch`（现有） | 同上 |
| 子 agent 运行时被停止或被系统重启（`settleChainsOnAgentStop`） | `settleUserStop` | **新增**：对排队中的链调用 `markTaskFailed(taskId, '子 agent 运行时已停止，任务未开始执行（可续派）')`；回执正文写「任务尚未开始执行」，不写「已产出文件变更 0 处」 | 出口监听 |
| 心跳判死（`sweepDead`） | 排队链豁免 | — | — |
| 应用重启（启动对账） | 链表的内存态已丢 | 带标记的行 → `failed` + 里程碑（5.6） | — |

> **实施期修订（DPC-R10）**：表中「子 agent 运行时被停止或被系统重启」一行的账本落定经 `ledgerFailDispatch`（不是直调 `markTaskFailed`——前者顺带清排队标记，见 DPC-R6），并按触发源分 system / user 两种失败原因；回执正文与失败原因的逐字文案见 §5.8 的修订注与附录 D。

### 5.8 告知队长

排队时发一条系统提示，做法与「重复派发被拒」的提示完全同款：`runner.steer(pmStreamSessionId, text)`。建议文案：

> 【系统提示】任务链 {taskId}（{title}）已排队：{供应商名} 的派发并发已满（{running}/{cap}），前面还有 {position} 个。有空位会自动开始，无需重发；结果到了系统会自动通知你。

- `position` 为 0 时写成「下一个开始」。
- `steer` 返回 false（队长的回合已经结束）只记日志，不另起回合。队长稍后仍会从回执得知结果，任务卡上也看得到「排队」。
- 任务开始执行时不发提示。
- 一个派发一条提示。同一批排队的多条提示会先后注入队长当前回合。

> **实施期修订（DPC-R10）**：文案已逐字定稿——`【系统提示】任务链 ${label} 已排队：${providerName} 的派发并发已满（${running}/${cap}），${位次}。有空位会自动开始，无需重发；结果到了系统会自动通知你。`（`label` 为 `${taskId}（${title}）`，title 修剪后为空时只用 taskId；位次 0 为「下一个开始」，否则「前面还有 N 个」；`providerName` 取 `getProvider(providerId)?.name ?? providerId`）。排队链因「子 agent 运行时被停止」落定时的回执正文与账本失败原因也一并定稿，全文见附录 D。

### 5.9 界面呈现

**沿用现有视觉，零新增状态**

- 账本行 `assigned` → 看板「排队中」列；泳道相位 `queued` → 子 agent 条目和链卡上的时钟图标 +「排队」。主进程 `deriveLanePhase` 与 renderer 的 `STATUS_TO_LANE_PHASE` 都已经这么映射，不用改。
- `entryElapsedMs` 在 `startedAt` 为空时返回 null，所以排队期间不显示用时——符合「缺数据不显示」。

**新增一个可选字段：位次**

- `LaneStatus.queuePosition?: number`（`renderer/src/ipc/types.d.ts`）。只在链处于闸门排队时出现。
- 主进程 `maybePushLaneStatus`：排队链推出时带上 `queuePosition`。位次变化按「相位翻转」同样即时放行，不受同相位 5 秒节流窗的约束——排队中的链没有心跳，否则位次会长期陈旧。节流状态的比较值从三元扩到四元（`phase / toolCalls / fileChanges / queuePosition`）。
- renderer `lane.store.receiveLaneStatus` 的去重同样加上 `queuePosition`，否则位次更新会被当成同值丢弃。
- 链卡（`RunChainCard`）显示「排队 · 前面 N 个」，N 为 0 时「排队 · 下一个开始」。具体样式以预览为准。
- 在途面板（`InFlightPanel`）：`InFlightChain` → `InFlightChainView` 透传 `queued?: boolean` 与 `queuePosition?: number`，排队中的链标「排队」。

> **实施期修订（DPC-R11）**：位次文案单源 `formatQueuePosition`（`renderer/src/lib/task-status.ts`）——`排队 · 下一个开始` / `排队 · 前面 N 个`，链卡徽标与在途面板共用；链卡在相位 `queued` 时不渲染计数块（无论有没有位次）；在途面板的排队行不显示「第 N 轮」与活动时间、保留时长与停止按钮，`queued` 优先于「等待授权」分支。「没有位次」在两个载荷里统一为**不带键**（修复波之前在途视图对排队链恒带 `queuePosition` 键、位次未知时值为 `undefined`，与 lane-status 是两种编码——由 DPC-R18 统一）。冷启动拉起子 agent 的那几秒里拿不到位次——界面一律用 `typeof === 'number'` 判断（不用 `in`），没有位次时链卡徽标与面板都回落成「排队」。队列变化监听器只对已打 `queued` 标记的链推（入队瞬间账本行未落、标记未打，否则泳道头部会闪一帧 `active`）。对话流里的子 agent 条目本次不带位次。详见附录 D。

> **实施期修订（DPC-R18）**：两个载荷对「没有位次」统一为不带 `queuePosition` 键——在途视图（`InFlightChainView`）对排队链只在位次是数字时带键，与 lane-status 同口径（DPC-R11 (2) 记录的不一致就此消除）。界面上的 `typeof === 'number'` 是防御性判定（只挡 `in` 会误判的「键在、值不是数字」与非数字脏值）。详见附录 D。

### 5.10 重试抖动

只改 `electron/src/main/agent/llm-provider.ts` 的 `fetchWithRetry`。

- 退避改为「对半抖动」：`delay = base / 2 + rand() * base / 2`，即落在 `[base/2, base]`。最坏情况的总时长不变（仍是 31 秒），期望约 23 秒。
- 对所有可重试状态码生效（429 / 500 / 502 / 503）。
- Retry-After 的处理不变：`delay = max(delay, min(retryAfterMs, 60s))`。
- 随机源可注入：`__setRetryJitterForTest(rand: () => number)`，默认 `Math.random`。现有测试把它设成恒等 1（`delay = base`），断言的就是原来的精确时长。
- 重试次数不变，仍是 5 次。

> **实施期修订（DPC-R13）**：抖动后的延迟向下取整到毫秒（`delay = Math.floor(base / 2 + rand() * base / 2)`）；随机源每次重试各取一次；`Retry-After` 仍取 `max(抖动后的 delay, min(retryAfter × 1000, 60 秒))`。详见附录 D。

**控制方裁定：不给 429 额外增加重试次数。** 次数一多，真正失败时要等更久才报出来。有了闸门之后 429 应当少见，先观察。

### 5.11 周期与超时

- 排队中的链在周期锚点里，队长的周期保持打开，直到它们落定。
- 周期硬超时（默认 60 分钟）**把排队时间算在内**，行为不变。上限设得很小、任务很多时，排队可能吃掉周期时限；届时周期照常收尾，未开始的链按中断处理。设置项旁的说明里不提这一点，写进 CHANGELOG 的已知限制。

### 5.12 配额续跑的轻量兜底

**用户裁定 U3：走轻量兜底。** 配额续跑的派发在启动前也按同一个供应商上限让位，但不并入闸门的队列，也不取还名额。

**为什么它能简单。** 一轮派发「正在执行」这件事，库里有现成的证据。`startTask`（`task/starter.ts:149–162`）在同一个事务里把任务行推进到 `in_progress`，并建一个 `running` 的 run，`current_run_id` 指向它；闸门放行的链和配额续跑的任务都经过这里。所以不必为续跑路径另设取还点，直接按库里的状态数。

**数据库口径**（新函数 `countActiveDispatchRounds(providerId)`，放在闸门模块里）：

```sql
SELECT COUNT(*) AS n
FROM tasks t
JOIN task_runs r ON r.id = t.current_run_id
JOIN workspace_agent_members m ON m.instance_id = t.assignee_agent_id
JOIN agent_definitions d ON d.id = m.agent_definition_id
WHERE t.origin = 'dispatch' AND t.status = 'in_progress' AND r.status = 'running'
  AND d.model_provider_id = ?
```

- 被中断的链不计入：它的 run 已经是 `failed`，任务行停在 `in_progress` 等续派。
- 等待裁决或等待答复的链不计入：任务行是 `waiting_human`。

**有效在跑数**：`effectiveRunning(P) = max(闸门在跑集合的大小, countActiveDispatchRounds(P))`。取最大值而不是相加——闸门放行的链两边都会数到；等待裁决的链只有闸门这边数着（5.4 的裁定），配额续跑的任务只有数据库这边数得到。

> **实施期修订（DPC-R3）**：「取最大值」已作废，现为并集——`effectiveRunning(P) = 闸门在跑集合的大小 + 库口径里 taskId 不在闸门在跑集合中的轮数`（`countActiveDispatchRounds` 用 `NOT IN` 排除闸门在跑集合）。`max` 有两个方向的错：库口径大于闸门在跑时补位循环内超发（循环看不到拉起增量）；闸门里有等裁决的链（库行 `waiting_human`，不计入库口径）且同供应商有仅库口径的轮次时，实际负载被少数。补位循环改为「库口径只查一次 + 循环条件用实时的在跑集合大小」（对监听器的同步重入稳健）。详见附录 D。

**闸门侧**

- `admitOrEnqueue` 的判定 3 用 `effectiveRunning`。配额续跑占满了供应商时，队长的派发照样排队。
- 新增 `pumpAll()`：对每个有排队条目的供应商重新评估一次容量。
- 新增 `setCapacityFreedListener(fn)`：归还名额并补位之后，该供应商若仍有空位，或上限被调大时调用。装配点在 `task/runtime-init.ts`，传入 `notifyExecutor`——让等待中的续跑立即重新评估，而不是等 30 秒的兜底扫描。

**executor 侧**（`task/executor.ts`）

- `launch(task)` 在目标校验之后加一步：`task.origin === 'dispatch'` 且 `isQuotaResumePending(task.id)` 时，若 `dispatchGate.isBlockedForResume(task.assigneeAgentId)` 为真，记一条 info 日志并返回 false。行保持 `assigned`，由下一轮评估重试——任务结束时的 `notifyExecutor`、闸门归还名额时的监听，或 30 秒兜底扫描。
- `admitOnce` 的循环末尾调用 `dispatchGate.pumpAll()`。续跑任务结束时数据库计数下降，排队中的派发要能随后补位。
- 这一步只对带配额标记的派发行生效：看板任务不受影响；闸门排队的行到不了这里（5.6 的 executor 排除）。
- executor 直接 import 闸门模块（它已经直接 import `agent/session-lane` 与 `agent/team`）；闸门不 import executor，反向通知经监听注入，不成环。

> **实施期修订（DPC-R12）**：落点与上述一致，实施时定在——让位判断放在 `launch` 里 `validateTarget` 之后、会话车道检查之前，条件为「`assigneeAgentId` 非空 且 `origin === 'dispatch'` 且 `isQuotaResumePending(task.id)` 且 `dispatchGate.isBlockedForResume(assigneeAgentId)`」（最贵的查询放最后）；`dispatchGate.pumpAll()` 在 `admitOnce` 的 `try` 块内、循环之后；`dispatchGate.setCapacityFreedListener(() => notifyExecutor())`。既有弱点（非本设计引入，留待后续）：`admitOnce` 在飞时来的 `notify()` 会丢失，最坏等 30 秒兜底扫描。详见附录 D。

**看得见的效果**：续跑任务让位时，看板上仍是「排队中」，原有的「将于 hh:mm 自动续跑」提示不变；实际开始时间可能晚几十秒。

## 6. 约束

- **任务 / run / 人工请求的写路径只经 `task/lifecycle-runs.ts`**。新增的状态写入都落在该文件或账本的既有权威路径里；`write-path-consolidation.test.ts` 必须保持通过，不许往白名单里加新文件。
- **界面变更按 P1 走**（`momo-ui-preview-rules`）：先出静态预览 `.omo/previews/2026-11-28-dispatch-provider-concurrency.html`，用真实 token、明暗双主题、before/after 并排，`open` 给用户看，**用户明确同意后才写产品代码**。实现后按预览的定值清单逐项核对，再截图验收。
- **跨边界契约成对修改并加契约测试**（`momo-boundary-rules`）：`ModelProvider.maxConcurrency`（主进程 + renderer 两份类型）、`LaneStatus.queuePosition`、`InFlightChainView.queued / queuePosition`、`routing_json.dispatchQueue` 标记（写入方 ledger，读取方 executor 与启动对账）。不新造任何 ID：`taskId` 与两个流 id 沿用现有生成点。
- **测试保真度**（`momo-test-rules`）：闸门与注册表用真实实现加可控时钟；错误路径与空输入要有专项用例。
- **功能矩阵先行**（`momo-feature-scope-rules`）：实现前落盘 `.omo/feature-matrices/2026-11-28-dispatch-provider-concurrency.md`，附录 B 可作为 W1 的起点，但锚要重新跑。
- TypeScript strict，禁止 `any`；注释与文档用中文；renderer 只用语义 token 与 lucide 图标。
- 特性提交不动版本号；合入时三处 `package.json` 的 alpha 号 +1。

## 7. 测试与验收

### 7.1 必须有的测试

**闸门单测**（新文件 `electron/tests/agent/dispatch-concurrency-gate.test.ts`）

- 上限 3：前 3 个立即启动，第 4 个排队且 `position = 0`；`start` 被调用的次数与顺序正确。
- 先进先出：归还一个后队首启动，其余位次各减 1。
- 供应商隔离：A 满不影响 B 的派发立即启动。
- 上限调大 → 立即补位；上限调小 → 在跑的不被抢占，队列等到在跑数降下来。
- `0` 与 `NULL` 的语义；供应商行不存在 → 默认 3；`providerId` 为 `null` → 不限、不计数。
- `release` 对不在闸门里的 taskId 是空操作；重复 `release` 只补位一次。
- `reconcile`：链已不在 `in_flight` 的在跑条目被归还；同样条件的排队条目被丢弃。
- 已在「在跑」里的 taskId 再次准入：返回 `acquired: false`，不重复计数、不排队、`start` 不被调用。
- `start` 抛错（同步抛与异步 reject 两种）：不影响调用方，名额被归还，队列里的下一个照常启动。

**注册表出口监听的契约测试**

- `settle`（completed / failed）、`settleUserStop`、`cancel`、`cancelBySession`、`sweepDead` 各触发一次。
- `settle(…, 'needs_input')` 与 `heartbeat` 不触发。
- 对已不在 `in_flight` 的链再调用，不触发。

**判死豁免**（假时钟）：排队超过 3 分钟的链不被 `sweepDead` 判死；`clearQueued` 之后开始计时。

**账本与状态机**

- 新链入队：行是 `assigned`、无活动 run、`startedAt` 为空、带标记。
- 启动：行变 `in_progress`、有 run #1、`startedAt` 非空、标记消失。
- followup 入队：滞留 run 被终结，行复位为 `assigned`，不建新 run。
- 带旧 `quotaRetryCount` 的链被闸门排队后，标记里有 `dispatchQueue`、没有 `quotaRetryCount`。
- **executor 不拾起**：用真实的 `peekNextAssigned` 谓词，对「带标记的 `assigned` 派发行」返回空；对「不带标记的配额续跑行」照常返回。再加一条带旧配额标记的同类断言。
- 启动对账：带标记的排队行被标 `failed` 并落里程碑；`rejectTask` 产生的无标记 `assigned` 行不受影响。
- 经 `cancelChain` 取消排队中的链：行变 `cancelled`，闸门里不再有它，队长收到「被用户停止」回执。
- `settleChainsOnAgentStop` 遇到排队中的链：行被标 `failed`（未开始执行，可续派），回执正文写明「尚未开始执行」。
- 补位与取消的竞态：`cancelBySession` 之后，微任务里的 `startDispatchRound` 不启动任何东西，名额不泄漏。

**路由集成**（复用 `electron/tests/integration/` 的现有夹具）

- 复现事件：队长一秒内派 6 个给同一供应商的 agent，上限 3 → 3 个 `executeTask` 立即发生，3 个排队；收到 3 条 steer 提示，位次 0 / 1 / 2；一条链落定后第 4 个启动。
- 排队中停止会话（`stopAll`）与周期结束（`endCycle`）：排队链全部取消，无残留。
- 排队中 abort 单条链：同上。
- `ensureRunner` 在补位时失败：链以「子 agent 未能启动」落定，名额不泄漏，下一个照常启动。
- `dispatch` / `dispatch_followup` 工具结果与现状逐字一致。

**lane-status 与在途面板**

- 排队链推送 `phase: 'queued'` 且带 `queuePosition`；位次在 5 秒节流窗内变化也会立即推送；启动后推 `active` 且不带位次。
- renderer：`lane.store` 在仅 `queuePosition` 变化时产生新引用；链卡与子 agent 条目的文案；在途面板对排队链的显示。

**供应商设置**

- 迁移：列存在，存量行为 NULL。
- CRUD：创建与更新写入、`undefined` 不改、`null` 清空；非法值抛错；`listProviders` / `getProvider` 透出字段。
- 主进程与 renderer 两份 `ModelProvider` 的字段一致性。
- renderer：对话框与已有供应商两处的输入、保存、非法输入回退。

**重试抖动**

- 抖动注入恒等 1 时，现有的精确时间断言原样通过（`delay = base`）；注入恒等 0 时延迟减半，断言的是下界。
- 固定种子下每档延迟落在 `[base/2, base]`。
- Retry-After 仍然生效。
- 多个调用方在同一刻失败时，各档延迟不全相同（固定种子的统计断言）。

**配额续跑兜底**

- `countActiveDispatchRounds`：数到 `in_progress` 且 run 为 `running` 的派发行；不计 `waiting_human` 的行、run 已 `failed` 的中断行、其他供应商的行。
- 闸门取最大值：闸门在跑 1、数据库口径 3（含 2 个续跑）时，有效在跑数是 3 而不是 4；闸门放行的链只数一次。

  > **实施期修订（DPC-R3）**：口径改为并集后这条的场景不变、结果仍是 3，理由要改准——闸门放行的那条链两边都数到、只数一次（记在闸门这边），仅库口径的 2 个续跑记在库这边，合计 3。实际落地的用例按并集口径断言（闸门 1 + 仅库口径 3 → 4；闸门里 2 条等裁决 + 库里 2 条仅库口径续跑 → 4），见 `electron/tests/agent/dispatch-concurrency-gate.test.ts`。

- 闸门在跑数低于上限、数据库口径已满时，`admitOrEnqueue` 排队。
- executor：供应商已满时，带配额标记的派发行被跳过并保持 `assigned`；有空位时启动；看板行不受影响；被跳过的行在下一轮评估时启动。
- 归还名额且仍有空位时监听被调用；续跑任务结束后 `pumpAll` 让排队中的派发补位。
- 端到端：3 个同时到点的续跑，上限 3，已有 1 个闸门链在跑 → 2 个续跑启动、1 个等待；一个结束后第三个启动。

> **实施期修订（DPC-R14）**：上面点名的测试文件有一处与计划不同——lane-status 位次的三条用例落在 `electron/tests/agent/dispatch-provider-gate.test.ts`（计划写的是 `lane-status.test.ts`），在途视图的一条落在 `electron/tests/agent/interrupt-ipc.test.ts`；分支新增与追加的全部测试文件及各自覆盖的主题见附录 D。

### 7.2 验收

- 上述测试全绿；typecheck 双过；electron 与 renderer 全量测试的文件数与用例数与基线对照。
- 界面：按预览定值清单逐项核对，并截图。
- 实况：由用户在 dev app 上把 glm-code 的上限设为 3，重跑「验收测试1-5」的评审场景。预期看板上 3 个进行中、3 个排队，B 包和队长不再出现 1302 的失败回执。这一步要用真实模型，由用户来做；控制方可以只读查库核对任务时间线。
- 配额续跑兜底以集成测试为准。真实使用中若发生让位，日志里会有「配额续跑让位」一条。

## 8. 留给实现者的决定与待核对项

- 帮助函数与服务函数的最终命名；测试文件的拆分方式。
- `AgentRunner.hasWaitingDispatchWork` 目前只数 `waiting_human` 的派发行。只有排队任务的 agent 不会被它保持常驻，补位时可能要冷启动。是否把带标记的 `assigned` 行也算进去，由实现者权衡（可选优化，不是目标）。
- `ProviderDialog` 目前是新建流程；已有供应商的编辑入口在哪、内联输入放在 `ProviderSettings` 的什么位置，连同文案一起在预览里定。
- `start()` 内部启动失败的回执正文，沿用 D1 失败路径的现有构造。
- `ledgerSettleDispatch` 那条日志的新文案。
- CHANGELOG 研发账本条目、`AGENTS.md`「架构关键点」加一句、以及是否需要更新 `2026-11-26` 设计的附录 C（建议只加一条指向本设计的修订记录）。

## 附录 A：场景走查

**A-1 复现事件。** glm-code 上限 3。队长一秒内派出 A–F，都是 glm-code 上的 agent。A、B、C 立即启动；D、E、F 入队，位次 0、1、2；队长收到三条系统提示。B 交回结果 → B 的链落定 → 出口监听归还名额 → D 启动，E、F 位次变 0、1，各推一次 lane-status。峰值并发是 4（3 个子任务 + 队长），此前是 7。

**A-2 跨供应商。** glm-code 已满，另一会话的队长往 DeepSeek 上的 agent 派发。DeepSeek 自己有名额，立即启动，不受 glm-code 的队列影响。

**A-3 追问。** B 的子 agent 提请裁决（`needs_input`）：B 的链仍是 `in_flight`，名额继续占着，队列不动。队长 `dispatch_followup` → `register` 复用链、轮次 +1 → `admitOrEnqueue` 发现 taskId 已在「在跑」里（5.3 判定 1）→ 不重复计数、不排队，立即续轮；账本走现有的 followup 复位。若上一轮已经彻底结束（done）之后才 followup，名额早已归还，这一次按全新一轮准入，可能排队。

**A-4 等待期间不让名额。** 承 A-3：如果队长迟迟不裁决，B 的名额一直占着，D 要等到 B、A、C 里有谁彻底结束。这是 5.4 里那条裁定的直接后果。

**A-5 取消与停止。** 看板对派发行是只读的，取消的入口只有一个：在途面板里那条链的停止按钮 → `dispatch:cancelChain` → `cancelChain`（`router-service.ts:1942–1963`）。对排队中的 D：`settleUserStop`（「被用户停止」）→ 出口监听把 D 从队列移除 → `ledgerCancelDispatch`（行没有 run，直接投影 `cancelled`）→ 队长收到回执 → E、F 位次前移。用户停止整个会话：`stopAll` 第 ② 步 `cancelBySession`，在跑的和排队的链全部走出口监听，队列清空。

**A-6 重启。** 排队中有 D、E 时 App 重启。内存里的闸门和链表都没了。启动对账按标记找到 D、E 两行，标 `failed` 并向队长会话落里程碑；队长被叫起后可以 followup 续派。A、B、C 走现有的「重启中断」对账。

**A-7 上限调大。** 用户在设置里把 glm-code 从 3 改成 5：`updateProvider` → `providerCapChanged` → 立即补位启动 D、E；F 位次变 0。

**A-8 额度重置时的续跑。** glm-code 上限 3。额度窗口关闭期间，A、B、C、D 四个任务都因额度失败，排在同一个重置时刻。到点时 executor 依次评估：前 3 个通过（有效在跑数 0、1、2），第 4 个被拦下、保持排队；其中一个交回结果后数据库计数降到 2，`notifyExecutor` 触发下一轮评估，第 4 个启动。若此时队长又派了新任务，闸门看到的有效在跑数是 3，新任务排队；续跑任务结束 → `pumpAll` → 新任务补位。

## 附录 B：已核实的消费面（供功能矩阵 W1 起步）

| 消费面 | 位置 | 本次处置 |
|---|---|---|
| 供应商存储 | `model_providers.max_concurrency`（迁移 088） | 新增列 |
| 供应商类型（主进程） | `agent/provider-crud.ts` `ModelProviderRow` / `ModelProvider` | 加字段 |
| 供应商类型（renderer） | `renderer/src/ipc/types.d.ts:1086` `ModelProvider` | 加字段，须与上一行同改 |
| 供应商创建 / 更新 | `createProvider` / `updateProvider`，IPC `provider:create` / `provider:update` | 入参加字段 + 校验 |
| 供应商列表与读取 | `listProviders` / `getProvider` | 行映射加字段 |
| 新建供应商对话框 | `renderer/src/components/settings/ProviderDialog.tsx` | 加输入（预览定） |
| 已有供应商 | `renderer/src/components/settings/ProviderSettings.tsx`、`stores/provider.store.ts` | 加输入（预览定） |
| 默认模型设置 | `renderer/src/components/settings/DefaultModelSettings.tsx` | 不改（不展示并发） |
| hub 快照 `providerRefs` | `hub/snapshot-builder.ts` | 不改（只取 platform 与 defaultModel） |
| 派发准入 | `router-service.ts` `routeDispatch` | 接入闸门 |
| 链表 | `agent/dispatch-registry.ts` | 出口监听、`queued` 标记、判死豁免 |
| 账本 | `agent/dispatch-task-ledger.ts` | 入队 / 启动两个投影、启动对账 |
| 生命周期服务 | `task/lifecycle-runs.ts` | 新增 `startRunFromQueue` |
| executor 拾取谓词 | `task/executor.ts:223` | 排除带标记的行 |
| 配额续跑的启动 | `task/executor.ts` `launch` 与 `admitOnce`、`task/runtime-init.ts`（装配） | 加让位判定与容量释放监听（5.12） |
| 泳道状态推送 | `LaneStatus`、`maybePushLaneStatus`、`stores/lane.store.ts` | 加 `queuePosition` |
| 在途面板 | `InFlightChain` → `InFlightChainView` → `InFlightPanel.tsx` | 加 `queued` 与位次 |
| 链卡与子 agent 条目 | `RunChainCard.tsx`、`SubAgentEntry.tsx`、`lib/sub-agent-entry.ts` | 位次文案（预览定） |
| 看板 | `ipc/board-columns.ts`、`lib/task-status.ts` | 不改（`assigned` 已在「排队中」列） |
| 重试 | `agent/llm-provider.ts` `fetchWithRetry` | 抖动 |
| 跨节点 | `hub/delegation-runner.ts`、`hub/remote-intervene-bridge.ts` | 不改（N4） |

## 附录 C：裁定记录

**用户裁定**

- U1 上限按供应商各一个数，不做全局共享。
- U2 走方案 1（派发准入闸门）。
- U3 配额续跑的派发也受上限约束，走轻量兜底（按数据库口径计数，不并入闸门队列）。

**控制方提出、用户未反对，按定案处理**

- P1 超出上限的派发排队，不拒绝。
- P2 队长自己的那一路不占名额（实际峰值约为 N+1）。
- P3 重试加随机抖动，与闸门一起做。

**控制方裁定（用户可否决）**

- C1 默认值 3；`0 = 不限制`；合法域 0–64。
- C2 排队行用 `routing_json` 的 `dispatchQueue` 键作标记，不新增列。
- C3 等待裁决 / 等待答复期间不让出名额。
- C4 重启后排队中的任务标失败并提示续派，不自动续排。
- C5 周期硬超时把排队时间算在内。
- C6 重试次数不增加，只加抖动。
- C7 界面只新增「位次」这一处信息，不加供应商并发汇总行。
- C8 设计文档放在 `docs/specs/`（项目现行约定；`docs/superpowers/specs/` 里是 9 月以前的旧稿）。
- C9 补位启动前先复核链仍在途，防止停止会话之后启动出没人管的回合。
- C10 位次变化即时推送，不受 5 秒节流窗约束。
- C11 子 agent 运行时被停止时，排队中的链显式标失败（未开始执行，可续派）。
- C12 有效在跑数取「闸门在跑集合」与「数据库口径」的最大值，不相加。

  > **实施期修订（DPC-R3）**：实施期改为并集——闸门在跑集合的大小 + 库口径里不在该集合中的轮数，闸门放行的链只数一次。详见附录 D。

- C13 续跑让位时行保持 `assigned`（看板显示排队中），不另设状态或位次。
- C14 executor 直接引用闸门模块；反向通知经监听注入，不成环。

**评审记录**：独立评审读稿（2026-11-28）提出 1 个范围问题（U3）、2 处现状描述有误、3 处实现时会遇到的竞态。控制方逐条读码核实，全部属实，已并入本文；U3 由用户裁定为轻量兜底（5.12）。

## 附录 D：实施期修订（2026-11-28 至 11-29）

实施过程中读码与评审发现的问题，由控制方裁定后对已批准的设计做了下列修订。每条都同步在对应的节里（引用块「实施期修订（DPC-Rn）」），此处汇总；正文保持设计评审时的原貌、未删改（§5.3 接口块内新增的四个成员已标注）。各条涉及的标识符、签名与文案以 `b0afba8f` 的源码为准逐项核过；提交号以 `git log 7c781a2d..b0afba8f` 为准。DPC-R15–R18 来自整分支评审（范围 `7c781a2d..72c5ca72`，结论 Critical 0 / Important 5 / Minor 12）之后的修复波，以修复波的代码为准（`608dd6c8` 代码与用例、`7132c654` 降级分支与上限调小的用例、`8bcf53f2` 在途视图不带键、`a8638a88` 账本与界面注释的用例）。修复波未处理的开放项见文末「已知遗留」。修复波复审又在修复后的代码上用探针复现了三个窄窗口残留（启动失败收口没有轮次守卫、补位复核的轮次比较对「句柄被容量驱逐后重新注册」无效、派发窗口内落定的链账本行不存在），经控制方裁定（Ruling FR-9）做了很小的补充修复 `4344a865`：DPC-R15 / R16 / R17 就地修订，各条内以「**补充修复**」标出，不另起编号。

| 编号 | 修订内容 | 来源 |
|---|---|---|
| DPC-R1 | **§5.3 接口**。闸门在设计的接口块之外新增四个成员：`isRunning(taskId): boolean`（该链是否在闸门「在跑」集合里——补位启动的复核消费）、`isQueued(taskId): boolean`（该 taskId 是否在某个供应商的排队队列里——`sweepOnce` 反向核对消费）、`queuedTaskIds(providerId): string[]`（某供应商的队列，按先进先出——位次推送消费）、`setQueueChangedListener(fn)`（`fn` 入参是该 providerId，传 `null` 注销；队列入队、出队、被移除之后通知，供位次推送）。`capFor(providerId)` 与 `countActiveDispatchRounds(providerId)` 随之公开。导出形态也与接口块不同：全部方法挂在单一对象 `dispatchGate` 上导出（不另导出同名顶层函数——`release` 这类泛名会污染调用方命名空间），顶层导出是 `dispatchGate` 对象本身、两个类型 `GateAdmitInput` / `GateAdmitResult`，以及 `DEFAULT_PROVIDER_MAX_CONCURRENCY` 与 `__resetDispatchGateForTest`；`countActiveDispatchRounds` 的公开签名只收 `providerId`，排除集合是模块内部的修正量、不进公开契约（见 DPC-R3）；`reconcile` 的入参收窄为 `Pick<DispatchRegistry, 'get'>`。接口块内已补上四个新成员 | 计划派单前的冲突扫描（`562876d9`——T6 的第 0 步复核与位次推送需要它们）；`isRunning` / `queuedTaskIds` / `setQueueChangedListener` 落在 `ed772ad1`，`isQueued` 落在 `beab4f26`（Task 6 的反向核对需要）；公开签名收窄见 `8881a1cc` |
| DPC-R2 | **§5.3 判定顺序**。在判定③之前先看该供应商的队列——队列非空时新来的直接入队尾（数据库口径先于补位下降时会出现「队列非空但判定③成立」的瞬态，这是不插队不变量的防御）；判定①同时扫队列——taskId 已在某队列里则返回 `{ queued: true, acquired: false, position }`，不重复入队（不变量 I2 的防御） | Task 3 评审（`4598b87b`） |
| DPC-R3 | **§5.12 有效在跑数**。从 `max(闸门在跑, 库口径)` 改为并集——闸门在跑集合的大小 + 库口径里 taskId 不在闸门在跑集合中的轮数（`countActiveDispatchRounds` 用 `NOT IN` 排除闸门在跑集合）。`max` 有两个方向的错：库口径大于闸门在跑时补位循环内超发；闸门里有等裁决的链（库行 `waiting_human`，不计入库口径）且同供应商有仅库口径的轮次时，实际负载被少数。补位循环改为「库口径只查一次 + 循环条件用实时的在跑集合大小」（对监听器的同步重入稳健） | Task 3 复审（`8881a1cc`、`e45682eb`） |
| DPC-R4 | **§5.5 归还**。`release(taskId)` 归还在跑的链时，这一次的补位与空位判断把该 taskId 排除在数据库口径之外——链落定时归还名额（`registry.settle`）先于账本落定（`ledgerSettleDispatch`），归还那一刻该链的库行仍是 `in_progress` + run `running`，不排除则补位判定永远等于上限；链落定后、账本行落定前公开的在跑数会暂时超限，这不是「超限」信号 | Task 3 评审（`4598b87b`） |
| DPC-R5 | **§5.3 监听器与供应商解析**。两类监听器（容量释放、队列变化）的调用都做异常隔离（`try/catch` + error 日志）——补位的调用栈接不住异常；`pump` 里先启动补位再通知。供应商解析抽到只依赖 `storage/db` 的叶子模块 `electron/src/main/agent/agent-model-ref.ts`（`resolveAgentModelRef(instanceId)`，返回 `{ providerId, modelName }`，成员行缺失返回 `null`），闸门的 `isBlockedForResume` 与 `spawn-helpers.resolveDispatchProviderId` 共用（原来两处逐字拷贝已漂移——闸门那份有降级、spawn-helpers 那份直接抛） | Task 3 评审（`4598b87b`） |
| DPC-R6 | **§5.6 排队标记的写入与出口**。设计只规定了标记的写入与「启动时清除」，漏了其余出口。补全：(a) 账本在「启动对账的排队段」「`ledgerFailDispatch`」「`ledgerCancelDispatch`」三处清除标记（私有函数 `stripDispatchQueueMarker`，经 `updateTask({ routingJson: withoutDispatchQueueMarker(…) })`，非 status 写）；(b) `ledgerInsertDispatch` 的 followup 复位补丁在该行带标记时追加去标记的 `routingJson`（不带标记时不加这个键——对存量行零行为变化）。标记的辅助函数放叶子模块 `electron/src/main/task/dispatch-queue-marker.ts`（`DISPATCH_QUEUE_MARKER` / `withDispatchQueueMarker` / `hasDispatchQueueMarker` / `withoutDispatchQueueMarker`，零 import——账本与 `lifecycle-runs.ts` 两侧共用，放进任何一边都会成环）。另一处与设计字面不同：新链入队的标记不是 `insertTask` 入参落列（`insertTask` 写侧只认 `routing` canonical、不透传 `routingJson`），而是 `insertTask` 之后紧接 `updateTask({ routingJson })`，两步在同一同步调用栈内、无「`assigned` 且无标记」的窗口 | Task 5 评审（`4cbcd79d`）；两步写入见 `b642928b`（实现者顾虑①，评审判成立） |
| DPC-R7 | **§5.4 补位启动的复核**。复核抽成私有方法 `recheckDispatchRound(taskId)`，在第 0 步与 `await ensureRunner` 返回之后各调一次；第二次不成立时直接返回（名额已由出口监听归还）。自动拉起是真实的进程拉起、可能耗时数秒，这段等待与微任务窗口同属「落定与启动的竞态」——等待期间链被停止 / 取消后，续体若不复核会经 `startRunFromQueue` 给已取消的行建 run、清 `errorMessage`、落 `startedAt`。已知残留：复核只认 taskId，窗口内同一 taskId 被 `dispatch_followup` 复用链时存在 ABA 残留（窗口只有拉起那几秒）——整分支评审在 HEAD 上复现，触发路径（用户停止 → 队长收到回执被叫起 → followup）是设计鼓励的自动序列，比「只有拉起那几秒」现实；已由 DPC-R17 修掉 | Task 6 评审（`2f28aaf8`） |
| DPC-R8 | **§5.4 降级**。`routeDispatch` 里解析供应商抛错时降级为 warn + `providerId = null`（不计数、不排队，与 `capFor` 的 fail-safe 同向——此时链已 `register`、锚点已维护，抛错炸掉派发的话链只能等三分钟心跳判死）；补位启动失败路径的 `deliverReceipt` 包 `try/catch` 只 warn（抛出会落进闸门 `launchQueued` 的 `.catch`，被记成语义不符的「闸门补位启动失败」） | Task 6 评审（`2f28aaf8`） |
| DPC-R9 | **§5.5 链表、§5.7 排队标记、§5.3 自愈**。(1) `clearQueued`（出队启动时）除了刷新 `lastHeartbeatAt`，也把 `startedAt` 刷成当前时刻——排队中的链 `startedAt` 是入队时刻，启动后在途视图会把排队时间算进「已运行」；`InFlightChainView.startedAt` 的语义是「本轮开始执行的时刻（排队链为出队时刻）」。(2) 链表的出口监听在注册表内部做异常隔离（`notifyExit` 的 `try/catch` + `logger.error`）；监听器签名是 `(taskId, exit: ChainExit)`，比设计多一个出口类别参数（`settle` / `user_stop` / `cancel` / `session_cancel` / `dead`）。(3) `register` 复用链时复位 `queued`——排队豁免是单轮瞬态，未排队直启路径不经过 `clearQueued`，不复位会把判死豁免泄漏进新轮。(4) `sweepOnce` 增加反向核对（在 `dispatchGate.reconcile` 之后、心跳判死之前）：链带 `queued === true` 却既不在任何供应商的排队队列里、也不在闸门的在跑集合里 → 清掉排队标记并打 warn——`sweepDead` 豁免带排队标记的链，闸门队列一旦丢了条目（例如补位启动在 `clearQueued` 之前失败、名额已归还但链仍在途且仍带标记），这条链永远不会被判死、周期永不能闭合；清掉之后正常的心跳判死在 3 分钟后接管。(5) `reconcile` 先丢弃在途已断的排队条目、再归还在跑条目——防中间态 `pump` 把注定丢弃的条目拉起 | Task 4 / Task 6 评审与派单裁定（`3e3cf779`、`beab4f26`） |
| DPC-R10 | **§5.8 文案定稿**。设计只给了建议文案与要点，实施期逐字定稿（以 `electron/src/main/agent/router-service.ts` 的字面量为准）。队长排队提示：`【系统提示】任务链 ${label} 已排队：${providerName} 的派发并发已满（${running}/${cap}），${位次}。有空位会自动开始，无需重发；结果到了系统会自动通知你。`——`label` 为 `${taskId}（${title}）`（title 修剪后为空时只用 taskId；taskId 经 `safeTaskIdText` 净化），位次 0 为「下一个开始」、否则「前面还有 N 个」，`providerName` 取 `getProvider(providerId)?.name ?? providerId`。排队链因「子 agent 运行时被停止」落定时的回执正文——system：`子 agent 运行时已被系统重启（${cause}），任务尚未开始执行。可用 dispatch_followup(${idText}) 续作。`；user：`用户已主动停止子 agent 运行，任务尚未开始执行。可用 dispatch_followup(${idText}) 续作。`。账本失败原因——system：`子 agent 运行时已被系统重启，任务未开始执行（可续派）`；user：`子 agent 运行时已停止，任务未开始执行（可续派）`。§5.7 收口表该行的账本落定经 `ledgerFailDispatch`（不是直调 `markTaskFailed`——前者顺带清排队标记）；排队链不先算 `toolCalls` / `changes` 再丢弃 | Task 6 派单裁定与修复轮（`beab4f26`、`2f28aaf8`） |
| DPC-R11 | **§5.9 界面、§5.2 设置界面**。(1) lane-status 同相位下位次变化即时放行，不受 5 秒节流窗限制（排队中的链没有心跳）；队列变化监听器只对 `queued === true` 的链推（入队瞬间账本行未落、标记未打，否则泳道头部会闪一帧 `active`）。(2) `InFlightChainView` 透出 `queued` / `queuePosition`。「没有位次」在两个载荷里统一为**不带键**（口径由 DPC-R18 定案）：在途视图对排队链只在位次是数字时带 `queuePosition`（`electron/src/main/agent/inflight-view.ts` 的条件展开），lane-status（`LaneStatus`）没有位次时不带这个键（`electron/src/main/agent/router-service.ts` `maybePushLaneStatus` 的条件展开）。修复波之前在途视图对排队链恒带键、位次未知时值为 `undefined`（键在、值是 undefined），与 lane-status 是两种编码并存。冷启动拉起子 agent 的那几秒里拿不到位次：两个载荷都是带 `queued` 而不带 `queuePosition` 键。界面一律用 `typeof === 'number'` 判断——防御性判定（只挡 `in` 会误判的「键在、值不是数字」与非数字脏值），没有位次时链卡徽标与面板都回落成「排队」。(3) 位次文案单源 `formatQueuePosition`（`renderer/src/lib/task-status.ts`）：`排队 · 下一个开始` / `排队 · 前面 N 个`，链卡徽标与在途面板共用；链卡在相位 `queued` 时不渲染计数块（无论有没有位次）；在途面板的排队行不显示「第 N 轮」与活动时间、保留时长与停止按钮，`queued` 优先于「等待授权」分支（排队链没有流，不可能在等授权）。(4) 设置界面：渲染层常量与转换放 `renderer/src/lib/provider-concurrency.ts`（校验只在主进程，渲染层只做转换——数字输入框的原生校验会先把 65 这类值拦下、主进程收不到，所以用文本框 `type="text" inputMode="numeric"`，不设 `min` / `max` / `step`）；`types.d.ts` 的 create / update 入参补可选的 `maxConcurrency`（`number` 或 `null`）；已有供应商的并发上限单独保存只送 `{ id, maxConcurrency }`（不带表单草稿，值没变不提交）；该字段的校验错误内联显示在字段下方（`role="alert"`），其他保存错误仍走 `alert`；被拒后输入框回到库里的值。界面定值出自用户确认过的预览与定值清单（`.omo/previews/2026-11-28-dispatch-provider-concurrency.html` 与同目录的 checklist，不入库）；class 串按集合核对、不要求连写顺序。对话流里的子 agent 条目（`SubAgentEntry`）本次不带位次 | Task 7 / 10 / 11 及其评审（`8065e416`、`169796cd`、`934d0f4a`、`d16a08d9`、`b0afba8f`）；(2) 的编码不一致由 Task 11 复审指出 |
| DPC-R12 | **§5.12 executor 的落点**。让位判断放在 `launch` 里 `validateTarget` 之后、会话车道检查之前，条件为「`assigneeAgentId` 非空 且 `origin === 'dispatch'` 且 `isQuotaResumePending(task.id)` 且 `dispatchGate.isBlockedForResume(task.assigneeAgentId)`」（最贵的查询放最后；让位判定到 `startTask` 事务之间没有 `await`）；`dispatchGate.pumpAll()` 在 `admitOnce` 的 `try` 块内、循环之后；`dispatchGate.setCapacityFreedListener(() => notifyExecutor())`。与设计一致，记录落点。既有弱点（非本设计引入，留待后续）：`admitOnce` 在飞时来的 `notify()` 会丢失——100ms 去抖后 `admitOnce` 因 `admitting` 直接返回且不重排，最坏等 30 秒兜底扫描；新的容量监听继承了这个弱点 | Task 8（`9f862faf`；端到端用例 `714fcb68`） |
| DPC-R13 | **§5.10 抖动**。`delay = Math.floor(base / 2 + rand() * base / 2)`（向下取整到毫秒——`sleepAbortable` 以毫秒为单位，不取整的话假时钟断言会受小数影响）；随机源可经 `__setRetryJitterForTest` 注入（默认 `Math.random`，每次重试各取一次）；`Retry-After` 仍取 `max(抖动后的 delay, min(retryAfter × 1000, 60 秒))` | Task 9 及其评审（`2be6d8f5`、`6fed8b84`、`67160a9a`） |
| DPC-R14 | **测试落位与计划的差异**。与计划不同的落位：lane-status 位次的三条用例在 `electron/tests/agent/dispatch-provider-gate.test.ts`（计划写的是 `lane-status.test.ts`——那里的夹具没有供应商与上限，为这几条用例再造一套是重复劳动）、在途视图的一条在 `electron/tests/agent/interrupt-ipc.test.ts`；renderer 与主进程文案一致性的契约测试在 `electron/tests/agent/provider-max-concurrency-contract.test.ts`。另有配套的测试隔离：闸门状态纳入全局 `beforeEach` 重置（`electron/tests/setup/user-data-isolation.ts`）。分支新增与追加的测试文件、各自覆盖的主题见下表 | Task 7 / 10（`8065e416`、`169796cd`）；测试隔离 `754324b1` |
| DPC-R15 | **§5.4 启动失败的语义（对既有失败语义的有意变更）**。`executeTask` 抛错（未排队分支与补位路径第 5 步）不再只是归还名额：运行时根本没收到任务（抛错主站点在 `warmPool.acquire`，早于 `child.send`——已读码核实），链立即以 `failed` 落定、账本行投影 `failed`、推泳道终态、经统一投递投递回执——与「runner 不可用」路径同一个收口（私有方法 `failDispatchRoundOnStartError`，补位启动的「runner 不可用」分支一并复用；回执正文 `【系统回执】子 agent 未能启动，任务未执行。原因：${reason}` 与账本 `errorMessage` 沿用那条路径的现成文案，`reason` 即抛出的错误消息）。名额由落定触发的出口监听归还，不手写 `release`——落定是唯一归还点。未排队分支本轮的失败仍原样上抛（`routeEvent` 的边界照旧记「RouterService 路由失败」，留痕不变）；补位路径不上抛（抛出会落进闸门 `launchQueued` 的 `.catch`，被记成语义不符的「闸门补位启动失败」）。**补充修复（`4344a865`，修复波复审残留①——修复波自己引入的退化）**：修复波原先的论证只写了「手写的 release 在『抛错前链已被同 id 的新一轮复用』时会错误放掉新轮的名额」，不完整——同一个情形下 `settle(taskId, 'failed')` 落定的是此刻占着这个 taskId 的**新一轮**。「第一轮 `executeTask` 挂住 → 取消 → followup → 第二轮启动成功 → 第一轮才 reject」时，迟到的 reject 把第二轮落成 failed、名额放掉、队长收到「第 2 轮已失败」，第二轮之后的回执全被幂等门忽略（修复前同一交错只是多放一个名额）。现在收口带轮次 / 句柄守卫：两个调用点（未排队分支、补位路径第 5 步）在 `await executeTask` 之前记下链身份，`failDispatchRoundOnStartError(taskId, reason, launch)` 发现链已不是那一轮时只记 info、**不落定、不归还、不投递**并返回 false——未排队分支不上抛、补位路径不记 error（对新一轮都是误报）；补位启动的「runner 不可用」分支紧跟复核、无 await，传入同一身份只为统一。守卫同时比轮次与句柄对象身份（理由见 DPC-R17 的补充修复：只比轮次对「句柄被容量驱逐后重新注册」无效）。为什么改：这条路径的后果因本功能而变重——抛错后链留在途、账本行（`in_progress` + running run）仍被数进在跑数，实际容量要等约三分钟心跳判死才腾出来，排队链还要再等一次 `pumpAll`；三分钟后队长收到的归因是错的（「心跳超时，判定无响应」）；设计自己的论证是「队长永远看不到失败 = 不可接受」。「保持现状」是计划作者为限制范围写下的约束，不是用户的要求。代价：若将来 `executeTask` 在 `child.send` 之后也可能抛错，链会被提前落成失败、子 agent 之后的回复被忽略——现在不会 | 整分支评审 Important 3（台账 269 / 273；控制方裁定 FR-3，解除计划「保持现状的失败语义」约束）；修复波 `608dd6c8`；补充修复 `4344a865`（复审残留①，控制方裁定 FR-9） |
| DPC-R16 | **§5.4 `routeDispatch` 的 await 窗口复核**。`collectRecentSessionImages` 的 `await` 之后、`admitOrEnqueue` 之前复核链仍在途（`dispatchRegistry.get(taskId)?.status === 'in_flight'`），不成立直接返回：不准入、不提示队长（info 日志「派发路由期间链已落定，放弃」）；不调 `release`（什么都还没进闸门）、不再推 lane-status（取消路径已推过终态）。为什么：本设计把账本投影挪到准入判定之后（排队 / 直启两种投影取决于准入结果），`register` 与 `admitOrEnqueue` 之间这次异步读库的窗口内，`stopAll` / `endCycle` / `cancelChain` / 判死落定链时投影不到行——排队形态留下 `assigned` + `dispatchQueue` 标记的僵尸行（看板永久「排队中」、队长被告知「已排队」，要等下次重启的对账才被标 `failed`，理由还是误导的「应用重启时任务仍在排队」），直启形态给已取消的行建 run 并启动（会话已被用户停掉、子任务却跑起来——base 上就有的孤儿执行，本分支没引入但也没挡）。账本行的结局——**补充修复（`4344a865`，修复波复审残留③）**：修复波取「不存在」（取消路径的 `ledgerCancelDispatch` 在窗口内执行时行还不存在，续体直接返回），副作用是 `cancelChain` 变体的周期闭合判定每次必打一条措辞误导的 warn（`cycle-guard` 的「账本投影缺口」，不楔死周期）、重启后运行面板留一张「排队 · 未知成员」的链卡（周期锚点含该 taskId 但没有任务行）。现在返回之前按链的终态补投影（私有方法 `projectChainSettledDuringRoute`）：**先**用 `ledgerEnqueueDispatch` 建出「从未执行」的行（`assigned` + 标记、不建 run、不设 `startedAt`；followup 复用链走它的复位分支），**再**按终态走出口投影——`cancelChain` / `stopAll` / `endCycle` / `abort_dispatch` → `ledgerCancelDispatch`（行 `cancelled`，与正常路径下排队链被取消逐列一致）；子 agent 运行时被停止 / 重启（`settleChainsOnAgentStop`）→ `ledgerFailDispatch`（行 `failed`，可续派原因与正常路径的文案单点同源）。不用 `ledgerInsertDispatch`：它会给一条从未执行的链建 run #1、写 `startedAt`、发 run 生命周期事件、占一次 `max_runs` 预算，与正常路径下被取消 / 判失败的排队链形状对不上；反过来先调出口投影则行还不存在，仍是投影缺口。未识别的终态——句柄落定即被容量驱逐（读不到终态）、settle 出口（上一轮迟到的回执）、任务级取消 / 暂停（账本由调用方权威落定）——不投影、记一条 warn，不猜。这里只补账本：回执由出口在窗口内投过（`cancelChain` 与子 agent 停止两处投递，其余出口本来不投），lane-status 出口已推过终态，闸门里从来没有这条链。**已知残留**：会投递回执的出口落在窗口内时，出口叫起队长那一刻的周期判定（`wakeForReceipts` 开头）仍在续体补出行之前——行要到路由续体恢复才落（窗口来自 `register` 与准入之间的一次 `await`），那一条「账本投影缺口」warn 仍在；补出行之后再判定读得到行，不再有。窗口内同一 taskId 被 followup 复用的 ABA 理论上同样存在，但 `routeDispatch` 的窗口只是一次读库、而 followup 需要队长的一个模型回合，实际到不了——未加轮次比较 | 整分支评审 Important 1（探针 A / B 在 `72c5ca72` 上复现；控制方裁定 FR-1）；修复波 `608dd6c8`；补充修复 `4344a865`（复审残留③，控制方裁定 FR-9） |
| DPC-R17 | **§5.4 补位启动的第二次复核比较轮次**。`startDispatchRound` 在 `await ensureRunner` 之前记下链身份，第二次复核要求**同一个句柄对象且轮次相等**（修复波只比轮次，补充修复加上句柄对象——见本条后半）；`recheckDispatchRound(taskId, launch?)` 拆成三种情况：链已不在途 → 归还名额（幂等，出口监听可能已还过）；同一 taskId 已不是启动时记下的那一轮（ABA）→ **只返回、绝不 `release`**（那个名额 / 队列位属于新一轮；也不得 `throw`——会落进闸门 `launchQueued` 的 `.catch`，按 taskId `release`，同样放掉新轮的名额）；链仍是那一轮但名额已不在 → 放弃本轮启动。为什么：DPC-R7 记录的 ABA 残留被整分支评审在 HEAD 上复现——冷启动等待期间用户停掉排队链、队长收到「被用户停止」被叫起、立刻 followup 同一 taskId，旧续体恢复后第二次复核在新一轮的名额上通过，用**第一轮的 TaskConfig** 把第二轮再跑一遍（子 agent 收到两份 task-config，先回来的回执落定第二轮，另一份成为无人认领的幽灵回合，照样消耗模型额度、照样可能改文件）。回归锁专留一组「此时再派一条仍应排队」的断言，抓「复核失败即 release」这种修错的方向。**补充修复（`4344a865`，修复波复审残留②）**：只比轮次不够——注册表有已落定容量上限（`CHAIN_SETTLED_CAP = 64`，全应用共用），排队链落定的瞬间若已落定条目超限且它是按插入序最旧的，句柄立刻被删；之后 followup 同一 taskId 走的是「新建句柄」，`round` 从 1 重新起算，与 `roundAtLaunch`（1）相等，轮次比较通过，原 ABA 在这个 compound race 下原样复现（复审探针 E-ABA：新 runner 的 `executeTask` 被调 2 次）。现在记下的是链身份（`DispatchRoundIdentity` = 轮次 + 句柄对象本身），两个条件互补：原地复用时对象相同、轮次变；驱逐重建时对象不同、轮次可能相同 | 整分支评审 Important 2（台账 275；探针 ABA 在 `72c5ca72` 上复现；控制方裁定 FR-2）；修复波 `608dd6c8`；补充修复 `4344a865`（复审残留②，控制方裁定 FR-9） |
| DPC-R18 | **§5.9 两个载荷对「没有位次」统一为不带键**。`listInFlightViews` 对排队链按「位次是数字才带 `queuePosition`」条件展开，与 lane-status 同口径（DPC-R11 (2) 记录的不一致就此消除）。为什么：可选字段「键在值空」在 IPC 序列化与两套类型声明（主进程返回值 ↔ `types.d.ts`）之间最容易走样，不带键是 `queuePosition?: number` 的自然形态；两个 renderer 消费方本就按 `typeof === 'number'` 判断、不受影响。配套：`types.d.ts` 的字段注释改准（只在 `queued` 为 true 且位次已知时出现），`interrupt-ipc` 补「位次未知时不带键」，链卡与在途面板的注释改准（`typeof` 是防御性判定——只挡 `in` 会误判的「键在、值不是数字」与非数字脏值）并各补一条不带键的真实形态渲染 | 整分支评审 Minor 1 与控制方补充 2（控制方裁定 FR-6）；修复波 `8bcf53f2`，注释与用例 `a8638a88` |

**DPC-R14 附表：分支新增 / 追加的测试文件与覆盖的主题**（范围 `7c781a2d..b0afba8f`，经 `git diff --name-status` 核对）

| 测试文件 | 状态 | 覆盖的主题 |
|---|---|---|
| `electron/tests/agent/dispatch-concurrency-gate.test.ts` | 新建 | 闸门单测：四步准入、先进先出、供应商隔离、上限变更、队列非空不插队、`release` 排除刚落定的链、并集口径与补位循环（一次补位多条、对重入稳健）、监听器异常隔离、`reconcile` 自愈、`isRunning` / `isQueued` / `queuedTaskIds` / 队列变化监听、`agent-model-ref` 叶子模块 |
| `electron/tests/agent/dispatch-provider-gate.test.ts` | 新建 | `routeDispatch` 接入闸门的集成：6 条派发 3 启 3 排队、队长的排队提示（逐字形状）、取消 / 停止会话 / 周期结束的收口、补位时 `ensureRunner` 失败、自动拉起之后再次复核、`executeTask` 抛错的两条路径、`settleChainsOnAgentStop` 的排队链文案、`sweepOnce` 的自愈与反向核对、入队瞬间不闪相位、lane-status 位次推送 |
| `electron/tests/agent/provider-max-concurrency-contract.test.ts` | 新建 | 主进程校验文案与 renderer 常量逐字一致的契约锁 |
| `electron/tests/storage/migration-088-model-providers-max-concurrency.test.ts` | 新建 | 迁移 088 的注册、nullable 列、边界值往返 |
| `electron/tests/task/dispatch-queue-marker.test.ts` | 新建 | 排队标记的合并 / 去除 / 判定（脏数据不抛、按键的解析结果判定而非字符串包含） |
| `renderer/src/lib/provider-concurrency.test.ts` | 新建 | `toMaxConcurrencyInput` 与 `isMaxConcurrencyError` |
| `electron/tests/agent/dispatch-registry.test.ts` | 追加 | 出口监听（五个出口 / 非出口 / 异常隔离 / 注销）与排队标记（`markQueued` / `clearQueued` / 判死豁免 / `register` 复位） |
| `electron/tests/agent/interrupt-ipc.test.ts` | 追加 | 在途视图透传 `queued` / `queuePosition` |
| `electron/tests/agent/llm-provider-retry.test.ts` | 追加 | 重试抖动：默认随机源、逐档区间、Retry-After 仍生效、多路不同拍 |
| `electron/tests/agent/provider-crud.test.ts` | 追加 | `maxConcurrency` 的 CRUD 与 `parseMaxConcurrency` 校验（非法值在写库源头拒绝） |
| `electron/tests/agent/provider-ipc-handlers.test.ts` | 追加 | `provider:update` 非法值 reject、`provider:list` 透出字段 |
| `electron/tests/task/boot-reconcile-interrupt.test.ts` | 追加 | 启动对账的闸门排队行与出口清除（后果 A / B） |
| `electron/tests/task/dispatch-task-ledger.test.ts` | 追加 | 入队 / 启动两个投影、标记的出口清除、不带标记行的零行为变化锁 |
| `electron/tests/task/executor.test.ts` | 追加 | executor 排除带标记的排队行；配额续跑让位（含三个续跑分批启动的端到端） |
| `electron/tests/task/runtime-init-quota.test.ts` | 追加 | 容量释放监听接到 `notifyExecutor` |
| `renderer/src/components/im/InFlightPanel.test.tsx` | 追加 | 在途面板的排队行：位次、无位次回落、优先于等待授权、不显示活动时间 |
| `renderer/src/components/im/RunChainCard.test.tsx` | 追加 | 链卡位次徽标、相位 `queued` 不渲染计数块 |
| `renderer/src/components/settings/ProviderDialog.test.tsx` | 追加 | 新建对话框的并发上限：留空 / 数值 / 内联错误 / 其他错误走 alert / 清除时机 |
| `renderer/src/components/settings/ProviderSettings.test.tsx` | 追加 | 已有供应商的并发上限：失焦 / 回车保存、只送该字段、被拒回原值、占位、不在表单里 |
| `renderer/src/lib/task-status.test.ts` | 追加 | `formatQueuePosition` 逐字 |
| `renderer/src/stores/lane.store.test.ts` | 追加 | `queuePosition` 进四值去重 |

只补夹具或配套、不含本功能的用例的测试文件：`electron/tests/agent/router-dispatch-images.test.ts`（partial mock 补 `resolveDispatchProviderId`）、`electron/tests/storage/087-momo-acceptance-tools.test.ts`（迁移链末位哨兵随 088 移交）、renderer 的 `DefinitionEditor` / `EnablePresetDialog` / `MemberEditDialog` / `ProviderModelPicker` / `ProviderMissingBanner` / `ProviderStep` / `ResourceDetail` / `DefaultModelSettings` / `ProviderDialog.preset` / `MainShell` 十个测试文件（供应商夹具补 `maxConcurrency: null`，`7edfc766` / `bd6eb946`）。

**修复波追加的用例**（`608dd6c8` / `7132c654` / `8bcf53f2` / `a8638a88`，对应 DPC-R15–R18 与 Important 4 的错误路径专项用例）：

| 测试文件 | 追加的用例 | 对应 |
|---|---|---|
| `electron/tests/agent/dispatch-provider-gate.test.ts` | `routeDispatch` 的 await 窗口内 `stopAll`（供应商被别的会话占满 / 同会话名额空出两种形态）与 `cancelChain`：不准入、不提示队长（账本行的结局随补充修复改为按终态投影，见下表）；补位启动的 ABA（旧续体放弃、新轮的名额不被放掉）；`executeTask` 抛错后立即落定（新增一条 + 既有两条追加断言，含「补位路径不上抛」的锁）；供应商解析抛错 / 补位失败路径回执投递抛错 / `sweepOnce` 自愈段抛错三条专项用例（日志用 spy 截获并静音） | DPC-R16 / R17 / R15；Important 4 |
| `electron/tests/agent/dispatch-concurrency-gate.test.ts` | 三个 catch 的降级方向——上限查询失败按 3、计数查询失败按 0、供应商解析失败按不让位（各带准入后果，方向不改行为，catch 旁注明理由）；上限调小后队列等到在跑数降下来才补位（§7.1 的后半句：3 → 2 落定 2 条后启动；3 → 1 要等 3 条都落定——有效在跑数降到上限以下才有空位，按不变量 I1） | Important 4；§7.1 |
| `electron/tests/agent/interrupt-ipc.test.ts` | 排队链位次未知时不带 `queuePosition` 键 | DPC-R18 |
| `electron/tests/task/dispatch-task-ledger.test.ts` | followup 复位去标记的真分支（入队后不经任何出口直接 followup → 标记清掉、其余键保留）；零行为变化锁的夹具换成带空白的 JSON（拦得住「无条件加键」的重新序列化） | 台账 236 / 237 |
| `renderer/src/components/im/RunChainCard.test.tsx`、`InFlightPanel.test.tsx` | live 载荷 `phase: 'queued'` / `queued: true` 且不带 `queuePosition` 键的渲染（链卡 / 在途面板）；显式 `queuePosition: undefined` 的防御性夹具保留 | DPC-R18；台账 364① |

**补充修复追加的用例**（`4344a865`，文件 `electron/tests/agent/dispatch-provider-gate.test.ts`，31 → 40 条；修前 12 条红——含收紧的 3 条窗口用例，修后全绿）：

| 用例 | 对应 |
|---|---|
| 启动失败的轮次守卫三种形态：`executeTask` 挂起期间「取消 + followup 同一 taskId」之后第一轮迟到的 reject 被忽略——未排队分支（不落定、不放名额、不告警、不上抛）、补位路径第 5 步（不记 error）、句柄被容量驱逐后轮次从 1 重新起算（只比轮次拦不住，须比句柄对象） | DPC-R15 的补充修复；复审残留① |
| 补位启动的 ABA（句柄被容量驱逐）：排队链落定即被驱逐、followup 新建句柄轮次从 1 起算——旧续体仍放弃，新轮的名额不被放掉 | DPC-R17 的补充修复；复审残留② |
| await 窗口内账本投影的终态分类：三条既有窗口用例收紧为「行存在且为 `cancelled`、无 run、`startedAt` 空、标记已清」；窗口内取消的行与正常路径取消的排队行逐列一致；子 agent 运行时被系统重启 / 被用户停止 → 行 `failed`（可续派原因逐字）；未识别的终态（settle 出口、句柄已驱逐）不投影、记一条 warn | DPC-R16 的补充修复；复审残留③ |
| 窗口内出口自己那一条「账本投影缺口」warn 的如实锁（`expectOnlyInWindowGapWarn`）：恰好 1 条且是唯一的 warn；续体补出行之后再判定不再有 | DPC-R16 的已知残留 |

### 已知遗留（未修，记录在案）

整分支评审（范围 `7c781a2d..72c5ca72`）分诊为「记入已知限制」的开放项，修复波未处理；末四条来自修复波之后——台账 239、补充修复 `4344a865` 没有关掉的一个残留，以及它的复审留下的两条。都不破坏不变量 I1–I6；按对用户的影响排序：

- **续跑行与闸门队列之间不保证先来后到**。配额续跑走轻量兜底（§5.12，用户裁定 U3）——不并入闸门队列、只按数据库口径计数。数据库口径下降后的瞬态里（续跑落定到下一次 `admitOnce` / `pumpAll` 之间），到点的续跑行可以先于更早排队的派发拿到名额。方向保守（不超发），只是不公平。
- **供应商被删除 / 成员换供应商时，排队条目留在旧供应商的队列**。队列按入队那一刻的 `providerId` 归账，之后的变更不迁移条目：补位按旧供应商的上限，排队提示用的是入队时的供应商名。保守不超发；条目在旧队列轮到自己时照常启动，被取消时照常出队。
- **`ledgerStartDispatch` 投影失败时链照跑、行停在 `assigned` + 标记**。账本韧性纪律（投影失败只 warn、不阻塞启动）的直接后果，例如任务 `max_runs` 用尽时 `startRun` 抛错。executor 的拾取谓词排除带标记的行，行不会被误拾起；但泳道相位与看板按行状态显示「排队中」而任务实际在跑，链的完成回执也投影不上（`submitRun` 要求有活动 run），行要等重启对账才被标 `failed`——理由还是「应用重启时任务仍在供应商并发队列中」，与事实不符。直启路径的 `ledgerInsertDispatch` 失败是同一族形态（行根本不落）。
- **`settleChainForTaskUserAction` 作用于排队链时回执文案不贴切**。任务级取消 / 暂停一条排队中的链（行 `assigned`、从未执行）时，回执写「截至取消已产出文件变更 0 处…产出已落盘」；行上的 `dispatchQueue` 标记也不清（无害——终态行复活只能经账本，账本的 followup 入口会清掉）。本分支未改这条路径，§5.7 的收口表也没列它。
- **不经账本的取消路径会留下带标记的 `cancelled` 行**。用户侧取消（`cancelTask` 直接调 `markTaskCancelled`）与分组归档级联不经过 `ledgerCancelDispatch`，闸门排队行走这两条路时标记留在行上。无害：executor 与启动对账只看 `assigned` / `session_queued`；followup 复活时账本的兜底会清掉。
- **排队标记的识别口径不一致**（台账 239）。executor 的拾取谓词与启动对账的排队段按字符串包含识别标记（`routing_json LIKE '%"dispatchQueue"%'`），账本的 `hasDispatchQueueMarker` 按解析识别（是 JSON 对象且**有自己的** `dispatchQueue` 键，值里的字面出现不算）。两者只在 `routing_json` 的文本里出现带引号的 `"dispatchQueue"`、而它不是顶层对象自己的键时分歧——例如某个字符串值恰好是 `dispatchQueue`、嵌套对象里带这个键、数组或非法 JSON：前两者把行当排队行（executor 不拾起、重启对账标 `failed`），后者不当（出口不清标记）。账本写入的标记形状由 `tests/task/dispatch-queue-marker.test.ts` 锁死，正常数据不会出现这种值。
- **派发路由的读库窗口内被取消的链，窗口内那一条「账本投影缺口」告警仍在**（补充修复 `4344a865` 的已知残留）。`routeDispatch` 在 `register` 与准入之间有一次 `await`；窗口内取消单链（`cancelChain`）或子 agent 运行时被停止时，出口投递回执叫起队长，`wakeForReceipts` 开头的周期判定跑在路由续体补出账本行之前——行要到续体恢复才落。后果只是日志：每次这样的取消最多一条措辞误导的 warn（`cycle-guard` 按已表态处理，不楔死周期）；补出行之后再判定读得到行，重启后也不再留链卡。要彻底去掉得让账本行先于那次 `await` 落地（改动主派发路径的账本顺序与行形状）或给句柄加「账本已投影」标记供周期判定识别——都超出补充修复的范围，控制方已裁定不再追修、记入已知限制（留作后续 chore）。
- **取消与句柄驱逐同时落在读库窗口内时，账本行仍不会补出**（补充修复复审的残留）。补充修复按句柄的终态补行；句柄若已被注册表的已落定容量上限（`CHAIN_SETTLED_CAP = 64`）驱逐——该链落定时已落定条目超过上限且它是最旧的一条——早返回处读不到句柄，按「未识别终态」处理：不投影、记一条 warn。后果与修复前同族但轻得多：看板上没有这次派发的记录，重启后运行面板可能留一张「排队 · 未知成员」的链卡。触发条件是一次异步读库的窗口乘以驱逐条件。
- **子 agent 运行时被停止恰好落在读库窗口内时，回执正文与账本原因对不上**（既有行为，修复波之前就这样）。出口（`settleChainsOnAgentStop`）在路由续体补行之前就投递了回执，那时账本行不存在，回执用的是在跑链的变体（带「产出已落盘」字样）；续体随后把行落成 `failed`「未开始执行」。两者都表明任务没有执行，只是措辞不一。顺手修法是让 `settleChainsOnAgentStop` 把「账本行不存在」也当作从未执行——留给后续。
