# mac 本地打包脚本 package-mac — 设计（2026-12-10）

状态：已实施（分支 `feat/package-mac-script`，最终代码提交 `b8ba8b06`，2026-12-10；尚未合并）。实施期的修订见文末「附录：实施期修订」，完整裁定与证据见执行台账 `.superpowers/sdd/2026-12-10-package-mac-script/progress.md`（gitignored）。
范围：方案 1「只加脚本和说明」——负责人 2026-12-10 选定

## 1. 背景与意图

- 文档里的 mac 打包命令（`npx pnpm@9.0.0 --filter ./electron dist`）在本机会失败：electron-builder 默认在打包前重建原生模块，扫的是整个 pnpm workspace，撞上 `canvas`（本机没有 `pkg-config`，编不了〔实施期勘误：这里原写「renderer 的测试依赖」，实为 electron 生产依赖 `pdfjs-dist` 的可选依赖，见文末附录〕）就中止。2026-12-09 实测。
- 这条路径产出的安装包没有任何校验。Windows 早有对等的 `electron/scripts/package-win.mjs`（构建 → 打包 → 对产物做 4 道门禁），mac 没有。
- 意图：一条命令产出**验证过的** mac 安装包，不再靠人手记步骤。

## 2. 目标 / 非目标 / 反目标

**目标**

- 命令：`cd electron && node scripts/package-mac.mjs`（也可用 `pnpm package:mac`，但包内依赖布局不同，见文末附录）。
- 步骤：环境与版本检查 → 构建 → 原生模块预检 → 打包 → 对产物做门禁 → 校验 dmg → 输出摘要。

**非目标**

- 跨架构（x64 / universal）。
- 签名与公证。
- 修 CI、修 `package-win.mjs`、清理 `scripts/dist.sh`（另案）。
- 发版动作：升版本号、打 tag、写 CHANGELOG。

**反目标**

- 脚本自己去重建原生模块——会替换主检出里的二进制（AGENTS.md 陷阱「ABI 反复横跳」），在本机还会撞上 `canvas`。
- 用命令行方式调用 electron-builder——pnpm 会把 `--` 原样传下去，其后的参数全部失效；`--config.npmRebuild=false` 传进去是字符串 `"false"`，而 app-builder-lib 的判断是 `=== false`（`packager.js:454`）。〔实施期勘误：不带 `--` 的 `--config.npmRebuild=false` 在 26.15.3 上经 app-builder-lib 配置校验（AJV `coerceTypes: true`）实际会变成布尔、能关掉重建，属隐式行为；本脚本用程序化接口是为了显式给布尔值，见文末附录〕
- 任一门禁失败后不报错退出。

## 3. 约束

- Node 24（根 `.nvmrc`）；命令统一用 `npx pnpm@9.0.0`。
- 三处 `package.json` 版本一致（与 Windows 脚本同一检查）。
- 原生模块自 2026-11-13 起恒为 Electron ABI；脚本不得改动它们。
- 代码注释与文档用中文；标识符用英文。

## 4. 方案（范围）

| 方案 | 内容 | 取舍 |
|---|---|---|
| 1 只加脚本和说明 | 新脚本 + `package:mac` + `AGENTS.md` 关键命令与陷阱表 + `docs/dev/release.md` 打包步骤 | 改动小，能在本机完整验证 |
| 2 再加上 CI | 修 `.github/workflows/build.yml` 三个 job 里无效的 `--`，mac job 改为调用新脚本 | 更彻底；CI 本机验证不了，要推上去看 |
| 3 再加上清理 `scripts/dist.sh` | 过时 shell 脚本的 mac 路径委托给新脚本或删除 | 牵出 `scripts/` 下一整套停在 Node 20 的脚本，是另一件事 |

**选定：方案 1。** 2、3 以后分开做。

## 5. 步骤设计

0. **环境检查**〔设计者裁定〕
   - Node 主版本须等于根 `.nvmrc`（现为 24），不等即停；`MOMO_ALLOW_ANY_NODE=1` 可跳过（沿用旧 shell 脚本的逃生口名字）。读 `.nvmrc` 而不写死数字，避免像 `scripts/lib/common.sh` 那样停在 Node 20。
   - 记录构建开始与结束时的 git 提交号；两者不同或工作区不干净时**只警告**，不中止（2026-12-09 实录：构建期间别的会话在同一检出里切了分支）。
