// renderer/src/stores/file.store.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useFileStore } from './file.store';
import type { DirEntry } from '../ipc/types';

const ROOT_ENTRIES: DirEntry[] = [
  { name: 'a.ts', isDirectory: false, size: 0 },
];
const SUB_ENTRIES: DirEntry[] = [
  { name: 'nested', isDirectory: true, size: 0 },
];

const mockApi = {
  file: {
    create: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue(ROOT_ENTRIES),
  },
};

beforeEach(() => {
  (globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;
  localStorage.clear();
  // 重置 store 状态：空缓存 + 仅根展开 + 未激活 workspace + 根目录为选中目录
  useFileStore.setState({
    tree: new Map(),
    expandedDirs: new Set(['.']),
    selectedFile: null,
    selectedDir: '.',
    error: null,
    workspaceId: null,
  });
  mockApi.file.create.mockResolvedValue(undefined);
  mockApi.file.delete.mockResolvedValue(undefined);
  mockApi.file.rename.mockResolvedValue(undefined);
  mockApi.file.create.mockClear();
  mockApi.file.delete.mockClear();
  mockApi.file.rename.mockClear();
  mockApi.file.list.mockClear();
  mockApi.file.list.mockResolvedValue(ROOT_ENTRIES);
});

describe('file.store CRUD', () => {
  it('createPath 调用 IPC、清除旧 error 并刷新父目录缓存', async () => {
    useFileStore.setState({ error: '旧错误' });
    const { createPath } = useFileStore.getState();

    await createPath('ws-1', 'src/foo.ts', 'file');

    expect(mockApi.file.create).toHaveBeenCalledWith('ws-1', 'src/foo.ts', 'file');
    // 父目录为 src，refreshDir 会调用 list（删除缓存后再加载）
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'src');
    // 缓存已写入新条目
    expect(useFileStore.getState().tree.get('src')).toBe(ROOT_ENTRIES);
    expect(useFileStore.getState().error).toBeNull();
  });

  it('createPath 根目录文件父目录为 "."', async () => {
    const { createPath } = useFileStore.getState();
    await createPath('ws-1', 'root.txt', 'file');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', '.');
  });

  it('createPath 失败时抛错并写入 error', async () => {
    const error = new Error('新建失败');
    mockApi.file.create.mockRejectedValue(error);

    await expect(useFileStore.getState().createPath('ws-1', 'src/foo.ts', 'file')).rejects.toBe(
      error,
    );

    expect(useFileStore.getState().error).toBe('新建失败');
    expect(mockApi.file.list).not.toHaveBeenCalled();
  });

  it('createPath 刷新失败时抛错并写入 error', async () => {
    const error = new Error('刷新失败');
    mockApi.file.list.mockRejectedValue(error);

    await expect(useFileStore.getState().createPath('ws-1', 'src/foo.ts', 'file')).rejects.toBe(
      error,
    );

    expect(useFileStore.getState().error).toBe('刷新失败');
  });

  it('deletePath 调用 IPC、清除旧 error 并刷新父目录缓存', async () => {
    useFileStore.setState({ error: '旧错误' });
    const { deletePath } = useFileStore.getState();

    await deletePath('ws-1', 'src/foo.ts');

    expect(mockApi.file.delete).toHaveBeenCalledWith('ws-1', 'src/foo.ts');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'src');
    expect(useFileStore.getState().error).toBeNull();
  });

  it('deletePath 失败时抛错并写入 error', async () => {
    const error = new Error('删除失败');
    mockApi.file.delete.mockRejectedValue(error);

    await expect(useFileStore.getState().deletePath('ws-1', 'src/foo.ts')).rejects.toBe(error);

    expect(useFileStore.getState().error).toBe('删除失败');
    expect(mockApi.file.list).not.toHaveBeenCalled();
  });

  it('deletePath 刷新失败时抛错并写入 error', async () => {
    const error = new Error('刷新失败');
    mockApi.file.list.mockRejectedValue(error);

    await expect(useFileStore.getState().deletePath('ws-1', 'src/foo.ts')).rejects.toBe(error);

    expect(useFileStore.getState().error).toBe('刷新失败');
  });

  it('renamePath 同目录改名只刷新一次父目录并清除旧 error', async () => {
    useFileStore.setState({ error: '旧错误' });
    const { renamePath } = useFileStore.getState();

    await renamePath('ws-1', 'src/a.ts', 'src/b.ts');

    expect(mockApi.file.rename).toHaveBeenCalledWith('ws-1', 'src/a.ts', 'src/b.ts');
    // 源与目标父目录相同（均为 src），只刷新一次
    expect(mockApi.file.list).toHaveBeenCalledTimes(1);
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'src');
    expect(useFileStore.getState().error).toBeNull();
  });

  it('renamePath 跨目录移动刷新源与目标两个父目录', async () => {
    mockApi.file.list
      .mockResolvedValueOnce(SUB_ENTRIES)
      .mockResolvedValueOnce(ROOT_ENTRIES);
    const { renamePath } = useFileStore.getState();
    await renamePath('ws-1', 'src/a.ts', 'dst/a.ts');
    expect(mockApi.file.rename).toHaveBeenCalledWith('ws-1', 'src/a.ts', 'dst/a.ts');
    // 源 src 与目标 dst 不同，各刷新一次
    expect(mockApi.file.list).toHaveBeenCalledTimes(2);
    expect(mockApi.file.list).toHaveBeenNthCalledWith(1, 'ws-1', 'src');
    expect(mockApi.file.list).toHaveBeenNthCalledWith(2, 'ws-1', 'dst');
  });

  it('renamePath 失败时抛错并写入 error', async () => {
    const error = new Error('重命名失败');
    mockApi.file.rename.mockRejectedValue(error);

    await expect(
      useFileStore.getState().renamePath('ws-1', 'src/a.ts', 'dst/a.ts'),
    ).rejects.toBe(error);

    expect(useFileStore.getState().error).toBe('重命名失败');
    expect(mockApi.file.list).not.toHaveBeenCalled();
  });

  it('renamePath 刷新失败时抛错并写入 error', async () => {
    const error = new Error('刷新失败');
    mockApi.file.list.mockRejectedValue(error);

    await expect(
      useFileStore.getState().renamePath('ws-1', 'src/a.ts', 'src/b.ts'),
    ).rejects.toBe(error);

    expect(useFileStore.getState().error).toBe('刷新失败');
  });
});

