# 系统托盘 · 关闭到托盘 · 通知闪烁 设计

日期：2026-12-29 ｜ 状态：待负责人确认 ｜ 分支：未建（随特性分支 `feat/system-tray` 提交）

**取舍一句话**：「托盘住主进程、在事件源头接线；关闭按钮按设置三选一、缺省问一次；窗口只藏不销毁；agent 等你、或会话安静下来才闪，看一眼就停。」

## 1. 背景与意图

### 1.1 负责人的诉求（2026-12-29）

- 为 Momo Studio 加一个系统托盘。
- 会话里有任何通知时，托盘图标闪烁。
- 点窗口关闭按钮：第一次询问「退出还是缩回托盘」，带勾选可永久记住。
- 托盘右键菜单暂时只放「退出」。

为什么：把窗口收起来不打断后台正在跑的 agent，有事再被叫回来；同时避免在 Windows 上误触关闭按钮把整场工作杀掉。

### 1.2 今天的实现（读码结论）

- **关闭按钮**：`electron/src/main/window.ts` 的 `win.on('close')` 只保存窗口状态；窗口销毁后 `main/index.ts` 的 `window-all-closed` 在非 darwin 平台直接 `app.quit()` → `before-quit` 退出序列（停运行时 / 插件服务 / hub / OAuth 扫描 / 文件索引 / win32 进程清扫，`quit-sequence.ts`）→ 二次 `app.quit()` → `will-quit` 关 FileIo。**Windows / Linux 上点关闭 = 立刻停掉所有在跑的 agent，没有任何提示。**
- **macOS**：关窗后应用留在 Dock，但 `app.on('activate')` 是 `createMainWindow()` **重建**窗口并重接浏览器子系统——界面状态（未保存的编辑器分片等）丢失。
- **单实例**：`second-instance` 只聚焦「可见」窗口（`find((w) => w.isVisible())`，找不到直接 return）。
- **没有托盘、没有系统通知、没有 dock badge、没有闪烁机制**（`electron/src` 内 grep `Tray|setBadge|flashFrame|new Notification|setSkipTaskbar|app.dock` 零命中）。
- **「通知」没有统一定义**。最接近的是「注意力」：主进程 `aggregateAttention(workspaceId)`（`task/human.ipc.handlers.ts`）按工作空间聚合每会话 `{ waiting, submitted, executorSubmitted, failed, cycleOpen }`，渲染层 `RoomList` 据此画徽标与「待处理」分区。它只算落 `human_requests` 表的请求，只按**当前工作空间**取数，只在渲染层消费——**不落表的三类阻断卡不在里面**（见 1.3）。
- **周期只在队长派发子 agent 时才开**（`router-service.ts` `maintainCycleAnchor`）。单 agent 快速会话、队长不派发直接答复的回合，**没有周期**。

### 1.3 相关信号在主进程的落点

| 信号 | 主进程单点 | 现状 |
|---|---|---|
| 人工请求落行（授权卡 / 提问 / 手动操作 / 验收单） | `task/lifecycle-runs.ts` `emitHumanChanged`（`kind: 'inserted'`） | 单函数 sink（`setHumanChangedSink`，`registerHumanIpc` 注册推渲染层；测试 teardown 置 null） |
| 任务 run 状态变化 | `task/lifecycle-runs.ts` `emitRunChanged` | 同上（`setTaskRunChangedSink`） |
| **扩权确认卡**（`install_skill` / 改能力等，`requestAgentOpConfirm`） | `agent/agent-op-confirm.ts:61`，广播后在 `:71` 登记 | 无 sink；`CONFIRM_WAIT_MS` 10 分钟超时即按拒绝收敛 |
| **打开外部应用申请卡** | `sandbox/open-external.ts:395` 广播、`:400` `registerOpenExternalPending` | 无 sink；10 分钟超时即拒 |
| **浏览器信任卡 / 释放等待卡** | `browser/ipc.ts` `createBrowserPushHooks().pushNotice`（`kind: 'trust-request' \| 'agent-waiting-release'`，与死信 toast 共用 `browser:notice`） | 无 sink；信任卡 `TRUST_WAIT_TIMEOUT_MS` 3 分钟超时即失败 |
| **队长回合的空闲边沿** | `agent/router-service.ts` `onPmIdle`（`:3199`）→ `closeOrRemindOnIdle`（`:3251`） | leader 门 → 预算耗尽挂起 → 回执 / 人工答复叫起 → 强制收尾 → 闭合判定；只有周期会话会走到 `endCycle` |
| 周期闭合 | `agent/cycle-lifecycle.ts` `endCycle` | 本设计**不在这里接**（见 5.2） |

`executeTask` 的调用点只有 `router-service.ts`（三处）、`task/resume.ts`、`task/dispatcher.ts`——自动命名 / 记忆提取 / 压缩等后台调用不经过它，也就不会触发 `onIdle` 空闲边沿。

## 2. 目标 · 非目标 · 反目标

### 2.1 目标

1. 应用运行期间托盘常驻图标：macOS 菜单栏 / Windows 任务栏通知区 / Linux 状态项（取决于桌面环境的 app indicator 支持）。
2. **通知口径**（负责人 2026-12-29 选定「需要你处理 + 一轮做完了」；两类各指什么由本设计定义，见 5.2）：
   - **需要你处理 = agent 在等你**：主进程里任何「agent 的下一步被挡住、只有用户能放行」的申请弹出的那一刻，不论它落不落 `human_requests`。
   - **一轮做完了 = 会话安静下来**：队长的回合收尾后没有新回合被叫起、没有周期开着、没有在途链——单 agent 会话与多 agent 会话同一口径。
   - 窗口不在前台时到达 → 托盘图标闪烁；用户看过即停。
3. Windows / Linux：关闭按钮按「关闭窗口时」设置行动——**每次询问（缺省）/ 缩回托盘 / 退出应用**；询问卡带「记住我的选择，不再询问」。
4. 缩回托盘 = 窗口隐藏 + 任务栏按钮消失，agent 照常运行；可从托盘左键、再次启动应用、（macOS）Dock 图标恢复，恢复后界面状态原样。（内嵌浏览器页面在窗口隐藏期间受后台节流，与今天的最小化相同——见 §6。）
5. 托盘右键菜单：「退出 Momo Studio」→ 走既有退出序列。
6. 「关闭窗口时」可在设置里改回。
7. macOS：关闭按钮不询问，直接隐藏（应用留 Dock），菜单栏图标负责闪烁。
8. 关闭询问卡在**任何界面状态**下都能应答（引导向导、工作空间必填页、全部标签关闭的面板、启动未完成时），窗口被最小化或遮挡时点关闭，先把窗口带到前台再问。

### 2.2 非目标

- 不做 OS 级系统通知 / dock badge（提示分级 spec 2026-09-15 的非目标与路线图项，本设计不碰）。
- 不做未读计数 / 数字角标。
- 托盘菜单暂不含「打开主窗口」「通知列表」等——负责人口头「暂时只放退出」。
- 不改最小化按钮行为（仍进任务栏）。
- 不改退出序列本身（`quit-sequence.ts` 一行不动）。
- 不改内嵌浏览器在窗口隐藏 / 最小化时的后台节流行为（§6）。
- 不做托盘周边功能（开机自启、语言、检查更新等）。

### 2.3 反目标（做出来就是错的）

