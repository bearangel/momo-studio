# 快速会话 / 协作会话 体验优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 解耦「建会速度」与「参与人数/团队」，上线侧栏 `+ 新建会话 (⌘/Ctrl+N)` 统一发起器（含分段过滤、单行紧凑、常用置顶、最近使用、模糊跳词、多选胶囊带、底缘拖拽调高持久化）、空会话顶栏原地换人，以及成员卡/团队卡/右键菜单就近发起。

**Architecture:** 主进程扩展 `session-ops` 与 `session:updateTarget`（单成员新建归属 `session_type='quick'`，空会话事务级 5 守卫原地换目标，无团多人自动触发 leader 基础作用域配置代际重配）；渲染层抽离纯模块 `session-launcher-prefs` 与 `session-launcher-model`，用一个可配置 `SessionLauncher` 同时承载完整发起器与空会话快切浮层，移除 `CollabSessionDialog` 并在全应用入口打通直达路径。

**Tech Stack:** Electron + TypeScript strict + better-sqlite3 + React 18 + Zustand + Tailwind v2.1 语义 token + Vitest（主进程经 `electron/scripts/test.mjs`，渲染层 `vitest run`）。

**Spec:** `docs/specs/2026-12-14-session-creation-ux-design.md`（消费面矩阵：`.omo/feature-matrices/2026-12-14-session-creation-ux.md`；已确认静态预览：`.omo/previews/2026-12-14-session-creation-ux.html`）。

## Global Constraints

- **语言**：所有源码注释、文档使用中文；代码标识符英文。
- **TypeScript strict**：严禁 `any`、`@ts-ignore`、`as any`。
- **UI 设计系统**：只用 `globals.css` 语义 token（`bg-surface-*`、`text-primary/secondary/tertiary`、`border-subtle/strong/focus`、`bg-surface-active`、`text-accent-600 dark:text-accent-300`），禁裸 Tailwind 色阶、禁 inline hex、禁 emoji 作操作图标（用 `lucide-react`，stroke 1.75）；原子件优先（`Segmented` / `Badge` / `Button`）。
- **插件总闸硬规则**：所有选择类列表（含「常用」「最近使用」「推荐」「团队」「智能体」「搜索结果」「空会话快切」）一律经 `availableMembers` / 队长可用性过滤，不列已停用插件的智能体（不做成禁用灰显项）。
- **测试运行方式**：`electron/` 单测一律经 `cd electron && node scripts/test.mjs <path>`（禁止裸 vitest）；`renderer/` 单测经 `cd renderer && npx pnpm@9.0.0 vitest run <path>`；不写进真实 `~/.momo-studio` 或钥匙串。
- **版本号纪律**：本次研发特性提交一律不动 `package.json` 版本号；Conventional Commits。
- **预览定值合同**：主按钮 30px 高 + 右侧紧凑 ⚡ 30×30px；发起器宽 540px、默认高 520px、最小高 360px、最大高 `Math.max(360, window.innerHeight - 140)`；单行紧凑 min-h 36px；常用上限 6、最近上限 5、推荐页不足 7 行补齐、搜索超 10 条截断；空会话快切宽 340px / 高上限 420px。

## Review Focus

以下 5 类边界情形最容易在真实使用中咬伤用户，已在对应任务中绑定专项测试：

1. **空会话换目标与并发发消息竞态**：用户打开空会话快切菜单后，另一端或刚按回车发出了第一条消息——`session:updateTarget` 必须在单一 SQLite 事务内重查 `messages` 与 `tasks` 并拒绝，零写入且 UI 保持原会话完整状态（Task 1）。
2. **外接大屏拉伸高度后切到笔记本小屏**：持久化高度如 `780px` 在 `720px` 高的窗口打开时，渲染层必须实时钳制到 `viewportHeight - 140` 且**不覆写**持久化值，接回大屏仍恢复 `780px`（Task 2 & Task 4）。
3. **插件临时停用再重新启用后的「常用置顶」自愈**：某单 Agent 或临时组合已被置顶，所属插件停用后必须从「常用 / 最近 / 搜索」完全隐藏；重新启用插件后原置顶自动恢复，不丢失（Task 2）。
4. **单选态展开「自定义标题」后再勾选成员进入多选态 + 多选态「存为团队…」**：先填标题再勾选不丢已展开的标题框；点「存为团队…」建团成功后必须清空多选、切到「团队」页并高亮新团（防紧接按 Enter 误建无 `team_id` 会话）（Task 4）。
5. **右键克隆已有会话但原成员部分/全部不可用**：挂团会话队长停用、或无团会话原 leader 已被移出/插件停用时，`cloneSessionWithSameMembers` 必须给出明确错误提示且绝不静默换人或建出空成员会话（Task 2 & Task 7）。

---

## File Structure

- **主进程（`electron/src/`）**：
  - `electron/src/main/storage/sessions/repo.ts` — 新增 `replaceSessionMembersAndMeta`（事务内替换 `session_members` 并更新 `session_type`/`team_id`/`updated_at`）。
  - `electron/src/main/im/session-ops.ts` — 抽取 `resolveTargetMembers`；修改 `createCollabSession` 单成员落 `'quick'`；新增 `updateEmptySessionTarget`。
  - `electron/src/main/im/session.ipc.handlers.ts` — 新增 `session:updateTarget`；`session:createCollab` 与 `session:updateTarget` 在无团多人路径触发 `reconfigureScopeRuntime`。
  - `electron/src/preload/index.ts` — 暴露 `session.updateTarget`。
