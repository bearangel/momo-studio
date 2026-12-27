// 验证 v1.5.1 修复：bash 工具监听外部 abortSignal，被中断时立即 SIGKILL + resolve
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import { ShellTools, __setPermissionRequesterForTest } from '../../../src/main/agent/tools/shell-tools';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import { findBgCommand, groupAlive, takeBgCommands } from '../../../src/main/agent/tools/background-tasks';

/** 从形态 B 文本里提取后台命令编号（形如 bg-3f9a2c） */
function bgIdOf(result: string): string {
  const m = /编号 (bg-[0-9a-f]{6})/.exec(result);
  if (!m) throw new Error(`结果里没有后台命令编号：${result.slice(0, 200)}`);
  return m[1] ?? '';
}

/** 测试用 settings 构造器：2026-11-05 起 SandboxSettings 含 mode/networkPolicy/writePolicy（默认 confined） */
function settings(mode: 'strict' | 'permissive', networkPolicy: 'deny' | 'allow') {
  return { mode, networkPolicy, writePolicy: 'confined' as const };
}

describe('ShellTools abortSignal 响应', () => {
  // v2.4：bash 走 resolveShellSpawn——注入 permissive + 沙箱不可用，保证真实 spawn 可达
  beforeEach(() => {
    __setSandboxSettingsForTest(settings('permissive', 'deny'));
    __setSandboxStateForTest({
      platform: 'linux', sandboxTool: null, toolVersion: null,
      available: false, unavailableReason: 'bwrap 未安装', windowsShell: null,
      executionPolicy: null, probedAt: 0,
    });
  });
  afterEach(() => {
    __setSandboxSettingsForTest(null);
    __setSandboxStateForTest(null);
    __setPermissionRequesterForTest(null);
  });

  const itDarwin = process.platform === 'darwin' ? it : it.skip;

  itDarwin('等待权限桥审批时 abortSignal 触发 → 抛 AbortError（不重跑）', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    __setSandboxStateForTest({
      platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec',
      available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0,
    });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-shell-abort-perm-'));
    const controller = new AbortController();
    let requested = false;
    __setPermissionRequesterForTest((_input, signal) => new Promise((_resolve, reject) => {
      requested = true;
      const fail = (): void => {
        const err = new Error('权限申请已中断');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal?.aborted) fail();
      else signal?.addEventListener('abort', fail, { once: true });
    }));
    const ctx: ToolContext = {
      wsFs: new WorkspaceFS(tmpDir),
      workspaceId: 'test-ws',
      workspaceDir: tmpDir,
      skillRegistry: { list: () => [] } as never,
      streamSessionId: 'ssn',
      roomId: '!r',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '',
      abortSignal: controller.signal,
    };
    try {
      const pending = new ShellTools().execute('bash', {
        command: `echo 'cp: /usr/local/momo-abort-probe/x: Operation not permitted' >&2; exit 1`,
      }, ctx);
      await vi.waitFor(() => expect(requested).toBe(true));
      controller.abort();
      const err = await pending.then(() => null).catch((e: Error) => e);
      expect(err?.name).toBe('AbortError');
      expect(err?.message).toMatch(/被中断/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 10_000);

  it('外部 abortSignal 触发时立即 SIGKILL bash 子进程', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-shell-abort-'));
    const controller = new AbortController();
    const ctx: ToolContext = {
      wsFs: new WorkspaceFS(tmpDir),
      workspaceId: 'test-ws',
      workspaceDir: tmpDir,
      skillRegistry: { list: () => [] } as never,
      streamSessionId: 'ssn',
      roomId: '!r',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '',
      abortSignal: controller.signal,
    };

    const tools = new ShellTools();
    // 启动 sleep 30（远超测试时长，正常需要 30s 才返回）
    const promise = tools.execute('bash', { command: 'sleep 30', timeoutMs: 60000 }, ctx);

    // 给 bash spawn 一点时间启动
    await new Promise((r) => setTimeout(r, 200));

    // 触发外部中断
    const startAbort = Date.now();
    controller.abort();

    // v1.5.2: bash 被 abort 时 reject AbortError（chat loop 据此跳出，不推结果给 LLM 防死循环）
    await expect(promise).rejects.toThrow(/被中断/);
    const elapsed = Date.now() - startAbort;

    // 验证：100ms 内返回（不是 30s 后）
    expect(elapsed).toBeLessThan(1000);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('未传 abortSignal 时 bash 行为不变（向后兼容）', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-shell-no-abort-'));
    const ctx: ToolContext = {
      wsFs: new WorkspaceFS(tmpDir),
      workspaceId: 'test-ws',
      workspaceDir: tmpDir,
      skillRegistry: { list: () => [] } as never,
      streamSessionId: 'ssn',
      roomId: '!r',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '',
      // 不传 abortSignal
    };

    const tools = new ShellTools();
    const result = await tools.execute('bash', { command: 'echo hello' }, ctx);
    expect(result).toContain('hello');
    expect(result).not.toContain('用户中断');
    // v2.4：正常执行结果带 sandbox 标记（permissive 降级直跑）
    expect(result).toContain('sandbox: unsandboxed:');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Task 5（到点转后台）：等待中的读取被用户停止打断 → 抛 AbortError；
  // 已转后台的命令进程组仍要被杀（转后台不摘 abort 监听）。
  it('等待中的读取在用户停止时抛 AbortError，进程被杀', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-shell-abort-bgread-'));
    const controller = new AbortController();
    const c: ToolContext = {
      wsFs: new WorkspaceFS(tmpDir),
      workspaceId: 'test-ws',
      workspaceDir: tmpDir,
      skillRegistry: { list: () => [] } as never,
      streamSessionId: 'ssn',
      roomId: '!r',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
      creatorUserId: '',
      abortSignal: controller.signal,
    };

    const tools = new ShellTools();
    const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 30', timeoutMs: 1000 }, c));
    const reading = tools.execute('bash', { bgId, waitMs: 10000 }, c);
    await new Promise((r) => setTimeout(r, 200));
    controller.abort();
    // 聊天循环据 err.name === 'AbortError' 跳出——name 与 message 一起断言
    const abortErr = await reading.then(() => null).catch((e: Error) => e);
    expect(abortErr).toBeInstanceOf(Error);
    expect(abortErr?.name).toBe('AbortError');
    expect(abortErr?.message).toMatch(/被中断/);
    // SIGKILL 送达后进程组还要几十毫秒才消失
    await vi.waitFor(() => expect(groupAlive(findBgCommand(bgId, 'ssn')!.pgid!)).toBe(false), { timeout: 3000 });
    takeBgCommands('ssn'); // 用例末尾清表
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }, 10_000);
});
