// electron/src/main/files/index/workspace-file-index.ts
//
// 纯内存工作空间文件索引引擎（spec §4.2.2–§4.2.4 & 附录 A R2/R3/R4）。
//
// 约束：
// - 本模块运行在独立 forked `file-index-worker`（ELECTRON_RUN_AS_NODE=1），严禁引入 `electron`。
// - 扫描前仅对 `rootDir` 调用一次 `fs.realpathSync`；队列式并发 BFS（SCAN_CONCURRENCY = 16）
//   读取 `fs.promises.readdir(abs, { withFileTypes: true })`，永不递归进入符号链接目录。
// - 首次扫描增量写入 `buildingEntries` 供冷启动部分快照即时检索（`indexing: true`）；
//   双缓冲重建期间保留已就绪 `entries` 不变，新扫描完成后原子替换，确保重建期零空窗。
// - `fs.watch` 回调严格按「祖先黑名单段 → `.gitignore` 重建判定 → 叶 `.git*` 过滤」顺序处理，
//   保证 `.gitignore` 变更必触发双缓冲重建，且不误丢与默认忽略目录同名的普通文件（如 `logs`、`build`）。

import fs from 'node:fs';
import path from 'node:path';
import {
  fuzzyFilterPaths,
  normalizeSearchPath,
  type PathCandidate,
} from '../../search/fuzzy-match';
import {
  hasAlwaysIgnoredPathSegment,
  isAlwaysHiddenEntry,
  isIgnoredByLayers,
  loadGitignoreLayer,
  type GitignoreLayer,
  type IgnoreLoadHooks,
} from './ignore-rules';

/** 单工作空间内存索引条目上限（忽略黑名单与 .gitignore 后计） */
export const MAX_INDEX_ENTRIES = 500_000;
/** BFS 并发读取目录数 */
export const SCAN_CONCURRENCY = 16;
/** `fs.watch` 事件防抖合并窗口（毫秒） */
export const WATCH_DEBOUNCE_MS = 300;
/** 单次变更路径数超过该阈值时切双缓冲全量重建（如 git checkout / pull 风暴） */
export const WATCH_REBUILD_THRESHOLD = 200;
/** `fs.watch` 降级模式下的惰性后台重扫间隔（毫秒） */
export const STALE_REFRESH_MS = 30_000;

/** 默认单次搜索返回上限（与 `file:searchNames` 既有契约一致） */
const DEFAULT_SEARCH_LIMIT = 200;

/** 自然序比较器（用于 `listFolderManifest` 浅层优先清单排序） */
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

export interface IndexSearchOptions {
  limit?: number;
  dirPrefix?: string;
  rootOnly?: boolean;
}

export interface IndexSearchResult {
  hits: Array<{ path: string; isDirectory: boolean }>;
  truncated: boolean;
  totalMatched: number;
  indexing: boolean;
}

export interface FolderManifestResult {
  entries: string[];
  totalFiles: number;
  totalDirs: number;
  truncated: boolean;
}

export interface WorkspaceFileIndexOptions {
  maxEntries?: number;
  enableWatch?: boolean;
  ignoreHooks?: IgnoreLoadHooks;
  onReady?: () => void;
}

interface ScanDirTask {
  absDir: string;
  relDir: string;
  depth: number;
  layers: readonly GitignoreLayer[];
}

interface BfsScanResult {
  entries: PathCandidate[];
  rootEntries: PathCandidate[];
  layersByDir: Map<string, GitignoreLayer>;
  truncated: boolean;
  rootTruncated: boolean;
  skippedEncrypted: boolean;
  aborted: boolean;
}

/** 读取 NodeJS.ErrnoException 的错误码 */
function getErrnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 规整相对路径为无首尾斜杠、正斜杠分隔形式；含任意 `..` 越界段时返回 `null`。
 */
function normalizeRelPath(raw: string): string | null {
  if (raw.length === 0) return '';
  const replaced = raw.includes('\\') ? raw.replace(/\\/g, '/') : raw;
  const parts = replaced.split('/');
  const clean: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    if (seg.length === 0 || seg === '.') continue;
    if (seg === '..') return null;
    clean.push(seg);
  }
  return clean.join('/');
}

/** 统计规范相对路径的深度（顶层条目为 0） */
function countSlashes(relPath: string): number {
  let count = 0;
  for (let i = 0; i < relPath.length; i++) {
    if (relPath.charCodeAt(i) === 0x2f) count++;
  }
  return count;
}

/** 构造带预归一小写路径与 basename 起始下标的索引条目 */
function makePathCandidate(relPath: string, isDirectory: boolean, depth?: number): PathCandidate {
  const lowerPath = normalizeSearchPath(relPath);
  const slashIdx =
    relPath.length === lowerPath.length ? relPath.lastIndexOf('/') : lowerPath.lastIndexOf('/');
  return {
    path: relPath,
    lowerPath,
    baseStart: slashIdx === -1 ? 0 : slashIdx + 1,
    depth: depth ?? countSlashes(relPath),
    isDirectory,
  };
}

/** `listFolderManifest` 浅层优先排序：depth ASC → isDirectory DESC → 自然序 → 码元序 */
function compareManifestEntries(a: PathCandidate, b: PathCandidate): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
  const nat = NATURAL_COLLATOR.compare(a.path, b.path);
  if (nat !== 0) return nat;
  if (a.path < b.path) return -1;
  if (a.path > b.path) return 1;
  return 0;
}

/** 判断相对路径的叶文件名是否为 `.gitignore` */
function isGitignoreBasename(basename: string): boolean {
  return basename.toLowerCase() === '.gitignore';
}