- 托盘逻辑依赖渲染层：界面藏进托盘 / 卡住 / 重载时，闪烁与退出必须照常工作。
- 用定时查库代替事件接线。
- 「需要你处理」只接侧栏「待处理」那几类、漏掉不落 `human_requests` 的阻断卡——窗口缩进托盘后 agent 发起 `install_skill`，白等 10 分钟被拒而托盘不闪，正是这个功能要解决的场景。
- 把「一轮做完了」等同于周期闭合——单 agent 快速会话不开周期，最常见的会话类型做完永远不闪。
- 把用户自己按「停止」造成的收尾当成通知。
- 缩回托盘时销毁窗口再重建（丢界面状态、要走浏览器子系统重接线）。
- 在退出、系统关机 / 注销路径上弹询问或拦截关闭。
- 用系统原生 `dialog.showMessageBox` 代替应用内卡片（负责人已确认应用内版式）。
- 给 `Tray` 模块引入 runtime 子进程可达的静态依赖；新增静态导入环。

## 3. 约束（来自代码库）

- Electron 44.9；三平台经 `scripts/package-{mac,win,linux}.mjs` 打包（G1–G5 门禁）。`electron/build/` 是安装包图标目录、**不进应用包**；运行时资源走 `extraResources`（先例：`resources/agents|fonts|skills`）。
- 主进程模块测试纪律：可测模块不静态 import `electron`（先例：`quit-sequence.ts` 零 electron 依赖；`agent-op-confirm.ts` / `open-external.ts` 经 `loadElectronApis` 惰性取用）。主进程专属模块不得被 `agent/tools/` 下的子进程工具模块直接导入（`runtime-child-electron-isolation` 锁）。
- 静态导入环门禁：`electron/tests/scripts/import-cycle-lock.test.ts`——新模块不得入环。`router-service.ts` / `lifecycle-runs.ts` / `browser/ipc.ts` 等属于既有环（大环 38 个成员）的可能性很高：托盘与关闭模块只能**单向 import** 它们的监听口函数，且只被装配根（`main/index.ts`、`window.ts`、`window-ipc.ts`）引用。`router-service.ts` 给外部接事件用的既有手法是模块级间接（`setRunnerIdleHandler` / `setAgentStopHandler`），本设计沿用。
- UI 纪律：v2.1 设计系统 token、lucide 16 / 1.75、`components/ui` 原子组件；阻断确认走 Tier A 居中卡（spec 2026-09-15 §4.2：遮罩由需要强注意力的卡自带、定位层 `pointer-events-none`、卡 `pointer-events-auto` 且自带 `-translate-x/y-1/2`、锚点与层不得带 transform）；P1 变更先过静态预览门禁。
- `CenterPromptLayer` 只挂在 `App.tsx` 的 MainShell 分支；`renderer/src/main.tsx` 只渲染 `<App />`。`App.tsx` 的另外三个分支（引导向导 / `WorkspaceGate` / 全部标签关闭面板）都带 `TitleBar`，其关闭钮一律 `ipc.window.close()`。
- IPC 契约：`renderer/src/ipc/types.d.ts` 镜像 + `electron/src/preload/index.ts`（三层 `../../../` 引用），改接口两个 workspace 都要 typecheck。
- 单实例锁：`second-instance` 现只聚焦可见窗口；`activate` 现在「有窗口就 return」。

## 4. 方案比较

负责人把「怎么做」交给设计者裁定（2026-12-29：「glm5.4 做规划」）。

### 4.1 托盘与信号接线

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **甲 · 主进程托盘控制器 + 事件源加监听口** | 新增独立托盘模块管图标 / 闪烁 / 菜单；在「申请弹出」与「会话安静」的既有单点旁各加一个「可追加监听」的口子，托盘在那里接 | 要改五个既有模块（各加一个监听口，见 5.2）；多一条界面往返（关闭询问） | **选定** |
| 乙 · 界面驱动 | 界面已订阅这些事件、也算好了「待处理」，由它告诉托盘「该闪了」 | 窗口藏进托盘后界面处于后台（计时器被节流、重载时状态归零），托盘恰恰要在用户不看窗口时可靠工作；界面的「待处理」只算当前工作空间、且不含不落表的三类卡 | 否 |
| 丙 · 主进程定时查库 | 每隔几秒对所有工作空间 `aggregateAttention` | 「安静下来」是瞬间事件，查库只能靠前后对比猜；不落表的卡根本查不到；平白多一份周期负载 | 否 |

### 4.2 关闭询问的呈现

| 方案 | 代价 | 结论 |
|---|---|---|
| **Tier A 形态的居中卡，挂在应用根层**（自带遮罩；定位几何与 `CenterPromptLayer` 同一套） | 要新写一张卡 + 一个小 store + 一个根层宿主 | **选定**——项目把阻断确认都归到这一形态；挂在根层才够得着向导等界面（§3），且不动 `App.tsx` 的分支与其测试锁 |
| 把卡放进 `CenterPromptLayer`（MainShell 分支） | 另外三个分支与启动未完成时没有人能应答——Windows 缺省 `ask` 下，存量用户首次启动就在向导里，关闭钮会「点不动」 | 否 |
| `ui/Dialog` | 视口居中而非安全区居中（浏览器侧栏展开时可能被原生视图盖住一角）；与「阻断确认走 Tier A」的分级不一致 | 否 |
| 原生 `dialog.showMessageBox`（带 checkbox） | 零界面改动、渲染层崩了也能弹；但与应用设计语言不一致，负责人确认的是应用内版式 | 否 |
| 主进程超时兜底（无人应答则按缩回托盘 / 退出处理） | 用户还在犹豫时窗口被藏掉或退出 | 否 |
| 销毁窗口 + 从托盘重建 | 丢界面状态；要走 `activate` 那套浏览器子系统重接线 | 否 |

### 4.3 「缩回托盘」的窗口语义

选定「只隐藏、不销毁」（`hide()`），理由：恢复零成本、界面状态原样、不碰浏览器子系统挂载面。代价：窗口对象常驻内存（本就如此——应用运行期间渲染层一直活着）。

## 5. 详细设计

### 5.1 模块与装配（建议拆分，实现者可调）

```
electron/src/main/tray/tray-attention.ts   纯状态机（零 electron）：有没有没看过的通知、闪不闪、定时器经注入
electron/src/main/tray/tray-controller.ts  Electron 适配：Tray 创建 / 图标切换 / 菜单 / 点击 / 焦点确认；端口注入
electron/src/main/tray/tray-icons.ts       图标文件路径解析（packaged / dev）与 nativeImage 加载
electron/src/main/tray/tray-signals.ts     把六路信号接到 attention.notify（含过滤）；返回断开函数
electron/src/main/close-behavior.ts        关闭决策表（纯函数）+ close 拦截协调器 + 显示 / 隐藏窗口的唯一实现
electron/resources/tray/*.png              托盘图标（经 extraResources 进包）
electron/build/tray/*.svg                  图标矢量源（不进包）
electron/scripts/gen-tray-icons.mjs         SVG → PNG 生成脚本（用仓库自己的 Electron 离屏渲染）
renderer/src/components/notices/ClosePromptCard.tsx   关闭询问卡（Tier A 形态）
renderer/src/components/notices/ClosePromptHost.tsx   根层宿主：定位层 + 订阅 + 卡
renderer/src/stores/close-prompt.store.ts             卡的状态
```

