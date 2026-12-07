# 插件总闸覆盖插件智能体（附资源库随工作空间切换）实施计划（2026-12-05）

> **给执行者：** REQUIRED SUB-SKILL：用 superpowers:subagent-driven-development（或 superpowers:executing-plans）按任务逐条实现，步骤用复选框（`- [ ]`）跟踪。依据：`docs/specs/2026-12-05-plugin-master-switch-agents-design.md`（下称「设计」；裁定编号 U / R 见其 §9）。消费面矩阵：`.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md`（gitignored，随 worktree 走）。主进程在前（Task 1、3–9），渲染层在后（Task 10、12–14）；**Task 11 是界面预览门禁，要停下来等用户确认**后才做 Task 12–14 的界面改动。

**Goal:** 插件在某个工作空间停用后，它自带的智能体在该工作空间保留但不可用（不进候选名单、不能启动、不被拉起、不被派发 / 指派），重新启用后原样恢复；另修资源库的插件启停开关不随工作空间切换刷新。

**Architecture:** 数据一行不动。主进程加一个现算的判定函数（`agent/definition-availability.ts`）、一道拉起总闸（`buildSpawnOpts` 首行 + 注册前复核）、各动作入口的提前拒绝，以及列表载荷上的 `unavailableReason` 字段；停用时对插件智能体成员执行「挂起」（成员级停止的运行时面，不写 `last_running`）。渲染层经一个 helper 判在线态，候选类列表不列、管理类列表标「插件已停用」。

**Tech Stack:** Electron 主进程（CommonJS、better-sqlite3、vitest 经 `electron/scripts/test.mjs`）；React + zustand（renderer，vitest + Testing Library，单测贴源）。

## Global Constraints

- 注释与文档中文；代码标识符英文；TypeScript strict：禁 `any` / `@ts-ignore` / `as any`；`npx pnpm@9.0.0 lint` 0 错误（electron 的 lint 不扫 tests/）。
- 测试命令：主进程 `cd electron && node scripts/test.mjs tests/<路径>`（不裸跑 vitest / node——原生模块只认 Electron ABI）；渲染层 `cd renderer && npx pnpm@9.0.0 vitest run src/<路径>`；全量命令后面什么都不加。主进程测试文件放 `electron/tests/` 对应子目录，渲染层测试贴源。
- 主进程测试的库一律 `process.env.AP_USER_DATA_DIR = <临时目录>` + `runMigrations()` + `closeDb()`，不自己拼 `~/.momo-studio`。
- 回归锁先红后绿；锁「某事不发生」的用例按 `momo-test-rules` 做变异证明（至少两种形态），红 / 还原 / 绿的输出写进实现报告。
- 任务 / run / 人工请求的状态只经 `lifecycle-runs.ts` 与既有服务单点写入；本计划不改状态机的边。
- 可用性判定与「在线」判定各只有一个入口：主进程 `agent/definition-availability.ts`，渲染层 `lib/member-status.ts`。渲染层生产代码不裸读 `.lastRunning`（Task 10 起有源码读取型锁）。
- 渲染层只用语义 token、lucide-react 图标（16px / stroke 1.75）；界面标记的样式值以 Task 11 预览定值为准。
- 不动版本号 / CHANGELOG / AGENTS.md / 设计文档（Task 15 由控制器处理）。Conventional Commits，中文 subject。
- 文案逐字（`X` = 智能体显示名，`T` = 任务或团队名——止损回执里是任务 id，`N` = 计数）：

  | 场景 | 文案 |
  |---|---|
  | 界面标记 | `插件已停用` |
  | 加入工作空间 | `所属插件在本工作空间已停用，无法加入：「X」` |
  | 拉起总闸 | `无法启动「X」：所属插件在本工作空间已停用` |
  | 注册时复核 | `无法启动：所属插件在本工作空间已停用` |
  | 设为默认智能体 | `「X」所属插件在本工作空间已停用，不能设为默认智能体` |
  | 协作会话 | `「X」所属插件在本工作空间已停用，不能作为会话成员`；团队：`团队「T」的队长所属插件在本工作空间已停用，无法创建会话` |
  | 团队 | `「X」所属插件在本工作空间已停用，不能加入团队或设为队长` |
  | 发消息 | 队长：`主 agent「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员`；@ 到的非队长成员：`「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员` |
  | 任务指派 | `指派的智能体「X」所属插件在本工作空间已停用`；团队：`团队「T」的队长所属插件在本工作空间已停用` |
  | 启动 / 恢复任务 | `任务「T」的执行智能体「X」所属插件在本工作空间已停用，启用插件后再启动` / `…再恢复` |
  | 答复人工请求 | `该请求的接待智能体「X」所属插件在本工作空间已停用——启用插件后再答复` |
  | 暂停原因 | `agent 运行时已被系统停止（所属插件已停用）` |
  | 止损回执（在跑链） | `子 agent 运行时已被系统停止（所属插件已停用）· 已产出文件变更 N 处 · 工具调用 N 次（截至停止）。产出已落盘，插件启用后可用 dispatch_followup(T) 续作。` |
  | 止损回执（排队链） | `子 agent 运行时已被系统停止（所属插件已停用），任务尚未开始执行。插件启用后可用 dispatch_followup(T) 续作。` |
  | 拉起失败气泡标题 | `智能体未能启动：所属插件在本工作空间已停用` |
  | 会话只读提示 | `会话的智能体所属插件已停用，会话只读（历史可查看）` |
  | 插件详情提示行 | `所属插件在当前工作空间已停用，以下能力不可用` |

  其它错误的既有文案逐字不变（含失败气泡的旧标题「智能体未能启动：模型服务不可用（供应商已删除或密钥丢失）。请到 设置 → 模型服务 检查配置后重发」与既有止损回执）。

## Review Focus

1. **停用瞬间在途的拉起**：过了首行闸、`await` 之后插件才停用，再注册——不能留下在册的 runner。→ Task 3「注册时复核」用例。
2. **「添加智能体」被拒时不能留下半截**：`agent:addMember` 在走到总闸前已经写了模型绑定和成员行。→ Task 4 首行闸 + 零副作用断言。
3. **不是插件的成员、没跑迁移的测试库**：判定不得触库、不得抛错，否则 builtin / 自定义智能体在测试里集体变不可用。→ Task 1「非插件定义不触库」。
4. **队长可用、只是 @ 到一个不可用的非队长成员**：只拒这一条消息，队长照常可聊；只读判定不得被连坐。→ Task 5 两条用例。
5. **编辑一个已指派给不可用智能体的任务**：下拉不能悄悄把当前指派清掉。→ Task 14「编辑任务下拉保留禁用选项」。

---

## Task 1: 判定函数、契约字段与共用夹具

**Files:**
- Create: `electron/src/main/agent/definition-availability.ts`
- Create: `electron/tests/agent/availability-fixture.ts`
- Modify: `electron/src/main/agent/types.ts`（`WorkspaceAgentMember`、`AgentDefinition`）
- Modify: `electron/src/main/agent/agent-queries.ts:101`（`rowToMember`）、`:120`（`listAgentDefinitions`）
- Modify: `electron/src/main/im/session-ops.ts:66`（`SessionMemberInfo`）、`:382`（`getSessionMembersInfo`）
- Modify: `renderer/src/ipc/types.d.ts`（`WorkspaceAgentMember`、`SessionMemberInfo`、`AgentDefinition` 三处 + 新类型）
- Test: `electron/tests/agent/definition-availability.test.ts`

**Interfaces:**
- Produces（后续所有主进程任务都用）：
  ```ts
  // agent/definition-availability.ts —— 叶子模块：只依赖 plugin/registry 与 storage/db
  export type AgentUnavailableReason = 'plugin_disabled';
  export class AgentUnavailableError extends Error { readonly reason: 'plugin_disabled'; constructor(message: string) }
  export function pluginIdOfAgentDef(defId: string): string | null;
  export function agentUnavailableReason(defId: string, workspaceId: string): AgentUnavailableReason | null;
  export function memberUnavailableReason(instanceId: string): AgentUnavailableReason | null;
  export function assertAgentDefAvailable(defId: string, workspaceId: string, displayName?: string): void;
  ```
  `assertAgentDefAvailable` 不可用时抛 `AgentUnavailableError`，message 为 `` 无法启动「${displayName ?? '该智能体'}」：所属插件在本工作空间已停用 ``。
- Produces（契约字段，三处都是**可选**，缺省 = 可用）：`WorkspaceAgentMember.unavailableReason?: AgentUnavailableReason | null`、`SessionMemberInfo.unavailableReason?: AgentUnavailableReason | null`、`AgentDefinition.unavailableReason?: AgentUnavailableReason | null`。`listAgentDefinitions()` 不传工作空间时该字段为 `undefined`。
- Produces（测试夹具，后续主进程任务共用）：
  ```ts
  // tests/agent/availability-fixture.ts
  export const AV = { pluginId: 'pg', wsOn: 'ws-on', wsOff: 'ws-off', pluginDef: 'plugin:pg:x', customDef: 'cust-y',
                      instOn: 'inst-on', instOff: 'inst-off', instCust: 'inst-cust' } as const;
  export function setupAvailabilityWorld(): string;             // 返回 tmpRoot：设 env、迁移、种全部种子
  export function teardownAvailabilityWorld(tmpRoot: string): void;
  export function seedWorkspaces(ids: readonly string[]): void; // workspaces (id, name, directory_path, owner_id)
  export function seedProvider(): void;                         // model_providers 'pid'（buildSpawnOpts 用，写法抄 tests/agent/spawn-helpers-tools.test.ts:47）
  export function seedPluginWithEnablement(): void;             // plugins 'pg'（upsertPlugin）；ws-on 启用、ws-off 停用
  export function seedPluginAgentDef(defId?: string, name?: string): void;  // source='plugin'，模型 pid / m，默认 AV.pluginDef / 'X'
  export function seedCustomDef(defId?: string, name?: string): void;       // source='custom'，默认 AV.customDef / 'Y'
  export function seedMember(instanceId: string, wsId: string, defId: string, lastRunning?: number): void;
  // setupAvailabilityWorld 种下的世界：inst-on∈ws-on（插件智能体，可用）；inst-off∈ws-off（插件智能体，不可用）；inst-cust∈ws-off（自定义智能体，可用）
  ```

