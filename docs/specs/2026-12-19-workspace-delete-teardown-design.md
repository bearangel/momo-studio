# 工作空间删除与解散会话的数据收尾（设计）

- 日期：2026-12-19
- 分支（拟）：`fix/workspace-delete-teardown`
- 状态：**负责人已确认**（2026-12-19；已完成一轮实现者视角审稿，修订见附录 B）。整分支评审（2026-12-20）后的修复波见附录 C10（记忆索引的删除与重建——R-1 的机制作废；D1–D3 三处代码修复）
- 消费面矩阵：`.omo/feature-matrices/2026-12-19-workspace-delete-teardown.md`（gitignored）

## 0. 一句话

**删除工作空间 = 先停、再删、后收尾：停掉它的运行时与连接，在一个事务里按依赖顺序清掉归属它的每一行，再清钥匙串 / hub 绑定 / 磁盘快照 / 保留的服务 / 本地偏好；解散会话走同一个清理函数；启动时把历史孤儿扫掉；全库归属关系由一条审计锁钉死。**

## 1. 背景与证据

### 1.1 现象

用户删除工作空间报 `FOREIGN KEY constraint failed`，工作空间删不掉；目录先手动删掉再删工作空间，同样报错。

### 1.2 根因（已复现）

`deleteWorkspace`（`electron/src/main/workspace/crud.ts`）只发一条 `DELETE FROM workspaces`，指望所有子表靠外键级联消失。迁移后的真实 schema 里，指向 `workspaces(id)` 的 10 条外键中有 2 条没有 `ON DELETE CASCADE`，而连接开着 `foreign_keys = ON`：

| 表 | 来源迁移 | 后果 |
|---|---|---|
| `session_groups.workspace_id` | 067 | 建过会话分组的工作空间删不掉 |
| `memories.workspace_id` | 027 | 有**工作空间级**记忆的工作空间删不掉（会话级记忆随 `sessions` 的级联链被带走） |

隔离库复现（生产迁移 + 生产 `deleteWorkspace`，每格只差一个变量）：空工作空间 ✓、只有会话 ✓；加一条分组 ✗；加一条工作空间级记忆 ✗。负责人真实库（只查计数）：6 个工作空间里 4 个因此不可删。

「目录已删」不是第二个病因：渲染层 `remove` 直接调 IPC，`deleteWorkspace` 是纯数据库操作、不看目录；删除成功之后的三步（文件索引释放 / 插件配置 / 插件服务）也与目录无关。

现有删除测试只建了一个空工作空间，从没覆盖到这个缺口。

### 1.3 侦察带出的相邻缺口

| 缺口 | 证据 |
|---|---|
| 删工作空间在无外键的表里留孤儿 | 负责人库：`tool_calls` 209 行、`journal_entries` 24 行、`messages` 24 行、`task_groups` 1 行 |
| **解散会话同样留孤儿，而且是主要来源** | `messages.session_id` 无外键，`deleteSessionOp` 不删消息。负责人库：355 条消息的会话已不存在，拖着 **159,898 条事件**；`message_events` 是最大的表（130.5MB，索引另约 70MB） |
| 删工作空间时什么都不停 | 没有调 `stopAgentRuntime`；`stopAllMcpForWorkspace` 注释写着「workspace 销毁时调用」但全仓零调用方；浏览器视图与 stash 常驻；在跑的智能体继续往无外键的表里写 |
| 成员的密钥覆盖留在钥匙串 | `cascadeRemoveDefinition`（删智能体定义）的先例是删行后清 `agent.<instanceId>.api_key_override`；工作空间删除靠级联删成员行，不清密钥 |
| 变更日志的文件快照留在磁盘 | `<userData>/journal/<wsId>/objects/`；负责人库里仍留着 12-11 删掉的那个空间的目录 |
| 弹窗文案与行为不符 | 删除确认写「将删除工作空间目录及全部 git 历史」，实际只删数据库记录；解散确认写「所有成员将被移除」，实际（改后）还会删掉全部消息 |

## 2. 目标 / 非目标 / 反目标

### 目标

- **G1** 有会话分组 / 工作空间级记忆的工作空间可删除。
- **G2** 删除后库里不留下任何归属它的行：13 张表 + 记忆全文索引，**一个事务**，任一步失败整体回滚、工作空间原样保留。
- **G3** 删除时不发生「边删边写」：先停该空间成员的运行时与在途链、MCP 连接、浏览器视图；停不住就不删；消息缓冲区不因删除而堵死。
- **G4** 库外残留清掉：钥匙串密钥覆盖、hub 绑定（尽力而为）、变更日志快照目录（尽力而为）、浏览器分区数据（尽力而为）、该空间保留的后台服务、界面本地偏好。
- **G5** 解散会话真正删数据，复用同一个清理函数；删之前先停该会话的活跃流。
- **G6** 启动时清扫历史孤儿：按同一份归属清单删「归属已不存在」的行，幂等，记条数。
- **G7** 两个确认弹窗的文案与实际一致。
- **G8** 审计锁：全库每一个带归属键的列都被显式认领——有级联外键、进拆除清单、或登记为归属标注，否则测试变红。

### 非目标

- 不删磁盘上的工作空间目录与文件（文案改准，不实现删目录）。
- 不改 schema、不加迁移（理由见 §4 丙）。
- 不动 `workspace_mirror_registry`：它按工作空间**名**累积登记、本就是尽力而为的缓存。
- 不处理 hub 侧对委派任务的记录（跨节点），不处理镜像落位的远端状态。
- 不清理钥匙串里的**历史**孤儿密钥（密钥按 key 寻址，删掉的成员 id 已不可知）。
- 不清理 `momo.read-seq.v1` 里已删会话的键与 `localStorage` 里已删工作空间的历史偏好键（体积小、无害）。
- 不把「已删会话」的拦截扩展到 `insertMessage`（126 个调用方的热路径）——不经流中继的迟到直写接受为孤儿，由启动清扫兜底（§8）。
- 不做 `VACUUM`：清掉行之后库文件不会立刻变小，空间由后续写入复用。

### 反目标

- 关外键（`PRAGMA foreign_keys = OFF`）来删，或迁移重建表。
- 只删两张报错的表、其余照旧留孤儿。
- 给 `DELETE FROM workspaces` 加重试或吞错。
- 只靠「删前排空一次」来保护消息缓冲——迟到的事件照样能把全应用的事件落盘堵死（§3.2）。
- 先删记忆主表行、后删索引行；或先删会话行、让级联带走记忆。
- 清扫时按名字或前缀猜归属——只认归属键。
- 解散会话时不停活跃流就删数据。
- 给任何选择类界面加回已删工作空间的东西（本变更不动任何选择类界面）。

## 3. 现状事实（设计依据）

### 3.1 数据库：归属与级联（`PRAGMA foreign_key_list` 审计，迁移到 097 的真实 schema）

级联链上已有的：`sessions` → `session_members` / `session_compactions` / `session_summaries` / `session_model_overrides` / `human_requests(session_id)`；`workspaces` → `tasks` → `task_runs` / `human_requests(task_id)`；`teams` → `team_members` / `team_capabilities`；`workspace_agent_members` → `agent_assignment_capabilities`；以及 `workspace_allocations` / `workspace_members` / `workspace_settings` / `plugin_enablements`；`message_events` → `messages`。

**没有挂在级联链上、需要显式处理的（13 张表 + 1 个索引）：**

