# 插件停用后的界面跟进 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL：用 superpowers:subagent-driven-development（或 superpowers:executing-plans）按任务逐条实现，步骤用复选框（`- [ ]`）跟踪。

**Goal:** 把插件总闸留下的三处界面尾巴收掉——三个弹窗的空态措辞、看板卡片 / 任务详情里名字与「插件已停用」标记的摆法（方案 C）、团队面板把标记并进成员 chip（画法甲）。

**Architecture:** 纯渲染层。判定 helper 与首句常量进 `renderer/src/lib/member-status.ts`，三个弹窗按它选句；看板卡片与任务详情把执行者一项改成「外层可换行 + 内层一行（图标 + 截断的名字）+ 标记」；团队面板的成员 chip 按可用性换色调并在名字后接标签，不再渲染 `UnavailableMemberTag`。

**Tech Stack:** React + TypeScript strict + Tailwind 语义 token；测试 vitest + @testing-library/react（贴源 colocated）。

**Spec:** `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`（上游：`docs/specs/2026-12-05-plugin-master-switch-agents-design.md`）。消费面矩阵：`.omo/feature-matrices/2026-12-07-plugin-unavailable-followup.md`；预览定值与实测：`.superpowers/sdd/2026-12-07-plugin-unavailable-followup/preview-values.md`。

## Global Constraints

- 注释、文档一律中文；标识符英文。TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- renderer 只用语义 token；「插件已停用」的底色与字色一律引 `BADGE_TONE_CLASSES.warning`，不在组件里写状态色字面量；图标用 lucide-react。
- 文案逐字：首句 `当前工作空间无可用智能体`（取 `NO_AVAILABLE_MEMBERS_LEAD`）；标记文案取 `UNAVAILABLE_LABEL`——组件源码里不写这两句字面量（读源码锁）。
- 渲染层判「可用 / 在线」一律经 `renderer/src/lib/member-status.ts`（`member-status-lock.test.ts` 的允许清单为空，不得裸读 `unavailableReason` / `.lastRunning`）。
- 选择类界面不列不可用成员、不带标记（负责人 2026-12-06 的硬规则）——本计划不改任何候选过滤。
- 类名是预览定值，**逐字**落码（顺序也照写，测试按整串断言）。
- 不动版本号；不改 `electron/`。
- 全量测试命令后面不带位置参数；跑完核对汇总行的文件数与用例数。

## Review Focus

1. 成员清单晚到（弹窗先按空清单渲染）→ 先显示原句，清单到达且全部不可用后换成新句，不卡在原句 —— Task 1「成员清单晚到」。
2. 名字里有空格或换行 → 仍单行，`title` 给原样全名 —— Task 2「名字含空白」、Task 3「名字含空白」。
3. 不可用的队长名字很长 → 皇冠不被挤掉、标签不折行 —— Task 3「不可用的队长」（皇冠与标签都 `shrink-0`，标签 `whitespace-nowrap`）。
4. 任务仍指派给已移出的成员（名字回退 ID 片段）→ 没有标记、结构与「无标记」一致、仍带 `title` —— Task 2「执行者已不在成员清单里」。
5. 同一个团队里既有可用又有不可用成员 → 可用成员 / 队长的 chip 类名逐字不变 —— Task 3「可用的队长与成员」。

---

### Task 1: 三个弹窗的空态文案

**Files:**
- Modify: `renderer/src/lib/member-status.ts`（文件末尾追加常量与函数）
- Test: `renderer/src/lib/member-status.test.ts`
- Modify: `renderer/src/components/agent/TeamDialog.tsx:212-216`
- Test: `renderer/src/components/agent/TeamDialog.test.tsx:528-533`
- Modify: `renderer/src/components/im/CollabSessionDialog.tsx:244-248`
- Test: `renderer/src/components/im/CollabSessionDialog.test.tsx:544-558`
- Modify: `renderer/src/components/im/DefaultAgentPickerDialog.tsx:130-142`
- Test: `renderer/src/components/im/DefaultAgentPickerDialog.test.tsx:303-316`

**Interfaces:**
- Produces（只有本任务的三个弹窗消费；后续任务不依赖）：

```ts
// renderer/src/lib/member-status.ts
export const NO_AVAILABLE_MEMBERS_LEAD = '当前工作空间无可用智能体';
export function allMembersUnavailable(members: readonly MemberLike[]): boolean;
// = members.length > 0 && members.every((m) => m.unavailableReason != null)
```

- [ ] **Step 1: 写失败测试（helper）** —— 在 `member-status.test.ts` 末尾追加（`mkMember` / `REASON` / `TestMember` 沿用本文件既有定义）：