- 装配根是 `main/index.ts`：主窗口创建之后创建托盘 → `connectTraySignals(tray)`；`window.ts` 的 `createMainWindow` 末尾挂关闭行为（`activate` 的重建路径自动覆盖）；`window-ipc.ts` 注册 `window:resolveClose`。
- 托盘控制器**不缓存窗口引用**：每次操作现取主窗口（`window-ipc.ts` 的 `getWin` 懒查同法），窗口重建后不需重接线。
- Electron API 经端口注入 / 惰性取用，纯逻辑在 `electron` 为空的单测环境可跑。

### 5.2 通知信号接线

#### 5.2.1 需要你处理（agent 在等你）——五路

| # | 事件源 | 过滤 | 为什么算 |
|---|---|---|---|
| 1 | `emitHumanChanged`（`lifecycle-runs.ts`） | `kind === 'inserted'` | 四类人工请求插入都经这里；`answered` / `expired` 不算 |
| 2 | `emitRunChanged`（`lifecycle-runs.ts`） | `status ∈ { failed, submitted }` 且任务 `origin !== 'dispatch'` | 任务失败 / 待验收要人看；派发链不是看板任务，由队长消化（与 `aggregateAttention` 跳过 `dispatch` 同口径）。`submitted` 与验收单插入会各到一次，通知是布尔态、重复无害 |
| 3 | `requestAgentOpConfirm`（`agent-op-confirm.ts`） | 卡确实弹出（`winCount > 0`）、登记进 `pending` 之后 | 不落 `human_requests`；10 分钟不处置即拒 |
| 4 | 打开外部应用申请（`sandbox/open-external.ts`） | 卡确实弹出（`live > 0`）、`registerOpenExternalPending` 之后 | 不落 `human_requests`；10 分钟不处置即拒 |
| 5 | 浏览器通知漏斗 `createBrowserPushHooks().pushNotice`（`browser/ipc.ts`） | `kind ∈ { 'trust-request', 'agent-waiting-release' }` | 不落 `human_requests`；信任卡 3 分钟不处置即失败。其余 kind 是死信 toast，不算 |

只接「申请弹出」那一刻，不接各自的结算 / 超时出口——托盘是布尔态、靠用户看来熄灭，不需要知道申请后来怎样收场。

#### 5.2.2 一轮做完了（会话安静边沿）——一路

**定义**：该会话 leader 的回合收尾后，没有新回合被叫起、没有周期开着、没有在途链。

**接法**：`router-service.ts` 加一个模块级 sink（`setSessionQuietSink(fn | null)`，与 `setRunnerIdleHandler` / `setAgentStopHandler` 同款间接——避免构造期环）与发射函数 `notifySessionQuiet(sessionId, kind)`；`closeOrRemindOnIdle` 改为返回结果字符串。发射点全部在 `onPmIdle` 里：

| `onPmIdle` 走到 | 结果 | 是否通知 |
|---|---|---|
| 0. 非 leader 的空闲边沿（子 agent 流收尾） | 返回 | 否 |
| 1. `forcedExit && finishReason === 'budget_exhausted'` → 挂起 | `budget_exhausted` | **是**（会话不在 `stoppedSessions` 时）——agent 预算用尽停下了，要人看 |
| 2. 回执投递叫起了回合 | 返回 | 否——还有回合在跑 |
| 2.5 人工答复排队项叫起了回合 | 返回 | 否 |
| 3. 其它强制收尾（出错 / 被中断 / 循环检测终止 / 崩溃） | `forced` | **是**，除非会话在 `stoppedSessions`（用户自己按的停止，`stopAll` 打的标记） |
| 4. `closeOrRemindOnIdle` → `no-cycle`（没有开放周期——单 agent 会话 / 不派发的回合 / 已被硬超时闭合） | `done` | **是** |
| 4. → `closed`（本次 `natural` 闭合，含落交接行后的闭合） | `done` | **是** |
| 4. → `waiting`（仍有在途链） | — | 否——等链落定后的那次边沿 |
| 4. → `reminded`（首次收尾提醒，叫起了回合） | — | 否——那一回合的边沿再判 |

- `endCycle`（`cycle-lifecycle.ts`）**不加监听口**：硬超时闭合之后的收尾回合仍会回到 `onPmIdle`，落 `no-cycle` → 通知；`user` 闭合走 `stopAll`，不经过这张表。周期会话与单 agent 会话由同一个 sink 覆盖。
- `stoppedSessions` 的既有清除点不变（新周期开启 / 用户下次发消息 / 销毁）。
- sink 调用包在 try/catch 里只 warn——空闲边沿是收尾路径，监听方异常不得打断它。
- 测试清扫：`__resetIdleEdgeStateForTest` 一并置空 sink。

#### 5.2.3 监听口的形状（五处同款）

- 每处新增 `add<X>Listener(fn): () => void`（返回退订函数），在既有单点之后逐个调用监听器；**每个监听器单独 try/catch、异常只 warn**——托盘出错不得打断申请登记、卡广播、回合收尾这些主路径。
- `lifecycle-runs.ts`：既有 `set*Sink` 语义一字不变（渲染层推送、子进程转发、测试 teardown 都不受影响）；子进程侧监听器集恒空，零负担。
- 各模块提供测试清扫函数（清空监听器集）。

#### 5.2.4 为什么不复用 attention 查询

`aggregateAttention` 是按工作空间的电平查询，没有「刚发生」的边沿，查不到不落表的三类卡，也覆盖不了「安静下来」；而上表的六路源头正是这些信号的出生点，接在源头即覆盖全部工作空间、全部会话类型。

### 5.3 闪烁状态机（`tray-attention.ts`）

```
状态：unseen: boolean · blinking: boolean · phase: 0 | 1

notify(info)                窗口有焦点 → 丢弃（用户正看着）；否则 unseen = true，未在闪则 startBlink()
ack()                       （窗口获得焦点 / 点托盘）unseen = false → stopBlink()
startBlink()                blinking = true，setImage(高亮)，phase = 0，setInterval(toggle, 600ms)
toggle()                    phase 翻转，setImage(phase ? 常态 : 高亮)
stopBlink()                 clearInterval，blinking = false，setImage(常态)
reset()                     stopBlink + unseen = false（退出 / 销毁）
```

- `BLINK_INTERVAL_MS = 600`。高亮态是**另一张图**（不是空图）：图标消失再出现像故障，交替两张图才像「在闪」。
- `info` 只用于日志（来源类别 + 会话 id，能拿到就带），不参与判定——通知是布尔态。
- 定时器经注入的调度端口创建，真实定时器 `unref()`（仓库纪律：定时器不得单独保活进程，`registerHumanIpc` 同款）。
- 「窗口有焦点」= 主窗口 `isFocused()`（隐藏 / 最小化的窗口不可能有焦点，一个判据盖三种情况）。判定时机：`notify` 时现问端口；另订阅应用级 `browser-window-focus`（任意窗口获得焦点都触发，不需要按窗口重挂；只认主窗口）→ `ack()`。
- 闪烁期间再来通知：已经在闪，无动作。
- 应用开始退出 → `reset()` + `tray.destroy()`。

### 5.4 托盘交互

