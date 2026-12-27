# 流式事件批次增量聚合——第四批合入后小项实施计划（约定的收尾）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把第三批留下的三条后续项做掉——`retirement.test.ts` 的根目录改成可移植写法并钉住根；测试辅助模块锁的「至少两个引用方」改成至少一个；给 electron 侧的测试辅助模块立约（位置即边界）并加一道从产品代码一侧把守的锁。

**Architecture:** 全部是测试文件与文档，**产品代码零改动**。渲染层两处是小改；electron 新增一个源码读取型锁，照既有 electron 源码锁的写法。

**Tech Stack:** vitest 3（renderer jsdom；electron 经 `scripts/test.mjs` 跑在 Electron 二进制的 node 模式）、TypeScript strict、Node 24。

**Spec:** `docs/specs/2026-12-25-stream-event-batch-incremental-design.md` 附录 F（及它引用的附录 E）

## Global Constraints

- **产品代码零改动**：`electron/src` 与 `renderer/src` 下除测试文件外一行不动。变异自证的临时改动逐次恢复——`git checkout -- <产品文件>` 之后 `git status --short` 里不能出现任何产品文件。
- **14 个 electron 辅助模块的名字、位置、内容不变**；引用它们的 84 处 import 不变。
- **既有判据不变**：`retirement.test.ts` 的四个退役模块名、两种引用形态、「文件本体已删除」清单不动；`testing-modules-lock.test.ts` 的匹配器与前两句自检（`toBeGreaterThan(0)`、`toContain('testing-modules-lock.test.ts')`）不动。
- **不改 vitest / tsconfig / ESLint 配置**；不动 `electron/tests/setup/` 下的两个 `setupFiles`。
- 中文注释 / 提交说明；Conventional Commits，每提交单一类型；**不动版本号**。
- TypeScript strict：禁 `any` / `@ts-ignore` / `as any`（非空断言 `!` 允许）。
- Node 24（每条命令前 `source ~/.nvm/nvm.sh && nvm use 24`）；renderer 测试一律 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`；electron 测试一律 `cd electron && node scripts/test.mjs <文件>`（不要用裸 `vitest` / 裸 `node`）。
- 基线：分支 `fix/stream-event-followups-4`，起点 `main@9118c755`；renderer 335 文件 / 5565 用例；electron 829 文件 / 10231 用例。

## Review Focus

1. **换根之后的路径拼接**：`SRC_ROOT` 不再带结尾分隔符，「文件本体已删除」那组路径若还按旧写法拼（`${SRC_ROOT}${rel}`）会指到不存在的位置、用例空转着通过。→ Task 1 Step A4 改用 `path.join`，Step A5 两条用例照过。
2. **扫描入口少一个分隔符**：根不带结尾 `/` 时直接传给 `collectSourceFiles` 会读不到任何文件。→ Task 1 Step A3 传 `${SRC_ROOT}/`，Step A5 的钉住根。
3. **electron 锁的误判**：名字像 tests 的兄弟目录（`tests-helpers/`）、`tests/../src/…` 这种写法不应算「落进 tests/」。→ Task 2 Step C1 判据样本。
4. **注释里的路径**：`// 见 tests/setup/x.ts` 不应被当成 import；注释里原样写了一句带引号的 import 会命中——方向安全，记为已知。→ Task 2 Step C1 匹配器样本。
5. **扫描器空转**：根取错时三句都可能静默全绿。→ Task 2 Step C1 第三条用例（根、辅助模块数、具名文件三句）。

---

### Task 1: 渲染层两把锁的收尾

**Files:**
- Modify: `renderer/src/retirement.test.ts`（导入、取根、两条用例各一处）
- Modify: `renderer/src/testing-modules-lock.test.ts`（一条用例的标题与门槛）
- Test: 同两个文件

**Interfaces:**
- Consumes: 无。
- Produces: 无。

