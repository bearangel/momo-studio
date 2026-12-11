// electron/tests/agent/mcp-turn-start-refresh-fork.test.ts
//
// 2026-12-09 mcp-session-recovery ·乙（设计 B10）——真实 fork dist 产物的端到端锁。
//
// 锁住的链（全部经生产 spawn 链与编译产物，不 mock 子进程、不 mock fetch）：
//   1. boot 时 MCP 服务器 tools/list 失败 → 子进程登记失败并上报主进程；
//   2. 服务器恢复后派发回合 → 回合起点补发现成功，恢复的工具并入白名单与
//      ctx.tools（模型可见面）；
//   3. 该回合发给模型的请求体里有 mcp_ms-fork_query（冒号经 ToolNameCodec
//      消毒成下划线）；
//   4. 恢复成功撤回了待发的失败提示——首个 start chunk 落库时不再挂
//      payload.mcpDiscoveryFailed 事件。
//
// LLM 端点回一帧合法补全（夹具共用件 fake-llm-sse）→ 回合正常收尾，无需真实模型。
//
// 前置：electron/dist 已构建（tsc 产物）。dist 缺失时 skip——本测试锁的是
// 「编译产物 + 生产 spawn 链」的契约，源码级契约由
// mcp-turn-start-refresh.test.ts（fake 层）覆盖。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawnForAgent, __setRuntimeEntryPathForTest } from '../../src/main/agent/runtime-spawner';
import type { SpawnedRuntime } from '../../src/main/agent/runtime-spawner';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';
import { registerMcpDefinition, stopAllMcpForWorkspace } from '../../src/main/mcp/host-manager';
import { getMessageByStreamSessionId } from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { __resetEventBufferForTest, handleStreamChunk } from '../../src/main/agent/stream-relay';
import { writeOkCompletion } from './fake-llm-sse';

const DIST_ENTRY = path.join(__dirname, '../../dist/main/agent/runtime-entry.js');
const hasDist = fs.existsSync(DIST_ENTRY);

/** 真实 HTTP MCP 服务器（node:http，127.0.0.1 随机端口）：会话语义与
 *  session-recovery-real-socket.test.ts 同形，另带 tools/list 失败开关
 *  （setFailToolsList(true) 时回 500，用于制造 boot 发现失败）。 */
function makeMcpServer(): {
  listen: () => Promise<number>;
  close: () => Promise<void>;
  setFailToolsList: (fail: boolean) => void;
} {
  const sessions = new Set<string>();
  let initCount = 0;
  let failToolsList = false;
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
      } else if (msg.method === 'tools/list' && failToolsList) {
        status = 500;
        payload = JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: 'fork-test-expected-tools-list-failure' },
        });
      } else {
        status = 200;
        const result =
          msg.method === 'tools/list'
            ? { tools: [{ name: 'query', description: 'd', inputSchema: {} }] }
            : { content: [{ type: 'text', text: 'ok' }], isError: false };
        payload = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      }
      res.writeHead(status, headers);
      res.end(payload);
    });
  });
  return {
    listen: () =>
      new Promise<number>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(0, '127.0.0.1', () => {
          resolve((httpServer.address() as AddressInfo).port);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      }),
    setFailToolsList: (fail: boolean) => {
      failToolsList = fail;
    },
  };
}

/** 本地 LLM 端点：记录每次 POST 的请求体原文，回一帧合法补全（夹具共用件 fake-llm-sse）。 */
function makeLlmServer(): {
  listen: () => Promise<number>;
  close: () => Promise<void>;
  recordedBodies: () => string[];
} {
  const bodies: string[] = [];
  const httpServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      writeOkCompletion(res);
    });
  });
  return {
    listen: () =>
      new Promise<number>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(0, '127.0.0.1', () => {
          resolve((httpServer.address() as AddressInfo).port);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      }),
    recordedBodies: () => bodies,
  };
}

