# 2026-11-22 主/子 Agent 调度线性化设计（dispatch 调度 v2）

> 状态：待评审 ｜ 依据：`docs/analysis/2026-11-22-agent-dispatch-scheduling-analysis.html`（S00971840 实证取证 + 业界对照 + 决议记录）
> 关联现行设计：`2026-08-31-agent-team-session-redesign.md`（v25 agent 域）、`2026-11-13-task-human-loop-lifecycle-design.md`（任务生命周期 v2）

---

## 0. 背景与问题

真实会话 S00971840《发票智能制证 mcp 工具》（76 分钟，队长 + 7 成员，6 个 dispatch 链）暴露四类症状：会话列表被打「失败」标签、过程非线性不可读、子 agent 直连用户提问（用户盲选）、子 agent runtime 反复「重启」。实证结论（详见分析文档）：

| 根因 | 机制 | 症状 |
|---|---|---|
| **A 生命周期错配** | runtime 回合制（回合结束即 exit(0)）vs 任务制 dispatch；判死规则「runtime 先退 = 失败」（`stream-relay.ts:251` / `agent-runner.ts:923`） | 4/4 failed 全是误分类；上下文随进程蒸发；「重启」观感 |
| **B 双决策者** | `request_human`（`task-tools.ts:844`）允许子 agent 直连用户；队长纪律又要求「不轻信汇报自行核查」 | 同一裁决双线；用户 24s 盲选；提问竞态杀任务（18:02:47→18:03:23 实录） |
| **C 单一时间线 + 系统消息风暴** | 并行在途链的进度分段（每链每 2min）/回执/止损指令全部平铺顶层时间线 | 85 条顶层消息 40+ 条系统消息，过程不可读 |

业界对照（Claude Code / Codex / OpenCode）的共同共识：子 agent 不裸问用户、父转录强制线性、状态持久可恢复、并行显式受控。本设计据此对 momo-studio 调度域做线性化重构。

## 1. 目标与非目标

**目标**：
1. 消除回合边界竞态——假失败归零，需裁决/等人期间上下文零重建
2. 提问权收敛——用户只与队长对话；子 agent 的疑问经队长中转（拍板或代问）
3. 协作会话呈现线性化——顶层只留用户/队长/里程碑，过程细节按链分泳道
4. 看板回归用户语义——dispatch 簿记行默认隐藏；重派复用 chain，不再碎片化产数据

**非目标**：
- 不改快速会话（单 agent 直聊）行为
- 不改 hub 跨节点协议（delegation-sync 权威镜像豁免路径不动，无协议 bump）
- 不改任务十一态状态机本体（仅增 `task_runs.outcome` 细分列）
- 不做多会话并行 UI 重构、不做历史数据回填

## 2. 决议记录（2026-11-22 定案）

| # | 决策点 | 决议 |
|---|---|---|
| ① | 线性化目标 | **B 呈现线性化**：保留并行执行，视图按任务分泳道，系统消息归泳道 |
| ② | 提问归属权 | **A 禁止子→用户**：子 agent 只能向队长返回「需裁决」；队长拍板或代问 |
| ③ | runtime 生命周期 | **A 任务期常驻**（per-agent 在途常驻；实测 70–100MB/进程；空闲 10min 优雅退出；全局上限 4；WarmPool K 2→1） |
| ④ | 失败语义 | **分层收窄**：failed 仅 infra 异常四类；「无消息不再推死」；budget/superseded 独立结局 |
| ⑤ | 系统消息 | **泳道归属 + 状态行降噪**：进度分段改为泳道头部实时状态行（默认开） |
| ⑥ | 看板承载 | **甲+乙**：看板默认只显示用户语义任务；chain 逻辑身份——重派 = 同任务新 run |

## 3. 术语与现状坐标

