// electron/src/main/files/index/file-index-worker.ts
//
// 后台工作空间文件索引子进程入口（spec §4.2.1 / §4.2.4 & 附录 A R3）。
//
// 约束：
// - 由 FileIndexManager 通过 `child_process.fork`（`ELECTRON_RUN_AS_NODE=1`）启动，
//   本模块及其全部静态可达依赖图严禁引入 `electron` 与主进程 `logger`。
// - 严格遵守 `process.send(...)` 方法调用形式（严禁解构 `process.send`，2.0.0 P0-1 教训）。
// - 打包门禁 G4 干载守卫：`FILE_INDEX_WORKER_DRY_LOAD=1` 时仅完成模块加载校验，
//   不挂 `process.on('message')`、不发 `worker-ready`、不阻塞事件循环退出。

import path from 'node:path';
import { handleFileIoResp, requestFileIoRead } from '../file-io/file-io-bridge';
import type { EffectiveFileIoMode } from '../file-io/types';
import {
  FILE_INDEX_FILE_IO_MODE_ENV,
  FILE_INDEX_WORKER_DRY_LOAD_ENV,
  type HostToWorkerMessage,
  type WorkerListManifestMsg,
  type WorkerSearchMsg,
  type WorkerToHostMessage,
} from './file-index-protocol';
import {
  WATCH_REBUILD_THRESHOLD,
  WorkspaceFileIndex,
  type WorkspaceFileIndexOptions,
} from './workspace-file-index';

/** 搜索 / 目录清单等待前序小批量 `notifyMutated` 落盘核验的上限（毫秒） */
const SMALL_MUTATION_WAIT_CAP_MS = 200;

interface WorkerWorkspaceEntry {
  workspaceId: string;
  rootDir: string;
  index: WorkspaceFileIndex;
  initialScanPromise: Promise<void>;
  /** 小批量即时写变更的串行等待链（确保紧随 `notifyMutated` 后的搜索立刻可见） */
  pendingNotifyChain: Promise<void>;
  /** 首次扫描/重建过程中是否已观察到密文 `.gitignore` 被跳过（补齐扫描未提交前的窗口） */
  sawEncryptedSkip: boolean;
}

export interface FileIndexWorkerDeps {
  initialFileIoMode?: EffectiveFileIoMode;
  send?: (msg: WorkerToHostMessage) => void;
  readFileViaBridge?: (absPath: string) => Promise<Buffer>;
  createIndex?: (rootDir: string, opts: WorkspaceFileIndexOptions) => WorkspaceFileIndex;
  writeWarn?: (message: string, meta?: Record<string, unknown>) => void;
  exit?: (code: number) => void;
}

export interface FileIndexWorkerController {
  handleMessage(msg: unknown): void;
  disposeAll(): void;
}

/** 保持 `process.send` 方法调用形式（不可解构），并在通道关闭时安全静默 */
function sendProcessMessage(msg: WorkerToHostMessage): void {
  if (typeof process.send !== 'function') return;
  try {
    process.send(msg);
  } catch {
    // 父进程 IPC 通道已断开，等待 disconnect/exit 清理即可
  }
}

