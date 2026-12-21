# 沙箱「默认放行、只拒核心」设计

- 日期：2026-12-19
- 状态：已确认（负责人 2026-12-20 批准，含附录 A 的 R1–R4）；附录 B 为实施期修订 B1–B13（2026-12-21，含执行期补立的 Task 4b——文件写工具不套 OS 沙箱——与执行期发现的已知限制）
- 取舍一句话：**macOS seatbelt profile 从「默认拒绝再逐项放行」倒成「默认放行再拒四条核心」——没点名的都是兼容性，一律可用；内核只管四条核心。**
- 取代关系：`docs/specs/2026-09-10-shell-tools-os-sandbox-design.md` §5.3（Seatbelt 剖面）自本文起以本文为准；其余章节（探测、三态决策、写授权卡、网络信任门）不变。`2026-11-05-sandbox-full-disk-write-design.md` §5.4 的写域清单不变。

## 1. 背景与动因

2026-12-13 至 12-18 的「鹈鹕踩单车视频生成」会话里，agent 要用硬件编码器出视频，结果 `AVAssetWriter` 与 VideoToolbox 的像素缓冲池全部报 -6662、Metal 拿不到设备，多轮试探后只能下载 ffmpeg 做 CPU 软渲染，成片粗糙。

根因只有一条：现行 profile 是 `(deny default)` 加一张允许清单，没有放行 `iokit-open`。同一成因还带来一批与安全无关的限制（2026-12-18 在本机用现行 profile 实测，对照无沙箱基线）：

| 被拦的能力 | 症状 | 内核拒绝记录 |
|---|---|---|
| IOSurface、视频帧缓冲 | `IOSurfaceCreate` 为 nil，像素缓冲池 -6662 | `iokit-open-user-client IOSurfaceAcceleratorClient` |
| GPU（Metal / SceneKit） | `MTLCopyAllDevices` 为 0 | `iokit-open-user-client AGXDeviceUserClient` |
| 给自己起的子进程发信号 | `kill $!`、`pkill`、Node `child.kill()`、Python `p.terminate()` 全部 EPERM | `signal children` |
| POSIX 共享内存 | Python `multiprocessing.shared_memory` 报 PermissionError | `ipc-posix-shm-write-create` |

负责人的立场（2026-12-19）：用户使用过程中除核心安全外都不应限制，否则是体验问题。

### 1.1 主流对照（2026-12-18 查官方文档与源码）

| 工具 | 默认套 OS 沙箱 | 沙箱管什么 | 被拦之后 |
|---|---|---|---|
| Claude Code | 不套 | 开启后只写启动目录与临时目录；新站点先问；凭据默认不挡，Docker 凭据明说保持可读 | 可申请到沙箱外重跑；`docker` 命令的官方解法是加入 `sandbox.excludedCommands` 不套沙箱跑 |
| Codex | 套 | 默认拒绝再逐项放行（仿 Chrome）；只写工作区；默认断网；IOKit 只放电源管理 | 单条命令可申请加权限或到沙箱外跑 |
| Gemini CLI | 不套 | 开启后默认跑 Docker；seatbelt profile 默认拒绝并明确拒掉 Docker 套接字与二进制 | 弹「沙箱扩权请求」 |
| Copilot CLI | 不套 | 开启后只写当前目录与临时目录；网络默认开；凭据用占位符加代理下发 | 默认允许申请单条命令绕过沙箱 |
| Cursor | 不套 | 命令前缀允许列表或分类器审；文档明说允许列表「并非安全边界」 | 逐条询问 |
| OpenCode | 不套 | 默认全放行，只有读 `.env` 要问 | 允许一次 / 一直允许 / 拒绝 |

三点与本文相关：

1. 默认拒绝的两家（Codex、Gemini）都在 profile 里逐条补过兼容性——给自己的子进程发信号、读进程信息、伪终端、Python 信号量、PyTorch 的共享内存。Gemini 还要 import 系统的 `system.sb` 才不崩。这条路要持续打补丁。
2. 两家都只放了电源管理的 IOKit，所以它们里面同样用不了 GPU 和硬件编码。
3. Claude Code 明说沙箱不是安全边界，且必留出口。

我们原来是 Codex 式的常开默认拒绝，既没有它的出口，也没做它的兼容清单。

## 2. 目标、非目标、反目标

### 2.1 目标

1. 四条核心由内核强制，见 §3。
2. 其余能力默认可用。至少覆盖本机实测过的：IOSurface、Metal、硬件编解码（H.264 / HEVC）、给自己的子进程发信号、POSIX 共享内存、动态库加载、JIT。
3. Docker 默认可用。
4. 模型拿到的工具描述与事实一致。
5. 以下既有机制语义不变：写授权卡、网络设置、写域设置、严格 / 宽松模式、三态决策与结果里的沙箱 tag。

### 2.2 非目标

- 不做「单条命令到沙箱外跑」的升级通道。
- 不改 Windows（没有 OS 沙箱）。
- 不做网络代理或域名白名单。
- 不收敛 `mach-lookup`（既有已知边界不变）。
- 不照 Codex 把工作区内的 `.git` 设为只读。

### 2.3 反目标

- 往 profile 里加「兼容性放行」式的逐项 allow，例如把 `iokit-open` 写成三个类的白名单。那是没选的方案乙，而且类名会随机型和系统版本漂移。
- 保留 `~/.docker` 的读屏蔽。
- 为了让 `ps`、`sudo` 能用而关掉沙箱。
- 放开给沙箱外进程发信号。
- 改动写授权卡、网络开关、写域开关的既有语义。

## 3. 四条核心

| # | 核心 | 现状 | 本文 |
|---|---|---|---|
| 1 | 别毁数据：只能写工作空间与临时目录，系统目录与凭据目录永远不可写 | 已有 | 不变，另见 §5.3 的自启动位置 |
| 2 | 别泄密：凭据目录不可读 | 已有 | 清单去掉 `~/.docker`，见 §6 |
| 3 | 别越权、别留后门：自启动位置不可写；不向沙箱外应用发 Apple Events | 自启动位置没有；Apple Events 靠默认拒绝顺带挡住 | 自启动位置新增，见 §5.3；Apple Events 显式拒绝，见 §5.6 |
| 4 | 别伤沙箱外：不给沙箱外进程发信号 | 靠默认拒绝顺带做到 | 显式写规则，见 §5.4 |

第 3 条里的自启动位置是本文唯一新增的保护，负责人已同意，清单明细见 §5.3。Apple Events 的拒绝是维持现状，负责人裁定见附录 A 的 R4。

## 4. 方案比较

**甲（选定）：默认放行，只拒核心。** profile 以 `(allow default)` 开头，后面只写拒绝。没点名的操作按构造可用，不再有长尾。代价是没写进拒绝清单的东西一律放行，清单本身必须对。

**乙：保持默认拒绝，照 Codex 精修白名单。** 补 IOKit 白名单、信号、共享内存、伪终端。最保守，但这是 Codex 和 Gemini 在持续打补丁的路子，下一个陌生框架还可能撞上新的拒绝。

