# AGENTS.md

本文件为 AI agent 提供本项目的高价值操作指南。仅包含容易踩坑、不看就会出错的仓库特定信息。

## 语言要求

**所有代码注释、文档、说明文件使用中文。** 包括：源码内注释、commit message 以外的文档、README、AGENTS.md、设计文档、实施计划。代码标识符（变量名、函数名、类型名）保持英文。

## 项目概述

Momo Studio — 个人桌面端多 agent 协作平台。Electron + React + Node.js，单进程架构，本地零外部依赖。

v2.0.0 已发布（commit ac51236 起合并）。五期重构收官：

- P1 传输层内迁：移除 Matrix/Tuwunel 全家，`sessions` / `session_members` 表取代 Matrix room
- P2 UI 骨架与设置：自绘 TitleBar + 活动栏 + 统一侧边栏 + 设置独立界面
- P3 半成品处置 + IPC 收敛：provider platform 运行时接线、#T 任务 id 端到端、资源注册统一 `resource:*`
- P5 升级体验：旧库只读导出 Markdown/JSON，备份重命名 `.legacy-v1.bak`，首启一次性提示
- **2.1 研发期（alpha.77，2026-11-28 合入 main）**：自主主 agent 重构——派发不等待 · 攒齐再叫 · 连续回复框，取代 11-24 的单回合应答模型（设计 `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`）；同期封堵了「测试夹具写进用户真实库」的隔离漏洞（`docs/dev/testing.md`）。
- **alpha.78（派发按供应商并发上限，2026-11-29 实施）**：每个模型供应商一个并发上限，超限的派发排队、「派发不等待」不变；配额续跑按同一上限让位、模型请求重试退避带随机抖动（设计 `docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`，实施期修订见其附录 D；要点见下文「架构关键点」）。
- **派发链摘出任务看板 P2（2026-11-30 实施，分支 `feat/dispatch-chain-off-task-board-p2`，叠在 P1 之上）**：协作机制工具按运行时角色注入——派发、追问、交回结果、提问、报告失败由平台在每一轮按 agent 当时的角色（队长 / 子 agent / 执行者）决定可见面，用户不勾选、编辑器里不出现；删除 `accept_task` / `reject_task`（迁移 090）；配额续跑轮带派发上下文并关闭裁决通道；代问绑卡按被问的任务判——自己的看板任务或已停下等决定的任务才绑（设计 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.3，实施期修订见其附录 E；要点见下文「架构关键点」）。
- **派发链摘出任务看板 P3（2026-11-30 实施，分支 `feat/dispatch-chain-off-task-board-p3`，叠在 P2 之上）**：看板摘除派发链——看板卡片、计数、归档面、来源筛选、`#` 提及菜单不再出现派发链，会话界面照常读到；设计三期至此全部落地（设计 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.5，实施期修订见其附录 F；要点见下文「架构关键点」）。
- **智能体配置界面统一（2026-12-03，分支 `feat/agent-config-ui-unify`）**：新建 / 编辑 / 配置预置 / 成员编辑收成一个 1000px 双栏弹窗（B 分组目录 + 中文名牌；2026-12-03 验收反馈后弹窗 840 → 1000、目录列 148 → 280、面板 grow 跟随行高〔两栏底边齐平〕，设计附录 C），详情面板改为「只列已启用」的能力卡（custom / builtin / marketplace / hub / smithery / plugin 来源同一张卡），4 步向导删除、成员编辑换双栏壳；纯 renderer 重组（主进程 / IPC / 能力合并零改动，提交载荷形状不变）。消费面矩阵 `.omo/feature-matrices/2026-12-03-agent-config-ui.md`（W1–W5 全过）；定值 / 明暗 / 600 高走预览门禁 + 真机验收（设计 `docs/specs/2026-12-03-agent-config-ui-unify-design.md`，计划 `docs/plans/2026-12-03-agent-config-ui-unify.md`）。
- **技能库界面优化（2026-12-05，分支 `feat/skill-library-ui`）**：技能分类〔本机标签——记在 `skill_categories` 表，不写进 SKILL.md、不参与能力合并与 spawn〕落到四个用户可见面：资源库技能页分类筛选、三个新建 / 导入入口（表单 / zip / Git）可选分类、智能体配置与团队附加能力的技能页签按分类分组〔组头一键勾整组〕、技能详情面板分类可改 + SKILL.md 正文 + 文件清单 + 安装目录〔在文件夹中显示〕；表单新建弹窗改 1000px 两栏（左表单右实时预览）。消费面矩阵 `.omo/feature-matrices/2026-12-04-skill-library.md`（W5 已按真机验收回填）；真机验收报告 `.omo/qa-reports/2026-12-05-skill-library-ui/`（首轮 `report.md` + 修复环后的定点复验 `report-recheck.md`；目录在 worktree 里、gitignored）。**2026-12-05 验收反馈修订**（分支 `fix/skill-ui-feedback`，设计附录 F）：技能详情的安装目录挪到最后一段、技能项的状态段改名「来源」且不显示类型文字、内容框上限提到窗口高度的 60%；分类提示与导入说明行改短、弹窗里的分类字段只留占位提示一句；四个弹窗的「选择文件...」由纯文字改为描边按钮。消费面矩阵 `.omo/feature-matrices/2026-12-05-skill-ui-feedback.md`（W5 已回填）；真机验收报告 `.omo/qa-reports/2026-12-05-skill-ui-feedback/report.md`（15 个测试点，pass 13 / n-a 2）。设计 `docs/specs/2026-12-04-skill-library-ui-design.md`，计划 `docs/plans/2026-12-04-skill-library-ui.md`；要点见下文「架构关键点」。
- **插件总闸覆盖插件智能体（2026-12-06 实施，分支 `feat/plugin-master-switch-agents`）**：插件在某个工作空间停用后，它自带的智能体在该工作空间「保留但不可用」——不进任何选择类界面（@、下拉、列表）、不能启动、不被拉起、不被派发 / 指派，重新启用后原样恢复；另修「资源库的插件启停开关不随工作空间切换刷新」。数据一行不动：一个判定函数、一道拉起总闸、各入口提前拒绝。消费面矩阵 `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md`（W5 已按真机验收回填）；真机验收报告 `.omo/qa-reports/2026-12-05-plugin-master-switch-agents/report.md`（42 个测试点，pass 37 / fail 2〔一个已修、一个记为已知限制〕/ n-a 3；目录 gitignored，收尾时已拷到主检出〔不含隔离实例的浏览器缓存〕）。设计 `docs/specs/2026-12-05-plugin-master-switch-agents-design.md`（实施期修订见附录 A，已知限制见附录 B），计划 `docs/plans/2026-12-05-plugin-master-switch-agents.md`；要点见下文「架构关键点」。**2026-12-07 界面跟进**（分支 `feat/plugin-unavailable-followup`）：有成员但没有可用的时三个弹窗的空态说「当前工作空间无可用智能体」（不解释原因）；看板卡片 / 任务详情的执行者名字单行截断、标记排不下才换到名字下方（方案 C）；团队面板把标记并进成员 chip（整块琥珀色，画法甲）。设计 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`，计划 `docs/plans/2026-12-07-plugin-unavailable-followup.md`。
- **bash 长命令转后台（2026-12-07 设计，12-07 / 08 实施，分支 `feat/bash-background-tasks`）**：bash 前台等待到点不再杀进程，转入后台并返回编号；新增显式后台（`run_in_background`，输出直接落文件）与读取（`bgId` + `waitMs`）两种调用形态，不新增工具名；写拦截只在命令结束时检测；循环检测对「真在等」的读取做有边界的豁免；`process_keep` 的说明放宽。消费面矩阵 `.omo/feature-matrices/2026-12-07-bash-background-tasks.md`；设计 `docs/specs/2026-12-07-bash-background-tasks-design.md`（附录 A 独立评审后的修订、附录 B 写计划时的修订、附录 C 实施期修订），计划 `docs/plans/2026-12-07-bash-background-tasks.md`；2026-12-08 真机验收通过（隔离实例 + mock 模型、28 个测试点全过，报告 `.omo/qa-reports/2026-12-07-bash-background-tasks/report.md`〔gitignored〕；验收查出并修复了工具面板说明条的溢出〔Task 13〕；「真实模型会不会自己选对调用形态」在 mock 下不可验）；要点见下文「架构关键点」。
- **循环规则改用 cron 并提供可视化设置（2026-12-07 设计、12-08 实施，分支 `feat/cron-recurrence`）**：看板任务的「循环规则」从三种固定预设改成 cron 表达式并提供可视化设置界面——负责人的原始例子「每周一到五，8 点开始，每隔 2 小时，18 点结束」就是 `0 8-18/2 * * 1-5`；界面点选、手写表达式、agent 的 `create_task` 三个入口存成同一种东西（设计 `docs/specs/2026-12-07-cron-recurrence-design.md`〔实施期修订见其附录 D，R-P1–R-P16；已知限制见其 §6〕，计划 `docs/plans/2026-12-07-cron-recurrence.md`〔执行期核对见文末〕，消费面矩阵 `.omo/feature-matrices/2026-12-07-cron-recurrence.md`，真机验收报告 `.omo/qa-reports/2026-12-07-cron-recurrence/report.md`〔gitignored，在 worktree 里〕）；要点见下文「架构关键点」。
- **启动握手与人工答复唤醒可靠性（2026-12-10 实施，分支 `fix/agent-wake-reliability`）**：修两个「agent 没被叫醒」。① **启动期 MCP 发现加独立预算**（单 server 10s / 总 20s，`mcp-bridge.ts` 的 `BOOT_MCP_DISCOVERY_*`；预算超时 / 跳过走既有 `mcp-discovery-failed` 登记、首回合起点重试恢复），父进程 runtime 握手超时 30s → 60s（`runtime-spawner.ts` 的 `RUNTIME_READY_TIMEOUT_MS`，带关系锁 ≥ 总预算 + 30s）——此前 boot 里逐 server 30s 的发现叠在父进程 30s 握手里，任一 MCP 慢必超时（回合起点重试与工具调用仍是 30s，预算只在 boot）。② **`RouterService.routeHumanAnswer` 投递队列**——人工答复（question / manual_action / tool_gate 未消费，经 `deliverHumanAnswer`）在目标队长忙时不再 steer 进正在结束的回合（那回合不会再有下一轮 LLM 请求，steer 会丢答复），排队到回合结束的空闲边沿叫起新回合；flush 范围是本 leader 名下**全部**有排队项的会话（返回值只看结束会话是否被叫起，兄弟会话的叫起不吞结束会话的周期闭合）；新回合 task-config 发出后清掉更早、且属本回合 agent 的排队项（新回合历史已含答复行）；`stopAll` / 会话解散 / `RouterService.stop()` 三处清队列。有未闭合周期的会话保持既有 `user_note` 注入路径。已知限制：队列内存态不跨重启、周期路径残留竞态、「task-config 已发出、子进程读历史前」窄窗口可能重复叫起一次（设计 §9）；成员级停止与派发失败**不**清队列（§9.7，另行立项）、跨会话 flush 不复核预算挂起（§9.8，minor 留待后续）、人工答复叫起失败后周期不闭合且界面无提示（§9.9，另行立项）。**Windows 真机复验（慢 MCP 握手 + 面板答复唤醒 + 回归）待负责人执行**（单元 / 集成门禁全绿不等于真机已验）。设计 `docs/specs/2026-12-10-agent-wake-reliability-design.md`（实施期裁定 R-P1–R-P12 见其附录 B），计划 `docs/plans/2026-12-10-agent-wake-reliability.md`。**2026-12-11 延后小项修复批次**（分支 `fix/agent-wake-reliability-followups`）：合入前评审分诊的 14 条评审小项里 13 条在测试与注释层面、1 处是生产文案取整（超时秒数），运行时行为不变——预算用例补「重试仍是 30s」与「后续 server 钳到剩余预算」两把锁并静音 stderr，超时文案取整（`mcp-bridge.ts` 的 `formatTimeoutSeconds`：至多一位小数、整秒不带小数点）；人工答复排队补合并 / 多会话 / 先叫起不闭合 / `stop()` / 叫起失败五组锁，`RouterService.stop()` 清周期注入窗口补接线锁；人工答复载荷改精确对象 + 键集断言；fork 夹具的 LLM 端点由恒 400 改回一帧合法补全（`tests/agent/fake-llm-sse.ts`，两个 fork 用例的 end 由 `error` 变 `stop`）。设计附录 C，计划 `docs/plans/2026-12-11-agent-wake-reliability-followups.md`。
- **Windows 进程归属与回收（2026-12-11 设计并实施，分支 `fix/windows-process-ownership`）**：给 Windows 补进程图与归属引擎——单次 PowerShell 异步单飞快照 + 登记 shell 为根、按父 pid 链加创建时刻认后代的纯函数归属判定 + 核对身份的逐跳树杀 + `kv_store` 台账；四消费点共用同一套引擎（`process_list` / `process_keep` / `process_kill` 接通、回合 500ms 防抖收割、全平台有预算异步退出序列与 win32 双扫复核、启动按台账清扫），另补跨平台 runtime 子进程 IPC `disconnect` 收尾退出安全网；POSIX 路径与 renderer 零改动。设计 `docs/specs/2026-12-11-windows-process-ownership-design.md`（实施期修订 R-P1–R-P12 见其附录 A，已知限制 L3–L11 见 §7），计划 `docs/plans/2026-12-11-windows-process-ownership.md`（执行期修订见文末），消费面矩阵 `.omo/feature-matrices/2026-12-11-windows-process-ownership.md`（W5 已回填自动化证据）；**Windows 真机验收 S1–S7（设计 §8.4）与 `win-process-view.win32.test.ts` 待负责人在 Windows 上执行**；要点见下文「架构关键点」。

## 架构关键点

v2.0.0 设计取舍一句话：「单进程 Electron + 内置 SessionService + 进程内事件分发」。细节以 `docs/specs/2026-08-23-v2.0.0-platform-refactor-design.md` 为准，要点如下供快速对齐：

- **sessions 内核**：`sessions` / `session_members` / `message_events` 表是单一真相源；`message_events.seq` 自增主键 = 时间线性显示的天然全序
- **task-driven runtime**：AgentRunner + WarmPool（K=1 预热——池只对冲新链首次派发的冷启动；任务期常驻，常驻上限 4、空闲 10 分钟回收，调度线性化 spec §4.2）+ MessageEventBuffer（50ms/30 条批落盘）；废弃 v1 双轨 runtime-manager
- **v25 agent 域（去编排）**：`workspace_agent_members` 成员制（无 role/parent，同 ws 同 def 唯一）取代 `agent_assignments`；agent 定义全局化（`workspace_id` 列已 DROP）；多 agent 协作走「团队」（`teams`/`team_members`，leader+成员），dispatch 注入按会话快照判定（成员>1 且 is_leader，`buildDispatchSnapshot` 在 spawn 时定型）；会话双类型（快速/协作），`workspaces.default_agent_instance_id` 支撑快速会话；依据 `docs/specs/2026-08-31-agent-team-session-redesign.md`
- **dispatch + stream 事件链**：RouterService 切输入源（Matrix event → SessionService 进程内事件）；dispatch 走内部事件桥；子 agent 的结果**不再经 task_reply 直推**（该通道已退役、生产零调用点，`handleTaskReply` 只剩测试与 IPC 兼容路径），改由主进程的投递队列送达（见下条）
- **自主主 agent（2026-11-26 设计，2026-11-28 合入）**：取舍一句话「派发不等待 · 攒齐再叫 · 连续回复框」，依据 `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（实施期修订见其附录 C，AL-R5–AL-R43）。要点：`dispatch` / `dispatch_followup` 立即返回任务号（工具结果带 `subStatus: 'dispatched'`）；链落定即落**回执行**（`sender='system'`、不带 `streamSessionId`、带结构化标记 `{kind:'receipt', taskId, round, status}`；回执身份 = taskId + 轮次 + 状态）；回执经每会话投递队列 `receipt-delivery.ts` 送达——主 agent 忙则注入当前回合、闲则攒齐叫起一次，失败 / 需裁决 / 追问轮例外立即；三类回合入口（用户消息 / 人工答复 / 叫起）共用同步占道 `session-lane.ts`（按「会话 + agent」计）；周期闭合挂在主 agent 的空闲边沿并带一次收尾提醒，未决事项以交接行转给用户；界面把同一 agent 的连续输出与回执行套进回复组外框（`AgentReplyGroup`）。写路径红线不变：任务 / run / 人工请求只经 `lifecycle-runs.ts`。
- **派发按供应商并发上限（2026-11-28 设计，11-29 实施）**：取舍一句话「超出上限的派发排队，派发不等待不变」，依据 `docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`（实施期修订见其附录 D，DPC-R1–DPC-R18）。要点：每个模型供应商一个并发上限（留空 = 3、0 = 不限制）；`dispatch-concurrency-gate.ts` 是派发的准入闸门——`routeDispatch` 调 `admitOrEnqueue`，超上限的子任务排队（账本行 `assigned` + `routing_json` 带 `dispatchQueue` 标记、链表 `queued`、泳道相位 `queued`），名额在链落定时归还并补位；有效在跑数取闸门在跑与数据库口径的并集（闸门放行的链只数一次）；配额续跑在 executor 的 `launch` 里按同一上限让位；模型请求重试退避带随机抖动；队长（主 agent）自己的请求、普通会话与任务看板的任务不计入上限。写路径红线不变（排队行的**状态写入**只经 `lifecycle-runs.ts`，排队标记是非 status 写）。
- **P2P/LSP 已移除（2026-10-20）**：P2P 联网子系统（Ed25519/mDNS/TCP/资源分享/任务镜像）与 LSP 子系统整体删除（spec `docs/specs/2026-10-20-remove-p2p-lsp-design.md`）；后续联网走 momo-hub（**已立项**：独立仓 `momo-hub` v0.7.4+，协议 1.12.0——跨节点任务委派/人工介入/两段式验收/steer 指令通道；studio 经 `electron/package.json` pin `github:bearangel/momo-hub#vX.Y.Z`）、LSP 需求以插件形式回归
- **任务生命周期 v2（2026-11-13 起，三期已交付）**：spec `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md`——`task_runs`（单活动 run 部分唯一索引）与 `human_requests`（tool_gate/question/manual_action/acceptance 四类，超时五策略 sweeper）两表 + 任务状态机十一态（`waiting_human`/`submitted` 新态，`in_progress→completed` 已删——**两段式验收**——只用于用户任务（`origin ∈ {user, peer_draft}`），派发链交回即完成、不进入待验收（见下条）：agent 只能 submit，accept/reject 归发起方，打回带理由生成 rework run）；跨节点协议 1.11/1.12（版本门四象限降级）；`lifecycle-runs.ts` 是任务/run/human_requests 的**唯一写者**（十处逃生门收敛 + write-path-consolidation 回归锁）；写路径改动须走该服务，禁止直写 `updateTask({status})`（delegation-sync/桥的 hub 权威镜像豁免在案）
- **派发链不是看板任务（2026-11-29 设计，三期已全部实施）**：取舍一句话「主 agent 在会话里派发子 agent，不是看板任务——子 agent 交回结果，这条链就结束」，依据 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`（实施期修订见其附录 D / E / F，已知限制见其 §10）。两件事：① 派发链（`tasks.origin='dispatch'`）不出现在看板、不进入待验收；② 协作机制工具由平台按角色注入，不进用户的工具清单。P1 落「不进入待验收」——子 agent 交回即完成：`lifecycle-runs.ts` 的 `completeDispatchChain` 在同一事务里走完提交与自动验收（任务行 `in_progress → submitted → completed`、run `running → submitted → accepted`），只发最终事件、不建 `human_requests`、中间态不发插件事件；完成回执到达时任务上仍有未决的提问 / 授权卡 → 同事务改绑会话级（`task_id` / `run_id` 置空、仍 pending）后照常落定，不转等待（整分支评审 F-R2，附录 D「整分支评审修复波」一节）——给 completed 分支加回「转等待」是把这个裁定改回去；队长对已交回（终态）的链代问时落会话级卡，答复照常送达主 agent（F-R1）；迁移 089 收口存量；周期判定、收尾提醒、交接行、汇总卡里不再有「待验收」这一类。「按角色注入」已随 P2 落地（2026-11-30，见下一条）；「不出现在看板」已随 P3 落地（2026-11-30，见再下一条）；`accept_task` / `reject_task` 已删除（迁移 090）。写路径红线不变（落定函数在 `lifecycle-runs.ts` 内；改绑用的 repo 函数 `detachPendingNonAcceptanceByTask` 只从落定函数调用）
- **协作机制按角色注入（2026-11-29 设计，P2 已实施）**：取舍一句话「派发、追问、交回结果、提问、报告失败由平台在每一轮按 agent 当时的角色决定，用户不勾选、编辑器里不出现」，依据同一设计的 §5.3（实施期修订见其附录 E）。三层缺一不可：① 机制工具恒进启动白名单（注入即授权，`spawn-helpers.ts` `buildSpawnOpts`）；② 可见面逐轮按角色决定——`runtime-roles.ts` 判定角色：队长（会话有成员且它是 leader）→ `request_human`；子 agent（本轮带派发上下文）→ `request_adjudication` / `fail_task`；执行者（本会话在跑的看板任务**指派给本实例**，或未指派且本实例是会话队长）→ `submit_task` / `fail_task` / `request_human`；叠加取并集，`complete_task` 对任何角色都不可见；③ 执行体按角色校验——`task-tools.ts` 的 `assertMechanismToolAllowed` 排在各执行分支首行，越权调用零副作用（模型看不到的工具仍可能被幻觉调用），`request_human` 对带子 agent 角色的回合一律拒绝。名单的唯一真相源是 `tools/catalog-entry.ts` 的 `MECHANISM_TOOL_NAMES`（零依赖叶子模块，与目录层字段 `tier` 由 `tools-catalog` 测试双向锁死）；`tools:getCatalog` 只下发能力工具（`selectableToolCatalog()`），`mergeCapabilities` 在读侧剔除机制工具名，编辑器里「可派发成员」并入「在看板上建任务」一行。三条配套规则：派发链配额续跑轮由 `resumeTask` 补派发上下文并**关闭裁决通道**（`dispatchContext.adjudicationClosed`——链已在队长侧落定，裁决无人受理）；代问绑卡按**被问的任务**判：只有调用者自己的看板任务、或已停下等决定（`waiting_human` / `paused`）的任务才绑卡；别人的在跑任务与在跑的派发链落会话级（不能按调用者角色判——团队目标看板任务里的队长同时是执行者）；执行者探针读库失败留痕（库未初始化的静默只在没跑迁移的测试里出现）
- **看板摘除派发链（2026-11-29 设计 §5.5，P3 已实施）**：取舍一句话「看板不显示派发链，会话界面照常读得到」。界面只有一个任务 store，所以不在查询里简单排除：`renderer/src/stores/task.store.ts` 的 `load` 并行两查后合并进同一个 `tasks` 数组——看板查询**恒带**非派发来源（`origin: boardOrigins()`；不带键 = 不过滤 = 把派发链查回来）、派发链查询单列（`origin: ['dispatch']`），两个窗口各 500 互不挤占，合并序 createdAt 降序、同刻 id 降序。看板组件（`TaskBoardView` / `GroupManageList` / `useGroupActions`）一律经 `selectBoardTasks(state)`（按 `tasks` 引用做模块级缓存）只读非派发任务；不经 store 的五处查询（归档分组视图、归档面板打开与恢复后重拉、侧栏归档计数、`MiddlePanel` 的「指定会话」关联任务）都带 `origin: boardOrigins()`。来源筛选 `TASK_ORIGINS = ['user', 'peer_draft'] as const`（「编排任务」删除，旧偏好里的 `'dispatch'` 读时剔除）；`#` 提及菜单排除派发链（`MentionInput` 本地过滤——并发闸门排队的链是 `assigned` 态，否则会进「选择要引用的任务」）；`BoardCard` 与 `TaskDetailPanel` 的派发分支（「编排」徽标、只读态）已删除——前提是派发行到不了详情面板（`setSelectedTaskId` 的七处写入口里两处能送进派发 id 的已关掉）。主进程写守卫 `assertNotDispatchRow` 保留作纵深防御。
- **团队附加能力按会话作用域生效（2026-12-01 设计，分支 `feat/team-scoped-capabilities`）**：取舍一句话「团队能力只在从该团队建立的会话里生效，agent 在快速会话里仍是通用 agent」，依据 `docs/specs/2026-12-01-team-scoped-capabilities-design.md`（实施期修订见其附录 C，D14–D26）。要点：`team_capabilities` 表 + `sessions.team_id`（迁移 094；从团队建的协作会话与团队任务执行会话写入，团队会话里 `create_task` 只在挂团时落 `source_session_id`）；运行时加一维作用域——注册表键 = `runtimeKey(scope)`（基础作用域 = `instanceId` 本身、团队作用域 = `instanceId@teamId`，单点派生在 `runtime-scope.ts`），每作用域一份 WarmPool + AgentRunner，`buildSpawnOpts({ teamId })` 在三层合并之后并入团队层（最后的并集，成员 removed 不否决）；**runner 查找一律经 `RouterService.runnerFor(sessionId, instanceId)` 或 `scopeForSession` 解析，禁止裸 `runners.get(instanceId)`**——2026-12-02 整分支评审实录：`cycle-lifecycle.ts` 一处漏网，团队会话硬超时的聚合注入静默失效；防线是 `tests/agent/runner-lookup-lock.test.ts` 的源码读取型允许清单锁（新增合法查找点必须同步改清单）。启停：`stopAgentRuntime({ kind: 'member' | 'scope' }, trigger)` 判别联合，成员级 = 全部作用域 + `last_running=0`，作用域级不动 `last_running`、任务暂停与在途链止损只落本作用域（`settleChainsOnAgentStop` 的 `teamFilter`）；**改配置不停机**（2026-12-02 起走池内配置代际，见下一条；旧的归零边沿换芯队列已删除）；团队作用域不预热、首次使用懒拉起，归零 10 分钟后回收（D21）；团队解散先停活作用域再删行、再清扫一轮（D3 / D26）。界面：`TeamCapabilityPicker` 写穿、`TeamsPanel` 徽标、会话头团队徽标。反目标：让基础作用域的成员拿到团队能力、或让团队会话落到基础作用域的 runner。
- **运行时配置代际——改配置不停机（2026-12-02 设计，分支 `feat/warm-pool-config-generation`）**：取舍一句话「正在跑的那一轮不变，下一轮起用新配置」，依据 `docs/specs/2026-12-02-warm-pool-config-generation-design.md`（取代 12-01 设计的 §4.6 / §4.7）。要点：`WarmPool` 给每个子进程打配置代际标签——`reconfigure()` 第一行同步抬代际，之后任何 `acquire` 只发当前代际（旧代际且**借用计数 > 0** 的常驻只跳过不杀、计数为 0 的销毁；并发回合可共用一个常驻子进程，最后一个借者归还时才销毁 / 重武装），旧代际最后一个借者归还即销毁；`destroyAll()` 是终态（晚到的子进程立即 kill、`releaseResident` 不接收归还）。注册表 `reconfigureScopeRuntime(scope)`：经 `start-chain` 的 `buildMemberRuntimeOpts(instanceId, teamId)` 重算 → **先写 `scopeConfigs`、再 `pool.reconfigure()`**（顺序不可反，D4）→ 每个 await 后复核池仍在册；同键按运行键串行（后发起者赢）；`reconfigureMemberRuntime / Team / Workspace` 只枚举活作用域 / 在线成员。触发源：agent 自改（`resource-ops` 的 `callerReconfigureNow` → 立即重配置，`'next-turn'` 返回值不变）、团队能力增删、成员能力 / 模型变更、改定义（`reconfigureRunningInstancesByDefinition`）、工作空间分配增删（`allocation:add/remove`）、技能更新 / 上传安装 / git 导入 / 市场安装器、供应商更新、成员 API key override（`reconfigureAllRunningMembers` fire-and-forget + 部分失败汇总 warn）；**MCP 连接字段编辑不接重配置**（AGENT_CONFIG 只带 `mcpNames`，生效靠池驱逐——接了只是无效代际）；**插件停用 / 重载**自 2026-12-02 起也走「先失效 MCP 池、再逐成员重配置」——前提是 `getOrStartMcp`（MCP 按需启动唯一入口）的插件守卫拒绝拉起已停用插件的 MCP（桥路径的 workspaceId 取 `runtimeConfig`，不信任子进程消息）；撤销边界：MCP / hooks / service 立刻断，**插件工具与插件技能在旧代际在跑回合内仍可用到回合结束**；**仍停机**的只剩真正的停止（成员移除 / 定义删除 / 团队解散 / 用户停止）；切换默认 agent 不再重启任何运行时（D8）。池的 spawn 闭包读 `scopeConfigs.get(key)` 而不是捕获构造时的 opts。唯一妥协：改配置后的第一个新回合可能现孵进程（macOS 数百毫秒、Windows 数秒）。反目标：给任何「改配置」路径加回 `stopAgentRuntime({kind:'member'})`；给 MCP 连接字段编辑接重配置（无效代际）；绕过 `getOrStartMcp` 直接拉起 MCP。配套要点：常驻判定 `hasWaitingDispatchWork` 按 `AgentRunner.teamId` 作用域过滤（基础 `IS NULL` / 团队 `= ?` / `undefined` 全量，各有正反向锁）；`buildMemberRuntimeOpts` 住 `agent/member-runtime-opts.ts`（叶子，静态 import；注册表 / start-chain 不再调用期动态 import）；团队能力的「已失效 / 不可用」引用在选择器里单列可移除、已选数取候选交集（`listTeamCapabilities` 回传 `unresolved*`，含插件停用的 MCP）。
- **marketplace + skill**：资源库 source（builtin / marketplace / custom / smithery）；内置 agent YAML 落 `electron/resources/agents/*.yaml`（现仅 `general-assistant`；加载与幂等入库 `electron/src/main/agent/builtin.ts`，预设启用 `preset.ts`）；marketplace 目录 `resources/marketplace/catalog.json`
- **MCP OAuth 注册策略与发现（2026-11-30 设计，12-01 主进程落地）**：取舍一句话「预注册 → 复用 → 动态，发现以 401 头为准」。要点：每个 MCP 一块设置——`mcp_definitions.oauth_client_json`（迁移 091，非密四项）+ Client Secret 只进密钥环（`oauth.mcp.<mcpName>.client_secret`），读写走 `oauth:getMcpClientConfig` / `oauth:setMcpClientConfig` 两个 IPC；注册策略三级（填 Client ID = 预注册 → 同 issuer+resource 复用已登记回调地址的旧客户端 → RFC 7591 动态注册），默认回调 `http://127.0.0.1:48484/callback`（`DEFAULT_MCP_CALLBACK_PORT`），预注册端口被占不换端口、复用被占落动态；`oauth_connections.client_origin`（迁移 093：`'preregistered'` / `'dynamic'` / NULL=非 mcp 来源与存量行，视为自动获得）——复用级排除预注册来源，清空 Client ID 即回到动态注册；发现 `resolveMcpAuthorization`（`oauth/mcp-discovery.ts`）：探测 401 头的 `resource_metadata` 优先（填了元数据地址则直连），候选含基路径形态（去结尾 `/mcp`、`/sse`），scope 四级取值（设置 → 401 头 → 资源元数据 → 授权服务器元数据，取不到省略），`resource` 取资源元数据声明否则规范化端点地址、令牌交换与刷新同带；浏览器回调链失败（回跳 `error=` / 超时 / 换令牌被拒）经 `setAuthorizationFailureListener` 推送等待框，提示按阶段取表（回跳五码全表、换令牌只认客户端与范围三类）；轨迹与失败标题里的地址剥查询串（`?token=…` 不进 `main.log`）；整行覆盖注册（`registerMcpDefinition`）对**同一个插件**（`source` 同为 plugin 且 `plugin_id` 相同，`keepUserState` 三合取）保留 OAuth 绑定两列与启停，`oauth_client_json` 恒保留，非插件来源的覆盖安装仍清绑定。写路径红线不涉及本条：OAuth 连接行只经 `oauth/store.ts`，不经 `lifecycle-runs.ts`。界面（2026-12-02 落地）：新建 / 编辑远程 MCP 的表单有「认证方式：无 / OAuth」选择器，选 OAuth 时预注册设置随表单一次保存、遇 401 自动发起授权（`RegisterMcpDialog`）；编辑面的认证区块有「高级：OAuth 设置」折叠（`McpOAuthSettings`，独立保存）；三处错误区统一 `OAuthErrorBlock`；默认回调地址经 `oauth:getMcpOAuthDefaults` 下发；内网验收（§14 A2–A4）未做。
- **技能分类（本机标签）（2026-12-04 设计，12-04–05 实施，分支 `feat/skill-library-ui`）**：取舍一句话「分类记在本机、不写进技能文件，只管可见层」，依据 `docs/specs/2026-12-04-skill-library-ui-design.md`（实施期修订与勘误见其附录 D，已知限制见其 §10，跟进项见其附录 E）。要点：**数据**——`skill_categories` 表（迁移 095；键 = 来源 + slug，与资源 id 三元组一致），只存用户显式设置的值，缺省读时派生（用户值 > 插件名 > 系统预置 > 未分类），行常驻不清理（卸载后重装同名技能沿用原分类）；`listResources` 在出口给已安装的技能行填 `skillCategory`，依赖装配 `loadSkillCategoryDeps`（`skill/category.ts`）永不抛错（分类表与插件清单各自降级 + warn）。**唯一校验点** `normalizeSkillCategory`（`electron/src/main/skill/category-rules.ts`，零依赖叶子——`zip-uploader → category → locate → zip-uploader` 成环，规则一带依赖即成环，有源码读取型的依赖锁）：trim 后 1–40 码点、不含控制字符、精确匹配（大小写与空白差异算不同分类，没有合并界面）；渲染层 `renderer/src/lib/resource-helpers.ts` 镜像常量（契约测试读主进程源码），只用于即时提示与详情面板调 IPC 前的拦截，不是校验点。**四个创建入口**（表单 / zip / Git 导入 / `create_skill` 工具）共用留空归一 `normalizeOptionalSkillCategory`：留空（含 `null`）= 不改动该技能已有的分类；分类校验先于任何写盘；zip 中途失败时已处理（含同 hash 跳过）的技能照记分类，记分类失败只留日志、不盖原始异常。创建入口写盘后经 repo 直记初始分类（`storage/skill-categories/repo.ts`），**不经** `setSkillCategory`；后者（`skill/category.ts`）只用于改已装技能的分类：定位 → 校验 → 写 / 删行 → 广播 `resource:changed`。**三条 IPC 只收资源 id**（`resource:setSkillCategory` / `getSkillContent` / `revealSkillInFolder`，经 `parseSkillResourceId` 反解，非技能 id 一律拒绝）——渲染层不能传路径；`revealSkillInFolder` 用 `locateSkillDir` 定位——它只返回 realpath 后仍落在来源根目录内的目录，定位不到返回 null、自身不抛；handler 见 null 抛中文错误，命中则 `shell.showItemInFolder(<目录>/SKILL.md)`；`getSkillContent` 定位不到时降级返回候选路径与空内容（目录已删则 `dirExists: false`），不抛；连候选都没有（未安装 / 符号链接逃逸）才抛。`setSkillCategory` 的 handler 在写库前没有 `await`（有回归锁）——IPC 按到达顺序同步写，所以渲染层不加在途守卫。**`resource_list`** 的技能条目带 `category`，`source` 与分类键都经 `resource/library.ts` 的 `installedSkillLibrarySource`（与资源库行 id、详情面板写分类的键同源：`skill_definitions` 行有 hub 记账才是 `hub`）——不要在任何地方再手写一份「`listInstalled` 的 marketplace 标签 → 资源库来源」的映射。**分类控件 `SkillCategoryField`**（`resource-library/`，受控、不调 IPC）：失焦即提交草稿；窗口失活的失焦（`document.hasFocus()` 为 false）保留草稿〔仅单测，真机无法模拟〕；输入法组字未上屏时失焦不提交（Chromium 失焦时 `compositionend` 与 `blur` 在同一任务）〔CDP 模拟复验，真实输入法待人工复核〕；展开时当前值在候选里才高亮，不在候选里（空值、「未分类」）无高亮——无高亮时 Enter 只收起不提交，未分类技能不会被一次误按的 Enter 改掉分类；超长（> 40 码点）即时提示；可选清除（`allowClear`）与禁用态（`disabled`）。在 `ui/Dialog` 里下拉展开期间 Esc 只收下拉——经 `lib/escape-consumers.ts` 的消费登记，Dialog 在 `onClose` 前先问登记表（未登记时行为不变）。**消费面**：技能页签（智能体配置四入口 + 团队附加能力）按分类分组（系统预置 → 其余按名称 → 未分类）；组头勾选是**一次性批量勾选**（提交载荷仍是 slug 数组，不引入按分类的绑定）；团队选择器候选不含插件技能（主进程团队能力校验不认插件技能）；技能页分类筛选纯前端过滤，「全部」的哨兵是空串（分类名经校验永远非空，不与用户起名的分类撞车）。反目标：分类参与能力合并或 spawn；把分类写进 SKILL.md；放开 `file:revealInFolder` 的工作空间沙箱。
- **插件总闸覆盖插件智能体（2026-12-05 设计，12-06 实施，分支 `feat/plugin-master-switch-agents`）**：取舍一句话「保留但不可用——数据一行不动：一个判定函数、一道拉起总闸、各入口提前拒绝」，依据 `docs/specs/2026-12-05-plugin-master-switch-agents-design.md`（实施期修订与勘误见其附录 A，已知限制见其附录 B；计划 `docs/plans/2026-12-05-plugin-master-switch-agents.md`；上游是 `docs/specs/2026-10-21-plugin-scoped-activation-design.md`——它的总闸自本分支起也覆盖插件自带的智能体）。要点：**判定单一入口** `agent/definition-availability.ts`——「插件智能体在这个工作空间能不能用」只在这里判，经 `plugin/registry` 的 `isPluginEnabled` 读启停表、每次现算、不缓存不加列；非插件定义（builtin / custom / marketplace）恒可用且不触库；成员表在不在走 `storage/db.ts` 的 `tableExists`；载荷上的 `unavailableReason` 是可选字段（缺省 = 可用）。**两道拉起闸**：`buildSpawnOpts` 首行抛 `AgentUnavailableError`（四条拉起路径都经它），`registerTaskDrivenRuntime` 首行按实例复核、不可用就不建池不写注册表（堵「过了首行闸、`await` 之后插件才停用」的窗口）；开机恢复跳过不可用成员。**闸只在入口**——`addMember` / `createTeam` 等服务层原语不加闸（镜像落位、引导落库、预置团队直接调它们，复制进来的不可用成员按判定自然不可用）；名单排除在 `buildDispatchSnapshot`（不列、不计入成员数）、`list_delegation_targets`、`resource_list`、节点查看 `assembleWorkspace`，委派进站解析返回 null、节点快照不改。**停用 = 挂起**：`suspendAgentRuntime` 是成员级停止的运行时面（暂停在跑任务 → 销毁全部作用域 → 止损），**不写 `last_running`**；止损回执与暂停原因各有挂起变体（`AgentStopTrigger.suspended`）；重配置循环不分启停方向跳过不可用成员。**启用 = 放行**：收尾 `releasePluginAgents`（`notifyExecutor()` + 广播 `session:listChanged`）有三个写入点——`plugin:setEnabled` 与镜像启停经 `rebuildWorkspaceRuntimes({ pluginAgents: 'release' })`、安装 / 重装链直接调；启用不主动重建运行时，已暂停的任务不自动续跑。**`lastRunning` 语义不变**（仍是 DB 里的在线意图，被挂起的成员可能仍是「在线」）：渲染层判在线一律经 `lib/member-status.ts`（`memberStatus` 三态 / `isMemberOnline` / `availableMembers` / `sessionMembersReadOnly`），源码读取型锁 `member-status-lock.test.ts` 的允许清单为空——新增读取点不要绕开 helper。**负责人的硬规则**（2026-12-06）：选择类界面一律 `availableMembers(...)`，不列已停用插件的智能体 / 技能 / MCP（不做成禁用项、不带标记）；管理面经 `memberStatus` 三态保留并标 `插件已停用`（`UNAVAILABLE_LABEL`，统一 warning 色；成员卡片的启动 / 停止按钮不渲染；**2026-12-07 跟进**：团队面板的不可用成员并进成员 chip——整块 warning 档、名字后接「· 插件已停用」，不再渲染 `UnavailableMemberTag`（画法甲）；看板卡片 / 任务详情的执行者名字单行截断（`title` 给全名、图标 `shrink-0`）、标记排不下才换到名字下方（方案 C），不带标记的长名字也单行截断；有成员但没有可用的时三个选择类弹窗的空态说「当前工作空间无可用智能体」（`allMembersUnavailable` / `NO_AVAILABLE_MEMBERS_LEAD`，不解释原因；一个成员都没有时仍是原句）——设计 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`）。配套：编辑任务弹窗在当前指派不可用时给中性占位选项（`value` = 当前指派 id），不动它保存则指派不变（`task:update` 只对变化的指派值校验）；`TeamDialog` 编辑态隐藏不可用成员、保存不移出；`session:listChanged` 后重拉当前会话成员与工作空间成员；发送失败时输入框上方显示主进程原话。反目标：给选择类界面加回不可用成员的禁用项 / 标记；给挂起写 `last_running`；给服务层原语加闸；让 `plugin:listAssembledTools` 等选择类数据源带 `includeDisabled`（带 opts 的只有插件详情 `getPluginDetail`，且收窄到 `pluginId`）。
- **bash 长命令转后台（2026-12-07 设计，12-07 / 08 实施，分支 `feat/bash-background-tasks`）**：取舍一句话「**到点不杀，转后台——一条命令可以活得比一次调用久；一套服务要活得比一个回合久，靠保留**」，依据 `docs/specs/2026-12-07-bash-background-tasks-design.md`（附录 A 为独立评审后的修订、附录 B 为写计划时的修订、附录 C 为实施期修订；已知限制见其 §9）。要点：**不新增工具名**——`bash` 有三种调用形态（启动命令 `command`；显式后台 `run_in_background: true`；读取 `bgId` [+ `waitMs`]），授权面、可见面、工具目录、能力面板、预置清单全部不动，`inputSchema` 不带 `required`（没有无条件必填的参数，校验由工具自己做）。**前台路径不动**：`timeoutMs`（默认 30000，钳制 [1 秒, 120 秒]）的含义是「前台等待上限」，到点未结束不杀进程，登记后台命令并返回编号；短命令的返回文本逐字不变。**两种后台形态、两种输出通道**：到点转后台走管道（运行时子进程继续排空、内存尾缓冲，只保证回合内）；显式后台的 stdout / stderr 直接写日志文件（`<userData>/tmp/bash-bg/<编号>/out.log|err.log`，追加模式打开、文件描述符当 stdio（目录 0700、文件 0600，Windows 忽略），不依赖运行时子进程），有 1 秒启动握手窗口（启动就退出且进程组为空 → 按前台结果返回；起了服务自己返回 → 登记后台命令并注明）。**要保留到后续回合的服务必须用显式后台启动**（到点转后台的命令保留之后不保证存活）。模块：`tools/background-tasks.ts`（按流归属的后台命令表、循环检测的豁免谓词 `isExemptBgReadCall`、`groupAlive`、`bgStatusLabel`、流收尾清理 `disposeBgCommands`）、`tools/background-output.ts`（管道尾缓冲与日志文件游标，对外同一个 `BgStream`；**读取契约**：`hasUnread()` / `hasMore` 只在还有可交付的完整字符时为 true，「有没有新输出」一律问 `hasUnread()`，空读取不等于没有未读）、`tools/shell-background.ts`（`prepareShellSpawn` / `killProcessGroup` / `spawnExplicitBackground` / `readBackground`）、`agent/bash-bg-logs.ts`（主进程：启动时清空日志根目录、每秒把超过 1 MiB 的日志清零，定时器回调整体兜底）。日志根目录写日志一侧经 `paths.ts` 的 `resolveBashBgDir()` 取，主进程清扫经同一模块现算同一路径、不建目录——`ToolContext.userDataDir` 是 Electron 的 userData，不是同一个目录，不拿它拼。**写拦截只在命令结束时检测**（握手窗口内启动就退出时、以及已结束后的第一次读取），口径与前台相同；运行中的读取只在段尾追加提示，不上报、不杀进程；检测只看命令的输出（累计输出含转后台之前已交付的部分），不看命令文本；读取时命中走与前台同一套 `runWriteGate`——放行后按启动它的那次调用的形态重启（新编号），括号一段以「已获得授权并重新启动（原编号 …）。」开头。**循环检测只豁免「真在等」的读取**：`runtime-entry.ts` 的两处签名统计都先问 `isExemptBgReadCall`（`bash` + `bgId` + `waitMs > 0` + 命令未结束 + 未到上限 + 上一次读取有进展或确实等过至少 1 秒；只认合法的读取形态——带多余 `command` / `run_in_background` / `timeoutMs` 的调用 execute 必拒、照常计数），其余读取照常 3 次终止；每条后台命令每回合另有两道上限（累计等待 60 分钟、读取 300 次；到上限的文案先给此刻的真实状态再按形态给出路——显式后台读日志目录、到点转后台没有落盘日志，结束探测在读取上限判断之前跑、到上限的显式后台状态也先落准）。**回收规则不变**：后台命令归这一回合——进程组在 spawn 时登记、回合结束由主进程整组回收；运行时子进程在 `sendEndChunk` 里 `disposeBgCommands(ctx.streamSessionId)` 清表并删除未保留的显式后台日志目录；`process_keep` 成功后把应答里进程组对应的后台命令标成已保留（返回文本是新口径「用完可用 process_kill(port) 关闭」，命中的命令是 `auto` 模式时追加一句「保留之后不保证长期存活」；已结束的命令不标——pgid 复用时保留不落错对象）。读日志的 fs 错误（EACCES 等）不再被吞成「没有新输出」——读取立即返回并附一句说明（`BgStream.error()`，权限恢复自愈）；已结束命令的状态行秒数取结束时刻（`endedAt`），不随读取时刻增长。豁免判定与收尾清理的键一律是 `ctx.streamSessionId`（工具上下文的流 id；生产里与聊天循环的流 id 相等）。已知限制：Linux 上 bwrap 带 `--die-with-parent`、保留的服务活不过运行时子进程的回收，「经继承的文件描述符写日志」只在 macOS 上验证过；Windows 探不了进程组；显式后台命令在上次读取之后才结束时状态停在 `shell-exited`、下一次带等待的读取先落成 `ended` 并被豁免循环检测（豁免的是「上次读取之后才结束」的那一次，首次读取恒不豁免）；macOS 的启动清扫可能误杀守护化的服务（分不清负责人自己在终端里起的服务，设计 §9 第 9 条）。反目标：任何后台命令或服务在回合结束后仍然存活而未经过保留；短命令的返回文本发生变化；「超时」仍然意味着杀进程；因为输出里出现一句 `Permission denied` 就把正在跑的服务杀掉；循环检测整体失效；新增需要用户勾选的工具名。**工具面板的说明条会随描述变长溢出**（验收查出、Task 13 修复，设计附录 C16）：编辑弹窗工具面板的说明条（`CapabilityPanel` 的 `Strip`）说明加长后放不下会压页脚、把名牌挤没，已修成「可收缩 + 只有说明正文内滚 + 名牌区保底一行」，放得下时布局不变；**循环检测终止按失败回合收尾**（2026-12-09，设计 `docs/specs/2026-12-09-loop-guard-failed-turn-design.md`）——结束信号发 `error` 并带说明「检测到连续 3 次重复调用 X，回合已强制终止（防循环保护）」，界面显示「出错」+ 说明；派发回执按失败收尾（此前报「已完成」）；看板任务的**开场 kickoff 回合**是 ephemeral（`router-service` 明写不把 taskId 给 kickoff 流），此前与现在都不会在回合结束时自动转换任务终态——任务停在进行中并带「待收尾」提示（此前界面显示绿勾、看不出原因）；**重启后的断点续跑**（`resumeTask`，task-driven，任务处于 `in_progress`）**是**本改动影响到的路径——被终止时任务落 `failed`、原因就是那句说明，改动前按 `stop` 收尾进 `submitted`（待验收）。
- **循环规则（cron + 可视化设置，2026-12-07 设计、12-08 实施，分支 `feat/cron-recurrence`）**：取舍一句话「cron 表达式就是规则本身——界面、手写、agent 三个入口一种存法」，依据 `docs/specs/2026-12-07-cron-recurrence-design.md`（实施期修订见其附录 D，R-P1–R-P16；已知限制见其 §6；上游 2026-09-07 任务执行运行时设计的 §7、§11 已加注并写明 D5 失效）。要点：**规则三族**——`NULL`（不重复）/ `every:<n><m|h|d>`（间隔）/ `cron:<5 段>`（时间点），旧编码 `daily@` / `weekly@` 读时换算走同一引擎；**写入即校验、写入时归一**（`task:create` / `task:update` / `create_task` 三个写入口共用 `validateRecurrenceRule`，非法规则人话拒绝、零写入；写入口收到旧编码当场归一成 `cron:` 串、`every:` 归一成 `every:<n><unit>`）；**界面生成的形状必须可回读**（R4：每个形状恰好对应一条表达式、读回来还是同一个形状），手写表达式在用户没动过模型时不被改写成规范形态（动了才按模型重新生成）；纯规则模块与渲染层镜像（`electron/src/main/task/recurrence-rule.ts` ↔ `renderer/src/lib/recurrence-rule.ts`）由同步锁 `electron/tests/task/recurrence-rule-sync.test.ts` 绑定（锁① 去掉行首 `//` 注释行后逐字相同——缩进 / 行尾 / 块注释都参与比对，锁② 同名导出对同一批输入结果一致）——**两侧必须同一次提交一起改**；界面不自己算日期，预览一律走 `task:previewRecurrence`（主进程算校验 / 摘要 / 接下来几次）；首次运行对齐（U6 / R11）的边界：只认原文以 `cron:` 为前缀的规则、只对空的计划开始时间、只发生在看板入队与 agent 建任务两处，**任务真正启动时清掉已消费的计划时间**（`starter.ts` 的 `startTask` 在启动事务里写 `scheduledAt: null`——「提前启动 → 打回」后的返工立刻可跑）。反目标：给界面加回「裸表达式」主入口；让存量任务的卡片文字或续期时刻发生变化；单边改镜像；界面自己算日期（预览不走 `task:previewRecurrence`）；在「打开时的重置 effect」里设弹窗的 `recurrence` 状态（同一次提交里子组件的 effect 先于父组件执行，组件挂载时回传的归一规则与错误会被父组件的重置覆盖）。

