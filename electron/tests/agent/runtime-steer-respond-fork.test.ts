// electron/tests/agent/runtime-steer-respond-fork.test.ts
//
// fork 级端到端锁（设计 2026-12-16 用户插话回应义务，INV-R6）：真实 runtime
// 子进程（dist runtime-entry）drain 出带 respond 的 steer chunk → 经生产转发链
//（spawnForAgent 的 chunk 白名单）→ 经生产落库链（handleStreamChunk 的 steer
// 分支）→ 落到 message_events。
//
// 为什么要有这一条：此前两跳各只有分段锁——runtime-steer-respond.test.ts 锁子进程
// 侧的请求形状、stream-relay.test.ts 锁「chunk → 事件」。转发白名单漏 'steer' 时
// 两段各自全绿，事件却在主进程被静默丢弃（生产库 steer 事件 0 条，见设计「问题」
// 一节的生产实录）。只有让真实子进程发出的 chunk 走完整条链才锁得住。
//
// 锁三件事，断言顺序即分层定位（红了看第一条失败的断言）：
//   ① 请求形状（HTTP 边界）：读到插话后的那一次模型请求不带 tools 键、system 带
//      回应指令；其后第一次请求恢复 tools（INV-R1 / INV-R2）；
//   ② chunk：steer chunk（respond=true）真实到达主进程的 onChunk，紧跟在
//      message_roll 之后（R3 强制换行；转发白名单）；
//   ③ 落库：message_events 里 event_type='steer' 恰 1 行、payload.respond=1，
//      挂在承接回应的 roll 行上（stream-relay 的落库闸门）。
//
// 保真度：真子进程 + 真转发 + 真落库（onChunk 同生产接线调 handleStreamChunk）；
// LLM 只在 HTTP 边界打桩（本地 OpenAI 兼容 SSE 服务端）。插话在服务端收到第 1 个
// 请求的那一刻经 IPC 下发、早于 R1 应答写出——子进程的 steer 监听器先于首个模型
// 请求注册，插话不会丢；它被哪一轮 drain 读到由事件循环决定（R1 之后的下一轮，
// 或多一个普通轮），断言只锁不变量、不依赖位置：不靠 sleep、不靠时序。
//
// 前置：electron/dist 已构建（tsc 产物）；dist 缺失时 skip。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getMessageByStreamSessionId } from '../../src/main/storage/messages/repo';
import {
  spawnForAgent,
  __setRuntimeEntryPathForTest,
  type SpawnedRuntime,
} from '../../src/main/agent/runtime-spawner';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import {
  __flushEventBufferForTest,
  __resetEventBufferForTest,
  handleStreamChunk,
} from '../../src/main/agent/stream-relay';
import { writeOkCompletion } from './fake-llm-sse';

const DIST_ENTRY = path.join(__dirname, '../../dist/main/agent/runtime-entry.js');
const hasDist = fs.existsSync(DIST_ENTRY);

/** 流 id：start / steer / end chunk 与插话 IPC 载荷共用 */
const STREAM_SESSION_ID = 'ss-respond-fork';
/** 执行会话 id（start chunk 的 sessionId → messages 行的会话列；夹具不建会话行） */
const EXECUTION_SESSION_ID = 'sess-respond-fork';

const STEER_BODY = '现在起了哪些服务？';
/** 插话被 drain 进模型上下文后的样子（runtime-entry drain 点贴的标签 + 原文） */
const STEER_USER_CONTENT = `[用户中途补充] ${STEER_BODY}`;
/** 回应轮指令（system 追加段）的段首标记 */
const RESPOND_HINT_MARK = '【用户插话】';
/** 服务端对回应轮及其后每个请求回的正文 */
const MODEL_TEXT = '收到，现在跑着 gateway 8000';
/** 回应轮之后的续作提示（设计 R2，文案逐字）——恢复工具的那次请求以它收尾 */
const STEER_RESPONDED_NOTICE =
  '[系统] 上述回应已发给用户，请继续完成原任务；用户插话里如有新要求，一并处理。';
/** drain 之前消息滚动出的新行（stream-relay message_roll 分支的 `#roll{n}` 后缀）——承接回应 */
const ROLL_ROW_STREAM_SESSION_ID = `${STREAM_SESSION_ID}#roll1`;

/** OpenAI 方言线协议的消息元素（只取断言与诊断用得到的字段） */
type WireMessage = Record<string, unknown>;

/** 模型请求在 HTTP 边界的形状 */
interface CapturedRequest {
  /** 请求体是否带 tools 键（供应商序列化：非空才携带——回应轮不带键） */
  hasToolsKey: boolean;
  /** tools 里的函数名（线协议名）；键缺失或空数组时为空数组 */
  toolNames: string[];
  /** 线协议 messages（system 消息在首条） */
  messages: WireMessage[];
}

