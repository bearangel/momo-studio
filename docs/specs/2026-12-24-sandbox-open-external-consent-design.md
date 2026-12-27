# 沙箱「打开外部应用」同意机制设计

- 状态：设计稿，待负责人批准（独立评审已过，修订见附录 B）
- 日期：2026-12-24
- 分支：`feat/sandbox-open-external-consent`
- **后续修订（2026-12-27）**：`docs/specs/2026-12-26-sandbox-permission-model-design.md`（Phase 0–1 已实施，2026-12-27）把本机制接入统一权限规则 / 四粒度审批：申请卡三按钮扩为 `拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久`（`once` 为下一条 bash 命令的一次性租约，2 分钟过期，只在 `shell-background` spawn 的 `net-trust-op effective` `consumeOpenOnce:true` 查询消费）；有效态单点改为 `evaluatePermission` + 新 store 的 `open_external` session / workspace grant 与用户 allow 规则（旧 `sandboxOpenExternalPolicy='always'` / 旧 `sandbox_open_grant_session_*` 仅通过一次性懒迁移兼容；设置页「打开外部应用」单选经 `permissions:setOpenExternalPolicy` 读写用户规则，`sandboxOpenExternalPolicy` 不再作为授权依据）；在途表迁入 `permissions/service.ts` 统一 pending 管理（保留 `open-external:settled` 撤回通道）；仍由 macOS 三条 `mach-lookup` deny 默认拦、允许时 `/open` tag 与不渲染 deny 语义不变。本设计的其它条款（申请工具恒注入、无窗口 / 只读 / 超时 / supersede、交付文案等）在 Phase 1 沿用，冲突以新设计为准（§15 / §18）。
- 上游设计：
  - `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`——四条核心（§3）、已知边界（§12）、附录 B 的 B12 第 10 条（沙箱内 `open -a` 能启动应用，待负责人定）。**本设计就是那条的裁定。**
  - `docs/specs/2026-11-05-sandbox-full-disk-write-design.md`——设置页「文件写入范围」与「开启整台电脑先二次确认」的先例。
  - 写授权卡（spec 2026-10-03）——「拒绝 / 本会话 / 持久」三按钮与会话级授权的先例。
  - 扩权确认通道（spec 2026-11-12 §7）——「子进程申请 → 主进程裁决 → 卡片 → 答复回传」的先例。
- 消费面矩阵：`.omo/feature-matrices/2026-12-24-open-external-consent.md`（W1–W4 已完成）

## 1. 一句话

**macOS 沙箱默认不再让沙箱内的命令请系统在沙箱外启动应用；用户可以经设置开关永久放行，或者由 agent 申请、在卡片上选「本会话允许 / 永久允许 / 拒绝」。放行是整体的，不按应用区分。**

## 2. 背景与证据

### 2.1 问题

沙箱「默认放行、只拒核心」之后，四条核心（别毁数据、别泄密、别留后门、别伤沙箱外）都建立在「agent 的命令留在沙箱里」这一个前提上。但 macOS 的应用启动由系统的 LaunchServices 代办：沙箱内的 `open` 只是发一个请求，被启动的应用运行在沙箱外。所以一条命令就能出去，四条核心对出去的那个进程都不存在。

### 2.2 2026-12-24 实测

负责人机器，macOS 26.5.2，用仓库当前代码渲染的真实 profile（默认写域「仅工作空间」+ 联网允许，即新装实例的默认设置）。

| 编号 | 做法 | 结果 |
|---|---|---|
| E1 | 沙箱内 `open` 一个本地搭的 `.app`（9 行 `Info.plist` + 3 行 shell 脚本作可执行文件） | **2 秒内脚本在沙箱外运行**：以用户身份、由系统拉起（父进程是 launchd）、写进了沙箱里写不进去的目录。没有任何对话框。不需要编译器。 |
| E2 | 同上，可执行文件换成编译的小程序 | 同样在沙箱外运行。 |
| E3 | 对照：同一个脚本在沙箱里直接执行 | 写入被拒（`Operation not permitted`）——沙箱本身是生效的。 |
| E4 | 沙箱内 `open x.command` | Terminal 没有执行，弹了一个对话框（两次都一样；对话框上的字没有读到）。 |
| E5 | 沙箱内 `open`（整台电脑写域，12-21 隔离真机验收） | 能启动应用。 |
| E6 | `open` 在这个系统上访问的系统服务 | `com.apple.cfprefsd.agent`、`com.apple.cfprefsd.daemon`、`com.apple.coreservices.quarantine-resolver`、`com.apple.lsd.mapdb`、`com.apple.lsd.modifydb`。它**不**访问 `com.apple.coreservices.launchservicesd`——只拒后者挡不住。 |
| E7 | 拒掉 `com.apple.coreservices.quarantine-resolver`、`com.apple.lsd.mapdb`、`com.apple.lsd.modifydb` 三个 | `open` 与直接调系统接口（`NSWorkspace`）两条路都失败，退出码 1，应用没有被拉起。报错原文是误导性的：「kLSNoExecutableErr: The executable is missing」「The application … could not be launched because it is corrupt」。 |
| E8 | 拒掉这三个之后，常用命令的退出码（关 / 开对照） | 14 条全部不变：`git`、`node`、`python3`（含 ssl / sqlite3）、`sqlite3`、`curl`、`mdls`、`xcrun --find`、`plutil`、`sips`、`textutil`、`shortcuts list`、`osascript` 算式。 |
| E9 | VS Code 命令行（本机 `cli.js` 实读） | 在 macOS 上用 `open -n -g -a <可执行文件路径> … --args …` 拉起应用，且**不检查 `open` 的结果**——失败时没有任何输出，退出码 0。 |
| E10 | MCP 服务器怎么启动（`electron/src/main/mcp/client.ts`） | 主进程直接 `spawn`，不经沙箱。agent 只是请主进程代为调用。 |

### 2.3 与既有裁定的关系

- **Docker 默认可用**的代价已接受，本设计不动它。
- **`mach-lookup` 全放行**仍是已知边界；本设计只在应用启动相关的三个服务上收窄，不碰其余服务。
- **Apple Events 拒绝**不变：agent 在 bash 里跑 `osascript` 控制别的应用继续被拒。本设计的「打开」只指让系统启动，不包含「控制」。

## 3. 目标 / 非目标 / 反目标

### 目标

- G1 **默认关**：新装与存量实例，macOS 沙箱内不能让系统启动应用、打开文件或网址。
- G2 **设置开关**：「安全沙箱」里可以永久放行。
- G3 **agent 可申请**：卡片三个按钮——拒绝、本会话允许、永久允许。
- G4 **整体允许**：一次同意覆盖范围内的所有应用、文件、网址与命令。
- G5 **agent 知道怎么办**：打不开时能从工具说明、命令结果的标记和提示里知道原因与出路。
- G6 **可见可撤销**：设置页列出「已允许的会话」，可逐条撤销；永久允许可随时改回。
- G7 **存量零改造**：不加迁移、不动表、不动内置 YAML；存量 agent 定义与内置智能体不需要任何配置就能申请。

### 非目标

- 按应用、按目标区分授权。
- 自动识别被拦下的打开尝试并弹卡（见 §4 丙）。
- 「仅此一次」。
- 用 AppleScript 控制应用。
- Linux 与 Windows 的对应机制（设置项置灰并注明，见 §5.9）。
- 快捷指令通道（`shortcuts run` 在沙箱内可用、在沙箱外执行）。
- Docker 通路。
- 跨节点（hub）场景下卡片的专门呈现。

### 反目标（做了就是把设计改回去）

- 靠命令文本识别 `open` / `code` 来放行或拦截。
- 让申请工具进用户的工具勾选清单、能力合并面、工具目录全集或任何选择类界面。
- 为此追加迁移或抬内置 YAML 的版本。
- 「关」的状态下留任何一条沙箱内路径能启动应用（Task 1 的旁路矩阵负责证伪）。
- 文案声称覆盖快捷指令或 Docker。
- 改现有「能力变更确认卡」或「写授权卡」的行为。
- 为此新增表或列（用 `kv_store`）。
- 子进程可达的模块顶层 `import 'electron'`。
- 给 `AgentOpConfirmPayload` 的既有字段改义；新字段一律可选。

## 4. 方案取舍

