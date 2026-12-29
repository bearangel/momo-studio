// electron/src/main/util/listener-set.ts
//
// 可追加监听器集的共享小助手（spec 2026-12-29-system-tray §5.2.3「五处同款」
// 的 R-1 裁定）：五个模块六个监听口（lifecycle-runs / agent-op-confirm / open-external /
// browser/ipc / router-service——lifecycle-runs.ts 持两个），发射处对每个监听器单独
// try/catch——订阅方（托盘）出错绝不允许打断申请登记、卡广播、回合收尾这些
// 主路径。退订函数从集合删除；clear 供测试清扫。
//
// 叶子纪律：本模块只 import logger，不得 import electron 或任何业务模块——
// 它被导入环内的五个模块引用，自身进环会把它们全部串成环。
import { logger } from '../logger';

export interface ListenerSet<T> {
  /** 注册监听器，返回退订函数（再次调用无害） */
  add(fn: (payload: T) => void): () => void;
  /** 清空集合（测试清扫用） */
  clear(): void;
  /** 逐个调用监听器；单个监听器异常经 onError 上报，绝不向外抛 */
  emit(payload: T, onError: (err: unknown) => void): void;
}

export function createListenerSet<T>(): ListenerSet<T> {
  const fns = new Set<(payload: T) => void>();
  return {
    add(fn: (payload: T) => void): () => void {
      fns.add(fn);
      return () => {
        fns.delete(fn);
      };
    },
    clear(): void {
      fns.clear();
    },
    emit(payload: T, onError: (err: unknown) => void): void {
      // 遍历快照：监听器在回调里退订（改集合）也安全
      for (const fn of [...fns]) {
        try {
          fn(payload);
        } catch (err) {
          // onError 本身也不许把异常漏回发射点（onError 通常走 logger.warn，
          // 这里兜一层是「绝不向外抛」的硬保证）
          try {
            onError(err);
          } catch (reportErr) {
            logger.debug('监听器异常上报失败（忽略）', {
              error: reportErr instanceof Error ? reportErr.message : String(reportErr),
            });
          }
        }
      }
    },
  };
}
