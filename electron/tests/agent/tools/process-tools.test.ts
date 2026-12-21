// electron/tests/agent/tools/process-tools.test.ts
//
// 回合进程管理工具（E-A，2026-09-25）：
//   1. 参数面：port/pid/pgid 校验、三选一必填（错误路径有中文反馈）
//   2. 非 fork 环境（无 process.send）：桥快速 reject 而非挂等——工具层透传
//   3. 工具注册中心：process_list / process_kill 已登记
//   4. 后台命令三件套（Task 9）：process_keep 说明、process_list 并列后台命令、
//      process_keep 成功后把后台命令标成已保留（主进程应答经 child-ipc-sim 投递）
// （授权击杀/成员清点的真实语义由 tests/sandbox/process-registry.test.ts
//   对真进程锁定；runner 路由由 agent-runner.test.ts 锁定）
import { describe, it, expect, vi } from 'vitest';
import { ProcessTools } from '../../../src/main/agent/tools/process-tools';
import { buildToolRegistry } from '../../../src/main/agent/tools';
import { handleProcessOpResult } from '../../../src/main/agent/tools/process-bridge';
import { registerBgCommand, takeBgCommands } from '../../../src/main/agent/tools/background-tasks';
import { createMemoryTail } from '../../../src/main/agent/tools/background-output';
import { emitChildIpcMessage } from '../child-ipc-sim';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmpRoot = path.join(os.tmpdir(), `ap-proc-tools-${Date.now()}`);
fs.mkdirSync(path.join(tmpRoot, 'ws'), { recursive: true });

const ctx: ToolContext = {
  wsFs: new WorkspaceFS(path.join(tmpRoot, 'ws')),
  workspaceId: 'ws-x',
  workspaceDir: path.join(tmpRoot, 'ws'),
  skillRegistry: {} as ToolContext['skillRegistry'],
  streamSessionId: 'ss-proc-tools',
  roomId: 'room-x',
  sendStreamChunk: () => {},
  permissionConfig: { allowedTools: ['process_list', 'process_kill'], deniedTools: [] },
  creatorUserId: '',
};

const tools = new ProcessTools();

describe('ProcessTools 参数面', () => {
  it('process_kill：三选一必填', async () => {
    await expect(tools.execute('process_kill', {}, ctx)).rejects.toThrow('三选一');
  });

  it('process_kill：非法 port / pid / pgid 有中文反馈（错误路径）', async () => {
    await expect(tools.execute('process_kill', { port: 0 }, ctx)).rejects.toThrow('port');
    await expect(tools.execute('process_kill', { port: 99999 }, ctx)).rejects.toThrow('port');
    await expect(tools.execute('process_kill', { pid: -1 }, ctx)).rejects.toThrow('pid');
    await expect(tools.execute('process_kill', { pgid: 'x' as unknown as number }, ctx)).rejects.toThrow('pgid');
  });

  it('非 fork 环境（无 process.send）：桥快速 reject 中文文案（不挂等超时）', async () => {
    await expect(tools.execute('process_list', {}, ctx)).rejects.toThrow('IPC 不可用');
    await expect(tools.execute('process_kill', { port: 8080 }, ctx)).rejects.toThrow('IPC 不可用');
  });

  it('未知工具名抛错', async () => {
    await expect(tools.execute('process_x', {}, ctx)).rejects.toThrow('未知进程工具');
  });
});

describe('工具注册中心', () => {
  it('process_list / process_kill 已注册且工具定义齐全', () => {
    const defs = buildToolRegistry(ctx).flatMap((m) => m.getDefs());
    const names = defs.map((d) => d.name);
    expect(names).toContain('process_list');
    expect(names).toContain('process_kill');
  });
});

