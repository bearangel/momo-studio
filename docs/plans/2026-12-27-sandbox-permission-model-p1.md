# 沙箱权限模型重构 Phase 0 + Phase 1 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 落地三层权限模型的 Phase 0 探针与 Phase 1——权限核心（硬边界 / 规则求值 / 统一存储与旧键迁移）+ 统一四粒度审批服务 + macOS 固定顺序 profile（受保护配置可审批、H4 `.momo` / 祖先 / 硬边界顺序）+ D1 拒绝分类器 + D2 会话级授权可见可撤 + 打开外部应用接入四粒度。

**Architecture:** 新增主进程领域目录 `electron/src/main/sandbox/permissions/`（零 electron 叶子 + 主进程 service/store），`PermissionService` 作为唯一判定 / 审批结算点；runtime 子进程经新 `permission:request / permission:result` 桥申请，`net-trust-op effective` 只增可选字段（受保护配置批准后的 allow 列表、工作空间 git 保护路径）；renderer 在既有 `HumanRequestPanel`（tool_gate 卡）与 `OpenExternalRequestCard` 上扩四粒度（统一 `PermissionRequestCard` 留 Phase 2）。

**Tech Stack:** TypeScript strict（禁 `any` / `@ts-ignore`）、Electron 44 / Node 24、主进程 CommonJS、React / zustand、SQLite `kv_store`、macOS seatbelt、vitest（electron 经 `node scripts/test.mjs`；renderer 经 `npx pnpm@9.0.0 vitest run`）。

**Spec:** `docs/specs/2026-12-26-sandbox-permission-model-design.md`

**本计划范围：** 设计 §14.2 的 **Phase 0 探针 + Phase 1**。Phase 2（用户 / 项目规则 CRUD 与 UI、模式预设闭环、只读模式、项目规则信任、文件工具 external_directory / 命令 / 读规则、统一 `PermissionRequestCard`）与 Phase 3（网络域名本地代理）在 Phase 1 落地后各写独立计划。本计划会先落 `rules.ts` 完整纯求值与类型（供 Phase 2 复用），但不接其 UI / 新资源入口。

## Global Constraints

- **语言与提交**：所有注释、文档、说明用中文；代码标识符英文；Conventional Commits；**不动三处 `package.json` 版本号**。
- **TypeScript strict**：禁止 `any`、`@ts-ignore`、`as any`；`unknown` + 类型守卫替代。ESLint `no-explicit-any: error` 全局生效。
- **子进程可达纪律**：被 `agent/tools/*` 静态可达的模块（`protocol.ts`、`types.ts`、`hard-boundaries.ts`、`protected-configs.ts`、`denial-classifier.ts`、`rules.ts` 等）不得 import `electron` 或 DB / 运行时重模块；现有 `runtime-child-electron-isolation` 锁必须绿。
- **单点判定**：硬边界清单只在 `sandbox/permissions/hard-boundaries.ts`；受保护配置清单只在 `sandbox/permissions/protected-configs.ts`；规则 / 审批判定只在 `rules.ts` + `service.ts`；不得在 renderer 或工具里复制第二份。
- **旧键回滚安全**：旧 `kv_store` 键（`sandbox_write_grant_*`、`sandbox_open_grant_session_*`）与旧全局字段不删；迁移一次性完成 + `permission_legacy_migrated_v1` 标记；**标记置位后新代码不得再读旧键**。
- **测试隔离**：electron 测试经 `cd electron && node scripts/test.mjs <files>`；涉及家目录的 seatbelt 行为测试把 `HOME` 指到临时目录并在 `afterAll` 还原（照 `tests/sandbox/seatbelt-behavior.darwin.test.ts`）；绝不在真实家目录跑 `sandbox-exec`；跑重测试前后用 `sqlite3 "file:$HOME/.momo-studio/state.db?immutable=1" ...` 只读核对工作空间清单与夹具名（dev 实例运行时 mtime 会变，不作为判据）。
- **新 worktree 前置**：首次跑 electron 套件前核对原生模块（必要时 `cd electron && npx electron-rebuild -f -o better-sqlite3,keytar`）；fork 级用例 / 打包产物前 `cd electron && npx pnpm@9.0.0 build` 重建 `electron/dist`；依赖变更后先 `npx pnpm@9.0.0 install`。
- **UI 门禁（momo-ui-preview-rules）**：本计划所有 renderer 改动都是 P1——必须先完成 Task 3 静态预览并由负责人明确确认；未确认不得写产品 UI 代码。只用语义 token（`bg-surface-*` / `text-*` 等）、lucide 图标、`Button` / `Dialog` 原子；禁标准 Tailwind 色阶 / 硬编码 hex / emoji。
- **消费面矩阵（momo-feature-scope-rules）**：任何产品代码前先落盘 Task 2 矩阵（`.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`）；W5 验收在 Task 12 回填。
- **协议纪律**：`permission:request` / `permission:result`、`net-trust-op` 新字段只增不改旧字段；两端同一次提交改；畸形载荷永不崩。实施前加载 `momo-boundary-rules`、`momo-test-rules`。
- **不碰范围**：不改 hub 镜像 `PREFS_KEYS`、不改 `bash` 黑名单语义、不做只读模式 / 项目规则文件 / 网络代理 / 命令规则接入（Phase 2/3）。

## Review Focus

1. **旧键迁移与撤销**：迁移标记置位后，设置页撤销旧键迁来的 session / workspace grant 必须即时生效（旧键仍在库但不得再被求值）；迁移失败不得置标记、旧值继续参与求值、不得丢授权。
2. **精确授权不放大**：审批 `~/.zshrc`（literal）/ `.git/hooks`（subtree）/ `.git/config`（literal）后只放开该目标，不得把 HOME 或整个 workspace 放开；`/usr/local` 的 H2 例外不得被 `/usr` 写允许绕过；H1/H2/H4 deny 在任意 broad allow / 批准 allow 之后仍生效。
3. **非写 EPERM 与抽不到路径**：`ps` / `kill -0` / `osascript` 等非写拒绝不得弹写授权卡、不得挂起回合（默认写域不挂起，full-disk 不弹孤儿卡）；没有可授权目录目标时不弹卡，只给固定提示。
4. **四粒度落点与清理**：`once` 不落库、只作用当次（bash 只作用这次重试；open_external = 本聊天会话下一条 bash spawn 即消耗、2 分钟过期）；session / workspace / forever 分别入会话键 / 工作空间键 / 用户规则；拒绝 / 超时 / abort / runtime exit / 无窗口清在途并广播撤回；旧客户端 approve 无 scope 默认 session。
5. **文件工具与 bash 同源 + H4 整棵子树**：文件工具与 bash 对 H1/H2/H4 使用同一 `hard-boundaries.ts`；extra 根覆盖 HOME / `/` 时 H1/H2/H4 仍拒；`.momo` 整个目录及其自身 create/unlink/rename 不可由 agent 写入或删改；`.git/hooks` / `.git/config` 走受保护 ask，`.git` 其余路径仍被文件工具拒绝。

---

### Task 1: Phase 0 探针（祖先操作级 deny / sysctl-write 与 mach-priv-task-port 收紧）

**Files:**
- Create (gitignored): `.superpowers/sdd/2026-12-27-sandbox-permission-model/probes.md`
- Modify: `docs/specs/2026-12-26-sandbox-permission-model-design.md`（追加「Phase 0 探针结论（2026-12-27）」一节）

**Interfaces:**
- Consumes: 无。
- Produces: 两个实施决策（Task 6 消费）：`ANCESTOR_DENY_MODE: 'structural' | 'literal'`；`HARD_OPERATION_DENIES: { sysctlWrite: boolean; machPrivTaskPort: boolean }`。

- [ ] **Step 1: 预备探针环境**

`mkdir -p .superpowers/sdd/2026-12-27-sandbox-permission-model/probe`；所有涉及家目录的探针用 `HOME=$(mktemp -d)` 并预置最小文件 / 目录；跑完核对真实家目录无变更（目录列表 / 启动文件哈希前后一致）。不写产品代码。

- [ ] **Step 2: 祖先操作级 deny 探针**

临时 HOME 下用 `sandbox-exec -f <profile>` 对照两套 profile：「现行全 `file-write*` literal deny」与「候选结构性操作 deny」（从 `file-write-create` / `file-write-unlink` / `file-write-rename` / `file-write-data` / `file-write-mode` / `file-write-times` / `file-write-flags` / `file-write-owner` 中枚举 Seatbelt 接受的操作名；报 `unbound variable` 的记不存在）：
1. 误伤消除验收：`touch "$HOME"`、`chmod 755 "$HOME"`、`xattr -w momo-probe 1 "$HOME"`、`rsync -a src/ "$HOME/"`、`tar -cf - -C src . | tar -xf - -C "$HOME"`、`cp -Rp src/. "$HOME/"`、无 `~/.config` 时 `mkdir -p "$HOME/.config/fish"`——候选结构集应全部成功。
2. 洞仍堵验收：复现 2026-12-22 整分支评审 I1 的攻击（把备好的目录 rename 到条目祖先路径上 / rename 祖先目录本身）——两套 profile 下攻击都必须失败。
3. 判定：存在操作名集合同时满足 1 与 2 → `ANCESTOR_DENY_MODE='structural'`，记录确切操作名；否则 `'literal'`（回退现行全 `file-write*` literal deny）。

- [ ] **Step 3: sysctl-write / mach-priv-task-port 收紧探针**

用当前真实 seatbelt profile（可用临时脚本 import 构建产物 / 测试工具生成）分别在「无附加 deny」「加 `(deny sysctl-write)` 与 `(deny mach-priv-task-port)`」下对照：
- 常用命令 14 条：`git --version`、`node -v`、`python3 -c "import ssl,sqlite3"`、`sqlite3 :memory: 'select 1'`、`curl --version`、`mdls /`、`xcrun --find clang`、`plutil -h`、`sips -h`、`textutil -h`、`shortcuts list`、`osascript -e 'return 1 + 1'`、`npm --version`、`swift --version`。
- GPU / 硬件编码探针：优先复用现场既有探针证据（`.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/` 或 `2026-12-21` 验收里的 Metal / VideoToolbox 探针）；找不到就记「未验」，不即场发明。
- 判定：14 条无新增失败且 GPU 探针（若跑）8 项仍全 OK → `HARD_OPERATION_DENIES = { sysctlWrite: true, machPrivTaskPort: true }`；否则全 false 并逐条记录失败。
- 可选低优先：Linux bwrap 受保护路径可行性探针，不阻塞本计划（记录结论即可）。

- [ ] **Step 4: 写证据并回填设计稿**

`probes.md` 记 profile 文本、命令、输出摘要、判定；设计稿末尾追加 `## 17. Phase 0 探针结论（2026-12-27）` 写明两个决策及理由（与设计预期不同时明确「回退 / 未收紧」及限制）。

- [ ] **Step 5: 提交文档更新**

```bash
git add docs/specs/2026-12-26-sandbox-permission-model-design.md
git commit -m "docs: 沙箱权限模型 Phase 0 探针结论（祖先操作级 deny / 硬操作收紧）"
```

---

### Task 2: 消费面矩阵 W1–W4（先于任何产品代码）

**Files:**
- Create (gitignored): `.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`

**Interfaces:**
- Consumes: 无。
- Produces: 消费点逐点裁定；不改的展示面必须有「不改 + 理由」。

- [ ] **Step 1: W1 三锚机械枚举**

在 worktree 根跑并把输出贴进矩阵「消费点清单」（逐条 `文件:行 — 分类（数据通路 / 展示面 / 编辑器 / 装配链）`）：

```bash
grep -rn "autostartProtectedPaths\|isProtectedWritePath\|AutostartWriteError\|write-grant\|waitForWriteGrant\|runWithWriteGrant\|write-blocked-emit\|open_external\|open-grant\|grantWriteDirs\|listWorkspaceGrants\|listOpenGrants" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "listWriteGrants|listOpenGrants|HumanRequestPanel|OpenExternalRequestCard|SandboxSettingsPanel|sandbox:writeBlocked|onOpenExternalCard" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rn "isProtectedWritePath\|isHardForbiddenPath\|isReadonlySession\|isOpenExternalAllowed" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
```

- [ ] **Step 2: W2 矩阵落盘**

五类面建行：OS 沙箱 profile / bash 与文件工具门控 / 审批 UI 与 IPC（`HumanRequestPanel`、`OpenExternalRequestCard`、`InFlightPanel`、`SandboxSettingsPanel`、preload、`types.d.ts`）/ 存储与清理（`write-grant`、`open-grant`、会话删除、工作空间拆除、hub 委派）/ 文档与测试锁。四类展示面 checklist 每类一行，全填「不改 + 理由：本特性无新增资源 / 命令，无对应列表、候选、`/` `@` 入口」。列 = 新建 / 存量 / builtin 只读；存量列写「旧键懒迁移 + 撤销语义」「存量 `.zshrc` / `.gitconfig` / `.git/hooks` 行为」；builtin 列写「内置 general-assistant 工具清单不变，行为经权限层生效」。

- [ ] **Step 3: W3 反查**

Step 1 清单与矩阵行做差集，逐点补「改 / 不改 + 理由」；写「反查差集为空」或逐条裁定。

- [ ] **Step 4: W4 八项门禁**

逐条回答 W4 的 8 个是非题（引用矩阵行号）；第 8 条验收锚点至少含一个存量对象 + 一个 builtin 只读对象（存量会话 `~/.zshrc` 审批写入、内置 general-assistant 默认工具不变）。落盘完成才可进入 Task 4。

---

### Task 3: UI 静态预览门禁（P1，阻塞 Task 11）

**Files:**
- Create (gitignored): `.omo/previews/2026-12-27-sandbox-permission-model-p1.html`
- Create (gitignored): `.superpowers/sdd/2026-12-27-sandbox-permission-model/preview-confirmed.md`

**Interfaces:**
- Consumes: 无。
- Produces: 负责人明确确认的预览定值清单；确认前不得开始 Task 11。

- [ ] **Step 1: 出预览 HTML**

