// renderer/src/components/resource-library/ResourceDetail.tsx
//
// 详情面板（右侧滑出）。按 source 分支显示不同字段：
//   - builtin/marketplace（含 catalog 元数据）: README + 作者 + 校验状态 + 下载地址
//   - custom MCP: command + args + env（KEY=*** 隐藏值）+ 上传时间
//   - Skill（任意源）: 走 SkillDetailSections 的专属段序（分类 / 内容 / 文件 /
//     README / frontmatter 行 / 安装目录；见文件头）
//   - custom Agent: systemPromptHash + 上传时间
//   - p2p: 来源节点（peerName）——「导入」按钮走 onInstall（安装后端为 P4 Task 5）
//
// 底部按钮区按 installed / installable / removable 三态切换：
//   - installable && !installed     → 显示「安装/导入」按钮（p2p 源文案为「导入」）
//   - installed && removable        → 显示「删除」按钮（Trash2 图标）
//   - installed && !removable       → 显示「已安装」静态标记（Check 图标，builtin）
//   - type=agent && source=custom   → 显示「编辑」按钮（Pencil 图标，调用 onEdit 挂载
//                                       AgentConfigDialog 的 edit 模式；仅 installed 渲染）
//   - builtin agent 未启用            → 「启用」按钮（onEnable；spec 2026-09-22）
//   - builtin 已启用 / marketplace 装 → 「配置」按钮（onConfigure）+ builtin「已启用」标记
//
// v2.1 P3：token 化；类型兜底 emoji → lucide（Bot/Puzzle/Package，iconEmoji 用户数据照渲染）；
// × 关闭 / 🗑 删除 / ✓ 已安装 / ✏️ 编辑 → X / Trash2 / Check / Pencil lucide。
//
// v2.1 Task 15：内容区三段式（状态 / 配置预览 / 元数据，「描述」保留为导语）。
// agent 配置界面统一（2026-12-03 Task 9）：智能体项不再渲染 YAML 预览与裸哈希，
// 改由 AgentCapabilityCard 只列已启用的能力（模型 / 工具 / MCP / 技能 / 提示词 / 技术信息）；
// 非 agent 分支与页脚按钮不变。
// 技能库界面优化（2026-12-04 Task 10）：技能项改走专属段序（预览 C3），分类可改、正文可读
// （渲染 / 源码）、文件清单、安装目录与「在文件夹中显示」——段渲染拆给 SkillDetailSections，
// 本文件只负责接线（useSkillContent 的宿主）与共用段；技能项不再渲染旧「配置预览」段。
// 2026-12-05 验收反馈修订（附录 F R-F3 / R-F4 / U4）：段序改为 分类 → 描述 → 来源 → 内容 →
// 文件 → README → 元数据 → 安装目录（末段，SkillDetailOutro）；技能项的「状态」段改「来源」，
// 不显示类型文字「技能」（版本号保留），MCP / 插件 / 智能体的同名段不变。
// 插件总闸（2026-12-05 设计 R7）：插件在当前工作空间停用时，组件清单照列、不按启停过滤，
// 并在「状态」段之后、「配置预览」段之前加一行 warning 提示（预览定值 §8）。
import { Fragment, useEffect, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Bot, Blocks, Check, Copy, ExternalLink, Package, Pencil, Power, Puzzle, RotateCw, Settings2, Trash2, TriangleAlert, Upload, X } from 'lucide-react';
import type { BuiltinPresetPreview, ResourceItem, SkillFrontmatter } from '../../ipc/types';
import { ipc } from '../../ipc/client';
import type { PluginDetail } from '../../ipc/types';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useUiStore } from '../../stores/ui.store';
import { Button } from '../ui/Button';
import { Badge, BADGE_TONE_CLASSES } from '../ui/Badge';
import type { BadgeTone } from '../ui/Badge';
import { cn } from '../../lib/cn';
import { MarkdownBody } from '../im/MarkdownBody';
import { AgentCapabilityCard } from './AgentCapabilityCard';
import { SourceBadge } from './SourceBadge';
import {
  SkillDetailContentSections,
  SkillDetailIntro,
  SkillDetailOutro,
  SkillFrontmatterRows,
  skillFrontmatterHasRows,
  useSkillContent,
} from './SkillDetailSections';
import { canPublishToHub, resolveHubOwnership, type HubSlugOwnership } from './publish-entry';

