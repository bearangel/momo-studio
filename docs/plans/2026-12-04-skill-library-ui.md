# 技能库界面优化 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给技能加「本机分类」（资源库可筛选、智能体配置可整组勾选），表单新建改两栏实时预览，技能详情能看正文、能打开安装目录。

**Architecture:** 分类存主进程新表 `skill_categories`（键 = 来源 + slug），只存用户显式设置的值，缺省读时派生；`listResources` 统一给技能行填 `skillCategory`。技能目录定位与内容读取走按资源 id 解析的新通道，渲染层拿不到任意路径。界面复用现有原子件与「分组行 + 组头勾选框」模式，技能页签只换分组依据。

**Tech Stack:** Electron 主进程（CommonJS TypeScript、better-sqlite3、内联 SQL 迁移）、React + TypeScript + Tailwind（静态类名）、vitest（主进程经 `scripts/test.mjs`，渲染层裸 vitest + jsdom）。

**Spec:** `docs/specs/2026-12-04-skill-library-ui-design.md`（已批准；附录 B 设计者裁定 R1–R21，附录 C 预览定值清单 C1–C13）。消费面矩阵：`.omo/feature-matrices/2026-12-04-skill-library.md`。

## Global Constraints

- 分支 `feat/skill-library-ui`，在隔离 worktree 里做（执行时按 using-git-worktrees 建；依赖可用 `cp -Rc` 从主检出克隆，原生模块已是 Electron ABI）。
- 代码注释、文档、commit message 一律中文；标识符英文；TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。
- Conventional Commits（`feat:` / `fix:` / `test:` / `docs:` / `chore:` / `refactor:`）；特性提交不动版本号。
- 写技能目录的仍只有 `form-create.ts` / `zip-uploader.ts` / `git-import.ts` / `resource-ops.ts` 的 `opCreateSkill` 四处；分类写入只经 `storage/skill-categories/repo.ts`。
- IPC 成对修改：通道名、参数位置、`electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`、主进程类型在同一任务内一起改，并补契约测试（任务 6）。
- 子进程可达的模块禁顶层 `import electron`；`shell.showItemInFolder` 只在 `resource/ipc.handlers.ts` 里调。
- Tailwind 类名必须是静态字面量，不得拼接。
- 渲染层新代码只用语义 token 与 lucide 图标（16px / stroke 1.75，组头文件夹 14px），禁 emoji、禁标准色阶类、禁 inline 颜色。
- 测试位置：主进程 `electron/tests/`（镜像 `src/`），渲染层贴源（`Foo.test.tsx` 与 `Foo.tsx` 同目录）。
- 主进程测试命令：`cd electron && node scripts/test.mjs tests/<路径>.test.ts`（不许裸 vitest / 裸 node）。渲染层：`cd renderer && npx pnpm@9.0.0 vitest run src/<路径>.test.tsx`。
- 全量门禁：`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`、两个 workspace 全量测试。
- 分类名规则（唯一校验点）：trim 后 1–40 个码点，不含换行 / 制表符 / 控制字符；不合法抛中文错误。
- 常量：`未分类`、`系统预置`（主进程导出，渲染层在 `lib/resource-helpers.ts` 手工镜像 + 契约测试）。
- 详情面板宽度：默认 384、下限 280、**上限 720**（原 560）。
- 新建弹窗：宽 1000，两栏等宽、间距 20px，高度由右栏预览卡的 `basis-[600px]` 驱动（与智能体配置弹窗的 `basis-[628px]` 同一套滚动契约）。

## Review Focus

规格隐含、但没有任务测试直接覆盖、最可能咬到使用者的五种输入——每条都已把测试钉到负责的任务：

1. **分类名非法**（全空白 / 41 个字符 / 含换行）→ 拒绝，且技能文件与分类表都零写入 → 任务 4「非法分类名拒绝且零写」、任务 5 各入口的「非法名零落盘」。
2. **数据库未就绪或没跑迁移** → 技能列表照常返回，分类全部落缺省，不抛 → 任务 2「分类表不可读时全部落缺省」。
3. **SKILL.md 没有 frontmatter 或缺 name** → 详情照常显示全文，不报错 → 任务 3「缺 frontmatter 不抛」。
4. **技能目录被手动删掉 / 插件目录缺失** → 详情显示路径与禁用的「在文件夹中显示」按钮，内容段显示错误行，不白屏 → 任务 10「dirExists=false」。
5. **渲染层拿到不带 `skillCategory` 的旧数据** → 回落「未分类」，不出现空组名 → 任务 8「缺字段回落未分类」、任务 11 同名用例。

---

## 文件结构

**主进程（新建）**

- `electron/src/main/storage/migrations/095_skill_categories.ts` — 迁移 095。
- `electron/src/main/storage/skill-categories/repo.ts` — 分类表读写（唯一写入口）。
- `electron/src/main/skill/category-rules.ts` — 叶子模块：常量、校验、缺省派生、批量填充（依赖注入，零运行时 import）。
- `electron/src/main/skill/category.ts` — 编排：装配依赖、`setSkillCategory`。
- `electron/src/main/skill/locate.ts` — 四来源定位技能目录。
- `electron/src/main/skill/content.ts` — 读 SKILL.md、列文件。

**主进程（修改）**：`migrations/index.ts`、`resource/types.ts`、`resource/library.ts`、`resource/ipc.handlers.ts`、`skill/form-create.ts`、`skill/zip-uploader.ts`、`skill/git-import.ts`、`plugin/assembly.ts`、`agent/resource-ops.ts`、`agent/tools/resource-tools.ts`、`preload/index.ts`、`resources/skills/create-skill/SKILL.md`。