负责人 2026-12-24 选定「做法甲」，并认可卡片与设置页的文字草图。

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **甲（选定）** | 新做一张「申请」卡片，照「能力变更确认卡」的链路：agent 调工具 → 主进程弹卡 → 答复作为工具结果回传 → 主进程记下授权 | 多一个卡片组件、一组通道 | **选它**：现有卡片与通道一行不动；答复可以是三选一 |
| 乙 | 给现有「能力变更确认卡」加一种三按钮变体 | 要改那张卡的载荷形状与一批已有测试；它的语义是「改了哪些能力」、结果只有两值 | 不选：省不了多少，回归风险更大 |
| 丙 | 自动识别被拦下的 `open`，像写授权卡那样弹卡 | `code .` 失败时没有任何输出（E9），必然漏；文本鉴定不可枚举 | 不选：只在 `open` 明确报错时附一句提示 |
| 丁 | 给 `open` 放一个 PATH 替身，由 Momo 代为执行并逐应用裁决 | 要新开一条沙箱内进程与主进程之间的请求通道 | 不选：那是「按应用允许」才需要的（负责人选了整体允许） |

## 5. 行为设计

### 5.1 状态

- **全局**：`global_settings`（`kv_store` 里的 JSON）新键 `sandboxOpenExternalPolicy`，取值 `'request'`（需要时询问，默认）或 `'always'`（始终允许）。读时懒迁移，照 `sandboxWritePolicy` 先例：缺失或脏值收敛为 `'request'` 并写回；`crud.ts` 的类型里不给默认值。
- **会话**：`kv_store` 键 `sandbox_open_grant_session_<聊天会话 id>`，值 `'1'`。
- **有效态只有一个判定点**：允许 = 全局为 `'always'`，或该命令所属的聊天会话有会话授权。
- **「本会话」= 聊天会话**。命令所属会话经 `resolveStreamOwner(streamSessionId)` 解析，与写授权同口径——派发出去的子 agent 的命令也解析到同一个聊天会话，所以「本会话允许」覆盖它派发的子 agent。
- **生效时机**：沙箱规则在每条命令前重新渲染，允许后从 agent 的下一条命令起生效；已经在跑的命令不变。
- **存活**：会话授权随会话持久保存（与写授权的「会话」层同语义，重启应用不丢）。三处清理（§5.8），设置页可撤销。

### 5.2 沙箱规则（macOS）

- `ShellSandboxPolicy` 新增 `allowOpenExternal: boolean`；`buildPolicy` 增加第 5 个参数，缺省 `false`。
- `renderSeatbeltProfile`：`allowOpenExternal === false` 时追加三条规则，服务名清单是 `sandbox/policy.ts` 里的常量（叶子模块，供测试直接断言）：

  ```
  (deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver"))
  (deny mach-lookup (global-name "com.apple.lsd.mapdb"))
  (deny mach-lookup (global-name "com.apple.lsd.modifydb"))
  ```

- 清单的最终内容以 **Task 1 探针**为准（§8.1）：可以确认其中某条多余，但**清单只增不减**；探针发现别的必需服务就补进来。
- 位置：`(deny appleevent-send)` 之后、network 规则之前。`mach-lookup` 与文件、网络操作正交，次序不影响结果；固定位置是为了可读与快照稳定。network 规则「恒为最后一条」的约束不变。
- `macos.ts` 文件头的核心清单与 `AGENTS.md`「架构关键点」同步：新增一条「**别替沙箱外出面启动**——系统的应用启动服务默认拒；用户同意（设置开关或申请卡）后放行」。这是第一条**可由用户同意放开**的核心。
- 原则锁（每个 `(allow ` 行的形态）不受影响：新增的全是 deny 行。
- Linux 的 `buildBwrapArgs` 不消费该字段，记入与 macOS 不对齐的清单。

### 5.3 有效态怎么到达沙箱规则

- **bash 通道**：沿用现有的子进程桥。`net-trust-op / effective` 的应答载荷新增字段 `openExternal: boolean`，主进程按 5.1 的单点判定填；子进程桥把它规范化为 `openExternal === true`，再经 `resolveShellSpawn` 的 `opts.openExternal` 传入。未传时（既有调用方与单测）按全局设置推导。
- **两端混跑安全**（线协议铁律，两端同提交）：
  - 旧主进程 + 新子进程：载荷里没有 `openExternal` → 子进程取 `false`（关）。
  - 新主进程 + 旧子进程：多出来的字段被忽略，旧行为不变。
- **查询失败**：子进程侧现有的回退路径里，`openExternal` 一律取 `false`。宁可打不开，不可默认放行。
- **插件的 `run_js` 通道**（`resolveSandboxedSpawn`）：只跟随全局 `'always'`。这个通道没有会话上下文，拿不到「本会话允许」。

### 5.4 申请工具 `request_open_external`

- **定义只在 `process.platform === 'darwin'` 时存在**；其它平台没有这个工具。
- **登记方式（评审修订 R1）**：**不进工具目录全集**（`ALL_BUILTIN_TOOLS`）。仓库有一组跨平台的硬锁，钉死「目录全集（64 项）≡ 末位迁移的冻结名单 ≡ 内置 YAML（版本 2.6.0）」。进全集就得追加一条迁移并抬 YAML 版本，而这个工具在非 darwin 上没有定义，两边对不上。所以它独立登记：不进 `unconditionalModules`，不进 `buildToolCatalog`，`tools:getCatalog` 里没有它。
- **可见性**：对所有角色恒可见、恒授权——工具名恒注入启动白名单（`buildSpawnOpts`）。注入必须排在失效引用过滤**之后**，或把名字并进已知域：全集就是已知域，排在之前它会每次 spawn 都被当成未知引用丢掉并打一条 warn。它不在目录里，所以自然不进勾选清单、不进能力合并面；预置、镜像、YAML 都不需要声明它。它**不是**协作机制工具：不按角色决定可见面，单 agent 的普通会话里也要能用。
- **谁可以申请**：任何角色，包括派发出去的子 agent（评审修订 R2）。子 agent 发起的申请**照常弹卡**，来源行显示子 agent 的名字；不照「能力变更确认门」那样在子链里直接拒绝。理由有三：卡片有 10 分钟超时兜底，没人在场时等于拒绝；写授权卡对子链也是照常弹的；既有的「后台链」标志是按子进程算的，常驻进程被队长的回合和子链回合共用，照抄会把队长自己的申请一起拒掉。
- **入参**：
  - `target`（必填）：一句话说明要打开什么，例如「用 VS Code 打开 /Users/me/proj」。trim 后 1–200 个码点。
  - `reason`（可选）：为什么，≤ 300 个码点。
  - 两者只用于卡片展示，**不参与授权判定**（整体允许）。形状非法（缺失、非字符串、超长）抛中文错误，不发请求。
- **执行**（runtime 子进程）：经 `process.send` 发 `open-external:request`，等主进程的 `open-external:result`。子进程侧等待预算是主进程等待时长加 30 秒余量。没有 `process.send`（单测、非子进程）时抛中文错误。
- **主进程处理顺序**：
  1. 平台不是 darwin：不弹卡，直接回「当前平台不需要申请」。
  2. 解析命令所属的聊天会话；读全局设置与会话授权。
  3. **已经允许就不再弹卡**：全局 `'always'` → 回 `already-always`；会话已授权 → 回 `already-session`。
  4. 只读委派会话（`isReadonlySession`）：回拒绝，不弹卡。
  5. 登记在途，向全部窗口广播卡片，等待答复。`10` 分钟未答复按拒绝。
  6. 答复落地：拒绝 → 什么都不写；本会话允许 → 写会话授权键；永久允许 → 把全局设置写成 `'always'`。
- **结算纪律**：
  - 先到先得。已结算的 `requestId` 再来的答复忽略（界面侧收到 `skipped`）。
  - 已结算（含被取代、超时、运行时退出、任一窗口答复）的申请卡由主进程发撤回事件从界面队列撤下（`open-external:settled`，载荷 `{ requestId }`；先撤回旧卡、再广播新卡）。
  - 没有可用窗口 → 拒绝。
  - 请求方的运行时退出 → 该运行时全部在途申请按拒绝收敛。
  - **同一个运行时、同一个聊天会话**发来新申请时，上一张还在等的卡按拒绝结算（理由写「已被新申请取代」），不让旧的工具调用悬到超时。跨会话或跨运行时的申请不取代，进入队列（§5.5）。「运行时」的键是子进程，一个成员可以在多个会话里并发，只按运行时判会把别的会话的卡也顶掉。
  - 回合被中断时子进程侧按既有纪律以 `AbortError` 穿透；主进程的卡片留到答复、超时或运行时退出。中断后用户仍可答复，答复照常生效。