- Tooltip：`Momo Studio`。
- **左键**（三平台）：显示主窗口并聚焦 + `ack()`。
- **右键 → 菜单**：只有「退出 Momo Studio」→ `app.quit()` → `before-quit` → 既有退出序列。不另加确认（与今天的退出一致；正在跑的 agent 一并停下）。
  - Windows / Linux：`tray.setContextMenu(menu)`，右键自动弹出、左键走 `click` 事件。
  - macOS：不常驻 `setContextMenu`（会让左键也弹菜单、收不到 `click`），在 `right-click` 事件里 `popUpContextMenu(menu)`。实现时核实 Electron 44 的实际行为，若常驻菜单不影响 `click` 则取更简单的写法。菜单项可用 `role: 'quit'` 拿到标准的退出项与快捷键显示。
- 托盘创建失败（`new Tray()` 抛错）：记 warn，关闭行为按「今天的行为」处理（见 5.6 决策表），设置页不因此改写。

### 5.5 图标资源

- 现有 `electron/build/icon.png` 是带底板、发光节点的「M」，16px 下不可辨——托盘必须单独出图。
- 新增 `electron/resources/tray/`（`package.json` 的 `build.extraResources` 加一项 `from: ./resources/tray, to: tray`，与 agents / fonts / skills 并列）：

| 文件 | 用途 | 规格 |
|---|---|---|
| `tray-template.png` / `@2x` | macOS 常态 | template 图（纯黑 + alpha），16×16 与 32×32 |
| `tray-alert-template.png` / `@2x` | macOS 高亮态 | 同一字形的实心变体 |
| `tray.png` / `@2x` | Windows / Linux 常态 | 单色强调色字形，16×16 与 32×32 |
| `tray-alert.png` / `@2x` | Windows / Linux 高亮态 | 同一字形的另一种填色 / 加点 |

- 字形：应用图标母题（节点 + 连线构成的 M）的极简版，在 16px 下轮廓可辨。矢量源 `electron/build/tray/*.svg` 是单一真相源；`electron/scripts/gen-tray-icons.mjs` 用仓库自己的 Electron（离屏 `BrowserWindow` 渲染 SVG → `capturePage().toPNG()`）产出 PNG——不引入新的栅格化依赖（本机无 sharp / rsvg / PIL，`canvas` 原生模块在 mac 上编不了）。PNG 入库，打包不需要生成步骤。
- 路径解析单点在 `tray-icons.ts`：`app.isPackaged ? path.join(process.resourcesPath, 'tray', <name>) : path.join(__dirname, '..', '..', '..', 'resources', 'tray', <name>)`——模块住在 `src/main/tray/`，比 `window.ts` 深一层，所以要三层 `..`（先例 `resolveBuiltinSkillsDir`；初稿误写成两层，实施期由实现者查出订正，2026-12-29）；`nativeImage.createFromPath`（同目录 `@2x` 约定自动挂 2x 表示）。
- 字形与四态的实际样子走静态预览（§5.9）。

### 5.6 关闭行为（`close-behavior.ts`）

**设置**：`GlobalSettings.closeBehavior?: 'ask' | 'tray' | 'quit'`（缺省 `undefined` = `'ask'`，读侧透传、由解析函数归一；非法值归 `'ask'`）。electron `settings/crud.ts` 与 renderer `types.d.ts` 两处镜像同改。

**决策表**（`resolveCloseAction`，纯函数）：

| 平台 | `closeBehavior` | 托盘 | 结果 |
|---|---|---|---|
| darwin | 任意 | 任意 | `hide`（不询问——今天就是「留在 Dock」） |
| 其它 | `tray` | 可用 | `hide` |
| 其它 | `quit` | 任意 | `quit` |
| 其它 | `ask` / 缺省 | 可用 | `prompt` |
| 其它 | 任意 | 创建失败 | `quit`（今天的行为；不让窗口藏到一个不存在的图标后面） |

**拦截**：

- `win.on('close')`：先照旧 `saveWindowState`；`allowClose` 为真 → 放行；否则 `preventDefault()` + 按决策表行动。
- `allowClose` 置位：`before-quit`（含被既有退出处理器 `preventDefault` 的那一次——退出序列进行中用户再点关闭不该被问）；`query-session-end`（Windows 关机 / 注销；只置位、不 preventDefault）。
- `quit` → 延后一拍 `app.quit()`（不在 `close` 事件回调里同步重入）。
- `prompt` → **先把窗口带到前台**（最小化则还原、`show`、`focus`——卡是给人看的，窗口藏在任务栏里发了等于没发）→ `requestId` 自增 → `webContents.send('window:closeRequested', { requestId })`。**重复点关闭 = 再发一个新 `requestId`**（渲染层覆盖旧卡），不忽略——否则渲染层重载 / 丢消息后关闭按钮会「点不动」。`webContents` 已崩溃 / 已销毁 → 降级 `hide` + warn（非破坏性；用户可从托盘找回窗口）。
- `ipcMain.handle('window:resolveClose')`：形状校验（`action ∈ { tray, quit, cancel }`、`remember` 布尔、`requestId` 数字，非法抛中文错误）；`requestId` 不匹配当前待答复项 → `{ ok: false }`、零副作用；匹配 → 清待答复项；`remember && action !== 'cancel'` → `updateGlobalSettings({ closeBehavior: action })`；然后执行——`tray` → `hideToTray`，`quit` → `app.quit()`，`cancel` → 无。

**显示 / 隐藏的唯一实现**（所有路径共用，不许各写一份）：

- `hideToTray(win)`：`win.hide()`；非 darwin 再 `win.setSkipTaskbar(true)`（顺序与 Windows 上的实际效果在实机核实）。
- `bringToFront(win)`：最小化则先还原 → `win.show()` → 非 darwin `setSkipTaskbar(false)` → `win.focus()`；macOS 需显式把应用带到前台（状态栏项的点击不自动激活应用）——实施为 `tray-electron.ts` 的 `bringToFrontActivated(win)`：`bringToFront` 之后 darwin 再 `app.focus({ steal: true })`（验收缺陷 D1 的修复：`bringToFront` 本身不激活应用，窗口出现但键盘输入不可达）。

**改接 `bringToFront` 的四条路径**：托盘左键；发关闭询问之前；`second-instance`（不再只找「可见」窗口——找到未销毁的主窗口就带到前台，没有才安静返回）；`activate`（macOS Dock 点击：有窗口〔含隐藏〕→ 带到前台；没有窗口 → 现有重建路径不变）。其中托盘左键 / `second-instance` / `activate` 三条恢复路径统一经 `bringToFrontActivated`（见上——darwin 激活）；发关闭询问之前仍直接走 `bringToFront`（用户点关闭时应用本就在前台）。

`window-all-closed` 处理器保留不动（兜底）。`settings:updateGlobal` handler 对 `closeBehavior` 做枚举校验：非法值抛中文错误、零写入（放在调用 `updateGlobalSettings` 之前；渲染层是信任边界外）。

### 5.7 关闭询问卡（渲染层）

