// electron/tests/mcp/session-recovery-real-socket.test.ts
//
// 池级真实套接字用例（spec 2026-12-09-mcp-session-recovery §6.1 甲，任务 1 A13）：
// 不 mock fetch——node:http 在 127.0.0.1 起真实服务器（会话语义与单测的
// makeSessionServer 相同），经 host-manager 全链路（注册 → getOrStartMcp →
// listMcpTools / callMcpTool）验证：池内连接的会话过期后，发现与调用透明成功，
// 池内仍是同一客户端实例（没换成新客户端）。statuses() 记录每个请求的响应
// 状态码（按序），断言全链路只发生一次透明重建。
//
// DB 隔离照 host-manager-edit.test.ts 头部：AP_USER_DATA_DIR 指向临时目录 +
// runMigrations() 建表 + closeDb() 复位单例——不写用户真实库。
// 收尾（不留打开的句柄）：stopMcp 清掉进程池里的连接 + server.close()（含
// closeAllConnections 断开 keep-alive 连接）。
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import {
  registerMcpDefinition,
  getMcpConfig,
  getOrStartMcp,
  listMcpTools,
  callMcpTool,
  stopMcp,
} from '../../src/main/mcp/host-manager';

/** 真实 HTTP 会话服务器（node:http，127.0.0.1 随机端口）：initialize 发新会话 id、
 *  notifications/initialized 回 202、缺会话头回 400、会话不存在回 404、
 *  tools/list / tools/call 回成功——与单测桩同语义；另暴露 expireAll()（使全部
 *  会话失效）与 statuses()（每个请求的响应状态码，按序）。 */
function makeRealSessionServer(): {
  listen: () => Promise<number>;
  close: () => Promise<void>;
  expireAll: () => void;
  statuses: () => number[];
} {
  const statuses: number[] = [];
  const sessions = new Set<string>();
  let initCount = 0;
  const httpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
        method: string;
        id?: number;
      };
      const raw = req.headers['mcp-session-id'];
      const session = (Array.isArray(raw) ? raw[0] : raw) ?? null;
      let status: number;
      let payload = '';
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (msg.method === 'initialize') {
        initCount += 1;
        status = 200;
        const id = `s-${initCount}`;
        sessions.add(id);
        headers['mcp-session-id'] = id;
        payload = JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { serverInfo: {}, capabilities: {} },
        });
      } else if (msg.method === 'notifications/initialized') {
        status = 202;
      } else if (session === null) {
        status = 400;
      } else if (!sessions.has(session)) {
        status = 404;
      } else {
        status = 200;
        const result = msg.method === 'tools/list'
          ? { tools: [{ name: 'query', description: 'd', inputSchema: {} }] }
          : { content: [{ type: 'text', text: 'ok' }], isError: false };
        payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      }
      statuses.push(status);
      res.writeHead(status, headers);
      res.end(payload);
    });
  });
  return {
    listen: () =>
      new Promise<number>((resolve) => {
        httpServer.listen(0, '127.0.0.1', () => {
          resolve((httpServer.address() as AddressInfo).port);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections(); // keep-alive 池里的既有连接一并断开
      }),
    expireAll: () => sessions.clear(),
    statuses: () => statuses,
  };
}

const server = makeRealSessionServer();
let port = 0;
const tmpRoot = path.join(os.tmpdir(), `ap-mcp-session-recovery-real-${Date.now()}`);

beforeAll(async () => {
  port = await server.listen();
});

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  registerMcpDefinition({
    id: 'cfg-ms-real',
    name: 'ms-real',
    version: '1.0.0',
    transport: 'streamable_http',
    command: '',
    args: [],
    url: `http://127.0.0.1:${port}/mcp`,
  });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

afterAll(async () => {
  await stopMcp('ws-real', 'ms-real');
  await server.close();
});

describe('MCP 会话恢复——池级真实套接字（node:http）', () => {
  it('A13 池内连接的会话过期后发现与调用透明成功，池内仍是同一客户端实例', async () => {
    const ws = 'ws-real';
    const cfgNow = getMcpConfig('ms-real')!;
    const first = await getOrStartMcp(ws, cfgNow);
    expect((await listMcpTools(ws, 'ms-real')).map((t) => t.name)).toEqual(['query']);
    server.expireAll();
    const second = await getOrStartMcp(ws, cfgNow);                    // 池命中：不发请求
    expect(second).toBe(first);                                        // 没有换成新客户端
    // 修复前：下面这行抛「远程 MCP tools/list 失败：HTTP 404」（池命中时
    // getOrStartMcp 不发请求，抛的是 listMcpTools 那一次调用）
    expect((await listMcpTools(ws, 'ms-real')).map((t) => t.name)).toEqual(['query']);
    expect((await callMcpTool(ws, 'ms-real', 'query', {})).text).toBe('ok');
    server.expireAll();
    expect((await callMcpTool(ws, 'ms-real', 'query', {})).text).toBe('ok'); // tools/call 同样恢复
    expect(server.statuses()).toEqual([200, 202, 200, 404, 200, 202, 200, 200, 404, 200, 202, 200]);
  });
});
