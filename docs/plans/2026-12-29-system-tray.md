# 系统托盘 · 关闭到托盘 · 通知闪烁 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 Momo Studio 加常驻系统托盘：agent 等用户或会话安静下来时图标闪烁；Windows / Linux 点关闭按钮按设置「每次询问 / 缩回托盘 / 退出应用」行动，窗口只藏不销毁。

**Architecture:** 托盘与关闭决策都住主进程、不依赖渲染层。六路信号在各自的主进程单点旁加「可追加监听」口，由 `tray-signals.ts` 汇到一个纯状态机 `tray-attention.ts`；Electron 适配经端口注入。关闭询问是 Tier A 形态的居中卡，挂在应用根层（`main.tsx`），经一对 IPC 与主进程往返。

**Tech Stack:** Electron 44.9（Tray / nativeImage / BrowserWindow / app 事件）、TypeScript strict、better-sqlite3（既有 `global_settings` JSON）、React 18 + zustand + vitest（两个 workspace）。

**Spec:** `docs/specs/2026-12-29-system-tray-design.md`（含附录 A 的四条评审修订；执行者读任务前先通读 §2、§5、§6）

## Global Constraints

- 工具链：Node 24；命令统一 `npx pnpm@9.0.0`。electron 测试一律 `cd electron && node scripts/test.mjs <文件>`（不用裸 vitest / node）；渲染层 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；类型检查 `npx pnpm@9.0.0 typecheck`；lint `npx pnpm@9.0.0 lint`（electron 的 lint 不扫 `tests/`——新增 / 改动的测试文件手工 `cd electron && npx eslint <文件> --ext .ts`）。
- TypeScript strict：禁止 `any` / `@ts-ignore` / `as any`。代码注释、文档、commit 说明用中文；标识符英文。Conventional Commits（`feat:` / `fix:` / `test:` / `docs:` / `chore:` / `refactor:`）。
- 主进程可测模块**不静态 import `electron`**：Electron API 经 `electron/src/main/electron-access.ts` 的 `loadElectronApis()` 惰性取用（先例 `agent/agent-op-confirm.ts`）。`tray/*`、`close-behavior.ts`、`window-visibility.ts`、`window-close-protocol.ts` 不得被 `agent/tools/**` 导入，不得进入任何静态导入环（`node electron/scripts/import-cycle-scan.mjs --watch <新文件…>` 退出 0；`electron/tests/scripts/import-cycle-lock.test.ts` 绿）。
- 新模块对既有模块只能单向 import（监听口函数 / `getTask`），不得被 `agent/`、`task/`、`browser/`、`sandbox/` 下的模块反向引用。
- 既有 `setHumanChangedSink` / `setTaskRunChangedSink` / `setRunnerIdleHandler` 的语义一字不变；`quit-sequence.ts` 一行不动；任务 / run / 人工请求的写路径不碰。
- 定值（逐字）：闪烁间隔 `BLINK_INTERVAL_MS = 600`；设置键 `closeBehavior ∈ 'ask' | 'tray' | 'quit'`，缺省与非法值都是 `'ask'`；IPC 通道 `'window:closeRequested'`（载荷 `{ requestId: number }`）与 `'window:resolveClose'`（载荷 `{ requestId, action: 'tray' | 'quit' | 'cancel', remember: boolean }`，回 `{ ok: boolean }`）；托盘 tooltip `Momo Studio`；菜单项 `退出 Momo Studio`；卡 `aria-label="关闭 Momo Studio"`；按钮 `退出应用`（secondary）/ `缩回托盘`（primary）；勾选框 `记住我的选择，不再询问`；设置行 `关闭窗口时`，选项 `每次询问` / `缩回托盘` / `退出应用`，说明 `缩回托盘后应用继续在后台运行，可从托盘图标恢复窗口`；`settings:updateGlobal` 非法值错误文案 `closeBehavior 只支持 ask / tray / quit`。
- 图标：8 个 PNG 在 `electron/resources/tray/`——`tray-template.png`、`tray-alert-template.png`、`tray.png`、`tray-alert.png` 各带 `@2x`；1x = 16×16，`@2x` = 32×32；macOS template 前景 `#000000`，Windows / Linux 字形色 `#5E6AD2`（= `--accent-500` 的 `rgb(94 106 210)`）。
- UI：只用语义 token（`renderer/src/styles/globals.css`）、lucide 16 / stroke 1.75、`components/ui` 原子组件；P1 门禁——Task 1 的预览未经负责人明确同意，不得开始 Task 6 / 12 / 13 的产品代码。
- 测试保真（`momo-test-rules`）：只 mock 进程 / IPC / DB 边界；锁「某事不发生」的新用例要做变异自证（至少两种形态、每次变异后 `git checkout -- <生产文件>` 还原并核 `git status --porcelain`），红的输出写进实现报告。
- 版本号不动。

## Review Focus

1. 关闭询问卡还开着（待答复）时从托盘菜单或 ⌘Q 退出——必须照常退出，不被待答复项卡住。→ Task 8 `markAppQuitting 之后 handleClose 放行且不再发询问`。
2. 托盘创建失败（`new Tray()` 抛错）——关闭按钮回到今天的行为、任何托盘操作不抛错、退出序列照常。→ Task 7 `createTray 抛错 → available=false，notify / showWindow / destroy 都不抛`；Task 8 决策表 `trayAvailable=false → quit`。
3. 窗口藏在托盘里时再次启动应用或点 Dock 图标——窗口必须回到前台（今天对不可见窗口是安静返回）。→ Task 11 `single-instance.test.ts` 新用例。
4. 通知到达时窗口正有焦点——不闪；之后切走再切回也不残留闪烁。→ Task 3 `有焦点时 notify 不启动定时器` + `ack 之后推进时间不再翻转`。
5. 2x 屏（Retina / Windows 200%）图标不糊——`@2x` 文件在、尺寸恰为 32×32。→ Task 6 资源锁。

---

## 执行前准备（控制者做，不入任务）

- 按 `superpowers:using-git-worktrees` 从 `main` 建分支 `feat/system-tray` 的 worktree；把 `docs/specs/2026-12-29-system-tray-design.md` 与本计划拷进 worktree，首个提交 `docs: 系统托盘设计与实施计划`。
- worktree 里：`npx pnpm@9.0.0 install` → `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`（canvas 失败无害；动手前后核对两份检出的原生二进制各自独立、主检出那份哈希不变）→ `cd electron && npx pnpm@9.0.0 build`。
- 主检出上可能有负责人的 dev 实例：**不在主检出 build / 跑 dev**；worktree 里不跑 `pnpm dev`（5173 端口会串到别的检出）。真实 App 验证只在 Task 16 的隔离实例里做。
- 执行台账 `.superpowers/sdd/2026-12-29-system-tray/progress.md`（gitignored）。
- 分工（负责人 2026-12-29 指定）：实现者子代理 `model: "zhipuai-coding-plan/glm-5.3-flash"`（写代码、写测试）；评审用控制者同款 glm-5.4（任务评审 + 整分支评审）；执行方式为子代理驱动开发。
- 任务依赖：1 →（6、12、13）；3 → 7；4 → 5；5 → 11；6 → 7；7 → 11；8 → 10 → 11；9 → 10、13；11 → 15；12、13 → 15；15 → 16 → 17。Task 2 与 3–5、7–10 可在等预览确认期间并行推进。

---

### Task 1: 静态预览（P1 门禁）

**Files:**
- Create: `.omo/previews/2026-12-29-system-tray.html`（gitignored，不入库）

