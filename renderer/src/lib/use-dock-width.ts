// renderer/src/lib/use-dock-width.ts
//
// 右侧 Dock 宽度域（UX rev2 ②，预览定值合同）：缺省 350 / 下限 280 /
// 上限 80% 视口（动态——窗口 resize re-clamp，防极窄窗口 max<min）。
// 持久化复用 browser:updateSettings.sidebarWidth（语义上提为「右侧 Dock 宽」，
// IPC 契约零变更——main 侧仅 number/finite 校验，无范围钳制）。
// 手势移植自 BrowserSidebar：拖拽（dragStartRef + document mousemove/up，
// 手柄在左缘 → 鼠标左移增宽）+ 键盘（←/→ ±16，Home/End 到界）+
// 竞速守卫（用户已拖拽后晚到的落库值不覆盖）。
// 消费方：RightDock（T4）；T1 阶段由 RunPanel 直接消费，T4 上提不变。
import { useEffect, useRef, useState } from 'react';
import { ipc } from '../ipc/client';

/** 缺省宽度（px）——与 main 侧 DEFAULT_BROWSER_SETTINGS.sidebarWidth 对齐（380→350，UX rev2 ②用户定值） */
export const DOCK_WIDTH_DEFAULT = 350;

/** 下限（px） */
export const DOCK_WIDTH_MIN = 280;

/**
 * 上限（px）= 80% 视口宽（动态）。极窄窗口（80% < 280）回落下限，
 * 保证 clamp 域恒非空。
 */
export function dockWidthMax(): number {
  return Math.max(DOCK_WIDTH_MIN, Math.round(window.innerWidth * 0.8));
}

/** 钳制：非有限值回缺省；范围 [280, 80% 视口] */
export function clampDockWidth(w: number): number {
  if (!Number.isFinite(w)) return DOCK_WIDTH_DEFAULT;
  return Math.min(dockWidthMax(), Math.max(DOCK_WIDTH_MIN, Math.round(w)));
}

/** 拖拽起点事件的最小结构面（React.MouseEvent 与测试 MouseEvent 均满足） */
interface DragStartEvent {
  clientX: number;
  preventDefault(): void;
}

/** 键盘事件的最小结构面（React.KeyboardEvent 与测试 KeyboardEvent 均满足） */
interface DockKeyDownEvent {
  key: string;
  preventDefault(): void;
}

export interface DockWidthControl {
  /** 当前宽度（px，已钳制） */
  width: number;
  /** 左缘拖拽手柄 mousedown 入口（左移 = 增宽） */
  handleDragStart: (e: DragStartEvent) => void;
  /** 容器级键盘调宽入口 */
  handleKeyDown: (e: DockKeyDownEvent) => void;
}

/**
 * 右侧 Dock 宽度控制 hook。
 *
 * @param workspaceId 落库键（browser settings 按 workspace 持久化）；null = 无
 *   持久化上下文（仅内存宽度，拖拽/键盘仍可用）
 */
export function useDockWidth(workspaceId: string | null): DockWidthControl {
  const [width, setWidth] = useState(DOCK_WIDTH_DEFAULT);
  /** 竞速守卫：用户已拖拽/键盘调宽后，晚到的落库读取不得覆盖（BrowserSidebar 同款） */
  const widthUserTouchedRef = useRef(false);
  /** 拖拽手势上下文：起点 clientX / 起始宽度 */
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);

  const commit = (final: number): void => {
    setWidth(final);
    if (workspaceId !== null) {
      void ipc.browser
        .updateSettings(workspaceId, { sidebarWidth: final })
        .catch(() => {
          // 体验性增强：失败不回滚（下次操作再提交）
        });
    }
  };

  // 宽度初始态跨重启闭环：挂载 / 切 ws 读 getSettings。读取失败保持缺省。
  useEffect(() => {
    widthUserTouchedRef.current = false;
    if (workspaceId === null) return;
    let cancelled = false;
    ipc.browser
      .getSettings(workspaceId)
      .then((s) => {
        // 落库值越界（旧库 720 域 / 窗口变窄）同样钳制回有效域
        if (cancelled || widthUserTouchedRef.current) return;
        setWidth(clampDockWidth(s.sidebarWidth));
      })
      .catch(() => {
        // 静默：缺省宽度兜底
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId]);

  // 拖拽：document 级监听（拖出容器仍跟随），up 时提交持久化
  useEffect(() => {
    const onMove = (ev: MouseEvent): void => {
      const ctx = dragStartRef.current;
      if (ctx === null) return;
      setWidth(clampDockWidth(ctx.width + (ctx.x - ev.clientX)));
    };
    const onUp = (ev: MouseEvent): void => {
      const ctx = dragStartRef.current;
      if (ctx === null) return;
      dragStartRef.current = null;
      commit(clampDockWidth(ctx.width + (ctx.x - ev.clientX)));
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    return () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    // commit 闭包读 workspaceId——依赖对齐（workspaceId 变化重挂监听，语义不变）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  // 窗口 resize → 超上限宽度 re-clamp（80% 上限动态性）
  useEffect(() => {
    const onResize = (): void => {
      setWidth((w) => clampDockWidth(w));
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const handleDragStart = (e: DragStartEvent): void => {
    e.preventDefault();
    widthUserTouchedRef.current = true;
    dragStartRef.current = { x: e.clientX, width };
  };

  const handleKeyDown = (e: DockKeyDownEvent): void => {
    let next: number;
    switch (e.key) {
      case 'ArrowLeft':
        next = width + 16;
        break;
      case 'ArrowRight':
        next = width - 16;
        break;
      case 'Home':
        next = DOCK_WIDTH_MIN;
        break;
      case 'End':
        next = dockWidthMax();
        break;
      default:
        return;
    }
    e.preventDefault();
    widthUserTouchedRef.current = true;
    commit(clampDockWidth(next));
  };

  return { width, handleDragStart, handleKeyDown };
}
