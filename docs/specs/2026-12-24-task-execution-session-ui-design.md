# 任务执行会话界面开放——设计

- 日期：2026-12-24
- 状态：已实施（2026-12-24，分支 `feat/task-execution-session-ui`）
- 取舍一句话：**「本地任务执行会话不是异类——标题旁对象标签可点开成员列表、可临时切模型、协作型执行会话有运行面板；只读委派跟踪仍只读」**
- 上游：负责人 2026-12-24 反馈（「任务看板 → 新建/编辑任务选了委派目标 → 启动」生成的执行会话里：标题旁对象标签点不动、没有模型切换按钮、右侧没有运行 tab）。复现样本：隔离实例会话「任务 #T-077: 团队任务测试」（`kind='task_execution'`、`team_id` 挂「山海小队」4 成员、2 条派发链在跑/已完、open 周期锚点；证据 `.omo/qa-reports/2026-12-24-t77-repro/`）。

## 1. 问题与复现

任务看板把任务委派给智能体 / 团队启动后，会为它建一个本机执行会话（`sessions.kind='task_execution'`；团队目标经 `createTeamTaskRoom`：成员=团队快照、`session_type=NULL`、`team_id` 挂团；单智能体目标经 `createNewTaskRoom`：成员=assignee、`session_type=NULL`）。这个会话的聊天输入面与普通会话同构（`MiddlePanel` 的 `localExecution` 分支照常渲染 `MessageList` / `InputToolbar` / `MentionInput`），但界面里有三处按 `kind === 'chat'` 设了闸，把它当成了二等公民：

| # | 负责人报的症状 | 根因（复现确认） |
|---|---|---|
| ① | 标题旁「山海小队」标签点不动 | `MiddlePanel` 对非 chat 会话只渲染静态 `<span>` 团队徽标（不可点）；`SessionTargetCapsule` 自身对 `kind !== 'chat'` 直接返回 null |
| ② | 没有模型切换按钮 | `MiddlePanel` 只在 `kind === 'chat' && !readOnly` 渲染 `SessionModelChip`；`SessionModelChip` 自身也守 `kind !== 'chat'` 闸；主进程 `setSessionModelOverride` 对 `kind !== 'chat'` 抛「任务执行会话不支持切换模型」 |
| ③ | 右侧栏没有运行 tab | `RightDock` 的 `runAvailable` 与 `RunPanel` 的挂载守卫都只看 `deriveSessionType(session) === 'collab'`，而 `deriveSessionType` 对 `kind === 'task_execution'` 优先返回 `'task_execution'` |

## 2. 目标 / 非目标 / 反目标

**目标**
1. 任务执行会话标题旁的对象 / 团队标签可点开成员浮层（即 `MembersPanel`）；团队标签不再重复渲染。
2. 本地任务执行会话头部显示主智能体的模型芯片，可切会话临时模型（落临时行、系统行、推送、按轮生效，不触发重配置），规则与普通会话一致。
3. 协作型任务执行会话（团队任务执行会话、团队外派进站会话）在右侧栏提供运行 tab（周期分组 / 派发链卡，含自动切 tab 与活跃点）。
4. 不改普通会话与只读委派跟踪会话的既有行为。

**非目标**
- 不开放任务执行会话的空会话换对象（`session:updateTarget` 的 `kind==='chat'` 守卫保留；任务执行会话的胶囊恒为只读态）。
- 不为单智能体任务执行会话提供运行面板（无派发、无周期）。
- 不改 `deriveSessionType` 本身——`kind === 'task_execution'` 仍优先返回 `'task_execution'`（会话列表图标等继续以它为准）。
- 不改「用相同成员新开会话」对任务执行会话的拒绝、不改只读跟踪会话的远端面板与 steer 输入面。
- 不改任务生命周期 / 派发链 / 周期引擎。

**反目标**
- 任务执行会话的胶囊仍渲染静态不可点团队徽标（或与胶囊重复渲染两份团队标签）。
- 让只读委派跟踪会话出现模型芯片或通过主进程切模型校验。
- 在 `RunPanel` 或 `RightDock` 里各写一份运行面板可得性判定（单源 `isRunPanelAvailable`）。
- 只按 `sessionType === 'collab'` 判运行面板（`createTeamTaskRoom` 不写 `session_type`，团队执行会话恒为 NULL）。
- 给快速会话 / 单智能体任务执行会话 / 跟踪会话显示空运行面板。

## 3. 设计

### 3.1 对象与团队标签：胶囊统一承载（`SessionTargetCapsule` + `MiddlePanel`）

- `SessionTargetCapsule` 去掉 `kind !== 'chat'` 的早退（`canSwitch` 仍要求 `kind === 'chat' && !readOnly && !hasLinkedTask && lastMessageAt === null && loadedMessageCount === 0`）。
  - 任务执行会话恒为只读态（`data-switchable="false"`、无 `ChevronDown`），点击走既有 `onOpenMembers()` → 打开右侧成员浮层。
  - 展示形态沿用既有分支：挂团 → 团队图标 + 团队名；无团单成员 → 成员 emoji + 名称（主智能体）；无团多成员 → 叠放头像 +「主智能体 等 N 人」。
  - 无团队且无成员的不可切换会话（如只读委派跟踪会话）仍返回 null，不占位。
- `MiddlePanel` 对所有 `activeSession` 渲染胶囊，并删除原 `kind !== 'chat' && teamName` 的独立静态团队徽标分支（团队标签统一由胶囊承载，`title` 文案不变）。
- 只读委派跟踪会话（`delegation_role='out'`，无成员、无团）行为不变：不显示胶囊、不显示团队徽标、远端面板照旧。

