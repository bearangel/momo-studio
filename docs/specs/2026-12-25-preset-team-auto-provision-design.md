# 预置团队「就绪即补位」触发扩展设计

- 日期：2026-12-25
- 状态：已实施（2026-12-25）
- 关联上游：`docs/specs/2026-11-30-builtin-shanhai-team-design.md` §7.2

## 背景

系统预置 4 个智能体（墨墨 `general-assistant`、驺吾 `zouwu`、应龙 `yinglong`、开明 `kaiming`）与「山海小队」，通过 `preset-team-bootstrap.ts` 的 `assemblePresetTeam` 自动就位，并用 kv_store 键 `shanhaiPreset:<workspaceId>` 做一次性幂等标记。

现状只有两个触发时机：

1. 应用启动：`index.ts` 调 `ensureShanhaiTeamsBootstrapped()`，对每个工作空间跑一遍；
2. 引导流程：`onboarding:applyPlan` 成功后，对该工作空间补跑一次 `ensureShanhaiTeamForWorkspace`。

实际使用中暴露两个缺口（本机数据 / 日志可证）：

- 2026-12-25 13:49 跳过引导 → 13:49:57 在 App 中新建工作空间 → 13:50:28 建供应商 → 13:51:01 设默认模型 → 13:51:26–35 手动逐个启用 4 个预置。`workspace:create`、`settings:updateGlobal` 都没有触发预置，新建空间里既没有成员也没有团队，用户只能手动加入；直到 16:40 重启应用，启动预置才用默认模型把 4 人 + 山海小队补齐（`memberCount: 4, joinedCount: 0`）。
- 在已运行的应用中新建工作空间（只填路径和名称）后，成员与团队同样要等下次重启才出现。

绑定来源（`resolvePresetBindingSource`：工作空间默认 agent 成员模型 → 全局默认聊天模型）只有在「建空间当下已经就绪」时才能当场预置；用户从零配置的场景里，模型来源总是晚于建空间才出现。

## 目标

- 用户要的效果：**新建工作空间后，4 个预置智能体与「山海小队」出现在工作空间里即可**（不要求预热运行时进程，成员按现有平台语义为在线意图、按需拉起）。
- 任何「模型绑定来源变成可用」的现成入口都触发一次补位，不需要重启 App 或手动加入。
- 保留既有一次性 flag 语义：flag 置位后不再复活（用户删团队 / 改名是用户的处置）。

## 非目标

- 不改变预置启用与组队的数据库编排（`assemblePresetTeam`、`enablePresetDef` 的校验 / 覆盖语义不动）。
- 不预启动 runtime，不改写 `last_running`（沿用既有平台标准在线语义）。
- 不为「无模型来源」的成员发明占位 / 未绑定模型状态（即不采用「建空间即落位、模型留空」的方案）。
- 不改 hub 镜像落位路径（`mirror-applier` 直接调 `createWorkspace`，按镜像快照组队，不走本次运行期触发钩子）。
- 不改引导流程本身的选项与 plan 语义。

## 方案取舍

| 方案 | 做法 | 取舍 |
|---|---|---|
| **A 就绪即补位（选用）** | 保留一次性 flag 与既有编排层，在「工作空间创建」「默认模型写入」「默认 agent 设置」「手动启用预置」等就绪时机触发同一单工作空间入口；模型未就绪继续跳过、不置 flag、等下一个时机 | 改动集中在触发接线与串行 / 广播；不引入未绑定模型状态；覆盖跳过引导后的真实路径 |
| B 建空间即落位（允许未绑模型） | 建空间时就启用 4 个预置建队，模型字段留空，后续再绑定 | 改动预置启用校验与「未配置模型成员」的消费链，面大；成员在配置模型前不可用 |
| C 只在建空间时补一次 | `workspace:create` 调一次 ensure | 最省事，但建空间时还没默认模型的场景（跳过引导首启）仍然只能等重启 |

选 A。B 超出「出现在工作空间里即可」所需，且改变既有预置启用语义；C 不能根治原有的首个问题。

## 设计

### 触发点

统一入口仍为 `ensureShanhaiTeamForWorkspace(workspaceId, trigger)`（幂等、容错、永不上抛）。`trigger` 联合类型扩展（只影响日志标签）：`'startup' | 'onboarding' | 'workspace-created' | 'model-ready' | 'default-agent' | 'preset-enabled'`。

保留既有：

1. `index.ts` 启动 `ensureShanhaiTeamsBootstrapped()`（`startup`）；
2. `onboarding:applyPlan` 落库后 `await ensureShanhaiTeamForWorkspace(wsId, 'onboarding')`（原文不动）。

新增运行期触发（都经一个新包装函数，统一做引导未完成门禁 + 串行 / 单飞 + 刷新广播）：

3. **工作空间创建**：`workspace:create` handler 在 `createWorkspace` 成功后 `await` 补位，再返回 `ws`。这样 `workspace.store.create` 把新空间设为激活后，`MainLayout` 随即 `loadMembers/loadTeams` 就能直接拉到 4 人 + 团队（无额外等待 / 竞态）。补位失败只 warn，不改变 `workspace:create` 的返回与失败语义。
4. **默认模型写入**：`settings:updateGlobal` handler 在 patch 含有 `defaultChatModel`（且非空）时，对所有尚未预置的工作空间按 `listWorkspaces()` 顺序补位；handler 改为 `async`，补位完成后返回 `getGlobalSettings()`。覆盖「先建空间、后配默认模型」（跳过引导首启的原始路径）。
5. **设置默认会话 agent**：`workspace:setDefaultAgent` 设为非空 `instanceId` 后补位（默认 agent 的模型是绑定来源①）。
6. **手动启用预置**：`agent:enablePreset` 在本工作空间新加入成员（`joinedNow`）后补位（覆盖用户手工启用某个预置作为模型来源的路径）。

