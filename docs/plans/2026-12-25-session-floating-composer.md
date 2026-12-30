# 会话底部悬浮输入框 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将会话底部输入区改成一张宽 72% 居中的悬浮卡片：输入区 + 五个仅图标工具按钮 + 停止按钮同框；删除独立工具条、成员按钮与回形针，保留成员浮层 / 从电脑导入入口。

**Architecture:** `InputToolbar` 从通栏文字按钮条改成仅图标工具按钮分组（`Tooltip` 包裹），由 `MentionInput` 的悬浮卡片底行渲染；`MiddlePanel` 不再挂载独立 `InputToolbar`，仅保留标题胶囊打开的 `MembersPanel`；`MentionInput` 根容器改为透明底部区 + `w-[72%] mx-auto` 输入列，卡片 `rounded-xl bg-surface-2 shadow-lg`，菜单 / 提示行跟随输入列。纯 renderer 改动。

**Tech Stack:** React 18 + TypeScript strict + Tailwind 3.4（语义 token-only）+ lucide-react + Vitest/Testing Library（renderer workspace `npx pnpm@9.0.0 --filter momo-studio-renderer test`）。

**Spec:** `docs/specs/2026-12-25-session-floating-composer-design.md`（已批准静态预览 `.omo/previews/2026-12-25-session-input-floating-v3.html`）

## Global Constraints

- 所有代码注释、文档使用中文；代码标识符英文。
- 禁止 `any` / `@ts-ignore` / `as any`；只用语义 token（禁 Tailwind 默认色阶 / inline 硬编码颜色）。
- 不写死悬浮框 px 宽度（`w-[72%] mx-auto`，无 `min-w` / `max-w-[Npx]`）。
- 工具按钮仅图标 + 现有 `Tooltip`；无「成员」按钮、无回形针按钮；菜单 / 提示行留在输入列内。
- 不改主进程 / IPC / 数据库 / 远端会话输入面 / `HumanRequestPanel`。
- 测试先红后绿（TDD）；每个任务结束跑指定测试并提交 Conventional Commit。

## Review Focus

- **图标可辨认性**：仅图标按钮在 hover / focus 下显示 Tooltip 名称（`role=tooltip`），同时保留 `aria-label` 与 `aria-pressed`；不保留原生 `title` 防双重提示。
- **百分比宽度与窄幅**：输入列必须恒为 `w-[72%]`，无 px 固定宽度 / 上限；极窄（主列 560px → 402px）与宽列（920px → 662px）底行不溢出。
- **只读 / 无会话 / 跟踪只读**：五个工具在无会话或会话只读时禁用；跟踪只读分支仍整体替换为只读占位（不渲染编辑面与卡片）。
- **入口可达性**：删除成员按钮后标题胶囊仍能打开成员浮层；删除回形针后文件菜单「从电脑导入…」仍打开 hidden input，拖拽 / 粘贴导入不受影响。
- **提示行与菜单对齐**：`@` 菜单与卡片同宽且悬在上方（列内 `left-0 right-0`）；发送失败提示行无通栏分隔线、紧贴卡片上方（`nextElementSibling` 仍为卡片）。

---

### Task 1: `InputToolbar` 改为仅图标工具分组（Tooltip，无成员）

**Files:**
- Modify: `renderer/src/components/im/InputToolbar.tsx`
- Modify: `renderer/src/components/im/InputToolbar.test.tsx`

**Interfaces:**
- Consumes: `useSessionStore` 的 `mentionScope` / `activeSessionReadOnly` / `bumpMentionTrigger(kind)`；`renderer/src/components/ui/Tooltip` 的 `<Tooltip content={string} side?="top">`。
- Produces: `InputToolbar({ disabled: boolean }): JSX.Element` — 根元素 `inline-flex items-center gap-0.5`，渲染 5 个仅图标按钮（`aria-label` 依序 `Agent` / `技能` / `文件` / `会话` / `任务`，均包裹在 `Tooltip` 中，无文字标签、无成员按钮、无原生 `title`）。MentionInput 在 Task 2 消费它。

