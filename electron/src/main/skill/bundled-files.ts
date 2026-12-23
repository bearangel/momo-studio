// electron/src/main/skill/bundled-files.ts
//
// loadSkill 头部（设计 2026-12-22 §6.5）：agent 调 loadSkill('<slug>') 时，返回内容开头
// 给出技能目录的绝对路径、两行用法指引和一份附带文件清单——SKILL.md 里的相对路径
// （scripts/…、references/…、templates/…）都相对技能目录，此前模型不知道这个目录在哪。
//
// 叶子模块：只依赖 node:fs / node:path（SkillRegistry 在运行时子进程里用，不引重依赖）。
//
// 清单规则：
//   - 根目录的 SKILL.md 是正文本身，不列；点开头的条目（.sha256 / .installed / .DS_Store /
//     .git）与符号链接不列、不计入递归文件数
//   - 最多两层：一层条目全列，目录在前，各组内按名字升序（UTF-16 码元序，BMP 内与码点序相同）；文件写
//     `名字（字节数）`，目录写 `名字/（递归文件数）`；直接子项不超过 SKILL_DIR_EXPAND_CHILDREN 个的
//     一层目录，子项缩进两格列出
//   - 整段（标题行 + 条目行 + 缩进行 + 省略说明）不超过 SKILL_FILE_LIST_MAX_LINES 行：
//     放不下时按一层条目整项截断——放得下（含展开的子项）才列，第一个放不下的起都不列，
//     末行写「另有 N 项未列出」，N 是没有列出的一层条目数加根目录里因预算没处理的条目数（恒 ≥ 1）
//   - 访问条目预算：递归文件数要把整棵树走一遍才有，所以给遍历一个上界——一次扫描最多访问
//     SKILL_FILE_SCAN_MAX_ENTRIES 个条目。预算逐个条目地用（轮到处理的每个条目各计一次）：
//     用完之后不再读下一个子目录；直接子项超过展开阈值的目录里，余下的条目也不再处理
//     （一个目录里平铺几十万个文件时，逐个 lstat 才是成本大头）；不超过的目录照常处理完。
//     被截断的目录计数只是下界，写成 `名字/（N+）` 并向祖先传播；根目录里没处理的条目计入
//     末行「另有 N 项未列出」的 N。降序与目录内的处理都按名字升序，排在截断点之前的计数仍精确
//   - 目录不存在 / 读不了：没有清单，不抛（清单是附带信息，不能让 loadSkill 失败）
//
// readResource 列目录（设计 §6.6）复用同一套扫描：listDirLines(dir, maxEntries) 返回被列目录的
// 一层条目（不展开子项），条目写法、跳过规则、访问条目预算与（N+）的写法都与清单相同；
// 至多 maxEntries 项，超出停在那里并加一行「（另有 N 项）」。

import fs from 'node:fs';
import path from 'node:path';

/** 清单段（标题行 + 条目行 + 缩进行 + 省略说明）的行数上限 */
export const SKILL_FILE_LIST_MAX_LINES = 80;
/** 一层目录的直接子项不超过这个数时，把子项也列出（缩进两格） */
export const SKILL_DIR_EXPAND_CHILDREN = 12;
/**
 * 一次清单扫描最多「访问」多少个条目（R28）。
 *
 * 递归文件数要把整棵树走一遍才有，成本随文件数线性涨、同步阻塞运行时子进程的事件循环
 * （并发回合共用常驻进程）；点规则挡得住 .venv / .git，挡不住 node_modules / venv。
 * ppt-master 量级约 1.3 万个条目，在预算内、计数精确；最坏情况（两万个条目）几十毫秒——这只就
 * 「逐个处理的条目数」而言：预算管不到 readdirSync 单次调用的成本（一个目录里平铺几十万个名字时，
 * 那一次调用就要几百毫秒）。
 * 预算逐个条目地用、超出至多一个 ≤ 12 个条目的小目录（那种目录照常处理完）。
 */