| 术语 | 含义 | 现状代码坐标 |
|---|---|---|
| 链（chain） | 一次 dispatch 逻辑工作项：首轮派发 + N 次 followup 轮 | `dispatch-registry.ts`（内存链表） |
| followup | 同 taskId 下一轮派发（权威复位，`history_prefix` 重建上下文） | `dispatch-task-ledger.ts:75-96`、`agent-runner.ts:104`（`executeFollowup`）、`router-service.ts:656`（`isFollowupRound`） |
| PM / 队长 | 团队 leader agent；回执在 PM 空闲边沿投递（一回合一条） | `router-service.ts` `markPmIdle` / `takeNextDeliverable`（`dispatch-registry.ts:429`） |
| 判死 | 把在途链写成 failed 的推理 | `stream-relay.ts:251`、`agent-runner.ts:923`（exit 推理）；`dispatch-registry.ts:464`（sweepDead 心跳） |
| 启动对账 | 应用重启后处置在途链 | `dispatch-task-ledger.ts:331`（现判死「应用重启，编排链丢失」） |
| 进度分段 | 每链每 2min 顶层系统消息 | `router-service.ts:985` `maybeEmitProgressSegment` |
| 子 agent 标志 | ToolContext 已注入 `taskId`（task-driven 派发）与 `parentStreamSessionId` | `tools/types.ts:21/47` |
| 链内消息归属 | 链内子 agent 流行与 followup user 行均带 `messages.task_id` | `sub-history-reconstructor.ts:16-20`（生产现状契约） |

## 4. 执行层：runtime 任务期常驻

### 4.1 常驻规则与状态机

AgentRunner 的 runtime 生命周期由「回合制」改为「任务期制」：

```
回合结束（final 已投递）
  ├─ 该 assignment 无在途链且无等待链 → 按现状退出（WarmPool 归还/exit）
  └─ 存在在途链或等待链（waiting_human / waiting_leader）
      → runtime 转入 standby（不退出，等下一个 kickoff）
standby 期间收到 followup / 答复注入 → 原进程直接续跑（上下文零重建）
```

- 常驻粒度 **per-agent**：同一 agent 多链在途共享一个常驻 runtime（现状本就串行排队执行，语义不变）。
- 队长 runtime 同规则：会话有在途链 → 队长回合结束后 standby（回执唤醒零冷启动）。
> 实施裁定 4（2026-11-22）：队长常驻缓期至 P2——P2 裁决协议本就重塑 PM 唤醒流；P1 交付子 agent 侧常驻，PM 回合冷启动（200-500ms / Windows ~11s）无正确性损害。

### 4.2 保险丝

| 保险丝 | 参数 | 行为 |
|---|---|---|
| standby 空闲超时 | 10min 无事件 | 优雅退出（exit 0）；等待链**保持等待态不判死**；后续 followup 走冷启动 + `history_prefix` 重建（降级但正确） |
| 全局常驻上限 | 子 agent 常驻 runtime ≤ 4，**按常驻进程计数（active / standby / waiting 均计，队长不占额度）** | 第 5 个 agent 的 dispatch：链保持 in_progress 排队，槽位释放后 scheduler 拉起；lane-status 显示「排队」 |
| WarmPool | K 2→1 | 常驻消灭了每回合 spawn（池存在的主因）；保留 1 个预热位对冲新链冷启动（Windows 实测 spawn ~11s） |

内存预算（实测依据）：Electron node 模式 + better-sqlite3 + 真实库代理测量 67MB，工程外推 70–100MB/进程；S00971840 型会话（队长 + 1 个子 agent 常驻）≈ 140–200MB，低于现状 WarmPool 8 成员 × K2 空闲预热的理论水位。

### 4.3 判死收敛（决议④核心）

**删除**「runtime 退出 → 在途链判死」推理（`stream-relay.ts:251`、`agent-runner.ts:923` 两个写入口重构）。退出事件的新判定：

| 退出情形 | 判定 |
|---|---|
| exit(0)，无 active round（standby/正常收尾） | 无操作 |
| exit(0)，有 active round（理论不应发生的防守路径） | 链不落终态；按 4.4「中断续派」处理 + warn 日志 |
| exit ≠ 0 / 信号，有 active round | **infra_crash** 判死该 round 所属链 |
| exit ≠ 0，无 active round | warn 日志；等待链不受影响 |

判死仅存四条路径（决议④）：**infra_crash**（如上）、**infra_heartbeat**（sweepDead 心跳冻结，保留）、**infra_handshake**（runtime-ready 30s 超时）、**infra_provider**（provider 非配额类错误重试耗尽；配额类仍走既有 quota 排队续跑，不变）。