**丙：默认不套沙箱，靠问人和护栏。** 把宽松模式设为默认。零兼容成本，但四条核心失去内核保障。Momo Studio 的 agent 常在无人值守时运行（鹈鹕会话里有一个每 5 小时触发的循环任务），问人在这种场景里不顶用。

负责人裁定（2026-12-19）：走甲。

## 5. macOS Seatbelt profile

文件：`electron/src/main/sandbox/macos.ts` 的 `renderSeatbeltProfile`。

### 5.1 骨架

```scheme
(version 1)
(allow default)

;; 核心 2：凭据不可读（清单来自 policy.ts 的 sensitiveCandidates，逐条）
(deny file-read* (subpath "<home>/.ssh"))
;; …共 7 条，见 §6

;; 核心 1：写域，两选一，见 §5.2
…

;; 核心 3：自启动位置，位于全部写 allow 之后，见 §5.3
…

;; 核心 4：不给沙箱外发信号，见 §5.4
(deny signal)
(allow signal (target self) (target children) (target same-sandbox))

;; 别越权：不向沙箱外的应用发 Apple Events，见 §5.6
(deny appleevent-send)

;; 网络关时追加，必须是最后一条
(deny network*)
```

顺序约束：

- `(allow default)` 恒为首条。
- 信号是先 `(deny signal)` 再放行三个目标。只写 `(deny signal (target others))` 无效，2026-12-18 实测仍能杀掉沙箱外进程。
- `(deny appleevent-send)` 放在信号段之后。
- `(deny network*)` 在最后。
- 自启动位置的 deny 在全部写 allow 之后，包括动态授权的 allow。

### 5.2 写域两态

**confined（默认）**

```scheme
(deny file-write* (subpath "/"))
(allow file-write* (subpath "<workspaceDir>") (subpath "<tmpDir>") (subpath "/private/tmp"))
(allow file-write* (literal "/dev/null"))
;; 伪终端节点，清单留给实现者，可参考 Codex：/dev/ptmx 与 ^/dev/ttys[0-9]+
(allow file-write* (subpath "<extraWriteDir>"))   ;; 动态授权，逐条
```

与现行 confined 的差异只有多出伪终端节点。其余可写位置不变。

**full-disk**

`(allow default)` 已经放开全盘写，所以只保留现有的 deny 清单：`FULL_DISK_WRITE_DENY_DARWIN` 的 7 个系统目录（清单不得增删）、凭据目录写拒、`/usr/local` 的 re-allow。与现行一致。

### 5.3 自启动位置

两种写域下都拒绝写入，且没有授权卡出口：

| 位置 | 理由 |
|---|---|
| `~/Library/LaunchAgents` | 用户级开机自启 |
| `~/.zshenv`、`~/.zprofile`、`~/.zshrc`、`~/.zlogin`、`~/.zlogout` | zsh 启动文件 |
| `~/.bashrc`、`~/.bash_profile`、`~/.bash_login`、`~/.profile` | bash 与 POSIX sh 的启动文件 |
| `~/.kshrc` | ksh 启动文件 |
| `~/.tcshrc`、`~/.cshrc`、`~/.login` | tcsh 与 csh 启动文件，系统自带 |
| `~/.config/fish/config.fish`、`~/.config/fish/conf.d` | fish 启动文件与启动片段目录 |
| `~/.xonshrc`、`~/.config/nushell` | xonsh 与 nushell 的启动配置 |

- 该清单不做磁盘存在性过滤。目录不存在时也要挡住「创建它」这个动作。
- 该清单是一份固定超集，不按用户的登录 shell 分支（附录 A 的 R2）。`electron/src/main/sandbox/path-resolve.ts` 的 PATH 探测执行的是 `$SHELL -l -c`，登录 shell 是 fish 的用户只列 zsh 和 bash 就保护不到。
- 为什么要挡：同一个 PATH 探测在沙箱外执行，会加载用户的启动文件。agent 能写 `~/.zshrc` 就等于能在沙箱外执行代码。
- 为什么不给出口：这是核心，与 full-disk 下的系统目录同级。
- 行为要求：写入这些位置失败时，不弹授权卡，结果末尾附一句固定提示，意思是「这是自启动位置，沙箱始终不允许 Agent 写入，需要改动请交给用户」。文案留给实现者。
- 实现约束一：`electron/src/main/agent/tools/sandbox-write-hint.ts` 的写拦截检测在 confined 下见到 EPERM 就弹卡，并把 `~/Library/LaunchAgents` 归一成 `~/Library` 去征求授权。授权后重试仍然 EPERM，会空转到轮次上限。所以提取被拦路径时要把自启动位置剔掉；剔完为空就不算写拦截，只附提示。
- 实现约束二：`electron/src/main/sandbox/write-blocked-emit.ts` 的 `inspectEventBatch` 是主进程侧的迟到兜底。它用写死的 `seatbelt/x` 调 `detectWriteBlocked`，不看写域，所以会对自启动位置的失败照弹授权卡。同一种剔除要加在这条路径上（附录 A 的 R3）。
- 实现约束三（执行期补立，2026-12-21；附录 B 的 B1–B4）：以上两条只覆盖 bash 那条链。文件写工具（`write_file` / `edit_file` / `apply_patch` / `mv` / `rm` / `mkdir` / `office_copy`）不套 OS 沙箱，自启动位置的拒绝落在 `WorkspaceFS.assertInWorkspace` 的写模式上——不弹卡、直接回固定提示；文案见附录 B 的 B11。
- `/Library/LaunchAgents` 与 `/Library/LaunchDaemons` 已被 full-disk 的系统目录 deny 覆盖，confined 下被全盘 deny 覆盖，不单列。

### 5.4 信号

`(deny signal)` 之后放行 self、children、same-sandbox 三个目标。2026-12-18 实测：

- 杀自己起的子进程成功。
- 杀沙箱外的进程 EPERM。沙箱内 `pkill -f` 匹配到沙箱外进程时逐个报 Operation not permitted。
- `ppid` 不是合法的 target 名，不要用。

另一个会话的沙箱命令属于另一个沙箱实例，按 same-sandbox 的定义不在放行范围，与现状一致。

### 5.5 seatbelt 自身解不了的限制

即使 `(allow default)`，以下仍然不可用，2026-12-18 实测：

- setuid 程序：`ps`、`sudo`、`top`、`su`、`crontab`、`traceroute`。内核记为 `forbidden-exec-sugid`。`process-exec-sugid` 不是可写的规则名，sandbox-exec 报 unbound variable。
- `launchctl`：launchd 拒绝沙箱进程，内核记为 `forbidden-launchd-operation`。

这是接受的现实。`ps` 的替代是 `pgrep`、`lsof` 与 `process_list`，工具描述里继续告知模型。

### 5.6 Apple Events

profile 含一条 `(deny appleevent-send)`，沙箱内进程不能向其它应用发 Apple Events。这是维持现状，不是新增限制（附录 A 的 R4）。

