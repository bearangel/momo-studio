// electron/src/main/renderer-diagnostics.ts
//
// 主窗口渲染层诊断转发（2026-12-24 排查「休眠恢复后气泡内容整块消失」时补的
// 观测面）：
//   - console-message：error / warning 落 main.log——此前 dev 主窗口的渲染层
//     报错只进自动打开的 DevTools 窗口，DevTools 一关就没了
//   - render-process-gone / unresponsive：主窗口渲染进程崩溃或无响应也留一条
// 纯观测：不改渲染行为、不拦截消息；输出截断到上限防巨型堆栈写爆 main.log。
import { logger } from './logger';

/** 落盘正文上限（字符）——超长时截断并注明原长 */
export const RENDERER_CONSOLE_MAX_CHARS = 4_000;

/** Electron 33+ console-message 事件形态（详情挂 Event 对象，level 为字符串枚举） */
export interface RendererConsoleEvent {
  level?: unknown;
  message?: unknown;
  lineNumber?: unknown;
  sourceId?: unknown;
}

/** 结构化日志口（测试传替身；生产走 electron-log 的 logger） */
export interface DiagnosticsLog {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** WebContents 的结构性子集（测试替身不必构造 Electron 对象） */
export interface RendererDiagnosticsSource {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface RendererConsoleRecord {
  level: 'warning' | 'error';
  message: string;
  source: string;
  line: number;
}

/**
 * 从 console-message 事件提取要落盘的记录：只收 error / warning；
 * info / debug / 空消息 / 畸形载荷返回 null（不落盘）。
 */
export function pickRendererConsoleRecord(
  ev: RendererConsoleEvent | undefined,
): RendererConsoleRecord | null {
  const level = typeof ev?.level === 'string' ? ev.level : '';
  if (level !== 'error' && level !== 'warning') return null;
  const rawMessage = typeof ev?.message === 'string' ? ev.message : '';
  if (rawMessage === '') return null;
  const message =
    rawMessage.length > RENDERER_CONSOLE_MAX_CHARS
      ? `${rawMessage.slice(0, RENDERER_CONSOLE_MAX_CHARS)}…（已截断，原长 ${rawMessage.length} 字符）`
      : rawMessage;
  return {
    level,
    message,
    source: typeof ev?.sourceId === 'string' ? ev.sourceId : '',
    line: typeof ev?.lineNumber === 'number' ? ev.lineNumber : 0,
  };
}

const defaultLog: DiagnosticsLog = {
  error: (message, meta) => {
    if (meta === undefined) logger.error(message);
    else logger.error(message, meta);
  },
  warn: (message, meta) => {
    if (meta === undefined) logger.warn(message);
    else logger.warn(message, meta);
  },
};

/** 挂载主窗口渲染层诊断转发（console error/warning + 渲染进程崩溃 / 无响应） */
export function attachRendererDiagnostics(
  source: RendererDiagnosticsSource,
  log: DiagnosticsLog = defaultLog,
): void {
  source.on('console-message', (...args: unknown[]) => {
    const rec = pickRendererConsoleRecord(args[0] as RendererConsoleEvent | undefined);
    if (rec === null) return;
    const meta = { source: rec.source, line: rec.line };
    if (rec.level === 'error') log.error(`渲染层错误: ${rec.message}`, meta);
    else log.warn(`渲染层告警: ${rec.message}`, meta);
  });
  source.on('render-process-gone', (...args: unknown[]) => {
    const details = args[1] as { reason?: unknown; exitCode?: unknown } | undefined;
    log.error('主窗口渲染进程退出（render-process-gone）', {
      reason: typeof details?.reason === 'string' ? details.reason : String(details?.reason ?? ''),
      exitCode: typeof details?.exitCode === 'number' ? details.exitCode : null,
    });
  });
  source.on('unresponsive', () => {
    log.warn('主窗口渲染进程无响应（unresponsive）');
  });
}
