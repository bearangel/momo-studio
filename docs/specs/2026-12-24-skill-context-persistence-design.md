# 技能上下文跨回合生效（方案 A + C）设计

> 取舍一句话「**`@技能` 发出时内联展开不变；后续回合按引用把技能正文重放回历史；压缩时把被摘要移出上下文的技能引用
> 追加在摘要末尾，提醒模型再次 @ 或 loadSkill 重载**」。
> 分支 `feat/skill-context-persistence`（2026-12-24）。上游调研记录（gitignored）：
> `.superpowers/research/2026-12-24-skill-context-persistence/survey.md`（11 个主流 harness 的对照与出处）。

## 1. 背景

### 1.1 现象（生产实录，会话「动态MCP工具服务搭建」`6a212c1d`）

用户第一条消息用 `@brainstorming` 引用了 superpowers 的 brainstorming 技能（`messages.context_json` =
`{"skills":[{"slug":"brainstorming","name":"brainstorming"}],"files":[]}`）。**第一次运行内技能加载完全正常**：
主进程把 `SKILL.md` 全文内联成 `<user-context><skill name="brainstorming">…</skill></user-context>` 放在正文之前；
模型思考逐句引用它（「Per the brainstorming skill, I should first do Look Before You Ask」），并在第一次对话里按要求发出
「理解 + 现状 + 一个问题」的消息。用户回答后进入下一回合——**技能正文不见了**：设计 2026-09-16 的 D2 把 `@技能` 定为
「一次性注入（随本条消息展开，不持久）」，`rebuildSessionContext` 重建用户行时只放裸正文（回归锁
`tests/agent/turn-reconstructor.test.ts` 第 17 条钉死），模型手里只剩基础系统提示，于是「直接开始研发」。

用真实库快照驱动生产重建函数（2026-12-24 复核）：同回合重放时首条用户消息 15,602 字符、含 `<skill name="brainstorming">`
与 HARD-GATE；后续回合重建的 71 条模型消息里**含技能正文的 0 条**。

同类影响面：`loadSkill` 工具加载的正文在后续回合会被「旧轮工具结果截断」到 2000 字符（`TOOL_RESULT_MAX_LEN`）；
压缩摘要提示词（`compaction/prompt.ts`）对「已加载的技能 / 仍生效的流程约束」没有任何要求——压缩游标之前被摘要的
`@技能` 行同样消失。

### 1.2 调研依据（一句话版；出处见 survey）

- **主流默认是「对话历史持久」**：Claude Code（「stays there across later turns… does not re-read the skill file」）、
  OpenCode V2（消息存 SQLite 含内联技能正文）、Cline、Gemini CLI、Kiro、Copilot、Cursor（`/` 调用的技能附加到消息）。
- **压缩是共同的断点**：Claude Code 重挂载每技能最近一次调用（前 5,000 tokens/技能、共 25,000）；Kiro 告诉 agent
  「摘要丢掉了哪些已加载技能 / steering 文件，由 agent 重载所需」；Copilot 摘要保留「原始用户指令 + 计划 / 待办状态」；
  Codex 保留真实用户消息（20,000 tokens 预算）并重建目录；superpowers 靠 `SessionStart(compact)` / 每请求注入引导段。
- **Codex 是唯一的逐回合派**（提示词明文「Do not carry skills across turns unless re-mentioned」），但配套给了目录常驻 +
  `skills.read` 让模型需要时重读——Momo 两者都没有。

## 2. 目标 / 非目标 / 反目标

### 目标

1. `@技能` 引用在**后续回合**仍然生效：用户行 / 插话行（steer）上的技能引用，在每次会话重建时按引用重新展开并重放。
2. **压缩之后**仍有确定性提醒：压缩摘要末尾列出被摘要移出上下文的技能引用（slug），告诉模型「若仍生效，请再次 @ 或 `loadSkill`」。

### 非目标（不改）

