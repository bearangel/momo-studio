// renderer/src/components/editor/CodeEditor.test.tsx
// CodeEditor 标签页栏溢出滚动（设计 2026-12-25 §5.2 / §5.14）：
// 箭头仅溢出时出现 / 到端禁用 / 点击滚可视宽 80% / 滚轮转横向 / 活动 tab 自动进视野 / tab shrink-0。
// 标签页右键菜单（设计 2026-12-25 §5.3）：右击不改激活 tab / 关闭 / 关闭所有 + 未保存确认。
// 预览分发 / 工具栏 / 保存守卫（设计 2026-12-25 §5.4 / §5.8–§5.11）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup } from '@testing-library/react';
import { CodeEditor } from './CodeEditor';
import { useEditorStore } from '../../stores/editor.store';
import { useThemeStore } from '../../stores/theme.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type { Workspace } from '../../ipc/types';

// CodeEditor 以默认导入取 Editor（import Editor, { type Monaco }），mock 需同时提供 default；
// 桩捕捉 language 供 svg 源码高亮（xml）断言
vi.mock('@monaco-editor/react', () => ({
  default: (p: { language?: string }) => <div data-testid="monaco-stub" data-lang={p.language} />,
  Editor: (p: { language?: string }) => <div data-testid="monaco-stub" data-lang={p.language} />,
}));

const originalScrollIntoView = Element.prototype.scrollIntoView;

// 真实分片夹具：经 store 动作建 tab，byWorkspace['ws-1'] 与顶层镜像同步（closeTab / closeAllTabs 操作分片）
function resetEditorState(): void {
  useEditorStore.setState({
    tabs: [],
    activeTab: null,
    pendingFileNotice: null,
    byWorkspace: {},
    currentWorkspaceId: null,
  });
  useEditorStore.getState().setWorkspace('ws-1');
  const store = useEditorStore.getState();
  store.openFile('a.ts', 'const a = 1;');
  store.openFile('b.ts', 'const b = 2;');
  store.setActive('a.ts');
}

// 三个 tab：a.ts（激活）/ b.md（dirty，markdown 预览视图）/ c.txt
function openThreeTabs(): void {
  const store = useEditorStore.getState();
  store.closeAllTabs();
  store.openFile('a.ts', 'const a = 1;');
  store.openFile('b.md', '# b', undefined, { previewKind: 'markdown', view: 'preview' });
  store.updateContent('b.md', '# b edited');
  store.openFile('c.txt', 'c');
  store.setActive('a.ts');
}

function rightClickTab(name: string): HTMLElement {
  const tab = screen.getAllByRole('tab').find((el) => el.textContent?.includes(name));
  expect(tab).toBeDefined();
  fireEvent.contextMenu(tab!);
  return tab!;
}