function defaultWriteWarn(message: string, meta?: Record<string, unknown>): void {
  try {
    const suffix = meta ? ` ${JSON.stringify(meta)}` : '';
    process.stderr.write(`[file-index-worker] WARN ${message}${suffix}\n`);
  } catch {
    // 忽略 stderr 管道关闭错误
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 判断一批相对路径变更是否属于会触发全量重建的形态（含 `.gitignore` 或超阈值） */
function triggersFullRebuild(relPaths: readonly string[]): boolean {
  if (relPaths.length > WATCH_REBUILD_THRESHOLD) return true;
  for (let i = 0; i < relPaths.length; i++) {
    const raw = relPaths[i]!;
    const norm = raw.includes('\\') ? raw.replace(/\\/g, '/') : raw;
    const slash = norm.lastIndexOf('/');
    const base = slash === -1 ? norm : norm.slice(slash + 1);
    if (base.toLowerCase() === '.gitignore') {
      return true;
    }
  }
  return false;
}

/** 在指定毫秒上限内等待 Promise 落定（支持外部提前唤醒，保证定时器与回调零泄漏） */
async function waitWithTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  registerWake?: (wake: () => void) => () => void,
): Promise<void> {
  if (timeoutMs <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unregister: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      if (registerWake !== undefined) {
        unregister = registerWake(finish);
      }
      void promise.then(finish, finish);
    });
  } finally {
    unregister?.();
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * 构造后台索引 worker 控制器（纯依赖注入形态，既供真实子进程入口调用，也供宿主单测做进程内全链路仿真）。
 */
export function createFileIndexWorkerController(
  deps: FileIndexWorkerDeps = {},
): FileIndexWorkerController {
  const send = deps.send ?? sendProcessMessage;
  const readFileViaBridge = deps.readFileViaBridge ?? requestFileIoRead;
  const createIndex =
    deps.createIndex ??
    ((rootDir: string, opts: WorkspaceFileIndexOptions) => new WorkspaceFileIndex(rootDir, opts));
  const writeWarn = deps.writeWarn ?? defaultWriteWarn;
  const exit = deps.exit ?? ((code: number) => process.exit(code));

  let fileIoMode: EffectiveFileIoMode = deps.initialFileIoMode ?? 'direct';
  let shuttingDown = false;

  const workspaces = new Map<string, WorkerWorkspaceEntry>();
  const latestChannelSeq = new Map<string, number>();
  /** 正在冷启等待中的同通道请求唤醒回调：新请求到达或工作空间销毁时立即唤醒并释放计时器 */
  const channelWaiters = new Map<string, () => void>();

  const wakeChannelWaiter = (channelKey: string): void => {
    const wake = channelWaiters.get(channelKey);
    if (wake !== undefined) {
      channelWaiters.delete(channelKey);
      wake();
    }
  };

  const clearChannelStateForWorkspace = (workspaceId: string): void => {
    const prefix = `${workspaceId}\0`;
    for (const key of Array.from(latestChannelSeq.keys())) {
      if (key.startsWith(prefix)) {
        latestChannelSeq.delete(key);
      }
    }
    for (const key of Array.from(channelWaiters.keys())) {
      if (key.startsWith(prefix)) {
        wakeChannelWaiter(key);
      }
    }
  };

  const ensureWorkspace = (
    workspaceId: string,
    rootDir: string,
    activateWatcher: boolean,
  ): WorkerWorkspaceEntry => {
    const resolvedRoot = path.resolve(rootDir);
    const existing = workspaces.get(workspaceId);
    if (existing !== undefined) {
      if (existing.rootDir === resolvedRoot) {
        if (activateWatcher) {
          void existing.index.start().catch(() => undefined);
        }
        return existing;
      }
      workspaces.delete(workspaceId);
      existing.index.dispose();
    }

    const entry: WorkerWorkspaceEntry = {
      workspaceId,
      rootDir: resolvedRoot,
      index: null as unknown as WorkspaceFileIndex,
      initialScanPromise: Promise.resolve(),
      pendingNotifyChain: Promise.resolve(),
      sawEncryptedSkip: false,
    };

    const index = createIndex(resolvedRoot, {
      ignoreHooks: {
        readEncryptedFallback: async (absPath: string) => {
          if (fileIoMode !== 'proxy') {
            return null;
          }
          return readFileViaBridge(absPath);
        },
        onEncryptedSkipped: () => {
          entry.sawEncryptedSkip = true;
        },
        logWarn: (message, meta) => {
          writeWarn(message, meta);
        },
      },
      onReady: () => {
        if (!shuttingDown && workspaces.get(workspaceId)?.index === index) {
          send({ type: 'index-ready', workspaceId });
        }
      },
    });

    entry.index = index;
    // 先写入 Map 再启动扫描，确保即便同步完成的测试桩回调 onReady 时也能核对归属
    workspaces.set(workspaceId, entry);
    entry.initialScanPromise = index.start().catch(() => undefined);
    if (!activateWatcher) {
      // 非活跃工作空间的临时检索仅保留内存索引，不额外持有 OS watcher 句柄；
      // 后续若收到 activate 消息，WorkspaceFileIndex.start() 会自动重挂 watcher
      index.stopWatcher();
    }
    return entry;
  };

  const handleSearch = async (msg: WorkerSearchMsg, channelKey: string): Promise<void> => {
    const isSuperseded = (): boolean =>
      shuttingDown || (latestChannelSeq.get(channelKey) ?? 0) > msg.channelSeq;

    try {
      const entry = ensureWorkspace(msg.workspaceId, msg.rootDir, false);

      // 冷启动等待：非 rootOnly 且尚未就绪时最多等 coldWaitMs（默认 200ms）；
      // 若期间有同通道新请求到达或工作空间销毁，经 channelWaiters 立即唤醒不空等
      if (!msg.rootOnly && !entry.index.isReady() && msg.coldWaitMs > 0) {
        await waitWithTimeout(entry.initialScanPromise, msg.coldWaitMs, (wake) => {
          channelWaiters.set(channelKey, wake);
          return () => {
            if (channelWaiters.get(channelKey) === wake) {
              channelWaiters.delete(channelKey);
            }
          };
        });
        if (shuttingDown) return;
        if (isSuperseded()) {
          send({
            type: 'search-result',
            requestId: msg.requestId,
            ok: true,
            superseded: true,
          });
          return;
        }
      }

      // 等待前序小批量即时写变更落定（不阻塞双缓冲全量重建）
      await waitWithTimeout(entry.pendingNotifyChain, SMALL_MUTATION_WAIT_CAP_MS);
      if (shuttingDown) return;
      if (isSuperseded()) {
        send({
          type: 'search-result',
          requestId: msg.requestId,
          ok: true,
          superseded: true,
        });
        return;
      }

      // 等待期间该工作空间已被淘汰或替换
      if (workspaces.get(msg.workspaceId)?.index !== entry.index) {
        send({
          type: 'search-result',
          requestId: msg.requestId,
          ok: true,
          result: { hits: [], truncated: false, totalMatched: 0, indexing: false },
        });
        return;
      }

      const result = await entry.index.search(msg.query, {
        limit: msg.limit,
        dirPrefix: msg.dirPrefix,
        rootOnly: msg.rootOnly,
      });
      if (shuttingDown) return;
      if (isSuperseded()) {
        send({
          type: 'search-result',
          requestId: msg.requestId,
          ok: true,
          superseded: true,
        });
        return;
      }

      send({
        type: 'search-result',
        requestId: msg.requestId,
        ok: true,
        result,
      });
    } catch (err) {
      if (shuttingDown) return;
      send({
        type: 'search-result',
        requestId: msg.requestId,
        ok: false,
        error: errorMessage(err),
      });
    }
  };

  const handleListManifest = async (
    msg: WorkerListManifestMsg,
    entry: WorkerWorkspaceEntry,
  ): Promise<void> => {
    try {
      await waitWithTimeout(entry.pendingNotifyChain, SMALL_MUTATION_WAIT_CAP_MS);
      if (shuttingDown) return;
      if (workspaces.get(msg.workspaceId)?.index !== entry.index) {
        send({ type: 'manifest-result', requestId: msg.requestId, ok: true, result: null });
        return;
      }
      const result = entry.index.listFolderManifest(msg.folderRelPath, msg.maxEntries);
      send({ type: 'manifest-result', requestId: msg.requestId, ok: true, result });
    } catch (err) {
      if (shuttingDown) return;
      send({
        type: 'manifest-result',
        requestId: msg.requestId,
        ok: false,
        error: errorMessage(err),
      });
    }
  };

  const disposeAll = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const key of Array.from(channelWaiters.keys())) {
      wakeChannelWaiter(key);
    }
    for (const entry of workspaces.values()) {
      entry.index.dispose();
    }
    workspaces.clear();
    latestChannelSeq.clear();
  };

  const handleMessage = (raw: unknown): void => {
    if (shuttingDown || typeof raw !== 'object' || raw === null) return;
    const msg = raw as Partial<HostToWorkerMessage>;

    switch (msg.type) {
      case 'activate': {
        if (typeof msg.workspaceId === 'string' && typeof msg.rootDir === 'string') {
          ensureWorkspace(msg.workspaceId, msg.rootDir, true);
        }
        return;
      }

      case 'deactivate': {
        if (typeof msg.workspaceId === 'string') {
          workspaces.get(msg.workspaceId)?.index.stopWatcher();
        }
        return;
      }

      case 'dispose': {
        if (typeof msg.workspaceId === 'string') {
          const entry = workspaces.get(msg.workspaceId);
          if (entry !== undefined) {
            workspaces.delete(msg.workspaceId);
            entry.index.dispose();
          }
          clearChannelStateForWorkspace(msg.workspaceId);
        }
        return;
      }

      case 'search': {
        if (
          typeof msg.requestId !== 'string' ||
          typeof msg.workspaceId !== 'string' ||
          typeof msg.rootDir !== 'string' ||
          typeof msg.query !== 'string' ||
          typeof msg.channel !== 'string' ||
          typeof msg.channelSeq !== 'number' ||
          typeof msg.coldWaitMs !== 'number'
        ) {
          return;
        }
        const searchMsg = msg as WorkerSearchMsg;
        const channelKey = `${searchMsg.workspaceId}\0${searchMsg.channel}`;
        const prevSeq = latestChannelSeq.get(channelKey) ?? 0;
        if (searchMsg.channelSeq < prevSeq) {
          send({
            type: 'search-result',
            requestId: searchMsg.requestId,
            ok: true,
            superseded: true,
          });
          return;
        }
        latestChannelSeq.set(channelKey, searchMsg.channelSeq);
        // 立刻唤醒同通道上正在冷启等待的旧请求，避免无谓阻塞到 200ms 结束
        wakeChannelWaiter(channelKey);
        void handleSearch(searchMsg, channelKey);
        return;
      }

      case 'list-manifest': {
        if (
          typeof msg.requestId !== 'string' ||
          typeof msg.workspaceId !== 'string' ||
          typeof msg.folderRelPath !== 'string' ||
          typeof msg.maxEntries !== 'number'
        ) {
          return;
        }
        const manifestMsg = msg as WorkerListManifestMsg;
        const entry = workspaces.get(manifestMsg.workspaceId);
        if (entry === undefined || !entry.index.isReady()) {
          send({
            type: 'manifest-result',
            requestId: manifestMsg.requestId,
            ok: true,
            result: null,
          });
          return;
        }
        void handleListManifest(manifestMsg, entry);
        return;
      }

      case 'notify-mutated': {
        if (typeof msg.workspaceId !== 'string' || !Array.isArray(msg.relPaths)) return;
        const entry = workspaces.get(msg.workspaceId);
        if (entry === undefined || msg.relPaths.length === 0) return;
        const paths = msg.relPaths.filter((p): p is string => typeof p === 'string');
        if (paths.length === 0) return;

        if (triggersFullRebuild(paths)) {
          // 含 `.gitignore` 或风暴级变更：异步双缓冲全量重建，绝不阻塞正在进行的 0ms 搜索
          void entry.index.notifyMutated(paths).catch(() => undefined);
        } else {
          const mutationPromise = entry.index.notifyMutated(paths).catch(() => undefined);
          entry.pendingNotifyChain = entry.pendingNotifyChain
            .then(() => mutationPromise)
            .catch(() => undefined);
        }
        return;
      }

      case 'set-file-io-mode': {
        if (msg.mode !== 'direct' && msg.mode !== 'proxy') return;
        fileIoMode = msg.mode;
        if (msg.mode === 'proxy') {
          for (const entry of workspaces.values()) {
            if (entry.index.hasSkippedEncryptedGitignore() || entry.sawEncryptedSkip) {
              entry.sawEncryptedSkip = false;
              entry.index.scheduleRebuild();
            }
          }
        }
        return;
      }

      case 'shutdown': {
        disposeAll();
        exit(0);
        return;
      }

      default:
        return;
    }
  };

  return { handleMessage, disposeAll };
}

