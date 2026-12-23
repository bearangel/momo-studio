// electron/src/main/skill/skill-archive-base.ts
//
// 技能归档的基础助手——零业务依赖的叶子模块（技能包安装通道设计 2026-12-22 §6.1）。
//
// 这里放五类东西：技能归档的大小上限与解析前的上界（条目数 / 缺失祖先目录数 / 每包技能数，后者只在此
// 定义）、只读中央目录的预检、解析 SKILL.md frontmatter 与 slug / 条目过滤的纯函数、内置技能目录的定位、
// UTF-8 截断的字符边界回退。zip-uploader、archive-install、git-import、plugin/installer、spawn-helpers
// 等都从这里取同一份实现（2026-12-22 之前前四个函数住在 zip-uploader，靠它再导出；utf8Boundary
// 原是 content.ts 的私有函数，readResource 截断大文本也要用，而 loader.ts 不能反向 import content.ts）。
//
// **硬约束：本模块是叶子**——不 import skill/ 下别的模块、不 import agent/、不顶层 import electron。
// 原因是引用图：spawn-helpers（agent 运行时的静态闭包）静态引用 resolveBuiltinSkillsDir，
// runtime-registry 的静态闭包又经 resource-ops 反向牵回 skill/ 模块——这里每多一条依赖，
// 就多一条把 agent 运行时与 skill/ 缠成环的边。tests/skill/archive-install.test.ts 的「叶子约束」
// 用源码读取锁住这条。
import fs from 'node:fs';
import path from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { isBundledRuntime } from '../util/bundled-runtime';

/** 技能归档文件本身的大小上限（压缩后，100MB）——下载与本地 zip 三个入口共用 */
export const MAX_SKILL_ARCHIVE_BYTES = 100 * 1024 * 1024;

/** 技能归档解压后的总量上限（1GB）——按条目头声明的大小累计，在读任何条目数据之前判 */
export const MAX_SKILL_UNPACKED_BYTES = 1024 * 1024 * 1024;

/**
 * 归档的条目数上限（文件 + 目录条目，中央目录里的行数）。adm-zip 0.6.0 解析时为每个条目建一个约 9KB
 * 的对象，成本只看条目数、与归档体积无关（整分支终审实测：10 万个 0 字节条目 → 9.4MB 的归档、
 * 934MB 存活堆；50 万个 → V8 堆 OOM）。30,000 是 ppt-master（中央目录 13,119 项）的两倍余量。
 */
export const MAX_SKILL_ARCHIVE_ENTRIES = 30_000;

/**
 * adm-zip 解析时要补建的「缺失祖先目录」个数上限。zipFile.js 的 makeTemporaryFolders 为每个不在
 * 条目名集合里的祖先目录名补建一个同样约 9KB 的对象——不带目录条目的归档里，它是条目数之外的第二个
 * 放大器（终审实测：2 万个条目 × 30 层路径、2.9MB 的归档 → 4GB 堆上限下仍 OOM）。带目录条目的
 * 合法包补建数为 0（官方 ppt-master 包实测为 0），碰不到这道闸。
 */
export const MAX_SKILL_ARCHIVE_MISSING_DIRS = 20_000;

/**
 * 每个归档能装的技能数上限：识别阶段「技能 × 文件」的配对循环、确认卡的行数都按它有界。
 * 常量住在这里（归档上限的单一出处）；可调的副本在 archive-install.ts。
 */
export const MAX_SKILLS_PER_ARCHIVE = 200;

/** frontmatter 最小结构（归档识别只关心 name / description / version） */
export interface SkillFrontmatter {
  name?: string;
  description?: string;
  version?: string;
}

/** 匹配 --- 包围的 YAML frontmatter（兼容 \n 与 \r\n 行尾） */
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/;

/** 轻量 YAML frontmatter 解析（比 loader.ts 的 parseSkillMd 更宽容：不抛错） */
export function parseFrontmatter(md: string): SkillFrontmatter {
  const m = md.match(FRONTMATTER_RE);
  if (!m) return {};
  const yamlText = m[1];
  if (yamlText === undefined) return {};
  try {
    return yamlLoad(yamlText) as SkillFrontmatter;
  } catch {
    return {};
  }
}

/**
 * 判断某 entry 是否为 OS 元数据（解压时跳过）。
 * macOS Finder 压缩会注入 __MACOSX/ + ._* AppleDouble；Windows 资源管理器注入 Thumbs.db。
 * 用户上传场景必须忽略这些，否则会把垃圾文件写进 skill 目录。
 */