- 规则名 `appleevent-send` 存在，2026-12-19 用 sandbox-exec 做过语法检查，没有发任何 Apple 事件。
- 为什么拒：收事件的应用在沙箱外运行。agent 可以借 Terminal 或 System Events 在沙箱外执行命令，四条核心全被绕过。系统的授权弹窗是通用提示，挡不住被注入的 agent 劝用户点允许。
- 代价：agent 控制不了 Mac 上的其它应用，例如用 AppleScript 切歌、记备忘录。
- 真机上被拒时是否仍弹系统授权框，没有测，放主机验收（§11 第 6 条）。

## 6. Docker

### 6.1 现状（2026-12-19 OrbStack 运行中实测）

| 命令 | 现行 confined 与 full-disk |
|---|---|
| `docker ps`、`docker images`、`docker run` | 成功，但每条命令先输出一行 `WARNING: Error loading config file: open ~/.docker/config.json: operation not permitted` |
| `docker context ls` | 失败，`~/.docker/contexts/meta` 不可读 |
| `docker build` | 回退到已弃用的 legacy builder，因为找不到 `~/.docker/cli-plugins` 里的 buildx |

能跑通是因为 OrbStack 提供了 `/var/run/docker.sock`。Docker CLI 退回默认端点。写域不管 UNIX 套接字：confined 下连家目录里的套接字照样连通。

### 6.2 改动

`sensitiveCandidates` 去掉 `~/.docker`，整目录不再屏蔽。该函数为 macOS 与 Linux 共用，两个平台同时生效。

设计者裁定：连 `~/.docker/config.json` 一起放开，而不是只挡这一个文件。理由是实测「只挡 config.json」的变体每条命令都带 WARNING，当前上下文丢失后退回默认端点，在套接字只存在于 `~/.docker/run/docker.sock` 的环境里会连不上。Claude Code 的立场相同，它明说 Docker 凭据保持可读。macOS 上 registry 凭据通常存在钥匙串的凭据助手里，本机 `config.json` 的 `auths` 为空。

### 6.3 接受的代价

Docker 守护进程在沙箱外运行。沙箱内进程能连上它，就能让守护进程替自己读写宿主机文件。2026-12-19 实测：

- 沙箱内 `ls ~/.ssh` 报 EPERM；经 `docker run -v ~/.ssh:/h:ro` 读到了 3 个条目。
- confined 下沙箱内往家目录写文件报 EPERM；经 `docker run -v ~:/h` 写成功，沙箱外核对存在。

也就是说 Docker 可用之后，四条核心只防手滑，挡不住主动绕过。这个口子现在就存在（上表第一组实测就是在现行 profile 下做的），不是本文新开的。负责人裁定（2026-12-19）：接受，Docker 默认可用。

### 6.4 confined 下的已知行为

`docker build` 会写 `~/.docker/buildx`。confined 下第一次会报 EPERM，走现有的写授权卡，授权 `~/.docker` 后可用。2026-12-19 实测 confined 加 `~/.docker` 可读时，`docker ps`、`docker run`、`docker context ls` 正常，`docker build` 报 `open ~/.docker/buildx/activity/.tmp-…: operation not permitted`。不为此加预置授权。

## 7. Linux 与 Windows

**Linux（bwrap）**

- `~/.docker` 的遮蔽随共享清单一起消失。原来是用 tmpfs 盖住 `~/.docker`。
- 其余不动。bwrap 现在只换文件系统视图与网络命名空间，不换 pid、ipc，所以发信号、共享内存、读进程信息本来就是放行的，已经是默认放行的形态。
- 两处与 macOS 不对齐，留作后续，必须在 Linux 实机或 CI 上验证后才做：
  - 设备节点用的是 `--dev /dev` 的最小集，用不了 `/dev/dri` 下的 GPU。
  - full-disk 下没有自启动位置保护。

**Windows**：无 OS 沙箱，不涉及。

## 8. 告知模型与用户

### 8.1 bash 工具描述

文件：`electron/src/main/agent/tools/shell-tools.ts` 的 `shellToolDescription`，断言在 `electron/tests/agent/tools/shell-tool-description.test.ts`。

现状有四处与事实不符，都要改：

1. 「仅可写 workspace 与 /tmp」写死了。改成不带参数、同时陈述两种写域的文案，并说明命令结果里 `sandbox:` 一行带 `/fdw` 即为整台电脑可写。不给描述函数加写域参数，原因见附录 A 的 R1。
2. 「沙箱内无法启动 GUI 应用与系统浏览器（open/LaunchServices 被拒）」。2026-12-18 实测沙箱内 `open -b <不存在的 bundle id>` 得到的回复与无沙箱时一字不差，LaunchServices 是可达的。没有真的启动应用，所以「能否启动」未证实。本轮只删掉这句不实的断言，保留「需要网页内容用浏览器工具」的指引。是否拦截 `open` 另行立项。
3. 「沙箱内 ps 与 kill 系统调用被拦截……bash 里 kill 必失败」。改后的事实：
   - macOS：`ps`、`sudo`、`launchctl` 不可用；可以给自己起的子进程发信号；给沙箱外进程发信号会被拒。
   - Linux：`ps` 与 `kill` 都可用。现行描述对 Linux 本来就不对。
   - 所以这段要按平台分开写。
4. 没有提到自启动位置不可写。补一句。
5. 没有提到 Apple Events 被拒。macOS 段补一句：不能用 `osascript` 让其它应用替自己干活。

### 8.2 进程工具描述

`electron/src/main/agent/tools/process-tools.ts` 第 32 行与第 59 行的两段描述写着「沙箱内 ps/kill 被系统拦截」「bash kill/pkill 会被系统拦截（EPERM）」。改后给子进程发信号可用，`ps` 在 macOS 仍不可用。两段都要改，保留「查进程用本工具」的指引。

### 8.3 设置界面

`renderer/src/components/settings/SandboxSettingsPanel.tsx` 的文案逐句核过，改后仍然成立，不改。「文件写入范围」两段说明与确认弹窗里「系统关键位置与密钥类敏感信息仍受保护」都是事实。是否补一句自启动保护，留给实现者按最小改动判断。

`SandboxNotice.tsx` 只讲网络关、bwrap 未装、PowerShell 未授权三件事，不涉及。

## 9. 消费面

机械枚举（锚①策略与剖面的调用点、锚②用户可见文案、锚③沙箱 tag 的读取点）的结果落盘在 `.omo/feature-matrices/2026-12-19-sandbox-default-allow-core-deny.md`。分类结论：

