// electron/tests/sandbox/open-external-protocol.test.ts
// 打开外部应用协议叶子（2026-12-26 设计 §8.2）：choice 规范化（legacy always → forever）、
// outcome 校验接受四粒度（once / session / workspace / always）、失败原因集合不变。
import { describe, expect, it } from 'vitest';
import {
  OPEN_EXTERNAL_FAILURE_REASONS,
  isOpenExternalFailureReason,
  isOpenExternalOutcome,
  normalizeOpenExternalChoice,
} from '../../src/main/sandbox/open-external-protocol';

describe('open-external-protocol 四粒度契约', () => {
  it('normalizeOpenExternalChoice：四粒度与大写之外一律 null；legacy always 映射为 forever', () => {
    expect(normalizeOpenExternalChoice('deny')).toBe('deny');
    expect(normalizeOpenExternalChoice('once')).toBe('once');
    expect(normalizeOpenExternalChoice('session')).toBe('session');
    expect(normalizeOpenExternalChoice('workspace')).toBe('workspace');
    expect(normalizeOpenExternalChoice('forever')).toBe('forever');
    expect(normalizeOpenExternalChoice('always')).toBe('forever');
    expect(normalizeOpenExternalChoice('device')).toBeNull();
    expect(normalizeOpenExternalChoice('')).toBeNull();
    expect(normalizeOpenExternalChoice('ONCE')).toBeNull();
    expect(normalizeOpenExternalChoice(null)).toBeNull();
    expect(normalizeOpenExternalChoice(undefined)).toBeNull();
    expect(normalizeOpenExternalChoice(42)).toBeNull();
    expect(normalizeOpenExternalChoice({})).toBeNull();
  });

  it('isOpenExternalOutcome：allowed 接受 once / session / workspace / always 且 already 为布尔；其余拒绝', () => {
    for (const scope of ['once', 'session', 'workspace', 'always'] as const) {
      for (const already of [true, false]) {
        expect(isOpenExternalOutcome({ ok: true, kind: 'allowed', scope, already })).toBe(true);
      }
    }
    expect(isOpenExternalOutcome({ ok: true, kind: 'not-applicable' })).toBe(true);
    for (const reason of OPEN_EXTERNAL_FAILURE_REASONS) {
      expect(
        isOpenExternalOutcome({ ok: false, reason, message: '说明' }),
      ).toBe(true);
    }
    // 永久 scope 的对外取值是 always（不是 forever）；非法形状与畸形输入一律拒绝
    expect(isOpenExternalOutcome({ ok: true, kind: 'allowed', scope: 'forever', already: false })).toBe(false);
    expect(isOpenExternalOutcome({ ok: true, kind: 'allowed', scope: 'device', already: false })).toBe(false);
    expect(isOpenExternalOutcome({ ok: true, kind: 'allowed', scope: 'once', already: 'yes' })).toBe(false);
    expect(isOpenExternalOutcome({ ok: true, kind: 'allowed', scope: 'once' })).toBe(false);
    expect(isOpenExternalOutcome({ ok: true, kind: 'unknown' })).toBe(false);
    expect(isOpenExternalOutcome({ ok: false, reason: 'mystery', message: 'x' })).toBe(false);
    expect(isOpenExternalOutcome({ ok: false, reason: 'denied' })).toBe(false);
    expect(isOpenExternalOutcome(null)).toBe(false);
    expect(isOpenExternalOutcome('allowed')).toBe(false);
  });

  it('失败原因集合保持原八项', () => {
    expect([...OPEN_EXTERNAL_FAILURE_REASONS]).toEqual([
      'denied',
      'timeout',
      'no-window',
      'runtime-exit',
      'superseded',
      'readonly',
      'session-gone',
      'bad-request',
    ]);
    expect(isOpenExternalFailureReason('session-gone')).toBe(true);
    expect(isOpenExternalFailureReason('once')).toBe(false);
  });
});
