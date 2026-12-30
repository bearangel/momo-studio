// renderer/src/components/settings/AppearanceSettings.tsx
// 外观设置：主题模式三选一（浅色/深色/跟随系统）——v2.1 设计系统主题切换入口。
// 2026-12-29（系统托盘 spec §5.6 / 预览定值附录 B.3）：新增「关闭窗口时」行——
// Windows/Linux 点关闭按钮的行为三选一（ask=每次询问 / tray=缩回托盘 / quit=退出应用）；
// darwin 的关闭行为固定为隐藏，不渲染本行、也不拉取全局设置。
import { useEffect, useRef, useState } from 'react';
import { ipc } from '../../ipc/client';
import type { GlobalSettings } from '../../ipc/types';
import { useThemeStore, type ThemeMode } from '../../stores/theme.store';
import { Segmented, type SegmentedOption } from '../ui/Segmented';

const MODE_OPTIONS = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
] as const satisfies readonly SegmentedOption<ThemeMode>[];

type CloseBehavior = NonNullable<GlobalSettings['closeBehavior']>;

const CLOSE_OPTIONS = [
  { value: 'ask', label: '每次询问' },
  { value: 'tray', label: '缩回托盘' },
  { value: 'quit', label: '退出应用' },
] as const satisfies readonly SegmentedOption<CloseBehavior>[];

export function AppearanceSettings() {
  const mode = useThemeStore((s) => s.mode);
  const setMode = useThemeStore((s) => s.setMode);
  // darwin 不渲染「关闭窗口时」行（macOS 关闭行为固定为隐藏），也不必拉全局设置。
  // process.platform 由 preload 同步注入、运行期不变——只在挂载时取一次。
  const [platform] = useState(() => ipc.system.getPlatform());
  const showCloseBehavior = platform !== 'darwin';
  // 「关闭窗口时」当前值：挂载拉一次 getGlobal；缺省与读失败都按 'ask'（不抛到界面）
  const [closeBehavior, setCloseBehavior] = useState<CloseBehavior>('ask');
  // 用户改过之后拉取结果不再落地——挂载拉取未返回时的乐观点击不被盖回旧值
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!showCloseBehavior) return; // darwin 不渲染本行，不拉取
    let cancelled = false;
    void ipc.settings
      .getGlobal()
      .then((s) => {
        if (!cancelled && !dirtyRef.current) setCloseBehavior(s.closeBehavior ?? 'ask');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showCloseBehavior]);

  // 乐观更新：本地先改 UI，保存 fire-and-forget（与 SandboxSettingsPanel.save 同口径；
  // IPC 拒绝不冒泡 unhandled rejection，失败静默、下次进入设置页重拉自然校正）
  const changeCloseBehavior = (v: CloseBehavior): void => {
    dirtyRef.current = true;
    setCloseBehavior(v);
    void ipc.settings.updateGlobal({ closeBehavior: v }).catch(() => {});
  };

  return (
    <section aria-label="外观设置" className="flex flex-col gap-4">
      <h2 className="text-base font-semibold">外观</h2>
      <div className="flex items-center gap-4">
        <span className="text-sm text-secondary">主题模式</span>
        <Segmented options={MODE_OPTIONS} value={mode} onChange={setMode} aria-label="主题模式" />
      </div>
      <p className="text-xs text-tertiary">
        跟随系统时自动匹配操作系统外观，切换即时生效并记忆您的选择。
      </p>
      {showCloseBehavior && (
        <>
          <div className="flex items-center gap-4">
            <span className="text-sm text-secondary">关闭窗口时</span>
            <Segmented
              options={CLOSE_OPTIONS}
              value={closeBehavior}
              onChange={changeCloseBehavior}
              aria-label="关闭窗口时"
            />
          </div>
          <p className="text-xs text-tertiary">
            缩回托盘后应用继续在后台运行，可从托盘图标恢复窗口
          </p>
        </>
      )}
    </section>
  );
}
