# 技能上下文跨回合生效（A + C）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `@技能` 引用在后续回合仍然生效（会话重建按引用重放技能正文）；压缩摘要末尾给出被摘要移出上下文的技能引用清单。

**Architecture:** 复用 `context-expander` 的三来源技能定位，导出同步的 `expandSkillsForHistory`；`turn-reconstructor` 在会话重建的两个入口（owner 行 / steer 行）只重放 `skills` 子集（其余引用维持一次性）；`compaction` 的提示词加一条保留规则，写入摘要前在末尾追加确定性的技能清单。

**Tech Stack:** TypeScript（Electron 主进程 CommonJS）、better-sqlite3、vitest（经 `electron/scripts/test.mjs` 在 Electron 的 node 模式跑）、Node 24。

**Spec:** `docs/specs/2026-12-24-skill-context-persistence-design.md`（执行者须与计划一并阅读；设计里的「不变量」是硬约束）

## Global Constraints

- 中文注释 / 文档；Conventional Commits（`feat:` / `test:` / `docs:`）；特性提交**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（不裸 vitest / 裸 node——原生模块只认 Electron ABI 149）。
- 测试夹具按既有做法：`AP_USER_DATA_DIR` → 临时目录 + `runMigrations()` + `closeDb()`；技能夹具用**真实** `SKILL.md` 文件 + `setExpanderDeps({ skillRoots: [...] })`，并 `afterEach` `setExpanderDeps({})`（不 mock fs）。
- 不改 `context_json` 载荷形状、不动 IPC 通道、不动 renderer、不加数据库迁移。
- 非技能引用（files / folders / images / sessions）在任何重放路径都不得重放；`expandMessageContext` 的既有行为逐字不变。
- 每个任务：相关单测绿 + 手工 `npx eslint <改动的 test 文件>` 0 error（electron 的 lint 脚本只扫 `src/`）+ 一个任务一个 commit。
- 新 worktree 依赖与构建已就绪（`pnpm install` / `electron-rebuild` / `build` 全部 exit 0；`electron/dist` 存在）。若需重跑：`nvm use 24 && npx pnpm@9.0.0 build`（在 worktree 根）。

## Review Focus

第六条及以后是「规格隐含、但本计划主体测试未必覆盖」的输入类；每条都在下面某个任务的测试步骤里有对应锁。

1. **窗口边界**：被 `limitTurns` 挤出窗口、或 `covered_until` 之前的 `@技能` 行**不得**重放（Task 2 用 `limitTurns: 1` 与压缩游标用例锁定）。
2. **同一技能多行引用**：同一 slug 在窗口内被两行 @ → 两行都重放、内容一致（Task 2）。
3. **历史行 `context_json` 畸形**：非 JSON / `skills` 非数组 / 数组元素缺 slug → 不重放该行、不抛错、原文保留（Task 1 元素级跳过 + Task 2 已有的第 21 条锁仍绿）。
4. **steer 的 context 只含 files**：会话重建不得重放 files（原文）；resume 模式仍全量重放（Task 2 改写第 17 条时一并测）。
5. **按引用=当前内容**：SKILL.md 被改后旧行重放到**新**正文；被删后 `[skill 已不可用]` 占位（Task 1 两例 + Task 2 一例）。
6. **压缩清单边界**：`created_at === covered_until` 的 `@` 行算被摘要覆盖（`<=`）；无引用时 summary 逐字不变；连续压缩不叠加块（`append` 不读旧 summary，每次从 DB 重算——Task 4）。

---

### Task 1: `expandSkillsForHistory`（历史重放用的技能引用展开）

**Files:**
- Modify: `electron/src/main/im/context-expander.ts`
- Test: `electron/tests/im/context-expander.test.ts`

