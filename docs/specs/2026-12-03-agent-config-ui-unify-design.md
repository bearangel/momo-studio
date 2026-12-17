# 2026-12-03 智能体配置界面统一（分组目录 + 名牌）设计

> 状态：**已批准**——用户 2026-12-03 看预览选定方向（B 分组目录 / 取消向导 / 详情只列已启用 / 成员编辑一起做），对定稿预览 rev2「整体没有问题，开始」。独立评审（builder check）后的裁定见附录 B。
> 范围：纯 renderer 展示层重组；主进程仅有一处加法式改动——`tools:getCatalog` 载荷增加只读 `mechanismTools` 名单、`previewBuiltinPreset` 过滤机制工具（R-P33 / R-P36，依据 AGENTS.md 红线「协作机制工具不进用户工具清单」）；数据库、能力合并、spawn 与其余 IPC 不改。
> 文中「用户裁定」= 用户明确决定；「设计者裁定」= 设计者替用户决定，用户可否决（汇总见附录 A）。
> 预览（`.omo` 已 gitignored，不入库）：第一版 `2026-12-03-agent-config-ui.html`（选型用，含现状 before / A / B / U1 / U2）；定稿 `2026-12-03-agent-config-ui-b-rev2.html`（**落码合同**，含定值清单）。消费面矩阵：`.omo/feature-matrices/2026-12-03-agent-config-ui.md`。
>
> **实施期修订**：执行中的裁定逐条记在台账 `.superpowers/sdd/2026-12-03-agent-config-ui-unify/progress.md`，编号 **R-P1–R-P36**（与本文附录 A / B 的 U1–U5、R1–R25 并列，后续读者以台账为准查裁定理由）。与正文原本口径不同的几处已就地更正：R24 面板 `flex: 0 1 628px`（R-P15）+ 内层网格 `grid-rows-[minmax(0,1fr)]`（R-P16）、§8 分组行组头→名牌 12px（R-P20 更正）、§3.6 详情卡按源失败分级与插件组口径（R-P29 / R-P30 / R-P31）、§3.6 伴随工具按行折叠（R-P34）、§3.4.4 fork 高亮口径（D3）、IPC `tools:getCatalog` 载荷与机制工具名单（R-P33 / R-P36）。

## 0. 一句话

把智能体的**新建 / 编辑 / 配置预置 / 成员编辑**收成一个 1000px 双栏弹窗（设计时 840，2026-12-03 验收反馈后调宽，附录 C）——左栏基本信息固定不滚，右栏「分组目录 + 名牌」只显示当前组，永不整页滚动；工具 / MCP / 技能都是中文名牌；详情面板改成只列已启用的分区卡片；取消 4 步向导。

## 1. 问题

用户反馈三条 + 核查中发现的第四条：

1. **详情潦草**：`ResourceDetail.tsx` 把 model / tools / mcps / skills / systemPrompt 拼成一段 YAML 文本塞进 `<pre>`，工具直接用英文 ref，底下裸露一行 System Prompt Hash。工具目录其实早有中文名（`ToolCatalogEntry.displayName`，2026-10-12 中文化），详情页没接。
2. **编辑割裂**：`DefinitionEditor`（560px 单列）里，工具有折叠分组，MCP / 技能是裸 checkbox 竖排，还带 `[custom]` `[builtin]` 原始枚举；页签文案「工具 / MCP / Skill」中英混排。
3. **滚动**：`Dialog` 的 body 整体 `overflow-auto`。实测编辑弹窗高 **1573px**（可视上限 840，只看得到 53%）——名称、提示词、模型、工具、保存按钮全在一条滚动条里。
4. **第三、第四种壳**（用户未点名，核查发现）：新建是 4 步向导（520px，能力步第三套样式，1069px）；预置智能体的「配置」开的是 `EnablePresetDialog`（448px，只有模型，看不到能力）；成员编辑复用旧的 `CapabilityTabs`。`DefinitionEditor` 的 `configure` 模式是死代码（零调用点）。

## 2. 用户的决定（已确认）

| # | 决定 | 理由（用户原话要点） |
|---|---|---|
| U1 | **B · 分组目录 + 名牌**（否决 A 分组名牌墙） | 「以后工具多了 A 方案也是一屏放不下」 |
| U2 | **取消向导**，新建走同一个双栏弹窗 | — |
| U3 | 详情**只显示已启用**的工具（否决淡显全部） | — |
| U4 | 成员编辑**一起做** | — |
| U5 | **分组名 + 计数作为组头，放在该组名牌的上方一行**（搜索结果；MCP / 技能页签同款——设计者顺势统一，用户可否决） | 2026-12-03 看 rev2 搜索态提出：组名挤在名牌左边不好读 |

## 3. 方案

### 3.1 组件结构（新 / 改 / 删）