interface Props {
  item: ResourceItem;
  onClose: () => void;
  onDelete?: (id: string) => void;
  onInstall?: (id: string) => void;
  /** 编辑 custom agent 定义（仅 type=agent && source=custom 显示按钮） */
  onEdit?: (id: string) => void;
  /** builtin agent 未启用 → 弹启用表单（spec 2026-09-22） */
  onEnable?: (id: string) => void;
  /** builtin 已启用 / marketplace 已安装 agent → 弹配置表单 */
  onConfigure?: (id: string) => void;
  /** 已装远程 MCP → 弹配置编辑表单（仅 streamable_http；spec §6.1 / Task 7） */
  onEditMcpConfig?: (item: ResourceItem) => void;
  /** 已装 custom MCP → 弹全字段编辑表单（stdio+远程通吃；P2.5 D4） */
  onEditMcpEntry?: (item: ResourceItem) => void;
  /** 组⑤：MCP 启停（mcp DB 行派生项；View 层接 store.setMcpEnabled） */
  onToggleMcp?: (item: ResourceItem, next: boolean) => void;
  /** 插件启停（workspace 级；View 层接 store.setPluginEnabled，spec 2026-10-15 §7.1） */
  onTogglePlugin?: (item: ResourceItem, next: boolean) => void;
  /** 插件重载（dev 源改码后手动生效；View 层接 ipc.plugin.reload，P2） */
  onReloadPlugin?: (item: ResourceItem) => void;
  /** builtin agent 薄 fork（2026-10-08 预设可见化）：全量 preview 交 View 层预填创建向导 */
  onForkPreset?: (preview: BuiltinPresetPreview) => void;
  /** builtin agent 停用（2026-10-10）：View 层挂影响面披露确认框后走 disablePreset 级联 */
  onDisable?: (id: string) => void;
  /** 发布到 momo-hub（M2.2 Task 2 起 canPublishToHub 单点门控：custom 四类型 + marketplace 已装 skill）；View 层挂 PublishDialog */
  onPublishToHub?: (item: ResourceItem) => void;
  /** hub 是否已接入——false 时发布入口禁用 + 引导条（去设置链接） */
  hubEnrolled?: boolean;
  /** M5.0 目录归属行（同 type+slug 条目；undefined = 目录无此条目/归属未知） */
  hubOwnership?: HubSlugOwnership & { version: string };
  /** M5.0 本机节点 id（null = 未接入 → 归属判 unknown，按钮保留） */
  hubSelfNodeId?: string | null;
}

/** 资源类型兜底图标（item.iconEmoji 优先——用户数据照渲染） */
const TYPE_ICON: Record<ResourceItem['type'], LucideIcon> = {
  agent: Bot,
  mcp: Puzzle,
  skill: Package,
  plugin: Blocks,
};

/** 类型中文标签（非技能项的「状态」段文字行用；来源已由 SourceBadge 表达，不再重复，走查 N3。
 *  技能项不显示类型文字「技能」（2026-12-05 验收反馈修订 R-F4），skill 条目仅为 Record 完整保留） */
const TYPE_LABEL: Record<ResourceItem['type'], string> = {
  agent: '智能体',
  mcp: 'MCP',
  skill: '技能',
  plugin: '插件',
};

/** 校验状态本地化（走查 A4：禁原始枚举直出；tone 对齐设计系统状态徽标） */
const VERIFICATION: Record<
  NonNullable<ResourceItem['marketplace']>['verificationStatus'],
  { label: string; tone: BadgeTone }
> = {
  official: { label: '官方', tone: 'success' },
  verified: { label: '已验证', tone: 'success' },
  community: { label: '社区', tone: 'neutral' },
  unverified: { label: '未验证', tone: 'warning' },
};

/** 兜底图标渲染件（16px 独立档） */
function TypeIcon({ type }: { type: ResourceItem['type'] }) {
  const Icon = TYPE_ICON[type];
  return <Icon size={16} strokeWidth={1.75} aria-hidden />;
}

/** 能力 chip 组：空集显示「无」 */
function CapChips({ names }: { names: string[] }): React.JSX.Element {
  if (names.length === 0) return <span className="text-xs text-tertiary">无</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {names.map((n) => (
        <code key={n} className="rounded-md border border-subtle bg-surface-2 px-2 py-0.5 text-xs text-secondary">
          {n}
        </code>
      ))}
    </div>
  );
}