从 `renderer/src/styles/globals.css` 复制真实 `:root` 明亮与 `.dark` 暗黑变量，明暗并排、before / after 并排、真实中文 mock 数据（长路径、长命令、多目标、diff 截断态）；内联 SVG 近似 lucide 图标，不写交互 JS。覆盖三处：
1. `HumanRequestPanel` tool_gate 卡（新）：资源类型 / 真实规范路径 / diff 折叠区（写文件 + 二进制占位）/ 命令块 / 五按钮「拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久」；变体：受保护配置写（`~/.zshrc` + diff）、bash 越界写（命令 + 目录）、不可用粒度禁用 + 行下小字、legacy db-pro 卡保持旧两按钮。
2. `OpenExternalRequestCard`（改）：五按钮同上，保留来源行 / 目标 / 理由 / 风险说明 / 队列脚注；变体：canSession / canWorkspace 禁用态、once 说明「只对接下来这一条 bash 命令生效（用不用都会消耗）」。
3. `SandboxSettingsPanel`（改）：按预览选定一种形态并写清——会话级授权（含原打开外部应用会话授权与新增路径授权）统一分组列出（会话标题 + 条目 + 撤销 + 二次确认），工作空间级授权与用户规则列表同页；保留既有安全沙箱设置组。

- [ ] **Step 2: 交付并等确认**

`open .omo/previews/2026-12-27-sandbox-permission-model-p1.html`（或告知路径）；先写 `preview-confirmed.md` 定值清单草案，**停下等负责人明确同意**；意见修改后再确认；确认后写入最终定值（明 / 暗各自宽度、间距、字号、图标名、文案）。确认前 Task 11 不得动 renderer 产品代码。

---

### Task 4: 权限核心叶子——类型 / 协议 / 硬边界 / 受保护配置

**Files:**
- Create: `electron/src/main/sandbox/permissions/types.ts`
- Create: `electron/src/main/sandbox/permissions/protocol.ts`
- Create: `electron/src/main/sandbox/permissions/hard-boundaries.ts`
- Create: `electron/src/main/sandbox/permissions/protected-configs.ts`
- Modify: `electron/src/main/sandbox/policy.ts`（迁出清单 / 归一化助手并 re-export 保旧 import）
- Test: `electron/tests/sandbox/permissions/hard-boundaries.test.ts`
- Test: `electron/tests/sandbox/permissions/protected-configs.test.ts`
- Test: `electron/tests/sandbox/permissions/protocol.test.ts`
- Test: `electron/tests/sandbox/permissions/leaf-lock.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:

```ts
// sandbox/permissions/types.ts
export type PermissionEffect = 'allow' | 'ask' | 'deny';
export type PermissionScope = 'once' | 'session' | 'workspace' | 'forever';
export type PermissionPreset = 'read-only' | 'workspace' | 'broad' | 'full-allow';
export type PermissionResourceKind =
  | 'file_read' | 'file_write' | 'external_directory' | 'command' | 'network' | 'open_external';
export interface PermissionPathTarget { display: string; canonical: string; match: 'exact' | 'subtree' }
export interface PermissionPathAllow { path: string; match: 'exact' | 'subtree' }
export interface PermissionResourceView {
  kind: PermissionResourceKind;
  targets: PermissionPathTarget[];
  command?: string;
  diff?: { text: string; truncated: boolean };
  host?: string;
}
export type PermissionRule = { id?: string } & (
  | { type: 'file'; op: 'read' | 'write'; path: string; match?: 'exact' | 'subtree'; effect: PermissionEffect }
  | { type: 'external_directory'; path: string; op?: 'read' | 'write'; effect: PermissionEffect }
  | { type: 'command'; prefix: string; effect: PermissionEffect }
  | { type: 'network'; host: string; port?: number; effect: PermissionEffect }
  | { type: 'open_external'; effect: PermissionEffect }
);
export type PermissionResource =
  | { kind: 'file_read'; path: string }
  | { kind: 'file_write'; path: string }
  | { kind: 'external_directory'; path: string; op?: 'read' | 'write' }
  | { kind: 'command'; command: string }
  | { kind: 'network'; host: string; port?: number }
  | { kind: 'open_external' };
export interface PermissionGrant {
  id: string; effect: 'allow'; resource: PermissionResource;
  match?: 'exact' | 'subtree'; display?: string; createdAt: string; requestId?: string;
}
export interface PermissionRulesDoc {
  version: 1;
  defaults?: Partial<Record<'file_read' | 'file_write' | 'external_directory' | 'command' | 'network' | 'open_external', PermissionEffect>>;
  rules: PermissionRule[];
}
export type HardForbiddenKind = 'credential' | 'system' | 'project_rules';
export interface HardForbiddenHit { kind: HardForbiddenKind; path: string }
```

```ts
// sandbox/permissions/protocol.ts（零依赖，只 import type）
export const PERMISSION_REQUEST_TYPE = 'permission:request';
export const PERMISSION_RESULT_TYPE = 'permission:result';
export const PERMISSION_WAIT_MS = 600_000;
export const PERMISSION_SCOPES: readonly PermissionScope[] = ['once', 'session', 'workspace', 'forever'];
export interface PermissionChildRequest {
  type: typeof PERMISSION_REQUEST_TYPE; requestId: string; streamSessionId: string;
  workspaceId?: string; toolName: string; command?: string; resource: PermissionResourceView;
}
export type PermissionDecision =
  | { kind: 'allow'; scope: PermissionScope; allows: PermissionPathAllow[] }
  | { kind: 'deny'; reason: 'denied' | 'timeout' | 'readonly' | 'hard' | 'no-window' | 'invalid' | 'runtime-exit' | 'error'; message: string; hard?: boolean };
export interface PermissionChildResult { type: typeof PERMISSION_RESULT_TYPE; requestId: string; decision: PermissionDecision }
export function normalizePermissionDecision(raw: unknown): PermissionDecision | null;
export function normalizePermissionChildRequest(raw: unknown): PermissionChildRequest | null;
export function isPermissionScope(v: unknown): v is PermissionScope;
```

```ts
// sandbox/permissions/hard-boundaries.ts（零依赖叶子；policy.ts re-export 旧名）
export const HARD_SYSTEM_WRITE_DIRS_DARWIN: readonly string[]; // 原 FULL_DISK_WRITE_DENY_DARWIN
export const HARD_SYSTEM_WRITE_DIRS_LINUX: readonly string[];  // 原 FULL_DISK_WRITE_DENY_LINUX
export const HARD_SYSTEM_WRITE_REALLOW = '/usr/local';
export function nfcIfDarwin(s: string): string;
export function foldForCompare(s: string, platform?: NodeJS.Platform): string;
export function hardCredentialPaths(home: string): string[];
export function isHardForbiddenPath(canonical: string, op: 'read' | 'write', ctx: { home: string; workspaceDir?: string; platform?: NodeJS.Platform }): HardForbiddenHit | null;

// sandbox/permissions/protected-configs.ts
export interface ProtectedConfigEntry { path: string; match: 'exact' | 'subtree' }
export function autostartProtectedPaths(home: string): string[]; // 原 22 条顺序不变
export function autostartProtectedAncestorDirs(home: string): string[];
export function protectedConfigEntries(home: string, workspaceProtectedPaths?: string[]): ProtectedConfigEntry[];
export function isProtectedConfigPath(canonical: string, home: string, workspaceProtectedPaths?: string[]): boolean;
export function resolveWorkspaceGitProtectedPaths(workspaceDir: string): string[]; // hooks 目录 / config 文件 / core.hooksPath 目标；非 git 仓 []
```

- [ ] **Step 1: 写失败测试**

- `hard-boundaries.test.ts`：临时 home 构造 H1（`.ssh` 读 / 写、`.netrc` 文件、非 darwin 无 `Library/Keychains`）；H2（`/System`、`/usr`、`/etc` 写命中；`/usr/local` 与子路径不命中；`~/Library` 不命中；读不命中）与 darwin / linux 清单；H4（`<workspaceDir>/.momo` 子树及自身写命中 `project_rules`，读不命中）；大小写折叠（darwin `/SYSTEM/X` 命中）与 NFD 家目录 NFC 归一后命中 `.ssh`。
- `protected-configs.test.ts`：22 条顺序逐条断言、祖先 4 条不变；`protectedConfigEntries` 包含 22 + `~/.gitconfig`（exact）+ workspaceProtected（目录 subtree / 文件 exact）；`resolveWorkspaceGitProtectedPaths` 在临时普通 git 仓、`.git` 文件 worktree / submodule、`git config core.hooksPath custom-hooks` 三种形态返回真实 hooks 目录与 config 文件；非 git 目录返回 `[]`。
- `protocol.test.ts`：通道名 / `PERMISSION_WAIT_MS` / scopes 顺序锁定；`normalizePermissionDecision` 拒绝 null / 缺字段 / 非法 reason / 非法 scope，接受合法 allow 带 allows；`normalizePermissionChildRequest` 拒绝空 requestId / 非字符串 streamSessionId、接受缺省 workspaceId。
- `leaf-lock.test.ts`：源码读取断言四个叶子的 import 不含 `'electron'`、`../storage/`、`runtime-` 等重模块（照 `tests/agent/member-model.test.ts`）。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox/permissions/hard-boundaries.test.ts tests/sandbox/permissions/protected-configs.test.ts tests/sandbox/permissions/protocol.test.ts tests/sandbox/permissions/leaf-lock.test.ts
```
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现叶子**

- `hard-boundaries.ts`：路径先 `realpath` 优先 / `resolve` 兜底，再 `foldForCompare`；H1 等于或在条目下（读写都查）；H2 写且等于 / 在系统目录下，`/usr/local` 精确或子树免拒；H4 写且等于 / 在 `<realpath(workspaceDir)>/.momo` 子树下。
- `protected-configs.ts`：持有 22 条（顺序同现行 `policy.ts`）、祖先派生、`protectedConfigEntries`（22 中目录类 subtree、文件类 exact；`~/.gitconfig` exact；workspaceProtected：`config` 类 exact、hooks / 目录 subtree）；`resolveWorkspaceGitProtectedPaths` 用 `spawnSync('git', ['-C', workspaceDir, 'rev-parse', '--git-path', 'hooks'])` 与 `--git-path config`，相对路径按 `workspaceDir` resolve、绝对原样、`realpath` / resolve 归一、timeout 1000ms、失败返回 `[]`。
- `policy.ts`：从叶子 import 并 re-export `autostartProtectedPaths`、`autostartProtectedAncestorDirs`、`nfcIfDarwin`、`sensitiveCandidates`（委托 `hardCredentialPaths`）、`FULL_DISK_WRITE_DENY_DARWIN` / `_LINUX` / `FULL_DISK_WRITE_REALLOW`（别名导出，不重复数组）；`isProtectedWritePath` 改用 `protectedConfigEntries`（不含 workspace 级）；现有 `policy.test.ts` 保持绿。
- `protocol.ts`：规范化守卫按接口；只接受枚举合法值，`allows` 每项 `{path:string, match:'exact'|'subtree'}`，未知字段忽略、缺可选字段接受、不 throw。
- `types.ts`：纯类型导出，无运行期副作用。

- [ ] **Step 4: 跑测试变绿 + 既有 policy 回归**

```bash
node scripts/test.mjs tests/sandbox/permissions/hard-boundaries.test.ts tests/sandbox/permissions/protected-configs.test.ts tests/sandbox/permissions/protocol.test.ts tests/sandbox/permissions/leaf-lock.test.ts tests/sandbox/policy.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/permissions electron/src/main/sandbox/policy.ts electron/tests/sandbox/permissions
git commit -m "feat(sandbox): 权限核心叶子——硬边界/受保护配置/协议与类型（Phase 1）"
```

---

### Task 5: 规则求值 + 权限存储 + 旧键一次性迁移 + 清理接线

**Files:**
- Create: `electron/src/main/sandbox/permissions/rules.ts`
- Create: `electron/src/main/sandbox/permissions/store.ts`
- Create: `electron/src/main/sandbox/permissions/presets.ts`
- Modify: `electron/src/main/sandbox/write-grant.ts`（旧 API 适配新 store + 清理新键 + hook）
- Modify: `electron/src/main/sandbox/open-grant.ts`（旧 API 适配新 store）
- Modify: `electron/src/main/sandbox/open-state.ts`（加 `workspaceId?`，按规则 / 会话 / 工作空间 / 迁移后用户规则求值）
- Modify: `electron/src/main/settings/crud.ts`（`GlobalSettings.permissionMode?: 'read-only' | 'workspace' | 'broad'`）
- Test: `electron/tests/sandbox/permissions/rules.test.ts`
- Test: `electron/tests/sandbox/permissions/presets.test.ts`
- Test: `electron/tests/sandbox/permissions/store-migration.test.ts`
- Test: `electron/tests/sandbox/permissions/cleanup.test.ts`
- Test (modify): `electron/tests/sandbox/write-grant.test.ts`、`open-grant.test.ts`、`open-external.test.ts`（夹具）

**Interfaces:**
- Consumes: Task 4 的 `types.ts` / `hard-boundaries.ts` / `protected-configs.ts`。
- Produces:

