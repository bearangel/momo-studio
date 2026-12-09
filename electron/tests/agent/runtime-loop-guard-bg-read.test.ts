// electron/tests/agent/runtime-loop-guard-bg-read.test.ts
//
// Task 8 回归锁：bash 后台读取的循环检测豁免 + 流收尾清理（设计 R13 / §7）。
// 背景：v1.5.6 循环检测（同名 + 同参数连续 3 次强制终止）会把「等一条跑几分钟
// 的后台命令」的反复读取截断——回合终止、后台命令随回合被回收。豁免判定
// isExemptBgReadCall（background-tasks.ts）：真在等的读取——bgId + waitMs>0 +
// 查得到命令 + 未结束 + 未到上限 + 上次读取有进展或确实等过 ≥1s——不进签名
// 窗口；即时轮询（不带 waitMs）与对已结束命令的读取照常计数。
// 流收尾：end chunk 发出后 disposeBgCommands 清空本流后台命令表 + 删未保留
// 的显式后台日志目录。
//
// 驱动方式照 abort-inflight-tool.test.ts（momo-test-rules——mock 只收窄到 LLM
// 供应商与 electron 边界）：进程内真实 runChatLoop + 真实 ShellTools + 真实
// 子进程，provider 是「跟着上一条结果走」的 bgReadProvider。沙箱夹具照
// shell-tools.test.ts（permissive + linux 不可用 → plain 直跑；path-resolve
// 探测钉死；net-trust-op 抛错让桥快速 reject）。
// 注意：runChatLoop 第 8 参（streamSessionIdOverride）传 ctx.streamSessionId——
// 生产里 AgentRunner 预分配的 id 两边都传、天然相等；三处接线（登记 / 豁免判定 /
// 收尾清理）的键都是 toolCtx.streamSessionId，只漏传第 8 个参数时查表、豁免、清理
// 照常命中，失败的只是 startChunk 的流 id 断言。startChunk 的流 id 断言防夹具悄悄走样。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { ToolModule } from '../../src/main/agent/tools/types';
import type { RuntimeContext } from '../../src/main/agent/runtime-entry';

// 必须在 import runtime-entry 之前 mock（vi.mock hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

// mock electron：主进程合成 end chunk 走 stream-relay 推送（测试环境静默降级）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// 登录 shell PATH 探测替身（进程边界 mock，momo-test-rules）：探测结果钉为
// 确定目录——同 shell-tools.test.ts。
vi.mock('../../src/main/sandbox/path-resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/sandbox/path-resolve')>();
  return { ...actual, resolveLoginShellPath: vi.fn(async () => '/opt/momo-login-test/bin') };
});

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runChatLoop, type RunChatLoopStats } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import { getBuiltinLoopToolDefs } from '../../src/main/agent/builtin-tools';
import { ShellTools } from '../../src/main/agent/tools/shell-tools';
import { __setSandboxStateForTest } from '../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import {
  listBgCommands,
  registerBgCommand,
  takeBgCommands,
} from '../../src/main/agent/tools/background-tasks';
import { createFileTail } from '../../src/main/agent/tools/background-output';
import { resolveBashBgDir } from '../../src/main/paths';

const sentChunks: unknown[] = [];
/** 本文件所有用例的流 id（makeContext 用它、后台命令表按它归属） */
const STREAM_ID = 'bg-loop-stream';

/** process.send 收集到的流式 chunk（start / tool_call / tool_result / end / text） */
function streamChunks(): Array<{ type?: string; result?: string; streamSessionId?: string }> {
  return sentChunks.map((c) => c as { type?: string; result?: string; streamSessionId?: string });
}

/**
 * 循环检测终止说明（设计 2026-12-09 §3.1）：结束信号的 error、返回文本、
 * 派发回执正文三个出口共用同一句；`3` 即 MAX_DUPLICATE_TOOLS。
 */
const LOOP_GUARD_TEXT = '检测到连续 3 次重复调用 bash，回合已强制终止（防循环保护）';

/** 本流的 end chunk（没发过则 undefined） */
function endChunkOf(): { finishReason: string; error?: string } | undefined {
  return streamChunks().find((c) => c.type === 'end') as
    | { finishReason: string; error?: string }
    | undefined;
}

