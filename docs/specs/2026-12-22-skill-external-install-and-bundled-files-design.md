# 技能包安装通道与自带文件可达性设计（甲方案）

> 状态：设计定稿——实现者评审已过（附录 B）；负责人 2026-12-22 认可（范围甲、评审三问的处置、确认卡在下载扫描之后弹）
> 日期：2026-12-22
> 范围裁定：负责人 2026-12-22 选定「甲」——补齐「装得进、找得到、跑得动」；依赖安装（`pip install` 一类）的平台接管（乙）不在本轮。
> 追加需求（同日）：① 客户也会自己下载技能压缩包、把路径告诉 agent 让它装——现在装不上；② 核查资源面板的技能安装入口对这种大技能是否可用。

## 1. 背景与意图

客户让 agent 安装 `https://github.com/hugohe3/ppt-master`（技能包 20.6MB、约 1.3 万个文件：354 个 Python 脚本、1.2 万个图标 SVG、音频与图片模板），失败两次，都靠负责人人工引导才走通：

1. agent 调 `create_skill` 出错 → 引导它「先自己把文件拷进 `~/.momo-studio/skills/`，再注册」才成功；
2. 让 agent 用这个技能写 PPT，agent 找不到技能里的脚本 → 告诉它 `.momo-studio` 目录在哪，它分析一轮后才用起来。

要达到的结果：**任何符合 Agent Skills 开放规范的技能（带 `scripts/` / `references/` / `assets/`），不论多大、是否含二进制，客户都能装得上；装上之后 agent 自己找得到、跑得动里面的文件**——URL、本地 zip、界面按钮三条路都通，不需要人教 agent 平台的内部目录。

## 2. 缺陷与证据

全部为读码 + 驱动生产产物复现的结论（复现方法见附录 A）。复现环境：macOS、`electron/dist` 中技能模块的产物构建于 2026-12-20 21:30（晚于当时的最新提交）、Electron 44.9.1 node 模式、隔离的 `AP_USER_DATA_DIR`。复现之后主分支前进到 `757fa79a`（沙箱「默认放行、只拒核心」分支合入）；`skill/`、`resource-ops*`、`builtin-tools.ts`、`context-expander.ts`、`turn-context.ts` 自那次构建以来没有提交，结论不受影响，沙箱相关的证据已按现行代码改准。

| # | 缺陷 | 证据 | 对应现象 |
|---|---|---|---|
| 1 | **agent 没有「安装现成技能包」的通道。** 唯一入口 `create_skill` 要求 SKILL.md 全文与每个附属文件都作为**字符串**进一次工具调用；二进制传不了，1.3 万个文件的文本量塞不进一次调用 | `agent/tools/resource-tools.ts:111-135`、`agent/resource-ops.ts:1155-1213`（`references.content` 必须是 string） | 「调 create_skill 出错」 |
| 2 | **agent 不知道技能装在磁盘哪里。** 索引行只有名字 / 描述 / slug；`loadSkill` 只返回 SKILL.md 正文；`readResource` 只能按路径读单个文本文件、不能列目录。技能绝对路径就在 `SkillDefinition.cachePath` 里，但从不交给模型 | `skill/registry.ts:35-56`、`agent/runtime-entry.ts:3521-3528` | 「找不到技能下的各种脚本」 |
| 3 | **文件工具够不到技能目录。** `read_file` / `list_files` 走 `WorkspaceFS.assertInWorkspace`，技能目录在工作空间之外一律「路径越界」；读没有授权卡。唯一碰得到的是 bash（macOS profile 自 2026-12-21 起是 `(allow default)` 加四条核心拒绝，技能目录不在拒绝清单内、可读；Linux bwrap `--ro-bind / /`） | `files/workspace-fs.ts:217-218`、`sandbox/macos.ts:46-48`、`sandbox/linux.ts:16` | 加重上一条 |
| 4 | **界面的「上传 zip」拒绝官方技能包。** `uploadSkillZip` 只认 `SKILL.md` 或 `<slug>/SKILL.md` 两层以内；官方包是三层 `ppt-master/skills/ppt-master/SKILL.md` | 复现：`SKILL.md 路径过深：ppt-master/skills/ppt-master/SKILL.md（要求 SKILL.md 或 <slug>/SKILL.md）`；`skill/zip-uploader.ts:204-210` | 资源面板装不上 |
| 5 | **界面的「从 Git 仓库导入」在慢网络下必然超时。** 下载是 60 秒**总**超时；本机实测仓库归档 23.7MB 下了 253 秒（约 93KB/s） | `skill/git-import.ts:52`（`FETCH_TIMEOUT_MS = 60_000`） | 资源面板装不上 |
| 6 | **agent 没有本地 zip 安装通道。** 主进程有 `uploadSkillZip`，但只接给界面 IPC（渲染层读文件转 `Uint8Array`）；zip 多在 `~/Downloads`（工作空间外），agent 的文件工具读不到，bash 解压后又写不进技能目录（写域受限） | `resource/ipc.handlers.ts:309-315`、`preload/index.ts:589-595`、`sandbox/macos.ts:36` | 「告诉 agent 压缩包路径也装不上」 |
| 7 | **落盘全程同步占主进程。** 1.3 万个文件：解析 0.4 秒、写盘 1.6–2.1 秒（本机；Windows 开着杀软会更久），期间界面冻结 | 复现计时（附录 A）；`zip-uploader.ts:262-332`、`git-import.ts:257-266` | 大技能安装时界面卡死 |
| 8 | **需要装依赖的技能在 macOS / Linux 默认写域下写不进去。** 默认 `writePolicy = 'confined'`，bash 只能写工作空间、临时目录与动态授权目录，`pip install` 往技能目录或 site-packages 写会被拦、弹授权卡。Windows 没有 OS 沙箱，不受影响 | `sandbox/settings.ts:46`、`sandbox/macos.ts:64-67`、`sandbox/index.ts:16-21` | macOS 客户会卡在装依赖（本轮不修，见 §10） |
| 9 | **技能模型只把技能当「提示词文本」。** 内置的 create-skill 指南只教「正文 ≤3KB 超出拆 references，经 readResource 按需读」，没有脚本 / 资源 / 执行的概念 | `electron/resources/skills/create-skill/SKILL.md` | 以上各条的共同源头 |

