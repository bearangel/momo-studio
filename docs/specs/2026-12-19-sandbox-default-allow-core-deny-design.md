# 沙箱「默认放行、只拒核心」设计

- 日期：2026-12-19
- 状态：已确认（负责人 2026-12-20 批准，含附录 A 的 R1–R4）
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

## 13. 留给实现者的

- confined 下伪终端节点的确切清单。
- 自启动位置的固定提示文案。
- 设置界面是否补一句自启动保护。
- 测试文件的组织方式。
- Linux 两处后续对齐的时机，前提是有 Linux 实机或 CI 验证。

## 附录 A：独立评审后的修订（2026-12-19）

Builder Check 提出三个问题与一处更正。

**R1 bash 描述不随写域变，文案同时陈述两种写域（设计者裁定）。** 工具描述在 runtime 子进程启动时经 `getAllToolDefs`（`runtime-entry.ts:938`）定稿一次。子进程读不到设置，写域只在每次 bash 调用时经授权桥异步到达。要让描述跟着写域走，要么子进程缓存、每轮重建，有滞后；要么主进程经 RuntimeConfig 或 task-config 下发，那是跨 IPC 契约。两者都与本设计的体量不相称。所以不加参数，文案同时陈述两种写域，并指向结果里 `sandbox:` 一行的 `/fdw` 标记。

**R2 自启动清单是固定超集，不按 `$SHELL` 分支（设计者裁定）。** PATH 探测执行 `$SHELL -l -c`。登录 shell 是 fish 等的用户，在只列 zsh 与 bash 的清单下不受保护。超集覆盖 zsh、bash 与 POSIX sh、ksh、tcsh 与 csh、fish、xonsh、nushell。清单之外的 shell 记入 §12。

**R3 `write-blocked-emit.ts` 的迟到兜底要同步剔除自启动位置（评审更正）。** 原稿 §9 把该文件列为不改，是错的。`inspectEventBatch` 用写死的 `seatbelt/x` 调 `detectWriteBlocked`，不看写域，会对自启动位置的失败照弹授权卡。§5.3、§9、§10 已改。

**R4 Apple Events：拒绝（负责人裁定，2026-12-20）。** SBPL 规则名 `appleevent-send` 存在，2026-12-19 用 sandbox-exec 做过语法检查，没有发任何 Apple 事件。profile 加一条 `(deny appleevent-send)`（§5.6），profile 锁断言它在位；行为验证不进单元套件，放主机验收。拒绝等于维持现状，不构成新增限制；代价是 agent 控制不了 Mac 上的其它应用。