```ts
describe('allMembersUnavailable（有成员、但每个成员都不可用——选择类界面换空态首句的判据）', () => {
  it('空清单 → false：那句「暂无智能体成员」字面成立，不换句', () => {
    expect(allMembersUnavailable([])).toBe(false);
  });

  it('有成员且全部不可用 → true；只要有一名可用 → false', () => {
    expect(allMembersUnavailable([mkMember('a', REASON)])).toBe(true);
    expect(allMembersUnavailable([mkMember('a', REASON), mkMember('b', REASON)])).toBe(true);
    expect(allMembersUnavailable([mkMember('a', REASON), mkMember('b', null)])).toBe(false);
    expect(allMembersUnavailable([mkMember('a', null)])).toBe(false);
  });

  it('载荷缺 unavailableReason 键（旧载荷）= 可用 → false', () => {
    const missingKey: TestMember = { instanceId: 'legacy', lastRunning: true };
    expect(allMembersUnavailable([missingKey, mkMember('b', REASON)])).toBe(false);
  });

  it('首句常量逐字（负责人 2026-12-07 定：不解释原因）', () => {
    expect(NO_AVAILABLE_MEMBERS_LEAD).toBe('当前工作空间无可用智能体');
  });
});
```

- [ ] **Step 2: 写失败测试（三个弹窗）** —— 三个测试文件各补 `import fs from 'node:fs'`、`import path from 'node:path'`（读源码锁用）；`TeamDialog.test.tsx` 另从 `@testing-library/react` 补 `act`。

`TeamDialog.test.tsx`——把「空态按可用成员判：仅有的成员不可用 → 显示既有空态文案」一条换成下面四条：

```ts
const NO_AVAILABLE_TEXT = '当前工作空间无可用智能体，请先在「智能体成员」Tab 添加';

it('有成员但全部不可用 → 空态说「当前工作空间无可用智能体」（不解释原因），不出现「暂无智能体成员」', () => {
  useAgentStore.setState({ members: [MEMBER_OFF_1] });
  render(<TeamDialog onClose={() => {}} />);
  expect(screen.getByText(NO_AVAILABLE_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(/暂无智能体成员/)).not.toBeInTheDocument();
  expect(screen.queryByText(/所属插件/)).not.toBeInTheDocument();
  expect(screen.queryByText('导航员')).not.toBeInTheDocument();
});

it('一个成员都没有 → 仍是原来那句', () => {
  useAgentStore.setState({ members: [] });
  render(<TeamDialog onClose={() => {}} />);
  expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(/无可用智能体/)).not.toBeInTheDocument();
});

it('成员清单晚到：先按空清单显示原句，清单到达且全部不可用后换成新句', () => {
  useAgentStore.setState({ members: [] });
  render(<TeamDialog onClose={() => {}} />);
  expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
  act(() => useAgentStore.setState({ members: [MEMBER_OFF_1] }));
  expect(screen.getByText(NO_AVAILABLE_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
});

it('首句取自 NO_AVAILABLE_MEMBERS_LEAD：弹窗源码里不写这句字面量', () => {
  const src = fs.readFileSync(path.resolve(__dirname, 'TeamDialog.tsx'), 'utf-8');
  expect(src).toContain('NO_AVAILABLE_MEMBERS_LEAD');
  expect(src).not.toContain('当前工作空间无可用智能体');
});
```

`CollabSessionDialog.test.tsx`——把「成员全部不可用、且无可加入的定义 → 显示既有空态文案」换成下面两条，并在既有的「成员全部不可用、且有可加入的定义 → 不显示空态」里追加 `expect(screen.queryByText(/无可用智能体/)).not.toBeInTheDocument();` 与同样的读源码锁（文件名换成 `CollabSessionDialog.tsx`）：

```ts
const NO_AVAILABLE_TEXT = '当前工作空间无可用智能体，请先到「智能体」页添加';

it('成员全部不可用、且无可加入的定义 → 说「当前工作空间无可用智能体」', () => {
  useAgentStore.setState({ members: [MEMBER_OFF], definitions: [DEF_OFF] });
  render(<CollabSessionDialog onClose={() => {}} />);
  expect(screen.getByText(NO_AVAILABLE_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();
});

it('没有成员、也没有可加入的定义 → 仍是原来那句', () => {
  useAgentStore.setState({ members: [], definitions: [] });
  render(<CollabSessionDialog onClose={() => {}} />);
  expect(screen.getByText(EMPTY_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(/无可用智能体/)).not.toBeInTheDocument();
});
```