describe('CodeEditor 标签页栏溢出滚动（设计 2026-12-25 §5.2 / §5.14）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      file: { write: vi.fn() },
    };
    useThemeStore.setState({ mode: 'light', resolved: 'light' });
    resetEditorState();
  });

  afterEach(() => {
    if (originalScrollIntoView === undefined) {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    } else {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
    vi.restoreAllMocks();
  });

  it('初始（jsdom 尺寸为 0、不溢出）→ 两个箭头都不渲染；tab 全部在滚动容器内', () => {
    render(<CodeEditor />);
    expect(screen.queryByTestId('tab-scroll-left')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-scroll-right')).not.toBeInTheDocument();
    const scroller = screen.getByTestId('editor-tab-scroll');
    expect(scroller).toHaveAttribute('role', 'tablist');
    expect(scroller).toHaveClass('editor-tab-scroll', 'min-w-0', 'flex-1', 'overflow-x-auto');
    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    for (const tabEl of tabs) {
      expect(scroller).toContainElement(tabEl);
    }
  });

  it('溢出时左右箭头都出现：左端左箭头禁用；点击右箭头滚可视宽 80%（平滑）；到端切换禁用', () => {
    render(<CodeEditor />);
    const scroller = screen.getByTestId('editor-tab-scroll');
    Object.defineProperty(scroller, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: 300, configurable: true });
    fireEvent.scroll(scroller);

    const right = screen.getByTestId('tab-scroll-right');
    const left = screen.getByTestId('tab-scroll-left');
    expect(right).toBeInTheDocument();
    expect(left).toBeInTheDocument();
    expect(left).toBeDisabled();
    expect(right).not.toBeDisabled();
    expect(left).toHaveAttribute('aria-label', '向左滚动标签页');
    expect(right).toHaveAttribute('aria-label', '向右滚动标签页');

    const scrollBy = vi.fn();
    Object.defineProperty(scroller, 'scrollBy', { value: scrollBy, configurable: true });
    fireEvent.click(right);
    expect(scrollBy).toHaveBeenCalledWith({ left: 240, behavior: 'smooth' });

    // 滚到中间 → 左箭头可用；点左箭头向左滚可视宽 80%
    scroller.scrollLeft = 200;
    fireEvent.scroll(scroller);
    expect(screen.getByTestId('tab-scroll-left')).not.toBeDisabled();
    scrollBy.mockClear();
    fireEvent.click(screen.getByTestId('tab-scroll-left'));
    expect(scrollBy).toHaveBeenCalledWith({ left: -240, behavior: 'smooth' });

    // 滚到最右 → 右箭头禁用
    scroller.scrollLeft = 300;
    fireEvent.scroll(scroller);
    expect(screen.getByTestId('tab-scroll-right')).toBeDisabled();
    expect(screen.getByTestId('tab-scroll-left')).not.toBeDisabled();
  });

  it('滚轮：溢出时垂直滚轮转横向并 preventDefault；未溢出 / 横向手势不接管', () => {
    render(<CodeEditor />);
    const scroller = screen.getByTestId('editor-tab-scroll');

    // 未溢出：不接管
    scroller.scrollLeft = 0;
    expect(fireEvent.wheel(scroller, { deltaY: 120 })).toBe(true);
    expect(scroller.scrollLeft).toBe(0);

    Object.defineProperty(scroller, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: 300, configurable: true });

    // 溢出：垂直滚轮转横向并阻止默认行为
    scroller.scrollLeft = 0;
    const notPrevented = fireEvent.wheel(scroller, { deltaY: 120 });
    expect(notPrevented).toBe(false);
    expect(scroller.scrollLeft).toBe(120);

    // 横向手势（deltaX 为主）：照原生滚动，不接管
    const notPreventedX = fireEvent.wheel(scroller, { deltaX: 40, deltaY: 0 });
    expect(notPreventedX).toBe(true);
    expect(scroller.scrollLeft).toBe(120);
  });

  it('活动 tab 切换 → 对活动 tab 调 scrollIntoView({ block: nearest, inline: nearest })', () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    render(<CodeEditor />);
    scrollIntoView.mockClear();

    act(() => {
      useEditorStore.setState({ activeTab: 'b.ts' });
    });

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    const activeTabEl = screen
      .getByTestId('editor-tab-scroll')
      .querySelector('[role="tab"][aria-selected="true"]');
    expect(activeTabEl?.textContent).toContain('b.ts');
  });

  it('清空 tabs 进空态 / 再进仅占位态：不残留旧溢出箭头（容器重新挂载后重算）', () => {
    render(<CodeEditor />);
    const scroller = screen.getByTestId('editor-tab-scroll');
    Object.defineProperty(scroller, 'scrollWidth', { value: 600, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: 300, configurable: true });
    fireEvent.scroll(scroller);
    expect(screen.getByTestId('tab-scroll-right')).toBeInTheDocument();

    act(() => {
      useEditorStore.setState({ tabs: [], activeTab: null, pendingFileNotice: null });
    });
    // 空态：无滚动容器，也无箭头
    expect(screen.queryByTestId('editor-tab-scroll')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-scroll-left')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-scroll-right')).not.toBeInTheDocument();

    // 仅占位态：滚动容器重新挂载（新元素尺寸为 0），旧溢出态须重算为不溢出
    act(() => {
      useEditorStore.setState({ pendingFileNotice: { kind: 'binary', filePath: 'x.png' } });
    });
    expect(screen.getByTestId('editor-tab-scroll')).toBeInTheDocument();
    expect(screen.queryByTestId('tab-scroll-left')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tab-scroll-right')).not.toBeInTheDocument();
  });

  it('flex 祖先链带 min-w-0（宽度约束契约，隔离验收 D1 回归锁）', () => {
    const { container } = render(<CodeEditor />);
    const scroller = screen.getByTestId('editor-tab-scroll');
    const tabRow = scroller.parentElement as HTMLElement;
    const root = container.firstElementChild as HTMLElement;
    // 滚动容器自身：flex-1 + min-w-0
    expect(scroller).toHaveClass('min-w-0', 'flex-1');
    // tab 行：min-w-0，不把 shrink-0 tab 的 min-content 宽传给上层
    expect(tabRow).toHaveClass('flex', 'items-center', 'min-w-0');
    // CodeEditor 根容器：min-w-0（与 MiddlePanel files 包装层一起把宽度钉在父容器内）
    expect(root).toHaveClass('flex-1', 'flex', 'flex-col', 'min-w-0');

    // 空态根容器同样带 min-w-0
    act(() => {
      useEditorStore.setState({ tabs: [], activeTab: null, pendingFileNotice: null });
    });
    expect(container.firstElementChild).toHaveClass('flex', 'flex-1', 'flex-col', 'min-w-0');
  });

  it('tab 根元素带 shrink-0（不被挤压，类名契约）', () => {
    render(<CodeEditor />);
    const tabEls = screen.getAllByRole('tab');
    expect(tabEls).toHaveLength(2);
    for (const tabEl of tabEls) {
      expect(tabEl).toHaveClass('shrink-0');
    }
  });
});

