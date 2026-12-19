// renderer/src/components/im/ModelCascadePopover.tsx
//
// 两级联动的模型选择浮层（spec 2026-12-15-member-session-model-override-design §9.4，定值见 §10）。
// 取舍一句话：「左栏供应商、右栏是鼠标划过的供应商的模型——划过即切换，不点击进入、不返回」。
//
//   - 经 portal 挂到 body（成员面板带滚动，浮层不能被它裁剪），锚在被点的控件上：
//     align="left" 左缘对齐（头部芯片），align="right" 右缘对齐、整体向左展开（成员行贴近窗口右缘）；
//     对应 §10 的 top-full mt-1 left-0 / right-0——portal 之后是 fixed 坐标，换算在 computeCascadePosition
//   - 刚打开时右栏默认展开当前生效模型所在的供应商（current 为空、或其供应商不在列表 → 第一个）
//   - 划过延迟：进入约 100ms 切换、离开约 150ms「关闭」（回到默认供应商）。离开**供应商行**时立即取消
//     还没到点的切换——斜着移向右栏时途经的行不会把右栏换掉（不来回闪）；只有离开**两级区域**才起
//     关闭计时，150ms 内回到右栏即取消
//   - 键盘：↑↓ 选供应商（右栏随之切换）、→ 或 Enter 进入模型列表、Enter 选择、← 回供应商、Esc 关闭；
//     点击供应商同样立即切换右栏（不被延迟吞掉）
//   - 数据：供应商取 useProviderStore（打开时无条件后台刷新——选择类界面的数据源必须是新鲜的），
//     模型经 ipc.provider.listModels 现拉、一次打开内按供应商缓存（失败不缓存，重新划到会重试）；
//     只列已启用的对话模型（filterChatModels，与 ProviderModelPicker 同一过滤），多模态取 effectiveVision
//   - 纯展示件：选完 / 恢复默认后自行 onClose；写库、提示行与同步弹窗由调用方负责
//
// 任何时刻右栏的内容都按「当前展示的供应商」取——切换的同一帧旧供应商的模型即消失，
// 不会出现「左栏已高亮 B、右栏还是 A 的模型」的可点窗口。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, Eye, RotateCcw } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { useProviderStore } from '../../stores/provider.store';
import { filterChatModels } from '../../lib/model-kind';
import { cn } from '../../lib/cn';
import type { ModelRefLike } from '../../lib/session-model-label';
import type { ProviderModel } from '../../ipc/types';

export interface ModelCascadePopoverProps {
  /** 定位锚（被点的控件） */
  anchorEl: HTMLElement;
  /** left = 左缘对齐锚；right = 右缘对齐锚、整体向左展开 */
  align: 'left' | 'right';
  /** 当前生效的模型（打勾 + 默认展开它的供应商）；null = 没有模型 */
  current: ModelRefLike | null;
  /** 例「恢复默认（跟随配置 glm-4.7）」 */
  resetLabel: string;
  /** 未切换时置灰 */
  resetDisabled: boolean;
  onSelect: (model: ModelRefLike) => void;
  /** 不传 = 不渲染「恢复默认」行 */
  onReset?: () => void;
  onClose: () => void;
}

/** 划过切换延迟（毫秒）：进入约 100ms 切换（设计 §9.4 / §10「交互」） */
export const HOVER_SWITCH_MS = 100;
/** 离开关闭延迟（毫秒）：离开两级区域约 150ms 回到默认供应商 */
export const HOVER_CLOSE_MS = 150;
/** 浮层宽度（设计 §10「浮层」：宽 352px） */
export const POPOVER_WIDTH = 352;
/** 与视口边缘的最小间距 */
const VIEWPORT_MARGIN = 8;
/** 与锚的垂直间距（§10「top-full mt-1」） */
const ANCHOR_GAP = 4;
/** 还没有模型列表时的占位（引用稳定——它进键盘 / 焦点效应的依赖） */
const NO_MODELS: ProviderModel[] = [];

