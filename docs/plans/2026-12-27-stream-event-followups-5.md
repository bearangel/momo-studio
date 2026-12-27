# 流式事件批次增量聚合——第五批：13 条候选一次过清理与生产端聚合快照实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把第四批收尾时开着的 13 条候选一次处理完：测试锁边角 6 条、文档措辞 2 条、提交 scope 约定 1 条、主修复遗留 3 条（`<secrecy>` 增量剥离、主进程 `isTerminal`、断网检测扫描），以及第 13 条「打开含巨型消息的会话仍一次拉回全部事件」按方案 A 落地——生产端镜像聚合器产出可续流快照、巨型消息只发快照不发事件、渲染层导入后续流与懒拉展开。

**Architecture:** 渲染层折叠仍是唯一聚合真相源。主进程新增镜像聚合器（`electron/src/main/im/stream-snapshot.ts`），把事件流折成与渲染层内部字段一一对应的可 JSON 序列化状态；`session:getMessages` / `loadOlder` 对原始事件数 > `FULL_EVENTS_PER_MESSAGE_CAP` 的消息只发 `streamSnapshots`、不发 `eventsByMessage`。渲染层用 `createStreamAggregatorFromState` 原样导入状态，`hydrateFromSnapshot` 按 `coveredThroughSeq` 合并先到尾部，`applyEventBatch` 走快照基线续推；展开 thinking / 工具结果经新 IPC `session:getMessageEvents` 懒拉事件后走既有展开。其余 12 条是相互独立的小改（测试锁、文档、三个遗留修复）。

**Tech Stack:** Electron 44 / Node 24（CommonJS 主进程）、React + Zustand + Vitest 3（renderer jsdom）、TypeScript strict、better-sqlite3、Electron 二进制 node 模式测试（`electron/scripts/test.mjs`）。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 附录 G（及它引用的 §4、附录 C–F）

## Global Constraints

- 基线：分支 `fix/stream-event-followups-5`（从 `main@5dc33686` 起，alpha.107）；renderer 基线 338 文件 / 5677 用例、electron 846 文件 / 10637 用例（1 已知环境失败 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`、3 文件 / 20 用例平台跳过；已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts` 单跑判别）。
- **TDD 与变异自证**：行为改动先写失败测试、确认红再实现；每个新锁 / 改动的回归锁都要在实现者报告里附变异自证——改坏哪一行（或临时把实现退化成旧写法）→ 哪些用例红（逐条点名）→ `git checkout -- <产品文件>` 恢复 → 复跑全绿。改完核对 `git status --short` 无变异残留。先坐实旧实现的不足（新测试的必要性），再证明新测试有牙。
- Node 24：每条命令前 `source ~/.nvm/nvm.sh && nvm use 24`。renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；electron 测试 `cd electron && node scripts/test.mjs <文件>`（不要用裸 `vitest` / 裸 `node`——原生模块是 Electron ABI）。根目录类型检查 `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`；electron 的 lint 只扫 `src/`，改动的 electron 测试文件手工 `npx pnpm@9.0.0 exec eslint <文件>` 0 errors / 0 warnings。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（非空断言 `!` 允许）；中文注释、中文错误文案；Conventional Commits 每提交单一类型，**不动版本号**。本批起测试提交 scope 统一 `test(renderer)` / `test(electron)`（不新增 `test(stream)`），文档 `docs`。
- 只在本 worktree 工作（`/Users/stbearangel/.local/share/opencode/worktree/453468/fix/stream-event-batch-incremental`）；**不要**动主检出 `/Users/stbearangel/dev/AiProject/moo-studio`（负责人 dev 实例在跑）。测试不得写真实库/真实钥匙串/真实家目录；全量门禁前后做 `immutable` 只读核对。
- 范围：`electron/src/main/storage/messages/event-compaction.ts`、`electron/src/main/im/export-aggregator.ts` 零改动；`buildEventsByMessage` 既有行为与签名不变；不加迁移、不改压缩算法与 wire 截断预算；不改 `electron/scripts/import-cycle-scan.mjs` 基线，新模块不得新增导入环成员或环内边；不改 UI 布局 / 样式。
- 主进程镜像模块 `electron/src/main/im/stream-snapshot.ts` 只依赖 `events-repo` 的类型、`event-projection` 的 `THINKING_TRUNCATED_SEQ`（不写字面量）与 `agent/tools/todo-types` 的类型——不得 import `hub/index` / `router-bootstrap` 等重模块。
- 每任务完成即提交（按任务内步骤的 scope），提交后核对提交只含本任务列出的文件与 `git status --short` 干净。

## Review Focus

1. **快照续流竞态**：实时批次先于快照响应到达（尾部重放）、快照已覆盖的重复批（丢弃）、批内乱序新事件（按 seq 排序）、`hydrateFromEvents` 清掉旧快照基线、`reset()` 清两张模块表——任何一条错了都会丢事件或重复计数。→ Task 7 的 `stream.store` 快照套件与 `session.store` 重载用例。
2. **游程锚点 vs 原始最大 seq**：终态巨型快照若取压缩后游程锚点当 `coveredThroughSeq`，旧日志里锚点之后已被快照覆盖的 delta 事件会被当尾部重放、正文 / thinking 重复；消息从普通事件路径长成巨型后 `reloadMessages` 是必现路径。→ Task 6 的「末尾是 delta 游程」用例 + Task 7 的「旧日志不重放已覆盖事件」用例。
3. **`</secrecy` + `>` 跨批切开与 secrecy 边界**：闭标签长 10、内部态尾窗必须留 9 个字符；叠加嵌套、未闭合、杂散闭标签、开标签跨批切开、多块连续，增量剥离必须与 `stripHiddenContext(全文)` 在每个中间前缀都逐字符相等。→ Task 1 差分模糊锁 + Task 5 契约语料（prefix 末含 `</secrecy`、suffix 为 `>` 的续流）。
4. **快照消息的展开懒拉**：快照水合消息没有折叠日志，点展开必须先 `getMessageEvents` → `hydrateFromEvents` → 再 `expandThinking` / `expandToolResults`；失败保留预览可重试；`ToolCallChip` 不传 fallbackBody 时正文回退不丢；非快照消息不得多调新通道。→ Task 7 的两个组件用例。
5. **新旧线协议互斥与旧函数不变**：巨型消息 `eventsByMessage` 无 key 且 `streamSnapshots` 有 key，非巨型只走旧路；`buildEventsByMessage`（旧函数）对巨型仍返回事件（既有测试零改动）；handler 响应里 `streamSnapshots` 为空时不得出现该 key（既有 `toEqual` 契约）。→ Task 6 的 `events-pruning` 新套件与 `session.ipc.handlers` 巨型/非巨型用例。
6. **快照状态 JSON 边界**：`undefined` 可选字段（`streamError` / `thinkingFullChars` / 段上的 `resultTruncated` 等）在 JSON 往返后不得变成显式 `null` 或丢语义；Map 用 `[key, value][]` 保插入序；主进程状态导入渲染层后的 `snapshot()` 必须与从头 push **整对象深相等**（含 `events` 时间线）。→ Task 5 的契约锁 1–4。

---

### Task 1: 渲染层 `<secrecy>` 增量剥离

**Files:**
- Modify: `renderer/src/lib/text-hygiene.ts`（新增导出 `HiddenContextStripper`；`stripHiddenContext` 原样保留）
- Modify: `renderer/src/lib/stream-aggregator.ts`（段元数据 + 平铺正文改增量剥离；不再 import `stripHiddenContext`）
- Test: `renderer/src/lib/text-hygiene.test.ts`、`renderer/src/lib/stream-aggregator.test.ts`

**Interfaces:**
- Consumes: 无（Task 5 后续会 import `HiddenContextStripper` 重建状态）。
- Produces:
  - `export class HiddenContextStripper { constructor(text?: string); append(delta: string): void; value(): string }`（`renderer/src/lib/text-hygiene.ts`）
  - `SegmentMeta` 增加 `stripper: HiddenContextStripper | null`；聚合器平铺正文增加 `textStripper` / `textStripped`（内部字段，不导出）。
  - 语义：任意 `deltas: string[]` 的任意前缀 `k`，`let s = new HiddenContextStripper(); deltas[0..k-1].forEach(d => s.append(d)); s.value() === stripHiddenContext(deltas[0..k-1].join(''))`。

#### 状态机（`renderer/src/lib/text-hygiene.ts`）

