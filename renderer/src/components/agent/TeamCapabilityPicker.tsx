// renderer/src/components/agent/TeamCapabilityPicker.tsx
//
// 团队附加能力选择器（2026-12-01 团队作用域设计 §8）：「MCP / 技能」两个页签。
// 与 CapabilityTabs（已删除；成员/定义级能力，本地暂存 + 保存时提交）不同，本组件
// **写穿**：勾选即经 store 增删（team_capabilities 表），不做本地暂存、
// 不走「保存」按钮；受控 value 由调用方从 store.listTeamCapabilities 读回。
// 候选池照 CapabilityPanel 的 MCP / 技能页签做法拉 ipc.resource.list，只列
// installed && !pluginDisabled 项（slug 即 ref）；技能候选再排除 plugin 来源——
// 主进程的团队能力校验只认 listInstalled（内置 / hub / 自定义），插件技能挂不上
// 团队，列出来只会「勾了必报错」（技能库界面优化 2026-12-04，预览附录 C10）。
// 技能页签按分类分组渲染（groupSkillsByCategory：系统预置 → 其余按名称 → 未分类），
// 组头 = 三态勾选框 + 文件夹图标 + 分类名 + 计数 n/m（同 CapabilityPanel 技能页签的
// 组头口径，预览附录 C9/C10）；组头勾选 = 整组写穿——组内尚未处于目标状态的技能
// 按列表顺序逐条写，中途失败即停（行内错误），收尾 onChanged 只重读一次。MCP 页签
// 保持平铺、逻辑不变。页签头沿用旧文字下划线页签节律
// （原 CapabilityTabs，已删除）。
// 不可用组（T5 / 评审 Important 1）：value 里列不出来又移除不掉的死引用合并
// 单列、可移除——两类来源在形态 A（插件 MCP、插件在本 workspace 停用）下
// 分叉：① unresolved*（主进程判定：技能未安装 / MCP 未注册 / 插件停用）
// 标「已失效」；② 候选拉取成功后既不在候选 slug 集、也不在 unresolved* 的
// ref（候选口径差 / 拉取口径差）标「不可用」。候选拉取成功落定（loaded）前
// 不判 ②（加载窗口里把已选项闪成不可用是假阳性）；拉取失败不判 ② 且行内
// 报错。组头与移除按钮 aria-label 统一「不可用」口径（T6 措辞统一）。
// 候选拉取失败时（T6 可选项）：已选但无法对照候选域的 ref 单列「无法核对」
// 组——不判死、保留移除按钮；空态不声称「尚未注册」。组与空态派生自独立的
// 拉取失败态（candidatesFailed，修复波 M7）——写穿错误清不掉它们。页签计数 X =
// selected ∩ 候选 slug（X ≤ Y 由构造保证，杜绝「2/1」）。
// 失败（如 ref 已下线被人话拒绝）→ 行内错误文案，并调 onChanged() 重读
// 清单让勾选态回到真实值；请求进行中全部 checkbox / 移除按钮禁用（防连点乱序）。
import { useEffect, useState } from 'react';
import { Check, Folder, Minus, X } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { Badge } from '../ui/Badge';
import { IconButton } from '../ui/IconButton';
import { FOCUS_RING_CLASSES } from './CapabilityChip';
import { groupSkillsByCategory, triState } from './capability-panel-model';
import type { TriState } from './capability-panel-model';
import type { ResourceItem, TeamCapabilities, TeamCapabilityType } from '../../ipc/types';

type Tab = Extract<TeamCapabilityType, 'mcp' | 'skill'>;

const TAB_LABELS: Record<Tab, string> = {
  mcp: 'MCP',
  skill: '技能',
};

const EMPTY_STATE: Record<Tab, string> = {
  mcp: '尚未注册任何 MCP',
  skill: '尚未安装任何技能',
};