**Interfaces:**
- Produces: 负责人确认后的**预览定值清单**（卡宽 / 内距 / 字号 / 间距 / 字形几何 / 配色），由控制者抄进 spec 附录 B；Task 6 / 12 / 13 按它落码。

- [ ] **Step 1: 读真实 token**

读 `renderer/src/styles/globals.css` 的 `:root` 与 `.dark` 两段变量（`--surface-*`、`--text-*`、`--border-*`、`--accent-*`、`--backdrop`）与 `docs/dev/design-system.md`；预览里每个颜色 / 字号 / 间距都用这些真实值，不得出现 Tailwind 默认色阶或编造色号。

- [ ] **Step 2: 写预览 HTML（独立无构建、明暗并排、无交互 JS）**

三块内容，每块浅色 / 深色并排，垫在仿应用背景（侧栏 + 主区的灰块）上：

1. **关闭询问卡**（Tier A 形态，参照 `renderer/src/components/AgentOpConfirmCard.tsx` 的卡壳：`rounded-lg border border-subtle bg-canvas p-4 shadow-2xl`）初始定值：宽 420px；标题「关闭 Momo Studio？」`text-sm font-semibold text-primary`；按钮行 `mt-4 flex justify-center gap-2`，左「退出应用」（secondary）右「缩回托盘」（primary），`components/ui/Button` 的 md 尺寸；勾选行 `mt-4`，`ui/Checkbox` 外观，文案「记住我的选择，不再询问」。旁边并排画「遮罩半透明盖住整个窗口」的整体效果。
2. **托盘字形四态**：16×16 viewBox 的内联 SVG，每态画「放大 8 倍」与「实际 1x / 2x 尺寸」三份。
   - 常态（线框）：路径 `M3.5 13 V3 L8 8.5 L12.5 3 V13`，`stroke-width 1.75`、圆头圆角、无填充；外加实心节点圆 `(8, 8.5) r=1.6`。
   - 高亮态（实心徽标）：圆角方 `x=1.5 y=1.5 w=13 h=13 rx=3.5` 填充，M 路径以 `stroke-width 2` 镂空（SVG `<mask>`），不带节点。
   - macOS template：前景 `#000000`，分别放在浅色菜单栏（显示黑）与深色菜单栏（用 CSS `filter: invert(1)` 模拟系统反色）上。
   - Windows / Linux：前景 `#5E6AD2`，放在浅色与深色任务栏条上。
3. **设置 → 外观 新增行**：现有「主题模式」行下方多一行「关闭窗口时」+ `Segmented`（每次询问 / 缩回托盘 / 退出应用）+ 说明句；复刻 `renderer/src/components/settings/AppearanceSettings.tsx` 现有行的间距。

- [ ] **Step 3: 交付并等待**

macOS 主机 `open .omo/previews/2026-12-29-system-tray.html`，把路径告诉负责人，**停下等明确答复**。负责人提修改意见 → 改预览 → 再确认。确认后控制者把定值清单写进 spec 附录 B，Task 6 / 12 / 13 才可开始。

- [ ] **Step 4: 无提交**（`.omo` gitignored）

---

### Task 2: 消费面矩阵 W1–W4

**Files:**
- Create: `.omo/feature-matrices/2026-12-29-system-tray.md`（gitignored；收尾时拷回主检出）
- Modify: 无产品代码

**Interfaces:**
- Consumes: spec §5.10 的矩阵种子；`momo-feature-scope-rules` 技能（先加载）。
- Produces: W1 清单、W2 矩阵、W3 反查节、W4 八问答案；Task 17 在其上回填 W5。

- [ ] **Step 1: W1 三锚 grep，输出清单（文件:行 + 分类）**

```bash
grep -rnE "closeBehavior|window:closeRequested|window:resolveClose|createSystemTray|trayAvailable" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "ipc\.window\.|window:(close|minimize)|getAllWindows\(\)\[0\]|isVisible\(\)" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "getGlobalSettings\(\)\.closeBehavior|resolveCloseBehavior|isTrayAvailable" electron/src --include="*.ts" | grep -v "\.test\."
```

此刻多数命中为 0（功能未实现）——照实记录，并把 spec §5.10 的行逐条落进矩阵。

- [ ] **Step 2: W2 落盘**

行 = spec §5.10 全部行 + 四类展示面逐类（资源目录页 / 选择器候选 / 命令引用入口 / 各编辑器——本功能都不涉及，每类仍要有一行「不改 + 理由」）；列 = 新建（空库首启）/ 存量（已有 `global_settings` 行、无 `closeBehavior` 键）/ builtin 只读（macOS 固定隐藏，不读设置）。每格「改 / 不改 + 理由」，不许留白。

- [ ] **Step 3: W3 反查**——W1 清单与矩阵行做差集，差集逐点裁定；为空则显式写「反查差集为空」。

- [ ] **Step 4: W4 八问逐项作答**写进「门禁」节；任一「否」回 Step 1。

- [ ] **Step 5: 完成判定**——四类展示面各有至少一行；八问全「是」。无提交。

---

### Task 3: 类型叶子 + 闪烁状态机 `tray-attention.ts`

**Files:**
- Create: `electron/src/main/tray/tray-types.ts`、`electron/src/main/tray/tray-attention.ts`
- Test: `electron/tests/tray/tray-attention.test.ts`

**Interfaces:**
- Produces（`tray-types.ts`，零依赖）:

```ts
export type TrayImage = 'normal' | 'alert';
export type AttentionSource = 'human-request' | 'run-status' | 'agent-op-confirm' | 'open-external' | 'browser-notice' | 'session-quiet';
export interface AttentionInfo { source: AttentionSource; sessionId: string | null }
export interface AttentionScheduler { setInterval(fn: () => void, ms: number): unknown; clearInterval(handle: unknown): void }
export interface TrayPort { setToolTip(text: string): void; setImage(image: unknown): void; setContextMenu(menu: unknown): void; popUpContextMenu(menu: unknown): void; on(event: 'click' | 'right-click', fn: () => void): void; destroy(): void }
export interface WindowPort { isFocused(): boolean; isMinimized(): boolean; restore(): void; show(): void; hide(): void; focus(): void; setSkipTaskbar(skip: boolean): void; isDestroyed(): boolean; webContents: { send(channel: string, ...args: unknown[]): void; isDestroyed(): boolean; isCrashed(): boolean } }
```

- Produces（`tray-attention.ts`）:

```ts
export const BLINK_INTERVAL_MS = 600;
export interface TrayAttention { notify(info: AttentionInfo, windowFocused: boolean): void; ack(): void; reset(): void; readonly blinking: boolean; readonly unseen: boolean }
export function createTrayAttention(ports: { setImage(state: TrayImage): void; scheduler: AttentionScheduler }): TrayAttention
```

- [ ] **Step 1: 写失败的测试**（注入手写调度器：记录 `setInterval` 调用、`tick(ms)` 触发回调、记录 `clearInterval`）

```ts
it('无焦点时 notify → 立即高亮并每 600ms 在常态 / 高亮间交替')
// setImage 序列：'alert' → tick(600) 'normal' → tick(600) 'alert'；blinking===true、unseen===true
it('窗口有焦点时 notify → 不闪、不建定时器、unseen 保持 false')
it('ack → 清定时器、回常态；之后 tick 不再翻转')          // Review Focus 4
it('闪烁中再 notify → 不新建定时器')                      // setInterval 调用数仍为 1
it('reset 在未闪烁时也安全（不调 clearInterval）')
it('间隔常量恰为 600')                                    // BLINK_INTERVAL_MS === 600
```

