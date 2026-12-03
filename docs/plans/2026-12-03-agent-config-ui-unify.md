# 智能体配置界面统一 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把智能体的新建 / 编辑 / 配置预置 / 成员编辑收成一个 840px 双栏弹窗（右栏「分组目录 + 名牌」），详情面板改成只列已启用的能力卡，取消 4 步向导。

**Architecture:** 纯 renderer 重组。新增纯函数模型层（`capability-panel-model.ts`）→ 展示原子件（`CapabilityChip`）→ 能力面板（`CapabilityPanel`）→ 两个弹窗（`AgentConfigDialog`、`MemberEditDialog`）共用双栏壳（`AgentFormDialog`）；详情卡 `AgentCapabilityCard` 自带数据映射。主进程、IPC 载荷、能力合并一行不改。

**Tech Stack:** React 18 + TypeScript strict + Tailwind（语义 token）+ lucide-react + Vitest / Testing Library（renderer 单测贴源 colocated）。

**Spec:** `docs/specs/2026-12-03-agent-config-ui-unify-design.md`（已批准；附录 B 为评审后裁定）。视觉合同：`.omo/previews/2026-12-03-agent-config-ui-b-rev2.html`（含定值清单与详情卡补充状态）。消费面矩阵：`.omo/feature-matrices/2026-12-03-agent-config-ui.md`。

## Global Constraints

- Node 24（`nvm use 24`）；命令统一写 `npx pnpm@9.0.0 …`。
- TypeScript strict：禁止 `any` / `@ts-ignore` / `as any`。
- renderer 只用语义 token（`bg-surface-*` / `text-secondary` / `border-subtle` / `bg-surface-active` / `text-accent-600 dark:text-accent-300` / `text-status-warning`），禁标准 Tailwind 色阶、禁 inline 颜色、禁 emoji 作图标（lucide；密集行 14px / 1.75）。目录自带的 `categoryEmoji` 是数据字段，仅作图标映射查不到时的回退。
- 单测贴源：`Foo.test.tsx` 与 `Foo.tsx` 同目录；跑单文件 `cd renderer && npx pnpm@9.0.0 vitest run <path>`；全量 `cd renderer && npx pnpm@9.0.0 vitest run`（后面什么都不加）。
- 行为锁迁移原则：**保留每一条行为锁，只换查询方式**；删一个旧测试文件前，对照附录 A 的迁移表逐条落到新位置。mock 不得简化运行时语义（沿用各旧测试的 IPC 边界桩：`(globalThis).window.api` 注入或 `vi.mock('../../ipc/client')`）。
- 预览定值是合同（rev2「定值清单」）：弹窗宽 840；左栏 264、栏间距 20；面板 `flex: 0 1 628px; min-height: 0`（`shrink` 不是 `shrink-0`，R-P15）、内层网格 `grid-rows-[minmax(0,1fr)]`（R-P16）、内边距 12、圆角 8、`border-subtle`、`bg-canvas`；目录宽 148、项高 28；名牌 28 高 / 13px 字 / 圆角 4；分组行组头高 28、组头→名牌 12px、组间 12px；说明条内边距 8 / 10；搜索框高 30；页脚按钮高 36。发现定值不合理 → 回预览门禁，不得静默改值。
- 文案（逐字）：页脚说明行「派发、追问、交回结果、提问、报告失败由平台按角色自动提供，无需配置。」；空态「尚未注册任何 MCP（去 Marketplace → + 添加 MCP）」「尚未安装任何技能」「无匹配工具」「未启用任何工具」；override 图例「无标记 = 跟随默认（定义 + 工作空间）；虚线 = 默认启用但已在此移除；右上 + = 本成员追加」；未识别提示「另有 N 个未识别的工具引用（保存时保留原样）」。
- Conventional Commits（`feat:` / `refactor:` / `test:` / `docs:`），每个任务至少一个提交。

## Review Focus

1. **窗口高 600px（最小高）**：右栏面板必须随可用高度收缩、目录 / 名牌区各自内滚，说明条与保存按钮可达——不能被 `overflow-hidden` 裁掉。→ Task 1 锁两栏容器的类名契约；Task 11 真机验收。
2. **键盘用户**：Tab 能落到每个名牌、Space 切换；目录条目方向键移动。→ Task 2「键盘可达」用例；Task 4 键盘用例。
3. **历史数据**：`def.defaultTools` 含已下线工具、override 模式 `value.tools` 含 `plugin:` 引用——不得误报「未识别」、保存时原样保留。→ Task 3 `unrecognizedTools` / `applyQuickFill` 用例；Task 4 未识别提示用例。
4. **搜索框只有空格**：视为未搜索，目录与内容区回到默认态。→ Task 3 `matchesQuery` 用例；Task 4「只有空格的搜索词」。
5. **目录加载失败 / 未就绪**：编辑已有定义时名牌不可见但 `value` 不丢、保存载荷与打开时一致；新建则拦截提交。→ Task 4 错误态用例；Task 7「目录失败仍可保存原值」；Task 8「目录未就绪提交守卫」。

## 文件结构

| 文件 | 动作 | 职责 |
|---|---|---|
| `renderer/src/components/ui/Dialog.tsx` | 改 | 加 `bodyClassName` |
| `renderer/src/components/ui/Segmented.tsx` | 改 | `label` 放宽为 `ReactNode`（页签带计数） |
| `renderer/src/components/agent/AgentFormDialog.tsx` | 新 | 双栏壳（Dialog + 两栏网格 + 滚动契约） |
| `renderer/src/components/agent/CapabilityChip.tsx` | 新 | 名牌（label 包原生 checkbox） |
| `renderer/src/components/agent/tool-category-icons.ts` | 新 | 分类名 → lucide 图标 |
| `renderer/src/components/agent/capability-panel-model.ts` | 新 | 纯函数：分组、伴随、搜索、三态、快速填充、未识别、资源分组 |
| `renderer/src/components/agent/CapabilityPanel.tsx` | 新 | 能力面板（三个页签） |
| `renderer/src/lib/agent-def-lookup.ts` | 新 | 资源条目 → 定义行反查（入口与详情卡共用） |
| `renderer/src/lib/capability-helpers.ts` | 改 | 新增 `deriveOverrideMarkers` |
| `renderer/src/components/agent/AgentConfigDialog.tsx` | 新 | 统一弹窗（create / edit / configure + fork） |
| `renderer/src/components/agent/MemberEditDialog.tsx` | 改 | 换壳 + override 标记 |
| `renderer/src/components/agent/EnablePresetDialog.tsx` | 改 | 只留启用模式 |
| `renderer/src/components/resource-library/AgentCapabilityCard.tsx` | 新 | 详情能力卡（自带数据映射） |
| `renderer/src/components/resource-library/ResourceDetail.tsx`、`ResourceLibraryView.tsx`、`agent/MembersPanel.tsx` | 改 | 接线 |
| `agent/DefinitionEditor.tsx`、`AgentCreateWizard.tsx`、`CapabilityTabs.tsx`、`ToolPickerPanel.tsx`（含测试） | 删 | 被上述替代 |

---

### Task 0: 隔离工作区

- [ ] **Step 1:** 用 `superpowers:using-git-worktrees` 建隔离工作区，分支 `feat/agent-config-ui-unify`
- [ ] **Step 2:** 基线自检 — Run: `npx pnpm@9.0.0 typecheck && cd renderer && npx pnpm@9.0.0 vitest run` — Expected: 全绿；记下汇总行的文件数 / 用例数作为基线