| 归属 | 表 | 现状 | 处理时的硬约束 |
|---|---|---|---|
| 工作空间 | `memories`（工作空间级 + 会话级） + `memories_fts` | FK 无级联 | **先删索引行、后删主表行**：主表行已不在时索引里的词删不掉（实测：裸 `DELETE` 不报错但 `MATCH` 仍命中，`integrity-check` 也报通过），只有按主表重建能清。主表只经 `storage/memories/repo.ts` 写。**附录 C10（2026-12-20 终审修复）**：索引行只经记忆仓库的 FTS5 `'delete'` 命令带分词值删除——对索引表发普通 `DELETE` 同样按原文重新分词、删不掉中文词项；重建是应用层的 `rebuildMemoryIndex`，不是 FTS5 的 `'rebuild'` |
| 工作空间 | `session_groups` | FK 无级联 | 是 `sessions.group_id` 的父表（无级联）——**必须晚于会话** |
| 会话 / 工作空间 | `messages` | 无外键 | `message_events` 随它级联 |
| 消息 | `message_compact_events` | 无外键 | **必须早于消息** |
| 会话 | `session_file_reads` | 无外键 | |
| 工作空间 | `journal_entries`、`tool_calls`、`task_scan_baseline`、`task_scan_baseline_path` | 无外键 | |
| 任务 | `task_dependencies` | 无外键 | |
| 工作空间 | `task_groups` | 无外键 | 是 `tasks.group_id` 的父表（无级联）——**必须晚于任务**（任务随工作空间行级联） |
| 工作空间 | `git_policies`、`hub_group_bindings` | 无外键 | hub 侧另有按名登记 |

`task_scan_baseline*` 以 `(workspace_id, task_id)` 为主键，单删任务也会留行。`journal_entries` / `tool_calls` 上的 `task_id` / `session_id` 是**归属标注**（这条账属于哪次任务 / 会话），行本身归工作空间——工作空间还在，账就还在。

### 3.2 进程内状态

- **运行时**：`stopAgentRuntime({ kind: 'member' }, trigger)`（`agent/runtime-registry.ts`）——暂停名下在跑任务 → 销毁全部作用域 → 停止联动（在途派发链落定并回执）。先例：删智能体定义对在跑的实例先调它；工作空间删除零调用。
- **会话急停**：`RouterService.stopAll(sessionId)` 是同步的——清投递队列与挂起项、打停止标记、取消链并广播中止、关人工请求、闭合周期；**不等流的 `end` 到达**（`end` 晚到，或由子进程退出 / 5 秒强杀合成）。
- **消息缓冲**（`storage/messages/event-buffer.ts`）：`MessageEventBuffer` 是**全应用单例**，50ms / 30 条一批落盘，一次落盘是整批一个事务；失败时 pending 整批保留重试。
- **流中继没有「会话已删」的防护**（`agent/stream-relay.ts`）：`resolveMessageId` 缓存命中时不核对消息行是否还在；`start` 会直接 `insertMessage`。于是消息被删之后，迟到的 `end` / `final` 事件仍会进缓冲 → 外键失败 → 整批回滚并永久重试——**此后所有会话的事件都落不了盘**。唯一安全的一条是 `finalizeStreamOnCrash`（查不到消息行即返回）。
- **MCP**：`stopAllMcpForWorkspace(workspaceId)`（`mcp/host-manager.ts`）现成、零调用方。
- **浏览器**：`BrowserManager.onWorkspaceDeactivated` 会把标签页 stash 起来等切回（`stashedTabs` 按 wsId 常驻）；`clearBrowsingData(wsId)` 委托 `factory.clearData` 清分区数据（分区 `persist:browser-<wsId>`）。接线：`registerWorkspaceHandlers({ onWorkspaceSwitched })` → `BrowserBootHandle.switchWorkspace`。
- **会话级挂起态**：`deleteSessionOp` 已经先清 `clearPendingCycleInject` 与 `clearPendingHumanAnswers`。
- **会话活跃流**：`session:delete` 的守卫 `assertSessionDeletable` 只拦关联了活跃任务的会话，不拦正在流式输出的回合。
- **解散会话的确认文案**（`RoomList.tsx` 单条与批量两处）：现为「所有成员将被移除」——只描述了删会话行这一半。

### 3.3 库外

- **钥匙串**：`deleteSecret('agent.<instanceId>.api_key_override')`（`storage/keychain.ts`）；哪些成员有覆盖看 `workspace_agent_members.api_key_override`——必须在删行**之前**读出来。
- **变更日志快照**：`resolveJournalRoot(workspaceId)` = `<userData>/journal/<wsId>/objects`（`journal/store.ts`），按工作空间分目录。
- **hub 绑定**：`hub:groupUnbind` = RPC `groups.unbind(groupId)` 成功后删本地行。本地行的删除路径目前唯一；读方是 `hub/delegation-runner.ts` 的 `resolveBindingWorkspace`（组 → 本地承接空间）——本地行删掉后，该组新来的委派解析不到空间、按既有路径拒收，这是对的。
- **保留的后台服务**：`process_keep` 成功后进程组进 `keptGroups`（带 `workspaceId`；Windows 在 `winKeptRoots`）。macOS / Linux 的启动清扫只杀「工作目录落在**现存**工作空间里」的孤儿——空间删掉后，它的保留服务既不被跟踪、也不会被清扫。处置见附录 A · U5。
- **界面本地偏好**：`momo.sessionLauncher.prefs.v1.<workspaceId>`（`lib/session-launcher-prefs.ts`，键函数未导出）、`fileTree.expanded.<workspaceId>`（`stores/file.store.ts`，键函数未导出）。（以上两句是调查阶段的现状记录，照原样保留。**实施期修订**：按空间分的键实际有**三把**——第三把 `momo.sessionGroups.collapsed.<workspaceId>` 是 Task 11 评审补列的，见附录 C9；清键并不需要键函数导出——三个模块各导出一个清理函数，由 `workspace.store.remove` 在删除成功后依次调用：`clearLauncherPrefs`（`lib/session-launcher-prefs.ts`；键函数 `storageKey` 仍未导出）、`clearExpandedPrefs`（`stores/file.store.ts`；`expandedKey` 仍未导出）、`clearSessionGroupCollapsedPrefs`（`lib/session-group-prefs.ts`，新建的零依赖叶子模块；键函数 `sessionGroupsCollapsedKey` 导出）。）
- **已有收尾**（保持）：文件索引释放、插件 `config.<wsId>.json`、该空间的插件 multi 服务实例、`workspaceClosed` 事件。

## 4. 做法比较（负责人选甲）

**甲 · 三段编排 + 单一拆除模块 + 审计锁（选定）**
删除分三段：先停 → 再删 → 后收尾。所有删行 SQL 与清扫谓词集中在一个模块；配一条 `PRAGMA` 审计锁，新表漏挂级联会被测试拦住。
取舍：改动面最大（主进程约十几个文件 + 渲染层四处），但删得干净，且同类缺口不再静默复发。

**乙 · 只在删除函数里集中加 DELETE**
`deleteWorkspace` 事务里逐表清 + 审计锁，不管进程内状态与库外残留。
取舍：改动最小，但在跑的智能体边删边写、钥匙串与浏览器视图照旧残留——孤儿只清一半。

**丙 · 补 schema 级联**
迁移重建这些表加 `ON DELETE CASCADE`。隔离库实测：`foreign_keys = ON` 下 `DROP` 被引用的父表直接失败（隐式 `DELETE` 撞 `sessions.group_id`），要走通必须在迁移里关外键，中途失败会让整个连接的外键留在关闭态，风险落在负责人的真实库上；且级联绕过记忆仓库，索引照样漂移。不选。

## 5. 设计

### 5.1 模块与职责

