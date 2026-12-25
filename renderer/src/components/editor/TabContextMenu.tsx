// renderer/src/components/editor/TabContextMenu.tsx
// 编辑器标签页右键菜单（设计 2026-12-25 §5.3 / §5.14）：
// 两项「关闭」「关闭所有」（无图标）；未保存确认由调用方处理。
// 外壳照 FileContextMenu：全屏遮罩（点击 / 右键关闭）+ 视口钳制 + Escape 关闭。
import { useEffect } from 'react';
import { useClampedMenuPosition } from '../../lib/use-clamped-menu-position';

/** 单个菜单项：点击执行动作后统一关闭菜单。hover 双通道同 FileContextMenu */
function MenuButton({
  label,
  onAction,
  onClose,
}: {
  label: string;
  onAction: () => void;
  onClose: () => void;
}): JSX.Element {
  return (
    <li>
      <button
        type="button"
        onClick={() => {
          onAction();
          onClose();
        }}
        className="w-full text-left px-3 py-1 hover:bg-surface-active hover:text-primary"
      >
        {label}
      </button>
    </li>
  );
}

export function TabContextMenu({
  x,
  y,
  onClose,
  onCloseTab,
  onCloseAll,
}: {
  x: number;
  y: number;
  onClose: () => void;
  onCloseTab: () => void;
  onCloseAll: () => void;
}): JSX.Element {
  const { ref: menuRef, left, top } = useClampedMenuPosition<HTMLUListElement>(x, y);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <>
      {/* 全屏遮罩：点击或右键关闭菜单 */}
      <div
        data-testid="context-menu-overlay"
        className="fixed inset-0 z-40"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <ul
        ref={menuRef}
        className="fixed z-50 border border-subtle bg-surface-1 rounded shadow-lg py-1 text-sm text-secondary min-w-[120px]"
        style={{ left, top }}
      >
        <MenuButton label="关闭" onAction={onCloseTab} onClose={onClose} />
        <MenuButton label="关闭所有" onAction={onCloseAll} onClose={onClose} />
      </ul>
    </>
  );
}
