// electron/tests/files/ipc.handlers.test.ts
//
// 验证 file:read / file:write / file:list 三个 IPC handler 的委托与错误传播。
// 通过 vi.mock 解耦 ipcMain / logger / WorkspaceFS / getWorkspace。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// vi.mock 会被提升到所有 import 之前；所有被工厂引用的 mock helper 必须用
// vi.hoisted 提前声明，否则会触发 TDZ 错误。
const {
  ipcHandlers,
  mockReadFile,
  mockStatSize,
  mockWriteFile,
  mockListDir,
  mockCreateFile,
  mockCreateDir,
  mockDeletePath,
  mockRename,
  mockSearchNames,
  mockAssertInWorkspace,
  mockShowItemInFolder,
  mockOpenPath,
  mockGetAllWindows,
  mockIndexSearchNames,
  mockNotifyMutated,
  mockOnIndexReady,
  getWorkspaceMock,
} = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  return {
    ipcHandlers,
    mockReadFile: vi.fn(),
    mockStatSize: vi.fn(),
    mockWriteFile: vi.fn(),
    mockListDir: vi.fn(),
    mockCreateFile: vi.fn(),
    mockCreateDir: vi.fn(),
    mockDeletePath: vi.fn(),
    mockRename: vi.fn(),
    mockSearchNames: vi.fn(),
    mockAssertInWorkspace: vi.fn(),
    mockShowItemInFolder: vi.fn(),
    mockOpenPath: vi.fn(),
    mockGetAllWindows: vi.fn(),
    mockIndexSearchNames: vi.fn(),
    mockNotifyMutated: vi.fn(),
    mockOnIndexReady: vi.fn(),
    getWorkspaceMock: vi.fn(),
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, fn);
    },
  },
  BrowserWindow: {
    getAllWindows: mockGetAllWindows,
  },
  // shell 边界 mock：只记录调用，不真开 Finder（openPath 失败语义=返回非空串）
  shell: {
    showItemInFolder: mockShowItemInFolder,
    openPath: mockOpenPath,
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../src/main/files/workspace-fs', () => ({
  WorkspaceFS: vi.fn().mockImplementation(() => ({
    readFile: mockReadFile,
    statSize: mockStatSize,
    writeFile: mockWriteFile,
    listDir: mockListDir,
    createFile: mockCreateFile,
    createDir: mockCreateDir,
    deletePath: mockDeletePath,
    rename: mockRename,
    searchNames: mockSearchNames,
    assertInWorkspace: mockAssertInWorkspace,
  })),
}));

vi.mock('../../src/main/files/index/file-index-manager', () => ({
  getFileIndexManager: () => ({
    searchNames: mockIndexSearchNames,
    notifyMutated: mockNotifyMutated,
    onIndexReady: mockOnIndexReady,
  }),
}));

vi.mock('../../src/main/workspace/crud', () => ({
  getWorkspace: getWorkspaceMock,
}));

import {
  registerFileHandlers,
  __resetFsCacheForTest,
  EDITOR_PREVIEW_MAX_BYTES,
  IMAGE_EXTENSIONS,
  IMAGE_PREVIEW_MAX_BYTES,
} from '../../src/main/files/ipc.handlers';

const tmpRoot = path.join(os.tmpdir(), `ap-file-ipc-test-${Date.now()}`);
const indexReadyListeners = new Set<(workspaceId: string) => void>();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  ipcHandlers.clear();
  indexReadyListeners.clear();
  mockReadFile.mockReset();
  mockStatSize.mockReset();
  mockStatSize.mockResolvedValue(0);
  mockWriteFile.mockReset();
  mockListDir.mockReset();
  mockCreateFile.mockReset();
  mockCreateDir.mockReset();
  mockDeletePath.mockReset();
  mockRename.mockReset();
  mockSearchNames.mockReset();
  mockAssertInWorkspace.mockReset();
  mockShowItemInFolder.mockReset();
  mockOpenPath.mockReset();
  mockGetAllWindows.mockReset();
  mockGetAllWindows.mockReturnValue([]);
  mockIndexSearchNames.mockReset();
  mockNotifyMutated.mockReset();
  mockOnIndexReady.mockReset();
  mockOnIndexReady.mockImplementation((listener: (workspaceId: string) => void) => {
    indexReadyListeners.add(listener);
    return () => {
      indexReadyListeners.delete(listener);
    };
  });
  getWorkspaceMock.mockReset();
  __resetFsCacheForTest();
  registerFileHandlers();
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function fakeWorkspace(id: string, directoryPath: string) {
  return { id, directoryPath };
}