export function isIgnoredEntry(entryName: string): boolean {
  const norm = entryName.replace(/\\/g, '/');
  if (norm.startsWith('__MACOSX/')) return true;
  // 逐段检查：.DS_Store / Thumbs.db / ._ 开头（AppleDouble 资源叉）/ .bak 后缀
  for (const seg of norm.split('/')) {
    if (seg === '.DS_Store' || seg === 'Thumbs.db') return true;
    if (seg.startsWith('._')) return true;
    if (seg.endsWith('.bak')) return true;
  }
  return false;
}

/**
 * frontmatter.name → slug（kebab-case）。扁平结构（SKILL.md 在根目录）时使用。
 * 例："My Cool Skill" → "my-cool-skill"。空串则由调用方 fallback 到 zip filename。
 * form-create.ts 表单创建路径（spec §5.1 唯一新 IPC）复用同一 slug 算法。
 */
export function nameToSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * 解析内置 skill 目录（dev / vitest: <repo>/electron/resources/skills/，packaged: resourcesPath/skills）。
 * 与 agent/builtin.ts 的 resolveBuiltinAgentsDir 同款模式。目录不存在时 listInstalled 返回空。
 * context-expander 复用同一 builtin 根解析（单一真相源，防两处路径漂移）。
 */
export function resolveBuiltinSkillsDir(): string {
  if (isBundledRuntime()) {
    return path.join(process.resourcesPath!, 'skills');
  }
  // 源码态：本文件在 src/main/skill/ 下，向上三层到 electron/
  return path.join(__dirname, '..', '..', '..', 'resources', 'skills');
}

/**
 * 系统预置技能的 slug：内置目录下直接含 SKILL.md 的一层子目录。
 * 归档安装核据此拦截「自定义技能顶掉系统预置」的同名安装（设计 §6.1 落盘第 2 步）。
 * 内置目录不存在时返回空；读不了就抛——这是一道安全闸，宁可让安装报错，不可漏判放行。
 */
