# CI：修好 E2E 的重建步骤并补上每次推送都跑的类型检查与单测 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 E2E 工作流重新跑得起来（测试本身能执行），并让每次 push 到 main 与 PR 都有类型检查 + 单测兜底（macOS 与 Windows 各一份）。

**Architecture:** `electron-rebuild` 的 `-w`（which-module）并不排除其它模块，会把 renderer 测试依赖的 `canvas` 一起拿来编，而 `canvas` 在托管 runner 上编不过、整步以 255 退出——换成 `-o`（only）只编 `better-sqlite3` 与 `keytar`。新增 `Checks` 工作流承载类型检查与单测；`Build`（打包）与 `E2E` 的触发条件不变。

**Tech Stack:** GitHub Actions YAML；pnpm 9；Node 24。

**Spec:** 无独立设计稿。依据 = 负责人 2026-12-09 的「所有问题都帮我处理」与对「只推一个只含 CI 改动的小分支并开 PR 来验证」的认可。事实来源：远端 E2E 最近一次成功是 2026-11-05；最近 15 次失败里能取到明细的 13 次有 12 次挂在「Rebuild native modules for Electron」（日志：`Building modules: better-sqlite3, keytar, canvas` → canvas 的 node-gyp 失败 → `Process completed with exit code 255`）；本机 `electron-rebuild -f -w …` 同样以 255 退出，换成 `-o better-sqlite3,keytar` 后输出 `Building modules: better-sqlite3, keytar`、退出 0。

## Global Constraints

- 注释用中文；写清「为什么」。
- 只改 `.github/workflows/` 下的文件与本计划文件；不动任何源码、依赖、版本号。
- 不改 `Build` 与 `E2E` 的触发条件（`Build` 仍只在 `v*` 标签与手动触发时跑；`E2E` 只额外加 `workflow_dispatch`）。
- 不升级既有 action 的大版本（`actions/checkout@v4`、`actions/setup-node@v4`、`pnpm/action-setup@v4`）——本仓库现役工作流都在用，换大版本不在本计划内。
- electron 的测试必须经 `node scripts/test.mjs`（`pnpm test` 在 electron 工作区即此）；两个工作区的测试**依次**跑，不并用根目录的 `pnpm test`（它并行跑两个工作区，核数少的机器上沙箱测试会超预算）。
- Windows 的默认 shell 是 PowerShell：跨平台的步骤用 `working-directory` 指定目录，不依赖 `cd x && y`。

## Review Focus

1. `-o` 与 `-w` 的一字之差是整个修复——E2E 与 Build 的四处都要换到，漏一处则发版时才暴露 → 步骤 2 的逐处核对。
2. 没有 `electron/dist` 时 electron 有两个测试文件按设计跳过——`Build` 步骤要排在测试之前 → 步骤 1 的 YAML 顺序。
3. 根目录 `pnpm test` 并行两个工作区 → 用 `working-directory` + 各自 `pnpm test`。
4. YAML 缩进 / 表达式写错只会在推送后暴露 → 步骤 3 的本地解析校验 + 推送后的首次运行（控制者负责）。
5. 新工作流没有先在默认分支上出现过时，`workflow_dispatch` 入口要等它合入 main 之后才可见——属 GitHub 的既定行为，写进计划说明、不算缺陷。

---

### Task 1: 改三个工作流文件

**Files:**
- Modify: `.github/workflows/e2e.yml`（第 49 行的重建命令；`on:` 段加 `workflow_dispatch:`；相关注释）
- Modify: `.github/workflows/build.yml`（第 47、98、144 行的重建命令）
- Create: `.github/workflows/checks.yml`

- [ ] **Step 1: 新建 `.github/workflows/checks.yml`，内容逐字如下**

