// renderer/src/components/resource-library/ResourceCard.tsx
// 资源库卡片（2026-10-23 卡片化 + 流式布局，P1 预览批准定值）——取代紧凑行
// （spec 2026-09-22 §6.1 行形态退役；当时否决卡片的「状态难承载」由底栏
// 左状态/右操作双簇解决）。结构：
//   头：emoji/类型图标 + 名称(truncate) + 来源徽章（右贴，与行内「徽章紧随名称」
//       不同——卡片头部横向空间按弹性分配，右贴避免名称截断宽度被挤压）。
//       技能卡（2026-12-04 技能库界面优化 C2 预览定值）例外：名称行只有图标 + 名称，
//       来源徽章下移到第二行与分类标签同行（名称行让位给分类信息）。
//   第二行（仅技能卡）：分类标签（Folder 12px + 分类名，11px / 高 18px /
//       bg-surface-3 + text-secondary / 左右内边距 6px）+ 右贴来源徽章；
//       与名称行间距 4px（容器 gap-2 内用 -mt-1）。
//   身：描述两行截断（min-h-9 保证同行卡片底栏对齐）
//   底栏：状态标记簇居左（插件停用/目录缺失/已启用/已安装/已禁用）、
//         操作簇居右（开关/安装/启用/编辑/配置/停用/删除图标钮）。
// 全部条件渲染 1:1 迁移自 ResourceRow，零行为变更。
// 操作按钮点击 stopPropagation 防冒泡到卡片 onSelect。
// 键盘可达（2D 升级）：卡片 role=button 可聚焦，Enter/Space 选中，
// ←→↑↓/Home/End 网格导航（列数按 offsetTop 分组动态推导——详情面板拖宽/
// 窗口缩放引起重排后列数变化，不写死）。
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Check, Folder, RefreshCw, Trash2 } from 'lucide-react';
import type { ResourceItem } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { compareVersions } from '../../lib/version-compare';
import { UNAVAILABLE_LABEL } from '../../lib/member-status';
import { skillCategoryOf } from '../agent/capability-panel-model';
import { Badge, BADGE_TONE_CLASSES } from '../ui/Badge';
import { SourceBadge } from './SourceBadge';
import { Switch } from '../ui/Switch';
import { TYPE_ICON } from './type-icons';
import { canPublishToHub, resolveHubOwnership, type HubSlugOwnership } from './publish-entry';
import { useArmedConfirm } from '../workgroup/useArmedConfirm';

interface ResourceCardProps {
  item: ResourceItem;
  selected: boolean;
  onSelect: (id: string) => void;
  /** 可选安装回调；仅当 item.installable && !item.installed 时渲染按钮 */
  onInstall?: (id: string) => void;
  /** 可选删除回调；仅当 item.installed && item.removable 时渲染按钮 */
  onDelete?: (id: string) => void;
  /** builtin agent 未启用时的「启用」回调（弹 EnablePresetDialog） */
  onEnable?: (id: string) => void;
  /** custom agent 的编辑入口（仅 type=agent && source=custom && installed） */
  onEdit?: (id: string) => void;
  /** builtin 已启用 / marketplace 已装 agent 的配置入口 */
  onConfigure?: (id: string) => void;
  /** builtin agent 停用入口（2026-10-10：卡片与详情面板对称；影响面确认挂 View 层） */
  onDisable?: (id: string) => void;
  /** 插件工作空间级启停（spec 2026-10-21 §9①：卡内开关；View 层接 store.setPluginEnabled） */
  onTogglePlugin?: (item: ResourceItem, next: boolean) => void;
  /** 发布到 momo-hub 入口（M2.2 Task 2 起 canPublishToHub 单点门控：custom 四类型 + marketplace 已装 skill） */
  onPublishToHub?: (item: ResourceItem) => void;
  /**
   * 从 momo-hub 下架入口（M3.4 §2.4，spec 2026-10-29）：**仅 hub 来源卡**渲染
   * （消费面矩阵——builtin/custom/marketplace 卡零变化）；armed-confirm 两步
   * 确认（uninstall 模板「再次点击确认」3s 窗口），确认文案含 slug 与
   * 「已安装节点不受影响」。
   */
  onUnpublishFromHub?: (item: ResourceItem) => void;
  /** hub 是否已接入（enrolled）——false 时发布/下架入口禁用 + title 引导 */
  hubEnrolled?: boolean;
  /** hub 发布事件带来的最新版本表（key `${type}:${slug}` → 版本；角标判定源） */
  hubUpdates?: Record<string, string>;
  /** 该类型是否已成功拉取过 hub 目录（三态：未播种且无事件时不显示「已是最新」） */
  hubSeeded?: boolean;
  /** M5.0 目录归属行（同 type+slug 条目；undefined = 目录无此条目/归属未知） */
  hubOwnership?: HubSlugOwnership & { version: string };
  /** M5.0 本机节点 id（null = 未接入 → 归属判 unknown，按钮保留） */
  hubSelfNodeId?: string | null;
}