已排除的疑点：官方技能包里的中文目录名（中国电信 / 中国电建 / 中汽研）带 UTF-8 标志，adm-zip 解码与落盘都正确；解压时看到的乱码是 macOS 自带 `unzip` 的问题，与技能包和安装器无关。

主进程已有可复用的能力：Git 导入会下载归档、全深度找 `**/SKILL.md`、二进制落盘（`skill/git-import.ts:180-291`）。把官方技能包喂给这条链路，0.4 秒扫描 + 2.1 秒落盘、1.3 万个文件全部正确落盘——**问题不在解压与写盘，在于这条能力没有接到另外三个入口上**。

### 业界参照

Agent Skills 开放规范把 `scripts/`、`references/`、`assets/` 定义为技能的标准目录，约定「相对路径相对技能根目录，由宿主解析」。Claude Code 加载技能时在正文前加一行 `Base directory for this skill: /绝对路径`。Kiro 有一个与本缺陷 2 一模一样的问题（kirodotdev/Kiro#6955：注入正文不带路径，所有带 references / scripts 的技能全废），修法就是把这行路径带上。

## 3. 目标 / 非目标 / 反目标

**目标**

- G1 agent 能从 **GitHub / GitLab 仓库地址**、**GitHub Release 的 zip 地址**、**本地 zip 路径** 三种来源安装技能包，含二进制与上万文件。
- G2 装好之后 agent **自己知道**技能目录的绝对路径和里面有什么，能读文本、能列目录、能用 bash 运行脚本 / 复制模板。
- G3 资源面板的两个安装入口（上传 zip、从 Git 导入）对这种大技能可用：不因目录层级被拒、不在慢网络下超时、安装期间界面不冻结。
- G4 三条安装路径（界面 / Git / agent）用**同一套**归档识别与落盘逻辑，行为一致。

**非目标（本轮不做）**

- 依赖安装的平台接管（乙方案：按技能管环境）。macOS / Linux 上 agent 跑 `pip install` 撞写域时仍会弹一次授权卡。
- 下载进度显示（界面与 agent 都看不到进度）。
- 新增下载源（gitee、镜像、代理）、仓库地址指定分支 / 标签（仓库地址仍取默认分支；要固定版本用 Release zip 地址）。
- 把解压搬进 worker 线程。
- 让 `read_file` / `list_files` 能读工作空间外的技能目录（见 §5 方案比较 A-2）。

**反目标（做了就是把缺陷改回去）**

- 任何需要 agent 或用户知道 `~/.momo-studio/skills` 这个内部路径才能完成的流程。
- `install_skill` 不经用户确认就写入第三方技能。
- 为了支持大包而放宽归档的路径防御（`..`、绝对路径、解析后越界）或下载源白名单。
- 把技能目录复制 / 链接进工作空间来绕开路径问题（见 §5 方案比较 A-2）。
- 给 `create_skill` 加 `url` / `zipPath` 参数（它的身份是「把模型起草的内容写成技能」）。

## 4. 约束

- **资源操作桥的等待预算**：子进程对普通资源操作只等 30 秒，对确认档操作等 10 分 30 秒（`agent/resource-ops-bridge.ts:14-22`）。URL 下载要几分钟，新操作必须有单独的预算。
- **后台任务链里没有确认人**：确认档操作在后台派发链里直接被拒（`resource-ops-bridge.ts:139-145`，fail-closed）。`install_skill` 不能在子 agent 的后台链里用——与 `update_skill` 等一致。
- **主进程导入环**：`skill/` 下的模块不得静态依赖 `agent/runtime-registry`（`git-import.ts:23-49` 的调用期动态 import 纪律要保留）。
- **写路径红线不涉及**：本设计不碰任务 / run / 人工请求；确认卡走既有 `requestAgentOpConfirm`。
- **确认卡是跨进程契约**：`AgentOpConfirmPayload` 的形状不动，只在既有字段里填值；新载荷字段（若有）一律可选。
- **版本号纪律**：不动版本号。

## 5. 方案比较（Approaches）

### A. 自带文件怎么让 agent 够得着（缺陷 2、3）

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **A-1 原地 + 披露路径**（选） | `loadSkill` 结果开头给出技能目录绝对路径与附带文件清单；`readResource` 支持列目录、拦截二进制与大文件；执行 / 复制交给 bash（bash 已能读工作空间外路径） | agent 需要自己拼绝对路径；`read_file` 仍读不到技能目录 | 改动最小、与 Agent Skills 规范和 Claude Code 的做法一致；技能目录保持单一副本 |
| A-2 物化进工作空间 | 加载技能时把技能目录复制（或软链）到 `<工作空间>/.momo/skills/<slug>/` | 23MB × 每个工作空间；文件树、变更日志、文件索引都被污染；技能更新后副本过期；Windows 建软链要特权，沙箱下软链仍指向工作空间外 | 否 |
| A-3 放开文件工具的读根 | 给 `WorkspaceFS` 加「只读额外根」，让 `read_file` / `list_files` 能读技能目录 | 改动工作空间文件系统的越界判定——这是全应用的安全边界，影响面远大于本问题 | 否（可作后续项） |

### B. agent 的安装工具（缺陷 1、6）

