// electron/tests/agent/dispatch-followup.test.ts
//
// v2.8.0 Orchestration 元语 Task 6：dispatch_followup 执行体（spec §3）。
// P1 runtime（2026-11-24 单回合响应 §6.6）阻塞化改写：executeFollowup 派发后
// 挂起到回复返回（waitForTaskReply 注册表——先注册后发送防竞态），回复经
// replyToToolResult 映射后作为工具结果回到同一回合。锁定语义：
//   1. 校验三连：
//      a. 链存在——messages 表 (task_id, session_id) 双键有行；无行（含会话
//         不匹配 / executionSessionId 缺失）→ 统一文案「仅可追问自己此前
//         dispatch 的任务」（不区分不存在/非自己以省探测——所有权=会话边界）
//      b. 同链无在途——pendingReplies / bgHandles(in_flight) 任一命中该
//         taskId → 「上一轮仍在进行中——等待它返回后再追问」拒绝。追问自身
//         注册 pendingReplies——在途判定由其存在性承载（v2.9 的
//         inFlightFollowups 独立在途集已退役）
//      c. 会话边界——链首子消息 sender（agentUserId）反查 assignment →
//         assertSessionDispatchAllowed 既有跨会话/单成员拒绝
//   2. 阻塞路径：回复到达前 Promise 不 settle；重派同链前清除旧缓存回执
//      （wait_chains 不被旧 needs_input 短路）；completed → 正文 + 验收附注，
//      失败态 → 抛错；abort → AbortError reject + 注册清理
//      注入中断（cycle-inject 接线专项锁，与 wait-chains.test.ts ② dispatch
//      路径同构）：executeFollowup 经 waitForTaskReply 第 8 参（pmStream 匹配
//      键）接线——挂起中的追问等待可被 resolveCycleInject race resolve 为
//      injected 标记；中断链入册（迟到回执入缓存）+ wait_chains 恢复收割
//   3. degraded：重建降级 → history_prefix 字段缺席 + body 前缀追加
//      「（此前对话历史不可用）」提示；落库行仍是原文
//   4. 接线锁（boundary-rules 铁律 4——生产者/消费者成对）：
//      - executeFollowup → content.followup_round=true（消费方 routeDispatch
//        → DispatchRegistry 恒投递语义的输入）
//      - routeDispatch：content.history_prefix → TaskConfig.historyPrefix
//        （非法载荷丢弃字段不拒整条；taskId === dispatchContext.task_id 同值双设）
//      - AgentRunner.executeTask：historyPrefix 透传 task-config（未携带时
//        载荷无该字段——wire 零变化）
//
// fixture 保真度（momo-test-rules）：真实 SQLite（tmp + AP_USER_DATA_DIR +
// runMigrations）；链首轮行经 stream-relay 生产落库链（start 带 taskId →
// text → end → flush，同 dispatch-chain-tagging.test.ts 模式）；mock 只落在
// process.send 进程边界 + electron BrowserWindow（stream-relay 推送降级）；
// pendingReplies / 句柄表 / handleTaskReply / 重建器全部走真实实现。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 dispatch-chain-tagging.test.ts 模式）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertMessage, listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  executeFollowup,
  executeWaitChains,
  handleTaskReply,
  applyCycleContext,
  getCachedReceipt,
  resolveCycleInject,
  __pendingWaitCountForTest,
  __seedBgHandleForTest,
  __resetBgStateForTest,
  __resetCycleStateForTest,
  type WaitChainsResult,
} from '../../src/main/agent/dispatch-wait';
import { TASK_REPLY_ACK_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import { RouterService } from '../../src/main/agent/router-service';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import { AgentRunner as AgentRunnerCtor } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import type { LLMMessage } from '../../src/main/agent/llm-provider';

// === DB / 进程边界夹具（dispatch-bg.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-followup-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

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

/** seed agent 定义 + workspace 成员行（workspace_agent_members.agent_user_id = `agent-<inst>`） */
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
 * 经 stream-relay 生产链 seed 链首轮：子 agent 流行（start 带 taskId 打标 →
 * text → end → flush），行 sender = inst-sub 的 agentUserId。落库后链存在
 * （校验 a）+ 重建器可聚合出 assistant 首轮结论（事件随行写入）。
 */
function seedFirstRound(taskId: string): void {
  __routeChunkToBufferForTest({
    type: 'start',
    streamSessionId: 'ss-r1',
    sessionId: sessChatId,
    senderAgentId: 'agent-inst-sub',
    taskId,
  });
  __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-r1', delta: '首轮结论' });
  __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-r1', finishReason: 'stop' });
  __flushEventBufferForTest();
}

/**
 * seed 含工具对的链首轮（C1 接线锁 fixture）：子 agent 流行经生产落库链写入
 * text → tool_call → tool_result → text → end（事件序列形态同 T1
 * sub-history-reconstructor.test.ts 场景 1）——重建器产出 assistant.toolCalls +
 * tool.toolCallId 完整协议对。
 */
function seedFirstRoundWithToolPair(taskId: string): void {
  __routeChunkToBufferForTest({
    type: 'start',
    streamSessionId: 'ss-r1t',
    sessionId: sessChatId,
    senderAgentId: 'agent-inst-sub',
    taskId,
  });
  __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-r1t', delta: '先读文件' });
  __routeChunkToBufferForTest({
    type: 'tool_call',
    streamSessionId: 'ss-r1t',
    callId: 'c1',
    toolName: 'read_file',
    args: { path: 'src/login.ts' },
  });
  __routeChunkToBufferForTest({
    type: 'tool_result',
    streamSessionId: 'ss-r1t',
    callId: 'c1',
    toolName: 'read_file',
    result: '文件内容：export function LoginPage()',
    success: true,
  });
  __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-r1t', delta: '结论完成' });
  __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-r1t', finishReason: 'stop' });
  __flushEventBufferForTest();
}

/**
 * 该链已落库的 followup 追问行（chain-writer 落 system 行——spec §5.2）。
 * 特征依赖（终审 N-1 连带审视）：仅按 system+taskId 过滤、无 parent 特征——
 * 本文件 DB 中 system+taskId 行恒为追问行（parent 非空）成立，因为回执行
 * （parent NULL）唯一生产者是 RouterService.persistChainReceipt，而本文件的
 * RouterService 仅用于 dispatch 事件路由捕获（routeDispatchCapture），无
 * task_reply 终态落行路径。若未来在本文件引入落行路径，须加
 * parentStreamSessionId 非空过滤，否则回执行会混入计数。
 */
function followupRows(taskId: string): Array<{ body: string; parentStreamSessionId: string | null }> {
  return listMessagesBySession(sessChatId)
    .filter((r) => r.taskId === taskId && r.sender === 'system')
    .map((r) => ({ body: r.body, parentStreamSessionId: r.parentStreamSessionId }));
}

function dispatchContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === 'io.momo-studio.dispatch')
    .map((e) => e.content);
}