### 引导未完成门禁

新增的运行期触发（3–6）在调用前判定 `readOnboardingStatus() === 'pending'` 时直接跳过。

原因：新装引导的 `WorkspaceStep` 也会走 `workspace:create`，而 `ProviderStep` 已提前写好 `defaultChatModel`；若此时触发补位，会在用户还没选 plan 之前就把 4 人 + 山海小队建出来，与 `applyPlan` 自己的选人 / 建团逻辑打架。引导路径继续由既有的 `applyPlan` 后补跑负责；跳过 / 完成引导之后，运行期触发才生效。

### 串行与单飞

补位是「读状态 → 逐个启用 / 加成员 → 建队 → 置 flag」的多步异步流程，并发触发可能：

- 同一工作空间两次都看到 flag 未置，各自建一次同名团队（`teams` 表无名字唯一约束）；
- 不同工作空间并发写同一批全局 `builtin-*` 定义，互相覆盖模型绑定。

因此在 bootstrap 模块加模块级串行队列（同一时刻只跑一个补位任务），并对同一 `workspaceId` 的进行中任务做单飞复用（后来者等待并拿到同一个结果，避免队列里排两次无谓任务）。启动循环仍按既有顺序串行执行。

### 界面刷新

新增运行期触发的包装函数在 `ensureShanhaiTeamForWorkspace` 返回 `outcome === 'created'`（确实建了团队 / 加了成员）后调用既有 `broadcastResourceChanged()`；renderer 已有 `agent.store.initResourceChanged()`（`MainLayout` 常驻挂载）订阅 `resource:changed`，会重拉当前工作空间的 `members` 与 `teams`。`workspace:create` 路径因 handler 已 await 补位，切换空间后的 `MainLayout` 自身加载亦能看到，双保险。`startup` / `onboarding` 的既有路径不需要新增广播（窗口未建 / 引导结束切到主界面会重新加载）。

### 边界与失败语义

- **无绑定来源**：返回 `noBinding`、不置 flag、不报错；下一个就绪时机（例如写入默认模型）会再试。
- **任何失败**（YAML 缺失、DB 错误）：入口记 warn、不置 flag 并返回 `failed`；不阻塞创建空间 / 设置 / 启用预设的应答，下次触发或下次启动重试。
- **一次性 flag**：走到就位（`created` 或同名团队命中 `existing`）即置位；之后所有触发直接 `alreadyDone`，用户删团队 / 改名不复活。
- **同名团队命中**：保持既有行为（只置 flag、不动其成员集）。
- **世界边界**：工作空间在补位前被删 → 入口返回 `null`，不置 flag。
- **并发**：全局串行 + 同 ws 单飞，保证不会产生第二支「山海小队」。
- **反目标**：不在 `createWorkspace` / `updateGlobalSettings` 这些数据层函数内部藏副作用（触发只挂在 IPC handler 层的现成入口）；不修改预置启用校验去允许空模型；不在 preload / renderer 新增刷新通道（复用 `resource:changed`）。

## 影响文件（预计）

- `electron/src/main/agent/preset-team-bootstrap.ts`：trigger 联合扩展、引导门禁包装函数、串行队列 + 单飞、成功后 `broadcastResourceChanged`。
- `electron/src/main/workspace/ipc.handlers.ts`：`workspace:create`、`workspace:setDefaultAgent` 接线。
- `electron/src/main/settings/ipc.handlers.ts`：`settings:updateGlobal` 接 `defaultChatModel` 触发。
- `electron/src/main/agent/ipc.handlers.ts`：`agent:enablePreset` 接线。
- 测试：`electron/tests/agent/preset-team-bootstrap.test.ts`（触发 / 单飞 / 并发 / 广播 / 门禁）、新增或扩展 workspace / settings / agent IPC 触发用例；既有 onboarding、preset-team 测试作回归锁。
- 文档：`docs/specs/2026-11-30-builtin-shanhai-team-design.md` §7.2 就地去注释触发面扩展；按需补消费面矩阵。

## 验收

1. 已配置默认模型时，在 App 内新建工作空间（只填名称与路径）→ 立即在工作空间看到 4 个预置成员与「山海小队」，无默认 agent 时默认 agent 为墨墨。
2. 跳过引导 → 新建工作空间（此时无模型）→ 不会报错也不建；随后设置默认模型 → 4 人 + 山海小队自动出现，无需重启。
3. 删除山海小队或改名后，再次触发（改默认模型 / 重启等）不会复活。
4. 引导流程（status 仍 pending）中创建空间时不会提前出现 4 人 + 山海小队；走完 `applyPlan` 后按既有逻辑补跑就位。
5. 手动启用某个预置且工作空间由此获得模型来源时，其余 3 人 + 山海小队自动补齐；若仍无任何绑定来源则跳过不置 flag。
6. `workspace:create` / `settings:updateGlobal` 的返回值形状不变，补位失败不影响原应答。