| 模块 | 改动 |
|---|---|
| `storage/workspace-teardown.ts`（新） | 工作空间 / 会话「成批删行」的**唯一写者**：`teardownWorkspaceRows(workspaceId)`、`purgeSessionRows(sessionIds)`、`sweepOrphanRows()`，以及归属清单常量 `OWNED_ROWS` / `DERIVED_INDEXES`（供审计锁）。只依赖 `storage/db`、`storage/memories/repo`、`logger`；不发事件、不碰运行时 |
| `storage/memories/repo.ts` | 新增 `deleteMemoriesByWorkspace`、`deleteMemoriesBySessions`（先索引行后主表行；**不开事务**，由调用方放进事务） |
| `agent/stream-relay.ts` | **会话墓碑**：`markSessionsDeleted(sessionIds)` / `isSessionDeleted(sessionId)`；`routeChunkToBuffer` 入口对墓碑会话的 chunk 一律丢弃（不插消息行、不进缓冲）。另暴露 `flushEventBuffer()` 与 `dropPendingEventsForMessages(ids)` 两个整理入口 |
| `storage/messages/event-buffer.ts` | **外键自愈**：落盘遇到外键失败时，逐条核对消息行是否还在，丢弃已不在的消息的事件（info 留痕）后重试一次；其余失败维持「保留 pending 重试」 |
| `workspace/crud.ts` | `deleteWorkspace` 保持同步、纯数据库：清会话授权（不变）→ `teardownWorkspaceRows` → 清工作空间授权（不变） |
| `workspace/delete-workspace.ts`（新） | 三段编排 `deleteWorkspaceFully(id, deps)`；可脱离 `ipcMain` 单测；浏览器与 hub 经 `deps` 注入 |
| `workspace/ipc.handlers.ts` | `workspace:delete` 只调 `deleteWorkspaceFully`；`WorkspaceIpcOpts` 加 `onWorkspaceDeleted`；删除的是当前活动空间时把 `currentActiveWorkspaceId` 置空 |
| `browser/manager.ts`、`browser/boot.ts`、`main/index.ts` | `BrowserManager.onWorkspaceDeleted(wsId)`；`BrowserBootHandle.deleteWorkspace`；启动序列把浏览器回调经 `WorkspaceIpcOpts.onWorkspaceDeleted` 注入（`browserBoot` 是启动序列里的局部常量）；hub 解绑回调由 `ipc/index.ts` 装配时注入 |
| `journal/store.ts` | 新增 `removeJournalRoot(workspaceId)`：删 `<userData>/journal/<wsId>/`（路径限定在 journal 根之下，尽力而为） |
| `sandbox/process-registry.ts` | 新增按工作空间结束保留服务的入口：POSIX 取 `keptGroups` 里该空间的进程组、Windows 取 `winKeptRoots` 里该空间的根，各自复用 `process_kill` 关闭保留组的既有路径；返回结束数 |
| `im/session-ops.ts`、`im/session.ipc.handlers.ts` | 解散会话按 §5.4 |
| `index.ts` | boot 清扫段（`reconcileDispatchTasksAtBoot` 一带）追加 `sweepOrphanRows()`，`setImmediate` 异步、不阻塞启动 |
| 渲染层 | `WorkspaceTabs.tsx` 文案；`RoomList.tsx` 两处解散确认文案；`workspace.store.remove` 成功后清三把本地偏好键（三个键模块各导出一个 `clear…(workspaceId)`；第三把是评审修订补列的，见附录 C9） |

依赖方向：`workspace/delete-workspace.ts` 只被 `workspace/ipc.handlers.ts` 引入，不构成环；hub 解绑不直接 import `hub/index` 的组客户端，而是由 `ipc/index.ts` 装配时注入（沿用「hub/index 与各 ipc.handlers 双向零 import、setter 注入」的既有纪律）；浏览器回调由 `main/index.ts` 的启动序列注入。

### 5.2 删除工作空间：三段

**读（事务之前，供各段使用）**：该空间的会话 id、成员清单（含是否有密钥覆盖）、hub 绑定的 group_id 列表、该空间全部消息 id。

**① 先停：**

1. 每个在跑的成员（`isAgentRunning`）：`stopAgentRuntime({ kind: 'member' }, { by: 'user', cause: '删除工作空间' })`——在途链落定回执、名下在跑任务暂停、销毁全部作用域。**任一成员停不住 → 中止删除**（不进②），抛「无法停止智能体「X」的运行，工作空间未删除」——没停住的智能体会继续在被删的空间里跑工具，比删不掉更糟。
2. 每个会话：先停该会话的活跃流与在途链（终审修复 D2，附录 C10——可选依赖 `stopSessionStreams`：`ipc/index.ts` 注入的 `RouterService.stopAll`，与解散会话同一个回调；不停的话，删行之后在跑的流与周期看门狗会往已删会话里写孤儿行；每个会话各自 `try/catch`，失败 warn、继续），再 `clearPendingCycleInject`、`clearPendingHumanAnswers`（解散会话同款）。
3. `stopAllMcpForWorkspace(id)`。失败 warn、继续（MCP 进程不是数据库写入方）。
4. 浏览器：`onWorkspaceDeleted(id)`——是该活跃空间则放行等待中的 agent 工具调用并销毁视图；丢弃它的 stash；尽力清它的分区数据。失败 warn、继续。
5. 打墓碑：`markSessionsDeleted(该空间全部会话 id)`——此后迟到的流事件在入口被丢弃。
6. `flushEventBuffer()`（整理：让已停的流的事件随消息一起被删，少走一遍自愈）。

**② 再删**：`deleteWorkspace(id)`（§5.3 的单事务）。抛错则把错误包成 `删除工作空间失败：<原因>` 抛给渲染层，**不进入 ③**；此时一行未删，**不**丢弃任何缓冲事件。

事务提交后 `dropPendingEventsForMessages(该空间消息 id)`（整理，兜住「打墓碑之前」已在 pending 里的残留）。

**③ 后收尾**——每一步独立 `try/catch`，不阻塞：

1. 钥匙串：对读到的有密钥覆盖的成员逐个 `deleteSecret('agent.<instanceId>.api_key_override')`，失败 warn（孤儿密钥无引用风险）。
2. hub 解绑：对每个 group_id 发 `groups.unbind`，fire-and-forget；失败只 warn（本地行已删，hub 侧残留可由用户在组面板再解一次）。
3. 变更日志快照目录：`removeJournalRoot(id)`。
4. 现有收尾原样保留：文件索引释放、插件配置文件、插件服务实例、`workspaceClosed` 事件（终审修复 D1：处理器里这四步逐步兜底——行已不可逆地删掉，任何一步失败只 warn、不报成删除失败、不跳过其余步骤）。
5. `currentActiveWorkspaceId` 等于被删 id 时置空。
6. 保留的后台服务：结束该空间 `process_keep` 保留的全部进程（U5）——放在事务之后，删除失败时不动它们；结束不掉的 warn 留痕。

hub 解绑放在事务**之后**：让删除主流程永不被网络状态牵连；代价是离线时 hub 侧留一条登记。

### 5.3 事务内的删除顺序（硬约束，错一步又是外键报错）

全部用子查询按键取数，不把 id 列表展开成参数：

```
 1  DELETE memories_fts        WHERE rowid IN (memories WHERE workspace_id = ?)
 2  DELETE memories            WHERE workspace_id = ?                    -- 含会话级
 3  DELETE message_compact_events WHERE message_id IN (messages WHERE session_id IN (sessions WHERE workspace_id = ?) OR workspace_id = ?)
 4  DELETE messages            WHERE session_id IN (…) OR workspace_id = ?   -- message_events 随之级联
 5  DELETE session_file_reads  WHERE session_id IN (…)
 6  DELETE task_dependencies   WHERE task_id IN (tasks WHERE workspace_id = ?) OR depends_on_task_id IN (…)
 7  DELETE journal_entries / tool_calls / task_scan_baseline / task_scan_baseline_path WHERE workspace_id = ?
 8  DELETE sessions            WHERE workspace_id = ?                    -- 会话级数据随之级联
 9  DELETE session_groups      WHERE workspace_id = ?                    -- 晚于 8
10  DELETE workspaces          WHERE id = ?                               -- 任务 / 团队 / 成员 / 分配 / 设置 / 插件启停随之级联
11  DELETE task_groups         WHERE workspace_id = ?                    -- 晚于 10
12  DELETE git_policies / hub_group_bindings WHERE workspace_id = ?
```

