# Windows 进程归属——agent 启动的进程可列出、可保留、可终止，关 app 与下次启动时回收——设计

- 日期：2026-12-11
- 状态：已批准（2026-12-11）；实施计划 `docs/plans/2026-12-11-windows-process-ownership.md`，写计划时的修订记在附录 A
- 取舍一句话：**「给 Windows 补一张进程图——登记的 shell 是根，按父 pid 链加创建时间认后代；三个进程工具、回合收割、退出清扫、启动清扫共用这一张图」**
- 建议分支：`fix/windows-process-ownership`
- 消费面矩阵：`.omo/feature-matrices/2026-12-11-windows-process-ownership.md`
- 与现行文档的关系：`docs/specs/2026-12-07-bash-background-tasks-design.md` §9 的「Windows 探不了进程组」自本设计起只在 runtime 子进程侧成立（`groupAlive` 仍是 win32 恒 false）；主进程侧不再成立，需就地加注。`docs/specs/2026-09-12-windows-platform-design.md` 的进程回收小节需加注。

## 1. 问题与证据

负责人在 Windows 11 上使用 Momo Studio 开发一套 Spring Cloud 微服务：会话里的 agent 启动一批 java 服务，关闭 app 后进程仍在，再启动会开出新实例，旧进程必须手工结束。

**实录（2026-12-11，关闭 app 之后、重新打开之前；命令行已脱敏）**

```
ProcessId 21872  ParentProcessId 18920  cmd.exe   "cmd.exe /c ""…\mvn.cmd" -f …\gateway\pom.xml spring-boot:run …" > …\gateway.log 2> …\gateway.err.log
ProcessId 10232  ParentProcessId 21872  java.exe  Maven 启动器（plexus-classworlds）
ProcessId 18652  ParentProcessId 10232  java.exe  com.example.gateway.GatewayApplication
```

`main.log` 末尾：10:17:53 两个 runtime 已 spawn → 10:19:44 团队作用域空闲回收 → 10:26:35 `stopAll 完成`、`runtime 退出 { code: null }` → 10:26:41 `RouterService 已销毁`。

读法：

- 进程列表里**没有任何 `Momo Studio.exe`**——主进程与 runtime 子进程都正常退出，退出序列没有坏。
- 留下的是服务自己。cmd 的父进程 18920 已不存在：启动服务的 shell 早就返回退出，服务被「甩」了出去。
- 18920 就是登记的 shell（负责人确认，2026-12-11）：服务是 bash 命令里直接 `Start-Process cmd …` / `cmd /c "…"` 起的，cmd 是根的直接子进程——在本设计的覆盖范围内。经脚本启动造成的断链（另起一个 PowerShell、bat 里的 `start`）不在本次范围，见 §7 的 L3。
- 同机另一条实录：`process_keep` 报「目标进程不属于本回合启动的进程（keep 仅限自己启动的服务）」，`process_kill` 回「已终止 0 个进程组」——agent 既保留不了，也停不掉。

## 2. 根因（读码，`main@c95916c7`）

| 编号 | 根因 | 位置 |
|---|---|---|
| R1 | **Windows 没有进程图。** 目标解析靠 `ps`（pid → 进程组）与 `lsof`（端口 → pid），两个命令只在 mac/Linux 存在；Windows 上执行失败被当成「空结果」。Windows 分支只覆盖了最后那一下 `taskkill`。 | `process-registry.ts:449`（`psMembers`）、`:537`、`:599` |
| R2 | **回收只认「登记的 shell 还活着」。** 回合末对登记的 shell pid 做 `taskkill /T`；shell 已退出就什么都杀不到，留下的后代成为无主孤儿。Windows 也没有启动清扫——`sweepTaggedOrphans` 与 `sweepRoundEscapes` 在 win32 直接返回。 | `process-registry.ts:76-102`、`:308`、`:369` |
| R3 | **杀之前不核对身份。** `taskkill /PID <pid> /T /F` 不验证该 pid 是否仍是当初登记的那个进程，pid 被复用会误杀无关进程树；按 pgid 杀时快照为空，一个没杀却照样 `killedGroups += 1`；`process_list` 看到「组里没有存活成员」会删登记条目——在 Windows 上等于每查一次清空一次。 | `process-registry.ts:83`、`:480-483`、`:496-499`、`:621-630` |
| R4 | **runtime 子进程不随主进程消亡。** 只在收到 `shutdown` 消息时退出，退出路径不发这条消息；没有监听 IPC `disconnect`。主进程被强杀或崩溃时，runtime 子进程会独活。 | `runtime-entry.ts:634-637` |

三个现象的因果：agent 起服务（脚本把服务甩出 shell）→ `process_keep` 因 R1 失败 → 回合结束时因 R2 杀不到 → 服务成为孤儿 → `process_kill` 因 R1 停不掉 → 关 app 后仍在，下次启动也没人清。

## 3. 目标、非目标、反目标

### 目标

- G1 Windows 上 `process_list` / `process_keep` / `process_kill` 可用：按端口、pid、pgid 三种方式都能找到目标，语义与 mac/Linux 一致。
- G2 agent 启动的进程（**包括启动它的 shell 已经退出的**）：未保留的在回合结束时回收；全部（含保留的）在 app 退出时回收；异常退出后残留在下次启动时回收。
- G3 **只杀 agent 启动的进程**——用户自己在终端、IDE 里起的进程（同名的 java 也一样）绝不误杀。判定不出归属时不杀。
- G4 退出过程有上限、结果可观测；日志不含命令行。
- G5 mac / Linux 行为不变。

### 非目标

