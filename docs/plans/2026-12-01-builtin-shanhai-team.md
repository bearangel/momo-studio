# builtin 山海小队实施计划

> **修订 2026-12-01（执行中，用户裁定）**：预置机制从「TeamsPanel 一键按钮 + PresetTeamDialog」改为「**启动自动预置**」——不加任何创建入口，团队以预置方式自动就位；编排层按 `TeamRoster` 阵容数据化泛化（为插件递送团队铺路）。影响：Task 4 已按原文执行完毕（IPC 三侧 + 8 用例），其 IPC 表面由重写后的 Task 5 **删除**（编排层资产保留）；Task 5 由 renderer 一键组建**重写**为启动预置；Task 7 预览①②作废、③（引导模板入口）待用户裁决。设计稿 §7.2 已同步修订。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 系统预置 4 人通用协作团队「山海小队」（墨墨 + 驺吾/应龙/开明）：3 个 builtin agent 预置、一键组建 IPC、引导模板、Momo 2.5.0 带队纪律，并废弃 dev-team 插件。

**Architecture:** 全部复用既有机制——builtin YAML 注册链（`builtin.ts`）、预设启用链（`preset.ts`，冻结不改）、建团服务（`team.ts`）；新增编排层 `preset-team.ts` 负责「已启用不覆盖绑定」的幂等分派；renderer 侧新增 TeamsPanel 一键入口与 OnboardingWizard 推荐模板。差异轴是任务难度与过程姿态，不是工种：三成员 defaultTools 完全一致（34 件通用能力工具、零机制工具）。

**Tech Stack:** Electron 主进程（CommonJS, TypeScript strict）+ React renderer（ESM, Vite）+ SQLite（better-sqlite3, ABI 149）；vitest（electron 经 `scripts/test.mjs` 跑在 Electron node 模式）。

**Spec:** `docs/specs/2026-11-30-builtin-shanhai-team-design.md`（含消费面矩阵 `.omo/feature-matrices/2026-11-30-builtin-shanhai-team.md`）。计划从 spec 取值；执行者任务书之外以 spec 为准。

## Global Constraints

- Node 24（`nvm use 24`）；electron 测试一律经 `cd electron && node scripts/test.mjs <file>`（禁裸 vitest / 裸 node）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run <file>`
- TypeScript strict：禁 `any` / `as any` / `@ts-ignore`（ESLint error）
- 注释与文档一律中文；Conventional Commits（feat/fix/chore/docs/test/refactor）
- 测试位置：electron 单测在 `electron/tests/` 镜像 `src/` 结构；renderer 单测贴源同目录
- renderer UI：语义 token（`bg-surface-*` / `text-secondary`）、lucide-react 图标 16px stroke 1.75、禁标准 Tailwind 色阶与 inline 色值；agent 的 `iconEmoji` 是数据字段，允许 emoji
- 写路径红线：任务 / run / human_requests 只经 `lifecycle-rs.ts`——本计划零涉及；建团 / 加成员走 `team.ts` / `crud.ts` 既有服务
- 机制工具（`MECHANISM_TOOL_NAMES`，`tools/catalog-entry.ts`）不进任何新 defaultTools——按运行时角色注入（P2 红线）
- UI 新入口 / 新组件先过 `momo-ui-preview-rules` 静态预览门禁（P1），用户确认后实现
- 版本纪律：特性 commit 不动版本号；仅 Task 9 把三处 package.json alpha 号 +1

## Review Focus

1. **重复一键组建 / 既有同名团队**：不得建第二支队伍、不得改动用户已编辑的成员集 → Task 3 测试（幂等 + 外来同名团队两用例）
2. **用户已换绑的成员再组建**：模型绑定不被覆盖（`preset.ts` 的 UPDATE 是「重新启用 = 换绑」语义，编排层必须绕开）→ Task 3 测试（绑定保持用例）
3. **带 teamName/teamIcon 的 plan 经 `sanitizePlan`**：它重建 plan 对象，新字段不透传即静默丢失 → Task 6 测试（透传断言）
4. **三成员工具面混入机制工具**：会扩大越权幻觉调用面 → Task 1 测试（与 `MECHANISM_TOOL_NAMES` 零交集断言）
5. **Momo 2.5.0 再同步保用户配置**：存量行的模型三字段 + thinkingJson + deniedTools 保留 → Task 2 测试（旧版本行升级断言）

---

### Task 1: 三份 builtin YAML + catalog 三项 + 解析与工具面锁

**Files:**
- Create: `electron/resources/agents/zouwu.yaml`、`electron/resources/agents/yinglong.yaml`、`electron/resources/agents/kaiming.yaml`
- Modify: `resources/marketplace/catalog.json`（items 增 3 个 agent 内联项）
- Test: `electron/tests/agent/builtin-shanhai.test.ts`

**Interfaces:**
- Consumes: `readBuiltinManifestBySlug` / `setBuiltinAgentsDir`（`electron/src/main/agent/builtin.ts`）、`MECHANISM_TOOL_NAMES`（`electron/src/main/agent/tools/catalog-entry.ts`）、`fetchCatalog`（`electron/src/main/marketplace/client.ts`）
- Produces: 三个可按 slug 启用的 builtin 预置（`zouwu` / `yinglong` / `kaiming`），后续任务全部依赖

- [ ] **Step 1: 写失败测试**

`builtin-shanhai.test.ts`，目录 setUp 镜像 `electron/tests/agent/builtin.test.ts`（`setBuiltinAgentsDir` 指向仓库 `electron/resources/agents`）。断言：

```ts
const EXPECTED_TOOLS = [
  'read_file', 'list_files', 'exists', 'grep', 'glob',
  'write_file', 'edit_file', 'mkdir', 'mv', 'rm',
  'apply_patch', 'bash',
  'process_list', 'process_keep', 'process_kill',
  'webfetch', 'todowrite',
  'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_click',
  'browser_type', 'browser_press_key', 'browser_hover', 'browser_scroll',
  'browser_evaluate', 'browser_console_messages', 'browser_tabs', 'browser_close',
  'office_read', 'office_read_cells', 'office_copy',
  'memory_save', 'memory_search',
]; // 34 件，spec §4 逐件
const SLUGS = ['zouwu', 'yinglong', 'kaiming'];