- **工具返回文本**（给模型的人话）：
  - 本会话允许：「用户已允许本会话打开外部应用。现在可以执行打开命令（如 open …）；本会话内后续命令不需要再次申请。」
  - 永久允许：「用户已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭）。现在可以执行打开命令。」
  - 已经允许：上两句的简版，注明「无需再次申请」。
  - 拒绝：「用户拒绝了这次申请。不要重复申请；告诉用户没能打开，并说明可以在 设置 › 安全沙箱 里开启，或在对话里明确同意后再试一次。」
  - 超时：「申请 10 分钟内未处置，已按拒绝处理。」
  - 只读委派：「当前会话是只读的委派会话，不能申请打开外部应用。」

### 5.5 卡片

- **通道**：主进程 → 界面推送 `open-external:card`；界面 → 主进程 `open-external:reply`，载荷 `{ requestId, choice: 'deny' | 'session' | 'always' }`。
- **多张申请排队（评审修订 R3）**：界面侧是先进先出的队列，一次只显示最早的一张，答完一张再出下一张；每张各自计 10 分钟过期。现有确认卡的界面状态是「覆盖式单卡」——后到的顶掉前一张，被顶掉的那张用户再也答不了，只能等 10 分钟超时。多 agent 会话里两个 agent 先后申请是会发生的，所以这里不照抄覆盖式。
- **载荷**：`requestId`、`agentName`、`sessionTitle`（解析不到为 `null`）、`target`、`reason?`、`canSession`（会话归属解析成功才为 `true`）、`expiresAt`。
- **展示**（定值以预览为准）：
  - 壳与纪律照「能力变更确认卡」：遮罩、居中卡片、`role="alertdialog"`、挂载即把焦点移入、不答复不消散、每秒对表过期时刻。
  - 标题「申请打开外部应用」，右上角徽标「需确认」。
  - 来源行：「〈agent 名〉 · 〈会话标题〉」。
  - 「想打开」：`target`，长路径要能折行。
  - 「理由」：有才显示。
  - **范围说明，固定一句**：「允许后，agent 的命令可以让系统打开应用、文件和网址——这相当于允许它在沙箱外运行程序。」
  - 脚注：「请求 #〈requestId 前 8 位〉 · 10 分钟内未处置将自动拒绝」；后面还有排队时另起一行「后面还有 N 项申请」。
  - 三个按钮：**拒绝**、**本会话允许**、**永久允许**。「本会话允许」是主按钮，「永久允许」用强调色但不做主按钮，「拒绝」是描边按钮——让较保守的选择最顺手。`canSession` 为 `false` 时「本会话允许」禁用，按钮下方**常驻一行小字**「无法确定这条命令属于哪个会话」（预览修订：不用悬停提示——禁用按钮上的原生悬停提示在 Chromium 里不可靠）。
- 卡片不落消息行；申请与裁决只记日志（info）。
- **界面属 P1 变更**（新组件）：实现前先出静态预览（明暗双主题、before / after），负责人确认后才落码；落码后按定值清单逐项核对（`momo-ui-preview-rules`）。

### 5.6 设置页

「设置 › 安全沙箱」新增一组，形态与「联网权限」「文件写入范围」一致：

- **「打开外部应用」**，两项单选：
  - 需要时询问（默认）——agent 想打开应用、文件或网页时，先弹卡片征求你的同意
  - 始终允许——不再询问；这等于允许 agent 在沙箱外运行程序
  - 说明行：「只作用于 Agent 执行的命令。更改立即对所有会话生效。」
  - 非 macOS：两项单选禁用（只禁用圆点、文字不变色，照同页「整台电脑」在 Windows 上的做法），说明行改为「仅 macOS 生效」。
- **在设置里选「始终允许」要先过一次二次确认**（照「整台电脑」先例）；选回「需要时询问」不需要。
- **「已允许的会话」**是独立的一组，与「已允许写入的位置」平级并列：列出点过「本会话允许」的会话（标题）与「撤销」按钮；空态「暂无」。说明行：「这里列出你点过「本会话允许」的会话；撤销后，该会话的 Agent 再要打开时会重新询问。」
- 卡片上的「永久允许」写的是同一个全局键。设置页在卡片结算后自动重拉（不依赖窗口焦点）：主进程结算时广播 `open-external:settled`，界面队列撤卡并推进结算信号，已打开的设置页据此重拉 `getState` 与 `listOpenGrants`。非 macOS 时「已允许的会话」整组不显示（预览 B4 / 附录 C 取值）。
- **界面属 P1 变更**（新增区块）：预览门禁同 5.5，和卡片出在同一张预览里。

### 5.7 给 agent 的说明、标记与提示

- **工具说明**：`bash` 描述的 darwin 事实段追加一句——「让系统打开应用、文件或网页（open、code 等）需要用户同意：先用 request_open_external 申请；命令结果 sandbox 一行带 /open 即为已同意；未同意时 open 会失败，code 等命令行可能没有任何报错。」描述在运行时启动时定稿、读不到设置，所以同时陈述两种状态，照「写域」的先例。
- **结果标记**：允许时在既有 `sandbox:` 行的 tag 末尾追加一段 `/open`——`seatbelt/net-on/open`、`seatbelt/net-on/fdw/open`。未允许时不追加，既有 tag 断言零改动。
- **失败提示**：**未允许、且命令输出命中系统拒绝签名**时，在结果末尾追加一行固定提示：

  > 打开外部应用需要用户同意（当前未同意）：请调用 request_open_external 申请，或请用户在 设置 › 安全沙箱 中开启。

  - 签名是系统生成的报错片段，可枚举。起始清单：`kLSNoExecutableErr`、`could not be launched because it is corrupt`、`The application cannot be opened for an unexpected reason`。Task 1 采集「关」的状态下各种形态的报错原文后定稿。
  - 已允许时**不追加**，即使输出里出现同样的字样（那时是真的应用坏了）。
  - 追加位置与自启动位置的固定提示相同：前台与显式后台握手、后台命令结束后的读取。`run_js` 通道在 `stderr` 尾部附一句只指向设置的变体（那里没有申请入口）。
- **为什么不自动弹卡**：见 §4 丙。

### 5.8 清理与远端

- 会话授权键在三处随写授权一起清理：删除会话（`storage/sessions/repo.ts`）、删除工作空间（`storage/workspace-teardown.ts`）、hub 只读委派建立时（`hub/delegation-ports.ts`）。实现可以直接挂进 `clearSessionGrants`（它是一行 `DELETE`，三处都调它），或三处各加一行——实现者定。
- 只读委派会话里，申请一律按拒绝处理，不弹卡（§5.4 第 4 步）；判定用 `sandbox/write-blocked-emit.ts` 里已有的 `isReadonlySession`，不另写一份。
- 其它跨节点形态：卡片在**执行节点**的窗口里弹出，由那台机器的用户裁决。发起方面板上不另做呈现（已知限制）。
- 把全局设置从「始终允许」改回「需要时询问」不清会话授权——那是用户逐会话明确同意过的。

### 5.9 平台矩阵

| | macOS | Linux | Windows |
|---|---|---|---|
| 沙箱规则 | 未允许时三条 deny；允许后不写 | 不涉及（不对齐 +1） | 没有 OS 沙箱 |
| 申请工具 | 有 | 没有 | 没有 |
| 设置页 | 可用 | 置灰，「仅 macOS 生效」 | 置灰，同左 |
| 结果标记 `/open` | 允许时有 | 无 | 无 |
| `run_js` 通道 | 跟随全局「始终允许」 | 不涉及 | 没有 OS 沙箱 |

沙箱没有生效时（Windows、探测失败后的宽松降级），命令本来就在沙箱外跑，本开关不构成约束——与另外两个开关一样。

## 6. 规则与不变量

**规则**

- **OE-R1** 默认关：新装实例与升级后的存量实例，未同意前沙箱内不能让系统启动应用。
- **OE-R2** 整体允许：同意覆盖范围内的所有应用、文件、网址与命令，不按应用区分。
- **OE-R3** 三按钮：拒绝不写任何状态；本会话允许写会话键；永久允许写全局 `'always'`。
- **OE-R4** 已经允许时再申请不弹卡，直接返回「已允许」。
- **OE-R5** 先到先得；取代只发生在「同一运行时、同一聊天会话」之内——新申请把旧的在途申请按拒绝结算。
- **OE-R6** 超时（10 分钟）、没有可用窗口、请求方运行时退出，都按拒绝。
- **OE-R7** 「本会话允许」只在会话归属解析成功时可用。
- **OE-R8** 只读委派会话：申请一律拒绝，不弹卡。
- **OE-R9** 允许从下一条命令起生效；在跑的命令不变。
- **OE-R10** 申请工具对所有角色恒可见、恒授权，不在工具目录全集里，仅 darwin 有定义。
- **OE-R11** 结果标记 `/open` 只在允许时出现。
- **OE-R12** 失败提示只在「未允许 + 命中签名」时追加。
- **OE-R13** 在设置里选「始终允许」要二次确认；卡片上的「永久允许」以卡片上的范围说明为确认。
- **OE-R14** `run_js` 通道只跟随全局「始终允许」。
- **OE-R15** 文案不声称覆盖快捷指令或 Docker。
- **OE-R16** 子 agent 发起的申请照常弹卡；只有只读委派会话不弹卡（OE-R8）。
- **OE-R17** 界面一次只显示一张申请卡，多张按到达顺序排队。