- **改**：`sandbox/macos.ts`、`sandbox/policy.ts`、`agent/tools/sandbox-write-hint.ts`、`sandbox/write-blocked-emit.ts` 的迟到兜底（§5.3 实现约束二）、`agent/tools/shell-tools.ts` 的描述、`agent/tools/process-tools.ts` 的描述，以及对应的测试。
- **随共享清单自动生效、本身不改**：`sandbox/linux.ts`。
- **不改**：`sandbox/index.ts` 的两个 resolve 函数（调用面不变，tag 不变）、`agent/tools/shell-background.ts` 的 `prepareShellSpawn`、`agent/tools/shared/sandboxed-exec.ts`（run_js 通道网络恒关不变）、设置界面两处、Windows 路径。
- 四类展示面（资源目录页、选择器候选、命令引用入口、各编辑器）：沙箱不是资源类型，四类都不涉及，矩阵里各有「不改」行。
- **执行期补立（Task 4b，2026-12-21；附录 B 的 B1–B4）**：文件写工具不套 OS 沙箱，「改」这一类另加 `files/workspace-fs.ts`（写模式）、`agent/tools/write-grant-tool.ts`（映射成固定提示）、`agent/tools/file-tools.ts`、`agent/tools/apply-patch-tools.ts`、`agent/tools/office-tools.ts`（写意图预检），以及 `sandbox/policy.ts` 的 `isProtectedWritePath`；消费面矩阵 W2 的对应行由计划 Task 7 补。

`resolveSandboxedSpawn` 是 office-pro 插件 `run_js` 的通道，与本设计同时受益：GPU、发信号、共享内存同样放开，网络仍然恒关。

## 10. 测试策略

现有断言要改的：

- `electron/tests/sandbox/macos.test.ts`：骨架断言从 `(deny default)` 换成新骨架，并锁顺序（allow default 居首、信号先拒后放、network 拒绝在末、自启动 deny 在授权 allow 之后）。
- `electron/tests/sandbox/policy.test.ts`：敏感清单不再含 `.docker`；新清单形态锁。
- `electron/tests/sandbox/sandboxed-spawn.test.ts`：网络关的断言从「不含 allow network*」改为「含 `(deny network*)` 且在末尾」。
- `electron/tests/agent/tools/shell-tool-description.test.ts`、进程工具描述的测试。
- `electron/tests/agent/tools/sandbox-write-hint.test.ts`：`.docker` 的读遮蔽样例已不成立，换样例或删。

新增的锁：

- **原则锁**：渲染出的 profile 里不得出现 `iokit-open`、`ipc-posix`、`process-info`、`pseudo-tty`、`mach-lookup` 这些兼容性 allow。防止将来退回方案乙。
- **Apple Events 拒绝在位**：渲染出的 profile 含 `(deny appleevent-send)`。单元套件里不发真实的 Apple 事件，否则开发机上会弹系统授权框；行为验证放主机验收。
- **自启动不弹卡**：被拦路径只含自启动位置时，`detectWriteBlocked` 为假且结果带固定提示；混有普通路径时只对普通路径弹卡。
- **迟到兜底同样不弹卡**：`write-blocked-emit.ts` 的 `inspectEventBatch` 收到只含自启动位置的失败结果时不产出授权信号。
- **真机 seatbelt 行为锁**（`describe.skipIf(process.platform !== 'darwin')`，用真实 `sandbox-exec` 跑渲染出的 profile）：
  - 杀自己起的子进程成功；杀沙箱外进程 EPERM。
  - 凭据目录不可读（测试的 HOME 已被重定向到临时目录，先在里面建 `.ssh`）。
  - 网络关时连接回环端口被拒。
  - 自启动位置写入 EPERM，两种写域各一条。
  - POSIX 共享内存可用。
- GPU 与硬件编码不进单元套件（要编译 Swift），放真机验收。

## 11. 主机验收

按 `momo-acceptance` 用隔离实例做。探针程序留在 `/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/sb-probe/`（`sbprobe`、`sbdeep`、`shmprobe` 及各 profile），可直接复用。锚点：

1. **存量场景**：已有的「视频生成测试」工作空间、保持 full-disk 设置，在会话里让 agent 跑 `sbdeep`，八项全 OK。
2. **默认场景**：新装隔离实例、builtin 的 general-assistant、confined 写域，跑 `docker ps`、`docker context ls` 正常无 WARNING；`docker build` 弹一次授权卡。
3. 两种写域下写 `~/.zshrc` 均失败且不弹卡。
4. 网络关：`curl` 被拒。
5. 写授权卡、撤销授权、网络设置、写域设置的行为与改前一致。
6. 沙箱内 `open -a` 能否真的启动应用；`osascript` 向其它应用发事件是否被拒、被拒时弹不弹系统授权框。结论回填 §12。

## 12. 已知边界与残余暴露

改后以下面仍然敞开，都是既有状态或本轮接受：

- `mach-lookup` 全放行：钥匙串可经 securityd 查询；LaunchServices 可达（§8.1 第 2 条）。
- `iokit-open` 全类放行。摄像头、麦克风另受系统 TCC 管控，未测。
- Docker 可绕过四条核心（§6.3）。
- `sysctl-write` 放行。非 root 可写的项极少。
- 同用户的可调试进程可被附加。
- 自启动清单之外的高价值配置不在保护内，例如 `~/.gitconfig`。
- Apple Events：profile 显式拒绝（§5.6），与现状一致。agent 不能用 `osascript` 让沙箱外的应用替自己干活，代价是控制不了 Mac 上的其它应用。真机上被拒时是否仍弹系统授权框，待验收确认。
- `ps`、`sudo`、`launchctl` 固有不可用（§5.5）。
- Linux 两处未对齐（§7）。
- 执行期发现的其余已知限制（full-disk 下后台命令结束后的读取不附提示、路径提取器认不出的写法仍弹卡、子进程与主进程的提取口径不同、悬空符号链接绕过 `WorkspaceFS` 的逃逸防线、rc 文件是指向清单外的符号链接时按真实目标判等）见附录 B 的 B12；待负责人定的自启动清单完整性见 B13。

## 13. 留给实现者的

- confined 下伪终端节点的确切清单。
- 自启动位置的固定提示文案。
- 设置界面是否补一句自启动保护。
- 测试文件的组织方式。
- Linux 两处后续对齐的时机，前提是有 Linux 实机或 CI 验证。

以上各项随实现定稿的结论见附录 B 的 B11（Linux 两处本轮未做，见 B13）。

## 附录 A：独立评审后的修订（2026-12-19）

Builder Check 提出三个问题与一处更正。

**R1 bash 描述不随写域变，文案同时陈述两种写域（设计者裁定）。** 工具描述在 runtime 子进程启动时经 `getAllToolDefs`（`runtime-entry.ts:938`）定稿一次。子进程读不到设置，写域只在每次 bash 调用时经授权桥异步到达。要让描述跟着写域走，要么子进程缓存、每轮重建，有滞后；要么主进程经 RuntimeConfig 或 task-config 下发，那是跨 IPC 契约。两者都与本设计的体量不相称。所以不加参数，文案同时陈述两种写域，并指向结果里 `sandbox:` 一行的 `/fdw` 标记。

**R2 自启动清单是固定超集，不按 `$SHELL` 分支（设计者裁定）。** PATH 探测执行 `$SHELL -l -c`。登录 shell 是 fish 等的用户，在只列 zsh 与 bash 的清单下不受保护。超集覆盖 zsh、bash 与 POSIX sh、ksh、tcsh 与 csh、fish、xonsh、nushell。清单之外的 shell 记入 §12。