- `@文件` / `@文件夹` / `@会话` / `@图片` 的「一次性」语义（图片另有既有「近 2 轮重发」；D2 对其余引用不变）。
- 当前轮的内联展开、断点续跑 `rebuildTurn` 的全量重放、`loadSkill` 工具、技能索引（system prompt 已有的 Layer 1）。
- 不新增会话级「生效中的技能」状态 / 界面（方案 B，另议）。
- 不动 `context_json` 载荷形状、不动任何 IPC 通道、不动 renderer。
- 不改 `TOOL_RESULT_MAX_LEN`（2000 字截断）与 20 单位窗口 / 压缩游标的既有语义。

### 反目标

- 把重建器改成「存一份展开快照」——按引用重放、**总是当前内容**（与 Momo 图片重发先例、Claude Code 从盘重载 CLAUDE.md 同类）；
- 重放非技能引用（`@文件` 等）到后续回合；
- 给压缩摘要塞技能正文（只给清单，正文靠 `loadSkill`）；
- 让不可用的技能静默消失（必须保留与 live 同一句占位 `[skill 已不可用]`）；
- 为让回归锁通过而放宽 / 改弱它——第 17 条要按新语义改写并补新锁。

## 3. 方案与取舍

| 方案 | 内容 | 结论 |
|---|---|---|
| **A（采纳）** | 后续回合重建时对 owner 行与 steer 行的 `skills` 引用按引用重放（只重放技能；沿用既有窗口 / 压缩游标） | 与主流默认一致；改动集中在重建器；成本是每回合多出技能体积的 token（brainstorming 约 15KB ≈ 4–5k） |
| **C（采纳）** | ① 摘要提示词加一条「已加载技能 / 仍生效的流程约束要保留」；② 压缩写入时把被摘要覆盖的技能引用（slug，去重、上限 12）追加到摘要末尾 | 堵压缩断点；确定性、极小；与 Kiro「点名丢了什么」同型 |
| B（否） | 会话级「生效中的技能」进系统提示 + 界面开关（Cursor Custom Mode / Kiro `always`） | 跨压缩存活但要做状态 + IPC + 界面；需求未到，另议 |
| D（否） | 只在索引里加「每回合按需 loadSkill」提示 | 靠模型自觉（生产库 161 次 loadSkill 的前 8 名无 superpowers 系列） |

## 4. 详细设计——A：后续回合按引用重放技能正文

### 4.1 共用展开单点 `expandSkillsForHistory`（`electron/src/main/im/context-expander.ts`，新导出）

```ts
/** 历史重放用：把技能引用（{slug,name}，来自 context_json.skills 或 steer payload.context.skills）重新展开。同步、只读 */
export function expandSkillsForHistory(
  skills: ReadonlyArray<{ slug?: unknown; name?: unknown }>,
): ExpandedSkillItem[]
```

- 逐项防御：`slug` 非非空字符串或 `isValidSkillSlug` 不过 → 跳过；`name` 非字符串 → 用 slug。
- 定位复用 `resolveSkillMarkdown(slug)`（custom 根 → builtin 根 → marketplace `skill_definitions.cache_path` 同一套；
  与当前轮 / 断点续跑同一语义，不另立第二套）；命中 → `{ slug, name: found.name, body: found.body, dir: found.dir }`
  （`dir` 与 2026-12-22 的 `renderSkillBody` 头部四行一致）。
- 未命中（已删 / 解析失败）→ `{ slug, name, body: '[skill 已不可用]' }` + `logger.warn`
  （与 live 路径的降级文案与日志口径一致；`SKILL_UNAVAILABLE` 常量导出或在此文件内共用）。
- 无 IO 以外的副作用；**同步**（`fs.existsSync` / `readFileSync`，与 `resolveSkillMarkdown` 同款，单文件几 KB）。

**渲染**：直接复用 `turn-context.ts` 的 `renderTurnBody(body, { skills, files: [], images: [], droppedImages: [] })`
（输出与 live 只带技能时的 `<user-context>…</user-context>\n\n正文` 逐字同形；不新增第二套渲染）。

