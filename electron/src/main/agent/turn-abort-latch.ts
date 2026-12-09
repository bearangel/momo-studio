// electron/src/main/agent/turn-abort-latch.ts
//
// 回合起点的停止闩（设计 2026-12-09 mcp-session-recovery · R16 / G4）。
//
// 为什么需要它：runTaskChatLoop 的回合起点要补做启动时失败的 MCP 工具发现
// （refreshFailedMcpDiscovery），服务器挂起不响应时这段等待最长 30 秒；而处理
// abort 的监听器在 runChatLoop 内部才注册。等待期间点停止的消息会丢，落到
// 主进程 5 秒强杀——常驻 runtime 进程上并发的其它回合会被一起杀掉。
//
// 闩在等待开始前装上：只认「type === 'abort' 且 streamSessionId 等于本流」的
// 消息（与 runChatLoop 内部 abortListener 同一匹配纪律），命中即中止自己的
// 信号；调用方把信号交给等待与 runChatLoop 的外部中止参数（既有「已中断」
// 路径），等待结束（无论是否中止）都要 detach 摘除。
//
// 叶子模块：不 import 任何业务模块，只碰 process 的消息通道。

export interface TurnAbortLatch {
  /** 只会在本流收到 abort 时中止；交给等待与 runChatLoop 的第 7 参 */
  readonly signal: AbortSignal;
  /** 摘除监听器（幂等）；等待结束后调用 */
  detach(): void;
}

/** 只认「type === 'abort' 且 streamSessionId 等于本流」的消息；命中即 abort */
export function createTurnAbortLatch(streamSessionId: string): TurnAbortLatch {
  const controller = new AbortController();
  const listener = (msg: unknown): void => {
    const m = msg as { type?: string; streamSessionId?: string };
    if (m.type !== 'abort' || m.streamSessionId !== streamSessionId) return;
    controller.abort();
  };
  process.on('message', listener);
  return {
    signal: controller.signal,
    detach(): void {
      process.off('message', listener);
    },
  };
}
