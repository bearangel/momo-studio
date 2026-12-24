# 技能包安装通道与自带文件可达性 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让带脚本 / 资源 / 二进制的大技能包（以 `hugohe3/ppt-master` 为样本：20.6MB、约 1.3 万个文件）装得上（URL、本地 zip、界面按钮三条路），装上之后 agent 自己知道技能目录在哪、能列目录、能跑里面的脚本。

**Architecture:** 一个归档安装核（识别 → 整包校验 → 分批落盘 → 原子替换）配三个薄入口（界面「上传 zip」、界面「从 Git 导入」、新 agent 工具 `install_skill`）。agent 侧的安装分三段：卡前下载扫描（失败不弹卡）→ 确认卡列出将安装与将覆盖的技能 → 写入。运行时侧 `loadSkill` 返回开头带技能目录绝对路径与附带文件清单，`readResource` 支持列目录、拦二进制与大文本；`@技能` 引用注入同样带目录。

**Tech Stack:** TypeScript strict（主进程 CommonJS）、adm-zip 0.6.0、better-sqlite3（迁移）、Electron IPC、React + vitest（渲染层只改文案）。

**Spec:** `docs/specs/2026-12-22-skill-external-install-and-bundled-files-design.md`（下称「设计稿」；裁定清单在其 §12，评审记录在附录 B）。消费面矩阵：`.omo/feature-matrices/2026-12-22-skill-external-install-and-bundled-files.md`。

## 全局约束

- 基线 `main@757fa79a`：electron 808 文件 / 9660 用例，renderer 316 文件 / 5292 用例。在独立 worktree 的分支 `feat/skill-external-install` 上做（`using-git-worktrees`）——主检出上有另一个会话的 dev 实例在跑。
- 测试命令：electron 一律 `cd electron && node scripts/test.mjs <文件>`（不要裸 vitest / 裸 node）；渲染层 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；类型检查 `npx pnpm@9.0.0 typecheck`（两个 workspace 都要过）。全量命令后面不加位置参数。
- 测试位置：主进程测试在 `electron/tests/`（镜像 `src/` 结构）；渲染层贴源同目录。electron 的 lint 只扫 `src/`——改动的测试文件手工 `npx eslint <文件>`，0 errors / 0 warnings。
- 测试保真度（`momo-test-rules`）：只 mock 进程 / 网络边界，业务逻辑走真实实现；**改写既有锁、给新行为补锁时做变异自证**（先坐实旧用例的盲区，再用至少两种形态的变异证明新用例有牙；每次变异后 `git checkout -- <生产文件>` 还原并核对 `git status --porcelain`；红 / 还原 / 绿的输出写进实现报告）。
- 隔离：测试的用户数据目录一律经 `AP_USER_DATA_DIR` 指向临时目录（`paths.ts` 的解析函数会读它）；涉及家目录路径（`~` 展开）的测试在测试内把 `HOME` 指到临时目录（`beforeAll` 记原值并设、`afterAll` 还原并删除）。
- 主进程导入纪律：`skill/` 下的模块不得静态依赖 `agent/runtime-registry`（重配置走调用期动态 import）；不得新增导入环。新模块不得顶层 import `electron`。
- 跨进程契约：`AgentOpConfirmPayload`、`resource:uploadSkill` / `GitImportResult` / `ToolCatalogEntry` 的形状不变；新增字段（`ExpandedSkillItem.dir`、`OpContext.installPrep`）一律可选。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。注释、文档、commit 说明用中文；标识符英文。
- Conventional Commits，一个提交一个类型；**不动版本号**。每个提交点上该任务列出的测试文件全绿。
- 设计稿定值（逐字照用）：
  - `MAX_SKILL_ARCHIVE_BYTES = 100 * 1024 * 1024`；`MAX_SKILL_UNPACKED_BYTES = 1024 * 1024 * 1024`
  - `FETCH_STALL_MS = 30_000`；`FETCH_TOTAL_MS = 10 * 60_000`
  - `INSTALL_OP_WAIT_MS = (10 + 10 + 5) * 60_000 + 30_000`（25.5 分钟）
  - 落盘每 100 个文件让出一次事件循环；临时目录前缀 `.tmp-`；卡前暂存文件前缀 `skill-install-`
  - `SKILL_FILE_LIST_MAX_LINES = 80`；`SKILL_DIR_EXPAND_CHILDREN = 12`
  - `SKILL_RESOURCE_MAX_BYTES = 256 * 1024`；二进制嗅探前 8KB；`SKILL_DIR_LIST_MAX = 200`
  - 内置 YAML `metadata.version`：`2.5.0` → `2.6.0`；迁移号 098
- 渲染层本计划只改三个组件的文案（`UploadSkillDialog` / `GitImportDialog` / `AgentOpConfirmCard`），判级 P2：设计稿给出确切文案、单组件、不重排区块。免前置预览，事后截图在 Task 11。扫描中的提示放在**按钮文字里**（另起一行提示属于新增区块，会升成 P1）。
- 写路径红线不涉及（不碰任务 / run / 人工请求）。

## 评审关注点（Review Focus）

设计稿没有明说、但真实输入会撞上的五种情况。每条都已挂到拥有该代码的任务：

1. **压缩包很小、解压后极大**（zip 炸弹）——期望：在解压后总量的上限处拒绝，一个字节都不落盘。→ Task 1 测试「解压后总量超过 MAX_SKILL_UNPACKED_BYTES」。
2. **下载到的是 HTML 错误页但 HTTP 200**（门户 / 代理劫持）——期望：人话「不是有效的压缩包」，不是 adm-zip 的英文栈。→ Task 2 测试「下载到的不是 zip」。
3. **技能更新后文件变少**（旧版本多出的脚本）——期望：覆盖后旧文件消失，不留幽灵脚本。→ Task 1 测试「内容变化 → overwritten；旧版本多出的文件消失」。
4. **大文本文件的截断点落在多字节字符中间**——期望：退到字符边界，返回串不含 U+FFFD。→ Task 6 测试「截断点不在多字节字符中间」。
5. **归档里 `SKILL.md` 是目录条目**（畸形包）——期望：不当成技能根；整包没有真技能时报「未发现 SKILL.md」。→ Task 1 测试「SKILL.md 是目录条目」。

## 文件结构

| 文件 | 职责 | 任务 |
|---|---|---|
| `electron/src/main/skill/skill-archive-base.ts`（新） | 零业务依赖的叶子：`isIgnoredEntry` / `nameToSlug` / `parseFrontmatter` / `resolveBuiltinSkillsDir`（从 `zip-uploader.ts` 搬来）+ `listBuiltinSkillSlugs` + 两个大小常量；Task 6 再并入 `utf8Boundary` | 1、6 |
| `electron/src/main/skill/archive-install.ts`（新） | 归档安装核：`scanSkillArchive` / `validateSkillPlans` / `installSkillArchive` / `SkillInstallPartialError` / `reconfigureAfterSkillWrite` | 1 |
| `electron/src/main/skill/zip-uploader.ts` | `uploadSkillZip` 改异步委托安装核；四个助手改为从 base 再导出 | 1、2 |
| `electron/src/main/skill/git-import.ts` | 下载停滞判定；`resolveSkillSourceUrl`（仓库 / archive 直链 / Release 直链）；扫描与导入委托安装核 | 2 |
| `electron/src/main/resource/ipc.handlers.ts` | `resource:uploadSkill` handler：`await`；部分失败时广播一次 | 2 |
| `electron/src/main/agent/tools/resource-tools.ts` | `install_skill` 工具声明与目录元数据；`create_skill` 说明分流句 | 3、8 |
| `electron/resources/agents/general-assistant.yaml` + `storage/migrations/098_*.ts` | 内置智能体默认工具加 `install_skill` | 3 |
| `electron/src/main/agent/resource-ops.ts` | `installSkill` op：`prepareInstallSkill` / `opInstallSkill` / 暂存表；确认档位与载荷 | 4 |
| `electron/src/main/agent/resource-ops-bridge.ts` | 卡前阶段（只对 `installSkill`）；等待预算；在途互斥 | 4 |
| `electron/src/main/skill/bundled-files.ts`（新）+ `skill/registry.ts` | `loadSkill` 头部（目录行 + 指引 + 清单） | 5 |
| `electron/src/main/skill/loader.ts` + `skill/registry.ts` | `readResource` 列目录 / 二进制 / 大文本 | 6 |
| `electron/src/main/im/context-expander.ts`、`agent/runtime-config.ts`、`agent/turn-context.ts` | `@技能` 注入带 `dir` | 7 |
| `electron/resources/skills/create-skill/SKILL.md` + 渲染层三个组件 | 分流指南与文案 | 8 |

---

### Task 1：归档安装核

**Files:**
- Create: `electron/src/main/skill/skill-archive-base.ts`
- Create: `electron/src/main/skill/archive-install.ts`
- Modify: `electron/src/main/skill/zip-uploader.ts:94-157`（四个助手搬走并从 base 再导出；`listInstalled` 的 builtin 分支改用 base 的 `resolveBuiltinSkillsDir`，逻辑不动）
- Test: `electron/tests/skill/archive-install.test.ts`

**Interfaces:**
- Produces（后续任务都依赖这些名字与形状）：

```ts
// skill-archive-base.ts
export const MAX_SKILL_ARCHIVE_BYTES = 100 * 1024 * 1024;
export const MAX_SKILL_UNPACKED_BYTES = 1024 * 1024 * 1024;
export interface SkillFrontmatter { name?: string; description?: string; version?: string }
export function isIgnoredEntry(entryName: string): boolean;
export function nameToSlug(name: string): string;
export function parseFrontmatter(md: string): SkillFrontmatter;
export function resolveBuiltinSkillsDir(): string;
/** 系统预置技能的 slug：内置目录下直接含 SKILL.md 的一层子目录 */
export function listBuiltinSkillSlugs(): string[];

// archive-install.ts
export type ArchiveOrigin = 'repo' | 'zip'; // repo = 恒剥顶层；zip = 仅当唯一顶层目录不直接含 SKILL.md 时剥
export interface SkillPlan {
  slug: string; name: string; description: string;
  dirPrefix: string;   // 相对归档根（剥顶层后），根级为 ''
  fileCount: number; bytes: number; hash: string; // hash = 逐技能内容 hash（相对路径排序 + 内容串接）
}
export function scanSkillArchive(buffer: Buffer, label: string, origin: ArchiveOrigin): SkillPlan[];
export function validateSkillPlans(plans: SkillPlan[]): void; // 撞插件 / 撞系统预置 / 包内重名 → 抛中文错误
export type InstallOutcomeKind = 'installed' | 'overwritten' | 'skipped';
export interface InstalledSkill {
  slug: string; name: string; description: string; dir: string;
  files: number; bytes: number; topLevel: string[]; outcome: InstallOutcomeKind;
}
export interface InstallOutcome { imported: InstalledSkill[]; failures: Array<{ slug: string; reason: string }> }
export interface InstallOptions { skillsDir?: string; category?: string }
export async function installSkillArchive(buffer: Buffer, label: string, origin: ArchiveOrigin, opts?: InstallOptions): Promise<InstallOutcome>;
export class SkillInstallPartialError extends Error { readonly imported: InstalledSkill[]; readonly failures: InstallOutcome['failures'] }
export function reconfigureAfterSkillWrite(slugs: string[]): void; // T6：调用期动态 import runtime-registry
```

- Consumes: `normalizeOptionalSkillCategory`（`skill/category-rules`）、`upsertSkillCategory`（`storage/skill-categories/repo`）、`listAllPluginSkills`（`plugin/assembly`）、`resolveSkillsDir`（`paths`）。

**识别与落盘的规则（设计稿 §6.1）**
- 条目过滤：跳过目录项、`isIgnoredEntry` 命中、路径含 `.git` 段。**先**按 `entry.header.size` 累计解压后总量，超过 `MAX_SKILL_UNPACKED_BYTES` 即抛「压缩包解压后超过上限（1GB）」——这一步在 `getData()` 之前。
- `new AdmZip(buffer)` 抛错 → 重新抛「不是有效的压缩包：<原因>」。
- 顶层剥除按 `origin` 分两条（设计稿 §6.1 识别第 2 步）。
- 技能根 = `SKILL.md` 所在目录；slug = 嵌套时取目录名，根级取 `nameToSlug(frontmatter.name) || label`。slug 为空 / 含 `..` / 含路径分隔符 → `scanSkillArchive` 抛「非法 slug：…」（路径防御前置，沿用 Git 导入既有口径）。没有 `SKILL.md` → 抛「未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）」。
- 写入：临时目录 `<skillsDir>/.tmp-<uuid>/` → 每写 100 个文件 `await new Promise((r) => setImmediate(r))` → 写 `.sha256` → `rmSync(目标)` 后 `renameSync(临时, 目标)`。已装且 `.sha256` 相同 → `skipped`。
- 校验先于一切写盘：分类名（`normalizeOptionalSkillCategory`）与 `validateSkillPlans` 任一不过 → 直接抛，零写入。写入阶段的 I/O 失败逐技能落 `failures`，删临时目录、旧版本原样保留，后面的照常。

- [x] **Step 1：把四个助手搬进 `skill-archive-base.ts`（行为逐字不变）**

  实现 `skill-archive-base.ts`（五个搬来的函数 + `listBuiltinSkillSlugs` + 两个常量）；`zip-uploader.ts` 删掉原实现，改为 `export { isIgnoredEntry, nameToSlug, parseFrontmatter, resolveBuiltinSkillsDir } from './skill-archive-base'`，自身内部使用也从 base import。

- [x] **Step 2：跑既有测试确认搬运零回归**

  Run: `cd electron && node scripts/test.mjs tests/skill/upload-zip.test.ts tests/skill/git-import.test.ts tests/skill/locate.test.ts tests/skill/form-create.test.ts`
  Expected: 全绿（用例数不变）

