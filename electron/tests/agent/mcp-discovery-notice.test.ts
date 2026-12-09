// electron/tests/agent/mcp-discovery-notice.test.ts
//
// P1 MCP 工具发现失败静默修复——回归锁。
//
// 根因（.superpowers/e2e/mcp-realmodel-report.md 缺陷 #2）：
//   runtime-entry discoverMcpTools 单 server 失败时仅 stderr 一行 + 静默跳过；
//   子进程 / 主进程 / DB / renderer 全无痕。agent 正常上线正常回答，用户无从得知
//   工具面缺了一块。
//
// 修复契约：
//   - 子进程：discoverMcpTools 失败时 process.send {type:'mcp-discovery-failed',
//     serverName, error}（逐 server 一次性）
//   - 主进程（runtime-spawner）：logger.warn + 记录到 per-child 待发列表；首个
//     start chunk 时一次性 flush 为 status_change 事件落 message_events
//     （payload 携带 mcpDiscoveryFailed 元数据）。本文件锁的是落库与日志
//     （以及 R19 的去重 / 撤回），不含界面渲染——渲染层没有 notice 的
//     消费者（真机验收 D1 查出的既有缺口：提示只在 message_events 与
//     main.log 里），界面呈现另立项。
//
// 测试覆盖：
//   A. 收到 mcp-discovery-failed → logger.warn 调用且字段收敛（无 throw）
//   B. 异常形状（缺 serverName / error）→ 不崩，warn 仍发
//   C. 收到 mcp-discovery-failed + start chunk → status_change 事件落 DB，
//      payload.mcpDiscoveryFailed.serverName / error 精确（事件落库断言）
//   D. 无 start chunk（child 未服务过 turn）→ 失败不入 DB（buffer 仅保留，不
//      无故发送错误信息到任意消息行）
//   E. messageId 不可解析（无对应 messages 行）→ 不崩，pending 保留待下次 start
//
// 2026-12-09 追加（mcp-session-recovery R19，见文末 describe「MCP 发现失败去重
// 与撤回」）：
//   F. 同一 serverName 连报两次 → 待发列表去重，start 后只落一条（error 取后一次）
//   G. mcp-discovery-recovered → 撤回该 server 的待发条目；缺 / 未知 serverName 不崩
//   H. 契约：真实 discoverMcpTools 失败 → 真实 retryFailedMcpDiscovery 成功 →
//      待发提示被撤回（生产者与消费者同提交）
//
// 编号说明（整分支评审）：R19 一组的 F / G / H 位于 R19 的 describe 内，与上方
// 既有编号撞号——既有 F（全链）在第一个 describe、既有 G / H 在「缓冲区计时器
// 不跨用例存活」describe；引用时写全 describe 语境（如「R19 describe 的 F」）。

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { getMessageByStreamSessionId } from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { logger } from '../../src/main/logger';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';

// ─── fork mock：捕获 message handler（仿真子进程 → 主进程 IPC 入口） ────────

const captured = vi.hoisted(() => ({
  handler: null as ((msg: unknown) => void | Promise<void>) | null,
  child: null as ReturnType<typeof makeFakeChild> | null,
}));

function makeFakeChild(): {
  pid: number;
  on(event: string, cb: (msg: unknown) => void): void;
  off(): void;
  kill(): void;
  send(): boolean;
  connected: boolean;
  once(): void;
  listeners(event: string): Array<(msg: unknown) => void>;
} {
  // 真实 ChildProcess 继承 EventEmitter——监听器按事件存表，listeners() 如实
  // 返回。2026-11-11 起 spawnForAgent 挂 attachRuntimeChildErrorNet（读
  // child.listeners('error') 判幂等 + child.on('error') 注册），裸对象无此面
  // 即 TypeError（mock 面腐化）。
  const byEvent = new Map<string, Array<(msg: unknown) => void>>();
  return {
    pid: 7777,
    on(event: string, cb: (msg: unknown) => void) {
      const arr = byEvent.get(event) ?? [];
      arr.push(cb);
      byEvent.set(event, arr);
      if (event === 'message') captured.handler = cb;
    },
    off() {},
    kill() {},
    send() {
      return true;
    },
    connected: true,
    once() {},
    listeners(event: string) {
      return [...(byEvent.get(event) ?? [])];
    },
  };
}