| 方案 | 结论 |
|---|---|
| **B-1 一个工具 `install_skill`，`url` 与 `zipPath` 二选一**（选） | 与 `create_mcp` 的 `transport: stdio \| http` 同形；一个目录条目、一份说明 |
| B-2 两个工具 `install_skill_from_git` / `install_skill_from_zip` | 多一个工具名、多一份 schema；两者 90% 逻辑相同 |
| B-3 扩展 `create_skill` | 混淆「起草新技能」与「安装现成技能包」；确认档位与错误形态都不同 |

### C. 归档识别与落盘（缺陷 4、7）

| 方案 | 结论 |
|---|---|
| **C-1 一个归档安装核，三个薄入口**（选） | 识别（任意深度找 `SKILL.md`）、路径防御、幂等、覆盖、分类、落盘只写一遍；界面 zip 上传自然获得任意深度识别 |
| C-2 各自打补丁 | `uploadSkillZip` 改深度判定、`git-import` 改超时、agent 再抄一份——三份写盘逻辑继续分叉（现在 `.sha256` 的含义、插件同名拦截就已经两边不一致） |

### D. 大包落盘不冻结界面（缺陷 7）

| 方案 | 结论 |
|---|---|
| **D-1 分批让出事件循环**（选） | 每写 100 个文件 `await setImmediate`；总耗时不变，界面不冻；安装核本来就是异步 |
| D-2 worker 线程 | 多一层进程边界与序列化；本机实测总耗时仅 2 秒 |
| D-3 不处理 | Windows 开杀软时可能是十几秒的冻结 |

### E. 下载超时（缺陷 5）

| 方案 | 结论 |
|---|---|
| **E-1 停滞判定 + 总上限**（选） | 连续 30 秒没有收到数据才判失败；总上限 10 分钟；大小上限 100MB 不变。慢而不断的网络能装完，真断了 30 秒内报错 |
| E-2 只把 60 秒调大 | 真断网时要白等；调多大都猜不准 |

### F. 依赖安装（缺陷 8）

负责人已裁定先走甲；乙另行立项。

## 6. 设计

### 6.1 归档安装核（新模块 `electron/src/main/skill/archive-install.ts`）

**输入**：归档 `Buffer` + 标签（zip 文件名或仓库名，根级技能取 slug 用）+ 选项 `{ skillsDir?, category? }`。

**识别（`scanSkillArchive`，纯解析不写盘）**

1. AdmZip 解析；跳过目录项、OS 元数据（沿用 `isIgnoredEntry`）、路径含 `.git` 段的条目。
2. 顶层目录的剥除按来源分两条规则（实现者评审 Q2——原稿写的是「全部条目共享同一个顶层目录就剥」，照字面执行会把 `my-skill/SKILL.md` 剥成根级技能、slug 改取 frontmatter name，破坏既有「包裹结构 slug 取目录名」的锁）：
   - **仓库地址与 `/archive/` 直链**（归档必带 `仓库-分支/` 顶层）：恒剥；
   - **zip 文件**（界面上传、`zipPath`、Release 资产）：仅当唯一的顶层目录**不直接含** `SKILL.md` 时才剥——`my-skill/SKILL.md` 不剥（slug = `my-skill`），`ppt-master/skills/ppt-master/SKILL.md` 剥成 `skills/ppt-master/SKILL.md`（slug = `ppt-master`）。
3. 找所有 `SKILL.md`（任意深度）。**技能根 = `SKILL.md` 所在目录**：
   - 嵌套（`a/b/SKILL.md`）→ slug = `b`（目录名；与现有 Git 导入、zip「包裹结构」一致——frontmatter 的 name 只作显示名）；
   - 根级（`SKILL.md`）→ slug = frontmatter `name` 的 kebab 形式，取不到用标签去 `.zip` / 仓库名；
   - slug 为空、含 `..`、含路径分隔符 → 该技能报错。
4. 每个技能的文件集 = 其根前缀下的全部条目。一个技能根里还嵌着更深的 `SKILL.md` 时外层仍是一个技能、内层另算一个（现有 Git 导入行为，不变）。

**落盘（`installSkillArchive`，异步）**

1. **校验阶段——整包全有或全无，零写入**（实现者评审 Q1）：分类名（`normalizeOptionalSkillCategory`）、每个技能的 slug、同名拦截。任何一项不过 → 整包拒绝、一个文件都不写、不记分类；错误信息逐条点名出问题的技能。
2. **同名拦截统一到三个入口**：slug 撞上插件提供的技能 → 拒绝（zip 上传既有的 M5.1 §1.3 规则接到所有入口，人话沿用「插件 X 已提供技能 Y，无需导入副本」）；slug 撞上**系统预置技能**（`create-skill` 等五个）→ 拒绝——`resolveSkillSlugs` 对自定义目录优先于内置目录（`agent/spawn-helpers.ts:256-268`），同名的自定义技能会悄悄顶掉平台指南；agent 按地址安装第三方包时，用户确认的是地址而不是 slug，这道口子要堵上。
3. 逐技能内容 hash（相对路径排序 + 内容串接，沿用 `hashSkillFiles`）。已装且 `.sha256` 相同 → 跳过（幂等）。
4. **写入阶段——逐技能，单条失败不中断**：写进临时目录 `<skillsDir>/.tmp-<uuid>/`（`listInstalled` 不列点开头的目录），每 100 个文件让出一次事件循环；全部写完后再写 `.sha256`；然后删旧目录、把临时目录改名为目标目录。**中途失败只删临时目录，该技能已装的旧版本原样保留**（现在是原地清空重写，失败会留下半个技能）；这个技能落 `failures`，前面的保持已装，后面的照常。
5. 路径防御原样保留：原始名含 `..` 跳过；解析后必须落在技能根内。
6. 分类记给 `imported` 里的技能（含幂等跳过的），`failures` 里的不记；分类写入失败只告警。
7. 至少一个技能实际落盘 → 调用期动态 import 发起 `reconfigureAllRunningMembers`（fire-and-forget，现有 T6 口径；写入阶段部分失败时，已落盘的照常发起）。

