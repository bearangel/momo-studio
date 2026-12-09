# 会话消息列表「发送后白屏闪烁」修复设计

- 日期：2026-12-09
- 状态：已实施（用户 2026-12-09 批准方案 A）
- 范围：renderer 单点条件修复 + 回归锁
- 依据：`momo-debug-rules`（先复现后修复）、`momo-test-rules`（回归锁保真）、`momo-ui-preview-rules`（UI bug 修复不走预览门禁，事后截图）

## 1. 症状

生产环境，一个跑过超大任务的会话里，每次发送消息，消息区短暂白屏（或空白），随后整屏内容回来，伴随明显渲染延迟。会话越大越明显。

## 2. 根因

已读码确认的链路（2026-12-09）：

1. `renderer/src/components/im/MentionInput.tsx:1029-1030` —— `handleSend` 在 `sendMessage` 成功后 `await loadSessions()`。
2. `renderer/src/stores/session.store.ts:330` —— `loadSessions` 入口 `set({ loading: true })`，直到 `session:list` IPC 回包才 `loading: false`。
3. `renderer/src/components/im/MessageList.tsx:273-279` —— 只要全局 `loading` 为真就提前 return「加载中…」，整条时间线被卸载。
4. IPC 回包后 `loading=false`，`MessageList` 从头挂载并全量重渲染。`receiveMessage`（`session.store.ts:560-624`）已经维护了新消息与 `lastMessageAt` / 排序，这次重拉实际只为首条消息自动命名（`electron/src/main/im/session-naming.ts:38-47`，改名后无广播）。

`loading` 是「会话列表加载」与「当前会话消息加载」共用的一个全局标志。`RoomList` 已按 `loading && sessions.length === 0` 收窄（`RoomList.tsx:833`），`MessageList` 没有。

本地生产库量级（用于解释放大效应，不作为断言）：最大会话 223 条消息 / 173,479 字符 / 74,259 条流事件；单条消息正文 67,545 字符、42,912 条 `text_delta`、90 次工具调用。整表重建会重新挂载这些消息、回复组与富信息卡。

## 3. 目标与非目标

目标：

- 发送消息（以及任何 `loadSessions` 触发的列表刷新）不再卸载已渲染的消息时间线。
- 当前会话确实没有消息缓存时，仍显示「加载中…」（首载 / 切到未访问会话的语义不变）。
- 用回归锁钉住，旧行为（loading 即卸载）必须红。

非目标：

- 不删除发送后的 `loadSessions()`（方案 B，另议）；不改 `session.store` 的 loading 语义。
- 不处理超大会话本身的渲染成本（虚拟列表 / 分页 / 富信息折叠是独立议题）。
- 不改首条消息自动命名、不改 `receiveMessage` 的列表维护逻辑。

反目标：

- 不能把「首载 / 切到未加载会话」的加载态藏掉。
- 不能为了消闪改数据流或延迟消息显示。
- 不能在 `loading` 期间保留另一会话的旧消息（`messages` 按 activeSessionId 取，天然不会）。

## 4. 方案

用户选定方案 A（2026-12-09）：只改 `MessageList` 的加载态判定。

```diff
- if (loading) {
+ // 全局 loading 同时服务「会话列表刷新」；当前会话已有消息缓存时，
+ // 后台刷新不得拆掉时间线（2026-12-09 发送后白屏）
+ if (loading && messages === undefined) {
    return <EmptyState icon={MessageSquare} title="加载中…" />;
  }
```

行为矩阵：

| 状态 | 改前 | 改后 |
|---|---|---|
| 首次进入未缓存会话，消息在拉取 | 加载中… | 加载中…（不变） |
| 当前会话已有消息，后台 `loadSessions` 刷新中 | 整表卸载 → 白屏 | 时间线保持挂载（修复） |
| 切到已缓存会话（selectSession 同步置回 loading=false） | 无论中间态都不该闪 | 保持挂载 |
| 切到未缓存会话 | 加载中… | 加载中…（不变） |
| 工作空间切换（messagesBySession 清空、activeSessionId 置空） | 未选择会话 / 加载中… | 不变 |
| 已加载但 0 条消息 + 后台刷新 | 加载中… | 暂无消息（语义更准：已确认无消息） |