/**
 * 技能组头（技能库界面优化 2026-12-04，预览附录 C9 / C10：同 CapabilityPanel 技能
 * 页签的组头口径）：三态勾选框 + 文件夹图标（统一文件夹，不按来源区分）+ 组名 +
 * 计数 n/m。勾选框结构与 CapabilityPanel.GroupHead 一致（视觉隐藏的原生 checkbox
 * 留在无障碍树里，盒子与焦点环由 label 承担）；本组件多一个 disabled——写穿单飞闸
 * 期间组头与行一样禁用。
 */
function SkillGroupHead({ label, state, count, disabled, onToggle }: {
  label: string;
  state: TriState;
  count: string;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}): JSX.Element {
  return (
    <div className="flex h-7 shrink-0 items-center gap-1.5">
      <label
        className={cn(
          'relative flex shrink-0 select-none items-center',
          disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
          FOCUS_RING_CLASSES,
        )}
      >
        <input
          type="checkbox"
          aria-label={`启用 ${label} 全部技能`}
          checked={state === 'all'}
          disabled={disabled}
          ref={(el) => {
            if (el) el.indeterminate = state === 'some';
          }}
          onChange={(e) => onToggle(e.target.checked)}
          className="pointer-events-none absolute h-px w-px opacity-0"
        />
        <span
          aria-hidden
          className={cn(
            'flex h-3.5 w-3.5 items-center justify-center rounded-[3px] border',
            state === 'none' ? 'border-strong' : 'border-accent-500 bg-accent-500 text-inverse',
          )}
        >
          {state === 'all' && <Check size={10} strokeWidth={2.5} />}
          {state === 'some' && <Minus size={10} strokeWidth={2.5} />}
        </span>
      </label>
      <Folder size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
      {/* D3 修复轮：组名单行截断（省略号 + title 全名），计数 shrink-0 恒在、行高不变——
          与 CapabilityPanel.GroupHead 同一类名（同一视觉） */}
      <span className="min-w-0 truncate text-[13px] font-medium text-primary" title={label}>{label}</span>
      <span className="shrink-0 text-[11.5px] text-tertiary">{count}</span>
    </div>
  );
}

/** 候选行（MCP 平铺与技能分组共用，样式不变）：复选框（aria-label = slug）+ 名称 + slug */
function CandidateRow({ item, checked, disabled, onToggle }: {
  item: ResourceItem;
  checked: boolean;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}): JSX.Element {
  return (
    <label className="flex items-center gap-1 text-xs text-secondary">
      <input
        type="checkbox"
        aria-label={item.slug}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onToggle(e.target.checked)}
      />
      {item.name}
      <span className="text-tertiary">({item.slug})</span>
    </label>
  );
}

export interface TeamCapabilityPickerProps {
  teamId: string;
  /** 当前能力清单（调用方从 store.listTeamCapabilities 读回后传入） */
  value: TeamCapabilities;
  /** 清单变化后的回调（增删成功后触发，调用方据此重读） */
  onChanged: () => Promise<void>;
}