**渲染层（新建）**：`components/resource-library/SkillCategoryField.tsx`。

**渲染层（修改）**：`ipc/types.d.ts`、`lib/resource-helpers.ts`、`stores/resource.store.ts`、`components/resource-library/{TypePageShell,ResourceCard,ResourceDetail,SkillCreateDialog,GitImportDialog}.tsx`、`components/agent/{UploadSkillDialog,CapabilityPanel}.tsx`、`components/agent/capability-panel-model.ts`。

**文档**：`AGENTS.md`、`docs/dev/design-system.md`、消费面矩阵 W5。

---

### Task 1: 迁移 095 与分类表 repo

**Files:**
- Create: `electron/src/main/storage/migrations/095_skill_categories.ts`
- Modify: `electron/src/main/storage/migrations/index.ts`（094 之后登记）
- Create: `electron/src/main/storage/skill-categories/repo.ts`
- Test: `electron/tests/storage/skill-categories-repo.test.ts`

**Interfaces:**
- Produces: `migration095`（导出形状同 `094_team_capabilities.ts` 的 `migration094`）；repo 三函数——
  - `getSkillCategoryMap(): Map<string, string>`（键 `${source}:${slug}`）
  - `upsertSkillCategory(source: ResourceSource, slug: string, category: string): void`
  - `deleteSkillCategoryRow(source: ResourceSource, slug: string): void`

- [ ] **Step 1: 写失败测试**（夹具：真实迁移链，仿 `tests/agent/team-capabilities.test.ts` 的 `runMigrations` / `closeDb` 写法）

```ts
it('迁移 095 建表：四列、联合主键', () => {
  runMigrations();
  const cols = getDb().prepare('PRAGMA table_info(skill_categories)').all() as Array<{ name: string; pk: number }>;
  expect(cols.map((c) => c.name)).toEqual(['source', 'slug', 'category', 'updated_at']);
  expect(cols.filter((c) => c.pk > 0).length).toBe(2);
});
it('同来源同 slug 重复设置是覆盖，不是两行', () => {
  runMigrations();
  upsertSkillCategory('custom', 'a', '一');
  upsertSkillCategory('custom', 'a', '二');
  expect(getSkillCategoryMap()).toEqual(new Map([['custom:a', '二']]));
});
it('同 slug 不同来源各占一行；删行幂等', () => {
  upsertSkillCategory('custom', 'a', '一');
  upsertSkillCategory('builtin', 'a', '二');
  expect(getSkillCategoryMap().size).toBe(2);
  deleteSkillCategoryRow('custom', 'a');
  deleteSkillCategoryRow('custom', 'a');
  expect(getSkillCategoryMap()).toEqual(new Map([['builtin:a', '二']]));
});
it('迁移 SQL 重复执行不炸', () => {
  expect(() => getDb().exec(migration095.sql)).not.toThrow();
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/storage/skill-categories-repo.test.ts`，预期：模块不存在 / 表不存在。
- [ ] **Step 3: 实现** — 迁移 SQL（内联字符串）：`CREATE TABLE IF NOT EXISTS skill_categories (source TEXT NOT NULL, slug TEXT NOT NULL, category TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (source, slug))`，登记进 `migrations/index.ts` 数组末尾。repo 全同步 better-sqlite3；upsert 用 `INSERT … ON CONFLICT(source, slug) DO UPDATE SET category = excluded.category, updated_at = excluded.updated_at`（禁 `INSERT OR REPLACE`）。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2，预期 3 passed。
- [ ] **Step 5: 提交** — `git commit -m "feat: 技能分类表（迁移 095）与读写 repo"`

---

### Task 2: 分类规则（叶子模块）与列表读侧

**Files:**
- Create: `electron/src/main/skill/category-rules.ts`
- Create: `electron/src/main/skill/category.ts`
- Modify: `electron/src/main/resource/types.ts`（`ResourceItem` 加 `skillCategory?: string`）
- Modify: `electron/src/main/resource/library.ts`（`return items` 之前填充）
- Modify: `electron/src/main/plugin/assembly.ts`（`listAllPluginSkills` 返回项加 `pluginName`）
- Modify: `renderer/src/ipc/types.d.ts`（`ResourceItem` 加 `skillCategory?: string`）
- Test: `electron/tests/skill/category-rules.test.ts`、`electron/tests/resource/library.test.ts`（追加）

**Interfaces:**
- Consumes: 任务 1 的 `getSkillCategoryMap`。
- Produces:
  - `category-rules.ts`：`SKILL_CATEGORY_UNCATEGORIZED = '未分类'`、`SKILL_CATEGORY_BUILTIN = '系统预置'`、`SKILL_CATEGORY_MAX_CODE_POINTS = 40`；`interface SkillCategoryDeps { categoryMap: Map<string, string>; pluginSkillName: (slug: string) => string | undefined }`；`normalizeSkillCategory(raw: string): string`；`defaultSkillCategory(source: ResourceSource, pluginName: string | undefined): string`；`resolveSkillCategory(source: ResourceSource, slug: string, deps: SkillCategoryDeps): string`；`applySkillCategories(items: ResourceItem[], deps: SkillCategoryDeps): void`（就地写 `skillCategory`，只动 `type === 'skill' && installed` 的行）。
  - `category.ts`：`loadSkillCategoryDeps(): SkillCategoryDeps`。
  - `listAllPluginSkills()` 返回 `Array<{ slug; cachePath; pluginId; pluginName }>`，`pluginName` = manifest `name`，没有则插件 id。

