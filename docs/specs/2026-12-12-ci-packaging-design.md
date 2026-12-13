# CI 三平台安装包构建修复设计（build.yml 重写 + package-linux.mjs）

- 日期：2026-12-12
- 状态：评审完成（独立评审 4 问已裁定，见附录 A），待负责人批准
- 上游事实：AGENTS.md「常见陷阱」两条 electron-builder 陷阱实录（2026-12-09）；`docs/dev/release.md` 版本号纪律；`electron/scripts/package-mac.mjs` / `package-win.mjs` 标准化脚本（2026-12-09 / 12-10）

## 1. 意图与背景

`Build` workflow（`.github/workflows/build.yml`）自 2026 年 7 月创建以来 **30 次运行全部失败，Release 列表为空**——CI 从未产出过安装包。安装包的事实标准已切到本地标准化脚本（`package-mac.mjs` / `package-win.mjs`，带产物门禁）。本设计把 CI 修复到「推 `v*` 标签自动出三平台安装包并发布 Release」，同时把三平台全部收敛到标准化脚本路径上。

失败根因（历史日志已过保留期，按仓库实录与失败形态判定）：

1. `electron-builder -- --mac` 传参陷阱：pnpm 把 `--` 原样透传，yargs 把其后参数全当位置参数——平台/发布参数全部不生效，靠「默认打当前平台」碰巧打对（AGENTS.md 2026-12-09 实录，build.yml 三个 job 同写法）；
2. electron-builder 默认 `npmRebuild` 扫整个 pnpm workspace：`canvas`（pdfjs-dist 可选依赖）在 runner 上必然重建失败（缺 pkg-config/GTK），mac job 跑 26 分钟死在打包段的形态与之吻合；
3. 流程停在 v1 时代：2026-11-13 ABI 统一后，原生模块只有 Electron ABI 一份，手工 `electron-rebuild` + 命令行 electron-builder 的老流程已被两个标准化脚本取代（脚本内置版本一致性检查、协议 pin 检查、产物门禁）。

## 2. 目标

- G-1：推 `v*` 标签 → CI 自动产出三平台安装包（mac `.dmg` / Windows `.exe` NSIS / Linux `.AppImage` + `.deb`）并发布 GitHub Release（含 prerelease 识别）。
- G-2：三个平台 job 全部走标准化脚本（门禁随脚本自带），CI 上零裸 `electron-builder` 命令行调用。
- G-3：新增 `electron/scripts/package-linux.mjs`，与 `package-win.mjs` 对等（构建 + 打包 + G1–G4 门禁），补齐 Linux 没有标准化脚本这一缺口。
- G-4：`workflow_dispatch` 手动触发可用（任意分支出测试包，只传 artifact、不发 Release）。

## 3. 非目标 / 反目标

- 非目标：签名与公证（mac 不签名不公证，维持现状）；自动更新源（`publish: null` 维持）；mac `zip` target（electron-builder 配置只有 `dmg`，本次不对齐新增 target，仅修上传路径）；校验和文件随 Release 发布（脚本摘要含 SHA256，汇总文件列为后续项）。
- 非目标：改动 `package-win.mjs` / `package-mac.mjs` 本身（CI 调试若暴露脚本 bug，属实施期发现，按脚本所属平台的最小修复处理并在计划里记录）。
- 反目标：任何生产代码 / 产品行为变化；动版本号（脚本强制三处 package.json 一致，CI 不注入版本号——沿用仓库版本号纪律，release 判定只看 tag）；把门禁做成可跳过的摆设（`--skip-verify` 仅排障用，CI 不使用）。

## 4. 方案对比（负责人已选 C）

- **A. 只修 mac+win，砍 Linux**：两个脚本现成、本机验证过，风险最低；但 Linux 用户失去唯一潜在的官方出包路径，且 Linux 的 electron-builder 配置（AppImage/deb）已存在，砍掉可惜。
- **B. mac+win 走脚本，Linux 只修到能出包**：折中；Linux 门禁缺位，与「CI 出的包 = 本地标准化产物」的口径不一致，后补门禁是第二次立项。
- **C.（选定）三平台全修**：新写 `package-linux.mjs` 对等 win（G1–G4），三平台 CI 全走脚本。工作量最大（多一个脚本），但一步到位、三平台防回归口径一致。

## 5. 设计

### 5.1 新脚本 `electron/scripts/package-linux.mjs`