`DefaultAgentPickerDialog.test.tsx`——「只有一名成员且不可用：不自动预选、显示空态…」一条把标题断言 `screen.findByText('当前工作空间暂无智能体成员')` 换成下面两行，并追加读源码锁（文件名 `DefaultAgentPickerDialog.tsx`）；既有的「没有成员」一条（:164）不动：

```ts
expect(await screen.findByText('当前工作空间无可用智能体')).toBeInTheDocument();
expect(screen.queryByText('当前工作空间暂无智能体成员')).not.toBeInTheDocument();
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/member-status.test.ts src/components/agent/TeamDialog.test.tsx src/components/im/CollabSessionDialog.test.tsx src/components/im/DefaultAgentPickerDialog.test.tsx`
Expected: FAIL——`allMembersUnavailable` / `NO_AVAILABLE_MEMBERS_LEAD` 未导出；三个弹窗的新句找不到文本。既有的「没有成员」用例 PASS。

- [ ] **Step 4: 实现**

`member-status.ts` 末尾按 Interfaces 追加常量与函数（注释写明：选择类界面换空态首句的判据；一个成员都没有时为 false）。

`TeamDialog.tsx:212-216`：

```tsx
{candidates.length === 0 && (
  <div className="text-xs text-tertiary">
    {allMembersUnavailable(members)
      ? `${NO_AVAILABLE_MEMBERS_LEAD}，请先在「智能体成员」Tab 添加`
      : '当前工作空间暂无智能体成员，请先在「智能体成员」Tab 添加'}
  </div>
)}
```

`CollabSessionDialog.tsx:244-248` 同形，后半句 `，请先到「智能体」页添加`。`DefaultAgentPickerDialog.tsx:133` 的 `title` 换成 `allMembersUnavailable(members) ? NO_AVAILABLE_MEMBERS_LEAD : '当前工作空间暂无智能体成员'`，`description` 不动。三处的 import 与既有的 `availableMembers` 写在同一行模块上。

- [ ] **Step 5: 跑测试确认通过**

Run: 同 Step 3。
Expected: PASS（四个文件全绿）。

- [ ] **Step 6: 鉴别力验证（变异；每种做完 `git checkout -- <生产文件>` 还原，核对 `git status --porcelain` 只剩本任务自己的改动）**

- 变异 ①：`TeamDialog.tsx` 的三元表达式换成恒显示原句 → 「有成员但全部不可用」「成员清单晚到」两条红；还原后绿。
- 变异 ②：`member-status.ts` 的 `allMembersUnavailable` 去掉 `members.length > 0 &&` → helper「空清单」用例与两个弹窗的「一个成员都没有」用例红；还原后绿。

把红 / 还原 / 绿的输出记进台账。

- [ ] **Step 7: Commit**

```bash
git add renderer/src/lib/member-status.ts renderer/src/lib/member-status.test.ts renderer/src/components/agent/TeamDialog.tsx renderer/src/components/agent/TeamDialog.test.tsx renderer/src/components/im/CollabSessionDialog.tsx renderer/src/components/im/CollabSessionDialog.test.tsx renderer/src/components/im/DefaultAgentPickerDialog.tsx renderer/src/components/im/DefaultAgentPickerDialog.test.tsx
git commit -m "fix: 有成员但没有可用成员时，三个弹窗的空态改说「当前工作空间无可用智能体」"
```

---

### Task 2: 方案 C——看板卡片与任务详情的执行者一项

