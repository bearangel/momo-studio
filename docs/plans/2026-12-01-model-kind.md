# 模型用途类别（kind）能力位 + 远端拉取自动标注 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给模型行建立 `kind: chat | embedding | rerank` 用途类别能力位（三层 resolve + 拉取自动标注），消费面按用途过滤，杜绝把 chat 模型挂上向量/重排位。

**Architecture:** 数据层照抄 vision 三态先例（migration 092 列 NULL=未决定走 resolve：列→预设表→名字正则→缺省 chat）；fetch 层尽力解析远端 modality（OpenRouter 唯一可靠源）+ 名字正则兜底，拉取幂等只标新行；消费面（默认模型四卡 / agent 表单 / 引导页 / 会话内 list_models）按 kind 过滤，选项纯净、不合时已保存值显示警示行。

**Tech Stack:** Electron 主进程（CommonJS + better-sqlite3）+ React renderer（Vite）；无新依赖。

**Spec:** `docs/specs/2026-12-01-model-kind-capability-design.md`（裁决全文以此为准）；消费面矩阵 `.omo/feature-matrices/2026-12-01-model-kind.md`。

## Global Constraints

- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（ESLint error 已启用）。
- 所有注释、文档中文；标识符英文。
- renderer UI 只用语义 token（`bg-surface-*` / `text-secondary` 等），禁 Tailwind 色阶与 inline 硬编码色；图标 lucide-react 16px / stroke 1.75；状态色经 `lib/task-status.ts`。
- IPC 形态改动 = 两端同 commit + 契约测试 + 双 workspace typecheck（preload 三层 `../../../` 引 renderer `types.d.ts`）。
- electron 测试一律 `cd electron && node scripts/test.mjs tests/<path>`（ELECTRON_RUN_AS_NODE，ABI 149）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run src/<path>`。
- 涉 UI 的任务（T8/T9/T10）实现前先出静态预览交用户确认（momo-ui-preview-rules P1 门禁；控件形态与 vision 开关同位有先例，预览走 P2 三条件豁免评估）。
- Conventional Commits（`feat:` / `test:` / `refactor:`）；不动版本号。
- 新测试的用户数据目录一律经 `paths.ts` 解析函数取（禁手拼 `~/.momo-studio`）。
- migration 是内联 SQL（TS 字符串常量进 `dist/`），文件名 `092_provider_models_kind.ts`，导出 `{ up, down, name, ... }` 形态照抄 `045_provider_models_vision.ts`。

## Review Focus

（spec 未逐字覆盖、最可能咬住用户的五类输入——每行测试已挂到所属任务）

1. **远端 `/models` data 条目为 null / 非对象**（各家兼容层质量参差）——能力字段解析对 null 项跳过不炸；仅「缺字符串 id」维持现状抛错。→ T6 步骤测试。
2. **kind 列被外部工具写成非法值**（如 `'audio'`）——DB CHECK 拒绝写入；读侧 `rowToProviderModel` 对未知值归一为 NULL 走 resolve（fail-safe）。→ T2 + T4 测试。
3. **供应商列表为空时 DefaultModelSettings init**——四卡过滤不得破坏既有 `noProviders` 空态路径。→ T8 测试。
4. **addModel 带 hint 但行已存在**——幂等零写（红线 A3：拉取永不覆盖既有行）。→ T5 幂等回归锁。
5. **预设序排序与 kind 过滤叠加**——D12 预设序（新模型在前）被过滤后仍决定剩余候选顺序，过滤不得退化为 added_at 序。→ T4 测试。

---

### Task 1: ModelKind 词汇 + 预设表条目 + renderer 类型漂移修复

**Files:**
- Modify: `electron/src/main/llm/provider-presets.ts`
- Modify: `renderer/src/ipc/types.d.ts:1049-1066`（PresetModel / ProviderPreset）
- Test: `electron/tests/llm/provider-presets.test.ts`（追加用例）

**Interfaces:**
- Produces: `export type ModelKind = 'chat' | 'embedding' | 'rerank';`（provider-presets.ts 导出，零依赖叶子模块）；`PresetModel.kind?: ModelKind`；renderer `PresetModel` 补 `vision?: boolean; kind?: ModelKind`（与 electron 端对齐，修复既有漂移）。

- [ ] **Step 1: 写失败测试**——`provider-presets.test.ts` 追加：① 每个 embedding/rerank 预设条目显式带 `kind` 且 `id` 匹配 `lookupKindByName` 正则（一致性守卫，T3 落地后反向锁）；② `ModelKind` 值域恰为三值；③ 直连商新增 embedding 条目（见 Step 3 清单）存在且 `contextWindow`/`outputTokens` 为正数。
- [ ] **Step 2: 跑测试确认失败**——`cd electron && node scripts/test.mjs tests/llm/provider-presets.test.ts`，预期 FAIL（kind 字段不存在）。
- [ ] **Step 3: 实现**——`provider-presets.ts`：加 `ModelKind` 类型导出 + `PresetModel.kind?`；补直连商 embedding 条目（**可查证才录**，逐条附来源 URL 注释——候选：zhipu `embedding-3`、openai `text-embedding-3-small` / `text-embedding-3-large`、dashscope `text-embedding-v3`（及查证到的 v4）；查证不到的就不录，不留猜测行；rerank 无可查证直连条目则零录入）。
- [ ] **Step 4: 跑测试确认通过**（T1 的一致性守卫用例若依赖 T3 正则，可先注掉、T3 回补——brief 里注明）。
- [ ] **Step 5: renderer `types.d.ts`**——`PresetModel` 补 `vision?: boolean; kind?: ModelKind`（`ModelKind` 在 renderer 独立定义，与 electron 结构对齐）+ 跑 `npx pnpm@9.0.0 typecheck`。
- [ ] **Step 6: Commit**——`feat(provider): ModelKind 词汇与预设表 embedding 条目`

### Task 2: migration 092（provider_models.kind 列）

**Files:**
- Create: `electron/src/main/storage/migrations/092_provider_models_kind.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（注册）
- Test: `electron/tests/storage/migrations/092_provider_models_kind.test.ts`（新建，模式照抄 `045` 的测试）

