# 单回合响应 P2「停止」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现设计 §8「停止 = 本会话急停」：`stopAll` 扩展为完整急停（5 秒强杀兜底 / 关人工请求 / `endCycle('user')` / 清注入队列）、周期 verdict 第四值 `interrupted`（契约两端）、输入框内停止按钮（唯一入口）、旧停止面（气泡停止 / 「结束周期」 / IPC `agent:abortTurn` / `cycle:end`）整条退役。

**Architecture:** 主进程先行（Task 2 verdict 契约 → Task 3 stopAll 扩展），renderer 随后（Task 4 IPC 双通道删除两端同 commit → Task 5 停止按钮 → Task 6 续期卡真停），Task 7 端到端锁与全量收口。IPC 通道删除按 boundary 规则两端同 commit。

**Tech Stack:** Electron 主进程（CommonJS）/ React renderer（Vite）/ vitest（electron 套件经 `scripts/test.mjs` 跑 Electron 二进制 node 模式）。

**Spec:** `docs/specs/2026-11-24-single-turn-response-design.md` §8（权威）· §10 契约清单相关行 · §12.1 锁 7/8/16 · P1 交接 `docs/analysis/2026-11-25-single-turn-response-p1-handoff.md` §二。

**工作区:** worktree `.worktrees/dispatch-scheduling-p2-stop`，分支 `feat/dispatch-scheduling-p2-stop`（基于 P1 head `a7c3dea9` 堆叠）。用户正从 **P1 worktree** 的 dev 实例实测 P1——本 worktree 的存在即为此隔离：renderer 改动不得 HMR 进用户会话、主进程改动不得扰动其运行实例。

## Global Constraints

