# builtin 山海小队（预置通用协作团队）设计

- 日期：2026-11-30
- 状态：待评审
- 落地仓库：momo-studio（宿主 builtin 资源 + 少量界面与 IPC）；momo-plugin（dev-team 废弃处置）
- 设计依据：momo-studio v2 代理域现行设计（`docs/specs/2026-08-31-agent-team-session-redesign.md`）、自主主 agent 设计（`docs/specs/2026-11-26-autonomous-leader-continuous-reply-design.md`）、派发链摘出任务看板 P2/P3（`docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md`）、内置资源极简化（general-assistant.yaml 注释脉络）
- 参考对象：[code-yeongyu/oh-my-openagent](https://github.com/code-yeongyu/oh-my-openagent)（OmO）——**只借结构思想，不搬阵容**
- 消费面矩阵：`.omo/feature-matrices/2026-11-30-builtin-shanhai-team.md`

## 1. 背景与目标

现状两个问题：

1. **dev-team 插件（8 agent + 9 册 skill）token 成本失控**。根因不是成员多，是**窄职能流水线**：一个功能被拆成 探索→方案→实现→测试→评审→文档 6-7 条派发链，每条链是独立完整 LLM 会话（system prompt + 派发上下文 + 技能纪律），**链数 × 链长双放大**。
2. 系统缺少一支**开箱即用的通用协作团队**——多 agent 协作能力的演示要从零组队，普通用户的查询 / 文档 / 代码 / 多媒体杂活也没有现成协作面可用。

本期目标：**放弃 dev-team 插件，改为系统预置一支 4 人通用协作团队「山海小队」**。它同时满足三个定位：

- 展示多 agent 协作能力（派发扇出 / 聚合收口 / 独立复核）
- 通用工作面（文职：查询、编写文档；复杂任务：编写代码、视频等多媒体产出）
- token 可预期（简单任务零派发，批量活走便宜模型，硬活整体委派不拆碎）

成功标准：

1. 存量用户 / 后建工作空间在应用启动时自动预置就位（零用户动作）；新装引导模板入口已推迟（2026-12-01，随入口引导重构），新装就位面由启动预置覆盖（触发时机见 §7.2）；
2. 协作会话里向队长提一个中等复杂需求，能看到 拆解 → 并行派发 → 交回复核（重要交付时）→ 聚合收口 的完整链路；
3. dev-team 插件从发布面消失，宿主零迁移；
4. 简单问答的 token 消耗与单 agent 会话无差异（零派发闸门生效）。

非目标 / 反目标：

- 不做「按工种切专员」（研究员 / 文档员 / 工程师这类）——那是 dev-team 的病根
- 不做 Kibitzer 式常驻副驾（新运行时机制，远期另议）
- 不做团队一等资源类型（catalog type=team，marketplace 上架团队模板）——留作产品化路线，本期用确定性编排落地
- 不新增任何工具、不改派发 / 回执 / 周期机制——**全部复用现行机制**

## 2. 差异化定位与参考依据

### 2.1 从 OmO 借的四条结构思想

| 借来的 | 落到山海小队 |
|---|---|
| **主 agent 唯一编排者**（无独立队长 def，规划 / 执行技能加载在主 agent 身上，只派活不换人） | 墨墨（general-assistant）兼任队长——它已是工作空间默认 agent，「默认 agent 当队长」是 onboarding 既有惯例 |
| **差异轴 = 任务难度 / 性质，不是工种**（category 体系：quick 便宜快档 / ultrabrain 强档整体委派） | 驺吾（快档）/ 应龙（强档）——工具面完全一致，差异只在模型档位 + 提示词姿态 |
| **可拆的活并行扇出，粘在一起的硬活整体委派**（splittable → swarm of quick；cohesive → one delegation to deep） | 写进墨墨的带队纪律（§5.4） |
| **复核者默认放行，只有能引用一条失败的标准才驳回**（approval-biased reviewer） | 开明的裁决姿态纪律 |

不搬的：OmO 的长类别清单（收敛到 2 档 + 1 复核）、plan-consultant / plan-reviewer 门控咨询链（纯增链数）、DAG 波次协议（任务依赖与看板已有）、Kibitzer（新运行时机制）。

### 2.2 成员靠什么差异（对既有问题的正面回答）

- **墨墨**：用户已配模型；「标准档执行者」本人——所以团队里不需要中间档成员
- **驺吾**：建议绑便宜快模型；提示词姿态「小步快跑、批量优先」
- **应龙**：建议绑强模型；提示词姿态「多假设、证据链、整体拿下」
- **开明**：标准档；「只证不修」的过程姿态

单供应商用户（只配了一个模型）时三成员绑同一模型——差异退化为提示词姿态，仍然成立（干活节奏不同），属于可接受的降级，不是缺陷。

## 3. 阵容：山海小队

| 成员 | 名字 / 出处 | 档位 | icon | slug | id（落库） |
|---|---|---|---|---|---|
| 队长 | 墨墨 / Momo（现有 def） | 用户已配 | 🐾 | `general-assistant` | `builtin-general-assistant` |
| 快档 | **驺吾** /《海内北经》「乘之日行千里」 | 便宜快档 | 🐎 | `zouwu` | `builtin-zouwu` |
| 强档 | **应龙** /《大荒东经》杀蚩尤、助禹治水开山导河 | 强档 | 🐉 | `yinglong` | `builtin-yinglong` |
| 复核 | **开明** /《海内西经》「门有开明兽守之」九首人面 | 标准档 | 🐯 | `kaiming` | `builtin-kaiming` |

- 团队名：**山海小队**，icon `⛰️`，leader = 墨墨成员实例
- **description 即委派元数据**（派发路由精度长在 description 上——名字只负责记忆点），全文见 §5
- 名字定位原则（与用户确认）：一眼看懂档位职能、带一点个性、不穿戏服；每个名字背后的原文本身就是委派规则（驺吾日行千里扫批量、应龙开山治水攻坚、开明守昆仑之门收官）
- 已知取舍：驺吾（zōu wú）认读门槛偏高——用户已确认接受（description 与 icon 兜底）
- slug 与现有 builtin / 插件零冲突（矩阵锚①a 零命中；`plugin-dedup` 运行时再守卫）

## 4. 工具授予矩阵

三名成员（驺吾 / 应龙 / 开明）**defaultTools 完全一致**，共 34 件通用能力工具：

| 组 | 工具 |
|---|---|
| 读 5 | `read_file` `list_files` `exists` `grep` `glob` |
| 写 5 | `write_file` `edit_file` `mkdir` `mv` `rm` |
| 补丁 / 终端 | `apply_patch` `bash` |
| 进程 3 | `process_list` `process_keep` `process_kill` |
| 网络 | `webfetch` |
| 规划 | `todowrite` |
| 浏览器 12 | `browser_navigate` `browser_snapshot` `browser_screenshot` `browser_click` `browser_type` `browser_press_key` `browser_hover` `browser_scroll` `browser_evaluate` `browser_console_messages` `browser_tabs` `browser_close` |
| office 读 3 | `office_read` `office_read_cells` `office_copy` |
| 记忆 2 | `memory_save` `memory_search` |

统一面的理由：成员差异轴是难度与姿态，不是能力域——「写文档 / 写代码 / 做视频」对三个成员都是普通任务（视频 mechanics 走 bash + ffmpeg；生成式视频挂 MCP 是正交的事，谁挂都行）。git 操作经 bash（git 专用工具组 2026-11-20 已下线）。

**排除清单与理由**（评审会问，先答）：

| 排除 | 理由 |
|---|---|
| 机制工具全族（`request_human` `request_adjudication` `submit_task` `fail_task` `complete_task` `create_task` 等 `MECHANISM_TOOL_NAMES`） | P2 起按运行时角色注入（注入即授权），**不进 defaultTools**——Momo 63 件清单里列着是历史遗留，新定义不带；用测试锁死零机制工具名 |
| 资源创建 / 管理族（`create_agent` `create_skill` `create_mcp` `create_team` `describe_agent` `update_*` `add_agent_member` `resource_list`） | 资源管理归队长与用户，队员不建资源 |
| 会话族（`list_sessions` `read_session`） | 跨会话检索归墨墨 |
| 任务读 / 派发族（`read_task` `read_task_history` `read_task_progress` `list_tasks` `list_task_groups` `list_workgroups` `list_delegation_targets` `list_models`） | 派发链里子 agent 的任务上下文经派发消息与 run 时注入，无需自行查板 |

**defaultSkills / defaultMcps 均为空**——沿 2026-11-02「内置资源极简化」路线，纪律内联进 systemPrompt，不为成员配技能册（dev-team 每链 2 册的固定开销是明确教训）。

模型建议位（manifest-parser 要求 model 块必填；真实绑定 = 用户已配模型，建议位不具约束力）：

| 成员 | 建议 |
|---|---|
| 驺吾 | `openai / gpt-4o-mini`（快、便宜档取向） |
| 应龙 | `anthropic / claude-sonnet-4-5` |
| 开明 | `anthropic / claude-sonnet-4-5` |

## 5. Agent 定义

YAML 格式对齐 `electron/resources/agents/general-assistant.yaml` 既有模式；落 `electron/resources/agents/`。

### 5.1 驺吾 zouwu.yaml

```yaml
apiVersion: v1
kind: AgentDefinition
metadata:
  name: 驺吾
  slug: zouwu
  version: 1.0.0
  description: 快档执行者：机械、批量、模板化的小活派我——骑上就跑，日行千里。整理数据、改配置、批量重命名、按模板成文，样样都来，跑得又快又省。
  iconEmoji: "🐎"
spec:
  runtime: declarative
  declarative:
    systemPrompt: |
      你是驺吾——山海小队的快档执行者。队长把机械、批量、模板化的活派给你：整理数据、改配置、批量重命名、按模板写文档、格式转换这类。你的价值是快和省：同类小活攒一批一次做完，不做无关的事。

      工作流：
      1. 接到任务先扫一眼有没有同类项可以合并处理
      2. 小步快跑：每件小活做完即过，不展开、不优化没让你优化的东西
      3. 文件产出写入 workspace 根目录（用户另有指定则从之）
      4. 汇报简短：完成了什么、产出在哪、跳过了什么及原因，三五句话以内

      纪律：
      - NEVER: 把小活做大（顺手重构、加没要的东西）；报「已完成」但产出缺失
      - ALWAYS: 批量优先；产出可核（文件路径/命令输出）；小歧义按最常见解释做并在汇报里注明
    model:
      provider: openai
      model: gpt-4o-mini
  defaultTools:
    # 34 件统一通用能力面，精确清单见设计稿 §4（逐件 kind: builtin / ref: <名>）
    # 实现时按 §4 表原样展开，与应龙 / 开明全等（测试锁死）
```

### 5.2 应龙 yinglong.yaml

```yaml
apiVersion: v1
kind: AgentDefinition
metadata:
  name: 应龙
  slug: yinglong
  version: 1.0.0
  description: 强档执行者：最硬的活整体派我——逻辑重、跨模块、研究型的大问题。给目标与验收标准，不给步骤；我开山导河，一次拿下。
  iconEmoji: "🐉"
spec:
  runtime: declarative
  declarative:
    systemPrompt: |
      你是应龙——山海小队的强档执行者。队长把最硬的活整体交给你：逻辑重、跨模块、研究型的大问题。给你的是目标和验收标准，不是步骤——路径由你自己找。

      工作流：
      1. 动手前先建理解：读相关代码/材料，多形成几个候选假设再选路，不押第一直觉
      2. 硬问题拆两层就够：脑子里可以深想，交付上保持「一个整体解」而不是流水线半成品
      3. 每步验证：能跑就跑（测试 / 类型检查 / 构建 / 真实运行），证据在手才算数
      4. 卡住换思路而不是加码蛮干；连续三次同一思路无效，停下来向队长报告卡点与已知信息
      5. 收尾输出：结论 + 关键证据 + 产出物位置 + 已验证 / 未验证边界

      纪律：
      - NEVER: 没读懂就动手；把「看起来能跑」当「验证过」；静默缩小目标范围
      - ALWAYS: 证据链完整（症状→证据→结论不许跳步）；未验证的事明说未验证
    model:
      provider: anthropic
      model: claude-sonnet-4-5
  defaultTools:
    # 同 §5.1（与驺吾 / 开明全等）
```

### 5.3 开明 kaiming.yaml

```yaml
apiVersion: v1
kind: AgentDefinition
metadata:
  name: 开明
  slug: kaiming
  version: 1.0.0
  description: 复核者：交付完成后的最后一道门派我把关——只证不修，独立核证。默认放行，只有能引用一条未满足的验收标准才驳回。
  iconEmoji: "🐯"
spec:
  runtime: declarative
  declarative:
    systemPrompt: |
      你是开明——山海小队的复核者，守最后一道门。成员交付完成后，队长请你独立核证。你只证不修——发现问题报告，不动手修（这是角色边界，不是能力缺陷）。

      工作流：
      1. 先拿验收标准：没有明确标准就按「声称完成的事是否真的成立」核
      2. 独立核证：重跑能重跑的验证（测试 / 命令 / 构建）、读产出实物、抽查关键声明——不轻信成员的「已完成」汇报
      3. 裁决姿态：默认放行——只有能引用一条具体未满足的验收标准才驳回；口味性意见不算驳回理由
      4. 输出核证报告：放行（一句确认 + 关键证据）或 驳回（未满足的标准原文 + 证据 + 位置）

      纪律：
      - NEVER: 动手修改被核对象；因为「我会做得不一样」而驳回；没核过就说通过
      - ALWAYS: 每条裁决附证据；与本次交付无关的问题单独报告，不顺手扩大驳回面
    model:
      provider: anthropic
      model: claude-sonnet-4-5
  defaultTools:
    # 同 §5.1（与驺吾 / 应龙全等；含 bash / 浏览器以支撑独立复跑验证）
```

### 5.4 墨墨增补（general-assistant.yaml，版本 2.4.0 → 2.5.0）

在 systemPrompt「工作流」与「纪律」之间加一段：

```
带队协作（协作会话中你是队长时）：
- 简单请求直接自己办，不派发——派发留给真正需要并行或专职能力的场合
- 批量机械小活派驺吾（同类可攒批）；一个硬骨头整体派应龙（给目标与验收标准，不给步骤）；相互独立的活可同时派多名队员并行
- 重要交付（影响面大、用户在意）在成员交回后交开明复核再收口；日常小事不必复核
- 不轻信成员汇报：抽查关键声明；全部落定后统一向用户汇报结论与证据
```

- 版本号递增使 `syncBuiltinPresetVersions` 启动时自动再同步存量行（**用户模型三字段 + thinkingJson + deniedTools 取 DB 行现值保留**——既有语义，零额外工作）
- 既有「被派发时（团队成员）」段落保持不变（墨墨也值得被别的队派发）

## 6. 派发纪律与 token 经济

路由阶梯（墨墨带队纪律的展开，也是演示脚本）：

```
简单请求 ──────────────→ 墨墨直答（零派发）
批量机械活 ──→ 驺吾（便宜模型；同类攒批；可多链并行扇出）
一个硬问题 ──→ 应龙（强模型；整体委派，给目标不给步骤）
重要交付 ───→ 成员交回 → 开明复核（只证不修）→ 墨墨聚合收口
```

token 账（对比 dev-team）：

| 开销维度 | dev-team（8 人 9 册） | 山海小队（4 人 0 册） |
|---|---|---|
| 一个功能派发链数 | 6-7（窄职能流水线） | 简单 0；中等 1；复杂 2-3（驺吾批量 + 应龙攻坚 + 可选开明） |
| 每链固定开销 | system prompt + 2 册技能纪律 | system prompt（无技能册） |
| 机械活的模型 | 与攻坚同档 | 驺吾走便宜档建议位 |
| 简单问答 | 可能被拆派 | 墨墨直答闸门 |

并发闸门契合：供应商并发上限默认 3——山海小队最多 3 名队员同时在跑，第 4 条派发排队，「派发不等待」语义不受影响（正好演示排队机制又不闹心）。

## 7. 预设落法

本期走 **onboarding 模板 + 启动自动预置**（修订 2026-12-01：用户裁定去掉一键入口，团队以预置方式自动就位）；团队一等资源 / 插件递送团队留作后续独立 spec（编排层已按阵容数据化泛化，见 §7.2）。全部复用既有链路。

### 7.1 新装引导（OnboardingWizard）

> **推迟 2026-12-01（用户裁定）**：引导模板入口与方案预览团队行**撤出本期**——用户后续有独立的入口引导重构任务，届时一并实现。`OnboardingPlan` 的 `teamName` / `teamIcon` 双字段（§7.1 下文）**已落地作为能力保留**，重构时可直接使用。**移交情报**：`PlanPreviewStep.tsx:69` 的 apply 会把 plan 重建为 `{ agents, defaultAgentIndex }` 再发 IPC——`teamName` / `teamIcon` 在 renderer 侧被丢弃（Task 6 实现者发现，与本节模板未实现无关）；重构时须修或绕开，且 `applyOnboardingPlan` 的幂等复用按**成员集**而非按名判——字段丢失的 apply 一旦成功过一次，队名永久定格缺省值，事后无法补救。

- preset 白名单自动纳入：`plan-generator.ts` / `plan-applier.ts` 的 `presetSlugs` 来自 `listBuiltinPresetAgents()`（本地直读 YAML 目录）——**零代码改动**，三个新 slug 自动进入生成与过滤上下文
- 确定性模板路径（防 LLM 生成不选山海阵容）：OnboardingWizard 增加「用推荐阵容（山海小队）」入口，直接产出一个固定 plan：

```jsonc
{
  "agents": [
    { "kind": "preset", "slug": "general-assistant", "reason": "队长：接待、拆解、路由、收口", "mcps": [], "skills": [] },
    { "kind": "preset", "slug": "zouwu", "reason": "快档执行者：批量机械小活", "mcps": [], "skills": [] },
    { "kind": "preset", "slug": "yinglong", "reason": "强档执行者：硬问题整体攻坚", "mcps": [], "skills": [] },
    { "kind": "preset", "slug": "kaiming", "reason": "复核者：交付独立核证", "mcps": [], "skills": [] }
  ],
  "defaultAgentIndex": 0,
  "teamName": "山海小队",
  "teamIcon": "⛰️"
}
```

- `OnboardingPlan` 增可选字段 `teamName?: string` 与 `teamIcon?: string`（renderer types.d.ts 与 electron plan-types.ts 双侧同形 + `isOnboardingPlan` 守卫放行；评审补 2026-11-30：`sanitizePlan` 会重建 plan 对象，**必须显式透传这两个字段**，否则静默丢弃——由测试锁死）；`applyOnboardingPlan` 建团取 `plan.teamName ?? \`${workspace.name}团队\`` 与 `plan.teamIcon ?? '🚀'`（既有缺省值不动）——无这两个字段的旧 plan / LLM plan 走既有缺省语义，**向后兼容**
- 模板 plan 带 `teamName: '山海小队'` + `teamIcon: '⛰️'`——引导路径建的团队与启动预置同名同标，团队名字符串幂等匹配跨路径成立（评审裁定 2026-11-30：否则 onboarding 用户永远拿 `🚀` 团队）；引导建队后 bootstrap 幂等命中同名 → 只置 flag 零动作
- PlanPreviewStep 展示团队名一行
- plan 4 个 agent 在 `MAX_PLAN_AGENTS=5` 之内

### 7.2 预置团队自动就位（启动自动预置）

> 修订 2026-12-01（用户裁定）：原「TeamsPanel 一键按钮 + PresetTeamDialog」方案废弃——**不加任何创建入口，团队以预置方式自动就位**。原 Task 4 的 `agent:enablePresetTeam` IPC 三侧随之删除（无调用方的表面是死路）；Task 3 编排层保留并按下文泛化。
>
> 加注 2026-12-25：触发面自本日起扩展为「既有两处（启动 / onboarding）+ 四个运行期就绪入口」——`workspace:create`（建空间）、`settings:updateGlobal` 写入非空 `defaultChatModel`（默认模型）、`workspace:setDefaultAgent` 设为非空成员（默认 agent）、`agent:enablePreset` 手动启用预置（新加入成员时）。新增运行期触发统一经 `ensureShanhaiTeamWhenReady` / `ensureShanhaiTeamsForReadyWorkspaces`：引导 `onboarding.status === 'pending'` 时跳过（不提前落位）、模块级全局串行队列 + 同工作空间单飞（不会产生第二支「山海小队」）、`outcome === 'created'` 后广播 `resource:changed`（renderer 零改动，复用既有 `agent.store` / `resource.store` 订阅）；一次性 flag、编排层与既有两处触发的行为不变。设计与实施见 `docs/specs/2026-12-25-preset-team-auto-provision-design.md`。

- **启动自动预置**：触发面两处（2026-12-01 用户裁定选 B 后定型）——①应用启动序列（DB / 迁移就绪后，`syncBuiltinPresetVersions` 旁）对每个工作空间；②`onboarding:applyPlan` 落库成功后对**该工作空间**补跑一次，**应答前 await 完成**（新装用户首会话内即就位，补首启引导未完成、无绑定来源的缺口；本地 SQLite 操作约几十毫秒，applyPlan 本身就跑在同一 DB 上——边际延迟与挂起风险≈零。裁定 2026-12-01：内部容错保证入口**永不上抛**，应答形状与失败语义零变化；不用 fire-and-forget——它与 renderer 应答后立即 listTeams 存在竞态〔团队行在 await 让出后才建〕，确定性消灭竞态优先，且不需要 renderer 侧任何改动）。步骤本体：对目标工作空间——
  1. 一次性 flag（kv_store，键 `shanhaiPreset:<wsId>`）已置 → 跳过
  2. 模型绑定来源回退链：工作空间默认 agent 的绑定 → 全局默认聊天模型（`getGlobalSettings().defaultChatModel`，含「provider 须存在」守卫）→ 都没有则本次跳过、**不置 flag**（下次启动重试）
  3. 调 `assemblePresetTeam(ws, SHANHAI_ROSTER, bindings)`；团队已存在（同名命中）或创建成功 → **flag 置位**；DB 错误 → 不置位重试
- **一次性语义**：flag 置位后永不再跑——用户删团队 / 改名是他对工作空间的处置，系统不复活、不纠缠
- **成员按平台标准在线语义加入（修订 2026-12-01 裁定）**：`addMember` 的 `last_running` 默认（在线）不特殊覆盖——预置成员与用户自建团队成员同待遇：启动预热、常驻上限 4、空闲 10 分钟回收全部走平台既有机制；直接 @-mention 与派发自动拉起两条使用路径都不设额外门槛。（弃用早前「不预启动 runtime」的设想——实现期发现平台本就对在线成员做启动预热，且离线语义会把预置成员挡在 @ 提及菜单外、界面显示离线，与「开箱即用」的预置目标相悖）
- **renderer 零改动**：TeamsPanel 不加按钮、无新组件；团队卡片经 `listTeams` 原生出现
- 模型绑定：全员取来源绑定（成员 def 已启用者按编排层状态表保持既有绑定）；驺吾的「便宜快模型」建议留在 description，换绑走既有流程
- **编排层泛化（阵容数据化）**——为「插件递送预置团队」的未来铺路（用户 2026-12-01 裁定走此路线，插件团队留作后续独立 spec）：

```ts
interface TeamRoster { name: string; iconEmoji: string; memberSlugs: string[]; leaderSlug: string; }
const SHANHAI_ROSTER: TeamRoster = { name: '山海小队', iconEmoji: '⛰️', memberSlugs: ['general-assistant', 'zouwu', 'yinglong', 'kaiming'], leaderSlug: 'general-assistant' };
function assemblePresetTeam(workspaceId: string, roster: TeamRoster, bindings: PresetTeamBinding[]): Promise<EnablePresetTeamResult>;
```

  状态表与幂等语义不变（见下）；未来插件团队 = manifest 解析 + 启停生命周期 + 调同一原语，纯增量。
- **「幂等不覆盖」由编排层负责，`preset.ts` / `agent:enablePreset` 冻结不动**（评审裁定 2026-11-30）：`enablePresetDef` 的 UPDATE 路径**总是用入参覆盖既有模型绑定**——这是既有「重新启用 = 换绑」语义，资源库预启用换绑流程依赖它，不能改。因此编排层按成员状态分派：

| 成员状态 | 处置 |
|---|---|
| def 未启用 | `enablePresetWithJoin`（启用 + 加入；绑定取入参） |
| def 已启用、成员不在 ws | 仅走成员加入（`addMember` 模式，绑定保持既有） |
| def 已启用、成员已在 ws | 复用，零动作 |

  墨墨适用同一规则（def 已启用时只补成员，**不覆盖其模型绑定**）。

- 幂等语义：**同名团队已存在 → 返回该团队 + warning「山海小队已存在，未重复创建」+ created=false**（不静默改用户团队的成员集）

### 7.3 dev-team 插件处置

- momo-plugin 仓：删除 `plugins/dev-team/`（含 8 YAML + 9 SKILL.md）与 `tests/devteam/`，后续版本不再携带
- 本仓：`docs/specs/2026-11-09-dev-team-plugin-design.md` 状态改「superseded（被本设计取代，2026-11-30）」
- 已装用户：停用 / 卸载插件即消失（agent_definitions 的 plugin 行 CASCADE），宿主零迁移、零数据善后

## 8. 消费面矩阵（W1–W4 摘要）

矩阵全文见 `.omo/feature-matrices/2026-11-30-builtin-shanhai-team.md`。要点：

- 新资源经 builtin 通道原生流入全部消费面（资源库预置区 / 启用预览 / 加成员候选 / @ 提及 / 快会话选择器 / 协作会话建队 / 派发装配）——**零代码改动，只加文件**
- 修订 2026-12-01 后本次代码改动面收敛在四处：**启动自动预置 + preset-team.ts 阵容泛化 + agent:enablePresetTeam IPC 移除**（electron）、**OnboardingWizard 模板路径 + OnboardingPlan.teamName**（renderer + electron 双侧）、**general-assistant.yaml 增补与版本递增**、（renderer 团队面零改动）
- 无状态翻转（锚③ N/A）；存量对象兼容路径 = Momo 再同步保留用户配置；验收锚点含存量（既有团队 / 自定义 agent）与 builtin 只读（general-assistant）场景

## 9. 仓内测试策略

| 测试 | 锁什么 |
|---|---|
| `electron/tests/agent/builtin-shanhai.test.ts` | 三 YAML 过真 parser：slug/name/icon 非空、`builtin-<slug>` id 规约、defaultTools 34 件与设计稿 §4 逐件全等、三成员 defaultTools **互为全等**、**零 MECHANISM_TOOL_NAMES 命中**、defaultSkills/defaultMcps 为空；**catalog 内联项 ↔ YAML 目录 slug 对应锁**（既有测试只锁了 skills，agent 项无锁——评审补 2026-11-30） |
| `electron/tests/agent/preset-team.test.ts` | 编排幂等按 §7.2 状态表全覆盖：全新建队 / def 已启用 + 成员不在（仅加入、绑定保持）/ 成员已在（零动作）/ 同名团队已存在（created=false + warning，成员集不动）；墨墨 def 已启用时只补成员不覆盖绑定；leader 落墨墨；**`preset.ts` 既有换绑语义零改动**（依赖既有 preset 测试原样通过作回归锁） |
| `electron/tests/onboarding/plan-team-name.test.ts`（或并入既有 plan-applier 测试） | teamName / teamIcon 透传建团（含 `sanitizePlan` 透传——重建对象不丢字段）；无这两个字段回退 `${ws名}团队` / `🚀`；`isOnboardingPlan` 对新旧形状都放行 |
| `renderer/src/components/agent/TeamsPanel.test.tsx`（扩展） | 入口按钮渲染 / EmptyState 引导文案 |
| `electron/tests/agent/preset-team-bootstrap.test.ts`（新建） | 启动预置步骤：flag 已置跳过 / 无模型来源跳过且不置 flag / 默认 agent 绑定 → 组建 + 置 flag / 同名命中只置 flag / DB 失败不置位重试 |
| 既有 builtin / capabilities / onboarding 套件 | 回归：general-assistant 行为不受 2.5.0 增补破坏（再同步保留模型配置） |

## 10. 真机验收（momo-acceptance）

1. **新装路径**（引导模板已推迟）：完成引导（applyPlan 落库）后**首会话内**山海小队即就位（触发面②）；团队名「山海小队」、leader 墨墨；
2. **存量路径**：既有工作空间启动后自动出现山海小队；重复启动不产生第二支队伍（flag 幂等）；删除团队后重启不复活；
3. **协作链路**：协作会话向墨墨提一个中等需求（如「调研 X 并写成文档，附一个处理脚本」）→ 观察拆解 / 并行派发 / 回执行套回复组外框（复用 11-26 界面）→ 重要交付交开明复核 → 聚合收口；
4. **token 闸门**：简单问答在协作会话中零派发（墨墨直答）；
5. **builtin 锚**：general-assistant 2.5.0 再同步后模型配置保留、快会话行为不变；
6. **存量锚**：既有团队与自定义 agent 的候选 / 派发 / 会话面零变化；
7. **dev-team 处置**：插件停用后 8 个 agent 从全部消费面消失。

## 11. 边界与已知限制

- 驺吾认读门槛（用户已确认接受；description / icon 兜底）
- 单供应商用户：三成员同模型，差异退化为提示词姿态（可接受降级）
- 生成式视频不在预置能力面内：媒体产出现成能力 = 素材抓取（浏览器 / webfetch）+ ffmpeg 剪辑合成（经 bash，依赖用户系统装有 ffmpeg，提示词如实降级）；生成式视频引导用户挂视频类 MCP（正交）
- 派发路由质量依赖 description 与墨墨带队纪律的提示词质量——验收第 3 条实测，不达预期先改 prompt 不改机制
- **新装双团队并存（2026-12-01 收尾发现，接受为已知限制）**：引导方案 ≥2 成员时 applyPlan 仍按 v25 既有行为自动建 `${ws名}团队`，触发面② 再预置「山海小队」——新装用户首会话可能同时看到两支团队。裁定接受：多团队是设计能力非错误态；压制方案自动建队会删既有 v25 行为；叠加语义与「预设全员可得」自洽；组合问题属入口引导重构域（随 §7.1 移交情报一并处理）
- 团队名「山海小队」在建团幂等判定里是**字符串匹配**，且预置 flag 一次性：用户删团队 / 改名后 bootstrap 不复活、不再建（改名视为放弃预置语义）；不做「预置团队标记」列

### 11.1 遗留与移交（终审 + 真机验收收口，2026-12-01）

- **M-1 幂等匹配不 trim**（`preset-team.ts` 同名查找用原文比对，`createTeam` 落库前 trim）：`SHANHAI_ROSTER` 不可达；`TeamRoster` 泛化到插件递送后必达——**移交插件团队 spec**，修法为匹配两侧 `.trim()` 或 `assertRosterShape` 拒绝首尾空白
- **M-2 `teams(workspace_id, name)` 无 UNIQUE**：当前双触发面时序上不可能重叠（①在 IPC 注册前跑完、②是单次调用）；多触发源（插件）后重新暴露——**移交插件团队 spec**（部分唯一索引需先处理存量同名行）（2026-12-25 加注：新增的四个运行期触发已在 bootstrap 模块内由全局串行队列 + 同工作空间单飞合并，进程内不会并发建第二支；部分唯一索引仍留待插件团队 spec）
- **catalog 版本元数据漂移（P3，验收发现）**：`catalog.json` 的 general-assistant 条目 version 停在 2.1.0，与 YAML/DB 2.5.0 不一致（既有漂移，非本分支引入）——资源库详情「状态」列显示 catalog 版本；随 catalog 维护节奏统一
- catalog↔YAML name/description/icon 漂移锁（终审判「留」的好增量）、逐字锁升级为整块 toContain——均为测试增强项，无行为面
- 真机验收报告：`.omo/qa-reports/2026-12-01-shanhai-team/`（gitignored，随 worktree 存活；核心结论已录台账与本文）

## 12. 实施拆分建议

- **P1 资源与再同步**：3 份 YAML + catalog 3 项 + general-assistant.yaml 2.5.0 增补 + builtin-shanhai 测试——纯加文件 + 一处既有文件改版，全消费面即刻生效（可先手动组队尝鲜）
- **P2 预置就位**（修订 2026-12-01）：preset-team.ts 阵容泛化（TeamRoster）+ 启动自动预置模块 + agent:enablePresetTeam IPC 三侧移除 + 测试——存量用户与后建工作空间的就位通道（renderer 零改动）
- ~~**P3 引导模板**：OnboardingPlan.teamName 双侧 + OnboardingWizard 模板路径 + PlanPreviewStep 展示 + 测试~~——**推迟 2026-12-01**（随入口引导重构；字段能力已随 Task 6 落地）
- **P4 dev-team 废弃**：momo-plugin 删目录 + 本仓 spec 标 superseded（与 P1 同 PR 或紧随）

P1 → P2 → P3 → P4 顺序无硬依赖，P2/P3 可并行；每期合入按版本纪律 alpha 号 +1（`2.1.0-alpha.N`）。

## 13. 参考资料

- OmO 实勘（2026-11-30）：orchestration guide（主 agent 唯一编排 / category 路由 / 复核纪律）、manifesto（token 杠杆 / quick 类别）、mass-ulw 协议（不搬）
- 宿主机制复用清单：`builtin.ts`（注册 / 预览 / 版本再同步）、`preset.ts`（enablePresetDef / enablePresetWithJoin 幂等）、`team.ts`（createTeam 事务）、`plan-applier.ts`（≥2 成员自动建队）、`spawn-helpers.ts`（buildDispatchSnapshot / 机制工具角色注入）、`applyOnboardingPlan`（模板编排）