/**
 * 源目录路径 code：按斜杠断行（每段后 <wbr>），超长单段由 overflow-wrap:anywhere
 * 兜底——不逐字符断词（验收 D3：break-all 会把 plugins 拆成 plug/ins）。
 */
function PathCode({ path }: { path: string }): React.JSX.Element {
  return (
    <code data-testid="plugin-source-path" className="text-xs text-secondary [overflow-wrap:anywhere]">
      {path.split('/').map((seg, i) => (
        <Fragment key={i}>
          {i > 0 && '/'}
          {seg}
          <wbr />
        </Fragment>
      ))}
    </code>
  );
}

/**
 * 内容未就绪时的 frontmatter 兜底（G5 修复波）：列表行自带的 skillFrontmatter 是
 * { name?, version? } 摘要，转成行组件的 SkillFrontmatter 形状（description /
 * version 空串占位——行组件按真值显示，空串行不出现）。name 与 version 都没有时
 * 返回 null（无行可显，元数据段门控随之收起）。
 */
function fallbackSkillFrontmatter(
  fm: { name?: string; version?: string } | undefined,
): SkillFrontmatter | null {
  if (fm === undefined || (fm.name === undefined && fm.version === undefined)) return null;
  return { name: fm.name ?? '', description: '', version: fm.version ?? '' };
}

