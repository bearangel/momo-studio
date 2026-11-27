// electron/tests/integration/orchestration-e2e.test.ts
//
// v2.8.0 Orchestration 元语 Task 8：集成与回归——编排链路端到端可用
// （2026-11-26 自主主 agent 改写：阻塞等待面退役，断言换载到「确认即返回 +
// 回执落行 + 重建器聚合」）。
//
// 两场景（全部「真 DB + mock 子进程边界」——task-reply-return-chain.test.ts
// 模式：mock 只落在 mock 子进程壳与 process.send 进程边界，其余组件全真实）：
//
//   1. followup 端到端：
//      executeDispatch（真，§6.2 确认即返回）→ sendDispatchEvent → process.send
//      → internal-event-bridge（真）→ RouterService.routeEvent（真）→
//      routeDispatch → AgentRunner.executeTask（真）→ mock 子进程壳捕获
//      task-config（子 agent 视角的 TaskConfig wire 形态）
//      → 手动 seed 子回复（__routeChunkToBufferForTest 生产落库链，模拟
//      子 agent 流式消息落库）→ 回执经桥 settle（单通道——转发退役）→
//      回执行即时落行（D11）→ executeFollowup（真，确认即返回）→ 重建器
//      读到链历史 → 第二次捕获的 TaskConfig 断言：historyPrefix 含首轮结论与
//      第 1 轮回执行 + taskId 沿用 + body=question → 第二轮回复落库 + settle
//      落第 2 轮回执行 → 再 followup → 重建器读到两轮完整链（每轮回执行作为
//      user 轮恰一次）→ 零 routeUserChat 唤醒
//
//   2. 崩溃重启后的回执持久性（任务书 Step 2 点名：原 forcedExit 补投幂等改写）：
//      链 A/B 回执落行（registry 在册期重复回执幂等）→ 主 agent 收工期崩溃
//      （closeDb，无收尾无闭合）→ 重启 → 回执行仍在历史里恰一次 + 锚点链集
//      完整；重启后未注册链的迟到回执 no-op 零唤醒（回执已在历史里，用户下次
//      发消息时回合从历史读到它）
//
// fixture 保真度（momo-test-rules 铁律 5「mock 收窄」）：
//   - 真实 SQLite（tmp + AP_USER_DATA_DIR + runMigrations + seed ws /
//     agent 链 / 会话成员——会话边界校验的真实数据域）
//   - 真实 internal-event-bridge + RouterService + AgentRunner + WarmPool
//     （spawn 注入 mock 子进程壳——捕获 task-config，模拟子进程边界）
//   - 真实 stream-relay 落库链（__routeChunkToBufferForTest /
//     __flushEventBufferForTest——子回复行与生产同路径写入，task_id 打标
//     经 T5 链路天然生效）
//   - 真实 executeDispatch / executeFollowup / handleTaskReply（dispatch-wait
//     全真实实现；bg 执行体族已随 P4 清场删除）
//   - mock 仅两处：子进程壳（capture-only）+ process.send（记录并转交
//     真实桥——同 task-reply-return-chain.test.ts 的桥接模式）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 dispatch-followup.test.ts 模式）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  executeDispatch,
  executeFollowup,
  followupAckText,
  handleTaskReply,
  cacheReplayReceipts,
} from '../../src/main/agent/dispatch-wait';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import {
  DISPATCH_EVENT_TYPE,
  TASK_REPLY_EVENT_TYPE,
} from '../../src/main/agent/dispatch';
import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import { RouterService } from '../../src/main/agent/router-service';
import { cycleTaskIds, hasOpenCycle } from '../../src/main/agent/cycle-state';
import { rebuildSessionContext } from '../../src/main/agent/turn-reconstructor';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { setBridgeRouter, handleChildMessage } from '../../src/main/agent/internal-event-bridge';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { LLMMessage } from '../../src/main/agent/llm-provider';

// === 测试态 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-orchestration-e2e-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** process.send 捕获的内部事件信封（dispatch / abort 等） */
const sentEvents: InternalEventMsg[] = [];