export const SKILL_FILE_SCAN_MAX_ENTRIES = 20_000;

/**
 * 访问条目预算的测试注入口：真要两万个条目才触发的路径在单测里得真建两万个文件，
 * 所以照 archive-install 的 __setUnpackedLimitForTest 留一个只给测试用的注入口，把预算换成小值。
 */
let scanMaxEntriesOverride: number | undefined;

/** 这次扫描生效的访问条目预算（缺省 SKILL_FILE_SCAN_MAX_ENTRIES） */
function scanMaxEntries(): number {
  return scanMaxEntriesOverride ?? SKILL_FILE_SCAN_MAX_ENTRIES;
}

/** 【仅测试】注入访问条目预算；传 undefined 恢复缺省。用完必须恢复，否则会影响同一进程里的后续用例。 */
export function __setSkillFileScanBudgetForTest(maxEntries: number | undefined): void {
  scanMaxEntriesOverride = maxEntries;
}

/** 清单段的标题行（设计稿 §6.5 的固定文案；行数取自常量，改常量时文案跟着变） */
const FILE_LIST_TITLE = `- 附带文件（最多两层；目录后的括号是递归文件数；至多 ${SKILL_FILE_LIST_MAX_LINES} 行，未列出的用 readResource 列目录）：`;

/** 清单里的一个条目：文件看 size，目录看 fileCount；children 只有一层条目保留（清单最多两层） */
interface Entry {
  name: string;
  isDir: boolean;
  /** 文件的字节数 */
  size: number;
  /** 目录的递归文件数（符号链接与被跳过的条目不计）；truncated 时只是下界 */
  fileCount: number;
  /** 目录的计数只是下界——它或它的后代因访问条目预算用完而没读（或没读完） */
  truncated: boolean;
  children: Entry[];
}

/** 一次扫描共用的账：已经访问（轮到处理）了多少个条目 */
interface ScanBudget {
  visited: number;
}