**Files:**
- Modify: `renderer/src/components/task-board/BoardCard.tsx:20`（头注释）、`:210-217`
- Test: `renderer/src/components/task-board/BoardCard.test.tsx:630-704`
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx:14`（头注释）、`:513-523`
- Test: `renderer/src/components/task-board/TaskDetailPanel.test.tsx:867-933`

**Interfaces:**
- Consumes: `names.agentName(id)` / `names.agentUnavailable(id)`（`useTaskEntityNames`，不变）；`UnavailableMemberTag`（不变）。
- Produces（类名逐字；Task 5 的真机验收按它对照）:

```ts
// 看板卡片的外层
const EXEC_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 self-start';
// 任务详情的外层
const DETAIL_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-secondary';
// 两处共用的内层一行（图标 + 名字）
const NAME_ROW = 'flex min-w-0 max-w-full items-center gap-1';
// 名字：<span className="truncate" title={全名}>
```

- [ ] **Step 1: 写失败测试（BoardCard）** —— 把「BoardCard 执行者不可用标记（插件总闸 R6）」一块改成：

```tsx
describe('BoardCard 执行者一项：名字单行截断，「插件已停用」标记排不下才换行（2026-12-07 方案 C）', () => {
  const EXEC_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 self-start';
  const NAME_ROW = 'flex min-w-0 max-w-full items-center gap-1';
  const SHAPE_C_CLASS =
    'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none bg-status-warning-tint text-status-warning';

  function mkMember(instanceId: string, agentName: string, unavailable = false): WorkspaceAgentMember {
    return { /* 与改前相同 */ };
  }

  /** 名字那一格（带 title 全名）→ 内层一行 → 外层 */
  function executor(name: string): { name: HTMLElement; row: HTMLElement; wrap: HTMLElement } {
    const nameEl = screen.getByTitle(name);
    const row = nameEl.parentElement as HTMLElement;
    return { name: nameEl, row, wrap: row.parentElement as HTMLElement };
  }

  afterEach(() => {
    useAgentStore.setState({ members: [], teams: [] });
  });

  it('执行者不可用 → 名字单行截断（truncate + title 全名）；标记是外层的直接子元素、排在「图标 + 名字」一行之后；类名逐字', () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员', true)] });
    render(<BoardCard task={{ ...base, assigneeAgentId: 'inst-nav' }} selected={false} onClick={() => {}} />);

    const { name, row, wrap } = executor('导航员');
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe('导航员');
    expect(row.className).toBe(NAME_ROW);
    expect(row.querySelector('svg')).toHaveAttribute('width', '11');
    expect(wrap.className).toBe(EXEC_WRAP);
    expect(wrap.parentElement?.className).toContain('text-[11px] text-tertiary');
    // 外层只有两个元素：那一行在前，标记紧随其后（排不下时标记换到下一行——靠外层的 flex-wrap）
    const tag = within(wrap).getByText('插件已停用');
    expect(wrap.children).toHaveLength(2);
    expect(wrap.firstElementChild).toBe(row);
    expect(wrap.lastElementChild).toBe(tag);
    expect(tag.className).toBe(SHAPE_C_CLASS);
    expect(tag.querySelector('svg')).toBeNull();
  });

  it('执行者可用 → 同一串类名（有没有标记不分支），没有标记', () => {
    useAgentStore.setState({ members: [mkMember('inst-nav', '导航员')] });
    render(<BoardCard task={{ ...base, assigneeAgentId: 'inst-nav' }} selected={false} onClick={() => {}} />);
    const { name, row, wrap } = executor('导航员');
    expect(wrap.className).toBe(EXEC_WRAP);
    expect(row.className).toBe(NAME_ROW);
    expect(name.className).toBe('truncate');
    expect(wrap.children).toHaveLength(1);
    expect(screen.queryByText('插件已停用')).not.toBeInTheDocument();
  });

  it('名字含空白 → 仍单行截断，title 给原样全名', () => {
    const odd = '代码 图谱\n分析助手';
    useAgentStore.setState({ members: [mkMember('inst-odd', odd)] });
    render(<BoardCard task={{ ...base, assigneeAgentId: 'inst-odd' }} selected={false} onClick={() => {}} />);
    const { name } = executor(odd);
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe(odd);
  });

  it('执行者已不在成员清单里（已移出）→ 名字回退 ID 片段，仍带 title、同一结构、没有标记', () => {
    useAgentStore.setState({ members: [] });
    render(<BoardCard task={{ ...base, assigneeAgentId: 'inst-gone-9999' }} selected={false} onClick={() => {}} />);
    const { name, wrap } = executor('inst-gon');
    expect(name.textContent).toBe('inst-gon');
    expect(wrap.className).toBe(EXEC_WRAP);
    expect(screen.queryByText('插件已停用')).not.toBeInTheDocument();
  });
});
```

- [ ] **Step 2: 写失败测试（TaskDetailPanel）** —— 「指派 agent」一格的值行仍是标签的下一个兄弟（现在是外层）；把该 describe 的两条用例改成：

```ts
const DETAIL_WRAP = 'inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 text-secondary';
const NAME_ROW = 'flex min-w-0 max-w-full items-center gap-1';
const SHAPE_C_CLASS =
  'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none bg-status-warning-tint text-status-warning';

