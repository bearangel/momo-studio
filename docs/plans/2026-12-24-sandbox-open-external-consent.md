# 沙箱「打开外部应用」同意机制 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** macOS 沙箱默认不让沙箱内的命令请系统在沙箱外启动应用；用户经设置开关（永久允许）或 agent 申请卡（拒绝 / 本会话允许 / 永久允许）整体放行。

**Architecture:** 沙箱规则层新增三条 `mach-lookup` deny，由策略字段 `allowOpenExternal` 开关；有效态（全局设置 ∪ 会话授权）在主进程单点判定，经既有子进程桥随每条 bash 命令下发；申请走「子进程工具 → 主进程在途表 → 卡片 → 答复回传」的新通道，答复落地为全局键或会话键。申请工具不进工具目录全集，独立登记并恒注入启动白名单。

**Tech Stack:** Electron 主进程（CommonJS、TypeScript strict）、React + zustand 渲染层、SQLite `kv_store`、macOS seatbelt（`sandbox-exec`）、vitest。

**Spec:** `docs/specs/2026-12-24-sandbox-open-external-consent-design.md`（下称「设计稿」；规则编号 OE-R1–R17、不变量 INV-OE1–OE7、验收 A1–A13 均指它）。消费面矩阵：`.omo/feature-matrices/2026-12-24-open-external-consent.md`。

## Global Constraints

以下每条对全部任务生效（出处：设计稿与仓库 `AGENTS.md`）：

- **执行方式**：子代理驱动——每个任务由新的实现者完成、新的评审者过门后才进下一个；控制者是负责人与实现者之间唯一的传递环节。
- **工作区**：隔离 worktree `/Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-open-external-consent`，分支 `feat/sandbox-open-external-consent`。不在主检出改任何东西。
- **命令**：`export PATH=/Users/stbearangel/.nvm/versions/node/v24.14.1/bin:$PATH`；包管理一律 `npx pnpm@9.0.0`；electron 测试一律 `cd electron && node scripts/test.mjs <文件>`（不用裸 vitest / 裸 node）；renderer 测试 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。全量命令后面不加位置参数。
- **语言**：注释、文档、commit message 用中文；标识符英文。Conventional Commits（`feat:` / `fix:` / `test:` / `docs:` / `chore:` / `refactor:`），一个提交只含一种类型。特性提交**不动版本号**。
- **类型**：TypeScript strict，禁止 `any`、`@ts-ignore`、`as any`。
- **测试保真度**（`momo-test-rules`）：mock `process.send` 必须以方法形式调用并校验 `this`；mock 产出的 ID 必须真实唯一；每个解析 / 聚合函数都要有错误路径与空输入用例；跨模块对接面写契约测试（生产者真实产出 → 消费者直接消费）。落地即绿的新锁要做变异证明（至少两种形态变红）并留证。
- **跨边界字段**（`momo-boundary-rules`）：新字段一律可选；两端同一个提交里改；补契约测试锁形状。
- **红线**：任务 / run / 人工请求只经 `lifecycle-runs.ts` 写（本计划不碰它们）；子进程静态依赖图可达的模块不得顶层 `import 'electron'`（需要时经 `loadElectronApis()` 惰性取用）；新增静态导入边不得进入任何既有导入环（基线 4 个环：真静态口径 39 / 8 / 3 / 2 个模块）。
- **不碰真实数据**：测试与探针不得写用户的真实库、真实家目录、真实钥匙串。真内核测试把 `HOME` 指到临时目录（照 `tests/sandbox/seatbelt-behavior.darwin.test.ts` 的先例），没能重定向时逐条跳过。
- **界面**：Task 8、Task 9 属 P1 变更，**开工前预览必须已获负责人确认**（预览 `.omo/previews/2026-12-24-open-external-consent.html`，定值清单 `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/preview-values.md`）；落码按定值清单逐项核对；只用语义 token 与 lucide 图标（16px / stroke 1.75）。
- **测试位置**：electron 测试在 `electron/tests/` 镜像 `src/` 的目录；renderer 测试贴源同目录。
- **lint**：electron 的 lint 脚本不扫 `tests/`，改动与新增的测试文件要手工 `cd electron && npx eslint <文件>`，0 error / 0 warning。
- **工具目录**：申请工具不进 `ALL_BUILTIN_TOOLS`（保持 64 项）；不改迁移、内置 YAML、`tools-catalog` 既有锁。
- **文案逐字**：本计划与设计稿里用引号给出的用户可见文案与工具返回文本，逐字使用。
- **已知非回归**：本 worktree 路径很深，`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受 → 视图抛 exit，message 带子进程的 stderr 摘要` 必红（对路径长度脆弱的断言），不要修它。

## Review Focus

设计稿隐含、但没有哪个任务的测试直接覆盖、最可能伤到使用者的五种情形。每条都钉在拥有那段代码的任务里：

1. **卡片挂着的时候会话已经被删**，用户回来点「本会话允许」——不得给一个不存在的会话留下永不清除的授权键。→ Task 6 步骤 2 用例「落地前复核：会话已不存在 → 不写、回 `session-gone`」。
2. **卡片挂着的时候用户先去设置里点了「始终允许」**，再回来处置这张旧卡（无论点哪个）——agent 应当拿到与真实状态一致的结果，不写第二份状态。→ Task 6 步骤 2 用例「落地前复核：已允许 → 回 `already-*`、不写」。
3. **同一张卡被答复两次**（两个窗口，或界面重试）——先到先得，授权只写一次，后到的拿到 `skipped`。→ Task 6 步骤 2 用例「重复答复：第二次 skipped 且授权键未重复写」；Task 8 步骤 1 用例「回执返回 skipped 时静默出队」。
4. **解析不到命令属于哪个会话**（消息行尚未落库的极早调用）——卡片上「本会话允许」必须禁用，永久允许与拒绝照常可用。→ Task 6 步骤 2 用例「会话解析失败：`canSession=false`」；Task 8 步骤 1 用例「`canSession=false` → 本会话允许禁用」。
5. **答复恰好在超时边界到达**——超时先结算后，迟到的答复不得再写授权。→ Task 6 步骤 2 用例「超时后迟到答复：skipped、零写入」。

---

### Task 1: 探针——定稿拒绝清单、签名清单与旁路矩阵

设计稿 §8.1。这个任务不改产品代码，产出是证据与两份定稿清单。

**Files:**
- Create: `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/task1-probe/report.md`（gitignored）
- Create: `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/task1-probe/*.sb`、`*.log`（探针用的 profile 与原始输出）
- Modify: `docs/specs/2026-12-24-sandbox-open-external-consent-design.md`（附录 A 追加「Task 1 探针结论」）

**Interfaces:**
- Produces（写进报告与设计稿附录 A，后续任务照用）:
  - `OPEN_EXTERNAL_DENY_SERVICES` 定稿——至少含 `com.apple.coreservices.quarantine-resolver`、`com.apple.lsd.mapdb`、`com.apple.lsd.modifydb`；只增不减
  - `OPEN_DENIED_SIGNATURES` 起始清单定稿——「关」的状态下 `open` 各形态输出的可枚举片段
  - 旁路矩阵逐项结论（挡住 / 未挡住）
  - 误伤清单逐项结论（退出码关 / 开是否一致）

- [ ] **Step 1: 搭探针夹具**