**不变量**

- **INV-OE1** 「关」的状态下，沙箱内没有一条路径能让系统在沙箱外启动应用——快捷指令与 Docker 两条既有通路除外，并记为已知限制。由 Task 1 的旁路矩阵与真内核行为锁共同保证。
- **INV-OE2** 未允许时沙箱规则必含三条 deny；允许后一条都没有。
- **INV-OE3** 桥载荷两端混跑安全：旧主进程配新子进程取「关」；新主进程配旧子进程忽略未知字段。
- **INV-OE4** 授权只存在于两个地方：全局键、会话键。没有第三份状态。
- **INV-OE5** 「能力变更确认卡」与「写授权卡」的行为不变。
- **INV-OE6** 子进程可达的模块零 `electron` 值依赖；新增的静态导入边不进任何既有导入环。
- **INV-OE7** 工具目录全集仍是 64 项；本特性不改任何迁移、内置 YAML 与目录锁。

## 7. 组件与接线（实现地图）

逐点清单与「改 / 不改 + 理由」见消费面矩阵，这里是新增与接线的总览。名字是建议名，实现者可以改，但两端必须一致。

**主进程**

- `sandbox/open-grant.ts`（新）：会话授权的读、写、清、列。形态照 `sandbox/write-grant.ts`。
- `sandbox/open-external.ts`（新）：在途申请表、卡片广播、先到先得结算、超时、运行时退出清理、授权落地。`electron` API 经 `loadElectronApis` 惰性取用（照 `agent/agent-op-confirm.ts`）。
- `sandbox/policy.ts`、`sandbox/macos.ts`、`sandbox/types.ts`、`sandbox/index.ts`、`sandbox/settings.ts`、`sandbox/network-trust.ts`：见 §5.1–5.3。
- `settings/crud.ts`：`GlobalSettings` 新键。
- `agent/tools/net-trust-bridge.ts`、`agent/tools/shell-background.ts`、`agent/tools/shell-tools.ts`、`agent/tools/shared/sandboxed-exec.ts`：桥的发起端、透传、标记、说明与提示。
- `agent/tools/open-external-tools.ts` 与 `agent/tools/open-external-bridge.ts`（新）：申请工具与它的子进程侧桥。
- `agent/tools/index.ts`：**独立登记**（不经 `unconditionalModules`，另立一份清单或等价做法）。`agent/tools/catalog-entry.ts` 与 `catalog.ts` 不动。
- `agent/spawn-helpers.ts`：工具名恒注入启动白名单；注入点排在失效引用过滤之后，或把名字并进 `agent/known-tool-names.ts` 的已知域（二选一）。
- `agent/runtime-entry.ts`：子进程消息分发加 `open-external:result`。
- `agent/runtime-spawner.ts`：`messageHandler` 加 `open-external:request` 分支——`workspaceId` 取 spawn 闭包、不信任消息体（资源桥同纪律）；回写带通道关闭防御。
- `agent/runtime-registry.ts`：子进程退出的清理点加一处。
- 三处清理点（§5.8）。
- `ipc/index.ts`：注册答复、列表、撤销三个 handler（订阅走推送通道）。

**界面**

- `preload/index.ts`：`sandbox` 命名空间补 `onOpenExternalCard`、`replyOpenExternal`、`listOpenGrants`、`revokeOpenGrant`。
- `renderer/src/ipc/types.d.ts`：`SandboxInfo.settings.openExternalPolicy`、`GlobalSettings` 新键、卡片载荷、四个成员。
- `renderer/src/stores/open-external.store.ts`（队列）与 `renderer/src/components/OpenExternalRequestCard.tsx`（新）；`App.tsx` 挂载。
- `renderer/src/components/settings/SandboxSettingsPanel.tsx`：§5.6。

## 8. 测试与防线

### 8.1 Task 1：探针（实现的第一步，产出写回本设计附录 A）

