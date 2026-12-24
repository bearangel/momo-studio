# 2026-12-14 快速会话 / 协作会话 体验优化设计

> **一句话取舍**：把「建会速度」和「参与人数（单人 / 多人 / 团队）」彻底解耦——侧边栏保留 1 击默认直达（`⚡`），主按钮升级为可自由调高的**统一发起器（`+ 新建会话 ⌘N`）**，辅以**空会话顶栏原地换人**与**全应用就近发起**，让每一种使用形态都在 1–2 步内完成。
>
> **状态**：设计待审批（静态预览 `.omo/previews/2026-12-14-session-creation-ux.html` 已由负责人审阅确认；底缘拖拽调高 + 全局持久化高度已按负责人裁定并入本稿）。
> **消费面矩阵**：`.omo/feature-matrices/2026-12-14-session-creation-ux.md`（W1–W4 已完成）。

---

## 1. 背景与目标

### 1.1 问题根因

用户反馈两类高频痛点：
1. **想快速用某个非默认的独立 Agent 干活，步骤太多**：目前侧边栏「⚡ 快速会话」写死只能直达工作空间的唯一默认 Agent；想找另一个独立 Agent 只能点「协作会话」→ 弹大框 → 跳过标题 → 翻列表勾选 → 点创建，且建出来的单人会话还被标成了协作会话图标（`👥`）。
2. **高频处理多 Agent / 团队任务时反复操作太繁琐**：每次开新会话都要重新进「协作会话」弹窗，要么反复勾同一批成员并指定主 Agent，要么手动切「选择团队」Tab 再选；列表没有搜索、没有最近复用、没有常用置顶；在智能体页和团队页看到对象也无法直接发起会话。

本质原因是前端入口把**「快不快（免弹窗 vs 重表单）」**和**「单人还是多人 / 团队」**绑死成了互斥概念。主进程底层本就支持单 Agent / 多成员 / 团队与标题留空自动命名，并无硬性限制。

### 1.2 设计目标

- **通用覆盖全部使用形态**：默认单 Agent（1 击）、任意独立 Agent（2 击或键盘跳词直达）、预设团队（2 击）、高频班底复用（常用置顶 / 最近使用 / 右键克隆）、全新临时多人组合（同屏勾选即发 + 原地存为团队）、以及「点错人」零成本修正（空会话顶栏快切）。
- **智能体很多时同样好用**：30+ 智能体、8+ 团队下，默认首屏高度稳定不膨胀；支持分页签浏览、跨类型模糊跳词、单行紧凑密度、多选固定已选胶囊带，以及**鼠标拖拽调高并全局记住高度**。
- **不破坏既有架构红线**：零草稿态双轨状态，所有 IM 主区能力继续建立在已落库的 `sessionId` 上；遵守插件总闸硬规则（选择类界面不列已停用插件的智能体）。

### 1.3 非目标（本次不做）

- **不做「未落库草稿新会话」**（方案 C）：发送前不落库会牵动整个 IM 主区与分组归属链路，性价比低。
- **不做「已有消息的会话中途加/删/换成员」**：有历史消息的会话涉及上下文语义与团队作用域切换，本次保持只读；换班底走「用相同成员新开会话」。
- **不做跨工作空间发起会话**：发起器始终作用于当前激活工作空间（与侧边栏和会话内核同域）。
- **不改动存量会话的 `session_type`**：旧数据保持原状。

### 1.4 反目标（做到就等于失败）

- 取消「1 击免弹窗直达默认 Agent」的极速入口。
- 发起器内出现已停用插件的智能体（包括「常用」和「最近使用」里残留不可用项，或做成禁用灰显项）。
- 选中发起器条目建会后，面板不自动关闭或没有把焦点交回消息输入框。
- 大屏幕下把发起器强行锁死在矮高度且无法拉高；或在小屏幕下打开历史保存的过高高度导致底部操作栏被裁出视口。
- 空会话切换目标后，输入框 `@` 菜单、视觉提示或 leader 的 `dispatch` 工具集没跟新班底对齐。
- 对 `task_execution` 会话或已有消息的会话放行 `session:updateTarget`。

---

## 2. 方案对比与决策

