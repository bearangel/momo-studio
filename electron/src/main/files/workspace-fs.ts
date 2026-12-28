// electron/src/main/files/workspace-fs.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isInsideDir, PATH_SEMANTICS_WIN32 } from '../platform/paths';
import {
  foldForCompare,
  isHardForbiddenPath,
  nfcIfDarwin,
} from '../sandbox/permissions/hard-boundaries';
import {
  matchProtectedConfigAncestor,
  matchProtectedConfigEntry,
  resolveWorkspaceGitProtectedPaths,
} from '../sandbox/permissions/protected-configs';
import type {
  HardForbiddenHit,
  PermissionPathAllow,
  PermissionPathTarget,
} from '../sandbox/permissions/types';
import {
  fuzzyFilterPaths,
  normalizeSearchPath,
  type PathCandidate,
} from '../search/fuzzy-match';
import { DirectContentIo } from './file-io/content-io';
import type { ContentIo } from './file-io/types';
import {
  isAlwaysHiddenEntry,
  isIgnoredByLayers,
  loadGitignoreLayer,
  type GitignoreLayer,
  type IgnoreLoadHooks,
} from './index/ignore-rules';
import { SCAN_CONCURRENCY } from './index/workspace-file-index';

export interface DirEntry {
  name: string;
  isDirectory: boolean;
  size: number;
}

/** 文件名搜索命中项（file:searchNames 返回行） */
export interface SearchHit {
  /** 相对 workspace 根的全路径（含目录前缀，'/' 分隔） */
  path: string;
  isDirectory: boolean;
}

/**
 * 文件名搜索结果（file:searchNames 返回形状，spec §4.2.5）。
 * truncated 只表达「遍历预算/上限/中止信号提前结束、结果可能不完整」；结果数达到 limit
 * 属正常截断（truncated=false），UI 侧用各自的结果上限提示表达。
 */
export interface SearchResponse {
  hits: SearchHit[];
  truncated: boolean;
  /** 匹配总数（可选，兼容既有仅断言 `{ hits, truncated }` 的调用方） */
  totalMatched?: number;
  /** 首次文件索引仍在后台构建中（可选，主进程兜底扫盘不置 true） */
  indexing?: boolean;
}

/** `WorkspaceFS.searchNames` / `searchNamesWithMeta` 可选搜索参数 */
export interface SearchNamesOptions {
  /** 显式目录范围限定（不含尾斜杠，仅返回该目录后代） */
  dirPrefix?: string;
  /** 仅读取工作空间根目录一层并叠加过滤规则（空 `@` 菜单兜底路径） */
  rootOnly?: boolean;
  /** 外部取消信号：中止时安全返回已有/空结果并置 `truncated: true`，不抛错 */
  signal?: AbortSignal;
}

/** 带精确匹配总数的搜索结果（供 `FileIndexManager` 熔断降级路径消费） */
export interface SearchResponseWithMeta extends SearchResponse {
  totalMatched: number;
}

interface SearchBfsTask {
  absDir: string;
  relDir: string;
  depth: number;
  layers: readonly GitignoreLayer[];
}

/** searchNames 默认结果上限（spec §5.1） */
const SEARCH_LIMIT_DEFAULT = 200;
/**
 * searchNames 遍历时间预算（毫秒，2026-11-11 方案 C）。取代旧「条目数 10000」
 * 预算：DFS 顺序下单个大目录就能吃光条目预算（生产实证 ws2 `.momo-scratch`
 * 有 11,604 条 → 后续目录永不访问，搜索静默 0 命中）。时间预算直接对齐
 * 「防病态目录拖死主进程」的原始目标，且不随目录密度失真。
 */
const SEARCH_TIME_BUDGET_MS = 1500;
/** 条目数绝对兜底：防毫秒级 readdir 的超巨型目录绕过时间预算语义。
 *  取 100 万——本仓库实测 269,639 条遍历约 0.9s（< 时间预算），
 *  兜底不得先于时间预算把正常大仓库截断。 */
const SEARCH_TRAVERSAL_CAP_DEFAULT = 1_000_000;

/** 构造带预归一路径与 basename 起始下标的 `PathCandidate` */
function makeSearchCandidate(relPath: string, isDirectory: boolean, depth: number): PathCandidate {
  const lowerPath = normalizeSearchPath(relPath);
  const slashIdx =
    relPath.length === lowerPath.length ? relPath.lastIndexOf('/') : lowerPath.lastIndexOf('/');
  return {
    path: relPath,
    lowerPath,
    baseStart: slashIdx === -1 ? 0 : slashIdx + 1,
    depth,
    isDirectory,
  };
}