在真实 seatbelt 上、用仓库渲染的 profile 做，证据落 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/task1-probe/`。涉及家目录路径的规则照 `seatbelt-behavior.darwin.test.ts` 的先例把 `HOME` 指到临时目录，绝不在真实家目录上跑。

1. **必要性**：三个服务逐个单拒、两两组合，确定最小充分集。结论只用来补清单，不用来删。
2. **旁路矩阵**（「关」的状态下逐项实测，每项都要有「开」的对照证明探针本身有效）：
   - `open` 的各种形态：应用名、路径、bundle id、文件、网址、URL scheme、`--args`、`-n`、`-g`、`-W`。
   - 本地 `.app`：脚本可执行文件、编译的可执行文件。
   - 直接调系统接口的探针程序（`NSWorkspace`）。
   - `osascript` 的 `tell application` 自动拉起、`open location`。
   - Python `webbrowser`、Node 的 `open` 包。
   - `launchctl`、`automator`。
   - `shortcuts run`：预期**不受管**，如实记录。
3. **误伤清单**（关 / 开退出码对照，至少 30 条）：常用命令之外要覆盖常见开发动作——`vite build`、`tsc`、`git` 全套、`pnpm install`（离线）、`xcodebuild -version`、`swift build`，以及**在沙箱内启动 Electron**（`electron <最小脚本>`）——确认三条 deny 不会让开发者常做的「跑一个 Electron 应用」失败。
4. **报错原文采集**：「关」的状态下各种形态的退出码与输出，用来定稿签名清单。

### 8.2 单元与行为锁

| 面 | 锁什么 |
|---|---|
| 沙箱规则 | 未允许时三条 deny 恰在、位置固定；允许后一条都没有；两份快照；原则锁不变 |
| 真内核行为 | 「关」：`open` 探针应用不被拉起、系统接口探针失败；「开」：被拉起。探针应用由测试在临时目录生成 |
| 桥 | `handleNetTrustOp` 的载荷含 `openExternal` 且取值正确（全局 / 会话 / 两者皆无）；子进程规范化（缺字段 → `false`）；查询失败 → `false` |
| 标记 | 允许时 `/open`；未允许时 tag 逐字不变（confined 与 full-disk 各一） |
| 提示 | 未允许 + 命中 → 追加；已允许 + 命中 → 不追加；未允许 + 不命中 → 不追加；三处追加点各一 |
| 申请链路 | §5.4 处理顺序逐步；先到先得与重复答复；超时；无窗口；运行时退出；同运行时同会话的新申请取代旧卡；跨会话的不取代、进队列；`already-*` 不弹卡；三种答复各写到正确的键；只读委派拒绝；子 agent 的申请照常弹卡 |
| 工具 | 入参校验（缺失 / 非字符串 / 超长）；非 darwin 无定义；没有 `process.send` |
| 目录 | 申请工具**不在** `ALL_BUILTIN_TOOLS`、不在 `selectableToolCatalog`、`tools:getCatalog` 不含它；全集仍是 64 项；启动白名单恒含它（含空 `merged.tools` 的定义）；spawn 不因它打「引用了不存在的工具」的 warn |
| 卡片 | 三按钮与答复载荷；`canSession` 为 `false` 时禁用；过期清扫；排队（答完一张出下一张）；类名契约（jsdom 量不了布局） |
| 设置页 | 新区块的两项与说明；非 macOS 置灰；二次确认；列表与撤销调用正确的 IPC |
| 清理 | 三处清理点各删掉会话授权键 |
| 说明 | `bash` 描述的 darwin 事实段含申请指引；其它平台描述不变 |
| 隔离与环 | `runtime-child-electron-isolation` 自动覆盖；导入环仍是 4 个既有环 |

错误路径按研发红线逐条有专项用例：形状非法的请求与答复、平台不支持、通道关闭、设置读取失败。

## 9. 验收（隔离实例，macOS）

| 编号 | 场景 | 预期 |
|---|---|---|
| A1 | 默认设置下 agent 直接 `open` | 命令失败；结果末尾有提示；没有卡片 |
| A2 | agent 申请 | 卡片出现，agent 名、会话标题、`target`、`reason`、范围说明、请求短码逐项正确；明暗两个主题各一张截图 |
| A3 | 点「本会话允许」 | 工具返回允许文案；同会话的下一条 `open` 成功；**另开一个会话**仍然被拦 |
| A4 | 本会话派发子 agent | 子 agent **首次申请**照常弹卡，来源行显示子 agent 名；点「本会话允许」后，队长与子 agent 的 `open` 都被覆盖 |
| A5 | 两个 agent 先后申请 | 依次出现两张卡，先答第一张再出第二张；第二张的脚注在排队期间显示「后面还有 1 项申请」 |
| A6 | 点「拒绝」 | 工具返回拒绝文案；设置与授权不变；再次申请再次弹卡 |
| A7 | 点「永久允许」 | 设置页显示「始终允许」；重启应用后仍然允许 |
| A8 | 设置页选「始终允许」 | 先出二次确认；确认后生效。选回「需要时询问」后，新会话重新询问 |
| A9 | 「已允许的会话」撤销 | 撤销后该会话重新被拦 |
| A10 | 工具页签、`/`、`@` | 搜不到申请工具 |
| A11 | 内置 `general-assistant` | 不改任何配置即可申请 |
| A12 | `code .` | 允许后 VS Code 被拉起；未允许时静默失败，结果的 `sandbox` 行没有 `/open` |
| A13 | 存量库升级 | 设置显示「需要时询问」；存量会话没有授权 |

超时、无窗口、运行时退出、只读委派、三处清理以单测为准（10 分钟与跨节点不便真机复现）。

**验收结论（2026-12-24 隔离真机验收，`momo-acceptance`，报告 `.omo/qa-reports/2026-12-24-sandbox-open-external-consent/report.md`）**：A1–A13 共 13 项，pass 12 / fail 1（A12 的已允许分支）/ blocked 0 / n-a 0。A12：未允许半通过（`code .` 静默失败、`sandbox` 行无 `/open`）；已允许半命令退出 0 且 tag 带 `/open`，但 VS Code 未实际打开窗口/文件夹（新实例起约 0.5 秒即退，宿主同款命令正常；沙箱允许下 `open` 探针应用与 TextEdit 正常、允许态 profile 无三条 deny）——记为缺陷 D1（P2，待负责人定级；倾向既有 macOS/VS Code 启动路径而非本分支规则，VS Code 未运行时是否成功未验）。其余各项逐项实测通过：默认关与提示（A1）、卡片与明暗定值（A2）、本会话允许与另开会话被拦（A3）、子 agent 申请与同会话覆盖（A4）、两会话先进先出排队与「后面还有 1 项申请」（A5）、拒绝（A6）、永久允许与重启保持（A7）、设置二次确认与选回重新询问（A8）、已允许的会话撤销（A9）、工具页签 / `/` / `@` / 目录无申请工具（A10）、内置 general-assistant 零配置可申请（A11）、存量库懒迁移为「需要时询问」且无会话授权（A13）。界面实测值与附录 C / `preview-values.md` 逐项一致。**D1 重测（2026-12-24）**：A12 已允许半的 D1 专项复测归因 macOS 平台限制（沙箱内 `open --args` 不转发参数；空 `(allow default)` seatbelt 亦复现），非本分支规则/实现；允许态下 `open -g -a "Visual Studio Code" <文件夹>` 可正常打开目标目录（未运行/运行中均成功）。D1 不再计为本分支缺陷，建议记为已知限制（详见 §10 第 16 条与重测报告 `.omo/qa-reports/2026-12-24-sandbox-open-external-consent-d1-retest/report.md`，gitignored）；A12 原 fail 判定保留历史记录。

## 10. 已知限制

1. **整体允许**：一旦允许，范围内的任何命令可以打开任何应用、文件和网址，包括本地搭的 `.app`。卡片上的范围说明如实写了这一点。
2. **静默失败的命令行**：`code .` 这类在未允许时没有任何输出，只能靠工具说明与结果标记让 agent 察觉（OE-R12 的提示只覆盖 `open` 明确报错的情况）。
3. **快捷指令不受管**：`shortcuts run` 在沙箱内可用，快捷指令在沙箱外执行（E8）。
4. **Docker 通路不受管**（既有裁定）。
5. **Linux 多一条不对齐**：`xdg-open` 没有对应机制，也无实机验证。
6. **跨节点**：卡片只在执行节点弹出；发起方面板不呈现。
7. **无人值守时 10 分钟超时等于拒绝**（与现有确认卡一致）。
8. **`open x.command` 的 Terminal 对话框**上的字没有读到（E4）；本设计不依赖它。
9. **服务名清单基于 macOS 26.5.2**。别的系统版本上 `open` 若走别的服务就挡不住；真内核行为锁只能在跑测试的那台机器上证明那一个版本。
10. **`mach-lookup` 的其余服务仍然全放行**（既有边界）。
11. **卡片上的 `target` 与 `reason` 是 agent 自己写的**，没有与它随后执行的实际命令核对（整体允许下无法核对）。用户据以判断的还有固定的范围说明。
12. **沙箱未生效时开关不构成约束**（Windows、宽松降级）。
13. **设置页在卡片结算后的刷新**（已定）：卡片结算后主进程广播撤回事件、设置页自动重拉（不依赖窗口焦点）；非 macOS 时「已允许的会话」整组不显示。
14. **在途申请是主进程的内存态**：应用退出时没答复的卡片随之消失，对应的 agent 回合也在退出流程里被停掉。
15. **agent 定义里不该手写这个工具名**：它不在工具目录全集里，定义、预置或 YAML 的工具清单里写了 `request_open_external` 会被当成未知引用过滤并打一条 warn。它不需要声明，恒可用。
16. **A12 的 `code .` 限制（原 D1；2026-12-24 重测归因 macOS 平台限制，非本分支缺陷）**：允许态下 `code .` 退出 0、`sandbox` 行带 `/open`，但 VS Code 未打开请求的目录——VS Code 运行中时新实例约 0.5 秒即退（无新窗口），VS Code 完全退出时能拉起但恢复上次会话窗口（不打开请求目录）；允许态 profile 无三条 deny，`open` 探针 / TextEdit 正常。**根因**：任何 seatbelt（连 `(allow default)` 空 profile）内 `/usr/bin/open --args ...` 都不把参数转发给被启动应用（探针 app：宿主 `argc=2`、沙箱内 `argc=0`），而 VS Code 的 `code` 依赖 `open --args --folder-uri`；`open` 外发本身有效。**替代路径**：允许态沙箱内 `open -g -a "Visual Studio Code" <文件夹>`（文档参数，不经 `--args`）在 VS Code 未运行 / 运行中均成功。详见重测报告 `.omo/qa-reports/2026-12-24-sandbox-open-external-consent-d1-retest/report.md`（gitignored）；原验收报告 §4 D1 保留历史记录。

## 11. 留给实现者的

- 模块与文件命名（§7 给的是建议名）。
- 独立登记的落点（`agent/tools/index.ts` 另立清单，或等价做法），以及「并入已知域」与「注入排在过滤之后」二选一。结果要求见 §5.4 与 §8.2「目录」一行。
- 卡片三个按钮的视觉变体（以预览定值为准）。
- 签名清单的定稿（Task 1 采集）。
- 设置页在卡片结算后反映最新值的最小做法（推送一个变更事件，或面板可见时重拉）。〔已落地：renderer store 的结算信号 `settledSeq` + 面板订阅重拉，见附录 B.2〕
- 会话授权键的清理挂在 `clearSessionGrants` 里还是三处各加一行。
- 日志字段。

## 附录 A 探针记录（2026-12-24）

负责人机器实测，一次性探针，全部用真实渲染的 profile；每次探针结束都核对过无残留进程、探针目录已删。逐条对应 §2.2 的 E1–E10。Task 1 的完整证据另落 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/task1-probe/`。

- 两次探针有副作用，已清理：第一次把 Terminal 拉起来并留下了两个没人处理的对话框（约 10:50 前后可能出现在屏幕上），随后结束进程，没有执行任何东西；三个探针应用被系统登记过又删除。
- 第一次试「只拒 `launchservicesd`」时失败，说明 E6 的结论；第二次据此找到三个必需的服务。

### Task 1 探针结论（2026-12-24）

