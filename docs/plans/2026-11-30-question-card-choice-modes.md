# 问题卡单选/多选与自由作答 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `request_human` 的问题卡支持单选/多选、默认不选、可清空、未选也能作答，并让 agent 收到的答复正文区分「已选」与「用户自己的回答」。

**Architecture:** 多选标记随 `payloadJson.question.multiSelect` 落库（零迁移，hub payload 自由形状自然透传）；`QuestionBody` 改为 `Set<string>` 选择态；`humanAnswerBody` 增加 `hasOptions` 参数决定是否标注「未采用候选项」。

**Tech Stack:** Electron 主进程（CJS / better-sqlite3）+ React renderer + Vitest。

**Spec:** `docs/specs/2026-11-30-question-card-choice-modes-design.md`

## Global Constraints

- 所有注释 / 文档中文；标识符英文。
- 不改版本号（研发期纪律）。
- renderer 只用语义 token，禁标准 Tailwind 色阶 / 硬编码颜色。
- electron 测试经 `node scripts/test.mjs`（ELECTRON_RUN_AS_NODE，ABI 149），不裸跑 vitest。
- 视觉定值以 `.omo/previews/2026-11-30-question-card-free-answer.html` 为准。

## Review Focus

- 存量 pending 卡（无 `multiSelect` 键）必须按单选渲染，且不再被默认选中。
- 无选项的问题必须能提交，但空文本不可提交。
- 已选后清空选择，按钮必须回到禁用态，且提交载荷不带 `selected`。
- `manual_action` / `tool_gate` 的答复正文不得因本次改动从「附言」变成「回答」。
- `multiSelect=true` 但没有 `options` 时必须人话报错，不能静默忽略。

---

### Task 1: 答复正文区分「回答」与「已选」

**Files:**
- Modify: `electron/src/main/task/human-answer-shared.ts`
- Modify: `electron/src/main/task/lifecycle-runs.ts:995-1025`
- Test: `electron/tests/task/human-answer-shared.test.ts`（新建）

**Interfaces:**
- Produces: `humanAnswerBody(title: string, answer: HumanAnswerInput, opts?: { hasOptions?: boolean }): string`
- Produces: `hasQuestionOptions(optionsJson: string | null): boolean`

- [ ] **Step 1: 写失败测试**

```ts
it('未选选项、只写文本 → 回答 + 未采用候选项', () => {
  expect(humanAnswerBody('旧 token 是否兼容', { text: '直接切' }, { hasOptions: true }))
    .toBe('【人工答复】「旧 token 是否兼容」\n回答：直接切（未采用候选项）');
});
it('无选项的纯文本 → 回答，不带后缀', () => {
  expect(humanAnswerBody('目标分支', { text: 'main' })).toBe('【人工答复】「目标分支」\n回答：main');
});
it('manual_action（completed + text）→ 仍是操作结果 + 附言', () => {
  expect(humanAnswerBody('执行脚本', { completed: true, text: '已完成迁移' }))
    .toContain('附言：已完成迁移');
});
```

- [ ] **Step 2: 跑测试看失败**
Run: `cd electron && node scripts/test.mjs tests/task/human-answer-shared.test.ts`
Expected: FAIL —— 现输出为「附言：…」。

- [ ] **Step 3: 实现**

`human-answer-shared.ts` 增加 `hasQuestionOptions`（解析 `optionsJson` 为非空数组）；`humanAnswerBody` 在三段式摘要里，当 `selected` 为空、`decision` / `completed` 均未定义、`text` 非空时输出 `回答：${text}${opts?.hasOptions ? '（未采用候选项）' : ''}`，否则保持原逻辑。

`lifecycle-runs.ts` 两处调用改为 `humanAnswerBody(req.title, answer, { hasOptions: hasQuestionOptions(req.optionsJson) })`。