- 不引入原生模块，不做 Job Object（见 §4 乙与 §7 的升级路径）。
- 不做 Windows OS 沙箱。
- 不改变 bash 工具在 Windows 上的执行模型（每条命令仍是一个独立的 PowerShell 进程，不做常驻 shell）。
- 不管 MCP stdio 子进程、文件 IO 代理 worker（各自有生命周期：前者靠 stdin 关闭自退，后者在 `will-quit` 关闭）。
- 不改 POSIX 的 `ps` / `lsof` 实现，不改 POSIX 的清扫口径。

### 反目标（做到了也算失败）

- 为了清干净按镜像名杀进程（`taskkill /IM java.exe`）。
- 清扫时同步阻塞主进程（PowerShell 冷启动在负责人机器上实测 5 秒多）。
- 快照拿不到时「当作空结果」继续杀，或静默回报成功。
- 模型看到的错误文案误导：拿不到进程信息却说「不属于本回合」。
- 日志里出现命令行（可能带凭据——本次实录的命令行里就有 Nacos 账号密码）。

## 4. 方案比较

| 方案 | 做法 | 换来什么 | 付出什么 |
|---|---|---|---|
| **甲：进程图 + 血缘归属**（选定） | 主进程用 PowerShell 拍全进程快照（pid、父 pid、启动时刻、监听端口）；以登记的 shell 为根，按父 pid 链加创建时间认后代；四个消费点共用 | 纯 Node、零新依赖；三工具、回合收割、退出清扫、启动清扫一次解决；与 mac/Linux「登记 → 收割 → 补扫 → 启动清扫」同一思路 | 每次快照 0.4–5 秒；崩溃后被回收要等下次启动；中间启动器先退出且未被观测到的进程追不到（§7 L3） |
| 乙：Windows Job Object | agent 起的进程全进一个 Job（`KILL_ON_JOB_CLOSE`），主进程一退系统自动杀光 | 归属由操作系统保证，零竞态，崩溃也立即回收 | Node / Electron 没有建 Job 的接口：要么加原生模块（三平台构建、打包门禁、rebuild 清单都跟着动），要么常驻一个 PowerShell 当 Job 持有者（任务管理器常驻一个 powershell，每条命令启动前多一次握手，依赖运行时 C# 编译，企业受限语言模式下不可用）。而且它只解决「退出时全杀」，按端口停单个服务仍然需要甲的进程图 |
| 丙：只做启动清扫 | 退出流程不动，只在下次启动时按台账清残留 | 改动最小，退出不变慢 | 关闭到下次启动之间服务还在占端口、占内存 |

**选甲**：正对已确认的病因；乙的进程图部分本来就是甲的子集，其余部分（原生模块或常驻 PowerShell）在负责人这台装了安全软件的机器上风险最高；甲的短板可接受，真不够再升级到乙（§7 末尾）。

## 5. 设计

### 5.1 总览

```
runtime 子进程                         主进程
bash 工具 spawn shell ──proc-group:register{pgid, spawnedAt}──▶ 根登记（内存 + 台账）
shell 退出 ────────────proc-group:exit{pgid, exitedAt}───────▶ 更新根
                                          │
三个进程工具 ◀── 归属判定 ◀── 观测表 ◀── 进程快照（PowerShell，异步单飞）
回合收割     ◀──┘              ▲
退出清扫     ◀──┘              │ 每次快照都刷新
启动清扫 ◀── 台账 ─────────────┘
```

平台分叉只有一处：`process-registry.ts` 的五个入口（登记、回合收割、三工具）与 boot 清扫按平台分派；POSIX 分支的代码体一行不动。按仓库惯例，平台经显式参数或纯函数进入，测试不 mock `process.platform`。

### 5.2 进程快照（新模块 `sandbox/win-process-view.ts`）

一次 PowerShell 调用取三样东西：

| 数据 | 来源 | 用途 |
|---|---|---|
| 进程表 | `Get-CimInstance Win32_Process`：`ProcessId`、`ParentProcessId`、`Name`、`CommandLine` | 父 pid 链、`process_list` 的命令行 |
| 启动时刻 | `Get-Process` 的 `StartTime`，在脚本里换算成 epoch 毫秒 | 身份核对。取不到（访问被拒）时为 null，该进程不参与判定 |
| 监听端口 | `Get-NetTCPConnection -State Listen`：`LocalPort`、`OwningProcess` | 按端口找进程；取不到时为 null（区别于「没有监听」） |

- 用哪个 PowerShell：沿用 `getSandboxState().windowsShell`（pwsh 优先、回退 powershell.exe）与 `buildWindowsCommandLine` 已有的 UTF-8 序言。
- `execFile` 异步、带超时；同一时刻的并发请求共用一次快照（单飞），快照带 `takenAt`。
- **失败抛错，不返回空**：超时、非零退出、JSON 解析失败都是失败。调用方必须区分「拿到了空结果」与「没拿到」。
- 启动时刻用 `Get-Process` 的 `StartTime`（Kind 恒为本地时间），不用 CIM 的 `CreationDate`——Windows PowerShell 5.1 与 PowerShell 7 对后者 Kind 的处理不一致，换算会差一个时区。

### 5.3 根登记与观测表（新模块 `sandbox/win-process-ownership.ts`）

**根登记项（Root）**——agent 启动的每一条命令的 shell 进程：

```ts
interface Root {
  pid: number;            // 即 proc-group:register 的 pgid 字段（Windows 上就是 shell 的 pid）
  spawnCalledAt: number | null; // runtime 子进程调用 spawn() 之前记的时刻；旧子进程没报则保持 null
  spawnedAt: number;      // runtime 子进程 spawn 返回之后记的 Date.now()
  exitedAt: number | null;// shell 退出时上报；未来得及上报则保持 null
  lastSeenAt: number | null;// 最近一次在快照里见到它；从没被拍到过则保持 null
  streamSessionId: string;
  kept: boolean;          // process_keep 的产物
}
```