/** 拆分规范相对路径为父目录路径与叶名称 */
function splitParentAndBase(normRel: string): { parentRel: string; basename: string } {
  const slash = normRel.lastIndexOf('/');
  if (slash === -1) {
    return { parentRel: '', basename: normRel };
  }
  return {
    parentRel: normRel.slice(0, slash),
    basename: normRel.slice(slash + 1),
  };
}

/** 判断路径是否命中删除集合或任一待清子树前缀 */
function isRemovedPath(
  candidatePath: string,
  removedExact: ReadonlySet<string>,
  removedPrefixes: readonly string[],
): boolean {
  if (removedExact.has(candidatePath)) return true;
  for (let i = 0; i < removedPrefixes.length; i++) {
    if (candidatePath.startsWith(removedPrefixes[i]!)) {
      return true;
    }
  }
  return false;
}

/** 清理 Map 中精确匹配或属于子树前缀的 `.gitignore` 规则帧 */
function pruneLayersByPrefix(layersByDir: Map<string, GitignoreLayer>, relPath: string): void {
  const prefix = `${relPath}/`;
  for (const key of layersByDir.keys()) {
    if (key === relPath || key.startsWith(prefix)) {
      layersByDir.delete(key);
    }
  }
}

/** 清理本批 `upserts` 中目标路径自身（可选）及其全部子孙，防同批先写后删导致复活 */
function pruneUpserts(
  upserts: Map<string, PathCandidate>,
  relPath: string,
  includeSelf: boolean,
): void {
  if (includeSelf) {
    upserts.delete(relPath);
  }
  const prefix = `${relPath}/`;
  for (const key of upserts.keys()) {
    if (key.startsWith(prefix)) {
      upserts.delete(key);
    }
  }
}

/**
 * 纯内存工作空间文件索引引擎：
 * - 并发 BFS 扫描 + 多仓嵌套 `.gitignore` 栈 + 固定黑名单目录；
 * - 支持冷启动部分快照搜索、`rootOnly` 顶层直出、目录清单提取与双缓冲无空窗重建；
 * - 支持 OS 级递归 `fs.watch` 增量维护与异常降级（内部通知 + 30s 惰性重扫）。
 */
export class WorkspaceFileIndex {
  private readonly rootDir: string;
  private realRoot: string;
  private readonly maxEntries: number;
  private readonly enableWatch: boolean;
  private readonly ignoreHooks?: IgnoreLoadHooks;
  private readonly onReady?: () => void;

  /** 已就绪的原子只读索引缓冲 */
  private entries: PathCandidate[] = [];
  /** 已就绪的顶层（depth === 0）切片，供空 `@` `rootOnly` 快速直出 */
  private rootEntries: PathCandidate[] = [];
  /** 已就绪目录对应的 `.gitignore` 规则映射，供增量变更复用 */
  private layersByDir: Map<string, GitignoreLayer> = new Map();

  /** 首次扫描期间增量写入的部分快照，供冷启动超过 200ms 时即时返回 */
  private buildingEntries: PathCandidate[] = [];
  private buildingTruncated = false;

  private started = false;
  private ready = false;
  private disposed = false;
  private indexTruncated = false;
  private rootTruncated = false;
  private skippedEncryptedGitignore = false;

  private scanInFlight = false;
  /** 仅在全量扫描进行中且尚未进入原子提交前为 true，用于捕获扫描期间抵达的增量变更 */
  private capturingInFlightMutations = false;
  private activeScanGen = 0;
  private activeScanPromise: Promise<void> | null = null;
  private rebuildPending = false;
  private pendingRebuildPromise: Promise<void> | null = null;
  private resolvePendingRebuild: (() => void) | null = null;
  private lastFullScanAt = 0;

  /** 扫描期间抵达的增量变更路径，扫描提交后补齐，避免丢更新竞态 */
  private inFlightMutations: Set<string> = new Set();
  /** 串行化增量变更队列，防止并发读写 `entries` 冲突 */
  private mutationChain: Promise<void> = Promise.resolve();

  private watcher: fs.FSWatcher | null = null;
  private watchDegraded = false;
  private watchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingWatchPaths: Set<string> = new Set();
  private pendingWatchRebuild = false;

  constructor(rootDir: string, opts?: WorkspaceFileIndexOptions) {
    this.rootDir = path.resolve(rootDir);
    this.realRoot = this.rootDir;
    this.maxEntries =
      opts?.maxEntries !== undefined && Number.isFinite(opts.maxEntries)
        ? Math.max(0, Math.floor(opts.maxEntries))
        : MAX_INDEX_ENTRIES;
    this.enableWatch = opts?.enableWatch ?? true;
    this.ignoreHooks = opts?.ignoreHooks;
    this.onReady = opts?.onReady;
  }

  /** 启动索引：挂载文件监听并执行首次并发 BFS 扫描；已就绪且监听已停时重挂监听并触发后台双缓冲重建 */
  start(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.resolveRealRootOnce();

    if (!this.started) {
      this.started = true;
      this.mountWatcher();
      return this.launchScan(true);
    }

    // 首次扫描仍在途中：复用同一 Promise（若监听此前被停则恢复监听）
    if (!this.ready && this.activeScanPromise !== null) {
      this.mountWatcher();
      return this.activeScanPromise;
    }

    // 已就绪场景（如 LRU 切回缓存工作空间）：若监听曾停用则重新挂载并后台双缓冲刷新
    if (this.ready && this.enableWatch && this.watcher === null && !this.watchDegraded) {
      this.mountWatcher();
      this.scheduleRebuild();
    }
    return Promise.resolve();
  }

  isReady(): boolean {
    return this.ready && !this.disposed;
  }

  isIndexing(): boolean {
    return this.scanInFlight && !this.disposed;
  }

  hasSkippedEncryptedGitignore(): boolean {
    return this.skippedEncryptedGitignore;
  }

