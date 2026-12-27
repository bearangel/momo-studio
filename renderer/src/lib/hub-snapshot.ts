// renderer/src/lib/hub-snapshot.ts
//
// hub 快照的小工具（远端会话 · 步 1；零 React 依赖的叶子模块）。
//
// groupList 是 hub WS 往返（主进程 hub/groups.ts 直发 RPC.group.list、无缓存，
// 默认 10 秒超时）：直发路径带 2 秒短超时与失败兜底——失败 / 超时按对端版本
// 未知处理（remoteSendCapable 对未知不拦，交给 RPC 拒绝时主进程原话显示在输入框
// 上方），不挡直发。session.store 的远端发送分支与 lib/use-remote-session-hub 的
// 实时快照共用（同一份短超时语义，不各写一份）。
import { ipc } from '../ipc/client';
import type { HubGroupListResult } from '../ipc/types';

/** groupList 快照的短超时（毫秒）：hub WS 往返默认 10 秒，输入框 / 发送不被它挡住 */
export const HUB_GROUP_LIST_TIMEOUT_MS = 2000;

/**
 * groupList 的短超时快照：失败 / 超时 resolve null（= 对端版本未知），不 reject。
 * 超时或成功后清掉定时器（不留下对已 settle 的 promise 再 resolve 的悬挂计时器）。
 */
export function groupListWithTimeout(): Promise<HubGroupListResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: HubGroupListResult | null): void => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), HUB_GROUP_LIST_TIMEOUT_MS);
    void ipc.hub
      .groupList()
      .then((res) => finish(res))
      .catch(() => finish(null));
  });
}
