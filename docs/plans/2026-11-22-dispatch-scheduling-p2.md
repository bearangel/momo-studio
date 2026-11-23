# 调度线性化 P2（裁决协议 + 悬挂根治）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 checkbox 跟踪。
> **Goal:** 落地 spec §5（禁止子→用户提问；子 agent → 队长「需裁决」→ 队长拍板或代问）+ 根治实测发现的 run 悬挂类缺陷。
> **Spec:** `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md` §5（§4.1 队长常驻仍缓期，裁定 4 不变）
> **架构:** 复用最大既有机器——needs_input 结算 + waiting_human run 语义 + PM 投递循环 + followup 复位；新增「裁决」作为 needs_input 的 PM 路由变体。

## Global Constraints
同 P1（Node24 / TS strict no-any / 注释中文 / Conventional Commits / 版本号不动 / typecheck 增量口径=基线 6 错外零新增 / tests/task 加 --pool=forks / worktree 里运行中的 dev app 不触碰）。

## 实施裁定（P2 期）
1. **裁决= needs_input 的 PM 路由变体**：子 agent request_adjudication → 回合 task_reply status='needs_input' + payload.adjudication{title,prompt,options} → registry 链不 settle（保持 in_flight + awaitWake，sweepDead 豁免）→ ledger run→waiting_human（复用 enterWaitingHuman）→ PM 投递【需裁决】。不新增 ChainStatus 枚举、不新增 run 状态——最小侵入。
2. **队长拍板 = followup**：队长裁决后 dispatch(taskId) 续链（followup 复位收 lingering run，机器已存在）；代问 = 队长自己的 request_human（无 taskId，天然可用）。
3. **验收归属**：origin='dispatch' 的 submitRun 不建用户卡，改投 PM【待验收】；accept_task/reject_task 为队长侧新工具。

## 锚点速查（探索已实证）
- request_human schema/execute：task-tools.ts:844-894 / :1135-1163（返回 `{requestId,status:'waiting'}`，无特殊信号，回合自然收尾）
- requestHumanFromAgent：task-tools.ts:414-441（按 executionSessionId 解析活动任务绑 runId）
- ToolContext：tools/types.ts:15-75（taskId?:string :47；「runtime-entry 每次工具调用前组装」:14）
- task_reply status 组装：runtime-entry.ts:2438-2459（仅 completed/failed；needs_input 在 VALID_REPLY_STATUSES=dispatch.ts:267-272 合法但无生产者）
- routeTaskReply→applyRegistryReply：router-service.ts:749-790 / :914-962（settle:956 → ledgerSettleDispatch:958 → tryDeliver:959-961）
- ledgerSettleDispatch：dispatch-task-ledger.ts:159-258（completed→submitRun:218-229；failed:231-234；needs_input→requestHuman:236-250）
- PM 投递：deliverChainResult router-service.ts:1074-1123（insertMessage 系统行 + routeUserChat systemKickoff）；onPmIdle:1135-1141；循环:1039-1058
- registry：ChainStatus :23；handle 字段 :37-70（awaitWake:65）；settle :237-253；sweepDead :464（心跳 3×60s）
- submitRun acceptance：lifecycle-runs.ts:526-586（insertHumanRequest kind='acceptance' :556-570；未决请求闸 :537-539）
- requestHuman/answerHuman：lifecycle-runs.ts:761-772 / :808+（resumeFromWaiting:858-860 + humanAnswerKickoff:861-862）
- 答复唤醒装配：sandbox/ipc.handlers.ts:123（setHumanAnswerKickoff(sendSystemKickoffMessage)→routeUserChat 唤醒会话接收者）
- sweeper 样板：human-timeout-sweeper.ts:54-106 + 注册 human.ipc.handlers.ts:317-325（60s interval + unref）
- renderer 卡片：HumanRequestPanel.tsx（KIND_META:60-92；prompt:477；无 taskId 关联面）；Toast 无关联
- 悬挂诊断：迟到回执丢弃 + submitRun 被未决请求闸拦仅 warn（log L555-563）+ 答复唤醒 leader 不唤醒子链 + 无 run 级 failsafe

---

### Task 1: 子 agent 侧——request_adjudication 工具 + request_human gating

**Files:** Modify `electron/src/main/agent/tools/task-tools.ts`（新工具 + gating）、`electron/src/main/agent/tools/types.ts`（ToolContext 增回合信号回调）、`electron/src/main/agent/runtime-entry.ts`（replyStatus needs_input 分支 + 回调接线）；Test `electron/tests/agent/adjudication-tool.test.ts`

**Interfaces（产）：**
- `ToolContext.signalAdjudication?: (payload: { title: string; prompt: string; options?: Array<{id,label,description?}> }) => void`（runtime-entry 组装 ctx 时注入，写入回合局部 state）
- 工具 `request_adjudication`：schema `{title≤40字, prompt, options?}`；execute 调 `ctx.signalAdjudication(payload)` 返回 `{"status":"round_end_adjudication"}`；描述注明「dispatch 子任务中替代 request_human——问题将呈报队长裁决」
- gating：`request_human` execute 首行——`ctx.taskId` 存在且 `getTask(ctx.taskId).origin==='dispatch'` → throw 人话错误（引导 request_adjudication）；工具描述同步更新
- runTaskChatLoop：`replyStatus = roundAdjudication ? 'needs_input' : (aborted?'failed':finalText?'completed':'failed')`；needs_input 时 body=JSON.stringify({adjudication: payload})；task_reply 照发（status needs_input 已在 VALID_REPLY_STATUSES）