- **渲染层（`renderer/src/`）**：
  - `renderer/src/ipc/types.d.ts` — `SessionApiSurface` 增 `updateTarget`。
  - `renderer/src/lib/session-launcher-prefs.ts`（新建）— 规范化键、按工作空间的常用置顶（上限 6）与最近使用（上限 5）持久化、插件停用读时过滤。
  - `renderer/src/lib/session-launcher-model.ts`（新建）— 发起器纯视图模型：推荐页 7 行补齐、跨类型模糊搜索（含 `members` 组合、超 10 条截断、高亮片段）、克隆目标解析。
  - `renderer/src/stores/ui.store.ts` — 增 `launcherHeight` 持久化（`ui.sessionLauncher.v1`）与全局发起器开关态 `sessionLauncher`，移除死掉的 `pendingCollabDraft`。
  - `renderer/src/stores/session.store.ts` — 增 `updateSessionTarget`、`cloneSessionWithSameMembers`，成功后联动写最近使用。
  - `renderer/src/components/agent/TeamDialog.tsx` — 增可选 `initialMemberIds` / `initialLeaderId`。
  - `renderer/src/components/im/SessionLauncher.tsx`（新建）— 统一发起器（支持 `mode="create" | "switch"`、底缘拖拽调高、键盘全操作、原地 `TeamDialog` 存为团队）。
  - `renderer/src/components/im/SessionTargetCapsule.tsx`（新建）— 会话头部对象胶囊（空会话可切 / 有消息只读）。
  - `renderer/src/components/im/SessionSidebarHeader.tsx` — 升级为 `+ 新建会话 ⌘N` + 紧凑 `⚡` + 挂载 `SessionLauncher`。
  - `renderer/src/components/im/CollabSessionDialog.tsx`（删除，附清理旧测试）。
  - `renderer/src/components/layout/MainLayout.tsx` — 接全局 `⌘/Ctrl+N`。
  - `renderer/src/components/layout/MiddlePanel.tsx` — 头部接入 `SessionTargetCapsule`。
  - `renderer/src/components/im/SessionContextMenu.tsx` & `renderer/src/components/im/RoomList.tsx` — 会话右键增「用相同成员新开会话」、分组右键第二项改「新建会话…」接统一发起器。
  - `renderer/src/components/agent/MembersPanel.tsx` & `renderer/src/components/agent/TeamsPanel.tsx` — 卡片新增「发起会话」按钮。

---

### Task 1: 主进程建会类型收口、空会话换目标 IPC 与 leader 重配

**Files:**
- Modify: `electron/src/main/storage/sessions/repo.ts:183-202`
- Modify: `electron/src/main/im/session-ops.ts:234-326`
- Modify: `electron/src/main/im/session.ipc.handlers.ts:243-256`
- Modify: `electron/src/preload/index.ts:435-442`
- Modify: `renderer/src/ipc/types.d.ts:2162-2172`
- Modify: `electron/tests/im/collab-members-target.test.ts:106-116`
- Create: `electron/tests/im/session-update-target.test.ts`

**Interfaces:**
- Consumes: `reconfigureScopeRuntime` (`electron/src/main/agent/runtime-registry.ts:421`), `listTeams` (`electron/src/main/agent/team.ts`), `getMemberByInstanceId` / `listMembers` (`electron/src/main/agent/agent-queries.ts`), `AgentUnavailableError` (`electron/src/main/agent/definition-availability.ts`)
- Produces:
  - `replaceSessionMembersAndMeta(sessionId: string, input: { members: Array<{ instanceId: string; isLeader: boolean }>; sessionType: 'quick' | 'collab'; teamId: string | null }): SessionRow` in `electron/src/main/storage/sessions/repo.ts`
  - `updateEmptySessionTarget(sessionId: string, target: CollabTarget): SessionRow` in `electron/src/main/im/session-ops.ts`
  - IPC channel `'session:updateTarget'` `(sessionId: string, target: CollabTarget) => Promise<SessionSummary>` in `session.ipc.handlers.ts` / `preload/index.ts` / `types.d.ts`

- [ ] **Step 1: 写失败测试（新建 `electron/tests/im/session-update-target.test.ts` 并更新 `collab-members-target.test.ts`）**

在 `electron/tests/im/session-update-target.test.ts` 覆盖：
1. `createCollabSession` 单成员规则：`{ type: 'agent', instanceId }` 与去重后 1 人的 `{ type: 'members', instanceIds: [a, a], leaderInstanceId: a }` 落 `sessionType === 'quick'`；`{ type: 'team', teamId }` 与去重后 ≥2 人的 `members` 落 `sessionType === 'collab'`。
2. `updateEmptySessionTarget` 正常流：单人空会话 → 换另一单人（保持 `'quick'`、`teamId === null`）；单人空会话 → 换团队（转 `'collab'`、`teamId === team.id`、展开可用成员并剔除停用插件非队长）；团队空会话 → 换单人（转 `'quick'`、`teamId === null`）；单人空会话 → 换无团多人（转 `'collab'`、`teamId === null`、`isLeader` 精确匹配）。
3. `updateEmptySessionTarget` 五道守卫（含 Review Focus #1）：
   - 会话不存在 → 抛含 `会话不存在`；
   - `kind === 'task_execution'` → 抛含 `任务执行会话不支持更换成员`；
   - 已有消息（插入一条 `messages` 行模拟并发发送）→ 抛含 `已有消息的会话不支持更换成员` 且原成员与 `teamId` 零变更；
   - 已被任务关联（`tasks.execution_session_id = sessionId`）→ 抛含 `已关联任务的会话不支持更换成员`；
   - 目标成员或团队队长所属插件已停用 → 抛 `AgentUnavailableError` 且原成员零变更。
4. `registerSessionIpcHandlers` 接线锁：经 `session:createCollab` 与 `session:updateTarget` 落成无团多人会话时，调一次 `reconfigureScopeRuntime({ instanceId: leaderId, teamId: null })`；落成单人会话或挂团会话时不调用基础作用域重配。

更新 `electron/tests/im/collab-members-target.test.ts:107-110`，将 `agent` 单选预期从 `'collab'` 改为 `'quick'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/im/session-update-target.test.ts tests/im/collab-members-target.test.ts`
Expected: FAIL（`updateEmptySessionTarget` 未导出、`agent` 单选仍返 `'collab'`）。

- [ ] **Step 3: 实现主进程与 IPC 契约**