| 方案 | 做法 | 取舍 | 结论 |
|---|---|---|---|
| 方案 A：渐进增强 | 保留 `⚡ 快速会话` + `👥 协作会话`，给快速加下拉箭，给协作补搜索/最近 | 改动最小，但 260px 侧边栏三热区偏挤，概念割裂仍在，临时组队仍走重弹窗 | 不选 |
| **方案 B：统一发起器 + 1 击默认 + 空会话快切 + 就近入口** | 侧栏收为 `+ 新建会话 ⌘N` + 紧凑 `⚡`；统一发起器整合常用/最近/团队/智能体与多选；空会话顶栏可原地换人；打通成员/团队卡与右键克隆 | 改动集中、顺着现有架构长出、全场景 1–2 步直达、兼顾鼠标流与键盘流 | **采用（负责人拍板）** |
| 方案 C：草稿式新会话页 | 点新建开空白画布，发第一条消息前选对象并落库 | 零空会话，但与 `activeSessionId` 强绑的 IM 主区/工具条/分组归组摩擦太大 | 不选 |

行业参考吸收（2026-12 竞品调研）：
- 吸收 **Cherry Studio / VS Code Copilot**「空会话顶栏直接换 Agent」→ 落为「空会话顶栏对象胶囊快切」；
- 吸收 **LobeHub**「单 Agent 与团队平权 + 常用置顶」→ 落为「推荐页常用置顶 + 团队/智能体分段」；
- 吸收 **Linear / Raycast / ThinkRail**「键盘优先发起面板 + 空搜索态给高频项 + 选中即关并聚焦输入框」。

---

## 3. 交互与界面规格（以已确认预览定值为合同）

视觉定值源：`.omo/previews/2026-12-14-session-creation-ux.html`（方案 B · v2），另并入负责人新增的「底缘拖拽调高 + 全局持久化」。

### 3.1 侧边栏顶栏（`SessionSidebarHeader`）

- 容器不变：`flex gap-1.5 m-2 shrink-0`（在 260px 侧边栏内）。
- **左侧主按钮**（`flex-1 min-w-0 h-[30px]`）：`bg-surface-active text-accent-600 dark:text-accent-300`，左 `Plus (13px)` + `新建会话`，右侧快捷键徽标 `⌘N`（Windows/Linux 显示 `Ctrl+N`）。点击打开统一发起器（锚在按钮下方、向右展开，不打全屏暗遮罩，点击外部或按 `Esc` 即关闭）。
- **右侧紧凑快捷按钮**（`w-[30px] h-[30px] shrink-0`）：`border border-subtle bg-surface-2 text-secondary hover:bg-surface-3 hover:text-primary`，内放 `Bolt (13px)`。
  - `aria-label="快速会话"`，`title` 动态显示当前默认智能体名（已设且可用 → `快速会话：直达「<名称>」`；未设或不可用 → `快速会话：直达默认智能体（未设置时先选择）`）。
  - 点击行为与现有 `handleQuick` 一致：默认可用直接 1 击 `createQuickSession`；否则弹现有 `DefaultAgentPickerDialog`。
- **全局快捷键 `⌘/Ctrl+N`**：挂在 `MainLayout` 的全局 `keydown` 监听（与 `⌘/Ctrl+B` 并列，全仓无冲突）。按下后 `preventDefault()`：若当前不在 `im` 视图先切回 `im` 视图（且若 `im` 侧边栏已收起则展开或居中弹出发起器——见 §3.2 定位），并打开统一发起器、自动聚焦搜索框。

### 3.2 统一发起器（`SessionLauncher`）

- **定位与尺寸**：
  - 从侧边栏「新建会话」打开时：锚定在侧边栏按钮下方（`left = 按钮左缘`，`top = 按钮底缘 + 4px`），视口边界钳制（防溢出右缘/底缘）；若通过 `⌘/Ctrl+N` 且侧边栏处于收起态，则居中偏上定位（`top: 88px`）。从分组右键「新建会话…」打开时，锚定或居中打开，并在顶/底部显示小标签提示「将归入分组：<组名>」。
  - 宽度固定 **`540px`**（小视口下 `max-w-[calc(100vw-24px)]`）。
  - **高度（支持鼠标拉伸 + 全局持久化）**：
    - 默认高度 **`520px`**；
    - 最小高度 **`360px`**（保证搜索栏 + 分段条 + 至少 4–5 行列表 + 底栏完整显示）；
    - 最大高度 **`Math.max(360, window.innerHeight - 140)`**（不预设死上限，大屏幕下可随窗口高度自由拉高；小屏幕或跨屏切窗口时渲染阶段实时钳制到当前窗口可用高度，避免底栏被裁出视口）；
    - 内容不足当前目标高度时按内容自然收紧（不留大片空白），超出时固定在目标高度并内部滚动；
    - **底缘拖拽手柄**：面板最底部 4px 高热区（`cursor-ns-resize`，`aria-label="调整新建会话面板高度（双击重置默认高度）"`），样式与交互对齐 `Sidebar.tsx` 的 `sidebar-resizer`（平时透明、悬停 / 拖拽变 `bg-accent-500`；拖拽期本地预览不写 store，`pointerup` / `pointercancel` 一次提交 `ui.store.setLauncherHeight(h)`；双击重置为 `520px`）。**只有拖拽产生了可见变化才提交**（附录 B 实施期修订 B1）：内容不足上限时向下拖不会让面板变高，不提交；向上拖收缩面板，按实测高度提交。
    - 全局持久化在 `ui.store.ts`（`localStorage` 独立键 `ui.sessionLauncher.v1`，单值 `{ height: number }`，与 `ui.sidebar.v1` 同款解析与容错规范）。

