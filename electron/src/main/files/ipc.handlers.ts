// electron/src/main/files/ipc.handlers.ts
//
// 文件读写 IPC handlers — 把 T5 的 WorkspaceFS 包装成 `file:read` /
// `file:write` / `file:list` 三个 IPC 通道。每个 workspace 缓存一份
// WorkspaceFS 实例，避免每次 IPC 调用都重建。
import { BrowserWindow, ipcMain, shell } from 'electron';
import { logger } from '../logger';
import { WorkspaceFS } from './workspace-fs';
import { getWorkspace } from '../workspace/crud';
import { getFileIndexManager } from './index/file-index-manager';
import type { FileIndexSearchOptions } from './index/file-index-protocol';

/** 工作空间首次全量文件索引就绪广播通道（与 preload onIndexReady 对齐，spec 2026-12-13 §4.2.5） */
export const FILE_INDEX_READY_CHANNEL = 'file:indexReady';

/**
 * file:readForEditor 返回形状（与 renderer types.d.ts 的 EditorFileContent
 * 跨进程独立定义、仅结构对齐——本仓既有约定，如 JournalEntryView / GroupRow）。
 * tooLarge：超过预览上限的文件不读内容，UI 转占位卡 + 外部应用打开；
 * image：图片文件（未读内容，仅带大小），UI 转图片预览。
 */
export type EditorFileContent =
  | { kind: 'text'; content: string }
  | { kind: 'binary' }
  | { kind: 'tooLarge'; size: number }
  | { kind: 'image'; size: number };

/** 编辑器预览大小上限：超过即不读内容。整读 + utf-8 round-trip 是主进程同步
 *  全量运算，超大 PDF/压缩包会让事件循环阻塞数秒（真机实测点开即卡死）。 */
export const EDITOR_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/** 图片预览扩展名集合（小写、不含点）。与 renderer/src/lib/preview-kind.ts
 *  的图片扩展集同值（契约测试比对）——主进程按它分流，不读图片内容。 */
export const IMAGE_EXTENSIONS: readonly string[] = [
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
];

/** 图片预览大小上限：超过即转 tooLarge 占位卡（不读内容）。 */
export const IMAGE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

/** 取路径最后一段的扩展名（小写）；无扩展名或点开头的隐藏文件返回 null。 */
function imageExtensionOf(filePath: string): string | null {
  const base = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return base.slice(dot + 1).toLowerCase();
}

/** 缓存每个 workspace 的 WorkspaceFS 实例。 */
export const fsCache = new Map<string, WorkspaceFS>();

/** 当前挂接在 FileIndexManager.onIndexReady 上的退订句柄（避免测试多次注册叠加重复广播） */
let unsubscribeIndexReady: (() => void) | null = null;

function broadcastFileIndexReady(workspaceId: string): void {
  if (typeof BrowserWindow?.getAllWindows !== 'function') return;
  for (const win of BrowserWindow.getAllWindows()) {
    if (typeof win.isDestroyed === 'function' && win.isDestroyed()) continue;
    if (typeof win.webContents?.isDestroyed === 'function' && win.webContents.isDestroyed()) {
      continue;
    }
    win.webContents?.send(FILE_INDEX_READY_CHANNEL, { workspaceId });
  }
}

export function getWorkspaceFs(workspaceId: string): WorkspaceFS {
  const cached = fsCache.get(workspaceId);
  if (cached) return cached;

  const ws = getWorkspace(workspaceId);
  if (!ws) throw new Error(`Workspace 不存在: ${workspaceId}`);

  const wsFs = new WorkspaceFS(ws.directoryPath);
  fsCache.set(workspaceId, wsFs);
  return wsFs;
}

/** 仅供测试使用：在每个用例前清空缓存并退订索引就绪广播，避免跨用例污染。 */
export function __resetFsCacheForTest(): void {
  fsCache.clear();
  unsubscribeIndexReady?.();
  unsubscribeIndexReady = null;
}