1. 在 `electron/src/main/storage/sessions/repo.ts` 新增 `replaceSessionMembersAndMeta(sessionId, { members, sessionType, teamId })`：清空 `session_members` 该会话行、批量写新成员、`UPDATE sessions SET session_type = ?, team_id = ?, updated_at = ? WHERE id = ?`，返回最新 `getSession(sessionId)!`。
2. 在 `electron/src/main/im/session-ops.ts` 抽出私有函数 `resolveTargetMembers(workspaceId: string, target: CollabTarget): { members: MemberWrite[]; teamId: string | null; sessionType: 'quick' | 'collab' }`：
   - 复用原 `createCollabSession` 的三分支校验与插件总闸逻辑；
   - `sessionType` 判定：`target.type === 'team'` 或 `members.length > 1` → `'collab'`，否则 `'quick'`。
   - `createCollabSession` 改调 `resolveTargetMembers` 并将产出的 `sessionType` 传给 `insertSessionWithMembers`。
   - 新增 `updateEmptySessionTarget(sessionId, target)`：在单一 `db.transaction` 内顺序校验 ① 会话存在 ② `kind === 'chat'` ③ `SELECT 1 FROM messages WHERE session_id = ? LIMIT 1` 为空 ④ `SELECT 1 FROM tasks WHERE execution_session_id = ? LIMIT 1` 为空 ⑤ `resolveTargetMembers(session.workspaceId, target)`，通过后调 `replaceSessionMembersAndMeta`。
3. 在 `electron/src/main/im/session.ipc.handlers.ts`：
   - 新增私有辅助 `maybeReconfigureBaseLeader(summary: SessionSummary)`：仅当 `summary.teamId === null && summary.members.length > 1` 时取 `leader = summary.members.find((m) => m.isLeader)`，fire-and-forget `void reconfigureScopeRuntime({ instanceId: leader.instanceId, teamId: null }).catch(...)`（记录 warn 不抛出）；
   - `session:createCollab` 构造 `summary = toSummary(row)` 后调 `maybeReconfigureBaseLeader(summary)`；
   - 注册 `session:updateTarget` handler：调 `updateEmptySessionTarget(sessionId, target)` → `toSummary` → `maybeReconfigureBaseLeader(summary)` → 返回 `summary`。
4. 在 `electron/src/preload/index.ts` 与 `renderer/src/ipc/types.d.ts` 补 `session.updateTarget`。

- [ ] **Step 4: 跑测试与双 workspace typecheck 验证通过**

Run: `cd electron && node scripts/test.mjs tests/im/session-update-target.test.ts tests/im/collab-members-target.test.ts tests/im/session-ops.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: PASS，typecheck 零报错。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/storage/sessions/repo.ts electron/src/main/im/session-ops.ts electron/src/main/im/session.ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts electron/tests/im/collab-members-target.test.ts electron/tests/im/session-update-target.test.ts
git commit -m "feat(session): support empty-session target switching and quick type for single-agent"
```

---

### Task 2: 发起器偏好持久化、纯视图模型、UI 状态与 Session Store 动作

**Files:**
- Create: `renderer/src/lib/session-launcher-prefs.ts`
- Create: `renderer/src/lib/session-launcher-prefs.test.ts`
- Create: `renderer/src/lib/session-launcher-model.ts`
- Create: `renderer/src/lib/session-launcher-model.test.ts`
- Modify: `renderer/src/stores/ui.store.ts:20-151`
- Modify: `renderer/src/stores/ui.store.test.ts`（如无则创建）
- Modify: `renderer/src/stores/session.store.ts:200-235,714-760`
- Modify: `renderer/src/stores/session.store.test.ts`

**Interfaces:**
- Consumes: `ipc.session.updateTarget`（Task 1）, `fuzzyFilterRecords` (`renderer/src/lib/fuzzy-match.ts`), `availableMembers` (`renderer/src/lib/member-status.ts`)
- Produces:
  - `renderer/src/lib/session-launcher-prefs.ts`:
    - `export type LauncherPreset = { kind: 'agent'; instanceId: string } | { kind: 'team'; teamId: string } | { kind: 'members'; instanceIds: string[]; leaderInstanceId: string };`
    - `export const MAX_PINNED_PRESETS = 6; export const MAX_RECENT_PRESETS = 5;`
    - `export function targetKeyOf(preset: LauncherPreset): string`
    - `export function presetFromTarget(target: CollabTarget): LauncherPreset`
    - `export function targetFromPreset(preset: LauncherPreset): CollabTarget`
    - `export function loadLauncherPrefs(workspaceId: string): LauncherPrefs`
    - `export function recordRecentPreset(workspaceId: string, preset: LauncherPreset, now?: number): LauncherPrefs`
    - `export function togglePinnedPreset(workspaceId: string, preset: LauncherPreset, now?: number): { prefs: LauncherPrefs; pinned: boolean; limitReached: boolean }`
  - `renderer/src/lib/session-launcher-model.ts`:
    - `export interface ResolvedLauncherItem { key: string; preset: LauncherPreset; kind: 'agent' | 'team' | 'members'; name: string; description: string; emojis: string[]; online?: boolean; isDefault?: boolean; isPinned: boolean; usedAt?: number; memberCount?: number; leaderName?: string; }`
    - `export function resolveLauncherCollections(input: { members: WorkspaceAgentMember[]; teams: Team[]; definitions: AgentDefinition[]; defaultAgentInstanceId: string | null; prefs: LauncherPrefs }): { pinned: ResolvedLauncherItem[]; recent: ResolvedLauncherItem[]; recommendedFillTeams: ResolvedLauncherItem[]; recommendedFillAgents: ResolvedLauncherItem[]; teams: ResolvedLauncherItem[]; agents: ResolvedLauncherItem[]; searchablePool: ResolvedLauncherItem[]; notJoinedDefs: AgentDefinition[] }`
    - `export function searchLauncherItems(pool: ResolvedLauncherItem[], query: string): { items: Array<{ item: ResolvedLauncherItem; nameRanges: Array<[number, number]>; descRanges: Array<[number, number]> }>; totalMatched: number; truncated: boolean }`
    - `export function deriveCloneTarget(session: SessionSummary, members: WorkspaceAgentMember[], teams: Team[]): { ok: true; target: CollabTarget; groupId: string | null } | { ok: false; error: string }`
  - `renderer/src/stores/ui.store.ts`:
    - `LAUNCHER_HEIGHT_MIN = 360`, `LAUNCHER_HEIGHT_DEFAULT = 520`, `LAUNCHER_HEIGHT_VIEWPORT_MARGIN = 140`
    - `clampLauncherHeightForViewport(storedHeight: number, viewportHeight: number): number`
    - `launcherHeight: number`, `setLauncherHeight(height: number): void`, `resetLauncherHeight(): void`
    - `export interface LauncherAnchorRect { left: number; top: number; bottom: number; right: number }`
    - `sessionLauncher: { open: boolean; targetGroupId: string | null; targetGroupName: string | null; anchorRect: LauncherAnchorRect | null }`, `openSessionLauncher(opts?: { targetGroupId?: string | null; targetGroupName?: string | null; anchorRect?: LauncherAnchorRect | null }): void`, `closeSessionLauncher(): void`
  - `renderer/src/stores/session.store.ts`:
    - `updateSessionTarget(sessionId: string, target: CollabTarget): Promise<boolean>`
    - `cloneSessionWithSameMembers(session: SessionSummary, members: WorkspaceAgentMember[], teams: Team[]): Promise<boolean>`