#### A. `retirement.test.ts`：取根改用 `path`，并钉住根

- [ ] **Step A1: 导入。** 原文：

```ts
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
```

改为：

```ts
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
```

- [ ] **Step A2: 取根。** 原文（两行）：

```ts
// vite 会转换 `new URL(字符串, import.meta.url)` 形态——这里走 fileURLToPath 手工取目录
const SRC_ROOT = `${fileURLToPath(import.meta.url).replace(/[^/]+$/, '')}`;
```

改为：

```ts
// 本文件就在 renderer/src 下：用 path 模块取它所在的目录，Windows 上也成立（不用正则切文件名）
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
```

- [ ] **Step A3: 第一条用例。** 原文：

```ts
  it('renderer/src 全量扫描：四个退役模块零 import 引用', () => {
    const offenders = collectSourceFiles(SRC_ROOT).filter((file) =>
      IMPORT_RE.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
```

改为：

```ts
  it('renderer/src 全量扫描：四个退役模块零 import 引用', () => {
    const files = collectSourceFiles(`${SRC_ROOT}/`);
    // 钉住根：扫的就是 renderer/src 本身（本文件在其中）——根取错了这一句先红
    expect(files.map((file) => file.slice(SRC_ROOT.length + 1))).toContain('retirement.test.ts');
    const offenders = files.filter((file) => IMPORT_RE.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
```

（`collectSourceFiles` 的函数体不动——它按「目录以 `/` 结尾」拼接。）

- [ ] **Step A4: 第二条用例的路径拼接。** 原文：

```ts
    ].map((rel) => `${SRC_ROOT}${rel}`);
```

改为：

```ts
    ].map((rel) => path.join(SRC_ROOT, rel));
```

- [ ] **Step A5: 跑。** `cd renderer && npx pnpm@9.0.0 vitest run src/retirement.test.ts`，Expected: 2 passed。

- [ ] **Step A6: 变异自证。** 把 Step A3 里的 `${SRC_ROOT}/` 临时改成 `${SRC_ROOT}/lib/`，重跑。Expected: 第一条用例红在 `toContain('retirement.test.ts')`（`lib/` 下没有本文件）；记下失败信息原文。改回去，再跑一遍（2 passed）。

- [ ] **Step A7: 提交。**

```bash
git add renderer/src/retirement.test.ts
git commit -m "test(renderer): 退役锁的根目录改用 path 取并钉住根"
```

#### B. `testing-modules-lock.test.ts`：引用方门槛改成至少一个

- [ ] **Step B1: 标题。** 原文：

```ts
  it('扫描器不空转：renderer/src 里至少有一个 *.testing 模块，且至少两个别的测试文件引用这类模块', () => {
```

改为：

```ts
  it('扫描器不空转：renderer/src 里至少有一个 *.testing 模块，且至少一个别的测试文件引用这类模块', () => {
```

- [ ] **Step B2: 门槛。** 原文：

```ts
    expect(importers.length).toBeGreaterThanOrEqual(2);
```

改为：

```ts
    expect(importers.length).toBeGreaterThanOrEqual(1);
```

- [ ] **Step B3: 跑。** `cd renderer && npx pnpm@9.0.0 vitest run src/testing-modules-lock.test.ts`，Expected: 3 passed。

- [ ] **Step B4: 提交。**

```bash
git add renderer/src/testing-modules-lock.test.ts
git commit -m "test(stream): 测试辅助模块锁的引用方门槛改成至少一个"
```

---

### Task 2: electron 的测试边界锁

**Files:**
- Create: `electron/tests/testing-boundary-lock.test.ts`
- Test: 同文件

**Interfaces:**
- Consumes: 既有约定——`electron/tests/` 下不以 `.test.ts` 结尾的 `.ts` 文件是测试专用辅助模块（设计附录 F ③）。
- Produces: 约定的机械保证——`electron/src` 零 import 进 `tests/`、零引用 `vitest`。

