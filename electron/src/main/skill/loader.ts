// electron/src/main/skill/loader.ts
//
// SKILL.md 解析器。分离 YAML frontmatter（--- 包围）与 Markdown 正文，
// 校验必填字段后输出 SkillDefinition。
//
// 用 js-yaml 的 load（manifest-parser 同款），CJS 友好无 ESM 冲突。
// 正则分离 frontmatter/body 后对捕获组做显式判空（noUncheckedIndexedAccess 下
// 捕获组类型为 string | undefined）。
//
// 另有 readSkillResource——readResource 的 Layer 3（设计 2026-12-22 §6.6）：读技能目录下的
// 资源文件。path 是目录时列目录，二进制只报大小与路径，大文本截断到 256KB。
// 导入纪律：本文件被 content.ts 引用，不能再反向 import content.ts——截断要用的
// utf8Boundary 住在叶子模块 skill-archive-base.ts；列目录复用 bundled-files.ts 的扫描。

import { load as yamlLoad } from 'js-yaml';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { utf8Boundary } from './skill-archive-base';
import { listDirLines } from './bundled-files';
import type { SkillDefinition, SkillFrontmatter } from './types';

/** 匹配 --- 包围的 YAML frontmatter + 其后的 Markdown 正文。
 *  导出供 skill/content.ts 复用：详情面板读内容与这里是同一个分离口径（那边解析不出不抛错）。 */
export const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;

/**
 * 行尾归一：SKILL.md 可能来自 Windows 检出（core.autocrlf=true）或用户自建的
 * CRLF 文件。frontmatter 正则按 \n 切分，CRLF 会直接判成「缺少 frontmatter」
 * （症状：插件装上了但技能列表空）。统一折成 \n 后再解析——YAML 与正文都不受
 * 行尾形态影响，也只是纯粹的输入归一，不放松任何字段校验。
 * 导出供 skill/content.ts 复用（先归一再过同一个 FRONTMATTER_RE）。
 */
