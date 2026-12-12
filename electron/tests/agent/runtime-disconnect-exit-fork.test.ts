// electron/tests/agent/runtime-disconnect-exit-fork.test.ts
//
// runtime 子进程在 IPC 断开后退出（设计 D11）——真实 fork dist 产物的端到端回归锁。
//
// 为什么测试前必须先进入活跃回合（等待挂起 LLM 响应）：
//   standby 状态下子进程的 watchdog / heartbeat 定时器均已 unref，唯一 ref 住事件循环
//   的句柄是 IPC 通道本身——若在 standby 直接 disconnect，Node 会因事件循环变空自然以 0
//   退出，测不到 process.once('disconnect', ...) 是否真的挂接（变异证明会假绿）。
//   先发一条 task-config 让子进程向本地挂起 LLM 端点发起请求，事件循环被活跃 TCP socket
//   牢牢 ref 住；此时断开 IPC：
//     - 修复前（未监听 disconnect）：子进程死等 LLM 响应，5 秒内绝不退出（超时红）
//     - 修复后（已监听 disconnect）：子进程触发收尾处理器立即 process.exit(0)（毫秒级绿）
//
// 前置：electron/dist 已构建（tsc 产物）。dist 缺失时 skip——本测试锁的是
// 「编译产物 + 生产 spawn 链 + 真实子进程 disconnect 监听」的端到端契约。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { spawnForAgent, __setRuntimeEntryPathForTest } from '../../src/main/agent/runtime-spawner';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

const DIST_ENTRY = path.join(__dirname, '../../dist/main/agent/runtime-entry.js');

describe.skipIf(!fs.existsSync(DIST_ENTRY))('runtime 子进程在 IPC 断开后退出（真实 fork dist 产物）', () => {
  let tmpRoot: string;
  let llmSrv: { close: () => Promise<void>; port: number; reqArrived: Promise<void> } | null = null;
  let activeChild: ChildProcess | null = null;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-disconnect-fork-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    __setRuntimeEntryPathForTest(DIST_ENTRY);
  });

  afterEach(async () => {
    // 子进程防泄漏：RED 阶段超时或断言失败时强制回收，避免留下孤儿 runtime 子进程
    if (activeChild && activeChild.exitCode === null && activeChild.signalCode === null) {
      try {
        activeChild.kill('SIGKILL');
      } catch {
        // 已退出
      }
      await new Promise<void>((resolve) => {
        if (!activeChild || activeChild.exitCode !== null || activeChild.signalCode !== null) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 1000);
        activeChild.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    activeChild = null;
    __setRuntimeEntryPathForTest(null);
    if (llmSrv) {
      await llmSrv.close().catch(() => undefined);
      llmSrv = null;
    }
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  /** 本地挂起 LLM 端点：收到请求后通知测试并保持连接不回包，模拟活跃回合等待模型期间主进程断开 */
  function startHangingLlm(): Promise<{
    close: () => Promise<void>;
    port: number;
    reqArrived: Promise<void>;
  }> {
    let resolveArrived!: () => void;
    const reqArrived = new Promise<void>((resolve) => {
      resolveArrived = resolve;
    });
    const server = http.createServer((_req, _res) => {
      resolveArrived();
      // 刻意不写回响应，保持 HTTP socket 处于活跃状态，ref 住子进程事件循环
    });
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr === null || typeof addr === 'string') {
          throw new Error('LLM 测试端点地址解析失败');
        }
        resolve({
          port: addr.port,
          reqArrived,
          close: () =>
            new Promise((r) => {
              server.close(() => r());
              server.closeAllConnections();
            }),
        });
      });
    });
  }

  it('主进程断开 IPC 通道后，子进程在 5 秒内以 0 退出', async () => {
    llmSrv = await startHangingLlm();
    const opts: AgentRuntimeOpts = {
      instanceId: 'a1',
      workspaceId: 'ws-disconnect-fork',
      workspaceDir: tmpRoot,
      agentAssignmentId: 'a1',
      agentUserId: 'agent-disconnect-1',
      systemPrompt: 'fork disconnect 测试',
      modelName: 'fork-test-model',
      modelBaseUrl: `http://127.0.0.1:${llmSrv.port}/v1`,
      modelPlatform: 'openai',
      llmApiKey: 'k',
    };
    const rt = await spawnForAgent({
      assignmentId: 'a1',
      runtimeConfig: opts,
      onExit: () => undefined,
      onChunk: () => undefined,
    });
    activeChild = rt.child;

    // 派发一回合，待子进程确实向挂起 LLM 发起请求（活跃 socket ref 住事件循环）后再断开 IPC
    const sent = rt.child.send({
      type: 'task-config',
      taskId: null,
      executionSessionId: 'sess-disconnect-fork',
      body: 'fork disconnect 测试回合',
      streamSessionId: 'ss-disconnect-fork-1',
      mentions: [],
      maxToolCalls: 1,
    });
    expect(sent).toBe(true);
    await llmSrv.reqArrived;

    const exited = new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('IPC 断开后子进程在 5 秒内未退出'));
      }, 5_000);
      rt.child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    rt.child.disconnect();
    await expect(exited).resolves.toBe(0);
  }, 15_000);
});