- [ ] **Step 2: 跑红**——`cd electron && node scripts/test.mjs tests/tray/tray-attention.test.ts`，期望 `Cannot find module`。
- [ ] **Step 3: 实现**两个文件（状态机只有 `unseen / blinking / phase` 三个量；`notify(info, windowFocused)`：有焦点直接返回；`ack` = `reset`）。
- [ ] **Step 4: 跑绿**——同命令，6 用例全过。
- [ ] **Step 5: 手工 eslint 测试文件**——`cd electron && npx eslint tests/tray/tray-attention.test.ts --ext .ts` 0 problems。
- [ ] **Step 6: 提交**——`feat(tray): 闪烁状态机 tray-attention（纯逻辑 + 注入调度器）`（`git add electron/src/main/tray electron/tests/tray`）

---

### Task 4: 六个监听口

**Files:**
- Modify: `electron/src/main/task/lifecycle-runs.ts`（`emitHumanChanged` / `emitRunChanged` 旁）
- Modify: `electron/src/main/agent/agent-op-confirm.ts`（`requestAgentOpConfirm` 内 `pending.set` 之后）
- Modify: `electron/src/main/sandbox/open-external.ts`（`handleOpenExternalRequest` 内 `registerOpenExternalPending(...)` 之后）
- Modify: `electron/src/main/browser/ipc.ts`（`createBrowserPushHooks().pushNotice` 内 `send` 之后）
- Modify: `electron/src/main/agent/router-service.ts`（`onPmIdle` / `closeOrRemindOnIdle` / `__resetIdleEdgeStateForTest`）
- Test: `electron/tests/task/lifecycle-listeners.test.ts`、`electron/tests/agent/agent-op-confirm-listener.test.ts`、`electron/tests/sandbox/open-external-listener.test.ts`、`electron/tests/browser/browser-notice-listener.test.ts`、`electron/tests/agent/session-quiet.test.ts`

**Interfaces:**
- Produces:

```ts
// lifecycle-runs.ts
export function addHumanChangedListener(fn: (e: HumanChangedEvent) => void): () => void
export function addTaskRunChangedListener(fn: (e: TaskRunChangedEvent) => void): () => void
export function __clearLifecycleListenersForTest(): void
// agent-op-confirm.ts —— 只在卡确实弹出（winCount > 0）后调用
export function addAgentOpConfirmListener(fn: (payload: AgentOpConfirmPayload) => void): () => void
export function __clearAgentOpConfirmListenersForTest(): void
// open-external.ts —— 只在卡确实弹出（live > 0）后调用
export function addOpenExternalRequestListener(fn: (info: { requestId: string; sessionId: string | null; workspaceId: string | null }) => void): () => void
export function __clearOpenExternalListenersForTest(): void
// browser/ipc.ts —— pushNotice 内、send 之后；所有 kind 都通知，过滤留给订阅方
export function addBrowserNoticeListener(fn: (notice: BrowserNotice) => void): () => void
export function __clearBrowserNoticeListenersForTest(): void
// router-service.ts
export type SessionQuietKind = 'done' | 'budget_exhausted' | 'forced'
export function addSessionQuietListener(fn: (e: { sessionId: string; kind: SessionQuietKind }) => void): () => void
export function notifySessionQuiet(sessionId: string, kind: SessionQuietKind): void
// closeOrRemindOnIdle 返回 'no-cycle' | 'waiting' | 'closed' | 'reminded'
```

- 统一形状：监听器集是模块级 `Set`；发射处对既有 sink 的调用**先于**监听器；每个监听器单独 `try/catch`，异常 `logger.warn`（带模块名 + error.message），绝不向外抛；退订函数从 Set 删除。`__resetIdleEdgeStateForTest` 额外清空会话安静监听器集。
- `onPmIdle` 的发射点（spec §5.2.2 的表，逐行）：步骤 1 预算耗尽挂起 → 会话不在 `stoppedSessions` 时发 `budget_exhausted`；步骤 2 / 2.5 叫起了回合 → 不发；步骤 3 其它强制收尾 → 会话不在 `stoppedSessions` 时发 `forced`；步骤 4 按 `closeOrRemindOnIdle` 返回值——`no-cycle` / `closed` 发 `done`，`waiting` / `reminded` 不发。

- [ ] **Step 1: 写失败的测试**

`lifecycle-listeners.test.ts`（沿用 `tests/task/human-ipc.test.ts` 的库夹具）：
```ts
it('addHumanChangedListener 收到 insert 事件；退订后不再收到')
it('监听器抛错时既有 sink 照常收到、emitHumanChanged 不抛')
it('__clearLifecycleListenersForTest 清空后不再收到')
// addTaskRunChangedListener 同三条
```
`agent-op-confirm-listener.test.ts`（electron 桩注入方式沿用同目录既有 agent-op-confirm 测试）：
```ts
it('有可用窗口 → 监听器收到 payload（requestId 与广播的一致）')
it('无可用窗口被立即拒绝 → 不通知')
it('监听器抛错不改变 requestAgentOpConfirm 的返回')
```
`open-external-listener.test.ts`（`describe.skipIf(process.platform !== 'darwin')`——该路径只在 darwin 弹卡；夹具沿用同目录既有 open-external 测试）：
```ts
it('弹卡后监听器收到 { requestId, sessionId, workspaceId }')
it('已允许 / 无可用窗口被立即回包 → 不通知')
it('监听器抛错不影响申请登记')
```
`browser-notice-listener.test.ts`：
```ts
it('pushNotice 任意 kind 都送到监听器，且 webContents.send 照常被调')
it('退订后不再收到')
```
`session-quiet.test.ts`（夹具沿用 `tests/agent/cycle-idle-edge.test.ts`：真实 SQLite + 真实 RouterService，只 mock runner 进程边界与 electron）：
```ts
it('单 agent 会话（无周期）leader 正常收尾 → 恰一次 { kind: "done" }')
it('周期 natural 闭合 → 恰一次 done')
it('硬超时闭合后的收尾回合 → 恰一次 done')
it('仍有在途链 → 不发')
it('回执投递叫起了回合 → 不发')
it('首次收尾提醒叫起了回合 → 不发')
it('非 leader 的空闲边沿 → 不发')
it('stopAll（用户停止）后的强制收尾 → 不发')
it('出错的强制收尾（finishReason "error"）→ { kind: "forced" }')
it('预算耗尽挂起 → { kind: "budget_exhausted" }')
it('监听器抛错 → 周期照常闭合（锚点 closed）')
it('__resetIdleEdgeStateForTest 清空后不再收到')
```

- [ ] **Step 2: 跑红**——五个文件逐个 `node scripts/test.mjs <文件>`，期望因导出不存在而失败。
- [ ] **Step 3: 实现**六个监听口与 `onPmIdle` 的发射。
- [ ] **Step 4: 跑绿**——五个文件全过；再跑 `node scripts/test.mjs tests/agent/cycle-idle-edge.test.ts tests/task/human-ipc.test.ts`（既有锁不动）。
- [ ] **Step 5: 变异自证**（两处，各两种形态；每次变异后 `git checkout -- <生产文件>` 并核 `git status --porcelain` 无残留）
  - `session-quiet`「用户停止不发」：① 删掉 `stoppedSessions` 判定 → 该用例红；② 把判定取反 → 该用例红。
  - `lifecycle-listeners`「抛错隔离」：① 去掉 `try/catch` → 用例红；② 把 `catch` 改成 `throw` → 用例红。
- [ ] **Step 6: 手工 eslint 五个测试文件**；`node scripts/test.mjs tests/scripts/import-cycle-lock.test.ts` 绿。
- [ ] **Step 7: 提交**——`feat(tray): 六路信号的监听口（人工请求 / run 状态 / 扩权确认 / 外部应用 / 浏览器通知 / 会话安静边沿）`

