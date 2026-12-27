import { expect, it } from 'vitest';
import { normalizePermissionMode, presetDefaults } from '../../../src/main/sandbox/permissions/presets';

it('模式表及非法模式归一', () => {
  expect(presetDefaults('workspace')).toEqual({ file_read: 'ask', file_write: 'ask', external_directory: 'ask', command: 'allow', network: 'allow', open_external: 'ask' });
  expect(presetDefaults('read-only').open_external).toBe('deny');
  expect(presetDefaults('broad').external_directory).toBe('allow');
  expect(presetDefaults('full-allow').open_external).toBe('allow');
  expect(normalizePermissionMode('full-allow')).toBe('workspace');
  expect(presetDefaults('read-only')).toEqual({ file_read: 'deny', file_write: 'deny', external_directory: 'deny', command: 'allow', network: 'deny', open_external: 'deny' });
  expect(presetDefaults('broad')).toEqual({ file_read: 'allow', file_write: 'allow', external_directory: 'allow', command: 'allow', network: 'allow', open_external: 'ask' });
  expect(presetDefaults('full-allow')).toEqual({ file_read: 'allow', file_write: 'allow', external_directory: 'allow', command: 'allow', network: 'allow', open_external: 'allow' });
});