interface ScriptedLlm {
  port: number;
  requests: CapturedRequest[];
  /** 第 1 个请求的回调里抛出的错误（正常为 undefined） */
  firstRequestError: () => unknown;
  close: () => Promise<void>;
}

function captureRequest(rawBody: string): CapturedRequest {
  let parsed: { messages?: unknown; tools?: unknown } = {};
  try {
    parsed = JSON.parse(rawBody) as typeof parsed;
  } catch {
    // 非法请求体按空处理——后续断言会红并带上请求序列
  }
  const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
  return {
    hasToolsKey: 'tools' in parsed,
    toolNames: tools.map((t) => {
      const name = (t as { function?: { name?: unknown } }).function?.name;
      return typeof name === 'string' ? name : '';
    }),
    messages: Array.isArray(parsed.messages) ? (parsed.messages as WireMessage[]) : [],
  };
}

/** system 消息正文（线协议首条）；首条不是 system 时返回空串（断言随之变红） */
function systemText(req: CapturedRequest): string {
  const first = req.messages[0];
  return first?.role === 'system' && typeof first.content === 'string' ? first.content : '';
}

/** user 消息正文清单 */
function userTexts(req: CapturedRequest): string[] {
  return req.messages
    .filter((m) => m.role === 'user')
    .map((m) => (typeof m.content === 'string' ? m.content : ''));
}

/** 末尾 n 条消息的角色与正文（断言用） */
function tailOf(req: CapturedRequest, n: number): Array<{ role: unknown; content: unknown }> {
  return req.messages.slice(-n).map(({ role, content }) => ({ role, content }));
}

/** 请求序列的人话摘要——只进失败信息与诊断，绿色路径不输出 */
function describeRequests(requests: CapturedRequest[]): string {
  if (requests.length === 0) return '（未捕获到任何模型请求）';
  return requests
    .map((r, i) => {
      const tools = r.hasToolsKey ? `[${r.toolNames.join(', ')}]` : '不带键';
      const hint = systemText(r).includes(RESPOND_HINT_MARK);
      return `R${i + 1}：tools=${tools}；system 含回应指令=${hint}；末尾 3 条=${JSON.stringify(tailOf(r, 3))}`;
    })
    .join('\n');
}