- Node 24（`nvm use 24`）；electron 测试只经 `cd electron && node scripts/test.mjs <文件路径>`——脚本自带 run，**参数不要再写 `run` 前缀**（会把 run 当文件过滤器误跑全部 runtime-* 文件）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（ESLint no-explicit-any error）
- Conventional Commits 不动版本号；所有注释中文
- IPC 变更两 workspace 同时 typecheck（preload 三层 `../../../` 引 renderer `types.d.ts`）
- **`lifecycle-runs.ts` 是 task/run/human_requests 唯一写者**——人工请求关闭必须经它导出的函数，禁止 RouterService 直写 repo
- UI 纪律：语义 token、lucide-react 16px/stroke 1.75、状态色经 `lib/task-status.ts` 口径、禁 emoji 图标；原子组件优先
- **预览门禁（momo-ui-preview-rules）**：Task 4 / Task 5 的视觉变更以 `.omo/previews/2026-11-25-stop-button.html` 获用户确认为前置（P1 级：新组件 + 布局增删）；Task 2 的 RunPanel 文案为设计钉死值、Task 6 为纯接线——均 P2 豁免（事后截图验收）
- 消费面矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md`（gitignored）：Task 1 追加 P2 行、Task 7 回填，不进提交。**矩阵第 5 行 builtin 格已由 P1 Task 13 顺手补正，无需再处理**（交接备忘该条已过时）
- 回归锁必须仿真真实运行时语义（this 绑定 / ID 唯一性 / mock 只落进程边界——LLM、子进程壳、process.send）

## Review Focus

（spec 沉默处按合理用户预期判；每条钉到 owning task 的测试）

1. 停止时队长正在流式输出终文 → 回合立即中断、气泡以既有 aborted 呈现、**不产生第二个队长气泡**（Task 7 e2e 断言「恰一条顶层队长行」延续）
2. 停止 × 8 秒注入合批竞态：停止前已入队的补充消息作废（合批定时器到期零派发零回流、消息行留历史）；停止后才发的消息开启新周期（Task 3）
3. 已验收 / 已打回 / 已失败的链保留原 verdict；未收口链（in_progress / paused / waiting_human / submitted / cancelled / 已登记问题包）一律 `interrupted`（Task 2）
4. hub `delegation-ports` 共用 stopAll 入口——语义扩展对远端会话急停同样成立，hub 套件不回归（Task 3）
5. 强杀兜底幂等：abort 后 5 秒内流正常收尾，到期定时器 no-op（不合成重复 end）（Task 3）
6. 只读跟踪会话（hub 跟踪）不出现停止按钮（Task 5 readOnly 判定）
7. 历史会话的旧三值 verdict 汇总卡照旧解析渲染，不因枚举扩展误判损坏（Task 2 renderer 测试）

---

### Task 1: 消费面矩阵 P2 行追加

**Files:**
- Modify: `.omo/feature-matrices/2026-11-24-single-turn-response.md`（追加「P2 范围」节：W1 三锚表 / W2 矩阵行 / W3 反查 / W4 门禁答案；gitignored 不进提交）

**Interfaces:**
- Consumes: 现有矩阵结构（W1–W5 五节、行号连续、每格须写理由不许留白）
- Produces: P2 范围的消费面裁定，Task 2–6 的实现对照面与 Task 7 的回填底表

三锚 grep（排除 `*.test.*`，逐字可复跑）：

```bash
# 锚① 通道与方法面
grep -rnE "stopAll|abortTurn|cycle:end|session:stopAll|agent:abortTurn|cancelChain|listInFlight" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
# 锚② 展示动词面（停止/结束周期/续期卡/汇总呈现）
grep -rnE "结束周期|就此停止|停止|variantLabelOf|user_ended" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
# 锚③ 状态读取点（判定函数的全部调用方）
grep -rnE "sessionHasRunningTurn|hasOpenCycle|buildCycleVerdicts|VERDICT_OUTCOMES|takePendingCycleInjects|clearPendingCycleInject" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
```

W2 矩阵行（行 = 消费点；列 = 新建 / 存量 / builtin，每格写「改/不改 + 理由」）：

| # | 行 | 要点 |
|---|---|---|
| 1 | IPC `session:stopAll` 语义扩展 | 生产 `RouterService.stopAll`（router-service.ts:1396）+ 装配 interrupt-ipc.ts:26 / ipc/index.ts:86 / preload:443 / types.d.ts:2011；存量：返回形状不变、hub delegation-ports.ts:398 共用；builtin：内置 agent YAML 零引用（grep 证明） |
| 2 | IPC `agent:abortTurn` 整条删 | interrupt-ipc.ts:14/:21、ipc/index.ts 装配、preload:212、types.d.ts:2875、RouterService.abortTurn 方法 :1226-1238、BubbleToolbar.tsx:25-39 唯一调用方；存量：历史会话无通道数据面（通道是 RPC 非落库） |
| 3 | IPC `cycle:end` 整条删 | interrupt-ipc.ts:19/:43、ipc/index.ts:92、preload:215-216、types.d.ts:2883/:2157、InputToolbar.tsx:115-143 唯一调用方；`RouterService.endCycle` 方法保留（停止 / 硬超时 / 守卫共用）；cycle-lifecycle.ts:370 注释改指停止按钮 |
| 4 | cycle_summary verdict 第四值 | 生产 cycle-summary.ts:38-42/:73-111/:114-128/:231；消费 renderer cycle-rows.ts:23/:48 + RunPanel.tsx:62 variantLabel；存量：旧三值卡照旧解析 |
| 5 | `CycleEndReason` user 语义改写 | cycle-lifecycle.ts:168/:195-213（b0）/:236-259（c）/:141-150 文案常量；调用方唯一化为 stopAll |
| 6 | 输入框停止按钮 + 显隐 hook | MentionInput.tsx:1204-1223 底行；新建 useSessionRunning（照 usePendingWrapUp.ts:13-20 布尔 selector 模式）；只读会话隐藏 |
| 7 | renderer 退役面 | BubbleToolbar streaming 分支、InputToolbar「结束周期」+ ConfirmDialog、BudgetRenewalCard.tsx:106-113 接 stopAll |
| 8 | `abortTasksBySession` 强杀兜底 | agent-runner.ts:1184-1199；复用 abortStream :1118-1129 的 5s 兜底（ABORT_FORCE_KILL_MS :191） |

- [ ] Step 1: 跑三锚 grep，产物落矩阵 W1 节（含 W3 反查差集裁定——查到却不在 W2 的点逐个裁定）
- [ ] Step 2: W2 八行三格全填（空格写理由；四类展示面 checklist 逐类过——停止按钮不进资源目录 / 候选列表 / 命令入口 / 编辑器，逐类显式裁定）
- [ ] Step 3: W4 八问门禁逐问作答（重点第 6 问：状态读取点 = `hasOpenCycle` 的 renderer 消费〔InputToolbar/MentionInput/RightDock〕在新按钮显隐下的语义；第 8 问：验收锚点须含一个存量场景〔历史三值卡〕）
- [ ] Step 4: 无产品代码提交（矩阵 gitignored）；矩阵尾部标注「P2 范围就绪」

### Task 2: verdict 契约两端——`interrupted` 第四值 + `endCycle('user')` 停止语义

**Files:**
- Modify: `electron/src/main/agent/cycle-summary.ts`（:38-42 `CycleVerdict.outcome` 加 `'interrupted'`；:61-111 `buildCycleVerdicts` 加可选参；:114-128 `buildConclusion`；:226-244 `getCycleSummary` 读侧枚举）
- Modify: `electron/src/main/agent/cycle-lifecycle.ts`（:141-150 文案常量收敛；:195-213 b0 跳过 user；:236-259 c 步只 timeout；:160-167 注释；:273 传 userStop）
- Modify: `renderer/src/lib/cycle-rows.ts`（:23 类型 + :48 枚举 + 相关注释）
- Modify: `renderer/src/components/im/RunPanel.tsx`（:62 `user_ended` 标签「用户结束」→「用户停止」）
- Test: `electron/tests/agent/`（cycle-summary 与 cycle-lifecycle 的现有测试文件扩展，无则新建）+ `renderer/src/lib/cycle-rows.test.ts` + `renderer/src/components/im/RunPanel.test.tsx`

**Interfaces:**
- Consumes: `endCycle` 现有六步执行序（cycle-lifecycle.ts:182-292）；`buildCycleVerdicts(sessionId, cycleNo)` 现有三值判定序
- Produces（Task 3/7 依赖）:
  - `buildCycleVerdicts(sessionId: string, cycleNo: number, opts?: { userStop?: boolean }): CycleVerdict[]`
  - `CycleVerdict.outcome: 'accepted' | 'rejected' | 'escalated' | 'interrupted'`；renderer `CycleVerdictOutcome` 同步四值
  - 语义合同：`endCycle(sessionId, 'user')` = 不登记问题包（b0 跳过）+ 不注入聚合 steer（c 步只对 timeout）+ 未收口链 verdict 一律 `interrupted`
  - `buildConclusion` 的 stat 行扩为四段计数（含「N 已中断」）；`user_ended` 变体文案 `周期 #${cycleNo} 由用户停止——${stat}。`（删「未决链已升级人工」尾注——停止不再升级）