**Interfaces:**
- Produces: `provider_models` 新列 `kind TEXT NULL CHECK (kind IS NULL OR kind IN ('chat','embedding','rerank'))`；迁移对象导出名 `migration092`。

- [ ] **Step 1: 写失败测试**——三用例（照 045 测试模式，内存库直 exec）：① `up` 后列存在且旧行全 NULL；② CHECK 拒坏值（`INSERT ... kind='audio'` 抛错）；③ `down` 重放可逆（列删除）。
- [ ] **Step 2: 跑测试确认失败**——迁移文件不存在，编译失败即红。
- [ ] **Step 3: 实现迁移**——`ALTER TABLE provider_models ADD COLUMN kind TEXT NULL` + CHECK 约束（`CREATE TRIGGER` 或表重建形式照项目既有 CHECK 先例；若 045 无 CHECK 先例则用触发器校验并注释理由——SQLite ALTER 不能带 CHECK）。
- [ ] **Step 4: 跑测试确认通过 + 注册 index.ts + 全量迁移冒烟**（`node scripts/test.mjs tests/storage/`）。
- [ ] **Step 5: Commit**——`feat(storage): migration 092 provider_models.kind 三态列`

### Task 3: 名字正则目录（lookupKindByName）

**Files:**
- Modify: `electron/src/main/llm/model-catalog.ts`
- Test: `electron/tests/llm/model-catalog.test.ts`（追加用例）

**Interfaces:**
- Produces: `export function lookupKindByName(modelName: string): ModelKind | null;`（命中返回 embedding/rerank，否则 null；**不返回 'chat'**——chat 是 resolve 缺省不是正则结论）。