**Interfaces:**
- Consumes: 文件内既有 `resolveSkillMarkdown(slug)`、`isValidSkillSlug(slug)`、`SKILL_UNAVAILABLE`（`'[skill 已不可用]'`）、`logger`、`ExpandedSkillItem` 类型。
- Produces:
  ```ts
  export function expandSkillsForHistory(
    skills: ReadonlyArray<{ slug?: unknown; name?: unknown }>,
  ): ExpandedSkillItem[]
  ```
  返回项 `{ slug: string, name: string, body: string, dir?: string }`。命中：`name/body/dir` 取 `resolveSkillMarkdown` 的结果（当前 SKILL.md）；未命中：`{ slug, name: 引用里的 name 或回落 slug, body: '[skill 已不可用]' }`（**不带 `dir`**）+ `logger.warn('context-expander：skill 不可用，降级占位', { slug })`；`slug` 非字符串 / `isValidSkillSlug` 不过（空串、含 `..`、`/`、`\`）→ 跳过该项；`name` 非字符串或空串 → 回落 `slug`。**不要改 `expandMessageContext` 既有的 skills 循环**（行为逐字不变）。

- [ ] **Step 1: 写失败测试**（追加到 `tests/im/context-expander.test.ts`，复用文件顶部 `tmpRoot/skills/demo/SKILL.md` 夹具模式或新建 `skills/<name>/SKILL.md` 真实文件 + `setExpanderDeps({ skillRoots: [...] })`）

```ts
describe('expandSkillsForHistory（历史重放：按引用重新展开）', () => {
  it('命中：name/body 来自当前 SKILL.md，dir 为技能目录', () => {
    const out = expandSkillsForHistory([{ slug: 'demo', name: '旧名' }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ slug: 'demo', name: '<frontmatter name>', body: '<正文>' });
    expect(out[0]!.dir).toBe(path.join(skillRoot, 'demo'));
  });
  it('未命中：降级 [skill 已不可用]、不带 dir、name 回落引用展示名或 slug', () => {
    const out = expandSkillsForHistory([{ slug: 'ghost', name: '幽灵' }, { slug: 'ghost2' }]);
    expect(out[0]).toEqual({ slug: 'ghost', name: '幽灵', body: '[skill 已不可用]' });
    expect(out[1]).toEqual({ slug: 'ghost2', name: 'ghost2', body: '[skill 已不可用]' });
  });
  it('防御：非字符串 slug / 空串 / 含 .. 或路径分隔符 → 跳过；空数组 → []', () => {
    expect(expandSkillsForHistory([
      { slug: '../etc' }, { slug: 'a/b' }, { slug: 'a\\b' }, { slug: '' }, { slug: 42 }, null as never,
    ])).toEqual([]);
    expect(expandSkillsForHistory([])).toEqual([]);
  });
});
```
（把 `<frontmatter name>` / `<正文>` 换成夹具文件里的真实内容。）

- [ ] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/im/context-expander.test.ts` → Expected: FAIL（`expandSkillsForHistory is not a function`）。
- [ ] **Step 3: 实现** — 在 `context-expander.ts` 的 `expandMessageContext` 之前（`resolveSkillMarkdown` 之后）新增导出函数，循环体即 Interfaces 描述的规则（每条 `logger.warn` 一次，与既有 `expandMessageContext` 的占位告警同文案）。
- [ ] **Step 4: 跑测试确认通过**（整文件：`tests/im/context-expander.test.ts` 既有用例全绿）。
- [ ] **Step 5: Commit**：`feat: 历史重放用的技能引用展开 expandSkillsForHistory`

---

### Task 2: 重建器接入——后续回合按引用重放技能（owner 行 + steer 行）

**Files:**
- Modify: `electron/src/main/agent/turn-reconstructor.ts`
- Modify: `electron/tests/agent/turn-reconstructor.test.ts`

**Interfaces:**
- Consumes: `expandSkillsForHistory`（Task 1）；既有 `parseContextJson`、`renderTurnBody`、`isExpandedContext`。
- Produces: 无新导出。内部辅助（放在 `turn-reconstructor.ts` 靠近 `renderTurnBody` 使用处）：
  ```ts
  function renderSkillsReplay(body: string, refs: ReadonlyArray<{ slug?: unknown; name?: unknown }>): string {
    if (refs.length === 0) return body;
    const skills = expandSkillsForHistory(refs);
    if (skills.length === 0) return body;
    return renderTurnBody(body, { skills, files: [], images: [], droppedImages: [] });
  }
  ```

**改动点（三处代码 + 注释）：**

1. `rebuildSessionContext` 的 `for (const u of windowed)` 循环 `if (u.kind === 'owner')` 分支——把
   `messages.push({ role: 'user', content: u.row.body })` 改为：
   ```ts
   const parsed = parseContextJson(u.row.contextJson);
   const content =
     parsed && parsed.skills.length > 0 ? renderSkillsReplay(u.row.body, parsed.skills) : u.row.body;
   messages.push({ role: 'user', content });
   ```
   （后面的 `imageReplayTargets` 计算 / `parseReceiptContext` / `parseHandoffContext` 逻辑不动——回执行 / 交接行的 `context_json` 不是 MessageContext，`parseContextJson` 返回 null，不会被重放。）
