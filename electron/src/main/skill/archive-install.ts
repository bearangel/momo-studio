// electron/src/main/skill/archive-install.ts
//
// 归档安装核（技能包安装通道设计 2026-12-22 §6.1）——三个入口（界面「上传 zip」、界面
// 「从 Git 仓库导入」、agent 的 install_skill）共用的识别与落盘逻辑，只在这里写一遍：
//
//   - scanSkillArchive：纯解析不写盘。任意深度找 SKILL.md、定技能根与 slug、算逐技能内容 hash，
//     产出 SkillPlan（确认卡与「已装且内容相同」的判断都读它）。解析之前先过归档字节之外的上界
//     （条目数 / 缺失祖先目录数 / 每包技能数 / 将落盘字节，2026-12-23 终审修复波）。
//   - validateSkillPlans：撞名拦截（插件已提供的技能 / 系统预置技能 / 包内重名），抛中文错误。
//   - installSkillArchive：校验阶段整包全有或全无、零写入 → 写入阶段逐技能落盘，单条 I/O
//     失败不中断（旧版本原样保留、落 failures）。换入是「挪开 → 换入 → 再删」：旧目录先改名
//     挪到旁边，新目录改名进来失败就把旧目录改回原名——任何一步失败旧版本都在。
//
// 导入纪律：对 agent/runtime-registry 只做调用期动态 import（reconfigureAfterSkillWrite）——
// 静态边会让 skill/ 模块进入运行时注册表的静态闭包而成环（设计 §4）。
// tests/skill/archive-install.test.ts 的「导入纪律」用源码读取锁住这条。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { logger } from '../logger';
import { resolveSkillsDir } from '../paths';
import { listAllPluginSkills } from '../plugin/assembly';
import { normalizeOptionalSkillCategory } from './category-rules';
import { upsertSkillCategory } from '../storage/skill-categories/repo';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_ARCHIVE_ENTRIES,
  MAX_SKILL_ARCHIVE_MISSING_DIRS,
  MAX_SKILL_UNPACKED_BYTES,
  MAX_SKILLS_PER_ARCHIVE,
  assertArchiveEntryBudget,
  isIgnoredEntry,
  listBuiltinSkillSlugs,
  nameToSlug,
  parseFrontmatter,
  type SkillFrontmatter,
} from './skill-archive-base';

/**
 * 归档来源，决定顶层目录怎么剥（设计 §6.1 识别第 2 步）：
 *   - repo：仓库地址与 /archive/ 直链，归档必带「仓库-分支/」顶层 → 恒剥；
 *   - zip：zip 文件（界面上传、zipPath、Release 资产）→ 仅当唯一的顶层目录不直接含 SKILL.md 时剥。
 */
export type ArchiveOrigin = 'repo' | 'zip';

/** 识别出的一个技能（scanSkillArchive 的返回元素） */
export interface SkillPlan {
  slug: string;
  /** 展示名：frontmatter.name，没有则用 slug 兜底 */
  name: string;
  description: string;
  /** 技能根相对归档根（剥顶层后）的前缀，含尾斜杠；根级技能为 '' */
  dirPrefix: string;
  fileCount: number;
  /** 技能文件集的解压后字节数 */
  bytes: number;
  /** 逐技能内容 hash：文件按相对路径排序后「路径\0内容\0」串接的 SHA-256 */
  hash: string;
}

export type InstallOutcomeKind = 'installed' | 'overwritten' | 'skipped';

/** 落盘（或幂等跳过）后的一个技能 */
export interface InstalledSkill {
  slug: string;
  name: string;
  description: string;
  /** 技能目录路径 <skillsDir>/<slug>（缺省 skillsDir 时是绝对路径） */
  dir: string;
  files: number;
  bytes: number;
  /** 技能根目录一层条目名（去重、升序）——agent 据此一眼看到 requirements.txt、scripts/ 这些 */
  topLevel: string[];
  outcome: InstallOutcomeKind;
}

export interface InstallOutcome {
  imported: InstalledSkill[];
  failures: Array<{ slug: string; reason: string }>;
}

export interface InstallOptions {
  /** 技能目录，缺省 resolveSkillsDir()（<userData>/skills） */
  skillsDir?: string;
  /** 可选分类：留空 = 不改动已有分类 */
  category?: string;
}