### 4.2 接入点

`electron/src/main/agent/turn-reconstructor.ts`：

1. **owner 单元**（`rebuildSessionContext` 的 `windowed` 循环，`if (u.kind === 'owner')` 分支的
   `messages.push({ role: 'user', content: u.row.body })`）：
   - `parseContextJson(u.row.contextJson)` → `parsed?.skills` 非空 → `expandSkillsForHistory(parsed.skills)` → 用
     `renderTurnBody` 渲染；否则原样 `u.row.body`。
   - 回执行 / 交接行的 `context_json` 是 receipt / handoff 标记而非 MessageContext → `parseContextJson` 返回 null → 不受影响。
2. **steer 事件**（`rebuildStreamMessages` 的 `case 'steer'`，`steerBody` 计算处）：
   - `opts.expandSteerContext === true`（断点续跑同回合）：维持现状（`renderTurnBody(body, context)` 全量）。
   - 否则（会话重建）：`context`（`isExpandedContext` 为真）的 `skills` 非空 → 以 `context.skills.map(s => ({slug, name}))`
     走 `expandSkillsForHistory` → `renderTurnBody(body, { skills, files: [], images: [], droppedImages: [] })`；
     否则原文。
   - 两条路径都不重放 steer 的 files / images / folders / sessions（与 owner 行同一口径）。
3. **不变**：`rebuildTurn`（resume）经 `expandTurnUserContent` 全量重放，不受影响；当前轮 live 展开不动；
   `windowed`（20 单位窗口）与 `afterTs`（压缩游标）过滤在重放之前，窗口外 / 游标之前的行自然不重放。

**缓存（实现注）**：一次 `rebuildSessionContext` 内对同一 slug 的多行引用只读一次文件（函数内或调用方一个 `Map<string, ExpandedSkillItem>`）；
`rebuildSessionContext` 的同步语义不变（无 DB IO；新增的只是窗口内技能文件的同步读，更新接口注释「保持同步零 IO」的措辞）。

## 5. 详细设计——C：压缩时保护

### 5.1 C1 摘要提示词（`electron/src/main/compaction/prompt.ts`）

在 `RULES_BLOCK` 的写作规则追加一条（措辞示意，落地时与既有三条同风格）：

- 「若对话中加载过技能（形如 `<skill name="…">` 的块）或出现明确的流程规范 / 检查清单，必须保留其名称与仍生效的约束、步骤
  （完整指令可由模型用 `loadSkill` 重新加载，摘要中可注明）。」

——只进规则块（system）；不改变五节模板与 prior 合并三句。测试：`tests/compaction/prompt.test.ts` 断言新规则在 system 里、
且不含某个旧规则被误删。

### 5.2 C2 压缩后技能引用清单（`electron/src/main/compaction/service.ts`）

新增两个纯/半纯函数（导出以便单测）：

```ts
/** 扫被摘要覆盖（created_at ≤ coveredUntil）的历史，收集 @ 过的技能引用（slug + name）。
 *  来源两处：messages.context_json.skills、steer 事件 payload.context.skills。
 *  去重（同 slug 保留最近一次 name）、按最近出现倒序、上限 12 条（按最近优先取 12，输出按时间正序）。 */
export function collectCompactedSkillRefs(sessionId: string, coveredUntil: number): Array<{ slug: string; name: string }>

/** 把技能引用清单追加到摘要末尾；清单为空 → 原样返回 summary。 */
export function appendCompactedSkillRefs(summary: string, sessionId: string, coveredUntil: number): string
```

追加文案（固定、确定，不进 LLM）：

```
[压缩时移出上下文的技能引用] brainstorming（brainstorming）、writing-plans（writing-plans）。这些技能随被摘要的历史移出了当前上下文，完整指令已不在；若其中某项仍在本会话生效（如流程规范、检查清单），请再次 @技能 引用它，或调用 loadSkill('<slug>') 重新加载。
```