2. `rebuildStreamMessages` 的 `case 'steer'` 的 `steerBody` 三元式改为：
   ```ts
   const steerBody =
     opts.expandSteerContext === true
       ? renderTurnBody(body, context)
       : context && context.skills.length > 0
         ? renderSkillsReplay(body, context.skills)
         : body;
   ```
   （`context.skills` 是 steer 到达时的展开快照；按 slug 走 `expandSkillsForHistory` **重新展开** → 取当前 SKILL.md 内容，与 owner 行同语义。files / images / folders / sessions 不重放。）
3. 注释更新： steer 分支上「session 后续回合重建仅原文（一次性注入，spec D2…）」的注释改成本条语义（「session 后续回合重建只重放 skills（按引用重展开）；其余引用仍一次性——spec 2026-12-24」）；`RebuiltSessionContext` 接口注释里「rebuildSessionContext 保持同步零 IO」改准为「同步、无 DB IO；窗口内被 @ 的 SKILL.md 会同步读（小文件、只读），图片仍延后到 applyRecentImageReplay」。

**测试（`tests/agent/turn-reconstructor.test.ts`）：**

- [ ] **Step 1: 改写第 17 条回归锁**（现为 `17. 同一 seed 两模式对照：session 重建 steer 仅原文；resume（rebuildTurn）同回合重放展开`）：
  - 夹具：写 `tmpRoot/skills/s/SKILL.md`（frontmatter `name: 技能名`，正文 `技能正文内容`）；`setExpanderDeps({ skillRoots: [path.join(tmpRoot, 'skills')] })`；结束时 `setExpanderDeps({})`。
  - steer 的 `context` 改为 `{ skills: [{ slug: 's', name: '技能名', body: '旧快照正文' }], files: [{ path: 'a.ts', content: '文件内容X' }], images: [], droppedImages: [] }`。
  - session 模式断言：supplement 存在；`content` 含 `<user-context>`、`<skill name="技能名">`、`技能正文内容`；**不含** `旧快照正文`（按引用重展开取当前文件）；**不含** `a.ts`（files 不重放）；`endsWith('补充说明 Z')`；`sess.messages` 整体不含 `<file `。
  - resume 模式断言（改前既有）：含 `<user-context>`、`技能正文内容`、`a.ts`（resume 全量重放 files）、`endsWith('补充说明 Z')`、`turn.steers` 仍 `[]`。
- [ ] **Step 2: 追加新用例**（同一文件；复用该文件既有的 `insertOwnerMessageWithCtx(body, contextJson, workspaceId?)` 辅助 :797 与 `setExpanderDeps` 夹具；新增一个 describe 或接在既有 context 组之后）：
  1. **owner 行 skills 重放**：`insertOwnerMessageWithCtx('帮我做 X', JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [] }))` → `rebuildSessionContext(SESSION_ID)` 的首条 user 内容 `toBe(renderTurnBody('帮我做 X', { skills: expandSkillsForHistory([{ slug: 's', name: '技能名' }]), files: [], images: [], droppedImages: [] }))`（与 live 同形；也可直接断言含 `<user-context>`、`<skill name="技能名">`、正文、`endsWith('帮我做 X')`）。
  2. **skills+files 只重放 skills**：`contextJson = JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [{ path: 'a.ts' }] })` → 内容含技能正文、不含 `a.ts` / `<file`。
  3. **仅 files → 逐字不变**：`contextJson = JSON.stringify({ skills: [], files: [{ path: 'a.ts' }] })` → 该条 user 内容 `toBe('帮我做 X')`（无 `<user-context>`）。
  4. **技能缺失**：`insertOwnerMessageWithCtx('帮我做 X', JSON.stringify({ skills: [{ slug: 'ghost', name: '幽灵' }], files: [] }))` → 内容含 `[skill 已不可用]`。
  5. **同一技能两行**：两行 owner 都带 `[{ slug: 's', name: '技能名' }]` → 两行内容都含 `技能正文内容`（逐行重放、一致）。
  6. **窗口边界**：两行带 skills 的 owner 行 + `rebuildSessionContext(SESSION_ID, { limitTurns: 1 })` → 只有最近一行带技能正文、更早一行是裸正文。
  7. **压缩游标**：先插一行带 skills 的 owner 行（`created_at` 早），再插 `session_compactions` 行（`summary: '旧摘要'`、`covered_until` ≥ 该行 `created_at`，用 `getDb().prepare('INSERT INTO session_compactions ...')`），再插第二行带 skills 的 owner 行 → 重建结果含 `[此前对话压缩摘要]` 头；第一行的技能正文**不出现**，第二行的出现。
  8. **steer 仅 files**：`__routeChunkToBufferForTest({ type:'steer', streamSessionId, body:'补充', context: { skills: [], files: [{path:'a.ts', content:'x'}], images: [], droppedImages: [] } })` → session 重建的 supplement `toBe('[用户中途补充] 补充')`（不带 `<user-context>`）。
