// electron/tests/agent/dispatch-followup.test.ts
//
// v2.8.0 Orchestration 元语 Task 6：dispatch_followup 执行体（spec §3）。
// 派发不等待（2026-11-26 自主主 agent 设计 §6.2）改写：executeFollowup 校验
// 与追问行落库照旧，发出追问事件后**立即返回确认文案**（followupAckText），
// 不再挂起本回合——回复到达后由系统自动送回主 agent（回执投递为后续任务）。
// 同链「无在途轮」校验由本地在途链集承载（markLocalInFlight / 终态回执
// clearLocalInFlight）。锁定语义：
//   1. 校验三连：
//      a. 链存在——messages 表 (task_id, session_id) 双键有行；无行（含会话
//         不匹配 / executionSessionId 缺失）→ 统一文案「仅可追问自己此前
//         dispatch 的任务」（不区分不存在/非自己以省探测——所有权=会话边界）
//      b. 同链无在途——localInFlightChains 命中该 taskId → 「上一轮仍在
//         进行中——等待它返回后再追问」拒绝；终态回执进入 handleTaskReply
//         即清除（有没有等待者都算——AL-R10）
//      c. 会话边界——链首子消息 sender（agentUserId）反查 assignment →
//         assertSessionDispatchAllowed 既有跨会话/单成员拒绝
//   2. 不等待路径：派出即返回确认文案；重派同链前清除旧缓存回执
//      （wait_chains 不被旧 needs_input 短路）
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
// 本地在途集 / handleTaskReply / 重建器全部走真实实现。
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
  executeDispatch,
  executeFollowup,
  handleTaskReply,
  applyCycleContext,
  getCachedReceipt,
  __localInFlightForTest,
  __pendingWaitCountForTest,
  __resetCycleStateForTest,
} from '../../src/main/agent/dispatch-wait';
import { __resetDispatchRegistryForTest, dispatchRegistry } from '../../src/main/agent/dispatch-registry';
import { hasOpenCycle } from '../../src/main/agent/cycle-state';
import { applyCycleCtxFromTaskConfig } from '../../src/main/agent/runtime-entry';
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

// === DB / 进程边界夹具（orchestration-e2e.test.ts 同款） ===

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
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 0. 不等待语义（2026-11-26 §6.2——brief Step 1 三条新用例的执行体级锁）
// ══════════════════════════════════════════════════════════════════════════

