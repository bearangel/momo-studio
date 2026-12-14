// electron/src/main/files/index/ignore-rules.ts
//
// 工作空间文件索引与目录展开共用的忽略规则与多仓嵌套 `.gitignore` 栈（spec §4.2.2 & 附录 A R3）。
//
// 约束：
// - 本模块运行在独立 forked `file-index-worker`（ELECTRON_RUN_AS_NODE=1）及主进程兜底路径，
//   严禁引入 `electron` 运行期依赖。
// - 两层叠加忽略：固定黑名单（`.git*` 排除 `.github` + 18 个构建/缓存/日志目录）与逐层嵌套
//   `.gitignore` 栈；读取 `.gitignore` 遵循「直读优先、密文走桥兜底」原则，任何读取或解析
//   异常均安全跳过返回 `null`，绝不中断工作空间扫描。

import fs from 'node:fs';
import path from 'node:path';
import ignore from 'ignore';
import { looksEncrypted } from '../file-io/cipher-detect';

/** 常见依赖/构建/缓存/日志目录黑名单（小写精确匹配，仅作用于目录） */
export const DEFAULT_IGNORE_DIR_NAMES: ReadonlySet<string> = new Set([
  'node_modules',
  'target',
  'dist',
  'build',
  'out',
  'logs',
  '.gradle',
  '.idea',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.parcel-cache',
  '__pycache__',
  '.venv',
  'venv',
  'vendor',
  '.momo-scratch',
]);

/** 单个 `.gitignore` 文件读取字节上限（256 KiB），超限跳过以防病态文件拖慢建索引 */
export const GITIGNORE_MAX_BYTES = 256 * 1024;

/** 以 `.git` 开头但属于正常项目配置、不应被 `.git*` 规则误伤的条目白名单（小写） */
const GIT_PREFIX_ALLOWLIST: ReadonlySet<string> = new Set(['.github']);

/** 单层目录对应的 `.gitignore` 规则帧 */
export interface GitignoreLayer {
  /** 相对工作空间根的规范目录路径（`/` 分隔，根目录为 `''`） */
  baseRelDir: string;
  /** 由 `ignore` 包编译得到的规则匹配器 */
  matcher: ReturnType<typeof ignore>;
}