/** 注册 file:* IPC handlers。重复注册会被 Electron 拒绝，故仅调用一次。 */
export function registerFileHandlers(): void {
  ipcMain.handle('file:read', async (_evt, workspaceId: string, filePath: string) => {
    const wsFs = getWorkspaceFs(workspaceId);
    const buf = await wsFs.readFile(filePath);
    return buf.toString('utf-8');
  });

  ipcMain.handle(
    'file:write',
    async (_evt, workspaceId: string, filePath: string, content: string) => {
      const wsFs = getWorkspaceFs(workspaceId);
      await wsFs.writeFile(filePath, content);
      logger.info('文件已写入', { workspaceId, filePath });
    },
  );

  ipcMain.handle('file:list', async (_evt, workspaceId: string, dirPath: string) => {
    const wsFs = getWorkspaceFs(workspaceId);
    return wsFs.listDir(dirPath);
  });

  // 新建文件（type='file'）或目录（type='dir'）
  ipcMain.handle(
    'file:create',
    async (_evt, workspaceId: string, filePath: string, type: 'file' | 'dir') => {
      const wsFs = getWorkspaceFs(workspaceId);
      if (type === 'dir') {
        await wsFs.createDir(filePath);
      } else {
        await wsFs.createFile(filePath);
      }
      getFileIndexManager().notifyMutated(workspaceId, [filePath]);
      logger.info('已创建', { workspaceId, filePath, type });
    },
  );

  // 删除文件或目录（递归）
  ipcMain.handle('file:delete', async (_evt, workspaceId: string, filePath: string) => {
    const wsFs = getWorkspaceFs(workspaceId);
    await wsFs.deletePath(filePath);
    getFileIndexManager().notifyMutated(workspaceId, [filePath]);
    logger.info('已删除', { workspaceId, filePath });
  });

  // 重命名/移动（src→dst 全路径）
  ipcMain.handle(
    'file:rename',
    async (_evt, workspaceId: string, srcPath: string, dstPath: string) => {
      const wsFs = getWorkspaceFs(workspaceId);
      await wsFs.rename(srcPath, dstPath);
      getFileIndexManager().notifyMutated(workspaceId, [srcPath, dstPath]);
      logger.info('已重命名/移动', { workspaceId, srcPath, dstPath });
    },
  );

  // 文件名模糊检索（侧边栏搜索 / 会话快捷引用，spec 2026-12-13 §4.2.5）：
  // 先核验 workspace 存在（沿既有文案抛错），再委托后台 FileIndexManager（降级走并发 BFS）；
  // 第 3 参 opts 可选，兼容既有两参调用方。
  ipcMain.handle(
    'file:searchNames',
    async (
      _evt,
      workspaceId: string,
      query: string,
      opts?: FileIndexSearchOptions,
    ) => {
      const ws = getWorkspace(workspaceId);
      if (!ws) throw new Error(`Workspace 不存在: ${workspaceId}`);
      return getFileIndexManager().searchNames(workspaceId, ws.directoryPath, query, opts);
    },
  );

  // 订阅后台索引首次全量就绪事件，向所有存活渲染窗口广播 file:indexReady
  // （仅在 IPC 层引用 BrowserWindow，严禁让 file-index-manager.ts 直接依赖 electron）
  unsubscribeIndexReady?.();
  const unsub = getFileIndexManager().onIndexReady((workspaceId) => {
    broadcastFileIndexReady(workspaceId);
  });
  unsubscribeIndexReady = typeof unsub === 'function' ? unsub : null;

  // ── 文件区功能优化（2026-10-11）───────────────────────────────────────
  // 以下四个通道全部先经 WorkspaceFS.assertInWorkspace 沙箱校验（越界 /
  // 符号链接逃逸 / .git 保护全部生效）再触达 OS shell 或返回路径。

  // 相对路径 → OS 绝对路径（renderer「复制路径」用；校验失败直接抛错）
  ipcMain.handle('file:absolutePath', async (_evt, workspaceId: string, filePath: string) => {
    const wsFs = getWorkspaceFs(workspaceId);
    return wsFs.assertInWorkspace(filePath);
  });

  // 在系统文件管理器中显示该文件/目录（在其所在目录内选中；文件与目录通用）
  ipcMain.handle('file:revealInFolder', async (_evt, workspaceId: string, filePath: string) => {
    const wsFs = getWorkspaceFs(workspaceId);
    const abs = wsFs.assertInWorkspace(filePath);
    shell.showItemInFolder(abs);
    return { ok: true };
  });

  // 用系统默认应用打开（编辑器无法呈现的二进制文件的外部打开入口）。
  // shell.openPath 失败语义是返回非空错误字符串（而非 reject），与
  // workspace:openDirectory 一致转为抛错让 renderer 提示。
  ipcMain.handle(
    'file:openWithDefaultApp',
    async (_evt, workspaceId: string, filePath: string) => {
      const wsFs = getWorkspaceFs(workspaceId);
      const abs = wsFs.assertInWorkspace(filePath);
      const errMessage = await shell.openPath(abs);
      if (errMessage !== '') throw new Error(`外部应用打开失败: ${errMessage}`);
      return { ok: true };
    },
  );

  // 编辑器读取通道：文本返回内容；二进制返回 kind='binary'（UI 转外部应用打开）。
  // 检测与 journal ipc.handlers 的 readTextCapped 同法：utf-8 解码再编码与
  // 原字节不一致即二进制。不改 file:read 契约（MessageBubble 等既有消费者零影响）。
  // 大小闸门在读取之前：stat 一次即可挡住超大文件（阻塞源是读取后的全量
  // decode/re-encode，不是读盘本身）。
  ipcMain.handle(
    'file:readForEditor',
    async (_evt, workspaceId: string, filePath: string): Promise<EditorFileContent> => {
      const wsFs = getWorkspaceFs(workspaceId);

      // 图片先判：命中图片扩展名只取大小（不读内容、不做 utf-8 往返），
      // 上限 20 MiB 超过转 tooLarge；其余扩展名逐字走下方文本路径。
      const ext = imageExtensionOf(filePath);
      if (ext !== null && IMAGE_EXTENSIONS.includes(ext)) {
        const imageSize = await wsFs.statSize(filePath);
        return imageSize > IMAGE_PREVIEW_MAX_BYTES
          ? { kind: 'tooLarge', size: imageSize }
          : { kind: 'image', size: imageSize };
      }

      const size = await wsFs.statSize(filePath);
      if (size > EDITOR_PREVIEW_MAX_BYTES) return { kind: 'tooLarge', size };

      const buf = await wsFs.readFile(filePath);
      // stat 与 read 之间文件可能增长：以实际读到的长度复核，避免把超限内容塞给编辑器
      if (buf.length > EDITOR_PREVIEW_MAX_BYTES) return { kind: 'tooLarge', size: buf.length };

      const text = buf.toString('utf-8');
      if (!Buffer.from(text, 'utf-8').equals(buf)) {
        return { kind: 'binary' };
      }
      return { kind: 'text', content: text };
    },
  );

  logger.info('File IPC handlers 已注册');
}
