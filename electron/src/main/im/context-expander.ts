// electron/src/main/im/context-expander.ts
// 输入框上下文展开器（v2.11，spec 2026-09-16 §6.2；多模态图片 spec 2026-09-26 §6）。
// renderer 传来的 MessageContext（slug/路径）→ 子进程消费的 ExpandedContext
// （skill 正文 + 文件内容 + 图片 base64）。所有失败路径一律降级
// （占位 / content=null / 剔除进 droppedImages），绝不阻塞消息派发——
// 上下文是增强不是前提。
// 会话引用（跨会话引用 spec 2026-09-30 §6）：指针级展开——存在性 + workspace
// 归属校验通过则附元信息，失败降级 missing=true（快照标题保留）。
//
// skill 三源定位（对齐 skill/zip-uploader.ts listInstalled 的三源合并语义）：
//   - custom：<userData>/skills/<slug>/SKILL.md（resolveSkillsDir）
//   - builtin：<resources>/skills/<slug>/SKILL.md（resolveBuiltinSkillsDir，dev 回退 repo 内）
//   - marketplace：skill_definitions 表 cache_path（DB 不可用/表不存在 → 静默跳过）
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../logger';
import { resolveSkillsDir } from '../paths';
import { getWorkspace } from '../workspace/crud';
import { getDb } from '../storage/db';
import { resolveBuiltinSkillsDir } from '../skill/zip-uploader';
import { WorkspaceFS } from '../files/workspace-fs';
import { getFileIoService } from '../files/file-io/index';
import { getFileIndexManager } from '../files/index/file-index-manager';
import {
  isAlwaysHiddenEntry,
  isIgnoredByLayers,
  loadGitignoreLayer,
  type GitignoreLayer,
  type IgnoreLoadHooks,
} from '../files/index/ignore-rules';
import type { FolderManifestResult } from '../files/index/workspace-file-index';
import { isInsideDir, PATH_SEMANTICS_WIN32 } from '../platform/paths';
import { getSession, listSessionMembers } from '../storage/sessions/repo';
import { countMessagesBySession } from '../storage/messages/repo';
import { listMembers } from '../agent/crud';
import type {
  ExpandedContext,
  ExpandedFileItem,
  ExpandedFolderItem,
  ExpandedImageItem,
  ExpandedSessionItem,
  ExpandedSkillItem,
} from '../agent/runtime-config';
import type { MessageContext } from '../../../../renderer/src/ipc/types';

/** 单文件内联上限；超出降级为路径引用（LLM 转用文件工具自读） */
export const MAX_INLINE_FILE_BYTES = 64 * 1024;
/** 单条消息文件内容累计内联上限；超出后其余文件全部降级 */
export const MAX_TOTAL_INLINE_BYTES = 256 * 1024;
/** 单图 base64 文本上限（8MB，spec 2026-09-26 §6）；超出剔除进 droppedImages */
export const MAX_IMAGE_BASE64_CHARS = 8 * 1024 * 1024;
/**
 * 单请求图片张数上限（spec 2026-09-26 §6「重发窗口内累计同限」）：
 * 当前轮 + 近 2 轮重发窗口共享（Task 9），dispatch 附图同限。
 * 主进程侧唯一常量源（renderer 侧同名 IMAGE_PER_MESSAGE_CAP 负责输入拦截，
 * 两层各守一段，数值由 spec 锁定）。
 */
export const MAX_IMAGES_PER_REQUEST = 6;
/** 单条消息文件夹引用上限（spec 2026-12-13 §4.4.2 / §4.4.3） */
export const MAX_CONTEXT_FOLDERS = 10;
/** 单个文件夹展开清单的最大展示条目数（spec 2026-12-13 §4.4.3） */
export const MAX_FOLDER_MANIFEST_ENTRIES = 200;
/** 文件夹展开本地有界 BFS 兜底的时间预算（毫秒，spec 2026-12-13 §4.4.3） */
export const FOLDER_FALLBACK_TIME_BUDGET_MS = 500;
/** 文件夹展开本地有界 BFS 兜底的最大访问条目数（spec 2026-12-13 §4.4.3） */
export const FOLDER_FALLBACK_VISIT_CAP = 20_000;