---

### Task 1: `Dialog.bodyClassName` 与双栏壳 `AgentFormDialog`

**Files:**
- Modify: `renderer/src/components/ui/Dialog.tsx`
- Test: `renderer/src/components/ui/Dialog.test.tsx`
- Create: `renderer/src/components/agent/AgentFormDialog.tsx`
- Test: `renderer/src/components/agent/AgentFormDialog.test.tsx`

**Interfaces:**
- Produces: `Dialog` 新增可选 prop `bodyClassName?: string`（经 `cn()` 合并进 body 容器）。
- Produces:
  ```ts
  export interface AgentFormDialogProps {
    title: string;
    onClose: () => void;
    left: ReactNode;    // 左栏：基本信息
    right: ReactNode;   // 右栏：能力面板
    footer?: ReactNode;
    ariaLabel?: string;
  }
  export function AgentFormDialog(props: AgentFormDialogProps): JSX.Element;
  ```

- [ ] **Step 1: 写失败测试（Dialog）** — 在 `Dialog.test.tsx` 追加：
  ```ts
  it('bodyClassName：合并进 body 容器，冲突类以后者为准、其余保留', () => {
    render(<Dialog open onClose={vi.fn()} title="T" bodyClassName="flex flex-col overflow-hidden min-h-0">x</Dialog>);
    const body = screen.getByText('x').parentElement!;
    expect(body.className).toContain('overflow-hidden');
    expect(body.className).not.toContain('overflow-auto');
    expect(body.className).toContain('min-h-0');
    expect(body.className).toContain('px-5');
  });
  ```
- [ ] **Step 2: 写失败测试（AgentFormDialog）** — `AgentFormDialog.test.tsx`：
  - `渲染 Dialog（role=dialog，可访问名 = title）并把 left / right / footer 放进各自容器`：`getByTestId('agent-form-left')` 含左栏文本、`getByTestId('agent-form-right')` 含右栏文本、页脚按钮在场。
  - `两栏容器类名契约（滚动防线）`：
    ```ts
    const cols = screen.getByTestId('agent-form-columns');
    for (const cls of ['flex-1', 'min-h-0', 'grid', 'grid-cols-[264px_minmax(0,1fr)]', 'grid-rows-[minmax(0,1fr)]', 'gap-5']) {
      expect(cols.className).toContain(cls);
    }
    expect(screen.getByTestId('agent-form-left').className).toContain('overflow-y-auto');
    expect(screen.getByTestId('agent-form-right').className).toContain('min-h-0');
    ```
  - `Esc 关闭`：`fireEvent.keyDown(window, { key: 'Escape' })` → `onClose` 被调一次。
- [ ] **Step 3: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/ui/Dialog.test.tsx src/components/agent/AgentFormDialog.test.tsx` — Expected: FAIL
- [ ] **Step 4: 实现** — `Dialog`：props 加 `bodyClassName?: string`，body 容器 `className={cn('flex-1 overflow-auto px-5 pb-2 text-[13px] text-secondary', bodyClassName)}`。
  `AgentFormDialog`：`<Dialog open onClose title width={840} bodyClassName="flex flex-col overflow-hidden min-h-0" footer={footer} ariaLabel={ariaLabel}>`，children 固定为
  ```tsx
  <div data-testid="agent-form-columns" className="flex-1 min-h-0 grid grid-cols-[264px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-5">
    <div data-testid="agent-form-left" className="flex min-h-0 flex-col gap-3 overflow-y-auto">{left}</div>
    <div data-testid="agent-form-right" className="flex min-h-0 flex-col">{right}</div>
  </div>
  ```
- [ ] **Step 5: 跑测试确认通过** — Run: 同 Step 3 — Expected: PASS
- [ ] **Step 6: Commit** — `git add -A && git commit -m "feat(agent): Dialog bodyClassName 与双栏表单壳 AgentFormDialog"`

---

### Task 2: 名牌 `CapabilityChip` 与分类图标映射

**Files:**
- Create: `renderer/src/components/agent/CapabilityChip.tsx`
- Test: `renderer/src/components/agent/CapabilityChip.test.tsx`
- Create: `renderer/src/components/agent/tool-category-icons.ts`
- Test: `renderer/src/components/agent/tool-category-icons.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface CapabilityChipProps {
    label: string;          // 中文名
    inputLabel: string;     // 原生 checkbox 的 aria-label，如「读取文件（read_file）」
    checked: boolean;
    onChange?: (next: boolean) => void; // 缺省 = 只读：不渲染 checkbox
    disabled?: boolean;
    riskNote?: string;      // 高危说明（尾部 TriangleAlert + title）
    marker?: 'added' | 'removed';
    title?: string;         // 悬停全文；缺省 = inputLabel
    size?: 'md' | 'sm';     // md = 28 高 / 13px（面板，缺省）；sm = 22 高 / 12px（详情卡）
  }
  export function CapabilityChip(props: CapabilityChipProps): JSX.Element;
  ```
- Produces（`tool-category-icons.ts`）:
  ```ts
  export const CATEGORY_ICONS: Readonly<Record<string, LucideIcon>>;
  export function categoryIcon(label: string): LucideIcon | undefined;
  ```
  映射：文件 FolderOpen / 搜索 Search / Shell Terminal / 浏览器 Globe / 记忆 Brain / 会话 MessageSquare / 任务清单 ListTodo / 任务 ClipboardList / 资源创建 Package / 资源管理 Settings2 / 办公 FileText / Web ExternalLink / 进程 Cpu / 原子补丁 Layers。

- [ ] **Step 1: 写失败测试（Chip）** — `CapabilityChip.test.tsx`：
  - `渲染中文名 + 原生 checkbox（可访问名 = inputLabel，checked 反映状态）`
  - `点击 → onChange(true / false)`：`fireEvent.click(getByRole('checkbox', { name: '读取文件（read_file）' }))`
  - `键盘可达：checkbox 不被 display:none / hidden 移出无障碍树（class 不含 'hidden'），input.click() 能切换`
  - `不传 onChange = 只读：无 checkbox 角色，文本在场，带 chip-ro 类`
  - `disabled：checkbox disabled，点击不触发 onChange`
  - `riskNote：title 含风险文案，且渲染一个 aria-hidden 的 svg`
  - `marker='added'：带 marker-added 类，title 含「本成员追加」`
  - `marker='removed'：带 marker-removed 类（虚线边），title 含「默认启用，已在此移除」`
  - `size 缺省 chip-md；size='sm' → chip-sm`
- [ ] **Step 2: 写失败测试（图标映射）** — `tool-category-icons.test.ts`：
  - `已知分类名返回对应图标（文件 → FolderOpen；原子补丁 → Layers）`
  - `未知分类名返回 undefined`
  - `映射覆盖真实目录的 14 个分类名（名字硬编码在测试里）`
- [ ] **Step 3: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/CapabilityChip.test.tsx src/components/agent/tool-category-icons.test.ts` — Expected: FAIL
- [ ] **Step 4: 实现** — Chip DOM 固定为：
  ```tsx
  <label className={cn('chip', …)} title={title ?? inputLabel} data-marker={marker}>
    {onChange && (
      <input type="checkbox" aria-label={inputLabel} checked={checked} disabled={disabled}
             className="pointer-events-none absolute h-px w-px opacity-0"
             onChange={(e) => onChange(e.target.checked)} />
    )}
    {onChange && <span aria-hidden className="box">{checked && <Check size={10} strokeWidth={2.5} />}</span>}
    <span>{label}</span>
    {riskNote && <TriangleAlert size={12} strokeWidth={1.75} aria-hidden className="text-status-warning" />}
    {marker === 'added' && <i aria-hidden className="marker-plus">+</i>}
  </label>
  ```
  样式（token，按预览定值）：基线 `inline-flex h-7 items-center gap-1 rounded border px-[9px] pl-1.5 text-[13px] leading-none whitespace-nowrap`；未选 `border-strong text-secondary`；已选 `border-accent-300 bg-surface-active text-accent-600 dark:text-accent-300`；box 12px `rounded-[3px] border border-strong`，已选 `border-accent-500 bg-accent-500 text-inverse`；`marker-removed` → `border-dashed text-tertiary`；`marker-plus` → 12px 圆形 `bg-accent-500 text-inverse`。**尺寸与只读正交（裁定 R-P1）**：尺寸只由 `size` 决定——`md`（缺省）= 28 高 / 13px（面板，含只读态），`sm` = 22 高 / 12px（仅详情卡）；只读（不传 `onChange`）只管外观——无勾选框、`border-transparent bg-surface-2 px-2 text-primary`（原「只读 / `sm` 同一档」的措辞作废）。输入框必须留在无障碍树（`opacity-0` + 1px）。
