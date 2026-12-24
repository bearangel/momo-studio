// renderer/src/lib/renderer-error-forwarding.ts
//
// 渲染层未捕获异常 / 未处理 Promise 拒绝转发（2026-12-24）：
// 统一经 console.error 带 [renderer-error] / [renderer-unhandledrejection] 前缀
// 输出，主进程 renderer-diagnostics 的 console-message 监听会把它写进 main.log
// （dev 的 DevTools 关掉也不丢）。纯观测：不 preventDefault、不改变错误语义。

/** 结构化事件子集（测试可直接喂普通对象） */
export interface ErrorLikeEvent {
  message?: unknown;
  filename?: unknown;
  lineno?: unknown;
  colno?: unknown;
  error?: unknown;
}

export interface RejectionLikeEvent {
  reason?: unknown;
}

/** 事件来源子集（window 满足；测试传替身） */
export interface ErrorForwardTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

function describeError(value: unknown): string {
  if (value instanceof Error) {
    return typeof value.stack === 'string' && value.stack !== ''
      ? value.stack
      : `${value.name}: ${value.message}`;
  }
  if (typeof value === 'string') return value;
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') return json;
  } catch {
    // 循环引用等不可序列化值走 String 兜底
  }
  return String(value);
}

/** 格式化 window error 事件；资源加载失败（既无 message 也无 error）返回 null 不转发 */
export function formatRendererErrorEvent(ev: ErrorLikeEvent): string | null {
  const message = typeof ev.message === 'string' ? ev.message : '';
  const err = ev.error;
  if (message === '' && (err === undefined || err === null)) return null;
  const file = typeof ev.filename === 'string' ? ev.filename : '';
  const line = typeof ev.lineno === 'number' ? ev.lineno : 0;
  const col = typeof ev.colno === 'number' ? ev.colno : 0;
  const head = message !== '' ? message : describeError(err);
  const stack =
    err instanceof Error && typeof err.stack === 'string' && err.stack !== ''
      ? `\n${err.stack}`
      : '';
  return `[renderer-error] ${head} (${file}:${line}:${col})${stack}`;
}

/** 格式化 unhandledrejection 的 reason */
export function formatRendererRejection(reason: unknown): string {
  return `[renderer-unhandledrejection] ${describeError(reason)}`;
}

/** 安装全局转发（main.tsx 在 createRoot 之前调用一次） */
export function installRendererErrorForwarding(target: ErrorForwardTarget = window): void {
  target.addEventListener('error', (ev) => {
    const text = formatRendererErrorEvent(ev as unknown as ErrorLikeEvent);
    if (text !== null) console.error(text);
  });
  target.addEventListener('unhandledrejection', (ev) => {
    console.error(formatRendererRejection((ev as unknown as RejectionLikeEvent).reason));
  });
}
