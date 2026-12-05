// renderer/src/stores/resource.store.ts
//
// v1.7 Task 9：资源库统一 store。把 builtin / marketplace / custom 三源合并后的
// ResourceItem[] 存进 store，并维护双层 tab（typeFilter × sourceFilter）+ 搜索框（query）
// + 加载/错误状态。2026-12-04 技能页新增分类筛选（categoryFilter，纯前端过滤，
// 只对技能页生效——见 setCategoryFilter 与 TypePageShell 的过滤谓词）。
//
// 行为约定：
//   - load()：按当前 typeFilter 组装 ResourceFilter 调 ipc.resource.list，结果写 items。
//     来源筛选 2026-10-09 组③起改为前端过滤（工具栏来源下拉需对各来源计数——
//     服务端过滤拿不到全量，同搜索 query 一样在 View 层内存过滤）
//   - setTypeFilter：set 新值后立即触发 load（后端按 type 过滤）
//   - setSourceFilter：P2-5（M2 D7）起切换即重拉列表——纯前端过滤会让 hub 目录
//     等远程源的增量（新发布/下架）不可见，需手动刷新；重拉后来源筛选仍在
//     前端做（IPC filter 只下发 type 维度，计数需全量）。setQuery 维持纯前端
//     （本地关键词匹配无远程增量问题）；三者变化时均清掉 installNotice
//     （防止下一次切换仍显示陈旧的成功提示）
//   - deleteResource / installResource：调对应 IPC 后立即 load 刷新
//   - installResource：包 try/catch——安装失败必须落到 error 字段，
//     避免 unhandled rejection；成功后 set installNotice 给 View 渲染一次性成功横幅；
//     返回 true/false 表示成功/失败（false 时错误已在 error 字段）。
//     安装源仅 momo-hub（2026-11-02 网络获取下线——marketplace/smithery 链已退役）
//   - initWorkspaceSync：订阅活动工作空间切换——id 变为非 null 时 load() 重拉（插件行
//     启停态按 workspaceId 解析，不重拉则开关停在上一个工作空间的状态）；变为 null 不拉
//
// 注意：搜索（query）刻意不进 IPC filter——v1.7 后端 filter 只支持 type/source 两个维度，
// 关键词搜索在前端 in-memory 完成（name/description/slug 模糊匹配，见 View 层）。
// 技能页的分类搜索字段与分类筛选同样在前端做（categoryFilter 同理，见 TypePageShell）。
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import { useWorkspaceStore } from './workspace.store';
import { compareVersions } from '../lib/version-compare';
import { hasKnownErrorPrefix } from '../lib/error-prefix';
import type { ViewKey } from './ui.store';
import type {
  HubResourcePublishedEvent,
  HubResourceUnpublishedEvent,
  HubOwnershipEntry,
  PluginDupIssue,
  PluginDupTarget,
  ResourceItem,
  ResourceFilter,
  ResourceType,
} from '../ipc/types';

/**
 * 一次性成功横幅载荷（D13 扩展）：纯文本（旧形态，存量写入点不变）或带 CTA
 * 的对象——actionView 为 ui.store 的目标视图 key（会话视图 = 'im'），横幅据此
 * 渲染「去会话」按钮。
 */
export type InstallNotice = string | { text: string; actionView?: ViewKey };