1. **三处版本一致**：同 Windows 脚本。
2. **构建**：仓库根 `npx pnpm@9.0.0 -r build`，带 `NODE_OPTIONS=--max-old-space-size=4096`（同 Windows 脚本）。`--no-build` 复用既有 dist。**不跑 typecheck 与测试**——与 Windows 脚本一致，三道闸见 `docs/dev/release.md`。〔设计者裁定〕
3. **原生模块预检**〔设计者裁定，核心〕
   - 因为下一步跳过了自动重建，二进制必须已是 Electron ABI。用将要打进包里的那份 Electron（`electron/node_modules/electron/dist/Electron.app`）以 `ELECTRON_RUN_AS_NODE=1` 真实加载：`better-sqlite3` 真实构造 `:memory:` 库、`keytar` 只加载不调用（不碰钥匙串）、`@node-rs/jieba` 按生产同一调用分词。
   - 不通过即停，给出修复命令：`cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`。〔实施期修订：`-w` 形态在本机会以失败收场，改为 `-o better-sqlite3,keytar`，并恒带 `cd '<electron 目录绝对路径>' &&` 前缀——见文末附录 R2、R3〕
4. **打包**：electron-builder 程序化接口（不是命令行）。
   - `targets`：mac、dmg、`process.arch`；`publish: 'never'`。
   - `config.npmRebuild: false`（真正的布尔值）；`config.electronDist` 指向本地 Electron（不走网络，同 Windows 脚本的理由）。
   - `config.afterPack`：删掉 `Contents/Resources/default_app.asar`——自定义 Electron 分发包时 electron-builder 不做这一步清理，标准构建（CI、2026-11-04 的 alpha.57）的产物里没有它。〔设计者裁定〕
   - **只支持 Apple Silicon**：`process.arch` 不是 `arm64` 时直接停下说明「未在 Intel 上验证」；不写没验证过的 x64 路径。〔设计者裁定〕
5. **门禁 G1–G5**：对 `dist-installers/mac-arm64/momo-studio.app`。
   - G1 asar 内协议包版本 = pin；G2 协议 `PROTOCOL_VERSION` = 仓库实装；G3 runtime 子进程 eager 依赖图零 electron 运行期依赖；G4 打包运行时加载 `runtime-entry.js` 成功——四道与 Windows 脚本同口径，复用 `electron/scripts/asar-probe.cjs`。
   - G5 包内原生模块真实加载：用包内的可执行文件经 `app.asar` 加载 `better-sqlite3`（真实读写）、`keytar`（只加载）、`@node-rs/jieba`（分词）。〔设计者裁定〕依据：2026-09-25 mac 打包事故「装出 Node ABI 二进制、打包 app 起不来」——预检管的是打包前，G5 管的是装进包里的那一份。
   - `--skip-verify` 跳过门禁（仅排障，同 Windows 脚本）。
6. **校验 dmg**：文件存在 + `hdiutil verify`。
7. **摘要**：路径、大小、SHA256、版本、协议 pin、签名状态。签名状态只如实报告：没有证书时 electron-builder 会跳过签名，摘要里提示「拷给他人需先去掉隔离属性」。

## 6. 代码结构〔设计者裁定〕

- `electron/scripts/package-mac.mjs`：入口与编排（参数、子进程、日志、退出码）。
- `electron/scripts/lib/package-mac-core.mjs`：纯函数——版本一致性、协议 pin 解析、G1–G3 判定、探针输出解析（取最后一个 JSON 行；空、非 JSON 都算失败）、原生检查结果判定、Node 版本检查、dmg 路径〔实施期修订：另加 `describeSignature`、`describeNativeCheckSpawnFailure`、`formatRebuildRemedy`，见文末附录 R4〕。拆出来是为了能单测判定逻辑的失败分支——这些分支在真实运行里不会天天出现，但判错了就是把坏包放行。
- `electron/scripts/lib/package-mac-core.d.mts`：手写类型声明。`electron/tsconfig.test.json` 没开 `allowJs`，测试里直接 import `.mjs` 过不了 typecheck。

## 7. 文件清单

**新增**

- `electron/scripts/package-mac.mjs`
- `electron/scripts/lib/package-mac-core.mjs`、`package-mac-core.d.mts`
- `electron/tests/scripts/package-mac-core.test.ts`
- `docs/specs/2026-12-10-package-mac-script-design.md`（本文）、`docs/plans/2026-12-10-package-mac-script.md`

**修改**

- `electron/package.json`：`"package:mac": "node scripts/package-mac.mjs"`（与 `package:win` 并列）。
- `AGENTS.md`：「关键命令」加 mac 一条（含门禁说明）；「常见陷阱」加两行——`electron-builder -- <参数>` 之后的参数全部失效；electron-builder 自动重建会扫整个 workspace、在本机撞 `canvas`，mac 打包走脚本。
- `docs/dev/release.md`：「3. 产出安装包」的 mac 一行改为脚本命令；「4. 校验产物」注明 mac 已含在脚本里。