- [ ] **Step 1：写夹具与失败的测试**

  `definition-availability.test.ts`（`beforeEach` 取 `tmpRoot = setupAvailabilityWorld()`，`afterEach` 调 `teardownAvailabilityWorld(tmpRoot)`）：
  ```ts
  it('插件智能体：启用的 ws 可用、停用的 ws 不可用；非插件定义恒可用；插件不存在同样算不可用', () => {
    expect(agentUnavailableReason(AV.pluginDef, AV.wsOn)).toBeNull();
    expect(agentUnavailableReason(AV.pluginDef, AV.wsOff)).toBe('plugin_disabled');
    expect(agentUnavailableReason(AV.customDef, AV.wsOff)).toBeNull();
    expect(agentUnavailableReason('plugin:gone:y', AV.wsOff)).toBe('plugin_disabled');
    expect(pluginIdOfAgentDef(AV.pluginDef)).toBe('pg');
    expect(pluginIdOfAgentDef(AV.customDef)).toBeNull();
  });
  it('assertAgentDefAvailable：不可用抛 AgentUnavailableError（文案逐字）；可用不抛', () => {
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff, 'X')).toThrow(AgentUnavailableError);
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOff, 'X')).toThrow('无法启动「X」：所属插件在本工作空间已停用');
    expect(() => assertAgentDefAvailable(AV.pluginDef, AV.wsOn, 'X')).not.toThrow();
    expect(() => assertAgentDefAvailable(AV.customDef, AV.wsOff, 'Y')).not.toThrow();
  });
  it('非插件定义不触库：关库后判定仍返回 null', () => {
    closeDb();
    expect(agentUnavailableReason(AV.customDef, AV.wsOff)).toBeNull();
  });
  it('成员三处清单都带原因；定义清单只在传工作空间时带', () => {
    expect(Object.fromEntries(listMembers(AV.wsOff).map((m) => [m.instanceId, m.unavailableReason ?? null])))
      .toEqual({ 'inst-cust': null, 'inst-off': 'plugin_disabled' });
    expect(getMemberByInstanceId('inst-off')!.unavailableReason).toBe('plugin_disabled');
    expect(memberUnavailableReason('inst-on')).toBeNull();
    expect(memberUnavailableReason('no-such-inst')).toBeNull();
    expect(listAgentDefinitions(AV.wsOff).find((d) => d.id === AV.pluginDef)!.unavailableReason).toBe('plugin_disabled');
    expect(listAgentDefinitions().find((d) => d.id === AV.pluginDef)!.unavailableReason).toBeUndefined();
  });
  it('会话成员信息带原因', () => {
    const sid = insertSession({ workspaceId: AV.wsOff, title: 't', kind: 'chat', titleAuto: false }).id;
    addSessionMember(sid, AV.instOff, true);
    expect(getSessionMembersInfo(sid)[0]!.unavailableReason).toBe('plugin_disabled');
  });
  ```
  （`insertSession` / `addSessionMember` 的调用写法抄 `electron/tests/im/session-service.test.ts`。）

- [ ] **Step 2：跑测试，确认红**

  Run: `cd electron && node scripts/test.mjs tests/agent/definition-availability.test.ts`
  Expected: FAIL——模块 `definition-availability` 不存在。