工具预算耗尽从「异常退出掩盖」中独立：budget 检查在回合结算时显式落 **budget_exhausted**（链不判死，可 followup 减负重派——S00971840 中 db082b6b 真实死因）。

### 4.4 启动对账新语义

`reconcileDispatchTasksAtBoot`（`dispatch-task-ledger.ts:331`）不再批量判死：

- **waiting_human 链**：保持（pending 人工请求仍在，用户答复后 followup 续跑）。
- **in_progress（active round 被重启打断）**：task 保持 in_progress；run 落 failed + outcome=`interrupted`（run/task 状态解耦的唯一定义特例，经 lifecycle-runs 唯一写者落账）；向队长投递里程碑「链 N 因重启中断，请 followup 续派」。队长醒来 followup（同 taskId），上下文经 `history_prefix` 重建——对齐 OpenCode「子会话 resumable」语义。

## 5. 裁决协议（决议②：禁止子→用户）

### 5.1 `request_human` 面收敛

`task-tools.ts` 的 `request_human` 增 gating：`ctx.taskId` 存在且 `getTask(ctx.taskId).origin === 'dispatch'` → 抛人话错误引导改用 `request_adjudication`。

- 判定依据用 origin 而非「是否子 agent」：看板指派任务（origin=user）的执行 agent 仍可直接问任务发起用户——语义正确。
- @ 成员直答（无 task 上下文）不受影响。
- 工具描述同步更新（「dispatch 子任务中不可用，请用 request_adjudication」）。

### 5.2 新工具 `request_adjudication`（子 agent → 队长）

```
输入 schema：
  title:    string（≤40 字，链泳道与唤醒消息标题）
  prompt:   string（问题全文 + 证据摘要——队长据此可拍板或转述给用户）
  options?: [{ id, label, description? }]（候选方案，同 request_human 形状）
行为：
  1. 链转 waiting_leader（**registry 链状态，内存态**；task 保持 in_progress——不新增任务状态，守住 §1 非目标）→ runtime 转 standby 常驻
  2. 回合以 needs_adjudication 结算，payload 随 task_reply 投递队长
  3. 链上落里程碑（带 task_id，归泳道）
不落 human_requests（队长不是 human，不占用户请求面）
```

### 5.3 队长侧路由

`routeTaskReply` 收到 needs_adjudication → PM 唤醒，注入【需裁决】消息（title + prompt + options + 链 chip）。队长二选一：

- **直接拍板**：dispatch followup（同 taskId）携带裁决指令——子 agent 原进程续跑（4.1）。
- **代问用户**：队长调用自己的 `request_human`（队长无 task 上下文，可用）。schema 增可选字段 `relatedTaskId`（绑链）与 `contextNote`（队长加注）。**实施期修订（2026-11-30，`2026-11-29-dispatch-chain-off-task-board-design.md` P2 Task 6 取代）**：代问只在该链**已停下等决定**（`waiting_human` / `paused`）时绑卡；链还在跑或已交回则落会话级（答复照常送达主 agent）——绑在跑的链会把它「假装挂起」，其后的完成回执被「run 等待中」闸吞掉。用户卡片渲染强制携带：**任务泳道入口（relatedTaskId）+ 子 agent 证据摘要（prompt）+ 队长加注（contextNote）**。用户答复经 human-answer-inject 注入队长回合 → 队长 followup 回注原链。

### 5.4 验收归属调整

