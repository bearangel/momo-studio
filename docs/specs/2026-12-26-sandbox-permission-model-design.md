# 沙箱权限模型重构（三层权限模型）设计

- 日期：2026-12-26
- 状态：**已批准（2026-12-27）；Phase 0–1 已实施（2026-12-27）**；Phase 2 / 3 另案计划（§14.2；实施期修订与已知限制见 §6.2、§6.5、§15、§18）
- 分支：`feat/sandbox-permission-model`（基于 main `9118c755`）
- 上游与相关设计：
  - `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md` — 现行核心「默认放行、只拒四条核心」（本设计在其上重排：硬核心收窄为三类不可协商硬边界，其余改为可审批）
  - `docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md` — 自启动清单扩至 22 条（第 2 项已落地）
  - `docs/specs/2026-12-24-sandbox-open-external-consent-design.md` — 打开外部应用同意机制（第 1 项已落地；本设计把它接入统一规则/审批模型）
  - `docs/specs/2026-11-05-sandbox-full-disk-write-design.md` — 现行写域两态
  - 负责人桌面文档 `沙箱「默认放行、只拒核心」合入后的七项待定事项-逐项讨论.html` — 第 3–7 项待定事项（本设计逐条处理，见 §14）
- 消费面矩阵：`.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`（待建）

## 1. 一句话

**把沙箱从「一刀切的硬拒 + 零散弹卡」改成三层：OS 沙箱只守三类不可协商的硬边界；权限规则层（路径 / 命令前缀 / 网络域名 / 外部目录）决定 allow / ask / deny；ask 由统一审批升级层用四个粒度（只这一次 / 本会话 / 本工作空间 / 永久）放行并落成规则；模式预设（只读 / 仅工作空间 / 较宽 / 完全放行·会话级）给出默认值。常见工作不再被一棍子打死，硬安全边界仍不可协商。**

## 2. 背景与现状盘点

### 2.1 今天已经有什么（代码证据）

| 层 | 现状 | 位置 |
|---|---|---|
| OS 沙箱 | macOS seatbelt：`(allow default)` + 凭据目录读 deny + 写域两态 + 22 条自启动位置写 deny 及 4 个祖先目录 literal deny + 信号 deny / Apple Events deny + 打开外部应用三条 mach-lookup deny + 可选 `(deny network*)`；Linux bwrap 不消费 `protectedWritePaths`；Windows 无 OS 沙箱 | `sandbox/macos.ts`、`sandbox/linux.ts`、`sandbox/policy.ts`、`sandbox/index.ts` |
| 全局设置 | `mode: strict/permissive`（只是 OS 沙箱不可用时拒不拒跑，**不是权限模式**）、`networkPolicy: allow/deny`、`writePolicy: confined/full-disk`、`openExternalPolicy: request/always`；全部全局、无会话覆盖 | `sandbox/settings.ts`、`settings/crud.ts` |
| 写授权 | 会话级 / 工作空间级目录数组存 `kv_store`（`sandbox_write_grant_session_<id>` / `_ws_<id>`）；`net-trust-op effective` 合成 `extraDirs` 下发子进程渲染进 profile；授权卡流程只有「允许 / 拒绝」两条落点 | `sandbox/write-grant.ts`、`sandbox/network-trust.ts`、`sandbox/write-blocked-emit.ts` |
| 写拦截 | 事后按错误签名（`EPERM` 等）判定「写被拦」，从错误行 / 命令文本抽路径，`normalizeGrantDirs` 把 HOME 下路径归并到 HOME 第一级（`~/.zshrc` → `~`）；自启动位置被 `splitProtectedPaths` 剔除后只给固定提示；文件工具走 `WorkspaceFS` + `runWithWriteGrant` 轮询等待 | `agent/tools/sandbox-write-hint.ts`、`agent/tools/write-grant-tool.ts`、`agent/tools/write-grant-wait.ts`、`files/workspace-fs.ts` |
| 审批卡 | 会话内工具阻塞型审批落 `human_requests(kind='tool_gate')`，面板 `HumanRequestPanel` 有「允许本次 / 允许本会话」两按钮，但 `handleToolGateAnswer` 对任意 approve **都写会话级授权**；`InFlightPanel` 只有「授权 / 拒绝」且落会话级；设置页只列工作空间级授权；打开外部应用另有一张独立卡（拒绝 / 本会话 / 永久）与独立在途表 | `write-blocked-emit.ts`、`renderer/src/components/im/HumanRequestPanel.tsx`、`renderer/src/components/OpenExternalRequestCard.tsx`、`sandbox/open-external.ts` |
| 外部应用 | 工具 `request_open_external` 申请，主进程弹卡，三按钮；全局 `always` 或会话键 `sandbox_open_grant_session_<会话 id>`；有效态经 `effective` 的 `openExternal` 下发为 seatbelt `/open` tag | `sandbox/open-external*.ts`、`sandbox/open-grant.ts`、`sandbox/open-state.ts` |
| 文件工具 | `WorkspaceFS` 限制在 workspace（+ extra 根）；自启动位置在写模式抛 `AutostartWriteError`；`.git` 全目录禁止（仅 workspace 根）；**不跟随 `full-disk` 写域**；`full-disk` 下若 extra 根覆盖 HOME，文件工具读路径也没有凭据目录防线 | `files/workspace-fs.ts`、`agent/tools/file-tools.ts` |
| 其他 | 只读委派会话 `readonly` 仅对越界写工具即时拒 + 任务书提示，workspace 内写仍自由；工具门 `tool_gate` 跨节点代答只支持 approve/deny 且落会话授权；browser 有一套独立的 workspace 域名黑白名单 | `hub/run-policy.ts`、`hub/delegation-answer.ts`、`browser/policy.ts` |

### 2.2 痛点（为什么重构）

1. **过度限制挡住正常工作**：自启动 22 条无授权出口（`~/.zshrc` 加环境变量、`LaunchAgents` 自启脚本、fish 配置）；`.git/hooks`、`.git/config` 在 bash 里可写但文件工具 `.git` 全禁、两边不一致；装工具 / 改 `.gitconfig` 在不同写域下行为割裂。口头规则要求「除核心安全外不应过度限制」。
2. **审批粒度不全、名不副实**：写授权没有「只这一次」「本工作空间」「永久保存为规则」；OPEN External 没有「只这一次」「本工作空间」；`HumanRequestPanel` 的「允许本次」和「允许本会话」实际都落会话级。
3. **授权太粗**：`normalizeGrantDirs` 把 `~/.zshrc` 归并到 `~`，想单独放行一个配置文件会把整个家目录放给 agent，所以自启动清单只能做成无出口硬拒。
4. **没有规则层 / 模式 / 项目级规则**：无法表达「命令行前缀 `git push` 要问」「`*.github.com` 允许、其它问」「某项目 `.env` 默认问」「只读模式」「本会话完全放行」；第三方 agent 的这类日常机制全缺。
5. **误判与可见性缺陷**：D1（`ps` / `kill -0` 的非写入 `Operation not permitted` 被签名检测误判成写越界：默认写域回合挂起，full-disk 多一张孤儿卡）；D2（会话级授权设置页看不到、撤不掉）。
6. **祖先 literal deny 误伤**：`rsync -a src/ ~/`、tar 解到家、`cp -Rp src/. ~/`、`touch ~`、`chmod ~` 报错；没有 `~/.config` 的机器上建不了它。
7. **平台缺口**：Linux `buildBwrapArgs` 不消费 `protectedWritePaths`（自启动无保护）；Windows 无 OS 沙箱；网络只有全开 / 全关，没有域名粒度。

### 2.3 第三方 agent 对照（调研结论）

| 项目 | 模式预设 | 权限规则 | 审批与粒度 | 网络 | 项目级配置 |
|---|---|---|---|---|---|
| **Claude Code** | default / acceptEdits / plan / auto / bypassPermissions | 权限 `allow/ask/deny`：Bash 命令模式、Edit 路径、Read、WebFetch 域名；明确 **deny > ask > allow**，并声明命令规则**不是安全边界**；Bash 另有 OS 级沙箱（写限于工作目录 + tmp + add-dir） | 弹卡 per user；网络走本地代理域名允许表（默认空），提示 per-host 本次 / 本会话 / 永久；Always allow 持久化 | 本地 HTTP(S) 代理 + 主机白名单 | 有项目 / 用户 settings |
| **Codex CLI** | read-only / workspace-write / danger-full-access | sandbox 写根 `cwd + tmp + writable_roots`；写根内 `.git`、`.agents`、`.codex` 等递归只读；execpolicy 规则按命令前缀 allow/prompt/forbid | 审批 on-request / never（可 auto-review） | 默认关 | 仓库内规则文件 |
| **Gemini CLI** | default / auto_edit / plan / yolo | Policy Engine（TOML，commandPrefix / regex / argsPattern，allow / deny / ask_user，有优先级） | **Sandbox Expansion Request**：命令因权限失败或预判需要 → 弹窗列出额外目录 / 网络，批准后本次运行带扩展权限 | 扩展请求含网络 | 有项目策略文件 |
| **OpenCode** | 无 OS 沙箱，靠 tool 层 | 有序规则（action + resource：read/edit/shell/webfetch/external_directory/subagent/skill；allow/ask/deny，**最后匹配优先**）；shell 扫描拆子命令 | Always allow 保存项目级模式 | 经 webfetch 规则 | 有 `opencode.json` / 项目级 |

**借鉴**：OS 沙箱做硬底线；规则层 allow/ask/deny 且 deny 高于 allow；模式预设；四档审批粒度；本地代理做域名允许表；项目级规则（allow 需信任、deny/ask 立即生效）。
**不照搬**：OpenCode / Windows 只有应用层权限（我们的 macOS 仍有 seatbelt 地板）；把命令前缀规则当安全边界；`bypassPermissions` / `yolo` 连 OS 沙箱一起关（我们的「完全放行」只跳过审批，不碰硬边界）；项目规则可被 agent 通过文件工具静默改写；**Claude 的 ask > allow**——它会让「Always allow」保存的本地 allow 压不过既有 ask 规则（其社区已知痛点），本设计刻意取 **allow 压 ask**，使审批落地的授权能真正解除触发它的 ask（见 §4 / §7.2）。

## 3. 目标 / 非目标 / 反目标

**目标**

- G1 **三层模型落地**：OS 硬边界（不可协商）/ 权限规则（allow · ask · deny）/ 审批升级（四粒度）/ 模式预设。
- G2 **硬边界收窄为三类**：凭据目录读、系统目录写、绕过沙箱控制沙箱外进程 / 应用（信号、Apple Events）；规则与审批不可放开。
- G3 **其余保护默认拒绝但可审批**：自启动 22 条、`.git/hooks`、`.git/config`、`~/.gitconfig`、`.momo/permissions.json` 之外的配置类路径；`~/.zshrc` 等审批写入时显示真实规范路径（文件工具另带 diff）。
- G4 **四种审批粒度全可用**：只这一次 / 本会话 / 本工作空间 / 永久；永久保存为规则，可查可撤。
- G5 **规则层**：路径（读 / 写）、命令前缀、网络域名、外部目录，均支持 allow / ask / deny；五种资源类型同构可用，均可进项目级规则文件（其中 `allow` 需信任）。
- G6 **模式预设**：只读 / 仅工作空间（默认）/ 较宽；完全放行仅会话级，只跳过审批、保留硬边界、不持久化。
- G7 **D1 / D2 / 祖先拒写误伤 / `.git/hooks` 一并收口**；设置页 / 权限中心列出所有作用域授权与规则并可撤销。
- G8 **兼容存量**：旧设置、旧授权键、旧 IPC / 存量会话能读；不要求用户重建配置；hub 委派档位语义保留并映射到新预设。

**非目标**

- Windows 内核级沙箱；Linux 与 macOS 完全对齐（本设计给出对齐路径与首期范围，见 §10.5）。
- TLS 中间人解密（域名规则只看主机名，不解 HTTP 内容）。
- 把 browser 工具的域名黑白名单强行并入（首期保留既有 browser policy，见 §10.6）。
- 跨节点镜像同步用户权限规则（沿用 mirror `PREFS_KEYS` 白名单，不夹带新敏感键）。
- 用「审批卡」给硬边界开口子；做「按 app 二分」的 open 授权；控制沙箱外进程的工具。

**反目标（做了就是把设计改回去）**

- 硬边界（凭据目录读 / 系统目录写 / 沙箱外信号与 Apple Events）允许规则或审批覆盖。
- 永久授权绕过规则层直接写回旧 `kv` 数组；只这一次写进持久存储。
- 项目规则里的 `allow` 不经用户信任就生效；或允许 agent 直接写项目规则文件。
- 把 `~/.zshrc` 这类受保护配置批准后归并成 `~`（家目录全放行）。
- 「完全放行」改 OS 沙箱硬规则或落成全局/项目持久设置。
- 给命令前缀规则当安全边界、靠它拦 shell 绕过；不靠命令文本识别 `open` 放行；用事后文本鉴定替代规则评估。
- 废弃 `human_requests` 里既有 tool_gate 生命周期 / 远程代答 / 超时清扫另起一套并行审批。
- 在 renderer / 子进程里各写一份权限判定；绕过单一判定点。
- 祖先误伤靠把祖先 literal deny 整个撤掉来解决（目录改名落位会重新打开）。
- 迁移时删除旧 `kv` 键（保留回滚安全）。

## 4. 方案取舍

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| 甲：现状上打补丁 | 只把自启动 22 条改成可审批 + 修 D1/D2 | 快，但没有规则 / 模式 / 项目规则；TH 审批粒度仍缺，网络域名无从表达 | 不选（负责人已定 B） |
| **乙：三层权限模型（选定）** | OS 沙箱守硬边界 + 规则层 allow/ask/deny + 统一审批四粒度 + 模式预设；D1/D2、hooks、祖先误伤一并收口 | 触碰面大：写授权卡、open-external、文件工具、设置、网络代理 | **选它**：符合「除核心安全外不过度限制」，贴近 Claude Code / Codex / Gemini 的成熟做法，仍保住 macOS 内核级地板 |
| 丙：纯应用层权限（OpenCode 式） | 去掉 OS 沙箱，全靠工具前检查 / 命令扫描 | 实现最简单，但 agent 的 bash 子进程、脚本、管道全绕过检查，等于取消安全边界 | 不选 |

**乙方案内由本设计定下的取舍（builder 可按此计划；负责人可在审批时推翻）**

- 硬边界只管**三类**（负责人裁定）；`iokit-open` 接受；`sysctl-write` / `mach-priv-task-port` 走探针决定是否收紧（§6.5）。
- 规则优先级 **deny > allow > ask > 预设默认值**（显式拒绝最高；显式 allow 含审批落地的作用域授权 / 永久规则，能压过触发它的 ask 规则；不采用「最后匹配覆盖」）。
- 「永久」= 写入**用户全局规则**（不是项目文件）；项目级规则是用户 / 团队手工维护的文件，`allow` 需信任。
- 项目规则文件为 `.momo/permissions.json`，**agent 对它的写入是硬拒**（不能被批准），用户可在沙箱外编辑。
- `.git/config` 与 `.git/hooks` 同档保护（只护 hooks 会被 `core.hooksPath` / `core.fsmonitor` 绕过）；`~/.gitconfig` 同档。
- 网络域名规则由**主进程本地 HTTP(S) 代理**强制执行（CONNECT 看主机名），首期仅 macOS 落地，见 §10。
- 文件工具的权限检查也走同一判定点；`full-disk` / 较宽 / 只读对文件工具同样生效（修现状不一致）。
- 分三期交付（§14），每期各自可验收；不要求一次大爆炸上线。

## 5. 三层模型总览

```
               agent 工具调用（bash / run_js / 文件工具 / webfetch / request_open_external）
                                      │
                                      ▼
   ┌──────────────────────────────────────────────────────────────────────┐
   │ 主进程 权限服务 PermissionService（单一判定点，sandbox/permissions/） │
   │  1) 上下文：streamSessionId → chat sessionId / workspaceId / 模式   │
   │  2) 硬边界判定（不可协商）── deny 且不发审批卡                      │
   │  3) 规则求值：硬边界 > 显式 deny > 显式 allow（含审批授权） > ask > 默认 │
   │  4) 结果 allow ─────────────────────────────► 放行                 │
   │           ask ──► 审批升级层（四粒度卡）── allow/deny + 写授权/规则   │
   │           deny ──────────────────────────────► 拒绝（固定提示）     │
   └──────────────────────────────────────────────────────────────────────┘
                                      │ 有效策略（effective policy）
              ┌───────────────────────┼────────────────────────┐
              ▼                       ▼                        ▼
   OS 沙箱（seatbelt / bwrap）   工具层权限闸（文件工具 /   本地网络代理（域名）
   —— bash、run_js 的内核地板      webfetch / open_external）   —— 受域名规则约束的 shell
```