在 `task1-probe/` 下写一次性脚本，用仓库代码渲染 profile：`require('electron/dist/main/sandbox/policy.js')` 与 `macos.js` 的 `buildPolicy` / `renderSeatbeltProfile`（worktree 的 `electron/dist` 已构建）。渲染时把 `HOME` 指到 `task1-probe/home`（`buildPolicy` 经 `os.homedir()` 读它），工作空间指 `task1-probe/ws`。「关」的 profile = 仓库 profile + 待测的 deny 行；「开」的 profile = 仓库 profile 原样。

探针应用由脚本生成：`Probe.app/Contents/Info.plist`（`LSUIElement=true`，bundle id 每次运行唯一：`local.momo-probe.open.<随机>`）+ `Contents/MacOS/probe`（shell 脚本，只往 `task1-probe/marker-<标签>` 写一行就退出）。**每个探针应用启动前确认它没有任何界面、不读不写用户数据。**

- [ ] **Step 2: 必要性——三个服务逐个单拒、两两组合**

每种组合下跑 `sandbox-exec -f <profile> /usr/bin/open -g -j <Probe.app>`，等 8 秒看标记文件。结论写进报告：哪一组是挡住 `open` 的最小充分集。**结论只用于补清单，不用于删**（设计稿 §5.2）。

- [ ] **Step 3: 旁路矩阵（设计稿 §8.1 第 2 条）**

「关」的状态下逐项实测，每项都要有「开」的对照证明探针有效：

`open` 的形态（应用名用 `Probe.app` 的路径、bundle id `-b`、文件、`https://example.com`、URL scheme、`--args`、`-n`、`-W`）；本地 `.app` 的脚本可执行与编译可执行两种；`NSWorkspace` 探针程序（ObjC，`launchApplicationAtURL:`）；`osascript -e 'tell application id "<探针 bundle id>" to activate'` 与 `open location`；Python `webbrowser.open`；Node 的 `open` 包（若本机有）；`launchctl list`；`shortcuts`。

会拉起界面的项一律以探针应用为目标，不用真实应用；网址类探针统一加 `-g`（「开」的对照会在后台打开一个 example.com 标签页，写进报告的副作用清单）。**`shortcuts` 只跑 `shortcuts list`，并用一个不存在的名字跑一次 `shortcuts run` 看它能否连上系统服务——绝不执行用户已有的任何快捷指令。**实测完核对：`pgrep -fl 'Probe.app|momo-probe'` 为空、`task1-probe/marker-*` 之外的临时目录已删。

- [ ] **Step 4: 误伤清单（设计稿 §8.1 第 3 条，至少 30 条）**

每条命令在「关」「开」两个 profile 下各跑一次，记录退出码。必须包含：`git --version`、`node -v`、`python3 -V`、`sqlite3 -version`、`curl -s -o /dev/null -w %{http_code} https://example.com`、`mdls`、`xcrun --find clang`、`plutil -lint`、`sips -g pixelWidth`、`textutil`、`xcodebuild -version`、`swift --version`，以及在 `task1-probe/ws` 里的一个最小包上跑 `vite build`、`tsc`、`git init && git commit`。**外加在沙箱内启动 Electron**：`task1-probe/ws/main.js` 只做 `app.whenReady().then(() => app.exit(0))`，两个 profile 下各启动一次、各等 20 秒，确认「关」不会让 Electron 起不来。

- [ ] **Step 5: 报错原文采集**

「关」的状态下 `open` 各形态的退出码与 stderr 原文逐条记进报告，据此定稿 `OPEN_DENIED_SIGNATURES`：每条是系统生成的稳定片段（如 `kLSNoExecutableErr`、`could not be launched because it is corrupt`、`The application cannot be opened for an unexpected reason`），不含路径与 pid。

- [ ] **Step 6: 写报告与设计稿附录**

`report.md` 分四节对应上面四步，每行带命令与结论。设计稿附录 A 追加「Task 1 探针结论」小节：定稿的两个清单、旁路矩阵表、误伤清单表、未挡住的路径（如有）及其去向。

- [ ] **Step 7: 收尾核对并提交**

Run: `pgrep -fl 'Probe.app|momo-probe' | grep -v pgrep; ls /Users/Shared | grep -i momo; ls "$HOME" | grep -i -E 'momo-probe|\.x$'`
Expected: 三条都为空。

```bash
git add docs/specs/2026-12-24-sandbox-open-external-consent-design.md
git commit -m "docs: 打开外部应用——Task 1 探针结论回填设计稿附录 A"
```

---

### Task 2: 策略字段与沙箱规则

**Files:**
- Modify: `electron/src/main/sandbox/types.ts`（`ShellSandboxPolicy`）
- Modify: `electron/src/main/sandbox/policy.ts`（常量与 `buildPolicy`）
- Modify: `electron/src/main/sandbox/macos.ts`（`renderSeatbeltProfile` 与文件头）
- Test: `electron/tests/sandbox/policy.test.ts`、`electron/tests/sandbox/macos.test.ts`、`electron/tests/sandbox/seatbelt-behavior.darwin.test.ts`

**Interfaces:**
- Produces:
  - `sandbox/types.ts`：`ShellSandboxPolicy` 新增 `allowOpenExternal: boolean`
  - `sandbox/policy.ts`：`export const OPEN_EXTERNAL_DENY_SERVICES: readonly string[]`（Task 1 定稿，顺序即渲染顺序）；`buildPolicy(workspaceDir: string, networkEnabled: boolean, extraWriteDirs: string[] = [], writeScope: SandboxWritePolicy = 'confined', allowOpenExternal: boolean = false): ShellSandboxPolicy`

- [ ] **Step 1: 写失败的测试**

`tests/sandbox/policy.test.ts` 新增分组「打开外部应用（2026-12-24 设计 §5.2）」：
- 「`OPEN_EXTERNAL_DENY_SERVICES` 形态锁：恰为设计稿附录 A 定稿的那几个，顺序一致」——逐项 `toEqual` 清单
- 「`buildPolicy` 缺省 `allowOpenExternal=false`；第 5 参为 true 时透传」

`tests/sandbox/macos.test.ts` 新增分组「打开外部应用（2026-12-24 设计 §5.2）」：
- 「未允许：每个拒绝服务恰一条 `(deny mach-lookup (global-name "…"))`，位于 `(deny appleevent-send)` 之后、network 规则之前（两种写域各一）」
- 「允许：profile 里不出现任何拒绝服务名（两种写域各一）」
- 「network 规则仍是最后一条（未允许时）」
- 既有「完整快照（网络关）」更新为含三条 deny；新增「完整快照（打开外部应用已允许）」

`tests/sandbox/seatbelt-behavior.darwin.test.ts` 新增分组「打开外部应用」：
- 「未允许：沙箱内 `open` 探针应用不被拉起（`open` 退出码非 0、标记文件不出现）」
- 「允许：同一探针应用被拉起（标记文件出现）——证明探针有效」