/** 目录在前，各组内按名字升序（UTF-16 码元序——compareEntries 用 `<` / `>`；BMP 内与码点序相同；不看系统给的目录顺序） */
function compareEntries(a: Entry, b: Entry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** scanDir 的结果：这一层的条目，以及这一层因预算用完而缺了什么 */
interface ScanResult {
  entries: Entry[];
  /** 这一层自己的条目没处理完（预算在处理中途用完）——子项清单不完整，不展开 */
  incomplete: boolean;
  /** 这一层有没处理的条目、或有没读成的子目录——这个目录的计数只是下界 */
  lowerBound: boolean;
  /** 这一层没处理的条目里，本会进清单的有多少个（按名字过滤后的数——没 stat，符号链接等再剔不掉） */
  unprocessed: number;
}

/** 预算用完、没读的子目录：计数从 0 起，是下界 */
const NOT_READ: ScanResult = { entries: [], incomplete: true, lowerBound: true, unprocessed: 0 };

/**
 * 读出 dir 这一层的条目并按清单规则整理：跳过点开头 / 符号链接 / 非普通文件，
 * 目录在前、各组内名字升序。depth 是这一层相对技能根目录的深度（0 = 根）。
 * 目录读不了（不存在、无权限、竞争下消失）按空目录处理；条目读不了跳过。
 *
 * 访问条目预算（budget.visited）：轮到处理的每个条目各计一次——包括随后按名字跳过的
 * 点开头条目、符号链接与根目录的 SKILL.md。预算用完之后：
 *   - 不再读下一个子目录（没读的计数从 0 起、是下界）；
 *   - 直接子项超过 SKILL_DIR_EXPAND_CHILDREN 的目录不会被展开、只需要计数，余下的条目不再
 *     处理（计数停在当前值、是下界）；不超过的目录会被展开，这十来个条目照常处理完。
 */
function scanDir(dir: string, depth: number, budget: ScanBudget): ScanResult {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { entries: [], incomplete: false, lowerBound: false, unprocessed: 0 };
  }
  const capped = names.length > SKILL_DIR_EXPAND_CHILDREN;
  // 预算可能在这个目录里用完时才排序：留下的是名字靠前的条目，哪个被截掉是可预期的
  if (capped && names.length > scanMaxEntries() - budget.visited) names.sort();
  const out: Entry[] = [];
  let processed = 0;
  for (const name of names) {
    if (capped && budget.visited >= scanMaxEntries()) break;
    processed += 1;
    budget.visited += 1;
    // 根目录的 SKILL.md 是 loadSkill 返回的正文本身，不算附带文件
    if (name.startsWith('.') || (depth === 0 && name === 'SKILL.md')) continue;
    let stat: fs.Stats;
    try {
      // lstat 不跟随：符号链接（文件、目录、悬空）一律跳过，也不会顺着链接走出技能目录
      stat = fs.lstatSync(path.join(dir, name));
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      out.push({ name, isDir: true, size: 0, fileCount: 0, truncated: false, children: [] });
    } else if (stat.isFile()) {
      out.push({ name, isDir: false, size: stat.size, fileCount: 0, truncated: false, children: [] });
    }
  }
  // 没处理到的条目：这个目录的计数只是下界
  const rest = names.slice(processed);
  let lowerBound = rest.length > 0;
  out.sort(compareEntries);
  // 排好序再按清单顺序（目录在前、名字升序）逐个往下降：预算在哪个目录上用完是可预期的——
  // 排在前面的目录计数精确，排在后面的才是下界。照 readdirSync 的返回顺序降序的话，
  // 被截断的可能是排在前面的目录（那个顺序不是与清单同序的保证）
  for (const entry of out) {
    if (!entry.isDir) continue;
    const skipped = budget.visited >= scanMaxEntries();
    const result = skipped ? NOT_READ : scanDir(path.join(dir, entry.name), depth + 1, budget);
    entry.fileCount = result.entries.reduce((sum, child) => sum + (child.isDir ? child.fileCount : 1), 0);
    // 没读、自己的条目没处理完、或有后代没读全：这个目录的计数只是下界
    entry.truncated = result.lowerBound || result.entries.some((child) => child.truncated);
    lowerBound = lowerBound || skipped;
    // 只有一层条目的子项会进清单；更深的层只留计数。自己的条目没处理完的目录不展开——子项清单不完整
    entry.children = depth === 0 && !result.incomplete ? result.entries : [];
  }
  return {
    entries: out,
    incomplete: rest.length > 0,
    lowerBound,
    unprocessed: rest.filter((name) => !name.startsWith('.') && !(depth === 0 && name === 'SKILL.md'))
      .length,
  };
}

/** 条目自己那一行：文件 `名字（字节数）`，目录 `名字/（递归文件数）`——计数只是下界时带 `+` */
function formatEntry(entry: Entry): string {
  if (!entry.isDir) return `${entry.name}（${entry.size}）`;
  return `${entry.name}/（${entry.fileCount}${entry.truncated ? '+' : ''}）`;
}

/** 一个一层条目在清单里占的行：自己的那一行 + 展开的子项行（缩进两格） */
function entryLines(entry: Entry): string[] {
  const lines = [formatEntry(entry)];
  if (entry.isDir && entry.children.length <= SKILL_DIR_EXPAND_CHILDREN) {
    for (const child of entry.children) lines.push(`  ${formatEntry(child)}`);
  }
  return lines;
}