线协议变更（两端同 commit + 契约测试）：

- `proc-group:register` 新增 `spawnCalledAt`（调用 `spawn()` 之前）与 `spawnedAt`（返回之后）（生产点 `shell-tools.ts:403`、`shell-background.ts:341`；消费点 `runtime-spawner.ts:418`）。
- 新增 `proc-group:exit` `{ type, streamSessionId, pgid, exitedAt }`：前台命令与显式后台命令在各自拿到子进程 `exit` 时上报。
- 两平台都上报；POSIX 只多两个字段、不消费。字段 `pgid` 不改名——它在 Windows 上的含义（登记号）没有变。

**观测项（Observed）**——凡在某次快照里被判定属于某个根的活进程，都记一条：

```ts
interface Observed {
  pid: number; ppid: number; startMs: number; name: string;
  rootKey: string;            // 属于哪个根
  lastSeenAt: number;         // 最近一次在快照里见到它
}
```

观测项的作用是**凭身份而不是凭位置找回进程**：只要某次快照见过一个属于某根的进程，之后哪怕它的父进程退出了、链断了，也能凭 pid 加 `startMs` 再认出它。反过来，从没被见到过的进程不会因为「父 pid 看着像」被认领（5.4 的 O6）。

**台账**：根登记项与观测项落到 `kv_store`（键 `proc_ledger`，JSON）。仅 win32 读写；写入点是登记、退出上报、每次快照刷新之后；回合收割成功后删除对应根；启动清扫结束后清空。损坏或缺失按空处理并 warn。零迁移。

### 5.4 归属判定（纯函数，跨平台单测）

记号：根 S、快照行 P（`pid`、`ppid`、`startMs`）。**没有宽限窗**：每一条规则都有明确的上界，判不出就不认。两个余量各管一个方向（附录 A 的 R-P5）：

- 容差 `T = 2s`：只用在两处退路上——旧子进程没报 `spawnCalledAt` 时直接子进程的下侧；快照开拍早于真正查到进程（O5 的上侧）。
- 时钟余量 `SLACK = 50ms`：只用在因果方向上不该发生、只可能有计量误差的一侧——进程创建不会晚于 `spawn()` 返回；子进程不会早于父进程；子进程不会晚于父进程的退出上报。**这些方向上放 2 秒会在 pid 被快速复用时罩住无关进程**（Windows 挑最小的可用 pid，前一条命令的 shell 退出后，紧接着启动的无关进程就可能拿到同一个 pid）。

**前提（附录 A 的 R-P7）**：一个根只参与「开拍不早于它登记」的快照的判定（`snapshot.takenAt ≥ S.spawnedAt`）。开拍早于登记时，同 pid 的那一行可能是上一位持有者，O1、自根出发的 O2 链、O3 / O5 的直接子进程窗口都不认。**O4（精确身份）不受此限**：身份记录只会在开拍不早于登记的快照里产生，本身已经过这道前提；从身份记录出发的 O2 扩张照常。

在途快照会被后来的触发点共用，所以还有两条配套规则：清扫时若范围内有根登记晚于这张快照的开拍，再拍一张；进程工具是模型发起的即时查询，一律看新拍的一张，不共用。

| 规则 | 条件 | 结论 |
|---|---|---|
| O1 活根 | P.pid = S.pid，S 在快照里，`S.spawnCalledAt − SLACK ≤ P.startMs ≤ S.spawnedAt + SLACK`（没报 `spawnCalledAt` 时下侧退回 `S.spawnedAt − T`） | 属于 |
| O2 活父链 | P.ppid = Q.pid，Q 在快照里且已判属于，`P.startMs ≥ Q.startMs − SLACK` | 属于 |
| O3 死根的直接子进程（退出已上报） | P.ppid = S.pid，S.exitedAt 不为空，`下侧 ≤ P.startMs ≤ S.exitedAt + SLACK` | 属于 |
| O4 精确身份 | 观测表里有一条 pid 与 startMs 都相同的记录 | 属于该记录的根 |
| O5 死根的直接子进程（退出未上报，但根曾被快照见到） | P.ppid = S.pid，S.exitedAt 为空，S.lastSeenAt 不为空，`下侧 ≤ P.startMs ≤ S.lastSeenAt + T` | 属于 |
| O6 其余 | 包括：退出未上报又从没被见到的根的子进程；父进程不在快照里（已退出的中间进程）且自己没有身份记录；P.startMs 缺失；任一时间条件不满足 | **不属于** |

「下侧」= `S.spawnCalledAt − SLACK`，没报时 = `S.spawnedAt − T`（附录 A 的 R-P9）：pid 只有在上一位持有者退出之后才会被复用，而那一定早于「调用 `spawn()`」——上一位 pid 持有者留下的孤儿一律出生在下侧之前。

**死根窗口的持有者闸（附录 A 的 R-P10）**：按 O3 / O5 认直接子进程之前，先看这个 pid 此刻在快照里的持有者 H（同一 pid 的那一行，启动时刻 `H.startMs`）。没赢下自己那一行的根才取窗口；「自己那一行」指按 O1 对得上的那一行——它赢下了，直接子进程全部由 O2 从那一行扩张，不取窗口；它有争议（两个以上的根都对得上），这一拍也不取窗口：谁是在世的那一位分不清，带退出上报的一方照取窗口会把另一方或用户的子进程单方面认走。取窗口时，子进程的创建时刻 `c`：

