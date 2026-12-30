// renderer/src/stores/close-prompt.store.ts
//
// 关闭询问卡状态（spec 2026-12-29 §5.7）：主进程按设置拦下窗口关闭并推送
// window:closeRequested → ClosePromptHost 经 receive 入 store（覆盖式单卡）；
// 用户应答（缩回托盘 / 退出应用 / Esc 与点遮罩的取消）经 resolve 先清态再传回
// ipc.window.resolveClose——失败只 console.warn（用户再点一次关闭即可重试）。
// receive 覆盖旧 requestId 且重置 remember（新一轮询问不应继承
// 上一轮的「记住我的选择」）。
import { create } from 'zustand';
import { ipc } from '../ipc/client';

interface ClosePromptState {
  requestId: number | null;
  remember: boolean;
  /** 主进程推送的关闭询问（覆盖式单卡）；新一轮询问重置 remember */
  receive: (requestId: number) => void;
  setRemember: (v: boolean) => void;
  resolve: (action: 'tray' | 'quit' | 'cancel') => Promise<void>;
}

export const useClosePromptStore = create<ClosePromptState>((set, get) => ({
  requestId: null,
  remember: false,
  receive: (requestId) => set({ requestId, remember: false }),
  setRemember: (v) => set({ remember: v }),
  resolve: async (action) => {
    const id = get().requestId;
    // 没有待应答的询问直接返回（不调 IPC）
    if (id === null) return;
    const remember = get().remember;
    // 清态先行（R-20）：卡即时消失；IPC 往返期间连点（双击、或先点「缩回托盘」
    // 再点「退出应用」）时 requestId 已是 null，不会再发第二次同 requestId 的
    // resolveClose。语义不变，只挪清态时机。
    set({ requestId: null, remember: false });
    try {
      await ipc.window.resolveClose({ requestId: id, action, remember });
    } catch (err) {
      console.warn('关闭询问应答失败', err);
    }
  },
}));