探针应用在 `beforeAll` 里生成于临时 `HOME` 之下（bundle id 每次运行唯一、`LSUIElement=true`、可执行文件是只写一行标记就退出的 shell 脚本）；调用一律 `sandbox-exec -f <profile> /usr/bin/open -g -j <Probe.app>`，等标记最多 10 秒。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/policy.test.ts tests/sandbox/macos.test.ts tests/sandbox/seatbelt-behavior.darwin.test.ts`
Expected: 新用例失败（常量 / 字段不存在、规则不在、探针应用被拉起）。

- [ ] **Step 3: 实现**

`types.ts` 加字段（带注释：含义、默认关、Linux 不消费）。`policy.ts` 加常量与第 5 参。`macos.ts` 在 `(deny appleevent-send)` 之后追加：

```
...(policy.allowOpenExternal ? [] : OPEN_EXTERNAL_DENY_SERVICES.map((s) => `(deny mach-lookup (global-name ${escapeSeatbeltString(s)}))`)),
```

文件头的核心清单加一条「别替沙箱外出面启动——系统的应用启动服务默认拒；用户同意（设置开关或申请卡）后放行」，并在四条顺序约束里补一句：这三条的位置固定在 Apple Events 拒绝之后、network 规则之前。

- [ ] **Step 4: 跑测试确认通过，并做变异证明**

Run: 同 Step 2。
Expected: 全部通过。

变异证明（`momo-test-rules`）：把 `allowOpenExternal ? [] : …` 临时改成恒 `[]` → 「未允许」三条用例与真内核「未允许」用例必须变红；把渲染位置临时挪到 network 规则之后 → 「network 规则仍是最后一条」必须变红。每次变异后 `git checkout -- <生产文件>` 并核对 `git status --porcelain` 无残留，输出写进实现报告。

- [ ] **Step 5: 跑受影响的既有测试并提交**

Run: `cd electron && node scripts/test.mjs tests/sandbox`
Expected: 除「已知非回归」那条外全部通过。

```bash
git add electron/src/main/sandbox/types.ts electron/src/main/sandbox/policy.ts electron/src/main/sandbox/macos.ts electron/tests/sandbox/policy.test.ts electron/tests/sandbox/macos.test.ts electron/tests/sandbox/seatbelt-behavior.darwin.test.ts
git commit -m "feat: 沙箱规则支持「打开外部应用」开关——未允许时拒掉应用启动相关的系统服务"
```

---

### Task 3: 会话授权的存储与清理

**Files:**
- Create: `electron/src/main/sandbox/open-grant.ts`
- Modify: `electron/src/main/sandbox/write-grant.ts`（`clearSessionGrants`）
- Test: `electron/tests/sandbox/open-grant.test.ts`（新）、`electron/tests/hub/delegation-ports.test.ts`（第 440 行附近既有的清理断言旁）、`electron/tests/storage/workspace-teardown.test.ts`（第 754 行附近既有的清理断言旁）、`electron/tests/storage/sessions-repo.test.ts`（`deleteSession` 用例）

**Interfaces:**
- Produces（后续任务照用）:
  - `isSessionOpenGranted(sessionId: string | null): boolean`
  - `grantSessionOpen(sessionId: string): void`
  - `clearSessionOpenGrant(sessionId: string): void`
  - `listSessionOpenGrants(): Array<{ sessionId: string; grantedAt: string | null }>`（按 `grantedAt` 降序）
- 键：`kv_store` 的 `sandbox_open_grant_session_<聊天会话 id>`，值 `'1'`，`updated_at` 记授权时间

- [ ] **Step 1: 写失败的测试**

`tests/sandbox/open-grant.test.ts`：
- 「未授权：`isSessionOpenGranted` 为 false；`null` 也为 false（空输入专项）」
- 「授权后为 true；`listSessionOpenGrants` 返回该会话与授权时间；重复授权不产生第二条」
- 「清除后为 false、列表为空」
- 「多个会话按授权时间降序」

清理三处（清理挂在 `clearSessionGrants` 里，三处调用点各留一条回归锁）：
- `tests/hub/delegation-ports.test.ts`：「只读档 `applyRunPolicyProduct(sid, 'readonly')` 同时清掉该会话的打开授权」
- 工作空间拆除的满载夹具用例：「拆除后该空间各会话的打开授权键全部消失」
- 会话删除：「`deleteSession(id)` 后打开授权键消失」

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/open-grant.test.ts tests/hub/delegation-ports.test.ts`
Expected: 模块不存在 / 清理未发生。

- [ ] **Step 3: 实现**

`open-grant.ts` 形态照 `write-grant.ts`（只依赖 `storage/db`）。`write-grant.ts` 的 `clearSessionGrants` 在既有 `DELETE` 之后加一行 `clearSessionOpenGrant(sessionId)`，注释写明三处调用点因此全部覆盖。`open-grant.ts` 不得反向 import `write-grant.ts`。

- [ ] **Step 4: 跑测试确认通过并提交**

Run: `cd electron && node scripts/test.mjs tests/sandbox tests/hub tests/storage`
Expected: 除「已知非回归」外全部通过。

```bash
git add electron/src/main/sandbox/open-grant.ts electron/src/main/sandbox/write-grant.ts electron/tests/sandbox/open-grant.test.ts <其余改动的测试文件>
git commit -m "feat: 打开外部应用的会话级授权——kv 存储与随会话清理"
```

---

### Task 4: 全局设置键、有效态、桥与 spawn 决策

**Files:**
- Modify: `electron/src/main/sandbox/types.ts`（`SandboxOpenExternalPolicy`）
- Modify: `electron/src/main/sandbox/settings.ts`、`electron/src/main/settings/crud.ts`
- Modify: `electron/src/main/sandbox/network-trust.ts`、`electron/src/main/agent/tools/net-trust-bridge.ts`、`electron/src/main/agent/tools/shell-background.ts`
- Modify: `electron/src/main/sandbox/index.ts`
- Modify: `renderer/src/ipc/types.d.ts`（`GlobalSettings` 新键、`SandboxInfo.settings.openExternalPolicy`）及 4 个构造 `SandboxInfo` 的测试夹具
- Test: `tests/sandbox/settings.test.ts`、`network-trust.test.ts`、`resolve-spawn.test.ts`、`sandboxed-spawn.test.ts`、`ipc.handlers.test.ts`、`tests/agent/tools/net-trust-bridge.test.ts`、`shell-net-trust.test.ts`

**Interfaces:**
- Consumes: Task 3 的 `isSessionOpenGranted`
- Produces:
  - `sandbox/types.ts`：`export type SandboxOpenExternalPolicy = 'request' | 'always'`
  - `settings/crud.ts` 与 renderer 镜像：`GlobalSettings.sandboxOpenExternalPolicy?: SandboxOpenExternalPolicy`（可选、不给默认值）
  - `sandbox/settings.ts`：`SandboxSettings.openExternalPolicy: SandboxOpenExternalPolicy`；懒迁移照 `writePolicy`（缺失 / 脏值 → `'request'` 并写回）。测试钩子放宽为 `__setSandboxSettingsForTest(s: Partial<SandboxSettings> | null)`，缺省补 `strict / allow / confined / request`——既有的 19 个测试文件不必逐个补字段
  - `network-trust.ts`：`effective` 载荷新增 `openExternal: boolean` = 全局 `'always'` ∪ 会话授权（会话经 `resolveStreamOwner` 解析）
  - `net-trust-bridge.ts`：`EffectiveNetworkDecision.openExternal: boolean`，规范化为 `payload.openExternal === true`
  - `resolveShellSpawn` 的 `opts` 新增 `openExternal?: boolean`；未传时按全局设置推导。标记：允许且落 seatbelt 时 tag 末尾追加 `/open`（`seatbelt/net-on/open`、`seatbelt/net-on/fdw/open`）；bwrap、未允许、非 wrapped 一律不追加
  - `resolveSandboxedSpawn`：只跟随全局 `'always'`；允许时 tag 追加 `/open`
  - `prepareShellSpawn`：桥查询成功时透传 `openExternal`；查询失败时传 `{ openExternal: false }`（网络与写域照旧由设置推导）

- [ ] **Step 1: 写失败的测试**

`tests/sandbox/settings.test.ts`：
- 「缺失键 → `'request'` 并写回 `global_settings`」
- 「脏值（`'ask'`、`true`）→ `'request'` 并写回」
- 「合法值 `'always'` 透传、不写回」