- [ ] **Step 1: 写失败测试（prefs / model / ui.store / session.store）**

1. `session-launcher-prefs.test.ts`：
   - `targetKeyOf` 对 `members` 忽略非 leader 成员顺序、区分不同 leader；
   - `recordRecentPreset` LRU 置顶且封顶 5 条；
   - `togglePinnedPreset` 置顶上限 6 条，第 7 条返回 `{ pinned: false, limitReached: true }` 且不挤掉已有项；取消置顶立即释放槽位；
   - 损坏 JSON / 非法结构安全回落空表；不同 `workspaceId` 键隔离。
2. `session-launcher-model.test.ts`：
   - **Review Focus #3**：某已置顶单 Agent 与含它的临时组合在所属插件停用（`unavailableReason: 'plugin_disabled'`）时从 `pinned` / `recent` / `agents` / `searchablePool` 全部隐藏；插件重新启用（`unavailableReason: null`）后自动原样恢复；
   - 团队队长不可用时该团队从全部列表隐藏，非队长成员不可用时团队仍可用；
   - `recommendedFill*`：当 `pinned + recent` 总数 `< 7` 时顺延补齐不重复的团队（至多 2 条）与智能体到总计 7 条；`pinned + recent >= 7` 时补齐数组均为空；
   - `recent` 自动去重已在 `pinned` 中的同键条目；
   - `searchLauncherItems`（裁定 D3）：搜索池包含可用团队 + 可用智能体 + `pinned/recent` 中的有效 `members` 临时组合（无重复），超过 10 条命中时返回 `items.length === 10`、`truncated === true`、`totalMatched > 10`；
   - `deriveCloneTarget`（**Review Focus #5**）：挂团会话返回 `{ type: 'team' }`；队长不可用返回 `{ ok: false }`；无团会话原 leader 不可用或已移出返回 `{ ok: false }` 绝不静默换人；正常多成员返回 `{ type: 'members' }` 带原 `groupId`。
3. `ui.store.test.ts`（**Review Focus #2**）：
   - `setLauncherHeight(780)` 持久化写入 `ui.sessionLauncher.v1`；
   - `clampLauncherHeightForViewport(780, 720)` 返回 `580`（`720 - 140`），且 store 里的 `launcherHeight` 仍保持 `780` 未被覆写；极小窗口 `420` 时不低于 `360`；
   - `resetLauncherHeight()` 恢复 `520`。
4. `session.store.test.ts`：
   - `createCollabSession` 成功写入 `recordRecentPreset`；`createQuickSession` 不写最近使用（spec §4.4 裁定）；
   - `updateSessionTarget` 成功覆写 `sessions` 中对应行、同步刷新 `members` / `activeSessionReadOnly` / `activeSessionReadOnlyReason`、写 `recordRecentPreset`；失败写 `error` 返回 `false`；
   - `cloneSessionWithSameMembers` 校验失败时写 `error` 不调 IPC；成功时调 `createCollabSession` 并透传原 `groupId`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/session-launcher-prefs.test.ts src/lib/session-launcher-model.test.ts src/stores/ui.store.test.ts src/stores/session.store.test.ts`
Expected: FAIL（模块与导出不存在）。

- [ ] **Step 3: 实现 prefs、model、ui.store 与 session.store**

1. 实现 `renderer/src/lib/session-launcher-prefs.ts`：按 `momo.sessionLauncher.prefs.v1.<workspaceId>` 读写，严格字段校验与 try/catch 容错。
2. 实现 `renderer/src/lib/session-launcher-model.ts`：使用 `availableMembers` 过滤成员、定义和团队队长；使用 `fuzzyFilterRecords` 做跨类型搜索（字段：`name` weight 2 `fuzzy`，`description` weight 1 `substring`）。
3. 更新 `renderer/src/stores/ui.store.ts`：增加 `launcherHeight`（持久化 `ui.sessionLauncher.v1`）与 `sessionLauncher` 面板开关态；先保留 `pendingCollabDraft` 字段注释标记待 Task 7 彻底移除（避免 Task 5/7 之前 `TeamsPanel` 编译报错）。
4. 更新 `renderer/src/stores/session.store.ts`：在 `createCollabSession` 成功后调 `recordRecentPreset(workspaceId, presetFromTarget(target))`；实现 `updateSessionTarget` 与 `cloneSessionWithSameMembers`。

- [ ] **Step 4: 跑测试验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/session-launcher-prefs.test.ts src/lib/session-launcher-model.test.ts src/stores/ui.store.test.ts src/stores/session.store.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/lib/session-launcher-prefs.ts renderer/src/lib/session-launcher-prefs.test.ts renderer/src/lib/session-launcher-model.ts renderer/src/lib/session-launcher-model.test.ts renderer/src/stores/ui.store.ts renderer/src/stores/ui.store.test.ts renderer/src/stores/session.store.ts renderer/src/stores/session.store.test.ts
git commit -m "feat(renderer): add session launcher prefs, model, height persistence and store actions"
```

---

### Task 3: `TeamDialog` 支持预填成员与主 Agent