describe('files/ipc.handlers', () => {
  it('注册 file:read / file:write / file:list 三个通道', () => {
    expect(ipcHandlers.has('file:read')).toBe(true);
    expect(ipcHandlers.has('file:write')).toBe(true);
    expect(ipcHandlers.has('file:list')).toBe(true);
  });

  it('file:read 返回 utf-8 字符串', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockReadFile.mockResolvedValue(Buffer.from('hello 你好', 'utf-8'));

    const handler = ipcHandlers.get('file:read');
    if (!handler) throw new Error('file:read 未注册');
    const result = await handler({}, 'ws-1', 'note.md');

    expect(result).toBe('hello 你好');
    expect(mockReadFile).toHaveBeenCalledWith('note.md');
  });

  it('file:write 把内容写入对应 workspace 的文件', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockWriteFile.mockResolvedValue(undefined);

    const handler = ipcHandlers.get('file:write');
    if (!handler) throw new Error('file:write 未注册');
    await handler({}, 'ws-1', 'note.md', '你好');

    expect(mockWriteFile).toHaveBeenCalledWith('note.md', '你好');
  });

  it('file:list 返回目录条目数组', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    const entries = [{ name: 'a.md', isDirectory: false, size: 5 }];
    mockListDir.mockResolvedValue(entries);

    const handler = ipcHandlers.get('file:list');
    if (!handler) throw new Error('file:list 未注册');
    const result = await handler({}, 'ws-1', '.');

    expect(result).toBe(entries);
    expect(mockListDir).toHaveBeenCalledWith('.');
  });

  it('workspace 不存在时 file:read 抛出明确错误', async () => {
    getWorkspaceMock.mockReturnValue(null);

    const handler = ipcHandlers.get('file:read');
    if (!handler) throw new Error('file:read 未注册');
    await expect(handler({}, 'missing', 'note.md')).rejects.toThrow(/Workspace 不存在/);
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('file:write 复用缓存的 WorkspaceFS 实例（同一 workspace 多次写入只构造一次）', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockWriteFile.mockResolvedValue(undefined);

    const handler = ipcHandlers.get('file:write');
    if (!handler) throw new Error('file:write 未注册');
    await handler({}, 'ws-1', 'a.md', 'A');
    await handler({}, 'ws-1', 'b.md', 'B');

    expect(getWorkspaceMock).toHaveBeenCalledTimes(1);
  });
});