**userStop 判定序（先命中先判；与默认模式的差异仅在后四桶）：**

1. 任务行 `completed` → `accepted`「验收通过」（已验收保留）
2. 任务行 `failed` → `rejected`（真实失败终局早于停止——保留既有 note 逻辑）
3. 任务行 `assigned` → `rejected` 打回返工（保留既有 rejectReason note 逻辑）
4. **其余全部 → `interrupted`「已中断（用户停止）」**：`cancelled` / `paused` / `waiting_human` / `submitted` / `in_progress` / 无任务行 / 已登记 escalation 的链（问题已随停止关闭，不再记 escalated）

实证依据（为什么任务行会是「未收口」态）：`electron/tests/agent/dispatch-user-stop-receipt.test.ts:243`——用户停止 agent 后任务行保持 `paused`（sweepDead 的 failed 投影不打上来）；`:291` 的 failed 断言属心跳判死场景（真超时，非用户停止）。**若实现中实证发现 stopAll 的 abort 级联会把任务行落成 failed**（verdict 会误记 rejected），升级 NEEDS_CONTEXT 报控制方裁定，禁止静默改映射或改判定序。

- [ ] Step 1: 写红灯测试
  - electron cycle-summary：`userStop` 模式七分支（completed→accepted / failed→rejected / assigned→rejected 打回 / cancelled→interrupted / in_progress→interrupted / escalation 已登记→interrupted / 无任务行→interrupted）；默认模式零变化（既有用例不动即锁）；`getCycleSummary` 接受 `interrupted`、拒绝枚举外值
  - electron cycle-lifecycle：`endCycle(x, 'user')` → 零 `registerCycleEscalations` 调用（spy / 行为零新增）、零 `steer` 调用、verdicts 全 `interrupted`、汇总行 variant `user_ended` 且 conclusion 含「由用户停止」；`timeout` 分支原样（steer 照发、b0 照登记——既有用例即锁）
  - renderer cycle-rows：`interrupted` 解析通过；旧三值卡（含全 `accepted` 的既有用例）照旧