**Files:**
- Modify: `renderer/src/components/agent/TeamDialog.tsx:37-65`
- Modify: `renderer/src/components/agent/TeamDialog.test.tsx`

**Interfaces:**
- Produces: `TeamDialog` 新增可选 props `initialMemberIds?: string[]` 与 `initialLeaderId?: string`（仅在 `!editing` 创建模式生效）。

- [ ] **Step 1: 写失败测试**

在 `renderer/src/components/agent/TeamDialog.test.tsx` 新增用例：
- 传入 `initialMemberIds={['m1', 'm2']}` 与 `initialLeaderId="m2"` 时，打开弹窗即勾选 `m1`、`m2` 且 `m2` 标为队长；输入团队名点提交直接带 `memberInstanceIds: ['m1', 'm2']` 与 `leaderInstanceId: 'm2'` 调 `createTeam`；
- 传入的 `initialLeaderId` 不在 `initialMemberIds` 内时自动回落 `initialMemberIds[0]`；编辑态传入 `editing` 时忽略 `initial*`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/TeamDialog.test.tsx`
Expected: FAIL（props 不支持预填）。

- [ ] **Step 3: 实现 `TeamDialog` 预填初始值**

在 `TeamDialog.tsx` 扩展 `Props`，初始化 `selected` 与 `leaderId` 时在 `!editing` 分支读取 `initialMemberIds` 与 `initialLeaderId`（过滤空串、校验 leader 落在集合内）。

- [ ] **Step 4: 跑测试验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/TeamDialog.test.tsx`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/agent/TeamDialog.tsx renderer/src/components/agent/TeamDialog.test.tsx
git commit -m "feat(team): support initial member and leader prefill in TeamDialog"
```

---

### Task 4: 统一发起器核心组件（`SessionLauncher`）

**Files:**
- Create: `renderer/src/components/im/SessionLauncher.tsx`
- Create: `renderer/src/components/im/SessionLauncher.test.tsx`

**Interfaces:**
- Consumes: `session-launcher-prefs` / `session-launcher-model` / `ui.store`（Task 2）, `TeamDialog`（Task 3）, `Segmented` (`renderer/src/components/ui/Segmented.tsx`), `useAgentStore` / `useSessionStore` / `useWorkspaceStore`
- Produces:
  ```tsx
  export interface SessionLauncherProps {
    open: boolean;
    /** create = 完整新建发起器（宽 540，支持多选/标题/存为团队/拖拽调高）；switch = 空会话快切单选版（宽 340，高上限 420） */
    mode?: 'create' | 'switch';
    /** 锚点矩形；缺省居中偏上定位 */
    anchorRect?: { left: number; top: number; bottom: number; right: number } | null;
    /** 分组右键建会透传，建完自动归组并在顶部展示归组提示 */
    targetGroupId?: string | null;
    targetGroupName?: string | null;
    /** switch 模式当前命中的 TargetKey（显示勾选标记） */
    currentTargetKey?: string | null;
    /** switch 模式提交回调；create 模式内部调 createCollabSession */
    onPickTarget?: (target: CollabTarget) => Promise<boolean>;
    onClose: () => void;
  }
  export function SessionLauncher(props: SessionLauncherProps): JSX.Element | null;
  ```

- [ ] **Step 1: 写失败测试（`renderer/src/components/im/SessionLauncher.test.tsx`）**

覆盖完整规格与 Review Focus：
1. **默认态与分段切换**：打开自动聚焦搜索框；渲染 `Segmented` 三项「推荐 / 团队 N / 智能体 N」；推荐页按「常用 → 最近使用 → 不足 7 行补齐」渲染；空搜索态按 `Tab` 循环切换分段。
2. **单选直达**：点击独立智能体行或按 `Enter` 直接调 `createCollabSession(wsId, undefined, { type: 'agent', instanceId })` 并关闭；点击团队行调 `{ type: 'team', teamId }` 并关闭；点击临时组合行调 `{ type: 'members', ... }` 并关闭。
3. **跨类型模糊搜索（裁定 D3）**：输入关键词后分段降淡、总数等于「可用团队 + 可用智能体 + 有效临时组合」；跨类型匹配且高亮；超过 10 条命中显示前 10 条 + 截断提示。
4. **常用置顶**：点行尾图钉切换置顶并阻止冒泡不建会；满 6 条再置顶显示「常用最多置顶 6 项，请先取消一项」。
5. **多选协作、已选胶囊带、自定义标题（裁定 D2 & Review Focus #4）**：
   - 点智能体行尾勾选框或按 `Space` 进入多选态，顶部出现固定已选胶囊带；点胶囊主体切换主 Agent（皇冠转移），点 `×` 移出（移出主 Agent 自动顺延）；
   - 单选态先展开「自定义标题」并输入文本，再勾选成员进入多选态，标题框保持展开且提交透传该标题；
   - 直接在多选态下点击分段条右侧 `自定义标题 ▸` 同样能展开并提交标题；
   - 多选态下点击团队行或临时组合行直接以该现成班底发起并关闭（裁定 D3）。
6. **多选「存为团队…」（裁定 D1 & Review Focus #4）**：勾 ≥2 人后点 `存为团队…` 原地打开 `TeamDialog` 并预填成员与主 Agent；建团成功后清空多选、自动切到「团队」页签并高亮新创建的团队。
7. **未加入定义折叠（迁移自 `CollabSessionDialog.test.tsx`）**：智能体页底行折叠展示「另有 N 个已启用、未加入本工作空间的智能体」，展开可点 `+ 加入` 调 `addMember`；所属插件已停用的定义不出现。
8. **底缘拖拽调高 + 双击重置 + 小视口钳制（Review Focus #2）**：
   - 拖拽 `data-testid="launcher-height-resizer"` 向下 120px 松手，调 `setLauncherHeight(640)`；双击重置 `520`；
   - 当 `launcherHeight = 760` 且 `window.innerHeight = 620` 时，面板实算高度钳制为 `480px` 且持久化值保持 `760`。
9. **`mode="switch"` 单选快切**：宽 340px、无勾选框、无自定义标题与底缘拖拽手柄、当前项显示对勾、点击目标调 `onPickTarget` 并关闭。
10. **`Esc` 两级退出**：搜索框非空按 `Esc` 先清搜索不关闭；搜索框为空按 `Esc` 关闭发起器。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionLauncher.test.tsx`
Expected: FAIL（组件不存在）。