// 模块级默认内容通道（主进程/子进程 boot 时设定；未设定 = direct 行为）：
let defaultContentIo: ContentIo | null = null;

/** 设置模块级默认内容通道（spec §5.3：主进程与 runtime 子进程各设一次） */
export function setDefaultContentIo(io: ContentIo | null): void {
  defaultContentIo = io;
}

/** 仅供测试：读取当前模块默认内容通道 */
export function getDefaultContentIoForTest(): ContentIo | null {
  return defaultContentIo;
}

/** 硬边界错误（设计 2026-12-26 §6.1）：H1 凭据读/写、H2 系统目录写、H4 工作空间 .momo 写——不可授权 */
export class HardBoundaryError extends Error {
  readonly hit: HardForbiddenHit;
  readonly requestedPath: string;
  constructor(requestedPath: string, hit: HardForbiddenHit) {
    super(`硬边界禁止访问: ${requestedPath}（不可授权：${hit.kind}）`);
    this.name = 'HardBoundaryError';
    this.hit = hit;
    this.requestedPath = requestedPath;
  }
}

/** 受保护配置写错误（设计 2026-12-26 §7.4）：受保护但可审批——无匹配 permissionAllows 时抛 */
export class ProtectedConfigWriteError extends Error {
  readonly target: PermissionPathTarget;
  constructor(target: PermissionPathTarget) {
    super(`受保护配置路径禁止写入: ${target.display}`);
    this.name = 'ProtectedConfigWriteError';
    this.target = target;
  }
}

/** 符号链接解析的跳数上限（POSIX SYMLOOP_MAX 同值）：超过视为循环，解析器回 null、调用方退化保持改前的判法 */
const SYMLINK_HOP_LIMIT = 40;