/** 已发出的 task_reply_ack 事件 content（wait_chains 消费确认——防主进程补投唤醒） */
function ackContents(): Array<Record<string, unknown>> {
  return sentEvents
    .filter((e) => e.eventType === TASK_REPLY_ACK_EVENT_TYPE)
    .map((e) => e.content);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
  // inst-other：边界用例中删除 inst-sub 成员后保住「多成员会话」前提，
  // 使错误落在「目标不是会话成员」而非「单成员会话」
  for (const inst of ['inst-pm', 'inst-sub', 'inst-other']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'followup' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  addSessionMember(sess.id, 'inst-other', false);
  sessChatId = sess.id;

  __resetBgStateForTest();
  __resetCycleStateForTest();
  __resetEventBufferForTest();
  __resetDispatchRegistryForTest();
  sentEvents.length = 0;
  process.send = ((msg: unknown): boolean => {
    const m = msg as InternalEventMsg;
    if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
    return true;
  }) as NonNullable<typeof process.send>;
});

afterEach(() => {
  process.send = originalSend;
  // 阻塞化后追问的等待注册进 pendingReplies——清表含逐条 clearTimeout
  //（防未 settle 用例的渐进超时计时器悬挂跨用例）
  __resetCycleStateForTest();
  __resetBgStateForTest();
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 0. 阻塞语义（P1 runtime §6.6——brief Step 1 三条新用例 + abort 传导）
// ══════════════════════════════════════════════════════════════════════════

describe('executeFollowup 阻塞语义（P1 runtime §6.6）', () => {
  it('回复到达前不返回；回复作为返回值回到同一回合', async () => {
    const CHAIN = 'T-chain-block-reply';
    seedFirstRound(CHAIN);

    const pending = executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 'ss-pm-blk');
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '返工完成', tool_calls_used: 2 });
    await expect(pending).resolves.toContain('返工完成');
    expect(getCachedReceipt(CHAIN)?.status).toBe('completed');
  });

  it('重派同一条链时清除旧的缓存回执', async () => {
    const CHAIN = 'T-chain-block-recache';
    seedFirstRound(CHAIN);
    applyCycleContext(sessChatId, 1, [CHAIN]);
    // 无等待者匹配 + 周期链集内的终态回执 → 入缓存（§6.5 准入）
    handleTaskReply({ task_id: CHAIN, status: 'needs_input', body: '旧裁决', tool_calls_used: 0 });
    expect(getCachedReceipt(CHAIN)?.status).toBe('needs_input');

    const pending = executeFollowup(CHAIN, '决定', makeConfig(), sessChatId, 'ss-pm-blk2');
    expect(getCachedReceipt(CHAIN)).toBeUndefined();
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '新回复', tool_calls_used: 1 });
    await pending;
  });

  it('同链在途：拒绝，文案不再提自动送达', async () => {
    const CHAIN = 'T-chain-block-inflight';
    seedFirstRound(CHAIN);
    // 先起一个未返回的 executeFollowup（同链等待注册进 pendingReplies）
    const pending = executeFollowup(CHAIN, '第一问', makeConfig(), sessChatId, 'ss-pm-blk3');

    let rejectMsg = '';
    const second = executeFollowup(CHAIN, '再问', makeConfig(), sessChatId);
    second.catch((e: unknown) => {
      rejectMsg = e instanceof Error ? e.message : String(e);
    });
    await expect(second).rejects.toThrow('上一轮仍在进行中');
    expect(rejectMsg).toBe(`任务链 ${CHAIN} 上一轮仍在进行中——等待它返回后再追问`);
    expect(rejectMsg).not.toContain('自动送达');

    // 收尾：终态回执 settle 在途等待（放行下一轮 + 清计时器）
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答一', tool_calls_used: 0 });
    await pending;
  });

  it('abort 中断等待：AbortError reject + 注册清理（停止按钮级联传导）', async () => {
    const CHAIN = 'T-chain-block-abort';
    seedFirstRound(CHAIN);
    const ac = new AbortController();
    const pending = executeFollowup(
      CHAIN,
      '第一问',
      makeConfig(),
      sessChatId,
      'ss-pm-ab',
      'ss-ab',
      ac.signal,
    );
    ac.abort();
    await expect(pending).rejects.toThrow('dispatch 被中断');
    // 注册已清理：下一轮追问不再被在途判定拒绝
    const pending2 = executeFollowup(CHAIN, '第二问', makeConfig(), sessChatId, 'ss-pm-ab2');
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答', tool_calls_used: 0 });
    await expect(pending2).resolves.toContain('答');
  });

  // ── cycle-inject 接线专项锁（台账 Task 6 建议，最终评审 I-2 补齐）：
  // 与 wait-chains.test.ts ②（dispatch 路径同款用例）保持同构。锁的是
  // executeFollowup → waitForTaskReply 第 8 参（pmStream 匹配键）的接线——
  // 该参数缺席时 resolveCycleInject 找不到本流等待批（注入空转、追问永远
  // 挂到超时），三段断言全塌。
  it('注入中断：等待被 race resolve 为 injected 标记 + 中断链入册（迟到回执入缓存）+ wait_chains 恢复收割真实结果', async () => {
    const CHAIN = 'T-chain-inject-break';
    seedFirstRound(CHAIN);
    // 周期语境不带链集快照（taskIds 空）：迟到回执只能经 interruptedChains
    // 身份入缓存——若可经周期链集分支入缓存，断言②就无法证明入册接线
    applyCycleContext(sessChatId, 1);

    const pending = executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 'ss-pm-inj', 'ss-r2-inj');
    // 真实挂起：注入到达前不 settle（等待注册与派发在同步段完成）
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);

    // 注入到达：按 pmStream 匹配键定位本流等待批 → race resolve（不 reject）
    const snap = resolveCycleInject('ss-pm-inj', '用户补充');
    expect(snap).toHaveLength(1);
    expect(snap[0]).toEqual({ taskId: CHAIN, status: 'waiting' });

    // ① resolve 值 = injected 标记正文：status / pendingChains（含本链）/ note
    const out = await pending;
    const parsed = JSON.parse(out) as {
      status: string;
      pendingChains: Array<{ taskId: string; status: string }>;
      note: string;
    };
    expect(parsed.status).toBe('injected');
    expect(parsed.pendingChains).toEqual([{ taskId: CHAIN, status: 'waiting' }]);
    expect(parsed.note).toContain('用户补充');

    // ② 中断链入册：迟到终态回执（无等待者——追问等待已被注入消费）→
    // 经 interruptedChains 的 ack 身份快照入缓存，结果不丢
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '迟到回执全文', tool_calls_used: 2 });
    expect(getCachedReceipt(CHAIN)?.status).toBe('completed');
    expect(getCachedReceipt(CHAIN)?.body).toBe('迟到回执全文');

    // ③ wait_chains 恢复：命中缓存立即返回真实结果（不注册等待）+ 消费 ack
    //（防主进程空闲补投唤醒——B4(ii) 回合内替代路径）
    let result: WaitChainsResult | undefined;
    await Promise.race([
      executeWaitChains([CHAIN], makeConfig(), sessChatId, 'ss-pm-inj').then((r) => {
        result = r;
      }),
      new Promise((r) => setTimeout(r, 50)).then(() => undefined),
    ]);
    expect(result).toBeDefined();
    expect(result!.done).toHaveLength(1);
    expect(result!.done[0]).toEqual({
      taskId: CHAIN,
      status: 'completed',
      body: '迟到回执全文',
      toolCallsUsed: 2,
    });
    // completed 条目追加一行验收指引（设计 §6.5）
    expect(result!.notes).toHaveLength(1);
    expect(result!.notes[0]).toContain('accept_task');
    expect(result!.notes[0]).toContain(CHAIN);
    expect(__pendingWaitCountForTest()).toBe(0);
    expect(ackContents().some((c) => c.task_id === CHAIN)).toBe(true);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 1. 校验三连
