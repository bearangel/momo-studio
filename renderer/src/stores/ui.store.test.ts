// ui.store 侧边栏状态测试（v2.2）：
// - 默认宽度 260 × 3、三视图均未收起；localStorage 预置值恢复
// - 非法持久化值（超范围/类型错/JSON 坏）→ 宽度项回默认 260；收起项回 false
// - 旧版共享 boolean 收起态按同值迁移到三视图（v2.2 优化前数据兼容）
// - setSidebarWidth 钳制 [200, 480] 并四舍五入；写 round-trip
// - toggleSidebar 按视图独立翻转并持久化；localStorage 写失败静默
//
// 加载语义测试用「预置 localStorage + vi.resetModules + 动态 import」仿真真实启动
//（store 初始值在模块加载时从 localStorage 读一次）。
import { describe, it, expect, beforeEach, vi } from 'vitest';

const STORAGE_KEY = 'ui.sidebar.v1';

async function loadStore(): Promise<typeof import('./ui.store')> {
  vi.resetModules();
  return await import('./ui.store');
}

const seed = (widths: unknown, collapsed?: unknown): void => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({ sidebarWidths: widths, sidebarCollapsed: collapsed ?? false }),
  );
};

const ALL_FALSE = { im: false, files: false, tasks: false, workgroups: false };

describe('ui.store 侧边栏宽度与收起持久化', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  // M2.1 T2：workgroups 成为第四个带侧边栏的视图（工作组一等视图，D2 治愈）
  it('ViewKey / SIDEBAR_VIEWS 含 workgroups（第四侧边栏视图）', async () => {
    const { SIDEBAR_VIEWS } = await loadStore();
    expect(SIDEBAR_VIEWS).toContain('workgroups');
    expect(SIDEBAR_VIEWS).toEqual(['im', 'files', 'tasks', 'workgroups']);
  });

  it('无持久化时：四视图默认 260px，均未收起', async () => {
    const { useUiStore, SIDEBAR_WIDTH_DEFAULT } = await loadStore();
    expect(useUiStore.getState().sidebarWidths).toEqual({
      im: SIDEBAR_WIDTH_DEFAULT,
      files: SIDEBAR_WIDTH_DEFAULT,
      tasks: SIDEBAR_WIDTH_DEFAULT,
      workgroups: SIDEBAR_WIDTH_DEFAULT,
    });
    expect(useUiStore.getState().sidebarCollapsed).toEqual(ALL_FALSE);
  });

  it('持久化的合法宽度与新对象形态收起状态在启动时恢复（缺失项回默认）', async () => {
    seed({ im: 320, files: 200, tasks: 480 }, { im: true, files: false, tasks: true });
    const { useUiStore } = await loadStore();
    expect(useUiStore.getState().sidebarWidths).toEqual({
      im: 320,
      files: 200,
      tasks: 480,
      workgroups: 260,
    });
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: true,
      files: false,
      tasks: true,
      workgroups: false,
    });
  });

  it('旧版共享 boolean 收起态按同值迁移到四视图', async () => {
    seed({ im: 300, files: 260, tasks: 260 }, true);
    const { useUiStore } = await loadStore();
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: true,
      files: true,
      tasks: true,
      workgroups: true,
    });
  });

  it('收起对象单项非法/缺失 → 该项回 false，合法项保留', async () => {
    seed(undefined, { im: 'yes', files: true });
    const { useUiStore } = await loadStore();
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: false,
      files: true,
      tasks: false,
      workgroups: false,
    });
  });

  it('超范围/类型错的持久化项回默认 260，合法项保留', async () => {
    seed({ im: 150, files: 999, tasks: 'abc' });
    const { useUiStore, SIDEBAR_WIDTH_DEFAULT } = await loadStore();
    expect(useUiStore.getState().sidebarWidths).toEqual({
      im: SIDEBAR_WIDTH_DEFAULT,
      files: SIDEBAR_WIDTH_DEFAULT,
      tasks: SIDEBAR_WIDTH_DEFAULT,
      workgroups: SIDEBAR_WIDTH_DEFAULT,
    });
  });

  it('JSON 坏 / 字段缺失 → 全默认', async () => {
    localStorage.setItem(STORAGE_KEY, '{not-json');
    const mod1 = await loadStore();
    expect(mod1.useUiStore.getState().sidebarWidths.im).toBe(mod1.SIDEBAR_WIDTH_DEFAULT);

    localStorage.setItem(STORAGE_KEY, JSON.stringify({}));
    const mod2 = await loadStore();
    expect(mod2.useUiStore.getState().sidebarCollapsed).toEqual(ALL_FALSE);
  });

  it('setSidebarWidth 钳制到 [200, 480] 并四舍五入，且写回 localStorage', async () => {
    const { useUiStore } = await loadStore();
    useUiStore.getState().setSidebarWidth('files', 199);
    useUiStore.getState().setSidebarWidth('im', 481);
    useUiStore.getState().setSidebarWidth('tasks', 300.6);

    const s = useUiStore.getState().sidebarWidths;
    expect(s).toEqual({ im: 480, files: 200, tasks: 301, workgroups: 260 });

    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    expect(persisted.sidebarWidths).toEqual({ im: 480, files: 200, tasks: 301, workgroups: 260 });
  });

  it('toggleSidebar 按视图独立翻转并持久化', async () => {
    const { useUiStore } = await loadStore();
    useUiStore.getState().toggleSidebar('im');
    // 仅 im 翻转，其余视图不受影响
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: true,
      files: false,
      tasks: false,
      workgroups: false,
    });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}').sidebarCollapsed).toEqual({
      im: true,
      files: false,
      tasks: false,
      workgroups: false,
    });

    // files 独立翻转，im 收起态保持
    useUiStore.getState().toggleSidebar('files');
    expect(useUiStore.getState().sidebarCollapsed).toEqual({
      im: true,
      files: true,
      tasks: false,
      workgroups: false,
    });
  });

  it('localStorage 写失败静默，内存状态照常更新', async () => {
    const { useUiStore } = await loadStore();
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    expect(() => useUiStore.getState().setSidebarWidth('im', 300)).not.toThrow();
    expect(useUiStore.getState().sidebarWidths.im).toBe(300);
    expect(() => useUiStore.getState().toggleSidebar('im')).not.toThrow();
    expect(useUiStore.getState().sidebarCollapsed.im).toBe(true);
    spy.mockRestore();
  });
});