`purgeSessionRows(sessionIds)` 是其中的会话族，**必须先于删会话行**执行（删会话行会让级联先带走记忆主表行，索引就清不掉了）：会话级记忆索引行 → 记忆主表行 → 压缩事件 → 消息 → 文件读记录。

实施期修订（附录 C10，2026-12-20）：第 1 步不是对索引表的普通 `DELETE`——external content 表上它按主表**原文**重新分词，删不掉 jieba 写进索引的中文词项。实现是记忆仓库的 `deleteMemoriesByWorkspace`：按谓词读出各行的正文与标签，逐行发 FTS5 `'delete'` 命令并显式给出分词值，再删主表行。顺序理由随之改准：命令要的分词值从主表行读出来，所以第 1–2 步仍必须早于第 8 步（级联会带走主表行）。

### 5.4 解散会话

`session:delete`：`assertSessionDeletable`（不变）→ `getRouterService()?.stopAll(sessionId)` 停该会话的活跃流与在途链 → `markSessionsDeleted([sessionId])` → `flushEventBuffer()` → 一个事务：两个挂起清理 + `purgeSessionRows([id])` + 删会话行 + 清会话授权 → 提交后 `dropPendingEventsForMessages(该会话消息 id)` → `sessionEnded` 事件（不变）。

### 5.5 历史孤儿清扫

`sweepOrphanRows()`：一个事务，逐条执行并累计删除行数，全部 > 0 才记一条 info；任何异常 warn、不阻塞启动。谓词只认归属键：

| 表 | 孤儿判据 |
|---|---|
| `message_compact_events` | 消息不存在 |
| `messages` | 会话不存在（事件随级联） |
| `session_file_reads` | 会话不存在 |
| `task_dependencies` | 任一端任务不存在 |
| `journal_entries` / `tool_calls` / `task_groups` / `git_policies` / `hub_group_bindings` / `task_scan_baseline` / `task_scan_baseline_path` | 工作空间不存在 |
| `task_scan_baseline` / `task_scan_baseline_path` | 任务不存在（空间仍在） |

记忆索引单独处理，因为缺主表行的索引项用行查询看不见：拿索引影子表 `memories_fts_docsize` 的 rowid 集合对照 `memories` 的 rowid 集合，任一方向有差 → `INSERT INTO memories_fts (memories_fts) VALUES ('rebuild')`（按主表重建整份索引，表小、毫秒级）。影子表是 FTS5 的实现细节：查不到这张表就跳过并 warn。**本段已被附录 C10 取代**：重建不再看对照有没有差——每次启动无条件做；机制是应用层的 `rebuildMemoryIndex`，不是 FTS5 的 `'rebuild'` 命令（后者按原文重新分词，中文检索会全部落空）。影子表对照只用于日志。成本口径随之变了：上面「表小、毫秒级」是 FTS5 `'rebuild'` 的说法；应用层重建要逐行 jieba 分词、逐行 `prepare`——实现者实测（2026-12-20，隔离的临时库，证据 `final-fix-evidence/rebuild-cost/`）：186 条中文记忆热态 8–10ms、首次含 jieba 词典冷加载约 73–75ms，2000 条热态约 100ms、首次约 168ms（每条约 50µs——逐行 jieba 分词 + 逐行 `prepare`）。

归属标注列（`journal_entries` / `tool_calls` 的 `task_id` / `session_id` 等）不进清扫——工作空间还在，账就还在。

负责人库首扫预期：355 条消息、约 16 万条事件、637 条文件读记录、209 条工具调用、24 条变更日志、1 个任务分组；记忆索引无漂移（可靠口径实测：索引项 186 = 主表 186）。

实施期修订（Task 10，2026-12-20；④ 为终审修复补记）——以实现为准的四处细化：① 表与谓词由 `OWNED_ROWS` 推导（附录 C4），所以清单里的 13 张表全部参与清扫（含本表没列的 `memories` / `session_groups`——它们带无级联外键，只有外键没开时写下的历史行才可能是孤儿），`messages` 的谓词是「会话不存在，**或** `workspace_id` 非空且工作空间不存在」（后一种组合在外键开着时不可达，写进去是因为清单就是这么登记的两把所属键）；② 执行顺序与上表相反——先删孤儿消息、再清「消息不存在」的压缩事件，否则刚删掉的孤儿消息的压缩事件要等下一次启动才清；③ 记忆索引的重建自己带一层 `SAVEPOINT` + `try/catch`：失败只 warn、`ftsRebuilt = false`、不抛，其余表的清扫照常（重建的机制见附录 C10；「无条件重建」的意图不变）。④（终审修复 D3）清扫的 `setImmediate` 注册在压缩快照后台回填**之前**，回填自己的第一片也让出一次 immediate——同一轮里先注册的先跑，孤儿消息先被清掉，回填不再给它们白写快照（验收实录：清扫报表里压缩事件比夹具多一条）。

### 5.6 归属审计锁

新增 `electron/tests/storage/workspace-teardown-audit.test.ts`，在跑完迁移的真实 schema 上用 `PRAGMA table_info` / `foreign_key_list` 判定：

- 归属键列 = 名为 `workspace_id` / `session_id` / `task_id` / `message_id` / `depends_on_task_id` 的列。
- 一张表**级联可达** = 它的每个归属键列都有 `ON DELETE CASCADE` 外键，且父表本身级联可达、在清单里、或是 `workspaces` / `sessions` / `tasks`。
- 没有归属键列的表（全局表）不问。
- 其余的表必须登记在 `OWNED_ROWS`，且它的每个无级联归属键列都要被显式认领，三选一：
  - **所属键** `ownerColumns`——拆除与清扫都按它给谓词；
  - **归属标注** `attribution`——只是「这条账属于谁」的标记，随行存亡、不单独清扫，必须写理由；
  - **附加孤儿判据** `extraOrphan`——行归别人，但这一列指向的东西没了它也就没意义（`task_scan_baseline*.task_id`）。
- `memories_fts` 这类没有归属键列的派生索引登记在 `DERIVED_INDEXES`（带主表名），测试断言它们在 schema 里存在、主表在清单里。
- 反向：清单里登记的表与列在 schema 里必须仍然存在且仍然无级联——加了级联之后没移除清单也红（防清单过期）。

行为锁另有一条「满载夹具」：给每个归属表都种上属于某个工作空间的行 → 拆除 → 扫描全库每个归属键列，命中该空间任何 id 的行数必须为 0。顺序错了这条先红。

### 5.7 确认文案与渲染层收尾

删除工作空间的确认文案改为：

> 将从 Momo Studio 移除工作空间「{名称}」及其全部会话、任务、记忆，不可恢复；磁盘上的目录与文件保留。请输入工作空间名称以确认。

`WorkspaceTabs.tsx` 头注释同步改准（现注释称「后端会删除目录及 git 历史」，与实际不符）。现有测试断言 `/不可恢复/`，继续成立，另加「目录与文件保留」的断言。

解散会话的确认文案（`RoomList.tsx` 两处）如实——否则确认框低估了操作的破坏性：

- 单条：`确定解散会话「{标题}」？` / `它的全部消息将被删除，不可恢复。`
- 批量：`确定解散 {N} 个会话？` / `它们的全部消息将被删除，不可恢复。`

现有断言 `/确定解散会话「会话A」/` 继续成立，另加「全部消息将被删除」的断言。

`workspace.store.remove` 成功后清三把按空间分的本地键：`momo.sessionLauncher.prefs.v1.<id>`、`fileTree.expanded.<id>`、`momo.sessionGroups.collapsed.<id>`（第三把是 Task 11 评审补列的，见附录 C9），其余流程（清关闭标记、`load()` 回落到其它空间）不变。

### 5.8 失败语义