/** sentChunks 里最后一条 tool_result 的 result（没有就是空串） */
function lastToolResult(): string {
  return streamChunks()
    .filter((c) => c.type === 'tool_result' && typeof c.result === 'string')
    .at(-1)?.result ?? '';
}

/** 从 tool_result 文本取后台命令编号：形态 B「编号 bg-xxxxxx」（启动那次调用）/
 *  形态 D「后台命令 bg-xxxxxx：…」（读取各次）——同一编号两种提法；取不到
 * （如被 execute 拒绝的畸形读取的错误文本）返回 null 不抛 */
function bgIdFromResult(result: string): string | null {
  const m = /编号 (bg-[0-9a-f]{6})/.exec(result) ?? /bg-[0-9a-f]{6}/.exec(result);
  return m ? (m[1] ?? m[0]) : null;
}

/** 本用例 spawn 出来的后台进程组号（proc-group:register 上报）——回合结束不杀
 *  进程（杀是主进程的事），留下活进程的用例靠 afterEach 按它收尾 */
function registeredPgids(): number[] {
  return sentChunks
    .map((c) => c as { type?: string; pgid?: unknown })
    .filter((m) => m.type === 'proc-group:register' && typeof m.pgid === 'number')
    .map((m) => m.pgid as number);
}

/** 轮次形态同 abort-inflight-tool.test.ts 的 mockProviderMultiRound */
function mockProviderMultiRound(rounds: StreamDelta[][]): void {
  let callIndex = 0;
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
      callIndex++;
      for (const d of deltas) yield d;
    }),
  });
}

/** 第 1 轮发 startArgs；之后每轮从上一条 bash tool_result 里取编号发
 *  readArgs(编号, 第几次读取)（读取序号从 1 起）；读满 reads 次后发 finalText */
function bgReadProvider(
  startArgs: Record<string, unknown>,
  readArgs: (bgId: string, readNo: number) => Record<string, unknown>,
  reads: number,
  finalText: string,
): void {
  let round = 0;
  // 最近一次从 tool_result 提到的编号：启动 / 合法读取的结算文本都带编号；被
  // execute 拒绝的畸形读取只有错误文本——后续轮沿用缓存（畸形读取用例要靠它
  // 发出同签名的第三次调用，让循环检测在执行之前拦下）
  let cachedBgId = '';
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      round += 1;
      if (round === 1) {
        yield { type: 'tool_use', toolCall: { id: 'c-start', name: 'bash', arguments: startArgs } };
        yield { type: 'done', finishReason: 'tool_use' };
        return;
      }
      const readNo = round - 1;
      if (readNo <= reads) {
        const id = bgIdFromResult(lastToolResult());
        if (id) cachedBgId = id;
        yield {
          type: 'tool_use',
          toolCall: {
            id: `c-read-${readNo}`,
            name: 'bash',
            arguments: readArgs(cachedBgId, readNo),
          },
        };
        yield { type: 'done', finishReason: 'tool_use' };
        return;
      }
      yield { type: 'text', content: finalText };
      yield { type: 'done', finishReason: 'stop' };
    }),
  });
}

/** reg_tool 的两条登记目录名（kept / not-kept 各一） */
const REG_DIRS = ['bg-keep01', 'bg-lose01'] as const;

/** 删掉 reg_tool 的两条登记目录（用例开头 + afterEach 各一次——防上一轮残留） */
function clearRegDirs(): void {
  for (const dirName of REG_DIRS) {
    fs.rmSync(path.join(resolveBashBgDir(), dirName), { recursive: true, force: true });
  }
}

/**
 * 测试工具模块：execute 里为当前流登记两条 explicit 后台命令（kept 两态各一），
 * 返回 'ok'。注意：登记走 registerBgCommand 公开入口、目录名直接落在 logDir 上——
 * 「bg-keep01 / bg-lose01」含非十六进制字符，过不了 BG_ID_RE（编号会成为日志
 * 目录名、不能放任意字符串进来）；而显式后台的清理只读 cmd.logDir、与编号
 * 无关，所以编号用自动生成、logDir 按任务书的目录名传。
 */