- [ ] **Step 1: 写失败测试** `electron/tests/skill/category-rules.test.ts`

```ts
const deps = (map: Record<string, string> = {}, plugins: Record<string, string> = {}): SkillCategoryDeps => ({
  categoryMap: new Map(Object.entries(map)),
  pluginSkillName: (slug) => plugins[slug],
});
it('normalize：trim；全空白、超 40 码点、含换行都抛中文错误', () => {
  expect(normalizeSkillCategory('  数据库  ')).toBe('数据库');
  expect(normalizeSkillCategory('字'.repeat(40))).toHaveLength(40);
  expect(() => normalizeSkillCategory('   ')).toThrow(/分类/);
  expect(() => normalizeSkillCategory('字'.repeat(41))).toThrow(/分类/);
  expect(() => normalizeSkillCategory('数据\n库')).toThrow(/分类/);
});
it('优先级：用户值 > 插件名 > 系统预置 > 未分类', () => {
  expect(resolveSkillCategory('hub', 'x', deps({ 'hub:x': '数据库' }))).toBe('数据库');
  expect(resolveSkillCategory('plugin', 'p', deps({}, { p: 'Office Pro' }))).toBe('Office Pro');
  expect(resolveSkillCategory('plugin', 'p', deps())).toBe('未分类');
  expect(resolveSkillCategory('builtin', 'b', deps())).toBe('系统预置');
  expect(resolveSkillCategory('custom', 'c', deps())).toBe('未分类');
});
it('applySkillCategories：只动已安装的技能行，就地写 skillCategory', () => {
  const skill = { id: 'custom-skill-c', type: 'skill', source: 'custom', slug: 'c', name: 'c', description: '', installed: true, installable: false, removable: true } as ResourceItem;
  const agent = { id: 'builtin-agent-a', type: 'agent', source: 'builtin', slug: 'a', name: 'a', description: '', installed: true, installable: false, removable: false } as ResourceItem;
  applySkillCategories([skill, agent], deps({ 'custom:c': 'superpowers' }));
  expect(skill.skillCategory).toBe('superpowers');
  expect(agent.skillCategory).toBeUndefined();
});
```

在 `electron/tests/resource/library.test.ts` 追加（夹具写法沿用该文件对 `listInstalled`〔`skill/zip-uploader`〕的既有桩；分类行直接经任务 1 的 repo 写入）：

```ts
it('listResources：技能行带 skillCategory（用户值优先），非技能行不带', async () => {
  // 桩：listInstalled 返回一条 source='custom'、slug='fx' 的技能；upsertSkillCategory('custom', 'fx', '数据库')
  const items = await listResources({ type: 'skill' });
  expect(items.find((i) => i.slug === 'fx')?.skillCategory).toBe('数据库');
});
it('分类表不可读时全部落缺省且不抛', async () => {
  // 不跑迁移直接调用：同一条夹具技能行的 skillCategory === '未分类'
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/skill/category-rules.test.ts tests/resource/library.test.ts`，预期：模块不存在。
- [ ] **Step 3: 实现**
  - `category-rules.ts` 不 import 任何运行时模块（只 `import type`）。`resolveSkillCategory`：有用户值（trim 后非空）即返回；`plugin` → `deps.pluginSkillName(slug) ?? 未分类`；`builtin` → 系统预置；其余未分类。
  - `category.ts`：`loadSkillCategoryDeps()` 读 repo；读失败（没跑迁移等）`logger.warn` 并用空 Map。`pluginSkillName` 用 `listAllPluginSkills()` 建 `slug → pluginName`。
  - `library.ts`：`return items` 之前 `applySkillCategories(items, loadSkillCategoryDeps())`，整段 try/catch——失败只 warn，列表照常返回。
  - 两侧 `ResourceItem` 类型各加 `skillCategory?: string`（注释：仅技能行携带，非空）。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2；再跑 `npx pnpm@9.0.0 typecheck`（两侧类型成对改）。
- [ ] **Step 5: 提交** — `git commit -m "feat: 技能分类规则与列表读侧——技能行带 skillCategory，缺省按来源派生"`

---

### Task 3: 技能目录定位与内容读取

**Files:**
- Create: `electron/src/main/skill/locate.ts`
- Create: `electron/src/main/skill/content.ts`
- Test: `electron/tests/skill/locate.test.ts`、`electron/tests/skill/content.test.ts`

**Interfaces:**
- Produces:
  - `locateSkillDir(source: ResourceSource, slug: string): string | null`
  - `interface SkillContent { dir: string; dirExists: boolean; skillMd: string; body: string; frontmatter: SkillFrontmatter | null; files: Array<{ path: string; size: number }>; truncated: boolean; filesTruncated: boolean }`
  - `SKILL_MD_MAX_BYTES = 256 * 1024`、`SKILL_FILES_MAX = 300`
  - `readSkillContent(dir: string): SkillContent`（目录不存在时 `dirExists: false`、其余字段为空值，不抛）

- [ ] **Step 1: 写失败测试**（真实临时目录；hub 用 `skill_definitions` 行的 `cache_path`，插件用 `upsertPlugin` + 清单 `components.skills`）