- [ ] **Step 3: 实现 `SessionLauncher.tsx`**

关键要点：
- 使用 Portal 挂到 `document.body`，透明点击外部遮罩（`z-40`）+ 面板本体（`z-50`），不盖暗色背景；
- 视口钳制计算 `left/top` 与高度（`clampLauncherHeightForViewport(launcherHeight, window.innerHeight)`，并监听 `window.resize` 更新可视高度）；
- 复用 `Segmented`、语义 token、36px 单行紧凑、底缘 4px `cursor-ns-resize` 手柄（`setPointerCapture` 走 try/catch jsdom 守卫，对齐 `Sidebar.tsx`）；
- 打开时若 `members`/`teams`/`definitions` 尚未加载，补调一次 `loadMembers`/`loadTeams`/`loadDefinitions`；
- 原地挂载 `TeamDialog`（创建新团后 `void loadTeams(workspace.id)` → 清空多选 → `setTab('team')` → `setActiveKey('team:' + newTeamId)`）。

- [ ] **Step 4: 跑测试验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionLauncher.test.tsx`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/SessionLauncher.tsx renderer/src/components/im/SessionLauncher.test.tsx
git commit -m "feat(im): implement unified SessionLauncher with tabs, recents, pinning and resizable height"
```

---

### Task 5: 侧栏顶栏改造、全局快捷键 `⌘/Ctrl+N` 与移除旧 `CollabSessionDialog`

**Files:**
- Modify: `renderer/src/components/im/SessionSidebarHeader.tsx:1-118`
- Modify: `renderer/src/components/im/SessionSidebarHeader.test.tsx`
- Modify: `renderer/src/components/layout/MainLayout.tsx:64-86`
- Modify: `renderer/src/components/layout/MainLayout.test.tsx`
- Delete: `renderer/src/components/im/CollabSessionDialog.tsx`
- Delete: `renderer/src/components/im/CollabSessionDialog.test.tsx`

**Interfaces:**
- Consumes: `SessionLauncher`（Task 4）, `ui.store.sessionLauncher` / `openSessionLauncher` / `closeSessionLauncher`（Task 2）, `DefaultAgentPickerDialog`

- [ ] **Step 1: 写失败测试（更新 `SessionSidebarHeader.test.tsx` 与 `MainLayout.test.tsx`）**

1. `SessionSidebarHeader.test.tsx`：
   - 渲染主按钮「新建会话」（含 `⌘N` 或 `Ctrl+N` 提示）与右侧紧凑 `aria-label="快速会话"` 图标按钮；
   - 默认智能体已设且可用时，⚡ 的 `title` 包含其名称，点 ⚡ 免面板直调 `createQuickSession`；无默认或默认所属插件停用时弹 `DefaultAgentPickerDialog`；
   - 点「新建会话」调 `openSessionLauncher` 并透传按钮锚点矩形。
2. `MainLayout.test.tsx`：
   - 在非 `im` 视图（如 `tasks`）按 `Ctrl/Cmd+N`：切回 `im` 视图并打开统一发起器（渲染 `SessionLauncher`）；
   - 当 `im` 侧边栏处于收起态（`sidebarCollapsed.im === true`）时按 `Ctrl/Cmd+N`：`SessionLauncher` 依然挂载并居中打开（不受 `ViewSidebar` 返回 `null` 影响）；
   - 焦点在普通输入框或页面任意处按 `Ctrl/Cmd+N` 均正确 `preventDefault()` 并打开统一发起器。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionSidebarHeader.test.tsx src/components/layout/MainLayout.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 改造 `SessionSidebarHeader`、`MainLayout` 并切接 `RoomList`、删除 `CollabSessionDialog`**

为避免侧边栏收起（`ViewSidebar` 返回 `null`）导致 `⌘/Ctrl+N` 打不开发起器，将全局 `<SessionLauncher>` 唯一挂载点放在 `MainLayout.tsx`：
1. 重写 `SessionSidebarHeader.tsx`：
   - 左主按钮（`h-[30px]`，`bg-surface-active text-accent-600 dark:text-accent-300`，`Plus 13px` + `新建会话` + 平台感知键帽 `⌘N` / `Ctrl+N`），点击量取按钮 `getBoundingClientRect()` 调 `openSessionLauncher({ anchorRect })`；
   - 右紧凑 ⚡ 按钮（`h-[30px] w-[30px]`，`Bolt 13px`，动态 `title` 读 `availableMembers(members).find(m => m.instanceId === workspace?.defaultAgentInstanceId)?.agentName`）；
   - 保留 `DefaultAgentPickerDialog` 挂载与 `needsDefaultAgent` 联动。
2. 更新 `MainLayout.tsx`：
   - 在现有 `keydown` 监听中补充 `(e.ctrlKey || e.metaKey) && (e.key === 'n' || e.key === 'N') && !e.shiftKey && !e.altKey` → `e.preventDefault(); setActiveView('im'); openSessionLauncher({ anchorRect: null })`（若侧边栏展开且按钮可读或统一居中/锚定）；
   - 在 `MainLayout` 根节点订阅 `ui.store.sessionLauncher` 并挂载唯一 `<SessionLauncher open={...} anchorRect={...} targetGroupId={...} targetGroupName={...} onClose={closeSessionLauncher} />`。
3. 替换 `RoomList.tsx` 中 `handleGroupCollabCreate` 为 `openSessionLauncher({ targetGroupId: group.id, targetGroupName: group.name, anchorRect: null })` 并移除对 `CollabSessionDialog` 的引用；删除 `CollabSessionDialog.tsx` 与 `CollabSessionDialog.test.tsx`。

