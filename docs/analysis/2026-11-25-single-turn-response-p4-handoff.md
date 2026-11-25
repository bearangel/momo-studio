# 单回合应答模型 P4 清场 · 收官交接备忘

日期：2026-11-26 · 分支 `feat/dispatch-scheduling-p4-cleanup`（基 = main `0e467cbe`，P1–P3 已合入）· P4「清场」切片已完成（`0e467cbe..` 至 P4 收尾，23 提交：1 计划 + 19 实现/修复 + 2 终审修复波 + 交接；整支终审 With fixes → 唯一修复波 → 复审全闭合）

**四切片收官**：P1 运行时（`fee959d5..bae84553`）· P2 停止（`a7c3dea9..11e733be`）· P3 子 agent 条目（`11e733be..3a0bcac7`）——三者已合入 main（alpha.75）；P4 清场待合入（合入时 alpha +1 → alpha.76）。设计权威：`docs/specs/2026-11-24-single-turn-response-design.md` §14 切片 4（完成标志：全量测试 + typecheck 全绿；无死导出——**已达成**）。

## 一、P4 已落地

**删除面**（95 文件，净删约 1200 行）：
- bg 执行体族：`executeDispatchBg` / `executeGather` / `bgHandles` / `gatherWaiters` / `waitEntryFromBg` / `executeStatus` / `executeCancel` + `dispatch-bg.test.ts` + `__resetBgStateForTest` 拆卸链；R16 校验化简为 `pendingReplies.has`。
- 自动投递唤醒死路径 + `deliverAcceptanceToPm` 空壳与 sink 装配。
- 死 API / 死通道：`cancelByPmStream`、`takeDeliverable`、`agent:abortStream` 三层暴露（保留 `abortStreamBySessionId` 内部函数）、acceptance 第四通道整链（`LifecycleEventChannel` 收窄；保留 `lifecycle-runs.ts` 的 dispatch 不走 autoAccept 分流 return）。
- `MessageList` 不可达 `LaneBlock` 分支 → 组件与测试整删，`formatAgoLabel` 迁 `renderer/src/lib/relative-time.ts`。
- B-1 兜底组「全部完成」标记（`RunPanel`）。

**命名与注释**：`resolveWakeTarget → resolveDeliveryTarget`、`HumanAnswerKickoff` 族 → `HumanAnswerDelivery`、`insertMessageRowsWithTaskPrefix → messageRowsWithBodyPrefix`（测试 helper）；prompt 文案对齐现状（`accept_task` / `reject_task` 描述、steer 拒绝提示）；旧语义（唤醒 / Kickoff / bg / sink / 自动送达）注释清理。

**测试**：P1 十一项补强 + P2/P3 四项（停止按钮句柄锁、续期卡旧 error 清除、stopAll ②→③ 时序探针、锁 12 归属）+ 承接打磨；既有卫生问题修复——`iserror-propagation` 孤儿泄漏（根因：stdio 用例从不 `stopAllMcpForWorkspace`；**全量后孤儿计数 0**）、`view-server` 并发时序 flaky（假时钟确定性推进）、`process-registry` 时序（条件轮询替代固定 sleep）。

**文档**：周期模型 spec 五处作废注记、评估备忘「保留两入口」作废、单回合 spec 附录 A.4/A.5 清偿与 §13 已知限制（P4-R6/R9）、CHANGELOG「单回合应答模型 P1–P4」账本条目。矩阵 `.omo/feature-matrices/2026-11-24-single-turn-response.md` W5（P4）回填。

## 二、产品侧修复披露（清场中发现的真缺陷）

`electron/src/main/sandbox/process-registry.ts` `readCwds`（darwin 孤儿清扫）：lsof 批查在块内含已退出 pid 时 **exit=1 抛错、整块 stdout 被丢弃**，其余活 pid 静默漏杀——单进程零负载可确定性复现。修复（`135561f9` + `14ac0ccf` + `b70951ab`）：catch 先解析 `err.stdout`，仅对仍缺 pid 分半重试；超时半行加固；预算收敛（基线单次 10s 无整批 → 现单次 3s / 整批 10s、子调用受剩余预算钳制，主进程同步阻塞上界有界）；超时与预算耗均有 warn。**击杀集合 / 孤儿判定 / 读不到 cwd 即跳过三条不变**（三轮评审逐项核）。回归锁：`process-registry.test.ts`「活 pid 与已退出 pid 同块」（darwin-only，结果级）。3s/10s 目前无真机观测数据——P4-R18 留的口子，靠两条新 warn 的真机数据验证。