```ts
// locate.test.ts
it('四来源各能定位：自定义（须有 .sha256）、系统预置、hub（skill_definitions.cache_path）、插件', () => { /* 四条断言非 null */ });
it('自定义目录缺 .sha256 标记 → null；不存在的 slug → null；smithery → null', () => { /* … */ });
it('符号链接指向根目录之外 → null', () => { /* 自定义目录做成指向 tmp 外的链接 */ });
// content.test.ts
it('正常解析：frontmatter 字段、正文不含 frontmatter、文件清单跳过 .sha256 与点文件', () => {
  // 目录：SKILL.md（---\nname: A\ndescription: d\n---\n# 标题\n正文）、.sha256、.DS_Store、references/x.md
  const c = readSkillContent(dir);
  expect(c.frontmatter?.name).toBe('A');
  expect(c.body.trim()).toBe('# 标题\n正文');
  expect(c.files.map((f) => f.path)).toEqual(['references/x.md']);
  expect(c.dirExists).toBe(true);
});
it('缺 frontmatter 不抛：frontmatter 为 null，body 等于全文', () => { /* 只有正文的 SKILL.md */ });
it('SKILL.md 超 256 KB 被截断并标 truncated；文件超 300 个标 filesTruncated；不跟随符号链接', () => { /* … */ });
it('目录不存在：dirExists=false，不抛', () => { expect(readSkillContent(path.join(tmp, 'nope')).dirExists).toBe(false); });
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/skill/locate.test.ts tests/skill/content.test.ts`
- [ ] **Step 3: 实现**
  - `locate.ts`：自定义 = `getSkillsDir()/<slug>`（须有 `.sha256` 与 `SKILL.md`）；系统预置 = `resolveBuiltinSkillsDir()/<slug>`；hub / marketplace = `skill_definitions.cache_path`（按 slug 查，行不存在走自定义兜底）；插件 = `listAllPluginSkills()` 里的 `cachePath`。命中后 `realpathSync`，必须仍在对应根目录内，否则 null。读库失败按不存在处理。
  - `content.ts`：frontmatter 分离用 `skill/loader.ts` 同款正则但**不抛**（匹配不上或 YAML 解析失败 → `frontmatter: null`、`body` = 全文）。文件清单递归：跳过 `.sha256`、`.installed`、以 `.` 开头的文件与目录，`lstat` 是链接就跳过；按路径排序。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 技能目录四来源定位与 SKILL.md 内容读取"`

---

### Task 4: 设置分类的编排入口

**Files:**
- Modify: `electron/src/main/skill/category.ts`
- Test: `electron/tests/skill/category-rules.test.ts`（同文件追加，桩 `locateSkillDir` 与 `broadcastResourceChanged`）

**Interfaces:**
- Consumes: 任务 1 repo、任务 2 `normalizeSkillCategory`、任务 3 `locateSkillDir`、`resource/changed-emit.ts` 的 `broadcastResourceChanged`。
- Produces: `setSkillCategory(source: ResourceSource, slug: string, category: string | null): void`。

- [ ] **Step 1: 写失败测试**

```ts
it('技能未安装 → 抛中文错误，分类表零写入', () => {
  locateSkillDirMock.mockReturnValue(null);
  expect(() => setSkillCategory('custom', 'ghost', '数据库')).toThrow(/未安装/);
  expect(getSkillCategoryMap().size).toBe(0);
});
it('非法分类名拒绝且零写；合法名写入；null 删行；成功后广播', () => {
  locateSkillDirMock.mockReturnValue('/tmp/x');
  runMigrations();
  expect(() => setSkillCategory('custom', 'a', '  ')).toThrow(/分类/);
  expect(getSkillCategoryMap().size).toBe(0);
  setSkillCategory('custom', 'a', ' 数据库 ');
  expect(getSkillCategoryMap().get('custom:a')).toBe('数据库');
  setSkillCategory('custom', 'a', null);
  expect(getSkillCategoryMap().has('custom:a')).toBe(false);
  expect(broadcastMock).toHaveBeenCalledTimes(2);
});
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/skill/category-rules.test.ts`
- [ ] **Step 3: 实现** — 顺序固定：定位（null → 抛）→ `category !== null` 时 `normalizeSkillCategory` → repo upsert / 删行 → `broadcastResourceChanged()`。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: setSkillCategory——存在性校验、分类名校验、写入与资源变更广播"`

---

### Task 5: 三个创建入口带分类

**Files:**
- Modify: `electron/src/main/skill/form-create.ts`、`electron/src/main/skill/zip-uploader.ts`、`electron/src/main/skill/git-import.ts`
- Modify: `renderer/src/ipc/types.d.ts`（`SkillCreateInput.category?: string`）
- Test: `electron/tests/skill/form-create.test.ts`、`electron/tests/skill/upload-zip.test.ts`、`electron/tests/skill/git-import.test.ts`（各追加）

**Interfaces:**
- Consumes: `normalizeSkillCategory`（任务 2）、`upsertSkillCategory`（任务 1；写入后目录已存在，直接走 repo，不经 `setSkillCategory`，避免 `zip-uploader → category → locate → zip-uploader` 成环）。
- Produces: `SkillCreateInput.category?: string`；`uploadSkillZip(buffer: Buffer, filename: string, category?: string)`；`importGitRepoSkills(importId: string, deps = {}, category?: string)`。**留空（undefined 或全空白）= 不改动已有分类。**

- [ ] **Step 1: 写失败测试**（三处都用真实迁移链，断言直接读 `getSkillCategoryMap()`）

