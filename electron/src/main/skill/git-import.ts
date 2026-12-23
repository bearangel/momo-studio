// electron/src/main/skill/git-import.ts
// P2.6：从 Git 仓库导入 skill（spec 2026-09-24 §3，D1-D6）。
// 机制：HTTPS zip 归档下载（零 git 依赖）→ 归档安装核识别（任意深度、整包校验）→ 预览清单；
// 确认后从 tmp 读回归档交安装核落盘——幂等 / 覆盖 / 路径防御 / 分类 / 落盘后的池内重配置
// 都在核里（2026-12-22 技能包安装通道设计 §6.2 / §6.3）。
// 两通道经 importId 关联：scan 下载落 tmp，import 一次性消费后清理。
//
// 地址三种形态（resolveSkillSourceUrl，界面 Git 导入与 agent 的 install_skill 共用）：
//   - 仓库地址 → 默认分支归档（buildArchiveUrl，白名单 host）；
//   - github.com/<o>/<r>/archive/<ref>.zip → 原样下载，按 repo 规则识别（恒剥顶层）；
//   - github.com/<o>/<r>/releases/download/<tag>/<file>.zip → 原样下载，按 zip 规则识别，
//     根级技能没有 name 时 slug 取文件名去 .zip。
// 直链只对 github.com 的这两种路径形态开放（设计 §8：下载源白名单不放松）。
//
// 导入纪律：本模块对 agent/runtime-registry 没有任何依赖——落盘后的池内重配置由安装核的
// reconfigureAfterSkillWrite 调用期动态 import 发起（静态边会让 skill/ 模块进运行时注册表的
// 静态闭包而成环，设计 §4）。网络层失败的人话与脱敏取自 util/ 的两个叶子模块（network-error
// 只再依赖 error-prefix；redact 无依赖）——仓库内的静态导入闭包里没有回边，不给 skill/ 引入环。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { logger } from '../logger';
import { resolveTmpDir } from '../paths';
import { describeNetworkError } from '../util/network-error';
import { redactSecrets } from '../util/redact';
import { getSkillsDir, type UploadedSkill } from './zip-uploader';
import { normalizeOptionalSkillCategory } from './category-rules';
import {
  installSkillArchive,
  scanSkillArchive,
  validateSkillPlans,
  type ArchiveOrigin,
} from './archive-install';
import { MAX_SKILL_ARCHIVE_BYTES } from './skill-archive-base';

export interface ScannedSkill { slug: string; name: string; description: string }

/** host 适配器（白名单，gitee 等后续可加——D1） */
const HOST_ADAPTERS: Array<{ hosts: string[]; build: (owner: string, repo: string) => string }> = [
  { hosts: ['github.com', 'www.github.com'], build: (o, r) => `https://codeload.github.com/${o}/${r}/zip/HEAD` },
  { hosts: ['gitlab.com'], build: (o, r) => `https://gitlab.com/${o}/${r}/-/archive/HEAD/${r}.zip` },
];

/** 解析仓库 URL：非 https / 不是合法 URL 抛中文错 */
function parseHttpsUrl(rawUrl: string): URL {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new Error('仓库地址不是合法 URL'); }
  if (u.protocol !== 'https:') throw new Error('仓库地址必须以 https:// 开头');
  return u;
}

/** URL 里的仓库名（路径第二段，.git 后缀剥掉）——根级 SKILL.md 没有 name 时 slug 兜底用 */
function repoNameOf(u: URL): string {
  return (u.pathname.split('/').filter(Boolean)[1] ?? '').replace(/\.git$/, '');
}

/** 解析仓库 URL → 归档 zip URL。非 https / 未知 host / 缺 owner-repo 抛中文错 */
export function buildArchiveUrl(repoUrl: string): string {
  const u = parseHttpsUrl(repoUrl);
  const segs = u.pathname.split('/').filter(Boolean).map((s) => s.replace(/\.git$/, ''));
  if (segs.length < 2 || !segs[0] || !segs[1]) {
    throw new Error('仓库地址需含 <owner>/<repo>（如 https://github.com/obra/superpowers）');
  }
  // 多余路径段（/tree/main 等）忽略——MVP 恒用默认分支 HEAD（spec §8 非目标）
  const adapter = HOST_ADAPTERS.find((a) => a.hosts.includes(u.host));
  if (!adapter) throw new Error(`暂不支持 ${u.host}（当前支持 github.com / gitlab.com）`);
  return adapter.build(segs[0]!, segs[1]!);
}

/**
 * 技能来源地址（技能包安装通道设计 §6.3）。url 是真正去下载的地址；repoName / label 供
 * 归档安装核在根级 SKILL.md 没有 frontmatter.name 时取 slug（archiveLabelOf）。
 *   - repo：仓库地址 → 默认分支归档（buildArchiveUrl 的结果）；
 *   - archive-direct：github.com/<o>/<r>/archive/<ref>.zip，原样下载，按 repo 规则识别；
 *   - zip-direct：github.com/<o>/<r>/releases/download/<tag>/<file>.zip，原样下载，按 zip 规则识别。
 */