it('指派的 agent 不可用 → 名字单行截断（truncate + title 全名）；标记排在外层、那一行之后；类名逐字', async () => {
  useAgentStore.setState({ members: [mkMember('inst-nav', '导航员', true)] });
  mockApi.task.get.mockResolvedValue(
    makeTask({ status: 'draft', executionSessionId: null, assigneeAgentId: 'inst-nav' }),
  );
  render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);

  const value = await assigneeValue();
  expect(value.className).toBe(DETAIL_WRAP);
  const row = value.firstElementChild as HTMLElement;
  expect(row.className).toBe(NAME_ROW);
  expect(row.querySelector('svg')).toHaveAttribute('width', '11');
  const name = within(row).getByTitle('导航员');
  expect(name.className).toBe('truncate');
  const tag = within(value).getByText('插件已停用');
  expect(value.children).toHaveLength(2);
  expect(value.lastElementChild).toBe(tag);
  expect(tag.className).toBe(SHAPE_C_CLASS);
});

it('指派的 agent 可用 → 同一串类名，没有标记', async () => {
  useAgentStore.setState({ members: [mkMember('inst-nav', '导航员')] });
  mockApi.task.get.mockResolvedValue(
    makeTask({ status: 'draft', executionSessionId: null, assigneeAgentId: 'inst-nav' }),
  );
  render(<TaskDetailPanel taskId="task-1" onClose={() => {}} />);
  const value = await assigneeValue();
  expect(value.className).toBe(DETAIL_WRAP);
  expect(within(value).getByTitle('导航员').className).toBe('truncate');
  expect(value.children).toHaveLength(1);
  expect(within(value).queryByText('插件已停用')).toBeNull();
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/BoardCard.test.tsx src/components/task-board/TaskDetailPanel.test.tsx`
Expected: FAIL——`Unable to find an element with the title "导航员"`（名字还没有 `title`）。

- [ ] **Step 4: 实现** —— 两个文件各把执行者一项换成 Interfaces 的结构（设计 §4.2 的代码块）：外层（看板 `EXEC_WRAP`、详情 `DETAIL_WRAP`）→ 内层一行（`Bot` 11px + 名字 `truncate` + `title`）→ 标记。有没有标记都是同一串类名。两个文件头注释里「名字旁带标记」改成「名字单行截断；标记排不下才换到名字下方（2026-12-07 方案 C）」。

- [ ] **Step 5: 跑测试确认通过**

Run: 同 Step 3。
Expected: PASS（两个文件全绿）。

- [ ] **Step 6: 鉴别力验证（变异；每种做完还原并核对 `git status --porcelain`）**

- 变异 ①：`BoardCard.tsx` 外层去掉 `flex-wrap` → 看板的两条类名断言红。
- 变异 ②：`BoardCard.tsx` 名字去掉 `truncate` → 「名字含空白」「执行者不可用」「执行者可用」红。
- 变异 ③：`TaskDetailPanel.tsx` 把标记挪进内层一行 → `value.children` 长度断言红。

- [ ] **Step 7: Commit**

```bash
git add renderer/src/components/task-board/BoardCard.tsx renderer/src/components/task-board/BoardCard.test.tsx renderer/src/components/task-board/TaskDetailPanel.tsx renderer/src/components/task-board/TaskDetailPanel.test.tsx
git commit -m "fix: 看板卡片与任务详情的执行者名改单行截断，「插件已停用」标记排不下才换到名字下方"
```

---

### Task 3: 团队面板——标记并进成员 chip（画法甲）

**Files:**
- Modify: `renderer/src/components/agent/TeamsPanel.tsx:1-20`（头注释、import）、`:125-150`
- Test: `renderer/src/components/agent/TeamsPanel.test.tsx:198-199`、`:324-418`
- Modify: `renderer/src/components/agent/UnavailableMemberTag.tsx:3-9`（头注释的消费方清单）
- Test: `renderer/src/components/agent/UnavailableMemberTag.test.tsx:3-5`

**Interfaces:**
- Consumes: `BADGE_TONE_CLASSES`（`components/ui/Badge.tsx`）、`UNAVAILABLE_LABEL` / `memberStatus`（`lib/member-status.ts`）、`cn`（`lib/cn.ts`）。
- Produces（类名逐字）:

```ts
const CHIP_BASE = 'inline-flex min-w-0 max-w-full items-center gap-1 text-xs px-2 py-0.5 rounded border';
// 可用队长：`${CHIP_BASE} border-accent-500/40 bg-surface-active text-accent-600 dark:text-accent-300`
// 可用成员：`${CHIP_BASE} border-subtle bg-surface-2 text-secondary`
// 不可用（成员或队长）：`${CHIP_BASE} border-status-warning/30 bg-status-warning-tint text-status-warning`
//   ——描边类写在前，底色与字色来自 BADGE_TONE_CLASSES.warning
// 名字：<span className="truncate" title={成员名}>
// 标签：<span className="shrink-0 whitespace-nowrap">{`· ${UNAVAILABLE_LABEL}`}</span>
// 皇冠：<Crown size={11} strokeWidth={1.75} aria-hidden className={不可用 ? 'shrink-0' : 'shrink-0 text-accent-500'} />
```

- [ ] **Step 1: 写失败测试** —— `TeamsPanel.test.tsx` 补 `import fs from 'node:fs'`、`import path from 'node:path'`；把「TeamsPanel — 插件总闸：不可用的成员与队长带『插件已停用』标记」一块（:324-418）整体换成：

```tsx
describe('TeamsPanel — 插件总闸：不可用的成员与队长并入成员 chip（画法甲；管理面：保留并标）', () => {
  const CHIP_BASE = 'inline-flex min-w-0 max-w-full items-center gap-1 text-xs px-2 py-0.5 rounded border';
  const LEADER_CHIP_CLASS = `${CHIP_BASE} border-accent-500/40 bg-surface-active text-accent-600 dark:text-accent-300`;
  const MEMBER_CHIP_CLASS = `${CHIP_BASE} border-subtle bg-surface-2 text-secondary`;
  const UNAVAILABLE_CHIP_CLASS = `${CHIP_BASE} border-status-warning/30 bg-status-warning-tint text-status-warning`;
  const CHIPS_ROW_CLASS = 'flex flex-wrap gap-1.5 mt-2';

  beforeEach(() => {
    // 一个团队：队长「领航员」不可用；成员「编码助手」可用、「导航员」不可用
    useAgentStore.setState({
      teams: [
        { ...TEAM, leaderInstanceId: 'inst-6', members: [MEMBER_OFF_LEADER, MEMBER_LEADER, MEMBER_OFF] },
      ],
    });
  });

  async function renderLoaded(): Promise<void> {
    render(<TeamsPanel />);
    await waitFor(() => expect(loadTeamsMock).toHaveBeenCalledWith('ws-1'));
  }

  /** 成员 chip：名字那一格带 title 全名，chip 是它的父元素 */
  function chipOf(name: string): HTMLElement {
    return screen.getByTitle(name).parentElement as HTMLElement;
  }

  it('不可用成员：一个成员只有一个 chip——整块 warning 档（类名逐字），名字单行截断 + title 全名，名字后接「· 插件已停用」；chip 直接落在 chips 行里', async () => {
    await renderLoaded();
    const chip = chipOf('导航员');
    expect(chip.getAttribute('class')).toBe(UNAVAILABLE_CHIP_CLASS);
    const name = within(chip).getByTitle('导航员');
    expect(name.className).toBe('truncate');
    const tail = chip.lastElementChild as HTMLElement;
    expect(tail.getAttribute('class')).toBe('shrink-0 whitespace-nowrap');
    expect(tail.textContent).toBe('· 插件已停用');
    expect(chip.children).toHaveLength(2);
    // 行类名不变；不再有「chip + 标记」的包裹层
    expect(chip.parentElement?.getAttribute('class')).toBe(CHIPS_ROW_CLASS);
  });

  it('不可用的队长：同样整块 warning 档；皇冠保留、不收缩、不带强调色；title 仍是「团队 leader」', async () => {
    await renderLoaded();
    const leader = screen.getByTitle('团队 leader');
    expect(leader.getAttribute('class')).toBe(UNAVAILABLE_CHIP_CLASS);
    const crown = leader.querySelector('svg.lucide-crown');
    expect(crown).toHaveClass('shrink-0');
    expect(crown).not.toHaveClass('text-accent-500');
    expect(within(leader).getByTitle('领航员').className).toBe('truncate');
    expect(leader.lastElementChild).toHaveTextContent('· 插件已停用');
  });

  it('可用的队长与成员：chip 样式不变（只多 min-w-0 max-w-full），名字 truncate + title，没有标签', async () => {
    useAgentStore.setState({ teams: [TEAM] });
    await renderLoaded();
    const leader = screen.getByTitle('团队 leader');
    expect(leader.getAttribute('class')).toBe(LEADER_CHIP_CLASS);
    const crown = leader.querySelector('svg.lucide-crown');
    expect(crown).toHaveClass('shrink-0', 'text-accent-500');
    expect(within(leader).getByTitle('编码助手').className).toBe('truncate');
    expect(leader.children).toHaveLength(2);
    const member = chipOf('评审员');
    expect(member.getAttribute('class')).toBe(MEMBER_CHIP_CLASS);
    expect(within(member).getByTitle('评审员').className).toBe('truncate');
    expect(member.children).toHaveLength(1);
    expect(member.querySelector('svg')).toBeNull();
    expect(screen.queryByText(/插件已停用/)).not.toBeInTheDocument();
  });

  it('名字含空白 → 仍单行截断，title 给原样全名', async () => {
    const odd = '代码 图谱\n分析助手';
    useAgentStore.setState({
      teams: [{ ...TEAM, leaderInstanceId: 'inst-9', members: [{ ...MEMBER_OFF, instanceId: 'inst-9', agentName: odd }] }],
    });
    await renderLoaded();
    const name = screen.getByTitle(odd);
    expect(name.className).toBe('truncate');
    expect(name.textContent).toBe(odd);
  });

  it('成员都可用的团队没有任何 warning 档的 chip、没有「插件已停用」', async () => {
    useAgentStore.setState({ teams: [TEAM] });
    await renderLoaded();
    expect(screen.getByText('攻坚组')).toBeInTheDocument();
    expect(screen.queryByText(/插件已停用/)).not.toBeInTheDocument();
  });

  it('文案与颜色取同源常量：面板源码不写「插件已停用」字面量、不写状态色字面量', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'TeamsPanel.tsx'), 'utf-8');
    expect(src).toContain('UNAVAILABLE_LABEL');
    expect(src).not.toContain('插件已停用');
    expect(src).toContain('BADGE_TONE_CLASSES.warning');
    expect(src).not.toContain('bg-status-warning-tint');
    expect(src).not.toContain('text-status-warning');
  });
});
```

同文件「团队卡片渲染 icon、名称、Crown leader 标记与成员 chips」一条里，`const normalChip = screen.getByText('评审员')` 改成 `screen.getByTitle('评审员').parentElement as HTMLElement`（`getByText` 现在命中的是名字那一格，不是 chip）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/TeamsPanel.test.tsx`
Expected: FAIL——`getByTitle('导航员')` 找不到（名字没有 `title`）；类名不等。

