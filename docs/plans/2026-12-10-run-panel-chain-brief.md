# 运行面板链卡显示委派任务书与追问 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 运行面板的链卡展开后显示主 agent 发出的完整委派任务书；`dispatch_followup` 的追问行按原时间顺序以对话形态出现在链内。

**Architecture:** 只动 renderer。复用父流已有的 dispatch 段（`AggregatedDispatch.task`）取任务书；复用已落库的追问行（`sender='system'` + `taskId` + `parentStreamSessionId`）判定追问；抽出共享 helper 供 `AgentReplyGroup` / `RunPanel` 共用；`RunChainCard` 增加任务书块与追问行分支。

**Tech Stack:** React + TypeScript（strict）+ Zustand + Vitest / Testing Library + Tailwind 语义 token。

**Spec:** `docs/specs/2026-12-10-run-panel-chain-brief-design.md`

## Global Constraints

- 不改主进程 / IPC / 任务行 schema；不新增数据库字段或结构化标记。
- 只用语义 token（`bg-surface-*` / `text-secondary` / `text-tertiary` / `border-subtle` 等）；禁用标准 Tailwind 色阶、inline 硬编码颜色、emoji 图标（lucide-react，16px 以下按 11–12px + strokeWidth 1.75）。
- 运行面板按 340px 宽设计；任务书与长追问在块内限高滚动，不撑爆链卡、不横向溢出。
- P1 预览门禁：`momo-ui-preview-rules` 要求先出静态预览并获用户明确同意，未同意前不写产品代码。预览文件落 `.omo/previews/`（gitignored）。
- 所有代码注释 / 文档中文；Conventional Commits。
- 测试贴源 colocated：`renderer/src/**/*.test.ts(x)`；renderer 测试用 `npx pnpm@9.0.0 vitest run`，不跑 electron 全量。
- 任何「重跑全量」之前先核对当前改动只涉及 renderer；typecheck / lint 走根命令。

## Review Focus

1. **追问行不是回执行 / 里程碑**：`sender='system'` + `taskId` + `parentStreamSessionId` 非空才是追问；回执行与交接行的 `parent_stream_session_id` 恒空（`hasReceiptRow` 查询以此为排除条件），里程碑为顶层——它们必须继续走 `SystemEventCard`。
2. **任务书缺失**：旧链（超出 500 行窗口）/ 排队链（子 agent 首行未落库）取不到 dispatch 段时，回退显示 `task.title` 并明确「完整任务书不可用」，不空着、也不误显示别的链的任务书。
3. **长任务书**：数 KB 的委派正文在 340px 面板内块内滚动，链卡高度不失控，长英文/URL 不横向溢出。
4. **派发段晚到**：先渲染面板、后 hydrate 到 dispatch 段时，不重开面板也能出现任务书（对 stream store 的派发段做轻量订阅键）。
5. **多轮追问顺序**：追问行保持在对应轮次的过程行之间，不被挪到卡片顶部或底部独立区域。

---

### Task 1: P1 静态预览门禁（不写产品代码）

**Files:**
- Create: `.omo/previews/2026-12-10-run-panel-chain-brief.html`（gitignored）
- Modify: `docs/specs/2026-12-10-run-panel-chain-brief-design.md`（追加「实施定值（预览获批）」节）

**Interfaces:**
- Consumes: 无
- Produces: 设计文档中的「实施定值（预览获批）」节——后续任务的 class / 尺寸 / 字号以此为准。

- [ ] **Step 1: 写独立静态预览 HTML**

从 `renderer/src/styles/globals.css` 复制真实 CSS 变量（`:root` 明亮 + `.dark` 暗黑），按 `docs/dev/design-system.md` 的语义 token 使用；图标用内联 SVG 近似 lucide 路径；不写交互 JS。必须并排展示：

- **Before**：340px 链卡头（agent 名 · 标题）+ 展开后的过程行，无任务书块。
- **After A**：展开态头部下方「委派任务」块（完整长文案，展示滚动边界）+ 追问行（「追问」小标签 + 正文）夹在两轮过程行之间 + 回执行系统卡（保持不变）。
- **After B**：任务书缺失回退态（「完整任务书不可用，仅显示任务标题：…」）。
- 明亮 / 暗黑两套并排；真实中文长文案（≥ 300 字）与真实状态徽标（执行中 / 已结束）。