- **挂载**：`renderer/src/main.tsx` 把 `<ClosePromptHost />` 渲染为 `<App />` 的兄弟节点（`React.StrictMode` 内）。宿主自带一个**不带 testid 的定位层**——几何与 `CenterPromptLayer` 一致（`useSafeArea()` 算中心；锚点 0×0 无 transform，卡自带 `-translate-x/y-1/2`；层 `pointer-events-none`、卡 `pointer-events-auto`），遵守其头注的几何约束。不用 `CenterPromptLayer` 本体是为了不复制它的 testid（`App.test.tsx` 用 `getByTestId('center-prompt-layer')` 取唯一元素）。`CenterPromptLayer` 与 `App.tsx` 的分支结构零改动。
- **订阅**：宿主顶层一次性 `ipc.window.onCloseRequested((e) => store.receive(e.requestId))`。
- **卡** `ClosePromptCard`：自带遮罩（`OVERLAY_CLASS`，与 `ui/Dialog` 同源）；`role="alertdialog" aria-modal="true" aria-label="关闭 Momo Studio"`；挂载即聚焦（`AgentOpConfirmCard` 同款，`tabIndex={-1}`）。
- **状态** `renderer/src/stores/close-prompt.store.ts`（zustand，仓库既有模式）：`{ requestId, remember, receive(id), setRemember(v), resolve(action) }`；`receive` 覆盖旧 `requestId`；`resolve` 调 `ipc.window.resolveClose({ requestId, action, remember })` 后清空本地态（invoke 失败只 `console.warn`，用户再点一次关闭即可）。
- **版式**（负责人 2026-12-29 确认）：

```
┌────────────────────────────────────────┐
│ 关闭 Momo Studio？                     │  ← 标题行
│                                        │
│        [ 退出应用 ]   [ 缩回托盘 ]      │  ← 主体区居中；「缩回托盘」是主按钮、在右
│                                        │
│ ☐ 记住我的选择，不再询问                │  ← 左下角一行（ui/Checkbox，带 label）
└────────────────────────────────────────┘
```

- 「退出应用」`secondary`、「缩回托盘」`primary`（误触主按钮不会杀掉正在跑的 agent）；定值（卡宽、间距、字号）进预览。
- Esc / 点遮罩 = 取消 → `resolve('cancel')`（窗口不动、不写设置）。Esc 处理写在卡内（Tier A 卡没有 `Dialog` 的内建 Esc）。
- 组件不做平台判断：macOS 主进程不发 `closeRequested`，卡自然不出现。

### 5.8 设置项

- 「设置 → 外观」新增一行「关闭窗口时」`Segmented`：`每次询问` / `缩回托盘` / `退出应用`，下带一句说明「缩回托盘后应用继续在后台运行，可从托盘图标恢复窗口」。
- 读：`ipc.settings.getGlobal()` 的 `closeBehavior ?? 'ask'`；写：`ipc.settings.updateGlobal({ closeBehavior })`。
- darwin 下不渲染这一行（`ipc.system.getPlatform() === 'darwin'`；macOS 的关闭行为固定为隐藏）。
- 放进「外观」是因为它是现在最接近「应用外壳」的一页；负责人可在预览时改主意单开「通用」页。

### 5.9 静态预览门禁（P1）

`.omo/previews/2026-12-29-system-tray.html`，负责人确认后才实现：

1. 关闭询问卡：浅色 / 深色两主题。
2. 托盘字形四态：常态 / 高亮 ×（macOS template 在浅色 / 深色菜单栏上的效果、Windows 彩色版在浅 / 深任务栏上的效果），每组并排 1x / 2x。
3. 设置页「外观」新增行（浅 / 深）。

### 5.10 消费面矩阵（计划阶段展开到 `.omo/feature-matrices/`）

| 面 | Windows | Linux | macOS |
|---|---|---|---|
| 标题栏关闭按钮 / Alt+F4 / 任务栏右键「关闭窗口」 | 决策表 | 决策表 | 直接隐藏 |
| 在引导向导 / `WorkspaceGate` / 全部标签关闭面板 / 启动未完成时点关闭 | 询问（卡挂根层） | 询问（卡挂根层） | 直接隐藏 |
| 窗口最小化或被遮挡时从任务栏关闭 | 先带到前台再询问 | 先带到前台再询问 | 直接隐藏 |
| 托盘菜单「退出」 / ⌘Q | 退出序列 | 退出序列 | 退出序列 |
| 系统关机 / 注销 | 不拦截（`query-session-end`） | 不经窗口 `close`（会话管理器直接结束进程） | — |
| 恢复窗口：托盘左键 / 再次启动应用 / Dock 点击 | ✔ | ✔ | ✔ |
| 设置「关闭窗口时」 | 显示 | 显示 | 不显示 |
| 通知闪烁 | 任务栏通知区图标 | 状态项（依赖桌面环境） | 菜单栏图标 |
| 通知信号源：五路「agent 在等你」+ 一路「安静边沿」 | 全平台同一套主进程接线 | 同 | 同 |
| 存量用户（无 `closeBehavior` 键） | 首次关闭询问 | 首次关闭询问 | 行为同今天（改为隐藏而非销毁） |

### 5.11 测试

**主进程**（`electron/tests/tray/`、`electron/tests/close-behavior.test.ts`，经 `scripts/test.mjs`）：

1. `tray-attention.test.ts`（fake timers）：无焦点时 `notify` → 进入闪烁、`setImage` 每 600ms 在常态 / 高亮间交替；有焦点时 `notify` → 不闪；`ack` → 停止并回常态；再次 `notify` 重新开始；闪烁中再来通知无副作用；`reset` 清定时器；真实定时器 `unref`。
2. 监听口单测（五个模块各一组）：申请确实弹出时通知、没弹（无可用窗口被立即拒绝）不通知；`inserted` 通知而 `answered` / `expired` 不通知；`failed` / `submitted` 通知而 `dispatch` 来源与其余状态不通知；`trust-request` / `agent-waiting-release` 通知而死信 kind 不通知；增删退订；**异常隔离**（监听器抛错时既有 sink / 卡广播 / 申请登记照常、发射不抛）；测试清扫函数。
3. 安静边沿（`router-service` 的 `onPmIdle`，逐行对应 5.2.2 的表）：单 agent 会话回合结束 → `done`；周期会话 `natural` 闭合 → `done`；硬超时闭合后的收尾回合 → `done`；在途链未落定 → 不发；回执 / 人工答复叫起回合 → 不发；首次收尾提醒 → 不发；非 leader 边沿 → 不发；`stopAll`（用户停止）后的强制收尾 → 不发；循环检测终止 / 出错的强制收尾 → `forced`；预算耗尽 → `budget_exhausted`；sink 抛错不打断收尾；`__resetIdleEdgeStateForTest` 置空 sink。
4. `tray-signals.test.ts`：六路各一条端到端（事件 → `notify`，带过滤），断开连接后不再通知。
5. `close-behavior.test.ts`：决策表全分支（平台 × 设置 × 托盘可用）；`allowClose` 在 `before-quit` / `query-session-end` 后为真；`prompt` 之前窗口被带到前台（最小化 → 还原 → 聚焦的调用序列）；待答复期间重复关闭发新 `requestId`；`resolveClose` 三种 `action` 的副作用与 `remember` 落库（`cancel` 不落库；`requestId` 不匹配零副作用）；渲染层崩溃降级 `hide`；`hideToTray` / `bringToFront` 的调用序列。
6. `window:resolveClose` 形状校验；`settings:updateGlobal` 对 `closeBehavior` 的枚举校验（非法值零写入）。
7. 图标资源锁：`electron/resources/tray/` 八个 PNG 存在、PNG 签名与尺寸（16 / 32）。
8. 导入环锁与 runtime 子进程隔离锁自动覆盖（新模块不得入环、不得进子进程图）。

