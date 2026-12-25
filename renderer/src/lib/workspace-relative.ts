// renderer/src/lib/workspace-relative.ts
//
// 工作空间内相对路径归一（设计 2026-12-25 文件模块优化 §5.9）。
// 输入 fromFile（当前文档在工作空间内的相对路径，如 docs/a.md）与 rel
// （Markdown 里的相对引用）；返回相对工作空间根的归一路径，越界 / 非法 → null。
// 非法：空串（剥掉 ? 查询与 # 片段后）、绝对路径（/ 开头）、含反斜杠、
// 带 scheme（如 https: / mailto: / data:）、归一途中越出工作空间根。

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** 剥掉 URL 查询（?）与片段（#）：从第一个 ? 或 # 处截断（同 URL 语义） */
function stripQueryAndFragment(rel: string): string {
  const cut = rel.search(/[?#]/);
  return cut === -1 ? rel : rel.slice(0, cut);
}

/** fromFile 所在目录 + rel 归一；rel 先剥 '?' 查询与 '#' 片段；绝对路径（/ 开头）/ 反斜杠 / 带 scheme / 越出工作空间 → null */
export function resolveWorkspaceRelative(fromFile: string, rel: string): string | null {
  if (rel === '' || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) {
    return null;
  }
  if (SCHEME_RE.test(rel)) return null;
  const cleaned = stripQueryAndFragment(rel);
  if (cleaned === '') return null;

  // fromFile 去掉文件名段，留下所在目录并归一（遇 .. 越根 → null）
  const stack: string[] = [];
  const fromParts = fromFile.split('/');
  fromParts.pop();
  for (const seg of fromParts) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  for (const seg of cleaned.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.length === 0 ? null : stack.join('/');
}