- [ ] **Step 4: 跑测试与 typecheck 验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionSidebarHeader.test.tsx src/components/layout/MainLayout.test.tsx src/components/im/RoomList.test.tsx && npx pnpm@9.0.0 typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/SessionSidebarHeader.tsx renderer/src/components/im/SessionSidebarHeader.test.tsx renderer/src/components/layout/MainLayout.tsx renderer/src/components/layout/MainLayout.test.tsx renderer/src/components/im/RoomList.tsx
git rm renderer/src/components/im/CollabSessionDialog.tsx renderer/src/components/im/CollabSessionDialog.test.tsx
git commit -m "feat(im): replace dual sidebar buttons and CollabSessionDialog with SessionLauncher and Cmd/Ctrl+N"
```

---

### Task 6: 空会话顶栏对象胶囊快切（`SessionTargetCapsule` + `MiddlePanel`）

**Files:**
- Create: `renderer/src/components/im/SessionTargetCapsule.tsx`
- Create: `renderer/src/components/im/SessionTargetCapsule.test.tsx`
- Modify: `renderer/src/components/layout/MiddlePanel.tsx:194-226`

**Interfaces:**
- Consumes: `SessionLauncher` (`mode="switch"`, Task 4), `session.store.updateSessionTarget`（Task 2）, `targetKeyOf`（Task 2）
- Produces:
  ```tsx
  export interface SessionTargetCapsuleProps {
    session: SessionSummary;
    /** 当前会话已加载消息数（undefined 表示消息尚未拉取完成，保守视为不可切） */
    loadedMessageCount: number | undefined;
    /** 只读态点击打开右侧成员浮层 */
    onOpenMembers: () => void;
  }
  export function SessionTargetCapsule(props: SessionTargetCapsuleProps): JSX.Element | null;
  ```

- [ ] **Step 1: 写失败测试（`renderer/src/components/im/SessionTargetCapsule.test.tsx`）**

覆盖 W4 #8（存量 + builtin 锚点）：
1. **builtin 空会话可切**：`kind='chat'`、`readOnly=false`、`lastMessageAt=null`、`loadedMessageCount=0`、单成员 builtin「通用助手」→ 渲染带 `ChevronDown` 的按钮；点击展开 `SessionLauncher (mode="switch")`；点另一个可用智能体或团队调 `updateSessionTarget(session.id, target)` 并关闭浮层。
2. **消息拉取中不闪切态**：`loadedMessageCount === undefined` 时即使 `lastMessageAt === null` 也不允许切换。
3. **存量有消息会话只读**：`loadedMessageCount > 0` 或 `lastMessageAt !== null` → 渲染只读胶囊（无 `ChevronDown`），点击不弹快切菜单而调 `onOpenMembers`。
4. **任务执行会话隐藏**：`kind === 'task_execution'` → 返回 `null`。
5. **挂团空会话不与 `teamName` 徽标重复**：在 `MiddlePanel` 中，当渲染 `SessionTargetCapsule` 覆盖了挂团展示时不再重复画第二枚团队徽标。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionTargetCapsule.test.tsx`
Expected: FAIL（组件不存在）。

- [ ] **Step 3: 实现 `SessionTargetCapsule.tsx` 并接入 `MiddlePanel.tsx`**

1. 实现 `SessionTargetCapsule.tsx`：
   - 展示文本：挂团会话 → 团队名（带 `Users 12px`）；单成员 → `iconEmoji + agentName`；无团多人 → 叠放头像 + `leaderName 等 N 人`；
   - 计算 `canSwitch = session.kind === 'chat' && !session.readOnly && session.lastMessageAt === null && loadedMessageCount === 0`；
   - `canSwitch` 为真时点击按钮按按钮 `getBoundingClientRect()` 打开 `SessionLauncher`（`mode="switch"`，`currentTargetKey` 按当前 `teamId`/成员推导，`onPickTarget` 调 `updateSessionTarget`）；为假时点击调 `onOpenMembers`。
2. 更新 `MiddlePanel.tsx`：
   - 会话标题右侧，对 `activeSession && activeSession.kind === 'chat'` 渲染 `<SessionTargetCapsule session={activeSession} loadedMessageCount={messages?.length} onOpenMembers={() => setShowMembers(true)} />`；
   - 既有的 `activeSession?.teamName` 独立徽标仅在 `activeSession.kind !== 'chat'` 时保留（避免与普通会话胶囊里的团队名重复）。

- [ ] **Step 4: 跑测试验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionTargetCapsule.test.tsx src/components/layout/MiddlePanel.test.tsx`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/SessionTargetCapsule.tsx renderer/src/components/im/SessionTargetCapsule.test.tsx renderer/src/components/layout/MiddlePanel.tsx
git commit -m "feat(im): add SessionTargetCapsule for in-place target switching on empty sessions"
```

---

### Task 7: 全产品就近入口（右键菜单克隆 / 分组右键 / 成员卡 / 团队卡）与收尾清理

**Files:**
- Modify: `renderer/src/components/im/SessionContextMenu.tsx:110-173`
- Modify: `renderer/src/components/im/SessionContextMenu.test.tsx`
- Modify: `renderer/src/components/im/RoomList.tsx:1100-1180`（右键菜单渲染与回调区）
- Modify: `renderer/src/components/im/RoomList.test.tsx`
- Modify: `renderer/src/components/agent/MembersPanel.tsx:157-257`
- Modify: `renderer/src/components/agent/MembersPanel.test.tsx`
- Modify: `renderer/src/components/agent/TeamsPanel.tsx:85-195`
- Modify: `renderer/src/components/agent/TeamsPanel.test.tsx`
- Modify: `renderer/src/stores/ui.store.ts`（删除已无调用方的 `pendingCollabDraft`）

**Interfaces:**
- Consumes: `session.store.cloneSessionWithSameMembers`（Task 2）, `session.store.createCollabSession`, `ui.store.setActiveView('im')`, `ui.store.openSessionLauncher`

- [ ] **Step 1: 写失败测试**

1. `SessionContextMenu.test.tsx`：
   - `SessionContextMenu` 传入 `onClone` 时在「重命名」后、分隔线前渲染「用相同成员新开会话」并点击触发 `onClone`；不传 `onClone`（如 `task_execution` 会话）时不渲染该项；
   - `GroupContextMenu` 第二项文案为「新建会话…」，点击触发 `onCollabCreate`（或重命名为 `onOpenLauncher`）。