- [x] **Step 3：写失败测试 `tests/skill/archive-install.test.ts`**

  隔离照 `tests/skill/upload-zip.test.ts` 头部（`AP_USER_DATA_DIR` 临时目录 + `runMigrations()` + `closeDb()`；`vi.mock('../../src/main/agent/runtime-registry', …)` 同款替身拿到 `mockReconfigureAll`；分类 repo 的 `mockUpsertCategory` 包装同款）。夹具照 `tests/skill/git-import.test.ts` 的 `makeArchive(entries: Record<string, string>): Buffer` 与 `SKILL_MD(name, desc)`。

  ```ts
  describe('scanSkillArchive', () => {
    it("zip 来源：'my-skill/SKILL.md' 不剥顶层，slug = my-skill", () => {
      const plans = scanSkillArchive(makeArchive({ 'my-skill/SKILL.md': SKILL_MD('My Skill', 'd'), 'my-skill/scripts/a.py': 'x' }), 'pkg', 'zip');
      expect(plans.map((p) => p.slug)).toEqual(['my-skill']);
      expect(plans[0]!.name).toBe('My Skill'); expect(plans[0]!.fileCount).toBe(2);
    });
    it("zip 来源：'ppt-master/skills/ppt-master/SKILL.md' 剥顶层，slug = ppt-master；顶层 README 不入技能", () => { /* fileCount 只数 skills/ppt-master/ 之下 */ });
    it("repo 来源：'repo-main/skills/ppt-master/SKILL.md' → ppt-master；'repo-main/SKILL.md'（顶层直接含）→ 根级", () => { /* … */ });
    it('根级 SKILL.md：slug 取 name 的 kebab；无 name 用 label', () => {
      expect(scanSkillArchive(makeArchive({ 'SKILL.md': '---\ndescription: d\n---\n正文' }), 'pkg', 'zip')[0]!.slug).toBe('pkg');
    });
    it("批量：'a/SKILL.md' + 'b/SKILL.md' → 两个技能", () => { /* … */ });
    it("嵌套技能根：'a/SKILL.md' 与 'a/b/SKILL.md' → 两个，a 的文件集含 b/", () => { /* … */ });
    it("SKILL.md 是目录条目 → 不当成技能根；整包没有真技能 → 抛「未发现 SKILL.md」", () => { /* addFile('a/SKILL.md/', Buffer.alloc(0)) */ });
    it('解压后总量超过 MAX_SKILL_UNPACKED_BYTES → 抛「解压后超过上限」，且不读任何条目数据', () => { /* 把条目的 header.size 改成 2GiB 再打包 */ });
    it('不是 zip 的字节 → 抛「不是有效的压缩包」', () => {
      expect(() => scanSkillArchive(Buffer.from('<html>'), 'x', 'zip')).toThrow(/不是有效的压缩包/);
    });
    it('OS 元数据与 .git 段忽略；entry 名含 .. 的条目不计入', () => { /* … */ });
  });
  describe('validateSkillPlans', () => {
    it('撞插件已提供的技能 → 抛「插件 X 已提供技能 Y，无需导入副本」', () => { /* 夹具 upsertPlugin 照 upload-zip.test.ts:307-343 */ });
    it('撞系统预置技能（create-skill）→ 抛「系统预置技能已使用该名字：create-skill」', () => { /* … */ });
    it('包内两个技能同名 → 抛「压缩包内有重名技能」', () => { /* … */ });
    it('合法 → 不抛', () => { /* … */ });
  });
  describe('installSkillArchive', () => {
    it('落盘：SKILL.md + 资源 + .sha256；outcome=installed、topLevel 与 dir 正确', async () => { /* … */ });
    it('同内容重装 → skipped，SKILL.md 的 mtime 不变', async () => { /* … */ });
    it('内容变化 → overwritten；旧版本多出的文件消失（全量替换）', async () => { /* v1 有 scripts/old.py，v2 没有 → v2 落盘后 old.py 不存在 */ });
    it('校验失败 → 零写入（目标目录不存在）', async () => { /* … */ });
    it('非法分类名 → 零写入', async () => { /* … */ });
    it('写入阶段第 N 个文件失败：旧版本原样保留、无 .tmp- 残留、落 failures、重配置被发起', async () => { /* vi.spyOn(fs, 'writeFileSync') 第 3 次抛 EACCES；await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalled()) */ });
    it('2000 个文件的归档：安装期间 setTimeout(0) 回调至少触发 10 次', async () => { /* … */ });
    it('分类：imported（含 skipped）记分类，failures 不记；记分类抛错只告警', async () => { /* … */ });
  });
  it('契约锁：zip-uploader 再导出的四个助手与 base 模块是同一函数引用', () => {
    expect(zipUploader.nameToSlug).toBe(base.nameToSlug); // 其余三个同
  });
  ```

- [x] **Step 4：跑测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/skill/archive-install.test.ts`
  Expected: FAIL（`scanSkillArchive` 等未定义）

- [x] **Step 5：实现 `archive-install.ts`（按上方规则；`reconfigureAfterSkillWrite` 的实现照 `git-import.ts:32-49`；`zip-uploader.ts` 与 `git-import.ts` 里原两份同名助手留给 Task 2 删）**

- [x] **Step 6：跑测试确认通过**

  Run: `cd electron && node scripts/test.mjs tests/skill/archive-install.test.ts`
  Expected: PASS

- [x] **Step 7：变异自证（留证进报告）**

  - 变异 A：把 `origin` 判断改成「恒剥顶层」→ 恰好「zip 来源：my-skill 不剥顶层」红；还原后改成「恒不剥」→ 恰好「ppt-master 剥顶层」红。
  - 变异 B：把校验挪到第一个技能写盘之后 → 恰好「校验失败 → 零写入」与「非法分类名 → 零写入」红。
  - 变异 C：去掉覆盖前的 `rmSync(目标)` → 恰好「旧版本多出的文件消失」红。
  - 变异 D：去掉每 100 个文件的让出 → 恰好「setTimeout(0) 回调至少触发 10 次」红。

- [x] **Step 8：手工 eslint + 提交**

  Run: `cd electron && npx eslint src/main/skill/skill-archive-base.ts src/main/skill/archive-install.ts src/main/skill/zip-uploader.ts tests/skill/archive-install.test.ts`
  Expected: 0 errors / 0 warnings

  ```bash
  git add electron/src/main/skill/skill-archive-base.ts electron/src/main/skill/archive-install.ts electron/src/main/skill/zip-uploader.ts electron/tests/skill/archive-install.test.ts
  git commit -m "feat: 归档安装核——任意深度识别、整包校验、分批落盘与原子替换"
  ```

---

### Task 2：界面两个入口接安装核

**Files:**
- Modify: `electron/src/main/skill/zip-uploader.ts:159-332`（`uploadSkillZip` 改异步委托；删本地重配置助手）
- Modify: `electron/src/main/skill/git-import.ts:23-111, 165-291`
- Modify: `electron/src/main/resource/ipc.handlers.ts:303-315`
- Test: `electron/tests/skill/upload-zip.test.ts`（改写）、`electron/tests/skill/git-import.test.ts`（增补）、`electron/tests/resource/ipc-handlers.test.ts`（增补）

**Interfaces:**
- Consumes: Task 1 的全部导出。
- Produces:

```ts
// zip-uploader.ts（签名只多一个 Promise）
export function uploadSkillZip(buffer: Buffer, filename: string, category?: string): Promise<UploadedSkill[]>;
// 写入阶段有 failures → 抛 SkillInstallPartialError（message：「部分技能安装失败——已安装：a、b；失败：c（原因）」）

// git-import.ts
export const FETCH_STALL_MS = 30_000;
export const FETCH_TOTAL_MS = 10 * 60_000;
export type SkillSourceUrl =
  | { kind: 'repo'; url: string; repoName: string }
  | { kind: 'archive-direct'; url: string; repoName: string }          // github.com/<o>/<r>/archive/<ref>.zip → origin 'repo'
  | { kind: 'zip-direct'; url: string; repoName: string; label: string }; // github.com/<o>/<r>/releases/download/<tag>/<file>.zip → origin 'zip'