// ① 三 YAML 过真 parser：slug/name/iconEmoji 非空、metadata.version '1.0.0'
// ② 每份 defaultTools 的 ref 列表与 EXPECTED_TOOLS 排序后逐项全等
// ③ 三份 ref 列表互为全等（统一工具面）
// ④ 与 MECHANISM_TOOL_NAMES 零交集
// ⑤ defaultSkills / defaultMcps 为空数组
// ⑥ fetchCatalog() 含 id 'agent-zouwu'/'agent-yinglong'/'agent-kaiming' 三项：
//    type 'agent'、slug 与 YAML 一致、downloadUrl ''（builtin 内联）、verificationStatus 'official'
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/builtin-shanhai.test.ts`
Expected: FAIL（YAML 不存在 / slug 找不到）

- [ ] **Step 3: 写三份 YAML + catalog 三项**

YAML 结构逐字段对齐 `electron/resources/agents/general-assistant.yaml`（apiVersion v1 / kind / metadata / spec.runtime declarative / model 块 / defaultTools 每件 `kind: builtin` + `ref: <名>`）。systemPrompt / description / iconEmoji / model 建议位**原样取 spec §5.1–5.3 全文**，一行不改。catalog 项字段对齐既有 `agent-general-assistant` 项形状（id / type / slug / name / version 1.0.0 / author 'Momo Studio' / description / readme 一句话 / tags / category 'general' / iconEmoji / verificationStatus 'official' / downloadUrl '' / checksum '' / sizeBytes 2048 / installCount 0）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/builtin-shanhai.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add electron/resources/agents/zouwu.yaml electron/resources/agents/yinglong.yaml electron/resources/agents/kaiming.yaml resources/marketplace/catalog.json electron/tests/agent/builtin-shanhai.test.ts
git commit -m "feat: 新增山海小队三名 builtin 预置（驺吾/应龙/开明）"
```

### Task 2: general-assistant 2.5.0 带队纪律增补

**Files:**
- Modify: `electron/resources/agents/general-assistant.yaml`（version 2.4.0 → 2.5.0 + systemPrompt 增段 + 头注释增一行变更记录）
- Test: `electron/tests/agent/builtin-shanhai.test.ts`（扩展，或新建 `electron/tests/agent/general-assistant-v25.test.ts`）