| 文件 | 动作 | 职责 |
|---|---|---|
| `renderer/src/components/ui/Dialog.tsx` | 改 | 新增可选 `bodyClassName`（经 `cn()` 合并进 body 容器；`cn` = clsx + tailwind-merge，冲突类后者胜）。其余弹窗零影响 |
| `renderer/src/components/agent/AgentFormDialog.tsx` | 新 | 双栏壳：Dialog(`width=1000`, `bodyClassName`) 内的两栏网格与滚动约定（§3.3）。`AgentConfigDialog` 与 `MemberEditDialog` 共用 |
| `renderer/src/components/agent/CapabilityChip.tsx` | 新 | 名牌：`<label>` 包原生 `<input type=checkbox>`（§3.2.1）。六种态 |
| `renderer/src/components/agent/CapabilityPanel.tsx` | 新 | 能力面板：页签 + 快速填充 + 搜索 + （工具页签）分组目录 / 内容区 / 说明条 + 「分组行」组件（组头在上、名牌在下；搜索结果与 MCP / 技能页签共用）。替代 `CapabilityTabs` + `ToolPickerPanel` |
| `renderer/src/components/agent/tool-category-icons.ts` | 新 | 目录分类名 → lucide 图标映射（查不到回退目录自带的 emoji） |
| `renderer/src/components/agent/AgentConfigDialog.tsx` | 新 | 统一弹窗：`mode: 'create' \| 'edit' \| 'configure'`（+ fork 预填）。替代 `DefinitionEditor`、`AgentCreateWizard`、`EnablePresetDialog` 的编辑模式 |
| `renderer/src/components/agent/MemberEditDialog.tsx` | 改 | 换 `AgentFormDialog` 壳 + `CapabilityPanel`（override 模式 + 例外标记）；保存链与待重启提示不变 |
| `renderer/src/components/agent/EnablePresetDialog.tsx` | 改 | 只保留启用模式（删除 `def` 入参与编辑分支） |
| `renderer/src/components/resource-library/AgentCapabilityCard.tsx` | 新 | 详情里的能力卡：模型卡 + 工具分组名牌（只列已启用）+ MCP / 技能名牌 + 提示词预览 + 技术信息折叠行 |
| `renderer/src/components/resource-library/ResourceDetail.tsx` | 改 | agent 分支（custom / builtin）改渲染 `AgentCapabilityCard`；删除 YAML 预览与裸哈希；其余类型分支不动 |
| `renderer/src/components/agent/MembersPanel.tsx`、`resource-library/ResourceLibraryView.tsx` | 改 | 入口接线（§3.4.5） |
| `renderer/src/lib/capability-helpers.ts` | 改 | 仅新增纯函数 `deriveOverrideMarkers`（§3.5） |
| `DefinitionEditor.tsx`、`AgentCreateWizard.tsx`、`CapabilityTabs.tsx`、`ToolPickerPanel.tsx` | 删 | 连同各自测试；行为锁按 §8 迁移 |

### 3.2 能力面板（`CapabilityPanel`）

Props 是 `CapabilityTabs` 的超集，语义不变：

```ts
interface CapabilityPanelProps {
  mode: 'edit' | 'override' | 'readonly';
  value: Capabilities;                 // 绝对最终值 { tools, mcps, skills }
  onChange: (next: Capabilities) => void;
  workspaceId?: string;                // MCP / 技能候选池的工作空间上下文
  pluginTools?: PluginToolInfo[];      // 插件工具候选池（缺省不渲染插件分组）
  pluginChecked?: string[];            // 插件工具勾选全名集（受控，语义归调用方）
  onPluginToggle?: (changed: string, on: boolean) => void; // changed = 精确名或 plugin:<id>/*
  quickFill?: boolean;                 // 快速填充行（新建与编辑传 true）
  markers?: { added: ReadonlySet<string>; removed: ReadonlySet<string> }; // override 模式的例外标记（调用方经 deriveOverrideMarkers 算好传入）
}
```

#### 3.2.1 名牌（`CapabilityChip`）

DOM 形状沿用现有勾选行：`<label class="chip"><input type="checkbox" aria-label="读取文件（read_file）" /><span class="box">…</span><span>读取文件</span>[⚠][+]</label>`——原生 checkbox 视觉隐藏但保留在无障碍树里，`getByRole('checkbox', { name })` 与 `fireEvent.click` 照常可用，现有按名字取 checkbox 的测试只换布局查询、不换语义。

| 态 | 样式（token） |
|---|---|
| 未选 | 边 `border-strong`、字 `text-secondary`、透明底 |
| 已选 | 边 `border-accent-300`、底 `bg-surface-active`、字 `text-accent-600 dark:text-accent-300`；勾选框 12px 填 `bg-accent-500` + 白勾 |
| 高危 | 尾部 lucide `TriangleAlert` 12px `text-status-warning`；`title` = 风险说明 |
| 追加（override） | 右上 12px 圆形 `bg-accent-500` 白色「+」 |
| 已移除（override） | 虚线边、`text-tertiary`、未选 |
| 只读 | 无勾选框、底 `bg-surface-2`、`text-primary`；`title` =「中文名 · 英文名」 |

尺寸两档：编辑面板 28px 高 / 13px 字；详情卡 22px / 12px。名牌的 `title` 统一为「中文名（英文名）· 风险 · 伴随」。

#### 3.2.2 工具页签 = 分组目录 + 内容区 + 说明条