**渲染层**（贴源 `*.test.tsx`）：

9. `ClosePromptCard.test.tsx`：收到 `closeRequested` 才渲染；两个按钮各回传正确载荷；勾选进 `remember`；Esc / 遮罩 = `cancel`；挂载聚焦；类名契约（遮罩引用 `OVERLAY_CLASS`、按钮居中、勾选框左下——jsdom 量不了布局，只锁类名）。
10. `ClosePromptHost.test.tsx`：不依赖 `App`——单独渲染宿主即可收到 `closeRequested` 并显示卡；定位层不带 `center-prompt-layer` testid。
11. `close-prompt.store.test.ts`：`receive` 覆盖旧 `requestId`、`resolve` 清态。
12. `AppearanceSettings.test.tsx`：新增行的读写、darwin 不渲染。
13. preload ↔ `types.d.ts` 镜像契约（`onCloseRequested` / `resolveClose`）；`App.test.tsx` 既有锁零改动。

**App 级验收**（`momo-acceptance`：隔离实例 + mock 模型 + 构建产物直启）：

14. 首次关闭弹卡 → 三种选择的结局；勾选后设置落库、再关不问；设置页改回「每次询问」。
15. 在引导向导界面点关闭 → 弹卡可应答（隔离实例从空库起，天然落在向导里）。
16. 窗口最小化后从任务栏关闭 → 窗口先回到前台再弹卡。
17. 缩回托盘后 agent 继续跑，六路信号逐路触发闪烁（mock 模型触发：授权卡 / 提问、任务失败与待验收、`install_skill` 扩权确认、`request_open_external`、浏览器信任卡；单 agent 快速会话一轮做完；多 agent 会话周期闭合）；点托盘或切回窗口 → 停。
18. 缩回后再次启动应用 → 窗口恢复、界面状态原样（未保存的编辑器内容仍在）。
19. 缩回托盘期间 agent 操作内嵌浏览器（导航 / 截图 / 点击）——**观察项**：与最小化时对照，记录是否有可见异常（§6）。
20. 托盘右键「退出」→ 退出序列完整走完（main.log 顺序）、无孤儿进程。
21. 回归：macOS 关闭按钮直接隐藏、Dock 点击恢复；⌘Q 不弹卡。

原生托盘的图标 / 闪烁 / 菜单无法经 CDP 驱动：以菜单栏截图（1x / 2x、深浅外观）与 main.log 为证据。Windows 实机（任务栏按钮消失与恢复、关机不被拦截、高 DPI 图标）待负责人复验。

## 6. 已知限制与取舍

- 通知在窗口有焦点时到达即视为已读（不闪）：用户在看 A 会话时 B 会话做完不会闪，靠侧栏。
- 闪烁停止条件是「窗口获得焦点或点托盘」，不是逐条已读。
- 会话安静边沿按会话计，不区分会话类型：后台定时 / 循环任务每轮做完都会闪——负责人已知并接受；后续可按会话类型排除。首次收尾提醒叫起的那一轮不单独算，等它收尾。带未决链落交接行后的 `closed`（d 分支）同样通知一次，其例外回执可能随即叫起新回合（R-25 ③）。
- 通知只接「申请弹出」，不跟踪申请的收场：申请超时被拒 / 失败后不会因此再闪（任务失败会经第 2 路闪）。
- **内嵌浏览器在窗口隐藏期间受后台节流**（rAF 停、定时器变慢，挂在窗口上的浏览器视图一起隐藏）——与今天的窗口最小化同款，仓库里没有任何地方关 `backgroundThrottling`。agent 的其它工具不受影响。隐藏视图上的 `capturePage` 行为已实机核实（验收第 19 条，T19 n-a(partial)：失焦态导航 + 截图成功、产物 133KB；最小化对照因 D2 不可用）。若验收发现问题，可选的后续是给主窗口或浏览器视图关节流（改 `browser/view-factory.ts`，有耗电代价），不在本设计范围。
- 托盘菜单只有「退出」；没有通知列表 / 计数 / 「打开主窗口」项。
- Linux：托盘能否显示取决于桌面环境的 app indicator 支持（GNOME 默认没有）；`new Tray()` 不抛错但图标不出现时，窗口缩回后靠重新启动应用恢复。未在 Linux 实机验证。
- Windows 关机 / 注销路径（`query-session-end`）只会在 macOS 上写单测，未在 Windows 实机验证。
- 退出（托盘菜单 / 关闭卡选「退出应用」）会停掉所有在跑的 agent，不另加确认——与今天的退出一致。
- 渲染层崩溃时点关闭会直接缩回托盘（不询问）——非破坏性降级。
- `second-instance` 与 `activate` 的行为有意变更：原来不可见窗口不抢焦点 → 现在隐藏的主窗口会被带到前台。
- **D2（`win.hide()` 首轮验收中途失效）未定性**：首轮 14:19 起 `hide()` / `minimize()` / `toggleMaximize()` 同时失去外部效果、主进程零告警；干净 profile 定点复验 6 轮（含启动后约 15 分 41 秒）+ 跨一次重启 8 次缩回 0 失效、零告警 → 「干净环境未复现、疑似首轮环境因素、未定性」（报告 `.omo/qa-reports/2026-12-29-system-tray/report.md` §4 D2 与复验报告「D2 定性结论」；两个 profile 保留）。
- **SIGTERM 触发的退出在 macOS 上不收口（main 既有，本设计不引入也不修）**：SIGTERM 后日志停在「RouterService 已销毁」不退（SIGKILL 兜底）——主检出 main 的现有构建同样复现；主线程空闲在事件循环；⌘Q / 退出卡 / Apple 事件的 `app.quit()` 路径正常。另行立项候选。
- **原生托盘的视觉与交互无法在无权限的验收装置上取证**：屏幕录制 / 辅助功能权限未授予终端进程时，托盘图标视觉、闪烁、右键菜单、左键点击都不可机器取证（macOS 隔离验收上这三类判 blocked）——需在授权环境真机目视。

## 7. 文档与收尾（计划里落任务）

- `AGENTS.md`：项目概述加一条；「架构关键点」加「系统托盘与关闭行为」一条（含六路信号源的单点与「安静边沿」的定义）；关键文档两行；实施期发现的陷阱回填「常见陷阱」。
- `CHANGELOG.md` 研发账本条目。
- 消费面矩阵 `.omo/feature-matrices/2026-12-29-system-tray.md`（§5.10 展开）；执行台账 `.superpowers/sdd/2026-12-29-system-tray/progress.md`。
- 版本号不动（合入时 alpha +1 由负责人定）。
- 本设计与计划在特性分支上随首个提交入库。

## 8. 分工（负责人 2026-12-29 指定）

- 规划、代码审查：glm-5.4（控制者）。
- 写代码、写测试：glm-5.3 flash（`zhipuai-coding-plan/glm-5.3-flash`）子代理。
- 执行方式：子代理驱动开发。

## 9. 留给实现者

- Tray 在 Electron 44 各平台的点击 / 菜单 API 细节（macOS 是否常驻 `setContextMenu`）；`setSkipTaskbar` 与 `show` / `hide` 的调用顺序；`app.focus` 在 macOS 恢复窗口时的必要性。
- 图标字形的具体绘制（SVG）与生成脚本实现；卡的定值以预览确认为准。
- 模块拆分粒度与命名（§5.1 是建议）；各监听口与 sink 的确切函数名。
- `closeOrRemindOnIdle` 返回值的命名；单测夹具形态（fake timers、假 Tray / 窗口端口）。