export type SkillSourceUrl =
  | { kind: 'repo'; url: string; repoName: string }
  | { kind: 'archive-direct'; url: string; repoName: string }
  | { kind: 'zip-direct'; url: string; repoName: string; label: string };

/** 直链放行的 host——与仓库地址的 github 适配器同一份名单 */
const DIRECT_LINK_HOSTS = ['github.com', 'www.github.com'];
/** github.com/<owner>/<repo>/releases/download/<tag>/<file>.zip（Release 资产） */
const RELEASE_DOWNLOAD_RE = /^\/([^/]+)\/([^/]+)\/releases\/download\/[^/]+\/([^/]+)\.zip$/i;
/** github.com/<owner>/<repo>/archive/<ref>.zip（<ref> 可以是短 sha，也可以是 refs/heads/<分支>） */
const ARCHIVE_ZIP_RE = /^\/([^/]+)\/([^/]+)\/archive\/.+\.zip$/i;

/** 解析用户给的地址：直链形态之外一律回落 buildArchiveUrl（白名单、https、缺 owner/repo 的中文报错都在那里） */
export function resolveSkillSourceUrl(rawUrl: string): SkillSourceUrl {
  const u = parseHttpsUrl(rawUrl);
  if (DIRECT_LINK_HOSTS.includes(u.host)) {
    const release = RELEASE_DOWNLOAD_RE.exec(u.pathname);
    if (release) {
      return {
        kind: 'zip-direct',
        url: u.href,
        repoName: repoNameOf(u),
        label: release[3]!.replace(/\.zip$/i, ''),
      };
    }
    if (ARCHIVE_ZIP_RE.test(u.pathname)) return { kind: 'archive-direct', url: u.href, repoName: repoNameOf(u) };
  }
  return { kind: 'repo', url: buildArchiveUrl(rawUrl), repoName: repoNameOf(u) };
}

/** 归档安装核的来源：Release 资产是 zip 文件，其余是带「仓库-分支/」顶层的仓库归档 */
export function archiveOriginOf(source: SkillSourceUrl): ArchiveOrigin {
  return source.kind === 'zip-direct' ? 'zip' : 'repo';
}

/** 归档安装核的标签（根级 SKILL.md 没有 name 时取 slug）：Release 资产 = 文件名去 .zip，其余 = 仓库名 */
export function archiveLabelOf(source: SkillSourceUrl): string {
  return source.kind === 'zip-direct' ? source.label : source.repoName;
}

/** 下载停滞判定（ms）：连续这么久没有收到新字节才算断——真断网 30 秒内报错，慢而不断的网络装得完 */
export const FETCH_STALL_MS = 30_000;
/** 下载总时长上限（ms） */
export const FETCH_TOTAL_MS = 10 * 60_000;

/**
 * 告警日志的消息文字：调用方（与测试）按它筛「网络层下载失败」这一类告警
 */
const DOWNLOAD_FAILED_LOG = '仓库压缩包下载失败';

/**
 * 网络层失败的人话包装——只挂在两处网络边界上（fetch 调用、流读取），即各自与 timedOut 竞速的那一份。
 * 照 marketplace/installer 的 downloadFile（M2.5 A2）：UI 只收人话，原文只进主进程日志。三件事：
 *   - 中段永远是 describeNetworkError（util/network-error——同一件事的单点）的人话：认得出给短句
 *     （无法解析域名 / 连接被拒绝 / 证书校验失败…），认不出是它的回落「网络请求失败」。Node 的 fetch
 *     对域名解析不了 / 连接被拒 / TLS 失败 / 代理不可达一律同一句 TypeError: fetch failed，区分原因的
 *     信息全在 cause 链上——原始 message 既不对用户透出，单看也没有诊断价值；
 *   - 原文进日志：带 host 与 pathname（不含查询串与 hash——可能带 token 形态的查询串，同 scanGitRepoSkills
 *     的做法）。只带 host 单看日志认不出是哪个仓库。meta 里不放原始 Error 对象：electron-log 渲染它
 *     只打 name / message / stack，不带 cause——底层原因恰恰在 cause 链上，所以先展开（inspect）再记，
 *     并经 redactSecrets 脱敏；
 *   - 诊断链保留：新错误挂 { cause: err }，调用方仍拿得到原始错误。
 * 超时（经 timedOut 落定）与「响应到手就不读」的退出不经过这里——文案与次序不变。
 */