// ═══ 统一会话发起器高度持久化与开关态（spec 2026-12-14 §3.2 / §4.5，Review Focus #2） ═══
describe('ui.store 发起器高度持久化与面板开关态', () => {
  const LAUNCHER_KEY = 'ui.sessionLauncher.v1';

  beforeEach(() => {
    localStorage.clear();
  });

  it('默认高度 520，常量边界与设计一致；无持久化/损坏 JSON/小于 360 回落默认 520', async () => {
    const mod = await loadStore();
    expect(mod.LAUNCHER_HEIGHT_MIN).toBe(360);
    expect(mod.LAUNCHER_HEIGHT_DEFAULT).toBe(520);
    expect(mod.LAUNCHER_HEIGHT_VIEWPORT_MARGIN).toBe(140);
    expect(mod.useUiStore.getState().launcherHeight).toBe(520);

    localStorage.setItem(LAUNCHER_KEY, '{broken');
    const modBroken = await loadStore();
    expect(modBroken.useUiStore.getState().launcherHeight).toBe(520);

    localStorage.setItem(LAUNCHER_KEY, JSON.stringify({ height: 200 }));
    const modTooSmall = await loadStore();
    expect(modTooSmall.useUiStore.getState().launcherHeight).toBe(520);
  });

  it('setLauncherHeight(780) 持久化到 ui.sessionLauncher.v1；小视口钳制不覆写存储值；极小视口不低于 360', async () => {
    const { useUiStore, clampLauncherHeightForViewport } = await loadStore();
    useUiStore.getState().setLauncherHeight(780);

    expect(useUiStore.getState().launcherHeight).toBe(780);
    expect(JSON.parse(localStorage.getItem(LAUNCHER_KEY) ?? '{}')).toEqual({ height: 780 });

    // Review Focus #2：渲染阶段按小视口实时钳制（720 - 140 = 580），绝不覆写存储值 780
    expect(clampLauncherHeightForViewport(780, 720)).toBe(580);
    expect(useUiStore.getState().launcherHeight).toBe(780);
    expect(JSON.parse(localStorage.getItem(LAUNCHER_KEY) ?? '{}')).toEqual({ height: 780 });

    // 极小窗口 420 时下限保底 360
    expect(clampLauncherHeightForViewport(780, 420)).toBe(360);

    // 重新加载 store 后仍恢复用户保存的 780
    const reloaded = await loadStore();
    expect(reloaded.useUiStore.getState().launcherHeight).toBe(780);
  });

  it('resetLauncherHeight() 恢复 520 并写回持久化', async () => {
    const { useUiStore } = await loadStore();
    useUiStore.getState().setLauncherHeight(780);
    useUiStore.getState().resetLauncherHeight();

    expect(useUiStore.getState().launcherHeight).toBe(520);
    expect(JSON.parse(localStorage.getItem(LAUNCHER_KEY) ?? '{}')).toEqual({ height: 520 });
  });

  it('openSessionLauncher / closeSessionLauncher 维护面板开关、目标分组与锚点矩形', async () => {
    const { useUiStore } = await loadStore();
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: false,
      targetGroupId: null,
      targetGroupName: null,
      anchorRect: null,
    });

    const rect = { left: 10, top: 20, bottom: 50, right: 200 };
    useUiStore.getState().openSessionLauncher({
      targetGroupId: 'grp-1',
      targetGroupName: '研发组',
      anchorRect: rect,
    });
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: true,
      targetGroupId: 'grp-1',
      targetGroupName: '研发组',
      anchorRect: rect,
    });

    useUiStore.getState().closeSessionLauncher();
    expect(useUiStore.getState().sessionLauncher).toEqual({
      open: false,
      targetGroupId: null,
      targetGroupName: null,
      anchorRect: null,
    });
  });
});