- **目录**（`role="tablist"`，纵向）：条目 = 内置分类（按目录 `categories` 顺序）+ 每个插件一条（lucide `Puzzle` + 插件名 +「插件」徽标）。每条右侧计数「已启用 / 总数」，**按行计**（伴随工具不单列，见下）。选中态 `bg-surface-active` + 强调色文字。键盘：↑ ↓ ← → 在条目间移动并选中（WAI-ARIA tabs 自动激活）。
- **初始选中**：第一个有已启用工具的分组；都没有则第一组。弹窗生命周期内记住用户选中的组。
- **内容区**（`role="tabpanel"`）：头行 = 三态全选框（`aria-label` 沿用「启用 文件 全类工具」/「启用插件 X 全部工具」）+ 分类图标 + 组名 +「N 个工具 · 已启用 M」；下面是该组名牌，换行排布。
- **说明条**（内容区底部常驻）：分类图标 + 中文名 + 英文名（等宽右对齐）+ 说明 + 风险行 + 伴随行。显示「当前聚焦的名牌」：默认 = 本组第一个已启用的名牌（没有则第一个）；名牌 `pointerenter` / `focus` 时切换；移开后保持不闪。切换分组时重置为该组默认。2026-12-08 补充：说明条比可用高度还高时收进可用高度、只有说明正文内滚，名牌区保底一行；放得下时布局不变——见 `2026-12-07-bash-background-tasks-design.md` 附录 C16。
- **伴随工具**（沿用 `ToolPickerPanel` 的 `ROW_COMPANIONS`）：`create_task` 行代表 `create_task` + `list_delegation_targets`，勾 / 取消 / 计数 / 搜索字段都按一行算；说明条多一行「伴随：可派发成员（list_delegation_targets）——建任务时要能列出可指派的对象」。
- **插件分组**：勾选集 = `pluginChecked`，变化经 `onPluginToggle`（精确名或 `plugin:<id>/*` 组模式，与现状一致）；说明条显示 `description`。
- **未识别引用**：`value.tools` 里不在目录、也不是伴随工具、也不是机制工具的名字（历史数据、已下线工具）不渲染名牌、保存时原样保留（现状如此）；`plugin:` 前缀的引用归插件分组；机制工具（`catalog.mechanismTools`，R-P33）由平台按角色注入，不出现、不计数、不提示。目录下方一行 11.5px 提示「另有 N 个未识别的工具引用（保存时保留原样）」，`title` 列出名字。
- **插件工具的显示口径（定义级：新建 / 编辑 / 配置预置）**：勾选 = 定义**未禁用**（黑名单视图：`!deniedMatch(fullName, deniedTools)`，与现状 `DefinitionEditor` 一致）。新建定义的 `deniedTools` 初始为空，所以插件分组初始全部显示为勾选；取消勾选写入禁用模式串（`computeDeniedTools`）。工作空间分配决定的运行时授权不在这个弹窗里显示。
- **快速填充**只替换目录内的内置工具部分；未识别引用与 `plugin:` 引用原样保留。
- **只读模式**：不渲染勾选框与全选框，只列已启用的名牌；组内 0 个启用时内容区显示「未启用任何工具」；目录计数照常。

#### 3.2.3 MCP / 技能页签 = 来源分组行（设计者裁定 R1）

条目少，不设目录。按来源分组，**每组一行组头在上、名牌在下**（组头 = 三态全选框 + 图标 + 中文组名 + 计数「已启用 / 总数」；组间距 12；用户裁定 U5），顺序：自定义 → 系统预置 → 插件 → 网络资源（`marketplace` / `smithery` / `hub`）。名牌 = `name`，`title` =「名称（slug）· 来源」。空态文案沿用现状（「尚未注册任何 MCP（去 Marketplace → + 添加 MCP）」「尚未安装任何 Skill」→ 改「技能」）。说明条 = 名称 · slug · `description` · 来源。来源分组与图标：

| `source` | 组名 | 图标 |
|---|---|---|
| `custom` | 自定义 | `Wrench` |
| `builtin` | 系统预置 | `Package` |
| `plugin` | 插件 | `Puzzle` |
| `marketplace` / `smithery` / `hub` | 网络资源 | `ExternalLink` |

候选池口径不变：`ipc.resource.list({ type, workspaceId })` 过滤 `installed && !pluginDisabled`。

#### 3.2.4 搜索

- 工具页签：命中字段 = 中文名、英文名、伴随工具的中英文名、组名（组名命中 = 整组）、插件名 / 插件 id。搜索中：目录只留有命中的分组，顶部多一条「全部结果 N/M」（默认选中）；内容区按组列出全部命中——**每组一行组头在上（三态全选框 + 图标 + 组名 + 计数）、命中名牌在下**，与 §3.2.3 同一个「分组行」组件（用户裁定 U5）；点目录某组 = 只看该组命中；清空搜索 = 回到之前选中的组。搜索框显示关键字。
- MCP / 技能页签：按名称、slug 过滤，组内空则隐藏该组。
- 匹配算法沿用 `matchesQuery`（大小写不敏感子串）。不再做命中片段高亮（结果已过滤，高亮无信息量——设计者裁定）。

#### 3.2.5 快速填充（新建与编辑，设计者裁定 R2）

页签下方一行三个名牌：「标准 · N 个」（= 目录 `safeMinimum`）、「全部 · N 个」（= `allTools`）、「清空」。只作用于内置工具（插件授权语义独立，与现状的「全选 / 清空 / 安全最小集」一致）。当前（目录内内置工具的）勾选恰好等于某一档时该档实线强调，否则虚线。configure（只读）与成员编辑（相对默认）不显示。

#### 3.2.6 页签头

`Segmented` 原子件（高 28 / 字号 13）+ 已选计数：「工具 23」「MCP 2」「技能 3」（原「Skill」改「技能」）。计数口径沿用现状：工具 = 已选内置 + 已选插件，页签上只显示已选数；目录条目显示「已启用 / 总数」。

#### 3.2.7 加载 / 错误态

目录加载中「工具目录加载中…」、失败「工具目录加载失败：…」（现状文案）；MCP / 技能候选拉取失败 → 行内一行错误（现状无 catch，本次补上，不重试不阻塞）。

### 3.3 弹窗壳与滚动（`AgentFormDialog`）

