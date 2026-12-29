// renderer/src/components/notices/ClosePromptHost.tsx
//
// 关闭询问卡的根层宿主（spec 2026-12-29 §5.7 / 附录 A3）：挂在 main.tsx 的
// <App /> 兄弟节点——引导向导 / 工作空间必填页 / 全部标签关闭面板 / 启动未完成
// 时点关闭也有人应答（CenterPromptLayer 只挂在 App 的 MainShell 分支，盖不住；
// 宿主在 App 之后 → 同级 z-50 时盖在其它 Tier A 卡之上）。顶层一次性订阅主进程
// 的 window:closeRequested 推送；渲染定位层 + 卡。定位层几何与 CenterPromptLayer
// 一致但**不带**它的 testid（App.test.tsx 用 getByTestId 取唯一元素）——锚点 0×0
// 无 transform（transform 祖先会把 fixed 遮罩困在锚点盒内而非盖满视口，见
// CenterPromptLayer.tsx 头注），居中位移由卡自带。
import { useEffect } from 'react';
import { ipc } from '../../ipc/client';
import { useSafeArea } from '../../stores/browser-sidebar-rect.store';
import { useClosePromptStore } from '../../stores/close-prompt.store';
import { ClosePromptCard } from './ClosePromptCard';

export function ClosePromptHost() {
  // 订阅主进程关闭询问推送（useEffect 返回退订函数——卸载 / StrictMode 双挂载安全）
  useEffect(
    () => ipc.window.onCloseRequested((e) => useClosePromptStore.getState().receive(e.requestId)),
    [],
  );
  const safe = useSafeArea();
  const cx = (safe.left + safe.right) / 2;
  const cy = (safe.top + safe.bottom) / 2;
  return (
    <div data-testid="close-prompt-host" className="pointer-events-none fixed inset-0 z-50">
      {/* 定位锚点：0×0（卡 absolute，锚点盒收缩为零尺寸——不产生点击死区） */}
      <div className="pointer-events-auto absolute" style={{ left: `${cx}px`, top: `${cy}px` }}>
        <ClosePromptCard />
      </div>
    </div>
  );
}
