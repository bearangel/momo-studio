// 子进程权限桥：请求编号在此生成，并随主进程应答原样返回。
import { randomUUID } from 'node:crypto';
import {
  PERMISSION_REQUEST_TYPE, PERMISSION_RESULT_TYPE, PERMISSION_WAIT_MS,
  normalizePermissionDecision,
  type PermissionChildRequest, type PermissionDecision,
} from '../../sandbox/permissions/protocol';

interface Pending {
  resolve: (decision: PermissionDecision) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  detach: () => void;
}
const pending = new Map<string, Pending>();
let requester: ((input: PermissionChildRequest, signal?: AbortSignal) => Promise<PermissionDecision>) | null = null;

function take(id: string): Pending | undefined {
  const entry = pending.get(id);
  if (!entry) return undefined;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.detach();
  return entry;
}
function aborted(): Error {
  const error = new Error('权限申请已中断');
  error.name = 'AbortError';
  return error;
}
export function requestPermission(
  input: Omit<PermissionChildRequest, 'type' | 'requestId'> & { requestId?: string },
  signal?: AbortSignal,
): Promise<PermissionDecision> {
  if (signal?.aborted) return Promise.reject(aborted());
  const message: PermissionChildRequest = { ...input, type: PERMISSION_REQUEST_TYPE, requestId: randomUUID() };
  if (requester) return requester(message, signal);
  if (typeof process.send !== 'function') return Promise.reject(new Error('权限申请不可用（process.send 缺失）'));
  return new Promise((resolve, reject) => {
    const id = message.requestId;
    const onAbort = (): void => { take(id)?.reject(aborted()); };
    const timer = setTimeout(() => { take(id)?.reject(new Error('权限申请无响应（主进程未接线或超时）')); }, PERMISSION_WAIT_MS + 30_000);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer, detach: () => signal?.removeEventListener('abort', onAbort) });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // 必须保留 process 的 this 绑定。
      process.send!(message);
    } catch (error) {
      take(id)?.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}
export function handlePermissionResult(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const value = msg as { type?: unknown; requestId?: unknown; decision?: unknown };
  if (value.type !== PERMISSION_RESULT_TYPE || typeof value.requestId !== 'string') return;
  const entry = take(value.requestId);
  if (!entry) return;
  const decision = normalizePermissionDecision(value.decision);
  if (!decision) entry.reject(new Error('权限申请应答格式非法'));
  else entry.resolve(decision);
}
export function __resetPermissionBridgeForTest(): void {
  for (const id of pending.keys()) take(id);
  requester = null;
}
export function __setPermissionRequesterForTest(fn: typeof requester): void { requester = fn; }