## 10. 待负责人

- ~~静态预览确认（卡 / 字形四态 / 设置行）~~——已完成（2026-12-29 负责人确认，预览定值收进附录 B）。
- Windows / Linux 实机复验：任务栏按钮消失与恢复、关机 / 注销不被拦截（`query-session-end` / `session-end` 真实触发序）、高 DPI 图标、关闭询问卡全流程——macOS 验收用 `MOMO_CLOSE_DECISION_PLATFORM=win32` 覆盖（附录 C1）。
- 托盘图标 / 闪烁 / 右键菜单 / 左键恢复的真机目视（验收终端无屏幕录制 / 辅助功能权限，首轮 T17-闪烁 / T20、复验 RC5 均 blocked）；**Dock 点击（`activate` 路径）真机未验**（同属 AX 不可达，首轮 T21 亦 blocked；与 second-instance 共用 `bringToFrontActivated`，单测有 darwin 两条锁）；**Windows 关机时退出序列是否在系统窗口内走完**（既有 `before-quit` 处理器恒 `preventDefault` 并跑最长 15 秒序列，若 Electron 把 WM_ENDSESSION 路由进 `before-quit` 可能被系统判为阻止关机——main 既有，Windows 实机看 main.log）。
- D2 归因：在首轮环境（或注销重登 / 重启机器）对首轮 profile 复跑一次「关闭 → 缩回托盘」（干净环境复验未复现，见 §6）。
- SIGTERM 退出不收口（main 既有，另行立项候选）——见 §6。
- 「一轮做完了」是否排除定时任务会话（后续）。
- 内嵌浏览器的后台节流是否要关——验收第 19 条已做（失焦态导航 + 截图无可见异常，最小化对照不可用），仍留负责人定。
- 打包态：托盘图标资源进包已核（2026-12-29 `package-mac.mjs --no-build`——`Contents/Resources/tray/` 八个文件齐全，与 `fonts` / `skills` 并列）；**打包态下托盘实际显示未验**（没有启动过打包产物）；同一次出包的门禁 **G4 失败**——包内 asar 缺 `@node-rs/jieba-darwin-arm64`（`@node-rs/jieba` 的可选原生绑定；记忆分词模块，与本设计无关；两检出的 pnpm 布局与 store 内容相同、主检出 12-12 的旧 asar 含该绑定），CI `build.yml` 用同一脚本——发版前核。

## 附录 A · Builder Check 修订（2026-12-29）

设计稿初稿经一个全新上下文的评审（只问「实现者得靠猜、猜错会出事」的地方）提出四条，逐条核对代码后裁定如下。前三条是对初稿的实质修订，初稿的相关表述已就地改掉。

- **A1 「需要你处理」扩到五路**。初稿只接 `emitHumanChanged` / `emitRunChanged`，自称「与侧栏待处理同口径」——字面自洽，但 `aggregateAttention` 本身就不含不落 `human_requests` 的三类阻断卡（扩权确认 / 打开外部应用 / 浏览器信任与释放）。窗口缩进托盘后 agent 发起 `install_skill` 会白等 10 分钟被拒而托盘不闪，正是托盘要解决的场景。裁定：口径改为「agent 在等你」，五路全接（§5.2.1）；反目标相应改写（§2.3）。只接「申请弹出」，不接各路的结算 / 超时出口。
- **A2 「一轮做完了」改为「会话安静边沿」**。初稿把它等同于 `endCycle`，而周期只在队长派发子 agent 时开（`maintainCycleAnchor`）——单 agent 快速会话、不派发的回合永远不闪，与负责人选定的「agent 从收到指令到停下来交还的那一刻也算」不符。裁定：在 `router-service.ts` `onPmIdle` 加一个模块级 sink，按 §5.2.2 的表发射；`cycle-lifecycle.ts` 不加监听口；用户自己按的停止（`stoppedSessions`）不通知。
- **A3 关闭询问卡挂到应用根层**。初稿把卡放进 `CenterPromptLayer`，而它只挂在 `App.tsx` 的 MainShell 分支——向导 / `WorkspaceGate` / 全部标签关闭面板 / 启动未完成时点关闭会发出 `closeRequested` 却无人能应答；窗口最小化时从任务栏关闭，卡发了也没人看见。裁定：`main.tsx` 渲染根层宿主（§5.7），`App.tsx` 零改动；发卡前先把窗口带到前台（§5.6）；不采用「主进程超时兜底」（用户还在犹豫时窗口会被藏掉）。
- **A4 内嵌浏览器的后台节流：先接受**。窗口 `hide()` 后挂在它上面的浏览器视图一起隐藏并进入后台节流（与最小化同款），初稿「应用与 agent 照常运行」的措辞过满。裁定：不改节流行为，目标 4 的措辞改准、§6 记为已知限制，验收加观察项（第 19 条）；是否关节流留待验收之后由负责人定。

## 附录 B · 预览定值（负责人 2026-12-29 确认）

预览文件：`.omo/previews/2026-12-29-system-tray.html`（gitignored）。落码时按 `momo-ui-preview-rules` 的「预览定值对照纪律」逐项核对（grep 代码 + 真实 App `getComputedStyle` 抽查），全打勾再做整体截图比对。

### B.1 关闭询问卡

- 宿主定位层：与 `CenterPromptLayer` 同一套几何——`useSafeArea()` 算中心、锚点 0×0 且无 transform、卡自带 `-translate-x/y-1/2`；层 `pointer-events-none fixed inset-0 z-50`；遮罩引用 `OVERLAY_CLASS`（`ui/Dialog` 同源）。宿主层不带 `center-prompt-layer` testid。
- 卡壳：`w-[420px]`，`rounded-lg border border-subtle bg-canvas p-4 shadow-2xl`，**`z-50`**（遮罩 `OVERLAY_CLASS` 自带 `z-50`，卡与它是同一层叠上下文里的兄弟——卡须同级且 DOM 在后才能盖在遮罩上；自绘遮罩的先例 `Dialog` / `AgentOpConfirmCard` / `OpenExternalRequestCard` 的卡壳都带；2026-12-29 实施期评审查出漏项后补录）；`role="alertdialog" aria-modal="true" aria-label="关闭 Momo Studio"`、`tabIndex={-1}`。
- 标题：`text-sm font-semibold text-primary`，文案「关闭 Momo Studio？」。
- 按钮行：`mt-4 flex justify-center gap-2`（flex 默认 `stretch`，两按钮自然等高，不需要显式处理）；左「退出应用」`variant="secondary"`，右「缩回托盘」`variant="primary"`，均为 `Button` 的 md 尺寸（`px-4 py-2 text-[13px] rounded-md font-medium`）。
- 勾选行：`mt-4`、左对齐；`Checkbox` 带 `label="记住我的选择，不再询问"`（16×16、圆角 4、`border-strong` / `bg-surface-2`，选中态 `accent-500` + Check 12 / 2.5），初始未选中。
- Esc / 点遮罩 = 取消（`resolve('cancel')`，窗口不动、不写设置）。

### B.2 托盘图标（16×16 viewBox）

