// renderer/src/lib/time.ts
//
// 时间格式化单源（2026-11-13 自 MessageFrame 下沉）：消息气泡等展示层共用，
// 消除 lib→components 反向依赖。

/** epoch ms → HH:mm（本地时区） */
export function formatHHmm(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