function regToolModule(): ToolModule {
  return {
    getDefs: () => [{ name: 'reg_tool', description: '登记两条后台命令', inputSchema: {} }],
    getCatalog: () => [],
    handles: (n) => n === 'reg_tool',
    execute: (_name, _args, toolCtx) => {
      const keptFlags: readonly boolean[] = [true, false];
      for (const [i, dirName] of REG_DIRS.entries()) {
        const logDir = path.join(resolveBashBgDir(), dirName);
        fs.mkdirSync(logDir, { recursive: true });
        const cmd = registerBgCommand({
          streamSessionId: toolCtx.streamSessionId,
          command: 'x',
          mode: 'explicit',
          timeoutMs: 30_000,
          pgid: null,
          sandboxTag: 'unsandboxed:test',
          out: createFileTail(path.join(logDir, 'out.log')),
          err: createFileTail(path.join(logDir, 'err.log')),
          logDir,
        });
        cmd.kept = keptFlags[i] ?? false;
      }
      return Promise.resolve('ok');
    },
  };
}

function makeConfig(): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-bg-loop',
    agentUserId: '@bot:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: tmpDir,
    workspaceId: 'ws-1',
    role: 'standalone',
    contextWindow: 0,
    outputTokens: 0,
    subAgents: [],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: 10,
  };
}

function makeContext(toolModules: ToolModule[] = [new ShellTools()]): RuntimeContext {
  return {
    wsFs: {} as RuntimeContext['wsFs'], // 占位：ShellTools 不读它（用 workspaceDir 定 cwd）
    skillRegistry: { list: () => [], getIndex: () => '' } as unknown as RuntimeContext['skillRegistry'],
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    workspaceId: 'ws-1',
    workspaceDir: tmpDir,
    creatorUserId: '@owner:test',
    roomId: '!room:localhost',
    streamSessionId: STREAM_ID,
    sendStreamChunk: () => {},
    toolModules,
  };
}

let tmpDir: string;