function rethrowAsNetworkFailure(err: unknown, host: string, pathname: string): never {
  logger.warn(DOWNLOAD_FAILED_LOG, {
    host,
    pathname,
    error: redactSecrets(inspect(err, { depth: 4 }), { includeQueryToken: true }),
  });
  throw new Error(`下载失败：${describeNetworkError(err)}——请检查网络或代理后重试`, { cause: err });
}

/**
 * 默认下载实现（原 defaultFetchZip；界面 Git 导入与 agent 的 install_skill 共用）：
 *   - 停滞判定：每收到一块数据重置 FETCH_STALL_MS 定时器（响应头到达也算收到了数据）；
 *   - 总时长：另设 FETCH_TOTAL_MS 定时器。任一到点就中断连接并以对应的中文报错收口；
 *   - 大小上限：content-length 预检 + 流式累计，超过 MAX_SKILL_ARCHIVE_BYTES 即断；
 *   - 404 / 401 归一为「私有 / 不存在」中文报错；
 *   - 网络层失败（fetch 自己拒绝、响应流中途出错）包成「下载失败：<人话>——请检查网络或代理后重试」，
 *     原文进告警日志、cause 保留（rethrowAsNetworkFailure）；
 *   - 状态码不对、声明的大小超限、没有响应体——响应已到手就不读的退出，一律先断开连接再报错。
 */
export async function fetchSkillArchive(url: string): Promise<Buffer> {
  const controller = new AbortController();
  // 超时由定时器自己收口，abort 只是顺手断开连接：流的 read() 不保证随 abort 拒绝，
  // 干等它就永远不会结束。下载正常结束时 timedOut 永远悬着；万一它还是拒绝了，
  // 不能变成未处理拒绝——先挂一个空 catch，竞速的那一份照样拿得到。
  let rejectTimeout: ((err: Error) => void) | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  timedOut.catch(() => {});
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  // 先让竞速以这条消息落定、再断开连接：反过来的话，流随 abort 的拒绝可能抢在前面，
  // 调用方拿到的就是 AbortError 而不是这句人话
  const timeOut = (message: string): void => {
    rejectTimeout?.(new Error(message));
    controller.abort();
  };
  // 响应已到手、不打算再读（状态码不对、声明的大小超限、没有响应体）：先断开连接再报错——
  // 响应体没人读，连接不该吊着。这类退出不经过竞速，直接 abort 再抛；超时那条走上面的
  // timeOut，次序另算。写成函数声明而不是箭头函数：只有函数声明才会被当成「不返回的调用」，
  // `if (!res.body) failWithoutReading(…)` 之后 res.body 才收窄成非 null
  function failWithoutReading(message: string): never {
    controller.abort();
    throw new Error(message);
  }
  // 两个定时器都 unref：下载结束 / 失败时在 finally 里清掉；万一漏清（或进程正在退出），
  // 一个还没到点的定时器也不该吊住主进程
  const armStall = (): void => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => timeOut('下载停滞超过 30 秒，网络不稳定，请稍后重试'),
      FETCH_STALL_MS,
    );
    stallTimer.unref();
  };
  // 日志记 host 与 pathname（不含查询串与 hash——同 scanGitRepoSkills 不打 URL 全文的做法）：
  // 地址本身不合法时都留空（它们只进日志，不该在报错路径上再抛一个错）
  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    host = parsed.host;
    pathname = parsed.pathname;
  } catch {
    // 取不到就留空——原始错误仍进日志
  }
  // 网络层失败 → 人话（rethrowAsNetworkFailure）。超时到点后我们自己 abort 让 fetch / read 拒绝的
  // 那一份是竞速里的输家（人话已经先落定）：原样抛回，不包装、不记告警——这层只管真正的网络层失败
  const onNetworkFailure = (err: unknown): never => {
    if (controller.signal.aborted) throw err;
    return rethrowAsNetworkFailure(err, host, pathname);
  };
  try {
    armStall();
    totalTimer = setTimeout(() => timeOut('下载超过 10 分钟，请检查网络'), FETCH_TOTAL_MS);
    totalTimer.unref();
    const res = await Promise.race([
      // 包装只挂在 fetch 这一份上：超时经 timedOut 落定，不经过它
      fetch(url, { signal: controller.signal }).catch(onNetworkFailure),
      timedOut,
    ]);
    if (res.status === 404 || res.status === 401) failWithoutReading('仓库不存在或为私有，当前仅支持公开仓库');
    if (!res.ok) failWithoutReading(`仓库压缩包下载失败：HTTP ${res.status}`);
    const lenHeader = Number(res.headers.get('content-length') ?? 0);
    if (lenHeader > MAX_SKILL_ARCHIVE_BYTES) failWithoutReading('仓库压缩包超过大小上限（100MB）');
    if (!res.body) failWithoutReading('仓库压缩包下载失败：无响应体');
    armStall();
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await Promise.race([reader.read().catch(onNetworkFailure), timedOut]);
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SKILL_ARCHIVE_BYTES) failWithoutReading('仓库压缩包超过大小上限（100MB）');
      chunks.push(Buffer.from(value));
      armStall();
    }
    return Buffer.concat(chunks);
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(totalTimer);
  }
}