/** 文件夹清单浅层优先排序自然序比较器（与 `workspace-file-index.ts` 一致） */
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** skill 不可用占位（renderTurnBody 原样注入，用户意图在流内可见） */
const SKILL_UNAVAILABLE = '[skill 已不可用]';

/**
 * 图片扩展名 → MIME（白名单外的扩展名一律剔除）。bmp 不在 asset:saveImage
 * 落盘白名单，但 @ 菜单可把 workspace 内 bmp 文件选进 images（spec §5）；
 * provider 层是否接受 bmp 由 Task 8 按平台过滤，本层只做扩展名映射。
 */
const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

/** 匹配 --- 包围的 YAML frontmatter（兼容 \n 与 \r\n 行尾，与 zip-uploader 同款） */
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

/** 会话元信息形状（sessionMeta 的返回契约；生产由本模块从 repos 构建） */
export interface SessionMetaInput {
  workspaceId: string;
  title: string;
  kind: 'chat' | 'task_execution';
  lastMessageAt: number | null;
  memberNames: string[];
  messageCount: number;
}

/** 测试注入点：skill 根目录解析与 workspace 目录解析（生产路径依赖 app 环境 / SQLite，不进测试） */
export interface ExpanderDeps {
  /** 注入即完全接管 skill 定位（仅扫这些目录，跳过 builtin 根与 marketplace 表） */
  skillRoots?: string[];
  /** 注入即绕过 getWorkspace 的 DB 查询 */
  workspaceDir?: (workspaceId: string) => string | null;
  /** 会话元信息生产（测试注入即绕开 DB；生产由本模块从 repos 构建） */
  sessionMeta?: (sessionId: string) => SessionMetaInput | null;
  /** 文件夹清单快路径钩子（测试注入以隔离真实 worker；未注入时仅在未注入 workspaceDir 的生产路径走 FileIndexManager） */
  listFolderManifest?: (
    workspaceId: string,
    folderRelPath: string,
    maxEntries: number,
  ) => Promise<FolderManifestResult | null>;
}
let deps: ExpanderDeps = {};
export function setExpanderDeps(d: ExpanderDeps): void {
  deps = d;
}

/** skill slug 防御：空串 / 含 `..` / 含路径分隔符一律视为不可用（与 deleteCustomSkill 同规则，此处降级不抛错） */
function isValidSkillSlug(slug: string): boolean {
  return slug !== '' && !slug.includes('..') && !slug.includes('/') && !slug.includes('\\');
}

/** marketplace：查 skill_definitions 表拿 cache_path（无此行 / DB 不可用 → null） */
function marketplaceSkillMdPath(slug: string): string | null {
  try {
    const row = getDb()
      .prepare('SELECT cache_path FROM skill_definitions WHERE slug = ?')
      .get(slug) as { cache_path?: string } | undefined;
    const cachePath = row?.cache_path;
    return cachePath ? path.join(cachePath, 'SKILL.md') : null;
  } catch {
    // DB 未初始化或表不存在——marketplace 源跳过（不阻塞，其余源继续）
    return null;
  }
}

/**
 * 按 slug 定位 SKILL.md 绝对路径。
 * 顺序：注入 roots（测试）→ custom 根 → builtin 根 → marketplace 表。
 */
function locateSkillMd(slug: string): string | null {
  if (!isValidSkillSlug(slug)) return null;
  const roots =
    deps.skillRoots ?? [resolveSkillsDir(), resolveBuiltinSkillsDir()];
  for (const root of roots) {
    const file = path.join(root, slug, 'SKILL.md');
    if (fs.existsSync(file)) return file;
  }
  // 注入 roots 即完全接管（测试不触 DB）；生产路径补查 marketplace 安装
  if (!deps.skillRoots) {
    const fromDb = marketplaceSkillMdPath(slug);
    if (fromDb && fs.existsSync(fromDb)) return fromDb;
  }
  return null;
}