- [ ] **Step 3: 跑**：`cd electron && node scripts/test.mjs tests/agent/turn-reconstructor.test.ts`（先看到新断言失败 → 实现 → 再全绿）。另跑 `tests/agent/turn-context.test.ts` 与 `tests/agent/session-context-reconstructor.test.ts` 确认无连带红。
- [ ] **Step 4: 实现三处改动**（见上）。
- [ ] **Step 5: 跑测试确认全绿** + `npx eslint tests/agent/turn-reconstructor.test.ts`。
- [ ] **Step 6: Commit**：`feat: 会话重建按引用重放 @技能（owner 行 + steer 行）`

---

### Task 3: C1 摘要提示词加「保留技能与流程约束」规则

**Files:**
- Modify: `electron/src/main/compaction/prompt.ts`
- Test: `electron/tests/compaction/prompt.test.ts`

**Interfaces:** 无新导出；`RULES_BLOCK` 从三条变四条。

- [ ] **Step 1: 写失败测试**（`tests/compaction/prompt.test.ts`，用文件里已有的 `parts()` 辅助）：断言 `system` 含 `loadSkill`、含 `流程规范`；并保留既有对三条旧规则的断言（terse / 精确路径 / 勿提及摘要过程）。
- [ ] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/compaction/prompt.test.ts`。
- [ ] **Step 3: 实现** —— 在 `RULES_BLOCK` 追加一条（放在「必须保留精确文件路径…」之后、「勿提及摘要过程…」之前）：
  ```
  - 若对话中加载过技能（形如 `<skill name="…">` 的块）或出现仍需生效的流程规范 / 检查清单，必须保留其名称与关键约束、步骤（完整指令可由模型调用 loadSkill 重新加载）。
  ```
- [ ] **Step 4: 跑测试确认全绿**。
- [ ] **Step 5: Commit**：`feat: 压缩摘要提示词要求保留已加载技能与仍生效的流程约束`

---

### Task 4: C2 压缩后的技能引用清单（收集 + 追加函数）

**Files:**
- Modify: `electron/src/main/compaction/service.ts`
- Test: `electron/tests/compaction/skill-refs.test.ts`（新文件）

**Interfaces:**
- Produces（`compaction/service.ts` 新导出）：
  ```ts
  export interface CompactedSkillRef { slug: string; name: string }
  export function collectCompactedSkillRefs(
    sessionId: string,
    coveredUntil: number,
    limit?: number,            // 缺省 12
  ): CompactedSkillRef[]      // 按时间正序（最早 → 最近）返回「最近 limit 条不重复技能」
  export function appendCompactedSkillRefs(summary: string, sessionId: string, coveredUntil: number): string
  ```
- `collectCompactedSkillRefs` 数据源（全部真实 DB 读；任何 JSON 解析失败 / 形状不符静默跳过、绝不抛）：
  1. `messages`：`SELECT context_json FROM messages WHERE session_id = ? AND created_at <= ? AND context_json IS NOT NULL ORDER BY created_at ASC` → `JSON.parse` → `skills` 为数组 → 取 `{ slug, name }`（slug 非空字符串才算，name 字符串缺省回落 slug），时间 = 行 `created_at`。
  2. `message_events`（steer）：`SELECT e.payload_json FROM message_events e JOIN messages m ON m.id = e.message_id WHERE m.session_id = ? AND e.event_type = 'steer' AND e.created_at <= ? ORDER BY e.created_at ASC, e.id ASC` → `payload.context.skills` 数组项同样取 `{ slug, name }`，时间 = 事件 `created_at`。
  - 合并全部 `{slug, name, ts}` → 以 slug 去重（保留**最近**一次的 name 与时间）→ 按最近时间倒序取前 `limit` 条 → 再反转成正序返回。
- `appendCompactedSkillRefs`：`refs = collectCompactedSkillRefs(...)`；`refs.length === 0` → 原样返回 `summary`；否则返回：
  ```ts
  `${summary}\n\n[压缩时移出上下文的技能引用] ${items}。这些技能已随被摘要的历史移出当前上下文，完整指令不在上下文中；若其中某项仍在本会话生效（如流程规范、检查清单），请再次 @ 该技能引用它，或调用 loadSkill 重新加载。`
  ```
  `items` = `refs.map(r => (r.name !== '' && r.name !== r.slug ? `${r.name}（${r.slug}）` : r.slug)).join('、')`。
  **不读旧 summary 里有没有块**（调用方只传 `generateCompaction` 的新摘要；每次从 DB 重算，连续压缩不叠加块）。

- [ ] **Step 1: 写失败测试**（新文件 `tests/compaction/skill-refs.test.ts`；夹具照 `tests/compaction/service.test.ts`：`AP_USER_DATA_DIR` 临时目录 + `runMigrations()` + `closeDb()`，真表 `insertSession` / `insertMessage`（支持 `contextJson`）/ 手插 `message_events` 行（列形状照 `events-repo.insertEvent`））：
  1. 无引用 → `collect` 返回 `[]`，`append` 原样返回 summary。
  2. owner 行 `contextJson = { skills: [{ slug: 'brainstorming', name: 'brainstorming' }], files: [] }` → `collect` 返回 `[{ slug:'brainstorming', name:'brainstorming' }]`；`append` 结果 **toContain** `[压缩时移出上下文的技能引用] brainstorming。` 与 `loadSkill`，且以 `\n\n` 接在原 summary 之后（`toBe('基础摘要\n\n[压缩时移出上下文的技能引用] brainstorming。这些技能已随…')` 的**逐字全文**断言按 Interfaces 文案写死）。
  3. steer 事件 `payload.context.skills = [{ slug: 's1', name: '技能一' }]` → 被收集；`items` 呈现为 `技能一（s1）`。
  4. 去重与上限：5 个不同 slug 的 owner 行 + `limit = 2` → 只返回最近 2 个、**正序**（早的那个在前）；同 slug 两行（旧 name `旧`、新 name `新`）→ 一条、name 取新。
  5. 时间边界：行 `created_at === coveredUntil` → 计入；`coveredUntil + 1` 的行（更晚）→ 不计入。
  6. 畸形 `context_json`（`'not json'`、`'{"skills":"x"}'`、`'{"skills":[{"slug":1}]}'`) → 不抛、被跳过。
- [ ] **Step 2: 跑测试确认失败**：`cd electron && node scripts/test.mjs tests/compaction/skill-refs.test.ts`。
- [ ] **Step 3: 实现**（`compaction/service.ts` 末尾新增两个导出；`service.ts` 已 import `getDb`）。
- [ ] **Step 4: 跑测试确认全绿** + `tests/compaction/service.test.ts` 仍绿。
- [ ] **Step 5: Commit**：`feat: 压缩时收集被摘要移出上下文的技能引用并追加到摘要末尾`

---

### Task 5: C2 接线——两处压缩写入点追加清单并回传

**Files:**
- Modify: `electron/src/main/agent/runtime-spawner.ts`（`handleCompactionRequestMsg`）
- Modify: `electron/src/main/im/session-service.ts`（`handleSessionCommand` 的 compact 分支）
- Test: `electron/tests/compaction/ipc-bridge.test.ts`、`electron/tests/im/session-command.test.ts`

**Interfaces:**
- Consumes: `appendCompactedSkillRefs(summary, sessionId, coveredUntil)`（Task 4）。
- 两个文件都从 `../compaction/service`（相对路径按各自文件）import 该函数。
- **Mock 同步（关键）**：`ipc-bridge.test.ts` 与 `session-command.test.ts` 都用 `vi.mock('../../src/main/compaction/service', () => ({ generateCompaction, upsertSessionCompaction, getSessionCompaction }))` 整体替换了模块——**两个工厂都要加上 `appendCompactedSkillRefs`**（`vi.hoisted` 一个 `appendRefsMock`，缺省 `(s: string) => s`；否则运行时 `appendCompactedSkillRefs is not a function`）。

**接线：**

- `runtime-spawner.ts` `handleCompactionRequestMsg` 的 try 块：
  ```ts
  const { summary } = await generateCompaction({ sessionId, conversation, instanceId });
  const finalSummary = appendCompactedSkillRefs(summary, sessionId, coveredUntil);
  upsertSessionCompaction(sessionId, finalSummary, coveredUntil);
  respond({ type: 'compaction:result', streamSessionId, ok: true, summary: finalSummary });
  ```
- `session-service.ts` compact 分支：`const coveredUntil = head[head.length - 1]!.createdAt;` 之后
  ```ts
  const finalSummary = appendCompactedSkillRefs(summary, input.sessionId, coveredUntil);
  upsertSessionCompaction(input.sessionId, finalSummary, coveredUntil);
  ```
  并把该分支里用到摘要正文的地方（ack 行 `body` 的统计行 + 空行 + 摘要）改用 `finalSummary`。

- [ ] **Step 1: 写失败接线测试**
  - `ipc-bridge.test.ts`：mock 工厂加 `appendCompactedSkillRefs: appendRefsMock`；`beforeEach` 里 `appendRefsMock.mockReset(); appendRefsMock.mockImplementation((s: string) => s)`（既有成功用例的 `summary` 断言不变）。新增一例：`appendRefsMock.mockReturnValueOnce('基础摘要\n[块]')` → 调 `handleCompactionRequestMsg(requestMsg, respondSpy, 'inst-1')` → `appendRefsMock` 被以 `('基础摘要', sessionId, coveredUntil)` 调用；`upsertMock` 与 `respond` 的 `summary` 都是 `'基础摘要\n[块]'`。
  - `session-command.test.ts`：同样在 `vi.mock('../../src/main/compaction/service', …)` 里补 `appendCompactedSkillRefs: appendRefsMock`（hoisted，缺省恒等）；新增一例：`appendRefsMock.mockReturnValueOnce('测试摘要\n[块]')` → `handleSessionCommand({ sessionId: 's1', command: 'compact' })` → `upsertSessionCompaction` 收到 `'测试摘要\n[块]'`、第三参 = `head` 末条 `createdAt`；`insertMessage` 的 ack `body` 含 `'测试摘要\n[块]'`。
- [ ] **Step 2: 跑测试确认失败**（`node scripts/test.mjs tests/compaction/ipc-bridge.test.ts tests/im/session-command.test.ts`）。
- [ ] **Step 3: 实现接线 + mock 同步**。
- [ ] **Step 4: 跑确认全绿**（两文件）+ `tests/im/commands-registry.test.ts` 仍绿。
- [ ] **Step 5: Commit**：`feat: 压缩写入点接入技能引用清单（压缩 IPC 与 /compact）`

---

### Task 6: 文档回填 + 消费面矩阵 + 全量门禁

**Files:**
- Modify: `docs/specs/2026-09-16-composer-context-system-design.md`（D2 行就地加注）
- Modify: `AGENTS.md`（「项目概述」末尾追加一条特性要点；文末「关键文档」可加设计与计划两行）
- Create: `.omo/feature-matrices/2026-12-24-skill-context-persistence.md`（gitignored；W1–W5）

- [ ] **Step 1: D2 行加注** — `2026-09-16-composer-context-system-design.md` 决策表 D2 行的「选择」格补一句：
  `（2026-12-24 修订：@技能 改为「本会话内有效」——当次运行内联展开 + 后续回合按引用重放 + 压缩后由摘要末尾的技能引用清单提醒重载，见 docs/specs/2026-12-24-skill-context-persistence-design.md；文件 / 文件夹 / 会话 / 图片引用仍一次性）`。
- [ ] **Step 2: AGENTS.md 加条目** — 在上一条特性（技能包安装通道…）之后追加一条 `- **技能上下文跨回合生效（2026-12-24，分支 feat/skill-context-persistence）**：…`（取舍一句话、改动点、测试与门禁数字（Step 4 跑完后回填）、已知限制）。
- [ ] **Step 3: 消费面矩阵 W1–W5**（`momo-feature-scope-rules`）— `.omo/feature-matrices/2026-12-24-skill-context-persistence.md`：
  - W1 三锚 grep（记命令与输出）：`grep -rn "context_json\|contextJson" electron/src renderer/src --include='*.ts' --include='*.tsx' | grep -v '\.test\.'`；
    `grep -rn "<user-context>\|renderTurnBody\|rebuildSessionContext" electron/src renderer/src …`；
    `grep -rn "session_compactions\|upsertSessionCompaction\|appendCompactedSkillRefs\|collectCompactedSkillRefs" electron/src …`。
  - 四类展示面（资源目录页 / 各选择器 / 命令与 @ 引用入口 / 各编辑器）逐类写「不改 + 理由」（本次不改界面：输入框 chip、`@` 菜单、资源库技能页语义不变）；
  - 列 = 对象生命周期（新建 / 存量 / builtin）：存量消息行（有 `context_json.skills`）→ A 生效；无技能引用行 → 不重放（不变量 1）；builtin 技能（如内建五册）与 custom/plugin 技能走同一 `resolveSkillMarkdown` 定位；
  - W3 反查差集（逐点裁定或写「差集为空」）；W4 八项门禁逐项回答；W5 回填每格证据（测试文件与用例名）。
- [ ] **Step 4: 全量门禁**（依次执行，不并行）：
  - `npx pnpm@9.0.0 build`（退 0）
  - `npx pnpm@9.0.0 typecheck`（退 0）
  - `npx pnpm@9.0.0 lint`（退 0）
  - `cd electron && node scripts/test.mjs`（期望：较改前 811 文件 / 9925 用例 → 新增 `tests/compaction/skill-refs.test.ts` 与若干用例；零失败；记下实际 `Test Files ... passed | skipped` 与 `Tests ...` 行）
  - `cd renderer && npx pnpm@9.0.0 vitest run`（期望 316 文件 / 5300 用例全绿——本分支不涉及 renderer）
  - 手工 eslint 改动的 electron 测试文件（`npx eslint tests/...`）0 error / 0 warning
  - 真实库只读核对不写入（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?mode=ro' "SELECT count(*) FROM workspaces"` 前后一致即可；不依赖 mtime）