- `Dialog` `width={1000}`（设计时 840；容器带 `max-w-[calc(100vw-2rem)]`，视口窄于 1032px 时弹窗随之收窄、两侧恒留 1rem——附录 C R-C2）。`bodyClassName="flex flex-col overflow-hidden min-h-0"`——body 不再整体滚动。
- 两栏容器：`flex-1 min-h-0 grid grid-cols-[264px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-5`。**用 flex 收缩而不是 `h-full`**：Dialog 的高度来自 `max-h`（不定高），百分比高度解析不到会让内层不滚而被裁掉；`grid-rows-[minmax(0,1fr)]` 让行高受容器高度约束，不被内容撑开。
- 左栏、目录、名牌区各自 `min-h-0 overflow-y-auto`：内容超过可视上限时**只有所在区域滚动**；窗口矮于约 700px（如最小高 600）时三区各自内滚、互不拖累。
- 右栏面板 `flex: 1 1 628px; min-height: 0`（628 = 15 个目录条目时的实测高度；`shrink` 不是 `shrink-0`——矮窗口面板要能随可用高度收缩，裁定 R-P15；`grow` 不是 `grow-0`——两栏网格的行高取两栏中较高者，左栏被长描述撑高时面板要跟着长到行高，否则底边不齐〔2026-12-03 验收反馈，实测差 115px，附录 C R-C1〕）：**面板永不随自身内容增高**——切页签 / 搜索不跳高（搜索 433 / MCP 467 / 技能 547 都保持 628）；目录超过约 15 条时目录区内滚、名牌超过约 12 行时名牌区内滚；矮窗口里面板随可用高度收缩（所以不能用 `min-height`——`min-height` 会压过 Dialog 的 `max-height`，把面板底部裁掉）。面板内层网格（目录 | 内容）显式写 `grid-rows-[minmax(0,1fr)]`，行高受面板高度约束（裁定 R-P16；与 §3.3 外层网格同款防线）。（评审后裁定 R24，执行时修订）
- 页脚固定（取消 / 保存）。新建时页脚左侧：提示「创建后自动加入「{工作空间名}」」+ `Checkbox`「设为默认会话智能体」+ 已有默认时的警示「将替换现有默认」。
- 实测（真实渲染，上限 840）：编辑 772px、配置预置 795px、新建 760px、成员编辑 750px；高度由目录行数决定，与当前分组无关。

### 3.4 统一弹窗（`AgentConfigDialog`）

```ts
type AgentConfigDialogProps =
  | { mode: 'create'; source: 'agentView' | 'library'; seed?: BuiltinPresetPreview; onClose; onSuccess? }
  | { mode: 'edit'; def: AgentDefinition; onClose }
  | { mode: 'configure'; def: AgentDefinition; onClose };
```

#### 3.4.1 左栏字段 × 模式

| 字段 | create | edit（custom） | configure（非 custom 来源：builtin / marketplace / hub / smithery / plugin） |
|---|---|---|---|
| 图标 | 可改（`EmojiPicker`，40px 方钮与名称同行） | 可改 | 静态展示 |
| 名称 | 必填 | 可改 | 只读文本 |
| 标识符 | **不显示**，提交时由名称生成（`trim().toLowerCase().replace(/\s+/g, '-')`，同原向导） | 只读 | 只读文本 |
| 描述 | 可选（同原向导） | **可改**（新增——`updateDefinition` 本就支持；现状编辑不暴露） | 只读文本 |
| 模型供应商 / 模型 | 必选（`ProviderModelPicker`） | 同左 | 同左（唯一可改项） |
| 思维模式 | `ThinkingOverrideControl`（模型不支持则隐藏） | 同左 | 同左 |
| 系统提示词 | 必填 | 可改 | 只读 |

#### 3.4.2 右栏能力面板 × 模式

| 模式 | 面板 | 初始值 | 快速填充 |
|---|---|---|---|
| create | `edit` | 工具 = 目录 `safeMinimum`（目录就绪后、用户未改动时灌入一次）；MCP / 技能空。fork：工具 / MCP / 技能 = `seed` 全量。**插件分组与编辑同口径**：`pluginTools` 取当前工作空间装配面，`deniedTools` 初始为空 → 插件名牌初始全部勾选（= 未禁用）；提交载荷带 `deniedTools`（原 `DefinitionEditor` 的 create 模式即如此；R19） | 显示 |
| edit | `edit` | `defToCapabilities(def)`；插件经 `deniedTools` 反推（现状） | 显示 |
| configure | `readonly` | `defToCapabilities(def)`；插件分组「已启用」= 定义未禁用（同上口径） | 不显示 |

#### 3.4.3 校验与提交

- create：名称、系统提示词非空 → 供应商 / 模型非空 → **内置**工具非空（只勾插件工具不算；「至少勾选一个工具，或点「标准」快速填充」）。`ipc.agent.createCustom` 载荷同原向导（`scope: 'global'`）。成功后：`agentView` → `addMember(ws.id, def.id)` → 勾了「设为默认」则 `setDefaultAgent` → `loadDefinitions`；`library` → 仅建全局定义。然后 `onSuccess?.()`、`onClose()`。
- edit：名称 / 提示词 / 供应商 / 模型 / 工具非空同现状；`updateDefinition` 载荷 = 现状 + `description`。保存后不提示重启（现状如此，非目标）。
- configure：供应商 / 模型非空；`updateDefinition({ id, modelProviderId, modelName, thinkingJson })`。保存成功即关闭，**不弹「待重启」**——`agent:updateDefinition` 处理器自 2026-12-02 起对在线成员做池内重配置（下一轮生效、不停机，`stoppedInstanceIds` 恒空，`electron/src/main/agent/ipc.handlers.ts:244-292`），`EnablePresetDialog` 编辑模式里的提示已是过时行为且无用例锁定，不迁入（R21）。
- 空工具集守卫保留：空数组会穿透后端 `SAFE_MINIMUM` 兜底、运行时放行全部工具（终审 Finding 1），create / edit 都拦。

#### 3.4.4 fork（「复制为自定义」）

`mode: 'create'` + `seed`：标题「复制为自定义智能体」；名称 = `${seed.name} 副本`、描述 / 图标 / 提示词 = `seed`；能力 = `seed` 全量（不强制选择预设档；若当前勾选恰等于某档则如实高亮，D3）。

