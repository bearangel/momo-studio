// electron/tests/agent/provider-stream-idle-timeout-contract.test.ts
//
// 契约锁（momo-test-rules 第 4 条）：
// 1. 主进程 parseStreamIdleTimeoutSec 的校验文案与 renderer 的 STREAM_IDLE_TIMEOUT_ERROR_TEXT
//    常量逐字一致——渲染层靠这句话识别「该字段的校验错误」（内联显示 vs alert 的分流依据），
//    文案漂移 = 内联错误永远不出现、全部退化成 alert。用 toBe 精确相等，不用 toThrow(字符串)
//    （后者是包含匹配，主进程文案多一个字它也放行）。
// 2. 跨模块默认秒数一致性：provider-crud.ts 与 llm-provider.ts 的默认秒数常量、毫秒换算
//    及渲染层留空占位符单源对齐，防止只改一侧造成默认值漂移。
// 3. 渲染层纯转换 toStreamIdleTimeoutInput 与错误识别 isStreamIdleTimeoutError 的行为契约
//    （特别是空串 / 纯空白必须返回 null 而绝不是 0，避免把「留空按默认 600s」误送成「0 不限制」）。
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_SEC as CRUD_DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
  parseStreamIdleTimeoutSec,
} from '../../src/main/agent/provider-crud';
import {
  DEFAULT_STREAM_IDLE_TIMEOUT_SEC as LLM_DEFAULT_STREAM_IDLE_TIMEOUT_SEC,
  STREAM_IDLE_TIMEOUT_MS,
} from '../../src/main/agent/llm-provider';
import {
  STREAM_IDLE_TIMEOUT_ERROR_TEXT,
  STREAM_IDLE_TIMEOUT_PLACEHOLDER,
  toStreamIdleTimeoutInput,
  isStreamIdleTimeoutError,
} from '../../../renderer/src/lib/provider-timeout';
import { MAX_CONCURRENCY_ERROR_TEXT } from '../../../renderer/src/lib/provider-concurrency';

describe('provider streamIdleTimeoutSec 跨端契约', () => {
  it('主进程 parseStreamIdleTimeoutSec 抛出的校验文案与 renderer 常量逐字一致', () => {
    for (const bad of [-1, 1, 29, 3601, 30.5, Number.NaN]) {
      let thrown: unknown;
      try {
        parseStreamIdleTimeoutSec(bad);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
    }
  });

  it('跨模块默认值一致：provider-crud / llm-provider 默认秒数、毫秒换算与渲染层占位符对齐', () => {
    expect(CRUD_DEFAULT_STREAM_IDLE_TIMEOUT_SEC).toBe(LLM_DEFAULT_STREAM_IDLE_TIMEOUT_SEC);
    expect(STREAM_IDLE_TIMEOUT_MS).toBe(LLM_DEFAULT_STREAM_IDLE_TIMEOUT_SEC * 1000);
    expect(STREAM_IDLE_TIMEOUT_PLACEHOLDER).toBe(`${CRUD_DEFAULT_STREAM_IDLE_TIMEOUT_SEC}（默认）`);
  });

  it('toStreamIdleTimeoutInput：空与纯空白返回 null（绝不是 0），合法数字字符串与非数字原样转 Number 交主进程校验', () => {
    expect(toStreamIdleTimeoutInput('')).toBeNull();
    expect(toStreamIdleTimeoutInput('   ')).toBeNull();
    expect(toStreamIdleTimeoutInput('0')).toBe(0);
    expect(toStreamIdleTimeoutInput(' 1800 ')).toBe(1800);
    expect(toStreamIdleTimeoutInput('abc')).toBeNaN();
  });

  it('isStreamIdleTimeoutError：匹配 IPC 包装后的流空闲超时校验错误，拒绝无关错误（含并发上限错误）', () => {
    expect(
      isStreamIdleTimeoutError(
        new Error(`Error invoking remote method 'provider:update': Error: ${STREAM_IDLE_TIMEOUT_ERROR_TEXT}`),
      ),
    ).toBe(true);
    expect(isStreamIdleTimeoutError(new Error(MAX_CONCURRENCY_ERROR_TEXT))).toBe(false);
    expect(isStreamIdleTimeoutError(new Error('供应商名称已存在'))).toBe(false);
    expect(isStreamIdleTimeoutError('其他文本错误')).toBe(false);
  });
});