- [ ] **Step 5: 跑测试确认通过** — Run: 同 Step 3 — Expected: PASS
- [ ] **Step 6: Commit** — `git commit -am "feat(agent): 名牌原子件 CapabilityChip 与分类图标映射"`

---

### Task 3: 面板纯函数模型 `capability-panel-model.ts`

**Files:**
- Create: `renderer/src/components/agent/capability-panel-model.ts`
- Test: `renderer/src/components/agent/capability-panel-model.test.ts`

**Interfaces:**
- Consumes: `ToolCatalogData`（`renderer/src/lib/useToolCatalog.ts`）、`PluginToolInfo` / `ResourceItem` / `ResourceSource`（`renderer/src/ipc/types`）。
- Produces:
  ```ts
  export const ROW_COMPANIONS: ReadonlyMap<string, readonly string[]>; // 平移自 ToolPickerPanel：create_task → [list_delegation_targets]
  export type TriState = 'all' | 'some' | 'none';
  export function triState(checkedCount: number, total: number): TriState;
  export function rowToolNames(tool: string): string[];
  export function isCompanionOnly(tool: string): boolean;
  export function matchesQuery(query: string, fields: string[]): boolean;
  export interface ToolRow { key: string; names: string[]; label: string; description: string; riskNote?: string }
  export interface BuiltinGroupModel { kind: 'builtin'; key: string; label: string; emoji: string; rows: ToolRow[] }
  export interface PluginGroupModel { kind: 'plugin'; key: string; label: string; pluginId: string; rows: ToolRow[] }
  export type ToolGroupModel = BuiltinGroupModel | PluginGroupModel;
  export function buildToolGroups(catalog: ToolCatalogData | null, pluginTools: PluginToolInfo[] | null | undefined): ToolGroupModel[];
  export interface GroupHit { group: ToolGroupModel; rows: ToolRow[] }
  export function searchToolGroups(groups: ToolGroupModel[], query: string): GroupHit[];
  export function applyQuickFill(value: string[], preset: string[], catalogBuiltinNames: string[]): string[];
  export function unrecognizedTools(value: string[], catalog: ToolCatalogData | null): string[];
  export interface ResourceGroupModel { source: ResourceSource; label: string; items: ResourceItem[] }
  export function groupResourcesBySource(items: ResourceItem[]): ResourceGroupModel[];
  ```

- [ ] **Step 1: 写失败测试** — 用例与关键断言：
  - `triState：0 → none；全部 → all；部分 → some；total=0 → none`
  - `rowToolNames('create_task') = ['create_task','list_delegation_targets']；isCompanionOnly('list_delegation_targets') = true`
  - `matchesQuery：大小写不敏感；空串与纯空格 → true；无命中 → false`
  - `buildToolGroups：内置组按目录 categories 顺序；rows 去掉只作伴随的工具；插件按 pluginId 分组、排在内置之后；catalog 为 null → []`
  - `searchToolGroups：组名命中 → 整组；中文名 / 英文名 / 伴随工具名命中 → 该行；插件按 toolName / fullName / description / 插件名命中；无命中 → []；空查询 → 所有组`
  - `applyQuickFill：只替换目录内内置工具，未识别名与 plugin: 引用原样保留（保留项在前）`：`applyQuickFill(['legacy_x','plugin:p/a','read_file','bash'], ['read_file'], ['read_file','write_file','bash'])` → `['legacy_x','plugin:p/a','read_file']`
  - `unrecognizedTools：排除 plugin: 前缀、目录内名字、伴随工具；catalog 为 null → []`
  - `groupResourcesBySource：顺序 自定义 → 系统预置 → 插件 → 网络资源（marketplace / smithery / hub 同组）；空组不出现；label 为中文`