```ts
// form-create.test.ts
it('带 category：写文件成功后记分类；留空：不记；非法名：零落盘（目录不存在、无分类行）', () => { /* … */ });
// upload-zip.test.ts
it('同 hash 跳过的技能也记分类；留空不动已有行', () => { /* 先上传一次并归类，再带新分类重传同包 → 分类更新 */ });
it('中途抛错（第二个技能与插件同名）：抛错前已处理的记分类，之后的与留空的不记', () => { /* … */ });
// git-import.test.ts
it('imported 全部记分类（含跳过的），failures 不记；留空不动', () => { /* … */ });
it('非法分类名：抛错且导入会话不被消费（可带正确分类重试）', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/skill/form-create.test.ts tests/skill/upload-zip.test.ts tests/skill/git-import.test.ts`
- [ ] **Step 3: 实现**
  - 三处共同：入口先 `normalizeSkillCategory`（留空跳过），校验先于任何写盘。
  - `form-create.ts`：`SkillCreateInput` 加可选 `category`；写完 `.sha256` 后 `upsertSkillCategory('custom', slug, normalized)`。
  - `zip-uploader.ts`：在 `finally` 里给**抛错前已推入结果数组**的技能记分类（正常结束同样覆盖），之后异常照常上抛。
  - `git-import.ts`：会话消费之前校验分类名；循环结束后对 `imported` 的每个 slug 记分类。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 表单 / zip / Git 三个创建入口支持可选分类（留空不改动已有分类）"`

---

### Task 6: IPC 通道、preload 与类型

**Files:**
- Modify: `electron/src/main/resource/ipc.handlers.ts`
- Modify: `electron/src/preload/index.ts`（`resource` 命名空间）
- Modify: `renderer/src/ipc/types.d.ts`（`SkillContent` 与 `resource` 方法签名）
- Test: `electron/tests/resource/ipc-handlers.test.ts`（追加）、`electron/tests/ipc/preload-skill-category-contract.test.ts`（新建，仿同目录 `preload-hub-channel-contract.test.ts` 的源码读取做法）

**Interfaces:**
- Consumes: `setSkillCategory`（任务 4）、`locateSkillDir` / `readSkillContent`（任务 3）、`parseResourceId`（`resource/types.ts`）。
- Produces（渲染层 → 主进程，`invoke`）:
  - `resource:setSkillCategory(id: string, category: string | null): Promise<void>`
  - `resource:getSkillContent(id: string): Promise<SkillContent>`
  - `resource:revealSkillInFolder(id: string): Promise<{ ok: true }>`
  - `resource:uploadSkill(data, filename, category?)`、`resource:createSkill(SkillCreateInput)`、`resource:importGitRepoSkills(importId, category?)`
  - 渲染层 `SkillContent` 与主进程同形；`ApiSurface.resource` 加 `setSkillCategory` / `getSkillContent` / `revealSkillInFolder`。

- [ ] **Step 1: 写失败测试**

```ts
// ipc-handlers.test.ts（沿用本文件既有的 ipcMain 桩机制）
it('setSkillCategory：非技能类型的 id 被拒；技能 id 透传 (source, slug, category)', () => { /* … */ });
it('getSkillContent / revealSkillInFolder：目录定位不到抛中文错误；定位到则读内容 / 调 showItemInFolder 且路径以 SKILL.md 结尾', () => { /* … */ });
it('uploadSkill / importGitRepoSkills 把可选分类参数透传给服务函数', () => { /* … */ });
// preload-skill-category-contract.test.ts
it('preload 的 resource 命名空间含三条新通道，通道名与主进程 handler 一致', () => { /* 读取两份源码比对通道名字面量 */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/resource/ipc-handlers.test.ts tests/ipc/preload-skill-category-contract.test.ts`
- [ ] **Step 3: 实现**
  - 三个新 handler 都先 `parseResourceId(id)`，`type !== 'skill'` 抛 `仅技能支持此操作`。
  - reveal：`shell.showItemInFolder(path.join(dir, 'SKILL.md'))`；`dirExists` 为 false 时抛 `技能目录不存在：<dir>`。
- [ ] **Step 4: 跑测试确认通过，并跑 `npx pnpm@9.0.0 typecheck`**（两侧类型成对改）。
- [ ] **Step 5: 提交** — `git commit -m "feat: 技能分类 / 内容 / 定位三条 IPC 与 preload 桥，契约测试锁定"`

---

### Task 7: 会话内工具（`create_skill` 与 `resource_list`）

**Files:**
- Modify: `electron/src/main/agent/resource-ops.ts`（`opCreateSkill`、`opList`）
- Modify: `electron/src/main/agent/tools/resource-tools.ts`（`create_skill` schema 与描述）
- Modify: `electron/resources/skills/create-skill/SKILL.md`（复述一步补「分类」）
- Test: `electron/tests/agent/resource-ops.test.ts`（追加）

**Interfaces:**
- Consumes: `normalizeSkillCategory`、`upsertSkillCategory`、`loadSkillCategoryDeps` + `resolveSkillCategory`（任务 1 / 2）。
- Produces: `create_skill` 可选入参 `category: { type: 'string' }`；`resource_list` 的 skills 条目 `{ slug, name, source, category }`。

- [ ] **Step 1: 写失败测试**

```ts
it('create_skill 带 category：安装成功且分类表有该行；非法名：零落盘（目录不存在）', () => { /* … */ });
it('resource_list 的 skills 条目带 category（用户值或缺省）', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd electron && node scripts/test.mjs tests/agent/resource-ops.test.ts`
- [ ] **Step 3: 实现** — `opCreateSkill` 在任何写盘前归一化分类；写完后记行。`opList` 的 skills 用 `resolveSkillCategory(s.source, s.slug, loadSkillCategoryDeps())`。工具描述补一句「可选 category：技能归属的分类名」。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: create_skill 支持可选分类，resource_list 的技能条目带分类"`