  /**
   * 模糊与跳词路径检索：
   * - `rootOnly: true`：已就绪读内存 `depth === 0` 切片；冷启动未就绪直接单层 `readdir('.')` + 根 `.gitignore`，毫秒级返回且 `indexing: false`；
   * - 常规检索：已就绪直查 `entries`（若 watch 已降级且距上次全量扫描超 `STALE_REFRESH_MS`，先秒回结果同时后台触发双缓冲重建）；
   *   冷启动构建中途直查 `buildingEntries` 并标 `indexing: true`。
   */
  async search(query: string, opts?: IndexSearchOptions): Promise<IndexSearchResult> {
    if (this.disposed) {
      return { hits: [], truncated: false, totalMatched: 0, indexing: false };
    }
    const limit = opts?.limit ?? DEFAULT_SEARCH_LIMIT;

    if (opts?.rootOnly) {
      if (this.ready) {
        this.maybeTriggerStaleRefresh();
        const filtered = fuzzyFilterPaths(this.rootEntries, query, {
          limit,
          dirPrefix: opts.dirPrefix,
        });
        return {
          hits: filtered.items.map((item) => ({
            path: item.path,
            isDirectory: item.isDirectory,
          })),
          truncated: this.rootTruncated,
          totalMatched: filtered.totalMatched,
          indexing: false,
        };
      }

      const rootCandidates = await this.scanRootOnlyOnce();
      if (this.disposed) {
        return { hits: [], truncated: false, totalMatched: 0, indexing: false };
      }
      const filtered = fuzzyFilterPaths(rootCandidates, query, {
        limit,
        dirPrefix: opts.dirPrefix,
      });
      return {
        hits: filtered.items.map((item) => ({
          path: item.path,
          isDirectory: item.isDirectory,
        })),
        truncated: false,
        totalMatched: filtered.totalMatched,
        indexing: false,
      };
    }

    if (this.ready) {
      this.maybeTriggerStaleRefresh();
      const filtered = fuzzyFilterPaths(this.entries, query, {
        limit,
        dirPrefix: opts?.dirPrefix,
      });
      return {
        hits: filtered.items.map((item) => ({
          path: item.path,
          isDirectory: item.isDirectory,
        })),
        truncated: this.indexTruncated,
        totalMatched: filtered.totalMatched,
        indexing: false,
      };
    }

    const filtered = fuzzyFilterPaths(this.buildingEntries, query, {
      limit,
      dirPrefix: opts?.dirPrefix,
    });
    return {
      hits: filtered.items.map((item) => ({
        path: item.path,
        isDirectory: item.isDirectory,
      })),
      truncated: this.buildingTruncated,
      totalMatched: filtered.totalMatched,
      indexing: this.scanInFlight,
    };
  }

  /**
   * 提取已就绪索引中指定文件夹的目录结构清单（浅层优先，子目录带尾 `/`）。
   * 索引未就绪、已销毁、路径非法或目标并非已索引目录时返回 `null`，交由调用方走磁盘兜底。
   */
  listFolderManifest(folderRelPath: string, maxEntries: number): FolderManifestResult | null {
    if (!this.ready || this.disposed) return null;
    const normFolder = normalizeRelPath(folderRelPath);
    if (normFolder === null || normFolder.length === 0) return null;

    const prefix = `${normFolder}/`;
    const prefixLen = prefix.length;
    let folderExistsAsDir = false;
    const descendants: PathCandidate[] = [];
    let totalFiles = 0;
    let totalDirs = 0;

    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (entry.path === normFolder) {
        if (entry.isDirectory) {
          folderExistsAsDir = true;
        }
        continue;
      }
      if (entry.path.length > prefixLen && entry.path.startsWith(prefix)) {
        descendants.push(entry);
        if (entry.isDirectory) {
          totalDirs++;
        } else {
          totalFiles++;
        }
      }
    }

    if (!folderExistsAsDir) return null;

    const safeMax = Number.isFinite(maxEntries) ? Math.max(0, Math.floor(maxEntries)) : descendants.length;
    const totalCount = totalFiles + totalDirs;
    const truncated = totalCount > safeMax || this.indexTruncated;

    if (safeMax === 0 || descendants.length === 0) {
      return {
        entries: [],
        totalFiles,
        totalDirs,
        truncated,
      };
    }

    descendants.sort(compareManifestEntries);
    const take = Math.min(safeMax, descendants.length);
    const entries = new Array<string>(take);
    for (let i = 0; i < take; i++) {
      const item = descendants[i]!;
      const rel = item.path.slice(prefixLen);
      entries[i] = item.isDirectory ? `${rel}/` : rel;
    }

