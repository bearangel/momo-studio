// electron/src/main/agent/tools/proc-group-report.ts
//
// runtime 子进程 → 主进程的进程组登记与退出上报（线协议发送端）。
//
// 设计约束：
//   - 运行在 runtime 子进程内，零业务依赖，严禁 import sandbox/process-registry、
//     win-process-ownership 或 electron。
//   - process.send 必须以方法调用形式触发（保留 this === process，Node 内部读取
//     this.connected）；非 fork 环境（单测 / 直跑）下 process.send 为 undefined，
//     可选链调用静默 no-op。
//   - 通道已断或写入抛错时一律静默降级：既不打断 spawn 后的监听挂载与 exit 清理，
//     也不因缺异步错误回调而引发未捕获的 process 'error' 事件。
//   - 两处 bash spawn 点（shell-tools.ts 与 shell-background.ts）共用本模块，不手写消息。

/**
 * 静默发送进程组 IPC 消息：
 *   - 通道已断开（process.connected === false）直接跳过
 *   - 保留 process.send 的方法调用形式（this === process）
 *   - 传入错误回调吞掉异步写错（对齐 runtime-entry.ts，防止未捕获 'error' 事件）
 *   - try/catch 吞掉同步抛错（EPIPE / ERR_IPC_CHANNEL_CLOSED）
 */
function sendQuietly(msg: Record<string, unknown>): void {
  if (process.connected === false) return;
  try {
    process.send?.(msg, undefined, undefined, () => {});
  } catch {
    // IPC 通道已断或不可写，静默忽略
  }
}

/**
 * 上报新启动的 shell 进程组（spawn 返回且 child.pid 存在时立即调用）。
 *
 * @param streamSessionId 归属回合流 id
 * @param pid 子进程 pid（POSIX detached 下即 pgid；Windows 上即 shell pid，原样放在 pgid 字段）
 * @param spawnCalledAt 调用 spawn() 之前记下的时间戳（epoch 毫秒），供 Windows 归属引擎收紧下界
 */
export function reportProcGroupRegister(streamSessionId: string, pid: number, spawnCalledAt: number): void {
  sendQuietly({
    type: 'proc-group:register',
    streamSessionId,
    pgid: pid,
    spawnCalledAt,
    spawnedAt: Date.now(),
  });
}

/**
 * 上报 shell 进程退出（child.on('exit') 回调开头调用，前台与后台命令均须上报）。
 *
 * @param streamSessionId 归属回合流 id
 * @param pid 子进程 pid（原样放在 pgid 字段）
 */
export function reportProcGroupExit(streamSessionId: string, pid: number): void {
  sendQuietly({
    type: 'proc-group:exit',
    streamSessionId,
    pgid: pid,
    exitedAt: Date.now(),
  });
}
