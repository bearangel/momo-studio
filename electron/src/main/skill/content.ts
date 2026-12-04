// electron/src/main/skill/content.ts
//
// 技能内容读取（技能库界面优化设计 2026-12-04 §6.7）：读技能目录里的 SKILL.md、
// 列出附属文件，给详情面板当数据源。
//
// **只读、不依赖 electron 的纯模块**（node:fs / node:path / js-yaml，外加复用 loader.ts 的
// 分离正则与行尾归一）——「在文件夹中显示」归 IPC handler。**不抛错**：目录不在、
// SKILL.md 读不了、frontmatter 解析不出，都退化成空值（frontmatter 为 null 时
// body = 全文），不让详情面板整段报错。
//
// 读出的文本（skillMd / body）行尾归一为 \n，与 loader.ts 的 parseSkillMd 同一份
// 归一、同一个分离正则——所以 body 恒为 skillMd 的后缀。
import fs from 'node:fs';
import path from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { FRONTMATTER_RE, normalizeLineEndings } from './loader';
import type { SkillFrontmatter } from './types';

/** SKILL.md 的读取上限（字节）：文件超过它即截断并标 truncated */
export const SKILL_MD_MAX_BYTES = 256 * 1024;
/** 附属文件清单的条数上限：超过即停在这里并标 filesTruncated */
export const SKILL_FILES_MAX = 300;

export interface SkillContent {
  /** 传入的技能目录（原样回带，供面板显示与「在文件夹中显示」） */
  dir: string;
  /** 目录是否仍在（路径不存在、或不是目录 → false；此时以下字段全为空值） */
  dirExists: boolean;
  /** SKILL.md 全文（含 frontmatter），行尾归一为 \n */
  skillMd: string;
  /** 正文（不含 frontmatter）；frontmatter 为 null 时等于 skillMd */
  body: string;
  /** 解析出的 frontmatter：YAML 是对象且 name / description 都是非空白字符串才有，否则 null */
  frontmatter: SkillFrontmatter | null;
  /** 附属文件清单：相对 dir 的 POSIX 路径 + 字节数，按路径升序；不含根目录的 SKILL.md */
  files: Array<{ path: string; size: number }>;
  /** SKILL.md 超过 SKILL_MD_MAX_BYTES 被截断 */
  truncated: boolean;
  /** 附属文件超过 SKILL_FILES_MAX 条，清单被截断 */
  filesTruncated: boolean;
}

/**
 * 读取一个技能目录的 SKILL.md 与附属文件清单。不抛错。
 * 目录不存在：dirExists=false，字符串字段为空串、files 为空、两个 truncated 为 false。
 */