**返回**：`{ imported: Array<{ slug, name, description, dir, files, bytes, topLevel: string[], outcome: 'installed' | 'overwritten' | 'skipped' }>, failures: Array<{ slug, reason }> }`。`topLevel` 是技能根目录一层条目名——agent 据此一眼看到 `requirements.txt`、`scripts/` 这些。

### 6.2 三个入口

| 入口 | 现状 | 改后 |
|---|---|---|
| 界面「上传 zip」`resource:uploadSkill` | 同步 `uploadSkillZip`，只认两层 | `uploadSkillZip(buffer, filename, category)` **改为异步**，内部调安装核；签名不变，返回 `Promise<UploadedSkill[]>` |
| 界面「从 Git 仓库导入」`scanGitRepoSkills` / `importGitRepoSkills` | 自己一套识别与写盘 | 扫描 = 下载 + `scanSkillArchive`（两阶段与 `importId` 会话不变）；导入 = 从 tmp 读归档调安装核 |
| agent `install_skill` | 不存在 | 新 op `installSkill`：取归档 → 扫描 → 安装，一步完成（不需要会话） |

共用常量：`MAX_SKILL_ARCHIVE_BYTES = 100MB`。

**失败时各入口怎么交给人**（实现者评审 Q1）

- **校验阶段整包拒绝**：三个入口都报一条点名出问题的技能的中文错误（界面上传抛错、Git 导入对话框红字、agent 收到错误文本），零写入。
- **写入阶段单条失败**（磁盘满、杀软锁目录一类）：安装核返回 `{ imported, failures }`。Git 导入沿用现有「部分成功留窗逐条明细」的分支（以后只有磁盘 I/O 失败能到达它）；agent 拿到完整结果自行汇报。**界面上传**的返回形状是 `UploadedSkill[]`、装不下 failures → 抛一条同时列出「已装」与「失败」的错误；若已有技能落盘，先广播一次 `resource:changed` 让列表刷新。

### 6.3 下载（`defaultFetchZip`）

- **停滞 30 秒**（连续 30 秒没有收到数据）→ 报「下载停滞超过 30 秒，网络不稳定，请稍后重试」。
- **总上限 10 分钟** → 报「下载超过 10 分钟，请检查网络」。
- 大小上限 100MB 不变（`content-length` 预检 + 流式累计）。
- `buildArchiveUrl` 不变（仓库地址 → 默认分支归档）。新增 **GitHub Release / archive 的 zip 直链**：`github.com/<owner>/<repo>/releases/download/<tag>/<file>.zip` 与 `github.com/<owner>/<repo>/archive/<ref>.zip` 原样下载（跟随跳转）。只有白名单 host 才有直链下载。

界面扫描中的文案改为：「扫描中…（正在下载仓库压缩包；大仓库在网络较慢时可能需要几分钟）」。

### 6.4 agent 工具 `install_skill`

**声明**（`agent/tools/resource-tools.ts`）

```
install_skill({ url?: string, zipPath?: string, category?: string })
```

- 说明（实现者可润色）：「安装别人做好的技能包。用户给出 GitHub / GitLab 仓库地址、GitHub Release 的 zip 地址，或本地 zip 文件路径时使用。url 与 zipPath 二选一。先下载并扫描，再弹用户确认卡，卡上列出将安装的技能（安装第三方技能 = 把它的指令和脚本写到本机）。同名技能会被覆盖，内容没变则跳过。装完的技能还没挂到任何智能体——要让它生效，再调 update_agent_capabilities（add.skills），会再弹一次确认卡。自己起草的新技能用 create_skill，不要用本工具。」
- 目录元数据：`displayName: '安装技能包'`，分类「资源创建」，`defaultOn: false`（与 `create_skill` 同档）。

**op `installSkill`（`agent/resource-ops.ts`）——三个阶段**

**阶段一 · 卡前**（用户裁决之前；只读技能目录、只写临时目录，**不弹卡就失败的请求在这一步回错**）：

1. 形状先验：`url` 与 `zipPath` 恰有一个非空字符串，否则报中文错误并列出期望形状与实际收到的键（沿用 `create_skill` 的做法）。
2. `url` → 解析下载地址：仓库地址走 `buildArchiveUrl`；Release / archive 直链走原地址；其余报错（白名单不变）。
3. `zipPath` → 相对路径按**调用方工作空间的目录**解析成绝对路径，`~` 展开；必须是存在的普通文件、扩展名 `.zip`、大小 ≤ 100MB，否则逐项报中文错误。
4. 取归档（下载或读本地文件）→ 落 `<userData>/tmp/skill-install-<请求 id>.zip` → `scanSkillArchive` → 跑安装核的**校验阶段**（§6.1 落盘第 1、2 步：slug、撞插件 / 系统预置同名）。校验不过 → 删临时归档、整包拒绝、不弹卡。
5. 把「扫描结果 + 临时归档路径」**暂存**（键 = 子进程键 + 请求 id），然后才建确认卡。

**阶段二 · 确认卡**：列出将安装的技能与将覆盖的同名技能（见下「确认门」）。

**阶段三 · 用户同意之后**：从暂存取归档 → `installSkillArchive` 的写入阶段 → 删暂存 → 返回结果。暂存已不在（被清理）→ op 自己重新取归档——**op 保持可独立调用**，单测直接调 `executeResourceOp` 不经桥也能走通。

- 返回安装核的结果，外加一句 `nextStep`：「技能已安装但未挂到任何智能体；要让当前智能体使用，请调用 update_agent_capabilities（add.skills 含上面的 slug）——挂载后从下一轮起可用。」（配置代际：正在跑的那一轮不变。）
- `category` 可选：用户说了就传，没说留空（未分类）——**不要求 agent 为此打断安装去问分类**（安装现成的包不同于起草新技能）。