**Interfaces:**
- Consumes: `readBuiltinManifestBySlug`、`syncBuiltinPresetVersions`、`saveAgentDefinition`（既有）
- Produces: 2.5.0 的墨墨——启动再同步后存量行 prompt 含带队纪律、用户配置保留

- [ ] **Step 1: 写失败测试**

三组断言：
1. `readBuiltinManifestBySlug('general-assistant')` → `def.version === '2.5.0'`，`def.systemPrompt` 含「带队协作」段，且含关键词 `驺吾` / `应龙` / `开明` / `不派发`（四条路由规则在场）
2. 再同步保配置（镜像 `electron/tests/agent/builtin-resync.test.ts` 的 seed→sync→断言模式）：预置一行 `builtin-general-assistant`（version 2.4.0、modelProviderId/modelName 填 A/X、thinkingJson 非 null、deniedTools 非空）→ 调 `syncBuiltinPresetVersions()` → 行 version 2.5.0、systemPrompt 含「带队协作」、modelProviderId 仍 A、thinkingJson / deniedTools 原值保留
3. 原有段「被派发时（团队成员）」仍在（增补不替换）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/builtin-shanhai.test.ts`
Expected: FAIL（version 仍 2.4.0，prompt 无「带队协作」）

- [ ] **Step 3: 改 YAML**

systemPrompt 在「工作流」与「纪律」之间插入 spec §5.4 的「带队协作」段（**逐字取 spec**）；version 递增 2.5.0；头注释加一行 `# 2026-11-30 v2.5.0：+带队协作段（山海小队队长路由纪律，spec 2026-11-30-builtin-shanhai-team §5.4）`。

- [ ] **Step 4: 跑测试确认通过（含既有 builtin 套件回归）**

Run: `cd electron && node scripts/test.mjs tests/agent/builtin-shanhai.test.ts tests/agent/builtin.test.ts tests/agent/builtin-resync.test.ts`
Expected: 全 PASS

- [ ] **Step 5: Commit**

```bash
git add electron/resources/agents/general-assistant.yaml electron/tests/agent/builtin-shanhai.test.ts
git commit -m "feat: Momo 2.5.0 增带队协作纪律（山海小队队长路由）"
```

### Task 3: preset-team.ts 编排层（幂等不覆盖）

**Files:**
- Create: `electron/src/main/agent/preset-team.ts`
- Test: `electron/tests/agent/preset-team.test.ts`

**Interfaces:**
- Consumes: `enablePresetWithJoin`（`./preset`）、`getAgentDefinition` / `listMembers`（`./agent-queries`）、`addMember` / `generateAgentUserId`（`./crud`）、`createTeam` / `listTeams`（`./team`）、`getWorkspace`（`../workspace/crud`）、`getProvider`（`./provider-crud`）
- Produces（后续任务依赖的精确签名）:

```ts
export const SHANHAI_TEAM_NAME = '山海小队';
export const SHANHAI_TEAM_ICON = '⛰️';
export const SHANHAI_MEMBER_SLUGS = ['general-assistant', 'zouwu', 'yinglong', 'kaiming'] as const;

export interface PresetTeamBinding {
  slug: string;          // SHANHAI_MEMBER_SLUGS 之一
  modelProviderId: string; // 仅 def 未启用时消费
  modelName: string;
}
export interface EnablePresetTeamResult {
  team: Team;              // agent/types.ts 的 Team
  created: boolean;        // false = 同名团队已存在
  warnings: string[];
  joinedInstanceIds: string[]; // 本次新加入 ws 的成员（IPC 层据此启动 runtime）
}
export async function enablePresetTeam(
  workspaceId: string,
  bindings: PresetTeamBinding[],
): Promise<EnablePresetTeamResult>;
```

- [ ] **Step 1: 写失败测试**

DB / provider / workspace seed 镜像 `electron/tests/agent/team-crud.test.ts` 的 setUp（内置 YAML 目录指向仓库 resources/agents）。用例：