export function resolveSkillSourceUrl(rawUrl: string): SkillSourceUrl;  // 直链形态之外一律回落 buildArchiveUrl
export function archiveOriginOf(source: SkillSourceUrl): ArchiveOrigin;
export function fetchSkillArchive(url: string): Promise<Buffer>;        // 原 defaultFetchZip 导出（Task 4 复用）
// scanGitRepoSkills / importGitRepoSkills / buildArchiveUrl 签名不变
```

- `scanGitRepoSkills`：取归档 → `scanSkillArchive` → `validateSkillPlans`（不过 → 抛，不建会话、不进预览）→ 会话里带上 `label` 与 `origin`。
- `importGitRepoSkills`：读 tmp → `installSkillArchive(buffer, session.label, session.origin, { skillsDir, category })` → 映射成 `{ imported: UploadedSkill[], failures }`。
- `fetchSkillArchive`：每收到一块数据重置一个 `FETCH_STALL_MS` 定时器，另设一个 `FETCH_TOTAL_MS` 定时器，任一到点 abort——停滞报「下载停滞超过 30 秒，网络不稳定，请稍后重试」，总时长报「下载超过 10 分钟，请检查网络」；大小上限与 404/401 文案不变。

- [x] **Step 1：改写 `tests/skill/upload-zip.test.ts`（先红）**

  - 全部 `uploadSkillZip(...)` 改 `await`，`expect(() => …).toThrow` 改 `await expect(…).rejects.toThrow`。
  - `:294`「SKILL.md 路径过深（a/b/SKILL.md）抛错」换成正锁「三层 `a/b/SKILL.md` → slug b，文件取自 b/ 之下」。
  - `:126`「同 slug 同 SHA256 二次上传幂等」改为按 `SKILL.md` 的 mtime 断言「不重写」（不再断言 hash 值）。
  - 约 398–545 行四组锁改用注入的 I/O 失败触发（`vi.spyOn(fs, 'writeFileSync')` 第 N 次抛），并按新语义改名：
    - 「写入阶段第 2 个技能 I/O 失败：第 1 个已落盘的仍发起重配置」
    - 「第 2 个技能撞插件名：整包拒绝，第 1 个也不落盘、不记分类」
    - 「前一个同内容跳过、后一个 I/O 失败：被跳过的仍记上分类」
    - 「写入失败 + 记分类失败 → 调用方拿到的仍是原始异常，且有一条告警日志」「全部成功但记分类失败 → 上传照常成功返回」
  - 新增：「写入阶段部分失败 → 抛 SkillInstallPartialError，message 同时列出已装与失败，`imported` / `failures` 字段可读」。

- [x] **Step 2：增补 `tests/skill/git-import.test.ts`（先红）**

  ```ts
  describe('resolveSkillSourceUrl', () => {
    it('仓库地址 → repo（codeload HEAD）；/tree/main 等多余段忽略', () => { /* … */ });
    it('releases/download/<tag>/<file>.zip → zip-direct，url 原样，label = 文件名去 .zip', () => { /* … */ });
    it('archive/<ref>.zip → archive-direct，url 原样', () => { /* … */ });
    it('非白名单 host / 非 https → 抛中文错（buildArchiveUrl 原口径）', () => { /* … */ });
  });
  describe('fetchSkillArchive（真实 fetch 桩：vi.stubGlobal）', () => {
    it('下载停滞：30 秒没有新字节 → 拒绝「下载停滞超过 30 秒」', async () => { /* vi.useFakeTimers；流只吐一块然后不结束；advanceTimersByTimeAsync(FETCH_STALL_MS + 1) */ });
    it('下载总时长超过 10 分钟 → 拒绝「下载超过 10 分钟」', async () => { /* 每 20 秒吐一块，推进 FETCH_TOTAL_MS + 1 */ });
    it('下载到的不是 zip（HTML，HTTP 200）→ scanGitRepoSkills 拒绝「不是有效的压缩包」', async () => { /* … */ });
  });
  it('Release 直链：deps.fetchZip 收到原地址，识别按 zip 规则（顶层直接含 SKILL.md 时不剥）', async () => { /* … */ });
  it('扫描阶段撞系统预置名 → scan 拒绝，不建会话（随后 import 抛「导入会话已失效」）', async () => { /* … */ });
  ```

- [x] **Step 3：增补 `tests/resource/ipc-handlers.test.ts`（先红）**

  按该文件既有的 handler 捕获方式：`uploadSkillZip` 替身以 `SkillInstallPartialError` 拒绝 → `resource:uploadSkill` 的 handler 以同一 message 拒绝，且 `broadcastResourceChanged` 被调一次（该文件若尚未 mock `resource/changed-emit`，补一个 `vi.mock`）；替身正常 resolve → 返回原样透传、不广播。

- [x] **Step 4：跑三个文件确认新用例失败**

  Run: `cd electron && node scripts/test.mjs tests/skill/upload-zip.test.ts tests/skill/git-import.test.ts tests/resource/ipc-handlers.test.ts`
  Expected: FAIL（新用例红；`upload-zip` 的旧用例因 `uploadSkillZip` 仍是同步而红）

- [x] **Step 5：实现**——`uploadSkillZip` 委托安装核（`label = filename.replace(/\.zip$/i, '')`，`origin = 'zip'`）；`git-import.ts` 按上方接口改；两处本地重配置助手删掉、统一调 `reconfigureAfterSkillWrite`；handler 加 `await`，捕获 `SkillInstallPartialError` 时先 `broadcastResourceChanged()` 再抛。

- [x] **Step 6：跑三个文件确认通过**

  Run: `cd electron && node scripts/test.mjs tests/skill/upload-zip.test.ts tests/skill/git-import.test.ts tests/resource/ipc-handlers.test.ts`
  Expected: PASS

- [x] **Step 7：变异自证**——把停滞判定改成「总超时 60 秒」→「下载停滞」用例红而「总时长」用例不红；把直链识别去掉 → 两条直链用例红。

- [x] **Step 8：eslint + 提交**

  ```bash
  git add electron/src/main/skill/zip-uploader.ts electron/src/main/skill/git-import.ts electron/src/main/resource/ipc.handlers.ts electron/tests/skill/upload-zip.test.ts electron/tests/skill/git-import.test.ts electron/tests/resource/ipc-handlers.test.ts
  git commit -m "feat: 技能 zip 上传与 Git 导入接归档安装核——任意深度、停滞判定、Release 直链"
  ```

---

### Task 3：`install_skill` 进工具目录与内置默认工具

工具全集 `ALL_BUILTIN_TOOLS` 是从模块声明派生的（`agent/tools/catalog.ts:44`）——声明一加，工具全集的计数锁与「冻结名单 = 全集」的锁同时变红。所以声明、迁移 098、YAML 与这些锁的改写**必须在同一个提交里**。

**Files:**
- Modify: `electron/src/main/agent/tools/resource-tools.ts:28-70, 110-135`
- Modify: `electron/resources/agents/general-assistant.yaml`（`metadata.version` → `2.6.0`；`defaultTools` 在 `create_skill` 之后插 `- kind: builtin` / `ref: install_skill`；文件头加一行注释）
- Create: `electron/src/main/storage/migrations/098_momo_install_skill_tool.ts`（照 `090_*.ts`：导出 `MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS`（090 的 63 项 + `install_skill`，插在 `create_skill` 之后）与 `migration098`，SQL 同式整列替换）
- Modify: `electron/src/main/storage/migrations/index.ts`（import + 追加一项，注释写「约定同 032-097」）
- Test: `electron/tests/storage/098-momo-install-skill-tool.test.ts`（新建，照 `migration-090-…test.ts` 的夹具与 A–F）；改 `tests/storage/migration-090-momo-remove-acceptance-tools.test.ts`（D / E / F 改指 098）、`tests/storage/087-momo-acceptance-tools.test.ts`（D 改指 098）、`tests/agent/tools-catalog.test.ts:34`（63 → 64）、`tests/agent/builtin.test.ts:252-255` 与 `tests/agent/builtin-resync.test.ts:84-85`（版本 `2.6.0`、资源创建工具数 +1）、`tests/agent/tools/resource-tools.test.ts`（增补）

**Interfaces:**
- Produces: 工具名 `install_skill` → op 名 `installSkill`（op 本体在 Task 4；在那之前调用会从 `executeResourceOp` 的白名单守卫拿到「未知 resource op: installSkill」——fail-closed）。

```ts
// resource-tools.ts
TOOL_TO_OP['install_skill'] = 'installSkill';
// getDefs：name 'install_skill'，inputSchema 三个可选字符串 url / zipPath / category，说明用设计稿 §6.4 的文字
CATALOG_META['install_skill'] = { displayName: '安装技能包', category: '资源创建', categoryEmoji: '🧱', defaultOn: false };
```

- [x] **Step 1：写 `tests/storage/098-momo-install-skill-tool.test.ts`（先红）**

  ```ts
  it('用例 A：097 终态库上的 63 项全集升级为 64 项（顺序即冻结名单顺序，install_skill 紧跟 create_skill）', () => { /* … toHaveLength(64) */ });
  it('用例 B：非目标行零改动（custom agent / 其它 builtin slug）', () => { /* … */ });
  it('用例 C：重复重放幂等（结果不变）', () => { /* … */ });
  it('用例 D：冻结名单与 ALL_BUILTIN_TOOLS 全集一致（排序后严格相等，且顺序一致）', () => { /* … */ });
  it('用例 E：098 注册为顺延迁移（末位哨兵）', () => { expect(loadMigrations().map((m) => m.version).at(-1)).toBe(98); });
  it('用例 F：YAML 的 defaultTools 与冻结名单一致；版本 2.6.0', () => { /* … */ });
  ```

  `tests/agent/tools/resource-tools.test.ts` 增补：`install_skill` 映射到 `installSkill`；`handles('install_skill')` 为真；目录条目显示名「安装技能包」且 `defaultOn: false`；`getDefs` 里 `install_skill` 的 schema 三个属性都是可选字符串。

- [x] **Step 2：跑相关测试确认失败**

  Run: `cd electron && node scripts/test.mjs tests/storage/098-momo-install-skill-tool.test.ts tests/storage/migration-090-momo-remove-acceptance-tools.test.ts tests/storage/087-momo-acceptance-tools.test.ts tests/agent/tools-catalog.test.ts tests/agent/builtin.test.ts tests/agent/builtin-resync.test.ts tests/agent/tools/resource-tools.test.ts`
  Expected: FAIL（新文件全红；`tools-catalog` 因 `install_skill` 已进全集而红）

- [x] **Step 3：实现声明、目录元数据、迁移、注册、YAML；把旧测试的「与全集一致 / 末位哨兵 / YAML 版本」改指 098 与 `2.6.0`**

- [x] **Step 4：跑同上七个文件确认通过**

  Expected: PASS

- [x] **Step 5：eslint + 提交**

  ```bash
  git add electron/src/main/agent/tools/resource-tools.ts electron/resources/agents/general-assistant.yaml electron/src/main/storage/migrations/098_momo_install_skill_tool.ts electron/src/main/storage/migrations/index.ts electron/tests/storage/098-momo-install-skill-tool.test.ts electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts electron/tests/storage/087-momo-acceptance-tools.test.ts electron/tests/agent/tools-catalog.test.ts electron/tests/agent/builtin.test.ts electron/tests/agent/builtin-resync.test.ts electron/tests/agent/tools/resource-tools.test.ts
  git commit -m "feat: install_skill 进工具目录与内置智能体默认工具（迁移 098，定义版本 2.6.0）"
  ```

---

### Task 4：`install_skill` 的 op 与确认桥

**Files:**
- Modify: `electron/src/main/agent/resource-ops.ts:55-107, 384-413, 177-307`
- Modify: `electron/src/main/agent/resource-ops-bridge.ts:14-22, 119-191`
- Test: `electron/tests/agent/resource-ops.test.ts`、`electron/tests/agent/resource-ops-bridge.test.ts`

**Interfaces:**
- Consumes: Task 1（`SkillPlan` / `InstalledSkill` / `ArchiveOrigin` / `installSkillArchive` / `scanSkillArchive` / `validateSkillPlans`）、Task 2（`resolveSkillSourceUrl` / `archiveOriginOf` / `fetchSkillArchive`）、Task 3（工具名与 op 名）。
- Produces:

```ts
// resource-ops.ts
export interface InstallPrep {
  source: string;      // 用户给的 url 或解析后的 zipPath 绝对路径
  label: string; origin: ArchiveOrigin; archivePath: string; // <userData>/tmp/skill-install-<请求 id>.zip
  plans: SkillPlan[];
  overwrite: string[]; // 已装且内容不同的 slug
  unchanged: string[]; // 已装且内容相同的 slug
}
export interface InstallSkillResult { source: string; imported: InstalledSkill[]; failures: InstallOutcome['failures']; nextStep: string }
export const INSTALL_NEXT_STEP = '技能已安装但未挂到任何智能体；要让当前智能体使用，请调用 update_agent_capabilities（add.skills 含上面的 slug）——挂载后从下一轮起可用。';
export async function prepareInstallSkill(a: Record<string, unknown>, workspaceId: string, deps?: { fetchZip?: (url: string) => Promise<Buffer>; tmpDir?: string }): Promise<InstallPrep>;
export async function opInstallSkill(a: Record<string, unknown>, workspaceId: string, prep?: InstallPrep): Promise<InstallSkillResult>;
// 暂存表（主进程内存；键 = `${childKey}:${请求 id}`）
export function stashInstallPrep(key: string, prep: InstallPrep): void;
export function dropInstallPrep(key: string): void;   // 删表项 + 临时文件（文件不在不报错）
export function installPrepCountForTest(): number;
// OpContext 加可选字段 installPrep?: InstallPrep；RESOURCE_OP_NAMES 加 'installSkill'
// confirmTierForOp：'installSkill' → 'required'；OP_TOOL_NAMES.installSkill = 'install_skill'
// buildConfirmPayload(op, args, workspaceId, prep?: InstallPrep)：installSkill 无 prep → 返回 null（桥 fail-closed）

