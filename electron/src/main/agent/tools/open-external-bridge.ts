// electron/src/main/agent/tools/open-external-bridge.ts
//
// 沙箱「打开外部应用」申请的子进程侧 IPC 桥（2026-12-24 设计 §5.4 / §5.7）。
// 申请工具（OpenExternalTools）在 runtime 子进程执行，卡片与授权真相源在主进程——
// 本桥把申请代理为 process.send 往返，由主进程 runtime-spawner 分发到
// sandbox/open-external.ts 的 handleOpenExternalRequest：
//   child → main: { type: 'open-external:request', requestId, streamSessionId, target, reason? }
//   main → child: { type: 'open-external:result', requestId, outcome }
//
// 错误路径铁律（照抄 net-trust-bridge / browser-ipc-bridge）：
//   - 子进程侧等待预算 = 主进程等待上限 OPEN_EXTERNAL_WAIT_MS + 30s 余量
//   - 超时 reject 中文文案并清在途（迟到结果按未知 requestId 静默忽略）
//   - process.send 不可用（非 fork 环境，如直跑单测）立即 reject，绝不挂等
//   - process.send 必须以方法调用形式发送（真实 Node 读 this.connected）
//   - signal 触发时清在途并以 AbortError 拒绝；已 settled 的不重复
//   - 应答形状非法（outcome 缺失 / 形状不对）→ reject 中文文案，不崩
//
// 零 electron 值依赖（runtime 子进程可达；runtime-child-electron-isolation 把守）。
import { randomUUID } from 'node:crypto';
import {
  OPEN_EXTERNAL_REQUEST_TYPE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_WAIT_MS,
  type OpenExternalOutcome,
} from '../../sandbox/open-external-protocol';

/** 超时中文文案（同时覆盖「主进程未接线」情形——两态对子进程不可区分） */
const TIMEOUT_MESSAGE = '打开外部应用申请无响应（主进程未接线或超时）';

/** process.send 缺失文案（非 fork 环境直接跑 runtime-entry / 直跑工具单测的场景） */
const NO_SEND_MESSAGE = '打开外部应用申请不可用（process.send 缺失：非 fork 子进程环境）';

/** 应答形状非法文案（主进程返回了无法识别的结果——不能让调用方悬着） */
const BAD_RESULT_MESSAGE = '打开外部应用申请应答格式非法（outcome 缺失或形状不对）';

/** 子进程侧等待预算：主进程 10 分钟等待上限 + 30 秒余量（设计 §5.4） */
const BRIDGE_TIMEOUT_MS = OPEN_EXTERNAL_WAIT_MS + 30_000;

/** 合法的失败原因集合（与协议叶子的 OpenExternalOutcome 失败分支一一对应） */
const FAILURE_REASONS: ReadonlySet<string> = new Set([
  'denied',
  'timeout',
  'no-window',
  'runtime-exit',
  'superseded',
  'readonly',
  'session-gone',
  'bad-request',
]);

interface PendingEntry {
  readonly resolve: (outcome: OpenExternalOutcome) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
  /** 摘掉 signal 的 abort 监听（结算后不留监听器） */
  readonly detachAbort: () => void;
}

/** requestId → 在途申请（进程级单例——每次申请一个随机 UUID，真实唯一） */
const pending = new Map<string, PendingEntry>();

function createAbortError(): Error {
  const err = new Error('打开外部应用申请已被中断');
  err.name = 'AbortError';
  return err;
}

function isOpenExternalOutcome(value: unknown): value is OpenExternalOutcome {
  if (typeof value !== 'object' || value === null) return false;
  const o = value as Record<string, unknown>;
  if (o['ok'] === true) {
    if (o['kind'] === 'not-applicable') return true;
    if (o['kind'] === 'allowed') {
      return (
        (o['scope'] === 'session' || o['scope'] === 'always') &&
        typeof o['already'] === 'boolean'
      );
    }
    return false;
  }
  if (o['ok'] === false) {
    return (
      typeof o['reason'] === 'string' &&
      FAILURE_REASONS.has(o['reason']) &&
      typeof o['message'] === 'string'
    );
  }
  return false;
}

/** 从在途表取下并清定时器 / abort 监听（未命中返回 undefined） */
function takePending(requestId: string): PendingEntry | undefined {
  const entry = pending.get(requestId);
  if (!entry) return undefined;
  clearTimeout(entry.timer);
  entry.detachAbort();
  pending.delete(requestId);
  return entry;
}

/**
 * 发送一次 open-external:request 并等待主进程的 open-external:result。
 * requestId 单点生成（randomUUID）沿线透传——主进程应答按 requestId 原样回带。
 * payload.reason 缺席时不带键（线协议契约锁）。
 */
export function requestOpenExternal(
  payload: { streamSessionId: string; target: string; reason?: string },
  signal?: AbortSignal,
): Promise<OpenExternalOutcome> {
  return new Promise<OpenExternalOutcome>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (typeof process.send !== 'function') {
      reject(new Error(NO_SEND_MESSAGE));
      return;
    }
    const requestId = randomUUID();
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const onAbort = (): void => {
      const entry = takePending(requestId);
      if (!entry) return;
      entry.reject(createAbortError());
    };
    const timer = setTimeout(() => {
      const entry = takePending(requestId);
      if (!entry) return;
      entry.reject(new Error(TIMEOUT_MESSAGE));
    }, BRIDGE_TIMEOUT_MS);
    timer.unref?.();
    const detachAbort = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    pending.set(requestId, {
      resolve: (outcome) => finish(() => resolve(outcome)),
      reject: (err) => finish(() => reject(err)),
      timer,
      detachAbort,
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // 必须以 process.send(...) 方法调用形式发送：Node 内部实现读取 this.connected，
      // 解构后裸调用在严格模式下 this=undefined 直接抛错（2.0.0 主机验收 P0-1 教训）
      process.send({
        type: OPEN_EXTERNAL_REQUEST_TYPE,
        requestId,
        streamSessionId: payload.streamSessionId,
        target: payload.target,
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
      });
    } catch (err) {
      const entry = takePending(requestId);
      if (!entry) return;
      entry.reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * 消费主进程应答（runtime-entry 的 createTaskMessageListener 分发到此）。
 * 按 requestId 派发到在途表；outcome 形状非法时 reject 中文文案。未知 requestId
 * （迟到 / 重复 / 跨桥残留）静默忽略——不崩不误伤在途请求。
 */
export function handleOpenExternalResult(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as { type?: unknown; requestId?: unknown; outcome?: unknown };
  if (m.type !== OPEN_EXTERNAL_RESULT_TYPE || typeof m.requestId !== 'string') return;
  const entry = takePending(m.requestId);
  if (!entry) return;
  if (!isOpenExternalOutcome(m.outcome)) {
    entry.reject(new Error(BAD_RESULT_MESSAGE));
    return;
  }
  entry.resolve(m.outcome);
}

// 测试后门（单测清在途表 / 断言泄漏）
export function __pendingOpenExternalCountForTest(): number {
  return pending.size;
}

export function __resetOpenExternalBridgeForTest(): void {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.detachAbort();
  }
  pending.clear();
}