**确认门（恒确认，卡在下载与扫描之后弹——负责人 2026-12-22 认可，评审 Q3 的乙）**

- `confirmTierForOp('installSkill')` → `'required'`。
- **卡前阶段是确认桥的新概念，只对 `installSkill` 生效**（`agent/resource-ops-bridge.ts`）：桥在 `confirmTierForOp` 判档之后、建卡之前，先调本 op 的卡前钩子（阶段一）；钩子抛错 → 原样回给子进程、不弹卡；成功 → 用钩子的结果建卡。其余 op 的流程逐字不变。后台派发链在**下载之前**就按既有 fail-closed 拒掉（没有确认人在场，不做任何下载）。
- `buildConfirmPayload` 多一个可选入参（卡前钩子的结果）：`target = { kind: 'skill', name: <url 或 zipPath> }`；`diff.adds` = 扫描到的技能（卡片按既有渲染显示为「+ 技能 <slug>」——**载荷形状与渲染层都不改**）；`fieldChanges` 列 `source` 与 `category`；`riskNote`：「将安装第三方技能（含指令与脚本）到本机」，若有与已装同名的技能再接「；将覆盖已装技能：a、b」，若全部与已装内容相同则写「内容与已装版本相同，将跳过」。
- **暂存的生命周期**：临时归档在同意（安装完）、拒绝、确认超时、子进程退出四处删除；子进程退出复用确认通道既有的按子进程键清理（`childKeyFor` 单源）；下一次卡前阶段顺手清掉残留的 `skill-install-*`（照 Git 导入对 `git-import-*` 的做法）。
- **同一子进程同时只允许一个在途的卡前阶段**：已有在途请求时第二个直接回错「已有一个安装请求在等待确认」。
- `OP_TOOL_NAMES.installSkill = 'install_skill'`。
- 确认卡（`AgentOpConfirmCard`）：`installSkill` 的标题是「<agent> 请求安装技能」，目标行是「来源：<url 或路径>」（现在 `target.kind === 'skill'` 一律显示「请求更新技能」）。

**等待预算**

- 子进程侧 `confirmWaitBudgetMs('installSkill')` = 下载 10 分钟 + 确认 10 分钟 + 安装 5 分钟 + 30 秒余量（总包络 25.5 分钟，与「先确认」时相同）；主进程侧下载总上限 10 分钟，保证先于预算返回。

**成功之后**

- 既有 `notifyResourceOpSucceeded` 自动广播 `resource:changed`，资源库刷新。
- 安装核发起池内重配置（新技能没挂在任何成员上时是无害的空转）。

**默认工具**：迁移 098 把 `install_skill` 加进内置 `general-assistant` 的默认工具清单（照迁移 090 的整列替换写法，「资源创建」从 7 项变 8 项）。

### 6.5 `loadSkill` 结果带技能目录（`skill/registry.ts`）

`loadFull(slug)` 的返回从「正文」变为「**头部 + 原正文**」。头部由新的纯函数模块 `skill/bundled-files.ts` 生成（只依赖 `node:fs` / `node:path`），建议措辞（实现者可微调，三行指引的意思不能少）：

```
[技能目录] /Users/<用户>/.momo-studio/skills/ppt-master
技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。
- 读文本文件：readResource(skill="ppt-master", path="references/xxx.md")；path 是目录时返回该目录的清单。
- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "/Users/<用户>/.momo-studio/skills/ppt-master/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。
- 附带文件（最多两层；目录后的括号是递归文件数；至多 80 行，未列出的用 readResource 列目录）：
  requirements.txt
  scripts/（362）
    README.md
    analyze_images.py
    …
  templates/（12400）
  references/（38）
```

清单规则：一层条目全列（文件带字节数，目录带递归文件数）；一层的目录若直接子项 ≤ 12 个则把它的子项也列出；总行数上限 80，超出注明省略了多少项。没有附带文件的技能只有目录行和两行指引。

插话重放队列（`runtime-entry.ts` 约 1720 行处的 `pendingSteers`，元素 `{ orig, context }`）整体透传 `ExpandedContext` 对象，`@技能` 项新增的 `dir` 字段随对象走——读码确认即可，不需要改。

### 6.6 `readResource` 增强（`skill/registry.ts`、`skill/loader.ts`）

- **列目录**：`path` 为空、`.`、以 `/` 结尾，或解析后是目录 → 返回该目录一层清单（目录在前、名字升序；目录 `名字/（递归文件数）`，文件 `名字（字节数）`；跳过点开头的条目；上限 200 项，超出注明）。目录不存在 → 「目录不存在」。
- **二进制**：文件前 8KB 含 NUL 字节 → 不读内容，返回「[二进制文件] <相对路径>（N 字节）——未读取内容；用 bash 处理，绝对路径：<绝对路径>」。
- **大文本**：超过 256KB（与 `SKILL_MD_MAX_BYTES` 同值）→ 只返回前 256KB 并注明总大小与截断，提示改用 bash 分段读。
- 小文本文件的返回**不变**（仍是纯内容），越界防御不变（realpath 必须在技能目录内）。
- 工具说明更新：`readResource`——「读取技能自带的资源文件。path 是相对技能目录的路径；path 是目录时返回该目录的一层清单。二进制文件只返回大小与绝对路径。」；`loadSkill`——补一句「返回内容开头给出技能目录的绝对路径与附带文件清单」。

### 6.7 `@技能` 引用同样带目录

用户在消息里 `@` 一个技能时，主进程把 SKILL.md 正文展开进消息上下文（`im/context-expander.ts`），同样没有路径。`ExpandedSkillItem`（`agent/runtime-config.ts:288`）加**可选**字段 `dir?: string`，`resolveSkillMarkdown` 一并返回，`agent/turn-context.ts:15` 渲染技能项时在正文前拼同一个头部生成函数。这是消息上下文契约上的一个可选字段（按边界规则：可选、可空，旧载荷不受影响）。

