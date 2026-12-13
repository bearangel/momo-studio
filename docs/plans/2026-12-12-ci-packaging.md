# CI 三平台安装包构建修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 推 `v*` 标签时 CI 自动产出三平台安装包（mac dmg / win exe / linux AppImage+deb）并发布 prerelease-aware 的 GitHub Release；三平台 job 全部走标准化打包脚本。

**Architecture:** 新增 `package-linux.mjs`（对等 `package-win.mjs` 的 G1–G4 门禁，打包走 `package-mac.mjs` 的编程式 `build()` 形态以绕开两个 electron-builder 陷阱），重写 `build.yml` 为「typecheck 前置 → 三平台打包 → release」三层 job 图。质量门禁分工：checks.yml 盖 main/PR 全量，Build 的 typecheck 前置盖 tag/dispatch 路径。

**Tech Stack:** GitHub Actions、electron-builder（编程式接口）、@electron/rebuild（`-o` 形态）、Node 24 / pnpm 9。

**Spec:** `docs/specs/2026-12-12-ci-packaging-design.md`（含附录 A 评审裁定；本计划与其一并阅读）

## Global Constraints

- 全部文档与注释用中文；Conventional Commits（`feat:` / `docs:` / `ci:` / `test:`）。
- 版本号纪律：本分支**不 bump 版本号**（三处 package.json 保持 `2.1.0-alpha.95`）。
- CI 上禁止 `--skip-verify`；禁止裸 `electron-builder` 命令行调用；禁止 `electron-builder -- <参数>` 形态（`--` 陷阱）。
- electron-rebuild 一律 `-f -o better-sqlite3,keytar`（`-w` 在 @electron/rebuild 4.2.0 是「额外加上」不限范围——附录 A Q1）。
- 打包脚本内 `npmRebuild` 必须显式布尔 `false` + 显式本地 `electronDist`。
- 不修改 `package-mac.mjs` / `package-win.mjs`；不改任何生产代码。
- Node 24（setup-node '24'）；pnpm 经 `pnpm/action-setup@v4`（顺序与写法对齐 checks.yml）。
- 设计 §7 委托项：YAML 细节按 checks.yml 现行风格；Linux 门禁复用 `package-mac-core.mjs` 遇平台假设时本地化并记录，不顺手重构 mac 脚本。

## Review Focus

1. **`-w` 回潮**（重建步骤 exit 255、三平台全挂）：build.yml 里只允许出现 `-o better-sqlite3,keytar`——Task 3 的 YAML 审阅步骤逐字核对。
2. **Linux G4 spawn 缺 GUI 共享库**（`linux-unpacked/momo-studio` 起不来）：预期是往 apt 清单补库（24.04 命名）后过，而不是改门禁口径——Task 4 的 linux job 调试循环承载。
3. **npmRebuild 意外回开 / canvas 重建**（mac job 死在打包段）：Task 4 的 mac job 走到「上传 artifact」即证明编程式 `build()` 生效。
4. **tag 与 package.json 版本脱节的脏 Release**：Task 3 的断言步骤逐字落地 + Task 5 正路径实测；负路径（不匹配 tag）接受不实测——断言是四行 shell，逻辑自证。
5. **alpha tag 误发正式 Release**：Task 5 用 MCP `get_release_by_tag` 断言 `prerelease == true`。

---

### Task 0: 准备分支

**Files:** 无新文件

- [ ] **Step 1: 从 origin/main 建分支**——在临时 worktree 里 `git worktree add <tmpdir>/ci-packaging -b feat/ci-packaging origin/main`（不动负责人当前检出的 `fix/session-render-perf` 工作区）；后续 Task 1–3 的提交都在该 worktree 进行，执行结束时把 worktree 路径记入执行台账。

### Task 1: `electron/scripts/package-linux.mjs` + pnpm 入口

**Files:**
- Create: `electron/scripts/package-linux.mjs`
- Modify: `electron/package.json`（`scripts` 加 `"package:linux": "node scripts/package-linux.mjs"`）

**Interfaces:**
- Consumes: `electron/scripts/lib/package-mac-core.mjs` 导出的 `judgeGates` / `parseProtocolPin` / `readProtocolVersion` / `resolveVersion` / `artifactPaths` / `parseProbeOutput`（以该模块实际导出为准，实现前先读源码确认签名）；参照 `package-mac.mjs` 的整体流程与 `package-win.mjs` 的门禁清单。
- Produces: 命令 `pnpm --filter ./electron package:linux`——Task 3 的 linux job 调用；成功时产物在 `electron/dist-installers/`（`*.AppImage`、`*.deb`，中间产物 `linux-unpacked/`）。