- 用法与形态对等 `package-win.mjs`：`node scripts/package-linux.mjs`（构建+打包+门禁）/ `--no-build` / `--skip-verify`；`electron/package.json` 加 `"package:linux": "node scripts/package-linux.mjs"`。
- 打包走**编程式 `build()` 接口**（取 `package-mac.mjs` 的形态，而非 win 的命令行形态）：`npmRebuild` 显式布尔 `false`、显式指定本地 `electronDist`——两个 electron-builder 陷阱在源头不存在。
- 构建：`npx pnpm@9.0.0 -r build`（renderer tsc+vite / electron tsc），`NODE_OPTIONS=4096`（Linux 上直接 `spawnSync('npx', …)`，无 win 的 cmd.exe 中转）。
- 前置检查对齐 win：三处 package.json 版本一致 → 协议 pin 形态（`#vX.Y.Z`）→ `dist/` 与 `renderer/dist` 存在性。
- 门禁 G1–G4（复用 `scripts/lib/package-mac-core.mjs` 的平台无关判定：`judgeGates` / `parseProtocolPin` / `readProtocolVersion` / `resolveVersion` / `artifactPaths`；平台相关 I/O 在脚本内实现）：
  - G1 asar 内 momo-hub-protocol 版本 == electron/package.json 的 pin；
  - G2 asar 内协议 `PROTOCOL_VERSION` == 仓库实装副本；
  - G3 runtime 子进程 eager 依赖图零 electron 运行期依赖（图规模下限沿用现有口径）；
  - G4 打包产物以 `ELECTRON_RUN_AS_NODE` 加载 `runtime-entry.js` 成功（`LOADED_OK`）——Linux 用 `electron/dist-installers/linux-unpacked/momo-studio`（electron-builder 的中间产物，AppImage/deb 均由它派生），二进制路径与 win 的 exe / mac 的 app bundle 同位。
- 摘要：产物路径 + 大小 + SHA256 + 版本 + 提交。
- 已知限制（写进脚本头注释）：G5（包内原生模块真实加载）暂缺——对等 win 口径；`linux-unpacked` 里的原生模块已由 CI job 的 electron-rebuild 步骤保证是 Electron ABI，脚本内不做二次预检（与 win 一致，依赖 job 步骤次序）。

### 5.2 `build.yml` 重写

触发与权限：`push: tags: ['v*']` + `workflow_dispatch`（删除无效的 version input——版本恒读 package.json）；`permissions: contents: write` 保留（Release 用）。

**job 图**（附录 A 裁定后定稿）：

```
typecheck（轻量前置，ubuntu，tag push 时先跑版本断言 + pnpm typecheck，~1–2 分钟）
   └─ needs → build-mac / build-windows / build-linux（三平台并行）
                └─ needs → release（仅 tag 触发时执行）
```

- **typecheck 前置 job**（附录 A Q4 裁定）：tag push 与 dispatch 的提交不经 checks.yml（它只盖 push main 与 PR），加一道 `pnpm typecheck` 挡住非 main 提交直通打包与 Release 的零检查窗口；tag push 时先跑版本断言（附录 A Q5：断言从 release 挪入本 job、checkout 之后，`if: startsWith(github.ref, 'refs/tags/v')` 门控——dispatch 跳过、脏 tag 在 ~2 分钟即 fail，三平台不启动）。三平台 job 均 `needs: typecheck`。
- 三个平台 job 的公共骨架（对齐仓库现行纪律）：

```
checkout → pnpm/action-setup → setup-node 24   # action 顺序对齐 checks.yml（其头注释有说明）
→ pnpm install --frozen-lockfile
→ electron-rebuild -f -o better-sqlite3,keytar  # ABI 统一后仍需；-o 才是 onlyModules（见附录 A Q1）
→ pnpm --filter ./electron package:<mac|win|linux>   # 脚本自带构建+打包+门禁
→ upload-artifact（产物路径见下）
```

- **mac**（macos-latest，arm64）：`pnpm --filter ./electron package:mac`——脚本自带架构检查（非 arm64 即停）、原生预检、G1–G5；上传 `electron/dist-installers/*.dmg`（`*.zip` 路径删除）。
- **windows**（windows-latest）：`pnpm --filter ./electron package:win`——G1–G4；上传 `*.exe`。
- **linux**（**ubuntu-24.04**，附录 A Q3 裁定：22.04 在退役路径上不新钉；24.04 的 apt 包名差异〔如 `libasound2t64`〕归入 R1 实跑循环）：`apt-get install libsecret-1-dev pkg-config`（keytar 源码编译依赖；老 workflow 缺 pkg-config 是 linux job 早期失败的可疑点）；`pnpm --filter ./electron package:linux`；上传 `*.AppImage` + `*.deb`。G4 的 `ELECTRON_RUN_AS_NODE` 加载在 runner 上仍需解析 Electron 二进制的 GUI 共享库——缺哪些库按 R1 预期的一轮实跑修复补齐 apt 清单。
- 平台 job 不再各自跑 `typecheck` / `test`：**由 `checks.yml`（push/PR 全量门禁）与新 typecheck 前置 job 承担**，Build 只做打包——三平台重复跑 9 分钟全量测试是老 workflow 的浪费，且质量门禁已有专属 workflow。
- `release` job：`needs` 三平台，`if: startsWith(github.ref, 'refs/tags/v')`；
  - 版本一致性断言已在 typecheck 前置 job 完成（附录 A Q5），本 job 只做 download + 发布，无需 checkout；
  - download 三份 artifact → `softprops/action-gh-release@v2`，**`prerelease: true` 当 tag 含 `-`**（`v2.1.0-alpha.N` 按版本号纪律不得发正式 Release；正式版终号 tag 不含 `-`，自动为 false）。