export function ResourceDetail({ item, onClose, onDelete, onInstall, onEdit, onEnable, onConfigure, onEditMcpConfig, onEditMcpEntry, onToggleMcp, onTogglePlugin, onReloadPlugin, onForkPreset, onDisable, onPublishToHub, hubEnrolled, hubOwnership, hubSelfNodeId }: Props) {
  const setActiveView = useUiStore((s) => s.setActiveView);
  // agent 项的能力卡统一由 AgentCapabilityCard 渲染；「配置预览」只留给非 agent 分支
  const isAgent = item.type === 'agent';
  // 技能项走专属段序（Task 10 / 预览 C3），共用段（描述 / 状态（技能项的段头作「来源」）/ 元数据）仍在本文件
  const isSkill = item.type === 'skill';
  // 技能内容（规格 §6.7）：面板打开即拉、item 切换重拉；非技能项不拉（id = null）
  const skillContent = useSkillContent(isSkill ? item.id : null);
  // frontmatter 行的数据源（G5 修复波）：内容就绪以内容为准（全量四字段）；加载中 /
  // 加载失败回落列表行自带的 skillFrontmatter 摘要（name / version，无 IO）——改动前
  // 这两个值来自列表行，目录读不到的自定义技能不该失去它们
  const skillFrontmatter: SkillFrontmatter | null =
    skillContent.status === 'ready'
      ? skillContent.content.frontmatter
      : fallbackSkillFrontmatter(item.custom?.skillFrontmatter);
  // 元数据段门控与行组件共用「有无行」判定（skillFrontmatterHasRows）——门控说有行、
  // 行组件返回 null 会出悬空标题（D2；评审顺手项）
  const hasSkillFrontmatterRows = isSkill && skillFrontmatterHasRows(skillFrontmatter);
  // M5.0 归属三态：'other' → 发布钮/引导条不渲染；'own' + custom → 「已发布」徽标
  const ownershipState = resolveHubOwnership(hubOwnership, hubSelfNodeId ?? null);
  const publishedToHub =
    item.source === 'custom' && ownershipState === 'own' ? hubOwnership?.version : undefined;
  // 插件组件清单（spec 2026-10-21 §9②）：面板打开即拉；item 切换重拉
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const [pluginDetail, setPluginDetail] = useState<PluginDetail | Error | null>(null);
  useEffect(() => {
    if (item.type !== 'plugin' || !item.plugin) return;
    let cancelled = false;
    setPluginDetail(null);
    ipc.plugin
      .getDetail(item.plugin.id, activeWorkspaceId ?? undefined)
      .then((d) => { if (!cancelled) setPluginDetail(d); })
      .catch((err: Error) => { if (!cancelled) setPluginDetail(err); });
    return () => { cancelled = true; };
  }, [item, activeWorkspaceId]);
  const mcpEnv = item.custom?.mcpConfig?.env;
  const envEntries = mcpEnv ? Object.entries(mcpEnv) : [];

  // hub 源（smithery / momo-hub）经 marketplace 元数据段渲染（spec 2026-09-22 §4.4；
  // M1c momo-hub 同款）；builtin/marketplace 也走同一段——一处定义两处复用，避免门控漂移
  const hasMarketplaceMeta =
    item.source === 'builtin' ||
    item.source === 'marketplace' ||
    item.source === 'smithery' ||
    item.source === 'hub';
  // builtin / marketplace / hub（smithery）：README Markdown 渲染（组③ B7：复用会话区
  // MarkdownBody，禁裸 # 直出）。非 agent 项留在「配置预览」段内；agent 项没有该段标题，
  // 单独成段显示（内置 / 市场 / hub 智能体带 catalog 元数据）。
  const readmeBlock =
    hasMarketplaceMeta && item.marketplace !== undefined ? (
      <>
        <div className="text-xs text-tertiary mb-1">README</div>
        <div className="max-h-60 overflow-y-auto text-secondary text-[13px]">
          <MarkdownBody>{item.marketplace.readme}</MarkdownBody>
        </div>
      </>
    ) : null;

  // builtin agent 能力预览（2026-10-08 预设可见化）：恒 YAML 最新版（previewBuiltinPreset
  // 直读内置目录，不受已启用 DB 行版本影响）。页脚「复制为自定义」用它预填创建向导；
  // 详情卡的预览由 AgentCapabilityCard 自行获取（两处独立，失败互不拖累）。
  const isBuiltinAgent = item.type === 'agent' && item.source === 'builtin';
  const [presetPreview, setPresetPreview] = useState<BuiltinPresetPreview | null>(null);
  useEffect(() => {
    if (!isBuiltinAgent) {
      setPresetPreview(null);
      return;
    }
    let cancelled = false;
    setPresetPreview(null);
    ipc.resource
      .previewBuiltinPreset(item.slug)
      .then((preview) => {
        if (!cancelled) setPresetPreview(preview);
      })
      .catch(() => {
        if (!cancelled) setPresetPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isBuiltinAgent, item.slug]);

  return (
    <div className="w-full h-full border-l border-subtle bg-surface-1 flex flex-col overflow-hidden">
      <div className="px-4 py-3 border-b border-subtle flex items-center justify-between">
        <h3 className="text-sm font-semibold flex items-center gap-2 text-primary">
          {item.iconEmoji ? (
            <span className="text-xl leading-none">{item.iconEmoji}</span>
          ) : (
            <TypeIcon type={item.type} />
          )}
          <span>{item.name}</span>
        </h3>
        <Button
          variant="ghost"
          size="sm"
          onClick={onClose}
          aria-label="关闭详情"
          className="inline-flex items-center"
        >
          <X size={14} strokeWidth={1.75} aria-hidden />
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-3 text-sm">
        {/* ── 技能专属首段：分类（C3 段序，2026-12-05 修订后安装目录已挪到末段）──
            key 带 intro-/content-/dir- 前缀：三处组件是同一父级的兄弟，key 值必须互异
            （重复 key 会让 React 配对错乱、旧实例残留）；按 item.id 变化重挂载，
            分类行 / 目录行的局部状态（提交错误、reveal 红字）不跨技能残留
            （评审 Important 1）── */}
        {isSkill && <SkillDetailIntro key={`intro-${item.id}`} item={item} />}

        {/* 导语：描述（不属于三段） */}
        <div>
          <div className="text-xs text-tertiary mb-1">描述</div>
          <div className="text-secondary">{item.description}</div>
        </div>

        {/* ── 状态 / 来源（技能项改「来源」：这一段只有来源徽章与版本，叫「状态」名不副实，
            2026-12-05 验收反馈修订 R-F4；MCP / 插件 / 智能体的同名段不变。技能项不显示
            类型文字「技能」，版本号保留；徽标照常都在本段）── */}
        <section>
          <div className="text-xs text-tertiary mb-1">{isSkill ? '来源' : '状态'}</div>
          <div className="flex gap-1 flex-wrap items-center">
            <SourceBadge source={item.source} />
            {/* 类型文字与版本：技能项只在有版本号时渲染 v<version>（不显示类型文字）；
                非技能项照旧「类型 · v版本」同一行 */}
            {isSkill ? (
              item.version && <span className="text-xs text-tertiary">v{item.version}</span>
            ) : (
              <span className="text-xs text-tertiary">
                {TYPE_LABEL[item.type]}{item.version && ` · v${item.version}`}
              </span>
            )}
            {/* 组⑤：停用态徽章（mcp DB 行派生项 / plugin workspace 级启停；D5 措辞与卡片/开关联动统一为「停用」族） */}
            {item.mcp && !item.mcp.enabled && <Badge tone="warning">已停用</Badge>}
            {item.plugin && !item.plugin.enabled && <Badge tone="warning">已停用</Badge>}
            {/* plugin 源 mcp/skill/agent 行：来源插件停用（矩阵 C7 管理面徽标） */}
            {item.pluginDisabled && <Badge tone="warning">插件已停用</Badge>}
            {/* dev 源插件目录缺失降级态（读路径自愈：目录恢复即消） */}
            {item.plugin?.state === 'missing' && <Badge tone="warning">目录缺失</Badge>}
            {/* M5.0 §7.1「已发布」徽标：custom + 目录归属=本机（与卡面同款形态） */}
            {publishedToHub !== undefined && (
              <span
                data-testid="hub-published-badge"
                className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-status-success"
              >
                <Check size={12} strokeWidth={1.75} aria-hidden />
                已发布 v{publishedToHub} → momo-hub
              </span>
            )}
          </div>
        </section>

        {/* 插件在当前工作空间停用（2026-12-05 插件总闸设计 R7；预览定值 §8）：内容区的同级块，
            「状态」段之后、「配置预览」段之前——说明下面「提供的能力」当前不可用（清单本身
            照列，不按启停过滤）。上下间距由内容区的 gap 给，不另加 margin。
            状态色引徽章同源常量 BADGE_TONE_CLASSES.warning（定值清单 §0：不在组件里重造） */}
        {item.type === 'plugin' && item.plugin && item.plugin.enabled === false && (
          <div
            data-testid="plugin-disabled-notice"
            className={cn(
              'flex items-start gap-2 rounded-md border border-subtle px-2.5 py-1.5 text-xs',
              BADGE_TONE_CLASSES.warning,
            )}
          >
            <TriangleAlert size={14} strokeWidth={1.75} aria-hidden className="shrink-0 mt-px" />
            <span>所属插件在当前工作空间已停用，以下能力不可用</span>
          </div>
        )}

        {/* ── 智能体能力卡（只列已启用；custom / builtin / 已装市场项） ── */}
        {isAgent && <AgentCapabilityCard item={item} />}

        {/* ── 技能：内容（渲染 / 源码）+ 文件清单 + README 折叠块（C3 段序；
            key 前缀同上——视图态等局部状态随重挂载复位） ── */}
        {isSkill && <SkillDetailContentSections key={`content-${item.id}`} item={item} content={skillContent} />}

        {/* ── 配置预览（仅非 agent、非 skill 项；agent 由能力卡承担、skill 走专属段序） ── */}
        {!isAgent && !isSkill && (
        <section>
          <div className="text-xs text-tertiary mb-1">配置预览</div>
          <div className="flex flex-col gap-3">
            {/* custom MCP：command + args + env（KEY=*** 隐藏值） */}
            {item.source === 'custom' && item.type === 'mcp' && item.custom?.mcpConfig && (
              <>
                <div>
                  <div className="text-xs text-tertiary mb-1">命令</div>
                  <code className="text-xs text-secondary">{item.custom.mcpConfig.command}</code>
                </div>
                <div>
                  <div className="text-xs text-tertiary mb-1">参数</div>
                  <code className="text-xs text-secondary break-all">
                    {item.custom.mcpConfig.args.join(' ')}
                  </code>
                </div>
                {envEntries.length > 0 && (
                  <div>
                    <div className="text-xs text-tertiary mb-1">环境变量</div>
                    <div className="space-y-0.5">
                      {envEntries.map(([k]) => (
                        <code key={k} className="block text-xs text-secondary">{k}=***</code>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {/* 插件：组件清单（spec 2026-10-21 §9② getDetail 五组）+ dev 源目录 */}
            {item.type === 'plugin' && item.plugin && (
              <>
                {/* 插件在当前工作空间停用时（2026-12-05 插件总闸设计 R7）：清单是展示面，照列
                    不按启停过滤；停用提示行在上方——「状态」段之后、「配置预览」段之前 */}
                <div>
                  <div className="text-xs text-tertiary mb-1">提供的能力</div>
                  {pluginDetail === null ? (
                    <div className="text-xs text-tertiary">加载中…</div>
                  ) : pluginDetail instanceof Error ? (
                    <div className="text-xs text-status-error">组件清单加载失败：{pluginDetail.message}</div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      <div data-testid="plugin-cap-mcp">
                        <div className="text-xs font-semibold text-secondary mb-1">MCP Server</div>
                        <CapChips names={pluginDetail.mcps.map((m) => m.name)} />
                      </div>
                      <div data-testid="plugin-cap-tool">
                        <div className="text-xs font-semibold text-secondary mb-1">工具</div>
                        <CapChips names={pluginDetail.tools.map((t) => t.fullName)} />
                      </div>
                      <div data-testid="plugin-cap-skill">
                        <div className="text-xs font-semibold text-secondary mb-1">Skill</div>
                        <CapChips names={pluginDetail.skills.map((sk) => sk.slug)} />
                      </div>
                      <div data-testid="plugin-cap-agent">
                        <div className="text-xs font-semibold text-secondary mb-1">Agent</div>
                        <CapChips names={pluginDetail.agents.map((a) => a.name)} />
                      </div>
                      <div data-testid="plugin-cap-other">
                        <div className="text-xs font-semibold text-secondary mb-1">其他组件</div>
                        <div className="flex flex-wrap gap-1">
                          {pluginDetail.panels.length > 0 && (
                            <code className="rounded-md border border-subtle bg-surface-2 px-2 py-0.5 text-xs text-secondary">面板 ×{pluginDetail.panels.length}</code>
                          )}
                          {pluginDetail.service && (
                            <code className="rounded-md border border-subtle bg-surface-2 px-2 py-0.5 text-xs text-secondary">service ✓</code>
                          )}
                          {pluginDetail.config && (
                            <code className="rounded-md border border-subtle bg-surface-2 px-2 py-0.5 text-xs text-secondary">配置项 ✓</code>
                          )}
                          {!pluginDetail.service && !pluginDetail.config && pluginDetail.panels.length === 0 && (
                            <span className="text-xs text-tertiary">无</span>
                          )}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
                {item.plugin.sourcePath && (
                  <div>
                    <div className="text-xs text-tertiary mb-1">源目录</div>
                    <PathCode path={item.plugin.sourcePath} />
                  </div>
                )}
              </>
            )}

            {/* builtin / marketplace / hub（smithery）：README Markdown 渲染 */}
            {readmeBlock && <div>{readmeBlock}</div>}
          </div>
        </section>
        )}

        {isAgent && readmeBlock && <section>{readmeBlock}</section>}

        {/* ── 元数据（D2：无任何行时整节隐藏——dev 源插件无 installedAt 不留空悬标题；
            agent 项的上传时间已由能力卡技术信息承载，这里不再重复；
            技能项另有 frontmatter 行（内容加载出的，有才显示）） ── */}
        {((hasMarketplaceMeta && item.marketplace) || (!isAgent && item.custom?.installedAt) || hasSkillFrontmatterRows) && (
        <section>
          <div className="text-xs text-tertiary mb-1">元数据</div>
          <div className="flex flex-col gap-3">
            {/* 技能 frontmatter 行（name / version / allowedTools / tags，有才显示） */}
            {isSkill && <SkillFrontmatterRows frontmatter={skillFrontmatter} />}

            {/* builtin / marketplace / hub（smithery）共用 catalog 元数据（仅当 item.marketplace 存在时显示） */}
            {hasMarketplaceMeta && item.marketplace && (
              <>
                <div>
                  <div className="text-xs text-tertiary mb-1">作者</div>
                  <div className="text-secondary">{item.marketplace.author}</div>
                </div>
                <div>
                  <div className="text-xs text-tertiary mb-1">校验状态</div>
                  <Badge tone={VERIFICATION[item.marketplace.verificationStatus].tone}>
                    {VERIFICATION[item.marketplace.verificationStatus].label}
                  </Badge>
                </div>
                {item.marketplace.downloadUrl && (
                  <div>
                    <div className="text-xs text-tertiary mb-1">下载地址</div>
                    <code className="text-xs text-secondary break-all">{item.marketplace.downloadUrl}</code>
                  </div>
                )}
              </>
            )}

            {/* custom 共用：上传时间（agent 项除外——技术信息里已有） */}
            {!isAgent && item.custom?.installedAt && (
              <div>
                <div className="text-xs text-tertiary mb-1">
                  {item.source === 'custom' ? '上传时间' : '安装时间'}
                </div>
                <div className="text-secondary">
                  {new Date(item.custom.installedAt).toLocaleString('zh-CN')}
                </div>
              </div>
            )}
          </div>
        </section>
        )}

        {/* ── 技能末段：安装目录（2026-12-05 修订 R-F3：从首段挪到滚动区末尾、元数据段之后；
            key 前缀 dir- 与 intro- / content- 互异，见上方 key 注释） ── */}
        {isSkill && <SkillDetailOutro key={`dir-${item.id}`} item={item} content={skillContent} />}
      </div>

      <div className="flex flex-col gap-2 px-4 py-3 border-t border-subtle">
        <div className="flex gap-2">
        {/* 安装按钮：仅 installable 且未安装时显示 */}
        {item.installable && !item.installed && onInstall && (
          <Button size="sm" onClick={() => onInstall(item.id)}>
            安装
          </Button>
        )}
        {/* 编辑按钮：仅 custom agent（installed）显示——挂载 AgentConfigDialog 的 edit 模式 */}
        {item.type === 'agent' && item.source === 'custom' && item.installed && onEdit && (
          <Button
            size="sm"
            onClick={() => onEdit(item.id)}
            className="inline-flex items-center gap-1"
          >
            <Pencil size={12} strokeWidth={1.75} aria-hidden />
            编辑
          </Button>
        )}
        {/* 启用按钮：builtin agent 未启用（def 不在库）——落库 + 配模型一步完成（spec 2026-09-22） */}
        {item.type === 'agent' && item.source === 'builtin' && !item.builtin?.agentEnabled && onEnable && (
          <Button size="sm" onClick={() => onEnable(item.id)}>
            启用
          </Button>
        )}
        {/* 停用按钮：builtin agent 已启用——回到未启用态（级联影响面由确认框披露）。
            danger 变体与删除同级：级联会解散团队/移出成员，破坏面同样不可逆 */}
        {item.type === 'agent' && item.source === 'builtin' && item.builtin?.agentEnabled && onDisable && (
          <Button size="sm" variant="danger" onClick={() => onDisable(item.id)}>
            停用
          </Button>
        )}
        {/* 复制为自定义（2026-10-08 薄 fork）：全量预填创建向导；预览未就绪/失败时禁用 */}
        {item.type === 'agent' && item.source === 'builtin' && onForkPreset && (
          <Button
            size="sm"
            variant="secondary"
            disabled={presetPreview === null}
            onClick={() => presetPreview !== null && onForkPreset(presetPreview)}
            className="inline-flex items-center gap-1"
          >
            <Copy size={12} strokeWidth={1.75} aria-hidden />
            复制为自定义
          </Button>
        )}
        {/* 配置按钮：builtin 已启用 / marketplace 已安装（def 已落库，可改模型） */}
        {item.type === 'agent' && onConfigure &&
          ((item.source === 'builtin' && item.builtin?.agentEnabled) ||
            (item.source === 'marketplace' && item.installed)) && (
          <Button
            size="sm"
            onClick={() => onConfigure(item.id)}
            className="inline-flex items-center gap-1"
          >
            <Settings2 size={12} strokeWidth={1.75} aria-hidden />
            配置
          </Button>
        )}
        {/* 配置按钮：非 custom 源的已装远程 MCP（smithery/hub；spec §6.1 / Task 7）。
            custom 源远程 MCP 不再显示——「编辑」已含全部配置内容 + 认证区块，
            双入口即功能重复（R9）；stdio 非 custom 无编辑入口维持现状 */}
        {item.type === 'mcp' && item.installed && item.custom?.transport === 'streamable_http' && item.source !== 'custom' && onEditMcpConfig && (
          <Button
            size="sm"
            onClick={() => onEditMcpConfig(item)}
            className="inline-flex items-center gap-1"
          >
            <Settings2 size={12} strokeWidth={1.75} aria-hidden />
            配置
          </Button>
        )}
        {/* P2.5 D4：custom 源已装 MCP 全字段编辑（stdio+远程）；smithery/marketplace 走上方「配置」 */}
        {item.type === 'mcp' && item.installed && item.source === 'custom' && onEditMcpEntry && (
          <Button size="sm" onClick={() => onEditMcpEntry(item)} className="inline-flex items-center gap-1">
            <Pencil size={12} strokeWidth={1.75} aria-hidden />
            编辑
          </Button>
        )}
        {/* 组⑤：MCP 启停（mcp_definitions DB 行派生项）。停用 = 定义保留、运行时切断 */}
        {item.type === 'mcp' && item.installed && item.mcp && onToggleMcp && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onToggleMcp(item, !item.mcp?.enabled)}
            className="inline-flex items-center gap-1"
          >
            <Power size={12} strokeWidth={1.75} aria-hidden />
            {item.mcp.enabled ? '停用' : '启用'}
          </Button>
        )}
        {/* 插件启停（workspace 级，spec 2026-10-15 §7.1）——对齐 MCP 启停形态 */}
        {item.type === 'plugin' && item.installed && item.plugin && onTogglePlugin && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onTogglePlugin(item, !item.plugin?.enabled)}
            className="inline-flex items-center gap-1"
          >
            <Power size={12} strokeWidth={1.75} aria-hidden />
            {item.plugin.enabled ? '停用' : '启用'}
          </Button>
        )}
        {/* 插件重载（P2 §3.3：改码→重载即生效，dev 源日常流） */}
        {item.type === 'plugin' && item.installed && onReloadPlugin && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => onReloadPlugin(item)}
            className="inline-flex items-center gap-1"
          >
            <RotateCw size={12} strokeWidth={1.75} aria-hidden />
            重载
          </Button>
        )}
        {/* 发布到 momo-hub：canPublishToHub 单点门控（custom 四类型 + marketplace 已装 skill——M2.2 Task 2）；
            M5.0 §7.4：归属='other'（他节点领地）不渲染；未接入禁用（引导条承接跳设置） */}
        {canPublishToHub(item) && ownershipState !== 'other' && onPublishToHub && (
          <Button
            size="sm"
            variant="secondary"
            disabled={!hubEnrolled}
            onClick={() => hubEnrolled && onPublishToHub(item)}
            className="inline-flex items-center gap-1"
          >
            <Upload size={12} strokeWidth={1.75} aria-hidden />
            发布到 hub
          </Button>
        )}
        {/* 删除按钮：仅 installed 且 removable 时显示（custom 上传项；plugin 显示「卸载…」） */}
        {item.installed && item.removable && onDelete && (
          <Button
            size="sm"
            variant="danger"
            onClick={() => onDelete(item.id)}
            className="inline-flex items-center gap-1"
          >
            <Trash2 size={12} strokeWidth={1.75} aria-hidden />
            {item.type === 'plugin' ? '卸载…' : '删除'}
          </Button>
        )}
        {/* 已启用标记：builtin agent def 已在库（区别于「已安装」的随应用分发语义） */}
        {item.type === 'agent' && item.source === 'builtin' && item.builtin?.agentEnabled && (
          <span className="inline-flex items-center gap-1 text-xs text-status-success self-center">
            <Check size={12} strokeWidth={1.75} aria-hidden />
            已启用
          </span>
        )}
        {/* 已安装静态标记：installed 且不可删除（builtin 非 agent 项）时显示 */}
        {item.installed && !item.removable && !(item.type === 'agent' && item.source === 'builtin') && (
          <span className="inline-flex items-center gap-1 text-xs text-status-success self-center">
            <Check size={12} strokeWidth={1.75} aria-hidden />
            已安装
          </span>
        )}
        </div>
        {/* 未接入引导条（M1 Task 14 / T10 移交形态）：灰条 + 去设置链接——与 hub 页签引导条同款；
            gating 与发布按钮同源（canPublishToHub + 非 other——他节点领地钮已不渲染，引导条随行） */}
        {canPublishToHub(item) && ownershipState !== 'other' && onPublishToHub && !hubEnrolled && (
          <p data-testid="hub-publish-guide" className="self-start inline-flex items-center gap-1 rounded-md bg-surface-3 px-3 py-1.5 text-xs text-secondary">
            未接入 momo-hub——
            <button
              type="button"
              className="inline-flex items-center gap-0.5 font-medium text-accent-600 dark:text-accent-300 hover:underline"
              onClick={() => setActiveView('settings')}
            >
              去设置
              <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
            </button>
            接入后可发布到组内
          </p>
        )}
      </div>
    </div>
  );
}