1. **全新建队**：seed provider → `enablePresetTeam(ws, 四个绑定)` → `created===true`、`warnings` 空、团队名「山海小队」icon `⛰️`、成员恰 4、leader 是墨墨成员实例、`joinedInstanceIds` 长度 4
2. **绑定不被覆盖**：先 `enablePresetDef({slug:'zouwu', modelProviderId:A, modelName:X})`（不经加入）→ 再 `enablePresetTeam(ws, [.., {slug:'zouwu', modelProviderId:B, modelName:Y}, ..])` → 驺吾成员在团队里，但 `getAgentDefinition('builtin-zouwu')` 的 provider 仍 A、model 仍 X（`agent:enablePreset` 换绑语义未被旁路）
3. **重复点击幂等**：连跑两次 → 第二次 `created===false`、teamId 与首次相同、成员集不变、warnings 含「已存在」、`joinedInstanceIds` 空
4. **外来同名团队不动**：手工 `createTeam(ws, '山海小队', '🚀', [别的成员])` → `enablePresetTeam` 返回该团队 `created===false`，其成员集保持「别的成员」未被增删
5. **墨墨只补成员**：预启用 `builtin-general-assistant`（绑定 A/X）且 ws 已有墨墨成员 → 全量跑 → 墨墨绑定仍 A/X、成员复用（`joinedInstanceIds` 不含墨墨）
6. **缺绑定源头拒绝**：不 seed `builtin-yinglong` 行、绑定数组缺 yinglong 项 → throw（错误信息含 yinglong）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/preset-team.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `preset-team.ts`**

文件头注释写明裁定：幂等不覆盖归编排层，`preset.ts` 冻结（其 UPDATE 路径是既有换绑语义）。流程：

1. `getWorkspace` 校验；`listTeams(workspaceId)` 查同名团队，命中即返回 `{team, created:false, warnings:['山海小队已存在，未重复创建'], joinedInstanceIds:[]}`
2. 对 `SHANHAI_MEMBER_SLUGS` 逐个按状态表分派：`getAgentDefinition('builtin-<slug>')` 为 null → 取对应 binding 调 `enablePresetWithJoin({slug, provider, model, joinWorkspaceId: ws, setAsDefault: false})`（校验由其源头拒绝）；def 在而成员不在（`listMembers(ws)` 查 `agentDefinitionId`）→ `addMember(ws, def.id, generateAgentUserId(def.slug))`；都在 → 复用
3. 工作空间无默认 agent 时把墨墨成员设默认（`setDefaultAgent`，字段名以 `workspace/crud.ts` 实际形状为准）
4. `createTeam(ws, SHANHAI_TEAM_NAME, SHANHAI_TEAM_ICON, 全部成员 instanceId, 墨墨 instanceId)`
5. 返回 `{team, created:true, warnings:[], joinedInstanceIds: 本次新加者}`

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/preset-team.test.ts`
Expected: PASS（6 用例全绿）

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/preset-team.ts electron/tests/agent/preset-team.test.ts
git commit -m "feat: 山海小队一键组建编排层（幂等不覆盖语义）"
```

### Task 4: agent:enablePresetTeam IPC 三侧接线

**Files:**
- Modify: `electron/src/main/agent/ipc.handlers.ts`（agent 命名空间，在 `agent:addMember` 处理器旁注册）
- Modify: `electron/src/preload/index.ts`（agent 段补方法）
- Modify: `renderer/src/ipc/types.d.ts`（`PresetTeamBinding` / `EnablePresetTeamResult` 同形定义 + agent surface 方法）

**Interfaces:**
- Consumes: Task 3 的 `enablePresetTeam` / `EnablePresetTeamResult` / `PresetTeamBinding`
- Produces: renderer 可调 `window.api.agent.enablePresetTeam(workspaceId, bindings)`（preload 与 types.d.ts 的方法签名 `(workspaceId: string, bindings: PresetTeamBinding[]) => Promise<EnablePresetTeamResult>`）

- [ ] **Step 1: 实现 handler（镜像 agent:addMember 同文件既有模式）**

通道名 `agent:enablePresetTeam`；handler 职责 = 参数透传 + 调 `enablePresetTeam` + 对 `result.joinedInstanceIds` 逐个走 `agent:addMember` 同款 runtime 启动调用 + 返回 result。**不改 `preset.ts` / 既有 `agent:enablePreset` handler。**

- [ ] **Step 2: preload + types.d.ts 双侧补面**