/** 启动独立文件索引子进程监听循环并发出一次性 `worker-ready` 握手信号 */
export function startFileIndexWorker(): FileIndexWorkerController {
  const initialMode: EffectiveFileIoMode =
    process.env[FILE_INDEX_FILE_IO_MODE_ENV] === 'proxy' ? 'proxy' : 'direct';

  const controller = createFileIndexWorkerController({
    initialFileIoMode: initialMode,
  });

  process.on('message', (msg: unknown) => {
    if (
      typeof msg === 'object' &&
      msg !== null &&
      (msg as { type?: unknown }).type === 'file-io:resp'
    ) {
      handleFileIoResp(msg);
      return;
    }
    controller.handleMessage(msg);
  });

  // 父进程异常死亡时 IPC 通道断开：立即释放全部 watcher 并退出，绝不残留孤儿进程
  process.on('disconnect', () => {
    controller.disposeAll();
    process.exit(0);
  });

  const onSignal = (): void => {
    controller.disposeAll();
    process.exit(0);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  // 监听器注册完毕后再发出一次性握手信号，杜绝消息丢在监听器挂载前的事件循环窗口内
  sendProcessMessage({ type: 'worker-ready' });
  return controller;
}

// 打包门禁 G4 干载守卫（`FILE_INDEX_WORKER_DRY_LOAD=1`）与模块直接入口判定：
// - 被 `require(...)` 或干载验证时仅完成模块求值，不挂进程监听器、不发 `worker-ready`；
// - 仅作为 `child_process.fork` 主模块且未设干载标记时启动消息循环。
if (
  process.env[FILE_INDEX_WORKER_DRY_LOAD_ENV] !== '1' &&
  typeof require !== 'undefined' &&
  require.main === module
) {
  startFileIndexWorker();
}