- [ ] **Step 3：实现**
  - `definition-availability.ts` 按 Interfaces 的签名实现。规则：定义 id 不以 `plugin:` 开头 → 立即返回 null，不触库；`memberUnavailableReason` 查 `workspace_agent_members` 取定义 id 与工作空间，成员行不存在 → null，`workspace_agent_members` 表不存在（没跑迁移的测试库）→ null，其余读库错误照常抛（表是否存在的判定写法抄 `agent/runtime-roles.ts` 的 `tasksTablePresent`）。
  - `rowToMember`：`unavailableReason: agentUnavailableReason(row.agent_definition_id, row.workspace_id)`。`listAgentDefinitions(workspaceId)`：传了工作空间才附 `unavailableReason`，注释改写参数语义（「可用性判定的工作空间上下文」，R15）。
  - `getSessionMembersInfo`：SELECT 补 `a.workspace_id, d.id AS agent_definition_id`，映射时算原因。
  - 三个类型加可选字段；`types.d.ts` 加 `export type AgentUnavailableReason = 'plugin_disabled';`。两个 workspace 都 typecheck。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 → PASS；`cd electron && node scripts/test.mjs tests/agent/spawn-helpers-team-scope.test.ts tests/im/session-service.test.ts tests/agent/team-crud.test.ts` → PASS（消费这些载荷的既有用例不受影响）；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/agent/definition-availability.ts electron/src/main/agent/types.ts electron/src/main/agent/agent-queries.ts electron/src/main/im/session-ops.ts renderer/src/ipc/types.d.ts electron/tests/agent/availability-fixture.ts electron/tests/agent/definition-availability.test.ts
  git commit -m "feat: 插件智能体可用性判定函数与列表载荷的不可用原因字段"
  ```

---

## Task 2: 资源库随工作空间切换重拉（问题 ①，R14）

**Files:**
- Modify: `renderer/src/stores/resource.store.ts`（`ResourceStore` 接口 + 新 action `initWorkspaceSync`，挨着 `initResourceChanged:398`）
- Modify: `renderer/src/components/resource-library/ResourceLibraryView.tsx:85-91`（挂载 effect 里一并调用）
- Test: `renderer/src/stores/resource.store.test.ts`、`renderer/src/components/resource-library/ResourceLibraryView.test.tsx`

**Interfaces:**
- Produces: `useResourceStore.getState().initWorkspaceSync(): () => void`——幂等订阅（重复调用返回同一个解订阅句柄，不重复订阅），订阅 `useWorkspaceStore`，活动工作空间 id 变为非 null 时调 `load()`；变为 null 时不拉。另导出 `__resetWorkspaceSyncForTest()`（解订阅并复位幂等标志，仓库 `__xxxForTest` 惯例），测试文件 `afterEach` 调它。
- 测试夹具：`mkPluginItem(id, enabled)` = 一条 `type: 'plugin'`、`plugin: { id, state: 'active', devSource: false, sourcePath: null, components: [], enabled }` 的 `ResourceItem`（其余字段沿用该文件既有的 item 工厂）。

- [ ] **Step 1：写失败的测试**

  `resource.store.test.ts`（mock 写法沿用该文件；`afterEach` 里调 `__resetWorkspaceSyncForTest()`）：
  ```ts
  it('活动工作空间变化 → 重拉并带新的 workspaceId，items 随之更新', async () => {
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockResolvedValue([mkPluginItem('p1', true)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    await waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['p1']));
    expect(resourceList).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws-a' }));
    resourceList.mockResolvedValue([mkPluginItem('p2', false)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['p2']));
    expect(resourceList).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws-b' }));
  });
  it('连切两次：先发后到的旧响应不落地，只有最后一次的结果留在 items', async () => {
    useResourceStore.getState().initWorkspaceSync();
    let releaseA: (v: ResourceItem[]) => void = () => {};
    resourceList.mockImplementationOnce(() => new Promise<ResourceItem[]>((r) => { releaseA = r; }));
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    resourceList.mockResolvedValue([mkPluginItem('late', true)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['late']));
    releaseA([mkPluginItem('stale', true)]);
    await Promise.resolve(); await Promise.resolve();
    expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['late']);
  });
  it('幂等：重复调用不重复订阅；没有活动工作空间时不拉', async () => {
    useResourceStore.getState().initWorkspaceSync();
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    expect(resourceList).not.toHaveBeenCalled();
    resourceList.mockResolvedValue([]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    await waitFor(() => expect(resourceList).toHaveBeenCalledTimes(1));
  });
  ```
  `ResourceLibraryView.test.tsx` 新增一条：挂载后 `initWorkspaceSync` 被调用一次（`vi.spyOn(useResourceStore.getState(), 'initWorkspaceSync')` 写法沿用该文件对 store action 的 spy 惯例）。
- [ ] **Step 2：跑测试，确认红**

  Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/resource.store.test.ts src/components/resource-library/ResourceLibraryView.test.tsx`
  Expected: FAIL——`initWorkspaceSync` 不是函数。
- [ ] **Step 3：实现**
  - `resource.store.ts`：接口加 `initWorkspaceSync: () => () => void`；模块级 `let workspaceSyncSubscribed = false;` 与订阅句柄；实现照 `initResourceChanged` 的幂等写法——`useWorkspaceStore.subscribe((s, prev) => { if (s.activeWorkspaceId !== prev.activeWorkspaceId && s.activeWorkspaceId !== null) void get().load(); })`。导出 `__resetWorkspaceSyncForTest()`：解订阅、句柄与标志复位。
  - `ResourceLibraryView.tsx:85-91` 的 effect 里调用 `useResourceStore.getState().initWorkspaceSync()`。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 → PASS；`cd renderer && npx pnpm@9.0.0 vitest run` → 全量 0 failed；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/stores/resource.store.ts renderer/src/components/resource-library/ResourceLibraryView.tsx renderer/src/stores/resource.store.test.ts renderer/src/components/resource-library/ResourceLibraryView.test.tsx
  git commit -m "fix: 资源库随活动工作空间切换重拉列表——插件启停开关不再停在上一个工作空间"
  ```

---

## Task 3: 拉起总闸、注册时复核、开机恢复与失败气泡（R18 / R19）

**Files:**
- Modify: `electron/src/main/agent/spawn-helpers.ts:404`（`buildSpawnOpts` 首行）
- Modify: `electron/src/main/agent/runtime-registry.ts:173`（`registerTaskDrivenRuntime` 首行）
- Modify: `electron/src/main/agent/init-runtime.ts:40-52`（过滤层级加一条）
- Modify: `electron/src/main/agent/router-service.ts:1212-1231`（`writeSpawnFailureBubble`）及两处调用（`:633`、`:640`）
- Test: `electron/tests/agent/agent-availability-gate.test.ts`（新）、`electron/tests/agent/init-runtime-availability.test.ts`（新）；追加到 `electron/tests/agent/router-service.test.ts`（describe「routeUserChat spawn 失败 → 错误气泡（D2）」）

**Interfaces:**
- Consumes: Task 1 的 `assertAgentDefAvailable` / `memberUnavailableReason` / `AgentUnavailableError`、夹具。
- Produces:
  - `buildSpawnOpts` 首行 `assertAgentDefAvailable(def.id, workspaceId, def.name)`。
  - `registerTaskDrivenRuntime(opts, scope)` 首行：`memberUnavailableReason(opts.agentAssignmentId) !== null` 时抛 `AgentUnavailableError('无法启动：所属插件在本工作空间已停用')`，不创建池、不写注册表。
  - `initTaskDrivenRuntime` 在 `!member.lastRunning` 那条之后加一条：成员不可用 → `logger.info('开机恢复跳过：所属插件在本工作空间已停用', { instanceId })` 后 `continue`。
  - `writeSpawnFailureBubble(input: RouteUserChatInput, err: unknown)`：`detailText = err instanceof Error ? err.message : String(err)`；标题 `err instanceof AgentUnavailableError ? '智能体未能启动：所属插件在本工作空间已停用' : <旧标题逐字>`，正文形状仍是 `${标题}\n||details||\n${detailText}`。

- [ ] **Step 1：写失败的测试**

  `agent-availability-gate.test.ts`（夹具用 Task 1；`vi.mock` runtime-spawner 与 router-bootstrap 两处、`mkSpawnChild` 写法抄 `electron/tests/agent/runtime-registry.test.ts:19-29,58-69`）：
  ```ts
  it('buildSpawnOpts：停用 ws 的插件智能体抛总闸错误（文案逐字）；启用 ws 照常出 opts', async () => {
    const def = getAgentDefinition(AV.pluginDef)!;
    const base = { workspaceDir: '/tmp', def, llmApiKey: 'k' };
    await expect(buildSpawnOpts({ ...base, instanceId: AV.instOff, agentUserId: '@x:off', workspaceId: AV.wsOff }))
      .rejects.toThrow('无法启动「X」：所属插件在本工作空间已停用');
    const opts = await buildSpawnOpts({ ...base, instanceId: AV.instOn, agentUserId: '@x:on', workspaceId: AV.wsOn });
    expect(opts.agentAssignmentId).toBe(AV.instOn);
  });
  it('注册时复核：过了首行闸之后插件才停用 → 注册被拒，注册表里没有它', async () => {
    const opts = await buildSpawnOpts({ instanceId: AV.instOn, agentUserId: '@x:on', workspaceId: AV.wsOn, workspaceDir: '/tmp',
      def: getAgentDefinition(AV.pluginDef)!, llmApiKey: 'k' });
    setPluginEnabled(AV.pluginId, AV.wsOn, false);            // 模拟 suspend 先完成
    const key = runtimeKey(baseScope(AV.instOn));
    expect(() => createTaskDrivenRuntime(opts)).toThrow('无法启动：所属插件在本工作空间已停用');
    expect(agentRunners.has(key)).toBe(false);
    expect(agentWarmPools.has(key)).toBe(false);
  });
  ```
  `router-service.test.ts` 追加到 describe「routeUserChat spawn 失败 → 错误气泡（D2）」（读事件的 `readAgentErrorRow` 沿用该 describe）：
  ```ts
  it('总闸错误（AgentUnavailableError）→ 气泡标题换成「智能体未能启动：所属插件在本工作空间已停用」', async () => {
    const gate = new AgentUnavailableError('无法启动「X」：所属插件在本工作空间已停用');
    const svc = new RouterService({ runners: new Map(), dispatcher: { tryPickup: vi.fn() } as never,
      ensureRunner: vi.fn().mockRejectedValue(gate) });
    await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'inst-pm', body: 'hi' });
    expect(readAgentErrorRow().finalPayload!.error)
      .toBe(`智能体未能启动：所属插件在本工作空间已停用\n||details||\n${gate.message}`);
  });
  ```
  同一 describe 里既有的「自动拉起失败（成员存在）→ 写 failed 消息行 + final 错误事件」加一条整体相等断言（锁「其它错误的标题与正文逐字不变」）：`expect(finalPayload!.error).toBe('智能体未能启动：模型服务不可用（供应商已删除或密钥丢失）。请到 设置 → 模型服务 检查配置后重发\n||details||\n供应商 API key 丢失，请检查设置 → 供应商');`
  `init-runtime-availability.test.ts`：种好世界后把 `inst-on` / `inst-off` 的 `last_running` 都置 1，调 `initTaskDrivenRuntime()`，断言 `agentRunners.has(AV.instOn) === true`、`agentRunners.has(AV.instOff) === false`，且 `logger.info` 被以含「所属插件在本工作空间已停用」的消息调用一次（`logger` 的 mock 写法抄 `electron/tests/im/session-service.test.ts:22-24`）。
- [ ] **Step 2：跑测试，确认红**

  Run: `cd electron && node scripts/test.mjs tests/agent/agent-availability-gate.test.ts tests/agent/init-runtime-availability.test.ts tests/agent/router-service.test.ts`
  Expected: FAIL——总闸错误没抛（gate 用例 1、2）、新标题没出现（router-service 的新用例）、停用成员被恢复（init-runtime 用例）。
- [ ] **Step 3：实现**：按 Interfaces 改四处。`registerTaskDrivenRuntime` 的复核放在既有的「作用域与成员一致」守卫之前。
- [ ] **Step 4：确认绿、变异证明与门禁**

  Run: 同 Step 2 → PASS。然后做变异证明并把输出记进实现报告：① 临时注释掉 `buildSpawnOpts` 首行的断言 → 用例 1 必红；② 临时让 `agentUnavailableReason` 恒返回 null → 用例 1、2、4 必红。每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`。
  Run: `cd electron && node scripts/test.mjs tests/agent/spawn-helpers-tools.test.ts tests/agent/spawn-helpers-team-scope.test.ts tests/agent/runtime-registry.test.ts` → PASS；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/agent/spawn-helpers.ts electron/src/main/agent/runtime-registry.ts electron/src/main/agent/init-runtime.ts electron/src/main/agent/router-service.ts electron/tests/agent/agent-availability-gate.test.ts electron/tests/agent/init-runtime-availability.test.ts electron/tests/agent/router-service.test.ts
  git commit -m "feat: 插件智能体拉起总闸——首行拒绝、注册前复核、开机恢复跳过、失败气泡按错误类型换标题"
  ```

---

## Task 4: 成员类入口拒绝（加入 / 启动 / 设默认 / 团队 / agent 工具）

**Files:**
- Modify: `electron/src/main/agent/ipc.handlers.ts:112`（`agent:addMember` 首行）、`:343`（`agent:assign`）、`:428`（`agent:start`）、`:486` / `:554` / `:562`（team 三个 handler）
- Modify: `electron/src/main/workspace/ipc.handlers.ts:126`（`workspace:setDefaultAgent`）
- Modify: `electron/src/main/agent/resource-ops.ts:958`（`opAddMember`）、`:1422`（`opCreateTeam`）
- Test: `electron/tests/agent/agent-availability-entries.test.ts`（新）、`electron/tests/agent/resource-ops-availability.test.ts`（新）

**Interfaces:**
- Consumes: Task 1。`agent:addMember` / `agent:assign` 用 `assertAgentDefAvailable(agentDefinitionId, workspaceId, <文案>)`——本任务里各入口的文案不是总闸那句，所以一律自己 `throw new AgentUnavailableError(<文案>)`，判定用 `agentUnavailableReason` / `memberUnavailableReason`。
- Produces:
  - `agent:addMember`：handler 第一条语句取 def 后即判，不可用抛 `所属插件在本工作空间已停用，无法加入：「X」`——必须早于模型兜底与 `addMember`。
  - `agent:assign` 同文案。`agent:start` 抛总闸那句。`workspace:setDefaultAgent`（`instanceId` 非 null 时）抛设默认那句。
  - `team:create`：成员或队长里有不可用成员 → 抛团队那句；`team:addMember` / `team:setLeader` 同。
  - `opAddMember` / `opCreateTeam` 同名文案。

- [ ] **Step 1：写失败的测试**

  `agent-availability-entries.test.ts`（真库 + 夹具；mock 边界与 `electron/tests/agent/ipc-handlers.test.ts` 相同，`handlerOf` 写法抄 `electron/tests/plugin/ipc-handlers.test.ts:46-52`；`registerWorkspaceHandlers` 同文件里一并注册）：
  ```ts
  const memberCount = (ws: string) => (getDb().prepare('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?').get(ws) as { n: number }).n;
  it('agent:addMember：不可用 → 拒绝且零副作用（不写成员行、不写模型绑定、不启动）', async () => {
    const before = memberCount(AV.wsOff);
    await expect(handlerOf('agent:addMember')(null, { workspaceId: AV.wsOff, agentDefinitionId: AV.pluginDef, apiKeyOverride: undefined }))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「X」');
    expect(memberCount(AV.wsOff)).toBe(before);
    expect(getAgentDefinition(AV.pluginDef)!.modelProviderId).toBe('pid');   // 没被兜底逻辑改写
  });
  it('agent:assign / agent:start：不可用 → 拒绝（各自文案）', …);            // start 用 inst-off
  it('workspace:setDefaultAgent：不可用 → 拒绝；传 null 照常清除', …);
  it('team:create / addMember / setLeader：含不可用成员 → 拒绝，团队与成员关系零写入', …);  // 先用真实 createTeam 建「T」= [inst-cust, 另一个自定义成员]
  it('服务层原语不加闸（R3）：addMember / createTeam 对不可用的插件智能体照常成功', async () => {
    seedPluginAgentDef('plugin:pg:z', 'Z');
    const added = await addMember(AV.wsOff, 'plugin:pg:z', '@z:local');
    expect(added.unavailableReason).toBe('plugin_disabled');      // 加得进来，按判定不可用
    expect(createTeam(AV.wsOff, '原语', '', [AV.instCust, AV.instOff], AV.instCust).members).toHaveLength(2);
  });
  ```
  `resource-ops-availability.test.ts`（`executeResourceOp` 写法抄 `electron/tests/agent/resource-ops.test.ts:317`）：
  ```ts
  it('addMember / createTeam（agent 工具）：不可用 → 拒绝且零副作用', async () => {
    await expect(executeResourceOp('addMember', { definitionIdOrSlug: AV.pluginDef }, AV.wsOff))
      .rejects.toThrow('所属插件在本工作空间已停用，无法加入：「X」');
    expect(listMembers(AV.wsOff).some((m) => m.agentDefinitionId === AV.pluginDef && m.agentName === 'X')).toBe(true); // 仍只有夹具那一个
    await expect(executeResourceOp('createTeam', { name: 'T', memberInstanceIds: [AV.instCust, AV.instOff], leaderInstanceId: AV.instCust }, AV.wsOff))
      .rejects.toThrow('「X」所属插件在本工作空间已停用，不能加入团队或设为队长');
    expect(listTeams(AV.wsOff)).toHaveLength(0);
  });
  ```
- [ ] **Step 2：跑测试，确认红**

  Run: `cd electron && node scripts/test.mjs tests/agent/agent-availability-entries.test.ts tests/agent/resource-ops-availability.test.ts`
  Expected: FAIL——被拒的断言没抛。
- [ ] **Step 3：实现**：按 Interfaces。团队三个 handler 在调用 `createTeam` / `addTeamMember` / `setLeader` 之前逐个成员判（队长也算）。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 → PASS；`cd electron && node scripts/test.mjs tests/agent/ipc-handlers.test.ts tests/agent/ipc-stop-start.test.ts tests/agent/team-crud.test.ts tests/agent/resource-ops.test.ts tests/workspace/default-agent.test.ts` → PASS；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/agent/ipc.handlers.ts electron/src/main/workspace/ipc.handlers.ts electron/src/main/agent/resource-ops.ts electron/tests/agent/agent-availability-entries.test.ts electron/tests/agent/resource-ops-availability.test.ts
  git commit -m "feat: 加入工作空间 / 启动 / 设默认 / 团队入口对不可用的插件智能体提前拒绝"
  ```