/** lstat 语义的「存在」：符号链接自身在就算——目标不存在的悬空链接，existsSync（跟随链接）会判成不存在 */
function lstatExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把一条绝对路径解析成「不含符号链接」的形态，不存在的尾段原样保留（2026-12-22 整分支评审 I2）。
 * 与 fs.realpathSync 只差一点：**悬空链接（目标尚不存在）也解析**——realpathSync 对它抛 ENOENT，
 * 而改前的最近存在祖先上溯用 existsSync，跟随链接把悬空链接判成「不存在」、当成普通的不存在路径名跳过，
 * canonical 于是停在链接自身上：在工作空间里 `ln -s ~/.zlogout alias` 之后 `writeFile(alias)` 一路放行、
 * 跟着链接把目标建出来（自启动位置与工作空间外的任意位置都写得成，无卡、无提示）。逐段解析后，
 * 悬空链接与指向已存在目标的链接同一判法——自启动判定、extra 根判定、逃逸检查三处同时受益。
 * 逐段做而不是「最近存在祖先 + realpath」：链接可以在路径中段，`..` 只能相对已解析的目录消解。
 * 返回 null = 解析不了，调用方退化保持改前的判法（existsSync 上溯 + realpathSync）：
 *   - win32 一律不解析（junction、`\\?\` 长路径前缀、盘符别名的解析形态本分支不处理——行为不劣于改前）；
 *     判据同时看 `process.platform` 与路径语义（`PATH_SEMANTICS_WIN32`）——win32 单测用 `vi.mock('node:path')`
 *     注入 win32 路径对象、`process.platform` 仍是宿主平台，模拟的 NTFS 只挂在 `existsSync` / `realpathSync` 上，
 *     解析器在这里一跑就会绕过模拟、走到真实 fs；
 *   - lstat / readlink 抛 ENOENT / ENOTDIR 之外的错误（EACCES 等），或跳数超过上限（循环链接），
 *     或链接目标为空 / readlink 不支持（某些平台的魔术链接）。
 */
function resolveThroughSymlinks(absPath: string): string | null {
  if (process.platform === 'win32' || PATH_SEMANTICS_WIN32) return null;
  const segmentsOf = (p: string, from: number): string[] =>
    p.slice(from).split(path.sep).filter((seg) => seg.length > 0 && seg !== '.');
  const root = path.parse(absPath).root;
  let resolved = root;
  const queue = segmentsOf(absPath, root.length);
  let hops = 0;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    // resolved 不含链接，`..` 相对它消解就是内核的语义
    if (seg === '..') {
      resolved = path.dirname(resolved);
      continue;
    }
    const next = path.join(resolved, seg);
    let isLink: boolean;
    try {
      isLink = fs.lstatSync(next).isSymbolicLink();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // 这一段不存在：它后面的段都无从是链接，原样接上
      if (code === 'ENOENT' || code === 'ENOTDIR') return path.join(next, ...queue);
      return null;
    }
    if (!isLink) {
      resolved = next;
      continue;
    }
    hops += 1;
    if (hops > SYMLINK_HOP_LIMIT) return null;
    let target: string;
    try {
      target = fs.readlinkSync(next);
    } catch {
      return null;
    }
    if (target.length === 0) return null;
    // 相对目标按链接所在目录解析（链接名已出队，resolved 就是它所在的目录）；绝对目标从目标 的根重新走
    if (path.isAbsolute(target)) resolved = path.parse(target).root;
    queue.unshift(...segmentsOf(target, path.isAbsolute(target) ? path.parse(target).root.length : 0));
  }
  return resolved;
}

/**
 * 应用层文件系统沙箱。强制所有路径在 workspace 目录内。
 * 这是 OS 级沙箱（namespace / sandbox-exec）之外的应用层防线（M3 会加 OS 级）。
 */
export class WorkspaceFS {
  /** 写授权扩展根（spec 2026-10-03 hard-gate §6）：realpath 归一去重；默认空 = 既有行为 */
  private extraRootDirs: string[] = [];
  /** 权限闸写入的允许路径（替换语义）：精确 / 子树写允许，含受保护配置与外部路径准入 */
  private permissionAllows: Array<{ path: string; match: 'exact' | 'subtree' }> = [];
  /** 工作空间 git hooks / config 受保护路径缓存（首次写模式惰性解析；工作空间固定） */
  private workspaceProtectedCache: string[] | null = null;
  private rootCanonicalCache: string | null = null;
  private readonly rootDir: string;
  private readonly injectedContentIo: ContentIo | null;

  constructor(rootDir: string, opts?: { contentIo?: ContentIo }) {
    this.rootDir = path.resolve(rootDir);
    this.injectedContentIo = opts?.contentIo ?? null;
  }

  /** 内容读写通道解析：注入 > 模块默认 > direct(strict) */
  private contentIo(): ContentIo {
    return this.injectedContentIo ?? defaultContentIo ?? new DirectContentIo(true);
  }

  /** 设置写授权扩展根（子进程工具侧 covered 后注入有效策略 extraDirs） */
  setExtraRootDirs(dirs: string[]): void {
    const norm = dirs.map((d) => {
      try {
        return fs.realpathSync(d);
      } catch {
        return path.resolve(d);
      }
    });
    this.extraRootDirs = [...new Set(norm)];
  }

  /**
   * 设置权限闸允许路径（设计 2026-12-26 §11，替换语义）：每次调用整体替换，精确 / 子树写允许
   * （受保护配置与外部路径准入、`.git` meta 例外）。路径在此归一（resolveCanonicalPath），
   * 匹配时按平台折叠（darwin NFC + 小写）比对。
   */
  setPermissionAllows(allows: PermissionPathAllow[]): void {
    const seen = new Set<string>();
    const normalized: Array<{ path: string; match: 'exact' | 'subtree' }> = [];
    for (const allow of Array.isArray(allows) ? allows : []) {
      if (typeof allow?.path !== 'string' || allow.path.length === 0 || allow.path.includes('\0')) continue;
      const match: 'exact' | 'subtree' = allow.match === 'subtree' ? 'subtree' : 'exact';
      const abs = path.isAbsolute(allow.path) ? allow.path : path.join(this.rootDir, allow.path);
      let canonical: string;
      try {
        canonical = this.resolveCanonicalPath(abs);
      } catch {
        canonical = path.resolve(abs);
      }
      const key = `${foldForCompare(canonical, process.platform)}|${match}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({ path: canonical, match });
    }
    this.permissionAllows = normalized;
  }

  /** 工作空间内 git hooks / config 受保护路径（首次惰性解析并缓存到实例；失败降级空数组） */
  workspaceProtectedPaths(): string[] {
    if (this.workspaceProtectedCache === null) {
      try {
        this.workspaceProtectedCache = resolveWorkspaceGitProtectedPaths(this.rootDir);
      } catch {
        this.workspaceProtectedCache = [];
      }
    }
    return this.workspaceProtectedCache;
  }

  /** 根目录的规范路径（缓存；循环链接等解析失败退化 path.resolve） */
  private canonicalRoot(): string {
    if (this.rootCanonicalCache === null) {
      this.rootCanonicalCache = this.resolveCanonicalPath(this.rootDir);
    }
    return this.rootCanonicalCache;
  }

  private withinAllow(foldedTarget: string, pathRoot: string, match: 'exact' | 'subtree'): boolean {
    if (foldedTarget === pathRoot) return true;
    if (match !== 'subtree') return false;
    const prefix = pathRoot.endsWith(path.sep) ? pathRoot : `${pathRoot}${path.sep}`;
    return foldedTarget.startsWith(prefix);
  }

  /** 权限闸允许路径匹配（internal；op 保留位，Phase 1 仅写允许） */
  private matchPermissionAllow(canonical: string, _op?: 'read' | 'write'): boolean {
    const folded = foldForCompare(canonical, process.platform);
    return this.permissionAllows.some((allow) =>
      this.withinAllow(folded, foldForCompare(allow.path, process.platform), allow.match),
    );
  }

  /**
   * `.git` meta 例外只认显式落在 .git 内部的允许（.git/hooks / .git/config 等）：宽工作空间子树
   * 允许（allows 含 workspace）不放开 .git 其余内部（设计 §6.1 / §7.5）。
   */
  private matchGitMetaAllow(canonical: string): boolean {
    if (!this.matchPermissionAllow(canonical)) return false;
    const gitRoot = foldForCompare(path.join(this.canonicalRoot(), '.git'), process.platform);
    const gitPrefix = gitRoot.endsWith(path.sep) ? gitRoot : `${gitRoot}${path.sep}`;
    const foldedTarget = foldForCompare(canonical, process.platform);
    return this.permissionAllows.some((allow) => {
      const root = foldForCompare(allow.path, process.platform);
      if (!root.startsWith(gitPrefix)) return false;
      return this.withinAllow(foldedTarget, root, allow.match);
    });
  }

  /**
   * 受保护配置的 allow 精度约束（评审 Important 2）：正向受保护目标只接受锚定在受保护条目自身或
   * 条目之内的 permissionAllows（兼容精确 / subtree 匹配）；宽允许（~、~/.config、~/Library、
   * 工作空间根、/）与 extra 根都不放开受保护条目。extra 根不在 permissionAllows 里，天然不参与。
   */
  private matchProtectedConfigAllow(
    canonical: string,
    home: string,
    protectedPaths: string[],
  ): boolean {
    const matched = matchProtectedConfigEntry(canonical, home, protectedPaths);
    if (matched === null) return false;
    const entryFold = foldForCompare(matched.canonical, process.platform);
    const entryPrefix = entryFold.endsWith(path.sep) ? entryFold : `${entryFold}${path.sep}`;
    const foldedTarget = foldForCompare(canonical, process.platform);
    return this.permissionAllows.some((allow) => {
      const allowRoot = foldForCompare(allow.path, process.platform);
      const anchored = matched.match === 'exact'
        ? allowRoot === entryFold
        : allowRoot === entryFold || allowRoot.startsWith(entryPrefix);
      if (!anchored) return false;
      return this.withinAllow(foldedTarget, allowRoot, allow.match);
    });
  }

  /**
   * 规范路径解析（设计 2026-12-26 §11）：复用逐段符号链接解析（悬空链接也解析——见
   * resolveThroughSymlinks）与既有退化逻辑（win32 / 循环 / 异常时最近 existsSync 祖先上溯 +
   * realpathSync）；不抛越界错误。darwin 归一到 NFC，供权限闸与匹配层共用。
   */
  resolveCanonicalPath(relativeOrAbsolutePath: string): string {
    const abs = path.isAbsolute(relativeOrAbsolutePath)
      ? relativeOrAbsolutePath
      : path.join(this.rootDir, relativeOrAbsolutePath);
    const normalized = path.normalize(abs);
    const resolved = resolveThroughSymlinks(normalized);
    let canonical = normalized;
    if (resolved !== null) {
      canonical = resolved;
    } else {
      let canonAnchor = normalized;
      while (canonAnchor !== path.dirname(canonAnchor) && !fs.existsSync(canonAnchor)) {
        canonAnchor = path.dirname(canonAnchor);
      }
      if (fs.existsSync(canonAnchor)) {
        try {
          canonical = path.join(fs.realpathSync(canonAnchor), normalized.slice(canonAnchor.length));
        } catch {
          // 退化保持 normalized
        }
      }
    }
    return nfcIfDarwin(canonical);
  }

  /**
   * 验证路径在 workspace / extra 根 / 权限允许路径内，返回绝对路径（normalized——后续 fs 调用
   * 原生解析 symlink；不改 readTracker / journal 的键形态）。
   *
   * 顺序（设计 2026-12-26 §6 / §7.5 / §11）：① canonical；② 硬边界（H1 凭据读/写、H2 系统目录写、
   * H4 工作空间 .momo 写，任何根 / 允许路径都盖不住）→ HardBoundaryError；③ 写模式：受保护配置
   * （自启动清单 + ~/.gitconfig + 工作空间 git hooks / config）无匹配 permissionAllows →
   * ProtectedConfigWriteError；④ `.git` 保护（workspace 根下 `.git` 与 `.git/` 内部）：非受保护
   * 内部继续「禁止操作 .git 目录」，只有显式落在 .git 内的 permissionAllows 放行（宽 workspace
   * 允许不放开）；⑤ 匹配 workspace 根 / extraRootDirs / permissionAllows 任一 → 通过（符号链接
   * 逃逸检查与原逻辑一致）；否则抛原「路径越界 / 符号链接逃逸」。读模式只做 ① ② ④ ⑤。
   */
  assertInWorkspace(relativeOrAbsolutePath: string, opts?: { write?: boolean }): string {
    const abs = path.isAbsolute(relativeOrAbsolutePath)
      ? relativeOrAbsolutePath
      : path.join(this.rootDir, relativeOrAbsolutePath);
    const normalized = path.normalize(abs);
    const resolved = resolveThroughSymlinks(normalized);
    let canonical = normalized;
    if (resolved !== null) {
      canonical = resolved;
    } else {
      let canonAnchor = normalized;
      while (canonAnchor !== path.dirname(canonAnchor) && !fs.existsSync(canonAnchor)) {
        canonAnchor = path.dirname(canonAnchor);
      }
      if (fs.existsSync(canonAnchor)) {
        try {
          canonical = path.join(fs.realpathSync(canonAnchor), normalized.slice(canonAnchor.length));
        } catch {
          // 退化保持 normalized
        }
      }
    }
    canonical = nfcIfDarwin(canonical);
    const home = os.homedir();

    // ② 硬边界（读 / 写都先判；H1 凭据读、H2 系统目录写、H4 工作空间 .momo 写）
    try {
      const hard = isHardForbiddenPath(canonical, opts?.write === true ? 'write' : 'read', {
        home,
        workspaceDir: this.rootDir,
      });
      if (hard !== null) throw new HardBoundaryError(relativeOrAbsolutePath, hard);
    } catch (err) {
      if (err instanceof HardBoundaryError) throw err;
      // canonicalPath 在循环链接等极端输入上抛错时跳过硬边界（后续根检查按既有退化行为）
    }

    // 工作空间相对路径（.git 保护与受保护条目判定共用）
    const rootCanonical = this.canonicalRoot();
    let workspaceRel: string | null = null;
    if (isInsideDir(this.rootDir, normalized, { win32: PATH_SEMANTICS_WIN32 })) {
      workspaceRel = path.relative(this.rootDir, normalized);
    } else if (isInsideDir(rootCanonical, canonical, { win32: PATH_SEMANTICS_WIN32 })) {
      workspaceRel = path.relative(rootCanonical, canonical);
    }
    const lowerRel = workspaceRel === null ? null : workspaceRel.toLowerCase();
    const insideGitMeta =
      lowerRel !== null && (lowerRel === '.git' || lowerRel.startsWith(`.git${path.sep}`));

    // ②b 写模式：受保护配置祖先 / 根目录（~、~/Library、~/.config、~/.config/fish、/）是硬边界
    //     （评审 Critical 1）：精确命中即抛 HardBoundaryError——不可审批、排在受保护 / .git / 根判定之前。
    if (opts?.write === true) {
      const ancestor = matchProtectedConfigAncestor(canonical, home);
      if (ancestor !== null) {
        throw new HardBoundaryError(relativeOrAbsolutePath, { kind: 'system', path: ancestor });
      }
    }

    // ③ 写模式：受保护配置（正向匹配；无锚定在条目自身 / 之内的 permissionAllows →
    //    ProtectedConfigWriteError）。反向祖先已在上一步硬拒；workspaceProtectedPaths 只作正向条目，
    //    不再参与反向判定（评审 Critical 1：git 仓库工作空间根不误判受保护）。宽允许与 extra 根不
    //    放开受保护条目（评审 Important 2）。工作空间 .git 非受保护内部交 ④ 直接拒。
    const protectedPaths = opts?.write === true ? this.workspaceProtectedPaths() : [];
    let matchedForward: ReturnType<typeof matchProtectedConfigEntry> = null;
    if (opts?.write === true) {
      try {
        matchedForward = matchProtectedConfigEntry(canonical, home, protectedPaths);
      } catch {
        matchedForward = null;
      }
      if (matchedForward !== null && !this.matchProtectedConfigAllow(canonical, home, protectedPaths)) {
        const target: PermissionPathTarget = {
          display: matchedForward.canonical,
          canonical: matchedForward.canonical,
          match: matchedForward.match,
        };
        throw new ProtectedConfigWriteError(target);
      }
    }

    // ④ `.git` 保护：仅 workspace 根下 `.git` / `.git/` 内部；非受保护内部（含 .git 自身）继续拒，
    //    但显式 .git 内 permissionAllows（hooks / config）可过；宽 workspace 允许不放开。
    if (insideGitMeta && !this.matchGitMetaAllow(canonical)) {
      throw new Error(`禁止操作 .git 目录: ${relativeOrAbsolutePath}`);
    }

    // ⑤ 权限允许路径（精确 / 子树；受保护 / 外部路径准入与 .git meta 例外已在前一步核对）
    if (this.matchPermissionAllow(canonical, opts?.write === true ? 'write' : 'read')) {
      return normalized;
    }

    // 逐根判定（spec hard-gate §6）：workspace 根 + extra 根，字符串形态或
    // 规范形态命中任一即进入该根的后续检查。symlink 逃逸记录首个错误但不
    // 立即抛——其他根仍可能合法容纳（如 extra 根恰为 symlink 目标所在）；
    // 全部根失败才抛逃逸。
    let escapeErr: Error | null = null;
    for (const root of [this.rootDir, ...this.extraRootDirs]) {
      const viaString = isInsideDir(root, normalized, { win32: PATH_SEMANTICS_WIN32 });
      const viaCanonical = isInsideDir(root, canonical, { win32: PATH_SEMANTICS_WIN32 });
      if (!viaString && !viaCanonical) continue;

      // 符号链接逃逸检查（相对该根；逐级上溯支持尚未创建的文件路径）——仅
      // 字符串形态命中时执行，语义与文案不变；规范形态命中时跳过：canonical
      // 本身就是逐段解析的产物（悬空链接也解析到了落点），构造上无逃逸面。
      if (viaString) {
        let anchor = normalized;
        for (;;) {
          if (anchor === root) break;
          if (resolved !== null ? lstatExists(anchor) : fs.existsSync(anchor)) break;
          const parent = path.dirname(anchor);
          if (parent === anchor) {
            anchor = root;
            break;
          }
          anchor = parent;
        }
        if (anchor !== root) {
          const realRoot = fs.realpathSync(root);
          const realAnchor = resolved !== null
            ? (resolveThroughSymlinks(anchor) ?? fs.realpathSync(anchor))
            : fs.realpathSync(anchor);
          if (realAnchor !== realRoot && !realAnchor.startsWith(realRoot + path.sep)) {
            escapeErr ??= new Error(`符号链接逃逸: ${relativeOrAbsolutePath}`);
            continue;
          }
        }
      }

      // 返回值不变：仍返回 normalized（后续 fs 调用原生解析 symlink；不改
      // readTracker / journal 的键形态，调用方零涟漪）
      return normalized;
    }
    if (escapeErr !== null) throw escapeErr;
    throw new Error(`路径越界: ${relativeOrAbsolutePath} 不在 workspace 内`);
  }

  async readFile(relativePath: string): Promise<Buffer> {
    const abs = this.assertInWorkspace(relativePath);
    return this.contentIo().readFile(abs);
  }

  /** 批量读（B 方案工具层收口）：逐路径沙箱校验后整批委托内容通道。
   *  不做分块——内存预算归调用方（grep 按 16 一批切块调用）；空入参直接
   *  空返回（Bridge 场景省一次无意义 IPC 跳）。 */
  async readFiles(relativePaths: string[]): Promise<Buffer[]> {
    if (relativePaths.length === 0) return [];
    const absPaths = relativePaths.map((p) => this.assertInWorkspace(p));
    return this.contentIo().readFiles(absPaths);
  }

  /** 文件字节数（预览阈值判定用）：沙箱校验后只 stat，不读内容 */
  async statSize(relativePath: string): Promise<number> {
    const abs = this.assertInWorkspace(relativePath);
    const stat = await fs.promises.stat(abs);
    return stat.size;
  }

  async writeFile(relativePath: string, content: string | Buffer): Promise<void> {
    const abs = this.assertInWorkspace(relativePath, { write: true });
    // 确保父目录存在
    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    await this.contentIo().writeFile(
      abs,
      Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf-8'),
    );
  }

  async listDir(relativePath: string): Promise<DirEntry[]> {
    const abs = this.assertInWorkspace(relativePath);
    const entries = await fs.promises.readdir(abs, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.toLowerCase().startsWith('.git'))
      .map((e) => {
        const fullPath = path.join(abs, e.name);
        const stat = fs.statSync(fullPath);
        return {
          name: e.name,
          isDirectory: e.isDirectory(),
          size: stat.size,
        };
      });
  }

  /**
   * 递归文件名搜索核心实现（spec §4.2.2 / §4.2.4 兜底扫描）：
   * - 扫描前仅对 `rootDir` 调用一次 `fs.realpathSync`，移除原每目录同步 `assertInWorkspace`；
   * - 并发 BFS（`SCAN_CONCURRENCY = 16`）读取 `readdir({ withFileTypes: true })`，
   *   符号链接目录绝不递归进入（防环防逃逸），符号链接文件按普通条目收录；
   * - 复用 `ignore-rules.ts`（`.git*` 排除 `.github` + 18 个默认黑名单目录 + 多仓嵌套 `.gitignore`）
   *   与 `fuzzy-match.ts`（跳字模糊、多词无序、相关度排序、显式 `dirPrefix` 与尾 `/` 语义）；
   * - 保留 `timeBudgetMs` / `traversalCap` / `limit` 保护语义，支持 `rootOnly` 与 `AbortSignal` 取消。
   */
  private async searchNamesCore(
    query: string,
    limit: number = SEARCH_LIMIT_DEFAULT,
    timeBudgetMs: number = SEARCH_TIME_BUDGET_MS,
    traversalCap: number = SEARCH_TRAVERSAL_CAP_DEFAULT,
    opts?: SearchNamesOptions,
  ): Promise<SearchResponseWithMeta> {
    if (opts?.signal?.aborted) {
      return { hits: [], truncated: true, totalMatched: 0 };
    }

    let realRoot: string;
    try {
      realRoot = fs.realpathSync(this.rootDir);
    } catch {
      return { hits: [], truncated: false, totalMatched: 0 };
    }

    // 预规整显式 dirPrefix，用于扫描期剪枝无关兄弟子树；孤立 `/` 提前判无效
    let normDirPrefix = '';
    if (opts?.dirPrefix !== undefined) {
      const trimmed = normalizeSearchPath(opts.dirPrefix).trim();
      if (trimmed.length > 0) {
        const cleaned = trimmed.replace(/^\/+|\/+$/g, '');
        if (cleaned.length === 0) {
          return { hits: [], truncated: false, totalMatched: 0 };
        }
        normDirPrefix = cleaned;
      }
    }
    const dirPrefixSlash = normDirPrefix.length > 0 ? `${normDirPrefix}/` : '';

    // proxy 模式下为密文 `.gitignore` 提供经当前 ContentIo 解密的回退
    const io = this.contentIo();
    const ignoreHooks: IgnoreLoadHooks | undefined =
      io instanceof DirectContentIo
        ? undefined
        : {
            readEncryptedFallback: (absPath: string) => io.readFile(absPath),
          };

    const candidates: PathCandidate[] = [];
    const startedAt = Date.now();
    let visited = 0;
    let budgetExhausted = false;
    let aborted = false;

    const shouldStop = (): boolean => {
      if (opts?.signal?.aborted) {
        aborted = true;
        return true;
      }
      if (budgetExhausted) return true;
      if (Date.now() - startedAt > timeBudgetMs) {
        budgetExhausted = true;
        return true;
      }
      return false;
    };

    const queue: SearchBfsTask[] = [
      {
        absDir: realRoot,
        relDir: '',
        depth: 0,
        layers: [],
      },
    ];
    let queueHead = 0;

    const processDir = async (task: SearchBfsTask): Promise<void> => {
      if (shouldStop()) return;

      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(task.absDir, { withFileTypes: true });
      } catch {
        // 单目录无权限 / 已删除等场景安全跳过，不中断其余目录
        return;
      }
      if (shouldStop()) return;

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
        const layer = await loadGitignoreLayer(task.absDir, task.relDir, ignoreHooks);
        if (shouldStop()) return;
        if (layer !== null) {
          layers = [...task.layers, layer];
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

        if (visited >= traversalCap) {
          budgetExhausted = true;
          return;
        }
        visited++;

        const candidate = makeSearchCandidate(relPath, isDir, task.depth);

        if (normDirPrefix.length > 0) {
          const lp = candidate.lowerPath;
          if (lp.startsWith(dirPrefixSlash)) {
            candidates.push(candidate);
            if (isDir && !opts?.rootOnly) {
              queue.push({
                absDir: path.join(task.absDir, d.name),
                relDir: relPath,
                depth: task.depth + 1,
                layers,
              });
            }
          } else if (
            isDir &&
            !opts?.rootOnly &&
            (lp === normDirPrefix || normDirPrefix.startsWith(`${lp}/`))
          ) {
            // 目标目录自身或其祖先：沿途下钻以加载嵌套 .gitignore，不收录目录自身
            queue.push({
              absDir: path.join(task.absDir, d.name),
              relDir: relPath,
              depth: task.depth + 1,
              layers,
            });
          }
        } else {
          candidates.push(candidate);
          if (isDir && !opts?.rootOnly) {
            queue.push({
              absDir: path.join(task.absDir, d.name),
              relDir: relPath,
              depth: task.depth + 1,
              layers,
            });
          }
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
              // 单目录异常已在 processDir 内处理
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

    if (opts?.signal?.aborted) {
      aborted = true;
    }
    const filtered = fuzzyFilterPaths(candidates, query, {
      limit,
      dirPrefix: opts?.dirPrefix,
    });
    return {
      hits: filtered.items.map((item) => ({ path: item.path, isDirectory: item.isDirectory })),
      truncated: budgetExhausted || aborted,
      totalMatched: filtered.totalMatched,
    };
  }

  /**
   * 递归文件名搜索（向后兼容返回 `{ hits, truncated }`；全量打分与完整元信息见 `searchNamesWithMeta`）。
   */
  async searchNames(
    query: string,
    limit: number = SEARCH_LIMIT_DEFAULT,
    timeBudgetMs: number = SEARCH_TIME_BUDGET_MS,
    traversalCap: number = SEARCH_TRAVERSAL_CAP_DEFAULT,
    opts?: SearchNamesOptions,
  ): Promise<SearchResponse> {
    const { hits, truncated } = await this.searchNamesCore(
      query,
      limit,
      timeBudgetMs,
      traversalCap,
      opts,
    );
    return { hits, truncated };
  }

  /**
   * 递归文件名搜索完整版（返回 `{ hits, truncated, totalMatched }`，供 `FileIndexManager` 熔断降级路径复用）。
   */
  async searchNamesWithMeta(
    query: string,
    limit: number = SEARCH_LIMIT_DEFAULT,
    timeBudgetMs: number = SEARCH_TIME_BUDGET_MS,
    traversalCap: number = SEARCH_TRAVERSAL_CAP_DEFAULT,
    opts?: SearchNamesOptions,
  ): Promise<SearchResponseWithMeta> {
    return this.searchNamesCore(query, limit, timeBudgetMs, traversalCap, opts);
  }

  async exists(relativePath: string): Promise<boolean> {
    try {
      const abs = this.assertInWorkspace(relativePath);
      return fs.existsSync(abs);
    } catch {
      return false;
    }
  }

  /** 创建空文件（touch）。父目录自动创建。 */
  async createFile(relativePath: string): Promise<void> {
    const abs = this.assertInWorkspace(relativePath, { write: true });
    const dir = path.dirname(abs);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    await this.contentIo().writeFile(abs, Buffer.alloc(0));
  }

  /** 递归创建目录（mkdir -p）。 */
  async createDir(relativePath: string): Promise<void> {
    const abs = this.assertInWorkspace(relativePath, { write: true });
    await fs.promises.mkdir(abs, { recursive: true });
  }

  /** 删除文件或目录（目录递归）。 */
  async deletePath(relativePath: string): Promise<void> {
    const abs = this.assertInWorkspace(relativePath, { write: true });
    await fs.promises.rm(abs, { recursive: true, force: false });
  }

  /** 重命名/移动。源和目标都经 assertInWorkspace 校验（两端都是写）。 */
  async rename(srcRelativePath: string, dstRelativePath: string): Promise<void> {
    const srcAbs = this.assertInWorkspace(srcRelativePath, { write: true });
    const dstAbs = this.assertInWorkspace(dstRelativePath, { write: true });
    const dstDir = path.dirname(dstAbs);
    if (!fs.existsSync(dstDir)) {
      fs.mkdirSync(dstDir, { recursive: true });
    }
    await fs.promises.rename(srcAbs, dstAbs);
  }
}