**显式不改**

- `.github/workflows/build.yml`（方案 2）。
- `electron/scripts/package-win.mjs`（它的命令行写法 `--config.npmRebuild=false` 在 26.15.3 上靠 app-builder-lib 配置校验的类型强转实际生效；没在 Windows 上实跑过，另案）。
- `scripts/dist.sh`、`scripts/abi.sh`、`scripts/lib/common.sh` 及 `scripts/` 下其余停在 Node 20 的脚本（方案 3）。
- `docs/dev/release.md` 里的 `nvm use 20` 等过时字样、`docs/dev/setup.md`。
- `CHANGELOG.md`（要不要记一笔由负责人定）。
- `electron/package.json` 的 `dist` / `pack` 两个脚本。

## 8. 测试与验收

**单元测试**（`electron/tests/scripts/package-mac-core.test.ts`，经 `node scripts/test.mjs` 跑）

- 三处版本不一致时报错；协议 pin 不是 `#vX.Y.Z` 形态时报错。
- G1 / G2 / G3 各自的失败分支与全过。
- 探针输出：空、不是 JSON、多行时取最后一行。
- 原生检查结果：成功、缺字段、带 `error`。
- Node 版本：一致、不一致、`.nvmrc` 读不到。
- dmg 路径与版本拼装。
- 源码读取型锁：`package-mac.mjs` 里 `npmRebuild: false` 与 `electronDist` 两项都在；`electron/package.json` 的 `package:mac` 指向该脚本。

**实跑验收**（新 worktree，隔离于主检出）

1. 全新检出上直接跑：原生模块预检应失败并给出 `electron-rebuild` 命令（红）。
2. 按提示重建后再跑：全流程绿，产出 dmg；与 2026-12-10 手测产物的结构逐项一致（图标、名称、版本、asar 内容、G1–G5）。
3. `--no-build` 复用 dist 可用。
4. 全程主检出的原生模块哈希不变；真实数据库的修改时间不变。
5. 新测试文件单跑通过；`typecheck`（含 `tsconfig.test.json`）通过；对新增测试文件手工跑 eslint。

**执行方式**〔设计者裁定，沿用负责人此前的分工〕

- 分支 `feat/package-mac-script`，新 worktree；不合并，等负责人决定。
- 写代码与测试：GLM-5.3-Flash 子代理；评审：GLM-5.4 子代理；控制者（GLM-5.4）负责计划、复核与实跑验收。

## 9. 留给实现者

- 日志措辞、函数拆分粒度、测试用例的组织方式。
- `afterPack` 里删除文件失败时的处理（警告即可——该文件无害）。

## 附录：写计划时的修订（2026-12-10）

负责人确认设计后写实施计划，核事实时做了四处修订，均不改变范围与取舍：

- **预检挪到构建之前**：§5 原把原生模块预检排在构建之后；预检只要几秒、构建要好几分钟，不过就该早停。实施顺序为：架构与 Node 检查 → 记提交号 → 版本一致 → 原生模块预检 → 构建 → 打包 → 门禁 → 校验 dmg → 摘要。
- **新增一个共用脚本 `electron/scripts/native-load-check.cjs`**：原生模块的真实加载检查单独成文件（由要打包的那份 Electron 以 `ELECTRON_RUN_AS_NODE=1` 运行），打包前预检传 electron 包目录、门禁 G5 传 `app.asar` 路径——同一份检查代码，两种根目录。
- **判定模块多一个函数 `describeSignature`**：摘要里的签名状态分「已签名 / ad-hoc 重签 / 未签名」三档如实报告；Electron 出厂自带的 linker 签名按「未签名」报。
- **测试文件定名 `electron/tests/scripts/package-mac.test.ts`**（判定逻辑的用例 + 入口脚本的源码读取型锁）。类型声明文件名 `package-mac-core.d.mts` 经实验确认可行：本仓库 `moduleResolution: Node`、TypeScript 5.9.3 下，测试 import `x.mjs` 能解析到 `x.d.mts`（无声明文件时报 TS7016）。

实施计划：`docs/plans/2026-12-10-package-mac-script.md`。

## 附录：实施期修订（2026-12-10）

实施与实跑验收期间做的修订。设计正文已就地加注；完整裁定、评审结论与证据见执行台账 `.superpowers/sdd/2026-12-10-package-mac-script/progress.md`（gitignored）。

### 对设计的修订