**R3 `write-blocked-emit.ts` 的迟到兜底要同步剔除自启动位置（评审更正）。** 原稿 §9 把该文件列为不改，是错的。`inspectEventBatch` 用写死的 `seatbelt/x` 调 `detectWriteBlocked`，不看写域，会对自启动位置的失败照弹授权卡。§5.3、§9、§10 已改。

**R4 Apple Events：拒绝（负责人裁定，2026-12-20）。** SBPL 规则名 `appleevent-send` 存在，2026-12-19 用 sandbox-exec 做过语法检查，没有发任何 Apple 事件。profile 加一条 `(deny appleevent-send)`（§5.6），profile 锁断言它在位；行为验证不进单元套件，放主机验收。拒绝等于维持现状，不构成新增限制；代价是 agent 控制不了 Mac 上的其它应用。

## 附录 B：实施期修订（2026-12-21）

任务 1–5 与执行期补立的 Task 4b 已在分支 `feat/sandbox-default-allow-core-deny` 实施并逐任务通过评审（2026-12-21）。计划 Task 7 的全量门禁与隔离真机验收尚未执行——§11 第 6 锚点的两个未证实的点（沙箱内 `open -a` 能否真的启动应用；`osascript` 向其它应用发事件被拒时弹不弹系统授权框——§12 的 Apple Events 一条写着「待验收确认」）、GPU 与硬件编码的真机实测与门禁数字待它回填。本附录记执行期对正文的修订，每条写改了什么、为什么、落在哪；逐条的完整记录在计划 `docs/plans/2026-12-20-sandbox-default-allow-core-deny.md` 各任务的「实施期修订」段与就地改写的正文里，以及执行台账（`.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/progress.md`）的 `Ruling:` 行。分四组：补立的消费面（B1–B4）、裁定（B5–B9）、实现与正文的出入（B10，待整分支评审斟酌）、随实现定稿的细节（B11）；执行期发现的已知限制与待办单列（B12–B13）。测试与计划的同步（夹具补 `protectedWritePaths` 字段、旧 profile 事实的断言换成新事实、清单锁的期望值改用 `path.join` 构造）不改行为，记在计划里，不在这里重复。

**B1 文件写工具不套 OS 沙箱——自启动位置的拒绝落在 `WorkspaceFS.assertInWorkspace` 的写模式上（执行期补立 Task 4b；台账「计划缺口」与第 2 轮裁定）。**

- 改了什么：§5.3 的行为要求（写入自启动位置不弹授权卡）是概括的，正文的两条实现约束只写了 bash 那条链。文件写工具（`write_file` / `edit_file` / `apply_patch` / `mv` / `rm` / `mkdir` / `office_copy`）走 `WorkspaceFS` 加授权卡、不套 OS 沙箱，此前写 `~/.zshrc` 会弹卡、用户放行后写得成，与「自启动位置没有授权卡出口」不一致。补立 Task 4b：`WorkspaceFS.assertInWorkspace(path, { write: true })` 在算出 canonical 之后、逐根判定之前判自启动位置（判定是 `sandbox/policy.ts` 的 `isProtectedWritePath`，见 B3），命中抛类型化错误 `AutostartWriteError`（文案前缀 `AUTOSTART_WRITE_DENIED_PREFIX` = `自启动位置禁止写入: `，前缀是契约、逐字锁在 `tests/files/workspace-fs.test.ts`）；`agent/tools/write-grant-tool.ts` 的 `runWithWriteGrant` 在 catch 里、`extractOutOfWsPath` 之前遇到它直接返回 `PROTECTED_WRITE_HINT`（不上报、不等待、不重执行）。传写模式的有两类：五个写方法（`writeFile` / `createFile` / `createDir` / `deletePath` / `rename`〔源与目标〕——界面 IPC 等其它调用方的纵深防御），与工具的五处写意图预检（`write_file` / `edit_file` / `mv` 的源与目标 / `rm` / `apply_patch` 的路径校验循环，见 B2）。读路径与既有调用方不传 opts，行为不变。`office_copy` 见 B4。
- 为什么不在 `runWithWriteGrant` 的越界分支里判：首轮（`2dddc3e6`）只在越界报错之后触发，两种形态漏掉——`normalizeGrantDirs` 把 `~/Library/…` 的授权归并到 `~/Library` 第一级，extra 根一旦覆盖它（授权过的 extra 根之下不报错），`write_file ~/Library/LaunchAgents/…` 无卡无提示、写得成，而文件写工具没有 bash 那道 seatbelt「授权之后 deny 仍在」的兜底；相对路径在越界分支里按 `process.cwd()` 归一，判不成。`assertInWorkspace` 是文件工具全部读写的唯一入口，相对路径在那里按工作空间根解析；只有在这里查才盖得住「已授权的 extra 根」「相对路径」「`mv` 的目标端」「删除与建目录」四种形态（裁定，`a7dba2a6`）。
- 连带事实（裁定已接受）：工作空间本身落在自启动条目之下时（把 `~/.config/nushell` 这类目录当工作空间打开），工作空间内的写入也被拒——检查排在逐根判定之前、不看命中的是哪个根；`WorkspaceFS` 的写方法还被主进程渲染层 IPC 调（界面里的新建 / 重命名 / 删除 / 保存），同一道检查对它们也生效。
- 落在哪：计划 Task 4b；代码 `sandbox/policy.ts`、`files/workspace-fs.ts`、`agent/tools/write-grant-tool.ts`、`file-tools.ts`、`apply-patch-tools.ts`、`office-tools.ts`、`sandbox-write-hint.ts`；§5.3 的实现约束三与 §9 的消费面已加指向。

**B2 「只有一条路」：五处写意图预检改写模式、越界分支的提前返回删除；映射同时认类型与文案前缀（Task 4b 第 3 轮裁定 1、2）。**

- 改了什么：`write_file` / `edit_file` / `mv` / `rm` / `apply_patch` 调写方法之前都先有一道**读模式**的 `assertInWorkspace`（取 readTracker 或账本的键），未被 extra 根覆盖的自启动位置在那里抛普通「路径越界」、到不了写模式的检查——第 2 轮在越界分支里留的提前返回因此不是死代码。裁定把五处预检改成写模式（`file-tools.ts` 与 `apply-patch-tools.ts`；`rm` 原先没有自己的预检，第一道检查藏在共享的账本键助手 `toJournalRelPath` 里——那个助手没动，`rm` 在 op 开头另加一道显式预检），`runWithWriteGrant` 里越界分支的提前返回删掉：未授权与已授权两种形态都走「`AutostartWriteError` → 固定提示」这一条路，越界分支只管普通越界；写方法里的写模式检查保留作纵深防御（`a95e7985`）。`mv` 的源也算写意图——把自启动文件移走是改动自启动状态，与 `deletePath` 拒绝对齐。
- 映射同时认类型与文案前缀（裁定 2）：`apply_patch` 的执行体会把 op 阶段的错误包成普通 `Error`（「apply_patch 失败，已回滚（…）: 自启动位置禁止写入: …」），`instanceof` 认不出。`runWithWriteGrant` 的辨认同时认 `instanceof AutostartWriteError` 与文案含 `AUTOSTART_WRITE_DENIED_PREFIX`，代价是文案前缀成了契约。裁定 1 落地后「被包了一层」的形态在 `apply_patch` 上已不可达（路径校验循环在写模式下就抛出原始的类型化错误——评审的变异证明），映射仍按裁定两种都认（纵深）；`instanceof` 那一半在行为上冗余（映射只认文案前缀时用例全绿，台账 minor (deferred)）。