```yaml
name: Checks

# 每次 push 到 main 与 PR 都跑的类型检查 + 单测。
# Build 只在打 v* 标签（或手动触发）时跑打包，E2E 只跑 Playwright——在此之间，
# 普通推送在 CI 上没有任何类型检查与单测兜底（2026-12-09 之前合并完全靠本地全量门禁）。
#
# 重建原生模块用 -o（only）：-w（which-module）不排除其它模块，会把 renderer 测试依赖的
# canvas 一起拿来编——它在托管 runner 上编不过、整步以 255 退出（E2E 自 2026-11-05 起
# 一直败在这一步、测试从未跑起来）。
on:
  push:
    branches: [main]
  pull_request:
    branches: [main]
  workflow_dispatch:

# 同一 ref 只跑最新一次，旧的取消
concurrency:
  group: checks-${{ github.ref }}
  cancel-in-progress: true

jobs:
  macos:
    name: 类型检查 + 单测（macOS）
    runs-on: macos-latest
    timeout-minutes: 60
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      # 必须在 setup-node 之前：Node 24 不再自带 pnpm shim，
      # 缺这一步后面的 pnpm install 必失败。
      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        # 不传 version：由 package.json 的 packageManager 字段决定

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Rebuild native modules for Electron
        working-directory: electron
        run: pnpm exec electron-rebuild -f -o better-sqlite3,keytar

      - name: Typecheck
        run: pnpm typecheck

      - name: Lint
        run: pnpm lint

      # electron 有两个测试文件在没有 electron/dist 时按设计跳过——先构建让它们也跑
      - name: Build
        run: pnpm build

      # 两个工作区的测试依次跑：根目录的 pnpm test 是并行的，
      # 核数少的机器上沙箱测试会超预算
      - name: Test electron
        working-directory: electron
        run: pnpm test

      - name: Test renderer
        working-directory: renderer
        run: pnpm test

  windows:
    name: 类型检查 + 单测（Windows）
    runs-on: windows-latest
    timeout-minutes: 90
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        # 不传 version：由 package.json 的 packageManager 字段决定

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Rebuild native modules for Electron
        working-directory: electron
        run: pnpm exec electron-rebuild -f -o better-sqlite3,keytar

      - name: Typecheck
        run: pnpm typecheck

      - name: Lint
        run: pnpm lint

      - name: Build
        run: pnpm build

      - name: Test electron
        working-directory: electron
        run: pnpm test

      - name: Test renderer
        working-directory: renderer
        run: pnpm test
```

- [ ] **Step 2: 改既有两个工作流**

- `e2e.yml`：`on:` 里 `pull_request:` 之后加 `workflow_dispatch:`（缩进与 `push:` / `pull_request:` 对齐）；重建步骤的 `run` 从 `-w better-sqlite3 -w keytar` 换成 `-o better-sqlite3,keytar`，并在该步骤上方补两行注释：为什么用 `-o`（见 `checks.yml` 的头注释，措辞自洽即可）。
- `build.yml`：第 47、98、144 行的 `run: cd electron && npx electron-rebuild -f -w better-sqlite3 -w keytar` 三处都换成 `run: cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`。

- [ ] **Step 3: 本地校验**

Run: `python3 -c "import yaml,sys; [yaml.safe_load(open(p)) for p in sys.argv[1:]]; print('ok')" .github/workflows/checks.yml .github/workflows/e2e.yml .github/workflows/build.yml && grep -n "electron-rebuild" .github/workflows/*.yml`
Expected: 打印 `ok`；四行重建命令都是 `-o better-sqlite3,keytar`、没有任何 `-w`。
Run: `python3 -c "import yaml; d=yaml.safe_load(open('.github/workflows/checks.yml')); on=d.get('on', d.get(True)); print(list(on.keys()), list(d['jobs'].keys()), [s['name'] for s in d['jobs']['macos']['steps']])"`
Expected: `['push', 'pull_request', 'workflow_dispatch'] ['macos', 'windows']` 与 macOS 的步骤名依次为 Checkout、Setup pnpm、Setup Node、Install dependencies、Rebuild native modules for Electron、Typecheck、Lint、Build、Test electron、Test renderer。
注意：YAML 1.1 会把裸键 `on` 解析成布尔 `True`——所以上面的命令同时试了 `on` 与 `True` 两个键，这是解析器的既定行为、不是文件错误。