定义反查规则（custom：`source === 'custom' && id === item.slug`；builtin：`id === 'builtin-' + slug`，兜底 `slug`；plugin：`id === item.slug`；其余：`slug === item.slug`）抽成纯函数 `findAgentDefForResource(defs, item)`（`renderer/src/lib/agent-def-lookup.ts`），入口接线和详情卡共用，不在两处各写一遍。

#### 3.4.5 入口接线

| 入口 | 现状 | 改后 |
|---|---|---|
| `MembersPanel`「+ 新建智能体」 | `AgentCreateWizard source="agentView"` | `AgentConfigDialog mode="create" source="agentView"` |
| `ResourceLibraryView` 新建 | `AgentCreateWizard`（`initialDef` = fork 种子） | `AgentConfigDialog mode="create" source="library" seed={forkSeed ?? undefined}` |
| 详情「编辑」（custom） | `DefinitionEditor mode="edit"` | `AgentConfigDialog mode="edit"` |
| 详情「配置」/ 行内「配置」（`openPresetDialog` 反查到定义即开编辑模式——覆盖 builtin / marketplace / hub / smithery / plugin 来源） | `EnablePresetDialog def={…}`（编辑模式） | `AgentConfigDialog mode="configure"` |
| 详情「启用」（builtin 未启用） | `EnablePresetDialog`（启用模式） | 不变 |

### 3.5 成员编辑（`MemberEditDialog`）

壳与左栏：`AgentFormDialog`；左栏 = 图标静态 + 名称 / 标识符只读文本 + 提示「模型为全局定义属性…」+ 供应商 / 模型 / 思维模式（可改）+ 系统提示词（只读）。右栏 `CapabilityPanel mode="override"` + `markers`（弹窗调用 `deriveOverrideMarkers` 算好传入；面板自身不做换算；原「默认值提示文案」随之删除，面板不再接收 `defaultValue`）。**就地加注（2026-12-17）**：「模型为全局定义属性…」提示与可改的供应商 / 模型已随 2026-12-15 设计 §9.1 退场——模型区改为「跟随定义 / 单独设置」两态、写成员配置（`ipc.agent.setMemberModel`），不影响别的工作空间的同名智能体。

例外标记由纯函数换算（放 `capability-helpers.ts`，单测）：

```ts
deriveOverrideMarkers(args: {
  value: Capabilities; defaultValue: Capabilities;            // 内置工具 / MCP / 技能
  pluginChecked: string[];                                    // 当前生效授权集
  pluginBaseline: string[];                                    // 无成员覆盖时的授权集（见下）
}): { added: Set<string>; removed: Set<string> }
// pluginBaseline = effectivePluginGranted(def.deniedTools ?? [], EMPTY_PLUGIN_DELTAS, [...wsGranted, ...declaredPluginRefs], fullNames)
```

- 内置工具 / MCP / 技能：按名字比 `value` 与 `defaultValue`——在 value 不在 default = 追加；在 default 不在 value = 已移除。伴随行按宿主名算。
- 插件工具：基线 = `effectivePluginGranted(def.deniedTools, { addedPluginTools: [], removedPluginTools: [] }, wsGranted ∪ declaredPluginRefs, fullNames)`（即「无成员覆盖时的授权集」）；`pluginChecked` 比基线得追加 / 已移除。定义级 `deniedTools` 禁掉的不算「已移除」。
- 面板在目录上方显示一行图例：「无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加」。原三段文字提示（「默认（def + workspace）：… 勾选 = 保留/添加；取消 = 移除」）删除。
- 保存链不变：模型有变 → 先 `updateDefinition` 再 `setMemberDeltas`；`(模型 || deltas 有变) && member.lastRunning` → 待重启提示态（替换整个 body）——**现状行为原样保留**，既有回归锁（`MemberEditDialog.test.tsx`）不改。已知过时分支：`updateDefinition` 已池内重配置，模型变更不再需要重启；`setMemberDeltas` 仍只写库，deltas 变更仍需要。收窄为「仅 deltas 变更」并改写「稍后」文案是后续任务（R22，非目标）。**就地加注（2026-12-17）**：自 2026-12-15 设计（`2026-12-15-member-session-model-override-design.md` §9.1）起，成员编辑的模型区写的是**成员配置**（`ipc.agent.setMemberModel`，先于 `setMemberDeltas`；`null` = 恢复跟随定义），不再调 `updateDefinition`；待重启提示收窄为「仅能力变更」（R22）的模型那一半已随之落地——只改模型不再提示重启；模型 + 能力同时改且成员在线时仍进提示态（文案对模型不准确，留待后续）。

### 3.6 详情卡（`AgentCapabilityCard`，只列已启用）

数据来源：

| 项 | custom | builtin |
|---|---|---|
| 定义 | `findAgentDefForResource(await ipc.agent.list(), item)`（§3.4.5）：custom / marketplace / hub / smithery / plugin 来源命中定义行即走定义口径（R23）；查不到定义 → 不出卡，维持现状（README + 元数据） | `ipc.resource.previewBuiltinPreset(slug)`（`tools` / `mcps` / `skills` / `systemPrompt`） |
| 模型 | 定义行 | 已启用（`agent.list()` 里有 `id === 'builtin-' + slug` 的行）→ 模型卡；否则「未配置（启用时选择）」 |
| 工具中文名 / 分组 | `useToolCatalog()`：按目录 `entries` 归类、按 `categories` 顺序排 | 同左 |
| 插件工具（`plugin:` 前缀） | `usePluginTools(activeWorkspaceId)`：名牌 = `toolName`，组「插件 · {pluginName}」；组员 = 装配清单 − `deniedTools`（R-P30） | 同左 |
| MCP / 技能显示名 | `ipc.resource.list({ type, workspaceId })` 的 slug → `name`；查不到回退 slug | 同左 |