- **远程 MCP 会话恢复与回合起点补发现（2026-12-09 实施，分支 `fix/mcp-session-recovery`）**：取舍一句话「带旧会话的 404 不是失败，是服务器说换张票再来——客户端按规范就地重建；启动时没发现到的工具不判死刑，常驻进程在下一回合开始时再找一次」，依据 `docs/specs/2026-12-09-mcp-session-recovery-design.md`（实施期修订见其附录 C）。要点：**甲 传输层会话恢复**——`HttpMcpClient` 在「带会话 id 的请求收到 404」时重新握手（单飞、握手期间其它请求先等、每个请求最多恢复一次、404 响应体即时取消、恢复成功记一条不带地址与凭据的日志），所有调用方无感（发现、`tools/call`、设置界面列工具 / 试调都受益）；**乙 回合起点补发现**——启动发现失败按 60 秒 / 5 分钟 / 15 分钟封顶退避登记（首次重试不等），常驻 runtime 在 `runTaskChatLoop` 的 `applyCycleCtxFromTaskConfig` 之后、两个浅拷贝之前重试，恢复的工具经 `unionDynamicToolNames` 并入白名单、经 `filterVisibleToolDefs` 进入 `ctx.tools`（单飞刷新整体、并发回合共用一次、换新数组、按名去重）；重试成功发追加型内部消息 `mcp-discovery-recovered`，主进程撤回该服务器已不成立的待发失败提示（待发列表按服务器去重）；等待期间装停止闩，经 `runChatLoop` 第 7 参走既有「已中断」路径（不落主进程 5 秒强杀）；发现失败的 MCP 工具被白名单拒绝时文案改为说明原因（`ToolNotAllowedError`，`deniedTools` 的拒绝不变；内部名与线协议名都匹配——工具不在本回合工具表时，模型用的是消毒后的线协议名，编解码器无从回映，消毒规则单源 `toWireToolName`）。反目标：把不带会话 id 的 404 也当会话失效重试；对 400 / 401 / 403 / 5xx 自动重试；让工具在回合中途出现或消失；在回合入口的「监听器注册前」窗口里补接中途补充（R18 已知限制）。
- **Windows 进程归属（2026-12-11 设计并实施，分支 `fix/windows-process-ownership`）**：取舍一句话「**登记的 shell 是根，按父 pid 链加创建时刻认后代，判不出就不杀**」，依据 `docs/specs/2026-12-11-windows-process-ownership-design.md`（实施期修订 R-P1–R-P12 见其附录 A，已知限制 L3–L11 见 §7）。要点：**单次 PowerShell 快照**（`sandbox/win-process-view.ts`：`Get-CimInstance Win32_Process` + `Get-Process.StartTime`〔防 PS 5.1/7 对 CIM `CreationDate` 的 Kind 差异，D3；显式 `$null -ne $st` 守卫与非负安全整数校验，R-P12〕+ `Get-NetTCPConnection -State Listen`，异步单飞、`{ fresh: true }` 可绕过两层单飞、失败抛错绝不当空）；**纯函数归属规则 `O1–O6`**（`sandbox/win-process-ownership.ts`）：单向余量（因果方向 `CLOCK_SLACK_MS = 50`，`IDENTITY_TOLERANCE_MS = 2000` 仅留退路与 O5 上侧，R-P5）+ 多根同命中及 O4 矛盾观测项均置争议不认（R-P6 / R-P12）+ 根仅参与开拍不早于其登记的快照（`takenAt ≥ spawnedAt`，O4 精确身份豁免，R-P7）+ 直接子进程窗口下侧改用调用 `spawn()` 前的 `spawnCalledAt − SLACK`（缺则退回 `spawnedAt − T`，R-P9；线协议 `proc-group:register` 带两时刻、新增 `proc-group:exit`）+ 死根窗口持有者三段闸且自己那一行有争议不取窗口（R-P10）；**核对身份的逐跳树杀与台账**：`sandbox/win-taskkill.ts` 在一次 PowerShell 调用内先核对 `(pid, startMs)` 再杀、沿父子表逐跳核对因果、**不用 `taskkill /T`**（D18 / R-P8，超时 `KILL_SCRIPT_TIMEOUT_MS = 15000` + `EXIT_WAIT_MS = 3000`；非零退出后复查是否已死或换身份，仍存活超时扣减 `killed`；子进程桥 `BRIDGE_TIMEOUT_MS` 提到 30s 带关系锁 R-P1）；顶端目标覆盖活后代却回报 `gone` / `reused` 时引擎保留根与 `observed` 待下拍按 O4 补杀（R-P11）；`sandbox/proc-ledger.ts` 落盘 `kv_store`（键 `proc_ledger`，零迁移，坏 JSON 按空并 warn）。**四个消费点**经 `process-registry.ts` 的 `winEngine()` 单点分派共用同一引擎（POSIX 实现体与现有用例一行不动，R-P2；Windows 路径经 `winRootsByStream` / `winKeptRoots` 按精确 `RootKey` 隔离，R-P12）：① 三进程工具（`listRoundProcessesWin` / `keepRoundProcessWin` / `killRoundProcessWin`，拍快照时一律 `fresh: true`〔`pgid` 路径按设计免快照〕，快照失败不清表不谎报，`kill` 经 `killRootsWithSnapshot` 绑定当次快照且零击杀报错转 `{ ok: false, error }`）；② 回合防抖收割（`reapProcessGroups` 500ms 防抖单飞清扫，不再无快照 `taskkill`）；③ 有预算异步退出序列（`quit-sequence.ts`，`QUIT_BUDGET_MS = 15000`，`before-quit` 三态防重入、停运行时与服务后 win32 走 `winSweepTwice`〔剩余 ≥ 6s 复核第二拍〕，完成重调 `app.quit()` 保留 `will-quit`、超预算经 `try/catch/finally` 显式 `closeFileIoForQuit()` 后 `app.exit(0)`，序列期间忽略 `second-instance`）；④ 启动清扫（`sweepTaggedOrphans` win32 异步发起 `boot` 清扫，入口冻结初始根键集且不抑制启动后新回合的 `reapRound`，按台账回收残留并清空台账）。**跨平台安全网（D11）**：runtime 子进程 `runtime-entry.ts` 监听 IPC `disconnect`（`tools/disconnect-exit.ts`），经 `filterLiveBgForDisconnect` 过滤（全平台跳过 `ended`、win32 额外跳过 `shell-exited`）后在 `DISCONNECT_CLEANUP_BUDGET_MS = 3000` 内逐次透传剩余预算调 `killProcessGroupSync` 收掉活后台命令并 `process.exit(0)`。反目标：按镜像名杀进程（`taskkill /IM java.exe`）；快照失败当作空结果继续杀或清表；日志记命令行（只记 pid 与镜像名，D15）；给归属规则加宽限窗（D14）；主进程专属模块（`win-*.ts` / `proc-ledger.ts` / `quit-sequence.ts`）引入 `electron` 运行期依赖或顶层副作用、或被 `agent/tools/` 子进程工具模块直接导入。
- **CI 三平台安装包构建（2026-12-12 设计、12-13 实施，分支 `feat/ci-packaging`）**：取舍一句话「**三平台 CI 全部走标准化打包脚本，tag 一推安装包和 Release 自己出来**」，依据 `docs/specs/2026-12-12-ci-packaging-design.md`（附录 A 独立评审裁定）与 `docs/plans/2026-12-12-ci-packaging.md`。背景：Build workflow 2026-07 起 30 连败、Release 为空——CI 从未产出安装包。要点：**新脚本 `electron/scripts/package-linux.mjs`**（对等 package-win 的 G1–G4 门禁、复用 `lib/package-mac-core.mjs`；打包走编程式 `build()`——`npmRebuild` 显式 `false` + 显式 `electronDist`，两个 electron-builder 陷阱在源头不存在；**Electron 二进制按需下载自愈**：`requireFromElectron('electron')` 对齐 package-mac——pnpm install 不执行 electron 的 postinstall 是三平台实证的怪癖，靠 require 触发 electron index.js 内置的 install.js 补跑，Build #31 linux job 实证缺失即死）；**build.yml job 图**：typecheck 前置（tag push 时先跑「tag 去掉 v == package.json 版本」fail-fast 断言，dispatch 跳过）→ 三平台打包（全部调 `package:mac|win|linux`，CI 零裸 electron-builder 调用）→ release（仅 `v*` 标签触发；`prerelease: contains(github.ref_name, '-')` 让 alpha 号永不误发正式版）；**rebuild 步骤形态是合同**：`working-directory: electron` + `pnpm exec electron-rebuild -f -o better-sqlite3,keytar`（checks.yml 逐字同款——`cd electron && npx …` 形态在 Windows pwsh 下解析不了 pnpm bin，Build #31 实证必挂）。已知限制（终审 parked-ok）：linux 产物过滤是 version 子串匹配、removeDefaultApp 清理未移植、G2 基准读得晚、无架构守卫（CI 恒 x64）——详见 `.superpowers/sdd/2026-12-12-ci-packaging/progress.md`。CI 实证：Build #32 三平台全绿（typecheck 32s / mac dmg 3m50s / win exe 5m13s / linux AppImage+deb 4m41s），GitHub 历史第一次 CI 产出安装包。反目标：`electron-builder -- <参数>` 命令行形态（`--` 陷阱）；CI 上 `--skip-verify`；把 `-w` 当 onlyModules 用。

