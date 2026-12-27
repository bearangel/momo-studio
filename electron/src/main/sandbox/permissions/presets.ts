import type { PermissionEffect, PermissionPreset, PermissionResourceKind } from './types';

export function presetDefaults(preset: PermissionPreset): Record<PermissionResourceKind, PermissionEffect> {
  switch (preset) {
    case 'read-only': return { file_read: 'deny', file_write: 'deny', external_directory: 'deny', command: 'allow', network: 'deny', open_external: 'deny' };
    case 'workspace': return { file_read: 'ask', file_write: 'ask', external_directory: 'ask', command: 'allow', network: 'allow', open_external: 'ask' };
    case 'broad': return { file_read: 'allow', file_write: 'allow', external_directory: 'allow', command: 'allow', network: 'allow', open_external: 'ask' };
    case 'full-allow': return { file_read: 'allow', file_write: 'allow', external_directory: 'allow', command: 'allow', network: 'allow', open_external: 'allow' };
  }
}
export function normalizePermissionMode(raw: unknown): 'read-only' | 'workspace' | 'broad' {
  return raw === 'read-only' || raw === 'broad' || raw === 'workspace' ? raw : 'workspace';
}
