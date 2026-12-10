# mac 本地打包脚本 package-mac — 设计（2026-12-10）

状态：负责人已确认（2026-12-10；小改动，短设计）
范围：方案 1「只加脚本和说明」——负责人 2026-12-10 选定

## 1. 背景与意图

- 文档里的 mac 打包命令（`npx pnpm@9.0.0 --filter ./electron dist`）在本机会失败：electron-builder 默认在打包前重建原生模块，扫的是整个 pnpm workspace，撞上 renderer 的测试依赖 `canvas`（本机没有 `pkg-config`，编不了）就中止。2026-12-09 实测。
- 这条路径产出的安装包没有任何校验。Windows 早有对等的 `electron/scripts/package-win.mjs`（构建 → 打包 → 对产物做 4 道门禁），mac 没有。
- 意图：一条命令产出**验证过的** mac 安装包，不再靠人手记步骤。

## 2. 目标 / 非目标 / 反目标

**目标**

- 命令：`cd electron && node scripts/package-mac.mjs`（等价 `pnpm package:mac`）。
- 步骤：环境与版本检查 → 构建 → 原生模块预检 → 打包 → 对产物做门禁 → 校验 dmg → 输出摘要。

**非目标**

- 跨架构（x64 / universal）。
- 签名与公证。
- 修 CI、修 `package-win.mjs`、清理 `scripts/dist.sh`（另案）。
- 发版动作：升版本号、打 tag、写 CHANGELOG。

**反目标**

- 脚本自己去重建原生模块——会替换主检出里的二进制（AGENTS.md 陷阱「ABI 反复横跳」），在本机还会撞上 `canvas`。
- 用命令行方式调用 electron-builder——pnpm 会把 `--` 原样传下去，其后的参数全部失效；`--config.npmRebuild=false` 传进去是字符串 `"false"`，而 app-builder-lib 的判断是 `=== false`（`packager.js:454`）。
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
   - 不通过即停，给出修复命令：`cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar`。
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
- `electron/scripts/lib/package-mac-core.mjs`：纯函数——版本一致性、协议 pin 解析、G1–G3 判定、探针输出解析（取最后一个 JSON 行；空、非 JSON 都算失败）、原生检查结果判定、Node 版本检查、dmg 路径。拆出来是为了能单测判定逻辑的失败分支——这些分支在真实运行里不会天天出现，但判错了就是把坏包放行。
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
- `electron/scripts/package-win.mjs`（其 `--config.npmRebuild=false` 是否生效未验证，另案）。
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