## 关键命令

```bash
# 安装（命令统一写 npx pnpm@9.0.0，不依赖全局 pnpm 的版本）
nvm use 24
npx pnpm@9.0.0 install

# 测试（两个 workspace 同时跑）
# electron 套件经 scripts/test.mjs 跑在 Electron 二进制 node 模式（ELECTRON_RUN_AS_NODE，
# ABI 149 与 GUI/打包共用——2026-11-13 ABI 统一，不再 Node/Electron 来回 rebuild）
npx pnpm@9.0.0 test

# 单独跑一个 workspace
npx pnpm@9.0.0 --filter momo-studio-electron test
npx pnpm@9.0.0 --filter momo-studio-renderer test

# 跑单个测试文件
cd electron && node scripts/test.mjs tests/agent/stream-relay.test.ts   # electron 一律经 test.mjs（与全量同一条线，见上）
cd renderer && npx pnpm@9.0.0 vitest run src/lib/stream-aggregator.test.ts

# 端到端（Playwright，需要先构建）
npx pnpm@9.0.0 e2e

# 类型检查（先于测试执行）
npx pnpm@9.0.0 typecheck

# Lint（两个 workspace；注意 electron 的 lint 只扫 src/、不含 tests/——测试文件要手工 eslint）
npx pnpm@9.0.0 lint

# 启动开发模式（vite HMR + electron；页面来自 dev server，无 stale renderer 问题）
npx pnpm@9.0.0 dev

# 构建（已固化 NODE_OPTIONS=4096 防 Vite Monaco OOM；Windows 本地构建不支持——打包走 CI）
npx pnpm@9.0.0 build

# Windows 安装包标准化构建（构建 + 打包 + 对产物做 4 道门禁，详见脚本头注释）
# G1 asar 内协议包版本 = electron/package.json 的 pin；G2 协议 PROTOCOL_VERSION 与仓库实装一致
# G3 runtime 子进程 eager 依赖图零 electron 运行期依赖；G4 打包 runtime-entry 可加载
cd electron && node scripts/package-win.mjs          # 加 --no-build 复用既有 dist

# mac 安装包本地打包（Apple Silicon；原生模块预检 + 构建 + 打包 + 对产物做 5 道门禁，详见脚本头注释）
# G1–G4 同 Windows；G5 包内原生模块在打包运行时下真实加载。只支持 arm64；不主动签名、不公证
cd electron && node scripts/package-mac.mjs          # 加 --no-build 复用既有 dist
```