- [ ] **Step 2: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/capability-panel-model.test.ts` — Expected: FAIL
- [ ] **Step 3: 实现** — `ROW_COMPANIONS` / `matchesQuery` 从 `ToolPickerPanel.tsx:53-71` 原样平移；`ToolRow`：`key` = 工具名（内置）或 `fullName`（插件），`label` = `displayName` / `toolName`，`description` / `riskNote` 取目录条目或 `PluginToolInfo`；内置行 `names = rowToolNames(key)`，插件行 `names = [fullName]`。
- [ ] **Step 4: 跑测试确认通过** — Run: 同 Step 2 — Expected: PASS
- [ ] **Step 5: Commit** — `git commit -am "feat(agent): 能力面板纯函数模型"`

---

### Task 4: `CapabilityPanel` — 工具页签

**Files:**
- Modify: `renderer/src/components/ui/Segmented.tsx:7-10`（`SegmentedOption.label: ReactNode`）
- Test: `renderer/src/components/ui/Segmented.test.tsx`
- Create: `renderer/src/components/agent/CapabilityPanel.tsx`
- Test: `renderer/src/components/agent/CapabilityPanel.test.tsx`

**Interfaces:**
- Consumes: Task 2 `CapabilityChip` / `categoryIcon`；Task 3 全部导出；`Segmented`。
- Produces:
  ```ts
  export type CapabilityPanelMode = 'edit' | 'override' | 'readonly';
  export interface CapabilityOverrideMarkers { added: ReadonlySet<string>; removed: ReadonlySet<string> }
  export interface CapabilityPanelProps {
    mode: CapabilityPanelMode;
    value: Capabilities;                       // renderer/src/lib/capability-helpers 的 Capabilities
    onChange: (next: Capabilities) => void;
    workspaceId?: string;
    pluginTools?: PluginToolInfo[];
    pluginChecked?: string[];
    onPluginToggle?: (changed: string, on: boolean) => void;
    quickFill?: boolean;
    markers?: CapabilityOverrideMarkers;
  }
  export function CapabilityPanel(props: CapabilityPanelProps): JSX.Element;
  ```
- 查询锚点：页签 `role=radiogroup`（`aria-label="能力类型"`）内 `role=radio` 名含「工具」「MCP」「技能」；目录 `role=tablist`（`aria-label="工具分组"`）内 `role=tab` 名 = `${组名} ${已启用}/${总数}`；内容区 `role=tabpanel`；组头三态框 `aria-label="启用 ${组名} 全类工具"`（插件：`启用插件 ${插件名} 全部工具`）；名牌 checkbox 名：内置 = `${中文名}（${英文名}）`、插件 = `启用 ${fullName}`（两者都沿用现状，`MemberEditDialog.test.tsx` 的查询不破）；搜索框 `aria-label` =「搜索工具」/「搜索 MCP」/「搜索技能」；快速填充 `role=button` 名 =「标准 · N 个」「全部 · N 个」「清空」；说明条 `data-testid="capability-strip"`；未识别提示 `data-testid="unrecognized-tools"`。

- [ ] **Step 1: 写失败测试（Segmented）** — 追加 `label 为 ReactNode 时照常渲染且可访问名拼合文本`：`label: <span>工具<b>23</b></span>` → `getByRole('radio', { name: '工具23' })`。
- [ ] **Step 2: 写失败测试（面板）** — 复用 `ToolPickerPanel.test.tsx` 的夹具与桩（`window.api = { tools: { getCatalog }, resource: { list } }` + `vi.resetModules()` + 动态 import），夹具目录追加任务组两条：`{ name: 'create_task', displayName: '在看板上建任务', description: '建任务', category: '任务', categoryEmoji: '🗃️', defaultOn: false, riskNote: '任务板状态变更' }`、`{ name: 'list_delegation_targets', displayName: '可派发成员', description: '列成员', category: '任务', categoryEmoji: '🗃️', defaultOn: false }`。用例：
  - `页签文案「工具 / MCP / 技能」+ 已选计数；默认工具页签；点击切换`
  - `目录：全部内置分组 + 每个插件一条（含「插件」徽标）+ 计数按行计（任务组总数不含只作伴随的 list_delegation_targets）`
  - `初始选中第一个有已启用工具的分组；点目录项 → 内容区换组`
  - `组头三态：部分 → indeterminate；点全选 → onChange.tools 并入整组；取消 → 整组移除`
  - `名牌勾选 → onChange 单项；取消 → 移除`
  - `伴随：勾「在看板上建任务」→ 同时带上 list_delegation_targets；取消 → 两个一并移除`
  - `搜索：中文命中 → 目录只留命中组且首条为「全部结果」；英文「bash」→ 只剩 Shell；无命中 →「无匹配工具」；命中项可勾选；清空搜索 → 回到之前选中的组`
  - `搜索不做命中片段高亮`
  - `插件分组：目录有「插件P」条目；勾选态由 pluginChecked 决定；组头勾选 → onPluginToggle('plugin:p/*', true)；取消 → ('plugin:p/*', false)；单工具 → 精确名 plugin:p/a；pluginChecked=['plugin:p/a'] → 目录显示「插件P 1/2」`
  - `快速填充（quickFill）：「全部」→ 目录全集；「清空」→ []；「标准」→ defaultOn 集；命中档 aria-pressed=true；未识别引用与 plugin: 引用保留`
  - `quickFill 未传或 mode=readonly → 三个按钮都不渲染`
  - `未识别引用提示：value.tools 含 legacy_x → 「另有 1 个未识别的工具引用（保存时保留原样）」且 title 含 legacy_x`
  - `目录加载中 →「工具目录加载中…」；加载失败 →「工具目录加载失败： boom」且不崩；加载中「标准」「全部」disabled`
  - `目录加载失败：已有 value 不丢（再次渲染同名牌不可见，调用方保存时仍用原 value）`——断言 `onChange` 未被调用且无异常
  - `说明条：默认显示本组第一个已启用名牌（含英文名与说明）；pointerenter 另一名牌 → 切换；pointerleave → 保持；切换分组 → 重置；伴随行与风险行按需出现`
  - `键盘：目录 tablist 上 ArrowDown / ArrowRight → 选中下一组；ArrowUp / ArrowLeft → 上一组`
  - `底部说明行逐字`
  - `只有空格的搜索词 → 等同未搜索`
- [ ] **Step 3: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/ui/Segmented.test.tsx src/components/agent/CapabilityPanel.test.tsx` — Expected: FAIL
- [ ] **Step 4: 实现** — `SegmentedOption<T>.label: ReactNode`。面板根节点与结构固定（类名按预览定值）：
  ```tsx
  <div className="flex min-h-0 shrink grow-0 basis-[628px] flex-col gap-2.5 rounded-lg border border-subtle bg-canvas p-3">
    <Segmented … />                                   {/* 页签：计数字号 11.5px、text-tertiary */}
    {quickFill && mode !== 'readonly' && <div className="flex items-center gap-1.5">…</div>}
    <div className="flex h-[30px] items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2">…搜索…</div>
    <div className="grid min-h-0 flex-1 grid-cols-[148px_minmax(0,1fr)] grid-rows-[minmax(0,1fr)] gap-3">
      <div role="tablist" aria-label="工具分组" aria-orientation="vertical" className="min-h-0 overflow-y-auto …">目录</div>
      <div role="tabpanel" className="flex min-h-0 flex-col gap-2.5">头行 + 名牌区（min-h-0 overflow-y-auto）+ 说明条（shrink-0）</div>
    </div>
    <p className="text-[11.5px] leading-4 text-tertiary">底部说明行</p>
  </div>
  ```
  要点：① 目录条目 `role=tab` + `aria-selected`，`onKeyDown` 处理方向键；② 内容区头 = 三态全选框（原生 checkbox，`ref` 设 `indeterminate`）+ 分类图标（`categoryIcon(label) ?? group.emoji`）+ 组名 +「N 个工具 · 已启用 M」；③ 名牌区 `flex flex-wrap gap-1.5`；④ 搜索态：目录首条「全部结果 N/M」，内容区按命中组渲染「分组行」= 组头在上、命中名牌在下，组间距 12；⑤ 说明条焦点：`useState<string | null>`，名牌 `onPointerEnter` / `onFocus` 设为该行，为 null 时取本组第一个已启用行，再退第一行；⑥ 快速填充经 `applyQuickFill`，`aria-pressed` = 当前内置勾选与该档集合相等；⑦ 插件勾选态只读 `pluginChecked`，变化只经 `onPluginToggle`；⑧ 未识别提示放在目录列末尾。面板根为 `flex: 0 1 628px`——`shrink` 不是 `shrink-0`，矮窗口要能收缩（R-P15）；内层网格写 `grid-rows-[minmax(0,1fr)]`，行高受面板高度约束（R-P16）。
- [ ] **Step 5: 跑测试确认通过** — Run: 同 Step 3 — Expected: PASS
- [ ] **Step 6: Commit** — `git commit -am "feat(agent): 能力面板 CapabilityPanel（工具页签：分组目录 + 名牌 + 说明条）"`

---

### Task 5: `CapabilityPanel` — MCP / 技能页签、只读、override 标记

**Files:**
- Modify: `renderer/src/components/agent/CapabilityPanel.tsx`
- Test: `renderer/src/components/agent/CapabilityPanel.test.tsx`

**Interfaces:**
- Consumes: Task 3 `groupResourcesBySource` / `matchesQuery`。
- Produces: 同 Task 4（本任务补齐 MCP / 技能页签、只读与 override 标记的行为）。