环境与做法：macOS 26.5.2（25F84）、arm64。用 worktree `electron/dist/main/sandbox/{policy,macos}.js` 的 `buildPolicy(task1-probe/ws, true, [], 'confined')` + `renderSeatbeltProfile(policy)` 渲染 profile（渲染与运行都把 `HOME` 指到 `task1-probe/home`）；「关」= 仓库 profile 末尾追加待测 `(deny mach-lookup (global-name "…"))` 行，「开」= 仓库 profile 原样。探针应用由脚本生成（`LSUIElement=true`、无窗口无 Dock；脚本可执行与编译可执行两种；bundle id / URL scheme / 文档扩展名每次运行随机），被拉起后只往 `task1-probe/marker-*` 追加一行。完整逐条命令与原始输出见 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/task-1-report.md` 与 `task1-probe/`（gitignored）。

**定稿的两个清单**

`OPEN_EXTERNAL_DENY_SERVICES`（数组顺序即 `macos.ts` 的渲染顺序）：

```ts
export const OPEN_EXTERNAL_DENY_SERVICES: readonly string[] = [
  'com.apple.coreservices.quarantine-resolver',
  'com.apple.lsd.mapdb',
  'com.apple.lsd.modifydb',
];
```

- 必要性（8 组合实测，每组合等 8 秒看标记）：`Q`、`M`、`D` 单拒以及 `Q+D`、`M+D` 都挡不住（标记新增、exit 0）；**最小充分集是 `Q+M`**（标记无新增、exit 1）。`Q+M` 下再跑 12 条旁路路径（open 各形态 / NSWorkspace / LSOpenCFURLRef / osascript）也全部被挡。`D`（`com.apple.lsd.modifydb`）本次未发现必要性，按「只增不减」保留三条。

`OPEN_DENIED_SIGNATURES`（字符串数组，每条不含路径与 pid）：

```ts
export const OPEN_DENIED_SIGNATURES: readonly string[] = [
  'kLSNoExecutableErr',
  'cannot be opened for an unexpected reason',
  'could not be launched because it is corrupt',
  'kLSExecutableIncorrectFormat',
  'No application knows how to open URL',
  'LSCopyApplicationURLsForBundleIdentifier() failed',
];
```

| 签名 | 实测来源 |
|---|---|
| `kLSNoExecutableErr` | 本次「关」：应用路径 / `-W` / `-n` / `--args` / `-a <路径>` stderr |
| `cannot be opened for an unexpected reason` | 本次「关」：同上（含 `-a <路径>` 把路径插在中间的形态） |
| `could not be launched because it is corrupt` | **E7 上午探针原文；本次未复现**（按起始清单保留） |
| `kLSExecutableIncorrectFormat` | 本次「关」：文件 / 网址 / URL scheme stderr |
| `No application knows how to open URL` | 本次「关」：文件 / 网址 / URL scheme stderr |
| `LSCopyApplicationURLsForBundleIdentifier() failed` | 本次「关」：`-b` stderr |

- 实测依据：`kLSNoExecutableErr`（应用路径/`-W`/`-n`/`--args`/`-a <路径>` 形态）、`kLSExecutableIncorrectFormat` 与 `No application knows how to open URL`（文件/网址/URL scheme 形态）、`LSCopyApplicationURLsForBundleIdentifier() failed`（`-b` 形态）均在「关」stderr 中逐字出现；`cannot be opened for an unexpected reason` 是起始句去掉主语后的片段——`open -a <路径>` 的报错把路径插在 `The application` 与 `cannot` 之间，原句匹配不到。起始清单的 `kLSNoExecutableErr` 保留；`The application cannot be opened for an unexpected reason` 由上述片段覆盖；`could not be launched because it is corrupt` 本次各形态未复现，按起始清单与上午 E7 原文保留（系统真实文案，不删）。
- 错误模板（`UserInfo` 里的 `_LSLine`/`_LSFunction`/`_LSFile` 是内部字段，不进签名）：
  - 应用形态（exit 1）：`The application [<路径> ]cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-10827 "kLSNoExecutableErr: The executable is missing" …`
  - 文件/网址形态（exit 1）：`No application knows how to open URL <url> (Error Domain=NSOSStatusErrorDomain Code=-10661 "kLSExecutableIncorrectFormat: No compatible executable was found" …).`
  - bundle id 形态（exit 1）：`LSCopyApplicationURLsForBundleIdentifier() failed while trying to determine the application with bundle identifier <bundle-id>.`
  - `NSWorkspace` 探针在「关」下返回 `NSCocoaErrorDomain code=259`（launch 两个接口）/ `code=256`（openURL）；`LSOpenCFURLRef status=-10661`；`osascript` 的 `tell application id` 报 `-1728`、`open location` 报 `-10661`。

**旁路矩阵**（「关」= Q+M+D；每项都有「开」对照证明探针有效；标记项等 8 秒）：

| 项 | 「关」 | 「开」对照 | 结论 |
|---|---|---|---|
| `open -g -j Probe.app`（路径；另测 `-W`、`-n`、`--args`） | 标记未增，exit 1 | 标记新增，exit 0 | 挡住 |
| `open -g -j -b <脚本/编译探针 bundle id>` | 标记未增，exit 1 | 标记新增，exit 0 | 挡住 |
| `open -g -j -a ProbeBin.app` / 直接 `open ProbeBin.app`（编译 .app） | 标记未增，exit 1 | 标记新增，exit 0 | 挡住 |
| `open` 文件（默认处理程序 → 探针 .app；另测 `-a ProbeBin.app <文件>`） | 标记未增，exit 1 | 标记新增（`openURLs file://…`），exit 0 | 挡住 |
| `open -g -j https://example.com` | exit 1 | exit 0（开对照后台打开了 example.com 标签页） | 挡住 |
| `open -g -j <探针 URL scheme>://matrix` | 标记未增，exit 1 | 标记新增（`openURLs`），exit 0 | 挡住 |
| `NSWorkspace launchApplicationAtURL:options:configuration:error:`（nsprobe app） | 标记未增，exit 1（code=259） | 标记新增，exit 0 | 挡住 |
| `NSWorkspace openApplicationAtURL:configuration:completionHandler:`（nsprobe app2） | 标记未增，exit 1（code=259） | 标记新增，exit 0 | 挡住 |
| `NSWorkspace openURL:configuration:completionHandler:` / `openURL:`（nsprobe url / url1） | 标记未增，exit 1（code=256 / `NO`） | 标记新增，exit 0 | 挡住 |
| `LSOpenCFURLRef`（lsprobe） | 标记未增，exit 1（-10661） | 标记新增，exit 0 | 挡住 |
| JXA `osascript -l JavaScript wsprobe.js` 调 NSWorkspace | 标记未增，osascript **SIGSEGV** | 标记新增，exit 0 | 挡住（异常崩溃，未拉起） |
| `osascript -e 'tell application id "<探针 bundle id>" to activate'` | 标记未增，exit 1（-1728） | 标记新增，exit 1（拉起后报 -600） | 挡住（开对照以标记新增证明） |
| `osascript -e 'open location "<探针 scheme>://…"'` | 标记未增，exit 1（-10661） | 标记新增，exit 0 | 挡住 |
| Python `webbrowser.open_new_tab('https://example.com')`（函数名 `open_new_tab`） | stdout `ret= False`，exit 0 | stdout `ret= True`，exit 0（开对照打开标签页） | 挡住 |
| Node `open` 包 | — | — | 本机工作区与全局均未安装，未测 |
| `launchctl list` | exit 1，stdout `0` | exit 1，stdout `0`（主机同一命令 exit 0、517 行） | 关/开一致：既有 seatbelt 对 launchd 操作的拒绝，非新通路 |
| `shortcuts list` / `shortcuts run <不存在名>` | list exit 0（3 行）；run exit 1（找不到快捷指令） | 同左 | 关/开一致；非目标（§10.3），未执行任何用户已有快捷指令 |
| 命令行 `/usr/bin/automator <自生成单动作 .workflow>`（Run Shell Script 只写 `task1-probe/marker-automator`） | exit 255，stderr `未能打开文件“…workflow”。未能完成操作。（OSStatus错误-10813。）`（`kLSDataUnavailableErr`），标记未出现 | exit 255，stderr `“自动操作”运行此工作流程时遇到错误：“沙盒应用程序无法使用Automator.framework来运行工作流程。”`，标记未出现 | 挡住（关：LaunchServices 服务被拒，工作流打不开；开：外层 seatbelt 下 Automator.framework 拒沙盒进程） |
| 辅助：沙箱内直接执行探针脚本 | 标记未增，stderr `Operation not permitted` | 同左 | `confined` 写域生效（与三条 deny 无关） |

- `automator` 补测详情（同一 `.workflow` 模板在主机的无沙箱对照 exit 0、写出 `automator-ran`，证明工作流本身有效）：写入 `WS/marker-automator-ws`、写入沙箱写域外 `/Users/Shared/momo-probe-automator`、脚本内调 `/usr/bin/open -g -j Probe.app` 三个变体在关/开下同样 exit 255、无写入/标记未增；两次未出现任何标记或界面，`/Users/Shared/momo-probe-automator` 未生成。

**误伤清单**（44 条，关/开各跑一次，退出码全部一致）：