- [ ] **Step 1: 先写失败测试**（`renderer/src/lib/text-hygiene.test.ts` 新 `describe('HiddenContextStripper 增量剥离')`）：
  - 定向用例：纯可见文本；完整块 `可见<secrecy>隐藏</secrecy>后续`；未闭合尾段 `结尾<secrecy>未闭合`；多块连续；嵌套 `<secrecy><secrecy>x</secrecy>y`；杂散闭标签 `a</secrecy>b` 原样保留；开标签逐位置切开（`<secrecy>` 的每个切点分两批喂）；闭标签逐位置切开（**尤其 `</secrecy` + `>` 这一刀**，内部态尾窗 9 不被截断）；空串 `append('')` 不改值；构造器传全文后继续 `append`。
  - 每个定向用例都对**每个中间前缀**断言 `s.value() === stripHiddenContext(拼接前缀)`。
  - 确定性差分（`mulberry32`，种子 1、7、42，各 200 个随机序列）：片段池含 `'甲'`, `'乙'`, `'可见'`, `'续写'`, `'<secrecy>'`, `'</secrecy>'`, `'<sec'`, `'re'`, `'cy>'`, `'</secrecy'`, `'>'`, `'<secrecy>x</secrecy>'`, `'<'`, `'</'`, `'</sec'`；每序列 1–6 批随机拼 1–3 片段，逐批断言 `value()` 与全文参照相等。
  - 运行：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/text-hygiene.test.ts` → FAIL（`HiddenContextStripper` 未定义）。
- [ ] **Step 2: 实现** `HiddenContextStripper`：
  - 常量：`OPEN = '<secrecy>'`（长 9，外部态待定后缀最多留 `OPEN.length - 1 = 8`）、`CLOSE = '</secrecy>'`（长 10，内部态尾串最多留 `CLOSE.length - 1 = 9`——**不能写 8**）。
  - 字段：`out: string`、`pending: string`（外部态待定后缀）、`inside: boolean`、`carry: string`（内部态尾串）、`cached: string | null`（`value()` 缓存，`append` 有非空输入即置 `null`）。
  - `append(delta)`：空串直接返回；置 `cached = null`；若 `inside`，把 `carry + delta` 找第一个 `CLOSE`：未找到则 `carry = buf.length > 9 ? buf.slice(-9) : buf` 后返回；找到则 `inside = false`、`carry = ''`，对 `closeAt + CLOSE.length` 之后的余串按外部态继续处理。若不在 `inside`，直接按外部态处理。
  - 外部态处理（循环）：`buf = pending + input; pending = ''`；循环找第一个 `OPEN`：没有则跳出；有则 `out += buf.slice(0, openAt)`，`rest = buf.slice(openAt + OPEN.length)`，在 `rest` 找第一个 `CLOSE`：没有则 `inside = true; carry = rest.length > 9 ? rest.slice(-9) : rest; return`；有则把 `buf` 置为 `rest.slice(closeAt + CLOSE.length)` 继续循环。跳出循环后取 `buf` 的最长真后缀 `s`（长度 ≤ 8）使 `OPEN.startsWith(s)`，`out += buf.slice(0, buf.length - s.length)`，`pending = s`。
  - `value()`：缓存为 `inside ? out : out + pending`（外部态 `pending` 只是未完成的标签前缀，未完整开标签不剥离、属可见文本；内部态 carry 是隐藏内容不输出）。
- [ ] **Step 3: 改聚合器**（`renderer/src/lib/stream-aggregator.ts`）：
  - import 从 `stripHiddenContext` 改 `HiddenContextStripper`。
  - `SegmentMeta`：`hasHiddenTag`、`tail` 保留；`stripper: HiddenContextStripper | null` 替代「无状态重跑」；保留 `stripped: string | null` 缓存。`pushSegment` 初始 `{ exposed:false, hasHiddenTag:false, tail:'', stripper:null, stripped:null }`。
  - `segForWrite` 克隆元数据时携带 `hasHiddenTag`、`tail`、`stripper`（旧 meta 随即被替换、对象无其他引用），`stripped: null`、`exposed:false`。
  - `noteTextSegmentDelta(i, delta)`（调用时 `seg.text` 已包含本次 delta）：
    ```ts
    const meta = this.meta[i]!;
    if (meta.hasHiddenTag) {
      meta.stripper!.append(delta);
    } else if (windowHasOpenTag(meta.tail, delta)) {
      meta.hasHiddenTag = true;
      const seg = this.segs[i];
      meta.stripper = new HiddenContextStripper(seg !== undefined && seg.kind === 'text' ? seg.text : delta);
    }
    meta.tail = nextTail(meta.tail, delta);
    meta.stripped = null;
    ```
  - 平铺正文：字段 `textStripper: HiddenContextStripper | null = null`、`textStripped: string | null = null`；`text_delta` 分支在 `this.text += p.delta` 后：已有 `textHasHiddenTag` → `this.textStripper!.append(p.delta)`；否则 `windowHasOpenTag(this.textTail, p.delta)` 命中 → `textHasHiddenTag = true; textStripper = new HiddenContextStripper(this.text)`；再更新 tail 并 `textStripped = null`。
  - `projectSegment` 文本分支：`if (!meta.hasHiddenTag) return seg;` 后 `let stripped = meta.stripped; if (stripped === null) { stripped = meta.stripper!.value(); meta.stripped = stripped; }`，`stripped !== seg.text` 时返回 `{ ...seg, text: stripped }`。
  - `snapshot()`：`const text = !this.textHasHiddenTag ? this.text : (this.textStripped ??= this.textStripper!.value());`。
  - 不改 `stripHiddenContext` 本体、不改 `windowHasOpenTag` / `nextTail` 语义、不改任何其他聚合规则。
- [ ] **Step 4: 聚合器锁**（`renderer/src/lib/stream-aggregator.test.ts`）：
  - 新用例「含开标签的正文续批后快照不再调用 `stripHiddenContext`（读增量结果缓存）」：`vi.mocked(stripHiddenContext).mockClear()`；push `'可见<secrecy>隐藏'` → `snapshot()` 文本 `'可见'`；push `'续写</secrecy>还在'` → `snapshot()` 文本 `'可见续写还在'`；断言 `stripHiddenContext` **不被调用**（不要在本用例里调 `golden()`——它会调用被 mock 的真实函数；用字面期望）。
  - 新用例「闭标签被切成 `</secrecy` + `>`：快照仍剥离」：push `'甲<secrecy>隐</secrecy'` → 快照 `'甲'`；push `'>乙'` → 快照 `'甲乙'`；segments[0].text `'甲乙'`；`stripHiddenContext` 不被调用；并对照同文本一次 `aggregateEvents` 的 `text` / `segments` 深度相等。
  - 既有随机差分（黄金参照 `legacyAggregateEvents`）与全部旧用例必须保持全绿。
  - 运行：`cd renderer && npx pnpm@9.0.0 vitest run src/lib/text-hygiene.test.ts src/lib/stream-aggregator.test.ts` → PASS。
- [ ] **Step 5: 变异自证**（报告里记录输出）：
  - M1 把内部态尾窗 9 改回 8 → `HiddenContextStripper` 的 `</secrecy`+`>` 定向用例与聚合器闭标签切分用例红；恢复。
  - M2 把 `projectSegment` / 平铺 `snapshot` 退化成 `stripHiddenContext(全文)` 重跑 → 两个「不调用 stripHiddenContext」用例红 + 工作锁断言红；恢复。
  - 恢复后复跑两个文件全绿、`git status --short` 只剩本任务改动。
- [ ] **Step 6: 提交**：`test(renderer)`/`fix(renderer)` 按仓库惯例——本任务是行为优化，用 `fix(renderer): <secrecy 增量剥离>`（一个提交包含两个源码文件与两个测试文件；若实现者拆两提交，测试提交 scope 用 `test(renderer)`）。

---

### Task 2: 主进程 `isTerminal` 改为按最终状态判定

**Files:**
- Modify: `electron/src/main/storage/messages/event-projection.ts`（只改 `isTerminal`）
- Test: `electron/tests/storage/event-projection.test.ts`

**Interfaces:**
- Consumes: `MessageEventRow` 类型。
- Produces: `isTerminal(events)` 新语义（内部函数，不导出）——最终状态 ∈ {done, failed, aborted} 才 true；与渲染层 `aggregateEvents` 的 status 收敛口径一致。

- [ ] **Step 1: 先写失败测试**（`electron/tests/storage/event-projection.test.ts` 加在 `truncateThinkingForWire` / `truncateToolResultsForWire` describe 里）：
  - 「恢复续流（final{done} 后 status_change{streaming}）：不截断 thinking、不截断工具结果、不加 marker」：事件 = 超预算 `thinking_delta`、超预算 `tool_call_result`（带 callId/success）、`final{status:'done'}`、`status_change{status:'streaming'}`、后续 `text_delta`；断言 `truncateThinkingForWire(events) === events`（同一引用）、`truncateToolResultsForWire(events) === events`。
  - 「终态后翻回 streaming 又再终态（status_change{done}）：仍截断」：同上但末尾再 `status_change{status:'done'}` → thinking 截断 + marker、tool 结果截断标志。
  - 「未知 final status 不覆盖之前状态（与聚合器收敛一致）」：`status_change{streaming}` 后 `final{status:'weird-status'}` → 不终态、不截断；`status_change{done}` 后 `final{status:'weird-status'}` → 终态、截断（旧实现会同时把前者当终态，前一条红）。
  - 既有旧形状 `final{}` → done 终态用例保持通过。
  - 运行：`cd electron && node scripts/test.mjs tests/storage/event-projection.test.ts` → 新用例 FAIL、旧用例 PASS。
- [ ] **Step 2: 实现** `isTerminal`：
  ```ts
  function isTerminal(events: MessageEventRow[]): boolean {
    let status = 'streaming';
    for (const ev of events) {
      if (ev.eventType !== 'status_change' && ev.eventType !== 'final') continue;
      const next = ev.payload.status;
      if (next === 'streaming' || next === 'done' || next === 'failed' || next === 'aborted') {
        status = next;
      } else if (ev.eventType === 'final' && next === undefined) {
        status = 'done';
      }
    }
    return status === 'done' || status === 'failed' || status === 'aborted';
  }
  ```
  注释写准：与 renderer aggregateEvents 的 status 收敛口径一致（旧形状 final 无 status = done；未知状态忽略；软续期 budget_exhausted 的底层仍是 done/failed，不影响终态判定）；不再「遇第一个终态即返回」。
- [ ] **Step 3: 运行**同一文件 → PASS。
- [ ] **Step 4: 变异自证**：把 `isTerminal` 临时换回旧实现（遇第一个终态即 true）→ 至少「恢复续流不截断 thinking / 工具结果」「未知 status」用例红；恢复后全绿；`git status --short` 只含本任务两文件。
- [ ] **Step 5: 提交**：`fix(electron)`（或按本批约定 `fix(stream)`? 本批统一 `test(...)` 只约测试提交；产品修复用 `fix(electron): isTerminal 按最终状态判定`）。一个提交。

---

### Task 3: 断网检测扫描收敛（跳过已置位批次 + tag 只认头部）

**Files:**
- Modify: `renderer/src/stores/stream.store.ts`（常量 / `detectNetBlocked` / `applyEventBatch` 的 `get`）
- Test: `renderer/src/stores/stream.store.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces: 无新导出；行为：`netBlockedSeen` 已 true 时 `applyEventBatch` 不再做断网扫描；tag 只匹配生产头部形态 `^exit_code: [^\n]*\n\nsandbox: (?:seatbelt|bwrap)\/net-off`（`sandbox: seatbelt/net-off/fdw/open` 等带后缀形态照匹配）。