---

### Task 8: 渲染层地基（常量镜像、分类控件、分组纯函数）

**Files:**
- Modify: `renderer/src/lib/resource-helpers.ts`
- Modify: `renderer/src/components/agent/capability-panel-model.ts`
- Create: `renderer/src/components/resource-library/SkillCategoryField.tsx`
- Test: `renderer/src/lib/resource-helpers.test.ts`、`renderer/src/components/agent/capability-panel-model.test.ts`、`renderer/src/components/resource-library/SkillCategoryField.test.tsx`

**Interfaces:**
- Produces:
  - `resource-helpers.ts`：`SKILL_CATEGORY_UNCATEGORIZED = '未分类'`、`SKILL_CATEGORY_BUILTIN = '系统预置'`。
  - `capability-panel-model.ts`：`skillCategoryOf(item: Pick<ResourceItem, 'skillCategory'>): string`；`interface SkillCategoryGroup { key: string; label: string; items: ResourceItem[] }`；`groupSkillsByCategory(items: ResourceItem[]): SkillCategoryGroup[]`（顺序：系统预置 → 其余按名称 → 未分类；同名合并为一组）。
  - `SkillCategoryField.tsx`：`categoryCandidates(items: Array<{ skillCategory?: string }>): string[]`（去重、排序、不含未分类）；组件 props `{ id?: string; value: string; onChange: (next: string) => void; candidates: readonly string[]; placeholder?: string; allowClear?: boolean; onClear?: () => void }`。

- [ ] **Step 1: 写失败测试**

```ts
// resource-helpers.test.ts
it('分类常量与主进程 category-rules.ts 逐字一致', () => { /* 读 electron/src/main/skill/category-rules.ts 源码，正则取两个字面量比对 */ });
// capability-panel-model.test.ts
it('缺 skillCategory 字段回落未分类；与缺省同名的分类合并为一组', () => { /* … */ });
it('组顺序：系统预置 → 其余按名称 → 未分类', () => {
  const groups = groupSkillsByCategory([mk('未分类'), mk('数据库'), mk('superpowers'), mk('系统预置')]);
  expect(groups.map((g) => g.label)).toEqual(['系统预置', 'superpowers', '数据库', '未分类']);
});
// SkillCategoryField.test.tsx
it('输入即过滤候选；Enter 确认（命中候选取候选，否则取输入）；↑↓ 移动；Esc 还原并收起；allowClear 时点叉号调 onClear', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/lib/resource-helpers.test.ts src/components/agent/capability-panel-model.test.ts src/components/resource-library/SkillCategoryField.test.tsx`
- [ ] **Step 3: 实现** — 控件按 C12：文本框（`Input` 原子件）+ 绝对定位的候选列表；首项「新建「<输入>」（Plus 14px，仅当输入非空且不在候选里）」，其后候选各带 Folder 14px；下拉项高 28px。纯受控，不调 IPC。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 渲染层分类常量镜像、分类控件与按分类分组纯函数"`

---

### Task 9: 资源库技能页（筛选、搜索、卡片、面板宽度）

**Files:**
- Modify: `renderer/src/stores/resource.store.ts`
- Modify: `renderer/src/components/resource-library/TypePageShell.tsx`
- Modify: `renderer/src/components/resource-library/ResourceCard.tsx`
- Test: `renderer/src/stores/resource.store.test.ts`、`renderer/src/components/resource-library/TypePageShell.test.tsx`、`renderer/src/components/resource-library/ResourceCard.test.tsx`

**Interfaces:**
- Consumes: 任务 8 常量。
- Produces: store 加 `categoryFilter: string`（`'all'` = 全部）与 `setCategoryFilter(next: string): void`。

- [ ] **Step 1: 写失败测试**

```ts
// resource.store.test.ts
it('categoryFilter 缺省 all，setCategoryFilter 改写', () => { /* … */ });
// TypePageShell.test.tsx
it('分类下拉只在技能页出现，选项带计数：全部分类 4 / 未分类 1 / superpowers 2 / 系统预置 1', () => { /* … */ });
it('分类筛选与来源筛选、搜索取交集；搜索命中分类名也算命中', () => { /* … */ });
it('有分类筛选时改分类把选中技能筛掉 → 详情面板收起（现有 N2 规则）；无筛选时就地更新', () => { /* … */ });
it('详情面板宽度上限是 720（localStorage 里存 900 → 读回 720）', () => { /* … */ });
it('空分类（技能全部改走后）不出现在下拉里', () => { /* … */ });
// ResourceCard.test.tsx
it('技能卡第二行是分类标签 + 来源徽章；非技能卡没有分类标签', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/stores/resource.store.test.ts src/components/resource-library/TypePageShell.test.tsx src/components/resource-library/ResourceCard.test.tsx`
- [ ] **Step 3: 实现** — 按 C1 / C2 / C8：分类下拉在来源下拉右侧（`Select` 原子件，`className="w-[150px] py-1.5 shrink-0"`，选项从当前列表派生）；过滤谓词加 `categoryFilter === 'all' || skillCategoryOf(item) === categoryFilter`；搜索字段加分类名；`DETAIL_WIDTH_MAX = 720`。卡片第二行间距与名称行 4px（`gap-2` 容器内用 `-mt-1`）。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 资源库技能页分类筛选与卡片分类标签；详情面板宽度上限提到 720"`

---