## 单元测试文件存放规范

| 位置 | 规则 | 强制机制 |
|---|---|---|
| 根 `tests/` | **仅 Playwright e2e**（`tests/e2e/*.spec.ts`），不放单元测试 | Playwright testDir |
| `electron/tests/` | 主进程单测**集中存放**，子目录镜像 `src/` 结构（`tests/agent/`、`tests/storage/`…） | `electron/vitest.config.ts` 显式 `include: ['tests/**/*.test.ts']`——放别处不执行 |
| `renderer/src/**` | renderer 单测**贴源 colocated**：`Foo.test.tsx` 与 `Foo.tsx` 同目录；**不要**建 `renderer/tests/` 或 `__tests__/` 子目录 | `renderer/vitest.config.ts` 显式 `include: ['src/**/*.test.{ts,tsx}']`——放别处不执行 |

裁定依据（2026-08-25 业界调研）：vitest/jest 官方对位置无意见，著名项目两模式并存（Vue/React 库场景用 `__tests__/`；VS Code/Joplin 应用场景贴源；Electron/Hyper/GitHub Desktop 集中）。本项目原则=各 workspace 向自身既有多数派收敛 + 显式 include 机械强制，杜绝同一文件两份副本分叉漂移（曾发生于 renderer/tests 与 src 同名测试）。

