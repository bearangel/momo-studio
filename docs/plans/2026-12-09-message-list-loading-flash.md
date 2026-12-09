# 会话消息列表「发送后白屏闪烁」修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 发送消息触发的会话列表刷新不再卸载已渲染的消息时间线；首次加载的「加载中…」语义保持不变。

**Architecture:** 只改 `MessageList` 的提前返回条件：只有当前会话尚无消息缓存（`messages === undefined`）且全局 `loading` 为真时才显示「加载中…」。不改 store、IPC、主进程与消息数据流。

**Tech Stack:** React 18 + Zustand + Vitest + Testing Library。

**Spec:** `docs/specs/2026-12-09-message-list-loading-flash-design.md`

## Global Constraints

- 所有代码注释、文档使用中文；标识符保持英文。
- 不改版本号（研发期版本号策略）。
- 不新增依赖；不引入 `any` / `@ts-ignore`。
- 渲染层测试贴源（`MessageList.test.tsx`），不新建 `tests/` 或 `__tests__/` 目录。
- Conventional Commits；每个任务一个提交。
- 回归锁先红后绿；变异证明至少两种形态，记录输出并还原。
- UI 是 bug 修复，不走静态预览门禁，修后截图验收（`momo-ui-preview-rules`）。

## Review Focus

1. 当前会话已有消息、后台 `loadSessions` 正在跑（`loading=true`）→ 消息与滚动位置必须保持，不能出现「加载中…」。
2. 当前会话没有消息缓存（首次进入 / 切到未访问会话）且 `loading=true` → 仍显示「加载中…」。
3. 已加载的空会话（`messages=[]`）遇到后台刷新 → 显示「暂无消息」，不得退回「加载中…」。
4. 未选择会话（`activeSessionId=null`）→ 始终「未选择会话」，加载态不抢优先级。
5. `loading=false` 且无消息 → 「暂无消息」（既有行为不回退）。

---

### Task 1: 回归锁（先红）

**Files:**
- Modify: `renderer/src/components/im/MessageList.test.tsx`
- Test: `renderer/src/components/im/MessageList.test.tsx`

**Interfaces:**
- Consumes: `sessionState` mock（`activeSessionId` / `messagesBySession` / `loading`）、`makeMsg`、`renderForRerender`
- Produces: 4 个新用例 + `beforeEach` 复位 `loading` / `activeSessionId` / `messagesBySession`

- [x] **Step 1: 在 `beforeEach` 复位加载态与激活会话**

把 `beforeEach` 改为同时复位（放在现有 `streamState.streams = new Map();` 之后）：

```ts
  sessionState.activeSessionId = 'sess-room';
  sessionState.loading = false;
  sessionState.messagesBySession = new Map();
```

- [x] **Step 2: 在测试文件末尾新增 describe 与 4 个用例**

```tsx
// ────────────────────────────────────────────────────────────────────────────
// 2026-12-09 发送后白屏回归锁：会话列表刷新（全局 loading=true）不得卸载
// 已渲染的消息时间线。根因：handleSend 发送后 await loadSessions()，loadSessions
// 把全局 loading 置真；MessageList 曾把「列表刷新」误当成「当前会话消息加载」。
describe('MessageList 加载态与时间线生命周期', () => {
  it('后台会话列表刷新（loading=true）时已渲染的消息时间线不被卸载', () => {
    const { rerender } = renderForRerender([makeMsg({ id: 'keep-1', body: '长任务回复' })]);
    expect(screen.getByText('长任务回复')).toBeInTheDocument();

    // 模拟 handleSend → loadSessions：loading 置真，messages 引用不变
    sessionState.loading = true;
    rerender(<MessageList />);

    expect(screen.getByText('长任务回复')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });

  it('当前会话无消息缓存且 loading=true → 仍显示「加载中…」', () => {
    sessionState.messagesBySession = new Map();
    sessionState.loading = true;
    render(<MessageList />);
    expect(screen.getByText('加载中…')).toBeInTheDocument();
  });

  it('已加载的空会话遇到后台刷新 → 显示「暂无消息」，不退回「加载中…」', () => {
    sessionState.messagesBySession = new Map([['sess-room', []]]);
    sessionState.loading = true;
    render(<MessageList />);
    expect(screen.getByText('暂无消息')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });

  it('未选择会话时「未选择会话」优先于加载态', () => {
    sessionState.activeSessionId = null;
    sessionState.loading = true;
    render(<MessageList />);
    expect(screen.getByText('未选择会话')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });
});
```

- [x] **Step 3: 运行测试，确认按预期红/绿**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MessageList.test.tsx`

Expected: 用例 1 与用例 3 FAIL（旧条件把整表换成「加载中…」）；用例 2、4 PASS。

- [x] **Step 4: 提交回归锁**

```bash
git add renderer/src/components/im/MessageList.test.tsx
git commit -m "test(im): 锁住会话列表刷新期间消息时间线不被卸载"
```

### Task 2: 修复 + 绿 + 变异证明

**Files:**
- Modify: `renderer/src/components/im/MessageList.tsx:273-279`
- Test: `renderer/src/components/im/MessageList.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 4 个用例
- Produces: `MessageList` 的加载态判定改为 `loading && messages === undefined`

- [x] **Step 1: 修改加载态条件**

把：

```tsx
  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState icon={MessageSquare} title="加载中…" />
      </div>
    );
  }
```

改为：

```tsx
  // 全局 loading 同时服务「会话列表刷新」（handleSend → loadSessions）；
  // 当前会话已有消息缓存时，后台刷新不得拆掉时间线（2026-12-09 发送后白屏）。
  if (loading && messages === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <EmptyState icon={MessageSquare} title="加载中…" />
      </div>
    );
  }
```