- **纵向结构（五段，只有第 4 段滚动）**：
  1. **搜索框（固定，min-h 43px）**：`Search (15px)` + 自动聚焦输入框（placeholder：`搜索智能体、团队或最近使用的组合…`）+ `Esc` 键帽。
  2. **分段过滤条（固定）**：复用 `components/ui/Segmented`——三项：`推荐`、`团队 <N>`、`智能体 <N>`；右侧在单选态显示键位提示 `Tab 切换`，在**多选协作态**（未搜索时）替换为紧凑开关 `自定义标题 ▸`（裁定 D2：保持多选态底栏与预览定值一致，同时允许在多选态随时展开标题输入框）。
     - 当搜索框非空时，分段控件降淡（`opacity-45`，提示已进入跨类型全搜），右侧提示变为 `在全部 <可用团队 + 可用智能体 + 有效临时组合> 项里搜`；清空搜索立刻回到原分段。
  3. **多选已选胶囊带（条件显示，固定，高 36px）**：只要勾选了 ≥1 个智能体即出现。
     - 展示已选成员胶囊，主 Agent 胶囊带 `Crown (11px)` + `bg-surface-active` 高亮；
     - **点击胶囊主体** = 设该成员为主 Agent（单人时无感保持主 Agent）；**点击胶囊内 `×`** = 取消勾选（取消现任主 Agent 时自动顺延给剩余首位）。
     - 右侧提示 `点胶囊设为主 Agent`（多选 ≥2 人时）。
  4. **滚动列表区（`flex-1 min-h-0 overflow-y-auto`）**：所有条目统一 **单行紧凑（min-h 36px，px-2 py-[7px]）**，包含：头像（22×22 圆角容器，临时组合为叠放双头像）+ 名称（truncate）+ 必要胶囊（`团队` / `组合` / `默认`）+ 同行截断描述（完整描述放 `title`，推荐页可省描述以保持紧凑）+ 行尾元信息（在线绿点 / 离线灰点、置顶图钉、相对时间、智能体行的多选方框 `15×15`）。
     - **「推荐」页（默认打开）**：
       - 区块 A「常用」：用户手动置顶的条目，**上限 6 条**，按置顶顺序排列；行尾显示实心图钉，hover 可点击取消置顶。
       - 区块 B「最近使用」：自动记录最近发起的班底（单 Agent / 团队 / 多成员组合），**上限 5 条**，自动剔除已在「常用」里的同键条目，避免重复。
       - **补齐规则**：当「常用 + 最近使用」总条数 `< 7` 时（典型如新工作空间首次打开），顺延补出未重复的团队（最多 2 条）与智能体，使首屏至少展示到 7 条（不够 7 条则全显），不留空洞。
     - **「团队」页**：全部可用团队（队长所属插件未停用的团队；无可用团队时给空态 + 原地「新建团队」按钮，点击打开 `TeamDialog`）。
     - **「智能体」页**：全部已加入本工作空间的可用智能体（默认智能体排第 1 位，其余按成员序）。
       - 若存在「全局已启用、可用、但未加入本工作空间」的定义，默认**折叠在列表最底一行**：`+ 另有 N 个已启用、未加入本工作空间的智能体 ▸`；点击展开后可就近点 `+ 加入`（沿用既有 `CollabSessionDialog` 走查反馈能力，但不平铺污染常规列表）。
     - **搜索态**：复用项目既有 `fuzzyFilterRecords`（`renderer/src/lib/fuzzy-match.ts`），对**全部可用团队 + 全部可用智能体 + 「常用 / 最近使用」中的有效临时多成员组合（`members`）**（裁定 D3，单 Agent / 团队按规范化键去重不重复出现）按「名称（weight 2, fuzzy）+ 描述/成员名（weight 1, substring）」跨类型排序；命中文本高亮；结果超过 10 条时先显示前 10 条并底部提示「显示前 10 条，继续输入以缩小范围」。分段条右侧 `<总可用数>` 与该搜索并集严格同口径。
  5. **底部操作栏（固定，min-h 45px，`bg-surface-2`）**：
     - **单选直达态（未勾选成员）**：左显示键盘提示 `↑↓ 选择 · ↵ 立即发起 · Space 勾选组队`；右显示折叠开关 `自定义标题 ▸`——点击才在搜索框下方展开一行可选标题输入（留空走自动命名；若在展开后再勾选成员进入多选态，标题输入框保持展开并随多选一并提交）。
     - **多选协作态（已勾选 ≥1 个成员）**：左显示 `已选 N 人`（≥2 人时附 `· 主 Agent <名>`）+ `存为团队…`（≥2 人时可用，原地弹出 `TeamDialog` 并预填已选成员与主 Agent；建团成功后清空多选态、自动切到「团队」页签并高亮刚创建的团队，按 `↵` 或点一下即可发起带 `team_id` 与团队附加能力的团队会话——裁定 D1）；右显示 `清空`（ghost）+ 主按钮 `发起协作 (N) ↵`（仅勾 1 人时文案为 `发起会话 (1) ↵`）。