> **[被取代 2026-11-29]** 本节自 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` 起被取代：派发链交回即完成，不再停在 `submitted` 等队长验收，也不再投【待验收】唤醒；`accept_task` / `reject_task` 不再是主 agent 的验收通道（对派发链的返工只走 `dispatch_followup`，两个工具由该设计的 P2 删除）。正文保留为历史记录。

`lifecycle-runs.ts:551` acceptance 创建处按 origin 分流：`origin === 'dispatch'` → 不建用户卡，改投队长【待验收】唤醒（复用 5.3 通道）；配套新增 agent 侧工具 `accept_task` / `reject_task(taskId, reason)`（reject → 既有 rework run 模型）。用户验收卡仅保留给 origin=user 任务。hub 远端验收路径（`human.ipc.handlers.ts:241` 一带）不动。

### 5.5 Failsafe

waiting_leader 链超 30min 无队长动作 → 系统向用户投顶层里程碑「链 N 等待队长裁决超时」（点击进泳道，可手动处理）——队长单点的用户兜底入口。复用 human-timeout-sweeper 的定时扫描模式。

## 6. 呈现层：任务泳道（决议①⑤）

### 6.1 消息归属补齐

主进程所有链相关系统消息落库统一带 `task_id`（回执行已带；补齐：人工答复行、需裁决行、止损指令行、中断续派里程碑）。列已存在，无迁移。

### 6.2 泳道结构

协作会话视图三层：

- **顶层时间线**：只渲染 owner 消息、队长回合、任务里程碑（开始 / 完成 / 需裁决 / 待验收 / 中断续派，带链入口 chip）。
- **泳道块**：每条链在其首条消息的时序位置渲染内联可折叠块——header（短标题 + 状态行 + 状态徽标）+ 展开 body（子 agent 消息流、followup 行、回执、链内问答）。链内行已带 task_id（§3 契约），renderer 按此分组，复用现有 nested 过滤链路。
- **短标题**：dispatch 工具 schema 增可选 `title`（≤20 字）；缺省截断 briefing 首句。完整 briefing 落任务 description（不再塞标题）。

### 6.3 状态行（替代进度分段）

- **删除** `maybeEmitProgressSegment`（`router-service.ts:985` 及 progressGate）——2min 刷屏消息归零。
- 新增 lane-status 推送：主进程按链聚合 `{toolCalls, fileChanges, phase(active/standby/waiting_leader/waiting_human/queued), updatedAt}`（数据源为既有 `countToolCallsForTask` / `countJournalChangesForTask`），变化推送、每链 ≥5s 节流，**不落库**。renderer 渲染于泳道 header。
- 历史加载：泳道 header 状态行按 task_runs 聚合显示终态。

### 6.4 旧数据兼容

存量无 task_id 的系统消息（旧进度分段等）按现状平铺渲染，不回填。

## 7. 账本与看板（决议⑥ 甲+乙）

### 7.1 甲：看板过滤

> **[被取代 2026-11-29]** 决议⑥ 甲（本节）自 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` 起被其 §5.5 取代：看板不是「默认排除 + 开关显示」，而是任何状态下都不出现派发链——看板查询恒带来源过滤 `origin ∈ {'user','peer_draft'}`、来源筛选只剩「用户任务」「平行草稿」，会话内的链卡改走独立的派发链查询。由该设计的 P3 落地；P3 合入之前看板仍按现状显示派发链。决议⑥ 乙（§7.2，chain 复用）不受影响。

看板默认排除 `origin='dispatch'` 行；增「编排活动」开关（打开后显示，保留现有「编排」徽标与右键只读语义）。task.store load 的 origin 过滤参数反转缺省；IPC `task:list` 支持排除语义（避免 500 行窗口被簿记行占用）。

### 7.2 乙：chain 复用

- **在途 followup 排队**：`routeDispatch` 遇「同链在途轮次」由「拒绝」改为入 pending followup 队列（当前回合 settle 后自动派发）——消灭 S00971840 中「队长被拒 → 新建重复任务」的碎片化路径（17:45/17:47/17:51 三次重派实录）。队列存于 registry（内存），应用重启即丢——该丢失面由 §4.4 对账兜底覆盖（中断续派里程碑）。
- dispatch 工具描述强化纪律：「续派/重派同一工作必须携带 taskId（followup），禁止新建任务」；队长 prompt（dispatch snapshot）同步补纪律。
- 链身份 = 首 task id；S00971840 中 ada084ce 一任务 4 run 的模式即为标准形态。

### 7.3 会话徽标聚合

`resolve-tracking-task.ts` 由「首个匹配任务」改为**链集聚合**（按 executionSessionId/sourceSessionId 全量任务）：