- [ ] **Step 1: 重写 `InputToolbar.test.tsx` 为失败测试**

替换旧测试文件（删除 `showMembers` / `onToggleMembers` 演练与成员按钮断言），覆盖：

```tsx
// renderer/src/components/im/InputToolbar.test.tsx 关键断言
import { InputToolbar } from './InputToolbar';
// mock 同现有 sessionState（mentionScope / activeSessionReadOnly / bumpMentionTrigger）

it('渲染五个仅图标选择按钮（定序）+ 五个 Tooltip；无成员按钮、无可见文字', () => {
  render(<InputToolbar disabled={false} />);
  const buttons = screen.getAllByRole('button');
  expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual(['Agent', '技能', '文件', '会话', '任务']);
  for (const b of buttons) {
    expect(b.textContent).toBe('');
    expect(b.className).toContain('h-7');
    expect(b.className).toContain('w-7');
    expect(b).not.toHaveAttribute('title');
  }
  expect(screen.queryByRole('button', { name: '成员' })).toBeNull();
  expect(screen.getAllByRole('tooltip').map((t) => t.textContent)).toEqual([
    '选择要 @ 的 agent', '选择技能', '引用文件 / 从电脑导入', '引用其他会话', '引用任务',
  ]);
});

it('点击选择按钮 → bumpMentionTrigger(kind) 依序 agent/skill/file/session/task', () => { /* 同旧断言 */ });

it('mentionScope 匹配的按钮高亮（surface-active + accent）+ aria-pressed', () => {
  sessionState.mentionScope = 'file';
  render(<InputToolbar disabled={false} />);
  const file = screen.getByRole('button', { name: '文件' });
  expect(file.className).toContain('surface-active');
  expect(file.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Agent' }).getAttribute('aria-pressed')).toBe('false');
});

it('disabled=true 或 activeSessionReadOnly=true 时五个按钮全禁用', () => { /* disabled=true → 5 个 toBeDisabled；readOnly=true → 5 个 toBeDisabled */ });

it('创建任务按钮已下线、结束周期按钮不在场（无 open/closed 锚点差异）', () => { /* queryByRole('button',{name:'创建任务'}) null；queryByTestId('end-cycle-button') null */ });
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/InputToolbar.test.tsx`
Expected: FAIL（旧组件仍要求 `showMembers` / `onToggleMembers` 且渲染文字与成员按钮）。

- [ ] **Step 3: 实现 `InputToolbar.tsx`**

- 删除 `Users` import 与成员按钮；`Props` 仅剩 `{ disabled: boolean }`。
- `SELECTORS` 保持定序与 `kind` / `label` / `title` / `Icon`；新增 `import { Tooltip } from '../ui/Tooltip';`。
- 每个按钮：

```tsx
<Tooltip key={kind} content={title}>
  <button
    type="button"
    onClick={() => useSessionStore.getState().bumpMentionTrigger(kind)}
    disabled={selDisabled}
    aria-label={label}
    aria-pressed={mentionScope === kind}
    className={selButton(mentionScope === kind)}
  >
    <Icon size={16} strokeWidth={1.75} aria-hidden />
  </button>
</Tooltip>
```

- `selButton(active)`：`'inline-flex items-center justify-center rounded-md h-7 w-7 transition-colors disabled:cursor-not-allowed disabled:opacity-40'` + active `'bg-surface-active text-accent-600 dark:text-accent-300'` 或默认 `'text-secondary hover:bg-surface-3 hover:text-primary'`。
- 根容器：`<div className="inline-flex items-center gap-0.5">`。
- 更新文件头注释（仅图标 + Tooltip、无成员按钮）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/InputToolbar.test.tsx`
Expected: PASS（全通过，无 warning）。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/InputToolbar.tsx renderer/src/components/im/InputToolbar.test.tsx
git commit -m "refactor: 输入工具改为仅图标按钮组（Tooltip 悬停提示，移除成员按钮）"
```

---

### Task 2: 悬浮输入框落地（`MentionInput` / `RichComposer` / `MiddlePanel`）