### 6.8 指南与文案

- `create_skill` 的工具说明与 create-skill 指南的「适用场景」各加一句分流：**用户给的是仓库地址或 zip 包 → 用 `install_skill`**，不走起草流程；硬规则加「NEVER：用 create_skill 安装现成的技能包」。内置技能从 `electron/resources/skills/` 直读，改完下次启动生效。
- 「上传 zip」弹窗的说明行由「支持三种 zip 结构…」改为：「以 SKILL.md 所在目录为技能根，放在仓库的任意子目录都可以（如 `仓库/skills/<名字>/SKILL.md`）；一个包里有多个 SKILL.md 时批量安装。」

## 7. 被翻转与新增的行为锁

| 既有锁 | 现状 | 改后 |
|---|---|---|
| `tests/skill/upload-zip.test.ts:294`「SKILL.md 路径过深（a/b/SKILL.md）抛错」 | 两层以外拒绝 | 改为正锁：三层 `a/b/SKILL.md` → slug `b`，文件集取自 `b/` 之下 |
| `uploadSkillZip` 同步调用与 `toThrow` 断言（同文件约 20 处） | 同步 | `await` + `rejects.toThrow` |
| zip 上传的 `.sha256` = 整个 zip 的 hash | 逐入口不同 | 统一为逐技能内容 hash（「同包重传幂等」仍成立） |
| Git 导入不拦插件同名 slug | 只有 zip 上传拦 | 三个入口都拦；另加「撞系统预置技能」也拦（以前能装，并顶掉内置指南） |
| `tests/skill/upload-zip.test.ts` 约 398–545 行的四组锁：「第 N 个抛错，前 N−1 个已落盘的仍发起重配置」「合法 → 被插件拦截 → 未处理」、F6「先跳过后抛错」、F4「中途抛错 + 记分类失败」 | 都靠「路径过深」触发那个失败 | 新核没有这个错误、校验失败改为整包拒绝——四组锁改用**注入的写盘 I/O 失败**触发重写；「后一个技能校验失败 → 前面的也不落盘、不记分类」成为新的正锁 |
| Git 下载 60 秒总超时 | — | 停滞 30 秒 / 总 10 分钟 |
| `tests/skill/registry.test.ts:23` `loadFull` 返回正文 | 纯正文 | 头部 + 正文（现有断言是 `toContain`，另补头部断言） |
| 内置 `general-assistant` 默认工具数 | 63 | 64（迁移 098） |
| 工具全集锁、确认档位矩阵锁、桥等待预算锁 | — | 各加 `install_skill` / `installSkill` |
| `AgentOpConfirmCard.test.tsx` | — | 加「安装技能」标题与来源行 |

## 8. 安全

- **归档路径防御不放松**：`..`、绝对路径、解析后越界一律跳过；最终落点必须在技能根内。
- **同名拦截**：slug 撞上插件提供的技能或系统预置技能一律拒绝——运行时自定义目录优先于内置目录（`resolveSkillSlugs`），放行等于让一个第三方包顶掉平台指南，而按地址安装时用户确认的只是地址。
- **下载源白名单不放松**：只有 https 的 github.com / gitlab.com；直链下载只对 github.com 的 Release / archive 路径形态开放，跳转目标由 GitHub 控制。
- **`zipPath` 是模型给的本地路径**：主进程只把它当 zip 解析，不把文件内容交给模型（模型只拿到 SKILL.md 的 name / description、文件名清单与字节数）；路径显示在确认卡上，由用户裁决；有扩展名与大小上限。
- **同意之前会发生一次下载**（卡在下载之后弹的代价）：agent 被诱导反复调用会反复下载。已限：同一子进程串行、大小 100MB / 时长 10 分钟上限、临时文件即删；卡前阶段只写临时目录、不写技能目录。
- **第三方技能的风险面与界面安装相同**：恒确认 + 技能只有挂到智能体上才生效（挂载另有一次确认卡）；技能里的脚本在 agent 的沙箱里跑，没有额外权限，环境变量白名单不变。
- **确认档操作在后台链里 fail-closed**（既有行为）。

## 9. 验收口径与测试

**验收（隔离实例 + mock 模型，`momo-acceptance`）**

1. 界面「上传 zip」安装官方技能包 `ppt-master-skill-v8.0.0.zip` 成功；资源库出现该技能；安装期间界面可操作（不冻结）。
2. 界面「从 Git 仓库导入」填 `https://github.com/hugohe3/ppt-master`，在本机网络下（约 4 分钟）扫描并导入成功；中途拔网 30 秒内报「下载停滞」。
3. agent：用户说「安装 https://github.com/hugohe3/ppt-master 这个技能」→ 调 `install_skill` → 先下载扫描（本机约 4 分钟，期间工具调用显示进行中）→ 弹确认卡（标题「请求安装技能」、来源行、「+ 技能 ppt-master」）→ 同意 → 几秒装好 → agent 接着调 `update_agent_capabilities` 挂载 → 第二张确认卡。
4. agent：用户说「我下载了 zip，路径是 <工作空间外的绝对路径>，帮我装上」→ `install_skill({ zipPath })` → 弹卡 → 同意 → 成功。路径不存在 / 不是 `.zip` / 超过上限 → **不弹卡**，agent 直接收到中文错误；仓库地址 404（私有仓库）→ 不弹卡，agent 直接收到错误；拒绝确认卡 → agent 收到「用户拒绝了本次变更」、零写入、临时归档已删。
5. 挂载后新回合：agent `loadSkill("ppt-master")` 的返回以 `[技能目录]` 开头、含 `scripts/` 与 `requirements.txt`；`readResource(path="scripts/")` 返回清单；对 `.wav` 文件调用 `readResource` 返回二进制提示与绝对路径；agent 用 bash 运行 `<技能目录>/scripts/` 下的脚本，命令能到达脚本（脚本自身的依赖缺失不在本轮口径内）。
6. `@ppt-master 帮我做个 PPT`：注入的上下文以 `[技能目录]` 开头。
7. 回归：扁平、单目录包裹、多目录批量的 zip 仍按原规则安装；小文本技能的 `readResource` 返回不变；内置五个资源指南技能的 `loadSkill` 正文完整。