- [ ] **Step 5: 文档回填 + Commit**：把 Step 4 的实际数字写进 AGENTS.md 条目与矩阵 W5；commit `docs: 技能上下文跨回合生效（A + C）文档与消费面矩阵`（矩阵 gitignored 不入库）。
- [ ] **Step 6: 交给控制者**：汇报每个任务的提交 hash、门禁数字、任何偏离计划之处。

---

## 自审（写计划时已做）

- **规格覆盖**：设计 §4（A：helper + owner + steer + 窗口/游标）→ Task 1/2；§5.1（C1）→ Task 3；§5.2（C2 两函数两接线点）→ Task 4/5；§7 测试 → 各任务测试步骤 + Task 6 门禁；§8 文档 → Task 6。无缺口。
- **步骤粒度**：每步一个可判定动作；代码步骤给了签名/文案全文；未写函数体（由实现者写）。
- **类型一致**：`expandSkillsForHistory` 签名在 Task 1 定义、Task 2 消费；`collectCompactedSkillRefs` / `appendCompactedSkillRefs` 签名在 Task 4 定义、Task 5 消费；`CompactedSkillRef` 字段 `slug/name` 一致。
- **Review Focus**：6 条各在 Task 2（1/2/4/5 部分）、Task 4（6）有锁；第 3 条靠 Task 1 防御 + 现有第 21 条锁。
- **比例**：计划约为设计的 1.2 倍，无代码转抄。