---

### Task 5: 信号汇总 `tray-signals.ts`

**Files:**
- Create: `electron/src/main/tray/tray-signals.ts`
- Test: `electron/tests/tray/tray-signals.test.ts`

**Interfaces:**
- Consumes: Task 3 `AttentionInfo`；Task 4 六个 `add*Listener`；`getTask`（`electron/src/main/storage/tasks/repo.ts`）。
- Produces: `export function connectTraySignals(notify: (info: AttentionInfo) => void): () => void`（返回断开函数，断开六个订阅）。

- [ ] **Step 1: 写失败的测试**（真实模块 + 真实库，夹具同 Task 4）
```ts
it('human:changed inserted → notify({ source: "human-request", sessionId })；answered / expired 不通知')
it('task:runChanged failed / submitted → notify({ source: "run-status" })；dispatch 来源与其余状态不通知')
it('requestAgentOpConfirm 弹卡 → notify({ source: "agent-op-confirm", sessionId: null })')
it('浏览器 trust-request / agent-waiting-release → notify({ source: "browser-notice" })；crash-reloaded 不通知')
it('notifySessionQuiet(s, "done") → notify({ source: "session-quiet", sessionId: s })')
it('断开之后六路都不再通知')
```
open-external 一路同 Task 4 用 `describe.skipIf(process.platform !== 'darwin')` 包一条。

- [ ] **Step 2: 跑红**——`node scripts/test.mjs tests/tray/tray-signals.test.ts`。
- [ ] **Step 3: 实现**（过滤规则逐字按 spec §5.2.1 / §5.2.2：`kind === 'inserted'`；`status ∈ { failed, submitted }` 且 `getTask(taskId)?.origin !== 'dispatch'`；浏览器 `kind ∈ { 'trust-request', 'agent-waiting-release' }`）。
- [ ] **Step 4: 跑绿**。
- [ ] **Step 5: 变异自证**——「dispatch 来源不通知」：① 删掉 origin 判定 → 红；② 判定取反（只通知 dispatch）→ 红。还原并核对。
- [ ] **Step 6: 手工 eslint**；提交 `feat(tray): 信号汇总 tray-signals（六路 → notify，含来源过滤）`

---

### Task 6: 托盘图标资源与加载 `tray-icons.ts`（需 Task 1 门禁通过）

**Files:**
- Create: `electron/build/tray/tray-outline.svg`、`electron/build/tray/tray-solid.svg`（矢量源，按确认后的字形几何）
- Create: `electron/scripts/gen-tray-icons.mjs`
- Create: `electron/resources/tray/` 下 8 个 PNG
- Create: `electron/src/main/tray/tray-icons.ts`
- Modify: `electron/package.json`（`build.extraResources` 加 `{ "from": "./resources/tray", "to": "tray" }`，放在 fonts 之后）
- Test: `electron/tests/tray/tray-icons.test.ts`

**Interfaces:**
- Produces:

```ts
export function resolveTrayIconDir(isPackaged: boolean, resourcesPath: string): string
// packaged → path.join(resourcesPath, 'tray')；否则 path.join(__dirname, '..', '..', '..', 'resources', 'tray')（源码在 src/main/tray/，三层 .. 才到 electron/；实施期订正，Ruling R-11）
export function trayIconFileName(image: TrayImage, platform: NodeJS.Platform): string
// darwin：'tray-template.png' | 'tray-alert-template.png'；其它：'tray.png' | 'tray-alert.png'
export function loadTrayImages(platform: NodeJS.Platform, dir: string): Record<TrayImage, Electron.NativeImage>
// nativeImage 经 loadElectronApis() 取；darwin 两张都 setTemplateImage(true)
```

- [ ] **Step 1: 写失败的测试**
```ts
it('resolveTrayIconDir：dev 落 electron/resources/tray，packaged 落 <resourcesPath>/tray')
it('trayIconFileName 按平台给文件名')
it('八个 PNG 存在、PNG 签名、尺寸：1x 16×16、@2x 32×32')      // Review Focus 5；读 IHDR（字节 16–23）
it('loadTrayImages 在 darwin 上对两张图都调 setTemplateImage(true)，其它平台不调')  // nativeImage 用注入的假实现
```
- [ ] **Step 2: 跑红**——`node scripts/test.mjs tests/tray/tray-icons.test.ts`。
- [ ] **Step 3: 写两个 SVG 与生成脚本并运行**——脚本用仓库自己的 Electron：`app.setPath('userData', <os.tmpdir() 下新建的临时目录>)`（不碰真实用户数据），离屏 `BrowserWindow({ show: false, webPreferences: { offscreen: true } })`，窗口边长 = 目标像素，页面只放居中的 SVG，等首帧 `paint` 后 `capturePage().toPNG()` 写文件；四个变体 × 两档尺寸 = 8 个文件（macOS 用 `#000000`，Windows / Linux 用 `#5E6AD2`）。运行：`cd electron && npx electron scripts/gen-tray-icons.mjs`；若离屏截图在本机不可靠，允许用任何方式产出这 8 个 PNG——验收标准是 Step 4 的资源锁，脚本只是可再生工具。
- [ ] **Step 4: 跑绿**（含资源锁）+ `extraResources` 改动。
- [ ] **Step 5: 提交**——`feat(tray): 托盘图标资源（SVG 源 + 生成脚本 + 8 个 PNG）与路径解析`

---

### Task 7: 托盘控制器 `tray-controller.ts`（需 Task 3、6）

**Files:**
- Create: `electron/src/main/tray/tray-controller.ts`
- Test: `electron/tests/tray/tray-controller.test.ts`

**Interfaces:**
- Consumes: Task 3 `createTrayAttention` / `TrayPort` / `WindowPort` / `AttentionScheduler`；Task 6 `loadTrayImages` 产出的 `Record<TrayImage, unknown>`（控制器只当不透明句柄）；`bringToFront`（Task 8——**本任务先写控制器、测试里注入假实现**，Task 8 落地后由 Task 11 接真实现）。
- Produces:

```ts
export interface TrayControllerDeps {
  platform: NodeJS.Platform;
  createTray(image: unknown): TrayPort;                 // 不支持时可抛
  images: Record<TrayImage, unknown>;
  buildMenu(onQuit: () => void): unknown;
  getMainWindow(): WindowPort | null;
  onMainWindowFocus(fn: () => void): () => void;        // 应用级焦点事件，只认主窗口
  bringToFront(win: WindowPort): void;
  quit(): void;
  scheduler: AttentionScheduler;
  logger: { info(obj: Record<string, unknown>): void; warn(obj: Record<string, unknown>): void };
}
export interface TrayController { readonly available: boolean; notify(info: AttentionInfo): void; showWindow(): void; destroy(): void }
export function createTrayController(deps: TrayControllerDeps): TrayController
```

- 行为：创建时 `setToolTip('Momo Studio')`、`setImage(images.normal)`；非 darwin `setContextMenu(buildMenu(...))`，darwin 不常驻菜单、`on('right-click')` → `popUpContextMenu(menu)`；`on('click')` → `showWindow()`；`notify` = `attention.notify(info, getMainWindow()?.isFocused() ?? false)`；`showWindow` = 主窗口存在且未销毁 → `bringToFront(win)`，然后 `attention.ack()`；`destroy` = `attention.reset()` + 退订焦点 + `tray.destroy()`。