/**
 * scan→import 会话表：importId → tmp zip 路径 + 归档安装核要的标签与来源（一次性，取出即删——D5）。
 * label / origin 取自 scan 时的地址解析，import 阶段原样交给安装核——保证根级无 name 条目
 * scan/import 两阶段 slug 一致（Minor ①），以及直链按 scan 时定下的规则识别。
 * archiveSha256 是 scan 时那份归档字节的摘要（终审修复波，I2 的同类）：预览清单列的是扫描到的那一份，
 * import 读回暂存后比对——卡 / 预览与导入之间暂存被换成另一份合法归档时不能照装。
 */
const IMPORT_SESSIONS = new Map<string, { tmpPath: string; label: string; origin: ArchiveOrigin; archiveSha256: string }>();

export async function scanGitRepoSkills(
  repoUrl: string,
  deps: { fetchZip?: (url: string) => Promise<Buffer>; tmpDir?: string } = {},
): Promise<{ importId: string; skills: ScannedSkill[] }> {
  const source = resolveSkillSourceUrl(repoUrl);
  const tmpDir = deps.tmpDir ?? resolveTmpDir();
  // 残留清理（进程崩溃兜底——D5）
  for (const f of fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : []) {
    if (f.startsWith('git-import-')) {
      try { fs.rmSync(path.join(tmpDir, f), { force: true }); } catch { /* 尽力 */ }
    }
  }
  const buffer = await (deps.fetchZip ?? fetchSkillArchive)(source.url);
  // 归档摘要先于一切：下面扫描与暂存的都是这一份字节
  const archiveSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  // 识别 + 撞名校验都在建会话之前：不过就抛——不落 tmp、不建会话、不进预览
  const origin = archiveOriginOf(source);
  const label = archiveLabelOf(source);
  const plans = scanSkillArchive(buffer, label, origin);
  validateSkillPlans(plans);
  const skills: ScannedSkill[] = plans.map(({ slug, name, description }) => ({ slug, name, description }));
  const importId = crypto.randomUUID();
  const tmpPath = path.join(tmpDir, `git-import-${importId}.zip`);
  fs.writeFileSync(tmpPath, buffer);
  IMPORT_SESSIONS.set(importId, { tmpPath, label, origin, archiveSha256 });
  // 日志不打 URL 全文（可能带 token 形态查询串），只打 host + 数量
  logger.info('Git 仓库 skill 扫描完成', { host: new URL(repoUrl).host, count: skills.length });
  return { importId, skills };
}

/**
 * 消费扫描会话并落盘：从 tmp 读回归档，交安装核按 scan 时定下的标签与来源安装，结果映射成
 * 既有的 `{ imported, failures }`（单条 I/O 失败不中断，逐条明细由对话框留窗展示）。
 *
 * category 可选（任务 5）：留空 = 不改动已有分类。
 * 分类名校验先于 IMPORT_SESSIONS.delete——非法名时会话保持有效，用户可带
 * 正确分类重试。分类记给 imported 里的技能（含同内容跳过的），failures 里的不记。
 *
 * 读回的暂存与 scan 时的归档摘要不等（扫描之后被换成另一份合法归档）→ 同一句「导入会话已失效」
 * （终审修复波）：预览清单列的是扫描到的那一份，被换过的那份没人看过。
 */
export async function importGitRepoSkills(
  importId: string,
  deps: { skillsDir?: string } = {},
  category?: string,
): Promise<{ imported: UploadedSkill[]; failures: Array<{ slug: string; reason: string }> }> {
  const normalizedCategory = normalizeOptionalSkillCategory(category);
  const session = IMPORT_SESSIONS.get(importId);
  if (!session) throw new Error('导入会话已失效，请重新扫描');
  IMPORT_SESSIONS.delete(importId);
  const { tmpPath, label, origin, archiveSha256 } = session;
  const skillsDir = deps.skillsDir ?? getSkillsDir();
  try {
    const buffer = fs.readFileSync(tmpPath);
    if (crypto.createHash('sha256').update(buffer).digest('hex') !== archiveSha256) {
      logger.warn('导入暂存与扫描时的不是同一份归档，已拒绝导入', { tmpPath });
      throw new Error('导入会话已失效，请重新扫描');
    }
    const outcome = await installSkillArchive(buffer, label, origin, {
      skillsDir,
      category: normalizedCategory,
    });
    return {
      imported: outcome.imported.map(({ slug, name, description }) => ({ slug, name, description })),
      failures: outcome.failures,
    };
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* 尽力 */ }
  }
}