**B3 判定的两条规则与大小写折叠（`isProtectedWritePath`；Task 4b 修复环第 1 轮，评审用探针坐实的两种绕过形态）。**

- 正向：等于清单条目，或在条目之下（`p === x || p.startsWith(x + '/')`；`~/.zshrc.bak` 这类同前缀的邻居不算）——与 bash 侧的 `splitProtectedPaths` 相同。
- 反向（评审 Important 1）：归一后的路径是清单条目的**真祖先**（`x.startsWith(p + '/')`，按段算）也命中——`rm` / `mv` 一个包含条目的父目录（`~/.config/fish`、`~/.config`、`~/Library`、`~`）同样改动自启动状态。只判正向时 `deletePath(~/.config/fish)` 与 `rename(~/.config/fish, <工作空间>/fish-bak)` 都不报错，随后在工作空间里写好再 `rename` 回去即落位、全程无卡无提示；前提很低——放行过一次 `~/.config` 就是常驻 extra 根。bash 侧的 `splitProtectedPaths` 不跟：它是错误文本解析，seatbelt 逐文件 deny、错误行给的就是条目之下的具体路径。与条目无关的路径（`~/.config/<别的 app>`）不受影响。副作用按裁定接受：`write_file <已存在的这类目录>` 由 EISDIR 变成固定提示；`mkdir ~/.config` 被拒（裁定记为「已存在的 `~/.config` 由空操作变成拒绝」，实现上 `~/.config` 不存在时同样被拒——代码注释待补，台账 minor (deferred)）。
- 大小写折叠（评审 Important 2）：macOS 默认 APFS 与 Windows 的卷大小写不敏感，而归一用的 `fs.realpathSync`（JS 实现）在大小写不敏感卷上保留输入拼写（`.zshrc` 存在时 `realpathSync(~/.ZSHRC)` 返回 `…/.ZSHRC`），对不存在的目标更拿不到盘上拼写——大小写敏感的比较下，extra 根 = `~/.config` 时 `writeFile(~/.config/Fish/conf.d/evil.fish)` 判成不命中、写得成。修法：darwin / win32 上两侧按小写折叠后再比（清单条目里 `Library` / `LaunchAgents` 有大写，不能只折一侧），linux 精确比较；代价是 linux 之外大小写不同但指向同一路径的写法一律拒绝。bash 侧由 seatbelt 在内核层拦、不经这行比较，其大小写语义未核实（台账记为观察）。
- 归一与 home：realpath 优先、resolve 兜底（`..` 段词法消解后再判）；home 取 `os.homedir()` 的原样拼写与它的 realpath 两种（`$HOME` 可以是符号链接形态——macOS 的 `/var → /private/var`，而 `WorkspaceFS` 传进来的 canonical 是 realpath 形态）。
- 两份规则：`policy.ts` 是叶子模块，import 不了 `sandbox-write-hint.ts`（会成环），正向规则在那里另有一份（`splitProtectedPaths`），`tests/sandbox/policy.test.ts` 的同步锁对同一批非祖先形态的输入断言两者同答案；反向规则与折叠是文件写侧独有、不在同步锁的表里。`splitProtectedPaths` 的纯字符串逻辑不动；`isProtectedWritePath` 唯一的调用方是 `WorkspaceFS` 的写模式。
- 落在哪：计划 Task 4b 修复环第 1 轮；代码 `sandbox/policy.ts`、`files/workspace-fs.ts`、`office-tools.ts`；提交 `32a46eb7`。

**B4 `office_copy` 目标端预检改写模式、自己接类型化错误（Task 4b 修复环第 1 轮，评审 Minor 3 升格并入）。**

- `office_copy` 不在 `runWithWriteGrant` 之内、目标端预检曾是读模式：目标是自启动位置时写方法拦得住，但账本条目先于写入执行，留下一条没发生的 create / modify，模型收到的是裸文案。修法：目标端预检传写模式、排在读源与记账之前，命中直接返回 `PROTECTED_WRITE_HINT`——不写账本条目、不弹卡；源端是读，保持读模式。做法选「自己 catch」而不是包进 `runWithWriteGrant`：`office_copy` 从来不为普通越界弹卡，包进去等于给普通越界凭空加上弹卡行为，超出「不弹卡」的裁定；普通越界照旧原样上抛。
- 落在哪：计划 Task 4b；代码 `agent/tools/office-tools.ts`；提交 `32a46eb7`。

**B5 `protectedOnly` 加沙箱化 tag 条件（Task 4，评审前裁定）。**

- 改了什么：§5.3 的「只附提示、不弹卡」只在 tag 带沙箱化前缀（`seatbelt/`、`bwrap/`）时成立。宽松模式（`unsandboxed:*`）下没有沙箱，同样的 EPERM 是真实的文件系统权限，「沙箱始终不允许 Agent 写入」是假话——不附提示、也不算 protectedOnly。仍然不复用 `detectWriteBlocked` 的结论：full-disk 的 tag（带 `/fdw`）下签名检测不触发，而自启动位置照拒、提示要照附。
- 为什么：按计划原稿的公式，宽松模式下同样的输出也会附提示（实现者发现）。
- 落在哪：`agent/tools/sandbox-write-hint.ts` 的 `decideWriteBlock`（`protectedOnly = SANDBOXED_TAG.test(tag) && core.protectedOnly`）；读取门控 `gateEndedCommand` 与迟到兜底 `inspectEventBatch` 的入口各有一道沙箱化 tag 的门，不另加条件；提交 `4fdd1611`。

**B6 判定收敛成一个核心函数 `splitProtectedWrite`；源码读取型锁「判定只住在一处」（Task 4 评审修复环第 1 轮）。**