- [ ] **Step 1: 写失败测试**——用例集：`text-embedding-3-small` / `embedding-3` / `bge-m3` / `bge-large-zh-v1.5` → embedding；`rerank` / `bge-reranker-v2-m3` / `jina-reranker-v2` → rerank；`glm-5.3` / `gpt-5.2` / `deepseek-chat` / `qwen3-max` → null（防误伤：普通 chat 名不得命中）。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——保守正则（`/embed/i`、`/^bge-/i` 且非 reranker、`/rerank/i`）；防误伤优先：`bge-reranker` 必须判 rerank 而非 embedding（正则顺序先 rerank）。回补 T1 留注的一致性守卫用例。
- [ ] **Step 4: 跑测试确认通过**。
- [ ] **Step 5: Commit**——`feat(llm): lookupKindByName 名字正则兜底目录`

### Task 4: provider-crud resolve 链 + DTO 富化

**Files:**
- Modify: `electron/src/main/agent/provider-crud.ts`（`ProviderModelRow` / `ProviderModel` / `rowToProviderModel` / `listProviderModels`）
- Test: `electron/tests/agent/provider-crud.test.ts`、`electron/tests/agent/provider-crud-presets.test.ts`（追加用例）

**Interfaces:**
- Produces: `export function resolveModelKind(providerId: string, modelId: string): ModelKind;`（四层链：列值→预设 `PresetModel.kind`→`lookupKindByName`→缺省 `'chat'`；**读侧对未知列值归一 NULL 走链**——Review Focus 2）；`ProviderModel` 增 `kind: ModelKind` / `kindOverride: ModelKind | null` / `effectiveVision: boolean`；`ProviderModelRow` 增 `kind: string | null`。
- Consumes: T1 `PresetModel.kind`、T2 列、T3 `lookupKindByName`。

- [ ] **Step 1: 写失败测试**——① resolve 四层逐层（列值压预设 / 预设压正则 / 正则命中 embed 名 / 缺省 chat）；② `listProviderModels` 富化：种子行（vision NULL + 预设 vision:true）→ `effectiveVision=true` 且 `vision=false`（用户列语义保留）；③ 未知列值 `'audio'`（手工 UPDATE 绕过 CHECK 模拟）→ 归一走 resolve；④ **预设序排序 × 过滤语义**（Review Focus 5）：`listProviderModels` 返回序在含 embedding 条目的预设供应商上仍按预设数组序（D12），embedding 行不被剔除（列表层不过滤——过滤是 UI 职责）。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——`resolveModelKind` 放 provider-crud.ts（spec §5.2 裁定：读侧消费方所在，零环）；`rowToProviderModel` 加三字段（effectiveVision 与 reasoning/effectiveWindow 同为 listProviderModels 单点富化）。
- [ ] **Step 4: 跑测试确认通过**（`node scripts/test.mjs tests/agent/provider-crud`）。
- [ ] **Step 5: Commit**——`feat(provider): kind resolve 链与 ProviderModel 富化`

### Task 5: setModelKind 通道 + addModel hint 落值（幂等红线）

**Files:**
- Modify: `electron/src/main/agent/provider-crud.ts`（`setProviderModelKind` / `upsertProviderModel`）、`electron/src/main/agent/provider-ipc.ts`
- Test: `electron/tests/agent/provider-crud.test.ts`、`electron/tests/agent/provider-ipc.test.ts`（追加用例）

**Interfaces:**
- Produces: `export function setProviderModelKind(providerId: string, modelId: string, kind: ModelKind | null): void;`（三态：值=覆盖 / null=清除回 resolve；坏值源头拒绝——与 `setProviderModelVision` 同构）；`upsertProviderModel` 增可选参 `hint?: { kind?: ModelKind | null }`（**行已存在 → 零写**〔红线 A3〕；新行 → 落 hint.kind）；IPC 通道 `provider:setModelKind` 与 `provider:addModel` 增可选 hint 参（照 `provider:setModelVision` 注册形态）。

