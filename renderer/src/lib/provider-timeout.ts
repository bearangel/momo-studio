// renderer/src/lib/provider-timeout.ts
//
// 供应商流空闲超时（migration 096，模型供应商流空闲超时可配置 spec §6.2）的纯常量与转换，
// 不依赖 React。校验只在主进程（provider-crud.ts 的 parseStreamIdleTimeoutSec，单一来源）：
// 数字输入框的原生校验会先把越界值拦下、主进程收不到，所以界面用文本框
// （type="text" inputMode="numeric"），渲染层只做转换不判范围。渲染层靠
// STREAM_IDLE_TIMEOUT_ERROR_TEXT 识别「该字段的校验错误」（内联显示 vs alert 的分流依据）；
// 与主进程文案逐字一致、以及跨模块默认秒数一致的契约锁在
// electron/tests/agent/provider-stream-idle-timeout-contract.test.ts。

/** 主进程校验失败时的人话错误文案；与主进程逐字一致的契约锁在 electron/tests/agent/provider-stream-idle-timeout-contract.test.ts */
export const STREAM_IDLE_TIMEOUT_ERROR_TEXT = '流空闲超时须为 0（不限制）或 30–3600 的整数（秒）';
/** 输入框留空时的占位 */
export const STREAM_IDLE_TIMEOUT_PLACEHOLDER = '600（默认）';

/** 去掉首尾空白；为空返回 null（按默认 600s 生效，绝不是 0）；否则返回 Number(trimmed)（可能是 NaN），由主进程校验 */
export function toStreamIdleTimeoutInput(raw: string): number | null {
  const trimmed = raw.trim();
  return trimmed === '' ? null : Number(trimmed);
}

/** IPC 抛出的错误是不是流空闲超时字段的校验错误（消息里包含那句文案） */
export function isStreamIdleTimeoutError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
}