- [ ] **Step 1: 通读参照物**——读 `package-mac.mjs`（全文，掌握流程编排、编程式 `build()` 调用、G1–G5 的探测机制、摘要格式）与 `package-win.mjs`（门禁 G1–G4 清单口径），并列出 `lib/package-mac-core.mjs` 的全部导出签名。Linux 脚本 = mac 的流程骨架 + win 的门禁清单 + Linux 平台位。

- [ ] **Step 2: 写 `package-linux.mjs`**。头注释对齐两个兄弟脚本的风格（背景 / 用法 / 门禁清单 / 已知限制），关键平台位钉死：
  - 步骤序：三处版本一致 → 协议 pin 形态（`#vX.Y.Z`）→ 构建（`spawnSync('npx', ['pnpm@9.0.0', '-r', 'build'], { NODE_OPTIONS: '--max-old-space-size=4096' })`，Linux 直接调 npx，无 cmd.exe 中转）→ `dist/` 与 `renderer/dist` 存在性 → 编程式 `build()` 打包（`npmRebuild: false`、显式 `electronDist`，配置对象复用 `electron/package.json` 的 `build` 段并覆盖 linux target）→ G1–G4 → 摘要（产物路径 + 大小 + SHA256 + 版本 + 提交，git 信息只警告不中止）。
  - G4 探测：spawn `electron/dist-installers/linux-unpacked/momo-studio`，`ELECTRON_RUN_AS_NODE=1` 加载 runtime-entry 探针打印 `LOADED_OK`，`parseProbeOutput` 判定（与 mac G4 同机制、win G4 同口径）；`linux-unpacked` 不存在时报人话错误（R3），不抛堆栈。
  - 门禁复用边界：`package-mac-core.mjs` 里含 mac 专属假设（如 `.app` 路径）的函数不硬套——本地化实现并在脚本头注释记一行「与 mac 的差异」。
  - 头注释「已知限制」段写明：G5（包内原生模块真实加载）暂缺，对等 win 口径；原生模块 ABI 由 CI job 的 electron-rebuild 步骤保证（依赖步骤次序）。

- [ ] **Step 3: 语法与规范检查**

Run: `cd electron && node --check scripts/package-linux.mjs && npx eslint scripts/package-linux.mjs`
Expected: 双双零输出（exit 0）

- [ ] **Step 4: 前置检查路径本地冒烟**（不跑完整打包——Linux target 的真实验证在 CI，设计 §5.3）

Run: `cd electron && node scripts/package-linux.mjs --no-build`
Expected: 在 mac 上走到打包段之前的前置检查全部通过（版本一致 / pin 形态 / dist 存在性日志可见）；若本机直接尝试 Linux 打包失败，属预期（AppImage/deb 的宿主兼容性不在本机验证范围），只要前置检查日志正确即可。若想避免本机拉起 electron-builder，此步可只验证到前置检查日志为止（Ctrl-C 不算失败，前置日志为证）。

- [ ] **Step 5: Commit**

```bash
git add electron/scripts/package-linux.mjs electron/package.json
git commit -m "feat: package-linux 标准化打包脚本（G1–G4 门禁，对等 package-win）"
```

### Task 2: AGENTS.md 的 `-w` 旧写法修正（docs-only）

**Files:**
- Modify: `AGENTS.md`（「关键命令」代码块与「常见陷阱」表中的 `electron-rebuild -f -w better-sqlite3 -w keytar` 行）

**Interfaces:** 无代码接口；产物是文档行。

- [ ] **Step 1: 定位并修正**