- [ ] **Step 3: 实现** —— `TeamsPanel.tsx:125-150` 按设计 §4.3 改：去掉外层包裹层；chip 用 `cn(CHIP_BASE, 不可用 ? 'border-status-warning/30' : 队长 ? 队长色 : 普通色, 不可用 && BADGE_TONE_CLASSES.warning)`；名字包 `<span className="truncate" title={memberLabel(m)}>`；皇冠、标签按 Interfaces。import `BADGE_TONE_CLASSES`、`UNAVAILABLE_LABEL`，删 `UnavailableMemberTag` 的 import，头注释改准。`UnavailableMemberTag.tsx` 头注释与 `UnavailableMemberTag.test.tsx` 头注释：消费方改成两处（看板卡片、任务详情）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/TeamsPanel.test.tsx src/components/agent/UnavailableMemberTag.test.tsx`
Expected: PASS。

- [ ] **Step 5: 鉴别力验证（变异；每种做完还原并核对 `git status --porcelain`）**

- 变异 ①：不可用 chip 的色调换成普通成员色 → 「不可用成员」「不可用的队长」红。
- 变异 ②：删掉标签那一行 → 两条 `tail` / `lastElementChild` 断言红。
- 变异 ③：队长的皇冠恢复固定 `text-accent-500` → 「不可用的队长」红。

- [ ] **Step 6: Commit**

```bash
git add renderer/src/components/agent/TeamsPanel.tsx renderer/src/components/agent/TeamsPanel.test.tsx renderer/src/components/agent/UnavailableMemberTag.tsx renderer/src/components/agent/UnavailableMemberTag.test.tsx
git commit -m "feat: 团队面板把「插件已停用」并进成员 chip——不可用成员与队长的 chip 整块换成琥珀色"
```

---

### Task 4: 收尾文档

**Files:**
- Modify: `docs/specs/2026-12-05-plugin-master-switch-agents-design.md:228`（§3.6 待定项）、`:542-543`（附录 B 的 B1、B2）
- Modify: `CHANGELOG.md:49`
- Modify: `AGENTS.md`（项目概述里插件总闸那一条、「架构关键点」的插件总闸要点、「关键文档」里插件总闸的两行）

- [ ] **Step 1** 上游设计：§3.6 待定项与 B1、B2 各改成已裁定的结果（一句话）并指向 `docs/specs/2026-12-07-plugin-unavailable-followup-design.md`；原建议文案保留为历史、注明「负责人定：不解释原因」。
- [ ] **Step 2** `CHANGELOG.md:49` 的已知限制一句改成已解决的说法，指向新设计。
- [ ] **Step 3** `AGENTS.md`：插件总闸条目末尾加「**2026-12-07 跟进**」一句（空态措辞 / 方案 C / 团队 chip 并入；设计与计划路径）；「架构关键点」插件总闸要点里管理面一句补「团队面板的不可用成员并进 chip（整块 warning 档）」；「关键文档」里「附录 B 为实施后已知限制〔含两条待负责人定〕」改成「B1 / B2 已随 2026-12-07 跟进批次解决」，并加新设计与计划两行。
- [ ] **Step 4: 验证**：`git diff --stat` 只含这三个文件；`grep -n "待负责人" docs/specs/2026-12-05-plugin-master-switch-agents-design.md AGENTS.md CHANGELOG.md` 没有再指向 B1 / B2 的行。
- [ ] **Step 5: Commit**

```bash
git add docs/specs/2026-12-05-plugin-master-switch-agents-design.md CHANGELOG.md AGENTS.md
git commit -m "docs: 插件停用后的界面跟进——上游设计的已知限制 B1 / B2 与待定项回填"
```

---

### Task 5: 全量门禁与真实实例验收

**Files:**
- Produce: `.omo/qa-reports/2026-12-07-plugin-unavailable-followup/report.md`（gitignored）、矩阵的 W5 回填。

- [ ] **Step 1: 全量门禁（两个 workspace 依次各跑一遍）**

Run: `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`，然后 `cd electron && node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`。
Expected: typecheck 0、lint 0；electron 与 main 基线一致（738 文件 / 7963 用例，10 条平台跳过）；renderer 全绿、文件数 296（用例数按新增数增加，记下数字）。跑前跑后核对 `~/.momo-studio/state.db-wal` 的修改时间不变。

- [ ] **Step 2: 真实实例验收**（`momo-acceptance`：隔离实例 + CDP 接管；本检出与主检出并存，走「直启共存」变体，接管前核页面 URL 的端口是本检出的 vite）

夹具：一个插件带三个智能体（短名「导航员」、中名「代码图谱分析助手」、38 字长名），加入工作空间；在该工作空间停用插件；一张团队卡（队长可用、成员含不可用的）；三张任务分别指派给三名成员；工作空间默认智能体设为其中一名不可用成员。测量项（真实 DOM，与设计 §4.2 / §4.3 的表逐项对）：

1. 看板卡片：短名一行、标记在右；中名与长名名字一行、标记在下方，整项高约 37.5px；带分组标签的卡标签顶对齐；不带标记的长名单行截断。
2. 任务详情：长名截断、标记在下方；短名标记在右。
3. 团队面板：不可用成员与队长的 chip 整块琥珀、高 22px、标签完整；可用 chip 不变。
4. 三个弹窗：有成员但没有可用的 → 新句；（对照）另一个全部可用的工作空间里新句不出现。
5. 明暗两套截图，与 `.omo/previews/shots-plugin-followup/` 里对应的图并排。
6. **D1 真机复验**：默认智能体所属插件停用 → 点「快速会话」→ 弹窗点「取消」→ 切到看板再切回会话 → 弹窗不再自己弹出。

Expected: 六项全部与预览一致；报告写进 `.omo/qa-reports/2026-12-07-plugin-unavailable-followup/report.md`，矩阵 W5 回填。

- [ ] **Step 3: 收尾**：`Final review`（全新上下文的评审者审整条分支）→ 修复波（每条 RED→GREEN + 全量绿）→ `finishing-a-development-branch`。

---

## 执行期修订（2026-12-07；以台账 `.superpowers/sdd/2026-12-07-plugin-unavailable-followup/progress.md` 为准）

- **Task 2 的定值改了两处**（整分支评审 Important 1 / 2，提交 `75e96d36`；设计 §7）：
  - 内层一行的 `Bot` 图标加 `shrink-0`——不写它，名字被截断时图标被横向压成细屑。`BoardCard.test.tsx` 与 `TaskDetailPanel.test.tsx` 的「不可用」用例各加 `toHaveClass('shrink-0')`。
  - `EXEC_WRAP` 去掉末尾的 ` self-start`（上面 Interfaces 与 Step 1 代码块里的旧值作废）——设计 R4 撤销。
  - 实测数字随之变化：长名在卡片里截到 131px（任务详情 150.5px）。
- **Review Focus** 五条不变；评审另指出创建协作会话弹窗「成员先到、定义后到」的切换路径没有专门测试（未处理）。
- **Task 5** 的验收报告按修订后的代码重测过（看板 / 任务详情 / 同行对齐），以报告为准。