// resource-ops-bridge.ts
export const INSTALL_OP_WAIT_MS = (10 + 10 + 5) * 60_000 + 30_000;
export type PreConfirm = (args: Record<string, unknown>, workspaceId: string) => Promise<unknown>;
// handleResourceOpMessage 增第 6 个可选参 preConfirm（缺省 = 生产钩子：prepareInstallSkill）
```

**三个阶段（设计稿 §6.4）**
- `prepareInstallSkill`：形状先验（`url` / `zipPath` 恰一个非空字符串，否则报中文错误并列出实际收到的键）→ `url` 经 `resolveSkillSourceUrl`；`zipPath` 展开 `~`、相对路径按 `getWorkspace(workspaceId).directoryPath` 解析、必须是存在的普通 `.zip` 文件且 ≤ `MAX_SKILL_ARCHIVE_BYTES`（逐项中文错误）→ `category` 经 `normalizeOptionalSkillCategory`（留空 / 空串 / null 同义）→ 取归档（`deps.fetchZip ?? fetchSkillArchive`，或读本地文件）→ `scanSkillArchive` + `validateSkillPlans` → 落 `<tmpDir>/skill-install-<随机 id>.zip`；**这一步任何失败都删临时文件后抛**。开始前顺手清掉残留的 `skill-install-*`。`overwrite` / `unchanged` 由 `plans[].hash` 与 `<skillsDir>/<slug>/.sha256` 比对得出。
- `opInstallSkill`：有 `prep` → 读 `prep.archivePath` 调 `installSkillArchive`，然后删文件；没有 → 自己 `prepareInstallSkill`。返回 `{ source, imported, failures, nextStep: INSTALL_NEXT_STEP }`。
- 桥（只对 `installSkill` 生效，其余 op 的路径逐字不变）：判档 → 后台链 fail-closed（**在下载之前**）→ 调 `preConfirm` → `stashInstallPrep` → `buildConfirmPayload(op, args, workspaceId, prep)` → 卡 → 同意后 `opCtx.installPrep = prep` 交给 executor。`dropInstallPrep` 兜底包住取到 prep 之后的全部出口：同意（执行完）、拒绝、确认超时、载荷构建失败、执行抛错。子进程退出经既有 `resolvePendingByChildExit` 让确认以拒绝收敛——走的是同一个出口。同一子进程已有在途卡前阶段 → 第二个请求直接回错「已有一个安装请求在等待确认」（`finally` 里解除）。
- 确认载荷：`target = { kind: 'skill', name: source }`；`diff.adds = plans.map((p) => ({ field: 'skills', ref: p.slug }))`；`fieldChanges` 列 `source` 与 `category`；`riskNote` = 「将安装第三方技能（含指令与脚本）到本机」+（`overwrite` 非空：「；将覆盖已装技能：a、b」）+（全部 `unchanged`：「内容与已装版本相同，将跳过」）。
- 等待预算：`confirmWaitBudgetMs('installSkill')` = `INSTALL_OP_WAIT_MS`；其余 op 不变。

- [x] **Step 1：写失败测试——`tests/agent/resource-ops.test.ts` 新增 `describe('installSkill')`**

  隔离照该文件头部；`deps.fetchZip` 注入归档字节。

  ```ts
  it('形状先验：都给 / 都不给 / 非字符串 → 中文错误并列出实际收到的键', async () => { /* … */ });
  it('url 非白名单 host → 拒绝「暂不支持 …」', async () => { /* … */ });
  it('zipPath：相对路径按工作空间目录解析；不存在 / 非 .zip / 超过上限 → 逐项中文错误', async () => { /* … */ });
  it('zipPath 的 ~ 按家目录展开', async () => { /* HOME 指到临时目录（beforeAll 记原值并设、afterAll 还原） */ });
  it('prepare：下载 → 扫描 → 校验 → 临时归档落 tmp；返回 plans / overwrite / unchanged', async () => { /* 先装一份旧内容，再 prepare 新内容 → overwrite 含该 slug；再 prepare 与已装相同的内容 → unchanged 含该 slug */ });
  it('prepare：category 留空 / 空串 / null 归一为 undefined；非法分类名 → 拒绝', async () => { /* … */ });
  it('prepare：撞插件名或系统预置名 → 拒绝，tmp 下没有 skill-install-* 残留', async () => { /* … */ });
  it('op：有 prep → 从临时归档安装并删除临时文件；返回 imported 与 nextStep', async () => { /* … */ });
  it('op：没有 prep → 自己取归档（直接调 executeResourceOp 可走通）', async () => { /* … */ });
  it('op：内容未变 → imported 的 outcome 为 skipped', async () => { /* … */ });
  ```

- [x] **Step 2：写失败测试——`tests/agent/resource-ops-bridge.test.ts` 增补**

  注入 `preConfirm` 替身（返回完整的 `InstallPrep`，`archivePath` 指向一个真实临时文件）与 executor 替身；确认通道替身沿用该文件既有做法。

  ```ts
  it('installSkill 档位 required；等待预算 INSTALL_OP_WAIT_MS（25.5 分钟）', () => { /* confirmTierForOp / confirmWaitBudgetMs */ });
  it('卡前阶段先于确认卡：preConfirm 抛错 → 不弹卡、错误回子进程', async () => { /* … */ });
  it('同意 → executor 的第 5 参 ctx.installPrep 就是 preConfirm 的结果；执行后暂存清空', async () => { /* installPrepCountForTest() === 0 */ });
  it('拒绝 → executor 不执行、暂存文件已删、暂存表为空', async () => { /* … */ });
  it('确认超时 → executor 不执行、暂存文件已删', async () => { /* … */ });
  it('后台链 fail-closed：preConfirm 不被调用（下载之前就拒）', async () => { /* … */ });
  it('同一子进程已有在途请求 → 第二个回错「已有一个安装请求在等待确认」', async () => { /* 第一个 preConfirm 挂起不 resolve */ });
  it('其它 op 不经卡前阶段：updateSkill / createSkill / list 的 preConfirm 不被调用', async () => { /* … */ });
  it('确认载荷：diff.adds 逐个列出技能、riskNote 含覆盖清单', async () => { /* buildConfirmPayload('installSkill', args, ws, prep) */ });
  ```

- [x] **Step 3：跑两个文件确认失败**

  Run: `cd electron && node scripts/test.mjs tests/agent/resource-ops.test.ts tests/agent/resource-ops-bridge.test.ts`
  Expected: FAIL

- [x] **Step 4：实现**（按上方三个阶段；既有桥测试不改即绿）

- [x] **Step 5：跑两个文件确认通过**

  Run: 同 Step 3
  Expected: PASS

- [x] **Step 6：变异自证**——把暂存删除从「拒绝也删」改成「只在同意后删」→「拒绝 → 暂存文件已删」红；把后台链检查挪到 `preConfirm` 之后 →「下载之前就拒」红。

- [x] **Step 7：eslint + 提交**

  ```bash
  git add electron/src/main/agent/resource-ops.ts electron/src/main/agent/resource-ops-bridge.ts electron/tests/agent/resource-ops.test.ts electron/tests/agent/resource-ops-bridge.test.ts
  git commit -m "feat: install_skill 的 op 与确认桥——卡前下载扫描、确认卡列出将安装与将覆盖的技能"
  ```

---

### Task 5：`loadSkill` 带技能目录与附带文件清单

**Files:**
- Create: `electron/src/main/skill/bundled-files.ts`（只依赖 `node:fs` / `node:path`）
- Modify: `electron/src/main/skill/registry.ts:44-49`、`electron/src/main/agent/builtin-tools.ts:62-69`
- Test: `electron/tests/skill/bundled-files.test.ts`、`electron/tests/skill/registry.test.ts`

**Interfaces:**
- Produces:

```ts
// bundled-files.ts
export const SKILL_FILE_LIST_MAX_LINES = 80;
export const SKILL_DIR_EXPAND_CHILDREN = 12;
export function listBundledFiles(dir: string): string;   // 清单正文（多行）；没有附带文件返回 ''
export function buildSkillHeader(dir: string, slug: string, opts?: { withFileList?: boolean }): string; // 以空行结尾
// SkillRegistry.loadFull(slug) = buildSkillHeader(def.cachePath, def.slug) + def.body
```

头部文字（设计稿 §6.5，逐字；`<绝对路径>` 与 `<slug>` 为变量）：

```
[技能目录] <绝对路径>
技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。
- 读文本文件：readResource(skill="<slug>", path="references/xxx.md")；path 是目录时返回该目录的清单。
- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "<绝对路径>/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。
```

清单规则：一层条目全列，目录在前、名字升序；文件 `名字（字节数）`，目录 `名字/（递归文件数）`；一层的目录若直接子项 ≤ `SKILL_DIR_EXPAND_CHILDREN` 个，子项缩进两格列出；点开头的条目与 `.sha256` 不列；总行数（含缩进行）上限 `SKILL_FILE_LIST_MAX_LINES`，超出注明「（另有 N 项未列出，用 readResource 列目录）」。目录不存在或读不了 → 只有目录行，不抛。

- [x] **Step 1：写失败测试 `tests/skill/bundled-files.test.ts`**

  ```ts
  it('无附带文件 → 只有目录行与两行指引', () => { /* … */ });
  it('一层条目全列：目录在前、文件带字节数、目录带递归文件数', () => { /* … */ });
  it('一层的目录直接子项 ≤ 12 个 → 子项缩进列出；13 个只列目录行', () => { /* … */ });
  it('总行数上限 80，超出注明省略了多少项', () => { /* 造 100 个一层文件 */ });
  it('点开头的条目与 .sha256 不列', () => { /* … */ });
  it('目录不存在 → 只有目录行，不抛', () => { /* … */ });
  it('withFileList: false → 不含清单段', () => { /* … */ });
  ```

  `tests/skill/registry.test.ts` 增：「`loadFull` 以 `[技能目录] <cachePath>` 开头、含清单行、原正文完整跟在头部之后」。

- [x] **Step 2：跑确认失败**

  Run: `cd electron && node scripts/test.mjs tests/skill/bundled-files.test.ts tests/skill/registry.test.ts`
  Expected: FAIL

- [x] **Step 3：实现**；`builtin-tools.ts` 里 `loadSkill` 的说明补一句「返回内容开头给出技能目录的绝对路径与附带文件清单」。

- [x] **Step 4：跑确认通过**

  Run: `cd electron && node scripts/test.mjs tests/skill/bundled-files.test.ts tests/skill/registry.test.ts tests/skill/builtin-resource-skills.test.ts`
  Expected: PASS（`builtin-resource-skills` 里经 `loadFull` 读内置五册指南的断言仍绿）

- [x] **Step 5：提交**

  ```bash
  git add electron/src/main/skill/bundled-files.ts electron/src/main/skill/registry.ts electron/src/main/agent/builtin-tools.ts electron/tests/skill/bundled-files.test.ts electron/tests/skill/registry.test.ts
  git commit -m "feat: loadSkill 返回带技能目录与附带文件清单"
  ```

---

### Task 6：`readResource` 支持列目录、拦截二进制与大文本

**Files:**
- Modify: `electron/src/main/skill/loader.ts:70-97`、`electron/src/main/skill/registry.ts:51-56`、`electron/src/main/agent/builtin-tools.ts:70-81`
- Modify: `electron/src/main/skill/skill-archive-base.ts`、`electron/src/main/skill/content.ts`（`utf8Boundary` 及其两个小助手搬进 base；`content.ts` 改为从 base import——`content.ts` 已 import `loader.ts`，`loader.ts` 不能反向 import `content.ts`）
- Test: `electron/tests/skill/loader.test.ts`（增补）、`electron/tests/skill/registry.test.ts`（增补）

**Interfaces:**
- Produces（`readSkillResource` 签名不变，行为分支如下）：

```ts
// loader.ts
export const SKILL_RESOURCE_MAX_BYTES = 256 * 1024;
export const SKILL_DIR_LIST_MAX = 200;
export function readSkillResource(cachePath: string, resourcePath: string): string;
```

- `resourcePath` 为空、`.`、以 `/` 结尾，或解析后是目录 → 一层清单：目录在前、名字升序；目录 `名字/（递归文件数）`，文件 `名字（字节数）`；跳过点开头条目；超过 `SKILL_DIR_LIST_MAX` 项注明「（另有 N 项）」。目录不存在 → 「目录不存在：<相对路径>」。
- 文件前 8KB 含 NUL 字节 → 「[二进制文件] <相对路径>（N 字节）——未读取内容；用 bash 处理，绝对路径：<绝对路径>」。
- 文件超过 `SKILL_RESOURCE_MAX_BYTES` → 只返回前 `SKILL_RESOURCE_MAX_BYTES` 字节（截断点退到 UTF-8 字符边界）+ 「\n\n…（文件共 N 字节，已截断；需要更多用 bash 分段读取）」。
- 小文本文件的返回不变（纯内容）。越界防御不变（realpath 必须在技能目录内）。
- `readResource` 的说明改为：「读取技能自带的资源文件。path 是相对技能目录的路径；path 是目录时返回该目录的一层清单。二进制文件只返回大小与绝对路径。」

- [x] **Step 1：写失败测试 `tests/skill/loader.test.ts` 增补**

  ```ts
  describe('readSkillResource', () => {
    it('path 是目录 → 一层清单（目录在前、目录带递归文件数、文件带字节数、跳过点开头、上限 200）', () => { /* … */ });
    it("path 为空 / '.' / 以 / 结尾 → 当目录处理；目录不存在 → 「目录不存在」", () => { /* … */ });
    it('二进制（前 8KB 含 NUL）→ 返回大小与绝对路径，不含文件内容', () => { /* … */ });
    it('大文本超过 256KB → 截断并注明总大小', () => { /* … */ });
    it('截断点不在多字节字符中间（返回串不含 U+FFFD）', () => { /* 文件由重复的 3 字节字符构成，256KB 处正好切在字符中间 */ });
    it('小文本 → 返回纯内容（既有行为）', () => { /* … */ });
    it('越界（../ 与绝对路径）仍然拒绝', () => { /* … */ });
  });
  ```

  `tests/skill/registry.test.ts` 增：「`loadResource` 列目录」「`loadResource` 对二进制返回提示」各一条。

- [x] **Step 2：跑确认失败**

  Run: `cd electron && node scripts/test.mjs tests/skill/loader.test.ts tests/skill/registry.test.ts`
  Expected: FAIL

- [x] **Step 3：实现**

- [x] **Step 4：跑确认通过**

  Run: `cd electron && node scripts/test.mjs tests/skill/loader.test.ts tests/skill/registry.test.ts tests/skill/content.test.ts`
  Expected: PASS

- [x] **Step 5：变异自证**——去掉字符边界回退 →「截断点不在多字节字符中间」红；把嗅探窗口改成 0 字节 →「二进制」红。

- [x] **Step 6：提交**

  ```bash
  git add electron/src/main/skill/loader.ts electron/src/main/skill/registry.ts electron/src/main/skill/skill-archive-base.ts electron/src/main/skill/content.ts electron/src/main/agent/builtin-tools.ts electron/tests/skill/loader.test.ts electron/tests/skill/registry.test.ts
  git commit -m "feat: readResource 支持列目录、拦截二进制与大文本"
  ```

---

### Task 7：`@技能` 引用注入带技能目录

**Files:**
- Modify: `electron/src/main/agent/runtime-config.ts:288-293`、`electron/src/main/im/context-expander.ts:143-184, 484-497`、`electron/src/main/agent/turn-context.ts:13-17`
- Test: `electron/tests/im/context-expander.test.ts`（增补）、`electron/tests/agent/turn-context.test.ts`（增补）

**Interfaces:**
- Consumes: Task 5 的 `buildSkillHeader`。
- Produces: `ExpandedSkillItem` 加可选字段 `dir?: string`（技能目录绝对路径；占位项不带）。`ExpandedContext` 对象在插话重放队列（`runtime-entry.ts` 约 1700–1725 行的 `pendingSteers[].context`）里整体透传，`dir` 随对象走——读码确认即可，不改 `runtime-entry.ts`。
- `turn-context.ts`：技能项有 `dir` 时，`<skill name="…">` 内为 `buildSkillHeader(dir, slug, { withFileList: false }) + body`；没有 `dir` 时逐字不变。

- [x] **Step 1：写失败测试**

  `tests/im/context-expander.test.ts`：
  ```ts
  it('skill 展开带 dir（定位到的技能目录绝对路径）；不可用占位项不带 dir', async () => { /* … */ });
  ```
  `tests/agent/turn-context.test.ts`：
  ```ts
  it('有 dir 的技能项：<skill> 内正文前有 [技能目录] 行与两行指引、不含文件清单', () => { /* … */ });
  it('无 dir 的技能项逐字不变（既有断言不动即绿）', () => { /* … */ });
  ```

- [x] **Step 2：跑确认失败**

  Run: `cd electron && node scripts/test.mjs tests/im/context-expander.test.ts tests/agent/turn-context.test.ts`
  Expected: FAIL

- [x] **Step 3：实现**（`resolveSkillMarkdown` 一并返回 `dir`；`locateSkillMd` 已有文件路径，取上一级目录即可，不重复定位）

- [x] **Step 4：跑确认通过**

  Run: `cd electron && node scripts/test.mjs tests/im/context-expander.test.ts tests/agent/turn-context.test.ts tests/agent/runtime-turn-context.test.ts`
  Expected: PASS

- [x] **Step 5：提交**

  ```bash
  git add electron/src/main/agent/runtime-config.ts electron/src/main/im/context-expander.ts electron/src/main/agent/turn-context.ts electron/tests/im/context-expander.test.ts electron/tests/agent/turn-context.test.ts
  git commit -m "feat: @技能引用注入带技能目录"
  ```

---

### Task 8：分流指南与界面文案

**Files:**
- Modify: `electron/resources/skills/create-skill/SKILL.md`（「适用场景」加分流句；硬规则加一条）
- Modify: `electron/src/main/agent/tools/resource-tools.ts`（`create_skill` 说明加分流句）
- Modify: `renderer/src/components/agent/UploadSkillDialog.tsx:166-170`、`renderer/src/components/resource-library/GitImportDialog.tsx:146-148`、`renderer/src/components/AgentOpConfirmCard.tsx:38-56`
- Test: `electron/tests/skill/builtin-resource-skills.test.ts:95`、`renderer/src/components/agent/UploadSkillDialog.test.tsx:183, 412-421`、`renderer/src/components/resource-library/GitImportDialog.test.tsx:100-109`、`renderer/src/components/AgentOpConfirmCard.test.tsx`

**文案（设计稿 §6.4、§6.8，逐字）**
- create-skill 指南「适用场景」加：「用户给的是仓库地址或 zip 包（别人做好的技能）→ 用 `install_skill` 安装，不走本技能的起草流程。」；硬规则加：「NEVER: 用 create_skill 安装现成的技能包（仓库地址 / zip 走 install_skill）」。
- `create_skill` 说明加：「安装现成的技能包（仓库地址 / zip）用 install_skill。」
- 上传弹窗说明行：「以 SKILL.md 所在目录为技能根，放在仓库的任意子目录都可以（如 `仓库/skills/<名字>/SKILL.md`）；一个包里有多个 SKILL.md 时批量安装。」
- Git 导入扫描中的按钮文字：「扫描中…（大仓库可能需要几分钟）」（按钮 disabled 照旧）。
- 确认卡：`requester.op === 'installSkill'` → 标题「<agent> 请求安装技能」；目标行「来源：<target.name>」。

- [x] **Step 1：写失败测试**
  - `tests/skill/builtin-resource-skills.test.ts`：「全部工具名引用都在八工具集内」（允许集加 `install_skill`）；新增「create-skill 分流纪律在场：给仓库地址或 zip 包时用 install_skill；NEVER 用 create_skill 安装现成的技能包」。
  - `UploadSkillDialog.test.tsx`：`:412-421` 的逐字断言换成 `screen.getByText(/以 SKILL.md 所在目录为技能根/)`；`:183` 的失败用例改用「zip 内未找到 SKILL.md」这条仍然存在的错误。
  - `GitImportDialog.test.tsx:100-109`：按钮按 `/^扫描中…/` 查找，并断言文字含「大仓库可能需要几分钟」。
  - `AgentOpConfirmCard.test.tsx`：新增「installSkill：标题『… 请求安装技能』、来源行、『+ 技能 <slug>』行、风险说明在场」。
- [x] **Step 2：跑确认失败**

  Run: `cd electron && node scripts/test.mjs tests/skill/builtin-resource-skills.test.ts`；`cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/UploadSkillDialog.test.tsx src/components/resource-library/GitImportDialog.test.tsx src/components/AgentOpConfirmCard.test.tsx`
  Expected: FAIL
- [x] **Step 3：实现五处改动**
- [x] **Step 4：跑确认通过**——命令同 Step 2
  Expected: PASS
- [x] **Step 5：双 workspace 类型检查 + eslint + 提交**

  Run: `npx pnpm@9.0.0 typecheck`
  Expected: 退 0

  ```bash
  git add electron/resources/skills/create-skill/SKILL.md electron/src/main/agent/tools/resource-tools.ts renderer/src/components/agent/UploadSkillDialog.tsx renderer/src/components/resource-library/GitImportDialog.tsx renderer/src/components/AgentOpConfirmCard.tsx electron/tests/skill/builtin-resource-skills.test.ts renderer/src/components/agent/UploadSkillDialog.test.tsx renderer/src/components/resource-library/GitImportDialog.test.tsx renderer/src/components/AgentOpConfirmCard.test.tsx
  git commit -m "feat: 安装分流指南与界面文案——上传说明、扫描提示、确认卡"
  ```

---

### Task 9：文档与矩阵回填

**Files:**
- Modify: `AGENTS.md`（「项目概述」加一条特性条目；「架构关键点」加「归档安装核与技能自带文件可达性」一条；「关键文档」加设计稿与计划两行）
- Modify: `docs/specs/2026-12-22-skill-external-install-and-bundled-files-design.md`（状态行改为「已实施」；实施期与设计稿有出入的地方在文末「实施期修订」逐条记）
- Modify: `.omo/feature-matrices/2026-12-22-skill-external-install-and-bundled-files.md`（W5 每格回填测试名）
- Modify: 本计划文末「执行期核对」（实际执行顺序、与计划的出入、延后项）

- [x] **Step 1：回填矩阵 W5**（每格写测试文件与用例名；Task 11 的真机验收格在验收后补）
- [x] **Step 2：写 AGENTS.md 三个条目**——一句话取舍：「**一个归档安装核配三个薄入口；agent 安装先下载扫描再弹卡；`loadSkill` 开头给技能目录，`readResource` 能列目录**」。
- [x] **Step 3：提交**

  ```bash
  git add AGENTS.md docs/specs/2026-12-22-skill-external-install-and-bundled-files-design.md docs/plans/2026-12-22-skill-external-install-and-bundled-files.md
  git commit -m "docs: 技能包安装通道与自带文件可达性——设计状态、AGENTS 条目与执行期核对"
  ```

---

### Task 10：全量门禁

- [x] **Step 1：构建与静态检查**

  Run: `npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
  Expected: 三者退 0（新 worktree 先 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`，再构建）

- [x] **Step 2：两个 workspace 依次各跑一遍**

  Run: `cd electron && node scripts/test.mjs`；跑完再 `cd renderer && npx pnpm@9.0.0 vitest run`
  Expected: 零失败。记录文件数 / 用例数并与基线（electron 808 / 9660，renderer 316 / 5292）对比；深路径 worktree 里 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 是已知对路径长度脆弱的断言，单跑三次确认后记为非回归；三条已知计时偶红（`process-registry › kill by port`、`shell-background › 握手窗口内启动进程退出…`、`runtime-loop-guard-bg-read › 带等待的读取连续 4 次…`）出现时单跑判别。

- [x] **Step 3：改动的测试文件手工 eslint**——0 errors / 0 warnings
- [x] **Step 4：真实库只读核对**——`sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT count(*) FROM workspaces"` 前后一致（跑前 5 个）、测试夹具名不在里面。
- [x] **Step 5：导入环核对**——`electron/dist/main` 的静态导入环仍是 4 个既有环，成员不变。
- [x] **Step 6：把数字写进本计划文末与 AGENTS.md 条目**，提交 `docs: 全量门禁取数`

