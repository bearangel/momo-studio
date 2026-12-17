// electron/tests/agent/runtime-spawner-steer-forward.test.ts
//
// 转发锁（设计 2026-12-16 用户插话回应义务 R5 / INV-R6）：子进程读完用户插话后
// 发出的 steer chunk，必须经真实 IPC → 主进程 messageHandler → onChunk 到达落库
// 入口（runtime-registry 给 onChunk 接的就是 handleStreamChunk）。
//
// 缺陷：messageHandler 转发 chunk 的类型白名单漏了 'steer'——事件在主进程被静默
// 丢弃，生产库 message_events 里 steer 事件 0 条。此前单测没发现：落库侧用例直接
// 调 routeChunkToBuffer（绕过转发），drain 侧用例在子进程侧收集 chunk（不经主进程）。
//
// 保真度：真实 fork（spawnForAgent——生产拉起子进程的唯一入口）+ 真实 IPC（夹具
// 子进程真实 process.send）+ 主进程真实 messageHandler；夹具
// fixtures/emit-steer-chunk.runtime.js 只做「握手后发一条带 respond 的 steer chunk」。
// 本锁不依赖 electron/dist（入口换成夹具脚本），默认即跑。
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runMigrations, closeDb } from '../../src/main/storage/db';
import { spawnForAgent, __setRuntimeEntryPathForTest } from '../../src/main/agent/runtime-spawner';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';

const FIXTURE = path.join(__dirname, 'fixtures/emit-steer-chunk.runtime.js');

describe('runtime-spawner：steer chunk 经主进程转发到 onChunk（R5 / INV-R6）', () => {
  // mkdtemp：唯一目录，并行 worker 之间不互相删库
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-steer-fwd-'));
  // describe 级持有子进程：断言中途失败时 afterAll 仍能收掉它（不留孤儿进程）
  let child: ChildProcess | null = null;

  /** 收掉子进程并等 exit 事件落地——幂等，已退出的直接返回 */
  async function stopChild(): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }

  beforeAll(() => {
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    __setRuntimeEntryPathForTest(FIXTURE);
  });

  afterAll(async () => {
    await stopChild();
    __setRuntimeEntryPathForTest(null);
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('握手后子进程发出的 steer chunk（带 respond）5 秒内到达 onChunk，形状不改', async () => {
    const chunks: StreamChunk[] = [];
    const runtime = await spawnForAgent({
      assignmentId: 'inst-steer-fwd',
      // 握手上限收短（缺省 60s 超出用例超时）：夹具若不再发 runtime-ready，子进程
      // 在用例超时前就被 spawner 收掉——不留孤儿进程
      readyTimeoutMs: 8_000,
      runtimeConfig: {
        instanceId: 'inst-steer-fwd',
        workspaceId: 'ws-steer-fwd',
        workspaceDir: tmpRoot,
        agentAssignmentId: 'inst-steer-fwd',
        agentUserId: 'agent-steer-fwd-1',
        systemPrompt: 'steer 转发锁',
        modelName: 'steer-fwd-model',
        modelBaseUrl: 'http://127.0.0.1:1/v1',
        modelPlatform: 'openai',
        llmApiKey: 'k',
      },
      onChunk: (c) => chunks.push(c),
      onExit: vi.fn(),
    });
    child = runtime.child;
    try {
      // 夹具在 runtime-ready 后立刻发 steer；握手 resolve 与该消息到达无先后保证，
      // 故有界轮询而不是只看一眼
      const deadline = Date.now() + 5_000;
      while (!chunks.some((c) => c.type === 'steer') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const steer = chunks.find((c) => c.type === 'steer');
      expect(
        steer,
        `5 秒内 onChunk 未收到 steer chunk。实际收到：${JSON.stringify(chunks)}`,
      ).toBeDefined();
      // 整块形状：转发改形（丢字段 / 多字段）同样红
      expect(steer).toEqual({
        type: 'steer',
        streamSessionId: 'ss-fwd-1',
        body: '现在起了哪些服务？',
        respond: true,
      });
    } finally {
      await stopChild();
    }
  });
});
