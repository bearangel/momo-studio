// electron/tests/agent/tools/open-external-bridge.test.ts
//
// 打开外部应用申请子进程 IPC 桥契约锁（2026-12-24 设计 §5.4）。
// 结构孪生 net-trust-bridge.test.ts，mock 纪律同源：
//   - process.send mock 仿真 this 绑定语义（真实 Node 读 this.connected，
//     解构裸调用必崩——P0-1 教训）
//   - requestId 断言真实唯一（randomUUID 形状）
//   - 四条错误路径：超时 / 缺 process.send / signal 触发 / 畸形应答
//   - createTaskMessageListener 真实分发表把 open-external:result 送到本桥

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  requestOpenExternal,
  handleOpenExternalResult,
  __pendingOpenExternalCountForTest,
  __resetOpenExternalBridgeForTest,
} from '../../../src/main/agent/tools/open-external-bridge';
import {
  OPEN_EXTERNAL_REQUEST_TYPE,
  OPEN_EXTERNAL_RESULT_TYPE,
  OPEN_EXTERNAL_WAIT_MS,
  type OpenExternalOutcome,
} from '../../../src/main/sandbox/open-external-protocol';
import {
  createTaskMessageListener,
  type RuntimeContext,
} from '../../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../../src/main/agent/runtime-config';

/** UUID v4 形状（randomUUID 产物） */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const TIMEOUT_MESSAGE = '打开外部应用申请无响应（主进程未接线或超时）';
const NO_SEND_MESSAGE = '打开外部应用申请不可用（process.send 缺失：非 fork 子进程环境）';