describe('file.store expandedDirs 按 workspace 隔离持久化', () => {
  it('initWorkspace 从该 workspace 专属 key 恢复展开目录', () => {
    localStorage.setItem('fileTree.expanded.ws-1', '[".","src"]');

    useFileStore.getState().initWorkspace('ws-1');

    expect(useFileStore.getState().workspaceId).toBe('ws-1');
    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'src']);
  });

  it('initWorkspace 无持久化数据时默认仅展开根目录', () => {
    useFileStore.getState().initWorkspace('ws-2');

    expect([...useFileStore.getState().expandedDirs]).toEqual(['.']);
  });

  it('initWorkspace 同一 workspace 重复调用不重新加载（保留内存态）', () => {
    localStorage.setItem('fileTree.expanded.ws-1', '[".","src"]');
    useFileStore.getState().initWorkspace('ws-1');
    // 手动改写内存态，使其与持久化数据不一致（绕过持久化）
    useFileStore.setState({ expandedDirs: new Set(['.']) });

    useFileStore.getState().initWorkspace('ws-1');

    // guard 生效：未重新从 localStorage 读取 src
    expect([...useFileStore.getState().expandedDirs]).toEqual(['.']);
  });

  it('切换 workspace 加载各自独立的展开态', () => {
    localStorage.setItem('fileTree.expanded.ws-1', '[".","src"]');
    localStorage.setItem('fileTree.expanded.ws-2', '[".","docs"]');

    useFileStore.getState().initWorkspace('ws-1');
    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'src']);

    useFileStore.getState().initWorkspace('ws-2');
    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'docs']);
  });

  it('toggleDir 持久化到当前 workspace 的专属 key', () => {
    useFileStore.getState().initWorkspace('ws-1');

    useFileStore.getState().toggleDir('src');

    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'src']);
    expect(localStorage.getItem('fileTree.expanded.ws-1')).toBe('[".","src"]');
    // 不污染其他 workspace
    expect(localStorage.getItem('fileTree.expanded.ws-2')).toBeNull();
  });

  it('toggleDir 在 localStorage 写入失败时仍更新内存状态', () => {
    useFileStore.getState().initWorkspace('ws-1');
    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });

    useFileStore.getState().toggleDir('src');

    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'src']);
    setItemSpy.mockRestore();
  });

  it('collapseAll 持久化仅展开根目录到当前 workspace', () => {
    useFileStore.getState().initWorkspace('ws-1');
    useFileStore.setState({ expandedDirs: new Set(['.', 'src']) });

    useFileStore.getState().collapseAll();

    expect([...useFileStore.getState().expandedDirs]).toEqual(['.']);
    expect(localStorage.getItem('fileTree.expanded.ws-1')).toBe('["."]');
  });

  it('未初始化 workspace 时 toggleDir 仅更新内存（不写持久化）', () => {
    // workspaceId 为 null（未调用 initWorkspace）
    useFileStore.getState().toggleDir('src');

    expect([...useFileStore.getState().expandedDirs]).toEqual(['.', 'src']);
    expect(localStorage.length).toBe(0);
  });
});