```ts
// sandbox/permissions/presets.ts
export function presetDefaults(preset: PermissionPreset): Record<PermissionResourceKind, PermissionEffect>;
export function normalizePermissionMode(raw: unknown): 'read-only' | 'workspace' | 'broad';

// sandbox/permissions/rules.ts
export interface PermissionEvalInput {
  resource: PermissionResource;
  preset: PermissionPreset;
  readonly?: boolean;
  networkDefault?: 'allow' | 'deny';
  sessionGrants?: PermissionGrant[];
  workspaceGrants?: PermissionGrant[];
  onceGrants?: PermissionGrant[];
  userRules?: PermissionRulesDoc;
  projectRules?: { trusted: boolean; doc: PermissionRulesDoc };
  home: string;
  workspaceDir?: string;
  workspaceProtectedPaths?: string[];
  platform?: NodeJS.Platform;
}
export interface PermissionEvalResult {
  effect: PermissionEffect;
  reason: 'hard' | 'deny' | 'allow' | 'ask' | 'default';
  hard?: HardForbiddenHit;
  matchedRule?: PermissionRule;
}
export function evaluatePermission(input: PermissionEvalInput): PermissionEvalResult;
export function permissionRuleMatches(rule: PermissionRule, resource: PermissionResource, ctx: { home: string; workspaceDir?: string; platform?: NodeJS.Platform }): boolean;

// sandbox/permissions/store.ts（主进程，使用 getDb）
export const KV_USER_RULES = 'permission_rules_user_v1';
export const KV_LEGACY_MIGRATED = 'permission_legacy_migrated_v1';
export function grantSessionKey(id: string): string;     // permission_grant_session_<id>
export function grantWorkspaceKey(id: string): string;   // permission_grant_workspace_<id>
export function projectTrustKey(id: string): string;     // permission_project_trust_<id>
export function ensureLegacyPermissionMigration(): void;
export function getPermissionMode(): 'read-only' | 'workspace' | 'broad';
export function readUserRulesDoc(): PermissionRulesDoc;
export function appendUserRule(rule: PermissionRule): void;
export function removeUserRuleById(id: string): boolean;
export function listSessionGrants(sessionId: string): PermissionGrant[];
export function listWorkspaceGrants(workspaceId: string): PermissionGrant[];
export function addPermissionGrant(scope: 'session' | 'workspace', key: string, grant: Omit<PermissionGrant, 'id' | 'createdAt'>): PermissionGrant;
export function revokePermissionGrant(scope: 'session' | 'workspace', key: string, grantId: string): boolean;
export function listAllPermissionGrants(): { sessions: Array<{ sessionId: string; grants: PermissionGrant[] }>; workspaces: Array<{ workspaceId: string; grants: PermissionGrant[] }>; rules: PermissionRule[] };
export function setPermissionSessionCleanupHook(fn: ((sessionId: string) => void) | null): void;
export function clearPermissionSessionData(sessionId: string): void;
export function clearPermissionWorkspaceData(workspaceId: string): void;
```

- [ ] **Step 1: 写失败测试**

- `rules.test.ts`：
  * 优先级：hard（H1 读、H2 写、H4 写）→ `deny/hard` 即使有 allow 规则 / grant；explicit deny 压 allow；explicit allow（含 session / workspace / once grant 或用户规则 allow）压 explicit ask（`git push` ask 规则 + 审批生成的 allow 前缀断言 allow）；ask 压默认；无命中走默认。
  * 项目规则未信任：allow 忽略、deny/ask 生效；受信任 allow 生效；`defaults` 合并（预设 → 用户覆盖 → 项目只收紧：项目 allow 相对 deny 忽略，项目 deny 相对 allow 生效）；`full-allow` 只把 ask 降 allow、deny 保留；`readonly` 时 ask 视作 deny。
  * 路径匹配：file 规则默认 exact、`match:'subtree'`、`**` glob、`~` 展开、项目相对路径按 workspaceDir；NFC / darwin 大小写折叠；规则 path 为 canonical 绝对路径与 `~` 均可匹配受保护路径。
  * 默认值需路径感知：给出 `workspaceDir` / `home` / `workspaceProtectedPaths` 时——`file_write` 在 workspace 内普通路径：workspace preset allow；workspace 外普通路径：workspace preset ask、broad allow、read-only deny；受保护条目（`~/.zshrc`、`.git/hooks`、`.git/config`、`~/.gitconfig`）：workspace / broad 默认 ask、read-only deny、full-allow allow；`full-allow` 下显式 deny 仍 deny。`external_directory` / `open_external` / `command` / `network` / `file_read` 默认按设计 §9.1 表（`networkDefault` 缺省 workspace / broad allow、read-only deny）。
  * 资源匹配：`open_external`；命令前缀词边界（`git push` 命中 `git push origin`，不命中 `git pushx`）；域名 dot 边界；`external_directory` 子树。
- `presets.test.ts`：四预设每个资源默认值与设计 §9.1 表逐格断言；`normalizePermissionMode` 非法值 / `full-allow` 回落 `workspace`。
- `store-migration.test.ts`（用隔离 DB，照 `write-grant.test.ts` 夹具）：
  * 预置旧 session / workspace 写授权键、旧 open session `'1'`、旧 `sandboxOpenExternalPolicy='always'`、旧 `sandboxWritePolicy='full-disk'`；`ensureLegacyPermissionMigration()` 后新键含全部 grant、用户规则含 `{type:'open_external', effect:'allow'}`、`getPermissionMode()==='broad'`，旧键仍在。
  * `permission_legacy_migrated_v1='1'` 已写；再写旧键后 `ensureLegacyPermissionMigration()` 幂等且新读不含该旧键（停止读旧）；**撤销迁移来的 session grant 后 `listSessionGrants` / `getGrantedDirs` 不再包含它，旧键仍在**。
  * 迁移写失败（关闭 DB / 只读库模拟）不置标记不抛；恢复后重跑成功；标记缺失时旧值参与读取。
  * 模式映射：旧 `sandboxWritePolicy` confined / 缺失 → workspace、full-disk → broad；新 `permissionMode` 合法值优先；非法回落 workspace。
