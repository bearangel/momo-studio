// renderer/src/components/files/FileTree.test.tsx
// FileTree 工具栏：新建按钮根据 selectedDir 拼路径 + activeView 切换触发刷新。
// store 已在 Task 1 测过；本测试聚焦工具栏与 store 的集成。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { FileTree } from './FileTree';
import { useFileStore } from '../../stores/file.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useUiStore } from '../../stores/ui.store';
import type { DirEntry, SearchResponse, Workspace } from '../../ipc/types';

const ROOT_ENTRIES: DirEntry[] = [
  { name: 'a.ts', isDirectory: false, size: 0 },
];

const mockApi = {
  file: {
    create: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue(ROOT_ENTRIES),
    read: vi.fn(),
    write: vi.fn(),
    searchNames: vi.fn().mockResolvedValue({ hits: [], truncated: false }),
    onIndexReady: vi.fn((_cb: (e: { workspaceId: string }) => void) => () => {}),
    absolutePath: vi.fn().mockResolvedValue('/tmp/ws/abs'),
    revealInFolder: vi.fn().mockResolvedValue({ ok: true }),
    openWithDefaultApp: vi.fn().mockResolvedValue({ ok: true }),
    readForEditor: vi.fn(),
  },
};

// 完整字段匹配 Workspace 接口（types.d.ts）
const buildWorkspace = (id: string, name: string): Workspace => ({
  id,
  name,
  description: '',
  directoryPath: `/tmp/${name}`,
  gitInitialized: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  ownerId: '@user:localhost',
  iconEmoji: '📁',
  defaultAgentInstanceId: null,
});

beforeEach(() => {
  // 仅设置 api，不替换整个 window（保留 jsdom Window 的其它属性与方法，避免破坏 react-dom）
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  localStorage.clear();
  useFileStore.setState({
    tree: new Map(),
    expandedDirs: new Set(['.']),
    selectedFile: null,
    selectedDir: '.',
    error: null,
    // 预置 workspaceId='ws-1' 使 FileTree 挂载时 initWorkspace('ws-1') 早返回，
    // 不会覆盖 beforeEach 之外用 setState 写入的 selectedDir（needed by tests 2/3）
    workspaceId: 'ws-1',
  });
  useWorkspaceStore.setState({
    workspaces: [buildWorkspace('ws-1', 'ws')],
    activeWorkspaceId: 'ws-1',
    loading: false,
    error: null,
  });
  useUiStore.setState({ activeView: 'im' });
  mockApi.file.create.mockClear();
  mockApi.file.list.mockClear();
  mockApi.file.list.mockResolvedValue(ROOT_ENTRIES);
  mockApi.file.searchNames.mockReset();
  mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false });
  mockApi.file.onIndexReady.mockReset();
  mockApi.file.onIndexReady.mockImplementation(() => () => {});
  mockApi.file.absolutePath.mockClear();
  mockApi.file.absolutePath.mockResolvedValue('/tmp/ws/abs');
});