export function readSkillContent(dir: string): SkillContent {
  if (!isDirectory(dir)) {
    return {
      dir,
      dirExists: false,
      skillMd: '',
      body: '',
      frontmatter: null,
      files: [],
      truncated: false,
      filesTruncated: false,
    };
  }
  const { files, filesTruncated } = listAuxiliaryFiles(dir);
  const skillMd = readSkillMd(path.join(dir, 'SKILL.md'));
  if (skillMd === null) {
    // 目录在但 SKILL.md 读不了（被手动删掉、是个目录、无权限）：内容为空，附属文件照常列
    return {
      dir,
      dirExists: true,
      skillMd: '',
      body: '',
      frontmatter: null,
      files,
      truncated: false,
      filesTruncated,
    };
  }
  const { body, frontmatter } = splitFrontmatter(skillMd.text);
  return {
    dir,
    dirExists: true,
    skillMd: skillMd.text,
    body,
    frontmatter,
    files,
    truncated: skillMd.truncated,
    filesTruncated,
  };
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// SKILL.md 读取与截断
// ──────────────────────────────────────────────────────────────────────────

interface SkillMdText {
  /** 行尾归一后的全文 */
  text: string;
  truncated: boolean;
}

/**
 * 读 SKILL.md 的开头，最多 SKILL_MD_MAX_BYTES 字节。文件读不了返回 null。
 * 多读 1 个字节用来判断「后面还有」，不把整个大文件读进内存。
 */
function readSkillMd(filePath: string): SkillMdText | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(SKILL_MD_MAX_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const bytesRead = fs.readSync(fd, buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const truncated = total > SKILL_MD_MAX_BYTES;
    const end = truncated ? utf8Boundary(buf, SKILL_MD_MAX_BYTES) : total;
    return { text: normalizeLineEndings(buf.subarray(0, end).toString('utf8')), truncated };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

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
function utf8Boundary(buf: Buffer, end: number): number {
  let continuationBytes = 0;
  while (continuationBytes < 3 && isContinuationByte(buf[end - 1 - continuationBytes] ?? 0)) {
    continuationBytes += 1;
  }
  const leadIndex = end - 1 - continuationBytes;
  return utf8SequenceLength(buf[leadIndex] ?? 0) > continuationBytes + 1 ? leadIndex : end;
}

// ──────────────────────────────────────────────────────────────────────────
// frontmatter 分离（loader 同款正则，但不抛错）
// ──────────────────────────────────────────────────────────────────────────

/**
 * 分离 frontmatter 与正文。frontmatter 解析不出（没有、YAML 语法错误、不是对象、
 * name / description 缺失或不是非空白字符串）时为 null，此时 body = 全文——
 * 缺字段的技能也照样能看。
 */
function splitFrontmatter(skillMd: string): { body: string; frontmatter: SkillFrontmatter | null } {
  const match = skillMd.match(FRONTMATTER_RE);
  const yamlText = match?.[1];
  const rawBody = match?.[2];
  if (yamlText === undefined || rawBody === undefined) return { body: skillMd, frontmatter: null };
  const frontmatter = parseFrontmatter(yamlText);
  return { body: frontmatter === null ? skillMd : rawBody, frontmatter };
}

/** 解析 frontmatter 的 YAML 文本；解析不出返回 null，不抛 */
function parseFrontmatter(yamlText: string): SkillFrontmatter | null {
  let parsed: unknown;
  try {
    parsed = yamlLoad(yamlText);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;

  const name = nonBlankString(raw.name);
  const description = nonBlankString(raw.description);
  if (name === undefined || description === undefined) return null;
  return {
    name,
    description,
    version: nonBlankString(raw.version) ?? '1.0.0',
    allowedTools: stringArray(raw.allowedTools),
    tags: stringArray(raw.tags),
  };
}

/** 非空白字符串原样返回，其余（缺失、其他类型、全是空白）算没有 */
function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 字符串数组：不是数组 → []；数组里只留非空白字符串项 */
function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const text = nonBlankString(item);
    if (text !== undefined) out.push(text);
  }
  return out;
}

// ──────────────────────────────────────────────────────────────────────────
// 附属文件清单
// ──────────────────────────────────────────────────────────────────────────

/**
 * 递归列出 dir 下的附属文件（不含根目录的 SKILL.md），按相对路径升序。
 * 条数超过 SKILL_FILES_MAX 时停在 SKILL_FILES_MAX 条并标 filesTruncated。
 */
function listAuxiliaryFiles(dir: string): Pick<SkillContent, 'files' | 'filesTruncated'> {
  const files: SkillContent['files'] = [];
  walk(dir, '', files);
  // 多收的第 SKILL_FILES_MAX + 1 条只是「后面还有」的证据
  const filesTruncated = files.length > SKILL_FILES_MAX;
  if (filesTruncated) files.length = SKILL_FILES_MAX;
  return { files, filesTruncated };
}

/** 文件清单遍历时同级的一个条目：名字 + lstat 结果（符号链接已被排除） */
interface Child {
  name: string;
  stat: fs.Stats;
}

/**
 * 深度优先递归。out 超过上限即逐层返回，不再往下走。
 * 目录读不了（权限、竞争下消失）按空目录处理；条目的 lstat 失败同样跳过。
 */
function walk(dir: string, rel: string, out: SkillContent['files']): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const children: Child[] = [];
  for (const name of entries) {
    // 安装标记（.sha256 / .installed）与一切点开头的条目（.DS_Store、.git 等）不进清单
    if (name.startsWith('.') || (rel === '' && name === 'SKILL.md')) continue;
    try {
      // lstat 不跟随：符号链接（文件、目录、悬空）一律跳过
      const stat = fs.lstatSync(path.join(dir, name));
      if (!stat.isSymbolicLink()) children.push({ name, stat });
    } catch {
      // 条目在读的过程中消失 / 读不了——跳过
    }
  }
  children.sort(compareChildren);
  for (const child of children) {
    if (child.stat.isDirectory()) {
      walk(path.join(dir, child.name), `${rel}${child.name}/`, out);
    } else if (child.stat.isFile()) {
      out.push({ path: `${rel}${child.name}`, size: child.stat.size });
    }
    if (out.length > SKILL_FILES_MAX) return;
  }
}

/**
 * 同级条目的先后：目录名补一个 `/` 再比。这样深度优先的产出顺序就是相对路径的
 * 字典序（码点序）——截断时留下的才是路径最靠前的那些；否则「scripts」目录会排在
 * 「scripts.md」前面被先走完，而按路径后者在前。
 */
function compareChildren(a: Child, b: Child): number {
  const keyA = a.stat.isDirectory() ? `${a.name}/` : a.name;
  const keyB = b.stat.isDirectory() ? `${b.name}/` : b.name;
  return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
}