/** 加载 `.gitignore` 时的可选回调钩子（用于密文桥接解密、跳过记账与告警日志） */
export interface IgnoreLoadHooks {
  /** 仅在直读命中密文且处于 proxy 模式时触发（由 worker 桥接主进程解密） */
  readEncryptedFallback?: (absPath: string) => Promise<Buffer | null>;
  /** 记录因密文跳过的 .gitignore，供模式切 proxy 后触发重建 */
  onEncryptedSkipped?: (absPath: string) => void;
  logWarn?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * 判断单个目录项名称是否命中固定隐藏/忽略规则：
 * - `.git*` 前缀条目（文件与目录均隐藏，`.github` 例外放行）；
 * - `DEFAULT_IGNORE_DIR_NAMES` 仅在 `isDirectory === true` 时忽略，不误伤同名普通文件（如 `logs`）。
 */
export function isAlwaysHiddenEntry(name: string, isDirectory: boolean): boolean {
  if (name.length === 0) return false;
  const lower = name.toLowerCase();
  if (lower.startsWith('.git') && !GIT_PREFIX_ALLOWLIST.has(lower)) {
    return true;
  }
  return isDirectory && DEFAULT_IGNORE_DIR_NAMES.has(lower);
}

/**
 * 路径段快速过滤：判断相对路径中是否包含任一固定隐藏或黑名单目录段。
 * 供 `fs.watch` 原始事件等尚未拿到 `isDirectory` 的热路径提前丢弃高频构建目录写入，
 * 避免无谓的 `lstat` 与防抖排队；已知文件/目录类型时请优先使用 `isAlwaysHiddenEntry`。
 */
export function hasAlwaysIgnoredPathSegment(relPath: string): boolean {
  if (relPath.length === 0) return false;
  const normalized = relPath.includes('\\') ? relPath.replace(/\\/g, '/') : relPath;
  let start = 0;
  const len = normalized.length;
  while (start < len) {
    const slash = normalized.indexOf('/', start);
    const end = slash === -1 ? len : slash;
    if (end > start) {
      const seg = normalized.slice(start, end);
      if (isAlwaysHiddenEntry(seg, true)) {
        return true;
      }
    }
    if (slash === -1) break;
    start = slash + 1;
  }
  return false;
}

/**
 * 将相对路径规整为无首尾斜杠、正斜杠分隔形式：
 * - `''` / `'.'` / `'/'` 等根目录表示返回 `''`；
 * - 越界路径（`..` 或 `../...`）返回 `null`，避免被误判为根目录。
 */
function normalizeRelPath(raw: string): string | null {
  if (raw.length === 0) return '';
  const first = raw.charCodeAt(0);
  const last = raw.charCodeAt(raw.length - 1);
  if (
    first !== 0x2f &&
    last !== 0x2f &&
    !raw.includes('\\') &&
    !raw.includes('//') &&
    raw !== '.' &&
    raw !== '..' &&
    !raw.startsWith('./') &&
    !raw.startsWith('../')
  ) {
    return raw;
  }
  let p = raw.includes('\\') ? raw.replace(/\\/g, '/') : raw;
  while (p.includes('//')) {
    p = p.replace(/\/\//g, '/');
  }
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  while (p.startsWith('/')) {
    p = p.slice(1);
  }
  while (p.endsWith('/')) {
    p = p.slice(0, -1);
  }
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  if (p === '..' || p.startsWith('../')) {
    return null;
  }
  if (p.length === 0 || p === '.') {
    return '';
  }
  return p;
}

/** 提取相对某层 `base` 的子路径；不属于该子树（含目录自身与同前缀兄弟目录）返回 `null` */
function extractSubPath(normRelPath: string, base: string): string | null {
  if (base.length === 0) return normRelPath;
  if (
    normRelPath.length <= base.length + 1 ||
    normRelPath.charCodeAt(base.length) !== 0x2f ||
    !normRelPath.startsWith(base)
  ) {
    return null;
  }
  return normRelPath.slice(base.length + 1);
}

/** 安全调用 `ignore.test`，避免极端非法路径名抛出 RangeError 中断扫描 */
function safeTest(
  matcher: GitignoreLayer['matcher'],
  targetPath: string,
): { ignored: boolean; unignored: boolean } | null {
  try {
    return matcher.test(targetPath);
  } catch {
    return null;
  }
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
 * 异步加载指定目录下的 `.gitignore` 为单层规则帧（不存在、非普通文件、超 256 KiB、
 * 无权限、密文且未能解密或解析失败时均安全返回 `null`，绝不抛错）。
 *
 * 读取策略（附录 A R3）：
 * 1. 先 `fs.promises.stat` 校验常规文件且 `size <= GITIGNORE_MAX_BYTES`；
 * 2. 直接 `fs.promises.readFile` 并用 `looksEncrypted` 自检，明文零 IPC 跳直接解析；
 * 3. 仅命中密文时才尝试 `hooks?.readEncryptedFallback`（proxy 模式桥接主进程解密），
 *    回退未配置、抛错或仍为密文时触发 `hooks?.onEncryptedSkipped` 并安全跳过。
 */
export async function loadGitignoreLayer(
  absDir: string,
  baseRelDir: string,
  hooks?: IgnoreLoadHooks,
): Promise<GitignoreLayer | null> {
  const gitignorePath = path.join(absDir, '.gitignore');
  const normalizedBase = normalizeRelPath(baseRelDir);
  if (normalizedBase === null) {
    hooks?.logWarn?.('非法 baseRelDir，跳过加载 .gitignore', {
      absPath: gitignorePath,
      baseRelDir,
    });
    return null;
  }

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(gitignorePath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      hooks?.logWarn?.('读取 .gitignore 元数据失败，已跳过', {
        absPath: gitignorePath,
        code,
        error: errorMessage(err),
      });
    }
    return null;
  }

  if (!stat.isFile()) {
    return null;
  }
  if (stat.size > GITIGNORE_MAX_BYTES) {
    hooks?.logWarn?.('跳过超大 .gitignore 文件', {
      absPath: gitignorePath,
      size: stat.size,
      maxBytes: GITIGNORE_MAX_BYTES,
    });
    return null;
  }

  let rawBuf: Buffer;
  try {
    rawBuf = await fs.promises.readFile(gitignorePath);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code !== 'ENOENT') {
      hooks?.logWarn?.('读取 .gitignore 文件失败，已跳过', {
        absPath: gitignorePath,
        code,
        error: errorMessage(err),
      });
    }
    return null;
  }

  if (rawBuf.length > GITIGNORE_MAX_BYTES) {
    hooks?.logWarn?.('跳过超大 .gitignore 文件', {
      absPath: gitignorePath,
      size: rawBuf.length,
      maxBytes: GITIGNORE_MAX_BYTES,
    });
    return null;
  }

  let contentBuf = rawBuf;
  if (looksEncrypted(rawBuf)) {
    if (!hooks?.readEncryptedFallback) {
      hooks?.onEncryptedSkipped?.(gitignorePath);
      hooks?.logWarn?.('直读 .gitignore 命中密文且未配置解密回退，已跳过', {
        absPath: gitignorePath,
      });
      return null;
    }

    let decrypted: Buffer | null;
    try {
      decrypted = await hooks.readEncryptedFallback(gitignorePath);
    } catch (err) {
      hooks?.onEncryptedSkipped?.(gitignorePath);
      hooks?.logWarn?.('代理读取密文 .gitignore 异常，已跳过', {
        absPath: gitignorePath,
        error: errorMessage(err),
      });
      return null;
    }

    if (!decrypted || !Buffer.isBuffer(decrypted) || looksEncrypted(decrypted)) {
      hooks?.onEncryptedSkipped?.(gitignorePath);
      hooks?.logWarn?.('代理读取 .gitignore 未获得有效明文，已跳过', {
        absPath: gitignorePath,
      });
      return null;
    }

    if (decrypted.length > GITIGNORE_MAX_BYTES) {
      hooks?.logWarn?.('跳过超大解密后 .gitignore 文件', {
        absPath: gitignorePath,
        size: decrypted.length,
        maxBytes: GITIGNORE_MAX_BYTES,
      });
      return null;
    }

    contentBuf = decrypted;
  }

  try {
    const matcher = ignore().add(contentBuf.toString('utf-8'));
    return {
      baseRelDir: normalizedBase,
      matcher,
    };
  } catch (err) {
    hooks?.logWarn?.('解析 .gitignore 规则失败，已跳过', {
      absPath: gitignorePath,
      error: errorMessage(err),
    });
    return null;
  }
}

/**
 * 依据多仓嵌套 `.gitignore` 规则栈判断相对路径是否应被忽略。
 *
 * 规则：
 * - 仅评估 `baseRelDir === ''` 或 `relPath` 位于 `baseRelDir + '/'` 子树内的栈帧；
 * - 传给 `ignore` 的路径相对该栈帧的 `baseRelDir`，目录形态追加尾 `'/'`；
 * - 严格按外层到内层顺序调用 `matcher.test()`：命中忽略置 `true`，更深层显式否定
 *   `unignored` 则放行置 `false`（即便调用方乱序传入栈帧亦自动回退按深度升序评估）。
 */
export function isIgnoredByLayers(
  relPath: string,
  isDirectory: boolean,
  layers: readonly GitignoreLayer[],
): boolean {
  if (layers.length === 0) return false;
  const normRelPath = normalizeRelPath(relPath);
  if (normRelPath === null || normRelPath.length === 0) return false;

  let ignored = false;
  let prevBaseLen = -1;
  let outOfOrder = false;

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    const base = normalizeRelPath(layer.baseRelDir);
    if (base === null) continue;
    const subPath = extractSubPath(normRelPath, base);
    if (subPath === null) continue;
    if (base.length < prevBaseLen) {
      outOfOrder = true;
      break;
    }
    prevBaseLen = base.length;
    const res = safeTest(layer.matcher, isDirectory ? `${subPath}/` : subPath);
    if (res === null) continue;
    if (res.ignored) {
      ignored = true;
    } else if (res.unignored) {
      ignored = false;
    }
  }

  if (!outOfOrder) {
    return ignored;
  }

  // 回退路径：仅当命中栈帧未按外层到内层排列时，按 baseRelDir 长度升序稳定重排后再评估
  const applicable: Array<{
    baseLen: number;
    subPath: string;
    matcher: GitignoreLayer['matcher'];
  }> = [];
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i]!;
    const base = normalizeRelPath(layer.baseRelDir);
    if (base === null) continue;
    const subPath = extractSubPath(normRelPath, base);
    if (subPath !== null) {
      applicable.push({ baseLen: base.length, subPath, matcher: layer.matcher });
    }
  }
  applicable.sort((a, b) => a.baseLen - b.baseLen);

  ignored = false;
  for (let i = 0; i < applicable.length; i++) {
    const item = applicable[i]!;
    const res = safeTest(item.matcher, isDirectory ? `${item.subPath}/` : item.subPath);
    if (res === null) continue;
    if (res.ignored) {
      ignored = true;
    } else if (res.unignored) {
      ignored = false;
    }
  }
  return ignored;
}