// ══════════════════════════════════════════════════════════════════════════

describe('executeFollowup 校验三连', () => {
  it('链不存在（未知 taskId）→ 统一文案拒绝，不落库不发事件', async () => {
    await expect(
      executeFollowup('T-chain-ghost', '追问', makeConfig(), sessChatId),
    ).rejects.toThrow('仅可追问自己此前 dispatch 的任务');

    expect(dispatchContents()).toHaveLength(0);
    expect(followupRows('T-chain-ghost')).toHaveLength(0);
  });

  it('链存在但在别的会话（session_id 过滤）→ 同样按链不存在拒绝（所有权=会话边界）', async () => {
    const CHAIN = 'T-chain-x-session';
    seedFirstRound(CHAIN);
    // 同 taskId 的行存在，但用另一会话 id 追问 → 双键查询无行
    await expect(
      executeFollowup(CHAIN, '追问', makeConfig(), 'sess-别的会话'),
    ).rejects.toThrow('仅可追问自己此前 dispatch 的任务');
    expect(dispatchContents()).toHaveLength(0);
  });

  it('executionSessionId 缺失 → 无法定位链，按链不存在拒绝', async () => {
    await expect(
      executeFollowup('T-any', '追问', makeConfig(), undefined),
    ).rejects.toThrow('仅可追问自己此前 dispatch 的任务');
  });

  it('同链追问在途（pendingReplies）→ 拒绝且不落库；回执到达后放行下一轮', async () => {
    const CHAIN = 'T-chain-inflight';
    seedFirstRound(CHAIN);
    const cfg = makeConfig();

    const pending = executeFollowup(CHAIN, '第一问', cfg, sessChatId, 'ss-pm-a', 'ss-r2a');
    // 在途轮未收回执 → 同链再问被拒（追问自身注册的等待承载在途判定）
    await expect(executeFollowup(CHAIN, '第二问', cfg, sessChatId)).rejects.toThrow(
      '上一轮仍在进行中',
    );
    // 拒绝路径不落追问行（仍只有第一问）
    expect(followupRows(CHAIN)).toHaveLength(1);
    expect(followupRows(CHAIN)[0]?.body).toBe('第一问');

    // 终态回执到达 → 等待 settle（回复回到同一回合）→ 下一轮可追问
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答一', tool_calls_used: 1 });
    await expect(pending).resolves.toContain('答一');
    const pending2 = executeFollowup(CHAIN, '第二问', cfg, sessChatId, 'ss-pm-b', 'ss-r2b');
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答二', tool_calls_used: 1 });
    await expect(pending2).resolves.toContain('答二');
    expect(followupRows(CHAIN)).toHaveLength(2);
  });

  it('B5 回归锁：in_progress 心跳不 settle 等待（链仍在途）——终态才放行', async () => {
    const CHAIN = 'T-chain-heartbeat-hold';
    seedFirstRound(CHAIN);
    const cfg = makeConfig();

    const pending = executeFollowup(CHAIN, '第一问', cfg, sessChatId, 'ss-pm-h', 'ss-rh');
    let settled = false;
    void pending.then(() => { settled = true; });

    // 心跳到达：链活着但仍在途（in_progress 不 resolve pendingReplies——子/主
    // 在途判定对齐，否则 PM 二次追问会在主进程被拒后静默丢失）
    handleTaskReply({ task_id: CHAIN, status: 'in_progress', body: '子任务运行中', tool_calls_used: 2 });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    await expect(executeFollowup(CHAIN, '第二问', cfg, sessChatId)).rejects.toThrow(
      '上一轮仍在进行中',
    );

    // 终态到达才 settle → 放行
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答一', tool_calls_used: 3 });
    await expect(pending).resolves.toContain('答一');
    const pending2 = executeFollowup(CHAIN, '第二问', cfg, sessChatId, 'ss-pm-h2', 'ss-rh2');
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答二', tool_calls_used: 1 });
    await expect(pending2).resolves.toContain('答二');
  });

  it('同链 bgHandles in_flight → 拒绝；done 句柄不阻塞（bg 链追问合法）', async () => {
    const CHAIN = 'T-chain-bg';
    seedFirstRound(CHAIN);
    __seedBgHandleForTest(CHAIN, { slug: 'ui', status: 'in_flight', startedAt: 1 });
    await expect(executeFollowup(CHAIN, '追问', makeConfig(), sessChatId)).rejects.toThrow(
      '上一轮仍在进行中',
    );

    // done（已收割终态）= 上轮已 settle → 放行（追问注册等待，阻塞到回复返回）
    __seedBgHandleForTest(CHAIN, { slug: 'ui', status: 'done', startedAt: 1, body: 'bg 结果', toolCallsUsed: 0, completedAt: 2 });
    const pending = executeFollowup(CHAIN, '追问 bg 链', makeConfig(), sessChatId);
    expect(dispatchContents()).toHaveLength(1);
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: 'bg 链回复', tool_calls_used: 0 });
    await expect(pending).resolves.toContain('bg 链回复');
  });

  it('链内只有追问行（system，无子 agent 行）→ 无法定位目标 agent 拒绝', async () => {
    const CHAIN = 'T-chain-owner-only';
    // 构造：上一轮 followup 已写追问行但子 agent 流行缺失（极端清理后形态）
    // sender 照抄 chain-writer 生产形态（spec §5.2 起为 system）
    insertMessage({
      sessionId: sessChatId,
      sender: 'system',
      eventType: 'm.room.message',
      body: '上一轮问',
      taskId: CHAIN,
      parentStreamSessionId: 'ss-old',
    });
    await expect(executeFollowup(CHAIN, '再问', makeConfig(), sessChatId)).rejects.toThrow(
      '无法定位目标 agent',
    );
    expect(dispatchContents()).toHaveLength(0);
  });

  it('目标被移出会话（session_members 删行）→ 既有跨会话错误（assertSessionDispatchAllowed）', async () => {
    const CHAIN = 'T-chain-boundary';
    seedFirstRound(CHAIN);
    getDb()
      .prepare(`DELETE FROM session_members WHERE session_id = ? AND instance_id = 'inst-sub'`)
      .run(sessChatId);
    await expect(executeFollowup(CHAIN, '追问', makeConfig(), sessChatId)).rejects.toThrow(
      '目标 agent 不是当前会话成员，不能跨会话委派',
    );
    expect(dispatchContents()).toHaveLength(0);
    expect(followupRows(CHAIN)).toHaveLength(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 2. 成功路径 + degraded + abort
// ══════════════════════════════════════════════════════════════════════════

describe('executeFollowup 成功路径（阻塞到回复返回）', () => {
  it('重建前缀 → 追问行落库 → 派发沿用原 taskId + 新 subStream + history_prefix + followup_round → 挂起到回复、回复作为返回值', async () => {
    const CHAIN = 'T-chain-ok';
    seedFirstRound(CHAIN);

    const pending = executeFollowup(
      CHAIN,
      '把结论展开成表格',
      makeConfig(),
      sessChatId,
      'ss-pm-cur',
      'ss-r2',
    );

    // 阻塞语义：回复未到达前不 settle（派发已在同步段完成——先注册后发送）
    let settled = false;
    void pending.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);

    // 追问 user 行已落库：原文 + 双键打标 + parent = PM 当前流
    const rows = followupRows(CHAIN);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toBe('把结论展开成表格');
    expect(rows[0]?.parentStreamSessionId).toBe('ss-pm-cur');

    // 派发 content：沿用原链 taskId（不是新 UUID）+ 重建前缀 + 新 subStream + 追问轮标记
    const contents = dispatchContents();
    expect(contents).toHaveLength(1);
    const c = contents[0];
    expect(c?.task_id).toBe(CHAIN);
    expect(c?.body).toBe('把结论展开成表格');
    expect(c?.dispatch_from).toBe('inst-pm');
    expect(c?.dispatch_to).toBe('inst-sub');
    expect(c?.tool_stream_session_id).toBe('ss-pm-cur');
    expect(c?.sub_stream_session_id).toBe('ss-r2');
    expect(c?.history_prefix).toEqual([{ role: 'assistant', content: '首轮结论' }]);
    // v2.9 接线锁：追问轮标记——主进程 DispatchRegistry 恒投递语义的输入
    expect(c?.followup_round).toBe(true);

    // 事件发往当前执行会话 + sender 是 PM 本地身份
    const evt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(evt?.sessionId).toBe(sessChatId);
    expect(evt?.sender).toBe('agent-inst-pm');

    // 回复到达：作为工具结果回到同一回合（completed → 正文 + 验收附注，§6.2 映射）
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '表格已展开', tool_calls_used: 1 });
    const out = await pending;
    expect(out).toContain('表格已展开');
    expect(out).toContain(`accept_task(${CHAIN})`);
  });

  it('degraded（链行只有分段快照，重建器双键空链降级）→ 前缀缺席 + question 前缀提示；落库原文', async () => {
    const CHAIN = 'T-chain-deg';
    // 只 seed segment 快照行：链存在（task_id+session 有行）但 queryChainRows
    // 过滤 segment_of IS NULL 后为空 → rebuildSubConversation 降级
    insertMessage({
      sessionId: sessChatId,
      sender: 'agent-inst-sub',
      eventType: 'm.room.message',
      body: '分段快照',
      taskId: CHAIN,
      segmentOf: 'ss-base-ghost',
    });

    // 不传 subStreamSessionId → 执行体自生成（新 chip 查找键）
    const pending = executeFollowup(CHAIN, '追问细节', makeConfig(), sessChatId, 'ss-pm-deg');
    const c = dispatchContents()[0];
    expect(c?.task_id).toBe(CHAIN);
    // 降级：body 前缀提示 + history_prefix 字段缺席（T2 语义：空数组等价无前缀）
    expect(c?.body).toBe('（此前对话历史不可用）\n追问细节');
    expect('history_prefix' in (c ?? {})).toBe(false);
    expect(c?.followup_round).toBe(true);
    // 自生成 subStreamSessionId：非空字符串
    expect(typeof c?.sub_stream_session_id).toBe('string');
    expect(String(c?.sub_stream_session_id).length).toBeGreaterThan(0);
    // 落库行是用户原文（提示只注入派发 body，不污染链历史）
    expect(followupRows(CHAIN)[0]?.body).toBe('追问细节');

    // 阻塞语义：回复到达即返回
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '全新处理完成', tool_calls_used: 0 });
    await expect(pending).resolves.toContain('全新处理完成');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 3. 接线锁：history_prefix 的主进程两跳（routeDispatch → agent-runner）
// ══════════════════════════════════════════════════════════════════════════

describe('routeDispatch history_prefix 映射（主进程接线锁）', () => {
  /** 经 RouterService.routeEvent 路由一条 dispatch，捕获 runner 收到的 TaskConfig */
  async function routeDispatchCapture(
    content: Record<string, unknown>,
  ): Promise<Array<Record<string, unknown>>> {
    const captured: Array<Record<string, unknown>> = [];
    const runner = {
      executeTask: async (t: { streamSessionId: string }): Promise<{ streamSessionId: string }> => {
        captured.push(t as unknown as Record<string, unknown>);
        return { streamSessionId: t.streamSessionId };
      },
    } as unknown as AgentRunner;
    const svc = new RouterService({ runners: new Map([['inst-sub', runner]]) });
    await svc.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => content,
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
      'inst-sub',
    );
    return captured;
  }

  it('合法 history_prefix → TaskConfig.historyPrefix 原样就位；taskId 与 dispatchContext.task_id 同值双设', async () => {
    const prefix = [
      { role: 'assistant', content: '首轮结论' },
      { role: 'user', content: '上一问' },
    ];
    const tasks = await routeDispatchCapture({
      body: '追问',
      task_id: 'T-chain-route',
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      sub_stream_session_id: 'ss-sub-route',
      tool_stream_session_id: 'ss-pm-route',
      history_prefix: prefix,
    });
    expect(tasks).toHaveLength(1);
    const t = tasks[0];
    expect(t?.taskId).toBe('T-chain-route');
    expect(t?.historyPrefix).toEqual(prefix);
    expect(t?.body).toBe('追问');
    expect(t?.streamSessionId).toBe('ss-sub-route');
    expect(t?.executionSessionId).toBe(sessChatId);
    // T5 review 同值双设锁：routeDispatch 把链 ID 同时放 taskId 与 dispatchContext
    expect((t?.dispatchContext as { task_id?: string } | undefined)?.task_id).toBe('T-chain-route');
  });

  it('非法 history_prefix（角色枚举外）→ 丢弃字段不拒整条（dispatch 仍派发）', async () => {
    const tasks = await routeDispatchCapture({
      body: '追问',
      task_id: 'T-chain-bad',
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
      history_prefix: [{ role: 'bogus', content: 'x' }, { role: 'user', content: 'y' }],
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.historyPrefix).toBeUndefined();
    expect(tasks[0]?.body).toBe('追问');
  });

  it('未携带 history_prefix → TaskConfig 无该字段（既有 dispatch 零变化）', async () => {
    const tasks = await routeDispatchCapture({
      body: '任务',
      task_id: 'T-chain-plain',
      dispatch_from: 'inst-pm',
      dispatch_to: 'inst-sub',
    });
    expect(tasks).toHaveLength(1);
    expect('historyPrefix' in (tasks[0] ?? {})).toBe(false);
  });

  // C1 接线锁（boundary-rules 铁律 4——生产者/消费者成对）：工具对链从生产
  // 落库形态 seed → executeFollowup 真实重建派发 → 真实 content 过
  // routeDispatch → TaskConfig.historyPrefix。C1 剥离点在 parseHistoryPrefix
  //（曾把工具对重建为仅 {role, content}）——断言协议对完整落地。
  it('工具对链 → followup 派发 → TaskConfig.historyPrefix 协议对完整（assistant.toolCalls + tool.toolCallId）', async () => {
    const CHAIN = 'T-chain-toolpair';
    seedFirstRoundWithToolPair(CHAIN);

    const pending = executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 'ss-pm-tp', 'ss-r2tp');

    // 生产者侧：executeFollowup 派发 content.history_prefix 携带完整工具对
    const c = dispatchContents()[0];
    const expectedPrefix = [
      {
        role: 'assistant',
        content: '先读文件',
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/login.ts' } }],
      },
      { role: 'tool', content: '文件内容：export function LoginPage()', toolCallId: 'c1' },
      { role: 'assistant', content: '结论完成' },
    ];
    expect(c?.task_id).toBe(CHAIN);
    expect(c?.history_prefix).toEqual(expectedPrefix);

    // 消费者侧：真实派发 content 过 routeDispatch → TaskConfig.historyPrefix
    const tasks = await routeDispatchCapture(c ?? {});
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.historyPrefix).toEqual(expectedPrefix);

    // 阻塞语义收尾：回复到达 → 等待 resolve（清计时器）
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '续答完成', tool_calls_used: 1 });
    await expect(pending).resolves.toContain('续答完成');
  });
});

