import type { PermissionPathAllow, PermissionPathTarget, PermissionResourceKind, PermissionResourceView, PermissionScope } from './types';

export const PERMISSION_REQUEST_TYPE = 'permission:request';
export const PERMISSION_RESULT_TYPE = 'permission:result';
export const PERMISSION_WAIT_MS = 600_000;
export const PERMISSION_SCOPES: readonly PermissionScope[] = ['once', 'session', 'workspace', 'forever'];
export interface PermissionChildRequest {
  type: typeof PERMISSION_REQUEST_TYPE; requestId: string; streamSessionId: string;
  workspaceId?: string; toolName: string; command?: string; resource: PermissionResourceView;
}
export type PermissionDecision =
  | { kind: 'allow'; scope: PermissionScope; allows: PermissionPathAllow[] }
  | { kind: 'deny'; reason: 'denied' | 'timeout' | 'readonly' | 'hard' | 'no-window' | 'invalid' | 'runtime-exit' | 'error'; message: string; hard?: boolean };
export interface PermissionChildResult { type: typeof PERMISSION_RESULT_TYPE; requestId: string; decision: PermissionDecision }
const reasons = ['denied', 'timeout', 'readonly', 'hard', 'no-window', 'invalid', 'runtime-exit', 'error'] as const;
const kinds: readonly PermissionResourceKind[] = ['file_read', 'file_write', 'external_directory', 'command', 'network', 'open_external'];
function record(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }
function match(v: unknown): v is 'exact' | 'subtree' { return v === 'exact' || v === 'subtree'; }
export function isPermissionScope(v: unknown): v is PermissionScope { return typeof v === 'string' && PERMISSION_SCOPES.some((s) => s === v); }
export function normalizePermissionDecision(raw: unknown): PermissionDecision | null {
  if (!record(raw)) return null;
  if (raw.kind === 'allow' && isPermissionScope(raw.scope) && Array.isArray(raw.allows)) {
    const allows: PermissionPathAllow[] = [];
    for (const item of raw.allows) {
      if (!record(item) || typeof item.path !== 'string' || !match(item.match)) return null;
      allows.push({ path: item.path, match: item.match });
    }
    return { kind: 'allow', scope: raw.scope, allows };
  }
  if (raw.kind === 'deny' && typeof raw.reason === 'string' && reasons.some((r) => r === raw.reason) && typeof raw.message === 'string' && (raw.hard === undefined || typeof raw.hard === 'boolean')) {
    const reason = reasons.find((r) => r === raw.reason);
    if (!reason) return null;
    return { kind: 'deny', reason, message: raw.message, ...(raw.hard === undefined ? {} : { hard: raw.hard }) };
  }
  return null;
}
export function normalizePermissionChildRequest(raw: unknown): PermissionChildRequest | null {
  if (!record(raw) || raw.type !== PERMISSION_REQUEST_TYPE || typeof raw.requestId !== 'string' || !raw.requestId || typeof raw.streamSessionId !== 'string' || typeof raw.toolName !== 'string' || (raw.workspaceId !== undefined && typeof raw.workspaceId !== 'string') || (raw.command !== undefined && typeof raw.command !== 'string') || !record(raw.resource)) return null;
  const r = raw.resource;
  const kind = kinds.find((k) => k === r.kind);
  if (!kind || !Array.isArray(r.targets) || (r.command !== undefined && typeof r.command !== 'string') || (r.host !== undefined && typeof r.host !== 'string')) return null;
  const targets: PermissionPathTarget[] = [];
  for (const t of r.targets) {
    if (!record(t) || typeof t.display !== 'string' || typeof t.canonical !== 'string' || !match(t.match)) return null;
    targets.push({ display: t.display, canonical: t.canonical, match: t.match });
  }
  let diff: PermissionResourceView['diff'];
  if (r.diff !== undefined) {
    if (!record(r.diff) || typeof r.diff.text !== 'string' || typeof r.diff.truncated !== 'boolean') return null;
    diff = { text: r.diff.text, truncated: r.diff.truncated };
  }
  return { type: PERMISSION_REQUEST_TYPE, requestId: raw.requestId, streamSessionId: raw.streamSessionId, toolName: raw.toolName, ...(raw.workspaceId === undefined ? {} : { workspaceId: raw.workspaceId }), ...(raw.command === undefined ? {} : { command: raw.command }), resource: { kind, targets, ...(r.command === undefined ? {} : { command: r.command }), ...(r.host === undefined ? {} : { host: r.host }), ...(diff === undefined ? {} : { diff }) } };
}