- 改了什么：原稿让 `gateEndedCommand` 与 `inspectEventBatch` 各自手拼「提取 → 剔 → 归一 → 空判」，与 `decideWriteBlock` 的函数体逐字同形——同一个判定三份，任何一份单独演化都无声（实测把读取门控那一份的顺序换成「先归一再剔」，当时 55 条相关用例一条都不红）。收敛成不带 tag 的核心 `splitProtectedWrite(command, text, cwd, home)`：`extractBlockedPaths` → `splitProtectedPaths`（剔自启动位置）→ `normalizeGrantDirs`（归一剩下的，系统根与定位不到的噪声在这里被剔掉）；`protectedOnly = protectedHit && dirs.length === 0`。`decideWriteBlock` = 核心加 tag 条件（B5），`gateEndedCommand` 与 `inspectEventBatch` 直接调核心，两处入口条件一字不动（`31a1a3e0`）。
- 顺序不可换，让顺序要紧的只有目录形态：`~/Library/LaunchAgents/x.plist` 归一后会变成可授权的 `~/Library`，先归一它就不再精确命中清单；文件形态（`~/.zshrc`）归一后仍是它自己，bash 错误行里顺带提取出的 `/bin/bash` 噪声两种顺序下都被系统根拒绝清单丢掉——两者对顺序不敏感。配套两条 LaunchAgents 目录形态用例（判定级与迟到兜底各一条；评审 Minor 1 并入）。
- 源码读取型锁「判定只住在一处」（`tests/agent/tools/sandbox-write-hint.test.ts`，实现者追加）：剔除原语 `splitProtectedPaths(` 与 `autostartProtectedPaths(` 只许在 `agent/tools/sandbox-write-hint.ts` 与 `sandbox/policy.ts` 里被调，新增合法调用点要同步改允许清单。已知盲区：按名字找，手写清单的调用点抓不住；字符串里的 `//` 会剥掉同行其后的调用。
- 受保护路径与「定位不到的普通路径」同时出现时仍弹卡，与现状一致（预检裁定）。

**B7 原则锁是白名单（Task 2 评审修复环第 1 轮）。**

- §10 的原则锁原写「渲染出的 profile 里不得出现 `iokit-open`、`ipc-posix`、`process-info`、`pseudo-tty`、`mach-lookup` 这些兼容性 allow」——那是拼写黑名单，拦不住 `(allow mach*)`、`(allow sysctl*)`、`(allow process-fork)` 这类不在清单里的拼写，且原用例只跑一种形态。改成白名单：每个以 `(allow ` 开头的行必须恰为 `(allow default)`、以 `(allow file-write* ` 开头、或恰为那条三目标 signal 放行，并在 `networkEnabled` × `writeScope` × `extraWriteDirs` 的八种组合上各检一遍；另有三处收紧——非空转守卫（过滤器至少要认出 `(allow default)`）、行先 `trim`、全文 `(allow ` 的出现次数等于行首 allow 行数（拦住缩进的 allow 与藏在别的规则同一行的 allow）（`tests/sandbox/macos.test.ts`，`3429d8c8`）。
- 已知边界（台账 minor (deferred)）：对 `(allow file-write* ` 是前缀放行，「confined 不得有全盘写放行」只在默认组合上断言、两段快照都是 net-off——一条只在 net-on 时追加的 `(allow file-write* (subpath "/"))` 能穿过该文件全部用例。

**B8 真实 sandbox-exec 行为锁（Task 3）：HOME 在测试内指到临时目录；补 confined 拒全盘写的探针。**

- §10 写「凭据目录不可读（测试的 HOME 已被重定向到临时目录，先在里面建 `.ssh`）」——前提不成立：electron 的测试护栏只隔离用户数据目录（`AP_USER_DATA_DIR`），不重定向 HOME（`tests/setup/`、`vitest.config.ts`、`scripts/test.mjs` 均不改）。`buildPolicy` 的 home 取自 `os.homedir()`，不处理的话渲染进 profile 的就是真实家目录的 `~/.ssh`、`~/.zshrc`、`~/Library/LaunchAgents`，行为锁一旦回归、测试命令碰到的就是用户的真实文件。改为测试内重定向：`beforeAll` 先记下原来的 `HOME` 再设成临时目录（建在 `/private/var/tmp`、取 realpath——seatbelt 的 `subpath` 按规范路径字面匹配，`os.tmpdir()` 又在 confined 可写面里），`afterAll` 还原并删除；`os.homedir()` 在 POSIX 上现读 `$HOME`、不缓存；HOME 没能重定向时逐条 skip，绝不在真实家目录上跑（`tests/sandbox/seatbelt-behavior.darwin.test.ts`，预检裁定）。代价：还原若遗漏会影响同一 worker 里后续的测试文件（forks 池按文件隔离，风险低）。Task 4b 的 `tests/files/workspace-fs.test.ts` 同此。
- 用例表补「confined：拒全盘写」的普通文件探针（评审 Important）：原表没有依赖 confined `(deny file-write* (subpath "/"))` 的用例——删掉该行仍 10/10 绿，confined 退化成「除自启动 / 凭据外随处可写」时行为锁看不出来。补上之后有依赖它的用例的写规则是三条——confined 的拒全盘写（这条探针）、confined 的自启动 deny（「授权父目录后自启动位置仍不可写」）、full-disk 的自启动 deny（「自启动位置写入被拒（full-disk）」）；confined 的 `~/.zshrc` 用例作为合取锁保留（同时被拒全盘写与自启动 deny 拦住）。不是「每条写规则」——confined 可写面 allow 的阳性半边与 ttys regex 没有用例（台账 Task 3 的 minor (deferred)：计划 Task 3 实施期修订里「每条规则都有依赖它的用例」按字面不成立）（`d6e6ff40`）。
- 计划 Step 3 变异自证的预期红用例订正：信号规则改成 `(deny signal (target others))` 时变红的是「杀沙箱外的进程被拒」，原稿写的「授权父目录」是笔误。
- `(deny appleevent-send)` 没有行为用例是设计定的（§5.6 / §10：单元套件里不发真实的 Apple 事件），它的证据是 profile 锁加主机验收第 6 锚点。

**B9 `process_kill` 描述的平台限定与回归锁；进程工具文件头的历史注释改准（Task 5，评审前两条裁定）。**

- §8.2 只说改后「给子进程发信号可用、`ps` 在 macOS 仍不可用」。进程工具的描述是静态字符串、Linux 的模型也会读到，而 Linux 的 bwrap 不换 pid / ipc、发信号不受限（§7）——`process_kill` 那句写成「bash 里也可以给自己启动的子进程发信号，但在 macOS 沙箱内给沙箱外的进程发信号会被拒」，带平台限定；bash 描述正是因此按平台分开的（附录 A 的 R1）。平台限定落地即绿（既有断言的子串仍成立），补一条回归锁：`process-tools.test.ts` 同一条用例里断言描述含「在 macOS 沙箱内给沙箱外的进程发信号会被拒」，变异「删掉限定语」→ 必须红（`452fa3a4`、`9f132617`）。
- `process-tools.ts` 文件头 2026-09-25 的背景注释（「连自己启动的 dev server 都杀不掉…全 EPERM」）说的是改前的世界，随本轮改准；`groupAlive` 的 EPERM 分支改后基本走不到，无害，不动。

**B10 后台命令结束后的读取：命中时整次读取结果换成固定提示（Task 4；台账 minor (deferred)，待整分支评审斟酌）。**

- §5.3 的行为要求是「结果末尾附一句固定提示」。前台与显式后台握手照此办（结果尾部追加 `PROTECTED_WRITE_HINT`）；后台命令结束后的读取（`gateEndedCommand`）命中时把整次读取结果换成 `PROTECTED_WRITE_HINT`——`readBackground` 在门控前已消费这段输出，与同函数 denied / timeout 路径同形，计划 Step 3 如此写。到点转后台的形态下退出码与其余输出对模型不可见。