preload 在 agent 段镜像邻近方法的 `invoke<...>(...)` 写法；types.d.ts 双侧同形独立定义（repo 跨进程惯例），renderer 的 `Team` 类型已在文件内。

- [ ] **Step 3: 双 workspace typecheck + 既有套件回归**

Run: `npx pnpm@9.0.0 typecheck`，然后 `cd electron && node scripts/test.mjs tests/agent/preset-team.test.ts tests/agent/builtin-shanhai.test.ts`
Expected: typecheck 零错误；测试 PASS

- [ ] **Step 4: Commit**

```bash
git add electron/src/main/agent/ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts
git commit -m "feat: agent:enablePresetTeam IPC 三侧接线"
```

### Task 5: 预置团队自动就位（启动自动预置 + 阵容泛化 + IPC 移除）

> 修订 2026-12-01：本任务由「renderer 一键组建」重写——预览①②（对话框 + 按钮）作废，renderer 团队面零改动；原 Task 4 的 `agent:enablePresetTeam` IPC 三侧在本任务删除。

**Files:**
- Modify: `electron/src/main/agent/preset-team.ts`（阵容数据化：`TeamRoster` 接口 + `assemblePresetTeam(workspaceId, roster, bindings)` + `SHANHAI_ROSTER` 常量；状态表 / 幂等 / 绑定保护语义零变化）
- Create: `electron/src/main/agent/preset-team-bootstrap.ts`（启动预置步骤）
- Modify: `electron/src/main/index.ts`（启动序列接线，`syncBuiltinPresetVersions` 调用旁）
- Modify: `electron/src/main/agent/ipc.handlers.ts` / `electron/src/preload/index.ts` / `renderer/src/ipc/types.d.ts`（**删除** `agent:enablePresetTeam` 三侧与 `PresetTeamBinding` / `EnablePresetTeamResult` renderer 侧定义）
- Modify: `electron/tests/agent/ipc-handlers.test.ts`（删除 8 条 enablePresetTeam 用例与 must-include 通道条目）
- Modify: `electron/tests/agent/preset-team.test.ts`（接口泛化后的签名更新，用例语义保持全绿）
- Test: `electron/tests/agent/preset-team-bootstrap.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 编排语义（本体保留）；kv_store（flag，`onboarding.status` 同款 API）
- Produces: `TeamRoster` / `SHANHAI_ROSTER` / `assemblePresetTeam` / `ensureShanhaiTeamsBootstrapped()`（index.ts 启动调用入口）

- [ ] **Step 1: 写失败测试**

`preset-team-bootstrap.test.ts`（DB / provider / workspace seed 镜像 `preset-team.test.ts` 的隔离 setUp）：
1. **flag 已置跳过**：预置 `shanhaiPreset:<wsId>` flag → 跑 bootstrap → `assemblePresetTeam` 零调用
2. **无绑定来源跳过且不置 flag**：工作空间无默认 agent、无全局默认 → 跑 → 零调用、flag 未置（下次可重试）
3. **默认 agent 绑定组建 + 置 flag**：ws 默认 agent 有 provider/model → 跑 → 团队就位、flag 置位；再跑 → 零调用
4. **同名命中只置 flag**：预建同名团队 → 跑 → 不建第二支、成员集不动、flag 置位
5. **DB 失败不置位**：模拟组装抛错（如 YAML 缺失的 slug）→ 跑 → flag 未置、错误记 warn 不上抛
6. `preset-team.test.ts` 泛化改造后：`assemblePresetTeam(ws, SHANHAI_ROSTER, bindings)` 承接原六用例语义全绿

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts tests/agent/preset-team.test.ts`
Expected: bootstrap 用例 FAIL（模块不存在）；preset-team 用例 FAIL（签名变更）

- [ ] **Step 3: 实现**