// ═══ 后台命令三件套（Task 9）═══
// 第二至五条模拟主进程应答（process_list 排布、keep 标记、成功文本、auto 追加句）：
// 替换 process.send（被调时按 op 用 emitChildIpcMessage 投 process-op:result——
// 不回应答桥会等 15s 超时），并临时 process.on('message', handleProcessOpResult)；
// 两者都在 finally 复原/摘除——首条（说明锁）与末两条（process_list 说明、收尾
// 核验）依赖 process.send 缺失走桥的快速 reject 路径。
describe('process 工具与后台命令表（Task 9）', () => {
  it('process_keep 的说明：两类情况应当保留，并指向 run_in_background', () => {
    const def = tools.getDefs().find((d) => d.name === 'process_keep')!;
    // 整句锁（逐字）：这段是从「仅用户明确要求保留」翻成「两类情况」的最大改动——全文锁，
    // 不只是片段。任务书 L16 原文照抄（含标点与全角 / 半角）。
    expect(def.description).toBe('把本回合 bash 启动的服务标记为「保留」——回合结束后继续存活。两类情况应当保留：用户明确要求保留；或本会话后续还要继续使用的服务（例如你为端到端测试起的环境，稍后还要修了再测）。一次性命令和无人使用的服务不要保留（回合结束平台自动回收即可）。要保留的服务请用 bash 的 run_in_background 启动——它的输出直接写文件，不依赖 agent 的运行时进程；前台启动（含到点转后台）的服务保留之后不保证长期存活。三选一指定目标（推荐 port）。上限：每工作空间 5 个保留服务，超出需先 process_kill 关旧的。保留服务的生命周期：app 会话内有效（应用重启即全部回收）；用完可用 process_kill(port) 关闭。');
    expect(def.description).toContain('本会话后续还要继续使用的服务');
    expect(def.description).toContain('run_in_background');
    expect(def.description).not.toContain('仅用户明确要求保留时使用');
  });

  it('process_list：先列本回合的后台命令，再列进程组；两者都没有时是原文案', async () => {
    takeBgCommands(ctx.streamSessionId);
    const origSend = process.send;
    const handler = (m: unknown): void => handleProcessOpResult(m);
    // 应答 payload 用变量承载：空态给空组，登记后台命令后换一组非空进程组（带两个成员）
    let listPayload: unknown = { groups: [] };
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const op = msg as { type?: string; requestId?: string };
      if (op.type === 'process-op') {
        emitChildIpcMessage({ type: 'process-op:result', requestId: op.requestId, ok: true, payload: listPayload });
      }
      return true;
    };
    process.on('message', handler);
    // 冻结 Date.now：bgStatusLabel 的秒数恒 0——整段 toBe 的期望串才不会跨秒抖动
    const fixedNow = Date.now();
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      expect(await tools.execute('process_list', {}, ctx)).toBe('（本回合无存活的后台进程组，无保留服务）');
      const cmd = registerBgCommand({
        streamSessionId: ctx.streamSessionId,
        command: 'echo hi\n第二行',
        mode: 'auto',
        timeoutMs: 30000,
        pgid: null,
        sandboxTag: 'unsandboxed:test',
        out: createMemoryTail(1024),
        err: createMemoryTail(1024),
      });
      listPayload = { groups: [{ pgid: 4242, members: [{ pid: 4242, command: 'bash -c sleep 9' }, { pid: 4243, command: 'sleep 9' }] }] };
      // 整段锁：后台命令行在前、进程组信息在后（顺序、分隔符、行格式一起锁）
      const r = await tools.execute('process_list', {}, ctx);
      expect(r).toBe(`后台命令 ${cmd.bgId}：运行中（已运行 0s）  echo hi\npgid 4242:\n  pid 4242  bash -c sleep 9\n  pid 4243  sleep 9`);
    } finally {
      dateSpy.mockRestore();
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
      process.off('message', handler);
      takeBgCommands(ctx.streamSessionId);
    }
  });

  it('process_keep 成功后把对应进程组的后台命令标成已保留', async () => {
    const origSend = process.send;
    const handler = (m: unknown): void => handleProcessOpResult(m);
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const op = msg as { type?: string; requestId?: string };
      if (op.type === 'process-op') {
        emitChildIpcMessage({ type: 'process-op:result', requestId: op.requestId, ok: true, payload: { pgid: 777, port: 8080 } });
      }
      return true;
    };
    process.on('message', handler);
    try {
      const cmd = registerBgCommand({
        streamSessionId: ctx.streamSessionId,
        command: 'sleep 9',
        mode: 'auto',
        timeoutMs: 30000,
        pgid: 777,
        sandboxTag: 'unsandboxed:test',
        out: createMemoryTail(1024),
        err: createMemoryTail(1024),
      });
      await tools.execute('process_keep', { port: 8080 }, ctx);
      expect(cmd.kept).toBe(true);
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
      process.off('message', handler);
      takeBgCommands(ctx.streamSessionId);
    }
  });

  it('process_keep 的成功文本：新口径（带端口 / 不带端口整句 toBe）；pgid 不在后台命令表里时文本照旧', async () => {
    const origSend = process.send;
    const handler = (m: unknown): void => handleProcessOpResult(m);
    // 应答 payload 可换：第一段带端口，第二段不带
    let keepPayload: unknown = { pgid: 777, port: 8080 };
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const op = msg as { type?: string; requestId?: string };
      if (op.type === 'process-op') {
        emitChildIpcMessage({ type: 'process-op:result', requestId: op.requestId, ok: true, payload: keepPayload });
      }
      return true;
    };
    process.on('message', handler);
    try {
      // pgid 不在后台命令表里（& 起的服务走 keep 的传统路径）：文本照旧、不追加
      expect(await tools.execute('process_keep', { port: 8080 }, ctx))
        .toBe('已保留进程组 pgid=777（端口 8080）——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收');
      // 命中的命令是显式后台：照旧、不追加（带端口的整句 toBe）
      registerBgCommand({
        streamSessionId: ctx.streamSessionId,
        command: 'sleep 9',
        mode: 'explicit',
        timeoutMs: 30000,
        pgid: 777,
        sandboxTag: 'unsandboxed:test',
        out: createMemoryTail(1024),
        err: createMemoryTail(1024),
      });
      expect(await tools.execute('process_keep', { port: 8080 }, ctx))
        .toBe('已保留进程组 pgid=777（端口 8080）——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收');
      // 不带端口：括号那段省去
      keepPayload = { pgid: 777 };
      expect(await tools.execute('process_keep', { pgid: 777 }, ctx))
        .toBe('已保留进程组 pgid=777——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收');
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
      process.off('message', handler);
      takeBgCommands(ctx.streamSessionId);
    }
  });

  it('process_keep 命中的后台命令是 auto 模式（前台启动或到点转后台）时，返回文本尾追加保留提示', async () => {
    const origSend = process.send;
    const handler = (m: unknown): void => handleProcessOpResult(m);
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const op = msg as { type?: string; requestId?: string };
      if (op.type === 'process-op') {
        emitChildIpcMessage({ type: 'process-op:result', requestId: op.requestId, ok: true, payload: { pgid: 777, port: 8080 } });
      }
      return true;
    };
    process.on('message', handler);
    try {
      registerBgCommand({
        streamSessionId: ctx.streamSessionId,
        command: 'sleep 9',
        mode: 'auto',
        timeoutMs: 30000,
        pgid: 777,
        sandboxTag: 'unsandboxed:test',
        out: createMemoryTail(1024),
        err: createMemoryTail(1024),
      });
      expect(await tools.execute('process_keep', { port: 8080 }, ctx)).toBe(
        '已保留进程组 pgid=777（端口 8080）——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收\n'
        + '这条服务是前台启动或到点转后台的，保留之后不保证长期存活，要长期保留请用 run_in_background: true 重启并重新保留',
      );
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
      process.off('message', handler);
      takeBgCommands(ctx.streamSessionId);
    }
  });

  it('process_list 的说明：补「也列出本回合转入后台的命令」半句', () => {
    const def = tools.getDefs().find((d) => d.name === 'process_list')!;
    expect(def.description).toBe(
      '列出本回合用 bash 启动的后台进程组及存活成员（pid + 命令行），也列出本回合转入后台的命令（编号与状态）。'
      + '查看自己启动的进程用本工具，比 bash 里的 ps 可靠（macOS 沙箱内 ps 不可用）。',
    );
  });

  it('process_kill 的说明：发信号按事实陈述，不再说「被系统拦截（EPERM）」', () => {
    const def = tools.getDefs().find((d) => d.name === 'process_kill')!;
    expect(def.description).toContain('给沙箱外的进程发信号会被拒');
    // 限定语的回归锁：这是 macOS 沙箱内的事实（Linux 的 bwrap 不隔离 pid，发信号不受沙箱限制），
    // 上面那条子串断言区分不了有没有「在 macOS 沙箱内」
    expect(def.description).toContain('在 macOS 沙箱内给沙箱外的进程发信号会被拒');
    expect(def.description).not.toContain('会被系统拦截（EPERM）');
  });

  it('process_kill：部分击杀成功且主进程带回 error 时，输出透出错误行', async () => {
    const origSend = process.send;
    const handler = (m: unknown): void => handleProcessOpResult(m);
    (process as { send?: (msg: unknown) => boolean }).send = (msg: unknown) => {
      const op = msg as { type?: string; requestId?: string };
      if (op.type === 'process-op') {
        emitChildIpcMessage({
          type: 'process-op:result',
          requestId: op.requestId,
          ok: true,
          payload: { killedGroups: 1, refused: [], error: '拒绝访问' },
        });
      }
      return true;
    };
    process.on('message', handler);
    try {
      expect(await tools.execute('process_kill', { port: 8080 }, ctx)).toBe(
        '已终止 1 个进程组\n错误: 拒绝访问',
      );
    } finally {
      (process as { send?: (msg: unknown) => boolean }).send = origSend;
      process.off('message', handler);
    }
  });

  it('收尾核验：process.send 已复原为缺失，桥仍走快速 reject（复原不变量）', async () => {
    // 本文件此前的用例都依赖 process.send 缺失走桥的快速 reject 路径；上面两条
    // 替换过 process.send 的用例必须在 finally 里复原成原值 undefined——本用例
    // 排在最后：复原被破坏（替身残留）时这里要么拿到应答、要么等 15s 超时，
    // rejects('IPC 不可用') 都不再成立。
    await expect(tools.execute('process_list', {}, ctx)).rejects.toThrow('IPC 不可用');
  });
});
