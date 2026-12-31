# Changelog

本文件记录 Momo Studio 的版本变更与研发账本。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

> **版本号说明（2026-09-13 起）**：产品版本号与研发账本**解耦**——「未发布」小节的 v2.x 条目是
> 特性分组账本，不是发布史；研发期产品版本停在 `2.1.0-alpha.N`，发正式版才定终号。策略全文见
> `docs/dev/release.md`「研发期版本号策略」。上一正式版：**v2.0.0**。

## [未发布] — 远端会话 · 步 2「请求转发」+ 步 3「直接新建」（分支 `feat/remote-session-step2-step3`；hub 分支 `feat/session-1.16`〔协议 1.16.0，未发版〕；2026-12-30）

取舍一句话：**hub 加两张表（`session_owners` 归属登记、`session_interventions` 待达请求），`session.*` 授权从单一委派账本改成「账本 ∪ 归属表」两源；子节点在任务键不可用时改走会话键 `session.intervene`，主节点按绑定行镜像落卡并经 `session.answer` 代答（带四种粒度——让 agent 可以无人值守）；直接新建 = 发起器「运行在」选节点 → 主进程 `session:createRemote` 翻译目标 → `session.open` → 本地建 `chat` 会话 + 直填 `remoteSessionId` 的 `direct` 绑定行**。依据 spec `docs/specs/2026-12-30-remote-session-step2-step3-design.md`（附录 A 裁定 C1–C14、附录 B 执行期裁定 E1–E14、§9 已知限制、§12 实施记录与门禁数字），计划 `docs/plans/2026-12-30-remote-session-step2-step3.md`；消费面矩阵 `.omo/feature-matrices/2026-12-30-remote-session-step2-step3.md`（gitignored）。

**hub 0.7.9（本地分支，发版 / 部署由负责人定）**：协议 1.16.0——四个新方法 `session.open / intervene / interventions / answer`（门槛 minor 16，步 1 三方法仍 15）、两个事件 `session.intervention / interventionAnswered`、`InterventionAnswer.scope?`、`group.list` 成员带 `allowsView?`、`SessionOpenReq extends SessionFromNode`（hub 转发时把 `fromNodeId` 改写成调用方）；`SessionRouter` 两源授权（`AUTHORIZED_SQL` / `INTERVENTION_ANCHOR_SQL` 各带委派账本支与归属表支——只认登记的发起方、不要求现任组长、不看组模式；退组即收回）、`session.open` 转发（组长闸 → 成员闸 → 目标版本门 → 查看开关内存态预检〔未上报 = 不拒〕→ 结算挂起项后在应答写出前落归属行）、干预三方法（三态幂等、重投发库里的行、非 answered 回 `intervention_stale`、`answer` first-wins 且 `AND session_id`）。

**studio 步 2**：协议镜像同步锁按 minor 拆面（1.16 面 pin ≥ 1.16 才跑）；`human_requests.remote_session_ref` 接进仓库；子节点会话键转发（`resolveTaskKey`：任务键优先，`submitted` / 终态归会话键；非 worker 执行早退；首发 / 重发先按自身版本预检；重连重发与补答）；主节点镜像落卡（`session-intervention-mirror.ts`：按绑定行落镜像行、`UNIQUE` 幂等、载荷 `remote` 键剥除）、会话键代答（`answerHumanRouted` 新分支 → `session.answer`；两条 forwarder 共用 `toInterventionAnswer`，`scope` 四字面量白名单）、重连对账阶段四（自身版本预检 → 每绑定 `session.interventions` → 补镜像 / 清算推 `human:changed`）。

**studio 步 3**：`session:createRemote`（复核九句人话、本机定论排最前 → 目标翻译〔`agentSlug` / 团队 / 临时组队〕→ `session.open`〔超时 = 控制转发超时 + 引擎余量〕→ 单事务落库：会话行 + `direct` 绑定 + `agentsJson` + 触达，广播在提交后；hub 成功之前零本地写入）；删除 direct 会话先有界等待 `session.stop`（上限 5 秒、只对 direct 绑定、错误吞掉照删）；`identityOfInstance` 搬到零依赖叶子 `storage/sessions/member-identity.ts`；子节点 `open` 应答器（形状〔码元口径、`fromNodeId` fail-closed〕→ `acceptTasks` → `allowGroupView` → 同名工作空间 → 目标解析 → 建会话 → 登记所有者 → 应答；重依赖经 `RemoteSessionChildDeps` 串行预加载）；发起器「运行在」（`RunOnPicker` + `use-run-on-candidates`：候选 = 本机当组长 ∧ 在线 ∧ 协议 ≥ 1.16 ∧ `allowsView !== false` ∧ 已镜像当前工作空间，数据源自取三份快照、每次打开重拉；提示行、`menuitemradio` 选中态、键盘可达、内滚；store action 六参——第 5 参 hub 组 id、第 6 参本地组 id）。

**执行期修订（评审查出的计划缺陷，设计附录 B）**：删除时的「尽力 stop」从 fire-and-forget 改为有界等待（原写法在生产里恒不生效——引擎 `stop` 在首个 await 后重读绑定行、删除同 tick 抹掉它）；`title` / `workspaceName` 上限按码元（计划写「字节」是笔误，hub `boundedStr` 是 `raw.length`）；重连对账阶段四补自身版本预检——恢复「自身过旧时 `session.*` 一个都不发」的不变量（全量套件里一条自 B4 起红的 D6 由 C1 的实现者撞到）；归组的 action 签名补第 6 参；`RUN_ON_REQUIRED_MINOR` 补主进程同值锁。**窗口期形态**（hub 0.7.9 已发、pin 未升）：发起器只有「本机」、`session:createRemote` 以「当前版本不支持在远端节点上新建会话，请升级」收口、会话键转发退回今天的本地等待里程碑、重连对账阶段四跳过并记一条 info——升 pin 后自动放行。

首轮门禁（2026-12-30，任务全部收口时）：studio 在 `7549e194` 上 build / typecheck / lint 退 0；electron 884 文件 / 11286 用例〔881 文件 / 11262 用例通过，3 文件 / 24 用例跳过 = 20 条平台条件 + 同步锁 1.16 面 4 条；零失败〕；renderer 343 文件 / 5838 用例全绿；改动的 15 个 electron 测试文件手工 eslint 0；导入环锁 18/18；真实库只读核对前后一致。hub 在 `8472e54` 上 build / typecheck / lint / test 退 0；25 文件 / 528 用例全绿。

**整分支终审**（2026-12-31，glm-5.4，按领域切四路：hub 仓 / studio 步 2 主进程 / studio 步 3 主进程 / 渲染层 + 文档）：合计 1 Critical / 5 Important——hub `session.intervene` 缺所有者侧版本门（hub 1.16 + 子节点 1.16 + 所有者 1.15：hub 落行、向 1.15 所有者发它不认得的事件、仍回 `delivered:true`，子节点不落降级里程碑——请求被静默吞掉，相对改前是回退）；studio `session.interventionAnswered` 在执行节点被路由到主节点的防御分支（稳定连接下会话键代答静默丢弃——B3 写好了消费函数、B4 的分发器没接，没有任何测试让事件经过 `onEvent`）；`...wireSessionKeyBridgePorts(...)` 的生产装配无锁；子节点 `session.open` 建会后不广播 `session:listChanged`、不重配 leader 基础作用域（第三条 `createCollabSession` 调用路径照抄了设计的调用清单、漏了兄弟路径的跟随动作）；「运行在」菜单被内容高度的面板截掉底部。文档事实核对全部通过。**双节点真机验收**（`momo-acceptance`，隔离实例 + 本地构建的 hub 0.7.9 + 协议包装置换）：pass 8 / fail 4 / n-a 1——独立复现终审的三条，并多抓到一条 P1：`hub:mirrorRegistry` 的 handler 返回数组、preload 与 `types.d.ts` 声明成 `{ mirrors }`、hook 读 `.mirrors` 的 TypeError 被 `.catch` 吞成空数组（步 3 的界面入口在真实 hub 下不可达；mock 按类型声明造形所以单测全绿）。**修复波**：hub `8b6675d` + `ccdf435`（所有者侧版本门、干预锚取行确定、forbidden 留日志、open 自指与 `groupId` 上界、归属撞车回 `conflict`、事件送达有界等待、`delegations.session_id` 索引、幂等补答带 `answeredBy`）；studio `42d9cb55` … `53db8fb5` + 微收尾 `e064613d` / `5daecbcc`（代答在执行节点接消费 + 装配锁、重发失败不重复落里程碑、答复长度预检、子节点建会后广播列表 + 重配 leader 作用域、`hub:mirrorRegistry` 形状契约、菜单 portal、焦点离开即收起、自指 / 上限 / 入参 / 成员归属预检、超时推导合一、建会后两步各自兜底、菜单宽度改走 `style.width`——Tailwind 任意值类名不能用模板串拼）；两仓各一次范围复审均无新的 Critical / Important。**定点复验**：pass 7 / fail 0 / n-a 1（D1–D5 在真实拓扑上全部不再复现；被测产物 = `53db8fb5` 的构建，微收尾两提交不在其中）。最终门禁（2026-12-31）：hub 在 `ccdf435` 上 build / typecheck / lint / test 退 0、25 文件 / 539 用例全绿；studio 在 `5daecbcc` 上 build / typecheck / lint 退 0；electron 884 文件 / 11319 用例〔881 文件 / 11295 用例通过，3 文件 / 24 用例跳过 = 20 条平台条件 + 同步锁 1.16 面 4 条；零失败〕；renderer 343 文件 / 5849 用例全绿；改动的 20 个 electron 测试文件手工 eslint 0；导入环锁 18/18；真实库只读核对前后一致。**快进合入 main 并推送（2026-12-31，负责人「合并到 main，推送，并重启 dev」）**：三处版本号升至 `2.1.0-alpha.112`，studio `main` 3000902b → `3ebb69fc`（origin/main 自分支基线未动、零冲突）；hub 仓 `main` 9dec6ef → `ccdf435` 同日快进并推送（包版本 0.7.8 未动——发版 / tag / pin 升级仍待负责人）。合并门禁在 `3ebb69fc` 上取数（worktree，与 dev 重启同时跑、负载 16–21）：build / typecheck / lint 退 0；electron 884 文件 / 11319 用例〔881 文件 / 11293 用例通过，**2 文件 / 2 用例红 = 已知计时偶红**——`tests/sandbox/process-registry.test.ts`「list 带 workspaceId：保留组带 kept/port 标记展示」与 `tests/agent/agent-runner.test.ts`「process-op 桥路由（E-A）」（两文件与沙箱代码本分支零改动；单跑 3/3 全过 54 passed + 1 skipped），3 文件 / 24 用例跳过〕；renderer 343 文件 / 5849 用例全绿；导入环锁 18/18。代码最终门禁以 `5daecbcc` 上那遍为准（零失败；其后只差版本号与文档）。dev 实例已在 `3ebb69fc` 上重启（窗口期形态：日志 `ownProtoVer: '1.15.0'`，会话键重发与对账阶段四按自身版本跳过）。**pin 升级与本地 hub 重启（2026-12-31 晚，负责人「做 pin 升级和本地 hub 重启」）**：hub 仓版本号提交 0.7.8 → 0.7.9（`83ed3f9`；CHANGELOG「未发布」→「0.7.9（协议 1.15.0 → 1.16.0）」）+ tag `v0.7.9` 推送（hub 的 CI 只跑测试、推 tag 不发包；**服务器 hub 的部署仍待负责人**）；studio `momo-hub-protocol` pin `#v0.7.8` → `#v0.7.9`（`144bc81a`，锁文件随更）——`protocol-pin.test.ts` 升 v0.7.9 / 1.16.0 并补 1.16 面；`session-wire-sync` 的 1.16 面随 pin 实跑（清扫波在窗口期写下的门槛断言假设 hub 有同名常量，改与 hub 侧的真实表示 `METHOD_REQUIRED_MINOR[RPC.session.*]` 比对）；门禁：build / typecheck / lint 退 0，electron 884 文件 / 11320 用例〔881 文件 / 11300 用例通过，3 文件 / 20 用例为平台条件跳过——同步锁 1.16 面的 4 条由跳过变实跑并通过；零失败〕，renderer 343 文件 / 5849 用例全绿，导入环锁 18/18。主检出 `pnpm install` 后协议包 1.16.0 / 0.7.9；dev 重启后经 CDP 核实 hub 在线、`hubProtoVer 1.16.0 = clientProtoVer 1.16.0`（窗口期对 dev 关闭：「运行在」候选、远端回合授权 / 提问卡转发自此可用）。本地 hub（8787）优雅停止 → 停机快照备份 `~/.momo-hub.backup-pre-0.7.9-20261231-202706`（schema 12，权限 700）→ 以 Node 24 起新 dist（**注意：tmux `momo-hub:0` 的默认 `node` 是 v26.15.1〔ABI 147〕，直接 `node` 起不来——hub 的 better-sqlite3 是 ABI 137；手动起 hub 要用 `/Users/stbearangel/.nvm/versions/node/v24.14.1/bin/node`**）→ 库迁移 12 → 13（`session_owners` / `session_interventions` 两张新表 + 三个索引）。**待负责人**：hub 0.7.9 的发版 / 部署与 studio pin 升级（`#v0.7.9`）最好同批落地——合并进 main ≠ 发版，pin 升级前别从 main 打 alpha 包（窗口期形态：发起器只有「本机」、`session:createRemote` 以「当前版本不支持在远端节点上新建会话，请升级」收口、会话键转发退回今天的本地等待里程碑、重连对账阶段四跳过并记一条 info）；hub `session_interventions` 的保留期（表只增不减，过期 / 清单上限另批）；微收尾两提交（建会后两步兜底、按钮宽度上限、菜单纵向钳制与宽度）未经真机——合并前在真机上看一眼「运行在」菜单；验收观察 O-d（正打开的远端会话带「有未读消息」）与 D6（周期芯片可访问名是裸 JSON，main 既有）另立项候选；Windows 实机与真实模型未验。

## [未发布] — 会话底部整宽渐变透明区域（分支 `feat/session-bottom-gradient`，合并 `670c4989`；2026-12-29 / 30）

悬浮输入框上线后负责人追加：输入框所在的**整个宽度区域**做透明 / 渐变，输入卡片本身保持不透明，消息列表滚动时可进入该区域；在 A 渐变 / B 全透明 / C 毛玻璃中选 A。依据 spec `docs/specs/2026-12-25-session-floating-composer-design.md` §8（8.4 为验收反馈修订）。取舍：「**输入框所在的整个宽度区域做 70%→90% 渐变透明、上下各外扩 16px，输入卡片本身保持不透明；消息列表滚到输入卡片后方**」

### 改动

- 纯 renderer（主进程 / IPC / DB 零改动）。`MiddlePanel` 普通会话主体改 `chat-body`（`relative flex-1 min-h-0`）：`MessageList` 以 `absolute inset-0` 铺满整列；人工请求面板 + `MentionInput` 放进底部悬浮层 `ComposerOverlay`（`pointer-events-none absolute inset-x-0 bottom-0 z-10`，子内容各自 `pointer-events-auto`——带自身不拦截消息点击），`ResizeObserver` 把悬浮层高度写进 `--composer-overlay-height`（jsdom 回落 122px）
- `MentionInput` 根 `pointer-events-none relative shrink-0 bg-gradient-to-b from-canvas/70 to-canvas/90 pt-4 pb-4`：整宽渐变带、上虚下实、上下各 16px 留白；输入列 `pointer-events-auto relative mx-auto w-[72%]`，卡片保持不透明
- `TimelineFooter` 底部占位 `height: var(--composer-overlay-height, 122px)`：最后一条消息滚到底停在渐变带上沿（与输入卡片隔 16px 渐变留白），滚动过程中消息可进入带内卡片两侧
- `legacyTracking`（未绑定跟踪会话）分支保持原上下排布，不套底部悬浮层

### 2026-12-30 验收反馈修订：输入卡片与透明区域之间的 16px 边距（`cce9dc98`）

负责人指出首版「会话输入框和透明背景」之间缺 16px 边距。原因是已批准预览的 `.band` 高 106px、卡片 `bottom: 16px`——带上沿与卡片顶齐平，预览本身没画上方留白，首版照预览落码。修订：输入面根加 `pt-4`、jsdom 回落 106 → 122、底部占位由 `calc(var(--composer-overlay-height, 106px) + 8px)` 改为恰等于悬浮层高度。

### 门禁与验收

- 分支门禁（16px 修订后）：renderer 338 文件 / 5775 用例全绿，typecheck / lint / build 退 0
- 隔离真机（build 直启 + 隔离 profile + CDP，视口 1470×858；报告 `.omo/qa-reports/2026-12-29-session-bottom-gradient/report.md`，gitignored）：pass 10 / 总 13（fail 0 · blocked 0 · n-a 3）——带上沿→卡片顶 16 / 卡片底→带底 16、带相对会话主体左 / 右 / 底偏移均为 0、`--composer-overlay-height` 122 / 底部占位 122 / 卡片 90、滚到底最后一行底→卡片顶 16；上滑时消息穿过上沿 16px 条带进入带内；明暗双套
- 合并门禁（2026-12-30 在合并结果 `670c4989` 上取数——先把 `main@a8bf4b6e` 并入分支，`AGENTS.md` 两侧条目自动合并无冲突、本分支六个代码文件相对分支尖端零变化；在独立 worktree 里重建 `electron/dist` / `renderer/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 879 文件 / 11133 用例〔876 文件 / 11113 用例通过，3 文件 / 20 用例为平台条件跳过；零失败；已知计时偶红这次都没红、未单跑〕；renderer 341 文件 / 5791 用例全绿；真实库 `immutable` 只读核对前后一致（2 个工作空间）

### 已知限制与待负责人

- 三点只有单测佐证、真机未构造：有待处理请求卡时输入区上移与列表留白跟随（`ResizeObserver` 分支）；点击带内两侧点穿到消息列表（只验了 computed `pointer-events`）；`legacyTracking` 分支
- Windows 实机未验

## [未发布] — 远端会话时钟偏移校正（2026-12-29 / 30）

背景（负责人 Windows 双主机 + 服务器各部署 hub 与 App，hub 1.15 上手首验）：主节点的远端会话副本「#T-170 · → jjl-45」消息顺序错乱——直发的用户消息与「远端已提交验收」里程碑排在任务启动、回复与「验收通过」之前，两条连发的用户消息后面跟着对前一条的回复。两节点库对照：同一条直发消息在主节点本地行与从节点行的 `created_at` 分别差 77298 / 77317 / 77307 ms（五对「回复写完 / 应用终态」时刻也是恒定的 77–78 秒）——**从节点的时钟比主节点快约 77.3 秒**。

根因（设计缺口，不是实现偏离）：副本把两种时钟混在一条 `(created_at, rowid)` 时间线上排序——镜像行带对端时钟（首次同步照抄、其后 `max(对端时间, 本地最大值 + 1)`），主节点自己写的行（直发消息、里程碑）带本机时钟；步 1 设计 §7.4「对端时钟偏了只影响显示的时刻，不影响顺序」只在主节点不往会话里写行时成立，单调钳制只防了对端慢的一侧。本机四轮双节点验收共用一个时钟，所以没暴露（正是悬置的「Windows 实机未验」）。设计稿 `2026-12-25-remote-session-parity-design.md` **附录 C** 记现场、根因、修订与已知限制；§7.4 / §7.7 / 附录 B 的钳制条款已就地加注。

交付（studio 单仓；hub 对 `session.*` 的应答不校验、原样透传，**hub 不需要发版**）：
- **协议增量**：子节点 `session.events` 应答带可选字段 `peerNow`（装配完这一页后的对端时钟，`hub/session-server.ts`；`fitEventsPage` 不改）。旧子节点不带。
- **主节点按往返中点估偏移**（`hub/remote-session-engine.ts`）：`peerOffsetMs = peerNow − round((t0 + t1) / 2)`，`t0` / `t1` 只包住 `hubRequest`；解析器（`hub/session-wire.ts`）只在 `peerNow` 是非负安全整数且不小于页内任何消息头时带出（终审修复波加的一致性闸——挡不自洽的值，不伤害真实的大时差）；应答缺字段或字段不成形 → `undefined`。
- **复制器换算到本机时间帧**（`hub/remote-session-replicator.ts`）：镜像行落库时间 = `head.createdAt − peerOffsetMs`，首次同步同样换算；带偏移时单调钳制的游标只取 `source='hub'` 行（`storage/messages/repo.ts` 的 `maxReplicatedMessageCreatedAt`）——「用户连发两条、第一条的回复还在途」时在途回复落在两条之间；本节点自己写的行的排序键与写入时刻一字不动（§2 反目标成立）；不带偏移时行为与修订前逐字相同。
- **渲染层**（终审修复波）：`receiveMessage` 的 `lastMessageAt` 取 `max`——中途插入自本修复起是稳态路径，不再把会话列表的时刻拨回。
- hub 仓只在协议类型上补了 `peerNow` 的注释（hub 运行时零改动）。

回归锁：复制器 8 组（含跨两次复制调用的镜像行单调）、引擎 3 组（公式、缺字段与畸形 → `undefined`、`now()` 调用顺序）、解析器 4 组、子节点 1 组（取值时机）、回环非零偏移端到端 1 组；回环时钟钉死（修本分支引入的首同步毫秒抖动偶红，连跑 30 遍 0 失败）。执行台账 `.superpowers/sdd/2026-12-29-remote-session-clock-skew/progress.md`（gitignored）。

隔离实例双节点验收（2026-12-30，`momo-acceptance`，hub 18787 + 两个隔离实例 + mock 模型 + 时钟差代理：代理把 hub → 发起方的 `session.events` 应答里的 `createdAt` 与 `peerNow` 同加 77_307 ms）**：pass 8 / 总 9（fail 1 · blocked 0 · n-a 0）。R1 未修复构建 + 代理 → 三个点全部复现乱序（里程碑 `远端已提交验收` 排在任务启动之前、两条直发挤在一起、回复落在后一条消息之后；三条镜像行残差一律 +77_307 ms——与 C.1 现场同形）；R2 修复后构建 + 同一代理 → S1 首次同步：任务启动 → 回复 → 远端已提交验收 → 验收通过（镜像行残差 −1 ms）；S2：m1 → r1 → m2 → r2（残差 0 ms）；S4：镜像行与本地行同一时间帧，`skew.log` 证明 R1 的 323 次应答全不带 `peerNow`、R2 的 292 次全带。**S3 按任务书参数 fail**：代理对 `session.events` 应答加 1500 ms 延迟 → 往返中点估计偏晚约 750 ms，大于任务书设的 615 ms 两条直发间隔 → r3 落在 m4 之后 144 ms——落在附录 C.5 的残差界限内（误差 = 往返耗时的一半），是任务书参数与设计界限矛盾、不是产品缺陷（D1，P3）；加测 S3x（间隔 1100 ms）通过：在途回复落在两条直发之间，镜像行游标生效。装置全部还原（四个实例 / 代理 / mock / 18787 hub 停净、tmux 清空、负责人环境 8787 / 9222 / 9223 / 5173 不动、钥匙串假值已删）。报告 `.omo/qa-reports/2026-12-29-remote-session-clock-skew/report.md`（90 个证据文件；gitignored）

门禁：build / typecheck / lint 退 0；electron 全量在 `93e9b675` 上 860 文件通过 / 3 文件 20 用例为平台条件跳过（863 文件 / 11030 用例）、11010 用例通过、零失败〔其中 `session-wire-sync` 的 4 条随 pin v0.7.8 不再跳过、通过〕；其后 `8fe91534` 只动解析器的一个别名与一个测试文件（定向复跑 3 文件 / 255 用例通过，变异自证两把锁有牙）；renderer 338 文件 / 5775 用例全绿〔首遍在负载下有 1 条 `CopyButton` 2 秒定时器的既有未处理偶发——两个文件本分支零改动，单跑 3/3 无错、安静复跑全量退出 0〕；改动的 8 个 electron 测试文件手工 eslint 0；导入环锁 18/18（基线不变）；真实库只读核对前后一致。另：origin/main（alpha.110）上 `tests/hub/protocol-pin.test.ts` 仍钉 0.7.7 / 1.14.0、全量必红（升 pin 时漏改）——本分支顺手对齐（`93e9b675`，期望值 0.7.8 / 1.15.0 + 新增 1.15.0 面用例）。

已知限制（附录 C.5）：存量副本不回填（升级后偏移那么长的过渡窗口里仍会出同形乱序，窗口过去自愈）；残余误差 = 往返耗时的一半（含对端装配时间）；旧子节点行为与修订前相同——**两个节点都升级才生效**；对时仍是好习惯。
## [未发布] — 系统托盘 · 关闭到托盘 · 通知闪烁（分支 `feat/system-tray`；2026-12-29）

依据 `docs/specs/2026-12-29-system-tray-design.md`（附录 A 为 Builder Check 修订 A1–A4、附录 B 为预览定值〔负责人 2026-12-29 确认〕、附录 C 为实施期修订 C1–C12，与正文冲突时以附录 C 为准）与 `docs/plans/2026-12-29-system-tray.md`（17 个任务；执行台账 `.superpowers/sdd/2026-12-29-system-tray/progress.md`，gitignored）。代码提交 `75954bb5` … `b4e7a5d4`（`59ff395a` 为验收缺陷 D1 的修复、`b4e7a5d4` 为整分支终审与 Task 17 评审的修复波；另有控制者的设计稿与文档提交；合并 `61bc264d`〔`main@55b1a677` 并入〕与 hub pin 锁对齐 `bac672bb`）。消费面矩阵 `.omo/feature-matrices/2026-12-29-system-tray.md`（W1–W5 已完成；gitignored）。

### 改动

- **托盘控制器与图标**：`tray/tray-electron.ts` 是全仓唯一 `new Tray` / `buildFromTemplate` 的地方（Electron API 经 `loadElectronApis` 惰性取用；失败〔缺图标 / `new Tray` 抛错 / API 未就绪〕返回 null，对外统一以「没有托盘」表达不可用）；`tray/tray-controller.ts` 纯适配（端口注入，不 import electron / logger），三公开方法 `notify` / `showWindow` / `destroy` 共用同一早退谓词——托盘创建失败或已销毁后整体 no-op、不建定时器（C4），销毁次序固定 **`attention.reset()` 先于 `tray.destroy()`**（此刻 tray 还活着，回常态的 `setImage` 安全）；闪烁状态机 `tray/tray-attention.ts`（纯逻辑、定时器经注入调度端口且真实定时器 `unref()`）：`BLINK_INTERVAL_MS = 600` 常态 / 高亮两张图交替（高亮是另一张图不是空图），`notify` 时窗口有焦点即视为已读（不闪）、`ack`（窗口聚焦 / 点托盘）停闪，`info` 只用于日志不参与判定；图标 `electron/resources/tray/` 八个 PNG（常态 / 高亮 × macOS template〔纯黑 + alpha，darwin 上 `setTemplateImage(true)`〕/ Windows·Linux 彩色〔前景 `#5E6AD2` = accent-500〕× 1x 16 / @2x 32）经 extraResources 进包，矢量源 `electron/build/tray/*.svg` 不进包、`electron/scripts/gen-tray-icons.mjs` 用仓库自己的 Electron 离屏渲染产出（不引入栅格化依赖）；`tray/tray-icons.ts` 路径解析单点——packaged 落 `<resourcesPath>/tray`、dev 落 `electron/resources/tray`（模块在 `tray/` 下比 `window.ts` 深一层，**三层 `..`**，R-11），空图 fail-fast（缺图标不让托盘带着空图标起来）。
- **六路信号的监听口**：五个既有模块共六个监听口，各加 `add*Listener(fn): () => void`（监听器集逻辑由只依赖 logger 的叶子 `util/listener-set.ts` 承载，C7；每个监听器单独 try/catch、异常只 warn——托盘出错不得打断申请登记、卡广播、回合收尾这些主路径），只接「申请弹出」那一刻、不接各路的结算 / 超时出口（托盘是布尔态、靠用户看来熄灭）：`task/lifecycle-runs.ts` 在 `emitHumanChanged` 函数体内、既有 sink 之后加 `addHumanChangedListener`（`tray-signals` 只认 `kind: 'inserted'`，`answered` / `expired` 不算）、在 `emitRunChanged` 函数体内、既有 sink 之后加 `addTaskRunChangedListener`（只认 `failed` / `submitted` 且任务 `origin !== 'dispatch'`——派发链不是看板任务）；`agent/agent-op-confirm.ts` 在 `requestAgentOpConfirm` 卡确实弹出、登记进 pending 之后加 `addAgentOpConfirmListener`（不落 `human_requests` 的扩权确认卡）；`sandbox/open-external.ts` 在 `registerOpenExternalPending` 之后加 `addOpenExternalRequestListener`；`browser/ipc.ts` 在 `pushNotice` 的 `webContents.send` 之后加 `addBrowserNoticeListener`——监听口送**全部** kind，`tray-signals.ts` 只认 `trust-request` / `agent-waiting-release` 两类（其余 kind 是 `navigation-error` / `crash-reloaded` / `popup-blocked` / `download-blocked`，不都是死信）；`agent/router-service.ts` 的 `addSessionQuietListener`（见下条）。既有 `set*Sink` 语义一字不变（渲染层推送、子进程转发、测试 teardown 不受影响）。
- **会话安静边沿**：`router-service.ts` 加 `notifySessionQuiet(sessionId, kind)`，发射点全部在 `onPmIdle`（按设计 §5.2.2 的表逐行）——「一轮做完了」= 该会话 leader 的回合收尾后没有新回合被叫起、没有周期开着、没有在途链，**单 agent 快速会话与周期会话同一口径**（`cycle-lifecycle.ts` 的 `endCycle` 不加监听口：硬超时闭合后的收尾回合仍回到 `onPmIdle`，落 `no-cycle` 即通知）；不发：非 leader 的空闲边沿、回执 / 人工答复叫起了回合（还有回合在跑）、在途链未落定（`waiting`）、首次收尾提醒叫起了回合（`reminded`）、用户自己按的停止（`stoppedSessions` 标记）；kind 三值 `done` / `forced`（出错 / 中断 / 循环检测终止）/ `budget_exhausted`（预算耗尽挂起）；`closeOrRemindOnIdle` 异常分支返回 `'waiting'` 不通知（C10）；sink 调用包在 try/catch 里——空闲边沿是收尾路径，监听方异常不得打断它。
- **关闭协调器与决策表**：`close-behavior.ts`（纯函数 + `WindowPort` 端口注入，零 electron）——`resolveCloseBehavior` 归一存储原始值（缺省 / 非法回落 `'ask'`，读侧透传不烤进设置）；决策表六行：darwin → `hide`（最高优先，托盘不可用也 hide）、`tray` + 托盘可用 → `hide`、`tray` 但托盘不可用 → `quit`、`quit` → `quit`、`ask` / 缺省 + 可用 → `prompt`、`ask` 但托盘不可用 → `quit`；`handleWindowClose` **先算决策再 `preventDefault`**（C3：决策读设置、`getGlobalSettings` 对坏 JSON 会抛——抛错 warn 并放行 = 今天的行为，窗口不留在原地无提示）；`prompt` 先把窗口带到前台再发 `window:closeRequested`（`requestId` 自增；**重复点关闭发新号**——渲染层重载 / 丢消息后关闭按钮不会「点不动」；渲染层崩溃 / webContents 已毁降级 `hide` + warn）；`resolveWindowClose` 形状校验（非法原样抛传回渲染层）、`requestId` 不匹配零副作用、`remember && action !== 'cancel'` 才落库、`cancel` 不退出；`quit` 经 `setImmediate(() => app.quit())` 不在 close 事件回调里同步重入。退出放行闩 `markAppQuitting()` 置位点两处：`before-quit` 的退出序列 `run` 首行（`main/index.ts`；置位不可逆——退出流程一旦开始不再被关闭拦截吞掉）、主窗口的 `query-session-end` **与**不可阻止的 `session-end`（C2：Electron 44 里 `query-session-end` 是 `BaseWindow` 级事件，`app` 上没有会话结束事件；挂 `window.ts` 的主窗口上，各自只置位、不 `preventDefault`；已知限制：闩不可逆，关机被取消后本次会话剩余时间里关闭拦截退化为「关闭 = 真关闭」，Windows 实机复验归负责人）。
- **显隐唯一实现与三条恢复路径**：`window-visibility.ts` 的 `hideToTray`（`hide()` + 非 darwin `setSkipTaskbar(true)`）与 `bringToFront`（最小化先还原 → `show` → 非 darwin 恢复任务栏项 → `focus`）是主窗口显示 / 隐藏的唯一实现（零依赖，只吃 `WindowPort` 的 Pick 面，不许再手写第二份显隐逻辑）；三条恢复路径都改接 `bringToFront`——托盘左键、`second-instance`（不再只找可见窗口：找到未销毁主窗口就带到前台，没有才安静返回；退出序列进行中忽略）、`activate`（macOS Dock 点击：有窗口〔含隐藏〕带到前台、没有才走既有重建路径）；第四条 `bringToFront` 路径是发关闭询问之前（卡是给人看的，窗口藏在任务栏里发了等于没发）。**darwin 激活（验收缺陷 D1 的修复，`59ff395a`）**：`tray-electron.ts` 的 `bringToFrontActivated` 在 `bringToFront` 之后 darwin 再 `app.focus({ steal: true })`——`bringToFront` 本身不激活应用，托盘左键 / `second-instance` / `activate` 三条恢复路径统一走它（关闭询问前的 `bringToFront` 不变，用户点关闭时应用本就在前台）。
- **IPC 契约**：新通道 `window:closeRequested`（主进程 → 渲染层，载荷 `{ requestId }`）与 `window:resolveClose`（应答回传）——通道常量与载荷类型住 `window-close-protocol.ts` 单点，preload 加 `window.onCloseRequested` / `window.resolveClose`，`types.d.ts` 镜像同改；handler 在 `window-ipc.ts`。
- **关闭询问卡与根层宿主**：`renderer/src/main.tsx` 把 `<ClosePromptHost />` 渲染为 `<App />` 的兄弟节点（`React.StrictMode` 内）——`CenterPromptLayer` 只挂在 `App.tsx` 的 MainShell 分支，向导 / `WorkspaceGate` / 全部标签关闭面板 / 启动未完成时点关闭会发出询问却无人能应答；宿主的定位层 testid 是 `close-prompt-host`、不复制 `CenterPromptLayer` 的 `center-prompt-layer` / `center-prompt-anchor`（几何与它同一套：`useSafeArea()` 算中心、锚点无 transform、卡自带 `-translate-x/y-1/2`；不用本体——`App.test.tsx` 按那两个 testid 取唯一元素）；`ClosePromptCard` Tier A 形态（自带 `OVERLAY_CLASS` 遮罩〔与 `ui/Dialog` 同源〕、`role="alertdialog" aria-modal`、挂载即聚焦、「退出应用」secondary /「缩回托盘」primary〔误触主按钮不会杀掉在跑的 agent〕、Esc 与点遮罩 = 取消、不做平台判断——macOS 主进程不发 `closeRequested`，卡自然不出现）、**卡壳 `z-50`**（遮罩自带 z-50，卡须同级且 DOM 在后才能盖在遮罩上——实施期评审查出的漏项后补）；`close-prompt.store.ts`（zustand）：`receive` 覆盖旧 `requestId` 且重置 remember（新一轮询问不继承上一轮的勾选）、`resolve` **先清态再发 IPC**（C5：卡即时消失，IPC 往返期间连点只发一次；invoke 失败只 warn，用户再点一次关闭即可重试）。
- **设置行与校验**：`GlobalSettings.closeBehavior?: 'ask' | 'tray' | 'quit'`（缺省 = `'ask'`；`settings/crud.ts` 存储原始值经 `resolveCloseBehavior` 收敛，`getGlobalSettings` 行分支显式透传该键——否则其它写者的读改写合并会抹掉它；C6：按设备 / 平台的设置**不随 hub 镜像同步**——不进 `hub/mirror-applier.ts` 的 `PREFS_KEYS`，有源码读取型锁）；`settings:updateGlobal` handler 对 `closeBehavior` 做枚举校验（非法抛「closeBehavior 只支持 ask / tray / quit」、零写入——信任边界在 IPC）；设置 → 外观新增「关闭窗口时」`Segmented` 行（`每次询问` / `缩回托盘` / `退出应用` + 一句说明；darwin 不渲染这一行也不拉取全局设置——macOS 关闭行为固定为隐藏；C9：平台读取严格直读 `ipc.system.getPlatform()`，缺 `system` 命名空间的既有测试桩补桩，产品代码不迁就测试写可选链）。
- **验收用环境变量**：`MOMO_CLOSE_DECISION_PLATFORM`（C1，**仅验收用**）——`close-behavior.ts` 的 `resolveCloseDecisionPlatform` 把它（`'win32' | 'linux' | 'darwin'`，非法 / 缺省回落真实平台）只作决策表的 `platform` 输入，`hideToTray` / `bringToFront` 的平台分支仍用真实平台；macOS 上关闭恒隐藏、询问卡永不出现，没有它整个关闭询问流程在交给 Windows 负责人之前零真机验证（设计 §5.11 第 14–16 条在 darwin 上恒不可达）。
- **整分支修复波（`b4e7a5d4`，终审与 Task 17 评审一次修完）**：产品行为只有三处微小变化——① **darwin 决策不再读设置**（此前 darwin 也调 `getBehavior`，`getGlobalSettings` 对坏 JSON 抛错会走「按关闭处理」把 mac 的窗口真关掉；决策仍经 `resolveCloseAction` 单点）；② **托盘焦点订阅纳入创建 try**（订阅抛错走既有失败清理，不再留下已建成 Tray 无人回收的半态）；③ **闪烁状态机的 `blinking` 置位挪到定时器建立之后**（此前端口抛错会留下 `blinking=true`、句柄为空的半态，之后的通知被当成「闪烁中」不再重试；现在抛错不置位、下一次通知可以重试——该次序暂无回归锁）。其余为测试锁（Windows 路径断言 `path.join`、关机闩「不 `preventDefault`」、`stopAll` 后预算挂起不发、`getTask` 回 null fail-open 三条、订阅抛错清理）、注释 / 文档订正与图标生成脚本的兜底超时 2 → 3 分钟（成功路径上界约 133 秒）。

### 防线

- 托盘状态机与控制器：`electron/tests/tray/tray-attention.test.ts` 8 条（注入调度器，不用 fake timers：无焦点 `notify` 每 600ms 在常态 / 高亮间交替、有焦点不闪不建定时器、`ack` 停止回常态、闪烁中再 `notify` 无副作用、`reset` 清定时器、间隔常量恰 600）——变异自证：删 `unseen = false` 复位恰 3 条红；`electron/tests/tray/tray-controller.test.ts` 11 条（`createTray` 抛错 → `available=false` 三方法 no-op 不抛、**`onMainWindowFocus` 订阅抛错同样走失败清理〔available=false、`tray.destroy()` 恰一次、warn 一条——整分支修复波补〕**、win32 / darwin 的菜单与点击差异〔darwin 不常驻菜单、`right-click` 才弹出〕、菜单退出回调恰一次、窗口有焦点不闪烁、主窗口已销毁或 `getMainWindow()` 为 null 按无焦点、应用级焦点事件 → ack、`destroy` 的焦点退订与定时器清理、destroy 后三方法不碰 tray）；`electron/tests/tray/tray-electron.test.ts`（正常路径以常态图创建、`new Tray` 抛错 → null 记 warn、菜单模板 darwin `role: quit`）；`electron/tests/tray/tray-icons.test.ts`（八个 PNG 存在 + PNG 签名 + 尺寸 1x 16 / @2x 32、RGBA 断言、空图 fail-fast 抛带路径的中文错误、darwin 两张 template 图 `setTemplateImage(true)`、dev / packaged 路径解析）。
- 六路监听口：`electron/tests/task/lifecycle-listeners.test.ts`（insert / failed 订阅与退订、监听器抛错时既有 sink 照常收到且 emit 不抛、测试清扫）、`electron/tests/agent/agent-op-confirm-listener.test.ts`（有可用窗口 → 监听器收到 payload、无可用窗口被立即拒绝 → 不通知、监听器抛错不改 `requestAgentOpConfirm` 的返回）、`electron/tests/sandbox/open-external-listener.test.ts`（弹卡后通知 `{ requestId, sessionId, workspaceId }`、已允许 / 无可用窗口不通知、监听器抛错不影响申请登记）、`electron/tests/browser/browser-notice-listener.test.ts`（任意 kind 都到监听器且 `webContents.send` 照常、退订）、`electron/tests/agent/session-quiet.test.ts` 13 条照设计 §5.2.2 的表逐行（单 agent 收尾 / 周期 natural 闭合 / 硬超时闭合后的收尾回合 → 恰一次 `done`；在途链 / 回执叫起 / 首次收尾提醒 / 非 leader / `stopAll` 用户停止〔含强制收尾与预算耗尽挂起两条——后者整分支修复波补〕→ 不发；出错 → `forced`；预算耗尽 → `budget_exhausted`；监听器抛错周期照常闭合；`__resetIdleEdgeStateForTest` 清空）。
- 信号汇总与关闭协议：`electron/tests/tray/tray-signals.test.ts` 10 条六路端到端（事件 → `notify`，带来源过滤〔`answered` / `expired` 不通知、dispatch 来源不通知、浏览器 `crash-reloaded` 不通知〕，断开后六路都不再通知；任务行不存在〔`getTask` 回 null〕→ 仍通知、`sessionId: null` 三条——R-12 fail-open，整分支修复波补）；`electron/tests/close-behavior.test.ts` 18 条（决策表六行逐行、darwin 关闭不弹询问、**darwin 决策不读设置〔`getBehavior` 抛错仍恒 hide——整分支修复波补，变异自证：恢复无条件调用即红〕**、`getBehavior` 抛错 → 不 `preventDefault` 放行、`ask` + 最小化 → `bringToFront` 序列后发询问、behavior=`quit` 直接退出、待答复期间重复关闭发新 `requestId`、resolve 三种 action 的副作用与 `remember` 落库〔cancel 不落库〕、`requestId` 过期 / win 为空零副作用、渲染层崩溃 / webContents 已毁降级 hide、`markAppQuitting` 后放行即使有待答复项、未 install 放行、`resolveCloseDecisionPlatform` 合法值 / 非法回落 / 决策与显隐平台分离）——变异自证：决策抛错先 `preventDefault`（R-14，修复提交 `28d6a406`）恰锁住该分支。
- 设置与镜像：`electron/tests/settings/close-behavior-setting.test.ts`（`settings:updateGlobal` 枚举校验非法零写入、写后回读、「缺省读出 `undefined` 且读操作不产生任何写」、R-10 的 `PREFS_KEYS` 源码读取型锁——closeBehavior 不进 hub 镜像同步清单）。
- IPC 契约：`electron/tests/window-close-protocol.test.ts`（`parseCloseAnswer` 形状校验）+ `electron/tests/ipc/window-close-prompt-contract.test.ts`（preload ↔ `types.d.ts` 镜像契约）。
- 渲染层（贴源）：`ClosePromptCard.test.tsx` 5 条（`requestId` 为 null 不渲染、收到推送渲染 alertdialog 且挂载即聚焦、两按钮各回传正确载荷、勾选进 `remember`、Esc / 点遮罩 = cancel、**类名契约：遮罩引用 `OVERLAY_CLASS`、卡壳 `z-50` 与 B.1 定值**——jsdom 量不了布局只锁类名，`z-50` 漏了这条红）；`ClosePromptHost.test.tsx` 3 条（单独渲染宿主不经 `App` 即可收到推送、定位层 `data-testid="close-prompt-host"` 且页面不存在 `center-prompt-layer`、卸载后退订）；`close-prompt.store.test.ts` 3 条（`receive` 覆盖旧号、resolveClose 拒绝仍清态、**IPC 往返期间连点只发一次**——锁住 C5 的「先清态再发 IPC」）；`AppearanceSettings.test.tsx`（win32 渲染「关闭窗口时」三选项读写、挂载拉取未落地前的乐观更新不被盖回、darwin 不渲染该行也不拉取 `getGlobal`）。
- 装配与恢复路径：`electron/tests/window-close-wiring.test.ts` 3 条（`query-session-end` 置位退出放行闩；**关机闩 `query-session-end` 与 `session-end` 各挂一个、依次触发各置位一次**——陷阱「关机事件挂 app」与附录 C2 的行为锁；close 先 `saveWindowState` 再拦截）；`electron/tests/window-visibility.test.ts` 2 条（`hideToTray` darwin 只 hide、win32 / linux 为 hide → `setSkipTaskbar(true)`；`bringToFront` 最小化 restore → show → `setSkipTaskbar(false)` → focus、darwin 不碰任务栏）；`electron/tests/single-instance.test.ts` 的「托盘装配与退出销毁（Task 11）」四条（boot：托盘先于主窗口创建、close-behavior 拿到托盘可用性闸、信号接 notify；`before-quit` 首行 `markAppQuitting` 置位恰一次；`stop-tray` 首项托盘 destroy 恰一次、信号断开恰一次；`createSystemTray` → null 时 boot 照常走完、before-quit 零抛错）+ 既有恢复路径（second-instance 对隐藏窗口 restore / show / focus——不再要求可见、无窗口安静返回、activate 已有窗口〔含隐藏〕→ show + focus 不重建、boot 未完成重建不抛错、退出序列进行中到达 second-instance → 忽略、超预算走 exitNow）。

### 门禁与验收

- **最终门禁（2026-12-29 在 `b4e7a5d4` 上取数——含整分支修复波〔A1 Windows 路径断言、B1 darwin 不读设置、关机闩与安静边沿补锁、注释订正〕；Node 24.14.1；两个 workspace 依次各跑一遍）**：build / typecheck / lint 退 0；改动 / 新增的 electron 测试文件手工 eslint 0 problems（17 个）；导入环锁 + runtime 子进程隔离锁 3 文件 / 28 用例全过；环节扫描十个新模块逐个 `--watch` 全部 `not in any cycle`、退出 0（导入环仍是 4 个既有环，38 / 8 / 3 / 2）；electron **879 文件 / 11108 用例**〔876 文件 / 11084 用例通过，3 文件 / 24 用例跳过（20 条平台条件 + `session-wire-sync` 在当前 pin 下 4 条），零失败；较基线（863 / 11005）多 16 文件 / 103 用例，较上一遍（`59ff395a`：879 / 11102）多 6 用例——修复波新增的 B1 / B3 / B5 各 1 条 + B7 三条〕；renderer **341 文件 / 5789 用例全绿**〔较基线（338 / 5774）多 3 文件 / 15 用例；修复波不涉及 renderer，与上一遍一致〕；孤儿 vitest worker 0；真实库 `immutable` 只读核对 2 个工作空间、夹具名 0。
- **合并门禁（2026-12-29；控制者取数）**：先把 `main@55b1a677`〔alpha.110 打包：`momo-hub-protocol` pin 升至 v0.7.8、协议 1.15.0〕并入分支——合并提交 `61bc264d`（`CHANGELOG.md` 冲突按两侧保留：系统托盘节在上、alpha.110 节在下；`electron/package.json` 自动合并），`npx pnpm@9.0.0 install` 后在 **`bac672bb`** 上取数（Node 24.14.1；两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；相对 main 改动 / 新增的 18 个 electron 测试文件手工 eslint 0；导入环锁 + 隔离锁 3 文件 / 28 用例；环节扫描十个新模块均不在任何环；electron **879 文件 / 11108 用例零失败**〔876 文件 / 11088 用例通过，3 文件 / 20 用例为平台条件跳过——pin 升到 1.15 后 `session-wire-sync.test.ts` 的 4 条由跳过变实跑并通过（15 条全过）〕；renderer **341 文件 / 5789 用例全绿**；孤儿 worker 0；真实库只读核对 2 个工作空间。**第一遍（`61bc264d`）红在 `tests/hub/protocol-pin.test.ts` 两条——main 既有**：alpha.110 的打包提交 `55b1a677` 把 pin 升到 v0.7.8 却没同步这把版本锁（仍断言实装 0.7.7 与 `PROTOCOL_VERSION = 1.14.0`；该文件与 `origin/main` 上的版本逐字节相同、本分支对它零提交），`origin/main` 自己的 electron 套件即为此红；随本分支以独立提交 `bac672bb test(hub): pin 锁跟上 alpha.110——v0.7.8 / 协议 1.15.0` 对齐（只改 describe 标题、两条断言、文件头补一条 bump 记录），第二遍全绿。另记：三处 hub 测试里「当前 pin = 1.14.0」的过期注释（`remote-session-loopback.test.ts:457/:512`、`remote-session-engine-wiring.test.ts:54`、`session-wire-sync.test.ts:8`）原样保留，归升 pin 的一方。随后三处版本号升至 **`2.1.0-alpha.111`**（`84363a66`，在另一会话合入本地 `main` 的远端会话时钟偏移校正 `941e705d` 之后）；门禁在该提交上复跑（2026-12-30 08:22–08:32，控制者取数；机器负载均值 30+——另一会话在并行跑）：build / typecheck / lint 退 0、25 个 electron 测试文件手工 eslint 0、锁 3 文件 / 28 用例、环节扫描十个新模块均不在任何环；electron **879 文件 / 11133 用例零失败**〔876 文件 / 11113 用例通过，3 文件 / 20 用例平台条件跳过——首遍 1 条已知计时偶红 `runtime-loop-guard-bg-read`「带等待的读取连续 4 次不触发循环检测」，单跑 3/3 全过、全量复跑全绿；较上一遍多 25 用例来自时钟偏移校正〕；renderer **341 文件 / 5790 用例全绿**；孤儿 worker 0；真实库只读核对 2 个工作空间。
- **隔离真机验收（2026-12-29，`momo-acceptance`，隔离实例 + mock 模型 + 构建产物直启；首轮报告 `.omo/qa-reports/2026-12-29-system-tray/report.md`、定点复验 `.omo/qa-reports/2026-12-29-system-tray-recheck/report.md`，均 gitignored）**：首轮 24 个测试点 **pass 10 / fail 2 / blocked 2 / n-a 10**——fail 均为 **D1**（P2，实现偏离 spec：darwin 唤回窗口不激活应用），已修 `59ff395a`（`bringToFrontActivated`），复验 RC1 / RC2 / RC4 pass（唤回后 onscreen=1 且 frontmost=Electron，frontmost 应用名 + `CFBundleIdentifier` 双口径）；**D2**（首轮 14:19 起 `win.hide()` / `minimize()` 失去外部效果）在干净 profile 复验 6 轮（含启动后约 15 分 41 秒）+ 跨一次进程重启 8 次缩回 0 失效、零告警 → 判「干净环境未复现、疑似首轮环境因素、未定性」（两个 profile 保留）；blocked 两点为托盘侧（闪烁视觉 / 右键退出）——验收终端无屏幕录制 / 辅助功能权限，托盘图标 / 闪烁 / 右键菜单 / 左键恢复需负责人在授权环境真机目视。**通过面**：关闭链全过（向导内弹卡可应答 / 取消零写入 / 缩回托盘 / 退出应用 / 「记住 + 退出应用 → `closeBehavior:"quit"` 落库、quit 设置下再关直接退出」补做）；卡壳层叠 `elementFromPoint` = 按钮、开着 `ui/Dialog` 时关闭卡被盖住（= 附录 C5 已知限制逐字吻合）；六路信号的事件侧在真机全部触发；darwin 回归（无环境变量）不弹卡（复验 RC4 验的是不弹卡 + 隐藏 + 唤回激活；「退出路径零拦截」的证据是首轮 T21 的 quit Apple 事件）。验收范围 = 设计 §5.11 第 14–21 条 + 追加两条观察项（`elementFromPoint` 层叠、Dialog 次序）。

### 已知限制与待负责人

- **关机闩不可逆（C2）**：`markAppQuitting()` 只置位不撤销——Windows 关机被用户取消后，本次会话剩余时间里关闭拦截退化为「关闭 = 真关闭」；Electron 在 WM_ENDSESSION 之后是否再经 `close` 事件没有把握，Windows 实机复验归负责人。
- **Esc 次序（C5）**：关闭卡与经 `createPortal(…, document.body)` 挂 body 末尾的 `ui/Dialog` 同层——开着 `Dialog` 时触发关闭询问（Alt+F4），关闭卡在弹窗后面、Esc 先关下层弹窗；观察项已做（首轮 T23 pass：关闭卡压在开着的 `ui/Dialog` 之上，与附录 C5 已知限制逐字吻合）。
- **内嵌浏览器在窗口隐藏期间受后台节流**（rAF 停、定时器变慢，挂在窗口上的浏览器视图一起隐藏）——与今天的窗口最小化同款，仓库里没有任何地方关 `backgroundThrottling`；验收第 19 条已做：失焦态下导航 + 截图无可见异常（最小化对照因 D2 的 hide 失效异常不可用）——是否关节流仍留负责人定（设计 §6）。
- **D2（`win.hide()` 首轮中途失效）未定性**：首轮 14:19 起失效、干净 profile 复验 6 轮 + 跨重启 8 次缩回 0 失效、零告警 → 「干净环境未复现、疑似首轮环境因素、未定性」；严重级 P2 暂定（若归因产品则 P1）；两个 profile 保留（首轮 / 复验 RUN_DIR）——负责人在首轮环境（或注销重登 / 重启机器）对首轮 profile 复跑一次「关闭 → 缩回托盘」收口归因，若复现按 `momo-debug-rules` 立项。
- **SIGTERM 触发的退出在 macOS 上不收口（main 既有，另行立项候选）**：控制者亲测——分支构建 `59ff395a` 两种变体与主检出 main 的现有构建（`b0b05f02`）SIGTERM 后均停在「RouterService 已销毁」不退（SIGKILL 兜底）；主线程空闲在事件循环、非同步卡死；⌘Q / 退出卡 / Apple 事件的 `app.quit()` 路径正常。首轮修前构建的 SIGTERM（14:25）7 秒内退出、主检出构建 20 秒不退——不一致处未完全定性。与本分支无关、本分支不修。
- **托盘视觉与交互待权限真机目视**：验收终端进程无屏幕录制 / 辅助功能权限——托盘图标是否显示、闪烁视觉、右键菜单、左键恢复在 macOS 验收上零正面证据（首轮 T17-闪烁 / T20、复验 RC5 均 blocked）；需负责人在授权环境（或盯屏）真机目视。
- **验收装置限制（frontmost 布尔查询歧义）**：System Events 里有两个同名 `Electron` 进程时 `get frontmost of application process "Electron"` 恒匹配 Helper 返回 false——后续验收判「应用是否前台」应改用 frontmost 应用名 / `CFBundleIdentifier` 双口径（首轮以该布尔查询为依据的 D1 修前证据因此降级为代码读证 + 行为观察）。
- **Windows / Linux 实机未验**：关机 / 注销不被拦截（`query-session-end` / `session-end` 真实触发序）、任务栏按钮消失与恢复、高 DPI 图标、关闭询问卡全流程（macOS 验收用了 `MOMO_CLOSE_DECISION_PLATFORM=win32` 覆盖）；托盘能否显示取决于桌面环境的 app indicator 支持（Linux / GNOME 默认没有）。macOS 侧的原生托盘（图标 / 闪烁 / 菜单）无法经 CDP 驱动——见上「托盘视觉与交互待权限真机目视」。
- 「一轮做完了」按会话计、不区分会话类型——后台定时 / 循环任务每轮做完都会闪，负责人已知并接受，后续可按会话类型排除；退出（托盘菜单 / 关闭卡选「退出应用」）会停掉所有在跑的 agent，不另加确认——与今天的退出一致；`second-instance` 与 `activate` 的行为有意变更（原来不可见窗口不抢焦点 → 现在隐藏的主窗口会被带到前台）。
- **Dock 点击（`activate` 路径）真机未验**：验收终端 AX 权限不可得（首轮 T21 亦 blocked）；与 `second-instance` 共用 `bringToFrontActivated`，单测有 darwin 两条锁（`single-instance.test.ts` activate 组）——需负责人真机点一次 Dock 图标目视。
- **Windows 关机时退出序列是否在系统窗口内走完**：既有 `before-quit` 处理器恒 `preventDefault` 并跑最长 15 秒预算的退出序列，若 Electron 把 WM_ENDSESSION 路由进 `before-quit` 可能被系统判为阻止关机——main 既有，只能 Windows 实机看 main.log（与上面「关机闩不可逆」同一次实机复验一起看）。
- **`second-instance` / 托盘左键唤回是否真抢到前台**：受 Windows `SetForegroundWindow` 限制（后台进程不得强行抢焦点），macOS 验收的 `app.focus({ steal: true })` 语义在 Windows 上不保证等价——非回归，待 Windows 实机观察（不符时表现是「窗口带到前台但任务栏图标只闪烁」）。
- **打包态**：托盘图标资源进包已核（2026-12-29 `package-mac.mjs --no-build`——`Contents/Resources/tray/` 八个文件齐全，与 `fonts` / `skills` 并列；`extraResources` → `<resourcesPath>/tray` 成立）；**打包态下托盘实际显示未验**（没有启动过打包产物）。同一次出包的门禁 **G4 失败**：包内 `app.asar` 缺 `@node-rs/jieba-darwin-arm64`（`@node-rs/jieba` 的可选原生绑定——记忆分词模块，与本分支无关；原生模块预检在源码树加载 jieba 成功、只是 asar 里没带可选依赖；两检出的 pnpm 布局与 store 内容相同，主检出 12-12 的旧 asar 含该绑定），G1–G3 过、G5 未到达——**待负责人**：CI `build.yml` 用同一脚本，发版前核 G4。

## [未发布] — 打包 alpha.110：momo-hub-protocol pin 升至 v0.7.8（协议 1.15.0）

`2.1.0-alpha.110`。2026-12-29 发布 hub 0.7.8（tag `v0.7.8`，版本号 0.7.7 → 0.7.8，协议 1.15.0：`session.send / stop / events` 定向透传 + WS 信封上限 1 → 4 MiB）；本版把 `electron/package.json` 的 `momo-hub-protocol` pin 从 `#v0.7.7`（1.14.0）升到 `#v0.7.8`（1.15.0），并重新 `pnpm install`。此前 alpha.109 代码里已合入远端会话 hub 1.15 配套，但 pin 未升前节点在 hello 里报 1.14.0、引擎按自身版本不发 `session.*`（远端会话只能看旧里程碑行、不能直发）；升 pin 后该通道打开——可直发 / 停止，远端会话渲染走本地输入框与消息列表。其它功能与 alpha.109 相同（账本见下节：远端会话 hub 1.15、步 1、沙箱权限模型 Phase 1、流式事件增量聚合与快照、沙箱自启动清单扩充）。新增迁移仅 100（`session_remote_parity`，alpha.109 已带）。依赖变更仅 pin 与 lockfile 中该包的解析地址，其它依赖不变。

## [未发布] — 远端会话 hub 1.15 配套（alpha.109 打包；2026-12-27 / 28）

依据 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md` 与 `docs/plans/2026-12-27-remote-session-hub-1.15.md`（studio 分支 `feat/remote-session-hub-1.15`；hub 侧的改动已快进合入 momo-hub 仓的 main（`cffcf06`，2026-12-29 推送），协议 1.15.0，未发版（无 tag、版本号仍 0.7.7））。

### 改动

- **子节点事件页按序列化字节做四层预算**（`hub/session-page-budget.ts`，叶子）：单条事件 > 2 MiB 线上换占位载荷、消息头正文 > 512 KiB 截断并带 `bodyTruncated`、整页 > 2.5 MiB 从尾部丢事件、成员清单 > 64 截断——按构造任何一页 < 3 MiB（以成员名等短字符串为前提；hub 的 WS 上限提到 4 MiB）。游标三条规则：没丢事件取原始最大序号；丢了尾部事件取最后返回事件的原始序号；线上事件为空取原始最大序号。
- **子节点核对请求方**：hub 转发时把发起方写进载荷（`fromNodeId`），子节点核对它等于登记的 owner，不等回 `not_found`（同码不泄露）；不匹配经 `onRequesterMismatch` 留一条不带正文的 warn。
- **平行草稿接管执行时登记远端会话所有者**，并给「先落库、还没有事件」的 owner / system 直落行补 `direct_body`（`adoptDraftExecution`；叶子 `storage/messages/direct-body-backfill.ts`，启动回填改调同一叶子）——步 1 的缺陷：此前只有重启回填才补，peer 组草稿的远端会话在真机上一打开就被标 `gone` 且不可恢复，主节点副本还缺任务书行。
- **引擎的请求超时按方法抬高**：`session.events` 90 秒、`session.send / stop` 75 秒（= 协议里的 hub 转发超时 30 / 15 秒 + 60 秒余量，按协议常量推导不写死数字）；此前是 10 秒缺省，慢链路上大页永远追不平。
- **协议镜像对齐 1.15**：六个常量（四个线上上限 + 两个转发超时）、请求类型的 `fromNodeId?`、消息头的 `bodyTruncated?`；协议包同步锁 `tests/hub/session-wire-sync.test.ts`（pin ≥ 1.15 且缺导出即红，升 pin 后自动生效）。
- **真机验收查出的主节点定位链缺陷（步 1 已合入 main 的缺陷，双节点真机验收首次暴露）**：进度拍定位传委派 id 而端口按本地任务 id 查（真机上恒 null）→ 端口认得两种 id；任务先结束再打开不定位、发言无自愈 → 打开与发送即定位；标题兜底跨任务错绑 → 只在不知道委派 id 且恰一候选时成立；被拒不退避 → 停轮询 + 10 秒最小间隔，hub 的 `group.changed` 接到引擎；旧 pin 下每 500ms 发被拒请求 → `session.*` 发出前按自身协议版本预检；hub 状态载荷带 `clientProtoVer`、渲染层能力判定认得自身版本——自身过旧时直发禁用，**外派未结束任务仍可经 `task.steer` 发补充指令**（占位如实说明），送不到才提示「当前 Momo Studio 版本过旧，暂不支持远端会话，请升级应用」（终审修复波 A25：pin 窗口里不丢现行 main 已有的降级能力）。
- **本机渲染层出口不再推 `direct_body`**（`projectEventsForWire` 批级剔除，`MessageBubble` 对 owner / system 行加防御）——步 1 的回归：子节点本机看执行会话，任务书 / 发起方插话是空气泡 + 永远「处理中」。同根收口：会话导出的 `endedAt` 不看 `direct_body`（用户行不再多出「（跨 0 秒）」后缀）、`read_task_progress` 不把它倒给 agent。

- **把 `main@4dedc0e4` 并入分支**（沙箱权限模型 Phase 1 alpha.108 + 流式事件第五批）：`im/events-pruning` 两处冲突按两边保留解决，并把「投影后为空省略 key」补到 main 第五批新增的 `buildWireEventsAndSnapshots` 两个出口——合并后 `session:getMessages` / `loadOlder` 实际走的是这个新函数，不补的话带 `direct_body` 的直落行会以「零事件的流」回到渲染层（语义冲突，git 不报；新用例的变异证据：两个出口还原成 main 的写法 → `expected [] to be undefined`）。
- **整分支终审修复波**：「对端清单里没有匹配的会话」改按会话去重的 `info`（此前 `debug`，生产日志里不出现）；`onGroupChanged` 只处理该组的绑定；换对端会话时清 `rejectedAt`；登记所有者经 `registerRemoteOwnerSafely`（抛错只 warn，不再能打断委派流）；自身过旧时不露停止按钮；一批源码读取型锁与用例补齐（单行投影的生产调用点恰 1 处、`session:getMessageEvents` 对直落行、版本门槛常量同值、页预算 `break` 分支、`MessageBubble` system 半边、叶子纪律锁不留空白的导入形态）。

### 防线

- 页预算：`tests/hub/session-page-budget.test.ts`（代理对截断、恰好 2.5 MiB、只剩一条不丢且 < 3 MiB；14 个单点变异全杀）+ 应答器接线用例（按主节点真实拉法循环到 `hasMore` 假、游标每页前进）。
- 请求方核对：三个方法 × 三种情形同码同文、fail-closed、回环负例（填错的 `fromNodeId` → 游标不推进、`gone`）。
- 草稿接管：接管拍后恰登记一次且补出任务书的 `direct_body`、再次登记不多补一条；`m2-integration` 在真端口 + 真库上断言登记落表。
- 超时与定位：假计时器下 hub 转发超时内返回的页不算超时、到 90 秒才按超时收尾；`tests/hub/remote-session-engine-ports.test.ts` 把「本地 id ≠ 委派 id」写成断言（进程内测试两边同一个 id 测不出的那条）；被拒 10 秒内的 5 拍进度只发 1 次请求；组变更后清退避重挂（真实装配用例）。
- 渲染层出口：主进程 4 条（含真挂钩 → 真缓冲 → 投影 → 假窗口整链）+ 渲染层 owner / system 各一条防御锁；历史四个出口（含 `buildWireEventsAndSnapshots`）经 `putWireEvents` 的「生产端聚合快照出口」用例。
- 自身过旧的降级：store 10 条（可 steer → `task.steer` 一次、`session.send` 零次、组清单零次往返；不可 steer / 对端离线 / hub < 1.12 / 带引用 → 人话拒绝）、`MentionInput` 8 条、停止按钮 2 条，另 `remote-session.test.ts` 的判定单测与「store 与 MentionInput 都经 `remoteSteerCapable`」的源码锁（变异：store 回到无条件抛 → 4 红；`steerPossible` 加回自身门槛 → 3 红）。

### 验证

- 双节点真机验收（`momo-acceptance`；本地 hub〔分支构建〕+ 两个隔离 studio 实例 + mock 模型 + 协议包编译产物临时换入，三轮；第四轮见下方 Task 15）：首轮 13 点 pass 11 / fail 2（hub 本稿范围逐项成立；两条 fail 是步 1 主节点定位链在真实拓扑下走不通，共 7 条缺陷 3 P1 / 1 P2 / 3 P3）→ 修复后复验 pass 6 / fail 1（D1 / D2 / D3 判收，新查 D8 与两条残留）→ 再修复后三点复验 **pass 5 / fail 0、残留 0**（D6 那一点验的是 A24 的禁用形态；终审修复波按 A25 改为保留 steer 降级后以单测为准）。报告 `.omo/qa-reports/2026-12-27-remote-session-hub-1.15/`（`report.md` + `report-recheck.md`；gitignored）。验收口径：隔离 profile 未做真实镜像——建任务弹窗的「执行位置」被镜像前置守门挡住，lf 委派与平行草稿经弹窗提交的同一 IPC 落点提交、B「安排」草稿经指派框「确定」的同一串 IPC；接入 hub / 建组首轮走界面、后两轮走 IPC；「先镜像再从弹窗外派」这条界面路径未验。
- 整分支终审（2026-12-28，把 `main@4dedc0e4` 并入分支后按领域切五路）：四路代码终审都是「可以合并」——**0 Critical / 3 Important / 36 Minor**（四路代码终审合计 0 / 2 / 36——hub 仓 0 / 0 / 7、A1 主节点引擎 0 / 1 / 8、A2 子节点侧 0 / 0 / 10、B 渲染层与出口 0 / 1 / 11；另 1 条 Important 是并入 main 时发现的语义冲突 A26）；三条 Important：pin 窗口里 steer 降级消失（A25——hub 0.7.8 发版与 pin 升级都待负责人，窗口期里用户没有可升的版本，一刀切禁用是相对现行 main 的能力回退）、「对端清单里没有匹配的会话」记 `debug`、生产日志里不出现（改按会话去重的 `info`）、合并 main 时 git 不报的语义冲突（A26）。修复波一个实现者一次做完：studio `c4a3ea00..8dfde417`（18 个提交）+ hub `a44a3ed..0352f23`（2 个只动测试的提交）；范围内复审：全部已修、无新的 Critical / Important 问题（S1–S19、H1–H2 逐条到位，H3 无需改动；残留一条过期注释与一条版式 nit 由控制者订正 `976b0ca8`，只动注释）；S1 的界面证据（Task 15，`momo-acceptance`；隔离实例 + mock 模型 + 修复后构建 `8dfde417` 直启，2026-12-28）：pass 7 / fail 1 / blocked 0 / n-a 0——任务书的五个点位全过：15.1 pin 窗口里外派未结束任务的远端会话输入框可写、占位逐字 = `REMOTE_SESSION_OWN_TOO_OLD_STEER_HINT`（`composer-remote-ownoldsteer`）、无停止按钮，发送经 `task.steer` 送达、A 零 `session.*`（明暗各一张截图）；15.2 非外派 / 任务已终态的会话禁用并占位自身话术；15.3 可 steer 但对端离线 → 禁用；15.4 1.15 直发冒烟（占位恢复正常、发言得到回复）；15.5 两条回归冒烟（「B 先跑完再打开」「退组期间任务跑完再入组自动恢复」）。加测子点查出 **D9（P2）**：发起方验收之后远端会话的输入框仍是「可 steer」形态（会话摘要不随任务终态重拉——10 秒后、切走再切回都不变），发言被 hub 以 conflict 拒绝「任务当前状态为 done，不可补充指令」——现行 main 在 hub 过旧时的 steer 降级同形（A24 的一刀切禁用只是盖住了它）、升到 1.15 后不可见；记 §9 已知限制与另立项候选。证据 `evidence-recheck-15/`（239 个文件、22 张截图）。
- 门禁（2026-12-28 在合并结果 `c4a3ea00` 上取数——先把 `main@4dedc0e4` 并入分支〔沙箱权限模型 Phase 1 alpha.108 + 流式事件第五批〕，`im/events-pruning` 两处冲突按两边保留解决，并把 D3 的「投影后为空省略 key」补到 main 新增的 `buildWireEventsAndSnapshots` 两个出口〔语义冲突，git 不报；新用例变异证据：两个出口还原成 main 的写法 → `expected [] to be undefined`〕；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 863 文件 / 10989 用例〔860 文件 / 10965 用例通过，3 文件 / 24 用例跳过（20 条平台条件 + `session-wire-sync` 在当前 pin 下 4 条）；零失败〕；renderer 338 文件 / 5757 用例全绿；导入环 `38 / 8 / 3 / 2`；分支相对 main 改动的 20 个 electron 测试文件手工 eslint 0；真实库只读核对前后一致、无孤儿 worker。合并前基线（`d5cd114f`，未并入 main）：electron 850 文件 / 10775 用例〔847 文件 / 10751 用例通过，零失败〕、renderer 338 文件 / 5700 用例全绿。**终审修复波之后的最终门禁（2026-12-28 在 `8dfde417` 上取数——已把 `main@4dedc0e4` 并入分支、含整分支终审修复波；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 863 文件 / 11005 用例〔860 文件 / 10981 用例通过，3 文件 / 24 用例跳过（20 条平台条件 + `session-wire-sync` 在当前 pin 下 4 条）；零失败〕；renderer 338 文件 / 5774 用例全绿；导入环 `38 / 8 / 3 / 2`；分支相对 main 49 文件 / +6944 −327；分支改动的 21 个 electron 测试文件手工 eslint 0 problems；真实库只读核对前后一致、无孤儿 worker；其后只有文档提交**

### 已知限制与待负责人

- **hub 已合入 main 但未发版、studio 未升 pin**：hub main 已是协议 1.15.0（`cffcf06`），但没有 `v0.7.8` 的版本号提交与 tag；studio 节点在 hello 里报 1.14.0，引擎按自身版本不发 `session.*`——远端会话只能看旧里程碑行、不能直发；外派未结束任务仍可经 `task.steer` 发补充指令（与现行 main 持平）。**合并进 main 不等于发版——pin 升级前从 main 打的 alpha 包就是这个形态**；hub 0.7.8 的发版与 pin 升级最好同批落地，由负责人安排。
- **打包 `2.1.0-alpha.109`、快进合入 main（2026-12-29）**：合并门禁在打包树上取数（`39ff91db` + 三处版本号，2026-12-29；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 863 文件 / 11005 用例〔860 文件 / 10981 用例通过，3 文件 / 24 用例跳过；零失败〕；renderer 338 文件 / 5774 用例全绿；导入环 `38 / 8 / 3 / 2`；真实库只读核对前后一致、无孤儿 worker——与最终门禁逐项相同。
- **hub 的 WS 上限 1 → 4 MiB 是安全参数变化**（hub 仓 CHANGELOG 0.7.8 已点名），请负责人知悉。
- 「studio 请求超时恒高于 hub 转发超时」只对协议缺省值成立；余量 60 秒盖不到更慢的链路（studio 先超时——不推进游标、下轮重试，安全）。
- `view.sessions` 只取首页 50 条、`tasks.delegation_id` 无索引、对端离线 + 主节点重启后胶囊显示短 id（D7）、被拒即停后界面无提示、`bodyTruncated` 在主节点不显示、send / stop 的 75 秒对半开连接等待变长、外派任务转终态后 pin 窗口里的远端会话输入框要到会话列表重拉才切回禁用（其间发言被 hub 以 conflict 拒绝并显示人话——Task 15 的 D9，现行 main 同形）——见设计 §9。
- hub 现在会按请求产出并缓存多 MiB 的出向帧，在途转发没有数量上限 / 背压；hub 仓的 `tests/` 不在 typecheck / lint 覆盖面内（既有测试 30 条类型错误）——请负责人知悉，另立项候选见设计 §9；Windows 实机与真实模型未验（四轮验收都是 macOS + mock 模型）。
- 步 2 / 步 3 的 hub 方法等它们在 studio 侧实现时再加；`session.open` 的授权锚未定。

## [未发布] — 远端会话 · 步 1「看与说」（alpha.107 打包；2026-12-27）

依据 `docs/specs/2026-12-25-remote-session-parity-design.md`（附录 B 实施期换道「数据通道从帧改为原始事件复制」、附录 B5 执行期裁定 82 条）与 `docs/plans/2026-12-25-remote-session-parity-step1.md`（分支 `feat/remote-session-parity`，快进合入 main）。

### 改动

- 主节点上委派任务的执行会话从只读面板（`RemoteSessionPanel` + `RemoteSteerComposer`）变成本地同款：`MessageList` + 悬浮输入框，任务结束后能在同一个会话里接着聊；旧面板 8 个文件删除。
- 子节点是正本：新增 `session.send / stop / events` 三个应答器（hub 1.15 才转发；hub 或对端 < 1.15 时远端会话只读），出口清洗单点 `sanitizeEventForWire`——思考内容不出子节点、`steer.context` 与派发嵌套标记剥掉、载荷带 `mirror: true`，应答带 `pageMaxSeq`。
- 主节点按事件序号（子节点 `message_events.rowid`）把原始事件复制成本地消息行：复制器 `hub/remote-session-replicator.ts`（按行 id 幂等、`status` 只朝终态走、首次同步用对端真实时间）与引擎 `hub/remote-session-engine.ts`（定位、拉取同步〔被看着时每 500ms〕、发送、停止）；迁移 100（`session_remote_bindings` / `session_remote_owners`）；直落行事件化（owner / system 行追加 `direct_body`）。
- 渲染层远端模式：判定单源 `lib/remote-session.ts`、hub 状态 hook `lib/use-remote-session-hub.ts`（本地读先到先应用，首帧不误显离线）、成员浮层只读、名字解析、思考占位、镜像事件不触发断网检测。
- 实施期换道：原设计的「帧」通道是给只读查看器的显示投影，当复制日志用每修一刀冒出下一处；改为原始事件复制（设计附录 B）。帧页按序号开窗的修复保留给既有「查看节点工作空间」查看器。
- 整分支终审修复波：子节点 `session.events` 读查询改有界写法（稳态 5.9ms → 0.17ms〔20 万事件的会话〕；不采纳评审建议的 `CROSS JOIN`——被看着的会话闲置时成本随时间只增不减）、页字节上限按 UTF-8 字节；渲染层 `receiveMessage` 对新行按 `(createdAt, rowId)` 就位（首同步超 3 秒时更早的镜像行不再被追加到最近 50 行之后）；远端 `session:send` 在本机校验正文（两端共用校验单点）；hub 快照随对端切换重置。

### 防线

- 复制通道：按行 id 幂等、游标只在整页落库后推进、应答不成形不推进（引擎与复制器单测 + 回环集成测试 `electron/tests/hub/remote-session-loopback.test.ts`——子节点真库 + 主节点内存仓库）。
- 出口清洗：`session.events` 应答里思考事件载荷恰为 `{ mirror: true, remoteSeq }`（单测 + 回环精确相等）。
- 读查询：结果集与改前查询逐行等价（参照查询留在等价锁里）+ `EXPLAIN QUERY PLAN` 计划锁（`electron/tests/hub/session-server-ports.test.ts`）。
- 导入环门禁机械化：`electron/tests/scripts/import-cycle-lock.test.ts`——环成员与环内有向边只减不增、环数 ≤ 4（源码口径四个环 38 / 8 / 3 / 2）。
- 事件类型并集两端同步锁 `electron/tests/storage/messages/event-type-sync.test.ts`；归属审计锁覆盖迁移 100 的两张新表；开机清扫跳过 `source='hub'` 的行（变异自证）。

### 验证

- 合并门禁（2026-12-27 在 alpha.107 打包提交上取数——快进合并、树与分支顶端相同，先重建 dist，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 845 文件 / 10633 用例〔842 文件 / 10613 用例通过，3 文件 / 20 用例为平台条件跳过；零失败〕、renderer 338 文件 / 5677 用例全绿；导入环 38 / 8 / 3 / 2；真实库只读核对前后一致、无孤儿 worker。
- 整分支终审（With fixes → 一波修复 → 范围内复审全部已修、无新的 Critical / Important）；消费面矩阵 `.omo/feature-matrices/2026-12-25-remote-session-parity.md`（W5 已回填自动化证据，真机列待验；gitignored）。

### 已知限制与待负责人

- **hub 1.15 尚未发布**：hub 不透传 `session.*`，远端会话在真机上恒只读；真机验收（隔离实例界面、长会话首同步超 3 秒后的时间线顺序、被看着的大会话期间子节点主进程 CPU、对端离线时的头部胶囊节点名、Windows 实机）待 hub 1.15 之后做〔2026-12-28 加注：hub 1.15 的本地分支已实施并做过四轮双节点真机验收，见 `docs/specs/2026-12-27-remote-session-hub-1.15-design.md`；发版与 pin 升级仍待负责人；Windows 实机仍未验〕。
- 子节点读查询：追平阶段的每页与「单条巨型消息在流式时」仍是 O(本会话事件数)（一次性 / 与改前同级）；依赖「同一消息内 seq 与 rowid 同向」（三处写者都经 `nextSeqForMessage` 追加）。
- 步 2（请求转发）与步 3（直接新建）尚未开始；帧聚合器 `ext` 能力（零消费者）保留到步 2 / 步 3 的设计定去留。
- 其余已知限制见设计 §11（同步靠主节点每 500ms 拉取、对端团队会话里子 agent 回复平铺、`locate` 标题兜底选错后 `gone` 无自愈、镜像行参与启动期压缩快照回填等）。
## [未发布] — 沙箱权限模型 Phase 0–1（三层权限 / 四粒度审批 / D1/D2 / 受保护可审批 + 打开外部应用四粒度；alpha.108 打包；2026-12-27）

依据 `docs/specs/2026-12-26-sandbox-permission-model-design.md`（状态：已批准 2026-12-27；Phase 0–1 已实施 2026-12-27；§6.2 实施期修订 15 段 Seatbelt 顺序、§6.5 `/usr/local`、§15 已知限制 13–21、§18 实施记录）与计划 `docs/plans/2026-12-27-sandbox-permission-model-p1.md`（12 任务）。设计 `269fc039`、计划 `fac09b9e`、Phase 0 探针 `03c58167`；实施提交 `0fcfcc81` … `61f186a7`（全量测试夹具 `66353d1a`；验收缺陷修复 `5ff2d960` / `61f186a7`）。分支期版本号不动（研发期 `2.1.0-alpha.106`）；合并入 main（当时 `2.1.0-alpha.107`）后随打包提交升 `2.1.0-alpha.108`（正式发版另行升级）。消费面矩阵 `.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`（W1–W5 已回填；gitignored）；台账 `.superpowers/sdd/2026-12-27-sandbox-permission-model-p1/progress.md`（gitignored）；验收报告 `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report.md` 与缺陷修复复核 `report-recheck.md`（gitignored）。

### 改动

- **权限核心叶子**（`electron/src/main/sandbox/permissions/`）：`types.ts` / `protocol.ts` / `hard-boundaries.ts`（H1 凭据读写、H2 系统目录写、H4 `<workspace>/.momo` 整棵子树；`/usr/local` 为 H2 白名单例外；`isHardForbiddenPath` / `nfcIfDarwin` / `foldForCompare`）/ `protected-configs.ts`（22 条自启动 + `~/.gitconfig` + workspace `.git/hooks` / `.git/config` / `core.hooksPath` / worktree / submodule 解析；受保护祖先 `autostartProtectedAncestorDirs` 4 条；`matchProtectedConfigEntry` / `matchProtectedConfigAncestor`）/ `canonical-path.ts`（逐段符号链接含悬空）；`presets.ts`（`read-only / workspace / broad / full-allow` 默认矩阵）；`rules.ts`（五类资源求值，`hard > 显式 deny > allow 规则·各作用域 grant·once > ask > 预设默认`；受保护目标独立 ask，宽祖先 allow 不自动放行，只有锚定在受保护条目自身 / 内的 allow 生效；受保护祖先 / `/` 写目标硬拒；普通越界最近存在目录）；`store.ts`（`permission_rules_user_v1` 500 条上限原子写入；`permission_grant_session_<id>` / `permission_grant_workspace_<id>` grants；`permission_project_trust_v1_<id>` 预留；旧 `sandbox_*` 键与旧全局字段一次性懒迁移 + `permission_legacy_migrated_v1` 标记、失败可重试、标记后不读旧键、旧键保留供回滚；迁移冻结 `permissionMode` 为 `workspace`/`broad`；`listAllPermissionGrants` 过滤空组）；`service.ts`（PermissionService：统一在途表 tool_gate + open_external、单飞去重 / 多 waiter、once 不落库 / session·workspace grant / forever 用户规则、10 分钟超时过期行、运行时退出 / 会话 / 工作空间 / readonly 清理、`permissions:listGrants` / `revokeGrant` / `revokeRule` / `setOpenExternalPolicy`）；`gate-rows.ts`（`human_requests(kind='tool_gate')` 单点插入 + sink，payload 同时保留 legacy `toolGate` 与 `permission`）；`readonly.ts`（readonly 标记/拒绝摘要队列迁移，`write-blocked-emit.ts` re-export）；`denial-classifier.ts`（零 Electron 拒绝分类：none / not-write / hard-forbidden / approvable；D1 非写拒绝不弹卡不等待；full-disk 不产孤儿卡；受保护条目 exact/subtree；硬边界固定提示）；旧 `isProtectedWritePath` 第二份拷贝删除；零 Electron 叶子纪律由 `leaf-lock.test.ts` 锁定。
- **Seatbelt profile 固定 15 段**（`sandbox/macos.ts` + `policy.ts` / `types.ts` / `index.ts` / `network-trust.ts` / `net-trust-bridge.ts` / `shell-background.ts`）：`allow default` → 写域基线 → 非 `/usr/local` 一般写 allow（含 `ruleWriteAllowPaths` / `grantWriteAllowPaths`）→ H2 系统目录 deny → `/usr/local`（仅 full-disk 无条件 allow；confined 只渲染位于 `/usr/local` 自身 / 之下的明确批准）→ 受保护配置 deny（条目原路径 + 符号链接 canonical 落点）→ 受保护批准 allow → 用户显式写 deny → H1 凭据读写 deny → `.momo`（原路径 + canonical 落点）→ 受保护项直接父目录 `file-write-create/unlink` literal 结构拒绝 + 祖先 literal deny（Task 1 `ANCESTOR_DENY_MODE='literal'` 回退）→ 硬操作 deny（`HARD_OPERATION_DENIES` 两项 false，不渲染）→ 信号 / Apple Events → mach-lookup（open）→ network 末段。通配 glob 规则不编译进 profile（工具层求值）、硬边界路径编译前过滤；`grantWriteAllowPaths` 让普通精确授权抵达 profile。`handleNetTrustOp` effective 新字段与 `workspaceId` 归属优先（真实会话工作空间优先于载荷）；`resolveSandboxedSpawn`（run_js）走新全局 open_external 规则。
- **旧授权与设置兼容**：`write-grant.ts` / `open-grant.ts` / `open-state.ts` / `settings/crud.ts` 适配新 store；`open-state` 读库失败 fail-closed；旧 `sandbox:grantWrite` / `denyWrite` / `listWriteGrants` / `revokeWrite` / `listOpenGrants` / `revokeOpenGrant` / legacy `tool_gate` / db-pro 旁路 / hub 委派保持兼容（approve 仍 session）；旧 `sandboxOpenExternalPolicy` 迁移时写入 `open_external` 用户规则；设置页「打开外部应用」单选由 `permissions:listGrants().rules` 推导并经 `permissions:setOpenExternalPolicy` 读写 `open_external` allow 用户规则（不再依赖旧字段）。
- **子进程权限桥 + 运行时接线**：`agent/tools/permission-bridge.ts`（零 Electron `process.send` 往返、`requestId` 桥生成、超时 `PERMISSION_WAIT_MS + 30s`、abort / 畸形应答 / 同步异常 / 测试替身）；`runtime-entry.ts` 增 `permission:result` 接收；`runtime-spawner.ts` 路由 `permission:request` 到 `handleChildPermissionRequest`、子进程退出清理 pending（spawner + runtime-registry 双点幂等）；`HumanAnswerInput.scope` 经 shared / IPC 透传到 `resolvePermissionToolGate`（无 `permission` 载荷行交 legacy `handleToolGateAnswer`）；`runtime-entry` / `agent-runner` 旧 `write-grant-denied` 等待分发退役。
- **D1 拒绝分类器 + bash 门控**：`agent/tools/sandbox-write-hint.ts` 收敛为新提示常量与薄委托；`sandboxed-exec.ts`（run_js）按 classifier 附固定提示；`shell-tools.ts` / `shell-background.ts` 写门控走 `permission-bridge.requestPermission`（approvable → 申请；allow 带 allows → 按原形态重启并带一次性 allow，最多 3 轮；deny / timeout / readonly / hard 对应文案；abort 抛 `AbortError`；`once` 不进入下一次 effective）；后台读取门控（运行中只追加提示、结束后按原形态重启新编号）；`write-grant-wait.ts` 只留 `formatWriteDeniedResult` / `formatWriteTimeoutResult`；`write-blocked-emit.ts` 改 classifier + `hasPendingPermissionForStream` 去重 + legacy 回退；`inspectEventBatch` 修掉旧硬编码 `seatbelt/x` 对 `/fdw` 误判；`writeBlockedFromChildMsg` 新形态经 classifier、legacy 载荷回落。
- **文件工具权限闸 + WorkspaceFS**：新增 `agent/tools/permission-gate.ts`（`ensureFilePermission`：硬边界 / `.git` 非受保护 meta 直接拒且不调桥；受保护 / 外部目标多 targets 一次桥请求去重 + diff；受保护祖先 / `/` 硬拒；普通越界最近存在目录且 display == canonical；最近目录为受保护祖先时 `NO_APPROVABLE_TARGET_HINT`；allow 后刷新 `extraRootDirs` / `permissionAllows` 并返回 `approvedCanonicals`；`safeReadTextPreviewForDiff` 原始只读预览：硬边界读/写 / `.git` 非受保护 / 二进制 / 非法 UTF-8 / >512KiB 返回 null；diff builders：unified 风格 + 8KB 截断；`formatPermissionDenied`）；`files/workspace-fs.ts`（`HardBoundaryError` / `ProtectedConfigWriteError` / `resolveCanonicalPath` / `setPermissionAllows` / `matchProtectedConfigAllow` / `matchGitMetaAllow`；`assertInWorkspace` 顺序 canonical → hard（H1/H2/H4 + 受保护祖先 / `/`）→ protected 精准 allow → `.git` meta → roots / extra / permissionAllows；删除 `AutostartWriteError` / `AUTOSTART_WRITE_DENIED_PREFIX`）；`file-tools.ts` / `apply-patch-tools.ts` / `office-tools.ts` 全部接 gate，写前 diff（新建 / 覆盖 / edit 片段 / patch 文本；受保护 / 外部文本预览兜底；`rm` / `mv` 不带 diff）；`write_file` / `edit_file` / `apply_patch` / `office_copy` 对审批放行的既有目标用 `ReadTracker.add` 播种基线（D1；普通工作空间既有文件仍保留未读拒绝与读后漂移校验；子 agent 永不解锁）；`apply_patch` 多文件先 gate 再执行、任一硬边界 / deny 无部分写；`edit_file` 本地校验先于 gate；删除 `write-grant-tool.ts`（全部 import 迁 `permission-gate`）。
- **打开外部应用四粒度 + once 租约**：`open-external-protocol.ts` 增 `OpenExternalChoice`（`once / session / workspace / forever`，`always` 兼容 alias 内部映射 forever、对外 outcome 仍 `always`）、card payload `scopes / canSession / canWorkspace / expiresAt`、`OpenExternalOutcome` allowed scope `once / session / workspace / always`；`open-external.ts` 申请先求值（已有 allow / deny 规则不弹卡直接结果；已允许复核返回真实粒度）、四粒度落地（once 2 分钟会话租约不落库 / session 与 workspace grant / forever 用户规则）、在途表迁入 `service.ts`（`registerOpenExternalPending` / `get` / `delete` / `listByChild` / `listBySession` / `grantOnce` / `consumeOnce` / `clearOnce`），`listPendingPermissions` 合并 `open_external` pending，会话 / 工作空间清理钩子结算 pending + 清租约；`outcomeForChoice` 工作空间分支复核存在性；`canWorkspace` 反映存在性；`network-trust.ts` 的 effective 仅在请求带 `consumeOpenOnce: true`（`shell-background` spawn 查询）时消费 once 租约，`permission-gate` 刷新不消费；`open-external-tools.ts` / `open-external-bridge.ts` 四粒度文案与 outcome 校验更新；`ipc.handlers.ts` `listOpenGrants` / `revokeOpenGrant` 适配；`open-grant.ts` 清会话授权同时清 once 租约。
- **Renderer 审批面（预览已确认）**：`renderer/src/ipc/types.d.ts` / `electron/src/preload/index.ts` 增 `permissions` 命名空间（`listGrants` / `revokeGrant` / `revokeRule` / `setOpenExternalPolicy`）、`PermissionScope` / `ToolGatePermissionView` / `PermissionGrantsListing` / `HumanAnswerInput.scope` / `OpenExternalChoice` / `OpenExternalCardPayload` 镜像；`HumanRequestPanel` 新 `payload.permission` 五按钮 `拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久` + 禁用说明 + 规范路径 / 命令 / diff 折叠区（diff 增删色、截断 / 二进制说明）+ legacy 无 `permission` 旧两按钮 / db-pro 行为保持；`OpenExternalRequestCard` 五按钮 + once 说明 + `canSession` / `canWorkspace` 禁用说明；`open-external.store` 新 choices / payload；`SandboxSettingsPanel` 旧四组保留 + 会话级 / 工作空间级 / 用户规则分组 + 逐条二次确认撤销（`ConfirmDialog` 新增可选 `compact`，默认不变）+ 空态 + 打开外部应用单选规则驱动；`permission-display.ts` 规则 / 授权展示 helper；`Dialog` / `ConfirmDialog` `compact` 选项；`SettingsView` 测试桩补 `permissions`。

### 防线（回归锁 / 不变量）

- **单点清单与判定**：硬边界清单只在 `hard-boundaries.ts`；受保护配置清单只在 `protected-configs.ts`；规则求值只在 `rules.ts`；文件工具权限闸单点 `permission-gate.ts`；拒绝分类 / 路径提取 / 签名检测只在 `denial-classifier.ts`（源码读取型锁「判定只住在一处」）；旧 `isProtectedWritePath` 已删；零 Electron 叶子 AST 依赖锁 `leaf-lock.test.ts` + `runtime-child-electron-isolation.test.ts`。
- **硬边界不可协商**：H1 凭据 / H2 系统目录 / H4 `.momo` / 受保护祖先与 `/` 在 OS profile 与文件工具（gate + `WorkspaceFS`）两层硬拒、不弹卡、不调桥、不可批准；`/usr/local` 仅 full-disk 无条件例外；受保护配置独立 ask，宽祖先 allow / grant 不自动放行；受保护配置符号链接落点、Git 受保护项直接父目录结构拒绝已锁（真实 `sandbox-exec` 行为锁在临时 HOME / 工作空间）。
- **旧键回滚安全**：一次性迁移标记只在成功后写、失败可重试；标记置位后不读旧键；旧键保留不删；撤销 / 清理覆盖新旧键（会话删除、工作空间拆除、readonly 委派、pending / once lease 清理）；迁移冻结 `permissionMode`；真实 harness `open-state` 缺失 kv_store 时 fail-closed 回归锁（officepro/runtime-wiring）。
- **审批与工具语义**：四粒度落库形状（once 不落库、session / workspace grant 含 match / display / createdAt、forever 用户规则 500 上限原子回滚）；单飞 / 多 waiter / 超时过期行 / 无窗口 / 只读 / runtime-exit / 子进程退出清理；bash 写门控 allow 一次性 allow 不持久、最多 3 轮、abort；D1 非写拒绝不弹卡 / full-disk 无孤儿卡 / pending 去重；文件工具硬边界 + 精确受保护 allow + `.git` meta + 多目标原子；D1 审批读账本播种仅限 `approvedCanonicals`（普通工作空间未读仍拒、子 agent 永锁）；D2 diff 预览只读安全守卫；打开外部应用四粒度 + once 租约 spawn-only 消费 + 2min TTL + 会话 / 工作空间清理；设置页空组过滤（D3）；`permissions:listGrants` / `revokeGrant` / `revokeRule` 校验中文报错；UI 预览定值 / 明暗 token / 契约锁。
- **迁移 / 清理测试**：`tests/sandbox/permissions/{hard-boundaries,protected-configs,protocol,leaf-lock,presets,rules,store-migration,cleanup,service,denial-classifier}.test.ts`、`tests/agent/tools/{permission-bridge,permission-gate,sandbox-write-hint,shell-tools,shell-background,shell-tools-abort,shell-sandbox-wiring,shell-net-trust,shared/sandboxed-exec,open-external-tools,open-external-bridge,write-grant-file-tools,apply-patch-tools,file-tools,file-tools-cipher,file-tools-read-gate,office/office-tools}.test.ts`、`tests/files/workspace-fs.test.ts`、`tests/sandbox/{macos,policy,seatbelt-behavior.darwin,network-trust,resolve-spawn,open-external,open-external-protocol,open-grant,write-grant,write-blocked-emit,ipc.handlers,deny-write-ipc,linux,write-grant-tool 删除}.test.ts`、`tests/hub/{delegation-ports,delegation-ports-session,delegation-answer,delegation-runner}.test.ts`、`tests/agent/{agent-runner,write-grant-broadcast,runtime-spawner,runtime-registry,journal-wiring,read-tracker-wiring,journal-orphan-create,journal-production-ctx,runtime-pretool-use,integration}.test.ts`、`tests/workspace/delete-workspace.test.ts`；renderer `HumanRequestPanel.test.tsx` / `OpenExternalRequestCard.test.tsx` / `open-external.store.test.ts` / `SandboxSettingsPanel.test.tsx` / `InFlightPanel.test.tsx` / `write-grant.store.test.ts` / `SandboxNotice.test.tsx` / `SettingsView.test.tsx` / `Dialog.test.tsx` / `ConfirmDialog.test.tsx`。
- **全量门禁中的夹具修复（`66353d1a`）**：4 + 2 个非 fork `doExecuteTool` 文件写入测试补共享权限桥替身 `__setPermissionRequesterForTest`（`tests/agent tests/mcp` 326 文件 / 4069 用例通过）；AGENTS 常见陷阱已记先例与 `journal-production-ctx` 的 `net-trust-op:result` 同步回应要求。

### 验证

- **全量门禁（2026-12-27，修复波后最终取数，先 `npx pnpm@9.0.0 build` 重建 electron + renderer dist）**：build / `typecheck` / `lint` 退 0；**electron 838 文件 / 10398 用例通过、20 用例跳过**（841 文件总数，3 文件跳过；零失败；较基线 9118c755 的 807 文件 / 9541 用例净增 31 个测试文件、857 用例）；**renderer 335 文件 / 5587 用例全通过**；52 个改动 / 新增 electron 测试文件手工 eslint 0 errors / 0 warnings；`git diff --check` 退 0；真实库 `sqlite3 "file:$HOME/.momo-studio/state.db?immutable=1"` 只读核对：1 个工作空间 `ws`、`permission_%` 键 0、夹具名 0（门禁前后一致）。
- **合并门禁（2026-12-27 在合并结果 `a676d8e5` 上取数，先 `npx pnpm@9.0.0 build`；测试修正 `07358fad`）**：build / `typecheck` / `lint` 退 0；electron 855 文件通过 / 3 文件跳过（10804 用例通过 / 20 跳过，零失败）；renderer 338 文件 / 5699 用例全绿；`protected-configs.test.ts` 的假 home 从 `/home/test` 改为 `/private/tmp/momo-protected-home-test`（避开 macOS `/home` autofs 超时）。
- **定向 / 回归**：Task 12 Step 1 首跑 `tests/sandbox tests/agent/tools tests/files tests/hub` 177 文件 / 2833 用例通过、18 用例失败（4 文件非 fork 缺权限桥替身）→ `66353d1a` 修复后 `tests/agent tests/mcp` 326 文件 / 4069 用例通过；各任务定向套件数字见执行台账与各 task report（Task 4 82、Task 5 154+3 skip、Task 6 12 文件 216、Task 7 9 文件 207 + 30 文件 468、Task 8 16 文件 266、Task 9 8 文件 186 + 12 文件 211、Task 10 9 文件 196 + 30 文件 468 + 修复 24 文件 393 / 8 文件 144、Task 11 renderer 10 文件 217 + electron 3 文件 60、验收修复 permission-gate 39 + 12 文件 172 / 主 8 文件 150 + renderer 5 文件 141）。
- **隔离真机验收（`momo-acceptance`，隔离实例 + build 产物直启 + mock LLM + 临时 HOME；报告 `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report.md`，证据 438 份）**：**pass 22 / 总 27（fail 3 · blocked 0 · n-a 2）**——被测点：受保护配置 `.zshrc` / `.git/hooks` 新建 / `.git/config` 编辑可审批（卡显示真实规范路径 + diff；once / session / workspace / forever）→ D1/D2 修复前 1c / 2b 失败；`.git/index` / `~/.ssh/config` / `/usr` 写 / `.momo` 写无卡固定硬边界提示；D1 默认与整台电脑写域 `ps` / `kill -0` 无卡无挂起 1.2–1.3s 收尾、full-disk 无孤儿写授权卡；祖先 literal 误伤保留、rename 落位（`.config/fish` / LaunchAgents）被拒；D2 设置页会话 / 工作空间 / 用户规则列表、逐条二次确认撤销、打开外部应用四粒度（once 消费一条命令 + 真实 282s TTL 过期 / session / workspace / forever 规则撤销 / 旧授权迁移显示与撤销）通过；第 6 项整台电脑写域 GPU 8 探针（Metal / VideoToolbox / AVAssetWriter / AVAssetReader）全 OK、默认写域 `docker ps` 正常、`cp -R` 到 `~/momo-sandbox-check` 成功并清理；第 7 项 `osascript` 命令立即报错（exit 1 / -600）、无卡、无新 SecurityAgent / TCC 旁证（负责人盯屏人工确认后续完成：`没有看到` 系统授权框，6b 转 pass）；UI 明暗两套截图与 `preview-confirmed.md` 逐项对上（确认弹窗内距 header/body 16px 而非外框 padding；按钮实测 ≥ 定值）。**缺陷（只报告不修）**：D1（P1）审批后既有受保护 / 外部文件被 Read-before-Edit 拦（`文件未读取`）；D2（P2）既有文本文件卡误显示「二进制文件，无法展示文本差异。」；D3（P2）撤销最后会话 / 工作空间授权后设置页残留空分组标题。**验收缺陷修复**：D1/D2 → `5ff2d960`（`approvedCanonicals` 播种 ReadTracker + `safeReadTextPreviewForDiff` 安全 diff 预览）；D3 → `61f186a7`（`listAllPermissionGrants` 过滤空组 + renderer 防御过滤 / 空态）。**定点复核（`momo-acceptance`，重建后 build 16:27:18 / 16:27:43；报告 `report-recheck.md`）**：D1/D2/D3 修复后初轮 pass 7 / 8（唯一 n-a = 原 6b 负责人盯屏）；随后补齐人工与真内核确认，**最终复核 pass 11 / 总 11（fail 0 · blocked 0 · n-a 0）**——D1a `.git/config` 只这一次 → 文件变更成功；D1b fresh 会话本工作空间写既有 `.zshrc` 成功 + 同 ws 另一会话 bash 追加成功；D1c 永久写既有 `.inputrc` 成功 + 跨会话用户规则无卡写；D1d 普通工作空间既有文件未读仍拒「文件未读取」、读后成功；D2 既有 `.zshrc` / `.git/config` 卡真实 `-old/+new` diff（无二进制占位）、新文件 diff 正常、硬边界无卡无内容泄漏；D3 撤销最后会话 / 工作空间（含 legacy migrated）显示「暂无会话级授权 / 暂无工作空间级授权」且空组标题消失、focus / 重载 / 规则列表 / 二次确认正常；smoke 硬边界 + bash 审批正常、日志仅既有 react-virtuoso 错误；**负责人盯屏 `osascript` 确认「没有看到」任何系统授权框**（原 6b n-a → pass，证据 `r2-osascript-human-confirm.md` / `r2-osascript-verdict.json`）；**`/usr/local` 真内核探针 3/3 通过**（证据 `r2-010` 等：confined 未批准被拦无文件 / 点「只这一次」后成功写入且无 `/fdw` / full-disk 直接成功带 `/fdw`；探针文件已清理、临时目录由负责人 `sudo rm -rf` 清空；可选「`/usr/local` 下受保护配置」真机仓库未单独测、由 profile 顺序锁覆盖）。原验收 27 点折算：D1/D2/D3 已修复闭环、6b 转 pass，仅 7e「不可用粒度禁用态 live 不可触发（单测覆盖）」保留 n-a（pass 26 / n-a 1 / fail 0）。清理无残留（自家 Electron / driver / mock / tmux / 假 key 已清；真实库只读核对仍 `ws` + 0 `permission_%` 键；真实 `~/.zshrc` / `~/.ssh/config` 哈希与 mtime 未变；负责人 dev 实例未动）。

### 已知限制与 Phase 2–3 待办

- **Phase 1 范围边界**：设置页「整台电脑」切换只写旧 `sandboxWritePolicy`（bash 写域生效），文件工具权限闸按迁移冻结的 `permissionMode` 求值——Phase 1 不暴露 `permissionMode` 写入口（非法值收敛 `workspace`），`只读 / 较宽 / 完全放行（会话级）` 设置 UI 与文件工具写域联动、项目规则 `.momo/permissions.json` 编辑 / 信任哈希 UI、用户规则完整 CRUD UI、网络域名代理 / mediated 段、`external_directory` 写规则、hub 协议 scope 字段归 Phase 2 / 3。
- **专用 `permission:settled` 广播未新增**：tool_gate 卡撤回沿用 `human:changed` 行状态推送，外部应用沿用 `open-external:settled`；Phase 2 统一事件面时评估。
- **文件工具卡片 / UI 残留**：二进制占位按 `write_file` / `edit_file` 无 diff 的启发式（`edit_file` oldStr 未命中 / 密文 / 不可读也可能显示「二进制文件」）；`buildEditFileDiff` / `write_file` 在 wsFs 内部通道正常时对大文件无字节上限（卡片 preview 兜底 ≤512KiB）；diff 截断文案不显示剩余行数；`---` / `+++` 头行被染为增删色；确认框按钮沿用既有 `variant="danger"` 实心红（预览为描边红）；受保护配置卡类型标签显示「文件写入」（协议无 protected 标志）；外部应用 `只这一次` 无会话时按真实 scopes 禁用（静态稿画为可用）；用户规则 `ask` 标签「永久询问 · …」；`external_directory` 带命令标签措辞；无 `permissions:*` preload 通道契约锁；设置页重拉无请求序号闸；`open_external` pending 视图字段 `streamSessionId=''` / 无 `humanRequestId`。
- **权限层 / 工具残留**：拒绝分类器对自定义脚本 `$0: line N: kill/ps` 前缀未识别；`/fdw` tag 规则在 classifier / shell-background / shell-tools / sandboxed-exec 四处重复；混合硬边界 + 可审批目标只回 hard（保守）；`safeCanonical` / `canonicalPath` 异常退化边界；子进程权限申请 abort 只拒本地 Promise，主进程 pending 留到 10 分钟 / 清理；`workspaceProtectedPaths` 缓存不随 `.git/config` 热更新（重启生效）；`mv a.txt .` 目标已存在目录 EISDIR 既有行为；`workspaceDir` 自身 `file_write` 在 `rules.ts` 保留 `.momo` `project_rules` 硬拒（gate / WorkspaceFS 接受工作空间根）；`external_directory` 写资源未套受保护 allow 锚定精度（当前门控只发 `file_write`）；旧 `write-blocked-report` 消费面保留为 legacy（文件工具生产者已删）；full-disk 后台运行中读取普通 EPERM 仍追加 `BG_RUNNING_WRITE_HINT`（仅提示）；工作空间清理钩子在 teardown 事务最后一步（提交失败窄窗口已广播撤回 / 回写结果）；`requestId` 跨 kind 碰撞守卫也覆盖重复 tool_gate 请求号；D1 审批播种读账本写 `session_file_reads`（跨重启视为已读，与 `read_file` 同语义）。
- **仍待验证 / 已知限制**：**Windows 实机全程未验**（本分支所有真机验收在 macOS）；**Linux 首期不对齐**（`buildBwrapArgs` 不消费受保护路径 / 祖先 / 网络代理 / openExternal，未实机验证）；`/usr/local` 真内核探针已通过：confined 未批准被拦 / 批准后成功且无 `/fdw` / full-disk 直接成功带 `/fdw`；可选「`/usr/local` 下受保护配置」真机仓库未单独测、由 profile 顺序锁覆盖；**`osascript` 负责人盯屏人工确认已完成**（`没有看到` 系统授权框；命令立即报错 / 无卡 / 无 SecurityAgent 旁证已验）；真实模型下是否自己选对 `request_open_external` / 四粒度按钮属真实模型验收范围（mock 下不可验）；D1 极端自定义报错文案抽取不到路径时保守无卡；GPU / Docker / `cp -R` 第 6 项已在隔离验收通过（macOS 26.5.2 / M2）。
- **旧文档 / 上游关系**：设计稿已就地更新 §6.2（15 段）、§6.5（`/usr/local`）、§15（13–21）、§18（实施记录）；`AGENTS.md` 项目概述 / 架构关键点 / 常见陷阱 / 关键文档已补；消费面矩阵 W5 已逐行回填（未验项标「待验证」与负责人：Windows/Linux/真实模型/hub 双实例等）。

## [未发布] — 沙箱自启动保护清单扩充（fish 函数 / 补全、curlrc、inputrc；2026-12-26）

依据 `docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md`（七项待定事项第 2 项「自启动清单是否扩」的 2026-12-26 负责人裁定）与 `docs/plans/2026-12-26-sandbox-autostart-list-expand.md`。

### 改动

- **清单扩充**（`electron/src/main/sandbox/policy.ts` 的 `autostartProtectedPaths`）：18 → 22 条，新增 `~/.config/fish/functions`、`~/.config/fish/completions`（fish 启动自动加载 / 补全执行）、`~/.curlrc`、`~/.inputrc`（沙箱外后续 curl / readline 读取）。三种消费方（`renderSeatbeltProfile` 的 `(deny file-write* (subpath …))`、`splitProtectedWrite` 的 bash / `run_js` 提示剔除、`WorkspaceFS` 写模式的 `isProtectedWritePath`）都从同一函数动态读取——零逻辑改动；两种写域下都拒写、无授权出口、不做磁盘存在性过滤；祖先目录仍由 `autostartProtectedAncestorDirs` 派生为 `~`、`~/Library`、`~/.config`、`~/.config/fish` 四条（新条目都在既有祖先下）。
- **有意不补**：`~/.gitconfig`（agent 常改全局 git 配置）、`~/.docker/config.json`（研发常操作 Docker）、PATH 目录（`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.cargo/bin`，与全盘写域初衷冲突）；工作空间 `.git/hooks` 另行立项；Linux 侧（`~/.config/autostart` / `systemd/user` / `.xprofile` / `.xinitrc`）待 Linux 对齐。

### 防线

- **清单锁**（`tests/sandbox/policy.test.ts`）：`autostartProtectedPaths` 22 条固定超集、顺序锁定（期望值用 `path.join` 构造）；祖先目录仍为 4 条；与 `splitProtectedPaths` 的同步锁补新条目的等于 / 之下 / 邻居形态。
- **真实内核行为锁**（`tests/sandbox/seatbelt-behavior.darwin.test.ts`）：零误伤对照改用非受保护 fish 子目录 `~/.config/fish/momo-newdir` 并断言 `~/.gitconfig` / `~/.docker/config.json` 仍可写；新增 full-disk 下 `.curlrc` / `.inputrc` / fish functions / completions 写入被拒（4 条 `Operation not permitted`、目标不出现）。
- **文件写侧 / 提示侧回归锁**（`tests/files/workspace-fs.test.ts`、`tests/agent/tools/sandbox-write-hint.test.ts`）：extra 根 = HOME 时新条目抛 `AutostartWriteError`、fish 其它子目录可写；`splitProtectedPaths` 新条目命中、邻居不命中，`decideWriteBlock` 判 `protectedOnly` 不弹卡。变异自证：分别临时去掉 fish 两条 / `.curlrc` + `.inputrc` 两条，四个测试文件各恰好 1 条新用例变红，还原后全绿。

### 验证

- 定向门禁（2026-12-26，隔离 worktree）：`typecheck` / `lint` 退 0；`tests/sandbox/policy.test.ts` 24 用例、`tests/sandbox/seatbelt-behavior.darwin.test.ts` 26 用例、`tests/sandbox/macos.test.ts` 26 用例、`tests/files/workspace-fs.test.ts` 37 用例、`tests/agent/tools/sandbox-write-hint.test.ts` 41 用例全过（本机此轮 seatbelt 探针无既有环境失败）。
- 消费面矩阵 `.omo/feature-matrices/2026-12-26-sandbox-autostart-list-expand.md`（gitignored；W1–W5 已回填）。

### 已知限制与待负责人

- 沙箱内经 agent 往 fish functions/completions、`~/.curlrc`、`~/.inputrc` 写入会被拒且无授权出口（例如生成 shell 补全文件），需要时在沙箱外改。
- `.gitconfig`、`.docker/config.json`、PATH 目录、工作空间 `.git/hooks` 不在本轮保护内（前两项按负责人裁定有意保留可写，`.git/hooks` 另行立项，PATH 目录与全盘写域初衷冲突）。
- Linux 侧仍没有自启动保护（`buildBwrapArgs` 不消费 `protectedWritePaths`，既有不对齐）。

## [未发布] — 会话底部悬浮输入框 + 时间线底部弹跳修复 + 预置团队自动补齐（alpha.106 打包）

`2.1.0-alpha.106`。12-25 文件模块优化之后合入四笔新特性 / 修复（上游均未再动版本号：alpha.105 于 12-25 标记打包，其后代码继续合入），本次打包升 alpha.106 并补齐这三笔的研发账本。

### 会话底部悬浮输入框（分支 `feat/session-floating-composer`，合并 `93843245`）

依据 spec `docs/specs/2026-12-25-session-floating-composer-design.md`。取舍：「**去掉通栏灰底 / 分隔线——输入区 + 五个仅图标工具 + 停止按钮同在一张宽 72% 居中的悬浮卡片里；成员入口交标题胶囊、导入入口交文件菜单**」

- `MentionInput` 根透明无 `border-t` / `bg-surface-1`；输入列 `relative mx-auto w-[72%]`；卡片 `rounded-xl border bg-surface-2 shadow-lg`，内边距 `px-3.5 pt-2.5`、`min-h-[3.125rem]`（≥2 行输入），占位文案 `有什么可以帮你的？Enter 发送，Shift+Enter 换行`
- `InputToolbar` 改为仅图标工具组（`h-7 w-7`、16px 图标、`Tooltip` 悬停 / 聚焦名称：选择 Agent / 选择技能 / 引用文件 / 从电脑导入 / 引用其他会话 / 引用任务；Tooltip 未激活不渲染 + `aria-describedby`）；删除成员按钮（成员浮层仍由 `SessionTargetCapsule.onOpenMembers` 打开，新增 Escape 关闭）与回形针（`从电脑导入…` 保留在文件菜单底部）
- `@` 菜单与卡片同宽（`left-0 right-0 mb-2`）；发送失败 / 命令提示行去 `border-t`；占位框改 `rounded-xl bg-surface-2`
- 门禁：renderer 333 文件 / 5517 用例全绿；隔离真机视觉对照 8 点 pass 7 / n-a 1 / fail 0

### 时间线滚动「底部弹跳 / 果冻」修复（renderer 单侧，`e057f294`）

依据 spec `docs/specs/2026-12-25-timeline-scroll-jelly-design.md`。取舍：「**给 Virtuoso 逐行喂 `heightEstimates`，翻页前置时以全量估算重挂并用旧画面快照盖住过渡，Markdown 懒渲染占位按同一估算器预留高度**」

- 根因：未测行高度估算偏低（初始 scrollHeight 266k vs 真实 1.06M）导致向上滚动补偿把 `scrollTop` 拉回底部；`loadOlder` 前置行沿用旧首行单高（每页 ±400–550px 回弹）；`LazyMarkdownBody` 纯文本占位与 markdown 行高差 ~50px
- `lib/timeline-height-estimate.ts` 纯函数估算（markdown 布局模型 / 组框与独立行常量 / WeakMap 缓存）；`MessageList` 前置重挂（`layoutGeneration` 参与 `key`、rAF 写 `scrollTop`、快照遮罩）；`TimelineEstimateScope` 下发 `listWidth` + `LazyMarkdownBody` 占位预留高度
- 实测：夹具 A 最大偏差 4px、批量前置 402 行最大偏差 7px、跨 4 次翻页 1400 帧滚轮逐帧位移恒 +60px；回归锁 `timeline-height-estimate.test.ts` 15 条 + `MessageList.scroll-contract` +4 + `LazyMarkdownBody` +1
- 门禁：renderer 333 文件 / 5515 用例全绿；Windows 实机与真实模型会话体感待负责人复验

### 预置团队「就绪即补位」触发扩展（`f654691d` / `a96d3f02` / `419dd19a` 等，`acdbdbea`）

依据 spec `docs/specs/2026-12-25-preset-team-auto-provision-design.md`。取舍：「**保留一次性 flag 与既有编排层，任何「模型绑定来源变成可用」的现成入口都触发一次补位，不需要重启 App 或手动加入**」

- 触发点：`workspace:create`、`settings:updateGlobal` 写入 `defaultChatModel`、`workspace:setDefaultAgent`、`agent:enablePreset` 手动启用预置（`trigger` 标签扩展为 `workspace-created` / `model-ready` / `default-agent` / `preset-enabled`）；统一走引导未完成门禁 + 串行单飞 + 资源刷新广播；补位失败只 warn、不改变原入口语义
- `workspace:create` 补位完成后返回工作空间快照（`acdbdbea`），界面激活后直接拉到 4 人 + 山海小队
- 不改预置启用 / 组队数据库编排、不预启动 runtime、不改 hub 镜像落位路径

## [未发布] — 文件模块优化：预览（md / html / svg / 图片）+ 标签页与右键菜单（alpha.105 打包；四类文件应用内预览、标签页滚动与右键菜单、文件树空白菜单）

`2.1.0-alpha.105`。本次打包覆盖 12-25 实施的这一批特性（文件模块优化）；账本就是本节。分支以 `--no-ff` 并入 main（合并提交 `5ffd9a28`，代码零冲突；与 main 既有 alpha.104 的 `AGENTS.md` / `CHANGELOG.md` 两处文档冲突已合解——关键文档行并存、本节置顶于 alpha.104 节之上）后在合并结果上重取了全量门禁，数字见下文「验证」的「合并门禁」一条。

**合并前版本为 `2.1.0-alpha.104`（本分支研发期未动版本号；本次打包升至 `2.1.0-alpha.105`）。** 2026-12-25 在分支 `feat/file-module-preview` 设计并实施（基线 `main@8b057c5b`；设计稿 `799f7391`、计划 `8b057c5b`、Task 1 定值清单回填 `416df63e`，产品代码提交 `e4e9ef70` … `ace21df6`）。依据 spec `docs/specs/2026-12-25-file-module-optimization-design.md`（§5.14 定值清单〔负责人两轮确认，首轮反馈「预览和源码按钮放最右边」已并入〕、§8 已知限制、§9 十三条裁定；附录 A 负责人裁定记录、附录 B Builder Check、附录 C 实施期修订）与计划 `docs/plans/2026-12-25-file-module-optimization.md`（16 个任务全部完成并勾选：Task 1 静态预览门禁 / Task 2–14 产品代码 / Task 15 文档与全量门禁 / Task 16 隔离真机验收〔已执行：pass 41/45 → D1–D4 修复 `7bd77385` / `fd246905` / `12d2a638` → 定点复验 pass 22/23〕；文末「执行期修订」记裁定 R1–R3、Task 13 定值改准、实施期偏离与 Task 16 修订）。消费面矩阵 `.omo/feature-matrices/2026-12-25-file-module-optimization.md`（gitignored；W1–W4 已完成，W5 自动化证据与真机列已回填〔Task 16 + 复验〕，遗留 Minor 全表在 W5 备注）；执行台账 `.superpowers/sdd/2026-12-25-file-module-optimization/progress.md`（gitignored）；静态预览 `.omo/previews/2026-12-25-file-module-optimization.html`（gitignored，两轮获批）。背景：负责人 2026-12-25 四条原始诉求——① 文件树空白处右键加「打开所在目录」「复制路径」；② 打开文件的 tab 支持滚动（多文件溢出后看不到）；③ tab 右键菜单加「关闭」「关闭所有」；④ 支持 md / html / svg / 图片文件预览。取舍一句话「**四种文件在应用内直接看——预览做成真正的 tab，内容经一个只通向工作空间目录的 `momo-file://` 协议送到界面，HTML 放在沙箱 iframe 里跑；顺带补齐文件树空白处菜单与标签页滚动、右键菜单**」。要点与反目标见 `AGENTS.md` 项目概述对应条目。

### 改动

- **`momo-file://` 只读静态协议**（`electron/src/main/files/protocol.ts` 新；`files/ipc.handlers.ts` 导出 `getWorkspaceFs`；`main/index.ts` 注册）：`registerSchemesAsPrivileged` 增 `{ scheme: MOMO_FILE_SCHEME, privileges: { standard: true, stream: true, corsEnabled: true } }`，boot 内注册 handler（`ProtocolLike` 结构性注入，单测零 Electron import）。URL 形态 `momo-file://workspace/<workspaceId>/<段…>`；校验顺序：非 GET / HEAD → 405；URL 解析失败 / host 非 `workspace` / 段数不足 / 非法 percent / 空段 / `.` / `..` / 编码斜杠 / 反斜杠 / NUL → 403；未知 workspace → 404；`WorkspaceFS.assertInWorkspace` 拒绝（越界 / 符号链接逃逸 / `.git`）→ 403；16 行（20 个扩展名）MIME 白名单未命中 → 415；stat 失败 / 非普通文件 → 404；> 50 MiB → 413。**GET 走 `wsFs.readFile` 内容通道**（Task 3 fix round `fffa0f15`）：亿赛通 `proxy` 模式经内容通道解密，`direct` 模式读到密文硬失败返 403（`EENCRYPTED`）、其它读失败返 500、`ENOENT` / `ENOTDIR` 才 404；GET 后按实读字节数复核 50 MiB 并回填 `Content-Length`（HEAD 用 stat 值）。响应头 `Content-Type` / `Content-Length` / `X-Content-Type-Options: nosniff` / `Cache-Control: no-store`；`Access-Control-Allow-Origin: *` 只给 `.js` / `.mjs`（ES 模块脚本）与 `.woff2` / `.woff` / `.ttf` / `.otf`（本地字体），其余类型不带；不加 `bypassCSP` / `allowServiceWorkers` / `supportFetchAPI`——`fetch` / XHR 对 `momo-file:` 在 scheme 层即被拒（`fetch('./app.js')` 同样抛）。
- **子 frame 导航闸与 CSP**（`electron/src/main/window-preview-nav.ts` 新；`window.ts`；`renderer/index.html`）：`isAllowedPreviewNavigation(ancestorUrls, targetUrl)` 纯函数（叶子模块，零 electron import）；`createMainWindow` 在既有 `will-navigate` 后注册 `will-frame-navigate`（`!details.isMainFrame`，沿 `frame` / `initiator` 的 `parent` 链收集 URL）。预览上下文 = 被导航 frame 自身或其父链任一帧是 `momo-file://workspace/…`（覆盖页面自建的嵌套 iframe）；预览上下文内只放行 `momo-file://workspace/<id>/…` 且末段 `.html` / `.htm`（大小写不敏感），外链 / 其它 scheme / 其它扩展 / 非法路径形态一律 `preventDefault`；插件面板等非预览 iframe 与主 frame 不介入。CSP 逐字两处：`frame-src momo-plugin:;` → `frame-src momo-plugin: momo-file:;`；`img-src 'self' data: blob:;` → `img-src 'self' data: blob: momo-file:;`——`script-src` / `connect-src` / `default-src` 一字不动。
- **`file:readForEditor` 图片分支**（`electron/src/main/files/ipc.handlers.ts`、`renderer/src/ipc/types.d.ts`）：`EditorFileContent` 增 `{ kind: 'image'; size: number }`；导出 `IMAGE_EXTENSIONS`（八种）与 `IMAGE_PREVIEW_MAX_BYTES = 20 MiB`；图片扩展名**先判**（点开头隐藏文件不算扩展）→ 只 `statSize` 不读内容，> 20 MiB → `tooLarge`，否则 `image`；其余扩展名逐字走既有 2 MiB 文本路径；preload 无新通道。
- **renderer 单源与统一打开入口**（`lib/preview-kind.ts`、`lib/momo-file-url.ts`、`lib/open-file-at-path.ts` 新；`stores/editor.store.ts`、`ViewSidebar.tsx`、`MessageBubble.tsx`）：`previewKindOf`（md / markdown、html / htm、svg、八种图片；大小写不敏感、点开头隐藏文件不算扩展）；`momoFileUrl` 逐段 `encodeURIComponent` 丢弃空段与 `.`；`openFileAtPath` 按 `readForEditor` 返回分派——text + md/html/svg → 预览 tab（默认 `view: 'preview'`）、其它文本源码 tab、image → 图片 tab（content 空串、无 view）、binary / tooLarge 仅同空间写占位卡、抛错 → `failed`；`ViewSidebar.handleSelectFile`（文件树行、搜索结果行）与 `MessageBubble.openInEditor`（文件 chip）改走它——图片 chip 打开图片预览 tab 不再乱码文本（旧链路 `ipc.file.read` 调用已删），失败 / 跨空间摆放 chip 置灰。`editor.store`：`EditorTab` 加可选 `previewKind` / `view`、`openFile` 第 4 参 opts（已存在只激活、不改 view / content）、`setTabView`（仅 markdown / html / svg 生效；image / 普通文本 / 找不到 no-op）、`closeAllTabs`（清当前分片 tabs / activeTab / pendingFileNotice，别空间不动）。
- **编辑器（`CodeEditor.tsx`）**：tab 栏溢出滚动（tab 加 `shrink-0`；独立滚动容器 `role="tablist" data-testid="editor-tab-scroll"` + `.editor-tab-scroll` 4px 细滚动条；左右箭头仅溢出时出现、滚可视宽 80% 平滑、到端禁用；原生 `wheel` 监听 `{ passive: false }` 垂直滚轮转横向；活动 tab `scrollIntoView({ block: 'nearest', inline: 'nearest' })`；`SidebarRestoreButton` 留原位不参与滚动；ResizeObserver / 滚轮 effect 依赖含 `isEmptyEditor`）；tab 右键菜单 `TabContextMenu`（关闭 / 关闭所有；右击不改激活 tab、关的是被右击的 tab；有 dirty 时关闭所有先 `ConfirmDialog`——标题「关闭所有标签页」、正文「有 N 个文件有未保存的修改，关闭后将丢失。」、确认钮「全部关闭」；无 dirty 直接清空）；按 `previewKind` 分发 `PreviewPane`（markdown → `MarkdownPreview`；html → `HtmlPreview`；svg → `SvgPreview`〔`key={filePath}`〕；image → `ImagePreview`〔`key={filePath}`〕；无 `previewKind` 或可切类型处于源码态 → Monaco）；`PreviewToolbar`（§5.14 定值：`h-10` / `px-3` / `justify-end` / `gap-2` / `border-b border-subtle bg-surface-1`；最右恒为「预览 / 源码」`Segmented`，其左侧仅 HTML 预览态出现 dirty 提示〔`text-xs leading-4 text-status-warning`〕→ 刷新按钮〔`size="sm"` + `h-7 w-7 shrink-0` = 28×28〕）；保存守卫（图片 tab ⌘S no-op；HTML 预览态保存成功后 `htmlReloadKey + 1` 重建 iframe；源码态保存不重载）；`detectLanguage` 补 `svg: 'xml'`。
- **预览组件**（`components/editor/` 新）：`HtmlPreview.tsx`——`<iframe sandbox="allow-scripts">`（写死字符串，无 `allow-same-origin` / `allow-popups` / `allow-forms` / `allow-modals` / `allow-downloads` / `allow-top-navigation`）`src={momoFileUrl(workspaceId, filePath)}`，`reloadKey` 变化重建节点；`MarkdownPreview.tsx`——外层 `flex-1 min-h-0 overflow-y-auto` + `MarkdownBody variant="document" fileContext=…`；`MarkdownBody.tsx` 只加可选 `variant` / `fileContext`（缺省逐字不变）与 `fileContext` 下的 `urlTransform`（`data:` / `blob:` 图片 src 原样，其余走 `defaultUrlTransform`）：相对图片 → `momo-file` URL（路径部分解码一次后经 `lib/workspace-relative.ts` 归一，中文文件名单次编码）、标题生成唯一 slug id（`#` 锚点解码还原命中）、越界 / 绝对路径不渲染、远程图片按 CSP 不加载、外链走 `SafeAnchor`、`#` 锚点不拦、相对链接经 `onOpenFile` → `openFileAtPath`、其它 scheme 只 `preventDefault`；**解码后命中 scheme / 以 `//` 开头 / 空路径不渲染解码后的 `href`**（省略 `href`、`resolved = null`——终审 Important #1，`87b402e9`）；`SvgPreview.tsx`——`Blob` + `URL.createObjectURL` / revoke（内容变即重建、换内容复位失败态、卸载 revoke），失败态「SVG 无法显示」+ 路径；`ImagePreview.tsx`——`momoFileUrl`，失败态「图片无法加载」+ 路径（`ImageOff`）。
- **文件树空白区右键菜单**（`renderer/src/components/files/FileTree.tsx`、`FileContextMenu.tsx` 只订正注释）：空白区菜单加「打开所在目录」「复制路径」（路径恒工作空间根 `'.'`，复用 `revealInFolder` / `absolutePath` + `navigator.clipboard` + 失败 `alert`〔剥 Electron IPC 包装前缀〕；不出现针对条目级的操作）。
- **样式**（`renderer/src/styles/globals.css`）：`.editor-tab-scroll` 滚动条（高 4px / thumb `border-strong` / 圆角 2px / 轨道透明；刻意不写标准 `scrollbar-width`，否则整组禁用 4px WebKit 定值）；`.md-document` 文档排版（760px 列宽居中 / 内边距 `28px 32px 44px` / 正文 14px 1.75、h1–h3、段落、列表、引用、表格、代码块、行内 code、图片等定值来自 §5.14）。

### 防线

- **协议与注册**（`electron/tests/files/protocol.test.ts` 新，21 条）：常量 / 16 行（20 个扩展名）MIME 表 / CORS 集、`registerSchemesAsPrivileged` 与 boot 注册契约锁（读 `main/index.ts`）、GET 200 + MIME + nosniff + no-store（无 ACAO）、子目录多段、HEAD body null、缺省 method=GET、逐类型 MIME、内容通道读取（proxy 解密生效、direct `EENCRYPTED` → 403、读失败 500 不伪装 404）、CORS 作用域（`.js` `.mjs` `.woff2` 带 ACAO；`.json` `.css` `.png` 不带）、中文 / 空格 / `#` / `?` 编码段往返、拒绝矩阵（405 / 403 / 404 / 415 / 413——含 `..`、反斜杠、NUL、非法 percent、空段、越界、symlink 逃逸、`.git`、目录与缺失、> 50 MiB 稀疏文件）。
- **导航闸与 CSP**（`electron/tests/window-preview-nav.test.ts` 新，10 条）：预览上下文 .html 放行 / 外链 / 其它扩展 / `javascript:` 拒、嵌套 iframe 父链判定、非预览上下文不介入、目标 URL 防御、扩展名大小写、祖先链前缀、`window.ts` 注册 `will-frame-navigate` 并调 `isAllowedPreviewNavigation(chain, details.url)` 接线锁、叶子零 electron import、`renderer/index.html` CSP 两处 exact 且其余指令不含 `momo-file:`。
- **图片分支与跨进程契约**（`electron/tests/files/ipc.handlers.test.ts` 扩至 38 条）：图片 .png → `{kind:'image', size}` 且不读内容、超 20 MiB → `tooLarge`、恰好等于 20 MiB 仍 image、非图片扩展名二进制仍 binary / svg 仍 text、点开头隐藏文件不算扩展、`IMAGE_EXTENSIONS` 与上限常量导出；`renderer/src/lib/preview-kind.test.ts` 锁主进程 `IMAGE_EXTENSIONS` 与 renderer 同序同值；`renderer/src/lib/momo-file-url.test.ts` 锁 `MOMO_FILE_SCHEME` / `MOMO_FILE_HOST` 跨进程同值。
- **renderer 单源与 store**（`lib/momo-file-url.test.ts` 7、`lib/preview-kind.test.ts` 9、`lib/tab-scroll.test.ts` 8、`lib/workspace-relative.test.ts` 4、`lib/open-file-at-path.test.ts` 14、`stores/editor.store.test.ts` 扩至 32）：编码 / 保留字 / 丢弃空段与 `.` / 逐段 decode 往返；扩展名大小写、双后缀、目录名里的扩展名、Windows 反斜杠；滚动状态公式与 ±1 阈值、步长 0.8；相对路径归一 / 剥离 query 与 hash / 越界 / 绝对路径 / 反斜杠 / scheme；分派矩阵（text 普通 / image / binary / tooLarge 同 / 跨空间 / 抛 Error 与非 Error / 再次打开只激活）；store 的 previewKind / view 初始化、`openFile` 不带 opts 形状不变、已存在只激活、`setTabView` 正反与 no-op、`closeAllTabs` 只清当前分片、`renameTab` / `closeTabIfPath` 对预览 tab 生效。
- **编辑器与预览**（`CodeEditor.test.tsx` 19、`MiddlePanel.test.tsx` 29〔含 files 包装层 `min-w-0` 类名契约锁〕、`TabContextMenu.test.tsx` 6、`PreviewToolbar.test.tsx` 8、`PreviewPane.test.tsx` 8、`MarkdownPreview.test.tsx` 6〔含 D2 中文相对路径 / D3 标题 slug 与 `#` 锚点〕、`HtmlPreview.test.tsx` 4、`SvgPreview.test.tsx` 4、`ImagePreview.test.tsx` 4）：箭头仅溢出时渲染 / 80% 平滑 / 到端禁用 / 滚轮 preventDefault / 活动 tab scrollIntoView / 空态不残留箭头 / tab `shrink-0`；右击非激活 tab 不改激活、关闭 / 关闭所有与 dirty 确认框（取消 / 确认 / 无 dirty 直接清）；markdown / html / svg / 图片四类预览分发与预览↔源码切换、HTML dirty 提示与 ⌘S 保存后 iframe reload key 0→1、html 源码态保存不重载、图片 tab ⌘S 不调 `file.write`、`pendingFileNotice` 优先不回归、markdown 相对链接经 `onOpenFile` 打开；iframe sandbox 精确 `allow-scripts`、src 编码、reloadKey 重建节点 / 不变复用；svg blob 创建 / revoke / unmount / 失败态与复位；图片 src / onError / ImageOff 图标 / 换文件复位；预览工具条定值与 DOM 顺序（dirty 提示 → 刷新 → Segmented 最右；源码态 / md / svg 只剩 Segmented）。
- **文件树 / 消息 chip / 共用组件**（`FileTree.test.tsx` 扩至 33、`MessageBubble.test.tsx` 扩至 48、`MarkdownBody.test.tsx` 扩至 28〔含 D2 / D3 回归锁与终审 Important #1 解码后危险 scheme / 协议相对 / 空路径不渲染解码 `href` 的回归锁〕、`ViewSidebar.test.tsx` 扩至 18）：空白区菜单四项全在、`revealInFolder(ws, '.')` / `absolutePath(ws, '.')` + 剪贴板、两失败路径的 alert；消息 chip 的 ts / md / 图片 / 跨空间分片 / 失败置灰 / 同空间 binary 占位 / 跨空间 binary 置灰 / workspaceId 缺失；`MarkdownBody` 缺省外层类逐字不变、`variant="document"`、`fileContext` 下 img / a 的三态与锚点 / 相对链接 / 越界 / `javascript:`；`ViewSidebar.handleSelectFile` 六条；`MarkdownPreview` 标题 / 粗体 / `.md-document` / 相对图片 / 代码块；`globals.css` 与类名契约。

### 验证

- Task 2–14 逐个通过独立评审（均 0 Critical / 0 Important；Task 3 与 Task 12 各 1 轮 fix round）；Task 1 静态预览获负责人两轮确认（首轮反馈「预览和源码按钮放最右边」已并入 §5.11 / §5.14 与计划）；Task 13 旧容器示例类经控制器裁定以 §5.14 定值清单为准并改准（计划「执行期修订」）。
- **Task 15 全量门禁**（2026-12-25 在 `ace21df6` 上取数，先重建 `electron/dist` `electron/dist/main/index.js` 就绪、`vite build` 20.9s，两个 workspace 依次各跑一遍；原始输出 `.superpowers/sdd/2026-12-25-file-module-optimization/final-gate/`，gitignored）：build / typecheck / lint 退 0；electron **821 文件 / 10122 用例**〔817 文件 / 10101 用例通过、**1 文件 / 1 用例失败**、3 文件 / 20 用例为平台条件跳过；**唯一失败是环境级既有失败、非本分支回归**——`tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起（标记文件出现）`：`open -g -j` 探针返回 1、stderr `_LSOpenURLsWithCompletionHandler() failed with error -10669`；本分支对 `electron/src/main/sandbox/**` 与 `electron/tests/sandbox/**` 零改动（`git diff` 为空）、该测试与基线 `8b057c5b` 逐字相同、**沙箱外**直接 `open -g -j` 同一形态的临时 `.app`（/private/var/tmp、/private/tmp、家目录三处）也报同一错误、单文件连跑 3 次同红（24 passed / 1 failed）；不修改无关测试；较前值记录（`d941e037` 合并结果口径：818 文件 / 10079 用例）净增 3 文件 / 43 用例 = 本分支 +2 文件 / +37 用例〔protocol 21 + window-preview-nav 10 + ipc.handlers +6〕+ 基线漂移 +1 文件 / +6 用例〔`renderer-diagnostics.test.ts`，`e64910f4`〕〕；renderer **332 文件 / 5479 用例全绿**〔较前值记录（`d941e037` 口径：318 文件 / 5340 用例）净增 14 文件 / 139 用例 = 本分支 +13 文件 / +132 用例 + 基线漂移 +1 文件 / +7 用例（`renderer-error-forwarding.test.ts` 5 + `AgentStreamBubble` +2）〕；3 个改动 electron 测试文件（`tests/files/ipc.handlers.test.ts`、`tests/files/protocol.test.ts`、`tests/window-preview-nav.test.ts`）手工 eslint 0 errors / 0 warnings（renderer 改动在 `pnpm lint` 扫描面内）；真实库只读核对前后均 1 个工作空间；无孤儿 worker。
- **隔离真机验收（Task 16，2026-12-25，`momo-acceptance`，隔离实例 + mock 模型 + build 产物直启）**：45 个测试点 pass 41 / fail 4 / blocked 0 / n-a 0——Step 1（空白区菜单）、Step 3（tab 右键与确认框）、Step 4 的 html / svg / 图片 / 工具栏、Step 5（消息 chip）、Step 6（存量锚）、Step 7（安全冒烟：`fetch` 在 scheme 层被拒、403、顶导航、父 DOM、嵌套 iframe 导航闸）、Step 8（隔离与真实库只读一致）逐项通过；查出本分支 3 条缺陷 D1（P1，Step 2：多 tab 溢出滚动不生效——`CodeEditor` 外层 flex 容器缺 `min-w-0`，被 `shrink-0` tab 撑到 2501px；修 `7bd77385`，`CodeEditor.tsx` 三处 + `MiddlePanel.tsx` files 包装层补 `min-w-0` 并加类名契约锁）、D2（P1，Step 4 md：中文相对图片 / 相对链接失效——上游 percent-encode 后二次编码 / 按编码串查盘；修 `fd246905`，路径部分解码一次再解析 / 单次编码）、D3（P2，Step 4 md：`#` 锚点不滚动——标题无 slug id；修 `fd246905`，remark 插件生成唯一 slug id）。报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report.md`（gitignored）。
- **定点复验（recheck，2026-12-25）**：23 个测试点 pass 22 / fail 1 / blocked 0 / n-a 0——D1（R1–R6）/ D2（R7–R9）/ D3（R11–R13）全部闭环、冒烟（R14–R21）与隔离收尾（R22）无回退；唯一 fail 是 **D4（P1，门禁回归）**：`fd246905` 的 `MarkdownBody.test.tsx` 取 `getByRole('link').href` 报 TS2339 → `pnpm build` / `pnpm typecheck` 退 2。修复 **`12d2a638`**（测试锚点 href 断言类型；根 typecheck / build 复核退 0、目标测试 33/33 绿）。验收修复环内运行时代码自 `fd246905` 起未变（终审 Important #1 `87b402e9` 另动 `MarkdownBody.tsx`；复验以 `vite build` 直出产物验证运行时，修 D4 后已重取正常 `pnpm build`）；报告 `.omo/qa-reports/2026-12-25-file-module-optimization/report-recheck.md`（gitignored）。
- **整分支终审（`8b057c5b..12d2a638`）**：With fixes——**0 Critical / 2 Important**（8 Minor 与 deferred-minor 分诊：仅「解码后命中 scheme 的 href 渲染活字面量」这条升格必修，其余留后续）。**终审修复波**：Important #1 `87b402e9`——`MarkdownBody` 的 `FileContextAnchor` 解码后命中危险 scheme / 以 `//` 开头 / 空路径时不渲染解码后的 `href`（省略 `href`、`resolved = null`；此前 `javascript%3Aalert(1)` 等会被解码回活字面量，非主键点击经 `setWindowOpenHandler → shell.openExternal` 可达）+ `MarkdownBody.test.tsx` 回归锁（`javascript%3Aalert(1)` / `file%3A%2F%2F%2Fetc%2Fpasswd` / `some-registered-scheme%3Ax` / `%2F%2Fevil.example`）；Important #2 本轮文档回填与最终 HEAD 门禁（`fetch` 机制措辞改准、MIME 16 行 = 20 个扩展名、任务复选框、基线指代）。
- **终审修复波后门禁**（2026-12-25 在 `87b402e9` 上取数，先重建 `electron/dist`（16:07）与 `renderer/dist`（16:07）；原始输出 `.superpowers/sdd/2026-12-25-file-module-optimization/final-review-fix-gate/`，gitignored）：build / typecheck / lint 退 0；renderer **332 文件 / 5495 用例全绿**〔较 Task 15 的 5479 多 16 条：D1 / D2 / D3 修复回归锁 + 终审 Important #1 1 条〕；electron 全量**沿用 Task 15 记录**（**821 文件 / 10122 用例**，1 文件 / 1 用例环境级既有失败 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 允许：同一探针应用被拉起`，3 文件 / 20 用例平台条件跳过）——electron 生产代码自 `ace21df6` 后无改动（`git diff ace21df6..HEAD -- electron/src electron/resources` 为空）；3 个改动 electron 测试文件（`tests/files/ipc.handlers.test.ts`、`tests/files/protocol.test.ts`、`tests/window-preview-nav.test.ts`）手工 eslint 0 errors / 0 warnings；真实库只读核对前后均 1 个工作空间；无孤儿 worker。
- **合并门禁**（2026-12-25 在合并结果 `5ffd9a28` 上取数——含本分支 22 个提交〔终审修复波 `87b402e9` + 文档 `d2e832f2`〕与 main 侧同期 alpha.104（`feat/agent-task-update-cancel`，合并 `4b69872a` / 打包 `f86c0c83`，`AGENTS.md` 关键文档两行与 `CHANGELOG.md` 本节同区域冲突已合解、代码零冲突）；三处版本号升至 `2.1.0-alpha.105`；先 `pnpm build` 重建 `electron/dist` 与 `renderer/dist`，两个 workspace 依次各跑一遍；原始输出 `.superpowers/sdd/2026-12-25-file-module-optimization/merge-gate/`，gitignored）：`pnpm build` / `pnpm typecheck` / `pnpm lint` 退 0；electron **826 文件 / 10207 用例**〔822 文件 / 10186 用例通过，**1 文件 / 1 用例失败 = 同上既有环境问题** `tests/sandbox/seatbelt-behavior.darwin.test.ts › 打开外部应用 … 允许：同一探针应用被拉起`（`expected 1 to be +0`），3 文件 / 20 用例平台条件跳过；较 main 前值（`f86c0c83` 的 824 文件 / 10170 用例）净增 2 文件 / 37 用例 = 本分支 protocol 21 + window-preview-nav 10 + ipc.handlers +6〕；renderer **332 文件 / 5495 用例全绿**〔较 main 前值（`f86c0c83` 的 319 文件 / 5347 用例）净增 13 文件 / 148 用例〕；3 个改动 electron 测试文件（`tests/files/ipc.handlers.test.ts`、`tests/files/protocol.test.ts`、`tests/window-preview-nav.test.ts`）手工 eslint 0 errors / 0 warnings；真实库只读核对前后均 1 个工作空间；无孤儿 worker。

### 已知限制与待负责人

- **已知限制**（设计 §8 有全表）：HTML 预览显示磁盘版本（tabs 的 content 是打开时快照；改源码未保存有 dirty 提示、保存后自动重载）；HTML 页内外链点击无反应（子 frame 导航闸一律挡），工作空间内 `.html` 相对链接可在 iframe 内跳转（tab `filePath` 不变、切源码仍显示原文件）；本地音视频不播（协议白名单不含、无 Range）；预览页面可访问外网（与浏览器一致）；md 预览远程图片不加载（裁定 11，应用 CSP `img-src` 不含 http(s)、与聊天正文一致，要放开需另行裁定）；HTML 页 `fetch` / XHR 对 `momo-file:` 在 scheme 层被拒（`supportFetchAPI` 不开，`fetch('./app.js')` 同样抛），JSON 模块导入缺 ACAO 仍被挡（ACAO 只为 ES 模块脚本与本地字体服务，裁定 12）；协议无请求方绑定（知道别的工作空间 id 可预览其白名单静态资源，随机 UUID 无从枚举、跨源内容读不出，裁定 13）；无文件监听（HTML 有刷新按钮，md / svg 需重开 tab）；无缩放 / 旋转 / 平移 / 分屏 / 导图；超限——md / html / svg > 2 MiB 或图片 > 20 MiB 走占位卡、协议单文件 > 50 MiB 413；md raw HTML / 数学公式 / mermaid 不渲染；默认视图不持久化（已打开的 tab 上再点同一文件只激活、保留切过的视图）；✕ 单个关闭不提示未保存（只有关闭所有在有 dirty 时确认）。
- **已验证**：Task 16 隔离真机验收已执行（pass 41/45 → D1–D4 修复 `7bd77385` / `fd246905` / `12d2a638` → 定点复验 pass 22/23，D1–D3 全闭环、D4 门禁回归已修；详见「验证」）；终审修复波已落地（Important #1 `87b402e9`、Important #2 本回填）。
- **待负责人 / 未验证**：**Windows 实机未验**（路径编码段 / 反斜杠沿用 `WorkspaceFS` 跨平台语义）；**遗留 Minor**（Task 2–14 评审台账）全表见消费面矩阵「W5 备注 · 遗留 Minor」——整分支终审已分诊：仅解码后 scheme href 升格必修并已修（`87b402e9`），其余留后续，含 Task 3 生产默认 `getWorkspaceFs` 分支无单测 / 405 缺 `Allow` / 错误响应无 `no-store`、Task 4 段校验双源、Task 7 `MessageBubble.openInEditor` 无 try/catch、Task 13 刷新按钮 `size="sm"`+`h-7 w-7` 覆盖组合与 dirty 提示无 `shrink-0/nowrap`、Task 14 普通文本无工具栏断言缺等；全量门禁唯一失败 `seatbelt-behavior.darwin.test.ts` 是环境级既有失败、待环境恢复（不是本分支改动）。
## [未发布] — agent 修改与取消看板任务（alpha.104 打包；agent 能改已有任务、能指派、能取消，不再重复建）

`2.1.0-alpha.104`。本次打包覆盖 12-25 实施的这一批特性（agent 修改与取消看板任务）；账本就是本节。分支以 `--no-ff` 并入 main（合并提交 `4b69872a`，无冲突）后在合并结果上重取了全量门禁，数字见下文「验证」的「合并门禁」一条。

依据 spec `docs/specs/2026-12-24-agent-task-update-cancel-design.md`（负责人裁定 U1–U3、设计者裁定 D1–D12、附录 B 为 Builder Check 修订 B1–B9 与 Q-1；已知限制见其 §10）与计划 `docs/plans/2026-12-24-agent-task-update-cancel.md`（11 个任务）。分支 `feat/agent-task-update-cancel`（基线 `main@da890ea3`，代码提交 `b8f81c1b` … `508c5fdd`〔含终审修复波 `508c5fdd`〕，其后为文档回填）。消费面矩阵 `.omo/feature-matrices/2026-12-24-agent-task-update-cancel.md`（gitignored；W1–W4 已完成、W5 待真机验收回填）；执行台账 `.superpowers/sdd/2026-12-24-agent-task-update-cancel/progress.md`（gitignored）。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.103`）。** 背景（实录）：agent 用 `create_task` 建了一串没带指派的草稿任务，负责人说「委派 xxx 去完成 T-YYY」时 agent 没有任何工具能改 T-YYY，只能再建一条带指派的新任务——看板上留下重复。要点、反目标与已知限制见 `AGENTS.md`「架构关键点」的「agent 修改与取消看板任务」。

### 改动

- **两个能力工具**（`electron/src/main/agent/tools/task-tools.ts`）：`update_task` / `cancel_task` 进 `getDefs()` / `TASK_CATALOG_META` / `handles()`，类目「任务」、`tier` 缺省即 capability、`defaultOn: false`、`riskNote: '任务板状态变更'`、不弹确认卡；`ALL_BUILTIN_TOOLS` 64 → 66；`create_task` 描述末尾补一句「已有任务要改指派对象或内容（或要取消）用 update_task / cancel_task，不要用 create_task 重复创建。」；两个工具描述写明何时用、`queue` 三种写法、分档摘要、验收方式与执行位置改不了、换人 = 先取消再新建；执行分支在非 fork 环境动态 `import('./agent-task-edit')`（不静态 import——它静态依赖 `task/lifecycle.ts` 会成环、且子进程静态图不得混入主进程入口），本轮无 `source=user` 待办挂靠时附 `SIDEEFFECT_UNLINKED_WARNING`（与 `create_task` 同款）。
- **主进程执行与校验单源**（`electron/src/main/agent/tools/agent-task-edit.ts`、`task/update-service.ts`、`task/targets.ts`、`task/executor.ts`、`task/ipc.handlers.ts`）：`agentUpdateTask` / `agentCancelTask` 在主进程执行（三个新叶子都不 import electron）；`task:update` handler 的校验主体抽成 `update-service.ts` 的 `applyTaskUpdate`（连同 `assertBoardGroupValid` / `assertNotDispatchRow` / `isCrossNodeRouting`，界面通道行为逐字不变、既有测试不改全绿）；executor 的私有 `validateTarget` 抽成 `targets.ts` 的 `taskTargetError`，新增「目标会话不属于本工作空间」判据（D11），executor 与 agent 入口同调。
- **`update_task` 分档、白名单与写路径**：按任务阶段分档（D5）——`draft` / `assigned` 全部可改字段（**Q-1 保持宽**：排队中的任务 agent 全字段可改，比界面宽；界面自 `assigned` 起锁定编辑、本次不动）；`session_queued` / `in_progress` / `waiting_human` / `paused` 只许 `title` / `priority` / `deadlineAt`（按键判、不看值）；`submitted` 不可改、agent 不可取消（界面可取消，有意例外）；终态不可；`pending` 与执行位置非本机 / `delegationId` 非空 / `delegationRole` 非空整体拒绝（D7），`origin='dispatch'` 簿记行与已归档任务拒。可改 12 键（`title` / `description` / `priority` / `deadlineAt` / `scheduledAt` / `recurrenceRule` / `groupId` / `dependsOn` / `parentTaskId` / `assigneeAgentId` / `targetTeamId` / `targetSessionId`）；`status` / `acceptancePolicy` / `autoAccept` / `routing` 各带原因拒绝，白名单外一切键整笔不落。三个指派键替换语义（传任一即替换、没传的另两个清空；`null` 清空），非草稿清空指派拒（D6）；指派对象写前校验存在且属于本工作空间（D11），失败时列出当前可指派对象，再走 `applyTaskUpdate` 的插件可用性闸；分组三重校验先于任何写、父子与依赖走 `setTaskRelations`（自带存在性与环检测）——关系 → 分组 → `applyTaskUpdate` 同一事务、任一失败整笔回滚（关系写排最前，回滚不通知调度器）。
- **入队与取消**：草稿 + 有指派对象 +（本次带了指派键，或显式 `queue: true`）且非 `queue: false` → `executeMove(id, { column: 'assigned', groupId })`（看板拖进排队中的单点，首跑对齐与 `enqueueTask` 同源）；依赖未完成留草稿、`queued: false` 并带 `note`；返回体带任务行关键字段 + `queued` + `note?` + 规则非空时 `schedule` 回显；取消走 `cancelTask(id)`（`markTaskCancelled` → 中止执行 → 落定在途派发链 → `notifyExecutor`），不直写 status；不另加归档闸（同界面 `task:cancel`）。
- **桥两端成对**（`agent/tools/task-ipc-bridge.ts`、`agent/agent-runner.ts`）：`op` 并集增 `update_task` / `cancel_task`（`requestUpdateTask` / `requestCancelTask`，超时 30 秒沿用）；`routeTaskOpToChild` 增两个分支经动态 `import('./tools/agent-task-edit')` 调主进程入口；载荷带 `workspaceId`。
- **预置、迁移与存量**（`electron/resources/agents/general-assistant.yaml`、`storage/migrations/099_momo_task_edit_tools.ts`、`storage/migrations/index.ts`、`electron/resources/skills/create-agent/references/tool-catalog.md`）：内置助手默认工具加两项（版本 2.6.0 → 2.7.0）；迁移 099 整列替换内置助手默认工具（66 项）；`create_agent` 的工具速查表补两行；**存量自定义智能体不自动加**——要给已有智能体勾上两个新工具，否则它仍只能新建。
- **D12 不挂伴随**：`renderer/src/lib/tool-companions.ts` 的 `ROW_COMPANIONS` 零改动（仍只有 `create_task → list_delegation_targets`）、能力面板零改动；两个新工具在「任务」类目各占一行，不带伴随。
- **终审修复波**（2026-12-25，提交 `508c5fdd`）：**D11 团队归属**——`agent/team.ts` 导出 `getTeamWorkspaceId`，`targets.ts` 的 `taskTargetError` 对团队改判「存在 + 属于本工作空间」（不存在仍「目标团队已解散」、属别的工作空间报「目标团队不属于本工作空间: …」），去掉 assignee 分支提前返回（其余目标列仍逐列校验）；**指派三选一互斥闸**——`agentUpdateTask` 对归一后多个非空指派键抛人话错误「指派对象只能指定一个：assigneeAgentId / targetTeamId / targetSessionId 三选一」（零写入，不暴露 SQLite 触发器文案）；`queue: true` 但无指派对象 → 不入队 + `note` 说明缺什么；`agentCancelTask` 工作空间拒绝文案改「不能取消」（update_task 保持「不能修改」）；外层事务改 `.immediate()`（BEGIN IMMEDIATE，防先读后写的 `SQLITE_BUSY_SNAPSHOT`；嵌套 `setTaskRelations` 降级 SAVEPOINT）；锁补强——`task-tools-context.test.ts` 加 `update_task` / `cancel_task` 的 `workspaceId` 只认 `ToolContext` 消费面锁（W3），`task-edit-source-lock.test.ts` 加判定体正锚与任意前缀静态导入 / re-export 扫描。

### 防线

- **`tests/agent/tools/agent-task-edit.test.ts`**（56 条）：守卫与白名单（不存在 / 别的工作空间 / 派发链簿记行 / 已归档 / 跨节点四判据 / 白名单五类拒绝 + 零写入）、分档矩阵（`draft` / `assigned` / 已开工四态 / `submitted` / 终态）、基础字段类型与边界、指派对象替换语义与存在归属（含候选清单、已停用插件目标；修复波补跨空间团队拒绝与三选一互斥零写入）、分组与关系同事务回滚、入队三分支（`queue` 缺省 / `true` / `false`、依赖未完成 `note`、`queue: true` 无目标 `note`、cron 首跑对齐与 `schedule.nextRuns` 从对齐后起算、`schedule` 回显）、取消分档（在跑可取消、待验收 / 终态 / 跨节点 / 派发链 / 别的空间拒〔「不能取消」〕、走 `cancelTask` 单点 spy）。
- **`tests/agent/tools/task-tools-edit.test.ts`**（5 条）：目录元数据与顺序、描述锁、`execute` 两条工具（挂靠警示、`queue` 类型校验、真落库）、`cancel_task` 真落库。
- **`tests/agent/tools/task-tools-context.test.ts`**（+3 条）：`update_task` / `cancel_task` 的 `workspaceId` 只认 `ToolContext`（args 里的 `workspaceId` 对跨空间任务不作数、对本空间任务按不支持字段拒、取消照常按 ctx）。
- **`tests/task/targets.test.ts`**（7 条）：`taskTargetError` 判据（成员 / 团队不存在 / 团队属别的工作空间 + assignee 通过不早退 / 会话归属 / 三目标全空，各含截断文案）。
- **`tests/agent/tools/task-ipc-bridge.test.ts`**（+2 条）与 **`tests/agent/agent-runner.test.ts`**（+1 条）：两新 op 往返 / 失败透传 / 路由真落库。
- **`tests/storage/099-momo-task-edit-tools.test.ts`**（6 条）与既有迁移 / 内置锁测试更新：099 升级（64 → 66 顺序）、非目标行零改动、重放幂等、冻结名单与 `ALL_BUILTIN_TOOLS` 一致、099 末位哨兵、YAML 2.7.0 / 默认工具一致；074 系等 8 个末位哨兵改指 099、内置版本锁改指 2.7.0（新事实更新，非放宽）。
- **`tests/agent/tools-catalog.test.ts`**：全集 64 → 66 并断言含两新工具；**`tests/agent/tools/task-edit-source-lock.test.ts`**（5 条源码读取型锁）：`agent-task-edit.ts` 不直写 status（无 `transitionTaskStatus`、无 `updateTask(…status`）、判定体正锚（同一判定体能检出 `updateTask(id, { status: 'x' })` 违规样本与 re-export / 任意前缀路径导入样本，防退化成恒空）、`task-tools.ts` 只动态 import `agent-task-edit`（静态 import / re-export 扫描放宽到任意前缀路径）、`agent-task-edit.ts` / `update-service.ts` / `targets.ts` 不 import electron、`ROW_COMPANIONS` 不含两新工具（D12）。
- **既有界面通道测试一个不改全绿**（`task:update` 抽取等价的最强锁）。

### 验证

- 任务 1–10 逐个通过独立评审（0 Critical / 0 Important，Minor 处置见执行台账，其中 Task 5 经一轮修复）。
- **全量门禁**（2026-12-25 终审修复波之后在 `508c5fdd` 上取数、先重建 `electron/dist`（`electron/dist/main/index.js` 13:03:00），两个 workspace 依次各跑一遍；证据 `.superpowers/sdd/2026-12-24-agent-task-update-cancel/final-fix-gate/`，gitignored）：`pnpm build` / `pnpm typecheck` / `pnpm lint` 退 0；`cd electron && npx eslint` 本次改动的 4 个测试文件 0 error / 0 warning；`cd electron && node scripts/test.mjs`：**824 文件 / 10170 用例——820 文件通过 / 10149 用例通过，1 文件 / 1 用例失败，3 文件 / 20 用例平台条件跳过**；`cd renderer && pnpm vitest run`：**319 文件 / 5347 用例全绿**（本分支不改 renderer 源码）。唯一失败是**既有环境问题、非本分支回归**：`tests/sandbox/seatbelt-behavior.darwin.test.ts › 打开外部应用（2026-12-24 设计 §5.2）› 允许：同一探针应用被拉起（标记文件出现）——证明探针有效`（`runOpenProbe(true)` 退出码 1 而非 0）——本分支零改动 sandbox 文件，单文件 3/3 同样失败，且宿主直接 `/usr/bin/open -g -j <探针 app>`（不经 sandbox-exec）也复现 `_LSOpenURLsWithCompletionHandler() failed with error -10669`（LaunchServices 在本环境不能拉起临时目录下的探针应用），该测试来自 2026-12-24 已合入的「打开外部应用」分支。两条已知计时偶红（`process-registry` kill-by-port、`runtime-loop-guard-bg-read` 带等待读取）本次未红。较修复波前（`c6ab9a3c` + 文档：10162）净增 8 用例：`agent-task-edit.test.ts` 53 → 56、`targets.test.ts` 6 → 7、`task-tools-context.test.ts` 5 → 8、`task-edit-source-lock.test.ts` 4 → 5。修复波前的取数（`c6ab9a3c` + 未提交锁与文档上）：electron 824 文件 / 10162 用例（10141 通过 / 1 失败 / 20 跳过）、renderer 319 / 5347 全绿。
- **合并门禁**（2026-12-25 在合并结果 `4b69872a` 上取数——含本分支 13 个提交〔终审修复波 `508c5fdd` + 文档 `9b6bf2bf`〕与 main 侧同期的 2 个纯文档提交〔文件模块优化设计稿与计划〕，无合并冲突；三处版本号升至 `2.1.0-alpha.104`；先 `pnpm build` 重建 `electron/dist`，两个 workspace 依次各跑一遍）：`pnpm build` / `pnpm typecheck` / `pnpm lint` 退 0；electron 824 文件 / 10170 用例（820 文件 / 10149 用例通过，1 文件 / 1 用例失败 = 同上既有环境问题 `tests/sandbox/seatbelt-behavior.darwin.test.ts › 打开外部应用 … 允许：同一探针应用被拉起`（`expected 1 to be +0`），3 文件 / 20 用例跳过）；renderer 319 文件 / 5347 用例全绿。

### 已知限制与待负责人

- **已知限制**（设计 §10）：看板不实时刷新（没有「任务已变更」推送，沿用进入时拉取 / 详情 5 秒轮询）；执行者取消自己正在执行的任务会连当前一轮一起中止、工具结果回不去；agent 发起的取消在途派发链回执按「用户取消」措辞；无修改留痕（工具调用卡片在会话时间线里可见）；并发编辑后写覆盖先写；分档与界面有意不一致（agent 在 `assigned` 仍可全改，界面自 `assigned` 起锁定；界面对 `submitted` 可取消、agent 不可）；换人重建（取消 + 新建）会丢 `deadlineAt` 与父任务关系（`create_task` 没有这两个入参）；`create_task` 传不存在的指派对象仍会建成后在 executor 处落 `failed`（本次只给 `update_task` 加了存在性校验）；设计 §10 的后续候选（`create_task` 补存在性校验 / `deadlineAt` / 父任务入参、`task:changed` 推送、修改留痕、在跑任务原地换人、跨节点行支持）不在本次范围。
- **待负责人**：隔离真机验收（设计 §11 的十项）；真实模型下面对「委派 xxx 去完成 T-YYY」是否选 `update_task` 而不是 `create_task`（mock 不可验）；Windows 实机；消费面矩阵 W5 待真机验收回填。

## [未发布] — 沙箱「打开外部应用」同意机制（alpha.103 打包；macOS 沙箱默认不让沙箱内的命令请系统在沙箱外启动应用，用户可经设置开关或申请卡整体放行）

`2.1.0-alpha.103`。本次打包覆盖 12-24 实施的这一批特性（沙箱「打开外部应用」同意机制）；账本就是本节。整分支终审的修复波（含复审四条 Minor 订正）之后在并入 `origin/main`（alpha.102 + 任务执行会话界面开放）的合并结果上重取了全量门禁；待负责人项见下文「已知限制与待负责人」。

依据 spec `docs/specs/2026-12-24-sandbox-open-external-consent-design.md`（附录 A 为 Task 1 探针结论、附录 B 为独立评审修订 R1–R3 与实施期修订、附录 C 为预览与定值 11 条；已知限制见 §10）与计划 `docs/plans/2026-12-24-sandbox-open-external-consent.md`（12 个任务）。分支 `feat/sandbox-open-external-consent`（2026-12-24，设计并实施，产品代码提交 `9799edc4` … `b411a3a1`）；消费面矩阵 `.omo/feature-matrices/2026-12-24-open-external-consent.md`（W1–W4 已完成、W5 已按真机验收回填；gitignored）；执行台账 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/progress.md`（gitignored）；静态预览 `.omo/previews/2026-12-24-open-external-consent.html`（gitignored）已获负责人确认，定值清单 `preview-values.md`。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.101`）。** 背景：沙箱「默认放行、只拒核心」之后，四条核心都建立在「命令留在沙箱里」这个前提上，但 macOS 的应用启动由 LaunchServices 代办——沙箱内 `open` 只是发一个请求，被启动的应用运行在沙箱外。2026-12-24 实测：9 行 `Info.plist` + 3 行 shell 脚本的本地 `.app`，沙箱内 `open` 2 秒内脚本在沙箱外以用户身份运行、写进沙箱里写不进去的目录、没有任何对话框（E1–E2）；`code .` 这类命令行失败时没有任何输出（E9）。本设计是上游 `2026-12-19-sandbox-default-allow-core-deny-design.md` §12 与附录 B 的 B12 第 10 条「`open` 与 LaunchServices 是否拦截待负责人定」的裁定（已就地加注）。要点与反目标见 `AGENTS.md`「架构关键点」。

### 改动

- **沙箱规则（macOS）**（`sandbox/types.ts`、`sandbox/policy.ts`、`sandbox/macos.ts`）：`ShellSandboxPolicy` 新增 `allowOpenExternal: boolean`（默认 `false`）；`renderSeatbeltProfile` 未允许时在 `(deny appleevent-send)` 之后、network 规则之前追加三条 `(deny mach-lookup (global-name …))`——`com.apple.coreservices.quarantine-resolver`、`com.apple.lsd.mapdb`、`com.apple.lsd.modifydb`（`OPEN_EXTERNAL_DENY_SERVICES`，Task 1 探针定稿：最小充分集是前两个、第三条按「只增不减」保留）；允许时一条都不写。核心清单新增第五条「**别替沙箱外出面启动**——系统的应用启动服务默认拒；用户同意（设置开关或申请卡）后放行」，是第一条可由用户同意放开的核心；原则锁不变（新增全是 deny 行）。`buildBwrapArgs` 不消费该字段（Linux 无对应机制，不对齐 +1）。
- **状态与有效态**：全局新键 `global_settings.sandboxOpenExternalPolicy`（`'request'` 默认 / `'always'`，读时懒迁移照 `writePolicy`、脏值收敛为 `'request'` 并写回，`crud.ts` 不给默认值）+ 会话键 `kv_store` 的 `sandbox_open_grant_session_<聊天会话 id>`（值 `'1'`，`sandbox/open-grant.ts`）；有效态单点 `handleNetTrustOp`（全局 `'always'` ∪ 会话授权，会话经 `resolveStreamOwner` 解析、子链同会话；终审修复波起抽成 `sandbox/open-state.ts` 的 `isOpenExternalAllowed`，与 `open-external.ts` 共用），经既有 `net-trust-op` 桥随每条 bash 命令下发（`effective` 载荷可选字段 `openExternal`，子进程规范化 `=== true`；旧主进程缺字段 → `false`、新主进程配旧子进程忽略；查询失败 → `false`）；允许时结果 `sandbox:` 行 tag 末尾追加 `/open`（未允许时 tag 逐字不变）；插件 `run_js` 通道（`resolveSandboxedSpawn`）只跟随全局 `'always'`。
- **申请工具 `request_open_external`**（`agent/tools/open-external-tools.ts`、`open-external-bridge.ts`，仅 darwin 有定义）：**不进工具目录全集**（评审修订 R1——`ALL_BUILTIN_TOOLS` 仍 64 项、`tools:getCatalog` 不含它、迁移与内置 YAML 零改动），独立登记于 `platformModules()` 并在 `buildSpawnOpts` 恒注入启动白名单（排在失效引用过滤 `dropUnknownToolRefs` 之后）——对所有角色恒可见恒授权，单 agent 会话也能用，子 agent 发起的申请照常弹卡；`target` 1–200 码点、`reason` 可选 ≤ 300 码点，只用于卡片展示、不参与授权判定。
- **主进程申请处理**（`sandbox/open-external.ts` + 零依赖协议叶子 `open-external-protocol.ts`，`electron` API 经 `loadElectronApis` 惰性取用）：处理顺序照设计 §5.4（非 darwin → 不弹卡回 `not-applicable`；全局 / 会话已经允许不再弹卡；只读委派会话拒绝不弹卡；登记在途并向全部窗口广播卡片，10 分钟未答复按拒绝）；先到先得（已结算的 `requestId` 再来的答复 `skipped`）；没有可用窗口、请求方运行时退出均按拒绝；同一运行时且同一聊天会话的新申请把旧卡按拒绝结算（`superseded`），跨会话 / 跨运行时排队不取代；两条落地前复核（挂卡期间全局已变 `'always'` → 三个按钮任选都回 `allowed/always/already`、不写第二份状态；选「本会话允许」时会话已不存在 → 不写键、回 `session-gone`）；申请与裁决只记 info 日志、不落消息行。新 IPC `sandbox:listOpenGrants` / `sandbox:revokeOpenGrant`。
- **给 agent 的说明、标记与提示**（`agent/tools/sandbox-open-hint.ts` 叶子、`shell-tools.ts`、`shell-background.ts`、`shared/sandboxed-exec.ts`）：`bash` 描述的 darwin 事实段追加申请指引一句（同时陈述两种状态，linux / win32 逐字不变）；未允许且命令输出命中 `OPEN_DENIED_SIGNATURES`（六条，Task 1 探针定稿）时在结果末尾追加固定提示 `OPEN_EXTERNAL_HINT`（前台 / 显式后台握手 / 后台命令结束后的读取三处，`openHintDelivered` 保证同一命令只附一次），已允许时不追加；`run_js` 通道在 `stderr` 尾部附只指向设置的变体。
- **界面**（P1 变更，预览获负责人确认后落码，定值照 `preview-values.md` 与设计附录 C 的 11 条取值）：申请卡 `OpenExternalRequestCard` + `stores/open-external.store.ts`（三按钮「拒绝 · 本会话允许 · 永久允许」、「本会话允许」为主按钮、范围说明用警示框、`canSession=false` 时禁用并在按钮下方常驻一行小字、先进先出队列一次只显示最早一张、过期清扫）；`SandboxSettingsPanel` 新增「打开外部应用」一组（两项单选、选「始终允许」先过二次确认、非 macOS 只禁用圆点并写「仅 macOS 生效」）与独立成组的「已允许的会话」（列出标题 + 撤销按钮，空态「暂无」）；卡片结算后主进程广播撤回事件（`open-external:settled`）→ 界面队列 `withdraw(requestId)` 任意位置撤卡、`settledSeq` 递增 → 已打开的设置页自动重拉 `getState` / `listOpenGrants`（不依赖窗口焦点，保留 focus 重拉；终审修复波）。
- **清理与远端**：会话授权随写授权挂在 `clearSessionGrants` 上——删会话、删工作空间、hub 只读委派建立三处同时清；只读委派会话里申请一律按拒绝处理、不弹卡（复用 `isReadonlySession`）；卡片只在执行节点的窗口弹出。
- **整分支终审修复波**（2026-12-24，代码提交 `ff91f81f`；终审结论 With fixes：0 Critical / 2 Important / 7 Minor；Important 1–2 与 Minor 1–5 落地、其余停靠台账）：**I1** 新增主进程 → 界面撤回通道 `open-external:settled`（载荷 `{ requestId }`；协议叶子 / preload `onOpenExternalSettled` / `types.d.ts` 镜像 + 契约锁），在 `settle` 统一出口向全部窗口广播（正常答复 / 超时 / 运行时退出 / 被取代全覆盖；未入在途表的路径不广播），取代改为先结算旧卡并广播撤回、再广播新卡；界面队列新增 `withdraw(requestId)`（任意位置撤卡、不存在 no-op）、`App.tsx` 订阅；**I2** `open-external.store` 新增结算信号 `settledSeq`（`replyOpenExternal` 成功含 `skipped` 与 `withdraw` 生效时递增），`SandboxSettingsPanel` 订阅它重拉 `getState` / `listOpenGrants`（保留 focus 重拉、补 `getState` 的 `.catch`）；**M2** `broadcast` 逐窗口 `try/catch`（`live` 不含失败窗口）、`runtime-spawner.ts` 的 `void handleOpenExternalRequest(...)` 补 `.catch(warn)`；**M3** 有效态判定收成零依赖叶子 `sandbox/open-state.ts` 的 `isOpenExternalAllowed`（`network-trust.ts` 与 `open-external.ts` 共用，不引入导入环），落地前复核在会话已授权时回 `allowed/session/already`、不重写 `updated_at`；**M4** `replyOpenExternal` reject 时原申请插回当前队首之后（不覆盖新卡、仍可重答）；**M5** 失败原因清单与判定函数提到协议叶子（`OPEN_EXTERNAL_FAILURE_REASONS` / `isOpenExternalFailureReason`，子进程桥与主进程共用）、`spawn-helpers-tools.test.ts` 改用 `REQUEST_OPEN_EXTERNAL_TOOL_NAME`；**M1** 设计稿附录 B.2 补实实施期修订、§5.4 结算纪律与 §5.6 设置页补句、§10 加 A12 缺陷 D1（待负责人定级）条。

### 防线

- **Task 1 探针**（真实 seatbelt + 仓库渲染的 profile，`HOME` 指到临时目录；结论写回设计附录 A）：三服务必要性（最小充分集 `Q+M`、`D` 按只增不减保留）；旁路矩阵 21 项挡住且各有开对照（`open` 各形态 / 脚本与编译 `.app` / `NSWorkspace` 两种接口与 `LSOpenCFURLRef` / JXA / `osascript tell application` 与 `open location` / Python `webbrowser` / `automator` 补测）；误伤清单 44 条关 / 开退出码逐条一致（含 `git` / `node` / `python3` / `curl` / `xcodebuild` / `swift` / `vite` / `tsc` / 沙箱内 Electron）；签名清单六条定稿。
- **沙箱规则**（`tests/sandbox/policy.test.ts`、`macos.test.ts`、`seatbelt-behavior.darwin.test.ts`）：拒绝服务清单形态锁与顺序、未允许时三条 deny 恰在且位于 `(deny appleevent-send)` 之后 network 规则之前（两种写域各一）、允许时一条都没有、两份 profile 快照、原则锁不变；真内核行为锁「未允许 `open` 探针应用不被拉起 / 允许被拉起」（探针应用在临时 HOME 下生成，带阳性对照）。
- **会话授权与清理**（`tests/sandbox/open-grant.test.ts`、`hub/delegation-ports.test.ts`、`storage/workspace-teardown.test.ts`、`storage/sessions-repo.test.ts`）：读 / 写 / 清 / 列与空输入；三处清理点各删掉会话授权键，拆除失败回滚一并断言。
- **有效态与桥**（`tests/sandbox/settings.test.ts`、`network-trust.test.ts`、`resolve-spawn.test.ts`、`sandboxed-spawn.test.ts`、`tests/agent/tools/net-trust-bridge.test.ts`、`shell-net-trust.test.ts`、`ipc.handlers.test.ts`）：缺失 / 脏值懒迁移写回；全局 / 会话 / 子链同会话 / 会话解析失败四种取值；旧主进程缺字段 → `false` 的混跑锁；`/open` 标记仅在允许且落 seatbelt 时出现（confined / full-disk 各一、bwrap 不追加、未允许时 tag 逐字不变）；桥失败取 `false`；`run_js` 只跟随全局。
- **提示与描述**（`tests/agent/tools/sandbox-open-hint.test.ts`、`shell-tools.test.ts`、`shell-background.test.ts`、`sandboxed-exec.test.ts`、`shell-tool-description.test.ts`）：未允许 + 命中 → 追加；已允许 + 命中 → 不追加；未允许 + 不命中 → 不追加；非 seatbelt tag 恒 `null`；空串不命中；三处追加点各一、后台同一命令只附一次；darwin 描述含申请指引、linux / win32 逐字不变。
- **申请链路与工具**（`tests/sandbox/open-external.test.ts`、`ipc.handlers.test.ts`、`tests/agent/runtime-spawner.test.ts`、`tests/agent/tools/open-external-bridge.test.ts`、`open-external-tools.test.ts`、`tests/agent/tools-catalog.test.ts`、`spawn-helpers-platform.test.ts`）：处理顺序逐步；Review Focus 1–5 五条专项（会话已不存在 → `session-gone`、挂卡期间全局变 `always`、重复答复 `skipped` 且授权键恒 1 行、会话解析失败 `canSession=false`、超时后迟到答复零写入）；取代只在同运行时同会话；形状非法 / 答复非法 / 设置读取失败 / 通道关闭等错误路径；结算撤回广播（正常答复 / 拒绝 / 超时 / 运行时退出 / 取代时先撤回旧卡再广播新卡；未入在途表的路径不广播）；`broadcast` 逐窗口 try/catch（坏窗口不阻塞、全部抛错按无窗口）；落地前已授权回 `allowed/session/already` 且不刷新 `updated_at`；`isOpenExternalAllowed` 单点与失败原因集合单点；跨进程通道契约锁（`tests/ipc/preload-open-external-contract.test.ts`）；桥请求载荷契约锁与 `process.send` 方法形式调用、超时 / 缺 `process.send` / abort / 畸形应答；`ALL_BUILTIN_TOOLS` 仍是 64 项且不含 `request_open_external`、`selectableToolCatalog()` 不含它；`merged.tools` 为空的 darwin 定义 `allowedTools` 仍含它且不打「引用了不存在的工具」的 warn、非 darwin 不含；`runtime-child-electron-isolation.test.ts` 覆盖子进程模块零 `electron` 值依赖。
- **界面**（`renderer/src/stores/open-external.store.test.ts`、`components/OpenExternalRequestCard.test.tsx`、`components/settings/SandboxSettingsPanel.test.tsx`）：队列先进先出、到达即过期 / 重复 `requestId` 不入队、回执 `skipped` 静默出队、reject 回滚放回（队列空放队首；队首已换则插在当前队首之后、不覆盖新卡、仍可重答）；`withdraw` 任意位置撤卡 / 不存在 no-op / 结算信号递增（`reply` 成功含 `skipped` 递增、reject 不递增）；卡片三按钮与逐字文案、`canSession=false` 禁用与常驻说明行、排队脚注「后面还有 N 项申请」、类名契约（`break-words` 与 `min-w-0` 同时在）；设置页组序与两项单选、二次确认、非 macOS 置灰、列表撤销；焦点重拉与卡片结算信号触发的自动重拉（不依赖焦点）。逐项核对 `preview-values.md` A-01–A-38。

### 验证

- 任务 1–9 逐个通过独立评审（均 0 Critical / 0 Important，Minor 处置见执行台账）。
- **Task 1 探针**（2026-12-24，macOS 26.5.2 / arm64，真实 seatbelt + 仓库渲染 profile）：结论写回设计附录 A（`354db4ef`、`2ee53de9`、`a5204c82`）——三条拒绝服务定稿、旁路矩阵 21 项挡住、误伤 44 条一致、签名六条定稿、`automator` 补测不是绕过路径；未测项（Node `open` 包本机未装）如实记录。
- **定向测试与 typecheck**（各任务报告，见执行台账；改动与新增测试文件手工 eslint 0 errors / 0 warnings）：Task 2 三个测试文件 75 用例通过、`tests/sandbox` 除已知非回归（深路径 `win-process-view` 断言）外通过、electron typecheck 退 0；Task 3 四个定向文件 68 用例、`tests/sandbox tests/hub tests/storage` 143 文件通过（唯一失败为同一已知非回归）；Task 4 定向 29 文件（1 失败为同一已知非回归深路径 `win-process-view` 断言，2 文件平台跳过）、renderer 全量 316 文件 / 5300 用例、两个 workspace typecheck 退 0；Task 5 五个文件 124 用例、electron typecheck 退 0；Task 6 三个文件 55 用例 + 隔离锁 6/6 + 两个 workspace typecheck 退 0；Task 7 八个文件 79 用例 + 白名单相关 6 文件（59 通过 / 1 平台跳过）+ 两个 workspace typecheck 退 0；Task 8 目标两文件 17 用例、renderer 全量 318 文件 / 5317 用例、两个 workspace typecheck 退 0；Task 9 目标文件 30/30、renderer 全量 318 文件 / 5325 用例、两个 workspace typecheck 退 0。
- **全量门禁**（2026-12-24 在 `4dc17a12` 上取数、先重建 `electron/dist`（`electron/dist/main/index.js` 18:08:39），两个 workspace 依次各跑一遍；证据在 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/final-gate/`，gitignored）：build / typecheck / lint 退 0；electron 816 文件 / 10047 用例〔812 文件 / 10026 用例通过，1 文件 / 1 用例失败——已知非回归 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径检出里对路径长度脆弱的断言，测试与实现相对 main 逐字相同），3 文件 / 20 用例为平台条件跳过；较基线（811 文件 / 9925 用例）净增 5 个测试文件、122 用例〕、renderer 318 文件 / 5325 用例全绿〔较基线（316 文件 / 5300 用例）净增 2 个测试文件、25 用例〕；改动 / 新增的 27 个 electron 测试文件手工 eslint 0 errors / 0 warnings（renderer 12 个改动文件在 `pnpm lint` 扫描面内）；导入环与合并基 `647a5c72` 原样构建做成员级对比——仍是 4 个既有环（编译产物口径 63 / 8 / 3 / 2，成员与分量内边逐字相同），全图新增 29 条边、新增的环内边 0 条；`runtime-child-electron-isolation` 6/6 通过；真实库 `immutable` 只读核对 5 个工作空间（与基线一致）、无孤儿 worker。
- **修复波之后的门禁**（2026-12-24 在 `ff91f81f` 上取数、先重建 `electron/dist`（`electron/dist/main/index.js` 20:32:16），两个 workspace 依次各跑一遍；修复波前取数见上一条〔`4dc17a12`：electron 816 文件 / 10047 用例、renderer 318 文件 / 5325 用例〕；证据在 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/fix-wave/`，gitignored）：build / typecheck / lint 退 0；electron 817 文件 / 10052 用例〔813 文件 / 10031 用例通过，1 文件 / 1 用例失败——仍是已知非回归 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径检出里对路径长度脆弱的断言），3 文件 / 20 用例为平台条件跳过；较修复波前净增 1 个测试文件、5 用例〕、renderer 318 文件 / 5328 用例全绿〔较修复波前净增 3 用例〕；改动 / 新增的 3 个 electron 测试文件手工 eslint 0 errors / 0 warnings；导入环仍是 4 个既有环（编译产物口径 63 / 8 / 3 / 2、环规模不变；节点 516、边 1917，新叶子 `sandbox/open-state.js` 未入环）；`runtime-child-electron-isolation` 6/6；全量首跑另有一条已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts`「带等待的读取连续 4 次不触发循环检测」——单文件 3/3 全过、安静复跑全绿，与本分支改动无关、未改。
- **并入 origin/main 后的门禁**（2026-12-24 在合并结果 `d941e037` 上取数——含 `ff91f81f` 终审修复波与 `origin/main` 的 alpha.102 / 任务执行会话界面开放；三处版本号升至 `2.1.0-alpha.103` 的提交只改版本与文档；先重建 `electron/dist`，两个 workspace 依次各跑一遍；证据在 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/merge-gate/`，gitignored）：build / typecheck / lint 退 0；electron 818 文件 / 10079 用例〔814 文件 / 10058 用例通过、1 文件 / 1 用例失败 = 已知非回归 `tests/sandbox/win-process-view.test.ts` 深路径截断断言、3 文件 / 20 用例为平台条件跳过；较合并前（817 / 10052）多 1 文件 / 27 用例来自 `origin/main`〕、renderer 318 文件 / 5340 用例全绿〔较合并前 5328 多 12 用例来自 `origin/main`〕；导入环仍是 4 个既有环 [63, 8, 3, 2]（自环 0；新叶子 `sandbox/open-state.js` 未入环）；`runtime-child-electron-isolation` 6/6。
- **隔离真机验收**（2026-12-24，`momo-acceptance`，隔离实例 + mock 模型、build 产物直启，报告 `.omo/qa-reports/2026-12-24-sandbox-open-external-consent/report.md`，gitignored）：A1–A13 pass 12 / fail 1 / blocked 0 / n-a 0。逐项通过：A1 默认关与提示、A2 卡片与明暗定值、A3 本会话允许与另开会话被拦、A4 子 agent 申请与同会话覆盖、A5 两会话排队与「后面还有 1 项申请」、A6 拒绝、A7 永久允许与重启保持、A8 设置二次确认与切回重新询问、A9 撤销与空态、A10 工具页签 / `/` / `@` / 目录无申请工具、A11 内置 general-assistant 零配置可申请、A13 存量库懒迁移为「需要时询问」且无会话授权；申请卡 / 设置页 / 确认框实测值与 `preview-values.md` 逐项一致。**唯一 fail 为 A12 已允许分支**：未允许 `code .` 静默失败且 `sandbox` 行无 `/open` 通过；已允许时退出 0 且 tag 带 `/open`，但 VS Code 未实际打开窗口/文件夹（新实例起约 0.5 秒即退；宿主同款命令正常；沙箱允许下 `open` 探针应用与 TextEdit 正常、允许态 profile 无三条 deny）——缺陷 D1（P2，待负责人定级；倾向既有 macOS/VS Code 启动路径而非本分支规则，VS Code 未运行时是否成功未验）。未在真机触发 / 以单测为准：10 分钟超时、无窗口、运行时退出、只读委派、三处清理、`run_js` 通道、`canSession=false`、非 macOS 置灰、显式后台/后台读取的提示追加。验收副作用：VS Code 跑前已在运行（pid 5865 未碰），宿主对照多开 3 个窗口 / workspaceStorage 未关；探针 `.app` 已注销、TextEdit 已退；作用域假密钥已删；真实库只读前后一致、负责人 dev 实例未碰；隔离 profile 保留可清理。
- **D1 重测（2026-12-24，`7cdaa391` 的允许态 profile，报告 `.omo/qa-reports/2026-12-24-sandbox-open-external-consent-d1-retest/report.md`，gitignored）**：原 A12 已允许半 `code .` 未打开窗口/目录（D1）归因 **macOS 平台限制而非本分支规则/实现**——任何 seatbelt（连 `(allow default)` 空 profile）内 `/usr/bin/open --args` 都不把参数转发给被启动应用（探针 app：宿主 `argc=2`、沙箱内 `argc=0`）；VS Code 的 `code` 依赖 `open --args --folder-uri`，故允许态下 VS Code 未运行时能拉起但恢复上次会话窗口、运行中时新实例约 0.5 秒退出且无新窗口（均复现）；`open` 自身有效，允许态 profile 无三条 `mach-lookup` deny。**替代路径**：允许态沙箱内 `open -g -a "Visual Studio Code" <文件夹>`（文档参数，不经 `--args`）在 VS Code 未运行与运行中均成功打开目标目录。建议 D1 记为已知限制（原 P2 定级可由负责人关闭为已知限制）。

### 已知限制与待负责人

- **已知限制**（设计 §10 有全表）：整体允许——一旦允许，范围内的任何命令可以打开任何应用、文件和网址（包括本地搭的 `.app`），卡片上的范围说明如实写了这一点；静默失败的命令行（`code .` 这类未允许时没有任何输出，提示只覆盖 `open` 明确报错）；已允许后 VS Code 的 `code .` 也打不开指定目录（macOS 平台限制：沙箱内 `open --args` 不转发参数；`open -a "Visual Studio Code" <文件夹>` 可正常打开）；快捷指令不受管（`shortcuts run` 在沙箱内可用、在沙箱外执行）；Docker 通路不受管（既有裁定）；Linux 多一条不对齐（`xdg-open` 没有对应机制，也无实机验证）；跨节点卡片只在执行节点弹出、发起方面板不呈现；无人值守时 10 分钟超时等于拒绝；服务名清单基于 macOS 26.5.2（别的系统版本上 `open` 若走别的服务就挡不住，真内核行为锁只在跑测试的那台机器上证明那一个版本）；`mach-lookup` 其余服务仍全放行（既有边界）；`open x.command` 的 Terminal 对话框上的字没有读到（E4），本设计不依赖它；卡片上的 `target` 与 `reason` 是 agent 自己写的、没有与实际命令核对；沙箱未生效时开关不构成约束（Windows、宽松降级）；在途申请是主进程内存态（应用退出时没答复的卡片随之消失）；`request_open_external` 不该手写在 agent 定义 / 预置 / YAML 的工具清单里（不在工具目录全集，写了会被当未知引用过滤并打一条 warn；它不需要声明、恒可用）；设置页在卡片结算后自动重拉（订阅 `open-external.store` 的结算信号，不依赖窗口焦点；同时保留窗口重新获得焦点时的重拉）。
- **待负责人**：Windows 实机与 Linux 无对应机制；真实模型会不会照新描述选对做法（mock 下不可验）；Node `open` 包本机未装、未测；JXA `osascript` 在「关」下 SIGSEGV（路径被挡住、异常崩溃，记为已知系统行为）；Task 1 探针的副作用（23 个 `.ips` 诊断报告留在真实家目录 `~/Library/Logs/DiagnosticReports` 未删、2 个后台打开的 example.com 标签页未关）向负责人交代。

## [未发布] — 技能上下文跨回合生效（alpha.102 打包；`@技能` 后续回合仍生效、压缩摘要末尾附技能引用清单）

`2.1.0-alpha.102`。本日打包覆盖 12-24 实施的这一批特性（技能上下文跨回合生效）；账本就是本节。整分支终审的修复波之后重取了全量门禁并复跑了复现夹具；待负责人项见下文「已知限制与待负责人」。

依据 spec `docs/specs/2026-12-24-skill-context-persistence-design.md`（不变量 1–5 与已知限制见 §6 / §9）与计划 `docs/plans/2026-12-24-skill-context-persistence.md`（6 个任务；执行期修订与终审修复波见文末）。分支 `feat/skill-context-persistence`（2026-12-24 实施，最终产品代码 `62a38240`，HEAD `cd4d80df`）。背景：会话「动态MCP工具服务搭建」`6a212c1d` 在首条消息 `@brainstorming`——第一次运行内技能正文正常内联（模型思考逐句引用），用户回答后进入下一回合技能正文消失（设计 2026-09-16 的 D2「一次性注入」，重建用户行只放裸正文；真实库快照复跑：同回合首条用户消息 15,602 字符含 `<skill name="brainstorming">` 与 HARD-GATE，后续回合重建的 71 条模型消息里含技能正文 0 条），模型于是「直接开始研发」。调研 11 个主流 harness 后采用方案 A + C。要点见 `AGENTS.md` 的「技能上下文跨回合生效」条目。

### 改动

- **A 后续回合按引用重放技能**（`im/context-expander.ts` 新导出 `expandSkillsForHistory`；`agent/turn-reconstructor.ts` 的 owner 行与 steer 行两处会话重建分支）：复用现有三源定位（custom / builtin / marketplace），命中返回当前 SKILL.md 内容与技能目录，不可用降级 `[skill 已不可用]` 占位 + warn；只重放 skills（files / folders / images / sessions 维持一次性）；断点续跑 `rebuildTurn` 全量重放不变；窗口 20 单位与压缩游标照旧；既有 `expandMessageContext` 逐字不变。
- **C1 压缩摘要提示词**（`compaction/prompt.ts` 规则块加一条）：保留已加载技能与仍生效的流程约束。
- **C2 压缩后技能引用清单**（`compaction/service.ts` 新导出 `collectCompactedSkillRefs` / `appendCompactedSkillRefs` + `agent/runtime-spawner.ts` 压缩 IPC 与 `im/session-service.ts` `/compact` 两处接线）：扫 `messages.context_json.skills` 与 steer 事件 `payload.context.skills`（`created_at <= coveredUntil`），去重、按最近 12 条正序，追加固定 `[压缩时移出上下文的技能引用] …` 块（无引用原样返回）；**预算感知截断**（终审 Important 的修复）——总长守 `COMPACTION_SUMMARY_MAX_LEN`（4,000 字符），超限截 LLM 摘要尾部、清单块整块保留，`finalSummary` 同进落库 / 回传 / ack。

### 防线

- **单测**：`tests/compaction/skill-refs.test.ts`（12 条：收集 / 去重 / 上限 / 边界 / 畸形 / NaN / 预算截断 / 真 upsert-get 往返）；`tests/agent/turn-reconstructor.test.ts`（改写第 17 条 + 26–33：owner / steer 重放、只重放 skills、缺省逐字不变、缺失占位、同技能两行、窗口、压缩游标、steer 仅 files）；`tests/im/context-expander.test.ts`（4 条）；`tests/compaction/prompt.test.ts`（1 条 + 旧断言仍绿）；`tests/compaction/ipc-bridge.test.ts` / `tests/im/session-command.test.ts` 各 1 条接线锁；`tests/im/commands-registry.test.ts` mock 补齐。
- **复现夹具**（真实库只读快照 + 修复波后 dist）：`rebuildSessionContext` 的 71 条模型消息里含技能正文由改前 0 条 → 1 条（`[0] user` 15,602 字含 `<user-context>` / `<skill name="brainstorming">` / HARD-GATE，与同回合重放同形）。

### 验证

- 6 个任务逐个独立评审 Approved；整分支终审（2026-12-24）With fixes（0 Critical / 1 Important / 6 Minor）→ 一轮修复波 → 范围复审「全部 ADDRESSED、无新 Critical/Important」。
- **修复波之后的门禁**（2026-12-24 在 `3814ba45` 上取数——最终产品代码 `62a38240`，其后只有文档与打包提交；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 812 文件 / 9952 用例〔809 文件 / 9933 用例通过，3 文件 / 19 用例为平台条件跳过；零失败；较 alpha.101 净增 1 个测试文件、27 用例〕；renderer 316 文件 / 5300 用例全绿；7 个改动测试文件手工 eslint 0 errors / 0 warnings；真实库只读核对（`mode=ro`）前后均 5 个工作空间；无孤儿 worker。

### 已知限制与待负责人

- **已知限制**（设计 §9）：重放只在 20 单位窗口内、压缩游标之后生效，更早的靠 C2 清单提醒模型重载——**软提醒**（清单不含正文，不保证模型照做）；每回合多带技能体积的 token（brainstorming ≈ 15KB ≈ 4–5k）直到滚出窗口或被摘要；按引用 = 总是当前内容（技能改了旧行显新文、删了显 `[skill 已不可用]`，不同于调用时快照语义）；C2 清单是「被摘要覆盖历史里 @ 过的」累计去重（上限 12 条最近优先），不判断是否仍生效；清单块自身 ≥4,000 字的异常边界仍会被 slice 截（正常技能名不可达）；`loadSkill` 旧轮工具结果 2000 字截断不变；非 owner 行（回执行 / 交接行）与 system 行不重放；per-rebuild slug 缓存未实现（已接受）。
- **待负责人**：真实模型下观察压缩后清单是否被采纳（软提醒）；Windows 实机未验（纯主进程逻辑、无平台分支，风险低）；暂存 Minor 全表见台账。

## [未发布] — 技能包安装通道与自带文件可达性（alpha.101 打包；大技能包装得上、装上之后 agent 找得到自带文件）

`2.1.0-alpha.101`。本日打包覆盖 12-22 / 23 实施的这一批特性（技能包安装通道与自带文件可达性）；账本就是本节。整分支终审的修复波之后重取了全量门禁并做了真机定点复验；待负责人定的几项见下文「已知限制与待负责人」。

依据 spec `docs/specs/2026-12-22-skill-external-install-and-bundled-files-design.md`（附录 B 为实现者评审、附录 C 为实施期修订 C1–C28）与计划 `docs/plans/2026-12-22-skill-external-install-and-bundled-files.md`（11 个任务；执行期核对见文末）。分支 `feat/skill-external-install`（2026-12-22 / 23 实施，最终产品代码 `2aa1aada`）。背景：客户让 agent 装 `hugohe3/ppt-master`（20.6MB、约 1.3 万个文件）失败两次——界面上传只认两层以内的 `SKILL.md`、Git 导入 60 秒总超时在 253 秒的下载下必超时、agent 不知道技能目录在哪（索引行只有名字 / 描述 / slug，`read_file` / `list_files` 又够不到工作空间外）。要点与反目标见 `AGENTS.md`「架构关键点」的「归档安装核与技能自带文件可达性」。

### 改动

- **归档安装核**（`skill/archive-install.ts`；`skill-archive-base.ts` 是零业务依赖的叶子）配三个薄入口：任意深度识别（技能根 = `SKILL.md` 所在目录，`ppt-master/skills/ppt-master/SKILL.md` 的 slug 是 `ppt-master`）、整包校验先于写盘（撞插件 / 撞系统预置 / 包内重名按大小写折叠一次报齐）、分批落盘（每 100 个文件让出一次事件循环）、原子替换「挪开 → 换入 → 再删、任一步失败恢复旧版本」；hash 改为逐技能内容 hash。
- **归档体积之外的上界**（终审修复波）：解析之前只读中央目录预检——条目数 ≤ 30,000、adm-zip 将补建的缺失祖先目录 ≤ 20,000（adm-zip 0.6.0 解析的代价 ≈（条目数 + 补建目录数）× 约 9KB、与归档体积无关：终审实测 3MB 的归档就能让主进程 OOM，且发生在确认卡之前）；每包技能数 ≤ 200、将落盘字节 ≤ 1GB（嵌套技能根会成倍放大）。官方 Release 包：中央目录 13,119 项、缺失目录 0，离四个上限都远。三道解压上限（声明为 0 却带数据直接拒、声明合计、实际累计，1GB）与归档 100MB 上限在核内强制。
- **界面两个入口**：「上传 zip」2026-12-22 起是异步的（任意深度；部分失败抛 `SkillInstallPartialError`；有技能真落盘才先广播一次资源变更）；「从 Git 导入」的下载改为「停滞 30 秒 + 总 10 分钟」（原 60 秒总超时），支持 GitHub Release 与 archive 直链，网络层失败的人话对齐 `util/network-error.ts` 的 `describeNetworkError`（原始 message 只进日志、`cause` 保留）。
- **agent 工具 `install_skill`**（`agent/resource-ops.ts` + `agent/resource-ops-bridge.ts`；迁移 098 把它加进内置智能体的默认工具，定义版本 2.6.0、工具全集 63 → 64）：`url` 与 `zipPath` 二选一；恒确认——卡前只读技能目录、只写 `<userData>/tmp`，下载 + 扫描 + 撞名校验之后才弹卡（注定失败的请求不弹卡）；确认卡逐个列出将安装的技能；暂存与卡前扫描用归档摘要绑定，暂存失效或摘要不一致一律 fail-closed、不重新取归档（界面 Git 导入同形）；在途闸盖住整个请求、同一个 `finally` 兜住全部出口。
- **技能自带文件可达**：`loadSkill` 返回开头带技能目录与附带文件清单（头部四行 + 两层清单，访问条目预算 20,000）；`readResource` 支持列目录（≤ 200 项）、拦二进制（前 8KB 含 NUL）、大文本截到 256KB（UTF-8 字符边界）；`@技能` 引用注入带技能目录（消息上下文契约上的可选字段 `dir`）；create-skill 指南与 `create_skill` 的说明加分流句。
- **终审修复波的两处渲染层**：`/` 菜单与「技能」按钮的限定菜单打开时后台重拉技能清单（此前只在挂载时拉一次，会话里经 `install_skill` 装好并挂载的技能 `@` 不到）；安装确认卡来源行 `min-w-0 break-all`、卡容器放不下时整卡可滚（多技能包的卡此前会把「允许 / 拒绝」顶出视口）。

### 防线

- **安装核**（`tests/skill/archive-install.test.ts`，90 条）：路径防御、三道解压上限、四项上界各一个拒绝点与「恰好等于上限不抛」；源码读取型锁「体积检查 → 预检 → 解析」且叶子不 import adm-zip；对照锁「预检的补建数 = `zip.getEntryCount() − zip.getEntries().length`」；换入逐步失败时旧版本原样；长安装进行到一半时另一个安装开始不误删。
- **`install_skill`**（`tests/agent/resource-ops.test.ts`、`resource-ops-bridge.test.ts`、`tests/storage/098-momo-install-skill-tool.test.ts`、`tests/agent/builtin-resync.test.ts`）：卡前失败不弹卡、暂存被换后同意被拒（零写入、暂存已删）、旧形状的暂存项被拒、在途闸释放、版本 2.5.0 → 2.6.0 的再同步把工具带进存量安装。
- **下载**（`tests/skill/git-import.test.ts`）：停滞 / 总时长两条超时「先让人话落定再 abort」的次序锁、定时器清理锁、网络层失败的人话（不透 `fetch failed`、`cause` 保留、token 形态的查询串不进日志）、界面 Git 导入的摘要绑定。
- **清单与读取**（`tests/skill/bundled-files.test.ts`、`tests/skill/loader.test.ts`）：预算逐个条目地用、`（N+）` 的下界语义、截断退到 UTF-8 字符边界、越界目录不列、祖先目录不可检索不报「不存在」。
- **渲染层**（`renderer/src/components/im/MentionInput.test.tsx`、`renderer/src/components/AgentOpConfirmCard.test.tsx`）：打开菜单重拉 / 键入不重复 / 旧响应不覆写；两处类名契约（jsdom 量不了布局，真机截图佐证）。

### 验证

- 任务 1–9 逐个通过独立评审；整分支终审（2026-12-23）With fixes（0 Critical / 4 Important / 11 Minor）→ 一轮修复波 → 定点复审全部发现已解决。
- **全量门禁**（终审修复波之后，2026-12-23 在 `27f360aa` 上取数；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 811 文件 / 9925 用例〔808 文件 / 9906 用例通过，3 文件 / 19 用例为平台条件跳过；零失败；较 alpha.100 净增 3 个测试文件、265 用例〕；renderer 316 文件 / 5300 用例全绿〔净增 8〕；导入环按真静态口径 4 个环、成员与基线逐字相同（编译产物口径 61 → 63，新成员 `skill/archive-install.js` 与 `skill/git-import.js`，都是调用期动态 import 的编译产物）。
- **隔离真机验收**（2026-12-23，`momo-acceptance`，隔离实例 + mock 模型、构建产物直启）：pass 25 / 总 27——三条安装路径在真机上全部装得上官方技能包（Release 包 12,963 个文件、仓库归档 13,219 个），「先下载扫描再弹卡」、拒绝零写入、挂载后 `loadSkill` 头部 / `readResource` / 脚本经绝对路径到达全部成立；fail 是 `@` 菜单不刷新（main 既有、已随修复波修掉）。报告 `.omo/qa-reports/2026-12-23-skill-external-install-and-bundled-files/report.md`（gitignored）。
- **终审修复波后的定点复验**（2026-12-24）：pass 18 / 总 19（n-a 1）——敌意归档挡在确认卡之前且应用不崩（30,305 项的包 12ms 回人话、主进程 pid 与 renderer 不变）、暂存被换后同意被拒、40 个技能的确认卡按钮可达、192 字路径的来源行不出卡边、技能菜单打开时重拉。报告 `.omo/qa-reports/2026-12-23-skill-external-install-and-bundled-files-fix-recheck/report.md`（gitignored）。

### 已知限制与待负责人

- **已知限制**（设计 §10 有全表）：子进程在卡前下载期间退出时确认卡稍后仍会弹出；`@` 一个没挂到当前智能体的技能时头部第一行 `readResource` 指引失败（bash 绝对路径那行仍成立）；识别 / 校验阶段同步占主进程（官方包约 0.4–0.5 秒；构造出来的「200 层嵌套 + 29,800 个文件」最坏约 5.9 秒，有上界、不 OOM）；归档里的符号链接条目静默落成普通文件；换入「恢复也失败」时旧版本只保得住一小时；可执行位不保留（main 既有）。
- **另行立项候选**：hub 跨节点快照对技能目录的嵌入加上限；其它解析归档的入口（插件安装器、MCP bundle 导入）加同样的预检；保留可执行位与告知符号链接；哈希调用次数闸；`broadcastResourceChanged` 自身的已毁窗口守卫；确认卡「头部与按钮固定、正文滚动」（需预览）。
- **待负责人**：Windows 实机（反斜杠长路径的折行、PowerShell 下跑技能脚本、无 OS 沙箱时的装依赖）；真实模型下 agent 会不会自己选对 `install_skill` / `create_skill`；`pip install` 在 macOS 默认写域下会弹写授权卡；主进程的下载不走系统代理（`fetch` 不带 dispatcher）；「连上后 30 秒断流」的真机验证。

## [未发布] — 沙箱默认放行、只拒核心（alpha.100 打包；macOS seatbelt profile 倒成默认放行，Docker 默认可用）

`2.1.0-alpha.100`。本日打包覆盖 12-21 之后合入的这一批特性（沙箱默认放行、只拒核心）；账本就是本节。整分支评审的修复波之后没有重做隔离真机验收，待负责人定的几项见下文「门禁与悬置」里的「仍待负责人」。

依据 spec `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`（附录 A 为独立评审后的修订 R1–R4、附录 B 为实施期修订 B1–B14〔含执行期补立的 Task 4b 与执行期发现的已知限制〕；已知边界见其 §12）与计划 `docs/plans/2026-12-20-sandbox-default-allow-core-deny.md`（任务 1–5、执行期补立的 4b、任务 6 文档与任务 7 全量门禁与隔离真机验收；实施期修订记在任务里——任务 2–4b 有专门的「实施期修订」段，任务 1 与任务 5 是就地改写的正文与括注）。分支 `feat/sandbox-default-allow-core-deny`（基线 `main@deed6755`，代码提交 `05f3fbf5` … `9f132617`，2026-12-21；整分支评审修复波 `da41b396` … `ce716f41`，2026-12-22——设计附录 B 的 B14，修复之后**没有重做隔离真机验收**、全量门禁另派取数——已于 2026-12-22 取数，见「门禁与悬置」）；消费面矩阵 `.omo/feature-matrices/2026-12-19-sandbox-default-allow-core-deny.md`（gitignored）；执行台账 `.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/progress.md`（gitignored）。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.98`）。** 背景：2026-12-13 至 12-18 的「鹈鹕踩单车视频生成」会话里，agent 要用硬件编码器出视频，`AVAssetWriter` 与 VideoToolbox 的像素缓冲池全部报 -6662、Metal 拿不到设备，多轮试探后只能下载 ffmpeg 做 CPU 软渲染，成片粗糙。根因只有一条：现行 profile 是 `(deny default)` 加一张允许清单、没有放行 `iokit-open`；同一成因还带来一批与安全无关的限制（给自己起的子进程发信号全部 EPERM、POSIX 共享内存不可用等，2026-12-18 在本机实测）。负责人的立场（2026-12-19）：除核心安全外都不应限制，否则是体验问题。**全量门禁与隔离真机验收（计划 Task 7）已执行（2026-12-21）——门禁数字与验收结论见下「门禁与悬置」与小节末尾；下列各项的行为证据是单元 / 集成套件里的锁，真机上的 GPU 与硬件编码、`open`、Apple Events 三项已随验收有了结论。**

### 改动

- **Seatbelt profile 倒成「默认放行、只拒核心」**（`sandbox/macos.ts` `renderSeatbeltProfile`、`sandbox/policy.ts`、`sandbox/types.ts`）：`(allow default)` 居首，后面只写拒绝与写域的放行——没点名的操作按构造可用，不再有兼容性长尾。取代 `2026-09-10-shell-tools-os-sandbox-design.md` §5.3 的默认拒绝剖面（该稿与 `2026-11-05-sandbox-full-disk-write-design.md` 已就地加注；后者 §5.4 的写域清单不变）。
- **四条核心逐条**（设计 §3）：
  - **别毁数据**——写域两态不变。confined（默认）：先 `(deny file-write* (subpath "/"))`，再放行工作空间 / 临时目录 / `/private/tmp`、`/dev/null`、伪终端节点（`/dev/ptmx` 与 `/dev/ttys[0-9]+`）与动态授权目录；full-disk：不写全盘行（`(allow default)` 已放开），只保留 `FULL_DISK_WRITE_DENY_DARWIN` 的七个系统目录 deny、凭据目录写 deny、`/usr/local` re-allow（清单不得增删）。
  - **别泄密**——凭据目录逐条 `(deny file-read*)`（紧跟 `(allow default)`）；清单 `sensitiveCandidates` 去掉 `~/.docker`（见下「Docker 默认可用」）。
  - **别越权、别留后门**——**新增自启动位置保护**：`autostartProtectedPaths` 是 18 条固定超集（`~/Library/LaunchAgents`、zsh / bash 与 POSIX sh / ksh / tcsh 与 csh 的启动文件、fish 的 `config.fish` 与 `conf.d`、xonsh、`~/.config/nushell`），不按 `$SHELL` 分支、不做磁盘存在性过滤（目录不存在时也要挡住「创建它」）；两种写域下都逐条 `(deny file-write*)`，排在全部写 allow 之后；条目的真祖先目录（`~`、`~/Library`、`~/.config`、`~/.config/fish`，由清单派生）各一条 literal 写 deny——`rename(2)` 只在源路径与目标路径上授权，把备好的目录整体改名到父 / 祖先目录上不碰任何条目路径，逐条 deny 盖不住、全程没有 EPERM（2026-12-22 整分支评审 I1）；用 literal 不用 subpath，建子项照常。为什么要挡：PATH 探测在沙箱外执行 `$SHELL -l -c`、会加载用户的启动文件，agent 能写 `~/.zshrc` 就等于能在沙箱外执行代码。另加 `(deny appleevent-send)`：沙箱内进程不能向其它应用发 Apple Events——收事件的应用在沙箱外运行，agent 可以借 Terminal 或 System Events 在沙箱外执行命令、四条核心全被绕过；这是维持现状而非新增限制（附录 A 的 R4），代价是 agent 控制不了 Mac 上的其它应用（如用 AppleScript 切歌）。
  - **别伤沙箱外**——先 `(deny signal)` 再放行 self / children / same-sandbox 三个目标：可以给自己起的子进程发信号，给沙箱外进程发信号 EPERM。只写 `(deny signal (target others))` 无效（2026-12-18 实测仍能杀掉沙箱外进程）；`ppid` 不是合法的 target 名。
- **profile 的顺序约束**（Seatbelt 后匹配优先——次序即正确性）：`(allow default)` 恒居首；信号先拒后放；`(deny appleevent-send)` 固定在信号段之后；自启动 deny 排在全部写 allow 之后（含动态授权与 `/usr/local` re-allow）；网络开时不写任何 network 规则（靠默认放行），网络关时 `(deny network*)` 恒为最后一条。
- **放开的能力**：不再需要逐项放行的 IOSurface、GPU（Metal）、硬件编解码（H.264 / HEVC）、动态库加载、JIT 按构造可用；行为锁在真内核上实测放开的——给自己起的子进程发信号、POSIX 共享内存、伪终端节点。GPU 与硬件编码不进单元套件（要编译 Swift）；2026-12-21 隔离真机验收实测 8 项全 OK（整台电脑写域与默认写域下都是）。office-pro 插件 `run_js` 的通道（`resolveSandboxedSpawn`）同时受益，网络仍恒关。
- **Docker 默认可用与其代价**（`sandbox/policy.ts`，设计 §6）：敏感清单去掉 `~/.docker`，整目录不再屏蔽（含 `config.json`——实测「只挡 `config.json`」的变体每条命令都带 WARNING、当前上下文丢失后退回默认端点）；该清单 macOS 与 Linux 共用，两个平台同时生效。改前 `docker ps` 每条命令先输出一行 `WARNING: Error loading config file`、`docker context ls` 失败、`docker build` 回退到 legacy builder。代价（负责人裁定接受）：Docker 守护进程在沙箱外运行，沙箱内进程能连上它就能让守护进程替自己读写宿主机文件——实测沙箱内 `ls ~/.ssh` 报 EPERM，经 `docker run -v ~/.ssh:/h:ro` 读到了 3 个条目；confined 下往家目录写文件报 EPERM，经 `docker run -v ~:/h` 写成功。这个口子在改前就存在，不是本批新开的；Docker 可用之后，四条核心只防手滑、挡不住主动绕过。写域只管文件系统、不管 UNIX 套接字——confined 下 Docker 套接字照样可达（OrbStack 的 `/var/run/docker.sock`）。confined 下 `docker build` 会写 `~/.docker/buildx`，第一次报 EPERM 走现有的写授权卡，不为此加预置授权。
- **`ps`、`sudo`、`launchctl` 仍不可用**（设计 §5.5）：seatbelt 自身解不了——setuid 程序（`ps`、`sudo`、`top`、`su`、`crontab`、`traceroute`）内核记为 `forbidden-exec-sugid`，`process-exec-sugid` 不是可写的规则名（sandbox-exec 报 unbound variable）；`launchctl` 被 launchd 拒绝（`forbidden-launchd-operation`）。接受的现实：`ps` 的替代是 `pgrep`、`lsof` 与 `process_list`，工具描述里告知模型。
- **自启动位置写失败不弹授权卡——bash 侧**（`agent/tools/sandbox-write-hint.ts`、`shell-tools.ts`、`shell-background.ts`、`sandbox/write-blocked-emit.ts`；设计 §5.3）：授权卡放不开自启动位置，弹了只会空转到轮次上限（授权后重试仍 EPERM）。被拦路径只含自启动位置时不弹卡——前台与显式后台握手在结果尾部附固定提示（`PROTECTED_WRITE_HINT`：「⚠ 这是自启动位置（LaunchAgents 或 shell 启动文件），沙箱始终不允许 Agent 写入，授权卡也放不开。需要改动请直接告诉用户要改什么；不要换路径、换工具或经别的程序绕过。」），后台命令结束后的读取命中时在原结果末尾追加提示（附录 B 的 B10；Task 4 首版是整次替换，2026-12-22 整分支评审修复波改回追加——替换会吞掉这次读取已消费的输出段）；混有普通路径时只对普通路径弹卡。判定只有一个核心 `splitProtectedWrite`（提取 → 剔自启动位置 → 归一 → 空判；顺序不可换——反向规则落地后要紧的是「祖先之下的普通路径」：`~/.config/<x>`、`~/Library/<x>` 归一后是 HOME 第一级的 `~/.config` / `~/Library`、本身是祖先，先归一会被当成自启动位置剔掉、不弹卡），剔除的命中规则两条——等于条目或在条目之下，以及**是条目的真祖先**（2026-12-22 复审残留修复 R2：整分支评审修复波给祖先目录加了 literal 写 deny 之后，`mkdir ~/.config`〔它不存在时〕、`xattr -w … ~/.config`、`touch ~`、`chmod ~` 被内核拒绝、报错行给的就是祖先路径，提示层只认正向会把它们判成普通越界——默认写域下弹 `~/.config` 或 `~` 的授权卡，用户放行后 allow 排在 literal deny 之前、仍 EPERM，空转到轮次上限；修前〔修复波之前〕这张卡放得开，是修复波自己引入的回归；整台电脑写域下没有提示、只剩裸 EPERM。修后不弹卡、附固定提示，两种写域都是；与文件写侧 `isProtectedWritePath` 的反向规则同一判法，比较前另做词法消解——`<home>/.` 才等于家目录），带 tag 的封装是 `decideWriteBlock`；前台与显式后台握手调 `decideWriteBlock`，后台命令结束后的读取与主进程的迟到兜底 `inspectEventBatch` 直接调 `splitProtectedWrite`（附录 B 的 B5、B6）。提示只在沙箱化 tag（`seatbelt/`、`bwrap/`）下附带——宽松模式下没有沙箱，EPERM 是真实的文件系统权限。插件 `run_js` 的通道（`agent/tools/shared/sandboxed-exec.ts`）自 2026-12-22 起同样：命令结束后用同一个 `decideWriteBlock` 判定，命中时在结果的 `stderr` 字段尾部追加固定提示（结果形状不变；判定时不传 cwd、命令文本传空串——argv 不是 shell 命令：相对 token 没有按工作空间归一的语境，把 argv 拼接串当命令文本交给提取器的兜底扫描时，脚本里的 error / failed / cannot 这类词会让 argv[0] 的绝对路径被当成「其余路径」、提示被吃掉——2026-12-22 复审残留修复 R1）。Node 形态的报错行（`Error: EPERM: operation not permitted, open '<路径>'`）此前会让提取器把 `Error` 当成相对路径、按工作空间归一成 `<工作空间>/Error`——bash 里跑 node 写自启动位置时给工作空间目录弹卡而不是附固定提示；修复波 A11 起工具错误格式的捕获排除「errno 词后紧跟冒号」的行（`UTILITY_ERROR_PATH` 加 `(?!:)`，只动这一处正则），锁三条（两条判定级 + 一条真实 seatbelt + 真实 node 的整链锁）。
- **自启动位置写失败不弹授权卡——文件写工具侧**（执行期补立的 Task 4b，附录 B 的 B1–B4；`files/workspace-fs.ts`、`agent/tools/write-grant-tool.ts`、`file-tools.ts`、`apply-patch-tools.ts`、`office-tools.ts`、`sandbox/policy.ts`）：文件写工具（`write_file` / `edit_file` / `apply_patch` / `mv` / `rm` / `mkdir` / `office_copy`）不套 OS 沙箱、走 `WorkspaceFS` 加授权卡，此前写 `~/.zshrc` 会弹卡、用户放行后写得成——设计的行为要求是概括的，计划漏了这个消费面。现在拒绝落在 `WorkspaceFS.assertInWorkspace` 的写模式上：算出规范路径之后、逐根判定之前判自启动位置，命中抛类型化错误 `AutostartWriteError`，`runWithWriteGrant` 直接回固定提示（不弹卡、不等待、不重执行；`office_copy` 不经它、自己接）。排在逐根判定之前才盖得住「已授权的 extra 根」「相对路径」「`mv` 的目标端」「删除与建目录」——首轮只在越界分支里判，`~/Library` 下的授权都归并到 `~/Library` 第一级，授权过的 extra 根之下不报错。判定 `isProtectedWritePath` 两条规则：等于清单条目或在条目之下；是条目的真祖先（`rm` / `mv` 一个包含条目的父目录同样改动自启动状态）；darwin / win32 上大小写折叠（`fs.realpathSync` 在大小写不敏感卷上保留输入拼写），linux 精确；darwin 另做 NFC 归一化（家目录名的 NFD 拼写是同一个目录，2026-12-22 整分支评审 M2）——bash 侧的提示判定 `splitProtectedPaths` 自修复波 A10 起同做，两侧调同一个 `nfcIfDarwin`、同步锁的 Unicode 一组钉成同一个答案。判定吃的规范路径自 2026-12-22 起逐段解析符号链接——悬空链接（目标尚不存在）也算「存在」并解析到落点，与指向已存在目标的链接同一判法：此前 `existsSync` 上溯跟随链接、把悬空链接当普通的不存在路径名跳过，在工作空间里 `ln -s ~/.zlogout alias` 之后 `write_file(alias)` 无卡、无提示地把目标建出来（自启动位置与工作空间外的任意位置，含凭据目录；根因 main 既有，整分支评审 I2）。自启动判定、extra 根判定、逃逸检查三处同时受益；解析不了（win32 / 循环 / 异常）退化保持改前的判法。
- **工具描述改为陈述事实**（`agent/tools/shell-tools.ts`、`process-tools.ts`；设计 §8）：bash 描述——「仅可写 workspace 与 /tmp」写死的说法换成同时陈述两种写域、并指向命令结果里 `sandbox:` 一行的 `/fdw` 标记（描述不跟着写域变，附录 A 的 R1）；删掉「沙箱内无法启动 GUI 应用与系统浏览器（open/LaunchServices 被拒）」这句不实的断言（实测 LaunchServices 可达；2026-12-21 隔离真机验收证实沙箱内 `open -a` 能启动应用——由 LaunchServices 在沙箱外拉起，`osascript` 的 `tell application` 自动拉起同理，是否拦截 `open` 待负责人定、另行立项）；`ps` 与发信号的事实按平台分开写——darwin 独有的事实段：`ps`、`sudo`、`top` 等 setuid 程序与 `launchctl` 不可用（查进程用 `process_list`、`pgrep` 或 `lsof`），可以给自己启动的子进程发信号、给沙箱外的进程发信号会被拒，自启动位置不可写、需要改动请交给用户，不能用 `osascript` 让其它应用替自己干活；linux 描述不含这一段。进程工具两段——`process_list`：「比 bash 里的 ps 可靠（macOS 沙箱内 ps 不可用）」；`process_kill`：「bash 里也可以给自己启动的子进程发信号，但在 macOS 沙箱内给沙箱外的进程发信号会被拒」（带 macOS 限定——Linux 的 bwrap 不隔离 pid，实施期裁定并有回归锁）。设置界面文案逐句核过仍然成立，未改。
- **Linux 只随共享清单变，Windows 不涉及**（设计 §7）：bwrap 对 `~/.docker` 的遮蔽（tmpfs 盖住）随共享清单一起消失；其余不动——bwrap 只换文件系统视图与网络命名空间、不换 pid / ipc，发信号、共享内存、读进程信息本来就是放行的。Windows 无 OS 沙箱。Linux 侧的改动只有代码核对、没有实机运行证据（行为锁只在 darwin）。
- **不变项**：写授权卡与撤销、网络设置、写域设置、严格 / 宽松两档、命令结果里的沙箱 tag（`seatbelt/net-on/fdw` 等）、三态决策、Windows 路径、IPC 与线协议；`FULL_DISK_WRITE_DENY_DARWIN` 的七个系统目录与 `/usr/local` re-allow 未增删。
- **已知限制与待办**（设计 §12 与附录 B 的 B12–B13 有全表）：逐项标来源（2026-12-22 整分支评审 I5）——既有：`mach-lookup` 全放行（钥匙串可经 securityd 查询）；负责人已接受：Docker 可绕过四条核心；本轮新开、**待负责人知悉**：`iokit-open` 全类放行（摄像头、麦克风另受系统 TCC 管控，未测）、`sysctl-write` 放行、`mach-priv-task-port` 放行（原写「同用户的可调试进程可被附加」，**未证实**——评审的探针里对同用户、adhoc 签名的目标，`task_for_pid` 在沙箱外对照里同样被内核拒绝，`kern_return=5`，macOS 26.5.2）；待负责人定：自启动清单之外的高价值配置（如 `~/.gitconfig`）与 PATH 目录（`/usr/local/bin`〔full-disk 下显式 re-allow〕、`~/.cargo/bin`、`~/.local/bin`——与自启动文件同一威胁模型）不在保护内。执行期发现、均未处理——full-disk 下后台命令结束后的读取不附固定提示；路径提取器认不出的写法（`cd ~` 后的相对路径、`sed -i` 的临时文件名）仍弹授权卡；子进程与主进程的提取口径不同（极端形态下子进程判只含自启动位置、迟到兜底却弹卡）；运行中的后台命令读到自启动位置的失败签名时仍是通用提示；rc 文件是指向清单外的符号链接时（dotfiles 用户）按真实目标判、不命中清单；cargo / rustup 形态的报错行（`error: Permission denied (os error 13)`）仍会把 `error` 当成相对路径（Node 形态的同类误提取已随修复波 A11 修掉）；`cp -Rp src/. ~/` 的真实多行输出不附固定提示（2026-12-22 复审残留修复 R2 之后仍开放——祖先目录自身的操作已不弹卡，但这条命令的第一行 `unable to copy extended attributes to …` 带出源路径噪声、`<家目录>/./<x>` 进 HOME 第一级归一后落成 `~`，两处都是既有的提取 / 归一口径；整台电脑写域下只剩裸 EPERM，默认写域下照旧弹卡并空转到轮次上限）。验收查出、同样不在本批处理的两条既有缺陷（2026-12-21，均 main 既有）——D1：非写入的 `Operation not permitted`（`kill -0 <沙箱外 pid>` / `ps`）被按签名的写拦截检测当成写越界、误弹写授权卡，默认写域下回合挂起到用户处置、拒绝后真实输出被整段替换，整台电脑写域下多一张孤儿卡（迟到兜底用写死的 `seatbelt/x`；本批把「`ps` 不可用 / 给沙箱外发信号被拒」写进了工具描述，这类输出更容易出现——推断，未测）；D2：设置页「已允许写入的位置」不列授权卡放行的目录（卡放的是会话级授权，列表只读工作空间级）。**待**：Linux 两处与 macOS 不对齐（设备节点是 `--dev /dev` 最小集、用不了 `/dev/dri` 下的 GPU；full-disk 下没有自启动位置保护——须在 Linux 实机或 CI 上验证后才做）；`open` 与 LaunchServices——验收证实沙箱内 `open -a` 能启动应用（应用由 LaunchServices 在沙箱外拉起；在整台电脑写域下验的；`open x.command` 同理可一步到位——评审指出、未实测），沙箱外执行的一条现成通路、改前就如此，是否拦截**待负责人定**；D1 / D2 是否立项；自启动清单没有盖住 `~/.config/autostart`、`~/.config/systemd/user`、fish 的 `functions` 与 `completions`、`~/.xprofile` / `~/.xinitrc`——补条目等于扩限制，**待负责人定**。评审遗留的小项：与锁的鉴别力 / 文档措辞 / 测试装置有关的几条——`policy.test.ts` 的 `.docker` 断言只查整条（拦不住「只挡 `~/.docker/config.json`」的回退）、`macos.test.ts` 几处 `indexOf` 次序断言在前一项缺失时空转、「confined 没有凭据写 deny」只查 `.ssh`、行为锁对自启动位置只验「创建新文件」且没有「只许写 workspace」的阳性半边、行为锁装置三处、若干注释与措辞——已随整分支评审的修复波处理（2026-12-22，设计附录 B 的 B14）；**仍开放的评审遗留小项见计划文末『终审分诊结论』**（`docs/plans/2026-12-20-sandbox-default-allow-core-deny.md`），例如 bash 描述「仅工作空间时只能写 workspace 与临时目录」没提写到其它位置会先弹授权卡、放行后自动重试（运行期由 `WRITE_BLOCKED_HINT` 补上）。
- **门禁与悬置**：任务 1–5 与 4b 逐一通过评审（各任务点名范围的通过数与变异自证记在执行台账与计划的实施期修订段）。**全量门禁**（2026-12-21 在 `27d1a59a` 上取数；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0，改动 / 新增的 16 个 electron 测试文件手工 eslint 0 errors / 0 warnings，真实库 `immutable` 只读核对前后一致；electron 808 文件 / 9616 用例〔804 文件 / 9596 用例通过，**1 文件 / 1 用例失败**——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径检出里对路径长度脆弱的断言、非回归（单跑 3 次同一断言，测试与实现相对 main 逐字相同），3 文件 / 19 用例为平台条件跳过；较 main 的 807 文件 / 9541 用例净增 1 个测试文件、75 用例〕，renderer 316 文件 / 5292 用例全绿（本分支不涉及 renderer 源码）。**隔离真机验收**（`momo-acceptance`，隔离实例 + mock 模型、构建产物直启，设计 §11 六个锚点 + 派单补充项，2026-12-21）：**pass 17 / fail 1 / n-a 1（共 19）**，六个锚点零 fail；fail 是 D1（main 既有），n-a 是「被拒时弹不弹系统授权框」的肉眼确认（按日志旁证没有弹）；报告 `.omo/qa-reports/2026-12-21-sandbox-default-allow-core-deny/report.md`（gitignored）。关键结论：整台电脑写域沙箱内 GPU 与硬件编码 8 项全 OK（默认写域下同样）；Docker 默认可用；两种写域下 bash 与 `write_file` 都写不进 `~/.zshrc`、带固定提示、不弹卡、文件未变；断网 / 恢复生效；写授权卡、撤销、两个设置开关与改前一致（依据是相关文件相对 main 零改动加运行时行为与既有实现吻合，没有在 main 上并排实跑）；沙箱内 `open -a` 能启动应用（在整台电脑写域下验的）、`(deny appleevent-send)` 有效。**整分支评审修复波**（2026-12-22，评审 0 Critical / 5 Important / 9 Minor；提交 `da41b396` … `ce716f41`，设计附录 B 的 B14）修掉四条核心层面的三处：bash 侧核心 3 的「目录改名落位」（I1——逐条目 deny 盖不住把备好的目录改名到父 / 祖先目录上）、文件写侧核心 3 的悬空符号链接（I2）、默认配置（net-on × confined）没有「不得有全盘写放行」的锁（I3）；另修后台读取的提示改回追加（M1）、NFD 拼写（M2）、`run_js` 通道的固定提示（M8）与若干锁的鉴别力；控制者读修复波报告后裁定并入的两项也已处理——bash 侧的 NFC 归一化（A10，两侧同一判法）、Node 形态报错行的误提取（A11）。范围复审在修复 diff 里留下 4 条 Minor 残留，已于同日修掉（设计 B14 末条）：提示层补反向规则——修复波给祖先目录加的 literal 写 deny 没有提示层对应面，默认写域下 `mkdir ~/.config` 这类操作弹一张放不开的授权卡并空转到轮次上限（R2，`649a8b60`）；`run_js` 通道不再把 argv 当命令文本（R1，`98e5c059`）；九条悬空链接用例补 win32 守卫（R3，`1d6b6987` / `dc183509`）；`(?!:)` 的理论代价写进注释（R4，`8b5c9d28`）。残留修复之后同样没有重做隔离真机验收。修复波之后**没有重做隔离真机验收**——新增的行为证据是真内核上的行为锁（`seatbelt-behavior.darwin.test.ts` 23 条、`sandboxed-exec.test.ts` 的 2 条真沙箱用例）。**修复波之后的全量门禁**（2026-12-22 在 `8f7fd114` 上取数——最终产品代码 `98e5c059`，其后只有测试、注释与文档；先重建 `electron/dist`，两个 workspace 依次各跑一遍）：build / typecheck / lint 退 0；electron 808 文件 / 9660 用例〔804 文件 / 9640 用例通过，**1 文件 / 1 用例失败**——仍是 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径检出里对路径长度脆弱的断言、非回归（本检出的 Electron 二进制路径 192 字符；单跑 3/3 同一断言，测试与实现相对 main 逐字相同），3 文件 / 19 用例为平台条件跳过；较修复波前的取数（`27d1a59a`：808 / 9616）多 44 用例（全在通过数），较 main（807 / 9541）多 1 文件 / 119 用例〕，renderer 316 文件 / 5292 用例全绿（本分支不涉及 renderer 源码）；改动 / 新增的 17 个 electron 测试文件手工 eslint 0 errors / 0 warnings；`electron/dist/main` 的静态导入环仍是 4 个既有环（61 / 8 / 3 / 2 个模块）——用合并基 `deed6755` 的原样构建做了成员级对比，四个环的成员与环内边逐字相同，本分支新增的 6 条边无一落在环里；真实库与真实家目录的只读快照前后逐字节相同。仍待负责人：锚点 6 那一次肉眼确认；真实模型会不会照新描述选对做法（mock 下不可验）；`open` 是否拦截；D1 / D2 是否立项；存量场景是在隔离实例的新建工作空间上验的，真实的「视频生成测试」工作空间没有重跑。Windows 不涉及；Linux 侧没有实机运行证据。

### 防线

- **原则锁（白名单）**（`tests/sandbox/macos.test.ts`）：渲染出的 profile 里每个以 `(allow ` 开头的行必须恰为 `(allow default)`、以 `(allow file-write* ` 开头、或恰为三目标 signal 放行，在 `networkEnabled` × `writeScope` × `extraWriteDirs` 的八种组合上各检一遍，另有非空转守卫、行先 `trim`、全文 `(allow ` 出现次数等于行首 allow 行数——拦住任何兼容性的逐项 allow，防止退回「默认拒绝加白名单」（实施期由拼写黑名单改成白名单，附录 B 的 B7）；confined 的组合另断言含拒全盘写、不含全盘写 allow——新装实例的默认配置是 net-on × confined，此前没有这道锁（2026-12-22 整分支评审 I3）。
- **骨架与次序锁**（`tests/sandbox/macos.test.ts`、`sandboxed-spawn.test.ts`、`tests/agent/tools/shell-net-trust.test.ts`）：`(allow default)` 居首、不再有 `(deny default)`；凭据目录读 deny 在其后；自启动 deny（含祖先目录的 literal deny）在两种写域下都排在全部写 allow 之后，祖先的 literal deny 不得写成 subpath（会连 `~/.config/<别的 app>`、`~/Library/Caches` 一起拒）；信号先拒后放、没有 `target others`；`(deny appleevent-send)` 在位且位于信号段之后；网络开时无任何 network 规则、关时 `(deny network*)` 是最后一条；两段逐字节快照（confined / full-disk）。旧 profile 事实的断言换成新事实（`expectNet` 改为靠 `(deny network*)` 判网络关）。
- **清单锁**（`tests/sandbox/policy.test.ts`）：敏感清单不再含 `~/.docker`；自启动清单 18 条、顺序锁定（期望值用 `path.join` 构造，win32 上不红）；`buildPolicy` 把它透传进 `protectedWritePaths`、不做存在性过滤；`isProtectedWritePath` 的正向规则、反向规则、大小写折叠、HOME 两种拼写，以及与 `splitProtectedPaths` 的同步锁（同一批输入同答案；2026-12-22 复审残留修复 R2 起输入表含祖先形态——`~`、`~/Library`、`~/.config`、`~/.config/fish`，home 取两种拼写各跑一遍，祖先形态两侧都必须是真命中）；祖先目录清单由条目清单派生（四条 + 派生关系双向 + 顺序）；darwin 上的 NFC 归一化；`.docker` 之下不得有任何条目；四处 `indexOf` 次序断言带「在位」守卫（2026-12-22）。
- **行为锁**（`tests/sandbox/seatbelt-behavior.darwin.test.ts`，真实 `/usr/bin/sandbox-exec` 跑渲染出的 profile，非 macOS 整组跳过，23 条——2026-12-22 整分支评审修复波补 12 条）：给自己起的子进程发信号成功；杀沙箱外的进程被拒；凭据目录不可读；confined 拒全盘写（不是自启动位置、不带授权的普通文件探针）；自启动位置写入被拒（confined / full-disk）；授权父目录 `~/Library` 后 LaunchAgents 仍写不进；网络关连本机端口被拒、网络开成功；伪终端节点可打开；POSIX 共享内存可用（python3 起不来时跳过）；只许写 workspace 的阳性半边（`cwd` = 工作空间，与生产同形）；网络开 × confined（新装实例默认配置）下的拒全盘写；自启动位置的覆写 / 挪走 / 大小写变体 / 硬链接与符号链接落位被拒；`python3` `os.rename` 的四种目录改名落位被拒（full-disk 三种、confined + 授权 `~/.config` 一种，带阳性对照）；祖先 literal deny 的两条零误伤对照（家目录、`~/Library`、`~/.config`、`~/.config/fish` 里建新条目与读取照常；`cp -R <目录> ~/x` 与 `git clone <本地仓库> ~/y` 照常）。
- **自启动不弹卡——bash 侧**：判定矩阵与 LaunchAgents 目录形态（`tests/agent/tools/sandbox-write-hint.test.ts`）；子进程三处收尾的真跑接线锁与两条负控制（`shell-tools.test.ts`、`shell-background.test.ts`——非沙箱 tag 不附提示、读取门控的入口条件；读取门控命中自启动位置时「原输出在前、提示在尾」，auto / explicit 各一条，2026-12-22）；Node 形态报错行的三条锁（`sandbox-write-hint.test.ts` 两条判定级 + `shell-tools.test.ts` 一条真实 seatbelt + 真实 node 的整链锁，A11）；`policy.test.ts` 同步锁的 Unicode 一组与 `sandbox-write-hint.test.ts` 的 NFD 用例（A10）；迟到兜底（`tests/sandbox/write-blocked-emit.test.ts`——只含自启动位置时不产出授权信号）；祖先目录形态（2026-12-22 复审残留修复 R2）——判定级三条（三种报错行 → 只算 protectedOnly、带 `.` 段的 `<home>/.`、祖先路径混有普通路径只对普通路径弹卡且祖先之下的普通子路径照常弹卡）、接线三条（回显三种报错行、混有普通路径、真实 seatbelt 下 `mkdir` / `xattr` 走整条链，HOME 指到临时目录）、迟到兜底两条。这组锁只管「被拦路径只含自启动位置」的形态；写拦截检测本身按输出里的签名判、不分来源，非写入的 EPERM 仍会误弹卡——那是验收查出的既有缺陷 D1（见上「已知限制与待办」），不在本批处理。
- **自启动不弹卡——文件写工具侧**：`tests/files/workspace-fs.test.ts`「写模式 × 自启动位置」（extra 根已覆盖 HOME、相对路径、`rename` 目标端、删除 / 建目录 / touch、符号链接别名、读不受影响、兄弟路径、反向规则、大小写折叠，以及 `AUTOSTART_WRITE_DENIED_PREFIX` 的逐字文案契约；「× 悬空符号链接」三类——指向自启动位置、指向工作空间外普通路径（含凭据目录里尚不存在的文件）、链接自身在 extra 根内而目标在外，另有落点在根内照常写得进与循环链接退化保持现状，2026-12-22；九条带 win32 守卫——`WorkspaceFS` 的符号链接解析在 win32 不启用，按平台跳过 `itPosix`，不 mock `process.platform`，2026-12-22 复审残留修复 R3）；`tests/agent/tools/write-grant-tool.test.ts`（`runWithWriteGrant` 的映射——类型化错误、被包了一层、普通越界行为不变）；`tests/agent/tools/write-grant-file-tools.test.ts`（真实 `WorkspaceFS` + 真实工具链，五处写意图预检各一条接线锁，未被授权与已被授权两种形态）；`tests/agent/tools/office/office-tools.test.ts`（`office_copy` 不写账本、不弹卡）。
- **判定只住在一处**（`tests/agent/tools/sandbox-write-hint.test.ts`，源码读取型锁）：剔除原语 `splitProtectedPaths(` 与 `autostartProtectedPaths(` 只许在 `sandbox-write-hint.ts` 与 `sandbox/policy.ts` 里被调。
- **`run_js` 通道**（`tests/agent/tools/sandboxed-exec.test.ts`，2026-12-22）：darwin + strict + seatbelt 真沙箱下写自启动位置 → `stderr` 在裸 EPERM 之后逐字附固定提示、文件没被建出来；两条负控制——写工作空间外的普通路径只有裸 EPERM、非沙箱 tag 下同形输出不附提示；脚本文本里带 `console.error` 这类词时写自启动位置仍逐字附固定提示（2026-12-22 复审残留修复 R1——此前 argv 拼接串被当命令文本扫描，argv[0] 的绝对路径成了「其余路径」、提示被吃掉），负控制——同样的脚本文本写工作空间外的普通路径仍只有裸 EPERM。HOME 指到 `/private/var/tmp` 下的临时目录（`os.tmpdir()` 在 confined 可写面里，负控制的探针会写得进）。
- **描述锁与文案契约**：`tests/agent/tools/shell-tool-description.test.ts`（linux / darwin 两段逐字锁，posix 不再有三处与事实不符的说法）；`tests/agent/tools/process-tools.test.ts`（含 `process_kill` 平台限定语的回归锁——删掉限定语即红）。
- **测试安全**：electron 的测试护栏不重定向 HOME，所以行为锁与 `workspace-fs.test.ts` 的写模式用例都在测试内把 HOME 指到临时目录（`beforeAll` 设、`afterAll` 还原并删除）；行为锁在 HOME 没能重定向时逐条 skip，绝不在真实家目录上跑。
- **隔离真机验收**（2026-12-21，`momo-acceptance`，隔离实例 + mock 模型、构建产物直启）：pass 17 / fail 1 / n-a 1（共 19；设计 §11 六个锚点零 fail）——整台电脑写域与默认写域沙箱内 GPU 与硬件编码 8 项全 OK、Docker 默认可用、两种写域下 bash 与 `write_file` 都写不进自启动位置（固定提示、不弹卡）、断网 / 恢复生效、`open -a` 能启动应用、Apple Events 被拒；fail 与另一条缺陷都是 main 既有的 D1 / D2、不在本批处理。报告 `.omo/qa-reports/2026-12-21-sandbox-default-allow-core-deny/report.md`（gitignored）。
## [未发布] — 成员级模型配置与会话临时模型（alpha.99 打包）

`2.1.0-alpha.99`。本日打包覆盖 12-15 之后合入的四批特性（任务看板 UI 优化、成员级模型配置与会话临时模型、用户插话回应义务、工作空间删除与解散会话的数据收尾）；后三者的账本见下方既有小节，本节补「成员级模型配置与会话临时模型」此前缺失的研发账本（上游只改了版本号为 alpha.97 又未打包）。

依据 spec `docs/specs/2026-12-15-member-session-model-override-design.md`（实施期修订见附录 C，R-P1–R-P14）与计划 `docs/plans/2026-12-16-member-session-model-override.md`（13 个任务）；分支 `feat/member-session-model-override`；消费面矩阵 `.omo/feature-matrices/2026-12-15-member-session-model-override.md`（W1–W5 已回填）；隔离真机验收首轮 pass 22 / 27、验收缺陷修复波回归 pass 10 / 10（缺陷 0）。

- **模型三层取值**（会话临时 > 成员配置 > 资源库定义）：取舍「**模型从定义上的一个字段变成三层取值——成员配置落库、改配置不停机，会话临时模型按轮随 task-config 下发、不动运行时池**」；解析链单点 `agent/member-model.ts`（`resolveMemberModel` / `resolveTurnModel` / `applyMemberModel` / `buildTurnModelOverride`），直读锁 `member-model-lookup-lock.test.ts` 与叶子锁 `member-model.test.ts` 把守；思维配置按层取值（成员 / 会话留空 = 跟随模型级，不继承定义的）
- **新增迁移 097**：`workspace_agent_members` 加模型三列与密钥归属列（`api_key_override_provider_id`）、新表 `session_model_overrides`（按会话 + 成员一行）
- **写入与生效**：`agent:setMemberModel` 成员配置走池内重配置（池内换芯下一轮生效）；`session:setModelOverride` 单事务、返回更新后的会话成员清单、不触发任何重配置（选了与配置相同 = 清除临时行）；`AgentRunner.executeTask` 单点解析临时模型随 `task-config` 按轮下发（十字段全必填、`streamIdleTimeoutMs` 恒发实际供应商有效值）；未配置成员按会话临时模型冷启动（`RouterService.pullUpRunner` 四个自动拉起点 + `task/resume.ts`），回合起点三层皆空以明确错误收尾；成员配置 / 定义 / 自改模型写入后广播 `session:listChanged`
- **成员密钥覆盖绑定「成员 + 供应商」**：`resolveApiKey(instanceId, providerId)` 仅在归属匹配时才用覆盖密钥——成员 / 会话换到别的供应商时不会把 A 的密钥发给 B；删供应商：定义与成员配置引用阻断、会话临时引用自动清除后放行
- **跨节点镜像**：快照按成员配置模型导出（不含会话临时），落位写成员覆盖、定义零写入；镜像链选中的供应商与模型就是目标定义已有的 → 不写（R-P13）；顺手修 main 既有两个缺陷——重镜像复用既有定义时思维配置被清成 NULL、成员卡片模型名被悬停操作行挤没
- **界面四处**：成员编辑弹窗与成员卡片（空串模型名单点 `session-model-label.ts` 显示「未配置」）、会话头部模型芯片 `SessionModelChip`（16px 轨道下限收缩方案）+ 两级联动浮层 `ModelCascadePopover` + 同步弹窗 `SyncModelDialog` + `SessionMemberPanel` 单成员换模；打开浮层无条件后台重拉当前会话成员
- **悬置与已知限制**：头部芯片收缩方案（设计 R-P10，含 16px 下限）待负责人在预览门禁确认；真实模型 / 密钥下的端到端、真实双节点与 Windows 未验；main 既有 K7（会话头部工具按钮窄列折行）/ K8（改写定义模型后不重配置 / 不广播的四条路径）/ K9（成员改能力仍提示需重启）另行立项

## [未发布] — 工作空间删除与解散会话的数据收尾（修复删除报错，删除后不留归属数据）

依据 spec `docs/specs/2026-12-19-workspace-delete-teardown-design.md`（附录 A 为负责人裁定 U1–U5、附录 B 为审稿修订 R1–R6、附录 C 为实施期修订 C1–C10；已知限制见其 §8）与计划 `docs/plans/2026-12-19-workspace-delete-teardown.md`（13 个任务，第 13 个是隔离真机验收；执行期修订 R-1…R-13 与文末「执行期核对（续）」）。分支 `fix/workspace-delete-teardown`（基线 `main@65c86cfb`，代码提交 `c42b27fe` … `afe3bb37`，2026-12-19 / 20；整分支评审修复波 `4e943474` … `0f5191d1`，2026-12-20）；消费面矩阵 `.omo/feature-matrices/2026-12-19-workspace-delete-teardown.md`（gitignored，W5 已回填自动化证据）；执行台账 `.superpowers/sdd/2026-12-19-workspace-delete-teardown/progress.md`。**本批未动版本号（修复类，三处 `package.json` 仍为 `2.1.0-alpha.98`）。** 背景：用户删除工作空间报 `FOREIGN KEY constraint failed`、删不掉——指向 `workspaces` 的外键里有两条没有 `ON DELETE CASCADE`（`session_groups`、`memories`），建过会话分组 / 有工作空间级记忆的空间都删不掉（负责人库里 6 个有 4 个）；另有一批表根本没有外键，删除后留下没人清的孤儿行——解散会话只删会话行，是孤儿数据的主要来源（负责人库里 355 条消息的会话已不存在、拖着约 16 万条事件）。

### 改动

- **删除工作空间不再报错**（`storage/workspace-teardown.ts` / `workspace/crud.ts`）：不加迁移、不关外键，改为在一个事务里按依赖顺序显式清掉归属该空间的全部数据（会话与消息及其事件、任务与依赖、记忆与它的全文索引、会话分组、任务分组、变更日志、工具调用、扫描基线、git 策略、hub 绑定——13 张表 + 1 个索引）；任一步失败整体回滚，工作空间原样保留。
- **删除分三段：先停、再删、后收尾**（`workspace/delete-workspace.ts`）：先停掉该空间在跑的智能体（停不住就不删）、各会话的活跃流与在途链、MCP 连接与浏览器视图；再删数据；最后清掉钥匙串里的成员密钥覆盖、hub 侧的组绑定、变更日志快照目录、该空间用 `process_keep` 保留的后台服务与界面本地偏好；删行提交之后处理器保留的收尾（文件索引释放 / 插件服务停止 / `workspaceClosed`）逐步兜底，任何一步失败只 warn、不报成删除失败、不跳过其余步骤。**磁盘上的目录与文件保留**（不实现删目录）。
- **解散会话真正删除数据**（`im/session-ops.ts`）：此前只删会话行、消息与事件全留下；现在先停掉该会话的活跃流，再在同一事务里删掉它的消息、事件、压缩事件、文件读记录与会话级记忆。
- **迟到的流事件不再堵死落盘**（`agent/stream-relay.ts` / `storage/messages/event-buffer.ts`）：已删会话的流事件在入口丢弃；事件缓冲落盘遇外键失败时剪掉已删消息的事件——此前一条迟到的事件就能让全应用的事件都落不了盘。
- **启动时清扫历史孤儿行并按应用层分词重建记忆索引**（`storage/workspace-teardown.ts` / `main/index.ts`）：启动后按同一份归属清单清掉「归属已不存在」的行，幂等，只在真删了行时记一条 info；记忆全文索引每次启动按主表、按 jieba 分词重建（被 rowid 复用掩盖的漂移，任何检测都查不出；不用 FTS5 自己的 `rebuild` 命令——它按原文重新分词，中文检索会全部落空；应用层重建的成本——实现者实测 186 条中文记忆热态 8–10ms、首次含 jieba 词典冷加载约 73–75ms，2000 条热态约 100ms、首次约 168ms（每条约 50µs——逐行 jieba 分词 + 逐行 `prepare`））；清扫排在压缩快照后台回填之前，不再给孤儿消息白写快照。
- **记忆的中文检索不再被索引残留污染**（`storage/memories/repo.ts`，整分支评审修复）：删除或修改一条记忆后，它的中文旧词不再留在全文索引里。此前索引行的删除按原文重新分词，删不掉分词后才有的中文词项——记忆删了，搜它的旧词仍能命中之后复用同一行号的新记忆（单条删除 / 修改的既有缺陷，本分支的成批删同病）；现在索引行只经 FTS5 `delete` 命令带分词值删除。英文词看不出这个缺陷。分词器（jieba）不可用时删除照常——删除记忆、解散会话、删除工作空间与启动清扫里的记忆删除不再因此失败，索引项留给下一次成功启动的重建（定点复审后的第 2 轮修复；更新记忆在这种模式下本来就会整体失败并回滚）。写事务改 `BEGIN IMMEDIATE`：runtime 子进程里回合内首次调用 `memory_forget` 不再报 `database is locked`（定点回归验收 D1——deferred 事务先读、中间是 jieba 词典冷加载、后写，读快照被主进程的事件落盘弄过期，忙等处理器不介入）；删除工作空间 / 解散会话的事务同改。
- **两个确认弹窗的文案改为与实际一致**（`WorkspaceTabs.tsx` / `RoomList.tsx`）：删除工作空间——「将从 Momo Studio 移除工作空间「{名称}」及其全部会话、任务、记忆，不可恢复；磁盘上的目录与文件保留」；解散会话（单条 / 批量）——「全部消息将被删除，不可恢复」。
- **防线**：新增归属审计锁（`tests/storage/workspace-teardown-audit.test.ts`）——今后新增带归属键（`workspace_id` / `session_id` / `task_id` / `message_id` / `depends_on_task_id`）却既没有级联外键、也没登记拆除清单的表，测试直接变红并给出两条出路。
- **不变项**：不加迁移、不改 IPC 通道与事件名（`workspaceClosed` / `sessionEnded` 照发）、不动 `workspace_mirror_registry`、不删磁盘目录、不做 `VACUUM`。已知限制（设计稿 §8 有全表）：不经流中继的迟到直写可能在删除后落成孤儿行（由下次启动清扫兜底）；解散后任务上的会话链接保留原值（既有行为）；停止途中被拉起的运行时不会被停（彻底修法是在拉起路径加「正在删除」闩，另行立项）；离线时 hub 侧留一条登记；保留的服务按进程组结束、不核对身份（继承自 `process_kill`）；历史孤儿密钥与历史保留服务不追溯；清掉的行不缩小库文件；启动清扫是同步 SQL、`messages` 全表扫描（负责人库量级毫秒级）。
- **门禁与悬置**：2026-12-20 在 `afe3bb37` 上取数（先重建 `electron/dist`，两个 workspace 依次各跑一遍）——typecheck / lint 双绿，改动 / 新增的 16 个 electron 测试文件手工 eslint 零告警；electron 806 文件 / 9510 用例〔803 文件 / 9491 用例通过，3 文件 / 19 用例为平台条件跳过；零失败〕、renderer 316 文件 / 5292 用例全绿。整分支评审修复波之后同日在 `0f5191d1` 上再取一遍（同样先重建、依次各跑）：build / typecheck / lint 退 0，修复波改动 / 新增的 9 个 electron 测试文件手工 eslint 零告警；electron 807 文件 / 9532 用例〔804 文件 / 9513 用例通过，3 文件 / 19 用例为平台条件跳过；零失败〕、renderer 316 文件 / 5292 用例全绿。定点复审后的第 2 轮同日再取一遍（`56453c82` 的内容，同样先重建、依次各跑）：build / typecheck / lint 退 0，electron 807 文件 / 9537 用例〔804 文件 / 9518 用例通过，3 文件 / 19 用例为平台条件跳过；零失败〕、renderer 316 文件 / 5292 用例全绿。定点回归验收 D1 后的第 3 轮同日再取一遍（`87707fe8` 的内容）：build / typecheck / lint 退 0，electron 807 文件 / 9541 用例〔804 文件 / 9522 用例通过，3 文件 / 19 用例为平台条件跳过；零失败〕、renderer 316 文件 / 5292 用例全绿。**隔离真机验收（设计 §7 九项，Task 13，2026-12-20）：pass 8 / fail 0 / n-a 1，缺陷 0；整分支评审结论 With fixes（1 条 Critical + 1 条 Important，都在记忆索引的令牌化机制上），已由修复波修掉（附录 C10）；定点复审后的第 2 轮修掉删除路径对 jieba 的硬依赖等残留项（附录 C10 的第 2 轮补记）。定点回归验收一项（中文记忆 → 重启 → 检索仍按词命中；删除工作空间后旧词不再命中）已执行（2026-12-20，隔离实例，R1–R6 全过；同时查出回归 D1——runtime 子进程里回合内首次调用 `memory_forget` 报 `database is locked`，同日第 3 轮修掉）；D1 修复后的隔离实例复验已执行（2026-12-20，RC1–RC4 全过——新拉起的三个运行时进程里「首个记忆工具调用即遗忘」3 / 3 成功；缺陷 0）。待负责人：Windows 真机复验保留服务的结束路径与快照目录删除的真实失败路径；hub 绑定的工作空间删除后的组面板状态（需 hub）；真实库上那 4 个此前不可删的工作空间自己删一次。**

## [未发布] — 用户插话回应义务（插话必得回应）

依据 spec `docs/specs/2026-12-16-user-interjection-response-design.md`（规则 R1–R8、不变量 INV-R1–R8；附录 A 为 Builder Check 裁定、附录 B 为实施期修订 B1–B10 与测试落地事实、附录 C 为整分支终审修复波）与计划 `docs/plans/2026-12-16-user-interjection-response.md`（10 个任务；执行期修订见文末）。分支 `fix/user-interjection-response`（基线 `main@f2a49d1c`，代码提交 `5d5283ca` … `19f32f48`；2026-12-19 把 main@9043853c 并入本分支，其后的整分支终审修复波——第 1 轮代码与测试 `ebd03808` … `e3726aad`〔含产品代码提交 `2c35f680` / `a38d3407`〕，第 2 轮注释与文档 `4ba01294` / `5a87333a`，第 3 轮取数回填 `bfcd1b65`，及其后的注释与文档提交；验收之后的冒烟 S6 查出验收缺陷 D1〔周期闭合后的回落派发那一轮当前轮输入行双拼〕，修复的产品代码 `9f552109`——见设计稿附录 C）；消费面矩阵 `.omo/feature-matrices/2026-12-16-user-interjection-response.md`（gitignored，W1–W5 已回填——全量门禁、一次性核对、隔离实例验收）；执行台账 `.superpowers/sdd/2026-12-16-user-interjection-response/progress.md`。**本批未动版本号（修复类，三处 `package.json` 仍为 `2.1.0-alpha.98`）。** 隔离实例回归验收（Task 10，`momo-acceptance`，隔离实例 + mock 模型、构建产物直启，2026-12-18 / 19）：**pass 8 / 9**——T1 工具执行期间插话、T2 正写最后一段时插话、T3 周期会话 8 秒合批注入、T4 任务会话补充指令（口径：本机任务执行会话没有独立的「补充指令」框，实测的是底部输入框，另经 IPC `task:steer` 直测调用点）、T5 重启后、T6 回执不触发回应轮，补充轮 E1（`task:steer` 打到不该接的任务六次全被人话拒绝且零副作用）、E2（同一等待期两条插话合并成一次回应轮）；**T7 blocked**（委派任务发起方的远端面板去重——本机无 hub 双实例）；缺陷 0；报告 `.omo/qa-reports/2026-12-16-user-interjection-response/report.md`（gitignored）。验收之后的隔离实例冒烟（S6）查出验收缺陷 D1——周期闭合后的回落派发那一轮，当前轮输入行在模型上下文里出现两次；已修（`9f552109`，只认紧邻——不跳过族、不越过系统行，见设计稿附录 C），S6 复验由控制者另行安排。实测「插话 → 回应」时延 T1 18.3 秒、T1b 13.5 秒、T-002 18.2 秒、T2 7.8 秒、T3B 8.0 秒——受在途工具调用剩余时长与 8 秒合批窗口约束（不变项「投递时机不变」）；想让插话更快被回应是另一个议题（打断在途工具），不在本分支。覆盖边界：App 级没有用例、只有单测 / fork 锁的——INV-R5 的「裁决 / 系统提示」半边、INV-R8（没被读到的插话）、续跑首轮回应轮、静默叫起回合的空行定格；Windows 未验。背景（2026-12-15 / 16 生产实录，Windows alpha.98）：agent 回合进行中用户插话，agent 照原样继续干活、正文 0 条——两例都在下一个工具边界被读入（思考里逐字引用了原话），缺的是「读到了」之后的回应；排查顺带发现插话 drain 的 `steer` 事件自 9 月起从未落库，插话因此从后续回合的模型上下文里消失。

### 改动

- **协议字段 `respond`（R1）**（`agent-runner.ts` / `stream-chunk.ts` / `runtime-entry.ts` / `runtime-config.ts` / `stream-relay.ts` / `turn-reconstructor.ts`）：「这条 steer 是用户插话」由发送方显式声明，沿 `SteerOptions` → IPC → 子进程 `pendingSteers` → drain 的 `steer` chunk → `message_events` 的 payload → 续跑重放项 `SteerReplayItem` 一线透传；只在为 `true` 时携带，不带时载荷零变化。子进程不从 `injectKind` 推断。
- **回应轮（R2 / R3）**（`runtime-entry.ts` `runChatLoop`、`prompt-hints.ts` `buildSteerRespondHint`）：drain 读到带 `respond` 的插话 → 先强制换行（回应落在用户消息下方的新段）→ 其后第一次模型请求不带工具、system 追加回应指令 → 返回即压回正文、丢弃本轮 tool_calls、不重试；分支排在回合结束判定与收尾校验（F1 / 任务对账）之前，回应轮不扣工具预算。**实施期修订（附录 B1）**：回应之后再压一条合成 user 续作提示（`[系统] 上述回应已发给用户，请继续完成原任务；用户插话里如有新要求，一并处理。`），请求不以 assistant 收尾；前缀登记进合成条前缀表，不成为压缩锚点。
- **回合末不收工（R4）**：既有「未读回执不收工」的判定扩为「回执或带 `respond` 的插话」——取代 09-08 §5.4「流末未消费的补充不重派发」对用户插话的那一半；裁决、周期超时聚合、裸 steer / 系统提示不触发。
- **`steer` 事件落库（R5 / INV-R6）**（`runtime-spawner.ts` / `stream-relay.ts`）：转发白名单补 `'steer'`（此前漏项——子进程发的事件在主进程被静默丢弃，生产库 `steer` 事件 0 条）；`stream-relay` 的 steer 分支只落带 `respond`（用户插话）与带 `receipt`（回执注入）的两类，子进程照发其余 chunk、到了主进程不落事件。回执注入事件自此才落库（生产库此前 0 条），11-26 设计的「每条回执在后续回合上下文里恰好一次」的去重键这才真正生效。
- **调用点接线与日志（R1 / R6）**（`router-service.ts` / `task/ipc.handlers.ts`）：三个用户输入调用点带回应义务——`dispatchClaimingLane` a 步（非叫起回合；`turnKind === 'wake'` 维持三参）、`fireCycleUserInject`、`steerTaskRouted` 本机分支；普通插话注入成功记 info `用户消息已注入当前回合`（`sessionId` / `streamSessionId`）。
- **会话重建窗内用户行去重改证据式（R8）**（`turn-reconstructor.ts` `rebuildSessionContext`）：`sender='owner'` 的行只有在「时间窗包含它的流族里确有 steer 事件正文与它相等，或事件正文是完整合法的合批体、行正文还原为其中一段」时才跳过（判定单点是零依赖叶子 `steer-evidence.ts` 的 `steerEventRendersRow`；不对整段合批体直接比相等——会把原行再渲染一遍；空正文按相等、只认窗内的族、回执注入事件不计证据；2026-12-19 整分支终审修复波由「包含」收紧，见设计稿附录 C）——没被读到的插话自此留在后续回合的模型上下文里（此前只认时间窗：窗内即跳过，又没有事件替它渲染）。随带三条细则：当前轮输入的剔除分普通 / 续跑两种形态（事件的落库时刻是批量落盘时刻，当前轮输入行同样落在上一族窗内，分不出它与没被读到的插话；2026-12-19 加固——续跑形态往前找输入行时，晚于族基行的候选跳过；同日验收缺陷 D1——普通形态下时序最后的是周期汇总行时，紧邻它之前的用户行随它一并剔：通常是周期闭合后的回落派发把待注入的用户消息派成了本轮，这一行此前被证据式去重救回、留在历史末尾与本轮正文双拼〔只认紧邻，不跳过族、不越过系统行；规则不限定本回合是回落派发，两种窄形态见设计稿已知限制；产品代码 `9f552109`，见设计稿附录 C〕）；平行时间戳对 owner 单位单调钳制（防压缩游标落进族窗内、已摘要族复活）；续跑重放带 `respond` 的插话时首轮即回应轮。
- **远端面板去重（R7）**（`hub/view-frames.ts`）：同一聚合内 steer 帧与里程碑文本帧同文 → 丢弃 steer 帧。**实施期订正（附录 B3）**：防御性规则——执行方的里程碑行没有事件行、进不了帧聚合，真实链路不触发。
- **不变项**：投递时机、8 秒合批窗口、人工答复的排队 + 空闲叫起、回执 / 裁决 / 周期超时聚合 / 系统提示的 steer 形状、system 行的窗内去重（AL-R23）、收尾模式与自动压缩逻辑均不变；renderer 仅两处注释订正（终审修复波，无代码与界面改动）。已知限制（设计稿有全表）：不带工具的回应可能未经核实；每次插话多一轮模型调用；回合最后一瞬的窄窗口仍在；压缩切点落在救回行之前时救回行压缩后丢失（根治要改压缩尾选，另立项）；由叫起 / 任务启动触发的回合里时序最后的未读插话被剔；系统行（交接行 / 回执行）夹在当前轮输入与周期汇总行之间时输入行仍与本轮正文双拼（2026-12-19 验收缺陷 D1 修复的边界，定点复审后记为已知限制）；汇总行是最后一个 owner 单位而本回合不是回落派发时紧邻的用户行照剔（人工答复叫起紧跟回落回合：与基线相同；汇总行之前的族被整族跳过：比基线少一条指令行）；合批格式不转义——原文自带段首形态时对不上段，该行与事件渲染的那份并存、双份而不丢行；两条同文的插话一读一未读时，未读那条被认作已渲染（按正文判定分不出同文的两行）；回应与随后的终文在同一段里相连无分隔（O5，待真实模型目视定级）；发起方面板上本地镜像里程碑与远端 steer 帧可能并存（待 hub 双实例目视）。
- **文档同步**：五份上游 spec 就地加注（09-08 §5.4、§8 / 11-26 §6.8 与 §6.9 / 09-10 重建矩阵、§5.4 恢复链与 §9 第 1 条 / 09-14 状态行、§4.1、§4.2、§4.5-3 / 11-17 §4.2）；设计稿状态改「已实施（待合入）」并新增附录 B；计划就地订正 5 处并加「执行期修订」。（2026-12-19 终审修复波后的对齐：清单按 `acf9842b` 实际加过括注的位置补齐漏列；09-08 §5.4 加注里裸 steer 的去向、09-10 §9 加注补另一半原因、09-14 §4.2 与 §4.5-3 加注的匹配口径改准；设计稿新增附录 C、调用点矩阵去行号。）
- **门禁与悬置**：typecheck / lint 双绿，动过的测试文件手工 eslint 零告警（Task 9 时 22 个；终审修复波动过的 11 个；验收缺陷 D1 修复动过的 2 个）；分支 `19f32f48` 上取数是 electron 783 文件 / 9067 用例、renderer 310 文件 / 5069 用例，2026-12-19 把 main@9043853c 并入本分支、整分支终审修复波之后在 `5a87333a` 上重新取数（electron 800 文件 / 9411 用例），验收缺陷 D1 修复之后在 `68e3cf70` 上再取数〔最终代码 `9f552109`，其后只有文档提交〕：electron 800 文件 / 9418 用例〔797 文件 / 9399 用例通过，3 文件 / 19 用例为平台条件跳过；较上一遍净增 7 用例——验收缺陷 D1 的六条单位级锁与一条回合级锁，较 main 侧的 796 文件 / 9344 用例净增 4 个测试文件、74 用例〕、renderer 316 文件 / 5289 用例全绿〔两个 workspace 依次各跑一遍；fork 级用例读的 `electron/dist` 是修复后重建的产物〕；生产库副本一次性核对——T-126 那句插话在重建上下文里 1 次（改前 0 次），T-046 两条同文的「任务补充」合计 2 次（改前 1 次）。**待负责人执行：生产网关那个模型在新机制下的实际回应质量（含 O5——回应与随后的终文在同一段里相连无分隔，待真实模型目视定级）、Windows 实机、hub 双实例目视。**

## [未发布] — 任务看板 UI 优化（新建 / 编辑任务弹窗双栏 + 任务详情抽屉拖宽切双栏）

依据 spec `docs/specs/2026-12-15-task-board-ui-design.md`（附录 A 为负责人裁定、附录 B 为 Builder Check 评审裁定 R1–R6、附录 C 为实施期修订 C1–C23）与计划 `docs/plans/2026-12-15-task-board-ui.md`（8 个任务；执行期修订见文末）。分支 `feat/task-board-ui`（基线 `main@b55df70f`，合并提交 `7b61b043`）；消费面矩阵 `.omo/feature-matrices/2026-12-15-task-board-ui.md`（gitignored，W1–W5 已回填）；真机验收报告 `.omo/qa-reports/2026-12-15-task-board-ui/report.md`（gitignored；隔离实例 34 个测试点 pass 30 / fail 1〔spec §6 图标表述，已改准〕/ n-a 3，P0–P2 为零）；执行台账 `.superpowers/sdd/2026-12-15-task-board-ui/progress.md`。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.98`）。** 背景：负责人反馈新建任务表单一列字段过多、经常超出一屏且描述框只有 80px；任务详情是 380px 窄抽屉，长描述没法正常看、布局杂乱。

### 改动

- **新建 / 编辑任务弹窗 840px 双栏**（`CreateTaskDialog.tsx` / `EditTaskDialog.tsx`）：内容区壳 `flex-initial h-[600px] overflow-hidden`（视口内容区高 ≥ 763.5px 时定高 600，否则收缩保 footer 可见）；栅格 `grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5`——左栏承载全部表单字段并栏内滚动（`[scrollbar-gutter:stable]` 落在左栏滚动容器，不再经 `bodyClassName` 传给壳），右栏描述整高（label→框 4px）。批量模式同壳（左配置、右批量任务书 `resize-none`）；无路由入口（会话内 `InlineTaskSuggestion`）切批量回落 520 单列整高，判定单源 `mode === 'batch' && !routingAvailable`，切回单任务恢复 840。两弹窗的栅格壳各自内联、不抽共享组件。
- **任务详情抽屉单列分区重排**（`TaskDetailPanel.tsx`）：380px → 默认 640px；头部两行（#id + 徽标 / 标题）；「任务描述」卡（`max-h-[220px]` 内滚，空描述与纯空白描述常驻「暂无描述」）/ 基本信息 / run 时间线 / 未决请求 / 验收操作 / 变更查看 / 进入执行会话；头部与操作栏固定、滚动区内滚；操作栏分组——主操作组 + 右侧描边「取消任务」。
- **左缘手柄拖宽**（`TaskDetailDrawer.tsx` + `ui.store.ts`）：范围 480–1200、视口 80% 钳制（下限保底 480）且拖拽预览同受钳制（所见即所得）；**轻点不落库**（起点取按下时的显示宽度，仅当所见宽度变化才提交；提交值只钳 [480,1200]——存意图，视口钳制只在渲染期、不覆写存储值）；双击重置 640；`ui.taskDetail.v1` 全局持久化（读取校验：非数值 / 超界回默认）。
- **`width >= 900` 切双栏**：左功能区 `minmax(0,1.2fr)` / 右描述 `minmax(0,1fr)`，两列各自独立滚动；跨阈值时 `TaskChangesView` 被 React 重建（展开态重置，已接受）；`TaskDetailPanel` 的 `width` prop 可选、缺省 640。
- **终审修复波**：描述卡 / 头部标题行 / 警示块 / 打回理由块加 `break-words`（无空格长路径 / URL 在块内折行，不再出横向滚动条）。
- **不变项**：纯 renderer 布局重构——提交载荷 / IPC / 主进程 / 数据库零改动；字段状态机（F4 footer `form` 关联 / K8 预填快照 / `RecurrenceField` 挂载回调契约 / ESC 让位 / F6）逐字保留。已知限制：视口宽 < 1125 时双栏不可达（应用窗口 `minWidth: 960`）；Tab 序随 DOM（描述框排在左栏各字段之后）。
- **门禁与悬置**：合并结果上 electron 777 文件 / 8998 用例、renderer 310 文件 / 5069 用例全绿；整分支终审 0 Critical / 0 Important。**会话内入口预填、520 回落、批量最高形态三项待负责人带模型实例复验；remote 路由 / peer 草稿形态需接 hub 的实例复验；拖拽后有无文字选区残留待真机目视；Windows 实机未验。**

## [未发布] — 全类型模糊跳词搜索、高性能文件索引与文件夹引用（alpha.98 打包）

`2.1.0-alpha.98`。本轮打包覆盖 12-14/15 合入的三批特性；本节补「全类型模糊跳词搜索、高性能文件索引与文件夹引用」此前缺失的研发账本（上游只有提交与设计文档），另两批账本见下方小节（快速会话 / 协作会话体验优化、模型供应商流空闲超时可配置）。

依据 spec `docs/specs/2026-12-13-unified-fuzzy-search-folder-ref-design.md`（附录 A 为独立评审裁定 R1–R4）与计划 `docs/plans/2026-12-13-unified-fuzzy-search-folder-ref.md`（13 个任务）；分支 `feat/unified-fuzzy-search-folder-ref`；消费面矩阵 `.omo/feature-matrices/2026-12-13-unified-fuzzy-search-folder-ref.md`（W1–W5 已回填）；隔离真机验收 15/15 通过。

- **共享模糊引擎**（`electron/src/main/search/fuzzy-match.ts` ↔ `renderer/src/lib/fuzzy-match.ts` + 同步锁 `fuzzy-match-sync.test.ts`）：跳字子序列 + 无序多词 + 路径段匹配 + 全半角归一，长描述字段（`substring` 模式）防跳字误报，10 万多仓路径中位 2.2–8.8ms
- **后台文件索引子进程**（`files/index/file-index-worker.ts` + `file-index-manager.ts` + `workspace-file-index.ts` + `ignore-rules.ts`）：`child_process.fork`（零 `electron` 依赖，三平台打包 G3/G4 覆盖双入口），并发度 16 BFS 零每层 `realpathSync`，逐层支持多仓 `.gitignore`（直读优先，eSafeNet `proxy` 命中密文走既有 `file-io-bridge` 解密），OS 递归监听 + 写操作联动 + >200 变更双缓冲重建 + 连崩 3 次熔断降级至重构后的 `WorkspaceFS.searchNamesWithMeta`，退出时 `stop-file-index-worker`（1000ms）早于 `closeFileIoForQuit()`
- **任务直查 `task:search`**：轻量 SQLite 查询突破 500 条窗口（1500 任务 1.4–1.6ms），支持 `id` / 标题跳词 / 描述多词并继续排除 `dispatch`
- **端到端文件夹引用（选择 1）**：空 `@` 经 `rootOnly` 展示过滤后根目录文件夹，目录行点击 / 回车插入 `folder` pill、行尾「进入 →」/ `→` 钻入目录（含空格目录平滑切入限定浏览器，钻入后支持多词与退格退回）；`MessageContext.folders?`（100% 兼容存量消息）在主进程展开目录结构清单（≤200 条 + 总数）与工具聚焦指引 `<folder>` 注入 Agent，合批注入与断点重放同步保留 `folders` / `sessions`；消息气泡文件夹芯片点击调用 `file.store.revealDir` 展开定位
- **全应用其余 8 处搜索面**（`FileTree` 去二次字母重排、`RoomList`、`board.ts`、`ArchivePanel`、`TypePageShell`、`FetchDialog`、`capability-panel-model`、`SkillCategoryField`）统一接入并修掉「会话」按钮不过滤 bug
- **悬置**：Windows 实机 + 亿赛通加密环境（`proxy` 读 `.gitignore`）待负责人复验

## [未发布] — 快速会话 / 协作会话体验优化

依据 spec `docs/specs/2026-12-14-session-creation-ux-design.md`（附录 A 为 Builder Check 收口裁定 D1–D3，附录 B 为实施期修订 B1–B6 与已知限制）与计划 `docs/plans/2026-12-14-session-creation-ux.md`（8 个任务）。分支 `feat/session-creation-ux`（基线 `main@d3de5464`；整分支总审修复波 `5a009c3d`、B1 拖拽提交条件残留修复 `59202ee1`）；消费面矩阵 `.omo/feature-matrices/2026-12-14-session-creation-ux.md`（gitignored，W1–W5 已完成）；真机验收报告 `.omo/qa-reports/2026-12-14-session-creation-ux/report.md`（gitignored，隔离实例 16 pass / 0 fail / 3 n-a）。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.97`）。** 背景：非默认的单人 / 多人建会要走重弹窗，高频多 agent / 团队任务每次重复选人——「建会速度」与「单人还是多人 / 团队」耦合。

### 改动

- **统一发起器 `SessionLauncher`**：侧栏顶栏收为 `+ 新建会话 (⌘/Ctrl+N)` 与紧凑 `⚡`（1 击默认直达）；分段过滤（推荐 · 团队 · 智能体）+ 跨类型模糊搜索 + 多选胶囊带，底栏四段固定、仅中间列表滚动；宽 540px、默认高 520px、**底缘可拖拽调高且全局持久化**（`ui.sessionLauncher.v1`；渲染时按视口实时钳制但不覆写存储值，仅产生可见变化才提交）；常用置顶上限 6 / 最近使用 LRU 上限 5（按工作空间存 `momo.sessionLauncher.prefs.v1.<workspaceId>`；插件停用只读时隐藏不物理删除，重新启用自动恢复；已永久移出 / 解散的孤儿置顶在判满前清理）；搜索并入有效临时组合且超 10 条截断；多选「存为团队…」原地弹 `TeamDialog` 预填并在建团后切到团队页高亮新团。
- **空会话顶栏对象胶囊 `SessionTargetCapsule`**：发出第一条消息前可原地换人——主进程 `session:updateTarget` 在单一事务内过 5 道守卫（会话存在 / `kind==='chat'` / 无消息 / 未关联任务 / 目标合法且插件可用），有消息的会话胶囊只读；无团多成员建会 / 换目标后 fire-and-forget `reconfigureScopeRuntime`，让 leader 基础作用域常驻池的 `subAgents` 快照跟上、新会话首轮即可派发。
- **就近发起入口**：会话右键「用相同成员新开会话」、分组右键「新建会话…」、成员卡与团队卡「发起会话」（不可用成员不渲染、队长不可用时禁用）；单成员建会改落 `session_type='quick'`（2026-10-22 设计 §3.1 已就地加注，存量不回填）；`⌘N` 避让模态弹窗 / 输入法组字 / 已开态，胶囊浮层与全局发起器互斥。
- **数据源新鲜度（沉淀为研发红线硬规则③）**：选择类弹层打开时一律无条件后台刷新 `members` / `teams` / `definitions`（先渲染缓存、异步对齐），`session:listChanged` 同时重拉 `teams`——封堵「插件启停后陈旧快照泄漏进选择类界面」；反目标：只在「打开时为空」才加载、在启停瞬间逐处手动修补。
- **移除**：旧 `CollabSessionDialog` 与跨页草稿 `pendingCollabDraft` 删除；不给对 `task_execution` 或已有消息的会话放行换目标。
- **门禁与悬置**：合并结果上 electron 777 文件 / 8998 用例、renderer 310 文件 / 5023 用例全绿；**Windows 真机复验（`⌘N` 在 Windows 显示为 `Ctrl+N`）、插件启停端到端、极窄窗口悬停操作条三项待负责人执行**。

## [未发布] — 模型供应商流空闲超时可配置

依据 spec `docs/specs/2026-12-14-provider-stream-idle-timeout-design.md` 与 `docs/plans/2026-12-14-provider-stream-idle-timeout.md`。分支 `feat/provider-stream-idle-timeout`（基线 `main@6bfc80d3`）；消费面矩阵 `.omo/feature-matrices/2026-12-14-provider-stream-idle-timeout.md`（gitignored，W1–W5 已完成）。**本批未动版本号（三处 `package.json` 仍为 `2.1.0-alpha.97`）。** 背景：大模型生成视频或超大回复时服务端静默等待常超 2 分钟，此前 `STREAM_IDLE_TIMEOUT_MS` 硬编码 120s 直接判失败，且响应头阶段藏有 300s/600s 固定上限与超时重发 5 次；回合内自动压缩 IPC 也受 10s 硬编码门控频繁失效。

### 改动

- **数据与校验（迁移 096 + `provider-crud.ts`）**：`model_providers` 新增可空列 `stream_idle_timeout_sec`（`NULL` = 默认 **600 秒**、`0` = 对话回合不限制、`30–3600` 秒整数为自定义，存量供应商升级即由 120s 抬升至 600s）；`parseStreamIdleTimeoutSec` 为写侧唯一校验点；读侧拆无界解析（`resolveStreamIdleTimeoutMsOverride`，供可手动停止的 agent 回合支持 `0` 不限制）与有界解析（`resolveBoundedStreamIdleTimeoutMsOverride`，供无取消入口的主进程调用在 `0` 时回落 600s 兜底，防手动 `/compact` 遇死连接永久锁死发送框）。
- **LLM 传输层与跨进程透传（`llm-provider.ts` / `spawn-helpers.ts` / `runtime-config.ts` / `runtime-entry.ts`）**：`STREAM_IDLE_TIMEOUT_MS` 与 `LLM_REQUEST_TIMEOUT_MS` 默认均抬至 600s；`llmFetchAgent` 取消 `headersTimeout` 硬顶（`{ bodyTimeout: 0, headersTimeout: 0 }`）；`fetchWithRetry` 响应头超时与所配阈值统一且超时直接抛 `StreamIdleTimeout` **零重试**（`callerSignal` 优先于超时含同拍竞争）；SSE 读循环 `0` 时不挂看门狗、手动停止即时生效，报错文案附「设置 → 模型服务」调参指引；`buildSpawnOpts → AGENT_CONFIG → runChatLoop` 全链透传，改配置走既有 `provider:update → reconfigureAllRunningMembers()` 池内换芯下一轮生效。
- **后台调用、并发看门狗与自动压缩（`extraction.ts` / `session-naming.ts` / `runtime-entry.ts` / `compaction-ipc.ts`）**：记忆提取（含 `/compact`）与自动命名接入有界解析（引导向导保持独立 60s 不变）；常驻子进程 `activeStandbyWatchdog` 改为按活跃回合引用计数（`activeTaskTurnCount`，仅归零时 `arm()`），封堵并发短回合收尾在 15 分钟误杀并发慢回合的漏洞；`COMPACTION_REQUEST_TIMEOUT_MS` 由 10s 放宽至 **30s**。
- **界面（`ProviderSettings.tsx` / `ProviderDialog.tsx` / `provider-timeout.ts`）**：供应商配置卡（「并发上限」下方独立失焦保存行）与新建供应商弹窗新增「流空闲超时（秒）」输入（占位 `'600（默认）'`，宽 `w-28` 防截断，纯空白归 `null` 绝不误落 `0`，跨端文案契约锁 `toBe` 绑定），过 P1 明暗双主题静态预览门禁与隔离真机验收。

## [未发布] — 时间线虚拟化（alpha.96）+ 周期硬超时顺延（alpha.97）

`2.1.0-alpha.97`。两批特性（上游已升 alpha.96 / alpha.97）此前只有提交与设计文档、CHANGELOG 缺账本，本条目补齐。

### 时间线虚拟化（alpha.96）

- 取舍：「**DOM 里只有视口附近的行**——react-virtuoso 重写时间线滚动模型换 O(视口) 挂载；巨型消息内部靠 A2 折叠 + B 段级懒水合；翻页断流的复合游标一并修」
- **复合游标翻页**：`(createdAt, rowId)` 复合序 + 页 50 + 定位 200 批——修 `listOlderMessages` ASC+LIMIT 取「全局最旧 30 条」导致的上滑断流与同毫秒漏行
- **行级展平 + Virtuoso 接管**：`timeline-items.ts` FlatRow + 组框行级装饰；`MessageList` 重写（贴底三条件 / 流式跟随 / startReached 翻页 / firstItemIndex 锚定 / 定位桥，行容器 `data-ml-row`）；定位链路改虚拟滚动桥（revealMessage + TaskProgressButton）
- **A2 巨型回复折叠**（尾部 100 段 + SegmentFoldBar）+ **B 段级懒水合 / A3 Markdown 懒渲染**（共享 IO 单源）
- 终测门禁：2500 行夹具 busyMs 视图切换 1263.5 → **27ms（~47×）**、会话切换 927 → **22ms（~42×）**；300 行对照 28/21ms 同级；DOM 锁 `[data-ml-row] ≤ 60` 实测中位 2
- 前置：会话渲染性能 P1（测量尺子 `perf-seed.mjs`/`perf-measure.mjs` + A1 派生共享缓存）
- 修复：流式贴底兜底回接（stream 订阅 + rAF + atBottom 门控，Virtuoso 100ms 武装窗盖不住持续流式）

### 周期硬超时顺延（alpha.97）

- 取舍：「**到点周期内还有在途链就不闭合、顺延一个完整窗口重挂看门狗；已无在途链才闭合——活着不砍**」（背景：子 agent 正常工作、60 分钟到点被一刀切回收）
- 顺延判定集 = `endCycle(timeout)` 本会中止的链（`dispatchRegistry.listInFlight` ∩ `cycleTaskIds`，含排队 / 等裁决）——零新信号，判死权在链级心跳 + `sweepDead`
- 重挂现读设置（窗口内调大 / 调小 / 改 0=关即时生效）；改动只在 `armCycleHardTimeout` 到点回调插一个分支，`endCycle` / renderer / IPC / DB 零改动
- 收尾小批次：`cycle_deferred` system 行落库并实时推送（SystemEventCard 既有通道，纯记录不询问）；顺延日志字段改名 `expiredTimeoutMin`；两条行为锁（重挂窗口随设置正向变化 / natural 闭合先于下一跳 disarm）

## [未发布] — CI 三平台安装包构建（build.yml 重写 + package-linux）

依据 spec `docs/specs/2026-12-12-ci-packaging-design.md`（附录 A 独立评审裁定）与 `docs/plans/2026-12-12-ci-packaging.md`。分支 `feat/ci-packaging`（基线 `main@331f3e08`，最终代码 `662e3970`）。**本批未动版本号（基建类，三处 `package.json` 仍为 `2.1.0-alpha.95`）。**背景：Build workflow 自 2026-07 创建以来 30 连败、Release 列表为空——CI 从未产出过安装包；两个已记录的 electron-builder 陷阱（`--` 传参失效、npmRebuild 扫全 workspace 触发 canvas 编译失败）都在老 build.yml 里。

### 改动

- **`electron/scripts/package-linux.mjs`（新增）**：Linux 标准化打包脚本，对等 `package-win.mjs` 的 G1–G4 门禁（复用 `lib/package-mac-core.mjs` 平台无关判定），打包走编程式 `build()`（`npmRebuild` 显式 `false` + 显式 `electronDist`——两个 electron-builder 陷阱在源头不存在）；**Electron 二进制按需下载自愈**（`requireFromElectron('electron')`，对齐 package-mac——pnpm install 不执行 electron postinstall 是三平台实证的怪癖，靠 require 触发 index.js 内置的 install.js 补跑）；`pnpm package:linux` 入口
- **`build.yml` 重写**：job 图 = typecheck 前置（tag push 时先跑「tag == package.json 版本」fail-fast 断言）→ 三平台打包（全部调标准化脚本，CI 零裸 electron-builder 调用；rebuild 步骤对齐 checks.yml 的 `working-directory + pnpm exec` 形态——`npx` 形态在 Windows pwsh 下解析不了 pnpm bin，Build #31 实证）→ release（仅 `v*` 标签触发；`prerelease` 按 tag 含 `-` 自动识别，alpha 号不会误发正式版）
- **AGENTS.md**：`electron-rebuild -f -w` 旧写法两处修正为 `-f -o`（@electron/rebuild 4.2.0 里 `-w` 是 extraModules 不限范围，`-o` 才是 onlyModules——附录 A Q1）

### 验证

- Build #31（第一轮）：mac ✅ / win ❌（npx 形态）/ linux ❌（缺下载自愈）→ 两笔修复
- **Build #32（第二轮）：三平台全绿**——typecheck 32s / mac dmg 3m50s / win exe 5m13s / linux AppImage+deb 4m41s；GitHub 历史上第一次 CI 产出安装包
- 挂账（终审 parked-ok）：产物过滤子串匹配、removeDefaultApp 未移植、G2 基准读得晚、无架构守卫（CI 恒 x64）——详见 `.superpowers/sdd/2026-12-12-ci-packaging/progress.md`

## [未发布] — agent 唤醒可靠性（补账）+ 版本号 alpha.95

`2.1.0-alpha.95`。alpha.94 之后 73 个提交：Windows 进程归属与回收（账本见上方小节）、agent 唤醒可靠性、`process_keep` 幂等修复。唤醒可靠性此前只有提交没有账本，本条目补齐。

- **启动期 MCP 发现加独立预算**（`mcp-bridge.ts` 的 `BOOT_MCP_DISCOVERY_*`，单 server 10s / 总 20s）：预算超时或跳过走既有 `mcp-discovery-failed` 登记、首回合起点重试恢复；父进程 runtime 握手超时 `RUNTIME_READY_TIMEOUT_MS` 30s → **60s**（带关系锁 ≥ 总预算 + 30s）。此前 boot 里逐 server 30s 的发现叠在父进程 30s 握手里，**任一 MCP 慢就必然握手超时**（回合起点重试与工具调用仍是 30s，预算只在 boot）
- **人工答复投递队列**（`RouterService.routeHumanAnswer`）：人工答复（question / manual_action / tool_gate 未消费，经 `deliverHumanAnswer`）在目标队长忙时不再 steer 进正在结束的回合——那回合不会再有下一轮 LLM 请求，steer 会**把答复丢掉**；改为排队到回合结束的空闲边沿叫起新回合。flush 范围是本 leader 名下**全部**有排队项的会话；新回合 task-config 发出后清掉更早、且属本回合 agent 的排队项；`stopAll` / 会话解散 / `RouterService.stop()` 三处清队列。有未闭合周期的会话保持既有 `user_note` 注入路径
- **延后小项修复批次**（`fix/agent-wake-reliability-followups`，最终 `925cc315`）：超时文案取整（至多一位小数）、人工答复排队补五组锁（合并 / 多会话 / 先叫起不闭合 / `stop()` / 叫起失败）、fork 夹具 LLM 端点改回一帧合法补全
- **`process_keep` 幂等**（078e680f）：对已保留根重复保留（同组另一个端口 / 后续回合）不再重复登记
- 已知限制（设计 §9）：队列内存态不跨重启、周期路径残留竞态、「task-config 已发出、子进程读历史前」窄窗口可能重复叫起一次；成员级停止与派发失败不清队列、人工答复叫起失败后周期不闭合且界面无提示（均另立项）

## [未发布] — Windows 进程归属与回收


依据 spec `docs/specs/2026-12-11-windows-process-ownership-design.md`（取舍一句话：**「给 Windows 补一张进程图——登记的 shell 是根，按父 pid 链加创建时间认后代；三个进程工具、回合收割、退出清扫、启动清扫共用这一张图」**；实施期修订 R-P1–R-P12 见其附录 A，已知限制 L3–L11 见 §7）与 `docs/plans/2026-12-11-windows-process-ownership.md`。分支 `fix/windows-process-ownership`（基线 `main@b0bd9b2d`，最终代码 `e7472e39`）；消费面矩阵 `.omo/feature-matrices/2026-12-11-windows-process-ownership.md`（gitignored，W5 已回填自动化证据）。**本批未动版本号（修复类，三处 `package.json` 仍为 `2.1.0-alpha.94`）。**

### 问题

Windows 11 实录（2026-12-11）：会话里 agent 启动一组 Spring Cloud 微服务（`cmd.exe` → `java.exe` → `java.exe`，启动服务的 shell 已退出），关闭 app 后服务仍留在后台、重启 app 后产生重复实例必须手工结束；同时 `process_keep` 误报「目标进程不属于本回合启动的进程」、`process_kill` 回报「已终止 0 个进程组」。根因四条（R1–R4）：Windows 没有 `ps` / `lsof` 导致目标解析失败被当成空结果；回收只认登记的 shell 仍活着且无启动清扫；击杀前不核对 pid 身份、`process_list` 看到空结果即删登记表；runtime 子进程未监听 IPC `disconnect`，主进程崩溃或被强杀时会独活。

### 改动

- **单次 PowerShell 异步快照（`sandbox/win-process-view.ts`，`1cf5d5b3..f5559fb4`）**：一次 PowerShell 调用采集 `Win32_Process`、`Get-Process.StartTime`（避开 PS 5.1/7 对 CIM `CreationDate` 的 Kind 差异，D3）与 `Get-NetTCPConnection -State Listen`；异步单飞并支持 `{ fresh: true }` 绕过两层单飞；超时 `WIN_SNAPSHOT_TIMEOUT_MS = 12000`，失败抛错绝不当空，连续失败告警节流；日志与报错不回显命令行（D15）。
- **纯函数归属判定（`sandbox/win-process-ownership.ts`，`752bcca9`..`84cdad33`）**：以登记的 shell 为根，按 `O1–O6` 规则认领后代与精确身份（`Observed`）；单向余量（因果方向 `CLOCK_SLACK_MS = 50`，`IDENTITY_TOLERANCE_MS = 2000` 仅留退路与 O5 上侧，R-P5）、双根同命中均不认（R-P6）、根仅参与 `takenAt ≥ spawnedAt` 的快照（O4 豁免，R-P7）、直接子进程下侧用 `spawnCalledAt − SLACK`（R-P9）、死根窗口加持有者三段闸且双 O1 争议不取窗口（R-P10）。
- **台账、核对身份逐跳树杀与引擎（`sandbox/proc-ledger.ts`、`sandbox/win-taskkill.ts`、`sandbox/win-process-ownership.ts`，`a6240e88`、`1a801337`）**：根与观测项落盘 `kv_store`（键 `proc_ledger`，零迁移，坏 JSON 按空并 warn）；单次 PowerShell 调用核对 `(pid, startMs)` 后再杀，沿父子表逐跳核对父子因果、不用 `taskkill /T`（D18 / R-P8，超时 `KILL_SCRIPT_TIMEOUT_MS = 15000` + 退出等待 `EXIT_WAIT_MS = 3000`）；PS 5.1 多目标用 `@((...))` 展开、`boot` 清扫冻结初始根键集、顶端覆盖活后代却回报 `gone` / `reused` 时保留根与观测项留待下拍按 O4 补杀（R-P11）。
- **线协议与四消费点单点分派（`tools/proc-group-report.ts`、`sandbox/process-registry.ts`、`agent-runner.ts`、`process-bridge.ts`、`process-tools.ts`，`8a8a3df9`..`49562565`）**：`proc-group:register` 新增 `spawnCalledAt` / `spawnedAt`，新增 `proc-group:exit`（两端契约锁 + IPC 断链写错防护）；平台专属逻辑仅经 `process-registry.ts` 的 `winEngine()` 分派（POSIX 实现体与既有用例零改动，R-P2）：回合收割改 500ms 防抖单飞清扫、不再无快照 `taskkill`；`process_list` / `process_keep` / `process_kill` 接通并拍快照时一律 `fresh: true`（`pgid` 路径按设计免快照；快照失败不清表不谎报，区隔「无法获取进程信息」与「不属于本回合」，`kill` 零击杀报错转 `{ ok: false, error }`、部分击杀透出 error 行，子进程桥 `BRIDGE_TIMEOUT_MS` 从 15s 提到 30s 带关系锁 R-P1）；`sweepTaggedOrphans` 在 Windows 改为异步发起 `boot` 台账清扫。
- **全平台有预算异步退出序列（`quit-sequence.ts`、`index.ts`、`files/file-io/index.ts`，`69ef4f14`）**：`before-quit` 改为 `idle / running / done` 三态防重入编排，总预算 `QUIT_BUDGET_MS = 15000`；顺序停运行时、路由、任务、Hub、OAuth 并等待插件服务（`PLUGIN_STOP_TIMEOUT_MS = 3000`），win32 追加 `winSweepTwice`（剩余 ≥ `WIN_SWEEP_VERIFY_MIN_REMAIN_MS = 6000` 时复核第二拍并补杀）；完成后重调 `app.quit()` 保留 `will-quit` 消费者，超预算显式 `closeFileIoForQuit()` 后 `app.exit(0)`；序列进行中忽略 `second-instance`。
- **跨平台安全网（`tools/disconnect-exit.ts`、`tools/shell-background.ts`、`tools/background-tasks.ts`、`runtime-entry.ts`，`e7246242`）**：runtime 子进程监听 IPC `disconnect`，在 `DISCONNECT_CLEANUP_BUDGET_MS = 3000` 内经 `killProcessGroupSync` 收掉全部后台命令后 `process.exit(0)`（D11）。
- **整分支评审修复波（R-P12，`e7472e39`）**：Windows 路径改按精确 `RootKey` 索引与授权（`winRootsByStream` / `winKeptRoots` + `setKeptByKey` / `forgetRootByKey` / `markExitedInStream` / `hasRootKey`，保留 POSIX `keptGroups` 与单 PID 兼容回退）；`win-taskkill.ts` 杀树非零退出后复查目标是否已死或换身份，仍存活超时扣减 `killed`；快照与击杀脚本对 `$p.StartTime` 显式判空、解析器收紧 `start` 为非负安全整数；`killRoundProcessWin` 经 `killRootsWithSnapshot` 绑定当次快照消除并发错位；`boot` 清扫不再抑制启动后新回合 `reapRound`；runtime `disconnect` 经 `filterLiveBgForDisconnect` 过滤已退出项并逐次透传剩余预算；同步收口 O4 矛盾观测项置争议、`isValidPgid` 收紧至安全整数、`exitNow` 经 `try/catch/finally` 强退兜底。
- **Windows 真 PowerShell 集成测试（`tests/sandbox/win-process-view.win32.test.ts`，`0d6f0062`..`1a99a110`）**：9 条 `describe.skipIf(process.platform !== 'win32')` 用例，覆盖真实快照、TCP 监听、实录断壳后代、身份核对不误杀、L3 回归锁、PS 5.1/7 计时与体积、时区换算、stderr 无 CLIXML、多目标混合击杀。

### 全量门禁与验证

- 两个 workspace 依次全量实测（macOS，先重建 `electron/dist`，`node electron/scripts/asar-probe.cjs electron` 实证 `graphSize: 379, offenders: []`）：`typecheck` / `lint` 0 错误；electron **768 文件 / 8746 用例**（765 文件 / 8727 通过，3 文件 / 19 平台条件跳过，耗时 129.72s；较基线 `main@b0bd9b2d` 净增 **11 文件 / 313 用例**，含新增 `win-process-view.win32.test.ts` 1 文件 / 9 用例在非 Windows 跳过）；renderer **298 文件 / 4736 用例**（全部通过，耗时 42.55s，与基线一致，renderer 零改动）。
- 隔离与进程卫生：`lsof ~/.momo-studio/state.db-wal` 未见测试进程持有（仅本机运行中的 dev App），真实库修改时间全量前后一致；零孤儿 vitest worker。
- **待真机验证**：`win-process-view.win32.test.ts` 与 Windows 真机验收清单（设计 §8.4 S1–S7）需负责人在 Windows 机器上实跑验收。

### 已知限制与升级注意

- **升级后首次启动需手工清理一次旧残留（L9）**：升级前已经残留的进程没有台账记录，按「判不出就不杀（G3）」原则不会自动清扫，需负责人手工结束一次；升级后新启动的进程纳入台账与回收。
- **L3**：中间启动器（如 `cmd /c start /b`、自行退出的 bat / javaw / wscript）在首次快照前即退出且其拉起的进程从未被快照见到时，按 O6 断链不认领（漏杀不误杀，D17 不加缓解）。
- **L4**：O5 上侧留 2 秒容差，仅在根拍到后瞬间退出、pid 立刻被复用、复用者 2 秒内生子且复用者自身也已退出或读不到启动时刻时存在极窄误认窗。
- **L5**：主进程被强杀或崩溃后，runtime 子进程凭 `disconnect` 自清后台命令（D11），其余进程需等下次启动按台账回收，可能受 L3 影响回收不全。
- **L6**：Windows 退出多一次到两次快照，预计增加 5–12 秒延迟（窗口已关，总预算 15 秒，超时先退留给下次启动清扫）。
- **L7**：快照依赖 PowerShell；受限语言模式下若 `Get-NetTCPConnection` 不可用则按端口目标明确报错（按 pid / pgid 仍可用），PowerShell 完全不可用时退回旧行为并告警。
- **L8**：脱离父子链的启动方式（计划任务、Windows 服务、提权 RunAs、WMI 创建）不在覆盖范围。
- **L10**：POSIX 上保留服务的回收时机不变（仍在下次启动清扫，不在退出时）。
- **L11**：快照非原子且 PowerShell 冷启动耗时可能超过容差 `T = 2s`，退出未上报（O5）路径下根在开拍后临终前数秒生出的直接子进程可能漏认（漏杀不误杀）。

## [未发布] — 后台 LLM 流式改造 + mac 本地打包脚本（alpha.94）

`2.1.0-alpha.94`。alpha.93 打包之后 25 个提交（内网网段实测修复 + mac 打包入口 + db-pro 脚本文件通道文档）。

- **LLM provider 支持 `forceStreaming` 流式聚合**（8fdf68ed）：provider 可强制走流式并在客户端聚合，对上层仍呈现「完整响应」
- **后台 LLM 调用改用流式传输**（b0af94d9）：内网网段（11101）下非流式请求被中间设备挂断——后台调用（压缩、摘要等）改走流式
- **压缩摘要请求把 system → user**（b1bb93c8）：满足「首条必须是 system」的供应商约束（此前摘要请求首条是 user，部分供应商直接拒）
- **mac 本地打包脚本**（46e1152e + 19950e09，分支 `feat/package-mac-script`）：Apple Silicon 本机打包，原生模块预检 + 构建 + 打包 + 对产物做 5 道门禁（G1–G4 同 Windows，G5 包内原生模块在打包运行时下真实加载）；只支持 arm64、不主动签名与公证；走 electron-builder 程序化接口（避开「`--` 之后的参数被 yargs 吞掉」与「打包前自动重建扫整个 workspace 撞 canvas@2.11.2」两个坑）
- **db-pro 脚本文件执行通道**（27fbf9d6 + bd0542d5 + b9ab4d81）：设计与实施计划入库、安全边界与 dryrun 投影说明补充；renderer 锁住路径脚本审批卡的 payload 兼容
- 陷阱表新增两条 electron-builder 坑（`-- <参数>` 之后全部不生效；打包前自动重建扫整个 workspace 会命中 canvas 并失败）

## [未发布] — 会话消息列表发送后白屏闪烁修复

依据 spec `docs/specs/2026-12-09-message-list-loading-flash-design.md`（取舍一句话：**「会话列表刷新不是当前会话的消息加载——已有消息缓存时，后台刷新不得拆掉时间线」**）与 `docs/plans/2026-12-09-message-list-loading-flash.md`。分支 `fix/message-list-loading-flash`（起点 `13de77f5`）。

### 问题

生产环境跑过超大任务的会话里，每次发送消息消息区都会短暂白屏、随后整屏重建并伴随渲染延迟。根因：`MentionInput.handleSend` 发送成功后 `await loadSessions()` 刷新会话列表，`loadSessions` 把全局 `loading` 置真（`session.store.ts:330`），而 `MessageList` 只要 `loading` 为真就提前返回「加载中…」（`MessageList.tsx:273`），把整条消息时间线卸载；IPC 回包后从头挂载并全量重渲染。大会话把重建成本放大成可见的白屏与延迟。`RoomList` 已按 `loading && sessions.length === 0` 收窄，`MessageList` 没有。

### 改动

- `MessageList` 加载态判定改为 `loading && messages === undefined`（`9afbfe45`）：只有当前会话尚无消息缓存时才显示「加载中…」；已有消息时的会话列表刷新保持时间线挂载。首载 / 切到未访问会话的加载态不变；已加载的空会话显示「暂无消息」。
- 回归锁（`f58369b0`、`50308dd8`）：`MessageList.test.tsx` 新增 4 个用例（后台刷新保持时间线、无缓存仍加载中、空会话不退回加载中、未选择会话优先）。红跑 2 failed / 40 passed；修复后 42/42；三种变异分别 2 / 1 / 3 failed。
- 全量门禁：renderer 296 文件 / 4719 用例、electron 753 文件 / 8327 用例（10 条平台条件跳过）、typecheck / lint 0 错误；测试前后真实库 `~/.momo-studio/state.db*` 修改时间一致。
- 真机验收（隔离实例 + 生产库一致性拷贝）：置顶触发的 `refreshSessionList → loadSessions` 与真实发送路径均未卸载列表（探针 `marked=true`、锚点 50→52、滚动位置保持）；切未访问会话仍出现「加载中…」。报告 `.omo/qa-reports/2026-12-09-message-list-loading-flash/report.md`（gitignored），5/5 pass。

### 已知限制

发送后的整表 `loadSessions` 仍然存在（方案 B 未做，留作独立性能优化）；本修复不改变超大会话自身的全量重渲染成本。

## [未发布] — 远程 MCP 会话恢复与回合起点补发现

依据 spec `docs/specs/2026-12-09-mcp-session-recovery-design.md`（取舍一句话：**「带旧会话的 404 不是失败，是服务器说换张票再来——客户端按规范就地重建；启动时没发现到的工具不判死刑，常驻进程在下一回合开始时再找一次」**）与 `docs/plans/2026-12-09-mcp-session-recovery.md`。分支 `fix/mcp-session-recovery`（起点 `073aca8e`，已同步 main）；整分支评审修复波的代码与补锁提交 `1a05eb39` / `90a96ea6`，其后只有文档提交。最终全量门禁（修复波之后重取，两个 workspace 依次各跑一遍、先重建 `electron/dist`）：typecheck / lint 0 错误；electron 753 文件 / 8327 用例（8317 通过 / 10 条平台条件跳过）、renderer 296 文件 / 4715 用例；真实库 `~/.momo-studio/state.db*` 的修改时间全量前后一致。

### 问题

正式用户经本地代理接一个远程 MCP（streamable HTTP、会话会过期）时报「时通时断」：空闲后该 MCP 的工具整体消失，模型调用报「工具 mcp_xxx 不在允许列表中」，主进程日志是 `MCP tool discovery failed … HTTP 404`。根因有二：其一，`HttpMcpClient` 只实现了会话 id 回显，没实现规范 Session Management §4（带会话 id 的请求收到 404 必须重新 initialize）——404 被当成普通失败；其二，工具发现每个 runtime 进程只做一次、失败即跳过，该进程整个存活期都缺这个 MCP 的工具，模型凭会话历史去调就被白名单拦下。下一次 spawn 会自愈，所以表现成「有的会话全有、有的全没有」。

### 改动

- **甲：传输层会话恢复**（`f2595387` / `d44c1495` / `a5038385`）：`HttpMcpClient` 在「带会话 id 的请求收到 404」时就地重建——重新 initialize（不带旧会话 id）→ 用同一请求体重发一次；并发 404 单飞共用一次握手、握手期间到达的请求先等握手完成、每个请求最多恢复一次、404 响应体即时取消（R7）、恢复成功记一条不带地址与凭据的日志（R8）；握手失败不吞、置断开并把同一个错误抛给等在它上面的请求（R6）；不带会话 id 的 404 不重试（R1）。所有调用方无感（发现、`tools/call`、设置界面列工具 / 试调都受益）。
- **乙：回合起点补发现**（`36b5be7e` 失败登记、退避重试、撤回提示；`7e5524b0` 回合起点补发现与合并；`dfaaf08a` 停止闩）：启动发现失败按 60 秒 → 5 分钟 → 15 分钟（封顶）退避登记（首次重试不等），常驻 runtime 在 `runTaskChatLoop` 的回合起点（`applyCycleCtxFromTaskConfig` 之后、两个浅拷贝之前）重试，恢复的工具经 `unionDynamicToolNames` 并入白名单、经 `filterVisibleToolDefs` 进入 `ctx.tools`（单飞刷新整体、并发回合共用一次、换新数组）；重试成功发追加型内部消息 `mcp-discovery-recovered`（R19），主进程撤回该服务器已不成立的待发失败提示（待发列表按服务器去重）；重试等待期间装停止闩，本流「停止」照常生效、走既有「已中断」路径（R16），刷新本身不被取消（R17）。
- **R15：发现失败的工具被调用时说明原因**（`db8b7324`、`f1920292`）：登记了发现失败的服务器被白名单拒绝时，文案从权限口吻的「不在允许列表中」改为「MCP "xx" 的工具本回合不可用：工具发现失败（原因）。请把这个情况告诉用户，不要重复调用」；内部名与消毒后的线协议名都匹配（工具不在本回合工具表时模型用的是线协议名，编解码器无从回映；消毒规则单源 `toWireToolName`）；`deniedTools` 命中仍报「被禁止使用」。
- **整分支评审修复波**（`1a05eb39`、`90a96ea6`）：握手失败后才到达的并发 404 不再无会话重发（以它自己的 404 走错误路径，不再拿到误导性的 HTTP 400）；重试成功分支整体进 try 并校验工具列表形状（畸形形状走既有失败路径，不再抛 `tools.map is not a function` 破坏「永不抛错」）；补 R17 单飞全景（B6c）与流式路径未知名透传（W3，OpenAI / Anthropic 两条流式路径）的回归锁。
- **真机验收**（2026-12-09 两轮）：首轮 5 个测试点 4 pass（T3 查出 D2——R15 文案在真实链路进不去——与既有缺口 D1 提示只落库不上屏）；D2 修复后的定点复验 4 项全过（空闲 141.7s 后 tools/call 404 → initialize → 重发 200，回合起点重试成功、待发提示被撤回）。报告 `.omo/qa-reports/2026-12-09-mcp-session-recovery/`（gitignored）。

### 已知限制

见设计 §9（要点：提示只落库不上屏是既有缺口 D1、R18 中途补充、回合入口停止窗口、退避期内无新提示、每个空闲窗口后的第一个请求多付一次往返、只认「带会话 id 的 404」等）。消费面矩阵 `.omo/feature-matrices/2026-12-09-mcp-session-recovery.md`（gitignored）。

## [未发布] — 循环检测终止按失败回合收尾

依据 spec `docs/specs/2026-12-09-loop-guard-failed-turn-design.md`（取舍一句话：**「循环检测终止的回合是失败的回合——带上原因，走现成的出错路径」**）与 `docs/plans/2026-12-09-loop-guard-failed-turn.md`。

### 问题

防循环保险丝（模型连续 3 次发完全相同的工具调用 → 回合在第 3 次执行之前被强制终止）此前发的是 `finishReason: 'stop'` 的「正常结束」信号：界面显示绿色「✓ 已结束」、没有任何文字；派发链的子 agent 回执报「已完成」；记忆提取与周期闭合照常触发。看板任务的开场 kickoff 回合此前也没有被记成「成功」——它停在进行中（带待收尾提示），只是界面上看不出原因。实际上 agent 被强制掐断、工作没有完成——「错误路径被硬编码吞成成功」（P0-3 同型）。

### 改动

- **运行时**（`8732d759`）：`runChatLoop` 的两处循环检测终止点（串行路径 / 派发段预检）把结束信号从 `stop` 改成 `error` 并带说明「检测到连续 3 次重复调用 X，回合已强制终止（防循环保护）」；回合统计对象打 `loopTerminated` 标记；返回文本恒含说明（已持久化分段 + 空行 + 说明）。
- **派发回执**（`51f7a7b7`）：`resolveDispatchReplyStatus` 新增 `terminated` 入参，被终止的回合按 `failed` 投递，链任务由既有失败路径落 failed。
- 主进程与渲染层零改动：结束信号的取值集合没变，这一个出口从 `stop` 挪到 `error`，界面走现成的出错分支；看板任务的**开场 kickoff 回合**是 ephemeral（`router-service` 明写不把 taskId 给 kickoff 流）、不自动转换任务终态（行为不变——任务停在进行中并带「待收尾」提示，与任何出错回合一致）；**重启后的断点续跑**（`resumeTask`，task-driven）被终止时任务落 `failed`、原因就是那句说明（改动前这类回合按正常收尾进 `submitted`／待验收——本改动把「把强制终止记成待验收」纠正为失败）。

### 已知限制

见设计 §5：队长自己的回合被终止时不闭合周期、不产汇总卡；界面是通用「出错」呈现、没有专门的「已终止」字样；回执改 failed 后链任务落 failed、是否重派由队长或用户决定；防循环判定规则本身不变。看板任务的执行回合（ephemeral kickoff）被终止后任务停在进行中、需用户续作或取消——与任何出错回合相同，不是本改动引入。另：重启后的断点续跑（`resumeTask`，task-driven）此前被按正常收尾记成待验收、现落 `failed`（原因即说明）——这是本改动真实修掉的一个实例。

### 真机验收（2026-12-09）

隔离实例 + mock 模型（构建产物，非 dev server），逐条执行设计 §6 的 L1–L4：L1 顶层会话界面「出错」+ 那句说明，两次重启后仍在；L2 看板任务按**改准后**的判据（执行会话显示「出错」+ 说明、任务停在进行中并带「待收尾」提示）通过，原判据「任务列在失败」已于改判后撤回（见 D1 归口：设计前提有误，实现无缺陷）；L3 派发链收到失败回执、链任务与运行记录落 `failed`；L4 回归——合法的带等待读取连发四次全部执行、回合正常收尾。通过率两种口径：按原判据 pass `3` / 总 `4`（L2 记 fail），按改准后的判据 **pass `4` / 总 `4`**。报告 `.omo/qa-reports/2026-12-09-loop-guard-failed-turn/report.md`（gitignored）。

## [未发布] — 修复：循环规则验收遗留的六条问题

依据循环规则分支（`feat/cron-recurrence`）真机验收与整分支评审留下的清单（验收报告 `.omo/qa-reports/2026-12-07-cron-recurrence/report.md`〔gitignored〕），负责人 2026-12-09 指示全部修掉。分支 `fix/cron-followups`（自 `main@073aca8e` 起）。修复后的真机验收报告 `.omo/qa-reports/2026-12-09-cron-followups/report.md`（gitignored；首轮 14 个测试点 + 定点复验 3 项，未关闭缺陷 0）。

### 看板与任务详情
- **进行中的卡片标题不再被状态芯片挤成竖排**（`4ef40778`；`02a59ab0`；`cbd9cf60`）：卡片头部可换行、标题保底 64px——只有「进行中 + 待收尾」「平行草稿 + 状态」「阻塞 + 状态」这类把标题挤到二三十像素的组合才让徽标组换到第二行，其余卡片与改前逐像素一致。
- **任务详情主行不再显示「#T-T-001」**（`ebde2f37`）：任务 id 本身已是 `T-001`，模板里多余的 `#T-` 前缀去掉。
- **打回后再启动的返工 run 记成 `rework`**（`05a27789`）：`startTask` 按「配额续跑 → `quota_retry`；任务已有 run → `rework`；否则 `initial`」决定触发方式，run 时间线显示「返工」徽标（此前本机执行器放行与手动启动一律记成首次运行）。
- **详情面板切换任务时关闭编辑 / 打回弹窗**（`005e97bb`；`faa9c9b1`）：此前选中任务变化时编辑弹窗不关，表单里仍是上一任务的预填值，保存会写错任务。
- **长 Cron 表达式不再撑出摘要块**（`e6161132`；`98eaa49e`）：「48 个时刻」这类界面生成的长表达式在它那一层里横向滚动。

### 弹窗
- **新建 / 编辑任务弹窗的按钮进固定 footer、内容区固定滚动条槽**（`e29ce1b4`；`cfb5b1cb`；`b63e7047`）：三个状态（不重复 / 每周 + 固定时间点 / 每月 + 固定时间点）下不滚动即可见「保存 / 创建」；编辑弹窗切换模式时表单不再横移 8px；滚动条槽只作用于这两个弹窗（经 `bodyClassName` 传入），`ui/Dialog` 原子件不变。
- **提交失败的提示常驻可见**（`cfb5b1cb`；`77ae5781`）：编辑弹窗保存失败、新建弹窗本机单任务创建失败的错误提示放进 footer、与按钮同行（此前前者留在滚动区底部、表单高时落在视口外；后者是未处理的 rejection、界面没有任何反馈）。

真机复验在 `cbd9cf60` 上执行（隔离实例 + CDP）；键盘路径切任务与两条错误提示的真机触发判 blocked / n-a，以单测为证。已知取舍：两个任务弹窗在经典滚动条平台上内容区右侧常驻 8px 滚动条槽（右内边距 28px、左 20px）；「已顶置 + 等待人工」的卡片在 184px 泳道仍换行。全量门禁（`cbd9cf60`，两个 workspace 依次各跑一遍）：electron 747 文件 / 8268 用例（8258 通过、10 条平台条件跳过），renderer 296 文件 / 4715 用例。

## [未发布] — bash 长命令转后台

依据 spec `docs/specs/2026-12-07-bash-background-tasks-design.md`（取舍一句话：**「到点不杀，转后台——一条命令可以活得比一次调用久；一套服务要活得比一个回合久，靠保留」**——启动脚本、几分钟的测试脚本、起了不返回的服务，到 30 秒不再连进程组一起强杀；要跨回合的服务必须用显式后台启动并 `process_keep` 保留，否则回合结束照旧回收）与 `docs/plans/2026-12-07-bash-background-tasks.md`。**本条目记分支 `feat/bash-background-tasks` 的全部产出**（起点 `fcc79462`；代码与用例的首末提交 `5987c9f7` … `c91c368e`，验收查出的修复至 `6142515b`）。实施期修订见设计附录 C（C1–C24），已知限制见其 §9；消费面矩阵 `.omo/feature-matrices/2026-12-07-bash-background-tasks.md`（gitignored）。最终代码 `5638af8e` 上的全量门禁（整分支评审的修复波与定点复审残留补完之后；其后只有一个文档提交）：typecheck / lint 0 错误（本分支新增 / 修改的 electron 测试文件手工 eslint 同为 0 错误）；electron 744 文件 / 8065 用例（8055 通过 / 10 条平台条件跳过）、renderer 296 文件 / 4643 用例——较分支起点 `fcc79462` 的基线（electron 738 文件 / 7963 用例、renderer 296 文件 / 4635 用例）净增 electron 6 文件 / 102 用例、renderer 8 用例；两个 workspace 依次各跑一遍取数（先重建 `electron/dist`），真实库 `~/.momo-studio/state.db*` 的修改时间全量前后一致。收尾加固分支 `fix/bash-bg-log-permissions`（最终代码 `1f196045`，其后只有文档与计划提交）合入前的全量门禁：typecheck / lint 0 错误；electron 747 文件 / 8268 用例（8258 通过 / 10 条平台条件跳过）、renderer 296 文件 / 4699 用例——较分支起点（创建本分支时的 main）`073aca8e`（electron 747 / 8266、renderer 296 / 4699）净增 electron 2 用例（本次两条权限用例）；两个 workspace 依次各跑一遍，真实库修改时间前后一致。真机验收（设计 §8 的 A1–A5）2026-12-08 通过，见下方「真机验收」节。

### 判定与契约
- **不新增工具名，三种调用形态同名 `bash`**（`2ee1bdba` / `2400680e`）：启动命令（`command`）、显式后台（`run_in_background: true`）、读取（`bgId` [+ `waitMs`]）。授权面、可见面、工具目录、能力面板、预置清单全部不动——存量 agent 不重新保存即获得新形态；`inputSchema` 不再带 `required`（`ecb79276`，C10）——`command` 与 `bgId` 二选一、没有无条件必填的参数，缺参 / 同传 / 读取形态多带参数由工具自己做中文报错。
- **后台命令表与循环检测的豁免谓词**（`234884e6`）：新叶子模块 `tools/background-tasks.ts`——按 `streamSessionId` 归属的后台命令表、豁免谓词 `isExemptBgReadCall`（`bash` + `bgId` + `waitMs > 0` + 命令未结束 + 未到上限 + 上一次读取有进展或确实等过至少 1 秒）、`groupAlive`、`bgStatusLabel`、流收尾清理 `disposeBgCommands`；读取自己的两道上限——每条后台命令每回合累计等待 60 分钟、读取 300 次，到上限后立即返回并计入循环检测。
- **读取契约**（`a5a1672f`；`ff259d4c`）：新叶子模块 `tools/background-output.ts`——管道尾缓冲与日志文件游标对外同一个 `BgStream`；`hasUnread()` / `hasMore` 只在还有可交付的完整字符时为 true（只剩残缺尾字节时 false），「有没有新输出」一律问 `hasUnread()`，空读取不等于没有未读；单次交付各 10KB；尾缓冲每条流 256K 码元（C4），超出丢最旧并计数、读取时生成丢弃说明（C5）；日志文件被清零后游标复位并注明。

### 生效层（主进程与运行时子进程）
- **到点转后台**（`2ee1bdba`）：前台等待到点不再 `killProcessGroup()`，登记后台命令、返回编号与当前输出；转后台时把前台收集器当时的文本种进尾缓冲的检测窗口（`seedWindow`，C2）；转后台与 abort 路径同样清理沙箱临时 profile（`ecb79276`，C9）；短命令的返回文本逐字不变。
- **显式后台**（`2400680e`；`fc3537b3`；`79bac038`）：stdout / stderr 用追加模式打开的日志文件描述符当 stdio（`<userData>/tmp/bash-bg/<编号>/out.log|err.log`），不依赖运行时子进程；1 秒启动握手窗口——启动就退出且进程组为空按前台结果返回（含写拦截检测）、起了服务自己返回则登记后台命令并注明「启动命令已退出」；「已结束」在等待循环的每一轮探进程组（C7）；启动脚本返回后保留 abort 监听——用户停止仍立即杀整组（C8）；日志目录独占创建、`EEXIST` 视为撞号换编号重建（C6）。
- **结束时的写拦截检测**（`9b60278a`；`7ba849c9`）：只看命令的输出（两条流的检测窗口；累计输出含转后台之前已交付的部分）、不看命令文本（C1）；运行中的读取认出签名只在段尾追加提示、不上报、不杀进程；已结束后的第一次读取命中走与前台同一套 `runWriteGate`——放行后按启动它的那次调用的形态重启（新编号），括号一段以「已获得授权并重新启动（原编号 …）。」开头（C13）；`WRITE_WAIT_MAX_ROUNDS` 沿用。
- **循环检测豁免接线与流收尾清理**（`cf8f1196`）：`runtime-entry.ts` 的两处签名统计先问豁免谓词，其余读取照常 3 次终止；豁免判定与收尾清理以 `ctx.streamSessionId` 为键（C11），清理挂在 `sendEndChunk` 最后并带兜底，删除未保留的显式后台日志目录。
- **主进程日志清扫**（`5fcf22f0`；`cb7ea82c`）：日志根目录写日志一侧经 `paths.ts` 新增的 `resolveBashBgDir()` 取，主进程清扫现算同一路径、不调它（C14）；启动时清空日志根目录；每秒滚动清扫、超过 1 MiB 的 `*.log` 清零，定时器 `unref`、回调整体兜底。
- **工具说明与进程三件套**（`9ad7e63f`；`b48e63a5`）：`bash` 的说明改成三形态文案（到点转后台 / 显式后台 / 读取，三平台逐字锁随改）；`process_keep` 说明放宽——两类应保留（用户明确要求；本会话后续还要用的服务）并写明「要保留的服务请用 bash 的 run_in_background 启动——它的输出直接写文件，不依赖 agent 的运行时进程；前台启动（含到点转后台）的服务保留之后不保证长期存活」；`process_list` 先列本回合的后台命令再列进程组信息。

### 界面（渲染层）
- **读取调用的摘要**（`c91c368e`）：`describe-tool-call.ts` 对带 `bgId`、不带 `command` 的调用显示「读取后台命令 <编号>」；无新组件。
- **修复：能力面板说明条放不下时收进可用高度、保住名牌**（`97dafaf8`；`6142515b`，验收查出的 D3、本分支带出）：编辑弹窗工具面板里 `bash` 的说明条比可用高度高时，末尾几行与「⚠ 风险」行画到框外压住页脚说明行、名牌区被挤没（说明条 `Strip` 是 `shrink-0`、无滚动无裁剪的既有布局根因，说明加长 607→801 字后在 1470×863 暴露）；修复：`Strip` 改成可收缩的纵向 flex 容器，标题 / 风险行 / 附加行常驻、只有说明正文内滚，名牌滚动区有名牌时 `min-h-10` 保底一行；放得下时布局逐像素不变，真机复验通过（详见设计附录 C16）。修复后 renderer 全量 296 文件 / 4641 用例（electron 主进程代码未变，electron 套件数字同上）。

### 整分支评审修复波（2026-12-08）
- **循环检测的豁免只认合法的读取形态**（`1f4dc683`）：带多余 `command` / `run_in_background` / `timeoutMs` 的读取 execute 必拒、失败读取不更新进度——豁免不再被陈旧的 `progressed` 掩护而放过畸形读取；`waitMs` 非有限值（NaN / Infinity）不豁免（C19）。
- **读日志时的 fs 错误不再被吞成「没有新输出」**（`1f4dc683`）：EACCES / EIO 等保留错误码，带等待的读取立即返回并在文本尾附「（日志文件读取失败：<错误码>，这条命令的后续输出读不到了）」；权限恢复后自愈（C20）。
- **`process_keep` 的成功文本改新口径 + `auto` 模式的保留提示**（`1f4dc683`）：「用完可用 process_kill(port) 关闭」；命中的命令是前台启动或到点转后台时追加「保留之后不保证长期存活，要长期保留请用 run_in_background: true 重启并重新保留」；`process_list` 的说明补「也列出本回合转入后台的命令」半句（C21；这一处只有单测锁、未经真机复验；2026-12-09 已复验，见下）。
- **已结束命令的运行时长取结束时刻**（`1f4dc683`）：状态行「运行 Ns」不再随读取时刻增长（C22）。
- **到上限的文案由常量拼并给出路；`run_in_background` 非布尔值报人话错**（`1f4dc683`；到上限的读取先把显式后台的状态落准再返回见补充提交）：文案先给此刻的真实状态（结束探测提到上限返回之前，`process_list` 对到上限的命令仍然真实），显式后台指路日志目录、到点转后台写明没有落盘日志，两种形态都不承诺「process_list 能看到退出状态」；`"true"` 字符串不再静默走前台路径（C23）。
- **顺手包 22 条测试与注释改进**（`22f11f8e`；`9b9545bc` 补一处调用点同步）：S0 冒烟加沙箱阴性对照、清扫不跟随符号链接、`detectWriteBlocked` 删无用形参、源码锁「不发裸 end chunk」等，逐条见该提交正文。整波改动只有单测锁、未经真机复验（设计附录 C19–C23；2026-12-09 已复验，见下）。
- **收尾加固（2026-12-09）：后台日志的目录与文件权限收紧**（`ead64658`）：每条命令的日志目录 0700、`out.log` / `err.log` 0600，日志根目录新建时 0700——日志可能带连接串 / 令牌，只给本用户；Windows 忽略 `mode`；已存在的根目录不改权限（每条命令的目录自身 0700）（C24）。

### 真机验收（2026-12-08）
- 三轮：首轮 10:22–10:58、复验轮 11:14–11:20（撤回首轮误报 D1）、第二轮复验 15:08–15:45（验证上述修复、补证据、按审计改报告）；隔离实例（本检出 vite + `AP_USER_DATA_DIR` / `--user-data-dir` 双设 + mock LLM 剧本驱动）、macOS、窗口 1470×863；报告 `.omo/qa-reports/2026-12-07-bash-background-tasks/report.md`（gitignored，收尾时拷到主检出）。**pass 28 / 总 28**（fail 0 / blocked 0 / n-a 0；另两个 n-a 子项：「真实模型会不会自己选对调用形态」在 mock 下不可验；MCP 页签没有可测条目）。核心断言全部成立：三种调用形态在未重新保存的自定义 agent（存储形态未变）与 builtin `general-assistant` 两类 agent 上逐项符合设计（到点转后台 1006ms / 显式后台 1011ms / 缺省 30 秒转后台 30029ms）；保留的服务跨回合可用、活过运行时重配置、`process_kill` 收干净；未保留的后台命令回合结束即回收（含显式后台日志目录）；「真在等」的读取豁免生效（同参读取 8037 / 8036 / 8041ms 连续三次不被循环检测终止）；停止后 0.34 秒内进程组消失；错误路径 E1–E3 符合预期（E1 / E2 文案逐字一致，E3 是形态判定）；写拦截的拒绝路径完整走通。
- 首轮误报 D1 已撤回：夹具盲区（拒绝文案无编号、mock 的 `$bgId` 取不到值连发字面量读取）触发循环检测按设计终止（第 3 次同参调用执行之前被拦下），`runtime 退出 { code: null }` 是回合末常规回收；不需要任何拒绝的对照 E4C 复现同一签名。mock 模型的边界：调用形态由剧本指定，「真实模型会不会自己选对调用形态」未验；Linux / Windows 未验。
- **修复波与日志权限改动的真机复验（2026-12-09）**：此前「整分支评审修复波」小节里那五项行为改动（C19–C23）与本次的日志权限收紧（C24）只有单测锁；本轮在分支 `fix/bash-bg-log-permissions` 的检出上补做真机复验（隔离实例 + mock 模型、build 产物直启、CDP 9223），**通过 10 / 共 11**（fail 0 · blocked 0 · n-a 1——唯一 n-a 是「真实模型会不会自己选对调用形态」，mock 剧本下不可验）。逐项结论：① 豁免收紧——3 次带多余 `command` 的畸形读取只执行 2 次（前两次各返回「command 与 bgId 只能传一个」），第 3 次执行前回合被循环检测按设计终止、无终文；对照的 4 次同参合法等待读取全部执行、回合不被终止；② 读日志失败——`chmod 000` 后带等待读取 1ms 返回并逐字附「（日志文件读取失败：EACCES，这条命令的后续输出读不到了）」，权限恢复后下一次读取正常且带回新输出；③ `process_keep` 两段文案逐字命中（显式后台无追加句、到点转后台多出「这条服务是前台启动或到点转后台的…」一句），`process_list` 说明含「也列出本回合转入后台的命令（编号与状态）」；④ 已结束命令的运行时长取结束时刻——相隔 12 秒两次读取同为「运行 2s」，运行中命令的「已运行 Ns」仍 0s → 6s 增长；⑤ 第 301 次读取逐字命中「已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）。它此刻的状态：运行中（已运行 46s）」，`run_in_background: "true"` 返回「参数 "run_in_background" 必须是布尔值」且不启动进程；⑥ 日志权限实测：命令目录 700、`out.log` / `err.log` 600、日志根目录 700（目录由本轮新建）；另做回归抽查——到点转后台 + 读取 + 回合末删除未保留的日志目录与回收端口、停止后约 0.2 秒杀净进程组，与 2026-12-08 结论一致。报告：`.omo/qa-reports/2026-12-09-bash-bg-fixwave-recheck/report.md`（gitignored，在分支 `fix/bash-bg-log-permissions` 的检出里）。

### 前置冒烟与回归锁
- **前置冒烟**（`5987c9f7`）：S0 在 macOS 真 `sandbox-exec` 上绿（沙箱内经继承的文件描述符写日志）、S1 在 macOS 上绿——不经沙箱（追加模式清零不留空洞）；结果已回填设计 §8，Linux 的 S0 未验证。
- 新增 electron 测试 6 个文件（`inherited-fd-log` / `bash-bg-logs` / `background-output` / `background-tasks` / `shell-background` / `runtime-loop-guard-bg-read`），既有 `shell-tools` / `shell-tools-abort` / `shell-tool-description` / `process-tools` 随改；renderer `describe-tool-call.test.ts` 新增读取摘要用例、`CapabilityPanel.test.tsx` 新增说明条布局锁（Task 13 的 D3 修复——放得下逐像素不变 / 放不下不压页脚 / 名牌区保底一行，含负向断言与两处改写锁）。前台短命令返回文本的既有用例全部保留。

### 已知限制（详见设计 §9）
- 到点转后台走管道、只保证回合内，保留之后不保证存活——要跨回合的服务必须用显式后台启动；Linux 上 bwrap 带 `--die-with-parent`，保留的服务活不过运行时子进程的回收，「经继承的文件描述符写日志」只在 macOS 上验证过；Windows 探不了进程组；显式后台已结束但未被读过时状态是 `shell-exited`、这一次读取豁免循环检测（每条至多一次）；远程会话面板不走 `describeToolCall`、读取调用显示参数摘录；macOS 的启动清扫可能误杀守护化的服务（分不清负责人自己在终端里起的服务，§9 第 9 条，建议单独立项）；工具面板说明条（D3 修复后）的三条边界——可滚动的说明正文多一个键盘停靠点（Chromium 把可滚动区域做成可聚焦，焦点环不被裁）、说明里有放不下的不可断词元时正文多一条横向滚动（内置条目里没有这种词元）、最小窗口高 600（面板约 448）下最长的说明（bash）正文约 128px 后内滚、更矮时标题 / 风险行会溢出说明条（产品内不可达）；循环检测终止时界面没有任何提示（终止文案只走 `runChatLoop` 返回值，v1.5.6 起的既有行为，本分支未改；2026-12-09 已改，见上一条）；其余见设计 §9（实施期追加 10–16、验收回填追加 17–18、修复波追加 19–21）。
## [未发布] — 循环规则改用 cron 并提供可视化设置

依据 spec `docs/specs/2026-12-07-cron-recurrence-design.md`（取舍一句话：**「cron 表达式就是规则本身——界面、手写、agent 三个入口一种存法」**——看板任务的「循环规则」从三种固定预设（每 N 分钟/小时/天、每天某时、每周某天某时）改成 cron 表达式并提供可视化设置界面，负责人的原始例子「每周一到五，8 点开始，每隔 2 小时，18 点结束」就是 `0 8-18/2 * * 1-5`）与 `docs/plans/2026-12-07-cron-recurrence.md`。**本条目记分支 `feat/cron-recurrence` 的全部产出**（自 `main@df8eee4d` 起；代码与用例的首末提交 `765a02d1` … `d29532b7`（其后为文档提交））。实施期修订见设计附录 D（R-P1–R-P16），已知限制见其 §6（1–5 原有，6–12 实施期新增）。三处行为变化：① **规则写入即校验**——`task:create` / `task:update` / `create_task` 三个写入口统一拒绝非法规则、人话报错、零写入；② **首次运行对齐**——带时间点规则、且没填「计划开始」时间的任务，第一次运行排在规则的下一个时间点而不是立刻跑（看板入队与 agent 建任务两处对齐；任务真正启动时清掉已消费的计划时间）；③ **`create_task` 收裸表达式**——直接写 5 段 cron（自动补 `cron:` 前缀），不再只有旧的 `daily@` / `weekly@` 编码。界面形状经预览门禁（负责人 2026-12-08 确认预览稿，七点全部按稿）。最终代码 `de949dfa` 上的全量门禁（最终代码 `d29532b7`、整分支评审修复波之后取数，两个 workspace 依次各跑一遍）：typecheck / lint 0 错误；electron 741 文件 / 8164 用例（739 文件 / 8154 用例通过，2 文件与 10 用例为平台条件跳过；较基线 `main@df8eee4d` 净增 3 个测试文件 / 201 用例——规则模块、镜像同步锁、preload 契约锁）、renderer 296 文件 / 4691 用例（文件数不变——删旧库测试、新增组件测试；用例 +56）；真机验收（隔离实例 + CDP）：首轮 38 个测试点（在 `2abed2ca` 上执行）pass 31 / fail 2 / blocked 0 / n-a 5；D1 / D2 / D3 修复后在 `de949dfa` 上重起隔离实例复验全部 pass（T25 / T34 改判、另加 7 条），**合计 45 条 pass 40 / fail 0 / blocked 0 / n-a 5**（3 条 n-a(partial)：隔离 profile 无模型密钥，引单测为证）；本分支缺陷修复前 P0 0 / P1 0 / P2 1 / P3 3，修复后 fail 归零（复验与订正见验收报告的「订正与复验」一节；D4 的报错文案补进设计附录 B）。

### 规则与引擎
- **cron 解析与归一（`recurrence-rule.ts`，零依赖叶子）**（`765a02d1`）：标准 5 段（分 时 日 月 周）、月 / 星期英文缩写、列表 / 区间 / 步长；归一只做缩写转数字、星期单值 7 转 0、列表排序去重、收拢空白——区间与步长原样保留（归一串要原样入库回读）。评审修正（`f73aabb6`）：别名表用 `Map` 查（堵原型链继承键）、星期区间端点按 0–7 判方向与展开；`73cacdea`：星期区间首端点为 7 且方向不对时按 0 重试（`SUN-MON` → `0-1`）、越界报错范围写 0–7。注释勘误（`96c40439`）。
- **推算引擎**（`16cc40e0`）：`nextRun` 分族，旧编码 `daily@` / `weekly@` 换算后走同一引擎（非夏令时地区与旧实现逐点一致）；评审修正（`ea710c42`）：匹配日内取「严格晚于起算点的最小候选」（夏令时半小时换挡的时区里升序首个命中会跳过早一次）、`nextRun` 委托 `nextRecurrenceRuns`——间隔与时间点两族只有一份实现。
- **规则校验与归一（写入口共用）**（`e808bd2a`；`f07251cb`；`5d977c54`）：间隔数值与 cron 步长须为安全整数、间隔 × 单位毫秒不得超过 Date 上限；裸输入三分支判闸——恰好 5 段一律交解析器报具体错，4 / 6 / 7 段且形似 cron 的也交解析器，其余自由文本才「无法识别」。
- **人话摘要与界面形状的双向映射**（`9b1a3bd5`；`e94319cb`）：规则网格判据收紧（小时连续、分钟等差、分钟个数 × 步长 = 60）、只跑一次的时间段写起始时刻、日与周同时受限写「或」、步长超范围的区间按固定时间点回读。
- **渲染层镜像与同步锁**（`f7e2baeb`）：`renderer/src/lib/recurrence-rule.ts` 整文件镜像主进程纯规则模块，`electron/tests/task/recurrence-rule-sync.test.ts` 双重锁（去掉行首 `//` 注释行后逐字相同 + 同名导出同输入同结果）；旧库 `renderer/src/lib/recurrence.ts` 及其测试已随展示面迁移删除（`2abed2ca`）。

### 写入口与 agent 工具
- **三个写入口写入即校验**（`8c18c8bc`）：`task:create` / `task:update` / `create_task` 统一拒绝非法规则——人话报错、零写入；旧编码读时换算不变，写入口收到的旧编码归一成 `cron:` 串入库（`e808bd2a`）；`task:update` 只在规则值变化时校验、`null` 才是清空（`8c18c8bc`），`undefined` 视同未携带是后补的（`bd52b37d`）。
- **首次运行对齐（U6 / R11）**（`1b15546a`）：带时间点规则且未填计划开始时间的任务，看板入队与 agent 建任务时对齐到规则的下一个时间点（只认原文 `cron:` 前缀）；任务真正启动时清掉已消费的计划时间（`a39dbbcc`，验收缺陷 D1 的修复——「提前启动 → 提交 → 打回」后的返工不再被残留的未来计划时间卡住）。
- **`create_task` 收裸表达式**（`1b15546a`）：`recurrenceRule` 直接接受 5 段表达式（自动补 `cron:` 前缀）与旧的 `every:` 编码，结果带回人话说明与接下来 3 次（起算点 = `max(现在, 计划开始时间 − 1ms)`——推算取「严格晚于起算点」的时刻，减 1ms 使计划开始时间本身落在规则时间点上时它就是列出的第一次，`bd52b37d`）；`routing` 与循环规则互斥并显式拒绝，不再静默丢弃。

### 界面
- **`RecurrenceField` 组件**（`06d8efe0`；`6eb57dee`；`d250c813`）：按频率切换的六种模式（不重复 / 间隔 / 每天 / 每周 / 每月 / 自定义）、共用时间控件（固定时间点 / 时间段内重复）、摘要块与「接下来」预览；`disabled` 时分段切换是空操作；非法分钟草稿失焦清空。缺陷修复：回填后未动过模型时回传 cron 原文、摘要与看板卡片同一句（`5966d6f7`，D2）；「接下来」按天成组、折行不再把日期和它的时刻拆开（`de949dfa`，D3）。
- **两个弹窗接入**（`e7a22ca9`；`6fd6c6fb`）：新建 / 编辑任务弹窗换 `RecurrenceField`——`recurrence` 状态只由组件的 `onChange` 写入、关闭时清零；循环规则报错只拦带 `recurrenceRule` 的提交路径；新建弹窗切模式回来保留已选的规则。
- **看板卡片与任务详情**（`2abed2ca`）：卡片显示循环规则的人话摘要、单行截断（`title` 给全文），任务详情显示全文。
- **预览通道 `task:previewRecurrence`**（`191a2bcd`）：校验结果、人话摘要、归一表达式与接下来几次只在主进程算，界面经 IPC 取（可注入时钟的 `now?` 留作测试缝）。

### 顺手修掉的存量问题
- 新建任务弹窗的验收方式随关闭清零（`d8465012`）——原先记着上一次的显式选择，下一次新建任务带着旧选择打开。
- 编辑任务弹窗的验收方式按打开瞬间的任务重置（`6b905609`）——原先只在首次挂载时取值，详情抽屉里编辑完任务 A 再打开任务 B，会把 A 的验收方式写进 B。

## [未发布] — 插件停用后的界面跟进（不可用成员的展示与空态）

`2.1.0-alpha.92`。依据 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md` + 计划 `docs/plans/2026-12-07-plugin-unavailable-followup.md`（5 任务），纯 renderer 展示层收敛，主进程 / IPC / 数据零改动。

- **三个选择类弹窗空态**（79e0e48d）：有成员但没有可用成员（皆因插件停用）时，说「当前工作空间无可用智能体」——不解释原因；一个成员都没有时仍是原句（`allMembersUnavailable` / `NO_AVAILABLE_MEMBERS_LEAD`）
- **看板卡片与任务详情的执行者**（96ff27c8 + 75e96d36，方案 C）：名字单行截断（`title` 给全名、图标 `shrink-0`），「插件已停用」标记排不下才换到名字下方；不带标记的长名字同样单行截断。顺带修掉「flex 行里文字 `truncate` 而同排图标未写 `shrink-0`」导致 svg 被压成细屑的问题（整分支评审实录：长名卡片的 Bot 图标只剩 3.6px 宽）；看板卡片外层去掉 `self-start`
- **团队面板**（2dda8cf1，画法甲）：不可用成员并进成员 chip——整块 warning 档、名字后接「· 插件已停用」，不再渲染 `UnavailableMemberTag`
- 文档：设计的已知限制 B1 / B2 回填为已解决；整分支评审修复波补记

## [未发布] — 插件总闸覆盖插件智能体（附：资源库随工作空间切换）

依据 spec `docs/specs/2026-12-05-plugin-master-switch-agents-design.md`（取舍一句话：**「保留但不可用——数据一行不动：一个判定函数、一道拉起总闸、各入口提前拒绝」**——插件在某个工作空间停用后，它自带的智能体在这个工作空间里不进任何「可选 / 可派发 / 可指派」的名单、不能启动、不被拉起，重新启用后原样恢复；成员关系、团队、任务、默认智能体设置一行不动。此前的缺口：10-21 设计只裁定了「停用后 MCP / 工具 / 技能失效」，没提插件自带的智能体——停用插件只是让它失去这些能力，agent 本体照常运行）与 `docs/plans/2026-12-05-plugin-master-switch-agents.md`。**本条目记分支 `feat/plugin-master-switch-agents` 的全部产出**（自 `8d8fa5ea` 起；代码与用例的首末提交 `3e8fd2e9` … `12ce6da6`）。实施期修订与勘误见设计附录 A（A1–A47），已知限制见其附录 B。**负责人的硬规则**（2026-12-06，界面预览确认时定，逐字）：「如果插件停用，所有选择类，包括 @、下拉、列表都不应该显示这个停用插件下的 agent、skill、mcp」——选择类界面一律不列已停用插件的智能体 / 技能 / MCP（不做成禁用项、不带标记），管理与展示面保留并标琥珀色「插件已停用」。最终代码 `12ce6da6`（整分支评审修复波之后）上的全量门禁：typecheck / lint 0 错误；electron 738 文件 / 7963 用例（10 条平台条件跳过）、renderer 296 文件 / 4622 用例（较基线 `main@6105bde2` 净增 electron 10 文件 / 197 用例、renderer 3 文件 / 162 用例）；真机验收（隔离实例 + CDP）42 个测试点 pass 37 / fail 2 / n-a 3（fail：D1 已修、D2 记已知限制）。

### 判定与契约
- **判定单一入口 `agent/definition-availability.ts`**（`3e8fd2e9`）：`pluginIdOfAgentDef` / `agentUnavailableReason` / `memberUnavailableReason` / `assertAgentDefAvailable` 与带类型的 `AgentUnavailableError`。每次现算（经 `plugin/registry` 的 `isPluginEnabled` 读 `plugin_enablements`），不缓存、不加列、不落第二份状态；非插件定义（builtin / custom / marketplace）恒可用且**不触库**；以 `plugin:` 开头但插件对不上的定义同样算不可用（宁可拒之过严，不给绕过总闸的缝）。
- **表存在判定收口**为 `storage/db.ts` 的 `tableExists(name)`（`a913f29d`）：只有 `sqlite_master` 明确说没有这张表才 false，其余错误一律 true；`definition-availability.ts`、`runtime-roles.ts`（原 `tasksTablePresent`）、`runtime-scope.ts`（原 `sessionsTablePresent`）三份逐字副本合一。成员表不存在（没跑迁移的测试库）→ 成员判可用；库本身打不开 → 照常抛。
- **契约字段 `unavailableReason`**（`3e8fd2e9`；设计对齐 `4bd8690f`）：`WorkspaceAgentMember` / `SessionMemberInfo` / `AgentDefinition` 三处载荷新增**可选**字段（`'plugin_disabled'` 或 `null`，缺省 = 可用，不改任何旧字段的语义）——成员清单、团队成员、会话成员面板与 @ 菜单的数据源自动带上；`listAgentDefinitions(workspaceId)` 的参数语义改为「可用性判定的工作空间上下文」（不过滤），不传工作空间时不附该字段。`lastRunning` 语义不变（仍是 DB 里的在线意图）。
- **渲染层在线态 helper `lib/member-status.ts`**（`c5897d6e`；`7abd8aca`）：`memberStatus` 三态（`unavailable` / `online` / `offline`）、`isMemberOnline`、`availableMembers`、`sessionMembersReadOnly`、`UNAVAILABLE_LABEL`——渲染层判「在线」一律经它。契约测试读主进程源码：`unavailableReason` 逐接口比对（三个接口每边恰好一处、两边值全等）、`AgentUnavailableReason` 字面量两边一致、`sessionMembersReadOnly` 两边是同一个 return 表达式；源码读取型锁 `member-status-lock.test.ts` 守住「生产代码不裸读 `.lastRunning`」，允许清单为空（豁免只有类型文件与 helper 自身）。

### 生效层（主进程）
- **拉起总闸**（`ec55fc49`）：`buildSpawnOpts` 首行 `assertAgentDefAvailable`（四条拉起路径都经它），`registerTaskDrivenRuntime` 首行按实例复核、不可用就抛且不建池不写注册表（堵「过了首行闸、`await` 之后插件才停用」的窗口）；开机恢复 `initTaskDrivenRuntime` 跳过不可用成员并记一条 info；拉起失败气泡 `writeSpawnFailureBubble` 按错误类型换标题（`AgentUnavailableError` →「智能体未能启动：所属插件在本工作空间已停用」，其余错误的标题与正文逐字不变）。
- **成员类入口提前拒绝、零副作用**（`e71e5536`）：`agent:addMember`（handler 首行，早于模型兜底与成员行写入）、`agent:assign`、`agent:start`、`workspace:setDefaultAgent`（传 `null` 清除照常）、`team:create` / `team:addMember` / `team:setLeader`、agent 工具 `opAddMember` / `opCreateTeam`。**服务层原语 `addMember` / `createTeam` 不加闸**——镜像落位、引导落库、预置团队直接调它们，复制进来的不可用成员按判定自然不可用。
- **会话类入口与只读判定**（`66eaa633`；`fa52e523`）：`createCollabSession`——`agent` 目标不可用或 `members` 目标含不可用成员 → 整笔拒绝，`team` 目标队长不可用 → 拒绝、非队长不可用 → 剔除后建；`createQuickSession`——默认智能体不可用 → `NoDefaultAgentError`（走现有引导）；`sendUserMessage`——选出的路由目标不可用时用户消息**不落库**即抛（队长带「主 agent 」前缀），系统 kickoff 不派发不抛；「成员全部不可用 = 会话只读」，判定单点 `sessionMembersReadOnly`。委派进站的 `startTurn` 在 `readOnly` 为真时抛错，交既有的退避重试 / 上报失败机制。
- **任务侧**（`95ab7941`；`a09def56`）：接待者判定抽成叶子模块 `task/reception.ts`（指派成员 → 目标团队队长 → 目标会话队长，三选一）——执行器 `TaskExecutor.launch` 对接待者不可用的任务原地跳过（返回 false、不占槽、不改状态，行留在 `assigned` / `session_queued`，每轮一条 info）；`startTaskAndKickoff` / `resumePausedTask`（`task:start`、看板拖入「进行中」、`task:resume` 的 paused 分支）在写入之前拒绝，任务留在原状态；`task:resume` 对 `assigned` / `session_queued` 同样先拒绝；`answerHuman` 在落答复之前拒绝（投递目标 = 会话队长不可用），请求保持待答复。
- **任务写入口与 agent 工具名单**（`a09def56`；`af4fda67`；`9d9d0898`）：`createTaskFromForm` / `task:update` / agent 工具 `create_task` 共用 `assertAssignTargetsAvailable`——指派成员或目标团队队长不可用即拒绝；`task:update` **只在指派值发生变化时校验**（原样回传不算新指派——已指派给不可用智能体的存量任务在停用期间照常可编辑），带跨节点路由的任务不做本地校验，跳过条件按补丁之后的实际执行位置判；`list_delegation_targets` 的 `agents` 不列不可用成员、队长不可用的团队不列，滤空后的提示语如实说明「都不可用」而不是「暂无」；`resource_list` 的 `agents` / `members` 不列不可用的。
- **派发快照、节点查看与委派进站**（`fa52e523`）：`buildDispatchSnapshot` 不列不可用成员、且不计入「有效成员数 > 1」（只剩队长的会话不注入派发工具）；节点查看 `assembleWorkspace` 不列不可用成员、队长不可用的团队整队不列；委派进站 `resolveAgentInstanceProduct` / `resolveAgentInstanceByNameProduct` 对不可用成员返回 null（同 slug / 同名里一个不可用时落在可用的那个上）；**节点快照不改**（配置面的忠实描述，镜像端按同一判定派生）。
- **停用 = 挂起、启用 = 放行**（`af5e7f41`；`d8f5eab6`）：`rebuildWorkspaceRuntimes` 增方向参数 `pluginAgents`。停用方向（`plugin:setEnabled` 与镜像启停）先走**阶段零**——对该插件在本工作空间的智能体成员逐个 `suspendAgentRuntime`：成员级停止的运行时面（在跑任务转暂停 → 销毁全部作用域 → 在途派发链落定并回执），**不写 `last_running`**（在线意图保留，启用后原样恢复）；暂停原因与止损回执各有挂起变体（`AgentStopTrigger.suspended`，不再说「已被系统重启」）；已暂停的任务不自动续跑。重配置循环不分启停方向跳过不可用成员。启用方向无运行时动作，收尾 `releasePluginAgents`（`notifyExecutor()` + 广播 `session:listChanged`）有三个写入点：`plugin:setEnabled`、镜像启停、安装 / 重装链（`plugin/installer.ts`）——等待中的看板任务立即放行，不等 30 秒兜底扫描。两个方向写完都广播，渲染层据此重拉成员。

### 界面（渲染层）
- **负责人的硬规则落地**（`e92db031`；`286edefe`）：选择类界面一律 `availableMembers(...)`，不列已停用插件的智能体——添加智能体、协作会话的成员候选（含弹窗内「加入」列表）、建团队 / 编辑团队的成员与队长候选、默认智能体选择、@ 成员菜单、看板指派对象的四个选择点（工具栏筛选、新建任务 / 编辑任务 / 指派并放入队列三个弹窗——三个弹窗各自直连成员清单，都要单独过滤）；三处不带工作空间的 `agent:list` 调用点改带活动工作空间。`/` 技能菜单、智能体配置与成员编辑的 MCP / 技能页签、团队能力选择器自 10-21 起已按 `pluginDisabled` 过滤，本次只做回归确认。
- **管理面保留并标记**（`e92db031`；`286edefe`）：成员卡片状态胶囊第三态「插件已停用」（warning 色），启动 / 停止按钮**不渲染**、「设为默认」禁用，编辑 / 移出照常；成员编辑不可用时不再提供「保存后重启」；会话成员面板的徽标换成「插件已停用」；团队面板的成员与队长 chip、看板卡片与任务详情的执行者名字旁带行内标记——抽成展示组件 `UnavailableMemberTag`（同一句话只有一种样子）。全部标记统一 warning 档；界面定值经静态预览确认（明暗双主题）后落码。
- **编辑任务弹窗的占位选项**（`286edefe`）：当前指派不可用时下拉里不出现该成员，首项是中性占位 `请选择 agent（当前指派的智能体所属插件已停用）`（`value` = 当前指派 id、`disabled`、不带名字）——不动它直接保存则指派**不变**（任务原地等待，启用后放行）；当前指派是已不存在的成员时不显示占位。编辑团队弹窗同理：不可用的既有成员整行不出现，保存不移出、现任队长不变，队长皇冠的自动回落跳过不可用成员。
- **会话只读与发送失败提示**（`286edefe`；`911eb80a`；`b9950493`）：只读原因记在 `session.store` 的 `activeSessionReadOnlyReason`（`'empty'` 或 `'unavailable'`），成员全部不可用时提示「会话的智能体所属插件已停用，会话只读（历史可查看）」、既有「成员全部移出」文案不变；发送失败（任何原因）时输入框上方显示主进程原话（经 `ipcErrorMessage` 剥 IPC 前缀，warning 色 + `TriangleAlert`）——不自动消失，下一次真正发出的发送时清、切换会话时清，草稿照常恢复。`session:listChanged` 后重拉当前会话成员与工作空间成员（停在会话视图里去资源库启停插件再回来，标记即时刷新）。
- **评审后跟进**（`b9950493`；`d60f2cfa`）：新建任务弹窗预填的指派对象不可用（或已不存在）时回落为「未指派」；看板工具栏选中的筛选值不在选项里时按「全部 agent」生效并复位；发送后主进程返回 `readOnly: true` 时重拉一次成员（带同会话条件），让原因与布尔同步。
- **验收缺陷 D1 修复**（`69c42591`）：工作空间默认智能体所属插件停用时，「选择默认会话智能体」弹窗取消后 `needsDefaultAgent` 复位（store 新增 `clearNeedsDefaultAgent`，`SessionSidebarHeader` 的 `onClose` 调它）——此前每次重进会话视图都会重弹；修复只有单测钉住，未重起实例做真机复验。

### 资源库
- **切工作空间重拉**（`019d41c1`）：`useResourceStore` 新增幂等订阅入口 `initWorkspaceSync`（由 `ResourceLibraryView` 的挂载 effect 调用）——活动工作空间 id 变为非 null 时 `load()`，`loadSeq` 丢弃过期响应，没有活动工作空间（标签全关）时不拉。修掉的 bug：开关与「已启用 / 已停用」徽标停在上一个工作空间，而点击写入的是当前工作空间——在其实已停用的工作空间里要点两次才真的启用。订阅是进程级的：进过一次资源库后每次切换工作空间都会发一次 `resource:list`。
- **插件源卡片**（`cd85ee90`；`cebd7207`）：插件停用时 MCP / 技能 / 智能体卡片不再同时显示绿色「已安装」，只剩「插件已停用」胶囊（文案取 `UNAVAILABLE_LABEL`，由中性灰统一成 warning 色）。
- **插件详情**（`cd85ee90`；`cebd7207`；`ca88e1c8`）：插件在当前工作空间停用时加一行提示「所属插件在当前工作空间已停用，以下能力不可用」（「状态」段之后、「配置预览」段之前）；「提供的能力」四组（MCP Server / 工具 / Skill / Agent）都不按启停过滤——它描述的是插件包，不是本工作空间的生效面。`getPluginDetail` 只装配**被查看的那一个**插件（`listAssembledToolDefs` / `buildPluginToolRefs` 的 opts 多了 `pluginId`），不传 opts 的调用一个没动；打开一个已停用插件自己的详情时主进程会加载它自己的工具模块（只为取名字与描述）。

### 回归锁与验收
- 新增与迁移的回归锁（先红后绿；锁「某事不发生」的用例做变异证明）：electron 新增 10 个测试文件（各任务 8 个：`definition-availability` / `agent-availability-gate` / `init-runtime-availability` / `agent-availability-entries` / `resource-ops-availability` / `reception` / `runtime-registry-suspend` / `disable-suspends-plugin-agents`；整分支评审修复波 2 个：`availability-gates` / `list-assembled-tools-ipc`）与共用夹具 `availability-fixture.ts`、替身模块 `availability-runtime-stubs.ts`；renderer 新增 `member-status.test.ts`、`member-status-lock.test.ts`、`UnavailableMemberTag.test.tsx`。锁住的面：判定函数与载荷、四条拉起路径与注册前复核、各入口拒绝且零副作用、名单排除、挂起（`last_running` 不变、止损回执与暂停原因逐字）与启用放行、服务层原语无闸、只读判定、发送失败提示（不自动消失用假定时器锁）、`.lastRunning` 允许清单为空、`tool-catalog.test.ts` 的调用点允许清单锁（IPC / spawn / 重载链不传 opts）。契约字段落地时 `session-ops.test.ts` 两处既有的精确形状断言随涟漪补字段（行为锁迁移，不是弱化）。
- **整分支评审修复波**（评审范围 `6105bde2..6a2c241c`，结论「With fixes（非阻塞）——修完可合入」；代码与用例 `12ce6da6`，文档随后回填）。两处行为修复：① **`task:update` 的 `routingJson` 旁路**——`routingJson` 是 `routing_json` 列原文的载体、不是执行位置的编辑入口，此前不在受保护字段剥离清单里，手构造的直连 IPC 补丁可以不经 `routing` 键改写执行位置，同时绕过在账守卫、形状校验与指派目标闸（本机行先经它改道成跨节点、下一笔再指派不可用的智能体；跨节点行经它改回本机；已派发在账的行经它换道）——纳入剥离清单（与 `status` 同款）；读码更正评审原文：本机行上的单笔补丁 `{ routingJson, assigneeAgentId }` 修复前就已被闸拒，闸读的是任务行现值、读不到 `routingJson`。② **`session.store` 发送后的只读置位带同会话条件**——此前发送在途切走会话时，旧会话回的只读布尔会写到新会话上（`true` 让可写会话的编辑面一直禁用到下一次 `loadMembers`，`false` 反过来放开只读会话的输入）。行为不变的重构与勘误：成员类入口的两个闸收敛为新模块 `agent/availability-gates.ts`（文案逐字不变；没有放进零依赖叶子的 `definition-availability.ts`——团队闸要取成员显示名，放进去即成加载期环）；`agent-queries` 新增 `listAvailableMembers`，「可用成员」的过滤表达式只此一份（`resource_list` / `list_delegation_targets` / 委派进站解析 / 节点查看共用）；四处 warning 档状态色改引 `BADGE_TONE_CLASSES.warning`（类的集合不变）；代码注释里的设计章节号与裁定编号更正（§3.4 → §3.3、执行器跳过 R17 → U5、看板管理面 R10 → R6 等）。测试补强：`plugin:listAssembledTools` 的 handler 此前没有任何用例调用——补行为锁（真 registry：一启一停只回启用的；调用形状恰好 `(workspaceId)`，经变量转传 opts 的写法只有它看得到）；停用 / 启用方向互斥的用例原先空过（旧用例在「阶段零两个方向都执行」「收尾两个方向都放行」两种变异下全绿）——改成让插件智能体成员真跑起来、名下有在跑任务，再断言没被挂起，并补「停用方向不放行」（主用例里在跑任务转 paused 的既有联动会调一次 `notifyExecutor`，字面要求的「未被调」不成立——改为恰好一次且发生在挂起完成日志之前）；五份整体替身补齐缺的导出；`tests/agent/ipc-handlers.test.ts` 改走跑完迁移的临时库；四处状态色各加一道读源码锁。新增 29 条用例（electron 2 个测试文件 / 23 条，renderer 6 条）；变异 21 条全部被杀且还原后全绿。设计附录 A 补记四条「做了没记」（A36–A39）并新增 A40–A47；附录 B 补 B16（委派进站的团队任务任一成员不可用即整单拒收，拒收文案「无这些 agent——请先镜像工作空间」对这种情形有误导，跟进项），B13 的 ②（只读布尔写到新会话）标已修。
- **全量门禁**（最终代码 `12ce6da6`）：typecheck / lint 0 错误；electron 738 文件 / 7963 用例（7953 通过 / 10 条平台条件跳过），renderer 296 文件 / 4622 用例；真实库 `~/.momo-studio/state.db*` 的修改时间全量前后一致（期间唯一一次变化是常驻开发实例的 OAuth 令牌刷新——拷副本做只读查询归因，本轮夹具特征行为 0）。修复波之前（`69c42591`）那一遍是 electron 736 文件 / 7940 用例、renderer 296 文件 / 4616 用例。取数注意：`npx pnpm@9.0.0 test` 让两个 workspace 并行，在核数少的机器上会超额订阅，负载敏感的 `electron/tests/sandbox/process-registry.test.ts`「kill by port」会超它的 10 秒预算（本分支收尾时连红两次，单跑 3 次全过）——依次各跑一遍取数，见 AGENTS.md「常见陷阱」。
- **真机验收**（隔离实例 + CDP，报告 `.omo/qa-reports/2026-12-05-plugin-master-switch-agents/report.md`；矩阵 `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md` 的 W5 已回填）：42 个测试点 pass 37 / fail 2 / n-a 3——选择类十处界面停用期间一个都不出现该插件的智能体 / 技能 / MCP、管理面琥珀标记与明暗 token、入口拒绝逐字零副作用、编辑任务占位选项（收起态显示占位、`select.value` 仍是该 id、保存后指派不变）、已指派任务原地等待与启用后自动放行、停用时挂起（子进程消失、`last_running` 仍为 1）、资源库随工作空间切换、非插件成员无影响都在真实 App 上成立；fail 的两条：D1（已修）与 D2（超长执行者名被标记挤成窄列，记已知限制）；n-a 三处（两处的内部行为界面不可见、§3.6 的六句文案在界面上构造不出来）由单测兜底。

### 界面跟进（2026-12-07，分支 `feat/plugin-unavailable-followup`；设计 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`）
- 工作空间有成员但没有可用的时，建团队 / 创建协作会话 / 选择默认智能体三个弹窗的空态说「当前工作空间无可用智能体」（负责人定：不解释原因）；各自原有的「去哪儿添加」指引保留，一个成员都没有时仍是原句。判定与首句常量在 `lib/member-status.ts`（`allMembersUnavailable` / `NO_AVAILABLE_MEMBERS_LEAD`）。
- 看板卡片与任务详情的执行者名改单行截断（`title` 给全名），「插件已停用」标记排在名字右边、排不下才换到名字下方（方案 C）；不带标记的长名字也从折多行变成单行截断；图标不参与收缩（`shrink-0`——整分支评审发现名字被截断时图标被压成细屑）。
- 团队面板把标记并进成员 chip：不可用成员与队长的 chip 整块换成琥珀色（warning 档）、名字后接「· 插件已停用」，一个成员只有一个框；可用成员 / 队长的 chip 样式不变（画法甲）。`UnavailableMemberTag` 的消费方由三处变两处。
- 代码 `79e0e48` / `96ff27c` / `2dda8cf`，整分支评审修复波 `75e96d36`（执行者图标不收缩；撤销设计 R4 的 `self-start`）。门禁：electron 738 文件 / 7963 用例、renderer 296 文件 / 4635 用例。真机验收报告 `.omo/qa-reports/2026-12-07-plugin-unavailable-followup/report.md`（22 个测试点全过）。

### 已知限制（详见设计附录 B）
- 停用期间没有界面路径能移出团队里的不可用成员——负责人定「不补入口」；启用插件后在编辑团队里取消勾选（启用会恢复该成员运行时并放行指派给它的等待任务）。
- 打开已停用插件自己的详情会加载它自己的工具模块；挂起的排队链账本行失败原因仍是「已被系统重启…」（派发路由窗口里的投影同族）；挂起失败路径下在途链不落定（与成员级停止同一次序）。
- 只带来源会话、没有委派目标任务的手动启动 / 恢复不拦；恢复团队任务时闸读现任队长；冲突处理 `preempt` / `fork` 直接 `startTask`、不经闸；人工答复的闸对全部调用方生效——超时清扫器的 `deny_and_wrap` 同样被拒（请求保持 pending、每 60 秒一条 warn），跨节点代答被拒时事件丢弃；委派进站的续传路径（`startTurnWithRetry`）不在 `readOnly` 判定的覆盖内；「插件已停用且密钥缺失」的成员被懒拉起时拿到的仍是「模型服务不可用」文案。
- 发送在途切走会话的既有问题还剩两处未动：失败回包后把上一个会话的草稿写回当前编辑器、`loadMembers` 回包没有「已切走会话」守卫（第三处「只读布尔写到新会话」已在整分支评审修复波修掉，`12ce6da6`）。
- 实施中发现、范围外的既有问题（已登记，未在本分支修）：`agent:addMember` / `agent:start` 的模型兜底把写库前的旧定义传给 `buildSpawnOpts`；任务详情标题把自带 `T-` 前缀的 id 再套一层 `#T-`；移出成员后名下任务的 `assignee_agent_id` 不清。

## [未发布] — 代码卫生清理（无行为变更）

- **退役清尾**：删除 `lifecycle-runs.ts` 死函数 `resetForQuotaRetry`——配额自动续跑已随 2026-11-30 产品裁定 A 下线，函数全仓零调用（配套：`docs/specs/2026-11-28-dispatch-provider-concurrency-design.md` §4 事实表该行就地加注）；`task-tools.ts` 文件头与模块 JSDoc 的工具数注释改准为实际的 13 个工具定义（`complete_task` 是 `submit_task` 的废弃别名）；`general-assistant.yaml` 注释史把 2026-11-02「内置资源极简化」段按日期归位到最前（只动注释行，`version: 2.5.0` 不变，不触发预置重同步）。

## [未发布] — 修复：快速创建 / 编辑 MCP 落库后列表即时刷新

- **问题**：「快速创建 MCP」注册成功（定义已入库）但 server 启动失败时，弹窗留在原地报错、MCP 列表不重拉，卡片要切到别的类型页再切回来才出现；编辑保存后启动失败、注册后转授权流程同病。根因：刷新列表的唯一信号 `onSuccess` 排在 `mcp.start` 之后（该通道按仓库既有口径不广播 `resource:changed`）。技能库界面验收反馈修订的真机验收顺带发现（设计 `docs/specs/2026-12-04-skill-library-ui-design.md` 附录 E · A16；证据 `.omo/qa-reports/2026-12-05-skill-ui-feedback/report.md` D1 / T16）。
- **修复**（`ebfd2dab`）：`RegisterMcpDialog` 增可选 `onSaved`，定义落库后立刻通知父层重拉列表（早于 OAuth 设置保存与 `mcp.start`）；`ResourceLibraryView` 新建 / 编辑两处挂载点各接 `load()`。回归锁：弹窗层 5 条 + 视图层 2 条接线锁——按 `invocationCallOrder` 锁住「落库之后、启动之前有一次列表重拉」（`251bbd43`）。纯 renderer，不动主进程与广播口径。

## [未发布] — 技能库界面优化（技能分类 / 两栏预览 / 详情内容与安装目录）

依据 spec `docs/specs/2026-12-04-skill-library-ui-design.md`（取舍一句话：**「分类记在本机、不写进技能文件，只管可见层」**——每个技能一个用户自己起名的分类，存在新表 `skill_categories`、不写进 SKILL.md、不参与能力合并与 spawn；资源库按分类筛选、智能体配置里一键勾整组；表单新建改「左表单、右实时预览」两栏；技能详情面板能读 SKILL.md 正文与文件清单，并一键打开安装目录）与 `docs/plans/2026-12-04-skill-library-ui.md`。**本条目记分支 `feat/skill-library-ui` 的全部产出**（自 `13c4067a` 起；代码与用例的首末提交 `43633c64` … `4f35a9bb`）。实施期修订与勘误见设计附录 D（R22–R60），已知限制见其 §10，跟进项见其附录 E。最终代码 `4f35a9bb` 上的全量门禁：electron 728 文件 / 7766 用例（10 条平台条件跳过）、renderer 293 文件 / 4441 用例；真机验收（隔离实例 + CDP）首轮 25 个测试点 pass 22 / fail 2 / n-a 1，修复环后的定点复验 7 点全过。

### 数据层与主进程
- **`skill_categories` 表（迁移 095）**：键 = (来源, slug)，只存用户显式设置的分类；缺省读时派生（用户值 > 插件名 > 系统预置 > 未分类），行常驻不清理（卸载后重装同名技能沿用原分类）。读写只在 `storage/skill-categories/repo.ts`（`43633c64`）；`listResources` 在出口给已安装的技能行填 `skillCategory`，依赖装配永不抛错（分类表或插件清单读不到时各自降级 + warn）（`f0ea9c29`、`f90ae82d`）。
- **分类名唯一校验点 `normalizeSkillCategory`**（`skill/category-rules.ts`，零依赖叶子 + 源码读取型依赖锁）：trim 后 1–40 码点、不含控制字符、精确匹配（大小写与空白差异算不同分类）；不合法抛中文错误。渲染层 `lib/resource-helpers.ts` 镜像常量（契约测试读主进程源码），只用于即时提示与调 IPC 前的拦截。
- **四个创建入口支持可选分类，留空 = 不改动已有分类**：表单 / zip / Git 导入（`62cc892d`）与 `create_skill`（`f379736d`）共用留空归一 `normalizeOptionalSkillCategory`（`null` 视同留空；校验先于任何写盘，非法名零落盘）；zip 中途失败时已处理（含同 hash 跳过）的技能照记分类，记分类失败不盖原始异常；Git 只给导入成功的记（`6a0dc457`）。
- **`setSkillCategory`（改已装技能的分类）**：定位 → 校验 → 写 / 删行（`null` = 清除回缺省）→ 广播 `resource:changed`；技能未安装即拒绝（`1cef6693`）。
- **三条新 IPC 只收资源 id**（`3507857b`）：`resource:setSkillCategory` / `resource:getSkillContent` / `resource:revealSkillInFolder`——渲染层不能传路径。目录定位 `locateSkillDir` 四来源各按约定路径，realpath 后且落在来源根目录内才算命中（符号链接逃逸一律定位不到）（`39e10e08`）；内容读取 `readSkillContent` 不抛错，SKILL.md 超 256 KB、附属文件超 300 条截断；定位不到（目录被删 / 缺 SKILL.md）时降级返回候选路径与空内容（`b5ba72a0`）；「在文件夹中显示」= `shell.showItemInFolder(<目录>/SKILL.md)`，`file:revealInFolder` 的工作空间沙箱不动。
- **登记迁移 095**：七处既有「末位迁移哨兵」测试同步移交 95（`d6721b2a`）。

### 界面
- **资源库技能页**：「分类」下拉筛选（全部 / 未分类 / 各分类，带计数；与来源筛选、搜索取交集，纯前端过滤，「全部」的哨兵是空串）、技能卡分类标签、搜索匹配分类名；详情面板宽度上限 560 → 720（`3141eca0`）；超长分类名的选项文案按显示宽度截断、计数保留（`2f5a4510`）。
- **技能详情面板**（`ed3efb53`）：段序 分类 → 安装目录 → 描述 → 状态 → 内容 → 文件 → README（折叠）→ 元数据；分类可改（失焦即生效）、正文渲染 / 源码切换、文件清单、安装目录 + 复制路径 + 在文件夹中显示；`ui/CopyButton` 增 `iconOnly` 模式。切技能按 `key` 重挂载、错误提示不残留，缺 SKILL.md 不补文件行（`6f32e862`）；内容未就绪时 name / version 回落列表行摘要、分类输入框补可访问名（`64a9bc27`）；路径按字符断行。
- **分类控件 `SkillCategoryField`**（`resource-library/`，`717e2e07` 起）：受控的文本框 + 自绘候选下拉。失焦即提交草稿（`82893325`）；超长草稿失焦照常提交、窗口失活（`document.hasFocus()`）保留草稿（`6e4e1baa`、`027bf407`）；展开时当前值在候选里才高亮，无高亮时 Enter 只收起不提交（`0d5e2415`、`78dd7ec0`）；下拉箭头恒在、叉号在箭头左侧（`64e7a2d4`）；三个弹窗可清除分类、zip 上传锁定期整体禁用、下拉展开期间 Esc 只收下拉不关弹窗（`ff3d2d09`）；输入法组字未上屏时失焦不提交（`8d858539`、`4f35a9bb`）；候选项单行截断。
- **`ui/Dialog` 的 Esc 消费登记**：自管 Esc 的控件经 `lib/escape-consumers.ts` 登记根元素，Dialog 在 `onClose` 前先问登记表——未登记时行为不变（`ff3d2d09`）。
- **智能体配置 · 技能页签按分类分组**（`6a621f36`）：组序 系统预置 → 其余按名称 → 未分类，组头三态勾选框一键勾 / 取消整组（一次性批量勾选，提交载荷仍是 slug 数组），说明条「分类：X · 来源：Y」、图标用技能类型图标（`8a733a64`）；MCP 页签仍按来源分组。
- **团队附加能力 · 技能页签**按分类分组、组头逐条写穿整组勾选，候选不含插件技能（`d7e2c438`）。
- **新建 SKILL.md 弹窗改两栏**（`3d3b20bf`）：宽 1000，左表单（名称 / 分类（可选）/ 描述 / 正文）右实时预览（渲染 / 源码）；预览 = 将要写入的 SKILL.md，分类不进文件。zip 与 Git 导入弹窗支持可选分类（Git 默认取仓库名）（`2e82ae4b`）。
- **验收反馈修订（2026-12-05，分支 `fix/skill-ui-feedback`；设计附录 F）**：技能详情段序改为 分类 → 描述 → 来源 → 内容 → 文件 → README → 元数据 → 安装目录，技能项的状态段改名「来源」且不显示类型文字（MCP / 插件 / 智能体详情不变），内容框上限 168px → 窗口高度的 60%（`max-h-[60vh]`；`1bae4acd`、评审修复 `cc846df9`）；分类字段提示改短为「选已有分类，或输入新分类」并给 `SkillCategoryField` 增 `hideHint`（zip / Git / 新建三个弹窗只留占位提示一句，详情面板不设），zip 弹窗删去「YAML frontmatter」「`__MACOSX`」两句、zip 结构句折行按获批预览重排，两个导入弹窗的说明行改为「包内技能都归入这个分类，已安装且未变化的不重装」（`8094ab1b`、`e976763a`、`cc846df9`）；四个弹窗（上传自定义 Skill / 导入 Agent YAML / 导入 DXT·MCPB 包 / 安装插件 zip）的「选择文件...」由纯文字改为描边按钮 + 文件夹图标（`22688bcc`）。

### 智能体工具
- **`create_skill` 增可选 `category`**（`f379736d`）：留空 = 不改动该 slug 此前的分类（从没归类过为「未分类」；删后同名重建留空即沿用旧分类），`null` 视同留空；返回值带生效分类 `category`；内置技能册 `create-skill` 的分类口径同步——传了分类名就归入该分类（新名字即新分类，不再只认已有分类；`9e23ab39` 首修，`6a0dc457` 把留空的口径收准），工具描述与技能册并补「问清归属：这个技能属于哪个分类」（`6a0dc457`）。
- **`resource_list` 的 skills 条目带 `category`**（`f379736d`）：`source` 与分类键经 `resource/library.ts` 的 `installedSkillLibrarySource` 与资源库同源——hub 已装技能的 `source` 由 `marketplace` 更正为 `hub`，分类不再恒「未分类」（`6a0dc457`）。

### 已知限制（详见设计 §10 与附录 E）
- 分类是本机标签：不随技能文件导出、不随 hub 发布、不进工作空间快照；与「发布到 hub」的固定分类词表不互通；没有重命名 / 合并界面（大小写不同即不同分类）。
- 重新导入（zip / Git）带分类会覆盖这批技能此前单独设过的分类；zip 的同 hash 跳过按整包字节算，重新打包的同一内容会覆盖安装；导入结果不区分「跳过安装」，成功消息仍写「已安装 N 个」。
- 整组勾选是一次性的：分类里以后新增的技能不会自动进入已配置的智能体；插件技能不能挂到团队，团队附加能力的技能页签不列插件技能。
- 缺省分类不是「未分类」的技能，详情面板的清除叉号是空操作；候选下拉没有最大高度、不是 portal；禁用态的分类输入框没有视觉降级；窗口失活保留草稿与真实输入法组字两项待人工真机复核（CDP 验收模拟不出）。

## [未发布] — MCP OAuth 预注册客户端与发现修正（主进程）

依据 spec `docs/specs/2026-11-30-mcp-oauth-static-client-discovery-design.md`（取舍一句话：**「预注册 → 复用 → 动态，发现以 401 头为准」**——对齐 opencode 的注册策略，让不做动态注册的内网授权服务器〔如 DAP-E，带 context 路径 + 元数据位置非标准〕只填一个管理员给的 Client ID 就能走完授权码 + PKCE；发现优先读 401 `WWW-Authenticate` 的 `resource_metadata`，不再按完整端点地址瞎猜）与 `docs/specs/2026-11-10-oauth-module-design.md`（公共 OAuth 模块设计——本批落实其 §7.2 规定但实现漏接的「401 头优先」，并把其 §18 风险表「手工 client_id 一等路径」接到 MCP 主流程）。主进程能力已合入 main（实现提交 `785064b0` … `5fb18586`，计划回写 `16eb7b51`）；插件重同步首修 `fdc6706e` / `f7ae2b49` 一并记账；后续小修复批次分支 `fix/oauth-followups-batch`（实现提交 `89c4d6ca` … `abc3446d`）的账也记在本条目。

### 能力
- **每个 MCP 一块 OAuth 设置**：`mcp_definitions.oauth_client_json`（迁移 091；Client ID / Scope / 回调地址覆盖 / 授权服务器元数据地址，非密四项整体替换、NULL 按全空处理）+ Client Secret 只进密钥环（`oauth.mcp.<mcpName>.client_secret`）；两个 IPC 通道 `oauth:getMcpClientConfig` / `oauth:setMcpClientConfig`（secret 三态：缺省保留 / null 清除 / 字符串写入，读通道只给 `hasClientSecret`、secret 永不出主进程）。
- **注册策略三级**：填了 Client ID → 预注册（有 Secret 走 `client_secret_post`）；否则复用同 issuer + resource、服务端已登记回调地址的历史客户端；都没有才 RFC 7591 动态注册。默认回调地址 `http://127.0.0.1:48484/callback`（`DEFAULT_MCP_CALLBACK_PORT`，避开 opencode 的 19876）；预注册端口被占不换端口、报可执行指引（区分「本应用另一个授权正在进行」与「被其他程序占用」），复用端口被占静默落动态注册。另一条指引——元数据无注册端点且未填 Client ID 的「不支持自动注册」文案——经 `effectiveCallbackUri` 给出授权将真正使用的回调地址（覆盖可解析用归一覆盖值，否则默认地址）。
- **失败推送与提示表**：浏览器回调链失败（带 `error=` 回跳 / 等待超时 / 换令牌被拒）经 `setAuthorizationFailureListener` 推送等待框（`oauth:authorizationChanged { status: 'failed' }`，事件形状不变、多带 `detail`），不再静默「等待授权」；回跳错误码按表给可执行提示（`access_denied` / `invalid_client` / `unauthorized_client` / `invalid_scope` / `invalid_request` 五码全表）；复用的客户端失效（回跳 `invalid_client` / `unauthorized_client`）自动作废旧连接的已登记地址、提示再点一次授权，作废写入失败不阻断文案与推送。
- **删除 MCP 清 Secret**：删 `mcp_definitions` 行统一走 `deleteMcpDefinitionRow`，行删除后经删除钩子（`setMcpDefinitionDeleteHook`，oauth 侧注入避免反向依赖）清理密钥环里的 `client_secret`，不留孤儿密文。

### 修正
- **401 头优先与基路径候选**：`resolveMcpAuthorization`（`oauth/mcp-discovery.ts`）先向 MCP 端点发一次不带令牌的 `initialize` 探测读 401 头；候选顺序 = 401 头给的地址 → 完整路径插入式 → 根 → 基路径插入式 → 基路径追加式 → 完整路径追加式（基路径两种形态为 DAP-E 形态新增；完整路径追加式为既有候选保留）；用户填了授权服务器元数据地址则直连跳过探测。`720de5ac` 等。
- **scope 四级**：设置 → 401 头 `scope` → 资源元数据 `scopes_supported` → 授权服务器元数据 `scopes_supported`，四级都取不到才省略 `scope` 参数（第四级是相对规范「省略」的刻意保留——维持今天能连上的服务器的行为）。
- **`resource` 进令牌请求**：授权码交换与刷新请求带 `resource`（取资源元数据声明，否则规范化端点地址）；存量手工连接的刷新从此也带上——对手工分支的唯一行为变化（`0ecba36d`）。
- **`discoverForResource` 等价重构后删除**：发现层候选循环先抽成 `fetchResourceMetadata`（`c5e5e386`），MCP 分支改走 `resolveMcpAuthorization` 后 `discoverForResource` 生产零调用方，连同 `fetchResourceMetadata` 的 `accept` 参数一并删除（`4adcda45`）。
- **密钥环失败回滚**：保存设置先写库后写密钥环，写 / 删密钥环失败把库值回滚到保存前并如实报错（`keychain_unavailable`）；保留现值场景的密钥环预读失败发生在写库之前，库未动直接拒绝（`2e5a2dbe` / `6a968333`）。
- **换令牌阶段的提示**：`token_exchange_failed` 也前置可执行提示，但只认 `tokenStageHint` 的客户端（`invalid_client` / `unauthorized_client`）与范围（`invalid_scope`）三类码——换令牌阶段的 `access_denied` / `invalid_request` 与授权页无关，不套回跳阶段的五码全表，保留服务端原文（`5fb18586`，收窄 `69a2b02b`）。
- **资源地址去查询串**：发现轨迹里的资源地址、直连模式元数据地址在轨迹与失败标题里剥掉查询串——用户地址可能带 `?token=…`，令牌不进失败消息与 `main.log`；实际请求仍用原地址，DAP-E 两种部署形态各有回归锁（`e5c9793f` / `eb1587f4`）。
- **插件重同步保留用户状态〔同一个插件〕**：`registerMcpDefinition` 的 `INSERT OR REPLACE` 整行覆盖对 `oauth_client_json` 恒写回原值；绑定两列（`oauth_connection_id` / `oauth_env_var`）与启停（`enabled`）仅在「同一个插件」（本次与旧行 `source` 同为 plugin 且 `plugin_id` 相同，`keepUserState` 三合取）时写回原值——保存插件配置 / 重载 / 更新插件后的重新同步不再冲掉（`fdc6706e` 首修，`721e417a` 收窄为同一个插件）。
- **清空 Client ID 不复用预注册客户端**：`oauth_connections.client_origin`（迁移 093）记录客户端来源——`'preregistered'` / `'dynamic'` / `NULL`（manual/preset 来源与升级前存量行，均视为自动获得）；复用级排除 `'preregistered'`，清空 Client ID = 回到动态注册，不再被之前预注册得到的客户端捞回（`5eff6648`）。
- **事件缓冲区不向外抛**：`MessageEventBuffer.flush()` 的两处外部边界（算 seq 的 DB 读取、落盘后的 `onFlush` 回调）各自兜底留痕——`flush()` 跑在 setTimeout 计时器回调里，此前任何抛出都是主进程未捕获异常；落库失败保留 pending 待重试；同步调用方按 `flush()` 返回值判定是否落盘，失败时消息留在 streaming 由 sweep 收口（终审修订）；测试关库前先 `destroy()` 缓冲区（`89c4d6ca`）。
- **工程清理（零行为变化）**：renderer 9 个既有 `react-hooks` lint warning 清零（依赖数组与 memo 输入修正，`af6df09b`——上一条目记录的 9 warning 由此归零）；renderer 测试桩 `window.api` 的命名空间成员改为不可写、11 处经 `globalThis.window` 整体替换的安装方式迁到 `window.api = …`（`8e8bbd4d` / `abc3446d`，ResumeNotice 空转教训的堵漏）。

### 界面（P3，2026-12-02）

依据 `docs/plans/2026-12-02-mcp-oauth-ui.md`（设计 §8.10；2026-12-02 用户在静态预览后裁定「选择器驱动」，取代初稿的「401 主路径」）；实现提交 `3875f545`（设计稿修订）… `4153c42a`（P2 修复）。

- **新建 / 编辑远程 MCP 表单的「认证方式：无 / OAuth」选择器**（`RegisterMcpDialog`）：选 OAuth 时预注册设置作为表单草稿随表单**一次保存**，注册 → 启动 → 遇 401 **自动打开浏览器授权**；没选（无）时 401 只自动把认证方式切到 OAuth，**不自动授权**，由用户补设置后手动发起。
- **编辑面认证区块的「高级：OAuth 设置」折叠**（`McpOAuthSettings`，默认收起、独立「保存设置」）：`Client Secret` 三态——已设置·输入以更换 / 「清除」 / 「撤销清除」。
- **错误呈现收敛**：三处错误区统一 `OAuthErrorBlock`（首行强调 + 轨迹小字块，默认露 4 行，超出「展开全部（N 步）」）；等待框新增 `onFailure` 把失败回送宿主；新增只读 IPC `oauth:getMcpOAuthDefaults`（默认回调地址，主进程单一来源）；两条错误文案去掉「高级：OAuth 设置」界面名（新建面没有这个名字）；`OAuthFailure: ` 类名前缀在渲染端剥除；401 横幅按钮不再折行。

### 已知限制
- **CIMD（Client ID Metadata Documents）不做**：需要在公网托管元数据文档，内网授权服务器取不到；注册链留了插入位（预注册与动态注册之间）。
- **授权服务器发现遇 issuer 不一致直接抛** `discovery_failed`（RFC 8414 §3.3 一致性校验，fail-closed 不降级；仅尾斜杠容差）。
- **非插件来源的覆盖安装仍清空 OAuth 绑定**：只有「同一个插件」的覆盖保留绑定两列与启停；不同插件同名覆盖不继承前任状态，市场更新 / agent 创建等非插件覆盖安装维持现状（绑定回 NULL、启停回默认）。
- **界面已落地（2026-12-02，P3）**：新建表单选择器 + 编辑面折叠 + 三处 `OAuthErrorBlock` 已随本批交付（见上方「界面（P3，2026-12-02）」），仅剩内网 DAP-E 验收（§14 A2–A4）。

## [未发布] — 模型用途类别（kind）能力位与远端拉取自动标注

依据 spec `docs/specs/2026-12-01-model-kind-capability-design.md`（取舍一句话：**「远端标注尽力而为，静态目录兜底，用户覆盖终审」**——三层来源拼出模型用途真值，消费面按用途过滤，杜绝把 chat 模型挂上向量/重排位），实施计划 `docs/plans/2026-12-01-model-kind.md`（12 任务全部实施；实现提交 `ed97ea6f` … `9a6d8d94`，本条目随后补终审 fix 波与研发账本）。**问题起点**（2026-12-01）：设置 → 默认模型的向量 / 重排卡默认挂着 glm5.3-flash（一个 chat 模型），因客户端默认填充只取「首供应商首启用模型」、完全不看能力；系统此前也没有「用途类别」概念（只有 vision / reasoning 两个能力位）。

### 数据层：migration 092 + 三层 resolve 链（设计 §5）
- **`provider_models.kind` 列**（migration 092，三态照抄 vision 045/046）：`'chat' | 'embedding' | 'rerank'` = 显式值（用户覆盖与远端标注不区分来源），`NULL` = 未决定走 resolve；存量行保持 NULL（N4：不回填固化，预设表随发版管理）。`resolveModelKind` 单点放 `provider-crud.ts`（读侧消费方所在，避免与 spawn-helpers 成环）：**列 → 预设表 `PresetModel.kind` → 名字正则 `lookupKindByName`（embed / `^bge-` / e5；rerank）→ 缺省 `chat`**；纯内核 `resolveKindFromContext` 导出供层序测试。
- **DTO 富化**（两端 `ProviderModel` 同步）：新增 `kind`（resolve 生效值）/ `kindOverride`（用户列 raw，覆盖控件初值）/ `effectiveVision`（视觉 resolve 生效值——顺带修「预设 `vision: true` 种子行读 raw 列误判 false」的语义坑）；`vision` 字段保留用户列语义。renderer `PresetModel` 补 `vision?: boolean`（既有两端漂移收口）。预设表补可查证的 embedding / rerank 条目（智谱 `embedding-3`、OpenAI `text-embedding-3-*`、通义 `text-embedding-v3/v4`、`gte-rerank` 等，零猜测行）。

### 拉取层与 IPC 契约（设计 §6）
- **`fetchModelIdsFromEndpoint` → `RemoteModelHint[]`**（`{ id, kind, vision }`）：OpenRouter `architecture.output_modalities / input_modalities` 尽力解析；无 modality 字段的直连商靠名字正则兜底（与 resolve 链共用）；识别不了给 `null`（不猜），坏形状条目只取 id。`fetchRemoteModels` / `probeModels` 同步升级（probe 只下发 `{ id, kind }`）。
- **IPC 增量契约**（主进程 + preload + renderer 类型同 commit）：`provider.fetchModels` 返回 hints；`addModel(pid, id, hint?)` 可选第三参（漏改能编译通过但静默丢标注——三处 fetch→addModel 循环各一条 hint 断言作回归锁）；新增 `provider.setModelKind(pid, id, kind | null)`（与 `setModelVision` 同构，null 清除覆盖）；`listModels` 增三字段（旧消费方不读不受影响）。落库仍由 renderer 驱动、`INSERT OR IGNORE` 幂等——**已存在行永不被拉取覆盖**（A3 红线）。

### 消费面（设计 §7）
- **默认模型四卡**：候选按用途硬过滤（会话 = chat；多模态 = chat ∧ effectiveVision；向量 = embedding；重排 = rerank），下拉下方「已按用途隐藏 N 个不适用模型」；未配置字段**跨全部供应商**按 kind 派生默认、无候选留空（不再回落 chat）；已保存值不合时 → 选项纯净（该值不作为 option 出现）+ 卡内警示行 + 保存禁用，原值保留至用户主动保存/清除（MK-R5）；删除「2.1 知识库启用」futureBadge，向量/重排卡补「当前版本暂无功能消费，配置先行」说明。
- **agent 表单选择器 / 引导页**：`ProviderModelPicker` 与 `ProviderStep` 下拉排除 embedding / rerank（`lib/model-kind.ts` 共用判定，null 按 chat）；ProviderStep 三个 auto-pick 站点（merged[0] / r.models[0] / enabled[0]）同步跳过非 chat，全非 chat → 无候选 + 不可继续；custom 拉取回来的全是非对话模型时回手输态 + 一行说明（终审 Minor #10）。
- **模型服务列表**：行内用途徽标**三选一恒显（chat 也显「会话」，MK-R9）** + 视觉徽标仅 chat ∧ effectiveVision；三态覆盖下拉（自动/向量/重排/会话，乐观更新 + 失败回滚）；非会话行视觉开关禁用（MK-R6，视觉覆盖列为真时 title 说明「设置不生效」）。
- **「检查连接」只用会话模型**（终审 #1）：`testConnection` 打 `POST /chat/completions`，候选从「首个启用模型」改为「首个启用 `kind=chat`」；该供应商无启用 chat 模型 → 按钮禁用 + 说明行（原逻辑在自建端点向量模型排前时必 400、供应商永远「未验证」）。
- **会话内建号 `list_models`**：透传 `kind`、不做服务端硬过滤（工具同时服务「建号选模型」与「问有哪些模型」），工具描述引导「为 agent 选对话模型时只应选 kind=chat 的行」，`contextWindow / vision` 描述同步 effective 口径。

### 测试与验证
- 新增回归锁覆盖：migration 092、resolve 四层链（列压预设 / 预设压正则 / 正则 / 缺省）、fetch 标注（modalities / 名字兜底 / 坏形状容忍）、A3 幂等不覆盖、`setModelKind` 三态、`listProviderModels` 富化、三处 fetch→addModel hint 透传、四卡过滤与跨供应商默认填充 / 警示态、ProviderModelPicker 与 ProviderStep 排除与 auto-pick、ProviderModelList 徽标与覆盖控件、`effectiveVision` ↔ spawn 侧 `resolveVisionCapability` 三态 parity（防逐份实现漂移，终审 Minor #11）。
- **全量验证**：根 typecheck 双 workspace 通过；`npx pnpm@9.0.0 test` 全绿——electron **698 文件 passed | 4 skipped（702）/ 7439 用例 passed | 12 skipped（7451）**、renderer **278 文件 / 4057 用例**；lint electron 0 error，renderer 0 error / 9 warning（均为既有 `react-hooks/exhaustive-deps` 类告警，本特性零新增）；全量前后真实库 `~/.momo-studio/state.db-wal` mtime 未变、无孤儿 vitest worker。

### 已知限制（详见设计附录 A MK-R8）
- 名字正则误判：带 embed 字样的 chat 模型会被判 embedding（用户可一键覆盖）；`^bge-` 锚不识别 org 前缀名（`BAAI/bge-m3` 落 chat）。
- 存量供应商不自动获得新预设条目（照 vision 先例）：靠手动添加模型或远端拉取；直连商无 `/models` 端点时拉取失败是现状。
- 会话内建号选错非 chat 为尽力防范（kind 透传 + 提示词引导，执行体不校验——kind 不进运行时，N2/N3）。
- rerank 的 `contextWindow` 载模型总窗（每文档上限只在预设条目注释），知识库立项时再核对。

## [未发布] — 内置山海小队预置协作团队

依据 spec `docs/specs/2026-11-30-builtin-shanhai-team-design.md`（放弃 dev-team 插件的「窄职能流水线」——一个功能拆成 6–7 条派发链、每条链是独立完整 LLM 会话再加 2 册技能纪律，**链数 × 链长双放大**导致 token 失控——改为系统预置一支 4 人通用协作团队「山海小队」：墨墨带队，驺吾（快档）/ 应龙（强档）/ 开明（复核）三名 builtin 成员；**不新增任何工具、不改派发 / 回执 / 周期机制**，全部复用现行机制；只借 [oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent) 的结构思想——主 agent 唯一编排者、差异轴是任务难度不是工种、可拆的活并行扇出 / 粘在一起的硬活整体委派、复核者默认放行——不搬阵容），实施计划 `docs/plans/2026-12-01-builtin-shanhai-team.md`（Task 1–6、8–10 实施；Task 7 新装引导模板入口按用户裁定撤出本分支）。**本条目记分支 `feat/builtin-shanhai-team` 的全部产出**（自 `16eb7b51` 起；代码与用例的首末提交 `e1fb1228` … `3a95bd2b`）。**用户裁定**（2026-12-01，实施期）：① 预置就位机制由「TeamsPanel 一键按钮 + PresetTeamDialog」改为「**启动自动预置**」——不加任何创建入口，团队以预置方式自动就位，renderer 团队面零改动；编排层按 `TeamRoster` 阵容数据化泛化（为「插件递送预置团队」铺路，留后续独立 spec）；② 预置成员按**平台标准在线语义**加入（与用户自建团队成员同待遇），弃用「不预启动 runtime」设想；③ 新装首会话时机缺口选 B——`onboarding:applyPlan` 落库后对**该工作空间**补跑一次幂等预置，且**应答前 await**（消灭 renderer 应答后立即 `listTeams` 的竞态）；④ Task 7 引导模板入口撤出本分支（入口引导后续有重构任务，模板入口与团队行随重构实现），`OnboardingPlan.teamName / teamIcon` 双字段能力保留。**与既有文档的关系**：`docs/specs/2026-11-09-dev-team-plugin-design.md` 标 superseded（本设计取代）；不改变 11-26 自主主 agent 设计与 11-29 派发链设计的任何语义。

### 预置资源：三名 builtin 成员 + 墨墨 2.5.0（设计 §3–§6）
- **三份 builtin YAML**（e1fb1228）：`electron/resources/agents/{zouwu,yinglong,kaiming}.yaml`（版本 1.0.0）——驺吾「骑上就跑，日行千里」管机械 / 批量 / 模板化小活（同类攒批、小步快跑）；应龙「开山导河，一次拿下」管逻辑重 / 跨模块 / 研究型硬活（给目标与验收标准、不给步骤）；开明「只证不修」是复核者（默认放行，只有能引用一条未满足的验收标准才驳回）。**description 即委派元数据**——派发路由精度长在 description 上，名字只负责记忆点。三成员 `defaultTools` **完全一致**（34 件通用能力工具，设计 §4 逐件清单：读 / 写 / 补丁与终端 / 进程 / 网络 / 规划 / 浏览器 12 件 / office 读 / 记忆），**零机制工具名**（`MECHANISM_TOOL_NAMES` 由 P2 起按运行时角色注入，不进 `defaultTools`），`defaultSkills` / `defaultMcps` 为空（沿「内置资源极简化」路线，纪律内联进 systemPrompt——dev-team 每链 2 册的固定开销是明确教训）。`resources/marketplace/catalog.json` 增三项 agent 内联项。新资源经 builtin 通道**原生流入**全部消费面（资源库预置区 / 启用预览 / 加成员候选 / @ 提及 / 快会话选择器 / 协作会话建队 / 派发装配）——零代码改动、只加文件；slug 与现有 builtin / 插件零冲突（`plugin-dedup` 运行时再守卫）
- **墨墨带队纪律**（d51f9e07）：`general-assistant.yaml` 版本 2.4.0 → 2.5.0，systemPrompt 在「工作流」与「纪律」之间增「带队协作（协作会话中你是队长时）」段四条——简单请求直答不派发（简单问答的 token 与单 agent 会话无差异）；批量机械小活派驺吾、硬骨头整体派应龙、相互独立的活可并行派多名队员；重要交付在成员交回后交开明复核再收口（日常小事不必复核）；不轻信成员汇报、全部落定后统一向用户汇报。版本递增使 `syncBuiltinPresetVersions` 启动时自动再同步存量行（用户模型三字段 + thinkingJson + deniedTools 取 DB 行现值保留——既有语义、零额外工作）；既有「被派发时（团队成员）」段原样保留（墨墨也值得被别的队派发）

### 预置就位：启动自动预置 + 编排层阵容数据化（设计 §7.2）
- **编排层 `assemblePresetTeam(workspaceId, roster, bindings)`**（e9c291f1 + 泛化 e7d1f3c9）：`electron/src/main/agent/preset-team.ts`——纯 DB 编排、不启动 runtime；阵容以 `TeamRoster`（name / iconEmoji / memberSlugs / leaderSlug）数据传入，山海小队只是 `SHANHAI_ROSTER` 这一份（团队名是幂等匹配键，「同名即已存在」，阵容一经发布不应改名）。**「幂等不覆盖」由本层负责、`preset.ts` 冻结不动**（评审裁定 2026-11-30）：`enablePresetDef` 的 UPDATE 路径总是用入参覆盖既有模型绑定——这是既有「重新启用 = 换绑」语义，资源库预启用换绑流程依赖它，不能改；本层因此按成员状态分派——def 未启用 → `enablePresetWithJoin`（绑定取入参）；def 已启用、成员不在 ws → 仅 `addMember`（绑定保持既有）；def 已启用、成员已在 ws → 复用零动作。队长适用同一规则（墨墨 def 已启用时只补成员、不覆盖其模型绑定）。同名团队已存在 → 返回该团队 + warning「已存在，未重复创建」+ `created=false`（手工建的同名团队原样返回，成员集不被动）。**校验先于写库**（对齐 `preset.ts`「源头拒绝，不留半启用态」）：阵容形状 + 逐成员状态判定 + 未启用成员的绑定预检（绑定在场 / 供应商存在 / 字段非空）全部通过才开始写——缺一项整批拒绝、零写入；工作空间无默认 agent 时队长成为默认 agent，已有默认 agent 不覆盖
- **启动自动预置 `ensureShanhaiTeamsBootstrapped` / `ensureShanhaiTeamForWorkspace`**（e7d1f3c9 + c05b3a53 + 3a95bd2b）：`electron/src/main/agent/preset-team-bootstrap.ts`。对目标工作空间三步：① 一次性 flag（`kv_store`，键 `shanhaiPreset:<wsId>`）已置 → 跳过（畸形值按未置处理）；② 模型绑定来源回退链：工作空间默认 agent 的绑定 → 全局默认聊天模型（`getGlobalSettings().defaultChatModel`，provider 行须仍在、否则是悬空引用不可用）→ 都没有则本次跳过、**不置 flag**（下次启动重试，不落悬空引用）；③ 调 `assemblePresetTeam`——同名命中或创建成功 → flag 置位，抛错 → 不置位。**一次性语义**：flag 置位后永不再跑——用户删团队 / 改名是他对工作空间的处置，系统不复活、不纠缠；后建工作空间在下次启动经同一步骤就位。**触发面两处**共用单工作空间入口：① 启动序列（DB / 迁移就绪后、`syncBuiltinPresetVersions` 旁，`index.ts` 调用点带 try/catch）对每个工作空间；② `onboarding:applyPlan` 落库成功后对该工作空间补跑、**应答前 await**（新装用户首启时引导未完成、无绑定来源，①跳过；引导把选中的 agent 设为默认后由 ②立即补上，首会话内就位——不用 fire-and-forget：编排层逐成员 await 会让出事件循环，renderer 收到应答后立刻 `listTeams` 会扑空；纯本地 SQLite 几十毫秒、与 applyPlan 同一 DB，边际延迟≈零）。**容错（启动不容死、应答不容错）**：两入口都永不上抛——工作空间读取 / 列表读 / 单个工作空间组装失败都只记 warn、不拖累其余工作空间，`index.ts` 与 applyPlan 处理器各另有外层 try/catch 双保险；`applyPlan` 的应答形状与失败语义一个字不变（ensure 只在 `applyOnboardingPlan` resolve 之后发起，抛错即短路、ensure 零调用）。**成员按平台标准在线语义加入**（裁定②）：不写 `last_running`、不预启动 runtime——与用户自建团队成员同待遇（启动预热 / 常驻上限 4 / 空闲 10 分钟回收走平台既有机制；在线标记是 @ 提及菜单与在线徽标的可见性语义，不是运行时承诺）。**IPC 三侧移除**：原 Task 4 的 `agent:enablePresetTeam`（主进程 handler + preload + renderer 类型）随机制修订删除（无调用方的表面是死路），编排层与幂等语义保留；仓内只留一条「退役通道锁」断言它不再注册
- **dev-team 插件处置**（ed5bccd7，设计 §7.3）：`docs/specs/2026-11-09-dev-team-plugin-design.md` 状态改 superseded；momo-plugin 仓删 `plugins/dev-team/`（8 YAML + 9 SKILL.md）与 `tests/devteam/`、打包脚本去掉 dev-team 段（momo-plugin main `8275585`，Task 8）。已装用户停用 / 卸载插件即消失（`agent_definitions` 的插件行 CASCADE），宿主零迁移、零数据善后

### OnboardingPlan 的 teamName / teamIcon（设计 §7.1——能力保留、消费方推迟）
- **双字段向后兼容透传**（a71251c9）：`OnboardingPlan` 增可选 `teamName?: string` / `teamIcon?: string`（electron `plan-types.ts` 与 renderer `types.d.ts` 双侧同形）；`isOnboardingPlan` 守卫——`undefined` 放行、存在则必须是 string（`null` 不是「未提供」，一律拒绝，保类型谓词可靠）；`sanitizePlan` **重建对象、显式透传**（不带上就静默丢弃——评审点名），空白串视为未提供、剔除并出 warning（空白团队名若透传到 `createTeam`，会在 agents 已全部落库之后才抛「团队名称不能为空」，整包重试永远卡死）；`applyOnboardingPlan` 建团取 `plan.teamName ?? \`${workspace.name}团队\`` 与 `plan.teamIcon ?? '🚀'`——无这两字段的旧 plan / LLM plan 走既有缺省语义。**消费方推迟**（裁定④）：引导模板入口（「用推荐阵容（山海小队）」）与方案预览团队行撤出本分支，随入口引导重构实现；移交情报写在设计 §7.1——`PlanPreviewStep.tsx:69` 的 apply 会把 plan 重建为 `{ agents, defaultAgentIndex }` 再发 IPC（两字段在 renderer 侧被丢弃），且 `applyOnboardingPlan` 的幂等复用按**成员集**而非按名判（字段丢失的 apply 一旦成功过一次，队名永久定格缺省值），重构时须修或绕开

### 测试
- 新增回归锁（5 文件 / 69 用例）：`electron/tests/agent/builtin-shanhai.test.ts`（9：三 YAML 过真 parser、34 件与设计 §4 逐件全等、三成员互为全等、零 `MECHANISM_TOOL_NAMES`、skills / mcps 为空；catalog 内联项 ↔ YAML 目录 slug 对应锁——既有测试只锁了 skills、agent 项无锁；2.5.0 带队段逐字锁 + 存量行升级保配置）；`electron/tests/agent/preset-team.test.ts`（16：编排幂等按状态表全覆盖 + 同名幂等 / 外来同名不动 + 源头拒绝零写入 + 阵容数据化形状校验 11a / 11b / 12a–12d）；`electron/tests/agent/preset-team-bootstrap.test.ts`（23：一次性 flag、绑定回退链 8a–8c、同名命中、失败不置位、多工作空间容错、运行意图不被改写、引导后补跑四出口 13–16b、结构锁 11a / 11b / 17）；`electron/tests/onboarding/plan-team-name.test.ts`（14：守卫 / sanitize 透传 / apply 建团名与缺省回退 / 整包重试幂等——走真 sanitize → 真 createTeam → 读表行）；`electron/tests/onboarding/ipc-handlers.test.ts`（7：applyPlan 后置预置——ensure 调用契约、失败不影响应答、零 unhandled rejection、应答前 await、竞态回归锁「应答 resolve 的那一刻 listTeams 已能查到山海小队」，先红后绿）。既有测试随涟漪改写（净零新增用例，只改名 / 改版本钉、未弱断言）：三处版本钉 2.5.0（`builtin.test.ts` / `builtin-resync.test.ts` / `builtin-yaml-tier1.test.ts`）、`electron/tests/agent/ipc-handlers.test.ts` 的注册通道清单、`electron/tests/resource/ipc-handlers.test.ts` 的 catalog 项数、`migration-090-momo-remove-acceptance-tools.test.ts`
- **全量验证**（HEAD `ac9538fa`，alpha 号递增前）：根 typecheck 双 workspace 通过；electron 全量 **697 文件 passed | 4 skipped（701）/ 7390 用例 passed | 12 skipped（7402）**、renderer **277 文件 / 4021 用例全绿**（`npx pnpm@9.0.0 test`，electron 经 `electron/scripts/test.mjs` 跑在 Electron 二进制 node 模式，HOME / TMPDIR 指向一次性目录）；与台账最近记录逐数一致（electron 697 / 7390，分支净增 5 文件 / 69 用例；renderer 零新增）；4 文件 / 12 用例 skipped 均为环境条件跳过（bwrap 沙箱不可用 / DeepSeek API key 门控 / 两条需 `dist` 产物的真实 fork 用例——`electron/tests` 里全部 skip 点都是平台 / 工具产物 / API key 三类条件，无一在本分支触碰的文件里）；两套日志零处真实用户数据路径，`~/.momo-studio/state.db-wal` 修改时间前后一致；vitest 孤儿进程 0。`npx pnpm@9.0.0 lint`：electron 0，renderer 0 error / 9 warning（均为既有 `react-hooks/exhaustive-deps` 类告警，无一在本分支触碰的文件里）；electron 的 lint 只扫 `src/`，分支新增 / 修改的 11 个测试文件手工 eslint **0 error / 0 warning**（鉴别力自检：同一配置对 `electron/tests/**/*.test.ts` 路径下的 `any` 报 error）

### 已知限制与推迟项（详见设计 §11）
- **引导模板入口与方案预览团队行推迟**到入口引导重构：`teamName` / `teamIcon` 能力已就位，当前无生产消费方（`plan-generator.ts` 零引用——LLM 路线不产这两字段）。**连带后果（Task 7 撤出后发现，已补入设计 §11——裁定接受为已知限制：多团队是设计能力非错误态，压制方案自动建队会删既有 v25 行为，叠加语义与「预设全员可得」自洽，组合问题随 §7.1 移交入口引导重构）**：引导方案 ≥2 成员时 `applyOnboardingPlan` 照旧自动建团 `${ws名}团队` / 🚀，与触发面② 预置的「山海小队」**不同名**——不命中同名、另建一支「山海小队」并置 flag，新装工作空间**两支团队并存**（引导选的成员在第一支、山海四人在第二支；方案只有 1 个成员时不建引导团队，只有山海小队一支——用例 1b 锁的是这一形态）。原设计靠模板 plan 携带 `teamName: '山海小队'` 让两条路径同名合并（§7.1），随模板推迟一并悬空
- 团队名「山海小队」在建团幂等判定里是**字符串匹配**，且预置 flag 一次性：用户删团队 / 改名后 bootstrap 不复活、不再建（改名视为放弃预置语义）；不做「预置团队标记」列
- 单供应商用户：三成员绑同一模型，差异退化为提示词姿态（可接受的降级，不是缺陷）；驺吾的「便宜快模型」建议留在 description 与 manifest 建议位，换绑走既有流程
- 后建工作空间在下次启动就位（触发面②只覆盖引导落库的那一个工作空间）
- 生成式视频不在预置能力面内：媒体产出现成能力 = 素材抓取（浏览器 / webfetch）+ ffmpeg 剪辑合成（经 bash，依赖用户系统装有 ffmpeg）；生成式视频引导用户挂视频类 MCP（正交）
- 派发路由质量依赖 description 与墨墨带队纪律的提示词质量——验收第 3 条实测，不达预期先改 prompt 不改机制；驺吾认读门槛偏高（用户已确认接受，description / icon 兜底）

## [未发布] — 派发链摘出任务看板 P3：看板摘除

依据 spec `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.5（同一设计的第三期、收官）：看板不显示派发链，会话界面照常读得到。叠在 P2 分支之上，可独立合入（合并顺序 P1 → P2 → P3）。实施期修订见设计附录 F。

### 数据源：两查合并（设计 §5.5「数据源」）
- **`task.store.load` 并行两查后合并**（a321870f）：看板查询恒带非派发来源（`origin: boardOrigins()`——不带键 = 不过滤 = 把派发链查回来）、派发链查询单列（`origin: ['dispatch']`），两个窗口各 500 互不挤占（今天派发行已多于用户行，共用窗口会把用户较早的任务挤出看板）；合并进同一个 `tasks` 数组，会话消费方零改动。`resolveBoardOrigin`：入参先剔 `'dispatch'`、去重，为空或等于全集 → 取全集顺序（`TaskOriginFilter.toggle` 是追加，调用方给的顺序不固定）。主进程 `task:list` 的 IPC 契约不变。
- **看板派生选择器 `selectBoardTasks`**：按 `tasks` 的引用做模块级缓存（zustand 的 `create` 不传 equalityFn，不缓存则每次 store 变更所有看板组件都重渲）。

### 看板读取面与不经 store 的查询（设计 §5.5「看板读取面」「看板自己的查询」）
- **看板组件只读非派发任务**（88056f85）：`TaskBoardView` / `GroupManageList` / `useGroupActions` 由 `s.tasks` 改读 `selectBoardTasks`；并发计数不再需要排除派发行。
- **五处不经 store 的查询补来源过滤**：归档分组视图、归档面板（打开与恢复整组后的重拉）、侧栏归档计数、`MiddlePanel`「指定会话」的关联任务（后两处设计 §5.5 未列——侧栏归档计数是独立查询；关联任务查询按执行会话取最旧一行，而派发链的执行会话就是队长的会话）。

### 来源筛选、`#` 菜单、卡片与详情（设计 §5.5「来源筛选」「卡片与详情」）
- **来源筛选去掉「编排任务」**（180588e7）：`TASK_ORIGINS = ['user', 'peer_draft'] as const`；旧持久化偏好里的 `'dispatch'` 读时剔除（只剩 `'dispatch'` 的回落全部）。
- **`#` 提及菜单排除派发链**：并发闸门排队的链是 `assigned` 态，不滤会进「选择要引用的任务」，选成 pill 后还会被冲突检测当候选（附录 F 的 P3-R1）。
- **`BoardCard` 与 `TaskDetailPanel` 的派发分支删除**（「编排」徽标、右键只读、顶置项按来源隐藏、详情只读态）：派发行不上板、归档视图与关联任务查询也都滤掉它，到不了详情面板；主进程写守卫 `assertNotDispatchRow` 保留作纵深防御。

### 已知限制（三期实施后，详见设计 §10）
hub 远程视图仍列派发链（跨节点面）；会话列表「执行中」按会话里有无在跑任务计；看板 `refreshTasks` 不带来源筛选；agent 工具 `list_tasks` 仍列出派发链；手输 `#T` id 不受菜单过滤限制。

## [未发布] — 派发链摘出任务看板 P2：协作机制按角色注入

依据 spec `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md` §5.3 / §5.4（P1 的后续一期）：派发、追问、交回结果、提问、报告失败这五件事是**协作机制**，不是用户勾选的「能力」——由平台在每一轮按 agent 当时的角色决定能不能用；`accept_task` / `reject_task` 删除（验收只存在于用户任务上，由验收卡承接）。叠在 P1 分支之上，可独立合入（合并顺序 P1 → P2）。实施期修订见设计附录 E。

### 协作机制工具按运行时角色注入（设计 §5.3）
- **角色判定与各角色的工具集**（2dd522ff + a889f96f + 46071586）：`electron/src/main/agent/runtime-roles.ts`——纯函数 `resolveRuntimeRoles`（队长 / 子 agent / 执行者，可叠加）+ 读库探针 `hasActiveBoardTask`。执行者的判据是**执行者级**的：本会话在跑的看板任务指派给本实例，或未指派且本实例是会话队长（设计写的是「这个 runtime 为执行一条看板任务而启动」，实现按任务行与成员表还原同一语义——附录 E 的 P2-R6；初版按会话判，会把同会话的子 agent 与非指派成员也判成执行者）。
- **启动白名单恒含、可见面逐轮按角色**（e241cbf2 + 修复轮 b61538ab / 787f5741 / fc617dda）：机制工具照旧恒进启动白名单（注入即授权）；启动可见面整体剔除，`runChatLoop` 每一轮按角色把本角色的机制工具加进工具列表（与编排工具同一注入点）；角色随工具上下文透传。`deniedTools` 对机制工具的禁用面照旧生效。
- **服务端角色闸**（22da7786）：`task-tools.ts` 的 `assertMechanismToolAllowed` 排在各执行分支首行——模型看不到的工具仍可能被幻觉调用，越权一律人话拒绝、零副作用；`request_human` 对带子 agent 角色的回合一律拒绝（子 agent 不直连用户）；`fail_task` 的失败回执信号只在被 fail 的任务就是本回合任务时置位（附录 D 的 T3-R2 在此落地）。
- **子 agent 回合提示**（0e3c27ee）：系统提示尾部明示「做完即结束回合——最后一条回复就是交回给主 agent 的结果，不需要调用任何提交工具」；`reply_segment` 描述去掉「任务交付请用 submit_task」。

### 工具目录分层、能力面剔除、删除验收工具
- **目录分层**（e497f004）：`ToolCatalogEntry.tier`（capability / mechanism）；`MECHANISM_TOOL_NAMES` 迁到零依赖的叶子模块 `tools/catalog-entry.ts`（唯一真相源，与目录层字段由测试双向锁死）；`tools:getCatalog` 只下发能力工具，编辑器里不出现协作机制工具；`mergeCapabilities` 在读侧剔除机制工具名（存量定义清单里残留的不丢别的工具，也不触发「引用了已下线工具」告警）；勾选列表里「可派发成员」并入「在看板上建任务」一行，底部一行说明。
- **删除 `accept_task` / `reject_task`，迁移 090**（44bfd0bb）：两工具从注册中心整体删除；迁移 090 把内置 Momo 的 `default_tools` 整列替换为 63 项，YAML 版本 2.4.0（启动时按版本再同步内置预置）；074 系七份冻结名单测试的末位哨兵移交 090。

### 配额续跑轮与代问规则
- **派发链配额续跑轮带派发上下文**（de805c06 + b3d547eb + 856f4cf8）：`resumeTask` 为派发行补 `dispatchContext`（队长身份从任务行的 `creatorUserId` 重建）——续跑轮恢复子 agent 的角色与 `fail_task` 通道，账本按真实状态落定；并**关闭裁决通道**（`dispatchContext.adjudicationClosed`）：配额失败当轮的回执已把链在队长侧落定，续跑轮的裁决请求无人受理，受理了会让链静默挂在「等人」。
- **代问的绑卡规则**（570a0540 + 整分支评审修复）：绑卡按**被问的任务**判——只有调用者自己的看板任务、或已停下等决定（`waiting_human` / `paused`）的任务才把问题卡绑上去；别人的在跑任务与在跑的派发链落会话级，答复照常送达主 agent。绑在跑的链会把它「假装挂起」——行转等待而子 agent 并没停，其后的完成回执被「run 等待中」闸吞掉。整分支评审发现初版按「调用者带执行者角色」判，而团队目标看板任务里的队长必然同时是执行者，规则在设计内形态下失效——改为按被问的任务判，执行者的自动绑定也不再落到会话里更新的在跑链上。
- **预加载层 `human:attention` 类型共享**（e73f03b5）：返回类型改为引用 renderer 的 `SessionAttention`，加字段集合的编译期锁（P1 漏删的根因：手写的内联类型要三处同步）。

### 已知限制（P2 实施后，详见设计 §10）
配额续跑的派发链**结果回不到队长**（链已在队长侧落定为失败，续跑轮的终态回执被登记表幂等跳过——只落账、不投递）；续跑轮的断点定位可能命中队长自己的顶层流（读码推断、未实证）；续跑轮不带 `tool_stream_session_id`（未持久化），不会嵌套渲染在原派发气泡下。三者都是 alpha.78 配额续跑链的既有缺口，需另定设计方向。

## [未发布] — 派发链摘出任务看板 P1：生命周期收口（子 agent 交回即完成）

依据 spec `docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`（主 agent 在会话里派发子 agent **不是看板任务**：看板上看不到它、它没有「待验收」这种状态，子 agent 交回结果这条链就结束；同时把「协作机制工具」从「能力工具」里分出去，由平台按运行时角色注入。分三期独立合入：P1 生命周期收口 → P2 协作机制按角色注入 → P3 看板摘除；实施期与设计不一致之处见其附录 D，实施后带着的已知限制见其 §10），实施计划 `docs/plans/2026-11-29-dispatch-chain-off-task-board-p1.md`（八任务：Task 1–7 实现，Task 8 全量回归与文档）。**本条目只记 P1**（分支 `feat/dispatch-chain-off-task-board`，代码与用例的首末提交 `496e74d9` … `14fc7078`）。**用户裁定**：看板上的任务只有三个来源、都是用户的任务；主 agent 派发子 agent 不走任务看板；「验收」只存在于用户的任务上；子 agent 拿不定主意回头问主 agent；协作机制工具由平台按角色注入、不进工具列表；删除 `accept_task` / `reject_task`，`dispatch_followup` 是唯一返工通道。**与既有文档的关系**：取代 11-22 调度线性化设计的 §5.4 与决议⑥ 甲（交付后停在 `submitted` 等队长验收）、11-26 自主主 agent 设计的 D15 / D22 待验收分支与交接行「待验收」行；11-13 任务生命周期设计 §6.9 的「提交即验收通过」恢复为现行（措辞随新设计）——三份旧设计已加取代标注，正文未改。**P2、P3 待实施**：P1 与 P3 之间看板仍会显示派发链的其它状态（执行中 / 已返回），只是不再有「待验收」。

**整分支评审与修复波**（2026-11-29）：整分支评审（`b9f8cbda..35c6a489`，结论「修复后可合并」——Critical 0 / Important 2 / Minor 若干）之后一轮修复波（`9d60c493` / `14fc7078`）。两处行为变更（队长对已交回链的代问不再被吞；完成回执撞未决请求时同事务改绑会话级后落定）在下文「修复的缺陷」与已知限制里标注，设计修订见其附录 D 的 F-R1、F-R2（F-R2 取代 T2-R3），过渡期限制与未修的开放项见其 §10；其余为文档、注释订正与迁移 089 的边界用例。

### 派发链交回即完成（设计 §5.2）
- **落定服务函数 `completeDispatchChain`**（496e74d9 + 79834213 评审修复）：`electron/src/main/task/lifecycle-runs.ts`——任务 / run 状态唯一写者的新成员。前置校验：任务存在、`origin='dispatch'`、未暂停、活动 run 为 `running`（`waiting_human` 是正常等人态，单独给人话文案）、任务行 `in_progress`、无未决非验收请求（**按任务计数**，覆盖只绑 task 不绑 run 的插件 `tool_gate` 行——按 run 计数对它恒为 0，会把带未决请求的链误落定成完成）；然后在**同一个事务**里走完两步：run `running → submitted → accepted`、任务行 `in_progress → submitted → completed`（全部是状态机既有合法边，状态机与它的回归锁不改），写 `deliverable_json`（摘要 = 回执正文前 200 字）与 `submitted_at` / `accepted_at` / `completed_at`；不建任何 `human_requests` 行。**「待验收」对任何观察者不可见**：`task:runChanged` 通道只发最终事件 `accepted`；中间态的任务行迁移经 `transitionTaskStatus` 的新可选项 `{ emitPluginEvents: false }` 静默（默认行为不变，既有调用点零改动），最终步照常发 `taskStatusChanged` / `taskCompleted`——不静默的话，行已是 `completed` 之后插件订阅方仍会收到一条 `submitted`。非法边抛错回滚整个事务，不沿用投影守卫的静默跳过
- **账本投影与工具侧改接**（94396c13 + 5b5876be）：`ledgerSettleDispatch` 的 `outcome === 'completed'` 从 `submitRun` 改调落定函数，落定前先按任务口径预检未决请求，命中则转 `waiting_human`（答复后经既有续跑链续跑——该形态已由修复波 F-R2 改为同事务改绑会话级后落定，见下）；账本行已是 `submitted` 的幂等闸改为不变量违例——记 warn 后零写入。`submitRun` 对派发来源在入口直接转落定函数（D13；P1 过渡期子 agent 仍看得到 `submit_task`）。删除三处只为「待验收」存在的分支：task-end 的「dispatch 行已提交——迟到 task-end 是重复钩子」、`request_human` 代问闸的「已提交待验收的链在落卡前拒绝」（11-26 的 AL-R34）与 `autoTask` 的 `submitted` 特判。用户任务的提交 / 验收 / 打回路径逐字不变
- **周期判定、收尾提醒、交接行与汇总卡收口**（f8169a9c + 99e05f9a + 41d89955 + 90e99987 + 7d731fb7 + ef7f592f）：`cycle-guard` 的未决态去掉 `submitted`——「未表态」只剩在途、等主 agent 裁决、等用户答复三类，派发链停在 `submitted` 按不变量违例处理（warn 留痕、按已表态处理，不楔死周期）；周期闭合不再有「未获验收结论，升级人工」这一判定（11-26 的 D15）；收尾提醒与交接行不再有「已提交待验收」这一支（D22），「【待验收】」交接行停止生产（交接行标记的写入类型收窄为 `waiting_leader` / `waiting_user`，读取路径保留——历史行照常渲染）；汇总卡的完成链由「验收通过」改记「已返回」，随周期闭合仍未落定的兜底由「周期闭合时未获验收结论，升级人工」改为「周期闭合时仍未落定，升级人工」，stat 行由「N 验收 / N 驳回」改为「N 已返回 / N 未完成」。会话列表注意态删掉 `dispatchSubmitted` 与「验收中」徽标——主进程类型、`renderer/src/ipc/types.d.ts`、`electron/src/preload/index.ts` 三处镜像一并删（预加载层是手写返回类型，漏删时 typecheck 不报）；存量 / 违例形态的 dispatch `submitted` 行在注意态里显式跳过、不计入任何标记，但不在 SQL 里整体排除 dispatch（失败的派发链仍带出 `failed`）
- **回执尾部与队长侧文案**（d944a7fd；行为零改动）：完成回执的尾部由「该子 agent 已提交交付，等待你验收：通过用 accept_task…打回用 reject_task…」改为「该子 agent 已交回结果。如需追问或返工，使用 dispatch_followup(<taskId>)；本通知已持久化到会话历史。」；派出确认文案去掉结尾的「该子 agent 提交后需要你验收（accept_task / reject_task）。」；`wait_chains` 的完成附注改为「该子 agent 已交回结果；需要追问或返工，使用 dispatch_followup(<taskId>)。」；队长提示（`prompt-hints.ts`）改为「子 agent 交回的结果由你判断是否可用：需要返工或追问，用 dispatch_followup(taskId, …)」。需裁决 / 失败 / 已被停止的回执尾部不变
- **子 agent 条目终态文案**（45d86a63）：`completed` 的显示由「已验收」改为「已返回」（D14——从 P3 提前到 P1：链直接完成后仍显示「已验收」会误导）；迁移后的存量链同样显示「已返回」

### 修复的缺陷：失败回执（设计 §5.2「顺带修一个既有缺陷」、D12）
- **子 agent 调了 `fail_task`，回执却报「已完成」**（e27a668e + 785c0a5e 评审修复）：回合内调用了 `fail_task`（任务行与 run 已落 `failed`）但终文非空时，回合末的回执仍按 `completed` 投递——判定只看终文。`fail_task` 是子 agent 的失败通道，回执报完成则该通道形同虚设，主 agent 会收到「已完成」。改为：判定抽到单点纯函数 `electron/src/main/agent/dispatch-reply-status.ts`，判定序「调过 `request_adjudication` → `needs_input`；调过 `fail_task` 或提前中止 → `failed`；终文非空 → `completed`；其余 → `failed`」。配套接线：`RuntimeContext` 加同形信号字段、`toolCtx` 传播点透传（不加则生产链上信号到不了收尾处，修复是死代码）。回归锁：判定表 7 行 + 接线锁（源码正则）+ 回合级行为锁（真实 `runTaskChatLoop`，拆掉接线即红）

### 修复的缺陷：整分支评审的两条 Important（设计附录 D 的 F-R1、F-R2）
- **队长对已交回的链代问用户，答复被静默吞掉**（9d60c493，F-R1）：`requestHumanFromAgent` 对显式 `relatedTaskId` 不看终态，问题卡落在已 `completed` 的链上；用户答复时 `answerHuman` 的上下文存活性判定为假（任务终态且无活动 run），只落「已答复」、不注入不投递——卡片显示已答复，队长永远收不到。改为：显式 `relatedTaskId` 指向**已终态**的任务（任何来源）时落会话级卡（`task_id` / `run_id` 均 NULL），`cycleRef` / `contextNote` 照旧；被问链非终态时绑定行为不变，`answerHuman` 的 `live` 判定不动（它锁着「终态任务的迟到答复不惊动会话」）。回归锁：`adjudication-tool.test.ts` 4d（真库 + 投递桩，先红后绿——修前答复投递为空）
- **「完成回执 + 未决卡」的结局很糟**（9d60c493，F-R2，取代 T2-R3）：完成回执到达时任务上仍有未决的非验收人工请求（只绑 task 的插件 `tool_gate` 行，或绑在本 run / 旧 run 上的提问、授权卡），旧实现把链转去 `waiting_human`——主 agent 收到的是「已完成」回执而链卡显示「等待答复」；用户答复后 `resumeFromWaiting` 把 run 翻回 `running` 却没有子 agent 在跑（被并发闸门的库口径数成在跑、占该供应商一个名额，约 15 分钟后被孤儿扫描标成 `interrupted` 并落「可续派」里程碑）；一直不答复则永久等待、子 agent runtime 常驻、会话不可删除。改为：不再转等待——`completeDispatchChain` 增可选项 `rebindPendingRequests`，为 true 时在落定的**同一事务**里把这些请求改绑为会话级（repo 层 `detachPendingNonAcceptanceByTask`：`task_id` / `run_id` 置空、仍 `pending`；唯一调用方是落定函数，`write-path-consolidation.test.ts` 加了 grep 锁），链照常完成；用户的答复因 `task_id` 为空而恒 live，照常送达主 agent，由主 agent 决定是否 `dispatch_followup`。缺省 false 时落定函数行为不变（`submitRun` 派发入口照旧人话拒绝带未决请求的链）。不新增 `human:changed` 事件种类（那是 IPC 契约）。回归锁：`lifecycle-runs-dispatch-complete.test.ts`（改绑 + 同事务回滚 + 空输入）、`dispatch-task-ledger.test.ts`（只绑 task 的 `tool_gate`、绑旧 run 的 `question`、usage 不双计，先红后绿）

### 存量数据：迁移 089（设计 §6）
- **迁移 089**（fb0626d2）：`origin='dispatch' AND status='submitted'` 的任务行 → `completed`（`completed_at` / `accepted_at` 取既有值，缺则 `submitted_at`，再缺则当前时间）；这些任务里 `status='submitted'` 的 run → `accepted` 并补 `ended_at`。裸 SQL、不经状态机（写路径红线的唯一例外：一次性数据迁移，先例 082）；按集合写、幂等——两段 UPDATE 的 WHERE 都钉住 `submitted`，重复执行触碰 0 行。先改 `task_runs` 再改 `tasks`（run 侧的子查询依赖任务行仍是 `submitted`）。用户任务（`origin ∈ {user, peer_draft}`）不碰
- **升级提示**：合并后**首次启动会执行迁移 089**，建议先备份真实库（如把 `~/.momo-studio/state.db` 另存为 `state.db.pre-<特性>-<时间戳>.bak` 之类的副本）。迁移会把库里**所有停在「待验收」的派发链一次性改为已完成**——其中可能有主 agent 并不满意的；它们的回执仍在会话里，随时可以 `dispatch_followup` 续派（终态行可复活）。迁移已在真实库的一致性副本上预演（`sqlite3 .backup` 取快照后执行，原库只读）：27 条停在待验收的派发行全部收口为已完成，对应的 27 个 run 变 `accepted` 并补上结束时间；第二次执行触碰 0 行；用户任务 0 条被动；外键与完整性检查通过；挂在派发任务上的待答复验收单为 0（不会留下孤儿验收卡）。另：真实库里既有的 25 条已完成派发行中有 21 条缺 `completed_at` / `accepted_at`（生命周期 v2 之前的历史数据，迁移 081 未回填）——本次不处理

### 测试
- 新增与改写的回归锁（对应设计 §7 的锁 1、2、9、10、12、14）：`electron/tests/task/lifecycle-runs-dispatch-complete.test.ts`（落定函数 16 用例：事务原子性、只发最终事件、中间态不发插件事件、前置拒绝、两条禁止项——不调 `emitRemoteIntervene` / `spawnNextInstanceIfRecurring`）；`lifecycle-runs-submit.test.ts` ⑥、`dispatch-task-ledger.test.ts`（+3，含只绑 task 的未决请求）、`acceptance-routing.test.ts` ①（账本投影与工具侧改接）；`electron/tests/agent/dispatch-reply-status.test.ts`、`adjudication-tool.test.ts` 的回合级修复锁、`tools/task-tools.test.ts`（失败回执，先红后绿）；`cycle-closing-guard.test.ts`（+2）、`receipt-delivery.test.ts`（+2，含历史兼容）、`cycle-summary.test.ts`、`human-ipc.test.ts`、`RoomList.test.tsx`（周期与注意态收口）；`electron/tests/storage/migration-089-dispatch-chain-settle.test.ts`（迁移幂等；088 测试的末位哨兵随之移交）；`renderer/src/lib/locate-message.test.ts`（历史兼容锁：「【待验收】」前缀的交接行仍按原样识别，删前缀必红）、`sub-agent-entry.test.ts` / `SubAgentEntry.test.tsx`（「已返回」）。既有测试里锁着「链交付后停在 `submitted`」「wake 回合驱动 `accept_task`」的旧断言按新语义改写（不删、不 skip、不放宽）
- **全量验证**（HEAD `45d86a63`）：根 typecheck 双 workspace 通过；electron 全量 **683 文件 passed | 2 skipped（685）/ 7117 用例 passed | 10 skipped（7127）**、renderer **277 文件 / 3999 用例全绿**（electron 经 `hg.sh` 护栏 + `electron/scripts/test.mjs` 跑在 Electron 二进制 node 模式，HOME / TMPDIR 指向一次性目录）；两套日志零处真实用户数据路径；vitest 孤儿进程 0。renderer 全量 lint 2 error / 9 warning、electron 0，与既有基线一致（两处 error 仍是 `RightDock.tsx` 未用导入 `PanelBottomOpen`、`ResumeNotice.tsx` 未用函数 `dismissIfTerminal`）
- **整分支评审修复波新增的回归锁**（9d60c493 / 14fc7078）：`adjudication-tool.test.ts` 4d；`lifecycle-runs-dispatch-complete.test.ts` +3（改绑、同事务回滚、空输入）；`dispatch-task-ledger.test.ts` +1（两条「转等待」旧锁按新语义改写，新增绑旧 run 的 `question` 形态）；`write-path-consolidation.test.ts` +1（改绑函数只从 lifecycle-runs 调用）；`migration-089-dispatch-chain-settle.test.ts` +4（run 缺失 / `submitted_at` 为空 / 已归档 / run 侧幂等鉴别力；空输入用例补无关行 `updated_at` 不变）。`cycle-idle-edge.test.ts` 与 `cycle-closing-guard.test.ts` 各一条「等用户答复、未登记问题包」用例换载到仍在生产的载体（链先因 `manual_action` 代问挂起，其后的 completed 回执由「run 已等待中」幂等闸承接）——原载体「run 仍 running 时 completed 回执转等待」随 F-R2 退役
- **修复波后的全量**（HEAD `14fc7078`）：根 typecheck 双 workspace 通过；electron 全量 **683 文件 passed | 2 skipped（685）/ 7127 用例 passed | 10 skipped（7137）**、renderer **277 文件 / 3999 用例全绿**（命令同上）；两套日志零处真实用户数据路径；vitest 孤儿进程 0；lint 与基线一致（electron 0、renderer 2 error / 9 warning）

### 已知限制
- 子 agent 终文为空且未调工具的回合按既有规则记失败（未改）：结果只留在工具调用里、没有最后一条回复时，主 agent 收到的是失败而不是完成
- P1 过渡期：子 agent 仍看得到 `submit_task` / `complete_task`，对派发链调用时直接完成，但工具返回值仍回报 `status: 'submitted'`；`accept_task` / `reject_task` 两个工具仍存在（对派发链已不可达——机械闸只拦 `origin=user`，对 `peer_draft` 任务仍可成功，是既有缺口，P2 删工具即消；其工具描述仍按「队长验收 dispatch 链」措辞）——两者都由 P2（协作机制按角色注入）处理
- P1 过渡期：子 agent 调 `submit_task` 后终文为空时，回执按 `failed` 投递而链已 `completed`（账本行已完成、主 agent 收到的是「失败」）——主 agent 可能对已完成的链重派一次；只存在于 P1→P2 窗口，P2 起子 agent 看不到 `submit_task`，路径随之消失（修复波只记文档，未改代码）
- 泳道相位 `deriveLanePhase` 的 `submitted` 分支与界面 `STATUS_TO_LANE_PHASE.submitted` 映射对派发链已不可达，留给 P3
- 迁移运行器不包事务（既有行为）：迁移 089 的两条 UPDATE 之间若中断，下次启动重跑后终态一致
- 链完成时任务上仍有未决的提问 / 授权卡（只绑 task 的插件 `tool_gate` 行，或绑在本 run / 旧 run 上的提问、授权卡）→ 改绑会话级、链照常完成（整分支评审 F-R2，取代 T2-R3）：落定的同一事务里把这些请求的 `task_id` / `run_id` 置空、仍 `pending`；答复照常送达主 agent，由主 agent 决定是否 `dispatch_followup`。已知瑕疵：卡片上的链 chip 会 stale 到面板下次刷新（不发 `human:changed`——请求仍在同一会话、仍 `pending`）
- 子 agent 若对**另一条**活动任务调用 `fail_task`（`fail_task` 的 `taskId` 是模型给的实参），本链的回执会被误报为失败——失败信号不绑定本链任务；触发条件罕见，被误报的链可以 `dispatch_followup` 续派；收紧方案延后到整分支评审与 P2 再裁（控制方裁定 T3-R2）

## [未发布] — 派发按供应商并发上限（派发准入闸门 + 重试抖动）

依据 spec `docs/specs/2026-11-28-dispatch-provider-concurrency-design.md`（每个模型供应商一个并发上限：主进程在启动子任务之前按供应商数正在执行的派发，超出的**排队**、有空位自动开始，`dispatch` 照旧立即返回；实施期与设计不一致之处见其附录 D，DPC-R1–DPC-R18），实施计划 `docs/plans/2026-11-28-dispatch-provider-concurrency.md`（十三任务：Task 1 界面预览为用户确认点，Task 2–11 实现，Task 12 文档，Task 13 全量验证；计划在实施期有两次派单前修订——562876d9 闸门接口补 `isRunning` / `queuedTaskIds` / 队列变化监听，ac0f17d7 界面任务按用户确认的预览定值重写）。**用户裁定三条**：上限按供应商各一个数、不做全局共享；走方案 1（派发准入闸门），不做模型请求信号量；配额续跑的派发也受上限约束，走轻量兜底（按数据库口径计数，不并入闸门队列）。**与既有文档的关系**：不改变 11-26 自主主 agent 设计的任何语义（其附录 C 的 AL-R43 为指向本设计的修订记录）。**整分支评审与修复波**（2026-11-29）：整分支评审（`7c781a2d..72c5ca72`，结论「修复后可合入」——Critical 0 / Important 5 / Minor 12）之后一轮修复波（`608dd6c8` / `7132c654` / `8bcf53f2` / `a8638a88`）及其补充修复（`4344a865`——修复波复审在修复后的代码上复现的三个窄窗口残留），行为变更与新增用例在下文各条标注，设计修订见附录 D 的 DPC-R15–R18（补充修复就地修订 R15 / R16 / R17），未修的开放项见其文末「已知遗留」。

### 派发准入闸门（设计 §5.3–§5.7）
- **派发准入闸门**（ed772ad1 闸门模块 + 4598b87b / 8881a1cc / e45682eb 评审修复 + 2c4cd893 接入 `routeDispatch` + beab4f26 收口与自愈 + 2f28aaf8 自动拉起之后再次复核与降级）：`electron/src/main/agent/dispatch-concurrency-gate.ts`。`routeDispatch` 调 `admitOrEnqueue`——未超上限的链照旧立即启动；超限的链排队：账本行以 `assigned` 落库、`routing_json` 带 `dispatchQueue` 标记、链表带 `queued`、泳道相位 `queued`。名额在链落定时归还并补位启动下一条；补位启动在自动拉起子 agent 之后再复核一次（窗口内链被取消则不启动）。心跳判死豁免排队链；`sweepOnce` 做名额自愈与反向核对，防名额泄漏。有效在跑数取「闸门在跑」与「数据库口径」的并集（闸门放行的链只数一次）。**整分支评审修复波**（608dd6c8，设计修订 DPC-R15–R17）：① `routeDispatch` 在异步读库之后复核链仍在途——窗口内被 `stopAll` / `cancelChain` 取消的链不再被准入、不提示队长（此前会留下「排队中」的僵尸行，或把已取消的链启动起来）；② 补位启动的第二次复核比较轮次——同一任务号在冷启动等待期间被 followup 复用时，旧续体放弃、不碰新一轮的名额（此前会把第二轮再跑一遍）；③ **`executeTask` 抛错后立即把链落定为失败并投递回执**（「子 agent 未能启动，任务未执行」）——此前链留在途、账本行仍被数着，要等约三分钟心跳判死才腾出容量，队长收到的归因还是错的「心跳超时」；这是对既有失败语义的有意变更。**修复波的补充修复**（4344a865，修复波复审在修复后的代码上复现的三个窄窗口残留，就地修订 DPC-R15 / R16 / R17）：④ 启动失败的收口带轮次 / 句柄守卫——`executeTask` 挂起期间「取消 → followup 同一任务号」之后，第一轮迟到的失败不再把新一轮落成失败、放掉它的名额（修复波自己引入的退化）；⑤ 补位启动的第二次复核同时比较句柄对象身份——句柄被链表的已落定容量上限驱逐后重新注册时轮次会从 1 重新起算，只比轮次拦不住；⑥ 异步读库窗口内被取消 / 被停止的链，账本行按终态落 `cancelled` / `failed`（此前行不存在：周期闭合判定会打一条误导性的「账本投影缺口」告警、重启后运行面板留一张「排队 · 未知成员」的链卡）
- **账本与链表**（3e3cf779 出口监听与排队标记 + b642928b 排队行的账本投影、启动对账与 executor 排除排队行 + 4cbcd79d 排队标记补上出口）：排队标记在对账 / 失败 / 取消时清除，followup 复活时兜底；`clearQueued` 把 `startedAt` 刷成出队时刻；链表出口监听（闸门归还名额的挂点）带异常隔离

### 排队位次与配额续跑让位（设计 §5.9 / §5.12）
- **位次**（8065e416 lane-status 与在途视图 + d16a08d9 链卡与在途面板；b0afba8f 回落补锁）：lane-status 与在途视图透出 `queuePosition`（0 = 下一个开始），位次变化即时推送、不受 5 秒节流窗限制；链卡徽标「排队 · 前面 N 个」/「排队 · 下一个开始」，排队中的链不显示右侧计数；在途面板同一句文案，保留时长与停止按钮；对话流里的子 agent 条目不变。修复波（8bcf53f2，DPC-R18）：在途视图对没有位次的排队链不再带 `queuePosition` 键——与 lane-status 统一成「没有位次 = 不带键」（界面本就按 `typeof` 判断，无可见变化）
- **配额续跑让位**（9f862faf + 714fcb68 端到端用例）：任务看板的 executor 在启动一条带配额标记的续跑之前先看供应商满没满，满了跳过这一轮（看板任务不受影响）；评估循环末尾让闸门重新评估容量；容量释放时立即叫醒 executor

### 供应商并发上限的存储、界面与重试抖动（设计 §5.2 / §5.10）
- **供应商并发上限（存储与读写）**（608ff271 + 7edfc766）：迁移 088 给 `model_providers` 加 `max_concurrency`；留空 = 默认 3、0 = 不限制、取值 0–64 的整数；校验只在主进程（`parseMaxConcurrency`），坏值在写通道源头拒绝、不落库。renderer 的 `ModelProvider.maxConcurrency` 必填
- **重试抖动**（2be6d8f5 + 6fed8b84 / 67160a9a 回归锁）：模型请求的重试退避每档落在 [基准 / 2, 基准]（最坏总时长不变）；`Retry-After` 仍优先
- **设置界面**（169796cd + 934d0f4a 错误路径补锁）：新建供应商对话框加「并发上限」字段；已有供应商在「供应商配置」卡底部独立一行、失焦或回车即存；非法值由主进程拒绝后内联显示在字段下方（对话框不关闭 / 输入框回到原值），其他保存错误仍弹窗

### 测试
- 闸门状态纳入全局测试隔离（754324b1）——闸门与 `dispatchRegistry` 同为模块级单例状态，接入 `routeDispatch` 后既有测试不重置它、跨用例泄漏（全量首跑 27 个既有用例变红，9 个文件；另有一处 partial mock 缺 `resolveDispatchProviderId`）；供应商夹具补齐 `maxConcurrency` 字段（7edfc766 / bd6eb946）；各测试文件的落位与覆盖的主题见设计附录 D 的 DPC-R14。整分支评审修复波补的用例（608dd6c8 / 7132c654 / 8bcf53f2 / a8638a88，清单见附录 D 的「修复波追加的用例」）：两处竞态与启动失败的回归锁（修前红 → 修后绿）、闸门三个 catch 的降级方向与三条错误路径的专项用例、上限调小后队列等在跑数降下来才补位、账本 followup 去标记的真分支、位次未知的载荷形态。补充修复追加的用例（4344a865，清单见附录 D 的「补充修复追加的用例」）：启动失败的轮次 / 句柄守卫三种形态、补位启动的句柄驱逐 ABA、await 窗口内账本投影的终态分类（与正常路径取消的排队行逐列一致、未识别终态不投影）——修前红 → 修后绿，九个变异各自恰好只让目标用例变红

### 设置在哪
- 设置 → 模型服务 → 供应商：新建对话框里的「并发上限」，或选中已有供应商后配置卡底部的「并发上限」；留空按 3 生效，0 = 不限制

### 已知限制
- 队长（主 agent）自己的模型请求、普通会话与任务看板的任务**不计入**上限——上限只约束主 agent 派出的子任务（含其配额续跑）
- 对话周期的硬超时把排队等待时间算在内
- 续跑与闸门队列的先后不保证：配额续跑不并入闸门队列、只按数据库口径计数——数据库口径下降后的瞬态里，到点的续跑可能先于更早排队的派发拿到名额（不超发，只是不公平）
- 供应商在排队期间被删除 / 成员换供应商：排队条目留在旧供应商的队列，补位按旧供应商的上限、提示按入队时的供应商名
- 设置页保存并发上限途中的几个小竞态（窗口只有两次本机 IPC 往返）：失败回退会盖掉在途期间的新输入；在途期间的第二次失焦被静默丢弃；保存途中切到别的供应商（卡片卸载）且被拒时没有反馈——这次修改无提示地丢失
- `Number('0x10')` / `'0o17'` / `'1e1'` 这类写法会被当作 16 / 15 / 10 接受（主进程只校验结果是否为 0–64 的整数）
- 排队标记的识别口径不一致：executor 的拾取谓词与启动对账按字符串包含识别 `dispatchQueue` 标记，账本的出口清除按解析识别；只在 `routing_json` 的文本里出现带引号的 `"dispatchQueue"`、而它不是顶层对象自己的键时分歧（某个字符串值恰好是 `dispatchQueue`、嵌套对象、数组或非法 JSON——正常数据不会出现）
- 派发路由的读库窗口内被取消的链：账本行会补出来（`cancelled` / `failed`），但窗口内出口叫起队长那一刻的周期判定仍会打一条「账本投影缺口」告警——行要到路由续体恢复才落；每次这样的取消最多一条，不影响周期闭合，重启后不再留链卡

## [未发布] — 自主主 agent（派发不等待 · 攒齐再叫 · 连续回复框）

依据 spec `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`（主 agent 成为自由工作者：派出子 agent 后继续自己的任务，结果按「用户中途插话」的方式回来——忙则注入当前回合、闲则攒齐叫起一次、例外立即；每次叫起是一个新回合的模型调用，故叫醒策略取「攒齐再叫」压次数，§0），实施计划 `.superpowers/sdd/2026-11-26-autonomous-leader-continuous-reply/`（十三个任务，Task 13 为全量回归处置与文档收口）。**与既有文档的关系**：本条目推翻下方「单回合应答模型 P1–P4」条目的两条根基语义、修订一条（见下「推翻 11-24 决议：推翻两条、修订一条」小节），下方条目保留为历史账本；旧设计 `docs/specs/2026-11-24-single-turn-response-design.md` 头部已加取代注记（保留其 §8 停止设计、§9.1–§9.3 / §9.5 条目设计与点击定位、D6 / D7 / D9，逐条对应见新设计附录 B）。

### 推翻 11-24 决议：推翻两条、修订一条（设计 §2 决议记录与附录 B）
- **派发一律阻塞 → 派发不等待**（95ff4701，§2 D1 / §6.1–§6.2 / 附录 B「D1、D10 推翻」）：`dispatch:<slug>` / `dispatch_followup` 注册链、发出派发事件后**立即返回任务号**，工具结果带非终态 `subStatus: 'dispatched'`（流终态收敛不改写它，D21）；可选阻塞等待收敛为 `wait_chains` 一个工具（D7；adfcf0cb / 5b6322cb 把 wait_chains 回归锁改走真实等待注册路径）
- **一个周期只允许一次应答 → 多回合运行、单外框呈现**（876093ee + 4902ff62，§2 D2 / 附录 B「D2 修订」/ G4）：运行时每次叫起都是一个新的主 agent 回合；界面上同一 agent 的连续输出与回执行合进一个回复组外框——阅读连续性由呈现层保证，不再由「禁止第二回合」保证
- **派发即等待（把结束回合当等待手段）→ 收工不被拦截、结果主动送达**（3fb584f6 + fe57b55e + 467c8e29，附录 B「反目标前两条、INV-2/3/4/5 推翻」）：提示词删除全部阻塞口径、改为逐字这两句——「派出子 agent 后你可以继续做自己的部分，也可以随时再派；是否停下来等结果由你判断。」「你可以在子 agent 还在运行时结束回复——结果齐了系统会把你叫起来接着做。」（`electron/src/main/agent/prompt-hints.ts:82-83`，§6.10；3fb584f6；代问教学补回 9186566f，cancelled 定义覆盖系统触发 214511dc）；回合结束守卫整体退役（fe57b55e），周期闭合挂到主 agent 正常收尾的空闲边沿并新增收尾提醒（467c8e29，§6.6 / D22）；回执经每会话投递队列送达——忙则注入、闲则攒齐叫起、例外立即（d7b5f651 队列与判定 + 876093ee 接线，§6.4）

### 设计评审与实施期修订的缺口（设计 §9「先复现再修的回归锁」、附录 C）
- **评审读码发现的既有缺口**（设计 §2 D18「评审核实」、§8「一处例外（评审核实）」、§9 回归锁清单；b6ccf16b 先红后绿锁）：今天的回执行实际被历史重建当成流族整个丢弃——11-24 设计里「进队长下一回合的历史」从未成立，阻塞模型下很少暴露（D18）；回执行成为用户轮后会挤占「近 2 轮图片重发」窗口，重发目标构造跳过带回执标记的行（§8 例外，AL-R5，b6ccf16b）；回合启动的若干异步步骤内注入会被静默丢弃（D19 已读确认兜底——c46d49fb 已读确认 + d38e556e 撞车注入登记与空闲边沿重投）；用户消息与回执叫起前后脚到达时各开一个回合（D20 同步占道，77093c42）。四条均按「先复现再修」落了回归锁（b6ccf16b 端到端、79e9f0af 撞车重放）
- **实施期修订 AL-R5–AL-R42 按主题归并**（全表见设计附录 C；各条实现提交经逐行核对 diff 落注。AL-R34 的生产修复随终审修复波落地（1c038c8a：对已提交待验收的链，`request_human` 在落卡之前以人话拒绝并指回验收 / 打回路径，显式指向已提交的链时在落卡前拒绝，自动绑定落到已提交的链时降级为会话级请求；在途链不受影响——设计 §6.10 修订注））：回执身份升级为「taskId + 轮次 + 状态」三元组、读侧去重不限时间窗、交接行带自己的标记豁免窗内去重（AL-R16 / AL-R40 / AL-R23；d7b5f651 + 79e9f0af + b0d6f860 + 4a118924）；同步占道按主 agent 计、三条回合入口共用同一条判定序列、周期闭合回流绝不注入、另维护「会话 + agent」在跑回合表（AL-R6 / R8 / R9；77093c42 + fb7bed3b + 876093ee）；同一回执只走注入一条通道（转发随投递接线退役）、注入先解除在册等待、预算追扣不分状态、终态回执与回合启动重放清本地在途（AL-R15 / AL-R14 / AL-R10 / R13；876093ee + 0c869ef0 + 95ff4701 + a5b573f8 + c46d49fb——终审核实：95ff4701 所加的清除点（handleTaskReply）生产路径已不可达，生产在用的清除点在 c46d49fb——drain 消费回执时清，重放清除点在 a5b573f8）；止损回执触发源透传、系统触发如实写明、cancelled 固定尾注与触发语固定指示、cancelled 定义覆盖系统触发、「停止」入口归因保持用户（AL-R19 / R20 / R21 / R25 / R26；f43b95df + 5cae068a + f862cc65 + 214511dc）；叫起失败不抛错、留痕、不自动重试（AL-R17；0bab8d8d + 467c8e29）；空闲边沿按会话生效且只认该会话主 agent、代问的链不随周期闭合中止、周期闭合不销毁主 agent 运行时（随闭合挂空闲边沿的模型成立，测试锁改引设计注记 7d765319）、代问问题卡随链运行收尾了结（保留既有实现，相反的旧注释由 724b8c6f 改准）（AL-R22 / R35 / R33 / R36；b0d6f860 + 4a118924 + e45edfe7）；呈现层定值补齐——落库时刻、组内边距、无组回执行单独成行、文件变更入口、等待态只数在执行链且只作用于有交集的组（AL-R27–R32；33f2401d + 4902ff62 + 6f499636 + 4ff7b4fc + 2d0785a5）；叫起清单句取法、落库失败时触发语自包含、撞车叫起走注入通道（AL-R37 / R38 / R39；510ff8f2 + 4e39befa + 99cd7342）
- **集成测试复审发现的既有缺陷**（AL-R35，e45edfe7 修复 + 578bbc64 重写断言）：周期闭合的中止步骤把已代问的链连同等裁决的链一并中止——问题包被顶替、用户的答复得到「已失效」，与代问教学（§6.10）和交接表（§7.5）相反；基线 `18a0d256` 已存在，natural 闭合改为放过已代问的链（用户停止与硬超时不受影响）

### 可见变化（设计 §1 / §7）
- **回复组外框**（40ba2023 + 4902ff62，§7.1 / §7.2 / D5）：两条用户消息之间同一 agent 的全部输出与回执行套一个「描边 + 浅底」外框；头像名字行框外左上每组一次，组级状态行框内底部一条——「处理中 · 已调用工具 N 次（含子链 M）· K 个子任务在途」或「等待 N 个子 agent 返回」（N 只数仍在执行的链、等待态只作用于与本周期有交集的回复组，AL-R31 / R32）
- **回执行进对话流**（2fb31c6a + 40ba2023 + 9e66972e + 33f2401d，§7.3 / D11 / D18）：回执行链落定即落库并显示（不等主 agent 空闲），不带 `streamSessionId`、带结构化标记 `{kind:'receipt', taskId, round, status}`，由新组件 ReceiptRow 渲染——状态色淡底 + 左色条 + 图标 + 状态词 + 摘要首行 + 右侧「耗时 · 时刻」，点击打开运行面板定位到该链；落库后作为用户轮进入主 agent 后续回合的上下文（b6ccf16b 端到端锁）
- **收尾交接行**（467c8e29 + b0d6f860 + 4a118924，§7.5 / D22）：收尾提醒之后周期闭合时，每条仍等主 agent 处理的链（已提交待验收 / 等裁决随周期中止 / 等用户答复但未登记问题包）在对话流留一行居中系统卡「【待验收】/【需裁决】」，把这些事项交给用户；交接行带自己的结构化标记（AL-R23），按 §7.1 规则打断外框
- **退役与安静收工**（4902ff62 + c46d49fb，§7.6 / D8 / D9）：断开定格（frozen / capture-on-flip）、承接块（「继续等待 N 个子 agent」+ 重复条目视图）、「等待 N/M 子任务完成」进度行退役——组内行连续呈现后不再有「气泡被切开」；叫起回合零产出时安静收工，不再显示「(空回复)」

### 测试
- **集成测试改写到新模型**（Task 12）：周期收尾⑤（453d8eeb 改写到空闲边沿闭合模型、578bbc64 按 AL-R35 重写）、周期同步四场景（9e32c0c5 改写到投递队列模型）、编排端到端（507566dc——followup 确认即返回与回执聚合、forcedExit 场景改崩溃重启后回执持久）、task_reply 回传与消费面（13802b65 / d1fb9234）、裁决全链（375e515b / 29f6d3a4）；新增自主主 agent 整链四场景往返回归锁 `electron/tests/integration/autonomous-leader-roundtrip.test.ts`（攒齐叫起 / 忙时注入 / 插话断开 / 历史重建，0b751229）；e2e `hub-distribution` 场景 16 按派发不等待全链重写（d9524908 / ed154829 / ff27f66b）
- **测试隔离漏洞封堵**（21566fab + c1b89734）：2026-11-27 09:28:23，一个失败用例的残留异步在 `AP_USER_DATA_DIR` 被 `afterEach` 删掉的窗口里重新 `getDb()`，测试夹具写进了用户真实的 `~/.momo-studio/state.db`——`electron/src/main/paths.ts` 增加只供测试注入回落目录的钩子 `__setDefaultUserDataDirForTest`（`electron/tests/setup/user-data-isolation.ts` 接线），env 真空窗口里的回落不再是真实目录；注入值存进程级 `Symbol.for` 槽位，`vi.resetModules()` 之后的新模块图同样生效；回归锁 `electron/tests/setup/user-data-isolation.test.ts`。机制与写测试规则详见 `docs/dev/testing.md`
- **偶发失败根因修复**（8e2449c3）：renderer `MoveToGroupDialog` 用例只等弹窗出现就用同步查询断言 `useEffect` 异步加载的分组行——全量负载下 React 重排与测试库收尾定时器的相位偶尔颠倒；改为 `await findBy*`，单跑 50 遍全绿。同族根因修复（93664345）：electron `view-server.test.ts` 测试助手用随机数当事件 `seq`，按生日问题约 2% 概率撞唯一约束——改确定性递增序号，单跑 30 遍全绿
- **整支终审与修复波**（2026-11-28）：整支终审沿「派发 → 落库 → 投递 → 撞车 → 历史重建 → 闭合 → 停止」对照设计 §5 / §6 复核，结论「修复后可以合并」、无 Critical；修复波三项，各有修前红 → 修后绿 → 变异红的回归锁——① 队长空闲等待时点会话停止后，被停的链可以追问（0fc6a276，AL-R41：运行时的本地在途标记多记会话，会话没有未闭合周期时顶层回合启动清掉本会话的标记）；② 人工答复进历史、答复回合保留它前面的回执行（89134891，AL-R42：历史重建把 `human_answer` 行按用户轮处理）；③ 对已提交待验收的链代问在落卡之前拒绝，自动绑定落到已提交的链时降级为会话级请求（1c038c8a，AL-R34 落地）。终审逐条分诊过的开放项与带着合并的已知限制见设计 §10
- **全量验证**（HEAD `7f624c0b`）：根 typecheck 双 workspace 通过；electron 全量 **673 文件 passed | 4 skipped（677）/ 6919 用例 passed | 12 skipped（6931）**、renderer **276 文件 / 3970 用例全绿**（electron 经 `electron/scripts/test.mjs` 跑在 Electron 二进制 node 模式，与 GUI 共用 ABI）；全量前后真实库 `~/.momo-studio/state.db-wal` 修改时间均 `2026-11-27 09:28:23`（测试落库隔离生效，未碰用户数据）；vitest 孤儿进程 0

## [未发布] — 单回合应答模型 P1–P4（阻塞派发 / 停止 / 子 agent 条目 / 清场收官）

**已被取代**（2026-11-28）：本条目的阻塞派发语义自 `docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md` 起被上方条目覆盖；保留为历史账本。依据 spec `docs/specs/2026-11-24-single-turn-response-design.md`（子 agent = 阻塞工具调用——派发工具调用保持 pending 直到链 settle、链事件零唤醒、回执经 tool_result 内联返回），四切片按 §14 分期实施；叙事依据为三份交接备忘（`docs/analysis/2026-11-25-single-turn-response-{p1,p2,p3}-handoff.md`）+ P4 各任务报告。**与既有文档的关系**：周期模型 spec（§5.1/§5.4/§8.5/§9/§11 五处）与双派发链路评估备忘（「保留两入口」结论）已加作废注记（2026-11-25 文档收口）；下方「对话周期模型 C1–C4」条目保留为历史账本，其中 bg 逃生口 / 结束周期强制聚合 / 回执投递唤醒等语义已被本条目覆盖。

### 单回合应答模型 P1（运行时不变量）
- **派发阻塞化**（f0a2a70e 等，spec §6.1/§6.2）：`dispatch:<slug>` / `dispatch_followup` 工具调用保持 pending 直到链 settle，tool_result = 链回执摘要（`DispatchReply { taskId, status, body, toolCallsUsed }` 统一形状）；周期语境（cycleCtx）同步等待不武装 3/6min stage 超时（持续到 settle / 周期事件），非周期语境渐进超时零变化；周期锚点门（leader 首派落锚点 / 同周期追加 / 周期语境同步）沿用周期模型 C1 机器
- **工具面收窄，bg 退役第一步**（ef8d2bad，§6.1）：队长工具面撤下后台派发族 dispatch_bg / dispatch_gather / dispatch_status / dispatch_cancel——`builtin-tools.ts` 工具定义、`runtime-entry.ts` bg/gather/cancel 路由分支与 F2 回链、`DispatchContent.bg` 线协议字段、prompt 教学两节（改写为「拆分原则限当前任务 + 回合纪律」，§6.9）一并删除；bg 执行体族成为死代码（P4 清）
- **链事件零唤醒**（7ca20865，INV-3/INV-5 / §6.4）：链事件不再 `routeUserChat({systemKickoff:true})` 唤醒队长新回合——未消费回执只落链内系统行（persistChainReceipt，落库失败不抛只 warn），裁决经 steer 注入送达挂起回合，回执投递 followup 轮豁免删除；锚点门 followup 轮豁免撤销（384c9a6b，§6.3 周期锚点豁免反转——同周期追问幂等不追加、跨周期追问旧链加入当前周期、无 open 周期照过锚点门开新周期）
- **周期语境收敛**（R17/R18）：task-config `cycleCtx` 与 `routeDispatch` `notifyCycleContext` 快照同口径经 `registeredCycleChainIds`（cycle-lifecycle.ts）收敛为「锚点 ∩ registry 在册链」
- **守卫 / 人工答复 / 预算收尾**：回合结束守卫承认队长 `request_human(relatedTaskId)` 登记的问题包（`hasOpenLeaderQuestion`，拦截指令按处置三组分栏）；人工答复 `deliverHumanAnswer` 注入分流（不再无条件唤醒）；用户单独停掉的链以 `cancelled` 回执回队长（「已被用户停止，不要重派」）；预算耗尽统一 `budget_exhausted`（R21：`maxToolCalls=0` 禁用档除外）
- e2e 锁：`cycle-sync-roundtrip` 场景①三断言（零 systemKickoff / 恰一条顶层队长行 / 周期内零【待验收】行）

### 单回合应答模型 P2（停止）
- **停止 = 本会话急停，唯一入口在输入框底行右端**（0926e9d2，§8.3）：`useSessionRunning` hook（sessionHasRunningTurn ∨ hasOpenCycle 布尔 selector）+ Square 停止按钮——不做二次确认、无 Esc 快捷键（§16 #1）；hover 红、停止中 5s 兜底解除、readOnly 隐藏
- **`RouterService.stopAll` 六步完整急停**（a36a556a，§8.2）：①清注入合批队列（clearPendingCycleInject）→②取消链（cancelBySession 循环）→③中止流（abortTasksBySession，每条流武装 5s 强杀兜底）→④关人工请求（closeSessionHumanRequests 单点出口 + repo cancelPendingBySession 会话级）→⑤endCycle('user') 闭周期→⑥清待投递；各步 fail-soft，hub delegation-ports 共用即得语义
- **endCycle('user') = 停止语义**（be2b1c86，§8.1）：不登记问题包、零聚合 steer（仅 timeout 注入）、未收口链 verdict 一律 `interrupted`——verdict 四值契约两端（electron 产 / renderer `cycle-rows.ts` 解析 / RunPanel variantLabel「用户停止」）
- **旧停止面退役**（050ddeec，§8.4）：IPC `agent:abortTurn` / `cycle:end` 双通道六层两端删除；气泡 streaming 停止按钮、工具条「结束周期」按钮 + ConfirmDialog 二次确认一并退役（周期模型 spec §8.5 的「结束周期」由本切片停止按钮取代，该 spec 已加注）；保留三通道：`session:stopAll`（会话级）/ `dispatch:cancelChain`（链级，在途面板）/ `agent:abortStream`（流级——其三层暴露随后 P4 删除）
- **续期卡真停**（9f753780，§16 #16）：BudgetRenewalCard「就此停止」改调 `stopAll`，不再只改卡片显示
- 停止端到端回归锁：`electron/tests/agent/stop-all-emergency.test.ts`（六步时序 + ②→③ 探针锁，P4 Task 6 补强）

### 单回合应答模型 P3（子 agent 条目）
- **条目组件 SubAgentEntry**（c1f2cc59，§9.1/§9.2）：ToolCallChip 同样式不可展开行；状态/文案/色调单源 `lib/sub-agent-entry.ts` `entryVisualFor`（主路径 8 格 + 回落 7 格，`Record` 编译期强制）；条目显示链实时状态（§16 #18——被打断的等待不再误判已完成）；aria-label 含可见元信息段（P4 Task 4 补，Label in Name）
- **数据链与计数换源**（b9f1df0f，§9.2/§9.1 末条）：`streamSessionId → taskId（buildStreamTaskIdMap）→ task 行 + lane 推送 → deriveEntryState（task 终态 > live > task 推导）→ entryVisualFor`；气泡在途/完成计数与条目视觉同一谓词族（isEntryInFlight / isChainInFlight / isDispatchInFlight）
- **点击定位**（c9e36522，§9.3）：`focusChain(taskId, cycleNo)` 定位 + 链卡自动展开（派单空窗回落 `focusCycle(openCycleNo)` 分组定位；无周期 no-op）；`RunChainCard` 全受控展开
- **气泡断开衔接**（e4d04ab3，§9.1 衔接段）：rolled 旧行「已收到你的补充，回应见下方」+ 新气泡承接块「继续等待 N 个子 agent」+ 在途链条目重复视图（live，正文去重、N=0 隐藏）
- **退役面**（c1f2cc59）：DispatchChip / SubAgentSection 组件与测试退役；单链停止入口收敛到「在途任务」面板；delegated 历史段只读兼容保留（§9.5）
- **e2e 如实披露**：`tests/e2e/hub-distribution.spec.ts` 场景断言已按 P3 新形态改写（:2200-2260，typecheck 过）；单 spec 实跑 5/14 通过——serial 链在场景 3 被既有 UI 稳定性问题阻塞（「设置」按钮 element detached，与 P3 改动零交集），**目标场景 16（条目忙态 + 在途面板停止）未执行**：P3 的 e2e 断言无真实 App 端到端证据，按环境受阻归 **App 级验收（momo-acceptance）**，非本切片回归

### 单回合应答模型 P4（清场收官，cf0bbe1e..f16d2b3c）
- **bg 执行体族删除**（37032a83，Task 1）：`dispatch-wait.ts` bg 句柄表（BgHandle / bgHandles / gatherWaiters 及种子与复位测试缝）与 executeDispatchBg / executeGather / executeStatus / executeCancel 执行体、handleTaskReply bg 分支；R16 校验 b 恒真化简（bg 表写者全删后第二析取项恒假，等价性论证在案）；`dispatch-bg.test.ts` 整文件（725 行）、interrupt-cascade-e2e 场景 2、orchestration-e2e bg 两场景退役，12 个测试文件 `__resetBgStateForTest` 拆卸链全清；导出面防回潮锁（dispatch-wait.test「模块导出面不含 bg 派发族」）
- **自动投递死路径 + 不可达呈现删除**（06797138，Task 2）：`deliverAcceptanceToPm` 空壳（P1 后仅 info 日志）与 `router-bootstrap` sink 装配/拆卸；MessageList LaneBlock 分支（结构性证明：泳道分组谓词 ⟹ panelMode，对任意输入不可达、含历史数据）与里程碑 chip else 臂；**RunPanel 兜底组「全部完成」标记（评估备忘 B-1）删除——历史会话可见变化**：存量 bg/delegated 会话打开运行面板不再显示该收口标记（回归锁改「B 软收口标记已退役」不存在锁，旧 testid + 可见文案双口径防回潮）；兜底组 title 同步改「（存量会话链 / 锚点维护失败兜底）」
- **LaneBlock 组件整体退役**（32eb58ca，P4-R12）：组件 + 测试删除（生产零挂载、唯一代码引用即自养测试——切片 4「无死导出」优先于 spec 附录 A.4「保持不动」，A.4 已加括注）；`formatAgoLabel` 迁 `renderer/src/lib/relative-time.ts`（原格式锁迁 `relative-time.test.ts`，RunChainCard 改引新家）
- **死通道与死原语删除**（e08fbf42，Task 3）：`agent:abortStream` 三层暴露（preload 成员 / types 声明 / stream-relay handler，registerStreamIpc 随之成空壳整删；内部 `abortStreamBySessionId` 保留——session-lane 在用）；`dispatchRegistry.cancelByPmStream`（仅测试自养；`cancelBySession` 保留——stopAll 消费）；`takeDeliverable` 复数版（唯一投递通道是 takeNextDeliverable，直读核实非同一循环）；acceptance 第四通道整链——`'dispatch-acceptance'` 线协议槽 + `setDispatchAcceptanceSink` / `emitDispatchAcceptance` / `DispatchAcceptanceEvent` + agent-runner 回放分支 + 4 个测试文件观察面（hub / 桥零消费实证，同仓同版原子删，submitRun 行为等价——主进程侧本就无装配面）
- **命名与注释族**（1a96bd90 + 046eaca1 + 1754ce2a，Task 4/5）：`resolveWakeTarget→resolveDeliveryTarget`、`HumanAnswerKickoff→HumanAnswerDelivery`（类型 / setter / 模块变量全仓一致，行为零变化）；「唤醒→投递」词汇收敛与注释漂移收口（D1–D21 打勾表；prompt 文案〔accept_task / reject_task 描述、request_adjudication 标题措辞〕先行为实证后改写）
- **测试补强与回归锁**（409b91de + 9aa4a16a + ed08c25e + 905c4ede + f16d2b3c，Task 5/6/7a）：P1 交接清单十一项（守卫查询 wire 级发出 / 落库失败零行 / progress_pct 透传 / followup 无 open 周期防回潮 / `ChainReceipt.status` 类型收窄 / prompt-hints 拆分原则逐行内容锁等）+ P2/P3 补强（停止按钮兜底定时器句柄锁 / stopAll 失败保持 disabled / stopAll ②→③ 时序探针 / 续期卡重试清旧 error / 锁 12 归属迁 `MessageList.test` / 墙钟冻结）+ `completed-tool-result` 夹具单源化（三份同构内联去重）+ B-1 前提自证
- **测试侧修复**（135561f9 + 6e2229dd，Task 6）：iserror-propagation 孤儿泄漏（fake-mcp 常驻子进程不收尸 → PPID=1 收养；afterEach 统一 `stopAllMcpForWorkspace`——修复后全量孤儿计数 0）；view-server 并发 flaky 确定性化（真实 sleep 对 20ms tick 下注 → 假时钟逐 tick 推进，断言随精确 tick 数收紧，非 skip 非加大超时）；hub-distribution spec lint 清理（6 条 no-unused-vars）
- **产品侧修复（清场中发现）**（135561f9 + 14ac0ccf + b70951ab，Task 6/7a）：darwin 孤儿清扫的 lsof 批查在块内含已退出 pid 时 exit=1 抛错、整块 stdout 被丢弃，导致其余活 pid 静默漏杀（单进程零负载可确定性复现；3 fork 施压 4/9 复现 + `killed:0` 插桩取证）；修复 = catch 先解析 `err.stdout` 收割已成功部分，仅对仍缺的 pid 分半重试（损失收敛到单 pid，单 pid 失败=已退出/权限按原语义跳过；分半重试起源于 135561f9，彼时仅覆盖超时路径）+ 超时半行加固（stdout 未以换行结尾的截断行丢弃）+ 预算收敛（P4-R17）：P4 基线（0e467cbe）为单次 lsof 10s、无整批预算；现为单次 3s / 整批 10s，子调用 timeout 受剩余预算钳制，超时与预算耗尽均有 warn；施压：中间版（135561f9）3 fork × 3 轮 9/9 全绿；终版（b70951ab 后）复压 3 fork × 3 轮 **8/9**——唯一失败 `kill by port` 落在该用例自有的 `lsof -tiTCP` 5s 超时链（端口→pid 查找），非 `readCwds` 回归；机制未定论（并行 fork 端口撞车最吻合），隔离复跑 3/3 全绿（报告陈述，无磁盘日志）；readCwds 部分失败回归锁 9 轮全绿——boot 存量清扫同样受益于整块不再静默丢弃
- **文档收口**（本提交，Task 7）：周期模型 spec §5.1/§5.4/§8.5/§9/§11 作废注记（逐条对代码事实与提交哈希）+ 双路径评估备忘「保留两入口」结论作废注记（含 B-1 对历史会话可见变化的披露）+ 单回合 spec 附录 A.4 LaneBlock 括注（P4-R12）与 A.5 清偿记录（逐项注明 P1/P4 删除提交）+ 本条目
- **全量验证**：根 typecheck 双 workspace 0 错误（EXIT=0）；双 ws 全量 EXIT=0——electron **664 文件 passed | 4 skipped（668）/ 6690 用例 passed | 12 skipped（6702）**、renderer **272 文件 / 3888 用例全绿**；全量后孤儿进程计数 **0**（iserror-propagation 泄漏修复后）；renderer 全量 lint 2 error / 9 warning 均为 P4 基线 cf0bbe1e 既有（涉及文件与 ESLint 配置在 P4 范围内零改动——`RightDock.tsx` 未用导入 `PanelBottomOpen`、`ResumeNotice.tsx` 未用函数 `dismissIfTerminal`）

## [未发布] — 对话周期模型 C4（收官：退役清理 + 呈现遗留收口 + 基线清偿）

依据 spec `docs/specs/2026-11-22-conversation-cycle-model-design.md` §9（机器退役清单——Ruling：退役=语境条件化而非删除，周期语境跳过、bg/无周期语境保留），实施计划 `.superpowers/sdd/2026-11-22-cycle-model-c4/`（两任务）；承接 C3 评审遗留（未分组链兜底组 / 合并卡 affordance / 里程碑 chip 死交互）与 C3-T4 场景锁。

### 对话周期模型 C4
- **待验收/回执系统行周期语境退役**（d37fc8b7，spec §9）：`deliverAcceptanceToPm` open 周期跳过独立投递与唤醒（聚合轮统一验收）；`deliverChainResult` 入口按「open ∧ 链在锚点集 ∧ 非 followup 轮」跳过（settle 已走 tool_result 回注）——三条细化裁定落地：①**bg 逃生口**（线协议 `DispatchContent.bg?` 加法字段——buildDispatchMessage/parseDispatchEvent/dispatchOnce opts/executeDispatchBg `bg:true`；routeDispatch 锚点块 `content.bg !== true` 才开窗/追加/通知，bg 链从此不进锚点集=天然放行，spec §5.1「dispatch_bg 不进周期屏障」本义）；②**followup 轮豁免**（v2.9 followup 异步语义下回执投递是队长获知追问答案的唯一路径——`isFollowupRound` 标记进门条件，B4(ii) 补投走快照副本不污染注册表活句柄）；③锚点集从此只含屏障链（bg 链不再阻塞守卫闭合、不入汇总面）。退役锁 `electron/tests/agent/cycle-delivery-retirement.test.ts` 四向（周期链零回执零唤醒 / bg 链恰一条回执恰一次唤醒且不进锚点集 / followup 豁免 / acceptance 周期内零【待验收】）+ orchestration-e2e 4/4 复跑绿；存量 acceptance-routing/adjudication-roundtrip 两测闭合锚点复位（锁无周期语境保留路径——生产形态即周期收口后迟到提交）
- **typecheck 基线清偿（6 错 → 0）**（d37fc8b7）：lifecycle-runs-human.test.ts TS2532×5（`[0]!` 纯类型断言）+ human-timeout-sweeper.test.ts TS2345×1（handler 补 `return false`——与 undefined 同判 false，运行时语义零变化）+ InputToolbar.test endCycle mock 形状对齐真实 `CycleEndResult`；断言零变化，根 typecheck 基线=0
- **呈现遗留收口三件**（本 commit）：①**RunPanel 未分组链兜底组**——周期会话中未被任何锚点 taskIds 覆盖的 dispatch 链（bg 链/锚点维护失败链，此前既无泳道也无分组不可见）→「未分组」组置于历史组后（空不渲染、恒展开、链卡同款 lane-status 实时；非周期会话不设兜底组——泳道留对话流，spec §10 零迁移）；②**合并卡 affordance**——CycleSummaryCard 合并形态锚点头「在面板查看」接真交互（focusCycle 定位，点击/键盘与 CycleAnchorRow 同款）；③**里程碑 chip 双语境**——周期会话内里程碑行 chip 改「在面板查看」（对话流无内联泳道，「展开泳道」是死交互）——联动桥最小面扩展：`RunPanelFocus` 加 `targetTaskId`（链级定位）+ `cycleNo` 可 null（未分组组），新动作 `focusChain(taskId, cycleNo)`，`focusCycle` 签名零变化；RunPanel effect 链级优先滚动到链卡片（不在 DOM 回退分组条）；非周期会话保持展开泳道原行为
- **C3-T4 全链场景锁**：`renderer/src/components/im/CycleScenario.test.tsx` 组件级串测（不要求真 electron）——同一份数据相位（锚点开 → 中途输入 → 锚点原行改写闭合 + 汇总行 + 徽标聚合翻转）驱动四呈现面：MessageList（锚点行/泳道降级/送达标记/合并卡）、RunPanel（链卡实时/未分组兜底/历史分组变体富化）、InputToolbar（结束周期按钮=输入锁）、RoomList（运行中徽标翻转）；store mock 收窄到进程边界、联动桥真实实现；配套单测：兜底组三向（有/空不渲染/非周期不设）+ 链级定位（分组内链高亮/历史组先展开后定位/未命中回退）+ 合并卡可点（focus 断言 + 键盘路径 + 独立形态不触发）+ chip 双语境三向 + focusChain 桥契约五向
- 依据 spec §9（退役①②③④全覆盖——徽标③ C3-T3 已落、查重④随退役语义自然达成）+ §8（呈现遗留）+ §11 回归锁 7/8/9

## [未发布] — 对话周期模型 C3（呈现层：运行面板 / 锚点行 / 输入区 / 徽标）

依据 spec `docs/specs/2026-11-22-conversation-cycle-model-design.md` §8（呈现层「UI 方案 1」）+ §8.5（输入区周期语义）+ §9 徽标行，实施计划 `.superpowers/sdd/2026-11-22-cycle-model-c3/`（三任务 + T4 场景锁并入 C4）。

### 对话周期模型 C3
- **周期行解析层 + 锚点行/汇总卡**（aac9e370，spec §8.2/§8.4）：`cycle-rows.ts` 防御性解析（坏形状 → null 宁降级不造假，对齐主进程写入端契约）+ `buildCycleIndex` 同号配对单次扫描；锚点行单行卡（Badge 周期 #N · 进行中/已闭合 + 链群迷你点三源合成 + 在面板查看入口）；汇总卡（变体徽章 normal 绿勾/其余 warn 副标题 ×4 + verdicts 逐链三色行 accepted/rejected/escalated + questionBundleRef 提示行 + conclusion）；闭合周期合并呈现一张卡（锚点头 + 汇总体，渲染层合并不改数据两行）；孤儿汇总行独立降级渲染；坏载荷按普通 system 行平铺不吞可见性；`locate-message` 周期行显式顶层分支（taskId 恒 null 不进泳道——防口径演化误收）
- **运行面板 Dock**（af457e38，spec §8.3）：MiddlePanel BrowserSidebar 同级右侧可折叠面板（仅协作会话渲染）；顶部进行中周期分组（锚点链卡片）+ 历史周期折叠组（锚点 closed 驱动、汇总变体富化、缺卡降级「已闭合」——锚点闭合是终态权威信号）；RunChainCard（TaskChip + phase 徽标三源合成 + 调用数/文件变更/相对时间 lane-status + 最新事件一行 + 展开过程事件——LaneBlock body 逻辑迁移）；锚点联动 = `run-panel.store` zustand 桥（focusCycle 强制展开 + 双 rAF 滚动 + 1.6s 淡出高亮 + clearFocus 防重复消费，seq 递增同号重触发）；「只看运行中」过滤（空组隐藏）；窄屏 <1100px 底部抽屉（resize 监听，无容器查询依赖）；**泳道降级裁定**：周期会话（存在合法锚点行）对话流不再内联泳道（对话=决策记录、面板=过程记录，spec §8.1），非周期旧会话泳道照旧（§10 零迁移）
- **输入区周期语义 + 徽标修正**（fbbc1e6c，spec §8.5 + §9 徽标行）：周期进行中输入提示「发送=立即送达队长（不打断周期）」+「结束周期」按钮常显（二次确认——破坏性操作红色系）；open 周期内用户消息带「已送达队长 · 周期进行中」标记（闭合后随锚点改写自动消失）；会话徽标规则修正：进行中周期 →「运行中」（success，优先）＞ dispatch submitted →「验收中」（中性——队长职责周期内态不占用户待办）＞ origin=user submitted →「待验收」不变（spec §11 回归锁 8）
- 依据 spec §8 全节 + §11 回归锁 7/8；C3-T4 全链场景锁随 C4 收官补齐（见 C4 条目）

## [未发布] — 对话周期模型 C2（收尾层：回合守卫 / 汇总卡 / 问题包 / 恢复原语）

依据 spec `docs/specs/2026-11-22-conversation-cycle-model-design.md` §6（周期收尾规则——核心不变量）+ §7（守卫 3 次拦截行），实施计划 `.superpowers/sdd/2026-11-22-cycle-model-c2/`（五任务）；承接 C1 终审两 Important（I-1 注入中断后无恢复等待手段 → wait_chains；I2 回落派发吃防抖延迟 → 死流探活）。呈现层聚合归 C3，退役清单位 C4。

### 对话周期模型 C2
- **wait_chains 恢复等待原语**（7238bd72，C1-I1）：注入中断后队长对既有链恢复等待的纯确认原语——`executeWaitChains` 分派优先级（chainReceipts 缓存命中即返 + 消费 ack 防主进程补投唤醒 / bgHandles 终态收快照 / 同轮在等不重复注册 / interruptedChains 在册复用 waitForTaskReply——周期语境无 stage 超时 / 未知链 note 不整体失败防跨队长 ack 冒用）；迟到终态回执缓存（handleTaskReply 迟到路径写 chainReceipts，注册前已 settle 的链回执不丢）；全 settle 一并回注（隐式 all 语义）；单次 8 链上限 + 缓存 32 条驱逐
- **周期死流探活**（e54e93fe，C1-I2）：周期 open 注入回落派发**不再吃 8s 防抖延迟**（车道已消亡 = 死流，立即回落正常派发——用户消息不因周期挂起而迟达）；队长恢复等待纪律（prompt-hints 措辞对齐 wait_chains）
- **回合结束守卫**（e5399a32，spec §6 闭合不变量 + §6.3 三次拦截上限）：队长回合终局前同步查询主进程裁决（cycle-guard-query 内部事件 + cycle-guard-response child IPC，waitForTaskReply 同款 5s 超时 fail-open）——`cycle-guard.ts` 判定面（listUndecidedCycleChains 三态裁决：escalated 登记在册=合法终态 / registry in_flight / submitted 未验收 / waiting_human 未登记问题包 = 未决；拦截计数 (session,cycle) 键控连续 3 次；升级闭合登记表 + buildGuardInstruction 续跑指令）+ RouterService 路由（B2 身份校验 + leader 门 + 锚点/快照双源对账漂移仅 warn + 三分支：无未决 → natural 闭合放行〔主路径〕/ 有未决计数<3 → intercept 指令立即注入〔不走 8s 防抖〕/ 计数满 → 全部未决登记 escalated + endCycle('guard')）；endCycle reason 扩四值（natural/guard 闭合点在守卫响应往返内，不 steer 注入 cycle_ended）；cycle-context 通知携带链集快照（守卫门控与查询载荷依据，锚点为权威）
- **周期汇总卡 + 问题包锚点引用**（88f1d261，spec §6 汇总卡生成 / §8.4）：`cycle-summary.ts` 数据层——buildCycleVerdicts 逐链裁决（completed＞本周期升级登记＞failed/cancelled 归 rejected＞assigned 打回返工＞过渡态兜底 escalated 宁升人工不静默吞）+ insertCycleSummary 闭合即产卡（endCycle 四 reason 分支锚点 closed 前调用，幂等同周期 no-op；messages 原生 `cycle_summary` 行，body {cycleNo, variant, verdicts, conclusion, questionBundleRef?}，四变体 normal/user_ended/timeout/guard）+ getCycleSummary 读侧单一契约（载荷损坏 → null 降级）；questionBundleRef = 锚点行 rowid（有升级链时）与问题卡对账同键；endCycle b0 步 abort 前未决链收口登记（user/timeout 主路径，natural/guard 幂等复扫）；request_human 周期语境（open 周期问题卡自动带 payloadJson.cycleRef={cycleNo, anchorRowId} + contextNote「周期 #N 收尾」前缀——锚点引用落 payload 而非 task_id，messages 行无 tasks 外键可绑）；T3 评审两加固（守卫查询 leader 门 + 响应周期号错位丢弃不 resolve）+ escalationRegistry 周期号匹配 minor
- **收尾端到端回归锁 + T4 minor 三清理**：`electron/tests/integration/cycle-closing-roundtrip.test.ts` 四场景（①主链——3 链 settle → 守卫拦截 → 队长按指令 accept_task×3 → natural 闭合 → normal 卡（verdicts 三 accepted 与 lifecycle accept 记录逐链一致）+ 锚点 closed + 子进程语境清 + 零独立唤醒（system 行=锚点 1+汇总卡 1，PM task-config 恰 1）；②中断+wait_chains 组合——注入方向修正 → 决策轮恢复等待不重派 → settle 回注 → accept×2 → natural 闭合；③升级闭合——3 次拦截期间队长 request_human 登记问题包（带 cycleRef）→ 第 4 次 escalated → guard 变体卡 + 全链 escalated 登记 + questionBundleRef 指锚点 + 任务行保持 submitted；④恢复聚合闭合——挂起期 kill 队长 → 重启对账 → 唤醒重派（锚点追加 + 周期语境经 cycle-context 重建）→ 守卫列出跨重启已完链 → accept 聚合 → natural 闭合（中断链兜底标 escalated 如实呈现））。红绿对照：基线 e5399a32（守卫已有、汇总卡未落）上四场景守卫/wait_chains/恢复机器照常走完，汇总卡与 cycleRef 断言为断言级红——T4 增量断言清单在场景注释标明。minor 三清理：insertCycleSummary 两 SELECT 挪 try（整函数 fail-soft）+ 失败返回 {status:'failed'} 诚实语义（不再谎报 inserted）+ getCycleSummary verdicts outcome 三枚举逐条校验（部分损坏整卡判废，宁降级不造假——⑦a/⑦b 错误路径专项）；依据 spec §6-§7 + §11 锁 2 + C1 I-1/I-2 承接验收

## [未发布] — 对话周期模型 C1（执行层：同步派发 / 注入 / 中止 / 恢复）

依据 spec `docs/specs/2026-11-22-conversation-cycle-model-design.md` §4-§5（周期状态机 / 执行层）+ §7（设置），实施计划 `.superpowers/sdd/2026-11-22-cycle-model-c1/`（六任务）。§6-§8 属 C2/C3，§9 退役清单位 C4。

### 对话周期模型 C1
- **周期数据地基**（53943b01）：`cycle_anchor` 锚点行承载周期（messages 原生，零新表零新列——body JSON {cycleNo, taskIds, status}）；`cycle-state.ts` 四件套（insertCycleAnchor 会话内 MAX(cycleNo)+1 递增 / hasOpenCycle 查询失败自兜底 {open:false} / updateCycleAnchorStatus 幂等 / cycleTaskIds）；routeUserChat 周期判定接线（open 中用户消息走注入路径，Task 3 交付）
- **dispatch 周期化同步等待**（f0a2a70e）：周期语境（cycle-context IPC 通知入子进程会话表）下同步 dispatch 等待不武装 3/6min stage 超时——持续到 settle / 周期事件；首批判注册先于锚点落库的时序由通知回程扫描补挂覆盖；routeDispatch 派发时锚点（leader 首派落新锚点 + 同周期追加链 + followup 不落）；非周期语境（dispatch_bg / 无锚点）渐进超时零变化
- **挂起可中断注入**（06d6f5f8）：cycle-inject 注入通道（裁决 / 周期中用户输入共用）——注入型 steer（injectKind 第 4 参）到达即把挂起批 race resolve 为 `{"status":"injected","pendingChains":[…],"note"}` 标记，agent 循环自然进入下一轮 drain 注入内容后由队长决策（不造挂起体内嵌 LLM 调用的特殊机器，spec §5.3 裁定）；用户输入 8s 合批窗口（INJECT_DEBOUNCE_MS，同会话合并单发）；裁决投递改挂起回合注入（不落【需裁决】唤醒行不 systemKickoff）；注入失败回落正常派发（消息不丢）；双序竞态（inject 与 task_reply 同瞬）先到先处理语义锁死
- **队长常驻周期化 + 崩溃恢复**（b361384e）：hasWaitingDispatchWork 第二条件（EXISTS open 锚点 ∧ 本 agent 会话 leader）——周期存续期队长回合结束 releaseResident 不销毁；挂起期 kill 队长 → 锚点行在库周期不丢 → 重启对账（P1 机器）收口未完链 +【任务链中断】续派；ephemeral 收尾接入点（队长周期回合的生产形态）
- **周期中止与硬超时**（7787fe34）：`cycle-lifecycle.ts` endCycle 唯一闭合执行体（幂等门 → 在途链族三件套收口 → 队长 steer 注入 `{"status":"cycle_ended","reason"}`（cycleEnded 第 5 载荷字段，优先于 injected）部分结果语境聚合 → cycle-closed 子进程语境清广播（下一次同会话 dispatch 恢复 stage 超时——门禁锁）→ 锚点 closed）；IPC `cycle:end`；硬超时看门狗（锚点落库武装，settings `cycle_hard_timeout_min` 默认 60 / 0=关，迟到定时器经 hasOpenCycle+cycleNo 复核防误伤翻新周期）；boot 孤儿锚点收口（超时已过且无在途链 → closed，防 hasOpenCycle 永真退化）
- **端到端回归锁 + 收官加固**：`electron/tests/integration/cycle-sync-roundtrip.test.ts` 四场景（①周期同步——3 链并行单回合挂起，周期内系统行只 anchor 一条、零独立唤醒，全 settle 一次聚合 3 回执；②中途修正——挂起中注入 → 已 settle 链不受扰 + 挂起链 injected 回填 → 决策轮重派 → 周期继续，全程同一回合；③中止——endCycle 在途链收口 + cycle_ended 部分聚合 + 锚点 closed + 语境清 + 闭合后按约销毁；④恢复——挂起期 kill 队长 → 锚点在库 → 重启对账 → 唤醒经注入回落派发）。红绿对照：基线 15e6e0b2 上①为断言级红（锚点行不落/系统行计数 0）。加固两件（T5 评审）：门禁锁腿自判别（p3 按 doExecuteTool 生产解析 sessionCycleCtx 后透传）+ cycle-closed 走真实 child IPC 监听器（taskMessageListener 抽出为 createTaskMessageListener 工厂，main() 装配不变）；小清理（interrupt-ipc 返回类型收紧 CycleEndOutcome / cycleNo NaN 门 Number.isFinite / steer 注释缩进）；依据 spec §4-§5-§7 + §11 锁 1/3/4/5/6

## [未发布] — 调度线性化 P3（泳道呈现）

依据 spec `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md` §6（决议①⑤：泳道呈现），续 P2 分支实施（三任务，`docs/plans/2026-11-22-dispatch-scheduling-p3.md`）。

### 调度线性化 P3（泳道三层）
- **泳道地基**（dc607e26）：系统消息归属补齐（回执行/里程碑行带 task_id 落链历史）+ `session:onLaneStatus` 实时通道（pushLaneStatus：toolCalls/fileChanges 双计数 + phase 推导——active/queued/waiting_human/waiting_leader/standby/terminal，5s/链节流且值变化才发、phase 翻转即时，fire-safe）+ 进度分段全链退役（maybeEmitProgressSegment 生产端 + ProgressTimelineCard/groupProgressSegments 渲染端删除，旧会话分段行按 SystemEventCard 平铺兼容）+ dispatch 工具 `title?` 短标题（线协议透传，task.title = title ?? 截断简报，泳道/看板标题即短标题）
- **泳道分组层**（de004305）：协作会话按任务分泳道——顶层只留 用户/队长/里程碑（locate-message 顶层口径调整：链过程行非顶层）；LaneBlock 头部 = TaskChip + lane-status 状态行 + 展开/折叠，body = 链内消息（子 agent 行/回执行）；里程碑类【需裁决】【待验收】【任务链中断】保持顶层并带链入口 chip；无 taskId 旧行平铺兼容不回填
- **集成回归锁 + T1 评审清理**：`electron/tests/integration/lane-attribution.test.ts`——「生产端→推送→落库」一条线（settle completed → 回执自动送达行带 taskId + lane-status 推 waiting_leader 两段式待验收；needs_input 裁决 → 【需裁决】里程碑行带 taskId + waiting_leader；短标题带/缺省经 routeDispatch 落库硬截与回退）；agent-runner 中断里程碑注释改引现行范式（deliverChainResult/lane-status）、task.title 硬截 20 字（UI 展示上限）、dispatch schema description「缺省截取简报前 80 字」对齐实装

## [未发布] — 调度线性化 P2（裁决协议 + 验收归队长 + run 悬挂根治）

依据 spec `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md` §5（决议②：禁止子→用户提问）+ ba995fa8 悬挂实测诊断，续 P1 分支实施（六任务，`.superpowers/sdd/2026-11-22-dispatch-scheduling-p2/`）。

### 调度线性化 P2
- **裁决协议**（61add768 + 0199713b）：子 agent 新工具 `request_adjudication`（回合以 needs_input 收尾，task_reply body 换装 `{adjudication:{title,prompt,options}}` 载荷）+ `request_human` 对 dispatch 子 agent gating（origin 判定）；主进程 needs_input 裁决路由——链不进 done（in_flight + outcome='needs_input' + 心跳判死豁免）+ run/task waiting_human + **不建 human_requests 行**（队长不是 human）+ PM 直投【需裁决】系统行并 systemKickoff 唤醒队长拍板；旧格式 payload（无 adjudication 结构）维持旧行为（question 用户卡，存量链防御）
- **队长代问**（ae44a260）：`request_human` 增可选 `relatedTaskId`（显式绑链落 task_id 列）与 `contextNote`（队长加注落 payloadJson）；用户卡片渲染任务 chip + 加注引用块
- **验收归属队长**（7cee5561）：origin='dispatch' 的 submitRun 不建用户验收卡，改投 PM【待验收】唤醒；新队长工具 `accept_task` / `reject_task(reason)`（打回走既有 rework run 模型）；用户验收卡仅保留给 origin=user
- **run 悬挂根治**（82e9e5e7 + 2c2b1ff9）：run 孤儿扫描（dispatch running 无 pending 请求且 15min 无进展 → interruptRunForRestart + PM 里程碑，根治 ba995fa8 悬挂形态；message_events 活性交叉防健康长跑误收）+ 裁决等待 30min 双通道超时提醒（PM 再催 + 用户顶层里程碑，消息行判重）+ 回执闸拦转等待（completed 回执遇未决人工请求转 waiting_human，不再 warn 丢回执）+ 验收权限机械闸（执行 agent 不得自验收 / origin=user 任务 agent 不得代答）+ executor 对 dispatch assigned 行让位（续派上下文归 PM followup，配额续跑标记行豁免）
- **端到端回归锁**：`electron/tests/integration/adjudication-roundtrip.test.ts`——一条用例走完「dispatch 建链 → request_adjudication → PM【需裁决】→ 队长 followup → 子 agent 原 runtime 常驻复用续跑 → 提交 → PM【待验收】→ accept_task → completed」全链（真实 RouterService/桥/账本/lifecycle/AgentRunner/runTaskChatLoop），全程零用户卡；等待期常驻（resident 表 + kill 拒绝）与交付后按约销毁双语义一并锁死

## [未发布] — 调度线性化 P1（dispatch 判死收敛 / 常驻 runtime / 结局分层）

依据 spec `docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md`，实施计划 `.superpowers/sdd/2026-11-22-dispatch-scheduling-p1/`（9 任务，S00971840 实证取证驱动）。

### 调度线性化 P1（止血）
- runtime 任务期常驻（per-agent waiting 判定 + WarmPool resident 表 + 15min 子进程自杀兜底）
- 判死收敛：exit(0) 不再误判任务失败；failed 仅 infra 四类（crash/heartbeat/handshake/provider）
- task_runs.outcome 八值结局分层（迁移 086）；budget_exhausted 独立结局
- 启动对账新语义：重启中断可续派（里程碑提示队长 followup），waiting/paused 原样保留
- 依据：docs/specs/2026-11-22-dispatch-scheduling-linearization-design.md（S00971840 实证）

- **第一回归锁**：`electron/tests/integration/dispatch-race-regression.test.ts`——S00971840 18:02:47-18:03:23 竞态双侧重放（红绿对照：基线 1403866a 上 tasks.status='failed'、run 无 outcome、无中断里程碑、答复 'stale'）；配套迁移 086 末位哨兵自 085 测试移交

## [未发布] — git 工具域退役（bash 全量放行）

- **git 工具组下线 + bash 放开 git 操作**：git 专用工具组（repos/status/diff/log/show/add/commit/branch/checkout/stash 共 10 工具）整体退役——工具面只覆盖安全子集（reset/revert/push/merge 等永远补不全），通用操作不应被特定工具组封顶；git 全量操作改经 bash（黑名单移除 `git commit` 拦截条目，命令级审计兜底）。**GitPolicy 整体退役**（commit 校验器 / gitPolicy IPC / preload 桥 / GitPolicySettings 组件 / types 类型，随 11-09 设置面板下线彻底收官；`git_policies` 表保留不读写）。存量配置残留 `git_*` ref 由 capability-merger 静默丢弃（零迁移）；builtin Momo 行 default_tools 按处方追加迁移 **085**（72 → 62 项）；`general-assistant.yaml` 去 10 个 git ref。git 仓发现（discoverRepos）与工作区 init 保留（变更账本多仓基线 / workspace 初始化在用）。未来 git 最佳实践走 skill / GitHub MCP 形态（marketplace），本次纯减法。

## [未发布] — git 工具域退役 + 插件审批跨节点桥接 + 远程交互矩阵（alpha.75）

`2.1.0-alpha.75`。alpha.74 之后 7 个提交（跨节点 T-063~T-070 实测修复为主），新增迁移 **085**，协议不变（仍 pin v0.7.7 / 1.14.0）。

- **git 工具域退役**（392f40ce）：git 专用工具组（repos/status/diff/log/show/add/commit/branch/checkout/stash）整体下线——通用操作不该被特定工具组封顶；git 全量操作改经 bash（黑名单移除 `git commit` 拦截，OS 沙箱 / 环境变量白名单 / 命令级审计三道既有防线覆盖）。**GitPolicy 整体收官**（commit 校验、`gitPolicy` IPC / preload / 设置面板 / 类型全退役，`git_policies` 表保留不读写）；迁移 **085** 迁 builtin Momo 的 `default_tools` 引用并交接末位哨兵；留存配置残 `git_*` ref 由 capability-merger 静默丢弃（零迁移）。保留 `discoverRepos`（变更账本多仓基线）与 `initGitRepo`（工作区初始化）
- **插件工具级审批跨节点桥接**（e7637529，T-065）：db-pro 写 / 脚本两段式审批（`humanGate.create`，kind=tool_gate）此前只推本地面板、不过 intervene 桥——headless 执行节点无人可批、发起方收不到，agent 只能反复追问。修复：create 落行后与 `requestHuman` 同源外发 `emitRemoteIntervene({request_created})`，发起方面板直接出工具授权卡，批准经 hub 回流放行
- **tool_gate 答复未消费兜底唤醒**（67823b6f）：`handleToolGateAnswer` 返回消费布尔（db 载荷 / 畸形 / 未识别决策 = false；沙箱在途授权 = true 防双驱动）；未消费则复用 `humanAnswerKickoff` 注入【人工答复】并派发新回合（与 question/manual_action 同链）——修 db-pro 两段式批准后会话僵死、需手动「继续」的问题
- **远端会话帧流三连修**（07b65d92，T-066/067/069/070）：①帧聚合行读取改**尾部窗口**（原升序头窗把超限会话尾部事件永久排除，导致二轮断流）；②tick 增量与未终态长帧重读冲突——深帧重读窗放大到「帧首 → 游标 + 余量」（原 100 事件截断致正文永 streaming 半截）；③同一消息被工具间隔开的多段按工具边界**分段聚合**（段 n 带 `#n` 后缀，段首段末正文行，final 不占位；final 与拼接不一致时退化单帧全文保留权威兜底）
- **启动恢复卡排除跨节点外派行**（5b0e4ecb，T-063/064）：外派行（`delegation_role='out'`）执行 agent 在远端，本地 resume 必定解析失败——中断候选补第二排除（承接行 `in` 照常候选）
- **远程交互矩阵六项**（4b17d25d，`.omo/previews/2026-11-20-remote-interaction-matrix.html` Q1-Q9 拍板）：①四类卡统一吸底骨架（卡头固定 + 内容区内部滚动 + 动作行恒可见）；②有 pending 人工卡时 steer 降权折叠（语义文案区分「回答」vs「注入指令」，点开可用）——治双输入框同屏混淆；③`manual_action` 主输入位升级多行结果文本域（随「已完成」带回正文）——治代答闭环断裂；④pending 期不再写消息流里程碑（消「有文字无按钮」错觉），代答成功写「已回答 kind「title」」留痕；⑤折叠行文案随②；⑥列表状态点三层互斥（等待人琥珀 > 执行中绿脉冲 > 未读蓝点）
- **文档**（7431b65c）：db-pro A/B/C 三期设计与实施计划归档

## [未发布] — abort 贯穿在途工具 + 插件工具粒度授权 + 循环任务治理（alpha.74）

`2.1.0-alpha.74`。alpha.73 打包后的修复与治理批（17 提交），无协议变更（仍 pin v0.7.7 / 协议 1.14.0）。

- **abort 贯穿在途工具**（9637146/1c8abe1a/8ca1fb04）：停止按钮原只中断 LLM 流，在途工具调用无人管——新增 signal 快速路 + 5s 强杀保底，合流 `end(interrupted)` 落库 `aborted` 且 runner 确定性收尾；中断退出合流 `tool_result`（防悬挂的 tool start 让后续回合永久等待）
- **插件工具粒度授权**（13f1bdca/00b71129/92fd60b0）：授权匹配键由「插件」改「工具名」——修复 db-pro 精确授权失效（授权/装配两侧口径分裂）；`grantedPluginTools` 经 `AGENT_CONFIG` 透传，loader 逐工具收敛 defs/handles（防粒度放大）；spawn 按工具名粒度装配，known 域同源一次实例化
- **循环任务治理 D8/D9/D11**（aceb09d6）：实例自动归组、归档区链聚合、验收策略、会话复用；新增迁移 **084 `recurrence_chain_root`**
- **会话可见性三修 D10**（ca0b6937）：会话列表执行中/未读标识、恢复卡防误报死锁逃生、远端面板贴底
- **任务会话形态按执行节点分辨 D1-D6**（e98d6c8b）：「执行节点 = 委派节点」判定 + 两段式闭合保障
- **composer 草稿仓**（75a6a808/64c9809a/dc77c547）：`RichComposer` 增 `onSegmentsChange` 全量回调；输入框切面板/切会话草稿不再丢失（草稿提升模块级仓：挂载恢复 / 卸载存稿 / 发送失效），steer 输入框接入同一草稿仓（重挂载恢复、切会话不串稿）
- **镜像插件三连修**（b73070a7）：发布包携带 npm 依赖、发布/安装版本一致性校验、目录事件不再丢弃
- **资源与检索**（5abae445/3d86b420）：`resource_list` 暴露插件工具清单、技能写入入参报错可行动化；`grep`/`glob` 加墙钟预算与候选上限，忽略集补 `target`/`logs`（大 workspace 不再无限遍历）
- **插件 UI**（bf8f890e）：面板图标白名单补 `database`（db-pro 活动栏与页头用数据库图标）

## [未发布] — 验收裁决 UX 重构（三动作 / 裁决权收敛 / 续作 run / 协议 1.14）+ 跟踪会话面板直连

`2.1.0-alpha.73`。依据 spec `docs/specs/2026-11-18-acceptance-decision-ux-design.md` + 实施计划 `docs/plans/2026-11-18-acceptance-decision-ux.md`（跨仓：hub v0.7.7 / 协议 1.14.0）。

- **三动作裁决卡**（a8bb98fa/b053b288/641b7d75/4df96eb9）：验收卡改为「继续 / 完成 / 驳回」三动作，交付说明走 MarkdownBody + 长文折叠，长交付卡改吸底动作区（交付区内部滚动、裁决按钮常驻）；执行方侧只读卡；卡片标题统一「第 N 轮交付」+ 镜像截断标记
- **裁决权三层收敛**（dd12891a）：`canDecide` 投影 + 执行方 IPC 守卫，避免执行方自裁
- **待裁决期单一输入口**（641b7d75/4df96eb9/6320513c）：补充指令框在待裁决期禁用并改由验收卡独占决策；执行方不再渲染补充指令框（死输入框）；`task.steer` 在待裁决期拒绝（防与验收单脱节的僵尸回合）
- **续作 run 单点写路径**（44ec1b57/58718702/d4579979）：`acceptAndContinue`（run accepted + 续作 run N+1）、任务 `submitted → in_progress`、run trigger `'continue'`；新 IPC `task:continue`（本地直连 / 委派远端先行），preload 与类型两端同 commit
- **跨节点验收继续（协议 1.14.0）**（bbfab3c0/848a603b）：hub `task.continue` / `task.continued`；worker 消费 `acceptAndContinue` + 要求注入 + 停靠出清；上报结构化 `deliverable`，旧版降级保留 files/artifacts
- **满屏查看**（8835d8c2/2d27415c/a15582b3）：验收卡右上角切换满屏（V1 覆盖流域）+ Esc 还原，满屏取消折叠；展开确认行补底部内边距
- **跟踪会话面板直连远端内容**（3b1488e3/ef30f1e9/c4576e15/3280e4e8）：`RemoteSessionPanel` 面板体——帧流与镜像里程碑穿插时间线；MiddlePanel 生命周期挂会话选中，退役独立视图态与 `RemoteSessionView`；看板/详情「进入会话」统一收敛为选中跟踪会话，移除 `RemoteSessionEntryButton`
- **面板与镜像修复**（6135b7b4/353e5df8/e555a7f8/7abfeb85/55b1888d/87066c53）：面板布局溢出（footerSlot 序、根 min-h-0/overflow-hidden、正文复用 MarkdownBody）；open() epoch 竞态守卫 + resolve-null miss 占位重试；`ensureTrackingSession` 新建后广播 `session:listChanged`；`delegation-sync` 镜像翻态经端口注入 emit `task:runChanged`；intervention 镜像调用补 `withRemoteSegment` 第三参
- **协议与提示**（9e2999e9/69b4bdac/f09c7795）：pin `momo-hub-protocol` v0.7.7（协议 1.14.0）+ 1.14 面形状锁；本机协议版本过低时给人话升级提示；lint 清零

## [未发布] — db-pro 数据库插件（宿主扩展面）

`2.1.0-alpha.72`。特性合入：db-pro 插件（独立仓 `../momo-plugin` @ feat/db-pro）+ 宿主四处配套。设计依据 `docs/specs/2026-11-17-db-pro-plugin-design.md`，实施计划 `docs/plans/2026-11-17-db-pro-plugin.md`（19 任务），验收报告 `.omo/qa-reports/2026-11-17-db-pro-e2e/report.md`。

- **插件侧**（momo-plugin @ feat/db-pro，单测 83 + 四库 docker 集成 24 用例）：agent 工具 `plugin:db-pro/*` 11 个（list_connections / list_schemas / list_tables / list_views / describe_table / list_columns / get_ddl / query / explain_query / write / write_status）；引擎子进程 `node --openssl-legacy-provider`（Spike #0 定论 L2——Electron 内嵌 Node 无 legacy provider，含 NODE_OPTIONS 变体实测）；四驱动全纯 JS（mysql2 / pg / oracledb thin 12c+ / dmdb）；只读 SQL 校验器（首词白名单+禁多语句+拒锁，35 用例穷举）；写两段式状态机（human-gate + write-log.jsonl 幂等，重启恢复）；达梦特化（lastExecInfo.explain 解析 / BigInt 对象包装 valueOf 解包 / CLOB fetchAsString / connectString 须 dm:// URL——集成实测仲裁三项）
- **宿主 humanGate ctx 注入**（fb95bc04/aca242bc）：`PluginServiceCtx.humanGate`（create 落 kind=tool_gate 行 keep_waiting + human:changed(inserted) 广播；status 投影含 payloadJson）——沿 execSandboxed 注入先例，db-pro 先行消费者
- **宿主 tool_gate db 载荷贯通**（b6f64809/faf20ce3）：答复路由旁路 db 形态（无 dirs 可授，消费方为插件 service 轮询）；孤儿回收豁免 db 行（不属沙箱内存注册表生命周期——误扫致 pending 写批准静默失效）
- **宿主面板 db 卡渲染**（a2de8050）：ToolGateBody db 分支（`{opClass} 写请求 · 连接 {name}` + SQL 命令块 + 仅 允许本次/拒绝 两键——数据写不可逆，无会话级豁免）
- **宿主估算层加固**（d426a49b）：estimateTokens 容忍 undefined（零参工具 arguments / def inputSchema 合法缺席——此前首个零参工具即崩 runChatLoop）
- **E2E 真机验收**（glm-5.3-flash 驱动，21+ 工具调用）：mysql+达梦只读链路 ✓、DDL/DML 两段式批准真库落数 ✓（`[[1,"e2e"]]`）、拒绝路径数据不动 ✓、kill -9 引擎 1s 退避重启恢复 ✓；验收期发现并 TDD 修复 4 个 P0（inputSchema 契约 / sessionId=roomId / inserted 广播 / 孤儿回收）
- 已知项：Oracle 集成分支待镜像拉取完成补跑（container-registry 断流，E2 在案）；隔离跑未签名二进制下 sensitive 配置 keychain 重启回读不稳（E1 在案，打包签名版复测）

## [未发布] — 审查打磨批 + D7 死锁修复（hub 0.7.4 安全收口配套）

`2.1.0-alpha.71`。来源：alpha.70 打包后的全面审查（MINOR 项清偿）与跨节点真机复现 D7 死锁。hub 侧同步 0.7.4（ws 信封 1MB 上限 / intervene options≤32 / payload+options 合并 64KB 预算），协议仍为 1.12.0，studio 协议 pin 保持 v0.7.3 不变。

- **D7 全链死锁修复**（dfe5946a）：D5 期的 `delegation_id IS NULL` 派发闸门把 peer 草稿承接行（`role NULL` + `delegation_id` 空 + 已指派三目标）一并排除——1.10.0 `superviseDrafts` 依赖 executor 快路径「安排即启动」推进 `in_progress` 才能接管上报，闸门误杀后承接行 `assigned` 无人驱动、hub 账本停滞（真机 T-009 死锁 2 分钟+）。判向闸门改 NULL 安全复合条件（排除 `out` 恒置 + 排除 `in` 且真值 `delegation_id`），保住 peer 承接行与 P1 4c 裁定的 `in` 降级形态；SimHub peer 场景直调 `startRun` 掩盖缺线（与 D5 同型）改由 executor 真实路径 4 用例回归锁封堵
- **startRun 竞态 emit 实际态**（ffdfecfb）：竞态兜底路径原硬编码 `'running'`——raced 返回 `waiting_human`/`submitted` 时推错瞬态；改按实际 `run.status` 推送
- **打回上限分支收口**（ffdfecfb）：`handleTaskRejected` 返工上限分支 early-return——`rejectTask` 内部 `failRun` 终结后不再起 rework run（原 `startRun` 抛错被外层吞，日志误报「事件丢弃」，里程碑出清已落账、终态一致仅日志误导）
- **多未决等人体保持**（ffdfecfb）：`resumeFromWaiting` 增 `countPendingNonAcceptance` 守卫——一回合双问答其一时任保持 `waiting_human`、答复注入与 kickoff 照常，末答清零后恢复（§5.1-3 对 `resumePaused` 语义不变）
- **镜像写收敛**（ffdfecfb）：桥内提交镜像直写 `updateTask` 收敛到 `authoritativeReset` 原语（T15 白名单豁免单点承载；delegation-sync 渡 ports 直写系隔离锁裁定形态不动）
- **lint 清零**（ffdfecfb）：unused-vars 全清（excel / task-tools / bridge / session.ipc / hub-install / human-answer-inject / preload / CreateTaskDialog.test），`pnpm lint` 双 workspace 0 error
- **文档回填**（7c8adee4）：spec §16 十条验收标准逐条回填证据；§8.1 账本转换表补 legacy 边注（与 `DELEGATION_TRANSITIONS` 实际边集差异显式化）；上限可配 1-50 同步；AGENTS.md 补任务生命周期 v2 架构要点与关键文档
- **hub 0.7.4**（153b399）：ws 信封 1MB 上限 + `intervene` options≤32 + payload/options 合并 64KB 预算（拒绝路径 0 字节放大攻击面）
- **测试**：electron 6376 + renderer 3642 绿（D7 后基线 6371 +1 D7 +1 双问 +3 计数）；双 typecheck 0 error

## [未发布] — 任务生命周期 v2 P2（跨节点 · hub 1.11）

`2.1.0-alpha.69`。依据 spec `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` §7.3/§8 + 实施计划 `docs/plans/2026-11-14-task-lifecycle-v2-p2.md`（21 任务双仓 SDD，hub 仓 v0.7.0 已发 tag）。P1 本地闭环的跨节点半场：主从组发起方代答、外派两段式提交/验收/打回、平行组零转发、断线对账。

- **hub 仓 0.7.0（协议 1.10.0→1.11.0，tag v0.7.0 已推）**：`submitted` 账本态（六条新转换边）+ 迁移 v10（delegations run_no/submitted_at/accepted_at + delegation_interventions 表）；四新 RPC——`task.intervene`（worker 干预上报幂等落行 + lf 定向事件/peer 中性进度零泄漏 + 发起方低版本降级）、`task.answer` 双向结构化（原子 first-wins + peer 发起方 forbidden_responder + interventionAnswered 对端事件）、`task.accept/reject`（发起方 by_node_id 单点权威 + 打回 run_no 递增）、`task.interventions` 对账（两端可查 + 投影完整还原）；report submitted 接入（runNo 透传 + deliverable 通道）；中性进度 lastSeq 定约 0；版本门三态矩阵——全量 421 测试绿（基线 360）
- **studio worker 侧桥（6f0ee9bb + a8e73337 + 1241c51f + e598aa48）**：request_human/tool_gate → task.intervene 桥（子进程第三通道经 child 消息泵转发 + 旧版本降级本地等待，降级原因落会话 delegation_milestone）；submit_task → report submitted；interventionAnswered → 本地答复统一路由（幂等收敛）；accepted/rejected → 本地终态与返工 + S2 停靠项出清
- **发起方镜像与跟踪会话（355df08b + 666101fc）**：submitted/intervention 镜像行（UNIQUE(origin_node_id, remote_id) 幂等 + run 懒建首达即 submitted）+ 里程碑判重；委派跟踪会话三入口幂等单源（首派/重派/boot 回填）+ 服务端只读闸（终审遗留清偿）+ 代答路由（镜像行 → hub task.answer；accept/reject 先本地后远端；peer 双层防线人话拒+中性卡）
- **对账与收口（2a5f67b1 + 4d4f6b72）**：断线重连双侧对账幂等收敛（worker 补应用/发起方补镜像+收敛不注入）+ tool_gate 单入口化（SandboxNotice 退役）+ write-blocked emit 补发；P1 降级守卫移除——四象限版本门（hub × worker，未知保守缺省），双端 ≥1.11 启用跨节点两段式
- **渲染与合同（19f75ed2 + 3081d731）**：协议 pin v0.7.0 + inferHubStatus/RemoteViewPane 状态域补全；八态完整化（submitted 待验收 accent/interrupted 离线徽标/waiting lf-peer 视角分流）+ 工作站徽标（镜像落库经组清单解析 boundWorkspaceName，执行方 remote 键落库前剥除防伪造）+ hub 侧预检黄字「任一侧」
- **SimHub 契约（b16cc814）**：四场景全链编排（lf 提交验收/reject 返工 runNo 透传/peer 拒答+验收/断线重连幂等计数）+ hub:taskList 投影透传锁——electron 全量 6308 绿 + renderer 3593 绿 + 双 typecheck

## [未发布] — 任务生命周期 v2 P3（打磨期）

`2.1.0-alpha.70`。依据 spec §14 P3 行 + 实施计划 `docs/plans/2026-11-15-task-lifecycle-v2-p3.md`（14 任务 SDD，hub v0.7.3〔协议 1.12.0 task.steer〕已发 tag）。

- **票据清偿**（b2d72c6/084fd2f5/a2625161）：hub submitted UPDATE 自封口 + intervene payload 64KB 上限；镜像 RPC 放大收敛（lf workstation 短路 + 对账轮内缓存 + await 化防缓存 miss）；presence 注入化 + workstation 按组精确 + 「running+runNo==local no-op」断言
- **返工上限可配**（27827d0a）：effectiveMaxRuns kv 1-50 缺省 10（隔离锁裁定：kv 落 lifecycle-runs——hub 域 import 被子进程隔离锁禁）+ 设置页任务小节
- **task.steer 指令通道**（hub aa782e4 协议 1.12.0〔minor=12 独立门槛〕+ studio f8607861/6790ed9b）：发起方 by_node_id 单点权威 / peer 允许（任务指令非人工请求转发）/ 账本零迁移 / worker 离线拒；worker 侧骑 steer 分流注入（**RF 勘误：systemKickoff 无排队会开并行 ephemeral 回合撕裂在途流——弃用，非 kickoff 注入经源码证实**）+ 窗口去重 + 发起方入口（浮层/里程碑即时反馈/离线人话）
- **远端会话只读抽屉**（682c5d55）：跟踪会话「查看远端会话」→ 右滑 420px 只读流（实时/断开徽标/加载更早/新入高亮）——零协议改动复用 view.*（**勘误：TaskRecord 无 sessionId——改 taskList 账本反查 + viewSessions 标题匹配**）；真机实证跟随返工 run#2
- **请求吐司**（589bb6f0）：右下 NoticeStack 同位（会话去重/点击直达/临近超时预警/6s 消散/溢出计数）
- **打磨**（db9bcf3f+95f26804）：待验收文案统一短版 + 详情委派副标 CONTRACT 形态
- **E2E（双实例真机，任务 D/E/F）**：打回返工全链 PASS——**发现并修复 P0 D5「打回重驱缺线」**（616760b1：worker 域自动 rework run + 理由注入 + executor 域排除委派行；S4/F1 测试直调 startRun 掩盖生产缺线，S2 评审预警的路径不一致真值钉死）+ 复验全链（B 自动 run#2/抽屉跟随/hub done|2 三方 completed）；steer 冒烟与 peer 真机晨间补测（三层测试锁在身）
- 全量：electron 6371 + renderer 3642 绿；hub 442 绿

## [未发布] — 审查修复批次：D1 确认卡闭环 / file-io symlink 防线 / 异步令牌守卫

`2.1.0-alpha.67`。alpha.66 打包后的审查与真机冒烟跟进批（九提交），无新增功能面，全部为缺陷与防御性收口。

- **能力确认卡不自动关闭 D1 闭环**（9e9a775f + 21c65318）：允许裁决已受理落库但卡与遮罩滞留。先按「invoke 回包丢失」做乐观消卡（点击即清 pending，IPC 明确 reject 才恢复本卡，新请求顶上时不覆盖）——保留为防御；后续法证确认真因是 QA mock-llm 按 `includes('改能力')` 永久命中历史消息导致二次 tool_call（非产品缺陷），据此更正原假设；确认卡 meta 增请求短码（requestId 前 8 位）区分连续请求
- **file-io 桥囚禁叠加 symlink realpath 防线**（4254c6cc，审查 M1）：纯字符串 `isInsideDir` 可被工作空间内 symlink 绕过（文本在内、realpath 在外）。修复为命中后过锚点防线——最近存在祖先 realpath 必须仍落工作空间 realpath 内，根缺失 fail-closed；八例回归锁（外指读写据 / 外指目录拒 / 内指放行 / 环拒 / 悬链写拒 / 新建放行 / 删根全拒 / 既有语义保持）
- **启动期排队时序收口**（7786743a）：flush 逐条 await 期间新消息不再走直路由（防超时队内更早消息的同会话顺序倒挂），改 while 循环按序消化；isBundledRuntime 二修——改按 resourcesPath 布局判别（`MOMO_RUNTIME_CHILD` 哨兵与 forks 池测试进程撞语义，曾误判 8 文件 15 用例）
- **renderer 异步与竞态**（0a271eaf + 9c0fa80c + 25571424）：ProviderStep `fetchSeq` 令牌守卫三个远端异步（慢回包整包丢弃含错误分支）；session.store pendingDispatch 代数守卫（invoke 回包与 event 推送跨通道无序，旧快照不覆盖新占位）；TaskBoardView 防抖镜像改过滤 ref + ws 切换单次拉取（消除双拉与旧过滤闪烁）；preset 换 key 清陈旧远端列表；onboarding 校验/连接错误随字段编辑即时清
- **防御与体验小修**（7786743a + 0a271eaf）：确认档位判定单源化（hasCapabilityAdditions 下沉 resource-ops-delta，防新增类别静默绕过确认门）；probeModels 记 host 留痕（审查 M2）；FileIoSettingsPanel 保存失败回滚乐观 UI + toast；useClampedMenuPosition 增 ResizeObserver 重钳制；formatHHmm 下沉 lib/time
- **测试**：新增 electron bundled-runtime 矩阵锁、file-io symlink 八例、排队顺序回归锁；renderer time / use-clamped-menu-position / session.store 代数守卫；补 Windows 排队提交的 mock 面隔离（App / latch / router-leader 逐用例清队列）

## [未发布] — 任务生命周期 v2 P1（本地闭环）

`2.1.0-alpha.68`（远端 alpha.67 打包批次并行占用，本批顺延）。依据 spec `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` + 实施计划 `docs/plans/2026-11-13-task-lifecycle-v2-p1.md`（25 任务分派 + 逐 commit 独立评审）+ 消费面矩阵 `.omo/feature-matrices/2026-11-13-task-lifecycle-v2.md`。来源：完成语义两段式改造——agent 只能「提交」，完成必经人工验收。

- **三表与回填**（4f318b04..51196227）：migration 081 三表结构——tasks 增五列（current_run_id / submitted_at / accepted_at / delegation_role / auto_accept）+ task_runs（执行尝试读写单点）+ human_requests（人工请求持久化）；082 存量回填（in_progress 补 run#1、dispatch 簿记行自动验收）；状态机 v2 新二态 waiting_human / submitted（2117da07）——in_progress→completed 直写边删除，完成必经验收（两段式：agent submitTask → 人工 accept/reject）
- **写路径收敛**（cbe2f049..72b1af42）：任务状态写入收敛至 lifecycle-runs 服务单点（§9.3 十处逃生门收口——task-tools / move / agent-runner 等直写改走 submitRun/failRun 投影），运行时断裂窗口关闭后 electron 全量 6147/0
- **人工请求域**（4b19683a + 7920c090 + 135ed9a1 + 72d5232a）：四类请求（tool_gate / question / manual_action / acceptance）+ 原子答复 answerHuman（stale 防竞态）+ 【人工答复】系统消息注入；超时 sweeper 五策略（deny_and_wrap / keep_waiting / escalate / fail / cancel，markExpired WHERE pending 原子守卫 + per-row catch 防毒行饿死）；写授权卡持久化为 tool_gate 人工请求（双写 + 答复驱动授权 + 孤儿回收）
- **agent 工具面 v2**（8374724a）：新工具 request_human（人工请求发起）与 submit_task（提交交付物）；complete_task 改提交语义（提交即转 submitted 待验收，不再直宣告完成）
- **IPC 与会话面**（f9d585dd + d376dfa2）：任务生命周期 IPC（submit/accept/reject/runs + human 命名空间 + 推送装配）；SessionSummary 生命周期字段 + 活动任务会话删除守卫
- **看板与详情 UI**（18c74d2e + fa2bad7f + f08374ad + 9ba86ce9）：看板七列（新增等待中 / 待验收，预览合同 `.omo/previews/2026-11-13-task-lifecycle-{session,board}.html` 落地）；move 打回理由校验与验收路由；详情执行尝试时间线（run 状态圆点 / 触发徽标 / rejected 显打回理由 / accepted 显交付摘要）+ 验收 / 打回操作（返工上限：run 数达 10 拒绝再启动、超限打回任务转 failed）
- **会话请求面板**（86e9b4de + 917f1a8d + 94afe03f）：composer 上方唯一行动入口——四类人工卡 + 验收卡（同 kind 换卡状态隔离回归锁）；注意力徽标 + 待处理分区 + 跟踪会话只读态（只读闸落 MentionInput，连带消除附件导入与拖放旁路）
- **P1 外派降级守卫**（ff840bbe）：delegation_role 双写 + auto_accept 强制 + executor 本地过滤（外派行不经人工验收闭环，P2 authority 接管前降级保真）

## [未发布] — 启动期消息排队与占位气泡 + agent 子进程打包启动崩修复

`2.1.0-alpha.66`。来源：用户 Windows 打包版实测两症状——启动后 ~40-60s 内发消息 agent 不回复；alpha.63/64 起发消息直接 `runtime 退出 code:1`（WarmPool 全灭）。

- **启动期消息排队 + 占位气泡**（fd05331f）：RouterService 未就绪窗口内消息只落库不派发、日志仅一条 warn，UI 零反馈，体感「agent 不回复」。主进程 im/session-service 增待派发队列（上限 50）+ 新 IPC `session:pendingDispatch`（sessionId/count/timedOut/agentName/iconEmoji）——router 缺失时入队而非丢弃；就绪后 `flushPendingDispatches()` 按入队顺序补派发（单条失败只 warn 不阻断），完成推 count=0 清占位；超 60s 未就绪推 timedOut，UI 转红提示可重发（消息不丢）。renderer 新增 PendingDispatchBubble + session.store `pendingDispatchBySession` + MessageList 底部渲染；preload/types 通道契约两端同 commit
- **占位态拉取通道补齐**（a2ecf07b）：入队事件早于窗口 ready ~0.4s（启动期首条消息典型时序）时推送无窗口可发，占位气泡永不出现——session-service 增 `listPendingDispatchStates()` 快照（pendingTimedOut 集合可还原超时红态）+ 拉取式 IPC `session:pendingDispatches` 与推送互补；store 在订阅挂载与切会话时各补拉一次（覆盖式，顺带清 flush 后残留）
- **agent 子进程打包启动即崩修复**（f3f9b99b）：hub/index.ts 顶层 `import { BrowserWindow } from 'electron'` 经 capability 接线进入 runtime 子进程静态依赖图，打包 asar 无 electron npm 包 → boot 即 MODULE_NOT_FOUND → WarmPool 全灭（alpha.62 未触发是因当时接线尚未把 resource-ops-bridge 拉进 require 图）。五处（hub/index、panel-sync ×2、hub-install、changed-emit）改 `loadElectronApis()` 惰性取用；回归锁重写为从 runtime-entry.ts 真实遍历静态依赖图，断言零 electron 运行期依赖
- **测试隔离收口**（c9d00e8d）：排队链路落地后补 mock 面——App / OnboardingWizard.latch 补 onPendingDispatch、router-leader 待派发队列逐用例清空，消除跨用例串扰

## [未发布] — ABI 统一：electron 测试跑在 ELECTRON_RUN_AS_NODE（单 ABI 稳态）

`2.1.0-alpha.65`。来源：用户需求（Windows 兼容机 agent 配置固定一套，不再 Node/Electron 来回 rebuild）。

- electron workspace `test` 脚本改经 `scripts/test.mjs`：ELECTRON_RUN_AS_NODE=1 下用 Electron 二进制跑 vitest——better-sqlite3/keytar 与 GUI/打包共用 Electron ABI（149）；renderer 套件保持 Node ABI（canvas prebuild 137，不加载 bsq/keytar）——两套各固定、零切换
- 适配三处：打包态判定收敛 `util/bundled-runtime.ts`（isBundledRuntime——RUN_AS_NODE 下 resourcesPath 误判修复，catalog/agents/skills 三资源根共用）；sandboxed-exec ENV 白名单透传 ELECTRON_RUN_AS_NODE（spawn execPath 保持 node 模式，防 GUI 挂起）；plugin-hook-bridge 计时断言容差 200ms（Electron timer 提前唤醒）
- 验证：electron 5984（ELECTRON_RUN_AS_NODE 全量绿）+ renderer 3469（Node）+ typecheck 双过；AGENTS.md 陷阱表同步新稳态

## [未发布] — 首启引导体验优化（Onboarding UX Overhaul）

`2.1.0-alpha.65`。依据 spec `docs/specs/2026-11-13-onboarding-ux-overhaul-design.md` + 实施计划 `docs/plans/2026-11-13-onboarding-ux-overhaul.md`（12 任务 TDD）+ 双路线走查（16 截图，`.omo/qa-reports/2026-11-13-onboarding-walkthrough/`）。来源：用户实操反馈 3 条（模型手输/预设列表固定/跳过后空态突兀）+ 隔离走查观察 9 条。

- **T1 模型列表动态拉取**：新 IPC `provider:probeModels`（未落库先拉 /models、平台头分派 openai=Bearer/anthropic=x-api-key、10s 真中断、200 截断、零副作用）；向导三形态接入——custom 手输↔下拉三态（「手动输入…」回退）、preset「获取最新模型」远端+预置去重合并（供应商上新即刻可见）、existing「刷新模型」（fetchModels 通道）；顺带修正 fetchRemoteModels 对 anthropic 平台一律 Bearer 的 401 缺陷（共享底层抽取）
- **T2 WorkspaceGate**：跳过引导/0-ws 且非 pending → 独立必填工作空间页（无跳过出口、hideCancel）；MiddlePanel 首启空态嵌入表单退役为按钮+Dialog；App 分支矩阵 + C1 闩锁互斥回归锁
- **T3 终点直通**：完成页「开始使用」→ 自动建默认 agent 快速会话（复用 session.store 全链）→ 主界面会话直开输入框可用；失败 toast 降级不阻断
- **T4 交互修复**：requirement/manualAgents「上一步」直跳 provider（绕开 workspace 直通弹回）；chips 空态「重新选择」退役（仅 preset/custom 渲染）
- **T5 反馈与文案**：生成等待 8s 阶段轮换文案 + 等待期即可「转手动配置」（abandoned ref 丢弃迟到结果）；组队预告两处（preview 底部行 + done 团队行 @ 成员小字）；逐字段校验点名缺失；custom API Key placeholder
- **T6**：TitleBar 向导态 mac 渲染产品标识（win 已常显）
- **测试**：新增 electron 7（probeModels）+ renderer 17（拉取三态/合并/刷新/Gate/hideCancel/矩阵/闩锁/直通/等待/文案）；全量 electron 5982 + renderer 3467 零回归（rebase main 后）；验收走查 `.omo/qa-reports/2026-11-13-onboarding-overhaul-verify/`（9 pass / 0 fail / 1 n-a(partial)；minor：fetched 态缺「重新获取」按钮 deferred）

## [未发布] — 编排簿记行看板治理：终态归档 / 来源多选过滤 / 外派空白菜单守卫

`2.1.0-alpha.64`。来源：用户实测反馈（dispatch 簿记行无限累积挤占看板 500 行查询窗口、终态行零
清理通道；外派终态卡右键弹空白菜单）。预览合同 `.omo/previews/dispatch-board-cleanup.html`（v2
批准）+ 消费面矩阵 + 实施计划（Momus 一次通过）。

- **A 终态归档**：`task:archive` / `task:unarchive` 豁免 D4 只读守卫（其余九写通道不动，isTerminal
  兜底拦截在途行）；终态编排卡右键出「仅归档」菜单（顶置不出现——与主进程守卫两端一致）；
  **followup 复活纪律**：`ledgerInsertDispatch` 复用分支复位时清 `archivedAt`（防运行链被归档
  隐藏）。配额复活场景经分析不可达（quota 只认 in_progress、归档仅终态、迟到 settle 幂等短路先行）
- **B 来源多选下拉**：`task.list` 增 `origin?: TaskOrigin[]`（IPC 两端同 commit；空数组跳过）；
  BoardToolbar 新「来源」多选下拉（用户任务/编排任务/平行草稿，至少保留一项，摘要全名连接）；
  查询级过滤（非视图遮盖——部分选择才收窄 500 行窗口），偏好持久化 `kanban-origin-filter`
  （脏存储回退全选）
- **C-1 空白菜单守卫**：DelegatedTaskCard 右键菜单增 `canCancel‖canAnswer‖canRetry‖canRedispatch`
  开启门——终态零可用动作不弹（对齐 BoardCard 对 dispatch 行纪律），非终态菜单零变化
- **测试**：electron 43（归档豁免/在途拒绝/复活/origin 过滤）+ renderer 123（BoardCard 终态菜单/
  下拉交互/持久化/store 透传/外派守卫）；双 typecheck 绿；全量 electron 5977 + renderer 3437 零回归
- **验收报告**：`.omo/qa-reports/2026-11-12-dispatch-board-cleanup/`（9 pass / 0 fail / 3 n-a；
  明暗双主题；console 零错误；顺带发现既有 P3：BoardCard 菜单无 Escape 关闭）

## [未发布] — 亿赛通加密环境文件代理读写（File IO Proxy）

`2.1.0-alpha.60`。依据 spec `docs/specs/2026-11-11-esafenet-fileio-proxy-design.md` + 实施计划
`docs/plans/2026-11-11-esafenet-fileio-proxy.md`（9 任务全量落地，逐任务独立评审 + 整分支终审）。

- **问题**：研发内网亿赛通透明加密环境下，momo-studio 进程不在放行名单——读 `.java` 得密文、写落明文（合规违规）；自研工具无法加入放行名单，只能借用已获授权的 node.exe 通道
- **内核**：`FileIoService`（主进程单例，懒启动 1 个常驻 node.exe worker；JSON-lines read/readMany/write/stat；batch=50；超时与 ECHILD 自愈；spawn env 原样继承——PATH 注入 DLL 硬约束）+ `WorkspaceFS` 内容通道收口（direct/proxy 经 `ContentIo` 路由，83 处调用零改动）+ 密文魔数硬失败 `EENCRYPTED`（用户文案中性化，技术细节只落日志）
- **子进程覆盖**：fork 出的 runtime 子进程（momo-studio.exe 镜像）经 `file-io-bridge`（id 配对，同构 process-bridge）转发主进程；`AGENT_CONFIG.fileIoMode` spawn 快照下发，缺省 direct 向后兼容
- **设置面**：设置 → 文件访问（三档模式 direct/proxy/auto + Node.js 路径（含系统文件选择器）+ 状态卡 + 重新检测）；默认 direct，未加密环境零行为变化
- **打包与安全**：`asarUnpack` + `app.asar.unpacked` 路径重写（外部 node.exe 无法读 asar）；桥主进程侧工作空间路径校验（插件不可借道越界读取）；异步探测 + 缓存（设置页不再阻塞主进程事件循环）
- **冒烟**：`scripts/esafenet-probe.mjs`（`--self-test` / `--file` 明文密文判定 / `--write-probe-dir` 三段写入探针）
- **测试**：electron `tests/files` 196（含 PATH 引用恒等回归锁、die→ECHILD→自愈、120 文件批量保序、桥协议配对与越界拒绝）+ renderer 面板 8；双 workspace typecheck 绿；全量套件与 main 基线 A/B 一致（agent-threads 预存失败无新增）
- **门禁**：发布前需 P0 书面合规确认 + P3 研发机实测（读明文 / 写入探针 / 批量 / 退出回收 / 安装包 asar 路径）+ 设置面板真实 App 截图验收

## [未发布] — 稳定性批：dispatch 账本终态预检 / EPIPE 双保险 / downloadFile 竞态

`2.1.0-alpha.59`（downloadFile 清理为 `alpha.63` 补遗）。来源：会话停止竞速实录与生产日志实证的三个异常路径。

- **dispatch 账本非法转换预检**（c2218a2d）：settle / cancel / 判死三入口对已落权威终态的簿记行预检跳过——迟到钩子不再覆盖先落终态，cancelled→failed 等非法转换投影噪声归零
- **safeSend callback 承接异步 EPIPE**（0ab6c0d8）：写失败经回调进 warn，与既有 error 事件吞并网构成双保险，绝不抛穿
- **runtime 子进程 error 事件吞并网**（2a7a6d7d）：EPIPE 可异步以 error 事件投递、无监听即 Uncaught 弹窗（会话停止竞速实录）——新增 child-error-net 统一挂到 runtime-spawner 子进程
- **downloadFile 半成品清理时序修正**（81f0a427，`alpha.63`）：删除改在流 close 后执行，消除 open 迟到把半成品「复活」的竞态

## [未发布] — 插件桥 callService 超时按调用可配

`2.1.0-alpha.60`。来源：email 插件大邮件慢链路立项的宿主侧前置（固定 10s 对慢 service 调用不够用）。

- **超时按调用提示**（57a931d7）：`requestPluginCallService` 增 `opts.timeoutMs`，经 `clampCallServiceTimeoutMs` 钳制到 [1s, 60s]、缺省 10s 不变；`PluginToolCtx.callService` 类型与装配透传（契约两端同 commit）——慢链路可按调用放宽，又防误配值无限等
- **边界与默认契约锁**（1b403975）：plugin-hook-bridge 测试补钳制边界 / 默认行为不变 / 提示真实生效三类用例

## [未发布] — 文件面三修复：大库文件名搜索 / 大文件预览占位 / 右键菜单视口钳制

`2.1.0-alpha.60`。来源：生产实证三症状——ws2 `.momo-scratch` 11,604 条致文件名搜索全灭；200MB PDF 点击卡死；屏幕底部文件右键菜单溢出视口。

- **文件名搜索时间预算 + 相对路径匹配 + 目录钻入**（3df8efe1）：searchNames 遍历预算按条目数 10000 计，DFS 下单个大目录即可吃光预算、后续目录永不访问；且只匹配 basename、renderer 又过滤目录条目——输入目录名必空。改时间预算 1500ms + 100 万条绝对兜底（本仓 269,639 条实测 0.4–0.9s 走完）；匹配 basename → 相对路径（大小写不敏感），排序 basename 命中 → 目录 → 路径自然序；返回形状 `{hits, truncated}`（结果满上限不算截断），截断时「文件」弹层与文件树搜索显示「扫描已达上限，结果可能不完整」、零命中且截断空态改口「未在已扫描范围内找到」；目录条目不再丢弃（Folder 图标），选中目录 = 钻入——按钮弹层改写菜单内搜索词、手动 @ 经 RichComposer `replaceBeforeCaret` 改写编辑器局部（目录不插 pill）；契约三层同 commit 成对（workspace-fs / ipc.handlers / preload 泛型 / types.d.ts / 三处消费方）
- **大文件 2MB 预览占位**（bf444d38）：`file:readForEditor` 原先整读后 utf-8 round-trip 判二进制——200MB PDF 实测主进程阻塞 5.5s、RSS 664MB、点击即卡死。改先 statSize，超 2MB 直接返回 `{kind:'tooLarge', size}` 不读内容，≤2MB 保持原判定并按实读长度复核 stat/read 竞态；EditorFileContent 增 tooLarge（electron / renderer 两端同步），renderer 占位 pendingBinary 升级 pendingFileNotice 承载 binary / tooLarge 两态
- **右键菜单视口钳制**（531e7c06）：文件树 / 看板卡 / 外派任务卡 / 工作空间标签四处光标定位菜单按 clientX/clientY 直接 fixed 定位、溢出视口下缘——抽 `useClampedMenuPosition` 共享钩子（mount 后按实际尺寸回移、8px 留白）四处统一接入

## [未发布] — 设置面三小修：Node.js 路径文件选择器补齐

`2.1.0-alpha.59`。来源：亿赛通文件代理设置面板（FileIoSettingsPanel）交付期走查收尾。

- **文件选择按钮**（ca7aaec2）：Node.js 路径输入增文件选择按钮——选择对话框 IPC + preload 透传 + 面板接线，契约同 commit
- **失败错误态**（eb4a8283）：文件选择对话框失败落错误态展示，不再静默无反馈
- **行布局对齐**（7a35a95c）：Node.js 路径行高度对齐与输入框撑满布局修正

## [未发布] — 会话进度分段折叠时间线卡

`2.1.0-alpha.59`。来源：长任务 30+ 条【进度分段】行刷屏，且新进度行持续把上翻阅读拽回底部（每 ~2 分钟一次）。

- **纯函数层**（96944254）：`progress-segment`——【进度分段】行识别、body 防御解析、连续行折叠分组；`formatHHmm` 单源导出共享
- **时间线卡三态**（719f9021）：连续进度分段收敛单卡 ProgressTimelineCard——收起摘要 / 展开时间线 / 单条直显；滚动贴底锚点豁免进度行（dispatch 回执等结构事件保留贴底）
- **测试**：progress-segment 解析分组纯函数锁 + ProgressTimelineCard 三态 + MessageList 贴底豁免回归（5 文件 +384 行）

## [未发布] — 看板列宽自适应与列内流式换行

`2.1.0-alpha.59`。来源：小屏看板横向滚动、大屏列尾留白；P1 预览合同 `.omo/previews/board-fluid-lane-layout.html` 获批后落码。

- **列宽五列均分**（a53dd7cf）：列容器 `w-[232px] shrink-0` → `flex-1 + min-w-[184px]`（最小总宽 968px，窄于此由泳道 `overflow-x-auto` 回退滚动）
- **列体流式网格**：单列堆叠 → `grid auto-fill minmax(168px, 1fr)` 流式换行；顶置分隔线 / 空态 `col-span-full` 占满整行；列头 hint 窄列省略号截断——小屏不再横向滚动、大屏不留白
- **回归锁与实测**：4 条用例先红后绿；renderer 全量 3338 过；真实 App 三档宽度 getComputedStyle 实测对齐

## [未发布] — office-pro 插件：office 生成能力代码工坊化 + 核心生成类下线

`2.1.0-alpha.57`。依据 spec `docs/specs/2026-11-03-office-pro-plugin-design.md`（已批准）+ 实施计划
`docs/plans/2026-11-03-office-pro-plugin.md`（M1–M4 全量落地）。

- **office-pro 插件（M2/M3）**：`run_js` 沙箱代码执行工具（ELECTRON_RUN_AS_NODE 子进程 + OS 沙箱复用 + net-off 固定 + 声明式 outputs 记账 + 读写门禁）+ bootstrap（vendor 白名单解析 / fs 写守卫含 fd·流·链接族 / 顶层 await）+ momo-libs（momo-chart 原生图表注入、momo-pptx-zip 模板手术、momo-validate 结构校验含 spc 字距红线）+ office-authoring skill（决策树/footgun/设计规范/QA）+ 文档工程师预置 agent（无 bash）
- **沙箱层（M1）**：`resolveSandboxedSpawn`（任意 argv 包裹，网络恒关）+ `execSandboxed`（超时/中止进程组强杀、输出截断、env 白名单）+ ToolContext 设施注入（`execSandboxed` / `recordFileChange`，**生产接线含 runtime-entry 装配 + wiring 回归测试**）
- **核心下线（M4）**：office 生成类六工具删除（create_cell/ppt/doc/pdf/fill_ppt_template），只读三件保留（office_read / office_read_cells / office_copy）；chart-xml/pptx-zip/fill/xlsx-zip 写侧随之退役（读侧图表摘要保留）；electron 依赖移除 pptxgenjs/docx/pdfkit；失效工具 ref 装配层过滤 + 启动 warn（存量 agent 可自诊）
- **验收修复（隔离实例 + CDP 实测）**：①插件清单名对齐 `momo-plugin.json`；②成员编辑插件工具勾选按真实授权公式派生（声明≠授权）+ 未授权引导；③momo-validate 增 `spc>12pt` 字符间距异常检查（验收实锤：charSpacing 误传 150/180 致逐字竖排）；④skill 量化 charSpacing 单位与 0–2 安全范围
- **测试**：electron **5243**（office 读侧重写 + 插件全链含真 vendor 冒烟 + 接线/变异锁）；renderer **3166**（D1 授权派生锁 + 变异验证）
- **验收报告**：`.omo/qa-reports/2026-11-03-office-pro/`（9 pass / 0 fail / 3 n-a；D1/D6 闭环）

## [未发布] — 打磨包：D9 团队创建回填 / D11 首屏视觉 / D13 退避降噪 / D14 停止防御修 / D16 生效语义（+D15）

`2.1.0-alpha.56`。来源：验收报告 P3 项。裁定：**D10 撤销**（用户裁定：官网取 key 自知格式，placeholder 形态提示无必要）。

- **D9 团队创建回填**：ui.store `pendingCollabDraft` 跨页草稿——「去创建团队」跳页前保留已填 title（空态带「将保留，建团后自动返回」提示）；TeamDialog 增 `onCreated(teamId)` 回调；建团成功 + 草稿在途 → 自动回 im 并由会话头重开 CollabSessionDialog：title 恢复 + 新团队预选（落「按团队」tab）。上下文不再断裂
- **D11 首屏视觉四项**：①AI 引导卡加「推荐」violet Badge（推荐态显式标注）；②步骤锚点条「1 欢迎 · 2 模型服务/选择智能体 · 3 工作空间」（首屏 ~40% 空高的锚点填充 + 全程位置感，当前段 accent 高亮）；③TitleBar 向导态隐藏新建工作空间「＋」（首屏孤立无语义图标）；④跳过引导 `text-tertiary → text-secondary`
- **D13 catalog 退避降噪**：≤20% full-jitter（`__setBackoffJitterForTest` 可注入钉零——档位序列锁不漂）+ 日志收敛（失败按 streak 单次 warn，退避窗口内静默——旧实现多表面叠加成 18s 级重复噪音）
- **D14 停止阻塞防御修**（探查判定：包②并档已把事件桶降 10-30 倍，主因已解）：①`applyEventBatch` 循环内逐事件全量 sort → 批量去重 append 后单次 sort；②aggregator 防御性 `[...timeline]` 拷贝 → 原地排序。增量化 aggregateEvents 记观察项（若长回合仍卡再立项）
- **D16 「稍后」生效语义**：提示下补人话——「运行期间继续使用当前配置；新配置在该成员下次启动时生效（成员行停止→启动，或重启应用后自动启用）」（探查实锤：模型/能力 spawn 定型进 AGENT_CONFIG、预热池持旧配置子进程——「下次派发自动拾取」不存在，不写）
- **D15 qa-driver 容错**（技能资产）：单文件 JSON.parse 失败 → error-result 跳过继续轮询 + 结果原子写（tmp+mv）
- **测试**：electron **5351**（+marketplace 抖动锁）；renderer **3159**（+D9 三锁/成员编辑语义锁）；e2e **31/31**（含 onboarding 首屏改动面）
- **验收补修（2026-11-02，用户实测）**：向导「上一步」导航缺口——ProviderStep chips 形态加「上一步」回欢迎页重选路线；preset/custom 表单加「重新选择」回 chips（选错预设不再卡死，只能跳过）；WorkspaceStep/ManualAgentStep 补「上一步」（与 RequirementStep 既有 ghost 模式同款）
- **验收补修（2026-11-02，用户实测）**：自定义供应商首屏建好后模型服务空列表 + 默认模型空——createProvider 显式 defaultModel 落 provider_models 行（自定义路径无 preset 种子可依赖）；ProviderStep create 补传 defaultModel；选定/创建成功即写 GlobalSettings.defaultChatModel（幂等一次，后续可改）
- **验收补修（2026-11-02，用户实测）**：首屏方案只建 agent 不组队（协作能力死路）——applyOnboardingPlan 在 ≥2 成员时自动 createTeam（leader=默认会话 agent，命名派生自工作空间名）；整包重试幂等（既有团队覆盖全部成员则复用）；OnboardingApplyResult 增 team 字段，完成页显示「已组建团队 · 队长」；单 agent 不建团
- **验收补修（2026-11-02，用户实测，预览批准）**：TeamDialog 成员/leader 双列表合一——每行右侧皇冠 radio 行内指定队长（首个勾选自动成为队长；取消勾选现任队长 → 皇冠自动落到剩余已选首位，「请选择 leader」报错态消灭）；每行新增 agent 简介次行（definitions 映射，空简介不渲染）；队长「队长/现任队长」徽标。预览 `.omo/previews/team-dialog-merged.html`
- **验收补修（2026-11-02，用户实测）**：TeamDialog 列表合一后对话框底部横向滚动条——fieldset 默认 min-width:min-content 被简介行 nowrap（truncate）抬高固有宽撑破 448px；fieldset 加 min-w-0 归零 + 头像 flex-none

## [未发布] — 状态容错快赢包：D6 验证状态回写 / D7 路径确认弹层

`2.1.0-alpha.55`。来源：验收报告 D6/D7。短设计聊天内定案 + D7 预览门禁（`.omo/previews/pkg3-workspace-path-confirm.html`）。

- **D6 provider 验证状态回写**：后端三件套全现成（migration 055 列 + createProvider(verifiedAtCreation) + markProviderVerified），坏在 renderer 传参缺口——①types.d.ts 补 `verifiedAtCreation?`/`providerId?`（preload 原样透传）；②onboarding「验证并继续」后 create 传 `verifiedAtCreation:true`（报告直接根因——先验证后创建契约）；③设置页「检查连接」传 `providerId`（回写触发）+ 成功后刷新列表（「未验证」徽标即时消除）；ProviderDialog 可分离测试/保存保持 NULL（055「不禁保存」设计意图）。顺带解谜「未验证 9」= GLM 预设模型数徽标
- **D7 路径确认弹层**：新只读探测通道 `workspace:probePath`（{exists, resolvedPath, hasGit}——主进程 path.resolve 消除相对路径歧义）；三入口（TitleBar＋/首启空态/onboarding）共用组件一处全覆盖——目录不存在 → 确认弹层（完整绝对路径等宽块 + git init 披露 + 主色确认钮「创建目录并初始化」——建设性动作非 danger 红）；**目录已是 git 仓 → 主进程跳过 init 直接复用**（消除旧实现向既有仓覆写 user.name/email + 追加空提交的隐藏副作用）；创建失败 errno 友好化（EACCES→无写入权限等，剥 IPC 前缀）；git 失败 toast（store.create 改返回 Workspace）
- **测试**：electron workspace 52（+probe/跳过 init 复用锁）；renderer 相关面 372（ProviderStep 带 flag / ProviderSettings 传 providerId / CreateWorkspaceDialog 四分支：确认-取消零 create、确认-create+toast、已存在直建、EACCES 人话）；e2e 全量 **31/31**（四处 UI 建空间流容错点穿确认层）

## [未发布] — 账本与存储包：D4 dispatch 子任务入 tasks 账本 / D5 思考流全文并档

`2.1.0-alpha.54`。来源：验收报告 D4/D5。spec：`docs/specs/2026-10-31-ledger-storage-package-design.md`（裁定：入账否决虚拟泳道；全文保留否决降采样/清理）。

- **D4 子任务入账**：迁移 071 `tasks.origin`；`dispatch-task-ledger` 把 registry 生命周期单向投影为簿记行（register→in_progress/settle→completed|failed|paused〔needs_input 语义修正〕/cancel×4→cancelled/sweepDead→failed），看板·在途可见性·agent 三工具三处自动同源；executor 并发槽排除；boot 启动对账（in_progress 走 transition 保 plugin 事件、paused 越状态机 updateTask 权威复位）；**只读守卫九通道**（update/move/setPinned/archive/transition/cancel/resume/start/setRelations/unarchive——Oracle MUST FIX 2 扩展）+ 详情面板按钮隐藏 + 冲突检测/恢复卡排除（Oracle MUST FIX 1：`listTasks` 增 `excludeOrigin`——跑链会话提及 #T 不再误报冲突、preempt 不再 repo 级卡死簿记行）；时间戳补齐（startedAt/completedAt——Oracle P1-1）
- **followup 断链修正（实施期实证）**：原设计 delete+reinsert 踩迁移 555 触发器（tasks 删除→挂链 messages.task_id 置 NULL）——首轮历史从重建器消失。改 updateTask 权威复位，orchestration-e2e 复绿上锁
- **D5 思考流全文并档两段式**：①flush 同 message 连续 thinking_delta 游程合并单行（结构事件断游程）；②snapshotAtFinalize 前插 compactThinkingEventsInPlace（全事件序列归一防跨结构事件误拼；锚行保 id/seq、payload 全文、非锚删、单事务、幂等）；零 schema 零读路径改动，三态等价契约锁
- **渲染层**：TaskRow.origin 双端扩列；BoardCard「编排」violet chip（预览 8 定值合同）+ dispatch 卡右键全只读；并发计数排除
- **Oracle 终审**：2 MUST FIX（冲突检测误触发+守卫漏通道）+ 3 P1（时间戳/陈旧注释/reconcile 分行）全部修复

## [未发布] — 可信执行包：D1 超时链 / D2 流看门狗 / D3 止损三层验证 / D8 派发透明化（+D12）

`2.1.0-alpha.53`。来源：真实用户验收报告 `.omo/qa-reports/2026-10-31-game-designer-rpg/`（4.3h 首触体验，16 缺陷）。spec：`docs/specs/2026-10-31-execution-trust-package-design.md`。

- **D1 方案生成超时链（P1）**：onboarding「AI 引导」在思考型模型上确定性 60s 超时×3 因齐修——①显式关思考（经 `resolveThinkingConfig` 同源方言解析链提取 `(modelName, provider)` 内核 `resolveThinkingDialect`，强制 mode='off'，zhipu toggle-effort 方言发 `thinking:{type:'disabled'}`；方案生成是白名单选择题无思考增益）；②`LLMProvider.chat()` 增可选 `signal` 透传 fetch（fetchWithRetry 既有 AbortSignal.any 合流），plan-generator 改 AbortController+setTimeout 真中断（旧 race 只丢弃结果，在途请求继续烧 token 且重试叠加）；③文案模型无关（「可重试或转手动配置」）；④超时落 main.log
- **D2 流空闲看门狗（P1，全流统一）**：`chatStreamOpenAI/Anthropic` 读循环与空闲计时器竞速（任何字节到达即重置——SSE keep-alive ping 也算活性），`STREAM_IDLE_TIMEOUT_MS=120s` 零字节判死 → 类型化错误 `StreamIdleTimeout` → 既有错误路径：回合 failed → dispatch 链 settle failed → 失败回执送达（同步/bg/主会话/快速会话全部自动受益，一处机制无特判）。报告两次死 socket 挂死（17min/12min）从此钳制在 120s 内
- **D3 子任务停止（P1）三层验证全绿不可复现**：五段插桩（cancelChain→广播→runners Map→activeTasks→子进程 abortListener）+ 真实 provider 死流反应单测 + cancelChain 入口单测 + e2e 场景 16（真实 App 真 UI 点击 → 真实子进程 → chip 秒级翻终态 + leader 回执收尾，2.2s）——链路完好。生产失效最可能是 D14 渲染主线程阻塞吞点击。防御纵深：三层回归锁 + D2 看门狗兜底 + D8 停滞可见。排查中揪出的真 bug：e2e 定位器子串匹配误点 chip 头行（Playwright getByRole name 默认子串——chip 头行可达名含停止钮文案，须 aria-label 精确定位）
- **D8 dispatch 卡透明化（P2）**：`StreamState.lastEventAt`（仅实时事件批刷新且限 streaming 态——历史回放/用户展开不算活动，切走切回不洗掉挂死证据）；新组件 `LastActivity`（Activity 图标 11px/1.75 + 「活动 Ns/Nm 前」，>`STALL_WARN_MS`=30s 转 warning+呼吸闪烁 1.6s）；DispatchChip 头行（活动提示后、计时器前）+ InFlightPanel 行（第 N 轮后）；终态与等待授权行不渲染。预览合同 8 条定值逐项落码（`.omo/previews/execution-trust-dispatch-card.html` 已批）
- **D12**：`dev.mjs` 剥离 argv 首个 `--`（pnpm 透传惯例曾致 `--remote-debugging-port/--user-data-dir` 被 Chromium 当位置参数静默失效、污染真实 profile）
- **测试**：electron 全量 **5328 绿**（+11：D1×3 / D2×4 / D3×2 / Oracle 终审回归锁×2）；renderer 相关面 **520 绿**（+20）；e2e **14/14**（+场景 16）
- **Oracle 终审**：抓出 1 个 MUST FIX——chat() 的 signal 参数在两个实现里未透传 fetchWithRetry（D1 真中断在真实路径是 no-op，且 mock 比真实现更保真导致全绿漏网——「绿但没测到真路径」典型案例）。修复 = signal 落第 3 参 opts（第 2 参会被内部 AbortSignal.any 合并信号覆写）+ fetch 边界回归锁 2 例；顺手修 PR#18 的 nameCodec 缩进残留

## [未发布] — 修复：冒号工具名 400（dispatch 工具名 wire 编解码）

`2.1.0-alpha.52`。来源：用户 alpha.51 验收——团队外派后子节点 leader 模型调用 HTTP 400：`Invalid 'tools[19].function.name': string does not match pattern '^[a-zA-Z0-9_-]+$'`。

- **根因**：动态工具名 `dispatch:<slug>` / `dispatch_bg:<slug>` 含冒号，直接进 LLM 请求的 tools 数组——OpenAI 与 Anthropic 双平台工具名契约同为 `^[a-zA-Z0-9_-]+$`，严格校验的网关（智谱等）整请求 400 拒收。本地团队会话同 provider 同样会炸（历史测试全用 mock LLM 不校验所以从未暴露），非 M5.3 引入、被团队外派放大到用户面前
- **修复（provider 层单点）**：llm-provider 新增请求级 `ToolNameCodec`——出站消毒（非法字符→下划线：`dispatch:coder`→`dispatch_coder`，覆盖 tools 定义与 assistant 历史 toolCalls 回放共 6 站点）+ 入站回映（响应 tool_call/tool_use 名→内部名，4 站点）；内部名（runtime 匹配 / UI chip / 存储）零改动；wire 合法名字节不变（回归锁）
- **测试**：红测先行 5 用例（OpenAI/Anthropic × chat/流式 × 消毒/回映/历史回放/合法名回归）；electron 全量 **5317 绿**；e2e 13/13（场景 13 断言翻为 wire 名——穿过真实 App 锁住消毒契约）
- 教训沉淀：ABI 摆渡方向表（Node 单测=137 / Electron e2e 与实跑=149）——本轮两次方向搞反浪费时间，已记台账

## [未发布] — 修复：外派会话实时可见（接收端建会广播）

`2.1.0-alpha.51`。来源：用户 alpha.50 验收——「派发任务到子节点，子节点对应的会话要切换界面才能刷新出来」。

- **根因**：接收端 `createDelegatedSession`（delegation-ports 生产端口）建会落库后从不广播 `session:listChanged`——其余全部建会路径（executor K10 / task lifecycle / 资源导入 / 插件去重）都广播，唯独外派路径漏（单 agent 外派自 M2.x 起即如此，M5.3 团队外派同洞）。renderer 会话列表只能靠切视图重挂载兜底刷新
- **修复**：外派建会（单 agent / 团队多成员同口径）落库即 `broadcastSessionListChanged()`——停留 IM 视图实时看到新执行会话；建会抛错不广播
- **测试**：红测先行（广播缺失 2 例实锤）→ 修复转绿；m2-integration / delegation-ports 两个部分 mock 补齐 `broadcastSessionListChanged`（产品消费面扩张，mock 镜像同步）；tests/hub 535 绿 / electron 全量 5318 绿（1 例已知 flake 复跑消失）

## [未发布] — M5.3 补遗：批量外派团队协作 + 权限策略行布局修复

`2.1.0-alpha.50`。来源：用户 alpha.49 验收两反馈——「为何只有单任务有团队？批量呢？」（原 spec 票桶项「批量行无法逐行指团队」论证不成立：整批统一团队即可，裁定落地）+「权限策略 UI 文本全部换行」（M2.1 T10 存量债）。

- **批量外派团队协作**：执行方式区单/批共用渲染（批量外派同款、本机路由不出场）；整批统一团队、逐行 `submitRoutedTask` 随 `teamId`（主进程逐行展开快照 + 版本闸）；未选团队禁提交（单/批同口径）；切回单 agent payload 零变化（回归锁）
- **权限策略行两行布局**：修三列强塞单行导致的 label 折行 + Segmented 三档逐字竖排截断 + 长说明换行挤压（B 实例 CDP 截图 before/after 实锤）；说明文案独立一行自然折行
- **Segmented 原子件加固**：选项按钮 `shrink-0 whitespace-nowrap`——所有消费方（主题切换/创建模式/执行方式/权限策略）防窄容器折行回归
- 测试：renderer 3110→**3113**（X3-7 翻转 + X3-8/X3-9 新增）；typecheck 双绿

## [未发布] — M5.3 外派团队执行 + 镜像模型自动配平

`2.1.0-alpha.49`。hub v0.5.0（协议 1.8.0 → **1.9.0**，先行发版 tag 已推）。来源：用户真机验收——外派任务只有单 agent 快速会话形态，复杂任务需要团队；镜像 agent 无 LLM 配置需目标节点逐一手配。设计 spec：`docs/specs/2026-10-30-m5.3-delegation-team-mirror-model-design.md`（三问三裁定 + Momus OKAY + P1 预览获批）。

- **F1 外派团队执行**：新建任务外派分支（组内调度/指定节点）新增「执行方式」——单 agent（默认，零变化）/ 团队协作。团队 = 派发时刻成员名单快照（`team.members` 随任务书，与 agentSlug 互斥）；接收端逐名解析、任一缺失 decline + 人话名单（不静默换班）；全解析建多成员执行会话（leader `is_leader` + 首回合 mention leader）——leader 的 `dispatch:<slug>` 子 agent 工具由既有会话快照机制自然注入，本地团队协作原语跨节点复用
- **版本门双层**：hub 权威门（task.delegate 目标节点协议 <1.9.0 拒 `node_unsupported`）+ studio 派发闸（指定节点早失败拒 / 组内调度 least-busy 候选池排除旧节点、池空拒列名）——旧版 studio 物理接不到团队任务（旧端会忽略 team 字段静默按单 agent 跑，正是裁定禁止的行为）
- **团队重派不退化**：外派行落 `targetTeamId`，retryDispatch 重建 team 段（快照=派发时刻定型）；团队已解散 → 转 failed 人话（oracle 级裁定兑现：静默换班零容忍）
- **F2 镜像模型自动配平**：快照每 agent 成员携 `modelBinding {providerName, platform, modelName}`（零 key 红线延续）；目标侧 def **只补空**四级链（同名 provider 含模型 → 同 platform 含模型 → 目标 defaultChatModel → 保持未配置）——镜像后 agent 开箱能跑，只需节点首配 provider；D4 自愈①（已配置不覆盖）语义保持
- **预检防呆（不拦提交）**：指定节点成员覆盖预检（本地镜像按名核验，绿字全解/黄字列缺失/黄字无镜像）；组内协议落后节点黄字提示；nodeCaps 随 routingPrecheck 下发
- UI 预览定值 8 条合同全落（P1 门禁：`.omo/previews/m5.3-delegation-team.html` 获批后落码）
- 测试：electron **5303** / renderer **3110** / e2e hub-distribution **13/13**（新场景 13-15：团队外派全链含 dispatch 注入断言 / 成员缺失拒收 / F2 配平只补空）；协议 pin 锁 v0.5.0
- 票桶：批量模式团队选项；临时多选组队；agent 自判复杂度 escalation；F2 存量追溯配平；retryDispatch 快照与首派时点差异（重派取当前快照，已按快照语义接受）

## [未发布] — M5.2 热修：发布记账≠已装 + 发布版本预检 + 下架语义

`2.1.0-alpha.48`。协议零改、hub 零改（studio 单侧）。来源：用户真机实测两问（创建→发布后库页出现自定义+hub 双卡；下架重建后版本被迫从 1.0.2 起）。

- **发布记账≠已装（RC 双卡根因）**：`hub:{slug}` 记账行只有 cache_path 非空（真实安装）才判已装——catalog-adapter 已装判定、hub 兜底循环、installHubPackage alreadyLatest 判定三处收口（oracle 终审抓出第三处漏网：发布记账可让「零下载」冒充「已是最新」，已修+回归锁）；发布后库页只剩 custom 本体卡（带「已发布 vN」徽标）
- **发布版本预检**：归属快照携全版本号（`HubOwnershipEntry.versions`，目录已带零协议变更）→ 发布对话框冲突版本红字 + 禁用提交 + 建议 next patch（「hub 已有版本 1.0.0 / 1.0.1（不可复用）—— 建议 v1.0.2」），不再靠 409 瞎猜
- **下架语义人话**：下架确认与回执补「历史版本保留、版本号不可复用」（下架=墓碑非删除，版本不可变是设计裁定）
- 测试：electron 5260→5261（含新回归锁）/ renderer 3095 / e2e hub-distribution 10/10（场景1 断言迁移为「库页零 hub 卡」真锁用户场景；另修三处测试 fixture 失真——cachePath 空串冒充已装、mock 目录 checksum 非法致静默降级）
- 票桶：发布记账以空 cachePath 覆盖同 slug 真实安装行（存量并存态下已装态变静默未装）；旧 hub 无 ownerNodeId + 本地副本已删的窄路径 409 文案补位

## [未发布] — M5.1 热修：插件×本地副本去重 + 发布版本回写

`2.1.0-alpha.47`。协议零改、hub 零改（studio 单侧）。设计见 `docs/specs/2026-10-30-m5.1-plugin-dedup-version-writeback.md`（Momus OKAY；来源=用户真机验收三根因实证，见 `.omo/feature-matrices/2026-10-30-m5.1-hotfix.md` §0）。

- **插件优先归并（RC1）**：`listResources` 出口同 type+slug 插件行在场 → custom 本地副本行不输出（隐藏非删除，skill/mcp/agent 三类型）；builtin×custom 不归并（fork 语义，负例锁）——治「superpowers 插件 15 技能 × 本地 11 副本 = 面板 11 组双卡」
- **重复提示条 + 一键清理**：库页检测重复 → 顶部条「检测到 N 个与插件重复的本地副本 · 一键清理」；批删逐条**重扫描校验**（不信任 renderer 清单，TOCTOU 防护）+ 部分失败续删逐条报错；仅用户触发（新 IPC `resource:pluginDupScan/pluginDupCleanup`）
- **发布版本回写（RC2）**：发布 201 后版本写回本地定义——skill=SKILL.md frontmatter 原子写（保注释/字段序/正文，嵌套 version 键不误伤，`.sha256` 同步刷新）、agent/mcp=DB UPDATE、plugin dev 源写 manifest / zip 源 skipped 人话；回写失败不推翻发布（toast 警示）——治「发布 1.0.1 本地恒显 1.0.0」
- **导入/安装双向拦截（RC1 预防）**：zip 导入遇插件同名 slug 拒+人话（零写入）；`assertNoLocalSlugConflict` 扩 plugin 源（hub 安装+mirror 链同口径；「更新自己已装 hub 资源」豁免完好）
- **oracle 终审必修项兑现**：frontmatter 替换串改 replacer 函数（`$&`/`$$` 等特殊模式展开会整块腐败 SKILL.md——实测复现，含回归锁）
- 测试：electron 5221→5259 / renderer 3084→3091 / e2e hub-distribution 10 场景（新增：发布新版本地版本同源 / 导入插件同名拒 / 提示条清理全链）
- 票桶：`split(':')[1]` plugin-slug 提取双点收敛；隐藏行陈旧态删除报错文案；mirror 落盘副本清理后镜像记账自愈边缘

## [未发布] — M5.0 资源归属权威（slug 领地制 + 源头拦截）

`2.1.0-alpha.46`。协议 minor **1.8.0**（hub **v0.4.0**）。设计见 momo-hub 仓 `docs/specs/2026-10-30-momo-hub-m5.0-resource-ownership.md`（Momus OKAY；图文设计页经用户逐项裁定——含发布钮按归属隐藏、源头拦截两项用户裁定）。

- **hub v0.4.0**：db v8 `resources.owner_node_id`（NULL=开放认领）；领地规则——新 slug 发布即认领、**author 定死 owner 名**（「最近发布者覆盖」旧 bug 消灭）、无主原子认领（条件 UPDATE 并发互斥）、非 owner **403 `not_owner`**（携 owner_name，**先于 409**——越权者不探知版本存在）；unpublish 翻转 **owner-only**（M4.4 裁关闭前提失效重评）；**hello 同步改名**（可选 nodeName：未占用→同事务刷名+author / 撞名→name_conflict 拒绝，治同址改名 hub 无感知旧瑕疵）；catalog/事件携带 `ownerNodeId`（全可选安全降级）；307→332 测试
- **studio 五处变化**：①「已发布 vN → momo-hub」徽标（`resolveHubOwnership` 三态单源 own/other/unknown，lastGood 滞留合理）②403 人话（publish/unpublish 双落，体异形兜底）③非 owner 隐藏下架钮 ④非 owner 隐藏「发布到 hub」钮（覆盖 custom 四类 + marketplace 已装 skill；不可达保留 403 兜底）⑤**源头拦截**——FetchDialog own 行免装改显「你的发布 · 本地 v / 已发布 v」、`installHubPackage` 前置 slug 冲突拦截（builtin 不拦/hub 装记账豁免不误伤自更新/mirror 链软失败跳过留痕）、设置页存量并存清理小票（own 引导删/异物可保留）
- **顺带修两处既有缺陷**（e2e 全链暴露）：事件桥白名单剥 `ownerNodeId` 契约字段（透传+双面锁）；resource.store 切类型页竞态「skill 页渲染 agent 卡」（loadSeq 序号守卫 last-write-wins）
- **hello 4404 人话**：「该名称已被其他节点使用」
- 测试：electron 5197→5221 / renderer 3056→3084 / e2e hub-distribution 场景 9（发布→他节点 403+钮收敛→原主新版→徽标→own 行免装→安装被拦零下载全链）
- 票桶（oracle 非阻塞）：FetchDialog 与卡面 selfNodeId 双通道瞬时分叉（均安全降级）；hub 装记账残缺态理论拦截洞（超票范围）

## [未发布] — 资源库「库 / 商店」分离（library-store-split）

`2.1.0-alpha.45`。协议零改、hub 零改（studio 单侧）。设计见 `docs/specs/2026-10-29-library-store-split-design.md`（Momus OKAY 引用全过；P1 预览门禁过——`.omo/previews/library-store-split.html` 定值合同逐项落码）。

- **库页纯本地**：`resource:list` 默认语义收窄为本地实体（builtin + custom + 已装远端出处条目；收窄单点 `library.ts` 出口过滤）；来源筛选三档（全部/系统预置/自定义，hub 档+计数退场）；未装远端条目退出库页——一条卡 = 一个本地实体，发布者「同物两卡」疑惑在 UI 层消解
- **AddMenu 远端获取组**：四类型页「＋」菜单新增（hub 永远置顶 → 网络市场 → Smithery 仅 MCP，顺序预览定值+测试锁）；`ExternalMarketplacePopover` 组件退场（指引使命由真实菜单项接替）
- **FetchDialog 三源同构弹窗**（新组件）：搜索 + 行内四态（安装/更新〔✓已装 vN + semver 判定〕/已装最新灰显/安装中进度〔hub 逐字节百分比〕）；hub 特殊态（未接入空态卡+去设置、降级重试卡）取代原库页三横幅；Smithery hosted 未部署不可装灰显、服务端分页搜索（300ms 防抖）+ 滚动加载更多
- **弹窗远端通道**：复用/扩展 `resource:registryList`（hub 携 nodeName/total/revision + fresh 语义〔loadFresh 失败回落不写降级〕；marketplace 走 builtin 分支 catalog 快照；smithery provider 分页）；安装链复用 `resource:install` 各源分支（marketplace 补 catalog 反查兜底）
- **回归锁**：候选列表三处（CapabilityTabs/AgentCreateWizard/MentionInput）+ 查重四处语义不变；已装卡徽标/更新角标/详情/发布入口零改
- 测试：electron 5197 / renderer 3056 / e2e 新增 library-store-split 2 场景（mock hub 真安装链）
- 票桶（oracle 建议后置）：hub 降级卡文案与快照展示张力（P2，改动须回预览门禁）；矩阵补行查重第 4 处；FetchDialog 用例名实；install 反查错误归因文案

## [未发布] — 节点互联 M4.3：委派依赖透传

协议 minor **1.7.0**（hub **v0.3.0**）。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m4.3-delegation-deps.md`（Momus OKAY 含勘误：retryDispatch 闸 M3.3 已存在，真实缺口仅两入口）。

- **leader 侧派发闸（核心）**：`submitRoutedTask` + `hub:taskDelegate` 直通道两新闸（blocked 拒绝，文案 `dependency-gate.ts` 单源——抽自 M3.3 retryDispatch 既有闸并改引，逐字一致测试锁）；retryDispatch 既有闸补锁不加闸；**入口清单锁**（运行时 grep 全树 TASK_RPC.delegate 发送点 = 三文件均须含闸锚，第四入口即红）；ad-hoc 无本地行委派缺省放行（防御性 taskId? 闸面）
- **外派行 `::` 解析启用**（M3.3 裁定翻转）：单任务+批量外派同源 parseTaskLine 拆标题+dependsOn；主进程 createRemoteTask 走 insertTaskWithRelations（存在/环检测/插边与 task.create 同事务单源）；submitSingleRemote 补 catch→toast（此前 rejection 无兜底致弹窗悬挂）
- **brief 透传**：DelegationTask.dependsOn?（协议 1.7.0，≤50 项/项 ≤128 字符，透传不校验存在性——leader 本地 id 对 hub 无意义）；hub parse 白名单三格（缺省/在场/非法整包拒 400）；worker 零消费双点注释锚定；委派卡依赖摘要 M3.3 已有（零改动复核 58 绿）
- **e2e 场景 6**：外派派发闸全链（受阻行 blocked 角标+拒绝 toast+零委派 → 解锁行委派+mock 捕获 dependsOn 透传 → 依赖完成重试派发放行）
- 测试：hub 307 / electron 5189 / renderer 3041 / e2e 23P+1S（全程 maxWorkers=2）
- 已知既有 flake 记录（非本票）：view-server 批上限用例 insertEvent 随机 seq 生日碰撞 ~3%，建议另票 seq 自增

版本 `2.1.0-alpha.44`。hub 侧 `v0.3.0`（tag = `10b1a72`）。

## [未发布] — 节点互联 M4.2：多组终态

协议 minor **1.6.0**（hub **v0.2.0**，版本号与协议对齐）。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m4.2-multigroup-final.md`（Momus OKAY）。

- **协议 1.6.0**：`ViewAppendedEvent`/订阅链增可选 `groupId?`（**订阅记录仅显式值落锚**——旧订阅者逐字节零变化，复检回落动态推导）；`TaskRecord` 增可选 `groupId?`（delegations.group_id 既有列投影零迁移）；**METHOD_REQUIRED_MINOR 零登记**（纯可选字段）；裁定记录：**presence 保持全局**（节点发现跨组需求，关闭该项）、resource 面组化与 M4.4 治理同域
- **hub**：订阅组锚定复检双路径（记录值 isLeaderOf+isMember / 缺省 commonGroupId 动态推导——防组长转移后漏扇出）；tail 推送透传记录 groupId；task.list 恒带 group_id 投影（hub 301 tests +4）
- **studio**：pin v0.2.0 + 变体锁；委派板**组徽标**（Users 图标 + 组名缓存三路保鲜，名缺失降级短码，旧 hub 零渲染，仅 leader 分支——worker「来自」徽标已表达来源）；`taskList` **选中组过滤**（effectiveSelectedGroup 上下文——与监控台同推导，无组=全组聚合双态锁；重入护栏防组切换旧应答覆盖）；viewAppended 桥 groupId 透传（electron 5179 / renderer 3038，+21 测试，全程 maxWorkers=2）

版本 `2.1.0-alpha.43`。hub 侧 `v0.2.0`（tag = `40fc5a6`）。

## [未发布] — 节点互联 M4.1：错误契约统一

studio 侧全量，**协议与 hub 仓零改动**。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m4.1-error-contract.md`（Momus OKAY）。

- **electron 统一包裹**：`coded<T>` helper（RpcRemoteError → `Error(\`[${code}] ${message}\`)`，与 M3.1 taskAnswer 前缀格式逐字一致；非 RpcRemoteError 原样透传）——**22 通道全迁移**（group.*×6 / mirror / taskList/Delegate/Cancel/Answer / view.*×8 / submitRoutedTask / routingPrecheck / retryDispatch）；**通道清单锁**（注册面断言 + CODED_RPC_CHANNELS 循环锁配对，新增通道漏迁即红）
- **ports 裁定**：dispatchSubmitPorts/redispatchPorts 内 delegate rejection 不包（一律吞落 dispatched:false，无 renderer 直抛消费面——死码；上抛路径已由通道级 coded 覆盖，测试锁定）
- **renderer 单源解析**：`rpc-error.ts` `parseRpcErrorCode`（regex 从 DelegatedTaskCard 上提）+ `rpcErrorMessage`（展示剥前缀）——消费面统一（DelegatedTaskCard×3 / hub-view / hub-group×2 / hub-delegation×2 / hub-mirror / WorkgroupSidebar×2 / CreateTaskDialog）
- **humanizeViewError code 优先**：以 hub 仓实码核对（forbidden/node_offline/internal/bad_request/not_found/unknown_method）——仅 node_offline 一义按码映射；**forbidden 两义（同组校验/consent 关闭 hub 同码不同文）剥前缀后子串判别**；无 code/未知码回落子串（双保险，人话文案逐字不变）
- **资源协议**：全部 vitest 一律 `--maxWorkers=2 --minWorkers=1`（峰值内存受控 ≥84% 空闲）；sweep 保留项注释写明（HTTP 直传/本地通道/MirrorWizard wire 级三族）
- 测试：electron 5173 / renderer 3023（新增通道清单锁 22×2 + humanize 四路径 + 双侧 fixture 等值锁）

版本 `2.1.0-alpha.42`。

## [未发布] — 节点互联 M4.0：沉淀清偿批

无新功能面。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m4.0-sediment.md`（Momus OKAY）。

- **C6 票桶清偿**：D1（P3）修复——资源库 hub 来源计数不随目录发布事件更新，根因 `onResourcePublished` 只记角标不重拉列表（与撤回事件不对称），对称化 `void get().load()` + FIX-2 早退改条件 set（取高与重拉互不影响）+ 回归锁三例；ArchivePanel.test 缩进对齐（M3.4 oracle 遗留观察）；pullNodes 只增不删维持 M2.5 A6 设计边界（关闭）
- **C5 e2e 沉淀一（新 `task-dependencies.spec.ts`，5 场景单实例）**：M3.3 依赖链入回归——批量 `::` 建链/blocked 角标悬停/双闸拒绝人话含 T-id（UI 面抽屉 + IPC 面 task:start 双通道）/DAG 分层只读/A 完成解锁正负双控/批量 4 成 1 败 per-line 展示；零拖拽零几何依赖
- **C5 e2e 沉淀二（`hub-distribution.spec.ts` 场景 7/8，多实例）**：M3.1 HITL 代答入回归——mock hub 增 `task.answer` 处理 + hello protoVer 1.5.0（常量锚定 protocol-pin 同步义务）；主链 A 委派→B 真实收派（task.assigned→委派会话→首拍 running 落行）→waiting 拍→批准两段确认→「已远程批准」+ answered 留痕 + hub 收包对账；版本门控负例 hello 1.2.0→代答菜单零出现；mock 边界四条文件头如实锚定（真实链背书=M3.1 真机验收）
- **裁定记录**：M3.4 撤回/目录 e2e 不做（mock HTTP 面失真——tombstone/revision/事件时序；单测 297/5169 + 真机验收已锁）；keychain 验收残留 18 条分域键已清理（裸名未动）
- 验证：electron 5169 / renderer 3012 / e2e 全量 22 passed + 1 既有 skip（零 testIgnore）

版本 `2.1.0-alpha.41`。

## [未发布] — 节点互联 M3.4：资源生命周期与版本对齐（M3 收官）

协议 minor **1.5.0**（全可选字段/事件，无新 RPC 无门槛登记；hub v0.1.9：`SnapshotResourceRef.version?` + `HubCatalog.revision` + `resource.unpublished` 事件 + `POST /resources/unpublish` + catalog 墓碑过滤）。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m3.4-resource-lifecycle.md`。

- **pin `#v0.1.9`**：协议单源升级；protocol-pin 测试扩锁 1.5.0 三面（manifest `resources[].version?` 透传三格 / `HubCatalog.revision` 容错归一 0 且非整数仍拒 / `EVT.resourceUnpublished` 登记）
- **B13 镜像按版本对齐**：`loadHubAccountingSet` 扩为 type→slug→**version**（记账版本单源）；builder 四域收集点写 `version`（**快照定型语义**——记账版本 ≠ 目录 latest 时写记账版本；无记账不带 version = 旧 latest 语义，1.4 manifest 零变化）；`installHubPackage` 增可选 `pinnedVersion`——fresh 下载钉死版（versions 全集预检 + 下载端点 `X-Checksum-Sha256` 探测拿**逐版本权威校验和**，plugin 强校验链由此可用）；alreadyLatest 对 pinned（已装 ≥ pinned 零动作 / 已装 < pinned 升级到 pinned——**镜像升级语义翻转：M2.3「不升级旧版」边界由此打开，且仅带 version 的 manifest 触发**）；版本行不存在/下载 404 → `HubPinnedVersionUnavailableError`，镜像补装沿 stale 模式跳过不中止（unresolvedRefs 可见）
- **B12 撤回/下架**：`POST /resources/unpublish`（Bearer 同 publish 信任模型，leader-only 治理延后为设计边界；幂等无二次事件；404；**不删版本行/blob——下载历史保留**，roadmap 裁定）；resources.unpublished_at 墓碑（hub v7 迁移）+ catalog 过滤 + republish 清墓碑恢复；studio 侧 `unpublishHubResource` + IPC `hub:unpublishResource` 三层 + 资源卡「下架」armed-confirm（**仅 hub 来源卡**——builtin/custom/marketplace 零变化；确认文案含 slug 与「已安装节点不受影响」）；404 → 「资源不存在或已撤回」toast；`resource.store` 消费 `resource.unpublished`（清该 slug 全部类型角标键 + 触发一次 load 刷新目录）
- **B10 目录增量合并与持久化修订号**：hub catalog 增持久化 `revision`（hub_meta，发布/撤回事务内递增——**取代请求时现打的 updatedAt 作为变更判据**，studio 容错缺省 0 不判变）；studio 目录源事件合并 `applyPublished/UnpublishedEvent`（upsert/剔除 cache 与 lastGood items，幂等按 slug 终态，revision 不伪造；事件桥形状先验，异形整条丢弃）——**发布/撤回即时可见，消 5min TTL 盲窗**；全量拉取仍权威路径（TTL 不变，乱序由幂等终态 + 全量自愈）
- **D1 修复（验收 P2）**：Toast 收敛 App 壳全局单挂载（模块级单例 store 多挂载即重复渲染；task-board 三处旧挂载移除）——资源库页下架反馈真实可见
- 测试：hub 297（+19）/ electron 5169 / renderer 3009；真机验收 UC-1..6 12/13 + D1 修复复验

版本 `2.1.0-alpha.40`。hub 侧 `v0.1.9`（tag `v0.1.9` = `fbd3c3a`）。

## [未发布] — 节点互联 M3.3：任务编排与依赖

studio 本体改造，**协议零改**（hub 0.1.8/1.4.0 与 pin 不动；依赖元数据透传 minor 延后至有真实消费方）。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m3.3-task-orchestration.md`。

- **依赖模型（迁移 070）**：`tasks.parent_task_id` 列 + `task_dependencies` 边表（复合主键/自环 CHECK/双索引）；纯模块 `dependency-graph.ts`（detectCycle 返回环路径/unsatisfiedDeps 仅 completed 解锁、悬挂边不阻塞）；写路径单点 `relations.ts`（同事务全图环检测——id 预生成→检测→插行插边；setRelations 全量替换且被替换关系分别剔除防环漏检）
- **blocked = 派生态非第 10 状态**（M3.1 waiting 先例）：listTasks JOIN 批量派生 `blocked/blockedBy`——双看板镜像 9×5 锁、状态机、七态映射零破坏
- **四派发闸**：executor peek（NOT EXISTS）/ retryDispatch / move assigned+active / startTaskAndKickoff——统一人话「存在未完成依赖（T-x）」，blocked 不进 queued/派发（roadmap 逐字）
- **批量 IPC `task:createBatch`**（上限 50，per-item union——部分成功允许，与旧逐行循环语义等价）；CreateTaskDialog 改单 IPC；行语法扩展 `标题 :: T-1,T-2`（无依赖行解析零变化；外派路径不解析——协议零改边界测试锁死）
- **DAG 视图**：laneMode 第三值 dag（Network 图标 pill 沿既有形态）；`task-graph.ts` Kahn 分层（层内保输入序、环回退平铺+警示行）；DagLayerColumn 复用 BoardColumn 容器 + 既有卡渲染，**只读无拖拽**（语义边界注释）；blocked Lock 角标（BLOCKED_STYLE 单源）+ blockedBy 悬停摘要
- **agent 路径**：task-tools CreateTaskInput + dependsOn?（relations 同源校验）

版本 `2.1.0-alpha.39`。

## [未发布] — 节点互联 M3.2：远端可见性补全

协议 minor **1.4.0**（view.workspaces + view.files + view.* 载荷可选 groupId 消除 commonGroupId 任意单组歧义）。设计见 momo-hub 仓 `docs/specs/2026-10-29-momo-hub-m3.2-remote-visibility.md`。

- **协议 1.4.0（hub v0.1.8）**：VIEW_RPC 增 workspaces/files（METHOD_REQUIRED_MINOR=4 首批 minor-4）；既有 6 方法 req 增可选 `groupId?`（缺省回落 commonGroupId 旧路径，旧形状零变化锁）；限额 path≤512 / entries≤500 / read≤256KB(base64)
- **hub**：提取器 groupId 优先回落 target 推导（8 方法统一）；handleView 带 groupId 时 isMember 同组校验（多组消歧，MC6 锁）；新方法走既有 forward/consent/超时零新逻辑（hub 278 tests）
- **studio worker**：workspaces 投影白名单三字段（**不暴露 directoryPath**）；files 复用 WorkspaceFS（无 extraRoots 只读域；assertInWorkspace 越界/符号链接逃逸→not_found anti-probe）；双截断 + base64；零写 SQL（只读静态断言覆盖）
- **studio leader**：picker 门控 hubSupportsMinor(4) 切远端清单（带选中组 groupId，铁律 5）+ 旧 hub 回落本机；RemoteViewPane 第五「文件」tab（懒加载目录树 + 文本预览 + 截断徽标，复用既有容器形态）；全部 view 调用携带 groupId（electron 5063 / renderer 2956）

版本 `2.1.0-alpha.38`。hub 侧 `v0.1.8`（tag `v0.1.8` = `776e965`）。

## [未发布] — 节点互联 M3.1：HITL L2 远程代答

补齐 HITL 链路最后一环：worker 写授权等待时 leader 远程批准/拒绝。协议 minor **1.3.0**（首个 minor-3 方法落地，M3.0 能力门槛首次实战）。设计见 momo-hub 仓 `docs/specs/2026-10-28-momo-hub-m3.1-hitl-l2-answer.md`。

- **协议 1.3.0（hub `v0.1.7` + studio pin 升级）**：新 RPC `task.answer`（leader-only，`METHOD_REQUIRED_MINOR` 首个显式 minor-3 登记）；`waiting` 一等态（running↔waiting 由 worker 上报 kind 驱动，**状态单源**——answer 只写决策列不迁移状态）；决策四列（db v6：answered_by/answer_decision/answer_message/answered_at）；`task.answered` 事件（定向 leader）；新错误码 not_waiting/node_unsupported/answer_timeout
- **hub 侧全链**：handleAnswer 六步（taskId 反查提取器守卫 + handler 复核**双校验**；worker 在线检查；**worker minor≥3 门槛**——M3.0 管道首次实战，旧 worker 得 node_unsupported 可读降级；view 模板 per-forward 10s timer 可注入；幂等口径 worker 自报 stale）；canTransition 矩阵 36→**49 对**（7×7 全覆盖）；onNodeOffline 补 waiting→interrupted 生产者
- **studio worker 侧**：`handleHubRequest` 增 `task.answer` 分支（mirror.apply 模式；纯处理器 `delegation-answer.ts` 注入端口）——**复用本机代答原语零新机制**：approve=聚合 pending dirs 一次 `grantWriteDirs`+逐条清除（子进程 2s covered 轮询原地重执行）；deny=广播+`clearPendingOnDeny(sessionId,[])` 整会话；无委派/无 pending→stale 幂等
- **studio leader 侧**：IPC 三层 `hub:taskAnswer`（RpcRemoteError.code 以 `[code] message` 前缀编码过 Electron IPC #24427）；`renderer/src/lib/hub-capability.ts` `hubSupportsMinor` 镜像 protocolSupports + **双侧契约测试**（同 fixture 等值，error-prefix 模式）；委派卡等待态 + leader 视角 + minor≥3 门控下出「批准/拒绝节点写入」两项（armed-confirm）；成功/stale/版本过低/原文四类 toast；`delegation-sync` 增 `answered` 留痕（保守解析）+ `task.answered` 事件桥 + 七态映射（waiting→in_progress 看板映射）
- **不做 `task.waiting` 事件**（spec §3.4 裁定：leader 等待展示已有 progress kind 单信号通道且被 A-10~A-14 锁死，双信号必漂移）

版本 `2.1.0-alpha.37`。hub 侧 `v0.1.7`（tag `v0.1.7` = `b60ba2d`）。

## [未发布] — 节点互联 M3.0：收官清理与协议前置

无新功能面的清理批 + M3.1/M3.2 的兼容性前置。设计见 momo-hub 仓 `docs/specs/2026-10-28-momo-hub-m3.0-closeout.md`（三路探查回填定稿，Momus OKAY）。

- **协议能力协商前置（T1，hub `v0.1.6` + studio pin 升级）**：hub 侧新增方法级 minor 门槛——`METHOD_REQUIRED_MINOR` 全量登记（1.2 基线全表=2，分发守卫对 1.2 节点**零行为变化**，形状锚点锁死）、`unsupported_method` 结构化降级（载荷带 `method`/`requiredMinor`，message 含双方版本；未入表仍 `unknown_method`，一义一名）、`minorOf`/`protocolSupports` 语义分层（minor=向后兼容新增）。studio 消费管道：`hubProtoVer` 版本管道（hello 读 `HelloRes.protoVer` → `HubStatus`/`hub:stateChanged`/设置面板「hub 协议版本」行）；错误 code 传播修复两丢点（`RpcRemoteError` 带 `readonly code`；hello 拒绝透出 `lastErrorCode`，mismatch 专属文案）；`m2-integration` 模拟 hub 由严格相等对齐真实 major-only
- **hub 监听地址硬化（T4，hub 仓）**：`MOMO_HUB_HOST` 可配，默认收紧 `127.0.0.1`（原 `*` 绑定防疏忽暴露）；显式 `0.0.0.0` WARN 提示；非法值回退默认+WARN；Dockerfile 显式 `0.0.0.0` 维持容器端口映射语义
- **非 2xx 下载人话化（T2）**：`describeHttpDownloadFailure` 映射（404→资源包不存在或已下架 / 403→无权访问 / ≥500→hub 服务异常 / 兜底），接入 `marketplace/installer.ts` downloadFile 汇聚点（resource+plugin 两条 hub 安装链同源覆盖）；`HTTP <status> <脱敏url>` 原文只进主进程日志；`DOWNLOAD_HTTP_FAILURE_PREFIX` 按「一义一名」退役（无生产者），兜底前缀更名 `DOWNLOAD_HTTP_FALLBACK_PREFIX`。Smithery 详情接口（非 hub 端点）不套 hub 文案
- **renderer 测试超时固化（T3）**：`hookTimeout: 60000` 进 `renderer/vitest.config.ts`（monaco 全量并行加载背景注释）——全量测试零 CLI 参数跑绿
- **keychain 门面作用域化（T5）**：作用域上提到 `keychain.ts` 门面、加在**服务名**——默认 profile `'Momo Studio'` 字节不变（既有用户 key 零影响）；隔离 profile `'Momo Studio-<hash8>'`（sha256 完整路径前 8 hex，防 basename 碰撞）；`creds.ts` 自有作用域退役回归裸 `hub.deviceToken` 键（门面分域接管，D2 无迁移裁决沿用——隔离实例重新 enroll）；boot 接线 `wireKeychainScope`（Electron `userData` 路径 vs 默认值）
- **CI e2e 解禁（T6）**：根因实锤 = GitHub macos-latest 显示器 1024×768（workarea ≈1024×677）——看板失败为已关闭列中心在视口外（指针可达性死区，dnd-kit over=null），browser 失败为 resize 增高腿被 AppKit 钳制；**两条 spec 真实适配**（非 skip 守卫）：kanban 拖拽手势内程序化滚动泳道（dnd-kit 6.3.1 droppable rect 拖拽开始一次性测量——滚动前置到激活位移前，源码+artifacts 双证据）、browser resize 改偏移无关稳定性收敛（视图高位移 ≥40 且 600ms 不变）；新增钉几何 harness `E2E_PIN_GEOMETRY=1024x677`（本机复现 CI 几何零往返）；**删除 `testIgnore`**，PR #2 CI 首次零隔离全量 e2e 全绿
- **M2.5 条目归因更正**：「拖拽时序/多窗口」→「runner 显示几何」（M3.0 T6 按 run 40676120418 artifacts 复核，追加注记保留原文）

版本 `2.1.0-alpha.36`。hub 侧 `v0.1.6`（tag `v0.1.6` = `489c067`）。

## [未发布] — 节点互联 M2.5：尾巴清偿与 M2 系列冻结

**M2 系列最后一期**。只清「有用户可见影响」的尾巴，并把能力缺口一次性显式关闭。设计见 momo-hub 仓 `docs/specs/2026-10-28-momo-hub-m2.5-tail-closeout.md`。

- **角标播种（A1）**：资源库目录**成功**加载后按类型一次性播种「可更新」基线（`seedHubUpdates`），重启/离线/带外目录变更后不再丢失更新入口；门控 = `hubStatusKnown && degraded===false && notEnrolled===false`（状态未知/未接入均不播种）；卡片三态——未拉取时不显示角标、**也不再说「已是最新」**（消除无依据断言）；事件增量路径保留
- **下载失败人话 + 单前缀（A2/A3）**：`describeNetworkError()` 五类映射（域名/拒绝/超时/证书/重置）+ 兜底「网络请求失败」，只包 fetch 抛错，原文进日志；错误前缀集合单点（导入/启停/停用/卸载/重载/**下载资源包/下载失败**）双侧契约测试锁死，`TypePageShell` 与 store 均不再叠前缀。**非 2xx 仍为 `下载失败: HTTP n`（按 plan 硬约束保留，人话化归 M3）**
- **节点清单补拉（A6，M0 起跨 6 期）**：新 IPC `hub:getNodes` 读主进程 `presenceSeed`（hello 快照 + presence 增量），冷启动/面板打开立即可见全部在线节点；拉取**只增不删**（删除仍归 offline 事件）；**零 hub RPC、零协议变更**
- **历史 concern 核实出栈（4 条）**：device token keychain 残留=FIXED（三条失效路径均清）；`*:18787`=NOT-A-DEFECT（验收期端口，产品默认 8787）；B 窗口重载=FIXED（底层 D1 已修）；凭证截断=NOT-A-DEFECT（token 不出主进程、不进日志，启动横幅为全值）
- **CI e2e 首次真实跑通**：PR #1 三轮实测（pnpm 版本冲突 → 2 条环境性红 → 隔离后全绿）；`browser.spec.ts` / `kanban-drag.spec.ts` 在 GitHub macOS runner 上确定性失败（拖拽时序/多窗口），已 `testIgnore` 隔离并留解禁条件（本地仍跑）。**更正（2026-10-28，M3.0 T6 按 run 40676120418 artifacts 复核）**：真实根因为 runner 显示几何——macos-latest 显示器 1024×768、最大化 workarea ≈1024×677；看板失败 = 已关闭列中心在 1024 视口外（指针可达性死区，dnd-kit over=null），browser 失败 = resize 增高腿被 AppKit visible-frame 钳制（677 上限；导航/popup 收编/下载拦截/overlay 在 CI 全通过），「拖拽时序/多窗口」归因失实；两条 spec 已按几何适配（拖拽手势内程序化滚动泳道 / resize 断言腿改收缩）并删除 `testIgnore` 解禁
- **B 组能力缺口一次性关闭/迁 M3**（逐条理由以 spec §5 为决议正文；B13 的 M3 前置条件 = manifest `resources[]` 增可选 `version`，缺省语义不变）：B1 HITL L2 远程代答 · B2 远端空间清单 RPC · B3 多组 UI · B4 文件树远程浏览 · B5 无候选自动轮询 · B6 任务源接入 · B7 委派编排 · B8 远端代发/远程写 · B9 子节点反向配置推送 · B10 镜像增量合并 · B11 本地 stdio MCP 分发 · B12 hub 资源删除/下架 · **B13 镜像按快照版本对齐**（A4 撤回：快照 `SnapshotResourceRef` 无版本字段，需协议扩展）
- **已知限制**：A5 readonly 即时拒标记进程内易失=**设计边界**（重启仍由只读约束段 + HITL 超时拒兜底，持久化归 M3 权限子系统）；hub 通配绑定 `0.0.0.0` 与 `MOMO_HUB_HOST` 硬化归 hub 仓；隔离 profile 的 provider keychain 孤儿键归 M3（服务名未随 profile 作用域化）

版本 `2.1.0-alpha.35`。

## [未发布] — 节点互联 M2.4：失败路径如实化与收尾硬化

无新功能面的收尾批——把「失败路径说谎」清零，补齐测试/CI 护栏，理顺分层。设计见 momo-hub 仓 `docs/specs/2026-10-28-momo-hub-m2.4-failure-honesty-hardening.md`。

- **失败如实化（M2.3 Important-1 根治）**：`HubCatalogLoad` 增 `stale`（仅 `loadFresh` 失败回落时 true，**不写退避/不置 degraded**——P2-9 浏览零刷屏语义不破）；安装链 6 格判定矩阵——hub 不可达时**不再冒充「已是最新」**，改 `HubCatalogStaleError` 人话（「无法确认 hub 上的最新版本（网络不可用）」）；null 条目也不再误报「已下架」；镜像补装遇 stale → 跳过并记入既有 `unresolvedRefs`（协议零变更），其余资源继续
- **provider 错误原文透传（验收 D1 根治）**：断点在 `delegation-ports` 的 `watchTurnProduct` 只映射 status——改为读终态 final 事件的 `payload.error`；新建 `util/redact.ts`（密钥正则族集中，含 `token=`/`access_token=` 可选形态）+ **code point 安全截断 300**+`…`；`\n||details||\n` 分隔符拆分：主文案进卡面、技术详情脱敏后落日志（卡面不再印分隔符）
- **一致性与分层**：`handleOnline` 重启补拍消费 `record.reason`（leader/worker 对称）；`config.skills` 按 slug 首见去重（`config.resources` 既有 type+slug 全局去重保持原样）；`hub/accounting.ts` 抽取（仅 15 行裸查询，自愈链/目录缓存留在 mirror-applier）+ 双架构锁防回环
- **测试护栏**：forks IPC 守卫提升为共享 `electron/tests/setup/`，`main-forks` 一并挂载（消除潜在事件污染通道）
- **CI 纳 e2e**：新增 `.github/workflows/e2e.yml`（`push`/`pull_request` → main；`build` → **electron-rebuild（ABI 149）** → `pnpm e2e`；失败上传 `test-results/`）——既有 `build.yml` 仅 tag 触发，挡不住选择器/等待漂移回归
- **契约注记**：`HubInstallOutcome.cachePath` 可能为空串（发布回填行），存在性以账表为准；hub CHANGELOG 补记 items 排序取 semver-max 行 publishedAt
- **验收**：UC-P1-1~3 真机 pass；UC-P1-4 真机 pass（不可达 provider 路径，reason 含 `fetch failed：bad port`）；UC-P2-1 以单测证据（ABI 149 期间不跑 node vitest）；UC-P2-2 真机 manifest；UC-P3-1 静态校验 + 本地等价全量 e2e 15 pass/1 skip
- **已知限制**：无终态 final 事件时仍回落「未知错误」（真兜底，不伪装原因）；provider 失败卡面为既有双层契约的主文案（原始 401/响应体落日志不进卡面）；下载层失败仍以英文技术串呈现（`fetch failed`，M2.5 票）；**资源卡「可更新」角标仅由 `resource.published` 事件驱动**——重启/离线/带外目录变更后需等下一次发布事件（M2.5 首位票：`load()` 后一次性播种）；镜像对已装旧版不升级（既有镜像语义，M2.3 起记录边界）；e2e CI 首跑需推送后实测（预案：收窄 `--grep hub-distribution`）；本地 stdio MCP 分发域外维持

版本 `2.1.0-alpha.34`。

## [未发布] — 节点互联 M2.3：版本取值链修复与债务清偿

hub 侧 `v0.1.5`（目录 latest 语义 semver 化——乱序发布不回退；协议包仅注释语义更新，零字段变更）；studio 侧 pin 升级 `#v0.1.5` + 版本链四点修复 + 通道/锁面债务 + 测试基建与回归沉淀。设计见 momo-hub 仓 `docs/specs/2026-10-27-momo-hub-m2.3-version-chain-debt.md`。

- **版本取值链修复（验收 D3/O-1 根治）**：安装/更新链强制 fresh 目录（绕 TTL/退避/lastGood 陈旧快照——装旧版根因）；已装判定 semver 化（target ≤ 已装 → 如实「已是最新版本」零动作，根治同版幂等静默假成功）；可更新角标 semver 前进判定（替代字符串不等）；消 hubUpdates 键条件化。新 `version-compare.ts` 单源（数值段/缺段/预发布/非法段容忍）— 与 hub v0.1.5 私有实现契约锁（同输入同输出表）
- **hub v0.1.5**：目录 latest = versions 全集 semver max（时序乱序回退修复）；versions semver 降序
- **worker reason 通道**：`DelegationRecord.reason?`（kv 可选字段零 DDL）——runner settleRun 同源落账本 → sync 写 worker 本机卡 errorMessage（leader 侧对称面补齐；缺席回退老数据零改写）
- **锁面补强七件**：双源单卡锁 / loadHubAccountingSet 导出契约化 / 回填缓存守卫+自愈 / collectSkills 未计入 warn / installProgress 常量契约测试 / CHANGELOG 补句 / **workspace.store load() 保 active 守卫**（消除全关标签后 listChanged 复活 + notifySwitch 无条件重放——漂移排查 P-A 路径）
- **测试基建**：agent-threads 组迁 forks 池（SIGSEGV NAPI 析构债根治，两跑稳定零差）；hookTimeout 10s→30s；monaco diagnostics 三关（unhandled rejection 噪声）
- **e2e 回归沉淀**：`tests/e2e/hub-distribution.spec.ts` 六场景（发布→记账/manifest 携带/全新 profile 零 unresolved/readonly 即时拒/版本链前进/已是最新如实）——mock hub 五端点 + ws 定向 + 本地 OpenAI 兼容 mock LLM，零外网；另修两处既有 e2e 测试侧债（创建空间异步等待竞态 / 提交键改名失配）→ 全量 e2e 15 pass
- **真机验收**：版本全链四段（v1 装→v2 前进→乱序不降级→镜像补装 v2 同 checksum）+ P2 四项全 pass；零 P0/P1/P2
- **已知限制**：worker 运行期 provider 失败 reason 泛化为「未知错误」（原文未透传，M2.4 票）；镜像快照 config.skills 同 slug 冗余（resources/落装正确，去重 M2.4 票）；CI 未纳 e2e（选择器漂移风险，M2.4 票）；本地 stdio MCP 分发域外维持；readonly 标记进程内易失（重启降级）

版本 `2.1.0-alpha.33`。


## [未发布] — 节点互联 M2.2：私有资源分发链闭环与打磨

hub 仓零代码改动（v0.1.4 不变）；studio 侧分发链泛化 + 11 项打磨票 + 类型债清偿。设计见 momo-hub 仓 `docs/specs/2026-10-27-momo-hub-m2.2-distribution-closure-polish.md`。

- **发布记账回填泛化**：agent/skill/mcp/plugin 四类发布成功统一回填 `installed_packages` `hub:{slug}` 记账（幂等升版单行 + item_type 限定防牵连 + 记账失败不翻转发布回执）——「发布 → 记账 → 快照携带 → 目标先装后落」闭环补完最后一环；发布入口对 marketplace 源 skill 开放（canPublishToHub 单点门控，防生效性≠可见性漂移）
- **发布打包链修复**：marketplace 装面 skill 发布 slug 推导错误（版本号当 slug 静默错名上传）修复——slug 取 skill_definitions 行；已发布 custom skill 镜像改走 hub 补装位（collectSkills 内嵌不查记账的断裂修复，验收 D1）
- **镜像 S2 分桶**：SnapshotSummary 增 skillResources/skillEmbedded——差异摘要「N 补装 + M 内嵌」与实际装包数一致（D8 清偿）
- **委派域三票**：readonly 档写工具即时拒（不走等待/超时，kind='denied' 三处联合扩展）；批量提交超限预检提示（不拦提交）；failed 外派卡 reason 全文（title 悬浮 + 摘要优先 errorMessage）
- **资源域三票**：saveAgentDefinition 改真 upsert（INSERT OR REPLACE 的 DELETE 侧触发 FK 级联静默清成员——M2 D3 根因修复；def 复用限 marketplace 血统，异源同 slug 行不动）；来源筛选切换即重拉；（S2 分桶见上）
- **镜像 worker UX 两票**：大包补装进度通知（hub:installProgress 三阶段 + 512KB 字节节流 + 右下角条栈）；两步确认臂态倒计时（useArmedConfirm 公共 hook）
- **壳杂项三票**：0-ws 态设置可达（MiddlePanel 分发前移 + SettingsView 全局分类放行，ws 级分类占位）；catalog 失败指数退避（60s→5min→30min 封顶，成功清零）；ensureWorkspace 错误改写收窄（仅 EACCES/EPERM/EROFS 标「工作目录不可写」）
- **债务清偿**：electron test 类型债 76 条清零（typecheck 检查面闭合防回弹）
- **真机验收**：UC-P1-3 全新 worker 全链（hub catalog→A 记账→manifest resources→B 零 skill unresolved 四件套）+ 恢复性场景（构建步硬失败→重发幂等自愈）+ P2 抽验 9/9
- **已知限制**：hub 资源升版链版本停留（验收 D3——「更新」回执成功但版本不变，M2.3 票）；安装取旧版（latest 解析，同族）；本地 stdio MCP 分发域外维持；worker 本机 failed 卡 reason 无通道（M2.3 票）；readonly 即时拒标记进程内易失（重启降级——回落约束段 + HITL 超时链承载，T3 documented）；agent-threads 测试组 NAPI 析构竞态（SIGSEGV 既有债，评估迁 forks）



## [未发布] — 节点互联 M2.1：工作组 IA 重分配 / 统一任务模型 / HITL

hub 侧两个 payload 透传补丁（`v0.1.3` permissionTier / `v0.1.4` progress.kind，均向后兼容可选字段——hub 侧账目见该仓 CHANGELOG）；studio 侧 protocol pin `#v0.1.4`。设计见 momo-hub 仓 `docs/specs/2026-10-26-momo-hub-m2.1-workgroup-ia-unified-tasks.md`，视觉合同 `.omo/previews/hub-ia-fullapp.html`（6+1 屏）。

- **工作组一等视图（IA 迁移）**：活动栏第 6 项「工作组」——监控台（组/成员 presence+负载/节点卡/在跑任务行/组操作菜单：邀请码重生成·转移组长·退组）+ 未接入空态就地接入（D2 空态困死治愈；0 工作空间可达——验收 D1）；查看全宽化（空间选择器 + 四页签主区整体替换，替代设置页内嵌 640px）+ 侧栏「查看中」态
- **设置瘦身**：节点互联仅剩迁移说明卡 + 连接 + 隐私与受控；GroupPanel/DelegationPanel/DelegationWizard/旧 ViewPanel 退役（retirement 零引用锁）；全部操作面 13 行消费矩阵归宿无丢失
- **统一任务模型**：执行位置=任务路由属性（本机/组内调度/指定节点），看板唯一创建入口——本地+外派任务同列混排（外派卡六态徽标+节点/来源徽标+进度行+取消两步/重试派发/失败重派）；批量模式（多行任务书统一路由+预检）；未镜像空间守门降级仅本机
- **least-busy 调度器**：leader 端纯函数（在线 ∧ 已镜像 ∧ running 最少，字典序破平局）；无候选留待处理不轮询；镜像登记表（workspace.mirrored 广播累积持久化——四消费方同源）
- **HITL 三层最小核**：L0 权限档位（readonly=会话级零授权+只读约束前置段 / sandbox=预授予工作空间写授权 / confirm 默认执行端确认）；L1 超时自动拒（默认 15min 可配 1-120——denied+steer 注入，双倍超时 failed 兜底不永卡）；L1b waiting-input 进度信号（write-blocked 单漏斗信号源；恢复自动去态全链防粘滞）；leader「等待节点确认」/worker「等你确认+来自节点」双侧卡 + 监控台徽标
- **真机验收修复（D1-D6）**：0-ws 主壳化（工作组零前置可达）；镜像携 defaultAgent 段（新 worker 默认实例在位，首派不再必拒）；workspace:listChanged 广播（镜像空间 UI 即时可见）；模型绑定 ghost 自愈；targetNodeId 回执回写（未知节点徽标）；取消两步确认
- **测试**：`tests/hub` 326 用例；renderer 2805；electron 全量 4858；真机 33/39→修复后冷启动全链 pass
- **已知限制**：调度无候选不自动轮询（待派发卡手动「重试派发」）；HITL 远程代答（leader 经 hub 回复确认）为 M3 议，本期确认仅在执行端就地处理+超时自动拒；任务源（插件/cron/外部 TODO）不在互联域——多元入口接入统一任务管道属插件生态，互联设置零占位；查看选择器 v1 列本机空间名（远端空间清单 RPC 为 M3 议，RM-M21-9）

## [未发布] — 节点互联 M2：工作组 / 镜像 / 委派 / 远程查看

hub 侧（独立仓 momo-hub `v0.1.2`，协议 1.2.0）交付工作组内核、快照存档 + 镜像两段式、委派账本 + 续传、查看转发 + consent、快照模型绑定可选段（hub 侧账目见该仓 CHANGELOG）；studio 侧四域全链接通 + protocol pin 升级 `github:bearangel/momo-hub#v0.1.2`（M2 私有 wire 段随 tag 发布，本地镜像模块补单源指针注释 @ v0.1.2 后保留——hub 无 `MirrorApplyOutcome`/`extractModelBinding` 本地类型导出，切换 import 得不偿失）。设计见 momo-hub 仓 `docs/specs/2026-10-24-momo-hub-m2-distributed-workgroups.md`。

- **前置小票（M2a）**：keychain 实例作用域（D2——多实例并行凭证互不踩踏）；资源库角标锚定已装版本（D7）；凭证作用域改全路径派生——根除同名隔离目录互撞（验收 profile 形态）
- **工作组管理**：组面板（创建/邀请码加入/退出/成员列表）+ 组 RPC 关联器 + presence 融合（组内在线状态并入节点互联面板）
- **快照构建器**：manifest 清单全量（agent 成员/团队/MCP/skill/插件/provider 引用/偏好 + 默认模型绑定可选段）；红线零渗漏（无 provider key/无 url 凭证头/无聊天历史，构建侧单测锁）；资源引用分流（slug 引用 vs 内嵌 custom 定义）；MCP 无记账告警补丁
- **镜像应用器 + 向导**：先装后落（M1 资源仓补装缺失 slug → 配置整体替换）；conflict 差异摘要两步确认（新增/移除/变更计数）；并发对账（mirrorId 对账键，伪造回执忽略/重复回执单次结算）；unresolvedRefs 软失败分列；向导四步流（预览获批稿）
- **委派执行器 + 面板**：委派会话独立执行（MC1——与本地会话隔离，首次 running 上报建会话）；前置检查（拒派 declined）；500ms 合并节流进度批（excerpt 恒非空）；断线 interrupted + 重连续传（running 恢复窗口）+ 取消；面板六态列表 + 会话式进度流 + 取消两步确认 + 新建向导；回合观测界定与端口回归锁
- **远程查看服务端 + 四视图面板**：workspace / files / messages / 会话流四组装器；尾部订阅（view.tail → view.appended 定向）；consent 上报链（默认 true / 断线清除 / 变更重报）；面板页签 + 回放分页（含头窗口——修单会话稠密 rowid 丢尾事件）+ 实时追加 + 只读红线断言
- **真机验收修复**：镜像模型绑定段透传（D4）；续传就绪等待（D6——前两次拒绝第三次成功语义）；回放刷新自愈
- **测试**：M2 三段集成测试（镜像/委派/查看全链 + consent 语义）；`tests/hub` 17 文件 210+ 用例全绿
- **已知限制**：UI 单组形态（一节点一组，多组 UI M3 议）；委派为单任务粒度（无编排/依赖图）；委派结果以会话消息流形态在查看面消费（拉取结果文件 M3+ 议）；文件树远程浏览不在版（M2 后跟进项——M2.1 票，spec §9）；镜像只做整体替换 + 差异摘要确认（无增量合并）；跨组路由/组间可见性不做

版本 `2.1.0-alpha.32`。

## [未发布] — 节点互联 M1：hub 私有 marketplace（资源分发）

hub 侧（独立仓 momo-hub `v0.1.1`，协议 1.1.0）交付资源仓三端点（发布 multipart 流式收包 / 目录 HubCatalog / 下载 blob 流）+ 发布事件广播（`resource.published`）；studio 侧四类资源（agent / skill / mcp / plugin）发布与安装全链接通。设计见 momo-hub 仓 `docs/specs/2026-10-24-momo-hub-m1-resource-distribution.md`。

- **四类资源发布编排**：打包形态各异（agent 定义→manifest.yaml 可逆 + README / skill cachePath 目录整包 / mcp package.json stub（name=npx 包名）/ plugin 委派打包链）→ multipart 上传（manifest part 先于 package part 定序契约）→ 错误映射人话（409 该版本已存在 / 413 超 200MB / 401 连接失效）+ C3 范围守卫（仅 custom agent 可发布、mcp 仅 npx 形态、url 红线拒）
- **插件发布打包**：白名单 walk（node_modules / .git / 数据目录不入包）+ 越界拒绝 + 归档校验和锚定（与 hub 端服务端自算对称）
- **hub 源安装链**：agent / skill / mcp 复用 marketplace 缓存链（hub origin 注册下载信任集放行 http + sha256 校验）；plugin 走归档链（checksum 强制 / tar 成员路径守卫 / symlink 与 FIFO 拒 / manifest.id 与 slug 锚定）复用 `finalizePluginInstall` 与本地 zip 安装完全等价；资源库 hub 第五源页签接入（已装去重 + 幽灵账兜底行）
- **发布对话框与更新角标**：发布入口矩阵（agent 编辑 / skill 卡 / mcp 设置 / 插件设置）+ `resource.published` 事件链 → hub 页签「有更新」角标四态反馈
- **M1 收口扫尾（T15a）**：`hub:{slug}` 跨类型记账防误删（`installed_packages` 按 item_id + item_type 双键删除，卸载/重装/级联三处全收口）；hub 插件 tar 解压炸弹守卫（累计 200MB / 5000 条目，与 zip 链同闸单源）；发布归档体积本地预检（tar 后按实际尺寸 >200MB 拒——避免白传满额包才被 hub 413）
- **已知限制**：hub 资源不可删除/下架（版本不可变 409）；mcp 仅 stdio npx 形态可发布（url 形态无本地包可打）；插件发布不含 node_modules（依赖解析 M1 不做）；目录 TTL 缓存更新窗口盲区（窗口内他节点新发布对本机不可见，角标依赖事件+TTL 双通道）；hub origin 为 http 明文时无内容真实性——checksum 仅防损坏不防篡改（catalog 与包同信道），公网暴露场景应 TLS 反代 + `MOMO_HUB_PUBLIC_ORIGIN`

版本 `2.1.0-alpha.29`。

## [未发布] — 节点互联 M0：接入独立 momo-hub 服务

节点互联重新起于**独立仓 momo-hub**（`github:bearangel/momo-hub`）：hub 是独立部署的中心服务（bin 入口 + Dockerfile），studio 侧只做**接入方**。协议包 `momo-hub-protocol` 经 **git tag 单源消费**（`github:bearangel/momo-hub#v0.1.0`——tag 即契约，协议源码变更须重打 tag 并 bump studio pin）——信封 / RPC / 事件 / semver 协商语义全部走协议包，studio 不自造 wire 格式。设计见 momo-hub 仓 `docs/specs/2026-10-23-momo-hub-overall-design.md`，实施计划 `docs/plans/2026-10-23-momo-hub-m0-connection-foundation.md`。

- **hub 独立服务接入（协议 v0.1.0）**：HTTP `POST /enroll` 以加入凭证换 device token（哈希落库 / 时序安全比较 / 同名轮换），token 入系统钥匙串；ws 升级鉴权 `Bearer <deviceToken>` → hello 协商（协议版本 + 节点名）→ 注册表广播在线状态。**换 hub 地址强制重新接入**——旧 device token 是旧 hub 签发的，对新 hub 无效（拿它连新 hub 会连出「鉴权失败 + 退避重连」死循环），故换址即停旧连接、清凭证、nodeId 归零、**清陈旧 lastError**，且不起新连接
- **连接层（状态机 / 退避 / 心跳 / 换址重接）**：`HubClient` 三态（disconnected → connecting → online）+ **指数退避重连**（1s 起、上限 30s）+ **心跳判死**（25s 一拍，无 pong 即 terminate 重连）+ hello 协商超时（5s）；per-socket 私有计时器与**身份守卫**——过期连接（已被新连接取代）的 close 不清新连接的计时器、不改状态、不调度重连（否则一条被拒连接会连出两条新连接）
- **设置「节点互联」面板**：接入表单（hub 地址 / 节点名 / 加入凭证）+ 三态状态徽章（已连接绿 / 连接中黄 / 未连接灰）+ lastError 人话原文行 + 在线节点列表（绿点 + 名称 + 「本机」Badge + nodeId 短码）+ 危险区「断开并忘记」**两步确认**（首击描边 → danger 填充「再次点击确认」，3s 自动回落）；IPC 四通道（配置 / 状态快照 / 接入 / 忘记）+ 两推送（`hub:stateChanged` / `hub:nodePresence`）+ preload/types 契约
- **已知限制**：在线节点列表为**事件增量维护**（M0 无补拉——面板打开后新上线的节点才会出现，冷启动仅本机行）；文件树远程浏览与远端交互（跨节点任务委派 M1 / 资源镜像 M2）尚未提供；hub 单点（无多 hub 联邦 / 无高可用）

版本 `2.1.0-alpha.28`。

## [未发布] — 移除 P2P 联网与 LSP 子系统

产品方向整改（spec `docs/specs/2026-10-20-remove-p2p-lsp-design.md`）：**P2P 联网子系统整体删除**（Ed25519 身份 / mDNS 发现 / TCP 直连 / hub 死码 / 资源分享与导入 / 任务只读镜像 / `source='p2p'`，-8783 行）——后续联网统一走 momo-hub（未来单独立项）；**LSP 子系统整体删除**（语言检测 / LspManager / 面板 IPC / 休眠工具链 / devDep，-3416 行）——未来以插件形式回归。migration **063** 彻底清（用户裁定 A）：`tasks.source_node_id` 列 DROP、`messages` 的 lan/hub 镜像行删除、`agent_definitions.default_tools` 的 lsp 休眠引用剔除；`ResourceSource` 联合收窄（builtin/marketplace/custom/smithery）、`MessageSource` 收窄（local/matrix）。**行为影响**：设置页「节点互联」分类消失（12→11）、任务看板远端节点分区消失、资源库 P2P 来源筛选消失。userData 残留文件（`p2p-identity.json` / `p2p-trusted-nodes.json` / `lsp-bin/`）无代码读取，保留不清理。依赖卸载四项（bonjour-service / tweetnacl / ws / @types/ws）+ typescript-language-server（devDep）。版本 `2.1.0-alpha.22`。

## [未发布] — Node 24 LTS + Electron 44 升级

工具链与运行时一步到位切换 Node 24 生态（spec `docs/specs/2026-10-20-node24-electron44-upgrade-design.md`）：**Electron 30.5.1 → 44.9**（内嵌 Node 20.18 → **24.22**，Chromium 124 → 152，ABI 123 → 149——两者原先均已 EOL）；**better-sqlite3 11.10.0 → 12.11.1**（11.x 停更无 Node 24 支持；钉 12 不上 13——v13.0.x 零 prebuild）；@types/node ^24；根 `engines >=24` + 新增 `.nvmrc`；CI 三平台 node 24；AGENTS.md/README 纪律同步。破坏面全量比对后唯一必修：`console-message` 事件迁移 Event 对象签名（level 数字 → 字符串）。行为变化登记：原生 dialog 无 defaultPath 时初始目录改 Downloads（不再记忆上次目录）；`window.open` 弹窗恒可缩放；macOS 最低系统要求升至 13。Electron 42 起 npm 包二进制改为首跑按需下载（postinstall 不再下载）。解锁 codegraph 引擎 Library API in-process 路线（Node ≥22.5 的 `node:sqlite`，整合另立项）。版本 `2.1.0-alpha.21`。

## [未发布] — 插件平台「工作空间维度」补全

真实使用四问题（配置不隔离/面板形态/工具门控/索引挂错）的平台级根治（spec `docs/specs/2026-10-17-plugin-workspace-dimension-design.md`）：① config 声明式作用域（manifest 属性级 `scope: workspace|global`，分轨存储 `config.<wsId>.json`）+ service 工作区多实例（lazy 启动带 enablement 门 / 切换停非当前 / 禁用前缀齐停）；② 面板 page 主区形态（panel.json location 扩枚举，codegraph 迁 page 获全宽画布）；③ agent 级插件工具门控（`agent_definitions.denied_tools` 迁移 061 + 配置 UI 分组开关，运行时 assertToolAllowed 现成）；④ codegraph workspaceRoot 留空默认跟随工作区目录——dape 索引挂错案根治（A2 回归锁）。

## [未发布] — 插件系统 P5 真实 LLM 验收轮

**2026-10-17 真实 LLM 独立环境验收**（bigmodel glm-5.3-flash 真实 key + 隔离 profile，`.omo/qa-reports/2026-10-16-plugin-llm-acceptance/`）：六测试点全通过——onboarding 真实供应商验证、dev 目录注册 + P4 config 表单保存即拉起 service（F1 语义）、**真实 LLM 主动调用 plugin:codegraph/explore + status**（C1 修复后 status 输出真实非零统计）、P4 面板 SVG 渲染 + watcher 外部写增量链（后写入符号出现在图上）、错误路径（未知符号→LLM 收到可行动错误并原样转述）、§8.6 禁用即消失/复启复活。验收抓修 1 缺陷：explore/graph 输出 basename 抹掉目录前缀致 LLM 读文件失败（agent 自愈绕行）——改 rel 路径输出 + 嵌套目录回归锁（oracle M5 升级实证）。

## [未发布] — 插件系统 P5：codegraph 插件本体 + §8 验收锚点闭环

平台扩展机制第五期收官（2026-10-16，spec §2.5/§8 / 计划 `docs/plans/2026-10-16-plugin-system-p5.md`）。**验收锚点交付**：codegraph 插件（五组件真实实现，仓库内 `plugins/codegraph`）注册进真实 App，§8 七场景端到端：6 pass + 1 partial（执行层环境故障待定位，调用链/审计归因真机铁证）。验收当场抓修 4 缺陷（setConfig service 拉起语义 / indexer 二次方炸弹 97s→0.8s / process.send 解构病三处 / 工具错误带栈）。版本 `2.1.0-alpha.20`。

### codegraph 插件（plugins/codegraph，自食本仓 1354 文件/4084 符号/12039 边）
- **索引引擎**（lib/indexer.js，单遍调用点提取 O(文本长度)）：符号四类提取（function/class/箭头/方法）+ 文件级调用边 + blast radius 上游传递闭包 + mtime 增量 + 上限守卫（5000 文件/1MB/忽略 node_modules·dist·.git·二进制）；「regex 近似」语义全程明示
- **工具**：`plugin:codegraph/explore`（定义片段+直接调用方+blast）+ `plugin:codegraph/status`（索引摘要）——child 侧按需增量扫描（双实例语义）
- **service**：workspaceRoot/config 驱动；目录树 watcher（800ms 防抖）+ reindex 队列消费（postToolUse hook 生产→dataDir 队列文件→service 消费——插件内闭环零宿主改动）；graph/stats/explore/reindex RPC；stop 关 watcher（§8.6）
- **面板**：查询框 + SVG 邻域图（中心符号环形布局）+ 统计行 + taskCompleted 事件防抖刷新（§8.5）
- **agent/skill**：code-navigator（systemPrompt 强制「先 explore 再读源码」工作流 + 预配两工具）+ codegraph-usage（图谱 vs grep 选择指引）
- 测试：indexer 7 / tools 5 / service 6（含注册走查与 §8.5 全链）+ .d.ts 类型面

### §8 验收修复轮
- **F1** setConfig 无条件 stop→start service（注册期缺配置的插件补配置后复活——§8.2 真机发现）
- **F2** indexer 单遍重写：全仓全量 97 秒（同步阻塞主进程，boot 冻结+SIGKILL 事故期确证）→ **0.8 秒**
- **F3** plugin-hook-bridge 三处 `process.send` 解构病（真实子进程 `this.connected` 抛错；P3 潜伏、mock 不炸）→ `?.bind(process)` + this 语义回归锁
- **F4** 工具/压缩错误 output 带栈前 3 帧（`[at]`，chat loop 与 executeTool 审计终值两处——可观测性补课；审查 I1 修正初版只覆盖压缩路径的漂移）

## [未发布] — 插件系统 P4：面板协议 + 设置页 config 表单

平台扩展机制第四期（2026-10-16，spec `docs/specs/2026-10-15-plugin-system-design.md` §6 / 计划 `docs/plans/2026-10-16-plugin-system-p4.md`）。「看得见」：iframe 沙箱面板挂侧栏、五消息协议双向通、config 由宿主按 JSON Schema 自动渲染表单（敏感值进系统钥匙串，`${config.KEY}` 注入 MCP args/env）。真实 App 隔离冒烟全链通过（面板握手/RPC/表单落盘/MCP 注入真值/禁用即消失），当场抓修 4 个真缺陷（CSP frame-src / 沙箱 origin='null' 语义 / 资源 id≠插件 id / setConfig 回包缺 schema）。含 P3 审查 minor 清扫：workspaceOpened reason 字段、终态双发文档化、hook_calls 50k 行配额。版本 `2.1.0-alpha.19`。

### 面板协议（spec §6）
- **momo-plugin:// 自定义协议**：只放行插件安装目录内的静态文件（standard scheme——插件间 origin 隔离；穿越/非 GET/跨版本全拒绝；数据目录天然不可达）
- **PanelHost + 面板模式**：活动栏「扩展」区图标 → 侧栏槽让渡给沙箱 iframe（`sandbox="allow-scripts"` 无 allow-same-origin）；三态（loading/加载失败红字重试/通道违规三振断开）；Esc 退出
- **五消息通道 PanelChannel**（v1 全集不设扩展）：ready（主题 token 快照）/ app:getContext / app:subscribe（task·resource·session 域白名单）/ plugin:callService（身份由通道绑定，面板只能调本插件 service）；入站 source 身份主锚 + origin 白名单（沙箱不透明 origin='null' 真机实证）+ 256KB 上限 + 20 条/s 令牌桶三振断开；出站仅发持有的窗口引用
- **panel.json 契约**：`{ panels: [{ id, title, icon: lucide:*, location: sidebar, entry }] }` 安装时拒绝式校验（≤4 面板）；禁用/卸载/重载经 plugin:panelsChanged 推送，面板即消失（§8.6）

### config 表单与注入（spec §2.2）
- **双轨存储**：非敏感 → `<dataDir>/config.json`（原子写）；敏感（`sensitive: true`）→ keytar `plugin.<id>.config.<KEY>`——明文永不回传 renderer（只显在场布尔）；主进程激活边界预热内存缓存供同步消费者
- **Schema v1 子集校验**：type/properties/required/title/sensitive/enum 之外拒绝；写入 overlay 语义（空输入=不变、null=清除、required 终态校验）
- **保存即生效**：写双轨 → MCP 重装配（`${config.KEY}` 展开 args/env，缺失键保留字面量可观察）→ 运行中 service 重启
- **设置页「插件」分区**：schema 自动映射控件（string/number/boolean/enum → 输入框/数字/开关/下拉；敏感 → 密码态 + 已配置徽标 + 清除）；无声明插件空态卡

### P3 审查 minor 清扫
- M1：workspaceOpened payload 补 `reason: 'created' | 'switched'`（切换≠新开，watcher 型插件可辨）
- M2：任务终态双发（taskStatusChanged + taskCompleted 同 payload）文档化于事件目录 + spec §5.1 补注
- M3：hook_calls 50k 行配额（观察者写入计数触发，批量删最旧滞回 95%）

## [未发布] — 插件系统 P3：hooks 事件总线 + service 长驻组件

平台扩展机制第三期（2026-10-16，spec `docs/specs/2026-10-15-plugin-system-design.md` §5 / 计划 `docs/plans/2026-10-15-plugin-system-p3.md`）。「管得深」：插件参与工具治理（preToolUse 拦截）与生命周期（15 事件 + 主进程长驻 service）。

### 新增
- **HookBus 类型化事件总线**：15 事件 × 三分发（emit=fire-and-forget 事务安全 / parallel=并发等齐 / waterfall=preToolUse 专属洋葱式 deny·rewrite）；handler 抛错 fail-open + logger.error；matcher 通配（git_* 式）；分发观察者落 `hook_calls` 审计（每 handler 每插件一条）
- **迁移 060**：`hook_calls` 审计表 + `tool_calls.pre_tool_use` 决策列
- **preToolUse 跨进程拦截**：子进程桥（id 配对 + 5s 超时降级 null + 无 IPC 直通）→ 主进程 waterfall → 决策回写；顺序「插件 → 内置权限 → 执行」；rewrite 后审计记生效值；**装配面 `pluginHooks` 标志零往返短路**（无 hook workspace 不白付 IPC——全量回归实证）
- **postToolUse/postToolUseFailure**：fire-and-forget 通知 + 审计
- **service 长驻组件**：start/stop/handle 管理器（崩溃隔离 + 惰性实例）+ `pluginCtx.callService` 子进程桥（工具/service 两侧——service 侧刻意无 callService 防递归）；启停联动（禁用时按 enablements 反查仍启用 workspace 数）；app 退出 stopAll
- **hooks.json 主进程加载**：`createRequire` 原生语义 + `require.resolve` 规范化缓存键失效（reload 新代码；两坑实证：vite-node 拦截 transform 态 require / macOS realpath 差异）
- **15 事件源**：storage 层 setter 注入（sessions/tasks repo 单点，事务安全分发）；resource/workspace 于 IPC 尾部单点 emit；**插件自身安装/卸载也发 resourceInstalled/Removed**（plugin:* 通道补线——语义缝隙修正）
- **生命周期全接**：install（hooks+service+agents+mcp）/ uninstall（全清）/ reload（重激活新代码 + runtime 重建）/ setEnabled（事件 + service 联动）

### 设计取舍
- preToolUse 钩子落 doExecuteTool + decisionSink 参数回传 executeTool 审计终值（包装层方案被否——测试群直调 doExecuteTool）
- spawner plugin 分支前加同步前缀门卫——非插件消息零 await 让步（audit:toolCall 同步落库线契约）
- 测试群隔离卫生：pretool/审计测试补 AP_USER_DATA_DIR（曾碰真实库一轮，NOT NULL 失败未写入、零污染实证）；service-manager 测试 afterAll 清原生 require 缓存（teardown 段 SIGSEGV 防线）

### 已知遗留
- P1/P2 的预存失败域与 minor 不变（全量对照基线一致）
- 冒烟（隔离实例）：fixture v0.3.0（hooks+service 组件）注册/重载全通、DB 表就位；事件→hook_calls 落库链以单测+契约锁为准（运行实例代码新鲜度受 dev 重启链不确定影响，未强证）

## [未发布] — 插件系统 P2：工具扩展点 + 声明式组件激活 + reload

平台扩展机制第二期（2026-10-15，spec `docs/specs/2026-10-15-plugin-system-design.md` §4 / 计划 `docs/plans/2026-10-15-plugin-system-p2.md`）。「用得上」：agent 能调用插件工具、插件 skills/agents/MCP 三面激活、改码→重载即生效。

### 新增
- **子进程插件工具加载器**（`agent/tools/plugin-tools.ts`）：纯 tsc CJS 无 bundle → `require(绝对路径)` 原生可行；命名空间强制 `plugin:<id>/<短名>`（拒绝自带前缀 / 内置重名——防跨插件仿冒与目录污染）；坏模块降级进 failures 不拖垮 runtime；`pluginCtx`（getConfig/getDataDir/logger）注入；插件工具与内置 14 个同环境同治理（per-call ToolContext 全套：wsFs 沙箱/权限/readTracker/流式/中断）
- **AGENT_CONFIG 装配**：`PluginToolRef` 线协议（rootDir/modulePaths/dataDir/config 快照）+ `buildSpawnOpts` 按 workspace 启停过滤（快照冻结语义继承）；skills 零复制追加（`SkillRegistry.register` 直指插件目录）；MCP 贡献名双滤（`filterDisabledPluginMcps`）
- **审计溯源**：迁移 058 `tool_calls.source`（builtin/plugin）四点透传（logToolCall 载荷 → spawner 桥 → insert → 落库）
- **声明式激活**：agents 落库 `source='plugin'`（id=`plugin:<id>:<slug>`，幂等，卸载级联清成员行）；MCP 注册 `plugin_id` 归属列（迁移 059，卸载精确级联 + 清 agent 引用）；安装/卸载钩子双向接线
- **manifest 校验步骤 5**（交叉引用）：agents YAML 的 `plugin:` 前缀工具 ref 与 defaultSkills 引用存在性检查（短名域 = tools 文件名约定）
- **plugin:reload**：重读 manifest → 组件重激活 → 受影响 workspace 的 lastRunning 实例 stop→start 重建（镜像 init-runtime 装配链）；详情面板「重载」按钮 + 横幅反馈
- **pluginTools 对 allowed/denied 的语义**：插件工具不进精确白名单（可见性=装配面）；`plugin:<id>/*` 前缀 deny 整插件禁用（P2 一档）

### 设计取舍
- `RuntimeConfig.pluginTools` 可选（线协议向后兼容——必填破坏 20+ 存量测试夹具）
- MCP 归属用真 schema 列（plugin_id）而非「source 全删+重放收敛」——避免闪断他插件条目
- 交叉校验短名域取模块文件名（静态近似；运行时真名以 getDefs 为准）——覆盖绝大多数插件形态，注释记录约定
- WarmPool 一 task 一进程 → 子进程 require 缓存无失效需求；真失效面 = spawn 闭包旧 opts，reload 走现成 stop→start 链，不发明 pool eviction API
- pluginCtx.callService 留 P3（service 组件期）；config 敏感值 keytar 与设置表单留 P4（面板协议期）

### 已知遗留
- 同 P1 的预存失败域与 SIGSEGV 家族（本次全量对照基线一致，零新增）
- P1 的 6 条 minor 未动（handler async 一致性 / setEnabled 中文错误 / 竞态兜底 / DRY / 空转测试 / 启停无反馈）——建议 P3 开工顺手清

## [未发布] — 插件系统 P1：注册表 + 安装链 + 资源库插件页

平台级扩展机制第一期（2026-10-15，spec `docs/specs/2026-10-15-plugin-system-design.md` / 计划 `docs/plans/2026-10-15-plugin-system-p1.md`）。momo-studio 获得统一插件单元：一个目录 + `momo-plugin.json` 清单，P1 交付「装得上、管得了」——manifest 校验管线、zip / dev 目录两条安装链、机器级注册 + workspace 级启停、资源库第四类型页。工具 / hooks / service / 面板的**运行时激活在 P2-P4**（P1 插件卡仅注册与展示）。

### 新增
- **DB 迁移 057**：`plugins`（机器级注册表：id/version/manifest_json/state/source）+ `plugin_enablements`（workspace 级启停，**行缺失 = 启用**默认语义）；dev 源目录消失由读路径自愈标 `missing`、恢复即回 `active`
- **manifest 解析校验管线**（`plugin/manifest.ts`）：JSON 形状 → id/version 白名单（复用 marketplace 的 `SLUG_PATTERN`/`VERSION_PATTERN` 注入防线）→ components 路径安全（`./` 前缀、拒 `..` 与反斜杠、锁插件根内——Claude Code path traversal 同款防线）→ 组件存在性；违规聚合抛 `PluginManifestError`（错误带字段路径）
- **zip 安装器**（`plugin/installer.ts`）：AdmZip 复用 skill 链骨架（`isIgnoredEntry` + 路径防御），新增 **zip bomb 守卫**（累计解压 200MB / entry 5000 上限——skill 链没有的缺口）、单层包裹目录支持（macOS 压缩产物）、`minAppVersion` 硬校验、staging 原子落位 `installed/<id>/<version>/`（单版本驻留、失败零残留）、卸载（zip 源删目录 / dev 源仅解注册 + keepData 问询）
- **dev 目录注册**：不拷贝直读源目录，重复注册刷新版本——插件开发日常流（改码→重载，重载动作 P2 提供）
- **plugin:* IPC 四通道**：`installZip`（Uint8Array→Buffer 归一）/ `installDevDir` / `setEnabled` / `uninstall`
- **资源库第四类型页「插件」**：侧栏「扩展」分组 + Blocks 图标；行级 dev 源 / 目录缺失徽标；详情面板组件 chips（`组件（N）——运行时激活将在后续版本逐步开放`）+ dev 源目录路径；「安装插件 zip…」「注册开发目录…」双入口弹窗（校验错误逐条内联不关弹窗）；启停开关（workspace 级）；keepData 双按钮卸载弹窗
- **ResourceFilter.workspaceId** 透传（插件行启停态解析；可选字段对既有调用方零破坏）

### 设计取舍
- 插件行映射进现有 `ResourceItem`（type='plugin', source='custom'，特有信息走新增 `plugin` namespace）而非独立列表体系——复用资源库全部同构 UI 与筛选；`parseResourceId` 正则同步扩展
- 组件激活不在 P1：skills/agents/mcp 走现有管线的激活属 P2（与 ToolModule 扩展点同期），P1 插件卡展示 manifest 元信息
- `isSafeEntryRelPath` 纯函数直测锁穿越防御——adm-zip `addFile` 写侧会把 `../x` 规范化为 `x`（实证），集成测试无法构造真实穿越 entry，读外部恶意 zip 时该分支是真防线
- 信任模型 v1「装了即信」：进程内 JS = 完整权限，与 dsh / Claude Code hooks 同档；强制项为命名空间隔离 / 路径安全 / minAppVersion / bomb 守卫（spec §7.3 诚实清单）

### 已知遗留
- electron 全量套件在本机存在预存间歇 SIGSEGV（ABI 横跳后签名态损伤家族，基线复现；单文件/分域运行稳定）与 7 个预存失败域（marketplace catalog 计数漂移 / dispatch-parallel pm-agent 文案 / events-pruning / hub-install / sessions-repo / office / sandbox——全部基线实证，与本次无关）
- 「重载插件」动作、settings 页插件面板留 P2；p2p 分享协议扩展插件包类型留生态阶段

## [未发布] — 智能体命名统一 + 创建表单收敛 + 工具名中文化

UX 一致性批（2026-10-12）。三件事：同一实体两套叫法（智能体管理视图=英文 Agent / 资源库=中文智能体，交叉引用混乱）、两份字段几乎相同的创建表单（单屏 Dialog vs 四步向导，preset/守卫逻辑已双份漂移维护）、能力列表 ~60 个工具全是英文 id 对中文用户不友好。

### 变更
- **命名统一「智能体」**：UI 英文 Agent 文案全量归一（活动栏 / 智能体成员 Tab / 「+ 新建智能体」「+ 添加智能体」/ AddAgentDialog / 资源库 TypeSidebar / 智能体市场 / 快速与协作会话引导 / onboarding / 删除披露文案），动词统一「新建」；代码标识符（`agents` 路由、IPC 通道、类型名）不动
- **创建表单收敛为 AgentCreateWizard 单表单**：向导迁至 agent 域并加 `source='agentView'`（步 4「设为默认会话智能体」勾选 + 无工作空间守卫，提交链 `createCustom→addMember→setDefaultAgent→loadDefinitions` 平移自 CreateAgentDialog）；CreateAgentDialog 删除（含 `source='library'` 死代码路径），向导成为唯一创建入口，资源库 fork 预填不变
- **工具名中文化**：目录条目（`ToolCatalogEntry`）加 `displayName`（`read_file`→读取文件、`git_stash`→贮藏管理…14 模块全量），能力列表**中文主名 + 英文小字副注**；勾选值与提交 ref 仍为英文 name；TS 必填 + `buildCatalog` fail-fast + 契约测试三保险防新工具漏译

### 设计取舍
- displayName 挂主进程目录（单一真相源）而非 renderer 映射表——防漂移，与 v2.x 目录切源同构；i18n 预留——将来主进程按 locale 返回 displayName 即可，renderer 零改动
- ResourceDetail 的 YAML 能力预览保留英文 ref（展示的是定义原文，非 UI 命名面）

### 已知遗留
- CollabSessionDialog.test 的 addMember mock 不仿真 Promise（既有 unhandled error，测试仍绿，另行处理）
- 外围域（SandboxNotice / About / ProviderSettings 等 ~8 处）散文残留小写 agent，是否专项清扫待定

## [未发布] — 工具预算软续期 + 默认上限 50

预算治理改进（2026-10-10，CFO 办公与 DevKanban 编码两次真实走查驱动）。走查实测：多文件产出型任务的工具需求 ≈ 探测 2 + N 文件 + 走查 2-3 次，旧默认 10 次必撞墙且以「出错 · 工具调用预算已耗尽」硬终局，任务报废需手动调上限重发。

### 新增
- **软续期卡**（顶层会话预算耗尽时）：`end(budget_exhausted)` 的 final 事件附 `reason` 字段（DB 行 status 仍 failed，零迁移），renderer 聚合为 `awaiting_renewal` 态——气泡以「待续期」卡替代错误框，三动作：**继续任务**（自动发续作指令，新回合满额预算）/ **本会话无限制**（先写 session `maxToolCalls=-1` 再续作，顺序锁）/ **就此停止**（定格已停止）。重启后事件流重放仍能还原卡片态
- 续作指令上下文透明（`[预算续期] …不要重做已完成的部分`）——agent 与用户均可见

### 变更
- **全局工具调用上限默认 10 → 50**：常量 + 徽标 fallback 同步；migration 054 把 kv_store 里旧默认痕迹 `maxToolCalls=10` 升 50（显式自定义值 20/-1/0 一律不动）
- dispatch 子 agent 流（PM tool_budget）保持硬预算失败回执原语义——无人值守场景不弹卡

### 设计取舍
- 续期走「发新消息」而非 resume 通道：resume 仅支持 task 流（快速会话不覆盖）；且预算语义本就是「单回合上限」，续期=新一轮满额更简单直接
- 防失控语义不弱化：默认仍有限（50），真失控时用户看到续期卡会自然警觉，比静默大默认更安全

## [未发布] — 协作会话未加入分区 + 会话只读即时生效 + 行内停用（走查反馈第三轮）

真机走查反馈闭环（2026-10-10 第二批）。三个问题：已启用预设不在协作会话候选（启用全局/成员按空间的模型不可发现）、停用/删除后会话要发一条消息才转只读、预设列表行无停用入口。

真机走查反馈闭环（2026-10-10 第二批）。三个问题：已启用预设不在协作会话候选（启用全局/成员按空间的模型不可发现）、停用/删除后会话要发一条消息才转只读、预设列表行无停用入口。

### 新增
- **协作会话「未加入」分区**：弹窗成员列表下新增「已启用、未加入本工作空间」区——启用是全局的、成员是按空间的，就近提供「+ 加入」入口（加入中 pending 态防秒级 IPC 空窗误判），免去去资源库停用重启用绕圈
- **预设行内停用按钮**：ResourceRow builtin 已启用态显示「停用」（danger 样式，与详情面板对称；同样走影响面披露确认）

### 修复
- **会话只读即时生效**：停用/删除 agent 级联后，主进程 `broadcastSessionListChanged` 推送 + renderer 侧（停用确认流/删除确认流）主动 `pullSessionList + loadMembers(active)`——`activeSessionReadOnly` 的 loadMembers 权威层立即翻转，输入框置灰 + 只读提示条（锁图标），不再等发消息
- 上轮验收探针误报修正记录：textarea 只读走 HTML readOnly/置灰态而非 disabled 属性，`isEnabled()` 恒真——验收须查只读提示条/输入框属性

### 已知遗留
- addMember IPC 含 agent 启动（WarmPool spawn，秒级）——加入按钮 pending 态已兜底 UX；启动异步化属 runtime 优化另行立项


## [未发布] — 预设停用 + 删除披露式级联 + 资源库三处 UX 修复

真机走查反馈闭环（2026-10-10）。上游分析：删除已入空间的 agent 现有链路存在「leader 团队 FK 级联静默解散无 UI 披露」与「deleteDefinition 非事务半状态不可重试」两处风险；用户裁定停用/删除均走**披露式级联**、停用语义 = **回到未启用态**。

### 新增
- **预设 agent 停用**：详情页已启用态新增「停用」按钮（与「启用」对称）；`agent:disablePreset` 删 builtin def 行回到未启用态（YAML 恒在，重启用走 enablePreset 既有 UPDATE 管线），成员/团队/会话级联与删除 custom 同内核
- **删除/停用影响面预查**：`agent:definitionImpact` 只读返回五维影响（成员数/空间名/leader 团队名/只读会话数/默认 agent 空间名）；删除与停用确认框逐条披露（`buildImpactMessage` 非零项才列行），预查失败回落通用文案不阻断操作

### 修复
- **deleteDefinition 事务化**：DB 部分（置空 default + 删成员 + 删定义）单事务，修复旧版「keychain 已清/部分成员已删/def 残留」半状态重试死循环；keychain 清理挪到事务后 best-effort（失败仅孤儿 key 无引用风险）
- **资源行删除按钮常显**：hover 浮现方案（上一轮改的 hidden/group-hover）实测导致「点编辑时删除恰好出现在指针处」误点——回退常显，误触由 danger 样式 + 披露确认框兜底
- **来源徽章挪位**：「系统预置/自定义」标签从按钮簇旁挪到名称旁（中间以弹性描述区隔开），消除「误以为是按钮」
- **详情面板溢出**（上一轮遗留补锁）：ResourceDetail 根节点补 `h-full`——内容区出滚动条、底栏按钮固定可操作

### 已知遗留
- `tasks.assignee_agent_id` 无 FK：删除 agent 后看板/详情对残留引用回退显示 ID 前 8 位（useTaskEntityNames 既有设计，加载期与悬空无法区分，暂不改为「已删除」文案）
- 主进程改动需重启 dev 实例生效（tsc watch 不重载运行中进程）

## [未发布] — 预设 agent 阵容全面重做（八角色 · 英文命名 · 领队重定义）

上游：16 款主流工具内置 agent 阵容调研（Claude Code / OpenCode / oh-my-openagent / Roo / Kilocode / Amp / Gemini CLI / Factory Droid / Devin 等，一手来源核实）——三功能轴共识（调研→执行→验证）、review 是生态投入最重的角色、检索型 agent 是第二共识、description 即委派语义。Momo 原五角色阵容缺审查与调研两个生态位，pm-agent 定位（编排统领，v25 已废）与管理职能错位。

### 新增
- **八角色阵容（1 领队 + 1 通用 + 6 专家）**：新增 `code-reviewer` Hawk 🦅（只审不改：六步审查 + 分级发现 + 修复处方；git 只读四件套，无 git 写与 apply_patch）、`researcher` Sherlock 🕵️（网页+文档调研：webfetch + 浏览器组 11 工具 + office_read 消化，结论必附出处与置信度分级）、`general-assistant` Momo 🐾（品牌吉祥物当通用兜底，快速会话默认候选）
- **英文身份名 + 纯委派语义 description**（属性→职能映射，参考 OmO Sisyphus 一派；slug 全部不变——catalog id / 资源 id / 存量启用行零破坏）：pm-agent→Architect 🏗️、coder→Smith 🔨、requirement-analyst→Socratic ❓、ui-designer→Muse 🎨、office-assistant→Butler 🤵；description 不带中文角色头衔前缀（列表展示干净），中文角色定位保留在 systemPrompt 身份句与 README 正文，同时服务 picker 副标题与 dispatch 快照注入
- **Architect 领队重定义**（Sisyphus 生态位 × Momo 双会话）：带队工作流六步（接待→拆解→dispatch 派发→read_task_progress 盯进度→收拢核对证据→汇报）+ 单兵退化回管理专家（规划/评审/周报）；全阵容去掉 type/parentAgentId 层级残留（v25 去编排后不被消费，全员拉平）
- **prompt v2 结构**：四段式骨架保留（身份/工作流/工具要点/NEVER-ALWAYS 硬规则），全阵容补「被派发时」成员回传礼仪（task_reply 三件事：做了什么/验证证据/未尽事项）；Smith/Hawk/Sherlock/Momo 挂 verification-before-done（证据化完成纪律）
- **模型建议升当前代**（provider 白名单内、对照 provider-presets 校验）：Smith→openai gpt-5.2，其余→anthropic claude-opus-4-5（Architect）/ claude-sonnet-4-5（专家与通用）；原 gpt-4o / claude-3-5-sonnet 全部退役

### 变更
- catalog.json：8 agent 条目对齐（5 更新 + 3 新增），version→2.0.0，updatedAt 2026-10-09；终态 29 items（8 agent + 1 mcp + 20 skill）
- 契约测试同步：builtin-yaml-tier1 文件数 5→8；preset-preview 锚点更新（Muse 名 + 新阵容三元组断言）；resource ipc-handlers 预置清单断言 8 slug + Butler/Smith 名称

### 已知遗留
- 存量已启用的 builtin agent 行不自动更新（无 hash 同步机制，v16/v32/v37/v52 先例从不用 migration 覆写 prompt）——新装/重新启用/预览/薄 fork 即得 2.0.0 内容；Butler 实战纪律段落逐字保留（踩坑沉淀不动）
- Smith/Hawk 的 lsp_* 两项为 LSP 下架（9cc3407a）后的刻意休眠引用（preset-consistency 测试 E 豁免同先例），prompt 正文不提及休眠工具

## [未发布] — 预设内容库：五角色 agent + skill 全覆盖

设计依据：`docs/specs/2026-10-08-preset-agents-skills-design.md`；实施计划：`docs/plans/2026-10-08-preset-agents-skills.md`。上游：目标用户五类角色（需求/UI/全栈/管理/办公）的内置预设覆盖不足——UI 设计师缺失、pm-agent 编排定位与管理职能错位、builtin skill 仅 3 个开发向；选题全部来自跨生态装机量验证（Anthropic 官方 skills / superpowers / Vercel / oh-my-openagent 模式），内容原创中文零复制（license 纪律：Anthropic 文档 skill 私有协议、OmO SUL-1.0）。

### 新增
- **五角色 agent 阵容**：新增 `ui-designer`（设计契约产出 + 浏览器截图走查，最小权限工具集，Tier 1 全集）；升级 4 个为四段式 prompt（角色锚定→工作流→工具要点→NEVER/ALWAYS，OmO 模式原创转译）——`requirement-analyst` 更名需求分析师（三维追问 + [TBD] 纪律）、`coder` TDD 工作流化、`pm-agent` 重定位研发管理向（编排教学移交 formatDispatchHint 运行时注入）、`office-assistant` 追加技能挂载段（主体与 27 工具契约锁不动）
- **20 个 builtin skill**（17 新增 + 3 规范化）：通用组（长文档共创/反 AI 腔中文写作/完成前验证）+ 需求组（PRD 渐进共创/用户故事与验收标准）+ UI 组（设计 spec 契约/前端审美规范含 18 条反模式清单/设计走查七项清单）+ 全栈组（TDD 工作流/前端最佳实践 + code-review/write-tests/debug-reproduce 升级 1.1.0）+ 管理组（任务分解与排期/技术方案评审九项清单/周报三段式）+ 办公组（Excel 公式实战含速查/PPT 汇报构建/PDF 提取问答/Word 长文档排版，全部对齐 office_* 工具）；四组带 `references/` 走三层渐进披露（description → loadSkill → readResource）
- **一致性契约锁**（`tests/skill/preset-consistency.test.ts` 五项）：catalog builtin skill 条目 ≡ skills 目录（防双轨漂移回归）/ agent defaultSkills 引用存在 / frontmatter 完整含触发语 / manifest 生产解析器全过 / defaultTools 工具名真实（LSP 下架休眠豁免注释指回 9cc3407a）
- **catalog 双轨对齐修复**：skill 条目与目录一一对齐（原仅 1 条 vs 目录 3 个）；终态 26 items（5 agent + 1 mcp + 20 skill），updatedAt 2026-10-08

### 已知遗留
- LSP 下架（9cc3407a）后 3 个内置 YAML 的 lsp 工具引用为刻意休眠态（测试 E 豁免，恢复时摘除）；macOS 宿主 vitest 1.6.1 runner 对 child-process 密集文件（dispatch-bg / runtime-entry×5 / tools×10）有既有 IPC 反序列化崩溃与 sandbox linux 分支 9 例既有失败（真 main 对照证实，容器环境不受影响）

## [未发布] — 跨会话引用（@ 会话 pill + list_sessions / read_session 工具）

设计依据：`docs/specs/2026-09-30-session-reference-design.md`；实施计划：`docs/plans/2026-09-30-session-reference.md`。上游：会话间彼此隔离，引用旧会话结论只能复制粘贴——双通道收敛于 read_session（用户 `@` 明确指定 + agent 自然语言发现消歧），指针轻注入 + 按需读（评审裁定 A/B 方案）。

### 新增
- **SessionTools 双工具**：`list_sessions`（本 workspace 发现与消歧：标题关键词不区分大小写子串 + 时间/成员/消息数/首条用户消息预览冗余元信息，排除当前会话）+ `read_session`（范围门三连：不存在/跨 workspace/读自己，先于任何内容查询；默认最近 50 条 + beforeTs/afterTs 严格不等式翻页 + 双游标 footer 截断后追加恒存活；B 颗粒度渲染：正文行（body 单一真相源）+ 🔧 工具调用摘要 + 📤 dispatch 段，段聚合复用 exportAggregateEvents；OUTPUT_LIMITS 30KiB 兜底）；严格只读零写路径，runtime 子进程直连 SQLite（TaskTools 同款既有模式）
- **@ 会话引用（输入框）**：`@` 菜单第三组「引用会话」（agent→文件→会话组序，排除当前激活会话 + 标题过滤，数据源已加载 session store 零新 IPC）；session pill 七类 PillKind（`@标题` 正文锚点 + context.sessions 按 sessionId 去重保序——指针注入无双重曝光，异于 skill 正文透明）；消息气泡会话引用 chip（MessagesSquare 11px 纯展示）
- **Context 契约链七层**：`MessageContext.sessions?`（SessionContextItem 指针级）→ sanitize 元素级校验（sessionId 非空 + title string，堵 spread 透传陷阱）→ parse 形状校验（畸形剔字段不牵连 skills/files）→ expander 指针展开（deps 注入可测、missing 降级、「永不抛错」契约）→ `ExpandedContext.sessions?` 可选字段（旧 steer/resume 线上载荷兼容，消费方 `?? []`）→ `<session>` 块渲染（元信息 + read_session 使用提示，missing 先判不消费占位字段）
- **全路径可用**：快速会话 / 协作 leader / 被 dispatch 子 agent（per-run ctx `roomId=executionSessionId`，runtime-entry 单点注入），任务派发时自然语言「请参考 xx 会话」经 list_sessions 消歧后 read_session 直达

### 已知遗留（oracle 终审裁定，择期）
- read_session 上限 clamp（200）测试仅锁不抛错未锁 clamp 值（30KiB 截断独立兜底，风险极低）；存在性预言机（「不存在」vs「跨 workspace」双文案可探测他 workspace 会话 id 存在性——单用户桌面威胁模型接受，spec 既定取舍）；truncateString 多行截断标记嵌入行内的可读性微损（字节截断使 CJK 预览 ~26 字符，短于 spec 字面 80 字符）

## [未发布] — 看板泳道语义重构（待办=草稿 / 排队中=已启动队列）+ 看板顶置 + 变更视图收敛

设计依据：`docs/specs/2026-09-30-board-lane-semantics-design.md`；实施计划：`docs/plans/2026-09-30-board-lane-semantics.md`。上游：泳道命名与心智模型错位（「已分配」实为排队池）、「创建即入队」违背草稿-启动两段式、计划时间对已入队任务失效三处断链的收口。

### 新增
- **泳道语义重构**：表单创建一律草稿（agent create_task 保留建即入队）；「启动」成唯一入队动作（详情按钮/拖拽双入口，统一 executeMove 单点）；「已分配」列正名「排队中」，三等待原因（等并发/等计划时间/等车道）由 executor `scheduled_at` 闸门统一表达；无目标草稿拖入排队中弹「指派并放入队列」弹框（目标三选 + 可选计划时间，P1 预览确认）
- **看板顶置**：卡片右键顶置/取消顶置（pin 时间倒序压顶），列内排序收敛「顶置组→创建时间倒序」，boardPosition 手动排序链退役（迁移 050/051）
- **任务详情变更视图**：JournalRollback/TaskChangesPanel 退役为 TaskChangesView 纯查看（与气泡 ChangesChip 同款）
- **详情防空白**：任务详情抽屉首帧从任务列表命中行零等待渲染（切执行会话回看板不再空白）

### 修复
- 编辑资格收敛：进入执行管线（已分配/排队/进行中/暂停）即锁定编辑，仅草稿/待分配可改
- 新建任务分组默认跟随看板选中分组
- pending 状态退役（迁移 051 存量转草稿 + 计划时间由闸门消费）；scheduler 升级扫描改 due-wakeup 唤醒；新建/编辑表单删除无执行语义的截止时间字段

## [未发布] — 会话与任务联动优化（G1 变更显示统一 / G2 双锚点定位 / G3 撤回联动取消）

设计依据：`docs/specs/2026-09-29-session-task-linkage-design.md`；实施计划：`docs/plans/2026-09-29-session-task-linkage.md`。上游：任务详情与来源会话之间「变更摘要不常显 / 消息定位无处落 / 撤回殃及任务」三处断链的收口。

### 新增
- **G1 任务变更显示统一**：抽取 `JournalFileChangesList` 共享文件行渲染件——任务详情「变更与回滚」摘要常显（journal.list 挂载即查，scan 保持懒执行），ChangesChip 薄壳化（同款视觉单源）
- **G2 任务双锚点定位**：任务详情新增来源消息定位（分页循环查找 + 悬空/非顶层消息如实降级）与执行会话全状态回看；消息锚点归一 MessageList 行包装 + `msg-flash` 共享闪烁件
- **G3 撤回联动取消**：TurnUndoDialog 撤回前预检关联任务（`listTasks` 新增 `sourceMessageIds` 集合过滤），未启动任务默认勾选一并取消——先撤后取消顺序锁（invocationCallOrder 回归锁），失败逐条呈现不中断

## [未发布] — v2.9 事件驱动 dispatch 与回执结果完整性（两轮 5-agent review 修复闭环）

设计依据：`docs/specs/2026-09-24-v2.9-event-driven-dispatch.md`。上游：主机会话实测（followup 盲等 9 分钟 + 子 agent 长报告回执截断丢失）+ opencode/oh-my-openagent 契约调研。

### 问题定义
- **followup 盲等三盲区**：发送前不知子 agent 存活、等待中零感知、超时后死局（「请直接查看该 agent 的回复」——PM 无任何查看工具）
- **回执截断三根因**：task_complete 分段后终态回执只携带末段尾巴（14 项报告只剩 1 行摘要）；无超长落盘机制；max_tokens 从未透传（OpenAI 请求体无该参数）

### 新增
- **DispatchRegistry（主进程跨轮链真相源）**：runtime 子进程每轮 task-end 即退出——pendingReplies/bgHandles 不跨轮存活，迟到回执被静默丢弃。注册表上移主进程：心跳续命/终态翻转/PM 空闲快照 awaitWake/死亡清扫（3×60s 无信号判死）/settled 容量驱逐。纯逻辑 + 可注入时钟
- **followup 异步化**：派发即返回送达确认（不再盲等 3+6 分钟）；终态回执恒投递——落 dispatch-result 消息行（sender='owner' + taskId=链 ID，进链历史供后续 followup 聚合）+ routeUserChat(systemKickoff) 唤醒 PM 新回合
- **子 agent 心跳**：dispatch 任务 60s 周期 in_progress task_reply（首拍立即发，注册即活）；主进程据 lastHeartbeatAt 判活——活链永不误杀（心跳重置同步计时器），死链约 3 分钟确诊（替代盲等 9 分钟）
- **分段重组进终态回执**：completedSegments 收集全部已持久化段——终态全文 = 全部段 + 末段尾巴（七个出口统一 buildFinalText 组装，分段上限溢出的 summary 也并入不丢）
- **超长回执落盘引用**：>8KB 全文写 `.momo-scratch/dispatch/<chainId>.md`（workspace 沙箱内，read_file 可分页读），body 换「落盘说明 + 头部摘录 1500 字符 + 相对路径」；写盘失败降级回原文（回执绝不丢）
- **max_tokens 透传**：model-catalog outputTokens → AgentRuntimeOpts → AGENT_CONFIG → parseConfig → createLLMProvider → OpenAI/Anthropic 请求体（此前 OpenAI 从不发该参数、Anthropic 硬编码 4096/16384）

### 修复（两轮 5-agent review 阻塞项）
- **B1**：OpenAI 官方 reasoning 模型（gpt-5/o 系）硬拒 `max_tokens`（400）——`resolveMaxTokensParam` 单点判别（官方模型名前缀 + 无自定义 baseUrl → `max_completion_tokens`；GLM/DeepSeek 兼容端点保持 `max_tokens`），11 项判别矩阵锁死
- **B2（含 R2 fail-closed 收紧）**：内部事件桥层 owner 身份绑定（envelope sender 与 spawn 闭包身份不符即丢弃）+ routeDispatch dispatch_from↔sender 反查 + settle 只接受链的 subAssignmentId 本人回执；R2 三态化——环境性 DB 失败降级放行，「会话不存在/非成员」等攻击者可经 envelope sessionId 安排的反查落空一律拒绝（堵死 owner 行注入 + 任意 PM 唤醒 + 第三方链 settle 劫持的复活路径）
- **B3**：taskId 消费点加固——routeDispatch 形状门（`/^[A-Za-z0-9_-]{1,64}$/`）、spill 文件名同门 + `unsafe-<uuid>` fallback（堵路径穿越逃逸 workspace 沙箱）、steer/送达文案插值剥离控制字符（堵伪造结构注入）
- **B4（含 R1 退出边沿修正）**：强制截断（预算/中断/错误）时 done-未投递链补投；R1——退出路径仅当确实中止活跃任务（cleanedAny）才触发 forced 边沿（warmPool.release 每轮 kill 子进程，无条件触发会把每个正常回合都当强制截断，重复补投已消费结果）；链复用前 requeueUndelivered 快照补投上一轮（R3：经 pendingDeliveries 队列走串行化 busy 门，不并发拉起第二条顶层流）；教学文案诚实化（回合内完成请先 gather，正常收尾不补投）
- **B5**：inFlightFollowups 仅终态清除——心跳清标记曾造成子/主校验漂移（PM 二次追问拿到「已送达」确认后被静默吞掉）
- **B6**：sweepOnce notifyTaskReply 补 .catch（主进程 unhandled rejection 面）+ tryDeliver per-runner 串行化（takeNextDeliverable 单条取走 + await + busy 重查——一回合一条，消除同会话并发 PM 回合与 session-lane 覆盖）

### 已知遗留（spec §7.7/§8.6，择期）
回执全文双计（注入行 + 流行，需去重裁定）；task_reply body 无大小上限；spill 文件被 followup 下轮同名覆盖；notifyTaskReply reply_to 转发未门控（taskId 为能力凭证）；Playwright e2e 与真机验收未跑

## [未发布] — 会话卫生与状态真实性修复（2026-09-18 会话实测发现）

设计依据：`docs/specs/2026-09-18-session-hygiene-batch-design.md`。上游：一次「待办列表 + 并行委派」实测会话的 14 项发现全量处置。

### 修复
- **mandate 死锁（同一请求双倍执行）**：未完成判定完全依赖 agent 手动 todowrite 状态——hint 分级措辞（进行中/未开始 +「切勿重做」+「列表非新请求」）+ 一次性收尾校验轮（终文前仍有 user-source in_progress 待办时注入合成校验条，强制先对齐状态再收尾）
- **dispatch_bg 状态误报**：后台完成走 handleTaskReply→gather 旁路、tool_result 不带 subStatus，成功委派被双聚合器终态收敛误判 aborted（实测 6/6）——gather/cancel/派发失败补发 subStatus patch 事件回链 chip；仍未收割的收敛为 `delegated`（已派出后台）；句柄新增 `outcome` 区分子任务成败（失败不再显示为完成）
- **secrecy 泄漏**：模型私有规划块（`<secrecy>…</secrecy>`，含工具预算等内部策略）原样进入用户可见消息与导出——三个呈现面（messages.body 回写 / 导出文本段 / 实时 UI）统一剥离（含流式中途未闭合尾段），事件库原文保真不动（断点续跑/审计不受影响）
- **导出保真**：工具结果不再 2000 字符截断（导出定位无损审计产物）；`actualCount` 对齐实际渲染的顶层条目数（不再「宣称 12 条只渲染 6 条」）；agent 消息头渲染起止时间跨度 `开始 ~ 结束（跨 N）`（回合起点时间戳不再伪装成完成时刻）
- **memory_save 挂靠误伤**：全部待办完成后的收尾沉淀不再误报「未挂靠」（新谓词 `hasUserTodos` 任意状态；create_task 维持未完成挂靠判定）
- **args 写入链路契约锁**：tool_call args 经 chunk→routeChunkToBuffer→批量落盘→payload 的字节级一致回归锁（3KB 中文/emoji/引号对抗载荷 + 35 条跨批阈值 + 委派 chip）；生产库损坏裁决指引留档测试头
- **prompt 注入**：当前时间常驻注入（实测出现「2025」年份幻觉并写入持久记忆）；dispatch 教学「以 gather 的 toolCallsUsed 客观计数为准，不采信子 agent 自报」

### 新增
- **todo 稳定 ID**：全量替换协议不变，按归一 subject（写入即 trim）延续既有 id——跨重写逐项身份稳定，同批重复 subject 仅首个延续
- **记忆时效**：超 7 天未更新的常驻记忆注入时标注「保存于 N 天前，使用前请核实」；memory_save 教学补「事实类记忆先核实、内容注明核实日期」
- **workspace 卫生约定**：一次性/测试/演示产物写入 `.momo-scratch/<任务名>/`（注入全部 agent + dispatch 教学指定子 agent 子目录，并行不踩踏）

## [未发布] — v25 agent/会话域重构（去编排 + 团队 + 双会话）

设计依据：`docs/specs/2026-08-31-agent-team-session-redesign.md`。无旧数据兼容负担（migration v25 丢弃 role/parent 数据）。

### 重构（Breaking Change）
- **去编排**：`agent_assignments`（role=standalone/main/sub + parentInstanceId 父子链）退役 → `workspace_agent_members` 成员制（无角色，同 ws 同 def 唯一）；agent 定义全局化（`agent_definitions.workspace_id` 列 DROP）
- **团队取代主子编排**：`teams` / `team_members`（leader + 成员，建团事务保证 leader 必在成员集）；leader 在多成员会话中自动获得 dispatch 权（`buildDispatchSnapshot` 会话快照在 spawn 时定型，取代 role='main' + parent 链）
- **会话双类型**：「快速会话」（免弹窗直达 workspace 默认 agent；首条消息截断命名 + 接待 agent 首次回复后 LLM 异步生成标题）与「协作会话」（指定单 agent 或团队，建会快照展开 `session_members`）；workspace 级「团队会话」概念退役（`workspaces.team_session_id` / `coordinator_instance_id` → `default_agent_instance_id`）
- **接待路由**：非 @ 消息由会话内 `is_leader` 成员接待；@ 成员直答；目标成员离线自动拉起
- **IPC 通道面**：`agent:addToWorkspace`→`agent:addMember`、`agent:removeAssignment`→`agent:removeMember`、`agent:listAssignments`→`agent:listMembers`、`workspace:setCoordinator`→`workspace:setDefaultAgent`；`agent:assignMain` / `agent:updateAssignmentRole` / `workspace:getCoordinator` 退役；新增 `team:*` 七通道
- **AGENT_CONFIG 线协议**：`teamSessionId` 字段删除（dispatch/abort 目标会话一律用当前 `executionSessionId`）

### 新增
- AgentsView 双 Tab（Agent 成员 + 团队）；创建 Agent / 创建团队 / 创建协作会话三弹窗；会话入口 ⚡快速 + 👥协作 双常驻按钮；无默认 agent 时一次性选择引导
- 成员 leader 守卫（是任一团队 leader 拒绝移除，返回 blockedTeams）；删除命中默认 agent 联动置空
- 会话列表图标语义派生（单成员显示该 agent emoji；多成员显示成员 icon 组，leader 带 👑）

### 清理（Task 15 收官）
- 退役概念源码零残留：`AgentRole` / `parentInstanceId` / `coordinator` / `teamSessionId` / `assignMain` / `addToWorkspace` / `AgentAssignment` 过渡别名全部清除（合法残留仅 migrations 历史 SQL 与类型对齐注释）
- 148 个依赖 v25 前语义的红测试逐文件清账：夹具修复 / 断言重写 / 退役覆盖删除（裁定记录 `.superpowers/sdd/task-15-report.md`）；electron 全量 1306 + renderer 719 全绿
- e2e：新增 v25 最小冒烟（smoke.spec.ts）；旧 onboarding/Matrix 场景 spec 标记待重写（2.x 技术债在案）

## [未发布·研发账本] — 2.1.0-alpha 累积特性（自 v2.0.0 起）

以下条目为特性分组账本（非发布史）；spec 见 `docs/specs/` 对应文件。

### 多语言 LSP 子系统（spec 2026-10-01）
- **多语言 LSP 子系统**：LSP 工具多语言化（16 门语言注册表——验证层 12 + 实验层 4）；LspManager 迁移主进程 per (workspace × language) 单例（修复每任务冷启动 + 每 workspace 并发上限 3）；检测单一真相源（toolchain markers 根+一层子目录 glob，修复分体/monorepo 判据盲区；二进制 PATH 探测）；AGENT_CONFIG.lspLanguages 快照注入；lsp:op IPC 桥 + 设置页「语言服务」面板（三态 + 安装引导 + 重新检测）；语言服务面板支持一键安装（D3 修正案：仅 npm 分发语言装到 `<userData>/lsp-bin` 共享目录，TypeScript 锁 `typescript@^5` 防 TS 7 无经典 tsserver）。spec：`docs/specs/2026-10-01-multi-language-lsp-subsystem.md`

### 沙箱工具链安装授权（v2.20 账本，spec 2026-10-01）
- **沙箱工具链安装授权**：bash 工具链/依赖全局安装（rustup / npm -g / go install / pip --user）遇沙箱写拦截时给出结构化提示并弹一次性引导卡——「本会话允许」grant 或设置页永久 allow（双态 + 可编辑目录清单，预置五项）；授权仅扩写目录集维度（seatbelt/bwrap profile 追加 allow），黑名单/敏感目录 deny/网络双态不变。spec：`docs/specs/2026-10-01-sandbox-toolchain-grant.md`

### Skill 从 Git 仓库导入（v2.18 账本，spec 2026-09-24 P2.6）
skill 页新增「从 Git 仓库导入…」：输入仓库地址（如 https://github.com/obra/superpowers）即可全量导入仓库内所有技能。
- 机制：HTTPS zip 归档下载（GitHub codeload / GitLab archive，HEAD 默认分支）——**零 git 依赖**（终端用户可能未装 git）、零新依赖（AdmZip 复用）；仅公开仓库；60s 超时 + 100MB 流式上限
- 解析：自动剥归档顶层目录，**全深度**扫描 `**/SKILL.md`，每个父目录识别为一个 skill（slug=目录名，根级用 frontmatter.name 转换）——适配任意仓库布局
- 两阶段交互：扫描 → 预览（名称/描述/同名覆盖警示）→ 确认导入 → 全成功绿色横幅自动关 / 部分失败留窗逐条明细
- 落盘语义与 zip 上传一致：逐 skill 内容 hash 幂等（同内容跳过 / 不同覆盖 = 重导入即更新）、三层路径防御；临时文件一次性消费 + 崩溃残留清扫
- host 白名单适配器（github/gitlab 先行，gitee 等预留扩展位）

### MCP 测试反馈五项修复（v2.17 账本，spec 2026-09-24 P2.5）
主机测试反馈驱动的体验补全：表单尺寸 / 导入反馈横幅化 / MCP 全字段编辑 / 删除二次确认。
- 尺寸：快速创建参数框 3→6 行；导入 JSON 弹窗 520→640 宽、输入区 8→14 行
- 导入完成横幅化：全部成功 → 自动关弹窗 + 顶部绿色横幅「导入成功 N 条 MCP」；存在失败 → 留弹窗展示逐条失败明细
- MCP 全字段编辑（stdio + 远程）：已装自定义 MCP 详情页新增「编辑」——快速创建表单复用为编辑模式（预填全字段/名称只读防引用断裂/支持 stdio↔远程切换/版本防降级回传）；electron 新增 `getMcpEditView`/`updateMcpEntry` 双通道（UPDATE 保 id/installed_at/source，编辑后池驱逐 + 当前 workspace 自动重连）；smithery/marketplace 源的「配置」（连接参数专用）保留
- 删除二次确认：新 `ConfirmDialog` 原子件；mcp/skill/agent 三类型行/详情删除入口统一拦截（MCP 提示 agent 悬空影响），红色危险钮确认后才执行

### MCP 快速创建 + JSON 导入增强（v2.16 账本，spec 2026-09-24 P2.4）
资源库 MCP 页新增/导入体验补全：表单从「只能建 stdio」升级为二态全覆盖，JSON 导入兼容三家格式。
- 快速创建（原「手动配置」）：传输二态 Segmented（本地 stdio：名称/命令/参数一行一个/高级 env+cwd；远程 HTTP：名称/URL https/高级 headers）；env/headers 行可加可删（KeyValueRows 原子件，KEY/VALUE 两列）；同名覆盖二段确认（警示条+「确认覆盖」，改字段重置）；args 从逗号分隔改换行分隔（支持带空格参数值）；标题/入口文案同步更新
- IPC 契约：`RegisterMcpInput` 补 `headers`/`cwd` 双端镜像透传（落库端零改动，headers 含鉴权 key 沿用不落日志纪律）
- 导入 JSON（原「粘贴 JSON」）：顶层三格式识别（`mcpServers` > VS Code `servers` > 裸对象）；条目 `type` 权威判定——`sse` 明确报「暂不支持 SSE 传输」（不再静默误注册）、`http`/`streamable-http`/`streamable_http` 归一远程、stdio/远程字段矛盾检测；远程条目支持 `headers` 直导（导入后可在「配置」替换占位 key）；「插入示例」按钮一键填入结构化多行示例（stdio+带 headers 远程各一条，空输入直填/非空二段确认替换）

### 移除网络获取 + 外部市场快捷打开（v2.15 账本，spec 2026-09-23 P2.3）
战略转向：应用内不再承诺网络下载安装（外部市场适配成本高），资源获取收敛「本地导入 + P2P」；外部市场改浏览器快捷打开，为 momo-hub 统一市场让路。
- 移除面（仅 renderer，−1165 行）：资源页「网络获取」模式整体下线（Segmented 双态/RegistryBrowse/McpConnectDialog/registry 安装接线/store mode 字段）；registry IPC 契约两端保留（electron 管线零改动，momo-hub 复用地基）
- 外部市场 Popover：三页工具栏「外部市场」按钮 → 市场卡片（MCP：Smithery/mcp.so/Glama/PulseMCP/官方目录；Skill：skills.sh/ClawHub；Agent：momo-hub 预告位）→ `misc:openExternal`（https 校验）浏览器打开；面板常驻「回来怎么装」两行指引
- 预置库：AddMenu「启用预置库」（仅 agent 页）→ `resource:listBuiltinPresets` 本地 YAML 零网络清单 → 现有 EnablePresetDialog 配模型启用

### 已装远程 MCP 配置编辑 + MCP 引用对齐（v2.14 账本，spec 2026-09-23 P2.2）
P2.1 主机验收驱动：Smithery 装完 API key 无处改（401 只能卸载重装）、agent 按名引用 MCP 名字对不上即静默悬空。
- 配置编辑链：migration 040（`config_schema` 列，安装时落表单元数据）→ `getMcpConfig` 三级降级（库存 schema → Smithery 实时拉取+回写 → 裸表单）→ `McpConfigDialog` 双模式弹窗（schema 字段回显/裸模式 url+headers 键值行；D9：schema 模式 url 预填去 query）→ `updateRemoteMcpConfig`（`composeRemoteConfig` 单点 x-from 分流 + 专用 UPDATE 保 id/installed_at + name 级池驱逐即时生效）
- 引用对齐：卸载级联（三 deleteRegistered 断面挂 `removeMcpRefsFromAgents`，单行失败降级不破坏卸载原子性 D8）+ MCP 页「未满足引用」提示卡（`listDanglingMcpRefs` 扫描 agent 定义悬空引用，点名 agent 与引用名）
- 配置入口：已装远程条目详情「配置」按钮（`custom.transport` 双镜像填充 hub/custom 两点位）

### Smithery 直连 + DXT/MCPB 导入（v2.13 账本，spec 2026-09-23 P2.1）
P2 主机验收驱动：registry 已 100% hosted 且 install-config 端点死亡 → 直连翻转；魔搭轨移除。
- Smithery 直连安装（A1 免账号）：详情 `deploymentUrl` + `configSchema`（x-from 分 header/query，缺省 header）→ needsConfig 弹窗（McpConnectDialog）→ `installSmitheryRemote` 注册远程 MCP；`installable = isDeployed`
- Smithery 分页：registryList page 参数 + hasMore +「加载更多」+ 300ms 防抖服务端搜索
- DXT/MCPB 包导入：两阶段（parseMcpBundle 预览 + user_config 表单 → importMcpBundle 变量替换 `${__dirname}/${user_config.*}` + S1 校验 + cwd 注册 migration 039 + binary 执行位恢复 + 卸载清目录）
- 魔搭轨整体移除（ResourceSource 缩五源；无公开 API，P3 复核后再评估）；Store 安装流消费 needsConfig 闭合静默窗口

### 双轨 Hub MCP 接入（v2.12 账本，spec 2026-09-22 P2）
资源库 MCP「从网络获取」双轨 provider + 远程 MCP 传输——Smithery（国际）/ 魔搭（降级骨架，P3 复核 API 后接通）。
- Provider 框架：主进程 `resource/hub/`（60s 失败退避负缓存复用 catalog 模式）+ `resource:registryProviders` / `resource:registryList` IPC；RegistryBrowse 顶栏来源选择器（不可达置灰 + localStorage 记忆；置灰由 registryList degraded 驱动「最新信号胜出」）
- Smithery：registry list（无 key，q 搜索，首页 30 条）→ install-config → npx 命令注册（command 白名单 + args 滤引号，S1）；`installable = !remote`（hosted 项展示不可装）
- 远程传输：migration 038（mcp_definitions url/headers_json）+ `McpServerConfig` 二态（stdio | streamable_http）+ `HttpMcpClient`（JSON-RPC over HTTP POST，通知无 id 规范语义，零新依赖）+ 进程池按 transport 分流
- `ResourceSource` 扩 `smithery` / `modelscope`（两端契约 + 契约锁测试）；hub 安装/卸载链（installed_packages 记账 `${source}:${slug}` 先删后插幂等）
- MCP JSON 批量导入支持 url 型远程条目（https 强制双层校验 + 远程/本地徽标 + registerMcp 二态透传）
- catalog 面板切换卡顿修复（失败 60s 退避 + 超时 10s→3s，独立提前合入）

### Windows 全平台化（v2.10 账本）
Windows 代码层硬化 + 打包就绪——路径语义 / spawn / 单实例 / NSIS 四层补齐；Linux 容器内 `vi.mock('node:path')` 注入 win32 语义锁住纯路径逻辑，真机验收进行中（平台标「实验性」）。
- `platform/paths.ts` 统一目录边界判定（win32 大小写/UNC/分隔符归一 + posix 逐字节等价）——六模块七处收敛
- 六模块 `*.win32.test.ts`（大小写命中 / UNC 命中 / 异盘拒 / `..` 边界 / POSIX 归一）
- MCP spawn 修正：win32 `shell` 三态注入 + 逐元素引号转义（内嵌双引号拒绝启动）；其余 spawn 点审计豁免
- 单实例锁（`requestSingleInstanceLock` + second-instance 聚焦，消除 SQLite WAL 双开冲突）
- NSIS per-user 加固 + 未签名 SmartScreen 指引
- 待真机验收：安装 / 首启授权卡 / MCP npx 实启 / 双开聚焦 / UNC 工作区

### 多仓 git 工具（v2.9 账本）
workspace 内层仓 agent 可见可操作——「发现列表是唯一 `-C` 入口」安全骨架。
- `git_repos` 发现工具（根在前字典序；探测器上提 `git/repos.ts` 与 v2.5 对账同源）
- 9 工具可选 `repo` 参数：缺省逐字节零变化；指定时 `resolveRepoPath` 双校验（边界 + 命中列表）
- GitPolicy 均匀继承（分支保护按目标仓当前分支匹配）

### Orchestration 元语（v2.8 账本）
- `dispatch_followup`（链重建续聊）/ `dispatch_bg`（句柄 + 在途上限 8）/ `dispatch_gather`（all|any，超时非错误）/ `dispatch_status` / `dispatch_cancel`
- taskId = 链 ID（多轮聚合）；handleTaskReply 单点收口扩展；零新表零迁移
- 已知边界：followup 子流暂不嵌套渲染 / bg 句柄不跨重启

### McpBrowser 浏览器工具（v2.7 账本）
puppeteer 零依赖——原生 WebContentsView 叠加 + per-workspace partition。
- 12 工具（navigate/tabs/snapshot/screenshot/evaluate/click/hover/type/press_key/scroll/console/close）
- 单页共享 + takeover 三入口（地址栏 / 显式 / overlay）；user 态工具立即失败可重试
- 右侧浏览器侧栏：可折叠 + 宽度拖拽（280-720 持久化）+ agent 折叠期间打开网站自动展开 + dev server 探活
- 安全：file:// 限定 workspace（双防线）/ popup 收编 / 下载拦截 / webPreferences 四硬化

### 任务断点续跑（v2.6 账本）
- `turn-reconstructor` 事件重建（完整工具对 verbatim / 孤儿 tool_call 合成中断 result / 降级 degenerate）
- 关机保态（`markShuttingDown`）+ boot 陈旧流清扫；`resumeTask` 复用 executeTask + 车道闸
- 启动恢复卡（[恢复]/[放弃]，撤回后放弃走 journal:revert）

### 变更账本与撤销（v2.5 账本）
- 五写工具落盘前单点记账（内容寻址 blob）；hash 守卫 + 逆序撤销（漂移拦截 + 黄标）
- 多仓 git 探测器事后核对 bash 账外变更；200MB + 30 天配额滚动清理
- 消息流「N 处变更」chip + 任务卡审查面板（`journal:*` 四通道）

### ShellTools OS 沙箱（v2.4 账本）
- macOS Seatbelt / Linux bwrap / Windows PowerShell plain 三平台；`resolveShellSpawn` 三态（wrapped/plain/blocked）
- **网络策略（2026-09-13 修订 B）**：三态收敛双态 `deny | allow`，默认 allow；ask 信任门全链下线（事后文本鉴定漏检为结构性天花板）；deny 态保留 netOff 信息卡
- bash 结果 `sandbox: <tag>` 行；strict 默认 + permissive 逃生门

### FileTools 防御硬化（v2.3 账本）
- 结构化 apply_patch（V4A + PEG + 原子回滚）；Read-before-Edit 强阻塞；edit_file 失败信息增强

### 供应商预设与思维模式（v2.2.x 账本）
- 15 家供应商预设两段式新建；思维模式两级配置（模型级 + agent 级，四级 fallback + 四种 wire 方言）

### Agent 记忆系统（v2.2.0 账本，三期完结）
- 三层记忆（会话/工作空间/全局）+ FTS5/jieba/BM25 检索；注入链路（7000 字符预算）；memory 三工具 + 自动提取 + 滚动压缩；设置页管理 + 导入导出 + 90 天清理建议
- 待办：macOS 主机冒烟八项

### 效率增强（v2.1 账本）
- ✅ UI 设计系统（语义 token / 原子组件 / lucide + ESLint 机械强制）
- ✅ OS 级沙箱接线（由 v2.4 完成）
- 🔲 分支工作流 / 并发多任务 / token 配额 / LSP 集成 / CRDT / e2e 重写（v2.7 已新增 browser e2e）

### 网络策略收敛为双态（2026-09-13 修订 B，独立条目）
三态（deny/ask/allow）收敛为 `deny | allow`，默认 allow；ask 信任门机制全链下线（−1717 行）——迟到点击语义、签名词形三轮真机修复后裁定：事后文本鉴定存在结构性漏检天花板，默认放行 + 拒绝留挡外传通道是诚实取舍。kv 迁移：显式 deny 保留，其余一律收敛 allow。

### 会话连续性修复（A+B）`2026-09-14`
- fix: 会话上下文窗口「最早 N 条」→「最近 N 条」（getConversationContext；ASC+LIMIT 语义陷阱，/compact 早在 v30 注释警示）
- fix: aborted/failed 空 body 行合成中断/失败标记（防 Anthropic 空 assistant 400 + 模型可见信号）
- feat: rebuildSessionContext——主会话跨轮上下文 events 级重建，工具调用/结果跨轮可见、中断轮孤儿 call 自动合成结果、steer 行时间窗去重、当前指令行双拼消除（spec: docs/specs/2026-09-14-session-continuity-design.md）

### 浏览器接管优雅等待 `2026-09-14`
- feat: browser_* 工具用户接管时驻留等待（gateAgentSide 单飞，默认 120s 可配）+ 空闲自愈（90s 无输入自动回切，仅 agent 等待中判定）+「释放并继续」提示卡（notice kind agent-waiting-release / durationMs 契约加法）
- fix: 接管错误文案诚实化——超时出口携带等待秒数与 webfetch 改道指引（原「等待释放后重试」承诺了不存在的等待能力）
- fix: 释放提示遮挡修复（2026-09-15）——fixed 右下角卡落在浏览器 WebContentsView 占位区 rect 内被页面盖住（OS 合成层高于一切 DOM），改为 BrowserSidebar chrome 列内条幅，构造上无重叠（同类先例：侧栏拖拽手柄 bug 1）

### 提示交互分级统一 `2026-09-15`
- feat: 阻断类确认居中（信任授权带遮罩 / 释放等待无遮罩，安全区动态避让浏览器侧栏）+ 告知类右下堆叠（NoticeStack，上限 4 + 6s 消散）
- feat: 死信补渲染——crash 重载/popup 拦截/导航失败三 kind 首次可见；沙箱/升级/恢复三卡迁入堆叠，四卡同位叠放旧债清偿

### 浏览器 tab 归属制与隐藏/销毁分离 `2026-09-15`
多会话 tab 抢占 + 折叠劫持两痛点根治——agent 各自独立 tab 集合、收起=隐藏不销毁、会话级可见性、自动展开规则、关闭确认防误杀。spec：`docs/specs/2026-09-15-browser-tab-ownership-design.md`；计划：`docs/plans/2026-09-15-browser-tab-ownership.md`（7 任务 TDD 分解）。
- **tab 归属制**：manager `TabRecord.owner` + per-owner 光标 + `ownerTabs` 集合内重索引；12 工具按 `BrowserOpCtx.ownerId` 解析作用域（agent 实例 ID 或 `'user'`），`browser_tabs.list` 仅返回自身集合（user 源透出真实归属），`browser_close` agent 源只清自己集合、user 源全局销毁（含 agent tab）+ 仲裁复位全新起点
- **隐藏/销毁分离**：`browser:setSidebarVisible(false)` 视图 bounds 置零不销毁——agent 在用户收起期间照常 click/snapshot；落库折叠列 `browser_sidebar_collapsed` 退役（spec §7.4 列 inert，无 migration 触及）
- **会话级可见性**：renderer `browser-sidebar-visibility.store` per-session 替代落库 `collapsed`；新建会话默认收起，agent 首次导航自动展开本会话侧栏，他会话不受打扰
- **自动展开规则**：`browser:setActiveSession` 上报活跃会话（`App.tsx` 顶层 effect）；manager `expandHint` 仅活跃会话的 agent 导航触发，非活跃/null 安全缺省永不动可见 tab
- **关闭确认卡**：`browser:closeBrowser` 用户路径遇 agent 活 tab 弹居中确认卡（Tier A，`BrowserCloseConfirmCard`）——强制关闭走 user 源全局销毁路径；agent 工具 `browser_close` 不弹卡（其作用域已只清自己集合）
- **协议层**：线协议 12 op 元组尾部恒携 `BrowserOpCtx = { ownerId, sessionId }`（op-router 信封校验 + 元数上限表双锁 `source='user'` 走私路径）；renderer `BrowserSettings` 读面保留 `sidebarCollapsed`（store 形状不变），写面（`browser:updateSettings` `PATCH_KEYS` + 设置页「默认折叠」勾选 UI）下架
- **IPC 通道面**：14 → 16 通道（新增 `browser:setSidebarVisible` / `browser:setActiveSession` / `browser:closeBrowser` user 源）；`browser:setSidebarCollapsed` 退役
- **回归锁矩阵**：`tests/browser/{ipc,manager,manager-hide-expand,manager-ownership,op-ctx-threading,boot-wiring}.test.ts` + `renderer/src/components/workspace/BrowserSidebar.test.tsx` + `renderer/src/App.test.tsx`（活跃会话上报首报+变更重报）；11 commits 全量 typecheck/test 零错误（Task 7 收尾清扫 + 变异验证：`closeBrowser` 复位行摘除→接管区分度断言红；`App.tsx` 上报 effect 摘除→重报断言红）

### 会话输入框上下文系统（v2.11 账本）
spec：`docs/specs/2026-09-16-composer-context-system-design.md`。输入框从纯文本升级为结构化上下文载体——用户意图（skill / 文件）一次性注入本轮对话，metadata 与正文分离。
- **@ 文件引用**：composer `@` 提及 workspace 相对路径文件，随消息下发（≤64KB/文件、256KB/条消息内联，超限降级路径引用由 LLM 转文件工具自读）
- **/ 菜单命令 + 技能**：斜杠命令注册表（主进程 `commands.ts` 单一真相源）+ `/技能名` 挂载上下文；预置三技能（代码审查 / 调试 / 文档）
- **context 一次性注入（spec D2）**：主进程 `context-expander` 展开 → `<user-context>` 块包装进本轮用户正文（`turn-context.ts`）——每会话轮仅注入一次，会话重建只重放原文不重放展开
- **消息 chip**：owner 消息气泡上方的技能 / 文件 chip 行；文件 chip 点击 `file:read` 直开编辑器 tab，读取失败降级 disabled
- **P2P context 同步**：`SyncMessage.contextJson` 随消息广播，远端镜像同样渲染 chip
- **resume 断点重放（终审 I1）**：中断回合重建时首条用户消息的 context 与 steer 对称重放展开
- **egress 投影（终审 I2）**：steer 事件 `context` 全文只留 DB 供 resume，两处 renderer 出口（event batch 推送 / getMessages）一律剥离
- **交互精简（v2.11.1 主机验收反馈）**：`@` 统一菜单（agent + 文件同浮层双源过滤，移除 `@/` 独立语法，文件标记 `@路径` 与 agent 同形）；`/`、`@`、`#` 触发正则放宽为非空白字符集——中文名直接过滤；📎 点击直开菜单 + 空查询根目录默认文件列表（`file.list`，主进程零改动）；chips 自顶置工具条移入输入框容器内底部（Kimi 式），📎 移至框内左下角
- **内联 pill 富输入块（第三轮主机验收）**：textarea 升级为 contentEditable 富输入块——@（agent/文件）/ #（任务）/ /（命令/技能）选中的引用以原子 pill 内联在文字流中（填充底色式：agent 蓝 / 文件中性 / 技能紫 / 命令橙 / 任务绿；命令无前缀图标），光标处插入、退格两段式整删、IME 组字保护；会话草稿存 segments（pill 不丢）。发送序列化保持 IPC 三参契约不变（技能不进正文、命令整串拦截语义由形态保持）；菜单选择后焦点自动回编辑器、点编辑器即放弃菜单（终审修复）
- **句中 / 触发（第四轮主机验收）**：`/` 从整串锚定（仅空 body）改为空白前缀锚定——句中空格后与 pill 之后均可弹出命令/技能菜单，与 `@`/`#` 对称；路径/分数/URL 的 `/` 与 `//` 转义仍不触发；命令整串拦截语义不变（句中命令 pill 按混排正文发送）
- 已知边界：builtin 预置技能包不进子进程运行时 skill 索引——composer 注入路径不受影响；`<user-context>` 对内容零转义为设计取舍（与 file:read 等价暴露面）；selectSkill 光标居中会丢弃前段文本（低频边角）；e2e 打包路径待容器外验证

### Agent 创建工具集重构（v2.19 账本，spec 2026-09-30）
- **Agent 创建工具集重构**：修复 per-agent 工具白名单失效 P0（v1.7.1 并集误放行全部工具）；工具目录改为注册中心自描述单一真相源（`tools:getCatalog` IPC 下发，删除 renderer 镜像，24/33/60 三层漂移根除）；工具分级 Tier 0-3（平台机制恒注入 / Tier 1 公共默认 17 个 / 可选 / MCP+Skill 扩展）；创建入口（CreateAgentDialog + Wizard）支持 工具/MCP/Skill 三类能力配置；migration 052 存量 Tier 1 加法回填。spec：`docs/specs/2026-09-30-agent-tool-capability-redesign.md`

## [2.0.0] — 2026-09 Released

五期重构：**单进程 Electron + 内置 SessionService + 进程内事件分发**，本地零外部依赖（Matrix/Tuwunel 全家移除，−54 文件 −3226 行）。
- **P1 会话内核**：`sessions`/`session_members` 取代 Matrix room；dispatch/task_reply 内部事件桥
- **P2 UI 骨架**：无边框 + 自绘 TitleBar；活动栏 + 统一侧边栏；设置独立界面；provider platform 显式化；审计滚动删除；MCP 子进程桥恢复
- **P3 半成品处置 + IPC 收敛**：platform 运行时接线；#T 双语法 + T-序号任务 id 端到端；资源注册收敛 `resource:*`
- **P4 局域网 P2P**：payload 五类型分发；任务快照广播 + 远端只读镜像（D7 铁律）；资源分享 + 一键导入
- **P5 升级体验**：旧库只读导出 Markdown/JSON + `.legacy-v1.bak` 备份 + 首启一次性提示；完全重新开始（D5，不丢数据）
- 升级说明：v1.x 不做数据兼容；检测旧库自动全量导出 + 备份 + 告知路径；导出异常仅 warn 不阻塞

## [1.7.4] — 2026-08-12

### 修复
- **Bug 2（多段消息归组）**：MessageList 按 `io.momo-studio.segment_of` 字段归组多段 task_complete 消息，重启后 UI 显示与重启前一致——之前 N 段消息显示为 N 个独立气泡
- **Bug 3（事件顺序）**：多段消息由新组件 SegmentStack 按段顺序（segment_index）纵向堆叠，单段消息保持原顺序不变
- **Bug 4（增量 tool_calls）**：task_complete 分段 tool_calls 改为增量持久化（v1.7.3 全量快照导致每段重复显示所有工具调用）；新增 `io.momo-studio.tool_calls_offset` 字段
- **Bug 5（子 agent fresh session）**：dispatch 子 agent 跳过 `loadRecentHistory`——之前无差别加载房间历史，子 agent 误判任务已完成（输出"您好👋 之前的工作总结已加载完毕"）。参考 opencode task 工具设计：子 agent 是 fresh session，只看到 system + task prompt

### 新增
- 新组件 `SegmentStack`：多段消息纵向堆叠渲染（顶部聚合标签 + 每段段号分隔）
- 新类型 `SegmentGroup`：归组数据结构
- 诊断日志插桩：`task_complete` 分段 / `sendFinalMessage` / `loadRecentHistory` 关键决策点 trace 输出
- 测试：`segment-message-restart.test.ts` (3) + `dispatch-fresh-session.test.ts` (4) + `MessageList.segment.test.ts` (5) + `SegmentStack.test.tsx` (2)

### 已知限制
- v1.7.3 之前的旧分段消息已永久丢失 thinking/tool_calls（Matrix event 不可变）

## [1.7.0] — 2026-08-11

### 重构（Breaking Change）
- **资源库取代 Marketplace**：UI 重命名（MarketplaceView → ResourceLibraryView）+ 数据模型统一（`ResourceItem` 取代 MarketplaceItem / InstalledSkill / RegisteredMcp 三结构）
- **取消底部"自定义资源"折叠区**：custom 资源直接出现在主网格（按 source 过滤）
- **IPC 统一**：`resource:list` / `resource:getDetail` / `resource:install` / `resource:delete` 四通道，取代 `mcp:listRegistered` / `mcp:deleteRegistered` / `skill:listInstalled` / `skill:deleteCustom` / `marketplace:*` 等多套通道
- **资源 ID 命名约定**：`${source}-${type}-${slug}`——全局唯一 + 可路由（parseResourceId 反解三元组）

### 新增
- 双层 tab（类型 + 来源）AND 过滤 + 单按钮「+ 添加资源 ▼」下拉菜单（创建 Agent / 添加 MCP / 上传 Skill）
- SourceBadge 组件（4 source 颜色 + 文案：系统预置/我的上传/网络资源/P2P 共享）
- ResourceDetail 按 source 分支详情面板（builtin/marketplace/custom 字段差异分支显示）
- ResourceCard 统一卡片（install/removable 状态 + 删除/安装按钮）
- listResources 三源合并（builtin + marketplace + custom），filter 短路 + fetchCatalog 失败容错（catalog 拉失败时仅返回 builtin+custom，不阻断 UI）
- resource.store 双层 tab 状态机 + 安装/删除流程

### 删除
- `renderer/src/components/marketplace/` 目录（MarketplaceView / ItemCard / ItemDetail）
- `renderer/src/stores/marketplace.store.ts`
- IPC: `mcp:listRegistered` / `mcp:deleteRegistered` / `skill:listInstalled` / `skill:deleteCustom` / `marketplace:*`（5 通道）
- preload 6 个废弃绑定 + `marketplace` 命名空间
- types.d.ts: `RegisteredMcp` / `InstalledSkill` 类型 + ApiSurface 对应字段

### 修复
- v1.6.x 累积 bug 修复——`uninstallPackage` 之前传 `ResourceItem.id`（格式 `marketplace-mcp-foo`）但底层需要 catalog opaque id，导致 marketplace delete 静默 no-op；改为正确传 catalog opaque id

### 不动
- DB schema（Migration v0-v16 完全兼容，无新 migration）
- 底层函数（`listRegistered` / `listInstalled` / `installPackage` / `uninstallPackage` 等保留，作 `resource/` 内部复用）
- 现有 add 弹窗（RegisterMcpDialog / UploadSkillDialog / DefinitionEditor 保留，仅 IPC 调用层改名）
- builtin catalog 内容（catalog.json 不动，5 项全部归 `source='builtin'`）

### 架构预留
- `ResourceItem.source` enum 四值（`builtin` / `marketplace` / `custom` / `p2p`）——v2 agent 互联时加 `listP2PResources()` 即可接入

## [1.6.4] — 2026-08-11

### 修复
- **Marketplace 自定义资源区看不到上传的 skill**：根因双重——
  1. `<details>` 默认折叠，用户不知道点击展开；改为 `defaultOpen`
  2. `UploadSkillDialog` 成功后立即 `onClose()` 把弹窗关了，用户来不及看 successMsg 反馈；改为只 `setSuccessMsg + onSuccess`，弹窗保留显示「已安装：xxx」，用户手动关闭
- **refreshCustomResources 错误之前静默吞掉**：现在打到 `console.error`，DevTools 可看到 listInstalled 失败的真实原因（之前用户排查时看不到任何信号）

## [1.6.3] — 2026-08-11

### 修复
- **关键 bug**：UploadSkillDialog 上传 zip 永远报"未找到 SKILL.md"——根因是 Electron IPC buffer 传输损坏。renderer 经 preload 用 `Buffer.from(arrayBuffer)` 创建的 Node Buffer 跨 contextBridge 经 `ipcRenderer.invoke` structured clone 时，底层 ArrayBuffer view 关联断裂，main process 收到的是损坏数据。修复：preload 改用标准 `Uint8Array` view（structured clone 标准类型），main process IPC handler 加 `Buffer.isBuffer` 守卫自己转回 Buffer。

## [1.6.2] — 2026-08-11

### 新增
- **zip-uploader 支持三种 zip 结构**：
  - 模式 A（扁平）——`SKILL.md` 在根目录，slug 取 frontmatter.name 转 kebab-case，否则 zip filename 去 `.zip`。修复 macOS 用户 Finder 压缩的 xlsx.zip 场景（之前报"SKILL.md 未找到"）
  - 模式 B（单子目录包裹）——`<slug>/SKILL.md`（向后兼容，slug = 子目录名）
  - 模式 C（多子目录批量）——一个 zip 含多个 `<slug>/SKILL.md`，每个独立安装为一个 skill
- **自动忽略 OS 元数据**：`__MACOSX/` 整目录、`.DS_Store`、`._*`（macOS AppleDouble 资源叉）、`Thumbs.db`、`*.bak`——解压时跳过，不写进 skill 目录
- **批量安装幂等**：模式 C 下每个 skill 独立判断 SHA256（同 hash 跳过，不同 hash 覆盖），返回数组记录全部处理结果

### 改动（Breaking Change）
- **IPC 返回类型 `skill:uploadZip`**：`{ slug, description }` → `UploadedSkill[]`（即使只装 1 个 skill 也返回长度 1 的数组）。协调点：`zip-uploader.ts` / `ipc.handlers.ts` / `preload/index.ts` / `types.d.ts` / `UploadSkillDialog.tsx` 全部对齐
- `filename` 参数现在被使用（之前 `_filename`）：扁平结构时作为 slug 来源
- `UploadSkillDialog` 成功提示：1 个 skill 显示"已安装：slug（desc）"，多个显示"已安装 N 个 skill：a, b, c"

### 修复
- **Fix #1**：macOS 用户 Finder 压缩 zip 含 `__MACOSX/` 元数据导致"SKILL.md 未找到"——扁平结构现在合法支持 + 元数据自动忽略
- **Fix #2**：扁平结构（SKILL.md 在根目录）之前合法但 slug 退化为 `'unnamed'`，现在 frontmatter.name > filename 优先级正确

## [1.6.1] — 2026-08-11

### 修复
- **Layer 3 deltas 首次 spawn 不生效**：`AddToWorkspaceDialog` 在 `setAssignmentDeltas` 成功后未重启 agent，用户在折叠区改的 add/remove 工具不会反映到首次 spawn（agent 已在 `addAgent` 时 spawn，deltas 是后落库的）。修复为：deltas 落库后自动 `stopAgent` + `startAgent`；workspace 已删除则只 stop。
- **builtin marketplace 安装包 `defaultTools` 为空**：`installer.createInlinePackage` 之前写 `defaultTools: []`，导致 marketplace 安装的 builtin agent 落库后 `def.defaultTools` 为空，Layer 3 弹窗显示「默认 0 工具」误导用户。修复为：从 `ALL_BUILTIN_TOOLS` 生成 24 工具的 `[{kind:'builtin', ref}]` 数组，与 Migration v16 builtin YAML 同步策略一致。
- **`defToCapabilities` 重复定义**：`DefinitionEditor` 本地副本与 `capability-helpers` 完全重复，移除本地副本改 import 共享版本。

## [1.6.0] — 2026-08-11

### 新增
- **三层能力配置**：DefinitionEditor 加 Tab + 类别分组 checkbox，编辑 Layer 1 defaultTools / defaultMcps / defaultSkills
- **Layer 3 per-assignment override**：AddToWorkspaceDialog + WorkspaceAgentsPanel「调整能力」按钮（AssignmentCapabilitiesDialog），对 builtin/自定义 agent 做 add+remove delta
- **新建 custom agent 默认"安全最小集"**：read/write/list/edit/grep/glob/todowrite + dispatch-if-main（不再默认全放行）
- **Marketplace 自定义 MCP 入口**：顶部「+ 添加 MCP」（RegisterMcpDialog 表单式注册 name/command/args/env，写入 mcp_definitions 标记 source='custom'）
- **Marketplace 自定义 Skill 入口**：顶部「+ 上传 Skill」（UploadSkillDialog 本地 zip 包上传，解压校验 SKILL.md）
- **自定义资源管理区**：MarketplaceView 底部列出已注册自定义 MCP / 已上传 Skill，可删除
- **CapabilityConfig 增强**：builtin agent 显示「编辑 def」「调整实例能力」两个增强按钮入口

### 修复
- **关键 bug**：`buildSpawnOpts` 把 `mergeCapabilities` 的 `merged.tools` 注入 `RuntimeConfig.allowedTools`——之前完全丢弃导致 permission 层走空数组全放行，所有 agent 实际能用全部 24 个工具，能力白名单形同虚设

### 改动
- **Migration v16**：新增 `agent_assignment_capabilities` 表（Layer 3 deltas：add_tools/remove_tools/add_mcps/remove_mcps/add_skills/remove_skills）；`mcp_definitions` 加 `source`（builtin/custom/marketplace）+ `installed_at` 列
- **builtin default_tools 修复**：Migration 同步 builtin YAML 到 DB（之前 DB 里 builtin def 的 default_tools 为空）；三个 builtin YAML defaultTools 扩展为 24 工具全集（保持 v1.5 行为，升级无感）
- **mergeCapabilities 扩展**：支持 Layer 3 deltas 合并（builtin 全集 + add/remove delta 正确产出 tools/mcps/skills）

## [Unreleased] — v1.2

### v1.2.0 — 主/子 Agent 编排（M3）

#### 新增
- 主/子 agent 编排 UI：Agent 面板"列表/编排"视图切换，树形展示 main→sub 关系
- 添加子 agent / 解除父子关系 / 设为主 agent 三项操作
- AddAgentDialog 角色选择（独立/主/子）+ main 定义子 agent 勾选安装
- AgentList 角色徽标（📋主 / 🔗子 / 🤖独立）+ sub 缩进分组
- assignMain 支持 selectedSubDefIds 选择性安装子 agent

#### 修复
- assignMainAgent 传递 subAgents 给 main 的 spawnAgent（R1）
- auto-start 从 DB 重建 main agent 的 subAgents（R2）
- createFromYaml 解析 parentAgentId slug 为 UUID（R3）
- 删除 main agent 时级联删除其全部 sub agents

### v1.2.1 — 质量打磨（M4）

#### 修复
- keychain slot helper 去重（统一使用 llmApiKeyRef）
- updateAgentDefinition modelBaseUrl NULL 往返保真
- stopRunningInstancesByDefinition 实际停止分支补测
- 协调 agent 设定后自动重启（不再提示手动操作）
- setCoordinator + file CRUD 异常处理一致化
- 文件树折叠状态 localStorage 持久化
- 编排视图 main 节点支持折叠/展开
- assignMain 重复安装守卫
- 编排视图显示孤儿子 agent

#### 变更
- .gitignore 清理裸 docs 条目（docs/ 现可直接 git add）

## [1.1.1] — 2026-07-31

### 新增
- Agent 创建后可编辑（定义层；apiKey 独立更新）
- 文件树折叠修复（根级 + 子目录折叠；刷新/全部折叠工具条）
- 文件 CRUD（新建 / 改名 / 删除 / 移动；走 WorkspaceFS 路径防御）
- 团队群自动调度（主 agent 默认接待非 @ 消息）

### 修复
- 删除 agent 时让 bot 离开所有房间 + 清空悬空 coordinator
- bot 不接受新建房间邀请（owner 检查误拒）
- @候选只含本房成员 + 修复首次启动 @ 失效（运行态同步竞态）
- 自定义群 @agent 可回复（解除 team-room-only 守卫）
- 直接 @ 协调 agent 时不再注入协调引导（消除回复混乱）
- 会话中 bot 显示配置名称而非 Matrix userId
- 全部 IM 组件统一显示 agent 配置名称

## [1.1.0] — 2026-07-31

### 新增
- 会话房间新增 / 重命名 / 自适应解散（本地全员离开清空；团队群受保护）
- 群成员查看（⭐自己 / 🤖bot / 管理 徽标）
- 设置页分类导航（左导航 + 右内容）
- 全局模型供应商注册表（baseUrl + apiKey 入 keychain；创建 agent 时下拉自动填充）
- Agent 创建表单接供应商下拉

## [1.0.0] — 2026-07-28

### 初始发布
- Electron + React + Conduwuit 一体化桌面应用
- Workspace 管理（目录映射 + git init）
- Declarative agent（YAML manifest + LLM chat loop + 工具执行）
- 主子 agent 调度（IM dispatch/task_reply 协议）
- MCP stdio transport（共享进程池）
- Skill 渐进式披露（SKILL.md 三层加载）
- IM（Matrix /sync + Markdown + @mention）
- Marketplace 浏览/搜索/安装
- 安全（WorkspaceFS + sandbox + 审计 + Git policy）