（`name === slug` 时只写一次；≥2 条用顿号分隔。）

**两处调用点**（都在 `upsertSessionCompaction` 之前，且把追加后的摘要回传，使「现场摘要」与「落库摘要」同文）：

- `electron/src/main/agent/runtime-spawner.ts` `handleCompactionRequestMsg`：`generateCompaction` 之后
  `const finalSummary = appendCompactedSkillRefs(summary, sessionId, coveredUntil)` → `upsertSessionCompaction(sessionId, finalSummary, coveredUntil)`
  → `respond({ …, summary: finalSummary })`（子进程 `runCompaction` 的 `[历史压缩摘要]` 消息带上）。
- `electron/src/main/im/session-service.ts` 的 `/compact` 路径：同上，`coveredUntil = head[head.length - 1].createdAt`；
  ack 行里的摘要正文取追加后的摘要（renderer `CompactNotice` 展示的也是它）。

**语义**：`coveredUntil` 单调递增，故清单是「本会话至此被摘要覆盖的历史里 @ 过的技能」的累计去重（上限 12 条最近优先）；
`session_compactions` 只存单行、旧行不删，扫 DB 行即可重建（不依赖旧摘要里是否保留了上一次的清单——prior 合并时 LLM
把旧清单抄进新摘要无害，本轮再追加一次兜底）。上限避免长会话无限增长（12 条约 300 字）。

**预算规则（终审修复波加注）**：摘要总长仍守 `COMPACTION_SUMMARY_MAX_LEN`（4,000 字符）：追加清单后若超出，截的是 LLM 摘要正文的尾部，清单块整块保留；返回的 `finalSummary` 即 upsert / 回传 / ack 同一份。

## 6. 不变量与边界

- **不变量 1**：`context_json.skills` 为空 / 缺省 / 解析失败的行，重放后的 user 内容与改前**逐字相同**（无回归面）。
- **不变量 2**：非技能引用（files / folders / images / sessions）在任何重放路径都不出现于后续回合（D2 对其余引用不变）。
- **不变量 3**：窗口外（> 20 单位）与压缩游标之前（`created_at ≤ covered_until`）的行不重放；`rebuildTurn` 的 resume
  语义逐字不变（既有锁照旧）。
- **不变量 4**：`appendCompactedSkillRefs` 只在有引用时改 summary；无引用时 summary 与改前逐字相同。
- **不变量 5**：技能被改后，旧行重放到的是**当前**内容（按引用）；被删后重放到的是 `[skill 已不可用]` 占位 + 一条 warn。

## 7. 测试与回归锁

- `electron/tests/agent/turn-reconstructor.test.ts`：
  - **改写第 17 条**（它的旧断言「session 模式无 `<user-context>`、无 skill 正文」是 D2 旧语义）：session 模式的
    steer 带 context 时 **skills 重放、files 不重放**；resume 模式不变（全量）。
  - 新增：owner 行带 `context_json.skills` → 重建内容含 `<user-context>` + `<skill name="…">` + 正文 + 原正文，且与
    `renderTurnBody(裸正文, 同 skills)` 逐字同形；只有 files 的 owner 行 → 逐字不变；`skills+files` → 只重放 skills；
    技能缺失 → `[skill 已不可用]` 占位；压缩游标之前的 @ 行不重放；`rebuildTurn` resume 全量仍含 files。
  - steer 带 skills（context 形状为 ExpandedContext）在 session 模式 → 重放并带 `[用户中途补充] ` 前缀。
- `electron/tests/im/context-expander.test.ts`：`expandSkillsForHistory` 的 slug 防御 / 三来源定位 / 不可用占位与 warn /
  `dir` 存在时头部四行。
