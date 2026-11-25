// renderer/src/lib/relative-time.ts
//
// 相对时间格式化单源（P4 评审修复：自 LaneBlock.tsx 迁出——组件已随 P4 清场
// 删除，唯一生产消费方 RunChainCard 改从本文件引入）。
// updatedAt 距 now 的「N 秒/分钟/小时前」口径：<60s 秒 / <60m 分 / 其余小时。
// 静态计算、无内部状态，推送驱动刷新。

/** updatedAt 相对时间：<60s 秒 / <60m 分 / 其余小时（静态计算，推送驱动刷新）。
 *  C3 T2 导出供 RunChainCard 复用（面板链卡耗时同口径单源）。 */
export function formatAgoLabel(now: number, updatedAt: number): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}