---

## Task 5: 会话类入口（协作会话 / 快速会话 / 发消息 / 只读判定，R10 / R11）

**Files:**
- Modify: `electron/src/main/im/session-ops.ts:198`（`createQuickSession`）、`:224`（`createCollabSession`）、新增导出 `sessionMembersReadOnly`
- Modify: `electron/src/main/im/session-service.ts:443-483`（选目标之后、派发之前）
- Test: `electron/tests/im/session-ops.test.ts`（追加 describe）、`electron/tests/im/session-service.test.ts`（追加 describe）

**Interfaces:**
- Consumes: Task 1。
- Produces:
  - `export function sessionMembersReadOnly(members: readonly SessionMemberInfo[]): boolean`——`members.length === 0 || members.every((m) => m.unavailableReason != null)`。`sendUserMessage` 返回的 `readOnly` 改用它。
  - `createCollabSession`：`agent` 目标不可用、或 `members` 目标任一成员不可用 → 抛协作会话那句；`team` 目标队长不可用 → 抛团队那句，否则剔除非队长的不可用成员后再建。
  - `createQuickSession`：默认智能体不可用 → 抛 `NoDefaultAgentError`（与未设置同一出口）。
  - `sendUserMessage`：按既有 `pickRoutingTarget` 在全成员里选出目标后——目标不可用且非 `systemKickoff` → 在 `insertMessage` **之前**抛发消息那句（目标是队长带「主 agent 」前缀，否则不带）；目标不可用且是 `systemKickoff` → 不派发、`logger.warn`、照常返回。目标本来就选不出 → 行为不变。

- [ ] **Step 1：写失败的测试**（各文件的 seed 函数沿用；插件行 / 启停行 / 插件智能体成员用 Task 1 夹具的三个 seed 函数种进该文件的库）
  ```ts
  // session-ops.test.ts
  it('协作会话 agent 目标不可用 → 拒绝，不建会话', …);                       // 文案逐字；sessions 行数不变
  it('协作会话 members 目标含不可用成员 → 整笔拒绝', …);
  it('协作会话 team 目标：队长不可用 → 拒绝；非队长不可用 → 剔除后建', …);    // 建成后会话成员只有队长
  it('快速会话：默认智能体不可用 → NoDefaultAgentError', …);
  it('sessionMembersReadOnly：空 → true；全不可用 → true；有可用成员 → false', …);
  // session-service.test.ts（router 经 setSessionRouter 注入，写法沿用该文件）
  it('发给不可用队长的用户消息：不落库、抛错（文案带「主 agent」）', …);
  it('@ 不可用的非队长成员而队长可用：只拒这一条（文案不带「主 agent」）；不 @ 时队长照常派发', …);
  it('系统 kickoff 目标不可用：不派发不抛，消息照常落库', …);
  it('无队长会话：行为不变——落库、不派发、不抛', …);
  it('readOnly 返回值：成员全不可用 → true', …);
  ```
- [ ] **Step 2：跑测试，确认红**

  Run: `cd electron && node scripts/test.mjs tests/im/session-ops.test.ts tests/im/session-service.test.ts tests/im/collab-members-target.test.ts`
  Expected: FAIL——新用例里该抛的没抛、会话 / 消息行多出来了。