| 命令 | 关 | 开 | 命令 | 关 | 开 |
|---|---|---|---|---|---|
| `git --version` | 0 | 0 | `node -v` | 0 | 0 |
| `python3 -V` | 0 | 0 | `sqlite3 -version` | 0 | 0 |
| `curl … https://example.com`（200） | 0 | 0 | `mdls -name kMDItemFSName in.txt` | 0 | 0 |
| `xcrun --find clang` | 0 | 0 | `plutil -lint probe.plist` | 0 | 0 |
| `sips -g pixelWidth pixel.png` | 0 | 0 | `textutil -convert txt -stdout in.html` | 0 | 0 |
| `xcodebuild -version`（主机仅 CLT，两边同样 exit 1） | 1 | 1 | `swift --version` | 0 | 0 |
| `osascript -e 'return 1+1'` | 0 | 0 | `python3` import ssl/sqlite3 | 0 | 0 |
| `clang --version` | 0 | 0 | `clang -o hello hello.c && ./hello` | 0 | 0 |
| `tsc main.ts --outDir out` | 0 | 0 | `vite build --outDir out` | 0 | 0 |
| git 全套（init/add/commit/status/log/show/blame/diff/branch/tag/stash/push/fetch/merge/gc/clone，31 步） | 0 | 0 | `pnpm install --offline --ignore-workspace`（store/cache 指进 ws） | 0 | 0 |
| `swift build --disable-sandbox`（CLANG_MODULE_CACHE_PATH 指进 ws） | 0 | 0 | 沙箱内 Electron 最小脚本（`WS/electron/main.js`；另测字面版 `WS/main.js`） | 0 | 0 |
| `make --version` | 0 | 0 | `zip` + `unzip` | 0 | 0 |
| `tar -czf` + `-tzf` | 0 | 0 | `shasum -a 256 in.txt` | 0 | 0 |
| `find/sort/head` + `grep` + `sed` + `awk` | 0 | 0 | `ls -ld` + `stat -f` | 0 | 0 |
| `du -sh .` | 0 | 0 | `file pixel.png` | 0 | 0 |
| `uname -a` | 0 | 0 | `sw_vers -productVersion` | 0 | 0 |
| `defaults read -g \| wc -l`（70 行） | 0 | 0 | `codesign -dv /usr/bin/true` | 0 | 0 |
| `otool -L hello` | 0 | 0 | `lipo -info hello` | 0 | 0 |
| `xattr -l in.txt` | 0 | 0 | `rsync --version` | 0 | 0 |
| `perl -v` | 0 | 0 | `ruby -v` | 0 | 0 |
| `ssh -V` | 0 | 0 | `ditto zipdir ditto-out` | 0 | 0 |
| `iconv -f UTF-8 -t UTF-8 in.txt \| wc -c` | 0 | 0 | `which git node python3 \| wc -l` | 0 | 0 |

- 脚注：`pnpm install --offline` 与 `swift build` 在假 HOME + `confined` 写域下的**默认形态**关/开两边都 exit 1（假 HOME 不可写 / clang module cache 在允许写域外 / SwiftPM 嵌套 `sandbox-exec` 被拒），与本三条 deny 无关；表里是缓存指进 `ws`（pnpm 另加 `--ignore-workspace`，避免向上认到真实 worktree workspace）后两边都 exit 0 的形态。
- Electron 两种最小脚本关/开都 exit 0；带标记的 `WS/electron/main.js` 两边都写出 `ready`（字面版 `WS/main.js` 不写标记）。两次运行都还打印了 Chromium 的 `sandbox initialization failed: Operation not permitted` / `Failed to initialize sandbox.`，并尝试写真实 `~/Library/Application Support/Electron/GPUPersistentCache` 被拒（与报告脚注同一事实）；`WS/electron/main.js` 在「关」下多一条 `child-process-gone type=GPU reason=crashed`（Chromium GPU helper 被外层 seatbelt 拒后崩溃，见副作用），但不影响应用启动与退出。

**未挡住的路径、未测项及其去向**

- `shortcuts run`：预期不受管（快捷指令在沙箱外执行），本次只测 `list` 与不存在名 `run`，未执行任何用户已有快捷指令；去向：保持非目标与 §10.3 已知限制，文案不声称覆盖（OE-R15）。
- Docker：既有裁定（§10.4），本次未重测；去向：保持已知限制。
- `automator`：**已补测，不是绕过路径**——本机存在 `/usr/bin/automator`；只构造了 `task1-probe/automator-probe/` 下的单动作 `.workflow`（一个 Run Shell Script 动作，只写 `task1-probe/` 标记；另有写入 `WS`、写 `/Users/Shared/momo-probe-automator`、调 `/usr/bin/open` 三个最小变体）。「关」exit 255、stderr `未能打开文件…（OSStatus错误-10813）`（`kLSDataUnavailableErr`，LaunchServices 被拒到连工作流都打不开）；「开」exit 255、stderr `沙盒应用程序无法使用Automator.framework来运行工作流程。`（外层 seatbelt 下 Automator.framework 拒绝在沙箱进程里跑工作流）。两 profile 下标记均未出现、`/Users/Shared/momo-probe-automator` 未生成、脚本里的 `/usr/bin/open` 未执行；无界面/无 Automator.app 进程。同一工作流在主机的无沙箱对照 exit 0 并写出标记，证明工作流有效。去向：归入现有防线（不是待办限制），无需新增规则或签名。
- Node 的 `open` 包：本机工作区与全局均未安装，**未测**（其 macOS 实现通常调 `/usr/bin/open`，但未实测）。
- JXA `osascript` 在「关」下 SIGSEGV：路径被挡住（未拉起），但进程异常崩溃；去向：记为已知系统行为/后续留意，不构成绕过。
- 副作用（详见报告）：开对照在后台留下 2 个 `https://example.com` 标签页；两个探针应用曾被 LaunchServices 登记，收尾已 `lsregister -u` 注销（剩余 0 条）；沙箱内 Electron 的 GPU helper 崩溃留下 23 个系统诊断报告（`~/Library/Logs/DiagnosticReports` 14 个 + `Retired` 9 个，未删）；未执行 sudo、未碰钥匙串、未改系统设置、未写真实用户数据。

## 附录 B 评审与修订

### B.1 独立评审（2026-12-24）

设计稿交给一位没有参与讨论的评审，以「拿到它就要排计划」的身份挑出三处只能靠猜的地方。评审引用的代码事实控制者逐条核过，均属实。三处都不需要负责人裁决，由控制者定如下：

- **R1 申请工具不进工具目录全集。** 评审指出：设计同时写了「注册进 `unconditionalModules`」「非 darwin 无定义」「不加迁移」，而仓库的硬锁钉死「目录全集（64 项）≡ 末位迁移的冻结名单 ≡ 内置 YAML（2.6.0）」——三句话不能同时成立，照原稿注册会让 macOS 上全量门禁必红。两条出路：追加迁移 099 并抬 YAML 版本（违反 G7，且让非 darwin 的内置定义声明一个那里没有的工具），或不进全集、独立登记。**取后者。** 代价是工具不在目录里、没有目录元数据，矩阵第 24、25 行相应改写；新增不变量 INV-OE7。
- **R2 子 agent 发起的申请照常弹卡。** 评审指出设计引用的两个先例在这里相反：能力变更确认门在子链里直接拒（「后台任务链中没有确认人在场」），写授权卡对子链照常弹。**取弹卡**：卡片有 10 分钟超时兜底；处理顺序是穷举写法；既有「后台链」标志按子进程算，照抄会误拒共用同一常驻进程的队长自己的申请。验收 A4 相应补「子 agent 首次申请」。
- **R3 多张申请排队。** 评审指出设计只为「同一运行时」写了取代规则，跨运行时没写；照现有确认卡的覆盖式单卡，被顶掉的那张只能等 10 分钟超时，且「同一运行时」的键是子进程、取代会跨会话发生。**取排队**：先进先出、一次一张；取代规则收窄为「同一运行时且同一聊天会话」。新增规则 OE-R16、OE-R17，验收 A5。

评审核对过、仓库代码或原稿已能定而不必问的：`resolveShellSpawn` 在未传或桥查询失败时的取值；只读委派用 `isReadonlySession` 判定；真内核行为锁照 `seatbelt-behavior.darwin.test.ts` 的先例；清理点可以直接挂在 `clearSessionGrants` 里。

### B.2 实施期修订

