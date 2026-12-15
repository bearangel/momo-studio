// renderer/src/components/task-board/TaskDetailDrawer.tsx
//
// 任务详情抽屉（看板重构 Task 12，spec §5.1）：
//   - 右侧滑入壳：portal 到 body + fixed right bg-surface-1 border-l shadow，
//     transform 进场动画（GPU 合成；面板自身 transform 不影响遮罩——遮罩是兄弟层；
//     transition 只作用于 transform，宽度变化不参与动画）
//   - 遮罩 bg-backdrop 点击关 + ESC 关（capture 阶段拦截，与 ui/Dialog 同款——
//     不与宿主视图其余 ESC 监听双触发）
//   - ESC 让位：抽屉内嵌弹窗（EditTaskDialog 等 Dialog 原子件，同为 capture +
//     stopImmediatePropagation 但注册晚于抽屉）打开时，抽屉先见到事件的监听器
//     主动放行——否则编辑中 ESC 会连抽屉一起关掉，未保存内容全没
//   - 内容：TaskDetailPanel 函数体包壳复用（{taskId, onClose} 透传 + width=当前显示宽度，
//     面板按宽度切单列 / 双栏）；主区互斥渲染退役（Task 12 起看板常驻，抽屉叠加）
//   - 宽度可拖（任务看板 UI 2026-12-15，spec §5.1–§5.3）：宽度存 ui.store.taskDetailWidth
//     （全局持久化，提交时钳 [480,1200]）。左缘手柄拖拽期间只更新本地 previewWidth（不写 store），
//     松手时一次提交；双击手柄重置 640。
//     · 渲染期视口钳制 clampToViewport：按视口 80% 封顶、下限保底 480，存储值与拖拽预览
//       同受此钳制（R-P10，所见即所得——不会「拖时双栏、松手回落」）；它只决定「此刻显示
//       多宽」，绝不写回 store（launcherHeight 同款纪律：缩窗不裁内容、回大屏自动恢复）
//     · 拖拽交互照 Sidebar.tsx（pointer capture + window 级 move/up/cancel + 本地预览）；
//       提交条件照 SessionLauncher.tsx——只有看得见的变化才落库（R-P9）：视口钳制态下
//       轻点手柄，不会把被压窄的显示宽度固化成存储偏好
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/cn';
import {
  TASK_DETAIL_VIEWPORT_RATIO,
  TASK_DETAIL_WIDTH_MAX,
  TASK_DETAIL_WIDTH_MIN,
  useUiStore,
} from '../../stores/ui.store';
import { TaskDetailPanel } from './TaskDetailPanel';

interface TaskDetailDrawerProps {
  taskId: string;
  onClose: () => void;
}

/** 拖拽值钳制到 [MIN, MAX] 并四舍五入——预览与提交同口径（ui.store 提交时还会再钳一次） */
const clampDragWidth = (w: number): number =>
  Math.min(TASK_DETAIL_WIDTH_MAX, Math.max(TASK_DETAIL_WIDTH_MIN, Math.round(w)));

/**
 * 渲染期视口钳制（spec 2026-12-15 §5.1）：按视口 80% 封顶（向下取整到整像素）、下限保底 MIN。
 * 只作用于「此刻显示的宽度」——存储值与拖拽预览同受此钳制（R-P10），不写回 store。
 */
const clampToViewport = (w: number, viewportWidth: number): number =>
  Math.max(
    TASK_DETAIL_WIDTH_MIN,
    Math.min(w, Math.floor(viewportWidth * TASK_DETAIL_VIEWPORT_RATIO)),
  );