- [ ] **Step C1: 新建** `electron/tests/testing-boundary-lock.test.ts`（下面的代码是计划原稿——取根与匹配器各有一处已修正的缺陷，见文末「执行期核对」；落地版本以 `electron/tests/testing-boundary-lock.test.ts` 为准）：

```ts
// electron/tests/testing-boundary-lock.test.ts
//
// 测试边界锁（设计 2026-12-25 附录 F）：electron/tests/ 下不以 .test.ts 结尾的 .ts 文件是测试专用辅助模块
//（夹具 / 桩 / 假实现，以及 setupFiles 引用的测试装置）——位置本身就是边界，不要求后缀（渲染层的辅助模块贴在
// 产品源码旁边，才靠 .testing.ts 后缀区分）。这里从产品代码一侧把守：electron/src 的任何文件都不得 import 进
// tests/，也不得引用 vitest。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ELECTRON_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(ELECTRON_ROOT, 'src');
const TESTS_ROOT = path.join(ELECTRON_ROOT, 'tests');

/** 递归收集 dir 下全部 .ts 文件（绝对路径） */
function collectFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(abs, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

/** 以 / 分隔的相对路径（Windows 上 path.sep 是反斜杠，统一成 / 好比对） */
function slashRel(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

/** 静态 import、动态 import()、require 三种形态的说明符 */
const SPECIFIER_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function specifiersOf(src: string): string[] {
  const out: string[] = [];
  for (let m = SPECIFIER_RE.exec(src); m !== null; m = SPECIFIER_RE.exec(src)) out.push(m[1]!);
  return out;
}

/** 相对说明符按所在文件目录解析后是否落在 tests/ 下；包名不是 */
function resolvesIntoTests(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const rel = path.relative(TESTS_ROOT, path.resolve(path.dirname(file), specifier));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

describe('测试边界锁：electron/src 不得引用测试专用模块', () => {
  it('匹配器：静态 import、动态 import()、require 三种形态都取到说明符；注释里的路径不算', () => {
    expect(specifiersOf("import x from './a';\nexport * from '../b';")).toEqual(['./a', '../b']);
    expect(specifiersOf("const m = await import('../../c');")).toEqual(['../../c']);
    expect(specifiersOf('const d = require("../../../d");')).toEqual(['../../../d']);
    expect(specifiersOf('// 见 tests/setup/user-data-isolation.ts')).toEqual([]);
  });

  it('判据：相对说明符解析后落在 tests/ 下才算；包名、指向 src 的、名字像 tests 的兄弟目录都不算', () => {
    const file = path.join(SRC_ROOT, 'main', 'x.ts');
    expect(resolvesIntoTests(file, '../../tests/agent/fake-llm-sse')).toBe(true);
    expect(resolvesIntoTests(file, '../../tests/setup/./user-data-isolation')).toBe(true);
    expect(resolvesIntoTests(file, '../../tests-helpers/a')).toBe(false);
    expect(resolvesIntoTests(file, '../../tests/../src/main/y')).toBe(false);
    expect(resolvesIntoTests(file, './y')).toBe(false);
    expect(resolvesIntoTests(file, 'vitest')).toBe(false);
  });

  it('扫描器不空转：根取对了，tests/ 下的辅助模块扫得到', () => {
    const srcFiles = collectFiles(SRC_ROOT);
    expect(srcFiles.map((file) => slashRel(SRC_ROOT, file))).toContain('main/index.ts');
    // 不以 .test.ts 结尾的 .ts 文件就是辅助模块
    const helperFiles = collectFiles(TESTS_ROOT).filter((file) => !file.endsWith('.test.ts'));
    expect(helperFiles.length).toBeGreaterThanOrEqual(10);
    expect(helperFiles.map((file) => slashRel(TESTS_ROOT, file))).toContain('agent/fake-llm-sse.ts');
  });

  it('electron/src 全量扫描：零 import 进 tests/、零引用 vitest', () => {
    const offenders: string[] = [];
    for (const file of collectFiles(SRC_ROOT)) {
      for (const specifier of specifiersOf(fs.readFileSync(file, 'utf8'))) {
        if (resolvesIntoTests(file, specifier) || specifier === 'vitest' || specifier.startsWith('vitest/')) {
          offenders.push(`${slashRel(SRC_ROOT, file)} -> ${specifier}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