- [ ] **Step 1: 写失败测试** — 追加到 `CapabilityPanel.test.tsx`（夹具同 `CapabilityTabs.test.tsx`：`vi.mock('../../ipc/client')` 的 `resource.list` 按 `filter.type` 分流）：
  - `MCP 页签：候选按来源分组（自定义 / 系统预置 / 插件 / 网络资源），组头有三态全选框，名牌 = name，勾选 → onChange.mcps 加入；取消 → 移除`
  - `MCP 页签：未安装（installed=false）不展示；pluginDisabled 不展示；resource.list 收到 workspaceId`
  - `技能页签：候选 / 勾选 / 未安装过滤同上`
  - `MCP / 技能搜索：按 name / slug 过滤，空组隐藏`
  - `MCP / 技能候选拉取失败 → 行内错误（含「加载失败」）且不崩`
  - `只读：无 checkbox 角色；只列已启用名牌；组内 0 启用 →「未启用任何工具」；点击名牌不触发 onChange；无快速填充`
  - `override：图例行文案逐字；markers.added 含某行 → marker-added；markers.removed 含某行 → marker-removed；可交互；无快速填充`
  - `页签计数：工具 = 内置已选 + pluginChecked.length；MCP / 技能 = 已选数`
- [ ] **Step 2: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/CapabilityPanel.test.tsx` — Expected: 新用例 FAIL
- [ ] **Step 3: 实现** — MCP / 技能页签：无目录，内容区直接渲染「分组行」列表（组头 = 三态全选框 + 来源图标（自定义 Wrench / 系统预置 Package / 插件 Puzzle / 网络资源 ExternalLink）+ 中文组名 + 计数；名牌在下；组间距 12）；说明条 = 名称 · slug · description · 来源；只读：`CapabilityChip` 不传 `onChange`、只渲染已启用行；override：`marker` = `markers.added.has(rowKey) ? 'added' : markers.removed.has(rowKey) ? 'removed' : undefined`；候选拉取 `try/catch` → 行内错误。
- [ ] **Step 4: 跑测试确认通过** — Run: 同 Step 2 — Expected: PASS（本文件全部用例）
- [ ] **Step 5: Commit** — `git commit -am "feat(agent): CapabilityPanel 的 MCP / 技能页签、只读与 override 标记"`

---

### Task 6: `deriveOverrideMarkers` 与成员编辑换壳

**Files:**
- Modify: `renderer/src/lib/capability-helpers.ts`
- Test: `renderer/src/lib/capability-helpers.test.ts`
- Modify: `renderer/src/components/agent/MemberEditDialog.tsx`
- Test: `renderer/src/components/agent/MemberEditDialog.test.tsx`（既有 26 条用例保留，只改取元素的查询）

**Interfaces:**
- Consumes: Task 1 `AgentFormDialog`；Task 4/5 `CapabilityPanel`。
- Produces:
  ```ts
  export function deriveOverrideMarkers(args: {
    value: Capabilities;
    defaultValue: Capabilities;
    pluginChecked: string[];
    pluginBaseline: string[];
  }): { added: Set<string>; removed: Set<string> };
  ```

- [ ] **Step 1: 写失败测试（纯函数）** — `capability-helpers.test.ts` 追加：
  - `内置工具 / MCP / 技能：在 value 不在 default → added；在 default 不在 value → removed`
  - `伴随行按宿主名算：default 含 create_task + list_delegation_targets、value 两者都缺 → removed = { create_task }`
  - `value.tools 里的 plugin: 引用不参与标记`
  - `插件：baseline 含、checked 不含 → removed；checked 含、baseline 不含 → added`
  - `baseline 已扣除定义级 denied，所以 removed 永不含被禁名`（构造 def 禁某名 → 该名不在 baseline → 不进 removed）
- [ ] **Step 2: 调整 `MemberEditDialog.test.tsx` 的既有用例（先红）**：① 215 行「override 模式显示默认值提示」改写为「显示图例行（逐字）且不再出现默认值文案」；② 530–603 行的五个插件用例，取名牌前先点目录 `getByRole('tab', { name: /插件/ })`；③ 其余用例不动。
- [ ] **Step 3: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/capability-helpers.test.ts src/components/agent/MemberEditDialog.test.tsx` — Expected: FAIL（函数不存在 / 换壳后查询落空）
- [ ] **Step 4: 实现** — `deriveOverrideMarkers`：内置工具 / MCP / 技能按名字差集，伴随行按宿主名，`plugin:` 跳过，插件按全名差集。`MemberEditDialog`：表单态换成 `AgentFormDialog`——左栏 = 图标静态（非按钮）+ 名称 / 标识符只读文本行（`data-testid="ro-name"` / `ro-slug`）+ 提示「模型为全局定义属性，修改对所有工作空间的同名智能体生效。」+ `ProviderModelPicker` + `ThinkingOverrideControl` + 只读提示词 textarea；右栏 = `CapabilityPanel mode="override" markers pluginTools pluginChecked onPluginToggle`（不传 `quickFill`）；`pluginBaseline = effectivePluginGranted(def.deniedTools ?? [], { addedPluginTools: [], removedPluginTools: [] }, [...wsGranted, ...declaredPluginRefs], fullNames)`；保存链、待重启提示态（仍用普通 `Dialog`）、`handleRestartNow` 原样保留。
- [ ] **Step 5: 跑测试确认通过** — Run: 同 Step 3 — Expected: PASS（`MemberEditDialog.test.tsx` 26 条全绿）
- [ ] **Step 6: Commit** — `git commit -am "feat(agent): 成员编辑换双栏壳，override 例外标记"`

---

### Task 7: `findAgentDefForResource` + `AgentConfigDialog` 的 edit / configure 模式

**Files:**
- Create: `renderer/src/lib/agent-def-lookup.ts`
- Test: `renderer/src/lib/agent-def-lookup.test.ts`
- Create: `renderer/src/components/agent/AgentConfigDialog.tsx`
- Test: `renderer/src/components/agent/AgentConfigDialog.test.tsx`
- Modify: `renderer/src/components/resource-library/ResourceLibraryView.tsx:94-120, 340-345`
- Modify: `renderer/src/components/agent/EnablePresetDialog.tsx`
- Test: `renderer/src/components/agent/EnablePresetDialog.test.tsx`
- Delete: `renderer/src/components/agent/DefinitionEditor.tsx` + `.test.tsx`（对照附录 A 落位后再删）

**Interfaces:**
- Produces（`agent-def-lookup.ts`）:
  ```ts
  export function findAgentDefForResource(defs: AgentDefinition[], item: Pick<ResourceItem, 'type' | 'source' | 'slug'>): AgentDefinition | undefined;
  ```
  规则（与 `ResourceLibraryView` 现有 `openPresetDialog` / `handleEditAgent` 逐字等价）：custom → `source === 'custom' && id === item.slug`；builtin → `id === 'builtin-' + slug`，兜底 `slug`；plugin → `id === item.slug`；其余 → `slug === item.slug`。
- Produces（`AgentConfigDialog`）:
  ```ts
  export type AgentConfigDialogProps =
    | { mode: 'create'; source: 'agentView' | 'library'; seed?: BuiltinPresetPreview; onClose: () => void; onSuccess?: () => void }
    | { mode: 'edit'; def: AgentDefinition; onClose: () => void }
    | { mode: 'configure'; def: AgentDefinition; onClose: () => void };
  export function AgentConfigDialog(props: AgentConfigDialogProps): JSX.Element;
  ```
  （本任务实现 `edit` / `configure`；`create` 分支的类型留位、实现见 Task 8。）