**Steps:** ①失败测试三用例（gating 拒绝+引导 / signalAdjudication 置位→replyStatus=needs_input+载荷 / 普通 request_human 在 origin=user 任务下不受影响）→红 ②实现→绿 ③tests/agent 裸目录零红+typecheck ④commit `feat: request_adjudication 工具 + request_human 对 dispatch 子 agent gating`

### Task 2: 主进程侧——needs_input 裁决分流（PM 路由）

**Files:** Modify `electron/src/main/agent/router-service.ts`（applyRegistryReply needs_input 分流）、`electron/src/main/agent/dispatch-registry.ts`（settle needs_input 语义 + sweepDead 豁免）、`electron/src/main/agent/dispatch-task-ledger.ts`（needs_input→enterWaitingHuman+PM 投递，不再 requestHuman 用户卡）；Test `electron/tests/agent/adjudication-routing.test.ts`

**Interfaces（产）：** `settle(taskId,'needs_input',body)` → 链保持 in_flight + awaitWake=true + outcome='needs_input'（不进 done）；sweepDead 跳过 outcome='needs_input' 链；ledgerSettleDispatch needs_input 分支 → `enterWaitingHuman(runId)` + task 投影 waiting_human + `deliverAdjudicationToPm(chain, payload)`（insertMessage `【需裁决】{title}`系统行带 taskId + routeUserChat systemKickoff 唤醒队长）。兼容：payload 无 adjudication 结构时维持旧行为（requestHuman 用户卡）——存量链数据防御。

**Steps:** ①失败测试（needs_input settle 后链 in_flight+awaitWake+sweepDead 豁免 / run waiting_human + PM 收到【需裁决】/ 旧格式 payload 走旧路）→红 ②实现→绿 ③零红+typecheck ④commit `feat: 需裁决路由——needs_input 走 PM 投递，链等待豁免心跳判死`

### Task 3: 队长代问——request_human 扩展 + 卡片任务关联

**Files:** Modify `task-tools.ts`（schema += relatedTaskId?/contextNote?）、`renderer/src/components/im/HumanRequestPanel.tsx`（卡片：relatedTaskId→任务 chip（task store 查标题）+ contextNote 引用块）；Test `electron/tests/agent/`（schema）+ `renderer/src/components/im/HumanRequestPanel.test.tsx`

**Steps:** ①失败测试（schema 透传 / 卡片渲染 task chip + contextNote）→红 ②实现→绿（renderer 测试 colocated 跑法）③零红+typecheck ④commit `feat: 队长代问卡片携带任务关联与加注`

### Task 4: 验收归属——dispatch 任务验收归队长

**Files:** Modify `electron/src/main/task/lifecycle-runs.ts`（submitRun :549-571 事务内 origin 分流：dispatch→不建用户 acceptance 卡，投 PM【待验收】——复用 Task 2 的 deliverAdjudicationToPm 通道 kind 变体）、`electron/src/main/agent/tools/task-tools.ts`（新工具 accept_task()/reject_task(taskId,reason)——队长侧，execute 调 lifecycle 既有验收服务函数——以 human.ipc.handlers.ts acceptance answer 路径调用的服务为准照抄）；Test `electron/tests/task/acceptance-routing.test.ts`

**Steps:** ①失败测试（origin=dispatch submit→无用户卡+PM 收到待验收 / origin=user 不变 / accept_task 完成两段式 / reject_task 生成 rework run）→红 ②实现→绿 ③tests/task --pool=forks 零红 ④commit `feat: dispatch 任务验收归队长——accept_task/reject_task 工具 + 用户卡分流`

### Task 5: Failsafe——run 悬挂根治 + 30min 裁决超时

**Files:** Create `electron/src/main/task/run-orphan-sweeper.ts`（照抄 human-timeout-sweeper 结构）；Modify `human.ipc.handlers.ts`（注册）、`dispatch-task-ledger.ts`（迟到回执+未决请求闸拦：submitRun 失败因未决请求 → run 转 waiting_human 而非仅 warn 丢弃）；Test `electron/tests/task/run-orphan-sweeper.test.ts`

**行为：** ①扫 `task_runs.status='running'` 且 dispatch-origin、无 pending human_request、心跳静默>15min → `interruptRunForRestart` + PM 里程碑（根治 ba995fa8 悬挂形态）②扫 waiting_human 的 dispatch run 无对应 pending human_request 且>30min → PM 再催 + 用户顶层里程碑兜底 ③submitRun 闸拦修复（诊断 L556-563 的 warn-drop）。

**Steps:** ①失败测试（悬挂 run 被收口 / 30min 裁决超时上报 / 闸拦转 waiting）→红 ②实现→绿 ③零红+typecheck ④commit `fix: run 悬挂根治——孤儿扫描 + 裁决超时兜底 + 回执闸拦转等待`

### Task 6: 端到端回归锁 + 收尾

**Files:** Test `electron/tests/integration/adjudication-roundtrip.test.ts`；Modify `CHANGELOG.md`

**场景锁：** 子 agent request_adjudication → PM【需裁决】→ 队长 verdict followup → 子 agent 原 runtime 续跑（常驻复用）→ submit → PM 待验收 → accept_task → completed，全程零用户卡；+ ba995fa8 悬挂序列重放（manual_action 答复后 run 必不悬挂）。CHANGELOG P2 条目。commit `test: 裁决协议端到端回归锁 + P2 研发账本`

## Self-Review
- Spec §5 覆盖：5.1→T1 gating；5.2→T1 工具；5.3→T2+T3；5.4→T4；5.5→T5②；诊断三缺陷→T5①③。悬而未决：hub 远端 acceptance 路径不动（非目标）✓
- 裁定 1 的风险：needs_input 双语义（裁决 vs 旧 question）靠 payload.adjudication 结构区分 + 旧格式防御 ✓
