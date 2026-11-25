# 单回合应答模型 P2 → P3/P4 交接备忘

日期：2026-11-25 · 分支 `feat/dispatch-scheduling-p2-stop`（基于 P1 head `a7c3dea9` 堆叠）· P2「停止」切片已完成（`a7c3dea9..13932e29`，9 提交：1 计划 + 7 实现 + 1 终审注释修复；整支最终评审 With fixes → 修复波 → 复审全闭合）
依据：`docs/specs/2026-11-24-single-turn-response-design.md` §8/§10/§12.1 锁 7/8/16 · 消费面矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md`（gitignored，P2 节 + W5 回填就绪——**P3 开工时从本 worktree 复制**）

## 一、P2 已落地（P3/P4 的依赖面）

- **停止 = 本会话急停，唯一入口在输入框底行右端**：`useSessionRunning` hook（`sessionHasRunningTurn` ∨ `hasOpenCycle` 布尔 selector，`renderer/src/components/im/useSessionRunning.ts`）+ IconButton/Square 停止按钮（预览 A 组定值合同全落；hover 状态红、停止中 5s 兜底解除、readOnly 隐藏）。
- **`RouterService.stopAll` 六步完整急停**（router-service.ts）：①清注入合批队列（`clearPendingCycleInject`）→②取消链（`cancelBySession` 循环）→③中止流（`abortTasksBySession`，**每条流武装 5s 强杀兜底**——`armForceKill` 与 `abortStream` 共用）→④关人工请求（`closeSessionHumanRequests`，lifecycle-runs 单点出口 + repo `cancelPendingBySession` 会话级）→⑤`endCycle('user')` 闭周期→⑥清待投递。各步 fail-soft；返回形状不变；hub `delegation-ports` 共用即得语义。
- **`endCycle('user')` = 停止语义**（cycle-lifecycle.ts）：b0 不登记问题包、c 步零聚合 steer（仅 timeout 注入）、未收口链 verdict 一律 `interrupted`。
- **verdict 四值契约两端**：`CycleVerdict.outcome` 加 `interrupted`（electron 产 / renderer `cycle-rows.ts` 解析 / RunPanel variantLabel「用户停止」）。userStop 判定序（P2-R2）：completed→accepted、failed→rejected、assigned→rejected 打回，其余全 interrupted「已中断（用户停止）」；默认模式逐位不变。
- **退役**：IPC `agent:abortTurn` / `cycle:end` 双通道六层两端删除；气泡停止按钮（BubbleToolbar streaming 分支 + isStreaming prop）；工具条「结束周期」+ ConfirmDialog。保留三入口：`agent:abortStream`（流级）/ `session:stopAll`（会话级）/ `dispatch:cancelChain`（链级，InFlightPanel）。
- **续期卡「就此停止」真实停止**（BudgetRenewalCard → `ipc.session.stopAll`）。
- **e2e 成对锁**（`cycle-sync-roundtrip` ③⑤）：裸 `endCycle('user')`（有收尾轮、回执驱动）vs `stopAll`（无收尾轮、恰一条队长行）——「停止 vs 闭合」行为差被结构性锁定。全量终态：electron 665 文件/6726 用例 + renderer 272/3828 EXIT=0（de8fe9e5；其后仅注释行提交）。

## 二、P3（子 agent 条目）开工须知

- P1 交接备忘（`docs/analysis/2026-11-25-single-turn-response-p1-handoff.md` §三）全部沿用：条目代表链（`deriveLanePhase` 同源）、七态映射、`focusChain(taskId, cycleNo)` 反查、定位后自动展开、`SubAgentSection` 退役、`AggregatedDispatch` 缺 taskId 的反查方案、气泡衔接（新旧气泡承接条）。
- **矩阵从本 worktree 复制**（`.omo/feature-matrices/2026-11-24-single-turn-response.md`——P2 节 + W5 回填 + P4 登记就绪）；P3 行标「待 P3」。
- P2 可复用面：`useSessionRunning` 的布尔 selector 模式（条目状态消费同型）；停止后链 `cancelled` 的 lane-status（条目「已中断」状态源之一）。
- 预算挂起态注意：awaiting_renewal 流非 streaming 但周期 open → `useSessionRunning` true（停止按钮在场，spec §13 预算挂起态可用性已核）。
- 条目锁（§12.1 锁 9）按设计 §9.1-9.5；预览（条目七态）P3 开工时出。

## 三、P4（清场）清单增量（P2 终审分诊 + 矩阵登记）

P1 交接备忘 §四的清单全部沿用，P2 新增（矩阵 :438/:439 与台账分诊汇总）：

- **死代码裁定**：`agent:abortStream` 通道（preload:210——renderer 生产调用方已归零，主进程 session-lane.ts:75 内部调用方在，裁定通道删留）；`dispatchRegistry.cancelByPmStream`（dispatch-registry.ts:294——生产调用者归零、仅单测自养，裁定删留）。
- **注释簇**：`abort-inflight-tool.test.ts:5` / `dispatch-task-ledger-terminal-skip.test.ts:4`（历史叙事补「入口已随 P2 退役」）；`cycle-sync-roundtrip.test.ts` 头注释「无收尾轮零新行」措辞（③ 行数也是 1，行级区别是终态 aborted vs done）+ `:715` 硬编码行号。
- **测试补强**：MentionInput ⑦ 句柄面锁（`vi.getTimerCount()===0`）/ ⑧ 失败后 `toBeDisabled`；BudgetRenewalCard 重试成功后旧 error 清除断言；stopAll ②→③ 时序探针锁（现由六步同步结构保证）。
- **UI 打磨**：停止按钮 disabled+hover 视觉微差（一行 `disabled:hover:*` 收敛到预览层叠口径）。
- **条件项**：`closeSessionHumanRequests` 的 human:changed 推送（P2-R6：现与 markTaskCancelled 同口径无推送；App 级验收用户反馈需要才加）。
- **不修已裁**：`anchorPayloadOf` 双 parse（测试风格）；`stoppedStreams` = 命中 runner 数（既有合同）。
- **观察项**：renderer 全量偶发 1 例未识别 flaky（2026-11-25 终态验证首跑 1 failed，同树重跑恒绿零失败；electron 无此象）——P4 若复现再定位。

## 四、App 级验收观察项（momo-acceptance，合并后做）

- 真实内置 agent（pm-agent + coder）组队的停止全流程（矩阵 W4 Q8 builtin 锚点口径——单测夹具种入定义，真内置归 App 级）。
- 停止按钮真实视觉（预览 A 组对照截图）/ 误触率观察（spec §13 无二次确认的既定取舍）。
- 停止后请求面板刷新体验（P2-R6 已知行为：不实时刷新，刷新即消）。
