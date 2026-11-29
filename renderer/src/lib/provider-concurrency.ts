// renderer/src/lib/provider-concurrency.ts
//
// 供应商并发上限（migration 088，派发按供应商并发上限 spec §5.2）的纯常量与转换，
// 不依赖 React。校验只在主进程（provider-crud.ts 的 parseMaxConcurrency，单一来源）：
// 数字输入框的原生校验会先把 65 这类值拦下、主进程收不到，所以界面用文本框，
// 渲染层只做转换不判范围（清单 G10）。渲染层靠 MAX_CONCURRENCY_ERROR_TEXT 识别
// 「该字段的校验错误」（内联显示 vs alert 的分流依据）；与主进程文案逐字一致的
// 契约锁在 electron/tests/agent/provider-max-concurrency-contract.test.ts。

/** 主进程校验失败时的人话错误文案；与主进程逐字一致的契约锁在 electron/tests/agent/provider-max-concurrency-contract.test.ts */
export const MAX_CONCURRENCY_ERROR_TEXT = '并发上限必须是 0–64 的整数（0 = 不限制）';
/** 输入框留空时的占位 */
export const MAX_CONCURRENCY_PLACEHOLDER = '3（默认）';

/** 去掉首尾空白；为空返回 null（按默认值 3 生效）；否则返回 Number(raw)（可能是 NaN），由主进程校验 */
export function toMaxConcurrencyInput(raw: string): number | null {
  const trimmed = raw.trim();
  return trimmed === '' ? null : Number(trimmed);
}

/** IPC 抛出的错误是不是并发上限字段的校验错误（消息里包含那句文案） */
export function isMaxConcurrencyError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(MAX_CONCURRENCY_ERROR_TEXT);
}