- [ ] **Step 2: 打开预览并停下等用户明确答复**

Run: `open .omo/previews/2026-12-10-run-panel-chain-brief.html`
Expected: 浏览器打开预览；在用户明确同意前**不开始任何产品代码改动**。

- [ ] **Step 3: 记录获批定值**

用户确认后，把最终值追加到设计文档「实施定值（预览获批）」节，至少包含：

```markdown
## 实施定值（预览获批）

- 面板宽度：340px
- 任务书块：外层 `border-t border-subtle px-2.5 py-1.5`；标题 `text-[11px] text-tertiary` + `FileText` 11px/strokeWidth 1.75
- 任务书正文：`text-xs text-secondary`，`mt-1`，限高 `max-h-[200px]` + `overflow-auto` + `break-words`
- 追问行：`py-1`；标签 `text-[11px] text-tertiary` + `CornerDownRight` 11px/strokeWidth 1.75 +「追问」
- 追问正文：`text-xs text-secondary`，`mt-0.5`，限高 `max-h-[200px]` + `overflow-auto` + `break-words`
- 回退文案：`text-xs text-tertiary`；「完整任务书不可用，仅显示任务标题：<title>」
- 回执行 / 里程碑：继续 `SystemEventCard`，零变化
```

（以上为规格候选值；以预览里实际获批的值为准，逐项替换。）

- [ ] **Step 4: 提交设计文档定值**

```bash
git add docs/specs/2026-12-10-run-panel-chain-brief-design.md
git commit -m "docs: 记录运行面板链卡任务书的预览定值"
```

---

### Task 2: 抽取派发段反查 helper

**Files:**
- Create: `renderer/src/lib/dispatch-segment.ts`
- Create: `renderer/src/lib/dispatch-segment.test.ts`
- Modify: `renderer/src/components/im/AgentReplyGroup.tsx`（删除本地 `buildDispatchSegmentByTaskId`，改从 lib 导入）
- Modify: `renderer/src/components/im/MessageList.tsx`（改从 lib 导入）

**Interfaces:**
- Consumes: `AggregatedDispatch`（`renderer/src/lib/stream-aggregator.ts:26`）、`buildStreamTaskIdMap`（`renderer/src/lib/sub-agent-entry.ts:269`）、`useStreamStore`（`renderer/src/stores/stream.store.ts`）
- Produces: `buildDispatchSegmentByTaskId(messages: readonly ImMessage[]): Map<string, AggregatedDispatch>`——taskId → 父流派发段；同 taskId 取首见段；没有链行映射的派发段不出现。

- [ ] **Step 1: 写失败的测试**

```ts
// renderer/src/lib/dispatch-segment.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { aggregateEvents } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import { buildDispatchSegmentByTaskId } from './dispatch-segment';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'agent-pm', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, ...overrides,
  };
}

function seedDispatch(messageId: string, task: string, subStreamSessionId: string): void {
  const events = [{
    id: 'e1', messageId, seq: 1, eventType: 'tool_call_start' as const,
    payload: { callId: 'c1', toolName: 'dispatch:coder', isDispatch: true, subStreamSessionId, subAgentName: 'coder', args: { task } },
    createdAt: 1,
  }];
  useStreamStore.setState({
    streams: new Map([[messageId, { ...aggregateEvents(events), messageId, startedAt: 1 }]]),
  });
}

beforeEach(() => useStreamStore.setState({ streams: new Map() }));

describe('buildDispatchSegmentByTaskId', () => {
  it('通过子链行的 streamSessionId 把父流派发段映射到 taskId', () => {
    seedDispatch('pm-1', '完整任务书正文', 'ss-1');
    const map = buildDispatchSegmentByTaskId([
      makeMsg({ id: 'pm-1' }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', streamSessionId: 'ss-1', taskId: 'T-1' }),
    ]);
    expect(map.get('T-1')?.task).toBe('完整任务书正文');
  });

  it('没有链行映射的派发段不出现', () => {
    seedDispatch('pm-1', '孤立派发', 'ss-miss');
    const map = buildDispatchSegmentByTaskId([makeMsg({ id: 'pm-1' })]);
    expect(map.size).toBe(0);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/dispatch-segment.test.ts`