1. `preset-team.ts` 泛化：`TeamRoster` 接口与 `SHANHAI_ROSTER` 常量替换原 SHANHAI_* 常量组；`enablePresetTeam` 重命名为 `assemblePresetTeam(workspaceId, roster, bindings)`（内部逐处以 roster 字段替代常量引用；状态表 / 幂等 / warning 文案不变）
2. `preset-team-bootstrap.ts`：遍历工作空间 → flag 检查 → 绑定来源回退链（**ws 默认 agent 成员 def 的 modelProviderId/modelName > 全局默认聊天模型——探索 `llm/` / provider 配置的既有 API；若不存在全局默认的既定通道，则 ws 默认一档 + 跳过，并在报告披露**）→ `assemblePresetTeam` → 团队已存在或创建成功即置 flag；全程 try/catch 记 warn 不上抛（启动不容死）
3. `index.ts` 接线：跟随该位置的既有启动模式（不阻塞启动失败路径）
4. IPC 三侧删除：handler / preload / types.d.ts / ipc-handlers.test.ts 的 enablePresetTeam 相关全部移除（`Team` 等 Task 4 未独享的类型保留）

- [ ] **Step 4: 跑测试确认通过 + IPC 移除回归**

Run: `cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts tests/agent/preset-team.test.ts tests/agent/ipc-handlers.test.ts tests/agent/builtin-shanhai.test.ts`，然后 `npx pnpm@9.0.0 typecheck`
Expected: 全 PASS（ipc-handlers 回到无 enablePresetTeam 状态）；typecheck 零错误

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/preset-team.ts electron/src/main/agent/preset-team-bootstrap.ts electron/src/main/index.ts electron/src/main/agent/ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts electron/tests/agent/preset-team-bootstrap.test.ts electron/tests/agent/preset-team.test.ts electron/tests/agent/ipc-handlers.test.ts
git commit -m "feat: 山海小队启动自动预置（阵容数据化，IPC 三侧移除）"
```

### Task 6: OnboardingPlan 增 teamName / teamIcon（双侧 + sanitize 透传 + applier）

**Files:**
- Modify: `electron/src/main/onboarding/plan-types.ts`（接口 + `isOnboardingPlan` + `sanitizePlan`）
- Modify: `electron/src/main/onboarding/plan-applier.ts`（建团名 / 图标取 plan 字段）
- Modify: `renderer/src/ipc/types.d.ts`（`OnboardingPlan` 补两可选字段）
- Test: `electron/tests/onboarding/plan-team-name.test.ts`（新建；DB setUp 镜像 `electron/tests/agent/team-crud.test.ts`，onboarding 既有测试目录存在则先镜像其 setUp）

**Interfaces:**
- Consumes: 既有 `OnboardingPlan` / `sanitizePlan` / `applyOnboardingPlan` / `createTeam`
- Produces: `OnboardingPlan.teamName?: string` 与 `OnboardingPlan.teamIcon?: string`（双侧同形）；`applyOnboardingPlan` 建团取 `plan.teamName ?? \`${workspace.name}团队\``、`plan.teamIcon ?? '🚀'`——Task 7 的模板 plan 消费

- [ ] **Step 1: 写失败测试**

用例：
1. `sanitizePlan({agents:[合法 preset 项], defaultAgentIndex:0, teamName:'山海小队', teamIcon:'⛰️'}, 白名单)` → 返回 plan 保留两字段（**透传不丢**）
2. `sanitizePlan` 对无两字段的旧形状 → plan 无这两字段（向后兼容）
3. `isOnboardingPlan` 对带 / 不带两字段的形状都 true
4. `applyOnboardingPlan`（plan 带 teamName '山海小队' + teamIcon '⛰️'，≥2 成员）→ 建团队名「山海小队」icon '⛰️'，leader = 默认 agent
5. 同上但 plan 不带两字段 → 团队名 `${ws名}团队`、icon '🚀'（既有缺省语义不变）

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/onboarding/plan-team-name.test.ts`
Expected: FAIL（字段被 sanitize 丢弃 / applier 不读）

- [ ] **Step 3: 实现三处**

`plan-types.ts`：接口加两可选字段；`isOnboardingPlan` 对两字段做「存在则必须 string」校验；`sanitizePlan` 的返回构造 `{ agents, defaultAgentIndex }` 处透传两字段（存在才带）。`plan-applier.ts`：`createTeam` 调用处两参替换。`types.d.ts`：renderer 侧补字段（注释注明与 electron 同形）。

- [ ] **Step 4: 跑测试确认通过 + 既有 onboarding 回归**

Run: `cd electron && node scripts/test.mjs tests/onboarding/plan-team-name.test.ts` 及 `grep -rl "applyOnboardingPlan\|sanitizePlan" tests/ | xargs node scripts/test.mjs`（或按目录跑 `node scripts/test.mjs tests/onboarding/`）
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/onboarding/plan-types.ts electron/src/main/onboarding/plan-applier.ts renderer/src/ipc/types.d.ts electron/tests/onboarding/plan-team-name.test.ts
git commit -m "feat: 引导方案支持预置团队名与图标（向后兼容）"
```

