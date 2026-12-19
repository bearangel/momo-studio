// renderer/src/components/im/useModelOverride.test.tsx
//
// 会话临时模型的写入 + 失败提示（头部芯片与会话成员面板共用的 hook，评审跟进抽出来的）：
//   - 成功：透传给 store.setModelOverride，返回 true，不弹 toast
//   - 失败：返回 false，toast 显示主进程原话；文案唯一出处 modelOverrideFailureText
//     （「切换模型失败：…」/「恢复默认失败：…」——两处调用方逐字一致）
//   - 在途：pending 为 true（两次写入重叠时以仍在途的为准）
//
// Mock 策略（momo-test-rules）：只 mock IPC 边界（window.api.session）；store、hook、Toast 走真实实现。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import type { SessionMemberInfo } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { Toast, dismissToast } from '../ui/Toast';
import { modelOverrideFailureText, useModelOverride } from './useModelOverride';

const setModelOverride = vi.fn();

const TEMP = { providerId: 'p-oai', modelName: 'gpt-5.2' };
const MEMBER: SessionMemberInfo = {
  instanceId: 'inst-1',
  agentName: 'Momo',
  iconEmoji: '🤖',
  lastRunning: true,
  isLeader: true,
  unavailableReason: null,
  sessionModel: null,
  configuredModel: { providerId: 'p-glm', modelName: 'glm-4.7' },
};

beforeEach(() => {
  setModelOverride.mockReset().mockImplementation(async () => [{ ...MEMBER, sessionModel: TEMP }]);
  (globalThis.window as unknown as { api: unknown }).api = {
    session: { setModelOverride },
  };
  useSessionStore.getState().reset();
  useSessionStore.setState({ activeSessionId: 'sess-1', members: [{ ...MEMBER }], membersSessionId: 'sess-1' });
  dismissToast();
});

afterEach(() => {
  dismissToast();
});

describe('modelOverrideFailureText（失败文案的唯一出处）', () => {
  it('切换模型失败 / 恢复默认失败：冒号后是主进程原话', () => {
    expect(modelOverrideFailureText(TEMP, '只读会话（委派跟踪）不支持切换模型')).toBe(
      '切换模型失败：只读会话（委派跟踪）不支持切换模型',
    );
    expect(modelOverrideFailureText(null, '请至少选择一个成员')).toBe('恢复默认失败：请至少选择一个成员');
  });

  it('错误路径的空输入：error 为 null / 空串 →「未知错误」，不留一个空冒号', () => {
    expect(modelOverrideFailureText(TEMP, null)).toBe('切换模型失败：未知错误');
    expect(modelOverrideFailureText(null, undefined)).toBe('恢复默认失败：未知错误');
    expect(modelOverrideFailureText(TEMP, '')).toBe('切换模型失败：未知错误');
  });
});

describe('useModelOverride', () => {
  it('成功：三个参数原样透传给 store.setModelOverride，返回 true；不弹 toast', async () => {
    const { result } = renderHook(() => useModelOverride());
    let ok: boolean | null = null;
    await act(async () => {
      ok = await result.current.apply('sess-1', ['inst-1'], TEMP);
    });
    expect(ok).toBe(true);
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith('sess-1', ['inst-1'], TEMP);
    // store 用回包更新了 members（真实 store）
    expect(useSessionStore.getState().members[0]?.sessionModel).toEqual(TEMP);
    expect(document.querySelector('[data-testid="ui-toast"]')).toBeNull();
  });

  it('恢复默认：model 为 null 原样透传', async () => {
    const { result } = renderHook(() => useModelOverride());
    await act(async () => {
      await result.current.apply('sess-1', ['inst-1'], null);
    });
    expect(setModelOverride).toHaveBeenCalledWith('sess-1', ['inst-1'], null);
  });

  it('失败：返回 false，toast 显示「切换模型失败：」+ 主进程原话', async () => {
    setModelOverride.mockRejectedValueOnce(new Error('只读会话（委派跟踪）不支持切换模型'));
    render(<Toast />);
    const { result } = renderHook(() => useModelOverride());
    let ok: boolean | null = null;
    await act(async () => {
      ok = await result.current.apply('sess-1', ['inst-1'], TEMP);
    });
    expect(ok).toBe(false);
    expect(await screen.findByRole('status')).toHaveTextContent(
      '切换模型失败：只读会话（委派跟踪）不支持切换模型',
    );
  });

  it('失败（恢复默认）：toast 显示「恢复默认失败：」+ 主进程原话', async () => {
    setModelOverride.mockRejectedValueOnce(new Error('请至少选择一个成员'));
    render(<Toast />);
    const { result } = renderHook(() => useModelOverride());
    await act(async () => {
      await result.current.apply('sess-1', [], null);
    });
    expect(await screen.findByRole('status')).toHaveTextContent('恢复默认失败：请至少选择一个成员');
  });

  it('在途：pending 为 true，落地后回 false', async () => {
    let resolve: (m: SessionMemberInfo[]) => void = () => {};
    setModelOverride.mockReturnValueOnce(
      new Promise<SessionMemberInfo[]>((r) => {
        resolve = r;
      }),
    );
    const { result } = renderHook(() => useModelOverride());
    expect(result.current.pending).toBe(false);
    let pendingPromise: Promise<boolean> = Promise.resolve(false);
    act(() => {
      pendingPromise = result.current.apply('sess-1', ['inst-1'], TEMP);
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      resolve([{ ...MEMBER, sessionModel: TEMP }]);
      await pendingPromise;
    });
    expect(result.current.pending).toBe(false);
  });

  it('两次写入重叠：先发的先落地时 pending 仍为 true（后发的还在途），都落地才回 false', async () => {
    let resolveFirst: (m: SessionMemberInfo[]) => void = () => {};
    let resolveSecond: (m: SessionMemberInfo[]) => void = () => {};
    setModelOverride
      .mockReturnValueOnce(
        new Promise<SessionMemberInfo[]>((r) => {
          resolveFirst = r;
        }),
      )
      .mockReturnValueOnce(
        new Promise<SessionMemberInfo[]>((r) => {
          resolveSecond = r;
        }),
      );
    const { result } = renderHook(() => useModelOverride());
    let first: Promise<boolean> = Promise.resolve(false);
    let second: Promise<boolean> = Promise.resolve(false);
    act(() => {
      first = result.current.apply('sess-1', ['inst-1'], TEMP);
    });
    act(() => {
      second = result.current.apply('sess-1', ['inst-2'], TEMP);
    });
    expect(result.current.pending).toBe(true);
    // 先发的先落地：后发的还在途 → 仍为 true
    await act(async () => {
      resolveFirst([{ ...MEMBER, sessionModel: TEMP }]);
      await first;
    });
    expect(result.current.pending).toBe(true);
    await act(async () => {
      resolveSecond([{ ...MEMBER, sessionModel: TEMP }]);
      await second;
    });
    expect(result.current.pending).toBe(false);
  });
});