- [ ] **Step 1: 写失败的测试**（假 TrayPort / 假窗口 / 手写调度器）
```ts
it('createTray 抛错 → available=false，notify / showWindow / destroy 都不抛，记一条 warn')   // Review Focus 2
it('win32：setToolTip("Momo Studio")、首帧常态、setContextMenu 被调；click → bringToFront + ack')
it('darwin：不调 setContextMenu；right-click → popUpContextMenu；click → bringToFront')
it('菜单的退出回调 → quit() 恰一次')
it('窗口无焦点时 notify → 高亮；窗口有焦点时 notify → 不高亮')
it('应用级焦点事件（主窗口）→ ack（停止闪烁）')
it('getMainWindow() 为 null 时 notify 按无焦点处理、showWindow 不抛')
it('destroy → tray.destroy()、焦点退订、定时器清掉')
```
- [ ] **Step 2: 跑红**——`node scripts/test.mjs tests/tray/tray-controller.test.ts`。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 跑绿**；手工 eslint；提交 `feat(tray): 托盘控制器（Tray 适配 / 菜单 / 点击 / 焦点确认，端口注入）`

---

### Task 8: 关闭协议、窗口显隐与关闭协调器

**Files:**
- Create: `electron/src/main/window-close-protocol.ts`（零依赖叶子）、`electron/src/main/window-visibility.ts`、`electron/src/main/close-behavior.ts`
- Test: `electron/tests/window-close-protocol.test.ts`、`electron/tests/window-visibility.test.ts`、`electron/tests/close-behavior.test.ts`

**Interfaces:**
- Consumes: Task 3 `WindowPort`；`CloseBehavior`（**本任务 Step 0 在 `settings/crud.ts` 定义类型与字段**，Task 9 只补枚举校验与测试）。`WindowPort.webContents.isCrashed` 对应 Electron 的 `webContents.isCrashed()`；若 Electron 44 已无该 API，Task 11 在 `createMainWindow` 里监听 `render-process-gone` 置位，端口形状不变。
- Produces:

```ts
// window-close-protocol.ts
export const WINDOW_CLOSE_REQUESTED_CHANNEL = 'window:closeRequested';
export const WINDOW_RESOLVE_CLOSE_CHANNEL = 'window:resolveClose';
export type CloseAnswerAction = 'tray' | 'quit' | 'cancel';
export interface CloseAnswer { requestId: number; action: CloseAnswerAction; remember: boolean }
export function parseCloseAnswer(input: unknown): CloseAnswer   // 非对象 → '关闭询问的回答格式不正确'；action 非法 → 'action 只支持 tray / quit / cancel'；requestId 非有限数 → 'requestId 非法'；remember 非布尔 → 'remember 非法'
// window-visibility.ts
export function hideToTray(win: Pick<WindowPort, 'hide' | 'setSkipTaskbar'>, platform: NodeJS.Platform): void
export function bringToFront(win: Pick<WindowPort, 'isMinimized' | 'restore' | 'show' | 'setSkipTaskbar' | 'focus'>, platform: NodeJS.Platform): void
// close-behavior.ts
export type CloseAction = 'hide' | 'quit' | 'prompt';
export function resolveCloseBehavior(value: unknown): CloseBehavior
export function resolveCloseAction(input: { platform: NodeJS.Platform; behavior: CloseBehavior; trayAvailable: boolean }): CloseAction
export interface CloseBehaviorDeps { platform: NodeJS.Platform; isTrayAvailable(): boolean; getBehavior(): CloseBehavior; saveBehavior(b: CloseBehavior): void; quit(): void }
export function installCloseBehavior(deps: CloseBehaviorDeps): void        // 幂等；重装覆盖
export function markAppQuitting(): void                                     // before-quit / query-session-end；之后放行一切关闭
export function handleWindowClose(win: WindowPort, ev: { preventDefault(): void }): void   // 未安装 → 放行
export function resolveWindowClose(win: WindowPort | null, input: unknown): { ok: boolean }
```

- 决策表（`resolveCloseAction`）：darwin → `hide`；`behavior==='tray'` 且托盘可用 → `hide`；`'quit'` → `quit`；`'ask'` 且托盘可用 → `prompt`；托盘不可用 → `quit`。
- `handleWindowClose`：`allowClose`（由 `markAppQuitting` 置位）→ 直接返回；否则 `preventDefault()`，再按决策表：`hide` → `hideToTray(win, platform)`；`quit` → `deps.quit()`；`prompt` → 窗口 `isDestroyed()` 或 `webContents.isDestroyed()` 或 `webContents.isCrashed()` → 降级 `hideToTray` + warn「渲染层不可用，关闭询问降级为缩回托盘」；否则 `bringToFront(win, platform)` → `requestId = ++seq` 记为待答复 → `webContents.send(WINDOW_CLOSE_REQUESTED_CHANNEL, { requestId })`（有待答复项时照样发新号）。
- `resolveWindowClose(win, input)`：`parseCloseAnswer` → 待答复 `requestId` 不等或 `win` 为空 → `{ ok: false }`；相等 → 清待答复；`remember && action !== 'cancel'` → `saveBehavior(action)`；然后 `tray` → `hideToTray`、`quit` → `deps.quit()`、`cancel` → 无；返回 `{ ok: true }`。
- `hideToTray`：`hide()`，非 darwin 再 `setSkipTaskbar(true)`。`bringToFront`：最小化 → `restore()`；`show()`；非 darwin `setSkipTaskbar(false)`；`focus()`。

- [ ] **Step 0: `settings/crud.ts` 加类型与字段**——`export type CloseBehavior = 'ask' | 'tray' | 'quit'`；`GlobalSettings` 加 `closeBehavior?: CloseBehavior`（注释写明缺省 = `'ask'`、读侧不写回）；`getGlobalSettings()` 有行分支的返回对象加 `closeBehavior: parsed.closeBehavior`（**必须显式列出**——该函数逐字段构造返回值，不列就会被下一次 `updateGlobalSettings` 的合并丢掉）。
- [ ] **Step 1: 写失败的测试**

`window-close-protocol.test.ts`：
```ts
it('两个通道名常量逐字正确')
it('parseCloseAnswer：合法输入原样返回；四种非法各抛对应中文文案')
```
`window-visibility.test.ts`（记录方法调用序列的假窗口）：
```ts
it('hideToTray：darwin 只 hide；win32 / linux 为 hide → setSkipTaskbar(true)')
it('bringToFront：最小化窗口 restore → show → setSkipTaskbar(false) → focus；darwin 不碰任务栏')
```
`close-behavior.test.ts`：
```ts
it('resolveCloseBehavior：undefined / 非法串 / null → ask；三个合法值原样')
it('决策表六行逐行')                                             // 含 trayAvailable=false → quit（Review Focus 2）
it('darwin 关闭 → hide，不弹询问')
it('ask + 最小化窗口 → bringToFront 序列后 send("window:closeRequested", { requestId: 1 })')
it('待答复期间再点关闭 → 发新 requestId（2），不是忽略')
it('resolve tray + remember → hide 且 saveBehavior("tray")；cancel + remember → 不保存')
it('resolve 的 requestId 过期 → { ok: false } 且零副作用；win 为空 → { ok: false }')
it('渲染层已崩溃 → 降级 hide + warn，不发询问')
it('markAppQuitting 之后 handleClose 放行、不 preventDefault、不发询问——即使有待答复项')   // Review Focus 1
it('未 install 时 handleWindowClose 放行')
```
- [ ] **Step 2: 跑红**——三个文件。
- [ ] **Step 3: 实现三个模块。**
- [ ] **Step 4: 跑绿**；`node scripts/test.mjs tests/settings`（既有设置测试不动）。
- [ ] **Step 5: 变异自证**——「退出中放行」：① 删掉 `allowClose` 判定 → 红；② 把判定取反 → 红。还原并核对。
- [ ] **Step 6: 手工 eslint**；提交 `feat(tray): 关闭协议 / 窗口显隐 / 关闭协调器（决策表 + 询问往返 + 退出放行）`