---

### Task 11：隔离真机验收（`momo-acceptance`）

隔离实例 + mock 模型 + 构建产物直启；三处文案改动在本任务里截图（P2 事后验收）。素材：官方技能包 `ppt-master-skill-v8.0.0.zip`（20,622,558 字节，Release 资产）。

- [x] **Step 1：准备**——按 `momo-acceptance` 起隔离实例；官方技能包放在工作空间外的一个目录。本机复现时已下载一份：`/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/ppt-master-probe/skill.zip`（20,622,558 字节；校验 `ls -l` 的字节数）；不在了就从 Release 重新下载（本机约 4 分钟）。
- [x] **Step 2：执行设计稿 §9 的七项**，逐项留证据（截图 / 日志行 / `sqlite3` 查询）：
  1. 界面「上传 zip」装官方技能包成功；资源库出现该技能；安装期间界面可操作；上传弹窗说明行截图。
  2. 界面「从 Git 仓库导入」填 `https://github.com/hugohe3/ppt-master`，扫描并导入成功（本机网络约 4 分钟）；扫描中的按钮文字截图；中途断网 30 秒内报「下载停滞」。
  3. agent 经 `install_skill({ url })` 安装：先下载扫描 → 确认卡（标题「请求安装技能」、来源行、「+ 技能 ppt-master」）→ 同意 → 装好 → 挂载的第二张确认卡；卡片截图。
  4. agent 经 `install_skill({ zipPath })` 安装本地 zip：成功；路径不存在 / 非 `.zip` 时**不弹卡**、agent 直接收到中文错误；仓库地址 404 不弹卡；拒绝确认卡后零写入、临时归档已删。
  5. 挂载后新回合：`loadSkill("ppt-master")` 的返回以 `[技能目录]` 开头、含 `scripts/` 与 `requirements.txt`；`readResource(path="scripts/")` 返回清单；对 `.wav` 文件返回二进制提示与绝对路径；agent 用 bash 运行 `<技能目录>/scripts/` 下的脚本，命令到达脚本。
  6. `@ppt-master 帮我做个 PPT`：注入上下文以 `[技能目录]` 开头。
  7. 回归：扁平 / 单目录包裹 / 多目录批量的 zip 仍按原规则安装；小文本技能的 `readResource` 返回不变；内置五册指南的 `loadSkill` 正文完整；`@` 一个内置技能带 `[技能目录]` 行。
- [x] **Step 3：产出报告** `.omo/qa-reports/2026-12-22-skill-external-install-and-bundled-files/report.md`；缺陷进修复环；矩阵 W5 回填真机证据。
- [x] **Step 4：待负责人项写进报告与 AGENTS.md**——Windows 实机（路径形态、PowerShell 下跑技能脚本、无 OS 沙箱时的装依赖）；真实模型下 agent 是否自己选对 `install_skill` / `create_skill`。

---

## 执行说明

- 依赖顺序：1 → 2 → 3 → 4 → 8 → 9 → 10 → 11。Task 5、6、7 只依赖 Task 1 的 base 模块（Task 7 另依赖 Task 5 的 `buildSkillHeader`），可与 Task 2–4 并行。
- 每个任务提交前跑该任务列出的测试文件；不要在全量命令后面加位置参数。
- 执行台账落 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/progress.md`（gitignored）。

## 执行期核对

回填时间：2026-12-23（Task 9）。逐任务的过程记录（执行台账 `progress.md`、控制者给各任务的派单、评审结论、实现者报告与证据）都在 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/`（gitignored），下文把派单与任务书统称「派单」；这里只记结果：实际执行顺序、各任务提交范围、与计划的出入、延后项、已知的环境事件。设计文字层面的出入不在这里——记在设计稿附录 C。

### 实际执行顺序

1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9（本任务）→ 10 → 11。执行方式是子代理驱动、实现者不并行派发（负责人 2026-12-22 选定），所以「执行说明」里「Task 5、6、7 可与 Task 2–4 并行」的安排没有用上。每个任务提交之后逐个做独立评审（规格符合 + 质量两问，带具名风险核查），评审发现的缺口进修复环；修复环之后都是 review clean。

### 各任务的提交范围

基线 `main@757fa79a`；首个提交 `6933d05f`（设计稿 + 计划）。Task 9 开始时 HEAD = `8137c6f2`，其上是 21 个提交（feat 9 / fix 8 / test 3 / docs 1——`18cd6d09` 只改一行注释）。

| 任务 | 提交范围 | 提交 | 评审前的修复轮 | 评审后的修复环 |
|---|---|---|---|---|
| 1 归档安装核 | `6933d05f..c52c0bc3` | `66696c33`（首版）、`d8faa0bf`（换入次序与按龄清扫）、`c52c0bc3`（评审修复 R13–R16） | 1 轮（R10 / R12） | 1 轮（R13 / R14 / R15 / R16） |
| 2 界面两个入口 | `c52c0bc3..471e4e42` | `e81497f8`（主体）、`471e4e42`（评审前修复 R19） | 1 轮 | 0 |
| 3 工具目录与迁移 098 | `471e4e42..9809d06c` | `787c6be4`（声明 + 迁移 + YAML + 清单锁，27 个文件）、`9809d06c`（再同步交付路径的锁，R24） | 1 轮（补锁） | 0 |
| 4 op 与确认桥 | `9809d06c..75aa1360` | `d6e4633c`（共享夹具）、`d7767c61`（op 与桥本体）、`a916f0a9`（补锁与隔离）、`18cd6d09`（注释）、`75aa1360`（评审修复 R25 / R27） | 0 | 1 轮（R25、R27①、R27②） |
| 5 `loadSkill` 带目录与清单 | `75aa1360..560e5723` | `829d9174`（feat）、`fa1b1074`（访问条目预算）、`560e5723`（预算在目录内也生效） | 0 | 1 轮（R28 + R31，含一次同条发现的补修） |
| 6 `readResource` | `560e5723..89f7368e` | `d6049a3f`（feat）、`89f7368e`（评审前补修 R32 与读不了的目录） | 1 轮 | 0 |
| 7 `@技能` 带目录 | `89f7368e..f7df4ea2` | `f7df4ea2`（feat） | 0 | 0 |
| 8 分流指南与文案 | `f7df4ea2..8137c6f2` | `a9ea4210`（feat：指南与文案 + 网络错误人话）、`c61fc155`（确认卡标题与字段区，R35 / R36）、`8137c6f2`（对齐 `describeNetworkError` 单点，R37） | 1 轮 | 1 轮 |
| 9 文档与矩阵回填 | `8137c6f2..a45dae28` | `1343b826`（AGENTS 三个条目、设计稿状态行与附录 C、执行期核对）、`2f89f247`（评审前修订：设计稿正文 11 处就地加括注指向附录 C）、`4f2802ba`（评审前第二轮：§6.7 / §6.4 两处括注）、`463ea9ed`（评审前第三轮：§6.4 暂存清扫补半句）、`a45dae28`（评审后的 Minor 清理 ①–⑦） | 3 轮 | 1 轮（Minor ①–⑦，控制者自核） |
| 10 全量门禁 | `a45dae28..eaa83c96` | `c6795267`（AGENTS 的门禁数字与陷阱表、计划的「全量门禁取数」一节与 Task 9 行、Task 4 的 note 加注）、`eaa83c96`（其后的收尾提交——控制者裁定 R9 更正：设计稿附录 C 的度量口径与 AGENTS「关键裁定」改成实测事实、计划勾上 Task 10 与补本行；哈希由 Task 11 回填时按 `git log` 补入） | 0 | 1 轮（R9 更正收尾） |
| 11 隔离真机验收 | `eaa83c96..`（到本行所在的回填提交为止） | 回填提交（AGENTS 条目的验收结论、设计稿状态行、计划的 Task 11 复选框 / 本表与文末「隔离真机验收」一节；矩阵 W5 的回填 gitignored、不进提交）——它的哈希进不了它自己改的这张表，以 `git log` 为准 | — | — |

### 与计划的出入

**预检阶段的冲突与裁定（派发 Task 1 之前）**

- R1：Task 1 一并删掉 `zip-uploader.ts` 与 `git-import.ts` 里的两份本地重配置助手、把两处调用点改调 `reconfigureAfterSkillWrite`——计划把它们留给 Task 2，留在 Task 1 的提交点上同一逻辑会有三份。
- R2：「五个搬来的函数」按四个执行（计划笔误）。
- R3：Task 2 在 `importGitRepoSkills` 里保留「分类归一先于删除导入会话」的既有次序——既有锁的行为契约，计划文字漏写。
- R4：Task 2 另外导出 `archiveLabelOf(source)`——label 派生规则只写一份，Task 4 复用（设计稿附录 C 的 C21）。
- R5：Task 2 与 Task 3 改写的既有锁也做变异自证（各至少两种形态）。
- R6：迁移 098 逐字抄 090 的名单加一项——迁移是不可变历史，每个迁移冻结自己的名单。
- R7：不显式指定子代理模型（harness 的工具规则优先于技能条文）。
- R8：基线测试里那条对检出路径长度脆弱的断言预期红——实际基线全绿（本 worktree 的 Electron 二进制路径 183 字符，断言落在截断点之前）。

**各任务的出入**（裁定编号是台账的编号）

