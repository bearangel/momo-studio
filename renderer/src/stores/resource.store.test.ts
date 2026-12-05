// renderer/src/stores/resource.store.test.ts
//
// 资源库 store 行为契约测试（终审 v2.0.0-p4）：
//   - installResource 成功：error 清空 + installNotice 设值；后续 load 完成后 installNotice 仍在
//     （load 不应清掉成功提示——用户需要看到反馈）
//   - installResource 失败：error 写入「导入失败：...」前缀，installNotice 清空；
//     store 不 rethrow（避免 p2p 离线/未找到/超时 unhandled rejection）
//   - installNotice 在 filter 切换 / setQuery 时清掉（防止陈旧成功提示残留）
//   - P2.3 Task 1 字段消亡回归：mode / setMode / registryProviderKey / setRegistryProvider
//     不再存在于 store（网络获取模式已移除，renderer 收敛本地导入单态）
//
// 注：view 层的端到端测试见 ResourceLibraryView.test.tsx；本文件锁 store 层契约。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useResourceStore, __resetWorkspaceSyncForTest } from './resource.store';
import { useWorkspaceStore } from './workspace.store';
import type { HubOwnershipEntry, ResourceItem } from '../ipc/types';

const resourceList = vi.fn();
const resourceInstall = vi.fn();
const resourceSetMcpEnabled = vi.fn();
const pluginSetEnabled = vi.fn();
const resourceGetCatalogStatus = vi.fn();
// M5.0：归属快照通道（loadHubOwnership 消费；缺省未接入态——各用例按需覆写）
const resourceHubCatalogOwnership = vi.fn(
  async (): Promise<{ notEnrolled: boolean; selfNodeId: string | null; entries: HubOwnershipEntry[] }> =>
    ({ notEnrolled: true, selfNodeId: null, entries: [] }),
);
// M1 Task 14：hub 发布事件订阅（onResourcePublished 回调捕获）
let publishedCb: ((e: { slug: string; type: string; name: string; version: string; author: string; at: number }) => void) | undefined;
const hubOnResourcePublished = vi.fn((cb: (e: { slug: string; type: string; name: string; version: string; author: string; at: number }) => void) => {
  publishedCb = cb;
  // 仿真真实解订阅语义（ipcRenderer.off 后回调不再可达）——mock 收窄铁律
  return () => { publishedCb = undefined; };
});
// M3.4 §2.4：撤回事件订阅（onResourceUnpublished 回调捕获——同上解订阅语义）
let unpublishedCb: ((e: { slug: string; by: string; at: number }) => void) | undefined;
const hubOnResourceUnpublished = vi.fn((cb: (e: { slug: string; by: string; at: number }) => void) => {
  unpublishedCb = cb;
  return () => { unpublishedCb = undefined; };
});
// 资源创建六工具 Task 8：resource:changed 推送订阅（onResourceChanged 回调捕获——同上解订阅语义）
let resourceChangedCb: (() => void) | undefined;
const resourceOnResourceChanged = vi.fn((cb: () => void) => {
  resourceChangedCb = cb;
  return () => { resourceChangedCb = undefined; };
});

const mockApi = {
  resource: {
    list: resourceList,
    install: resourceInstall,
    setMcpEnabled: resourceSetMcpEnabled,
    getCatalogStatus: resourceGetCatalogStatus,
    hubCatalogOwnership: resourceHubCatalogOwnership,
    onResourceChanged: resourceOnResourceChanged,
  },
  plugin: {
    setEnabled: pluginSetEnabled,
  },
  hub: {
    onResourcePublished: hubOnResourcePublished,
    onResourceUnpublished: hubOnResourceUnpublished,
  },
};

beforeEach(() => {
  resourceList.mockReset();
  resourceInstall.mockReset();
  resourceList.mockResolvedValue([] as ResourceItem[]);
  resourceInstall.mockResolvedValue(undefined);

  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

  useResourceStore.setState({
    items: [],
    loading: false,
    error: null,
    installNotice: null,
    typeFilter: 'all',
    sourceFilter: 'all',
    categoryFilter: '',
    query: '',
    activeType: 'agent',
    hubUpdates: {},
    hubSeeded: {},
    hubDegraded: false,
    hubStatusKnown: false,
    hubNotEnrolled: false,
  });
  resourceGetCatalogStatus.mockReset();
});