export function TaskDetailDrawer({ taskId, onClose }: TaskDetailDrawerProps) {
  const drawerRef = useRef<HTMLElement>(null);
  // 进场动画：mount 后下一帧从 translate-x-full 滑到 0
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setEntered(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // 抽屉自身也是 role=dialog——只让位给「非自身」的弹窗（EditTaskDialog 等）
      const nestedDialogOpen = Array.from(document.querySelectorAll('[role="dialog"]')).some(
        (el) => el !== drawerRef.current,
      );
      if (nestedDialogOpen) return;
      // capture 阶段最先执行，阻断同窗口其余 Esc 监听（ui/Dialog 同款语义）
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [onClose]);

  // 宽度：存储值（ui.store，全局持久化）→ 视口钳制；拖拽中换成本地预览值（同样过视口钳制）
  const stored = useUiStore((s) => s.taskDetailWidth);
  const setTaskDetailWidth = useUiStore((s) => s.setTaskDetailWidth);
  const resetTaskDetailWidth = useUiStore((s) => s.resetTaskDetailWidth);
  // 视口宽度的 React 态：窗口尺寸变化不会自己触发渲染，resize 监听更新它来重算钳制
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // 拖拽本地预览：null = 非拖拽。拖拽期间不写 store（避免每帧 setState + localStorage）
  const [previewWidth, setPreviewWidth] = useState<number | null>(null);
  const dragging = previewWidth !== null;

  const effectiveWidth = clampToViewport(previewWidth ?? stored, viewportWidth);

  useEffect(() => {
    const syncViewport = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', syncViewport, { passive: true });
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  // 手势上下文：起点 clientX / 起点显示宽度（= 按下时的 effectiveWidth——手柄就在这个宽度
  // 的左缘上，起点若取存储值，视口钳制态下按住不动宽度会跳变）；lastX 记录最新位置供 up 时提交
  const dragStart = useRef<{ x: number; width: number } | null>(null);
  const lastX = useRef(0);
  // 拖拽收尾（摘 window 监听）：组件在拖拽中卸载时兜底调用
  const dragCleanup = useRef<(() => void) | null>(null);

  // 拖拽中卸载（如按住手柄时抽屉被关掉）：摘掉 window 监听，不提交
  useEffect(
    () => () => {
      dragCleanup.current?.();
      dragCleanup.current = null;
    },
    [],
  );

  // 拖拽 move/up 监听挂 window：真实 DOM 中 setPointerCapture 后事件仍冒泡到 window，
  // jsdom 无 capture API（try/catch guard），两环境语义一致——移出抽屉仍可跟踪。
  // 方向与 Sidebar 镜像：抽屉贴右、手柄在左缘，向左拖 = 变宽。
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    dragStart.current = { x: e.clientX, width: effectiveWidth };
    lastX.current = e.clientX;
    // 真实 DOM：锁定指针；jsdom 无此 API，guard 调用
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom: setPointerCapture not implemented */
    }
    const onMove = (ev: PointerEvent): void => {
      if (!dragStart.current) return;
      lastX.current = ev.clientX;
      setPreviewWidth(clampDragWidth(dragStart.current.width + dragStart.current.x - ev.clientX));
    };
    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      dragCleanup.current = null;
    };
    // up / cancel 同路径：只有看得见的变化才落库（SessionLauncher 同款，R-P9）。
    // 比较的是「松手后显示的宽度」与起点显示宽度——无位移、拖出去又拖回原位、被上限挡住
    // （拖出去了但视口钳制后显示没变）都不动存储值
    const finish = (): void => {
      cleanup();
      const start = dragStart.current;
      dragStart.current = null;
      setPreviewWidth(null);
      if (!start) return;
      const committed = clampDragWidth(start.width + start.x - lastX.current);
      if (clampToViewport(committed, window.innerWidth) !== start.width) {
        setTaskDetailWidth(committed);
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    dragCleanup.current = cleanup;
  };

  return createPortal(
    <>
      {/* 遮罩与抽屉均从 TitleBar(h-10) 下沿开始:顶部 40px 是
          -webkit-app-region: drag 拖拽区,覆盖其上的元素若不设 no-drag,
          点击会被拖拽区吞掉(抽屉头部的编辑/关闭按钮不可点的根因) */}
      <div
        data-testid="drawer-backdrop"
        aria-hidden
        className="fixed bottom-0 left-0 right-0 top-10 z-50 bg-backdrop"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        role="dialog"
        aria-modal="true"
        aria-label="任务详情"
        className={cn(
          // 底 surface-1：预览合同 #18（详情抽屉容器）定值——2026-11-13 落码对照
          'fixed bottom-0 right-0 top-10 z-50 flex flex-col border-l border-subtle bg-surface-1 shadow-2xl transition-transform duration-200 ease-out',
          entered ? 'translate-x-0' : 'translate-x-full',
          dragging && 'select-none',
        )}
        style={{ width: effectiveWidth }}
      >
        {/* 拖宽手柄（spec 2026-12-15 §5.2）：抽屉左缘全高 12px 命中区，盖在面板内容之上（z-10）；
            内部 pill 4×40 圆条垂直居中，hover / 拖拽中 → 强调色 + 60px（预览 .drag-zone 定值） */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整任务详情宽度（双击重置默认宽度）"
          data-testid="task-detail-resizer"
          onPointerDown={handlePointerDown}
          onDoubleClick={() => resetTaskDetailWidth()}
          className="group absolute inset-y-0 left-0 z-10 flex w-3 cursor-ew-resize touch-none items-center justify-center"
        >
          <span
            aria-hidden
            className={cn(
              'w-1 rounded-full transition-[background-color,height] duration-[120ms] group-hover:h-[60px] group-hover:bg-accent-500',
              dragging ? 'h-[60px] bg-accent-500' : 'h-10 bg-strong',
            )}
          />
        </div>
        <TaskDetailPanel taskId={taskId} onClose={onClose} width={effectiveWidth} />
      </aside>
    </>,
    document.body,
  );
}
