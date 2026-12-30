// renderer/src/components/notices/ClosePromptCard.tsx
//
// 关闭询问卡（spec 2026-12-29 §5.7，Tier A 阻断确认）：主进程按设置拦下窗口
// 关闭并推送 window:closeRequested → close-prompt store 单卡 → 本卡居中渲染。
// 挂载点 main.tsx 根层 ClosePromptHost（不经 App——引导向导 / 工作空间必填页 /
// 全部标签关闭面板 / 启动未完成时点关闭也有人应答；锚点 0×0 无 transform 定位
// 点，本卡自带 -translate-x/y-1/2 居中——几何约束见 CenterPromptLayer.tsx 头注）。
// 卡壳带 z-50（评审 Critical 1）：宿主层 fixed z-50 是层叠上下文，锚点 absolute
// z-auto 不建层叠上下文——遮罩（OVERLAY_CLASS 自带 z-50）与卡是同一层叠上下文
// 的兄弟，卡须同级 z-50 且 DOM 在后才盖在遮罩上，否则遮罩压在卡之上、卡内任何
// 点击都落在遮罩的取消上（自绘遮罩先例卡壳均带 z-50：Dialog / AgentOpConfirmCard
// / OpenExternalRequestCard）。遮罩消费 ui/Dialog 导出的 OVERLAY_CLASS（单一真相
// 源——关系锁见测试）；Esc / 点遮罩 = 取消（resolve('cancel')，窗口不动、不写
// 设置）。组件不做平台判断：macOS 主进程不发 closeRequested，卡自然不出现。
// 定值清单（P1 预览合同，spec 附录 B.1，负责人 2026-12-29 确认）：卡宽 420 /
// 圆角 8 / 内边距 16 / 标题 14 semibold primary / 按钮行居中 mt-4 gap-2（左
// secondary「退出应用」右 primary「缩回托盘」）/ 勾选行 mt-4 左对齐「记住我的
// 选择，不再询问」。
import { useEffect, useRef } from 'react';
import { useClosePromptStore } from '../../stores/close-prompt.store';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { OVERLAY_CLASS } from '../ui/Dialog';

export function ClosePromptCard() {
  const requestId = useClosePromptStore((s) => s.requestId);
  const remember = useClosePromptStore((s) => s.remember);
  const setRemember = useClosePromptStore((s) => s.setRemember);
  const resolve = useClosePromptStore((s) => s.resolve);
  const cardRef = useRef<HTMLDivElement>(null);

  const visible = requestId !== null;

  // a11y：卡挂载即把焦点移入卡内（容器 tabIndex=-1 可编程聚焦，AgentOpConfirmCard 同款）
  useEffect(() => {
    if (visible) cardRef.current?.focus();
  }, [visible]);

  // Esc = 取消：capture 阶段拦截并阻断同窗口其余 Esc 监听（Dialog.tsx 同款做法，
  // 避免同时触发宿主视图的双触发）；卸载时移除监听
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        void resolve('cancel');
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [visible, resolve]);

  if (!visible) return null;

  return (
    <>
      {/* 遮罩：与 ui/Dialog 同款（OVERLAY_CLASS 单一真相源）；点遮罩 = 取消 */}
      <div
        data-testid="close-prompt-overlay"
        className={OVERLAY_CLASS}
        onClick={() => void resolve('cancel')}
        aria-hidden
      />
      <div
        ref={cardRef}
        role="alertdialog"
        aria-modal="true"
        aria-label="关闭 Momo Studio"
        tabIndex={-1}
        data-testid="close-prompt-card"
        className="pointer-events-auto absolute left-0 top-0 z-50 w-[420px] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-subtle bg-canvas p-4 shadow-2xl outline-none"
      >
        <div className="text-sm font-semibold text-primary">关闭 Momo Studio？</div>
        {/* flex 默认 stretch，两按钮自然等高 */}
        <div className="mt-4 flex justify-center gap-2">
          <Button variant="secondary" onClick={() => void resolve('quit')}>
            退出应用
          </Button>
          <Button variant="primary" onClick={() => void resolve('tray')}>
            缩回托盘
          </Button>
        </div>
        <div className="mt-4">
          <Checkbox
            label="记住我的选择，不再询问"
            data-testid="close-prompt-remember"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
        </div>
      </div>
    </>
  );
}