- Task 1：换入次序与残留清扫按 R10 / R12 改（换入次序——计划写的是 `rmSync(目标)` → `renameSync`；清扫——计划没写落盘残留的清扫，首版实现 `66696c33` 也没有，R12 定为按龄：「见着就删」只是 R12 的对照说法，不是计划的原文）；评审修复 R13–R16（解压上限三道闸、归档体积上限在核内强制、点开头的 slug、frontmatter 非对象）；四处超出任务书字面的加固保留（R11）。`tests/skill/archive-install.test.ts` 54 条。
- Task 2：「先广播」带 `imported.length > 0` 条件（R17——设计稿 §6.2 为准，派单字面不够准）；`..` 父目录的既有锁改判（R18）；评审前补上 `resource-ops.test.ts` 里漏掉的一个 `await`（`uploadSkillZip` 改异步后靠时序通过）、让提前退出的下载先断开连接再报错（R19）。
- Task 3：提交里的测试文件 23 个，比计划 Step 5 的 11 个多 16 个（R21——074 / 077 / 078 / 080 / 083 / 085 的「与全集一致」、`builtin-shanhai` 的版本锁、九个文件里的末位哨兵 `toBe(97)`，098 一注册就必然红；每处 1–3 行机械移交，计划与预检漏枚举了这批锁）；清掉 5 个旧测试里的 6 行死导入（R22）；`TOOLS_JSON` 保持模块私有等三处按实现者的处理（R23）；评审前补「2.5.0 存量行经版本再同步拿到 `install_skill`」的锁（R24——存量用户拿到新工具靠的就是这条交付路径，派单只写了改版本锁）。
- Task 4：在途闸盖住整个请求且排在后台链检查之前、`overwrite` 是裁定的超集（目录在而无 `.sha256` 也算）、桥里加卡前结果的形状闸——三处自主添加，评审判对并保留；「暂存在场但暂存文件不在」首版按计划做了「重新取归档 + 清单闸」，评审后改为 fail-closed（R25）；默认下载分支补用例、暂存改异步写（R27）。
- Task 5：上限按「清单段整段 ≤ 80 行、省略说明在 80 行之内」、截断按一层条目整项（两处取舍评审判有价值）；递归文件数的遍历加访问条目预算（R28、R31——计划的「只扫一遍」只锁了清单行有界、遍历无界）；遍历改按清单顺序（R29）；`（N+）` 不加图例（R30）；任务书文件清单之外动了 `types.ts` 一行注释与 `tests/agent/tools/file-tools.test.ts` 一条锁。
- Task 6：`bundled-files.ts` 新导出 `listDirLines`（派单授权——`loader.ts` 里不再写一份遍历）；列目录照列 `SKILL.md`、符号链接不列不跟（R33）；空目录返回「（空目录）」、文件不存在报人话（R32）；读不了的目录不报成「（空目录）」（实现者顺手补的防御）；`tests/agent/tools/file-tools.test.ts` 加一条工具说明的逐字锁（任务书文件清单之外）。
- Task 7：`dir` 的判据是「非空字符串」（设计稿写「可选、可空」，类型按派单写成 `dir?: string`）；头部不带文件清单（`withFileList: false`）；已知限制 R34（`@` 没挂的技能时 `readResource` 指引失败）。
- Task 8：扫描按钮文案按任务书（设计 §6.3 是更长的另一句）；确认卡标题不带主语、字段变更区不列 `source`（R35 / R36——Task 4 的载荷锁跟着改了一条）；下载网络层失败对齐 `describeNetworkError` 单点（R37 及其更正：认不出一律「网络请求失败」，不回落原始 message）；`tests/agent/tools/resource-tools.test.ts` 为 `create_skill` 说明补了锁（任务书文件清单之外）；「zip 内未找到 SKILL.md」这条用例落地为「失败（归档里没有 SKILL.md）」、桩用主进程现行原文。
- Task 9：按任务书的三个 Step 执行（回填矩阵 W5、写 AGENTS.md 的三个条目、提交；设计稿的状态行 / 附录 C / §10 与本节随同写完）——三个复选框都勾上；Task 1–8 的复选框按控制者的指令回填为已勾（别的计划的惯例是不回填，这里从指令）。

### 延后项（给整分支评审分诊）

按任务分组，条目文字取自台账。`deferred` 是评审或控制者记下、本轮没动的 Minor；`note` 是记录在案的事实或范围外的观察。标「已了结」的是后续任务已经处理掉的。

**Task 1**

- deferred：`./` 前缀条目在根级被拒（报「非法 slug：.」，人话不静默；部分打包工具会产出这种形态——可在剥顶层前归一掉前导 `./`）。
- deferred：`.git` 段判定只按 `/` 切（`a\.git\config` 不命中；与既有 `git-import.ts` 同口径，非回归）。
- deferred：「长安装」用例的目录查找 `.find(startsWith('.tmp-'))` 同时匹配 `.tmp-stale` 与进行中的目录，靠 readdir 创建序才取对。
- deferred：`listBuiltinSkillSlugs` 用例是同义反复（expected 用与实现相同的过滤算出），只有 `toContain('create-skill')` 一条有鉴别力。
- deferred：识别阶段把整包同步解压进内存后才到第一个让出点（可只对落在技能根下的条目 `getData()`，仓库根的文档 / 图片不必读）。
- deferred：`archive-install.ts:161` 文案硬编码「100MB」，没走同文件已有的 `formatLimit`。
- deferred：`archive-install.test.ts:426` 的载荷起点落在载荷第 5 字节而非第 1 字节（此例无害）。
- deferred（给整分支评审记一笔）：0 声明拒绝的阈值 `compressedSize > 2` 是裁定给的形状；主流打包器的空 DEFLATE 流是 `03 00`，若某打包器给空文件写出更长的空流，整包会被拒（失败关闭、人话报错），实际遇到与否未验。
- note：实际解压量累计在读完一个条目之后才判，超限时峰值最多比 1GB 多一个条目（STORED ≤ 归档体积 ≤ 100MB）——裁定形状如此，不是缺陷。
- note（已了结）：旧路径里直接取 `parseFrontmatter(...).name` 的几处同样的空文档英文 TypeError——Task 2 委托安装核后收口。

**Task 2**

- note（给整分支评审）：全仓是否启用 `@typescript-eslint/no-floating-promises`——`uploadSkillZip` 改成异步后出现过一处靠时序通过的漏 `await`（已补）；是全仓决定，不在本分支范围。
- note：停滞定时器从发请求前就开始算（R20，已进设计稿附录 C）。
- deferred（→ Task 8 文案批次候选）：`fetchSkillArchive` 的 404 / 大小上限文案对 Release 资产也说「仓库压缩包…」，给人看略别扭。
- note（范围外的既有问题）：系统临时目录里有 576 个 `momo-skill-create-*` 残留目录，来自 `tests/skill/form-create.test.ts` 不清理临时目录（最早 12-12，都早于本次会话）。
- deferred：`ipc.handlers.ts:322` 的广播没有兜底——`broadcastResourceChanged()` 若抛（对正在销毁的窗口 `send`），抛出的会是它而不是 `SkillInstallPartialError`，而这条消息是用户得知「部分失败」的唯一渠道。
- deferred：同处「已有技能落盘」的条件偏宽——`imported` 含幂等跳过项，全是跳过 + 一条写失败时也会广播一次（后果只是多一次列表刷新）。
- deferred：`git-import.ts:96` label 原样取自 URL 路径——Release 资产名含空格 / 中文时是百分号编码，根级 `SKILL.md` 无 `name` 时它会成为 slug 并报「非法 slug：my%20skill」；可 `decodeURIComponent` 一次。
- deferred（已了结）：`fetchSkillArchive` 网络层失败仍是英文——Task 8 的 R37 处理（`8137c6f2`）。
- deferred：「abort 后清理 / `unref`」没有锁——去掉 `finally` 里的 `clearTimeout` 或两处 `unref()` 的变异会存活。
- deferred（已了结）：`seedPluginSkill` 在 `git-import.test.ts` 与 `upload-zip.test.ts` 逐字重复——Task 4 抽成共享夹具 `tests/skill/plugin-skill-fixture.ts`（`d6e4633c`）。
- deferred（既有未动）：`git-import.ts:205-208` 扫描时的残留清理会删掉 tmpDir 下所有 `git-import-*`，包括另一个尚未导入的会话的归档。

**Task 3**

- deferred（既有）：触碰的兄弟迁移测试（074 / 077 / 078 / 080 / 083 / 085 / 087 / 090 / builtin / builtin-resync / builtin-shanhai）每条用例重跑 `runMigrations()` 而不静音 logger（`13-green-committed.log` 有 69,646 行「Applying migration」噪音）；建议套 098 测试已示范的 `vi.mock('…/logger')`。
- deferred：`builtin-resync` 的 2.5.0 夹具由「当前 YAML 去掉 `install_skill`」派生，不是冻结的——以后 YAML 再加工具会一并带进去；改成从 090 冻结名单取。
- deferred：触碰文件里的陈旧注释（`builtin-resync.test.ts` 头部「v2.3.0，72 工具 + 5 技能」、某条 `it` 下的「六资源创建工具到达」）。

**Task 4**

- deferred：卡后状态漂移（已记进设计稿 §10）。
- deferred（复审重申）：有 prep 且暂存读得到时不与 `prep.plans`（slug / hash）比对——卡与同意之间暂存文件若被换成另一份合法归档，会装上未经确认的内容；confined 写域下 agent 写不到 `<userData>/tmp`，full-disk 下它本就能直接写技能目录——纵深不对称，非绕过。
- deferred：url 判「给了」用 trim、交给解析的却是原文——`url: ' https://…'` 会以「需为 https」被拒而不是归一后通过。
- deferred：在途闸释放缺一条直接断言（钩子抛错之后同一子进程的下一个请求能进）。
- deferred：`'no-child-key'` 字面量三处、`ctx?.childKey ?? 'no-child-key'` 在包装层与 `dispatchResourceOp` 各算一次；`assignmentId` 含冒号时键理论上可撞（后果仅是别人的暂存被提前删）。
- deferred：`resource-ops.ts` +405 行（installSkill 一节约 340 行自成一节）、`resource-ops.test.ts` +633 行；后续若再长，三阶段适合搬成独立模块。
- deferred（既有未动）：界面 Git 导入的暂存仍是同步写 / 同步读（`skill/git-import.ts` 的 `fs.writeFileSync(tmpPath, buffer)` / `fs.readFileSync(tmpPath)`）——与 R27② 同理。
- note：导入环两种口径（AGENTS.md 记的 61 / 62 与实现者的 39）下本任务前后都是零变化。**Task 10 实测订正**：只在真静态口径下成立——实现者的工具只数静态边；编译产物口径下本任务不是零变化：`d7767c61` 的 `agent/resource-ops.ts → ../skill/git-import` 这条静态边让 `skill/git-import.js` 进了大环（62 → 63），见下文「全量门禁取数」。

**Task 5**

- deferred：「码点序」实为 UTF-16 码元序（`compareEntries` 用 `<` / `>`），只在增补平面名字对上 BMP 的 U+E000–U+FFFF 时不同。
- deferred：读不了的子目录显示成 `（0）`，与空目录分不出（`scanDir` 把所有 `readdirSync` 错误当空目录）。
- deferred：深度 ≥ 2 的子项建了、排了、又丢（`scanDir` 可加「只计数」模式）。
- deferred（既有同类杂音）：`registry.test.ts` / `file-tools.test.ts` 新增用例各打一行真实 logger 的 `Skill 已注册`。
- deferred：新测试文件的 RED 是文件级（「Cannot find module」），21 条用例没有一条在实现前因正确原因红过；最终代码上的 28 个变异补上了这一环。
- deferred：ppt-master 用例真建 12,799 个文件，单条 1.58 秒（Windows CI 上可能数秒）；「只扫一遍」那把锁可以拆到小得多的树上。
- deferred：三处注释过期或说反——`bundled-files.test.ts:383`、`:644` 的「按码点序 U+10000 在 U+E000 之前」说反了；`bundled-files.ts:17` 仍写「N 是没有列出的一层条目数」；`:38`「最坏情况几十毫秒」只对条目数这一维成立。
- deferred（修复前就有、读码推断未实测）：`scanDir` 递归深度无上限，`RangeError`（栈溢出）不在两处 try/catch 范围内——可达性受路径长度限制，只有 Windows 长路径下才可能碰到。
- note（设计内残留）：预算管不到 `readdirSync` 单次调用的成本——50 万个名字约 325ms + 可能的一次排序 5–212ms；超出 R28 / R31 的裁定范围。
- note（首版预算轮 `fa1b1074` 时记的，「访问条目」的口径随后被 1b 改掉）：「访问条目」把按名字跳过的点开头条目也计入（它们没有被 `lstat`）——预算含义自洽、注释写清；大树夹具落点恰好等于 20,000，用例 2 断言的是不等式；测试文件 1.8 → 2.5 秒（建树与删除为主，hook 有 30 秒预算），单次扫描 53–91ms。**口径已被 1b（`560e5723`）改成「轮到处理的才算」**——没轮到就遇上预算用完的条目不再计访问（否则平铺大目录读回瞬间预算就用完、计数只能停在 0）；大树夹具的落点与「访问 20,000 个条目」的数字在这一改之后没变。

**Task 6**

- deferred：祖先目录不可检索（EACCES）时被报成「文件不存在」——`loader.ts` 的内层 catch 吞掉父目录 `realpath` 的一切错误而不只 ENOENT（吞错结构是既有的，本任务把文案换成了肯定的「不存在」）；修法：`code` 不是 ENOENT / ENOTDIR 就原样重抛。
- deferred：「（另有 N 项）」在预算截断本层时可能多算（未处理条目里的符号链接也计入；只在单层 ≥ 20,000 条目时可达）。
- deferred：`readResourceFile` 对 3 字节文件或二进制文件也照样分配并读满 256KB + 1（嗅探在读之后）。
- deferred（既有同类杂音）：`registry.test.ts` 新增两条与 `file-tools.test.ts` 新增一条各多打一行真实 logger 的 `Skill 已注册`。
- deferred：「（空目录）」用全角括号，仓库里 `list_files` 对空目录返回半角 `(空目录)`——两个工具两种写法。
- deferred（Windows 未验）：`wantsDir` 只认 `/`；`statSync(..., { throwIfNoEntry: false })` 在 Node 24 / macOS 上把 ENOTDIR 也映射成 `undefined`，Windows 上未知。
- note：`electron/tests/agent/tools/file-tools.test.ts` 加了一条工具说明的逐字锁（不在任务书文件清单里，有益无害）。

**Task 7**

- deferred（→ Task 9 文档，已记进设计稿附录 C 的 C12）：「不落库」这条约束表述与事实不符——带 `respond` / `receipt` 的 steer 事件把整个 `payload.context` 落 `message_events`，本分支之后里面多一个含系统用户名的绝对路径；`runtime-config.ts:351` 的注释「（不落库、不回 renderer）」对 `context` 本来就只对了一半。**注释本身没有改**（Task 9 只改文档）——订正注释是一处代码改动，留给整分支评审定。
- deferred（既有覆盖缺口）：marketplace 来源的 `dir` 没有用例覆盖（测试经 `skillRoots` 注入后完全跳过 `cache_path` 分支；读码是对的）。
- deferred：E1 没有断言 warn 的总次数（成功展开路径将来若多出一条 warn 不会被发现）。
- deferred：E3 在「非 Windows、非 root 但权限位不生效」的环境会硬红而不是跳过（守卫只认 `win32` 与 `getuid()===0`，`chmod 000` 之后没有再探一次）。
- deferred（既有杂音）：每次运行都有的 Vite CJS 横幅、`context-expander.test.ts` 既有用例的 24 个 stderr 块。
- deferred：`turn-context.ts:95-96` 的注释「四行——目录行 + 两行指引」漏了中间那行。
- note：`dir` 会随 steer 事件的 `payload.context` 落进本地库（既有行为，回 renderer 前被剥离）；实现者补了 2 个变异——原先「无 dir 的技能项逐字不变」这条对照用例没被任何变异证明过有牙。

