# mac 本地打包脚本 package-mac 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 一条命令 `cd electron && node scripts/package-mac.mjs` 在 Apple Silicon 上产出**验证过的** mac 安装包：原生模块预检 → 构建 → 打包 → 对产物做 5 道门禁 → 校验 dmg → 输出摘要。

**Architecture:** 入口脚本用 electron-builder 的程序化接口打包（`npmRebuild: false` + 本地 `electronDist` + `afterPack` 清理），因为命令行方式有两个实测的坑（pnpm 把 `--` 原样传下去；`--config.npmRebuild=false` 是字符串）。判定逻辑拆成无副作用的纯函数模块以便单测；原生模块的真实加载检查单独成一个可由 Electron 直接运行的脚本，打包前预检与门禁 G5 共用。与 `electron/scripts/package-win.mjs` 对等，门禁多一道。

**Tech Stack:** Node.js 24（ESM `.mjs` 脚本，不经构建）；electron-builder 26.15.3 程序化接口；vitest（electron 套件经 `node scripts/test.mjs` 跑在 Electron 的 node 模式下）。

**Spec:** `docs/specs/2026-12-10-package-mac-script-design.md`（范围是负责人选定的方案 1「只加脚本和说明」）。消费面矩阵：`.omo/feature-matrices/2026-12-10-package-mac-script.md`（gitignored）。

## Global Constraints