- 查询锚点：左栏字段 label「名称」「描述」「模型供应商」「模型」「思维模式」「系统提示词」；configure 的只读文本行 `data-testid="ro-name"` / `ro-slug` / `ro-desc`；提交按钮名「保存」。

- [ ] **Step 1: 写失败测试（lookup）** — 四种来源各一条 + 未命中 → `undefined`。
- [ ] **Step 2: 写失败测试（弹窗）** — 夹具与桩沿用 `DefinitionEditor.test.tsx`（`window.api` 注入 `createCustom` / `updateDefinition` / `resource.list` / `provider.listModels` / `tools.getCatalog` / `plugin.listAssembledTools`，`buildDef`，小目录）。用例：
  - `edit：标题「编辑智能体定义」；名牌勾选 = def.defaultTools（bash 已选）；修改后提交 → updateDefinition 收到 defaultTools（含修改后值）+ description + name + systemPrompt + iconEmoji + modelProviderId + modelName + thinkingJson + deniedTools`
  - `edit：描述字段可改并提交`
  - `edit：空工具集保存 → 拦截「至少勾选一个工具，或点「标准」快速填充」，不调 updateDefinition`
  - `edit：名称 / 提示词为空 →「名称和系统提示词不能为空」；模型未选 →「模型供应商和模型名不能为空」`
  - `edit：def.thinkingJson 非空 → 控件值与提交对象原样存活（brief 数据丢失回归锁）`
  - `插件门控：渲染插件分组条目与「插件」徽标；denied 为空 → 插件名牌全部勾选；取消组头 → deniedTools 含 'plugin:cg/*'；取消单工具 → 含精确名`
  - `edit：目录加载失败 → 保存仍可提交，载荷 defaultTools 与打开时一致`
  - `configure：标题「配置智能体：🤖 原 agent」；名称 / 标识符 / 描述 / 提示词只读（无对应输入框）；右栏只读（无 checkbox）`
  - `configure：预填 def 模型；保存 → updateDefinition({ id, modelProviderId, modelName, thinkingJson })（不含 default* / deniedTools）；成功后 onClose，不出现「需重启」`
  - `configure：模型未选 → 拦截`
- [ ] **Step 3: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/agent-def-lookup.test.ts src/components/agent/AgentConfigDialog.test.tsx` — Expected: FAIL
- [ ] **Step 4: 实现** — `findAgentDefForResource`（规则如 Interfaces）；`AgentConfigDialog` 的 `edit` / `configure` 分支：
  - 壳：`AgentFormDialog`（`title`：edit →「编辑智能体定义」；configure → `配置智能体：${def.iconEmoji} ${def.name}`）。
  - 左栏（edit）：`EmojiPicker` 与名称同行（`flex items-end gap-2`，名称输入撑满）、名称 `Input`、标识符只读 `Input readOnly`、描述 `Input`、`ProviderModelPicker`、`ThinkingOverrideControl`、系统提示词 textarea（`min-h-[150px] flex-1`）。
  - 左栏（configure）：图标静态方框（40px，非按钮）、名称 / 标识符 / 描述只读文本行（样式 `text-[13px] leading-[19.5px] text-primary py-[9.5px]`）、模型 / 思维模式可编辑、提示词 `readOnly` textarea。
  - 提交：edit 载荷 = 现状 `DefinitionEditor` 的 `updateDefinition` 入参 + `description`；configure 载荷 = `{ id, modelProviderId, modelName, thinkingJson }`；成功后 `onClose()`（edit 另 `loadDefinitions(activeWorkspaceId ?? undefined)`，与现状一致）。
  - 能力区：`CapabilityPanel mode={configure ? 'readonly' : 'edit'} quickFill value onChange pluginTools pluginChecked onPluginToggle`；edit 的 `pluginChecked` = `pluginTools.filter((t) => !deniedMatch(t.fullName, deniedTools)).map((t) => t.fullName)`，`onPluginToggle` = `computeDeniedTools` 换算（现状 `DefinitionEditor.tsx:231-253` 原样）。
- [ ] **Step 5: 接线 `ResourceLibraryView`** — `handleEditAgent` 与 `openPresetDialog` 改用 `findAgentDefForResource`；渲染：
  ```tsx
  {editingDef && <AgentConfigDialog mode="edit" def={editingDef} onClose={() => { setEditingDef(null); void load(); }} />}
  {presetTarget?.def && <AgentConfigDialog mode="configure" def={presetTarget.def} onClose={closePresetDialog} />}
  {presetTarget && !presetTarget.def && <EnablePresetDialog slug={presetTarget.slug} name={presetTarget.name} onClose={closePresetDialog} />}
  ```
  `EnablePresetDialog` 删除 `def` 入参与编辑分支（`isEdit` 恒 false：删 `def` 相关 state、`updateDefinition` 分支、`pendingRestartMember` 态与 `handleRestartNow`；保留启用模式全部行为）；其测试删去编辑模式用例。
- [ ] **Step 6: 删除 `DefinitionEditor.tsx` + 测试**（先对照附录 A 确认其 17 条用例已落位：create 相关 6 条 → Task 8，其余 → 本任务 Step 2）。
- [ ] **Step 7: 跑测试** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/agent-def-lookup.test.ts src/components/agent/AgentConfigDialog.test.tsx src/components/agent/EnablePresetDialog.test.tsx src/components/resource-library/ResourceLibraryView.test.tsx` — Expected: PASS（`ResourceLibraryView.test.tsx` 中涉及「配置 → EnablePresetDialog 编辑模式」的断言按新接线改写）
- [ ] **Step 8: Commit** — `git commit -am "feat(agent): 统一弹窗 AgentConfigDialog 的编辑 / 配置预置模式，删除 DefinitionEditor"`

---

### Task 8: `AgentConfigDialog` — create 模式与 fork；删 `AgentCreateWizard`

**Files:**
- Modify: `renderer/src/components/agent/AgentConfigDialog.tsx`
- Test: `renderer/src/components/agent/AgentConfigDialog.test.tsx`
- Modify: `renderer/src/components/agent/MembersPanel.tsx:114`
- Modify: `renderer/src/components/resource-library/ResourceLibraryView.tsx:334-338`
- Test: `renderer/src/components/agent/MembersPanel.test.tsx:244`
- Delete: `renderer/src/components/agent/AgentCreateWizard.tsx` + `.test.tsx`（对照附录 A）

**Interfaces:**
- Consumes: Task 7 `AgentConfigDialog`。
- Produces: 补全联合类型的 `create` 分支（签名见 Task 7 Interfaces）。