**自动化测试（先红后绿）**

- 安装核：任意深度识别、根级与批量、幂等、覆盖、插件同名拦截、路径防御、中途失败旧版本保留、分批让出事件循环（2000 个文件的归档安装期间事件循环能处理定时器）。
- 下载：停滞 30 秒报错（假定时器）、总上限、大小上限、Release 直链识别。
- `installSkill` op：形状先验、相对路径按工作空间解析、各项上限、返回形状、没有暂存时自己取归档；确认档位与载荷（`diff.adds` 列出技能、覆盖与跳过的 `riskNote`）；子进程等待预算。
- 桥的卡前阶段：钩子抛错不弹卡；后台链在下载前即拒；暂存在同意 / 拒绝 / 超时 / 子进程退出四处删除；同一子进程第二个在途请求回错；其余 op 不经卡前阶段（既有桥测试逐字不动）。
- 注册表：`loadFull` 头部（目录行、清单上限）、`readResource` 列目录 / 二进制 / 截断 / 越界仍拒。
- `context-expander`：`dir` 字段。
- §7 列出的既有锁逐一改写。

## 10. 已知限制与后续

- **依赖安装没有平台接管**：macOS / Linux 默认写域下 agent 跑 `pip install` 会弹一次写授权卡（Windows 无 OS 沙箱，不受影响）。ppt-master 这类技能要装依赖才能完整使用。→ 乙方案另行立项；本轮靠 `topLevel` 里露出 `requirements.txt` 让 agent 知道有这一步。
- **看不到下载进度**：慢网络下界面只有「扫描中…」、agent 侧工具调用在等；上限 10 分钟。→ 后续可加进度通道。
- **卡弹出之前有几分钟的等待**（卡在下载之后弹）：慢网络下 agent 的工具调用先跑几分钟、期间没有进度，用户先看到的是「正在执行」而不是确认卡。→ 后续可加进度。
- **下载源只有 github.com / gitlab.com、仓库地址取默认分支**：国内慢网络靠停滞判定兜住；镜像 / 代理 / 指定分支不在本轮。
- **解压仍在主进程**（分批让出）：总耗时不变（本机 1.3 万文件约 2 秒），Windows 开杀软时更久但不冻结。
- **技能里的脚本若往技能目录里写**（如 ppt-master 的自更新脚本）在默认写域下会被拦。技能目录是全局单份，本来也不该被工作空间里的回合改写。
- **文件名不是 UTF-8 的 zip**（国产压缩工具在中文 Windows 上打的包）会按 adm-zip 现状落成乱码名——官方技能包不受影响，本轮不处理。
- **Windows 上 `python3` 命令可能不存在**（技能文档写的是 `python3`）：靠模型自行换成 `python`。
- `read_file` / `list_files` 仍读不到技能目录（方案 A-3 列为后续项）。
- **hub 快照会把自定义技能目录整个嵌进跨节点快照，没有大小上限**（`hub/snapshot-builder.ts:499` 的 `embedSkillDirs`；计划阶段做消费面枚举时发现）。大技能会让快照变大、目标节点解包上万个文件。既有行为、不在本轮；建议后续给嵌入加大小上限。

## 11. 留给实现者

- 头部措辞与清单启发式的具体数值；各处中文报错文案。
- `uploadSkillZip` 改异步后测试的改写方式；IPC handler 的 `await`。
- 安装核的模块依赖闭包（不静态依赖 `agent/runtime-registry`；`category` 相关沿用 `category-rules` / `skill-categories/repo` 的叶子路径，别把 `category → locate → zip-uploader` 那条成环链带进来）。
- `ExpandedSkillItem.dir` 随 `ExpandedContext` 对象在插话重放队列里透传（§6.5 末段）——读码确认，无需改动。
- 迁移 098 的文件命名与其测试（照 090 的做法）。
- 消费面矩阵（`.omo/feature-matrices/`）与 AGENTS.md「架构关键点」条目，按 `momo-feature-scope-rules` 在计划阶段补齐。

## 12. 设计者裁定清单（请负责人过目）

以下是我在你选定「甲」之后自己做的裁定，读设计稿时请重点看这几条：

1. **界面「上传 zip」从「两层以内」放开到「任意深度」**——翻转了一条既有行为锁。不放开，官方技能包在界面上就装不了。
2. **`install_skill` 恒确认**——`create_skill` 现在是不确认的；安装第三方技能包会往本机写入别人的指令和脚本，我认为必须由用户点一次。
3. **同名技能覆盖而不是拒绝**——界面两个入口一直是覆盖；`create_skill` 是拒绝（「先去资源库删」）。大技能包没法用 `update_skill` 更新，所以安装工具必须能覆盖，由确认卡兜底。
4. **`install_skill` 经迁移 098 进内置智能体的默认工具清单**——照 `create_skill` 的先例；否则客户得先去能力面板里把它勾出来才知道有这个工具。
5. **GitHub Release / archive 的 zip 直链原样下载**——只对 github.com 的这两种路径形态开放；要固定版本或只要技能文件时用它（官方技能包比仓库归档小，且不带文档图片）。
6. **三个入口统一拦「插件已提供同名 slug」**——现在只有 zip 上传拦；统一后 Git 导入在这件事上变严。
7. **`@技能` 引用一并带上目录**——多动了一个消息上下文契约上的可选字段；不带的话 `@` 一个带脚本的技能会撞同一个坑。
8. **界面与 agent 都不做下载进度**——本轮不做；慢网络下是几分钟没有反馈的等待。
9. **agent 安装时不要求问分类**——`create_skill` 的指南要求「问清归属」；安装现成的包我选了不打断，留空为未分类，用户可在资源库里改。
10. **slug 撞系统预置技能也拒绝**（实现者评审后新增）——以前界面上传能装一个同名的自定义技能，运行时会顶掉 `create-skill` 这类内置指南；现在三个入口统一拒绝。这是比客户诉求多出来的一道拦截，理由见 §6.1 落盘第 2 步。
11. **确认卡弹在下载与扫描之后**（你 2026-12-22 认可）——卡上逐个列出将安装与将覆盖的技能，注定失败的请求不弹卡。代价是同意之前会发生一次下载（§8 有上限与清理）。

