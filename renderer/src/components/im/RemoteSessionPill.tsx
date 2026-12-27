// renderer/src/components/im/RemoteSessionPill.tsx
//
// 会话头部的远端连接状态胶囊（远端会话 · 步 1 任务 11，设计 §9 第 2 项；前身
// 旧 hub 面板时代状态内联的在线 / 离线两套类名与文案原样沿用）：
//   - 非远端会话返回 null（MiddlePanel 也按 isRemoteSession 预闸，这里再守一道）
//   - 在线：bg-status-success-tint + text-status-success + 圆点 + 「实时」
//   - 离线：bg-surface-3 + text-tertiary + bg-text-disabled 圆点 + 「已断开 · 重连后恢复」
//   - 定值：高 20（h-5）、圆角 999（rounded-full）、px 8（px-2）、11px、字重 500
// 在线判定经 lib/use-remote-session-hub 的专用快照（挂载现取 + 订阅推送 + 聚焦刷新）——
// 不依赖 useHubStore / hub-group.store 是否被别的视图初始化过（会话视图下不新鲜）。
import { useRemoteSessionHub } from '../../lib/use-remote-session-hub';
import { isRemoteSession } from '../../lib/remote-session';
import type { SessionSummary } from '../../ipc/types';

export function RemoteSessionPill({ session }: { session: SessionSummary }): React.JSX.Element | null {
  // hook 先于早退调用（rules of hooks）：非远端会话时快照不取数、不订阅（no-op）
  const hub = useRemoteSessionHub(session.remote ?? null);
  if (!isRemoteSession(session)) return null;
  // 首份本地读快照（getStatus / getNodes）到达前状态未知——不渲染任何文案、不占位
  //（评审 Important 1：不把「还不知道」渲染成「已断开 · 重连后恢复」，避免头部
  // 文案与宽度两跳；本地读是毫秒级，随后出现的这一次布局变化不可避免）
  if (!hub.loaded) return null;

  return hub.online ? (
    <span
      data-testid="remote-session-pill"
      data-online="true"
      className="inline-flex h-5 shrink-0 items-center gap-[5px] whitespace-nowrap rounded-full bg-status-success-tint px-2 text-[11px] font-medium text-status-success"
    >
      <span className="remote-live-dot" aria-hidden />
      实时
    </span>
  ) : (
    <span
      data-testid="remote-session-pill"
      data-online="false"
      className="inline-flex h-5 shrink-0 items-center gap-[5px] whitespace-nowrap rounded-full bg-surface-3 px-2 text-[11px] font-medium text-tertiary"
    >
      <span className="h-[6px] w-[6px] rounded-full bg-text-disabled" aria-hidden />
      已断开 · 重连后恢复
    </span>
  );
}