- `c > H.startMs + SLACK`：不是这个根的——它出生时 pid 已经归现在的持有者；
- `c < H.startMs − SLACK`：现在的持有者不可能是它的父进程，照窗口认；
- 两者之间且落在窗口里：分不清是现持有者的还是上一位持有者的，争议，不属于任何根。

快照里没有这个 pid 的行（持有者已退出，或读不到启动时刻）时没有闸，照窗口认（残余见 §7 L4）。

实现是先按 O4 认领有身份记录的进程，再从每个根与这些进程出发在快照上自顶向下扩张（O1 / O2 / O3 / O5），迭代到不动点；每次判定同时产出每个进程属于哪个根（`rootKey`），供回合收割按根取舍。

安全性来自每一条上界：

- 进程活着的时候 pid 不可能被别人占用，O1 / O2 的核对只留因果方向上的时钟余量：一个进程的启动时刻不可能明显晚于「启动它的那次 `spawn()` 返回」的时刻，一个子进程不可能明显早于它的父进程。
- 退出的根有上报的退出时刻（O3）或最后一次见到的时刻（O5），子进程的创建时刻不能晚于它。O3 的上侧只放时钟余量——退出上报的时刻本身晚于真实退出；O5 的上侧放容差——快照开拍早于真正查到进程。根退出之后 pid 被无关进程复用，那个进程的子进程创建时刻落在上界之外，被排除；复用者还在快照里时，它启动之后出生的子进程直接不算死根的（R-P10 的持有者闸）。残余风险只剩 O5 上侧的 2 秒（根在被拍到之后立刻退出、pid 立刻被复用、复用者立刻生子进程、复用者自己也已退出或读不到启动时刻），记入 §7 L4。
- 中间进程一旦退出，链就断了；断链下面的进程只有自己被快照见过（O4）才算数，否则不认（宁可漏杀）——这是 §7 L3。
- 没有任何规则拿「现在谁占着这个 pid」去放宽上界。机器重启之后，所有上界都在过去、身份记录也对不上，旧台账里的根自然什么都认不到。

退出上报可能丢：回合结束时主进程直接 kill runtime 子进程（`warm-pool.ts:283`），还在跑的 shell 之后再退出就没人上报了。这类根走 O5（曾被见到）或 O6（从没被见到），不会变成无上界。

### 5.5 快照刷新

任何触发点拿到快照后都走同一个刷新步骤（引擎的单一入口）：

1. 更新已知根与观测项的存活：还在快照里且 `startMs` 相同 → 刷新 `lastSeenAt`；不在 → 根保留登记（等退出上报或被清算），观测项删除（它已经不在了）。
2. 对全部已知的根（在册 ∪ 保留 ∪ 台账）跑归属判定，新认出来的活进程写入观测表。
3. 把刷新结果落台账。

之后各触发点在「本次快照的归属结果」上取自己需要的子集。

### 5.6 四个消费点

**三个进程工具**（`listRoundProcesses` / `keepRoundProcess` / `killRoundProcess`）

- 授权口径不变：本回合登记的组 ∪ 同 workspace 的保留组。
- 按端口：监听 pid → 沿归属结果找到它属于哪个根 → 根须在本回合登记或保留。
- 按 pid：该 pid 须是归属结果里某个根的成员。
- 按 pgid：仍免快照判断授权（与 POSIX 一致）；keep 直接成功，kill 另走快照核对身份与取闭包。
- Windows 上 `pgid` 就是登记的 shell pid。工具的入参与应答形状不变；`members` 是归属结果里仍存活的进程（pid + 命令行）。
- 快照失败：**不击杀、不清登记表**，返回「无法获取进程信息（原因）」。
- 击杀（附录 A 的 R-P8、D18）：目标带着身份（pid + 启动时刻）交给**一次** PowerShell 调用。脚本先取全系统的启动时刻与父子表，逐个目标核对——读不到记「已不在」，启动时刻对不上记「pid 已被复用」**不动它**，对得上才 `taskkill /PID <pid> /F`；然后沿父子表向下走，每一跳都要求子进程的启动时刻不早于父进程（减时钟余量），对得上才继续杀。**不用 `/T`**——它按「现在的父 pid」盲走，会走到上一位 pid 持有者留下的孤儿。之后再等退出（上限 3 秒），失败的带原因。脚本超时 15 秒。
- 三个函数的签名不变，POSIX 实现体一行不动；Windows 走并行的三个异步函数，由 `agent-runner.ts` 的 `routeProcessOpToChild` 按平台分派（附录 A 的 R-P2）。

**回合收割**（`reapProcessGroups`，四个调用点不变）

- Windows 上变为「同步发起、后台完成」：取本回合未保留的根，防抖 500ms 后单飞执行刷新 → 击杀 → 确认 → 删根。函数签名不变。
- 本回合没有登记任何根时不拍快照。
- 快照失败：不杀，根留在台账，退出 / 启动时重试。

**退出清扫**（仅 win32，挂在退出序列里，见 5.7）

- 对全部已知的根刷新 → 击杀 → 等退出 → 预算充足（剩余 ≥ 6 秒）时再拍一次复核并补杀 → 仍存活的写回台账。

**启动清扫**（`index.ts:174` 的 boot 调用点不变）

- win32 不再直接返回，改为异步发起（不阻塞启动）：读台账 → 刷新 → 击杀 → 清空台账。结果写一条 info。

### 5.7 退出序列（全平台共用编排）

现状：`before-quit` 是同步的，发完 kill 主进程就退（`index.ts:348-357`）。改为：