describe('bash 后台读取的循环检测豁免与流收尾清理（Task 8 / 设计 R13）', () => {
  const originalSend = process.send;

  beforeEach(() => {
    runMigrations();
    // 每用例唯一真实临时目录：bash 的 cwd（用完在 afterEach 删）
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-bg-loop-'));
    sentChunks.length = 0;
    // 沙箱夹具（同 shell-tools.test.ts）：permissive + linux 不可用 → plain 直跑
    __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({
      platform: 'linux', sandboxTool: null, toolVersion: null,
      available: false, unavailableReason: 'bwrap 未安装', windowsShell: null,
      executionPolicy: null, probedAt: 0,
    });
    // process.send 收集器：net-trust-op 必须抛错——真实 ShellTools 每次 bash 调用
    // 开头经 net-trust 桥发这种消息，吞掉会让桥等到 60 秒超时（同 shell-tools
    // .test.ts「进程组上报」）；其余消息推进 sentChunks（chunk 流 + proc-group 上报）。
    // this 校验：替身必须以 process 为 this 被调（momo-test-rules——真实 Node 内部
    // 读 this.connected，裸调用即崩）
    process.send = function (this: unknown, msg: unknown): boolean {
      if (this !== process) throw new Error('process.send 替身被裸调用（this 不是 process）');
      if ((msg as { type?: string }).type === 'net-trust-op') {
        throw new Error('测试环境无 net-trust 桥');
      }
      sentChunks.push(msg);
      return true;
    } as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    // 本用例 spawn 的后台进程组收尾（回合结束不杀进程——杀是主进程的事）：
    // pgid 从 proc-group:register 上报取（end chunk 发出后表已清，
    // listBgCommands 取不到）
    for (const pgid of registeredPgids()) {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        // 进程组已退出（ESRCH 等）——忽略
      }
    }
    process.send = originalSend;
    // 沙箱钩子复位（模块级单例，防泄漏到其他用例）
    __setSandboxSettingsForTest(null);
    __setSandboxStateForTest(null);
    // 后台命令表清表 + reg_tool 目录兜底清理，防串用例
    takeBgCommands(STREAM_ID);
    clearRegDirs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    closeDb();
  });

  it('带等待的读取连续 4 次不触发循环检测，回合正常收尾', async () => {
    bgReadProvider(
      { command: 'sleep 5; echo done', timeoutMs: 1000 },
      (bgId) => ({ bgId, waitMs: 1200 }),
      4,
      '完成',
    );
    const ctx = makeContext();
    const stats: RunChatLoopStats = { toolCallsUsed: 0 };
    // 第 8 参传 ctx.streamSessionId：循环里的流 id 与工具上下文的流 id 相等（生产同款）
    const result = await runChatLoop(
      'room', '跑一条长命令', makeConfig(), ctx, stats, undefined, undefined, ctx.streamSessionId,
    );
    const startChunk = streamChunks().find((c) => c.type === 'start');
    expect(startChunk?.streamSessionId).toBe(ctx.streamSessionId);
    expect(result).toBe('完成');
    expect(stats.toolCallsUsed).toBe(5);
    expect(sentChunks.some((c) => (c as { result?: string }).result?.includes(LOOP_GUARD_TEXT))).toBe(false);
    expect(lastToolResult()).toContain('已结束（exit_code: 0');
    // 豁免不受影响：正常收尾仍是 stop、无 error、不落 loopTerminated
    expect(endChunkOf()).toMatchObject({ finishReason: 'stop' });
    expect(endChunkOf()?.error).toBeUndefined();
    expect(stats.loopTerminated).toBeUndefined();
  }, 20_000);

  it('不带等待时间的即时轮询连续 3 次 → 回合被循环检测终止', async () => {
    bgReadProvider({ command: 'sleep 8', timeoutMs: 1000 }, (bgId) => ({ bgId }), 6, '不该到这里');
    const ctx = makeContext();
    const stats: RunChatLoopStats = { toolCallsUsed: 0 };
    const result = await runChatLoop(
      'room', '空转', makeConfig(), ctx, stats, undefined, undefined, ctx.streamSessionId,
    );
    const startChunk = streamChunks().find((c) => c.type === 'start');
    expect(startChunk?.streamSessionId).toBe(ctx.streamSessionId);
    // 终止 = 失败的回合（设计 2026-12-09）：结束信号 error + 说明、回合标记、返回文本恒含说明
    expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
    expect(stats.loopTerminated).toBe(true);
    expect(result).toBe(LOOP_GUARD_TEXT);
  }, 20_000);

  it('对已结束命令带等待读取连续 3 次 → 回合被循环检测终止', async () => {
    // 第 1 次读 3000ms 读到结束（sleep 3 对 timeoutMs 1000 有 2 秒余量）；之后三次
    // 100ms——签名相同、命令已结束，不豁免
    bgReadProvider(
      { command: 'sleep 3', timeoutMs: 1000 },
      (bgId, n) => ({ bgId, waitMs: n === 1 ? 3000 : 100 }),
      4,
      '不该到这里',
    );
    const ctx = makeContext();
    const stats: RunChatLoopStats = { toolCallsUsed: 0 };
    const result = await runChatLoop(
      'room', '读已结束的命令', makeConfig(), ctx, stats, undefined, undefined, ctx.streamSessionId,
    );
    const startChunk = streamChunks().find((c) => c.type === 'start');
    expect(startChunk?.streamSessionId).toBe(ctx.streamSessionId);
    expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
    expect(stats.loopTerminated).toBe(true);
    expect(result).toBe(LOOP_GUARD_TEXT);
  }, 20_000);

  it('带多余参数的畸形读取连续 3 次 → 回合被循环检测终止（豁免不认 execute 会拒绝的形态）', async () => {
    // 先合法地读一次带 waitMs（等够 1 秒）——让 lastRead 留下「确实等过」，正是这
    // 条记录让旧谓词对后续畸形读取放行；之后连发三次带 command 的畸形读取：
    // execute 必抛「只能传一个」、失败读取不更新 lastRead，谓词若不收紧，
    // 循环检测看不见它们、回合不会终止（本用例在产品修复前是红的）
    bgReadProvider(
      { command: 'sleep 8', timeoutMs: 1000 },
      (bgId, n) => (n === 1 ? { bgId, waitMs: 1200 } : { bgId, waitMs: 3000, command: 'ls' }),
      4,
      '不该到这里',
    );
    const ctx = makeContext();
    const stats: RunChatLoopStats = { toolCallsUsed: 0 };
    const result = await runChatLoop(
      'room', '畸形读取', makeConfig(), ctx, stats, undefined, undefined, ctx.streamSessionId,
    );
    const startChunk = streamChunks().find((c) => c.type === 'start');
    expect(startChunk?.streamSessionId).toBe(ctx.streamSessionId);
    expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
    expect(stats.loopTerminated).toBe(true);
    expect(result).toBe(LOOP_GUARD_TEXT);
  }, 20_000);

  it('模型先说了话再卡死 → 返回文本 = 已积累正文 + 空行 + 说明，说明不丢', async () => {
    // 每轮都发同一条 bash（签名只看工具名 + 参数，id 每轮不同、不参与），第 3 次
    // 命中循环检测、在第 3 次执行之前终止。正文经 reply_segment 落成已积累段——
    // accumulatedText 每轮工具执行前就被清空（runChatLoop 的「每轮 push 后重置」），
    // 循环检测命中时它恒为空；能活到终止出口的「已积累正文」只有已持久化的分段。
    const dupCall = (id: string): StreamDelta => ({
      type: 'tool_use',
      toolCall: { id, name: 'bash', arguments: { command: 'echo hi' } },
    });
    mockProviderMultiRound([
      [
        { type: 'text', content: '我先看看。' },
        {
          type: 'tool_use',
          toolCall: { id: 'c-seg', name: 'reply_segment', arguments: { summary: '我先看看。' } },
        },
        dupCall('c-dup-1'),
        { type: 'done', finishReason: 'tool_use' },
      ],
      [dupCall('c-dup-2'), { type: 'done', finishReason: 'tool_use' }],
    ]);
    // 生产里 reply_segment 恒在模型可见面（buildRuntimeContext 的 getBuiltinLoopToolDefs）；
    // 本文件 makeContext 的 tools 是空数组，这里按生产同形的并存写法补上（内置工具
    // 与既有工具表并存，不是整个替换），让 mock 的调用是「工具真的可调」
    const ctx: RuntimeContext = {
      ...makeContext(),
      tools: [...makeContext().tools, ...getBuiltinLoopToolDefs()],
    };
    const result = await runChatLoop(
      'room', '说话再空转', makeConfig(), ctx, undefined, undefined, undefined, ctx.streamSessionId,
    );
    expect(endChunkOf()).toMatchObject({ finishReason: 'error', error: LOOP_GUARD_TEXT });
    expect(result).toBe('我先看看。\n\n' + LOOP_GUARD_TEXT);
  }, 20_000);

  it('源码锁：end chunk 全部经 sendEndChunk 发送（runChatLoop 内不发裸 end chunk）', () => {
    // minor-7：sendEndChunk 负责标记 stats.endChunkSent（错误兜底据此防重）与
    // 流收尾清理——绕过它直接 sendStreamChunk({ type: 'end' }) 的路径会漏掉这两件
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/main/agent/runtime-entry.ts'), 'utf8');
    expect(src).not.toContain("sendStreamChunk({ type: 'end'");
    expect(src).toContain("sendEndChunk({ type: 'end'"); // 包装确实在用（不是空转的负断言）
  });

  it('流收尾：后台命令表清空、未保留的日志目录删除、已保留的保留', async () => {
    // 用例开头先清一次表并删掉两个目录（afterEach 也清）——防上一轮运行残留
    takeBgCommands(STREAM_ID);
    clearRegDirs();
    const ctx = makeContext([regToolModule()]);
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: { id: 'c-reg', name: 'reg_tool', arguments: {} } },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [
        { type: 'text', content: '收尾' },
        { type: 'done', finishReason: 'stop' },
      ],
    ]);
    const result = await runChatLoop(
      'room', '登记', makeConfig(), ctx, undefined, undefined, undefined, ctx.streamSessionId,
    );
    const startChunk = streamChunks().find((c) => c.type === 'start');
    expect(startChunk?.streamSessionId).toBe(ctx.streamSessionId);
    expect(result).toBe('收尾');
    // 本流的后台命令表已随 end chunk 清空
    expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
    // kept = true 的日志目录保留、kept = false 的已删
    expect(fs.existsSync(path.join(resolveBashBgDir(), 'bg-keep01'))).toBe(true);
    expect(fs.existsSync(path.join(resolveBashBgDir(), 'bg-lose01'))).toBe(false);
  }, 15_000);
});