- [ ] **Step 1: 先写失败测试**（`renderer/src/stores/stream.store.test.ts` 的 `net-off` describe 内）：
  - 「已置位后跳过扫描」：`vi.spyOn(RegExp.prototype, 'test')`（`try/finally` 里 `mockRestore`）；先 `applyEventBatch([bashResult(1, bashOutput(TAG_BWRAP, 'Error: listen EPERM 0.0.0.0:3000'))])` 断言 `netBlockedSeen === true`；`testSpy.mockClear()`；再 `applyEventBatch([bashResult(2, bashOutput(TAG_BWRAP, 'Error: listen EPERM 0.0.0.0:3000'))])`；断言 `testSpy` **未被调用**且 `netBlockedSeen` 仍 true。
  - 「正文深处伪造 tag 不触发」：result = `'exit_code: 1\n\nsandbox: bwrap/net-on\n\nstdout:\n' + 'x'.repeat(5000) + '\nError: listen EPERM\nsandbox: bwrap/net-off\n'` → `applyEventBatch` 后 `netBlockedSeen === false`（旧实现在全文找到 tag 会置 true）。
  - 「头部标签带 `/fdw/open` 后缀仍匹配」：`bashOutput('sandbox: seatbelt/net-off/fdw/open', 'Error: listen EPERM 0.0.0.0:5173')` → 置 true。
  - 既有矩阵（四签名 × tag 有无、net-on、无签名、text_delta、一次性、reset 不清、hydrate 不检测、mirror 豁免）全部保持通过。
  - 运行：`cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts` → 新用例 FAIL。
- [ ] **Step 2: 实现**：
  - 常量改为：
    ```ts
    // 生产契约（shell-tools / shell-background）：结果以 exit_code 行 + 空行 + sandbox 行开头；
    // 只认头部，避免对巨型 stdout 全文跑找不到匹配的正则。
    const SANDBOX_NET_OFF_HEADER = /^exit_code: [^\n]*\n\nsandbox: (?:seatbelt|bwrap)\/net-off/;
    ```
    `detectNetBlocked(resultText)`：`SANDBOX_NET_OFF_HEADER.test(resultText) && NET_BLOCKED_SIGNATURES.some((re) => re.test(resultText))`。
  - `create<StreamStoreState>((set, get) => ({`；`const netBlocked = !get().netBlockedSeen && batch.some((e) => e.eventType === 'tool_call_result' && e.payload.mirror !== true && typeof e.payload.result === 'string' && detectNetBlocked(e.payload.result));`
  - 其余检测语义（仅实时批次、仅 `tool_call_result`、mirror 豁免、只置不清、reset 不清）不变。
- [ ] **Step 3: 运行**同一文件 → PASS。
- [ ] **Step 4: 变异自证**：M1 去掉 `!get().netBlockedSeen` → 「已置位后跳过扫描」红；M2 把 `SANDBOX_NET_OFF_HEADER` 换回旧的全文 `SANDBOX_NET_OFF_TAG` → 「正文深处伪造 tag」红；分别恢复并复跑全绿。
- [ ] **Step 5: 提交**：`fix(renderer): 断网检测跳过已置位批次并只认头部 tag`（一个提交）。

---

### Task 4: 测试锁边角、文档措辞与提交 scope

**Files:**
- Modify: `electron/tests/testing-boundary-lock.test.ts`
- Modify: `renderer/src/testing-modules-lock.test.ts`
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（F.1 目标句、F.2 ④ (c) 行）
- Modify: `AGENTS.md`（架构关键点约定句，第 88 行的 stream 条目）
- Modify: `docs/dev/testing.md`（提交 scope 约定）
- Test: 两个锁文件自身

**Interfaces:**
- Consumes: 无。
- Produces: 无产品接口。

