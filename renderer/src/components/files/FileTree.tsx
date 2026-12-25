// renderer/src/components/files/FileTree.tsx
// 文件树入口组件：顶部工具条（刷新 / 全部折叠 / 新建）+ 从根目录 '.' 开始递归渲染。
// 工具栏新建按钮的落点跟随 selectedDir；切回 files 视图时刷新已缓存目录。
// 点击空白区选中根目录；右键空白区弹出根级操作菜单（VS Code 风格）。
import { useState, useEffect, useRef } from 'react';
import { RefreshCw, FilePlus, FolderPlus, Loader2, Search, X } from 'lucide-react';
import { FileTreeView } from './FileTreeView';
import { FileContextMenu } from './FileContextMenu';
import { PromptDialog } from '../common/PromptDialog';
import { useFileStore } from '../../stores/file.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useUiStore } from '../../stores/ui.store';
import { ipc } from '../../ipc/client';
import { ipcErrorMessage } from '../../lib/ipc-error';
import type { FileSearchOptions, SearchHit } from '../../ipc/types';
import { FileTypeIcon, FolderTypeIcon } from './file-icon';

/** 搜索防抖间隔（毫秒） */
const SEARCH_DEBOUNCE_MS = 200;

interface Props {
  // 选中文件时触发的外部回调（全路径相对 workspace 根）
  onSelectFile: (filePath: string) => void;
}