**Files:**
- Modify: `renderer/src/components/im/MentionInput.tsx`
- Modify: `renderer/src/components/im/RichComposer.tsx`
- Modify: `renderer/src/components/layout/MiddlePanel.tsx`
- Modify: `renderer/src/components/im/MentionInput.test.tsx`
- Modify: `renderer/src/components/layout/MiddlePanel.test.tsx`
- Modify: `renderer/src/components/im/CycleScenario.test.tsx`

**Interfaces:**
- Consumes: `InputToolbar({ disabled: boolean })`（Task 1）。
- Produces: `MentionInput` 根结构 = 外层 `relative shrink-0 pb-4` → 输入列 `relative mx-auto w-[72%]`（新增 `data-testid="composer-column"`）→（菜单 / 提示行 / 卡片）；卡片 `rounded-xl border bg-surface-2 shadow-lg ... focus-within:border-focus`；底行左侧 `<InputToolbar disabled={!activeSessionId} />`，右侧既有停止 `IconButton`（`ml-auto`）。无回形针按钮、无成员按钮。

- [ ] **Step 1: 更新 / 新增 `MentionInput.test.tsx` 失败测试**

1. `composerBox()` helper 改 `.rounded-xl`；新增悬浮结构用例：

```tsx
it('悬浮输入框结构：外层透明 pb-4、输入列 w-[72%] mx-auto、卡片 rounded-xl + shadow，工具在卡片内', () => {
  render(<MentionInput />);
  const card = editor().closest('.rounded-xl') as HTMLElement;
  expect(card.className).toContain('bg-surface-2');
  expect(card.className).toContain('shadow-lg');
  const col = screen.getByTestId('composer-column');
  expect(col.className).toContain('w-[72%]');
  expect(col.className).toContain('mx-auto');
  expect(col.className).toContain('relative');
  expect(col.parentElement?.className).toContain('pb-4');
  expect(col.parentElement?.className).not.toContain('border-t');
  // 五个工具在卡片内、无成员、无回形针
  for (const name of ['Agent', '技能', '文件', '会话', '任务']) {
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
    expect(card.contains(screen.getByRole('button', { name }))).toBe(true);
  }
  expect(screen.queryByRole('button', { name: '成员' })).toBeNull();
  expect(screen.queryByLabelText('从电脑导入')).toBeNull();
  // hidden file input 保留（文件菜单导入用）
  expect(screen.getByTestId('import-file-input')).toBeInTheDocument();
});
```

2. 文件菜单「从电脑导入…」点击打开 hidden input（新增）：

```tsx
it('文件菜单「从电脑导入…」点击 → hidden input click，不 bump 菜单触发', async () => {
  const clickSpy = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
  sessionState.mentionTrigger = { kind: 'file', tick: 1 };
  sessionState.mentionScope = 'file';
  mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false, totalMatched: 0 });
  const { rerender } = render(<MentionInput />);
  rerender(<MentionInput />);
  await screen.findByText('工作空间暂无文件');
  fireEvent.click(screen.getByText('从电脑导入…'));
  expect(clickSpy).toHaveBeenCalledOnce();
  expect(sessionState.bumpMentionTrigger).not.toHaveBeenCalled();
  clickSpy.mockRestore();
});
```

3. 改写既有断言：
   - 只读（行 ~426）：`expect(screen.getByLabelText('从电脑导入')).toBeDisabled()` → `expect(screen.queryByLabelText('从电脑导入')).toBeNull()` 且 `expect(screen.getByRole('button', { name: 'Agent' })).toBeDisabled()`（五个工具均禁用可循环断言）。
   - 跟踪只读 / 水合（行 ~521/541）：保留 `queryByLabelText('从电脑导入')` null，追加 `queryByTestId('composer-column')` 为 null（加载中 / 只读占位也应在列内？——注意实现：占位框在列内，故断言应改为 `expect(screen.getByTestId('composer-hydrating').closest('[data-testid="composer-column"]')).toBeTruthy()`；按实际设计写准确）。
   - 发送失败提示行（行 ~938）：外层类名改 `px-1.5 pb-1.5 text-xs text-status-warning`，其余不变。
   - Kimi 容器 describe（行 2194–2226）改为「悬浮卡片形态」：选文件后 pill 在编辑器内、工具在卡片内；删除 📎 点击 / 只读 📎 用例，替换为上面的「从电脑导入…」菜单入口用例与只读工具禁用断言。