| 段 | 失败时 |
|---|---|
| ① 运行时停不住 | **中止**：不删，抛人话错误；不打墓碑、不进后收尾，库里一行未动。此前已经停住的成员保持停止态（实施期修订 C8：多成员顺序停止时，后面的成员停不住而中止，前面的已经停了——用户可以重新启动它，比让一个停不住的智能体继续在被删的空间里跑更安全） |
| ① 其余步骤（停流 / MCP / 浏览器 / 挂起清理 / 排空） | warn 留痕，继续 |
| ② 再删 | 整体回滚，工作空间原样保留，抛中文错误；不丢弃缓冲事件，不进入 ③ |
| ③ 后收尾 | 各自 warn，不回滚、不阻塞 |

② 失败后墓碑已打（① 第 5 步）——该空间的会话在本次进程内不再接收流事件，直到重启。可接受：走到②失败说明数据库本身出了问题。

## 6. 测试（先红后绿）

| 锁 | 位置 | 断言 |
|---|---|---|
| 外键报错回归 | `tests/workspace/crud.test.ts` | 有分组 / 有工作空间级记忆 / 目录已缺失 三种工作空间都能删，删后无残留 |
| 满载夹具 | `tests/storage/workspace-teardown.test.ts` | 全库零残留、`foreign_key_check` 为空、其它工作空间与全局记忆不受影响；记忆检索**按词**断言仍命中、被删空间的词不再命中 |
| 事务原子性 | 同上 | 中途注入失败 → 连已执行的索引删除一起回滚 |
| 审计锁 | `tests/storage/workspace-teardown-audit.test.ts` | §5.6；正反两个方向各一条 |
| 缓冲不堵（迟到事件） | `tests/agent/stream-relay*.test.ts` | 打墓碑之后到达的 `end` / `text` chunk 被丢弃，不插消息行、不进缓冲；随后别的会话的事件照常落盘 |
| 缓冲自愈 | `tests/storage/messages/event-buffer.test.ts` | pending 里混入已删消息的事件 → 落盘时被剪掉，其余落盘；非外键失败仍保留 pending |
| 三段编排 | `tests/workspace/delete-workspace.test.ts` | 停的各入口都被调到且顺序在删之前；逐会话停流每会话一次、排在挂起清理与打墓碑之前、回调抛错不阻塞（终审修复 D2）；运行时停不住 → 不删、不进收尾、不打墓碑；MCP / 浏览器失败不阻塞；删除失败时不进收尾、不删钥匙串、不丢缓冲事件、不动保留的服务；钥匙串只删有覆盖的成员；快照目录被删；保留的服务在事务提交之后才被结束 |
| 记忆索引的删除与重建 | `tests/storage/memories/repo.test.ts`、`tests/storage/memories/fts-write-discipline.test.ts` | 单条删 / 改、成批删之后中文旧词不再命中（含行号被新记忆复用的形态）；两种漂移形态（没进索引 / 值对不上）不阻塞删除；整份重建后中文仍按词命中、孤儿索引项清掉、rowid 与建表语句不变；源码读取型锁：扫描面内禁 FTS5 `'rebuild'` 与裸 `DELETE FROM memories_fts`（附录 C10） |
| 处理器保留步骤 | `tests/workspace/switch-notify.test.ts` | 删行提交之后的文件索引释放 / 插件服务停止 / `workspaceClosed` 任一步失败都不报成删除失败、其余步骤照走、各留一条 warn（终审修复 D1） |
| 保留服务 | `tests/sandbox/process-registry.test.ts` | 起两个空间各一个保留进程 → 只结束被删空间的那个，另一个还活着；没有保留服务时 no-op |
| 解散会话 | `tests/im/session-ops*.test.ts` | 先停流、先打墓碑再删；消息 / 事件 / 文件读记录 / 压缩事件清空；会话级记忆的索引按词不再命中；守卫不变 |
| 清扫 | `tests/storage/workspace-teardown.test.ts` | 每类孤儿各种一行 → 清零；再跑一遍全为 0；合法行一行不动；索引漂移 → 按应用层分词重建后旧词不再命中；**中文记忆检索在清扫后仍按词命中**（附录 C10）；清扫先于压缩快照回填（报表里压缩事件为 0）；重建入口按索引登记 |
| 渲染层 | `WorkspaceTabs.test.tsx`、`workspace.store.test.ts`、`RoomList.test.tsx` | 新文案（两个确认框）；`remove` 成功后三把偏好键被清、失败时不清（第三把见附录 C9） |

记忆相关的回归锁里，**机制面**自附录 C10 起带**中文词**按词断言——索引里存的是 jieba 分词后的词，按原文重分词的缺陷只有中文词看得见（ASCII 词上 unicode61 与 jieba 的切分一致）。实际覆盖的层：记忆仓库的删除与重建（`tests/storage/memories/repo.test.ts`「记忆索引的删除与重建」一节，另加源码读取型锁 `fts-write-discipline.test.ts`）、清扫（`sweepOrphanRows：中文记忆检索在清扫后仍按词命中…` 与 `sweepOrphanRows：漂移修复——…`）、拆除的满载夹具与 `purgeSessionRows`、解散会话的接线层（`deleteSessionOp 真删数据`——中文词断言是定点复审后的第 2 轮补上的）。**仍是纯 ASCII 词的**：两把事务原子性锁（`teardownWorkspaceRows：中途失败整体回滚`、`deleteSessionOp 删行是单事务：中途失败整体回滚`——断言的是回滚后索引与主表一起回来，英文词上这一点同样成立）与 `tests/workspace/crud.test.ts`、`tests/memory/*`、迁移 027 里的按词断言（定点复审 M71，暂缓）。

## 7. 验收（隔离实例 + mock 模型，`momo-acceptance`）

1. 删除有分组与记忆的工作空间：成功；sqlite 直查零残留；重启后仍无。
2. 目录已手动删除的工作空间：成功。
3. 删除时该空间智能体正在长回合里：回合被停、删除成功；随后别的会话发消息，事件照常落库（缓冲没堵）。
4. 解散一个有消息的会话：库里查不到它的消息与事件。
5. 带历史孤儿的库启动：`main.log` 有清扫条数；其间没有新的删除 / 解散，再次启动条数为零。
6. 两个确认弹窗显示新文案。
7. hub 绑定的工作空间删除后组面板状态（需 hub，可能 n/a）。
8. agent 用 `process_keep` 保留了一个服务（隔离实例 + mock 模型）的工作空间：删除后端口释放、进程不在（macOS 实测）；Windows 路径待负责人真机复验。
9. （实施期补记，Task 12）删除时该空间有一个**真实的 stdio MCP 子进程**在连接池里（在设置里注册一个本地 stdio MCP、在会话里触发一次工具调用让它启动）：删除后子进程不在（`ps` 按 pid 核对）、随后别的空间照常起 MCP。自动化测试里 `stopAllMcpForWorkspace` 只有替身，这一条只有真机能证。
10. （终审修复，附录 C10）重启后中文记忆检索仍按词命中；删除工作空间后它的中文旧词不再命中。**已执行**（2026-12-20，隔离实例 + mock 模型，R1–R6 全过；查出的回归 D1 由第 3 轮修掉，之后的定点复验 RC1–RC4 全过；报告 `.omo/qa-reports/2026-12-20-workspace-delete-teardown-regression/report.md` 与 `…-regression-recheck/report.md`，gitignored）。

门禁：`typecheck` / `lint` / 两个 workspace 全量测试；真机验收后回填消费面矩阵 W5。

## 8. 已知限制

