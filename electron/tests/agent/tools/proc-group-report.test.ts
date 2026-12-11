// electron/tests/agent/tools/proc-group-report.test.ts
//
// runtime 子进程 → 主进程进程组上报单测与生产点行为锁（任务 4）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reportProcGroupRegister, reportProcGroupExit } from '../../../src/main/agent/tools/proc-group-report';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { ShellTools, __setNetQueryForTest } from '../../../src/main/agent/tools/shell-tools';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import { takeBgCommands } from '../../../src/main/agent/tools/background-tasks';

type SendFn = (message: unknown) => boolean;
/** 与 tests/setup/forks-ipc-guard.ts 同一种写法：属性替换收集上行消息 */
function stubSend(fn: SendFn): void { (process as { send?: SendFn }).send = fn; }
function restoreSend(): void { (process as { send?: SendFn }).send = undefined; }

describe('proc-group 上报（runtime 子进程 → 主进程）', () => {
  afterEach(restoreSend);

  it('登记消息带 spawnedAt；退出消息带 exitedAt；pid 原样放在 pgid 字段', () => {
    const send = vi.fn<SendFn>(() => true);
    stubSend(send);
    reportProcGroupRegister('s1', 4242, 1000);
    reportProcGroupExit('s1', 4242);
    const [reg, exit] = send.mock.calls.map((c) => c[0]) as Array<Record<string, unknown>>;
    expect(reg).toMatchObject({ type: 'proc-group:register', streamSessionId: 's1', pgid: 4242 });
    expect(reg?.spawnCalledAt).toBe(1000);
    expect(typeof reg?.spawnedAt).toBe('number');
    expect(exit).toMatchObject({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 4242 });
    expect(typeof exit?.exitedAt).toBe('number');
  });

  it('没有 IPC 通道（单测 / 直跑）时静默 no-op', () => {
    expect(() => reportProcGroupRegister('s1', 1, 1000)).not.toThrow();
    expect(() => reportProcGroupExit('s1', 1)).not.toThrow();
  });

  it('process.send 必须以方法调用形式触发（this === process），且时间戳落在调用窗口内', () => {
    const sent: Array<Record<string, unknown>> = [];
    stubSend(function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 被裸调用（this 不是 process）');
      sent.push(msg as Record<string, unknown>);
      return true;
    });
    const before = Date.now();
    reportProcGroupRegister('s-this', 777, before - 5);
    reportProcGroupExit('s-this', 777);
    const after = Date.now();

    expect(sent).toHaveLength(2);
    const [reg, exit] = sent;
    expect(reg?.spawnCalledAt).toBe(before - 5);
    expect(reg?.spawnedAt as number).toBeGreaterThanOrEqual(before);
    expect(reg?.spawnedAt as number).toBeLessThanOrEqual(after);
    expect(exit?.exitedAt as number).toBeGreaterThanOrEqual(reg?.spawnedAt as number);
    expect(exit?.exitedAt as number).toBeLessThanOrEqual(after);
  });
});

describe('bash 生产点真实子进程上报（shell-tools / shell-background）', () => {
  let tmpRoot: string;
  let tmpDir: string;
  let ctx: ToolContext;

  beforeEach(() => {
    tmpRoot = path.join(os.tmpdir(), `ap-proc-report-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    tmpDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(tmpDir, { recursive: true });
    __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({
      platform: 'linux',
      sandboxTool: null,
      toolVersion: null,
      available: false,
      unavailableReason: 'bwrap 未安装',
      windowsShell: null,
      executionPolicy: null,
      probedAt: 0,
    });
    __setNetQueryForTest(async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }));
    ctx = {
      wsFs: new WorkspaceFS(tmpDir),
      workspaceId: 'test-ws',
      workspaceDir: tmpDir,
      skillRegistry: {} as ToolContext['skillRegistry'],
      streamSessionId: 'stream-report-real',
      roomId: 'test-room',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: ['bash'], deniedTools: [] },
      creatorUserId: '',
    };
  });

  afterEach(() => {
    restoreSend();
    __setNetQueryForTest(null);
    __setSandboxSettingsForTest(null);
    __setSandboxStateForTest(null);
    takeBgCommands(ctx.streamSessionId);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('前台 bash 正常结束（未转后台）也会上报带 spawnCalledAt/spawnedAt 的登记与 proc-group:exit', async () => {
    const sent: Array<Record<string, unknown>> = [];
    stubSend(function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 被裸调用（this 不是 process）');
      sent.push(msg as Record<string, unknown>);
      return true;
    });

    const before = Date.now();
    const res = await new ShellTools().execute('bash', { command: 'true' }, ctx);
    expect(res).toContain('exit_code: 0');

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'proc-group:exit')).toBe(true);
    }, { timeout: 3000 });

    const reg = sent.find((m) => m.type === 'proc-group:register');
    const exit = sent.find((m) => m.type === 'proc-group:exit');
    expect(reg).toBeDefined();
    expect(exit).toBeDefined();
    expect(reg?.streamSessionId).toBe('stream-report-real');
    expect(typeof reg?.pgid).toBe('number');
    expect(typeof reg?.spawnCalledAt).toBe('number');
    expect(typeof reg?.spawnedAt).toBe('number');
    expect(reg?.spawnCalledAt as number).toBeGreaterThanOrEqual(before);
    expect(reg?.spawnedAt as number).toBeGreaterThanOrEqual(reg?.spawnCalledAt as number);
    expect(exit?.streamSessionId).toBe('stream-report-real');
    expect(exit?.pgid).toBe(reg?.pgid);
    expect(typeof exit?.exitedAt).toBe('number');
    expect(exit?.exitedAt as number).toBeGreaterThanOrEqual(reg?.spawnCalledAt as number);
  });

  it('显式后台（run_in_background: true）退出时同样上报带时刻的登记与 proc-group:exit', async () => {
    const sent: Array<Record<string, unknown>> = [];
    stubSend(function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 被裸调用（this 不是 process）');
      sent.push(msg as Record<string, unknown>);
      return true;
    });

    const before = Date.now();
    const res = await new ShellTools().execute('bash', { command: 'true', run_in_background: true }, ctx);
    expect(res).toContain('exit_code: 0');

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'proc-group:exit')).toBe(true);
    }, { timeout: 3000 });

    const reg = sent.find((m) => m.type === 'proc-group:register');
    const exit = sent.find((m) => m.type === 'proc-group:exit');
    expect(reg).toBeDefined();
    expect(exit).toBeDefined();
    expect(reg?.streamSessionId).toBe('stream-report-real');
    expect(typeof reg?.pgid).toBe('number');
    expect(typeof reg?.spawnCalledAt).toBe('number');
    expect(typeof reg?.spawnedAt).toBe('number');
    expect(reg?.spawnCalledAt as number).toBeGreaterThanOrEqual(before);
    expect(reg?.spawnedAt as number).toBeGreaterThanOrEqual(reg?.spawnCalledAt as number);
    expect(exit?.streamSessionId).toBe('stream-report-real');
    expect(exit?.pgid).toBe(reg?.pgid);
    expect(typeof exit?.exitedAt).toBe('number');
    expect(exit?.exitedAt as number).toBeGreaterThanOrEqual(reg?.spawnCalledAt as number);
  });
});
