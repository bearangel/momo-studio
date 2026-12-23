// electron/src/main/agent/turn-context.ts
// ExpandedContext → <user-context> XML 块渲染（v2.11，spec 2026-09-16 §5.5；
// session 指针块见 spec 2026-09-30 §6；folder 清单块见 spec 2026-12-13 §4.4.3；
// skill 块的技能目录头部见 spec 2026-12-22 §6.7）。
// 纯函数：只做字符串组装，IO（skill 加载 / 文件读取 / 目录清单）全部在主进程 context-expander。
// skill 块的技能目录头部（buildSkillHeader）传 withFileList: false——不列目录，这里同样没有 IO。
import type { ExpandedContext, ExpandedSkillItem } from './runtime-config';
import { buildSkillHeader } from '../skill/bundled-files';

/** 单文件超大 / 读取失败的降级提示行（LLM 可据此转用文件工具自读） */
const FILE_FALLBACK_HINT = '文件过大，请用文件工具按需读取';
/** 文件夹引用工具聚焦指引行（spec 2026-12-13 §4.4.3） */
const FOLDER_TOOL_GUIDE =
  '用户引用此文件夹作为分析范围。请使用 list_dir / glob / grep / read_file 工具聚焦该目录按需读取分析。';

export function renderUserContext(context: ExpandedContext): string {
  const parts: string[] = [];
  for (const s of context.skills) {
    parts.push(`<skill name="${escapeAttr(s.name)}">\n${renderSkillBody(s)}\n</skill>`);
  }
  for (const f of context.files) {
    parts.push(
      `<file path="${escapeAttr(f.path)}">\n${f.content ?? FILE_FALLBACK_HINT}\n</file>`,
    );
  }
  // folder 目录结构清单块（文件夹引用选择 1，spec 2026-12-13 §4.4.3）：
  // missing 先判——不可访问时不附 files/dirs 属性与工具指引；正常目录附聚焦指引与清单。
  const folders = Array.isArray(context.folders) ? context.folders : [];
  for (const folder of folders) {
    if (folder.missing) {
      parts.push(
        `<folder path="${escapeAttr(folder.path)}">\n该文件夹不存在或不可访问。\n</folder>`,
      );
      continue;
    }
    const total = folder.totalFiles + folder.totalDirs;
    const lines: string[] = [
      `<folder path="${escapeAttr(folder.path)}" files="${folder.totalFiles}" dirs="${folder.totalDirs}">`,
      FOLDER_TOOL_GUIDE,
    ];
    if (folder.entries.length === 0 && !folder.truncated) {
      lines.push('该文件夹当前为空（或全部内容已被 .gitignore 忽略）。');
    } else {
      lines.push(
        `目录结构清单（已排除 .gitignore 与构建产物，共展示 ${folder.entries.length}/${total} 项）：`,
      );
      for (const entry of folder.entries) {
        lines.push(`- ${entry}`);
      }
      if (folder.truncated) {
        lines.push(
          folder.entries.length > 0
            ? `（仅展示前 ${folder.entries.length} 项，更多文件请在该目录下调用 list_dir / glob 查看）`
            : '（扫描预算已达上限，更多文件请在该目录下调用 list_dir / glob 查看）',
        );
      }
    }
    lines.push('</folder>');
    parts.push(lines.join('\n'));
  }
  // session 指针块（跨会话引用 spec 2026-09-30 §6）：missing 先判——降级文案
  // 不消费 kind/memberNames/messageCount/lastMessageAt（missing 项它们是占位值）
  for (const s of context.sessions ?? []) {
    if (s.missing) {
      parts.push(
        `<session id="${escapeAttr(s.sessionId)}" title="${escapeAttr(s.title)}">\n该会话已删除或不可访问。\n</session>`,
      );
      continue;
    }
    const active = s.lastMessageAt === null ? '未知' : new Date(s.lastMessageAt).toISOString().slice(5, 16).replace('T', ' ');
    parts.push(
      `<session id="${escapeAttr(s.sessionId)}" title="${escapeAttr(s.title)}">\n` +
        `类型=${s.kind} 成员=${s.memberNames.join('/')} 消息数=${s.messageCount} 最近活跃=${active}\n` +
        `用户引用此会话作为参考。完整内容请调用 read_session 工具读取（sessionId="${escapeAttr(s.sessionId)}"）。\n` +
        `</session>`,
    );
  }
  if (parts.length === 0) return '';
  return `<user-context>\n${parts.join('\n')}\n</user-context>`;
}

/** 把渲染块包装进本轮用户正文：块在前、正文在后；两者皆空返回空串 */
export function renderTurnBody(body: string, context?: ExpandedContext): string {
  if (!context) return body;
  const block = renderUserContext(context);
  if (block === '') return body;
  return body === '' ? block : `${block}\n\n${body}`;
}

/**
 * <skill> 标签内的内容（spec 2026-12-22 §6.7）：技能项带技能目录时，正文前拼与 loadSkill
 * 同一个头部（buildSkillHeader，四行——目录行 + 一句「技能自带的文件都在这个目录下」的说明 +
 * 两行指引，不带文件清单）——SKILL.md 里的
 * 相对路径都相对技能目录，不告诉模型目录在哪它找不到脚本与资源。
 * dir 不在场时逐字不变：旧载荷、不可用占位项（context-expander 不给它 dir）。dir 是线协议
 * 上 context 里的可选字段、消费点不校验元素形状——只有非空字符串才算在场，undefined /
 * 空串 / null / 非字符串一律按没有处理（拼上去只会给模型一个错的目录）。
 */
function renderSkillBody(s: ExpandedSkillItem): string {
  const { dir } = s;
  return typeof dir === 'string' && dir !== ''
    ? `${buildSkillHeader(dir, s.slug, { withFileList: false })}${s.body}`
    : s.body;
}

/** steer 载荷 context 字段的形状收窄（unknown → ExpandedContext | undefined） */
export function isExpandedContext(v: unknown): v is ExpandedContext {
  if (typeof v !== 'object' || v === null) return false;
  const c = v as Record<string, unknown>;
  return Array.isArray(c['skills']) && Array.isArray(c['files']);
}

/** XML 属性值转义（name/path 是受控输入，仍防御引号破坏标签结构） */
function escapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}