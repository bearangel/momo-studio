// renderer/src/components/editor/CodeEditor.tsx
// Monaco 编辑器组件：多 tab 栏 + 编辑区 + Ctrl+S 保存（IPC file:write）
// v2.1 P3：tab 栏/空态 token 化（EmptyState + File/X lucide）；主题接线（P2 Task 10）不动
// 文件模块优化（设计 2026-12-25 §5.4 / §5.8–§5.11）：按 previewKind 分发预览
// （md / html / svg / image）、预览工具栏、保存守卫、HTML 保存后重载。
import { useCallback, useEffect, useRef, useState } from 'react';
import Editor, { type Monaco } from '@monaco-editor/react';
import { ChevronLeft, ChevronRight, File, X } from 'lucide-react';
import { useEditorStore } from '../../stores/editor.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useThemeStore } from '../../stores/theme.store';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import { openFileAtPath } from '../../lib/open-file-at-path';
import {
  computeTabScrollState,
  TAB_SCROLL_STEP_RATIO,
  type TabScrollState,
} from '../../lib/tab-scroll';
import { EmptyState } from '../ui/EmptyState';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { SidebarRestoreButton } from '../layout/SidebarRestoreButton';
import { FilePreviewNotice } from './FilePreviewNotice';
import { TabContextMenu } from './TabContextMenu';
import { PreviewPane } from './PreviewPane';
import { PreviewToolbar } from './PreviewToolbar';

