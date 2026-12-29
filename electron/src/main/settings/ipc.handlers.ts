// electron/src/main/settings/ipc.handlers.ts
//
// settings 命名空间 IPC：全局/会话配置的读写。
// 注册在 ipcMain.handle('settings:*') 上，preload 桥接到 renderer。
// v23：v1 的房间级设置表已删除，会话级配置转存 sessions.settings_json（经 crud 转调 repo）。

import { ipcMain } from 'electron';
import {
  getGlobalSettings,
  updateGlobalSettings,
  getSessionSettings,
  updateSessionSettings,
} from './crud';
import { notifyExecutor } from '../task/executor';
import type { CloseBehavior } from './crud';
// 预置团队运行期就绪触发（设计 2026-12-25-preset-team-auto-provision §「触发点」4）：写入默认模型
// 后对全部尚未预置的工作空间补位（永不上抛，失败只 warn、不改变 handler 应答语义）
import { ensureShanhaiTeamsForReadyWorkspaces } from '../agent/preset-team-bootstrap';

/**
 * settings:updateGlobal 的 closeBehavior 枚举白名单（spec 2026-12-29 系统托盘 §5.6，Task 9）。
 * 键集由 CloseBehavior 类型约束（Record<CloseBehavior, true>——联合加成员时这里编译报错，
 * 白名单与类型不会漂移）；校验只做在 IPC 边界（信任边界外）：updateGlobalSettings 是
 * 单一写者、类型已约束，不加校验（控制者裁定 2）。
 */
const VALID_CLOSE_BEHAVIORS: Readonly<Record<CloseBehavior, true>> = {
  ask: true,
  tray: true,
  quit: true,
};

/** 注册 settings 命名空间 IPC handlers */
export function registerSettingsIpc(): void {
  ipcMain.handle('settings:getGlobal', () => {
    return getGlobalSettings();
  });

  ipcMain.handle('settings:updateGlobal', async (_event, patch) => {
    // closeBehavior 枚举校验（Task 9）：仅当 patch 是对象且带自有键 closeBehavior 时校验，
    // null / 非对象 / 不带该键走既有路径。Error message 经 Electron invoke 拒绝传回渲染层。
    if (
      patch !== null &&
      typeof patch === 'object' &&
      Object.prototype.hasOwnProperty.call(patch, 'closeBehavior')
    ) {
      const closeBehavior = (patch as { closeBehavior?: unknown }).closeBehavior;
      // hasOwnProperty 而不是 in：'toString' 等原型链键会被 in 放过
      if (
        typeof closeBehavior !== 'string' ||
        !Object.prototype.hasOwnProperty.call(VALID_CLOSE_BEHAVIORS, closeBehavior)
      ) {
        throw new Error('closeBehavior 只支持 ask / tray / quit');
      }
    }
    updateGlobalSettings(patch);
    // 并发上限变更 → 立即评估补充放行（spec §9 边界表）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'maxConcurrentTasks')) {
      notifyExecutor();
    }
    // 默认模型写入（非空）→ 对全部尚未预置的工作空间补位；补位完成后才返回（入口永不上抛，
    // 引导 pending / 无绑定来源由入口跳过，应答形状与失败语义不变）
    const patchHasDefaultModel =
      patch !== null &&
      typeof patch === 'object' &&
      'defaultChatModel' in patch &&
      Boolean((patch as { defaultChatModel?: unknown }).defaultChatModel);
    if (patchHasDefaultModel) {
      await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
    }
    return getGlobalSettings();
  });

  ipcMain.handle('settings:getSession', (_event, sessionId: string) => {
    return getSessionSettings(sessionId);
  });

  ipcMain.handle('settings:updateSession', (_event, sessionId: string, patch) => {
    updateSessionSettings(sessionId, patch);
    return getSessionSettings(sessionId);
  });
}