// ═══ 任务详情抽屉宽度持久化（spec 2026-12-15 任务看板 UI §5.1：480–1200、默认 640） ═══
describe('ui.store 任务详情抽屉宽度持久化', () => {
  const DETAIL_KEY = 'ui.taskDetail.v1';

  beforeEach(() => {
    localStorage.clear();
  });

  it('默认宽度 640，常量边界与设计一致；无持久化/损坏 JSON/超界值/非数值回落默认 640', async () => {
    const mod = await loadStore();
    expect(mod.TASK_DETAIL_WIDTH_MIN).toBe(480);
    expect(mod.TASK_DETAIL_WIDTH_DEFAULT).toBe(640);
    expect(mod.TASK_DETAIL_WIDTH_MAX).toBe(1200);
    expect(mod.TASK_DETAIL_DUAL_THRESHOLD).toBe(900);
    expect(mod.TASK_DETAIL_VIEWPORT_RATIO).toBe(0.8);
    expect(mod.useUiStore.getState().taskDetailWidth).toBe(640);

    localStorage.setItem(DETAIL_KEY, '{broken');
    const modBroken = await loadStore();
    expect(modBroken.useUiStore.getState().taskDetailWidth).toBe(640);

    // 低于下限 480 的持久化值不信任、不钳制补救，回落默认 640
    localStorage.setItem(DETAIL_KEY, JSON.stringify({ width: 200 }));
    const modTooSmall = await loadStore();
    expect(modTooSmall.useUiStore.getState().taskDetailWidth).toBe(640);

    // 高于上限 1200 的持久化值同款纪律
    localStorage.setItem(DETAIL_KEY, JSON.stringify({ width: 20000 }));
    const modTooLarge = await loadStore();
    expect(modTooLarge.useUiStore.getState().taskDetailWidth).toBe(640);

    // 读取侧的类型守卫（typeof number + isFinite）：三种非数值一律回默认 640，不信任、不转换补救
    // width 为 null（旧数据 / 手改 localStorage）
    localStorage.setItem(DETAIL_KEY, JSON.stringify({ width: null }));
    const modNull = await loadStore();
    expect(modNull.useUiStore.getState().taskDetailWidth).toBe(640);

    // width 是数字字符串（"780" 不是 780——不隐式转换）
    localStorage.setItem(DETAIL_KEY, JSON.stringify({ width: '780' }));
    const modString = await loadStore();
    expect(modString.useUiStore.getState().taskDetailWidth).toBe(640);

    // 整个 JSON 不是对象（数组能过 typeof 守卫，靠取不到 width 落到默认）
    localStorage.setItem(DETAIL_KEY, '[1,2]');
    const modNonObject = await loadStore();
    expect(modNonObject.useUiStore.getState().taskDetailWidth).toBe(640);
  });

  it('setTaskDetailWidth(780) 钳制取整并持久化到 ui.taskDetail.v1', async () => {
    const { useUiStore } = await loadStore();
    useUiStore.getState().setTaskDetailWidth(780.6);

    // 四舍五入（R-P7：与 spec §5.1 及 Interfaces 注释 Math.round 一致）
    expect(useUiStore.getState().taskDetailWidth).toBe(781);
    expect(JSON.parse(localStorage.getItem(DETAIL_KEY) ?? '{}')).toEqual({ width: 781 });

    // 重新加载 store 后仍恢复用户保存的 781
    const reloaded = await loadStore();
    expect(reloaded.useUiStore.getState().taskDetailWidth).toBe(781);

    // 超上限钳 1200、低于下限钳 480
    reloaded.useUiStore.getState().setTaskDetailWidth(2000);
    expect(reloaded.useUiStore.getState().taskDetailWidth).toBe(1200);
    reloaded.useUiStore.getState().setTaskDetailWidth(100);
    expect(reloaded.useUiStore.getState().taskDetailWidth).toBe(480);

    // 非有限输入回落默认 640（R-P8：照 setLauncherHeight 防御形态）
    reloaded.useUiStore.getState().setTaskDetailWidth(Number.NaN);
    expect(reloaded.useUiStore.getState().taskDetailWidth).toBe(640);
  });

  it('resetTaskDetailWidth() 恢复 640 并写回持久化', async () => {
    const { useUiStore } = await loadStore();
    useUiStore.getState().setTaskDetailWidth(900);
    expect(useUiStore.getState().taskDetailWidth).toBe(900);

    useUiStore.getState().resetTaskDetailWidth();
    expect(useUiStore.getState().taskDetailWidth).toBe(640);
    expect(JSON.parse(localStorage.getItem(DETAIL_KEY) ?? '{}')).toEqual({ width: 640 });
  });
});