/** 网格焦点移动：pick 基于全量卡片数组、当前索引与「当前行的列数」给出目标卡。
 *  列数 = 与当前卡片 offsetTop 相同的卡片数（同一视觉行）——响应式重排后自动
 *  跟随，无硬编码列数；拿不到布局信息（全 0）时退化为全体一行，↑↓ 跳界由
 *  调用方钳制兜底。 */
function moveFocus(
  current: HTMLElement,
  pick: (cards: HTMLElement[], idx: number, columns: number) => HTMLElement | undefined,
): void {
  const grid = current.parentElement;
  if (!grid) return;
  const cards = Array.from(
    grid.querySelectorAll<HTMLElement>('[data-testid^="resource-card-"]'),
  );
  const columns = cards.filter((c) => c.offsetTop === current.offsetTop).length || 1;
  pick(cards, cards.indexOf(current), columns)?.focus();
}

export function ResourceCard({
  item, selected, onSelect, onInstall, onDelete, onEnable, onEdit, onConfigure, onDisable, onTogglePlugin,
  onPublishToHub, onUnpublishFromHub, hubEnrolled, hubUpdates, hubSeeded, hubOwnership, hubSelfNodeId,
}: ResourceCardProps) {
  const TypeIcon = TYPE_ICON[item.type];
  // 技能卡分类（2026-12-04 C2）：经 skillCategoryOf 归一（缺字段回落「未分类」），
  // 不直读 item.skillCategory；非技能卡不带分类维度（第二行不渲染）
  const isSkill = item.type === 'skill';
  const skillCategory = isSkill ? skillCategoryOf(item) : null;
  // 下架两步确认（M3.4 §2.4）：uninstall 模板臂态——首击 arm（3s 窗口），臂态内
  // 再击才执行；到期/disarm 双回落（useArmedConfirm 单源）
  const unpublishConfirm = useArmedConfirm();
  // M5.0 归属三态（resolveHubOwnership 单源）：'other' → 下架/发布钮不渲染
  // （他节点领地——现状可见可点点了才 403）；'unknown'（无字段/目录无此条目/
  // 未接入/不可达）→ 保留（发布尝试兜底，403 人话接住）。
  const ownershipState = resolveHubOwnership(hubOwnership, hubSelfNodeId ?? null);
  const canUnpublishFromHub =
    item.source === 'hub' && onUnpublishFromHub !== undefined && ownershipState !== 'other';
  const unpublishTitle = `从 momo-hub 下架 ${item.slug}——目录中不再可见；历史版本保留、版本号不可复用；已安装节点不受影响`;
  // M5.0 §7.1「已发布」徽标：custom 卡 + 目录归属=本机 → 版本流恒为 本地→hub
  const publishedToHub =
    item.source === 'custom' && ownershipState === 'own' ? hubOwnership?.version : undefined;
  // hub 可更新角标判定（M1 Task 14 + D7 修正 + M2.3 T2 D3-4 semver 化）：
  // 已装 hub 资源 + 事件版本 semver **前进**（compareVersions > 0）才可更新。
  // 锚点 = installedVersion（installed_packages 记账版）?? version——目录先行 +
  // 事件迟到时 item.version 已是目录 head、与事件版本恒等，锚它会误判「已是最新」。
  // 旧字符串不等判定已退役（T10 旧裁定随 hub v0.1.5 latest semver 化一并作废）：
  // 乱序发布低版本事件不 offer 降级、'1.0' vs '1.0.0' 缺段相等不误报。
  const hubLatest =
    item.source === 'hub' ? hubUpdates?.[`${item.type}:${item.slug}`] : undefined;
  const installedAnchor = item.installedVersion ?? item.version;
  const hubUpdatable =
    item.source === 'hub' &&
    item.installed &&
    !!installedAnchor &&
    !!hubLatest &&
    compareVersions(hubLatest, installedAnchor) > 0;
  // M2.5 T1 三态：目录证据 = 本次类型已播种 或 曾收到发布事件；两者皆无时
  // 不显示「已是最新」（未拉取目录的断言无依据）。
  const hubEvidence = hubSeeded === true || hubLatest !== undefined;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    const el = e.currentTarget;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelect(item.id);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      // 跳整行；末行不满列时钳制到最后一张（网格惯例）
      moveFocus(el, (cards, i, cols) => cards[Math.min(i + cols, cards.length - 1)]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus(el, (cards, i, cols) => cards[Math.max(i - cols, 0)]);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      moveFocus(el, (cards, i) => cards[i + 1]);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      moveFocus(el, (cards, i) => cards[i - 1]);
    } else if (e.key === 'Home') {
      e.preventDefault();
      moveFocus(el, (cards) => cards[0]);
    } else if (e.key === 'End') {
      e.preventDefault();
      moveFocus(el, (cards) => cards[cards.length - 1]);
    }
  };

  return (
    <div
      data-testid={`resource-card-${item.id}`}
      role="button"
      tabIndex={0}
      aria-label={`${item.name}，${item.description}`}
      className={cn(
        'group flex flex-col gap-2 p-3 rounded-lg border bg-surface-2 cursor-pointer transition-colors min-w-0',
        selected ? 'border-accent-500' : 'border-subtle hover:border-strong',
      )}
      onClick={() => onSelect(item.id)}
      onKeyDown={onKeyDown}
    >
      {/* 头：图标 + 名称 + 来源徽章右贴（技能卡徽章下移到分类行——C2 预览定值） */}
      <div className="flex items-center gap-2 min-w-0">
        {item.iconEmoji ? (
          <span className="text-xl leading-none shrink-0">{item.iconEmoji}</span>
        ) : (
          <TypeIcon size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-secondary" />
        )}
        <span className="font-medium truncate text-primary text-[13px] min-w-0">{item.name}</span>
        {!isSkill && (
          <span className="ml-auto shrink-0">
            <SourceBadge source={item.source} />
          </span>
        )}
      </div>

      {/* 第二行（仅技能卡，C2 预览定值）：分类标签（Folder 12px + 分类名，11px /
          高 18px / bg-surface-3 + text-secondary / 左右内边距 6px / 圆角）+ 来源徽章
          右贴；与名称行间距 4px（容器 gap-2 内用 -mt-1 压掉 4px）。
          isSkill 即渲染（G7 修复波）：skillCategoryOf 恒非空，「skillCategory &&」
          是恒真死条件 */}
      {isSkill && (
        <div className="flex items-center gap-2 min-w-0 -mt-1">
          <span className="inline-flex h-[18px] items-center gap-1 rounded bg-surface-3 px-1.5 text-[11px] text-secondary min-w-0">
            <Folder size={12} strokeWidth={1.75} aria-hidden className="shrink-0" />
            <span className="truncate">{skillCategory}</span>
          </span>
          <span className="ml-auto shrink-0">
            <SourceBadge source={item.source} />
          </span>
        </div>
      )}

      {/* 身：描述两行截断（min-h-9 对齐同行卡片底栏） */}
      <span className="text-xs text-tertiary leading-normal line-clamp-2 min-h-9">
        {item.description}
      </span>

      {/* 底栏：左状态标记簇 + 右操作簇（mt-auto 锚底） */}
      <span className="mt-auto flex flex-wrap items-center gap-1">
        {/* ── 左：状态标记 ─────────────────────────────────────────── */}
        {/* plugin 源卡（mcp/skill/agent）：来源插件在当前 ws 停用——管理面保留卡+徽标（矩阵 C7）。
            2026-12-05 插件总闸设计：徽标统一 warning 档（与详情面板的「插件已停用」同色——状态色引
            徽章同源常量 BADGE_TONE_CLASSES.warning，不在组件里重造），
            文案取 UNAVAILABLE_LABEL（各处不写字面量）；停用态只留这一个标记——下方的
            「已安装」不渲染 */}
        {item.pluginDisabled && (
          <span className={cn('text-xs px-2 py-0.5 rounded-full', BADGE_TONE_CLASSES.warning)}>{UNAVAILABLE_LABEL}</span>
        )}
        {/* 插件启停面（spec 2026-10-21 §9①）：恒显徽标（当前 ws 视角） */}
        {item.type === 'plugin' && item.plugin && (
          <>
            {item.plugin.state === 'missing' ? (
              <span className="text-xs px-2 py-0.5 rounded-full bg-status-error-tint text-status-error">目录缺失</span>
            ) : item.plugin.enabled ? (
              <span className="text-xs px-2 py-0.5 rounded-full bg-status-success-tint text-status-success">已启用</span>
            ) : (
              <span className="text-xs px-2 py-0.5 rounded-full bg-surface-3 text-tertiary">已停用</span>
            )}
          </>
        )}
        {/* 已启用标记：builtin agent def 已在库 */}
        {item.type === 'agent' && item.source === 'builtin' && item.builtin?.agentEnabled && (
          <span className="inline-flex items-center gap-1 text-xs text-status-success">
            <Check size={12} strokeWidth={1.75} aria-hidden />
            已启用
          </span>
        )}
        {/* 已安装静态标记：installed 且不可删的 builtin 非 agent 项（随应用分发语义）。
            mcp DB 行派生项在停用态改显「已停用」（warning，组⑤；D5 措辞统一）。
            来源插件在当前工作空间停用的 plugin 源行不显示——只剩上方的「插件已停用」
            （2026-12-05 插件总闸设计 R13） */}
        {item.mcp && !item.mcp.enabled ? (
          <span className="inline-flex items-center gap-1 text-xs text-status-warning">已停用</span>
        ) : (
          item.installed &&
          !item.removable &&
          !item.pluginDisabled &&
          !(item.type === 'agent' && item.source === 'builtin') && (
            <span className="inline-flex items-center gap-1 text-xs text-status-success">
              <Check size={12} strokeWidth={1.75} aria-hidden />
              已安装
            </span>
          )
        )}

        {/* hub 已装资源版本态（M1 Task 14 + D7）：可更新 → warning 徽标 + 版本变迁
            （变迁两侧锚 installedAnchor）；已是最新 → 纯文案不占徽标（预览 ④ 定值） */}
        {item.source === 'hub' && item.installed && (
          hubUpdatable ? (
            <>
              <Badge tone="warning" className="shrink-0">
                <RefreshCw size={12} strokeWidth={1.75} aria-hidden />
                可更新
              </Badge>
              <span className="whitespace-nowrap text-xs text-tertiary">
                v{installedAnchor} → v{hubLatest}
              </span>
            </>
          ) : (
            hubEvidence &&
            installedAnchor && (
              <span className="whitespace-nowrap text-xs text-tertiary">
                v{installedAnchor} · 已是最新
              </span>
            )
          )
        )}

        {/* M5.0 §7.1「已发布」徽标（custom 卡 + 目录归属=本机）：与「已启用」标记
            同族——lucide Check + 状态色 token，纯文案不占徽标 */}
        {publishedToHub !== undefined && (
          <span
            data-testid="hub-published-badge"
            className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-status-success"
          >
            <Check size={12} strokeWidth={1.75} aria-hidden />
            已发布 v{publishedToHub} → momo-hub
          </span>
        )}

        {/* ── 右：操作簇 ───────────────────────────────────────────── */}
        <span className="flex gap-1 items-center ml-auto shrink-0">
          {/* 插件启停开关（spec 2026-10-21 §9①） */}
          {item.type === 'plugin' && item.plugin && onTogglePlugin && (
            <Switch
              checked={item.plugin.enabled}
              disabled={item.plugin.state === 'missing'}
              aria-label={`${item.plugin.enabled ? '停用' : '启用'}插件 ${item.name}`}
              onChange={(next) => onTogglePlugin(item, next)}
            />
          )}
          {/* 安装/导入：仅 installable 且未安装；p2p 文案为「导入」（与详情面板口径一致，走查 A3） */}
          {item.installable && !item.installed && onInstall && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onInstall(item.id); }}
            >
              安装
            </button>
          )}
          {/* 更新：hub 已装且事件版本较新——走既有安装链拉新版本（M1 Task 14） */}
          {hubUpdatable && onInstall && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onInstall(item.id); }}
            >
              更新
            </button>
          )}
          {/* 发布到 hub：canPublishToHub 单点门控（custom 四类型 + marketplace 已装 skill——M2.2 Task 2 开放）；
              M5.0 §7.4：归属='other'（他节点领地）不渲染；未接入禁用 + title 引导（M1 Task 14） */}
          {canPublishToHub(item) && ownershipState !== 'other' && onPublishToHub && (
            <button
              type="button"
              disabled={!hubEnrolled}
              title={hubEnrolled ? undefined : '未接入 momo-hub——去「设置 → momo-hub」接入后可发布'}
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
              onClick={(e) => { e.stopPropagation(); if (hubEnrolled) onPublishToHub(item); }}
            >
              发布到 hub
            </button>
          )}
          {/* 下架（M3.4 §2.4 B12）：仅 hub 来源卡（消费面矩阵——builtin/custom/marketplace
              卡零渲染）；armed-confirm 两步确认，确认文案（title/aria）含 slug 与
              「已安装节点不受影响」；未接入禁用 + title 引导（与发布入口同口径） */}
          {canUnpublishFromHub && (
            unpublishConfirm.armed ? (
              <button
                type="button"
                data-testid="unpublish-confirm"
                aria-label={`${unpublishTitle}——再次点击确认下架`}
                title={unpublishTitle}
                className="text-xs px-2 py-0.5 rounded bg-status-error-tint text-status-error hover:opacity-80"
                onClick={(e) => {
                  e.stopPropagation();
                  unpublishConfirm.disarm();
                  onUnpublishFromHub(item);
                }}
              >
                再次点击确认下架 · {unpublishConfirm.remainingSec}s
              </button>
            ) : (
              <button
                type="button"
                data-testid="unpublish-arm"
                aria-label={unpublishTitle}
                title={hubEnrolled ? unpublishTitle : '未接入 momo-hub——去「设置 → momo-hub」接入后可下架'}
                disabled={!hubEnrolled}
                className="text-xs px-2 py-0.5 rounded bg-surface-active text-status-error hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={(e) => { e.stopPropagation(); if (hubEnrolled) unpublishConfirm.arm(); }}
              >
                下架
              </button>
            )
          )}
          {/* 编辑：custom agent 专属（定义编辑入口） */}
          {item.type === 'agent' && item.source === 'custom' && item.installed && onEdit && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onEdit(item.id); }}
            >
              编辑
            </button>
          )}
          {/* 配置：builtin 已启用 / marketplace 已装 / 插件自带 agent（改模型等）。
              plugin 行不可编辑定义本体（随插件生命周期），仅开放模型绑定配置 */}
          {item.type === 'agent' && onConfigure &&
            ((item.source === 'builtin' && item.builtin?.agentEnabled) ||
              (item.source === 'marketplace' && item.installed) ||
              (item.source === 'plugin' && item.installed)) && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onConfigure(item.id); }}
            >
              配置
            </button>
          )}
          {/* 启用：builtin agent 未启用（def 不在库，spec 2026-09-22） */}
          {item.type === 'agent' && item.source === 'builtin' && !item.builtin?.agentEnabled && onEnable && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-surface-active text-accent-600 dark:text-accent-300 hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onEnable(item.id); }}
            >
              启用
            </button>
          )}
          {/* 停用：builtin agent 已启用——回到未启用态（与详情面板对称；级联影响面由确认框披露） */}
          {item.type === 'agent' && item.source === 'builtin' && item.builtin?.agentEnabled && onDisable && (
            <button
              type="button"
              className="text-xs px-2 py-0.5 rounded bg-status-error-tint text-status-error hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onDisable(item.id); }}
            >
              停用
            </button>
          )}
          {/* 删除：仅 installed 且 removable（custom 上传项）。常显图标钮——hover
              浮现方案实测会让「点编辑时删除恰好出现在指针处」造成误删，回退常显
              （danger 红色样式 + 二次确认弹窗防误触；卡片上收为图标钮省宽） */}
          {item.installed && item.removable && onDelete && (
            <button
              type="button"
              aria-label={`删除 ${item.name}`}
              className="inline-flex items-center justify-center w-[22px] h-[22px] rounded bg-status-error-tint text-status-error hover:opacity-80"
              onClick={(e) => { e.stopPropagation(); onDelete(item.id); }}
            >
              <Trash2 size={12} strokeWidth={1.75} aria-hidden />
            </button>
          )}
        </span>
      </span>
    </div>
  );
}