### Task 10: 技能详情面板（分类可改、内容、文件、安装目录）

**Files:**
- Modify: `renderer/src/components/resource-library/ResourceDetail.tsx`
- Test: `renderer/src/components/resource-library/ResourceDetail.test.tsx`

**Interfaces:**
- Consumes: `ipc.resource.getSkillContent` / `setSkillCategory` / `revealSkillInFolder`（任务 6）、`SkillCategoryField` / `categoryCandidates`（任务 8）、`useResourceStore.getState().load()`、`CopyButton`、`MarkdownBody`、`Segmented`。
- Produces: 无（`ResourceDetail` 的 props 不变）。

- [ ] **Step 1: 写失败测试**（桩：`window.api = { resource: { getSkillContent, setSkillCategory, revealSkillInFolder, list } }`）

```ts
it('技能详情的段序：分类 → 安装目录 → 描述 → 状态 → 内容 → 文件 → 元数据', () => { /* 取各段标题文本的文档顺序比对 */ });
it('内容默认渲染正文；切到「源码」显示含 frontmatter 的全文', () => { /* … */ });
it('文件清单逐条显示路径与字节数；被截断时有提示行', () => { /* … */ });
it('安装目录：显示路径，点「在文件夹中显示」调 revealSkillInFolder(item.id)；dirExists=false 时按钮禁用', () => { /* … */ });
it('改分类调 setSkillCategory(item.id, 值) 并触发列表重拉；清除调 setSkillCategory(item.id, null)', () => { /* … */ });
it('内容加载失败显示错误行与重试；系统预置技能带 README 折叠块；非技能项不出现这些段', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/ResourceDetail.test.tsx`
- [ ] **Step 3: 实现** — 技能项挂载 / 切换 item 时拉内容（`cancelled` 守卫，同文件插件组件清单的写法）。段序与定值按 C3–C7；正文用 `MarkdownBody`（源码态用等宽 `<pre>`）；README 折叠块只对带 `item.marketplace` 的技能出现。查询锚点：`skill-detail-content` / `skill-detail-files` / `skill-detail-dir` / `skill-reveal-button`。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 技能详情面板——分类可改、正文（渲染 / 源码）、文件清单、安装目录与在文件夹中显示"`

---

### Task 11: 智能体配置的技能页签按分类分组

**Files:**
- Modify: `renderer/src/components/agent/CapabilityPanel.tsx`（`ResourceTab`）
- Test: `renderer/src/components/agent/CapabilityPanel.test.tsx`（追加）

**Interfaces:**
- Consumes: `groupSkillsByCategory` / `skillCategoryOf`（任务 8）、`sourceLabel`（`lib/resource-helpers.ts`）。

- [ ] **Step 1: 写失败测试**（沿用本文件既有的 `mockResources` / `renderPanel` / `awaitCatalog` 夹具）

```ts
it('技能页签按分类分组，组顺序与组头计数正确；组头图标统一为文件夹', () => { /* … */ });
it('组头勾选框：勾整组 = 组内全部 slug 进 value.skills；取消 = 全部移除', () => { /* … */ });
it('搜索命中分类名时整组全部露出；说明条脚注是「分类：X · 来源：Y」', () => { /* … */ });
it('候选不带 skillCategory 字段时归入「未分类」组', () => { /* … */ });
it('MCP 页签仍按来源分组（回归锁）；只读模式技能页签同样按分类、无勾选框', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/CapabilityPanel.test.tsx`
- [ ] **Step 3: 实现** — `kind === 'skill'` 时分组函数换成 `groupSkillsByCategory`，`GroupRow` 的 key 用 `group.key`；组头图标 `Folder`（14px、`text-tertiary`）；`toggleGroup` 复用现有的；搜索谓词：分类名命中 → 整组，否则按 name / slug。MCP 分支一行不改。按 C9。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 智能体配置技能页签按分类分组，组头一键勾选整组"`

---

### Task 12: 团队附加能力的技能页签

**Files:**
- Modify: `renderer/src/components/agent/TeamCapabilityPicker.tsx`
- Test: `renderer/src/components/agent/TeamCapabilityPicker.test.tsx`

**Interfaces:**
- Consumes: `groupSkillsByCategory`（任务 8）。

- [ ] **Step 1: 写失败测试**

```ts
it('候选不含插件技能；按分类分组，组头带三态勾选框与计数', () => { /* … */ });
it('勾整组：组内未选中的逐条 addTeamCapability，按顺序；全程 busy；onChanged 只调一次', () => { /* … */ });
it('取消整组：组内已选中的逐条 removeTeamCapability', () => { /* … */ });
it('整组勾选中途失败即停：显示那条错误，onChanged 调一次，后面的不再写', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/TeamCapabilityPicker.test.tsx`
- [ ] **Step 3: 实现** — 技能候选过滤加 `i.source !== 'plugin'`；列表换成分组渲染（组头同 C10）；新增 `toggleGroup`：置 `busy` → 顺序 `await toggle(...)`，`catch` 即停 → `finally` 里 `await onChanged()` 一次 → 清 `busy`。MCP 页签不动。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 团队附加能力技能页签按分类分组、整组勾选；候选不含插件技能"`

---

### Task 13: 新建弹窗两栏 + 实时预览

**Files:**
- Modify: `renderer/src/components/resource-library/SkillCreateDialog.tsx`
- Test: `renderer/src/components/resource-library/SkillCreateDialog.test.tsx`

**Interfaces:**
- Consumes: `SkillCategoryField` / `categoryCandidates`（任务 8）、`MarkdownBody`、`Segmented`、`ipc.resource.createSkill`（载荷加可选 `category`）。