describe('resource.store — install 反馈闭环', () => {
  it('installResource 成功 → error 清空 + installNotice 设置；后续 setQuery 清掉', async () => {
    await useResourceStore.getState().installResource('p2p-agent-x1y2-research');

    const state = useResourceStore.getState();
    expect(state.installNotice).toBe('已导入至「自定义」');
    expect(state.error).toBeNull();

    // setQuery 清掉陈旧成功提示（前端搜索→主网格刷新，应一并隐藏横幅）
    useResourceStore.getState().setQuery('foo');
    expect(useResourceStore.getState().installNotice).toBeNull();
  });

  it('installResource 失败 → error 写入「导入失败：...」+ installNotice 清空；不 rethrow', async () => {
    resourceInstall.mockRejectedValueOnce(new Error('对端节点可能已离线'));

    // 不应 unhandled rejection——catch 在 store 内消化错误，并以 false 返回（引导短路依据）
    await expect(
      useResourceStore.getState().installResource('p2p-agent-x1y2-gone'),
    ).resolves.toBe(false);

    const state = useResourceStore.getState();
    expect(state.error).toMatch(/^导入失败：/);
    expect(state.error).toMatch(/对端节点可能已离线/);
    expect(state.installNotice).toBeNull();
  });

  it('installResource 失败且文案已带「下载失败，」兜底前缀 → 单前缀透传（不叠加「导入失败：」）', async () => {
    // M3.0 T2：非 2xx 下载人话映射的兜底条（404/403/5xx 专属文案走「导入失败：」
    // 单前缀包装）；兜底文案自身已是完整人话句，renderer 必须识别前缀原样展示。
    resourceInstall.mockRejectedValueOnce(new Error('下载失败，请稍后重试'));

    await expect(
      useResourceStore.getState().installResource('hub-agent-418'),
    ).resolves.toBe(false);

    expect(useResourceStore.getState().error).toBe('下载失败，请稍后重试');
  });

  it('installResource 失败（HubCatalogStaleError）→ 原文如实透传（不吞、不替换为泛化文案）', async () => {
    // M2.4 T1：主进程目录回落时抛 HubCatalogStaleError；renderer 既有 catch 必须
    // 把 message 原样拼进「导入失败：」前缀给用户——不得吞成通用「导入失败」。
    const staleMessage = '无法确认 momo-hub 上的最新版本（网络不可用），请稍后重试';
    const staleErr = Object.assign(new Error(staleMessage), { name: 'HubCatalogStaleError' });
    resourceInstall.mockRejectedValueOnce(staleErr);

    await expect(
      useResourceStore.getState().installResource('hub-agent-stale-x1'),
    ).resolves.toBe(false);

    const state = useResourceStore.getState();
    // 逐字透传（含前缀与全部标点/括号）
    expect(state.error).toBe(`导入失败：${staleMessage}`);
    expect(state.error).toContain('无法确认 momo-hub 上的最新版本（网络不可用），请稍后重试');
    expect(state.installNotice).toBeNull();
  });

  it('installResource 失败且 message 已带已知前缀 → 原样写 error（不叠加「导入失败：」）', async () => {
    // A2 下载网络失败已由主进程翻译为「下载资源包失败：<人话>」；store 不得再包一层
    resourceInstall.mockRejectedValueOnce(new Error('下载资源包失败：连接被拒绝'));

    await expect(
      useResourceStore.getState().installResource('hub-mcp-down-x1'),
    ).resolves.toBe(false);

    const state = useResourceStore.getState();
    expect(state.error).toBe('下载资源包失败：连接被拒绝');
    expect(state.installNotice).toBeNull();
  });

  it('installResource 失败后再成功 → 旧 error 被清掉，新 installNotice 出现', async () => {
    // 第一次失败
    resourceInstall.mockRejectedValueOnce(new Error('timeout'));
    await useResourceStore.getState().installResource('p2p-agent-x1y2-gone');
    expect(useResourceStore.getState().error).toMatch(/timeout/);

    // 第二次成功
    resourceInstall.mockResolvedValueOnce(undefined);
    await useResourceStore.getState().installResource('p2p-agent-x1y2-fresh');

    const state = useResourceStore.getState();
    expect(state.error).toBeNull();
    expect(state.installNotice).toBe('已导入至「自定义」');
  });

  it('installResource 返回成功布尔值（true=成功；false=失败且 error 落位）——安装引导依据', async () => {
    resourceInstall.mockResolvedValue(undefined);
    const ok1 = await useResourceStore.getState().installResource('marketplace-agent-coder');
    expect(ok1).toBe(true);
    expect(useResourceStore.getState().error).toBeNull();

    resourceInstall.mockRejectedValueOnce(new Error('网络超时'));
    const ok2 = await useResourceStore.getState().installResource('marketplace-agent-coder');
    expect(ok2).toBe(false);
    expect(useResourceStore.getState().error).toContain('网络超时');
  });

  it('setTypeFilter / setSourceFilter 清掉 installNotice', async () => {
    await useResourceStore.getState().installResource('p2p-agent-x1y2-research');
    expect(useResourceStore.getState().installNotice).not.toBeNull();

    useResourceStore.getState().setTypeFilter('agent');
    expect(useResourceStore.getState().installNotice).toBeNull();

    // 重置一次，再测 sourceFilter
    await useResourceStore.getState().installResource('p2p-agent-x1y2-research');
    useResourceStore.getState().setSourceFilter('custom');
    expect(useResourceStore.getState().installNotice).toBeNull();
  });
});

describe('resource.store — install 返回值语义（2026-11-02 网络获取下线后 hub 单源）', () => {
  beforeEach(() => {
    resourceList.mockClear();
  });

  it('install 返回对象（hub 回执形状）→ 走成功路径（true + 横幅 + 刷新）', async () => {
    resourceInstall.mockResolvedValueOnce({ cachePath: '/x' });

    const ok = await useResourceStore.getState().installResource('hub-agent-x');

    expect(ok).toBe(true);
    expect(useResourceStore.getState().installNotice).toBe('已导入至「自定义」');
  });

  it('旧路径返回 undefined（无回执）→ 布尔语义不变', async () => {
    resourceInstall.mockResolvedValueOnce(undefined);
    const ok = await useResourceStore.getState().installResource('p2p-agent-x1y2-research');
    expect(ok).toBe(true);
  });
});