### 5.3 验证策略（真 CI 调试回路）

1. 分支 `feat/ci-packaging` 推 origin（build.yml 触发不含 push，用 **workflow_dispatch 在分支上跑**）；
2. 三个平台 job 逐个调绿（linux 脚本首次实跑，预期至少一轮修复；mac/win 脚本是本地验证过的形态，风险在 CI 环境差异）；
3. 合 main 后打 `v2.1.0-alpha.95` tag（或当期 alpha 号）实测 release job 的 prerelease 路径；
4. 全量门禁照旧由 checks.yml 把关，本设计不引入新的本地测试（workflow YAML 与打包脚本无单测框架；脚本正确性由 CI 实跑 + 门禁本身承载）。

## 6. 风险与已知限制

- R1：CI runner 环境与本机差异可能暴露脚本假设（如 mac 脚本的 pnpm 启动布局、win 脚本的 cmd.exe 形态）——实施期以 dispatch 实跑为准逐个修。
- R2：`electron-rebuild` 在三平台 CI 都要源码编译 better-sqlite3（keytar 另需 libsecret/pkg-config）——runner 自带工具链，历史上 checks.yml 同环境可过，风险低。
- R3：Linux G4 依赖 `linux-unpacked` 中间产物存在——electron-builder 稳定行为，但若某版本不产出该目录，脚本要给出明确报错而不是路径不存在堆栈。
- R4：`--skip-verify` 在 CI 恒不使用；若未来有人加，属流程回退。
- R5：prerelease 判定用「tag 含 `-`」的语义化版本惯例——若将来打非 semver 的 tag（如 `v3`），会被误判为正式版；接受此限制（版本纪律下不会发生）。

## 7. 留给实现者

- YAML 步骤细节（缓存策略、fail-fast、artifact naming）按仓库现行 checks.yml 风格对齐；
- `package-linux.mjs` 内部函数拆分与日志前缀（`[package-linux]`）；
- 门禁判定复用边界：若 `package-mac-core.mjs` 的某函数含 mac 专属假设（如路径分隔符），在 Linux 脚本内本地化并在计划里记录，不顺手重构 mac 脚本；
- 实施时顺手把 AGENTS.md「关键命令」区的 `electron-rebuild -f -w better-sqlite3 -w keytar` 修正为 `-o` 形态（附录 A Q1 的文档遗留，docs-only，一次提交带上的小改）。

## 附录 A：独立评审裁定（2026-12-12）

独立评审（builder check）提出 4 问，裁定如下：

- **Q1 `electron-rebuild -w` vs `-o`**：评审实证 checks.yml 头注释与 package-mac.mjs 修复命令注释——@electron/rebuild 4.2.0 里 `-w` 是 extraModules「额外加上」不限范围（会扫到 canvas，托管 runner 编不过、整步 exit 255），`-o` 才是 onlyModules。设计原稿的 `-w` 是照抄 AGENTS.md「关键命令」区旧写法的笔误，**裁定按 `-o` 落**；AGENTS.md 该行的修正列入 §7（docs-only）。action 顺序（pnpm/action-setup 在 setup-node 之前）按 checks.yml 对齐，属 §7 委托事项，不另行问。
- **Q2 Release 一致性守卫**：**加 fail-fast 断言**（负责人裁定）——tag 去 `v` 前缀 == 三处 package.json 一致版本，不一致 fail、不发 Release。见 §5.2（Q5 裁定后断言挪入 typecheck 前置 job）。
- **Q3 Linux runner 版本**：设计者裁定钉 **ubuntu-24.04**（22.04 在 GitHub runner 退役路径上，不为刚修好的 workflow 埋到期雷；apt 包名差异归 R1）。评审附带备注（G4 在 runner 上 spawn 需 GUI 共享库，缺库清单未知）并入 §5.2 linux 条目，按 R1 实跑修复。
- **Q4 tag 路径零检查窗口**：**加轻量 typecheck 前置 job**（负责人裁定），三平台 `needs` 它。见 §5.2 job 图。
- **Q5 断言挪位**（评审 Minor 采纳，controller ruling，2026-12-13）：评审 Minor「断言位于三平台构建之后，fail-fast 不彻底」采纳——版本一致性断言（Q2 的那道）从 release job 挪入 typecheck 前置 job（checkout 之后、`if: startsWith(github.ref, 'refs/tags/v')` 门控——dispatch 跳过），脏 tag 在 typecheck job（~2 分钟）即 fail、三平台 `needs: typecheck` 不启动，fail-fast 提前 40–90 runner 分钟；release job 随之删除 checkout 步骤，只剩 download ×3 + gh-release（均无 checkout 依赖）。