- **行点击与键盘行为（精确规则）**：
  - **单选直达态（`selectedIds.length === 0`）**：
    - 点击行主体 / 按 `Enter`：**立即发起对应会话**，成功后关闭发起器、写最近使用、激活会话并聚焦消息输入框；
    - 点击智能体行尾的勾选框 / 在智能体行按 `Space`：勾选该成员，进入多选态（不立刻建会）；
    - 点击行尾图钉按钮（hover 显现，或在已置顶行常显）：切换置顶状态，阻止冒泡不建会。
  - **多选态（`selectedIds.length > 0`）**：
    - 在「智能体」页或搜索命中的智能体行上，点击整行或按 `Space` = 切换勾选状态；
    - 按 `Enter`（焦点不在标题输入框外的其他按钮上，或按 `⌘/Ctrl+Enter`）= 提交创建当前已选班底；
    - 在「团队」/「推荐」/ 搜索结果里点击**团队行**或**临时组合（`members`）行**：直接以该目标发起会话并关闭发起器（裁定 D3，与「一键复用现成班底」直觉一致）。
  - **方向键与 `Tab` / `Esc`**：
    - `ArrowDown` / `ArrowUp` 在当前可见条目中循环移动高亮项并 `scrollIntoView({ block: 'nearest' })`；
    - `Tab` 在搜索框为空时循环切换 `推荐 → 团队 → 智能体`；
    - `Esc`：若搜索框非空先清空搜索，否则关闭发起器（遵循 `Dialog` / 浮层消费优先级，不误触外层）。

### 3.3 空会话顶栏对象胶囊快切（`MiddlePanel`）

- **出现位置**：会话头部（`MiddlePanel.tsx`），紧跟会话标题之后（无团队徽标时替换该槽位；挂团空会话里胶囊本身直接展示团队图标 + 团队名，不与 `teamName` 徽标重复渲染）。
- **两态语义**：
  - **可切换态（空会话）**：满足全部条件 `activeSession.kind === 'chat'` ∧ `!activeSession.readOnly` ∧ `当前会话消息列表已加载且 length === 0`（以已加载消息数和 `lastMessageAt === null` 双重判定，防拉取中误闪）→ 胶囊可点击，末尾带 `ChevronDown (12px)`，点击展开**单选版发起器**（宽 340px、高上限 420px，含搜索框 + `推荐 / 团队 / 智能体` 分段 + 当前命中项打勾，**无多选勾选框、无自定义标题**），点击任意单 Agent、团队或常用组合，调 `session:updateTarget` 原地替换当前会话的目标并关闭浮层。
  - **只读态（已有消息的会话）**：去掉 `ChevronDown`，保留轻量只读展示（单人显示 `emoji + 名称`；挂团会话保留现有团队徽标，多人无团显示人数/主 Agent 简标，点击可打开右侧成员浮层），不再允许切换目标。