describe('file.store selectedDir', () => {
  it('selectDir 设置当前选中目录并清空文件选中', () => {
    useFileStore.setState({ selectedFile: 'src/a.ts' });
    useFileStore.getState().selectDir('src');
    expect(useFileStore.getState().selectedDir).toBe('src');
    expect(useFileStore.getState().selectedFile).toBeNull();
  });

  it('selectDir 根目录', () => {
    useFileStore.getState().selectDir('.');
    expect(useFileStore.getState().selectedDir).toBe('.');
  });

  it('selectFile 设置选中文件并重置 selectedDir 为根', () => {
    useFileStore.setState({ selectedDir: 'src' });
    useFileStore.getState().selectFile('src/a.ts');
    expect(useFileStore.getState().selectedFile).toBe('src/a.ts');
    expect(useFileStore.getState().selectedDir).toBe('.');
  });

  it('selectedDir 不持久化（initWorkspace 不读取它）', () => {
    localStorage.setItem('fileTree.expanded.ws-1', '["." ,"src"]');
    useFileStore.setState({ selectedDir: 'src' });
    useFileStore.getState().initWorkspace('ws-1');
    // initWorkspace 重置 selectedDir 为 '.'
    expect(useFileStore.getState().selectedDir).toBe('.');
  });

  it('deletePath 删除选中目录本身时重置 selectedDir 为 "."', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    await useFileStore.getState().deletePath('ws-1', 'src');
    expect(useFileStore.getState().selectedDir).toBe('.');
  });

  it('deletePath 删除选中目录的子目录时不重置 selectedDir', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    await useFileStore.getState().deletePath('ws-1', 'src/nested');
    expect(useFileStore.getState().selectedDir).toBe('src');
  });

  it('deletePath 删除选中目录的祖先时重置 selectedDir 为 "."', async () => {
    // selectedDir 是 src/utils，删除 src（祖先）应重置
    useFileStore.setState({ selectedDir: 'src/utils' });
    await useFileStore.getState().deletePath('ws-1', 'src');
    expect(useFileStore.getState().selectedDir).toBe('.');
  });

  it('deletePath 删除无关目录时不影响 selectedDir', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    await useFileStore.getState().deletePath('ws-1', 'docs');
    expect(useFileStore.getState().selectedDir).toBe('src');
  });

  it('renamePath 重命名选中目录本身时更新 selectedDir', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    await useFileStore.getState().renamePath('ws-1', 'src', 'lib');
    expect(useFileStore.getState().selectedDir).toBe('lib');
  });

  it('renamePath 重命名选中目录的祖先时更新 selectedDir 前缀', async () => {
    // selectedDir 是 src/utils，src 改名为 lib，selectedDir 应变为 lib/utils
    useFileStore.setState({ selectedDir: 'src/utils' });
    await useFileStore.getState().renamePath('ws-1', 'src', 'lib');
    expect(useFileStore.getState().selectedDir).toBe('lib/utils');
  });

  it('renamePath 重命名无关目录时不影响 selectedDir', async () => {
    useFileStore.setState({ selectedDir: 'src' });
    await useFileStore.getState().renamePath('ws-1', 'docs', 'documentation');
    expect(useFileStore.getState().selectedDir).toBe('src');
  });
});

