export type PermissionEffect = 'allow' | 'ask' | 'deny';
export type PermissionScope = 'once' | 'session' | 'workspace' | 'forever';
export type PermissionPreset = 'read-only' | 'workspace' | 'broad' | 'full-allow';
export type PermissionResourceKind = 'file_read' | 'file_write' | 'external_directory' | 'command' | 'network' | 'open_external';
export interface PermissionPathTarget { display: string; canonical: string; match: 'exact' | 'subtree' }
export interface PermissionPathAllow { path: string; match: 'exact' | 'subtree' }
export interface PermissionResourceView {
  kind: PermissionResourceKind;
  targets: PermissionPathTarget[];
  command?: string;
  diff?: { text: string; truncated: boolean };
  host?: string;
}
export type PermissionRule = { id?: string } & (
  | { type: 'file'; op: 'read' | 'write'; path: string; match?: 'exact' | 'subtree'; effect: PermissionEffect }
  | { type: 'external_directory'; path: string; op?: 'read' | 'write'; effect: PermissionEffect }
  | { type: 'command'; prefix: string; effect: PermissionEffect }
  | { type: 'network'; host: string; port?: number; effect: PermissionEffect }
  | { type: 'open_external'; effect: PermissionEffect }
);
export type PermissionResource =
  | { kind: 'file_read'; path: string }
  | { kind: 'file_write'; path: string }
  | { kind: 'external_directory'; path: string; op?: 'read' | 'write' }
  | { kind: 'command'; command: string }
  | { kind: 'network'; host: string; port?: number }
  | { kind: 'open_external' };
export interface PermissionGrant {
  id: string; effect: 'allow'; resource: PermissionResource;
  match?: 'exact' | 'subtree'; display?: string; createdAt: string; requestId?: string;
}
export interface PermissionRulesDoc {
  version: 1;
  defaults?: Partial<Record<PermissionResourceKind, PermissionEffect>>;
  rules: PermissionRule[];
}
export type HardForbiddenKind = 'credential' | 'system' | 'project_rules';
export interface HardForbiddenHit { kind: HardForbiddenKind; path: string }