`tests/sandbox/network-trust.test.ts`：
- 「全局 `always` → `openExternal: true`」
- 「会话已授权 → `true`；未授权且全局 `request` → `false`」
- 「子链流 id 解析到同一聊天会话 → 该会话的授权生效」
- 「会话解析失败（流 id 查不到消息行）→ `false`（空输入专项）」

`tests/agent/tools/net-trust-bridge.test.ts`：
- 「规范化：旧主进程应答缺 `openExternal` → `false`（混跑安全）」
- 「规范化：`true` 透传」
- 既有契约锁「effective 载荷精确 {…}」保持不变（请求侧没有新字段）

`tests/sandbox/resolve-spawn.test.ts`：
- 「接线锁：`opts.openExternal=true` → tag 以 `/open` 结尾、profile 不含拒绝服务」
- 「`opts.openExternal=false` → tag 逐字不变（confined 与 full-disk 各一）」
- 「未传 opts → 按全局设置推导」
- 「linux / bwrap：即使允许也不追加 `/open`」

`tests/sandbox/sandboxed-spawn.test.ts`：
- 「全局 `always` → profile 不含拒绝服务、tag 以 `/open` 结尾；否则反之」

`tests/agent/tools/shell-net-trust.test.ts`：
- 「桥查询失败 → `resolveShellSpawn` 收到 `openExternal: false`」
- 「桥查询成功 → 透传应答里的 `openExternal`」

`tests/sandbox/ipc.handlers.test.ts`：「`sandbox:getState` 的 settings 含 `openExternalPolicy`」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox tests/agent/tools/net-trust-bridge.test.ts tests/agent/tools/shell-net-trust.test.ts`
Expected: 新用例失败。

- [ ] **Step 3: 实现**

按 Interfaces 逐项落码。`network-trust.ts` 的会话解析复用既有的 `resolveStreamOwner` 调用与 `try/catch`。`shell-background.ts` 的 `prepareShellSpawn`：`net === null` 时改传 `{ openExternal: false }`（原来传 `undefined`——网络与写域的推导语义不变）。renderer 侧补类型与 4 个测试夹具的字段。

随之要改的既有断言：`tests/agent/tools/shell-net-trust.test.ts` 第 184、192 行两条「桥故障回退」用例原断言入参为 `undefined`，改成断言收到 `{ openExternal: false }`（「网络与写域仍由设置推导」的断言保留）；`tests/sandbox/settings.test.ts` 第 65、75、94 行三处对 `getSandboxSettings()` 的精确相等补上 `openExternalPolicy`。

- [ ] **Step 4: 类型检查、跑测试确认通过并提交**

Run: `cd electron && npx pnpm@9.0.0 typecheck && cd ../renderer && npx pnpm@9.0.0 typecheck`
Expected: 两个 workspace 都退 0。

Run: 同 Step 2，另加 `cd renderer && npx pnpm@9.0.0 vitest run`。
Expected: 全部通过（renderer 除「已知非回归」无关，应全绿）。

```bash
git add <本任务改动与新增的文件>
git commit -m "feat: 打开外部应用的全局设置键与有效态——经子进程桥下发，允许时命令结果带 /open 标记"
```

---

### Task 5: 给 agent 的提示与工具说明

**Files:**
- Create: `electron/src/main/agent/tools/sandbox-open-hint.ts`（叶子模块，零依赖）
- Modify: `electron/src/main/agent/tools/shell-tools.ts`、`shell-background.ts`、`shared/sandboxed-exec.ts`、`background-tasks.ts`（`BgCommand` 加 `openHintDelivered`）
- Test: `tests/agent/tools/sandbox-open-hint.test.ts`（新）、`shell-tools.test.ts`、`shell-background.test.ts`、`sandboxed-exec.test.ts`、`shell-tool-description.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `OPEN_DENIED_SIGNATURES` 定稿
- Produces:
  - `OPEN_EXTERNAL_HINT`、`OPEN_EXTERNAL_HINT_RUN_JS`（文案见下）
  - `isOpenAllowedTag(tag: string): boolean`（`tag` 以 `/open` 结尾）
  - `hitsOpenDeniedSignature(text: string): boolean`
  - `openHintFor(tag: string, errText: string, outText: string, variant: 'bash' | 'run_js'): string | null`——仅当 tag 以 `seatbelt/` 开头、未允许、且命中签名时返回提示，否则 `null`

文案（逐字）：
- `OPEN_EXTERNAL_HINT`：`打开外部应用需要用户同意（当前未同意）：请调用 request_open_external 申请，或请用户在 设置 › 安全沙箱 中开启。`
- `OPEN_EXTERNAL_HINT_RUN_JS`：`打开外部应用需要用户同意：请用户在 设置 › 安全沙箱 里开启「始终允许」。`
- `bash` 描述 darwin 事实段追加：`让系统打开应用、文件或网页（open、code 等）需要用户同意：先用 request_open_external 申请；命令结果 sandbox 一行带 /open 即为已同意；未同意时 open 会失败，code 等命令行可能没有任何报错。`

- [ ] **Step 1: 写失败的测试**

`tests/agent/tools/sandbox-open-hint.test.ts`：
- 「未允许 + 命中签名 → 返回 `OPEN_EXTERNAL_HINT`」
- 「已允许（tag 带 `/open`）+ 命中 → `null`」
- 「未允许 + 不命中 → `null`」
- 「非 seatbelt tag（`bwrap/net-on`、`unsandboxed:…`、`win-powershell`）→ 恒 `null`」
- 「`run_js` 变体返回 `OPEN_EXTERNAL_HINT_RUN_JS`」
- 「空串 → 不命中（空输入专项）」

`shell-tools.test.ts`：
- 「前台：未允许且 stderr 含签名 → 结果末尾追加 `OPEN_EXTERNAL_HINT`」
- 「前台：已允许且 stderr 含同样字样 → 不追加」
- 「darwin 描述含申请指引那一句；linux 与 win32 描述逐字不变」（描述断言在 `shell-tool-description.test.ts`）

`shell-background.test.ts`：
- 「显式后台握手形态 A：未允许且命中 → 追加」
- 「后台命令结束后的读取：未允许且命中 → 追加，同一条命令只附一次」