interface ResourceStore {
  items: ResourceItem[];
  loading: boolean;
  error: string | null;
  /** 安装成功提示横幅（null = 无；下一次 filter/type 切换清掉，load 不清） */
  installNotice: InstallNotice | null;
  /**
   * M1 Task 14：momo-hub 目录降级标志（getCatalogStatus sources[].hub）——
   * hub 页签「hub 暂不可达」黄条数据源。失败按 false（宁可漏报不误报降级）。
   */
  hubDegraded: boolean;
  /**
   * M2.5 T1 收紧：hub 目录健康状态是否已成功读取（known=false 时占位 false
   * 的 hubDegraded 只是提示条语义，不代表目录可信——播种门控必须另判）。
   */
  hubStatusKnown: boolean;
  /**
   * M2.5 终审 FIX-1：hub 是否未接入（getCatalogStatus.hubNotEnrolled）。
   * 未接入 ≠ 目录为空——兜底记账行（已装但目录无此条目）不得作为
   * 「已是最新」的证据，播种门控据此拒绝建基线。
   */
  hubNotEnrolled: boolean;
  /**
   * M1 Task 14：hub 发布事件带来的最新版本表（key `${type}:${slug}` → 版本）。
   * 已装 hub 资源与该表 semver 前进比较（M2.3 T2——lib/version-compare 镜像
   * 单源）得「可更新」角标；installResource 成功且记账版本到达事件版本才消键。
   */
  hubUpdates: Record<string, string>;
  /**
   * M2.5 T1（A1）：某类型是否已成功拉取过 hub 目录（播种基线已建立）。
   * 卡片三态依据——未播种且无事件时不断言「已是最新」（无目录证据）。
   * 仅在 hub 源可信（sources[hub].degraded===false）的 load 成功后置 true。
   */
  hubSeeded: Record<string, boolean>;
  /**
   * M5.0：hub 目录归属快照（key `${type}:${slug}` → 目录条目）。徽标/发布钮/
   * 下架钮收敛的判定输入；hubOwnershipKnown=false 时消费方判 unknown（保留按钮）。
   */
  hubOwnership: Record<string, HubOwnershipEntry>;
  /** M5.0：归属快照是否已成功拉取（未接入/失败 → false，判 unknown 安全降级） */
  hubOwnershipKnown: boolean;
  /** M5.0：本机节点 id（hubCatalogOwnership.selfNodeId 透传；未接入 null） */
  hubSelfNodeId: string | null;
  /** 当前 type tab，'all' = 不限 */
  typeFilter: ResourceFilter['type'] | 'all';
  /** 当前 source tab，'all' = 不限 */
  sourceFilter: ResourceFilter['source'] | 'all';
  /**
   * 技能页分类筛选（技能库界面优化 2026-12-04 §6.3）：'' = 不限（G8 修复波起哨兵
   * 用空串——分类名经校验恒非空，不会与用户起名的分类撞车；该功能未发布、无存量
   * 持久化值）。纯前端过滤（与来源筛选同一套口径），不跨重启记忆；setActiveType
   * 切页时重置（N1 同理由）。
   */
  categoryFilter: string;
  /** 搜索关键词（前端过滤，无 IPC） */
  query: string;

  /**
   * M5.1 §1.1：插件×本地副本重复清单（pluginDupScan）——库页提示条数据源。
   * resource:list 已归并隐藏 custom 副本行，本清单独立拉取（TypePageShell 挂载
   * /清理后刷新）；失败静默空数组（提示条不渲染，非阻断）。
   */
  pluginDups: PluginDupIssue[];

  /** 资源库重设计：当前激活的资源页类型（无 'all'——三页结构） */
  activeType: ResourceType;