2. `RoomList.test.tsx`：
   - 普通会话右键点「用相同成员新开会话」调 `cloneSessionWithSameMembers`（含 **Review Focus #5**：失败时保留错误提示）；
   - `task_execution` 会话右键不出现「用相同成员新开会话」；
   - 分组右键点「新建会话…」打开统一发起器并带该 `group.id`。
3. `MembersPanel.test.tsx`：
   - 可用成员（含 builtin）卡片悬停操作条首位渲染「发起会话」，点击调 `createCollabSession(wsId, undefined, { type: 'agent', instanceId })` 并在成功后切到 `im` 视图；
   - 所属插件已停用的不可用成员卡片**不渲染**「发起会话」。
4. `TeamsPanel.test.tsx`：
   - 可用团队卡片头部渲染「发起会话」，点击调 `createCollabSession(wsId, undefined, { type: 'team', teamId })` 并在成功后切到 `im` 视图；
   - 队长所属插件停用的团队卡片上「发起会话」按钮置 `disabled` 且 `title` 含停用说明。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionContextMenu.test.tsx src/components/im/RoomList.test.tsx src/components/agent/MembersPanel.test.tsx src/components/agent/TeamsPanel.test.tsx`
Expected: FAIL。

- [ ] **Step 3: 实现四处就近入口并清理 `pendingCollabDraft`**

1. 更新 `SessionContextMenu.tsx`：`SessionContextMenu` 增可选 `onClone?: () => void`，在「重命名」与分隔线之间渲染「用相同成员新开会话」；`GroupContextMenu` 第二项文案改为 `新建会话…`。
2. 更新 `RoomList.tsx`：对 `menu.session.kind === 'chat'` 传入 `onClone={() => void cloneSessionWithSameMembers(menu.session, members, teams)}`（`task_execution` 不传）。
3. 更新 `MembersPanel.tsx`：在 `MemberCard` 悬停操作条首位，仅 `!isUnavailable` 时渲染 `发起会话`（`MessageSquare 11px`，`bg-surface-active text-accent-600 dark:text-accent-300`），点击建会成功后 `setActiveView('im')`。
4. 更新 `TeamsPanel.tsx`：在团队卡头部「编辑 / 删除」左侧渲染 `发起会话`，队长不可用时 `disabled` + `title`；删除 `TeamDialog` 的 `pendingCollabDraft` 回填死分支。
5. 全局 grep 确认 `pendingCollabDraft` 已零引用后，从 `ui.store.ts` 清除。

- [ ] **Step 4: 跑测试与 typecheck 验证通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/SessionContextMenu.test.tsx src/components/im/RoomList.test.tsx src/components/agent/MembersPanel.test.tsx src/components/agent/TeamsPanel.test.tsx src/stores/ui.store.test.ts && npx pnpm@9.0.0 typecheck`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/components/im/SessionContextMenu.tsx renderer/src/components/im/SessionContextMenu.test.tsx renderer/src/components/im/RoomList.tsx renderer/src/components/im/RoomList.test.tsx renderer/src/components/agent/MembersPanel.tsx renderer/src/components/agent/MembersPanel.test.tsx renderer/src/components/agent/TeamsPanel.tsx renderer/src/components/agent/TeamsPanel.test.tsx renderer/src/stores/ui.store.ts
git commit -m "feat(im): add quick-launch actions in context menus, MembersPanel and TeamsPanel"
```

---

### Task 8: 文档同步、全量门禁、预览定值对照与真机验收

**Files:**
- Modify: `docs/specs/2026-10-22-session-ux-enhancements-design.md`（§3.1 就地加注单成员归 `'quick'`）
- Modify: `AGENTS.md`（项目概述 + 关键文档补记本次改动与取数）
- Modify: `.omo/feature-matrices/2026-12-14-session-creation-ux.md`（W5 逐格回填证据）

- [ ] **Step 1: 全量静态检查与构建**

Run:
```bash
npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
cd electron && npx pnpm@9.0.0 build
```
Expected: typecheck / lint / electron build 全部零报错；核对新增测试文件无 ESLint 报错（electron 测试文件手动跑 `npx eslint tests/im/session-update-target.test.ts`）。

- [ ] **Step 2: 依次跑双 workspace 全量测试（避免并行抢占沙箱测试预算）**

Run:
```bash
cd electron && node scripts/test.mjs
cd ../renderer && npx pnpm@9.0.0 vitest run
```
Expected: 全部通过，核对文件数与用例数相对基线只增不减；核对 `~/.momo-studio/state.db-wal` 修改时间未被测试改写。

- [ ] **Step 3: 预览定值对照 + 隔离实例真机验收（`momo-ui-preview-rules` & `momo-acceptance`）**

1. 核对定值清单（30px 顶栏按钮、540px 发起器宽、520px 默认高 / 360px 最小高 / 底缘拖拽调高持久化、36px 单行紧凑、Segmented / Badge 原子件、340px 空会话快切、明暗双主题）。
2. 启动隔离 profile 真实 App，验证 W4 #8 三锚点：
   - builtin「通用助手」点 ⚡ 进空会话 → 顶栏对象胶囊快切到另一单 Agent / 团队；
   - 存量有消息会话胶囊只读 + 右键「用相同成员新开会话」；
   - 停用某插件后，其插件智能体从「常用 / 最近 / 智能体 / 搜索 / 成员卡发起按钮」全部消失，重新启用后原置顶恢复；
   - 多选勾选 3 人 → 胶囊带切主 Agent → 点「存为团队…」建团切到团队页高亮 → 发起团队会话；
   - 底缘拖拽拉高发起器、关闭重开高度保留、双击重置 520px。
3. 截图对照预览无偏差，将测试名、截图路径与结果回填至 `.omo/feature-matrices/2026-12-14-session-creation-ux.md` W5 节。

- [ ] **Step 4: 更新 `docs/specs/2026-10-22-session-ux-enhancements-design.md` §3.1 注释与 `AGENTS.md`，提交收尾**

```bash
git add docs/specs/2026-10-22-session-ux-enhancements-design.md AGENTS.md
git commit -m "docs: document unified session creation launcher and update session_type spec note"
```