| 聚合态 | 徽标 |
|---|---|
| 存在 waiting / active 链 | 运行中 |
| 全部终态，最近终态 outcome ∈ {infra_crash, infra_heartbeat, infra_handshake, infra_provider} 且未被后继完成 | 失败 |
| 全部终态，其余 | 完成 |

消费 `task_runs.outcome`（§8），不做 errorMessage 字符串匹配。

## 8. 失败语义分层

`task_runs` 增列 `outcome TEXT NULL`（迁移新增；不动十一态状态机）：

| outcome | 写入源 | 终态性 |
|---|---|---|
| agent_submitted | submit_task / ledgerSettleDispatch(completed) | 终态 |
| agent_reported_failure | fail_task | 终态 |
| budget_exhausted | 预算/配额耗尽的回合结算（不再被 exit 掩盖） | 可 followup |
| infra_crash | 非零退出/信号（active round） | 终态 |
| infra_heartbeat | sweepDead | 终态 |
| infra_handshake | ready 30s 超时 | 终态 |
| infra_provider | provider 非配额错误重试耗尽 | 终态 |
| interrupted | 运行时回合边界中断（exit(0) 防守路径，§4.3）与启动对账（§4.4）共用；reason 文本区分场景。run 落 failed、task 保持 in_progress（run/task 解耦唯一定义特例） | 可 followup |

## 9. 数据与迁移

| 变更 | 形式 |
|---|---|
| `task_runs.outcome` 列 | 迁移新增（nullable；存量行 NULL，展示层按 errorMessage 兼容推断 legacy） |
| 消息 task_id 补齐 | 代码层（列已存在） |
| dispatch 工具 schema（title / 纪律文案）、request_human schema（relatedTaskId / contextNote） | 工具定义更新 |
| 队长 prompt 纪律 | dispatch snapshot 构建处更新 |
| 协议 | **不 bump**（全部本地域；hub 委派豁免路径不动） |

## 10. 测试与回归锁（先红后绿；遵守 momo-test-rules 仿真语义）

1. **竞态锁**（本设计的第一回归锁）：子 agent `request_adjudication` → standby 优雅退出（模拟时钟快进 10min）→ 队长裁决到达 → 链保持 waiting_leader→续跑成功，全程无 failed。
2. exit 推理删除锁：exit(0) + active round → 不落 failed、落中断续派里程碑。
3. 判死四类锁：crash / heartbeat / handshake / provider 各一（真 this 绑定、真实退出码）。
4. 常驻上限：第 5 链排队、槽位释放后拉起。
5. gating 锁：dispatch 子调 request_human 被拒并引导；origin=user 任务执行调 request_human 正常。
6. 验收路由锁：origin=dispatch submit → 队长唤醒、无用户卡；origin=user → 用户卡。
7. 泳道归属锁：回执/里程碑/答复行均带 task_id。
8. 看板过滤锁：默认无 dispatch 行；编排开关显示。
9. followup 排队锁：在途重复派发 → 不拒绝、入队、settle 后自动派发。
10. 徽标聚合锁：S00971840 场景重放（4 假失败 + 后继完成）→ 会话无失败徽标。

## 11. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 常驻内存增长 | 实测 70–100MB/进程；上限 4 + 10min 超时 + WarmPool K 降级；上线后加 runtime RSS 遥测观察 |
| 队长 LLM 行为漂移（不会用 adjudication/followup） | 工具描述 + dispatch snapshot 纪律双管；5.5 用户兜底；灰度观察 S00971840 型真实会话 |
| 队长单点（卡死不裁决） | 30min 超时上报用户 |
| 升级时在途会话 | §4.4 对账新语义保证可续派 |
| 旧数据无 task_id 泳道缺失 | §6.4 平铺兼容，不回填 |

## 12. 实施切分建议（供实施计划细化）

| 期 | 内容 | 验收面 |
|---|---|---|
| P1 止血 | §4 全部 + §8 outcome 列 | 假失败归零；回归锁 1-4 |
| P2 裁决协议 | §5 全部 | 用户只与队长对话；回归锁 5-6 |
| P3 泳道呈现 | §6 全部 + lane-status | 顶层可读；回归锁 7 |
| P4 看板与徽标 | §7 全部 | 回归锁 8-10 |

各期独立可验收、可独立合入。