> **[2026-12-24 修订]** 任务执行会话（`kind === 'task_execution'`）自本日起同样渲染对象胶囊（原 `SessionTargetCapsule` 对非 chat 早退已去掉；`MiddlePanel` 原为非 chat 会话保留的独立静态团队徽标已删除，团队标签统一由胶囊承载）——任务执行会话恒为只读态（`canSwitch` 仍要求 `kind === 'chat'`），挂团任务执行会话展示团队胶囊，单智能体任务执行会话展示主智能体胶囊，点击调 `onOpenMembers` 打开成员浮层；无成员无团队（如只读委派跟踪会话）仍返回 null。详见 `docs/specs/2026-12-24-task-execution-session-ui-design.md`。

### 3.4 全产品就近入口

1. **会话右键菜单（`SessionContextMenu`）**：在「重命名」下方、分隔线之前新增第 4 项 **`用相同成员新开会话`**。
   - 若原会话为挂团会话（`teamId !== null`）：按 `{ type: 'team', teamId }` 新建（自动享有最新团队成员与附加能力）；
   - 若原会话为无团单人或多人会话：从原会话成员里取可用成员与原 `isLeader`（若原 leader 不可用或已移出则报错提示不静默换人）；
   - 若原会话属于某个分组（`groupId !== null`），新会话自动归入同一分组；
   - `task_execution` 会话不显示该菜单项（任务执行会话由看板驱动）。
2. **分组右键菜单（`GroupContextMenu`）**：保留「新建快速会话」（1 击默认并归组），将第二项「新建协作会话」改为 **`新建会话…`**（打开统一发起器并携带 `targetGroupId`，建完自动归组）。
3. **智能体成员卡（`MembersPanel`）**：在悬停操作条首位新增 **`发起会话`**（样式 `bg-surface-active text-accent-600 dark:text-accent-300`，带 11px `MessageSquare` 图标）。不可用成员（`memberStatus(m) === 'unavailable'`）**不渲染**该按钮（与启动/停止同规则）。点击即按 `{ type: 'agent', instanceId }` 建会（归属 `quick`），成功后切到 `im` 视图并聚焦输入框。
4. **团队管理卡（`TeamsPanel`）**：在卡片头部操作区（「编辑 / 删除」左侧）新增常显 **`发起会话`**。若团队队长不可用，按钮置 `disabled` 并附 `title="团队队长所属插件在本工作空间已停用，无法发起会话"`。点击即按 `{ type: 'team', teamId }` 建会，成功后切到 `im` 视图并聚焦输入框。

---

## 4. 数据模型、IPC 与主进程架构

### 4.1 单成员会话类型统一归属 `'quick'`

修改 `electron/src/main/im/session-ops.ts` 的 `createCollabSession`：
- 当 `target.type === 'agent'`，或 `target.type === 'members'` 去重后 `ids.length === 1` 时，写入 `sessionType: 'quick'`（列表显示 `⚡`）；
- 当 `target.type === 'team'`，或 `target.type === 'members'` 去重后 `ids.length > 1` 时，写入 `sessionType: 'collab'`（列表显示 `👥`）；
- `opts?.kind === 'task_execution'` 时 `deriveSessionType` 恒以 `kind` 优先，不受影响；
- 同步更新 `docs/specs/2026-10-22-session-ux-enhancements-design.md` §3.1 加注说明。

### 4.2 新增 IPC：`session:updateTarget`（空会话原地换目标）

**契约**（`electron/src/main/im/session.ipc.handlers.ts`、`electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`）：
- 通道：`session:updateTarget(sessionId: string, target: CollabTarget) => Promise<SessionSummary>`
- 主进程核心实现：`updateEmptySessionTarget(sessionId: string, target: CollabTarget): SessionRow`（落在 `electron/src/main/im/session-ops.ts`，复用 `createCollabSession` 的同一套 `resolveTargetMembers(workspaceId, target)` 纯解析 + 插件总闸校验函数，避免两处校验漂移）。
- **严格前置守卫（全部在单一 SQLite 事务内执行，防并发发送竞态）**：
  1. 会话必须存在，否则抛 `会话不存在`；
  2. `session.kind === 'chat'`，否则抛 `任务执行会话不支持更换成员`；
  3. `SELECT 1 FROM messages WHERE session_id = ? LIMIT 1` 必须无行，否则抛 `已有消息的会话不支持更换成员，请使用「用相同成员新开会话」`；
  4. `SELECT 1 FROM tasks WHERE execution_session_id = ? LIMIT 1` 必须无行，否则抛 `已关联任务的会话不支持更换成员`；
  5. `resolveTargetMembers(session.workspaceId, target)` 通过全部合法性与插件可用性校验（拒绝逻辑与 `createCollabSession` 完全一致）。