- [ ] **Step 1: 写失败测试**——① `setProviderModelKind` 三态 + 坏值拒绝；② **幂等红线（Review Focus 4）**：先 `upsertProviderModel(pid, mid, true, null)` 落行，再 `upsertProviderModel(pid, mid, true, null, { kind: 'embedding' })` → 行 kind 仍 NULL；新行带 hint → 落值；③ IPC 层：`provider:setModelKind` 通道调用透传、`provider:addModel` 带 hint 透传（handler 测试照 provider-ipc.test.ts 既有模式）。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**（幂等实现：先 SELECT 存在性，存在即 return；不存在 INSERT 带 kind——或 `INSERT ... ON CONFLICT DO NOTHING` + 条件 UPDATE，二选一由实现者定，测试只锁行为）。
- [ ] **Step 4: 跑测试确认通过**。
- [ ] **Step 5: Commit**——`feat(provider): setModelKind 三态通道与拉取标注落值`

### Task 6: fetch 层远端标注（RemoteModelHint）

**Files:**
- Modify: `electron/src/main/agent/provider-crud.ts`（`fetchModelIdsFromEndpoint` / `fetchRemoteModels` / `probeModels`）
- Test: `electron/tests/agent/provider-fetch-models.test.ts`、`electron/tests/agent/provider-probe-models.test.ts`（追加用例）

**Interfaces:**
- Produces: `export interface RemoteModelHint { id: string; kind: ModelKind | null; vision: boolean | null; }`（provider-crud.ts 导出；renderer 侧 T7 镜像）；`fetchModelIdsFromEndpoint(baseUrl, apiKey, platform, timeoutMs?): Promise<RemoteModelHint[]>`；`fetchRemoteModels(providerId): Promise<RemoteModelHint[]>`；`probeModels(input): Promise<{ models: Array<{ id: string; kind: ModelKind | null }>; truncated: boolean }>`。
- Consumes: T3 `lookupKindByName`（fetch 层名字兜底与 resolve 共用同一函数——spec §6.1）。

- [ ] **Step 1: 写失败测试**——① OpenRouter 形态：data 条目带 `architecture.output_modalities: ['embeddings']` → kind=embedding；`['rerank']` → rerank；`['text']` → chat；`input_modalities` 含 `'image'` → vision=true；② 无字段端点（OpenAI 官方形态）→ `kind: null` + 名字正则兜底命中（`text-embedding-3-large` → embedding）；③ **null 条目容忍（Review Focus 1）**：data 含 `null` / 非对象项且带 id 的项正常解析不炸；缺字符串 id 项维持现状抛错；④ probeModels 新形态 + 截断标志保持。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——逐条目解析：id 先验（现状不变）→ `architecture` 形态尽力 → 名字正则兜底 → 其余字段全忽略；kind/vision 解析不出为 null（不猜）。
- [ ] **Step 4: 跑测试确认通过**（`node scripts/test.mjs tests/agent/provider-fetch-models.test.ts tests/agent/provider-probe-models.test.ts`）。
- [ ] **Step 5: Commit**——`feat(provider): 远端拉取 modality 尽力解析与名字兜底`

### Task 7: renderer 类型契约 + provider.store 透传

**Files:**
- Modify: `renderer/src/ipc/types.d.ts`（`ModelKind` / `RemoteModelHint` / `ProviderModel` 扩展 / `provider` API 面：`fetchModels` / `addModel` / `setModelKind`）
- Test: 双 workspace typecheck（契约形状由 T8–T10 组件测试消费锁定）

**Interfaces:**
- Produces: renderer `ModelKind` / `RemoteModelHint`（独立定义、结构对齐 electron）；`ProviderModel` 增 `kind / kindOverride / effectiveVision`；`provider.fetchModels(id): Promise<RemoteModelHint[]>`；`provider.addModel(id, modelId, hint?: RemoteModelHint): Promise<void>`；`provider.setModelKind(id, modelId, kind: ModelKind | null): Promise<void>`。
- Consumes: T5/T6 electron 端通道（两端同 commit——本任务与 T5/T6 在同一分支序列，typecheck 时 electron 端已就位）。