  /** 按当前 filter 重新拉取列表 */
  load: () => Promise<void>;
  /** 切换 type tab 并刷新 */
  setTypeFilter: (f: ResourceFilter['type'] | 'all') => void;
  /** 切换 source tab 并刷新 */
  setSourceFilter: (f: ResourceFilter['source'] | 'all') => void;
  /** 设置技能页分类筛选（纯前端过滤，无 IPC；'' = 不限）；同时清掉陈旧的成功提示 */
  setCategoryFilter: (next: string) => void;
  /** 设置搜索关键词（不触发 IPC）；同时清掉陈旧的成功提示 */
  setQuery: (q: string) => void;
  /** 切换资源页：驱动 typeFilter、持久化、立即刷新 */
  setActiveType: (t: ResourceType) => void;
  /** 删除/卸载某资源后刷新 */
  deleteResource: (id: string) => Promise<void>;
  /** D9：拉取目录健康状态（hub 源写 hubDegraded；失败静默回 false） */
  loadCatalogStatus: () => Promise<void>;
  /**
   * M1 Task 14：订阅 hub:resourcePublished（含本机与其他节点的发布），按
   * `${type}:${slug}` 记录最新版本到 hubUpdates；事件同时触发一次 load()
   * 刷新列表与来源计数（M3.0 验收 D1——主进程目录已 upsert，不重拉则计数
   * 停留上次快照）。返回解订阅函数（View 卸载调用）。
   * M3.4 §2.4：同挂 hub:resourceUnpublished 订阅——撤回事件清该 slug 的全部
   * 角标键（事件载荷不带 type，键按 `:${slug}` 后缀匹配）+ 触发一次 load()
   * 刷新目录（主进程目录源已剔除，renderer 列表源于 IPC 拉取——事件到时刷新
   * 即可见；与 View 层下架成功路径的 load 幂等并存）。
   */
  initHubUpdates: () => () => void;
  /**
   * 资源创建六工具 Task 8：订阅 resource:changed 推送（主进程资源域任何写操作
   * 成功即广播），事件驱动 load() 重拉列表——agent 会话内经工具创建资源时库页
   * 自动刷新，无需用户手动刷新/重进。幂等：模块级 flag 防重复订阅，订阅生命
   * 周期 = 应用进程（不随视图卸载退订，重进库页不叠加监听）。
   */
  initResourceChanged: () => void;
  /**
   * 订阅活动工作空间切换（插件总闸覆盖插件智能体，问题 ①）：activeWorkspaceId 变为
   * 非 null 时 load() 重拉——插件行启停态经 resource:list 的 workspaceId 解析，不重拉
   * 则开关停在上一个工作空间的状态、点击却写进当前工作空间。变为 null（标签全关）
   * 不拉；id 没变的写入（工作空间列表重拉等）也不拉。幂等：重复调用返回同一个
   * 解订阅句柄，不重复订阅；订阅生命周期 = 应用进程（与 initResourceChanged 同款，
   * 不随视图卸载退订）。
   */
  initWorkspaceSync: () => () => void;
  /**
   * M2.5 T1（A1）：用目录版本播种某类型的更新基线——只作用于该类型（其他
   * 类型 key 不动），入表条件 compareVersions(目录版本, 已装版本) > 0。
   * hub 源降级或未接入时整体早退（既不清空也不新增）。事件路径仍为增量。
   */
  seedHubUpdates: (type: ResourceType, entries: Array<{ slug: string; version: string }>) => void;
  /**
   * M5.0：拉取 hub 目录归属快照（徽标/发布钮/下架钮收敛判定输入）。失败静默
   * 置 unknown（hubOwnershipKnown=false——按钮保留，403 兜底）；发布/撤回事件
   * 与 load 后自动重拉（幂等）。
   */
  loadHubOwnership: () => Promise<void>;
  /**
   * M5.1：拉取插件×本地副本重复清单（提示条数据源）。失败静默空（非阻断）。
   */
  loadPluginDups: () => Promise<void>;
  /**
   * M5.1：一键清理插件重复的本地副本——部分失败续删（failures 明细落 error
   * 红条），全成功落 installNotice 横幅；两条路径都刷新列表 + 重复清单。
   */
  cleanupPluginDups: (targets: PluginDupTarget[]) => Promise<void>;
  /**
   * 组⑤：MCP 启停——写库 + 禁用时断开运行实例；成功横幅 + 列表刷新，
   * 失败落 error 字段（红色横幅）。name 为 MCP 注册名（item.slug）。
   */
  setMcpEnabled: (name: string, enabled: boolean) => Promise<void>;
  /**
   * 插件启停（spec 2026-10-15 §7.1，workspace 级）：调 plugin.setEnabled 后
   * 刷新列表（启停态经 resource:list 的 workspaceId 解析）。失败落 error。
   */
  setPluginEnabled: (id: string, workspaceId: string, enabled: boolean) => Promise<void>;
  /**
   * 安装某资源后刷新；返回成功布尔（false 时错误在 error 字段）——hub agent
   * 安装引导据此触发。横幅精修归 Task 6。
   */
  installResource: (id: string) => Promise<boolean>;
}

