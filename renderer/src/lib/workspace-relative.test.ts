// renderer/src/lib/workspace-relative.test.ts
//
// 工作空间内相对路径归一测试（设计 2026-12-25 文件模块优化 §5.9）：
// fromFile 所在目录 + rel 归一，剥 ? 查询 / # 片段；
// 绝对路径 / 反斜杠 / 带 scheme / 越出工作空间 / 空串 → null。
import { describe, it, expect } from 'vitest';
import { resolveWorkspaceRelative } from './workspace-relative';

describe('resolveWorkspaceRelative', () => {
  it('相对路径按 fromFile 所在目录归一', () => {
    expect(resolveWorkspaceRelative('docs/a/b.md', '../img.png')).toBe('docs/img.png');
    expect(resolveWorkspaceRelative('a.md', 'img.png')).toBe('img.png');
    expect(resolveWorkspaceRelative('docs/a.md', './other.md')).toBe('docs/other.md');
    expect(resolveWorkspaceRelative('docs/a.md', '../x/../y.png')).toBe('y.png');
    expect(resolveWorkspaceRelative('docs/sub/a.md', 'img.png')).toBe('docs/sub/img.png');
  });

  it('剥离 ? 查询与 # 片段', () => {
    expect(resolveWorkspaceRelative('a.md', './x.png?raw=1#frag')).toBe('x.png');
    expect(resolveWorkspaceRelative('docs/a.md', 'img.png?x=1')).toBe('docs/img.png');
    expect(resolveWorkspaceRelative('docs/a.md', '../img.png#frag')).toBe('img.png');
  });

  it('越出工作空间返回 null', () => {
    expect(resolveWorkspaceRelative('docs/a.md', '../../x.png')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', '../x.png')).toBeNull();
  });

  it('绝对路径 / 反斜杠 / 带 scheme / 空串返回 null', () => {
    expect(resolveWorkspaceRelative('a.md', '/abs.png')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', 'a\\b.png')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', 'https://x/y.png')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', 'mailto:a@b.c')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', 'data:image/png;base64,AAAA')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', '')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', '#frag')).toBeNull();
    expect(resolveWorkspaceRelative('a.md', '?q=1')).toBeNull();
  });
});
