// renderer/src/lib/open-file-at-path.test.ts
//
// 统一打开入口（设计 2026-12-25 文件模块优化 §5.5）分派矩阵：
// - text + markdown / html / svg → 预览 tab（view: 'preview'）
// - text + 普通扩展名 → 源码 tab（无 previewKind / view）
// - image → 图片 tab（content ''、dirty false、previewKind 'image'）
// - binary / tooLarge：同工作空间写占位卡；跨工作空间不写当前分片，只返回结果
// - readForEditor 抛错 → failed 携带原文消息
// - 已打开的文件再次打开：不重复、只激活、保留用户切过的 view
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openFileAtPath } from './open-file-at-path';
import { useEditorStore } from '../stores/editor.store';

const fileApi = {
  readForEditor: vi.fn(),
};

beforeEach(() => {
  (globalThis as unknown as { window: { api: unknown } }).window.api = { file: fileApi };
  fileApi.readForEditor.mockReset();
  useEditorStore.setState({
    tabs: [],
    activeTab: null,
    pendingFileNotice: null,
    byWorkspace: {},
    currentWorkspaceId: null,
  });
  useEditorStore.getState().setWorkspace('ws-1');
});

describe('openFileAtPath 分派矩阵', () => {
  it.each([
    ['docs/readme.md', 'markdown'],
    ['docs/guide.markdown', 'markdown'],
    ['web/index.html', 'html'],
    ['web/index.htm', 'html'],
    ['icons/logo.svg', 'svg'],
  ] as const)('text + %s → 预览 tab（previewKind %s，view preview）', async (filePath, previewKind) => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'text', content: '# 内容' });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath });

    expect(result).toEqual({ kind: 'opened' });
    expect(fileApi.readForEditor).toHaveBeenCalledWith('ws-1', filePath);
    expect(useEditorStore.getState().tabs).toEqual([
      { filePath, content: '# 内容', dirty: false, previewKind, view: 'preview' },
    ]);
    expect(useEditorStore.getState().activeTab).toBe(filePath);
  });

  it('text + 普通扩展名（.ts）→ 源码 tab，不写 previewKind / view', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'text', content: 'const a = 1;' });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'src/a.ts' });

    expect(result).toEqual({ kind: 'opened' });
    const tab = useEditorStore.getState().tabs[0]!;
    expect(tab).toEqual({ filePath: 'src/a.ts', content: 'const a = 1;', dirty: false });
    expect(Object.prototype.hasOwnProperty.call(tab, 'previewKind')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(tab, 'view')).toBe(false);
    expect(useEditorStore.getState().activeTab).toBe('src/a.ts');
  });

  it('image → 图片 tab（content 空串、dirty false、previewKind image、无 view）', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'image', size: 1 });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'assets/b.png' });

    expect(result).toEqual({ kind: 'opened' });
    expect(fileApi.readForEditor).toHaveBeenCalledWith('ws-1', 'assets/b.png');
    const tab = useEditorStore.getState().tabs[0]!;
    expect(tab).toEqual({
      filePath: 'assets/b.png',
      content: '',
      dirty: false,
      previewKind: 'image',
    });
    expect(Object.prototype.hasOwnProperty.call(tab, 'view')).toBe(false);
    expect(useEditorStore.getState().activeTab).toBe('assets/b.png');
  });

  it('binary 同工作空间 → 写 binary 占位卡并返回 binary', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'binary' });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'bin/a.pdf' });

    expect(result).toEqual({ kind: 'binary', filePath: 'bin/a.pdf' });
    expect(useEditorStore.getState().pendingFileNotice).toEqual({
      kind: 'binary',
      filePath: 'bin/a.pdf',
    });
    expect(useEditorStore.getState().tabs).toEqual([]);
  });

  it('binary 跨工作空间（当前 ws-2、目标 ws-1）→ 当前分片 pendingFileNotice 仍 null，只返回 binary', async () => {
    useEditorStore.getState().setWorkspace('ws-2');
    fileApi.readForEditor.mockResolvedValue({ kind: 'binary' });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'bin/a.pdf' });

    expect(result).toEqual({ kind: 'binary', filePath: 'bin/a.pdf' });
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    expect(useEditorStore.getState().byWorkspace['ws-1']).toBeUndefined();
    // 切到目标空间分片也不应有占位卡残留
    useEditorStore.getState().setWorkspace('ws-1');
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
  });

  it('tooLarge 同工作空间 → 写 tooLarge 占位卡（带 size）并返回 tooLarge', async () => {
    fileApi.readForEditor.mockResolvedValue({ kind: 'tooLarge', size: 28 * 1024 * 1024 });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'big.txt' });

    expect(result).toEqual({
      kind: 'tooLarge',
      filePath: 'big.txt',
      size: 28 * 1024 * 1024,
    });
    expect(useEditorStore.getState().pendingFileNotice).toEqual({
      kind: 'tooLarge',
      filePath: 'big.txt',
      size: 28 * 1024 * 1024,
    });
    expect(useEditorStore.getState().tabs).toEqual([]);
  });

  it('tooLarge 跨工作空间 → 当前分片 pendingFileNotice 仍 null，只返回 tooLarge（带 size）', async () => {
    useEditorStore.getState().setWorkspace('ws-2');
    fileApi.readForEditor.mockResolvedValue({ kind: 'tooLarge', size: 4096 });

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'big.txt' });

    expect(result).toEqual({ kind: 'tooLarge', filePath: 'big.txt', size: 4096 });
    expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    expect(useEditorStore.getState().byWorkspace['ws-1']).toBeUndefined();
  });

  it('readForEditor 抛 Error → 返回 failed 且 message 为原文（不向上抛）', async () => {
    fileApi.readForEditor.mockRejectedValue(new Error('文件不存在：a.ts'));

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'a.ts' });

    expect(result).toEqual({ kind: 'failed', message: '文件不存在：a.ts' });
    expect(useEditorStore.getState().tabs).toEqual([]);
    expect(useEditorStore.getState().activeTab).toBeNull();
  });

  it('readForEditor 抛非 Error 值 → 返回 failed 且 message 经 String() 归一', async () => {
    fileApi.readForEditor.mockRejectedValue('boom');

    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'a.ts' });

    expect(result).toEqual({ kind: 'failed', message: 'boom' });
  });

  it('已打开的文件再次打开 → 不重复建 tab、只激活、保留用户切过的 view 与旧内容', async () => {
    fileApi.readForEditor.mockResolvedValueOnce({ kind: 'text', content: '# 旧内容' });
    await openFileAtPath({ workspaceId: 'ws-1', filePath: 'docs/readme.md' });
    // 用户切到源码视图
    useEditorStore.getState().setTabView('docs/readme.md', 'source');
    // 再打开别的文件，激活切走
    fileApi.readForEditor.mockResolvedValueOnce({ kind: 'text', content: 'const a = 1;' });
    await openFileAtPath({ workspaceId: 'ws-1', filePath: 'src/a.ts' });
    expect(useEditorStore.getState().activeTab).toBe('src/a.ts');

    // 再次打开 readme.md：走同一入口（opts 带 view: 'preview'）
    fileApi.readForEditor.mockResolvedValueOnce({ kind: 'text', content: '# 新内容' });
    const result = await openFileAtPath({ workspaceId: 'ws-1', filePath: 'docs/readme.md' });

    expect(result).toEqual({ kind: 'opened' });
    const state = useEditorStore.getState();
    expect(state.tabs).toHaveLength(2);
    expect(state.tabs.filter((t) => t.filePath === 'docs/readme.md')).toHaveLength(1);
    const tab = state.tabs.find((t) => t.filePath === 'docs/readme.md')!;
    expect(tab.view).toBe('source');
    expect(tab.content).toBe('# 旧内容');
    expect(state.activeTab).toBe('docs/readme.md');
  });
});