- [ ] Step 2: 跑红（新用例失败、既有用例全绿——回归方向锁）
- [ ] Step 3: 实现（cycle-summary.ts / cycle-lifecycle.ts 两文件；`CYCLE_END_NOTE` / `CLOSE_ESCALATION_NOTE` 收敛为 timeout-only 的 `Record<'timeout', string>`；`CycleEndReason` 注释改写「user = 停止：不注入、不登记、interrupted」）
- [ ] Step 4: 跑绿 + 双 workspace typecheck
- [ ] Step 5: Commit `feat(agent): 周期 verdict 第四值 interrupted 与 endCycle user 停止语义`

### Task 3: `stopAll` 扩展为完整急停（主进程）

**Files:**
- Modify: `electron/src/main/agent/router-service.ts:1396-1412`（stopAll 新步骤）
- Modify: `electron/src/main/agent/agent-runner.ts`（:1118-1129 提取私有 `armForceKill(streamSessionId)`；:1184-1199 `abortTasksBySession` 每条被中止流武装）
- Modify: `electron/src/main/task/lifecycle-runs.ts`（新 export `closeSessionHumanRequests(sessionId: string): number`——内部调 repo 新函数；唯一写者纪律的单点出口）
- Modify: `electron/src/main/storage/tasks/human-requests-repo.ts`（新 `cancelPendingBySession(sessionId: string): number`——WHERE 镜像 `listPendingBySession`（:206，pending + session_id 匹配）、UPDATE 写法镜像 `cancelPendingByTask`（:342）置 `cancelled`）
- Test: `electron/tests/agent/stop-all-emergency.test.ts`（新建；mock 纪律照 `dispatch-cancelled-receipt.test.ts`——真实 RouterService / dispatchRegistry / lifecycle 入口，mock 只落 LLM 与子进程壳）

**Interfaces:**
- Consumes: Task 2 的 `endCycle('user')` 语义；`clearPendingCycleInject`（router-service.ts:270，既有导出）；`ABORT_FORCE_KILL_MS = 5_000`（agent-runner.ts:191）
- Produces（Task 4/5/7 依赖）: `RouterService.stopAll` 六步执行序；`closeSessionHumanRequests`；`abortTasksBySession` 带 5s 强杀；返回形状不变 `{ stoppedStreams, cancelledChains }`；hub `delegation-ports.ts:398` 零改动即得新语义

**stopAll 执行序（§8.2）：**

1. `clearPendingCycleInject(sessionId)`——注入队列作废（§8.1.7：先清，endCycle 回流拿空集；停止竞态窗口内新到的消息走 fireCycleUserInject 的既有回落=新回合，语义正确「停止后的下一句话开新周期」）
2. 既有：`dispatchRegistry.cancelBySession` 循环（broadcastAbortDispatch + ledgerCancelDispatch + maybePushLaneStatus）
3. 既有：`runner.abortTasksBySession(sessionId)`——**现在每条被中止流武装 5s 强杀兜底**（提取 `armForceKill`：到期自查活跃表幂等，未终局则 `handleStreamChunk({type:'end', streamSessionId, finishReason:'interrupted'})` + `finalizeActiveTask(streamSessionId, {error:'用户停止（5s 未终局，强制回收 runner）'})`——与 abortStream 现有语义逐字同款）
4. 新增：`closeSessionHumanRequests(sessionId)`——本会话全部 pending 人工请求置 `cancelled`（覆盖链绑的验收/提问/授权 + `taskId=null` 的队长提问；与本次会话无关的看板验收卡不在此 scope）
5. 新增：`this.endCycle(sessionId, 'user')`——周期立即闭合出汇总卡（Task 2 语义：不聚合、不登记、interrupted）
6. 既有：`this.pendingDeliveries.clear()`

各步 fail-soft 同族（单步失败只 warn，不阻断后续步骤）；「无未闭合周期」时步骤 5 幂等 no-op（既有 CycleEndOutcome.no_open_cycle）。

