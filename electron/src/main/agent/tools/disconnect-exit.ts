// electron/src/main/agent/tools/disconnect-exit.ts
//
// runtime 子进程 IPC disconnect 收尾处理器（设计 D11）：
// 主进程被任务管理器强杀或崩溃时，child IPC 通道会触发 'disconnect' 事件。
// 本模块负责在有限预算内同步清掉子进程自己登记的全部后台命令（保留的服务也收，
// 应用重启即全部回收），最后调用 exit(0) 退出，避免 runtime 及其衍生进程独活。
//
// 依赖约束：运行在 runtime 子进程侧，零业务依赖，绝不导入 'electron' 或主进程模块。

/** IPC disconnect 收尾清理总预算（毫秒） */
export const DISCONNECT_CLEANUP_BUDGET_MS = 3000;

export interface DisconnectExitDeps {
  listAll: () => Array<{ pgid: number | null }>;
  killByPid: (pid: number) => void;
  exit: (code: number) => void;
  now?: () => number;
}

/**
 * 构造 IPC disconnect 事件处理器：
 * - 防重入：重复触发时仅执行一次；
 * - 延迟取时钟：构造时不消耗预算，真正触发时才取起点 t0；
 * - 过滤与去重：跳过 null / 非正整数 pgid，同一 pgid 只杀一次；
 * - 预算保护：每条杀之前检查 now() - t0 >= DISCONNECT_CLEANUP_BUDGET_MS，到点即停；
 * - 兜底退出：单条 kill 抛错不阻断后续，listAll 抛错也在 finally 中以 0 退出。
 */
export function createDisconnectHandler(deps: DisconnectExitDeps): () => void {
  let handled = false;
  return () => {
    if (handled) return;
    handled = true;
    const now = deps.now ?? (() => Date.now());
    try {
      const t0 = now();
      const killed = new Set<number>();
      for (const item of deps.listAll()) {
        const { pgid } = item;
        if (pgid === null || !Number.isInteger(pgid) || pgid <= 0) continue;
        if (killed.has(pgid)) continue;
        if (now() - t0 >= DISCONNECT_CLEANUP_BUDGET_MS) break;
        killed.add(pgid);
        try {
          deps.killByPid(pgid);
        } catch {
          // 进程可能已退出或无权终止，静默忽略并继续清理其余条目
        }
      }
    } catch {
      // listAll 或时钟异常也不得阻塞子进程退出
    } finally {
      deps.exit(0);
    }
  };
}
