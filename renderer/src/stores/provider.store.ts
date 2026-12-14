// 供应商注册表前端状态：列表 + CRUD 动作
import { create } from 'zustand';
import { ipc } from '../ipc/client';
import type { ModelProvider, ProviderPlatform } from '../ipc/types';

interface ProviderState {
  providers: ModelProvider[];
  loading: boolean;
  loadProviders: () => Promise<void>;
  createProvider: (input: {
    name: string; baseUrl: string; apiKey: string;
    defaultModel?: string; isDefault?: boolean; platform?: ProviderPlatform;
    /** 流空闲超时（秒，migration 096）；缺省 / null = 未设置（按默认 600s），0 = 不限制，30–3600 = 自定义；非法值由主进程校验拒绝 */
    streamIdleTimeoutSec?: number | null;
  }) => Promise<ModelProvider>;
  updateProvider: (input: {
    id: string; name?: string; baseUrl?: string; apiKey?: string;
    defaultModel?: string; isDefault?: boolean; platform?: ProviderPlatform;
    /** 派发并发上限（migration 088）三态：缺省 = 不改；null = 清空（按默认 3 生效）；数字 = 写入（0 = 不限制）。非法值由主进程校验拒绝 */
    maxConcurrency?: number | null;
    /** 流空闲超时（秒，migration 096）三态：缺省 = 不改；null = 清空（按默认 600s 生效）；数字 = 写入（0 = 不限制，30–3600 = 自定义）。非法值由主进程校验拒绝 */
    streamIdleTimeoutSec?: number | null;
  }) => Promise<void>;
  deleteProvider: (id: string) => Promise<void>;
  setDefault: (id: string) => Promise<void>;
  /** 清空供应商列表（登出时调用） */
  clear: () => void;
}

export const useProviderStore = create<ProviderState>((set) => ({
  providers: [],
  loading: false,
  loadProviders: async () => {
    set({ loading: true });
    const providers = await ipc.provider.list();
    set({ providers, loading: false });
  },
  createProvider: async (input) => {
    const created = await ipc.provider.create(input);
    const providers = await ipc.provider.list();
    set({ providers });
    return created;
  },
  updateProvider: async (input) => {
    await ipc.provider.update(input);
    const providers = await ipc.provider.list();
    set({ providers });
  },
  deleteProvider: async (id) => {
    await ipc.provider.delete(id);
    const providers = await ipc.provider.list();
    set({ providers });
  },
  setDefault: async (id) => {
    await ipc.provider.setDefault(id);
    const providers = await ipc.provider.list();
    set({ providers });
  },
  clear: () => set({ providers: [], loading: false }),
}));