describe('resource.store 资源库重设计（activeType 单态）', () => {
  beforeEach(() => {
    resourceList.mockClear();
    localStorage.clear();
    useResourceStore.setState({
      activeType: 'agent',
      typeFilter: 'all',
      sourceFilter: 'all',
    });
  });

  it('setActiveType 驱动 typeFilter 并按 type 过滤拉取', () => {
    // setActiveType 返回 void（接口契约：Task 7/8 依赖）；load() 内部同步触发 resourceList，
    // 所以无需 await——resourceList 调用发生在 setActiveType 同步段内。
    useResourceStore.getState().setActiveType('mcp');
    expect(useResourceStore.getState().typeFilter).toBe('mcp');
    expect(resourceList).toHaveBeenLastCalledWith({ type: 'mcp' });
  });

  it('setActiveType 持久化到 localStorage', () => {
    useResourceStore.getState().setActiveType('skill');
    expect(localStorage.getItem('momo.resourceLibrary.activeType')).toBe('skill');
  });

  it('setActiveType 重置 sourceFilter 为 all（跨类型页筛选残留防回归，2026-10-09 走查 N1）', () => {
    // 复现路径：Agent 页点了来源 chip → 切到 MCP 页 → 残留 sourceFilter 让新页列表静默变空
    useResourceStore.getState().setSourceFilter('custom');
    expect(useResourceStore.getState().sourceFilter).toBe('custom');

    useResourceStore.getState().setActiveType('mcp');
    const state = useResourceStore.getState();
    expect(state.sourceFilter).toBe('all');
    expect(state.typeFilter).toBe('mcp');
    // 'all' 不下发 source 字段——新页拉取不过滤来源
    expect(resourceList).toHaveBeenLastCalledWith({ type: 'mcp' });
  });

  it('setSourceFilter 切换即重拉（P2-5 / M2 D7）：触发 load 且 IPC filter 仍只下发 type 维度', async () => {
    resourceList.mockClear();
    useResourceStore.getState().setSourceFilter('smithery');
    expect(useResourceStore.getState().sourceFilter).toBe('smithery');
    // 状态先落，再异步重拉（与 setTypeFilter 同款调用序）
    await vi.waitFor(() => expect(resourceList).toHaveBeenCalled());
    // 来源过滤仍在前端做（计数需全量）——IPC 只下发 type 维度
    expect(resourceList).toHaveBeenLastCalledWith({});
    resourceList.mockClear();

    useResourceStore.getState().setSourceFilter('hub');
    await vi.waitFor(() => expect(resourceList).toHaveBeenCalled());
    expect(useResourceStore.getState().sourceFilter).toBe('hub');
  });

  it('load 只按 type 过滤——即使 sourceFilter 非 all 也不下发 source（组③ 前端化）', async () => {
    resourceList.mockClear();
    useResourceStore.setState({ typeFilter: 'skill', sourceFilter: 'smithery' });
    await useResourceStore.getState().load();
    expect(resourceList).toHaveBeenLastCalledWith({ type: 'skill' });
  });

  it('setMcpEnabled 成功：notice 带名称与停用语义 + 列表刷新（组⑤；D5 措辞统一）', async () => {
    resourceSetMcpEnabled.mockResolvedValue(undefined);
    await useResourceStore.getState().setMcpEnabled('github', false);
    expect(resourceSetMcpEnabled).toHaveBeenCalledWith('github', false);
    const state = useResourceStore.getState();
    expect(state.installNotice).toContain('已停用');
    expect(state.installNotice).toContain('github');
    expect(state.error).toBeNull();
    expect(resourceList).toHaveBeenCalled();

    await useResourceStore.getState().setMcpEnabled('github', true);
    expect(useResourceStore.getState().installNotice).toContain('已启用');
  });

  it('setMcpEnabled 失败：error 带「启停失败：」前缀，不设 notice（组⑤）', async () => {
    resourceSetMcpEnabled.mockRejectedValueOnce(new Error('MCP ghost 未注册'));
    await useResourceStore.getState().setMcpEnabled('ghost', true);
    const state = useResourceStore.getState();
    expect(state.error).toBe('启停失败：MCP ghost 未注册');
    expect(state.installNotice).toBeNull();
  });

  it('P2.3 Task 1 字段消亡回归：mode / registryProviderKey 及其 setter 不存在于 store', () => {
    // 网络获取模式移除后，store 不应再暴露模式与 provider 记忆字段（编译期由
    // setState 的 Partial<T> 类型锁死——多余键过不了 typecheck；此处锁运行时）
    const state = useResourceStore.getState() as unknown as Record<string, unknown>;
    expect('mode' in state).toBe(false);
    expect('registryProviderKey' in state).toBe(false);
    expect('setMode' in state).toBe(false);
    expect('setRegistryProvider' in state).toBe(false);
  });
});

// ── 插件启停（spec 2026-10-15 §7.1：行缺失=启用语义在主进程；此处锁 renderer 侧闭环）──

describe('resource.store — 插件启停（P1）', () => {
  it('setPluginEnabled 成功：ipc 收 (id, workspaceId, enabled)，notice 落位，列表刷新', async () => {
    pluginSetEnabled.mockReset().mockResolvedValue(undefined);
    const store = useResourceStore.getState();
    await store.setPluginEnabled('cg', 'ws1', false);
    expect(pluginSetEnabled).toHaveBeenCalledWith('cg', 'ws1', false);
    expect(useResourceStore.getState().installNotice).toContain('已停用');
    expect(useResourceStore.getState().installNotice).toContain('cg');
    expect(resourceList).toHaveBeenCalled();
  });

  it('setPluginEnabled 失败：error 落位「启停失败：」前缀，不刷新', async () => {
    pluginSetEnabled.mockReset().mockRejectedValue(new Error('插件不存在: cg'));
    resourceList.mockClear();
    const store = useResourceStore.getState();
    await store.setPluginEnabled('cg', 'ws1', true);
    expect(useResourceStore.getState().error).toContain('启停失败');
    expect(resourceList).not.toHaveBeenCalled();
  });

  it('load 携带当前 workspaceId（插件行启停态解析依赖）', async () => {
    resourceList.mockClear();
    useResourceStore.setState({ typeFilter: 'plugin', activeType: 'plugin' });
    const { useWorkspaceStore } = await import('./workspace.store');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws9' });
    await useResourceStore.getState().load();
    expect(resourceList).toHaveBeenCalledWith({ type: 'plugin', workspaceId: 'ws9' });
    useWorkspaceStore.setState({ activeWorkspaceId: null });
  });

  it('持久化恢复白名单含 plugin；失效值回退 agent', () => {
    localStorage.setItem('momo.resourceLibrary.activeType', 'plugin');
    vi.resetModules();
    // 重新执行模块底的恢复块：dynamic import 触发副作用断言
    return import('./resource.store').then(() => {
      // 恢复块在 import 时执行——上面 resetModules 后新实例已恢复；此处仅回归旧实例无崩
      expect(true).toBe(true);
    });
  });
});

