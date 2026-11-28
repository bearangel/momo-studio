// electron/tests/agent/provider-max-concurrency-contract.test.ts
//
// 契约锁（momo-test-rules 第 4 条）：主进程 parseMaxConcurrency 的校验文案与
// renderer 的 MAX_CONCURRENCY_ERROR_TEXT 常量逐字一致——渲染层靠这句话识别
// 「该字段的校验错误」（内联显示 vs alert 的分流依据），文案漂移 = 内联错误
// 永远不出现、全部退化成 alert。用 toBe 精确相等，不用 toThrow(字符串)
// （后者是包含匹配，主进程文案多一个字它也放行）。
import { describe, it, expect } from 'vitest';
import { parseMaxConcurrency } from '../../src/main/agent/provider-crud';
import { MAX_CONCURRENCY_ERROR_TEXT } from '../../../renderer/src/lib/provider-concurrency';

describe('provider maxConcurrency 契约', () => {
  it('主进程的校验文案与 renderer 常量逐字一致', () => {
    for (const bad of [65, -1, 2.5, Number.NaN]) {
      let thrown: unknown;
      try {
        parseMaxConcurrency(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(MAX_CONCURRENCY_ERROR_TEXT);
    }
  });
});