**层 1 — OS 沙箱（硬安全边界）**
- 只负责三类硬边界内的**内核级拒绝**，以及把规则层批准 / 默认的写域、受保护路径例外、网络模式翻译成 profile / bwrap 参数。
- 不能被规则或审批放开的内容写死在代码常量（`sandbox/permissions/hard-boundaries.ts`），macOS seatbelt 始终渲染，Linux 对齐清单后同样渲染，Windows 没有这一层（如实告知并降级到工具层）。
- 硬边界以外**默认由规则与模式决定**；seatbelt 的 (allow default) 保留作兼容底座。

**层 2 — 权限规则层（allow / ask / deny）**
- 资源类型：`file`（read / write）、`external_directory`、`command`、`network`、`open_external`。
- 规则来源：内置硬边界常量、用户全局规则（`kv_store`）、项目规则文件（受信任后 allow 生效）、审批落地的作用域授权（会话 / 工作空间）与「永久」生成的用户规则。
- 求值严格按 §7.2 的优先级；默认值来自模式预设（§9）。

**层 3 — 审批升级层**
- 所有 `ask`（以及沙箱拒绝后的重试路径）走同一个 `PermissionService` 在途表 + 同一张 `PermissionRequestCard` 视觉；四种范围 `once / session / workspace / forever` 落地语义见 §8。
- 沿用 `human_requests(tool_gate)` 的持久化 / 超时 sweeper / 远程代答；`request_open_external` 保留独立工具入口但在同一服务里登记与结算（§8.6）。

**四种模式预设**（§9）：`read-only`（只读）/ `workspace`（仅工作空间，默认）/ `broad`（较宽）/ `full-allow`（完全放行，仅会话级、仅内存）。

## 6. 硬边界（不可协商）

### 6.1 三类硬边界清单

| 类别 | 内容（沿用现行清单，不改口径） | macOS 强制 | 文件工具强制 | Linux / Windows |
|---|---|---|---|---|
| **H1 凭据目录读** | `~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.config/gcloud`、`~/.kube`、`~/.netrc`（darwin 另 `~/Library/Keychains`）——**读与写都拒**（现行 full-disk 已有写 deny） | `(deny file-read* ...)` + full-disk 下 `(deny file-write* ...)` | 权限闸先查 canonical 路径，命中即拒（**修补：extra 根覆盖 HOME 时可读到的既有洞**） | bwrap 按现行 tmpfs / ro-bind 遮盖；Windows 仅文件工具层可拒（bash 无内核层，见 §10.5） |
| **H2 系统目录写** | darwin：`/System`、`/bin`、`/sbin`、`/usr`、`/etc`、`/private/etc`、`/Library`；linux：`/usr`、`/etc`、`/bin`、`/sbin`、`/lib`、`/lib64`、`/boot`。**`/usr/local` 保留现行例外**（Intel Homebrew / 手装工具；见 §6.5 待确认） | 写域两态都渲染 deny（confined 本来就全拒） | 权限闸 + WorkspaceFS 双重拒绝（即使 extra 根是 `/usr`、`/etc` 或 `/`） | Linux 现行 ro-bind 对齐；Windows 仅文件工具层 |
| **H3 绕过沙箱控制沙箱外进程 / 应用** | 信号：只允许 self / children / same-sandbox；Apple Events：`(deny appleevent-send)`。**`open` 外部应用不是 H3**——它是可审批资源 `open_external`，继续走 12-24 同意机制 | 现有 `(deny signal)` + 三目标 allow、`(deny appleevent-send)` 不变 | 不适用（进程工具已有自己的归属限制；文件工具无此能力） | `run_js` / bash 仅在 macOS 有此限制；Linux bwrap 不隔离 pid，如实记为不对齐 |

补充硬项（不是负责人三类之一，但安全上必须保持不可协商）：

- **H4 项目规则目录自身（`.momo/` 整棵子树）**：整个工作空间 `<workspace>/.momo` 子树不可被 agent 写入 / 删除 / 改名——OS 沙箱对 `.momo` 子树加硬拒（`(deny file-write* (subpath <workspace>/.momo))` + 对 `.momo` 目录自身加结构性 `literal` deny〔create / unlink / rename〕，路径不存在也挡创建；不可被批准、不出现可批准集合），文件工具权限闸对 `.momo` 子树的任何写操作硬拒、无审批卡。只保护 `.momo/permissions.json` 一个文件不够：agent 可以对父目录 `.momo` 做 rename / delete 把项目规则整个拿走。项目规则是给人维护的；用户在沙箱外 / 应用内显式 UI 动作编辑不受限（不经过 agent 权限闸）。
- **文件工具 `.git` 硬保护**（沿用既有 `WorkspaceFS`）：`.git` 目录下除 `.git/hooks`、`.git/config`（问，见 §7）以外的路径继续禁止文件工具写；bash 写其余 `.git` 内部（index / objects / refs）属于正常 git 操作，不受此条。
- 现行 **browser policy**、**任务升级确认卡**等不并入硬边界清单。

### 6.2 硬边界不可被放开（不变量）与 Seatbelt 固定顺序

1. `PermissionService` 求值时先跑硬边界，命中即 `deny` 且**不进入**规则 / 审批；规则里的 `allow` / `ask` 若指向硬边界资源，在校验时被丢弃（或保持 deny 无作用），不弹卡。
2. `renderSeatbeltProfile` 的**规则顺序固定**（Seatbelt 后匹配优先，次序即正确性）：所有硬边界 deny 必须排在全部 allow 之后（含批准路径、一般授权根、`allow default`）。不存在「批准了 `~/.ssh`」的 profile 形态——硬边界根本不出现在可批准集合里；即使 profile 被错误喂进宽授权（如某次把 `~` / `/` 当普通 allow 根），硬边界 deny 在后面也压得住。
3. 文件工具即使获得 extra 根（例如工作空间级授权 `~` 作为普通目录），命中 H1 / H2 / H4 的路径仍拒绝。授权只扩大「允许集合」，硬边界是独立前置否决。
4. 「完全放行（会话级）」也只把 `ask` 视为 `allow`，硬边界 `deny` 不变；`deny` 规则不变（见 §9.3）。

**Seatbelt 固定顺序（唯一真相源；`macos.ts` 文件头与快照锁逐条同步）**

> 实施期修订（2026-12-27，Task 6 及验收修复波）：为同时满足「显式 deny 压过所有 allow」「`/usr/local` 例外不放开 confined 未授权写入」「`/usr/local` 之下受保护配置仍受保护」，实际顺序调整为下方 15 段（原设计草稿 14 段中受保护配置 deny/批准 allow 与显式规则 deny 的次序按此修订；`macos.ts` 快照锁与原则锁已按此落地）。

| 序号 | 段 | 规则形态 | 说明 |
|---|---|---|---|
| 1 | 版本 / 默认 | `(version 1)`、`(allow default)` | `allow default` 恒居首 |
| 2 | 写域基线 | read-only / confined：`(deny file-write* (subpath "/"))`；full-disk：无此行 | `broad` 靠默认放行 |
| 3 | 一般写 allow（非 `/usr/local`） | workspace、tmp、`/private/tmp`、`/dev/null`、`/dev/ptmx`、`/dev/ttys*`（read-only 只留 tmp 与设备，不含 workspace）；confined 动态 extraWriteDirs；用户规则 allow 路径（`ruleWriteAllowPaths`）与普通精确授权（`grantWriteAllowPaths`）中**不在 `/usr/local` 下**的路径 | 动态路径一律在此段；通配 glob 规则不编译进 profile（由工具层求值），硬边界路径在编译前被过滤；宽祖先（`/`、`~`）留在本段而不能覆盖后续 H2 |
| 4 | H2 系统目录写 deny | 现行 darwin 7 条系统目录 `(deny file-write* (subpath ...))`，**所有模式都渲染** | 硬边界；即使第 3 段出现过宽 allow 根也压得住 |
| 5 | `/usr/local` 例外与批准 | full-disk 时渲染 `(allow file-write* (subpath "/usr/local"))`（无条件例外，保留现行 Intel Homebrew / 手装工具行为）；**confined / read-only 不渲染无条件 `/usr/local` allow**，只把 `extraWriteDirs` / `ruleWriteAllowPaths` / `grantWriteAllowPaths` 中等于或位于 `/usr/local` 之下的明确允许路径按 `literal`（exact）/ `subpath`（subtree）渲染在此段 | 保证 confined 下 PATH 目录仍按 §7.2 走审批、不因例外提前放行；`/usr/local` 之下的受保护配置由后续第 6/7 段压住；祖先授权（`/`、`~`）不映射到 `/usr/local` |
| 6 | 受保护配置 deny | 自启动 22 条 + `~/.gitconfig` + 工作空间解析出的 git hooks / config 目录与文件（`subpath` / `literal`）；条目与其符号链接落点（`canonicalPath`）一并保护 | 在 `/usr/local` 例外与批准之后——例外或宽授权根（如 `~`）盖不住受保护条目；`workspaceProtectedPaths` 不参与反向祖先判定（避免工作空间根误报） |
| 7 | 受保护配置批准 allow | scope grant / 规则 / 一次性批准产出的 `literal`（文件）/ `subpath`（目录），路径与条目 canonical 化 | 只有对准受保护条目自身 / 之内的 allow 生效；更宽祖先 allow 不放开受保护条目（`rules.ts`、`WorkspaceFS`、profile 三处一致） |
| 8 | 用户显式写拒绝 | 用户 `file_write` deny 规则的 `literal` / `subpath` 路径（已过硬边界过滤） | 排在全部 allow（含 `/usr/local` 例外、受保护批准）之后——显式 deny 压过它们 |
| 9 | H1 凭据目录 | `(deny file-read* (subpath ...))` + `(deny file-write* (subpath ...))` | 硬边界；读、写都在所有 allow 之后，永远不会被放宽 |
| 10 | H4 `.momo` | `(deny file-write* (subpath "<workspace>/.momo"))` + `(deny file-write* (literal "<workspace>/.momo"))`，目录项与其 `canonicalPath` 落点同时渲染（悬空 / 现存符号链接） | 硬边界；整棵子树与目录自身结构操作，不可批准；Task 1 探针结论保留 literal 形态 |
| 11 | 受保护项父目录与祖先 deny | 工作空间 git 受保护条目的直接父目录（如 `<ws>/.git`、worktree gitdir、外部 hooksPath 父目录）各 `(deny file-write-create (literal P))` + `(deny file-write-unlink (literal P))`（防整目录换位）；`~`、`~/Library`、`~/.config`、`~/.config/fish` 各 `(deny file-write* (literal ...))`（Task 1 `ANCESTOR_DENY_MODE='literal'` 回退，保留 §6.6 误伤） | 硬边界；在全部 allow 之后；父目录结构性拒绝不拦 `.git` 内部正常 Git 写与获批 hooks/config 写入 |
| 12 | 硬操作 deny | `(deny sysctl-write)`、`(deny mach-priv-task-port)` | 按 Task 1 探针结论两项均为 `false`，不渲染（§17） |
| 13 | 信号 / Apple Events | `(deny signal)` → `(allow signal (target self) (target children) (target same-sandbox))`；`(deny appleevent-send)` | 顺序不可换（先拒再放三目标） |
| 14 | mach-lookup（open） | 未允许时三条 `(deny mach-lookup (global-name ...))`；允许时不渲染 | 位置固定在 Apple Events 之后、network 段之前 |
| 15 | 网络段（恒为最后一段） | `deny`：`(deny network*)`；`mediated`：`(deny network*)` 后追加 loopback / 代理端口的放行；`unrestricted`：无 | 受域名约束模式的例外 allow 跟在 `(deny network*)` 之后（「network 段恒最后一段」；快照锁同步） |

- 快照锁 + 原则锁同步更新：allow 行只允许 `(allow default)`、写域 / 设备放行、`(allow file-write* ...)`（一般、用户规则、精确授权与受保护批准）、`(allow signal ...)`、H2 的 `/usr/local` 例外、网络 mediated 的 loopback 例外；其余 allow 形态仍是红线。
- 硬边界 deny 位于第 4、6、8–12 段，全部在 `allow default`、写 allow、`/usr/local` 相关的允许、受保护批准 allow 之后；没有任何操作能通过规则 / 审批把这几段删掉或前移。文件工具侧（不经 OS 沙箱）在 `permission-gate.ts` 与 `WorkspaceFS` 中执行同一套判定：H1/H2/H4 与受保护配置祖先（`autostartProtectedAncestorDirs` + `/`）先硬拒（不调桥），`.git` 非受保护内部直接拒，受保护条目 forward 命中走 ask 且只接受锚定在条目自身 / 之内的 allow 精度；`isProtectedWritePath` 旧第二份拷贝已删除。

### 6.3 拒绝时的模型提示

- 硬边界被拦时结果尾部给**固定说明**（区分凭据目录 / 系统目录 / 进程与应用控制），告诉模型这是不可授权的安全边界、不要换路径 / 换工具重试；**不弹卡**（不会空转）。
- H1 文件读被 OS 沙箱拦住：现在的写拦截提示逻辑不得弹出写授权卡（与 D1 同一分类器，见 §6.4）。
- 审批卡永远不列出硬边界目标；规则校验失败给人话（「该路径属于不可授权的系统目录 / 凭据目录，不能添加 allow 规则」）。

### 6.4 D1 的根治：沙箱拒绝分类器

现行 `detectWriteBlocked` 只看错误签名（`EPERM` / `Operation not permitted` / `Permission denied` / `Read-only file system`），分不清「写被拦」还是「`ps` / `kill -0` / 信号 / 只读系统调用被拒」，再把命令文本里的任意路径 token（如 `/dev`）当写目标归一，于是弹出写授权卡或孤儿卡。

新设计改为**单一分类器** `classifySandboxDenial`（住 `sandbox/permissions/denial-classifier.ts`，主进程迟到兜底与子进程收尾两处共用；`splitProtectedWrite` 与旧 `detectWriteBlocked` 收敛为它的薄包装或删除）：

1. **只对沙箱化 `tag`**（`seatbelt/*`、`bwrap/*`，且非 `unsandboxed:*`）生效。
2. **先判非写**：命中已知非写拒绝形态（信号 / 进程查询错误文案、`ps` / `setuid` 的 `forbidden-exec-sugid` 表现、`osascript` / Apple Events、显式读写之外的 `Operation not permitted` 无写语义证据）→ `{kind:'not-a-write', ...}`，不弹卡、不进等待，只给普通结果（D1 的两个场景都落这里：默认写域回合不再挂起；full-disk 不再多孤儿卡）。
3. **再看有没有可授权目标**：从错误行抽取路径 → 规范化为可授权具体路径（受保护配置按条目自身，不归并 HOME；普通越界按最近存在目录）。**抽不到或归一后为空 → 不弹卡**，结果附固定说明（旧行为会落「未能定位」卡或通配拒绝记忆；一并收掉）。
4. 命中硬边界（凭据 / 系统目录 / 规则文件）→ `{kind:'hard-forbidden'}`，只附固定提示。
5. 命中共可审批资源（受保护配置 / 普通越界路径）→ `{kind:'approvable', resource, targets}`；写授权（或新权限层）才弹卡。**审批卡只在存在可授权路径目标时出现**。
6. full-disk / 较宽 / `完全放行` 与 `tag` 的组合不再靠 `FULL_DISK_TAG` 特判跳过：分类器按当前有效策略判定（较宽下剩 EPERM 的只剩硬边界 / 受保护路径，按上两条处理）。D1 的 full-disk 孤儿卡因此消失。

分类器同样消费子进程 `write-blocked-report` 与 `inspectEventBatch` 两条上报链（统一字段：`kind`、`targets`、`resource`、`command`），旧 `WriteBlockedSignal` 字段只增不改（`dirs` 保留给旧卡 / 远程代答适配层）。