**任务行不显式取消**（设计 §8.2 新增清单无此项）：链收口走步骤 2 的 registry cancel + 既有 `settleChainsOnAgentStop`（bootstrap :86 绑定，agent 停止回调），任务行保持未收口态由 verdict 兜住（见 Task 2 实证依据）。实现者不得顺手加任务行取消。

- [ ] Step 1: 写红灯测试（锁 7 全断言清单，§12.1.7）：
  1. 链全部 cancelled（registry + 账本投影 + lane-status 推送 spy）
  2. 流全部中止，**含 5s 强杀路径**（fake timers：advance 5s → 合成 end(interrupted) 落库 + finalizeActiveTask 调用）；强杀幂等（abort 后正常收尾 → advance 5s → 零合成 end）
  3. 相关人工请求全数 `cancelled`——含链绑 acceptance 与 `taskId=null` 队长提问（payloadJson.cycleRef 绑周期）两形态
  4. 锚点 `closed` + 看门狗解除
  5. 汇总卡：未验收链 verdict `interrupted`、零问题包登记（escalationRegistry 无新行）、conclusion 含「由用户停止」
  6. 队长零聚合 steer（runner.steer spy）+ 零 systemKickoff
  7. 注入合批队列已清空：入队 2 条 → stopAll → advance 8s → 零派发零回流（fireCycleUserInject 望空）
  8. 无未闭合周期时 stopAll 幂等不抛；返回形状不变
- [ ] Step 2: 跑红
- [ ] Step 3: 实现（四文件；agent-runner 强杀提取为私有方法，abortStream 与 abortTasksBySession 共用——既有 abortStream 5s 用例不动即锁）
- [ ] Step 4: 跑绿 + `tests/hub/`（delegation 急停语义面）+ `dispatch-cancelled-receipt.test.ts` / `dispatch-user-stop-receipt.test.ts` 全绿
- [ ] Step 5: Commit `feat(agent): stopAll 扩展为完整急停（强杀兜底/关人工请求/闭周期/清注入队列）`

### Task 4: IPC 退役 `agent:abortTurn` + `cycle:end`（两端同 commit；预览门禁）

**Files:**
- Modify: `electron/src/main/agent/interrupt-ipc.ts`（deps 接口删 `abortTurn`（:14）与 `endCycle`（:19）字段；`agent:abortTurn` handler（:21-25）与 `cycle:end` handler（:43-48）删；`CycleEndOutcome` import 删；文件头注释更新）
- Modify: `electron/src/main/ipc/index.ts:79-93`（装配删两行 deps）
- Modify: `electron/src/preload/index.ts`（:212 `abortTurn`、:215-216 `endCycle` 删；**:210 `agent:abortStream` 是另一通道，保留**；:443 `stopAll` 保留）
- Modify: `renderer/src/ipc/types.d.ts`（:2875 `abortTurn`、:2883 `endCycle` 删；:2157 `CycleEndResult` 类型 grep 引用后随删；:2877 注释区更新）
- Modify: `renderer/src/components/im/BubbleToolbar.tsx`（:25-39 streaming 分支删、`isStreaming` prop 删、`Square`/`ipc` import 若无他用随删；streaming 时返回 null 或空——以调用方呈现不破为准）
- Modify: `renderer/src/components/im/AgentStreamBubble.tsx:320-324`（不再传 `isStreaming`）
- Modify: `renderer/src/components/im/InputToolbar.tsx`（:115-143「结束周期」按钮 + ConfirmDialog + `confirmingEnd` state + `endCycle` 函数 + `Square`/`hasOpenCycle`/`ConfirmDialog` import 删）
- Modify: `electron/src/main/agent/router-service.ts`（`abortTurn` 方法 :1226-1238 删——注释链同步；`broadcastAbortDispatch` 保留〔stopAll / cancelChain 共用〕；endCycle doc :1240-1253 更新回流注记——user 经 stopAll 预清到达）
- Modify: `electron/src/main/agent/cycle-lifecycle.ts:370`（「用户可经 cycle:end 手动闭合」注释改指输入框停止按钮）
- Test: `renderer/src/components/im/BubbleToolbar.test.tsx` / `InputToolbar.test.tsx`（「结束周期」describe 退役改写为「无结束周期按钮」断言）/ `CycleScenario.test.tsx`（:229 区 endCycle 通道形状用例改）/ electron 侧 grep `agent:abortTurn|cycle:end` 的存量测试适配