```ts
// app.on('before-quit', handler)
let quitState: 'idle' | 'running' | 'done' = 'idle';
handler(event) {
  if (quitState === 'running') { event.preventDefault(); return; } // 序列进行中：吞掉重复的退出请求
  if (quitState === 'done') return;                               // 序列已完成：放行，走完整退出流程
  event.preventDefault();
  quitState = 'running';
  void runQuitSequence(...).finally(() => { quitState = 'done'; app.quit(); });
}
```

序列步骤（总预算 15 秒；每步带自己的超时，剩余预算耗尽即止）：

1. 现有的同步调用原样保留：`destroyAllTaskDrivenRuntimes()`（先让 agent 停下来，不再起命令）、`destroyRouterService()`、`stopTaskRuntime()`、`stopHub()`、`stopOAuthLifecycle()`；`stopAllPluginServices()` 从 fire-and-forget 改为在预算内等待。
2. win32：退出清扫（5.6）。
3. 完成 → `app.quit()` 再走一遍：`before-quit` 放行、`will-quit` 照常触发（文件 IO worker 关闭不变）。
4. 预算耗尽 → 显式关闭文件 IO worker 后 `app.exit(0)`。

- `runQuitSequence` 是纯编排函数（步骤与计时器注入），单测覆盖：正常完成、某步超时、总预算耗尽、序列进行中再次退出请求被吞。
- 非 win32 上第 2 步是空操作，序列通常在一两步内结束。
- macOS 的「关窗口」不触发退出，不受影响；Cmd+Q 走同一条序列。
- `second-instance` 在序列进行中到达时忽略（新实例照常退出，用户最多等一个预算再启动）。

### 5.8 跨平台安全网（runtime 子进程侧）

- **IPC `disconnect`**（主进程没了）：收掉自己登记的全部后台命令（复用 `killProcessGroup`；Windows 上每个 pid 一次 `taskkill /T /F`），预算 3 秒，然后 `process.exit(0)`。保留的服务也收——「应用重启即全部回收」。
- 握手超时的子进程**已经**会被杀（`runtime-spawner.ts:105-119`，ready gate 超时即 `child.kill()`），不在本次改动内——见附录 A 的 R-P4。

### 5.9 可观测性与安全

- 每次清扫一条日志 `win-process-sweep`：`reason`（round-end / quit / boot / kill）、根数、归属数、击杀数、未归属数、耗时、错误。**只含 pid 与镜像名**。
- 启动清扫结果一条 info；快照连续失败只 warn 一次（防刷屏）。

## 6. 设计裁定

| 编号 | 裁定 | 理由 |
|---|---|---|
| D1 | 新实现只接在 Windows；POSIX 的 `ps` / `lsof` 路径不动 | 病因与验证都在 Windows；POSIX 已有进程组与启动清扫，改它只增加回归面 |
| D2 | 快照 = 一次 PowerShell 调用，异步、带超时、单飞；失败抛错 | PowerShell 冷启动在负责人机器上实测 5 秒多，同步会卡界面；「失败当空」正是 R1 / R3 的成因 |
| D3 | 启动时刻取 `Get-Process.StartTime` | 5.1 与 7 对 CIM `CreationDate` 的 Kind 处理不一致 |
| D4 | 根 = shell；`proc-group:register` 加 `spawnedAt`，新增 `proc-group:exit` | 身份核对需要根的生命周期，只有 runtime 子进程知道 |
| D5 | 归属 = 父 pid 链 + 创建时间，判定不出就不杀 | G3 |
| D6 | 杀之前必过归属判定；`killedGroups` 按实际击杀计 | R3 |
| D7 | 快照不可用：不杀、不清表、明确报错 | R3 的「假成功」与「越查越少」 |
| D8 | 台账存 `kv_store`，零迁移 | 条目在每次收割后删除、启动清扫后清空，体量有界 |
| D9 | 退出序列完成后再次 `app.quit()`，`app.exit` 只作预算回退 | 保留 `will-quit` 的既有消费者（文件 IO worker），不靠维护一份清理清单 |
| D10 | 退出清扫排在杀 runtime 子进程之后 | 先让 agent 停下来再清，避免清扫期间又起命令 |
| D11 | runtime 子进程 disconnect 即收尾退出 | R4；POSIX 上主进程崩溃后同样不再留 runtime 孤儿 |
| D12 | 三工具入参与应答形状不变 | 模型侧零学习成本；`pgid` 在 Windows 上仍是登记号 |
| D13 | `groupAlive` 在 win32 仍恒 false | runtime 子进程里没有快照；主进程侧工具不再依赖它。连带语义：Windows 上 shell 一秒内退出的显式后台命令按前台结果返回（现状），但进程已登记在回合名下，三工具看得到 |
| D14 | 容差 T = 2 秒；不设宽限窗 | 退出时刻未知的根、没被见到的中间进程都不放宽——放宽就是拿无关进程冒险（G3）。代价是漏杀，可接受；T 是常量，可按真机表现调整 |
| D15 | 日志不记命令行 | 本次实录的命令行里有凭据 |
| D16 | 升级前已残留的进程不清扫 | 没有台账可认；按 G3 不猜。需手工清一次（§7 L9） |
| D17 | L3 不做缓解 | 负责人裁定：经脚本启动造成的断链不在本次范围 |
| D18 | 杀进程之前在同一次 PowerShell 调用里核对 pid 的启动时刻；树杀逐跳核对因果，不用 `taskkill /T` | 快照到击杀之间 pid 可能已被复用（Windows 挑最小的可用 pid）；`/T` 按现在的父 pid 盲走，会走到上一位 pid 持有者留下的孤儿。两者都会误杀无关进程（G3） |