describe('executeFollowup 不等待语义（2026-11-26 §6.2）', () => {
  it('派出即返回确认文案，不注册等待；追问行与派发事件照常就位', async () => {
    const CHAIN = 'T-chain-noreply-ack';
    seedFirstRound(CHAIN);

    const out = await executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 'ss-pm-blk');
    // 确认文案（设计 §6.2 原文形状）
    expect(out).toContain(`已发出追问：${CHAIN}`);
    // 不注册等待（等待面退役——pendingReplies 恒空）
    expect(__pendingWaitCountForTest()).toBe(0);
    // 本地在途标记在册（同链无在途轮校验的载体）
    expect(__localInFlightForTest()).toContain(CHAIN);
    // 追问 user 行已落库 + 派发事件已发出（后续投递任务的输入就位）
    expect(followupRows(CHAIN)).toHaveLength(1);
    expect(dispatchContents()).toHaveLength(1);
  });

  it('重派同一条链时清除旧的缓存回执', async () => {
    const CHAIN = 'T-chain-block-recache';
    seedFirstRound(CHAIN);
    applyCycleContext(sessChatId, 1, [CHAIN]);
    // 无等待者匹配 + 周期链集内的终态回执 → 入缓存（§6.5 准入）
    handleTaskReply({ task_id: CHAIN, status: 'needs_input', body: '旧裁决', tool_calls_used: 0 });
    expect(getCachedReceipt(CHAIN)?.status).toBe('needs_input');

    await executeFollowup(CHAIN, '决定', makeConfig(), sessChatId, 'ss-pm-blk2');
    expect(getCachedReceipt(CHAIN)).toBeUndefined();
    // 重派后本地在途重新在册
    expect(__localInFlightForTest()).toContain(CHAIN);
  });

  it('同链在途：拒绝，文案不再提自动送达', async () => {
    const CHAIN = 'T-chain-block-inflight';
    seedFirstRound(CHAIN);
    // 第一问立即返回——本地在途标记承载在途判定（不再由 pendingReplies 承载）
    await executeFollowup(CHAIN, '第一问', makeConfig(), sessChatId, 'ss-pm-blk3');

    let rejectMsg = '';
    const second = executeFollowup(CHAIN, '再问', makeConfig(), sessChatId);
    second.catch((e: unknown) => {
      rejectMsg = e instanceof Error ? e.message : String(e);
    });
    await expect(second).rejects.toThrow('上一轮仍在进行中');
    expect(rejectMsg).toBe(`任务链 ${CHAIN} 上一轮仍在进行中——等待它返回后再追问`);
    expect(rejectMsg).not.toContain('自动送达');
  });

  it('发送抛错 → 先回滚刚标记的本地在途再原样抛出（不留永不清除的在途标记）', async () => {
    const CHAIN = 'T-chain-send-throw';
    seedFirstRound(CHAIN);
    // 进程边界注入故障：INTERNAL_EVENT 发送即抛（sendInternalEvent 的
    // process.send 调用点同步抛错——先标记后发送的顺序下，不回滚会留下一枚
    // 永不清除的在途标记，同链追问从此被「上一轮仍在进行中」永久拒绝）
    process.send = ((): never => {
      throw new Error('IPC 通道炸了');
    }) as NonNullable<typeof process.send>;
    try {
      await expect(executeFollowup(CHAIN, '问', makeConfig(), sessChatId)).rejects.toThrow('IPC 通道炸了');
    } finally {
      process.send = originalSend;
    }
    // 回滚：标记不在册（抛错路径不残留），追问可重试
    expect(__localInFlightForTest()).not.toContain(CHAIN);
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

  it('同链追问在途（本地在途集）→ 拒绝且不落库；终态回执到达（AL-R10 清除）后放行下一轮', async () => {
    const CHAIN = 'T-chain-inflight';
    seedFirstRound(CHAIN);
    const cfg = makeConfig();

    await executeFollowup(CHAIN, '第一问', cfg, sessChatId, 'ss-pm-a', 'ss-r2a');
    // 在途轮未收回执 → 同链再问被拒（本地在途标记承载在途判定）
    await expect(executeFollowup(CHAIN, '第二问', cfg, sessChatId)).rejects.toThrow(
      '上一轮仍在进行中',
    );
    // 拒绝路径不落追问行（仍只有第一问）
    expect(followupRows(CHAIN)).toHaveLength(1);
    expect(followupRows(CHAIN)[0]?.body).toBe('第一问');

    // 终态回执到达（无等待者路径——派发不等待后回执几乎总走这条路）
    // → 本地在途标记清除（AL-R10）→ 下一轮放行
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答一', tool_calls_used: 1 });
    expect(__localInFlightForTest()).not.toContain(CHAIN);
    await executeFollowup(CHAIN, '第二问', cfg, sessChatId, 'ss-pm-b', 'ss-r2b');
    expect(followupRows(CHAIN)).toHaveLength(2);
  });

  it('B5 回归锁：in_progress 心跳不清除本地在途标记（链仍在途）——终态才放行', async () => {
    const CHAIN = 'T-chain-heartbeat-hold';
    seedFirstRound(CHAIN);
    const cfg = makeConfig();

    await executeFollowup(CHAIN, '第一问', cfg, sessChatId, 'ss-pm-h', 'ss-rh');

    // 心跳到达：链活着但仍在途（in_progress 不触发清除——子/主在途判定对齐，
    // 否则 PM 二次追问会在主进程被拒后静默丢失）
    handleTaskReply({ task_id: CHAIN, status: 'in_progress', body: '子任务运行中', tool_calls_used: 2 });
    expect(__localInFlightForTest()).toContain(CHAIN);
    await expect(executeFollowup(CHAIN, '第二问', cfg, sessChatId)).rejects.toThrow(
      '上一轮仍在进行中',
    );

    // 终态到达才清除 → 放行
    handleTaskReply({ task_id: CHAIN, status: 'completed', body: '答一', tool_calls_used: 3 });
    expect(__localInFlightForTest()).not.toContain(CHAIN);
    await executeFollowup(CHAIN, '第二问', cfg, sessChatId, 'ss-pm-h2', 'ss-rh2');
    expect(followupRows(CHAIN)).toHaveLength(2);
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

describe('executeFollowup 成功路径（派出即返回确认文案）', () => {
  it('重建前缀 → 追问行落库 → 派发沿用原 taskId + 新 subStream + history_prefix + followup_round → 返回确认文案', async () => {
    const CHAIN = 'T-chain-ok';
    seedFirstRound(CHAIN);

    const out = await executeFollowup(
      CHAIN,
      '把结论展开成表格',
      makeConfig(),
      sessChatId,
      'ss-pm-cur',
      'ss-r2',
    );

    // 返回确认文案（不等待——回复由系统自动送回）
    expect(out).toContain(`已发出追问：${CHAIN}`);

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
    await executeFollowup(CHAIN, '追问细节', makeConfig(), sessChatId, 'ss-pm-deg');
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

    await executeFollowup(CHAIN, '继续', makeConfig(), sessChatId, 'ss-pm-tp', 'ss-r2tp');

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

// ══════════════════════════════════════════════════════════════════════════
// 会话停止后追问放行（终审 N1 修复波流程锁）
// ══════════════════════════════════════════════════════════════════════════

describe('会话停止（队长空闲）后被停的链可追问（终审 N1 流程锁）', () => {
  it('真实路由 → 队长空闲 → stopAll（D14 不落回执不投递）→ 同一常驻进程的回合启动清标记 → executeFollowup 放行', async () => {
    // ① 队长回合 N（本测试进程 = 队长的常驻运行时）：派出即返回，本地在途标记在册
    const { taskId } = await executeDispatch(
      'ui',
      '实现登录页',
      makeConfig(),
      'ss-sub-stop',
      'ss-pm-stop',
      sessChatId,
    );
    expect(__localInFlightForTest()).toContain(taskId);

    // ② 主进程侧：真实 RouterService 路由该 dispatch（注册链 + 落锚点 + 账本行）
    const runner = {
      executeTask: async (t: { streamSessionId: string }): Promise<{ streamSessionId: string }> => ({
        streamSessionId: t.streamSessionId,
      }),
      abortTasksBySession: (): boolean => false,
    } as unknown as AgentRunner;
    const router = new RouterService({ runners: new Map([['inst-sub', runner]]) });
    const evt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch')!;
    await router.routeEvent(
      {
        getType: () => 'io.momo-studio.dispatch',
        getContent: () => evt.content,
        getSender: () => 'agent-inst-pm',
        getRoomId: () => sessChatId,
      },
      'owner',
      null,
      'inst-sub',
    );
    expect(dispatchRegistry.get(taskId)?.status).toBe('in_flight');
    expect(hasOpenCycle(sessChatId).open).toBe(true);
    // 子 agent 流行（链存在的依据——executeFollowup 校验 a）
    seedFirstRound(taskId);

    // ③ 队长已收工（空闲等待子 agent）→ 用户点「停止」
    router.stopAll(sessChatId);
    expect(dispatchRegistry.get(taskId)?.status).toBe('cancelled');
    expect(hasOpenCycle(sessChatId).open).toBe(false);
    // D14：会话停止不落回执、不投递——运行时无从得知该轮已终
    const receiptRows = listMessagesBySession(sessChatId).filter(
      (r) =>
        r.taskId === taskId &&
        r.sender === 'system' &&
        r.body.startsWith('【dispatch 回执自动送达】'),
    );
    expect(receiptRows).toHaveLength(0);

    // ④ 队长运行时是常驻的（上一回合收尾时周期未闭合、它仍是该会话的队长 →
    //    hasWaitingDispatchWork 命中 → releaseResident：入常驻表不 kill，下一回合
    //    acquire 优先复用同一进程，模块态原样）；同一进程的下一回合启动：无
    //    cycleCtx 的顶层回合（taskId=null）清本会话标记
    applyCycleCtxFromTaskConfig({
      type: 'task-config',
      taskId: null,
      executionSessionId: sessChatId,
      body: '让刚才那条继续做，改用方案 B',
      streamSessionId: 'ss-pm-stop2',
    });
    expect(__localInFlightForTest()).not.toContain(taskId);

    // ⑤ 对被停链的追问放行（修前：被「上一轮仍在进行中」永久拒绝）
    await expect(
      executeFollowup(taskId, '继续做，改用方案 B', makeConfig(), sessChatId, 'ss-pm-stop2'),
    ).resolves.toContain(`已发出追问：${taskId}`);
  });
});