4. `MiddlePanel.test.tsx`：删除 `vi.mock('../im/InputToolbar', ...)`（组件不再被 MiddlePanel 导入）；更新行 ~419 用例描述「本机任务 → MessageList + 完整输入框（含工具）”按需。
5. `CycleScenario.test.tsx`：`<InputToolbar showMembers={false} onToggleMembers={() => {}} disabled={false} />` → `<InputToolbar disabled={false} />`；文件头注释同步。

- [ ] **Step 2: 运行测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MentionInput.test.tsx src/components/layout/MiddlePanel.test.tsx src/components/im/CycleScenario.test.tsx`
Expected: FAIL（旧结构无 `composer-column`、仍有回形针、类名不符）。

- [ ] **Step 3: 实现布局改动**

`RichComposer.tsx`：`ROOT_CLASS` 中 `px-3 pt-2` → `px-3.5 pt-2.5`（其余不动）。

`MiddlePanel.tsx`：删除 `import { InputToolbar } ...` 与 `<InputToolbar ... />` JSX；保留 `showMembers` / 胶囊 `onOpenMembers` / `MembersPanel` 渲染与关闭逻辑。

`MentionInput.tsx`：
- 删除 `Paperclip` import 与回形针 `IconButton`；保留 `fileInputRef` / hidden input / `openImportPicker`。
- 根 render 改为：

```tsx
return (
  <div className="relative shrink-0 pb-4">
    <div data-testid="composer-column" className="relative mx-auto w-[72%]">
      {/* 菜单：absolute bottom-full left-0 right-0 mb-2 ...（原 left-3 right-3 mb-1） */}
      {/* 只读提示 / commandPending / commandHint / imageHint / 能力提示 / sendError 原样移入此列 */}
      {/* sessionsHydrating / trackingReadOnly 占位：rounded-xl border border-subtle bg-surface-2 */}
      {/* 正常分支卡片：*/}
      <div
        className={`relative rounded-xl border bg-surface-2 shadow-lg dark:shadow-[0_12px_24px_-6px_rgba(0,0,0,0.55),0_4px_8px_-4px_rgba(0,0,0,0.45)] focus-within:border-focus transition-colors ${
          dragOver ? 'border-dashed border-focus' : 'border-subtle'
        }`}
        ...
      >
        {/* drop-hint overlay rounded-xl */}
        <RichComposer ... />
        <div className="flex items-end gap-1 px-2.5 pb-2.5">
          <InputToolbar disabled={!activeSessionId} />
          <input ref={fileInputRef} type="file" multiple hidden data-testid="import-file-input" onChange={handleImportChange} />
          {stopVisible && (
            <IconButton ... className="ml-auto hover:text-status-error disabled:hover:bg-transparent disabled:hover:text-secondary">
              <Square size={16} strokeWidth={1.75} aria-hidden />
            </IconButton>
          )}
        </div>
      </div>
    </div>
  </div>
);
```

- `sendError` 外层：`className="px-1.5 pb-1.5 text-xs text-status-warning"`（去 `border-t border-subtle`）；内层 span 不动。
- `commandHint`：`className="px-1.5 pb-1.5 text-xs text-secondary"`（去 `border-t border-subtle`）。
- 占位框 `composer-hydrating` / `composer-readonly`：`rounded-lg` → `rounded-xl`，加 `bg-surface-2`。
- drop-hint overlay：`rounded-lg` → `rounded-xl`。
- import `InputToolbar`；工具按钮位于卡片底行。
- 文件头注释更新（悬浮卡片、仅图标、无回形针）。

- [ ] **Step 4: 运行测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/MentionInput.test.tsx src/components/layout/MiddlePanel.test.tsx src/components/im/CycleScenario.test.tsx src/components/im/InputToolbar.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/MentionInput.tsx renderer/src/components/im/RichComposer.tsx renderer/src/components/layout/MiddlePanel.tsx renderer/src/components/im/MentionInput.test.tsx renderer/src/components/layout/MiddlePanel.test.tsx renderer/src/components/im/CycleScenario.test.tsx
git commit -m "feat: 会话底部输入框改为居中悬浮卡片（72% 宽、仅图标工具、无回形针）"
```