Expected: FAIL —— `Cannot find module './dispatch-segment'`。

- [ ] **Step 3: 建 lib 并迁移实现**

`renderer/src/lib/dispatch-segment.ts`：

```ts
import type { ImMessage } from '../ipc/types';
import type { AggregatedDispatch } from './stream-aggregator';
import { useStreamStore } from '../stores/stream.store';
import { buildStreamTaskIdMap } from './sub-agent-entry';

/**
 * 会话派发段反查表：扫会话全部行的流派发段，taskId → 段（同 taskId 取首见段）。
 * streams 非响应式读取（段的名字在派发时已定型，回执行落库晚于派发段到达）。
 * 从 AgentReplyGroup 迁出，供 RunPanel 共用（行为逐字不变）。
 */
export function buildDispatchSegmentByTaskId(
  messages: readonly ImMessage[],
): Map<string, AggregatedDispatch> {
  const streams = useStreamStore.getState().streams;
  const streamTaskIdMap = buildStreamTaskIdMap([...messages]);
  const map = new Map<string, AggregatedDispatch>();
  for (const m of messages) {
    for (const d of streams.get(m.id)?.dispatches ?? []) {
      const tid = streamTaskIdMap.get(d.subStreamSessionId);
      if (tid !== undefined && !map.has(tid)) map.set(tid, d);
    }
  }
  return map;
}
```

`AgentReplyGroup.tsx` 删除本地定义（原 132-149 行），改 `import { buildDispatchSegmentByTaskId } from '../../lib/dispatch-segment';`；`MessageList.tsx` 的 import 从 `./AgentReplyGroup` 改为 `../../lib/dispatch-segment`。若其他文件仍从 `AgentReplyGroup` 导入，改为新路径。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/dispatch-segment.test.ts src/components/im/AgentReplyGroup.test.tsx src/components/im/MessageList.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/lib/dispatch-segment.ts renderer/src/lib/dispatch-segment.test.ts \
  renderer/src/components/im/AgentReplyGroup.tsx renderer/src/components/im/MessageList.tsx
git commit -m "refactor: 抽取派发段反查 helper 供运行面板复用"
```

---

### Task 3: 追问行判定 helper

**Files:**
- Create: `renderer/src/lib/followup-meta.ts`
- Create: `renderer/src/lib/followup-meta.test.ts`

**Interfaces:**
- Consumes: `ImMessage`（`renderer/src/ipc/types.d.ts:921`）
- Produces: `isFollowupQuestionRow(msg: ImMessage): boolean`

- [ ] **Step 1: 写失败的测试**

```ts
// renderer/src/lib/followup-meta.test.ts
import { describe, it, expect } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { isFollowupQuestionRow } from './followup-meta';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'system', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, ...overrides,
  };
}

describe('isFollowupQuestionRow', () => {
  it('system + taskId + parentStreamSessionId → 追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'f1', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '把结论展开成表格',
    }))).toBe(true);
  });

  it('回执行（parent 为空）不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'r1', taskId: 'T-1', body: '【dispatch 回执自动送达】任务链 T-1（第 1 轮）已完成。',
      contextJson: JSON.stringify({ kind: 'receipt', taskId: 'T-1', round: 1, status: 'completed' }),
    }))).toBe(false);
  });

  it('里程碑（parent 为空）/ owner / agent 行都不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'm1', taskId: 'T-1', body: '【需裁决】子 agent 在等一个裁决。',
    }))).toBe(false);
    expect(isFollowupQuestionRow(makeMsg({
      id: 'u1', sender: 'owner', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '用户消息',
    }))).toBe(false);
    expect(isFollowupQuestionRow(makeMsg({
      id: 'a1', sender: 'agent-sub', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '子 agent 输出',
    }))).toBe(false);
  });

  it('taskId 为空不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'x1', parentStreamSessionId: 's-pm', body: '无链系统行',
    }))).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/followup-meta.test.ts`
Expected: FAIL —— `Cannot find module './followup-meta'`。

- [ ] **Step 3: 实现 helper**

`renderer/src/lib/followup-meta.ts`：

```ts
import type { ImMessage } from '../ipc/types';