export function listBuiltinSkillSlugs(): string[] {
  const builtinDir = resolveBuiltinSkillsDir();
  if (!fs.existsSync(builtinDir)) return [];
  return fs
    .readdirSync(builtinDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(builtinDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

// ──────────────────────────────────────────────────────────────────────────
// UTF-8 截断的字符边界
// ──────────────────────────────────────────────────────────────────────────
// 按字节上限截断文本时用（content.ts 读 SKILL.md、loader.ts 读资源文件）。函数体 2026-12-22
// 从 content.ts 原样搬来，行为逐字不变。

/** UTF-8 多字节序列里首字节之后的续字节都是 10xxxxxx */
function isContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** 首字节声明的序列长度；ASCII 与非法首字节按 1 算 */
function utf8SequenceLength(lead: number): number {
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 1;
}

/**
 * buf[0, end) 若切在多字节字符中间，退到该字符首字节之前；返回新的结束位置（只减不增）。
 * 末尾最多 3 个续字节可能属于被切开的序列：回看它们前面的首字节，它声明的长度比
 * 「首字节 + 已有续字节」还长，就是切在字符中间了。末字节本身是首字节（后面一个
 * 续字节都没跟上）同理。源文件自带的非法字节不在这里处理——那是文件自己的问题，
 * 不是截断造成的。
 */
export function utf8Boundary(buf: Buffer, end: number): number {
  let continuationBytes = 0;
  while (continuationBytes < 3 && isContinuationByte(buf[end - 1 - continuationBytes] ?? 0)) {
    continuationBytes += 1;
  }
  const leadIndex = end - 1 - continuationBytes;
  return utf8SequenceLength(buf[leadIndex] ?? 0) > continuationBytes + 1 ? leadIndex : end;
}

// ──────────────────────────────────────────────────────────────────────────
// 解析前的归档预检（终审修复波，2026-12-23——整分支终审 I1）
// ──────────────────────────────────────────────────────────────────────────
// 三道解压上限管的都是「归档字节」；adm-zip 解析的代价却在归档字节之外——每个条目、每个它补建的
// 缺失祖先目录各建一个约 9KB 的对象。这里只读 Buffer 里的中央目录，在建任何对象之前把这两个数封顶。
// **不 import adm-zip**（叶子约束）：下面的定位与数法是对 adm-zip 0.6.0 的逐字复刻，
// tests/skill/archive-install.test.ts 用「预检计数 = adm-zip 实际建的对象数」的对照锁钉住。

/** 中央目录里的条目数与 adm-zip 将补建的缺失祖先目录数（countArchiveEntries 的返回值） */
export interface ArchiveEntryCounts {
  /** 中央目录里的条目数（文件 + 目录条目）——adm-zip 读 zip64 记录或 EOCD 里的 diskEntries */
  entries: number;
  /** adm-zip 解析时会补建的缺失祖先目录数（去重后）；提前返回时是下界 */
  missingDirs: number;
}

// zip 的四个签名（小端 32 位）与三个固定长度
const SIG_EOCD = 0x06054b50; // "PK\005\006" 中央目录结束记录
const SIG_ZIP64_RECORD = 0x06064b50; // "PK\006\006" zip64 中央目录结束记录
const SIG_ZIP64_LOCATOR = 0x07064b50; // "PK\006\007" zip64 记录的定位符
const SIG_CEN = 0x02014b50; // "PK\001\002" 中央目录项
const EOCD_BYTES = 22;
const ZIP64_RECORD_MIN_BYTES = 56;
const CEN_BYTES = 46;
const SLASH = 0x2f;

/** 与 adm-zip 的 Utils.readBigUInt64LE 同式（高 32 位 × 2^32 + 低 32 位） */
function readUInt64LE(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset + 4) * 0x100000000 + buffer.readUInt32LE(offset);
}

/** 中央目录的位置：条目数（adm-zip 的 diskEntries）与第一项的偏移 */
interface CentralDirectoryLocation {
  entries: number;
  offset: number;
}

/**
 * 定位中央目录，与 adm-zip 0.6.0 的 readMainHeader 逐字同序：自 buffer.length - 22 向前找，至多回看
 * 0xffff 字节（注释长度上限）；碰到 EOCD 就记下、只再往前看 20 字节（zip64 定位符所在的位置）；
 * 这 20 字节里有定位符就一路找 zip64 记录，找到以记录为准、找不到回落 EOCD。adm-zip 看的是
 * 「定位符在不在」而不是 EOCD 里有没有 0xffff / 0xffffffff 哨兵——这里必须一样，否则一个 EOCD
 * 不写哨兵、记录里写大数的归档就能绕过这道闸。
 *
 * EOCD 找不到 → null（adm-zip 随后会自己报「不是有效的压缩包」）。
 * zip64 记录读不出 → 抛（adm-zip 取 slice(记录起点, 记录起点 + 声明长度 + 12)，不足 56 字节就报
 * 无效的 END 头——它对这种归档同样走不下去）。
 */
function locateCentralDirectory(buffer: Buffer): CentralDirectoryLocation | null {
  const len = buffer.length;
  let i = len - EOCD_BYTES;
  const max = Math.max(0, i - 0xffff);
  let floor = max;
  let eocdPos = -1;
  let zip64Pos = -1;
  for (; i >= floor; i--) {
    if (buffer[i] !== 0x50) continue; // 'P'——与 adm-zip 同款的快速跳过
    const sig = buffer.readUInt32LE(i);
    if (sig === SIG_EOCD) {
      eocdPos = i;
      floor = i - 20;
      continue;
    }
    if (sig === SIG_ZIP64_LOCATOR) {
      floor = max;
      continue;
    }
    if (sig === SIG_ZIP64_RECORD) {
      zip64Pos = i;
      break;
    }
  }
  if (zip64Pos >= 0) {
    const recordEnd = zip64Pos + readUInt64LE(buffer, zip64Pos + 4) + 12;
    if (recordEnd - zip64Pos < ZIP64_RECORD_MIN_BYTES || recordEnd > len) {
      throw new Error('不是有效的压缩包：zip64 目录无法读取');
    }
    return { entries: readUInt64LE(buffer, zip64Pos + 24), offset: readUInt64LE(buffer, zip64Pos + 48) };
  }
  if (eocdPos >= 0) {
    // adm-zip 建对象时循环用的是 diskEntries（+8），不是 totalEntries（+10）
    return { entries: buffer.readUInt16LE(eocdPos + 8), offset: buffer.readUInt32LE(eocdPos + 16) };
  }
  return null;
}

/**
 * 数 adm-zip 解析时会补建的缺失祖先目录数——判定逐字复刻 zipFile.js 的 makeTemporaryFolders：
 *   - 键是 UTF-8 解码后的条目名字符串（adm-zip 的 entryTable 键；解码器就是 toString('utf8')），重名合并；
 *   - 每个条目名按 `/` 切、去掉最后一段，剩下每一段前缀加尾斜杠进 foldersList；
 *   - foldersList 里不在条目名集合里的各补建一个。目录条目只认「名字以 / 结尾且在条目名集合里」，
 *     不看属性位；反斜杠不是分隔符（ZipEntry.isDirectory 认它，makeTemporaryFolders 不认）。
 * 等价说法：一个祖先目录 d 被补建 ⟺ 有条目名以 d 开头（d 止于某个 `/`，目录条目自己也算），且
 * 没有任何条目名恰为 d。
 *
 * 实现换成等价的数法：条目名排序后用一条祖先栈走一遍，每个祖先目录只入栈一次（同目录的条目排序后
 * 相邻，被弹出的祖先不会再是后面条目的前缀）。朴素复刻对每个前缀 slice().join()，深路径下是平方级
 * ——实测单条目两万层深：排序栈 104ms、朴素 1543ms。
 *
 * stopAfterMissingDirs：缺失目录数一超过它就停、返回它 + 1（下界）——预检只需要知道超没超。
 * 中央目录损坏（签名不对 / 声明的条目数放不下 / 长度或偏移越界）→ 抛；adm-zip 对这种归档要么
 * 同样报错、要么读出垃圾，不放行。
 */
function countMissingDirs(buffer: Buffer, location: CentralDirectoryLocation, stopAfter: number): number {
  const len = buffer.length;
  if (location.offset > len || location.entries > (len - location.offset) / CEN_BYTES) {
    throw new Error('不是有效的压缩包：中央目录损坏');
  }
  // ── 走一遍中央目录：每项只读三个长度字段与名字字节，不读数据、不建对象 ──
  const names: string[] = [];
  const dirNames = new Set<string>();
  let pos = location.offset;
  for (let k = 0; k < location.entries; k++) {
    if (pos + CEN_BYTES > len || buffer.readUInt32LE(pos) !== SIG_CEN) {
      throw new Error('不是有效的压缩包：中央目录损坏');
    }
    const nameLen = buffer.readUInt16LE(pos + 28);
    const nameEnd = pos + CEN_BYTES + nameLen;
    const recordEnd = nameEnd + buffer.readUInt16LE(pos + 30) + buffer.readUInt16LE(pos + 32);
    if (recordEnd > len) {
      throw new Error('不是有效的压缩包：中央目录损坏');
    }
    const name = buffer.toString('utf8', pos + CEN_BYTES, nameEnd);
    names.push(name);
    if (name.endsWith('/')) dirNames.add(name);
    pos = recordEnd;
  }
  // ── 数祖先目录 ──
  names.sort();
  const ancestors: string[] = []; // 栈：上一个条目名的全部祖先目录（各以 / 结尾、自浅到深）
  let missingDirs = 0;
  let over = false;
  for (const name of names) {
    // 弹掉不是这个条目名前缀的祖先
    let keep = ancestors.length - 1;
    while (keep >= 0 && !name.startsWith(ancestors[keep]!)) keep -= 1;
    ancestors.length = keep + 1;
    // 这个条目名里、栈顶之下的每个 / 都是一个祖先目录（目录条目自己也在内）
    const from = keep >= 0 ? ancestors[keep]!.length : 0;
    for (let k = from; k < name.length; k++) {
      if (name.charCodeAt(k) !== SLASH) continue;
      const dir = name.substring(0, k + 1);
      ancestors.push(dir);
      if (!dirNames.has(dir)) {
        missingDirs += 1;
        if (missingDirs > stopAfter) {
          over = true;
          break;
        }
      }
    }
    if (over) break;
  }
  return missingDirs;
}

/**
 * 只读中央目录，数条目数与 adm-zip 将补建的缺失祖先目录数。给对照锁与实测用（预检本身走
 * assertArchiveEntryBudget）；stopAfterMissingDirs 不传就数到头。
 */
export function countArchiveEntries(
  buffer: Buffer,
  stopAfterMissingDirs = Number.POSITIVE_INFINITY,
): ArchiveEntryCounts | null {
  const location = locateCentralDirectory(buffer);
  if (location === null) return null;
  return { entries: location.entries, missingDirs: countMissingDirs(buffer, location, stopAfterMissingDirs) };
}

/**
 * 解析之前的上界——安装核在归档体积检查之后、解析之前调，一处盖住三个入口与两次扫描：
 *   - 条目数 > limits.maxEntries → 抛，连中央目录都不走；
 *   - adm-zip 将补建的缺失祖先目录数 > limits.maxMissingDirs → 抛（数到超就停）。
 * EOCD 找不到时什么都不做——adm-zip 随后会自己报「不是有效的压缩包」。
 */
export function assertArchiveEntryBudget(
  buffer: Buffer,
  limits: { maxEntries: number; maxMissingDirs: number },
): void {
  const location = locateCentralDirectory(buffer);
  if (location === null) return;
  if (location.entries > limits.maxEntries) {
    throw new Error(
      `压缩包内条目过多（共 ${location.entries} 项，上限 ${limits.maxEntries}）——技能包用不了这么多文件，请检查是否把 node_modules 之类的目录打了进去`,
    );
  }
  if (countMissingDirs(buffer, location, limits.maxMissingDirs) > limits.maxMissingDirs) {
    throw new Error(
      `压缩包内目录过多（超过 ${limits.maxMissingDirs} 个，上限 ${limits.maxMissingDirs}）——压缩包没有为这些目录写目录条目，解析时要逐个补建；请用带目录条目的方式重新打包（例如 zip -r、macOS 访达的「压缩」、git archive），或减少包内的目录数`,
    );
  }
}
