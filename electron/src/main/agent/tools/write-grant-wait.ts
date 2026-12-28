// electron/src/main/agent/tools/write-grant-wait.ts
// 写门控结果文案（bash 写门控与文件工具权限闸共用，逐字约定）。
// 旧等待循环 / write-grant-denied 广播分发已随权限桥上线退役（Phase 1）：
// 本模块只保留 deny / timeout 的统一文案，不再持有等待状态或订阅表。

/** denied 出口回给 LLM 的统一文案（bash 与文件工具共用，spec §7 逐字） */
export function formatWriteDeniedResult(dirs: string[]): string {
  return `用户已拒绝授权（目录：${dirs.join('、') || '未能定位'}）。请勿重试同一目标；如确需写入请与用户协商其他方案。`;
}

/** timeout 出口文案（F5）：按拒绝收敛但区分成因——agent 知道是超时而非用户意志 */
export function formatWriteTimeoutResult(dirs: string[]): string {
  return `授权等待超时（10 分钟无响应），已按拒绝处理（目录：${dirs.join('、') || '未能定位'}）。请勿原地重试；如确需写入请在回复中说明，等用户主动授权后再试。`;
}