### 6.5 七项待定第 3 项与例外

- **`iokit-open` 全类放行**：接受（硬件访问面与普通应用相同；GPU / 硬件编码刚需，收窄很脆）。设计文档记「负责人已接受」（待确认）。
- **`sysctl-write`、`mach-priv-task-port`**：作为硬边界收紧候选，进入 Task 0 探针（§14.1）：在真实 seatbelt 上验证加 `(deny sysctl-write)` / `(deny mach-priv-task-port)` 后常用命令（与 12-24 探针 E8 同一套 14 条 + GPU 探针）行为不变；通过则在 macOS profile 硬边界段加拒，不通过则保留 `(allow default)` 带出来的放行并记录「知悉」。
- **`/usr/local` 例外**：保留（Intel Homebrew / 手装工具；现行 `FULL_DISK_WRITE_REALLOW`，Linux 同样）。本设计把它列为 H2 的显式白名单例外；若负责人要求也纳入硬拒，移除 re-allow 并把工具装到 `/usr/local` 改成审批（默认不建议，见 §16）。**实施期修订（2026-12-27）**：无条件 `/usr/local` re-allow 只在 full-disk（整台电脑 / 较宽）渲染；confined / read-only 下 `/usr/local` 仍按 §7.2 走 ask / 批准，仅把等于或位于 `/usr/local` 之下的明确允许路径渲染在 H2 之后（避免普通 PATH 目录审批未做就被例外放行）；`/usr/local` 之下的受保护配置条目仍受受保护 deny 约束（受保护 deny 段排在例外之后，见 §6.2）。
- **凭据外的读**：`~/.docker` 读保持开放（2026-12-19 裁定接受 Docker 守护进程副作用）；`~/.gitconfig` 不在 H1，转入受保护可审批（§7.4）。

### 6.6 祖先目录 literal deny 误伤（第 5 项）

现行 `protectedWriteAncestorDirs`（`~`、`~/Library`、`~/.config`、`~/.config/fish`）各渲染一条 `(deny file-write* (literal <祖先>))`，堵住了「把备好目录整个 rename 到祖先路径上」的落位，但也拦了 `utimensat` / `chmod` / `xattr` 等元数据操作。

**方案（探针驱动，Task 0）**：把祖先的 deny 从「全 `file-write*`」细化为「只拒结构性改动」——`file-write-create` / `file-write-unlink` / `file-write-rename`（或探针确认的等价操作集，Seatbelt 操作名以真实内核为准）：

- 验收 1（误伤消除）：`touch ~`、`chmod 755 ~`、`xattr -w ... ~`、`rsync -a src/ ~/`（文件传得进去且 exit 0）、`tar` 带 `./` 条目解到家、`cp -Rp src/. ~/`、`touch ~/.config/foo` 等都成功（或至少在无 `~/.config` 时 `mkdir ~/.config/x` 成功）。
- 验收 2（洞仍堵）：`rename` 把目录替换 / 落位到 4 个祖先路径上仍被拒（用与修复波 I1 相同的攻击探针复现攻击失败）。
- 若探针发现某操作名不可用或无法同时满足 1 / 2：回退现行 literal deny，并把已知误伤留在 §15 已知限制，不硬推。

细化后 22 条清单条目里的文件自身经过审批放行（§7.4）走相似的操作级思路：条目自身的 `subpath` deny 保留，批准后只对**条目自身**追加 allow（见 §7.4 / §8.4）。

## 7. 权限规则层

### 7.1 资源类型与匹配语义

| 资源 | 规则字段（示例） | 匹配 | 作用面 |
|---|---|---|---|
| `file`（read） | `{ "type":"file", "op":"read", "path":"~/notes/**", "effect":"ask" }` | 规范路径 glob：`*` 单段、`**` 递归、`~` 展开；目标先 canonical（逐段解 symlink + NFC + darwin/win32 大小写折叠，复用 `policy.ts` 既有两个归一化函数）；相对路径在项目规则里相对 workspace 根，在用户规则里只接受 `~` / 绝对路径 | 文件工具（读 / 搜索 / 列目录）全支持三条 effect；bash 仅支持 `deny`（OS profile 追加 `(deny file-read* ...)`，读 `ask` 在 shell 不可交互，降级为 `deny` 并在提示里说明） |
| `file`（write） | `{ "type":"file", "op":"write", "path":"~/.zshrc", "effect":"ask" }` | 同上 | 文件工具（写 / 编辑 / 删除 / 移动 / patch 目标）全支持；bash（OS profile：`allow` → 受保护 deny 之后追加 literal / subpath allow；`deny` / `ask` → 渲染 deny + 拒绝分类器弹审批卡，批准后该次 / 持久生效重试，见 §8.4） |
| `external_directory` | `{ "type":"external_directory", "path":"../shared", "effect":"ask" }`（可选 `op:"read"|"write"`，默认 both） | 目录根（subtree），相对路径按项目规则相对 workspace 根 | 文件工具访问 workspace 外路径时的「外部根」许可（相当于 Codex writable_roots / Claude add-dir / OpenCode external_directory）：`allow` 自动加入该作用域可访问根（读 / 写按 op）；`ask` 弹卡、批准按作用域落 grant（一次 / 会话 / 工作空间 / 永久规则）；`deny` 拒。**它决定文件工具能否出 workspace；`file` 规则再在根内细粒度收紧或放开** |
| `command` | `{ "type":"command", "prefix":"git push", "effect":"ask" }` | `prefix` 为按空白切分的词序列前缀，**词边界精确**（`git push` 命中 `git push origin`，不命中 `git pushx`）；大小写敏感；命令文本先按顶层 shell 操作符（`;`、`&&`、`||`、`|`、`&`、换行，尊重引号）拆成简单命令，逐段判；即可选 `*` 通配单段参数 | bash 预执行闸（子进程向主进程 `permission:check` 提交命令文本）。**明确不是安全边界**：变量展开、`bash -c`、脚本、解释器内字符串都能绕；文档与设置 UI 必须写明。`allow` 可压过预设 / `ask` 规则同一命令；`deny` 仍最高（高于 allow） |
| `network` | `{ "type":"network", "host":"*.github.com", "effect":"ask" }`（可选 `port`，缺省全部端口） | 主机名：精确或子域（`*.example.com` 匹配子域，按 dot 边界，不匹配 `badexample.com`）；IP 字面量按字符串匹配；用于 HTTP(S) 代理的 CONNECT / 请求主机 | 受域名规则约束时的 shell 网络（§10）、webfetch（请求前 `permission:check`，含重定向目标复核）|
| `open_external` | `{ "type":"open_external", "effect":"ask" }`（无目标维度，整体放行） | 整体 | `request_open_external` 申请、seatbelt 的 `/open` tag；四粒度作用域；全局 `always` / 会话旧授权迁移为 allow（§12） |

规则形状（用户全局与项目文件同构，`version:1`；**五种资源类型均可出现在两类文件中**——项目文件没有类型白名单，`command`、`open_external` 也能写，其中 `allow` 需信任）：

```json
{
  "version": 1,
  "defaults": { "network": "ask" },
  "rules": [
    { "type": "file", "op": "write", "path": "~/.zshrc", "effect": "ask" },
    { "type": "file", "op": "write", "path": ".env", "effect": "ask" },
    { "type": "external_directory", "path": "../shared-docs", "effect": "ask" },
    { "type": "command", "prefix": "git push", "effect": "ask" },
    { "type": "network", "host": "*.internal.example.com", "effect": "allow" },
    { "type": "network", "host": "metadata.google.internal", "effect": "deny" }
  ]
}
```

- **`defaults` 合并顺序（固定）**：① 预设基础默认值（§9.1）；② 用户规则 `defaults` 覆盖预设（用户显式配置，可允许 / 收紧 / 放宽）；③ 项目规则 `defaults` 只能在当前有效默认值上**收紧**（严重度 `allow < ask < deny` 取 max；比 current 更松的值忽略并 warn，即使项目已信任也不放宽；允许给 `network` / `file` / `external_directory` 等类别设置）。`完全放行` 模式下 ask 仍按 §9.3 降级为 allow。未知类别 / 非法 effect 丢弃并 warn。
- 校验在写入 / 读取时：畸形 JSON / 非法 type / effect / 空 pattern / 超长（单条 ≤ 512 码点、规则数 ≤ 500）→ 丢弃该条 / 整文件并 warn + 设置页可见提示（不抛到主流程）；硬边界资源命中 allow / ask → 丢弃并 warn；`~` 在项目规则里允许（但 allow 需信任）；目录通配 `..` 越界不禁止（规则本来就描述任意路径，匹配目标时 canonical）。

### 7.2 规则来源与优先级

**来源**

1. **内置硬边界**（代码常量，不是规则；永远最高）。硬边界区域 = §6.1 三类 + H4 规则文件。
2. **用户全局规则**：`kv_store` 键 `permission_rules_user_v1`（JSON，version 1）——设置页 / 审批「永久」写入；跨工作空间生效；可列出、删除、撤销；随应用数据保留，不走 workspace / session 清理。
3. **项目规则文件**：`<workspace>/.momo/permissions.json`（见 §7.4，受信任后 allow 生效）。
4. **会话授权 grants**：`kv_store` `permission_grant_session_<聊天会话 id>`（JSON 数组）——审批选「本会话」落地；通过 `resolveStreamOwner(streamSessionId)` 解析到聊天会话，派发出去的子 agent 共享（与现行写授权 / 打开外部应用同口径）。
5. **工作空间授权 grants**：`kv_store` `permission_grant_workspace_<workspaceId>`（JSON 数组）——「本工作空间」落地；随 workspace 删除清理。
6. **一次性授权**：主进程内存 `once` 表（按 `requestId` / 调用令牌，即用即销；不落库）。
7. **模式默认值**：预设（§9）；无规则命中时使用。

**优先级（对单个资源求值）**

```
1. hard forbidden            → deny（不可审批，不进 2–5）
2. 任一匹配规则为 deny       → deny
3. 任一匹配规则为 allow      → allow（含审批落地的 grants / 用户规则 / 已信任项目 allow / once）
4. 任一匹配规则为 ask        → ask
5. 否则用模式默认值           → allow / ask / deny
```

- **来源合并**：用户规则 + 已信任项目规则的 allow + 作用域 grants（会话 ∪ 工作空间 ∪ 一次性）合并对所有匹配结果取上表优先级。项目规则未信任时 **deny / ask 仍生效、allow 忽略**（收紧不能藏、放宽必须信任）。
- **审批与 ask 的关系**：四粒度审批的产物都是 allow 层条目（`once` 内存 / session、workspace grants / 永久用户规则），因此**压过触发它的 ask 规则**——不会出现「批准后下一次又弹同一张卡」。审批**不改写 / 不删除**原 ask 规则；显式 deny 规则永远不能通过审批绕开（不弹可批准的卡）。
- **多条同效匹配**：结果同一，不纠结先后；没有「last match wins」。
- **变更生效时机**：规则 / 授权变更在主进程生效，**下一次工具调用 / 下一次 spawn** 生效；已经在跑的命令不变（与现行授权即时重试语义一致；等待中的调用由审批结果直接放行重试）。
- **多规则与 hard**：规则校验丢弃指向硬边界的 allow/ask，因此不存在 allow 压 hard。
- **项目规则与用户规则冲突**：按上面优先级（都 deny → deny；deny vs allow → deny；allow vs ask → **allow 胜出**——显式 allow 压 ask，审批授权同一层；ask vs ask → ask；allow vs allow → allow；都没命中 → 默认），不做「项目覆盖用户」例外。想强制拦住必须写 deny（deny 高于任何 allow）；项目作者不能靠 ask 拦住用户显式 allow。

### 7.3 默认值矩阵（模式预设）

见 §9.1 表。模式默认值只在没有任何显式规则 / 授权命中时生效。

### 7.4 受保护但可审批的配置路径（受保护清单的「降级」）

现行 `autostartProtectedPaths` 22 条从「无出口硬拒」改为「默认 ask（受保护可审批）」——仍是**独立于普通越界路径的受保护类**（即使在较宽 / full-disk 下也必须 ask，不是依靠写域默认拒）：

- 自启动类：现有 22 条（LaunchAgents、zsh/bash/ksh/tcsh/login 启动文件、fish `config.fish` / `conf.d` / `functions` / `completions`、`.curlrc`、`.inputrc`、`.xonshrc`、`.config/nushell`）。
- git 配置类：`~/.gitconfig`、工作空间 `.git/hooks`、工作空间 `.git/config`（含 worktree / submodule 的 gitdir 指针实际位置；`.git/hooks` 解析还须尊重 `core.hooksPath` 指向的目录，若在外部也一并保护——见 §7.5）。
- 祖先目录的结构性保护仍保留（§6.6，硬边界的一部分：只拒 create / unlink / rename，不拒元数据）。
- **不**属于受保护类：`~/.docker/config.json`（2026-12-26 裁定保持可写，Docker 日常操作；已知风险保留）、PATH 目录（`/opt/homebrew/bin`、`/usr/local/bin`、`~/.local/bin`、`~/.cargo/bin`）——在「仅工作空间」下它们是普通越界路径（默认 ask、可审批）；在「较宽」下可直接写（保留装工具的核心价值）。
- 受保护类在预设下的默认：只读 → deny；仅工作空间 / 较宽 → ask；完全放行 → allow（规则 allow 可压过 ask；规则 deny 仍拒绝）。

**批准后的授权键（仅受保护类）**：不再经 `normalizeGrantDirs` 归并到 HOME 第一级；文件类条目（`~/.zshrc`、`~/.gitconfig` 等）批准为**精确路径**（profile `literal`）；目录类条目（`.git/hooks`、fish `conf.d`、`LaunchAgents` 等）批准为**该目录子树**（profile `subpath`）。卡上显示的规范路径即所授（保持「显示即所授」）。

### 7.5 `.git/hooks` 与 `.git/config` 的解析

- 文件工具：`WorkspaceFS` 的 `.git` 硬保护继续拦 `.git` 其余路径；`.git/hooks`、`.git/config` 这两个（含 worktree/submodule 指针、`core.hooksPath` 指到的目录）不再抛普通 `.git` 错误，交权限闸按受保护 ask 处理（文件工具写 `.git/hooks` 需要用户审批，卡带真实路径与 diff）。
- bash：`renderSeatbeltProfile` 在受保护清单里加入工作空间解析出的 hooks 目录与 config 文件路径（`subpath`/`literal` deny），批准后追加 allow。解析失败（不是 git 仓 / 读不了）不阻止沙箱渲染，仅不额外加这两条。
- `core.hooksPath` 指向的目录若在 workspace 外（如 `~/.config/git/hooks`），按它的规范路径同样保护（受保护类 ask；`.gitconfig` 本身已 ask）。
- `~/.gitconfig` 同样影响 `git` 所有仓库的 `core.hooksPath` / `core.fsmonitor` / `core.sshCommand`，所以同档。

## 8. 审批升级层

### 8.1 统一请求

- **唯一服务** `PermissionService`（主进程 `sandbox/permissions/service.ts`）：持有所有在途申请（`requestId` 唯一、按到达顺序 FIFO 队列展示）、判定资源、广播卡片、结算、超时（默认 10 分钟；与现行写等待 / 打开外部应用一致）、运行时退出清理、`readonly` 立即拒绝、无窗口 → 拒绝、并发去重。
- **请求字段**（协议叶子 `sandbox/permissions/protocol.ts`，零 electron 依赖，主进程 / runtime 子进程 / renderer / preload 共用同一份契约；新字段只增不改旧字段）：

```ts
type PermissionScope = 'once' | 'session' | 'workspace' | 'forever';
type PermissionEffect = 'allow' | 'ask' | 'deny';
interface PermissionResourceView {
  kind: 'file_read' | 'file_write' | 'external_directory' | 'command' | 'network' | 'open_external';
  targets: Array<{ display: string; canonical: string; match: 'exact' | 'subtree' }>;
  command?: string;          // bash / run_js 时为命令原文（≤200 字，与现行卡同限）
  diff?: { text: string; truncated: boolean }; // 文件工具已知内容变更时的 unified diff（≤8KB，二进制 / 过大则无）
  host?: string;             // network 时为待访问主机
}
interface PermissionRequest {
  requestId: string;
  resource: PermissionResourceView;
  agentName: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  streamSessionId: string | null;
  scopes: PermissionScope[];  // 可用粒度（解析不到会话时无 session；无工作空间时无 workspace）
  expiresAt: number;
  riskNote?: string;          // 如「受保护配置：修改后沙箱外进程会加载」/「域名：联网请求」
}
```

