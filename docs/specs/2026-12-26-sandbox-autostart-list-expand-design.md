# 沙箱自启动保护清单扩充（fish 函数 / 补全、curlrc、inputrc）设计

- 日期：2026-12-26
- 来源：`沙箱「默认放行、只拒核心」合入后的七项待定事项` 第 2 项「自启动清单与 PATH 目录要不要扩」逐项讨论（负责人 2026-12-26 拍板）
- 状态：**已批准并实施（2026-12-26）**；计划 `docs/plans/2026-12-26-sandbox-autostart-list-expand.md`
- **后续修订（2026-12-27）**：`docs/specs/2026-12-26-sandbox-permission-model-design.md`（Phase 0–1 已实施，2026-12-27）保留本设计 22 条清单与 4 条祖先不变，但把自启动 22 条从「无授权出口硬拒」改为「受保护但可审批」（受保护配置层：22 自启动 + `~/.gitconfig` + 工作空间 `.git/hooks` / `.git/config` / `core.hooksPath` 解析；默认 ask、精确 / 子树审批落地，祖先目录仍硬边界且 Task 1 探针结论保留 literal 误伤）；消费方改为 `sandbox/permissions/protected-configs.ts` 单一清单 + `macos.ts` 15 段顺序（受保护 deny / 批准 allow）+ `denial-classifier.ts` 提示与分类 + `WorkspaceFS`/`permission-gate.ts` 受保护精确 allow；原 `isProtectedWritePath` / `AutostartWriteError` 已删（§15 / §18）。

## 1. 背景与裁定

自启动位置保护清单 `autostartProtectedPaths`（`electron/src/main/sandbox/policy.ts`）目前 18 条，两种写域下都拒写、没有授权出口；它同时被三处消费：macOS seatbelt profile 渲染、bash 写拦截提示剔除（`sandbox-write-hint.ts`）、文件写工具的自启动判定（`WorkspaceFS` 写模式 / `isProtectedWritePath`）。祖先目录清单由它派生，当前恰为 `~`、`~/Library`、`~/.config`、`~/.config/fish`。

逐项讨论给出三层建议，负责人裁定如下：

| 层 | 条目 | 决定 |
|---|---|---|
| 第一层 | `~/.config/fish/functions`、`~/.config/fish/completions` | **补**——fish 启动时自动加载 functions、补全时执行 completions，等价于启动文件；代价几乎为零（祖先 `~/.config/fish` 已在清单里） |
| 第二层 | `~/.curlrc`、`~/.inputrc` | **补**——很少经 agent 正当写入，却影响沙箱外后续命令（curl / readline）的行为 |
| 第二层 | `~/.gitconfig` | **不补**——agent 常要 `git config --global`（身份、默认分支、别名、`safe.directory`、签名等），列入无授权出口清单会明显卡手；将来可考虑「严格模式」 |
| 第二层 | `~/.docker/config.json` | **不补**——研发人员经常需要操作 Docker（`docker login` / CLI 配置），保留可写 |
| 第二层 | 工作空间 `.git/hooks` | **另行立项**——不是家目录固定路径（每工作空间一份；`.git` 可能是目录或 worktree/submodule 的文件），且 husky/pre-commit 等合法安装会写它；需单独设计 |
| 第三层 | `/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.cargo/bin` | **不补**——与「整台电脑写域」的设计初衷冲突（该开关的核心价值就是让 agent 装工具），且它们不是自启动入口；将来「严格模式」再议 |
| Linux | `~/.config/autostart`、`~/.config/systemd/user`、`~/.xprofile`、`~/.xinitrc` | 本轮不碰——Linux 的 `buildBwrapArgs` 目前不消费 `protectedWritePaths`，留待 Linux 对齐时一并处理 |

## 2. 目标与非目标

**目标**

- `autostartProtectedPaths(home)` 新增 4 条：`~/.config/fish/functions`、`~/.config/fish/completions`、`~/.curlrc`、`~/.inputrc`；总数 18 → 22。
- 行为沿用既有语义：两种写域下都拒写；路径不存在也挡「创建它」；不弹授权卡、无授权出口；bash / 插件 `run_js` 的结果附既有固定提示；文件写工具抛既有 `AutostartWriteError` 与固定提示。
- 祖先目录派生结果保持 4 条不变（4 个新条目都落在既有祖先之下：`~` 与 `~/.config/fish`），不新增祖先限制。
- `.gitconfig`、`.docker/config.json`、PATH 目录、`.git/hooks` 的行为与改动前完全一致。

**非目标**

- 不改 Linux 沙箱（`buildBwrapArgs` 仍不消费 `protectedWritePaths`）。
- 不改 `.git/hooks` 保护（另行立项）。
- 不改 UI / IPC / 数据库 / 设置项 / 提示文案本身。
- 不引入「严格模式」开关（讨论中的后续想法，本轮不做）。

## 3. 设计

### 3.1 清单与顺序

`electron/src/main/sandbox/policy.ts` 的 `autostartProtectedPaths` 按下列顺序（测试逐条锁定，新条目分组插入）：