    return {
      entries,
      totalFiles,
      totalDirs,
      truncated,
    };
  }

  /**
   * 内部写路径或外部触发的即时变更通知：
   * - 包含有效 `.gitignore` 或去重后变更数超过 `WATCH_REBUILD_THRESHOLD` → 触发双缓冲全量重建；
   * - 常规小批量变更 → 立即增量同步 `entries`（若同时有全量扫描在途，一并登记重放避免丢更新）。
   */
  notifyMutated(relPaths: readonly string[]): Promise<void> {
    if (this.disposed || relPaths.length === 0) {
      return Promise.resolve();
    }

    const filtered = new Set<string>();
    let needsFullRebuild = false;

    for (let i = 0; i < relPaths.length; i++) {
      const norm = normalizeRelPath(relPaths[i]!);
      if (norm === null || norm.length === 0) continue;

      const { parentRel, basename } = splitParentAndBase(norm);
      if (parentRel.length > 0 && hasAlwaysIgnoredPathSegment(parentRel)) {
        continue;
      }
      if (isGitignoreBasename(basename)) {
        needsFullRebuild = true;
        break;
      }
      if (isAlwaysHiddenEntry(basename, false)) {
        continue;
      }
      filtered.add(norm);
      if (filtered.size > WATCH_REBUILD_THRESHOLD) {
        needsFullRebuild = true;
        break;
      }
    }

    if (needsFullRebuild) {
      return this.requestRebuild();
    }
    if (filtered.size === 0) {
      return Promise.resolve();
    }

    const paths = Array.from(filtered);
    if (this.capturingInFlightMutations) {
      for (let i = 0; i < paths.length; i++) {
        this.inFlightMutations.add(paths[i]!);
      }
    }
    if (!this.ready) {
      return Promise.resolve();
    }
    return this.enqueueMutation(() => this.applyIncrementalMutations(paths, 'notify'));
  }

  /** 调度一次后台双缓冲全量重建（若已有扫描在途则合并为一次后续重建） */
  scheduleRebuild(): void {
    if (this.disposed) return;
    void this.requestRebuild();
  }

  /** 停止文件监听并清理待防抖队列（保留内存索引供 LRU 切回秒用） */
  stopWatcher(): void {
    if (this.watchDebounceTimer !== null) {
      clearTimeout(this.watchDebounceTimer);
      this.watchDebounceTimer = null;
    }
    this.pendingWatchPaths.clear();
    this.pendingWatchRebuild = false;

    if (this.watcher !== null) {
      const w = this.watcher;
      this.watcher = null;
      try {
        w.close();
      } catch {
        // 忽略关闭时的平台瞬态错误
      }
    }
  }

  /** 彻底销毁索引实例：中止在途扫描、停用监听并释放内存与挂起 Promise */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.activeScanGen++;
    this.stopWatcher();

    this.entries = [];
    this.rootEntries = [];
    this.buildingEntries = [];
    this.layersByDir.clear();
    this.inFlightMutations.clear();

    this.ready = false;
    this.scanInFlight = false;
    this.activeScanPromise = null;
    this.capturingInFlightMutations = false;
    this.rebuildPending = false;
    this.indexTruncated = false;
    this.rootTruncated = false;
    this.buildingTruncated = false;

    const resolvePending = this.resolvePendingRebuild;
    this.resolvePendingRebuild = null;
    this.pendingRebuildPromise = null;
    resolvePending?.();
  }

  /** 扫描前对 rootDir 执行一次 realpathSync 解析（失败时回退原绝对路径，不抛错） */
  private resolveRealRootOnce(): void {
    try {
      this.realRoot = fs.realpathSync(this.rootDir);
    } catch {
      this.realRoot = this.rootDir;
    }
  }

  /** watch 降级且距上次全量扫描超过 STALE_REFRESH_MS 时，后台异步双缓冲刷新 */
  private maybeTriggerStaleRefresh(): void {
    if (
      this.watchDegraded &&
      !this.scanInFlight &&
      !this.disposed &&
      Date.now() - this.lastFullScanAt >= STALE_REFRESH_MS
    ) {
      this.scheduleRebuild();
    }
  }

  /** 请求执行一次完整双缓冲重建，返回该次重建完成时落定的 Promise */
  private requestRebuild(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.started) {
      return this.start();
    }
    if (!this.scanInFlight) {
      return this.launchScan(!this.ready);
    }
    // 已有扫描在途：合并为一次紧随其后的完整重建，让等待方在新重建结束后落定
    this.rebuildPending = true;
    if (this.pendingRebuildPromise === null) {
      this.pendingRebuildPromise = new Promise<void>((resolve) => {
        this.resolvePendingRebuild = resolve;
      });
    }
    return this.pendingRebuildPromise;
  }

  /** 启动一轮并发 BFS 全量扫描（首次扫描写 buildingEntries，重建走独立双缓冲） */
  private launchScan(isInitial: boolean): Promise<void> {
    const scanGen = ++this.activeScanGen;
    this.scanInFlight = true;
    this.capturingInFlightMutations = true;
    this.inFlightMutations.clear();
    if (isInitial) {
      this.buildingEntries = [];
      this.buildingTruncated = false;
    }

    const promise = this.executeScanAndCommit(scanGen, isInitial);
    this.activeScanPromise = promise;
    return promise;
  }

  private async executeScanAndCommit(scanGen: number, isInitial: boolean): Promise<void> {
    let shouldNotifyReady = false;
    try {
      this.resolveRealRootOnce();
      const targetEntries = isInitial ? this.buildingEntries : [];
      const result = await this.runBfsScan(
        {
          absDir: this.realRoot,
          relDir: '',
          depth: 0,
          layers: [],
        },
        targetEntries,
        this.maxEntries,
        scanGen,
        isInitial,
      );

      if (this.disposed || scanGen !== this.activeScanGen || result.aborted) {
        return;
      }

      // 将双缓冲提交与在途变更重放整体纳入 mutationChain 串行执行：
      // 1. 确保早先启动的慢增量变更全部完成后再原子切换 entries / layersByDir，杜绝旧结果回写新缓冲；
      // 2. 切换后先置 capturingInFlightMutations = false 再重放，重放窗口内新抵达的变更直接排队在后且不泄漏。
      await this.enqueueMutation(async () => {
        if (this.disposed || scanGen !== this.activeScanGen) {
          return;
        }

        this.entries = result.entries;
        this.rootEntries = result.rootEntries;
        this.layersByDir = result.layersByDir;
        this.indexTruncated = result.truncated;
        this.rootTruncated = result.rootTruncated;
        this.skippedEncryptedGitignore = result.skippedEncrypted;
        this.buildingEntries = [];
        this.buildingTruncated = false;
        this.lastFullScanAt = Date.now();

        const wasReady = this.ready;
        this.ready = true;
        shouldNotifyReady = !wasReady;

        this.capturingInFlightMutations = false;
        if (this.inFlightMutations.size > 0 && !this.disposed) {
          const replay = Array.from(this.inFlightMutations);
          this.inFlightMutations.clear();
          if (replay.length > WATCH_REBUILD_THRESHOLD) {
            this.rebuildPending = true;
          } else {
            await this.applyIncrementalMutations(replay, 'notify');
          }
        }
      });
    } finally {
      if (scanGen === this.activeScanGen) {
        this.capturingInFlightMutations = false;
        this.scanInFlight = false;
        this.activeScanPromise = null;

        if (shouldNotifyReady && !this.disposed) {
          try {
            this.onReady?.();
          } catch {
            // 回调异常不得破坏索引状态机
          }
        }

        if (this.rebuildPending && !this.disposed && !this.scanInFlight) {
          this.rebuildPending = false;
          const resolvePending = this.resolvePendingRebuild;
          this.resolvePendingRebuild = null;
          this.pendingRebuildPromise = null;
          const followUp = this.launchScan(!this.ready);
          void followUp.finally(() => {
            resolvePending?.();
          });
        } else if (!this.rebuildPending) {
          const resolvePending = this.resolvePendingRebuild;
          this.resolvePendingRebuild = null;
          this.pendingRebuildPromise = null;
          resolvePending?.();
        }
      }
    }
  }

  /**
   * 队列式并发 BFS 扫描（`SCAN_CONCURRENCY = 16`）：
   * 兼供全量扫描（`relDir === ''`）与增量新增子树扫描复用。
   */
  private async runBfsScan(
    initialTask: ScanDirTask,
    targetEntries: PathCandidate[],
    entryLimit: number,
    scanGen: number | null,
    updateBuildingFlag: boolean,
  ): Promise<BfsScanResult> {
    const rootEntries: PathCandidate[] = [];
    const layersByDir = new Map<string, GitignoreLayer>();
    let truncated = false;
    let rootTruncated = false;
    let skippedEncrypted = false;

    const isAborted = (): boolean =>
      this.disposed || (scanGen !== null && scanGen !== this.activeScanGen);

    const shouldStop = (): boolean => isAborted() || truncated;

    const scanHooks: IgnoreLoadHooks = {
      readEncryptedFallback: this.ignoreHooks?.readEncryptedFallback,
      logWarn: this.ignoreHooks?.logWarn,
      onEncryptedSkipped: (absPath: string) => {
        skippedEncrypted = true;
        this.ignoreHooks?.onEncryptedSkipped?.(absPath);
      },
    };

    const queue: ScanDirTask[] = [initialTask];
    let queueHead = 0;

    const processDir = async (task: ScanDirTask): Promise<void> => {
      if (shouldStop()) return;

      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(task.absDir, { withFileTypes: true });
      } catch (err) {
        const code = getErrnoCode(err);
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTDIR') {
          this.ignoreHooks?.logWarn?.('读取目录失败，已跳过', {
            absDir: task.absDir,
            code,
            error: errorMessage(err),
          });
        }
        return;
      }
      if (shouldStop()) return;

      // 仅当目录内真实存在非目录形态 `.gitignore` 时才执行加载，省去 99% 无意义 stat
      let hasGitignore = false;
      for (let i = 0; i < dirents.length; i++) {
        const d = dirents[i]!;
        if (d.name === '.gitignore' && !d.isDirectory()) {
          hasGitignore = true;
          break;
        }
      }

      let layers = task.layers;
      if (hasGitignore) {
        const layer = await loadGitignoreLayer(task.absDir, task.relDir, scanHooks);
        if (shouldStop()) return;
        if (layer !== null) {
          layers = [...task.layers, layer];
          layersByDir.set(layer.baseRelDir, layer);
        }
      }

      for (let i = 0; i < dirents.length; i++) {
        if (shouldStop()) return;
        const d = dirents[i]!;
        const isSymlink = d.isSymbolicLink();
        const isDir = !isSymlink && d.isDirectory();
        if (!isDir && !isSymlink && !d.isFile()) continue;

        if (isAlwaysHiddenEntry(d.name, isDir)) continue;

        const relPath = task.relDir.length === 0 ? d.name : `${task.relDir}/${d.name}`;
        if (layers.length > 0 && isIgnoredByLayers(relPath, isDir, layers)) {
          continue;
        }

        if (targetEntries.length >= entryLimit) {
          truncated = true;
          if (task.depth === 0) {
            rootTruncated = true;
          }
          if (updateBuildingFlag) {
            this.buildingTruncated = true;
          }
          return;
        }

        const candidate = makePathCandidate(relPath, isDir, task.depth);
        targetEntries.push(candidate);
        if (task.depth === 0) {
          rootEntries.push(candidate);
        }

        // 符号链接目录绝不递归进入（isDir 已排除 isSymbolicLink）
        if (isDir) {
          queue.push({
            absDir: path.join(task.absDir, d.name),
            relDir: relPath,
            depth: task.depth + 1,
            layers,
          });
        }
      }
    };

    await new Promise<void>((resolve) => {
      let active = 0;
      let finished = false;

      const finish = (): void => {
        if (finished) return;
        finished = true;
        resolve();
      };

      const pump = (): void => {
        if (shouldStop()) {
          if (active === 0) finish();
          return;
        }
        while (active < SCAN_CONCURRENCY && queueHead < queue.length) {
          if (shouldStop()) break;
          const task = queue[queueHead++]!;
          if (queueHead > 4096 && queueHead * 2 >= queue.length) {
            queue.splice(0, queueHead);
            queueHead = 0;
          }
          active++;
          void processDir(task)
            .catch(() => {
              // processDir 已捕获常规 fs 异常，此处防止意外拒绝挂死池
            })
            .finally(() => {
              active--;
              if (shouldStop()) {
                if (active === 0) finish();
                return;
              }
              pump();
              if (active === 0 && queueHead >= queue.length) {
                finish();
              }
            });
        }
        if (active === 0) {
          finish();
        }
      };

      pump();
    });

    return {
      entries: targetEntries,
      rootEntries,
      layersByDir,
      truncated,
      rootTruncated,
      skippedEncrypted,
      aborted: isAborted(),
    };
  }

  /**
   * 单层扫描根目录并叠加固定黑名单 + 根 `.gitignore`（供冷启动未就绪时 `rootOnly: true` 秒出）。
   */
  private async scanRootOnlyOnce(): Promise<PathCandidate[]> {
    this.resolveRealRootOnce();
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(this.realRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    let hasGitignore = false;
    for (let i = 0; i < dirents.length; i++) {
      const d = dirents[i]!;
      if (d.name === '.gitignore' && !d.isDirectory()) {
        hasGitignore = true;
        break;
      }
    }

    const rootLayer = hasGitignore
      ? await loadGitignoreLayer(this.realRoot, '', this.ignoreHooks)
      : null;
    const layers = rootLayer !== null ? [rootLayer] : [];

    const out: PathCandidate[] = [];
    for (let i = 0; i < dirents.length; i++) {
      const d = dirents[i]!;
      const isSymlink = d.isSymbolicLink();
      const isDir = !isSymlink && d.isDirectory();
      if (!isDir && !isSymlink && !d.isFile()) continue;
      if (isAlwaysHiddenEntry(d.name, isDir)) continue;
      if (layers.length > 0 && isIgnoredByLayers(d.name, isDir, layers)) continue;
      out.push(makePathCandidate(d.name, isDir, 0));
    }
    return out;
  }

  /** 挂载 OS 级递归 `fs.watch`；失败自动降级并记 warn，不抛错 */
  private mountWatcher(): void {
    if (!this.enableWatch || this.disposed || this.watcher !== null || this.watchDegraded) {
      return;
    }
    try {
      const watcher = fs.watch(this.realRoot, { recursive: true }, (_eventType, filename) => {
        this.onWatchEvent(filename);
      });
      watcher.on('error', (err) => {
        this.degradeWatcher(err);
      });
      this.watcher = watcher;
    } catch (err) {
      this.degradeWatcher(err);
    }
  }

  private degradeWatcher(err: unknown): void {
    if (this.disposed || this.watchDegraded) return;
    this.watchDegraded = true;
    this.ignoreHooks?.logWarn?.('工作空间文件监听不可用，已降级为惰性重建模式', {
      rootDir: this.rootDir,
      code: getErrnoCode(err),
      error: errorMessage(err),
    });
    this.stopWatcher();
  }

  /**
   * 原始 `fs.watch` 事件回调：
   * 1. 先检查祖先目录段是否命中固定黑名单/隐藏目录（跳过 `node_modules/*`、`.git/*`、`target/*`）；
   * 2. 在丢弃前优先识别叶 `.gitignore` 变更 → 标记双缓冲全量重建；
   * 3. 仅过滤非 `.gitignore` 的 `.git*` 叶文件，不误伤与黑名单目录同名的普通文件（如 `logs`/`build`）。
   */
  private onWatchEvent(filename: string | Buffer | null): void {
    if (this.disposed) return;

    if (filename === null || filename === undefined) {
      this.pendingWatchRebuild = true;
      this.pendingWatchPaths.clear();
      this.armWatchDebounce();
      return;
    }

    const raw = typeof filename === 'string' ? filename : filename.toString('utf-8');
    const norm = normalizeRelPath(raw);
    if (norm === null || norm.length === 0) return;

    const { parentRel, basename } = splitParentAndBase(norm);
    // 祖先目录段确定为目录，直接用路径段快速过滤高频构建目录内事件
    if (parentRel.length > 0 && hasAlwaysIgnoredPathSegment(parentRel)) {
      return;
    }

    // 必须在叶过滤之前捕获 `.gitignore` 变更以触发双缓冲重建
    if (isGitignoreBasename(basename)) {
      this.pendingWatchRebuild = true;
      this.pendingWatchPaths.clear();
      this.armWatchDebounce();
      return;
    }

    // 非 `.gitignore` 的 `.git*` 叶隐藏项直接丢弃；普通同名文件如 `logs` 保留给防抖后 lstat 判定
    if (isAlwaysHiddenEntry(basename, false)) {
      return;
    }

    if (!this.pendingWatchRebuild) {
      this.pendingWatchPaths.add(norm);
      if (this.pendingWatchPaths.size > WATCH_REBUILD_THRESHOLD) {
        this.pendingWatchRebuild = true;
        this.pendingWatchPaths.clear();
      }
    }

    this.armWatchDebounce();
  }

  private armWatchDebounce(): void {
    if (this.disposed) return;
    if (this.watchDebounceTimer !== null) {
      clearTimeout(this.watchDebounceTimer);
    }
    this.watchDebounceTimer = setTimeout(() => {
      this.watchDebounceTimer = null;
      void this.flushWatchEvents();
    }, WATCH_DEBOUNCE_MS);
  }

  private async flushWatchEvents(): Promise<void> {
    if (this.disposed) return;

    const needsRebuild =
      this.pendingWatchRebuild || this.pendingWatchPaths.size > WATCH_REBUILD_THRESHOLD;
    const paths = needsRebuild ? [] : Array.from(this.pendingWatchPaths);
    this.pendingWatchRebuild = false;
    this.pendingWatchPaths.clear();

    if (needsRebuild) {
      this.scheduleRebuild();
      return;
    }
    if (paths.length === 0) return;

    if (this.capturingInFlightMutations) {
      for (let i = 0; i < paths.length; i++) {
        this.inFlightMutations.add(paths[i]!);
      }
    }
    if (!this.ready) return;

    await this.enqueueMutation(() => this.applyIncrementalMutations(paths, 'watch'));
  }

  private enqueueMutation(task: () => Promise<void>): Promise<void> {
    const next = this.mutationChain.then(task, task);
    this.mutationChain = next.catch(() => {
      // 串行链自身不传播异常，避免阻塞后续变更
    });
    return next;
  }

  /**
   * 收集目标路径自根向内所有祖先目录对应的 `.gitignore` 规则帧，并校验任一祖先目录本身
   * 是否已被固定黑名单或外层 `.gitignore` 忽略（与 BFS 目录剪枝语义严格一致）。
   */
  private collectAncestorContext(normRel: string): {
    ignoredByAncestor: boolean;
    ancestors: string[];
    layers: GitignoreLayer[];
  } {
    const parts = normRel.split('/');
    const ancestors: string[] = [];
    const layers: GitignoreLayer[] = [];

    const rootLayer = this.layersByDir.get('');
    if (rootLayer !== undefined) {
      layers.push(rootLayer);
    }

    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      acc = i === 0 ? seg : `${acc}/${seg}`;
      if (isAlwaysHiddenEntry(seg, true)) {
        return { ignoredByAncestor: true, ancestors, layers };
      }
      if (layers.length > 0 && isIgnoredByLayers(acc, true, layers)) {
        return { ignoredByAncestor: true, ancestors, layers };
      }
      ancestors.push(acc);
      const dirLayer = this.layersByDir.get(acc);
      if (dirLayer !== undefined) {
        layers.push(dirLayer);
      }
    }

    return { ignoredByAncestor: false, ancestors, layers };
  }

  /** 扫描新增或类型变更目录的子树，并将条目、规则帧、截断与密文跳过状态同步到当前索引 */
  private async scanAndMergeSubtree(
    absDir: string,
    relDir: string,
    childDepth: number,
    layers: readonly GitignoreLayer[],
    upserts: Map<string, PathCandidate>,
  ): Promise<void> {
    const subResult = await this.runBfsScan(
      {
        absDir,
        relDir,
        depth: childDepth,
        layers,
      },
      [],
      Math.max(0, this.maxEntries),
      null,
      false,
    );
    if (this.disposed) return;
    for (const [k, v] of subResult.layersByDir) {
      this.layersByDir.set(k, v);
    }
    for (let si = 0; si < subResult.entries.length; si++) {
      const item = subResult.entries[si]!;
      upserts.set(item.path, item);
    }
    if (subResult.truncated) {
      this.indexTruncated = true;
    }
    if (subResult.skippedEncrypted) {
      this.skippedEncryptedGitignore = true;
    }
  }

  /** 增量同步 ≤ WATCH_REBUILD_THRESHOLD 条路径变更至已就绪 `entries` */
  private async applyIncrementalMutations(
    paths: readonly string[],
    source: 'notify' | 'watch',
  ): Promise<void> {
    if (this.disposed || !this.ready || paths.length === 0) return;

    const pathSet = new Set(paths);
    const existingDirPaths = new Set<string>();
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.isDirectory && pathSet.has(e.path)) {
        existingDirPaths.add(e.path);
      }
    }

    const removedExact = new Set<string>();
    const removedPrefixes: string[] = [];
    const upserts = new Map<string, PathCandidate>();
    // 批内祖先目录真目录校验缓存（防穿透符号链接祖先目录造成越界或目录环）
    const validDirAncestors = new Map<string, boolean>();

    const markRemoved = (relPath: string): void => {
      removedExact.add(relPath);
      removedPrefixes.push(`${relPath}/`);
      pruneLayersByPrefix(this.layersByDir, relPath);
      pruneUpserts(upserts, relPath, true);
      validDirAncestors.set(relPath, false);
    };

    for (let i = 0; i < paths.length; i++) {
      if (this.disposed) return;
      const relPath = paths[i]!;
      const { ignoredByAncestor, ancestors, layers } = this.collectAncestorContext(relPath);
      if (ignoredByAncestor) {
        markRemoved(relPath);
        continue;
      }

      // 逐段 lstat 核验全部祖先均为真实目录而非符号链接，防止 OS 沿中间符号链接逃逸或入环
      let ancestorBlocked = false;
      for (let ai = 0; ai < ancestors.length; ai++) {
        const anc = ancestors[ai]!;
        let validDir = validDirAncestors.get(anc);
        if (validDir === undefined) {
          try {
            const ancStat = await fs.promises.lstat(path.join(this.realRoot, anc));
            validDir = !ancStat.isSymbolicLink() && ancStat.isDirectory();
          } catch {
            validDir = false;
          }
          if (this.disposed) return;
          validDirAncestors.set(anc, validDir);
        }
        if (!validDir) {
          markRemoved(relPath);
          ancestorBlocked = true;
          break;
        }
      }
      if (ancestorBlocked) {
        continue;
      }

      const absPath = path.join(this.realRoot, relPath);
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(absPath);
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          markRemoved(relPath);
        }
        continue;
      }
      if (this.disposed) return;

      const isSymlink = stat.isSymbolicLink();
      const isDir = !isSymlink && stat.isDirectory();
      if (!isDir && !isSymlink && !stat.isFile()) {
        continue;
      }

      const { basename } = splitParentAndBase(relPath);
      if (isAlwaysHiddenEntry(basename, isDir)) {
        markRemoved(relPath);
        continue;
      }
      if (layers.length > 0 && isIgnoredByLayers(relPath, isDir, layers)) {
        markRemoved(relPath);
        continue;
      }

      // 确保缺失的祖先目录也被收录（已通过上述逐段真实目录 lstat 校验）
      for (let ai = 0; ai < ancestors.length; ai++) {
        const anc = ancestors[ai]!;
        if (!upserts.has(anc)) {
          upserts.set(anc, makePathCandidate(anc, true, ai));
        }
      }

      const depth = ancestors.length;
      upserts.set(relPath, makePathCandidate(relPath, isDir, depth));

      if (!isDir) {
        // 若同名路径此前为目录，清除其全部旧子孙（含同批早先写入 upserts 的子孙）
        removedPrefixes.push(`${relPath}/`);
        pruneLayersByPrefix(this.layersByDir, relPath);
        pruneUpserts(upserts, relPath, false);
        validDirAncestors.set(relPath, false);
        continue;
      }
      validDirAncestors.set(relPath, true);

      // 目录处理：显式 notify 或新发现目录做局部子树 BFS 补扫；watch 触发的既有目录仅核对直接子项
      if (source === 'notify' || !existingDirPaths.has(relPath)) {
        removedPrefixes.push(`${relPath}/`);
        pruneLayersByPrefix(this.layersByDir, relPath);
        pruneUpserts(upserts, relPath, false);
        await this.scanAndMergeSubtree(absPath, relPath, depth + 1, layers, upserts);
        if (this.disposed) return;
      } else {
        await this.syncExistingDirDirectChildren(
          absPath,
          relPath,
          depth,
          layers,
          removedExact,
          removedPrefixes,
          upserts,
        );
      }
    }

    if (this.disposed) return;

    const nextEntries: PathCandidate[] = [];
    const nextRootEntries: PathCandidate[] = [];

    for (let i = 0; i < this.entries.length; i++) {
      const existing = this.entries[i]!;
      if (isRemovedPath(existing.path, removedExact, removedPrefixes)) {
        continue;
      }
      const replacement = upserts.get(existing.path);
      const kept = replacement ?? existing;
      if (replacement !== undefined) {
        upserts.delete(existing.path);
      }
      nextEntries.push(kept);
      if (kept.depth === 0) {
        nextRootEntries.push(kept);
      }
    }

    for (const added of upserts.values()) {
      if (nextEntries.length >= this.maxEntries) {
        this.indexTruncated = true;
        if (added.depth === 0) {
          this.rootTruncated = true;
        }
        break;
      }
      nextEntries.push(added);
      if (added.depth === 0) {
        nextRootEntries.push(added);
      }
    }

    this.entries = nextEntries;
    this.rootEntries = nextRootEntries;
  }

  /** 对 watch 命中的既有目录执行轻量单层核对，仅对新出现的子目录补扫子树，避免重扫超大目录 */
  private async syncExistingDirDirectChildren(
    absDir: string,
    relDir: string,
    dirDepth: number,
    ancestorLayers: readonly GitignoreLayer[],
    removedExact: Set<string>,
    removedPrefixes: string[],
    upserts: Map<string, PathCandidate>,
  ): Promise<void> {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        removedExact.add(relDir);
        removedPrefixes.push(`${relDir}/`);
        pruneLayersByPrefix(this.layersByDir, relDir);
        pruneUpserts(upserts, relDir, true);
      }
      return;
    }
    if (this.disposed) return;

    const dirLayer = this.layersByDir.get(relDir);
    const layers = dirLayer !== undefined ? [...ancestorLayers, dirLayer] : ancestorLayers;
    const prefix = `${relDir}/`;
    const childDepth = dirDepth + 1;

    const existingDirect = new Map<string, boolean>();
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (e.depth === childDepth && e.path.startsWith(prefix)) {
        existingDirect.set(e.path, e.isDirectory);
      }
    }

    const seenNow = new Set<string>();
    for (let i = 0; i < dirents.length; i++) {
      if (this.disposed) return;
      const d = dirents[i]!;
      const isSymlink = d.isSymbolicLink();
      const isDir = !isSymlink && d.isDirectory();
      if (!isDir && !isSymlink && !d.isFile()) continue;
      if (isAlwaysHiddenEntry(d.name, isDir)) continue;

      const childRel = `${prefix}${d.name}`;
      if (layers.length > 0 && isIgnoredByLayers(childRel, isDir, layers)) continue;

      seenNow.add(childRel);
      const prevIsDir = existingDirect.get(childRel);
      if (prevIsDir === undefined) {
        upserts.set(childRel, makePathCandidate(childRel, isDir, childDepth));
        if (isDir) {
          await this.scanAndMergeSubtree(
            path.join(absDir, d.name),
            childRel,
            childDepth + 1,
            layers,
            upserts,
          );
          if (this.disposed) return;
        }
      } else if (prevIsDir !== isDir) {
        upserts.set(childRel, makePathCandidate(childRel, isDir, childDepth));
        removedPrefixes.push(`${childRel}/`);
        pruneLayersByPrefix(this.layersByDir, childRel);
        pruneUpserts(upserts, childRel, false);
        if (isDir) {
          // 文件或符号链接被替换为真实目录：补扫新目录全部子孙
          await this.scanAndMergeSubtree(
            path.join(absDir, d.name),
            childRel,
            childDepth + 1,
            layers,
            upserts,
          );
          if (this.disposed) return;
        }
      }
    }

    for (const oldChild of existingDirect.keys()) {
      if (!seenNow.has(oldChild)) {
        removedExact.add(oldChild);
        removedPrefixes.push(`${oldChild}/`);
        pruneLayersByPrefix(this.layersByDir, oldChild);
        pruneUpserts(upserts, oldChild, true);
      }
    }
  }
}