- `cleanup.test.ts`：`clearSessionGrants(id)` 删旧键 + 新会话键 + 调 cleanup hook；`clearWorkspaceGrants(id)` 清新旧 workspace 键 + trust 键；其他 session / workspace 不受影响。
- 更新 `write-grant.test.ts` / `open-grant.test.ts` / `open-external.test.ts` 夹具断言新键与撤销语义。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox/permissions/rules.test.ts tests/sandbox/permissions/presets.test.ts tests/sandbox/permissions/store-migration.test.ts tests/sandbox/permissions/cleanup.test.ts
```
Expected: FAIL（模块不存在 / 旧函数未适配）。

- [ ] **Step 3: 实现 rules / presets / store 与旧 API 适配**

- `rules.ts`：纯函数无 fs 写副作用；按 `hard > deny > allow > ask > 默认`；路径目标 canonical（`fs.realpathSync` 优先 / `path.resolve` 兜底）再 `foldForCompare`；规则 `~` 按 home、项目相对路径按 workspaceDir；hard 命中直接 deny 不进入规则匹配；`readonly` 时 ask 降为 deny；默认值按 `preset` + 资源类型 + 路径位置 + `protectedConfigEntries(home, workspaceProtectedPaths)` 判定（见 Step 1 断言）；`full-allow` 把 ask 降 allow、deny 保留。
- `presets.ts`：按设计 §9.1 矩阵填表；`normalizePermissionMode` 只接受 `read-only | workspace | broad`，非法 / `full-allow` 回落 `workspace`。
- `store.ts`：
  * KV 键 / JSON 形状按接口；损坏行按空并 warn。
  * `ensureLegacyPermissionMigration` 严格按设计 §12.2：读旧键 / 旧字段 → 合并写新 store（会话 / 工作空间 grant、用户规则 open_external allow、去重；不删旧键）→ 全部成功后写 `KV_LEGACY_MIGRATED='1'`；异常 warn 且不置标记不抛。
  * `getPermissionMode` 读 `global_settings.permissionMode` 合法透传，否则 `sandboxWritePolicy` 映射（full-disk→broad，其余→workspace）。
  * `listSessionGrants` / `listWorkspaceGrants` 确保迁移后只读新键；`addPermissionGrant` 生成 `id=randomUUID()` / `createdAt=ISO` 并 upsert JSON 数组；`revokePermissionGrant` 按 id 删除；`listAllPermissionGrants` 扫 `kv_store` 前缀（按 `updated_at` 倒序 / 同刻 key 升序）；`appendUserRule` 读 doc、给规则补 `id=randomUUID()`、写回；`removeUserRuleById` 过滤。
  * `setPermissionSessionCleanupHook`；`clearPermissionSessionData` 删 `grantSessionKey` + 调 hook；`clearPermissionWorkspaceData` 删 `grantWorkspaceKey` + `projectTrustKey`。
  * 旧 `write-grant.ts`：`grantWriteDirs(scope,key,dirs)` 归一后转 `{resource:{kind:'file_write', path: dir}, match:'subtree', display: dir}` grant；`getGrantedDirs` 合并新 session / workspace 的 `file_write` path（去重）；`listWorkspaceGrants` / `revokeWriteDir` 映射新 store；`clearSessionGrants` 调 `clearPermissionSessionData` + 删旧 session key + 旧 open session key；`clearWorkspaceGrants` 调 `clearPermissionWorkspaceData` + 删旧 ws key；`__clearWriteGrantsForTest` 清全新旧键。
  * 旧 `open-grant.ts`：`isSessionOpenGranted` 查新 store session open_external grant（迁移标记缺失时同时认旧键 `'1'`）；`grantSessionOpen` 只写新 store 的 session open_external grant（去重，不再写旧键；迁移标记缺失时新读也命中新键）；`clearSessionOpenGrant` 删对应 grant 并删旧键；`listSessionOpenGrants` 从新 store 筛 open_external grant 返回 `{sessionId, grantedAt}`（同会话取最早，去重）。
  * `open-state.ts`：`isOpenExternalAllowed(sessionId, workspaceId = null)` 经 `evaluatePermission({resource:{kind:'open_external'}, preset:getPermissionMode(), sessionGrants, workspaceGrants, userRules: readUserRulesDoc(), home, workspaceDir?})` 求值 → `effect==='allow'`；迁移后旧 `sandboxOpenExternalPolicy='always'` 已写成用户规则（迁移标记缺失时兼容把它当作 allow）。签名保留旧调用第二参可选。
- **旧 API 保留调用形状**，旧测试只按新键 / 撤销语义更新。

- [ ] **Step 4: 跑测试变绿**

```bash
node scripts/test.mjs tests/sandbox/permissions/rules.test.ts tests/sandbox/permissions/presets.test.ts tests/sandbox/permissions/store-migration.test.ts tests/sandbox/permissions/cleanup.test.ts tests/sandbox/write-grant.test.ts tests/sandbox/open-grant.test.ts tests/sandbox/open-external.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/permissions electron/src/main/sandbox/write-grant.ts electron/src/main/sandbox/open-grant.ts electron/src/main/sandbox/open-state.ts electron/src/main/settings/crud.ts electron/tests/sandbox
git commit -m "feat(sandbox): 权限规则求值、统一存储与旧键一次性迁移（Phase 1）"
```

---

### Task 6: macOS 策略 / profile 固定顺序 + 受保护配置可审批 + H4 / 祖先 / 硬边界

**Files:**
- Modify: `electron/src/main/sandbox/types.ts`
- Modify: `electron/src/main/sandbox/policy.ts`
- Modify: `electron/src/main/sandbox/macos.ts`
- Modify: `electron/src/main/sandbox/index.ts`
- Modify: `electron/src/main/sandbox/network-trust.ts`
- Modify: `electron/src/main/agent/tools/net-trust-bridge.ts`
- Modify: `electron/src/main/agent/tools/shell-background.ts`（`prepareShellSpawn` 透传新 opts）
- Test: `electron/tests/sandbox/macos.test.ts`
- Test: `electron/tests/sandbox/policy.test.ts`
- Test: `electron/tests/sandbox/seatbelt-behavior.darwin.test.ts`
- Test: `electron/tests/sandbox/network-trust.test.ts`
- Test: `electron/tests/sandbox/resolve-spawn.test.ts`

**Interfaces:**
- Consumes: Task 1 `ANCESTOR_DENY_MODE` / `HARD_OPERATION_DENIES`；Task 4 `hardCredentialPaths` / `protectedConfigEntries` / `resolveWorkspaceGitProtectedPaths`；Task 5 store grants。
- Produces:

```ts
// sandbox/types.ts
export interface PolicyProtectionOptions {
  protectedAllowPaths?: PermissionPathAllow[];
  workspaceProtectedPaths?: string[];
  hardOperationDenies?: { sysctlWrite: boolean; machPrivTaskPort: boolean };
  ancestorMode?: 'structural' | 'literal';
}
export interface ShellSandboxPolicy {
  workspaceDir: string; homeDir: string; tmpDir: string; sensitiveDirs: string[];
  protectedConfigPaths: string[];          // 22 + ~/.gitconfig + workspaceProtectedPaths
  protectedConfigAllowPaths: PermissionPathAllow[];
  projectRulesDir: string;                 // <realpath(workspaceDir)>/.momo
  protectedWriteAncestorDirs: string[];    // 4 个祖先
  ancestorMode: 'structural' | 'literal';
  hardOperationDenies: { sysctlWrite: boolean; machPrivTaskPort: boolean };
  networkEnabled: boolean; extraWriteDirs: string[];
  writeScope: SandboxWritePolicy; allowOpenExternal: boolean;
}
export function buildPolicy(
  workspaceDir: string, networkEnabled: boolean, extraWriteDirs?: string[],
  writeScope?: SandboxWritePolicy, allowOpenExternal?: boolean, protection?: PolicyProtectionOptions,
): ShellSandboxPolicy;
```

`resolveShellSpawn` opts 加 `protectedAllowPaths?`、`workspaceProtectedPaths?`；`resolveSandboxedSpawn` 用 `resolveWorkspaceGitProtectedPaths` 保护工作空间 git 配置（无会话 grant 的受保护 allow）。`EffectiveNetworkDecision` 加 `protectedAllowPaths?: PermissionPathAllow[]`、`workspaceProtectedPaths?: string[]`（缺省 `[]`，脏值丢弃）。

- [ ] **Step 1: 写失败测试**

- `macos.test.ts`：
  * 固定顺序：构造全要素 policy，断言行序严格按设计 §6.2 14 段——`(allow default)` 首；一般写 allow 后才是受保护配置 deny，再受保护 allow（exact→`literal`，subtree→`subpath`）；H2 系统目录 deny 在所有 allow 之后；`/usr/local` re-allow 紧跟 H2；H1 凭据读写 deny 在硬边界段；H4 `.momo` `subpath` deny + 自身 literal/结构性 deny 在 H1 后；祖先 deny 在 H4 后；hard operation deny 按字段；`deny signal` → 三目标 allow → `deny appleevent-send` → 三条 mach-lookup → `(deny network*)` 最后。
  * 原则锁更新：`(allow ` 行只允许 §6.2 白名单形态（`allow default`、写域 / 设备放行、一般 / 受保护 `allow file-write*`、`/usr/local`、信号三目标、网络例外）；断言 `/usr` deny 行在任意 allow 之后。
  * `ancestorMode`：`structural` 输出 Task 1 确认的操作名集合，`literal` 输出 `(deny file-write* (literal ...))`。
- `policy.test.ts`：`sensitiveDirs` 为存在过滤后的 `hardCredentialPaths`；`protectedConfigPaths` 含 22 + `.gitconfig` + workspaceProtected 且不过滤存在；`protectedConfigAllowPaths` 透传；`projectRulesDir` 为 realpath workspace + `/.momo`；同步锁按新受保护清单更新；H4 不在 `isProtectedConfigPath` 中（属于硬边界）。
- `seatbelt-behavior.darwin.test.ts`（真内核，临时 HOME）：
  * 未批准：写 `~/.zshrc`、`~/.gitconfig`、`LaunchAgents/x` 被拒；读 `~/.ssh` 被拒；写 `.momo/permissions.json`、删除或改名 `.momo` 被拒；写 `/usr` 被拒；workspaceProtected 传 `.git/hooks` / `.git/config` 时写 `pre-commit` / config 被拒，写 `.git/index` 可；读敏感目录被拒。
  * 批准：`protectedAllowPaths` 含 `~/.zshrc` exact 时写 `.zshrc` 成功、写 `~/other` 在 confined 仍拒；含 `.git/hooks` subtree 时写 `pre-commit` 成功、写 `.git/config` 仍拒；两侧都含时都成功；extraWriteDirs 含 home 或 `/` 时 H1 读写、H2 `/usr` 写、H4 `.momo` 写仍拒。
  * 祖先：`structural` 时 `touch ~` / `chmod ~` / `xattr ~` / `rsync -a src/ ~/` / tar `./` 到家 / `cp -Rp src/. ~/` 成功，rename 落位攻击仍失败；`literal` 回退继承旧行为并在测试注释标明已知限制。
  * hardOperationDenies 按 Task 1 结果覆盖（若通过加常用命令冒烟通过）。
- `network-trust.test.ts`：`handleNetTrustOp effective` 从 session / workspace `file_write` grant / 用户规则筛出命中受保护条目的 `protectedAllowPaths`（保持 match；`extraDirs` 不再重复包含这些受保护条目路径）；`workspaceProtectedPaths` 来自工作空间 `resolveWorkspaceGitProtectedPaths`；新字段缺失子进程归一为 `[]`；旧字段保留。
- `resolve-spawn.test.ts` / `shell-background` 相关夹具按新 `buildPolicy` 字段更新。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox/macos.test.ts tests/sandbox/policy.test.ts tests/sandbox/seatbelt-behavior.darwin.test.ts tests/sandbox/network-trust.test.ts tests/sandbox/resolve-spawn.test.ts
```
Expected: FAIL。

- [ ] **Step 3: 实现 policy / types / macos / index / 桥**

- `types.ts` 按接口更新（旧 `protectedWritePaths` 改名 `protectedConfigPaths`，Linux 不消费新字段）。
- `policy.ts` 组装字段；`ancestorMode` / `hardOperationDenies` 默认用 Task 1 决策常量；`buildPolicy` 接受入参覆盖（测试用）。
- `macos.ts` 严格按 §6.2 段序渲染：受保护 allow exact→literal / subtree→subpath；H2 两种写域都渲染；`/usr/local` 紧跟 H2；H1 写 deny 也位于硬边界段（full-disk 必需；confined 已全拒但照渲染）；H4 `.momo` `(deny file-write* (subpath "<projectRulesDir>"))` + 目录自身结构性 deny（按 Task 1 操作名；`literal` 回退用 `(deny file-write* (literal ...))` 兜底）；祖先按 `ancestorMode`；hard operation deny 按字段；网络段目前保持现行为（`networkEnabled=false` 时 `(deny network*)` 最后）。
- `index.ts`：`resolveShellSpawn` 传 `protection`；`resolveSandboxedSpawn` 调 `resolveWorkspaceGitProtectedPaths(workspaceDir)` 传 `workspaceProtectedPaths`（无 protected allow）。
- `network-trust.ts`：解析 `sessionId` / `workspaceId` → workspaceDir（`getSession` / `getWorkspace`）；收集 session / workspace `file_write` grants + 用户规则 allow 路径匹配 `protectedConfigEntries` 得 `protectedAllowPaths`；`extraDirs` 用 `getGrantedDirs` 去掉被归入 protectedAllow 的路径；`workspaceProtectedPaths = resolveWorkspaceGitProtectedPaths(workspaceDir)`；payload 保留旧字段。`net-trust-bridge.ts` 规范化新字段。
- `shell-background.ts` 把新字段传 `resolveShellSpawn` opts。

- [ ] **Step 4: 跑测试变绿 + 回归**

```bash
node scripts/test.mjs tests/sandbox/macos.test.ts tests/sandbox/policy.test.ts tests/sandbox/seatbelt-behavior.darwin.test.ts tests/sandbox/network-trust.test.ts tests/sandbox/resolve-spawn.test.ts tests/sandbox/shell-sandbox-wiring.test.ts tests/agent/tools/shell-net-trust.test.ts
```
Expected: PASS（`seatbelt-behavior` 等环境级探针偶红按 AGENTS 陷阱判别并记录，不改无关测试）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox electron/src/main/agent/tools/net-trust-bridge.ts electron/src/main/agent/tools/shell-background.ts electron/tests
git commit -m "feat(sandbox): 固定顺序 seatbelt profile、受保护配置可审批与硬边界收口（Phase 1）"
```

---

### Task 7: 权限服务 PermissionService + 子进程桥 + human_requests / IPC 接线

**Files:**
- Create: `electron/src/main/sandbox/permissions/service.ts`
- Create: `electron/src/main/sandbox/permissions/gate-rows.ts`（tool_gate 行插入与 sinks 单点）
- Create: `electron/src/main/sandbox/permissions/readonly.ts`（只读判定；`write-blocked-emit.ts` re-export 保旧 import）
- Create: `electron/src/main/agent/tools/permission-bridge.ts`
- Modify: `electron/src/main/sandbox/write-blocked-emit.ts`（legacy 行 / 回退 / `handleToolGateAnswer` legacy；pending 查询包装委托 service 或保留兼容导出）
- Modify: `electron/src/main/agent/runtime-entry.ts`（子进程消息加 `PERMISSION_RESULT_TYPE`）
- Modify: `electron/src/main/agent/runtime-spawner.ts`（`PERMISSION_REQUEST_TYPE` 路由 service；runtime 退出清 pending）
- Modify: `electron/src/main/sandbox/ipc.handlers.ts`（`permissions:*` 注册；旧写授权 IPC 的 pending 处理走 service；`setToolGateHandler` 分发）
- Modify: `electron/src/main/ipc/index.ts`（调 `registerPermissionIpc()`）
- Modify: `electron/src/main/task/human-answer-shared.ts`（`HumanAnswerInput.scope?: PermissionScope`）
- Modify: `electron/src/main/hub/delegation-ports.ts`、`hub/index.ts`、`hub/delegation-answer.ts`（pending / 授权 / 清理走 service / 新 store；approve 默认 session）
- Test: `electron/tests/sandbox/permissions/service.test.ts`
- Test: `electron/tests/agent/tools/permission-bridge.test.ts`
- Test (modify): `electron/tests/sandbox/write-blocked-emit.test.ts`、`ipc.handlers.test.ts`、`deny-write-ipc.test.ts`、`tests/hub/delegation-ports.test.ts`、`delegation-answer.test.ts`

**Interfaces:**
- Consumes: Task 4 protocol/types；Task 5 store / rules / presets / `getPermissionMode` / cleanup hook；`resolveStreamOwner`、`getSession`、`getWorkspace`、human_requests repo。
- Produces:

```ts
// sandbox/permissions/service.ts（主进程）
export interface PermissionAskInput {
  requestId: string; streamSessionId: string; workspaceId?: string; childKey: string;
  toolName: string; command?: string; resource: PermissionResourceView;
}
export interface PermissionPendingView {
  kind: 'tool_gate' | 'open_external';
  requestId: string; humanRequestId?: string; sessionId: string | null; workspaceId: string | null;
  streamSessionId: string; toolName: string; resource: PermissionResourceView;
  scopes: PermissionScope[]; childKey?: string; createdAt: number;
}
export function handleChildPermissionRequest(
  msg: unknown, ctx: { childKey: string; workspaceId: string; agentName: string | null },
  send: (payload: unknown) => void,
): Promise<boolean>;
export async function requestPermission(input: PermissionAskInput): Promise<PermissionDecision>;
export function resolvePermissionToolGate(rowId: string, answer: { decision?: string; scope?: PermissionScope; text?: string; reason?: string }): boolean;
export function resolvePendingByChildExit(childKey: string): void;
export function listPendingPermissions(sessionId?: string): PermissionPendingView[];
export function hasPendingPermissionForStream(streamSessionId: string): boolean;
export function clearPendingPermissionOnGrant(scope: 'session' | 'workspace', key: string, dirs: string[]): void;
export function clearPendingPermissionOnDeny(sessionId: string | null, dirs: string[]): void;
export function registerPermissionIpc(): void; // permissions:listGrants / permissions:revokeGrant
export function __resetPermissionServiceForTest(): void;
```

```ts
// agent/tools/permission-bridge.ts（零 electron，process.send 往返）
export function requestPermission(input: Omit<PermissionChildRequest, 'type'>, signal?: AbortSignal): Promise<PermissionDecision>;
export function handlePermissionResult(msg: unknown): void;
export function __resetPermissionBridgeForTest(): void;
export function __setPermissionRequesterForTest(fn: ((input: PermissionChildRequest, signal?: AbortSignal) => Promise<PermissionDecision>) | null): void; // 测试注入
```

`permissions:listGrants` 返回 `PermissionGrantsListing`（见 Task 11 类型定义）；`permissions:revokeGrant` 接 `{scope:'session'|'workspace', key:string, grantId:string}`（载荷校验同旧 revokeWrite；非法抛中文）。

- [ ] **Step 1: 写失败测试**

- `permission-bridge.test.ts`（照 `open-external-bridge.test.ts` 替身形态）：正常 request/result resolves；超时（fake timers，`PERMISSION_WAIT_MS + 30_000`）reject 中文；abort 清 pending reject `AbortError`；`process.send` 缺失 reject 中文；畸形 result reject；未知 requestId 忽略；`__reset` 清计数。
- `service.test.ts`（隔离 DB + fake window / send / 行仓库，照 `open-external.test.ts` 手法）：
  * `requestPermission` 对 `file_write` 资源创建 pending 并插 `human_requests(kind='tool_gate')` 行：payload 同时含旧 `toolGate`（`toolName` / `command` / `dirs` 取 display）与 `permission`（`requestId` / `resource` / `scopes` / `expiresAt` / `version:1`）；pending scopes = once + forever +（sessionId 可解则 session）+（workspaceId 有则 workspace）；会话解析经 `resolveStreamOwner`，workspace 以 spawn ctx 为准。
  * 求值：目标命中硬边界 → `deny reason hard`，**不插行不弹卡**；命中规则 / grant 已 allow → `allow` 带 `allows=targets`（不插行）；受保护 / 外部默认 ask → 插行 pending；`isReadonlySession` → `deny readonly` 不弹卡不插行；多个 target 任一 hard → 整请求 deny；任一 ask → 进入卡片（targets 全列）；显式 deny 规则 → deny 不弹卡。
  * 四粒度结算：模拟 `resolvePermissionToolGate(rowId, {decision:'approve', scope})`：
    - `once`：回 `{kind:'allow', scope:'once', allows: targets}`，新 store 无 grant / 用户规则无新增，pending 清；
    - `session` / `workspace`：对应 scope grant 新增（resource kind + match + display），allow 返回，pending 清；再次请求同资源直接 allow（不插行）；
    - `forever`：`readUserRulesDoc().rules` 新增 allow 规则（file 规则带 `op:'write'`、`path` canonical、`match` 按 target; `open_external` 由 Task 10 另测），再次请求直接 allow；
    - legacy approve 无 scope 或 `text:'scope:session'` → session；deny → deny 无 grant；超时（fake timers 10min）→ deny timeout、行 `markExpired`、不 grant；`resolvePendingByChildExit` → deny runtime-exit、pending 清、行过期；无窗口 → deny no-window，不插行、不留下 pending / grant。
  * 单飞去重：同 session + 同 resource canonical key 的第二请求复用同一 pending，只插一行，答复后两个请求均收到结果（多 waiter 均收到 `permission:result`，各自 requestId 配对）。
  * 旧 IPC 兼容：`sandbox:grantWrite({scope:'session', key, dirs})` 命中 pending 时以 session scope 结算并回传子进程；`sandbox:denyWrite` 以 deny 结算；`clearPendingOnGrant` / `clearPendingOnDeny` 行为保持；`listPendingWriteBlocked(sessionId)` 返回 `WriteBlockedSignal` 形状（`dirs` = targets display，`command` 等）供 hub；`write-blocked-emit` legacy tool_gate 无 `permission` 字段（含 db-pro）仍走旧 `handleToolGateAnswer`（approve→session grant、db-pro 返回 false）。
  * `permissions:listGrants` / `revokeGrant`：列会话（带 session title）、工作空间（带 name）、用户规则；撤销后求值不再 allow。
- `hub` 测试适配：`applyRunPolicy('readonly')` 清新 session grants（旧键 + 新键）且 pending 不误留；`sessionWaitingProduct` 从 service pending 读到等待与摘要；`delegation-answer` approve 落 session grant、deny 清 pending。
- `write-blocked-emit.test.ts` / `ipc.handlers.test.ts` / `deny-write-ipc.test.ts` 适配（legacy 行为不丢，旧 pending map 由 service 兼容导出替代或保持包装）。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/agent/tools/permission-bridge.test.ts tests/sandbox/permissions/service.test.ts
```
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 service / bridge / 接线**

- `permission-bridge.ts`：照 `open-external-bridge.ts` 结构；`requestId = randomUUID()`、pending Map、`BRIDGE_TIMEOUT_MS = PERMISSION_WAIT_MS + 30_000`、`process.send` 方法调用（不得解构裸调）、abort 清理、`handlePermissionResult` 用 `normalizePermissionDecision` 校验、未知 id 静默、测试替身 `__setPermissionRequesterForTest`。
- `readonly.ts`：把 `readonlySessions` 及 `markSessionReadonly` / `isReadonlySession` / `consumeReadonlyDenied` / `recordReadonlyDenied` / `__pushReadonlyDeniedForTest` 迁入（保持现行为）；`write-blocked-emit.ts` re-export 保证旧 import / 测试路径不变；`setWriteDeniedBroadcaster` 等保留在 write-blocked-emit 或跟随迁移并 re-export。
- `gate-rows.ts`：`insertPermissionRequestRow({ sessionId, requestId, toolName, command, targets, resource, scopes, expiresAt })` 插 human_requests（title / prompt / payloadJson 含 `toolGate` + `permission`、`deadlineAt = Date.now() + PERMISSION_WAIT_MS`、`timeoutPolicy: 'deny_and_wrap'`，去重键同 stream pending），接既有 `toolGateRowSink` / `toolGateHumanSink` 注入 sink（原 sink setter 仍住在 gate-rows 并由 write-blocked-emit re-export，或迁移调用方）。legacy `registerToolGateRequest` 复用同模块。
- `service.ts`：
  * pending Map（requestId → entry：input / sessionId / workspaceId / streamSessionId / scopes / send / timer / humanRequestId / waiters / dedupeKey）+ dedupe Map；`handleChildPermissionRequest` 校验请求、ctx 的 workspaceId / childKey / agentName 为准、解析 owner 归属与标题（异常降级 null，照 open-external safe 包装）。
  * `requestPermission`：`isReadonlySession` → deny readonly；收集 sources（session / workspace grants、用户规则、`getPermissionMode()`、home、workspaceDir、`workspaceProtectedPaths = resolveWorkspaceGitProtectedPaths(workspaceDir)`）；对每个 target 用 `evaluatePermission` 判：hard 优先 → deny hard；任一 deny 规则 → deny；全部 allow → allow `allows=targets`（scope 'once' 仅响应字段）；否则需要审批 → dedupe 检查（同 session + resource kind + targets canonical 排序）→ 新 entry / row / timer；有可用窗口时向全部窗口广播 `sandbox:writeBlocked` legacy 载荷（`dirs` = targets display，供 InFlightPanel waiting 状态与旧 write-grant.store；逐窗口 try/catch），`loadElectronApis()` 惰性取用。
  * 结算 `settle(entry, decision, scope?)`：clear timer、移 pending / dedupe、删挂的 once 表项；向所有 waiter `send({type: PERMISSION_RESULT_TYPE, requestId: waiter.requestId, decision})`；allow 持久 scope 先落 store（session/workspace grant 或用户规则）再构造 decision（`allows = targets.map(canonical/match)`）；once 不写 store；deny / timeout 不发 allow。若来自 human 行答复，行状态由 `answerHuman` 管理，超时自己结算时调 `markExpired(rowId)` 并（若装配）触发 human:changed 推送（接法照 sweeper 的 `emitHumanChanged` 或注册 sink；测试断言行不再 pending）。
  * `resolvePermissionToolGate(rowId, answer)`：查 `human_requests` 行 payload 是否含 `permission` 字段；没有 → 返回 false（交给 legacy `handleToolGateAnswer`）；有 → 找对应 pending（按 payload.permission.requestId 或 entry.humanRequestId）；approve scope 解析：`answer.scope` 合法则用，否则 `answer.text === 'scope:session'` 或缺失 → `'session'`（deny 用 deny）；调 settle；返回 true。`decision` 非 approve/deny → 返回 false（让 answerHuman 兜底，照旧）。
  * `handleToolGateAnswer` 在 `ipc.handlers.ts` 的注册改为 `(rowId, answer) => resolvePermissionToolGate(rowId, answer) || handleToolGateAnswer(rowId, answer)`；`HumanAnswerInput` 透传 `scope`。
  * 超时 timer `PERMISSION_WAIT_MS`（10min）`timer.unref?.()`；`resolvePendingByChildExit(childKey)` 结算该 childKey 全部 pending 为 runtime-exit；`resolveToolGate` 先到先得。
  * 旧 IPC 兼容：`clearPendingPermissionOnGrant(scope,key,dirs)` 找匹配 pending（scope 键 / dirs 与 targets display/canonical 相交）以对应 scope settle；`clearPendingPermissionOnDeny(sessionId, dirs)` 以 deny settle；`listPendingPermissions` 供 hub / 兼容；`hasPendingPermissionForStream` 供 Task 8 回退去重。
  * `registerPermissionIpc`：`permissions:listGrants` 拼 `getSession(id)?.title` / `getWorkspace(id)?.name`；`permissions:revokeGrant` 校验 scope/key/grantId 调 `revokePermissionGrant` 并 logger；`ipcMain.handle` 注册；在 `ipc/index.ts` 调 `registerPermissionIpc()`。
- `runtime-entry.ts`：消息分发加 `else if (m.type === PERMISSION_RESULT_TYPE) handlePermissionResult(msg)`。
- `runtime-spawner.ts`：消息拦截 `PERMISSION_REQUEST_TYPE` → `void handleChildPermissionRequest(m, { childKey: childKeyFor(assignmentId, child), workspaceId: runtimeConfig.workspaceId, agentName: runtimeConfig.botName ?? runtimeConfig.agentUserId }, (mm) => sendMcpResponse(mm as McpBridgeResponse)).catch(warn)`；照 `resolvePendingOpenByChildExit` 的位置在子进程退出 / 通道关闭调用 `resolvePendingByChildExit(childKey)`。
- `hub/delegation-ports.ts` / `hub/index.ts` / `delegation-answer.ts`：`sessionWaitingProduct` 改用 `listPendingPermissions(sessionId)`（summary 取 pending 首项，`who` / `what` 照旧）并保持流门控；`taskAnswerPorts` 的 `listPending` 映射 `listPendingPermissions` → `{dirs}`；`clearGranted` / `clearDenied` 改调 `clearPendingPermissionOnGrant` / `Deny`；approve 仍 `grantWriteDirs('session', ...)` 落新 store；测试更新。
- 写授权旧 IPC（`sandbox:grantWrite` / `denyWrite` / `listWriteGrants` / `revokeWrite`）：`ipc.handlers.ts` 从 `write-grant.ts` 适配函数取列表 / 撤销，pending 清理由 `clearPendingPermissionOnGrant` / `Deny` 替代旧 map；旧 `write-blocked-emit` 的 pending 导出保留兼容签名（委托 service 或维护镜像）。

- [ ] **Step 4: 跑测试变绿 + 回归**

```bash
node scripts/test.mjs tests/agent/tools/permission-bridge.test.ts tests/sandbox/permissions/service.test.ts tests/sandbox/write-blocked-emit.test.ts tests/sandbox/ipc.handlers.test.ts tests/sandbox/deny-write-ipc.test.ts tests/hub/delegation-ports.test.ts tests/hub/delegation-ports-session.test.ts tests/hub/delegation-answer.test.ts tests/hub/delegation-runner.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/permissions electron/src/main/agent/tools/permission-bridge.ts electron/src/main/sandbox/write-blocked-emit.ts electron/src/main/sandbox/ipc.handlers.ts electron/src/main/agent/runtime-entry.ts electron/src/main/agent/runtime-spawner.ts electron/src/main/ipc/index.ts electron/src/main/task/human-answer-shared.ts electron/src/main/hub electron/src/main/sandbox/write-grant.ts electron/tests
git commit -m "feat(sandbox): PermissionService 统一审批服务与子进程权限桥（Phase 1）"
```

---

### Task 8: 拒绝分类器 + bash 门控切到权限桥（D1 修复）

**Files:**
- Create: `electron/src/main/sandbox/permissions/denial-classifier.ts`
- Modify: `electron/src/main/agent/tools/sandbox-write-hint.ts`（新固定提示与委托；提取助手迁入 classifier）
- Modify: `electron/src/main/agent/tools/shell-tools.ts`
- Modify: `electron/src/main/agent/tools/shell-background.ts`
- Modify: `electron/src/main/sandbox/write-blocked-emit.ts`（`inspectEventBatch` / `writeBlockedFromChildMsg` 改用 classifier + pending 去重 + legacy fallback）
- Modify: `electron/src/main/agent/tools/shared/sandboxed-exec.ts`
- Modify: `electron/src/main/agent/tools/write-grant-wait.ts`（只留 `formatWriteDeniedResult` / `formatWriteTimeoutResult`）
- Modify: `electron/src/main/agent/agent-runner.ts` / `runtime-entry.ts`（移除旧 `write-grant-denied` 等待分发）
- Test: `electron/tests/sandbox/permissions/denial-classifier.test.ts`
- Test (modify): `electron/tests/agent/tools/sandbox-write-hint.test.ts`、`shell-tools.test.ts`、`shell-background.test.ts`、`shell-tools-abort.test.ts`、`shell-sandbox-wiring.test.ts`、`shared/sandboxed-exec.test.ts`、`electron/tests/sandbox/write-blocked-emit.test.ts`

**Interfaces:**
- Consumes: Task 6 effective policy / profile；Task 7 `requestPermission` bridge + `hasPendingPermissionForStream`；Task 4 hard / protected；Task 1 祖先模式。
- Produces:

```ts
// sandbox/permissions/denial-classifier.ts（纯函数，零 electron）
export interface DenialContext {
  tag: string; command: string; stderr: string; stdout: string; cwd?: string;
  home: string; workspaceDir?: string; writeScope?: 'confined' | 'full-disk' | 'read-only';
}
export type SandboxDenial =
  | { kind: 'none' }
  | { kind: 'not-write' }
  | { kind: 'hard-forbidden'; target: string; hard: HardForbiddenHit }
  | { kind: 'approvable'; targets: PermissionPathTarget[] };
export function classifySandboxDenial(input: DenialContext): SandboxDenial;
export function extractDenialPaths(command: string, stderr: string, stdout?: string, cwd?: string): string[];
```

`BashRunResult`（shell-background 导出）形态：
```ts
export interface BashRunResult {
  text: string;
  blocked: boolean; // = denial === 'approvable'（兼容旧夹具）
  dirs: string[];    // = targets.map(t => t.canonical)（兼容旧夹具）
  denial: 'none' | 'approvable' | 'hard' | 'not-write';
  targets: PermissionPathTarget[];
}
```
新提示常量（`sandbox-write-hint.ts`）：`WRITE_BLOCKED_HINT`（等待审批）、`HARD_CREDENTIAL_HINT`、`HARD_SYSTEM_HINT`、`HARD_PROJECT_RULES_HINT`、`HARD_GENERIC_HINT`、`NO_APPROVABLE_TARGET_HINT`；删除 `PROTECTED_WRITE_HINT` 或改为硬边界提示别名，更新全部引用。

- [ ] **Step 1: 写失败测试**

- `denial-classifier.test.ts`：
  * 非写（D1）：`seatbelt/net-on` 下 `ps: Operation not permitted`、`kill: (123) - Operation not permitted`、`osascript` Apple Events 拒绝、`Operation not permitted` 但无写语义证据 / 无路径 → `not-write`。
  * 无路径可授权：写拒绝但无可提取路径 / 路径全被系统根拒绝 → 不返回 approvable。
  * 硬边界：`~/.ssh/config`、`/usr/lib/x`、workspace `.momo/permissions.json` 写拒绝 → `hard-forbidden` 含正确 kind（full-disk 同样）。
  * 受保护：`~/.zshrc`、`~/.gitconfig`、`.git/hooks/pre-commit`、`.git/config` 写拒绝 → `approvable`，target 为条目自身（`~/.zshrc`/`.gitconfig` exact、`.git/hooks`/`.git/config` 对应 exact/subtree），绝不归并为 `~` 或 workspace 根。
  * 普通越界：`mkdir /Users/x/newdir: Operation not permitted` 与相对路径（cwd 给工作空间）→ 最近存在目录 subtree；`SYSTEM_ROOT_DENYLIST` 拒绝根；最多 3 条。
  * 签名保留：`Read-only file system`、stdout 中 cargo 错误；Node 形态 `Error: EPERM: operation not permitted, open '<path>'` 不误提 `Error`。
  * 非沙箱 tag（`unsandboxed:*`、`win-powershell`）、`/fdw` full-disk tag 下无新规则 → 不 approvable（full-disk 剩 hard / none）；祖先 structural 模式路径报错不外泄为可授权目标。
- `sandbox-write-hint.test.ts`：委托 classifier 新语义；固定提示文本锁；不再有「自启动位置」不可授权文案。
- `shell-tools.test.ts` 等：
  * 命中 approvable → 调 `requestPermission`（用 `__setPermissionRequesterForTest` fake）；allow 带 `allows` → 重跑（spy `prepareShellSpawn` / `resolveShellSpawn` opts 带该 allow；重跑成功文本）；deny / timeout / readonly → 返回对应文案、不重跑；abort → 抛 `AbortError`；最多 3 轮；`once` allows 不进入下一次调用 effective（fake 验证）。
  * D1 集成：`ps` / `kill -0` 下 `denial='not-write'` → 保留原输出、不调桥、不等待；full-disk tag 不产生孤儿卡请求。
  * 已结束后台命令第一次读取命中 approvable → 调桥，allow 按原形态重启新编号；运行中读取只追加提示；显式后台 / 到点转后台形态保持。
- `write-blocked-emit.test.ts`：`inspectEventBatch` / `writeBlockedFromChildMsg` 用 classifier：D1 / hard 不产生 signal / 行；受保护条目变 approvable（不再被 `protectedOnly` 剔除）；当 `hasPendingPermissionForStream` 为 true 时不重复插行 / 弹卡；legacy 行仍可用。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox/permissions/denial-classifier.test.ts tests/agent/tools/sandbox-write-hint.test.ts tests/agent/tools/shell-tools.test.ts tests/sandbox/write-blocked-emit.test.ts
```
Expected: FAIL。

- [ ] **Step 3: 实现 classifier 与 bash 门控**

- `denial-classifier.ts`：
  * 迁入并复用旧 `extractBlockedPaths` / `UTILITY_ERROR_PATH` / `ERROR_LINE` / `PATH_TOKEN` / `SYSTEM_ROOT_DENYLIST` 逻辑（Node 形态排除保留）。
  * 顺序：仅 `seatbelt/*` / `bwrap/*`（非 `unsandboxed:*`）生效；先判非写 deny 形态（信号 / `ps` / setuid / osascript / 无写线索的 EPERM）→ `not-write`；提取路径后先查 `isHardForbiddenPath`（home / workspaceDir）→ `hard-forbidden`；再按 `protectedConfigEntries(home, resolveWorkspaceGitProtectedPaths(workspaceDir))` 匹配受保护条目 → target 用条目自身与 exact/subtree（不归并 HOME）；普通路径归一最近存在目录（HOME 第一级 / 最近存在目录照旧，但受保护条目已单独处理）；`writeScope==='full-disk'` 时只认 hard / protected，不把普通写拒绝当 approvable；approvable 非空才返回。
  * 导出 `extractDenialPaths`（旧 `extractBlockedPaths` 语义）。
- `sandbox-write-hint.ts`：`detectWriteBlocked` / `splitProtectedWrite` / `decideWriteBlock` / `normalizeGrantDirs` 若保留 export 则全部委托 classifier / 新助手（不再有第二份提取与剔除）；`PROTECTED_WRITE_HINT` 换成硬边界提示；`sandboxed-exec.ts` 用 classifier 输出 hard / no-target 固定提示（无会话上下文不弹卡、不可审批写拒绝附「请与用户协商 / 设置」固定提示）。
- `shell-tools.ts` / `shell-background.ts`：
  * `BashRunResult` 新字段；`bashOnce` close 调 `classifySandboxDenial`（把 plan 的写域 / workspaceDir / tag 带全，必要时 `prepareShellSpawn` 返回写域）；追加对应 hint。
  * `runWriteGate(command, first, ctx, restart)`：`first.denial==='approvable'` 时调 `requestPermission({streamSessionId, workspaceId, toolName:'bash', command, resource:{kind:'file_write', targets:first.targets, command}}, ctx.abortSignal)`；deny → 返回文案（denied / timeout 用既有 format，hard 用固定提示，其余 decision.message），allow → `restart(decision.allows)`；最多 3 轮。
  * `restart(extraAllows)`：前台 `bashOnce(..., { onceAllows })`、显式后台 `spawnExplicitBackground(..., { onceAllows })`、`gateEndedCommand` 对应形态重启；`prepareShellSpawn(command, ctx, onceAllows?)` 将 `onceAllows` 合并进 `protectedAllowPaths` 传 `resolveShellSpawn`（这些 allow 渲染在受保护 deny 之后、硬边界之前，可同时表达受保护条目 exact/subtree 与普通目录 subtree；测试确认 confined 下 once 普通目录写入成功）。
  * `gateEndedCommand` 用 classifier（错误窗口 + command + cwd + workspaceDir + tag）；hard / not-write / none 不进循环只追加 hint；approvable 走 `runWriteGate`。
  * 移除 `writeWaitOverride` / `waitForWriteGrant`；在 `shell-background.ts` 加 `__setPermissionRequesterForTest`（生产默认 `requestPermission`）供 shell 测试注入。
- `write-blocked-emit.ts`：`inspectEventBatch` / `writeBlockedFromChildMsg` 用 classifier（传 tag / command / cwd 可得 / home / workspaceDir）；approvable 时若 `hasPendingPermissionForStream(streamSessionId)` true → 跳过（不重复），否则 legacy 落行 / 登记保留；hard / not-write 不产生信号；旧 `protectedOnly` 概念删除。
- `write-grant-wait.ts`：只留两个 format 文案；删除等待循环 / `notifyWriteGrantDenied` / deniedWaiters；移除 `runtime-entry.ts` / `agent-runner.ts` 的旧 `write-grant-denied` 消息分发与相关测试夹具；`shell-tools` 不再发送 `write-blocked-report`（保留 `writeBlockedFromChildMsg` 只作 legacy 回退）。

- [ ] **Step 4: 跑测试变绿 + 回归**

```bash
node scripts/test.mjs tests/sandbox/permissions/denial-classifier.test.ts tests/agent/tools/sandbox-write-hint.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-background.test.ts tests/agent/tools/shell-tools-abort.test.ts tests/agent/tools/shell-sandbox-wiring.test.ts tests/agent/tools/shell-net-trust.test.ts tests/agent/tools/shared/sandboxed-exec.test.ts tests/sandbox/write-blocked-emit.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/permissions/denial-classifier.ts electron/src/main/agent/tools electron/src/main/sandbox/write-blocked-emit.ts electron/src/main/agent/runtime-entry.ts electron/src/main/agent/agent-runner.ts electron/tests
git commit -m "fix(sandbox): 沙箱拒绝分类器替换签名写检测、bash 门控走权限桥（修 D1）"
```

---

### Task 9: 文件工具权限闸 + WorkspaceFS 硬边界 / 受保护 / .momo + diff

**Files:**
- Create: `electron/src/main/agent/tools/permission-gate.ts`
- Modify: `electron/src/main/files/workspace-fs.ts`
- Modify: `electron/src/main/agent/tools/file-tools.ts`
- Modify: `electron/src/main/agent/tools/apply-patch-tools.ts`
- Modify: `electron/src/main/agent/tools/office-tools.ts`
- Modify: `electron/src/main/agent/tools/write-grant-tool.ts`（替换 / 删除；改全部 import 为 `permission-gate`）
- Modify: `electron/src/main/agent/tools/write-grant-wait.ts`（仅保留 `formatWriteDeniedResult` / `formatWriteTimeoutResult` 文案；gate / shell 引用它）
- Test: `electron/tests/agent/tools/permission-gate.test.ts`
- Test (modify): `electron/tests/files/workspace-fs.test.ts`、`electron/tests/agent/tools/write-grant-file-tools.test.ts`、`apply-patch-tools.test.ts`、`file-tools.test.ts`、`file-tools-cipher.test.ts`、`file-tools-read-gate.test.ts`、`electron/tests/agent/tools/office/office-tools.test.ts`；删除 / 改写 `write-grant-tool.test.ts`、`write-grant-wait.test.ts`（按新 gate 测试替代）

**Interfaces:**
- Consumes: Task 7 `requestPermission` / test override；Task 8 classifier / hints；Task 4 `isHardForbiddenPath` / `isProtectedConfigPath` / `resolveWorkspaceGitProtectedPaths`；Task 6 effective `protectedAllowPaths` / `extraDirs`。
- Produces:

```ts
// files/workspace-fs.ts
export class HardBoundaryError extends Error { readonly hit: HardForbiddenHit; readonly requestedPath: string }
export class ProtectedConfigWriteError extends Error { readonly target: PermissionPathTarget }
export class WorkspaceFS {
  resolveCanonicalPath(relativeOrAbsolutePath: string): string; // 复用 resolveThroughSymlinks + 退化；不抛越界
  setExtraRootDirs(dirs: string[]): void; // 既有
  setPermissionAllows(allows: PermissionPathAllow[]): void; // 替换语义；精确/子树写允许（.git meta 例外与受保护/外部路径准入）
}

// agent/tools/permission-gate.ts
export interface FilePermissionRequest {
  toolName: string;
  targets: Array<{ path: string }>; // 全部 write 目标
  diff?: { text: string; truncated: boolean } | null;
}
export type FilePermissionResult = { allowed: true } | { allowed: false; message: string };
export async function ensureFilePermission(ctx: ToolContext, req: FilePermissionRequest): Promise<FilePermissionResult>;
export function buildWriteFileDiff(previous: string | null, next: string): { text: string; truncated: boolean };
export function buildEditFileDiff(previous: string, oldStr: string, newStr: string): { text: string; truncated: boolean } | null;
export function buildPatchDiff(patchText: string): { text: string; truncated: boolean };
export function formatPermissionDenied(decision: PermissionDecision, targets: PermissionPathTarget[]): string | null;
```

- [ ] **Step 1: 写失败测试**

- `permission-gate.test.ts`（用 fake `requestPermission` 替身或 `__setPermissionRequesterForTest`；临时 workspace 建 `WorkspaceFS`）：
  * 受保护文件 `~/.zshrc`（测试用临时 HOME：设置 `process.env.HOME` 并在 `afterAll` 还原，照 `workspace-fs.test.ts` 的 HOME 重定向做法）：调桥一次，resource `kind:'file_write'`、target canonical、display 原路径、`match:'exact'`、diff 存在（写文件）；allow `allows` → `{allowed:true}`；deny → `{allowed:false, message}` 不执行 op。
  * `.git/hooks/pre-commit` → target `.git/hooks` subtree；`.git/config` exact；gate allow 后设置 `wsFs.setPermissionAllows`，WorkspaceFS 允许写入对应路径；`.git/index` 直接返回 `{allowed:false, message:'禁止操作 .git 目录…'}` **不调桥**（硬非受保护 .git 面）。
  * 硬边界 `~/.ssh/config`、`/usr/bin/x`、workspace `.momo/permissions.json`、`.momo` 自身删改 → 直接拒绝、**不调桥**；即使 extra 根为 home / `/` / workspace 仍拒；WorkspaceFS 直接写同样抛 `HardBoundaryError`。
  * 普通越界 `~/foo/bar.txt`（`~/foo` 存在）→ target 最近存在目录 subtree；allow 返回并设置 allows 后可写；`.git/hooks` 与普通路径同时多目标时一次桥请求全部 targets 去重，一张卡覆盖全部；任一硬边界目标 → 整次拒绝且不调桥；桥 deny → 整次不写。
  * diff：新建 `+` / 覆盖 `-`+`+` / 超 8KB 截断 `truncated:true`；edit_file diff 替换片段；apply_patch patch 文本截断；rm / mv 不传 diff。
  * `write_file` 工具集成：受保护文件经 gate allow 后写入成功；deny 返回文案字符串不抛；`apply_patch` 多文件受保护 / 硬无部分写（真文件未变）。
- `workspace-fs.test.ts` 更新 / 新增：
  * 硬边界读 / 写（含 extra 根覆盖 HOME / `/`）→ `HardBoundaryError`。
  * 受保护路径无 permissionAllows → `ProtectedConfigWriteError`（含 `~/.zshrc` 在 extra 根下、`.git/hooks`、`.git/config`）；`setPermissionAllows([{path, match}])` 后可写；`.git` 其余路径仍抛「禁止操作 .git 目录」（即使 allows 含 workspace）。
  * `resolveCanonicalPath`（相对 / 绝对 / 悬空符号链接 / NFC / 大小写折叠）；既有符号链接逃逸 / 普通越界用例保持绿。
  * 旧 `AutostartWriteError` 用例改为 `ProtectedConfigWriteError` / gate 语义；`AutostartWriteError` 类与 `AUTOSTART_WRITE_DENIED_PREFIX` 删除（确认无引用）。
- 既有 `file-tools` / `write-grant-file-tools.test.ts`：改写为 gate 直连决策断言，删除轮询 / `waitForWriteGrant` 夹具；测试覆盖 write_file / edit_file / mkdir / rm / mv / apply_patch / office_copy 各自请求的 targets 与 diff 策略。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/agent/tools/permission-gate.test.ts tests/files/workspace-fs.test.ts
```
Expected: FAIL。

- [ ] **Step 3: 实现 WorkspaceFS 与 gate**

- `workspace-fs.ts`：
  * 抽 `resolveCanonicalPath`（复用 `resolveThroughSymlinks` + 既有退化逻辑，不抛越界）。
  * `setPermissionAllows(allows)` 归一化存储（path resolve），提供内部 `matchPermissionAllow(canonical, op)`（exact 相等 / subtree 前缀匹配，遵循 darwin 大小写 / NFC 比对）。
  * `assertInWorkspace(path, opts)`：先 canonical；`hard = isHardForbiddenPath(canonical, opts?.write ? 'write' : 'read', {home: os.homedir(), workspaceDir: rootDir})` 命中 → 抛 `HardBoundaryError`；若 `opts?.write`：取 `workspaceProtectedPaths`（构造时 / 首次惰性 `resolveWorkspaceGitProtectedPaths(rootDir)` 缓存到实例，cwd 变更不存在因为 workspace 固定）；若 `isProtectedConfigPath(canonical, home, workspaceProtectedPaths)` 且不匹配 permissionAllows → 抛 `ProtectedConfigWriteError`（canonical match exact/subtree）；`.git` 保护：workspace 根下 rel 为 `.git` / 在 `.git/` 且不匹配 permissionAllows → 抛 `禁止操作 .git 目录`；然后逐根检查：匹配 workspace 根 / extraRootDirs / permissionAllows 任一 → 通过（`.git` meta 例外只有 permissionAllows 能过）；否则抛原 `路径越界` / `符号链接逃逸`。读模式只做 hard（H1 读）+ 根检查 + `.git` 原保护；不再判 `isProtectedWritePath` / AutostartWriteError。
- `permission-gate.ts`：
  * `ensureFilePermission(ctx, req)`：
    1. 逐 target：`canonical = ctx.wsFs.resolveCanonicalPath(t.path)`；`display` 用原 `t.path`（若相对可保留相对；卡上同时给 canonical 给用户看真实路径——resource view display 用原路径、canonical 用规范）。硬边界检查 `isHardForbiddenPath(canonical,'write',{home, workspaceDir:ctx.workspaceDir})` 命中任一 → 返回 `{allowed:false, message: hardHint(hit)}`（不调桥）。
    2. 受保护 `.git` meta 判定：canonical 若位于 workspace 的 `.git` 下（`.` + 相对）且不是 hooks dir 子树 / config 文件 / `resolveWorkspaceGitProtectedPaths` 解析出的条目（exact/subtree）→ 直接拒绝 `禁止操作 .git 目录: <原始路径>`（不调桥）；`.git/hooks`、`.git/config`、hooksPath 目录允许进入桥（受保护 ask）。非 `.git` 路径直接下一步。
    3. 组 resource `{kind:'file_write', targets: targets.map(canonical/display/match 按 protectedConfigEntries(home, workspaceProtectedPaths) 命中该 canonical → 用条目 path+match；否则按最近存在目录归一 subtree（受保护目标绝不归并 HOME）；若位于 workspace 普通路径 → canonical match exact? 为了默认 allow 且 allows 返回无妨：普通 workspace 路径 target canonical exact? 若 allow decided default, allows送 exact 没坏处；统一用 `{display: original, canonical, match}`、受保护目标改为 entry 自身与 entry match}}`（实现细节：对受保护 target 用条目 path/match；普通越界用最近存在目录 subtree；workspace 内普通用 exact 路径）。`diff` 有则带上。
    4. 调 `requestPermission({requestId: randomUUID(), streamSessionId: ctx.streamSessionId, workspaceId: ctx.workspaceId, toolName: req.toolName, resource}, ctx.abortSignal)`；deny → 返回 `{allowed:false, message: formatPermissionDenied(...)}`。
    5. allow → 刷新 effective：`try { const eff = await requestEffectiveNetwork(ctx.streamSessionId, ctx.workspaceId); ctx.wsFs.setExtraRootDirs(eff.extraDirs); ctx.wsFs.setPermissionAllows([...(eff.protectedAllowPaths ?? []), ...decision.allows]); } catch { ctx.wsFs.setPermissionAllows([...decision.allows]); }` → `{allowed:true}`。每次调用替换 permissionAllows（下次重新求值）；once 仅靠本次 decision.allows 生效，后续调用重新求值不会被 main 放行。
  * diff builders 按接口：`buildWriteFileDiff(previous=null, next)` 生成简单 unified 风格（`--- a` / `+++ b` / `@@` / 行前缀）；截断上限 8KB 并 `truncated:true`；`buildEditFileDiff` 用 `previous.replace(oldStr, newStr)` 后调 `buildWriteFileDiff`（找不到 oldStr 返回 null）；`buildPatchDiff` 直接 patch 文本（截断 8KB）。
  * `formatPermissionDenied(decision, targets)`：deny reason denied → `用户已拒绝授权（目录 / 目标：...）。请勿重试同一目标；如确需写入请与用户协商其他方案。`（沿用旧文案格式）；timeout → 旧超时文案（10 分钟无响应按拒绝处理）；readonly / no-window / runtime-exit / error → decision.message 或固定人话；hard → 固定 hint（返回 null 时由调用方用 hardHint）。
- 文件工具接入（去除 `runWithWriteGrant`）：
  * `file-tools.ts`：
    - `write_file`：读旧内容用于 diff（`try wsFs.readFile(filePath)`；不存在 / 读不了时 diff：若 `fs.existsSync(canonical)` 为 false 用 `buildWriteFileDiff(null, content)`，存在但读不了则 `null`）；`const perm = await ensureFilePermission(ctx, {toolName:'write_file', targets:[{path:filePath}], diff})`；`!allowed` return message；然后原 op 体（`assertInWorkspace` / journal / writeFile / readTracker）保持。
    - `edit_file`：同样先读旧内容尝试生成 `buildEditFileDiff`；gate；原体（包含 oldStr 校验 / 写回）。
    - `mkdir` / `rm`：gate target；原体。
    - `mv`：targets `[src, dst]`；gate；原体（两端 assert write）。
    - `read_file` 不接 gate（H1 读由 WorkspaceFS hard 拦截；external_directory 规则 Phase 2）。
  * `apply-patch-tools.ts`：`parsePatch(patchText)` 解析失败不 gate（交给原 execute 抛解析错误）；解析出所有 `ops[].path` 作为 targets（去重按顺序）；`diff = buildPatchDiff(patchText)`；gate；`!allowed` return message；原 `executePatch` 不变（其 `assertInWorkspace(..., {write:true})` 经 gate allow 后可过）。
  * `office-tools.ts` `office_copy`：`fromAbs = assertInWorkspace(fromRel)` 读（WorkspaceFS 读 hard H1 生效）；目标 `toRel` 调 `ensureFilePermission`（targets 只 toRel；diff 可选不传）；`!allowed` return message；原体（`assertInWorkspace(toRel,{write:true})` 等）保持；读取源不 gate（Phase 2 external_directory）。
  * 删除 `write-grant-tool.ts`（全部 import 迁到 `permission-gate.ts`）；`write-grant-wait.ts` 只保留两个 format 文案导出（由 gate / shell 引用）；更新 `agent/agent-runner.ts` / `runtime-entry.ts` / `hub` 测试中旧行为夹具；grep 确认无旧 `runWithWriteGrant` / `waitForWriteGrant` / `AutostartWriteError` 引用。

- [ ] **Step 4: 跑测试变绿 + 相关回归**

```bash
node scripts/test.mjs tests/agent/tools/permission-gate.test.ts tests/files/workspace-fs.test.ts tests/agent/tools/write-grant-file-tools.test.ts tests/agent/tools/apply-patch-tools.test.ts tests/agent/tools/file-tools.test.ts tests/agent/tools/file-tools-cipher.test.ts tests/agent/tools/file-tools-read-gate.test.ts tests/agent/tools/office/office-tools.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/tools electron/src/main/files/workspace-fs.ts electron/tests
git commit -m "feat(sandbox): 文件工具权限闸、WorkspaceFS 硬边界与 .momo 保护、审批 diff（Phase 1）"
```

---

### Task 10: 打开外部应用接入四粒度 + once 租约（后端）

**Files:**
- Modify: `electron/src/main/sandbox/open-external-protocol.ts`
- Modify: `electron/src/main/sandbox/open-external.ts`
- Modify: `electron/src/main/sandbox/open-state.ts`
- Modify: `electron/src/main/sandbox/open-grant.ts`
- Modify: `electron/src/main/sandbox/network-trust.ts`
- Modify: `electron/src/main/sandbox/permissions/service.ts`（open_external pending 托管 + once 租约 + cleanup）
- Modify: `electron/src/main/agent/tools/open-external-tools.ts`
- Modify: `electron/src/main/agent/tools/open-external-bridge.ts`
- Modify: `electron/src/main/sandbox/ipc.handlers.ts`（`listOpenGrants` / `revokeOpenGrant` 适配）
- Test: `electron/tests/sandbox/open-external.test.ts`、`electron/tests/sandbox/open-external-protocol.test.ts`（如新建）、`open-grant.test.ts`、`network-trust.test.ts`、`electron/tests/agent/tools/open-external-tools.test.ts`、`open-external-bridge.test.ts`、`shell-net-trust.test.ts`、`electron/tests/sandbox/permissions/service.test.ts`

**Interfaces:**
- Consumes: Task 5 store / rules / open-state / migrated grants；Task 7 service pending / cleanup hook；Task 6 effective / profile `/open`。
- Produces:

```ts
// sandbox/open-external-protocol.ts
export type OpenExternalChoice = 'deny' | 'once' | 'session' | 'workspace' | 'forever' | 'always';
// 'always' = legacy alias（normalize 时映射 forever；对外 outcome 保留 'always' 表示永久）
export function normalizeOpenExternalChoice(raw: unknown): OpenExternalChoice | null;
export interface OpenExternalCardPayload {
  requestId: string; agentName: string; sessionTitle: string | null; target: string; reason?: string;
  canSession: boolean; canWorkspace: boolean;
  scopes: PermissionScope[]; // ['once','session','workspace','forever']（可用项见 can*）
  expiresAt: number;
}
export interface OpenExternalOutcome {
  ok: true; kind: 'allowed'; scope: 'once' | 'session' | 'workspace' | 'always'; already: boolean;
} | { ok: false; reason: OpenExternalFailureReason; message: string } | { ok: true; kind: 'not-applicable' };

// sandbox/permissions/service.ts 新增（open_external 在途 + 一次性租约）
export interface OpenExternalPendingRecord {
  requestId: string; childKey: string; workspaceId: string | null; sessionId: string | null;
  payload: OpenExternalCardPayload; send: (payload: unknown) => void; timer: NodeJS.Timeout;
}
export function registerOpenExternalPending(input: {
  requestId: string; childKey: string; workspaceId: string | null; sessionId: string | null;
  payload: OpenExternalCardPayload; send: (payload: unknown) => void;
  onTimeout: () => void;
}): void;
export function getOpenExternalPending(requestId: string): OpenExternalPendingRecord | undefined;
export function deleteOpenExternalPending(requestId: string): OpenExternalPendingRecord | undefined;
export function listOpenExternalPendingByChild(childKey: string): OpenExternalPendingRecord[];
export function listOpenExternalPendingBySession(sessionId: string): OpenExternalPendingRecord[];
export function grantOnceOpenExternal(sessionId: string): void; // 2min TTL lease
export function consumeOnceOpenExternal(sessionId: string): boolean; // 有效则删除并 true；失败/过期 false
export function clearOnceOpenExternal(sessionId: string): void;
```

- [ ] **Step 1: 写失败测试**

- `open-external.test.ts`：
  * 申请先求值（`evaluateOpenExternal`）：已有 allow（session / workspace grant / 用户规则）→ 直接回 allowed 不弹卡；deny 规则 → denied 不弹卡；默认 ask → 弹卡；payload 含 `scopes`（once/forever + canSession ? session : 无 + canWorkspace ? workspace : 无）与 `canWorkspace`。
  * 四粒度（`__resolveOpenForTest` / IPC reply）：
    - deny → denied 无 grant；
    - once → allowed scope once + 设置 once lease（同聊天会话）；`consumeOnceOpenExternal` 首次 true、第二次 false；fake timers 2min 过期 false；不写任何 grant / 规则；
    - session → 新 store session grant；workspace → workspace grant；forever 与 `'always'` alias → 用户规则 `{type:'open_external', effect:'allow'}`；
    - 已有 allow 的 already 复核 / 挂卡期间全局变 always / `session-gone` / `readonly` / no-window / 10min timeout / `resolvePendingOpenByChildExit` / 同 child+session supersede 语义保持；超时 / 退出清 pending 不落授权。
  * `registerOpenExternalPending` 统一表：open_external pending 出现在 `listPendingPermissions`（`kind:'open_external'`），会话清理 hook 清 pending + once lease。
- `open-external-tools.test.ts` / `open-external-bridge.test.ts`：outcome 新 scope 的文案与校验（once / workspace / forever→always）；工具描述含四粒度；非法参数 / 畸形 outcome 行为保持。
- `network-trust.test.ts` / `shell-net-trust.test.ts` / `resolve-spawn`：
  * `handleNetTrustOp effective`：session grant / workspace grant / 用户规则 allow → `openExternal:true`（不消耗 lease）；once lease → 首次 effective `openExternal:true` 并消费，第二次 false（即使同时有持久 allow 也先消费一次 lease）；过期 false；不同聊天会话互不影响；迁移标记缺失时旧 `always` 兼容；seatbelt tag 带 `/open` 与 profile 不渲染 mach-lookup deny 的现有语义保持。
  * `service.test.ts` 补：list/revoke grants 包含 open_external session/workspace；撤销后 `isOpenExternalAllowed` false。

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox/open-external.test.ts tests/agent/tools/open-external-tools.test.ts tests/agent/tools/open-external-bridge.test.ts tests/sandbox/network-trust.test.ts
```
Expected: FAIL。

- [ ] **Step 3: 实现 open_external 四粒度 + 租约 + 统一 pending**

- `open-external-protocol.ts`：choice / payload / outcome 按接口；`normalizeOpenExternalChoice` 接受旧 `'always'`；outcome 校验函数更新（bridge / test）；`OPEN_EXTERNAL_FAILURE_REASONS` 保持原集。
- `open-state.ts`：新增 `evaluateOpenExternal(sessionId, workspaceId)`（`evaluatePermission` + 旧 always 当迁移标记缺失时兼容 allow）；`isOpenExternalAllowed(sessionId, workspaceId?)` = `effect==='allow'`（不含 once lease）；`network-trust.ts handleNetTrustOp` 使用 `sessionId` / `workspaceId`：`const once = sessionId !== null ? consumeOnceOpenExternal(sessionId) : false; const openExternal = isOpenExternalAllowed(sessionId, workspaceId) || once;`（`consumeOnceOpenExternal` 只在有 lease 时真；查询即消费，对应下一条 bash spawn）。
- `open-external.ts`：
  * 在途表迁移到 `service.ts`：全量删 `open-external.ts` 内部 `pending` map / timer；`handleOpenExternalRequest` 调 `registerOpenExternalPending`，广播 / 结算 / 撤回照旧；runtime exit 调 `listOpenExternalPendingByChild` 结算；`resolveByChoice` 用 `getOpenExternalPending` + `deleteOpenExternalPending`；`__resetOpenPendingForTest` 清 service 内全部 open_external pending（调 `delete...` / service 新导出）。
  * 四粒度落地：`outcomeForChoice` 用 `normalizeOpenExternalChoice`；deny → denied；once → `grantOnceOpenExternal(sessionId)`（需要聊天会话；sessionId null 时不可提供 once? scopes 中仍可? 设计 once 需会话键；canSession false 时 once 也无法绑定；scopes 只给 once 当 sessionId !== null? 设计四粒度都需要；无会话无法执行 once 租约，故无会话时 scopes 不含 once/session；测试按此）。session → `addPermissionGrant('session', sessionId, {resource:{kind:'open_external'}, display:'打开外部应用'})`；workspace → workspace grant；forever / always → `appendUserRule({type:'open_external', effect:'allow'})`（去重或存在即可）；already 复核保持；返回 outcome scope 映射 `once` / `session` / `workspace` / `always`。
  * 保留保护：仅 darwin、只读拒绝、`session-gone`、already、无窗口、supercede（同 childKey + session 取代旧 pending；先结算旧卡广播撤回再广播新卡）、10min timeout、runtime exit。
- `open-external-tools.ts`：`TEXT_*` 增加 once/workspace；`formatOutcome` 对应 scope + already；工具描述更新含四粒度；测试更新。
- `open-external-bridge.ts`：outcome 校验接受新 scope；超时预算沿用。
- `sandbox/ipc.handlers.ts`：`listOpenGrants` 仍返回 session open grants（带会话标题）；`revokeOpenGrant` 调 `clearSessionOpenGrant`（新 store 删除）；旧 `revokeWrite` 不受影响。
- `service.ts`：注册 `onSessionCleanup` hook 清理 `listOpenExternalPendingBySession`（settle 为 runtime-exit / 或 deny timeout? 会话清理时结算 deny session-gone 并清 timer）+ `clearOnceOpenExternal`；`listPendingPermissions` 合并 open_external pending 视图（`kind:'open_external'`，resource 用 `{kind:'open_external', targets:[]}`，toolName 'request_open_external'）；`__resetPermissionServiceForTest` 清 open_external pending + leases。

- [ ] **Step 4: 跑测试变绿 + 回归**

```bash
node scripts/test.mjs tests/sandbox/open-external.test.ts tests/agent/tools/open-external-tools.test.ts tests/agent/tools/open-external-bridge.test.ts tests/sandbox/network-trust.test.ts tests/agent/tools/shell-net-trust.test.ts tests/sandbox/permissions/service.test.ts tests/sandbox/open-grant.test.ts tests/sandbox/ipc.handlers.test.ts
```
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox electron/src/main/agent/tools/open-external-tools.ts electron/src/main/agent/tools/open-external-bridge.ts electron/tests
git commit -m "feat(sandbox): 打开外部应用接入四粒度与一次性命令租约（Phase 1）"
```

---

### Task 11: Renderer 四粒度审批面 + 设置页会话级授权（D2）（需 Task 3 预览已确认）

**Files:**
- Modify: `renderer/src/ipc/types.d.ts`
- Modify: `electron/src/preload/index.ts`
- Modify: `renderer/src/components/im/HumanRequestPanel.tsx`
- Modify: `renderer/src/components/OpenExternalRequestCard.tsx`
- Modify: `renderer/src/stores/open-external.store.ts`
- Modify: `renderer/src/components/settings/SandboxSettingsPanel.tsx`
- Modify: `renderer/src/stores/write-grant.store.ts`（如 `WriteBlockedEvent` 类型需迁）
- Test (modify): `renderer/src/components/im/HumanRequestPanel.test.tsx`、`OpenExternalRequestCard.test.tsx`、`renderer/src/stores/open-external.store.test.ts`、`renderer/src/components/settings/SandboxSettingsPanel.test.tsx`、`renderer/src/stores/write-grant.store.test.ts`（如受影响）、`renderer/src/components/im/InFlightPanel.test.tsx`

**Interfaces:**
- Consumes: Task 7 `permissions:*` IPC + `HumanAnswerInput.scope` + tool_gate payload `permission`；Task 8/9 固定文案；Task 10 open_external payload / choices；Task 3 已确认预览定值。
- Produces:

```ts
// renderer/src/ipc/types.d.ts（镜像主进程协议）
export type PermissionScope = 'once' | 'session' | 'workspace' | 'forever';
export interface ToolGatePermissionView {
  requestId: string;
  resource: {
    kind: 'file_read' | 'file_write' | 'external_directory' | 'command' | 'network' | 'open_external';
    targets: Array<{ display: string; canonical: string; match: 'exact' | 'subtree' }>;
    command?: string; diff?: { text: string; truncated: boolean }; host?: string;
  };
  scopes: PermissionScope[];
  expiresAt: number;
}
export interface PermissionGrantView { id: string; kind: string; display: string; match?: string; createdAt: string }
export interface PermissionGrantsListing {
  sessions: Array<{ sessionId: string; title: string | null; grants: PermissionGrantView[] }>;
  workspaces: Array<{ workspaceId: string; name: string | null; grants: PermissionGrantView[] }>;
  rules: Array<{ id?: string; type: string; effect: string; summary?: string }>;
}
// PermissionsApiSurface（挂 ipc.permissions）
listGrants(): Promise<PermissionGrantsListing>;
revokeGrant(arg: { scope: 'session' | 'workspace'; key: string; grantId: string }): Promise<void>;
// HumanAnswerInput.scope?: PermissionScope；OpenExternalChoice 加 'once' | 'workspace' | 'forever'（'always' 留兼容）
// OpenExternalCardPayload 加 canWorkspace: boolean；scopes: PermissionScope[]
```

- [ ] **Step 1: 确认预览已获负责人明确同意**

读 `.superpowers/sdd/2026-12-27-sandbox-permission-model/preview-confirmed.md` 的确认记录；未确认则停下本任务，不得写 renderer 产品代码。

- [ ] **Step 2: 写失败测试**

- `HumanRequestPanel.test.tsx`：
  * 新 payload（`payloadJson.permission` + `toolGate`）：渲染资源类型 / 真实路径 / diff 折叠区或二进制占位 / 命令块 / 五按钮「拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久」；`scopes` 不含某粒度时该按钮 disabled + 行下小字；点击各按钮 `human.answer` 分别传 `{decision:'approve', scope:'once'|'session'|'workspace'|'forever'}` 与 `{decision:'deny'}`。
  * legacy `toolGate`（无 `permission`）保持旧两按钮 / 旧行为（「允许本次」无 text → 默认 session）；db-pro 保持无「允许本会话」；既有错误行 / 过期 / 队列测试保持。
  * 预览定值对照：结构 / 类名 / 图标契约按 `preview-confirmed.md`。
- `OpenExternalRequestCard.test.tsx`：五按钮顺序与点击 choice；`canSession` / `canWorkspace` 禁用与小字；once 说明文案；TTL / focus / overlay 不消散 / 队列脚注 / 撤回既有测试保持。
- `open-external.store.test.ts`：`reply` 新 choices 调 IPC 参数；`receive` 新 payload 字段入队；失败回滚 / withdraw / TTL 保持。
- `SandboxSettingsPanel.test.tsx`：挂载拉 `ipc.permissions.listGrants()`；渲染会话授权（会话标题 + 条 + 撤销 + 二次确认）/ 工作空间授权 / 用户规则列表；撤销调用 `revokeGrant` 并乐观移除（失败下次重拉）；空态文案按预览；D2 回归：session grant 出现且可撤；旧设置组（防护级别 / 联网权限 / 文件写入范围 / 打开外部应用）保留。
- `write-grant.store.test.ts` / `InFlightPanel.test.tsx`：旧 `sandbox:writeBlocked` 兼容载荷照常工作；若 `WriteBlockedEvent` 扩展字段按类型更新。

- [ ] **Step 3: 跑测试确认失败**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/renderer
npx pnpm@9.0.0 vitest run src/components/OpenExternalRequestCard.test.tsx src/stores/open-external.store.test.ts src/components/settings/SandboxSettingsPanel.test.tsx src/components/im/HumanRequestPanel.test.tsx
```
Expected: FAIL。

- [ ] **Step 4: 实现 renderer + preload/types**

- `renderer/src/ipc/types.d.ts` / `electron/src/preload/index.ts`：按接口补 `permissions` 命名空间（`listGrants` / `revokeGrant`）；`HumanAnswerInput.scope`；`OpenExternalChoice` / `OpenExternalCardPayload` 扩展；`SandboxApiSurface` / `SandboxInfo` 旧接口保留。
- `HumanRequestPanel.tsx`：`parseToolGate` 扩展解析 `permission` → `ToolGatePermissionView | null`；`ToolGateBody` 按预览渲染（资源类型 / 规范路径 / diff 折叠 / 命令 / 五按钮 + disabled 小字；legacy 分支保留）；`submit` 传 scope；a11y / 错误行 / 卡体吸底照既有。
- `OpenExternalRequestCard.tsx` / `stores/open-external.store.ts`：reply 接受新 choices；卡片五按钮 + 禁用小字 + once 说明；`SCOPE_NOTE` 更新；按预览定值用语义 token。
- `SandboxSettingsPanel.tsx`：`ipc.permissions.listGrants()` state；挂载 / focus / 结算信号 / 撤销后重拉；按预览渲染会话授权 / 工作空间授权 / 用户规则；撤销走 `revokeGrant`（会话 / 工作空间 grant 二次确认；规则删二次确认）；旧 `listWriteGrants` / `listOpenGrants` 调用按预览方案整合或保留兼容块（测试同步）；`settledSeq` 订阅保持。
- 按 `preview-confirmed.md` 逐项落定值；实现后跑 `cd .. && npx pnpm@9.0.0 typecheck` 确认 preload / renderer 类型一致。

- [ ] **Step 5: 跑测试变绿 + renderer 相关回归**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/renderer
npx pnpm@9.0.0 vitest run src/components/OpenExternalRequestCard.test.tsx src/stores/open-external.store.test.ts src/components/settings/SandboxSettingsPanel.test.tsx src/components/im/HumanRequestPanel.test.tsx src/components/im/InFlightPanel.test.tsx src/components/settings/SandboxNotice.test.tsx src/stores/write-grant.store.test.ts
```
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add renderer/src/ipc/types.d.ts electron/src/preload/index.ts renderer/src/components renderer/src/stores
git commit -m "feat(sandbox): 审批面四粒度按钮与设置页会话授权/规则列表（Phase 1）"
```

---

### Task 12: 文档、消费面矩阵 W5、全量门禁与隔离真机验收

**Files:**
- Modify: `docs/specs/2026-12-26-sandbox-permission-model-design.md`（状态改「已批准（2026-12-27）；Phase 0–1 已实施（YYYY-MM-DD）」+ 实施后限制）
- Modify (gitignored): `.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`（W5 回填）
- Modify: `AGENTS.md`（架构关键点加本特性小结、反目标、限制）
- Modify: `CHANGELOG.md`（「未发布」：改动 / 防线 / 验证 / 已知限制 / 平台未验；不动版本号）
- Create (gitignored): `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report.md`
- Create (gitignored): `.superpowers/sdd/2026-12-27-sandbox-permission-model/progress.md`（若执行过程需要）

**Interfaces:**
- Consumes: 全部前序任务产物。
- Produces: 可核对门禁数字与验收证据。

- [ ] **Step 1: 受影响定向套件**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model/electron
node scripts/test.mjs tests/sandbox tests/agent/tools tests/files tests/hub
```
Expected: PASS（记录文件 / 用例数；环境级失败按 AGENTS 陷阱判别，不改无关测试）。

- [ ] **Step 2: 全量门禁（先重建 dist；两个 workspace 依次各跑一遍）**

```bash
cd /Users/stbearangel/.local/share/opencode/worktree/453468/feat/sandbox-permission-model
cd electron && npx pnpm@9.0.0 build
cd electron && node scripts/test.mjs
cd renderer && npx pnpm@9.0.0 vitest run
cd .. && npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
```
（root 命令在仓库根；缺依赖先 `npx pnpm@9.0.0 install`；原生模块按 AGENTS 陷阱处理；electron 改动 / 新增测试文件手工 eslint 0 errors / 0 warnings，因 electron lint 只扫 `src/`。）记录两端文件 / 用例数、失败项与判别依据。

- [ ] **Step 3: 真实库只读核对**

```bash
sqlite3 "file:$HOME/.momo-studio/state.db?immutable=1" "SELECT name FROM workspaces"
sqlite3 "file:$HOME/.momo-studio/state.db?immutable=1" "SELECT key FROM kv_store WHERE key LIKE 'permission_%' LIMIT 20"
```
Expected: 门禁前后工作空间清单一致、无夹具名、无测试写入的新权限键。

- [ ] **Step 4: 隔离真机验收（momo-acceptance，隔离实例 + mock 模型 + build 产物直启）**

按 `momo-acceptance` 启动隔离实例 + CDP 接管，报告落 `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report.md`；覆盖：
1. 受保护配置可审批：写 `~/.zshrc` 弹卡显示真实规范路径（文件工具写时显示 diff）；四粒度逐个点验：只这一次（下次再写重新问）、本会话（同会话后续直接写、跨会话另问）、本工作空间（同 ws 其他会话放行）、永久（用户规则新增可撤销；撤销后重新弹卡）。
2. `.git/hooks` / `.git/config` 文件工具写弹卡（真实路径 + diff），批准后可写；`.git/index` 仍拒；`~/.ssh/config` 读 / `/usr` 写 / `.momo` 写不弹卡、固定硬边界提示。
3. D1：默认写域下 agent 跑 `ps` / `kill -0` 不弹卡不挂起、回合正常结束；整台电脑写域下不出现孤儿写授权卡；祖先误伤（按 Task 1 结论，若 structural）命令成功、改名落位攻击仍拒。
4. D2：设置页列出会话级授权（含 D2 原授权卡放行目录）与工作空间级授权并可撤销；打开外部应用四粒度（once 只作用下一条 bash 命令 / 2 分钟过期）点通；迁移旧授权（隔离副本预置旧键）显示且可撤销。
5. 第 6 项隔离复验：整台电脑写域下 GPU 8 项探针全 OK、默认写域 `docker ps` 正常、`cp -R` 到 `~/momo-sandbox-check` 成功并清理。
6. 第 7 项目视：负责人盯屏让 agent 跑 `osascript -e 'tell application "Finder" to activate'`——命令立刻报错、无系统授权框；记录结果。
7. UI 截图对照预览定值清单逐项核；Windows 实机未验、Linux 首期不对齐 如实记录。

- [ ] **Step 5: 回填矩阵 W5 / 文档 / 记录门禁**

- 矩阵 W5 每格填已验证证据（测试名 / 截图 / 日志 / 报告路径）；未验标「待验证」与负责人；保留 W1–W4。
- 更新设计稿状态 / `AGENTS.md` / `CHANGELOG.md`（中文；改动、防线、门禁数字、验收 pass/fail、第 6/7 项、已知限制、Phase 2/3 待办）。
- 提交：

```bash
git add AGENTS.md CHANGELOG.md docs/specs/2026-12-26-sandbox-permission-model-design.md
git commit -m "docs: 沙箱权限模型 Phase 1 实施记录、门禁与已知限制"
```
（`.omo` / `.superpowers` 证据 gitignored 不提交；收尾时按项目惯例把矩阵 / 台账 / 验收报告拷回主检出。）
