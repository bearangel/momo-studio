// electron/src/main/files/index/file-index-manager.ts
//
// 后台工作空间文件索引宿主管理器（spec §4.2.1 / §4.2.4 / §4.2.5 & 附录 A R3）。
//
// 职责：
// - 懒启动单一共享 `file-index-worker`（`child_process.fork` + `ELECTRON_RUN_AS_NODE=1`），
//   等待一次性 `worker-ready` 握手后再转发消息；
// - 维护最多 `MAX_CACHED_WORKSPACES = 2` 个工作空间索引的 LRU 槽：切走立即停 watcher
//   （`deactivate`），保留内存供切回秒用，超限时淘汰最久未用工作空间（`dispose`）；
// - 按 `(workspaceId, channel)` 覆盖排队与在途旧搜索请求；
// - 异常崩溃滑窗熔断（1 分钟内连崩 3 次自动熔断），全链路降级到主进程并发 BFS
//   `WorkspaceFS.searchNamesWithMeta`，保证模糊跳词搜索永不彻底不可用；
// - 桥接 worker 发起的 `file-io:req`（仅限只读），按所属已注册工作空间目录做路径囚禁
//   后再委托 `handleFileIoRequestMsg`（含符号链接防线），绝不以 `workspaceDir: undefined` 放行；
// - `shutdown(timeoutMs)` 先优雅通知退出，超时 `SIGKILL` 兜底，绝不悬挂。
//
// 边界：严禁静态 import `electron`。