---

### Task 3: 文档 / 消费面矩阵 / 全量门禁与视觉对照

**Files:**
- Create: `.omo/feature-matrices/2026-12-25-session-floating-composer.md`
- Modify: `AGENTS.md`（追加特性摘要，可选但按项目惯例）
- Verify: 已批准预览 `.omo/previews/2026-12-25-session-input-floating-v3.html`

- [ ] **Step 1: 填消费面矩阵 W1–W5**

按 `momo-feature-scope-rules` 三锚 grep（`InputToolbar|MentionInput|成员|从电脑导入`）列出消费点，四类展示面逐类裁定；W4 八问逐项回答；W5 回填测试名与截图证据。

- [ ] **Step 2: 运行门禁**

Run:
```bash
npx pnpm@9.0.0 --filter momo-studio-renderer test
npx pnpm@9.0.0 --filter momo-studio-renderer typecheck
npx pnpm@9.0.0 --filter momo-studio-renderer lint
npx pnpm@9.0.0 --filter momo-studio-renderer build
```
Expected: 全部通过（零失败；记录文件数 / 用例数）。

- [ ] **Step 3: 真实 App 截图对照（P1 事后验收）**

用隔离实例（`momo-acceptance` 或 dev / build 直启）打开普通会话，截明亮 / 暗黑两张图：核对悬浮框居中、72% 宽、底部 16px 留白、圆角 12px、阴影、底行五图标 + 停止、无成员 / 无回形针、文件菜单含「从电脑导入…」；逐项对照 spec §4 定值清单与预览 v3。

- [ ] **Step 4: 提交文档与矩阵**(矩阵 gitignored，不入库；提交 docs/AGENTS)

```bash
git add AGENTS.md docs/specs/2026-12-25-session-floating-composer-design.md docs/plans/2026-12-25-session-floating-composer.md
git commit -m "docs: 会话底部悬浮输入框设计、计划与门禁记录"
```

## 执行期核对

- Task 1 / Task 2 / Task 3 全部完成；提交 `3ef6e327`（仅图标工具组 + Tooltip + 无成员）与 `0607884c`（悬浮卡片 / 72% 列 / 无回形针 / 文档与测试）。
- 偏差（Ruling）：Agent 工具 Tooltip 文案从既有 title「选择要 @ 的 agent」缩为「选择 Agent」，避免与 `@` 菜单组头同文导致既有测试 `getByText` 多命中；已同步 `InputToolbar.test.tsx` 与 spec §4.3。
- 真机视觉对照：`.omo/qa-reports/2026-12-25-session-floating-composer/report.md`（pass 6 / n-a 1 / fail 0；只读 / 跟踪只读引单测）。消费面矩阵 `.omo/feature-matrices/2026-12-25-session-floating-composer.md` W5 已回填。
- 全量门禁：renderer 333 文件 / 5515 用例全绿；typecheck / lint / build 退 0（终审修复与追加需求之后：5517 用例全绿，见下）。
- **整分支独立评审（2026-12-25）**：Critical 0 / Important 2 / Minor 5。Important 1 修复：`Tooltip` 改为未激活时不渲染（hover/focus 才挂 `role=tooltip`，显示时带 id + `aria-describedby`），避免隐藏文案污染 DOM / 无障碍树 / e2e 定位；`MentionInput.test.tsx` 恢复 `getByText(/任务/)` 宽断言作污染回归锁。Important 2 修复：`MiddlePanel` 补 `showMembers` 时的 Escape 键盘关闭（遮罩点击鼠标路径保留）+ 测试。Minor 1–5 记入台账延后（未在修复波处理）。
- **实施中用户追加需求（2026-12-25）**：① 输入框至少 2 行输入——`RichComposer` 编辑面 `min-h-[3.125rem]`（50px = 2×20px 行高 + 10px 上内边距）；② 占位文案改 `有什么可以帮你的？Enter 发送，Shift+Enter 换行`（原「输入消息，Enter 发送。也可以点上方按钮选择引用」作废）。同步 spec §4.1.1 / §4.2 与测试。
- 终审+追加需求后门禁：renderer 333 文件 / **5517 用例**全绿；root typecheck / lint 退 0；renderer build 退 0；真机复验新截图 `evidence/010-light-v2.png` / `012-dark-v2.png`（编辑面高 50px / 行高 20px / 卡片高 90px / 占位新文案、Tooltip 未激活不在 DOM 且聚焦显示 describedby、Escape 关成员浮层）。