describe('open-external 桥（子进程侧）', () => {
  const originalSend = process.send;
  let sent: unknown[];

  beforeEach(() => {
    sent = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    process.send = originalSend;
    __resetOpenExternalBridgeForTest();
  });

  /** 安装 this 绑定语义仿真的 process.send mock（记录投递） */
  function installSendMock(): void {
    process.send = function (this: unknown, msg: unknown): boolean {
      if (this === undefined || this === null) {
        throw new TypeError("Cannot read properties of undefined (reading 'connected')");
      }
      sent.push(msg);
      return true;
    } as NonNullable<typeof process.send>;
  }

  /** 取第 index 条已发送消息的 requestId */
  function sentRequestId(index = 0): string {
    const msg = sent[index] as { requestId?: string };
    if (typeof msg.requestId !== 'string') throw new Error('requestId 缺失');
    return msg.requestId;
  }

  /** 投递一次主进程结果消息 */
  function reply(requestId: string, outcome: unknown): void {
    handleOpenExternalResult({ type: OPEN_EXTERNAL_RESULT_TYPE, requestId, outcome });
  }

  it('契约锁：请求载荷精确 { type, requestId, streamSessionId, target, reason? }（reason 缺席时不带键）', async () => {
    installSendMock();

    const p1 = requestOpenExternal({ streamSessionId: 'ssn-1', target: '打开 Safari' });
    const p2 = requestOpenExternal({
      streamSessionId: 'ssn-2',
      target: '用 VS Code 打开项目',
      reason: '需要查看代码',
    });
    await Promise.resolve();
    expect(sent).toHaveLength(2);

    const msg1 = sent[0] as Record<string, unknown>;
    expect(Object.keys(msg1).sort()).toEqual(['requestId', 'streamSessionId', 'target', 'type']);
    expect(msg1['type']).toBe(OPEN_EXTERNAL_REQUEST_TYPE);
    expect(msg1['streamSessionId']).toBe('ssn-1');
    expect(msg1['target']).toBe('打开 Safari');
    expect('reason' in msg1).toBe(false);
    expect(UUID_RE.test(String(msg1['requestId']))).toBe(true);

    const msg2 = sent[1] as Record<string, unknown>;
    expect(Object.keys(msg2).sort()).toEqual([
      'reason',
      'requestId',
      'streamSessionId',
      'target',
      'type',
    ]);
    expect(msg2['streamSessionId']).toBe('ssn-2');
    expect(msg2['target']).toBe('用 VS Code 打开项目');
    expect(msg2['reason']).toBe('需要查看代码');
    expect(UUID_RE.test(String(msg2['requestId']))).toBe(true);
    expect(msg2['requestId']).not.toBe(msg1['requestId']);

    reply(sentRequestId(0), { ok: true, kind: 'not-applicable' });
    reply(sentRequestId(1), { ok: true, kind: 'allowed', scope: 'session', already: false });
    await expect(p1).resolves.toEqual({ ok: true, kind: 'not-applicable' });
    await expect(p2).resolves.toEqual({
      ok: true,
      kind: 'allowed',
      scope: 'session',
      already: false,
    });
  });

  it('process.send 以方法形式调用——替身读 this.connected，裸调用即红', async () => {
    installSendMock();
    const p = requestOpenExternal({ streamSessionId: 'ssn-m', target: '打开计算器' });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    reply(sentRequestId(), { ok: true, kind: 'not-applicable' });
    await expect(p).resolves.toEqual({ ok: true, kind: 'not-applicable' });
  });

  it('应答按 requestId 派发；未知 requestId 迟到结果静默忽略', async () => {
    installSendMock();
    const p1 = requestOpenExternal({ streamSessionId: 'ssn-a', target: '打开 A' });
    const p2 = requestOpenExternal({ streamSessionId: 'ssn-b', target: '打开 B' });
    await Promise.resolve();
    expect(sent).toHaveLength(2);
    const id1 = sentRequestId(0);
    const id2 = sentRequestId(1);

    // 先回后一条：前一条保持未决
    reply(id2, { ok: true, kind: 'not-applicable' });
    await expect(p2).resolves.toEqual({ ok: true, kind: 'not-applicable' });
    expect(__pendingOpenExternalCountForTest()).toBe(1);

    // 未知 requestId 迟到 / 畸形消息静默忽略
    expect(() => reply('ghost-id', { ok: true, kind: 'not-applicable' })).not.toThrow();
    expect(() =>
      handleOpenExternalResult({ type: OPEN_EXTERNAL_RESULT_TYPE, requestId: 123, outcome: {} }),
    ).not.toThrow();
    expect(() => handleOpenExternalResult(null)).not.toThrow();
    expect(() => handleOpenExternalResult('not-an-object')).not.toThrow();
    expect(() => handleOpenExternalResult({ type: 'other:result', requestId: id1 })).not.toThrow();
    expect(__pendingOpenExternalCountForTest()).toBe(1);

    reply(id1, { ok: true, kind: 'not-applicable' });
    await expect(p1).resolves.toEqual({ ok: true, kind: 'not-applicable' });
    expect(__pendingOpenExternalCountForTest()).toBe(0);
  });

  it('超时：中文文案 reject、在途表清空', async () => {
    vi.useFakeTimers();
    installSendMock();
    const p = requestOpenExternal({ streamSessionId: 'ssn-t', target: '打开 Safari' });
    const assertion = expect(p).rejects.toThrow(TIMEOUT_MESSAGE);
    expect(__pendingOpenExternalCountForTest()).toBe(1);

    await vi.advanceTimersByTimeAsync(OPEN_EXTERNAL_WAIT_MS + 30_000);
    await assertion;
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    // 迟到结果不崩也不改变已结算状态
    expect(() => reply(sentRequestId(), { ok: true, kind: 'not-applicable' })).not.toThrow();
  });

  it('process.send 缺失 → 立即 reject，不挂等', async () => {
    vi.useFakeTimers();
    delete (process as { send?: unknown }).send;
    await expect(
      requestOpenExternal({ streamSessionId: 'ssn-x', target: '打开 Safari' }),
    ).rejects.toThrow(NO_SEND_MESSAGE);
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('signal 触发 → AbortError、在途表清空', async () => {
    vi.useFakeTimers();
    installSendMock();
    const ac = new AbortController();
    const p = requestOpenExternal(
      { streamSessionId: 'ssn-s', target: '打开 Safari' },
      ac.signal,
    );
    expect(__pendingOpenExternalCountForTest()).toBe(1);

    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('AbortError');
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => reply(sentRequestId(), { ok: true, kind: 'not-applicable' })).not.toThrow();
  });

  it('signal 触发会清掉定时器（abort 后计时器不再挂着）', async () => {
    vi.useFakeTimers();
    installSendMock();
    const ac = new AbortController();
    const p = requestOpenExternal(
      { streamSessionId: 'ssn-s2', target: '打开 Safari' },
      ac.signal,
    );
    expect(vi.getTimerCount()).toBe(1);
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('已中止的 signal：不发请求立即 AbortError', async () => {
    installSendMock();
    const ac = new AbortController();
    ac.abort();
    const err = await requestOpenExternal(
      { streamSessionId: 'ssn-pre', target: '打开 Safari' },
      ac.signal,
    ).catch((e: unknown) => e);
    expect((err as Error).name).toBe('AbortError');
    expect(sent).toHaveLength(0);
    expect(__pendingOpenExternalCountForTest()).toBe(0);
  });

  it('已结算后 signal 再触发不改变结果、不重复 settle', async () => {
    installSendMock();
    const ac = new AbortController();
    const p = requestOpenExternal(
      { streamSessionId: 'ssn-late', target: '打开 Safari' },
      ac.signal,
    );
    reply(sentRequestId(), { ok: true, kind: 'allowed', scope: 'always', already: false });
    await expect(p).resolves.toEqual({
      ok: true,
      kind: 'allowed',
      scope: 'always',
      already: false,
    });
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(() => ac.abort()).not.toThrow();
    // 重复结果也静默忽略
    expect(() => reply(sentRequestId(), { ok: true, kind: 'not-applicable' })).not.toThrow();
  });

  it('应答形状非法（outcome 缺失 / 形状不对）→ reject 中文文案，不崩', async () => {
    vi.useFakeTimers();
    installSendMock();
    const p1 = requestOpenExternal({ streamSessionId: 'ssn-bad1', target: '打开 Safari' });
    reply(sentRequestId(0), undefined);
    await expect(p1).rejects.toThrow('打开外部应用申请应答格式非法');

    const p2 = requestOpenExternal({ streamSessionId: 'ssn-bad2', target: '打开 Safari' });
    reply(sentRequestId(1), { ok: true, kind: 'allowed', scope: 'session', already: 'yes' });
    await expect(p2).rejects.toThrow('打开外部应用申请应答格式非法');

    const p3 = requestOpenExternal({ streamSessionId: 'ssn-bad3', target: '打开 Safari' });
    reply(sentRequestId(2), { ok: false, reason: 'mystery', message: 'x' });
    await expect(p3).rejects.toThrow('打开外部应用申请应答格式非法');

    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('process.send 抛错 → reject 原错误、在途表清空', async () => {
    vi.useFakeTimers();
    process.send = function (this: unknown, _msg: unknown): boolean {
      if (this === undefined || this === null) {
        throw new TypeError("Cannot read properties of undefined (reading 'connected')");
      }
      throw new Error('通道已关闭');
    } as NonNullable<typeof process.send>;
    await expect(
      requestOpenExternal({ streamSessionId: 'ssn-err', target: '打开 Safari' }),
    ).rejects.toThrow('通道已关闭');
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('应答接受四粒度 scope（once / session / workspace / always）；scope 非法仍按畸形拒绝', async () => {
    vi.useFakeTimers();
    installSendMock();
    const p1 = requestOpenExternal({ streamSessionId: 'ssn-1', target: '打开 A' });
    const p2 = requestOpenExternal({ streamSessionId: 'ssn-2', target: '打开 B' });
    const p3 = requestOpenExternal({ streamSessionId: 'ssn-3', target: '打开 C' });
    const p4 = requestOpenExternal({ streamSessionId: 'ssn-4', target: '打开 D' });
    await Promise.resolve();
    expect(sent).toHaveLength(4);
    reply(sentRequestId(0), { ok: true, kind: 'allowed', scope: 'workspace', already: false });
    reply(sentRequestId(1), { ok: true, kind: 'allowed', scope: 'once', already: false });
    await expect(p1).resolves.toEqual({ ok: true, kind: 'allowed', scope: 'workspace', already: false });
    await expect(p2).resolves.toEqual({ ok: true, kind: 'allowed', scope: 'once', already: false });
    // 对外的永久 scope 是 always，forever 不是合法 outcome 值
    reply(sentRequestId(2), { ok: true, kind: 'allowed', scope: 'forever', already: false });
    reply(sentRequestId(3), { ok: true, kind: 'allowed', scope: 'device', already: false });
    await expect(p3).rejects.toThrow('打开外部应用申请应答格式非法');
    await expect(p4).rejects.toThrow('打开外部应用申请应答格式非法');
    expect(__pendingOpenExternalCountForTest()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('createTaskMessageListener 把 open-external:result 分发到桥（真实监听器）', async () => {
    installSendMock();
    const p = requestOpenExternal({ streamSessionId: 'ssn-ipc', target: '打开 Safari' });
    const requestId = sentRequestId();
    const listener = createTaskMessageListener(
      {} as unknown as RuntimeConfig,
      {} as unknown as RuntimeContext,
    );
    const outcome: OpenExternalOutcome = { ok: true, kind: 'not-applicable' };
    await listener({ type: OPEN_EXTERNAL_RESULT_TYPE, requestId, outcome });
    await expect(p).resolves.toEqual(outcome);
  });
});