- [ ] **Step 1: 改 types.d.ts**（全量形态对齐；旧消费方不读新字段不受影响）。
- [ ] **Step 2: typecheck 双 workspace**——`npx pnpm@9.0.0 typecheck`，预期：`ProviderModelPicker` / `ProviderStep` / `DefaultModelSettings` / `ProviderModelList` 对 `fetchModels` 返回形态的既有用法**编译报错**（string[] → RemoteModelHint[]），这是 T8–T10 的入场券——**本任务不修组件**，报错清单留记录。
- [ ] **Step 3: Commit**——`feat(ipc): provider kind 契约形态（两端对齐）`

### Task 8: DefaultModelSettings 四卡过滤

**Files:**
- Modify: `renderer/src/components/settings/DefaultModelSettings.tsx`
- Test: `renderer/src/components/settings/DefaultModelSettings.test.tsx`（改/追加用例）

**Interfaces:**
- Consumes: T7 `ProviderModel.kind / effectiveVision`、`RemoteModelHint`。
- Produces: 四卡过滤语义（组件内部，无对外接口）。

- [ ] **Step 1: 静态预览**——按 momo-ui-preview-rules 出预览（四卡过滤态 / 空态 / 警示行 / 隐藏计数提示的文本 mockup），交用户确认后实现（P2 豁免评估：控件形态有 vision 先例，但过滤交互是新形态——默认走预览）。
- [ ] **Step 2: 写失败测试**——① 四卡各自过滤（向量卡只列 embedding；会话卡排除 embedding/rerank；多模态卡 = chat ∧ effectiveVision）；② **跨供应商默认填充**（供应商 A 无 embedding、B 有 → 未配置向量卡落 B 首个 embedding）；③ 无候选 → 留空 + 空态文案（不再填首启用 chat 模型——回归锁：`glm-5.3-flash` 场景断言向量卡为空）；④ **已保存值不满足过滤**（多模态卡存 glm-4.5、库里无 vision 模型）：该值**不得作为 option 出现**、Select 显示空 + 警示行（用户 2026-12-01 定稿）；⑤ futureBadge 删除、desc 更新；⑥ **noProviders 空态不被破坏（Review Focus 3）**。
- [ ] **Step 3: 跑测试确认失败**——`cd renderer && npx pnpm@9.0.0 vitest run src/components/settings/DefaultModelSettings.test.tsx`。
- [ ] **Step 4: 实现**——init 拉全部供应商模型列表（needList 扩展）+ 按 kind 派生默认；`fillModel` 按 kind 过滤；`handleFetch` 循环带 hint（T7 形态）。
- [ ] **Step 5: 跑测试确认通过 + typecheck**。
- [ ] **Step 6: Commit**——`feat(settings): 默认模型四卡按用途过滤与跨供应商默认填充`

### Task 9: ProviderModelPicker + ProviderStep 排除与 auto-pick 防线

**Files:**
- Modify: `renderer/src/components/agent/ProviderModelPicker.tsx`、`renderer/src/components/onboarding/ProviderStep.tsx`
- Test: `renderer/src/components/agent/ProviderModelPicker.test.tsx`、`renderer/src/components/onboarding/`（ProviderStep 测试，如无则新建 colocated）

**Interfaces:**
- Consumes: T7 形态。
- Produces: 组件内部过滤语义。

- [ ] **Step 1: 写失败测试**——① Picker 下拉排除 embedding/rerank；② **存量非 chat 绑定**：表单回填 embedding 模型 → 不作为 option、显示空 + 警示「请重新选择」；③ **ProviderStep 三 auto-pick 站点**（probe 合并 `merged[0]` / 自定义拉取 `r.models[0]` / 已有供应商刷新 `enabled[0]`）全部跳过非 chat（spec §7.2 硬裁定——漏一处 onboarding 会把 embedding 绑成 defaultChatModel）；④ 三处 fetch 循环带 hint（`refreshExistingFromRemote` / Picker `handleFetch`——契约回归锁，spec §6.2）。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现**——过滤函数复用（两组件共用的 `filterChatModels(models)` 小工具放 `renderer/src/lib/` 或组件内——由实现者按就近原则定，测试锁行为）。
- [ ] **Step 4: 跑测试确认通过 + typecheck**。
- [ ] **Step 5: Commit**——`feat(agent): 模型选择面排除非 chat 与 auto-pick 防线`