/** 技能目录里的安装标记文件名——listInstalled 据此识别自定义技能，内容是逐技能内容 hash */
const HASH_MARK = '.sha256';
const SKILL_MD = 'SKILL.md';
/** 落盘每写这么多个文件让出一次事件循环 */
const YIELD_EVERY_FILES = 100;
/** 落盘临时目录的前缀——点开头，listInstalled 不列 */
const TMP_DIR_PREFIX = '.tmp-';
/** 换入时旧版本挪到旁边的目录名中缀：.<slug>.old-<uuid>——点开头，listInstalled 不列 */
const ASIDE_DIR_INFIX = '.old-';
/**
 * 残留清扫的龄期门槛：目录 mtime 距今满这么久才回收。按龄不按「见到就删」——界面安装与
 * agent 安装可能同时在跑，无条件删会删掉别人进行中的临时目录、刚挪开的旧版本。
 */
const RESIDUE_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * 解压后总量上限（字节），缺省 MAX_SKILL_UNPACKED_BYTES。
 * 真要超过 1GB 才触发的路径没法在单测里用真实数据走到（STORED 条目的实际长度受归档体积约束、
 * DEFLATE 条目被声明值封顶），所以留一个只给测试用的注入口，把上限换成一个小值。
 */
let unpackedLimitBytes = MAX_SKILL_UNPACKED_BYTES;

/** 【仅测试】注入解压后总量上限；传 undefined 恢复缺省。用完必须恢复，否则会影响同一进程里的后续用例。 */
export function __setUnpackedLimitForTest(bytes: number | undefined): void {
  unpackedLimitBytes = bytes ?? MAX_SKILL_UNPACKED_BYTES;
}

/**
 * 归档字节之外的三项上界（终审修复波，整分支终审 I1）——缺省是叶子模块里的常量，这里留一份可调的副本：
 *   - entries：中央目录的条目数；
 *   - missingDirs：adm-zip 解析时要补建的缺失祖先目录数；
 *   - skills：每个归档能装的技能数。
 * 前两项在解析之前由 assertArchiveEntryBudget 判；将落盘字节数复用 unpackedLimitBytes（见 scanArchive）。
 */
interface ArchiveLimits {
  entries: number;
  missingDirs: number;
  skills: number;
}
let archiveLimits: ArchiveLimits = {
  entries: MAX_SKILL_ARCHIVE_ENTRIES,
  missingDirs: MAX_SKILL_ARCHIVE_MISSING_DIRS,
  skills: MAX_SKILLS_PER_ARCHIVE,
};

/** 【仅测试】注入解析前的三项上界（只写给出的那几项）；传 undefined 全部恢复缺省。用完必须恢复。 */
export function __setArchiveLimitsForTest(limits: Partial<ArchiveLimits> | undefined): void {
  archiveLimits = {
    entries: limits?.entries ?? MAX_SKILL_ARCHIVE_ENTRIES,
    missingDirs: limits?.missingDirs ?? MAX_SKILL_ARCHIVE_MISSING_DIRS,
    skills: limits?.skills ?? MAX_SKILLS_PER_ARCHIVE,
  };
}

/** 上限的人话写法：1024 的整数次幂用 KB / MB / GB，其余写字节 */
function formatLimit(bytes: number): string {
  if (bytes % 1024 ** 3 === 0) return `${bytes / 1024 ** 3}GB`;
  if (bytes % 1024 ** 2 === 0) return `${bytes / 1024 ** 2}MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024}KB`;
  return `${bytes} 字节`;
}

/** 归档里一个将落盘的文件：rel 相对技能根 */
interface SkillFile {
  rel: string;
  data: Buffer;
}