describe('AgentRunner.executeTask historyPrefix 透传（task-config 接线锁）', () => {
  /** mock 子进程（agent-runner.test.ts 同款语义：运行中 exitCode=null / connected=true） */
  function mkChild(): ChildProcess & { send: ReturnType<typeof vi.fn> } {
    return {
      pid: 12345,
      on: vi.fn(),
      off: vi.fn(),
      send: vi.fn(() => true),
      kill: vi.fn(),
      connected: true,
      exitCode: null,
    } as unknown as ChildProcess & { send: ReturnType<typeof vi.fn> };
  }

  it('携带 historyPrefix → child.send 的 task-config 含该字段（verbatim 透传）', async () => {
    const child = mkChild();
    const pool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await pool.warm('inst-sub');
    const runner = new AgentRunnerCtor({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      workspaceId: 'ws',
      warmPool: pool,
    });
    const prefix: LLMMessage[] = [{ role: 'assistant', content: '前史' }];

    await runner.executeTask({
      taskId: 'T-chain-fwd',
      executionSessionId: sessChatId,
      body: '问',
      streamSessionId: 'ss-fwd',
      historyPrefix: prefix,
    });

    expect(child.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'task-config',
        historyPrefix: prefix,
        taskId: 'T-chain-fwd',
      }),
    );
  });

  it('未携带 historyPrefix → 发送载荷无该字段（wire 零变化）', async () => {
    const child = mkChild();
    const pool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
    await pool.warm('inst-sub');
    const runner = new AgentRunnerCtor({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      workspaceId: 'ws',
      warmPool: pool,
    });

    await runner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: 'hi',
      streamSessionId: 'ss-fwd-plain',
    });

    const sentCalls = (child.send as unknown as ReturnType<typeof vi.fn>).mock.calls;
    const cfgMsg = sentCalls
      .map((c) => c[0] as { type?: string })
      .find((m) => m?.type === 'task-config');
    expect(cfgMsg).toBeDefined();
    expect('historyPrefix' in (cfgMsg ?? {})).toBe(false);
  });
});