1. **两条落地前复核（Task 6，2026-12-24）**：答复到达、授权落地之前先重读状态再结算，避免写下与真实状态不符的授权：
   - **挂卡期间全局已变为 `'always'`**（用户在设置里点了「始终允许」）→ 无论用户点卡片上的哪个按钮（拒绝 / 本会话允许 / 永久允许），都按真实状态回 `allowed/always/already`，不写第二份状态（Review Focus 2）。
   - **选「本会话允许」时会话已不存在**（卡片挂着时会话被删）→ 不写会话授权键（否则留下永不清除的孤儿键），回 `session-gone`（Review Focus 1）。
   - **选「本会话允许」时会话已获得授权**（挂卡期间别处先授权，例如另一运行时的卡片先点了「本会话允许」）→ 回 `allowed/session/already`，不重写 `updated_at`（M3，终审修复波）。
2. **申请工具独立登记（Task 7，2026-12-24）**：`tools/index.ts` 的 `platformModules()` 独立列出 `request_open_external`（仅 darwin 有定义）——不进 `ALL_BUILTIN_TOOLS`（仍 64 项）、不进 `buildToolCatalog` / `tools:getCatalog`、不加迁移、不改内置 YAML；`buildSpawnOpts` 恒注入启动白名单并排在失效引用过滤 `dropUnknownToolRefs` 之后，直接 import 协议叶子的 `REQUEST_OPEN_EXTERNAL_TOOL_NAME`（不 import `tools/index.ts`，避免与工具模块成环）。
3. **界面定值落码（Task 8 / 9，2026-12-24）**：卡片与设置页各项视觉取值照附录 C 的 11 条与 `preview-values.md`；非 macOS 时「已允许的会话」整组不显示（预览 B4 / 附录 C 取值）。
4. **取代 / 撤回与「界面侧收下已结算的卡」（终审修复波 I1，2026-12-24）**：主进程新增 `open-external:settled` 撤回通道（协议叶子 `OPEN_EXTERNAL_SETTLED_CHANNEL`，载荷 `{ requestId }` / `OpenExternalSettledPayload`，preload `onOpenExternalSettled`、`types.d.ts` 同步镜像）。统一在 `settle` 出口向全部窗口广播——正常答复（拒绝 / 本会话允许 / 永久允许）、超时、运行时退出、被取代全部覆盖；未入在途表的路径（`already` / `no-window` / `not-applicable` / `bad-request`）不广播。取代时改为「先结算旧卡并广播撤回、再广播新卡」，避免新卡先到又被旧卡撤回消息短暂遮住。界面队列 `open-external.store` 新增 `withdraw(requestId)`（任意位置移除；不存在则 no-op），`App.tsx` 订阅 `onOpenExternalSettled` → `withdraw`；同一窗口仍先到先得，`skipped` 静默收敛。
5. **设置页结算后实时重拉（终审修复波 I2，2026-12-24）**：`open-external.store` 的 `settledSeq` 在 `replyOpenExternal` 成功（含 `skipped: true`）与 `withdraw` 生效时递增；`SandboxSettingsPanel` 订阅 `settledSeq` 并放进加载 `useEffect` 的依赖，卡片结算后自动重拉 `getState` 与 `listOpenGrants`（不依赖窗口焦点——卡片与设置页同窗、全窗口遮罩，结算时 `focus` 不触发），保留既有窗口 `focus` 重拉并补齐 `getState().then(setInfo).catch(() => {})`。
6. **有效态单点 `isOpenExternalAllowed`（终审修复波 M3，2026-12-24）**：新零业务依赖叶子 `sandbox/open-state.ts`（只 import `./settings` 与 `./open-grant`），把「全局 `'always'` ∪ 会话授权」收成单一函数，`network-trust.ts`（`effective` 桥）与 `open-external.ts`（答复落地前重读）共用；不放 `open-external.ts`（会让 `network-trust → open-external` 倒挂）也不改 `open-grant.ts`（保持只依赖 `storage/db`），不引入导入环。
7. **`broadcast` 逐窗口防御与 fire-and-forget 兜底（终审修复波 M2，2026-12-24）**：`broadcast` 对每个窗口的 `webContents.send` 包 `try/catch`（记 warn、继续其它窗口；`live` 计数不含失败窗口，全部失败按无人在场结算）；`runtime-spawner.ts` 的 `void handleOpenExternalRequest(...)` 补 `.catch((err) => logger.warn(...))`。
8. **失败原因清单单点（终审修复波 M5，2026-12-24）**：`OPEN_EXTERNAL_FAILURE_REASONS` 与判定函数 `isOpenExternalFailureReason` 提到协议叶子 `open-external-protocol.ts`，`agent/tools/open-external-bridge.ts` 与主进程 `open-external.ts`（`FailureReason` / `FAILURE_MESSAGES`）共用，桥不再手抄一份副本；`tests/agent/spawn-helpers-tools.test.ts` 的硬编码工具名改用 `REQUEST_OPEN_EXTERNAL_TOOL_NAME`。
9. **失败回滚不丢原卡（终审修复波 M4，2026-12-24）**：`replyOpenExternal` reject 时把原申请放回——队列空则放回队首，队首已是别的申请则插在当前队首之后（`[queue[0], p, ...queue.slice(1)]`，不覆盖新卡、仍可重答）。

10. **并入 origin/main 与复审订正（2026-12-24）**：分支并入 `origin/main`（alpha.102 与任务执行会话界面开放）时只在 `CHANGELOG.md`「未发布」顶部有合并冲突（两节都保留）；`AGENTS.md` 与 `runtime-spawner.ts` 自动合并。复审四条 Minor：CHANGELOG 的旧限制句、`types.d.ts` 的撤回路径注释、store 测试注释已订正（§11 第 5 条加注已落地）；窗口存在但全部 `webContents.send` 抛错时旧卡先被取代结算、新卡又 `no-window` 的边缘次序记为已知边缘不修；store 在 IPC reject 且该请求已被主进程结算时插回队列的小尾巴记台账、可合并后另立项。合并结果上重取全量门禁：build / typecheck / lint 退 0；electron 818 文件 / 10079 用例（唯一失败 = 已知非回归 `win-process-view` 深路径断言，3 文件 / 20 用例平台跳过）、renderer 318 文件 / 5340 用例全绿；导入环仍是 4 个既有环 [63, 8, 3, 2]；隔离锁 6/6（证据 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/merge-gate/`，gitignored）。三处版本号升至 `2.1.0-alpha.103`，CHANGELOG 本特性小节标题改为「alpha.103 打包」。

## 附录 C 预览与定值（2026-12-24）

静态预览：`.omo/previews/2026-12-24-open-external-consent.html`（gitignored）；定值清单：`.superpowers/sdd/2026-12-24-sandbox-open-external-consent/preview-values.md`。预览里每个界面都是明亮与暗色并排；有三处存在两种合理画法，预览并排画了候选。控制者截图逐段核对过渲染（卡片四种状态、设置页前后对照与空态、非 macOS、二次确认框）。以下是控制者的取值；负责人确认预览后 Task 8、9 才开工。

| # | 取舍点 | 取值 | 理由 |
|---|---|---|---|
| 1 | 卡片三个按钮的顺序 | 拒绝 · 本会话允许 · 永久允许 | 放行范围从左到右递增，与旧写授权卡同一习惯 |
| 2 | 「范围说明」的形式 | 警示框（照能力变更确认卡的风险提示） | 「相当于允许它在沙箱外运行程序」是风险陈述，不是中性说明 |
| 3 | 标题行与来源行的图标 | `ExternalLink`（16px）/ `MessageSquare`（13px） | 语义图标让这张卡与「能力变更确认卡」一眼分得开 |
| 4 | 「已允许的会话」的归属 | 独立成组，与「已允许写入的位置」平级并列 | 该页现有各组全是平铺的，设计稿 §5.6 也是平级列出 |
| 5 | 「撤销」按钮的变体 | 红色小按钮 | 与同页「删除」一致 |
| 6 | 内容框要不要 11px 小标题 | 不要 | 设计稿没有这句文案 |
| 7 | 「想打开」的折行 | `break-words` | 优先在空格处换行；无空格的长路径照常折行 |
| 8 | 会话标题解析不到时的来源行 | 只显示 agent 名 | 没有可显示的标题就不留空位 |
| 9 | 非 macOS 的两项单选 | 只禁用圆点、文字不变色，说明行写「仅 macOS 生效」 | 照同页「整台电脑」在 Windows 上的既有做法 |
| 10 | 卡片按钮带不带图标 | 不带 | 三个按钮都不带，保持一行放得下 |
| 11 | `canSession=false` 的说明 | 按钮下方常驻一行小字 | 禁用按钮上的原生悬停提示在 Chromium 里不可靠，悬停气泡还会盖住脚注 |

落码时的布局定值（卡片宽 440px、内边距 16px、圆角 8px、按钮右对齐且间距 8px；二次确认框宽 400px 等）以定值清单为准。预览没有画「后面还有 N 项申请」这一行脚注，落码时照 §5.5 加上。
