# 循环检测终止按失败回合收尾——设计

- 日期：2026-12-09
- 状态：已实施（2026-12-09；实施期修订记在附录 A）
- 取舍一句话：**「循环检测终止的回合是失败的回合——带上原因，走现成的出错路径」**
- 上游：bash 长命令转后台分支（`feat/bash-background-tasks`）真机验收的范围外观察与整分支评审 B 的点名；同类先例是 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` 的 D12（子 agent 调 `fail_task` 后回执仍报 completed，修成按失败收尾）

## 1. 问题

聊天循环的防循环保险丝（v1.5.6 引入，`runtime-entry.ts` 的 `runChatLoop`）：模型连续 3 次发完全相同的工具调用（同名 + 同参数），回合在第 3 次执行之前被强制终止。终止时发给主进程的结束信号是 `finishReason: 'stop'`，那句「检测到连续 3 次重复操作 X，已强制终止防循环」只是 `runChatLoop` 的返回值。于是每一个消费面都把它当成功：

| 消费面 | 改动前的表现 | 实际情况 |
|---|---|---|
| 界面（顶层会话） | 绿色「✓ 已结束 · 工具 N 次」，没有任何文字（验收证据 `239-E4C-no-notice-ended.png`） | agent 被强制掐断 |
| 看板任务的执行回合 | `agent-runner.ts` `transitionTaskTerminal` 按「正常收尾」走 `submitRun`，任务进「待验收」 | 工作没有完成，却被摆到用户面前请验收 |
| 派发链的子 agent | 回执按「终文非空」判成 `completed`，队长收到「已完成」；终文为空时正文就是那句提示，状态却是已完成 | 子 agent 被强制掐断 |
| 记忆提取 | 照常触发 | 从一轮空转里提取记忆 |
| 周期闭合 | 照常闭合 | —— |

这违反仓库红线「错误路径必须有专项用例；禁止错误处理里硬编码吞状态」（`momo-test-rules` 的 P0-3 同型：聚合器把失败流硬编码成 done）。

## 2. 目标 / 非目标 / 反目标

**目标**
1. 用户看得出这一轮是被强制终止的，以及为什么——刷新、重启之后仍然看得出。
2. 看板任务与派发链不再把被强制掐断的回合记成成功。
3. 不新增线协议取值、不新增界面元素。

**非目标**
- 不做「重试 / 换个说法再试」之类的操作入口。
- 不改防循环的判定规则（阈值、签名、bash 后台读取的豁免）。
- 不回填改动之前落库的历史回合。

**反目标**
- 给循环检测新增一个专门的结束原因取值或专门的界面态——那需要跨进程协议、聚合器、界面多处加分支，而语义上「没完成」本来就是失败（评审时的乙方案，否决）。
- 让任何观察者把循环检测终止的回合看成成功（界面、任务行、回执、周期汇总）。

## 3. 方案

### 3.1 运行时（`electron/src/main/agent/runtime-entry.ts`）

`runChatLoop` 里有两处循环检测终止点，同一次提交里一起改：

- **串行路径**（工具逐个执行前的检测）：命中时
  - 结束信号从 `{ finishReason: 'stop' }` 改成 `{ finishReason: 'error', error: 说明 }`；
  - `stats.loopTerminated = true`（`RunChatLoopStats` 新增的可选字段）；
  - 返回文本从「兜底才是提示」改成「已积累的正文 + 空行 + 提示」（`buildFinalText(说明, 说明)`）——此前模型先用分段工具落过一段正文再卡死时，返回值里只有那一段、提示会丢失。
- **派发段预检**（同一轮里连续派发段的截断）：`exitAfterSegment` 加可选的 `error` 字段；重复检测命中时填 `{ finishReason: 'error', error: 说明, fallbackText: 说明 }`，消费点据此发带 `error` 的结束信号、置 `stats.loopTerminated`、按同一口径拼返回文本。**预算截断的那一支不变**（仍是 `budget_exhausted`）。

说明只有一句，三个出口共用（结束信号的 `error`、返回文本、回执正文）：

```
检测到连续 3 次重复调用 <工具名>，回合已强制终止（防循环保护）
```

`3` 取自既有的 `MAX_DUPLICATE_TOOLS`，不另写一份。

### 3.2 派发回执（`dispatch-reply-status.ts` + 调用点）

判定纯函数 `resolveDispatchReplyStatus` 新增入参 `terminated: boolean`，与 `failed` / `aborted` 同级：

1. `adjudication` → `needs_input`
2. `failed || aborted || terminated` → `failed`
3. `hasFinalText` → `completed`
4. 兜底 → `failed`

`runTaskChatLoop` 的调用点传 `terminated: stats.loopTerminated === true`。链任务随之由既有的失败路径落 failed（`lifecycle-runs.ts`），队长按「失败立即」的既有通道收到回执。

### 3.3 主进程与界面：零改动

结束信号的取值集合没变（`stop | budget_exhausted | interrupted | error`），只是这一个出口从 `stop` 挪到 `error`。逐消费面的现成行为（机械枚举见消费面矩阵）：

| 消费面 | 现成行为 |
|---|---|
| `stream-relay.ts` 的 end 分支 | 消息行终态 `failed`；final 事件 `{ status: 'failed', error: 说明 }`——落库，刷新与重启后仍在 |
| `agent-runner.ts` `transitionTaskTerminal` | `failRun(taskId, 说明)`（派发链经 `chainFailureReason` 包一层）——看板任务不再进「待验收」 |
| `agent-runner.ts` 记忆提取的门 | `completedNormally = false`，不提取 |
| `agent-runner.ts` `maybeFireIdle` → `router-service.ts` `onPmIdle` | `forcedExit = true`：不闭合周期，回执投护照常 |
| 渲染层 `stream-aggregator.ts` | `status = 'failed'`、`error = 说明` |
| `AgentStreamBubble.tsx` / `AgentReplyGroup.tsx` | 红色「出错」+ 错误框显示说明 |

## 4. 兼容性

- **新旧进程混跑**（升级瞬间）：旧子进程发 `stop`、新主进程照旧当成功；新子进程发 `error`、旧主进程走它本来就有的出错分支。两个方向都不会崩。
- **存量数据**：改动前落库的循环检测终止回合仍是 done，不回填（没有可靠的判别特征：那时的提示没有落库）。
- **主进程与渲染层不需要发版配合**。

## 5. 已知限制

1. 队长自己的回合被终止时不闭合周期、不产汇总卡（出错回合的现成行为）。
2. 界面是通用的「出错」呈现，没有专门的「已终止」字样与图标。
3. 回执状态改成 failed 之后，链任务落 failed、不再走「交回即完成」；要不要重派由队长（模型）或用户决定。
4. 防循环的判定规则本身不变：豁免只认合法的后台读取形态（见 bash 长命令转后台设计 R13），畸形读取连续 3 次照样终止。

## 6. 验收（隔离实例 + mock 模型）

| 编号 | 场景 | 判据 |
|---|---|---|
| L1 | 顶层会话：mock 连发 3 次同参工具调用 | 界面红色「出错」+ 说明文字；刷新后仍在 |
| L2 | 看板任务的执行回合被终止 | 任务失败，失败原因就是那句说明；不在「待验收」列 |
| L3 | 派发链的子 agent 被终止 | 队长收到失败回执，正文含那句说明；链任务失败 |
| L4 | 回归：合法的带等待读取连发 4 次 | 4 次都执行、回合正常收尾（豁免不受影响） |

「真实模型会不会自己避免重复」在 mock 下不可验（n-a）。

## 附录 A · 实施期修订

- **A1 措辞改准（§3.1 的「已积累正文」来源）**：原稿写「此前模型先说了几句话再卡死时，提示会整个丢失」。读码核实：`runChatLoop` 每轮工具循环之后都会在 `runtime-entry.ts` 里把 `accumulatedText` 清空（v1.5.6 的防退化措施，见 `accumulatedText = ''`），所以终止时累积文本恒为空；返回值在终止时非空的唯一来源是模型先调过 `reply_segment`（分段工具）落进去的已持久化段落。§3.1 已改成「此前模型先用分段工具落过一段正文再卡死时，返回值里只有那一段、提示会丢失」。回归锁因此改用 `reply_segment` 造场景（`runtime-loop-guard-bg-read.test.ts` 的「模型先说了话再卡死」用例、`dispatch-parallel.test.ts` 的段内截断用例）。
- **A2 实施结论**：主进程与渲染层在产品代码上零改动——结束信号本来就有 `error` 取值，看板任务、记忆提取、周期闭合、界面聚合器都走现成的出错分支。除 A1 的措辞修订外，实现与设计一致，无其他偏离。