版式（384px 面板，自上而下）：描述 → 状态徽标行（不变）→ **模型**卡（供应商 · 模型 / 思维模式）→ **工具 n / 总数**：每组一行「图标 组名 已启用 / 总数」+ 该组已启用名牌 → **MCP n**、**技能 n** 名牌 → **系统提示词**：默认两行截断 +「展开」切换全文 → **技术信息**折叠行（展开 = 标识符 · 提示词哈希（custom）· 版本 · 上传 / 安装时间）。页脚按钮不变（custom：编辑 / 发布 / 删除；builtin 未启用：启用 / 复制为自定义；builtin 已启用：停用 / 复制为自定义 / 配置 / 已启用标记）。没有 MCP / 技能时该区显示「无」。预置未启用时模型卡为虚线「未配置 · 启用时选择模型」。

取不到中文名 / 显示名的引用：回退显示 ref 本身（仍算已启用，照常列出）。不在目录里的工具 ref 归入末尾「未识别」组（机制工具除外，R-P33）；伴随工具在详情卡也按行折叠、组内计数按行（与面板同口径，R-P34）。

**插件组口径**（R-P30）：组员 = `usePluginTools` 装配清单 − `deniedTools`（`deniedMatch`，支持 `plugin:<id>/*` 组模式）；`defaultTools` 里声明但未装配的 `plugin:` 引用运行时不可用，不算已启用（归「未识别」或忽略）。工具区计数：「已启用 / 总数」的分子 = 目录内已启用内置 + 已启用插件 + 未识别，分母 = 目录内置总数 + 装配插件工具总数 + 未识别数。旧形态（`plugin:` 引用写在 `defaultTools`）仅作 legacy 输入，不再决定展示。

**数据源失败按源分级**（R-P29 / R-P31，取代「任一数据源失败 → 整卡错误行」的一刀切）：

| 失败项 | 表现 |
|---|---|
| 定义行查询（`ipc.agent.list`）/ 预置预览（`previewBuiltinPreset`）/ 工具目录（`useToolCatalog`） | 整卡错误行「能力信息加载失败：…」，不崩面板 |
| MCP / 技能名字查询（`ipc.resource.list`） | 回退显示 slug（名字查询失败 ≠ 卡不可渲染） |
| 插件装配清单（`plugin.listAssembledTools`） | 不渲染插件组（装配未知，不猜），卡片其余部分照常 |

## 4. 不变项（契约）

- IPC 载荷形状：`agent:createCustom`、`agent:updateDefinition`、`agent:setMemberDeltas`、`plugin:listAssembledTools`、`resource:*` 不变；`tools:getCatalog` 由 `ToolCatalogEntry[]` 改为显式 `ToolCatalogPayload { tools: ToolCatalogEntry[]; mechanismTools: string[] }`（R-P33 / R-P36，唯一渲染消费方 `useToolCatalog` 同步；`previewBuiltinPreset` 的 `tools` 同步过滤机制工具）。
- 勾选语义：`value` 是绝对集合；插件工具走 `pluginChecked` / `onPluginToggle`；定义级 `deniedTools` 换算（`computeDeniedTools`）与成员级授权换算（`computePluginToolGrants`）不变。
- 机制工具不进清单（`MECHANISM_TOOL_NAMES`）；面板底部说明行保留。
- `AgentPickerCard`、`TeamCapabilityPicker`、onboarding `ManualAgentStep`、`DanglingRefsCard` 不改（矩阵行 8 / 9 / 12 / 13）。

## 5. 非目标

- 不改任何主进程逻辑、不改能力合并与 spawn、不做数据迁移。
- 不改「启用预设」表单（一次性动作，无能力清单）。
- 不给 `AgentPickerCard` / 团队能力选择器换装（后续可用同一 `CapabilityChip`）。
- 不给成员编辑加「恢复默认」按钮（现状无，预览未画）。
- 不改 edit / configure 模式保存后的生效时机（均不提示重启：前者现状如此，后者是 12-02 之后的真实行为）。
- 不修成员编辑「待重启」提示里已过时的模型分支（R22）。
- 不改库入口页脚文案（沿用原向导：「仅创建全局定义；加入具体工作空间请在「智能体成员」面板点「+ 添加智能体」」）。

## 6. 风险与防线

| 风险 | 防线 |
|---|---|
| 两栏容器用百分比高度 → 右栏不滚被裁 | `AgentFormDialog` 固定写法 `flex-1 min-h-0`；回归锁：600px 高视口下右栏 `scrollHeight > clientHeight` 且左栏不被裁 |
| 原生 checkbox 视觉隐藏后键盘不可达 | 不用 `display:none` / `hidden`，用 `sr-only` 式定位；回归锁：Tab 能落到名牌且 Space 可切换 |
| 删除向导时漏迁行为锁（预填、加入工作空间、设默认、空工具守卫） | §8 迁移清单逐条对应；删一个旧测试文件前先列「用例 → 新位置」表 |
| 伴随工具被当独立工具画出来 | 目录数据只来自 `catalog.categories`，行 = 去掉 `COMPANION_ONLY`；锁：搜「可派发成员」命中「在看板上建任务」且计数不变 |
| override 标记把定义级 `deniedTools` 误判为「已移除」 | 插件基线经 `effectivePluginGranted` 扣除 denied；单测覆盖 |
| 预览定值落码走样 | 按 rev2 §r7 定值清单逐项核对（grep + `getComputedStyle`）后再做明暗截图比对 |
| 暗 / 亮主题翻车（未选名牌边框过淡） | 未选边用 `border-strong`；双主题截图验收 |

## 7. 测试策略

原则（`momo-test-rules`）：**保留每一条行为锁，只换查询方式**；mock 不得简化运行时语义。