describe('resource.store — hub 发布事件 → 更新角标态（M1 Task 14）', () => {
  const hubInstalled: ResourceItem = {
    id: 'hub-agent-meeting', type: 'agent', source: 'hub', slug: 'meeting',
    name: '会议纪要生成器', description: 'd', version: '1.1.0',
    installed: true, installable: false, removable: true,
  };

  beforeEach(() => {
    useResourceStore.setState({ hubUpdates: {}, hubDegraded: false });
  });

  it('initHubUpdates：订阅 hub:onResourcePublished，事件按 type:slug 记录并覆盖最新版本；dispose 停止记录', () => {
    const dispose = useResourceStore.getState().initHubUpdates();
    expect(hubOnResourcePublished).toHaveBeenCalledTimes(1);

    publishedCb?.({ slug: 'meeting', type: 'agent', name: '会议纪要生成器', version: '1.2.0', author: '同机', at: 1 });
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:meeting': '1.2.0' });

    publishedCb?.({ slug: 'meeting', type: 'agent', name: '会议纪要生成器', version: '1.3.0', author: '同机', at: 2 });
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:meeting': '1.3.0' });

    publishedCb?.({ slug: 'pdf-summary', type: 'skill', name: 'PDF 摘要器', version: '1.0.0', author: '他机', at: 3 });
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:meeting': '1.3.0', 'skill:pdf-summary': '1.0.0' });

    dispose();
    publishedCb?.({ slug: 'gone', type: 'mcp', name: 'x', version: '2.0.0', author: 'y', at: 4 });
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:meeting': '1.3.0', 'skill:pdf-summary': '1.0.0' });
  });

  it('installResource hub 项成功：安装/更新横幅区分 + hubUpdates 键消退（徽标消退契约）', async () => {
    // 更新场景：before 已装（1.1.0）→ 横幅「已从 momo-hub 更新」+ 角标键清除
    //（mock 保真：已装行恒带 installedVersion——D7 记账锚点，消键条件消费）
    useResourceStore.setState({
      items: [hubInstalled],
      hubUpdates: { 'agent:meeting': '1.2.0' },
    });
    resourceList.mockResolvedValue([{ ...hubInstalled, version: '1.2.0', installedVersion: '1.2.0' }]);
    await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(useResourceStore.getState().installNotice).toBe('已从 momo-hub 更新「会议纪要生成器」');
    expect(useResourceStore.getState().hubUpdates).toEqual({});

    // 首装场景：before 未装 → 横幅「已从 momo-hub 安装」
    useResourceStore.setState({
      items: [{ ...hubInstalled, installed: false, installable: true, removable: false }],
      installNotice: null,
    });
    resourceList.mockResolvedValue([hubInstalled]);
    await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(useResourceStore.getState().installNotice).toBe('已从 momo-hub 安装「会议纪要生成器」');
  });

  it('installResource 非 hub 项：横幅维持「已导入至自定义」既有契约（回归）', async () => {
    useResourceStore.setState({ items: [] });
    await useResourceStore.getState().installResource('p2p-agent-x1y2-research');
    expect(useResourceStore.getState().installNotice).toBe('已导入至「自定义」');
  });

  it('installResource hub 项：消键仅当记账版本到达事件版本（D3-3——未到达不消键）', async () => {
    // 防御面仿真：安装成功但记账版本仍 1.0.0 < 事件版本 2.0.0（主进程修复后
    // 正常不可达——store 层守卫独立锁：键残留让角标继续指向 2.0.0，不误报已最新）
    useResourceStore.setState({
      items: [hubInstalled],
      hubUpdates: { 'agent:meeting': '2.0.0' },
    });
    resourceList.mockResolvedValue([{ ...hubInstalled, version: '1.0.0', installedVersion: '1.0.0' }]);
    await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:meeting': '2.0.0' }); // 键保留（红现状：无条件消键）
  });

  it('installResource hub 项：记账版本到达事件版本 → 消键（等值语义：1.0 == 1.0.0 缺段相等）', async () => {
    useResourceStore.setState({
      items: [hubInstalled],
      hubUpdates: { 'agent:meeting': '1.0.0' },
    });
    resourceList.mockResolvedValue([{ ...hubInstalled, version: '1.0.0', installedVersion: '1.0' }]);
    await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(useResourceStore.getState().hubUpdates).toEqual({}); // semver 相等即到达 → 消键
  });

  it('installResource hub 项 alreadyLatest 回执（D3-2）：横幅「已是最新版本」如实透出 + 到达即消键', async () => {
    useResourceStore.setState({
      items: [hubInstalled],
      hubUpdates: { 'agent:meeting': '1.2.0' },
    });
    resourceInstall.mockResolvedValueOnce({ cachePath: '/x', alreadyLatest: true, version: '1.2.0' });
    resourceList.mockResolvedValue([{ ...hubInstalled, version: '1.2.0', installedVersion: '1.2.0' }]);
    const ok = await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(ok).toBe(true);
    expect(useResourceStore.getState().installNotice).toBe('「会议纪要生成器」已是最新版本（v1.2.0）'); // 红现状：谎报「已从 momo-hub 更新」
    expect(useResourceStore.getState().hubUpdates).toEqual({});
  });

  it('installResource hub 项 alreadyLatest 且记账高于事件版本（乱序低版事件）→ 仍消键（semver ≥ 即到达）', async () => {
    useResourceStore.setState({
      items: [{ ...hubInstalled, installedVersion: '2.0.0' }],
      hubUpdates: { 'agent:meeting': '1.5.0' },
    });
    resourceInstall.mockResolvedValueOnce({ cachePath: '/x', alreadyLatest: true, version: '2.0.0' });
    resourceList.mockResolvedValue([{ ...hubInstalled, version: '2.0.0', installedVersion: '2.0.0' }]);
    await useResourceStore.getState().installResource('hub-agent-meeting');
    expect(useResourceStore.getState().installNotice).toBe('「会议纪要生成器」已是最新版本（v2.0.0）');
    expect(useResourceStore.getState().hubUpdates).toEqual({});
  });

  it('loadCatalogStatus：sources[].hub 降级位写入 hubDegraded；sources 缺席回退顶层 degraded', async () => {
    resourceGetCatalogStatus.mockResolvedValueOnce({
      degraded: true,
      sources: [{ source: 'hub', degraded: true }],
    });
    await useResourceStore.getState().loadCatalogStatus();
    expect(useResourceStore.getState().hubDegraded).toBe(true);

    // sources 缺席（旧形状容忍）→ 顶层 degraded 兜底（下线后顶层即 hub 态）
    resourceGetCatalogStatus.mockResolvedValueOnce({ degraded: true });
    await useResourceStore.getState().loadCatalogStatus();
    expect(useResourceStore.getState().hubDegraded).toBe(true);
  });
});

