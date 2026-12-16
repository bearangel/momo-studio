// renderer/src/components/task-board/TaskDetailDrawer.test.tsx
//
// 任务详情抽屉测试(看板重构 Task 12):
//   - 渲染:内部复用 TaskDetailPanel(props 不变)——taskId 内容出现
//   - 关闭三通道:ESC 键 / 点遮罩 / 面板内 X 按钮 → onClose 回调
//   - 拖宽接线(任务看板 UI 2026-12-15 Task 4,spec §5.1–§5.3):默认宽度 / 拖拽预览与一次提交 /
//     钳制 / 双击重置 / 视口钳制不覆写存储值 / 手柄契约——见文末「宽度」describe
// mock 边界对齐 TaskDetailPanel.test:session/ui store mock 为可调用 hook +
// getState 双形态(ui store 的常量经 importOriginal 保真);IPC 走 window.api mock;task.store 用真实实现。
// ui store 的 taskDetailWidth / 两个 setter 由 mock 提供(控制者裁定 R-P5):setter 带调用计数、
// 真的写回 taskDetailWidth。mock 的 hook 不订阅,但组件每次重渲染都会重读到新值——拖拽松手那一次
// 重渲染由预览态置空触发,所以「松手后显示」与真实 store 同序(预览收尾 + 新存储值同批生效);
// 只靠 store 变化驱动的重渲染在 mock 下不会发生,本文件没有依赖它的用例。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, type RenderResult } from '@testing-library/react';

const { sessionState, uiState } = vi.hoisted(() => ({
  sessionState: {
    sessions: [],
    selectSession: vi.fn(),
  },
  uiState: {
    setActiveView: vi.fn(),
    // Task 4:抽屉宽度 = ui.store 的 taskDetailWidth,缺省 640;两个 setter 的实现在 beforeEach 里装
    taskDetailWidth: 640,
    setTaskDetailWidth: vi.fn<(width: number) => void>(),
    resetTaskDetailWidth: vi.fn<() => void>(),
  },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: Object.assign(
    (sel: (s: typeof sessionState) => unknown) => sel(sessionState),
    { getState: () => sessionState },
  ),
}));
// ui.store 只替换 useUiStore（可调用 hook + getState 双形态）；常量经 importOriginal 保真
// （momo-test-rules #5 mock 收窄）——抽屉内 TaskDetailPanel 的 width 缺省值取
// TASK_DETAIL_WIDTH_DEFAULT，整模块替换时 vitest 访问未定义导出会直接抛错（spec 2026-12-15 §5.3）
vi.mock('../../stores/ui.store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/ui.store')>()),
  useUiStore: Object.assign(
    (sel: (s: typeof uiState) => unknown) => sel(uiState),
    { getState: () => uiState },
  ),
}));

import { TaskDetailDrawer } from './TaskDetailDrawer';
import { Dialog } from '../ui/Dialog';
// mock 之后的 ui.store:useUiStore.getState() 读 mock 的 uiState
import { useUiStore } from '../../stores/ui.store';
import type { TaskRow } from '../../ipc/types';