## 2026-12-29 追加：底部整宽渐变透明区域

负责人在悬浮输入框上线后追加：输入框所在整宽区域做透明/渐变，输入卡片不透明，消息列表滚动时可进入该区域；在 A 渐变 / B 全透明 / C 毛玻璃中选 A（渐变带，无模糊）。实施：
- `MiddlePanel` 普通会话主体改 `chat-body`（`relative flex-1 min-h-0`），`MessageList` `absolute inset-0` 铺满；`HumanRequestPanel` + `MentionInput` 放进底部 `ComposerOverlay`（`pointer-events-none absolute inset-x-0 bottom-0 z-10`，子内容 `pointer-events-auto`），`ResizeObserver` 写 `--composer-overlay-height`（jsdom 回落 122px）。
- `MentionInput` 根 `bg-gradient-to-b from-canvas/70 to-canvas/90 pt-4 pb-4 pointer-events-none`（上下各 16px 留白），输入列 `pointer-events-auto`；卡片保持不透明。
- `TimelineFooter` 底部占位 `var(--composer-overlay-height, 122px)`（恰等于悬浮层高度 = 上留白 16 + 卡片 90 + 下留白 16）。
- 测试：`MentionInput.test.tsx`（根渐变 + `pt-4 pb-4` + pointer-events）、`MiddlePanel.test.tsx`（`chat-body` / `composer-overlay` / CSS 变量 122px）、`MessageList.scroll-contract.test.tsx`（占位高度）先红后绿；全量 renderer **338 文件 / 5775 用例全绿**，typecheck / lint / build 退 0。

### 2026-12-30 验收反馈修订：输入卡片与透明区域之间的 16px 边距

负责人看过首版后指出输入卡片与透明背景之间应有 16px 边距。原因是已批准预览的 `.band` 高 106px、卡片 `bottom: 16px`——带上沿与卡片顶齐平、预览本身没画上方留白，首版照预览落码（设计 §8.4）。修订：
- `MentionInput` 根加 `pt-4`；`ComposerOverlay` jsdom 回落 106 → 122；底部占位由 `calc(var(--composer-overlay-height, 106px) + 8px)` 改为 `var(--composer-overlay-height, 122px)`（最后一条消息停在渐变带上沿，与卡片隔 16px 渐变留白）。
- 三条断言先红后绿；修订后门禁：renderer **338 文件 / 5775 用例全绿**，typecheck / lint / build 退 0。
- 隔离真机复验（build 直启 + 隔离 profile + CDP，视口 1470×858）：带 padding `16px 16px`、带上沿→卡片顶 16 / 卡片底→带底 16、`--composer-overlay-height` 122 / 占位 122 / 卡片 90、滚到底最后一行底→卡片顶 16、带相对会话主体左 / 右 / 底偏移 0；明暗两套静止 + 上滑穿过截图与特写。证据 `.omo/qa-reports/2026-12-29-session-bottom-gradient/evidence/008-light-bottom.png`、`008b-light-bottom-closeup.png`、`009-light-underlap.png`、`009b-light-underlap-closeup.png`、`010-dark-underlap.png`、`011-dark-bottom.png`、`011b-dark-bottom-closeup.png`；报告同目录 `report.md`。同目录 `001`–`006` 是修订前的首轮截图（带高 106、无上留白），仅作历史对照。