- [ ] **Step 1: 写失败测试** — 追加到 `AgentConfigDialog.test.tsx`（`createCustom` 桩返回 `{ id: 'u1', name, slug }`）。用例（迁移自 `AgentCreateWizard.test.tsx`）：
  - `create：标题「新建智能体」；无「标识符」字段；有「描述」字段；提交按钮「创建」`
  - `create：目录就绪后工具默认勾选 defaultOn 集（read_file 已勾，bash 未勾）`
  - `create：勾选 MCP / 技能后 createCustom 携带 defaultMcps / defaultSkills；工具载荷 = 目录 defaultOn 集`
  - `create：slug 由名称生成（「代码 审查员」→「代码-审查员」）；description 空时回落「自定义智能体: ${name}」`
  - `create：插件分组初始全部勾选（deniedTools 为空）；取消一个 → createCustom.deniedTools 含精确名`
  - `create：必填校验——名称 / 提示词空 →「名称和系统提示词不能为空」；模型未选 →「请选择模型供应商与模型」；页面无步进条`
  - `create：清空工具 → 拦截「至少勾选一个工具，或点「标准」快速填充」；只勾插件工具同样拦截`
  - `create：目录未就绪提交 →「工具目录加载中，请稍候再提交」且不调 createCustom`（沿用 `vi.resetModules()` + `getCatalog` 永不 resolve 的手法）
  - `create（library）：页脚提示「仅创建全局定义；加入具体工作空间请在「智能体成员」面板点「+ 添加智能体」」；无「设为默认」复选框；成功后 onSuccess + onClose`
  - `create（agentView）：页脚提示「创建后自动加入「${workspace.name}」」+「设为默认会话智能体」复选框（缺省不勾）；已有默认时显示「将替换现有默认」`
  - `create（agentView）：提交链 createCustom → addMember(ws.id, def.id) → 勾选时 setDefaultAgent(ws.id, member.instanceId) → loadDefinitions(ws.id)；成功后 onClose`
  - `create（agentView）：无激活工作空间 → 拦截「无激活工作空间，无法加入成员」，不调 createCustom`
  - `fork：标题「复制为自定义智能体」；名称 = seed.name + ' 副本'；描述 / 图标 / 提示词 / 工具 / MCP / 技能全量预填；快速填充三档都不高亮；提交载荷 = 预填集`
- [ ] **Step 2: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/AgentConfigDialog.test.tsx` — Expected: 新用例 FAIL
- [ ] **Step 3: 实现** — `create` 分支：state 同原向导（`name / description / iconEmoji / prompt / providerId / modelName / modelCapability / thinkingJson / deniedTools / capabilities / setAsDefault`）；目录就绪后 `capabilities.tools` 为空且用户未改动时灌入 `safeMinimum`（一次性 effect，参照 `DefinitionEditor.tsx:63-71`）；`seed` 存在时不灌（全量预填）；校验顺序：名称 / 提示词 → 供应商 / 模型 → agentView 无工作空间 → 目录未就绪 → 内置工具非空；提交 `ipc.agent.createCustom({ …, scope: 'global', deniedTools })`；成功链同用例；页脚左侧用 `Checkbox` 原子件；`loadDefinitions` / `addMember` / `setDefaultAgent` 取自 store（同原向导）。
- [ ] **Step 4: 接线** — `MembersPanel.tsx:114`：`<AgentConfigDialog mode="create" source="agentView" onClose={() => setCreateOpen(false)} />`；`ResourceLibraryView.tsx:334-338`：`<AgentConfigDialog mode="create" source="library" seed={forkSeed ?? undefined} onClose={() => { setCreateAgentOpen(false); setForkSeed(null); void load(); }} onSuccess={() => void load()} />`；`MembersPanel.test.tsx:244` 改为断言渲染 `AgentConfigDialog`（`vi.mock('./AgentConfigDialog')`）且 props `mode='create'` / `source='agentView'`。
- [ ] **Step 5: 删除 `AgentCreateWizard.tsx` + 测试**（对照附录 A：13 条用例中 11 条落位于本任务 Step 1，「四步流转」「上一步回退」不迁）。
- [ ] **Step 6: 跑测试** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/agent/AgentConfigDialog.test.tsx src/components/agent/MembersPanel.test.tsx src/components/resource-library/ResourceLibraryView.test.tsx` — Expected: PASS
- [ ] **Step 7: Commit** — `git commit -am "feat(agent): 统一弹窗的新建与复制为自定义，删除 4 步向导"`

---

### Task 9: 详情卡 `AgentCapabilityCard`

> **前置门禁（P1）：开工前请用户过目 `.omo/previews/2026-12-03-agent-config-ui-b-rev2.html` 第 8 节「详情卡补充状态」；未确认不写本任务的产品代码。**

**Files:**
- Create: `renderer/src/components/resource-library/AgentCapabilityCard.tsx`
- Test: `renderer/src/components/resource-library/AgentCapabilityCard.test.tsx`
- Modify: `renderer/src/components/resource-library/ResourceDetail.tsx:171-247, 407-441`
- Test: `renderer/src/components/resource-library/ResourceDetail.test.tsx:195, 348, 369`

**Interfaces:**
- Consumes: Task 2 `CapabilityChip`（`size="sm"`，不传 `onChange`）、`categoryIcon`；Task 7 `findAgentDefForResource`；`useToolCatalog` / `usePluginTools`。
- Produces: `export function AgentCapabilityCard(props: { item: ResourceItem }): JSX.Element | null;`（查不到定义的非 builtin 项返回 `null`）。

- [ ] **Step 1: 写失败测试** — `AgentCapabilityCard.test.tsx`（桩：`ipc.agent.list` / `resource.previewBuiltinPreset` / `resource.list` / `tools.getCatalog` / `plugin.listAssembledTools` / `provider.listModels`；`useProviderStore.setState({ providers: [...] })`）：
  - `custom：工具按目录分组、只列已启用，组头 n/m；模型卡显示供应商名，不出现裸 UUID（D4）`
  - `custom：providers 拉取失败 → 模型行回退显示 providerId（不空白）`
  - `custom：plugin: 引用归入「插件 · {pluginName}」组；不在目录的名字归入末尾「未识别」组（显示原名）`
  - `custom：MCP / 技能显示名取 resource.list 的 name；查不到回退 slug；为空显示「无」`
  - `custom：提示词默认两行截断，点「展开」显示全文，再点收起`
  - `custom：技术信息默认折叠；展开后显示标识符 / 提示词哈希 / 版本 / 上传时间`
  - `builtin 未启用：数据来自 previewBuiltinPreset；模型卡「未配置」+「启用时选择模型」`
  - `builtin 已启用：模型卡 = 定义行 provider/model`
  - `marketplace 已装：按 findAgentDefForResource 命中定义 → 出卡；未命中 → 渲染为空`
  - `加载中「能力信息加载中…」；任一数据源失败 →「能力信息加载失败：${message}」且不崩`
- [ ] **Step 2: 跑测试确认失败** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/AgentCapabilityCard.test.tsx` — Expected: FAIL
- [ ] **Step 3: 实现卡片** — 卡片自带数据映射（`useToolCatalog` / `usePluginTools(activeWorkspaceId)` / `ipc.agent.list` / `previewBuiltinPreset` / `resource.list` / 供应商名解析）；版式（384 面板，自上而下）：模型卡 → 工具 n / 总数（每组一行组头 + 已启用名牌）→ MCP n → 技能 n → 系统提示词（两行 + 展开切换）→ 技术信息折叠行。模型行的 D4 行为沿用 `ResourceDetail.tsx:189-203` 现有逻辑（providers 为空时拉一次，失败回退 UUID）。
- [ ] **Step 4: 接线 `ResourceDetail`** — agent 分支（custom `defPreview` effect 与 `<pre>`、builtin `presetPreview` 分支、custom 的「System Prompt Hash」块）替换为 `{isAgent && <AgentCapabilityCard item={item} />}`；非 agent 分支与页脚按钮不动；「配置预览」段标题仅对非 agent 项渲染。
- [ ] **Step 5: 改写 `ResourceDetail.test.tsx` 三条** — 195：「custom Agent: 能力卡在场，技术信息展开后显示 system prompt hash 与上传时间」；348：「D4: 能力卡模型行显示供应商名称，不出现裸 UUID」；369：「D4 错误路径: 供应商列表拉取失败 → UUID 原样直出」。
- [ ] **Step 6: 跑测试** — Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/resource-library/AgentCapabilityCard.test.tsx src/components/resource-library/ResourceDetail.test.tsx` — Expected: PASS
- [ ] **Step 7: Commit** — `git commit -am "feat(resource-library): 智能体详情能力卡（只列已启用）"`