**B11 随实现定稿的细节（§13 留给实现者的各项，与正文的小订正）。**

- 伪终端节点的确切清单（§5.2 / §13）：`(literal "/dev/ptmx")` 与 `(regex #"^/dev/ttys[0-9]+")`，与 `/dev/null` 同属 confined 的写放行；行为锁「confined：伪终端节点可打开」只验 `/dev/ptmx`。
- 固定提示文案（§5.3 / §13）：`PROTECTED_WRITE_HINT` = 「⚠ 这是自启动位置（LaunchAgents 或 shell 启动文件），沙箱始终不允许 Agent 写入，授权卡也放不开。需要改动请直接告诉用户要改什么；不要换路径、换工具或经别的程序绕过。」（`agent/tools/sandbox-write-hint.ts`）。
- 设置界面（§8.3 / §13）：文案逐句核过仍然成立，未改，也没有补自启动保护一句。
- 测试文件的组织（§13）：真实 sandbox-exec 行为锁是 `tests/sandbox/seatbelt-behavior.darwin.test.ts`（整组 `describe.skipIf`，非 macOS 或没有 `/usr/bin/sandbox-exec` 时跳过）；其余锁落在既有文件里。
- 敏感清单的条数（§5.1 骨架注释「共 7 条」）：只在 darwin 成立——`~/Library/Keychains` 只在 darwin 列入，Linux 是六条；以 `sensitiveCandidates` 为准。
- 自启动 deny 全部用 `subpath`（文件路径上 subpath 只匹配它自己，目录则连内容一起）；profile 逐行 join、末尾带一个换行。
- Linux 两处对齐（§7 / §13）的时机：本轮未做，仍待 Linux 实机或 CI 验证（B13）。

**B12 执行期发现的已知限制（只列事实；是否修、何时修不在本设计裁定）。**

1. full-disk 写域下，后台命令结束后的读取不附固定提示：读取门控的入口 `detectWriteBlocked` 对带 `/fdw` 的 tag 恒不命中（2026-11-30 起的既有口径——full-disk 下写已全盘放开，剩余拒绝没有可授予对象）；前台与显式后台走 `decideWriteBlock`、不看写域，提示照附。四处「弹不弹卡」一致，差的只是一句提示。（台账 Task 4 的 `note (deferred)` 与 `minor (deferred)`。）
2. 路径提取器认不出的写法仍弹授权卡：被拦路径是从错误文本里提取的（最多 3 条），`cd ~` 之后的相对路径、`sed -i` 的临时文件名这类写法提不出自启动位置，`protectedHit` 为假、照常弹卡；受保护路径与「定位不到的普通路径」同时出现时也仍弹卡。路径提取机制的既有边界。
3. 子进程与主进程的提取口径不同：子进程喂 `stderr` + `stdout`，主进程的迟到兜底喂整段工具结果——极端形态下子进程判 `protectedOnly`，迟到兜底却弹卡。既有差异。
4. 运行中的后台命令读取到自启动位置的失败签名时，段尾追加的仍是通用提示（`shell-background.ts` 的 `BG_RUNNING_WRITE_HINT`：「……请与用户协商授权目录」），与 §5.3 的固定提示相反。（台账 Task 4 `minor (deferred)`。）
5. 悬空符号链接能绕过 `WorkspaceFS` 的逃逸防线（main 既有，与本设计无关，但同样绕得过自启动保护）：`<HOME>/alias -> <HOME>/.zlogout`（目标尚不存在）时 `writeFile(<HOME>/alias)` 写得成、`.zlogout` 被创建，经真实 `write_file` 工具同样写得成。根因是 `canonical` 的最近存在祖先上溯用 `fs.existsSync`——它跟随链接、目标不存在即判「不存在」，悬空链接被当成普通的不存在路径名跳过，随后 `fs.writeFile` 跟着链接把目标建出来；对照探针：工作空间内的悬空链接指向工作空间外尚不存在的文件，同样写得成。非悬空的别名（链接目标存在）已被符号链接用例锁住。台账的建议是修 `canonical` 的上溯（`lstat` 识别悬空链接并解析其目标）、另行立项——未做。（台账 Task 4b `note (deferred，main 既有)`；计划 Task 4b 第 2 轮记录。）
6. rc 文件是指向清单外的符号链接时按真实目标判：dotfiles 用户（`~/.zshrc -> ~/dotfiles/zshrc`）的 `canonical` 是真实目标、不命中清单——文件写工具照常弹卡、放行后写得成；bash 在 full-disk 下同理（seatbelt 对符号链接按解析后的路径判——同一分支实测过符号链接形态的 allow 对 realpath 下的文件不生效）。不是本设计引入。（台账 Task 4b 的 ⚠️ 处置。）
7. win32：清单里没有 Windows 的自启动位置；`x + '/'` 的命中规则对反斜杠子路径不成立。（台账 Task 4b `note`。）
8. Linux 侧只有代码核对：`~/.docker` 遮蔽随共享清单消失这件事没有 Linux 实机运行证据（行为锁只在 darwin）。（台账 Task 4 / Task 5 的 ⚠️ 处置。）
9. 主进程迟到兜底不看写域（计划「延后项」，既有）：`inspectEventBatch` 用写死的 `seatbelt/x` 调 `detectWriteBlocked`，full-disk 下读遮蔽的 EPERM（如 `ls ~/.ssh`）理论上也会经这条兜底弹卡；实测 full-disk 下系统目录的 EPERM 仍返回 `dirs: []` 的授权信号。本设计只让自启动位置绕开它。

**B13 待负责人定与待办。**

- **自启动清单没有盖住的位置（待负责人定）**：清单里没有 `~/.config/autostart`（XDG 自启动）、`~/.config/systemd/user`（Linux 用户级单元）、`~/.config/fish/functions` 与 `~/.config/fish/completions`（fish 按需自动加载）、`~/.xprofile` / `~/.xinitrc`；修复环的两条修订（B3）只改判定方式，清单没盖住的位置照样写得起。清单是负责人批准的 §5.3 的表，补条目等于扩限制——不由实施方自行加。
- 设计与计划里已记的留后续项（不是缺口）：Linux 两处与 macOS 不对齐（§7）——设备节点用的是 `--dev /dev` 的最小集、full-disk 下没有自启动位置保护，须在 Linux 实机或 CI 上验证后才做；`open` 与 LaunchServices（§8.1 第 2 条）——沙箱内可达，是否拦截待验收结论（§11 第 6 锚点）后另行立项；钥匙串经 securityd 可查（`mach-lookup` 全放行，§12）——既有已知边界，另行立项。
- 全量门禁与隔离真机验收（计划 Task 7）尚未执行；验收清单在 §11，其中 GPU 与硬件编码（锚点 1）、`open` 与 Apple Events（锚点 6）是单元套件里没有证据的两项。