export function FileTree({ onSelectFile }: Props) {
  const collapseAll = useFileStore((s) => s.collapseAll);
  const refreshDir = useFileStore((s) => s.refreshDir);
  const initWorkspace = useFileStore((s) => s.initWorkspace);
  const workspace = useWorkspaceStore((s) => s.getActive());
  const activeView = useUiStore((s) => s.activeView);
  const selectedDir = useFileStore((s) => s.selectedDir);
  const [creating, setCreating] = useState<'file' | 'dir' | null>(null);
  // 空白区右键菜单位置
  const [emptyMenu, setEmptyMenu] = useState<{ x: number; y: number } | null>(null);

  // 搜索态（瞬态本地态，不进 store；spec §5.3 + 2026-12-13 §4.5.2）
  const [query, setQuery] = useState('');
  // 点击目录钻入时记录的目录前缀（不含尾斜杠，R4）；用户退格删掉 `${drilledDir}/` 时自动清空
  const [drilledDir, setDrilledDir] = useState<string | null>(null);
  const [results, setResults] = useState<SearchHit[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  // 主进程遍历预算提前结束（2026-11-11 方案 C）：结果可能不完整
  const [truncated, setTruncated] = useState(false);
  // 首次文件索引冷启动构建中（spec §4.2.4）：显示非阻塞提示并监听 file:indexReady 自动补刷
  const [indexing, setIndexing] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [indexReadyTick, setIndexReadyTick] = useState(0);
  const prevIndexReadyTickRef = useRef(0);
  const workspaceId = workspace?.id;
  // 竞态守卫：响应返回时序号不匹配则丢弃（旧响应不覆盖新结果）
  const seqRef = useRef(0);
  // 与急切订阅 file:indexReady 配对：同步跟踪在途搜索与索引态，封堵冷启动竞态窗口
  const searchInFlightRef = useRef(false);
  const indexingRef = useRef(false);
  const prevSearchWorkspaceIdRef = useRef<string | undefined>(workspaceId);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeDrilledDir =
    drilledDir !== null && query.startsWith(`${drilledDir}/`) ? drilledDir : null;
  const searching = query.trim() !== '';

  // spec §6：切 workspace 时清空搜索（组件常驻不卸载，需显式复位）
  useEffect(() => {
    searchInFlightRef.current = false;
    indexingRef.current = false;
    setQuery('');
    setDrilledDir(null);
    setResults([]);
    setTotalMatched(0);
    setTruncated(false);
    setIndexing(false);
    setSearchError(null);
  }, [workspaceId]);

  // 防抖 200ms 调 IPC；trim 后为空直接清空恢复树（不发 IPC）；
  // 钻入目录后自动拆分 { dirPrefix, channel: 'fileTree' } 与目录内剩余查询词；
  // 收到同空间 file:indexReady 时立即静默重查一次补齐结果。
  useEffect(() => {
    const isIndexRefresh = indexReadyTick !== prevIndexReadyTickRef.current;
    prevIndexReadyTickRef.current = indexReadyTick;
    const workspaceChanged = prevSearchWorkspaceIdRef.current !== workspaceId;
    prevSearchWorkspaceIdRef.current = workspaceId;
    const trimmed = query.trim();
    if (workspaceChanged || !workspaceId || trimmed === '') {
      seqRef.current++;
      searchInFlightRef.current = false;
      indexingRef.current = false;
      setResults([]);
      setTotalMatched(0);
      setTruncated(false);
      setIndexing(false);
      setSearchError(null);
      return;
    }

    const searchQuery =
      activeDrilledDir !== null ? query.slice(activeDrilledDir.length + 1).trim() : trimmed;
    const opts: FileSearchOptions =
      activeDrilledDir !== null
        ? { dirPrefix: activeDrilledDir, channel: 'fileTree' }
        : { channel: 'fileTree' };

    const runSearch = (): void => {
      const seq = ++seqRef.current;
      searchInFlightRef.current = true;
      ipc.file
        .searchNames(workspaceId, searchQuery, opts)
        .then((res) => {
          if (seqRef.current !== seq) return;
          searchInFlightRef.current = false;
          const nextIndexing = res.indexing === true;
          indexingRef.current = nextIndexing;
          setResults(res.hits);
          setTotalMatched(res.totalMatched ?? res.hits.length);
          setTruncated(res.truncated);
          setIndexing(nextIndexing);
          setSearchError(null);
        })
        .catch((err: unknown) => {
          if (seqRef.current !== seq) return;
          searchInFlightRef.current = false;
          indexingRef.current = false;
          setResults([]);
          setTotalMatched(0);
          setTruncated(false);
          setIndexing(false);
          setSearchError(`搜索失败：${err instanceof Error ? err.message : String(err)}`);
        });
    };

    if (isIndexRefresh || (activeDrilledDir !== null && searchQuery === '')) {
      runSearch();
      return;
    }
    // 进入防抖窗即作废更早在途请求，防旧响应在防抖期间返回覆写结果
    seqRef.current++;
    searchInFlightRef.current = false;
    const timer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, workspaceId, activeDrilledDir, indexReadyTick]);

  // 文件索引冷启动自动补刷（spec §4.2.4 / Review Focus #3）：
  // 搜索激活且工作空间有效即急切订阅，借助同步 ref 覆盖请求在途与 commit 前窗口；严格按 workspaceId 过滤。
  useEffect(() => {
    if (!searching || !workspaceId) return;
    const unsubscribe = ipc.file.onIndexReady?.((e) => {
      if (e.workspaceId !== workspaceId) return;
      if (searchInFlightRef.current || indexingRef.current) {
        setIndexReadyTick((n) => n + 1);
      }
    });
    return () => {
      unsubscribe?.();
      searchInFlightRef.current = false;
      indexingRef.current = false;
    };
  }, [searching, workspaceId]);

  // workspace 切换时加载该 workspace 的展开态（按 workspace 隔离持久化）
  useEffect(() => {
    if (workspace) initWorkspace(workspace.id);
  }, [workspace, initWorkspace]);

  // 切回文件视图时刷新所有已缓存目录（agent/外部/git 可能改动了文件）
  useEffect(() => {
    if (activeView === 'files' && workspace) {
      void useFileStore.getState().refreshAllCached(workspace.id);
    }
  }, [activeView, workspace]);

  // 刷新当前 workspace 根目录：失效缓存后重新拉取
  const handleRefresh = () => {
    if (workspace) {
      void refreshDir(workspace.id, '.');
    }
  };

  const handleCreate = async (name: string) => {
    const type = creating;
    setCreating(null);
    if (!name.trim() || !workspace || !type) return;
    // 根据当前选中目录拼接完整路径
    const targetDir = useFileStore.getState().selectedDir || '.';
    const fullPath = targetDir === '.' ? name.trim() : `${targetDir}/${name.trim()}`;
    try {
      await useFileStore.getState().createPath(workspace.id, fullPath, type);
    } catch (e) {
      alert(`创建失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // 点击空白区（非文件/文件夹按钮）时选中根目录
  const handleEmptyClick = (e: React.MouseEvent) => {
    if (!(e.target as HTMLElement).closest('button')) {
      useFileStore.getState().selectDir('.');
    }
  };

  // 右键空白区时选中根目录并弹出根级操作菜单
  const handleEmptyContextMenu = (e: React.MouseEvent) => {
    if (!(e.target as HTMLElement).closest('button')) {
      e.preventDefault();
      useFileStore.getState().selectDir('.');
      setEmptyMenu({ x: e.clientX, y: e.clientY });
    }
  };

  // 根级 shell 组动作（设计 2026-12-25 §5.1）：路径恒为工作空间根 '.'，文案与顺序同 FileTreeView 行级菜单
  const revealRoot = async () => {
    if (!workspace) return;
    try {
      await ipc.file.revealInFolder(workspace.id, '.');
    } catch (e) {
      alert(`打开所在目录失败：${ipcErrorMessage(e)}`);
    }
  };
  const copyRootPath = async () => {
    if (!workspace) return;
    try {
      await navigator.clipboard.writeText(await ipc.file.absolutePath(workspace.id, '.'));
    } catch (e) {
      alert(`复制路径失败：${ipcErrorMessage(e)}`);
    }
  };

  // tooltip 文案：选中根目录时不显示「（到 .）」，子目录显示「（到 {dir}）」
  const targetLabel = selectedDir && selectedDir !== '.' ? `（到 ${selectedDir}）` : '';
  const remaining = !truncated && totalMatched > results.length ? totalMatched - results.length : 0;

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-1 px-2 py-1 border-b border-subtle bg-surface-1 z-10">
        <button
          type="button"
          onClick={handleRefresh}
          title="刷新"
          className="text-xs text-secondary hover:text-primary px-1"
        >
          <RefreshCw size={14} strokeWidth={1.75} aria-hidden />
        </button>
        <button
          type="button"
          onClick={collapseAll}
          title="全部折叠"
          className="text-xs text-secondary hover:text-primary px-1"
        >
          折叠
        </button>
        <button
          type="button"
          onClick={() => workspace && setCreating('file')}
          disabled={!workspace}
          title={`新建文件${targetLabel}`}
          className="text-xs text-secondary hover:text-primary px-1 disabled:opacity-40"
        >
          <FilePlus size={14} strokeWidth={1.75} aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => workspace && setCreating('dir')}
          disabled={!workspace}
          title={`新建文件夹${targetLabel}`}
          className="text-xs text-secondary hover:text-primary px-1 disabled:opacity-40"
        >
          <FolderPlus size={14} strokeWidth={1.75} aria-hidden />
        </button>
      </div>
      {/* 搜索框（spec §5.3）：query 非空时主体切换为扁平结果列表 */}
      <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-subtle shrink-0">
        <Search size={14} strokeWidth={1.75} className="text-tertiary shrink-0" aria-hidden />
        <input
          ref={searchInputRef}
          value={query}
          onChange={(e) => {
            const val = e.target.value;
            setQuery(val);
            if (drilledDir !== null && !val.startsWith(`${drilledDir}/`)) {
              setDrilledDir(null);
            }
          }}
          placeholder="搜索文件"
          aria-label="搜索文件"
          className="flex-1 min-w-0 bg-transparent text-sm text-primary placeholder:text-tertiary outline-none"
        />
        {query !== '' && (
          <button
            type="button"
            aria-label="清除搜索"
            title="清除搜索"
            onClick={() => {
              setQuery('');
              setDrilledDir(null);
            }}
            className="text-tertiary hover:text-primary shrink-0"
          >
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
      </div>
      {searchError && (
        <div className="px-2 py-1 text-xs text-status-error shrink-0">{searchError}</div>
      )}
      {searching ? (
        <div className="flex-1 overflow-auto px-2 py-1">
          {results.length === 0 && !searchError && !indexing ? (
            <div className="flex items-center justify-center h-full text-tertiary text-sm">
              {truncated ? '未在已扫描范围内找到匹配文件' : '无匹配文件'}
            </div>
          ) : (
            <>
              {/* 保留后端相关度排序（spec 2026-12-13 §4.5.2：移除 sortSearchHits 二次字母重排） */}
              {results.map((hit) => {
                const name = hit.path.slice(hit.path.lastIndexOf('/') + 1);
                const parentDir = hit.path.includes('/')
                  ? hit.path.slice(0, hit.path.lastIndexOf('/'))
                  : '';
                return hit.isDirectory ? (
                  <button
                    key={hit.path}
                    type="button"
                    title={`${hit.path}（点击展开目录内容）`}
                    onClick={() => {
                      const clean = hit.path.replace(/\/+$/, '');
                      if (clean === '') return;
                      setDrilledDir(clean);
                      setQuery(`${clean}/`);
                      searchInputRef.current?.focus();
                    }}
                    className="w-full flex items-center gap-1.5 px-1 py-1 text-sm text-secondary hover:bg-surface-3 text-left"
                  >
                    <FolderTypeIcon name={name} />
                    <span className="truncate">{name}</span>
                    {parentDir !== '' && (
                      <span className="text-tertiary text-xs truncate">{parentDir}</span>
                    )}
                  </button>
                ) : (
                  <button
                    key={hit.path}
                    type="button"
                    title={hit.path}
                    onClick={() => onSelectFile(hit.path)}
                    className="w-full flex items-center gap-1.5 px-1 py-1 text-sm text-secondary hover:bg-surface-3 text-left"
                  >
                    <FileTypeIcon name={name} />
                    <span className="truncate">{name}</span>
                    {parentDir !== '' && (
                      <span className="text-tertiary text-xs truncate">{parentDir}</span>
                    )}
                  </button>
                );
              })}
              {/* 底部状态行（Task 9 已批准预览定值） */}
              {remaining > 0 && (
                <div className="px-3 py-1 text-xs text-tertiary border-t border-subtle">
                  还有 {remaining} 条匹配，继续输入可缩小范围
                </div>
              )}
              {truncated && (
                <div className="px-3 py-1 text-xs text-status-warning border-t border-subtle">
                  扫描已达上限，结果可能不完整——输入更具体的关键词
                </div>
              )}
              {indexing && (
                <div
                  className={`px-3 py-1 text-xs text-tertiary flex items-center gap-1.5${
                    results.length > 0 || remaining > 0 || truncated
                      ? ' border-t border-subtle'
                      : ''
                  }`}
                >
                  <Loader2 size={12} strokeWidth={1.75} className="shrink-0 animate-spin" aria-hidden />
                  <span>正在建立文件索引…</span>
                </div>
              )}
            </>
          )}
        </div>
      ) : (
        <div
          className="flex-1 overflow-auto px-2 py-1"
          onClick={handleEmptyClick}
          onContextMenu={handleEmptyContextMenu}
        >
          <FileTreeView dirPath="." depth={0} onSelectFile={onSelectFile} />
        </div>
      )}
      {emptyMenu && (
        <FileContextMenu
          x={emptyMenu.x}
          y={emptyMenu.y}
          isDirectory={true}
          onNewFile={() => setCreating('file')}
          onNewDir={() => setCreating('dir')}
          onReveal={() => void revealRoot()}
          onCopyPath={() => void copyRootPath()}
          onClose={() => setEmptyMenu(null)}
        />
      )}
      {creating && (
        <PromptDialog
          title={creating === 'file' ? `新文件名${targetLabel}` : `新目录名${targetLabel}`}
          placeholder={creating === 'file' ? '可含子目录，如 src/foo.ts' : '如 docs'}
          onSubmit={handleCreate}
          onClose={() => setCreating(null)}
        />
      )}
    </div>
  );
}