| 编号 | 原设计 / 计划 | 修订 | 依据 |
|---|---|---|---|
| R1 | 打包配置的 `electronDist` 取「可执行文件的上一级目录」 | 取「electron 包目录 + `dist`」（`path.dirname(require.resolve('electron/package.json'))` 再拼 `dist`）；可执行文件路径只用于预检与 G4 / G5 的子进程 | mac 上可执行文件在 `Electron.app/Contents/MacOS/` 里面，上一级不是 dist（Windows 的 `electron.exe` 直接躺在 dist 里，那边的脚本才可以那么写）；app-builder-lib 26.15.3 的 `macPackager.js:347-349` 取 `<electronDist>/Electron.app` |
| R2 | §5 第 3 步的修复命令 `electron-rebuild -f -w better-sqlite3 -w keytar` | `npx electron-rebuild -f -o better-sqlite3,keytar`（与 CI 同款） | `@electron/rebuild` 4.2.0 的 `-w` 在实现里是「额外加上」，不限制范围：实测会扫到 `canvas` 并以退出码 255、`✖ Rebuild Failed` 收场（两个模块其实已重建）；`-o` 退出码 0、18 秒。**`AGENTS.md` 陷阱表既有两行里的 `-w` 写法不在本次范围** |
| R3 | 修复命令带 `cd electron &&` 前缀 | 恒返回 `cd '<electron 目录绝对路径>' && npx electron-rebuild -f -o better-sqlite3,keytar`，路径用 shell 的单引号转义；入参不是非空字符串时退回不带 `cd` 的裸命令 | 脚本用法是在 `electron/` 里运行，带 `cd electron &&` 在该目录里照贴会失败、`&&` 短路；按 `process.cwd()` 判断也不行——经 `pnpm run` 启动时它不等于人的终端目录 |
| R4 | §6 判定模块的函数清单 | 另加 `describeSignature`、`describeNativeCheckSpawnFailure(run, step)`、`formatRebuildRemedy(electronRoot)` | 预检与 G5 的子进程被信号杀死 / 非 0 退出 / 无输出时要有带前缀与修复命令的人话（`.node` 签名态损坏时加载即 SIGKILL，见 AGENTS.md 陷阱表）；研发红线要求错误路径有专项测试 |
| R5 | 源码锁对整份源码断言；keytar 的锁是「源码不出现四个函数名」 | 配置锁对「去掉注释（整行 `//` 与块注释）后的源码」断言，并要求入口脚本里不出现命令字面量；头注释锁只认第一个 `import` 之前的段、逐道断言 G1…G5；keytar 的锁是「不出现调用」 | 评审用变异证明原写法会被注释满足而空转；「不出现名字」与 `typeof mod.getPassword === 'function'` 互斥 |
| R6 | §8 的测试清单 | 判定逻辑 + 源码锁共 74 条；另有 `describeNativeCheckSpawnFailure`、`formatRebuildRemedy`、`resolveVersion` 全空等用例，以及接线、取值、导出、语法四类锁 | 评审与实跑补出来的失败分支 |
| R7 | §5 没有规定「协议版本读不到」时怎么办 | 读不到仓库实装的协议版本（文件不存在，或里面没有 `PROTOCOL_VERSION`）时在构建之前就停，并提示先安装依赖 | 不带着 `null` 白跑一场构建、到最后才在 G2 失败；实跑又查出文件缺失时原本走的是英文原始报错 |
| R8 | §5 第 0 步：记提交号，变了只警告 | 取提交号与工作区状态的两处 git 调用也不中止：失败时警告一行，提交号记「未知」 | 它们只是信息 |
| R9 | §5 第 5 步的存在性检查 | 存在性检查不受 `--skip-verify` 影响，并新增六项：`icon.icns`、`renderer/index.html`，以及 `agents` / `marketplace` / `fonts` / `skills` 四个目录；不新增门禁编号 | 图标回落到 `electron.icns`、renderer 入口缺失，此前都不会被拦 |
| R10 | §5 第 7 步的摘要与几处提示 | 签名探测起不来时报「⚠ 无法确认签名状态」而不是「未签名」；Node 版本检查通过或跳过都打一行；在 Apple Silicon 上用 x64（Rosetta）的 Node 时提醒换 arm64；依赖没装时在最外层兜底追加安装提示；预检与 G5 的步骤前缀抽成常量 | 整分支评审的分诊 |

### 实施期查明的事实（不是本脚本的缺陷，记下来免得重复踩）

