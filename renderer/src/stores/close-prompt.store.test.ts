// renderer/src/stores/close-prompt.store.test.ts
//
// 关闭询问卡状态测试（spec 2026-12-29 §5.7）：
//   - receive 覆盖旧 requestId（新一轮询问顶掉旧的）且重置 remember（控制者裁定）
//   - resolve 用最新的 requestId 调 IPC 并清态；requestId 为 null 直接返回不调 IPC
//   - resolveClose 拒绝 → console.warn 且仍清态（用户再点一次关闭即可）
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useClosePromptStore } from './close-prompt.store';
import { ipc } from '../ipc/client';

vi.mock('../ipc/client', () => ({
  ipc: { window: { resolveClose: vi.fn(async () => ({ ok: true })) } },
}));

const resolveCloseMock = vi.mocked(ipc.window.resolveClose);

beforeEach(() => {
  useClosePromptStore.setState({ requestId: null, remember: false });
  resolveCloseMock.mockReset();
  resolveCloseMock.mockResolvedValue({ ok: true });
});

describe('close-prompt.store（spec 2026-12-29 §5.7）', () => {
  it('receive(2) 覆盖 receive(1)；resolve 用最新的 requestId 调 IPC 并清态', async () => {
    useClosePromptStore.getState().receive(1);
    useClosePromptStore.getState().setRemember(true);
    useClosePromptStore.getState().receive(2);
    expect(useClosePromptStore.getState().requestId).toBe(2);
    // 新一轮询问重置 remember（receive 同时把 remember 置 false）
    expect(useClosePromptStore.getState().remember).toBe(false);
    await useClosePromptStore.getState().resolve('tray');
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 2, action: 'tray', remember: false });
    expect(useClosePromptStore.getState().requestId).toBeNull();
    expect(useClosePromptStore.getState().remember).toBe(false);
    // requestId 已清为 null：再次 resolve 直接返回、不再调 IPC
    await useClosePromptStore.getState().resolve('quit');
    expect(resolveCloseMock).toHaveBeenCalledTimes(1);
  });

  it('resolveClose 拒绝 → console.warn 且仍清态', async () => {
    resolveCloseMock.mockRejectedValueOnce(new Error('ipc down'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      useClosePromptStore.getState().receive(3);
      await useClosePromptStore.getState().resolve('quit');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(useClosePromptStore.getState().requestId).toBeNull();
      expect(useClosePromptStore.getState().remember).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('IPC 往返期间连点：resolve 先清态（卡即时消失），resolveClose 只被调一次（载荷是第一次的）', async () => {
    // 第一次 resolveClose 挂在闸门上模拟 IPC 往返中；清态先行（R-20）意味着
    // 第二次 resolve 时 requestId 已是 null、直接返回——连点不会再发第二次
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });
    resolveCloseMock.mockImplementationOnce(() => gate.then(() => ({ ok: true })));
    useClosePromptStore.getState().receive(5);
    const first = useClosePromptStore.getState().resolve('tray');
    // 清态在 await 之前：IPC 还挂着，卡已即时消失
    expect(useClosePromptStore.getState().requestId).toBeNull();
    expect(useClosePromptStore.getState().remember).toBe(false);
    // 往返期间连点（双击、或先「缩回托盘」再「退出应用」）：不再发第二次
    await useClosePromptStore.getState().resolve('quit');
    release();
    await first;
    expect(resolveCloseMock).toHaveBeenCalledTimes(1);
    expect(resolveCloseMock).toHaveBeenCalledWith({ requestId: 5, action: 'tray', remember: false });
  });
});
