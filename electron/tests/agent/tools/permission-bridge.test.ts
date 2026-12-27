import { afterEach, describe, expect, it, vi } from 'vitest';
import { handlePermissionResult, requestPermission, __resetPermissionBridgeForTest, __setPermissionRequesterForTest } from '../../../src/main/agent/tools/permission-bridge';
import { PERMISSION_REQUEST_TYPE, PERMISSION_RESULT_TYPE, PERMISSION_WAIT_MS } from '../../../src/main/sandbox/permissions/protocol';
import { createTaskMessageListener, type RuntimeContext } from '../../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../../src/main/agent/runtime-config';

const input = { requestId: '调用方编号', streamSessionId: '流-1', toolName: 'write_file', resource: { kind: 'file_write' as const, targets: [{ display: '/外部', canonical: '/外部', match: 'exact' as const }] } };
const originalSend = process.send;
afterEach(() => { __resetPermissionBridgeForTest(); process.send = originalSend; vi.useRealTimers(); });

describe('权限申请子进程桥', () => {
  it('以方法调用发送唯一编号，按编号配对应答并忽略未知编号', async () => {
    const sent: Array<{ type: string; requestId: string }> = [];
    process.send = function (this: unknown, value: unknown): boolean {
      expect(this).toBe(process);
      sent.push(value as { type: string; requestId: string });
      return true;
    } as NonNullable<typeof process.send>;
    const a = requestPermission(input);
    const b = requestPermission(input);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.type).toBe(PERMISSION_REQUEST_TYPE);
    expect(sent[0]?.requestId).not.toBe(sent[1]?.requestId);
    handlePermissionResult({ type: PERMISSION_RESULT_TYPE, requestId: '未知', decision: {} });
    const decision = { kind: 'allow', scope: 'once', allows: [{ path: '/外部', match: 'exact' }] };
    handlePermissionResult({ type: PERMISSION_RESULT_TYPE, requestId: sent[1]?.requestId, decision });
    handlePermissionResult({ type: PERMISSION_RESULT_TYPE, requestId: sent[0]?.requestId, decision });
    await expect(a).resolves.toEqual(decision);
    await expect(b).resolves.toEqual(decision);
  });
  it('超时和畸形应答分别拒绝并清除计时器', async () => {
    vi.useFakeTimers();
    let id = '';
    process.send = function (this: unknown, value: unknown): boolean {
      expect(this).toBe(process);
      id = (value as { requestId: string }).requestId;
      return true;
    } as NonNullable<typeof process.send>;
    const bad = requestPermission(input);
    handlePermissionResult({ type: PERMISSION_RESULT_TYPE, requestId: id, decision: { kind: 'allow' } });
    await expect(bad).rejects.toThrow('权限申请应答格式非法');
    const timeout = requestPermission(input);
    const assertion = expect(timeout).rejects.toThrow('权限申请无响应');
    await vi.advanceTimersByTimeAsync(PERMISSION_WAIT_MS + 30_000);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });
  it('中止和缺少发送通道均立即拒绝', async () => {
    process.send = function (): boolean { return true; } as NonNullable<typeof process.send>;
    const ac = new AbortController();
    const pending = requestPermission(input, ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    delete (process as { send?: unknown }).send;
    await expect(requestPermission(input)).rejects.toThrow('process.send');
  });
  it('运行时消息监听器把权限应答送到实际桥', async () => {
    let id = '';
    process.send = function (this: unknown, value: unknown): boolean {
      expect(this).toBe(process);
      id = (value as { requestId: string }).requestId;
      return true;
    } as NonNullable<typeof process.send>;
    const pending = requestPermission(input);
    const listener = createTaskMessageListener({} as RuntimeConfig, {} as RuntimeContext);
    const decision = { kind: 'deny', reason: 'denied', message: '用户拒绝' };
    await listener({ type: PERMISSION_RESULT_TYPE, requestId: id, decision });
    await expect(pending).resolves.toEqual(decision);
  });
  it('输入可省略 requestId（桥始终生成新编号，供 Task 8/9 调用方直接传流/资源字段）', async () => {
    const sent: Array<{ requestId: string }> = [];
    process.send = function (this: unknown, value: unknown): boolean {
      expect(this).toBe(process);
      sent.push(value as { requestId: string });
      return true;
    } as NonNullable<typeof process.send>;
    const pending = requestPermission({
      streamSessionId: '流-1',
      toolName: 'write_file',
      resource: input.resource,
    });
    expect(sent).toHaveLength(1);
    expect(typeof sent[0]?.requestId).toBe('string');
    expect(sent[0]?.requestId).not.toBe('');
    handlePermissionResult({ type: PERMISSION_RESULT_TYPE, requestId: sent[0]?.requestId, decision: { kind: 'deny', reason: 'denied', message: '拒绝' } });
    await expect(pending).resolves.toEqual({ kind: 'deny', reason: 'denied', message: '拒绝' });
  });
  it('测试替身收到真实请求并在重置后解除', async () => {
    const decision = { kind: 'deny' as const, reason: 'denied' as const, message: '拒绝' };
    const requester = vi.fn().mockResolvedValue(decision);
    __setPermissionRequesterForTest(requester);
    await expect(requestPermission(input)).resolves.toEqual(decision);
    expect(requester).toHaveBeenCalledWith(expect.objectContaining({ type: PERMISSION_REQUEST_TYPE, streamSessionId: '流-1' }), undefined);
    __resetPermissionBridgeForTest();
    delete (process as { send?: unknown }).send;
    await expect(requestPermission(input)).rejects.toThrow('process.send');
  });
});
