// renderer/src/lib/renderer-error-forwarding.test.ts
//
// 渲染层未捕获错误 / 未处理 Promise 拒绝转发（2026-12-24）：
//   - window error → [renderer-error] 带位置与堆栈；资源加载失败（无 message 无 error）不转
//   - unhandledrejection → [renderer-unhandledrejection]（Error / 字符串 / 对象 / 循环引用）
//   - main.tsx 接线锁（installRendererErrorForwarding 必在 createRoot 前调用）
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  formatRendererErrorEvent,
  formatRendererRejection,
  installRendererErrorForwarding,
  type ErrorForwardTarget,
} from './renderer-error-forwarding';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('formatRendererErrorEvent', () => {
  it('message + 位置 + Error 堆栈', () => {
    const err = new Error('boom');
    const text = formatRendererErrorEvent({
      message: 'boom',
      filename: 'http://localhost:5173/src/a.tsx',
      lineno: 3,
      colno: 5,
      error: err,
    });
    expect(text).toContain('[renderer-error] boom (http://localhost:5173/src/a.tsx:3:5)');
    expect(text).toContain(err.stack!);
  });

  it('无 message 但有 error 对象 → 用 error 描述；无 message 无 error（资源加载失败）→ null', () => {
    const text = formatRendererErrorEvent({ error: new Error('only-error') });
    expect(text).toContain('[renderer-error]');
    expect(text).toContain('only-error');
    expect(formatRendererErrorEvent({})).toBeNull();
    expect(formatRendererErrorEvent({ message: '', error: null })).toBeNull();
  });
});

describe('formatRendererRejection', () => {
  it('Error → 堆栈；字符串原样；对象 JSON；循环引用兜底 String', () => {
    const err = new Error('rejected');
    const fromError = formatRendererRejection(err);
    expect(fromError).toContain('[renderer-unhandledrejection]');
    expect(fromError).toContain(err.stack!);
    expect(formatRendererRejection('oops')).toBe('[renderer-unhandledrejection] oops');
    expect(formatRendererRejection({ code: 7 })).toBe('[renderer-unhandledrejection] {"code":7}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatRendererRejection(circular)).toContain('[renderer-unhandledrejection]');
  });
});

describe('installRendererErrorForwarding', () => {
  it('error → console.error；资源错误忽略；unhandledrejection → console.error', () => {
    const listeners = new Map<string, Array<(ev: Event) => void>>();
    const target: ErrorForwardTarget = {
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        if (typeof listener !== 'function') return;
        const list = listeners.get(type) ?? [];
        list.push(listener as (ev: Event) => void);
        listeners.set(type, list);
      },
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    installRendererErrorForwarding(target);

    const emit = (type: string, ev: unknown): void => {
      for (const listener of listeners.get(type) ?? []) listener(ev as Event);
    };

    emit('error', { message: 'x', filename: 'f.ts', lineno: 1, colno: 2 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toBe('[renderer-error] x (f.ts:1:2)');

    emit('error', {});
    expect(spy).toHaveBeenCalledTimes(1);

    emit('unhandledrejection', { reason: 'oops' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(spy.mock.calls[1]![0])).toBe('[renderer-unhandledrejection] oops');
  });

  it('main.tsx 接线锁：createRoot 之前调用 installRendererErrorForwarding()', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../main.tsx'), 'utf8');
    const installAt = src.indexOf('installRendererErrorForwarding();');
    const rootAt = src.indexOf('ReactDOM.createRoot(');
    expect(installAt).toBeGreaterThan(-1);
    expect(rootAt).toBeGreaterThan(-1);
    expect(installAt).toBeLessThan(rootAt);
  });
});