`sandboxed-exec.test.ts`：「`run_js`：未允许且 stderr 命中 → `stderr` 尾部附 `OPEN_EXTERNAL_HINT_RUN_JS`」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/sandbox-open-hint.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-background.test.ts tests/agent/tools/sandboxed-exec.test.ts tests/agent/tools/shell-tool-description.test.ts`
Expected: 新用例失败。

- [ ] **Step 3: 实现**

叶子模块先落。三个追加点：
1. `shell-tools.ts` 前台收尾（既有 `WRITE_BLOCKED_HINT` / `PROTECTED_WRITE_HINT` 判定之后）：`openHintFor(plan.tag, stderr, stdout, 'bash')` 非 `null` 就 `parts.push`。
2. `shell-background.ts` 显式后台握手形态 A：同一换法。
3. 后台命令结束后的读取：在 `readBackground` 里写拦截门控判定之后追加一次签名检查；`BgCommand` 上加 `openHintDelivered: boolean`，附过一次就不再附。

`sandboxed-exec.ts` 的 `finish`：`stderr` 尾部追加的写法与 `PROTECTED_WRITE_HINT` 同款（结果形状不变）。描述常量按文案逐字追加。

- [ ] **Step 4: 跑测试确认通过并提交**

Run: 同 Step 2。
Expected: 全部通过。

```bash
git add electron/src/main/agent/tools/sandbox-open-hint.ts electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/src/main/agent/tools/shared/sandboxed-exec.ts <改动的测试文件>
git commit -m "feat: 未获同意时命令结果附「打开外部应用需要用户同意」提示，bash 描述补申请指引"
```

---

### Task 6: 主进程侧的申请处理

**Files:**
- Create: `electron/src/main/sandbox/open-external-protocol.ts`（零依赖叶子：通道名、类型、上限、文本规范化）
- Create: `electron/src/main/sandbox/open-external.ts`（在途表、处理顺序、结算）
- Modify: `electron/src/main/sandbox/ipc.handlers.ts`（`sandbox:listOpenGrants`、`sandbox:revokeOpenGrant`）
- Modify: `electron/src/main/agent/runtime-spawner.ts`（`messageHandler` 新分支）、`electron/src/main/agent/runtime-registry.ts`（退出清理点）、`electron/src/main/ipc/index.ts`（注册）
- Modify: `docs/specs/2026-12-24-sandbox-open-external-consent-design.md`（附录 B.2 记两条落地前复核）
- Test: `tests/sandbox/open-external.test.ts`（新）、`tests/sandbox/ipc.handlers.test.ts`、`tests/agent/runtime-spawner.test.ts`

**Interfaces:**
- Consumes: Task 3 的授权读写；`resolveStreamOwner`、`isReadonlySession`（`sandbox/write-blocked-emit.ts`）、`childKeyFor`（`agent/resource-ops-bridge.ts`，由 spawner 传入）
- Produces:
  - 协议叶子：
    - `REQUEST_OPEN_EXTERNAL_TOOL_NAME = 'request_open_external'`
    - `OPEN_EXTERNAL_REQUEST_TYPE = 'open-external:request'`、`OPEN_EXTERNAL_RESULT_TYPE = 'open-external:result'`
    - `OPEN_EXTERNAL_CARD_CHANNEL = 'open-external:card'`、`OPEN_EXTERNAL_REPLY_INVOKE = 'open-external:reply'`
    - `OPEN_EXTERNAL_WAIT_MS = 600_000`；`OPEN_TARGET_MAX = 200`、`OPEN_REASON_MAX = 300`
    - `type OpenExternalChoice = 'deny' | 'session' | 'always'`
    - `type OpenExternalOutcome = { ok: true; kind: 'allowed'; scope: 'session' | 'always'; already: boolean } | { ok: true; kind: 'not-applicable' } | { ok: false; reason: 'denied' | 'timeout' | 'no-window' | 'runtime-exit' | 'superseded' | 'readonly' | 'session-gone' | 'bad-request'; message: string }`
    - `interface OpenExternalCardPayload { requestId: string; agentName: string; sessionTitle: string | null; target: string; reason?: string; canSession: boolean; expiresAt: number }`
    - `normalizeOpenTarget(raw: unknown): string | null`、`normalizeOpenReason(raw: unknown): string | null | undefined`（`undefined` = 没给；`null` = 给了但不合法）
  - `open-external.ts`：
    - `handleOpenExternalRequest(msg: unknown, ctx: { workspaceId: string; agentName: string; childKey: string }, send: (payload: unknown) => void): Promise<boolean>`（照 `handleResourceOpMessage` 的形态：消费了返回 `true`）
    - `resolvePendingOpenByChildExit(childKey: string): void`
    - `registerOpenExternalIpc(): void`（`open-external:reply`，载荷 `{ requestId, choice }`，返回 `{ skipped: boolean }`）
    - `__resolveOpenForTest(requestId: string, choice: OpenExternalChoice): Promise<{ skipped: boolean }>`、`__resetOpenPendingForTest(): void`
  - `ipc.handlers.ts`：`sandbox:listOpenGrants` → `Array<{ sessionId: string; title: string | null; grantedAt: string | null }>`；`sandbox:revokeOpenGrant({ sessionId })`

- [ ] **Step 1: 写失败的测试**

`tests/sandbox/open-external.test.ts`（electron API 经 `__setElectronApisForTest` 注入，照 `tests/agent/resource-op-confirm.test.ts` 的做法）：
- 「平台不是 darwin → 不弹卡，回 `not-applicable`」
- 「全局 `always` → 不弹卡，回 `allowed/always/already`」
- 「会话已授权 → 不弹卡，回 `allowed/session/already`」
- 「只读委派会话 → 回 `readonly`，不弹卡」
- 「正常申请：广播一张卡，载荷字段逐项正确；`send` 收到 `{ type, requestId, outcome: allowed/session, … }`；会话授权键已写」
- 「点「永久允许」→ 全局设置变 `always`，会话键不写」
- 「点「拒绝」→ 什么都不写」
- 「会话解析失败：`canSession=false`；此时答复 `session` 按 `bad-request` 处理、不写」
- 「先到先得：第二次答复 `skipped`，授权键未重复写」（Review Focus 3）
- 「超时（假定时器推进 10 分钟）→ `timeout`、零写入」
- 「超时后迟到答复：`skipped`、零写入」（Review Focus 5）
- 「没有可用窗口 → `no-window`」
- 「请求方运行时退出 → 在途申请回 `runtime-exit`」
- 「同运行时同会话的新申请 → 旧申请回 `superseded`」
- 「同运行时不同会话 / 不同运行时 → 两个都在途，互不取代」
- 「落地前复核：会话已不存在 → 不写、回 `session-gone`」（Review Focus 1）
- 「落地前复核：挂卡期间全局已变 `always` → 回 `allowed/always/already`、不写」（Review Focus 2）
- 「载荷形状非法（缺 `target`、`target` 超长、`reason` 超长、非字符串）→ `bad-request`，不弹卡」（错误路径专项）
- 「答复载荷非法（`choice` 不在枚举内、`requestId` 非字符串）→ `{ skipped: true }`，在途申请不受影响」

`tests/sandbox/ipc.handlers.test.ts`：「注册 `sandbox:listOpenGrants` 与 `sandbox:revokeOpenGrant`；列表带会话标题；撤销后列表消失」。

`tests/agent/runtime-spawner.test.ts`：「`open-external:request` 消息进入处理：`workspaceId` 取 spawn 闭包、不取消息体；`childKey` 与资源桥同源」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/open-external.test.ts tests/sandbox/ipc.handlers.test.ts tests/agent/runtime-spawner.test.ts`
Expected: 新用例失败。

- [ ] **Step 3: 实现协议叶子与在途表**

`open-external-protocol.ts` 零依赖。`open-external.ts` 只依赖 `sandbox/*`、`storage/*`、`settings/crud`、`electron-access`、`logger`——**不得 import `agent/*`**（那会把主进程专属模块拉进子进程图或导入环）。处理顺序严格照设计稿 §5.4 的 1–6 步，外加两条落地前复核（答复到达时先重读状态与会话是否存在）。取代规则：同一 `childKey` 且同一聊天会话的新申请到达时，把旧的在途申请结算为 `superseded`。`electron` API 经 `loadElectronApis()` 惰性取用，全部窗口广播，送达数为 0 即 `no-window`。定时器 `unref`。

`runtime-spawner.ts` 的 `messageHandler`：在 `resource-op` 分支之后加

```ts
if (m.type === OPEN_EXTERNAL_REQUEST_TYPE && typeof m.requestId === 'string') {
  void handleOpenExternalRequest(
    m,
    { workspaceId: runtimeConfig.workspaceId, agentName: runtimeConfig.botName ?? runtimeConfig.agentUserId, childKey: childKeyFor(assignmentId, child) },
    (mm) => sendMcpResponse(mm as McpBridgeResponse),
  );
  return;
}
```