---

### Task 9: 设置字段校验与回读锁

**Files:**
- Modify: `electron/src/main/settings/ipc.handlers.ts`（`settings:updateGlobal`，在 `updateGlobalSettings(patch)` 之前）
- Test: `electron/tests/settings/close-behavior-setting.test.ts`

- [ ] **Step 1: 写失败的测试**（库夹具沿用 `tests/settings/` 既有用例）
```ts
it('updateGlobal({ closeBehavior: "tray" }) 后 getGlobalSettings().closeBehavior === "tray"')
it('写入 closeBehavior 后再写别的键（memoryEnabled）→ closeBehavior 仍在')     // 防逐字段返回值丢键
it('settings:updateGlobal 传非法 closeBehavior → 抛 "closeBehavior 只支持 ask / tray / quit"，库里零写入')
it('缺省（无键）读出 undefined，且读操作不产生任何写')
```
- [ ] **Step 2: 跑红**——`node scripts/test.mjs tests/settings/close-behavior-setting.test.ts`。
- [ ] **Step 3: 实现**（只加校验：`patch` 是对象且带 `closeBehavior` 键且值不在三个枚举内 → `throw new Error('closeBehavior 只支持 ask / tray / quit')`）。
- [ ] **Step 4: 跑绿**；提交 `feat(settings): closeBehavior 设置字段与枚举校验`

---

### Task 10: IPC 契约（preload / 类型镜像 / handler）

**Files:**
- Modify: `renderer/src/ipc/types.d.ts`（`ApiSurface.window` 与 `GlobalSettings`）、`electron/src/preload/index.ts`（`window` 段）、`electron/src/main/window-ipc.ts`
- Test: `electron/tests/ipc/window-close-prompt-contract.test.ts`

**Interfaces:**
- Consumes: Task 8 `WINDOW_*` 常量、`resolveWindowClose`；Task 9 `CloseBehavior`。
- Produces（渲染层可见）:

```ts
// types.d.ts —— GlobalSettings 加：closeBehavior?: 'ask' | 'tray' | 'quit';
// ApiSurface.window 加：
onCloseRequested(callback: (e: { requestId: number }) => void): () => void;
resolveClose(input: { requestId: number; action: 'tray' | 'quit' | 'cancel'; remember: boolean }): Promise<{ ok: boolean }>;
```

- preload：`onCloseRequested` = `ipcRenderer.on('window:closeRequested', handler)` 返回退订；`resolveClose` = `invoke('window:resolveClose', input)`（preload 是沙箱，不能 import 主进程常量——通道名是字面量，由契约锁比对）。
- `window-ipc.ts`：`ipcMain.handle(WINDOW_RESOLVE_CLOSE_CHANNEL, (_evt, input: unknown) => resolveWindowClose(getWin(), input))`。

- [ ] **Step 1: 写失败的契约测试**（先例 `tests/ipc/preload-hub-channel-contract.test.ts`：读 preload 源码文本）
```ts
it("preload 源码含 'window:closeRequested' 与 'window:resolveClose'，与 window-close-protocol 常量逐字一致")
it('types.d.ts 的 window 段声明了 onCloseRequested / resolveClose；GlobalSettings 声明了 closeBehavior')
```
- [ ] **Step 2: 跑红**——`node scripts/test.mjs tests/ipc/window-close-prompt-contract.test.ts`。
- [ ] **Step 3: 实现三处**（两端同一提交）。
- [ ] **Step 4: 跑绿**；`npx pnpm@9.0.0 typecheck` 退 0（两个 workspace）。
- [ ] **Step 5: 提交**——`feat(ipc): 关闭询问往返通道 window:closeRequested / window:resolveClose（preload + 类型镜像 + handler）`

---

### Task 11: 主进程装配与三条恢复路径

**Files:**
- Create: `electron/src/main/tray/tray-electron.ts`
- Modify: `electron/src/main/index.ts`（boot 序列、`second-instance`、`activate`、`before-quit` 的 `run`、`window-all-closed` 旁、退出步骤表首项）、`electron/src/main/window.ts`（`win.on('close')`）
- Test: `electron/tests/tray/tray-electron.test.ts`、`electron/tests/single-instance.test.ts`（更新既有契约）

**Interfaces:**
- Consumes: Task 5 `connectTraySignals`；Task 6 `loadTrayImages`；Task 7 `createTrayController`；Task 8 `installCloseBehavior` / `markAppQuitting` / `handleWindowClose` / `bringToFront`。
- Produces: `export function createSystemTray(deps: { getMainWindow(): BrowserWindow | null; quit: () => void }): TrayController | null`（`Tray` / `Menu` / `nativeImage` / `app` 经 `loadElectronApis()`；`createTray` 抛错 → warn 并返回 null；菜单模板：darwin `{ role: 'quit' }`，其它 `{ label: '退出 Momo Studio', click: deps.quit }`；`onMainWindowFocus` = `app.on('browser-window-focus', (_e, w) => { if (w === deps.getMainWindow()) fn(); })` 返回退订）。

- [ ] **Step 1: 写失败的测试**

`tray-electron.test.ts`（`loadElectronApis` 用 `__setElectronApisForTest` 注入假的 `Tray` / `Menu` / `nativeImage` / `app`，先例 `tests/agent/agent-op-confirm*.test.ts`）：
```ts
it('正常路径返回 available=true 的控制器，Tray 以常态图创建')
it('new Tray 抛错 → 返回 null，记 warn')
it('菜单模板：darwin 为 role quit；win32 为「退出 Momo Studio」且 click 调 quit')
```
`single-instance.test.ts`——按文件头注释补齐新 import 的桩；窗口桩加 `isDestroyed / isMinimized / restore / show / focus / setSkipTaskbar`；改写契约 3 与 activate 段：
```ts
it('second-instance：窗口隐藏（isVisible=false）→ restore / show / focus 被调——不再要求可见')     // Review Focus 3
it('second-instance：没有任何未销毁窗口 → 安静返回不抛错')
it('activate：已有窗口（含隐藏）→ show + focus，不重建')
it('activate：无窗口 → 重建主窗口（既有用例保留）')
```
- [ ] **Step 2: 跑红**——两个文件。
- [ ] **Step 3: 实现**
  - `index.ts` boot：在 `const win = createMainWindow();` 之前依次——`const tray = createSystemTray({ getMainWindow: () => BrowserWindow.getAllWindows()[0] ?? null, quit: () => app.quit() })`；`const disconnectTraySignals = tray ? connectTraySignals((info) => tray.notify(info)) : () => {}`；`installCloseBehavior({ platform: process.platform, isTrayAvailable: () => tray !== null && tray.available, getBehavior: () => resolveCloseBehavior(getGlobalSettings().closeBehavior), saveBehavior: (b) => updateGlobalSettings({ closeBehavior: b }), quit: () => setImmediate(() => app.quit()) })`。
  - `second-instance` 回调：`const win = BrowserWindow.getAllWindows()[0]; if (!win || win.isDestroyed()) return; bringToFront(win, process.platform);`（`quitting` 时仍直接返回——不变）。
  - `activate`：`const existing = BrowserWindow.getAllWindows()[0]; if (existing && !existing.isDestroyed()) { bringToFront(existing, process.platform); return; }`，其后重建路径不变。
  - `before-quit` 的 `run`：首行加 `markAppQuitting()`；退出步骤表首项加 `{ name: 'stop-tray', run: async () => { tray?.destroy(); disconnectTraySignals(); } }`；`app.on('query-session-end', () => markAppQuitting())` 放在 `window-all-closed` 旁。
  - `window.ts`：`win.on('close', (e) => { saveWindowState(...); handleWindowClose(win, e); })`。
