// renderer/src/components/editor/CodeEditor.test.tsx
// CodeEditor 标签页栏溢出滚动（设计 2026-12-25 §5.2 / §5.14）：
// 箭头仅溢出时出现 / 到端禁用 / 点击滚可视宽 80% / 滚轮转横向 / 活动 tab 自动进视野 / tab shrink-0。
// 标签页右键菜单（设计 2026-12-25 §5.3）：右击不改激活 tab / 关闭 / 关闭所有 + 未保存确认。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { CodeEditor } from './CodeEditor';
import { useEditorStore } from '../../stores/editor.store';
import { useThemeStore } from '../../stores/theme.store';

// CodeEditor 以默认导入取 Editor（import Editor, { type Monaco }），mock 需同时提供 default
vi.mock('@monaco-editor/react', () => ({
  default: () => <div data-testid="monaco-stub" />,
  Editor: () => <div data-testid="monaco-stub" />,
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