- 常态（线框）：路径 `M3.5 13 V3 L8 8.5 L12.5 3 V13`，`stroke-width 1.75`、圆头圆角、无填充；节点圆 `(8, 8.5) r=1.6` 实心。
- 高亮（实心徽标）：圆角方 `x=1.5 y=1.5 w=13 h=13 rx=3.5` 填充，M 路径以 `stroke-width 2`（圆头圆角）经 `<mask>` 镂空，不带节点。
- macOS template：前景 `#000000`——`tray-template.png` / `tray-alert-template.png`，`setTemplateImage(true)`，由系统按菜单栏深浅自动反色。
- Windows / Linux：前景 `#5E6AD2`（= `--accent-500` 的 `rgb(94 106 210)`）——`tray.png` / `tray-alert.png`。
- 闪烁 = 常态与高亮两张图每 600ms 交替。尺寸：1x 16×16，`@2x` 32×32。

### B.3 设置 → 外观 新增行

- 位置：现有「主题模式」行下方。
- 行：`flex items-center gap-4`；标签 `text-sm text-secondary`「关闭窗口时」；`Segmented`（`aria-label="关闭窗口时"`）三个选项 `每次询问` / `缩回托盘` / `退出应用`。
- 说明：`text-xs text-tertiary`「缩回托盘后应用继续在后台运行，可从托盘图标恢复窗口」（不带句号）。
- darwin 不渲染这一行。

### B.4 非定值

- 预览里菜单栏 / 任务栏的底色是 OS 环境的近似，不是设计定值。
- 预览文件自身的两处文字残留（旧图注「条高 48 ≈ Win11 真实任务栏」、死规则 `figure`）**已清理**（2026-12-29 收尾任务 Task 17 删除，不影响任何定值）。

## 附录 C · 实施期修订（2026-12-29，子代理驱动执行期的裁定）

执行台账在 `.superpowers/sdd/2026-12-29-system-tray/progress.md`（gitignored），这里是会改变读者理解的条目；正文未逐一改写的以本附录为准。

- **C1 仅验收用的决策平台覆盖（台账 R-9）**：`close-behavior.ts` 加 `resolveCloseDecisionPlatform(value, fallback)` 与 `CloseBehaviorDeps.decisionPlatform?`——环境变量 `MOMO_CLOSE_DECISION_PLATFORM`（`'win32' | 'linux' | 'darwin'`，非法 / 缺省回落真实平台）只作 `resolveCloseAction` 的 `platform` 输入，显隐窗口的平台分支仍用真实平台。为什么：macOS 上关闭恒隐藏、询问卡永远不出现，没有它整个关闭询问流程在交给 Windows 负责人之前零真机验证（§5.11 第 14–16 条在 darwin 上恒不可达）。
- **C2 关机闩挂主窗口、双事件（R-18 / R-19）**：`query-session-end` 在 Electron 44 是 `BaseWindow` 级事件（`app` 没有会话结束事件），§5.6「`query-session-end`」挂在 `window.ts` 的主窗口上，并同时挂不可阻止的 `session-end`，各自只调 `markAppQuitting()`（只置位、不 `preventDefault`）。**新增已知限制**：`query-session-end` 可被用户取消而 `markAppQuitting` 不可逆——关机被取消后本次会话剩余时间里关闭拦截退化为今天的行为（关闭 = 真关闭）；Electron 在 WM_ENDSESSION 之后是否再经 `close` 事件没有把握，Windows 实机复验归负责人。
- **C3 先算决策、再拦截（R-14）**：`handleWindowClose` 先在 `try` 里算 `resolveCloseAction`，抛错（`getGlobalSettings` 对坏 JSON 会抛）→ warn 并放行（= 今天的行为），算出决策后才 `preventDefault()`。§5.6「否则 `preventDefault()` + 按决策表行动」的内部顺序以此为准。
- **C4 托盘创建失败后整体 no-op（R-16 / R-17）**：`createTrayController` 返回 `available === false` 时，`notify` / `showWindow` / 再次 `destroy` 共用同一早退谓词——不推进状态机、不建定时器。§5.3 的 `notify` 在托盘不可用时无事可做。
- **C5 询问卡的层叠与连点（R-20）**：卡壳 `z-50`（见附录 B.1）；`close-prompt.store.resolve` 先清态再发 IPC，连点只发一次。**新增已知限制**：Esc 次序与经 `createPortal(…, document.body)` 挂 body 末尾的 `ui/Dialog`——开着 `Dialog` 时触发关闭询问（Alt+F4），关闭卡在弹窗后面、Esc 先关下层弹窗；验收加一条观察项。
- **C6 `closeBehavior` 不随 hub 镜像同步（R-10）**：按设备 / 平台的设置，不进 `hub/mirror-applier.ts` 的 `PREFS_KEYS`（有源码读取型锁）；`getGlobalSettings()` 有行分支显式透传该键（否则其它写者的读改写合并会抹掉它）。
- **C7 监听口用共享助手承载（R-1）**：§5.2.3「五处同款」的监听器集逻辑由只依赖 logger 的叶子 `util/listener-set.ts` 承载，各模块仍导出各自命名的 `add*Listener`。
- **C8 图标目录的 dev 路径是三层 `..`（R-11）**：见 §5.5 订正。
- **C9 产品代码不迁就测试桩（R-21）**：设置行的平台读取严格直读 `ipc.system.getPlatform()`；缺 `system` 命名空间的既有测试桩补一行，不在产品代码里写可选链。
- **C10 安静边沿的信号落点**：§5.2.2 的 sink 在实施中做成多订阅的 `addSessionQuietListener`（与其它五处同形），发射函数 `notifySessionQuiet` 导出供端到端测试；`closeOrRemindOnIdle` 的异常分支返回 `'waiting'`（不通知）。
- **C11 验收缺陷 D1 的修复与 D2 的定性（Task 16 / 17，提交 `59ff395a`）**：macOS 隔离验收查出的 D1（P2，实现偏离 spec）——`bringToFront` 在 darwin 不激活应用，窗口出现但键盘输入不可达；修法为 `tray-electron.ts` 导出 `bringToFrontActivated(win)`（`bringToFront` 后 darwin 再 `app.focus({ steal: true })`），托盘左键 / `second-instance` / `activate` 三条恢复路径统一改走它（§5.6 已就地订正；关闭询问前的 `bringToFront` 不变）。复验 RC1 / RC2 / RC4 真机验证唤回后窗口可见且 frontmost=Electron（frontmost 应用名 + `CFBundleIdentifier` 双口径——首轮的 frontmost 布尔查询有同名 Helper 进程歧义，不作判据）。**D2**（首轮 14:19 起 `win.hide()` 失效）在干净 profile 复验未复现（6 轮 + 跨重启 + 约 15 分 41 秒，8 次缩回 0 失效、零告警）→ 判「干净环境未复现、疑似首轮环境因素、未定性」，两个 profile 保留，归因留负责人（§6 / §10）。
- **C12 SIGTERM 退出不收口是 main 既有（Task 17，R-23）**：复验期间两次对隔离实例 SIGTERM，日志停在「RouterService 已销毁」不退；控制者亲测主检出 main 的现有构建同样复现、主线程空闲在事件循环、⌘Q / 退出卡 / Apple 事件的 `app.quit()` 路径正常——main 既有、与本分支无关，本分支不修，另行立项候选（记入 §6 与 CHANGELOG「已知限制与待负责人」）。