- **迟到的直写**：不经流中继的写入（链落定后的回执行、跨节点介入的里程碑行等）可能在解散 / 删除之后落成孤儿行——它们不会堵缓冲（消息行与事件行一起落），由下次启动清扫兜底。
- **解散后悬空的任务→会话链接**：`tasks.execution_session_id` / `source_session_id` / `target_session_id`、`task_runs.execution_session_id` 指向已解散的会话时保留原值、不置空——这是既有行为（会话行此前同样会被删），消费方本就要处理会话不存在；审计锁的归属键名不扩到这些列（它们是任务行上的归属标注，任务归工作空间）。
- **解散会话 / 删除工作空间留下的停止标记**（实施期补记，Task 9；删除工作空间一半是终审修复 D2 的补记）：解散前停流会给 `RouterService` 的内存态 `stoppedSessions` 打一个标记，会话删后不再清理；删除工作空间时逐会话的 `RouterService.stopAll` 同样给被删空间的每个会话留一个——每停一个会话留一个字符串，条数有界、会话 id 不复用、无功能影响，`RouterService.stop()` 时整体清空。
- **窄窗口的事件**：打墓碑之前已在途的事件由删除后的丢弃与缓冲自愈兜住。
- **在跑成员只读一次**（实施期补记，Task 8 评审）：① 开头读一次在跑成员清单，其后有 `await`（停运行时、停 MCP）；这段窗口里若该空间有运行时被拉起（定时任务、hub 委派、在途消息），它不在清单里、不会被停，工作空间就在它下面被删掉。彻底修法是在拉起路径加「正在删除」闩，另行立项。单成员的常见形态不受影响（清单里那一个先停）。
- **hub 侧残留**：离线时解绑 RPC 失败，hub 仍认为该组绑着这个空间名；委派任务在 hub 侧的记录不处理。
- **并发的重复删除请求**（实施期补记，Task 8 评审）：两个 `workspace:delete` 同时到达时，第二个请求在读到的工作空间行还在时会各跑一遍 ①（重复的停止调用）并再发一次 `workspaceClosed`；数据库侧无害（第二次删除是空操作）。处理器对**不存在**的工作空间在入口幂等返回（Review Focus 1）；彻底消除并发形态需要在拉起路径加闩，与上一条同属另行立项。
- **止损回执的落行时机**：若回执投递有定时器延后，可能在事务之后落行成为孤儿（由清扫兜底）——计划阶段核实 `deliverReceipt` 的同步性，能同步等就同步等。
- **镜像登记表**：按名累积，删空间不清；同名新空间会看到旧的「已镜像」登记。
- **浏览器分区目录**：只清分区内的数据，`Partitions/browser-<wsId>` 目录本身留在磁盘（Electron 不保证能安全移除分区目录）。
- **历史孤儿密钥**：不可枚举，不清。
- **历史保留服务**：启动清扫不追溯「空间已删」的保留服务（登记表是进程内存态，重启后本就为空；macOS / Linux 上重启前留下的这类进程要负责人自己结束）。
- **Windows 的保留服务结束路径**：本次只能在 macOS 上实测，Windows 交负责人真机复验（验收 8）。
- **保留服务的身份不核对**（继承自 `process_kill` 的暴露面）：POSIX 按 pgid 杀保留组、不核对 pgid 是否已被复用——保留服务自行退出后 pgid 被新进程复用时，结束操作可能误杀；Windows 路径在拍快照之后才落到该工作空间的保留项不参与本次结束、留在保留表里等该流回收。与既有的 `process_kill` 同一契约，本次不改。
- **库文件不缩小**：清掉的 16 万条事件只是让空间可复用。
- **启动清扫是同步 SQL**（实施期补记，Task 10）：`setImmediate` 只是把清扫推迟到启动之后，跑起来时仍占主进程；谓词从清单推导，`messages.workspace_id` 上没有索引（不加迁移），所以 `messages` 是全表扫描——实现者实测 2 万行约 22ms、6 万行大消息约 2 秒；负责人库量级（约 1 千条消息）是毫秒级。巨型库每次启动多付这一下；要快就加 `messages(workspace_id)` 索引或分片，另行立项。验收 5 在隔离实例上量一次实际耗时。
- **其余「deferred + 先读 + 后写」的事务没有改**（定点回归验收 D1 之后的读码清点，2026-12-20）：全仓 `src/main` 的 39 处事务里，除第 3 轮改掉的五处，另有先读后写的——读与首条写之间**有可观耗时**的 `insertTaskWithRelations`（`nextTaskId` → 读全部依赖边 → 环检测 → 写；边多时毫秒级）与 `archiveGroup`（`listTasks` → 写）；只有几次读、窗口微秒级的 `removePluginAgents` / `createTeam` / `setLeader` / `updateEmptySessionTarget` / `setSessionModelOverride` / `startTask`；以及 `sweepOrphanRows`（`sweepOrder()` 把 `memories` 排在最前，首条语句是读——但它只在启动的 `setImmediate` 里跑、早于 runtime 初始化，此刻没有别的进程写库）。它们跨进程并发时理论上仍可能撞上 `SQLITE_BUSY_SNAPSHOT`（报 `database is locked`），窗口比 D1 小两三个数量级，按「范围只限拆除与解散」没有改，另行立项。其余事务首条语句就是写（含 0 行命中的 `DELETE`——它照样拿写锁），没有这个窗口。
- **记忆索引的三条降级路径**（实施期补记，整分支评审修复 C10；第 ③ 条是定点复审后的第 2 轮）：① 启动清扫的索引重建依赖 jieba 分词——重建失败（jieba 不可用、某行 tags 不是合法 JSON 等）只 warn、`ftsRebuilt = false`，清扫事务回滚到重建之前、已删的孤儿行照常提交；此时的索引残留或中文检索落空要等下一次启动成功重建才恢复，期间不阻塞启动、也没有界面提示（只有一条 warn 日志）。② FTS5 `'delete'` 命令遇到「索引里的值与主表对不上」的漂移（按原文重建过的旧索引）只 warn、不阻塞删除——拿不掉的旧词项留在索引里，由下一次启动的无条件重建清掉；「索引里没有这一行」的漂移静默跳过、不留 warn。注意「对不上」**不一定报错**（第 2 轮实测）：库里还有别的记忆时命令不抛、不留 warn，原文词项静默留下，影子表对照与 `integrity-check` 都看不见（附录 C10 第 2 轮补记）——所以不以「有没有 warn」当残留的判据。③ 分词器不可用（`tokenizeForIndex` 抛错——`main/index.ts` 的启动冒烟明文设计成「jieba 失败、应用继续降级运行」）：删除路径不硬依赖 jieba——`deleteIndexRow` 算不出分词值时按漂移处理，跳过这一行的索引删除、主表行照常删、留一条 warn（成批删同一次调用合并成一条，不逐行刷屏），解散会话、删除工作空间与清扫里的记忆删除照常完成；留下的索引项由下一次成功启动的无条件重建清掉。跳过后留下的是**分词后的词项**（与 ② 留下的原文整串不同——按词检索看得到）：只有分词器瞬时失败、同进程内恢复、且这一行的行号又被新记忆复用时，旧词才会命中新记忆，直到下次启动重建；分词器持续不可用的模式下写新记忆同样会抛，行号不会被复用。此前修复后的代码在这种模式下会让 `deleteMemory` 与成批删都抛——带记忆的会话 / 工作空间删不掉（后者发生在已经停完成员之后）、清扫遇到悬空空间的记忆整笔回滚，是本分支自己引入的回归（定点复审 Minor 1）。更新记忆在分词器不可用时仍整体失败并回滚——写新索引项本来就要分词，是既有行为。
- **`BEGIN IMMEDIATE` 的代价**（定点回归验收 D1 的修复，附录 C10 第 3 轮补记）：记忆仓库的 insert / update / delete 与拆除、解散这五个写事务在开头就等别的写者，上限是连接的忙等超时（默认 5 秒）——主进程里的「删除工作空间 / 解散会话」因此可能多等别的空间的 runtime 落盘的时间；runtime 子进程里新孵进程的第一次记忆写入会拿着写锁做完 jieba 词典冷加载（约 70ms，每进程一次）。其余「先读后写」的 deferred 事务（`src/main` 另有 8 处：毫秒级窗口 2 处、微秒级 6 处）是 main 既有的，本分支不改；启动清扫的事务首条是读，但只在启动时跑、早于 runtime 初始化，也没改。

## 9. 留给实现 / 计划核实