- [ ] **Step 1: 写失败测试**

```ts
it('弹窗宽度 1000；两栏类名契约（滚动防线）', () => {
  expect(screen.getByRole('dialog', { name: '新建 SKILL.md' })).toHaveStyle({ width: '1000px' });
  const cols = screen.getByTestId('skill-create-columns');
  for (const cls of ['flex-1', 'min-h-0', 'grid', 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)]', 'grid-rows-[minmax(0,1fr)]', 'gap-5']) expect(cols).toHaveClass(cls);
  expect(screen.getByTestId('skill-create-form')).toHaveClass('flex', 'min-h-0', 'flex-col', 'gap-3', 'overflow-y-auto');
  expect(screen.getByTestId('skill-create-preview')).toHaveClass('shrink', 'grow', 'basis-[600px]', 'bg-canvas');
  expect(screen.getByTestId('skill-create-preview-body')).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
});
it('输入名称 / 描述 / 正文，右侧预览头部与渲染正文同步；切「源码」显示含 frontmatter 的全文', () => { /* 源码态断言以 `---\nname: "x"\ndescription: "d"\n---\n` 开头 */ });
it('分类留空 → createSkill 载荷不带 category 键；填了 → 带归一后的值', () => { /* … */ });
it('同名覆盖警示与成功提示保留；提交按钮在必填缺失时禁用', () => { /* 既有用例不改 */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/SkillCreateDialog.test.tsx`
- [ ] **Step 3: 实现** — `Dialog width={1000} bodyClassName="flex flex-col overflow-hidden min-h-0"`；高度由右栏预览卡的 `basis-[600px]` 驱动（见类名契约），窗口不够高时由 Dialog 的视口上限收缩。左栏字段序与右栏构成按 C11；正文文本域 `resize-none` + `flex-1 min-h-0`；右栏默认渲染、`Segmented` 切「源码」；正文为空显示占位提示。查询锚点：`skill-create-columns`（两栏网格）/ `skill-create-form`（左栏）/ `skill-create-preview`（右栏预览卡）/ `skill-create-preview-body`（预览正文区）。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: 新建 SKILL.md 改两栏——左表单右实时预览，支持可选分类"`

---

### Task 14: 导入弹窗带分类

**Files:**
- Modify: `renderer/src/components/agent/UploadSkillDialog.tsx`
- Modify: `renderer/src/components/resource-library/GitImportDialog.tsx`
- Test: `renderer/src/components/agent/UploadSkillDialog.test.tsx`、`renderer/src/components/resource-library/GitImportDialog.test.tsx`

**Interfaces:**
- Consumes: `SkillCategoryField` / `categoryCandidates`（任务 8）、`ipc.resource.uploadSkill(buffer, filename, category?)` 与 `importGitRepoSkills(importId, category?)`（任务 6）。

- [ ] **Step 1: 写失败测试**

```ts
// UploadSkillDialog.test.tsx
it('带分类上传：uploadSkill 第三参是归一后的分类；留空：第三参为 undefined', () => { /* … */ });
// GitImportDialog.test.tsx
it('review 阶段有分类字段，默认值是仓库名（https://github.com/obra/superpowers → superpowers）', () => { /* … */ });
it('确认导入：importGitRepoSkills 第二参是分类；留空为 undefined', () => { /* … */ });
```

- [ ] **Step 2: 跑测试确认失败** — `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/UploadSkillDialog.test.tsx src/components/resource-library/GitImportDialog.test.tsx`
- [ ] **Step 3: 实现** — 文案与位置按 C13；候选 = `categoryCandidates(await ipc.resource.list({ type: 'skill' }))`（两个弹窗本来就为同名预检拉过这份列表，复用同一次结果）。仓库名推算：URL 路径段 `[1]` 去掉结尾 `.git`。
- [ ] **Step 4: 跑测试确认通过** — 同 Step 2。
- [ ] **Step 5: 提交** — `git commit -m "feat: zip 与 Git 导入弹窗支持可选分类（Git 默认取仓库名）"`

---

### Task 15: 收尾——文档、矩阵回填、全量门禁与真机验收

**Files:**
- Modify: `AGENTS.md`（「架构关键点」加一条「技能分类（本机标签）」；「关键文档」加设计与计划链接；合入后按惯例记用例数）
- Modify: `docs/dev/design-system.md`（登记 `SkillCategoryField`）
- Modify: `.omo/feature-matrices/2026-12-04-skill-library.md`（W5 证据回填）

- [ ] **Step 1: 全量门禁** — `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`、`npx pnpm@9.0.0 test`，全部通过；核对汇总行的文件数与用例数。
- [ ] **Step 2: 真机验收** — 按 `momo-acceptance` 起隔离实例，按矩阵 W5 的六个场景逐项取证（存量改分类、重新导入补记、技能页签整组勾选、系统预置技能的缺省分类 / 正文 / 安装目录、插件技能缺省 = 插件名、三入口选分类后立即出现在筛选与分组）。按附录 C 的定值清单逐项核对（`getComputedStyle` 抽查 + 截图），重点看 600 高的矮窗口下新建弹窗两栏各自内滚、按钮可达。
- [ ] **Step 3: 回填与文档** — 矩阵 W5 每格填证据；AGENTS.md 与设计系统文档落笔。
- [ ] **Step 4: 提交** — `git commit -m "docs: 技能库界面优化——AGENTS.md 架构关键点与设计系统登记"`