## 5. 改动清单

- `renderer/src/components/im/MessageList.tsx`：条件一处 + 注释。
- `renderer/src/components/im/MessageList.test.tsx`：新增回归锁两条：
  1. 已有消息 + `loading=true` → 消息仍渲染，`加载中…` 不出现；
  2. 无消息缓存 + `loading=true` → 仍显示 `加载中…`。
- 无主进程、IPC、store、类型改动。无版本号改动。

## 6. 验证

1. 先写回归锁 → 在旧条件上确认红（复现）。
2. 改条件 → 绿；按 `momo-test-rules` 做变异证明：至少两种变异（恢复 `if (loading)`；改成 `loading && 消息数 === 0`）都应让新用例红，每次还原并核对 `git status --porcelain`。
3. 直接相关测试：`MessageList.test.tsx`、`MessageList.autoscroll.test.tsx`、`CycleScenario.test.tsx`；再跑 renderer 全量、`typecheck`、`lint`。
4. 真机验收（`momo-acceptance`）：隔离实例 + 生产库拷贝（不碰用户真实库），打开最大会话，用 CDP 触发 `loadSessions()` 的 loading 窗口，断言消息区 DOM 不卸载、滚动位置保留；能配置模型时再补一次真实发送。留存发送 / 刷新前后的截图。UI bug 修复不走静态预览门禁（`momo-ui-preview-rules`），修后截图为准。
5. 构建新鲜度核对（`momo-debug-rules` 规则 2）：真机验收前确认 electron/dist、renderer/dist 是本次代码。

## 7. 风险

- 某条未知路径依赖「loading 期间清空消息区」——目前代码里没有这种消费；行为矩阵已列出。
- 真正首载时 `messages === undefined` 的判定依赖 store 只在回包后写入该会话消息；与现状一致。
- 本修复不解决大列表自身重渲染成本；若验收仍见发送时卡顿，另立虚拟化 / 性能议题。

## 8. 实施记录（2026-12-09）

- 实施提交：`f58369b0`（回归锁）、`9afbfe45`（条件修复）、`50308dd8`（mock 类型修正）；设计 / 计划提交 `458a364a`。
- 回归锁：`MessageList.test.tsx` 新增 4 个用例。红跑 2 failed / 40 passed（旧条件卸载时间线）；修复后 42/42。
- 变异证明：改回 `if (loading)` → 2 failed（用例 1、3）；改成消息数 === 0 → 1 failed（用例 3）；改成 `messages !== undefined` → 3 failed（用例 1、2、3）。每次还原后 `git status --porcelain` 干净。
- 全量门禁：renderer 296 文件 / 4719 用例；electron 753 文件 / 8327 用例（10 条平台条件跳过）；typecheck / lint 0 错误；两个 workspace 运行前后 `~/.momo-studio/state.db*` 修改时间一致。
- 真机验收（隔离实例 + 生产库一致性拷贝，报告 `.omo/qa-reports/2026-12-09-message-list-loading-flash/report.md`）：T1 置顶触发 `refreshSessionList` → `loadSessions` 时列表元素全程未卸载、锚点 50、滚动位置不变；T2 真实发送路径消息落库、列表元素未卸载、锚点 50→52；T3 切未访问会话仍出现「加载中…」（首载语义保留）。5/5 pass。
- 遗留：方案 B（去掉发送后的整表 `loadSessions`，首条消息改名改为主进程广播 `session:listChanged`）未实施，留作独立性能优化；超大会话自身的全量重渲染成本仍是独立议题。