**Task 8**

- deferred（→ 验收截图时看一眼，跟进补 `break-all`）：确认卡来源行没有 `break-all`、父容器是 flex 且没有 `min-w-0`——Windows 的反斜杠路径没有断行机会，zipPath 场景在 440px 卡上可能横向溢出（URL 有 `/` 可断，风险小）。
- deferred：锚定不彻底——`git-import.test.ts:744`「响应体累计超过 100MB」仍是子串断言；「响应已到手就不读的退出」一组的四处期望同理。
- deferred（既有）：`builtin-resource-skills.test.ts:106-112`「全部工具名引用都在八工具集内」只断言「至少提到一个真实工具名」，查不出拼错；`UploadSkillDialog.test.tsx:177` 既有用例「失败（zip 缺 SKILL.md）」的桩仍是旧文案。建议另立小项。
- deferred：告警只带 host，主进程日志单看认不出是哪个仓库（`installer.ts` 用 slug）；`host` 加 pathname（不含查询串与 hash）同样满足裁定，由整分支评审定。
- deferred（既有同源盲区）：`marketplace/installer.ts:404` 把原始 Error 对象交给 electron-log、落盘不带 cause。
- deferred：`util/network-error.ts` 的映射表不认 `UND_ERR_SOCKET` / `UND_ERR_*`——真实最常见的「传到一半断开」拿到的是兜底「网络请求失败」；要扩展应在单点做。
- deferred：用户可见前缀「下载失败：」（全角）不在 `electron/src/main/util/error-prefix.ts` 的 `ELECTRON_ERROR_PREFIXES` 里，而 `renderer/src/lib/error-prefix.ts` 的注释写明这一形态「零生产者、已退役」——今天没有叠前缀的实际后果，但两处注释自此不准。
- note（已记进设计稿附录 C）：扫描文案与设计 §6.3 不同（C19）；`fieldChanges` 不再列 `source`、标题不带主语（C17）；create-skill 的分流句只在正文（C20）。
- note（给整分支评审）：`ENOTFOUND` / `ECONNREFUSED` 的真实 cause 形状本机没能复现，用例里的形状是照 `network-error.ts` 文件头注释手写的（本机核实到的是 `ECONNRESET` 与 `bad port` 两种）。

### 已知的环境事件

- Task 2：首次派发的实现者被 5 小时用量上限中断——零进展（工作区干净、无提交、无报告），上限重置后原样重派；重派的实现者又被网络故障（连不上模型服务）中断一次——这次留下未提交的六个文件改动与两份全绿日志（4 个文件 187 条、24 个相关文件 500 条），变异自证 / eslint / tsc / 提交 / 报告未做；续接同一会话收尾（顺带补上中断前漏掉的两个定时器 `unref()`）。
- Task 7：实现者被 5 小时用量上限中断一次——代码已提交 `f7df4ea2`（工作区干净），报告与证据未写；续接同一会话补报告与证据（覆盖测试与变异自证重跑留日志）。
- Task 8：修复轮（R37）的实现者被网络故障（ECONNRESET）中断一次——修复已提交 `8137c6f2`（工作区干净），修复报告与证据未写；续接同一会话补齐（含更正后的 R37）。
- 三处都是续接或重派后完成，无遗留。相关测试里出现过的计时偶红（`runtime-loop-guard-bg-read › 带等待的读取连续 4 次不触发循环检测`，Task 5 / Task 6 的相关套件各 1 次）单跑 3 次全过、涉事文件零改动，按 AGENTS.md 的判别未改。

### 全量门禁取数（2026-12-23，`a45dae28`）

取数在 `a45dae28` 上——当时的产品代码 `8137c6f2`，其后只有文档提交（**本节的数字是终审修复波之前的取数**——修复波之后已重取，见文末「终审修复波之后的重取」，以那一节为准）。只跑、量、记，没有改产品代码与测试。日志与逐步证据在 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/`（`gate-electron.log` / `gate-renderer.log` / `task-10-evidence/`；gitignored）。

- **构建与静态检查**：`npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`，三者退 0（12:15:31–12:16:37）。`electron/dist/main/skill/archive-install.js` 的修改时间 2026-12-23 12:15:41——取数前是 2026-12-22 23:19:44，早于 `8137c6f2`（2026-12-23 09:55 提交），所以 fork 级用例那一遍读到的是含当时产品代码的产物。
- **两个 workspace 依次各跑一遍**（全量命令后面什么都不加；跑前确认机器上没有别的 vitest / `test.mjs`，负载均值 2.6 / 8 核）：
  - electron（`cd electron && node scripts/test.mjs`，12:17:45–12:20:34）：`Test Files  808 passed | 3 skipped (811)`、`Tests  9855 passed | 19 skipped (9874)`，退 0，`Duration  168.08s`。
  - renderer（`cd renderer && npx pnpm@9.0.0 vitest run`，12:20:34–12:21:31）：`Test Files  316 passed (316)`、`Tests  5294 passed (5294)`，退 0，`Duration  54.74s`。
- **与基线逐项对比**（`main@757fa79a`，同机同环境：electron 805 文件通过 / 3 文件跳过〔共 808〕、9641 用例通过 / 19 跳过〔共 9660〕；renderer 316 文件 / 5292 用例）：

  | | 基线 `757fa79a` | 本分支 | 净增 |
  |---|---|---|---|
  | electron 测试文件 | 808（805 通过 / 3 跳过） | 811（808 通过 / 3 跳过） | +3（全是通过） |
  | electron 用例 | 9660（9641 通过 / 19 跳过） | 9874（9855 通过 / 19 跳过） | +214（全在通过数上） |
  | renderer 测试文件 | 316 | 316 | 0 |
  | renderer 用例 | 5292 | 5294 | +2 |

  electron 多出的 3 个文件都是新增：`tests/skill/archive-install.test.ts`（54 条）、`tests/skill/bundled-files.test.ts`（35 条）、`tests/storage/098-momo-install-skill-tool.test.ts`（6 条）；其余净增的 119 条在 33 个改动的既有文件里。renderer 的 2 条都在 `AgentOpConfirmCard.test.tsx`（18 → 20）。跳过项与基线逐项相同：整文件跳过 3 个（`tests/sandbox/win-process-view.win32.test.ts` 9 条、`tests/sandbox/bwrap-integration.test.ts` 2 条、`tests/hub/peer-e2e-deepseek.test.ts` 1 条），部分跳过 5 个文件 7 条（`process-registry` 1、`runtime-sandbox-probe-wiring` 1、`sandbox/probe` 2、`toolchain-grant` 1、`sandboxed-spawn` 2），都是平台条件跳过。
- **失败判别**：零失败，没有单跑任何文件。深路径断言 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 这次通过（本检出的 Electron 二进制路径 183 字符，断言落在截断点之前；文件 41 条全过、1152ms）。三条已知的计时偶红这次都没红：`process-registry.test.ts`（20 条，其中 1 条是既有的平台跳过；4950ms）、`shell-background.test.ts`（31 条；58923ms）、`runtime-loop-guard-bg-read.test.ts`（7 条；11354ms），三个文件整体通过。
- **改动的测试文件手工 eslint**：`git diff --name-only 757fa79a..HEAD -- electron/tests` 的 37 个 `.ts`（33 个改动 + 4 个新增，含夹具 `tests/skill/plugin-skill-fixture.ts`）逐个 `npx eslint --max-warnings 0 <文件>`，0 errors / 0 warnings。
- **真实库只读核对**：跑前（12:17:34）跑后（12:22:52）都是 5 个工作空间（`momo-studio` / `sculta` / `ws2` / `暗黑破坏神` / `视频生成测试`），没有测试夹具名；`state.db` 与 `state.db-wal` 的修改时间前后都是 2026-12-22 21:24:01。孤儿 worker 0。
- **导入环**（Task 1 的 `cycles.cjs`，在重建后的 `electron/dist/main` 上数；509 个模块，真静态口径 1871 条相对 require 边、编译产物口径 1885 条）：
  - 真静态口径（门禁）：4 个环，39 / 8 / 3 / 2，成员与基线 `task-1-evidence/c1-before.txt` 逐字相同（`diff` 无输出）；自检通过（排除的动态导入编译产物 18 条 = 全树 18 处）；被点名的 `skill/` 模块不在任何环里。
  - 编译产物口径（记录，不是门禁）：4 个环，**63** / 8 / 3 / 2——比 AGENTS.md 此前记录的 61 多**两个**成员，不是派单预期的 62：`skill/archive-install.js`（R9 已裁定）与 **`skill/git-import.js`**。后者钉在 Task 4 的 `d7767c61`：它给 `agent/resource-ops.ts` 加了静态 import `../skill/git-import`（`archiveLabelOf` / `fetchSkillArchive` 等），而 `skill/git-import.ts` 自 Task 1（`66696c33`，R1）起静态依赖 `./archive-install`、安装核对 `agent/runtime-registry` 只有调用期动态 import——`agent/resource-ops.js` → `skill/git-import.js` → `skill/archive-install.js` ⇢ `agent/runtime-registry.js` → … → `agent/resource-ops.js` 只在把 `import()` 编译产物算作边时成环。归因是实测的：按 README 的 `git archive` 原样构建，`d6e4633c`（Task 4 首个提交）是 62、`d7767c61` 是 63，两点的真静态口径都是 39 / 8 / 3 / 2；同一方法在 `a45dae28` 上重现 509 / 1871 / 63，与 worktree 的构建一致。**静态依赖纪律没有破**（`skill/` 下只有安装核对 `agent/runtime-registry` 有一处调用期动态 import、没有任何静态依赖；真静态口径的四个环在基线、Task 1 收尾〔`c1-after.txt`〕、`d6e4633c`、`d7767c61` 与 HEAD 五个点上成员都与基线逐字相同）；编译产物口径下 R9「唯一新成员」与上文 Task 4 的 note 写下的说法都不再成立——R9 写于 Task 1 收尾（当时确是 62），Task 4 的 note 出自实现者只数静态边的工具（已就地加注）；**控制者已裁定 R9 更正**：编译产物口径按实测写成 61 → 63、新成员两个，门禁口径不变（真静态口径成员逐字不变）。动态导入编译产物 19 → 18：基线里 `git-import.ts` / `zip-uploader.ts` 各一处调用期 `import('../agent/runtime-registry')`，R1 并成 `archive-install.ts` 的一处。设计稿附录 C「约束的度量口径」与 AGENTS.md「关键裁定」里的同一句已在裁定后改成实测事实（Task 10 的收尾提交）。

### 隔离真机验收（2026-12-23，Task 11）

只验收、不修缺陷、不改产品代码、不重新构建（构建产物是 Task 10 重建的 2026-12-23 12:15 那一份，其后只有文档提交）。隔离实例 + mock 模型 + 构建产物直启（`momo-acceptance`），在 `eaa83c96` 上执行，2026-12-23 12:51–14:02。报告 `.omo/qa-reports/2026-12-23-skill-external-install-and-bundled-files/report.md`（27 个测试点、证据 299 个文件；gitignored）——计划 Step 3 原写的目录日期是 12-22，实际按验收日落 12-23。

- **结论：pass 25 / 总 27（fail 1 · blocked 0 · n-a 1）**。设计 §9 七项里三条安装路径（界面上传 / Git 导入 / agent 的 `url` 与 `zipPath`）在真机上全部装得上官方技能包；agent 侧「先下载扫描再弹卡」成立（两次实测下载期间 36–49 秒无卡），确认卡的标题 / 来源行 / 「+ 技能」/ 风险说明（含「内容与已装版本相同，将跳过」的变体）与 R35 / R36 两处裁定逐项对上；拒绝（已装与未装两种形态）与三种错误路径都是不弹卡 / 零写入 / 暂存即删；挂载后 `loadSkill` 头部与清单、`readResource` 列目录与拦二进制、脚本经绝对路径到达、`@技能` 注入、内置五册逐字完整、三种 zip 结构回归全部成立。
- **唯一的 fail 是 main 既有、不是本分支引入**（D1，P2）：`im/MentionInput.tsx:634-648` 的「技能」菜单清单只在挂载或切工作空间时拉一次，会话里经 `install_skill` 装好并挂载的新技能在同一个会话里 `@` 不到、切视图回来才有——落在「会话内安装 → 挂载 → 引用」这条新主路径上，建议另行立项。本分支自己的两条是 P3：D2 安装确认卡的来源行对长本地路径溢出卡边 21.6 px（没有 `break-all`；不盖按钮）、D3 安装一开始主进程约半秒的同步占用（`scanSkillArchive` 同步解完全部条目 388–460 ms，只有写盘阶段分批让出——设计 §10「解压仍在主进程（分批让出）」与实测有出入）。n-a 是「中途断流 30 秒」（真机没法不碰主机网络配置地模拟，引单测锁）。
- **真机顺带实得**：网络层失败的人话两条（界面「连接被重置」、agent「网络请求失败」，都不透 `fetch failed`）——本轮到 GitHub 的七次真实下载失败两次；C10 真机复现——下载进行中点停止、下载结束后确认卡照样弹出（停止后 25 秒），拒绝零写入、另有一条吞掉的 `Channel closed` warn；R34 真机复现（`@` 没挂载的技能，`readResource` 报「Skill 不存在」、bash 绝对路径可用）；仓库默认分支的技能根与 Release v8.0.0 资产内容不同（13,219 vs 12,963 个文件）。
- **待负责人**：Windows 实机（反斜杠长路径在来源行的折行、PowerShell 下跑技能脚本、无 OS 沙箱时的装依赖）；真实模型下 agent 是否自己选对 `install_skill` / `create_skill`；`pip install` 在 macOS 默认写域下会弹写授权卡（设计 §10；本机只有 Python 3.9.6，E4 只证到「命令到达脚本」）；主进程对代理零处理；「断流 30 秒」的真机验证；D1 / D3 是否立项、C10 是否提前。
- 缺陷只报告、不修；是否沉淀 e2e 由控制者转达后决定。

### 终审修复波（2026-12-23，整分支终审之后）

整分支终审（`757fa79a..3bc74660`）结论 With fixes——0 Critical / 4 Important / 11 Minor（报告 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/final-review-report.md`）。一个修复者、按 A → B → C+D → E → F 分阶段提交（裁定 R41–R45：A 的第二个放大器数 adm-zip 将补建的缺失祖先目录数而不是路径分隔符数；B 用归档摘要不重扫；C 的 `activeIndex` 守卫留给实现者判断〔没加，记为已知边界〕；C / D 按 UI 缺陷修复免前置预览；A–F 全做、E 九项不裁剪）。修复报告与证据：`.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/final-fix-report.md`、`final-fix-evidence/<阶段>/`（gitignored）。FIX_BASE `3bc74660`。