## 必须遵守的约束

- **Node 24 LTS**（2026-10-20 起，spec `docs/specs/2026-10-20-node24-electron44-upgrade-design.md`）：工具链与 App 运行时同为 Node 24 线（Electron 44.9 内嵌 Node 24.22；Node 20 已 EOL）。必须 `nvm use 24`（根 `.nvmrc` 已钉 24）。**2026-11-13 起 ABI 统一**：原生模块（better-sqlite3 / keytar）只有 Electron ABI（149）这一份——electron 的测试经 `electron/scripts/test.mjs` 跑在 Electron 二进制的 node 模式下，与 GUI、打包共用；所以 electron 的测试**不要用裸 `vitest` / 裸 `node`**（宿主 Node 24.14 是 ABI 137，加载不了原生模块），也不要再用 `pnpm rebuild` / `prebuild-install` 把原生模块换成 Node 版。
- **TypeScript strict**：禁止 `any`、`@ts-ignore`、`as any`。ESLint `no-explicit-any: error` 已启用。
- **Conventional Commits**：`feat:`、`fix:`、`chore:`、`docs:`、`test:`、`refactor:`。
- **版本号纪律（2026-09-13 起）**：产品版本号与 CHANGELOG.md 研发账本（v2.x 条目）**解耦**。特性 / 修复 commit **一律不动版本号**；合入大特性只把三处 `package.json` 的 alpha 号 +1（当前 `2.1.0-alpha.N`）；发正式版（用户明说「发版」）才定终号——默认打包累积特性定 `2.1.0`，破坏面达 MAJOR 四条则 `3.0.0`。策略全文：`docs/dev/release.md`「研发期版本号策略」。
- **UI 设计系统（v2.1）**：renderer 新代码只用语义 token（`bg-surface-*` / `text-secondary` 等），禁标准 Tailwind 色阶类、禁 inline 硬编码颜色、禁 emoji 图标（用 lucide-react，16px / stroke 1.75）；原子组件优先（`components/ui/`）；状态色一律 `lib/task-status.ts`。ESLint 已机械强制（P4 起全局 error + Tailwind 默认色阶移除）。规范全文：`docs/dev/design-system.md`

## 架构关键点（基础设施细节）

### Monorepo 结构

```
electron/   — Electron 主进程（CommonJS, Node.js 运行时）
renderer/   — React UI（ESM, Vite 构建）
resources/  — marketplace catalog（electron-builder extraResources）
tests/      — Playwright e2e 测试
docs/       — 设计文档(specs) + 实施计划(plans) + 开发指南(dev)
```

两个 workspace 包名：`momo-studio-electron`、`momo-studio-renderer`（**无 `@` scope**）。根包名 `momo-studio`。

### Electron 主进程是 CommonJS

`electron/package.json` 的 `"type": "commonjs"` 是刻意选择——better-sqlite3 / keytar 的 native binding 需要 CJS。matrix-js-sdk v31 锁定已随 v2.0.0 拆除（Matrix 全家移除），主进程可独立进行 ESM 化（如有需要）。

### IPC 类型共享

`electron/src/preload/index.ts` 通过三层 `../../../` 引用 `renderer/src/ipc/types.d.ts`（注意是 `.d.ts` 不是 `.ts`——避免 tsc 把 renderer 文件输出到 electron/dist）。修改 IPC 接口时两个 workspace 都要 typecheck。

### SQLite 迁移是内联 SQL

`electron/src/main/storage/migrations/index.ts` 把 SQL 定义为 TS 字符串常量，**不是 `.sql` 文件**。原因：tsc 只输出 `.js`，外部 `.sql` 不会进 `dist/`，打包后 `__dirname` 查找会返回空数组导致建表失败。

## 常见陷阱