- **卡片**：统一 `PermissionRequestCard`（视觉吸收现行 `OpenExternalRequestCard` 与 `HumanRequestPanel` 的 tool_gate 卡；新 UI 走 `momo-ui-preview-rules` 静态预览门禁并出 `.omo/previews/…`）：显示资源类型、规范目标路径 / 命令 / 域名、来源 agent + 会话 / 工作空间、风险说明、diff 折叠区（有则显示真实 diff）、过期时间、队列「后面还有 N 项申请」；按钮：**拒绝 / 只这一次 / 本会话 / 本工作空间 / 永久**（不可用粒度禁用并附一行说明；五按钮布局由预览定稿）。
- **答复通道**：沿用 `human:answer`（本地）/ 远程代答；新增可选 `scope` 字段（`HumanAnswerInput` 加 `scope?: PermissionScope`；旧客户端不带时：approve 默认 `session` 保持既有语义，deny 不变）；`handleToolGateAnswer` 改为把 scope 交 PermissionService 落地（修掉「允许本次也写会话」）。`request_open_external` 走同一服务 / 同一卡的通道（保留其独立工具入口与 payload 语义；原 `open-external:*` 通道在新版保留为兼容适配 / 测试面）。
- **等待与结算**：
  - 子进程侧阻塞型申请（bash 写被拦、文件工具、命令 ask、webfetch、网络代理）：主进程 `ask()` 的 Promise / 等待表给结果；批准后等待方按新策略重试或继续，拒绝 / 超时立即返回明确文案（沿用 `formatWriteDeniedResult` 等先例）。
  - **只这一次**：结果随答复直接回传给这一次调用（`once` 表项用完即删 / 调用 abort 即删），不写任何 kv。对 bash 的「拒绝后重试」形态，一次授权随该请求的重试命令生效（同一次调用内最多重跑一次；后续新调用不再带）。
  - **本会话 / 本工作空间 / 永久**：写 grant / rule 后，当前等待的调用按 updated effective 重试；后续调用按规则 / grant 直接 allow。
  - 同一生成物（同 session + 同资源 + 同 scope 的重复请求）在途单飞（去重），避免两次点击 / 双链刷两张一模一样的卡；不同资源按 FIFO 排队。
  - 结算统一广播 `permission:settled`（撤回卡片，照 open-external 终审修复波 I1 的先例）；任何出口（答复 / 超时 / 运行时退出 / readonly 拒 / 无窗口）都广播，未入表的路径不广播。
- **远程代答兼容**：hub `task.answer` 的 approve 仍映射 `session`（保持既有委派语义；`delegation-answer.ts` 的 `grantDirs` 改调 PermissionService 的 session grant）；后续 hub 协议若加 scope 字段可透传。

### 8.2 四个粒度的语义与存储

| 粒度 | 适用范围 | 生效 / 存活 | 落库位置 | 清理 |
|---|---|---|---|---|
| **只这一次** `once` | 这一次工具调用（bash：这次被拦命令的重试；文件工具：这次调用；文件多目标：该次全部目标；网络：这次命令 / 这次请求；open_external：下一笔 bash 命令的一次性租约，见下） | 用后即销；调用 abort / 超时 / 结束即清；不跨工具调用 | **不落库**（主进程内存） | 结算 / 运行时退出清理；表大小上限（如 500）；不持久化 |
| **本会话** `session` | 当前聊天会话及其派发子 agent（`resolveStreamOwner` 同口径） | 会话内持续，重启应用保留（与现行会话写授权同） | `kv_store` `permission_grant_session_<会话 id>` JSON 数组（每个 grant 一条，含资源类型 / 具体匹配 / 创建时间 / 来源 requestId） | `clearSessionGrants(sessionId)`（会话删除、工作空间拆除、只读委派 `applyRunPolicy` 清零）一并清；设置页可逐条撤销（**D2 修复**：列出会话级授权，带会话标题） |
| **本工作空间** `workspace` | 该 workspace 下所有会话 | 工作空间内持续，重启保留 | `kv_store` `permission_grant_workspace_<workspaceId>` JSON 数组 | `clearWorkspaceGrants(workspaceId)`（工作空间拆除）清；设置页按工作空间分组列出可删 |
| **永久** `forever` | 全部工作空间 / 会话 | 长期，重启保留 | 追加到用户全局规则 `permission_rules_user_v1`（**保存为 allow 规则**，同资源 matcher；不是数组之外的隐性状态）；设置页规则列表可见可删 | 由用户删除规则；不随 workspace/session 清理 |

**各资源经审批落地的匹配（显示即所授）**

- 受保护配置路径：文件 → `exact`（literal）；目录 → `subtree`（subpath）。普通越界写：沿用「最近存在目录」归一（目录 subtree），但**不再把 `~/.zshrc` 归并成 `~`**——受保护条目先按 entry 自身归一。若目标是 `/Users/x/notes/a.txt` 且最近存在目录 `/Users/x/notes`，卡上显示并授 `/Users/x/notes`（与现行卡一致）；若目标是 home 根文件 `~/foo.txt` 这种最近目录为 `~` 的普通路径，卡面明确显示 `~`（所授即所见），用户可拒绝或用更细规则。
- 外部目录：`subtree`（授权后加入可访问根，读 / 写按请求 op）。
- 命令前缀 ask：**永久 / 会话 / 工作空间**保存的 allow matcher 是「触发请求的那条具体命令词前缀（该次命令去掉重定向 / 引号细节的词序列起点）」——为安全起见取**完整简单命令词序列**作为精确前缀（不含通配），避免一次「永久」把整个 `rm` / `curl` 全放开；更宽的前缀由用户在设置规则里手写。只这一次只放该次完整命令。
- 网络域名：保存**具体 host**（不是通配）；`*.example.com` 的宽规则由用户手写，审批不自动放宽。
- open_external：无 target 维度，整体 allow；「永久」写一条 `{type:'open_external', effect:'allow'}` 用户规则（替代现行 `sandboxOpenExternalPolicy='always'`，兼容读取见 §12）。**只这一次**的语义：这是申请工具、真正执行 `open` 的是下一条 bash 命令——批准后下发一个**一次性命令租约**（键 = 聊天会话 id；**仅下一条 bash 命令**在 spawn 时获得 `openExternal=true` / `/open`，**不论该命令是否真的调用 `open` 都在 spawn 时消耗**；2 分钟内未 spawn 自动失效；同一聊天会话并发多条命令时以审批后第一条 spawn 的命令为准；`run_js` 没有会话上下文、不参与也不消耗租约，它只跟随用户全局规则里的 `open_external` allow）。卡上写「只对接下来这一条 bash 命令生效（用不用都会消耗）」，避免批准被意外消耗的误解。

### 8.3 文件写入的 diff 展示

- 文件工具（`write_file` / `edit_file` / `mv` / `rm` / `apply_patch` / `office_copy` 等）：在调权限闸之前已知目标与内容时，生成 `diff`：
  - 文本写 / 编辑 / patch：统一 diff（旧内容 vs 新内容；新建文件显示 `+` 段；删除文件显示 `-` 段），超过 8KB 截断并标 `truncated: true`；二进制 / 读不了旧内容 → 只给对方大小 / 操作类型与说明。
  - `mv` / `rm`：显示源 → 目标与操作类型，无 diff。
  - 多文件（apply_patch）：逐目标列出，diff 合并 / 折叠；一次审批覆盖该调用的全部目标（显示总路径数，全部同作用域落地）。
- bash / run_js：无可靠 diff（命令是任意程序），卡显示命令原文 + 命中的规范路径目标；**不谎称 diff**。

### 8.4 沙箱拒绝后的重试路径（bash）

1. 命令被 OS 沙箱拒绝 → 分类器判 `approvable`（目标为受保护配置或普通越界路径）→ 子进程上报 `permission:check` 请求（带 command、cwd、extracted targets、streamSessionId）。
2. 主进程建在途请求（会话可达时插 `human_requests(kind='tool_gate')` 扩展 payload `permission`，带 deadline 15min / `timeoutPolicy: deny_and_wrap`；payload 保留旧 `toolGate` 字段兼容旧 UI / 远程）。
3. 用户选 scope：
   - `once`：返回一次性允许目标（子进程把临时 allow 路径塞进这次重跑 spawn 的 policy；重跑一次；不再保留）。
   - `session` / `workspace` / `forever`：PermissionService 写 grant / rule → 子进程经 `net-trust-op effective` 拉新策略（或由答复载荷直接带新有效策略，二选一由计划定）→ 重跑（沿用 `runWriteGate` 最多 3 轮）。
   - `deny` / 超时 / abort：返回拒绝文案（与现行文案一致；`取消` 立即停）。
4. 重跑后若仍被同一硬边界 / 规则 deny 拦住：按新的分类结果直接返回固定提示，不二次弹同一张卡（单次调用同目标已在途 / 已拒绝记忆 TTL 沿用）。
5. `full-disk` / 较宽下只可能剩下硬边界 / 受保护配置；分类器按 §6.4 处理，不再因非写 EPERM 弹孤儿卡。

### 8.5 后台命令与并发

- 后台命令（`run_in_background` / 到点转后台）：OS 策略在 spawn 时定型；**审批放行后的重试**沿用现行 `gateEndedCommand`：已结束的后台命令在第一次读取命中时走同一门控循环并按原形态重启（显式后台仍显式后台，到点转后台重新前台启动），新编号；运行中的后台读取仍只追加提示不弹卡（保持设计 §6.4）。
- 网络代理的 `ask` 发生在连接进行中：代理持有该连接等审批结果（最长 10 分钟）；批准则继续隧道，拒绝 / 超时 403 或直接关闭连接；不重启命令。
- 并发：多会话 / 多子链各自的请求按 requestId 独立；同一 stream 的多个网络 ask 可同时在途（FIFO 显示）；单飞去重键 = `sessionId + resource canonical key + kind`。

### 8.6 与既有审批面的关系

- **`human_requests(tool_gate)`**：会话内工具阻塞型权限申请继续落行（扩展 payload），继续走 `human:answer → answerHuman → setToolGateHandler` 与 60s sweeper / 15min TTL / 重启孤儿回收 `recoverOrphanToolGates`；改动是 `handleToolGateAnswer` 解析 `scope` 并交 PermissionService（不再无条件 session），以及 `tool_gate` 行的 title / prompt 对非写权限资源给准确文案。远程代答 `handleTaskAnswerRequest` 仍按 approve → session 落地（兼容），保留 `TaskAnswerPorts` 端口注入。
- **`request_open_external`**：工具本身与 `open-external:request/result` 子进程桥保留；主进程处理改调 PermissionService：
  - 规则先判：若有效结果 allow（全局规则 / legacy `always` / session 授权等）→ 直接回已允许；deny → 拒绝不弹卡；ask → 弹同一张 `PermissionRequestCard`（含 four scopes）。
  - 保留现行保护：仅 darwin、只读拒绝、`session-gone`、`always already`、无窗口拒绝、运行时退出清理、同请求先到先得、10 分钟超时。
  - 旧 `OpenExternalChoice = 'deny' | 'session' | 'always'` 的 IPC 保留兼容（`session` → scope session；`always` → `forever` 规则；在线测试可继续用）；新 UI 走四粒度。
  - 生效：批准 `session` / `workspace` / `forever` 后下一次 spawn 的 `allowOpenExternal` 为 true（`effective` 下发，seatbelt 不渲染三条 mach-lookup deny，tag 带 `/open`）；`once` 走一次性命令租约。
- **`write-grant` 旧 IPC**（`sandbox:grantWrite` / `denyWrite` / `listWriteGrants` / `revokeWrite`）：保留形状，内部委托 PermissionService / 新 grant 存储；`listWriteGrants` 保持给旧 UI 的字段并补新数据（`listWorkspaceGrants` 兼容）。`InFlightPanel` 的行内授权 / 拒绝按钮改调统一 scope（行内快速授权默认 session 保持，可点开详情 / 卡片）。
- **只读委派 / hub**：`isReadonlySession` 即时拒逻辑收进 PermissionService（`readonly` 会话所有 `ask` 直接 deny，含网络 / open external / 文件工具；任务书前缀保留）。`applyRunPolicy('readonly')` 改为设只读会话标记 + 清所有 session 权限（沿用 `clearSessionGrants`）；`sandbox` / `confirm` 映射见 §9.4。
- **`tool_gate` 的 db-pro 载荷**（插件 `db` 写请求）：保持既有「无审批 scope，每次批准」路径，不被 PermissionService 改写（仅共享 handle 分派）；`isDbGatePayload` 旁路保留。

## 9. 模式预设

### 9.1 预设表

| 维度 / 资源 | 只读 `read-only` | 仅工作空间 `workspace`（默认） | 较宽 `broad` | 完全放行 `full-allow`（**仅会话级**） |
|---|---|---|---|---|
| 写 workspace + tmp | tmp 允许；workspace **拒** | 允许 | 允许 | 允许 |
| 写普通外部目录（文件工具 / bash） | 默认 deny | 默认 ask | 默认 allow | 默认 allow |
| 受保护配置（§7.4） | 默认 deny | 默认 ask | 默认 ask | 默认 allow（硬边界除外） |
| 硬边界 H1–H4 | deny | deny | deny | deny |
| 文件工具外部目录（external_directory 默认） | deny | ask | allow | allow |
| 文件工具读 workspace 外路径 | 默认 deny（规则 allow 除外） | ask | allow（硬边界读仍拒） | allow |
| 执行 bash 命令 | 允许（OS 只读沙箱约束） | 允许 | 允许 | 允许 |
| 命令规则 `ask` | 仍 ask（弹卡） | ask | ask | **跳过审批（视为 allow）** |
| 网络默认 | deny（同现行 `networkPolicy=deny`） | 沿用 `networkPolicy`（默认 allow） | allow | 沿用且 ask→allow |
| 网络域名规则 | 规则可覆盖（allow 可放宽默认 deny；用户 / 项目规则） | 规则照常 | 规则照常 | deny 规则仍 deny，ask→allow |
| 打开外部应用默认 | deny（不弹卡？allow 规则可开；见 §9.2） | ask（现行 request） | ask | ask→allow |
| 审批卡 | 默认 deny 不弹卡；显式 ask 规则仍弹 | 弹 | 弹 | **不弹**（ask→allow） |
| 可被项目 / 用户规则收紧 | 是 | 是 | 是 | 是（deny 保留） |

- `只读` 对 bash：macOS profile 改为「除 tmp / 必要设备（`/dev/null`、ptmx、ttys*）外拒全部写」——**workspace 不写**（新增 `writeScope: 'read-only'` 或 policy 字段；Linux bwrap 以 `--ro-bind workspace` 对齐；Windows 工具层仅尽量）。文件工具所有写直接 deny（除非显式允许规则）。读取正常（H1 凭据仍拒）。
- `较宽` 与现行 `full-disk` 对齐（全盘可写除 H2 系统目录 + H1 凭据 + 受保护 ask）+ **文件工具也跟随**（修现有不一致）；`较宽` 下 PATH 目录、HOME 普通文件直接允许。
- `完全放行` 只在 `read-only | workspace | broad` 的默认值之上把 `ask → allow`；**硬边界 `deny`、显式 `deny` 规则仍拒**；不改 OS 沙箱 profile 的硬边界；不自动获得硬边界通道（不会允许写系统目录 / 读凭据）。不持久化（内存态，见 §9.3）。

### 9.2 只读模式细节

- 默认 deny 的资源：不弹审批卡（没有 ask 结果）；只有显式 `ask` 规则（用户 / 受信任项目写的）才弹卡——此时弹出且可审批（用户自己配的例外，模式默认值不是铁笼）。「硬边界仍不可审批」。
- open_external 在只读下默认 deny：`request_open_external` 直接回「当前会话为只读模式，不能打开外部应用」（不弹卡）；用户规则 allow 时可开。

### 9.3 完全放行（会话级）