- [x] **Step 2: 运行目标测试确认全绿**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MessageList.test.tsx`

Expected: 4 个新用例全部 PASS，文件内既有用例全部 PASS。

- [x] **Step 3: 变异证明（两种形态，各自红 → 还原）**

形态 1：把条件临时改回 `if (loading)`，运行测试，确认用例 1 与 3 FAIL；用 `git checkout -- renderer/src/components/im/MessageList.tsx` 之外的精确还原方式恢复修复（建议 `git diff` 留存后手动改回，或先 `git stash push -- renderer/src/components/im/MessageList.tsx` 再 `git stash pop`）。

形态 2：把条件临时改成 `if (loading && (messages?.length ?? 0) === 0)`，运行测试，确认用例 3 FAIL（`messages=[]` 被当成加载态）；还原修复。

每次还原后运行 `git status --porcelain`，确认只剩本任务自身改动，无变异残留。

- [x] **Step 4: 跑直接相关测试**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MessageList.test.tsx src/components/im/MessageList.autoscroll.test.tsx src/components/im/CycleScenario.test.tsx`

Expected: 全部 PASS。

- [x] **Step 5: 提交修复**

```bash
git add renderer/src/components/im/MessageList.tsx
git commit -m "fix(im): 会话列表刷新不再卸载已渲染的消息时间线"
```

### Task 3: 全量门禁

**Files:** 无（只跑命令）

- [x] **Step 1: renderer 全量测试**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`

Expected: 0 failed；记录文件数 / 用例数（基线 296 文件 / 4715 用例，新增 1 文件内 4 用例）。

- [x] **Step 2: electron 全量测试（本次无主进程改动，作为分支收尾基线）**

Run: `cd electron && node scripts/test.mjs`

Expected: 0 failed（10 条平台条件跳过）；记录文件数 / 用例数（基线 753 文件 / 8327 用例）。若遇已知的沙箱计时用例负载偶红，单跑该文件 3 次确认后如实记录。

- [x] **Step 3: typecheck 与 lint**

Run: `npx pnpm@9.0.0 typecheck`
Run: `npx pnpm@9.0.0 lint`

Expected: 0 错误。

- [x] **Step 4: 数据与工作区核对**

Run: `git status --porcelain`

Expected: 只剩文档阶段尚未提交的改动（如有）；无测试写入用户真实库（`~/.momo-studio/state.db*` 修改时间与测试前一致）。

### Task 4: 真机验收（隔离实例 + 生产库拷贝）

**Files:**
- Create: `.omo/qa-reports/2026-12-09-message-list-loading-flash/report.md`（gitignored）

**Interfaces:**
- Consumes: 修复后的 renderer 构建产物、本机生产库 `~/.momo-studio/state.db`
- Produces: 验收报告与前后截图

- [x] **Step 1: 按 `momo-acceptance` 技能启动隔离实例**

使用隔离 userData + `state.db` 拷贝（绝不写真实库），CDP 接管；确认页面 URL / 构建产物是本检出的最新 renderer。

- [x] **Step 2: 打开最大会话，触发 loading 窗口**

在页面执行：

```js
const s = window.__momoStore ?? null; // 若无可经应用内模块访问；验收脚本按实际暴露面取
// 目标：调用 useSessionStore.getState().loadSessions() 并立即采样 DOM
```

实际断言：

1. 触发前：记录最后一条消息锚点 `#msg-<id>`、滚动容器 `scrollTop`。
2. 触发后（`loading=true` 窗口内）：`#msg-<id>` 仍在 DOM，「加载中…」不出现，`scrollTop` 不变。
3. 回包后：消息仍在，滚动位置不变。
4. 切到一个未访问过的会话：仍出现「加载中…」，加载完成后消息出现（首载语义保留）。

- [x] **Step 3: 截图与报告**

留存触发前 / 触发中截图，写入报告：环境、构建哈希、测试点、结果、证据路径。若无法在隔离实例中真实发送（模型未配置），如实记录「发送路径以 CDP 触发同款 `loadSessions` 状态迁移验证」。

### Task 5: 文档收尾

**Files:**
- Modify: `docs/specs/2026-12-09-message-list-loading-flash-design.md`（状态 + 实施记录）
- Modify: `CHANGELOG.md`（[未发布] 条目）
- Modify: `docs/plans/2026-12-09-message-list-loading-flash.md`（勾选完成项）

- [x] **Step 1: 设计文档补实施记录**

状态改为「已实施」，追加：提交哈希、测试结果（红/绿/变异）、真机验收结论、遗留（方案 B 未做）。

- [x] **Step 2: CHANGELOG 增加条目**

在 `[未发布]` 顶部按既有格式加一节，说明根因（`loading` 双语义 + 发送后 `loadSessions`）与修复（`messages === undefined` 判定），附 spec/plan 路径与验证结果。

- [x] **Step 3: 勾选计划完成项并提交**

```bash
git add docs/specs/2026-12-09-message-list-loading-flash-design.md docs/plans/2026-12-09-message-list-loading-flash.md CHANGELOG.md
git commit -m "docs: 记录会话消息列表发送后闪烁的根因与修复"
```

### Task 6: AOCI 收尾

- [x] **Step 1: 待所有受管理对象稳定后调用一次 `aoci_maintain`**

按仓库 AOCI 规则处理候选；如出现 `repair_required` / `stopped`，按工具指引处理，不猜测写入。