describe('files/ipc.handlers file:searchNames', () => {
  it('注册 file:searchNames 通道', () => {
    expect(ipcHandlers.has('file:searchNames')).toBe(true);
  });

  it('委托 FileIndexManager.searchNames 并透传可选 opts，返回完整搜索结果', async () => {
    const wsDir = path.join(tmpRoot, 'ws-1');
    const ws = fakeWorkspace('ws-1', wsDir);
    getWorkspaceMock.mockReturnValue(ws);
    const expected = {
      hits: [{ path: 'src/foo.ts', isDirectory: false }],
      truncated: false,
      totalMatched: 12,
      indexing: true,
    };
    mockIndexSearchNames.mockResolvedValue(expected);
    const opts = {
      limit: 50,
      channel: 'mention',
      dirPrefix: 'src',
      rootOnly: false,
    };
    const handler = ipcHandlers.get('file:searchNames')!;
    const result = (await handler(undefined, 'ws-1', 'foo', opts)) as unknown;

    expect(mockIndexSearchNames).toHaveBeenCalledWith('ws-1', wsDir, 'foo', opts);
    expect(mockSearchNames).not.toHaveBeenCalled();
    expect(result).toEqual(expected);
  });

  it('兼容既有两参调用（省略 opts）：透传 undefined 给 FileIndexManager.searchNames', async () => {
    const wsDir = path.join(tmpRoot, 'ws-1');
    const ws = fakeWorkspace('ws-1', wsDir);
    getWorkspaceMock.mockReturnValue(ws);
    mockIndexSearchNames.mockResolvedValue({
      hits: [{ path: 'src/foo.ts', isDirectory: false }],
      truncated: true,
    });
    const handler = ipcHandlers.get('file:searchNames')!;
    const result = (await handler(undefined, 'ws-1', 'foo')) as unknown;

    expect(mockIndexSearchNames).toHaveBeenCalledWith('ws-1', wsDir, 'foo', undefined);
    // 契约形状（2026-11-11 方案 C）：截断标记必须原样到达 renderer
    expect(result).toEqual({
      hits: [{ path: 'src/foo.ts', isDirectory: false }],
      truncated: true,
    });
  });

  it('workspace 不存在时沿既有文案抛错且不调用 FileIndexManager.searchNames', async () => {
    getWorkspaceMock.mockReturnValue(null);
    const handler = ipcHandlers.get('file:searchNames')!;
    await expect(handler(undefined, 'missing-ws', 'foo')).rejects.toThrow(
      'Workspace 不存在: missing-ws',
    );
    expect(mockIndexSearchNames).not.toHaveBeenCalled();
  });

  it('FileIndexManager.searchNames 抛错时错误沿 IPC 传播（reject）', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockIndexSearchNames.mockRejectedValue(new Error('boom'));
    const handler = ipcHandlers.get('file:searchNames')!;
    await expect(handler(undefined, 'ws-1', 'x')).rejects.toThrow('boom');
  });
});