- [ ] **Step 4: 跑绿**——两个文件 + `node scripts/test.mjs tests/quit-sequence.test.ts tests/window-state.test.ts`。
- [ ] **Step 5: 环节锁**——`node electron/scripts/import-cycle-scan.mjs --watch electron/src/main/tray/*.ts electron/src/main/close-behavior.ts electron/src/main/window-visibility.ts electron/src/main/window-close-protocol.ts` 退出 0；`node scripts/test.mjs tests/scripts/import-cycle-lock.test.ts tests/agent/runtime-child-electron-isolation*.test.ts` 绿。
- [ ] **Step 6: `npx pnpm@9.0.0 typecheck` + `npx pnpm@9.0.0 lint`** 退 0；手工 eslint 两个测试文件。
- [ ] **Step 7: 提交**——`feat(tray): 主进程装配——托盘创建 / 信号接线 / 关闭拦截 / 三条恢复路径改接`

---

### Task 12: 渲染层——关闭询问卡与根层宿主（需 Task 1 门禁通过、Task 10）

**Files:**
- Create: `renderer/src/stores/close-prompt.store.ts`、`renderer/src/components/notices/ClosePromptCard.tsx`、`renderer/src/components/notices/ClosePromptHost.tsx`
- Modify: `renderer/src/main.tsx`
- Test: `renderer/src/stores/close-prompt.store.test.ts`、`renderer/src/components/notices/ClosePromptCard.test.tsx`、`renderer/src/components/notices/ClosePromptHost.test.tsx`

**Interfaces:**
- Consumes: Task 10 `ipc.window.onCloseRequested` / `resolveClose`；`OVERLAY_CLASS`（`components/ui/Dialog.tsx`）；`useSafeArea`（`stores/browser-sidebar-rect.store.ts`）；`Button` / `Checkbox`。
- Produces:

```ts
interface ClosePromptState { requestId: number | null; remember: boolean; receive(requestId: number): void; setRemember(v: boolean): void; resolve(action: 'tray' | 'quit' | 'cancel'): Promise<void> }
export const useClosePromptStore: UseBoundStore<StoreApi<ClosePromptState>>
// resolve：requestId 为 null 直接返回；调 ipc.window.resolveClose({ requestId, action, remember })（失败只 console.warn）；随后清 { requestId: null, remember: false }
```

- 定值以 Task 1 确认的预览为准（初始值见 Task 1 Step 2）。`ClosePromptHost` 的定位层**不带** `center-prompt-layer` / `center-prompt-anchor` testid（`App.test.tsx` 用 `getByTestId` 取唯一元素），几何照 `CenterPromptLayer.tsx` 头注（锚点 0×0 无 transform，卡自带 `-translate-x/y-1/2`）。

- [ ] **Step 1: 写失败的测试**

`close-prompt.store.test.ts`：
```ts
it('receive(2) 覆盖 receive(1)；resolve 用最新的 requestId 调 IPC 并清态')
it('resolveClose 拒绝 → console.warn 且仍清态')
```
`ClosePromptCard.test.tsx`（`vi.mock('../../ipc/client')`，先例 `BrowserCloseConfirmCard.test.tsx`）：
```ts
it('requestId 为 null 不渲染；receive(7) → 渲染 alertdialog「关闭 Momo Studio」且挂载即聚焦')
it('点「缩回托盘」→ resolveClose({ requestId: 7, action: "tray", remember: false })，卡消失')
it('勾选后点「退出应用」→ resolveClose({ …, action: "quit", remember: true })')
it('Esc → action "cancel"；点遮罩 → action "cancel"')
it('类名契约：遮罩引用 OVERLAY_CLASS；按钮行 justify-center；勾选行在按钮行之后')
```
`ClosePromptHost.test.tsx`：
```ts
it('单独渲染宿主（不经 App）：onCloseRequested 回调触发后卡出现')
it('宿主的定位层 data-testid="close-prompt-host"，页面中不存在 center-prompt-layer')
```
- [ ] **Step 2: 跑红**——`cd renderer && npx pnpm@9.0.0 vitest run src/stores/close-prompt.store.test.ts src/components/notices/ClosePromptCard.test.tsx src/components/notices/ClosePromptHost.test.tsx`。
- [ ] **Step 3: 实现四个文件**——`main.tsx` 渲染 `<><App /><ClosePromptHost /></>`（宿主在 App 之后 → 同级 z-50 时盖在其它 Tier A 卡之上）；`App.tsx` 零改动。
- [ ] **Step 4: 跑绿**；再跑 `npx pnpm@9.0.0 vitest run src/App.test.tsx`（既有锁不动）。
- [ ] **Step 5: 预览定值逐项核对**——按 spec 附录 B 的定值清单 grep 代码逐项打勾，写进实现报告（`momo-ui-preview-rules` 落码纪律）。
- [ ] **Step 6: `npx pnpm@9.0.0 lint`**；提交 `feat(renderer): 关闭询问卡 + 根层宿主（Tier A 形态，任何界面状态都能应答）`

---

### Task 13: 渲染层——设置「关闭窗口时」（需 Task 1 门禁通过、Task 9 / 10）

**Files:**
- Modify: `renderer/src/components/settings/AppearanceSettings.tsx`
- Test: `renderer/src/components/settings/AppearanceSettings.test.tsx`

- [ ] **Step 1: 写失败的测试**（给该文件补 `vi.mock('../../ipc/client', …)`：`system.getPlatform` → `'win32'`，`settings.getGlobal` / `updateGlobal` 为 `vi.fn`）
```ts
it('win32：渲染「关闭窗口时」分段控件（每次询问 / 缩回托盘 / 退出应用），初值取 getGlobal().closeBehavior ?? "ask"')
it('选「缩回托盘」→ updateGlobal({ closeBehavior: "tray" })')
it('darwin：不渲染「关闭窗口时」行；「主题模式」行照常')
```
- [ ] **Step 2: 跑红**——`npx pnpm@9.0.0 vitest run src/components/settings/AppearanceSettings.test.tsx`。
- [ ] **Step 3: 实现**（`Segmented` + 说明句；读 `ipc.system.getPlatform()` 决定是否渲染）。
- [ ] **Step 4: 跑绿**；预览定值逐项核对；`npx pnpm@9.0.0 lint`。
- [ ] **Step 5: 提交**——`feat(settings): 「关闭窗口时」设置行（外观页，macOS 不显示）`

---

### Task 14: 文档

**Files:**
- Modify: `AGENTS.md`（「项目概述」末尾加一条；「架构关键点」加「系统托盘与关闭行为」一条；「关键文档」加设计与计划两行）、`CHANGELOG.md`（新开 `## [未发布] — 系统托盘 · 关闭到托盘 · 通知闪烁（分支 feat/system-tray；2026-12-29）`，照既有「改动 / 防线」两节）

- [ ] **Step 1: 写 AGENTS.md 三处**——架构关键点一条须写明：六路信号源的单点与过滤、「会话安静边沿」的定义与不发情形、关闭决策表、`allowClose` 的两个置位点、窗口显隐唯一实现 `window-visibility.ts`、关闭卡挂根层的原因、反目标（照 spec §2.3）。
- [ ] **Step 2: 写 CHANGELOG 条目**——改动按模块；防线列测试文件与关键用例名（含变异自证）。
- [ ] **Step 3: 提交**——`docs: 系统托盘——AGENTS.md 与 CHANGELOG`

---