- 仅用户在会话界面 / 会话权限菜单显式选择；**不能**由全局设置、项目规则、agent 工具或审批「永久」写出来。会话级**唯一可选的模式覆盖就是它**；其余预设（只读 / 工作空间 / 较宽）只能在全局设置里选，没有持久化的会话模式字段 / 表列。
- 存在主进程内存 `Set<sessionId>`（key = 聊天会话 id；子 agent 经 `resolveStreamOwner` 归到父会话共享）；切换会话各自独立；**应用退出 / 重启 / 会话删除即清**（不落 `sessions.settings_json` 或任何 DB，防长期残留）。
- 效果：该会话的权限求值把 `ask` 按 `allow` 处理（含网络 ask、受保护配置、外部目录、open_external），`deny` 与硬边界保留；不写任何 grant / rule（不污染其他会话 / 工作空间）。UI 在会话头部给明确徽标（如「本会话完全放行」）与一键关闭，防误以为永久。
- 只读 / 只读委派会话与 full-allow 冲突：readonly 标记优先（不能对只读委派会话开 full-allow）。

### 9.4 设置 / 全局 / 会话解析顺序与 hub 映射

- **模式存放**：全局默认 `permissionMode`（`read-only | workspace | broad`，存 `global_settings`，由 `permissions:*` 或经校验的 `settings:updateGlobal` 写入；迁移见 §12）。**没有持久化的会话 / 工作空间级模式覆盖**（不新增 `sessions.settings_json` 字段或表列；镜像 / 工作空间设置也不覆盖模式）。会话级覆盖只有两个易失状态：
  - 主进程内存 `fullAllowSessions: Set<chatSessionId>`（§9.3；`permissions:setSessionMode` 只接受 `'full-allow' | 'none'`；按聊天会话 id，经 `resolveStreamOwner` 共享给子 agent）；
  - 既有只读委派标记 `readonlySessions`（`markSessionReadonly` / `isReadonlySession`，hub `applyRunPolicy('readonly')` 置位；不是新预设字段）。
- **有效模式解析顺序**：`isReadonlySession(chatSessionId)` → `read-only`（优先；此时禁止 full-allow，设置 full-allow 被拒 / UI 隐藏）；否则 `fullAllowSessions.has(chatSessionId)` 且全局 `permissionMode !== 'read-only'` → `full-allow`；否则全局 `permissionMode`（缺省 `workspace`）。全局只读时全放开关禁用（不能覆盖全局只读）。
- 全局默认 `permissionMode` 迁移：`sandboxWritePolicy: full-disk` → `broad`、`'confined'` / 缺失 → `workspace`；旧字段保留读兼容（§12）。
- 会话模式切换入口（具体 UI 走预览门禁）：会话头部 / 会话权限设置只提供「本会话完全放行」开关（开 / 关）与徽标；没有「按会话切只读 / 工作空间 / 较宽」的 UI。
- **hub `permissionTier`**：
  - `readonly` → 设既有 `markSessionReadonly(sessionId, true)`；`applyRunPolicy('readonly')` 同时清 session 权限并 `fullAllowSessions.delete(sessionId)`。PermissionService 把既有只读标记视为会话级只读覆盖：OS 沙箱按 read-only 预设渲染（workspace 只读）、文件工具写拒、网络 deny、**所有 ask 降级为 deny 不弹卡**。这比现行「只拒越界写」更严，符合只读语义；旧 hub 单测需同步修改（§14.2 必做）。
  - `sandbox` → 预授予镜像 workspace 目录（写新 store 的会话级 grant，`clearSessionGrants` 可清）+ 其余按全局 `permissionMode`（默认 workspace）。
  - `confirm` → 不预授予，按全局 `permissionMode` + 审批弹卡（现行语义不动）。
  - 档位切换解除 readonly（现有 `markSessionReadonly(sessionId, false)` 调用点）后即回到全局 `permissionMode`；`fullAllowSessions` 已被清空，需用户重新选。
- **严格 / 宽松（`sandboxMode strict/permissive`）** 不属于权限模式，保留原名与语义（OS 沙箱探测不可用时的拒不拒跑），设置页仍独立一块，文案避免和「模式预设」混淆。

## 10. 网络域名规则与本地代理

### 10.1 语义与生效条件

- `network` 规则支持 allow / ask / deny；默认网络值：`read-only` / 全局 `networkPolicy='deny'` → deny；其余沿用全局 `networkPolicy`（默认 allow），可被 `defaults.network`（用户 / 项目收紧）覆盖。
- 与现有 `networkPolicy`：
  - `networkPolicy === 'deny'` 仍是总闸：所有出站 / 监听禁（与今天一致，不代理）。
  - `networkPolicy === 'allow'` 且**没有任何网络 deny / ask 规则、默认值也是 allow** → 不启用代理，行为与今天完全一致（直连、`(allow default)` 下网络放行）——兼容最大。
  - 否则进入**受域名约束模式**（`networkMediation = true`）：seatbelt / bwrap 禁直连，只允许到本机代理的出站，子进程环境注入代理地址；代理按域名规则 allow / ask / deny。
- **规则来源**：用户规则 / 受信任项目规则 / grants（会话、工作空间、永久）/ once；「本会话」「本工作空间」允许的域名同样以具体主机条目落地。
- **只这一次**（域名）：针对当前工具调用（命令令牌）的该 host 放行（同一命令内后续连接该 host 复用；命令结束即销）；对 webfetch 就是这一次请求（重定向目标需要另判）。

### 10.2 本地代理（主进程）

- 主进程 `sandbox/permissions/network-proxy.ts`：HTTP 代理监听 `127.0.0.1:0`（随机端口），支持：
  - 绝对 URI 的 HTTP 请求（看 `Host`）；
  - `CONNECT host:port` 隧道（HTTPS；只看目标主机，不 MITM 解密）；隧道建立后不再看内容。
- 每子进程 / 每命令的上下文：`effective` 响应带 `networkToken`（或代理 URL userinfo token），主进程映射 token → `{sessionId, workspaceId, streamSessionId, invocationId}`；子进程设置 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `http_proxy` / `https_proxy` / `all_proxy`（地址指向 `http://127.0.0.1:<port>`，token 放进 URL 或单独头由计划定；代理不信任无 token 连接——直接 407/拒）。
- 每个连接：
  1. 取 host（小写、剥尾点、IDNA 归一；IPv6 带方括号规范化）。
  2. 用该 `invocation` 的权限上下文求值 network 规则（§7.2）。
  3. allow → 转发 / 开隧道；deny → 403 / 立即关闭 CONNECT（日志记 host 与原因）；ask → 若会话为 full-allow 则按 allow；否则调用 `PermissionService.ask()` 弹同一张卡（resource `network`, host），锁住该连接等待（10 分钟）；结果 allow → 按 scope 落地（once token 表 / session grant / workspace grant / 用户规则）并放行，deny / 超时 → 403 关闭。不自动重试已断的请求。
- 本地连接：loopback（`localhost` / `127.0.0.1` / `::1`）不经代理；若受域名约束模式要允许 dev server 自己 listen 与访问 localhost，需要在 seatbelt profile 里对 loopback 有明确放行（探针确认写法），并把代理端口一起放行。**DNS**：代理进程在沙箱外解析域名（用宿主 DNS），沙箱子进程不发 DNS；非代理感知工具直连会被拒（已知限制，见 §15）。
- 并发 / 性能：代理单进程异步转发，不阻塞主进程事件循环太多；对长连接流式透传（`pipe`）；统计与日志不落敏感 URL query。
- 每条请求不做历史缓存；host 规则求值在内存规则表；规则 / 授权变更即时生效。

### 10.3 macOS 沙箱与子进程接线

- `ShellSandboxPolicy` 增加 `networkMode: 'unrestricted' | 'deny' | 'mediated'`（或 `networkEnabled: false` 保留兼容 + `proxyPort` / `proxyLoopback`）（`networkEnabled` 现有布尔保持向后兼容，新增字段只增）。macos profile：
  - `deny`：`(deny network*)`，位于 profile 网络段（§6.2 第 14 段，恒为最后一段）。
  - `mediated`：网络段内先 `(deny network*)`，其后追加放行到 `127.0.0.1:<port>`（及 loopback / 必要 localhost listen 绑定）的例外（探针确认语法，例如 `(allow network-outbound (remote ip "localhost:..."))`）；按 §6.2 固定顺序，网络段仍在全部硬边界之后、profile 最末。
- `sandbox/index.ts` 的 `resolveShellSpawn` / `resolveSandboxedSpawn` opts 增加 `networkMediation` / `proxyPort` / `proxyToken`；`effective` payload 增加 `proxy`（`{url, port}` 或 null）并继续带 `netOn`。
- 子进程 env 白名单：`shell-background.ts` 的 `POSIX_ALLOWED_ENV` 之外由 `prepareShellSpawn` 特批注入上述代理变量（只注入代理 URL，不引入任意宿主 env）；`run_js` 的 `sandboxed-exec.ts` 同样注入（只有全局 / workspace 规则，无会话上下文时 ask→deny）。
- `webfetch`（`agent/tools/web-tools.ts`）：请求前经 `permission:check` 校验 URL host（resource `network`）；`ask` 走审批；重定向的每一跳 host 再检查（DOM/链路由主进程或子进程重新 check）；也可以在受域名约束模式下强制走主进程代理；首期先做「逐 URL + 重定向复核」的 check，且不绕过受约束模式的代理（实现细节计划定）。

### 10.4 审批与规则落地

- 域名 ask 的四个粒度复用 §8.2：once 按调用令牌、session/workspace 进 grant、forever 写用户规则 `{type:'network', host:'<具体 host>', effect:'allow'}`。
- 同一 host 多连接并发 ask 单飞，只弹一张卡；卡片显示 host + 来源命令（若可得）/ 当前 network 规则来源（如「规则 *.example.com 要求询问」）。
- 用户拒绝 / 超时：代理 403（HTTP）或断开（CONNECT）；模型看到工具报错（如 curl 502/403/connection closed）且 result 的 sandbox 提示段说明「网络请求被域名规则拦截，主机 X」——不加新工具；对 webfetch 返回明确错误。
- 规则 deny 不发卡，直接 403 并提示。

### 10.5 平台对齐

- **macOS**：首期落地（seatbelt 探针通过后）。Task 0 探针必须验证：
  1. `(deny network*)` + 只放 loopback 到代理端口时，代理端口可连、直连外网 / DNS 被拒；
  2. `curl` / `node` / `python3`（含 requests/urllib）/ `npm` / `git`（https）在设置代理 env 后能经代理访问（仅验证代表工具，不保证全部）；
  3. `webfetch`（undici/node fetch）不受影响（它不经 seatbelt，但仍做权限 check）；
  4. 不启用代理（无网络规则）时旧行为逐字不变（profile 快照锁）。
- **Linux**：`buildBwrapArgs` 目前不消费 `protectedWritePaths` 与 `openExternal`；首期明确不做网络代理与自启动保护对齐（只把新权限层的文件工具 / 命令规则生效；bash 的 OS 层维持现状），并在文档 / 设置 UI 标注「Linux 部分能力暂不生效」。后续对齐项：bwrap 用 `--ro-bind` / `--tmpfs` 实现受保护路径与祖先保护（TBD 探针，尤其不存在路径的创建拦截）、网络命名空间 + loopback 代理；不在本设计首期承诺。
- **Windows**：无 OS 沙箱，只有工具层权限闸（文件工具 `WorkspaceFS` 拒绝 / 审批、webfetch、`request_open_external` 本就不适用 darwin-only）；bash 命令的硬边界 / 写域 / 域名全无内核强制——文档与 UI 如实说明「Windows 仅应用层检查，不是安全边界」。首期不承诺 Windows 的 bash 沙箱对齐（沿用现行 Windows 现状）。

### 10.6 与 browser 工具的关系

- browser 的 workspace 级域名白名单 / 黑名单 / trust（`browser/policy.ts`、`workspace_settings`）保持既有语义与 UI；本设计的 network 规则**首期不接管 browser**。后续可选：让 browser policy 在自身黑 / 白名单之外再咨询统一规则；列入后续项不做。

## 11. 文件工具的权限闸与 WorkspaceFS 改造

1. **入口检查**：文件工具（`file-tools.ts`、`search-tools.ts`、`apply-patch-tools.ts`、office 文件类等）在每个会触及路径的调用前，解析并 canonicalize 所有目标（复用 `WorkspaceFS.resolveThroughSymlinks` / 路径归一），调 `permission:check`：
   - 读 / 列 / 搜索：资源 `file_read` +（若路径在 workspace 外）`external_directory`；写 / 编辑 / 删除 / 重命名 / patch：`file_write` + 外部目录。
   - 授权结果中携带本次允许的路径 / 根（`once` 只随该次 response 给子进程；persistent 由 `effective` / 新策略下发）；子进程把「允许根 / 允许精确路径」写入该次 `WorkspaceFS` 的访问上下文（新增 `allowedReadPaths` / `allowedWritePaths` / `allowedRoots`，支持 exact 与 subtree；**不再用统一 `extraRootDirs` 把读、写、受保护一起放开**）。
   - `assertInWorkspace` 的越界错误用于权限闸的原始信号，但先由权限闸决定「允许 / ask / deny」；`AutostartWriteError` 路径退役（受保护类由权限闸 ask），`PROTECTED_WRITE_HINT` 改为硬边界 / 拒绝固定提示；现有同步锁测试需同步改（§14.2）。
2. **硬边界统一**：`WorkspaceFS` 在写 / 读校验上也调用 `hard-boundaries.ts` 的判定（读凭据目录、写系统目录、写 `.momo` 整棵子树一律拒，即使 extra / allowed 根覆盖），与主进程判定同源——同一份 `hard-boundaries.ts` 在两端都用，避免两份漂移（源码锁测试）。
3. **`.git` 保护**：`.git` 除 `.git/hooks`、`.git/config`（及解析到的 hooks 目录）以外的路径继续由 `WorkspaceFS` 硬拒（保持既有）；这两处交由权限闸的受保护 ask（§7.4 / 7.5）处理。
4. **多路径原子性**：`mv` / `apply_patch` 的一次调用若任一目标需要 ask，只弹**一张卡**（合并列出 targets + 合并 diff），一次 scope 决策覆盖该调用全部目标（持久授权时给所有 target 各写 grant；once 仅该调用）。若用户拒绝，整次调用不执行任何写（先审后写；不部分执行）。
5. **读外部目录**：在仅工作空间 / 较宽下，`external_directory` 的 ask / allow 决定能否读 / 列 workspace 外路径；读路径的硬边界（H1）优先拒。`file_read` 规则 deny / ask 可再收窄。
6. **只读模式**：文件工具所有写请求在权限闸默认 deny（不弹卡）；读正常；bash 用只读 OS profile。
7. **已授权但操作失败**：权限闸放行但底层 I/O 出错（权限 / 不存在 / 越界）按工具既有错误返回，不重复弹权限卡（除非错误明确是新的权限拒绝且分类器判定可审批）。

## 12. 数据模型、协议、迁移与清理

### 12.1 新增 / 变更模块

- 新目录 `electron/src/main/sandbox/permissions/`：
  - `types.ts` — `PermissionEffect` / `PermissionScope` / `PermissionResource` / `Rule` / `Grant` / `PermissionPreset` / `EffectivePolicy`。
  - `hard-boundaries.ts` — 零依赖叶子：H1/H2/H3（进程类由 profile 渲染常量引用）/ H4 + `isHardForbiddenPath(canonical, op)`；供主进程权限服务、profile 渲染、子进程 `WorkspaceFS`（经编译 / 传递判定表或同源导入）共用；不 import electron。
  - `rules.ts` — 纯函数：路径 / 命令 / 域名 / 外部目录 matcher、优先级求值、规则校验、项目规则与用户规则合并、模式默认值、`applyFullAllow`（ask→allow）。
  - `presets.ts` — 预设默认值表（只读 / 工作空间 / 较宽 / 完全放行）与 legacy 映射。
  - `store.ts` — 用户规则、作用域 grants、项目规则信任哈希 KV 读写 + 旧键懒迁移；导入 `storage/db`（与 write-grant 同方向；不得反向 import 重模块）。
  - `project-rules.ts` — `.momo/permissions.json` 读取、哈希、信任校验、缓存失效（文件 mtime / hash 现读；可选 fs.watch）；相对路径解析。
  - `service.ts` — 主进程：在途表、`ask()`、批准 / 拒绝 / scope 落地、清理、readonly / full-allow 判定、广播给 renderer / preload（主进程专用可 import electron；但任何被 `agent/tools/*` 静态可达的模块不得 import electron / 重模块，保持 `runtime-child-electron-isolation` 绿）。
  - `protocol.ts` — 零依赖协议叶子（子进程 / 主进程 / renderer 共用，通道名、request / reply / settled、校验函数；不得 import electron / DB；子进程可达模块约束照 open-external-protocol）。
  - `denial-classifier.ts` — 零依赖 / 纯函数（主进程与子进程都用；不 import electron；输入 tag / command / stderr / stdout / policy 上下文）。
  - `network-proxy.ts` — 本地代理（主进程；node:http / net）。