- [ ] **Step 4: 跑测试看通过**
Run: `cd electron && node scripts/test.mjs tests/task/human-answer-shared.test.ts tests/task/lifecycle-runs-human.test.ts tests/hub/worker-answer-consume.test.ts`
Expected: 全 PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/task/human-answer-shared.ts electron/src/main/task/lifecycle-runs.ts electron/tests/task/human-answer-shared.test.ts
git commit -m "feat(task): 问题答复区分「已选」与用户自己的回答"
```

---

### Task 2: `request_human` 支持 multiSelect

**Files:**
- Modify: `electron/src/main/agent/tools/task-tools.ts`（schema 约 1000-1040 行；execute 约 1321 行；`requestHumanFromAgent` 约 456 行）
- Test: `electron/tests/agent/tools/task-tools-v2.test.ts`

**Interfaces:**
- Consumes: `requestHumanFromAgent` 既有签名。
- Produces: `requestHumanFromAgent(input & { multiSelect?: boolean })`，`multiSelect=true` 时 `payloadJson.question = { multiSelect: true }`。

- [ ] **Step 1: 写失败测试**

```ts
it('multiSelect=true → payloadJson.question.multiSelect', async () => {
  const res = JSON.parse(await tools.execute('request_human', { ...QUESTION, multiSelect: true }, ctx));
  const row = getHumanRequest(res.requestId)!;
  expect(JSON.parse(row.payloadJson!)).toEqual({ question: { multiSelect: true } });
});
it('multiSelect 无 options → 人话报错', async () => {
  await expect(tools.execute('request_human', { kind: 'question', title: 't', prompt: 'p', multiSelect: true }, ctx))
    .rejects.toThrow(/multiSelect/);
});
it('multiSelect 用于 manual_action → 报错', async () => { /* 同上，kind=manual_action + steps */ });
```

- [ ] **Step 2: 跑测试看失败**
Run: `cd electron && node scripts/test.mjs tests/agent/tools/task-tools-v2.test.ts`
Expected: FAIL —— 参数未定义 / payload 无该键。

- [ ] **Step 3: 实现**

schema 的 `properties` 增加 `multiSelect: { type: 'boolean', description: '（仅 kind=question 且带 options）允许人选多项；默认单选' }`；`request_human` 分支解析并做三处交叉校验（必须 question、必须有 options）；`requestHumanFromAgent` 把它并入 `payload.question`。工具描述补一句「人可以一个都不选、直接给出自己的答复」。

- [ ] **Step 4: 跑测试看通过**
Run: `cd electron && node scripts/test.mjs tests/agent/tools/task-tools-v2.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/tools/task-tools.ts electron/tests/agent/tools/task-tools-v2.test.ts
git commit -m "feat(agent): request_human 支持多选与自由作答"
```

---

### Task 3: 问题卡交互改造

**Files:**
- Modify: `renderer/src/components/im/HumanRequestPanel.tsx`（`QuestionBody` 534-606 行；文件头 `parse` 区）
- Test: `renderer/src/components/im/HumanRequestPanel.test.tsx`

**Interfaces:**
- Produces: `parseMultiSelect(row: HumanRequestRow): boolean`（模块内）
- 载荷不变：`answer(row.id, { selected?: string[]; text?: string })`

- [ ] **Step 1: 改失败测试**

替换既有「选项单选默认首项」用例，新增：
- 有选项默认未选、提交禁用
- 点选 → `selected:['keep']`
- 再点已选项 → 取消、提交禁用
- 已选后点「取消选择」→ 清空
- `payloadJson.question.multiSelect` → 勾两项 → `selected:['a','c']`；「清除全部」清空
- 有选项 + 只写文本 → `{ text }`（无 `selected`）
- 无选项 → 文本必填

- [ ] **Step 2: 跑测试看失败**
Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/HumanRequestPanel.test.tsx`
Expected: FAIL —— 默认选中首项、无提示行。

- [ ] **Step 3: 实现**

`QuestionBody` 用 `Set<string>`；提示行二态且放**动作区顶部**（卡体滚动，放选项下方会被滚出视口）；`canSubmit` 按有无选项分支；`aria-label="回答"`；多选方形标记（14px / 圆角 3.5px / accent 填充 + 白色对勾），单选圆点（14px / 选中 4px accent 描边）。

- [ ] **Step 4: 跑测试看通过**
Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/im/HumanRequestPanel.test.tsx`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/HumanRequestPanel.tsx renderer/src/components/im/HumanRequestPanel.test.tsx
git commit -m "feat(renderer): 问题卡支持单选/多选与自由作答"
```

---

### Task 4: 文档补注与全量验证

**Files:**
- Modify: `docs/specs/2026-11-13-task-human-loop-lifecycle-design.md` §5.3.1

- [ ] **Step 1: 在 §5.3.1 的 `HumanPayload` 下方补一段落地说明**（`multiSelect` 已落地；未选任何选项时答复正文为「回答：…（未采用候选项）」）。
- [ ] **Step 2: 全量。**

```bash
npx pnpm@9.0.0 typecheck
cd renderer && npx pnpm@9.0.0 vitest run
cd ../electron && node scripts/test.mjs
cd .. && npx pnpm@9.0.0 lint
```

- [ ] **Step 3: 真实 App 截图对照预览**（单选未选 / 已选 / 取消后 / 多选 / 无选项），按定值清单逐项核。
- [ ] **Step 4: 提交文档与截图结论。**