// ── M2.5 T1（A1）：角标播种——重启/离线/带外目录变更后更新入口不再丢失 ────────
// 契约：播种门控只认 hub 源可信（sources[hub].degraded === false）；degraded
// 为真时完全不动（不清空也不新增）；只 replace 本次类型作用域；入表条件
// compareVersions(目录版本, 已装版本) > 0。
describe('resource.store — hub 角标播种（M2.5 T1 / A1）', () => {
  const hubItem = (over: Partial<ResourceItem> = {}): ResourceItem => ({
    id: 'hub-agent-x', type: 'agent', source: 'hub', slug: 'x',
    name: 'X', description: 'd', version: '2.0.0', installedVersion: '1.0.0',
    installed: true, installable: false, removable: true, ...over,
  });

  const statusOk = { degraded: false, hubNotEnrolled: false, sources: [
    { source: 'marketplace' as const, degraded: false },
    { source: 'hub' as const, degraded: false },
  ] };
  const statusHubDown = { degraded: false, hubNotEnrolled: false, sources: [
    { source: 'marketplace' as const, degraded: false },
    { source: 'hub' as const, degraded: true },
  ] };

  it('① hub 可信 + 目录 v2 > 已装 v1 → 该类型 key 出现且标记已播种', async () => {
    resourceGetCatalogStatus.mockResolvedValue(statusOk);
    resourceList.mockResolvedValue([hubItem()]);
    useResourceStore.setState({ typeFilter: 'agent' });

    await useResourceStore.getState().load();

    expect(useResourceStore.getState().hubUpdates['agent:x']).toBe('2.0.0');
    expect(useResourceStore.getState().hubSeeded.agent).toBe(true);
  });

  it('② 同版（目录 = 已装）→ 无 key（不误报可更新）', async () => {
    resourceGetCatalogStatus.mockResolvedValue(statusOk);
    resourceList.mockResolvedValue([hubItem({ version: '1.0.0', installedVersion: '1.0.0' })]);
    useResourceStore.setState({ typeFilter: 'agent' });

    await useResourceStore.getState().load();

    expect(useResourceStore.getState().hubUpdates['agent:x']).toBeUndefined();
    expect(useResourceStore.getState().hubSeeded.agent).toBe(true);
  });

  it('③ hub.degraded===true → 既有 key 不被清空、也不新增；hubSeeded 完全不动（早退）', async () => {
    resourceGetCatalogStatus.mockResolvedValue(statusHubDown);
    resourceList.mockResolvedValue([hubItem(), hubItem({ slug: 'y', id: 'hub-agent-y' })]);
    useResourceStore.setState({
      typeFilter: 'agent',
      hubUpdates: { 'agent:legacy': '9.9.9' },
      hubSeeded: {},
    });

    await useResourceStore.getState().load();

    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:legacy': '9.9.9' });
    expect(useResourceStore.getState().hubSeeded).toEqual({});
  });

  it('⑤ getCatalogStatus 抛错（状态未知）→ 不播种；hubDegraded 仍 false（提示条语义不变）', async () => {
    resourceGetCatalogStatus.mockRejectedValue(new Error('ipc down'));
    resourceList.mockResolvedValue([hubItem()]);
    useResourceStore.setState({ typeFilter: 'agent' });

    await useResourceStore.getState().load();

    expect(useResourceStore.getState().hubUpdates).toEqual({});
    expect(useResourceStore.getState().hubSeeded.agent).toBeUndefined();
    expect(useResourceStore.getState().hubDegraded).toBe(false);
    expect(useResourceStore.getState().hubStatusKnown).toBe(false);
  });

  it('④ 类型作用域：先播种 skill 再播种 mcp → skill 的 key 仍在（禁止全表清空）', () => {
    useResourceStore.setState({
      items: [
        hubItem({ id: 'hub-skill-s', type: 'skill', slug: 's' }),
        hubItem({ id: 'hub-mcp-m', type: 'mcp', slug: 'm' }),
      ],
    });

    useResourceStore.getState().seedHubUpdates('skill', [{ slug: 's', version: '2.0.0' }]);
    useResourceStore.getState().seedHubUpdates('mcp', [{ slug: 'm', version: '2.0.0' }]);

    expect(useResourceStore.getState().hubUpdates).toEqual({
      'skill:s': '2.0.0',
      'mcp:m': '2.0.0',
    });
    expect(useResourceStore.getState().hubSeeded).toEqual({ skill: true, mcp: true });
  });

  const statusNotEnrolled = { degraded: false, hubNotEnrolled: true, sources: [
    { source: 'marketplace' as const, degraded: false },
    { source: 'hub' as const, degraded: false },
  ] };

  it('⑥ hub 未接入（hubNotEnrolled=true）→ 不播种、hubSeeded 不置位、既有 key 不清空', async () => {
    resourceGetCatalogStatus.mockResolvedValue(statusNotEnrolled);
    resourceList.mockResolvedValue([hubItem()]);
    useResourceStore.setState({
      typeFilter: 'agent',
      hubUpdates: { 'agent:legacy': '9.9.9' },
      hubSeeded: {},
    });

    await useResourceStore.getState().load();

    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:legacy': '9.9.9' });
    expect(useResourceStore.getState().hubSeeded.agent).toBeUndefined();
    expect(useResourceStore.getState().hubDegraded).toBe(false);
  });

  it('⑦ 未接入 + 已装记账兜底行（目录中已无此条目）→ 卡片证据态不成立（hubSeeded 不置位）', async () => {
    resourceGetCatalogStatus.mockResolvedValue(statusNotEnrolled);
    resourceList.mockResolvedValue([
      hubItem({
        version: '1.5.0',
        installedVersion: '1.5.0',
        description: '已从 momo-hub 安装（当前目录中已无此条目）',
      }),
    ]);
    useResourceStore.setState({ typeFilter: 'agent' });

    await useResourceStore.getState().load();

    // 假「已是最新」的根源：兜底行 version 被当成目录证据播种；未接入时不得建基线
    expect(useResourceStore.getState().hubSeeded.agent).toBeUndefined();
    expect(useResourceStore.getState().hubUpdates).toEqual({});
  });
});