`runtime-registry.ts` 的 `onExit`：在 `resolvePendingByChildExit(...)` 下一行加 `resolvePendingOpenByChildExit(childKeyFor(agentId, spawned.child))`。`ipc/index.ts` 在 `registerSandboxIpc()` 之后注册 `registerOpenExternalIpc()`。

- [ ] **Step 4: 把两条落地前复核写进设计稿附录 B.2**

- [ ] **Step 5: 跑测试确认通过、做隔离锁与环的核对并提交**

Run: 同 Step 2。
Expected: 全部通过。

Run: `cd electron && node scripts/test.mjs tests/agent/runtime-child-electron-isolation.test.ts && cd .. && npx pnpm@9.0.0 typecheck`
Expected: 隔离锁通过（`open-external-protocol.ts` 若被子进程图引用也不含 `electron`），两个 workspace 类型检查退 0。

```bash
git add electron/src/main/sandbox/open-external-protocol.ts electron/src/main/sandbox/open-external.ts electron/src/main/sandbox/ipc.handlers.ts electron/src/main/agent/runtime-spawner.ts electron/src/main/agent/runtime-registry.ts electron/src/main/ipc/index.ts docs/specs/2026-12-24-sandbox-open-external-consent-design.md <改动的测试文件>
git commit -m "feat: 打开外部应用申请的主进程处理——在途表、卡片广播、先到先得结算与授权落地"
```

---

### Task 7: 申请工具与子进程侧的桥

**Files:**
- Create: `electron/src/main/agent/tools/open-external-bridge.ts`、`electron/src/main/agent/tools/open-external-tools.ts`
- Modify: `electron/src/main/agent/tools/index.ts`（独立登记）、`electron/src/main/agent/spawn-helpers.ts`（恒注入白名单）、`electron/src/main/agent/runtime-entry.ts`（消息分发）
- Test: `tests/agent/tools/open-external-bridge.test.ts`（新）、`tests/agent/tools/open-external-tools.test.ts`（新）、`tests/agent/tools-catalog.test.ts`、`tests/agent/spawn-helpers-platform.test.ts`

**Interfaces:**
- Consumes: Task 6 的协议叶子（通道名、类型、上限、`normalizeOpenTarget` / `normalizeOpenReason`、`OPEN_EXTERNAL_WAIT_MS`、`REQUEST_OPEN_EXTERNAL_TOOL_NAME`）
- Produces:
  - `open-external-bridge.ts`（子进程侧，结构照 `net-trust-bridge.ts`）：
    - `requestOpenExternal(payload: { streamSessionId: string; target: string; reason?: string }, signal?: AbortSignal): Promise<OpenExternalOutcome>`——子进程侧超时 `OPEN_EXTERNAL_WAIT_MS + 30_000`；超时文案 `打开外部应用申请无响应（主进程未接线或超时）`；`process.send` 缺失文案 `打开外部应用申请不可用（process.send 缺失：非 fork 子进程环境）`；`signal` 触发时清在途并以 `AbortError` 拒绝
    - `handleOpenExternalResult(msg: unknown): void`
  - `open-external-tools.ts`：`class OpenExternalTools implements ToolModule`——`getDefs()` 仅 darwin 返回一个定义（名称 `REQUEST_OPEN_EXTERNAL_TOOL_NAME`），其它平台返回 `[]`；`getCatalog()` 恒返回 `[]`
  - `tools/index.ts`：`platformModules(): ToolModule[]`（darwin 时为 `[new OpenExternalTools()]`，否则 `[]`）；`buildToolRegistry` 返回 `[...unconditionalModules(), ...platformModules()]`。`unconditionalModules` 与 `buildToolCatalog` 不动
  - `spawn-helpers.ts`：`allowedTools: [...filteredTools.kept, ...(process.platform === 'darwin' ? [REQUEST_OPEN_EXTERNAL_TOOL_NAME] : [])]`
  - `runtime-entry.ts`：`createTaskMessageListener` 加分支 `m.type === OPEN_EXTERNAL_RESULT_TYPE` → `handleOpenExternalResult(msg)`

工具描述（逐字）：`向用户申请打开外部应用（让系统启动应用、用默认应用打开文件或网页，例如 open、code）。macOS 沙箱默认不允许 agent 的命令这么做；需要时先调用本工具，用户在卡片上选择「拒绝 / 本会话允许 / 永久允许」。target 用一句话说明要打开什么（会展示给用户），reason 说明原因。用户同意后再执行打开命令；被拒绝就不要重复申请，告诉用户没能打开。`

入参 schema：`{ type: 'object', properties: { target: { type: 'string', description: '要打开什么，一句话，最多 200 字' }, reason: { type: 'string', description: '为什么需要打开，最多 300 字（可选）' } }, required: ['target'] }`

工具返回文本（逐字）：
- `allowed/session` 且非 already：`用户已允许本会话打开外部应用。现在可以执行打开命令（如 open …）；本会话内后续命令不需要再次申请。`
- `allowed/always` 且非 already：`用户已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭）。现在可以执行打开命令。`
- `allowed/session` 且 already：`本会话已允许打开外部应用，无需再次申请。现在可以执行打开命令（如 open …）。`
- `allowed/always` 且 already：`已永久允许打开外部应用（可在 设置 › 安全沙箱 关闭），无需再次申请。现在可以执行打开命令。`
- `not-applicable`：`当前平台不需要申请：沙箱不限制打开外部应用。`
- `denied`：`用户拒绝了这次申请。不要重复申请；告诉用户没能打开，并说明可以在 设置 › 安全沙箱 里开启，或在对话里明确同意后再试一次。`
- `timeout`：`申请 10 分钟内未处置，已按拒绝处理。`
- `no-window`：`当前没有可用的应用窗口，无法向用户申请，已按拒绝处理。`
- `superseded`：`这次申请已被同一会话的新申请取代，按拒绝处理。`
- `readonly`：`当前会话是只读的委派会话，不能申请打开外部应用。`
- `session-gone`：`会话已不存在，无法记录「本会话允许」，已按拒绝处理。`
- `runtime-exit`、`bad-request`：主进程给的 `message` 原样返回。

- [ ] **Step 1: 写失败的测试**

`tests/agent/tools/open-external-bridge.test.ts`：
- 「契约锁：请求载荷精确 `{ type, requestId, streamSessionId, target, reason? }`」（`reason` 缺席时不带键）
- 「`process.send` 以方法形式调用——替身读 `this.connected`，裸调用即红」（`momo-test-rules` 第 1 条）
- 「应答按 `requestId` 派发；未知 `requestId` 迟到结果静默忽略」
- 「超时：中文文案 reject、在途表清空」
- 「`process.send` 缺失 → 立即 reject，不挂等」
- 「`signal` 触发 → `AbortError`、在途表清空」
- 「应答形状非法（`outcome` 缺失）→ reject 中文文案，不崩」（错误路径专项）

`tests/agent/tools/open-external-tools.test.ts`：
- 「非 darwin：`getDefs()` 与 `getCatalog()` 均为 `[]`」
- 「darwin：恰一个定义，名称等于 `REQUEST_OPEN_EXTERNAL_TOOL_NAME`，schema 与描述逐字如上」
- 「入参校验：`target` 缺失 / 空白 / 201 字、`reason` 301 字 → 抛中文错误，不发请求」
- 「十种 `OpenExternalOutcome` 各自映射到上面对应的返回文本」
- 「`handles('request_open_external')` 为 true，其它为 false」