describe.skipIf(!hasDist)('回合起点补发现（真实 fork dist 产物）', () => {
  let tmpRoot: string;
  let mcpServer: ReturnType<typeof makeMcpServer>;
  let llmServer: ReturnType<typeof makeLlmServer>;
  let llmPort = 0;
  let runtime: SpawnedRuntime | null = null;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-mcp-turn-start-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    __setRuntimeEntryPathForTest(DIST_ENTRY);
    runtime = null;

    mcpServer = makeMcpServer();
    llmServer = makeLlmServer();
    const mcpPort = await mcpServer.listen();
    llmPort = await llmServer.listen();
    registerMcpDefinition({
      id: 'cfg-ms-fork',
      name: 'ms-fork',
      version: '1.0.0',
      transport: 'streamable_http',
      command: '',
      args: [],
      url: `http://127.0.0.1:${mcpPort}/mcp`,
    });
  });

  afterEach(async () => {
    // 断言先红时也要先收子进程（评审 Important）：否则遗留 runtime 会在临时目录
    // 被删、端口关闭后继续 standby（自杀兜底 15 分钟），把 stderr 混进同 worker
    // 后续文件的输出。子进程已自行退出时这里立即返回，不等满超时。
    if (runtime !== null) {
      await stopChild(runtime.child);
      runtime = null;
    }
    __setRuntimeEntryPathForTest(null);
    // 回收主进程 MCP 池里的 ws-fork 连接（评审 Minor）：boot 的 mcp:listTools
    // 会把 HttpMcpClient 留在模块级池，单靠关服务器不摘池条目。
    await stopAllMcpForWorkspace('ws-fork').catch(() => undefined);
    __resetEventBufferForTest(); // 先销毁缓冲区（清 50ms 刷盘计时器），再关库
    await mcpServer.close().catch(() => undefined);
    await llmServer.close().catch(() => undefined);
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  /** 结束子进程并等它真的退出：已退出（exitCode / signalCode 非空）时立即返回，
   * 避免 afterEach 在绿色路径白等超时。 */
  async function stopChild(child: SpawnedRuntime['child']): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill();
    } catch {
      // 已退出 / 通道已关闭
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 3_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** 轮询等待 onChunk 收到指定类型的 chunk（超时抛中文错误） */
  async function waitForChunk(
    chunks: StreamChunk[],
    type: StreamChunk['type'],
    timeoutMs: number,
  ): Promise<StreamChunk> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = chunks.find((c) => c.type === type);
      if (hit) return hit;
      if (Date.now() > deadline) {
        throw new Error(
          `等待 chunk type=${type} 超时（${timeoutMs / 1000}s）。已收到: ${chunks
            .map((c) => c.type)
            .join(',') || '无'}——回合疑似未运行（P0 回归）`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  it('B10 启动时发现失败、回合开始前服务器恢复 → 该回合发给模型的工具表里有这个工具，且没有落失败提示', async () => {
    mcpServer.setFailToolsList(true);
    const chunks: StreamChunk[] = [];
    const runtimeConfig: AgentRuntimeOpts = {
      instanceId: 'inst-fork',
      workspaceId: 'ws-fork',
      workspaceDir: tmpRoot,
      agentAssignmentId: 'inst-fork',
      agentUserId: 'agent-fork-1',
      systemPrompt: 'fork 回合起点补发现测试',
      modelName: 'fork-test-model',
      modelBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
      modelPlatform: 'openai',
      llmApiKey: 'k',
      mcpNames: ['ms-fork'],
    };

    runtime = await spawnForAgent({
      assignmentId: 'inst-fork',
      runtimeConfig,
      // 真实落库链：chat chunk 同生产一样经 handleStreamChunk（start 插消息行、
      // end 冲盘），恢复通知与待发失败提示的撤回才能在同一回合被观察到
      onChunk: (c) => {
        chunks.push(c);
        handleStreamChunk(c);
      },
      onExit: vi.fn(),
    });

    // boot 已 resolve = 启动发现已失败并登记（runtime-ready 晚于 boot 发现）
    mcpServer.setFailToolsList(false);

    runtime.child.send({
      type: 'task-config',
      taskId: null,
      executionSessionId: 'sess-fork',
      body: 'x',
      streamSessionId: 'ss-fork-1',
      mentions: [],
      maxToolCalls: 3,
    });

    await waitForChunk(chunks, 'end', 20_000);

    const bodies = llmServer.recordedBodies();
    // Review Focus 5：回合只发一次模型请求——夹具回的补全没有 tool_call，
    // 回合在一次请求后结束（断言的是记录到的请求体恰好一个，不是只设下限的 `> 0`）
    expect(bodies.length).toBe(1);
    for (const raw of bodies) {
      const parsed = JSON.parse(raw) as {
        tools?: Array<{ function?: { name?: string } }>;
      };
      const names = (parsed.tools ?? []).map((t) => t.function?.name ?? '');
      // 线协议名：内部名 mcp:ms-fork:query → 冒号消毒成下划线
      expect(names).toContain('mcp_ms-fork_query');
    }

    const messageId = getMessageByStreamSessionId('ss-fork-1')?.id;
    expect(messageId).toBeDefined();
    const noticeEvents = listEventsByMessage(messageId!).filter(
      (e) => e.payload.mcpDiscoveryFailed !== undefined,
    );
    expect(noticeEvents).toEqual([]);
  }, 45_000);
});
