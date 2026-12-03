// renderer/src/lib/usePluginTools.ts
//
// 插件工具清单 hook（工作空间维度 v1.1 spec §7.3）：数据来自 IPC
// plugin:listAssembledTools（主进程装配面派生）。失败置 error 不抛出——
// 消费方（CapabilityPanel 的插件工具分组 / AgentCapabilityCard 的插件组）降级为不渲染分组，不阻塞表单。
import { useEffect, useState } from 'react';
import { ipc } from '../ipc/client';
import type { PluginToolInfo } from '../ipc/types';
import { errorMessage } from './error-message';

export function usePluginTools(workspaceId: string | null): { data: PluginToolInfo[] | null; error: string | null } {
  const [data, setData] = useState<PluginToolInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (workspaceId === null) {
      setData(null);
      return;
    }
    setData(null);
    setError(null);
    ipc.plugin
      .listAssembledTools(workspaceId)
      .then((tools) => {
        if (alive) setData(tools);
      })
      .catch((err: unknown) => {
        // rejection 不一定是 Error（ipc client 对非 Error 原样放行）：统一经 errorMessage 取文
        if (alive) setError(errorMessage(err));
      });
    return () => {
      alive = false;
    };
  }, [workspaceId]);
  return { data, error };
}