Run: `grep -n '\-f \-w' AGENTS.md`
把命中行改为 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar` 形态（保持所在句子其余文字不动）。若「常见陷阱」表内的引用行是间接描述（无 `-w` 字样）则只改命令行本体。

- [ ] **Step 2: Commit**

```bash
git add AGENTS.md
git commit -m "docs: 修正 AGENTS.md 的 electron-rebuild 旧写法（-w → -o，附录 A Q1）"
```

### Task 3: 重写 `.github/workflows/build.yml`

**Files:**
- Modify: `.github/workflows/build.yml`（整文件重写）

**Interfaces:**
- Consumes: Task 1 的 `pnpm --filter ./electron package:linux`；既有 `package:mac` / `package:win`；checks.yml 的 action 版本与顺序惯例（实现前读一遍 checks.yml 全文）。
- Produces: workflow 触发（`push tags v*` + `workflow_dispatch`）；job 图 `typecheck → {build-mac, build-windows, build-linux} → release`。

- [ ] **Step 1: 读 checks.yml 全文**，摘录其 action 版本号、action 排列顺序、run 步骤风格，作为对齐基准。

- [ ] **Step 2: 按 spec §5.2 写新 build.yml**。逐字钉死项：
  - 触发：`on: push: tags: ['v*']` + `workflow_dispatch`（无 inputs）；顶层 `permissions: contents: write`。
  - job 图：三平台 job 均 `needs: typecheck`；`release` job `needs: [build-mac, build-windows, build-linux]` + `if: startsWith(github.ref, 'refs/tags/v')`。
  - 公共骨架（三平台一致）：`actions/checkout@v4` → `pnpm/action-setup@v4` → `actions/setup-node@v4`（node-version '24'，cache pnpm 按 checks.yml 现行写法）→ `pnpm install` → `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar` → `pnpm --filter ./electron package:<mac|win|linux>` → `actions/upload-artifact@v4`。
  - linux job 在 pnpm install 前加 `apt-get install -y libsecret-1-dev pkg-config`（24.04 镜像）。
  - 产物路径：mac `electron/dist-installers/*.dmg`；win `electron/dist-installers/*.exe`；linux `electron/dist-installers/*.AppImage` + `electron/dist-installers/*.deb`。artifact 名沿用 `mac-artifacts` / `windows-artifacts` / `linux-artifacts`，retention-days 30。
  - release job 首步断言（逐字）：

  ```yaml
  - name: 版本一致性断言（tag == package.json）
    run: |
      TAG_VERSION="${GITHUB_REF_NAME#v}"
      PKG_VERSION="$(node -p "require('./electron/package.json').version")"
      if [ "$TAG_VERSION" != "$PKG_VERSION" ]; then
        echo "::error::tag $GITHUB_REF_NAME 与 package.json 版本 $PKG_VERSION 不一致——先按 docs/dev/release.md bump 再打 tag"
        exit 1
      fi
  ```

  - release 其余步骤：三份 `actions/download-artifact@v4` 到 `artifacts/{mac,windows,linux}` → `softprops/action-gh-release@v2`，`generate_release_notes: true`、`prerelease: ${{ contains(github.ref_name, '-') }}`、files 列三目录。
  - 全文件禁止出现：`--mac` / `--linux` / `--win` 命令行形态、`--publish`、`-w `（rebuild 参数）。

- [ ] **Step 3: YAML 解析 + 陷阱逐字核对**

Run: `node -e "const y=require('yaml'); y.parse(require('fs').readFileSync('.github/workflows/build.yml','utf8')); console.log('yaml ok')"`
Expected: `yaml ok`（若根 node_modules 无 `yaml` 包，改用 `npx --yes yaml-lint .github/workflows/build.yml`，或以 Step 4 的 CI 解析为准并在此注明）

Run: `grep -nE '(--mac|--linux|--win|--publish|-w )' .github/workflows/build.yml`
Expected: 零命中（exit 1）

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/build.yml
git commit -m "ci: 重写 build.yml——三平台走标准化打包脚本（typecheck 前置 + release 断言/prerelease）"
```

### Task 4: 分支 dispatch 实调三平台（真 CI 调试回路）

**Files:** 无新文件（预期在 Task 1/3 产物上做环境性修复；每轮修复单独 commit）

**Interfaces:**
- Consumes: Task 1–3 的分支产物；GitHub MCP 工具（`actions_run_trigger` 触发 dispatch、`actions_list` / `get_job_logs` 观察）。
- Produces: 三平台 job 在分支上全绿的 run；若修了脚本/YAML，修复 commit 落在同一分支。

- [ ] **Step 1: 推分支 `feat/ci-packaging`**（基于 origin/main；本计划的 Task 1–3 提交都在其上）并用 MCP `actions_run_trigger` 在该分支 dispatch Build workflow。

- [ ] **Step 2: 等 run 完成后逐 job 看结论**（MCP `actions_list` + `get_job_logs`，`failed_only` 拉 Tail；等待不打断会话——可用 automation 定时检查或让负责人到点说一声）。

- [ ] **Step 3: 失败修复循环**（预期迭代点按 Review Focus 2/3：linux G4 的 GUI 库 apt 清单、mac/win 的 CI 环境差异）。每轮：拉失败 job 日志 Tail → 定位 → 最小修复 → 单独 commit（`fix(ci): …` / `fix: package-linux …`）→ 重新 dispatch → 直到三平台 job 全绿。

- [ ] **Step 4: 全绿确认**——记录 run id、三平台 job 结论、产物 artifact 清单（四个文件：dmg / exe / AppImage / deb）。

### Task 5: 合 main + alpha tag 实测 Release 路径

**Files:** 无新文件

**Interfaces:**
- Consumes: Task 4 全绿的分支。
- Produces: main 上的合并提交；GitHub Release `v2.1.0-alpha.95`（prerelease，含四平台产物）。

- [ ] **Step 1: 合 main**——快进或 merge commit（`merge: CI 三平台安装包构建修复（feat/ci-packaging）`，按仓库 git log 惯例）；不 bump 版本号。合后确认 checks.yml 在 main 触发且绿。

- [ ] **Step 2: 打 tag `v2.1.0-alpha.95`**（与三处 package.json 一致——release 断言的正路径）并推送。

- [ ] **Step 3: 观察 tag 触发的完整管线**（typecheck → 三平台 → release），确认 release job 的断言步骤通过。

- [ ] **Step 4: Release 断言**——MCP `get_release_by_tag`：

Expected: `tag_name === 'v2.1.0-alpha.95'`、`prerelease === true`、`draft === false`、assets 含 4 个安装包文件。

- [ ] **Step 5: 收尾文档**——AGENTS.md「架构关键点」补一条本设计的要点行 + 关键文档区登记本 spec/plan（对齐仓库惯例）；CHANGELOG.md 研发账本补 v2.x 条目（不动版本号）。

---

## 执行期修订

（以下为执行期裁定与修订，均以台账 `.superpowers/sdd/2026-12-12-ci-packaging/progress.md` 为准）

1. **Task 3 提交前缀 `ci:` → `fix:`**——AGENTS.md 白名单六种不含 `ci:`（preflight 裁定）。
2. **版本断言挪位（评审 Minor → 裁定采纳，commit bbdc4c60）**——断言从 release job 首步挪入 typecheck 前置 job（step 级 `if: startsWith(github.ref, 'refs/tags/v')` 门控），release job 去掉 checkout；脏 tag 的拦截点提前到三平台构建之前。设计 §5.2 / 附录 A（Q5）同步修订。
3. **install 显式 `--frozen-lockfile`（评审 Minor → 裁定采纳，commit bbdc4c60）**——四处 `pnpm install` 加 flag，对齐 checks.yml 字面；不依赖 pnpm 跨版本 CI 默认（pnpm 12 已移除该默认）。
4. **rebuild 步骤形态修正（Build #31 windows job 实证，commit 662e3970）**——`cd electron && npx electron-rebuild …` 在 Windows pwsh 下解析不了 pnpm bin（Cannot find module '@electron/rebuild/lib/cli.js'）；三平台统一为 checks.yml 逐字形态 `working-directory: electron` + `pnpm exec electron-rebuild -f -o better-sqlite3,keytar`。
5. **package-linux 补 Electron 按需下载自愈（Build #31 linux job 实证，commit ca8d9c88）**——pnpm install 三平台都不执行 electron 的 postinstall（renderer noop 有日志、electron 无），electronDist 缺失即死；对齐 package-mac 的 `requireFromElectron('electron')` 自愈（electron index.js 内置 install.js 补跑）。这是 Task 1 brief 的缺陷：步骤序列漏了 mac 的「确保 Electron 二进制」块。
6. **Task 5 执行记录**——main 快进合并（`331f3e08..662e3970`，origin/main 未前进、无冲突）；Checks #14 在 main 全绿后打 tag `v2.1.0-alpha.95` 实测 Release 路径（终审裁定：tag 必须钉在 662e3970 谱系上，不得从本机未推送的 main 分叉头打）；终审 7 条挂账 6 条 parked-ok、1 条已被 662e3970 解决。
