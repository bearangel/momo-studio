// renderer/src/stores/editor.store.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { useEditorStore } from './editor.store';

beforeEach(() => {
  // 重置 store 状态，保证测试间隔离（分片化后须清 byWorkspace + 绑定，
  // 仿真 App 顶层 effect 在任何 openFile 前完成 setWorkspace 的真实时序）
  useEditorStore.setState({
    tabs: [],
    activeTab: null,
    pendingFileNotice: null,
    byWorkspace: {},
    currentWorkspaceId: 'ws-test',
  });
});

describe('editor.store', () => {
  describe('closeTabIfPath', () => {
    it('删除激活 tab 时回退到最后一个 tab', () => {
      const { openFile, closeTabIfPath } = useEditorStore.getState();
      openFile('a.ts', '');
      openFile('b.ts', '');
      openFile('c.ts', '');
      // active 现为 c.ts，关闭它后应回退到 b.ts
      closeTabIfPath('c.ts');
      const state = useEditorStore.getState();
      expect(state.tabs.map((t) => t.filePath)).toEqual(['a.ts', 'b.ts']);
      expect(state.activeTab).toBe('b.ts');
    });

    it('删除非激活 tab 时保持 active 不变', () => {
      const { openFile, setActive, closeTabIfPath } = useEditorStore.getState();
      openFile('a.ts', '');
      openFile('b.ts', '');
      setActive('a.ts');
      closeTabIfPath('b.ts');
      const state = useEditorStore.getState();
      expect(state.tabs.map((t) => t.filePath)).toEqual(['a.ts']);
      expect(state.activeTab).toBe('a.ts');
    });

    it('路径不匹配任何 tab 时无副作用', () => {
      const { openFile, closeTabIfPath } = useEditorStore.getState();
      openFile('a.ts', '');
      const before = useEditorStore.getState();
      closeTabIfPath('不存在.ts');
      const after = useEditorStore.getState();
      expect(after.tabs).toBe(before.tabs);
      expect(after.activeTab).toBe(before.activeTab);
    });

    it('删除最后一个 tab 时 active 置 null', () => {
      const { openFile, closeTabIfPath } = useEditorStore.getState();
      openFile('only.ts', '');
      closeTabIfPath('only.ts');
      const state = useEditorStore.getState();
      expect(state.tabs).toEqual([]);
      expect(state.activeTab).toBeNull();
    });
  });

  describe('renameTab', () => {
    it('更新匹配 tab 的 filePath 并保持 content/dirty', () => {
      const { openFile, updateContent, renameTab } = useEditorStore.getState();
      openFile('old.ts', '内容');
      updateContent('old.ts', '改动后');
      renameTab('old.ts', 'new.ts');
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab.filePath).toBe('new.ts');
      expect(tab.content).toBe('改动后');
      expect(tab.dirty).toBe(true);
    });

    it('重命名的是激活 tab 时 active 同步更新', () => {
      const { openFile, renameTab } = useEditorStore.getState();
      openFile('old.ts', '');
      renameTab('old.ts', 'new.ts');
      expect(useEditorStore.getState().activeTab).toBe('new.ts');
    });

    it('重命名非激活 tab 时 active 不变', () => {
      const { openFile, setActive, renameTab } = useEditorStore.getState();
      openFile('a.ts', '');
      openFile('b.ts', '');
      setActive('a.ts');
      renameTab('b.ts', 'b2.ts');
      expect(useEditorStore.getState().activeTab).toBe('a.ts');
    });
  });

  describe('workspace 隔离（分片契约）', () => {
    it('切换工作空间后旧空间 tab 不可见，新空间独立', () => {
      const { openFile, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('a1.ts', '内容1');
      openFile('a2.ts', '内容2');
      setWorkspace('ws-b');
      expect(useEditorStore.getState().tabs).toEqual([]);
      expect(useEditorStore.getState().activeTab).toBeNull();
      openFile('b1.ts', 'b内容');
      expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['b1.ts']);
    });

    it('切回原工作空间恢复 tabs 与 activeTab，dirty 状态保留', () => {
      const { openFile, updateContent, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('a1.ts', '原内容');
      updateContent('a1.ts', '未保存的改动');
      setWorkspace('ws-b');
      openFile('b1.ts', 'b');
      setWorkspace('ws-a');
      const state = useEditorStore.getState();
      expect(state.tabs).toEqual([{ filePath: 'a1.ts', content: '未保存的改动', dirty: true }]);
      expect(state.activeTab).toBe('a1.ts');
    });

    it('两个工作空间同相对路径互不干扰', () => {
      const { openFile, updateContent, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('src/a.ts', 'A 空间内容');
      setWorkspace('ws-b');
      openFile('src/a.ts', 'B 空间内容');
      updateContent('src/a.ts', 'B 空间改动');
      setWorkspace('ws-a');
      expect(useEditorStore.getState().tabs[0]!.content).toBe('A 空间内容');
      expect(useEditorStore.getState().tabs[0]!.dirty).toBe(false);
    });

    it('closeTabIfPath 与 renameTab 只作用于当前分片', () => {
      const { openFile, closeTabIfPath, renameTab, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('shared.ts', 'a');
      setWorkspace('ws-b');
      openFile('shared.ts', 'b');
      closeTabIfPath('shared.ts');
      renameTab('shared.ts', 'renamed.ts');
      setWorkspace('ws-a');
      const state = useEditorStore.getState();
      expect(state.tabs.map((t) => t.filePath)).toEqual(['shared.ts']);
      expect(state.tabs[0]!.content).toBe('a');
    });

    it('setWorkspace(null) 清空镜像，切回原空间恢复', () => {
      const { openFile, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('a1.ts', 'x');
      setWorkspace(null);
      expect(useEditorStore.getState().tabs).toEqual([]);
      expect(useEditorStore.getState().activeTab).toBeNull();
      setWorkspace('ws-a');
      expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['a1.ts']);
    });

    it('openFile 指定 workspaceId 时落入该空间分片（消息 chip 跨空间场景）', () => {
      const { openFile, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      // 消息属于 ws-b：tab 应落 ws-b 分片，不污染当前 ws-a 镜像
      openFile('report.md', '内容', 'ws-b');
      expect(useEditorStore.getState().tabs).toEqual([]);
      setWorkspace('ws-b');
      expect(useEditorStore.getState().tabs.map((t) => t.filePath)).toEqual(['report.md']);
      expect(useEditorStore.getState().activeTab).toBe('report.md');
    });

    it('未绑定工作空间时 openFile 无副作用（防御锁）', () => {
      useEditorStore.setState({ currentWorkspaceId: null, tabs: [], activeTab: null });
      useEditorStore.getState().openFile('a.ts', '');
      expect(useEditorStore.getState().tabs).toEqual([]);
    });
  });

  describe('pendingFileNotice 不可预览占位（④ VS Code 式；2026-11-11 扩 tooLarge）', () => {
    const binaryNotice = { kind: 'binary', filePath: 'assets/hero.png' } as const;
    const tooLargeNotice = {
      kind: 'tooLarge',
      filePath: 'docs/深圳二院最终稿.pdf',
      size: 28 * 1024 * 1024,
    } as const;

    it('showFileNotice 写入镜像，不建 tab（binary / tooLarge 两态）', () => {
      const { showFileNotice } = useEditorStore.getState();
      showFileNotice(binaryNotice);
      let state = useEditorStore.getState();
      expect(state.pendingFileNotice).toEqual(binaryNotice);
      expect(state.tabs).toEqual([]);

      showFileNotice(tooLargeNotice);
      state = useEditorStore.getState();
      expect(state.pendingFileNotice).toEqual(tooLargeNotice);
      expect(state.tabs).toEqual([]);
    });

    it('重复写同一文件同一态不产生新对象（幂等）', () => {
      const { showFileNotice } = useEditorStore.getState();
      showFileNotice(binaryNotice);
      const first = useEditorStore.getState().byWorkspace['ws-test'];
      showFileNotice({ ...binaryNotice });
      expect(useEditorStore.getState().byWorkspace['ws-test']).toBe(first);
    });

    it('打开任一文本文件即清占位', () => {
      const { showFileNotice, openFile } = useEditorStore.getState();
      showFileNotice(tooLargeNotice);
      openFile('a.ts', '');
      expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    });

    it('激活任一 tab 即清占位（点 tab 返回编辑器）', () => {
      const { openFile, setActive, showFileNotice } = useEditorStore.getState();
      openFile('a.ts', '');
      showFileNotice(binaryNotice);
      setActive('a.ts');
      expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    });

    it('占位按工作空间隔离：切走不泄漏，切回恢复', () => {
      const { showFileNotice, openFile, setWorkspace } = useEditorStore.getState();
      setWorkspace('ws-a');
      showFileNotice(tooLargeNotice);
      setWorkspace('ws-b');
      expect(useEditorStore.getState().pendingFileNotice).toBeNull();
      openFile('b.ts', '');
      setWorkspace('ws-a');
      expect(useEditorStore.getState().pendingFileNotice).toEqual(tooLargeNotice);
    });

    it('未绑定工作空间时 showFileNotice 无副作用（防御锁）', () => {
      useEditorStore.setState({ currentWorkspaceId: null, pendingFileNotice: null });
      useEditorStore.getState().showFileNotice(binaryNotice);
      expect(useEditorStore.getState().pendingFileNotice).toBeNull();
    });
  });

  describe('预览 tab 扩展（previewKind / view / setTabView / closeAllTabs）', () => {
    it('openFile 带 opts 初始化 previewKind 与 view', () => {
      const { openFile } = useEditorStore.getState();
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' });
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab).toEqual({
        filePath: 'docs/a.md',
        content: '# x',
        dirty: false,
        previewKind: 'markdown',
        view: 'preview',
      });
    });

    it('openFile 不带 opts 的新 tab 不写 previewKind / view 字段（既有形状不变）', () => {
      const { openFile } = useEditorStore.getState();
      openFile('a.ts', 'code');
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab).toEqual({ filePath: 'a.ts', content: 'code', dirty: false });
      expect('previewKind' in tab).toBe(false);
      expect('view' in tab).toBe(false);
    });

    it('openFile 带 previewKind 但缺省 view 时不写 view 字段', () => {
      const { openFile } = useEditorStore.getState();
      openFile('img.png', '', undefined, { previewKind: 'image' });
      const tab = useEditorStore.getState().tabs[0]!;
      expect(tab.previewKind).toBe('image');
      expect('view' in tab).toBe(false);
    });

    it('已存在该 filePath 时只激活：不改 view、不改 content、tabs 仍 1 条', () => {
      const { openFile, setActive } = useEditorStore.getState();
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' });
      openFile('other.ts', 'other');
      setActive('other.ts');
      openFile('docs/a.md', 'changed', undefined, { previewKind: 'markdown', view: 'source' });
      const state = useEditorStore.getState();
      expect(state.tabs).toHaveLength(2);
      expect(state.activeTab).toBe('docs/a.md');
      const tab = state.tabs.find((t) => t.filePath === 'docs/a.md')!;
      expect(tab.view).toBe('preview');
      expect(tab.content).toBe('# x');
    });

    it('setTabView 对 markdown / html / svg 生效（正反切换）', () => {
      const { openFile, setTabView } = useEditorStore.getState();
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' });
      openFile('page.html', '<p/>', undefined, { previewKind: 'html', view: 'preview' });
      openFile('icon.svg', '<svg/>', undefined, { previewKind: 'svg', view: 'preview' });

      setTabView('docs/a.md', 'source');
      expect(useEditorStore.getState().tabs.find((t) => t.filePath === 'docs/a.md')!.view).toBe(
        'source',
      );
      setTabView('docs/a.md', 'preview');
      expect(useEditorStore.getState().tabs.find((t) => t.filePath === 'docs/a.md')!.view).toBe(
        'preview',
      );

      setTabView('page.html', 'source');
      expect(useEditorStore.getState().tabs.find((t) => t.filePath === 'page.html')!.view).toBe(
        'source',
      );
      setTabView('icon.svg', 'source');
      expect(useEditorStore.getState().tabs.find((t) => t.filePath === 'icon.svg')!.view).toBe(
        'source',
      );
    });

    it('setTabView 对 image tab no-op', () => {
      const { openFile, setTabView } = useEditorStore.getState();
      openFile('img.png', '', undefined, { previewKind: 'image' });
      const before = useEditorStore.getState();
      setTabView('img.png', 'source');
      const after = useEditorStore.getState();
      expect(after.tabs).toBe(before.tabs);
      expect(after.tabs[0]!.view).toBeUndefined();
    });

    it('setTabView 对普通文本 tab / 不存在的文件 no-op', () => {
      const { openFile, setTabView } = useEditorStore.getState();
      openFile('a.ts', 'code');
      const before = useEditorStore.getState();
      setTabView('a.ts', 'preview');
      expect(useEditorStore.getState().tabs).toBe(before.tabs);
      expect(useEditorStore.getState().tabs[0]!.view).toBeUndefined();

      setTabView('nope.md', 'source');
      expect(useEditorStore.getState().tabs).toBe(before.tabs);
    });

    it('未绑定工作空间时 setTabView no-op（防御锁）', () => {
      useEditorStore.setState({ currentWorkspaceId: null, tabs: [], activeTab: null });
      const before = useEditorStore.getState();
      useEditorStore.getState().setTabView('docs/a.md', 'source');
      expect(useEditorStore.getState().tabs).toBe(before.tabs);
    });

    it('closeAllTabs 清空当前分片 tabs / activeTab / pendingFileNotice，别空间分片不动', () => {
      const { setWorkspace, openFile, showFileNotice, closeAllTabs } = useEditorStore.getState();
      setWorkspace('ws-a');
      openFile('a.ts', 'a');
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' });
      showFileNotice({ kind: 'binary', filePath: 'img.png' });
      setWorkspace('ws-b');
      openFile('b.ts', 'b');

      // 当前 ws-b：先造出占位再清空
      showFileNotice({ kind: 'binary', filePath: 'b.png' });
      closeAllTabs();
      let state = useEditorStore.getState();
      expect(state.tabs).toEqual([]);
      expect(state.activeTab).toBeNull();
      expect(state.pendingFileNotice).toBeNull();
      // ws-b 分片自身也已清空
      expect(state.byWorkspace['ws-b']).toEqual({
        tabs: [],
        activeTab: null,
        pendingFileNotice: null,
      });

      // 切到 ws-a：分片原状不受影响（随后再切回 ws-b 仍是空的）
      setWorkspace('ws-a');
      state = useEditorStore.getState();
      expect(state.tabs.map((t) => t.filePath)).toEqual(['a.ts', 'docs/a.md']);
      expect(state.activeTab).toBe('docs/a.md');
      expect(state.pendingFileNotice).toEqual({ kind: 'binary', filePath: 'img.png' });
      setWorkspace('ws-b');
      expect(useEditorStore.getState().tabs).toEqual([]);
    });

    it('未绑定工作空间时 closeAllTabs no-op（防御锁）', () => {
      useEditorStore.setState({ currentWorkspaceId: null, tabs: [], activeTab: null });
      const before = useEditorStore.getState();
      useEditorStore.getState().closeAllTabs();
      expect(useEditorStore.getState().tabs).toBe(before.tabs);
      expect(useEditorStore.getState().byWorkspace).toBe(before.byWorkspace);
    });

    it('renameTab 对预览 tab 生效且保留 previewKind / view', () => {
      const { openFile, renameTab } = useEditorStore.getState();
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'source' });
      renameTab('docs/a.md', 'docs/b.md');
      const state = useEditorStore.getState();
      expect(state.tabs).toHaveLength(1);
      const tab = state.tabs[0]!;
      expect(tab.filePath).toBe('docs/b.md');
      expect(tab.previewKind).toBe('markdown');
      expect(tab.view).toBe('source');
      expect(state.activeTab).toBe('docs/b.md');
    });

    it('closeTabIfPath 对预览 tab 生效', () => {
      const { openFile, closeTabIfPath } = useEditorStore.getState();
      openFile('docs/a.md', '# x', undefined, { previewKind: 'markdown', view: 'preview' });
      openFile('img.png', '', undefined, { previewKind: 'image' });
      closeTabIfPath('docs/a.md');
      let state = useEditorStore.getState();
      expect(state.tabs.map((t) => t.filePath)).toEqual(['img.png']);
      expect(state.activeTab).toBe('img.png');
      closeTabIfPath('img.png');
      state = useEditorStore.getState();
      expect(state.tabs).toEqual([]);
      expect(state.activeTab).toBeNull();
    });
  });
});
