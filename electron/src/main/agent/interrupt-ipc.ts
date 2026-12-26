// electron/src/main/agent/interrupt-ipc.ts
//
// 中断 IPC 注册（spec §7.2）：会话级 / 链级 + 在途查询。
// 通道面与 renderer/src/ipc/types.d.ts 逐字对齐（boundary 规则 4）——
// listInFlight 返回值类型直接引用 InFlightChainView（编译期锁契约形状）。
// P2 停止切片（spec 2026-11-24 §8）：回合级 agent:abortTurn 与周期中止
// cycle:end 两通道退役——会话级急停收敛 session:stopAll 单入口；P4 清场：
// 流级 agent:abortStream 通道退役（renderer 生产零消费）——链级
// dispatch:cancelChain 保持。
import { ipcMain } from 'electron';
import { logger } from '../logger';
import type { InFlightChainView } from '../../../../renderer/src/ipc/types';

export function registerInterruptIpc(deps: {
  stopAll: (sessionId: string) => { stoppedStreams: number; cancelledChains: number };
  cancelChain: (arg: { taskId?: string; subStreamSessionId?: string }) => { status: string };
  listInFlight: (sessionId?: string) => InFlightChainView[];
  /** 远端绑定会话的停止（装配注入 remoteSessionEngine().stop；本模块不 import im/） */
  remoteStop?: (sessionId: string) => Promise<void>;
  /** 该会话是否远端绑定（装配注入 isRemoteBoundSession） */
  isRemoteSession?: (sessionId: string) => boolean;
}): void {
  ipcMain.handle('session:stopAll', async (_e, arg: unknown) => {
    const a = arg as { sessionId?: unknown };
    if (typeof a.sessionId !== 'string' || a.sessionId === '') throw new Error('sessionId 非法');
    if (deps.isRemoteSession?.(a.sessionId) === true) {
      if (deps.remoteStop === undefined) throw new Error('远端会话急停通道未装配');
      await deps.remoteStop(a.sessionId);
      return { stoppedStreams: 0, cancelledChains: 0 };
    }
    return deps.stopAll(a.sessionId);
  });
  ipcMain.handle('dispatch:cancelChain', (_e, arg: unknown) => {
    const a = arg as { taskId?: unknown; subStreamSessionId?: unknown };
    if (typeof a.taskId !== 'string' && typeof a.subStreamSessionId !== 'string') {
      throw new Error('taskId 与 subStreamSessionId 至少一项');
    }
    return deps.cancelChain({ ...(typeof a.taskId === 'string' ? { taskId: a.taskId } : {}), ...(typeof a.subStreamSessionId === 'string' ? { subStreamSessionId: a.subStreamSessionId } : {}) });
  });
  ipcMain.handle('dispatch:listInFlight', (_e, arg: unknown) => {
    const a = (arg ?? {}) as { sessionId?: unknown };
    if (a.sessionId !== undefined && typeof a.sessionId !== 'string') throw new Error('sessionId 非法');
    return deps.listInFlight(typeof a.sessionId === 'string' ? a.sessionId : undefined);
  });
  logger.info('Interrupt IPC handlers 已注册');
}
