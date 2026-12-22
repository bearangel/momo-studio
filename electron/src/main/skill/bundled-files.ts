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
//   - 最多两层：一层条目全列，目录在前，各组内按名字升序（码点序）；文件写 `名字（字节数）`，
//     目录写 `名字/（递归文件数）`；直接子项不超过 SKILL_DIR_EXPAND_CHILDREN 个的一层目录，
//     子项缩进两格列出
//   - 整段（标题行 + 条目行 + 缩进行 + 省略说明）不超过 SKILL_FILE_LIST_MAX_LINES 行：
//     放不下时按一层条目整项截断——放得下（含展开的子项）才列，第一个放不下的起都不列，
//     末行写「另有 N 项未列出」，N 是没有列出的一层条目数（恒 ≥ 1）
//   - 目录不存在 / 读不了：没有清单，不抛（清单是附带信息，不能让 loadSkill 失败）

import fs from 'node:fs';
import path from 'node:path';

/** 清单段（标题行 + 条目行 + 缩进行 + 省略说明）的行数上限 */
export const SKILL_FILE_LIST_MAX_LINES = 80;
/** 一层目录的直接子项不超过这个数时，把子项也列出（缩进两格） */
export const SKILL_DIR_EXPAND_CHILDREN = 12;

/** 清单段的标题行（设计稿 §6.5 的固定文案；行数取自常量，改常量时文案跟着变） */
const FILE_LIST_TITLE = `- 附带文件（最多两层；目录后的括号是递归文件数；至多 ${SKILL_FILE_LIST_MAX_LINES} 行，未列出的用 readResource 列目录）：`;

/** 清单里的一个条目：文件看 size，目录看 fileCount；children 只有一层条目保留（清单最多两层） */
interface Entry {
  name: string;
  isDir: boolean;
  /** 文件的字节数 */
  size: number;
  /** 目录的递归文件数（符号链接与被跳过的条目不计） */
  fileCount: number;
  children: Entry[];
}

/** 目录在前，各组内按名字升序（码点序，不看系统给的目录顺序） */
function compareEntries(a: Entry, b: Entry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * 读出 dir 这一层的条目并按清单规则整理：跳过点开头 / 符号链接 / 非普通文件，
 * 目录在前、各组内名字升序。depth 是这一层相对技能根目录的深度（0 = 根）。
 * 目录读不了（不存在、无权限、竞争下消失）按空目录处理；条目读不了跳过。
 */
function scanDir(dir: string, depth: number): Entry[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: Entry[] = [];
  for (const name of names) {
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
      const children = scanDir(path.join(dir, name), depth + 1);
      out.push({
        name,
        isDir: true,
        size: 0,
        fileCount: children.reduce((sum, child) => sum + (child.isDir ? child.fileCount : 1), 0),
        // 只有一层条目的子项会进清单；更深的层只留计数
        children: depth === 0 ? children : [],
      });
    } else if (stat.isFile()) {
      out.push({ name, isDir: false, size: stat.size, fileCount: 0, children: [] });
    }
  }
  return out.sort(compareEntries);
}

/** 条目自己那一行：文件 `名字（字节数）`，目录 `名字/（递归文件数）` */
function formatEntry(entry: Entry): string {
  return entry.isDir ? `${entry.name}/（${entry.fileCount}）` : `${entry.name}（${entry.size}）`;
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
  const top = scanDir(dir, 0);
  if (top.length === 0) return [];
  const blocks = top.map(entryLines);
  const total = 1 + blocks.reduce((sum, block) => sum + block.length, 0);
  if (total <= SKILL_FILE_LIST_MAX_LINES) return [FILE_LIST_TITLE, ...blocks.flat()];
  // 放不下：标题与末行的省略说明各占一行，条目按顺序整项放，放不下的起都不列
  const lines = [FILE_LIST_TITLE];
  let listed = 0;
  for (const block of blocks) {
    if (lines.length + block.length > SKILL_FILE_LIST_MAX_LINES - 1) break;
    lines.push(...block);
    listed += 1;
  }
  lines.push(`（另有 ${top.length - listed} 项未列出，用 readResource 列目录）`);
  return lines;
}

/** 附带文件清单（标题行 + 条目行，多行）。没有附带文件、目录不存在或读不了 → ''，不抛。 */
export function listBundledFiles(dir: string): string {
  const lines = fileListLines(dir);
  return lines.length === 0 ? '' : lines.join('\n');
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