### Task 10: ProviderModelList kind 徽标与覆盖控件

**Files:**
- Modify: `renderer/src/components/settings/ProviderModelList.tsx`
- Test: `renderer/src/components/settings/ProviderModelList.test.tsx`（追加用例）

**Interfaces:**
- Consumes: T7 `kind / kindOverride`、T5 `provider.setModelKind`。

- [ ] **Step 1: 静态预览**（与 T8 Step 1 同批出——模型行徽标 + 三态下拉控件形态）。
- [ ] **Step 2: 写失败测试**——① embedding/rerank 行显示徽标（chat 不显）；② 三态下拉：提交值 / 提交 null（回自动）/ 控件初值取 `kindOverride` 而显示口径取 `kind`；③ `handleFetchAll` 循环带 hint（三处回归锁的最后一处）。
- [ ] **Step 3: 跑测试确认失败**。
- [ ] **Step 4: 实现**（控件与 vision 开关同位；乐观更新 + 失败回滚照 `ModelThinkingControl` 模式）。
- [ ] **Step 5: 跑测试确认通过 + typecheck**。
- [ ] **Step 6: Commit**——`feat(settings): 模型行 kind 徽标与三态覆盖控件`

### Task 11: opListModels 透传 + 口径对齐 + 工具描述

**Files:**
- Modify: `electron/src/main/agent/resource-ops.ts:1307-1323`（`opListModels`）、`electron/src/main/agent/resource-tools.ts`（`list_models` 工具描述）
- Test: `electron/tests/agent/resource-ops.test.ts`（追加用例）

**Interfaces:**
- Consumes: T4 `ProviderModel.kind / effectiveVision / effectiveWindow`。

- [ ] **Step 1: 写失败测试**——① models 字段含 `kind`（透传，**不做服务端硬过滤**——spec §7.4 裁定）；② `vision` / `contextWindow` 从 raw 用户列对齐为 `effectiveVision` / `effectiveWindow`（种子行不再误读 false/null）。
- [ ] **Step 2: 跑测试确认失败**。
- [ ] **Step 3: 实现 + 工具描述补一句**「为 agent 选对话模型时只应选 kind=chat 的行」（`resource-tools.ts` 描述文本，中英与现有描述风格一致）。
- [ ] **Step 4: 跑测试确认通过**。
- [ ] **Step 5: Commit**——`feat(resource): list_models 透传 kind 与 effective 口径对齐`

### Task 12: 全量回归 + 矩阵回填 + spec 附录

**Files:**
- Modify: `.omo/feature-matrices/2026-12-01-model-kind.md`（W5 回填测试名）、`docs/specs/2026-12-01-model-kind-capability-design.md`（附录：实施期修订）

- [ ] **Step 1: 全量验证**——`npx pnpm@9.0.0 typecheck` → `npx pnpm@9.0.0 lint` → `npx pnpm@9.0.0 test`（双 workspace；核对汇总行文件/用例数与合入基线差值 = 本计划新增）。
- [ ] **Step 2: 矩阵 W5 回填**——每格回填测试名（或显式「待验证」+ 对应验收项）；门禁第 8 条场景（存量行 NULL resolve / 预设 vision 种子行 effectiveVision / 幂等不覆盖）证据齐备。
- [ ] **Step 3: spec 附录**——实施期与设计的偏差逐条记录（附录格式照既有 spec 惯例）。
- [ ] **Step 4: Commit**——`docs: kind 能力位实施期记录与矩阵回填`

## Self-Review 记录

（写作时已自查：spec §2 目标 G1–G5 / §5–§7 全节 / §9 测试表逐行有任务承接——G1=T1–T4、G2=T6、G3=T8、G4=T9、G5=T1；§6.2 三处 fetch 循环=T8/T9/T10 契约回归锁；Review Focus 五行测试挂 T2/T4/T5/T6/T8；类型签名跨任务一致——`ModelKind` / `RemoteModelHint` / `setProviderModelKind` / `resolveModelKind` / `lookupKindByName` 在各 Interfaces 块同名同参。）