/** mock 子进程壳捕获的 task-config（子 agent 视角的 TaskConfig wire 形态） */
interface CapturedTaskConfig {
  type?: string;
  taskId?: string | null;
  executionSessionId?: string;
  body?: string;
  streamSessionId?: string;
  historyPrefix?: LLMMessage[];
  dispatchContext?: { task_id?: string; fromAssignmentId?: string };
}
const capturedConfigs: CapturedTaskConfig[] = [];

/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

/**
 * beforeEach 装配的共享路由服务（场景 1 的事件都经它路由；场景 2 自建私有 svc
 * 替换）。暴露为模块变量供场景 1 挂「零唤醒」探针（routeUserChat spy）。
 */
let sharedRouter: RouterService;

const originalSend = process.send;

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [{ slug: 'ui', assignmentId: 'inst-sub', description: 'UI' }],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

/** seed agent 定义 + workspace 成员行（agent_user_id = `agent-<inst>`——followup 校验 c 的 sender 反查键） */
function seedAgentInstance(instanceId: string): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run(instanceId, instanceId, instanceId);
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, 'ws', ?, ?)`,
  ).run(instanceId, instanceId, `agent-${instanceId}`);
}

/**
 * mock 子进程壳（capture-only）：记录主进程发来的全部 IPC 消息，task-config
 * 进 capturedConfigs。运行中语义（connected=true / exitCode=null——WarmPool
 * isChildAlive 健康检查需要）。不模拟任何 runtime 行为——子 agent 的流式
 * 消息由测试体经生产落库链手动 seed（见 seedSubRound）。
 */
function mkSubChild(): ChildProcess {
  return {
    pid: 4302,
    on: vi.fn(),
    off: vi.fn(),
    connected: true,
    exitCode: null,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      const m = msg as { type?: string };
      if (m?.type === 'task-config') {
        capturedConfigs.push(msg as CapturedTaskConfig);
      }
      return true;
    }),
  } as unknown as ChildProcess;
}

/**
 * 经 stream-relay 生产落库链 seed 一轮子 agent 回复：start（taskId 打标 +
 * parent 指向 PM 流，形态同生产 runChatLoop 发出的 start chunk）→ text →
 * end → flush。行 sender = inst-sub 的 agentUserId，(task_id, session_id)
 * 双键打标——rebuildSubConversation 据此聚合。
 */
function seedSubRound(taskId: string, subStreamId: string, pmStreamId: string, text: string): void {
  __routeChunkToBufferForTest({
    type: 'start',
    streamSessionId: subStreamId,
    sessionId: sessChatId,
    senderAgentId: 'agent-inst-sub',
    parentStreamSessionId: pmStreamId,
    taskId,
  });
  __routeChunkToBufferForTest({ type: 'text', streamSessionId: subStreamId, delta: text });
  __routeChunkToBufferForTest({ type: 'end', streamSessionId: subStreamId, finishReason: 'stop' });
  __flushEventBufferForTest();
}

/** 等待 mock 子进程壳捕获到第 n 个 task-config（桥→路由→executeTask 是异步跳） */
async function waitForCapture(n: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(capturedConfigs.length).toBeGreaterThanOrEqual(n);
    },
    { timeout: 3000 },
  );
}

/**
 * 回执 settle（生产路径单通道——2026-11-26 起 task-reply 转发通道退役，主进程
 * 消费回执的唯一入口是桥）：
 *   经 mock process.send → 真桥 → routeTaskReply——settle 主进程
 *   DispatchRegistry + 回执行即时落库（D11）+ 投递队列。
 *   （旧第二路「直接 handleTaskReply resolve pendingReplies」随派发不等待退役
 *   ——executeDispatch 不再注册等待，handleTaskReply 仅服务 wait_chains 消费者。）
 */
function settleViaBridge(taskId: string, body: string, toolCallsUsed: number): void {
  process.send?.({
    type: INTERNAL_EVENT_MSG,
    eventType: 'io.momo-studio.task_reply',
    sessionId: sessChatId,
    sender: 'agent-inst-sub',
    content: { task_id: taskId, status: 'completed', body, tool_calls_used: toolCallsUsed, reply_to: 'inst-pm' },
  });
}

/**
 * PM 子进程侧回执消费（生产 = 叫起回合启动的 cycleCtx.receipts 重放——AL-R13：
 * 队长空闲期落定的回执进不了 handleTaskReply 清除点，**回合启动重放是本地在途
 * 标记的唯一清除机会**）。本夹具没有真实 PM 回合，followup 的「同链无在途轮」
 * 校验（localInFlightChains）由此步承接——不消费则追问被永久拒绝，正是生产
 * 语义（结果没被读进回合前，同链在途）。
 */
function consumeReceiptOnPmChild(taskId: string, body: string, toolCallsUsed: number): void {
  cacheReplayReceipts([{ taskId, status: 'completed', body, toolCallsUsed }]);
}

beforeEach(() => {
  // ── DB：真实 SQLite + 会话边界数据域（inst-pm leader + inst-sub 成员） ──
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'orchestration-e2e' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;

  // ── 真实路由链：bridge → RouterService → AgentRunner → mock 子进程壳 ──
  __resetEventBufferForTest();
  __resetDispatchRegistryForTest();
  sentEvents.length = 0;
  capturedConfigs.length = 0;
  const subRunner = new AgentRunner({
    agentAssignmentId: 'inst-sub',
    agentUserId: 'agent-inst-sub',
    workspaceId: 'ws',
    warmPool: new WarmPool({ spawn: vi.fn().mockResolvedValue(mkSubChild()) }),
  });
  // 占位主 agent runner（纯记录、无断言消费）：链落定的例外投递会叫起队长
  //（inst-pm）——不注册时每次落定都走 AL-R17 的 error 留痕（绿用例的日志
  // 噪声；该 error 路径的专项锁在 dispatch-cancelled-receipt / receipt-delivery-flow）。
  // 注意：占位 runner 会经 dispatchClaimingLane 真实派发一次并登记车道、触发
  // onLeaderTurnStarted（清该会话的待发、未确认、挂起态）；断言待发集合或
  // 车道状态的用例不要用
  const pmPlaceholder = {
    executeTask: vi.fn(async (t: { streamSessionId?: string }): Promise<{ streamSessionId: string }> => ({
      streamSessionId: t.streamSessionId ?? 'ss-pm-placeholder',
    })),
    steer: vi.fn((): boolean => false),
    hasActiveForSession: vi.fn((): boolean => false),
  } as unknown as AgentRunner;
  sharedRouter = new RouterService({
    runners: new Map([
      ['inst-sub', subRunner],
      ['inst-pm', pmPlaceholder],
    ]),
  });
  setBridgeRouter(sharedRouter);

  // ── process.send：内部事件记录 + 转交真实桥（同 task-reply-return-chain 模式） ──
  // 哨兵置位：sendInternalEvent 仅在 MOMO_RUNTIME_CHILD=1 时发送（生产=spawner env；
  // 本测试经 stub 通道消费，迟到异步事件在哨兵恢复后自然哑火，不再污染池通道）
  process.env.MOMO_RUNTIME_CHILD = '1';
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) {
      sentEvents.push(m);
      // 真实内部事件桥 → RouterService.routeEvent → routeDispatch → 子 runner
      handleChildMessage(msg);
    }
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  process.send = originalSend;
  delete process.env.MOMO_RUNTIME_CHILD;
  setBridgeRouter(null);
  // 兜底清理 pending dispatch（测试失败中途退出时防渐进超时计时器悬挂）：
  // 对本测试发出的全部 dispatch task_id 幂等注入 failed reply（已 settle 的
  // 走 miss 路径仅产生 warn，不影响结果）
  const dispatched = new Set(
    sentEvents
      .filter((e) => e.eventType === 'io.momo-studio.dispatch')
      .map((e) => String(e.content.task_id)),
  );
  for (const taskId of dispatched) {
    handleTaskReply({ task_id: taskId, status: 'failed', body: '测试清理' });
  }
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 场景 1：followup 端到端（dispatch → 回复落库 → settle → followup 续接）
// ══════════════════════════════════════════════════════════════════════════

describe('followup 端到端（dispatch 即返回 → 回复落库 → followup 确认即返回 → 重建器聚合回执行）', () => {
  it('首轮 dispatch 确认即返回 → seed 回复 settle 落行 → followup 确认即返回：historyPrefix 含首轮与回执行 + taskId 沿用 + body=question；二轮 settle 落行后再 followup 重建器读到两轮完整链 + 零 routeUserChat 唤醒', async () => {
    const cfg = makeConfig();
    // 零 routeUserChat 唤醒探针：链事件不走 routeUserChat（叫起是 wakeLeader
    // 专用入口；本场景无 PM runner，AL-R17 error 留痕不抛）
    const wakeSpy = vi.spyOn(sharedRouter, 'routeUserChat');

    // ── 首轮 dispatch：真 executeDispatch → 真桥 → 真路由 → 子 agent 收到任务 ──
    const p1 = executeDispatch('ui', '首轮任务', cfg, 'ss-r1', 'ss-pm-r1', sessChatId);
    await waitForCapture(1);
    const cfg1 = capturedConfigs[0]!;
    // 首轮 TaskConfig：taskId 即链 ID（buildDispatchMessage 生成）+ dispatchContext
    // 双设 + 无前缀（普通 dispatch 不携带 historyPrefix——wire 级缺席）
    const CHAIN = cfg1.taskId;
    if (typeof CHAIN !== 'string') throw new Error('首轮 TaskConfig 缺 taskId——派发链未闭合');
    expect(cfg1.body).toBe('首轮任务');
    expect(cfg1.executionSessionId).toBe(sessChatId);
    expect(cfg1.streamSessionId).toBe('ss-r1');
    expect(cfg1.dispatchContext?.task_id).toBe(CHAIN);
    expect(cfg1.dispatchContext?.fromAssignmentId).toBe('inst-pm');
    expect('historyPrefix' in cfg1).toBe(false);

    // ── 派发即返回（§6.2）：确认对象立即返回，不再等待回执 ──
    await expect(p1).resolves.toEqual({ taskId: CHAIN, subName: 'ui' });

    // ── 手动 seed 子回复（模拟子 agent 流式消息经生产落库链写入 + task_id 打标） ──
    seedSubRound(CHAIN, 'ss-r1', 'ss-pm-r1', '首轮结论');

    // ── 回执 settle（桥单通道）：链落定 + 回执行即时落行（D11）。落行在桥消费
    //    链内——followup#1 的 historyPrefix 依赖它已可见，先等落行、再在子进程
    //    侧消费（叫起重放清在途标记——AL-R13），然后追问 ──
    settleViaBridge(CHAIN, '首轮结论', 1);
    await vi.waitFor(() => {
      expect(
        listMessagesBySession(sessChatId).filter(
          (r) => r.taskId === CHAIN && r.sender === 'system' && r.parentStreamSessionId === null,
        ),
      ).toHaveLength(1);
    });
    consumeReceiptOnPmChild(CHAIN, '首轮结论', 1);

    // ── followup 一：校验三连 + 追问行落库 + 派出即返回确认文案（§6.2） ──
    const p2 = executeFollowup(CHAIN, '把结论展开成表格', cfg, sessChatId, 'ss-pm-r2', 'ss-r2');
    await expect(p2).resolves.toBe(followupAckText(CHAIN));
    await waitForCapture(2);
    const cfg2 = capturedConfigs[1]!;
    // 核心断言（brief）：第二次捕获的 TaskConfig——
    //   historyPrefix 含首轮结论与第 1 轮回执行 + taskId 沿用 + body = question
    expect(cfg2.taskId).toBe(CHAIN);
    expect(cfg2.body).toBe('把结论展开成表格');
    expect(cfg2.historyPrefix).toEqual([
      { role: 'assistant', content: '首轮结论' },
      { role: 'user', content: expect.stringContaining('【dispatch 回执自动送达】') },
    ]);
    expect(JSON.stringify(cfg2.historyPrefix)).toContain('首轮结论');
    // 子流为 followup 指定的新 subStreamSessionId（每轮新 chip 查找键）+ 链上下文
    expect(cfg2.streamSessionId).toBe('ss-r2');
    expect(cfg2.dispatchContext?.task_id).toBe(CHAIN);
    expect(cfg2.dispatchContext?.fromAssignmentId).toBe('inst-pm');

    // ── 二轮回复落库 + settle → 回执行即时落行（D11 / AL-R16：与第 1 轮各一行）；
    //    子进程侧消费清除在途标记（AL-R13）→ 三轮 followup 的在途校验放行 ──
    seedSubRound(CHAIN, 'ss-r2', 'ss-pm-r2', '二轮结论');
    settleViaBridge(CHAIN, '二轮结论', 2);
    await vi.waitFor(() => {
      const receipts = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === CHAIN && r.sender === 'system' && r.parentStreamSessionId === null,
      );
      expect(receipts).toHaveLength(2);
      expect(receipts[1]?.body).toContain('二轮结论');
    });
    consumeReceiptOnPmChild(CHAIN, '二轮结论', 2);

    // ── 再 followup：重建器读到两轮完整链（assistant → 回执行 user → 追问 user
    //    → assistant → 回执行 user）——回执行进链历史（D11），每轮结果对后续
    //    followup 恰好呈现一次 ──
    executeFollowup(CHAIN, '再问一句', cfg, sessChatId, 'ss-pm-r3', 'ss-r3');
    await waitForCapture(3);
    const cfg3 = capturedConfigs[2]!;
    expect(cfg3.taskId).toBe(CHAIN);
    expect(cfg3.body).toBe('再问一句');
    expect(cfg3.historyPrefix).toEqual([
      { role: 'assistant', content: '首轮结论' },
      // 第 1 轮回执行（completed——settle 即落行，AL-R16 三元组之一）
      { role: 'user', content: expect.stringContaining('【dispatch 回执自动送达】') },
      { role: 'user', content: '把结论展开成表格' },
      { role: 'assistant', content: '二轮结论' },
      // 第 2 轮回执行（followup 轮——settle 即落行，同链不同轮次不并）
      { role: 'user', content: expect.stringContaining('【dispatch 回执自动送达】') },
    ]);
    // 链历史两轮回执行各自承载结果正文（每轮恰一次——不双送不吞并）
    const prefixText = JSON.stringify(cfg3.historyPrefix);
    expect(prefixText).toContain('首轮结论');
    expect(prefixText).toContain('二轮结论');
    expect(prefixText.match(/【dispatch 回执自动送达】/g)).toHaveLength(2);

    // ── 三轮收尾：回复落库 + settle → 第 3 轮回执行落行（链历史逐轮累积） ──
    seedSubRound(CHAIN, 'ss-r3', 'ss-pm-r3', '三轮结论');
    settleViaBridge(CHAIN, '三轮结论', 0);
    await vi.waitFor(() => {
      const receipts = listMessagesBySession(sessChatId).filter(
        (r) => r.taskId === CHAIN && r.sender === 'system' && r.parentStreamSessionId === null,
      );
      expect(receipts).toHaveLength(3);
      expect(receipts[2]?.body).toContain('三轮结论');
    });
    consumeReceiptOnPmChild(CHAIN, '三轮结论', 0);

    // 零 routeUserChat 唤醒：三轮派发 + 三次 settle + 回执行落行，routeUserChat
    // 零调用——结果经叫起/注入专用通道回主 agent，不经 routeUserChat
    expect(wakeSpy).toHaveBeenCalledTimes(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 场景 2：崩溃重启后的回执持久性（任务书 Step 2 点名改写：原 forcedExit 补投
// 幂等 → 「主 agent 收工后崩溃重启，回执行仍在历史里」）。D11 下回执行在链
// 落定时即时落库，持久性由 SQLite 消息表直接承载；重启后的重复回执不得重落
// ══════════════════════════════════════════════════════════════════════════

describe('主进程级崩溃重启后的回执持久性（关库重开 + 内存态清零，非完整 App 重启对账）：回执行仍在历史里恰一次，重复回执不重落不唤醒', () => {
  /** 某链在会话里的回执行行数（system + taskId + 无 parent——hasReceiptRow 的计数形态） */
  function countReceiptRows(taskId: string): number {
    return (
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM messages
           WHERE session_id = ? AND task_id = ? AND sender = 'system'
             AND segment_of IS NULL AND parent_stream_session_id IS NULL`,
        )
        .get(sessChatId, taskId) as { n: number }
    ).n;
  }

  it('链 A/B 回执落行（registry 在册期重复回执幂等）→ 崩溃重启 → 回执行仍在历史里恰一次 + 锚点链集完整；重启后未注册链的迟到回执 no-op 零唤醒', async () => {
    const cfg = makeConfig();

    // 本场景私有路由：sub runner（真实）+ 队长占位 runner（纯记录）。崩溃重启
    // 的形态 = 关库重开 + 内存态清零（主进程级）——叫起经占位 runner 静默落地，
    // 不阻断落库链路；AL-R17「runner 缺席 error 留痕」的专项锁在
    // dispatch-cancelled-receipt / receipt-delivery-flow
    const subRunner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      workspaceId: 'ws',
      warmPool: new WarmPool({ spawn: vi.fn().mockResolvedValue(mkSubChild()) }),
    });
    const pmPlaceholder = {
      executeTask: vi.fn(async (t: { streamSessionId?: string }): Promise<{ streamSessionId: string }> => ({
        streamSessionId: t.streamSessionId ?? 'ss-pm-placeholder',
      })),
      steer: vi.fn((): boolean => false),
      hasActiveForSession: vi.fn((): boolean => false),
    } as unknown as AgentRunner;
    const svc = new RouterService({
      runners: new Map([
        ['inst-sub', subRunner],
        ['inst-pm', pmPlaceholder],
      ]),
    });
    const wakeSpy = vi.spyOn(svc, 'routeUserChat');
    setBridgeRouter(svc);

    // ── 链 A：派出即返回（§6.2）→ 子回复落库 → 回执 settle → 回执行即时落行 ──
    const pA = executeDispatch('ui', '同步任务A', cfg, 'ss-a', 'ss-pm-a', sessChatId);
    await waitForCapture(1);
    const chainA = capturedConfigs[0]!.taskId;
    if (typeof chainA !== 'string') throw new Error('链 A TaskConfig 缺 taskId——派发链未闭合');
    await expect(pA).resolves.toEqual({ taskId: chainA, subName: 'ui' });
    seedSubRound(chainA, 'ss-a', 'ss-pm-a', '同步结论A');
    settleViaBridge(chainA, '同步结论A', 1);
    await vi.waitFor(() => expect(countReceiptRows(chainA)).toBe(1));

    // ── 链 B：派出后队长收工（无人在场——派发不等待后的常态）；子终态经桥
    //    直达 settle → 回执行即时落行。旧「等待悬空 / 零 ack」探针随等待面
    //    退役（executeDispatch 不注册等待） ──
    void executeDispatch('ui', '后台任务B', cfg, 'ss-b', 'ss-pm-b', sessChatId);
    await waitForCapture(2);
    const chainB = capturedConfigs[1]?.taskId;
    if (typeof chainB !== 'string') throw new Error('链 B TaskConfig 缺 taskId——派发链未闭合');
    // 跨进程 ID 一致性（P4 评审承接）：process.send 捕获的 dispatch wire 事件
    // task_id（buildDispatchMessage 生成、经桥传输）与子进程壳捕获的
    // TaskConfig.taskId（routeDispatch 同值双设）必须同值——ID 沿
    // process.send → 桥 → 路由 → executeTask 全线透传，不等即链身份断裂
    const chainBWire = sentEvents.find(
      (e) => e.eventType === DISPATCH_EVENT_TYPE && e.content.sub_stream_session_id === 'ss-b',
    );
    expect(chainBWire).toBeDefined();
    expect(chainBWire?.content.task_id).toBe(chainB);
    expect(chainB).not.toBe(chainA);
    process.send?.({
      type: INTERNAL_EVENT_MSG,
      eventType: TASK_REPLY_EVENT_TYPE,
      sessionId: sessChatId,
      sender: 'agent-inst-sub',
      content: { task_id: chainB, status: 'completed', body: '后台结论B', tool_calls_used: 2, reply_to: 'inst-pm' },
    });
    await vi.waitFor(() => {
      expect(dispatchRegistry.get(chainB)?.status).toBe('done');
      expect(countReceiptRows(chainB)).toBe(1);
    });
    // 零 routeUserChat 唤醒（叫起走 wakeLeader 专用入口——退役通道不复活；
    // 经占位 runner 静默落地，不经 routeUserChat）
    expect(wakeSpy).toHaveBeenCalledTimes(0);

    // ── registry 在册期的重复回执：settle 幂等（重复落定返回 undefined → 不
    //    重复落行不重复投递——INV-1 去重的注册表层） ──
    process.send?.({
      type: INTERNAL_EVENT_MSG,
      eventType: TASK_REPLY_EVENT_TYPE,
      sessionId: sessChatId,
      sender: 'agent-inst-sub',
      content: { task_id: chainA, status: 'completed', body: '同步结论A', tool_calls_used: 1, reply_to: 'inst-pm' },
    });
    // 负面断言的处理窗口：vi.waitFor 首轮即对断言求值（负面断言一开始就
    // 成立、首轮即通过）——窗口由回调内的休眠给定（50ms，与旧固定
    // setTimeout(50) 形式同宽，不弱于它）；若重复回执意外重落行，
    // 窗口后断言即红（唤醒不在此观察面——叫起走 wakeLeader，wakeSpy
    // 盯的 routeUserChat 看不到它）
    await vi.waitFor(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(countReceiptRows(chainA)).toBe(1);
      expect(wakeSpy).toHaveBeenCalledTimes(0);
    });

    // ── 周期锚点：链 A 首派开窗、链 B 追加（周期地基沿用，C1 Task 2） ──
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 1 });
    expect(cycleTaskIds(sessChatId, 1)).toEqual([chainA, chainB]);

    // ── 主 agent 收工期崩溃（SIGKILL 语义：无收尾轮、无闭合）→ 关库重启 ──
    closeDb();
    runMigrations();
    __resetDispatchRegistryForTest();

    // 回执行仍在历史里（D11 的持久性后果——行随消息表落盘，重启不丢不重）
    expect(countReceiptRows(chainA)).toBe(1);
    expect(countReceiptRows(chainB)).toBe(1);
    const rowA = getDb()
      .prepare(
        `SELECT body FROM messages WHERE session_id = ? AND task_id = ? AND sender = 'system'
         AND segment_of IS NULL AND parent_stream_session_id IS NULL`,
      )
      .get(sessChatId, chainA) as { body: string };
    expect(rowA.body).toContain('【dispatch 回执自动送达】');
    expect(rowA.body).toContain('同步结论A');
    // 锚点行同样持久：周期 open、链集完整（崩溃不清账）
    expect(hasOpenCycle(sessChatId)).toMatchObject({ open: true, cycleNo: 1 });
    expect(cycleTaskIds(sessChatId, 1)).toEqual([chainA, chainB]);

    // F31 锁（Task 13）：重启后的可观测面不止「行在库里」——队长下次回合的
    // 上下文从 rebuildSessionContext 读历史，回执行必须以用户轮形态出现在
    // 重建上下文里恰一次（D18 读侧——无流 id 的 system 行映射为用户轮）。
    // 变异「重建器丢回执行」（owner 单位跳过带 receipt 标记的行）下本断言红
    const ctx = rebuildSessionContext(sessChatId, {
      limitTurns: 20,
      excludeTrailingOwnerRow: false,
    });
    const inCtx = (needle: string): number =>
      ctx.messages.filter((m) => m.role === 'user' && m.content.includes(needle)).length;
    expect(inCtx('【dispatch 回执自动送达】')).toBe(2);
    expect(inCtx('同步结论A')).toBe(1);
    expect(inCtx('后台结论B')).toBe(1);

    // ── 重启后同一回执迟到重放：链不在注册表（内存态已清）→ applyRegistryReply
    //    对未注册链 no-op——零新行、零唤醒（回执已在历史里，用户下次发消息时
    //    回合从历史读到它） ──
    process.send?.({
      type: INTERNAL_EVENT_MSG,
      eventType: TASK_REPLY_EVENT_TYPE,
      sessionId: sessChatId,
      sender: 'agent-inst-sub',
      content: { task_id: chainA, status: 'completed', body: '同步结论A', tool_calls_used: 1, reply_to: 'inst-pm' },
    });
    // 负面断言同上：处理窗口由回调内 50ms 休眠给定（首轮即求值、负面断言
    // 一开始就成立），再断言零新行（与 routeUserChat 零调用——真实叫起走
    // wakeLeader，不经 wakeSpy 观察面）
    await vi.waitFor(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(countReceiptRows(chainA)).toBe(1);
      expect(countReceiptRows(chainB)).toBe(1);
      expect(wakeSpy).toHaveBeenCalledTimes(0);
    });
  });
});