import { fork, type ForkOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger';
import { isInsideDir, PATH_SEMANTICS_WIN32 } from '../../platform/paths';
import type { FileIoService } from '../file-io/file-io-service';
import { getFileIoService } from '../file-io/index';
import { handleFileIoRequestMsg } from '../file-io/main-bridge';
import type { EffectiveFileIoMode } from '../file-io/types';
import { WorkspaceFS, type SearchResponse } from '../workspace-fs';
import {
  DEFAULT_SEARCH_CHANNEL,
  FILE_INDEX_FILE_IO_MODE_ENV,
  FILE_INDEX_WORKER_DRY_LOAD_ENV,
  isFolderManifestResult,
  isIndexSearchResult,
  type FileIndexSearchOptions,
  type HostToWorkerMessage,
  type WorkerManifestResultMsg,
  type WorkerSearchResultMsg,
  type WorkerToHostMessage,
} from './file-index-protocol';
import type { FolderManifestResult } from './workspace-file-index';

/** 后台进程最多常驻缓存的工作空间索引个数（LRU 淘汰） */
export const MAX_CACHED_WORKSPACES = 2;
/** 冷启动首次构建期间搜索请求最多等待毫秒数 */
export const COLD_WAIT_MS = 200;
/** 触发自动熔断降级的滑窗内最大崩溃次数 */
export const WORKER_CRASH_LIMIT = 3;
/** 熔断崩溃统计滑窗时长（毫秒） */
export const WORKER_CRASH_WINDOW_MS = 60_000;

const DEFAULT_WORKER_ENTRY_PATH = path.join(__dirname, 'file-index-worker.js');
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1_000;

const EMPTY_SEARCH_RESPONSE: SearchResponse = {
  hits: [],
  truncated: false,
  totalMatched: 0,
  indexing: false,
};

/** 测试钩子：覆写 worker 入口路径（指向 `dist/main/files/index/file-index-worker.js`） */
let workerEntryPathOverride: string | null = null;

export function __setWorkerEntryPathForTest(entryPath: string | null): void {
  workerEntryPathOverride = entryPath;
}

/** 宿主管理器依赖的子进程最小接口（便于单测注入假子进程，同时与 Node `ChildProcess` 兼容） */
export interface WorkerChildLike {
  readonly pid?: number;
  readonly connected?: boolean;
  readonly killed?: boolean;
  readonly exitCode?: number | null;
  readonly stderr?: NodeJS.ReadableStream | null;
  send(message: unknown): boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'message', listener: (msg: unknown) => void): unknown;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type WorkerForkFn = (
  modulePath: string,
  args: readonly string[],
  options: ForkOptions,
) => WorkerChildLike;

export interface FileIndexManagerOptions {
  forkImpl?: WorkerForkFn;
  workerEntryPath?: string;
  fileIoService?: Pick<FileIoService, 'readFile' | 'writeFile' | 'readFiles'>;
  fallbackSearch?: (
    rootDir: string,
    query: string,
    opts?: FileIndexSearchOptions,
    signal?: AbortSignal,
  ) => Promise<SearchResponse>;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  coldWaitMs?: number;
  crashLimit?: number;
  crashWindowMs?: number;
  maxCachedWorkspaces?: number;
  now?: () => number;
}

interface CachedWorkspaceEntry {
  workspaceId: string;
  rootDir: string;
  ready: boolean;
}

interface ReadyGate {
  promise: Promise<void>;
  settle: (err: Error | null) => void;
}

interface PendingSearchEntry {
  child: WorkerChildLike;
  workspaceId: string;
  channelKey: string;
  resolve: (res: SearchResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingManifestEntry {
  child: WorkerChildLike;
  workspaceId: string;
  resolve: (res: FolderManifestResult | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 内部错误：标识 worker 崩溃/超时/不可用，由 `searchNames` 统一捕获并安全降级 */
class WorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerUnavailableError';
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 尝试解析目录真实规范路径（兼容 macOS `/var` → `/private/var` 等系统软链前缀） */
function safeRealpath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export class FileIndexManager {
  private readonly forkImpl: WorkerForkFn;
  private readonly workerEntryPath?: string;
  private readonly fileIoService?: Pick<FileIoService, 'readFile' | 'writeFile' | 'readFiles'>;
  private readonly fallbackSearchImpl?: FileIndexManagerOptions['fallbackSearch'];
  private readonly readyTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly coldWaitMs: number;
  private readonly crashLimit: number;
  private readonly crashWindowMs: number;
  private readonly maxCachedWorkspaces: number;
  private readonly now: () => number;

  private worker: WorkerChildLike | null = null;
  private workerReady = false;
  private startPromise: Promise<WorkerChildLike> | null = null;
  private activeReadyGate: ReadyGate | null = null;
  private shutdownPromise: Promise<void> | null = null;
  /** 正在优雅关闭中的子进程句柄（供在途超预算 `forceKill()` 立即同步 `SIGKILL`，防孤儿残留） */
  private shuttingDownChild: WorkerChildLike | null = null;
  /** 正在进行中的 `shutdown()` 收尾回调（清理定时器并落定 `shutdownPromise`） */
  private finishShutdown: (() => void) | null = null;
  private disposed = false;

  /** 按子进程对象记账，确保单次异常退出（超时强杀 / error / exit）至多计一次崩溃 */
  private readonly crashRecordedChildren = new WeakSet<WorkerChildLike>();
  /** 标记由 `shutdown` / `forceKill` 主动终止的子进程，不计入崩溃熔断 */
  private readonly intentionalExitChildren = new WeakSet<WorkerChildLike>();
  private readonly crashTimestamps: number[] = [];
  private circuitBroken = false;

  private fileIoMode: EffectiveFileIoMode = 'direct';
  /** JS Map 插入顺序即 LRU 序：头部最旧、尾部最近使用 */
  private readonly cachedWorkspaces = new Map<string, CachedWorkspaceEntry>();
  private activeWorkspaceId: string | null = null;

  private readonly latestChannelSeq = new Map<string, number>();
  /** 当前占用某 `(workspaceId, channel)` 通道的挂起搜索取消钩子（用于新请求即时覆盖旧请求） */
  private readonly activeChannelCancels = new Map<string, () => void>();
  private readonly pendingSearches = new Map<string, PendingSearchEntry>();
  private readonly pendingManifests = new Map<string, PendingManifestEntry>();
  private readonly fallbackAborts = new Map<string, AbortController>();
  private readonly indexReadyListeners = new Set<(workspaceId: string) => void>();

  constructor(opts: FileIndexManagerOptions = {}) {
    this.forkImpl =
      opts.forkImpl ?? ((modulePath, args, forkOpts) => fork(modulePath, args, forkOpts));
    this.workerEntryPath = opts.workerEntryPath;
    this.fileIoService = opts.fileIoService;
    this.fallbackSearchImpl = opts.fallbackSearch;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.coldWaitMs = opts.coldWaitMs ?? COLD_WAIT_MS;
    this.crashLimit = opts.crashLimit ?? WORKER_CRASH_LIMIT;
    this.crashWindowMs = opts.crashWindowMs ?? WORKER_CRASH_WINDOW_MS;
    this.maxCachedWorkspaces = opts.maxCachedWorkspaces ?? MAX_CACHED_WORKSPACES;
    this.now = opts.now ?? (() => Date.now());
  }

  /** 查询当前是否已进入崩溃熔断降级状态 */
  isCircuitBroken(): boolean {
    return this.circuitBroken;
  }

  /**
   * 激活工作空间索引（fire-and-forget 预热 / 切换工作空间调用）：
   * - 切走旧活跃工作空间时立即发 `deactivate` 停其 watcher（保留内存供切回秒用）；
   * - 超出 `MAX_CACHED_WORKSPACES` 时按 LRU 淘汰最久未用工作空间并发 `dispose`；
   * - 若子进程尚未启动且未熔断，在后台懒启动并在 `worker-ready` 后同步激活。
   */
  activateWorkspace(workspaceId: string, rootDir: string): void {
    if (this.disposed) return;
    const resolvedRoot = path.resolve(rootDir);

    const prevActive = this.activeWorkspaceId;
    if (prevActive !== null && prevActive !== workspaceId) {
      if (this.worker !== null && this.workerReady) {
        this.sendToChild(this.worker, { type: 'deactivate', workspaceId: prevActive });
      }
    }

    const evicted = this.upsertLruWorkspace(workspaceId, resolvedRoot);
    this.activeWorkspaceId = workspaceId;

    for (const evictedId of evicted) {
      this.cleanupWorkspaceLocalState(evictedId);
      if (this.worker !== null && this.workerReady) {
        this.sendToChild(this.worker, { type: 'dispose', workspaceId: evictedId });
      }
    }

    if (this.circuitBroken) return;

    if (this.worker !== null && this.workerReady) {
      this.sendToChild(this.worker, {
        type: 'activate',
        workspaceId,
        rootDir: resolvedRoot,
      });
      return;
    }

    // 后台懒启动：失败已在 ensureWorkerReady 内部记录与降级，不向调用方泄漏 unhandledRejection
    void this.ensureWorkerReady().catch(() => undefined);
  }

  /** 彻底销毁指定工作空间索引与状态（用于 `workspace:delete` 等清理路径） */
  disposeWorkspace(workspaceId: string): void {
    this.cachedWorkspaces.delete(workspaceId);
    if (this.activeWorkspaceId === workspaceId) {
      this.activeWorkspaceId = null;
    }
    this.cleanupWorkspaceLocalState(workspaceId);

    if (this.worker !== null && this.workerReady) {
      this.sendToChild(this.worker, { type: 'dispose', workspaceId });
    }
  }

  /**
   * 高性能模糊路径检索：
   * - 同 `(workspaceId, channel)` 新请求立即覆盖排队中或已发往 worker 的旧请求；
   * - 熔断态或 worker 临时异常时无缝降级至主进程 `WorkspaceFS.searchNamesWithMeta`，绝不抛错。
   */
  async searchNames(
    workspaceId: string,
    rootDir: string,
    query: string,
    opts?: FileIndexSearchOptions,
  ): Promise<SearchResponse> {
    if (this.disposed) {
      return { ...EMPTY_SEARCH_RESPONSE };
    }

    const resolvedRoot = path.resolve(rootDir);
    const channel =
      opts?.channel && opts.channel.length > 0 ? opts.channel : DEFAULT_SEARCH_CHANNEL;
    const channelKey = `${workspaceId}\0${channel}`;
    const channelSeq = (this.latestChannelSeq.get(channelKey) ?? 0) + 1;
    this.latestChannelSeq.set(channelKey, channelSeq);

    // 立即覆盖同一 (workspaceId, channel) 的前序排队、已发送或瞬态降级在途请求
    const prevCancel = this.activeChannelCancels.get(channelKey);
    if (prevCancel !== undefined) {
      this.activeChannelCancels.delete(channelKey);
      prevCancel();
    }
    const prevFallback = this.fallbackAborts.get(channelKey);
    if (prevFallback !== undefined) {
      this.fallbackAborts.delete(channelKey);
      prevFallback.abort();
    }

    // 将工作空间纳入 LRU 管理（若调用方直接搜索未先调 activateWorkspace，仍保证 file-io 归属与 LRU 一致）
    const evicted = this.upsertLruWorkspace(workspaceId, resolvedRoot);
    if (this.activeWorkspaceId === null) {
      this.activeWorkspaceId = workspaceId;
    }
    for (const evictedId of evicted) {
      this.cleanupWorkspaceLocalState(evictedId);
      if (this.worker !== null && this.workerReady) {
        this.sendToChild(this.worker, { type: 'dispose', workspaceId: evictedId });
      }
    }

    if (this.circuitBroken) {
      return this.runFallbackSearch(workspaceId, resolvedRoot, query, channelKey, channelSeq, opts);
    }

    // 挂接等待/发送全周期的覆盖取消器，保证在 worker 启动期间被覆盖也能立刻落定且不再发消息
    let superseded = false;
    let resolveSuperseded!: (res: SearchResponse) => void;
    const supersededPromise = new Promise<SearchResponse>((resolve) => {
      resolveSuperseded = resolve;
    });

    let activeRequestId: string | null = null;
    const cancelThisRequest = (): void => {
      if (superseded) return;
      superseded = true;
      if (activeRequestId !== null) {
        const pending = this.pendingSearches.get(activeRequestId);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          this.pendingSearches.delete(activeRequestId);
          pending.resolve({ ...EMPTY_SEARCH_RESPONSE });
        }
      }
      resolveSuperseded({ ...EMPTY_SEARCH_RESPONSE });
    };
    this.activeChannelCancels.set(channelKey, cancelThisRequest);

    const clearMyCancel = (): void => {
      if (this.activeChannelCancels.get(channelKey) === cancelThisRequest) {
        this.activeChannelCancels.delete(channelKey);
      }
    };

    try {
      const readyOutcome = await Promise.race([
        this.ensureWorkerReady().then((child) => ({ kind: 'child' as const, child })),
        supersededPromise.then(() => ({ kind: 'superseded' as const })),
      ]);

      if (readyOutcome.kind === 'superseded' || superseded || this.disposed) {
        return { ...EMPTY_SEARCH_RESPONSE };
      }
      if (this.latestChannelSeq.get(channelKey) !== channelSeq) {
        return { ...EMPTY_SEARCH_RESPONSE };
      }

      const child = readyOutcome.child;
      const requestId = randomUUID();
      activeRequestId = requestId;

      const workerResponse = await new Promise<SearchResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingSearches.delete(requestId);
          reject(new WorkerUnavailableError(`文件索引搜索超时（${this.requestTimeoutMs}ms）`));
        }, this.requestTimeoutMs);
        timer.unref?.();

        this.pendingSearches.set(requestId, {
          child,
          workspaceId,
          channelKey,
          resolve,
          reject,
          timer,
        });

        const sent = this.sendToChild(child, {
          type: 'search',
          requestId,
          workspaceId,
          rootDir: resolvedRoot,
          query,
          limit: opts?.limit,
          channel,
          channelSeq,
          dirPrefix: opts?.dirPrefix,
          rootOnly: opts?.rootOnly,
          coldWaitMs: this.coldWaitMs,
        });

        if (!sent) {
          clearTimeout(timer);
          this.pendingSearches.delete(requestId);
          reject(new WorkerUnavailableError('文件索引子进程通道不可写'));
        }
      });

      if (superseded || this.latestChannelSeq.get(channelKey) !== channelSeq) {
        return { ...EMPTY_SEARCH_RESPONSE };
      }
      return workerResponse;
    } catch (err) {
      if (superseded || this.disposed || this.latestChannelSeq.get(channelKey) !== channelSeq) {
        return { ...EMPTY_SEARCH_RESPONSE };
      }
      logger.warn('文件索引 worker 搜索失败，本次降级到主进程并发 BFS', {
        workspaceId,
        error: errorMessage(err),
        circuitBroken: this.circuitBroken,
      });
      return this.runFallbackSearch(workspaceId, resolvedRoot, query, channelKey, channelSeq, opts);
    } finally {
      clearMyCancel();
    }
  }

  /**
   * 从已就绪后台索引快速提取文件夹目录清单（< 2ms 快路径）；
   * 未就绪、已熔断、子进程未启动或异常时返回 `null`，由调用方执行磁盘有界 BFS 兜底。
   */
  async listFolderManifest(
    workspaceId: string,
    folderRelPath: string,
    maxEntries: number,
  ): Promise<FolderManifestResult | null> {
    if (
      this.disposed ||
      this.circuitBroken ||
      this.worker === null ||
      !this.workerReady ||
      !this.cachedWorkspaces.has(workspaceId)
    ) {
      return null;
    }

    const child = this.worker;
    const requestId = randomUUID();

    return new Promise<FolderManifestResult | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingManifests.delete(requestId);
        resolve(null);
      }, this.requestTimeoutMs);
      timer.unref?.();

      this.pendingManifests.set(requestId, {
        child,
        workspaceId,
        resolve,
        timer,
      });

      const sent = this.sendToChild(child, {
        type: 'list-manifest',
        requestId,
        workspaceId,
        folderRelPath,
        maxEntries,
      });

      if (!sent) {
        clearTimeout(timer);
        this.pendingManifests.delete(requestId);
        resolve(null);
      }
    });
  }

  /** 内部写操作（create / delete / rename / importFile）成功后即时通知后台索引同步 */
  notifyMutated(workspaceId: string, relPaths: readonly string[]): void {
    if (this.disposed || this.circuitBroken || relPaths.length === 0) return;
    if (!this.cachedWorkspaces.has(workspaceId)) return;
    if (this.worker !== null && this.workerReady) {
      this.sendToChild(this.worker, {
        type: 'notify-mutated',
        workspaceId,
        relPaths: [...relPaths],
      });
    }
  }

  /** 同步全局文件访问生效模式到 worker（切入 `proxy` 时由 worker 对曾跳过密文 `.gitignore` 的工作空间触发重建） */
  setFileIoMode(mode: EffectiveFileIoMode): void {
    this.fileIoMode = mode;
    if (this.disposed) return;
    if (this.worker !== null && this.workerReady) {
      this.sendToChild(this.worker, { type: 'set-file-io-mode', mode });
    }
  }

  /** 订阅工作空间首次全量索引就绪事件，返回幂等退订函数 */
  onIndexReady(listener: (workspaceId: string) => void): () => void {
    this.indexReadyListeners.add(listener);
    return () => {
      this.indexReadyListeners.delete(listener);
    };
  }

  /**
   * 优雅关闭后台索引子进程：先发送 `shutdown` 并等待 `exit`，超出 `timeoutMs` 后 `SIGKILL` 强杀，
   * 无论子进程是否卡死均按时 resolve，绝不悬挂。
   */
  shutdown(timeoutMs: number = DEFAULT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    if (this.shutdownPromise !== null) {
      return this.shutdownPromise;
    }
    this.disposed = true;

    const child = this.worker;
    const readyGate = this.activeReadyGate;

    this.worker = null;
    this.workerReady = false;
    this.startPromise = null;
    this.activeReadyGate = null;
    this.cachedWorkspaces.clear();
    this.activeWorkspaceId = null;
    this.latestChannelSeq.clear();

    this.abortAllFallbackScans();
    this.cancelAllChannelRequests();
    this.settleAllPendingForShutdown();
    readyGate?.settle(new WorkerUnavailableError('文件索引管理器已关闭'));

    if (child === null) {
      this.shutdownPromise = Promise.resolve();
      return this.shutdownPromise;
    }

    this.intentionalExitChildren.add(child);
    if (child.exitCode !== null && child.exitCode !== undefined) {
      this.shutdownPromise = Promise.resolve();
      return this.shutdownPromise;
    }

    const waitMs = Math.max(0, timeoutMs);
    this.shuttingDownChild = child;
    this.shutdownPromise = new Promise<void>((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (this.shuttingDownChild === child) {
          this.shuttingDownChild = null;
        }
        if (this.finishShutdown === finish) {
          this.finishShutdown = null;
        }
        resolve();
      };
      this.finishShutdown = finish;

      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 子进程可能刚刚退出
        }
        finish();
      }, waitMs);
      timer.unref?.();

      child.once('exit', finish);

      // 优先发 shutdown 消息令 worker 释放全部 fs.watch 句柄并正常退出
      const sent = this.sendToChild(child, { type: 'shutdown' });
      if (!sent) {
        try {
          child.kill('SIGKILL');
        } catch {
          // 忽略已退出错误
        }
      }
    });

    return this.shutdownPromise;
  }

  /** 同步兜底强杀（供 `before-quit` 超预算 `exitNow` 同步阶段清理，不留孤儿） */
  forceKill(): void {
    this.disposed = true;
    const activeChild = this.worker;
    const shuttingChild = this.shuttingDownChild;
    const finishPendingShutdown = this.finishShutdown;
    const readyGate = this.activeReadyGate;

    this.worker = null;
    this.shuttingDownChild = null;
    this.finishShutdown = null;
    this.workerReady = false;
    this.startPromise = null;
    this.activeReadyGate = null;
    this.cachedWorkspaces.clear();
    this.activeWorkspaceId = null;
    this.latestChannelSeq.clear();

    this.abortAllFallbackScans();
    this.cancelAllChannelRequests();
    this.settleAllPendingForShutdown();
    readyGate?.settle(new WorkerUnavailableError('文件索引管理器已强制终止'));

    // 同时覆盖正常运行态子进程与正在 `shutdown()` 等待退出窗口内的子进程
    const targets: WorkerChildLike[] = [];
    if (activeChild !== null) targets.push(activeChild);
    if (shuttingChild !== null && shuttingChild !== activeChild) targets.push(shuttingChild);

    for (const target of targets) {
      this.intentionalExitChildren.add(target);
      if (target.exitCode === null || target.exitCode === undefined) {
        try {
          target.kill('SIGKILL');
        } catch {
          // 忽略已退出错误
        }
      }
    }

    // 同步清理在途 `shutdown()` 的定时器和等待 Promise，避免悬挂定时器补发重复信号
    finishPendingShutdown?.();
  }

  // ── 内部实现 ──────────────────────────────────────────────────────────────

  private upsertLruWorkspace(workspaceId: string, resolvedRoot: string): string[] {
    const existing = this.cachedWorkspaces.get(workspaceId);
    if (existing !== undefined) {
      // 删除后重插，将条目移至 Map 尾部（最近使用）
      this.cachedWorkspaces.delete(workspaceId);
      if (existing.rootDir !== resolvedRoot) {
        existing.rootDir = resolvedRoot;
        existing.ready = false;
      }
      this.cachedWorkspaces.set(workspaceId, existing);
    } else {
      this.cachedWorkspaces.set(workspaceId, {
        workspaceId,
        rootDir: resolvedRoot,
        ready: false,
      });
    }

    const evicted: string[] = [];
    while (this.cachedWorkspaces.size > this.maxCachedWorkspaces) {
      const oldestId = this.cachedWorkspaces.keys().next().value;
      if (oldestId === undefined || oldestId === workspaceId) break;
      this.cachedWorkspaces.delete(oldestId);
      if (this.activeWorkspaceId === oldestId) {
        this.activeWorkspaceId = null;
      }
      evicted.push(oldestId);
    }
    return evicted;
  }

  private cleanupWorkspaceLocalState(workspaceId: string): void {
    const prefix = `${workspaceId}\0`;

    for (const [key, cancel] of Array.from(this.activeChannelCancels.entries())) {
      if (key.startsWith(prefix)) {
        this.activeChannelCancels.delete(key);
        cancel();
      }
    }
    for (const key of Array.from(this.latestChannelSeq.keys())) {
      if (key.startsWith(prefix)) {
        this.latestChannelSeq.delete(key);
      }
    }
    for (const [key, ctrl] of Array.from(this.fallbackAborts.entries())) {
      if (key.startsWith(prefix)) {
        this.fallbackAborts.delete(key);
        ctrl.abort();
      }
    }
    for (const [reqId, entry] of Array.from(this.pendingSearches.entries())) {
      if (entry.workspaceId === workspaceId) {
        clearTimeout(entry.timer);
        this.pendingSearches.delete(reqId);
        entry.resolve({ ...EMPTY_SEARCH_RESPONSE });
      }
    }
    for (const [reqId, entry] of Array.from(this.pendingManifests.entries())) {
      if (entry.workspaceId === workspaceId) {
        clearTimeout(entry.timer);
        this.pendingManifests.delete(reqId);
        entry.resolve(null);
      }
    }
  }

  /**
   * 发送消息至子进程：不以 `child.send()` 返回值判失败（Node IPC 队列高水位背压时也会返回
   * `false` 但消息已入队），仅以 `connected === false` 与同步抛错（如 `ERR_IPC_CHANNEL_CLOSED`）
   * 判定通道失效。
   */
  private sendToChild(
    child: WorkerChildLike,
    payload: HostToWorkerMessage | Record<string, unknown>,
  ): boolean {
    if (child.connected === false) return false;
    try {
      child.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  private ensureWorkerReady(): Promise<WorkerChildLike> {
    if (this.disposed) {
      return Promise.reject(new WorkerUnavailableError('文件索引管理器已关闭'));
    }
    if (this.circuitBroken) {
      return Promise.reject(new WorkerUnavailableError('文件索引子进程已熔断降级'));
    }
    if (this.worker !== null && this.workerReady) {
      return Promise.resolve(this.worker);
    }
    if (this.startPromise !== null) {
      return this.startPromise;
    }

    const start = this.spawnAndHandshake();
    this.startPromise = start;
    start.catch(() => {
      if (this.startPromise === start) {
        this.startPromise = null;
      }
    });
    return start;
  }

  private async spawnAndHandshake(): Promise<WorkerChildLike> {
    const entryPath = this.workerEntryPath ?? workerEntryPathOverride ?? DEFAULT_WORKER_ENTRY_PATH;
    const spawnedFileIoMode = this.fileIoMode;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      [FILE_INDEX_FILE_IO_MODE_ENV]: spawnedFileIoMode,
    };
    // 确保打包探测的干载标记绝不会透传到真实工作子进程
    delete env[FILE_INDEX_WORKER_DRY_LOAD_ENV];

    let child: WorkerChildLike;
    try {
      child = this.forkImpl(entryPath, [], {
        env,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } catch (err) {
      this.recordCrash(null, `fork 失败: ${errorMessage(err)}`);
      throw new WorkerUnavailableError(`启动文件索引子进程失败: ${errorMessage(err)}`);
    }

    this.worker = child;
    this.workerReady = false;

    const readyGate = this.makeReadyGate(child);
    this.activeReadyGate = readyGate;

    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = String(chunk).trim();
      if (text.length > 0) {
        logger.warn('file-index-worker stderr', { pid: child.pid, text });
      }
    });

    child.on('error', (err) => {
      logger.warn('file-index-worker IPC/信号错误（已吞并防崩溃）', {
        pid: child.pid,
        error: errorMessage(err),
      });
    });

    child.on('message', (msg) => {
      this.handleWorkerMessage(child, msg, readyGate, spawnedFileIoMode);
    });

    child.on('exit', (code, signal) => {
      this.handleWorkerExit(child, code, signal, readyGate);
    });

    await readyGate.promise;
    return child;
  }

  private makeReadyGate(child: WorkerChildLike): ReadyGate {
    let settled = false;
    let resolveFn!: () => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (this.activeReadyGate?.promise === promise) {
        this.activeReadyGate = null;
      }
      if (this.worker === child) {
        this.worker = null;
        this.workerReady = false;
        this.startPromise = null;
      }
      this.recordCrash(child, `启动握手超时（${this.readyTimeoutMs}ms 内未收到 worker-ready）`);
      try {
        child.kill('SIGKILL');
      } catch {
        // 子进程可能已退出
      }
      rejectFn(new WorkerUnavailableError(`文件索引子进程启动握手超时（${this.readyTimeoutMs}ms）`));
    }, this.readyTimeoutMs);
    timer.unref?.();

    return {
      promise,
      settle(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) rejectFn(err);
        else resolveFn();
      },
    };
  }

  private handleWorkerMessage(
    child: WorkerChildLike,
    raw: unknown,
    readyGate: ReadyGate,
    spawnedFileIoMode: EffectiveFileIoMode,
  ): void {
    // 严格身份门控：已被替换或停用的旧子进程迟到消息（含 file-io:req）一律丢弃
    if (this.worker !== child) return;
    if (typeof raw !== 'object' || raw === null) return;
    const type = (raw as { type?: unknown }).type;

    if (type === 'file-io:req') {
      void this.handleWorkerFileIoReq(child, raw).catch((err: unknown) => {
        logger.warn('处理 file-index-worker file-io:req 异常', {
          pid: child.pid,
          error: errorMessage(err),
        });
      });
      return;
    }

    const msg = raw as Partial<WorkerToHostMessage>;
    switch (msg.type) {
      case 'worker-ready': {
        if (this.workerReady) return;
        this.workerReady = true;
        if (this.activeReadyGate === readyGate) {
          this.activeReadyGate = null;
        }
        // 启动期间若模式发生切换，立即同步给刚就绪的子进程
        if (this.fileIoMode !== spawnedFileIoMode) {
          this.sendToChild(child, { type: 'set-file-io-mode', mode: this.fileIoMode });
        }
        // 同步当前活跃工作空间（覆盖冷启动预热与崩溃重启后自动恢复）
        if (this.activeWorkspaceId !== null) {
          const active = this.cachedWorkspaces.get(this.activeWorkspaceId);
          if (active !== undefined) {
            this.sendToChild(child, {
              type: 'activate',
              workspaceId: active.workspaceId,
              rootDir: active.rootDir,
            });
          }
        }
        readyGate.settle(null);
        return;
      }

      case 'index-ready': {
        if (typeof msg.workspaceId !== 'string') return;
        const wsEntry = this.cachedWorkspaces.get(msg.workspaceId);
        if (wsEntry !== undefined) {
          wsEntry.ready = true;
        }
        for (const listener of [...this.indexReadyListeners]) {
          try {
            listener(msg.workspaceId);
          } catch (err) {
            logger.warn('onIndexReady 回调执行异常', {
              workspaceId: msg.workspaceId,
              error: errorMessage(err),
            });
          }
        }
        return;
      }

      case 'search-result': {
        const resMsg = msg as WorkerSearchResultMsg;
        if (typeof resMsg.requestId !== 'string') return;
        const pending = this.pendingSearches.get(resMsg.requestId);
        if (pending === undefined || pending.child !== child) return;
        clearTimeout(pending.timer);
        this.pendingSearches.delete(resMsg.requestId);

        if (resMsg.superseded) {
          pending.resolve({ ...EMPTY_SEARCH_RESPONSE });
          return;
        }
        if (resMsg.ok && isIndexSearchResult(resMsg.result)) {
          pending.resolve({
            hits: resMsg.result.hits,
            truncated: resMsg.result.truncated,
            totalMatched: resMsg.result.totalMatched,
            indexing: resMsg.result.indexing,
          });
        } else {
          pending.reject(
            new WorkerUnavailableError(
              resMsg.ok ? '文件索引子进程返回非法搜索结果形状' : (resMsg.error ?? '文件索引子进程返回未知搜索错误'),
            ),
          );
        }
        return;
      }

      case 'manifest-result': {
        const resMsg = msg as WorkerManifestResultMsg;
        if (typeof resMsg.requestId !== 'string') return;
        const pending = this.pendingManifests.get(resMsg.requestId);
        if (pending === undefined || pending.child !== child) return;
        clearTimeout(pending.timer);
        this.pendingManifests.delete(resMsg.requestId);

        if (resMsg.ok && (resMsg.result === null || isFolderManifestResult(resMsg.result))) {
          pending.resolve(resMsg.result);
        } else {
          pending.resolve(null);
        }
        return;
      }

      default:
        return;
    }
  }

  private handleWorkerExit(
    child: WorkerChildLike,
    code: number | null,
    signal: NodeJS.Signals | null,
    readyGate: ReadyGate,
  ): void {
    const intentional = this.intentionalExitChildren.has(child) || this.disposed;
    const isActiveWorker = this.worker === child;

    if (isActiveWorker) {
      this.worker = null;
      this.workerReady = false;
      this.startPromise = null;
      if (this.activeReadyGate === readyGate) {
        this.activeReadyGate = null;
      }
      // 子进程内存已丢失，全部缓存工作空间重置为未就绪
      for (const entry of this.cachedWorkspaces.values()) {
        entry.ready = false;
      }
    }

    const reason = `file-index-worker 意外退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`;
    if (!intentional) {
      this.recordCrash(child, reason);
    }

    readyGate.settle(new WorkerUnavailableError(reason));
    this.failPendingForChild(child, reason);
  }

  private recordCrash(child: WorkerChildLike | null, reason: string): void {
    if (child !== null) {
      if (this.crashRecordedChildren.has(child)) return;
      this.crashRecordedChildren.add(child);
    }

    const nowMs = this.now();
    this.crashTimestamps.push(nowMs);
    const cutoff = nowMs - this.crashWindowMs;
    while (this.crashTimestamps.length > 0 && this.crashTimestamps[0]! < cutoff) {
      this.crashTimestamps.shift();
    }

    if (this.crashTimestamps.length >= this.crashLimit && !this.circuitBroken) {
      this.circuitBroken = true;
      logger.warn('文件索引子进程触发崩溃熔断，本次运行期间降级到主进程并发 BFS 搜索', {
        reason,
        crashesInWindow: this.crashTimestamps.length,
        windowMs: this.crashWindowMs,
      });
    } else {
      logger.warn('文件索引子进程异常退出（下次请求将尝试重建）', {
        reason,
        crashesInWindow: this.crashTimestamps.length,
        limit: this.crashLimit,
      });
    }
  }

  private failPendingForChild(child: WorkerChildLike, reason: string): void {
    for (const [reqId, entry] of Array.from(this.pendingSearches.entries())) {
      if (entry.child === child) {
        clearTimeout(entry.timer);
        this.pendingSearches.delete(reqId);
        entry.reject(new WorkerUnavailableError(reason));
      }
    }
    for (const [reqId, entry] of Array.from(this.pendingManifests.entries())) {
      if (entry.child === child) {
        clearTimeout(entry.timer);
        this.pendingManifests.delete(reqId);
        entry.resolve(null);
      }
    }
  }

  private settleAllPendingForShutdown(): void {
    for (const [reqId, entry] of Array.from(this.pendingSearches.entries())) {
      clearTimeout(entry.timer);
      this.pendingSearches.delete(reqId);
      entry.resolve({ ...EMPTY_SEARCH_RESPONSE });
    }
    for (const [reqId, entry] of Array.from(this.pendingManifests.entries())) {
      clearTimeout(entry.timer);
      this.pendingManifests.delete(reqId);
      entry.resolve(null);
    }
  }

  private cancelAllChannelRequests(): void {
    for (const cancel of Array.from(this.activeChannelCancels.values())) {
      cancel();
    }
    this.activeChannelCancels.clear();
  }

  private abortAllFallbackScans(): void {
    for (const ctrl of Array.from(this.fallbackAborts.values())) {
      ctrl.abort();
    }
    this.fallbackAborts.clear();
  }

  /**
   * 校验 worker 发来的 `file-io:req` 路径归属：
   * - 仅允许只读操作（`read` / `readMany`），写请求直接 `EBADREQ` 拒绝；
   * - 必须命中某个当前已登记工作空间的 `rootDir`（兼容 macOS realpath 根目录前缀）；
   * - 绝不以 `workspaceDir: undefined` 调用 `handleFileIoRequestMsg`。
   */
  private async handleWorkerFileIoReq(child: WorkerChildLike, msg: unknown): Promise<void> {
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as {
      type?: unknown;
      requestId?: unknown;
      op?: unknown;
      path?: unknown;
      paths?: unknown;
    };
    if (m.type !== 'file-io:req' || typeof m.requestId !== 'string') return;
    const requestId = m.requestId;

    const respond = (payload: Record<string, unknown>): void => {
      this.sendToChild(child, payload);
    };

    if (m.op !== 'read' && m.op !== 'readMany') {
      logger.warn('file-index-worker 发起非只读 file-io 请求（已拒绝）', {
        requestId,
        op: String(m.op ?? ''),
      });
      respond({
        type: 'file-io:resp',
        requestId,
        ok: false,
        error: { code: 'EBADREQ', message: '文件索引子进程仅允许只读 file-io 请求' },
      });
      return;
    }

    const pathsToCheck: string[] =
      m.op === 'read' && typeof m.path === 'string'
        ? [m.path]
        : m.op === 'readMany' && Array.isArray(m.paths)
          ? m.paths.map((p) => String(p))
          : [];

    const owningWorkspaceDir = this.findOwningWorkspaceDir(pathsToCheck);
    if (owningWorkspaceDir === null) {
      logger.warn('file-index-worker 请求路径不属于任何已注册工作空间（已拒绝）', {
        requestId,
        paths: pathsToCheck,
      });
      respond({
        type: 'file-io:resp',
        requestId,
        ok: false,
        error: { code: 'EBADREQ', message: '路径越界：文件读写请求不在已注册工作空间内' },
      });
      return;
    }

    const svc = this.fileIoService ?? getFileIoService();
    await handleFileIoRequestMsg(msg, respond, svc, { workspaceDir: owningWorkspaceDir });
  }

  /** 在当前已登记工作空间集合（MRU 优先）中查找容纳全部请求路径的工作空间根路径 */
  private findOwningWorkspaceDir(pathsToCheck: readonly string[]): string | null {
    if (pathsToCheck.length === 0) return null;
    const workspaces = Array.from(this.cachedWorkspaces.values()).reverse();
    for (const ws of workspaces) {
      if (
        pathsToCheck.every((p) => isInsideDir(ws.rootDir, p, { win32: PATH_SEMANTICS_WIN32 }))
      ) {
        return ws.rootDir;
      }
      const realRoot = safeRealpath(ws.rootDir);
      if (
        realRoot !== ws.rootDir &&
        pathsToCheck.every((p) => isInsideDir(realRoot, p, { win32: PATH_SEMANTICS_WIN32 }))
      ) {
        return realRoot;
      }
    }
    return null;
  }

  private async runFallbackSearch(
    _workspaceId: string,
    rootDir: string,
    query: string,
    channelKey: string,
    channelSeq: number,
    opts?: FileIndexSearchOptions,
  ): Promise<SearchResponse> {
    if (this.disposed || this.latestChannelSeq.get(channelKey) !== channelSeq) {
      return { ...EMPTY_SEARCH_RESPONSE };
    }

    // 同通道取消前一次降级磁盘扫描，防止主进程并跑多个并发 BFS
    const prevAbort = this.fallbackAborts.get(channelKey);
    prevAbort?.abort();
    const controller = new AbortController();
    this.fallbackAborts.set(channelKey, controller);

    try {
      let res: SearchResponse;
      if (this.fallbackSearchImpl !== undefined) {
        res = await this.fallbackSearchImpl(rootDir, query, opts, controller.signal);
      } else {
        const wsFs = new WorkspaceFS(rootDir);
        const meta = await wsFs.searchNamesWithMeta(
          query,
          opts?.limit,
          undefined,
          undefined,
          {
            dirPrefix: opts?.dirPrefix,
            rootOnly: opts?.rootOnly,
            signal: controller.signal,
          },
        );
        res = {
          hits: meta.hits,
          truncated: meta.truncated,
          totalMatched: meta.totalMatched,
          indexing: false,
        };
      }

      if (this.disposed || this.latestChannelSeq.get(channelKey) !== channelSeq) {
        return { ...EMPTY_SEARCH_RESPONSE };
      }
      return {
        hits: res.hits,
        truncated: res.truncated,
        totalMatched: res.totalMatched ?? res.hits.length,
        indexing: res.indexing ?? false,
      };
    } finally {
      if (this.fallbackAborts.get(channelKey) === controller) {
        this.fallbackAborts.delete(channelKey);
      }
    }
  }
}

let sharedManager: FileIndexManager | null = null;

/** 获取主进程共享文件索引管理器单例 */
export function getFileIndexManager(): FileIndexManager {
  if (sharedManager === null) {
    sharedManager = new FileIndexManager();
  }
  return sharedManager;
}

/** 仅供测试：关闭并重置共享文件索引管理器单例 */
export async function __resetFileIndexManagerForTest(): Promise<void> {
  const current = sharedManager;
  sharedManager = null;
  if (current !== null) {
    await current.shutdown(DEFAULT_SHUTDOWN_TIMEOUT_MS);
  }
}