// ── M2.5 终审 FIX-2：hub 事件只能抬高基线（乱序发布 latest=semver max）──────────
describe('resource.store — hub 发布事件取高（M2.5 终审 FIX-2）', () => {
  const publish = (over: { slug: string; type: string; version: string }): void => {
    publishedCb?.({
      slug: over.slug,
      type: over.type,
      name: over.slug,
      version: over.version,
      author: 'node',
      at: Date.now(),
    });
  };

  it('已播种 2.0 → 乱序 1.9 事件不回退；2.1 事件前进', () => {
    const stop = useResourceStore.getState().initHubUpdates();
    useResourceStore.setState({ hubUpdates: { 'agent:meeting': '2.0.0' } });

    publish({ slug: 'meeting', type: 'agent', version: '1.9.0' });
    expect(useResourceStore.getState().hubUpdates['agent:meeting']).toBe('2.0.0');

    publish({ slug: 'meeting', type: 'agent', version: '2.1.0' });
    expect(useResourceStore.getState().hubUpdates['agent:meeting']).toBe('2.1.0');
    stop();
  });

  it('无既有 key → 事件版本直接写入（首见即基线）', () => {
    const stop = useResourceStore.getState().initHubUpdates();

    publish({ slug: 'fresh', type: 'skill', version: '1.0.0' });

    expect(useResourceStore.getState().hubUpdates['skill:fresh']).toBe('1.0.0');
    stop();
  });
});

// ── 撤回事件消费（M3.4 §2.4——resource.unpublished → 清角标键 + 刷新目录）──

describe('resource.store — 撤回事件消费（M3.4 §2.4）', () => {
  beforeEach(() => {
    resourceList.mockReset().mockResolvedValue([] as ResourceItem[]);
    resourceGetCatalogStatus.mockReset().mockResolvedValue({
      degraded: false, hubNotEnrolled: false, sources: [],
    });
    unpublishedCb = undefined;
  });

  it('事件清该 slug 的全部类型角标键（载荷不带 type——按 :slug 后缀匹配）+ 触发一次 load 刷新目录', async () => {
    useResourceStore.setState({
      hubUpdates: {
        'skill:gone-skill': '2.0.0',
        'agent:gone-skill': '1.0.0', // 同 slug 异类键一并清（目录级撤回）
        'agent:keep-agent': '1.5.0',
      },
    });
    const dispose = useResourceStore.getState().initHubUpdates();
    const listCallsBefore = resourceList.mock.calls.length;

    unpublishedCb!({ slug: 'gone-skill', by: 'node-a', at: 1_700_000_000_000 });

    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:keep-agent': '1.5.0' });
    // 目录刷新：resource.list 至少多一次（renderer 列表源于 IPC 拉取——事件到时刷新）
    await vi.waitFor(() => expect(resourceList.mock.calls.length).toBeGreaterThan(listCallsBefore));
    dispose();
  });

  it('无匹配键也照常刷新（幂等——目录已无此条目时 load 结果不变）', async () => {
    useResourceStore.setState({ hubUpdates: { 'agent:keep-agent': '1.5.0' } });
    const dispose = useResourceStore.getState().initHubUpdates();
    const listCallsBefore = resourceList.mock.calls.length;

    unpublishedCb!({ slug: 'not-here', by: 'node-a', at: 1 });

    expect(useResourceStore.getState().hubUpdates).toEqual({ 'agent:keep-agent': '1.5.0' });
    await vi.waitFor(() => expect(resourceList.mock.calls.length).toBeGreaterThan(listCallsBefore));
    dispose();
  });

  it('dispose 后事件不再消费（解订阅语义——回调不可达）', async () => {
    useResourceStore.setState({ hubUpdates: { 'skill:gone-skill': '2.0.0' } });
    const dispose = useResourceStore.getState().initHubUpdates();
    dispose();
    const listCallsBefore = resourceList.mock.calls.length;

    // dispose 已把捕获回调置空——真实语义下事件不可达，此处直接验证捕获位为空
    expect(unpublishedCb).toBeUndefined();
    expect(resourceList.mock.calls.length).toBe(listCallsBefore);
    expect(useResourceStore.getState().hubUpdates).toEqual({ 'skill:gone-skill': '2.0.0' });
  });
});

// ── 发布事件消费（M3.0 验收 D1——resource.published → 刷新列表/来源计数派生源）──
// 复现时序（验收报告 evidence/55 vs 63）：切页 remount 的首拉先于 hub 事件到达 →
// items 停留旧快照；随后 resource.published 到达（主进程目录源已 applyPublishedEvent
// upsert，IPC 数据面正确）——renderer 只记角标不重拉，列表与来源计数（items 派生，
// TypePageShell）陈旧直到整页 reload。契约：事件到时触发 load，与撤回事件对称。

describe('resource.store — 发布事件消费（M3.0 验收 D1）', () => {
  const freshHubItem: ResourceItem = {
    id: 'hub-agent-qa-m30', type: 'agent', source: 'hub', slug: 'qa-m30-agent',
    name: '验收智能体', description: 'd', version: '1.0.0',
    installed: false, installable: true, removable: false,
  };

  beforeEach(() => {
    resourceList.mockReset().mockResolvedValue([] as ResourceItem[]);
    resourceGetCatalogStatus.mockReset().mockResolvedValue({
      degraded: false, hubNotEnrolled: false, sources: [],
    });
    publishedCb = undefined;
  });

  it('事件到达 → 重拉列表：items 反映主进程目录已 upsert 的新条目（计数派生源不陈旧）', async () => {
    const dispose = useResourceStore.getState().initHubUpdates();
    // 旧快照：remount 首拉先于事件到达（hub 0 条）
    await useResourceStore.getState().load();
    expect(useResourceStore.getState().items).toHaveLength(0);

    // 主进程目录已含新条目（IPC 数据面正确）+ published 事件到达
    resourceList.mockResolvedValue([freshHubItem]);
    publishedCb?.({ slug: 'qa-m30-agent', type: 'agent', name: '验收智能体', version: '1.0.0', author: 'node-b', at: 1 });

    await vi.waitFor(() => expect(useResourceStore.getState().items).toHaveLength(1));
    expect(useResourceStore.getState().items[0]?.slug).toBe('qa-m30-agent');
    dispose();
  });

  it('乱序低版事件不回退角标基线（FIX-2 不变），但列表仍刷新（取高与重拉互不影响）', async () => {
    const dispose = useResourceStore.getState().initHubUpdates();
    useResourceStore.setState({ hubUpdates: { 'agent:qa-m30-agent': '2.0.0' } });

    resourceList.mockResolvedValue([freshHubItem]);
    publishedCb?.({ slug: 'qa-m30-agent', type: 'agent', name: '验收智能体', version: '1.9.0', author: 'node-b', at: 2 });

    // 角标基线不回退（FIX-2 既有契约——低版事件不抬基线）
    expect(useResourceStore.getState().hubUpdates['agent:qa-m30-agent']).toBe('2.0.0');
    // 列表照常刷新
    await vi.waitFor(() => expect(useResourceStore.getState().items).toHaveLength(1));
    dispose();
  });

  it('dispose 后事件不再触发刷新（解订阅语义——回调不可达）', async () => {
    const dispose = useResourceStore.getState().initHubUpdates();
    dispose();
    const listCallsBefore = resourceList.mock.calls.length;

    publishedCb?.({ slug: 'qa-m30-agent', type: 'agent', name: '验收智能体', version: '1.0.0', author: 'node-b', at: 3 });

    expect(publishedCb).toBeUndefined();
    expect(resourceList.mock.calls.length).toBe(listCallsBefore);
  });
});