describe('files/ipc.handlers 写操作通知与 file:indexReady 广播', () => {
  it('file:create（文件与目录）成功后触发 notifyMutated([filePath])', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockCreateFile.mockResolvedValue(undefined);
    mockCreateDir.mockResolvedValue(undefined);

    const handler = ipcHandlers.get('file:create')!;
    await handler({}, 'ws-1', 'src/new-file.ts', 'file');
    expect(mockCreateFile).toHaveBeenCalledWith('src/new-file.ts');
    expect(mockNotifyMutated).toHaveBeenCalledWith('ws-1', ['src/new-file.ts']);

    mockNotifyMutated.mockClear();
    await handler({}, 'ws-1', 'src/new-dir', 'dir');
    expect(mockCreateDir).toHaveBeenCalledWith('src/new-dir');
    expect(mockNotifyMutated).toHaveBeenCalledWith('ws-1', ['src/new-dir']);
  });

  it('file:create 失败时不触发 notifyMutated', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockCreateFile.mockRejectedValue(new Error('disk full'));

    const handler = ipcHandlers.get('file:create')!;
    await expect(handler({}, 'ws-1', 'src/fail.ts', 'file')).rejects.toThrow('disk full');
    expect(mockNotifyMutated).not.toHaveBeenCalled();
  });

  it('file:delete 成功后触发 notifyMutated([filePath])，失败时不触发', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockDeletePath.mockResolvedValue(undefined);

    const handler = ipcHandlers.get('file:delete')!;
    await handler({}, 'ws-1', 'src/old.ts');
    expect(mockDeletePath).toHaveBeenCalledWith('src/old.ts');
    expect(mockNotifyMutated).toHaveBeenCalledWith('ws-1', ['src/old.ts']);

    mockNotifyMutated.mockClear();
    mockDeletePath.mockRejectedValue(new Error('eacces'));
    await expect(handler({}, 'ws-1', 'src/locked.ts')).rejects.toThrow('eacces');
    expect(mockNotifyMutated).not.toHaveBeenCalled();
  });

  it('file:rename 成功后触发 notifyMutated([srcPath, dstPath])，失败时不触发', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockRename.mockResolvedValue(undefined);

    const handler = ipcHandlers.get('file:rename')!;
    await handler({}, 'ws-1', 'src/a.ts', 'src/b.ts');
    expect(mockRename).toHaveBeenCalledWith('src/a.ts', 'src/b.ts');
    expect(mockNotifyMutated).toHaveBeenCalledWith('ws-1', ['src/a.ts', 'src/b.ts']);

    mockNotifyMutated.mockClear();
    mockRename.mockRejectedValue(new Error('exists'));
    await expect(handler({}, 'ws-1', 'src/a.ts', 'src/c.ts')).rejects.toThrow('exists');
    expect(mockNotifyMutated).not.toHaveBeenCalled();
  });

  it('onIndexReady 触发时向所有存活窗口广播 file:indexReady（跳过已销毁窗口）', () => {
    expect(mockOnIndexReady).toHaveBeenCalledTimes(1);
    expect(indexReadyListeners.size).toBe(1);

    const aliveSendA = vi.fn();
    const aliveSendB = vi.fn();
    const destroyedWinSend = vi.fn();
    const destroyedWcSend = vi.fn();

    mockGetAllWindows.mockReturnValue([
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: aliveSendA },
      },
      {
        isDestroyed: () => true,
        webContents: { isDestroyed: () => false, send: destroyedWinSend },
      },
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => true, send: destroyedWcSend },
      },
      {
        isDestroyed: () => false,
        webContents: { isDestroyed: () => false, send: aliveSendB },
      },
    ]);

    for (const listener of indexReadyListeners) {
      listener('ws-ready-1');
    }

    expect(aliveSendA).toHaveBeenCalledWith('file:indexReady', { workspaceId: 'ws-ready-1' });
    expect(aliveSendB).toHaveBeenCalledWith('file:indexReady', { workspaceId: 'ws-ready-1' });
    expect(destroyedWinSend).not.toHaveBeenCalled();
    expect(destroyedWcSend).not.toHaveBeenCalled();
  });

  it('重复调用 registerFileHandlers 时替换旧 onIndexReady 订阅（不重复广播）', () => {
    const send = vi.fn();
    mockGetAllWindows.mockReturnValue([
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } },
    ]);

    registerFileHandlers();
    expect(indexReadyListeners.size).toBe(1);

    for (const listener of indexReadyListeners) {
      listener('ws-dedup');
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('file:indexReady', { workspaceId: 'ws-dedup' });
  });

  it('三端 IPC 契约锁：types.d.ts、preload、main 对齐 file:searchNames 第 3 参与 file:indexReady', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const typesSrc = fs.readFileSync(path.join(repoRoot, 'renderer/src/ipc/types.d.ts'), 'utf-8');
    const preloadSrc = fs.readFileSync(path.join(repoRoot, 'electron/src/preload/index.ts'), 'utf-8');
    const mainSrc = fs.readFileSync(
      path.join(repoRoot, 'electron/src/main/files/ipc.handlers.ts'),
      'utf-8',
    );

    expect(typesSrc).toContain('export interface FileSearchOptions');
    expect(typesSrc).toMatch(/searchNames\([^)]*opts\?:\s*FileSearchOptions/);
    expect(typesSrc).toMatch(/onIndexReady\(callback:\s*\(e:\s*\{\s*workspaceId:\s*string\s*\}\)\s*=>\s*void\):\s*\(\)\s*=>\s*void/);
    expect(typesSrc).toMatch(/totalMatched\?:\s*number/);
    expect(typesSrc).toMatch(/indexing\?:\s*boolean/);

    expect(preloadSrc).toMatch(/searchNames:\s*\([^)]*opts[^)]*\)/);
    expect(preloadSrc).toContain("'file:indexReady'");
    expect(preloadSrc).toContain('onIndexReady:');

    expect(mainSrc).toContain("'file:indexReady'");
    expect(mainSrc).toContain('getFileIndexManager()');
  });
});

