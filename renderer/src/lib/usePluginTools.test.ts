// renderer/src/lib/usePluginTools.test.ts
//
// 插件工具清单 hook 的契约（只在 IPC 边界打桩，hook 用真实实现）：
//   - 有工作空间 → 拉一次 listAssembledTools，成功落 data；
//   - 工作空间为 null → 不发请求、data 置空；
//   - 失败置 error 不抛出。IPC 边界的 rejection 不一定是 Error：ipc client 对非 Error 的
//     rejection 原样放行（normalizeIpcError 不吞不包），(err as Error).message 会得到 undefined、
//     错误行随之消失——与 CapabilityPanel / AgentConfigDialog 的 M1 同类，这里锁住不回退。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { PluginToolInfo } from '../ipc/types';
import { usePluginTools } from './usePluginTools';

const { mockListAssembledTools } = vi.hoisted(() => ({ mockListAssembledTools: vi.fn() }));

vi.mock('../ipc/client', () => ({
  ipc: { plugin: { listAssembledTools: mockListAssembledTools } },
}));

const TOOL: PluginToolInfo = {
  pluginId: 'p',
  pluginName: '插件P',
  toolName: 'alpha',
  fullName: 'plugin:p/alpha',
  description: '',
};

beforeEach(() => {
  mockListAssembledTools.mockReset();
});

describe('usePluginTools', () => {
  it('有工作空间：成功后 data = 装配清单、error 为空；请求带 workspaceId 且只发一次', async () => {
    mockListAssembledTools.mockResolvedValue([TOOL]);

    const { result } = renderHook(() => usePluginTools('ws-1'));

    await waitFor(() => expect(result.current.data).toEqual([TOOL]));
    expect(result.current.error).toBeNull();
    expect(mockListAssembledTools).toHaveBeenCalledTimes(1);
    expect(mockListAssembledTools).toHaveBeenCalledWith('ws-1');
  });

  it('工作空间为 null：不发请求、data / error 都为空', () => {
    const { result } = renderHook(() => usePluginTools(null));

    expect(result.current.data).toBeNull();
    expect(result.current.error).toBeNull();
    expect(mockListAssembledTools).not.toHaveBeenCalled();
  });

  it('失败置 error 不抛出：Error 拒绝取 message，data 保持为空', async () => {
    mockListAssembledTools.mockRejectedValue(new Error('装配清单不可用'));

    const { result } = renderHook(() => usePluginTools('ws-1'));

    await waitFor(() => expect(result.current.error).toBe('装配清单不可用'));
    expect(result.current.data).toBeNull();
  });

  it('非 Error 的拒绝（ipc client 原样放行的字符串）也要有错误文案，不能落成 undefined', async () => {
    mockListAssembledTools.mockRejectedValue('plugin disabled');

    const { result } = renderHook(() => usePluginTools('ws-1'));

    await waitFor(() => expect(result.current.error).toBe('plugin disabled'));
  });

  it('切换工作空间：旧请求晚到不覆盖新结果（alive 守卫）', async () => {
    let resolveOld: (tools: PluginToolInfo[]) => void = () => {};
    mockListAssembledTools
      .mockImplementationOnce(
        () =>
          new Promise<PluginToolInfo[]>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce([TOOL]);

    const { result, rerender } = renderHook(({ id }: { id: string | null }) => usePluginTools(id), {
      initialProps: { id: 'ws-old' },
    });
    rerender({ id: 'ws-new' });
    await waitFor(() => expect(result.current.data).toEqual([TOOL]));
    expect(mockListAssembledTools).toHaveBeenLastCalledWith('ws-new');

    await act(async () => {
      resolveOld([{ ...TOOL, fullName: 'plugin:p/stale' }]);
    });
    expect(result.current.data).toEqual([TOOL]);
  });
});