interface AnchorBox {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

interface Placement {
  left: number;
  top: number;
}

/**
 * 浮层落点：默认在锚的下方（锚底 + 4px），按 align 左 / 右缘对齐锚并钳在视口内；
 * 下方放不下且上方放得下 → 上翻到锚的上方；上下都放不下 → 贴视口底。
 */
export function computeCascadePosition(
  anchor: AnchorBox,
  align: 'left' | 'right',
  panelHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): Placement {
  const rawLeft = align === 'left' ? anchor.left : anchor.right - POPOVER_WIDTH;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - POPOVER_WIDTH - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft);
  let top = anchor.bottom + ANCHOR_GAP;
  if (panelHeight > viewportHeight - VIEWPORT_MARGIN - top) {
    const above = anchor.top - ANCHOR_GAP - panelHeight;
    top =
      above >= VIEWPORT_MARGIN
        ? above
        : Math.max(VIEWPORT_MARGIN, viewportHeight - VIEWPORT_MARGIN - panelHeight);
  }
  return { left, top };
}

/** 某个供应商的模型列表状态（右栏按「当前展示的供应商」取） */
interface ModelEntry {
  status: 'loading' | 'ready' | 'error';
  models: ProviderModel[];
  error?: string;
}

/** 键盘高亮所在：供应商栏（= 当前展示的供应商）/ 模型栏的第 index 行；null = 还没用过键盘 */
type KeyboardFocus = { pane: 'provider' } | { pane: 'model'; index: number } | null;

function clampIndex(index: number, length: number): number {
  return Math.min(Math.max(index, 0), length - 1);
}