- 改造：
  - `sandbox/policy.ts`：`autostartProtectedPaths` 语义拆为受保护清单（不再等于硬边界）；新增受保护围栏与 allow 装配、H2 常量沿用；`protectedWriteAncestorDirs` 操作级 deny；`buildPolicy` 接收有效权限策略（新字段可选用默认值保持旧调用）。
  - `sandbox/macos.ts`：profile 严格按 §6.2 的固定顺序**逐段**渲染（`allow default` → 写域基线 → 一般写 allow → 受保护配置 deny → 受保护配置批准 allow → H2 系统目录 deny → `/usr/local` re-allow → H1 凭据读写 deny → H4 `.momo` 子树 deny → 祖先结构性 deny → 可选硬操作 deny → 信号 / Apple Events → mach-lookup open → 网络段）。快照锁 / 原则锁全量更新（允许的 allow 形态见 §6.2）。
  - `sandbox/linux.ts`：bwrap 支持 `read-only` 写域（workspace ro-bind）；首期不消费新受保护列表（记录不对齐）；网络代理不对齐；`openExternal` 不变（不消费）。
  - `sandbox/types.ts` / `settings.ts` / `index.ts` / `network-trust.ts`：新增 policy 字段与 `permissionMode` 读取 / 懒迁移；`effective` payload 扩展可选字段（旧字段保持）。
  - `sandbox/write-grant.ts` / `open-grant.ts` / `open-state.ts` / `write-blocked-emit.ts` / `open-external.ts` / `sandbox/ipc.handlers.ts`：改为 PermissionService / 新 store 的适配层（旧 API 形状保留）；`handleToolGateAnswer` 解析 scope；`clearSessionGrants` / `clearWorkspaceGrants` 扩到新键；Settings / grants 列表补会话级（D2）。
  - `agent/tools/`：`net-trust-bridge.ts`（effective 新字段 + `permission:check` / request 桥或新 `permission-bridge.ts`）；`shell-background.ts` / `shell-tools.ts`（写门控改 PermissionService 结果、代理 env、新提示）；`write-grant-tool.ts` / `write-grant-wait.ts`（改直接决策回报 / 轮询或新桥；可保留轮询兼容但 scope 需支持）；`sandbox-write-hint.ts`（退化为拒绝分类器 + 提示文案；旧导出可保留薄包装）；`web-tools.ts`（网络 check）；`open-external-tools.ts` / `open-external-bridge.ts`（同服务）；`shared/sandboxed-exec.ts`（run_js 新 policy / 代理 / 提示）。
  - `files/workspace-fs.ts`：权限闸上下文（允许根 / 精确路径分开读写）、硬边界引用（含 H4 整棵 `.momo` 子树）、`.git/hooks` / `.git/config` 例外、移除 / 改造 `AutostartWriteError` 位置。
  - `agent/runtime-entry.ts` / `runtime-spawner.ts`：新 child 消息分发（permission:check 的 result 已由通用通道处理；如新增通道按现有消息桥模式）；运行时退出时 `PermissionService.resolvePendingByChildExit(childKey)`（open-external 已有先例）。
  - `settings/crud.ts`：新增 `permissionMode?`（全局预设；用户规则不放 `global_settings`，独立 `kv_store` 键避免被 `settings:updateGlobal` 无校验 patch 绕过规则校验；新增专用 IPC / `permissions:*` 命名空间）；移除 / 保留旧 sandbox 字段兼容（懒迁移见 §12.2）。
  - `hub/delegation-answer.ts` / `hub/delegation-ports.ts` / `hub/run-policy.ts` / `hub/index.ts`：session scope 落地委托 PermissionService；readonly 设只读模式 + 清权限；`applyRunPolicy` 保持端口。
  - `preload/index.ts`、`renderer/src/ipc/types.d.ts`：permissions 通道类型（request / settled / reply / list grants / rules CRUD / trust / `setSessionMode(sessionId, 'full-allow' | 'none' | null)` 等；`setSessionMode` 不承载只读 / 工作空间 / 较宽；保持旧 sandbox 通道兼容）。
  - `renderer`：统一 `permission.store.ts` + `PermissionRequestCard.tsx`；Settings 权限面板（模式、规则列表、四类 grants、项目规则信任、会话完全放行开关 / 徽标）；`HumanRequestPanel` tool_gate 卡退役或转新卡；`OpenExternalRequestCard` 退役或复用新卡；`SandboxSettingsPanel` 更新（写域 radios → 模式，保留严格 / 宽松）；`InFlightPanel` 授权按钮走统一服务；`App.tsx` 订阅新通道。
  - 测试 / 锁：`tests/sandbox/policy.test.ts` 同步锁更新；`macos.test.ts` 快照更新；`seatbelt-behavior.darwin.test.ts` 祖先 / 受保护 / 硬边界新用例；D1 / D2 回归；权限规则单测；协议锁；隔离验收；源码读取型锁（硬边界单点、子进程可达模块零 electron、规则判定单点；`runtime-child-electron-isolation` 必须绿）。

### 12.2 存储键与清理

| 键 | 内容 | 清理 |
|---|---|---|
| `permission_rules_user_v1` | 用户全局规则 JSON（version 1，含永久授权生成的规则） | 用户删除规则；不随会话 / 工作空间清 |
| `permission_grant_session_<sessionId>` | 会话级 grants 数组（含 open_external / 域名 / 路径 / 外部目录） | `clearSessionGrants(sessionId)`（会话删除、工作空间拆除、readonly 委派） |
| `permission_grant_workspace_<workspaceId>` | 工作空间级 grants 数组 | `clearWorkspaceGrants(workspaceId)`（工作空间拆除） |
| `permission_project_trust_v1_<workspaceId>` | 项目规则信任哈希（`{ sha256, trustedAt }`） | 工作空间拆除；文件变更 → 失配失效 |
| `permission_legacy_migrated_v1` | 旧键 / 旧设置一次性懒迁移完成标记（`'1'`） | 全局永久；只有用户清库才消失 |
| `sandbox_write_grant_session_*` / `sandbox_write_grant_ws_*` / `sandbox_open_grant_session_*`（及旧全局 `sandboxOpenExternalPolicy='always'`） | 旧键（迁移来源；**新版本在迁移标记置位后不再读取**，保留不删以保回滚安全） | 新写走新键；对应 scope 的 `clearSessionGrants` / `clearWorkspaceGrants` 仍顺带删除旧键；标记置位后不参与求值 |
| 内存 `once` 表 / full-allow session Set / 在途表 / 只读标记（既有 `readonlySessions`） | 易失 | 结算 / 超时 / abort / 运行时退出 / `clearSessionGrants` / 进程退出 |

- **迁移（一次性懒迁移 + 迁移标记）**：
  1. `permission_legacy_migrated_v1` 不存在时，在启动 / 首次权限读取执行迁移：读旧 `sandbox_write_grant_session_*`、`sandbox_write_grant_ws_*`、`sandbox_open_grant_session_*` 与全局 `sandboxWritePolicy`（`confined`/缺失→`workspace`，`full-disk`→`broad`）、`sandboxOpenExternalPolicy='always'`（写一条用户规则 `{type:'open_external', effect:'allow'}`）、`networkPolicy='deny'`（网络默认 deny）；合并写入新 store（去重）。
  2. **所有新写入成功后**才写 `permission_legacy_migrated_v1='1'`。任一步失败不设标记：本次按旧值 + 已有新值合并求值（新建授权写新键），下次重试迁移；不阻断主流程（warn）。
  3. **标记置位后，新版本不再读取任何旧键 / 旧全局字段**（`sandboxWritePolicy` 等以外的旧键不参与权限求值）：设置页撤销一条迁移来的 grant / 永久规则就真正生效（不会因旧键仍在而继续放行）。旧键仍留在库里，回滚到旧版本时按旧键照常读（回滚会重新看到旧授权——已记录的回滚语义；不为了撤销去删旧键）。
  4. `getGrantedDirs` / `listWriteGrants` 等旧 API 在迁移后只读新 store 并映射成旧形状；迁移标记缺失时兼容读旧键（合并）。旧的 `readonlySessions` 标记不迁移（重启即失，沿用现状）。
- **清理点核查**：`clearSessionGrants` 已在 `storage/sessions/repo.ts`（删会话）、`storage/workspace-teardown.ts`（第 0 步 / 拆空间）、`hub/delegation-ports.ts`（readonly）三处调用——新增会话键 / `fullAllowSessions.delete(sessionId)` / 在途请求清理都挂这里，确保覆盖；`clearWorkspaceGrants` 在 `workspace-teardown.ts` 调用——新增 workspace 键 / project trust 键也挂这里。`applyRunPolicy('readonly')` 也调 `fullAllowSessions.delete(sessionId)`。启动清扫 `sweepOrphanRows` 不涉 kv（沿用旧行为）；首期不做无主新键清扫（保持既有 kv 清理靠精确路径的先例，但加集成测试确认删除会话 / 工作空间后无新键残留）。
- **设置 IPC**：新 `permissions:*` 命名空间（列出 / 添加 / 删除规则与 grants、项目规则状态 / 信任、读取 / 设置会话 `full-allow` 开关 `setSessionMode(sessionId, 'full-allow' | 'none' | null)`）；`settings:updateGlobal` 的 `permissionMode` 与旧 `sandboxWritePolicy` 映射由专门 handler 校验（只接受 `read-only | workspace | broad`，不接受 `full-allow`）；用户规则不放 `global_settings`，避免 `updateGlobal` 无校验 patch 绕过规则校验。renderer 不直接改 grant 数组。
- **任务 / 远程 / 审计**：新权限申请落 `human_requests` 的 `tool_gate` payload 扩展（旧字段保持）；`remote-intervene`、sweeper、`recoverOrphanToolGates` 兼容读取；新 `permission` 字段畸形按旧 `toolGate` 解析回落不崩。设置页的所有授权 / 规则变更记 `logger.info`（审计）；敏感路径不落日志（只记类别 / 计数）。

## 13. 兼容、已知陷阱与反模式检查

- **旧测试与锁**：`policy.test.ts` 的 22 条清单 / 祖先同步锁语义改变（自启动从硬拒变 ask，同步锁口径要改为受保护清单 + 硬边界清单）；`seatbelt-behavior` 现行用例（写 `.zshrc` 被拒）在未走审批时要区分「OS 层还是 deny」与「审批后 allow」——新增批准后的阳性用例；`macos.test.ts` profile 快照全部更新；`workspace-fs.test.ts` 的 `AutostartWriteError` 用例按新模型改（受保护 -> ask、硬 -> 拒）；`workspace-teardown` 清理新键回归；`delegation-ports` readonly 语义变更测试；`AgentOpConfirmCard` / `OpenExternalRequestCard` / `HumanRequestPanel` / `SandboxSettingsPanel` 组件测试。
- **子进程可达模块纪律**：`protocol.ts` / `denial-classifier.ts` / 任何被 `agent/tools/*` 静态 import 的规则文件不得 import electron 或主进程重模块（`runtime-child-electron-isolation` 回归锁）；`hard-boundaries.ts` 给子进程用时只带零依赖纯判定 / 常量（主进程 DB / electron 留在 `service.ts`）。
- **repo 代码风格**：中文注释、文首设计依据、wire protocol 两端同 commit（新增字段可选 / 向前兼容）；源码读取型锁新增「权限判定单一入口」（禁止在 renderer 或文件工具里再写一份规则优先级）；新叶子 `protocol.ts` 零依赖锁（形照 member-model 叶子锁先例）。
- **UI 门禁**：新 `PermissionRequestCard`、设置页权限面板、会话模式徽标是 P1 视觉 / 新组件 / 布局变更 → 实施前先出静态预览 `.omo/previews/…` 给负责人确认（`momo-ui-preview-rules`），不要直接写 UI；样式只用语义 token（`bg-surface-*` 等）、lucide 图标、禁标准 Tailwind 色阶。
- **测试真实性（momo-test-rules）**：规则求值测试用真规则（不要 mock 掉 evaluator）；seatbelt 行为测试用真实 `sandbox-exec` + 临时 HOME（照既有 `seatbelt-behavior.darwin.test.ts`）；代理测试起真实本地 HTTP server + 模拟请求，不要只测数学函数；D1 回归锁直接驱动 `classifySandboxDenial` 与两条上报链（childMsg / inspectEventBatch）两种形态。

## 14. 七项待定事项的归口与分阶段交付

### 14.1 七项待定事项逐条去向

| 项 | 事项 | 本设计的处理 |
|---|---|---|
| 1 | open 是否拦截 | **已在 12-24 落地**；本设计接入统一规则 / 审批四粒度，不退回 |
| 2 | 自启动清单扩不扩 | **已落地 22 条**；本设计把这些条目从无出口硬拒改成受保护可审批（§7.4）；`.gitconfig`、PATH 目录、`.docker/config.json` 区分见 §7.4；`.git/hooks` + `.git/config` 立项（§7.5） |
| 3 | `iokit-open` / `sysctl-write` / `mach-priv-task-port` | `iokit-open` 接受；后两者入 Task 0 探针，通过则收紧为硬边界 reject（§6.5）；负责人确认 |
| 4 | D1 / D2 | D1 → 沙箱拒绝分类器（§6.4）；D2 → 统一权限中心列出会话 / 工作空间 / 用户规则并撤销（§8.2 / §12.2） |
| 5 | 祖先 literal deny 误伤 | 探针后细化为操作级 deny（只拒 create / unlink / rename，放行 times / mode / xattr；§6.6）；失败回退 |
| 6 | 隔离真机定点复验（GPU / Docker / 授权卡） | 纳入验收阶段（§14.3）：隔离实例重跑 GPU 8 项、默认写域 Docker、授权卡流程 + 新流程 |
| 7 | `osascript` 被拒时弹不弹系统授权框 | 保持拒绝规则；验收时由负责人盯屏跑一条命令目视（无对话框预期）；无论结果都记录 |

### 14.2 分阶段（建议按此顺序实现，每期可独立验证与合入）

- **Phase 0 — 探针（不改产品行为，只产证据）**
  1. 祖先操作级 deny 探针（§6.6，验收 1 + 2）；
  2. 网络代理 / loopback seatbelt 探针（§10.5，语法确认）；
  3. `sysctl-write` / `mach-priv-task-port` 收紧探针（§6.5）；
  4. Linux bwrap 受保护路径可行性（低优先，为后续对齐留证）。
  探针在临时 HOME / 临时目录里做，绝不在真实家目录跑；证据落 `.superpowers/sdd/…`。
- **Phase 1 — 权限核心 + 硬边界 + 四粒度审批 + D1 / D2 + 受保护配置可审批**
  - 新增 `sandbox/permissions/` 核心（types / hard-boundaries / rules 基础 / store / service / protocol / denial-classifier）；
  - 硬边界三类 + H4 规则文件、files `WorkspaceFS` 补硬边界；
  - 受保护清单（自启动 22 + `.gitconfig` + hooks / config）从无出口改为 ask；精确授权；
  - 四粒度审批落地（write grant / tool_gate / open-external / InFlightPanel / HumanRequestPanel / 设置列表补会话级）；
  - 分类器替换写拦截检测，修 D1；祖先细化（若探针通过）；
  - 旧设置 / 旧 grant 兼容与懒迁移；旧 IPC / 旧通道兼容适配；
  - 测试 / 锁大改 + 定向门禁 + 隔离真机验收（含第 6 项复验、第 7 项目视、D1 ps / kill -0）。