## 执行期修订

（执行中偏离处记在这里。）

### Task 2 修订

- 用例 17 的 resume 半边断言用的是 `旧快照正文`（resume 的 steer 重放走的是 payload 快照，不是当前文件内容）；session 半边（按引用重新展开）才断言 `技能正文内容`。
- 用例 31（窗口边界）按 `limitTurns: 1` 的整行裁剪断言——窗口外的 @ 技能行整行出局、只剩 1 条 user 消息（不是「行还在但裸正文」）；这与 `rebuildSessionContext` 窗口裁剪的既有语义一致。
- 设计 §4.2「缓存（实现注）」的 per-rebuild slug 缓存未实现、已接受（同一技能在窗口内多行引用时重复读文件，成本可忽略；行为不变）。

### Task 4 修订

- 同毫秒并列的技能引用顺序未约定（`created_at` 相同的多条按 SQL 返回序；测试按集合断言，不钉死并列次序）。
- 新增用例在独立文件 `electron/tests/compaction/skill-refs.test.ts`（8 条，未加进 `service.test.ts`）。

### Task 5 修订

- `electron/tests/im/commands-registry.test.ts` 的同款 `compaction/service` mock 工厂也补了 `appendCompactedSkillRefs: (s: string) => s`（本任务顺手，Controller ruling；该文件不在计划列出的两处 mock 同步清单里）。