- **事务写操作**：
  1. `DELETE FROM session_members WHERE session_id = ?`；
  2. 逐条写入新 `members`（含 `is_leader`）；
  3. `UPDATE sessions SET session_type = ?, team_id = ?, updated_at = ? WHERE id = ?`（单成员 → `'quick'` + `team_id=NULL`；团队 → `'collab'` + `team_id=team.id`；无团多人 → `'collab'` + `team_id=NULL`）。
- **返回**：`toSummary(updatedRow)`，渲染层直接用返回的权威 `SessionSummary` 覆盖 store 里的对应会话并刷新 `members`、`activeSessionReadOnly`、`activeSessionReadOnlyReason`。

### 4.3 无团多成员建会 / 换目标后的运行时派发快照对齐

代码实查证实：`getSessionDispatchScope`（`electron/src/main/agent/dispatch-wait.ts:659`）对当前会话成员与 `config.subAgents` 取交集。若某成员的基础作用域常驻池（`teamId: null`）已经热起，用户新建一个由它担任 leader 的无团多人协作会话（或把空会话切成了它带队的多人协作），该常驻池的旧 `AGENT_CONFIG.subAgents` 可能还不包含这批新子成员。
- **处理**：在 `session:createCollab` 与 `session:updateTarget` 成功落库后，若结果是**无团多成员会话（`teamId === null` 且 `members.length > 1`）**，取其 `leader.instanceId`，以 fire-and-forget 方式调用 `reconfigureScopeRuntime({ instanceId: leaderId, teamId: null })`（走 2026-12-02 现行配置代际机制：不停机、不中断该 leader 在其他会话里进行中的回合、新会话首轮即用新代际拿到完整 `subAgents`；失败仅 `logger.warn`，不回滚已建会话）。
- 团队会话（`teamId !== null`）走独立团队作用域（首次消息懒拉起，自动读取最新快照），无需额外处理。

### 4.4 「常用置顶」与「最近使用」持久化（纯前端按工作空间存储）

不新增 SQLite 迁移，沿用 `RoomList` 分组折叠态的 `localStorage` 按工作空间持久化模式，集中封装在纯模块 `renderer/src/lib/session-launcher-prefs.ts`：

- **存储键**：`momo.sessionLauncher.prefs.v1.<workspaceId>`（避免不同工作空间的 instanceId / teamId 混串）。
- **目标规范化键（TargetKey，去重与匹配唯一依据）**：
  - 单 Agent：`agent:<instanceId>`
  - 团队：`team:<teamId>`
  - 临时多成员组合：`members:<leaderInstanceId>:<排序后的非leader instanceIds 逗号拼接>`
- **数据结构**：
  ```ts
  export type LauncherPreset =
    | { kind: 'agent'; instanceId: string }
    | { kind: 'team'; teamId: string }
    | { kind: 'members'; instanceIds: string[]; leaderInstanceId: string };

  export interface LauncherPrefs {
    pinned: Array<{ key: string; preset: LauncherPreset; pinnedAt: number }>; // 上限 6
    recent: Array<{ key: string; preset: LauncherPreset; usedAt: number }>;   // 上限 5
  }
  ```
- **写入点**：凡经统一发起器、成员卡、团队卡、右键克隆、空会话快切成功发起或切换会话后，统一调用 `recordRecentPreset(workspaceId, preset)`（LRU 置顶，最多保留 5 条；注：点侧栏 `⚡` 直达默认 Agent 也记录或可选择不挤占——**设计裁定**：`⚡` 已有专属按钮，不写进最近使用，避免把最近区第 1 位长期占成默认 Agent）。
- **读时过滤与自愈（严格遵守插件总闸硬规则）**：
  - 每次渲染用当前工作空间的 `availableMembers(members)` 与 `teams` 现算解析：
    - `agent`：目标不在可用成员中 → 隐藏；
    - `team`：团队不存在，或团队队长不在可用成员中 → 隐藏；
    - `members`：任一成员不在可用成员中 → 隐藏（不悄悄剔人后冒充原组合）；
  - 隐藏是**读时过滤**，不物理删除存储记录——如果插件只是临时停用、稍后重新启用，用户的常用置顶自动恢复！
- **置顶上限处理**：已满 6 条再置顶时，给轻量提示「常用最多置顶 6 项，请先取消一项」，不静默挤掉用户手动置顶的条目。