- **Phase 2 — 规则层 + 模式预设 + 项目级规则 + 文件工具 / webfetch / 命令规则**
  - 规则求值完整实现（路径 / 命令 / 外部目录 / 预设默认值 / 规则校验）；用户规则 CRUD 与设置权限面板；项目规则 `.momo/permissions.json` + 信任 + 不可写保护；模式预设（只读 / 工作空间 / 较宽）+ 会话 full-allow + hub 档位映射；
  - 文件工具权限闸 + WorkspaceFS 允许根 / 精确路径分离 + 只读模式；bash 命令 ask / deny / allow 预检与文件读取规则；
  - 设置 UI 静态预览确认；全量门禁；隔离真机验收。
- **Phase 3 — 网络域名规则（本地代理）**
  - 代理 + seatbelt mediated 模式 + env 注入 + webfetch check + 四粒度域名审批 + 设置页域名规则列表；
  - macOS 落地；Linux / Windows 文档与 UI 注明不对齐；
  - 全量门禁 + 隔离真机验收。

> Phase 1 单独合入也能解决负责人最痛的三件（rc / hooks 可审批、D1/D2、四粒度）；Phase 2 / 3 依次叠加规则与网络，可不做半截（若负责人只想先做 Phase 1，也能独立验收）。

### 14.3 验证清单（每期按此取数）

- **单测**：规则求值真值表（优先级、硬边界不被覆盖、项目信任 / 失效、legacy 迁移、清理）、denial-classifier（D1 两场景 + 各种写拒绝 + 硬边界 + 无目标）、protocol 锁（新旧字段 / 枚举 / 零依赖）、权限存储清理（会话删 / 工作空间拆后无新键）。
- **真实内核行为锁（darwin）**：
  - 硬边界：H1 读 / 写仍拒；批准 `~/.zshrc` 重试后写入成功且 `.ssh` 仍拒；`/usr/local` 例外；`sysctl/mach-priv` 按探针结论锁；
  - 受保护：批准 `~/.zshrc`（literal）、`.git/hooks`（subtree）、`.git/config` 后只允许目标，不把 HOME 放开；未批准时 OS 拒 + 审批卡路径；`.momo/permissions.json` 写硬拒；
  - 祖先：误伤命令成功（若探针通过）、rename 落位仍被拒；
  - 只读模式：workspace 写被拒（bash + 文件工具），tmp 可写；较宽：文件工具也能写外部普通路径但 H1/H2/H4 仍拒。
- **代理单测 / 集成**：HTTP + CONNECT 主机匹配（通配 / 子域边界 / IP）、allow / deny / ask（once / session / workspace / forever）、超时 / 拒绝 / 并发单飞 / token 缺失拒绝 / 重定向复检；不启用代理时旧 profile 快照零变化。
- **文件工具**：越界 -> ask 四粒度；diff 生成（写 / 编辑 / patch / delete / 二进制截断）；多目标一卡；硬边界即使 extra 根覆盖也拒；只读 / 较宽一致。
- **审批面**：四粒度各资源落地 / 清理；tool_gate 旧卡 / 远程代答 approve 仍 session；open_external 四粒度（once 一命令租约）；readonly 立即拒；abort / runtime exit / 无窗口 / 超时撤回卡片；D2 设置列出会话级。
- **隔离真机验收（momo-acceptance，隔离实例 + mock 模型 + 构建产物直启）**：真实 App 走通 `~/.zshrc` 申请写入、`.git/hooks`、D1 `ps` / `kill -0`（默认写域不挂起、full-disk 无孤儿卡）、祖先误伤、只读 / 工作空间 / 较宽 / full-allow 切换、项目规则信任、域名 ask / allow、设置撤销；第 6 项（整台电脑写域 GPU 8 项 OK / Docker ps / `cp -R` 到 `~/momo-sandbox-check`）、第 7 项（负责人盯屏 `osascript` 无对话框）；`Windows 实机未验`、Linux 待对齐 如实记录。
- **门禁**：先 `electron-rebuild`（新 worktree）并构建 `electron/dist`；typecheck / lint 退 0；electron 与 renderer 全量（两个 workspace 依次各跑一遍取数）；改动测试文件手工 eslint 0/0；真实库只读核对前后一致。

## 15. 已知限制与接受的取舍

1. **硬边界只管三类 + H4**：Docker 守护进程在沙箱外（能替沙箱内进程读写宿主文件）、mach-lookup 全放行（Keychains 服务侧可访问）、快捷指令通道、经 `open` 批准后沙箱外程序等既有边界照旧在；本设计不假装它们被堵住。
2. **命令前缀规则不是安全边界**：只做日常护栏，可被 shell 变形 / 脚本 / 解释器绕过；真正的边界是 OS 沙箱 + 文件工具权限闸。
3. **网络域名规则的范围**：只看 HTTP(S) 主机名，不解密内容、不看路径；非 HTTP(S) 协议（ssh / 数据库 / 原始 TCP）、自己解析 DNS 或忽略代理 env 的工具在受域名约束模式下会失败（直连被 `(deny network*)` 拦）。DNS 解析在沙箱外代理进程完成，沙箱内不直接解析。Linux 首期不做代理；Windows 应用层无强制。
4. **项目规则文件**：human 维护、agent 不可写（整个 `.momo/` 子树硬拒，含父目录的删改 / 改名，不能通过审批放开）；支持全部五种资源类型；未信任时只生效 deny/ask、allow 被忽略；信任是整文件哈希，文件变即失效需重新确认；项目规则无法访问 / 解析失败时按空规则并给可见告警（不会挡住会话）。`defaults` 合并见 §7.1（项目只能收紧不会放宽）。用户规则编辑若走 UI 需预览 / 校验；恶意项目规则最多制造烦人 deny/ask（用户可删 / 不信任），不能提权。
5. **受保护配置的精确授权与工具兼容**：批准 `~/.zshrc` 为 literal 写允许对直接写 / 重定向有效；依赖在 HOME 创建兄弟锁 / 临时文件再 rename 的命令（如某些 `git config --global` 实现）在仅工作空间写域下仍可能失败——可改用文件工具（不走 OS 沙箱，精确路径权限闸可放行）或授权目录级规则 / 较宽模式。`/usr/local` 例外保留。审批不自动归并 HOME（避免 `~/.zshrc`→`~`）。
6. **一次性授权（once）**：bash 只生效于该次调用内的重试，若用户批准后命令仍失败，不跨调用保留；open_external 的一次性是「聊天会话下一条 bash 命令租约」（**在 spawn 时消耗，不论是否调用 open**；2 分钟未 spawn 失效；`run_js` 不参与），语义已在卡上写明。`full-allow` 会话级为内存态，重启 / 换应用即失效（不落库）；如要求持久化需负责人确认改会话 settings（会引入持久字段）。
7. **网络代理性能 / 并发**：代理在 Electron 主进程内（或独立 utility 进程，计划可定；首期主进程 async）；高吞吐下载 / 长连接转发能力有限，大流量场景可能成为瓶颈；断连不自动重放。
8. **平台**：Linux `buildBwrapArgs` 仍不消费受保护路径 / 祖先 / 网络代理 / openExternal（首期只提升到工具层权限闸生效），自启动保护在 Linux 沙箱内仍缺；Windows 无 OS 沙箱，bash 产物硬边界不成立，只能工具层检查 / 文档告知；这些沿用现行不对齐并在设置 UI 明示。
9. **文件工具外部读取**：`WorkspaceFS` 的新增 allow 根 / 精确路径是逻辑权限闸，底层搜索 / 文件索引仍只索引 workspace；搜索工具只对已索引目录生效（读单文件 / 列目录可经闸放行）。
10. **browser 工具**：保留原有域名白名单 / 黑名单与信任门，不接统一 network 规则（首期）；用户可能看到两套域名配置，文档写明。
11. **hub / 远程**：远程 `task.answer` 仍只有 approve/deny，approve 落会话级（scope 扩展需等 hub 协议字段）；跨节点新规则 / 用户规则不同步（沿用 mirror 白名单）；full-allow 仅本机会话。D1 的分类器依赖错误文案与路径提取，极端自定义报错（不按常见格式输出被拦路径）可能抽不到目标 → 不弹卡、只给固定说明（方向保守：宁可无卡也不错弹孤儿卡）。
12. **祖先细化与 sysctl / mach 收紧** 以 Task 0 探针为准：不通过则回退现状并在文档记为已知限制 / 知悉项。**Phase 0 结论**：`ANCESTOR_DENY_MODE='literal'`（保留 §6.6 误伤；Task 12 真机复核仍保留）、`HARD_OPERATION_DENIES={sysctlWrite:false,machPrivTaskPort:false}`（§17）。
13. **Phase 1 未暴露 `permissionMode` 写入口（Phase 2 边界）**：设置页「整台电脑 / 仅工作空间」在 Phase 1 仍只写旧 `sandboxWritePolicy`（bash 写域照旧生效），文件工具权限闸按 `getPermissionMode()` 读取的 `permissionMode` 求值——旧键迁移时被一次性快照为 `workspace` / `broad`，此后切换设置页写域不会改变 `permissionMode`，文件工具普通外部写可能仍询问；`只读 / 较宽 / 完全放行（会话级）` 的 UI 与写入口、项目规则文件 / 信任 UI、规则 CRUD UI、网络域名代理均归 Phase 2 / 3（隔离验收范围外观察已记入 report）。
14. **专用 `permission:settled` 广播未新增**：tool_gate 卡片的结算撤回沿用既有 `human:changed` 行状态推送（`answerHuman` / 超时过期通知），外部应用卡片沿用 `open-external:settled`；没有单独 `permission:settled` 通道。多窗口 / 面板刷新以 human_requests 行为准；后续 Phase 2 统一事件面时再评估补通道。
15. **文件工具审批后的 Read-before-Edit（D1 修复，`5ff2d960`）**：仅对本次权限闸判定为「需授权目标」（受保护配置 forward 命中或工作空间外 canonical）的既有文件，在 gate allow 后以工具刚读到的旧内容为 `ReadTracker` 播种基线（`write_file` / `edit_file` / `apply_patch` 逐目标 / `office_copy`）；普通工作空间既有文件仍保留未读拒绝（`文件未读取…`）与读后漂移指纹守门；子 agent（`parentStreamSessionId` 非空）仍不播种、永远拒绝编辑；审批后的读账本会随会话写入 `session_file_reads`，跨重启视为已读（与 `read_file` 记账同语义）。
16. **文件工具卡片 diff 预览（D2 修复，`5ff2d960` + Task 11 遗留 Minor）**：既有受保护 / 外部文本文件经 `safeReadTextPreviewForDiff` 原始只读预览生成真实 diff（先查硬边界读/写、跳过 `.git` 非受保护内部、仅普通文件 ≤512KiB、NUL / 非法 UTF-8 视为二进制）；H1 凭据 / 系统目录 / `.momo` / `.git/index` 等不读取内容。残留：二进制占位按 `write_file` / `edit_file` 无 diff 的启发式显示，`edit_file` `oldStr` 未命中或密文 / 不可读时也可能落「二进制文件，无法展示文本差异。」；`buildEditFileDiff` 大文件仍先读完整旧内容（无字节上限）；diff 截断文案不显示剩余行数；`---` / `+++` 头行被染成增删色；无 `diffUnavailableReason` / 二进制标志字段。
17. **设置页授权列表（D3 修复，`61f186a7`）**：`listAllPermissionGrants` 过滤 `grants.length === 0` 的空组、renderer 再做防御过滤；撤销写空的 `permission_grant_*` 键行仍保留 `[]`（既有 `ipc.handlers` 契约与回滚安全；UI 不再显示空分组，清理时随会话 / 工作空间删除）；旧 `sandbox_*` 旧键保留不删供回滚；legacy 迁移来的授权撤销后同样不重读旧键。
18. **设置页 / 审批面 UI 实现期 Minor**：确认弹窗按钮沿用既有 `variant="danger"` 实心红（预览静态稿为描边红；`compact` 只改内距 / 宽度）；受保护配置卡资源类型标签显示「文件写入」（协议无 `protected` 标志，无法显示静态稿的「受保护配置文件写入」）；外部应用卡 `只这一次` 按真实 `scopes` 禁用（无会话时不提供 once，静态稿画为可用）；无 `permissions:*` preload 通道名契约锁（仅 preload / main 字面量核对 + 现有 preload-open-external 契约测试）；设置页重拉叠加快速操作无请求序号闸；用户规则 `ask` 标签文案「永久询问 · …」；`external_directory` 带命令时标签措辞同 `file_write`；用户规则列表从 `summary` 前缀解析展示。
19. **文件工具与权限闸已知残留**：`buildEditFileDiff` 替换已改用 `() => newStr`（避免 `$&` 模式）；`edit_file` 本地校验先于 gate；`mv a.txt .` 目标已存在目录仍按既有字面路径 `rename` 返回 EISDIR（既有行为，非 D1）；`workspaceDir` 自身作为 `file_write` 目标在 `rules.ts` 仍保留 `.momo` 祖先 `project_rules` 硬拒（gate / WorkspaceFS 接受工作空间根普通路径）；`workspaceProtectedPaths` 实例缓存不会因运行期改 `.git/config`（如 `core.hooksPath`）失效，重启后生效；外部目录写资源的受保护 allow 锚定精度仅对 `file_write` 实现（现有门控只用 `file_write`，Phase 2 `external_directory` 写规则需同口径补齐）；旧 `write-blocked-report` 消费面（`write-blocked-emit` / 测试）保留为 legacy，文件工具生产者 `write-grant-tool.ts` 已删除；旧 `write-grant-tool` 轮询 / `write-grant-denied` 广播已退役（兼容 no-op）。
20. **Task 8 / 10 残留**：拒绝分类器对自定义脚本 `$0: line N: kill/ps` 前缀未做非写识别（可能仍误出可审批卡）；`/fdw` tag 规则在 classifier / shell-background / shell-tools / sandboxed-exec 四处重复；classifier 同时含硬边界与可审批目标时只回 `hard-forbidden`（保守，另一普通目标不给卡）；`safeCanonical`（protected-configs）在双方解析异常时静默退化 `path.resolve`；子进程权限申请 abort 只拒本地 Promise，主进程在途项 / 卡片仍留到 10 分钟超时或会话 / 运行时清理，用户事后点允许仍可能落授权；full-disk 下运行中后台读取对普通 EPERM 仍追加 `BG_RUNNING_WRITE_HINT`（仅提示，无卡无等待）；工作空间清理钩子在 `teardownWorkspaceRows` 事务最后一步执行，提交失败窄窗口内可能已发出撤回 / 结果（极低概率）；`requestId` 跨 kind 碰撞守卫也覆盖重复 tool_gate 请求号（当前调用方均为 UUID）；`open_external` pending 视图 `streamSessionId` 为空串、无 `humanRequestId`（Task 11 UI 未依赖）。
21. **旧功能 / 平台未验**：Windows 实机全程未验（本分支所有真机验收在 macOS）；Linux 首期不对齐仍成立（`buildBwrapArgs` 不消费受保护路径 / 祖先 / 网络代理 / openExternal；bwrap 未实机验证）；`/usr/local` confined 与例外组合已由 2026-12-27 后续真内核探针覆盖（`/usr/local/momo-sandbox-probe` 临时目录：confined 未批准被拦 / 点「只这一次」后成功且无 `/fdw` / full-disk 直接成功带 `/fdw`，证据 `r2-010`/`r2-020`/`r2-030`/`r2-040`/`r2-050`；可选「`/usr/local` 下的受保护配置」单独真机仓库未做，由 profile 顺序锁覆盖）；GPU / 硬件编码与 Docker / `cp -R` 复验在整台电脑 / 默认写域通过（2026-12-27 隔离验收 §5）；`osascript` 命令立即报错 / 无卡 / 无 SecurityAgent 旁证已验，且负责人盯屏确认「没有看到」系统授权框（6b 已转 pass，证据 `r2-osascript-human-confirm.md`）；真实模型下是否会自己正确选择 `request_open_external` / 粒度按钮属真实模型验收范围（mock 下不可验）；D1 自定义报错文案、完整 `full-allow` / 项目规则 / 网络代理 Phase 2 功能未实施。

## 16. 待负责人确认与设计者自留裁定清单

**下面这些是本设计做的取舍（已写进正文，负责人审阅时可推翻；不影响已定 B 方案）**：