`tests/agent/tools-catalog.test.ts`：「`ALL_BUILTIN_TOOLS` 仍是 64 项且不含 `request_open_external`；`selectableToolCatalog()` 不含它」。若既有用例锁了 `buildToolRegistry` 与 `unconditionalModules` 等长，把锁改写成「注册表 = 无条件模块 + 平台模块，且平台模块的目录条目为空」，保留原意。

`tests/agent/spawn-helpers-platform.test.ts`：「darwin：`merged.tools` 为空的定义，`allowedTools` 仍含 `request_open_external`，且不因它打出『引用了不存在或已下线的工具』的 warn」；「非 darwin：不含」。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/open-external-bridge.test.ts tests/agent/tools/open-external-tools.test.ts tests/agent/tools-catalog.test.ts tests/agent/spawn-helpers-platform.test.ts`
Expected: 新用例失败。

- [ ] **Step 3: 实现**

桥照 `net-trust-bridge.ts` 的结构（在途表、`requestId` 单点生成沿线透传、超时清表、方法形式发送）。工具先做入参校验（`normalizeOpenTarget` / `normalizeOpenReason`），再经桥发请求，最后把 `OpenExternalOutcome` 映射成文本。`runtime-entry.ts` 的分发链加一个分支。确认 runtime 子进程装配模块的入口（`buildRuntimeContext` → `buildToolRegistry`）在 darwin 下能看到这个工具。

- [ ] **Step 4: 跑测试与白名单相关测试，确认通过并提交**

Run: 同 Step 2，另加 `tests/agent/runtime-whitelist.test.ts tests/agent/runtime-child-electron-isolation.test.ts tests/agent/runtime-entry-routing.test.ts`
Expected: 全部通过。

```bash
git add electron/src/main/agent/tools/open-external-bridge.ts electron/src/main/agent/tools/open-external-tools.ts electron/src/main/agent/tools/index.ts electron/src/main/agent/spawn-helpers.ts electron/src/main/agent/runtime-entry.ts <改动的测试文件>
git commit -m "feat: request_open_external 申请工具与子进程桥——独立登记、恒注入启动白名单、不进工具目录"
```

---

### Task 8: 界面——申请卡

**前置条件**：预览已获负责人确认（见 Global Constraints「界面」）。

**Files:**
- Create: `renderer/src/stores/open-external.store.ts`、`renderer/src/components/OpenExternalRequestCard.tsx`
- Modify: `electron/src/preload/index.ts`、`renderer/src/ipc/types.d.ts`、`renderer/src/App.tsx`
- Test: `renderer/src/stores/open-external.store.test.ts`、`renderer/src/components/OpenExternalRequestCard.test.tsx`（贴源同目录）

**Interfaces:**
- Consumes: Task 6 的 `OPEN_EXTERNAL_CARD_CHANNEL`、`OPEN_EXTERNAL_REPLY_INVOKE`、`OpenExternalCardPayload`、`OpenExternalChoice`
- Produces:
  - preload：`ipc.sandbox.onOpenExternalCard(callback: (payload: OpenExternalCardPayload) => void): () => void`；`ipc.sandbox.replyOpenExternal(requestId: string, choice: OpenExternalChoice): Promise<{ skipped: boolean }>`
  - store（zustand）：`queue: OpenExternalCardPayload[]`；`receive(payload)`（到达即过期或 `requestId` 重复 → 丢弃）；`reply(choice)`（乐观出队，回执明确失败时放回队首，除非队首已是别的申请）；`dismissExpired()`；`__resetForTest()`
  - 组件 `<OpenExternalRequestCard />`：无在途申请时返回 `null`；有则渲染队首那张

- [ ] **Step 1: 写失败的测试**

`open-external.store.test.ts`：
- 「先进先出：两张申请依次入队，队首是最早的」
- 「到达即过期 → 不入队；`requestId` 重复 → 不入队」（边界）
- 「`reply` 乐观出队并调用 `replyOpenExternal`；回执 `{ skipped: true }` 静默出队」（Review Focus 3）
- 「回执 reject → 放回队首；若队首已是别的申请则不放回」
- 「`dismissExpired` 清掉已过期的；全未过期时不动」

`OpenExternalRequestCard.test.tsx`：
- 「渲染队首：标题、来源行、想打开、理由、范围说明、请求短码逐字正确」
- 「没有理由时不渲染理由行」
- 「三个按钮：拒绝 → `reply('deny')`，本会话允许 → `reply('session')`，永久允许 → `reply('always')`」
- 「`canSession=false` → 本会话允许禁用，按钮下方常驻一行说明『无法确定这条命令属于哪个会话』」（Review Focus 4）
- 「队列里还有别的申请 → 脚注出现『后面还有 N 项申请』；没有则不出现」
- 「遮罩类名是 `OVERLAY_CLASS`；挂载后焦点在卡内；无申请时什么都不渲染」
- 「长路径与长标题不撑破卡片（类名契约：`break-words` 与 `min-w-0` 同时在）」

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/stores/open-external.store.test.ts src/components/OpenExternalRequestCard.test.tsx`
Expected: 模块不存在。

- [ ] **Step 3: 实现**

preload 与类型两端同提交（契约：通道名与主进程逐字一致）。store 照 `agent-op-confirm.store.ts` 的乐观消卡纪律改成队列。组件照 `AgentOpConfirmCard.tsx` 的壳（遮罩、`role="alertdialog"`、焦点移入、每秒 `dismissExpired`），布局定值照 `preview-values.md` 逐项落实；图标取设计稿附录 C 的第 3 条（标题行 `ExternalLink` 16px、来源行 `MessageSquare` 13px）；挂在 `App.tsx` 的 `CenterPromptLayer` 里、`AgentOpConfirmCard` 之后，订阅照既有 `useEffect` 写法。

- [ ] **Step 4: 类型检查、跑测试并提交**

Run: `cd renderer && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 vitest run && cd ../electron && npx pnpm@9.0.0 typecheck`
Expected: renderer 全量全绿；两个 workspace 类型检查退 0。

```bash
git add renderer/src/stores/open-external.store.ts renderer/src/stores/open-external.store.test.ts renderer/src/components/OpenExternalRequestCard.tsx renderer/src/components/OpenExternalRequestCard.test.tsx renderer/src/ipc/types.d.ts renderer/src/App.tsx electron/src/preload/index.ts
git commit -m "feat: 「申请打开外部应用」卡片——三按钮、先进先出队列"
```

---

### Task 9: 界面——设置页

**前置条件**：预览已获负责人确认。

**Files:**
- Modify: `renderer/src/components/settings/SandboxSettingsPanel.tsx`
- Modify: `renderer/src/ipc/types.d.ts`、`electron/src/preload/index.ts`（`listOpenGrants` / `revokeOpenGrant` 两个成员）
- Test: `renderer/src/components/settings/SandboxSettingsPanel.test.tsx`

**Interfaces:**
- Consumes: Task 4 的 `SandboxInfo.settings.openExternalPolicy` 与 `GlobalSettings.sandboxOpenExternalPolicy`；Task 6 的 `sandbox:listOpenGrants` / `sandbox:revokeOpenGrant`
- Produces:
  - preload：`ipc.sandbox.listOpenGrants(): Promise<Array<{ sessionId: string; title: string | null; grantedAt: string | null }>>`；`ipc.sandbox.revokeOpenGrant(arg: { sessionId: string }): Promise<void>`

- [ ] **Step 1: 写失败的测试**

