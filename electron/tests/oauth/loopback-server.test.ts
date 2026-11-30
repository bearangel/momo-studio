import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect } from 'vitest';
import { startLoopbackServer, parseManualCallback } from '../../src/main/oauth/protocol/loopback-server';
import { OAuthFailure } from '../../src/main/oauth/types';

describe('startLoopbackServer', () => {
  it('随机端口，收到正确 state 返回 code 并关闭', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-1',
      timeoutMs: 5000,
    });
    expect(server.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const waiting = server.waitForCallback();
    const response = await fetch(`${server.redirectUri}?code=abc&state=st-1`);
    expect(response.status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'abc' });
    await server.close();
  });

  it('state 不匹配返回 400 且继续等待后续正确回调', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-2',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    const bad = await fetch(`${server.redirectUri}?code=x&state=wrong`);
    expect(bad.status).toBe(400);
    const good = await fetch(`${server.redirectUri}?code=ok&state=st-2`);
    expect(good.status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'ok' });
    await server.close();
  });

  it('路径不符返回 404 且不影响等待', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-3',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    const origin = new URL(server.redirectUri).origin;
    expect((await fetch(`${origin}/other?code=x&state=st-3`)).status).toBe(404);
    await fetch(`${server.redirectUri}?code=ok&state=st-3`);
    await expect(waiting).resolves.toEqual({ code: 'ok' });
    await server.close();
  });

  it('缺 code 返回 400 并继续等待', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-4',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    expect((await fetch(`${server.redirectUri}?state=st-4`)).status).toBe(400);
    await fetch(`${server.redirectUri}?code=ok&state=st-4`);
    await expect(waiting).resolves.toEqual({ code: 'ok' });
    await server.close();
  });

  it('超时抛 authorization_timeout', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-5',
      timeoutMs: 50,
    });
    await expect(server.waitForCallback()).rejects.toMatchObject({ code: 'authorization_timeout' });
    await server.close();
  });

  it('固定端口被占用抛 redirect_port_in_use', async () => {
    const first = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'a',
      timeoutMs: 5000,
    });
    const port = Number(new URL(first.redirectUri).port);
    await expect(
      startLoopbackServer({
        host: '127.0.0.1',
        port,
        expectedState: 'b',
        timeoutMs: 5000,
      })
    ).rejects.toMatchObject({ code: 'redirect_port_in_use' });
    await first.close();
  });

  it('?error= 回调返回 400 且以 authorization_cancelled 拒绝', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-err',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    // 先挂上拒绝处理器，避免授权方拒绝早于断言导致 unhandled rejection
    const rejection = expect(waiting).rejects.toMatchObject({ code: 'authorization_cancelled' });
    const response = await fetch(`${server.redirectUri}?error=access_denied&state=st-err`);
    expect(response.status).toBe(400);
    await rejection;
    await server.close();
  });

  it('state 不匹配的 ?error= 不终止流程（先校验 state）', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-err2',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    const bad = await fetch(`${server.redirectUri}?error=access_denied&state=wrong`);
    expect(bad.status).toBe(400);
    await fetch(`${server.redirectUri}?code=ok&state=st-err2`);
    await expect(waiting).resolves.toEqual({ code: 'ok' });
    await server.close();
  });

  it('显式 close 会取消挂起的等待', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-cancel',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    const rejection = expect(waiting).rejects.toMatchObject({ code: 'authorization_cancelled' });
    await server.close();
    await rejection;
    // 关闭后再关闭仍是安全 no-op，且不产生二次结算
    await server.close();
  });

  it('首个回调后不会二次结算，且监听已释放', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-once',
      timeoutMs: 5000,
    });
    const waiting = server.waitForCallback();
    expect((await fetch(`${server.redirectUri}?code=first&state=st-once`)).status).toBe(200);
    await expect(waiting).resolves.toEqual({ code: 'first' });

    // 监听应在 finally 中释放：再次请求要么 409（关闭窗口内），要么 transport 层直接失败
    let secondStatus: number | null = null;
    try {
      secondStatus = (await fetch(`${server.redirectUri}?code=second&state=st-once`)).status;
    } catch {
      secondStatus = null;
    }
    if (secondStatus !== null) expect(secondStatus).toBe(409);

    // 第二次等待直接拒绝，不会拿到第二个结果
    await expect(server.waitForCallback()).rejects.toMatchObject({ code: 'authorization_pending' });
    await server.close();
  });

  it('回调先于 waitForCallback 到达也能兑现，消费后关闭监听', async () => {
    const server = await startLoopbackServer({
      host: '127.0.0.1',
      port: null,
      expectedState: 'st-early',
      timeoutMs: 5000,
    });
    expect((await fetch(`${server.redirectUri}?code=early&state=st-early`)).status).toBe(200);
    await expect(server.waitForCallback()).resolves.toEqual({ code: 'early' });
    await expect(fetch(`${server.redirectUri}?code=late&state=st-early`)).rejects.toBeInstanceOf(
      Error
    );
    await server.close();
  });

  it('自定义回调路径：只认该路径，redirectUri 与 port 一致', async () => {
    const server = await startLoopbackServer({ host: '127.0.0.1', port: null, callbackPath: '/oauth/callback', expectedState: 'st-p', timeoutMs: 5000 });
    expect(server.redirectUri).toBe(`http://127.0.0.1:${server.port}/oauth/callback`);
    expect((await fetch(`${server.redirectUri.replace('/oauth/callback', '/callback')}?code=x&state=st-p`)).status).toBe(404);
    const waiting = server.waitForCallback();
    await fetch(`${server.redirectUri}?code=ok&state=st-p`);
    await expect(waiting).resolves.toEqual({ code: 'ok' });
    await server.close();
  });
  it('回调路径不合法在监听前拒绝', async () => {
    // 校验器五条分支逐一回归锁；空串那条同时锁住「用 ?? 不用 ||」——
    // 换成 || 时空串按 falsy 静默回落缺省 /callback，而不是按裁定报 invalid_oauth_config
    const invalidPaths = [
      'callback', // 缺前导 /
      '', // 空输入
      '/' + 'a'.repeat(128), // 长度 129（上限 128）
      '/cb?x=1', // 含查询串
      '/cb#f', // 含片段
    ];
    for (const callbackPath of invalidPaths) {
      await expect(startLoopbackServer({ host: '127.0.0.1', port: null, callbackPath, expectedState: 's' }))
        .rejects.toMatchObject({ code: 'invalid_oauth_config' });
    }
    // 边界：长度 128 恰好在合法侧，不因校验被拒
    const boundaryPath = '/' + 'a'.repeat(127);
    const boundary = await startLoopbackServer({ host: '127.0.0.1', port: null, callbackPath: boundaryPath, expectedState: 's' });
    expect(boundary.redirectUri.endsWith(boundaryPath)).toBe(true);
    await boundary.close();
  });
  it('固定端口验证「监听前」拒绝：非法路径被拒后同一端口仍可监听', async () => {
    // 取一个空闲端口：起一个 listen(0) 的服务器读端口后关掉
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const p = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    await expect(
      startLoopbackServer({ host: '127.0.0.1', port: p, callbackPath: 'callback', expectedState: 's' })
    ).rejects.toMatchObject({ code: 'invalid_oauth_config' });
    // 被拒的是路径校验而非端口占用：同一端口随后仍能被合法参数监听成功
    const ok = await startLoopbackServer({ host: '127.0.0.1', port: p, expectedState: 's' });
    expect(ok.port).toBe(p);
    await ok.close();
  });
  it('?error= 回跳：拒绝并带错误码 detail', async () => {
    const server = await startLoopbackServer({ host: '127.0.0.1', port: null, expectedState: 'st-e', timeoutMs: 5000 });
    const waiting = server.waitForCallback();
    // 先挂上拒绝处理器，避免授权方拒绝早于断言导致 unhandled rejection（同上方既有用例的写法）
    const rejection = expect(waiting).rejects.toMatchObject({ code: 'authorization_cancelled', detail: 'invalid_scope' });
    await fetch(`${server.redirectUri}?error=invalid_scope&state=st-e`);
    await rejection;
    await server.close();
  });
});

describe('parseManualCallback', () => {
  it('接受完整回调 URL', () => {
    expect(parseManualCallback('http://127.0.0.1:51789/callback?code=abc&state=st', 'st')).toBe('abc');
  });
  it('接受裸 code', () => {
    expect(parseManualCallback('abc', 'st')).toBe('abc');
  });
  it('state 不匹配抛 authorization_cancelled', () => {
    try {
      parseManualCallback('http://127.0.0.1:51789/callback?code=abc&state=no', 'st');
      expect.unreachable();
    } catch (err) {
      expect((err as OAuthFailure).code).toBe('authorization_cancelled');
    }
  });
  it('URL 缺 code 抛 token_exchange_failed', () => {
    expect(() => parseManualCallback('http://127.0.0.1:51789/callback?state=st', 'st')).toThrow(
      OAuthFailure
    );
  });
  it('?error= 回跳：拒绝并带错误码 detail', async () => {
    await expect(Promise.resolve().then(() => parseManualCallback('http://127.0.0.1:1/callback?error=invalid_scope&state=st-m', 'st-m'))).rejects.toMatchObject({ code: 'authorization_cancelled', detail: 'invalid_scope' });
  });
});