## 7. 已知限制

- **L3 中间启动器先退出，它拉起的进程又没被快照见到**：`cmd /c start /b java…`、会自行退出的 bat / javaw / wscript 一类启动器留下的进程，父 pid 指向一个不在快照里的进程，按 O6 不属于任何根——既不会被回收，也保留不了、停不掉（与今天一样）。快照时刻链还完整的情况都能覆盖；之后中间进程才退出的，链下的进程靠当时的身份记录（O4）仍能找回。启动脚本把服务交给一个不退出的 cmd、或由 `Start-Process` 直接拉起，即可避开。负责人裁定（2026-12-11）：这一类不处理，也不加缓解（不改工具说明、不在登记后抢拍快照）。
- **L4 pid 复用的窄窗**：O5 上侧留了 2 秒容差——根在被快照拍到的瞬间退出、pid 立刻被复用、复用者又在 2 秒内生出子进程，这个子进程会被误认。复用者还活在快照里、启动时刻读得到时不会——它启动之后出生的子进程不算死根的（附录 A 的 R-P10）；会误认的是复用者自己也已退出、留下父 pid 指向这个 pid 的孤儿，或者它的启动时刻读不到。其余方向只有 50 毫秒的时钟余量。概率极低，记在案。
- **L5 崩溃后的回收要等下次启动，且可能回收不全**：主进程被任务管理器强杀时，runtime 子进程会自己收尾（D11）；剩下的按台账在下次启动回收——有身份记录的、根的退出时刻有上报的能找回，其余是 L3。
- **L6 退出会变慢**：Windows 上退出多一次到两次快照，负责人机器上预计 5–12 秒（窗口已关，只是进程晚一点消失）；预算 15 秒，超了就先退、留给启动清扫。
- **L7 快照依赖 PowerShell**：受限语言模式下 `Get-NetTCPConnection` 可能不可用——按端口的目标返回明确错误，按 pid / pgid 仍可用；PowerShell 完全不可用时 Windows 上的回收退回今天的状态（只记日志）。
- **L8 脱离父子链的启动方式不在范围**：计划任务、Windows 服务、提权（RunAs）、WMI 创建的进程。
- **L9 升级前已残留的进程不清扫**：没有台账可认，需手工清一次。
- **L10 POSIX 上保留服务的时机不变**：仍是下次启动清扫时回收，不在退出时。
- **L11 快照非原子 + PowerShell 冷启动耗时超过容差 `T` 时的漏认窗口**：快照的 `takenAt` 取自开拍时刻，而 PowerShell 冷启动与采集本身耗时在慢机器上可超过容差 `T = 2s`。在退出未上报（O5）路径下，根的 `lastSeenAt` 记的是开拍时刻，若根在开拍后、临终前的这数秒内生出直接子进程，该子进程的 `startMs` 会晚于 `lastSeenAt + T` 而被漏认——结果是漏杀不误杀（满足 G3）；退出已上报的常规路径（O3）不受此限。

**升级路径**：若 L3 在实际使用中成为常态，再立项乙的完整形态（每条命令一个 Job 子对象，由包装进程在启动时建立）——它需要原生成品或常驻 PowerShell，届时单独立项评估。

## 8. 测试与验收

### 8.1 单元测试（macOS / Windows CI 都跑；纯函数 + 注入的假快照）

- 快照解析：正常 JSON、缺 `startMs`、`listeners` 为 null、单进程数组、垃圾输出。
- 归属判定：活根；死根的直接子进程（实录形态：cmd → java → java）；精确身份（父进程已退出、链已断的进程）；退出未上报但曾被见到的根；退出未上报又从没被见到的根（不认）；已退出的中间进程（不认，除非它下面的进程有身份记录）；`startMs` 缺失（不认）；两个根的闭包不串。
- 快照刷新：`lastSeenAt` 的刷新；不在快照里的观测项被清掉、根保留。
- 台账读写：损坏按空、清空时机。
- 击杀目标选取：只选「父进程不在存活闭包里」的进程。
- 退出序列编排：完成、单步超时、总预算耗尽、重复退出请求。

### 8.2 回归锁（先红后绿）

1. `listRoundProcesses` 在快照失败时不删登记条目、不删保留条目。
2. `killRoundProcess` 在快照为空时不回报击杀成功。
3. `reapProcessGroups` 在 win32 不做无快照的 `taskkill`。
4. runtime 子进程在 IPC `disconnect` 后退出。
5. `proc-group:register` / `proc-group:exit` 两端的形状（源码读取型契约锁）。

### 8.3 Windows 平台集成测试（`describe.skipIf(process.platform !== 'win32')`）

真 PowerShell（powershell.exe 5.1；有 pwsh 时也跑）：快照含自身进程且 `startMs` 合理；测试内起一个 TCP 监听后端口表能查到；起一棵 `Start-Process cmd /c …` 的进程树，归属与击杀如预期；再起一棵 `cmd /c start /b …` 的进程树，断链下的进程不被认领（L3 的回归锁）。注意 checks 工作流的 Windows 单测步目前不阻塞合并，负责人需人工看结果。

### 8.4 真机验收（负责人在 Windows 上执行）

