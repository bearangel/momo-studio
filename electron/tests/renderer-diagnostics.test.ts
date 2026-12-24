// electron/tests/renderer-diagnostics.test.ts
//
// 主窗口渲染层诊断转发（2026-12-24）：
//   - console-message：error / warning 落 main.log（info / debug / 空消息不落）
//   - 超长正文截断（防巨型堆栈写爆 main.log）
//   - render-process-gone / unresponsive 各留一条
//   - window.ts 接线锁（createMainWindow 必须挂 attachRendererDiagnostics）
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  attachRendererDiagnostics,
  pickRendererConsoleRecord,
  RENDERER_CONSOLE_MAX_CHARS,
  type DiagnosticsLog,
  type RendererDiagnosticsSource,
} from '../src/main/renderer-diagnostics';

class FakeWebContents implements RendererDiagnosticsSource {
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(listener);
    this.handlers.set(event, list);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.handlers.get(event) ?? []) listener(...args);
  }
}

function makeLog(): { log: DiagnosticsLog; error: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  const error = vi.fn();
  const warn = vi.fn();
  return { log: { error, warn }, error, warn };
}

describe('pickRendererConsoleRecord', () => {
  it('只收 error / warning；info / debug / 空消息 / 畸形载荷不落', () => {
    expect(pickRendererConsoleRecord(undefined)).toBeNull();
    expect(pickRendererConsoleRecord({})).toBeNull();
    expect(pickRendererConsoleRecord({ level: 'info', message: 'x' })).toBeNull();
    expect(pickRendererConsoleRecord({ level: 'debug', message: 'x' })).toBeNull();
    expect(pickRendererConsoleRecord({ level: 'error', message: '' })).toBeNull();
    expect(pickRendererConsoleRecord({ level: 'error', message: 42 })).toBeNull();
    expect(
      pickRendererConsoleRecord({
        level: 'error',
        message: 'boom',
        sourceId: 'http://localhost:5173/src/a.tsx',
        lineNumber: 12,
      }),
    ).toEqual({ level: 'error', message: 'boom', source: 'http://localhost:5173/src/a.tsx', line: 12 });
    expect(pickRendererConsoleRecord({ level: 'warning', message: 'careful' })).toEqual({
      level: 'warning',
      message: 'careful',
      source: '',
      line: 0,
    });
  });

  it('超长正文截断到上限并注明原长', () => {
    const raw = 'x'.repeat(RENDERER_CONSOLE_MAX_CHARS + 1000);
    const rec = pickRendererConsoleRecord({ level: 'error', message: raw });
    expect(rec).not.toBeNull();
    expect(rec!.message.startsWith('x'.repeat(RENDERER_CONSOLE_MAX_CHARS))).toBe(true);
    expect(rec!.message).toContain(`已截断，原长 ${raw.length} 字符`);
    expect(rec!.message.length).toBeLessThan(raw.length);
  });

  it('恰好等于上限不截断、不加注记', () => {
    const raw = 'y'.repeat(RENDERER_CONSOLE_MAX_CHARS);
    const rec = pickRendererConsoleRecord({ level: 'error', message: raw });
    expect(rec!.message).toBe(raw);
  });
});

describe('attachRendererDiagnostics', () => {
  it('console-message error → log.error；warning → log.warn；info 忽略', () => {
    const wc = new FakeWebContents();
    const { log, error, warn } = makeLog();
    attachRendererDiagnostics(wc, log);

    wc.emit('console-message', {
      level: 'error',
      message: 'boom',
      sourceId: 'http://localhost:5173/src/a.tsx',
      lineNumber: 12,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith('渲染层错误: boom', {
      source: 'http://localhost:5173/src/a.tsx',
      line: 12,
    });

    wc.emit('console-message', { level: 'warning', message: 'warned' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('渲染层告警: warned', { source: '', line: 0 });

    wc.emit('console-message', { level: 'info', message: 'ignore me' });
    wc.emit('console-message', { level: 'debug', message: 'ignore me too' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('render-process-gone → log.error；unresponsive → log.warn', () => {
    const wc = new FakeWebContents();
    const { log, error, warn } = makeLog();
    attachRendererDiagnostics(wc, log);

    wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 9 });
    expect(error).toHaveBeenCalledWith('主窗口渲染进程退出（render-process-gone）', {
      reason: 'crashed',
      exitCode: 9,
    });

    wc.emit('render-process-gone', {});
    expect(error).toHaveBeenCalledWith('主窗口渲染进程退出（render-process-gone）', {
      reason: '',
      exitCode: null,
    });

    wc.emit('unresponsive');
    expect(warn).toHaveBeenCalledWith('主窗口渲染进程无响应（unresponsive）');
  });
});

describe('window.ts 接线锁', () => {
  it('createMainWindow 挂载 attachRendererDiagnostics(win.webContents)', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../src/main/window.ts'), 'utf8');
    expect(src).toContain("import { attachRendererDiagnostics } from './renderer-diagnostics'");
    expect(src).toContain('attachRendererDiagnostics(win.webContents)');
  });
});
