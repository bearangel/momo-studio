// electron/tests/agent/adjudication-routing.test.ts
//
// P2 裁决路由主进程侧回归锁（spec 2026-11-22-dispatch-scheduling-p2 §5.3）：
// dispatch 子 agent 回合以 needs_input 收尾、body 携带 adjudication 载荷
// （Task 1 契约：runtime-entry task_reply 换装 JSON.stringify({adjudication})）
// 时，主进程四段语义：
//   ① registry settle('needs_input')：链不进 done——status 保持 in_flight +
//      outcome='needs_input' + awaitWake=true + body 存载荷原文；重复回执幂等；
//      sweepDead 豁免（等待裁决期间子 agent standby 无心跳是正常的——
//      fake 时钟快进 3×60s+ 断言不判死，对照组普通在途链同时钟已判死）
//   ② 裁决路由：run → waiting_human（lifecycle-runs enterWaitingHuman 单写者）
//      + task 投影 waiting_human + **不创建 human_requests 行**（队长不是
//      human）+ PM 立即投递（2026-11-26 §6.4 例外）：统一回执行落库 +
//      经投递队列立即叫起（deliverAdjudicationToPm 专用 steer 直投退役）
//   ③ 旧格式 payload（无 adjudication 结构）→ requestHuman question 用户卡
//      （存量链防御）+ 统一回执行落库并例外叫起（无独立【需裁决】行）
//   ④ 队长拍板 followup dispatch(taskId)：needs_input 等待中的链被复用复位
//      （register 接管）→ 旧 run cancelled（followup 重派复位）+ 新 run running
//      + 链回 in_flight（round+1、outcome/awaitWake 清零）+ task in_progress
//
// fixture 保真度（momo-test-rules）：真实 SQLite（tmp + AP_USER_DATA_DIR +
// runMigrations）+ 真实 RouterService / dispatchRegistry / dispatch-task-ledger /
// lifecycle-runs 全链；mock 只落在 runner 进程边界（executeTask / notifyTaskReply /
// steer 结构子集）+ electron BrowserWindow（stream-relay 推送降级）——
// dispatch-followup.test.ts 同款模式。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { getTask } from '../../src/main/storage/tasks/repo';
import { getActiveRun, listRuns } from '../../src/main/storage/tasks/runs-repo';
import { listByTask } from '../../src/main/storage/tasks/human-requests-repo';
import {
  DispatchRegistry,
  dispatchRegistry,
  __resetDispatchRegistryForTest,
  HEARTBEAT_DEAD_THRESHOLD_MS,
} from '../../src/main/agent/dispatch-registry';
import { TASK_REPLY_EVENT_TYPE, DISPATCH_EVENT_TYPE } from '../../src/main/agent/dispatch';
import {
  RouterService,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import type { AgentRunner, TaskConfig } from '../../src/main/agent/agent-runner';

// === DB / 进程边界夹具（dispatch-followup.test.ts 同款） ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-adjudication-routing-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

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

/** 结构子集 mock runner（dispatch-followup routeDispatchCapture 同法）：捕获派发 / 回执转发 */
function mkMockRunner(): {
  runner: AgentRunner;
  executeTask: ReturnType<typeof vi.fn>;
  notifyTaskReply: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
} {
  const executeTask = vi.fn(async (t: TaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const notifyTaskReply = vi.fn(async (): Promise<void> => undefined);
  const steer = vi.fn((): boolean => false);
  const runner = { executeTask, notifyTaskReply, steer } as unknown as AgentRunner;
  return { runner, executeTask, notifyTaskReply, steer };
}

function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 裁决载荷（Task 1 线协议契约：{adjudication:{title,prompt,options}}） */
const ADJUDICATION = {
  title: '登录方案二选一',
  prompt: 'JWT 与 session 两套登录方案冲突，请拍板择一推进',
  options: [
    { id: 'opt-a', label: '方案A JWT', description: '无状态，扩缩容友好' },
    { id: 'opt-b', label: '方案B Session' },
  ],
};
const ADJUDICATION_BODY = JSON.stringify({ adjudication: ADJUDICATION });

/** 组装 PM + 子 agent 双 mock runner 的真实 RouterService */
function mkRouter(): {
  svc: RouterService;
  pm: ReturnType<typeof mkMockRunner>;
  sub: ReturnType<typeof mkMockRunner>;
} {
  const pm = mkMockRunner();
  const sub = mkMockRunner();
  const svc = new RouterService({
    runners: new Map([
      ['inst-pm', pm.runner],
      ['inst-sub', sub.runner],
    ]),
  });
  return { svc, pm, sub };
}

/** 经 routeEvent 走真实 routeDispatch 首轮派发（register + ledgerInsertDispatch + run #1） */
async function seedFirstDispatch(
  svc: RouterService,
  taskId: string,
  opts: { followupRound?: boolean } = {},
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: '实现登录模块',
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: 'ss-r1',
        ...(opts.followupRound ? { followup_round: true } : {}),
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

/** 经 routeEvent 走真实 routeTaskReply（applyRegistryReply + ledgerSettleDispatch + 投递） */
async function replyNeedsInput(
  svc: RouterService,
  taskId: string,
  body: string,
): Promise<void> {
  await svc.routeEvent(
    mkEvent(
      TASK_REPLY_EVENT_TYPE,
      {
        task_id: taskId,
        status: 'needs_input',
        body,
        tool_calls_used: 2,
        reply_to: 'inst-pm',
      },
      'agent-inst-sub',
    ),
    'owner',
    null,
    'inst-pm',
  );
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub']) seedAgentInstance(inst);
  const sess = insertSession({ workspaceId: 'ws', title: 'adjudication' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  __resetDispatchRegistryForTest();
});

// ══════════════════════════════════════════════════════════════════════════
// ① registry settle('needs_input') 语义 + sweepDead 豁免（fake 时钟，纯注册表）
// ══════════════════════════════════════════════════════════════════════════

describe('registry needs_input 语义（链不进 done + 心跳判死豁免）', () => {
  it('settle needs_input → in_flight + outcome/awaitWake/body 落位；快进 3×60s+ 不判死', () => {
    const t0 = 1_000_000;
    let now = t0;
    const reg = new DispatchRegistry({ now: () => now });
    reg.register({
      taskId: 'T-adj-sw',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub',
      sessionId: 'sess',
      isFollowupRound: false,
    });

    const h = reg.settle('T-adj-sw', 'needs_input', ADJUDICATION_BODY, 3);
    // 链不进 done：等待队长拍板 followup 复位（awaitWake 标志已随补投机器退役）
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBe('needs_input');
    expect(h?.body).toBe(ADJUDICATION_BODY);
    expect(h?.toolCallsUsed).toBe(3);
    expect(reg.get('T-adj-sw')?.status).toBe('in_flight');

    // 重复 needs_input 回执幂等（不二次翻转、不重复触发投递）
    expect(reg.settle('T-adj-sw', 'needs_input', ADJUDICATION_BODY)).toBeUndefined();

    // 对照组：普通在途链（注册即心跳基准 t0，其后无信号）
    reg.register({
      taskId: 'T-adj-normal',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub2',
      sessionId: 'sess',
      isFollowupRound: false,
    });

    // 子 agent standby 无心跳是正常的——豁免心跳判死
    now = t0 + HEARTBEAT_DEAD_THRESHOLD_MS + 1;
    const dead = reg.sweepDead();
    expect(dead).toHaveLength(1);
    expect(dead[0]?.taskId).toBe('T-adj-normal');
    expect(reg.get('T-adj-sw')?.status).toBe('in_flight');
  });

  it('needs_input 等待中的链可被 followup register 接管（round+1 复位），普通在途链仍拒绝', () => {
    const reg = new DispatchRegistry({ now: () => 1 });
    reg.register({
      taskId: 'T-adj-takeover',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub',
      sessionId: 'sess',
      isFollowupRound: false,
    });
    reg.settle('T-adj-takeover', 'needs_input', ADJUDICATION_BODY, 1);

    // 队长拍板 followup：链复用复位（不因 in_flight 被拒）
    const ok = reg.register({
      taskId: 'T-adj-takeover',
      pmAssignmentId: 'pm',
      subAssignmentId: 'sub',
      sessionId: 'sess',
      isFollowupRound: true,
    });
    expect(ok).toBe(true);
    const h = reg.get('T-adj-takeover');
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBeUndefined();
    expect(h?.body).toBeUndefined();
    expect(h?.round).toBe(2);

    // 普通在途链重复派发仍拒绝（幂等保护不变）
    expect(
      reg.register({
        taskId: 'T-adj-takeover',
        pmAssignmentId: 'pm',
        subAssignmentId: 'sub',
        sessionId: 'sess',
        isFollowupRound: true,
      }),
    ).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ②③ 裁决路由 / 旧格式分流（真实 router + registry + 内存-真实 SQLite 全链）
// ══════════════════════════════════════════════════════════════════════════

describe('needs_input 裁决路由（PM 投递）', () => {
  it('adjudication 载荷 → run waiting_human + 无 human_requests + 统一回执行落库（needs_input，无独立【需裁决】行）（不唤醒）', async () => {
    const CHAIN = 'T-adj-route';
    const { svc, pm } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    expect(getActiveRun(CHAIN)?.status).toBe('running'); // 前置：run #1 已记账

    await replyNeedsInput(svc, CHAIN, ADJUDICATION_BODY);

    // run → waiting_human + task 投影（lifecycle-runs 单写者路径）
    expect(getActiveRun(CHAIN)?.status).toBe('waiting_human');
    expect(getTask(CHAIN)?.status).toBe('waiting_human');
    // 队长不是 human——不创建 human_requests 行
    expect(listByTask(CHAIN)).toHaveLength(0);

    // PM 立即投递（2026-11-26 §6.4：需裁决属例外——不等空闲边沿，经统一
    // 投递队列立即叫起；deliverAdjudicationToPm 的 pmStreamSessionId 直投退役，
    // mock 无 hasActiveForSession → 视为空闲 → 例外叫起一次 turnKind='wake'；
    // 旧裁决专用 steer 通道不再触发）
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const wakeTask = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(wakeTask.turnKind).toBe('wake');
    expect(wakeTask.body).toContain('- T-adj-route（待你裁决）：');
    expect(pm.steer).not.toHaveBeenCalled();

    // 统一回执行（2026-11-26 §6.3）：该链恰一条 system 行——正文以回执标题开头、
    // context_json 标记 status='needs_input'、prompt 与 options 摘要在正文内；
    // 独立【需裁决】行已随统一落库退役（若兜底分支复活多落一行，此处即红）
    const rows = listMessagesBySession(sessChatId).filter(
      (r) => r.sender === 'system' && r.taskId === CHAIN,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body.startsWith('【dispatch 回执自动送达】')).toBe(true);
    const meta = JSON.parse(rows[0]!.contextJson ?? '{}') as Record<string, unknown>;
    expect(meta).toMatchObject({ kind: 'receipt', taskId: CHAIN, status: 'needs_input' });
    expect(rows[0]!.body).toContain(ADJUDICATION.prompt);
    expect(rows[0]!.body).toContain('方案A JWT');

    // registry 语义联动：链 in_flight + outcome='needs_input'
    const h = dispatchRegistry.get(CHAIN);
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBe('needs_input');
  });

  it('旧格式 payload（无 adjudication 结构）→ requestHuman 用户卡（旧行为），PM 不唤醒', async () => {
    const CHAIN = 'T-adj-legacy';
    const { svc, pm } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);

    await replyNeedsInput(svc, CHAIN, '需要用户提供 API key 才能继续');

    // 旧行为：human_requests question 用户卡 + run/task waiting_human
    const reqs = listByTask(CHAIN);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]?.kind).toBe('question');
    expect(reqs[0]?.prompt).toBe('需要用户提供 API key 才能继续');
    expect(getActiveRun(CHAIN)?.status).toBe('waiting_human');
    expect(getTask(CHAIN)?.status).toBe('waiting_human');

    // 统一投递（§6.3：需裁决也走统一回执——旧格式无 adjudication 结构时正文
    // 内层退化为原 body）：回执行落库 + 例外叫起；独立【需裁决】行不产生
    //（该前缀只留给历史行）
    await new Promise((r) => setTimeout(r, 20));
    expect(pm.executeTask).toHaveBeenCalledTimes(1);
    const legacyWake = pm.executeTask.mock.calls[0]![0] as TaskConfig;
    expect(legacyWake.turnKind).toBe('wake');
    // 独立【需裁决】行不存在性按行首前缀判定（AL-R4 先例：统一回执的正文
    // 内层含裁决模板标题，子串判定会误判）
    expect(
      listMessagesBySession(sessChatId).some(
        (r) => r.sender === 'system' && r.taskId === CHAIN && r.body.startsWith('【需裁决】'),
      ),
    ).toBe(false);

    // registry 语义统一（链不进 done，等待 followup 拍板复位）
    expect(dispatchRegistry.get(CHAIN)?.outcome).toBe('needs_input');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// ④ 队长拍板 followup 复位（P1 权威复位链路收 lingering run）
// ══════════════════════════════════════════════════════════════════════════

describe('followup 复位：needs_input 等待中的链被拍板接管', () => {
  it('拍板 followup → 旧 run cancelled + 新 run running + 链回 in_flight + task in_progress', async () => {
    const CHAIN = 'T-adj-followup';
    const { svc, sub } = mkRouter();
    await seedFirstDispatch(svc, CHAIN);
    await replyNeedsInput(svc, CHAIN, ADJUDICATION_BODY);
    expect(getActiveRun(CHAIN)?.status).toBe('waiting_human'); // 前置：等待裁决

    // 队长拍板 → dispatch_followup 派发（followup_round=true）
    await seedFirstDispatch(svc, CHAIN, { followupRound: true });

    // 链复用复位：in_flight 新一轮，outcome 清零，round+1
    const h = dispatchRegistry.get(CHAIN);
    expect(h?.status).toBe('in_flight');
    expect(h?.outcome).toBeUndefined();
    expect(h?.round).toBe(2);
    expect(h?.isFollowupRound).toBe(true);

    // 旧 run 终结（waiting_human → cancelled，followup 重派复位）+ 新 run 记账
    const runs = listRuns(CHAIN);
    expect(runs).toHaveLength(2);
    expect(runs[0]?.status).toBe('cancelled');
    expect(runs[0]?.rejectReason).toBe('followup 重派复位');
    expect(getActiveRun(CHAIN)?.status).toBe('running');

    // task 投影复位 + 子 agent 收到第二轮派发
    expect(getTask(CHAIN)?.status).toBe('in_progress');
    expect(sub.executeTask).toHaveBeenCalledTimes(2);
    const second = sub.executeTask.mock.calls[1]?.[0] as TaskConfig;
    expect(second.taskId).toBe(CHAIN);
    expect(second.body).toBe('实现登录模块');
  });
});