| 编号 | 场景 | 通过标准 |
|---|---|---|
| S1 | 会话里用 bash 命令直接起多个 Spring Cloud 服务（实录形态：`Start-Process cmd …` 或 `cmd /c "…"`），回合结束 | 未保留的服务全部消失，端口释放 |
| S2 | `run_in_background` 起服务 → `process_keep(port)` → 后续回合 → `process_kill(port)` | 保留成功并跨回合存活；按端口停掉后端口释放 |
| S3 | 起服务后连续调用 `process_list` | 每次都列得出存活成员 |
| S4 | 有保留服务时关 app | 任务管理器无残留；日志有 `win-process-sweep`；退出在预算内 |
| S5 | 任务管理器强杀主进程后重新启动 | 启动清扫回收残留，日志有记录 |
| S6 | 用户自己在终端起一个同名 java 服务，走完 S1–S4 | 用户的服务始终不受影响 |
| S7 | 升级前已残留的 gateway 进程，走完 S4 / S5 | 不被清扫（L9），由负责人手工清一次 |

## 9. 消费面清单

逐点裁定见消费面矩阵（W1 枚举 26 行，反查差集为空）。要点：

- 改：两处 `proc-group:register` 生产点与其消费点、`process-registry` 的五个入口与 boot 清扫、`before-quit` 链、runtime 子进程的 `disconnect`。
- 不改：四处 `reapProcessGroups` 调用点、`sweepRoundEscapes`、runtime 子进程侧的 `killProcessGroup`、`groupAlive`、`markBgKeptByPgid`、`buildKillTreeArgs`、三工具的入参与应答形状、迁移 074–090 冻结的预设工具名单、renderer 全部。

## 10. 文档面

- `AGENTS.md`：架构关键点新增一条；常见陷阱表新增一行（Windows 上 `ps` / `lsof` 不存在，平台专属命令只能经分派进入）。
- `docs/specs/2026-12-07-bash-background-tasks-design.md` §9、`docs/specs/2026-09-12-windows-platform-design.md`：就地加注。
- `CHANGELOG.md`「未发布」小节。
- 历史计划与已交付设计的正文不改。

## 11. 留给实现者

- 模块与文件的具体划分（5.2 / 5.3 / 5.7 给的是建议名）与导出面。
- PowerShell 脚本的原文与 JSON 形状。
- 各超时常量的取名与落点；`T`、`W`、退出预算之外的新常量。
- 台账 JSON 的字段顺序与序列化细节。
- `browser` 的 `disposeAll` 在第二次 `before-quit` 时是否幂等——不幂等则改为在序列里显式调用一次并解绑。
- fork 级测试的 teardown 顺序是否受 `disconnect` 退出影响。
- 是否为 `wmic` 可用的系统加一条更快的快照路径（可选，不在必须范围）。

## 附录 A：实施期修订（写计划时，2026-12-11）