### 4.5 发起器高度持久化（`ui.store.ts`）

- 常量导出：`LAUNCHER_HEIGHT_MIN = 360`、`LAUNCHER_HEIGHT_DEFAULT = 520`、`LAUNCHER_HEIGHT_VIEWPORT_MARGIN = 140`。
- 全局单值持久化键：`ui.sessionLauncher.v1`（存 `{ height: number }`，跨工作空间共享）。
- 读取时若非有限数值或 `< LAUNCHER_HEIGHT_MIN` 回落默认 `520`；渲染时按 `Math.min(storedHeight, Math.max(LAUNCHER_HEIGHT_MIN, viewportHeight - LAUNCHER_HEIGHT_VIEWPORT_MARGIN))` 实时钳制（不覆写存储值，这样用户外接大屏拉到 760px、临时在笔记本小屏使用时自动适配窗口，接回大屏后 760px 依旧生效）。

---

## 5. 架构与清理项

- **移除 `CollabSessionDialog.tsx`** 及其配套旧测试（把仍具价值的回归点——如未加入定义就近「+ 加入」、可用性过滤、错误展示——迁移到 `SessionLauncher.test.tsx`）。
- **简化 `pendingCollabDraft`**：发起器内「存为团队…」和团队空态「新建团队」直接原地挂载 `TeamDialog`（通过新增的可选 props `initialMemberIds` / `initialLeaderId` 预填），建团成功后直接刷新 `teams` 并保留发起器，不再需要跳页到 `agents` 视图再跳回。移除 `ui.store.ts` / `SessionSidebarHeader.tsx` / `TeamsPanel.tsx` 中已无调用方的 `pendingCollabDraft` 跨页跳回逻辑（若其他处无引用）。
- **保持 `DefaultAgentPickerDialog.tsx` 与 `DoneStep.tsx` 完整可用**。

---

## 6. 留给实施者的边界（允许实施阶段自行定夺）

- `SessionLauncher` 内部拆分子组件的方式（如 `LauncherRow`、`LauncherSelectedBand`、`LauncherFooter`）与 portal 挂载实现。
- 发起器高度拖拽期间是否用 `setPointerCapture`（参照 `Sidebar.tsx` 既有 try/catch jsdom 守卫惯例即可）。
- 「推荐」页补齐 7 行的排序细节（同类型内沿用成员表 / 团队表既有顺序）。
- 单元测试文件组织方式（遵循仓库规则：`electron/tests/` 集中、`renderer/src/**` 贴源 colocated）。

---

## 7. 验证与验收标准

1. **后端单测（`electron/tests/im/`）**：
   - `createCollabSession` 单人（`agent` / 单元素 `members`）写 `session_type='quick'`，团队与 ≥2 人写 `'collab'`；
   - `updateEmptySessionTarget`：正常切换（单人→单人、单人→团队、团队→单人、单人→多人）、5 条前置守卫全部拒（不存在 / `task_execution` / 已有消息 / 已关联任务 / 插件停用不可用成员）；
   - `session:createCollab` / `session:updateTarget` 无团多人触发 `reconfigureScopeRuntime` 接线锁。
2. **前端单测（`renderer/src/**`）**：
   - `session-launcher-prefs.test.ts`：规范化键、LRU 5 条上限、置顶 6 条上限、不可用插件读时隐藏 + 重新启用恢复、损坏 JSON 容错；
   - `SessionLauncher.test.tsx`：分段切换、搜索跨类型忽略分段与高亮、回车直建、Space/勾选进入多选与胶囊带切主 Agent、`存为团队…` 预填 `TeamDialog`、折叠未加入定义就近加入、底缘拖拽调高 + 双击重置 + 小视口钳制；
   - `SessionSidebarHeader.test.tsx`、`MiddlePanel` 空会话胶囊可切 & 有消息只读锁、`SessionContextMenu.test.tsx`（右键克隆 + 分组右键）、`MembersPanel.test.tsx` & `TeamsPanel.test.tsx`（发起会话 + 不可用隐藏/禁用）。
3. **预览定值对照 + 真机验收（`momo-ui-preview-rules` & `momo-acceptance`）**：
   - 核对定值清单（30px 顶栏按钮、540px 宽度、520px 默认高 + 底缘拖拽、36px 单行紧凑、Segmented / Badge 真实原子件、明暗双主题）；
   - 真机走通 W4 第 8 条要求的存量会话 + builtin 通用助手 + 停用插件过滤场景，回填消费面矩阵 W5。