**Interfaces:**
- Consumes: 预览确认（`.omo/previews/2026-11-25-stop-button.html` 用户已批）
- Produces: `AgentApi` 无 `abortTurn` / `endCycle` 成员；`window.api.agent.abortStream`（流级）与 `session.stopAll`（会话级）成为仅存中断入口 + `dispatch:cancelChain`（链级）

- [ ] Step 1: 红灯——renderer：streaming 气泡渲染无「停止」按钮、工具条周期中无「结束周期」；electron：`registerInterruptIpc` 注册后 `agent:abortTurn` / `cycle:end` 通道不存在（ipcMain.channel 列表断言或类型编译锁）
- [ ] Step 2: 跑红
- [ ] Step 3: 删除（上述全部文件；boundary 规则 4——两端同 commit）
- [ ] Step 4: 跑绿 + 双 workspace typecheck（preload 三层引用即编译锁）
- [ ] Step 5: Commit `refactor(ipc): 退役 agent:abortTurn 与 cycle:end 双通道及旧停止 UI`

### Task 5: 输入框停止按钮（预览门禁）

**Files:**
- Create: `renderer/src/components/im/useSessionRunning.ts`（共享显隐 hook）
- Modify: `renderer/src/components/im/MentionInput.tsx:1204-1223`（底行右端按钮）
- Test: `renderer/src/components/im/MentionInput.test.tsx` 扩展或同目录新 describe

**Interfaces:**
- Consumes: `sessionHasRunningTurn`（`renderer/src/lib/turn-reconcile.ts:73`，纯函数）；`hasOpenCycle`（`renderer/src/lib/cycle-rows.ts`）；`useStreamStore` / `useSessionStore`；`ipc.session.stopAll`
- Produces: `useSessionRunning(sessionId: string | null | undefined): boolean`（Task 7 集成锁消费）

**hook 契约（照 `usePendingWrapUp.ts:13-20` 的布尔 selector 写法——订阅粒度为布尔，禁止在 MentionInput 订阅整个 `streams` Map）：** 返回值 = 会话任一流 streaming（`sessionHasRunningTurn(messages, s.streams)`）**或** 会话存在未闭合周期（`hasOpenCycle(messages)`）。

**按钮定值（预览合同，逐项落实不得偏离）：**
- 位置：底行 `flex items-end gap-2 px-2 pb-2` 内最右端，`ml-auto`；与左侧回形针对称
- 形态：`IconButton`（ui/IconButton，ghost variant、默认尺寸 h-7 w-7=28px）+ `Square` 图标 16px / stroke 1.75；不带文字
- 可访问名称：`aria-label`「停止」；`title`「停止本会话全部 agent」
- 色调：默认 `text-secondary`（ghost 自带）；hover 转 `text-status-error`（className 覆盖 ghost 的 `hover:text-primary`）
- 显示条件：`activeSessionId` 在场 && 非 `readOnly` && `useSessionRunning` 为真
- 点击：进入「停止中」态（disabled + `title`「停止中…」）→ `ipc.session.stopAll(sessionId)`（失败 alert，照 InputToolbar 旧 endCycle 的错误处理样式）→ 5 秒定时器兜底解除禁用允许重试；运行态归零（hook 转 false）即恢复隐藏并复位
- Enter 仍是发送（不动现有按键处理）

- [ ] Step 1: 红灯（锁 8，§12.1.8）——①队长流式中 → 显示 ②仅周期 open（无流）→ 显示 ③无任何运行 → 隐藏 ④readOnly → 隐藏 ⑤点击调 `session:stopAll`（window.api 边界 mock，照 BubbleToolbar.test 模式）⑥点击后停止中禁用、5s 后解除（fake timers）⑦运行归零后按钮隐藏复位
- [ ] Step 2: 跑红
- [ ] Step 3: 实现（hook + 按钮；组件卸载清理定时器）
- [ ] Step 4: 跑绿 + typecheck
- [ ] Step 5: Commit `feat(im): 输入框停止按钮（会话级急停唯一入口）`