---

### Task 10: 删除 `CapabilityTabs` / `ToolPickerPanel`，全量验证

**Files:**
- Delete: `renderer/src/components/agent/CapabilityTabs.tsx` + `.test.tsx`、`renderer/src/components/agent/ToolPickerPanel.tsx` + `.test.tsx`

- [ ] **Step 1: 确认零引用** — Run: `grep -rn "CapabilityTabs\|ToolPickerPanel" renderer/src --include="*.ts" --include="*.tsx"` — Expected: 只剩这四个文件自身与注释里的历史提法
- [ ] **Step 2: 删除四个文件；顺手修注释** — `EmojiPicker.tsx:7`、`ProviderModelPicker.tsx:22` 等处对已删组件的注释引用改为 `AgentConfigDialog`
- [ ] **Step 3: 类型检查与 lint** — Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint` — Expected: 0 error
- [ ] **Step 4: renderer 全量** — Run: `cd renderer && npx pnpm@9.0.0 vitest run` — Expected: 全绿；记录汇总行文件数 / 用例数
- [ ] **Step 5: Commit** — `git commit -am "refactor(agent): 删除 CapabilityTabs 与 ToolPickerPanel（由 CapabilityPanel 取代）"`

---

### Task 11: P1 验收与文档

**Files:**
- Modify: `.omo/feature-matrices/2026-12-03-agent-config-ui.md`（W5 回填）
- Modify: `docs/dev/design-system.md`（§4 原子件清单加 `CapabilityChip`；加「agent 域组件」一段）
- Modify: `AGENTS.md`（项目概述加一条；关键文档加一行；测试计数行追加）

- [ ] **Step 1: 启动 dev** — Run: `npx pnpm@9.0.0 dev` — Expected: App 起来
- [ ] **Step 2: 定值核对（属性级）** — 打开「编辑智能体定义」，DevTools 按 rev2 定值清单逐项 `getComputedStyle` / `getBoundingClientRect`，结果填进矩阵「验收回填」：弹窗宽 840；左栏宽 264、栏间距 20；面板高 628（`flex: 0 1 628px`，R-P15）、内边距 12、圆角 8；目录宽 148、目录项高 28；名牌高 28、字号 13；分组行组头→名牌 12px、组间 12px（工具页签单组视图另有名牌滚动区顶部 6px 内边距，视觉合计 16px，R-P21）；搜索框高 30；页脚按钮高 36；切到 MCP 页签后面板高度仍为 628。
- [ ] **Step 3: 真机行为核对 + 明暗截图** — 编辑（搜索「任务」看目录过滤与「全部结果」）→ MCP / 技能页签 → 配置预置（只读）→ 新建（快速填充「标准」高亮；页脚提示 + 复选框）→ 成员编辑（虚线 / + 标记）→ 详情（custom / 预置已启用 / 预置未启用）；每步明亮与暗黑各截一张，与 rev2 对应帧并排贴进矩阵。
- [ ] **Step 4: 矮窗口检查（600 高）** — 窗口高调到 600：右栏面板高 ≤ 可用高度、目录可滚、说明条与「保存」可达、左栏可独立滚动；截图。
- [ ] **Step 5: 文档** — `design-system.md` 登记；`AGENTS.md` 三处更新（测试计数用 Step 10.4 记下的数）。
- [ ] **Step 6: AOCI 维护** — 受管理对象已到最终稳定态：按 AGENTS.md「AOCI 仓库认知」调用一次 `aoci_maintain`，按返回的 Plan / Guide 处理候选条目（新文件需创作 Entry，被删文件按 Guide 处理）。
- [ ] **Step 7: Commit** — `git commit -am "docs: 智能体配置界面统一的验收回填与设计系统登记"`

---

## 附录 A 行为锁迁移表

删旧测试前逐条对照；「不迁」= 形态已消失，行为本身不存在。

| 旧文件（用例数） | 去向 | 不迁 |
|---|---|---|
| `ToolPickerPanel.test.tsx`（19） | Task 4：折叠分组 4 条 → 目录导航 / 三态 / 勾选；搜索 4 条 → 搜索（「命中片段高亮」改为「不做高亮」）；插件 3 条 → 插件分组；快捷按钮与状态 3 条 → 快速填充 / 只读 / 目录失败；目录只含能力工具 4 条 → 伴随与底部说明行 | — |
| `CapabilityTabs.test.tsx`（31） | Task 4：页签结构 / 加载态与错误态 / edit 模式勾选与快捷按钮；Task 5：MCP / 技能列表、只读、override | 「默认显示工具 Tab（含文件类别 emoji）」改为 lucide 图标断言；override 三条「默认值提示文案」→ 图例行（Task 6） |
| `DefinitionEditor.test.tsx`（17） | Task 7：edit 模式 3 条、空工具集守卫（edit）1 条、thinkingJson 存活锁 1 条、插件门控 3 条；`computeDeniedTools` 纯函数 1 条留在 `capability-helpers.test.ts` 不动；Task 8：create 模式 5 条、空工具集守卫（create）1 条 | configure「builtin 提示文案」1 条（文案已删） |
| `AgentCreateWizard.test.tsx`（13） | Task 8：候选仅已装、MCP / 技能载荷、标准档载荷、自定义档分组、空工具集守卫、目录未就绪守卫、fork 3 条、agentView 4 条 | 「四步流转」「上一步回退保留已填内容」2 条 |
| `MemberEditDialog.test.tsx`（26） | Task 6：全部保留，只改 215 行 1 条 + 插件 5 条的取元素方式 | — |
| `EnablePresetDialog.test.tsx`（8） | Task 7：编辑模式 1 条 → `AgentConfigDialog.test.tsx` configure；其余 7 条不动 | — |
| `ResourceDetail.test.tsx`（agent 相关） | Task 9：195 / 348 / 369 改写；71（builtin README）与 91（marketplace README）不动——若其夹具 `type === 'agent'`，补 `previewBuiltinPreset` 桩 | — |
| `MembersPanel.test.tsx:244`、`ResourceLibraryView.test.tsx` | Task 8 / Task 7 分别改 mock 与断言 | — |

## 附录 B Review Focus 落位

| # | 风险 | 落位 |
|---|---|---|
| 1 | 600 高窗口被裁 | Task 1 类名契约测试；Task 11 Step 4 真机 |
| 2 | 键盘可达 | Task 2「键盘可达」；Task 4 键盘用例 |
| 3 | 历史数据误报未识别 | Task 3 `unrecognizedTools` / `applyQuickFill`；Task 4 未识别提示 |
| 4 | 搜索只有空格 | Task 3 `matchesQuery`；Task 4「只有空格的搜索词」 |
| 5 | 目录失败 / 未就绪 | Task 4 错误态；Task 7「目录加载失败仍可保存原值」；Task 8「目录未就绪提交守卫」 |