新增：`CapabilityChip`、`CapabilityPanel`（目录导航 / 搜索 / 说明条 / 快速填充 / 伴随 / 插件分组 / 只读 / override 标记 / 空态与错误态 / 键盘）、`AgentConfigDialog`（四种模式 × 校验 × 提交载荷 × fork × agentView 加入与设默认）、`AgentCapabilityCard`（custom / builtin 已启用 / builtin 未启用 / 未识别回退 / 技术信息展开）、`Dialog`（`bodyClassName` 合并）、`deriveOverrideMarkers`。

迁移（按文件）：`ToolPickerPanel.test.tsx`（271 行）、`CapabilityTabs.test.tsx`（562）、`DefinitionEditor.test.tsx`（437）、`AgentCreateWizard.test.tsx`（378）、`MemberEditDialog.test.tsx`（614）、`EnablePresetDialog.test.tsx`（编辑模式用例）、`ResourceDetail.test.tsx`（agent 用例：YAML 预览 / 哈希断言改为卡片断言）、`MembersPanel.test.tsx`、`ResourceLibraryView.test.tsx`（标题与入口）。

验收锚点（矩阵 W5）：存量 custom 定义编辑保存；builtin「配置」只读 + 模型保存 + 待重启；builtin 详情卡两态；新建两入口；fork；成员编辑标记与 deltas；搜索；插件分组；600 高视口；P1 定值核对 + 明暗截图。

## 8. 预览定值清单

以 `2026-12-03-agent-config-ui-b-rev2.html` 的「定值清单」一节为准（弹窗 840 / 栏 264 + 516 / 间距 20；面板内边距 12；目录宽 148、项高 28；名牌 28 / 13 / 圆角 4；分组行组头高 28、组头→名牌 12px（R-P20 更正后口径）、组间 12px；说明条 8 / 10；搜索框 30；页脚按钮 36；分类图标 14 / 1.75 及映射表）。2026-12-03 验收反馈修订（附录 C）：弹窗 1000 / 栏 264 + 716、目录宽 280，其余定值不变。实现中发现定值不合理 → 回预览门禁，不得静默改值。

## 9. 工作量

约 7 个任务、2.5–4 天专注工作：T1 Dialog + 壳 + 名牌 + 图标（S）；T2 `CapabilityPanel` 全行为与测试（L）；T3 `AgentConfigDialog` 四模式 + 接线 + 删旧 + 测试迁移（L）；T4 `MemberEditDialog`（M）；T5 `EnablePresetDialog` 收窄 + 接线（S）；T6 详情卡 + `ResourceDetail`（M）；T7 P1 验收（定值核对、明暗截图、600 高视口）+ 矩阵 W5 回填 + `design-system.md` 登记新组件（M）。约 2,300 行旧测试需迁移。合入时按版本号纪律把三处 `package.json` 的 alpha 号 +1。

## 附录 A 裁定

**用户裁定**：U1 选 B；U2 取消向导；U3 详情只列已启用；U4 成员编辑一起做；U5 分组行组头在上。

**设计者裁定**（可否决）：

| # | 裁定 | 说明 |
|---|---|---|
| R1 | B 下 MCP / 技能页签不设目录，用来源分组行（组头在上，U5 同款） | 条目少，目录只会增加点击 |
| R2 | 快速填充行只在新建与编辑显示 | 只读无意义；成员编辑是相对默认，绝对集合填充会抹掉覆盖 |
| R3 | 分类图标用 lucide，目录 emoji 作回退 | 设计系统禁 emoji 图标；目录 emoji 是数据字段 |
| R4 | 伴随工具不单列，说明条多一行伴随说明 | 沿用 `ROW_COMPANIONS` 语义 |
| R5 | 「配置预置」并入统一弹窗的只读模式 | 第一版预览写了「配置预置也是它」，核查发现实际是 `EnablePresetDialog`；并入后预置智能体终于看得见自己的能力 |
| R6 | 成员编辑左栏：名称 / 标识符 / 提示词只读 | 成员编辑不改这些字段，但保留上下文 |
| R7 | 新建页脚：自动加入是既定行为，复选框只管「设为默认」 | 与原向导语义一致（第一版预览把两件事合成一个复选框，是画错） |
| R8 | 编辑模式新增「描述」可改 | 统一后新建有描述、编辑没有会显得缺一块；后端本就支持 |
| R9 | 名牌 = `<label>` 包原生 checkbox | 无障碍与既有测试兼容 |
| R10 | 目录初始选中第一个有已启用工具的分组 | 打开即看到「开了什么」 |
| R11 | 搜索态加「全部结果」条目；组名命中 = 整组 | 否则搜索中目录不可点是坏手感 |
| R12 | 说明条默认显示本组第一个已启用的名牌，悬停切换、移开保持 | 空白说明条显得坏掉 |
| R13 | 只读模式只列已启用 | 与详情 U3 同口径 |
| R14 | 页签「Skill」改「技能」 | 中英混排 |
| R15 | override 只标记例外项，不逐个标「默认」 | 第一版每个名牌都挂紫点，太吵 |
| R16 | 搜索不做命中高亮 | 结果已过滤 |
| R17 | 编辑模式保存后仍不提示重启 | 现状如此，改动生效时机是另一个议题 |
| R18 | 未识别的工具引用保存时原样保留 + 一行提示 | 现状静默保留，至少让人看见 |

## 附录 B 独立评审后的裁定（2026-12-03，builder check）

评审核实文档引用的代码事实基本属实，提出 4 个问题；均由设计者裁定，用户可否决。