### 提交范围

- `74a2947c^..1b2ff232` 为任务 1–5 的产品 / 测试代码提交（5 个 `feat:`）；其后 `test:` / `docs:` 提交为 Task 6 的收尾（测试 mock 清理、文档回填）。

### 终审修复波（2026-12-24）

- **预算感知截断**（Important 1，真实缺陷）：`appendCompactedSkillRefs(summary, sessionId, coveredUntil)` 先构造清单块；无引用原样返回 summary；有引用按 `baseBudget = Math.max(0, COMPACTION_SUMMARY_MAX_LEN - '\n\n'.length - block.length)` 截 LLM 摘要正文尾部，返回 `${base}\n\n${block}`——结果长度 ≤ 4,000 且清单块整块保留（不再被 `upsertSessionCompaction` 的 `summary.slice(0, COMPACTION_SUMMARY_MAX_LEN)` 截掉或截半，守住「现场摘要与落库摘要同文」）；`upsertSessionCompaction` 的 slice 不动（对 append 产物成为 no-op）。
- **新增回归锁**（`electron/tests/compaction/skill-refs.test.ts`，文件 8 → 12 条，新增 4 条）：① `4000 字摘要 + 技能引用 → 结果 ≤ 4000、截摘要正文尾部、清单块整块保留`；② `真往返：追加后的 finalSummary 落库后与 getSessionCompaction 逐字相等（含完整块）`（真实 SQLite + `upsertSessionCompaction` / `getSessionCompaction`）；③ `无引用 + 4000 字摘要 → 逐字返回原摘要（不截断）`；④ `limit 非有限值（NaN / Infinity）→ 回落默认 12 条`。
- **`limit=NaN` 守卫**（顺手）：`collectCompactedSkillRefs` 先过 `Number.isFinite(limit)`，否则回落默认 12（不让 `Math.max(0, Math.floor(NaN))` → `slice(0, NaN)` 静默清空）。
- **T3 正则收紧**（顺手）：`electron/tests/compaction/prompt.test.ts` 的 `expect(system).toMatch(/<skill name="…">|技能/)` 改为 `expect(system).toContain('<skill name="…">')`（精确断言 C1 规则里的技能块形态，不再被「技能」二字兜底）。
- **文档订正**（仅措辞）：① 提交范围 `74a2947c..1b2ff232` → `74a2947c^..1b2ff232`（AGENTS.md + 本计划 + 矩阵两处统一）；② 「不进 UI 聊天文本」→「不进对话气泡正文（只在压缩摘要里；`/compact` 确认卡的摘要折叠区可展开看到）」（AGENTS.md 与本设计 §9）；③ 门禁取数措辞「在 `73bc233d` + 文档改动的工作区上取数」→「在 `73bc233d` 上取数（其后只有文档提交）」（AGENTS.md）；④ 矩阵 W4 第 8 项对 builtin 场景的措辞对齐 W5 实际句子「同一路径已验证（单源）；独立 builtin 场景标『待验证（单源读码 + 真机可补）』」；设计 §5.2 加预算规则注、§7 复现夹具加未产出注；矩阵 W5 为本波回归锁补证据行。
- **本波验证口径**：只跑聚焦测试（`skill-refs.test.ts` / `service.test.ts` / `ipc-bridge.test.ts` / `session-command.test.ts` / `prompt.test.ts`，5 文件 / 67 用例全过）+ `npx pnpm@9.0.0 typecheck` + 改动测试文件 `npx eslint`（0 error / 0 warning）；**未重跑全量门禁**（上述门禁数字仍是 `73bc233d` 的取数；下次全量应见 `skill-refs.test.ts` 由 8 → 12 条、electron 总计 +4 用例）。
