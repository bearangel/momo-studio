import { describe, expect, it } from 'vitest';
import { PERMISSION_REQUEST_TYPE, PERMISSION_RESULT_TYPE, PERMISSION_SCOPES, PERMISSION_WAIT_MS, isPermissionScope, normalizePermissionChildRequest, normalizePermissionDecision } from '../../../src/main/sandbox/permissions/protocol';

describe('权限协议', () => {
  it('通道、等待时间和作用域固定', () => {
    expect([PERMISSION_REQUEST_TYPE, PERMISSION_RESULT_TYPE, PERMISSION_WAIT_MS]).toEqual(['permission:request', 'permission:result', 600000]);
    expect(PERMISSION_SCOPES).toEqual(['once', 'session', 'workspace', 'forever']);
    expect(isPermissionScope('invalid')).toBe(false);
  });
  it('裁决严格校验枚举和路径', () => {
    for (const raw of [null, {}, { kind: 'allow', scope: 'bad', allows: [] }, { kind: 'allow', scope: 'once' }, { kind: 'allow', scope: 'once', allows: [{ path: 2, match: 'exact' }] }, { kind: 'deny', reason: 'other', message: '' }]) expect(normalizePermissionDecision(raw)).toBeNull();
    expect(normalizePermissionDecision({ kind: 'allow', scope: 'session', allows: [{ path: '/a', match: 'exact', extra: 1 }], extra: 1 })).toEqual({ kind: 'allow', scope: 'session', allows: [{ path: '/a', match: 'exact' }] });
    expect(normalizePermissionDecision({ kind: 'deny', reason: 'hard', message: '拒绝', hard: true })).toEqual({ kind: 'deny', reason: 'hard', message: '拒绝', hard: true });
  });
  it('请求拒绝无效标识并允许省略工作空间', () => {
    const raw = { type: PERMISSION_REQUEST_TYPE, requestId: 'req', streamSessionId: 'stream', toolName: 'bash', resource: { kind: 'command', targets: [], command: 'pwd' } };
    expect(normalizePermissionChildRequest(raw)).toEqual(raw);
    expect(normalizePermissionChildRequest({ ...raw, requestId: '' })).toBeNull();
    expect(normalizePermissionChildRequest({ ...raw, streamSessionId: 1 })).toBeNull();
    expect(normalizePermissionChildRequest({ ...raw, resource: { kind: 'bad', targets: [] } })).toBeNull();
  });
});