| 陷阱 | 症状 | 解决 |
|---|---|---|
| 原生模块报 ABI 不匹配 | `better-sqlite3 ERR_DLOPEN_FAILED` 或 `NODE_MODULE_VERSION mismatch` | **ABI 统一后（2026-11-13）原生模块只认 Electron 的 ABI 149。** 先看是在哪里报的：在裸 `node` / 裸 `vitest` 下报是正常的——electron 的测试改走 `node scripts/test.mjs`；在 Electron GUI 或 `test.mjs` 下也报，说明二进制被换成了 Node 版，按下一行用 `electron-rebuild` 恢复。**不要**再用 `pnpm rebuild better-sqlite3` / `prebuild-install`（它们默认按宿主 Node 的 ABI 取包，正是「反复横跳」的来源）。验证 ABI 勿用裸 `require('better-sqlite3')`（不触发 dlopen，首构造才加载，假阴性）——在 Electron 的 node 模式下 `new Database(':memory:')`（`ELECTRON_RUN_AS_NODE=1 <electron 二进制> -e …`）或直接跑测试 |
| Electron native binding 不匹配 | 启动 Electron 时 `NODE_MODULE_VERSION 137 vs 149` | `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`。**2026-11-13 ABI 统一后无需回滚**：electron 测试经 `scripts/test.mjs`（ELECTRON_RUN_AS_NODE）与 GUI 共用 Electron ABI；canvas 恒 Node ABI（renderer 套件不加载 bsq/keytar），两套各固定、零切换 |
| Windows 工具链版本不足（2026-11-12 实录） | `electron-rebuild` 报 `v8-source-location.h(9,10): fatal error C1083: 无法打开包括文件 "source_location"` | VS2019（MSVC 14.28）的 STL 没有 `<source_location>`，`/std:c++latest` 也救不回来；须装 **VS2022 Build Tools**（MSVC 14.4x）。本机已装 `D:\Program Files\Microsoft Visual Studio\2022\BuildTools`（`--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended`），与 VS2019 并存、node-gyp 自动选新工具集。附带现象：`-w` 仍会尝试重编 `canvas@2.11.2`（renderer 的 jsdom 测试依赖，需 GTK/cairo）并失败——**无害**，canvas 不进 `app.asar` |
| 安装包虚胖 ~4.5MB | `dist-installers` 安装包明显大于 dist 体量 | `electron-rebuild` 在 `better-sqlite3/build/` 留 `*.iobj`(13.6MB)/`*.ipdb`(3MB)/`*.lib`(6.6MB)，electron-builder 会打进 `app.asar.unpacked`。打包前删掉这些中间文件只留 `.node`（本次 138.5MB → 131.5MB） |
| ABI 反复横跳后 vitest 全仓 SIGKILL | electron-rebuild ↔ prebuild-install 来回替换 `better_sqlite3.node` 后，macOS AMFI 签名态损坏——vitest worker（含 forks）加载即被击杀，但裸 `node -e "new Database(...)"` 正常 | `codesign --force --sign - node_modules/.pnpm/better-sqlite3@12.11.1/node_modules/better-sqlite3/build/Release/better_sqlite3.node`（ad-hoc 重签即愈；路径按实际 .pnpm 版本目录调整）。判别特征：SIGKILL 而非 SIGSEGV、瞬死无测试输出、`codesign -v` 可能仍报通过 |
| vitest 崩溃运行孤儿化 worker | 主机变慢；`ps` 里一堆 `node (vitest N)` 进程 PPID=1 挂后台，持续占内存/CPU | vitest 进程被信号杀死（SIGSEGV/SIGKILL，如上方「ABI 反复横跳」一行）时 tinypool worker 子进程被 launchd 收养成孤儿。**每次 vitest 非正常退出（exit 139/137、Segmentation fault）后必须检查并清理**：`ps -axo pid,ppid,command \| grep vitest \| grep -v grep`，对 PPID=1 者逐个 `kill <pid>`。预防：electron 的两个测试 project 自 2026-10-28 起**都是 `pool: 'forks'`**（`electron/vitest.config.ts` 头注释有完整脉络），全量与单目录都不需要再加 `--pool=forks` |
| 沿用旧的池经验（`--pool=forks`、`poolMatchGlobs`、threads 池） | 配置与经验对不上：过去 agent 目录用 threads 池、DB 重度目录要显式加 `--pool=forks` | **已过时**（2026-10-28 起）：`electron/vitest.config.ts` 内联两个 project（`agent-threads`〔历史名〕与 `main-forks`），都是 `pool: 'forks'`；根目录没有 vitest 配置，全量是 `pnpm -r test`（两个 workspace 同时跑）。测试怎么跑、为什么不会写进用户真实库，见 `docs/dev/testing.md` |
| 测试夹具写进用户真实库 | 跑完测试后 `~/.momo-studio/state.db`（或 `-wal`）的修改时间变了；App 里多出测试数据（2026-11-27 实录：多出一个夹具 workspace） | 既有漏洞已封堵（`electron/tests/setup/user-data-isolation.ts` + `paths.ts` 的 `__setDefaultUserDataDirForTest`）；新写测试的用户数据目录一律经 `paths.ts` 的解析函数取，**不要自己拼 `~/.momo-studio`**；跑重测试前后各核对一次 `state.db-wal` 的修改时间。机制见 `docs/dev/testing.md` |
| 测试写进真实钥匙串 | `security find-generic-password -s "Momo Studio"` 能查到测试账户——如 `provider.prov-sc.api_key`〔2026-12-01 一条新测试写入，已修〕与 Matrix 时代遗留的 `bot.@…test…:localhost.matrix_token`；护栏环境（HOME 重定向）下相关测试 `beforeAll` 报「An unknown error occurred.」、用例被跳过 | 调用钥匙串门面的测试须先装假实现——三选一：`setKeychainImpl(fake)`（仓库主流惯例，40+ 文件）；`setKeytarBackendForTest(fake)`（需要走真实门面实现、或路径会触发 `findSecretKeysByPrefix` 时——它直调 `loadKeytar()`，`setKeychainImpl` 挡不住）；或把 keychain 模块整体 `vi.mock`。2026-12-02 核查：裸调数 1 → 0，全仓无需根治；真实钥匙串里的历史测试条目待清理（删除须用户决定） |
| 测试命令多带了位置参数 | vitest 把多余的位置参数当成文件名过滤器——以为是全量，实为子集 | 全量命令后面什么都不加（`node scripts/test.mjs` / `vitest run`）；跑完核对汇总行的文件数与用例数（2026-11-28 合入自主主 agent 时：electron 673 文件 / 6919 用例，renderer 276 文件 / 3970 用例；2026-11-29 派发按供应商并发上限分支收尾时：electron 678 文件 / 7077 用例，renderer 277 文件 / 3998 用例；2026-11-29 派发链摘出任务看板 P1 分支收尾时：electron 683 文件 / 7117 用例，renderer 277 文件 / 3999 用例；2026-11-29 整分支评审修复波后：electron 683 文件 / 7127 用例，renderer 277 文件 / 3999 用例；2026-11-30 派发链摘出任务看板 P2 分支收尾时：electron 687 文件 / 7210 用例，renderer 277 文件 / 4003 用例；2026-11-30 派发链摘出任务看板 P3 分支收尾时：electron 687 文件 / 7211 用例，renderer 277 文件 / 4004 用例；2026-11-30 P2/P3 评审小项修复波后：electron 688 文件 / 7232 用例〔2 文件 / 10 用例为平台条件跳过〕，renderer 277 文件 / 4010 用例；2026-12-01 山海小队分支收尾时：electron 697 文件 / 7390 用例〔12 用例为平台条件跳过〕，renderer 277 文件 / 4021 用例；2026-12-02 团队附加能力分支（含 oauth 跟进批次前 8 个提交）收尾时：electron 712 文件 / 7529 用例〔12 用例为平台条件跳过〕，renderer 279 文件 / 4077 用例；2026-12-02 OAuth 后续小修复批次合入 main 后：electron 716 文件 / 7547 用例〔10 用例为平台条件跳过〕，renderer 280 文件 / 4079 用例；2026-12-02 MCP OAuth 界面批次（`feat/mcp-oauth-ui`）收尾时：electron 717 文件 / 7549 用例〔10 用例为平台条件跳过〕，renderer 285 文件 / 4177 用例；2026-12-02 配置代际分支（`feat/warm-pool-config-generation`）合入 main 后：electron 715 文件 / 7560 用例〔12 用例为平台条件跳过〕，renderer 285 文件 / 4177 用例；2026-12-02 三档遗留小项分支（`fix/post-merge-minors`）合入 main 后：electron 719 文件 / 7626 用例〔12 用例为平台条件跳过〕，renderer 285 文件 / 4195 用例；2026-12-03 智能体配置界面统一分支（`feat/agent-config-ui-unify`）收尾时：electron 723 文件 / 7639 用例〔10 用例为平台条件跳过〕，renderer 290 文件 / 4283 用例；2026-12-03 智能体配置遗留收口批次（`chore/agent-config-followups`）合入 main 后：electron 723 文件 / 7639 用例〔10 用例为平台条件跳过〕，renderer 291 文件 / 4289 用例；2026-12-03 智能体配置弹窗等高加宽（`fix-agent-config-dialog-layout`）合入 main 后：electron 723 文件 / 7639 用例〔10 用例为平台条件跳过〕，renderer 291 文件 / 4292 用例；2026-12-05 技能库界面优化分支（`feat/skill-library-ui`，最终代码 `4f35a9bb`）收尾时：electron 728 文件 / 7766 用例〔10 用例为平台条件跳过〕，renderer 293 文件 / 4441 用例；2026-12-05 技能 zip 弹窗与技能详情面板验收反馈修订分支（`fix/skill-ui-feedback`）合入 main 后：electron 728 文件 / 7766 用例〔10 用例为平台条件跳过〕，renderer 293 文件 / 4453 用例；2026-12-05 快速创建 / 编辑 MCP 落库后列表即时刷新（`fix/mcp-saved-refresh`）合入 main 后：electron 728 文件 / 7766 用例〔10 用例为平台条件跳过〕，renderer 293 文件 / 4460 用例；2026-12-07 插件总闸覆盖插件智能体分支（`feat/plugin-master-switch-agents`，最终代码 `12ce6da6`〔整分支评审修复波之后〕，已合入 main〔快进；其后只有版本号与注释的提交 `2fc43696`〕）收尾时：electron 738 文件 / 7963 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4622 用例〔这一遍取数是两个 workspace 依次各跑一遍，见下方「全量测试并行时沙箱测试超预算」一行〕；2026-12-07 插件停用后的界面跟进分支（`feat/plugin-unavailable-followup`，最终代码 `75e96d36`〔整分支评审修复波之后〕）收尾时：electron 738 文件 / 7963 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4635 用例〔新 worktree 先 `electron-rebuild`、先构建 `electron/dist` 再取数，见下方「新 worktree 跑 electron 套件」一行〕；2026-12-07 / 08 bash 长命令转后台分支（`feat/bash-background-tasks`，最终代码 `5638af8e`〔整分支评审的修复波与定点复审残留补完之后〕）收尾时：electron 744 文件 / 8065 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4643 用例〔较基线净增 electron 6 文件 / 102 用例、renderer 8 用例，两个 workspace 依次各跑一遍，先重建 `electron/dist`〕；2026-12-08 循环规则改用 cron 分支（`feat/cron-recurrence`，最终代码 `d29532b7`〔整分支评审修复波之后〕）收尾时：electron 741 文件 / 8164 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4691 用例〔这一遍取数是两个 workspace 依次各跑一遍〕；2026-12-08 循环规则分支合入 main 后（`b3a6dbb6`）：electron 747 文件 / 8266 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4699 用例〔两个 workspace 依次各跑一遍，合并结果上取数〕；2026-12-09 循环规则验收遗留修复批次（`fix/cron-followups`，最终代码 `cbd9cf60`）收尾时：electron 747 文件 / 8268 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4715 用例〔依次各跑一遍〕；2026-12-09 三支收尾合入 main 后（合并提交 `0f6f4cbe`，取数在合并结果 `ea9b5036` 上）：electron 747 文件 / 8275 用例〔10 用例为平台条件跳过〕、renderer 296 文件 / 4715 用例〔两个 workspace 依次各跑一遍；`ci/restore-e2e-and-add-checks` 只动工作流与 `tests/e2e/`，单元套件不加载；electron 首跑有 1 条计时用例负载偶红，单跑 3 次全过、安静复跑全绿〕；2026-12-09 MCP 会话恢复与回合起点补发现分支（`fix/mcp-session-recovery`，整分支评审修复波后取数）：electron 753 文件 / 8327 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4715 用例〔两个 workspace 依次各跑一遍、先重建 `electron/dist`〕；2026-12-10 mac 本地打包脚本分支（`feat/package-mac-script`，最终代码 `b8ba8b06`）合入 main 后（合并提交 `23c24fa4`，取数时其上还有另一个会话的 `b9ab4d81`）：electron 754 文件 / 8401 用例〔10 用例为平台条件跳过〕，renderer 296 文件 / 4720 用例〔本分支不涉及 renderer；多出的 1 条来自 `b9ab4d81`〕〔两个 workspace 依次各跑一遍〕；2026-12-10 agent 唤醒可靠性修复分支（`fix/agent-wake-reliability`）收尾时：electron 757 文件 / 8424 用例〔755 文件 / 8414 用例通过，2 文件 / 10 用例为平台条件跳过；两个 fork 级用例（runtime-boot-handshake-fork / mcp-turn-start-refresh-fork）重建 `electron/dist` 后实跑未 skip〕，renderer 296 文件 / 4720 用例〔本分支不涉及 renderer；两个 workspace 依次各跑一遍、先重建 `electron/dist`〕）；2026-12-11 agent 唤醒可靠性延后小项修复批次（`fix/agent-wake-reliability-followups`，最终代码 `925cc315`〔整分支评审修复波之后；其后只有注释与文档的提交〕）收尾时：electron 757 文件 / 8433 用例〔755 文件 / 8423 用例通过，2 文件 / 10 用例为平台条件跳过——最终提交上的复跑全绿；其前三遍全量各有同 1 条计时用例偶红——`runtime-loop-guard-bg-read` 的「带等待的读取连续 4 次不触发循环检测」：第四次读取在命令输出 `done` 的瞬间返回、早于进程退出被观察到，读到「运行中」；未改动的基线在同一 worktree 的全量里同样红，单跑六次全过，机器负载均值 10–17（代理进程独占 1.7 核），与本批无关、未改〕，renderer 298 文件 / 4736 用例〔本批不涉及 renderer；两个 workspace 依次各跑一遍、先重建 `electron/dist`〕；2026-12-12 Windows 进程归属分支（`fix/windows-process-ownership`，最终代码 `e7472e39`〔整分支评审修复波之后；其后为文档提交〕）收尾时：electron 768 文件 / 8746 用例〔765 文件 / 8727 用例通过，3 文件 / 19 用例为平台条件跳过；较基线 `main@b0bd9b2d` 净增 electron 11 文件 / 313 用例（含新增 `win-process-view.win32.test.ts` 1 文件 / 9 用例在非 Windows 跳过）〕，renderer 298 文件 / 4736 用例〔本分支不涉及 renderer，与基线一致；两个 workspace 依次各跑一遍、先重建 `electron/dist`〕） |
| 第二个检出并存时跑 `pnpm dev`（worktree / 第二 clone），Electron 加载的是**别的检出**的 renderer | `electron/scripts/dev.mjs` 把 vite 端口硬编码为 5173：5173 被占时本检出的 vite 自动落到别的端口，Electron 却仍指向 5173——页面照常打开、不报错，但改的是 A 检出、看的是 B 检出（2026-12-03 实录：隔离验收实例的页面 URL 是 5173，截图差点成为假证据） | 并存时走 `momo-acceptance` 的「直启共存」变体：本检出 `vite --port <空闲端口> --strictPort` 单独起，再带 `VITE_DEV_SERVER_URL=http://localhost:<该端口>` 直启 electron；接管前先核 `curl http://localhost:<CDP端口>/json/list` 里页面 URL 的端口是不是本检出的 vite |
| 输入法组字未上屏时失焦，拼音被当成已确认的输入提交 | 「失焦即提交」的输入框（如技能分类控件）里用输入法打拼音、不选词，直接点别处或点按钮 → 落库的是 `shujuku` 这类拼音字母（2026-12-05 真机验收实录，P2）；只发 `blur` 的 jsdom 单测发现不了——Chromium 失焦时先 `compositionend` 把组字文本落成明文、同一任务里再派发 `blur`，只看草稿文本分不出用户确认过没有 | 失焦处理要跟踪组字状态：仍在组字中、或组字「刚结束」（`compositionend` 后下一个宏任务才清的标记）→ 不提交、还原——见 `SkillCategoryField` 的 `handleBlur` 与 `SkillCategoryField.test.tsx`「组字失焦不提交」；回归锁手写 `compositionstart → compositionupdate → input → compositionend → blur` 事件序列；真机验收用 CDP `Input.imeSetComposition` 造组字态（真实输入法仍需人工点一次） |
| 全量测试并行时沙箱测试超预算 | `npx pnpm@9.0.0 test` 报 `tests/sandbox/process-registry.test.ts › kill by port` 失败 `Error: no listener`，单独跑通过 | 两个 workspace 并行在核数少的机器上超额订阅，该测试的 10 秒预算（python3 冷启 + lsof 轮询）被吃掉——本机 8 核实测负载均值到 32，连红两次（2026-12-06 实录：pnpm 首败即停，并行的渲染层全量随之被中止、没有渲染层结果）。判别：该测试单跑 3 次全过，且沙箱代码与测试文件在当次分支零改动。取数用两个 workspace 依次各跑一遍（`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`）；不要为此去改与本分支无关的测试 |
| 新 worktree 跑 electron 套件大面积失败 / 多跳过两个文件 | `node scripts/test.mjs` 报几百个文件失败，日志里成片 `was compiled against a different Node.js version`；修好后汇总行比 main 多跳过 `runtime-boot-handshake-fork.test.ts`、`runtime-history-toolcalls.test.ts` 两个文件（2026-12-05、12-07 两次新 worktree 实录） | 两件事：① 新检出的 `pnpm install` 带来宿主 Node ABI 的 better-sqlite3——按陷阱表首行用 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`（canvas 重建失败无害）；动手前核对两份检出的二进制各自独立（硬链接计数 1），修后核对主检出那份的哈希没变。② 那两个文件 `describe.skipIf(!hasDist)`——新 worktree 没有 `electron/dist`，`cd electron && npx pnpm@9.0.0 build` 之后再取数，才与 main 可比。构建之后又有主进程提交时同样要先重建 `electron/dist` 再取数（2026-12-08 实录：dist 停在 12-07 23:02，任务 8–10 的提交没进 dist，两个 `describe.skipIf(!hasDist)` 的文件跑的是旧产物） |
| 把循环检测的终止误判成运行时被杀 | mock 日志里连续三条同参调用而 DB 只有两条执行记录、`runtime 退出 { code: null }` 紧跟回合结束、界面只显示「已结束」（2026-12-09 起显示「出错」+ 终止说明；2026-12-08 验收实录：据此立的缺陷 D1 复核后撤回） | 循环检测在第 3 次相同调用执行之前终止（DB 行数是执行数、不是发出数）；回合末的常规回收是 `finalizeActiveTask` → `warmPool.release` 的 SIGTERM（即 `code: null`；不留常驻的回合——有等待中的派发工作时走 `releaseResident`，不 kill、也就没有这条退出日志）；日志里的 `runtime 已 spawn` 是给下一回合预备的替换进程——先对时间线（spawn→exit 间隔 = 回合自身时长）、数「发出几次 / 执行几次」 |
| 常驻元素 `shrink-0` 且无滚动，内容变长后压住页脚 / 把相邻的可操作区挤没 | 能力面板说明条放不下，末尾几行与「⚠ 风险」行画到框外压住页脚说明行、名牌区被挤到 0（2026-12-08 验收实录 D3：bash 说明加长后暴露的既有布局根因） | 修法先用最小复现在真 Chromium 里量（放得下逐像素不变、放不下不压），回归锁只能锁类名契约（jsdom 算不了布局）；探针的内联样式别漏分号——一个被吞的声明会让某个变体静默退化成现状（2026-12-08 两次） |
| 验收 / 子代理回报里的「已删除」「已清理」 | 回报说删了、文件还在（2026-12-08 验收实录：首轮收尾说 `/tmp` 产物「由本验收删除」，实际文件还在） | 控制者复核时自己 `ls`；回报里的清理声明要附命令输出 |
| flex 行里给文字加 `truncate`，同行的图标没写 `shrink-0` | 图标和文字按比例分摊收缩——文字越长图标越窄，长文本下 svg 被压成细屑（2026-12-07 实录：看板长名卡片的 Bot 图标 3.6px 宽；预览、单测、真机三层验证都只量了文字，整分支评审才发现） | 同级图标写 `shrink-0`；测量脚本带不变量「图标渲染尺寸 = svg 的 `width` / `height` 属性」；预览定值里「A 与 B 对齐」这类结论要有对应的测量字段，不凭推理写进表——同一次评审还查出一条推理出来的「顶对齐」，其目标配置在 flex 换行下根本不可达 |
| `flex-wrap` 行里给标题用 `flex-auto`（或把 Dialog 的按钮挪进固定 footer 后忘了滚动区里的错误条） | 看板卡片头部改成可换行后，两字标题的常见卡片徽标也掉到第二行（2026-12-09 真机验收实录：标题按整行内容宽参与换行判断，`#T-0xx · ` 前缀一拼几乎所有标题都放不下）；「保存」进了 footer 后保存失败的错误条留在表单底部，表单一高就落在视口外（同批评审查出） | 换行判断用的是各项的假设主轴尺寸：要「保底宽度以下才换行」写 `flex-1` + `min-w-[Npx]`（N 取「真缺陷会挤到的宽度」与「改前可读的单徽标卡」之间，用实测的徽标宽度代入两个不等式核），常见卡必须用静态复现在真 Chromium 里量到逐像素不变；控件进了固定 footer，与它相关的提示（错误条）要跟着进 footer |
| 后台命令的读取在「有新输出」上返回可以早于 `close` 几毫秒（读取如此设计） | 断言进程结束后的副作用（沙箱 profile 清理、状态 `ended`）的用例偶发红，复跑又绿（2026-12-08 bash 长命令转后台分支两次撞上，修复见 `e39f7762`） | 断言前先用 `vi.waitFor` 钉住终态，不要拿读取返回的时机当进程已结束 |
| 聊天循环夹具里两处流 id 不相等 | 夹具不仿真生产的不变量——聊天循环的局部 `streamSessionId` 是 `streamSessionIdOverride ?? parentStreamSessionId ?? randomUUID()`，`ctx.streamSessionId` 是工具上下文的流 id，不传覆盖值时两边不是同一个 id（生产里 AgentRunner 预分配的 id 两边都传，恒相等）。现有接线的三处（登记 / 豁免判定 / 收尾清理）键全是 `ctx.streamSessionId`，只漏传第 8 个参数时查表、豁免、清理照常命中，失败的只是 `startChunk` 的流 id 断言；若接线处误用循环局部 id 做键，后台命令表才查不到、豁免不命中、表清不掉 | 测试里给 `runChatLoop` 传第 8 个参数（覆盖值）= `ctx.streamSessionId`，与生产一致；接线三处一律用 `ctx.streamSessionId` 做键 |
| `electron-builder -- <参数>` 之后的参数全部不生效 | pnpm 把 `--` 原样传给 electron-builder，yargs 把其后的 `--mac` / `--publish` / `--config.*` 都当成位置参数：照默认行为打当前平台、照常重建原生模块（2026-12-09 mac 打包实录；`.github/workflows/build.yml` 三个 job 是同样写法，出对的包只是因为默认值碰巧正确） | 调 electron-builder 不要带 `--`（`scripts/package-win.mjs` 走的就是不带 `--` 的命令行形态）。mac 走程序化接口（`scripts/package-mac.mjs` 的做法），直接给布尔值——不带 `--` 的 `--config.npmRebuild=false` 经 yargs 是字符串，在 26.15.3 上靠 app-builder-lib 配置校验里的类型强转才变成布尔，属隐式行为，不要依赖 |
| electron-builder 打包前自动重建原生模块，扫的是整个 pnpm workspace | `npx pnpm@9.0.0 --filter ./electron dist` 在 mac 本机失败：`node-gyp failed to rebuild …/canvas@2.11.2`（`/bin/sh: pkg-config: command not found`）——`canvas`（electron 生产依赖 `pdfjs-dist` 的可选依赖）在本机编不了（2026-12-09 实录）；重建还会替换主检出里的原生二进制 | mac 打包走 `cd electron && node scripts/package-mac.mjs`（`npmRebuild: false`；打包前用要打进包里的那份 Electron 真实加载原生模块，不对就停下并给出 `electron-rebuild` 命令） |
| Windows 上 `ps` / `lsof` 不存在，平台专属命令只能经 `process-registry` 的 `winEngine()` 分派进入 | Windows 上直接调 `ps` / `lsof` 执行失败被当作空结果，导致进程工具误报「不属于本回合」或越查越少、回合收割杀不到已退出 shell 的后代；或在单测里 mock `process.platform` 污染全局、误触发真实 PowerShell | 平台专属命令只经 `process-registry.ts` 的 `winEngine()` 分派进入（非 win32 不建默认引擎、返回 `null`，POSIX 路径保持不变）；单测用 `__setWinEngineForTest(fake)` 注入替身并在 `afterEach` 归 `null`，**不 mock `process.platform`**；真实 PowerShell 集成测试只放在 `describe.skipIf(process.platform !== 'win32')` 的 `*.win32.test.ts` |

## 研发红线（2.0.0 主机验收 8 个 P0 教训沉淀）