export function CodeEditor() {
  const {
    tabs,
    activeTab,
    pendingFileNotice,
    updateContent,
    markSaved,
    setActive,
    closeTab,
    closeAllTabs,
    setTabView,
  } = useEditorStore();
  const workspace = useWorkspaceStore((s) => s.getActive());
  const resolved = useThemeStore((s) => s.resolved);
  const [themeFallback, setThemeFallback] = useState(false);
  const activeTabData = tabs.find((t) => t.filePath === activeTab);
  // HTML 预览重载计数（点「刷新」或保存后 +1 → iframe 经 React key 重建）
  const [htmlReloadKey, setHtmlReloadKey] = useState(0);
  // 标签页右键菜单（设计 2026-12-25 §5.3）：记被右击的 tab，不改激活 tab
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; filePath: string } | null>(null);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);

  // 标签页栏溢出滚动（设计 2026-12-25 §5.2 / §5.14）：无 tab 且无占位时渲染空态行，无滚动容器
  const isEmptyEditor = tabs.length === 0 && pendingFileNotice === null;
  const [scrollState, setScrollState] = useState<TabScrollState>({
    overflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  });
  const tabScrollRef = useRef<HTMLDivElement>(null);

  const refreshScrollState = useCallback(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    setScrollState(computeTabScrollState(el));
  }, []);

  // 溢出状态重算：ResizeObserver（容器 / 内容尺寸变化）+ tab 数 / 活动 tab 变化；
  // isEmptyEditor 也进依赖——空态 ↔ 仅占位态 / 有 tab 态切换时滚动容器会挂载 / 卸载
  useEffect(() => {
    refreshScrollState();
    const el = tabScrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => refreshScrollState());
    observer.observe(el);
    return () => observer.disconnect();
  }, [tabs.length, activeTab, isEmptyEditor, refreshScrollState]);

  // 滚轮转横向：原生监听（{ passive: false }）；React onWheel 是被动监听，无法 preventDefault
  useEffect(() => {
    const el = tabScrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isEmptyEditor]);

  // 活动 tab 自动滚进视野（新开 / 点击切换 / 关闭后回落）
  useEffect(() => {
    tabScrollRef.current
      ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTab, tabs.length]);

  // 箭头点击：左右各滚可视宽度的 80%（平滑）
  const handleScrollStep = useCallback((direction: -1 | 1) => {
    const el = tabScrollRef.current;
    if (!el) return;
    el.scrollBy({
      left: direction * el.clientWidth * TAB_SCROLL_STEP_RATIO,
      behavior: 'smooth',
    });
  }, []);

  // 相对链接 / 文件引用经统一入口打开（设计 2026-12-25 §5.5 / §5.9）
  const handleOpenRelative = useCallback((wsId: string, rel: string) => {
    void openFileAtPath({ workspaceId: wsId, filePath: rel }).then((r) => {
      if (r.kind === 'failed') alert(`打开失败：${r.message}`);
    });
  }, []);

  // Ctrl/Cmd+S 保存当前 tab 内容到磁盘
  // 保存守卫（设计 2026-12-25 §5.11）：图片 tab 不写盘（content 恒空串）；
  // HTML 预览态保存成功后重载 iframe（预览读磁盘版本）
  const handleSave = useCallback(
    async (filePath: string) => {
      if (!workspace) return;
      const tab = tabs.find((t) => t.filePath === filePath);
      if (!tab || tab.previewKind === 'image') return;
      await ipc.file.write(workspace.id, filePath, tab.content);
      markSaved(filePath);
      if (tab.previewKind === 'html' && tab.view === 'preview') {
        setHtmlReloadKey((k) => k + 1);
      }
    },
    [workspace, tabs, markSaved],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        if (activeTab) void handleSave(activeTab);
      }
    },
    [activeTab, handleSave],
  );

  // tab 自身键盘激活：Enter/Space 与 onClick 等价（外层已 div role=tab，不可自然得 button 的 Enter 语义）
  const handleTabKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>, filePath: string) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setActive(filePath);
      }
    },
    [setActive],
  );

  // 「关闭所有」：有未保存修改先弹确认，无 dirty 直接清空当前分片
  const requestCloseAll = (): void => {
    if (tabs.some((t) => t.dirty)) {
      setConfirmCloseAll(true);
    } else {
      closeAllTabs();
    }
  };

  // 无 tab 且无不可预览占位时显示空状态（v2.2：顶部补恢复按钮行，收起时侧边栏入口不丢失）
  if (isEmptyEditor) {
    return (
      <div className="flex flex-1 flex-col min-w-0">
        <div className="flex h-[30px] shrink-0 items-center border-b border-subtle bg-surface-1 px-1.5">
          <SidebarRestoreButton />
        </div>
        <div className="flex flex-1 items-center justify-center">
          <EmptyState icon={File} title="双击文件打开编辑器" />
        </div>
      </div>
    );
  }

  return (
    // min-w-0：flex 祖先链宽度约束——缺它时 shrink-0 tab 的 min-content 宽会沿祖先上传，
    // .editor-tab-scroll 被撑到同宽（scrollWidth === clientWidth）导致永不判溢出（验收 D1）
    <div className="flex-1 flex flex-col min-w-0" onKeyDown={handleKeyDown}>
      {/* Tab 栏：恢复按钮不参与滚动；左右箭头仅溢出时出现；tab 装在独立横向滚动容器内 */}
      <div className="flex items-center min-w-0 bg-surface-1 border-b border-subtle">
        {/* 收起时恢复按钮停靠 tab 行首位（参与 flex 布局，tab 右移不遮挡，spec D3） */}
        <SidebarRestoreButton />
        {scrollState.overflow && (
          <button
            type="button"
            data-testid="tab-scroll-left"
            aria-label="向左滚动标签页"
            disabled={!scrollState.canScrollLeft}
            onClick={() => handleScrollStep(-1)}
            className="flex w-7 shrink-0 self-stretch items-center justify-center transition-colors text-secondary hover:bg-surface-3 hover:text-primary disabled:text-disabled disabled:hover:bg-transparent disabled:hover:text-disabled border-r border-subtle"
          >
            <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <div
          ref={tabScrollRef}
          role="tablist"
          data-testid="editor-tab-scroll"
          className="editor-tab-scroll flex min-w-0 flex-1 items-center overflow-x-auto"
          onScroll={refreshScrollState}
        >
          {tabs.map((tab) => {
            const tabName = tab.filePath.split('/').pop() ?? '';
            const isActive = tab.filePath === activeTab;
            return (
              // 外层 div + role=tab：避免嵌套 button（HTML 非法）；tabIndex 0 + onKeyDown Enter/Space 保持键盘可激活
              <div
                key={tab.filePath}
                role="tab"
                tabIndex={0}
                aria-selected={isActive}
                onClick={() => setActive(tab.filePath)}
                onKeyDown={(e) => handleTabKeyDown(e, tab.filePath)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu({ x: e.clientX, y: e.clientY, filePath: tab.filePath });
                }}
                className={cn(
                  'px-3 py-1.5 text-sm border-r border-subtle flex items-center gap-2 whitespace-nowrap cursor-pointer shrink-0',
                  isActive ? 'bg-surface-2 text-primary' : 'hover:bg-surface-3',
                )}
              >
                {/* dirty 标记（● 文本，非 emoji） */}
                <span>{tab.dirty ? '●' : ''}</span>
                <span className="truncate max-w-[150px]">{tabName}</span>
                <button
                  type="button"
                  aria-label={`关闭 ${tabName}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(tab.filePath);
                  }}
                  className="text-tertiary hover:text-primary ml-1"
                >
                  <X size={12} strokeWidth={1.75} aria-hidden />
                </button>
              </div>
            );
          })}
        </div>
        {scrollState.overflow && (
          <button
            type="button"
            data-testid="tab-scroll-right"
            aria-label="向右滚动标签页"
            disabled={!scrollState.canScrollRight}
            onClick={() => handleScrollStep(1)}
            className="flex w-7 shrink-0 self-stretch items-center justify-center transition-colors text-secondary hover:bg-surface-3 hover:text-primary disabled:text-disabled disabled:hover:bg-transparent disabled:hover:text-disabled border-l border-subtle"
          >
            <ChevronRight size={16} strokeWidth={1.75} aria-hidden />
          </button>
        )}
      </div>

      {/* 预览工具栏（设计 2026-12-25 §5.11）：md / html / svg 恒显（含源码态）；
          图片无工具栏、普通文本无工具栏；占位卡显示时隐藏 */}
      {activeTabData?.previewKind &&
        activeTabData.previewKind !== 'image' &&
        workspace &&
        pendingFileNotice === null && (
          <PreviewToolbar
            view={activeTabData.view ?? 'preview'}
            previewKind={activeTabData.previewKind}
            dirty={activeTabData.dirty}
            onViewChange={(v) => setTabView(activeTabData.filePath, v)}
            onReload={() => setHtmlReloadKey((k) => k + 1)}
          />
        )}

      {/* 不可预览占位（④ VS Code 式）：替代 Monaco 主体；tab 栏保持可见可点击返回 */}
      {pendingFileNotice !== null && workspace ? (
        <FilePreviewNotice workspaceId={workspace.id} notice={pendingFileNotice} />
      ) : activeTabData?.previewKind &&
        workspace &&
        !(activeTabData.previewKind !== 'image' && activeTabData.view === 'source') ? (
        /* 预览分发（设计 2026-12-25 §5.10）：md / html / svg / image 按 previewKind 渲染；
           可切视图的预览在源码态回落到 Monaco */
        <PreviewPane
          workspaceId={workspace.id}
          tab={activeTabData}
          reloadKey={htmlReloadKey}
          onOpenFile={handleOpenRelative}
        />
      ) : (
        /* Monaco 编辑器（无占位、非预览主体时渲染） */
        activeTabData &&
        pendingFileNotice === null && (
          <Editor
            height="100%"
            theme={
              themeFallback
                ? resolved === 'dark'
                  ? 'vs-dark'
                  : 'vs'
                : resolved === 'dark'
                  ? 'momo-dark'
                  : 'momo-light'
            }
            beforeMount={(monaco: Monaco) => {
              // v2.1 双主题：编辑器底色对齐 canvas token（bg-canvas 的 hex 值），
              // 注册失败回退内置 vs/vs-dark（catch 防御——spec §12 错误处理）
              try {
                monaco.editor.defineTheme('momo-dark', {
                  base: 'vs-dark',
                  inherit: true,
                  rules: [],
                  colors: {
                    'editor.background': '#08090A',
                    'editor.lineHighlightBackground': '#181A1F',
                    'editorLineNumber.foreground': '#7F828B',
                    'editor.selectionBackground': '#5E6AD255',
                  },
                });
                monaco.editor.defineTheme('momo-light', {
                  base: 'vs',
                  inherit: true,
                  rules: [],
                  colors: {
                    'editor.background': '#FFFFFF',
                    'editor.lineHighlightBackground': '#F1F1F3',
                    'editorLineNumber.foreground': '#82858F',
                    'editor.selectionBackground': '#5E6AD230',
                  },
                });
              } catch {
                // 注册失败回退：theme prop 兜底用内置主题
                setThemeFallback(true);
              }
            }}
            language={detectLanguage(activeTabData.filePath)}
            value={activeTabData.content}
            onChange={(value) => {
              if (value !== undefined && activeTab) {
                updateContent(activeTab, value);
              }
            }}
            options={{
              fontSize: 14,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              automaticLayout: true,
            }}
          />
        )
      )}

      {/* 标签页右键菜单：作用对象 = 被右击的 tab */}
      {tabMenu && (
        <TabContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          onClose={() => setTabMenu(null)}
          onCloseTab={() => closeTab(tabMenu.filePath)}
          onCloseAll={requestCloseAll}
        />
      )}

      {/* 关闭所有 + 未保存确认：onConfirm 先于 onClose 执行（closeAllTabs 直接传） */}
      {confirmCloseAll && (
        <ConfirmDialog
          title="关闭所有标签页"
          message={`有 ${tabs.filter((t) => t.dirty).length} 个文件有未保存的修改，关闭后将丢失。`}
          confirmLabel="全部关闭"
          onConfirm={closeAllTabs}
          onClose={() => setConfirmCloseAll(false)}
        />
      )}
    </div>
  );
}

// 根据扩展名映射 Monaco 语言 ID（目标 id 须在 monaco-setup.ts 的 PRELOAD_LANG_IDS
// 预载集内，否则首开有无色窗口——2026-10-23 高亮缺失教训）
function detectLanguage(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase();
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    md: 'markdown',
    py: 'python',
    go: 'go',
    rs: 'rust',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'html',
    htm: 'html',
    vue: 'html',
    yaml: 'yaml',
    yml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    java: 'java',
    rb: 'ruby',
    php: 'php',
    swift: 'swift',
    kt: 'kotlin',
    kts: 'kotlin',
    xml: 'xml',
    // SVG 源码按 XML 高亮（设计 2026-12-25 §5.4；xml 在 PRELOAD_LANG_IDS 内）
    svg: 'xml',
    sql: 'sql',
  };
  return map[ext ?? ''] ?? 'plaintext';
}
