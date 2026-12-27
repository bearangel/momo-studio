import { readonlyDenyExcerpt } from '../../hub/run-policy';

const readonlySessions = new Set<string>();
const denied = new Map<string, Array<{ excerpt: string; at: number }>>();
const TTL_MS = 15 * 60 * 1000;

export function markSessionReadonly(sessionId: string, on: boolean): void {
  if (on) readonlySessions.add(sessionId);
  else readonlySessions.delete(sessionId);
}
export function isReadonlySession(sessionId: string): boolean { return readonlySessions.has(sessionId); }
export function recordReadonlyDenied(sessionId: string, command: string): void {
  const queue = denied.get(sessionId) ?? [];
  queue.push({ excerpt: readonlyDenyExcerpt(command), at: Date.now() });
  denied.set(sessionId, queue);
}
export function __pushReadonlyDeniedForTest(sessionId: string, command: string): void { recordReadonlyDenied(sessionId, command); }
export function consumeReadonlyDenied(sessionId: string): string[] {
  const queue = denied.get(sessionId) ?? [];
  denied.delete(sessionId);
  return queue.filter((item) => Date.now() - item.at <= TTL_MS).map((item) => item.excerpt);
}
export function __resetReadonlyForTest(): void { readonlySessions.clear(); denied.clear(); }