- **修 bug 先复现后修复**；用户报「修复无效」先查构建新鲜度（git log ↔ electron/dist ↔ renderer/dist），再怀疑代码
- **回归锁必须仿真真实运行时语义**（this 绑定 / ID 唯一性）；「方便测试」的 mock 简化 = 生产事故
- **跨模块 ID 单点生成沿线透传**；「等待某事件」的代码必须先验证该事件有生产者；路由目标用当前上下文不用配置默认值
- **错误路径与空输入必须有专项测试用例**；禁止错误处理里硬编码吞状态
- 场景化规则由 skills 自动加载：修 bug → `momo-debug-rules`；写测试/mock → `momo-test-rules`；改 IPC/跨模块/协议 → `momo-boundary-rules`；改 UI/样式/布局 → `momo-ui-preview-rules`（静态预览门禁：P1 布局/新组件/模糊视觉诉求须预览确认后实现，P2 用户指定确切值的单组件小改豁免）；App 级验收 → `momo-acceptance`（隔离实例 + CDP 接管 + 稳定报告）；**改功能/加能力/新入口/新资源类型 → `momo-feature-scope-rules`（消费面矩阵先行——新建×存量×builtin 全覆盖，防「只补单点」）**。完整案例复盘：`docs/dev/rules/engineering.md`
- **派单里的事实先自己核实**：「可达 / 不可达」「谁调用谁」这类判断必须读码核过才能写进任务书——评审者的范围外旁注只是线索（2026-11-28 实录：三次照搬旁注进派单，三次被证伪）；**否定性结论必须附范围**（「零红」「不存在」「已消除」要附跑了哪些文件 / 什么命令 / 完整清单）；提交的相邻关系以 `git log` 为准，不以实现者回报的排列为准。
- **派发链不是看板任务**：派发链不出现在看板、不进入待验收；协作机制工具由平台按角色注入，不进用户的工具清单——「不进入待验收」已随 P1 落地（2026-11-29），「按角色注入」已随 P2 落地（2026-11-30），「看板摘除」已随 P3 落地（2026-11-30）——设计三期全部落地（设计 `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`；反目标：任何观察者〔事件流、行快照、界面、插件总线〕看得到派发链处于 `submitted`）。给派发链加回「提交后等验收」的路径、把协作工具加回用户的勾选清单、或让看板查询重新带上 `origin='dispatch'`，都是把这条红线改回去。
- **选择类界面不列已停用插件的任何东西**（负责人 2026-12-06 的硬规则，逐字）：「如果插件停用，所有选择类，包括 @、下拉、列表都不应该显示这个停用插件下的 agent、skill、mcp」。两条通则：① **生效性 ≠ 可见性**——生效层的闸（不能启动 / 派发 / 指派）拦不住界面把不可用的项列出来，选择类界面要另行过滤（智能体经 `availableMembers`；技能 / MCP 的候选自 10-21 起按 `pluginDisabled` 过滤），管理面才保留并标记；教训与「插件停用翻转只改了生效层、展示层漏改」同源（见 `momo-feature-scope-rules` 的教训二）。② **「不列」就是不做成禁用项、不带标记**——要保住的「当前值」放进中性占位选项（编辑任务弹窗）或留在表单状态里（编辑团队弹窗的 `selected`），不在界面上露出不可用的项；落这条规则前先把选择类界面枚举全（经 store 取数的与各自直连 IPC 的都要数到——本分支实录：设计 §6 行 36 把看板的指派选项写成「`TaskBoardView` 派生（→ 工具栏、侧栏、建任务 / 改任务 / 指派弹窗）」，读码证伪——新建任务 / 编辑任务 / 指派并放入队列三个弹窗各自直连 `ipc.agent.listMembers`，按原计划的文件清单落码会漏掉两个）。给任何选择类界面加回不可用成员的禁用项 / 标记，都是把这条规则改回去。

## 关键文档

- `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` — **自主主 agent 现行设计**（派发不等待 / 回执行与投递队列 / 周期闭合挂空闲边沿 / 回复组外框；附录 C 为实施期修订 AL-R5–AL-R43），agent 运行时与投递以此为准
- `docs/specs/2026-11-22-conversation-cycle-model-design.md` — 对话周期模型（锚点 / 硬超时 / 闭合 / 汇总卡），自主主 agent 的周期地基
- `docs/specs/2026-11-24-single-turn-response-design.md` — 单回合应答模型（子 agent = 阻塞工具调用），**已被 11-26 设计取代**；仅作历史参考
- `docs/specs/2026-12-02-warm-pool-config-generation-design.md` — **运行时配置代际（改配置不停机）现行设计**（池内代际 / `reconfigure()` 终态池 / 先写配置再抬代际 / 同键串行 / 触发源分类：重配置 vs 仍停机；附录 A 为 D1–D21 与 2026-12-02 收尾口径的已知限制），所有「改了配置怎么生效」的路径以此为准
- `docs/specs/2026-12-01-team-scoped-capabilities-design.md` — **团队附加能力（按会话作用域的运行时）现行设计**（运行键 / 单一解析器 / 启停判别联合 / 空闲回收；附录 C 为实施期修订 D14–D26；§4.6 / §4.7 的换芯与全停已被 12-02 设计取代；D22 的不可见引用已随 `fix/post-merge-minors` 解决），团队能力与运行时作用域实现以此为准
- `docs/specs/2026-11-28-dispatch-provider-concurrency-design.md` — 派发按供应商并发上限现行设计（派发准入闸门 / 配额续跑让位 / 重试抖动；附录 D 为实施期修订），agent 派发路径与设置界面实现以此为准
- `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` — **派发链摘出任务看板现行设计**（P1 生命周期收口、P2 协作机制按角色注入、P3 看板摘除三期均已实施；实施期修订见其附录 D / E / F），派发链的生命周期与验收归属以此为准；它取代 11-22 调度线性化的 §5.4 / 决议⑥ 甲与 11-26 的 D15 / D22 待验收分支，11-13 §6.9 恢复为现行（三份均已就地加注）
- `docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md` — **MCP OAuth 注册策略与发现现行设计**（预注册/复用/动态三级、401 头优先发现、回调端口规则、失败推送；实施期就地修订含 `client_origin`、提示按阶段、整行覆盖对同一个插件保留〔2026-12-01〕），OAuth 主进程实现以此为准；它接管 11-10 公共 OAuth 模块设计的 MCP 分支（该稿已就地加注）
- `docs/plans/2026-11-30-mcp-oauth-client-config.md` — MCP OAuth 主进程实施计划（设计 §15 的 P1/P2，含执行期修订）
- `docs/plans/2026-11-10-oauth-module.md` — 公共 OAuth 模块实施计划（内核 + MCP 端到端；`discoverForResource` 相关段落仅作历史参考，见稿顶加注）
- `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` — 任务生命周期 v2 现行设计（状态机十一态/两段式验收/跨节点协议 1.11-1.12），任务/run/人工请求域实现以此为准
- `docs/specs/2026-12-03-agent-config-ui-unify-design.md` — **智能体配置界面统一现行设计**（1000px 双栏弹窗 / B 分组目录 + 中文名牌 / 取消 4 步向导 / 详情能力卡只列已启用 / 成员编辑并入；附录 A 为用户裁定 U1–U5 与设计者裁定 R1–R18、附录 B 为独立评审后 R19–R25、附录 C 为验收后用户反馈修订 U6 / R-C1–R-C3；实施期修订 R-P1–R-P36 见 `.superpowers/sdd/2026-12-03-agent-config-ui-unify/progress.md`），agent 配置界面与详情卡实现以此为准
- `docs/plans/2026-12-03-agent-config-ui-unify.md` — 智能体配置界面统一实施计划（11 个任务，含行为锁迁移表与 Review Focus 落位）
- `docs/specs/2026-12-04-skill-library-ui-design.md` — **技能库界面优化现行设计**（技能分类〔本机标签〕/ 技能页签按分类分组与整组勾选 / 两栏新建弹窗 / 技能详情内容与安装目录；附录 A 为用户裁定 U1–U3、附录 B 为设计者裁定 R1–R21、附录 C 为预览定值 C1–C13、附录 D 为实施期修订与勘误 R22–R60〔2026-12-05〕、附录 E 为合入后跟进项、附录 F 为验收后用户反馈修订 U4 / R-F1–R-F6〔2026-12-05〕；执行台账见 `.superpowers/sdd/2026-12-04-skill-library-ui/progress.md`），技能分类、技能详情内容与 `create_skill` / `resource_list` 的分类字段实现以此为准
- `docs/plans/2026-12-05-skill-ui-feedback.md` — 技能 zip 弹窗与技能详情面板验收反馈修订实施计划（4 个任务；执行期修订见文末，以台账 `.superpowers/sdd/2026-12-05-skill-ui-feedback/progress.md` 为准）
- `docs/plans/2026-12-04-skill-library-ui.md` — 技能库界面优化实施计划（15 个任务；执行期在任务 14 与 15 之间插入「任务 14b：分类控件跟进」，任务 15 拆成 15a〔全量门禁 + 真机验收〕与 15b〔文档与矩阵回填〕——计划原文未改，以台账为准）
- `docs/specs/2026-12-05-plugin-master-switch-agents-design.md` — **插件总闸覆盖插件智能体现行设计**（保留但不可用：判定函数 / 两道拉起闸 / 各入口提前拒绝 / 挂起不写 `last_running` / 选择类界面不列；附录 A 为实施期修订与勘误 A1–A47〔2026-12-05 / 06 / 07；A36–A47 是整分支评审修复波的补记与新增〕，附录 B 为实施后已知限制〔B1 / B2 已随 2026-12-07 跟进批次解决〕；执行台账见 `.superpowers/sdd/2026-12-05-plugin-master-switch-agents/progress.md`），插件智能体可用性与各入口闸的实现以此为准；上游 10-21 设计的 §2 已就地加注
- `docs/plans/2026-12-05-plugin-master-switch-agents.md` — 插件总闸覆盖插件智能体实施计划（15 个任务；执行期修订见文末，以台账为准）
- `docs/specs/2026-12-07-plugin-unavailable-followup-design.md` — **插件停用后的界面跟进现行设计**（三个弹窗的空态措辞 / 看板卡片与任务详情的方案 C / 团队面板 chip 并入的画法甲；预览定值与实测在 `.superpowers/sdd/2026-12-07-plugin-unavailable-followup/preview-values.md`；§7 为实施期修订——设计者裁定 R4 已撤销、图标须 `shrink-0`）——这三处的展示以它为准，取代 12-05 设计定值清单的 §5a / §5b / §6a
- `docs/plans/2026-12-07-plugin-unavailable-followup.md` — 插件停用后的界面跟进实施计划（5 个任务）
- `docs/specs/2026-12-07-bash-background-tasks-design.md` — **bash 长命令转后台现行设计**（到点转后台 / 显式后台 / bgId 读取 / 写拦截只在命令结束时检测 / 循环检测对「真在等」读取的有边界豁免；附录 A 为独立评审后的修订、附录 B 为写计划时的修订、附录 C 为实施期修订与验收回填及整分支评审修复波 C1–C23、收尾加固 C24；已知限制见其 §9，2026-12-08 真机验收通过），bash 超时语义与后台命令实现以此为准
- `docs/plans/2026-12-07-bash-background-tasks.md` — bash 长命令转后台实施计划（12 个任务；执行期修订见文末，以台账 `.superpowers/sdd/2026-12-07-bash-background-tasks/progress.md` 为准）
- `docs/specs/2026-12-07-cron-recurrence-design.md` — **循环规则（cron + 可视化设置）现行设计**（规则三族 / 写入即校验 / 形状双向映射 / 预览只在主进程 / 首次运行对齐；附录 B 为人话报错对照〔含实施期补全〕、附录 D 为实施期修订 R-P1–R-P16），循环规则的格式、推算引擎与设置界面实现以此为准；它取代 2026-09-07 任务执行运行时设计的 §7 规则格式（D5 失效，已就地加注），续期机制（§7.2）不变
- `docs/plans/2026-12-07-cron-recurrence.md` — 循环规则改用 cron 实施计划（15 个任务；执行期核对见文末，以台账 `.superpowers/sdd/2026-12-07-cron-recurrence/progress.md` 为准）
- `docs/specs/2026-12-09-loop-guard-failed-turn-design.md` — **循环检测终止按失败回合收尾现行设计**（结束信号发 `error` 并带说明 / 回合打 `loopTerminated` / 派发回执按 failed；主进程与界面零改动、走现成出错分支；实施期修订见附录 A，含 §3.1 对「已积累正文」来源的措辞改准与 A3 对看板任务前提的纠正〔开场 kickoff 回合是 ephemeral、不自动转换任务终态；重启后的断点续跑才是本改动影响到的 task-driven 路径〕），循环检测终止回合的收尾行为以此为准
- `docs/plans/2026-12-09-loop-guard-failed-turn.md` — 循环检测终止按失败回合收尾实施计划（4 个任务）
- `docs/specs/2026-12-09-mcp-session-recovery-design.md` — **远程 MCP 会话恢复与回合起点补发现现行设计**（带会话 id 的 404 就地重建 / 发现失败按退避在回合起点重试 / 停止闩 / 失败文案；附录 B 为独立评审后的修订、附录 C 为实施期修订与已知限制），HttpMcpClient 会话恢复与 MCP 工具发现的回合起点补做以此为准
- `docs/plans/2026-12-09-mcp-session-recovery.md` — MCP 会话恢复与回合起点补发现实施计划（10 个任务；执行记录以台账 `.superpowers/sdd/2026-12-09-mcp-session-recovery/progress.md` 为准）
- `docs/specs/2026-12-10-agent-wake-reliability-design.md` — **agent 唤醒可靠性修复现行设计**（boot 发现预算 10s/20s + 父握手 60s〔关系锁〕/ 人工答复投递队列：忙时排队、空闲边沿叫起、三处清理；已知限制见其 §9，附录 A 为 Windows 生产证据，附录 B 为实施期裁定 R-P1–R-P12，附录 C 为延后小项修复批次〔2026-12-11，追加的回归锁见 §7 末段〕），runtime 启动握手与人工答复投递以此为准
- `docs/plans/2026-12-10-agent-wake-reliability.md` — agent 唤醒可靠性修复实施计划（5 个任务；执行台账 `.superpowers/sdd/2026-12-10-agent-wake-reliability/progress.md`）
- `docs/plans/2026-12-11-agent-wake-reliability-followups.md` — agent 唤醒可靠性延后小项修复批次实施计划（4 个任务；执行期修订见文末；执行台账 `.superpowers/sdd/2026-12-11-agent-wake-reliability-followups/progress.md`，收尾时拷回主检出）
- `docs/specs/2026-12-11-windows-process-ownership-design.md` — **Windows 进程归属与回收现行设计**（单次 PowerShell 异步单飞快照 / `O1–O6` 归属纯函数与单向余量 / 核对身份逐跳树杀 / `kv_store` 台账 / 三进程工具、回合防抖收割、有预算异步退出序列与双扫复核、启动清扫 / runtime `disconnect` 收尾；已知限制 §7 L3–L11，附录 A 为实施期修订 R-P1–R-P12），Windows 进程管理与退出序列以此为准
- `docs/plans/2026-12-11-windows-process-ownership.md` — Windows 进程归属与回收实施计划（11 个任务；执行期修订见文末；执行台账 `.superpowers/sdd/2026-12-11-windows-process-ownership/progress.md`）
- `docs/specs/2026-12-12-ci-packaging-design.md` — **CI 三平台安装包构建现行设计**（`package-linux.mjs` 对等脚本与 G1–G4 门禁 / build.yml job 图：typecheck 前置〔tag 时版本断言〕→ 三平台标准化脚本打包 → release〔tag 触发 + prerelease 识别〕/ 两个 electron-builder 陷阱的源头消除；附录 A 为独立评审裁定 Q1–Q5），CI 打包与安装包发布以此为准
- `docs/plans/2026-12-12-ci-packaging.md` — CI 三平台安装包构建实施计划（6 个任务；执行期修订见文末；执行台账 `.superpowers/sdd/2026-12-12-ci-packaging/progress.md`）
- `docs/specs/2026-08-31-agent-team-session-redesign.md` — v25 agent/会话域现行设计（去编排 + 团队 + 双会话），agent 域实现以此为准
- `docs/specs/2026-08-23-v2.0.0-platform-refactor-design.md` — v2.0.0 现行架构设计（18 节），所有 2.x 实现的依据
- `docs/specs/2026-07-28-agent-platform-design.md` — v1.x 早期设计（14 节），**已 superseded**；v2.0.0 起仅作历史参考
- `docs/plans/2026-08-23-v2.0.0-p*.md` — 五期实施计划（p1 会话内核 / p2 UI / p3 收尾 / p4 局域网〔已随 P2P 移除退役〕/ p5 升级）
- `docs/2026-08-14-system-feature-inventory.md` — 系统功能全景清单（v2.0 spec 的上游输入底座）
- `.superpowers/sdd/<日期>-<计划名>/progress.md` — 各计划的 SDD 执行台账（gitignored；每个计划一个目录，里面是台账、任务书、实现者报告与评审包；2026-09 以前的旧报告散在 `.superpowers/sdd/` 上一层）。在 worktree 里执行的计划，其目录随 worktree，不在这里
- `docs/dev/testing.md` — 测试运行方式与用户数据隔离（怎么跑、为什么不会写进真实库、新写测试的规则）
- `docs/dev/release.md` — 发布流程与研发期版本号策略
- `docs/dev/setup.md` — 新贡献者的开发环境搭建
- `docs/dev/rules/engineering.md` — 研发规则详版（2.0.0 主机验收 8 个 P0 完整复盘）
- `docs/dev/design-system.md` — v2.1 UI 设计系统规范（token / 组件 / 图标 / do-don't），renderer UI 开发唯一入口

