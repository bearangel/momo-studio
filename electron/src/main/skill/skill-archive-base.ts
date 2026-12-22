// electron/src/main/skill/skill-archive-base.ts
//
// 技能归档的基础助手——零业务依赖的叶子模块（技能包安装通道设计 2026-12-22 §6.1）。
//
// 这里放四类东西：技能归档的两个大小上限、解析 SKILL.md frontmatter 与 slug / 条目过滤的
// 纯函数、内置技能目录的定位、UTF-8 截断的字符边界回退。zip-uploader、archive-install、
// git-import、plugin/installer、spawn-helpers 等都从这里取同一份实现（2026-12-22 之前前四个
// 函数住在 zip-uploader，靠它再导出；utf8Boundary 原是 content.ts 的私有函数，readResource
// 截断大文本也要用，而 loader.ts 不能反向 import content.ts）。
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