- 所有代码注释、文档、说明使用中文；代码标识符保持英文。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件…>`（不用裸 `vitest` / 裸 `node`）。
- **不改动原生模块**：实现过程与脚本本身都不得替换 `node_modules` 里的 `.node`。需要重建时只执行脚本提示的那条命令（`cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`），并且只在 worktree 里执行。
- **不走命令行调用 electron-builder**：打包配置里 `npmRebuild: false`（布尔值）与 `electronDist`（本地 Electron 目录）两项必须同时存在。
- **只支持 `arm64`**：其它架构在脚本一开始就停下，不写没验证过的路径。
- **范围 = 方案 1**：不改 `.github/workflows/**`、`electron/scripts/package-win.mjs`、`scripts/*.sh` 与 `scripts/lib/common.sh`、`docs/dev/release.md` 里 `nvm use 20` 等过时字样、`docs/dev/setup.md`、`CHANGELOG.md`、`electron/package.json` 的 `dist` / `pack` 两个脚本。
- `AGENTS.md` 只动两处：「关键命令」的代码块、「常见陷阱」表的末尾；不动 AOCI 区块与「取数清单」长行。
- TypeScript strict：测试代码禁止 `any`、`@ts-ignore`、`as any`。手写的类型声明（`.d.mts`）必须与 `.mjs` 的真实导出一致。
- Conventional Commits（`feat:` / `test:` / `docs:` / `chore:`）；不动版本号。
- 不调用任何 aoci 工具。
- 主检出 `/Users/stbearangel/dev/AiProject/moo-studio` 只读：所有改动落在 worktree。
- 脚本运行不得触碰用户真实数据（不启动 App、不读写 `~/.momo-studio`）；keytar 只加载不调用（不碰钥匙串）。
- 所有子进程一律用参数数组调用（`spawnSync(cmd, [args])`），不经 shell 字符串——产物名里有空格（`Momo Studio-…dmg`）。

## Review Focus

1. 探针的输出里混进了非 JSON 的行（警告、日志）或有多行 JSON——必须取最后一个能解析成对象的行；一行都不是时判失败并给出原文，不能崩在难懂的地方 → 任务 1 步骤 1 的 `parseProbeOutput` 四条用例。
2. `asar-probe.cjs` 自己出错（结果里带 `error`）或字段缺失——G1–G3 必须全判失败并说明原因，不能拿 `undefined` 去比较后碰巧放过 → 任务 1 步骤 1 的 `judgeGates`「探针自报错误」「字段缺失」两条。
3. `.nvmrc` 读不到、为空或只有空白——跳过 Node 版本检查并说明，而不是报出 `NaN` 之类的错或把人拦住 → 任务 1 步骤 1 的 `checkNodeVersion` 三条。
4. 原生检查「部分成功」（库能读写但分词返回空、或跑检查的 Electron 版本 / 架构与要打包的不一致）——必须判失败并逐条列出，不能只看第一个字段 → 任务 1 步骤 1 的 `judgeNativeCheck`「多个问题同时出现」「版本不一致」。
5. 签名状态被误报：Electron 出厂自带的 linker 签名不是「已签名」也不是用户做的 ad-hoc 重签；完全没签名时 `codesign` 输出里没有 `Identifier=` 行 → 任务 1 步骤 1 的 `describeSignature` 四条。

---

### Task 0: 设计与计划入库（控制者）

**Files:**
- Create: `docs/specs/2026-12-10-package-mac-script-design.md`
- Create: `docs/plans/2026-12-10-package-mac-script.md`（本文）
- Create: `.omo/feature-matrices/2026-12-10-package-mac-script.md`（gitignored，不进提交）

- [ ] **Step 1: 从 main 建分支与 worktree**：分支 `feat/package-mac-script`。
- [ ] **Step 2: 放入设计、计划与消费面矩阵**，提交 `docs: mac 本地打包脚本的设计与实施计划`。
- [ ] **Step 3: worktree 装依赖**：`npx pnpm@9.0.0 install`。装完**先不要重建原生模块**——此时 `better-sqlite3` 是宿主 Node ABI，任务 4 要用这个状态实测预检的失败路径。

---

### Task 1: 判定模块 `package-mac-core.mjs`（纯函数）与单测

**Files:**
- Create: `electron/scripts/lib/package-mac-core.mjs`
- Create: `electron/scripts/lib/package-mac-core.d.mts`
- Test: `electron/tests/scripts/package-mac.test.ts`

**Interfaces:**
- Produces（任务 2 全部消费；`.mjs` 具名导出，`.d.mts` 逐一声明）：

```ts
export class PackageMacError extends Error {}
export interface GateVerdict { G1: boolean; G2: boolean; G3: boolean; reasons: string[] }
export interface ArtifactPaths { appDir: string; appPath: string; binaryPath: string; asarPath: string; dmgPath: string }
export interface SignatureInfo { status: 'signed' | 'adhoc' | 'unsigned'; identifier: string | null }
export function resolveVersion(versions: { root: string; electron: string; renderer: string }): string;
export function parseProtocolPin(depSpec: string): { pinTag: string; pinVersion: string };
export function readProtocolVersion(versionJsSource: string): string | null;
export function parseProbeOutput(stdout: string): Record<string, unknown>;
export function judgeGates(probe: Record<string, unknown>, expected: { pinVersion: string; installedProtocol: string | null }): GateVerdict;
export function judgeNativeCheck(result: unknown, expected: { expectedElectronVersion: string; expectedArch: string }): { ok: boolean; reasons: string[] };
export function checkNodeVersion(nodeVersion: string, nvmrc: string | null): { ok: boolean; message: string };
export function artifactPaths(input: { version: string; arch: string; outputDir: string; productName: string; executableName: string }): ArtifactPaths;
export function describeSignature(codesignOutput: string): SignatureInfo;
```

- 判定规则里写死的值：G3 的 eager 图规模下限 `200`（与 `package-win.mjs:171` 相同）；原生检查里读写回读的值 `42`（由任务 2 的 `native-load-check.cjs` 写入并读回）；不支持的架构一律抛 `PackageMacError`，支持集合只有 `'arm64'`。

- [ ] **Step 1: 写红的用例**——新建 `electron/tests/scripts/package-mac.test.ts`，`import * as core from '../../scripts/lib/package-mac-core.mjs'`，路径常量 `const SCRIPTS = path.resolve(__dirname, '../../scripts')`（写法同 `tests/agent/runner-lookup-lock.test.ts:16`）。用例与断言：

  `describe('resolveVersion')`
  - 「三处一致时返回该版本」：三个 `'2.1.0-alpha.93'` → `'2.1.0-alpha.93'`。
  - 「任一处不同时抛 PackageMacError，消息带上不同的那个值」：electron 传 `'2.1.0-alpha.92'` → `toThrow(PackageMacError)`，消息匹配 `/2\.1\.0-alpha\.92/`。
  - 「首尾空白不参与比较，返回去掉空白的版本」：electron 传 `' 2.1.0-alpha.93\n'` → `'2.1.0-alpha.93'`。
  - 「空串视为不一致」：root 传 `''` → 抛 `PackageMacError`。

  `describe('parseProtocolPin')`
  - `'github:bearangel/momo-hub#v0.7.7'` → `{ pinTag: 'v0.7.7', pinVersion: '0.7.7' }`。
  - 「不是 #vX.Y.Z 形态时抛 PackageMacError」：`'momo-hub-protocol'`、`'github:bearangel/momo-hub#main'`、`''` 各一次（`it.each`）。

  `describe('readProtocolVersion')`
  - `"use strict";\nexports.PROTOCOL_VERSION = '1.14.0';` → `'1.14.0'`。
  - 源码里没有这个赋值 → `null`。

  `describe('parseProbeOutput')`（Review Focus 1）
  - 「取最后一个能解析成对象的行，前面的非 JSON 行忽略」：`'warn: something\n{"a":1}\n'` → `{ a: 1 }`。
  - 「有多行 JSON 时取最后一行」：`'{"a":1}\n{"a":2}\n'` → `{ a: 2 }`。
  - 「空串抛 PackageMacError」：`''` → 抛。
  - 「没有一行是 JSON 对象时抛 PackageMacError」：`'foo\n[1,2]\n'` → 抛（数组不算对象）。

  `describe('judgeGates')`（Review Focus 2）——全过的夹具：
  ```ts
  const OK = { error: null, protocolPkg: '0.7.7', protocolVersion: '1.14.0', graphSize: 373, hasHubIndex: true, offenders: [] };
  const EXPECTED = { pinVersion: '0.7.7', installedProtocol: '1.14.0' };
  ```
  - 「全过」：`toEqual({ G1: true, G2: true, G3: true, reasons: [] })`。
  - 「G1：asar 内协议包版本不等于 pin」：`protocolPkg: '0.7.6'` → G1 false，`reasons.join()` 匹配 `/0\.7\.6/` 与 `/0\.7\.7/`。
  - 「G2：协议版本与仓库实装不一致」：`protocolVersion: '1.13.0'` → G2 false，`reasons.join()` 匹配 `/1\.13\.0/` 与 `/1\.14\.0/`。
  - 「G2：仓库实装读不到时判失败」：`installedProtocol: null` → G2 false。
  - 「G3：依赖图里出现 electron 运行期依赖」：`offenders: [{ file: 'x.js', deps: ["require('electron')"] }]` → G3 false，`reasons.join()` 含 `'x.js'`。
  - 「G3：自检异常（缺 hub/index、图规模不足）」：`hasHubIndex: false` → G3 false；`graphSize: 199` → G3 false（两条）。
  - 「探针自报错误时三道全判失败」：`{ ...OK, error: 'boom' }` → 三道 false，`reasons.join()` 含 `'boom'`。
  - 「字段缺失时判失败而不是抛异常」：`{}` → 三道 false，不抛。

  `describe('judgeNativeCheck')`（Review Focus 4）——全过的夹具：
  ```ts
  const NATIVE_OK = { sqlite: { v: '3.53.2', a: 42 }, keytarLoaded: true, jiebaCut: ['远程', ' ', 'MCP'], abi: '149', electron: '44.9.1', arch: 'arm64' };
  const NATIVE_EXPECTED = { expectedElectronVersion: '44.9.1', expectedArch: 'arm64' };
  ```
  - 「全过」：`{ ok: true, reasons: [] }`。
  - 「带 error 时判失败并带上原文」：`{ error: 'Could not locate the bindings file' }` → `ok: false`，`reasons.join()` 含 `'bindings'`。
  - 「读写回读的值不对时判失败」：`sqlite: { v: '3.53.2', a: 41 }` → false。
  - 「keytar 没加载上时判失败」：`keytarLoaded: false` → false。
  - 「分词返回空数组时判失败」：`jiebaCut: []` → false。
  - 「跑检查的 Electron 版本或架构与要打包的不一致时判失败」：`electron: '44.8.0'` → false；`arch: 'x64'` → false（两条）。
  - 「多个问题同时出现时逐条列出」：`{ keytarLoaded: false, jiebaCut: [] }`（其余同夹具）→ `ok: false`，`reasons.length >= 2`。

  `describe('checkNodeVersion')`（Review Focus 3）
  - 「主版本一致时通过」：`('v24.14.1', '24\n')` → `ok: true`。
  - 「主版本不一致时不通过，消息给出当前值、期望值与跳过办法」：`('v22.1.0', '24')` → `ok: false`，`message` 匹配 `/v22\.1\.0/`、`/24/`、`/MOMO_ALLOW_ANY_NODE/`。
  - 「.nvmrc 读不到、为空或只有空白时跳过检查」：`('v22.1.0', null)`、`('v22.1.0', '')`、`('v22.1.0', '   ')` → 三者都 `ok: true`（`it.each`）。
  - 「当前 Node 版本解析不出主版本时不通过」：`('abc', '24')` → `ok: false`。

  `describe('artifactPaths')`
  - 「arm64 的各路径」：入参 `{ version: '2.1.0-alpha.93', arch: 'arm64', outputDir: 'dist-installers', productName: 'Momo Studio', executableName: 'momo-studio' }` →
    ```ts
    {
      appDir: 'dist-installers/mac-arm64',
      appPath: 'dist-installers/mac-arm64/momo-studio.app',
      binaryPath: 'dist-installers/mac-arm64/momo-studio.app/Contents/MacOS/momo-studio',
      asarPath: 'dist-installers/mac-arm64/momo-studio.app/Contents/Resources/app.asar',
      dmgPath: 'dist-installers/Momo Studio-2.1.0-alpha.93-arm64.dmg',
    }
    ```
    （断言用 `path.join` 拼，不写死分隔符。）
  - 「不支持的架构抛 PackageMacError」：`arch: 'x64'`、`'universal'` → 抛，消息匹配 `/arm64/`。

  `describe('describeSignature')`（Review Focus 5）
  - 「Developer ID 签名」：输出含 `Identifier=io.momo-studio.desktop` 与 `Authority=Developer ID Application: Example (TEAMID)` → `{ status: 'signed', identifier: 'io.momo-studio.desktop' }`。
  - 「用户做的 ad-hoc 重签」：`Identifier=io.momo-studio.desktop`、`Signature=adhoc`、无 `Authority=` → `{ status: 'adhoc', identifier: 'io.momo-studio.desktop' }`。
  - 「Electron 出厂签名（等于未签名）」：`Identifier=Electron`、`Signature=adhoc`、`CodeDirectory v=20400 … flags=0x20002(adhoc,linker-signed)` → `{ status: 'unsigned', identifier: 'Electron' }`。
  - 「完全没签名」：`'…/momo-studio.app: code object is not signed at all '` → `{ status: 'unsigned', identifier: null }`。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `cd electron && node scripts/test.mjs tests/scripts/package-mac.test.ts`
Expected: FAIL——`Failed to resolve import "../../scripts/lib/package-mac-core.mjs"`（模块还不存在）。

- [ ] **Step 3: 实现 `package-mac-core.mjs` 与 `package-mac-core.d.mts`**

签名与导出见本任务 Interfaces。模块不碰文件系统、不碰子进程、不读环境变量。留给实现者的只有措辞与内部小工具函数，规则由用例定死：
- `resolveVersion`：三处 `trim()` 后比较，返回去掉空白的版本；任一处 trim 后为空串按「不一致」抛错。
- `parseProtocolPin`：正则同 `package-win.mjs:60`（`/#(v[\d.]+)$/`）。
- `readProtocolVersion`：正则同 `package-win.mjs:157`。
- `parseProbeOutput`：从最后一行往前找第一个 `JSON.parse` 成功且结果是「非数组、非 null 的对象」的行；找不到抛 `PackageMacError`，消息带原文的前 200 个字符。
- `judgeGates`：`probe.error` 非 null / 非 undefined 时三道全 false 并把 error 文本放进 `reasons`；其余按上面各条，字段缺失一律按不满足处理。
- `judgeNativeCheck`：逐项检查、逐条收集原因，最后 `ok = reasons.length === 0`。
- `checkNodeVersion`：`nvmrc` 为 null 或 trim 后为空 → `{ ok: true, message: '未找到 .nvmrc，跳过 Node 版本检查' }`；主版本取 `nodeVersion` 去掉开头的 `v` 后按 `.` 切的第一段，与 `nvmrc.trim()` 比较。
- `artifactPaths`：`arch !== 'arm64'` 抛 `PackageMacError`；各段用 `path.join` 拼。
- `describeSignature`：有 `Authority=` 行 → `signed`；否则 `Identifier=Electron` 或没有 `Identifier=` 行 → `unsigned`；其余有 `Signature=adhoc` → `adhoc`。

`.d.mts` 逐个声明上面 Interfaces 里的类型，不多不少。

- [ ] **Step 4: 跑一遍确认是绿的**

Run: `cd electron && node scripts/test.mjs tests/scripts/package-mac.test.ts`
Expected: PASS，全部用例通过（文件 1 个）。

- [ ] **Step 5: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck`（仓库根）
Expected: 两个 workspace 零 error——`tsconfig.test.json` 会经测试的 import 找到 `.d.mts`。
Run: `cd electron && npx eslint tests/scripts/package-mac.test.ts`
Expected: 零输出。

- [ ] **Step 6: Commit**

```bash
git add electron/scripts/lib/package-mac-core.mjs electron/scripts/lib/package-mac-core.d.mts electron/tests/scripts/package-mac.test.ts
git commit -m "feat(package): mac 打包的判定模块与单测"
```

---

### Task 2: 入口脚本、原生加载检查脚本与 `package:mac`

**Files:**
- Create: `electron/scripts/native-load-check.cjs`
- Create: `electron/scripts/package-mac.mjs`
- Modify: `electron/package.json`（`scripts` 里 `"package:win"` 之后加一行）
- Test: `electron/tests/scripts/package-mac.test.ts`（追加源码读取型锁）

**Interfaces:**
- Consumes: 任务 1 的全部导出；`electron/scripts/asar-probe.cjs`（不改，用法同 `package-win.mjs:131–135`）。
- Produces:
  - 命令 `node scripts/package-mac.mjs [--no-build] [--skip-verify]`；退出码 `0` = 全部通过，`1` = 失败。
  - `native-load-check.cjs` 的调用契约：`<Electron 可执行文件> native-load-check.cjs <root>`（环境变量 `ELECTRON_RUN_AS_NODE=1`）；`root` 是 electron 包目录（打包前预检）或打包产物的 `app.asar` 路径（门禁 G5）。恒输出一行 JSON、退出码恒为 `0`：成功时是任务 1 夹具 `NATIVE_OK` 的形状，失败时是 `{ error: string }`——由调用方判定。

- [ ] **Step 1: 写红的锁**——在 `electron/tests/scripts/package-mac.test.ts` 末尾追加 `describe('package-mac 入口脚本的源码锁')`：
  - 「打包配置里 npmRebuild 是布尔 false 且指定了本地 electronDist」：读 `package-mac.mjs` 源码，`/npmRebuild:\s*false/.test(src)` 与 `/electronDist:/.test(src)` 都为真。
  - 「不以命令行方式调用 electron-builder」：源码不含 `'exec electron-builder'`。
  - 「头注释写全了五道门禁」：源码含 `'G1'`、`'G4'`、`'G5'`。
  - 「package.json 的 package:mac 指向本脚本」：`JSON.parse(读 electron/package.json).scripts['package:mac'] === 'node scripts/package-mac.mjs'`。
  - 「原生加载检查不碰钥匙串」：`native-load-check.cjs` 源码不含 `setPassword`、`getPassword`、`deletePassword`、`findCredentials`（`it.each`）。

- [ ] **Step 2: 跑一遍确认是红的**

Run: `cd electron && node scripts/test.mjs tests/scripts/package-mac.test.ts`
Expected: FAIL——新加的五条失败（两个脚本与 `package:mac` 还不存在），任务 1 的用例仍通过。

- [ ] **Step 3: 实现 `electron/scripts/native-load-check.cjs`**

头注释写明调用契约（见 Interfaces）。逻辑：
1. `root = path.resolve(process.argv[2])`；没有参数时输出 `{ error: '用法：…' }`。
2. `sqlite`：`require(path.join(root, 'node_modules', 'better-sqlite3'))` → `new Database(':memory:')` → `exec('create table t(a integer); insert into t values (42)')` → `prepare('select sqlite_version() v, (select a from t) a').get()` → `close()`；结果放进 `sqlite`。
3. `keytarLoaded`：`require(path.join(root, 'node_modules', 'keytar'))` 后 `typeof mod.getPassword === 'function'`。**只加载，不调用任何函数。**
4. `jiebaCut`：`Jieba.withDict(dict).cut('远程 MCP 会话恢复', true)`，`Jieba` 取自 `require(path.join(root, 'node_modules', '@node-rs', 'jieba'))`，`dict` 取自 `require(path.join(root, 'node_modules', '@node-rs', 'jieba', 'dict'))` 的 `dict`（没有则取 `default`）——与生产代码 `electron/src/main/storage/memories/tokenize.ts:10–24` 同一调用。
5. 另带 `abi: process.versions.modules`、`electron: process.versions.electron`、`arch: process.arch`。
6. 任一步抛错：输出 `{ error: e.message }`。两种结果都 `console.log(JSON.stringify(...))` 后正常退出。

- [ ] **Step 4: 实现 `electron/scripts/package-mac.mjs`**

头注释写明：用法（`node scripts/package-mac.mjs [--no-build] [--skip-verify]`）、步骤、G1–G5 各查什么、两个坑（`--` 之后的参数失效；`npmRebuild` 命令行传入的是字符串）与预检的理由。日志前缀 `[package-mac]`；失败走 `die(msg)`——`console.error('\n[package-mac] ✗ ' + msg)` 后 `process.exit(1)`（同 `package-win.mjs:34–37`）。

`main()` 按下面的顺序，一步不过就 `die`：
1. **架构**：`process.arch !== 'arm64'` → `die('目前只支持 Apple Silicon（arm64），未在 ' + process.arch + ' 上验证')`。必须是第一件事。
2. **Node 版本**：`process.env.MOMO_ALLOW_ANY_NODE !== '1'` 时，`checkNodeVersion(process.versions.node, <读仓库根 .nvmrc，读不到给 null>)` 不通过则 `die(message)`。
3. **记下构建前的提交**：`git rev-parse --short HEAD` 与 `git status --porcelain`（在仓库根执行）。
4. **三处版本一致**：`resolveVersion`；协议 pin：`parseProtocolPin(electronPkg.dependencies['momo-hub-protocol'])`；仓库实装协议版本：`readProtocolVersion(<electron/node_modules/momo-hub-protocol/dist/version.js 的源码>)`。
5. **原生模块预检**：`electronExe = require('electron')`（经 `createRequire(path.join(electronRoot, 'package.json'))`，返回可执行文件路径，用法同 `scripts/test.mjs:13`）；要打包的 Electron 版本取自 `electron/node_modules/electron/package.json` 的 `version`。`spawnSync(electronExe, [nativeLoadCheck, electronRoot], { cwd: electronRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' })` → `parseProbeOutput(r.stdout)` → `judgeNativeCheck(result, { expectedElectronVersion, expectedArch: 'arm64' })`；不通过则 `die`，消息以「原生模块预检未通过（打包跳过了自动重建，二进制必须已是 Electron ABI）」开头，列出原因，最后给出修复命令 `cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`。
6. **构建**（没有 `--no-build` 时）：`spawnSync('npx', ['pnpm@9.0.0', '-r', 'build'], { cwd: repoRoot, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4096' } })`，非 0 即 `die`。随后确认 `electron/dist/main/index.js` 与 `renderer/dist/index.html` 存在，否则 `die`。
7. **打包**：
   ```js
   await build({
     projectDir: electronRoot,
     targets: Platform.MAC.createTarget(['dmg'], Arch.arm64),
     publish: 'never',
     config: {
       npmRebuild: false,
       electronDist: path.dirname(electronExe),
       afterPack: removeDefaultApp,
     },
   });
   ```
   `build` / `Platform` / `Arch` 取自 `createRequire(path.join(electronRoot, 'package.json'))('electron-builder')`。`removeDefaultApp(context)`：在 `context.appOutDir` 里找以 `.app` 结尾的那一项，删它的 `Contents/Resources/default_app.asar`；不存在就什么都不做，删除失败只警告。`build` 抛错 → `die(e.message)`。
8. **门禁**（没有 `--skip-verify` 时）。路径取 `artifactPaths({ version, arch: 'arm64', outputDir, productName, executableName })`，其中三项读自 `electronPkg.build`（`directories.output`、`productName`、`executableName`），再各自拼上 `electronRoot`；app、可执行文件、asar、dmg 任一不存在 → `die`。
   - G1–G3：`spawnSync(binaryPath, [asarProbePath, asarPath], …ELECTRON_RUN_AS_NODE=1…)` → `parseProbeOutput(r.stdout)` → `judgeGates(probe, { pinVersion, installedProtocol })`；不通过则 `die`，逐条列 `reasons`。
   - G4：`spawnSync(binaryPath, ['-e', "require(process.argv[process.argv.length-1]);console.log('LOADED_OK')", path.join(asarPath, 'dist', 'main', 'agent', 'runtime-entry.js')], …)`；`status !== 0` 或 stdout 不含 `LOADED_OK` → `die`（带上 stdout / stderr）。
   - G5：`spawnSync(binaryPath, [nativeLoadCheck, asarPath], …)` → `parseProbeOutput` → `judgeNativeCheck(result, 同预检的期望)`；不通过则 `die`。
   - 每过一道打一行 `✓ G<编号> <一句话>`。
9. **校验 dmg**：`spawnSync('hdiutil', ['verify', dmgPath], { encoding: 'utf8' })` 非 0 → `die`。
10. **摘要**：`✓ 安装包：<绝对路径>（<保留两位小数的 MB>）`、`✓ SHA256：<hex>`、`✓ 版本：<version> / 协议 pin <pinTag>`、签名状态（`spawnSync('codesign', ['-dv', appPath])` 的 stdout + stderr 交给 `describeSignature`：`signed` → 「已签名：<identifier>」；`adhoc` → 「ad-hoc 签名：<identifier>」；`unsigned` → 「未签名：拷给他人前对方需先执行 xattr -dr com.apple.quarantine」）、提交（再取一次 HEAD：变了则 `⚠` 提示「构建期间提交号由 X 变为 Y，产物对应的提交不确定」；工作区不干净则 `⚠` 提示「工作区有未提交改动，产物不对应任何一个提交」）。

`electron/package.json`：`"package:win"` 之后加 `"package:mac": "node scripts/package-mac.mjs"`。

- [ ] **Step 5: 静态检查**

Run: `cd electron && node --check scripts/package-mac.mjs && node --check scripts/native-load-check.cjs`
Expected: 零输出。
Run: `cd electron && node scripts/test.mjs tests/scripts/package-mac.test.ts`
Expected: PASS（任务 1 + 五条锁全过）。
Run: `npx pnpm@9.0.0 typecheck`
Expected: 零 error。

- [ ] **Step 6: Commit**

```bash
git add electron/scripts/package-mac.mjs electron/scripts/native-load-check.cjs electron/package.json electron/tests/scripts/package-mac.test.ts
git commit -m "feat(package): mac 本地打包脚本 package-mac.mjs"
```

---

### Task 3: 文档接线

**Files:**
- Modify: `AGENTS.md`——「关键命令」代码块的末尾（Windows 那条之后、「```」之前，约 94 行）、「常见陷阱」表最后一行之后（约 162 行）
- Modify: `docs/dev/release.md:43–65`（「3. 产出安装包」「4. 校验产物」两节）

**Interfaces:**
- Consumes: 任务 2 的命令与门禁编号。

- [ ] **Step 1: `AGENTS.md`「关键命令」**——在 `cd electron && node scripts/package-win.mjs          # 加 --no-build 复用既有 dist` 之后、代码块结束之前加：

```bash
# mac 安装包本地打包（Apple Silicon；构建 + 原生模块预检 + 打包 + 对产物做 5 道门禁，详见脚本头注释）
# G1–G4 同 Windows；G5 包内原生模块在打包运行时下真实加载。不签名，只支持 arm64
cd electron && node scripts/package-mac.mjs          # 加 --no-build 复用既有 dist
```

- [ ] **Step 2: `AGENTS.md`「常见陷阱」表末尾加两行**（三列：陷阱 / 症状 / 解决）：

```markdown
| `electron-builder -- <参数>` 之后的参数全部不生效 | pnpm 把 `--` 原样传给 electron-builder，yargs 把其后的 `--mac` / `--publish` / `--config.*` 都当成位置参数：照默认行为打当前平台、照常重建原生模块（2026-12-09 mac 打包实录；`.github/workflows/build.yml` 三个 job 是同样写法，出对的包只是因为默认值碰巧正确） | 调 electron-builder 不要带 `--`；更稳妥的是走程序化接口（`scripts/package-win.mjs` / `scripts/package-mac.mjs` 的做法）。命令行 `--config.npmRebuild=false` 传入的是字符串 `"false"`，而 app-builder-lib 的判断是 `=== false`，不要指望它关掉重建 |
| electron-builder 打包前自动重建原生模块，扫的是整个 pnpm workspace | `npx pnpm@9.0.0 --filter ./electron dist` 在 mac 本机失败：`node-gyp failed to rebuild …/canvas@2.11.2`（`/bin/sh: pkg-config: command not found`）——renderer 的测试依赖 `canvas` 在本机编不了（2026-12-09 实录）；重建还会替换主检出里的原生二进制 | mac 打包走 `cd electron && node scripts/package-mac.mjs`（`npmRebuild: false`；打包前用要打进包里的那份 Electron 真实加载原生模块，不对就停下并给出 `electron-rebuild` 命令） |
```

- [ ] **Step 3: `docs/dev/release.md`「3. 产出安装包」**——整节（从 `### 3. 产出安装包` 到 `- Windows：CI 产出 nsis exe（`build-windows` job）。`）替换为：

```markdown
### 3. 产出安装包

macOS（Apple Silicon）用标准化脚本——构建 + 原生模块预检 + 打包 + 对产物做 5 道门禁（详见 `electron/scripts/package-mac.mjs` 头注释）：

```bash
cd electron && node scripts/package-mac.mjs          # 加 --no-build 复用既有 dist
```

其它平台与目标：

```bash
npx pnpm@9.0.0 --filter ./electron dist
```

产物输出到 `electron/dist-installers/`：
- macOS arm64：`Momo Studio-2.0.0-arm64.dmg`（`package-mac.mjs`）
- macOS x64：`Momo Studio-2.0.0.dmg`
- Linux x64：`Momo Studio-2.0.0.AppImage`、`Momo Studio-2.0.0.deb`
- Windows：CI 产出 nsis exe（`build-windows` job）。
```

（四条产物清单只给 macOS arm64 那条加了括注，其余三条逐字不变。）

- [ ] **Step 4: `docs/dev/release.md`「4. 校验产物」**——在代码块之前加一句，代码块不动：

```markdown
经 `package-mac.mjs` 产出的 mac 安装包已含 dmg 校验并在摘要里输出 SHA256；下面是手动校验的命令：
```

- [ ] **Step 5: 核对改动范围**

Run: `git diff --stat HEAD` 与 `git diff HEAD -- AGENTS.md docs/dev/release.md`
Expected: 只改这两个文件的上述位置——`AGENTS.md` 只多出「关键命令」三行与陷阱表两行；`release.md` 只动 §3、§4；`nvm use 20` 等过时字样原样保留。

- [ ] **Step 6: Commit**

```bash
git add AGENTS.md docs/dev/release.md
git commit -m "docs: mac 打包入口写进关键命令、陷阱表与发布流程"
```

---

### Task 4: 实跑验收与回填（控制者；worktree 里，主检出只读）

**Files:**
- Modify: `docs/specs/2026-12-10-package-mac-script-design.md`（「附录：实施期修订」）
- Modify: `docs/plans/2026-12-10-package-mac-script.md`（「执行期修订」）
- Modify: `.omo/feature-matrices/2026-12-10-package-mac-script.md`（W5 回填，gitignored）

- [ ] **Step 1: 预检的失败路径（红）**——worktree 刚装完依赖、原生模块还是宿主 Node ABI 时直接跑 `cd electron && node scripts/package-mac.mjs`。
Expected: 退出码 1；在原生模块预检处停下（没有进入构建），消息含 `electron-rebuild -f -w better-sqlite3 -w keytar`。记录输出。
- [ ] **Step 2: 按提示重建后再跑（绿）**：`cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`，再跑脚本。
Expected: 退出码 0；G1–G5 各一行 `✓`；摘要含安装包路径、SHA256、版本与协议 pin、「未签名」提示。
- [ ] **Step 3: 产物与 2026-12-10 手测产物对比**——挂载 dmg：
  `Info.plist` 的 `CFBundleIdentifier` = `io.momo-studio.desktop`、`CFBundleShortVersionString` = 当前版本、`CFBundleIconFile` = `icon.icns`；`Contents/Resources` 里有 `icon.icns`、没有 `electron.icns`、**没有 `default_app.asar`**；asar 内含会话恢复的代码（`dist/main/mcp/http-client.js` 含 `sessionRestored`）；签名状态与原版 Electron.app 相同。
- [ ] **Step 4: `--no-build`**——紧接着再跑一次 `node scripts/package-mac.mjs --no-build`。
Expected: 退出码 0；全程没有出现 `pnpm -r build` 的输出。
- [ ] **Step 5: 测试与门禁**——`node scripts/test.mjs tests/scripts/package-mac.test.ts` 单跑；`npx pnpm@9.0.0 typecheck`；`npx pnpm@9.0.0 lint`；`cd electron && npx eslint tests/scripts/package-mac.test.ts`；electron 全量（`cd electron && node scripts/test.mjs`，后台）记录汇总行的文件数与用例数。
- [ ] **Step 6: 主检出未被触碰**——`node_modules/.pnpm/better-sqlite3@*/…/better_sqlite3.node` 与 `keytar.node` 的 SHA256 前 16 位仍是 `e7f281db2ebf7884` / `6c32c41c0e5a9e54`；`git status --porcelain` 为空、仍在 `main`。
- [ ] **Step 7: 回填**——矩阵 W5 逐格填证据；设计与计划补「实施期修订」；台账 `.superpowers/sdd/2026-12-10-package-mac-script/progress.md` 记录。

---

## 执行期修订

计划原文未改，以本节与台账 `.superpowers/sdd/2026-12-10-package-mac-script/progress.md` 为准；设计侧的对应说明见设计文档的「附录：实施期修订」。

- **整分支评审与之后的两轮**：
  - 整分支评审（GLM-5.4）的结论是「代码可以直接合并，合并前要改的只有文档」：`AGENTS.md` 新增的陷阱行、脚本头注释、设计与计划里同源的两句与事实相反——不带 `--` 的命令行 `--config.npmRebuild=false` 经 app-builder-lib 配置校验的类型强转**实际生效**（控制者把读码推断写成了事实）；`package-win.mjs` 走的是命令行形态而不是程序化接口。16 条控制者裁定评审者都同意；34 条暂缓的次要条目逐条分诊，没有一条单独构成合并前必须修。
  - 修复波（一次派完，提交 `193e9cca`、`c61de128`、`5b239039`）：改准上面两句及其同源文字；入口脚本八处加固（协议版本读不到时早停、git 失败不中止、Node 检查打一行、签名探测起不来的措辞、Rosetta 提示、产物存在性检查外移并新增六项、前缀常量、依赖没装的提示）；九条测试与锁。
  - 小轮次（提交 `b8ba8b06`）：复审指出接线锁的另一半留了余量（按次数计数把守卫函数的定义与转发也计入），改为按调用点逐个断言；控制者实跑又查出协议版本**文件缺失**时走的是英文原始报错，补上；另六处一两行的小改。

- **Task 0**：新 worktree 的 Electron 二进制在首次 `require('electron')` 时才安装（本地缓存 3 秒）。原生模块保持宿主 ABI 直到 Task 4 步骤 2，所以 Task 1–3 期间不跑 electron 全量、也不做基线全量——基线改为 Task 4 步骤 5 的全量。
- **Task 1**：任务书 Step 1 的 `SCRIPTS` 路径常量当时用不到（会撞 `no-unused-vars`），留到 Task 2 追加源码锁时再加。评审一条重要（`resolveVersion` 三处全空不抛）与两条经裁定并入的次要（失败消息带原文、跳过时说明），一轮修复后复审通过。
- **Task 2**：
  - 步骤 4 第 7 条的 `electronDist: path.dirname(electronExe)` 作废，改为「electron 包目录 + `dist`」（设计附录 R1）。
  - 步骤 1 的 keytar 源码锁由「不出现名字」改为「不出现调用」（设计附录 R5）。
  - 控制者裁定补三条：子进程启动失败 / 被信号杀死一律 `die` 并带上 stderr；`codesign -dv` 的输出走 stderr、不因退出码中止；「子进程结果 → 失败说明」的判定抽成 `describeNativeCheckSpawnFailure` 并配单测（设计附录 R4）。守卫拆成 `guardSpawnError`（只判 `error`）与 `guardSpawn`。
  - 评审两轮修复后复审通过：源码锁只认非注释行与头注释段；预检 / G5 被信号杀死走步骤分支。
  - 整分支评审查明 Architecture 一句里「`--config.npmRebuild=false` 是字符串、所以关不掉重建」这个坑不成立（字符串这半句成立，不成立的是「因此关不掉」）——app-builder-lib 26.15.3 的配置校验（AJV `coerceTypes: true`）会做类型强转，命令行写法实际生效、属隐式行为（见设计附录）；已改准四处同源文字（AGENTS.md 陷阱表、脚本头注释、设计反目标与附录）。
- **Task 3**：按代码块内的既有风格，在 Windows 命令与 mac 命令组之间加一个空行；评审通过。
- **Task 4**（控制者实跑）：
  - 步骤 1 的红用例符合预期。步骤 2 按脚本当时给出的 `-w` 形态重建会以退出码 255 收场（撞 `canvas`），改用 `-o` 形态后退出码 0；脚本给出的修复命令随之改为 `-o`、恒带绝对路径前缀、路径用 shell 单引号转义（设计附录 R2、R3）。这一处前后三轮修复、三轮复审。
  - `AGENTS.md` 新加陷阱表第二行里 `canvas` 的说法改准（electron 生产依赖 `pdfjs-dist` 的可选依赖）。
  - 查明并记入设计附录：两种包管理器收集器的产物布局不同但各自自洽；主检出的 `electron/dist` 有 52 个陈旧 `.js`。
  - 对比脚本里「主进程代码与手测产物完全相同」的预期定错了——手测产物多出的 52 个是陈旧文件，按此裁定为通过。
  - 最终取数（代码提交 `b8ba8b06`，其后只有文档提交）：新测试文件 74 条；electron 全量 `752 passed | 2 skipped (754)` 文件、`8391 passed | 10 skipped (8401)` 用例；renderer 全量 296 文件 / 4719 用例；typecheck、lint、测试文件 eslint 全过；`--no-build` 与 `pnpm package:mac --no-build` 均通过；主检出的原生模块哈希、工作区与真实数据库未变。