describe('files/ipc.handlers 文件区功能优化通道（absolutePath / reveal / 外部打开 / readForEditor）', () => {
  it('注册四个新通道', () => {
    expect(ipcHandlers.has('file:absolutePath')).toBe(true);
    expect(ipcHandlers.has('file:revealInFolder')).toBe(true);
    expect(ipcHandlers.has('file:openWithDefaultApp')).toBe(true);
    expect(ipcHandlers.has('file:readForEditor')).toBe(true);
  });

  it('file:absolutePath 返回 assertInWorkspace 产物', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockReturnValue('/abs/ws-1/src/foo.ts');

    const handler = ipcHandlers.get('file:absolutePath')!;
    const result = await handler({}, 'ws-1', 'src/foo.ts');

    expect(mockAssertInWorkspace).toHaveBeenCalledWith('src/foo.ts');
    expect(result).toBe('/abs/ws-1/src/foo.ts');
  });

  it('file:absolutePath 沙箱校验失败（越界）时错误沿 IPC 传播', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockImplementation(() => {
      throw new Error('路径越界: ../evil 不在 workspace 内');
    });

    const handler = ipcHandlers.get('file:absolutePath')!;
    await expect(handler({}, 'ws-1', '../evil')).rejects.toThrow(/路径越界/);
  });

  it('file:revealInFolder 沙箱校验后调 shell.showItemInFolder 并返回 {ok:true}', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockReturnValue('/abs/ws-1/src/foo.ts');

    const handler = ipcHandlers.get('file:revealInFolder')!;
    const result = await handler({}, 'ws-1', 'src/foo.ts');

    expect(mockShowItemInFolder).toHaveBeenCalledWith('/abs/ws-1/src/foo.ts');
    expect(result).toEqual({ ok: true });
  });

  it('file:revealInFolder 校验失败时不触达 shell', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockImplementation(() => {
      throw new Error('符号链接逃逸: x');
    });

    const handler = ipcHandlers.get('file:revealInFolder')!;
    await expect(handler({}, 'ws-1', 'x')).rejects.toThrow(/符号链接逃逸/);
    expect(mockShowItemInFolder).not.toHaveBeenCalled();
  });

  it('file:openWithDefaultApp 成功（openPath 返回空串）→ {ok:true}', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockReturnValue('/abs/ws-1/a.png');
    mockOpenPath.mockResolvedValue('');

    const handler = ipcHandlers.get('file:openWithDefaultApp')!;
    const result = await handler({}, 'ws-1', 'a.png');

    expect(mockOpenPath).toHaveBeenCalledWith('/abs/ws-1/a.png');
    expect(result).toEqual({ ok: true });
  });

  it('file:openWithDefaultApp openPath 返回非空错误串 → 抛错（不静默吞失败）', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockAssertInWorkspace.mockReturnValue('/abs/ws-1/a.png');
    mockOpenPath.mockResolvedValue('no application knows how to open it');

    const handler = ipcHandlers.get('file:openWithDefaultApp')!;
    await expect(handler({}, 'ws-1', 'a.png')).rejects.toThrow(/外部应用打开失败/);
  });

  it('file:readForEditor 文本文件（含多字节中文）→ {kind:"text", content}', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockReadFile.mockResolvedValue(Buffer.from('hello 你好\n', 'utf-8'));

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', 'note.md');

    expect(mockReadFile).toHaveBeenCalledWith('note.md');
    expect(result).toEqual({ kind: 'text', content: 'hello 你好\n' });
  });

  it('file:readForEditor 二进制文件（PNG 魔数，utf-8 round-trip 失败）→ {kind:"binary"}', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockReadFile.mockResolvedValue(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', 'logo.bin');

    expect(result).toEqual({ kind: 'binary' });
  });

  it('file:readForEditor 图片（.png）→ {kind:"image", size} 且不读内容', async () => {
    getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
    mockStatSize.mockResolvedValue(4096);

    const handler = ipcHandlers.get('file:readForEditor')!;
    const r = await handler({}, 'ws-1', 'assets/海报.PNG');

    expect(r).toEqual({ kind: 'image', size: 4096 });
    expect(mockStatSize).toHaveBeenCalledWith('assets/海报.PNG');
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('file:readForEditor 图片超 20 MiB → {kind:"tooLarge", size} 且不读内容', async () => {
    getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
    mockStatSize.mockResolvedValue(IMAGE_PREVIEW_MAX_BYTES + 1);

    const handler = ipcHandlers.get('file:readForEditor')!;
    const r = await handler({}, 'ws-1', 'big.jpg');

    expect(r).toEqual({ kind: 'tooLarge', size: IMAGE_PREVIEW_MAX_BYTES + 1 });
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('file:readForEditor 图片恰好等于 20 MiB → 仍返回 image（阈值「超过」才拦）', async () => {
    getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
    mockStatSize.mockResolvedValue(IMAGE_PREVIEW_MAX_BYTES);

    const handler = ipcHandlers.get('file:readForEditor')!;
    const r = await handler({}, 'ws-1', 'edge.webp');

    expect(r).toEqual({ kind: 'image', size: IMAGE_PREVIEW_MAX_BYTES });
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('file:readForEditor 非图片扩展名的二进制仍 binary；svg 仍 text', async () => {
    getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
    const handler = ipcHandlers.get('file:readForEditor')!;

    mockReadFile.mockResolvedValueOnce(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]),
    );
    expect(await handler({}, 'ws-1', 'logo.bin')).toEqual({ kind: 'binary' });

    mockReadFile.mockResolvedValueOnce(Buffer.from('<svg/>', 'utf-8'));
    expect(await handler({}, 'ws-1', 'icon.svg')).toEqual({ kind: 'text', content: '<svg/>' });
    expect(mockReadFile).toHaveBeenCalledTimes(2);
  });

  it('file:readForEditor 点开头隐藏文件不算扩展名（.png 不走图片分支）', async () => {
    getWorkspaceMock.mockReturnValue(fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1')));
    mockReadFile.mockResolvedValue(Buffer.from('plain', 'utf-8'));

    const handler = ipcHandlers.get('file:readForEditor')!;
    expect(await handler({}, 'ws-1', '.png')).toEqual({ kind: 'text', content: 'plain' });
    expect(mockReadFile).toHaveBeenCalledWith('.png');
  });

  it('导出图片扩展名集合与预览上限常量（与 renderer preview-kind 契约单源）', () => {
    expect(IMAGE_EXTENSIONS).toEqual([
      'png',
      'jpg',
      'jpeg',
      'gif',
      'webp',
      'bmp',
      'ico',
      'avif',
    ]);
    expect(IMAGE_PREVIEW_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  it('file:readForEditor 超过预览上限 → {kind:"tooLarge", size} 且不读内容', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    const bigSize = 28 * 1024 * 1024;
    mockStatSize.mockResolvedValue(bigSize);

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', '深圳二院最终稿 250-160.pdf');

    expect(result).toEqual({ kind: 'tooLarge', size: bigSize });
    // 核心性能契约：超大文件绝不进入整读 + utf-8 round-trip
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it('file:readForEditor 恰好等于上限 → 仍按文本返回（阈值「超过」才拦）', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockStatSize.mockResolvedValue(EDITOR_PREVIEW_MAX_BYTES);
    mockReadFile.mockResolvedValue(Buffer.from('tiny', 'utf-8'));

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', 'edge.txt');

    expect(mockReadFile).toHaveBeenCalledWith('edge.txt');
    expect(result).toEqual({ kind: 'text', content: 'tiny' });
  });

  it('file:readForEditor stat 后被撑大（stat/read 竞态）→ 以实读长度复核为 tooLarge', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockStatSize.mockResolvedValue(1024);
    const grown = Buffer.alloc(EDITOR_PREVIEW_MAX_BYTES + 1, 0x61);
    mockReadFile.mockResolvedValue(grown);

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', 'growing.log');

    expect(result).toEqual({ kind: 'tooLarge', size: grown.length });
  });

  it('file:readForEditor 空文件 → {kind:"text", content:""}（空文件可正常编辑）', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    mockReadFile.mockResolvedValue(Buffer.alloc(0));

    const handler = ipcHandlers.get('file:readForEditor')!;
    const result = await handler({}, 'ws-1', 'empty.txt');

    expect(result).toEqual({ kind: 'text', content: '' });
  });

  it('file:readForEditor 读侧沙箱拒绝（.git 保护）→ 错误沿 IPC 传播', async () => {
    const ws = fakeWorkspace('ws-1', path.join(tmpRoot, 'ws-1'));
    getWorkspaceMock.mockReturnValue(ws);
    // 真实链路中 .git 拒绝发生在 WorkspaceFS.readFile 内部；本层 WorkspaceFS 为
    // mock，用 readFile reject 仿真该错误形状（assertInWorkspace 自身由
    // workspace-fs.test.ts 覆盖）
    mockReadFile.mockRejectedValue(new Error('禁止操作 .git 目录: .git/config'));

    const handler = ipcHandlers.get('file:readForEditor')!;
    await expect(handler({}, 'ws-1', '.git/config')).rejects.toThrow(/禁止操作/);
  });
});