---

## 附录 A：Builder Check 收口裁定（2026-12-14）

独立审阅员核查设计文档后提出 3 条实施前歧义，均已收口写入正文（标记为设计者裁定，审阅设计文档时可一并核对）：

| 编号 | 议题 | 裁定 | 理由 |
|---|---|---|---|
| **D1** | 多选态点「存为团队…」建团成功后，发起器如何续接？ | **清空多选、切到「团队」页签并高亮刚建好的团队**（不保留旧多选，也不替用户自动建会）。 | 若保留原多选，用户紧接着按 `↵` 会建成无 `team_id` 的临时会话；切到团队页高亮新团与原 D9 预选语义一致，按一下 `↵` 即可发带团队能力的会话。 |
| **D2** | 多选协作态下如何打开「自定义标题」？ | 单选态在底栏右侧；展开后切多选保持展开；**多选态（未搜索时）在分段过滤条右侧提供 `自定义标题 ▸` 开关**（替代 `Tab 切换` 提示）。 | 不挤占已确认的多选态底栏定值，同时保证多人协作场景随时可填自定义标题。 |
| **D3** | 搜索是否包含「常用 / 最近」中的临时多成员组合（`members`），及多选态点组合行的行为？ | **搜索并入有效的 `members` 组合**（总数按同口径统计）；多选态点击团队行或 `members` 组合行均**直接以该现成班底发起会话并关闭发起器**。 | 对齐搜索框占位文案与「点击即复用」的直觉，不与手工多选混搅。 |


---

## 附录 B：实施期修订（2026-12-14，整分支总审与真机验收后）

| 编号 | 议题 | 修订 | 理由 |
|---|---|---|---|
| **B1** | 底缘拖拽的提交条件（§3.2） | 起拖时记录内容是否已撑满上限。**已撑满**：上下拖都改变上限，按原规则提交；**未撑满**：向下拖面板不会变高，不提交、持久化高度不变；向上拖收缩面板，按实测高度提交；零位移不提交（既有规则）。面板高度始终只经 `maxHeight` 约束，不写固定 `height`。 | 面板只有上限没有固定高，内容不足时向下拖看不到变化；此前仍会把 `内容高 + Δ` 写进存储（存 520、内容高 280 时移动 1px 写成下限 360），与反目标「轻点手柄覆写高度」同类。固定 `height` 预览在短内容下会瞬移约 240px 并在松手时回弹。 |
| **B2** | 发起器打开时的数据刷新（§3.2） | 每次打开或切工作空间都后台重拉 `members` / `teams` / `definitions`（先用缓存渲染）；`session:listChanged` 同时重拉 `teams`。 | `MainLayout` 预载的三张表在插件启停后陈旧，「为空才加载」会让已停用插件的未加入定义漏进选择类界面、重新启用插件的团队继续被隐藏。 |
| **B3** | 置顶判满前的孤儿清理（§4.4） | 判满前先清掉引用的成员 / 团队**已不在工作空间**的置顶项；插件停用（仍在表里）的置顶项保留。 | 否则删掉 6 个曾置顶的对象后界面无取消入口，新置顶永久报满。 |
| **B4** | 全局快捷键与局部发起器的互斥（§3.1 / §3.3） | `⌘/Ctrl+N`：输入法组字中不响应；有 `aria-modal` 模态弹窗时不劫持；全局发起器已开时只把焦点还给搜索框、不改锚点与归组上下文。顶栏胶囊的快切浮层在全局发起器打开时自动收起。 | 两个发起器同时挂载会叠层并各自监听 `Enter` / `Esc`；模态弹窗期间切视图会丢未保存表单。 |
| **B5** | 胶囊可切换的补充条件（§3.3） | 会话已关联看板任务（`hasLinkedTask`）时胶囊只读。 | 主进程守卫本来就会拒绝，提前在界面收起箭头避免误导。 |
| **B6** | 侧栏快捷按钮图标（§3.1） | 用 `Zap`（闪电，与列表里快速会话图标同款），不是 `Bolt`（lucide 里是螺母）。 | 真机目检发现图标语义不符。 |

**已知限制**（未修，均为低影响）：
- 置顶 6 槽全被「已停用插件」的条目占住时，满额提示「请先取消一项」在界面上无从下手（这些条目读时隐藏）；重新启用插件或删除对应成员 / 团队后恢复。
- 面板定位按高度上限而非实测高度计算，短内容 + 低位锚点时面板会按满高上移、离开锚点。