describe('CodeEditor 标签页右键菜单（设计 2026-12-25 §5.3）', () => {
  beforeEach(() => {
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      file: { write: vi.fn() },
    };
    useThemeStore.setState({ mode: 'light', resolved: 'light' });
    resetEditorState();
  });

  afterEach(() => {
    if (originalScrollIntoView === undefined) {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    } else {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
    vi.restoreAllMocks();
  });

  it('右击非激活 tab：菜单出现且不改激活 tab；点「关闭」关掉被右击的 tab（不弹确认）', () => {
    openThreeTabs();
    render(<CodeEditor />);

    const tab = rightClickTab('b.md');
    expect(screen.getByText('关闭')).toBeInTheDocument();
    expect(screen.getByText('关闭所有')).toBeInTheDocument();
    // 右击不改激活 tab（仍是 a.ts）
    expect(useEditorStore.getState().activeTab).toBe('a.ts');
    expect(tab).toHaveAttribute('aria-selected', 'false');
    const activeEl = screen
      .getAllByRole('tab')
      .find((el) => el.getAttribute('aria-selected') === 'true');
    expect(activeEl?.textContent).toContain('a.ts');

    fireEvent.click(screen.getByText('关闭'));
    // 菜单关闭、无确认弹窗
    expect(screen.queryByText('关闭所有')).not.toBeInTheDocument();
    expect(screen.queryByText('关闭所有标签页')).not.toBeInTheDocument();
    // b.md 被移除（即使 dirty 也不确认，与 tab 上的 × 一致），a.ts 仍 active
    expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['a.ts', 'c.txt']);
    expect(useEditorStore.getState().byWorkspace['ws-1']?.tabs.map((t) => t.filePath)).toEqual([
      'a.ts',
      'c.txt',
    ]);
    expect(useEditorStore.getState().activeTab).toBe('a.ts');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
  });

  it('有未保存修改时「关闭所有」→ 弹 ConfirmDialog，取消不关任何 tab', () => {
    openThreeTabs();
    render(<CodeEditor />);

    rightClickTab('c.txt');
    fireEvent.click(screen.getByText('关闭所有'));

    expect(screen.getByText('关闭所有标签页')).toBeInTheDocument();
    expect(screen.getByText('有 1 个文件有未保存的修改，关闭后将丢失。')).toBeInTheDocument();
    expect(screen.getByText('全部关闭')).toBeInTheDocument();
    // 确认前 tabs 未动
    expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['a.ts', 'b.md', 'c.txt']);
    expect(useEditorStore.getState().activeTab).toBe('a.ts');

    fireEvent.click(screen.getByText('取消'));
    expect(screen.queryByText('关闭所有标签页')).not.toBeInTheDocument();
    expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['a.ts', 'b.md', 'c.txt']);
    expect(useEditorStore.getState().activeTab).toBe('a.ts');
  });

  it('有未保存修改时「关闭所有」→ 全部关闭 → tabs 全空、activeTab null、进空态', () => {
    openThreeTabs();
    render(<CodeEditor />);

    rightClickTab('c.txt');
    fireEvent.click(screen.getByText('关闭所有'));
    fireEvent.click(screen.getByText('全部关闭'));

    expect(screen.queryByText('关闭所有标签页')).not.toBeInTheDocument();
    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useEditorStore.getState().activeTab).toBeNull();
    expect(useEditorStore.getState().byWorkspace['ws-1']?.tabs).toEqual([]);
    expect(screen.getByText('双击文件打开编辑器')).toBeInTheDocument();
  });

  it('无未保存修改时「关闭所有」→ 直接清空、不弹 ConfirmDialog', () => {
    render(<CodeEditor />);

    rightClickTab('b.ts');
    fireEvent.click(screen.getByText('关闭所有'));

    expect(screen.queryByText('关闭所有标签页')).not.toBeInTheDocument();
    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useEditorStore.getState().activeTab).toBeNull();
    expect(screen.getByText('双击文件打开编辑器')).toBeInTheDocument();
  });
});