```
Library/LaunchAgents
.zshenv .zprofile .zshrc .zlogin .zlogout
.bashrc .bash_profile .bash_login .profile
.kshrc
.tcshrc .cshrc .login
.config/fish/config.fish
.config/fish/conf.d
.config/fish/functions        ← 新增
.config/fish/completions      ← 新增
.curlrc                       ← 新增
.inputrc                      ← 新增
.xonshrc
.config/nushell
```

- 新条目分组：fish 四个条目相邻，随后是 `~/.curlrc`、`~/.inputrc`（rc 类配置），再接 xonsh / nushell。
- `autostartProtectedAncestorDirs` 不改：仍派生自同一函数、结果仍是 `~`、`~/Library`、`~/.config`、`~/.config/fish`。
- 消费方零逻辑改动：macOS profile 逐条渲染 `(deny file-write* (subpath …))`；`splitProtectedWrite` 从同一函数读清单剔除；`isProtectedWritePath` 同样动态读清单。三者自动覆盖新条目。

### 3.2 测试

- `electron/tests/sandbox/policy.test.ts`：清单期望值 18 → 22 条（逐条写死，`path.join` 构造）；标题改「固定超集 22 条」；同步锁（与 `splitProtectedPaths` 两侧同答案）补新条目的等于 / 之下 / 邻居形态（如 `.curlrc`、`.curlrc.bak`、`.config/fish/functions/x.fish`、`.config/fish/completions/x.fish`）；祖先清单期望不变（仍 4 条）。
- `electron/tests/sandbox/seatbelt-behavior.darwin.test.ts`：零误伤对照原先用 `mkdir "$HOME/.config/fish/functions"` 证明祖先 literal 只命中目录本身——该路径现在是受保护条目，改用非受保护的 fish 子目录（如 `~/.config/fish/momo-newdir`）保留零误伤对照；另补新条目的真实内核行为锁（两种写域下对 `.curlrc` / `.inputrc` / fish functions / completions 的写入被拒，至少覆盖一个文件条目、一个目录条目；非沙箱/无关路径不受影响）。
- `electron/tests/files/workspace-fs.test.ts`、`electron/tests/agent/tools/sandbox-write-hint.test.ts`：补新条目的文件写侧与提示侧断言（`AutostartWriteError` / `protectedOnly` 命中，不弹卡）。
- 复跑受影响套件：`tests/sandbox/*`、`tests/agent/tools/sandbox-write-hint.test.ts`、`tests/files/workspace-fs.test.ts`；再跑 typecheck 与 lint。

### 3.3 文档

- `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`：§5.3 自启动表加 4 行；附录 B 的 B13「待负责人定」记录本次裁定（已补 / 不补 / 另行立项 / 待 Linux）。
- 新增本设计稿（短设计）与实施计划 `docs/plans/2026-12-26-sandbox-autostart-list-expand.md`；消费面矩阵 `.omo/feature-matrices/2026-12-26-sandbox-autostart-list-expand.md`（gitignored）。
- `AGENTS.md` 加本特性条目（同步结论与限制）；`CHANGELOG.md`「未发布」记改动 / 防线 / 验证 / 已知限制（不改版本号，不打包）。

## 4. 取舍与已知限制

- 已接受：今后在沙箱内经 agent 往 `~/.config/fish/functions`、`~/.config/fish/completions`、`~/.curlrc`、`~/.inputrc` 写入会被拒且无授权出口（例如生成 fish 补全文件）；需要时由用户在沙箱外自己改。
- `.gitconfig` 与 `.docker/config.json` 保持可写：前者是 agent 常用配置面，后者是研发操作 Docker 的日常路径。
- 工作空间 `.git/hooks` 与 PATH 目录不在本轮保护内（前者另行立项，后者按全盘写域初衷不补）。
- Linux 侧仍无自启动保护（既有不对齐，非本轮范围）。

## 5. 实施与验证（2026-12-26）

- 实现：`electron/src/main/sandbox/policy.ts` 的 `autostartProtectedPaths` 新增 4 条（fish functions/completions、`.curlrc`、`.inputrc`），共 22 条；祖先目录仍派生 4 条。
- 测试：`policy.test.ts`（清单 22 条与顺序、祖先 4 条、与 `splitProtectedPaths` 同步锁）、`seatbelt-behavior.darwin.test.ts`（零误伤对照改为非受保护 fish 子目录 + `.gitconfig` / `.docker/config.json` 可写；新条目 full-disk 写入被拒）、`workspace-fs.test.ts`（文件写侧新条目拒绝 + fish 其它子目录阳性对照）、`sandbox-write-hint.test.ts`（提示侧新条目 protectedOnly）；`macos.test.ts` 回归。
- 变异自证：临时去掉 fish 两条或去掉 `.curlrc` / `.inputrc` 两条，四个测试文件各恰好 1 条新用例变红；还原后全绿（policy 24/24、seatbelt-behavior 26/26、macos 26/26、workspace-fs 37/37、sandbox-write-hint 41/41）。