- `electron/tests/compaction/prompt.test.ts`：新规则在 system 中。
- `electron/tests/compaction/service.test.ts`（或新 `skill-refs.test.ts`）：`collectCompactedSkillRefs`（owner 行、
  steer 事件、去重、按最近取 12 且正序输出、覆盖时间边界）；`appendCompactedSkillRefs`（空 → 原样；非空 → 追加文案逐字）；
  `handleCompactionRequestMsg` 与 `session-service` `/compact` 两处接线（fixture 断言 upsert 的 summary 与回传 summary 同文、都含清单）。
- 复现夹具（gitignored，`repro.cjs`）：对真实库副本重跑 `rebuildSessionContext` → 第 1 条 user 消息含技能正文（改前 0 条）；本次未随修复波产出（由控制者收尾时复跑并回填结果）；行为由上述单测覆盖。

## 8. 受影响文件与消费面

| 文件 | 改动 |
|---|---|
| `electron/src/main/im/context-expander.ts` | 新导出 `expandSkillsForHistory`（+ `SKILL_UNAVAILABLE` 复用） |
| `electron/src/main/agent/turn-reconstructor.ts` | owner / steer 两处会话重建分支按引用重放 skills；注释更新 |
| `electron/src/main/compaction/prompt.ts` | RULES_BLOCK 加一条（C1） |
| `electron/src/main/compaction/service.ts` | 新增 `collectCompactedSkillRefs` / `appendCompactedSkillRefs`（C2） |
| `electron/src/main/agent/runtime-spawner.ts` | `handleCompactionRequestMsg` 追加并回传 finalSummary |
| `electron/src/main/im/session-service.ts` | `/compact` 路径追加并用于 upsert 与 ack |
| 测试（上节） | 改 1 条 + 新增 |
| 文档 | 本设计；`2026-09-16-composer-context-system-design.md` D2 行就地加注；`AGENTS.md` 架构关键点一条；实施计划 `docs/plans/2026-12-24-skill-context-persistence.md` |

消费面（`momo-feature-scope-rules` W1–W5）：本改动不是新资源类型 / 状态翻转，但仍是功能语义变更——矩阵落
`.omo/feature-matrices/2026-12-24-skill-context-persistence.md`。W1 三锚：`context_json` / `<user-context>` / `renderTurnBody` /
`rebuildSessionContext` / `session_compactions` 的消费点；四类展示面（资源目录页 / 各选择器 / 命令与 @ 引用入口 / 各编辑器）
逐类裁定「不改 + 理由」（本次不改界面：输入框 chip 与 `@` 菜单语义不变）；W4 门禁逐项回答；W5 回填证据。

## 9. 已知限制 / 已接受的取舍

- 重放只在 20 单位窗口内、压缩游标之后生效；更早的由 C2 的清单提醒模型重载——**是软提醒**（与 Kiro 同型，
  不保证模型照做）。
- 每回合多出技能体积的 token（brainstorming 约 15KB ≈ 4–5k），直到滚出窗口或被摘要；没做 Claude Code 式的
  「压缩后按预算重挂载正文」（C2 只给 slug 清单，不给正文）。
- 按引用 = 总是最新内容：技能被改后旧回合的 `@` 会显示新正文；被删后显示 `[skill 已不可用]`（不同于 Claude Code /
  Codex 的调用时快照语义）。这是有意的选择。
- C2 清单是「被摘要覆盖的历史里 @ 过的」累计去重（上限 12 条最近优先），不判断是否仍生效；同一技能只列 slug 不列调用次数。
- `loadSkill` 工具结果的旧轮 2000 字截断不变（由 A 的 `@` 重放与 C2 的清单部分弥补，改 `TOOL_RESULT_MAX_LEN` 不在本次范围）。
- 非 owner 行（回执行 / 交接行）与 system 行不走技能重放（它们的 `context_json` 不是 MessageContext）。
- 中文文案面向模型，与既有摘要头 `[此前对话压缩摘要]` 同风格；不进对话气泡正文（只在压缩摘要里；`/compact` 确认卡的摘要折叠区可展开看到）。