### Task 7: OnboardingWizard 推荐模板路径 + PlanPreviewStep 团队行

> **撤销 2026-12-01（用户裁定）**：本任务撤出本分支——用户后续有独立的入口引导重构任务，模板入口与团队行届时一并实现。`OnboardingPlan` 双字段（Task 6）保留作为能力。移交情报见设计稿 §7.1 推迟横幅（PlanPreviewStep apply 丢字段 + 幂等按成员集）。以下原文留档。

**Files:**
- Create: `renderer/src/components/onboarding/shanhai-plan.ts`（模板常量）
- Modify: `renderer/src/routes/OnboardingWizard.tsx`（模板入口）
- Modify: `renderer/src/components/onboarding/PlanPreviewStep.tsx`（团队行展示）
- Test: `renderer/src/components/onboarding/PlanPreviewStep.test.tsx`（扩展）

**Interfaces:**
- Consumes: Task 6 的 `OnboardingPlan.teamName / teamIcon`；既有 wizard 步骤流（`setPlan` / `WizardCtx`）
- Produces: `export const SHANHAI_RECOMMENDED_PLAN: OnboardingPlan`（spec §7.1 的 JSONC 逐字段：4 个 preset agent、defaultAgentIndex 0、teamName '山海小队'、teamIcon '⛰️'；reason 文案取 spec）

- [ ] **Step 1: 静态预览门禁（momo-ui-preview-rules P1）**

wizard 模板入口卡（「用推荐阵容（山海小队）」）静态预览并入 Task 5 的预览轮或单独一轮，用户确认后实现。

- [ ] **Step 2: 写失败测试**