- [ ] **Step 3：实现**：按 Interfaces。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 → PASS；`cd electron && node scripts/test.mjs tests/agent/router-leader.test.ts tests/hub/delegation-ports-session.test.ts tests/task/lifecycle.test.ts` → PASS（kickoff 与既有委派建会不受影响）；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/im/session-ops.ts electron/src/main/im/session-service.ts electron/tests/im/session-ops.test.ts electron/tests/im/session-service.test.ts
  git commit -m "feat: 协作会话 / 快速会话 / 发消息对不可用的插件智能体提前拒绝，成员全部不可用的会话只读"
  ```

---

## Task 6: 接待者判定、任务启动 / 恢复、执行器与人工答复（R17 / R20 / U5）

**Files:**
- Create: `electron/src/main/task/reception.ts`
- Modify: `electron/src/main/task/executor.ts:138`（`launch` 首条语句）
- Modify: `electron/src/main/task/lifecycle.ts:77`（`startTaskAndKickoff`）、`:125`（`resumePausedTask`）
- Modify: `electron/src/main/task/lifecycle-runs.ts:967`（`answerHuman`，在 `tryAnswer` 之前）
- Test: `electron/tests/task/reception.test.ts`（新）；追加到 `electron/tests/task/executor.test.ts`、`electron/tests/task/lifecycle.test.ts`、`electron/tests/task/lifecycle-runs-human.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // task/reception.ts —— 叶子模块
  export interface TaskReception { instanceId: string; displayName: string }
  /** 接待者三选一：指派成员；无指派时目标团队的队长；两者皆无时目标会话的队长。都没有 → null */
  export function taskReception(task: TaskRow): TaskReception | null;
  /** 接待者存在且不可用 → 返回它；否则 null */
  export function taskReceptionUnavailable(task: TaskRow): TaskReception | null;
  /** 不可用即抛 `任务「${task.title}」的执行智能体「${name}」所属插件在本工作空间已停用，启用插件后再${verb}` */
  export function assertTaskReceptionAvailable(task: TaskRow, verb: '启动' | '恢复'): void;
  ```
- `TaskExecutor.launch` 首条语句：`if (taskReceptionUnavailable(task)) { logger.info('executor 跳过：接待者所属插件在本工作空间已停用', { taskId: task.id }); return false; }`。
- `startTaskAndKickoff`：`blocked` 闸之后、`startTask` 之前 `assertTaskReceptionAvailable(before, '启动')`。`resumePausedTask`：`transitionTaskStatus` 之前 `assertTaskReceptionAvailable(getTask(id)!, '恢复')`。
- `answerHuman`：`tryAnswer` 之前——会话队长（`getSessionMembersInfo(req.sessionId)` 里 `isLeader` 的那个）不可用 → `throw new AgentUnavailableError(\`该请求的接待智能体「${name}」所属插件在本工作空间已停用——启用插件后再答复\`)`。若 `lifecycle-runs.ts` 引入 `im/session-ops` 成环，把「取会话队长并判可用」放进轻模块再引。

- [ ] **Step 1：写失败的测试**
  ```ts
  // reception.test.ts
  it('接待者三选一：指派成员 / 目标团队队长 / 目标会话队长；三者皆无 → null', …);
  it('taskReceptionUnavailable：接待者可用或不存在 → null；不可用 → 返回接待者', …);
  it('assertTaskReceptionAvailable 文案逐字（启动 / 恢复）；可用不抛', …);
  // executor.test.ts
  it('接待者所属插件已停用 → 本轮跳过：任务行状态不变、不建会话、不 kickoff', async () => {
    seedPluginAgentMember('inst-pg');                       // 该文件 seedAgentMember 的插件版
    insertTask({ workspaceId: 'ws1', title: '等插件', creatorUserId: 'o', assigneeAgentId: 'inst-pg', status: 'assigned' });
    insertTask({ workspaceId: 'ws1', title: '正常', creatorUserId: 'o', assigneeAgentId: 'inst1', status: 'assigned', priority: 1 });
    const kickoff = vi.fn().mockResolvedValue(undefined);
    await mkExecutor(3, kickoff).admitOnce();
    expect(getTask('T-001')!.status).toBe('assigned');
    expect(getTask('T-001')!.executionSessionId).toBeNull();
    expect(kickoff).toHaveBeenCalledTimes(1);                // 只有「正常」被放行
  });
  // lifecycle.test.ts
  it('startTaskAndKickoff：接待者不可用 → 拒绝，任务留在 assigned，零 kickoff、无执行会话', …);
  it('resumePausedTask：接待者不可用 → 拒绝，任务留在 paused', …);
  // lifecycle-runs-human.test.ts
  it('answerHuman：投递目标不可用 → 拒绝，请求保持 pending、零 system 消息', …);
  ```
- [ ] **Step 2：跑测试，确认红**

  Run: `cd electron && node scripts/test.mjs tests/task/reception.test.ts tests/task/executor.test.ts tests/task/lifecycle.test.ts tests/task/lifecycle-runs-human.test.ts`
  Expected: FAIL——`reception` 模块不存在；任务被放行 / 被转 in_progress；答复落库。
- [ ] **Step 3：实现**：按 Interfaces。`displayName` 取 `getSessionMembersInfo` / `listMembers` 的 `agentName`。
- [ ] **Step 4：确认绿与门禁**

  Run: 同 Step 2 → PASS；`cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts tests/task/move.test.ts tests/task/move-v2.test.ts tests/task/executor-lane.test.ts tests/task/write-path-consolidation.test.ts` → PASS（写路径红线锁不动）；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/task/reception.ts electron/src/main/task/executor.ts electron/src/main/task/lifecycle.ts electron/src/main/task/lifecycle-runs.ts electron/tests/task/reception.test.ts electron/tests/task/executor.test.ts electron/tests/task/lifecycle.test.ts electron/tests/task/lifecycle-runs-human.test.ts
  git commit -m "feat: 任务的接待者所属插件已停用时——执行器原地等待、启动与恢复先拒绝、人工答复先拒绝"
  ```

---

## Task 7: 任务写入口与 agent 工具名单（任务指派 / `create_task` / `list_delegation_targets` / `resource_list`）

**Files:**
- Modify: `electron/src/main/task/reception.ts`（追加一个导出）
- Modify: `electron/src/main/task/ipc.handlers.ts:184`（`createTaskFromForm`）、`:547`（`task:update`，补丁带 `assigneeAgentId`（非 null）或 `targetTeamId` 时）
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`create_task` 执行分支首行同款校验；`listDelegationTargets:662`）
- Modify: `electron/src/main/agent/resource-ops.ts:373`（`opList`）
- Test: 追加到 `electron/tests/task/ipc-handlers.test.ts`、`electron/tests/agent/resource-ops.test.ts`；agent 工具的测试文件用 `grep -rl list_delegation_targets electron/tests` 定位后追加

**Interfaces:**
- Produces: `export function assertAssignTargetsAvailable(workspaceId: string, targets: { assigneeAgentId?: string | null; targetTeamId?: string | null }): void`——指派成员不可用抛 `指派的智能体「X」…`，目标团队队长不可用抛 `团队「T」…`；可用零副作用。
- `listDelegationTargets`：`agents` 不列不可用成员；`teams` 不列队长不可用的团队。`opList`：`agents`（按 `workspaceId` 判）与 `members` 都不列不可用的。

- [ ] **Step 1：写失败的测试**
  ```ts
  it('task:create 指派不可用智能体 → 拒绝，不建任务', …);                 // 文案逐字；tasks 行数不变
  it('task:update 把指派改成不可用智能体 → 拒绝，原指派不变', …);
  it('create_task 指派不可用智能体 → 工具报错（文案逐字）', …);
  it('list_delegation_targets：agents 不列不可用成员；队长不可用的团队不列', …);
  it('resource_list：agents / members 不列不可用的', …);
  ```
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces；三处写入口共用 `assertAssignTargetsAvailable`。
- [ ] **Step 4：确认绿与门禁**

  Run: Step 2 的文件 → PASS；`cd electron && node scripts/test.mjs tests/task/write-path-consolidation.test.ts tests/task/dispatch-task-ledger.test.ts` → PASS；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/task/reception.ts electron/src/main/task/ipc.handlers.ts electron/src/main/agent/tools/task-tools.ts electron/src/main/agent/resource-ops.ts <本任务改动的测试文件>
  git commit -m "feat: 任务指派入口拒绝不可用的插件智能体，agent 工具的目标清单不再列出它"
  ```

---

## Task 8: 派发快照、节点查看与委派进站（R9）

**Files:**
- Modify: `electron/src/main/agent/spawn-helpers.ts:111`（`buildDispatchSnapshot`）
- Modify: `electron/src/main/hub/view-server.ts:323`（`assembleWorkspace`）
- Modify: `electron/src/main/hub/delegation-ports.ts:177,192`
- Test: 追加到 `electron/tests/agent/spawn-helpers-team-scope.test.ts`、`electron/tests/hub/view-server.test.ts`、`electron/tests/hub/delegation-ports.test.ts`（describe「resolveAgentInstanceProduct agent 解析」）

**Interfaces:**
- Consumes: Task 1 的 `agentUnavailableReason`。
- `buildDispatchSnapshot`：SQL 多取 `d.id`，分组之前滤掉 `agentUnavailableReason(d.id, workspaceId) != null` 的行（过滤后的行才参与「有效成员数 > 1」）。
- `assembleWorkspace`：`members` 先滤掉不可用的；队长不在过滤后名单里的团队整队不列，其余团队 `memberNames` 只列在名单里的。
- `resolveAgentInstanceProduct` / `resolveAgentInstanceByNameProduct`：命中的成员不可用 → 返回 null（slug 命中与默认智能体兜底两条都算）。

- [ ] **Step 1：写失败的测试**
  ```ts
  it('buildDispatchSnapshot：不可用成员不在 subAgents、不计入成员数', …);   // 队长 + 一个不可用成员 → { isLeader: false, subAgents: [] }；再加一个可用成员 → isLeader true 且 subAgents 只有可用的那个
  it('assembleWorkspace：agentMembers 不列不可用成员；队长不可用的团队不列', …);
  it('resolveAgentInstanceProduct：不可用 → null（slug 命中 / 默认智能体兜底）', …);
  it('resolveAgentInstanceByNameProduct：不可用 → null', …);
  ```
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces。
- [ ] **Step 4：确认绿与门禁**

  Run: Step 2 的文件 → PASS；`cd electron && node scripts/test.mjs tests/hub/snapshot-builder.test.ts tests/hub/delegation-runner.test.ts tests/hub/delegation-ports-session.test.ts` → PASS（节点快照不变）；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/agent/spawn-helpers.ts electron/src/main/hub/view-server.ts electron/src/main/hub/delegation-ports.ts electron/tests/agent/spawn-helpers-team-scope.test.ts electron/tests/hub/view-server.test.ts electron/tests/hub/delegation-ports.test.ts
  git commit -m "feat: 派发快照与节点查看不列不可用的插件智能体，委派进站解析对其返回空"
  ```

---

## Task 9: 停用 / 启用处置（挂起、止损回执、启用的第三个写入点，R4 / R16 / R21）

**Files:**
- Modify: `electron/src/main/plugin/reload.ts:90`（`rebuildWorkspaceRuntimes` 选项与阶段零；新增导出 `releasePluginAgents`）
- Modify: `electron/src/main/agent/runtime-registry.ts`（`AgentStopTrigger.suspended?`、新导出 `suspendAgentRuntime`、`pauseRunningTasksForAgent` 的原因模板）
- Modify: `electron/src/main/agent/router-service.ts:3136-3145`（`settleChainsOnAgentStop` 两处正文）
- Modify: `electron/src/main/plugin/ipc.handlers.ts:128`（传 `pluginAgents`）
- Modify: `electron/src/main/hub/mirror-applier.ts:557`（传 `pluginAgents: enabled ? 'release' : 'suspend'`）
- Modify: `electron/src/main/plugin/installer.ts:322`（其后调用 `releasePluginAgents`）
- Test: `electron/tests/agent/runtime-registry-suspend.test.ts`（新）、`electron/tests/plugin/disable-suspends-plugin-agents.test.ts`（新）；追加到 `electron/tests/agent/dispatch-user-stop-receipt.test.ts`、`electron/tests/plugin/ipc-handlers.test.ts`、`electron/tests/plugin/installer.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // runtime-registry.ts
  export interface AgentStopTrigger { by: 'user' | 'system'; cause: string; suspended?: boolean }
  export function suspendAgentRuntime(instanceId: string, trigger: AgentStopTrigger): Promise<void>;  // = 成员级停止的三步，不写 last_running
  // plugin/reload.ts
  export function rebuildWorkspaceRuntimes(pluginId: string, workspaceId: string,
    opts: { invalidateMcpNames?: string[]; pluginAgents?: 'suspend' | 'release' }): Promise<void>;
  export function releasePluginAgents(pluginId: string, workspaceId: string): void;  // notifyExecutor() + broadcastSessionListChanged()
  ```
- `rebuildWorkspaceRuntimes`：`pluginAgents === 'suspend'` → 阶段零：对 `listMembers(workspaceId)` 里定义属于该插件（`pluginIdOfAgentDef`）的成员逐个 `suspendAgentRuntime(m.instanceId, { by: 'system', cause: '所属插件已停用', suspended: true })`；阶段二的成员过滤加 `m.unavailableReason == null`；末尾 `broadcastSessionListChanged()`。`pluginAgents === 'release'` → 末尾调 `releasePluginAgents`。
- `pauseRunningTasksForAgent`：`trigger.by === 'system' && trigger.suspended` → 原因 `agent 运行时已被系统停止（所属插件已停用）`；其余分支逐字不变。
- `settleChainsOnAgentStop`：`trigger.suspended` 时在跑链 / 排队链正文换成 Global Constraints 里两条止损回执（计数与任务 id 的插值位置与既有模板一致）；停止类别仍是 `runtime-restarted`。

- [ ] **Step 1：写失败的测试**
  ```ts
  // runtime-registry-suspend.test.ts（替身边界抄 runtime-registry.test.ts）
  it('suspendAgentRuntime：销毁全部作用域运行时、在跑任务转 paused（原因逐字）、last_running 不变', …);
  it('stopAgentRuntime 成员级既有行为逐字不变：原因仍是「已被系统重启（…）」、last_running 写 0', …);
  // dispatch-user-stop-receipt.test.ts（夹具沿用；链的注册写法抄该文件既有用例，触发改走 suspendAgentRuntime）
  it('挂起的止损回执（在跑链 / 排队链）文案逐字；停止类别仍是 runtime-restarted、标题「被系统中止」', …);
  // disable-suspends-plugin-agents.test.ts（替身边界抄 reload-reconfigure.test.ts）
  it('rebuildWorkspaceRuntimes({ pluginAgents: "suspend" })：插件智能体成员的运行时被销毁，同 ws 的普通成员只是重配置', …);
  it('rebuildWorkspaceRuntimes({ pluginAgents: "release" })：notifyExecutor 与会话列表广播各一次', …);
  // plugin/ipc-handlers.test.ts：既有的调用形状断言改为带 pluginAgents（启用 'release'、停用 'suspend'）
  // plugin/installer.test.ts
  it('安装 / 重装启用后调用启用方向的收尾', …);
  ```
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces。`suspendAgentRuntime` 与 `stopAgentRuntime` 的成员分支共用抽出的三步（暂停在跑任务 → 销毁全部作用域 → `notifyAgentStopped`），成员级停止多一步 `UPDATE last_running = 0`。
- [ ] **Step 4：确认绿与门禁**

  Run: `cd electron && node scripts/test.mjs tests/agent/runtime-registry-suspend.test.ts tests/agent/runtime-registry.test.ts tests/agent/dispatch-user-stop-receipt.test.ts tests/agent/dispatch-cancelled-receipt.test.ts tests/agent/dispatch-task-user-action-receipt.test.ts tests/plugin/disable-suspends-plugin-agents.test.ts tests/plugin/reload.test.ts tests/plugin/reload-reconfigure.test.ts tests/plugin/ipc-handlers.test.ts tests/plugin/installer.test.ts tests/mcp/plugin-mcp-guard.test.ts tests/hub/mirror-applier.test.ts` → PASS；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add electron/src/main/plugin/reload.ts electron/src/main/agent/runtime-registry.ts electron/src/main/agent/router-service.ts electron/src/main/plugin/ipc.handlers.ts electron/src/main/hub/mirror-applier.ts electron/src/main/plugin/installer.ts electron/tests/agent/runtime-registry-suspend.test.ts electron/tests/plugin/disable-suspends-plugin-agents.test.ts electron/tests/agent/dispatch-user-stop-receipt.test.ts electron/tests/plugin/ipc-handlers.test.ts electron/tests/plugin/installer.test.ts
  git commit -m "feat: 停用插件时挂起其智能体成员（不写在线意图）、止损回执换挂起文案；启用方向放行等待任务并广播"
  ```

---

## Task 10: 渲染层 helper、契约测试与源码读取型锁（R2）

**Files:**
- Create: `renderer/src/lib/member-status.ts`
- Test: `renderer/src/lib/member-status.test.ts`、`renderer/src/lib/member-status-lock.test.ts`

**Interfaces:**
- Produces（Task 12–14 都用）：
  ```ts
  export type MemberStatus = 'unavailable' | 'online' | 'offline';
  export interface MemberLike { lastRunning: boolean; unavailableReason?: AgentUnavailableReason | null }
  export const UNAVAILABLE_LABEL = '插件已停用';
  export function memberStatus(m: MemberLike): MemberStatus;                 // unavailableReason 非空 → 'unavailable'；否则按 lastRunning
  export function isMemberOnline(m: MemberLike): boolean;                   // memberStatus(m) === 'online'
  export function availableMembers<T extends { unavailableReason?: AgentUnavailableReason | null }>(list: readonly T[]): T[];
  export function sessionMembersReadOnly(members: readonly MemberLike[]): boolean;
  ```

- [ ] **Step 1：写失败的测试**
  ```ts
  // member-status.test.ts
  it('memberStatus 三态；availableMembers 只留可用的；sessionMembersReadOnly 三种情形', …);
  it('契约：unavailableReason 在主进程与渲染层类型里同名同形', () => {
    const main = fs.readFileSync(path.resolve(__dirname, '../../../electron/src/main/agent/types.ts'), 'utf8');
    const renderer = fs.readFileSync(path.resolve(__dirname, '../ipc/types.d.ts'), 'utf8');
    for (const src of [main, renderer]) expect(src).toMatch(/unavailableReason\?: AgentUnavailableReason \| null/);
  });
  it('契约：主进程 sessionMembersReadOnly 与本 helper 同义（读主进程源码）', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../../electron/src/main/im/session-ops.ts'), 'utf8');
    expect(src).toMatch(/export function sessionMembersReadOnly\([^)]*\): boolean/);
    expect(src).toMatch(/unavailableReason/);
  });
  // member-status-lock.test.ts（写法抄 electron/tests/agent/runner-lookup-lock.test.ts：递归读 renderer/src 下生产代码，剔除注释行）
  it('生产代码裸读 .lastRunning 的位置恰等于允许清单', …);
  ```
  允许清单（相对 `renderer/src`）**此刻等于现状**：`components/agent/MembersPanel.tsx`（1 处）、`components/agent/MemberEditDialog.tsx`（1）、`components/im/CollabSessionDialog.tsx`（2）、`components/im/MembersPanel.tsx`（2）、`components/im/MentionInput.tsx`（1）；`ipc/types.d.ts` 与 `lib/member-status.ts` 整文件不计。Task 13 / 14 逐个清零。
- [ ] **Step 2：跑测试，确认红**（lock 用例此刻即绿属正常——它锁的是「不新增」；helper 与契约用例应红）
- [ ] **Step 3：实现** helper。
- [ ] **Step 4：确认绿**：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/member-status.test.ts src/lib/member-status-lock.test.ts` → PASS；`npx pnpm@9.0.0 typecheck` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/lib/member-status.ts renderer/src/lib/member-status.test.ts renderer/src/lib/member-status-lock.test.ts
  git commit -m "feat: 渲染层成员在线态 helper 与裸读 lastRunning 的允许清单锁"
  ```

---

## Task 11: 界面静态预览（预览门禁，R8——需用户确认）

**Files:**
- Create: `.omo/previews/2026-12-05-plugin-master-switch-agents.html`（gitignored，不提交）

- [ ] **Step 1：做预览**。按 `momo-ui-preview-rules` 的静态预览规范（真实 CSS 变量、明暗双主题并排、before / after、真实感中文数据），覆盖七处停用态：① 成员卡片（状态胶囊第三态 `插件已停用` + 操作行：启动 / 设为默认禁用，编辑 / 移出照常）；② 会话成员面板徽标；③ 会话只读提示 `会话的智能体所属插件已停用，会话只读（历史可查看）`；④ 看板卡片与任务详情的执行者标记；⑤ 团队成员与队长标记、建团队 / 协作会话弹窗的候选列表（不可用成员缺席）；⑥ 资源库插件源卡片（只剩 `插件已停用`，没有绿色「已安装」）；⑦ 插件详情顶部提示行 `所属插件在当前工作空间已停用，以下能力不可用`。
- [ ] **Step 2：`open` 预览文件，停下来等用户明确答复。** 用户提修改意见 → 改预览 → 再确认。未确认不写 Task 12–14 的界面代码。
- [ ] **Step 3：从已批准预览抽定值清单**（颜色 / 字号 / 间距 / 图标名 / token 引用 / 禁用态样式），写进 SDD 台账 `.superpowers/sdd/2026-12-05-plugin-master-switch-agents/progress.md`，Task 12–14 落码与事后对照都以它为准。

---

## Task 12: 资源库展示修订与插件详情四组（R7 / R13）

**Files:**
- Modify: `renderer/src/components/resource-library/ResourceCard.tsx:235-246`
- Modify: `renderer/src/components/resource-library/ResourceDetail.tsx:365-386`
- Modify: `electron/src/main/plugin/tool-catalog.ts:32`（`listAssembledToolDefs` 加选项）、`electron/src/main/plugin/assembly.ts:54`（`buildPluginToolRefs` 加选项）、`electron/src/main/plugin/inventory.ts:39-44`
- Test: `renderer/src/components/resource-library/ResourceCard.test.tsx`、`renderer/src/components/resource-library/ResourceDetail.test.tsx`、`electron/tests/plugin/inventory.test.ts`

**Interfaces:**
- Produces: `listAssembledToolDefs(workspaceId: string, opts?: { includeDisabledPlugins?: boolean }): PluginToolInfo[]`；`buildPluginToolRefs(workspaceId: string, opts?: { includeDisabled?: boolean }): PluginToolRef[]`（缺省行为逐字不变——spawn 装配面仍只认启用的）。`getPluginDetail` 传 `{ includeDisabledPlugins: true }`。
- `ResourceCard`：`item.pluginDisabled` 为真时不渲染绿色「已安装」分支（只剩 `插件已停用` 胶囊）。`ResourceDetail`：插件项且 `item.plugin.enabled === false` 时在「提供的能力」上方渲染提示行。

- [ ] **Step 1：写失败的测试**
  ```tsx
  // ResourceCard.test.tsx
  it('插件源行 + 插件停用：只有「插件已停用」，没有「已安装」', () => {
    render(<ResourceCard item={mkItem({ id: 'plugin-mcp-cgx', source: 'plugin', slug: 'cgx', pluginDisabled: true, removable: false })} selected={false} onSelect={noop} />);
    expect(screen.getByText('插件已停用')).toBeTruthy();
    expect(screen.queryByText('已安装')).toBeNull();
  });
  // ResourceDetail.test.tsx
  it('插件在当前工作空间停用：提供的能力上方有提示行，清单照列', …);   // getDetail mock 返回四组；断言提示行文案与四组 data-testid 在场
  it('插件启用时没有提示行', …);
  ```
  `electron/tests/plugin/inventory.test.ts`：新增「停用 ws 里 getPluginDetail 四组都照列（工具组不为空）」——沿用 `mkFullPlugin` 与 `installPluginDevDir`，装到 `w1` 后 `setPluginEnabled('inv', 'w1', false)` 再取详情。
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces；提示行样式按 Task 11 定值。
- [ ] **Step 4：确认绿与门禁**：三个文件 → PASS；`cd electron && node scripts/test.mjs tests/plugin/tool-catalog.test.ts tests/agent/spawn-helpers-tools.test.ts tests/plugin/assembly-grants.test.ts`（文件名以 `ls electron/tests/plugin` 为准）→ PASS；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint` → 0 错误。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/resource-library/ResourceCard.tsx renderer/src/components/resource-library/ResourceDetail.tsx renderer/src/components/resource-library/ResourceCard.test.tsx renderer/src/components/resource-library/ResourceDetail.test.tsx electron/src/main/plugin/tool-catalog.ts electron/src/main/plugin/assembly.ts electron/src/main/plugin/inventory.ts electron/tests/plugin/inventory.test.ts
  git commit -m "fix: 插件停用时其 MCP / 技能 / 智能体卡片不再同时显示「已安装」；插件详情四组组件都不按启停过滤并加停用提示"
  ```

---

## Task 13: 渲染层——候选类与成员管理面（R6）

**Files:**
- Modify: `renderer/src/components/agent/AddAgentDialog.tsx:41,51`、`renderer/src/components/layout/MainLayout.tsx:40`、`renderer/src/components/agent/TeamDialog.tsx:61` 及其成员 / 队长候选渲染、`renderer/src/components/agent/MembersPanel.tsx:158,178-200`、`renderer/src/components/agent/MemberEditDialog.tsx:204`、`renderer/src/components/im/CollabSessionDialog.tsx:75,242-269`、`renderer/src/components/agent/TeamsPanel.tsx`、`renderer/src/components/im/DefaultAgentPickerDialog.tsx`
- Test: 上述各组件既有的 `.test.tsx`

**Interfaces:**
- Consumes: Task 10 的 `availableMembers` / `isMemberOnline` / `memberStatus` / `UNAVAILABLE_LABEL`；载荷上的 `unavailableReason`。
- 三个 `loadDefinitions` 调用点改带活动工作空间。候选列表一律 `availableMembers(...)`。成员卡片：`memberStatus(member) === 'unavailable'` → 状态胶囊显示 `插件已停用`（样式按 Task 11 定值）、不渲染启动 / 停止按钮、设为默认禁用，编辑 / 移出照常。`MemberEditDialog:204` 的条件改用 `isMemberOnline(member)`。`TeamsPanel` 的成员与队长不可用时名字旁带标记。

- [ ] **Step 1：写失败的测试**（渲染辅助与 mock 沿用各文件既有写法；夹具成员加 `unavailableReason: 'plugin_disabled'` 的一个）
  ```tsx
  it('添加智能体：不可用的插件智能体不在可添加列表；loadDefinitions 带工作空间 id', …);        // AddAgentDialog.test.tsx
  it('loadDefinitions 带活动工作空间', …);                                                      // MainLayout.test.tsx
  it('建团队：成员与队长候选都不列不可用成员', …);                                              // TeamDialog.test.tsx
  it('成员卡片：不可用 → 胶囊「插件已停用」、无启动 / 停止按钮、设为默认禁用、编辑与移出可用', …);  // agent/MembersPanel.test.tsx
  it('成员不可用时保存后不提示重启、不启停', …);                                                // MemberEditDialog.test.tsx
  it('协作会话：成员候选不列不可用成员；团队候选照列', …);                                      // CollabSessionDialog.test.tsx
  it('团队面板：不可用的成员与队长带「插件已停用」标记', …);                                    // TeamsPanel.test.tsx
  it('默认智能体选择：不列不可用成员', …);                                                      // DefaultAgentPickerDialog.test.tsx
  ```
  `member-status-lock.test.ts` 的允许清单同步删掉本任务清零的三处文件（`agent/MembersPanel.tsx`、`agent/MemberEditDialog.tsx`、`im/CollabSessionDialog.tsx`）。
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces。
- [ ] **Step 4：确认绿、定值对照与门禁**

  Run: 这些测试文件 → PASS；`cd renderer && npx pnpm@9.0.0 vitest run` → 全量 0 failed；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint` → 0 错误。按 Task 11 定值清单逐项核对本任务的样式（grep 代码）。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/agent/AddAgentDialog.tsx renderer/src/components/layout/MainLayout.tsx renderer/src/components/agent/TeamDialog.tsx renderer/src/components/agent/MembersPanel.tsx renderer/src/components/agent/MemberEditDialog.tsx renderer/src/components/im/CollabSessionDialog.tsx renderer/src/components/agent/TeamsPanel.tsx renderer/src/components/im/DefaultAgentPickerDialog.tsx <本任务改动的测试文件> renderer/src/lib/member-status-lock.test.ts
  git commit -m "feat: 界面候选列表不列不可用的插件智能体，成员卡片标「插件已停用」并禁用启动与设默认"
  ```

---

## Task 14: 渲染层——会话与看板面（R10；`session:listChanged` 刷新）

**Files:**
- Modify: `renderer/src/components/im/MembersPanel.tsx:33-41`、`renderer/src/components/im/MentionInput.tsx:486,1089`
- Modify: `renderer/src/stores/session.store.ts:351,479,775`
- Modify: `renderer/src/components/task-board/TaskBoardView.tsx:267-272`、`renderer/src/components/task-board/EditTaskDialog.tsx`（指派下拉）、`renderer/src/components/task-board/useTaskEntityNames.ts`（加 `agentUnavailable`）、`renderer/src/components/task-board/BoardCard.tsx:207-210`、`renderer/src/components/task-board/TaskDetailPanel.tsx`（执行者处）
- Test: `renderer/src/components/im/MembersPanel.test.tsx`、`renderer/src/components/im/MentionInput.test.tsx`、`renderer/src/stores/session.store.test.ts`、`renderer/src/components/task-board/TaskBoardView.test.tsx`、`renderer/src/components/task-board/EditTaskDialog.test.tsx`、`renderer/src/components/task-board/BoardCard.test.tsx`、`renderer/src/components/task-board/TaskDetailPanel.test.tsx`、`renderer/src/lib/member-status-lock.test.ts`

**Interfaces:**
- Consumes: Task 10 的全部导出。
- Produces: `TaskEntityNames.agentUnavailable: (instanceId: string) => boolean`。
- `MentionInput`：@ 成员菜单过滤改 `isMemberOnline(m)`；只读提示在「`members.length > 0` 且全部不可用」时显示 `会话的智能体所属插件已停用，会话只读（历史可查看）`，否则维持既有文案。
- `session.store`：`:351` 与 `:479` 改用 `sessionMembersReadOnly(...)`；`:775` 的 `onListChanged` 回调在 `pullSessionList()` 之后补两步——有激活会话则 `loadMembers(activeSessionId)`，有当前工作空间则 `useAgentStore.getState().loadMembers(currentWorkspaceId)`（`session.store` 引 `agent.store` 不成环：`agent.store` 只引 `workspace.store`；实施时确认）。
- `TaskBoardView`：`assigneeOptions` 从 `availableMembers(members)` 派生。`EditTaskDialog`：当前指派对象不可用时，下拉保留它为一个 `disabled` 选项、标签后缀 `（插件已停用）`，不自动改值。`BoardCard` / `TaskDetailPanel`：执行者不可用时名字旁渲染 `插件已停用` 标记。

- [ ] **Step 1：写失败的测试**
  ```tsx
  it('会话成员面板：不可用成员显示「插件已停用」而不是在线 / 离线', …);                 // im/MembersPanel.test.tsx
  it('@ 菜单不列不可用成员', …);                                                         // MentionInput.test.tsx
  it('成员全部不可用 → 编辑面禁用，提示「会话的智能体所属插件已停用，会话只读（历史可查看）」', …);
  it('成员全部移出 → 仍显示既有提示「会话成员已全部移出，会话只读（历史可查看）」', …);
  it('selectSession / loadMembers：成员全部不可用 → activeSessionReadOnly 为 true', …);  // session.store.test.ts
  it('session:listChanged → 重拉当前会话成员与当前工作空间的 agent 成员', …);
  it('看板指派选项不列不可用成员', …);                                                   // TaskBoardView.test.tsx
  it('编辑任务：当前指派不可用 → 下拉保留为禁用选项并带「（插件已停用）」，提交值不被改掉', …);  // EditTaskDialog（无既有测试文件则新建贴源）
  it('卡片与任务详情：执行者不可用时带「插件已停用」标记', …);                            // BoardCard.test.tsx / TaskDetailPanel.test.tsx
  ```
  `member-status-lock.test.ts` 的允许清单清空（删 `im/MembersPanel.tsx`、`im/MentionInput.tsx` 两项）。
- [ ] **Step 2：跑测试，确认红**
- [ ] **Step 3：实现**：按 Interfaces；标记样式按 Task 11 定值。
- [ ] **Step 4：确认绿、定值对照与门禁**：这些测试文件 → PASS（lock 用例在清单清空后仍须绿）；`cd renderer && npx pnpm@9.0.0 vitest run` → 全量 0 failed；`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint` → 0 错误。按定值清单逐项核对。
- [ ] **Step 5：Commit**

  ```bash
  git add renderer/src/components/im/MembersPanel.tsx renderer/src/components/im/MentionInput.tsx renderer/src/stores/session.store.ts renderer/src/components/task-board/TaskBoardView.tsx renderer/src/components/task-board/EditTaskDialog.tsx renderer/src/components/task-board/useTaskEntityNames.ts renderer/src/components/task-board/BoardCard.tsx renderer/src/components/task-board/TaskDetailPanel.tsx <本任务改动的测试文件> renderer/src/lib/member-status-lock.test.ts
  git commit -m "feat: 会话成员、@ 菜单、只读提示与看板执行者按可用性呈现；看板指派不列不可用的插件智能体"
  ```

---

## Task 15: 全量门禁、真机验收与文档

**Files:**
- Modify: `docs/specs/2026-10-21-plugin-scoped-activation-design.md` §2（就地加注）、`docs/specs/2026-12-05-plugin-master-switch-agents-design.md`（状态改「已实施」，实施期修订写进文末附录）、`AGENTS.md`（「架构关键点」加一条要点；「测试命令多带了位置参数」一行的汇总数回填）、`CHANGELOG.md`
- Modify: `.omo/feature-matrices/2026-12-05-plugin-master-switch-agents.md`（W5 验收回填）

- [ ] **Step 1：全量门禁**

  Run: `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`、`npx pnpm@9.0.0 test`（全量命令后面什么都不加）
  Expected: 全部 0 错误 / 0 failed。记下两个 workspace 的文件数与用例数；跑完核对 `~/.momo-studio/state.db-wal` 的修改时间没变（测试前后各一次）。
- [ ] **Step 2：整分支评审**（按所选执行方式：子代理驱动时的整分支评审，或 Native 时的独立评审者），评审意见逐条核实后修复，修复带回归锁。
- [ ] **Step 3：真机验收**（走 `momo-acceptance`：隔离实例 + CDP 接管；注意第二个检出并存时的 vite 端口陷阱）。按设计 §8 的三个锚点取证：
  - 存量：一个带智能体的已装插件在两个工作空间里启停不同——停用的那个：成员卡片标记、启动被拒、会话里发消息被拒且不落库、派发工具里没有它、已指派任务等待、手动启动与恢复被拒、答复它的提问卡被拒；重新启用后恢复。
  - builtin：山海小队 / `general-assistant` 前后一致。
  - 资源库：插件页开着在两个工作空间之间切换，开关与徽标跟随；在「其实已停用」的工作空间里点一次开关即启用。
  报告落 `.omo/qa-reports/2026-12-05-plugin-master-switch-agents/`，矩阵每格回填证据。
- [ ] **Step 4：文档**：按 Files 所列逐项更新（AGENTS.md 要点里写清：总闸现含插件智能体；判定与在线态的单一入口；闸只在入口、原语不加；挂起不写 `last_running`；启用的三个写入点）。
- [ ] **Step 5：Commit**

  ```bash
  git add docs/specs/2026-10-21-plugin-scoped-activation-design.md docs/specs/2026-12-05-plugin-master-switch-agents-design.md AGENTS.md CHANGELOG.md
  git commit -m "docs: 插件总闸覆盖插件智能体——设计状态、10-21 设计加注、AGENTS 要点与 CHANGELOG"
  ```
  版本号（三处 `package.json` 的 alpha 号 +1）在合入 main 时由控制器处理，本任务不动。

---

## 执行期修订（2026-12-06，以 SDD 台账为准）

计划正文一字不改（仓库惯例）。以下是执行期与计划字面的出入；逐条裁定以 SDD 台账 `.superpowers/sdd/2026-12-05-plugin-master-switch-agents/progress.md` 为准，设计的就地加注与两个附录（附录 A 实施期修订与勘误、附录 B 已知限制）见 `docs/specs/2026-12-05-plugin-master-switch-agents-design.md`。

- **Task 1**：表存在判定**不走**「写法抄 `agent/runtime-roles.ts` 的 `tasksTablePresent`」——本文 Task 1 Step 3 的这句已失效：`storage/db.ts` 新增 `tableExists(name)`，新模块与 `runtime-roles.ts` / `runtime-scope.ts` 的两份存量副本都改走它（评审 Important，提交 `a913f29d`）；定义载荷不传工作空间时不附 `unavailableReason`（`undefined`），设计 §3.2 同步对齐（`4bd8690f`）；契约字段三处都是可选字段。
- **Task 2**：按计划落地（`019d41c1`）；订阅是进程级的——进过一次资源库后每次切换工作空间都会发一次 `resource:list`（与设计 R14 一致）。
- **Task 3**：`writeSpawnFailureBubble` 实际有三处调用，签名改 `(input, err)` 后对字符串实参走 `String(err)`、标题走旧文案（行为等价）。
- **Task 4**：提交比 `git add` 清单多一个共享替身模块 `electron/tests/agent/availability-runtime-stubs.ts`（控制器派发说明里建议的，供后续任务复用）；实现中发现一处存量缺陷（`agent:addMember` / `agent:start` 的模型兜底把写库前的旧 `def` 传给 `buildSpawnOpts`），不在本计划范围，记为合入后的跟进修复。
- **Task 5**：「发消息被拒」的文案原本到不了用户眼前（`MentionInput` 的 catch 只把草稿放回输入框）——计划漏列的消费面：Task 14 增加发送失败提示、Task 11 的预览清单加第 ⑧ 项；委派进站的 `startTurn` 检查 `readOnly`（Task 8 落地）；派发更正：人工答复投递不经 `sendUserMessage`，`answerHuman` 的首行闸是唯一守卫。
- **Task 6 / 7 的修订**（详见台账）：`assertTaskReceptionAvailable` 对不存在的任务行不抛；接待者三选一取不到时不拦（「只带来源会话、没有委派目标」的任务手动启动 / 恢复不拦，记已知限制）；`answerHuman` 的闸对全部调用方一律生效（超时清扫器的 `deny_and_wrap` 同样被拒）；`task:resume` 对 `assigned` / `session_queued` 补拒绝；`task:update` 只在补丁值与现值不同时校验、带跨节点路由的任务不做本地校验、跳过条件按补丁之后的实际 `routing` 判（修复轮 1，`9d9d0898`）；`list_delegation_targets` 滤空后的提示语如实（成员句 `a09def56`、团队句 `af4fda67`）；`task/reception.ts` 与 `task/resume.ts` 的「决议执行 agent」不能共用（设计 §11 的开放问题）。
- **Task 8**：委派进站解析改「先滤后找」——同 slug / 同名里一个不可用时落在可用的那个上。
- **Task 9**：重配置循环的「跳过不可用成员」不分启停方向一律生效（`d8f5eab6`）；启用方向不主动重建被挂起成员的运行时（设计原文）；挂起的排队链回执换挂起文案、账本行原因仍是「已被系统重启…」（设计 §5 已知限制）。
- **Task 10**：契约测试由「形状串出现过」补强为逐接口比对，成员在线态锁按 UTF-16 码元抹注释（评审 Important ×2，修复轮 1，`7abd8aca`）。
- **Task 11**：预览门禁结论——负责人 2026-12-06 确认「按预览落码」：新标记统一 warning 档不改对比度、插件详情提示行放在「配置预览」之前、资源卡片的「插件已停用」统一 warning 色、智能体配置详情面板「已启用」的 MCP / 技能卡片保持现状。**负责人规则**（硬规则，逐字）：「如果插件停用，所有选择类，包括 @、下拉、列表都不应该显示这个停用插件下的 agent、skill、mcp」——选择类界面一律不列、不做成禁用项、不带标记；管理面保留并标记。两处边界随之裁定：编辑任务弹窗用中性占位选项（取代「保留为禁用选项并标记」）；编辑团队弹窗隐藏不可用成员、保存不移出——停用期间移出团队里的不可用成员**不补入口**（负责人定）。读码证伪设计 §6 行 36：看板的三个弹窗各自直连成员清单。
- **Task 12**：提示行位置按已确认的预览（「状态」之后、「配置预览」之前，`cebd7207`——控制器派发说明写错在先）；装配收窄到被查看的插件——`listAssembledToolDefs` / `buildPluginToolRefs` 的 opts 多了 `pluginId`，`getPluginDetail` 传 `{ includeDisabledPlugins: true, pluginId }`（本文 Task 12 Interfaces 的单选项签名已失效；评审 Important + Ruling，修复轮 1，`ca88e1c8`）；资源卡片的文案改用 `UNAVAILABLE_LABEL`。
- **Task 13**：新增展示组件 `renderer/src/components/agent/UnavailableMemberTag.tsx`（形状 C 行内标记，三个组件共用——计划的文件清单没有它）；`TeamDialog` 队长皇冠的自动回落跳过不可用成员；`DefaultAgentPickerDialog` 的自动预选与各弹窗空态按可用列表判（`AddAgentDialog` 可用定义为 0 → 「暂无可用智能体定义」）；成员有但全部不可用时三个弹窗的空态句字面不准——待负责人裁定的文案事项。
- **Task 14**：看板是**四个**选择点而不是两个——只有工具栏筛选由 `TaskBoardView` 派生，新建任务 / 指派并放入队列两个弹窗各自直连 `ipc.agent.listMembers`（文件清单追加 `im/CreateTaskDialog` 与 `task-board/AssignTargetDialog`）；编辑任务的占位选项取代「禁用选项」——本文 Step 1 的「下拉保留为禁用选项并带『（插件已停用）』」与 Review Focus 第 5 条的画法作废（「不悄悄清掉」的意图不变）；新增发送失败提示与 `session.store` 的 `activeSessionReadOnlyReason`（`'empty' | 'unavailable'`）；评审后跟进三项（`b9950493`、`d60f2cfa`）：新建任务弹窗预填的指派对象不可用时回落为未指派、工具栏筛选值不在选项里时复位、发送后只读为真时重拉成员。
- **Task 15**：执行次序改为「真机验收 →（验收缺陷：一个修复者 + 一次限定复审）→ 全量门禁 → 文档提交 → 整分支评审 → 至多一轮修复波 + 一次限定复审 → 最终全量门禁 → 收尾」（本文 Step 1–4 的编号不改）；全量取数改为两个 workspace 依次各跑一遍（并行的 `npx pnpm@9.0.0 test` 在 8 核机上会让负载敏感的 `electron/tests/sandbox/process-registry.test.ts`「kill by port」超预算，连红两次、单跑全过）；验收缺陷 D1（默认智能体不可用时「选择默认会话智能体」弹窗取消后重进会话视图重弹）的修复提交 `69c42591`。
- **整分支评审修复波**（2026-12-07；评审范围 `6105bde2..6a2c241c`，结论「With fixes（非阻塞）——修完可合入」；代码与用例 `12ce6da6`，文档回填是其后一个提交）：两处行为修复——`task:update` 的 `routingJson` 旁路（纳入受保护字段剥离清单）、`session.store` 发送后的只读置位带同会话条件；行为不变的重构与勘误——成员类入口的两个闸收敛为新模块 `agent/availability-gates.ts`（计划里没有这个文件；没有放进 `definition-availability.ts`，否则成加载期环）、`agent-queries` 新增 `listAvailableMembers`（四处名单排除点共用）、四处 warning 档状态色改引 `BADGE_TONE_CLASSES.warning`、代码注释里的设计章节号与裁定编号更正；测试补强——`plugin:listAssembledTools` 的 handler 行为锁（新文件 `tests/plugin/list-assembled-tools-ipc.test.ts`）、停用 / 启用方向互斥的用例补强（`T-main` 字面要求的「`notifyExecutor` 未被调」不成立：在跑任务转 paused 的既有联动会调一次）、五份整体替身补齐缺的导出、`tests/agent/ipc-handlers.test.ts` 改走跑完迁移的临时库。本文各任务的 Interfaces 与文件清单原文不改；逐条见设计附录 A 的 A36–A47 与台账。