/** 识别阶段的技能：公开的 SkillPlan 加上落盘要用的文件集（文件内容不出模块） */
interface ScannedSkill extends SkillPlan {
  files: SkillFile[];
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** frontmatter 的字符串字段：不是字符串（没写、或 YAML 里是数字 / 列表）一律当空串 */
function frontText(value: string | undefined): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 识别归档里的技能（纯解析不写盘）。
 *
 * 条目过滤：跳过目录项、OS 元数据（isIgnoredEntry）、路径含 .git 段、原始名含 `..` 的条目。
 * 技能根 = SKILL.md 所在目录：嵌套时 slug = 目录名，根级时 slug = frontmatter.name 的 kebab
 * 形式、没有用标签（去 .zip）。一个技能根里嵌着更深的 SKILL.md 时，外层仍是一个技能（文件集
 * 含内层）、内层另算一个。
 *
 * 抛错（都是中文人话）：压缩包超过大小上限 / 压缩包内条目过多 / 压缩包内目录过多 / 不是有效的压缩包 /
 * 压缩包不可信（条目声明大小为 0 却带数据）/ 解压后超过上限 / 压缩包内技能过多 /
 * 解压后将写入的数据超过上限（技能根相互嵌套）/ 无法解压条目 / 未发现 SKILL.md / 非法 slug。
 */
export function scanSkillArchive(buffer: Buffer, label: string, origin: ArchiveOrigin): SkillPlan[] {
  return scanArchive(buffer, label, origin).map((skill) => {
    const { files: _files, ...plan } = skill;
    return plan;
  });
}

function scanArchive(buffer: Buffer, label: string, origin: ArchiveOrigin): ScannedSkill[] {
  // 归档体积上限：先于解析——超限的字节连看都不看。三个入口不必各自再判一遍（下载侧的流式上限照旧保留）
  if (buffer.byteLength > MAX_SKILL_ARCHIVE_BYTES) {
    throw new Error(`压缩包超过大小上限（${formatLimit(MAX_SKILL_ARCHIVE_BYTES)}）`);
  }
  // 解析前的上界：只读中央目录数条目数与 adm-zip 将补建的缺失祖先目录数——adm-zip 解析的代价只看这两个数
  // （每个约 9KB 的对象），与归档体积无关，三道解压闸管不到；放在 scanArchive 这一处盖住三个入口与两次扫描
  assertArchiveEntryBudget(buffer, { maxEntries: archiveLimits.entries, maxMissingDirs: archiveLimits.missingDirs });
  const entries = parseArchive(buffer).filter((entry) => !isSkippedEntry(entry));

  // 解压后总量上限，三道，都不让超限的数据进内存：
  // ① 声明大小为 0 却带数据的条目直接拒绝、不读。adm-zip 的解压上限只在声明值 > 0 时生效（zlib 的
  //    maxOutputLength），CRC 又以压缩包自己的中央目录为准——声明写成 0 就能无上限地整个解压，
  //    ② 的合计还会恒为 0。真空文件（size 0、压缩数据 0 字节；空 DEFLATE 流也只有 2 字节）不在此列。
  for (const entry of entries) {
    if (entry.header.size === 0 && entry.header.compressedSize > 2) {
      throw new Error(`压缩包不可信：条目 ${entry.entryName} 声明大小为 0 却带有数据`);
    }
  }
  // ② 按条目头声明的大小累计，判在任何 getData() 之前——一个几十字节的归档声称解压后有十几 GB 时，
  //    不能先把它读进内存再发现。DEFLATE 条目的实际输出被声明值封顶，声明 0 的已在 ① 拒掉。
  let declaredBytes = 0;
  for (const entry of entries) declaredBytes += entry.header.size;
  if (declaredBytes > unpackedLimitBytes) {
    throw new Error(`压缩包解压后超过上限（${formatLimit(unpackedLimitBytes)}）`);
  }
  // ③ 读取时按实际解压出的字节数累计——兜 STORED 条目：它的实际长度 = 压缩数据的长度，声明管不着
  let actualBytes = 0;
  const files = resolveTopLevel(entries, origin).map(({ entry, rel }) => {
    const data = readEntry(entry);
    actualBytes += data.length;
    if (actualBytes > unpackedLimitBytes) {
      throw new Error(`压缩包解压后超过上限（${formatLimit(unpackedLimitBytes)}）`);
    }
    return { rel, data };
  });
  const skillMdFiles = files.filter((file) => file.rel === SKILL_MD || file.rel.endsWith(`/${SKILL_MD}`));
  if (skillMdFiles.length === 0) {
    throw new Error('未发现 SKILL.md（要求压缩包内含 SKILL.md 文件）');
  }

  if (skillMdFiles.length > archiveLimits.skills) {
    throw new Error(
      `压缩包内技能过多（共 ${skillMdFiles.length} 个，上限 ${archiveLimits.skills}）——请把技能拆到多个压缩包里分别安装`,
    );
  }

  // 识别拆两遍（终审修复波，I1）。第一遍定技能根、收文件集，累计「将落盘字节」= 各技能文件集之和：
  // 技能根相互嵌套时外层的文件集含内层，每一层都会各哈希一遍、同意后各写一遍——三道解压闸管的是归档
  // 字节，管不到这个倍数（终审实测：244KB 的归档同步卡 5.6 秒、同意后写 9.6GB）。先判上限，再逐个算 hash。
  let writeBytes = 0;
  const rooted = skillMdFiles.map((skillMd): Omit<ScannedSkill, 'hash'> => {
    const dirPrefix = skillMd.rel === SKILL_MD ? '' : skillMd.rel.slice(0, skillMd.rel.length - SKILL_MD.length);
    const front = frontmatterOf(skillMd.data.toString('utf-8'));
    // parseFrontmatter 只做类型断言、不校验：YAML 里把 name / description 写成数字或列表的当没有
    const frontName = frontText(front.name);
    const slug =
      dirPrefix === ''
        ? nameToSlug(frontName) || label.replace(/\.zip$/i, '')
        : (dirPrefix.slice(0, -1).split('/').pop() ?? '');
    // 路径防御前置：这几种 slug 拼到 <skillsDir>/<slug> 都会跑出技能目录；点开头的装进去还看不见
    if (isIllegalSlug(slug)) {
      throw new Error(`非法 slug：${slug || '(空)'}${slug.startsWith('.') ? '（不能以点开头）' : ''}`);
    }
    // 文件集 = 技能根前缀下的全部条目（根级 = 整包）；路径改成相对技能根——落盘与 hash 都用它。
    // 原始名含 `..` 的条目在入口已滤掉，这里切出来的相对路径不会再含 `..`。
    const skillFiles: SkillFile[] = [];
    for (const file of files) {
      if (dirPrefix !== '' && !file.rel.startsWith(dirPrefix)) continue;
      skillFiles.push({ rel: dirPrefix === '' ? file.rel : file.rel.slice(dirPrefix.length), data: file.data });
    }
    const bytes = skillFiles.reduce((sum, file) => sum + file.data.length, 0);
    writeBytes += bytes;
    return {
      slug,
      name: frontName || slug,
      description: frontText(front.description),
      dirPrefix,
      fileCount: skillFiles.length,
      bytes,
      files: skillFiles,
    };
  });
  if (writeBytes > unpackedLimitBytes) {
    throw new Error(
      `压缩包解压后将写入的数据超过上限（${formatLimit(unpackedLimitBytes)}）：包内的技能根相互嵌套，外层技能的文件集包含内层、每个技能都会各写一遍——请检查 SKILL.md 的位置，不要把技能嵌在技能里`,
    );
  }
  // 第二遍才逐个算内容 hash
  const skills: ScannedSkill[] = rooted.map((skill) => ({ ...skill, hash: hashSkillFiles(skill.files) }));
  // 处理次序确定：外层技能排在它内层的技能之前
  skills.sort((a, b) => (a.dirPrefix < b.dirPrefix ? -1 : 1));
  return skills;
}

/** 解析归档，返回全部条目：END 头在构造时读、中央目录到 getEntries() 才读——两步失败都是「不是有效的压缩包」 */
function parseArchive(buffer: Buffer): AdmZip.IZipEntry[] {
  try {
    return new AdmZip(buffer).getEntries();
  } catch (err) {
    throw new Error(`不是有效的压缩包：${errMessage(err)}`);
  }
}

/** 读一个条目的内容：读不出来（载荷损坏、条目加密）时点名条目，不让 adm-zip 的英文异常裸奔 */
function readEntry(entry: AdmZip.IZipEntry): Buffer {
  try {
    return entry.getData();
  } catch (err) {
    throw new Error(`无法解压压缩包内的条目 ${entry.entryName}：${errMessage(err)}`);
  }
}

/** 解压时跳过的条目：目录项、OS 元数据、.git 段、原始名含 `..`（路径防御 1） */
function isSkippedEntry(entry: AdmZip.IZipEntry): boolean {
  const name = entry.entryName;
  return (
    entry.isDirectory || isIgnoredEntry(name) || name.split('/').includes('.git') || name.includes('..')
  );
}

/**
 * 顶层剥除（设计 §6.1 识别第 2 步）。只有全部条目都在同一个顶层目录之下时才有包裹目录可剥；
 * 顶层平铺着多个条目时没有包裹，不剥。有包裹时按来源分两条：
 *   - repo 恒剥（归档必带「仓库-分支/」顶层，哪怕顶层直接含 SKILL.md）；
 *   - zip 只在包裹目录自己不是技能（不直接含 SKILL.md）时剥——my-skill/SKILL.md 不剥，slug = my-skill。
 */
function resolveTopLevel(
  entries: AdmZip.IZipEntry[],
  origin: ArchiveOrigin,
): Array<{ entry: AdmZip.IZipEntry; rel: string }> {
  const tops = new Set(entries.map((entry) => entry.entryName.split('/')[0] ?? ''));
  let strip = '';
  if (tops.size === 1) {
    const wrapper = `${[...tops][0] ?? ''}/`;
    const wrapped = entries.every((entry) => entry.entryName.startsWith(wrapper));
    const wrapperIsSkill = entries.some((entry) => entry.entryName === `${wrapper}${SKILL_MD}`);
    if (wrapped && (origin === 'repo' || !wrapperIsSkill)) strip = wrapper;
  }
  return entries.map((entry) => ({
    entry,
    rel: strip !== '' && entry.entryName.startsWith(strip) ? entry.entryName.slice(strip.length) : entry.entryName,
  }));
}

/**
 * slug 非法：空、以 `.` 开头、含 `..`、含路径分隔符。
 * 以 `.` 开头的含 `.` 本身（拼上去就是技能目录自己）；一般的 `.foo` 装进去 `listInstalled` 不列，
 * 名字恰为 `.tmp-…` 的还会在 1 小时后被残留清扫当成残留删掉——所以一律拒绝。
 */
function isIllegalSlug(slug: string): boolean {
  return slug === '' || slug.startsWith('.') || slug.includes('..') || slug.includes('/') || slug.includes('\\');
}

/**
 * frontmatter 只在解析出来是对象时才用：`---\nnull\n---` 解析出 null（parseFrontmatter 对 yamlLoad 的
 * 结果只做类型断言），直接取字段会抛英文 TypeError。不是对象就当没有 frontmatter。
 */
function frontmatterOf(md: string): SkillFrontmatter {
  const parsed: unknown = parseFrontmatter(md);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
}

/** 逐技能内容 hash：相对路径排序后「路径\0内容\0」串接的 SHA-256（跨包同内容才相等） */
function hashSkillFiles(files: SkillFile[]): string {
  const h = crypto.createHash('sha256');
  for (const file of [...files].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
    h.update(file.rel);
    h.update('\0');
    h.update(file.data);
    h.update('\0');
  }
  return h.digest('hex');
}

/**
 * 撞名拦截，不过就抛中文错误（一条消息逐条点名出问题的技能），任一不过整包拒绝：
 *   - 包内重名；
 *   - 撞插件已提供的技能（zip 上传既有的导入拦截，统一到三个入口）；
 *   - 撞系统预置技能（create-skill 等）——运行时对自定义目录优先于内置目录（resolveSkillSlugs），
 *     同名的自定义技能会悄悄顶掉平台指南；agent 按地址安装第三方包时，用户确认的是地址不是 slug。
 */
export function validateSkillPlans(plans: SkillPlan[]): void {
  const problems: string[] = [];

  // 包内重名按大小写折叠比：macOS / Windows 默认文件系统大小写不敏感，a 与 A 会写进同一个目录
  const seen = new Set<string>();
  for (const plan of plans) {
    const key = plan.slug.toLowerCase();
    if (seen.has(key)) problems.push(`压缩包内有重名技能：${plan.slug}`);
    seen.add(key);
  }

  // 撞插件技能按原样比：插件技能与自定义技能在运行时各按 slug 登记，与既有导入拦截同口径
  const pluginSkills = listAllPluginSkills();
  for (const plan of plans) {
    const owner = pluginSkills.find((skill) => skill.slug === plan.slug);
    if (owner) problems.push(`插件 ${owner.pluginId} 已提供技能 ${plan.slug}，无需导入副本`);
  }

  // 撞系统预置同样按大小写折叠比：顶掉内置指南的成因是路径存在性判定，Create-Skill 一样顶掉 create-skill
  const builtin = new Set(listBuiltinSkillSlugs().map((slug) => slug.toLowerCase()));
  for (const plan of plans) {
    if (builtin.has(plan.slug.toLowerCase())) problems.push(`系统预置技能已使用该名字：${plan.slug}`);
  }

  if (problems.length > 0) throw new Error(problems.join('；'));
}

/**
 * 安装归档（异步）。校验阶段不过 → 直接抛，一个文件都不写、不记分类。
 * 写入阶段逐技能进行，单个技能的 I/O 失败只让它自己落 failures：临时目录删掉、它的旧版本
 * 原样保留，前面的保持已装，后面的照常。
 */
export async function installSkillArchive(
  buffer: Buffer,
  label: string,
  origin: ArchiveOrigin,
  opts: InstallOptions = {},
): Promise<InstallOutcome> {
  // ── 校验阶段：整包全有或全无，零写入 ──
  const normalizedCategory = normalizeOptionalSkillCategory(opts.category);
  const skills = scanArchive(buffer, label, origin);
  validateSkillPlans(skills);

  // ── 写入阶段：逐技能，单条失败不中断 ──
  const skillsDir = opts.skillsDir ?? resolveSkillsDir();
  // 放在校验之后：校验不过的包连残留都不碰
  sweepStaleResidue(skillsDir);
  const imported: InstalledSkill[] = [];
  const failures: InstallOutcome['failures'] = [];
  // 实际落盘的 slug（幂等跳过的不计）——零写盘时不发起重配置
  const writtenSlugs: string[] = [];

  for (const skill of skills) {
    try {
      const targetDir = path.join(skillsDir, skill.slug);
      const hashFile = path.join(targetDir, HASH_MARK);
      const hadPrevious = fs.existsSync(targetDir);
      let outcome: InstallOutcomeKind;
      if (fs.existsSync(hashFile) && fs.readFileSync(hashFile, 'utf-8').trim() === skill.hash) {
        // 幂等：已装且内容相同 → 跳过，不动盘
        outcome = 'skipped';
        logger.info('技能内容未变，跳过写入', { slug: skill.slug });
      } else {
        await writeSkillDir(skill, targetDir);
        writtenSlugs.push(skill.slug);
        outcome = hadPrevious ? 'overwritten' : 'installed';
        logger.info('技能安装成功', { slug: skill.slug, hash: skill.hash });
      }
      imported.push({
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        dir: targetDir,
        files: skill.fileCount,
        bytes: skill.bytes,
        topLevel: topLevelOf(skill.files),
        outcome,
      });
    } catch (err) {
      const reason = errMessage(err);
      failures.push({ slug: skill.slug, reason });
      logger.warn('技能安装失败（已装的旧版本如有则原样保留）', { slug: skill.slug, error: reason });
    }
  }

  // 分类记给 imported 里的技能（含幂等跳过的），failures 不记；记分类失败只告警——安装本身已成功
  if (normalizedCategory !== undefined) {
    for (const skill of imported) {
      try {
        upsertSkillCategory('custom', skill.slug, normalizedCategory);
      } catch (err) {
        logger.warn('技能安装后的分类写入失败（安装已成功）', { slug: skill.slug, error: errMessage(err) });
      }
    }
  }
  // 至少一个技能实际落盘 → 发起池内重配置（写入阶段部分失败时，已落盘的照常发起）
  if (writtenSlugs.length > 0) reconfigureAfterSkillWrite(writtenSlugs);

  return { imported, failures };
}

/** 把一个技能的文件集写进临时目录，再换入目标目录。任何一步失败都带着异常返回，临时目录已删。 */
async function writeSkillDir(skill: ScannedSkill, targetDir: string): Promise<void> {
  // 临时目录与目标目录同一父目录：换入时的 rename 不跨卷；点开头，listInstalled 不列
  const tmpDir = path.join(path.dirname(targetDir), `${TMP_DIR_PREFIX}${crypto.randomUUID()}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const resolvedTmp = path.resolve(tmpDir);
    let written = 0;
    for (const file of skill.files) {
      const dest = path.join(tmpDir, file.rel);
      // 路径防御 3：解析后必须落在技能根内（原始名含 `..`、相对路径为空或含 `..` 两道在识别阶段已过）
      if (!path.resolve(dest).startsWith(resolvedTmp + path.sep)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, file.data);
      written += 1;
      if (written % YIELD_EVERY_FILES === 0) {
        // 让出事件循环：解压与写盘仍在主进程、总耗时不变，但大包安装期间界面不冻结。
        // 顺手刷新临时目录自身的 mtime——往子目录里写文件不会动它，不刷的话长安装会被按龄清扫当成残留
        touchDir(tmpDir);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    // 全部写完才写安装标记，然后换入
    fs.writeFileSync(path.join(tmpDir, HASH_MARK), skill.hash);
    swapIntoPlace(tmpDir, targetDir);
  } catch (err) {
    // 临时目录还在（换入之前失败）就删掉；挪开的旧目录由 swapIntoPlace 自己恢复原名或说明去向
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 尽力 */
    }
    throw err;
  }
}

/**
 * 把写好的临时目录换入目标位置——挪开 → 换入 → 再删，任何一步失败旧版本都在：
 *   1. 目标存在就先改名挪到旁边（.<slug>.old-<uuid>）。这一步失败直接抛：旧版本原位没动。
 *   2. 临时目录改名成目标目录。失败就把挪开的旧版本改回原名再抛；恢复也失败时旧版本仍在
 *      挪开的目录里——错误信息里写明路径，另留一条 warn。
 *   3. 换入成功后删掉挪开的旧目录——尽力而为，失败只 warn（点开头，listInstalled 不列，
 *      按龄清扫会回收）。
 */
function swapIntoPlace(tmpDir: string, targetDir: string): void {
  const slug = path.basename(targetDir);
  let asideDir: string | null = null;
  if (fs.existsSync(targetDir)) {
    asideDir = path.join(path.dirname(targetDir), `.${slug}${ASIDE_DIR_INFIX}${crypto.randomUUID()}`);
    try {
      fs.renameSync(targetDir, asideDir);
    } catch (err) {
      throw new Error(`挪开旧版本失败，旧版本原样保留：${errMessage(err)}`);
    }
    // 不赌各平台改名会不会动目录自身的 mtime：刷成现在，免得并发的按龄清扫把刚挪开的旧版本当残留
    touchDir(asideDir);
  }
  try {
    fs.renameSync(tmpDir, targetDir);
  } catch (err) {
    if (asideDir !== null) {
      try {
        fs.renameSync(asideDir, targetDir);
      } catch (restoreErr) {
        logger.warn('技能换入失败，旧版本恢复原名也失败（旧版本仍在挪开的目录里）', {
          slug,
          asideDir,
          error: errMessage(restoreErr),
        });
        throw new Error(`换入新版本失败，旧版本未能恢复原名、留在 ${asideDir}：${errMessage(err)}`);
      }
    }
    throw new Error(`换入新版本失败${asideDir !== null ? '，旧版本已恢复原位' : ''}：${errMessage(err)}`);
  }
  if (asideDir !== null) {
    try {
      fs.rmSync(asideDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn('挪开的旧版本删除失败（不会被当成已装技能，按龄清扫会回收）', {
        asideDir,
        error: errMessage(err),
      });
    }
  }
}

/** 把目录自身的 mtime 刷成现在：残留清扫按它判龄。刷不动就算了——大不了按目录原本的 mtime 判。 */
function touchDir(dir: string): void {
  const now = new Date();
  try {
    fs.utimesSync(dir, now, now);
  } catch {
    /* 尽力而为 */
  }
}

/** 挪开的旧版本目录名：.<slug>.old-<uuid>（中缀同 ASIDE_DIR_INFIX） */
const ASIDE_DIR_RE = /^\..*\.old-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 落盘留下的残留目录名：写到一半的临时目录 .tmp-*，或挪开的旧版本 .<slug>.old-<uuid> */
function isResidueName(name: string): boolean {
  return name.startsWith(TMP_DIR_PREFIX) || ASIDE_DIR_RE.test(name);
}

/**
 * 残留清扫：上次崩溃 / 失败留下的落盘临时目录与挪开的旧版本，目录 mtime 距今满
 * RESIDUE_MIN_AGE_MS 才回收。异步删、不等它——清残留不该拖慢这次安装，也不该让它失败。
 */
function sweepStaleResidue(skillsDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch {
    return; // 技能目录还没有 / 读不了 = 没有可清的
  }
  const now = Date.now();
  for (const entry of entries) {
    // 只认目录（不跟随符号链接）、只认这两种名字
    if (!entry.isDirectory() || !isResidueName(entry.name)) continue;
    const residue = path.join(skillsDir, entry.name);
    try {
      if (now - fs.statSync(residue).mtimeMs < RESIDUE_MIN_AGE_MS) continue;
    } catch {
      continue; // stat 不了（刚被别的安装清掉）就不管
    }
    void fs.promises.rm(residue, { recursive: true, force: true }).catch((err) =>
      logger.warn('技能目录残留清理失败', { dir: residue, error: errMessage(err) }),
    );
  }
}

/** 技能根目录一层条目名（去重、升序） */
function topLevelOf(files: SkillFile[]): string[] {
  return [...new Set(files.map((file) => file.rel.split('/')[0] ?? ''))].sort();
}

/**
 * 写入阶段有技能失败时，给「返回形状装不下 failures 的入口」抛的错误（设计 §6.2：界面上传
 * 返回 UploadedSkill[]，改抛一条同时列出已装与失败的消息）。安装核自己只返回
 * `{ imported, failures }`，抛不抛由入口决定；两份清单原样带出，入口可以先用 `imported`
 * 广播资源变更再抛。
 *
 * message：「部分技能安装失败——已安装：a、b；失败：c（原因）、d（原因）」；
 * 一个都没装成时是「技能安装失败——失败：c（原因）」。
 */
export class SkillInstallPartialError extends Error {
  readonly imported: InstalledSkill[];
  readonly failures: InstallOutcome['failures'];

  /** 传安装核的返回值：`imported` / `failures` 原样保存，不拷贝、不改写 */
  constructor(outcome: Pick<InstallOutcome, 'imported' | 'failures'>) {
    super(partialFailureMessage(outcome));
    this.name = 'SkillInstallPartialError';
    this.imported = outcome.imported;
    this.failures = outcome.failures;
  }
}

function partialFailureMessage({ imported, failures }: Pick<InstallOutcome, 'imported' | 'failures'>): string {
  const failed = failures.map((failure) => `${failure.slug}（${failure.reason}）`).join('、');
  if (imported.length === 0) return `技能安装失败——失败：${failed}`;
  return `部分技能安装失败——已安装：${imported.map((skill) => skill.slug).join('、')}；失败：${failed}`;
}

/**
 * 技能落盘成功后的全局池内重配置（T6 触发源第二批）：技能内容经 spawn 注入 AGENT_CONFIG，
 * 在线成员经 reconfigureAllRunningMembers 池内换芯、下一轮生效——此前只靠冷启动。
 * 幂等跳过（零写盘）不触发：无效变更不抬代际、不杀在线成员的预热进程（D17 口径）。
 *
 * **必须调用期动态 import**：本模块在 spawn-helpers 的静态闭包上（spawn-helpers → zip-uploader →
 * 本模块），而 runtime-registry 的静态闭包经 resource-ops 等反向牵回 skill/ 与 agent/ 的模块——
 * 静态边即成环。
 * 失败不回滚、不上抛（写已成功返回）：逐作用域失败已在 runtime-registry 留痕，这里补一条汇总
 * warn；意外拒绝走 catch 兜底 warn。
 */
export function reconfigureAfterSkillWrite(slugs: string[]): void {
  void import('../agent/runtime-registry')
    .then(({ reconfigureAllRunningMembers }) => reconfigureAllRunningMembers())
    .then((failed) => {
      if (failed.length === 0) return;
      logger.warn('技能安装后的重配置部分失败（已写入，下一轮可能仍是旧配置）', {
        slugs,
        failedScopeCount: failed.length,
        failedScopes: failed.slice(0, 3),
      });
    })
    .catch((err) =>
      logger.warn('技能安装后的重配置失败（已写入）', {
        slugs,
        error: errMessage(err),
      }),
    );
}