`PlanPreviewStep.test.tsx` 扩展：plan 带 `teamName` / `teamIcon` 时渲染团队行（icon + 名 + 「队长：墨墨」）；不带时不渲染该行。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/onboarding/PlanPreviewStep.test.tsx`
Expected: FAIL

- [ ] **Step 4: 实现**

`shanhai-plan.ts` 导出模板常量（注释：确定性模板，防 LLM 生成不选山海阵容——spec §7.1）；wizard 在需求描述步骤加次级入口「用推荐阵容（山海小队）」，点击 `setPlan({...SHANHAI_RECOMMENDED_PLAN})` 并前进到预览步骤（走既有步骤推进函数，不跳过用户确认面）；`PlanPreviewStep` 增团队行。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/onboarding/PlanPreviewStep.test.tsx`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add renderer/src/components/onboarding/shanhai-plan.ts renderer/src/routes/OnboardingWizard.tsx renderer/src/components/onboarding/PlanPreviewStep.tsx renderer/src/components/onboarding/PlanPreviewStep.test.tsx
git commit -m "feat: 新装引导山海小队推荐模板"
```

### Task 10: 新装首会话就位（applyPlan 后置 ensure）

> 新增 2026-12-01（用户裁定选 B）：Task 7 撤出后暴露首启时机缺口——首启时引导未完成、bootstrap 无绑定来源跳过，团队要到第二次启动才就位。本任务在 `onboarding:applyPlan` 落库成功后对**该工作空间**补跑一次幂等预置。

**Files:**
- Modify: `electron/src/main/agent/preset-team-bootstrap.ts`（导出单工作空间入口，如 `ensureShanhaiTeamForWorkspace(workspaceId): Promise<void>`——内部沿用既有三层容错；启动路径改为循环调它）
- Modify: `electron/src/main/onboarding/ipc.handlers.ts`（applyPlan 处理器返回前 **await** 调用之〔修订 2026-12-01 裁定：消灭与 renderer listTeams 的竞态〕；**绝不让预置失败影响 applyPlan 应答**——入口永不上抛）
- Test: `electron/tests/agent/preset-team-bootstrap.test.ts`（扩展）或 onboarding 侧 handler 测试（按既有 harness 模式）

**Interfaces:**
- Consumes: Task 5 的 bootstrap 内部（flag / 绑定回退 / 幂等全部复用）
- Produces: `ensureShanhaiTeamForWorkspace(workspaceId)`（Task 10 自身消费；未来入口引导重构可继续用或随手拆除）

- [ ] **Step 1: 写失败测试**：applyPlan 落库成功后 ensure 被调（该 ws）、applyPlan 失败时**不**调、ensure 内部抛错不影响 applyPlan 应答（mock 注入）；启动循环改调单 ws 入口后既有用例仍绿
- [ ] **Step 2: 跑红**：Run `cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts`（或所在测试文件）
- [ ] **Step 3: 实现**：单 ws 入口抽取 + handler 应答前 await 接线（修订 2026-12-01 裁定：消灭 listTeams 竞态；内部容错永不上抛）
- [ ] **Step 4: 跑绿 + 回归**：bootstrap 全套件 + onboarding 既有套件 + typecheck
- [ ] **Step 5: Commit**：`feat: 引导落库后补跑预置（新装首会话就位）`

### Task 8: dev-team 插件废弃（momo-plugin 仓 + spec 标注）

**Files:**
- Delete: `../momo-plugin/plugins/dev-team/`（8 YAML + 9 SKILL.md）、`../momo-plugin/tests/devteam/`
- Modify: `../momo-plugin/README.md`（删 dev-team 段落）
- Modify: `docs/specs/2026-11-09-dev-team-plugin-design.md`（状态行改「superseded（被 2026-11-30 山海小队设计取代）」）

**Interfaces:**
- Consumes: 无（纯删除 + 文档标注；`.omo/` 历史台账保留不删）

- [ ] **Step 1: 删除与标注**

按 Files 清单执行（两个仓各自动 git add；studio 仓只改 spec 状态行）。

- [ ] **Step 2: 验证无残留引用**

Run: `cd ../momo-plugin && grep -rn "dev-team" . --include="*.json" --include="*.ts" --include="*.md" | grep -v node_modules | grep -v ".omo/"`
Expected: 除 plugins/dev-team（已删）外零命中；`npm test`（vitest run）全绿
Run: `cd /Users/stbearangel/dev/AiProject/moo-studio && grep -rn "dev-team" docs/specs/2026-11-09-dev-team-plugin-design.md | head -2` → 状态行含 superseded

- [ ] **Step 3: Commit（两仓各一）**

```bash
cd ../momo-plugin && git add -A plugins/dev-team tests/devteam README.md && git commit -m "chore: 废弃 dev-team 插件（被宿主内置山海小队取代）"
cd /Users/stbearangel/dev/AiProject/moo-studio && git add docs/specs/2026-11-09-dev-team-plugin-design.md && git commit -m "docs: dev-team 插件设计标 superseded"
```

### Task 9: 收尾与合入准备

**Files:**
- Modify: 根 / `electron/` / `renderer/` 三处 `package.json`（`2.1.0-alpha.N` → `alpha.N+1`，N 以当次实际值为准）
- Modify: `CHANGELOG.md`（研发账本 v2.x 条目，按 `docs/dev/release.md` 研发期策略）

**Interfaces:**
- Consumes: Task 1–8 全部产出

- [ ] **Step 1: 全量验证**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 test && npx pnpm@9.0.0 lint`
Expected: 三项全绿；汇总行核对文件数 / 用例数（对照 AGENTS.md 末次记录，仅允许因本特性净增）

- [ ] **Step 2: 真机验收（momo-acceptance 技能）**

按 spec §10 七场景：新装模板路径 / 存量一键幂等 / 协作链路（拆解→派发→回复组→复核→收口）/ 简单问答零派发 / Momo 2.5.0 配置保留 / 存量锚 / dev-team 消失。产出 `.omo/qa-reports/` 稳定报告；证据回填消费面矩阵 `.omo/feature-matrices/2026-11-30-builtin-shanhai-team.md` 的 W5 节（每格填测试名或报告路径）。

- [ ] **Step 3: 版本号与账本**

三处 alpha +1；CHANGELOG.md 增「内置山海小队预置协作团队」条目（引用 spec 路径）。

- [ ] **Step 4: Commit**

```bash
git add package.json electron/package.json renderer/package.json CHANGELOG.md
git commit -m "chore: 山海小队合入——alpha 号递增与研发账本"
```