/**
 * SKILL.md 定位 + frontmatter 剥离（name 从 frontmatter 提取，body 为其后的正文）。
 * dir 是 SKILL.md 所在目录的绝对路径（spec 2026-12-22 §6.7，@技能 引用带技能目录）：
 * 用 locateSkillMd 已经定位到的文件路径取上一级，不重复定位——三个来源（custom 根 /
 * builtin 根 / marketplace 的 cache_path）同一判法。
 */
function resolveSkillMarkdown(slug: string): { name: string; body: string; dir: string } | null {
  const file = locateSkillMd(slug);
  if (!file) return null;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const dir = path.dirname(file);
    const fm = raw.match(FRONTMATTER_RE);
    if (!fm) return { name: slug, body: raw.trim(), dir };
    const yamlText = fm[1];
    const nameMatch = yamlText?.match(/^name:\s*(.+)$/m);
    return {
      name: nameMatch?.[1]?.trim() || slug,
      body: raw.slice(fm[0].length).trim(),
      dir,
    };
  } catch (err) {
    logger.warn('context-expander：SKILL.md 读取失败，降级占位', {
      slug,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 历史重放用：把技能引用（{slug,name}，来自 context_json.skills 或 steer payload.context.skills）
 * 重新展开（spec 2026-12-24 §4.1）。同步、只读——按引用重放、总是当前内容（与当前轮 / 断点续跑
 * 同一套三源定位 resolveSkillMarkdown，不另立第二套）。
 * - slug 非字符串 / 空串 / 含 `..` 或路径分隔符 → 跳过该项（不产半截项、不记占位 warn）；
 * - name 非字符串或空串 → 回落 slug；
 * - 未命中（已删 / 解析失败）→ 与 expandMessageContext 同文案占位 `SKILL_UNAVAILABLE`（不带 dir）+ 一条 warn。
 */
export function expandSkillsForHistory(
  skills: ReadonlyArray<{ slug?: unknown; name?: unknown }>,
): ExpandedSkillItem[] {
  const out: ExpandedSkillItem[] = [];
  for (const s of skills) {
    const slug = s?.slug;
    if (typeof slug !== 'string' || !isValidSkillSlug(slug)) continue;
    const name = typeof s?.name === 'string' && s.name !== '' ? s.name : slug;
    const found = resolveSkillMarkdown(slug);
    if (found) {
      out.push({ slug, name: found.name, body: found.body, dir: found.dir });
    } else {
      logger.warn('context-expander：skill 不可用，降级占位', { slug });
      out.push({ slug, name, body: SKILL_UNAVAILABLE });
    }
  }
  return out;
}

/** workspace 目录：注入优先，生产走 getWorkspace（真值：Workspace.directoryPath）。
 *  两路都包 try/catch：注入分支模拟 getWorkspace 在 DB 不可用 / 表不存在时的行为，
 *  生产分支直接调 getWorkspace。任一路抛错都会逃逸出 expandMessageContext 违反
 *  「expander 永不抛错」契约——按 marketplaceSkillMdPath 同款守卫降级返回 null，
 *  让下游 wsFs=null → 文件全部 content=null。 */
function workspaceDirOf(workspaceId: string | null): string | null {
  if (!workspaceId) return null;
  try {
    if (deps.workspaceDir) return deps.workspaceDir(workspaceId);
    return getWorkspace(workspaceId)?.directoryPath ?? null;
  } catch (err) {
    logger.warn('context-expander：workspace 目录解析失败，降级', {
      workspaceId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 生产路径：从 repos 构建会话元信息；DB 不可用 / 查无 → null（调用方降级 missing）。
 *  memberNames 取 WorkspaceAgentMember.agentName（v2.2 JOIN 展示名，缺名回退 agent_user_id），
 *  session_members.instance_id 与 workspace 成员交集过滤（跨 workspace 定义不混入）。 */
function buildSessionMeta(sessionId: string): SessionMetaInput | null {
  try {
    const s = getSession(sessionId);
    if (s === null) return null;
    const instIds = new Set(listSessionMembers(sessionId).map((m) => m.instanceId));
    const names = listMembers(s.workspaceId)
      .filter((m) => instIds.has(m.instanceId))
      .map((m) => m.agentName);
    return {
      workspaceId: s.workspaceId,
      title: s.title,
      kind: s.kind,
      lastMessageAt: s.lastMessageAt,
      memberNames: names,
      messageCount: countMessagesBySession(sessionId),
    };
  } catch (err) {
    logger.warn('context-expander：会话元信息构建失败，降级 missing', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * 契约层路径检查：renderer 契约是 workspace 相对路径（FileContextItem 注释），
 * 绝对路径 / `.` / `..` / 父逃逸前缀一律拒绝（输入面在 renderer，此处是信任
 * 边界的第一层）。合法 dotfile（.env / .github/…）是正常 workspace 内容，
 * 不因 startsWith('.') 一刀切拒绝（I4 修复：旧实现静默降级且提示误导）。
 * 符号链接逃逸由 WorkspaceFS.assertInWorkspace 的 realpath 防御兜底（第二层）。
 */
function isSafeRelativePath(p: string): boolean {
  if (p === '' || path.isAbsolute(p)) return false;
  const norm = path.normalize(p);
  return norm !== '.' && norm !== '..' && !norm.startsWith(`..${path.sep}`);
}

/** 构造文件夹不可访问 / 越界降级项（永不抛错契约） */
function makeMissingFolder(folderPath: string): ExpandedFolderItem {
  return {
    path: folderPath,
    entries: [],
    totalFiles: 0,
    totalDirs: 0,
    truncated: false,
    missing: true,
  };
}

interface FolderBfsTask {
  absDir: string;
  /** 相对工作空间根的路径（'/' 分隔，供嵌套 .gitignore 规则匹配） */
  wsRelDir: string;
  /** 相对目标文件夹自身的路径（顶层为 ''） */
  subRelDir: string;
  /** 相对目标文件夹的深度（直接子项为 0） */
  depth: number;
  layers: readonly GitignoreLayer[];
}

interface ManifestCandidate {
  /** 相对目标文件夹的展示路径（不含尾 '/'，输出清单时目录补 '/'） */
  relPath: string;
  depth: number;
  isDirectory: boolean;
}

/** 浅层优先排序：depth ASC → isDirectory DESC → 自然序 → 码元序（与 workspace-file-index 对齐） */
function compareManifestCandidates(a: ManifestCandidate, b: ManifestCandidate): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
  const nat = NATURAL_COLLATOR.compare(a.relPath, b.relPath);
  if (nat !== 0) return nat;
  if (a.relPath < b.relPath) return -1;
  if (a.relPath > b.relPath) return 1;
  return 0;
}

/**
 * 文件夹展开本地有界 BFS 兜底（spec 2026-12-13 §4.4.3）：
 * - 先加载从工作空间根到目标目录父级的全部祖先 `.gitignore` 层（多仓子仓规则生效）；
 * - 按广度优先逐层扫描目标目录，复用 `ignore-rules.ts` 排除固定黑名单与嵌套 `.gitignore`；
 * - 严禁跟随 `dirent.isSymbolicLink()` 目录（防符号链接逃逸与环路）；
 * - 遵守时间预算（500ms）与访问上限（20,000 条），最终按浅层优先取前 `maxEntries` 条。
 * - 若目标根目录本身读取失败返回 `null`（交由调用方降级 `missing: true`）。
 */
async function scanFolderFallback(
  wsFs: WorkspaceFS,
  realRoot: string,
  folderRelPath: string,
  folderAbsPath: string,
  maxEntries: number,
  timeBudgetMs: number,
  visitCap: number,
): Promise<FolderManifestResult | null> {
  const startedAt = Date.now();
  let budgetExhausted = false;
  const isTimeOver = (): boolean => {
    if (budgetExhausted) return true;
    if (Date.now() - startedAt > timeBudgetMs) {
      budgetExhausted = true;
      return true;
    }
    return false;
  };

  // proxy 模式下为密文 `.gitignore` 提供经 WorkspaceFS / ContentIo 解密的回退，
  // 异常一律捕获并返回 null，守住 expandMessageContext 永不抛错契约
  const isProxyMode = getFileIoService().effectiveMode() === 'proxy';
  const ignoreHooks: IgnoreLoadHooks = {
    logWarn: (msg, meta) => {
      logger.warn(`context-expander：${msg}`, meta);
    },
    ...(isProxyMode
      ? {
          readEncryptedFallback: async (absPath: string): Promise<Buffer | null> => {
            try {
              const relPath = path.relative(realRoot, absPath);
              if (
                relPath === '' ||
                relPath === '..' ||
                relPath.startsWith(`..${path.sep}`) ||
                path.isAbsolute(relPath)
              ) {
                return null;
              }
              return await wsFs.readFile(relPath);
            } catch (err) {
              logger.warn('context-expander：proxy 解密读取 .gitignore 失败，已跳过', {
                absPath,
                error: err instanceof Error ? err.message : String(err),
              });
              return null;
            }
          },
        }
      : {}),
  };

  // 加载工作空间根及全部祖先目录的 .gitignore（目标目录自身的 .gitignore 在 BFS 首节点加载）
  const ancestorLayers: GitignoreLayer[] = [];
  const rootLayer = await loadGitignoreLayer(realRoot, '', ignoreHooks);
  if (rootLayer !== null) {
    ancestorLayers.push(rootLayer);
  }
  const segments = folderRelPath.split('/');
  let curAbs = realRoot;
  let curRel = '';
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    curAbs = path.join(curAbs, seg);
    curRel = curRel === '' ? seg : `${curRel}/${seg}`;
    const layer = await loadGitignoreLayer(curAbs, curRel, ignoreHooks);
    if (layer !== null) {
      ancestorLayers.push(layer);
    }
  }

  const queue: FolderBfsTask[] = [
    {
      absDir: folderAbsPath,
      wsRelDir: folderRelPath,
      subRelDir: '',
      depth: 0,
      layers: ancestorLayers,
    },
  ];
  let queueHead = 0;
  const candidates: ManifestCandidate[] = [];
  let totalFiles = 0;
  let totalDirs = 0;
  let visited = 0;

  while (queueHead < queue.length) {
    if (isTimeOver()) break;
    const task = queue[queueHead++]!;

    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(task.absDir, { withFileTypes: true });
    } catch (err) {
      if (task.depth === 0) {
        logger.warn('context-expander：目标文件夹读取失败，降级 missing', {
          path: folderRelPath,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
      // 深层子目录无权限或并发被删时安全跳过，不中断其余目录
      continue;
    }

    if (isTimeOver()) break;

    let hasGitignore = false;
    for (let i = 0; i < dirents.length; i++) {
      const d = dirents[i]!;
      if (d.name === '.gitignore' && !d.isDirectory() && !d.isSymbolicLink()) {
        hasGitignore = true;
        break;
      }
    }

    let layers = task.layers;
    if (hasGitignore) {
      const layer = await loadGitignoreLayer(task.absDir, task.wsRelDir, ignoreHooks);
      if (isTimeOver()) break;
      if (layer !== null) {
        layers = [...task.layers, layer];
      }
    }

    for (let i = 0; i < dirents.length; i++) {
      if ((i & 63) === 0 && isTimeOver()) break;
      const d = dirents[i]!;
      const isSymlink = d.isSymbolicLink();
      // 符号链接目录绝不递归进入（防逃逸与目录环）；仅收录非符号链接目录或文件/符号链接叶项
      const isDir = !isSymlink && d.isDirectory();
      if (!isDir && !isSymlink && !d.isFile()) continue;

      if (isAlwaysHiddenEntry(d.name, isDir)) continue;

      const wsRelPath = `${task.wsRelDir}/${d.name}`;
      if (layers.length > 0 && isIgnoredByLayers(wsRelPath, isDir, layers)) {
        continue;
      }

      if (visited >= visitCap) {
        budgetExhausted = true;
        break;
      }
      visited++;

      const subRelPath = task.subRelDir === '' ? d.name : `${task.subRelDir}/${d.name}`;
      candidates.push({
        relPath: subRelPath,
        depth: task.depth,
        isDirectory: isDir,
      });

      if (isDir) {
        totalDirs++;
        queue.push({
          absDir: path.join(task.absDir, d.name),
          wsRelDir: wsRelPath,
          subRelDir: subRelPath,
          depth: task.depth + 1,
          layers,
        });
      } else {
        totalFiles++;
      }
    }
  }

  candidates.sort(compareManifestCandidates);
  const take = Math.min(maxEntries, candidates.length);
  const entries = new Array<string>(take);
  for (let i = 0; i < take; i++) {
    const item = candidates[i]!;
    entries[i] = item.isDirectory ? `${item.relPath}/` : item.relPath;
  }

  return {
    entries,
    totalFiles,
    totalDirs,
    truncated: budgetExhausted || totalFiles + totalDirs > maxEntries,
  };
}

export async function expandMessageContext(
  workspaceId: string | null,
  context: MessageContext,
): Promise<ExpandedContext> {
  // 1. skills：逐 slug 展开；失败降级占位（不阻塞）。
  //    I5 元素级防御：非 {slug,name:string} 形状的元素直接跳过——IPC 入口
  //    sanitizeMessageContext 已剔除，此处兜底绕过入口的路径（resume 重放 /
  //    历史行 context_json），「永不抛错」契约不能依赖上游全对。
  //    展开成功的项带技能目录 dir（spec 2026-12-22 §6.7）；占位项不带——没有可给的目录
  const skills: ExpandedSkillItem[] = [];
  for (const s of context.skills) {
    if (typeof s?.slug !== 'string' || typeof s?.name !== 'string') continue;
    const found = resolveSkillMarkdown(s.slug);
    if (found) {
      skills.push({ slug: s.slug, name: found.name, body: found.body, dir: found.dir });
    } else {
      logger.warn('context-expander：skill 不可用，降级占位', { slug: s.slug });
      skills.push({ slug: s.slug, name: s.name, body: SKILL_UNAVAILABLE });
    }
  }

  // 2. files：内联读取（单文件 + 总量双上限，超限/失败/逃逸降级 content=null）。
  //    路径防御复用 WorkspaceFS.assertInWorkspace（字符串边界 + 符号链接 realpath，
  //    与 file:* IPC 同一信任边界）。I5：path 非字符串的元素无法构成降级条目
  //    （ExpandedFileItem.path 契约 string），跳过不产半截项
  const root = workspaceDirOf(workspaceId);
  const wsFs = root !== null ? new WorkspaceFS(root) : null;
  const files: ExpandedFileItem[] = [];
  let total = 0;
  for (const f of context.files) {
    if (typeof f?.path !== 'string') continue;
    if (wsFs === null || !isSafeRelativePath(f.path)) {
      files.push({ path: f.path, content: null });
      continue;
    }
    try {
      const abs = wsFs.assertInWorkspace(f.path);
      const stat = await fs.promises.stat(abs);
      if (stat.size > MAX_INLINE_FILE_BYTES || total + stat.size > MAX_TOTAL_INLINE_BYTES) {
        files.push({ path: f.path, content: null });
        continue;
      }
      const content = await fs.promises.readFile(abs, 'utf-8');
      total += stat.size;
      files.push({ path: f.path, content });
    } catch (err) {
      logger.warn('context-expander：文件读取失败，降级引用', {
        path: f.path,
        error: err instanceof Error ? err.message : String(err),
      });
      files.push({ path: f.path, content: null });
    }
  }

  // 3. images（多模态 Task 5，spec 2026-09-26 §6）：读文件转 base64 进
  //    ExpandedContext.images；读取失败 / 超 8MB / 路径逃逸 / 未知扩展名
  //    一律剔除并记入 droppedImages（Task 8 的 runtime 据此注入
  //    [图片加载失败: path] 占位——本层不掺渲染字符串）。
  //    与 skills/files 同款双层防御：sanitize 入口已过滤，此处元素级守卫
  //    兜底历史行 / resume 重放；单图失败绝不阻塞消息派发（永不抛错契约）。
  //    畸形元素直接跳过不进 droppedImages（path 可能不是字符串，占位无从渲染）。
  const images: ExpandedImageItem[] = [];
  const droppedImages: string[] = [];
  if (Array.isArray(context.images)) {
    for (const img of context.images) {
      if (
        typeof img?.path !== 'string' ||
        typeof img.w !== 'number' ||
        typeof img.h !== 'number'
      ) {
        continue;
      }
      const mime = IMAGE_MIME_BY_EXT[path.extname(img.path).toLowerCase()];
      if (mime === undefined) {
        logger.warn('context-expander：图片扩展名不在白名单，剔除', { path: img.path });
        droppedImages.push(img.path);
        continue;
      }
      if (wsFs === null || !isSafeRelativePath(img.path)) {
        logger.warn('context-expander：图片路径非法（逃逸 / 无 workspace），剔除', { path: img.path });
        droppedImages.push(img.path);
        continue;
      }
      try {
        const abs = wsFs.assertInWorkspace(img.path);
        const stat = await fs.promises.stat(abs);
        // base64 长度 = 4·⌈n/3⌉：按 stat 预判超限，避免把大文件整个读进内存
        if (4 * Math.ceil(stat.size / 3) > MAX_IMAGE_BASE64_CHARS) {
          logger.warn('context-expander：图片 base64 超 8MB 上限，剔除', {
            path: img.path,
            size: stat.size,
          });
          droppedImages.push(img.path);
          continue;
        }
        const base64 = (await fs.promises.readFile(abs)).toString('base64');
        // stat 与 readFile 之间文件可能增长（TOCTOU），编码后复核边界
        if (base64.length > MAX_IMAGE_BASE64_CHARS) {
          logger.warn('context-expander：图片 base64 超 8MB 上限（编码后复核），剔除', {
            path: img.path,
          });
          droppedImages.push(img.path);
          continue;
        }
        images.push({ path: img.path, mime, base64, w: img.w, h: img.h });
      } catch (err) {
        logger.warn('context-expander：图片读取失败，剔除', {
          path: img.path,
          error: err instanceof Error ? err.message : String(err),
        });
        droppedImages.push(img.path);
      }
    }
  }

  // 4. sessions（跨会话引用 spec 2026-09-30 §6）：指针级展开——存在性 + workspace
  //    归属校验 → 元信息；失败降级 missing（永不抛错契约，元素级防御同 skills I5）。
  //    workspaceId 为 null 时 meta.workspaceId === workspaceId 恒 false → 全部
  //    missing（无 workspace 上下文不注入指针，范围门语义）。title 一律用选择时
  //    快照（missing 时保留原值供回溯，meta.title 不覆盖用户所见）。
  const sessions: ExpandedSessionItem[] = [];
  if (Array.isArray(context.sessions)) {
    for (const s of context.sessions) {
      if (typeof s?.sessionId !== 'string' || s.sessionId === '' || typeof s?.title !== 'string') continue;
      const meta = (() => {
        try {
          return deps.sessionMeta ? deps.sessionMeta(s.sessionId) : buildSessionMeta(s.sessionId);
        } catch (err) {
          logger.warn('context-expander：会话元信息查找失败，降级 missing', {
            sessionId: s.sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        }
      })();
      sessions.push(
        meta !== null && meta.workspaceId === workspaceId
          ? {
              sessionId: s.sessionId,
              title: s.title,
              kind: meta.kind,
              memberNames: meta.memberNames,
              messageCount: meta.messageCount,
              lastMessageAt: meta.lastMessageAt,
              missing: false,
            }
          : { sessionId: s.sessionId, title: s.title, kind: 'chat', memberNames: [], messageCount: 0, lastMessageAt: null, missing: true },
      );
    }
  }

  // 5. folders（文件夹引用选择 1，spec 2026-12-13 §4.4.3）：目录结构清单展开。
  //    安全守门先于快路径与兜底：必须先过 isSafeRelativePath + wsFs.assertInWorkspace +
  //    stat.isDirectory() + realpath 二次核验，防止已删 / 被替换为普通文件 / 符号链接逃逸的目录
  //    误从过期索引返回；任何非法输入或 IO 失败一律降级 missing: true（永不抛错契约）。
  const folders: ExpandedFolderItem[] = [];
  if (Array.isArray(context.folders) && context.folders.length > 0) {
    let realRoot: string | null = null;
    if (root !== null) {
      try {
        realRoot = await fs.promises.realpath(root);
      } catch (err) {
        logger.warn('context-expander：解析 workspace 真实根路径失败，文件夹全部降级 missing', {
          workspaceId,
          error: err instanceof Error ? err.message : String(err),
        });
        realRoot = null;
      }
    }

    const seenFolders = new Set<string>();
    for (const f of context.folders) {
      if (folders.length >= MAX_CONTEXT_FOLDERS) break;
      if (typeof f?.path !== 'string') continue;

      const trimmed = f.path.trim();
      const stripped = trimmed.replace(/\/+$/, '');
      const displayPath = stripped.length > 0 ? stripped : trimmed;
      if (seenFolders.has(displayPath)) continue;
      seenFolders.add(displayPath);

      if (wsFs === null || realRoot === null || !isSafeRelativePath(displayPath)) {
        folders.push(makeMissingFolder(displayPath));
        continue;
      }

      let realTarget: string;
      let canonicalRel: string;
      try {
        const abs = wsFs.assertInWorkspace(displayPath);
        const stat = await fs.promises.stat(abs);
        if (!stat.isDirectory()) {
          folders.push(makeMissingFolder(displayPath));
          continue;
        }
        realTarget = await fs.promises.realpath(abs);
        if (!isInsideDir(realRoot, realTarget, { win32: PATH_SEMANTICS_WIN32 })) {
          folders.push(makeMissingFolder(displayPath));
          continue;
        }
        canonicalRel = path.relative(realRoot, realTarget).split(path.sep).join('/');
        // 拦截工作空间根自身、逃逸形态以及任意层级的 .git 目录段（含经工作空间内符号链接
        // 指向根/子仓 .git 或其子目录的绕过路径；精确匹配 '.git' 段，不误伤 '.github'）。
        if (
          canonicalRel === '' ||
          canonicalRel === '.' ||
          canonicalRel === '..' ||
          canonicalRel.startsWith('../') ||
          path.isAbsolute(canonicalRel) ||
          canonicalRel.split('/').some((seg) => seg.toLowerCase() === '.git') ||
          displayPath.split('/').some((seg) => seg.toLowerCase() === '.git')
        ) {
          folders.push(makeMissingFolder(displayPath));
          continue;
        }
      } catch (err) {
        logger.warn('context-expander：文件夹校验失败，降级 missing', {
          path: displayPath,
          error: err instanceof Error ? err.message : String(err),
        });
        folders.push(makeMissingFolder(displayPath));
        continue;
      }

      // 优先快路径：仅当未注入测试 workspaceDir（或测试显式注入 listFolderManifest）且 workspaceId 非空时尝试
      let manifest: FolderManifestResult | null = null;
      if (workspaceId !== null) {
        const fastManifestFn =
          deps.listFolderManifest ??
          (deps.workspaceDir === undefined
            ? (wsId: string, rel: string, max: number) =>
                getFileIndexManager().listFolderManifest(wsId, rel, max)
            : undefined);
        if (fastManifestFn !== undefined) {
          try {
            manifest = await fastManifestFn(
              workspaceId,
              canonicalRel,
              MAX_FOLDER_MANIFEST_ENTRIES,
            );
          } catch (err) {
            logger.warn('context-expander：文件索引快路径读取文件夹清单失败，降级本地 BFS', {
              workspaceId,
              path: displayPath,
              error: err instanceof Error ? err.message : String(err),
            });
            manifest = null;
          }
        }
      }

      // 兜底路径：索引未就绪或测试注入目录时执行本地有界 BFS
      if (manifest === null) {
        manifest = await scanFolderFallback(
          wsFs,
          realRoot,
          canonicalRel,
          realTarget,
          MAX_FOLDER_MANIFEST_ENTRIES,
          FOLDER_FALLBACK_TIME_BUDGET_MS,
          FOLDER_FALLBACK_VISIT_CAP,
        );
      }

      if (manifest === null) {
        folders.push(makeMissingFolder(displayPath));
        continue;
      }

      folders.push({
        path: displayPath,
        entries: manifest.entries,
        totalFiles: manifest.totalFiles,
        totalDirs: manifest.totalDirs,
        truncated: manifest.truncated,
        missing: false,
      });
    }
  }

  return { skills, files, folders, images, droppedImages, sessions };
}