- `deliverReceipt` 在停止联动里是否同步落行（见 §8）。
- `stopAll(sessionId)` 之后 runner 侧是否还有落库动作。
- 既有测试里是否有断言「解散会话后消息仍在」的用例——有则按新语义改并说明。
- `memories_fts_docsize` 在打包运行时下可读（FTS5 影子表）。
- `BrowserManager.onWorkspaceDeleted` 在「被删的是活跃空间」时是否需要推一次空状态（现有 `onWorkspaceDeactivated` 不推，等新空间激活时推）。

## 附录 A：负责人裁定（2026-12-19）

- **U1** 在隔离 worktree 里做。
- **U2** 范围：外键报错 + 删工作空间时清孤儿行 + 弹窗文案对齐实际，外加四层全纳入——进程内状态、库外残留、历史孤儿清扫、解散会话也真删。
- **U3** 弹窗文案改成与实际一致，**不**实现删目录。
- **U4** 做法选甲（三段编排 + 单一拆除模块 + 审计锁）。
- **U5** 删除工作空间时，一并结束 agent 在该空间里用 `process_keep` 保留的后台服务（磁盘上的目录与文件照旧保留）。

## 附录 B：审稿后修订（实现者视角审稿，2026-12-19）

- **R1 迟到事件的常驻防护**（审稿①）。原稿只靠「删前排空、删后丢弃」——`stopAll` 不等流的 `end`，迟到的 `end` 仍会带着已删消息的事件进缓冲并把全应用的落盘堵死。改为两层常驻防护：流中继入口的会话墓碑（丢弃）+ 缓冲区落盘遇外键失败时剪掉已删消息的事件（自愈）。一次性的排空与丢弃降为整理步骤，且**只在事务提交成功之后**丢弃（原稿在②失败时也丢弃，会丢活事件）。
- **R2 停不住就不删**（审稿①）。运行时停止失败由「warn 后照删」改为中止删除。
- **R3 清单按表登记、按列认领**（审稿②）。原稿的清单按列登记、谓词却按表给，对不上；`memories_fts` 没有归属键列也登记不进去。改为 §5.6 的三选一认领 + 派生索引单列。`journal_entries` / `tool_calls` 上的 `task_id` / `session_id` 裁定为归属标注：单删任务、解散会话之后这两份账保留。张数更正为 **13 张表 + 1 个索引**（原稿写 14）。
- **R4 记忆索引的顺序与清扫**（审稿③；**已被 C10 取代**——「有漂移才 rebuild」与 FTS5 `'rebuild'` 这个机制都不再成立）。实测主表行已不在时索引里的词删不掉、`integrity-check` 也查不出；§5.4 原顺序会让级联先带走记忆主表行——已改为 `purgeSessionRows` 先于删会话行；清扫的索引部分改为「影子表对照 → 有漂移才 `rebuild`」；测试一律按词断言。原稿报给负责人的「FTS 孤儿 0」出自一个看不见这类孤儿的查询，已用可靠口径复测，结论不变。
- **R5 库外残留补两类**（审稿④）。变更日志快照目录随删清理（已删空间留下目录一事在负责人库上实测）。保留的后台服务交负责人裁定，定为**一并结束**（U5）：放在后收尾段、事务提交之后，删除失败时不动。
- **R6 解散后的迟到直写**（审稿⑤）。接受为孤儿、由清扫兜底，不扩展到 `insertMessage`；验收 5 的措辞相应改准。

## 附录 C：写实施计划时的细化（2026-12-19，不改已确认的行为）