### Task 6: 续期卡「就此停止」改为真实停止

**Files:**
- Modify: `renderer/src/components/im/BudgetRenewalCard.tsx:106-113`
- Test: `renderer/src/components/im/BudgetRenewalCard.test.tsx` 扩展

**Interfaces:**
- Consumes: `ipc.session.stopAll(sessionId)`（Task 3 语义已就位——挂起期间在跑的子 agent 会被真正停止）
- Produces: 无（叶子行为修复）

实现：照 `onRenew` 的 busy/error 模式新增 `onStop`——`setBusy(true)` → `await ipc.session.stopAll(sessionId)` → 成功 `setHandled('stopped')`、失败 `setError`；「就此停止」按钮 `onClick={() => void onStop()}`、disabled 随 busy。终态文案「已停止——本回合到此为止」保留。

- [ ] Step 1: 红灯（锁 16，§12.1.16）——点击「就此停止」→ `session:stopAll` mock 被调（含 sessionId）；失败路径显示 error、卡片保持三动作态
- [ ] Step 2: 跑红
- [ ] Step 3: 实现
- [ ] Step 4: 跑绿 + typecheck
- [ ] Step 5: Commit `fix(im): 续期卡「就此停止」改为真实会话级停止`

### Task 7: 端到端回归锁 + 全量验证 + 矩阵回填

**Files:**
- Create: `electron/tests/integration/stop-roundtrip.test.ts`（或并入 `cycle-sync-roundtrip.test.ts` 新场景——以夹具顺手为准）
- Test 全量：根 `npx pnpm@9.0.0 typecheck` + 根 `npx pnpm@9.0.0 test`（双 workspace）
- Modify: `.omo/feature-matrices/2026-11-24-single-turn-response.md`（W5 回填 P2 行）

**Interfaces:**
- Consumes: Task 1–6 全部产出；`cycle-sync-roundtrip.test.ts` 的 `mkCycleRigs` 真机夹具模式（真 RouterService / 桥 / runner，mock 只落 LLM / 子进程壳 / process.send）

e2e 断言（真链路停止全流程）：

1. 2 链并行 `dispatch` → 队长单回合挂起（周期 open）
2. `stopAll(sessionId)`
3. 断言：队长流 aborted（**恰一条顶层队长消息行**——停止不新增队长行）；链全部 cancelled；锚点 `closed`；汇总行 `user_ended` + 未验收链 verdict `interrupted`；零 `systemKickoff` 唤醒；零聚合 steer；人工请求全 cancelled
4. 停止后用户发新消息 → 新锚点（新周期）、队长开新回合（这是合法的新周期，不是唤醒）

- [ ] Step 1: 写 e2e 红灯（对未实现前应红的行为——本任务在 Task 3 完成后开工，目标全绿；若断言天然绿，在报告说明保护方向）
- [ ] Step 2: 跑绿；气泡「已中断」呈现核对（AgentStreamBubble 既有 aborted STATUS_TONE 面——验收项，非新实现）
- [ ] Step 3: 全量验证：根 typecheck（双 ws 0 错）+ 根 test（electron + renderer 全绿）；vitest 异常退出清孤儿；全量后清 PPID=1 Electron 孤儿（iserror-propagation 每次全量泄 2，已知）
- [ ] Step 4: 矩阵 W5 回填（P2 行每格测试名证据或「待 P3/P4」）
- [ ] Step 5: Commit `test: 停止切片端到端回归锁与全量验证`

---

## 执行注记

- Task 2 → Task 3 强顺序（stopAll 断言依赖 verdict 语义）；Task 3 → Task 4/5/6（停止语义先就位）；Task 4/5 依赖预览确认；Task 7 收口。
- 每任务独立实现者 + 任务级评审（spec 合规 + 质量），最终整支评审一次 + 唯一修复波。
- 预览文件 `.omo/previews/2026-11-25-stop-button.html`（本计划开工时同步产出）——Task 5 的定值清单即预览合同的「定值对照纪律」输入，落码逐项核对。
- 遗留对照：P1 交接备忘 §二的开工须知四条全部就位（矩阵第 5 行已修 / 六契约行本计划 Task 1 落 / `BudgetRenewalCard` 本计划 Task 6 / `deliverAcceptanceToPm` sink 归 P4）。