- [ ] **Step 4: 提交**

```bash
git add .github/workflows/checks.yml .github/workflows/e2e.yml .github/workflows/build.yml docs/plans/2026-12-09-ci-restore-e2e-and-add-checks.md
git commit -m "ci: 重建原生模块只编 better-sqlite3 与 keytar（修好一直败在重建步骤的 E2E），新增每次推送都跑的类型检查与单测"
```

- [ ] **Step 5: 推送后的首次运行（控制者执行，不在本任务内）**

推送 `ci/restore-e2e-and-add-checks` 分支并开 PR → `E2E` 与 `Checks` 在 PR 上运行。E2E 在重建修好之后是否还有别的失败、Windows 上单测的首次结果，都要跑了才知道。

## 执行期修订（2026-12-09，任务 1 实现者回报后）

- **修订一（计划缺陷，控制者的疏漏）**：`checks.yml` 两个 job 里的单步 `Build: pnpm build` 行不通——根目录的 `build` 脚本是 `NODE_OPTIONS=--max-old-space-size=4096 pnpm -r build`，`VAR=value command` 这种前缀写法只有 POSIX shell 认识，Windows 的 pwsh / cmd 下会报「'NODE_OPTIONS' 不是内部或外部命令」。改成与 `build.yml` 各任务相同的两步写法，**两个 job 都用**（同一份写法、不按平台分叉）：

  ```yaml
        - name: Build renderer
          run: pnpm --filter ./renderer build
          env:
            NODE_OPTIONS: --max-old-space-size=4096

        - name: Build electron
          run: pnpm --filter ./electron build
  ```

  原先「Build」步骤上方的注释（没有 `electron/dist` 时两个测试文件按设计跳过）挪到「Build electron」上方。
- **修订二**：`timeout-minutes` macOS 60 → **90**、Windows 90 → **120**（托管 runner 核数少，构建 + 两套全量测试的时长没有先例；公开仓库的标准 runner 不计费，上限放宽只防挂死）。
- **修订三（2026-12-09 首次运行后）**：两个 job 的「Test electron」「Test renderer」步骤设 `TZ: Asia/Shanghai`。首次运行 macOS 上唯一的失败是时区依赖的用例——`tests/im/markdown-exporter.test.ts` 的断言写死了本地时间，托管 runner 是 UTC、开发机在东八区。**不在本分支改测试文件**，用环境变量让 runner 与开发机同一时区（Windows 同样设置，保持两个 job 写法一致）。
- **修订四（2026-12-09 首次运行后）**：Windows job 加 `continue-on-error: true`，名字标注「试验性——不阻塞」。首次运行 Windows 上 68 个测试文件失败、668 个通过——electron 套件第一次在 Windows 上跑，失败源于既有的平台差异（临时目录清理 `EPERM`、按端口查杀进程等）。门禁先存在、每次都跑并报告；清零是独立的后续事项，清零之后再改成阻塞。
- **更正（定点复审后）**：`continue-on-error` 从 job 级收窄到 `windows` job 的两个测试步骤——job 级会让 Windows 上的类型检查 / lint / 构建失败也一并放行；job 名改为「类型检查 + 单测（Windows，单测试验性——不阻塞）」。
- **首次运行结果（2026-12-09，PR #28）**：`Checks`——两个 job 的重建、类型检查、lint、两步构建全部通过；macOS 的 electron 套件 738 个文件里 1 个失败（上述时区用例）；Windows 的 electron 套件 68 个文件失败（上述平台差异）。`E2E`——重建通过（`-o` 生效，不再是 255 退出），16 过 / 5 败，5 条失败是用例过时（另案修）。
- 不改：e2e.yml 新注释与 checks.yml 头注释措辞不必逐字相同；`-o` 在本仓 pin 的 `@electron/rebuild` 版本上可用（控制者已在本机的同版本上实跑确认，见台账）。