const mockApi = {
  task: {
    get: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    transition: vi.fn(),
    resume: vi.fn(),
    update: vi.fn(),
    // Task 24：TaskDetailPanel 挂载即拉 runs / 订阅 runChanged
    listRuns: vi.fn().mockResolvedValue([]),
    onTaskRunChanged: vi.fn().mockReturnValue(() => {}),
  },
  // Task 24：未决请求聚合 + human:changed 订阅
  human: {
    list: vi.fn().mockResolvedValue([]),
    onChanged: vi.fn().mockReturnValue(() => {}),
  },
  agent: { listMembers: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  team: { list: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  session: { list: vi.fn().mockRejectedValue(new Error('no ipc in test')) },
  journal: {
    list: vi.fn().mockResolvedValue([]),
    revert: vi.fn(),
    rollbackFileBefore: vi.fn(),
    preview: vi.fn(),
  },
};

function makeTask(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 'task-1',
    workspaceId: 'ws-1',
    title: '抽屉示例任务',
    description: '',
    status: 'pending',
    priority: 5,
    sourceSessionId: null,
    sourceMessageId: null,
    creatorUserId: 'user-1',
    executionSessionId: null,
    assigneeAgentId: null,
    targetTeamId: null,
    targetSessionId: null,
    recurrenceParentId: null,
    scheduledAt: null,
    recurrenceRule: null,
    deadlineAt: null,
    queuePosition: null,
    runtimeInstanceId: null,
    estimatedTokens: null,
    actualTokens: null,
    toolCallsUsed: 0,
    errorMessage: null,
    sourceNodeId: null,
    createdAt: 1000,
    updatedAt: 1000,
    startedAt: null,
    completedAt: null,
    currentRunId: null,
    submittedAt: null,
    acceptedAt: null,
    delegationRole: null,
    autoAccept: false,
    groupId: null,
    pinnedAt: null,
    archivedAt: null,
    routing: { mode: 'local' }, delegationId: null, origin: 'user', parentTaskId: null,
    recurrenceChainRoot: null,
    ...overrides,
  };
}

/** jsdom 默认视口宽 1024 → 视口上限 floor(1024 × 0.8) = 819:640 起拖 +100 = 740 不触视口钳制 */
const DEFAULT_INNER_WIDTH = window.innerWidth;

/** 抽屉容器(role=dialog + aria-label=任务详情) */
const getDrawer = (): HTMLElement => screen.getByRole('dialog', { name: '任务详情' });
/** 拖宽手柄命中区 */
const getResizer = (): HTMLElement => screen.getByTestId('task-detail-resizer');
/** 双栏(width ≥ 900)才渲染的左功能区列——单列形态下缺席 */
const getDualCol = (): HTMLElement | null => screen.queryByTestId('task-detail-col-functional');

/**
 * 渲染抽屉并等面板首帧出来:宽度用例靠面板的单列 / 双栏形态观测「透传给面板的宽度」,
 * 而「加载中」态下双栏 testid 缺席——不等首帧,单列断言是假绿(TaskDetailPanel.test 同款提醒)。
 */
async function renderDrawer(): Promise<RenderResult> {
  const view = render(<TaskDetailDrawer taskId="task-1" onClose={() => {}} />);
  await screen.findByText('#task-1');
  return view;
}

describe('TaskDetailDrawer 详情抽屉', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
    mockApi.task.get.mockReset().mockResolvedValue(makeTask());
    // 抽屉宽度夹具:存储值 640;setter 真的写回(momo-test-rules:mock 仿真真实语义——
    // 「存储值仍 1100」只在组件误调 setter 时才会红,不是永远成立的空断言)
    uiState.taskDetailWidth = 640;
    uiState.setTaskDetailWidth.mockReset().mockImplementation((width) => {
      uiState.taskDetailWidth = width;
    });
    uiState.resetTaskDetailWidth.mockReset().mockImplementation(() => {
      uiState.taskDetailWidth = 640;
    });
  });

  // 用例里直接改 window.innerWidth 控制视口(jsdom 可写),测后还原
  afterEach(() => {
    window.innerWidth = DEFAULT_INNER_WIDTH;
  });

  it('渲染 taskId 对应内容(内部复用 TaskDetailPanel)', async () => {
    render(<TaskDetailDrawer taskId="task-1" onClose={() => {}} />);
    // TaskDetailPanel 异步拉取 task.get 后渲染标题（头部两行：#id 行 + 标题行，spec 2026-12-15 §5.4）
    expect(await screen.findByText('#task-1')).toBeInTheDocument();
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    expect(mockApi.task.get).toHaveBeenCalledWith('task-1');
  });

  it('ESC 键 → onClose 回调', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('点击遮罩 → onClose 回调', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    // 遮罩:role=dialog 之前的 fixed 全屏层(aria-hidden)
    fireEvent.click(screen.getByTestId('drawer-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('面板内 X 按钮 → onClose 回调(TaskDetailPanel 既有通道透传)', async () => {
    const onClose = vi.fn();
    render(<TaskDetailDrawer taskId="task-1" onClose={onClose} />);
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ESC 让位:抽屉内有 Dialog 打开(EditTaskDialog 场景)→ ESC 只关弹窗,抽屉 onClose 不触发', async () => {
    const drawerOnClose = vi.fn();
    const dialogOnClose = vi.fn();
    // 渲染顺序复刻生产:抽屉先挂(先注册 capture 监听),弹窗后开(注册晚)——
    // 抽屉让位逻辑必须在这种情况下放行,否则 ESC 连抽屉一起关
    render(
      <>
        <TaskDetailDrawer taskId="task-1" onClose={drawerOnClose} />
        <Dialog open onClose={dialogOnClose} title="编辑任务">
          表单内容
        </Dialog>
      </>,
    );
    await screen.findByText('#task-1');
    expect(screen.getByText('抽屉示例任务')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dialogOnClose).toHaveBeenCalledTimes(1);
    expect(drawerOnClose).not.toHaveBeenCalled();
  });

  // ═══ 拖宽接线(spec 2026-12-15 任务看板 UI §5.1–§5.3;执行期修订 R-P9 / R-P10)═══
  // 手法照 Sidebar.test:手柄上 pointerDown → window 上 pointerMove / pointerUp。
  // 方向与 Sidebar 镜像:抽屉贴右、手柄在左缘,向左拖 = 变宽(width = 起点显示宽度 + 起点 x − 当前 x)。
  // jsdom 量不了布局:单列 / 双栏靠面板的 testid 观测(≥ 900 才渲染 task-detail-col-functional),
  // 手柄视觉靠类名契约。
  describe('宽度：默认 / 拖拽 / 视口钳制', () => {
    it('默认宽度 640：aside style.width=640px，向 Panel 透传 width', async () => {
      await renderDrawer();
      expect(getDrawer().style.width).toBe('640px');
      // 透传给面板的是这个宽度:< 900 → 单列形态(已等首帧,不是「加载中」的假绿)。
      // 「透传」的有牙锁在下方跨 900 的用例:面板只在收到 ≥ 900 时才渲染双栏
      expect(getDualCol()).toBeNull();
    });

    it('拖拽：down→move 实时预览宽度，up 一次提交（不写 store 于预览中）', async () => {
      await renderDrawer();
      // 手柄在抽屉左缘:1024 − 640 = 384;向左拖 100 = 变宽 100
      fireEvent.pointerDown(getResizer(), { clientX: 384, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 284, pointerId: 1 });
      // 预览阶段:宽度已变,store 没被写(Review Focus #1)
      expect(getDrawer().style.width).toBe('740px');
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
      expect(useUiStore.getState().taskDetailWidth).toBe(640);

      // 松手:一次提交,值 = 钳制后的提交值
      fireEvent.pointerUp(window, { clientX: 284, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(1);
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledWith(740);
      expect(useUiStore.getState().taskDetailWidth).toBe(740);
      // 松手后显示提交值,预览态收尾(容器不再 select-none)
      expect(getDrawer().style.width).toBe('740px');
      expect(getDrawer()).not.toHaveClass('select-none');

      // 松手之后才到的 move / up 不再起作用(window 监听已摘)
      fireEvent.pointerMove(window, { clientX: 84, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 84, pointerId: 1 });
      expect(getDrawer().style.width).toBe('740px');
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(1);
    });

    it('拖拽钳制：低于 480 提交 480，高于 1200 提交 1200', async () => {
      await renderDrawer();
      // 向右拖(变窄)到远低于下限:起点左缘 384
      fireEvent.pointerDown(getResizer(), { clientX: 384, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 2384, pointerId: 1 });
      expect(getDrawer().style.width).toBe('480px');
      fireEvent.pointerUp(window, { clientX: 2384, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).toHaveBeenLastCalledWith(480);
      expect(getDrawer().style.width).toBe('480px');

      // 向左拖(变宽)到远高于上限:起点已是 480,左缘 1024 − 480 = 544。
      // 预览同受视口钳制(R-P10):视口 1024 的上限是 819,拖到 1200 只显示 819;提交值仍是 [480,1200] 钳制的 1200
      fireEvent.pointerDown(getResizer(), { clientX: 544, pointerId: 2 });
      fireEvent.pointerMove(window, { clientX: -1456, pointerId: 2 });
      expect(getDrawer().style.width).toBe('819px');
      fireEvent.pointerUp(window, { clientX: -1456, pointerId: 2 });
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(2);
      expect(uiState.setTaskDetailWidth).toHaveBeenLastCalledWith(1200);
      // 松手后存储 1200、显示仍是视口钳制的 819(不回落)
      expect(useUiStore.getState().taskDetailWidth).toBe(1200);
      expect(getDrawer().style.width).toBe('819px');
    });

    it('双击重置 640', async () => {
      uiState.taskDetailWidth = 900;
      await renderDrawer();
      fireEvent.doubleClick(getResizer());
      expect(uiState.resetTaskDetailWidth).toHaveBeenCalledTimes(1);
      expect(useUiStore.getState().taskDetailWidth).toBe(640);
    });

    it('视口钳制不覆写存储值', async () => {
      uiState.taskDetailWidth = 1100;
      window.innerWidth = 1000; // 80% = 800
      // resize 监听按任务书挂成 passive
      const addSpy = vi.spyOn(window, 'addEventListener');
      await renderDrawer();
      expect(addSpy).toHaveBeenCalledWith('resize', expect.any(Function), { passive: true });
      addSpy.mockRestore();
      // 渲染期即钳到 800(不等 resize);透传给面板的是钳制后的 800 → 单列(透传 1100 会是双栏)
      expect(getDrawer().style.width).toBe('800px');
      expect(getDualCol()).toBeNull();
      expect(useUiStore.getState().taskDetailWidth).toBe(1100);
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();

      // 回大屏:resize 后恢复 1100,面板切双栏;存储值没被动过(Review Focus #5)
      window.innerWidth = 1600;
      fireEvent.resize(window);
      expect(getDrawer().style.width).toBe('1100px');
      expect(getDualCol()).not.toBeNull();
      expect(useUiStore.getState().taskDetailWidth).toBe(1100);
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();

      // 再缩回去同样实时钳制,存储值照旧
      window.innerWidth = 1000;
      fireEvent.resize(window);
      expect(getDrawer().style.width).toBe('800px');
      expect(getDualCol()).toBeNull();
      expect(useUiStore.getState().taskDetailWidth).toBe(1100);
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
    });

    it('视口钳制边界：上限向下取整、下限保底 480', async () => {
      uiState.taskDetailWidth = 1100;
      // 80% = 800.8:上限向下取整到整像素(四舍五入 / 进一都会是 801)
      window.innerWidth = 1001;
      await renderDrawer();
      expect(getDrawer().style.width).toBe('800px');

      // 80% = 400 < 480:下限保底
      window.innerWidth = 500;
      fireEvent.resize(window);
      expect(getDrawer().style.width).toBe('480px');
      expect(useUiStore.getState().taskDetailWidth).toBe(1100);
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
    });

    it('轻点手柄（未拖动）不覆写存储值', async () => {
      uiState.taskDetailWidth = 1100;
      window.innerWidth = 1000; // 显示被钳到 800
      await renderDrawer();
      expect(getDrawer().style.width).toBe('800px');

      // 仅 pointerDown → pointerUp(未移动)
      fireEvent.pointerDown(getResizer(), { clientX: 200, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 200, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();

      // pointerDown → 同坐标 pointerMove → pointerUp(位移为 0)
      fireEvent.pointerDown(getResizer(), { clientX: 200, pointerId: 2 });
      fireEvent.pointerMove(window, { clientX: 200, pointerId: 2 });
      fireEvent.pointerUp(window, { clientX: 200, pointerId: 2 });
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();

      // 拖出去又拖回原位:屏幕上没有净变化,不落库
      fireEvent.pointerDown(getResizer(), { clientX: 200, pointerId: 3 });
      fireEvent.pointerMove(window, { clientX: 250, pointerId: 3 });
      expect(getDrawer().style.width).toBe('750px');
      fireEvent.pointerMove(window, { clientX: 200, pointerId: 3 });
      fireEvent.pointerUp(window, { clientX: 200, pointerId: 3 });
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();

      // 向左拖想更宽,但已被视口上限挡住、屏幕没变:同样不落库
      fireEvent.pointerDown(getResizer(), { clientX: 200, pointerId: 4 });
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 4 });
      expect(getDrawer().style.width).toBe('800px');
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 4 });
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
      expect(useUiStore.getState().taskDetailWidth).toBe(1100);
      expect(getDrawer().style.width).toBe('800px');

      // 有看得见的变化才落库:提交的是所见宽度(起点显示 800 − 50),不是「存储 1100 − 50」
      fireEvent.pointerDown(getResizer(), { clientX: 200, pointerId: 5 });
      fireEvent.pointerMove(window, { clientX: 250, pointerId: 5 });
      fireEvent.pointerUp(window, { clientX: 250, pointerId: 5 });
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(1);
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledWith(750);
    });

    it('拖拽预览同受视口钳制', async () => {
      window.innerWidth = 1000; // 上限 800
      await renderDrawer();
      // 起点 640,左缘 1000 − 640 = 360;拖到远超上限
      fireEvent.pointerDown(getResizer(), { clientX: 360, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: -2000, pointerId: 1 });
      // 预览止于 800:900 被视口挡住,不会出现「拖时双栏」
      expect(getDrawer().style.width).toBe('800px');
      expect(getDualCol()).toBeNull();

      // 松手后宽度不变(预览与松手后同口径,不回落),布局也不跳
      fireEvent.pointerUp(window, { clientX: -2000, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(1);
      expect(getDrawer().style.width).toBe('800px');
      expect(getDualCol()).toBeNull();
    });

    it('拖拽预览跨 900 即切双栏、跨回即切回（预览宽度透传面板）', async () => {
      window.innerWidth = 1600; // 上限 1280,900 可达(< 1125 的窗口到不了双栏)
      await renderDrawer();
      // 起点 640,左缘 1600 − 640 = 960;阈值两侧写字面量 899 / 900:锁的就是这两个点
      fireEvent.pointerDown(getResizer(), { clientX: 960, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 701, pointerId: 1 });
      expect(getDrawer().style.width).toBe('899px');
      expect(getDualCol()).toBeNull();

      fireEvent.pointerMove(window, { clientX: 700, pointerId: 1 });
      expect(getDrawer().style.width).toBe('900px');
      expect(getDualCol()).not.toBeNull();

      fireEvent.pointerMove(window, { clientX: 701, pointerId: 1 });
      expect(getDrawer().style.width).toBe('899px');
      expect(getDualCol()).toBeNull();
      // 全程只是预览:store 没被写
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
    });

    it('pointercancel 与 pointerup 同路径：按最新位置提交', async () => {
      await renderDrawer();
      fireEvent.pointerDown(getResizer(), { clientX: 384, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 304, pointerId: 1 });
      fireEvent.pointerCancel(window, { clientX: 304, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledTimes(1);
      expect(uiState.setTaskDetailWidth).toHaveBeenCalledWith(720);
      expect(getDrawer().style.width).toBe('720px');
      expect(getDrawer()).not.toHaveClass('select-none');
    });

    it('拖拽中卸载：移除 window 监听、不提交', async () => {
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      const { unmount } = await renderDrawer();
      fireEvent.pointerDown(getResizer(), { clientX: 384, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 284, pointerId: 1 });
      expect(getDrawer().style.width).toBe('740px');

      unmount();
      // 拖拽三监听与 resize 监听都已摘除
      const removedTypes = removeSpy.mock.calls.map(([type]) => type);
      expect(removedTypes).toEqual(
        expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'resize']),
      );
      // 卸载之后才到的 up:不提交,存储值不动
      fireEvent.pointerUp(window, { clientX: 284, pointerId: 1 });
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
      removeSpy.mockRestore();
    });

    it('手柄可访问性契约：role=separator + aria-orientation=vertical + aria-label', async () => {
      await renderDrawer();
      const resizer = getResizer();
      expect(resizer).toHaveAttribute('role', 'separator');
      expect(resizer).toHaveAttribute('aria-orientation', 'vertical');
      expect(resizer).toHaveAttribute('aria-label', '调整任务详情宽度（双击重置默认宽度）');
      expect(
        screen.getByRole('separator', { name: '调整任务详情宽度（双击重置默认宽度）' }),
      ).toBe(resizer);
      // 手柄在抽屉容器内(左缘),不是浮在遮罩上的独立层
      expect(getDrawer()).toContainElement(resizer);
    });

    it('手柄布局契约：左缘全高 12px 命中区 + 内部 pill（拖拽中强调色 + 60px、容器 select-none）', async () => {
      await renderDrawer();
      const resizer = getResizer();
      // 命中区:抽屉左缘全高、12px 宽、盖在面板内容之上(z-10,预览 .drag-zone 同值)、水平调宽光标
      expect(resizer).toHaveClass(
        'absolute', 'inset-y-0', 'left-0', 'w-3', 'z-10',
        'flex', 'items-center', 'justify-center',
        'cursor-ew-resize', 'touch-none',
      );
      // pill:命中区的唯一子节点,4px × 40px 圆条;hover 经 group-hover 变强调色 + 60px
      const pill = resizer.firstElementChild as HTMLElement;
      expect(resizer.children).toHaveLength(1);
      expect(pill).toHaveClass('w-1', 'h-10', 'rounded-full', 'bg-strong');
      expect(pill).toHaveClass('group-hover:h-[60px]', 'group-hover:bg-accent-500');
      expect(getDrawer()).not.toHaveClass('select-none');

      // 拖拽中:pill 强调色 + 60px 高;容器 select-none
      fireEvent.pointerDown(resizer, { clientX: 384, pointerId: 1 });
      fireEvent.pointerMove(window, { clientX: 384, pointerId: 1 });
      expect(pill).toHaveClass('h-[60px]', 'bg-accent-500');
      expect(pill).not.toHaveClass('h-10');
      expect(pill).not.toHaveClass('bg-strong');
      expect(getDrawer()).toHaveClass('select-none');

      // 松手回到默认态(此次没有可见位移,不落库)
      fireEvent.pointerUp(window, { clientX: 384, pointerId: 1 });
      expect(pill).toHaveClass('h-10', 'bg-strong');
      expect(pill).not.toHaveClass('h-[60px]');
      expect(pill).not.toHaveClass('bg-accent-500');
      expect(getDrawer()).not.toHaveClass('select-none');
      expect(uiState.setTaskDetailWidth).not.toHaveBeenCalled();
    });
  });
});