export function normalizeLineEndings(text: string): string {
  if (!text.includes('\r')) return text;
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** 解析 SKILL.md 文本为 SkillDefinition。格式错误或缺少必填字段会抛错。 */
export function parseSkillMd(content: string, cachePath: string): SkillDefinition {
  const match = normalizeLineEndings(content).match(FRONTMATTER_RE);
  if (!match) {
    throw new Error('SKILL.md 格式错误：缺少 YAML frontmatter（--- 包围）');
  }
  // noUncheckedIndexedAccess: 捕获组为 string | undefined，显式判空
  const yamlText = match[1];
  const body = match[2];
  if (yamlText === undefined || body === undefined) {
    throw new Error('SKILL.md 格式错误：无法分离 frontmatter 与正文');
  }

  const fm = yamlLoad(yamlText) as SkillFrontmatter;

  // 校验必填字段
  if (!fm.name) throw new Error('SKILL.md frontmatter 缺少 name');
  if (!fm.description) throw new Error('SKILL.md frontmatter 缺少 description');

  // slug 始终来自 cachePath 的目录名（与 zip-uploader.listInstalled 的「目录=slug」约定保持一致；
  // frontmatter.name 作为显示名称，不作为幂等 key）。这样 SkillRegistry 注册与 listInstalled
  // 读 builtin 根时用同一 slug，不会出现「注册是中文名、列表是英文目录」的不一致。
  // 注意例外：marketplace 安装的 cachePath 是版本化路径（…/<slug>/<version>），basename 是
  // 版本号——skill_definitions.cache_path 不得直接喂 register（需取其上一级作 slug）。
  const slug = path.basename(cachePath);
  return {
    id: randomUUID(),
    slug,
    name: fm.name,
    description: fm.description,
    version: fm.version ?? '1.0.0',
    allowedTools: fm.allowedTools ?? [],
    tags: fm.tags ?? [],
    cachePath,
    body: body.trim(),
  };
}

/** 单个资源文件返回给模型的上限（字节）：超过即截断并注明总大小（与 SKILL_MD_MAX_BYTES 同值） */
export const SKILL_RESOURCE_MAX_BYTES = 256 * 1024;
/** 列目录至多列出的条目数：超过即停在这里并注明另有几项 */
export const SKILL_DIR_LIST_MAX = 200;
/** 二进制嗅探窗口（字节）：文件开头这么多字节里出现 NUL 字节即按二进制处理 */
const SKILL_BINARY_SNIFF_BYTES = 8 * 1024;

/** fs 的「不存在」类错误：ENOENT（路径不存在）与 ENOTDIR（路径中的一段是文件）——只有它们才报成「不存在」 */
function isNotExistError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * 读取 skill 目录下的附加资源文件（相对于 skill cachePath）——readResource 的 Layer 3
 * （设计 2026-12-22 §6.6）。三种返回形态：
 *   - 目录（解析后是目录，或 path 以 / 结尾）：一层清单（bundled-files.ts 的 listDirLines）；
 *     没有可列的条目（空目录，或条目全是点开头的 / 符号链接被跳过）→ 一行「（空目录）」，
 *     与空文件的空串区分开；目录读不了则照旧抛 fs 的错误。以 / 结尾却不是目录、或根本不存在
 *     → 抛「目录不存在：<path>」。
 *   - 二进制（开头 SKILL_BINARY_SNIFF_BYTES 字节含 NUL——ppt / 图片 / 音频，读出来是乱码）：
 *     不读内容，只返回「[二进制文件] <path>（N 字节）——未读取内容；用 bash 处理，绝对路径：<绝对路径>」。
 *   - 文本：不超过 SKILL_RESOURCE_MAX_BYTES 时原样返回（与改动前的 readFileSync 逐字相同）；
 *     超过则只返回前 SKILL_RESOURCE_MAX_BYTES 字节（截断点退到 UTF-8 字符边界），末尾注明
 *     文件总大小。行尾不归一。文件不存在 → 抛「文件不存在：<path>」；权限等其它 I/O 错误照旧原样抛出。
 *
 * 安全：对解析后的路径做沙箱检查，防止 LLM 通过 resourcePath（如 `../../etc/passwd`、
 * 绝对路径或符号链接）读取 cachePath 之外的文件——目录路径同样先过这道校验，越界的目录
 * 不列清单。优先对已存在的目标做 realpath 校验；目标尚不存在时回退到父目录校验。
 */
export function readSkillResource(cachePath: string, resourcePath: string): string {
  // 以 / 结尾的 path 按目录处理。空串与 '.' 解析后就是技能根目录，走下面的目录分支。
  const wantsDir = resourcePath.endsWith('/');
  const fullPath = path.resolve(cachePath, resourcePath);
  const realCachePath = realpathSync(cachePath);

  // 优先对目标文件本身做 realpath；文件不存在时回退到父目录
  let realAnchor: string;
  try {
    realAnchor = realpathSync(fullPath);
  } catch {
    try {
      realAnchor = realpathSync(path.dirname(fullPath));
    } catch (err) {
      // 父目录也解析不出：只有「不存在」才按路径形态报「不存在」——权限等其它 I/O 错误（祖先目录
      // 不可检索的 EACCES 等）原样重抛，不能被报成「文件不存在」
      if (!isNotExistError(err)) throw err;
      throw new Error(wantsDir ? `目录不存在：${resourcePath}` : `文件不存在：${resourcePath}`);
    }
  }
  // 解析后的真实路径必须在 cachePath 目录内（防 ../ 与符号链接穿越）
  if (realAnchor !== realCachePath && !realAnchor.startsWith(realCachePath + path.sep)) {
    throw new Error(`资源路径越界: ${resourcePath}`);
  }

  const stat = statSync(fullPath, { throwIfNoEntry: false });
  if (wantsDir && stat?.isDirectory() !== true) {
    // 不存在，或以 / 结尾却解析到了一个文件：没有这样的目录
    throw new Error(`目录不存在：${resourcePath}`);
  }
  if (stat?.isDirectory()) {
    const lines = listDirLines(fullPath, SKILL_DIR_LIST_MAX);
    if (lines.length > 0) return lines.join('\n');
    // 清单为空：先确认这个目录真的读得了——读不了的目录（权限等）原样抛错，不能报成「空目录」。
    // listDirLines 把读不了的目录当空目录处理（清单是附带信息）；这里的返回是模型的唯一依据
    readdirSync(fullPath);
    // 空目录，或条目全是点开头的 / 符号链接被跳过：给一行说明，与空文件的空串区分开
    return '（空目录）';
  }
  if (stat === undefined) {
    // 不存在。只认「不存在」：权限等其它 I/O 错误由下面的 open 原样抛出
    throw new Error(`文件不存在：${resourcePath}`);
  }
  return readResourceFile(fullPath, resourcePath);
}

/**
 * 读一个资源文件（调用方已过越界校验、已排除目录）。
 * 至多读 SKILL_RESOURCE_MAX_BYTES + 1 字节——多读的 1 个字节用来判断「后面还有」，
 * 不把整个大文件读进内存；截断的字符边界从切点之前的字节回看，不需要读到切点之后。
 */
function readResourceFile(fullPath: string, resourcePath: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(fullPath, 'r');
    const buf = Buffer.allocUnsafe(SKILL_RESOURCE_MAX_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const bytesRead = readSync(fd, buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const size = fstatSync(fd).size;
    // 二进制判定只看开头 SKILL_BINARY_SNIFF_BYTES 字节；先于大文本截断
    if (buf.subarray(0, Math.min(total, SKILL_BINARY_SNIFF_BYTES)).includes(0)) {
      return `[二进制文件] ${resourcePath}（${size} 字节）——未读取内容；用 bash 处理，绝对路径：${fullPath}`;
    }
    const truncated = total > SKILL_RESOURCE_MAX_BYTES;
    // 截断点若切在多字节字符中间，退到该字符的首字节之前
    const end = truncated ? utf8Boundary(buf, SKILL_RESOURCE_MAX_BYTES) : total;
    const text = buf.subarray(0, end).toString('utf8');
    if (!truncated) return text;
    return `${text}\n\n…（文件共 ${size} 字节，已截断；需要更多用 bash 分段读取）`;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