- **C1 墓碑的归属解析**。`StreamChunk` 里只有 `start` 带会话 id，其余 chunk 只带流 id。（就地订正，2026-12-20：自带会话 id 的是 `start` 与 `todo_update` 两个，入口判定只认 `start` 的——订正见附录 C10 与提交 `0f5191d1`。）中继因此同时维护「流 id → 会话 id」的归属映射，与既有的「流 id → 消息 id」缓存同处写入、同处清除；入口判定：`start` 取 `chunk.sessionId`，其余取归属映射。归属未知（未经 `start`）时不拦——那条路径走既有的数据库回落，查不到消息行本就不写。（实施期补全，Task 4：写入点共三处——`start` 的续流与新行两个分支、`resolveMessageId` 的数据库回落回填；另外墓碑之后迟到的 `start` 被丢弃时也先登记该流的归属，让它后续的 chunk 同样走墓碑丢弃。）
- **C2 停流回调经装配注入**。`session:delete` 里的 `getRouterService()?.stopAll(sessionId)` 不在 `im/` 里直接取，而是 `registerSessionIpcHandlers(opts.stopSessionStreams)` 由 `ipc/index.ts` 注入——`im/` 不依赖 `agent/router-bootstrap`，不新增值导入环。
- **C3 §9 的核实结果**。`deliverReceipt` 里的回执行落库（`persistChainReceipt`）是同步的：删除工作空间走的 `stopAgentRuntime` 路径上，止损回执行先于删除事务落定、随事务一并删掉；解散会话走的 `stopAll` 路径上，子 agent 流结束后才产生的回执行可能晚于删除——属 §8 第一条的迟到直写。
- **C4 清扫谓词的来源**。启动清扫不另写一份清单：`OWNED_ROWS` 的 `ownerColumns` 推导「归属不存在」的谓词，`extraOrphan` 推导附加判据；新增表只改清单一处，拆除与清扫同时生效。
- **C5（实施期修订，Task 2）归属标注两例**。`messages.task_id` 登记为归属标注——它是无级联的归属键列，行本身归会话 / 工作空间；任务删除时由触发器 `messages_task_id_null_on_delete` 置空。`memories.session_id` 也登记为归属标注（它带级联外键）——登记是为了写明「索引必须先于删会话行清掉」；审计锁的反向规则「登记的列必须仍然无级联」只适用于所属键与附加判据，归属标注列只查是否仍存在。
- **C6（实施期修订，Task 2）授权清理并入拆除事务**。§5.1 写的「`deleteWorkspace`：清会话授权（不变）→ `teardownWorkspaceRows` → 清工作空间授权（不变）」改为：两步授权清理都在 `teardownWorkspaceRows` 的同一个事务里（先清该空间各会话的授权 → 十二步 → 清工作空间授权），`deleteWorkspace` 只负责调用与记日志。理由：原写法在事务失败时授权已清、不回滚，与 §5.8「整体回滚、工作空间原样保留」不符。拆除模块的依赖相应多一个 `sandbox/write-grant`（它只依赖 `storage/db`）。
- **C7（实施期修订，Task 3）审计锁的三处口径**。① 反向规则「登记的列必须仍然无级联」只适用于所属键与附加判据，归属标注列只查是否仍存在（见 C5）；反向检查看得见任何列名上的级联外键。② 按本节字面执行：无归属键列的表不被当作「已结算的父表」，「有归属键列 ∧ 不可达 ∧ 未登记」本身就是违规。③ 归属键名不扩到 `tasks.execution_session_id` / `source_session_id` / `target_session_id`、`task_runs.execution_session_id`——它们是任务行上的归属标注，解散后悬空是既有行为（§8）。
- **C8（实施期修订，Task 8）装配位置与中止语义**。① 浏览器回调由 `main/index.ts` 的启动序列注入（`browserBoot` 是那里的局部常量），hub 解绑回调由 `ipc/index.ts` 注入——§5.1 的表格行与依赖方向段已按此改准。② 运行时停不住而中止时，此前已停住的成员保持停止态（§5.8 已按此改准）。③ 整理步骤（排空缓冲、列消息 id、丢弃残留）各自包 `try/catch`，失败只 warn——它们不是正确性前提（设计 R1）。④ 处理器把「当前活动空间 id 置空」放在保留的四步**之前**（§5.2 ③ 列在第 5 项）——可观察行为等价：该 id 的消费方只有几个 IPC 处理器，四步都够不着。⑤ 处理器对不存在的工作空间在入口幂等返回（Review Focus 1 在请求级成立）：不调停止入口、不发 `workspaceClosed`。
- **C9（评审修订，Task 11）第三把按空间分的本地键**。删除工作空间成功后清第三把按空间分的本地键 `momo.sessionGroups.collapsed.<workspaceId>`（Task 11 评审发现设计 §5.7 漏列；键的单点是 `renderer/src/lib/session-group-prefs.ts`）。
- **C10（终审修复，2026-12-20）记忆索引的删除与重建**。R-1 的机制作废——`memories_fts` 是 FTS5 external content 表（`content='memories'`，`tokenize='unicode61'`），应用写进索引的是 jieba 分词后的空格串、主表存原文；FTS5 的 `'rebuild'` 与 external content 的普通 `DELETE` 都按原文用 unicode61 重新分词，对中文分别是『检索全空』与『词项残留』。① 启动清扫里无条件的 FTS5 `'rebuild'`（R-1）会让中文记忆检索每次启动后全部落空（整分支评审 Critical C1；英文不受影响，所以此前的验证与全部锁——都用英文词——没看出来）。② 「先删索引行」用的普通 `DELETE` 删不掉 jieba 词项——主表行没了旧词仍命中，行号被新记忆复用后旧词命中新记忆（Important I1；单条 `deleteMemory` / `updateMemory` 在 main 上本来就有）。改为 **FTS5 `'delete'` 命令 + 应用层重建**：索引行只经记忆仓库的 `'delete'` 命令删除、显式给出写入时的分词值（单条删 / 改与成批删共用一个私有助手，写入形状只有一份）；`'delete'` 命令对「索引里没有这一行」「值与索引对不上」两种漂移抛 `SQLITE_CORRUPT_VTAB`（迁移后的真实库上实测）——索引是派生物，漂移不该挡住删除：前者核对后直接返回，后者 warn 一条、留给启动清扫的重建清掉。整份重建是 `storage/memories/repo.ts` 的 `rebuildMemoryIndex`（读 `sqlite_master` 保存的建表语句 → `DROP` → 原样重建 → 逐行按分词写回，rowid 保持），拆除模块按索引登记重建入口（`INDEX_REBUILDERS`，源码读取型锁）；**每次启动无条件重建的意图不变**，`SAVEPOINT` + 失败只 warn 的降级不变。同波收下三处代码修复：**D1** 处理器在删行提交之后保留的四步逐步兜底（此前文件索引释放若抛错，处理器以「行已删」reject、后两步被跳过）；**D2** 删除工作空间也逐会话停流（可选依赖 `stopSessionStreams`，与解散会话同一个经 `ipc/index.ts` 注入的回调，每会话各自 `try/catch`，排在打墓碑之前）；**D3** 清扫的 `setImmediate` 注册在压缩快照后台回填之前、回填自己的第一片也让出一次 immediate（async 函数体在第一个 await 之前是同步的——不让出的话首片仍抢在清扫之前，给孤儿消息白写快照）。记忆相关的回归锁一律改用中文词按词断言，另有源码读取型锁 `tests/storage/memories/fts-write-discipline.test.ts`（扫描面内禁 `'rebuild'` 命令与裸 `DELETE FROM memories_fts`，索引写入只认记忆仓库的两种形态）。**第 2 轮补记（定点复审之后，2026-12-20）**：① `deleteIndexRow` 对「分词器不可用」按漂移处理（§8 第三条降级路径）；锁在 `tests/storage/memories/repo.test.ts`「分词器不可用」三条（先红后绿；去掉守卫时 `deleteMemory` 与成批删两条红）。② 「值与索引对不上」被接住之后、下一次启动重建之前，残留只在漂移过的那个行号上：无关的写入与检索不抛、结果正确；该行号被新记忆复用后，同一行号上的更新 / 删除也不抛、旧词拿得掉、新词命中（每次可能多一条 warn）；残留只是「原文整串」一个词项，应用的按词检索（jieba 分词后的按词 MATCH）碰不到；FTS5 的 `integrity-check` 对这种残留实测报「通过」——它查不出，与「任何检测都查不出」一致。同一种漂移在库里还有别的记忆时，FTS5 的 `'delete'` 命令**不抛** `SQLITE_CORRUPT_VTAB`：docsize 行被删掉、原文词项照样留下、也不留 warn——所以「接没接住」不是残留有没有的判据，兜底的始终是每次启动的无条件重建（`repo.test.ts`「漂移被接住之后…」「同一种漂移在库里还有别的记忆时…」两条）。**第 3 轮补记（定点回归验收 D1，P2 回归，合入前修，2026-12-20）**：**现象**——runtime 子进程里 `memory_forget` 作为**回合内第一个记忆工具调用**时必现 `工具执行失败: database is locked`（3 / 3：中文记忆 2 次、英文记忆 1 次），75–93ms 即返回（不是 5 秒忙等超时）；同一回合先 `memory_search` 再 `memory_forget` 则 1ms 成功；设置界面删除正常（验收报告 `.omo/qa-reports/2026-12-20-workspace-delete-teardown-regression/report.md` §4）。**机制**（复现锁实测坐实：错误码 `SQLITE_BUSY_SNAPSHOT`）——`deleteMemory` / `updateMemory` 的事务是 deferred：第一条语句是读（索引条目核对 `hasIndexEntry`），SQLite 由此定下读快照；随后 `tokenizeForIndex(content)` 在新孵的 runtime 进程里是 jieba 词典冷加载（约 70ms），第一条写语句（FTS5 `'delete'` 命令）才发出；主进程按 50ms 节奏批落盘本回合的流式事件、在这期间提交了 → 读快照过期，升级写锁被 SQLite 立刻拒绝，忙等处理器不介入。先 `memory_search` 再删则 jieba 已热，读与写之间只有微秒级窗口，所以不触发；修复前删除索引行是裸 `DELETE`、读与写之间没有分词，也从没触发。**修法**——写事务一开始就拿写锁：`insertMemory` / `updateMemory` / `deleteMemory` 改 `tx.immediate()`（better-sqlite3 12.11.1 的 `transaction.immediate`；嵌套时自动降成 SAVEPOINT；`insertMemory` 首条本来就是写、没有这个窗口，为口径一致同改）。同类的两个事务同改：`teardownWorkspaceRows`（第一条语句是读会话 id；**没有会话的空间**要到逐行分词之后才发出第一条写语句——有会话时第 0 步 `clearSessionGrants` 的 `DELETE` 无条件执行、会先拿写锁）与 `deleteSessionOp`（`purgeSessionRows` 先读记忆行再逐行分词）——主进程里 jieba 是热的，窗口几十微秒到十几毫秒，别的空间的 runtime 子进程恰在此刻提交，「删除工作空间 / 解散会话」就会报 `database is locked`（前者发生在已经停完成员之后）。`sweepOrphanRows` 没动（见 §8）。**口径：写事务里先读、读与写之间有慢操作（分词 / 大查询等）、后写的，一律 `BEGIN IMMEDIATE`**——把「等别的写者」挪到事务开头，那是普通的锁等待，忙等处理器（连接默认 5 秒）介入；锁一到手，事务里的慢操作不会再被别的进程的提交挤掉。**回归锁**（共用的夹具 `tests/storage/concurrent-writer-fixture.ts`：同一库文件上的第二个**真实**连接，`tokenizeForIndex` 的替身先让它提交一笔无关写入〔kv_store 的一把探针键；短忙等 40ms〕再调原实现）：`tests/storage/memories/repo.test.ts`「写锁在事务一开始就拿」两条（delete / update）、`tests/storage/workspace-teardown.test.ts`、`tests/im/session-ops.test.ts` 各一条——修复前四处全红（`SqliteError: database is locked`，`SQLITE_BUSY_SNAPSHOT`，54–155ms 即返回），修复后第二个连接的写入被写锁挡到事务结束、之后重试成功（没有被吞）。