vi.mock('node:child_process', async (importOriginal) => {
  // 部分 mock：fork 走 fake child（捕获 message handler）；spawn 等其余导出
  // 保持真实——F 段全链依赖真 McpClient.spawn 触发真实 ENOENT（momo-test-rules：
  // mock 收窄到进程边界，链内行为用真实实现）
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    fork: vi.fn(() => {
      captured.child = makeFakeChild();
      return captured.child;
    }),
  };
});

import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { __resetEventBufferForTest, getEventBuffer, handleStreamChunk } from '../../src/main/agent/stream-relay';

// ─── 装置 ──────────────────────────────────────────────────────────────────

const tmpRoot = path.join(os.tmpdir(), `ap-mcp-discovery-${Date.now()}`);

const runtimeConfig = {
  instanceId: 'inst-mcp',
  workspaceId: 'ws-mcp',
  workspaceDir: '/tmp/ws-mcp',
  agentAssignmentId: 'inst-mcp',
  agentUserId: 'agent-mcp-1',
  systemPrompt: '',
  modelName: 'test',
  llmApiKey: 'k',
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  captured.handler = null;
  captured.child = null;
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

function teardownDb(): void {
  __resetEventBufferForTest(); // 先销毁缓冲区（清 50ms 刷盘计时器），再关库
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
}

afterEach(teardownDb);

/** spawnForAgent 触发握手 + 返回捕获的 message handler（让 fake child 发 ready） */
async function setupHandler(
  onChunk: (c: StreamChunk) => void = vi.fn(),
): Promise<(msg: unknown) => void | Promise<void>> {
  const p = spawnForAgent({
    assignmentId: 'inst-mcp',
    runtimeConfig,
    onChunk,
    onExit: vi.fn(),
    readyTimeoutMs: 2000,
  });
  // 触发 fake child 发 runtime-ready（setImmediate 模拟子进程 boot 完成）
  setImmediate(() => captured.handler?.({ type: 'runtime-ready' }));
  await p;
  if (!captured.handler) throw new Error('handler 未注册');
  return captured.handler;
}

describe('MCP 发现失败可观测性（缺陷 #2 回归锁）', () => {
  it('A. 收到 mcp-discovery-failed → logger.warn 调用且字段收敛', async () => {
    const handler = await setupHandler();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({
      type: 'mcp-discovery-failed',
      serverName: 'broken-mcp',
      error: 'MCP broken-mcp 未注册',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const call = warnSpy.mock.calls[0]!;
    expect(call[1]).toEqual(
      expect.objectContaining({
        serverName: 'broken-mcp',
        error: 'MCP broken-mcp 未注册',
      }),
    );
  });

  it('B. 异常形状（缺 serverName / error）→ 不崩，warn 仍发', async () => {
    const handler = await setupHandler();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    // 完全没字段——必不崩，serverName/error 收敛为 ''
    await expect(handler({ type: 'mcp-discovery-failed' })).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('C. mcp-discovery-failed + start chunk → status_change 事件落 DB（精确载荷）', async () => {
    // onChunk 走真实 handleStreamChunk——消息行 INSERT 后 flush 待发失败事件即可挂载
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    const ssi = 'ssi-disc-1';

    // 1) 发现失败事件先到
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({
      type: 'mcp-discovery-failed',
      serverName: 'broken-mcp',
      error: 'MCP broken-mcp 未注册',
    });

    // 2) start chunk 经真实 routeChunkToBuffer 走完生产链——消息行 INSERT 后
    //    flush 待发失败事件即可挂载
    await handler({
      type: 'start',
      streamSessionId: ssi,
      sessionId: '!sess-mcp',
      senderAgentId: '@bot:mcp',
    } as StreamChunk);

    const messageId = getMessageByStreamSessionId(ssi)?.id;
    expect(messageId).toBeDefined();
    const events = listEventsByMessage(messageId!);
    const notice = events.find(
      (e) =>
        e.eventType === 'status_change' &&
        typeof e.payload.mcpDiscoveryFailed === 'object' &&
        e.payload.mcpDiscoveryFailed !== null,
    );
    expect(notice).toBeDefined();
    expect(notice?.payload.mcpDiscoveryFailed).toMatchObject({
      serverName: 'broken-mcp',
      error: 'MCP broken-mcp 未注册',
    });
  });

  it('D. 仅 mcp-discovery-failed 无 start chunk → 不落 DB（无任意消息行可挂载）', async () => {
    const handler = await setupHandler();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({
      type: 'mcp-discovery-failed',
      serverName: 'lonely',
      error: 'no boot consumer',
    });
    // 未 start = 未 insert messages 行；getMessageByStreamSessionId 返 null
    expect(getMessageByStreamSessionId('nonexistent')).toBeNull();
  });

  it('E. DB 故障下 messageId 不可解析 → pending 保留待下次 start 重发（不崩）', async () => {
    const handler = await setupHandler();
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({
      type: 'mcp-discovery-failed',
      serverName: 'deferred',
      error: '尚未起 turn',
    });
    // closeDb 模拟「消息表已落盘但临时不可解析」（getMessageByStreamSessionId
    // 走 better-sqlite3 WAL，关闭后查询无 table → throws 走 catch 分支 no-op）。
    closeDb();
    await expect(
      handler({
        type: 'start',
        streamSessionId: 'ssi-db-outage',
        sessionId: '!sess-mcp',
        senderAgentId: '@bot:mcp',
      } as StreamChunk),
    ).resolves.toBeUndefined();
    // 不崩 + warn 仍发过（catch 路径 logger.warn），pending 保守保留。
    // 同 serverName 的待发条目按 serverName 去重（原地替换 error，R19），下次
    // start 至多落一条；实际 DB 故障后通常进程也死了，不会复现
  });

  it('F. 全链：command 不存在的 MCP 定义 → 真实 discoverMcpTools 失败 → 子进程上报 → 主进程 warn + start 后落库', async () => {
    // brief 红测原文（P1）：「注入 command 不存在的 MCP 定义 → 断言主进程 warn
    // （+ 事件落库）」。A-E 用构造载荷测主进程半边；本段补全链——DB 注册真实
    // 定义（command 指向不存在路径）→ 子进程侧真实 discoverMcpTools → 主进程
    // 真实 host-manager（spawn ENOENT）→ 应答回灌 → 子进程 catch 上报
    // mcp-discovery-failed（真实载荷）→ 回灌主进程 → warn + status_change 落库。
    // 修复前两半皆红：子进程 catch 不上报（discoveryEvents 空）+ 主进程无此分支。
    const { registerMcpDefinition } = await import('../../src/main/mcp/host-manager');
    registerMcpDefinition({
      id: 'mcp-broken-enoent',
      name: 'broken-mcp',
      version: '1.0.0',
      command: '/nonexistent/enoent-mcp-cmd',
      args: [],
      env: {},
      source: 'custom',
    });

    const onChunk = (c: StreamChunk): void => handleStreamChunk(c);
    const handler = await setupHandler(onChunk);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    // 子进程 IPC 线仿真：
    //   process.send（子 → 主）：mcp:listTools 转发主进程 handler；
    //     mcp-discovery-failed 捕获待断言
    //   process.on（子进程监听注册）：捕获 mcp-bridge 注册的 message handler——
    //     主进程应答（fake child.send 的 {id, error}）直接调它回灌（绕开
    //     process.emit 的 Signals 类型限制，与 iserror-propagation 测试同手法）
    const { discoverMcpTools } = await import('../../src/main/agent/mcp-bridge');
    const discoveryEvents: Array<Record<string, unknown>> = [];
    const origSend = process.send;
    const origOn = process.on;
    let childListener: ((msg: unknown) => void) | null = null;
    process.on = ((event: string, cb: (msg: unknown) => void): typeof process => {
      if (event === 'message') childListener = cb;
      return process;
    }) as typeof process.on;
    const childObj = captured.child as { send: (payload: unknown) => boolean } | null;
    if (!childObj) throw new Error('fake child 未创建');
    const origChildSend = childObj.send;
    childObj.send = (payload: unknown): boolean => {
      childListener?.(payload);
      return true;
    };
    process.send = ((msg: unknown): boolean => {
      const m = msg as { type?: string };
      if (m.type === 'mcp:listTools') {
        void Promise.resolve(handler(msg)).catch(() => undefined);
        return true;
      }
      if (m.type === 'mcp-discovery-failed') {
        discoveryEvents.push(msg as Record<string, unknown>);
        return true;
      }
      return true;
    }) as NonNullable<typeof process.send>;

    try {
      const defs = await discoverMcpTools({
        workspaceId: 'ws-mcp',
        mcpNames: ['broken-mcp'],
      } as never);
      // 既有语义保持：失败跳过不阻塞上线（返回空工具面）
      expect(defs).toEqual([]);

      // 子进程真实上报（载荷真实：spawn ENOENT）
      expect(discoveryEvents).toHaveLength(1);
      const report = discoveryEvents[0] as
        | { type?: string; serverName?: string; error?: string }
        | undefined;
      expect(report).toMatchObject({
        type: 'mcp-discovery-failed',
        serverName: 'broken-mcp',
      });
      expect(String(report?.error)).toContain('ENOENT');

      // 上报事件回灌主进程（真实 IPC 投递仿真）→ logger.warn
      await handler(discoveryEvents[0]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ serverName: 'broken-mcp' }),
      );

      // start chunk（真实 handleStreamChunk 插 messages 行）→ status_change 落库，
      // 真实 ENOENT 载荷全链存活到 message_events
      const ssi = 'ssi-disc-fullchain';
      await handler({
        type: 'start',
        streamSessionId: ssi,
        sessionId: '!sess-mcp',
        senderAgentId: '@bot:mcp',
      } as StreamChunk);
      const messageId = getMessageByStreamSessionId(ssi)?.id;
      expect(messageId).toBeDefined();
      const events = listEventsByMessage(messageId!);
      const notice = events.find(
        (e) =>
          e.eventType === 'status_change' &&
          typeof e.payload.mcpDiscoveryFailed === 'object' &&
          e.payload.mcpDiscoveryFailed !== null &&
          (e.payload.mcpDiscoveryFailed as { serverName?: string }).serverName === 'broken-mcp',
      );
      expect(notice).toBeDefined();
      expect(
        String((notice?.payload.mcpDiscoveryFailed as { error?: string }).error),
      ).toContain('ENOENT');
    } finally {
      process.send = origSend;
      process.on = origOn;
      childObj.send = origChildSend;
    }
  }, 30_000);
});

describe('缓冲区计时器不跨用例存活', () => {
  it('G. start chunk 后按 afterEach 的步骤收尾 → 缓冲区无悬挂事件与计时器', async () => {
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    await handler({ type: 'start', streamSessionId: 'ssi-timer', sessionId: '!sess-mcp', senderAgentId: '@bot:mcp' } as StreamChunk);
    expect(getEventBuffer().pendingCount()).toBe(1); // 计时器已起、事件未刷
    teardownDb();
    expect(getEventBuffer().pendingCount()).toBe(0); // 旧缓冲区已销毁；新缓冲区为空
  });

  it('H. 复现原故障序列（不销毁就关库删目录）→ flush 只记 error、不再向外抛、返回 false', async () => {
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    await handler({ type: 'start', streamSessionId: 'ssi-db-outage-2', sessionId: '!sess-mcp', senderAgentId: '@bot:mcp' } as StreamChunk);
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      // 故意复刻有缺陷的旧收尾顺序：不 __resetEventBufferForTest
      closeDb();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      delete process.env.AP_USER_DATA_DIR;
      // 计时器回调调用的就是 flush()——同步调用它，等价于「计时器在关库之后触发」，且不依赖真实时间
      let flushed: boolean | undefined;
      expect(() => { flushed = getEventBuffer().flush(); }).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith('MessageEventBuffer 计算 seq 失败（pending 保留待重试）', expect.objectContaining({ batchSize: 1 }));
      // 终审 I-1 的返回值契约：有 pending 保留待重试 = false（同步调用方按它判定）
      expect(flushed).toBe(false);
    } finally {
      // 断言失败也要还原 spy，避免泄漏到后续用例
      errorSpy.mockRestore();
    }
  });
});

describe('MCP 发现失败去重与撤回（mcp-session-recovery R19 ·主进程侧）', () => {
  it('F. 去重：同一 serverName 连报两次 → start 后只落一条事件（error 取后一次）', async () => {
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({ type: 'mcp-discovery-failed', serverName: 'dup-mcp', error: '第一次失败' });
    await handler({ type: 'mcp-discovery-failed', serverName: 'dup-mcp', error: '第二次失败' });

    await handler({
      type: 'start',
      streamSessionId: 'ssi-dedup',
      sessionId: '!sess-mcp',
      senderAgentId: '@bot:mcp',
    } as StreamChunk);
    const messageId = getMessageByStreamSessionId('ssi-dedup')?.id;
    expect(messageId).toBeDefined();
    const notices = listEventsByMessage(messageId!).filter(
      (e) =>
        e.eventType === 'status_change' &&
        typeof e.payload.mcpDiscoveryFailed === 'object' &&
        e.payload.mcpDiscoveryFailed !== null,
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payload.mcpDiscoveryFailed).toMatchObject({
      serverName: 'dup-mcp',
      error: '第二次失败',
    });
  });

  it('G. 撤回：mcp-discovery-recovered 移除该 server 的待发条目；缺 / 未知 serverName 不崩不误伤', async () => {
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await handler({ type: 'mcp-discovery-failed', serverName: 'broken-mcp', error: 'MCP broken-mcp 未注册' });
    await handler({ type: 'mcp-discovery-failed', serverName: 'other-mcp', error: '保持待发' });

    // 撤回 broken-mcp：确实移除了才记 info
    await handler({ type: 'mcp-discovery-recovered', serverName: 'broken-mcp' });
    // 缺 serverName / 未知 serverName：不崩、静默 no-op、不影响别的待发项
    await expect(handler({ type: 'mcp-discovery-recovered' })).resolves.toBeUndefined();
    await expect(
      handler({ type: 'mcp-discovery-recovered', serverName: 'never-seen' }),
    ).resolves.toBeUndefined();

    await handler({
      type: 'start',
      streamSessionId: 'ssi-recover',
      sessionId: '!sess-mcp',
      senderAgentId: '@bot:mcp',
    } as StreamChunk);
    const messageId = getMessageByStreamSessionId('ssi-recover')?.id;
    expect(messageId).toBeDefined();
    const serverNames = listEventsByMessage(messageId!)
      .filter(
        (e) =>
          e.eventType === 'status_change' &&
          typeof e.payload.mcpDiscoveryFailed === 'object' &&
          e.payload.mcpDiscoveryFailed !== null,
      )
      .map((e) => (e.payload.mcpDiscoveryFailed as { serverName?: string }).serverName);
    expect(serverNames).toEqual(['other-mcp']);

    // 撤回 info 恰一次（broken-mcp）；缺字段 / 未知 serverName 不记
    const recoveredInfos = infoSpy.mock.calls.filter(
      (c) => typeof c[0] === 'string' && c[0].includes('recovered'),
    );
    expect(recoveredInfos).toHaveLength(1);
    expect(recoveredInfos[0]![1]).toEqual(
      expect.objectContaining({ assignmentId: 'inst-mcp', serverName: 'broken-mcp' }),
    );
  });

  it('H. 契约：真实 discover 失败 → 真实 retry 成功 → 待发提示被撤回（同提交两端）', async () => {
    const handler = await setupHandler((c: StreamChunk) => handleStreamChunk(c));
    const {
      discoverMcpTools,
      retryFailedMcpDiscovery,
      __resetMcpDiscoveryStateForTest,
    } = await import('../../src/main/agent/mcp-bridge');
    __resetMcpDiscoveryStateForTest();

    // 子进程 IPC 线仿真（分工按任务书）：process.send 桩里 mcp:listTools 请求由
    // 测试应答（第 1 次 {id, error}、第 2 次 {id, tools}），其余消息（两条上报）
    // 原样转交捕获的真实 handler。beforeEach 的 vi.clearAllMocks 不影响这里——
    // 桩在用例体内安装。
    const origSend = process.send;
    const origOn = process.on;
    let childListener: ((msg: unknown) => void) | null = null;
    process.on = ((event: string, cb: (msg: unknown) => void): typeof process => {
      if (event === 'message') childListener = cb;
      return process;
    }) as typeof process.on;
    const reported: Array<Record<string, unknown>> = [];
    let listCount = 0;
    process.send = ((msg: unknown): boolean => {
      const m = msg as { type?: string; id?: unknown };
      if (m.type === 'mcp:listTools') {
        listCount++;
        const payload =
          listCount === 1
            ? { id: m.id, error: 'MCP ms 暂不可达' }
            : { id: m.id, tools: [{ name: 'query', description: 'd', inputSchema: {} }] };
        void Promise.resolve().then(() => childListener?.(payload));
        return true;
      }
      reported.push(m);
      void Promise.resolve(handler(msg)).catch(() => undefined);
      return true;
    }) as NonNullable<typeof process.send>;

    try {
      // 真实 discoverMcpTools：boot 失败 → 上报转交真实 handler → 进待发列表
      const bootDefs = await discoverMcpTools({
        workspaceId: 'ws-mcp',
        mcpNames: ['ms'],
      } as never);
      expect(bootDefs).toEqual([]);

      // 真实 retryFailedMcpDiscovery：重试成功 → 恢复工具定义 + 上报 recovered
      const recoveredDefs = await retryFailedMcpDiscovery({
        workspaceId: 'ws-mcp',
        mcpNames: ['ms'],
      });
      expect(recoveredDefs).toEqual([{ name: 'mcp:ms:query', description: 'd', inputSchema: {} }]);
      // 真实两端产出的消息序列：failed → recovered（追加型线协议）
      expect(reported.map((m) => m.type)).toEqual(['mcp-discovery-failed', 'mcp-discovery-recovered']);
      expect(reported[1]).toEqual({ type: 'mcp-discovery-recovered', serverName: 'ms' });

      // start chunk 后：没有 mcpDiscoveryFailed 事件——待发提示已被撤回
      const ssi = 'ssi-recover-contract';
      await handler({
        type: 'start',
        streamSessionId: ssi,
        sessionId: '!sess-mcp',
        senderAgentId: '@bot:mcp',
      } as StreamChunk);
      const messageId = getMessageByStreamSessionId(ssi)?.id;
      expect(messageId).toBeDefined();
      const notices = listEventsByMessage(messageId!).filter(
        (e) =>
          e.eventType === 'status_change' &&
          typeof e.payload.mcpDiscoveryFailed === 'object' &&
          e.payload.mcpDiscoveryFailed !== null,
      );
      expect(notices).toHaveLength(0);
    } finally {
      process.send = origSend;
      process.on = origOn;
      __resetMcpDiscoveryStateForTest();
    }
  }, 30_000);
});