### 3.2 会话临时模型：本地任务执行会话开放（`SessionModelChip` + `MiddlePanel` + `session-ops`）

- `MiddlePanel` 芯片渲染闸：`activeSession.kind === 'chat' && !activeSession.readOnly` → `activeSession && !activeSession.readOnly`。
- `SessionModelChip` 组件自身去掉 `session.kind !== 'chat'` 闸（保留 `session.readOnly` 与「主智能体 / 清单成员缺失返回 null」）；`leaderOf(session.members ?? [])` 对缺 `members` 的旧夹具防御。
- 主进程 `setSessionModelOverride` 去掉 `if (session.kind !== 'chat') throw new Error('任务执行会话不支持切换模型')`；`isDelegationTrackingSession(sessionId)` 的只读守卫保留。
- 其余链路零改动：`getSessionMembersInfo` / `resolveTurnModel` 对任意 kind 已可用；写库、系统行文案、`session:message` 推送、`session:listChanged`、按轮下发、不触发重配置都走既有实现。
- 团队任务执行会话点芯片切主智能体 → 仍按既有规则弹「同步到其他成员？」；成员面板 `MembersPanel` 的模型控件对本地任务执行会话也随之可用（同一个 IPC）。
- 只读委派跟踪会话：界面不渲染芯片；主进程仍抛「只读会话（委派跟踪）不支持切换模型」。

### 3.3 运行面板：协作型任务执行会话可得（`lib/session-type.ts` + `RightDock` + `RunPanel`）

新增单源 `renderer/src/lib/session-type.ts` 的 `isRunPanelAvailable(s)`：

```ts
export function isRunPanelAvailable(
  s: Pick<SessionSummary, 'kind' | 'sessionType' | 'members'>,
): boolean {
  if (deriveSessionType(s) === 'collab') return true;
  return s.kind === 'task_execution' && (s.sessionType === 'collab' || (s.members?.length ?? 0) > 1);
}
```

- `RightDock` 的 `runAvailable` 与 `RunPanel` 的挂载守卫都改调它（单源）。
- 覆盖：
  - 普通协作会话：`deriveSessionType === 'collab'` → 可得（与改前一致）。
  - 团队任务执行会话：`session_type=NULL`、成员=团队快照（多成员）→ 可得。
  - 团队外派进站会话：`createCollabSession(..., { kind: 'task_execution' })` 写 `session_type='collab'`（即便成员数为 1 也应得）→ 可得。
  - 单智能体任务执行会话（成员 1、无 `session_type`）→ 不可得；只读跟踪会话（无成员、无 `session_type`）→ 不可得；快速会话 → 不可得。
- 自动切运行 tab 与活跃点沿用既有 `runLive`（open 周期锚点 **或** 本会话非终态 dispatch 链）；`effectiveTab` 的回落兜底不变。

## 4. 测试与回归锁

- `renderer/src/components/im/SessionTargetCapsule.test.tsx`：团队任务执行会话 → 可点团队胶囊、`data-switchable=false`、点击调 `onOpenMembers`、不弹快切浮层；单智能体任务执行会话 → 主智能体名胶囊；无成员无团跟踪会话 → null。
- `renderer/src/components/layout/MiddlePanel.test.tsx`：本地团队任务执行会话 → 渲染芯片 + 胶囊（团队名仅 1 份、点击开成员浮层）；本地单智能体任务执行会话 → 芯片 + 主智能体胶囊；只读跟踪任务执行会话 → 仍不渲染芯片（远端面板）。
- `renderer/src/components/im/SessionModelChip.test.tsx`：本地任务执行会话（有主智能体、非只读）→ 渲染芯片；无成员任务执行会话 / 只读会话 → null。
- `renderer/src/lib/session-type.test.ts`：`isRunPanelAvailable` 正反用例（collab / quick / 团队任务 / 单智能体任务 / 零成员 / `session_type=collab`）。
- `renderer/src/components/layout/RightDock.test.tsx`：团队任务执行会话有运行 tab、open 周期自动切并显示活跃点；无 open 周期默认浏览器 tab；单智能体任务执行会话无运行 tab。
- `renderer/src/components/im/RunPanel.test.tsx`：团队任务执行会话渲染面板；单智能体任务执行会话 / 未选会话不渲染。
- `electron/tests/im/set-model-override.test.ts`：本地任务执行会话允许切换与清除（临时行、系统行、推送、`resolveTurnModel` 生效、不触发重配置）；原「任务执行会话」校验拒绝用例删除（只读跟踪拒绝仍保留）。
- 先红后绿：新增 / 改写的用例在改动前代码上确认失败（10 条界面 + 1 条主进程），实现后全绿。

## 5. 文档就地加注与已知限制

- 就地加注：`2026-12-14-session-creation-ux-design.md` §3.3（胶囊对任务执行会话开放、静态团队徽标退役）；`2026-12-15-member-session-model-override-design.md`（非目标第 2 条、§7.2、§9.3、附录 D）；`2026-12-01-team-scoped-capabilities-design.md` §8（团队徽标并入胶囊）；`2026-11-22-conversation-cycle-model-design.md` §8.3（运行面板对协作型任务执行会话开放）。
- 已知限制：
  - 团队任务执行会话的运行面板按会话成员数兜底；团队只有 1 个成员时无运行 tab（与「无派发对象」语义一致）。
  - 任务执行会话的对象胶囊恒不可切换（不提供换目标入口）。
  - 对象胶囊 / 模型芯片在任务执行会话里的点击、切模型、成员浮层交互与普通会话同一套组件，无额外差异逻辑。