// ── 预览分发 / 工具栏 / 保存守卫（设计 2026-12-25 §5.4 / §5.8–§5.11）──
describe('CodeEditor 预览分发、工具栏与保存守卫（设计 2026-12-25 §5.4 / §5.8–§5.11）', () => {
  const fileApi = {
    write: vi.fn(),
    readForEditor: vi.fn(),
  };
  // 与 ViewSidebar.test.tsx 同款工作空间夹具
  const buildWorkspace = (id: string): Workspace => ({
    id,
    name: 'ws',
    description: '',
    directoryPath: '/tmp/ws',
    gitInitialized: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ownerId: '@user:localhost',
    iconEmoji: '📁',
    defaultAgentInstanceId: null,
  });
  let origCreate: typeof URL.createObjectURL;
  let origRevoke: typeof URL.revokeObjectURL;

  beforeEach(() => {
    fileApi.write.mockReset();
    fileApi.write.mockResolvedValue(undefined);
    fileApi.readForEditor.mockReset();
    (globalThis as unknown as { window: { api: unknown } }).window.api = { file: fileApi };
    useThemeStore.setState({ mode: 'light', resolved: 'light' });
    useWorkspaceStore.setState({
      workspaces: [buildWorkspace('ws-1')],
      activeWorkspaceId: 'ws-1',
      loading: false,
      error: null,
    });
    resetEditorState();
    // 清掉 resetEditorState 的 a.ts / b.ts，按用例自行开 tab
    useEditorStore.getState().closeAllTabs();
    origCreate = URL.createObjectURL;
    origRevoke = URL.revokeObjectURL;
  });

  afterEach(() => {
    // 先卸载（SvgPreview effect cleanup 还需要 URL.revokeObjectURL），再还原原始实现
    cleanup();
    if (origCreate === undefined) delete (URL as { createObjectURL?: unknown }).createObjectURL;
    else URL.createObjectURL = origCreate;
    if (origRevoke === undefined) delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
    else URL.revokeObjectURL = origRevoke;
    if (originalScrollIntoView === undefined) {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    } else {
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
    vi.restoreAllMocks();
  });

  it('markdown tab 默认预览：渲染 h1、无 Monaco、工具栏在；切「源码」→ Monaco（markdown）且 h1 消失、store view=source；切回「预览」→ h1 回来', () => {
    useEditorStore.getState().openFile('docs/a.md', '# 标题', undefined, {
      previewKind: 'markdown',
      view: 'preview',
    });
    render(<CodeEditor />);

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('标题');
    expect(screen.queryByTestId('monaco-stub')).not.toBeInTheDocument();
    expect(screen.getByTestId('preview-toolbar')).toBeInTheDocument();
    expect(screen.getByTestId('preview-pane')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    expect(screen.getByTestId('monaco-stub')).toHaveAttribute('data-lang', 'markdown');
    expect(screen.queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
    expect(screen.queryByTestId('preview-pane')).not.toBeInTheDocument();
    expect(screen.getByTestId('preview-toolbar')).toBeInTheDocument();
    expect(
      useEditorStore.getState().tabs.find((t) => t.filePath === 'docs/a.md')?.view,
    ).toBe('source');

    fireEvent.click(screen.getByRole('radio', { name: '预览' }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('标题');
    expect(screen.queryByTestId('monaco-stub')).not.toBeInTheDocument();
  });

  it('html tab 预览态 dirty：dirty 提示在；⌘S 保存 → write 收到 (ws, path, content)、dirty=false、iframe reload key 0→1、提示消失', async () => {
    const store = useEditorStore.getState();
    store.openFile('docs/page.html', '<p>v1</p>', undefined, {
      previewKind: 'html',
      view: 'preview',
    });
    store.updateContent('docs/page.html', '<p>v2</p>');
    const { container } = render(<CodeEditor />);

    expect(screen.getByTestId('html-preview-dirty-hint')).toBeInTheDocument();
    expect(screen.getByTestId('html-preview')).toHaveAttribute('data-reload-key', '0');

    fireEvent.keyDown(container.firstElementChild!, { key: 's', metaKey: true });

    await waitFor(() => {
      expect(fileApi.write).toHaveBeenCalledWith('ws-1', 'docs/page.html', '<p>v2</p>');
      expect(
        useEditorStore.getState().tabs.find((t) => t.filePath === 'docs/page.html')?.dirty,
      ).toBe(false);
      expect(screen.getByTestId('html-preview')).toHaveAttribute('data-reload-key', '1');
    });
    expect(fileApi.write).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('html-preview-dirty-hint')).not.toBeInTheDocument();
  });

  it('html 源码态保存不重载 iframe（reload key 保持 0，切回预览仍为 0）', async () => {
    useEditorStore.getState().openFile('docs/page.html', '<p>v1</p>', undefined, {
      previewKind: 'html',
      view: 'source',
    });
    const { container } = render(<CodeEditor />);

    fireEvent.keyDown(container.firstElementChild!, { key: 's', metaKey: true });
    await waitFor(() => {
      expect(fileApi.write).toHaveBeenCalledWith('ws-1', 'docs/page.html', '<p>v1</p>');
    });

    fireEvent.click(screen.getByRole('radio', { name: '预览' }));
    expect(screen.getByTestId('html-preview')).toHaveAttribute('data-reload-key', '0');
  });

  it('图片 tab 渲染 img、无工具栏；⌘S 不调用 file.write（保存守卫）', async () => {
    useEditorStore.getState().openFile('assets/图.png', '', undefined, { previewKind: 'image' });
    const { container } = render(<CodeEditor />);

    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('src', 'momo-file://workspace/ws-1/assets/%E5%9B%BE.png');
    expect(screen.queryByTestId('preview-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('monaco-stub')).not.toBeInTheDocument();

    fireEvent.keyDown(container.firstElementChild!, { key: 's', metaKey: true });
    await act(async () => {});
    expect(fileApi.write).not.toHaveBeenCalled();
  });

  it('svg tab 预览为 blob URL img；切「源码」→ Monaco data-lang="xml"', () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:svg-1');
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL;

    useEditorStore.getState().openFile('assets/icon.svg', '<svg></svg>', undefined, {
      previewKind: 'svg',
      view: 'preview',
    });
    render(<CodeEditor />);

    const img = screen.getByRole('img');
    expect(img).toHaveAttribute('src', 'blob:svg-1');
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    expect(screen.getByTestId('monaco-stub')).toHaveAttribute('data-lang', 'xml');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:svg-1');
  });

  it('pendingFileNotice 非 null 且存在 tab：仍渲染 file-preview-notice，不渲染工具栏 / 预览 / Monaco', () => {
    const store = useEditorStore.getState();
    store.openFile('docs/a.md', '# 标题', undefined, {
      previewKind: 'markdown',
      view: 'preview',
    });
    store.showFileNotice({ kind: 'binary', filePath: 'x.bin' });
    render(<CodeEditor />);

    expect(screen.getByTestId('file-preview-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('preview-toolbar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('preview-pane')).not.toBeInTheDocument();
    expect(screen.queryByTestId('monaco-stub')).not.toBeInTheDocument();
  });

  it('markdown 预览内相对链接经 onOpenFile → openFileAtPath 打开目标文件（新开预览 tab）', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'text', content: '# 另一篇' });
    useEditorStore.getState().openFile('docs/a.md', '[另一篇](./other.md)', undefined, {
      previewKind: 'markdown',
      view: 'preview',
    });
    render(<CodeEditor />);

    fireEvent.click(screen.getByRole('link'));

    await waitFor(() => {
      expect(fileApi.readForEditor).toHaveBeenCalledWith('ws-1', 'docs/other.md');
      expect(useEditorStore.getState().activeTab).toBe('docs/other.md');
    });
    const other = useEditorStore.getState().tabs.find((t) => t.filePath === 'docs/other.md');
    expect(other?.previewKind).toBe('markdown');
    expect(other?.view).toBe('preview');
  });

  it('相对链接打开失败 → alert「打开失败：<原因>」', async () => {
    fileApi.readForEditor.mockRejectedValue(new Error('文件不存在：docs/missing.md'));
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    useEditorStore.getState().openFile('docs/a.md', '[缺失](./missing.md)', undefined, {
      previewKind: 'markdown',
      view: 'preview',
    });
    render(<CodeEditor />);

    fireEvent.click(screen.getByRole('link'));

    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith('打开失败：文件不存在：docs/missing.md');
    });
  });
});