| 编号 | 修订 | 起因 |
|---|---|---|
| R-P1 | 子进程侧进程工具桥的超时 `BRIDGE_TIMEOUT_MS` 从 15 秒提到 30 秒，并加一把关系锁（桥超时 ≥ 快照超时 + 击杀等待 + 退出等待之和） | 快照超时 12 秒 + 击杀 5 秒 + 等退出 3 秒已超过原来的 15 秒，Windows 上慢机器会让模型先看到「IPC 无响应」 |
| R-P2 | `listRoundProcesses` / `keepRoundProcess` / `killRoundProcess` 的签名不变；Windows 走并行的三个异步函数，由 `routeProcessOpToChild` 分派 | 原稿写「三个函数改为返回 Promise」，要让现有 17 个 POSIX 用例全部改写。签名不变则 POSIX 测试一行不动，回归面更小 |
| R-P3 | 根登记项去掉 `workspaceId` | 归属判定用不到它；保留服务的 workspace 校验仍由调用点入参承担，不必为此扩线协议 |
| R-P4 | 「握手超时杀子进程」一项撤销（原 §2 R4 的一句、§5.8 的一条、§8.2 的回归锁 4） | 写计划时读码核实：ready gate 超时已经 `child.kill()`（`runtime-spawner.ts:105-119`）。原稿只看了 `await readyGate.promise` 一处就下结论，是作者的错 |
| R-P5 | 归属规则 O1 / O2 / O3 的容差由双边改为单向（§5.4）：因果方向只留 50 毫秒时钟余量 `SLACK`，2 秒容差 `T` 只留给「计量时刻晚于真实时刻」的一侧；L4 相应收窄 | 任务 2 的实现者指出：O1 双边容差下，根启动后 2 秒内 pid 被无关进程复用，那个进程与它的后代会被判给该根并在收割时被杀——违反 G3。Windows 挑最小的可用 pid，前一条命令的 shell 退出后紧接着启动的进程就可能拿到同一个 pid，这不是罕见情形 |
| R-P6 | 两个根同时命中同一行时都不认（保守解），之后也不能经链认领 | 先到先得会在 pid 复用时把一个根的进程树判给另一个根；都不认的代价只是那一拍上漏认（未保留的旧根被清算后自愈）——漏杀不误杀 |
| R-P7 | 根只参与「开拍不早于它登记」的快照的判定（§5.4 前提） | 任务 2 的实现者指出：O1 的下侧仍是 T，快照开拍早于登记时，同 pid 的那一行可能是上一位持有者，它在登记前 2 秒内启动就会被当成根。在途快照被后来的触发点共用时，这种错位是会发生的 |
| R-P9 | 直接子进程窗口的下侧由 `spawnedAt − T` 改为 `spawnCalledAt − SLACK`；`proc-group:register` 多报一个「调用 `spawn()` 之前」的时刻；O1 改为 `[spawnCalledAt − SLACK, spawnedAt + SLACK]`（§5.3、§5.4） | 任务 2 评审的误杀推演指出：原下侧在「上一位无关持有者于根登记前 2 秒内生出孤儿并退出 → 根复用同 pid 后也退出」时会罩住那个无关孤儿。pid 复用只会发生在上一位持有者退出之后、一定早于调用 `spawn()`，用调用时刻做下侧既精确又不依赖「`spawn()` 多久返回」的估计——负责人机器上冷启动一个进程要 5 秒多，2 秒的估计对真子进程反而可能不够 |
| R-P8 | 击杀改为「核对身份 + 逐跳核对因果的树杀」，在一次 PowerShell 调用里完成（§5.6、D18）；`win-taskkill.ts` 的接口随之改为收 `KillTarget { pid, startMs }` | 由 R-P7 顺着推出来：归属结果来自某一刻的快照，到动手时目标可能已经退出、pid 已被别的进程占用——直接 `taskkill /PID /T /F` 会杀掉新占用者。原稿「`/T` 覆盖快照之后才出生的子树」是以盲走换覆盖面，不该要 |
| R-P10 | 死根窗口加「持有者闸」，自己那一行有争议的根不取窗口（§5.4）：没赢下自己那一行的根按 O3 / O5 认直接子进程时，先看这个 pid 此刻在快照里的持有者 H——子进程出生晚于 `H.startMs + SLACK` 的不是这个根的；早于 `H.startMs − SLACK` 的照窗口认；两者之间且落在窗口里的是争议，谁也不认。「自己那一行」指按 O1 对得上的那一行，它有争议时这一拍不取窗口 | 任务 2 修复环的复审推演出两条误杀路径：①窗口只按时间认——上一位持有者退出后 pid 被无关进程复用，复用者的子进程只要落在窗口里就被判给死根（O5 的上侧有 2 秒）；闸的两侧还必须各留时钟余量，同毫秒出生的分不清是谁的，否则不是复用者的子进程被死根认走、就是已保留死根的子进程被新根认走。②双 O1 争议时两个根都可能是在世的那一位，带退出上报的一方若照取窗口，会把另一方（可能是已保留的）的子进程、或用户留下的孤儿单方面认走。不认的代价是那些进程这一轮不被回收；认错的代价是用户自己的进程或已保留的服务被杀 |
| R-P11 | `KillOutcome` 新增可选 `status?: 'gone' | 'reused' | 'kill'`；当顶端目标覆盖了其他活后代、且脚本回报 `gone` / `reused`（未动手杀子树）时，引擎保留该根与观测项，不提前出清（§5.6） | 任务 3 评审指出：快照到击杀的窗口里 shell 自行退出正是核心场景，此时顶端目标回报 `gone` 而未碰子进程；若引擎直接清根与观测项，退出二次复核（`winSweepTwice`）与下次启动清扫都将看不到凭 O4 记下的后代，导致服务逃逸 |
| R-P12 | 整分支合入前评审修复波 6 项加固 + 分诊小修收口：① `process-registry.ts` Windows 路径新增按 `RootKey` 索引的 `winRootsByStream` / `winKeptRoots`，引擎新增 `setKeptByKey` / `forgetRootByKey` / `markExitedInStream` / `hasRootKey`（保留 POSIX `keptGroups` 与单 PID 兼容回退），消除 PID 复用跨工作空间错根、误杀、保留覆盖与迟到退出串流；② `win-taskkill.ts` 在 `taskkill.exe` 非零退出后经 `Get-Process` 复查目标是否已退出或已换身份，已死/已复用视同成功；③ `win-process-view.ts` 与 `win-taskkill.ts` 对 `$p.StartTime` 增加 `$null -ne $st` 空值守卫，快照解析器收紧 `start` 为非负安全整数；④ 引擎新增 `killRootsWithSnapshot` 供 `killRoundProcessWin` 传入当次快照与归属，消除并发刷新覆盖 `this.last` 的快照错位；⑤ `runSweep` 仅在 `reason === 'quit'` 置 `isGlobal`，`boot` 清扫不再抑制启动后新回合的 `reapRound`；⑥ runtime `disconnect` 经 `filterLiveBgForDisconnect` 过滤（全平台排除 `ended`、win32 额外排除 `shell-exited`）并向 `killProcessGroupSync` 逐次透传剩余预算（非有限超时钳制为 1）；同步收口 O4 矛盾观测项按 R-P6 置 `BLOCKED`、仍存活超时从 `killed` 扣减目标自身、`isValidPgid` 收紧至安全整数、`exitNow` 经 `try/catch/finally` 保证 `app.exit(0)` 执行 | 整分支合入前跨模块评审（`final-review-findings.md` I1–I6 与 Triage #4–#7）查出的 PID 复用隔离漏洞、顶向下 BFS 杀树误判已退出子进程失败、`[DateTimeOffset]$null` 产生负时间戳、并发快照错位、冷启动 `boot` 丢弃新回合收割与 `disconnect` 盲杀风险，一并在最终修复波收口 |
| R-P13 | `keepRoundProcessWin` 的授权集合由「本回合登记的根」扩为「本回合登记的根 ∪ 本 workspace 的保留根」（§5.6）：已保留的根再次 keep（同组另一个端口、后续回合、同 workspace 其它流）幂等成功，端口按本次请求更新；保留上限只在「新保留」时校验 | 2026-12-12 Windows 真机验收（真模型轮）实录：一条 bash 起的三个服务同属一个根，`process_keep(port:7301)` 成功后 `process_keep(port:7302)` / `(port:7303)` 报「目标进程不属于本回合启动的进程」——实现只校验回合表、漏了保留表，与 §5.6 的授权口径不符，模型据此误判这两个端口不是自己启动的。回归锁：`tests/sandbox/win-process-registry.test.ts` 的「同组另一个端口再 keep 幂等成功并更新端口」「已保留的根可在后续回合 / 其它流按 pgid 幂等保留」 |