describe('FileTree 工具栏 selectedDir 集成', () => {
  it('selectedDir="." 时工具栏新建文件调 createPath 传裸文件名', async () => {
    render(<FileTree onSelectFile={() => {}} />);
    // 点新建文件按钮
    const newFileBtn = screen.getByTitle('新建文件');
    fireEvent.click(newFileBtn);
    // PromptDialog 输入
    const input = await screen.findByPlaceholderText(/可含子目录/);
    fireEvent.change(input, { target: { value: 'foo.ts' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => {
      expect(mockApi.file.create).toHaveBeenCalledWith('ws-1', 'foo.ts', 'file');
    });
  });

  it('selectedDir="src" 时工具栏新建文件调 createPath 传 src/foo.ts', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    render(<FileTree onSelectFile={() => {}} />);
    const newFileBtn = screen.getByTitle('新建文件（到 src）');
    fireEvent.click(newFileBtn);
    const input = await screen.findByPlaceholderText(/可含子目录/);
    fireEvent.change(input, { target: { value: 'foo.ts' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() => {
      expect(mockApi.file.create).toHaveBeenCalledWith('ws-1', 'src/foo.ts', 'file');
    });
  });

  it('selectedDir 变化时工具栏 tooltip 更新', () => {
    useFileStore.setState({ selectedDir: 'src' });
    render(<FileTree onSelectFile={() => {}} />);
    expect(screen.getByTitle('新建文件（到 src）')).toBeInTheDocument();
    expect(screen.getByTitle('新建文件夹（到 src）')).toBeInTheDocument();
  });
});

describe('FileTree activeView 刷新触发', () => {
  it('从 im 切到 files 时触发 refreshAllCached', async () => {
    // 预置一个已缓存目录
    useFileStore.setState({ tree: new Map([['.', ROOT_ENTRIES]]) });
    useUiStore.setState({ activeView: 'im' });
    render(<FileTree onSelectFile={() => {}} />);
    expect(mockApi.file.list).not.toHaveBeenCalled();
    // 切到 files
    useUiStore.setState({ activeView: 'files' });
    await waitFor(() => {
      expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', '.');
    });
  });

  it('已在 files 视图时 activeView 不变不重复触发', async () => {
    useFileStore.setState({ tree: new Map([['.', ROOT_ENTRIES]]) });
    useUiStore.setState({ activeView: 'files' });
    render(<FileTree onSelectFile={() => {}} />);
    // 初次渲染触发一次
    await waitFor(() => {
      expect(mockApi.file.list).toHaveBeenCalledTimes(1);
    });
    // 同值 setState 不应再触发（useEffect 依赖未变）
    useUiStore.setState({ activeView: 'files' });
    expect(mockApi.file.list).toHaveBeenCalledTimes(1);
  });
});

describe('FileTree 文件名搜索', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('输入关键词 → 防抖 200ms 后调 file.searchNames 并渲染结果（含父目录小字）', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/found.ts', isDirectory: false }],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    expect(mockApi.file.searchNames).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'found' } });
    // 防抖窗口内不发
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(mockApi.file.searchNames).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledWith('ws-1', 'found', { channel: 'fileTree' });
    expect(screen.getByText('found.ts')).toBeInTheDocument();
    expect(screen.getByText('src')).toBeInTheDocument();
  });

  it('无结果 → 「无匹配文件」空态', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: false });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'zzz' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('无匹配文件')).toBeInTheDocument();
  });

  it('点击文件行 → onSelectFile(相对路径)；目录行 → 钻入记录 drilledDir 并传 dirPrefix', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'docs', isDirectory: true },
        { path: 'src/found.ts', isDirectory: false },
      ],
      truncated: false,
    });
    const onSelect = vi.fn();
    render(<FileTree onSelectFile={onSelect} />);
    const search = screen.getByLabelText('搜索文件');
    fireEvent.change(search, { target: { value: 'found' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    fireEvent.click(screen.getByText('found.ts'));
    expect(onSelect).toHaveBeenCalledWith('src/found.ts');
    expect(onSelect).not.toHaveBeenCalledWith('docs');

    // 目录行：不选文件，把搜索词改成 dir/ 并记录 drilledDir，发 dirPrefix + channel:'fileTree'
    fireEvent.click(screen.getByText('docs'));
    expect((search as HTMLInputElement).value).toBe('docs/');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', '', {
      dirPrefix: 'docs',
      channel: 'fileTree',
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('钻入含空格目录后支持目录内多词；退格删掉前缀斜杠自动清空 drilledDir 回到全局搜索', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: '需求文档/ERP 二期', isDirectory: true }],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    const search = screen.getByLabelText('搜索文件') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'ERP' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    // 点击目录钻入
    fireEvent.click(screen.getByText('ERP 二期'));
    expect(search.value).toBe('需求文档/ERP 二期/');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', '', {
      dirPrefix: '需求文档/ERP 二期',
      channel: 'fileTree',
    });

    // 在钻入目录内输入空格分隔多词 → 拆分 dirPrefix + 剩余查询
    fireEvent.change(search, { target: { value: '需求文档/ERP 二期/采购 审批' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', '采购 审批', {
      dirPrefix: '需求文档/ERP 二期',
      channel: 'fileTree',
    });

    // 退格删掉 `${drilledDir}/` → drilledDir 清空，不再携带 dirPrefix
    fireEvent.change(search, { target: { value: '需求文档/ERP 二期' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', '需求文档/ERP 二期', {
      channel: 'fileTree',
    });
  });

  it('清除搜索 → 恢复树视图（搜索结果消失、不再发 IPC）', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'search-hit.ts', isDirectory: false }],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'hit' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('search-hit.ts')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('清除搜索'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('search-hit.ts')).not.toBeInTheDocument();
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
  });

  it('搜索失败 → 错误文案（text-status-error 行）', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockRejectedValue(new Error('boom'));
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'x' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('搜索失败：boom')).toBeInTheDocument();
  });

  it('旧响应不覆盖新结果（竞态守卫）', async () => {
    vi.useFakeTimers();
    let resolveStale!: (v: SearchResponse) => void;
    const stalePromise = new Promise<SearchResponse>((res) => {
      resolveStale = res;
    });
    mockApi.file.searchNames
      .mockImplementationOnce(() => stalePromise)
      .mockImplementationOnce(() =>
        Promise.resolve({
          hits: [{ path: 'fresh.ts', isDirectory: false }],
          truncated: false,
        }),
      );
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'q1' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'q2' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    // 旧响应后到：不得覆盖 q2 的结果
    resolveStale({ hits: [{ path: 'stale.ts', isDirectory: false }], truncated: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('stale.ts')).not.toBeInTheDocument();
    expect(screen.getByText('fresh.ts')).toBeInTheDocument();
  });

  it('totalMatched > results.length（且 !truncated）→ 显示「还有 N 条匹配，继续输入可缩小范围」', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'src/a.ts', isDirectory: false },
        { path: 'src/b.ts', isDirectory: false },
      ],
      truncated: false,
      totalMatched: 37,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'a' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const row = screen.getByText('还有 35 条匹配，继续输入可缩小范围');
    expect(row).toBeInTheDocument();
    expect(row).toHaveClass('px-3', 'py-1', 'text-xs', 'text-tertiary', 'border-t', 'border-subtle');
  });

  it('遍历预算截断（truncated=true）→ 显示「扫描已达上限」示警（按预览定值），压制「还有 N 条匹配」', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'src/hit.ts', isDirectory: false }],
      truncated: true,
      totalMatched: 50,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'hit' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const warn = screen.getByText('扫描已达上限，结果可能不完整——输入更具体的关键词');
    expect(warn).toBeInTheDocument();
    expect(warn).toHaveClass('px-3', 'py-1', 'text-xs', 'text-status-warning', 'border-t', 'border-subtle');
    expect(screen.queryByText(/还有 .* 条匹配/)).toBeNull();
  });

  it('indexing=true 展示「正在建立文件索引…」并仅在同 workspaceId 的 file:indexReady 时自动重查（Review Focus #3）', async () => {
    vi.useFakeTimers();
    let emitIndexReady: ((e: { workspaceId: string }) => void) | null = null;
    const unsubscribe = vi.fn();
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      emitIndexReady = cb;
      return unsubscribe;
    });
    mockApi.file.searchNames
      .mockResolvedValueOnce({
        hits: [],
        truncated: false,
        totalMatched: 0,
        indexing: true,
      })
      .mockResolvedValueOnce({
        hits: [{ path: 'docs/订单设计.md', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      });

    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: '订单' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    // 索引中：显示非阻塞提示且不误报「无匹配文件」，首行无 border-t
    const indexingLabel = screen.getByText('正在建立文件索引…');
    expect(indexingLabel).toBeInTheDocument();
    expect(indexingLabel.parentElement).not.toHaveClass('border-t');
    expect(screen.queryByText('无匹配文件')).toBeNull();
    expect(mockApi.file.onIndexReady).toHaveBeenCalledTimes(1);

    // 其他工作空间的 indexReady 事件必须忽略
    await act(async () => {
      emitIndexReady?.({ workspaceId: 'ws-other' });
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
    expect(screen.getByText('正在建立文件索引…')).toBeInTheDocument();

    // 同工作空间的 indexReady 事件立即自动补刷并解除索引提示
    await act(async () => {
      emitIndexReady?.({ workspaceId: 'ws-1' });
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2);
    expect(mockApi.file.searchNames).toHaveBeenLastCalledWith('ws-1', '订单', {
      channel: 'fileTree',
    });
    expect(screen.getByText('订单设计.md')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();

    // 索引已收敛（inFlight=false && indexing=false）：再次收到 indexReady 不重复触发重查
    await act(async () => {
      emitIndexReady?.({ workspaceId: 'ws-1' });
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2);

    // 清空搜索退出搜索态后清理急切订阅
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: '' } });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('冷启动竞态回归锁：searchNames 仍在落定（React 尚未 commit indexing=true）时收到 file:indexReady 仍自动补刷', async () => {
    vi.useFakeTimers();
    let emitIndexReady: ((e: { workspaceId: string }) => void) | null = null;
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      emitIndexReady = cb;
      return () => {
        emitIndexReady = null;
      };
    });

    let resolveFirst!: (v: SearchResponse) => void;
    mockApi.file.searchNames
      .mockImplementationOnce(
        () =>
          new Promise<SearchResponse>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        hits: [{ path: 'docs/订单设计.md', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      });

    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: '订单' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    // 搜索激活即急切订阅，尚未等到首个响应 commit indexing=true
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
    expect(emitIndexReady).not.toBeNull();

    // 首个 indexing=true 响应在微任务落定、React 尚未 commit 前即收到 file:indexReady
    await act(async () => {
      resolveFirst({
        hits: [],
        truncated: false,
        totalMatched: 0,
        indexing: true,
      });
      await Promise.resolve();
      emitIndexReady?.({ workspaceId: 'ws-1' });
      await Promise.resolve();
    });

    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2);
    expect(screen.getByText('订单设计.md')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();
  });

  it('冷启动在途竞态：首个 searchNames 尚未 resolve 时收到 file:indexReady 立即补刷并丢弃迟到的旧响应', async () => {
    vi.useFakeTimers();
    let emitIndexReady: ((e: { workspaceId: string }) => void) | null = null;
    mockApi.file.onIndexReady.mockImplementation((cb: (e: { workspaceId: string }) => void) => {
      emitIndexReady = cb;
      return () => {
        emitIndexReady = null;
      };
    });

    let resolveFirst!: (v: SearchResponse) => void;
    mockApi.file.searchNames
      .mockImplementationOnce(
        () =>
          new Promise<SearchResponse>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        hits: [{ path: 'docs/就绪文档.md', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      });

    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: '就绪' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);
    expect(emitIndexReady).not.toBeNull();

    // 首个 Promise 仍未 resolve → inFlightRef 命中立即触发补刷
    await act(async () => {
      emitIndexReady?.({ workspaceId: 'ws-1' });
      await Promise.resolve();
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(2);
    expect(screen.getByText('就绪文档.md')).toBeInTheDocument();

    // 旧响应迟到返回 indexing=true → 被 seqRef 丢弃，不覆写新结果
    await act(async () => {
      resolveFirst({
        hits: [],
        truncated: false,
        totalMatched: 0,
        indexing: true,
      });
      await Promise.resolve();
    });
    expect(screen.getByText('就绪文档.md')).toBeInTheDocument();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();
  });

  it('防抖窗竞态：旧响应在下一词的 200ms 防抖窗内到达 → 被 seqRef 丢弃不覆写结果', async () => {
    vi.useFakeTimers();
    let resolveFirst!: (v: SearchResponse) => void;
    mockApi.file.searchNames
      .mockImplementationOnce(
        () =>
          new Promise<SearchResponse>((r) => {
            resolveFirst = r;
          }),
      )
      .mockResolvedValueOnce({
        hits: [{ path: 'src/fresh.ts', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
      });

    render(<FileTree onSelectFile={() => {}} />);
    const search = screen.getByLabelText('搜索文件');
    fireEvent.change(search, { target: { value: 'old' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(1);

    // 输入新词进入 200ms 防抖窗，旧响应此时才到达 → 应被丢弃
    fireEvent.change(search, { target: { value: 'fresh' } });
    await act(async () => {
      resolveFirst({
        hits: [{ path: 'src/stale.ts', isDirectory: false }],
        truncated: false,
        indexing: true,
      });
      await Promise.resolve();
    });
    expect(screen.queryByText('stale.ts')).toBeNull();
    expect(screen.queryByText('正在建立文件索引…')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('fresh.ts')).toBeInTheDocument();
  });

  it('零命中 + truncated=true → 空态改口「未在已扫描范围内找到」', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({ hits: [], truncated: true });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'zzz' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('未在已扫描范围内找到匹配文件')).toBeInTheDocument();
    expect(screen.queryByText('无匹配文件')).toBeNull();
  });

  it('切换 workspace 时清空搜索（spec §6）', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'search-hit.ts', isDirectory: false }],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'hit' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('search-hit.ts')).toBeInTheDocument();
    // 切 workspace：真实 store setState 触发订阅重渲染
    useWorkspaceStore.setState({
      workspaces: [buildWorkspace('ws-2', 'ws-2')],
      activeWorkspaceId: 'ws-2',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByText('search-hit.ts')).not.toBeInTheDocument();
  });

  it('钻入目录态下切换 workspace：清空搜索且绝不用旧空间 drilledDir 误查新空间', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [{ path: 'docs', isDirectory: true }],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'docs' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    fireEvent.click(screen.getByText('docs'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const callsBeforeSwitch = mockApi.file.searchNames.mock.calls.length;

    useWorkspaceStore.setState({
      workspaces: [buildWorkspace('ws-2', 'ws-2')],
      activeWorkspaceId: 'ws-2',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(mockApi.file.searchNames).toHaveBeenCalledTimes(callsBeforeSwitch);
    expect((screen.getByLabelText('搜索文件') as HTMLInputElement).value).toBe('');
  });
});

describe('FileTree 排序（功能优化 2026-10-11：目录优先 + 自然排序）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('目录树渲染：目录排在文件之前，文件按名称排序', async () => {
    mockApi.file.list.mockResolvedValue([
      { name: 'z.txt', isDirectory: false, size: 1 },
      { name: 'beta', isDirectory: true, size: 0 },
      { name: 'a.txt', isDirectory: false, size: 1 },
      { name: 'alpha', isDirectory: true, size: 0 },
    ]);
    render(<FileTree onSelectFile={() => {}} />);
    await screen.findByText('z.txt');
    // DOM 顺序断言：alpha → beta（目录）→ a.txt → z.txt（文件）
    const order = ['alpha', 'beta', 'a.txt', 'z.txt'].map((n) => screen.getByText(n));
    for (let i = 1; i < order.length; i++) {
      const prev = order[i - 1]!;
      const cur = order[i]!;
      expect(prev.compareDocumentPosition(cur)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it('搜索结果渲染：移除 sortSearchHits 后严格保持后端相关度顺序（不再按目录/字母二次重排）', async () => {
    vi.useFakeTimers();
    // 主进程按相关度排：高相关文件在前、目录居中、低相关文件在后
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'src/order.ts', isDirectory: false },
        { path: 'docs', isDirectory: true },
        { path: 'alpha/other.ts', isDirectory: false },
      ],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'o' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const order = ['order.ts', 'docs', 'other.ts'].map((n) => screen.getByText(n));
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1]!.compareDocumentPosition(order[i]!)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
  });
});

describe('FileTree 类型图标（2026-10-23 方案 A：Material 内联 SVG）', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('目录树：文件行按解析规则渲染彩色 SVG，目录行渲染 folder 变体', async () => {
    mockApi.file.list.mockResolvedValue([
      { name: 'src', isDirectory: true, size: 0 },
      { name: 'app.tsx', isDirectory: false, size: 1 },
      { name: 'logo.png', isDirectory: false, size: 8 },
      { name: 'data.unknownext', isDirectory: false, size: 4 },
    ]);
    render(<FileTree onSelectFile={() => {}} />);
    await screen.findByText('app.tsx');
    // app.tsx → typescript 蓝（#0288d1 资产）；png → image；未知扩展 → document 兜底
    expect(document.querySelector('svg[viewBox="0 0 16 16"] path')).not.toBeNull();
    const tsRow = screen.getByText('app.tsx').closest('button');
    expect(tsRow?.querySelector('svg path')?.getAttribute('fill')).toBe('#0288d1');
    const unknownRow = screen.getByText('data.unknownext').closest('button');
    expect(unknownRow?.querySelector('svg path')).not.toBeNull();
    // 目录行：src 命中 folder-src 变体
    const srcRow = screen.getByText('src').closest('button');
    expect(srcRow?.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
  });

  it('搜索结果：命中行与文件树同套类型图标', async () => {
    vi.useFakeTimers();
    mockApi.file.searchNames.mockResolvedValue({
      hits: [
        { path: 'docs', isDirectory: true },
        { path: 'src/app.tsx', isDirectory: false },
      ],
      truncated: false,
    });
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.change(screen.getByLabelText('搜索文件'), { target: { value: 'app' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(screen.getByText('app.tsx')).toBeInTheDocument();
    // 文件行带内联彩色 SVG；目录行（docs）带 folder 变体 SVG
    const fileRow = screen.getByText('app.tsx').closest('button');
    expect(fileRow?.querySelector('svg path')?.getAttribute('fill')).toBe('#0288d1');
    const dirRow = screen.getByText('docs').closest('button');
    expect(dirRow?.querySelector('svg path')).not.toBeNull();
  });
});

describe('FileTree 右键菜单 shell 组接线（功能优化 2026-10-11）', () => {
  it('右键文件 → 复制路径：file.absolutePath + clipboard.writeText(绝对路径)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    mockApi.file.list.mockResolvedValue([{ name: 'note.md', isDirectory: false, size: 3 }]);
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.contextMenu(await screen.findByText('note.md'));
    fireEvent.click(screen.getByText('复制路径'));
    await waitFor(() => {
      expect(mockApi.file.absolutePath).toHaveBeenCalledWith('ws-1', 'note.md');
      expect(writeText).toHaveBeenCalledWith('/tmp/ws/abs');
    });
  });

  it('右键目录 → 打开所在目录：file.revealInFolder(相对路径)', async () => {
    mockApi.file.list.mockResolvedValue([{ name: 'src', isDirectory: true, size: 0 }]);
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.contextMenu(await screen.findByText('src'));
    fireEvent.click(screen.getByText('打开所在目录'));
    await waitFor(() => {
      expect(mockApi.file.revealInFolder).toHaveBeenCalledWith('ws-1', 'src');
    });
  });

  it('右键文件 → 用外部应用打开：file.openWithDefaultApp(相对路径)', async () => {
    mockApi.file.list.mockResolvedValue([{ name: 'logo.png', isDirectory: false, size: 8 }]);
    render(<FileTree onSelectFile={() => {}} />);
    fireEvent.contextMenu(await screen.findByText('logo.png'));
    fireEvent.click(screen.getByText('用外部应用打开'));
    await waitFor(() => {
      expect(mockApi.file.openWithDefaultApp).toHaveBeenCalledWith('ws-1', 'logo.png');
    });
  });
});

describe('FileTree 空白区右键菜单（设计 2026-12-25 §5.1）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('空白区右键 → 新建文件 / 新建文件夹 / 打开所在目录 / 复制路径 全部在', async () => {
    render(<FileTree onSelectFile={() => {}} />);
    const label = await screen.findByText('工作区文件');
    const scrollArea = label.closest('div[class*="overflow-auto"]')!;
    fireEvent.contextMenu(scrollArea, { clientX: 10, clientY: 10 });
    expect(screen.getByText('新建文件')).toBeInTheDocument();
    expect(screen.getByText('新建文件夹')).toBeInTheDocument();
    expect(screen.getByText('打开所在目录')).toBeInTheDocument();
    expect(screen.getByText('复制路径')).toBeInTheDocument();
  });

  it('空白区右键 → 打开所在目录：file.revealInFolder 传工作空间根 "."', async () => {
    render(<FileTree onSelectFile={() => {}} />);
    const label = await screen.findByText('工作区文件');
    const scrollArea = label.closest('div[class*="overflow-auto"]')!;
    fireEvent.contextMenu(scrollArea, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByText('打开所在目录'));
    await waitFor(() => {
      expect(mockApi.file.revealInFolder).toHaveBeenCalledWith('ws-1', '.');
    });
  });

  it('空白区右键 → 复制路径：file.absolutePath 传工作空间根 "." 并写入剪贴板', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    render(<FileTree onSelectFile={() => {}} />);
    const label = await screen.findByText('工作区文件');
    const scrollArea = label.closest('div[class*="overflow-auto"]')!;
    fireEvent.contextMenu(scrollArea, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByText('复制路径'));
    await waitFor(() => {
      expect(mockApi.file.absolutePath).toHaveBeenCalledWith('ws-1', '.');
      expect(writeText).toHaveBeenCalledWith('/tmp/ws/abs');
    });
  });

  it('空白区右键 → 打开所在目录失败：alert「打开所在目录失败：…」（剥 Electron IPC 包装前缀）', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    mockApi.file.revealInFolder.mockRejectedValueOnce(
      new Error("Error invoking remote method 'file:revealInFolder': Error: 工作空间根不存在"),
    );
    render(<FileTree onSelectFile={() => {}} />);
    const label = await screen.findByText('工作区文件');
    const scrollArea = label.closest('div[class*="overflow-auto"]')!;
    fireEvent.contextMenu(scrollArea, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByText('打开所在目录'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith('打开所在目录失败：工作空间根不存在');
    });
  });

  it('空白区右键 → 复制路径失败：alert「复制路径失败：…」（剪贴板拒写）', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('剪贴板不可用')) },
      configurable: true,
    });
    render(<FileTree onSelectFile={() => {}} />);
    const label = await screen.findByText('工作区文件');
    const scrollArea = label.closest('div[class*="overflow-auto"]')!;
    fireEvent.contextMenu(scrollArea, { clientX: 10, clientY: 10 });
    fireEvent.click(screen.getByText('复制路径'));
    await waitFor(() => {
      expect(alertSpy).toHaveBeenCalledWith('复制路径失败：剪贴板不可用');
    });
  });
});