- [ ] **Step 1: electron 锁（`electron/tests/testing-boundary-lock.test.ts`）**
  - 文件头：补「（`.js` / `.cjs` 夹具脚本同理）」与「相对路径字符串字面量解析进 `tests/` 同禁（覆盖 fork / spawn 等）」。
  - `SPECIFIER_RE` 的 require 一支改 `\brequire\s*(?:\.\s*resolve\s*)?\(\s*`；盲区注释删掉 `require.resolve`。
  - 新增：
    ```ts
    /** 相对路径字符串字面量（含单 / 双引号与无反引号模板串；用于 fork / spawn / path.join 等以字符串传路径的形态）。
     *  按文本匹配；已知盲区：拼接/变量拼出的路径、故意改成绝对路径的写法；注释里带引号的相对路径会命中（方向安全）。 */
    const RELATIVE_PATH_LITERAL_RE = /(['"`])(\.\.?\/[^'"`\n]*)\1/g;

    function relativePathLiteralsOf(src: string): string[] {
      const out: string[] = [];
      for (let m = RELATIVE_PATH_LITERAL_RE.exec(src); m !== null; m = RELATIVE_PATH_LITERAL_RE.exec(src)) {
        out.push(m[2]!);
      }
      return out;
    }

    function isVitestRef(specifier: string): boolean {
      return specifier === 'vitest' || specifier.startsWith('vitest/') || specifier.startsWith('@vitest/');
    }
    ```
  - `resolvesIntoTests` 改为：
    ```ts
    const rel = path.relative(TESTS_ROOT, path.resolve(path.dirname(file), specifier));
    return rel === '' || (!(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)));
    ```
  - 匹配器样本追加：`specifiersOf("const p = require.resolve('../../tests/x');")` → `['../../tests/x']`；`relativePathLiteralsOf("fork('../../tests/agent/fake-llm-sse');")` → `['../../tests/agent/fake-llm-sse']`；模板串样本 `` spawn(process.execPath, [`../../tests/x.ts`]) `` → `['../../tests/x.ts']`；判据样本 `resolvesIntoTests(file, '../../tests/..helpers/a') === true`；`isVitestRef('@vitest/runner') === true`、`isVitestRef('@vitestfoo') === false`。
  - 自检用例多钉一个深度 3–4 的文件：`expect(srcFiles.map((f) => slashRel(SRC_ROOT, f))).toContain('main/oauth/protocol/authorize.ts')`（保留两层深的 `main/agent/runtime-entry.ts`）。
  - 全量扫描用例的 vitest 判据改 `isVitestRef(specifier)`；另加一个 `it('electron/src 全量扫描：零相对路径字面量落进 tests/', ...)`（对每个 `.ts` 文件 `relativePathLiteralsOf` + `resolvesIntoTests`，`expect(offenders).toEqual([])`）。
  - 运行：`cd electron && node scripts/test.mjs tests/testing-boundary-lock.test.ts` → 先因新样本/深钉（`main/oauth/protocol/authorize.ts` 若存在即可；样本函数缺则 FAIL）→ 实现后 PASS。
  - 变异自证（报告记录，用 `electron/src/main/index.ts` 临时行，恢复 `git checkout`）：① 加 `import '../../tests/agent/fake-llm-sse';` → import 扫描红；② 加 `const p = require.resolve('../../tests/agent/fake-llm-sse');` → require.resolve 样本红；③ 加 `const p = fork('../../tests/agent/fake-llm-sse');` → 路径字面量全量扫描红；④ 加 `import type { Test } from '@vitest/runner';`（纯类型导入在运行时被擦除、锁的文本正则照扫到；包是 vitest 传递依赖）→ 全量扫描的 `isVitestRef` 判据红；⑤ 把自检钉住的 `main/oauth/protocol/authorize.ts` 在锁里临时删掉 → 自检用例红（证明钉点有牙）。每条恢复后复跑 5 条全过。
  - 提交：`test(electron)`。
- [ ] **Step 2: 渲染层锁惰性读盘（`renderer/src/testing-modules-lock.test.ts`）**
  - 把 `describe` 体里的 `const sources = ...` / `testingModules` / `testFiles` / `productFiles` 移进一个 `let cachedSources: SourceFile[] | null = null` 的 `loadSources()`（`interface SourceFile { rel: string; text: string }` 或 `type SourceFile = { rel: string; text: string }`）；三条 `it` 里各自 `const sources = loadSources();` 并派生所需集合；`describe` 体里只剩函数定义、变量声明与 `it`。
  - 断言、样本、门槛 `>= 1`、钉根 `toContain('testing-modules-lock.test.ts')` 一字不动。
  - 运行：`cd renderer && npx pnpm@9.0.0 vitest run src/testing-modules-lock.test.ts` → 3 条全过；报告里注明结构变化（读盘时机），可用变异自证 M1：把 `SRC_ROOT` 临时改错 → 第二 / 三条红，恢复。
  - 提交：`test(renderer)`。
- [ ] **Step 3: 文档措辞**
  - 设计稿 F.1 行 430：`...从产品代码一侧把守——`electron/src` 的任何文件不得 import 进 `tests/`，也不得引用 `vitest`。` → `...从产品代码一侧把守——`electron/src` 下全部 `.ts` 文件不得 import 进 `tests/`，也不得引用 `vitest`。`
  - 设计稿 F.2 ④ (c) 单元格里锚在 `(c) 自检：根取对了（...` 那一段尾（`agent/fake-llm-sse.ts` 后）补一句：`（附录 G 补齐：多钉一个 `main/oauth/protocol/authorize.ts`；`.js` / `.cjs` 夹具脚本同理；相对路径字符串字面量解析后落进 `tests/` 同禁——覆盖 `fork` / `spawn` 等形态）`（按实际文件文本精确锚定，别破坏表格列）。
  - `AGENTS.md` 第 88 行的架构关键点约定句：`electron——位置即边界，`electron/tests/` 下不以 `.test.ts` 结尾的 `.ts` 文件都是测试专用、不要求后缀` → 后面补 `；`.js` / `.cjs` 夹具脚本同理`（同句内，不动其它条目）。
  - `docs/dev/testing.md`「新写测试要遵守的规则」小节末尾加一条：`- 测试提交的 scope 按 workspace 统一：渲染层用 \`test(renderer)\`、electron 用 \`test(electron)\`（不再新增 \`test(stream)\` 之类的子系统 scope）；文档提交用 \`docs\`。`
  - 提交：`docs`。
- [ ] **Step 4: 校验**：`npx pnpm@9.0.0 typecheck`（两个锁文件在 tsconfig 范围内）、`cd electron && node scripts/test.mjs tests/testing-boundary-lock.test.ts` 5 条全过、renderer 锁 3 条全过、手工 eslint 两个锁文件 0；`git status --short` 干净。

---

### Task 5: 快照状态类型、渲染层状态导入与主进程镜像聚合器

**Files:**
- Modify: `renderer/src/lib/stream-aggregator.ts`（导出 `StreamAggregatorState` / `createStreamAggregatorFromState`；构造逻辑）
- Create: `electron/src/main/im/stream-snapshot.ts`（镜像聚合器 + 快照状态类型）
- Test: `electron/tests/im/stream-snapshot.test.ts`（新建；import 渲染层聚合器做契约锁，先例 `electron/tests/storage/event-compaction.test.ts`）
- 不另加渲染层单测：`createStreamAggregatorFromState` 的导入 / 续流 / JSON 边界由契约锁覆盖；既有 `stream-aggregator.test.ts` 的随机差分保持不动。

**Interfaces:**
- Consumes: Task 1 的 `HiddenContextStripper` 与聚合器新 `SegmentMeta`。
- Produces:
  - 渲染层 `renderer/src/lib/stream-aggregator.ts`:
    - `export interface StreamAggregatorState { ... }`（下面字段逐字与主进程一致）
    - `export function createStreamAggregatorFromState(state: StreamAggregatorState): StreamAggregator`
  - 主进程 `electron/src/main/im/stream-snapshot.ts`:
    - `export interface StreamSnapshotState { ...与 StreamAggregatorState 同形... }`
    - `export interface StreamSnapshot { coveredThroughSeq: number; firstCreatedAt: number | null; state: StreamSnapshotState }`
    - `export function buildStreamSnapshotState(events: MessageEventRow[]): StreamSnapshotState`
  - 状态形状（两份声明逐字同形；主进程侧 `AggregatedDispatch` 状态联合、`StreamSegment` 联合按渲染层同形复制，`TodoItem` 用 `agent/tools/todo-types` 的 `TodoItem`；`streamError` / `thinkingFullChars` 可选且**未定义时省略键**）：
    ```ts
    thinking: string;
    text: string;
    status: 'streaming' | 'done' | 'failed' | 'aborted' | 'awaiting_renewal';
    streamError?: string;
    thinkingTruncated: boolean;
    thinkingFullChars?: number;
    todos: TodoItem[];
    thinkingPlaceholder: boolean;
    toolStarts: Array<[string, { toolName: string; args: Record<string, unknown> }]>;
    toolResults: Array<[string, { result: string; success: boolean; resultTruncated?: boolean; resultFullLength?: number }]>;
    dispatchStarts: Array<[string, { callId: string; toolName: string; subStreamSessionId: string; subAgentName: string; subAgentAvatar?: string; task: string }]>;
    dispatchStatuses: Array<[string, 'queued' | 'executing' | 'completed' | 'failed' | 'timeout' | 'aborted' | 'delegated' | 'dispatched']>;
    segs: StreamSegment[]; // 主进程侧同形联合，text 为原始未剥离文本
    timeline: Array<{ seq: number; type: string; content?: string }>;
    markers: Array<{ seq: number; type: string; content?: string }>;
    realMonotonic: boolean;
    markersMonotonic: boolean;
    processedCount: number;
    ```

- [ ] **Step 1: 渲染层工厂（先写主进程契约测试让它红）**
  - `StreamAggregatorImpl` 构造函数加可选 `state?: StreamAggregatorState`；传入时原样恢复所有字段：
    - 标量：`thinking`、`text`、`status`、`streamError`、`thinkingTruncated`、`thinkingFullChars`、`todos`、`thinkingPlaceholder`；
    - `toolStarts = new Map(state.toolStarts)`、`toolResults = new Map(state.toolResults)`、`dispatchStarts = new Map(state.dispatchStarts)`、`dispatchStatuses = new Map(state.dispatchStatuses)`；
    - `segs = state.segs.map((seg) => ({ ...seg }))`；`meta` 逐个从原始文本重建：文本段 `hasHiddenTag = seg.text.includes('<secrecy>')`、`tail = nextTail('', seg.text)`、`stripper = hasHiddenTag ? new HiddenContextStripper(seg.text) : null`、`stripped = null`、`exposed = false`；非文本段 `{ exposed:false, hasHiddenTag:false, tail:'', stripper:null, stripped:null }`；
    - 平铺正文：`textHasHiddenTag = text.includes('<secrecy>')`、`textTail = nextTail('', text)`、`textStripper = textHasHiddenTag ? new HiddenContextStripper(text) : null`、`textStripped = null`；
    - `timeline = state.timeline.map((e) => ({ ...e }))`、`markers = state.markers.map((e) => ({ ...e }))`、`realMonotonic`、`markersMonotonic`、`processedCount`。
  - 导出 `createStreamAggregatorFromState(state)` 返回 `new StreamAggregatorImpl(state)`；`createStreamAggregator()` 仍 `new StreamAggregatorImpl()`；既有 `push` / `snapshot` 一行不改（导入状态后 `snapshot()` 正常标 `exposed`、写剥离缓存）。
- [ ] **Step 2: 主进程镜像（`electron/src/main/im/stream-snapshot.ts`）**
  - 顶部注释写明：镜像渲染层 `StreamAggregatorImpl.push` 的聚合语义、**不**做 secrecy 剥离与终态收敛（那是渲染层 `snapshot()` 的投影）；改渲染层聚合规则必须同步此处。
  - `buildStreamSnapshotState(events)` 逐条事件按渲染层 `push` 的同一分支逻辑折成局部变量，最后构造状态对象：`thinking_delta`/`thinking`（含 `mirror === true` 占位分支与 legacy thinking 忽略）、`text_delta`、`tool_call_start`（含 `isDispatch` 分流与字段兜底）、`tool_call_result`（含 `subStatus` 派发回执、`truncated`/`fullLength` 透传）、`todo_update`、`dispatch_start`、`dispatch_result`、`segment_boundary`、`thinking_truncated`、`status_change`、`final`（合法状态覆盖 / 无 status 兜底 done / `budget_exhausted` → `awaiting_renewal` / `error` 捕获），以及每条事件的时间线登记：`isSyntheticMarkerSeq` 等价判定用 `import { THINKING_TRUNCATED_SEQ } from '../storage/messages/event-projection'`（`seq >= THINKING_TRUNCATED_SEQ`）——合成标记进 `markers` 且参与 `markersMonotonic`，真实事件进 `timeline` 且参与 `realMonotonic`，末了 `processedCount += 1`。`payload` 字段形状兜底（`args`、`subAgentName`、`task`、`callId` 等）逐字照抄渲染层分支；不修改入参事件。
  - 可选键用条件展开省略（`...(streamError !== undefined ? { streamError } : {})`、`...(thinkingFullChars !== undefined ? { thinkingFullChars } : {})`；段 / toolResults 的 `resultTruncated` / `resultFullLength` / `subAgentAvatar` 同样只在有值时出现）；Maps 转 `Array.from(...)` 保插入序；`segs` 保留原始文本（**不**调用 `stripHiddenContext`）。
  - 只 import 类型 `MessageEventRow`、`THINKING_TRUNCATED_SEQ`、类型 `TodoItem`；不 import 其他主进程重模块（导入环零新增）。
- [ ] **Step 3: 契约锁（`electron/tests/im/stream-snapshot.test.ts`，先写会红）**
  - import：主进程 `buildStreamSnapshotState`、`compactEventDeltas`（`../../src/main/storage/messages/event-compaction`）、`THINKING_TRUNCATED_SEQ`；渲染层 `createStreamAggregator`、`createStreamAggregatorFromState`、`aggregateEvents`（`../../../renderer/src/lib/stream-aggregator`）、`stripHiddenContext`。
  - 公共夹具：显式 `events` 列表覆盖所有事件类型 + 边界：thinking/text 多处交错、`mirror:true` thinking 占位、legacy `thinking`（无 delta）、`tool_call_start` + `tool_call_result`（含 `truncated/fullLength`、`subStatus` 回执）、`tool_call_start` with `isDispatch:true` + `dispatch_result`、旧 `dispatch_start`、`todo_update`、`segment_boundary`、`steer`、`direct_body`、`status_change`、`final`（done / failed / 无 status / `reason:'budget_exhausted'` / 未知 status）、`thinking_truncated`、畸形 payload（`delta: 42`、缺 callId 等）、secrecy 开标签与 `</secrecy`+`>` 跨增量切开（文本事件里用真实切分）。
  - 用例（逐条断言）：
    1. `契约 1：主进程状态导入渲染层后 snapshot() 与直接 push 整对象深相等（含 events 时间线）`：`const direct = createStreamAggregator(); for (const e of events) direct.push(e); expect(createStreamAggregatorFromState(buildStreamSnapshotState(events)).snapshot()).toEqual(direct.snapshot())`（用 `toEqual` 或 `toStrictEqual`；确认无多余 `undefined` 键）。再对一个含 `streamError` 与 `thinkingFullChars`、一个不含的语料各跑。
    2. `契约 2：JSON 往返不丢字段`：`const state = buildStreamSnapshotState(events); const round = JSON.parse(JSON.stringify(state)); expect(createStreamAggregatorFromState(round).snapshot()).toEqual(direct.snapshot());` 并断言 `JSON.parse(JSON.stringify(state))` 深等于 `state`（无 `undefined` 值）。
    3. `契约 3：可续流（prefix 末含 </secrecy，suffix 为 >）`：把事件拆 prefix/suffix（prefix 最后一条文本 delta 以 `</secrecy` 结尾，suffix 第一条以 `>` 开头并继续文本；中间含一个未完成 tool_call 等后续 result 的配对）→ `const cont = createStreamAggregatorFromState(buildStreamSnapshotState(prefix)); for (e of suffix) cont.push(e); expect(cont.snapshot()).toEqual(aggregateEvents([...prefix, ...suffix]))`。
    4. `契约 4：压缩等价 + 续流（流式巨型形态）`：`const compactedPrefix = compactEventDeltas(prefix); const cont = createStreamAggregatorFromState(buildStreamSnapshotState(compactedPrefix)); for (e of suffix) cont.push(e); const got = cont.snapshot(); const full = aggregateEvents([...prefix, ...suffix]);` 逐个断言渲染消费字段：`thinking`、`text`、`status`、`error`、`toolCalls`、`dispatches`、`todos`、`segments`、`thinkingTruncated`、`thinkingFullChars`、`hasThinkingPlaceholder` 相等（不比较 `events`）。
    5. `随机语料`：确定性 `mulberry32` 两三个种子生成 ~300 事件（复用上面类型池与乱序/重复合成标记）→ 契约 1 + JSON 往返各跑。
  - 运行：`cd electron && node scripts/test.mjs tests/im/stream-snapshot.test.ts` → 先因缺 `createStreamAggregatorFromState` / 模块 FAIL，实现后 PASS。
- [ ] **Step 4: 变异自证**：
  - M1 在镜像 builder 里把 `processedCount` 少加 1（或漏一条时间线登记）→ 契约 1 / 2 红；恢复。
  - M2 把渲染层导入构造里文本段 `tail` 置空 / 不重建 stripper → 契约 3 红（`</secrecy`+`>` 续流不等价）；恢复。
  - M3 把镜像里 `mirror` 占位分支删掉 → 契约 1 红；恢复。复跑全绿，`git status --short` 干净。
- [ ] **Step 5: 类型检查**：`npx pnpm@9.0.0 typecheck`（渲染层与 electron 测试都盖章；主进程侧不 import renderer 源码，契约测试里 import 渲染层是既有先例）。手工 eslint 新测试文件 0。
- [ ] **Step 6: 提交**：`feat(renderer)`? 跨两 workspace，按主功能 `feat(stream): 生产端聚合快照状态镜像与渲染层导入`（或拆 `feat(renderer)` + `feat(electron)`；单提交更稳，测试不变）；不动版本号。

---

### Task 6: 主进程线协议（`buildWireEventsAndSnapshots`、快照响应、`getMessageEvents`）

**Files:**
- Modify: `electron/src/main/storage/messages/events-repo.ts`（`maxEventSeqByMessage`）
- Modify: `electron/src/main/im/events-pruning.ts`（新函数 `buildWireEventsAndSnapshots`；旧 `buildEventsByMessage` 行为不变）
- Modify: `electron/src/main/im/session.ipc.handlers.ts`（`withEvents` 返回快照、新 handler `session:getMessageEvents`）
- Modify: `renderer/src/ipc/types.d.ts`（`StreamSnapshotSegment` / `StreamSnapshotState` / `StreamSnapshot`、`getMessages` / `loadOlder` 返回加 `streamSnapshots?`、`getMessageEvents` 方法）
- Modify: `electron/src/preload/index.ts`（`getMessageEvents`；补 import `MessageEventRow` 类型）
- Test: `electron/tests/im/events-pruning.test.ts`、`electron/tests/im/session.ipc.handlers.test.ts`

**Interfaces:**
- Consumes: Task 5 的 `buildStreamSnapshotState`、`StreamSnapshotState`、`StreamSnapshot`；既有 `projectEventsForWire` / `truncateThinkingForWire` / `truncateToolResultsForWire` / `compactEventDeltas` / `backfillCompactSnapshots`。
- Produces:
  - `events-repo.ts`: `export function maxEventSeqByMessage(messageIds: string[]): Map<string, number>`（`SELECT message_id, MAX(seq) AS m FROM message_events WHERE message_id IN (...) GROUP BY message_id`，分块复用 `chunkIds` / `placeholders`；组内缺行不填）。
  - `events-pruning.ts`: `export interface WireEventsPayload { eventsByMessage: Record<string, MessageEventRow[]>; streamSnapshots: Record<string, StreamSnapshot> }`；`export async function buildWireEventsAndSnapshots(messages: MessageRow[], opts?: PruningOpts): Promise<WireEventsPayload>`。旧 `buildEventsByMessage` 签名、行为、现有测试零改动。
  - `types.d.ts` 的 `StreamSnapshot` / `StreamSnapshotState` / `StreamSnapshotSegment` 与 Task 5 渲染层 / 主进程状态逐字段同形（`StreamSnapshotSegment` 是 `thinking` / `text` / `tool_call` / `dispatch` 四形联合，字段与 `StreamSegment` 相同；这里不能 import renderer 源码——types.d.ts 既有约定）。
  - `SessionApiSurface.getMessages` / `loadOlder` 返回类型加 `streamSnapshots?: Record<string, StreamSnapshot>`；`getMessageEvents(messageId: string): Promise<{ events: MessageEventRow[] }>`。
  - 新 IPC 通道 `session:getMessageEvents`。

- [ ] **Step 1: 先写主进程测试**
  - `events-pruning.test.ts` 新 `describe('buildWireEventsAndSnapshots — 生产端聚合快照')`（使用现有真实 DB 夹具写法；import `buildWireEventsAndSnapshots`、`buildEventsByMessage`、渲染层 `createStreamAggregatorFromState` / `aggregateEvents`）：
    1. `终态巨型消息只出快照、不出 events；快照与旧 wire 事件聚合整对象相等`：造消息 + 事件数 > `perMessageCap`（如 cap 5，事件含 thinking/text/tool_call/final），调 `buildWireEventsAndSnapshots(messages, { fullRecentCount: 1, perMessageCap: 5 })`；断言 `res.eventsByMessage` 无该 id、`res.streamSnapshots[id]` 有；`createStreamAggregatorFromState(snap.state).snapshot()` 深等于 `aggregateEvents(oldBuildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 5 })[id]!)`（终态走同一压缩 + 截断管线，整对象含 events 相等）。
    2. `末尾是 delta 游程：coveredThroughSeq 取原始最大真实 seq，不是游程锚点`：造终态消息（status `done`）事件 seq 0 `tool_call_start`、1 `tool_call_result`、2/3/4 `thinking_delta`（无末尾 final —— `compactEventDeltas` 后末游程锚点 seq 2、原始最大 seq 4）；调新函数（`perMessageCap: 3`）；断言 `snap.coveredThroughSeq === 4`（不是 2）、`snap.firstCreatedAt === 事件[0].createdAt`；同用例验证 `hydrateFromSnapshot` 由 Task 7 覆盖，这里只钉数值。
    3. `流式巨型消息：快照 + 压缩等价`：造 status `streaming` 消息、事件数 > cap（thinking/text 多批 + tool start/result + final 之前无终态，或最终 status_change streaming）；调新函数；断言 `eventsByMessage` 无 key、`snap.coveredThroughSeq === 原始最大真实 seq`；`createStreamAggregatorFromState(snap.state).snapshot()` 与 `aggregateEvents(legacyWireEvents)` 的渲染消费字段（同契约 4 口径，不含 `events`）逐项相等。
    4. `非巨型消息照旧走 eventsByMessage、不进快照；空输入返回两张空表；buildEventsByMessage 对巨型仍返回事件`：cap 5 下 2 条消息（一条 3 事件、一条 10 事件）→ 小消息在 eventsByMessage、大消息在 streamSnapshots，两者 key 互斥；`buildEventsByMessage(messages, { fullRecentCount: 1, perMessageCap: 5 })` 仍返回大消息的压缩事件。
  - `session.ipc.handlers.test.ts`：
    - 在 `vi.hoisted` 的 `messagesRepoMocks` 加 `getMessage: vi.fn(() => null)`；`eventsRepoMocks` 加 `maxEventSeqByMessage: vi.fn(() => new Map())`；默认 `getMessage` 返回 null 不影响其它用例。
    - 改现有「更早消息经压缩快照回填返回」（约 865 行）：count 99999 的巨型消息现在返回 `{ messages, eventsByMessage: {}, streamSnapshots: { 'msg-1': ... } }`；mock `maxEventSeqByMessage` 返回 `new Map([['msg-1', 99999]])`；断言 `backfillCompactSnapshots` 被调、`res.eventsByMessage` `{}`、`res.streamSnapshots['msg-1'].coveredThroughSeq === 99999`、`firstCreatedAt` 与该消息首事件 createdAt 一致、`state.segs` 含 `'压缩正文'`（或用渲染层导入后 snapshot 断言 text）。其余用例（count 1 / 2 / 空）保持 `toEqual({ messages, eventsByMessage })` 且**无** `streamSnapshots` key（旧契约不动）。
    - 新增 `session:getMessageEvents` handler 用例：非字符串参数抛 `session:getMessageEvents 参数非法：需要 (messageId: string)`；`getMessage` 返回 null 抛 `消息不存在：<id>`；有效消息（mock `getMessage` 返回 msgRow、`listEventsForMessages` / `countEventsByMessage` 返回小消息路径结果）返回 `{ events: [...] }`；再覆盖巨型终端消息（count > cap，走 `backfillCompactSnapshots` mock + 截断/投影，返回压缩 wire 事件而非快照）。检查 handler 注册表相关断言（若有按通道名列列表，补 `session:getMessageEvents`）。
  - 运行 electron 两个测试文件 → 新用例 FAIL（未实现）、旧用例除巨型那一条随契约更新外保持。
- [ ] **Step 2: 实现**
  - `events-repo.ts` 加 `maxEventSeqByMessage`（按已有 `chunkIds` / `placeholders` 分块；`listEventsForMessages` 下方放置，注释写消费方）。
  - `events-pruning.ts`：
    - 复用现有 `wireEventsOf(events)` 小助手（`truncateToolResultsForWire(truncateThinkingForWire(projectEventsForWire(events)))`，旧函数也可改调它——行为必须一致，既有测试把关）。
    - `buildWireEventsAndSnapshots`：
      - 空 messages 返回 `{ eventsByMessage: {}, streamSnapshots: {} }`。
      - `counts = countEventsByMessage(ids)`（全部消息）、`maxSeqs = maxEventSeqByMessage(ids)`。
      - `snapshotIds = new Set(ids.filter(id => (counts.get(id) ?? 0) > perMessageCap))`（流式 / 终态都进）；
      - 其余消息按原窗口位置分类：`recentStart = fullRecentCount <= 0 ? messages.length : Math.max(0, messages.length - fullRecentCount)`；`recentIds` / `olderIds` 按原切片后过滤掉 `snapshotIds`；`streamingIds` = 剩余消息中 `status === 'streaming'`；`fullIds = [...recentIds, ...olderIds.filter(id => streamingIds.has(id))]`；`degradedIds = olderIds.filter(id => !streamingIds.has(id))`。全量路径用 `listEventsForMessages(fullIds)` + `wireEventsOf` 照旧填 `eventsByMessage`；降级路径按 `BACKFILL_CHUNK` 分片 `backfillCompactSnapshots` + `wireEventsOf` 照旧（行为不变）。
      - 快照：
        - 终态快照 ids（`snapshotIds` 中 status !== stream）：分片 `backfillCompactSnapshots`（每片间 `await yieldToEventLoop()` 若还有后续）；对每个 `events`：`wire = wireEventsOf(events)` → `compacted = compactEventDeltas(wire)` → `state = buildStreamSnapshotState(compacted)`；`coveredThroughSeq = maxSeqs.get(id) ?? maxRealSeq(wire)`（辅助 `maxRealSeq` 跳过 `seq >= THINKING_TRUNCATED_SEQ`）；`firstCreatedAt = events[0]?.createdAt ?? null`；写入 `streamSnapshots[id] = { coveredThroughSeq, firstCreatedAt, state }`（零事件不可能，因 count > cap）。
        - 流式快照 ids：`listEventsForMessages(streamingSnapshotIds)`；对每个 `rawEvents`：`wire = wireEventsOf(rawEvents)` → `compacted = compactEventDeltas(wire)` → state 同上；`coveredThroughSeq = maxSeqs.get(id) ?? maxRealSeq(wire)`（**原始最大真实 seq**——`maxSeqs` 是 `MAX(seq)`，压缩前）；`firstCreatedAt = rawEvents[0]?.createdAt ?? wire[0]?.createdAt ?? null`。
      - 返回 `{ eventsByMessage, streamSnapshots }`；`streamSnapshots` 不写 empty key。`buildEventsByMessage` 保持原样（可只复用 `wireEventsOf`）。
  - `session.ipc.handlers.ts`：
    - import `getMessage` 加入 `../storage/messages/repo` 的 import；import `buildWireEventsAndSnapshots` 与 type `StreamSnapshot`（从 `./stream-snapshot` 或 events-pruning 导出）。
    - `withEvents(messages, opts)` 改为 `const { eventsByMessage, streamSnapshots } = await buildWireEventsAndSnapshots(messages, opts); return { messages, eventsByMessage, ...(Object.keys(streamSnapshots).length > 0 ? { streamSnapshots } : {}) };`；返回类型同步。
    - 新 handler（靠近 `getMessageToolResults` 之后）：
      ```ts
      ipcMain.handle('session:getMessageEvents', async (_evt, messageId: string) => {
        if (typeof messageId !== 'string' || messageId === '') {
          throw new Error('session:getMessageEvents 参数非法：需要 (messageId: string)');
        }
        const message = getMessage(messageId);
        if (!message) throw new Error(`消息不存在：${messageId}`);
        const { eventsByMessage } = await buildEventsByMessage([message], { fullRecentCount: 1 });
        return { events: eventsByMessage[messageId] ?? [] };
      });
      ```
    - `withEvents` 的两处调用（getMessages / loadOlder）透传结果即可。
  - `renderer/src/ipc/types.d.ts`：在 `MessageEventRow` 定义附近（或紧邻 `SessionApiSurface` 前）加 `StreamSnapshotSegment`（四形联合字段与 `StreamSegment` 一致）、`StreamSnapshotState`（与 Task 5 同形）、`StreamSnapshot`；`SessionApiSurface.getMessages` / `loadOlder` 返回加 `streamSnapshots?: Record<string, StreamSnapshot>`；`getMessageThinking` / `getMessageToolResults` 附近加 `getMessageEvents(messageId: string): Promise<{ events: MessageEventRow[] }>` 及中文注释（展开懒拉）。
  - `electron/src/preload/index.ts`：import 类型列表加 `MessageEventRow`（若已有则不加）；`api.session` 在 `getMessageToolResults` 后加：
    ```ts
    getMessageEvents: (messageId: string) =>
      invoke<{ events: MessageEventRow[] }>('session:getMessageEvents', messageId),
    ```
- [ ] **Step 3: 运行**两个 electron 测试文件与 `npx pnpm@9.0.0 typecheck` → PASS / 退 0。手工 eslint 两个测试文件 0。
- [ ] **Step 4: 变异自证**：
  - M1 `coveredThroughSeq` 改取 `compacted` 最后事件 seq → 「末尾是 delta 游程」用例红；恢复。
  - M2 `wireEventsOf` 顺序换成先截断再投影 / 漏投影 → 既有 steer 契约或新契约红；恢复。
  - M3 `withEvents` 无条件带 `streamSnapshots: streamSnapshots`（空表也出 key）→ 非巨型用例的 `toEqual` 红；恢复。
- [ ] **Step 5: 提交**：`feat(stream): 巨型消息走生产端聚合快照线协议与展开懒拉通道`（一个提交；若拆 `feat(electron)` + `feat(renderer)` 保持同一类型；测试 scope 按本批规则不单独）。

---

### Task 7: 渲染层快照水合、续流与展开懒拉接线

**Files:**
- Modify: `renderer/src/stores/stream.store.ts`（`hydrateFromSnapshot`、快照基线续推、`isSnapshotHydrated`、fallback 表、expand 守卫、reset）
- Modify: `renderer/src/stores/session.store.ts`（三处首载 / 翻页 / 重载接 `streamSnapshots`；重载清快照消息的旧 events 条目）
- Modify: `renderer/src/components/im/ThinkingSection.tsx`、`renderer/src/components/im/ToolCallChip.tsx`（快照水合时先懒拉事件）
- Test: `renderer/src/stores/stream.store.test.ts`、`renderer/src/stores/session.store.test.ts`、`renderer/src/components/im/ThinkingSection.test.tsx`、`renderer/src/components/im/ToolCallChip.test.tsx`

**Interfaces:**
- Consumes: Task 5 `createStreamAggregatorFromState`；Task 6 `StreamSnapshot` / `getMessageEvents` 线类型与 IPC。
- Produces:
  - `stream.store.ts` 新 action `hydrateFromSnapshot(messageId: string, snapshot: StreamSnapshot, fallbackBody?: string): void`；模块导出 `export function isSnapshotHydrated(messageId: string): boolean`；模块级 `snapshotBases` / `fallbackBodyByMessage`（reset 清空）。
  - 不变量：快照基线模式下 `eventLogByMessage.get(msgId)` 只存 `seq > coveredThroughSeq`（且非合成标记）的尾部事件，`aggregators.get(msgId).size === baseSize + log.length`；`snapshotBases.lastRealSeq` 随尾部推进；`hydrateFromEvents` 删除该消息的快照基线。

- [ ] **Step 1: 先写测试**
  - `renderer/src/stores/stream.store.test.ts` 新 `describe('hydrateFromSnapshot：生产端聚合快照')`（夹具：一个与 `StreamAggregatorState` 同形的字面量状态；例如 `thinking:'想'`, `text:'初'`, `status:'streaming'`, `thinkingTruncated:false`, `todos:[]`, `thinkingPlaceholder:false`, `toolStarts:[['c1',{toolName:'bash',args:{cmd:'ls'}}]]`, `toolResults:[]`, `dispatchStarts:[]`, `dispatchStatuses:[]`, `segs:[{kind:'thinking',text:'想'},{kind:'text',text:'初'},{kind:'tool_call',callId:'c1',toolName:'bash',args:{cmd:'ls'},result:null,success:null}]`, `timeline:[{seq:0,type:'thinking_delta'},{seq:1,type:'text_delta'},{seq:2,type:'tool_call_start'}]`, `markers:[]`, `realMonotonic:true`, `markersMonotonic:true`, `processedCount:3`；`coveredThroughSeq:2`, `firstCreatedAt:100`）：
    1. `水合显示与字段`：`hydrateFromSnapshot('m-s', snap, undefined)` → `streams.get('m-s')` 的 `text === '初'`、`segments` 与夹具投影一致、`startedAt === 100`、`isSnapshotHydrated('m-s') === true`。
    2. `快照基线续推 + tool result 配对`：水合后 `applyEventBatch([ev 3 tool_call_result{callId:'c1',result:'ok',success:true}])` → `toolCalls[0].result === 'ok'`、segments 末段 tool result `'ok'`；`__aggregatorStatsForTest('m-s')!.size` 从 3 → 4（未重建：`epoch` 与重建前同值）。
    3. `先到尾部重放`：先 `applyEventBatch([ev(5,'text_delta',{delta:'尾'})])`（此时无快照、stream 为部分内容）→ `hydrateFromSnapshot('m-s', snap)` → `text === '初尾'`；`applyEventBatch([ev(6,'text_delta',{delta:'再'})])` → `text === '初尾再'`；`__aggregatorStatsForTest('m-s')` 的 `processedCount` 连续增长、不重建。
    4. `已覆盖重复批丢弃`：水合后 `applyEventBatch([ev(1,'text_delta',{delta:'dup'}), ev(2,'tool_call_start',{...})])` → `text` 仍 `'初'`、stats.size 仍 3（无新事件）。
    5. `批内乱序新事件按 seq 排序接入`：`applyEventBatch([ev(4,'text_delta',{delta:'二'}), ev(3,'text_delta',{delta:'一'})])` → 文本顺序 `'初一二'`（按 seq 3 后 4），log 尾部 seq `[3,4]`。
    6. `hydrateFromEvents 清快照基线`：水合快照后 `hydrateFromEvents('m-s', fullEvents)` → `isSnapshotHydrated('m-s') === false`；随后 `applyEventBatch` 走普通快路径。
    7. `fallback 正文与展开守卫`：终态快照（status `'done'`, text `''`）`hydrateFromSnapshot('m-f', snapDone, '消息正文')` → stream.text `'消息正文'`；`expandThinking('m-f', [{seq:0,delta:'全'}])` 在快照基线仍在时早退（stream 未变）。
    8. `reset 清两张表`：水合快照后 `reset()` → `isSnapshotHydrated('m-s') === false`；之后同 message 的正常 `hydrateFromEvents` / `applyEventBatch` 走普通路径。
    9. `快照水合不触发断网检测`：snapshot 状态/尾部事件含 net-off 拦截结果 → `netBlockedSeen` 仍 false（`hydrateFromSnapshot` 不调用 detect）。
  - `session.store.test.ts`：`mockApi.session` 加 `getMessageEvents: vi.fn()`（类型完整）；新增用例：
    1. `selectSession 水合 streamSnapshots`：mock `getMessages` 返回 `{ messages:[msg], eventsByMessage:{} , streamSnapshots:{ 'm-snap': snap } }` → selectSession 后 stream store 有 `m-snap` 状态且 `eventsByMessage` 不含它。
    2. `loadOlder 水合 streamSnapshots`：已有 messages 后 mock `loadOlder` 返回更早消息 + `streamSnapshots` → 水合且消息前置。
    3. `reloadMessages 快照替换并清旧 events 条目`：先 select 返回 `eventsByMessage: {'m-1': [...]}`（普通消息），再 reload 返回 `{ messages:[m1], eventsByMessage:{}, streamSnapshots:{'m-1': snap} }` → `isSnapshotHydrated('m-1')` true、session store `eventsByMessage.has('m-1')` false。
  - 组件测试：
    - `ThinkingSection.test.tsx`：mock `window.api.session` 加 `getMessageEventsMock`；用 `hydrateFromSnapshot('m-snap', snapTruncated, '正文')` 造快照水合状态（`thinking:'预览文本'`, `thinkingTruncated:true`, `markers:[{seq:THINKING_TRUNCATED_SEQ,type:'thinking_truncated'}]`, 状态里的 `segs` 含 thinking 段）；点「展开完整思考」时 `getMessageThinking` 返回 runs 全量，`getMessageEvents` 返回 wire events（含 truncated thinking + 落盘的其它事件），断言 `getMessageEvents` 被调一次、最终 `streams.get('m-snap').thinking` 为全量、`thinkingTruncated` 清除；失败路径（`getMessageEvents` reject）落 `fetchError` 可重试。既有非快照用例保持 `getMessageEvents` 不被调。
    - `ToolCallChip.test.tsx`：同上，`hydrateFromSnapshot` 一个 `resultTruncated` 的 tool_call 状态，点展开全量结果 → `getMessageToolResults` + `getMessageEvents` 都被调，最终 result 全量且段 / toolCalls 无 `resultTruncated`；失败保留预览可重试；既有非快照用例不调 `getMessageEvents`。
  - 运行：`cd renderer && npx pnpm@9.0.0 vitest run src/stores/stream.store.test.ts src/stores/session.store.test.ts src/components/im/ThinkingSection.test.tsx src/components/im/ToolCallChip.test.tsx` → 新用例 FAIL。
- [ ] **Step 2: 实现 `stream.store.ts`**
  - import `createStreamAggregatorFromState`、类型 `StreamSnapshot`；模块级：
    ```ts
    interface SnapshotBase { baseSize: number; lastRealSeq: number; startedAt: number }
    const snapshotBases = new Map<string, SnapshotBase>();
    const fallbackBodyByMessage = new Map<string, string | undefined>();
    export function isSnapshotHydrated(messageId: string): boolean {
      return snapshotBases.has(messageId);
    }
    ```
  - `StreamStoreState` 接口加 `hydrateFromSnapshot` 及中文注释（可续流快照、`coveredThroughSeq` 合并先到尾部、不触发断网检测）。
  - `hydrateFromSnapshot` 实现（按上面 G.2.13 与 Interfaces 不变量）：
    - `const agg = createStreamAggregatorFromState(snapshot.state);`
    - 既有 `eventLogByMessage.get(messageId) ?? []` 过滤 `!isSyntheticMarkerSeq(e.seq) && e.seq > snapshot.coveredThroughSeq`，按 seq 升序（同 seq 保首见）得 `tail`；逐条 `agg.push(e)`；
    - `const baseSize = snapshot.state.processedCount;` `lastRealSeq = tail.length ? tail[tail.length-1].seq : snapshot.coveredThroughSeq;`
    - `eventLogByMessage.set(messageId, tail)`、`aggregators.set(messageId, agg)`、`aggregatorEpoch += 1; builtEpochs.set(agg, aggregatorEpoch)`、`snapshotBases.set(messageId, { baseSize, lastRealSeq, startedAt: snapshot.firstCreatedAt ?? Date.now() })`；
    - `fallbackBody !== undefined` 时 `fallbackBodyByMessage.set(messageId, fallbackBody)`；
    - `set` 里 `aggregated = agg.snapshot()`；`effectiveFallback = fallbackBody ?? fallbackBodyByMessage.get(messageId)`；`useFallback = effectiveFallback !== undefined && effectiveFallback.trim() !== '' && aggregated.status !== 'streaming' && aggregated.text === ''`；`text` / `segments` 同 hydrateFromEvents 语义；`startedAt: snapshot.firstCreatedAt ?? Date.now()`、`lastEventAt: state.streams.get(messageId)?.lastEventAt`。
  - `applyEventBatch`：
    - `create<StreamStoreState>((set, get) => ({`；
    - 快照分支（在每个分组消息循环里，`canAppendIncrementally` **之前**）：当 `snapBase !== undefined && agg !== undefined`：
      ```ts
      const freshBySeq = new Map<number, MessageEventRow>();
      for (const e of events) {
        if (isSyntheticMarkerSeq(e.seq) || e.seq <= snapBase.lastRealSeq) continue;
        if (!freshBySeq.has(e.seq)) freshBySeq.set(e.seq, e);
      }
      const fresh = [...freshBySeq.values()].sort((a, b) => a.seq - b.seq);
      if (fresh.length > 0) {
        if (!eventLogByMessage.has(msgId)) eventLogByMessage.set(msgId, log);
        for (const e of fresh) { log.push(e); agg.push(e); }
        snapBase.lastRealSeq = fresh[fresh.length - 1]!.seq;
      }
      active = agg;
      ```
      否则走既有 `canAppendIncrementally` / 回退分支（一行不改）。
    - `set` 里 `startedAt`：`const snapStartedAt = snapshotBases.get(msgId)?.startedAt;` `startedAt: snapStartedAt ?? events[0]?.createdAt ?? Date.now()`（`events` 是日志尾部数组）。
  - `hydrateFromEvents`：
    - 顶部空 events 早退之后再 `snapshotBases.delete(messageId);`；
    - `const effectiveFallbackBody = fallbackBody ?? fallbackBodyByMessage.get(messageId);` `if (fallbackBody !== undefined) fallbackBodyByMessage.set(messageId, fallbackBody);`；原 `useFallback` 用 `effectiveFallbackBody` 计算；其余不动。
  - `expandThinking` / `expandToolResultsStep`：在取 `log` 后加 `if (snapshotBases.has(messageId)) return;`（尚未懒拉事件；组件保证先 hydrate）。
  - `reset()`：`snapshotBases.clear(); fallbackBodyByMessage.clear();`（不清 `netBlockedSeen`）。`markNetBlockedSeen` 不动。
- [ ] **Step 3: 实现 `session.store.ts`**
  - 三处：
    - `selectSession`：解构 `{ messages, eventsByMessage, streamSnapshots }`；hydrate 事件循环后加 `for (const [msgId, snap] of Object.entries(streamSnapshots ?? {})) useStreamStore.getState().hydrateFromSnapshot(msgId, snap, bodyById.get(msgId));`；`evMap` 只写 eventsByMessage。
    - `loadOlder`：`result.streamSnapshots ?? {}` 同上（用 `result.messages` 的 `bodyById`）。
    - `reloadMessages`：解构 `streamSnapshots`；事件循环后 hydrate snapshots；`set` 里在 `evMap` 写入 eventsByMessage 前，对 `Object.keys(streamSnapshots ?? {})` `evMap.delete(msgId)`（清掉从普通长成巨型后残留的旧事件表）。
  - 其它逻辑不动。
- [ ] **Step 4: 实现两个展开组件**
  - `ThinkingSection.tsx`：import `isSnapshotHydrated`（`import { useStreamStore, isSnapshotHydrated } from '../../stores/stream.store';`）；`loadFullThinking`：
    ```ts
    const { runs } = await ipc.session.getMessageThinking(messageId);
    if (isSnapshotHydrated(messageId)) {
      const { events } = await ipc.session.getMessageEvents(messageId);
      useStreamStore.getState().hydrateFromEvents(messageId, events, fallbackBody);
    }
    useStreamStore.getState().expandThinking(messageId, runs, fallbackBody);
    ```
  - `ToolCallChip.tsx`：同样 import；`loadFullResults`：
    ```ts
    const { results } = await ipc.session.getMessageToolResults(messageId);
    if (isSnapshotHydrated(messageId)) {
      const { events } = await ipc.session.getMessageEvents(messageId);
      useStreamStore.getState().hydrateFromEvents(messageId, events);
    }
    useStreamStore.getState().expandToolResults(messageId, results);
    ```
    （不传 fallbackBody：`hydrateFromEvents` 从 `fallbackBodyByMessage` 取回最初水合时存的正文回退。）
- [ ] **Step 5: 运行四个 renderer 测试文件**（加 `stream-aggregator.test.ts` 若有改动）→ PASS。
- [ ] **Step 6: 变异自证**（报告记录）：
  - M1 `applyEventBatch` 快照分支去掉 `e.seq <= snapBase.lastRealSeq` 跳过 → 「已覆盖重复批丢弃」红；恢复。
  - M2 `hydrateFromSnapshot` 不重放既有尾部（直接忽略）→ 「先到尾部重放」红；恢复。
  - M3 `hydrateFromEvents` 不删 `snapshotBases` → 「hydrateFromEvents 清快照基线」红；恢复。
  - M4 组件去掉 `isSnapshotHydrated` 分支 → 两个组件展开用例红；恢复。
  - 复跑全绿、`git status --short` 干净。
- [ ] **Step 7: 类型检查** `npx pnpm@9.0.0 typecheck` 退 0；手工 eslint 新测试文件 0；提交 `feat(renderer): 渲染层快照水合、续流与展开懒拉`（一个提交，含 4 源文件 + 4 测试文件）。

---

### Task 8: 文档回填、消费面矩阵与全量门禁

**Files:**
- Create: `.omo/feature-matrices/2026-12-27-stream-snapshot-and-followups.md`（gitignored；W1–W5 矩阵）
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（附录 G 的「实施期修订」与门禁数字；§8 或相应门禁段）
- Modify: `AGENTS.md`（项目概述加第五批条目、关键文档加计划 / 设计条目、架构关键点补 stream snapshot 要点——由控制者给定文字）
- Modify: `docs/plans/2026-12-27-stream-event-followups-5.md`（文末「执行期核对」）
- Modify: `docs/dev/testing.md`（若 Task 4 之外的遗补）

**Interfaces:**
- Consumes: Task 1–7 的提交、门禁日志、测试名。
- Produces: 回填后的记录；不产生运行时接口。

- [ ] **Step 1: 消费面矩阵（`momo-feature-scope-rules` W1–W5）**
  - 跑三锚 grep 并把输出收进矩阵「W1」节：
    - `grep -rn "streamSnapshots\|hydrateFromSnapshot\|getMessageEvents\|createStreamAggregatorFromState\|buildStreamSnapshotState\|isSnapshotHydrated\|maxEventSeqByMessage" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."`
    - 展示 / 选择面锚：`grep -rnE "list[A-Z][a-zA-Z]*|候选|选择器|resource\.list|/ *命令" ...`（本次无 UI 入口，逐类写「不改 + 理由」：资源目录 / 选择器 / 命令引用 / 编辑器均不涉及，只是会话数据通路）
    - 状态读取点锚：`grep -rn "isSnapshotHydrated\|snapshotBases\|fallbackBodyByMessage\|buildEventsByMessage\|getMessages(" ...`（会话首载 / 翻页 / 重载 / 展开 / 实时批 / 重置）。
  - 矩阵行覆盖：会话首载（snapshot 响应 + hydrateFromSnapshot）、翻页 loadOlder、重载 reloadMessages（含旧 events 删除 + 快照替换）、实时续流 applyEventBatch 快照分支、展开 thinking、展开工具结果、非巨型消息（旧路径不动）、零事件消息、存量旧消息（无快照历史数据回填压缩路径）、流式巨型（压缩等价）、远端镜像消息（mirror 占位 / 豁免不变）、重置 / 登出（reset 清两张表）、`buildEventsByMessage` 旧调用方 / 测试、`session:getMessageEvents` 错误路径；每格写「改 / 不改 + 理由」；W3 反查差集为空或逐点裁定；W4 八问逐条是非题；W5 每格填自动化证据（测试文件 › 用例名）或「待负责人真机」。
  - 矩阵文件由实现者写；控制者审阅。
- [ ] **Step 2: 全量门禁（命令按 Global Constraints；先重建 `electron/dist` 与 `renderer/dist`，两个 workspace 依次各跑一遍；日志写到本 SDD 工作区的 `final-gate/`）**
  - `npx pnpm@9.0.0 build`；`npx pnpm@9.0.0 typecheck`；`npx pnpm@9.0.0 lint`；
  - `cd renderer && npx pnpm@9.0.0 vitest run`（全量）；
  - `cd electron && node scripts/test.mjs`（全量）；
  - 新 / 改测试文件手工 eslint 0 errors / 0 warnings（列出文件名）；
  - 导入环静态口径核对：`node electron/scripts/import-cycle-scan.mjs`（四个既有环 38 / 8 / 3 / 2 个成员，成员与环内边与基线一致、`stream-snapshot` 不入环）与 `node electron/scripts/import-cycle-scan.mjs --watch electron/src/main/im/stream-snapshot.ts`（退出码 0）；`cd electron && node scripts/test.mjs tests/scripts/import-cycle-lock.test.ts` 通过；
  - 真实库只读核对前后：`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT COUNT(*) FROM workspaces"` 等（与基线一致：1 个工作空间 / 哈希 `849dd74c05160b3e`；前后各一次）；
  - 无孤儿 worker：`ps -axo pid,ppid,command | grep -i vitest | grep -v grep` 为空；
  - 把失败项按性质标注：已知环境失败 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`；已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts` 单跑 3 次判别；其余失败停下报告。
- [ ] **Step 3: 文档回填**（全文由控制者在 SDD 工作区 `task-8-doc-texts.md` 给定，实现者原样落地、占位填真实门禁数字）
  - `AGENTS.md`：项目概述加第五批条目（13 条 + 快照要点 + 交叉引用设计附录 G / 计划）；关键文档列表（计划路径、设计条目补「附录 G」）；架构关键点补生产端快照要点（`streamSnapshots` 线协议、`coveredThroughSeq` 原始 MAX(seq)、`hydrateFromSnapshot` 续流与懒拉、已知限制）。
  - 设计稿：G.4 门禁数字回填、附录 G 末尾加「实施期修订」记录各任务执行期裁定 / 偏差 / 新发现限制。
  - 计划文末「执行期核对」记实际执行顺序、各任务提交范围、与计划的出入、延后项。
  - `docs/dev/testing.md` 若 Task 4 的 scope 条目措辞需调整（由控制者确认）一并落地。
- [ ] **Step 4: 提交**：`docs: 流式事件批次增量聚合——第五批（快照与候选清理）的门禁数字与文档回填`（`AGENTS.md`、设计稿、计划、testing.md；矩阵文件 gitignored 不提交）。提交后核对只含文档文件（无产品源码 / 测试文件）。
- [ ] **Step 5: 收尾自查**：`git status --short` 干净（矩阵与 `final-gate/` 日志在 gitignored 的 `.omo` / `.superpowers`）；把 SDD 工作区记录（不含日志）拷到主检出 `.superpowers/sdd/` 同名目录（由控制者做，见收尾流程）。

---

## 执行期核对（执行时填写）

- 实际执行顺序：docs 提交 `72cfe096` → Task 1 `1d92cc83` → Task 2 `b75641de` → Task 3 `c545fc4b` → Task 4 `7a5e44a1` / `2818051e` / `1fd5a0a1` → Task 5 `2e0dfeff` + 修复轮 1 `066a4975` → Task 6 `151d2e74` + 修复轮 1 `bdf19cc4` → Task 7 `429e2cb3` → Task 8 本文档提交。总 12 个代码/测试提交 + 本文档提交。
- 与计划的出入与裁定：
  - Task 1（T1-R1）：计划测试夹具 `'续写</secrecy>还在'` 与 `stripHiddenContext` 语义矛盾（`续写` 应隐藏），实现者改第二批 delta 为 `'</secrecy>续写还在'` 保留期望字面量；`CLOSE_KEEP = CLOSE.length - 1 = 9`、`OPEN_KEEP = 8`，不写死数字。
  - Task 2：按计划逐字实现；无偏离。
  - Task 3：按计划实现；头部正则锚定 `^` 无 `m`，依赖 shell 工具 `exit_code` + 空行 + `sandbox` 头部生产契约（四个生产点已核）。
  - Task 4（T4-R1）：计划变异⑤「删掉钉点断言」不会红（删断言只减覆盖），用等价形态（递归限深到两层只让三层钉失效 / 临时挪走 `authorize.ts`）自证并恢复；渲染层锁第一条匹配器 `it` 不调用 `loadSources()`（纯匹配器用例不需要源集合，且避免未使用变量），已声明为合理偏离；其余按计划。
  - Task 5：计划契约锁 9 条；评审 Important 指出「不做终态收敛」与「终态前缀续流」无锁，修复轮 1 新增 (a) 契约 1 原始状态断言（`c-open` result/success null、`d-open-*` executing、`dispatchStatuses`、JSON 不含占位串）(b) 契约 3 终态前缀续流用例 `toStrictEqual(aggregateEvents([...]))` (c) M4 builder 末尾终态收敛变异红 2 条，测试 10/10；实现者把 `dispatchStatuses` 别名改 inline 联合（纯类型，语义不变）；评审模型回退见 T1-R2。
  - Task 6（T6-R1）：计划 `coveredThroughSeq = maxSeqs.get(id) ?? maxRealSeq(wire)` 被评审指出读序缺口（`maxSeqs` 开头早读、事件/压缩快照在 `yield` 后读）；修复轮 1 删除开头全局 `maxSeqs`，流式 `coveredThroughSeq = maxRealSeq(rawEvents)`，终态分片同步段 `chunkMax = maxEventSeqByMessage(chunk)` 与 `maxRealSeq(wire)` 取 max；handler 巨型用例更新为快照响应；补 2 条陈旧 `MAX` 读序锁（3 → 5），目标两文件 109/109；`withEvents` 空快照不带 key、`maxEventSeqByMessage` 仅终态分片调用。
  - Task 7：在计划之外按控制者裁定把 Task 5 遗留的畸形 state 兜底归口到 `hydrateFromSnapshot`（构造期 try/catch + 轻量形状校验 + `console.warn` + return，不建基线不抛；四夹具错误路径用例）；`startedAt` 用单次计算值（比计划更严）；其余按计划；四目标文件 285/285。
  - 评审模型（T5-R0）：负责人指示后 Task 5 起评审与终审回到 `zhipuai-coding-plan/glm-5.4`；Task 1–4 期间因套餐 5 小时上限用 `commandcode/zai-org/GLM-5.3`（终审覆盖全部改动）。
  - 延后 Minor：见设计 G.5 第十条与台账 `.superpowers/sdd/2026-12-27-stream-event-followups-5/progress.md`（不阻塞合并，交终审分诊）。
- 门禁（2026-12-27，在 `429e2cb3` 上取数，先重建 `electron/dist` 与 `renderer/dist`，两个 workspace 依次各跑一遍；日志在 `.superpowers/sdd/2026-12-27-stream-event-followups-5/final-gate/`）：build / typecheck / lint 退 0；renderer `338` 文件 / `5712` 用例全绿；electron `847` 文件 / `10663` 用例〔`843` 文件 / `10642` 用例通过、1 文件 / 1 用例失败 = 已知环境失败（`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径 worktree 里 stderr 摘要截断在 `bad opti`）、`3` 文件 / `20` 用例平台条件跳过〕；导入环 仍是 4 个既有环 38 / 8 / 3 / 2 个成员（成员与环内边与基线一致、`stream-snapshot` 不在任何环里；`--watch electron/src/main/im/stream-snapshot.ts` 退出 0；`tests/scripts/import-cycle-lock.test.ts` 18/18 通过）；真实库只读核对前后一致（`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1'` 前后均 2 个工作空间、`SELECT name FROM workspaces` 哈希 `5d186dabfc7fdb35`、文件 SHA-256 `a329889b6522494c45a3c3cd30dd1036a9ee8b042bdd9ac53ea4ceae6ed18644`；较 12-25 基线多出的 `sculta` 由运行中的负责人 dev 实例写入〔目录 `AiProject/sculta`、created_at `2026-12-25 14:24:30` UTC〕，本批首次只读核对即已存在、门禁前后未变）；新改测试文件手工 eslint 0；无孤儿 worker。测试文件数较基线（renderer 338 / 5677、electron 846 / 10637）的净增已与新增测试文件 / 用例核对一致。