export function TeamCapabilityPicker({ teamId, value, onChanged }: TeamCapabilityPickerProps) {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const { addTeamCapability, removeTeamCapability } = useAgentStore();
  const [tab, setTab] = useState<Tab>('mcp');
  const [mcps, setMcps] = useState<ResourceItem[]>([]);
  const [skills, setSkills] = useState<ResourceItem[]>([]);
  /**
   * 候选拉取是否成功落定（评审 Important 1）。落定前不把任何 ref 判「不可用」
   * ——加载窗口里把已选项闪成不可用是假阳性；拉取失败时保持 false（已选项
   * 不被判死），错误落行内文案。
   */
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  /** 候选拉取是否失败（修复波 M7）：与写穿错误（error）分道——组与空态的派生
   *  只认本状态，写穿入口开局 setError(null) 不再把「无法核对」组清掉、空态也
   *  不会在拉取失败时误声称「尚未注册」。effect 每轮重拉先复位。 */
  const [candidatesFailed, setCandidatesFailed] = useState(false);
  /** 请求进行中（写穿的单飞闸：全部 checkbox 禁用，防连点造成乱序） */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 候选池：已注册 MCP + 已安装技能（仅展示用，不影响勾选态；plugin 源停用项不列）。
  // 两类一起拉：candidatesLoaded 语义 = 「候选域齐了」，避免一先一后的窗口里误判
  // 不可用。拉取失败 → 行内错误（与写穿错误同一处）+ 独立失败态（M7），
  // candidatesLoaded 保持 false。
  useEffect(() => {
    const wsId = workspace?.id;
    let cancelled = false;
    setCandidatesLoaded(false);
    setCandidatesFailed(false);
    Promise.all([
      ipc.resource.list({ type: 'mcp', workspaceId: wsId }),
      ipc.resource.list({ type: 'skill', workspaceId: wsId }),
    ])
      .then(([mcpItems, skillItems]) => {
        if (cancelled) return;
        setMcps(mcpItems.filter((i) => i.installed && !i.pluginDisabled));
        // 技能候选再排除 plugin 来源：主进程团队能力校验只认 listInstalled（内置 /
        // hub / 自定义），插件技能挂不上团队——列出来但勾了必报错，干脆不列（任务 12）
        setSkills(skillItems.filter((i) => i.installed && !i.pluginDisabled && i.source !== 'plugin'));
        setCandidatesLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setCandidatesFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace?.id]);

  /**
   * 单条写穿（勾选 = 加，取消 = 删），不带 busy / onChanged——闸门与重读由调用方
   * 统一包（单条勾选与整组勾选都走这里，写法只有一份）。
   */
  async function writeOne(type: TeamCapabilityType, slug: string, checked: boolean): Promise<void> {
    if (checked) await addTeamCapability(teamId, type, slug);
    else await removeTeamCapability(teamId, type, slug);
  }

  /** 勾选 = 加；取消 = 删（写穿）。失败 → 行内错误 + onChanged 重读回落勾选态 */
  async function toggle(type: TeamCapabilityType, slug: string, checked: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await writeOne(type, slug, checked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // busy 闸门覆盖 onChanged 重读窗口（评审 I-3 顺手项）：重读完成前保持
      // 禁用——重读落定前连点会读到旧清单，勾选态乱序
      try {
        await onChanged();
      } finally {
        setBusy(false);
      }
    }
  }

  /**
   * 整组勾选（技能页签组头，任务 12）：置 busy → 对组内**尚未处于目标状态**的技能
   * 按列表顺序逐条 writeOne——中途任何一条失败即停（行内错误落那条的错误，后面的
   * 不再写）→ finally 里 onChanged 只重读一次 → 清 busy。目标状态对照取进入时的
   * value 快照：写穿期间 value 不变（onChanged 收尾才重读），组内每条至多写一次。
   */
  async function toggleGroup(type: TeamCapabilityType, items: ResourceItem[], checked: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const selectedAtStart = type === 'mcp' ? value.mcps : value.skills;
    try {
      for (const item of items) {
        if (selectedAtStart.includes(item.slug) === checked) continue;
        try {
          await writeOne(type, item.slug, checked);
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
          break;
        }
      }
    } finally {
      // 与 toggle 同款闸门：重读完成前保持禁用（防读到旧清单乱序）
      try {
        await onChanged();
      } finally {
        setBusy(false);
      }
    }
  }

  const items = tab === 'mcp' ? mcps : skills;
  const selected = tab === 'mcp' ? value.mcps : value.skills;
  // 技能页签按分类分组（组序与组内顺序由模型定：系统预置 → 其余按名称 → 未分类）；
  // MCP 页签保持平铺，不分组建模。
  const skillGroups = tab === 'skill' ? groupSkillsByCategory(skills) : [];
  const candidateSlugs = items.map((i) => i.slug);
  // ① 主进程判定的已失效（技能未安装 / MCP 未注册 / 插件停用 MCP——DB 口径）
  const unresolvedRefs = tab === 'mcp'
    ? (value.unresolvedMcps ?? [])
    : (value.unresolvedSkills ?? []);
  // ② 形态 A 兜底（评审 Important 1，picker 侧结构性消除）：已选但既不在候选
  // slug 集、也不在 unresolved* 的 ref——候选池与主进程口径分叉时（插件停用的
  // 插件 MCP 等）不靠主进程口径也能可见可移除。candidatesLoaded 前不判。
  const unusableRefs = candidatesLoaded
    ? selected.filter((ref) => !candidateSlugs.includes(ref) && !unresolvedRefs.includes(ref))
    : [];
  // 组 = 两类合并；①标「已失效」、②标「不可用」，组头统一「不可用（N）」
  const deadRefs = [...unresolvedRefs, ...unusableRefs];

  /** 候选拉取失败时的「无法核对」组（T6 可选项落地）：已选但既不在 unresolved*、
   *  又无候选域可对照的 ref——既不能证明可用也不能证明不可用，单列并保留移除
   *  按钮（引用不可见则永远清不掉）。派生自独立的 candidatesFailed（M7）：
   *  写穿入口开局 setError(null) 不再把它清掉。 */
  const unverifiableRefs = candidatesFailed
    ? selected.filter((ref) => !unresolvedRefs.includes(ref))
    : [];

  /** 移除不可用组的引用（写穿）：失败 → 同一处行内错误 + onChanged 重读回落 */
  async function removeUnresolved(type: TeamCapabilityType, slug: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await removeTeamCapability(teamId, type, slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // 与 toggle 同款闸门：重读完成前保持禁用（防读到旧清单乱序）
      try {
        await onChanged();
      } finally {
        setBusy(false);
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {/* 顶部说明（设计 §8：能力只对从本团队发起的会话生效；生效时机如实提示） */}
      <div className="text-xs text-tertiary">
        团队附加能力只在从本团队发起的会话里生效；成员自身的配置不变。改动在该团队的空闲回合后生效。
      </div>

      {/* Tab 头（样式沿用原 CapabilityTabs 的文字下划线节律，组件已删除）；X = selected ∩ 候选 slug（评审
          Important 1）：X ≤ Y 由构造保证，杜绝「已选 > 候选」 */}
      <div className="flex gap-1 border-b border-subtle">
        {(['mcp', 'skill'] as const).map((t) => {
          const tabCandidates = t === 'mcp' ? mcps : skills;
          const tabSelected = t === 'mcp' ? value.mcps : value.skills;
          const selectedCount = tabSelected.filter((ref) =>
            tabCandidates.some((c) => c.slug === ref),
          ).length;
          return (
            <button
              key={t}
              type="button"
              className={cn(
                'text-xs px-2.5 py-1 -mb-px border-b-2 transition-colors',
                tab === t
                  ? 'border-accent-500 text-accent-600 dark:text-accent-300'
                  : 'border-transparent text-secondary hover:text-primary',
              )}
              onClick={() => setTab(t)}
            >
              {TAB_LABELS[t]}
              <span className="ml-1 text-tertiary" title={`已选 ${selectedCount} / 候选 ${tabCandidates.length}`}>
                {selectedCount}/{tabCandidates.length}
              </span>
            </button>
          );
        })}
      </div>

      {/* 候选列表：MCP 平铺；技能按分类分组（组头三态整组勾选 + 行不变）。slug 即
          ref，勾选态按 value 判定 */}
      <div className="flex flex-col gap-1">
        {items.length === 0 ? (
          <div className="text-xs text-tertiary">
            {candidatesFailed
              ? // 候选拉取失败：候选域不完整，不声称「尚未注册」（避免把拉取失败
                // 误读成「没有候选」）；已选项的去留在下方「无法核对」组呈现。
                // 无主动重试入口（重试 = 重开面板 / 切换工作空间触发重拉），文案
                // 不做「可重试」承诺（修复波 M7）
                '候选清单拉取失败，已选项暂无法核对（可移除）'
              : deadRefs.length > 0
                ? `${EMPTY_STATE[tab]}；另有 ${deadRefs.length} 个不可用引用`
                : EMPTY_STATE[tab]}
          </div>
        ) : tab === 'skill' ? (
          // 技能页签：分类分组（任务 12，预览附录 C10）——组头在上、行在下；
          // 三态与计数按「组内全部候选」算，已选但不在候选里的引用不算（它们
          // 属于「不可用 / 无法核对」组）
          <div className="flex flex-col gap-2">
            {skillGroups.map((group) => {
              const checkedCount = group.items.filter((i) => selected.includes(i.slug)).length;
              return (
                <div key={group.key} className="flex flex-col gap-1">
                  <SkillGroupHead
                    label={group.label}
                    state={triState(checkedCount, group.items.length)}
                    count={`${checkedCount}/${group.items.length}`}
                    disabled={busy}
                    onToggle={(next) => void toggleGroup(tab, group.items, next)}
                  />
                  {group.items.map((item) => (
                    <CandidateRow
                      key={item.slug}
                      item={item}
                      checked={selected.includes(item.slug)}
                      disabled={busy}
                      onToggle={(next) => void toggle(tab, item.slug, next)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        ) : (
          items.map((item) => (
            <CandidateRow
              key={item.slug}
              item={item}
              checked={selected.includes(item.slug)}
              disabled={busy}
              onToggle={(next) => void toggle(tab, item.slug, next)}
            />
          ))
        )}

        {/* 不可用组（T5 / 评审 Important 1）：两类死引用合并展示——① unresolved*
            （主进程判定）标「已失效」；② 不在候选 slug 集的 ref（形态 A：候选池
            与主进程口径分叉，如插件停用的插件 MCP；含候选拉取口径差）标「不可用」。
            都可见 + 可移除，不再有「不生效、不可见、不可移」的隐形引用。 */}
        {deadRefs.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="text-xs text-status-warning">不可用（{deadRefs.length}）</div>
            {deadRefs.map((slug) => (
              <div key={slug} className="flex items-center gap-1.5 text-xs text-secondary">
                <span>{slug}</span>
                <Badge tone="warning">
                  {unresolvedRefs.includes(slug) ? '已失效' : '不可用'}
                </Badge>
                <IconButton
                  aria-label={`移除不可用引用：${slug}`}
                  size="sm"
                  disabled={busy}
                  className="ml-auto text-tertiary hover:text-status-error"
                  onClick={() => void removeUnresolved(tab, slug)}
                >
                  <X size={16} strokeWidth={1.75} aria-hidden />
                </IconButton>
              </div>
            ))}
          </div>
        )}

        {/* 候选拉取失败时的「无法核对」组（T6 可选项）：已选但无候选域可对照的
            ref——不判死（加载失败窗口把已选项闪成不可用是假阳性），只如实标注
            「无法核对」并保留移除按钮（引用不可见则永远清不掉）。 */}
        {unverifiableRefs.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="text-xs text-status-warning">无法核对（{unverifiableRefs.length}）</div>
            {unverifiableRefs.map((slug) => (
              <div key={slug} className="flex items-center gap-1.5 text-xs text-secondary">
                <span>{slug}</span>
                <Badge tone="warning">无法核对</Badge>
                <IconButton
                  aria-label={`移除无法核对引用：${slug}`}
                  size="sm"
                  disabled={busy}
                  className="ml-auto text-tertiary hover:text-status-error"
                  onClick={() => void removeUnresolved(tab, slug)}
                >
                  <X size={16} strokeWidth={1.75} aria-hidden />
                </IconButton>
              </div>
            ))}
          </div>
        )}

        {/* 行内错误（写穿 / 候选拉取失败时展示；onChanged 已重读清单，勾选态回落真实值） */}
        {error && <div className="text-xs text-status-error">{error}</div>}
      </div>
    </div>
  );
}