/** 清单段的各行（标题在最前）。没有附带文件、目录不存在或读不了 → 空数组 */
function fileListLines(dir: string): string[] {
  const budget: ScanBudget = { visited: 0 };
  const root = scanDir(dir, 0, budget);
  const top = root.entries;
  // 没有可列的条目、也没有因预算用完而没处理的 → 没有清单
  if (top.length === 0 && root.unprocessed === 0) return [];
  const blocks = top.map(entryLines);
  const total = 1 + blocks.reduce((sum, block) => sum + block.length, 0);
  // 放得下、且根目录的条目都处理过了 → 原样列出
  if (total <= SKILL_FILE_LIST_MAX_LINES && root.unprocessed === 0) {
    return [FILE_LIST_TITLE, ...blocks.flat()];
  }
  // 放不下（或根目录的条目没处理完）：标题与末行的省略说明各占一行，条目按顺序整项放
  const lines = [FILE_LIST_TITLE];
  let listed = 0;
  for (const block of blocks) {
    if (lines.length + block.length > SKILL_FILE_LIST_MAX_LINES - 1) break;
    lines.push(...block);
    listed += 1;
  }
  // N = 没列出的 + 根目录里没处理的
  lines.push(`（另有 ${top.length - listed + root.unprocessed} 项未列出，用 readResource 列目录）`);
  return lines;
}

/** 附带文件清单（标题行 + 条目行，多行）。没有附带文件、目录不存在或读不了 → ''，不抛。
 *  目录计数带 `+` 的是下界——那次扫描超出了访问条目预算（SKILL_FILE_SCAN_MAX_ENTRIES）。 */
export function listBundledFiles(dir: string): string {
  const lines = fileListLines(dir);
  return lines.length === 0 ? '' : lines.join('\n');
}

/**
 * 一层目录清单（readResource 列目录用，设计 §6.6）：返回清单的各行；没有可列的条目 → 空数组。
 *
 * 条目写法与附带文件清单相同（formatEntry）——目录在前、各组内名字升序，目录带递归文件数、
 * 文件带字节数——但只列 dir 这一层，不展开子项。跳过规则、访问条目预算与（N+）的写法照旧；
 * 每次调用各有一份预算，所以一次列目录至多花 SKILL_FILE_SCAN_MAX_ENTRIES 个条目的成本。
 *
 * 至多列 maxEntries 项，按清单顺序截断，其后加一行「（另有 N 项）」——N 是没列出的条目数，
 * 加上这一层因预算用完而没处理的条目数（被列的目录自己就有上万个条目时才会出现后者）。
 *
 * 被列的目录按「非技能根」扫描（scanDir 的 depth 传 1）：SKILL.md 在这里只是目录里真实存在的
 * 一个文件，照列；子项也不必留给清单展开。目录不存在 / 读不了：空数组，不抛（目录在不在由
 * 调用方先判——readResource 对不存在的目录要报「目录不存在」）。
 */
export function listDirLines(dir: string, maxEntries: number): string[] {
  const result = scanDir(dir, 1, { visited: 0 });
  const entries = result.entries;
  if (entries.length <= maxEntries && result.unprocessed === 0) return entries.map(formatEntry);
  const listed = Math.min(entries.length, maxEntries);
  // N = 没列出的 + 这一层没处理的
  const rest = entries.length - listed + result.unprocessed;
  return [...entries.slice(0, listed).map(formatEntry), `（另有 ${rest} 项）`];
}

/**
 * loadSkill 返回内容的头部：技能目录 + 两行指引（+ 附带文件清单），以空行结尾——
 * 调用方在其后拼 SKILL.md 正文。
 *
 * dir 须是绝对路径（SkillDefinition.cachePath 本就是），原样输出、不解析符号链接。
 * withFileList 为 false 时只有前四行、不带清单。
 */
export function buildSkillHeader(
  dir: string,
  slug: string,
  opts?: { withFileList?: boolean },
): string {
  const lines = [
    `[技能目录] ${dir}`,
    '技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。',
    `- 读文本文件：readResource(skill="${slug}", path="references/xxx.md")；path 是目录时返回该目录的清单。`,
    `- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "${dir}/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。`,
  ];
  if (opts?.withFileList !== false) lines.push(...fileListLines(dir));
  return `${lines.join('\n')}\n\n`;
}