`SandboxSettingsPanel.test.tsx`：
- 「渲染『打开外部应用』一组：两项单选、说明行、位于『文件写入范围』之后『已允许写入的位置』之前」
- 「选『需要时询问』→ 直接保存 `sandboxOpenExternalPolicy: 'request'`」
- 「选『始终允许』→ 先出二次确认；取消不保存，允许才保存 `'always'`」
- 「非 macOS：两项单选禁用，说明行为『仅 macOS 生效』」
- 「『已允许的会话』：列出标题与撤销按钮；空态为『暂无』；撤销调用 `revokeOpenGrant({ sessionId })` 并从列表移除」

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/settings/SandboxSettingsPanel.test.tsx`
Expected: 新用例失败。

- [ ] **Step 3: 实现**

`save` 的 patch 类型加 `sandboxOpenExternalPolicy`。新区块插在「文件写入范围」之后、「已允许写入的位置」之前；平台判定用 `info.state?.platform !== 'darwin'`。二次确认用 `ui/ConfirmDialog`（照「整台电脑」的写法），文案逐字：

- 标题：`始终允许打开外部应用？`
- 正文：`开启后，agent 无需再询问，就可以让系统打开应用、文件和网页——这等于允许它在沙箱外运行程序。\n你随时可以在这里改回「需要时询问」。`
- 按钮：取消 / 允许

其余文案逐字照设计稿 §5.6。布局定值照 `preview-values.md`。

- [ ] **Step 4: 类型检查、跑测试、按定值清单自查并提交**

Run: `cd renderer && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 vitest run && cd ../electron && npx pnpm@9.0.0 typecheck`
Expected: 全绿。

对照 `preview-values.md` 逐项核对类名与定值，把核对结果写进实现报告。

```bash
git add renderer/src/components/settings/SandboxSettingsPanel.tsx renderer/src/components/settings/SandboxSettingsPanel.test.tsx renderer/src/ipc/types.d.ts electron/src/preload/index.ts
git commit -m "feat: 安全沙箱设置新增「打开外部应用」与「已允许的会话」"
```

---

### Task 10: 文档回填

**Files:**
- Modify: `CHANGELOG.md`、`docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`、`AGENTS.md`

- [ ] **Step 1: CHANGELOG 顶部新增一节**

标题格式照既有小节：`## [未发布] — 沙箱「打开外部应用」同意机制（待打包；…一句话）`，下设 `### 改动`、`### 防线`、`### 验证`（写已完成的自动化证据，门禁数字留到 Task 11 后补）、`### 已知限制与待负责人`（照设计稿 §10）。

- [ ] **Step 2: 上游设计就地加注**

`2026-12-19-sandbox-default-allow-core-deny-design.md`：§12 与附录 B 的 B12 第 10 条处加注「已由 `2026-12-24-sandbox-open-external-consent-design.md` 裁定并实施」；§7 的 Linux 不对齐清单加第 4 条。

- [ ] **Step 3: AGENTS.md**

「项目概述」末尾加本特性一条（写法照既有条目：取舍一句话、设计 / 计划 / 矩阵 / 验收报告路径）；「架构关键点」的沙箱小节加一段：新核心「别替沙箱外出面启动」、三个拒绝服务、有效态单点、申请工具不进目录全集、`/open` 标记；「关键文档」加设计与计划两行。门禁数字与验收结论留占位，Task 11、12 之后补。

- [ ] **Step 4: 提交**

```bash
git add CHANGELOG.md docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md AGENTS.md
git commit -m "docs: 打开外部应用同意机制——研发账本、上游设计加注与 AGENTS.md 要点"
```

---

### Task 11: 全量门禁

**Files:**
- Create: `.superpowers/sdd/2026-12-24-sandbox-open-external-consent/final-gate/`（证据，gitignored）
- Modify: `AGENTS.md`、`CHANGELOG.md`（回填门禁数字）

- [ ] **Step 1: 构建与静态检查**

Run（根目录）: `npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 三条都退 0。记下 `electron/dist/main/index.js` 的修改时间（必须是本次构建）。

- [ ] **Step 2: electron 全量，然后 renderer 全量（依次，不并行）**

Run: `cd electron && node scripts/test.mjs`，跑完再 `cd ../renderer && npx pnpm@9.0.0 vitest run`
Expected: 汇总行里 electron 唯一允许的失败是「已知非回归」那条；renderer 全绿。记下两个 workspace 的文件数与用例数（基线：electron 811 文件 / 9925 用例，renderer 316 文件 / 5300 用例）。

- [ ] **Step 3: 改动与新增的测试文件手工 eslint**

Run: `cd electron && npx eslint <本分支改动与新增的全部 electron 测试文件>`
Expected: 0 error / 0 warning。

- [ ] **Step 4: 导入环与子进程隔离**

用 `.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/final-gate-evidence/08-import-cycles-scan.cjs`（主检出里，先拷进本计划的证据目录）扫 `electron/dist/main`，与合并基在临时目录原样构建的结果做成员级对比。
Expected: 仍是 4 个既有环，成员逐字相同；本分支新增的边无一落在环里。

Run: `cd electron && node scripts/test.mjs tests/agent/runtime-child-electron-isolation.test.ts`
Expected: 通过。

- [ ] **Step 5: 真实数据只读核对与残留核对**

Run: `sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"`（跑前跑后各一次）、`security find-generic-password -s "Momo Studio" 2>&1 | head -1`、`ps -axo pid,ppid,command | grep -E 'vitest' | grep -v grep | awk '$2==1'`
Expected: 工作空间清单前后一致且无测试夹具名；钥匙串无本分支写入的测试账户；无孤儿 worker。

- [ ] **Step 6: 回填并提交**

把数字写进 `AGENTS.md` 本特性条目与「常见陷阱」的测试计数行、`CHANGELOG.md` 的 `### 验证`。证据落 `final-gate/`。

```bash
git add AGENTS.md CHANGELOG.md
git commit -m "docs: 打开外部应用同意机制——全量门禁数字回填"
```

---

### Task 12: 隔离真机验收

用 `momo-acceptance` 技能：隔离实例 + mock 模型 + 构建产物直启，在 macOS 上执行设计稿 §9 的 A1–A13。真机验证的是真实模型之外的整条链路；涉及界面的项要留明暗两个主题的截图。

**Files:**
- Create: `.omo/qa-reports/2026-12-24-sandbox-open-external-consent/report.md`（gitignored）
- Modify: `.omo/feature-matrices/2026-12-24-open-external-consent.md`（W5 回填）、`docs/specs/2026-12-24-sandbox-open-external-consent-design.md`（§9 状态）、`AGENTS.md`、`CHANGELOG.md`

- [ ] **Step 1: 起隔离实例并逐项执行 A1–A13**

每项记录步骤、预期、实际、证据（截图或日志行）。A11（`code .`）会在负责人屏幕上拉起 VS Code——验收前由控制者确认时机。

- [ ] **Step 2: 缺陷处理**

查出的缺陷逐条定级；P0–P2 修完做定点复验，P3 记入已知限制。

- [ ] **Step 3: 回填**

矩阵 W5 每格填「已验证 + 证据」或「待验证 + 原因」；设计稿 §9 标注通过情况；`AGENTS.md` 条目与 `CHANGELOG.md` 的 `### 已知限制与待负责人` 补齐。

- [ ] **Step 4: 提交与拷回**

```bash
git add docs/specs/2026-12-24-sandbox-open-external-consent-design.md AGENTS.md CHANGELOG.md
git commit -m "docs: 打开外部应用同意机制——隔离真机验收结论回填"
```

（`.omo` 是 gitignored，矩阵不进提交；矩阵与验收报告由控制者按仓库惯例拷回主检出。）