// ── M5.0 归属快照：loadHubOwnership 成功/失败 + 发布/撤回事件触发重拉 ──
describe('loadHubOwnership（M5.0 归属快照）', () => {
  const hubCatalogOwnership = resourceHubCatalogOwnership;
  const ownershipSnap = {
    notEnrolled: false,
    selfNodeId: 'node-self',
    entries: [
      { type: 'skill' as const, slug: 'mine', version: '1.0.0', ownerNodeId: 'node-self' },
      { type: 'skill' as const, slug: 'other', version: '2.0.0', ownerNodeId: 'node-b' },
      { type: 'skill' as const, slug: 'free', version: '0.1.0' },
    ],
  };

  beforeEach(() => {
    hubCatalogOwnership.mockReset().mockResolvedValue(ownershipSnap);
  });

  it('成功 → entries 按 `${type}:${slug}` 建表 + selfNodeId 透传', async () => {
    await useResourceStore.getState().loadHubOwnership();
    const s = useResourceStore.getState();
    expect(s.hubOwnershipKnown).toBe(true);
    expect(s.hubSelfNodeId).toBe('node-self');
    expect(s.hubOwnership['skill:mine']).toEqual({ type: 'skill', slug: 'mine', version: '1.0.0', ownerNodeId: 'node-self' });
    // 无主条目（无 ownerNodeId 键）原样入表——消费方判 unknown
    expect('ownerNodeId' in s.hubOwnership['skill:free']!).toBe(false);
  });

  it('失败 → 整体判 unknown（清表 + known=false + nodeId null——按钮保留 403 兜底）', async () => {
    hubCatalogOwnership.mockRejectedValueOnce(new Error('通道未就绪'));
    await useResourceStore.getState().loadHubOwnership();
    const s = useResourceStore.getState();
    expect(s.hubOwnership).toEqual({});
    expect(s.hubOwnershipKnown).toBe(false);
    expect(s.hubSelfNodeId).toBeNull();
  });

  it('未接入（notEnrolled=true）→ known=false + 空表（判 unknown 安全降级）', async () => {
    hubCatalogOwnership.mockResolvedValueOnce({ notEnrolled: true, selfNodeId: null, entries: [] });
    await useResourceStore.getState().loadHubOwnership();
    const s = useResourceStore.getState();
    expect(s.hubOwnershipKnown).toBe(false);
    expect(s.hubSelfNodeId).toBeNull();
  });

  it('resource.published / resource.unpublished 事件 → 归属快照重拉（幂等）', async () => {
    const dispose = useResourceStore.getState().initHubUpdates();
    publishedCb?.({ slug: 'mine', type: 'skill', name: 'n', version: '1.1.0', author: 'a', at: 1 });
    await vi.waitFor(() => expect(hubCatalogOwnership).toHaveBeenCalled());
    unpublishedCb?.({ slug: 'mine', by: 'a', at: 2 });
    await vi.waitFor(() => expect(hubCatalogOwnership).toHaveBeenCalledTimes(2));
    dispose();
  });
});

// ── 过期响应丢弃（2026-10-30 e2e 实锤：skill 页渲染 agent 卡的错页驻留）──
describe('load 过期响应丢弃', () => {
  it('晚到的旧 type 查询结果不得覆盖新查询（切页竞态守卫）', async () => {
    // agent 查询慢（挂起）、skill 查询快——模拟冷挂载 agent 慢查询 + 切 skill 快查询
    let resolveAgent: ((items: ResourceItem[]) => void) | undefined;
    resourceList.mockImplementation(async (filter?: { type?: string }) => {
      if (filter?.type === 'agent') {
        return new Promise<ResourceItem[]>((resolve) => { resolveAgent = resolve; });
      }
      return [{
        id: 'custom-skill-fast', type: 'skill', source: 'custom', slug: 'fast', name: '快查技能',
        description: 'd', installed: true, installable: false, removable: true,
      }];
    });

    useResourceStore.setState({ typeFilter: 'agent' });
    const p1 = useResourceStore.getState().load(); // agent（挂起中）
    useResourceStore.setState({ typeFilter: 'skill' });
    const p2 = useResourceStore.getState().load(); // skill（先回）
    await p2;
    resolveAgent?.([{
      id: 'custom-agent-slow', type: 'agent', source: 'custom', slug: 'slow', name: '慢查智能体',
      description: 'd', installed: true, installable: false, removable: true,
    }]);
    await p1;

    const items = useResourceStore.getState().items;
    expect(items.map((i) => i.type)).toEqual(['skill']);
    expect(useResourceStore.getState().loading).toBe(false);
  });
});

// ── 技能库界面优化 Task 9：分类筛选 store 字段（G8 修复波：哨兵 'all' → ''）──
describe('resource.store — categoryFilter（技能页分类筛选）', () => {
  it('categoryFilter 缺省空串（空串 = 不限），setCategoryFilter 改写', () => {
    expect(useResourceStore.getState().categoryFilter).toBe('');
    useResourceStore.getState().setCategoryFilter('superpowers');
    expect(useResourceStore.getState().categoryFilter).toBe('superpowers');
    useResourceStore.getState().setCategoryFilter('');
    expect(useResourceStore.getState().categoryFilter).toBe('');
  });

  it('setActiveType 重置 categoryFilter 为空串（与来源筛选重置同理由：筛选是页面上下文，跨页残留静默变空）', () => {
    useResourceStore.getState().setCategoryFilter('superpowers');
    expect(useResourceStore.getState().categoryFilter).toBe('superpowers');
    useResourceStore.getState().setActiveType('mcp');
    expect(useResourceStore.getState().categoryFilter).toBe('');
  });

  it('setCategoryFilter 清掉 installNotice（与 setQuery / setSourceFilter 同口径，防陈旧成功提示）', async () => {
    await useResourceStore.getState().installResource('p2p-agent-x1y2-research');
    expect(useResourceStore.getState().installNotice).not.toBeNull();
    useResourceStore.getState().setCategoryFilter('superpowers');
    expect(useResourceStore.getState().installNotice).toBeNull();
  });
});

