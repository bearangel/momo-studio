// electron/tests/agent/runtime-spawner.test.ts
//
// runtime-spawner 完整实现测试。
// 覆盖 2 个核心场景：spawnForAgent fork runtime-entry + 注册 handlers；
// stopRuntime 发 shutdown 消息（force kill 在 timeoutMs 后由实现触发）。
//
// 用 vi.mock('node:child_process') 拦截 fork()，避免真实拉起子进程。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { spawnForAgent, stopRuntime } from '../../src/main/agent/runtime-spawner';
import { childKeyFor } from '../../src/main/agent/resource-ops-bridge';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { __resetOpenPendingForTest, resolvePendingOpenByChildExit } from '../../src/main/sandbox/open-external';
import { __setSandboxStateForTest } from '../../src/main/sandbox/probe';

// fork mock 捕获槽：message handler 与 child.send——确认门接线用例直接驱动
const captured = vi.hoisted(() => ({
  handler: null as ((msg: unknown) => void) | null,
  send: null as ReturnType<typeof vi.fn> | null,
}));

// mock fork（避免真实 fork runtime-entry）。P0 boot 握手契约：真实子进程在
// 注册完监听器后异步发一次性 {type:'runtime-ready'}——mock 以 setImmediate
// 仿真该时序（消息监听器注册后、测试 await 恢复前到达）。
// Task 8 起 resource-ops 静态图引入 marketplace/installer（顶层 promisify(execFile)），
// mock 须保 execFile 等真实导出可达——importOriginal 部分化，仅 fork 拦截
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fork: vi.fn(() => {
    const send = vi.fn();
    captured.send = send;
    return {
      pid: 12345,
      on: vi.fn((event: string, cb: (msg: unknown) => void) => {
        if (event === 'message') {
          setImmediate(() => cb({ type: 'runtime-ready' }));
          captured.handler = cb;
        }
      }),
      off: vi.fn(),
      send,
      kill: vi.fn(),
    listeners: vi.fn(() => []),
      connected: true,
      once: vi.fn(),
    };
  }),
}));