/** load 序号（过期响应丢弃——见 load 内注释） */
let loadSeq = 0;

/** resource:changed 是否已订阅（幂等防重复订阅——见 initResourceChanged） */
let resourceChangedSubscribed = false;

/** 活动工作空间切换是否已订阅（幂等防重复订阅——见 initWorkspaceSync） */
let workspaceSyncSubscribed = false;
/** initWorkspaceSync 的解订阅句柄（重复调用原样返回；未订阅时为 null） */
let workspaceSyncDispose: (() => void) | null = null;

export const useResourceStore = create<ResourceStore>((set, get) => ({
  items: [],
  loading: false,
  error: null,
  installNotice: null,
  hubDegraded: false,
  hubStatusKnown: false,
  hubNotEnrolled: false,
  hubUpdates: {},
  hubSeeded: {},
  hubOwnership: {},
  hubOwnershipKnown: false,
  hubSelfNodeId: null,
  typeFilter: 'all',
  sourceFilter: 'all',
  categoryFilter: '',
  query: '',
  pluginDups: [],
  activeType: 'agent',

  load: async () => {
    // 过期响应丢弃（2026-10-30 e2e 实锤）：切类型页会连发 load（agent 页冷挂载
    // 慢查询 + 切 skill 快查询），晚到的旧响应若照写 items 会出现「skill 页渲染
    // agent 卡」的错页驻留——序号守卫，只有最新一次 load 的结果可落地。
    const seq = ++loadSeq;
    set({ loading: true, error: null });
    try {
      // 来源筛选在前端做（计数需要全量）——IPC filter 只下发 type 维度；
      // workspaceId 供插件行启停态解析（无活跃 workspace 时缺省 = 按启用展示）
      const filter: ResourceFilter = {};
      const { typeFilter } = get();
      if (typeFilter !== 'all') filter.type = typeFilter;
      const wsId = useWorkspaceStore.getState().activeWorkspaceId;
      if (wsId) filter.workspaceId = wsId;
      const items = await ipc.resource.list(filter);
      if (seq !== loadSeq) return;
      set({ items, loading: false });
      // M2.5 T1（A1）：列表成功后按 hub 源健康度播种更新基线——重启/离线/带外
      // 目录变更后不再只依赖 resource.published 事件。degraded 为真时完全不动
      //（不清空既有角标，也不新增）；stale 不影响（浏览链本就是 load）。
      await get().loadCatalogStatus();
      // 仅「状态已知且 hub 未降级、已接入」才播种：查询失败 = 状态未知 → 不播种
      //（不清空也不新增），卡片落回「未拉取」三态；hubDegraded 的 false 占位只服务
      // 提示条。未接入时目录为空但兜底记账行仍在（hub-install 的已装行）——此时
      // 播种会把记账版本当成目录证据，卡片谎报「已是最新」（M2.5 终审 FIX-1）。
      if (!get().hubStatusKnown || get().hubDegraded || get().hubNotEnrolled) return;
      const seededTypes: ResourceType[] =
        typeFilter === 'all' || typeFilter === undefined
          ? ['agent', 'mcp', 'skill', 'plugin']
          : [typeFilter];
      for (const t of seededTypes) {
        const entries = items.flatMap((i) =>
          i.type === t && i.source === 'hub' && i.version
            ? [{ slug: i.slug, version: i.version }]
            : [],
        );
        get().seedHubUpdates(t, entries);
      }
    } catch (err) {
      if (seq !== loadSeq) return;
      set({ error: (err as Error).message, loading: false });
    }
  },

  setTypeFilter: (f) => {
    set({ typeFilter: f, installNotice: null });
    void get().load();
  },

  setSourceFilter: (f) => {
    set({ sourceFilter: f, installNotice: null });
    // P2-5（M2 D7）：切换即重拉——hub 目录等远程源的增量不经重拉不可见。
    // load 仍只下发 type 维度，来源过滤照旧在前端做（计数需全量）。
    void get().load();
  },

  // 分类筛选是纯前端过滤（技能页下拉需要全量计数），不触发 IPC——与 setQuery 同口径
  setCategoryFilter: (next) => set({ categoryFilter: next, installNotice: null }),

  setQuery: (q) => set({ query: q, installNotice: null }),

  setActiveType: (t) => {
    // 持久化上次选择（写入失败静默——隐私模式等场景不影响内存状态）
    try {
      localStorage.setItem('momo.resourceLibrary.activeType', t);
    } catch {
      // 忽略
    }
    // 切类型页时重置来源与分类筛选：筛选是页面上下文，跨页残留会让新页列表静默变空
    // （2026-10-09 真机走查 N1：Agent 页点「网络」→ 切 MCP 页空列表被误读为空库；
    // 分类筛选随 2026-12-04 技能页加入，同理由一并重置；G8 起哨兵是空串）
    set({ activeType: t, typeFilter: t, sourceFilter: 'all', categoryFilter: '', installNotice: null });
    void get().load();
  },

  deleteResource: async (id) => {
    await ipc.resource.delete(id);
    await get().load();
  },

  loadCatalogStatus: async () => {
    try {
      const r = await ipc.resource.getCatalogStatus();
      set({
        hubDegraded: r.sources?.find((s) => s.source === 'hub')?.degraded ?? r.degraded ?? false,
        hubNotEnrolled: r.hubNotEnrolled ?? false,
        hubStatusKnown: true,
      });
    } catch {
      // 通道未就绪（主进程并行接线）或查询失败——不误报降级（提示条语义不变），
      // 但标记状态未知：播种据此拒绝建基线。
      set({
        hubDegraded: false,
        hubNotEnrolled: false,
        hubStatusKnown: false,
      });
    }
  },

  loadHubOwnership: async () => {
    try {
      const r = await ipc.resource.hubCatalogOwnership();
      set({
        hubOwnership: Object.fromEntries(
          r.entries.map((e) => [`${e.type}:${e.slug}`, e]),
        ),
        hubOwnershipKnown: !r.notEnrolled,
        hubSelfNodeId: r.selfNodeId,
      });
    } catch {
      // 查询失败 = 归属未知——整体判 unknown（按钮保留，发布尝试 403 兜底）
      set({ hubOwnership: {}, hubOwnershipKnown: false, hubSelfNodeId: null });
    }
  },

  loadPluginDups: async () => {
    try {
      set({ pluginDups: await ipc.resource.pluginDupScan() });
    } catch {
      // 查询失败静默空——提示条不渲染（非阻断，下次挂载/清理后重拉）
      set({ pluginDups: [] });
    }
  },

  cleanupPluginDups: async (targets) => {
    set({ error: null });
    let result;
    try {
      result = await ipc.resource.pluginDupCleanup(targets);
    } catch (err) {
      // 通道失败 = 零数据变化，无需刷新——错误直接落红条
      set({ error: `清理失败：${(err as Error).message}` });
      return;
    }
    // 先刷新再落反馈：load() 开头会清 error（过期响应丢弃语义），后置写入才留得住
    await get().load();
    await get().loadPluginDups();
    if (result.failures.length > 0) {
      set({
        error: `清理部分失败：${result.failures
          .map((f) => `${f.slug}（${f.reason}）`)
          .join('、')}`,
      });
    } else {
      set({ installNotice: `已清理 ${result.deleted.length} 个与插件重复的本地副本` });
    }
  },

  initHubUpdates: () => {
    const offPublished = ipc.hub.onResourcePublished((e: HubResourcePublishedEvent) => {
      // FIX-2：hub 支持乱序发布、latest=semver max——事件只能把基线抬高。
      // 低版事件覆盖会让「可更新」指向旧版本，点更新实际装高版（错版本）。
      const key = `${e.type}:${e.slug}`;
      const current = get().hubUpdates[key];
      if (current === undefined || compareVersions(e.version, current) > 0) {
        set((s) => ({ hubUpdates: { ...s.hubUpdates, [key]: e.version } }));
      }
      // 发布即时同步（M3.0 验收 D1）：主进程目录源已 upsert 该条目（M3.4 §2.3
      // applyPublishedEvent），renderer 列表/来源计数源于 IPC 拉取——事件到时不
      // 重拉则计数停留上次 load 快照（切页 remount 首拉与事件到达存在竞态，真机
      // 上首拉先到即陈旧到 reload）。与 onResourceUnpublished 同模式：load 幂等。
      // M5.0：归属随发布事件变化（发布即认领）——归属快照一并重拉。
      void get().load();
      void get().loadHubOwnership();
    });
    const offUnpublished = ipc.hub.onResourceUnpublished((e: HubResourceUnpublishedEvent) => {
      // 撤回即时同步：清该 slug 的全部类型角标键 + 刷新一次目录（幂等——
      // 目录已无此条目时 load 结果不变）；M5.0 归属快照同刷（条目已撤出目录）
      const suffix = `:${e.slug}`;
      const next = Object.fromEntries(
        Object.entries(get().hubUpdates).filter(([key]) => !key.endsWith(suffix)),
      );
      set({ hubUpdates: next });
      void get().load();
      void get().loadHubOwnership();
    });
    return () => {
      offPublished();
      offUnpublished();
    };
  },

  initResourceChanged: () => {
    if (resourceChangedSubscribed) return;
    resourceChangedSubscribed = true;
    ipc.resource.onResourceChanged(() => {
      void get().load();
    });
  },

  initWorkspaceSync: () => {
    if (workspaceSyncSubscribed) return workspaceSyncDispose!;
    const unsubscribe = useWorkspaceStore.subscribe((s, prev) => {
      // 只认「活动工作空间换成了另一个」：zustand 的任何 set 都会通知订阅者，
      // id 没变的写入（工作空间列表重拉、重命名）不拉；变为 null（标签全关）不拉
      if (s.activeWorkspaceId !== prev.activeWorkspaceId && s.activeWorkspaceId !== null) {
        void get().load();
      }
    });
    // 句柄自清：调用即解订阅并复位幂等标志——否则句柄被调用（如被当 effect 清理
    // 函数返回）后，再次 init 拿回的是已失效的句柄、永不重订。只清自己这一份：
    // 旧句柄在状态已清、又 init 出新订阅之后再被调到，不得清掉新订阅的标志
    const dispose = () => {
      unsubscribe();
      if (workspaceSyncDispose !== dispose) return;
      workspaceSyncDispose = null;
      workspaceSyncSubscribed = false;
    };
    workspaceSyncDispose = dispose;
    workspaceSyncSubscribed = true;
    return dispose;
  },

  seedHubUpdates: (type, entries) => {
    // 目录不可信（降级 / 未接入）时整体早退：不清空既有 key，也不新增基线。
    if (get().hubDegraded || get().hubNotEnrolled) return;
    const { items, hubUpdates, hubSeeded } = get();
    const prefix = `${type}:`;
    const next = { ...hubUpdates };
    // 本类型作用域内对账：只清理已不成立的键（已装达到/超过键版本），其他类型不碰
    for (const key of Object.keys(next)) {
      if (!key.startsWith(prefix)) continue;
      const item = items.find(
        (i) => i.type === type && i.slug === key.slice(prefix.length) && i.source === 'hub',
      );
      if (!item) continue;
      const current = next[key];
      if (current === undefined) continue;
      const anchor = item.installedVersion ?? item.version;
      if (!item.installed || !anchor || compareVersions(current, anchor) <= 0) {
        delete next[key];
      }
    }
    // 目录基线：仅目录版本高于已装版本才入表；与既有事件版本取高（事件=增量）
    for (const entry of entries) {
      const item = items.find(
        (i) => i.type === type && i.slug === entry.slug && i.source === 'hub',
      );
      if (!item?.installed) continue;
      const anchor = item.installedVersion ?? item.version;
      if (!anchor || compareVersions(entry.version, anchor) <= 0) continue;
      const key = `${type}:${entry.slug}`;
      const current = next[key];
      if (current === undefined || compareVersions(entry.version, current) > 0) {
        next[key] = entry.version;
      }
    }
    set({ hubUpdates: next, hubSeeded: { ...hubSeeded, [type]: true } });
  },

  setMcpEnabled: async (name, enabled) => {
    set({ error: null });
    try {
      await ipc.resource.setMcpEnabled(name, enabled);
    } catch (err) {
      set({ error: `启停失败：${(err as Error).message}` });
      return;
    }
    set({
      installNotice: enabled
        ? `已启用「${name}」`
        : `已停用「${name}」，正在运行的连接已断开`,
    });
    await get().load();
  },

  setPluginEnabled: async (id, workspaceId, enabled) => {
    set({ error: null });
    try {
      await ipc.plugin.setEnabled(id, workspaceId, enabled);
    } catch (err) {
      set({ error: `启停失败：${(err as Error).message}` });
      return;
    }
    set({ installNotice: enabled ? `已启用插件「${id}」` : `已停用插件「${id}」` });
    await get().load();
  },

  installResource: async (id) => {
    set({ error: null });
    const before = get().items.find((i) => i.id === id);
    try {
      const result = await ipc.resource.install(id);
      await get().load();
      const after = get().items.find((i) => i.id === id);
      if (after?.source === 'hub') {
        // hub 项：横幅区分首装/更新/已是最新 + 消角标键（M1 Task 14 + M2.3 T2
        // D3-2/D3-3 消键条件化：仅记账版本 semver 到达事件版本才消——安装未
        // 达事件版本时键保留，角标继续指向新版本，不误报「已是最新」）
        const { hubUpdates } = get();
        const key = `${after.type}:${after.slug}`;
        const eventVersion = hubUpdates[key];
        if (
          eventVersion !== undefined &&
          after.installedVersion !== undefined &&
          compareVersions(after.installedVersion, eventVersion) >= 0
        ) {
          const next = { ...hubUpdates };
          delete next[key];
          set({ hubUpdates: next });
        }
        // alreadyLatest 回执（主进程 semver 判定 target ≤ 已装——零动作）：
        // 如实报「已是最新版本」，不谎报「已更新」（结构化窄化：install 返回联合
        // 中的 HubInstallResult 分支，见 ipc/types.d.ts）
        const hubResult = result as { alreadyLatest?: boolean; version?: string } | null | undefined;
        const alreadyLatest = hubResult?.alreadyLatest === true;
        set({
          installNotice: alreadyLatest
            ? `「${after.name}」已是最新版本（v${after.installedVersion ?? hubResult?.version ?? ''}）`
            : before?.installed
              ? `已从 momo-hub 更新「${after.name}」`
              : `已从 momo-hub 安装「${after.name}」`,
        });
        return true;
      }
      // 落地 ok → 设置成功横幅；item 在 load 后会出现在「自定义」筛选下
      set({ installNotice: '已导入至「自定义」' });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set({
        error: hasKnownErrorPrefix(message) ? message : `导入失败：${message}`,
        loading: false,
        installNotice: null,
      });
      // 不 rethrow——安装失败必须落到 error 字段给 View 渲染，
      // 避免 unhandled rejection；调用方 await installResource() 拿到 false 语义
      return false;
    }
  },
}));

/** 测试清理：解订阅并复位幂等标志（经句柄自清——见 initWorkspaceSync） */
export function __resetWorkspaceSyncForTest(): void {
  workspaceSyncDispose?.();
}

// 启动恢复上次激活的资源页类型（失效值回退 'agent'；typeFilter 同步对齐）
{
  const persisted = (() => {
    try {
      return localStorage.getItem('momo.resourceLibrary.activeType');
    } catch {
      return null;
    }
  })();
  const valid: ResourceType =
    persisted === 'agent' || persisted === 'mcp' || persisted === 'skill' || persisted === 'plugin'
      ? persisted
      : 'agent';
  useResourceStore.setState({ activeType: valid, typeFilter: valid });
}