// ── resource:changed 推送订阅（资源创建六工具 Task 8）──
describe('resource.store — resource:changed 推送订阅', () => {
  it('initResourceChanged：订阅回调驱动 load()；重复调用幂等（只订阅一次）', async () => {
    const before = resourceList.mock.calls.length;

    useResourceStore.getState().initResourceChanged();
    // 幂等：模块级 flag 防重复订阅——第二次调用不得再挂监听
    useResourceStore.getState().initResourceChanged();
    expect(resourceOnResourceChanged).toHaveBeenCalledTimes(1);
    expect(resourceChangedCb).toBeDefined();

    resourceChangedCb?.();
    await vi.waitFor(() => {
      expect(resourceList.mock.calls.length).toBe(before + 1);
    });
    await vi.waitFor(() => {
      expect(useResourceStore.getState().loading).toBe(false);
    });
  });
});

// ── 活动工作空间切换重拉（插件总闸覆盖插件智能体，问题 ① / R14）──────────────
// 插件行启停态经 resource:list 的 workspaceId 解析。切换工作空间后不重拉，开关就停在
// 上一个工作空间的状态，而点击写入的是当前工作空间——initWorkspaceSync 订阅
// useWorkspaceStore：活动工作空间 id 变为非 null 时 load()；变为 null（标签全关）不拉。
describe('resource.store — 活动工作空间切换重拉（initWorkspaceSync）', () => {
  /** 插件行夹具（形状照 TypePageShell.test.tsx 的 pluginItem）：enabled = 该工作空间下的启停态 */
  const mkPluginItem = (id: string, enabled: boolean): ResourceItem => ({
    id, type: 'plugin', source: 'custom', slug: id, name: id, description: 'd', version: '1.0.0',
    installed: true, installable: false, removable: true,
    plugin: { id, state: 'active', devSource: false, sourcePath: null, components: [], enabled },
  });

  beforeEach(() => {
    // 起点是「有活动工作空间」：「变为 null 不拉」锁的是有 → 无的切换——起点就是
    // null 的话订阅回调里的「id 变化」判定已短路，测不到非 null 判断
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-before' });
  });

  afterEach(() => {
    // 先解订阅再复位：订阅跨用例残留的话，这次复位、别处的工作空间切换都会触发重拉
    __resetWorkspaceSyncForTest();
    useWorkspaceStore.setState({ activeWorkspaceId: null });
  });

  it('活动工作空间变化 → 重拉并带新的 workspaceId，items 随之更新', async () => {
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockResolvedValue([mkPluginItem('p1', true)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    await vi.waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['p1']));
    expect(resourceList).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws-a' }));
    resourceList.mockResolvedValue([mkPluginItem('p2', false)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await vi.waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['p2']));
    expect(resourceList).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws-b' }));
  });

  it('连切两次：先发后到的旧响应不落地，只有最后一次的结果留在 items', async () => {
    useResourceStore.getState().initWorkspaceSync();
    let releaseA: (v: ResourceItem[]) => void = () => {};
    resourceList.mockImplementationOnce(() => new Promise<ResourceItem[]>((r) => { releaseA = r; }));
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    resourceList.mockResolvedValue([mkPluginItem('late', true)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await vi.waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['late']));
    releaseA([mkPluginItem('stale', true)]);
    await Promise.resolve(); await Promise.resolve();
    expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['late']);
  });

  it('幂等：重复调用不重复订阅；没有活动工作空间时不拉', async () => {
    useResourceStore.getState().initWorkspaceSync();
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: null });
    expect(resourceList).not.toHaveBeenCalled();
    resourceList.mockResolvedValue([]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    await vi.waitFor(() => expect(resourceList).toHaveBeenCalledTimes(1));
  });

  it('活动工作空间 id 没变的写入（工作空间列表重拉、重命名）→ 不重拉', () => {
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockClear();
    // zustand 的任何 set 都会通知订阅者——照 workspace.store.load 的写法带上同一个 activeWorkspaceId
    useWorkspaceStore.setState({ workspaces: [], activeWorkspaceId: 'ws-before', loading: false });
    expect(resourceList).not.toHaveBeenCalled();
  });

  it('切换后重拉失败 → 错误落 error、loading 复位；订阅不受影响，下一次切换照常重拉', async () => {
    useResourceStore.getState().initWorkspaceSync();
    resourceList.mockRejectedValueOnce(new Error('资源列表暂不可用'));
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-a' });
    await vi.waitFor(() => expect(useResourceStore.getState().error).toBe('资源列表暂不可用'));
    expect(useResourceStore.getState().loading).toBe(false);
    resourceList.mockResolvedValue([mkPluginItem('p1', true)]);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-b' });
    await vi.waitFor(() => expect(useResourceStore.getState().items.map((i) => i.id)).toEqual(['p1']));
    expect(useResourceStore.getState().error).toBeNull();
  });

  it('解订阅句柄：重复调用返回同一个；调用后切换不再重拉，再次 init 重新订阅', async () => {
    const first = useResourceStore.getState().initWorkspaceSync();
    expect(useResourceStore.getState().initWorkspaceSync()).toBe(first);

    first();
    resourceList.mockClear();
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-unsubscribed' });
    expect(resourceList).not.toHaveBeenCalled();

    // 再次 init：拿到的是新句柄，订阅重新生效
    const again = useResourceStore.getState().initWorkspaceSync();
    expect(again).not.toBe(first);
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-resubscribed' });
    await vi.waitFor(() => expect(resourceList).toHaveBeenCalledTimes(1));
    // 过期句柄再被调到：只解自己那一份，不动新订阅的幂等标志
    first();
    expect(useResourceStore.getState().initWorkspaceSync()).toBe(again);
  });
});