### Task 15: 全量门禁

- [ ] **Step 1: 构建**——`cd electron && npx pnpm@9.0.0 build`（fork 级用例读 dist）。
- [ ] **Step 2: `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`** 退 0。
- [ ] **Step 3: 改动 / 新增的 electron 测试文件手工 eslint** 0 errors / 0 warnings。
- [ ] **Step 4: 两个 workspace 依次各跑一遍**（不并行）——`cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`；记文件数 / 用例数 / 跳过 / 失败。已知环境失败照 AGENTS.md「常见陷阱」判别（`win-process-view` 深路径断言、`seatbelt-behavior` 探针、三条计时偶红——单跑 3 次判别，不改无关测试）。
- [ ] **Step 5: 导入环与隔离锁**——`node scripts/test.mjs tests/scripts/import-cycle-lock.test.ts`，环仍是 4 个既有环、成员不变；runtime 子进程隔离锁绿。
- [ ] **Step 6: 真实库只读核对**——`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"` 前后一致、无夹具名；无孤儿 worker。
- [ ] **Step 7: 数字写进 CHANGELOG 条目末尾**；提交 `docs: 系统托盘——全量门禁数字`

---

### Task 16: 隔离真机验收（`momo-acceptance`）

**Files:**
- Create: `.omo/qa-reports/2026-12-29-system-tray/report.md`（gitignored）

- [ ] **Step 1: 加载 `momo-acceptance`**，按其启动编排起隔离实例（隔离 profile + mock 模型 + 构建产物直启）。
- [ ] **Step 2: 逐项验收并留证据**（spec §5.11 第 14–21 条）：
  1. 首次关闭弹卡 → 三种选择的结局；勾选后设置落库、再关不问；设置页改回「每次询问」。
  2. 在引导向导界面点关闭 → 弹卡可应答（隔离实例从空库起）。
  3. 窗口最小化后从任务栏关闭 → 窗口先回前台再弹卡。
  4. 缩回托盘后 agent 继续跑；六路信号逐路触发闪烁（mock 模型触发授权卡 / 提问、任务失败与待验收、`install_skill` 扩权确认、`request_open_external`、浏览器信任卡；单 agent 快速会话一轮做完；多 agent 会话周期闭合）；点托盘或切回窗口 → 停。
  5. 缩回后再次启动应用 → 窗口恢复、界面状态原样（未保存的编辑器内容仍在）。
  6. **观察项**：缩回托盘期间 agent 操作内嵌浏览器（导航 / 截图 / 点击），与最小化时对照。
  7. 托盘右键「退出」→ 退出序列完整走完（main.log 顺序）、无孤儿进程。
  8. 回归：macOS 关闭按钮直接隐藏、Dock 点击恢复；⌘Q 不弹卡。
  原生托盘的证据用菜单栏截图（1x / 2x、深浅外观）与 main.log；CDP 驱动不了托盘。
- [ ] **Step 3: 报告**——每个测试点 pass / fail / n-a + 证据路径；缺陷按 P0–P3 分级。
- [ ] **Step 4: 缺陷修复环**——每个缺陷：先写红锁复现 → 修 → 绿 → 定点复验；回到本步直到缺陷为零。

---

### Task 17: 验收回填与收尾

- [ ] **Step 1: 矩阵 W5**——`.omo/feature-matrices/2026-12-29-system-tray.md` 每格回填证据（测试名 / 截图 / 日志行）；未验的显式「待验证」+ 对应验收项。
- [ ] **Step 2: 文档回填**——AGENTS.md 条目补验收结论与「待负责人」（Windows / Linux 实机；内嵌浏览器节流是否要关）；CHANGELOG 补验收与最终门禁数字；spec §6 按实施期发现补已知限制、§10 勾掉已完成项。
- [ ] **Step 3: 最终门禁**——修复环之后重跑 Task 15 Step 1–6。
- [ ] **Step 4: 拷回主检出**——矩阵目录、QA 报告目录（不含隔离实例的浏览器缓存）、执行台账；核对 `git status --porcelain` 只剩本分支改动。
- [ ] **Step 5: 提交**——`docs: 系统托盘——验收回填与最终门禁`

---

## 执行期核对（2026-12-29 执行后回填）

17 个任务全部完成（T1–T16 见台账各「Task N: complete」行；T17 为本文档与矩阵的收尾回填）。代码提交 `75954bb5` … `59ff395a`（`59ff395a` 为验收缺陷 D1 的修复）；文档提交由控制者与 T14 / T17 完成。

### 与计划的出入摘要（裁定全文见台账 Ruling R-1…R-23；改读者理解的已收进 spec 附录 C）

- **R-1** 五处监听口同形抽共享叶子 `util/listener-set.ts`（各模块仍导出各自命名的 `add*Listener`）。
- **R-2** `bringToFront` 在纯逻辑层单参、`tray-electron.ts` 用闭包补 `process.platform`。
- **R-9** 仅验收用的决策平台覆盖环境变量 `MOMO_CLOSE_DECISION_PLATFORM`（附录 C1）——spec §5.11 第 14–16 条在 darwin 恒不可达，没有它关闭询问流程零真机验证。
- **R-10** `closeBehavior` 不进 `hub/mirror-applier.ts` 的 `PREFS_KEYS`（附录 C6）；`getGlobalSettings` 行分支显式透传该键。
- **R-11** 托盘图标 dev 路径是三层 `..`（模块在 `tray/` 下深一层；spec §5.5 与本计划原稿的两层是笔误，均已订正）。
- **R-14** `handleWindowClose` 先算决策再 `preventDefault`（附录 C3）。
- **R-16 / R-17** 托盘创建失败后 `notify` / `showWindow` / `destroy` 整体 no-op（附录 C4）。
- **R-18 / R-19** 关机闩挂主窗口、`query-session-end` 与不可阻止的 `session-end` 双事件（附录 C2）——Electron 44 里 `query-session-end` 是 `BaseWindow` 级事件、`app` 上没有。
- **R-20** 关闭卡壳 `z-50`（实施期评审查出的 Critical）+ `resolve` 先清态再发 IPC、连点只发一次（附录 C5）。
- **R-21** 设置行严格直读 `ipc.system.getPlatform()`（修桩不修产品代码）。
- **R-22** darwin 激活 `bringToFrontActivated`（验收缺陷 D1 的修复，`59ff395a`；附录 C11）。
- **R-23** SIGTERM 退出不收口——main 既有、本分支不修（附录 C12）。

### 各任务修复轮次一览（来源：台账「Task N: complete」行）

T1 fix×1（预览三 Important：深色标题 / 高亮徽标实例 / 遮罩注记）；T2 fix×1（W4 第 8 问存量锚点改第 14 条）；T3 fix×1（`ack` / `reset` 复位 `unseen`）；T6 fix×1（空图 fail-fast + 资源锁 RGBA）；T7 fix×1（创建失败整体 no-op + 焦点真锁）；T8 fix×1（先算决策再拦截 + cancel 空断言）；T11 fix×1（darwin 断言包 `withPlatform` + 双闩）；T12 fix×1（卡壳 `z-50` Critical + 连点）；T13 fix×1（严格直读 `ipc.system` + darwin 不拉取）；T14 fix×1（文档事实订正 + 门禁数字回填）；T16 报告 fix×2（重判与证据链改写；复审残留）+ D1 修复 1 轮（`59ff395a`）+ 定点复验 1 轮；T4 / T5 / T9 / T10 评审直接 Approved。deferred Minor 的去向见台账「Task N: minor」行（多数已并入各修复环或 T17）。

门禁与验收结论见 CHANGELOG「系统托盘」节「门禁与验收」。