/**
 * 链内追问行判定（写侧单源：electron/src/main/agent/chain-writer.ts
 * appendFollowupQuestionRow）。
 *
 * 既有落库形状已足够区分：回执行与交接行的 parent_stream_session_id 恒空
 * （repo.hasReceiptRow 的查询正以 parent IS NULL 排除追问行，
 * electron/src/main/storage/messages/repo.ts:287-291），里程碑行为顶层；
 * 带 parent 的 system 链行只有追问行。无需新增标记。
 */
export function isFollowupQuestionRow(msg: ImMessage): boolean {
  return (
    msg.sender === 'system' &&
    msg.taskId !== null &&
    msg.taskId.length > 0 &&
    msg.parentStreamSessionId !== null
  );
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/followup-meta.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/lib/followup-meta.ts renderer/src/lib/followup-meta.test.ts
git commit -m "feat: 增加链内追问行判定 helper"
```

---

### Task 4: RunChainCard 任务书块与追问行渲染

**Files:**
- Create: `renderer/src/components/im/FollowupQuestionRow.tsx`
- Modify: `renderer/src/components/im/RunChainCard.tsx`
- Test: `renderer/src/components/im/RunChainCard.test.tsx`

**Interfaces:**
- Consumes: `isFollowupQuestionRow`（Task 3）、`MarkdownBody`（`./MarkdownBody`）
- Produces: `RunChainCard` 新可选 prop `delegationTask?: string`（undefined = 取不到完整任务书）；展开态渲染 `data-testid="run-chain-brief"` / `"run-chain-brief-body"` / `"run-chain-brief-missing"`；追问行渲染 `data-testid="run-chain-followup"` / `"run-chain-followup-body"`。

- [ ] **Step 1: 写失败的测试（追加到 RunChainCard.test.tsx）**

```tsx
// 追加在现有 describe 之后；renderCard 增加 delegationTask 可选参数
function renderCardWithBrief(overrides: {
  expanded?: boolean;
  messages?: ImMessage[];
  task?: TaskRow | undefined;
  delegationTask?: string;
} = {}) {
  const onToggle = vi.fn();
  render(
    <RunChainCard
      taskId={TASK_ID}
      task={overrides.task ?? makeTask()}
      messages={overrides.messages ?? []}
      status={undefined}
      agentName="coder"
      botNameByUserId={new Map()}
      expanded={overrides.expanded ?? true}
      onToggle={onToggle}
      delegationTask={overrides.delegationTask}
    />,
  );
}

describe('RunChainCard 委派任务书与追问行', () => {
  it('展开且取到任务书 → 显示完整任务书正文', () => {
    renderCardWithBrief({ delegationTask: '请实现登录页，并补齐测试。\n第二段细节。' });
    expect(screen.getByTestId('run-chain-brief')).toBeInTheDocument();
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('请实现登录页');
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('第二段细节');
    expect(screen.queryByTestId('run-chain-brief-missing')).toBeNull();
  });

  it('取不到任务书 → 回退任务标题并明确提示', () => {
    renderCardWithBrief({});
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('完整任务书不可用');
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('审查 IAM 策略与密钥管理');
  });

  it('追问行按对话形态渲染，不走 MessageBubble', () => {
    const followup = makeMsg({
      id: 'f1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: 's-pm',
      body: '把结论展开成表格',
    });
    renderCardWithBrief({ messages: [followup] });
    expect(screen.getByTestId('run-chain-followup')).toBeInTheDocument();
    expect(screen.getByTestId('run-chain-followup-body').textContent).toContain('把结论展开成表格');
    expect(screen.queryByTestId('bubble')).toBeNull();
  });

  it('回执行仍走系统卡（MessageBubble 桩），不被当成追问', () => {
    const receipt = makeMsg({
      id: 'r1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: null,
      body: '【dispatch 回执自动送达】任务链 T-1（第 1 轮）已完成。',
      contextJson: JSON.stringify({ kind: 'receipt', taskId: TASK_ID, round: 1, status: 'completed' }),
    });
    renderCardWithBrief({ messages: [receipt] });
    expect(screen.getByTestId('bubble')).toBeInTheDocument();
    expect(screen.queryByTestId('run-chain-followup')).toBeNull();
  });

  it('任务书与追问正文都有滚动上限（定值以设计文档「实施定值」节为准）', () => {
    renderCardWithBrief({ delegationTask: '长任务书', messages: [makeMsg({
      id: 'f1', sender: 'system', taskId: TASK_ID, parentStreamSessionId: 's-pm', body: '长追问',
    })] });
    expect(screen.getByTestId('run-chain-brief-body')).toHaveClass('max-h-[200px]', 'overflow-auto', 'break-words');
    expect(screen.getByTestId('run-chain-followup-body')).toHaveClass('max-h-[200px]', 'overflow-auto', 'break-words');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunChainCard.test.tsx`
Expected: FAIL —— `delegationTask` 不被接受 / 找不到 `run-chain-brief`。

- [ ] **Step 3: 实现组件**

`FollowupQuestionRow.tsx`：

```tsx
import { CornerDownRight } from 'lucide-react';
import type { ImMessage } from '../../ipc/types';
import { MarkdownBody } from './MarkdownBody';

export function FollowupQuestionRow({ message }: { message: ImMessage }) {
  return (
    <div className="py-1" data-testid="run-chain-followup">
      <div className="flex items-center gap-1 text-[11px] text-tertiary">
        <CornerDownRight size={11} strokeWidth={1.75} aria-hidden />
        追问
      </div>
      <div className="mt-0.5 max-h-[200px] overflow-auto break-words text-xs text-secondary" data-testid="run-chain-followup-body">
        <MarkdownBody>{message.body}</MarkdownBody>
      </div>
    </div>
  );
}
```

`RunChainCard.tsx`：

- props 增加 `delegationTask?: string`；
- 导入 `FileText`、`MarkdownBody`、`FollowupQuestionRow`、`isFollowupQuestionRow`；
- 在 `{expanded && (...)}` 的 `run-chain-body` **上方**插入：

```tsx
{expanded && (
  <div className="border-t border-subtle px-2.5 py-1.5" data-testid="run-chain-brief">
    <div className="flex items-center gap-1.5 text-[11px] text-tertiary">
      <FileText size={11} strokeWidth={1.75} aria-hidden />
      委派任务
    </div>
    {delegationTask !== undefined ? (
      <div className="mt-1 max-h-[200px] overflow-auto break-words text-xs text-secondary" data-testid="run-chain-brief-body">
        <MarkdownBody>{delegationTask}</MarkdownBody>
      </div>
    ) : (
      <div className="mt-1 text-xs text-tertiary" data-testid="run-chain-brief-missing">
        完整任务书不可用{task !== undefined ? `，仅显示任务标题：${task.title}` : ''}
      </div>
    )}
  </div>
)}
```

- 过程行映射改为：

```tsx
{messages.map((m) => (
  <div key={m.id} id={`msg-${m.id}`} className="py-0.5">
    {isFollowupQuestionRow(m) ? (
      <FollowupQuestionRow message={m} />
    ) : (
      <MessageBubble
        message={m}
        isSelf={false}
        senderName={botNameByUserId.get(m.sender)}
        compact
      />
    )}
  </div>
))}
```

（class 定值若与设计文档「实施定值」节不同，以该节为准，并同步改测试里的 `toHaveClass`。）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunChainCard.test.tsx`
Expected: PASS（含既有链卡头用例）。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/FollowupQuestionRow.tsx renderer/src/components/im/RunChainCard.tsx renderer/src/components/im/RunChainCard.test.tsx
git commit -m "feat: 运行面板链卡显示委派任务书与追问行"
```

---

### Task 5: RunPanel 接线与回退

**Files:**
- Modify: `renderer/src/components/im/RunPanel.tsx`
- Test: `renderer/src/components/im/RunPanel.test.tsx`

**Interfaces:**
- Consumes: `buildDispatchSegmentByTaskId`（Task 2）、`RunChainCard` 的 `delegationTask`（Task 4）
- Produces: `RunPanelBody` 内的 `delegationTaskByTaskId: Map<string, string>`（taskId → 完整任务书）；`CycleGroup` 新增 `delegationTaskByTaskId: ReadonlyMap<string, string>` prop；对 stream store 的派发段做轻量订阅键，段晚到时无需重开面板。

- [ ] **Step 1: 写失败的测试（追加到 RunPanel.test.tsx）**

```tsx
// 顶部 import 增加：
import { useStreamStore } from '../../stores/stream.store';
import { aggregateEvents } from '../../lib/stream-aggregator';
import type { MessageEventRow } from '../../ipc/types';
import type { StreamState } from '../../stores/stream.store';

// beforeEach 增加：
useStreamStore.setState({ streams: new Map() });

function seedDispatchSegments(entries: Array<{ messageId: string; task: string; subStreamSessionId: string }>): void {
  const streams = new Map<string, StreamState>();
  for (const e of entries) {
    const events: MessageEventRow[] = [{
      id: `e-${e.messageId}`, messageId: e.messageId, seq: 1, eventType: 'tool_call_start',
      payload: { callId: `c-${e.messageId}`, toolName: 'dispatch:coder', isDispatch: true, subStreamSessionId: e.subStreamSessionId, subAgentName: 'coder', args: { task: e.task } },
      createdAt: 1,
    }];
    streams.set(e.messageId, { ...aggregateEvents(events), messageId: e.messageId, startedAt: 1 });
  }
  useStreamStore.setState({ streams });
}

describe('RunPanel 链卡任务书与追问行', () => {
  it('展开链卡显示父流派发段的任务书原文', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'pm-1', sender: 'agent-pm', body: '' }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', streamSessionId: 'ss-1', parentStreamSessionId: 's-pm', body: '子 agent 首条' }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    seedDispatchSegments([{ messageId: 'pm-1', task: '完整任务书正文\n第二段细节。', subStreamSessionId: 'ss-1' }]);
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('完整任务书正文');
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('第二段细节');
  });

  it('取不到任务书 → 回退标题并提示', () => {
    setCollabSession([anchorMsg('an-1', 1, ['T-run'], 'open')]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('完整任务书不可用');
    expect(screen.getByTestId('run-chain-brief-missing').textContent).toContain('链甲');
  });

  it('派发段晚到（先渲染后 hydrate）→ 不重开面板也出现任务书', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'pm-1', sender: 'agent-pm', body: '' }),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', streamSessionId: 'ss-1', parentStreamSessionId: 's-pm', body: '子 agent 首条' }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    expect(screen.getByTestId('run-chain-brief-missing')).toBeInTheDocument();
    act(() => seedDispatchSegments([{ messageId: 'pm-1', task: '迟到的任务书', subStreamSessionId: 'ss-1' }]));
    expect(screen.getByTestId('run-chain-brief-body').textContent).toContain('迟到的任务书');
  });

  it('追问行按时间顺序夹在过程行之间', () => {
    const followup = makeMsg({
      id: 'f1', sender: 'system', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '追加要求：补测试',
    });
    setCollabSession([
      anchorMsg('an-1', 1, ['T-run'], 'open'),
      makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '第一轮输出' }),
      followup,
      makeMsg({ id: 'sub-2', sender: 'agent-sub', taskId: 'T-run', parentStreamSessionId: 's-pm', body: '第二轮输出' }),
    ]);
    taskState.tasks = [makeTask('T-run', 'in_progress', '链甲')];
    render(<RunPanel />);
    fireEvent.click(screen.getByTestId('run-chain-toggle'));
    const body = screen.getByTestId('run-chain-body').textContent ?? '';
    expect(body.indexOf('第一轮输出')).toBeLessThan(body.indexOf('追加要求：补测试'));
    expect(body.indexOf('追加要求：补测试')).toBeLessThan(body.indexOf('第二轮输出'));
    expect(screen.getByTestId('run-chain-followup-body').textContent).toContain('追加要求：补测试');
  });

  it('两条链各自显示自己的任务书，不串用', () => {
    setCollabSession([
      anchorMsg('an-1', 1, ['T-a', 'T-b'], 'open'),
      makeMsg({ id: 'pm-a', sender: 'agent-pm' }),
      makeMsg({ id: 'pm-b', sender: 'agent-pm' }),
      makeMsg({ id: 'sub-a', sender: 'agent-sub', taskId: 'T-a', streamSessionId: 'ss-a', parentStreamSessionId: 's-pm' }),
      makeMsg({ id: 'sub-b', sender: 'agent-sub', taskId: 'T-b', streamSessionId: 'ss-b', parentStreamSessionId: 's-pm' }),
    ]);
    taskState.tasks = [makeTask('T-a', 'in_progress', '链甲'), makeTask('T-b', 'in_progress', '链乙')];
    seedDispatchSegments([
      { messageId: 'pm-a', task: '任务书 A', subStreamSessionId: 'ss-a' },
      { messageId: 'pm-b', task: '任务书 B', subStreamSessionId: 'ss-b' },
    ]);
    render(<RunPanel />);
    const cardA = screen.getByTestId('run-chain-T-a');
    const cardB = screen.getByTestId('run-chain-T-b');
    fireEvent.click(within(cardA).getByTestId('run-chain-toggle'));
    fireEvent.click(within(cardB).getByTestId('run-chain-toggle'));
    expect(within(cardA).getByTestId('run-chain-brief-body').textContent).toContain('任务书 A');
    expect(within(cardB).getByTestId('run-chain-brief-body').textContent).toContain('任务书 B');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunPanel.test.tsx`
Expected: FAIL —— 找不到 `run-chain-brief-body`（RunPanel 尚未传 `delegationTask`）。

- [ ] **Step 3: 接线 RunPanel**

`RunPanelBody` 增加：

```tsx
import { useStreamStore } from '../../stores/stream.store';
import { buildDispatchSegmentByTaskId } from '../../lib/dispatch-segment';

// 轻量订阅键：会话内 dispatch 段出现/变化时重算（非响应式 getState 的补水）
const dispatchSegmentsKey = useStreamStore((s) => {
  let key = '';
  for (const m of messages ?? []) {
    for (const d of s.streams.get(m.id)?.dispatches ?? []) {
      key += `${m.id}:${d.subStreamSessionId}:${d.task.length};`;
    }
  }
  return key;
});
const delegationTaskByTaskId = useMemo(() => {
  const map = new Map<string, string>();
  for (const [taskId, d] of buildDispatchSegmentByTaskId(messages ?? [])) {
    if (d.task.length > 0) map.set(taskId, d.task);
  }
  return map;
}, [messages, dispatchSegmentsKey]);
```

`CycleGroupProps` 增加 `delegationTaskByTaskId: ReadonlyMap<string, string>`；`CycleGroup` 里 `RunChainCard` 增加 `delegationTask={delegationTaskByTaskId.get(taskId)}`；`RunPanelBody` 对 open / history / ungrouped 三处 `<CycleGroup>` 都传入该 map。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/RunPanel.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/RunPanel.tsx renderer/src/components/im/RunPanel.test.tsx
git commit -m "feat: 运行面板接线任务书与追问行"
```

---

### Task 6: 全量门禁与预览对照

**Files:**
- 无新增；验证 Task 2–5 的产物。

**Interfaces:**
- Consumes: 全部
- Produces: 可发布的 renderer 改动与验收证据。

- [ ] **Step 1: 跑 renderer 全量测试**

Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 全部通过；记录文件数 / 用例数。

- [ ] **Step 2: 跑根 typecheck 与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 零错误（electron 代码未改动，但共用类型由根 typecheck 覆盖）。

- [ ] **Step 3: 按设计文档「实施定值」逐项核对**

对照 `docs/specs/2026-12-10-run-panel-chain-brief-design.md` 的「实施定值（预览获批）」节，逐项 grep 代码确认 class / 尺寸 / 字号 / 图标名 / 间距一致；发现偏差按缺陷修，不静默改值。

- [ ] **Step 4: 真实 App 截图验收（momo-ui-preview-rules）**

打开真实 App（`npx pnpm@9.0.0 dev` 或用户提供的实例），进入协作会话 → 运行面板 → 展开带任务书 / 追问 / 回执行的链卡，明暗各截一张；对照预览定值核对后贴给用户确认。此步为用户验收，不阻塞测试通过。

- [ ] **Step 5: 收尾提交（如有）**

```bash
git status --short
# 若 Step 1–4 产生修正：
git add renderer/src
git commit -m "fix: 运行面板链卡任务书呈现修正"
```