describe('file.store refreshAllCached', () => {
  it('并行刷新所有已缓存目录', async () => {
    // 预置三个已缓存目录
    useFileStore.setState({
      tree: new Map([
        ['.', ROOT_ENTRIES],
        ['src', SUB_ENTRIES],
        ['docs', ROOT_ENTRIES],
      ]),
    });

    await useFileStore.getState().refreshAllCached('ws-1');

    // 每个缓存 key 都被 list 重新拉取
    expect(mockApi.file.list).toHaveBeenCalledTimes(3);
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', '.');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'src');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'docs');
  });

  it('空缓存时不调任何 list', async () => {
    useFileStore.setState({ tree: new Map() });
    await useFileStore.getState().refreshAllCached('ws-1');
    expect(mockApi.file.list).not.toHaveBeenCalled();
  });
});

describe('file.store revealDir（文件夹芯片点击定位，spec §4.4.4）', () => {
  const BACKEND_ENTRIES: DirEntry[] = [{ name: 'erp-order', isDirectory: true, size: 0 }];
  const ERP_ENTRIES: DirEntry[] = [{ name: 'src', isDirectory: true, size: 0 }];
  const SRC_ENTRIES: DirEntry[] = [{ name: 'OrderService.java', isDirectory: false, size: 120 }];

  it('验证目标目录存在、展开全部祖先与自身、仅加载未缓存祖先并设 selectedDir 与清空 selectedFile', async () => {
    // 预置 '.' 与 'backend' 已缓存，验证不重复拉取已缓存祖先；selectedFile 应被清空
    useFileStore.setState({
      workspaceId: 'ws-1',
      selectedFile: 'a.ts',
      selectedDir: '.',
      tree: new Map([
        ['.', ROOT_ENTRIES],
        ['backend', BACKEND_ENTRIES],
      ]),
    });
    mockApi.file.list.mockImplementation(async (_ws: string, dir: string) => {
      if (dir === 'backend/erp-order/src') return SRC_ENTRIES;
      if (dir === 'backend/erp-order') return ERP_ENTRIES;
      return ROOT_ENTRIES;
    });

    await useFileStore.getState().revealDir('ws-1', 'backend/erp-order/src');

    // 验证目标目录 + 唯一未缓存祖先 'backend/erp-order' 被拉取（'.' 与 'backend' 命中缓存跳过）
    expect(mockApi.file.list).toHaveBeenCalledTimes(2);
    expect(mockApi.file.list).toHaveBeenNthCalledWith(1, 'ws-1', 'backend/erp-order/src');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'backend/erp-order');

    const st = useFileStore.getState();
    expect(st.expandedDirs.has('.')).toBe(true);
    expect(st.expandedDirs.has('backend')).toBe(true);
    expect(st.expandedDirs.has('backend/erp-order')).toBe(true);
    expect(st.expandedDirs.has('backend/erp-order/src')).toBe(true);
    expect(st.tree.get('backend/erp-order')).toEqual(ERP_ENTRIES);
    expect(st.tree.get('backend/erp-order/src')).toEqual(SRC_ENTRIES);
    expect(st.selectedDir).toBe('backend/erp-order/src');
    expect(st.selectedFile).toBeNull();
    // 展开态持久化到对应 workspace 专属 key
    const persisted = JSON.parse(localStorage.getItem('fileTree.expanded.ws-1') ?? '[]') as string[];
    expect(persisted).toEqual(
      expect.arrayContaining(['.', 'backend', 'backend/erp-order', 'backend/erp-order/src']),
    );
  });

  it('未初始化 workspace 时自动绑定 workspaceId 并保留展开与选中状态（切到 files 视图时不被 initWorkspace 覆盖）', async () => {
    localStorage.setItem('fileTree.expanded.ws-1', '[".","docs"]');
    mockApi.file.list.mockResolvedValue(SRC_ENTRIES);

    await useFileStore.getState().revealDir('ws-1', 'backend/erp-order/');

    const st = useFileStore.getState();
    expect(st.workspaceId).toBe('ws-1');
    expect(st.selectedDir).toBe('backend/erp-order');
    expect(st.selectedFile).toBeNull();
    expect(st.expandedDirs.has('docs')).toBe(true);
    expect(st.expandedDirs.has('backend')).toBe(true);
    expect(st.expandedDirs.has('backend/erp-order')).toBe(true);

    // 模拟随后 FileTree 挂载调用 initWorkspace('ws-1')：不得重置 selectedDir
    useFileStore.getState().initWorkspace('ws-1');
    expect(useFileStore.getState().selectedDir).toBe('backend/erp-order');
  });

  it('目标目录不存在时 reject，且不污染 expandedDirs / selectedDir / selectedFile 且不拉祖先', async () => {
    const err = new Error('ENOENT');
    mockApi.file.list.mockRejectedValue(err);
    useFileStore.setState({
      workspaceId: 'ws-1',
      expandedDirs: new Set(['.']),
      selectedDir: 'docs',
      selectedFile: 'docs/a.md',
    });

    await expect(
      useFileStore.getState().revealDir('ws-1', 'backend/deleted/src'),
    ).rejects.toBe(err);

    expect(mockApi.file.list).toHaveBeenCalledTimes(1);
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-1', 'backend/deleted/src');
    const st = useFileStore.getState();
    expect([...st.expandedDirs]).toEqual(['.']);
    expect(st.selectedDir).toBe('docs');
    expect(st.selectedFile).toBe('docs/a.md');
  });

  it('空目录路径直接 reject 且不发 IPC', async () => {
    await expect(useFileStore.getState().revealDir('ws-1', '   ')).rejects.toThrow();
    expect(mockApi.file.list).not.toHaveBeenCalled();
  });

  it('ws-old → ws-new 跨工作空间 revealDir：清空旧空间树缓存并加载新空间祖先与展开态', async () => {
    const OLD_ROOT: DirEntry[] = [{ name: 'old-only.ts', isDirectory: false, size: 10 }];
    const OLD_DIR: DirEntry[] = [{ name: 'legacy.ts', isDirectory: false, size: 20 }];
    localStorage.setItem('fileTree.expanded.ws-old', '[".","old-dir"]');
    localStorage.setItem('fileTree.expanded.ws-new', '[".","new-existing"]');
    useFileStore.setState({
      workspaceId: 'ws-old',
      tree: new Map([
        ['.', OLD_ROOT],
        ['old-dir', OLD_DIR],
      ]),
      expandedDirs: new Set(['.', 'old-dir']),
      selectedDir: 'old-dir',
      selectedFile: 'old-dir/legacy.ts',
    });

    mockApi.file.list.mockImplementation(async (ws: string, dir: string) => {
      if (ws === 'ws-new' && dir === 'backend/erp-order') return ERP_ENTRIES;
      if (ws === 'ws-new' && dir === 'backend') return BACKEND_ENTRIES;
      if (ws === 'ws-new' && dir === '.') return ROOT_ENTRIES;
      return [];
    });

    await useFileStore.getState().revealDir('ws-new', 'backend/erp-order');

    // 跨空间视为全部祖先未缓存：目标 + '.' + 'backend' 均须拉取
    expect(mockApi.file.list).toHaveBeenCalledTimes(3);
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-new', 'backend/erp-order');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-new', '.');
    expect(mockApi.file.list).toHaveBeenCalledWith('ws-new', 'backend');

    const st = useFileStore.getState();
    expect(st.workspaceId).toBe('ws-new');
    expect(st.selectedDir).toBe('backend/erp-order');
    expect(st.selectedFile).toBeNull();
    expect(st.tree.has('old-dir')).toBe(false);
    expect(st.tree.get('.')).toEqual(ROOT_ENTRIES);
    expect(st.tree.get('backend')).toEqual(BACKEND_ENTRIES);
    expect(st.tree.get('backend/erp-order')).toEqual(ERP_ENTRIES);
    expect(st.expandedDirs.has('old-dir')).toBe(false);
    expect(st.expandedDirs.has('new-existing')).toBe(true);
    expect(st.expandedDirs.has('backend')).toBe(true);
    expect(st.expandedDirs.has('backend/erp-order')).toBe(true);
    // 旧空间持久化数据未被污染
    expect(localStorage.getItem('fileTree.expanded.ws-old')).toBe('[".","old-dir"]');
  });

  it('revealDir 在途期间发生工作空间切换，不得覆盖新激活工作空间的 tree / expandedDirs / selectedDir', async () => {
    const WS2_ROOT: DirEntry[] = [{ name: 'ws2.ts', isDirectory: false, size: 1 }];
    useFileStore.setState({
      workspaceId: 'ws-1',
      tree: new Map([['.', ROOT_ENTRIES]]),
      expandedDirs: new Set(['.']),
      selectedDir: '.',
      selectedFile: null,
    });

    let resolveTarget!: (entries: DirEntry[]) => void;
    mockApi.file.list.mockImplementationOnce(
      () =>
        new Promise<DirEntry[]>((resolve) => {
          resolveTarget = resolve;
        }),
    );

    const revealPromise = useFileStore.getState().revealDir('ws-1', 'backend/erp-order');

    // 在途期间切到 ws-2 并建立 ws-2 自己的树与选中态
    useFileStore.getState().initWorkspace('ws-2');
    useFileStore.setState({
      tree: new Map([['.', WS2_ROOT]]),
      expandedDirs: new Set(['.', 'ws2-docs']),
      selectedDir: 'ws2-docs',
      selectedFile: null,
    });

    resolveTarget(ERP_ENTRIES);
    await revealPromise;

    // ws-1 的旧 revealDir 必须早退：不拉祖先，也不覆写 ws-2 状态
    expect(mockApi.file.list).toHaveBeenCalledTimes(1);
    const st = useFileStore.getState();
    expect(st.workspaceId).toBe('ws-2');
    expect(st.selectedDir).toBe('ws2-docs');
    expect(st.tree.get('.')).toEqual(WS2_ROOT);
    expect(st.tree.has('backend/erp-order')).toBe(false);
    expect([...st.expandedDirs]).toEqual(['.', 'ws2-docs']);
    expect(localStorage.getItem('fileTree.expanded.ws-1')).toBeNull();
  });

  it('并发 revealDir：较早启动但晚落定的调用不得覆盖较新调用的 selectedDir 与 tree', async () => {
    useFileStore.setState({
      workspaceId: 'ws-1',
      tree: new Map([['.', ROOT_ENTRIES]]),
      expandedDirs: new Set(['.']),
      selectedDir: '.',
    });

    let resolveSlow!: (entries: DirEntry[]) => void;
    mockApi.file.list.mockImplementation((_ws: string, dir: string) => {
      if (dir === 'slow-dir') {
        return new Promise<DirEntry[]>((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(SRC_ENTRIES);
    });

    const slowPromise = useFileStore.getState().revealDir('ws-1', 'slow-dir');
    const fastPromise = useFileStore.getState().revealDir('ws-1', 'fast-dir');

    await fastPromise;
    expect(useFileStore.getState().selectedDir).toBe('fast-dir');

    resolveSlow(BACKEND_ENTRIES);
    await slowPromise;

    const st = useFileStore.getState();
    expect(st.selectedDir).toBe('fast-dir');
    expect(st.tree.has('slow-dir')).toBe(false);
  });
});