function sse(res: http.ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * 脚本服务端：第 1 个请求（R1）回 text + task_complete 工具调用，把回合衔接到
 * 下一轮；其后每个请求回纯文本 + stop（夹具共用件）。收到第 1 个请求时先同步调
 * onFirstRequest、再写应答——测试在回调里下发插话，插话因此落在 R1 在途期间。
 */
function startScriptedLlm(onFirstRequest: () => void): Promise<ScriptedLlm> {
  const requests: CapturedRequest[] = [];
  let firstRequestError: unknown;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      const seq = requests.length;
      requests.push(captureRequest(body));
      if (seq === 0) {
        // 回调抛错不能逃出 http handler（会击穿 worker）——记下来交给断言
        try {
          onFirstRequest();
        } catch (err) {
          firstRequestError = err;
        }
        sse(res, [
          { choices: [{ delta: { content: '第一段：报告正文。' } }] },
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_seg_respond_1',
                      function: { name: 'task_complete', arguments: '{"summary":"第一段摘要"}' },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
        return;
      }
      writeOkCompletion(res, MODEL_TEXT);
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('端口解析失败'));
        return;
      }
      resolve({
        port: addr.port,
        requests,
        firstRequestError: () => firstRequestError,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** message_events 里 steer 事件的原生行（列名即 SQLite 列） */
interface SteerEventRow {
  id: string;
  message_id: string;
  seq: number;
  payload_json: string;
  /** json_extract 对 JSON 的 true 返回整数 1；缺失为 null */
  respond: number | null;
}

/**
 * 读库里的 steer 事件（至多轮询 timeoutMs）：事件缓冲 50ms / 30 条一批落盘，
 * 每次查询前先强制刷盘。超时仍没有就返回空数组，交给断言报红。
 */
async function readSteerEventsWithin(timeoutMs: number): Promise<SteerEventRow[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    __flushEventBufferForTest();
    const rows = getDb()
      .prepare(
        `SELECT id, message_id, seq, payload_json,
                json_extract(payload_json, '$.respond') AS respond
           FROM message_events
          WHERE event_type = 'steer'`,
      )
      .all() as SteerEventRow[];
    if (rows.length > 0 || Date.now() >= deadline) return rows;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** 结束子进程并等它真的退出：已退出（exitCode / signalCode 非空）时立即返回 */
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

describe.skipIf(!hasDist)('插话回应轮与 steer 事件落库（真实 fork dist 产物）', { timeout: 60_000 }, () => {
  let tmpRoot = '';
  let llm: ScriptedLlm;
  let runtime: SpawnedRuntime | null = null;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-steer-respond-'));
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    __setRuntimeEntryPathForTest(DIST_ENTRY);
    // 插话在服务端收到第 1 个请求时下发（回调早于 R1 应答写出）：此刻子进程的
    // steer 监听器已注册（先于首个模型请求），插话不会丢。它被哪一轮 drain 读到
    // 由事件循环决定——断言只锁不变量、不依赖位置（见用例内 ① 的说明）
    llm = await startScriptedLlm(() => {
      if (runtime === null) throw new Error('第 1 个模型请求先于 runtime 就绪到达（夹具顺序错误）');
      runtime.child.send({
        type: 'steer',
        streamSessionId: STREAM_SESSION_ID,
        body: STEER_BODY,
        respond: true,
      });
    });
  });

  afterAll(async () => {
    // 断言先红时也要先收子进程：否则它在临时目录被删、服务端关闭后继续 standby，
    // 把 stderr 混进同 worker 后续文件的输出
    if (runtime !== null) await stopChild(runtime.child);
    __setRuntimeEntryPathForTest(null);
    // 先销毁事件缓冲（清 50ms 刷盘计时器）再关库
    __resetEventBufferForTest();
    await llm?.close().catch(() => undefined);
    closeDb();
    if (tmpRoot !== '') fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('读到带 respond 的插话 → 回应轮不带 tools 键、其后恢复 tools；steer 事件落到 message_events', async () => {
    const chunks: StreamChunk[] = [];
    runtime = await spawnForAgent({
      assignmentId: 'inst-respond-fork',
      runtimeConfig: {
        instanceId: 'inst-respond-fork',
        workspaceId: 'ws-respond-fork',
        workspaceDir: tmpRoot,
        agentAssignmentId: 'inst-respond-fork',
        agentUserId: 'agent-respond-fork-1',
        systemPrompt: '插话回应 fork 测试',
        modelName: 'respond-fork-model',
        modelBaseUrl: `http://127.0.0.1:${llm.port}/v1`,
        modelPlatform: 'openai',
        llmApiKey: 'k',
      },
      // 生产接线（runtime-registry）：chunk 同生产一样经 handleStreamChunk 落库——
      // 只收集不落库测不到落库链
      onChunk: (c) => {
        chunks.push(c);
        handleStreamChunk(c);
      },
      onExit: vi.fn(),
    });

    runtime.child.send({
      type: 'task-config',
      taskId: null,
      executionSessionId: EXECUTION_SESSION_ID,
      body: '检查服务状态并输出报告',
      streamSessionId: STREAM_SESSION_ID,
      mentions: [],
      maxToolCalls: 3,
    });

    const deadline = Date.now() + 45_000;
    while (!chunks.some((c) => c.type === 'end') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
    }
    await stopChild(runtime.child);

    // 诊断材料（只进失败信息）：去掉逐字增量后的 chunk 类型序列 + 请求序列
    const chunkTrail = chunks
      .filter((c) => c.type !== 'text' && c.type !== 'thinking')
      .map((c) => c.type)
      .join(',');
    const requestLog = describeRequests(llm.requests);
    expect(llm.firstRequestError(), '下发插话时出错').toBeUndefined();

    // 回合恰结束一次，且在最后（INV-R2：回应轮返回后回合不结束）
    const ends = chunks.filter((c): c is Extract<StreamChunk, { type: 'end' }> => c.type === 'end');
    expect(ends, `回合未收尾（45s 内没有 end chunk）。chunks: ${chunkTrail}\n${requestLog}`).toHaveLength(1);
    expect(ends[0]!.finishReason).toBe('stop');
    // 「且在最后」：end 之后主进程没有再收到任何 chunk（待收尾的 todo_update /
    // message_roll 等若排在 end 之后，界面上终态之后还会冒出内容）
    expect(chunks.at(-1)?.type, `end 不在 chunk 序列末尾。chunks: ${chunkTrail}`).toBe('end');

    // ── ① 请求形状（HTTP 边界）────────────────────────────────────────────
    // 断言不依赖回应轮的位置。插话在 R1 在途时下发；子进程读到它与读完 R1 应答
    // 几乎同时，先后由事件循环决定：先读到（常见）→ R1 之后的下一轮 drain；后
    // 读到 → 多跑一个普通轮才 drain（回合末不收工，设计 R4）。两种时序下不变量
    // 相同，所以只断言不变量，不断言「回应轮是第几个请求」。
    const requests = llm.requests;
    const respondIdx = requests.findIndex((r) => !r.hasToolsKey);
    expect(
      respondIdx,
      `没有不带 tools 键的请求——读到插话后的下一次请求仍带工具（INV-R1）。\nchunks: ${chunkTrail}\n${requestLog}`,
    ).toBeGreaterThan(-1);
    const respond = requests[respondIdx]!;
    expect(
      requests.filter((r) => !r.hasToolsKey),
      `不带 tools 键的请求应恰一次。\n${requestLog}`,
    ).toHaveLength(1);
    expect(systemText(respond), `回应轮的 system 应带回应指令。\n${requestLog}`).toContain(RESPOND_HINT_MARK);
    expect(
      userTexts(respond).some((t) => t.includes(STEER_USER_CONTENT)),
      `回应轮的 messages 应含插话。\n${requestLog}`,
    ).toBe(true);
    expect(tailOf(respond, 1), `回应轮应以插话 user 消息收尾。\n${requestLog}`).toEqual([
      { role: 'user', content: STEER_USER_CONTENT },
    ]);
    // INV-R1：插话第一次出现在模型请求里就是这次不带工具的请求——它前一次请求
    // 带工具，且上下文里还没有插话
    const before = requests[respondIdx - 1];
    expect(before, `回应轮之前应有一次带工具的普通请求。\n${requestLog}`).toBeDefined();
    expect(before!.hasToolsKey, `回应轮之前的请求应带 tools。\n${requestLog}`).toBe(true);
    expect(
      userTexts(before!).some((t) => t.includes(STEER_BODY)),
      `不带工具的请求之前，插话不应已经进入过上下文（读到插话后的第一次请求必不带工具）。\n${requestLog}`,
    ).toBe(false);
    // INV-R2：其后第一次请求恢复 tools（与回应前的普通轮同一张表）、回应指令撤下
    const restored = requests[respondIdx + 1];
    expect(
      restored,
      `回应轮之后没有请求——回合在回应后收工了（INV-R2）。\n${requestLog}`,
    ).toBeDefined();
    expect(restored!.hasToolsKey, `回应轮之后的请求没有恢复 tools。\n${requestLog}`).toBe(true);
    expect(systemText(restored!), `恢复工具后 system 不应再带回应指令。\n${requestLog}`).not.toContain(
      RESPOND_HINT_MARK,
    );
    expect(restored!.toolNames, `恢复后的工具表应与回应前一致。\n${requestLog}`).toEqual(before!.toolNames);
    // 回应压回上下文 + 续作提示：恢复工具的那次请求以 user 收尾，最后三条逐字
    expect(tailOf(restored!, 3), `恢复工具那次请求的末尾三条不符。\n${requestLog}`).toEqual([
      { role: 'user', content: STEER_USER_CONTENT },
      { role: 'assistant', content: MODEL_TEXT },
      { role: 'user', content: STEER_RESPONDED_NOTICE },
    ]);

    // ── ② chunk：steer chunk 真实到达主进程（转发白名单）──────────────────
    const steerChunks = chunks.filter((c): c is Extract<StreamChunk, { type: 'steer' }> => c.type === 'steer');
    expect(
      steerChunks.length,
      `steer chunk 没有到达主进程的 onChunk——转发白名单（runtime-spawner）漏了 steer？\nchunks: ${chunkTrail}`,
    ).toBe(1);
    expect(steerChunks[0]).toMatchObject({
      streamSessionId: STREAM_SESSION_ID,
      body: STEER_BODY,
      respond: true,
    });
    // R3 强制换行：drain 里有 respond 项时先发 message_roll，steer 事件因此挂到新行
    const steerAt = chunks.indexOf(steerChunks[0]!);
    expect(chunks[steerAt - 1]?.type, `steer chunk 应紧跟 message_roll。\nchunks: ${chunkTrail}`).toBe(
      'message_roll',
    );

    // ── ③ 落库：steer 事件落到 message_events ─────────────────────────────
    const steerEvents = await readSteerEventsWithin(2_000);
    expect(
      steerEvents.length,
      `message_events 里 steer 事件应恰 1 行（实际 ${steerEvents.length}）——chunk 到了主进程却没落库？stream-relay 的落库闸门。\nchunks: ${chunkTrail}`,
    ).toBe(1);
    const event = steerEvents[0]!;
    expect(event.respond).toBe(1);
    const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
    expect(payload.body).toBe(STEER_BODY);
    expect(payload.respond).toBe(true);
    const rollRow = getMessageByStreamSessionId(ROLL_ROW_STREAM_SESSION_ID);
    expect(rollRow, `没有 ${ROLL_ROW_STREAM_SESSION_ID} 行——drain 前的 message_roll 没有落库`).toBeDefined();
    expect(event.message_id, 'steer 事件应挂在承接回应的 roll 行上').toBe(rollRow?.id);
  });
});