## 三、历史会话可见变化（合入即生效）

- 运行面板兜底组「全部完成」标记删除（存量 bg 会话开面板不再出现——链卡自身终态徽标仍在）；兜底组 tooltip 文案更新。
- IPC 对外面缩小：`agent:abortStream` preload 暴露删除（renderer 零消费；主进程内部函数保留）。
- 条目可达名含耗时·工具次数；停止按钮禁用态悬停不再显 hover 色。

## 四、残留与后续待办

**待用户裁定（P4-R20，修复波复审残留 5 条 Minor，约 10 行纯文档/测试）**：CHANGELOG `:45` 三处措辞精度（「彼时仅覆盖超时路径」行为层面不准 / 「4/9 复现」非该 bug 复现率 / 「lsof -tiTCP 5s 超时链」丢 ps 环节且易读成发生过超时）；`dispatch-auto-delivery.test.ts:337` 的 `toContain('无需重发')` 对新旧文案都通过（补钉子）；矩阵列（已同步）。

**后续待办**：
1. **术语统一**：`dispatch-registry.ts`「落行 / 投递 / 补投」混用；`stream/export-aggregator`「gather 旁路」注释；`router-service.ts:1783`「【dispatch 回执自动送达】」运行期字符串（被十余个测试与 migration 056 锁定——改不改需单独裁定）；`docs/specs/2026-09-24-v2.9-event-driven-dispatch.md:100` 仍逐字引用旧 steer 文案且单回合 spec §15 关系表未列它；若干测试标题/注释（`worker-steer-consume` / `dispatch-race-regression` / `subtask-stop-cancel-chain`）。
2. **MCP 握手失败/挂起漏杀收尸**（`host-manager.ts:189-211`，既有产品缺口）：connect 抛错时子进程不可达；connect 挂起时 `stopAll` 永久 await。
3. **`readCwds` 跟进**：级联前 `ps` 预剔除已退出 pid（2k−2 次额外 lsof 可降到 0）；`parseInto` 提级加表格化回归锁；回看两条新 warn 的真机数据验证 3s/10s；`process-registry.ts:141-142` 注释「旧版」歧义订正。
4. **测试侧**：`process-registry.test` pid 读取 `exit → close` + 3 fork 端口每 fork 独占（`PORT = 18923 + random(100)` 并行有撞车面）；`MessageList.test.tsx` afterEach 补 `streamState.streams` 复位；acceptance 套件 mock runner 补 `notifyTaskReply` no-op（吞错日志噪声）；相对时间单源化（`LastActivity` 私有 `formatAgo` 格式不同，需产品确认）。
5. P2 worktree 遗留 1 个 iserror 测试孤儿（归该 worktree 清理）。

**App 级验收清单（momo-acceptance，合并后一次做完）**：
1. e2e `hub-distribution.spec.ts` 场景 16（条目忙态 → 面板停止 → 翻终态）零执行证据——**硬门禁**；其余 13 场景未体检。
2. 停止按钮禁用悬停态截图对照（P4-R19）；条目可达名/承接块/定格实感。
3. `readCwds` 两条新 warn 的真机观测（P4-R18）。

## 五、计划层教训（供后续切片）

- **裁定表里的「文档注记」与验收项（如「事后截图」）必须显式落进某个任务的 Files 清单**——P4-R6「不修，文档注记」与 UI 截图两项都因此静默漏做，被终审抓到。
- **改名/删除前的 grep 范围必须含 `electron/tests`**——P4-R3 曾因只扫 `electron/src` 误判符号不存在。
- **清场切片里发现产品 bug**：先复现取证（插桩/微基准）→ 评审确认语义安全 → 回归锁经红检查 → 账本如实披露（不把中间版参数或未验证归因写成事实）。
- 提交类型须与内容一致：含运行期字符串/日志代码的提交应是 `refactor`/`fix` 而非 `docs`/`chore`（`1754ce2a`、`c7d6528c` 已记账不 amend）。