| # | 裁定 | 依据 |
|---|---|---|
| R19 | **新建 / 配置预置的插件分组与编辑同口径**：显示 = 定义未禁用；新建初始全部勾选；提交带 `deniedTools`；「内置工具非空」守卫不含插件工具 | 新建-存量对称律；`DefinitionEditor` 的 create 模式本就如此；运行时授权由工作空间分配 ∪ 定义声明决定，不改。rev2 新建帧曾把插件计数画成 0/2，已更正为 2/2 |
| R20 | `deriveOverrideMarkers` 由 `MemberEditDialog` 调用、结果经 `markers` 传入面板；插件基线用 `effectivePluginGranted` 对「无覆盖」求值 | 面板保持纯展示；定义级 `deniedTools` 禁掉的不算「已移除」 |
| R21 | **configure 模式保存后不弹「待重启」** | `agent:updateDefinition` 处理器写库后对在线成员池内重配置（`ipc.handlers.ts:244-292`，2026-12-02 起）；`EnablePresetDialog.test.tsx` 无用例锁该提示 |
| R22 | 成员编辑的待重启提示**原样保留**（含过时的模型分支），收窄条件另立任务 | `MemberEditDialog.test.tsx:318-389` 有回归锁；`setMemberDeltas` 仍只写库（`ipc.handlers.ts:415-417`），deltas 变更确需重启 |
| R23 | 详情卡覆盖**市场 / hub / smithery 已安装**的智能体（查得到定义行即出卡） | 它们正是「配置」入口的对象，配置弹窗里看得见能力、详情里看不见会割裂；矩阵行 7 已同步 |
| R24 | 右栏面板 `flex: 0 1 628px`（`shrink`，不是 `shrink-0`）+ `min-height: 0`（不用 `min-height`），内层网格 `grid-rows-[minmax(0,1fr)]`；切页签 / 搜索不跳高，矮窗口可收缩 | rev2 实测：工具 628 / 搜索 433 / MCP 467 / 技能 547；CSS 里 `min-height` 压过 `max-height`，矮窗口会裁掉面板底部；`shrink-0` 在矮窗口不收缩（实施期 R-P15 / R-P16，2026-12-03 更正） |
| R25 | 详情卡补充状态（插件组、未识别引用、预置已启用 / 未启用、空 MCP「无」）已补进 rev2 第 8 节；**T6 开工前需用户过目**（P1 门禁） | 第一版只画了 custom 一种；`momo-ui-preview-rules` |

## 附录 C 验收后用户反馈修订（2026-12-03 晚）

用户在真机使用中反馈两点：① 资源库 → 智能体 →「配置」弹窗两栏高度不一致；② 工具分类目录太窄，带插件的分组名显示不全，建议把弹窗和目录一起加宽。

### 复现与根因（隔离实例实测，证据 `.omo/qa-reports/2026-12-03-agent-config-dialog-width/`）

- ① 面板根节点原为 `flex: 0 1 628px`（`grow-0`）。两栏网格的行高取两栏中较高者：左栏内容（长描述 / 提示词框）自然高度超过 628 时行被撑高、左栏跟着拉伸，面板却停在 628——底边差 = 行高 − 628。长描述夹具在 1440×900 视口下行高 743、底边差 **115px**；1280×800 下 15px。
- ② 目录列原宽 148px（单条 139px）：扣掉图标、「插件」徽标、计数与内边距后留给名称的约 29px，而「Codegraph 代码图谱」需要 115px（名称取自本机插件清单的真实显示名）。目录里插件组本就只显示名称 + 徽标——带「插件 · 」前缀的是详情卡的分组名。

### 裁定

- **U6（用户）**：弹窗 840 → **1000px**，目录列 148 → **280px**；左栏 264 不变；目录里插件组保持「名称 + 徽标」。预览 `.omo/previews/2026-12-03-agent-config-dialog-width.html`（改前 / 方案 A / 方案 B，明暗并排，底稿是真实弹窗 DOM + App 编译后 CSS），用户选了方案 B 的宽度。
- **R-C1**：面板根节点 `grow-0` → `grow`（`flex: 1 1 628px`）：高度 = max(628, 行高)，两栏底边恒齐平；矮窗口仍靠 `shrink` 收缩（R-P15 不变）。「面板不随**自身**内容增高」（切页签 / 搜索不跳高）不受影响——行高只由左栏内容或 628 基准决定。锁：`CapabilityPanel.test.tsx`「两栏等高」。若错：面板多占左栏撑出的那段高度（内层滚动区变高），无裁切风险。
- **R-C2**：`Dialog` 容器加 `max-w-[calc(100vw-2rem)]`（与既有 `max-h-[calc(100vh-2rem)]` 对称）：拉宽后视口窄于 1032px 时弹窗随之收窄、两侧恒留 1rem，不再横向裁切；对其它调用方只在弹窗宽于视口时生效。锁：`Dialog.test.tsx`「容器有视口上限」。
- **R-C3（更正）**：预览初稿把目录里插件组写成「插件 · 名称」+ 徽标，是按详情卡格式误拼的；预览里「前缀说了两遍」与「方案 A / B 的写法差异」不成立，截断的原因只是宽度。实现不改名称写法。

### 事后验收（定值逐项核对；隔离实例 + CDP，worktree 的渲染层）

| 视口 | 弹窗 | 目录列 | 面板 | 底边差 | 横向溢出 |
|---|---|---|---|---|---|
| 1440×900 | 1000×868 | 280 | `1 1 628px`，高 743 | 0（改前 115） | 否 |
| 1280×800 | 1000×768 | 280 | 高 643 | 0（改前 15） | 否 |
| 1100×800 | 1000×768 | 280 | 高 643 | 0 | 否 |
| 900×700 | 868×668（被视口上限压窄，两侧各 16px） | 280 | 高 543 | 0 | 否 |
| 960×600 | 928×568（视口上限） | 280 | 高 443（收缩） | 0 | 否 |

工具页签内容区 332 → 360px；目录单条 271px，留给名称约 160px（四个真实插件名里最长 115px）。