- **`canvas` 的来源**：§1 原写「renderer 的测试依赖」不准确。`canvas@2.11.2` 是 electron **生产依赖** `pdfjs-dist` 的可选依赖（同时是 renderer 的 jsdom 的可选对等依赖），所以会进 electron-builder 的重建候选集。它的 49 个 JS 文件会进安装包的 asar（没有原生二进制，无害）——`AGENTS.md` 既有 Windows 行「canvas 不进 `app.asar`」在 mac 上不成立。
- **包管理器的判定取决于启动方式**：经 pnpm 启动（CI、`scripts/package-win.mjs`、`pnpm package:mac`）→ pnpm 收集器；纯 node 进程（`node scripts/package-mac.mjs`）→ npm 收集器。两种布局不同（多版本包的第二个副本嵌套位置不同，asar 内文件数 4397 对 4376），用依赖一致性探针核对——在产物自带运行时里对 asar 内每个包的每个 dependency 做真实解析并核对 semver 范围：319 / 323 条依赖里解析到包外 0、找不到 0、版本不符 0。不为此改脚本。
- **陈旧编译产物会被装进包**：主检出的 `electron/dist/main` 累积了 52 个源码已删除的 `.js`（534 个；全新构建是 482 个）。本脚本与 Windows 脚本一样不清空 `electron/dist`，在累积了陈旧产物的检出里打包会把它们带进 asar。要干净的包，先删掉 `electron/dist` 再跑。
- **新 worktree 的 Electron 二进制**：新版 Electron 包在首次 `require('electron')` 时才安装；本地缓存里有 zip 时 3 秒完成、不联网。
- **bash 的坑**（写验收脚本时踩到）：这台机器的两个 bash（系统自带的与 Homebrew 5.3.9）里，双引号内 `$变量` 后面紧跟中文或全角标点时，变量名会吞掉下一个字符的第一个字节，不报错、直接输出错内容。写 shell 一律用 `${变量}`。
- **命令行的 `npmRebuild=false` 实际生效**：实施期曾把「字符串 `"false"` 对 `=== false` 不生效」写成事实，整分支评审查明 app-builder-lib 的配置校验会做类型强转——那只是读码推断，没有实测。教训与研发红线一致：否定性结论要实测。

### 验收结果（2026-12-10，独立 worktree）

- 全新检出的依赖状态（`better-sqlite3` 是宿主 ABI）下直接跑：退出码 1、停在原生模块预检、没有进入构建，消息含原始报错与修复命令。
- 按提示重建（`-o` 形态）后再跑：退出码 0，约 70 秒，G1–G5 全过。`--no-build` 约 34 秒；经 `pnpm package:mac --no-build` 约 31 秒。
- 产物与当日手工打包的产物逐项一致（Info.plist 五项、图标、renderer 119 个文件、主进程 482 个文件、包内原生模块三份）；比手工产物干净（没有 `default_app.asar`，没有陈旧 `.js`）。
- 新测试文件 74 条；在代码提交 `b8ba8b06` 上取数（其后只有文档提交）：electron 全量 754 文件 / 8401 用例（较 `main` 恰好多 1 个文件、74 条），renderer 全量 296 文件 / 4719 用例；typecheck、lint、测试文件 eslint 全过。
- 失败路径也实跑过：git 不可用时警告并继续；协议版本文件缺失时在构建前停下并给人话；原生模块预检失败时的修复命令在哪个目录下照贴都能执行。
- 主检出的原生模块、工作区与真实数据库全程未被触碰。

### 已知限制与留给负责人的事项

- 只支持 Apple Silicon；不主动签名——钥匙串里有 Developer ID 证书时 electron-builder 会自动签。
- 不清空 `electron/dist`（见上）。
- 原生模块清单写死为 `better-sqlite3` / `keytar` / `@node-rs/jieba` 三个；以后新增原生依赖时预检与 G5 不会覆盖，`npmRebuild: false` 下宿主 ABI 的二进制会原样进包。
- 范围外、建议另案：
  - `AGENTS.md` 陷阱表既有两行，以及 `scripts/abi.sh`、`docs/dev/release.md`、`.opencode/skills/momo-acceptance`、`tests/e2e/` 头注释里的 `electron-rebuild -w … -w keytar` 写法，在 mac 上会以失败收场，可统一改成 `-o`；
  - `docs/dev/release.md` 里的 `nvm use 20` 等过时字样与 `scripts/` 下停在 Node 20 的脚本家族；
  - `.github/workflows/build.yml` 三个 job 的 `electron-builder -- …`（`--` 之后的参数无效）；
  - `scripts/package-win.mjs` 的命令行写法没在 Windows 上实跑过（`--config.npmRebuild=false` 在 26.15.3 上靠配置校验的类型强转实际生效）；
  - 依赖一致性探针可以做成第六道门禁（脚本留在台账目录：`dep-consistency.cjs`）。