1. 预设语义：全局 `permissionMode` 只有 `只读 / 仅工作空间 / 较宽`；`较宽` ≈ 现行「整台电脑 / full-disk」但文件工具同样跟随；`完全放行` = 仅会话级内存态（`fullAllowSessions`）、只把 ask 当 allow（不碰硬边界 / 显式 deny），应用重启清空，全局只读时禁用。
2. 受保护配置范围：自启动 22 条 + `~/.gitconfig` + 工作空间 `.git/hooks` + `.git/config`（含 worktree / submodule / `core.hooksPath`）；`~/.docker/config.json` 保持可写；PATH 目录按预设决定（仅工作空间 ask / 较宽 allow）；整个 `.momo/` 子树对 agent 硬不可写。
3. 审批「永久」写入用户全局规则（不是项目文件）；项目规则文件走 `.momo/permissions.json` + 信任哈希，五种资源类型同构可用；未信任时 deny/ask 生效、allow 忽略；`defaults` 合并 = 预设 → 用户覆盖 → 项目只收紧。
4. 网络域名规则首期走本地 HTTP(S) 代理、仅 macOS；Linux / Windows 只文档对齐；`webfetch` 纳入，browser 工具保持既有策略。
5. 第 3 项：`iokit-open` 接受；`sysctl-write` / `mach-priv-task-port` 按探针通过则收紧。
6. 第 5 项：祖先 deny 细化以探针为准（不通过回退）。
7. `/usr/local` 保留 H2 例外；hub `readonly` 沿用既有内存只读标记，并升级为真正只读（workspace 内写也拒、ask 降级 deny）。
8. `open_external` 的「只这一次」= 聊天会话下一条 bash 命令的一次性租约（spawn 即消耗，2 分钟未用失效；`run_js` 不参与）。
9. 规则优先级 = `硬边界 > 显式 deny > 显式 allow（含审批授权） > ask > 预设默认`：显式 allow 压过 ask（审批才能解除触发它的 ask），不照搬 Claude 的 ask > allow。

**Builder Check 提问的落定（已写入正文，均属设计者裁定；负责人审阅时可推翻）**

1. **审批 vs ask 规则**：优先级改为 `hard > deny > allow > ask > default`；四粒度审批产物都是 allow 层，压过触发它的 ask；不改写原 ask 规则；显式 deny 不可审批（§7.2）。
2. **Seatbelt 固定顺序**：§6.2 给出 14 段唯一真相源（硬边界 H1/H2/H4/祖先/操作 deny 全在一般 allow 与批准 allow 之后；`/usr/local` 例外紧跟 H2；受保护配置 deny 在一般 allow 后、批准 allow 前；mach-lookup 与网络段固定末尾）；§12.1 的 macos.ts 同步引用，快照 / 原则锁更新。
3. **旧键撤销**：一次性懒迁移到新 store + `permission_legacy_migrated_v1` 标记；**标记置位后不再读旧键 / 旧全局字段**，设置页撤销迁移来的授权即时生效；旧键保留不删供回滚（回滚会重新读到旧授权，已记录）（§12.2）。
4. **模式存放**：全局 `permissionMode`（只读 / 工作空间 / 较宽）唯一持久模式；会话覆盖只有内存 `fullAllowSessions`（`setSessionMode` 只收 full-allow/none）；hub readonly 沿用既有内存 `readonlySessions` 标记，不新增会话模式字段 / 表列（§9.3 / §9.4）。
5. **H4 范围**：整个 `<workspace>/.momo/` 子树硬不可写（含 `.momo/permissions.json`、目录自身 create/unlink/rename）；文件工具 + macOS profile 双层硬拒；用户 UI / 沙箱外编辑不受限（§6.1 / §11）。
6. **项目规则类型与 defaults**：项目文件与用户文件同构，五种资源类型都能写（allow 需信任）；`defaults` 合并 = 预设 → 用户覆盖（可任意） → 项目只收紧（max severity：allow < ask < deny，更松忽略并 warn）（§7.1）。
7. **open_external once 租约**：仅对聊天会话下一条 bash 命令生效，在 spawn 时即消耗（不管是否调 open）、2 分钟未用失效；并发时审批后第一条 spawn 的命令消耗；`run_js` 无会话上下文不参与（§8.2）。

**需要负责人拍板 / 知情的现实问题**：

- `完全放行（会话级）` 应用重启清空是否符合预期？若要「会话存续内重启仍有效」需改存 `sessions.settings_json`（新增持久字段，安全性取舍）。
- 网络域名首期的代理边界（非 HTTP(S) 工具在受限模式下直接失败、不解密 HTTPS）是否接受？若希望非 HTTP 协议也能按域名放行，需要另议（通用隧道 / 明确 allow 规则）。
- Linux 首期不对齐（自启动 / 代理）、Windows 无内核沙箱的现状是否接受放在本设计范围内先交付？
- 第 7 项目视验收需要负责人花一分钟在隔离实例盯屏（可在 Phase 1 验收时做）。
- 优先级取 `allow > ask`（审批可用性）而非 Claude 的 `ask > allow`（项目 ask 能压过用户 allow）是否接受？想强制拦截的规则应写 `deny`。

## 17. Phase 0 探针结论（2026-12-27）

在 macOS 26.5.2 上以临时 HOME、由当前 `buildPolicy` / `renderSeatbeltProfile` 源码生成的现行全盘写 profile 对照测试。实施决策：

- **`ANCESTOR_DENY_MODE = 'literal'`**：保留现行祖先 `file-write*` literal deny。Seatbelt 不接受 `file-write-rename`；候选 `file-write-create` + `file-write-unlink` 虽拦住四个祖先的改名落位与移出，也允许 `touch`、`chmod`、`xattr`、`rsync`、`tar` 和 `cp` 的家目录元数据操作，但仍拒绝不存在的 `~/.config` 的创建。仅 `unlink` 虽允许创建，但挡不住 `.config` / `.config/fish` 的改名落位；仅 `create` 挡不住祖先移出。因此该候选不能同时满足两项验收，回退并保留 §6.6 / §15 所述误伤。结论限于本次枚举和测试的操作集，不是对所有可能 Seatbelt 规则的穷尽证明。
- **`HARD_OPERATION_DENIES = { sysctlWrite: false, machPrivTaskPort: false }`**：两项均不新增硬拒。与原 profile 对照，附加两条 deny 后 `osascript` 和 `npm` 因信号 6 退出、`swift --version` 退出 1；原 profile 下三者均退出 0。`mdls /` 和 `plutil -h` 在两边均退出 1，不是新增失败。两项只作联合对照，不能据此断言各自单独的影响；继续知悉默认放行的风险。

GPU / 硬件编码未在本次重跑：本检出未找到既有探针资产，旧验收的 8 项通过只证明旧 profile，不证明新增 deny 的兼容性。两项 deny 已因命令对照失败而回退，不能声称 GPU 在新增 deny 下通过。完整 profile、命令、输出和临时 HOME 清理核对见执行工作区 `.superpowers/sdd/2026-12-27-sandbox-permission-model-p1/probes.md`（gitignored）。

## 18. Phase 1 实施记录（2026-12-27）

- **范围**：Phase 0 探针 + Phase 1（权限核心叶子与硬边界 / 受保护配置与 Git 路径 / 规则求值与统一存储迁移 / Seatbelt 固定顺序与受保护可审批 / PermissionService + 子进程桥 + IPC / 拒绝分类器与 bash 门控 D1 / 文件工具权限闸 + WorkspaceFS + 审批 diff / 打开外部应用四粒度 + once 租约 / Renderer 四粒度审批面 + 设置页 D2）。依据计划 `docs/plans/2026-12-27-sandbox-permission-model-p1.md`（12 任务）、Task 3 已确认预览 `.omo/previews/2026-12-27-sandbox-permission-model-p1.html` / `preview-confirmed.md`；执行台账 `.superpowers/sdd/2026-12-27-sandbox-permission-model-p1/progress.md`（gitignored）。
- **代码提交**：设计 `269fc039`、计划 `fac09b9e`、Phase 0 探针 `03c58167`；实现 `0fcfcc81` … `61f186a7`（Task 4 `0fcfcc81`/`59d3ff9a`、Task 5 `74d7d166`/`e15979b2`、Task 6 `9e2d3108`/`838eab9c`、Task 7 `626c9b39`/`1045113e`、Task 8 `fa70aacc`、Task 9 `eb67c7eb`/`f0ec48bc`、Task 10 `3d6d5065`/`c09db5b2`、Task 11 `61964f9a`；全量门禁测试夹具修复 `66353d1a`；验收缺陷修复 `5ff2d960`〔D1/D2〕、`61f186a7`〔D3〕；文档提交见分支末提交）。未升版本号（研发期 `2.1.0-alpha.106`）。
- **实施期关键裁定**（已落入代码与 §6.2 / §6.5 / §15）：
  1. Task 1 探针：`ANCESTOR_DENY_MODE='literal'`、`HARD_OPERATION_DENIES` 两项 `false`（§17）。
  2. Task 5/6：项目信任键统一 `permission_project_trust_v1_<workspaceId>`；旧全局打开外部应用永久授权改写入新用户规则；`open-state` 读库失败 fail-closed；`open_external` 的 once 租约只在 `shell-background` spawn 查询（`net-trust-op` 可选 `consumeOpenOnce: true`）消费，`permission-gate` 刷新不消费；工作空间删除清理钩子结算 open_external pending；旧设置页打开外部应用单选由 `permissions:setOpenExternalPolicy` 读写用户规则（Task 11）。
  3. Task 6：Seatbelt 固定顺序按 §6.2 15 段；`/usr/local` 仅 full-disk 无条件例外、confined 仅明确批准路径在 H2 之后；受保护配置条目 / 批准 / `.momo` 解析符号链接落点并同时保护；Git 受保护项直接父目录加 `file-write-create/unlink` literal 拒绝；普通精确授权经 `grantWriteAllowPaths` 透传；硬边界 paths 编译前过滤；`ruleWriteDenyPaths` 排在全部 allow 之后。
  4. Task 9：受保护配置祖先（`autostartProtectedAncestorDirs` + `/`）在文件工具层同一硬拒（gate 不调桥 / `WorkspaceFS` `HardBoundaryError`），`workspaceProtectedPaths` 不参与反向祖先；受保护目标只接受锚定在条目自身 / 之内的 allow（`rules.ts` 求值、`WorkspaceFS` 匹配、profile 三处一致）；普通越界审批改最近存在目录、display == canonical、最近目录是受保护祖先时 `NO_APPROVABLE_TARGET_HINT`；删除过期 `isProtectedWritePath`。
  5. Task 11：预览定值逐项落地（工具门五按钮 / 外部应用卡五按钮 / 设置页会话·工作空间·用户规则分组与撤销二次确认）；`permissions:revokeRule` 与 `permissions:setOpenExternalPolicy` 暴露；`Dialog/ConfirmDialog` 可选 `compact` 不改默认；`open_external` 无会话时 `scopes` 不含 once / session。
  6. Task 12 验收修复：D1 审批通过目标播种 `ReadTracker` 基线（普通工作空间读守门保持）；D2 既有受保护 / 外部文本文件 diff 安全原始预览（硬边界 / `.git` 非受保护 / 二进制 / 非法 UTF-8 / >512KiB 返回 null）；D3 `listAllPermissionGrants` 过滤空授权组 + renderer 防御过滤与空态。
- **门禁**（2026-12-27，修复波后最终取数，先 `npx pnpm@9.0.0 build` 重建 electron + renderer dist）：build / typecheck / lint 退 0；electron 838 文件 / 10398 用例通过、20 用例跳过（841 文件总数，3 文件跳过；零失败）；renderer 335 文件 / 5587 用例通过；改动 / 新增 electron 测试文件（52 个手工列示）eslint 0 errors / 0 warnings；真实库 `sqlite3 immutable=1` 只读核对：1 个工作空间 `ws`、`permission_%` 键 0、夹具名 0（门禁前后一致）。目标套件首跑发现的 4 个非 fork `doExecuteTool` 测试夹具缺权限桥替身问题已由 `66353d1a` 修复（`tests/agent tests/mcp` 326 文件 / 4069 用例通过）。
- **隔离真机验收**（`momo-acceptance`，隔离实例 + build 产物直启 + mock LLM + 临时 HOME，2026-12-27；报告 `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report.md`，证据 438 份）：**pass 22 / 总 27（fail 3 · blocked 0 · n-a 2）**。缺陷：D1（P1）审批后既有受保护/外部文件仍被 Read-before-Edit 拒、D2（P2）既有文本文件卡误显示二进制占位、D3（P2）撤销最后授权后设置页残留空分组标题；均只报告未修，随后修复（`5ff2d960` / `61f186a7`）并重新构建。验收其余：受保护配置 `.zshrc` / `.git/hooks` / `.git/config` 可审批（`.git/hooks` 新建通过）、`.git/index` / `~/.ssh` / `/usr` / `.momo` 硬边界无卡固定提示、D1 默认/full-disk 无卡快速收尾、祖先 literal 误伤保留且 rename 落位被拒、打开外部应用四粒度（once 消费一条 / 真实 282s TTL / session / workspace / forever 规则 / 旧授权迁移显示撤销）全部通过、设置页列表 / 二次确认 / 规则驱动单选、第 6 项整台电脑写域 GPU 8 探针全 OK / 默认写域 `docker ps` 正常 / `cp -R` 到 `~/momo-sandbox-check` 成功并清理、第 7 项 `osascript` 立即报错无卡无 SecurityAgent 旁证（负责人盯屏人工确认后续完成，见下）；UI 明暗两套截图与 `preview-confirmed.md` 逐项对上；清理无残留（临时 HOME、真实库只读未变、负责人 dev 实例未动）。
- **缺陷修复复核**（`momo-acceptance` 定点，重建后 build 16:27:18/16:27:43；报告 `.omo/qa-reports/2026-12-27-sandbox-permission-model-p1/report-recheck.md`）：D1/D2/D3 修复后复核（D1a `.git/config` 只这一次 / D1b fresh 会话本工作空间写 `~/.zshrc` / D1c 永久写 `.inputrc` 均成功且无「文件未读取」、D1d 普通工作空间未读仍拒；D2 既有 `.zshrc` / `.git/config` 卡真实 `-/+` diff、新文件 diff 正常、硬边界无内容泄漏；D3 撤销最后会话/工作空间（含 legacy 迁移）显示空态无空组标题，focus / 重载 / 规则列表 / 二次确认正常；smoke 硬边界与 bash 审批正常、日志无新回归）**全部通过**；随后补齐两项人工 / 真内核检查——**负责人盯屏 `osascript` 确认「没有看到」任何 macOS 系统授权框**（原 6b n-a → pass，证据 `r2-osascript-human-confirm.md` / `r2-osascript-verdict.json`）与 **`/usr/local` 真内核探针 3/3**（R2a confined 未批准被拦无文件 / R2b confined 点「只这一次」后成功写入且无 `/fdw` / R2c full-disk 直接成功带 `/fdw`，证据 `r2-010` / `r2-020` / `r2-030` / `r2-040` / `r2-050`；探针文件已清理，目录由负责人 `sudo rm -rf` 清空）。**复核报告最终计数 pass 11 / 总 11（fail 0 · blocked 0 · n-a 0）**；原验收 27 点折算：D1/D2/D3 修复闭环、6b 转 pass、仅 7e「不可用粒度禁用态 live 不可触发（单测覆盖）」保留 n-a（pass 26 / n-a 1 / fail 0）。清理无残留（自家 Electron / driver / mock / tmux / 作用域假 key 均清，9222/39121 零监听，真实库只读 `ws` / 0 `permission_%` 键，真实 HOME 与负责人 dev 实例未动）。
- **消费面矩阵**：`.omo/feature-matrices/2026-12-26-sandbox-permission-model.md`（gitignored；W1–W4 完成，W5 已按本轮证据逐行回填）。
- **Phase 2 / 3 待办**：`permissionMode` 设置 UI 与文件工具写域联动、`full-allow` 会话级开关、项目规则 `.momo/permissions.json` 编辑 / 信任哈希 UI、用户规则完整 CRUD UI（类型 / 路径 / 命令 / 网络 / 外部目录）、网络域名代理与 mediated 段、`external_directory` 写规则、hub 协议 scope 字段、`permission:settled` 统一事件、Linux / Windows 对齐与实机验证。
