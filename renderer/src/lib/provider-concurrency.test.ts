// renderer/src/lib/provider-concurrency.test.ts
//
// 并发上限纯转换函数的行为测试（派发按供应商并发上限 spec §5.2）：
// - 留空（空串 / 纯空白）→ null（按默认值 3 生效）
// - 其余 → Number(raw)（可能是 NaN，由主进程校验拒绝——渲染层不判范围）
// - isMaxConcurrencyError：按错误消息里包含常量文案识别该字段的校验错误
import { describe, it, expect } from 'vitest';
import { MAX_CONCURRENCY_ERROR_TEXT, isMaxConcurrencyError, toMaxConcurrencyInput } from './provider-concurrency';

describe('provider-concurrency', () => {
  it('toMaxConcurrencyInput：空与纯空白返回 null，其余返回 Number(raw)；isMaxConcurrencyError 按常量文案识别', () => {
    expect(toMaxConcurrencyInput('')).toBeNull();
    expect(toMaxConcurrencyInput('   ')).toBeNull();
    expect(toMaxConcurrencyInput(' 7 ')).toBe(7);
    expect(toMaxConcurrencyInput('abc')).toBeNaN();
    // isMaxConcurrencyError：错误消息含常量文案 → 真；无关错误 → 假
    expect(isMaxConcurrencyError(new Error(MAX_CONCURRENCY_ERROR_TEXT))).toBe(true);
    expect(isMaxConcurrencyError(new Error('供应商名称已存在'))).toBe(false);
  });
});