| 阶段 | 提交 | 范围 |
|---|---|---|
| A 解析前的上界（终审 I1 / R41） | `7cce76eb` | 叶子模块 `skill-archive-base.ts` 加只读中央目录的预检（条目 30,000 / 缺失祖先目录 20,000）；`archive-install.ts` 一处接线、识别拆两遍（每包技能 200 / 将落盘 1GB）；`archive-install.test.ts` +34（含 13 种形态的对照锁） |
| B 暂存绑定（I2 / R42） | `ec096bfd` | `InstallPrep.archiveSha256` + 执行阶段比对；界面 Git 导入同形；`resource-ops.test.ts` +4、`git-import.test.ts` +2 |
| C+D 技能菜单重拉（I4 / D1）、确认卡两处（I3 / D2） | `c49d63d2` | `im/MentionInput.tsx`、`AgentOpConfirmCard.tsx`（纯 renderer）与两个贴源测试 |
| E1–E8 便宜就修 | `2aa1aada` | zipPath trim、上传广播兜底与条件收窄、`EACCES` 不报不存在、文案走常量、告警带 pathname、前缀表登记、在途闸文案、注释改准 |
| E9 只补测试 | `20716bb9` | 在途闸释放两连发、两处定时器计数、五处锚定、E3 环境守卫、marketplace `dir`、2.5.0 夹具、内置各册 `loadFull`、换入「恢复也失败」 |
| F 文档 | （本提交） | 设计稿（§6.1 / §6.4 / §10 括注、附录 C 的 C22–C28）、AGENTS.md 两条、消费面矩阵（行 42–47）、本节 |

与计划的出入：终审任务书 A1 的「哨兵驱动 zip64」与「条目数 + 路径分隔符数」都没有采纳（前者会被「EOCD 不写哨兵、记录里写大数」的归档绕过；后者会把官方包拒掉——R41）；对照锁的公式用 `getEntryCount() - getEntries().length`（`getEntries()` 滤掉了补建项）；B 的界面 Git 导入一并修（R42 裁定做）。既有测试随事实改动的地方（每处的理由见修复报告对应阶段）：`resource-ops.test.ts`「op：安装阶段抛错」的触发方式（B——暂存被写坏的那种情形现在先被摘要绑定拦下）；`error-prefix-contract.test.ts` 里「全角『下载失败：』不得残留」的断言（E6——它现在有生产者；半角那条保留）；`resource-ops-bridge.test.ts` 的在途闸文案三处与两处手搓 `InstallPrep` 补字段（E7 / B）；`git-import.test.ts` 五处子串断言改首尾锚定、`builtin-resync.test.ts` 的 2.5.0 夹具改从冻结名单取（E9）；两处测试注释的「码点序」改准（E8）。A 的既有 54 条用例一条未动。

终审修复波之后已重取全量门禁（见下节）；三处真机定点复验已于 2026-12-24 做完（`momo-acceptance` 定点复验——隔离实例 + mock 模型 + 构建产物直启，复用首轮隔离 profile 的拷贝；报告 `.omo/qa-reports/2026-12-23-skill-external-install-and-bundled-files-fix-recheck/report.md`〔gitignored〕）：**pass 18 / 总 19（fail 0 · blocked 0 · n-a 1〔F3：隔离 profile 里没有插件，引单测锁〕），缺陷 0**——预检挡敌意归档且不崩（条目数超限 / 嵌套技能根 / 缺失祖先目录数超限三类，主进程 pid 与 renderer 不变、RSS 最高 349MB）、暂存摘要绑定两处（agent 安装与界面 Git 导入，逐字文案 + 零写入 + 一条 warn）、40 技能确认卡可滚且按钮可达、小载荷卡布局盒子与首轮 125 逐像素相同、192 字路径来源行不出卡边、技能菜单打开时重拉（打开 +1、键入 +0、关掉再开 +1），以及回归冒烟（界面上传 1.49 秒、agent 经 Release 直链、官方包四项计数 13,119 / 0 / 1 / 37,388,330 字节）全部成立；细目见 `AGENTS.md` 本分支条目与简报 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/fix-recheck-report.md`（gitignored）。

### 终审修复波之后的重取（2026-12-23，`27f360aa`）

终审修复波动了主进程与渲染层的产品代码，上文「全量门禁取数」一节记的数字是修复波之前的取数、不再是最终代码上的数字。本遍在 `27f360aa` 上重取——**最终产品代码 `2aa1aada`**，其后只有测试提交 `20716bb9` 与文档提交 `27f360aa`（`git diff --stat 2aa1aada..HEAD -- electron/src renderer/src electron/resources` 为空）。只跑、量、记，没有改产品代码与测试。日志与逐步证据在 `.superpowers/sdd/2026-12-22-skill-external-install-and-bundled-files/`（`fix-gate-electron.log` / `fix-gate-renderer.log` / `fix-gate-evidence/`；gitignored）。

- **构建与静态检查**：`npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`，三者退 0（20:18:00–20:18:53）。取数前 `electron/dist/main/*` 停在 2026-12-23 12:15:41（上一遍取数的产物，早于修复波的 `2aa1aada`〔19:22 提交〕），重建后是 2026-12-23 20:18:05、`renderer/dist/index.html` 是 20:18:34——fork 级用例这次读到的是含修复波的产物（`skill/skill-archive-base.js` 里有 `assertArchiveEntryBudget`，`agent/resource-ops.js` 与 `skill/git-import.js` 里有 `archiveSha256`）。
- **两个 workspace 依次各跑一遍**（全量命令后面什么都不加；跑前确认机器上没有别的 vitest / `test.mjs`，负载均值 1.3 / 8 核；负责人的 dev 实例在主检出上运行、没有碰）：
  - electron（`cd electron && node scripts/test.mjs`，20:19:19–20:21:49）：`Test Files  808 passed | 3 skipped (811)`、`Tests  9906 passed | 19 skipped (9925)`，退 0，`Duration  149.21s`。
  - renderer（`cd renderer && npx pnpm@9.0.0 vitest run`，20:21:58–20:22:47）：`Test Files  316 passed (316)`、`Tests  5300 passed (5300)`，退 0，`Duration  47.39s`。
- **与两套基线逐项对比**——① 合并基 `main@757fa79a`（同机同环境：electron 805 文件通过 / 3 文件跳过〔共 808〕、9641 用例通过 / 19 跳过〔共 9660〕；renderer 316 文件 / 5292 用例）；② 上一遍取数 `a45dae28`（修复波之前：electron 808 文件 / 9855 用例通过，3 文件 / 19 用例跳过〔共 811 / 9874〕；renderer 316 文件 / 5294 用例）：

  | | 基线 ① `757fa79a` | 上一遍 ② `a45dae28` | 本遍 `27f360aa` | 较 ① | 较 ② |
  |---|---|---|---|---|---|
  | electron 测试文件 | 808（805 通过 / 3 跳过） | 811（808 通过 / 3 跳过） | 811（808 通过 / 3 跳过） | +3（全是通过） | 0 |
  | electron 用例 | 9660（9641 通过 / 19 跳过） | 9874（9855 通过 / 19 跳过） | 9925（9906 通过 / 19 跳过） | +265（全在通过数上） | +51（全在通过数上） |
  | renderer 测试文件 | 316 | 316 | 316 | 0 | 0 |
  | renderer 用例 | 5292 | 5294 | 5300 | +8 | +6 |

- **净增的出处**（按日志的文件级结果行逐文件点数；三份 electron 日志与三份 renderer 日志各自求和都与汇总行相同：9925 / 9874 / 9660，5300 / 5294 / 5292）。较上一遍的 51 条都在既有文件里、没有新增文件：`tests/skill/archive-install.test.ts` 54 → 90（+36：归档安装核的上界与预检、嵌套技能根、换入「恢复也失败」的锁）、`tests/agent/resource-ops.test.ts` 123 → 129（+6：`zipPath` trim、归档摘要绑定）、`tests/skill/git-import.test.ts` 45 → 47（+2：界面 Git 导入的摘要绑定）、`tests/resource/ipc-handlers.test.ts` 61 → 63（+2：上传广播的兜底与条件收窄）、`tests/agent/resource-ops-bridge.test.ts` 39 → 40、`tests/im/context-expander.test.ts` 45 → 46、`tests/skill/loader.test.ts` 33 → 34、`tests/skill/builtin-resource-skills.test.ts` 15 → 16、`tests/util/error-prefix-contract.test.ts` 5 → 6（各 +1：「便宜就修」与「只补测试」各项的锁）；修复波还改了 `tests/agent/builtin-resync.test.ts` 与 `tests/skill/bundled-files.test.ts`（用例数不变：5、35）。renderer 较上一遍的 6 条：`AgentOpConfirmCard.test.tsx` 20 → 22（+2：来源行与卡容器的类名契约）、`im/MentionInput.test.tsx` 188 → 192（+4：打开时后台重拉、序号闸、不重复调用、过滤照旧）。与派单点名的落点逐项对上——归档安装核的上界与预检、暂存摘要绑定、`MentionInput` 的重拉、确认卡的类名契约、「便宜就修」各项的锁。较合并基的净增沿用上一节的拆法：electron 多出的 3 个文件仍是那三个新增文件（`archive-install` 90、`bundled-files` 35、`098-momo-install-skill-tool` 6，共 131 条），其余 265 − 131 = 134 条在既有文件里；renderer 的 8 条都在上述两个文件。跳过项与两套基线逐项相同（整文件跳过 3 个 12 条、部分跳过 5 个文件 7 条，共 19，都是平台条件跳过）。
- **失败判别**：零失败，没有单跑任何文件。深路径断言 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…` 这次通过（本检出的 Electron 二进制路径 183 字符，断言落在截断点之前；文件 41 条全过、985ms；文件与 `sandbox/win-process-view.ts` 相对合并基零改动）。三条已知的计时偶红这次都没红：`process-registry.test.ts`（20 条，其中 1 条是既有的平台跳过；4794ms）、`shell-background.test.ts`（31 条；58824ms）、`runtime-loop-guard-bg-read.test.ts`（7 条；11339ms），三个文件整体通过。读 dist 的两个 fork 级文件（`runtime-boot-handshake-fork`、`runtime-history-toolcalls`）都实跑、没有 skip。失败类字样（`FAIL` / `Failed Tests` / `Unhandled` / `AssertionError` / `Segmentation` / `SIGKILL` / `SIGSEGV` / `ERR_DLOPEN_FAILED` / `NODE_MODULE_VERSION` / `was compiled against`）在两份日志里逐个 `grep -cF` 都是 0。
- **改动的测试文件手工 eslint**：`git diff --name-only 757fa79a..HEAD -- electron/tests | grep -E '\.ts$'` 的 38 个文件逐个 `npx eslint --max-warnings 0 <文件>`，0 errors / 0 warnings（比上一遍多 1 个：修复波改动的 `tests/util/error-prefix-contract.test.ts`）。
- **真实库只读核对**：跑前（20:17:36）跑后（20:24:44）都是 5 个工作空间（`momo-studio` / `sculta` / `ws2` / `暗黑破坏神` / `视频生成测试`），没有测试夹具名；`state.db` 与 `state.db-wal` 的修改时间前后都是 2026-12-23 19:12:22 / 19:57:05（较上一遍取数时变了——负责人的 dev 实例在跑；门禁全程〔含构建〕未再变）。孤儿 worker 0，跑后没有残留的 vitest / `test.mjs` 进程。
- **导入环**（Task 1 的 `cycles.cjs`，在重建后的 `electron/dist/main` 上数；509 个模块，真静态口径 1871 条相对 require 边、编译产物口径 1885 条）：真静态口径（门禁）4 个环，39 / 8 / 3 / 2，成员与基线 `c1-before.txt`、与上一遍的 `task-10-evidence/step7-c1-after.txt` 都逐字相同（两处 `diff` 均无输出）；自检通过（排除的动态导入编译产物 18 条 = 全树 18 处）。编译产物口径（记录）4 个环，63 / 8 / 3 / 2，与上一遍的 `step7-c2-after.txt` 逐字相同（较基线 61 → 63，新成员仍是 R9 更正记的那两个）。修复波的预检住在叶子模块 `skill/skill-archive-base.ts`——dist 里的静态 `require` 只有 `node:fs` / `node:path` / `js-yaml` / `../util/bundled-runtime`，两种口径下都不在任何环里；`skill/*.js` 在 dist 里没有任何 `require("../agent/…")`，修复波没有新增指向 `agent/*` 的静态边。
- **顺带一条文档补充（R48）**：设计稿 §10 加一条已知限制——「将落盘字节」的上限管字节、不管哈希的调用次数（技能 × 文件的乘积只被 200 × 30,000 间接封顶；复刻实测约 5.9 秒同步、峰值堆约 500MB，每次安装两遍；有上界、不 OOM；另立项候选：识别第一遍顺手累计 `Σ fileCount` 设闸），AGENTS 架构条目「识别另拆两遍」那句加半句指向它。

本节的提交以 `git log` 为准（它改不了自己的哈希）。