<!-- aoci:begin -->
## AOCI 仓库认知

AOCI 为本仓库维护一个稳定、可版本化、可增量更新的仓库级认知层，供模型跨任务复用对系统的理解。

`aoci.txt` 是面向模型的结构化认知索引。它以每个受管理文件、数据库表或其他受管理对象一条独立 Entry 的方式，用符号标签与 F/R/A/S 语义表达对象的核心职责、重要关系、对外契约，以及理解或修改系统时必须知道的非显然约束和设计决策。

Header、目录段和全部 Entry 共同组成完整仓库索引，可以覆盖前端、后端、配置、数据库结构及其他受管理内容。受管理内容发生变化时，通常只需维护受影响的认知条目，不需要重新生成整个索引。

AOCI 提供系统架构、对象职责、重要关系、对外契约和关键约束的高密度视图。

### 工作原理

AOCI 采用“模型生成、模型读取”的认知闭环。

Header、Entry 和 Curation 语义的创作只按当前机器签发的 Plan 与实时 Guide 执行；由 Host 模型基于当前绑定证据独立完成。

Entry 的语义必须来自模型对真实证据的理解。不得仅依据路径、文件名、扩展名、AST、符号列表、依赖扫描、正则、固定模板或规则引擎推导、预填、拼接或改写索引语义。

对 Fresh Bootstrap，只按当前机器签发的 Plan 和实时 Guide 执行。当它们要求创作时，Host 模型创作 Root、Meta、Tag 和 F/R/A/S，提供 authoring-run 声明，并把它绑定到 Plan、Evidence 与完整 Candidate。不得要求 AOCI 填写 `origin=host_model`、制造 Receipt 或把程序生成的 Framework 当作语义。本文件不自行重建 Onboarding 流程。内部批次不是用户决策；只有遇到既有批准边界或真实的安全、漂移、CAS、Recovery 条件才停止。

### 最小使用入口

- `aoci_rules`：取得当前AOCI版本的会话运行合同。
- `aoci_overview`：建立或恢复本仓库的完整认知。
- `aoci_maintain`：受管理对象达到最终稳定状态后检查认知是否需要维护。
- `aoci_update_entry`：提交与当前证据和源码摘要绑定的完整语义更新批次。
- `aoci_report`：仅当当前布局和工具状态支持时，在证据不足、无法可靠生成语义时登记待办，不猜写。

其他MCP工具、CLI命令、参数和专项流程，以当前工具说明、Guide和 `--help` 返回内容为准，不在本文件中重复完整手册。

本区块只规定仓库接入、认知使用和收尾原则。`aoci_rules` 承载当前会话合同，Guide实时输出承载当前Plan的执行顺序与停点，工具Schema、Spec和Validator承载机器结构与判据；Prompt、Description、README和静态文档不能覆盖这些机器事实。

### 建立、生成和恢复认知

1. 每个新的 Agent Run 开始时，应先判断：

   - 本仓库是否已经存在可用的完整AOCI索引；
   - 当前上下文中是否已有与本仓库根、当前索引版本和当前AOCI服务相匹配，并且模型仍可可靠使用的完整仓库认知。

2. 仓库已经存在可用的完整索引，但当前Run没有可靠完整认知时，先调用 `aoci_rules`，再调用 `aoci_overview`。

   完整认知仍可靠时直接复用。局部不确定本身不要求机械重读系统全貌。可靠认知建立后，默认以它作为仓库级系统上下文，只读取当前任务直接需要的源码、测试、配置与契约，只有某个缺失的具体事实可能改变回答或验证结论时才扩大证据范围；AOCI不能替代修改对象与验证行为所需的直接源码证据。

   本Run从已知Host上下文压缩恢复时（包括宿主注入的压缩摘要），必须把此前模型认知视为不可靠。压缩handoff不得保留或摘要正式Whole-Index，也不得保留或摘要任何Overview Header、Entry、Chunk、Challenge或Attestation正文；只能保留安全续接所需的receipt身份、未完成write或Recovery状态，以及立即重载指令。复制进handoff的Whole-Index语义或receipt不能证明恢复后模型的当前认知可靠。若当前上下文已无法可靠保留运行合同，先调用 `aoci_rules`。继续业务任务前，使用 `refresh_reasons=["context_compaction"]` 和新的 `refresh_event_id` 调用普通完整Whole-Index `aoci_overview`（不设置 `check_only` 或设为false）；不得使用 `check_only` 或认知probe。原样跟随每个 `next_cursor` 直到 `completed=true`，确认交付，并且只基于新交付正文提交一次Attestation。完成这次新的完整传输后，即使Attestation为partial或fail也消费该generation，并按既有合同继续source-bound任务，不再自动调用第二次Overview。若该请求返回 `delivery_mode=capacity_stop`，说明Whole-Index装不进本Host的上下文：不得重试或调小 `chunk_tokens`；该停止消费本generation，任务按source-bound继续，且不作无保留的完整系统认知声明。

   AOCI可以针对 `context_compaction`、项目 `cognition_refresh_threshold` 下的机器 `semantic_threshold` 或主要 `phase_transition` 提供checkpoint与认知状态事实。只需要这些紧凑事实时使用 `check_only=true`；这些事实只向Agent提供建议，不替模型决定是否需要系统全貌。

   Agent显式调用普通 `aoci_overview`（未设置 `check_only` 或为false）时，只要能形成一致的CognitionSet，AOCI必须完整交付请求scope。不得因为已有receipt、阈值未达到或没有待处理刷新原因而抑制正文；唯一例外是待处理压缩刷新的上述容量停止。正式认知Dirty或Stale时仍交付正文，但必须标记不可靠。存在未决恢复或无法形成一致snapshot时失败关闭，不返回混合正文。

   普通Overview返回 `continuation_required=true` 时，必须原样提交 `next_cursor` 并自动继续到 `completed=true`。不得询问用户、开始业务任务或给出阶段性系统结论。每块单独一次工具调用；不得在一个脚本里连取多块或合并其输出。缺块、重复、乱序、cursor失败、Index变化或`chunk_tokens`变化时停止本次认知链。Attestation完成前不得用Memory、源码、Spec、`aoci.txt`、历史会话、scope、search或Entry读取修补或补充Whole-Index认知。Challenge ordinal是正式Entry序列中的1-based位置；Header内容、注释、空行、Section/Overview/Chunk Marker、Receipt与Metadata均不计数，Chunk Receipt ordinal使用同一序列。Attestation必须原样回绑本次Challenge发布的当前`index_sha256`、`entry_sequence_sha256`与`entry_count`；旧Index、旧Entry序列、旧数量或旧Attestation均无效。完整链结束后只正式提交一次既有模型认知Attestation；同一响应只允许一次不改变语义答案的JSON Schema或字段格式修正。未达通过（全对的序号不足80%，或对象身份错超过一题）即记为不确定回执，不得语义重试或旁路补答。首次认知失败时还不得执行Root/Meta、Migration、全局布局或其他未重新绑定的系统级决策。上下文压缩刷新若传输完整、认知身份不变、治理对齐且没有Recovery或第三方冲突，即使Attestation为partial或fail也消耗该refresh generation，并继续原任务，不再自动重读Overview。`system_mastery_percent`只自评系统框架——架构、职责、强关系、稳定外部契约以及高熵安全和维护约束——不表示完整实现或运行实况知识；机器索引覆盖率必须分开。默认只向用户输出由本次真实覆盖率、Challenge、块数、Token和掌握度生成的规定成功或失败一句话。Host截断某一块时，用同一cursor重取一次并核对 `chunk_sha256`，服务端返回完全相同的字节。仍被截断才停止，提示用户把 `overview_delivery.chunk_tokens` 设置为更小的合法值后重新开始，不得自动修改。

   加法认知等级必须与严格证明字段分开解释。`delivery_verified`表示已加载Index且Host交付已确认，但完整认知验证仍未完成；应表达为“已加载且交付已验证”，不得描述为“没有认知”或“没有理解系统”。`cognition_verified`要求Attestation通过（Challenge至少80%的ordinal完全正确且对象身份至多失手一处），`cognition_governed`还要求治理对齐。通用完整读取失败句只用于真实交付故障。

   当Overview响应包含可选`cognition-state/v2`投影时，必须分别解释各维度。其Level止于`model_cognition_usable`；`strict_attestation_verified`、`governance_aligned`与`current_system_cognition_reliable`都是独立状态，绝不参与该Level。ordinal、对象身份、Tag或核心F不匹配可以导致严格Attestation失败，而模型认知仍然可用；不得仅凭这种不匹配就宣称模型没有理解系统。只有`current_system_cognition_reliable=true`允许无保留地声称当前完整系统认知可靠。投影缺失时继续使用上述Legacy解释。

   普通的只读审计、分析、检查、不修改代码或不提交、不push，不自动等于严格零写入，也不改变上述认知有效性判断。Codex Memory和历史Skill只能辅助恢复经验、用户偏好与调查方向，不能替代与当前仓库根、索引摘要、AOCI服务身份和认知范围匹配的当前认知收据；项目AGENTS和当前AOCI身份在AOCI状态上优先于历史Memory。

   只有用户明确禁止Ledger、元数据、`.aoci`运行资产及任何文件写入时，才按严格零写入处理。若必要的认知建立与该边界冲突，必须报告冲突并请求用户裁决或建议使用隔离副本，不得静默以Memory替代当前仓库认知。

3. 仓库没有可用的完整索引，或当前只有最小骨架、Header不完整、Entries未完成、必要Curation尚未裁决时，如果需要建立正式完整AOCI索引，先取得 `aoci_rules`，然后进入当前AOCI Guide。由Guide依据仓库真实状态决定下一阶段并完成必要安全步骤。

   `aoci_maintain` 不替代索引建立流程。

   不在本文件中自行重建或硬编码完整索引生成状态机。

4. 在长程任务中，模型负责保留当前认知收据并正确使用刷新门禁：

   - Host报告上下文压缩或模型已知系统全貌丢失时，执行上述强制 `context_compaction` 重载规则；AOCI不能自行推断Host事件；
   - 进入真正的主要阶段时声明 `phase_transition`，不得把函数、测试运行或小步骤当作阶段；
   - 在有用的稳定检查点通过 `check_only=true` 取得机器语义计数；
   - 除已知压缩的强制重载外，由Agent判断当前任务是否需要再次显式获取指定scope或完整Overview；
   - 在维护和对齐完成前，保留AOCI报告的Dirty或Stale可靠性状态。

### 任务收尾与认知维护

5. 纯只读问答、分析、版本核验，或没有产生受AOCI管理对象变化的任务，不需要调用维护工具。当前AOCI版本是任意`aoci_overview` check_only或`aoci_maintain`响应里的`cognition_receipt.mcp_service_version`；二进制路径是项目`.mcp.json`里的`command`，CLI不必在PATH上。

6. 发生受AOCI管理对象变化时，待其达到本次任务的最终稳定状态后，只调用一次 `aoci_maintain`。不要在每次中间修改后逐文件维护。

7. 若维护结果返回真实语义候选，Host 模型必须基于每个候选绑定的对象和必要证据，独立创作完整标签与F/R/A/S更新。通过 `aoci_update_entry` 一次提交当前机器签发批次的完整候选集合，同时原样保留每项路径与对应domain批次身份；`source_sha256` 与 `candidate_id` 可以省略，由服务端按签发的批次取得。`max_entries`只限制单次请求和原子事务，不限制logical plan、Whole-Index或Managed Scope。`remaining`非零时，在当前批次成功Apply后重新调用Maintain并从新preimage继续；绝不能为满足transport上限缩减Index覆盖或自行截取返回批次。

   没有足够证据且当前布局支持 `aoci_report` 时，使用它而不猜测、套用模板或为消除待办而生成缺乏证据的认知。

8. 必须遵守工具返回的结构化状态和安全边界：

   - `repair_required`：只修复明确命中的候选，再重新提交当前机器签发的完整批次；
   - `stopped`：结束当前写入尝试并检查 `failed_step`、错误、正式写入证据与Recovery。auto模式下，已证明零写入则记录closure并重新Plan；完整Intent和可证明postimage则Resume；策略要求Rollback且preimage可证明则精确恢复后重新Plan。只有证据不足、第三方正式字节冲突、需要审批或外部动作，或命中其他真实安全边界时，才停止整个用户任务；
   - 冲突、审批、人工裁决、权限和安全信号不得忽略；
   - 已经对齐后不得重复维护或重复写入；`refresh_ready_for_overview` 是checkpoint事实，由Agent决定是否为下一阶段请求普通完整Overview。

   维护完成后如果又修改了任何受管理对象，之前的维护结果失效，应在新的最终稳定状态重新完成收尾。

9. 用户只限制业务文件范围，但没有明确禁止仓库托管资产时，AOCI托管资产可以在收尾阶段为保持认知一致而更新，并应在审计和提交中与业务文件区分。

   用户明确禁止修改 `aoci.txt`、`.aoci`、元数据或任何额外文件时，以用户限制为准，不得写入，并如实报告剩余不一致。

### 专项流程

初始化、完整索引生成、Header生成、Entries生成、数据库结构索引、Curation、人工评审和故障恢复，只按当前AOCI Guide或工具在对应阶段返回的指令、命令和安全停点执行。

不预加载、不猜测，也不自行重建这些专项流程。平台调用方式、请求格式、批次上限、审批规则、索引格式细节和恢复步骤由对应Guide、工具说明、模型Prompt和CLI帮助按需提供。
<!-- aoci:end -->