// 2026-11-11 文件 IO 设置起 spawnForAgent 读 global_settings（kv_store）——
// 沿 resource-ops.test.ts 夹具：临时目录 + 全量迁移
const tmpRoot = path.join(os.tmpdir(), `ap-spawner-${Date.now()}`);
beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});
afterEach(() => {
  closeDb();
  delete process.env.AP_USER_DATA_DIR;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// 沙箱探测快照：win32 spawn 时把主进程缓存结果塞进 AGENT_CONFIG（子进程零 spawn）。
// 用真实 probe 的测试钩子注入，不 mock 模块——保持「快照 = 主进程探测产物」语义。

describe('runtime-spawner', () => {
  it('spawnForAgent fork runtime-entry + 注册 handlers', async () => {
    const opts = {
      assignmentId: 'inst1',
      runtimeConfig: {
        instanceId: 'inst1', workspaceId: 'ws1', workspaceDir: '/tmp',
        agentAssignmentId: 'inst1', agentUserId: 'agent-bot-x1', teamSessionId: 'sess-team',
        systemPrompt: '', modelName: 'gpt-4', llmApiKey: 'key',
      } as never,
      onChunk: vi.fn(),
      onExit: vi.fn(),
    };
    const runtime = await spawnForAgent(opts);
    expect(runtime.child.pid).toBe(12345);
    expect(runtime.assignmentId).toBe('inst1');
    expect(runtime.child.on).toHaveBeenCalled();
  });

  it('win32：沙箱探测快照随 AGENT_CONFIG 下传（子进程零 PowerShell spawn）', async () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    __setSandboxStateForTest({
      platform: 'win32',
      sandboxTool: null,
      toolVersion: null,
      available: false,
      unavailableReason: null,
      windowsShell: 'pwsh.exe',
      executionPolicy: 'RemoteSigned',
      probedAt: Date.now(),
    });
    try {
      const { fork } = await import('node:child_process');
      vi.mocked(fork).mockClear();
      await spawnForAgent({
        assignmentId: 'inst-win',
        runtimeConfig: { instanceId: 'inst-win', workspaceId: 'ws1', workspaceDir: 'C:/tmp' } as never,
        onChunk: vi.fn(),
        onExit: vi.fn(),
      });
      const call = vi.mocked(fork).mock.calls.at(-1)!;
      const env = (call[2] as { env: NodeJS.ProcessEnv }).env;
      const cfg = JSON.parse(env.AGENT_CONFIG ?? '{}') as { sandboxProbe?: unknown };
      expect(cfg.sandboxProbe).toEqual({
        windowsShell: 'pwsh.exe',
        executionPolicy: 'RemoteSigned',
      });
    } finally {
      Object.defineProperty(process, 'platform', original);
      __setSandboxStateForTest(null);
    }
  });

  it('stopRuntime 发 shutdown + 等 + force kill', async () => {
    const { fork } = await import('node:child_process');
    const mockChild = (fork as ReturnType<typeof vi.fn>).mock.results[0]?.value ?? {
      send: vi.fn(), kill: vi.fn(), on: vi.fn(), connected: true,
    };
    await stopRuntime(mockChild as never, { timeoutMs: 100 });
    expect(mockChild.send).toHaveBeenCalledWith({ type: 'shutdown' });
  });

  it('resource-op 确认门接线：后台流 fail-closed；end 清流后前台走确认通道（spec §7.3）', async () => {
    await spawnForAgent({
      assignmentId: 'inst-gate',
      runtimeConfig: {
        instanceId: 'inst-gate', workspaceId: 'ws-gate', workspaceDir: '/tmp',
        agentAssignmentId: 'inst-gate', agentUserId: 'agent-gate-1',
        systemPrompt: '', modelName: 'gpt-4', llmApiKey: 'key',
      } as never,
      onChunk: vi.fn(),
      onExit: vi.fn(),
    });
    const handler = captured.handler!;
    const send = captured.send!;
    send.mockClear();

    // 后台流：start chunk 携带 parentStreamSessionId（dispatch 子链标识）→
    // 需确认 op 立即拒绝，不触碰确认通道
    handler({ type: 'start', streamSessionId: 's-bg', sessionId: 'sess-1', senderAgentId: 'agent-gate-1', parentStreamSessionId: 'pm-1' });
    handler({ type: 'resource-op', id: 'q1', op: 'updateProfile', args: {} });
    await new Promise((r) => setImmediate(r));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'q1', error: expect.stringContaining('后台'),
    }));

    // end 清流 → 同一 child 的下一个请求按前台处理：走确认通道
    //（测试环境无 BrowserWindow 窗口 → 确认通道按「无人在场」拒绝收敛）
    send.mockClear();
    handler({ type: 'end', streamSessionId: 's-bg', finishReason: 'stop' });
    handler({ type: 'resource-op', id: 'q2', op: 'updateProfile', args: {} });
    await new Promise((r) => setImmediate(r));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'q2', error: expect.stringContaining('拒绝了本次变更'),
    }));
  });

  it('open-external:request 消息进入处理：workspaceId 取 spawn 闭包、不取消息体；childKey 与资源桥同源', async () => {
    // 播卡需要可用窗口：注入假 BrowserWindow，卡载荷里的 canSession / sessionTitle 用来判定归属口径
    const windows: Array<{ isDestroyed: () => boolean; webContents: { send: ReturnType<typeof vi.fn> } }> = [];
    const win = { isDestroyed: () => false, webContents: { send: vi.fn() } };
    windows.push(win);
    __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => windows } });
    try {
      const db = getDb();
      db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
        .run('ws-gate', '闭包工作空间', '/tmp/none', 'u-test');
      db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)')
        .run('ws-other', '另一工作空间', '/tmp/none', 'u-test');
      db.prepare(
        'INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
      ).run('s-gate', 'ws-gate', '闭包会话', 'chat', Date.now(), Date.now());
      db.prepare(
        'INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
      ).run('s-other', 'ws-other', '别的会话', 'chat', Date.now(), Date.now());
      const insertMsg = db.prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertMsg.run('m-gate', 's-gate', 'agent-x', 'message', '', 'ss-gate', 'ws-gate', Date.now(), Date.now());
      insertMsg.run('m-other', 's-other', 'agent-x', 'message', '', 'ss-other', 'ws-other', Date.now(), Date.now());

      const runtime = await spawnForAgent({
        assignmentId: 'inst-open',
        runtimeConfig: {
          instanceId: 'inst-open', workspaceId: 'ws-gate', workspaceDir: '/tmp',
          agentAssignmentId: 'inst-open', agentUserId: 'agent-open-1', botName: '小开',
          systemPrompt: '', modelName: 'gpt-4', llmApiKey: 'key',
        } as never,
        onChunk: vi.fn(),
        onExit: vi.fn(),
      });
      const handler = captured.handler!;
      const send = captured.send!;
      send.mockClear();
      win.webContents.send.mockClear();

      // 1) 消息体伪造 workspaceId=ws-forged：仍按 spawn 闭包 ws-gate 解析到 s-gate 的会话
      handler({
        type: 'open-external:request', requestId: 'req-open-gate',
        streamSessionId: 'ss-gate', target: '用 VS Code 打开项目', reason: '改代码',
        workspaceId: 'ws-forged',
      });
      await new Promise((r) => setImmediate(r));
      expect(win.webContents.send).toHaveBeenCalledTimes(1);
      expect(win.webContents.send.mock.calls[0]![0]).toBe('open-external:card');
      expect(win.webContents.send.mock.calls[0]![1]).toMatchObject({
        requestId: 'req-open-gate', agentName: '小开', sessionTitle: '闭包会话',
        target: '用 VS Code 打开项目', reason: '改代码', canSession: true,
      });

      // 2) 流属于别的空间：消息体谎称 workspaceId=ws-other，仍按闭包 ws-gate 判定 → 归属不匹配、canSession=false
      handler({
        type: 'open-external:request', requestId: 'req-open-other',
        streamSessionId: 'ss-other', target: '打开别的空间', workspaceId: 'ws-other',
      });
      await new Promise((r) => setImmediate(r));
      expect(win.webContents.send).toHaveBeenCalledTimes(2);
      expect(win.webContents.send.mock.calls[1]![1]).toMatchObject({
        requestId: 'req-open-other', canSession: false, sessionTitle: null,
      });

      // 3) childKey 与资源桥同源：用 childKeyFor(assignmentId, child) 清理 → 两张在途申请均回 runtime-exit
      resolvePendingOpenByChildExit(childKeyFor('inst-open', runtime.child));
      expect(send).toHaveBeenCalledWith({
        type: 'open-external:result', requestId: 'req-open-gate',
        outcome: expect.objectContaining({ ok: false, reason: 'runtime-exit' }),
      });
      expect(send).toHaveBeenCalledWith({
        type: 'open-external:result', requestId: 'req-open-other',
        outcome: expect.objectContaining({ ok: false, reason: 'runtime-exit' }),
      });
    } finally {
      __resetOpenPendingForTest();
      __setElectronApisForTest(null);
    }
  });
});