```

- [ ] **Step C2: 跑。** `cd electron && node scripts/test.mjs tests/testing-boundary-lock.test.ts`，Expected: 1 文件 / 4 passed。

- [ ] **Step C3: 变异自证（一）。** 在 `electron/src/main/index.ts` 文件最开头临时加一行 `import '../../tests/agent/fake-llm-sse';`，重跑。Expected: 只有第四条用例红，`expected [ 'main/index.ts -> ../../tests/agent/fake-llm-sse' ] to deeply equal []`。`git checkout -- electron/src/main/index.ts` 恢复，`git status --short` 里不能有这个文件。
- [ ] **Step C4: 变异自证（二）。** 同一位置临时加一行 `import { vi } from 'vitest';`，重跑。Expected: 只有第四条用例红，`expected [ 'main/index.ts -> vitest' ] to deeply equal []`。恢复，同上。
- [ ] **Step C5: 手工 eslint。** electron 的 lint 脚本只扫 `src/`——`cd electron && npx pnpm@9.0.0 exec eslint tests/testing-boundary-lock.test.ts`，Expected: 0 errors / 0 warnings。
- [ ] **Step C6: 提交。**

```bash
git add electron/tests/testing-boundary-lock.test.ts
git commit -m "test(electron): 新增测试边界锁——electron/src 零 import 进 tests/、零引用 vitest"
```

---

### Task 3: 文档与门禁

**Files:**
- Modify: `AGENTS.md`（四处：「单元测试文件存放规范」表的 electron 行；裁定依据补一句；「项目概述」加第四批条目；「架构关键点」的约定句补 electron 半边）
- Modify: `docs/dev/testing.md`（「新写测试要遵守的规则」加一条）
- Modify: `docs/specs/2026-12-25-stream-event-batch-incremental-design.md`（E.2 ⑤ (c) 的表述、E.5 留后项加注、§8 加一条门禁）
- Modify: 本计划文末「执行期核对」

**Interfaces:**
- Consumes: Task 1、Task 2 的落地事实与门禁日志。
- Produces: 无。

文档每一处的「原文 → 改为」全文由控制者在派单时给定（数字取自日志）；要回填的内容：

- [ ] **Step 1: `AGENTS.md` 规范表 electron 行**——规则栏补「其中不以 `.test.ts` 结尾的 `.ts` 文件是测试专用辅助模块（夹具 / 桩 / 假实现，以及 `setupFiles` 引用的测试装置）——与使用它的测试同目录，只被测试引用，不要求后缀（目录本身就是边界）」；强制机制栏补「源码读取型锁 `electron/tests/testing-boundary-lock.test.ts`（`electron/src` 里任何文件 import 进 `tests/` 或引用 `vitest` 即红）」。
- [ ] **Step 2: `AGENTS.md` 裁定依据**——补一句：electron 侧以位置为边界、不要求后缀；与渲染层不对称的理由。
- [ ] **Step 3: `AGENTS.md` 项目概述**——第三批条目之末加第四批条目（做了什么、门禁数字）。
- [ ] **Step 4: `AGENTS.md` 架构关键点**——测试专用辅助模块的约定句补 electron 半边，并记 `retirement.test.ts` 的取根同批改掉。
- [ ] **Step 5: `docs/dev/testing.md`**——渲染层那条之后加 electron 那条。
- [ ] **Step 6: 设计稿**——E.2 ⑤ (c) 的表述改成「至少一个别的测试文件」；E.5 留后项那句加注「已于附录 F 落地」；§8 加第四批的门禁一条。
- [ ] **Step 7: 门禁**（两个 workspace 依次跑；日志落 `.superpowers/sdd/2026-12-26-stream-event-followups-4/final-gate/`）
  1. 根目录 `npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`，Expected: 都退 0。
  2. renderer 全量 `cd renderer && npx pnpm@9.0.0 vitest run`，Expected: **335 文件 / 5565 用例**全绿（只加断言，不新增用例）。
  3. electron 全量 `cd electron && node scripts/test.mjs`（跑之前与之后各做一次真实库的只读核对），Expected: **830 文件 / 10235 用例**（多 1 个文件 4 条用例）；已知的环境偶红照实记录、不改——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（深路径 worktree 里的路径长度断言）与 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的探针用例。
  4. 收尾：`ps -axo pid,ppid,command | grep '[v]itest' | awk '$2==1' | wc -l` 为 0；`git status --short` 为空。
- [ ] **Step 8: 回填本计划「执行期核对」**（与计划的出入逐条记；没有就写「无」）并提交：

```bash
git add AGENTS.md docs/dev/testing.md docs/specs/2026-12-25-stream-event-batch-incremental-design.md docs/plans/2026-12-26-stream-event-followups-4.md
git commit -m "docs: 流式事件批次增量聚合——第四批合入后小项的文档回填与门禁数字"
```

---

## 执行期核对（执行时填写）

执行方式：subagent-driven-development，三个任务逐个实现、评审。与计划的出入：

- 实现者模型：全部任务用 `commandcode/deepseek/deepseek-v4.1-flash`（负责人原指定的 `alibaba-token-plan-cn/deepseek-v4.1-flash-1214` 在 2026-12-26 16:13 CST 额度耗尽后由负责人指定替代；12-27 重新派发时被拒——`Access to model denied`——本批未切回）。
- Task 2 Step C1：锁文件取 electron 目录的写法由计划里的 `path.resolve(__dirname, '../..')` 改为 `path.resolve(__dirname, '..')`——文件在 `electron/tests/` 下只应向上一层，计划多算了一层（首次运行第 3、4 条用例 `ENOENT …/src`，实现者停下汇报后由控制者裁定）；其余代码、断言、样本不变。
- Task 2 Step C1 / C3：匹配器补上 `\bimport\s+` 一支、第一条用例补 `import './e';` 样本——计划里的匹配器不认不带 `from` 的副作用 import，变异 C3（产品文件里加一行 `import '../../tests/agent/fake-llm-sse';`）首次没有让锁变红，实现者停下汇报后由控制者裁定堵上盲区；设计稿 F.2 ④ 的 (a) 项同步改准。
- Task 3 Step 7.3：electron 全量除已知环境偶红 `tests/sandbox/win-process-view.test.ts` 外，这次还撞上已知计时偶红 `tests/agent/runtime-loop-guard-bg-read.test.ts`「带等待的读取连续 4 次不触发循环检测，回合正常收尾」（单跑 3/3 全过）——按日志如实写进了 `AGENTS.md` 与设计稿 §8 的门禁数字。
- 整分支终审修复波（2026-12-27）：测试边界锁的文件头写准扫描面（只收 `.ts`）、匹配器上方列出盲区与误报、自检多钉一个两层深的文件；`AGENTS.md` 规范表写准「`.ts` 文件」，它与 `docs/dev/testing.md` 各补一句 `.js` / `.cjs` 夹具脚本同理；设计稿 E.2 ⑤ (c) 的括注合并、F.2 ④ (c) 跟上多钉的那一句；本计划在 Step C1 的代码块上方加了指向执行期核对的提示。另记：electron 锁的 `collectFiles` 与既有 electron 源码锁的 `collectSourceFiles` 同形（各锁自带一份，五行），照仓库既有形态、不抽公共。