/** 右栏默认展开的供应商：鼠标 / 键盘选的 → 当前模型的供应商 → 第一个 */
function pickShownProviderId(
  providers: readonly { id: string }[],
  hoverProviderId: string | null,
  current: ModelRefLike | null,
): string | null {
  if (hoverProviderId !== null && providers.some((p) => p.id === hoverProviderId)) return hoverProviderId;
  if (current !== null && providers.some((p) => p.id === current.providerId)) return current.providerId;
  return providers[0]?.id ?? null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ModelCascadePopover({
  anchorEl,
  align,
  current,
  resetLabel,
  resetDisabled,
  onSelect,
  onReset,
  onClose,
}: ModelCascadePopoverProps) {
  const providers = useProviderStore((s) => s.providers);
  const providersLoading = useProviderStore((s) => s.loading);
  const loadProviders = useProviderStore((s) => s.loadProviders);
  const [providersFailed, setProvidersFailed] = useState(false);
  const [entries, setEntries] = useState<Record<string, ModelEntry>>({});
  /** 鼠标 / 键盘 / 点击选定的供应商；null = 回到默认（当前模型的供应商） */
  const [hoverProviderId, setHoverProviderId] = useState<string | null>(null);
  const [focus, setFocus] = useState<KeyboardFocus>(null);
  const [pos, setPos] = useState<Placement>({ left: 0, top: 0 });

  const rootRef = useRef<HTMLDivElement>(null);
  const providerRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const modelRowRefs = useRef<Array<HTMLDivElement | null>>([]);
  /** 已拉到的供应商（一次打开内缓存） */
  const readyRef = useRef(new Set<string>());
  /** 在途的请求（按供应商去重） */
  const pendingRef = useRef(new Set<string>());
  const enterTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);

  const shownId = pickShownProviderId(providers, hoverProviderId, current);
  const shownIndex = shownId === null ? -1 : providers.findIndex((p) => p.id === shownId);
  // 右栏只按当前展示的供应商取：还没发请求的供应商先按「加载中」渲染，旧供应商的模型不残留
  const entry: ModelEntry | null =
    shownId === null ? null : (entries[shownId] ?? { status: 'loading', models: [] });
  const chatModels = entry?.models ?? NO_MODELS;
  const hasChatModels = entry !== null && entry.status === 'ready' && chatModels.length > 0;

  // 供应商：先渲染 store 里的缓存，打开时无条件后台刷新一次（失败只在本浮层里报，不抛）
  useEffect(() => {
    let cancelled = false;
    loadProviders().catch(() => {
      if (!cancelled) setProvidersFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [loadProviders]);

  // 模型：按当前展示的供应商现拉；已就绪 / 在途的不重发；失败不缓存（重新划到会重试）
  useEffect(() => {
    if (shownId === null || readyRef.current.has(shownId) || pendingRef.current.has(shownId)) return;
    const id = shownId;
    pendingRef.current.add(id);
    setEntries((prev) => ({ ...prev, [id]: { status: 'loading', models: [] } }));
    ipc.provider
      .listModels(id)
      .then((list) => {
        // 只列已启用的对话模型（与 ProviderModelPicker 同一过滤）
        readyRef.current.add(id);
        setEntries((prev) => ({
          ...prev,
          [id]: { status: 'ready', models: filterChatModels(list.filter((m) => m.enabled)) },
        }));
      })
      .catch((err: unknown) => {
        setEntries((prev) => ({ ...prev, [id]: { status: 'error', models: [], error: errorText(err) } }));
      })
      .finally(() => {
        pendingRef.current.delete(id);
      });
  }, [shownId]);

  // 定位：mount 时、浮层自身尺寸变化、窗口缩放 / 任意容器滚动时重算（成员面板会滚）
  const reposition = useCallback(() => {
    const el = rootRef.current;
    if (el === null) return;
    const next = computeCascadePosition(
      anchorEl.getBoundingClientRect(),
      align,
      el.getBoundingClientRect().height,
      window.innerWidth,
      window.innerHeight,
    );
    setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
  }, [anchorEl, align]);
  useLayoutEffect(() => {
    reposition();
    const el = rootRef.current;
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => reposition());
    if (el !== null && observer !== null) observer.observe(el);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [reposition]);

  /** 打开前持有焦点的元素（触发件）：浮层关闭时把焦点还给它 */
  const returnFocusRef = useRef<HTMLElement | null>(null);

  // 打开即把焦点移进浮层——键盘 ↓ / → / Enter / Esc 直接可用；关闭（选完 / Esc / 点遮罩 / 触发件消失）时
  // 把焦点还给触发件。两种情况不还、焦点留在原处：触发件在关闭前已经不在文档里（如切走了会话）；
  // 关闭前焦点已经去了浮层外的别处——如 ⌘N 打开的会话发起器刚聚焦了搜索框，浮层随后才收起，
  // 这时再还就是把别的界面刚拿到的焦点抢回芯片。只在焦点还在浮层里、或落在 body 上（浮层卸载后
  // 浏览器把焦点丢回 body）时才还
  useEffect(() => {
    const active = document.activeElement;
    returnFocusRef.current = active instanceof HTMLElement ? active : null;
    const root = rootRef.current;
    root?.focus({ preventScroll: true });
    return () => {
      const trigger = returnFocusRef.current;
      if (trigger === null || !trigger.isConnected) return;
      const now = document.activeElement;
      const focusElsewhere = now !== null && now !== document.body && !(root !== null && root.contains(now));
      if (focusElsewhere) return;
      trigger.focus({ preventScroll: true });
    };
  }, []);

  // 键盘高亮跟随：把真实焦点移到对应的行
  useEffect(() => {
    if (focus === null) return;
    const el =
      focus.pane === 'provider'
        ? providerRowRefs.current[shownIndex]
        : modelRowRefs.current[focus.index];
    el?.focus();
  }, [focus, shownIndex, chatModels]);

  const clearEnterTimer = useCallback(() => {
    if (enterTimer.current !== null) {
      window.clearTimeout(enterTimer.current);
      enterTimer.current = null;
    }
  }, []);
  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearEnterTimer();
      clearCloseTimer();
    },
    [clearEnterTimer, clearCloseTimer],
  );

  const showNow = useCallback(
    (providerId: string): void => {
      clearEnterTimer();
      clearCloseTimer();
      setFocus(null);
      setHoverProviderId(providerId);
    },
    [clearEnterTimer, clearCloseTimer],
  );

  const selectModel = useCallback(
    (model: ProviderModel): void => {
      if (shownId === null) return;
      onSelect({ providerId: shownId, modelName: model.modelId });
      onClose();
    },
    [onSelect, onClose, shownId],
  );

  /** 键盘 ↓ / ↑：从当前展示的供应商出发移到第 index 个，右栏随之切换 */
  const showProviderAt = useCallback(
    (index: number): void => {
      const target = providers[index];
      if (target === undefined) return;
      clearEnterTimer();
      clearCloseTimer();
      setHoverProviderId(target.id);
      setFocus({ pane: 'provider' });
    },
    [providers, clearEnterTimer, clearCloseTimer],
  );

  /** → / 供应商栏里的 Enter：进入右栏首个模型（没有可用模型时不进） */
  const enterModels = useCallback((): void => {
    if (!hasChatModels) return;
    setFocus({ pane: 'model', index: 0 });
  }, [hasChatModels]);

  // 键盘监听挂在 window：被键盘高亮的行随供应商切换卸载后，焦点会落回 body——
  // 只要焦点还在浮层里（或落在 body 上）方向键就归浮层；别处有输入焦点时不抢
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      // 输入法组字中的按键不是给浮层的（同 SessionLauncher）
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        // Esc 归浮层（同 SessionLauncher）：preventDefault + stopPropagation——不再往更外层
        //（document 等）的 Esc 监听器传。本监听在 window 冒泡阶段：stopPropagation 拦不住同在
        // window 上的其它监听器（同一目标上的监听器各自照常触发，与注册先后无关），那些监听器
        // 得自己看浮层开没开
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      const root = rootRef.current;
      const active = document.activeElement;
      if (
        root === null ||
        !(root.contains(active) || active === null || active === document.body)
      ) {
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (providers.length === 0) return;
        const delta = e.key === 'ArrowDown' ? 1 : -1;
        if (focus !== null && focus.pane === 'model') {
          setFocus({ pane: 'model', index: clampIndex(focus.index + delta, chatModels.length) });
        } else {
          showProviderAt(clampIndex(shownIndex + delta, providers.length));
        }
        return;
      }
      if (e.key === 'ArrowRight') {
        if (focus !== null && focus.pane === 'model') return;
        e.preventDefault();
        enterModels();
        return;
      }
      if (e.key === 'ArrowLeft') {
        if (focus === null || focus.pane !== 'model') return;
        e.preventDefault();
        setFocus({ pane: 'provider' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (focus !== null && focus.pane === 'model') {
          const target = chatModels[focus.index];
          if (target !== undefined) selectModel(target);
          return;
        }
        enterModels();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [providers.length, focus, chatModels, shownIndex, showProviderAt, enterModels, selectModel, onClose]);

  const handleProviderEnter = (providerId: string): void => {
    // 进入一行：鼠标接管——清掉键盘高亮（否则右栏换成别的供应商后，回车会选中新列表里同下标的行）；
    // 约 100ms 后切换右栏
    clearCloseTimer();
    clearEnterTimer();
    setFocus(null);
    enterTimer.current = window.setTimeout(() => {
      enterTimer.current = null;
      setHoverProviderId(providerId);
    }, HOVER_SWITCH_MS);
  };
  const handleProviderLeave = (): void => {
    // 离开一行立刻取消还没到点的切换——斜着移向右栏时途经的行不换右栏
    clearEnterTimer();
  };
  const handlePanesLeave = (): void => {
    clearEnterTimer();
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setHoverProviderId(null);
    }, HOVER_CLOSE_MS);
  };

  const header = (
    <div
      data-testid="model-cascade-header"
      className="flex items-center justify-between gap-2 px-3 pt-2 pb-0.5 text-xs leading-[18px] text-tertiary"
    >
      <span>本会话模型</span>
      <span className="text-[11px]">下一轮生效</span>
    </div>
  );

  const leftPane =
    providers.length > 0 ? (
      providers.map((p, index) => {
        const isActive = p.id === shownId;
        return (
          <div
            key={p.id}
            ref={(el) => {
              providerRowRefs.current[index] = el;
            }}
            role="option"
            aria-selected={isActive}
            tabIndex={-1}
            data-testid={`model-provider-${p.id}`}
            className={cn(
              'flex items-center gap-1 py-1 pl-3 pr-2 text-[13px] leading-5 whitespace-nowrap text-primary outline-none',
              isActive && 'bg-surface-active',
            )}
            onMouseEnter={() => handleProviderEnter(p.id)}
            onMouseLeave={handleProviderLeave}
            onClick={() => showNow(p.id)}
          >
            <span className="min-w-0 truncate">{p.name}</span>
            <ChevronRight
              size={12}
              strokeWidth={1.75}
              className="ml-auto shrink-0 text-tertiary"
              aria-hidden
            />
          </div>
        );
      })
    ) : (
      <div
        role={providersFailed ? 'alert' : undefined}
        className={cn('px-3 py-1 text-xs leading-5', providersFailed ? 'text-status-error' : 'text-tertiary')}
      >
        {providersFailed ? '供应商列表加载失败' : providersLoading ? '加载中…' : '暂无模型供应商'}
      </div>
    );

  const rightPane =
    entry === null ? null : entry.status === 'loading' ? (
      <div className="px-2.5 py-1 text-xs leading-5 text-tertiary">加载中…</div>
    ) : entry.status === 'error' ? (
      <div role="alert" className="px-2.5 py-1 text-xs leading-5 text-status-error">
        加载模型列表失败：{entry.error}
      </div>
    ) : entry.models.length === 0 ? (
      <div className="px-2.5 py-1 text-xs leading-5 text-tertiary">该供应商暂无可用的对话模型</div>
    ) : (
      entry.models.map((m, index) => {
        const isSelected = current !== null && current.providerId === shownId && current.modelName === m.modelId;
        const isKeyboardFocus = focus !== null && focus.pane === 'model' && focus.index === index;
        return (
          <div
            key={m.modelId}
            ref={(el) => {
              modelRowRefs.current[index] = el;
            }}
            role="option"
            aria-selected={isSelected}
            tabIndex={-1}
            data-testid={`model-option-${m.modelId}`}
            className={cn(
              'flex items-center gap-1.5 px-2.5 py-1 text-[13px] leading-5 whitespace-nowrap text-primary outline-none',
              // 选中的行恒为强调底（鼠标悬停不变色——预览里 .sel 盖过 .hover）；其余行悬停 / 键盘停驻 surface-2
              isSelected ? 'bg-surface-active' : isKeyboardFocus ? 'bg-surface-2' : 'hover:bg-surface-2',
            )}
            onMouseEnter={() => setFocus(null)}
            onClick={() => selectModel(m)}
          >
            <span className="min-w-0 truncate">{m.modelId}</span>
            {m.effectiveVision && (
              <span
                title="支持图片输入"
                className="ml-auto inline-flex shrink-0 items-center gap-[3px] text-[11px] leading-4 text-tertiary"
              >
                <Eye size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
                多模态
              </span>
            )}
            {isSelected && (
              <Check
                size={14}
                strokeWidth={1.75}
                className={cn(
                  'shrink-0 text-accent-600 dark:text-accent-300',
                  // 预览：多模态标记已占 ml-auto，其后的对勾改为 8px 间距
                  m.effectiveVision ? 'ml-2' : 'ml-auto',
                )}
                aria-hidden
              />
            )}
          </div>
        );
      })
    );

  return createPortal(
    <>
      {/* 透明点击外部遮罩（z-40，不盖暗色背景） */}
      <div
        data-testid="model-cascade-backdrop"
        className="fixed inset-0 z-40"
        onClick={onClose}
        aria-hidden
      />
      <div
        ref={rootRef}
        role="dialog"
        aria-label="本会话模型"
        tabIndex={-1}
        data-testid="model-cascade-popover"
        data-align={align}
        style={{ left: pos.left, top: pos.top }}
        className="fixed z-50 w-[352px] rounded-lg border border-subtle bg-surface-1 shadow-lg outline-none"
      >
        {header}
        <div
          data-testid="model-cascade-panes"
          className="flex items-stretch"
          onMouseEnter={clearCloseTimer}
          onMouseLeave={handlePanesLeave}
        >
          <div
            role="listbox"
            aria-label="模型供应商"
            className="max-h-[320px] w-[136px] shrink-0 overflow-y-auto border-r border-subtle py-0.5"
          >
            {leftPane}
          </div>
          <div
            role="listbox"
            aria-label="模型"
            className="max-h-[320px] min-w-0 flex-1 overflow-y-auto py-0.5"
          >
            {rightPane}
          </div>
        </div>
        {onReset !== undefined && (
          <div className="mt-1 border-t border-subtle pb-1">
            <button
              type="button"
              data-testid="model-cascade-reset"
              disabled={resetDisabled}
              onClick={() => {
                onReset();
                onClose();
              }}
              className={cn(
                'mt-0.5 flex w-full items-center gap-1.5 px-3 py-1 text-left text-xs leading-5',
                resetDisabled
                  ? 'cursor-not-allowed text-disabled'
                  : 'text-secondary hover:bg-surface-2 hover:text-primary',
              )}
            >
              <RotateCcw size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{resetLabel}</span>
            </button>
          </div>
        )}
      </div>
    </>,
    document.body,
  );
}