## 附录 A 复现方法

一次性探针（不进仓库），在 Electron 的 node 模式下驱动 `electron/dist` 里的生产产物，`AP_USER_DATA_DIR` 指向隔离目录：

- **素材**：Release 资产 `ppt-master-skill-v8.0.0.zip`（20,622,558 字节，13,119 个条目，解压 37.4MB；本机下载 230 秒）；仓库归档 `https://codeload.github.com/hugohe3/ppt-master/zip/HEAD`（23,682,085 字节，13,409 个条目，解压 45MB；本机下载 253 秒）。
- **包结构**：技能包顶层是 `ppt-master/`，技能在 `ppt-master/skills/ppt-master/SKILL.md`；技能根一层为 `.env.example`、`LICENSE`、`SKILL.md`（7,590 字节）、`SPONSORS*.md`、`references/`、`requirements.txt`、`scripts/`、`templates/`、`workflows/`；扩展名分布 `.svg` 12,152、`.py` 354、`.md` 211、`.wav` 186、`.png` 26。
- **Q1 界面上传链路**：`uploadSkillZip(技能包, 'ppt-master-skill-v8.0.0.zip')` → 抛 `SKILL.md 路径过深：ppt-master/skills/ppt-master/SKILL.md（要求 SKILL.md 或 <slug>/SKILL.md）`。
- **Q2 Git 导入链路（`fetchZip` 替身读本地技能包，其余为生产代码）**：扫描 399ms，落盘 2,060ms，识别出 `ppt-master`，落盘 12,963 个文件，无失败；中文目录名落盘正确。
- **Q4 仓库归档走同一链路**：扫描 445ms，落盘 1,619ms，落盘 13,164 个文件。
- 探针跑完后真实库 `immutable` 只读核对：工作空间仍是原来的 5 个。

## 附录 B 实现者评审（Builder Check，2026-12-22）

评审者对照真实代码核对了设计稿引用的路径、行号与行为，未发现不可实现的点；提出 3 个问题，处置如下。

**Q1 一个包里部分技能失败时，整包全拒还是逐技能继续？界面入口怎么交出 failures？**——设计者裁定（已写入 §6.1、§6.2、§7）：校验阶段整包全有或全无、零写入、不记分类；写入阶段逐技能、单条 I/O 失败不中断；界面上传抛一条同时列出已装与失败的错误，已有技能落盘时先广播一次 `resource:changed`。受影响的四组既有锁（`upload-zip.test.ts` 约 398–545 行）改用注入的写盘 I/O 失败触发。

**Q2 zip 的「单目录包裹」结构，slug 取目录名还是 frontmatter name？**——设计者裁定，原稿有错（已更正 §6.1 识别第 2 步）：按来源分两条剥顶层规则。仓库地址与 `/archive/` 直链恒剥；zip 文件仅在唯一顶层目录不直接含 `SKILL.md` 时才剥。两边既有锁都保住。

**Q3 确认卡在下载与扫描之前弹，是否就是想要的？**——负责人 2026-12-22 认可设计者倾向的乙，已写入 §6.4。两个选项留档：

| | 甲-先确认 | 乙-先下载扫描再确认（采用） |
|---|---|---|
| 用户看到的顺序 | 立刻弹卡（只有来源地址）→ 同意 → 下载几分钟 → 装好 | 工具调用先跑几分钟 → 弹卡（列出将安装的技能与将覆盖的同名技能）→ 同意 → 几秒装好 |
| 注定失败的卡 | 白名单外、路径不存在等由卡前零成本预检挡住；404、私有仓库、下载停滞、归档里没有 `SKILL.md`、同名拦截仍会让用户白点一次 | 基本没有——这些问题在弹卡前就回给 agent |
| 多技能仓库 | 用户对着地址一次性同意，不知道会装哪些 | 卡上逐个列出 |
| 改动 | 无额外 | 桥里加一个只对本 op 生效的「卡前阶段」；扫好的归档暂存到用户裁决后（键 = 请求 id + 子进程键，拒绝 / 超时 / 子进程退出即丢弃；卡前阶段不写任何文件）；清单放进确认卡**已有的** `diff.adds`（显示为「+ 技能 <slug>」），载荷形状与渲染层都不用改 |
| 等待预算 | 确认 10 分钟 + 安装 15 分钟 | 下载 10 分钟 + 确认 10 分钟 + 安装 5 分钟——总包络不变 |

**评审者自定、留给实现者的项**（记档）：挂载后下一轮才生效（`nextStep` 文案与验收脚本照此）；YAML 版本号与冻结名单同步；临时目录残留清理；同 slug 并发互斥；`~` 展开；界面 Git 导入与 agent 共用同一个地址解析（因此也接受 Release 直链）；Windows 实机项列为负责人待验。「slug 只拦插件同名」这一条设计者改为同时拦系统预置同名（§12 第 10 条）。
