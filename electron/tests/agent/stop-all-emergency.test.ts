// electron/tests/agent/stop-all-emergency.test.ts
//
// P2 停止切片 Task 3（spec 2026-11-24 §8.2 / 锁 7 §12.1.7）：stopAll 从
// 「取消链 + 中止流」扩展为六步完整急停——
//   ① clearPendingCycleInject（注入合批队列作废——先清，⑤ endCycle 回流拿空集）
//   ② dispatchRegistry.cancelBySession 循环（registry cancel + 账本投影 +
//      lane-status 推送）——既有
//   ③ runner.abortTasksBySession（executionSessionId 命中的全部活跃流，含队长
//      ephemeral 流本身）——现在每条被中止流武装 5s 强杀兜底（armForceKill 与
//      abortStream 逐字同款：到期自查活跃表幂等，未终局则合成 end(interrupted)
//      落库 + finalizeActiveTask 强制回收）
//   ④ closeSessionHumanRequests（本会话全部 pending 人工请求置 cancelled——
//      链绑 acceptance + taskId=null 队长提问〔payloadJson.cycleRef 绑周期〕
//      两形态；与本次会话无关的看板验收卡不在此 scope）
//   ⑤ endCycle(sessionId, 'user')（周期立即闭合：Task 2 语义——不聚合、不登记、
//      未收口链 verdict interrupted）
//   ⓪ receiptDelivery.clear(sessionId)——投递队列清空（pendingDeliveries 已随投递队列退役）
//
// 与裸 endCycle('user') 的区别（Task 2 实证）：stopAll 的 ③ abort 命中队长流
// 本身——回合直接中断、无收尾轮；裸 endCycle 不 abort 队长流（挂起等待由链
// abort 级联回执收敛、会产生收尾轮）。
//
// fixture 保真度（momo-test-rules，照 dispatch-cancelled-receipt）：真实 SQLite +
// 真实 RouterService / dispatchRegistry / 真实 routeEvent→routeDispatch 注册链
// （锚点落库 + 硬超时武装 + 账本投影）/ 真实 AgentRunner（真实 executeTask /
// abortStream / steer / abortTasksBySession）；mock 只落子进程壳（capture-only：
// 记录 task-config / abort / cycle-closed 下发与 message handler 注册——WarmPool
// spawn 边界）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

// mock electron：stream-relay / cycle-state 的 BrowserWindow 推送在测试环境
// 静默降级（同款模式——lane-status 断言的消费面）
const { mockSend } = vi.hoisted(() => ({
  mockSend: vi.fn<(channel: string, payload?: unknown) => void>(),
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import {
  insertMessage,
  getMessageByStreamSessionId,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import { getTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import {
  insertHumanRequest,
  getHumanRequest,
} from '../../src/main/storage/tasks/human-requests-repo';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  RouterService,
  __resetCycleInjectForTest,
  type InternalEvent,
} from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { DISPATCH_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { hasOpenCycle, cycleTaskIds } from '../../src/main/agent/cycle-state';
import { getCycleSummary } from '../../src/main/agent/cycle-summary';
import {
  listCycleEscalations,
  __resetCycleGuardForTest,
} from '../../src/main/agent/cycle-guard';
import {
  __cycleHardTimersForTest,
  __resetCycleTimersForTest,
} from '../../src/main/agent/cycle-lifecycle';
import { handleStreamChunk } from '../../src/main/agent/stream-relay';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-stop-all-emergency-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

// === 子进程壳（capture-only——WarmPool spawn 边界，interrupt-cascade 同款） ===

/** 壳观察口：主进程下发 + message handler 注册 + kill 计数 */
interface Shell {
  child: ChildProcess;
  /** child.send 收到的全部消息（task-config / abort / cycle-closed / steer …） */
  sent: Array<Record<string, unknown>>;
  /** child.on('message') 注册的 handler（executeTask 注册——测试注入子进程侧消息用） */
  handlers: Array<(msg: unknown) => void>;
  kill: ReturnType<typeof vi.fn>;
}

let shellSeq = 4300;
/** 仿真运行中语义（connected / exitCode=null——WarmPool isChildAlive 判活依据） */
function mkShell(): Shell {
  const sent: Array<Record<string, unknown>> = [];
  const handlers: Array<(msg: unknown) => void> = [];
  const kill = vi.fn();
  const child = {
    pid: ++shellSeq,
    on: vi.fn((ev: string, fn: (msg: unknown) => void) => {
      if (ev === 'message') handlers.push(fn);
    }),
    off: vi.fn(),
    connected: true,
    exitCode: null,
    kill,
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent, handlers, kill };
}

/** poolSize=0（replenish 零填充）；release 即销毁不复用——壳与流一一对应 */
function mkPool(): { pool: WarmPool; shells: Shell[] } {
  const shells: Shell[] = [];
  const pool = new WarmPool({
    poolSize: 0,
    spawn: async () => {
      const s = mkShell();
      shells.push(s);
      return s.child;
    },
  });
  return { pool, shells };
}

// === RouterService + 真实 runner 夹具 ===

let pmRig: ReturnType<typeof mkPool>;
let subRig: ReturnType<typeof mkPool>;
let pmRunner: AgentRunner;
let subRunner: AgentRunner;
let svc: RouterService;

/** 内部事件构造（真实 routeEvent 入口的 event 形状，cycle-lifecycle 同款） */
function mkEvent(type: string, content: Record<string, unknown>, sender: string): InternalEvent {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => sessChatId,
  };
}

/** 经 routeEvent 走真实 routeDispatch（真实注册链 + 锚点落库 + 硬超时武装 +
 *  账本投影 + 子 runner 真实 executeTask 活跃流） */
async function seedDispatch(service: RouterService, taskId: string): Promise<void> {
  await service.routeEvent(
    mkEvent(
      DISPATCH_EVENT_TYPE,
      {
        body: '停止场景子任务',
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: 'inst-sub',
        sub_stream_session_id: `ss-${taskId}`,
      },
      'agent-inst-pm',
    ),
    'owner',
    null,
    'inst-sub',
  );
}

/** activeTasks 的类型安全观察口（无公共访问器——直测唯一途径） */
function activeCount(runner: AgentRunner): number {
  return (runner as unknown as { activeTasks: Map<string, unknown> }).activeTasks.size;
}

beforeEach(() => {
  mockSend.mockClear();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
  });
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-sub']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  const sess = insertSession({ workspaceId: 'ws', title: 'stop-all-emergency' });
  addSessionMember(sess.id, 'inst-pm', true);
  addSessionMember(sess.id, 'inst-sub', false);
  sessChatId = sess.id;

  pmRig = mkPool();
  subRig = mkPool();
  pmRunner = new AgentRunner({
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    workspaceId: 'ws',
    warmPool: pmRig.pool,
  });
  subRunner = new AgentRunner({
    agentAssignmentId: 'inst-sub',
    agentUserId: 'agent-inst-sub',
    workspaceId: 'ws',
    warmPool: subRig.pool,
  });
  svc = new RouterService({
    runners: new Map([
      ['inst-pm', pmRunner],
      ['inst-sub', subRunner],
    ]),
  });

  __resetDispatchRegistryForTest();
  __resetCycleGuardForTest();
  __resetCycleTimersForTest();
  __resetCycleInjectForTest();
  __clearLaneForTest();
});

afterEach(async () => {
  vi.useRealTimers(); // 用例中途抛错未走 finally 时兜底复位
  svc.stop(); // 清注入合批定时器 + 硬超时看门狗（模块级防泄漏）
  pmRunner.destroy();
  subRunner.destroy();
  __setElectronApisForTest(null);
  // 等收尾链路的 fire-and-forget 异步尾巴落幕（防 straggler 懒重开已关闭 DB）
  await new Promise((resolve) => setTimeout(resolve, 50));
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ══════════════════════════════════════════════════════════════════════════
// 锁 7 主场景：六步执行序全链（①-⑧ 逐条）
// ══════════════════════════════════════════════════════════════════════════

describe('stopAll 完整急停（六步执行序，spec §8.2 / 锁 7）', () => {
  it('主场景：链全 cancelled + 流全中止（5s 强杀）+ 人工请求全关 + 周期闭合 interrupted + 注入队列清空 + 零 steer/零 kickoff + 幂等', async () => {
    vi.useFakeTimers();
    try {
      // ── 夹具：队长车道 + 队长 ephemeral 活跃流 + 2 条真实 dispatch 链（周期 #1）──
      registerLane(sessChatId, {
        taskId: null,
        streamSessionId: 'ss-lead-1',
        assignmentId: 'inst-pm',
      });
      await pmRunner.executeTask({
        taskId: null,
        executionSessionId: sessChatId,
        body: '队长回合（挂起等待链回执）',
        streamSessionId: 'ss-lead-1',
      });
      await seedDispatch(svc, 'T-stop-a');
      await seedDispatch(svc, 'T-stop-b');
      expect(cycleTaskIds(sessChatId, 1)).toEqual(['T-stop-a', 'T-stop-b']);
      expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]);

      // T-stop-b 暂停（用户权威态）：ledgerCancelDispatch 对 paused 跳过投影——
      // 其链绑 acceptance 只能由步骤④关闭（任务行保持 paused 由 verdict
      // interrupted 兜住——Task 2 实证语义）
      transitionTaskStatus('T-stop-b', 'paused');

      // streaming 态消息行（5s 强杀合成 end 的落库对象，abort-inflight 同款）
      for (const [ssi, sender] of [
        ['ss-lead-1', 'agent-inst-pm'],
        ['ss-T-stop-a', 'agent-inst-sub'],
        ['ss-T-stop-b', 'agent-inst-sub'],
      ] as const) {
        insertMessage({
          sessionId: sessChatId,
          sender,
          eventType: 'text',
          body: '',
          streamSessionId: ssi,
          status: 'streaming',
        });
      }

      // ── ④ 前置夹具：人工请求两形态 + 会话外对照 ──
      const chainAcceptance = insertHumanRequest({
        sessionId: sessChatId,
        taskId: 'T-stop-b', // 链绑验收（paused 任务名下——不经 cancelPendingByTask 路径）
        kind: 'acceptance',
        title: '交付验收',
        prompt: '验收 T-stop-b',
      });
      const leaderQuestion = insertHumanRequest({
        sessionId: sessChatId,
        taskId: null, // 队长提问形态：taskId=null，payloadJson.cycleRef 绑周期
        kind: 'question',
        title: '队长提问',
        prompt: '走哪条路线？',
        payloadJson: JSON.stringify({
          cycleRef: { cycleNo: 1, anchorRowId: hasOpenCycle(sessChatId).anchorRowId ?? 1 },
        }),
      });
      const otherSession = insertSession({ workspaceId: 'ws', title: '会话外验收卡' });
      const outOfScope = insertHumanRequest({
        sessionId: otherSession.id, // 看板验收卡：与本次会话无关——不在 scope
        taskId: null,
        kind: 'acceptance',
        title: '看板验收卡',
        prompt: '无关会话',
      });

      // ── ⑦ 前置夹具：周期中 2 条用户消息入注入合批窗口（8s 未到期） ──
      const pmSteerSpy = vi.spyOn(pmRunner, 'steer');
      const pmExecSpy = vi.spyOn(pmRunner, 'executeTask');
      const routeChatSpy = vi.spyOn(svc, 'routeUserChat');
      await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '补充一' });
      await svc.routeUserChat({ sessionId: sessChatId, assignmentId: 'inst-pm', body: '补充二' });
      const execCallsBefore = pmExecSpy.mock.calls.length;
      const routeChatCalls = routeChatSpy.mock.calls.length;

      // ── 急停（六步） ──
      // ②→③ 时序探针：在 sub runner 的 abortTasksBySession 观察点记录 registry
      // 链状态——链取消（②）必须先于流中止（③）。断言放在 stopAll 返回之后：
      // 探针内直接断言会被 ③ 的 fail-soft catch 吞掉（假绿）
      const originalAbort = subRunner.abortTasksBySession.bind(subRunner);
      const abortObservations: Array<{ tStopA: string; tStopB: string }> = [];
      const abortSpy = vi
        .spyOn(subRunner, 'abortTasksBySession')
        .mockImplementation((sessionId: string, exemptStreamIds?: Set<string>) => {
          abortObservations.push({
            tStopA: dispatchRegistry.get('T-stop-a')?.status ?? '<missing>',
            tStopB: dispatchRegistry.get('T-stop-b')?.status ?? '<missing>',
          });
          return originalAbort(sessionId, exemptStreamIds);
        });
      // spy 还原入 finally（B5）：stopAll 同步抛错时 mock 不残留到后续用例
      const r = (() => {
        try {
          return svc.stopAll(sessChatId);
        } finally {
          abortSpy.mockRestore();
        }
      })();

      // 返回形状不变：{ stoppedStreams, cancelledChains }（两 runner 各自命中）
      expect(r).toEqual({ stoppedStreams: 2, cancelledChains: 2 });

      // ②→③ 时序锁：③ 观察点上两条链已 cancelled（若六步被重排成 ③ 先于 ②，
      // 观察点记录的是取消前状态——本断言红）
      expect(abortObservations).toEqual([{ tStopA: 'cancelled', tStopB: 'cancelled' }]);

      // ③ 5s 强杀兜底：到期合成 end(interrupted) 落库 aborted + finalize 强制回收
      //    （先于 8s 注入窗口断言——两条时间轴各自锁定）
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getMessageByStreamSessionId('ss-lead-1')?.status).toBe('aborted');
      expect(getMessageByStreamSessionId('ss-T-stop-a')?.status).toBe('aborted');
      expect(getMessageByStreamSessionId('ss-T-stop-b')?.status).toBe('aborted');
      expect(activeCount(pmRunner)).toBe(0);
      expect(activeCount(subRunner)).toBe(0);
      // 强杀不把任务行落成 failed（verdict 误记 rejected 的风险面——任务行先落
      // cancelled/paused，终态/paused 检查让强杀收尾零改写）
      expect(getTask('T-stop-a')?.status).toBe('cancelled');
      expect(getTask('T-stop-b')?.status).toBe('paused');
      // 强杀收尾走 release（kill 子进程）——runner 回收可见
      for (const s of pmRig.shells) expect(s.kill).toHaveBeenCalled();

      // ①+⑦ 注入合批队列已清空：再 advance 到 8s（合批窗口满）→ 零派发零回流
      //    （fireCycleUserInject 望空——队列与定时器在 ① 已回收）
      await vi.advanceTimersByTimeAsync(3_000);
      expect(pmSteerSpy).not.toHaveBeenCalled(); // 零注入 steer + 零聚合 steer（⑥）
      expect(routeChatSpy.mock.calls.length).toBe(routeChatCalls); // 零 systemKickoff / 零回流派发（⑥）
      expect(pmExecSpy.mock.calls.length).toBe(execCallsBefore); // 零回落派发（⑦）

      // ② 链全部 cancelled：registry + 账本投影 + lane-status 推送
      expect(dispatchRegistry.get('T-stop-a')?.status).toBe('cancelled');
      expect(dispatchRegistry.get('T-stop-b')?.status).toBe('cancelled');
      expect(getTask('T-stop-a')?.status).toBe('cancelled'); // 账本投影（ledgerCancelDispatch）
      expect(getTask('T-stop-b')?.status).toBe('paused'); // paused 用户权威态不被取消覆盖
      const lanePushes = mockSend.mock.calls
        .filter(([ch]) => ch === 'session:onLaneStatus')
        .map(([, p]) => p as { taskId?: string; phase?: string });
      const lastPhase = (taskId: string): string | undefined =>
        lanePushes.filter((p) => p.taskId === taskId).pop()?.phase;
      expect(lastPhase('T-stop-a')).toBe('terminal'); // 取消终态即时推送
      expect(lastPhase('T-stop-b')).toBe('standby'); // paused → standby（真实投影口径）

      // ③ 流全部中止（abort IPC 已即时下发——队长流 + 两条子流）
      expect(
        pmRig.shells.some((s) =>
          s.sent.some((m) => m.type === 'abort' && m.streamSessionId === 'ss-lead-1'),
        ),
      ).toBe(true);
      expect(
        subRig.shells.some((s) =>
          s.sent.some((m) => m.type === 'abort' && m.streamSessionId === 'ss-T-stop-a'),
        ),
      ).toBe(true);
      expect(
        subRig.shells.some((s) =>
          s.sent.some((m) => m.type === 'abort' && m.streamSessionId === 'ss-T-stop-b'),
        ),
      ).toBe(true);

      // ④ 人工请求全数 cancelled（链绑 acceptance + taskId=null 队长提问两形态）；
      //    与本次会话无关的看板验收卡不动
      expect(getHumanRequest(chainAcceptance.id)?.status).toBe('cancelled');
      expect(getHumanRequest(leaderQuestion.id)?.status).toBe('cancelled');
      expect(getHumanRequest(outOfScope.id)?.status).toBe('pending');

      // ⑤ 锚点 closed + 看门狗解除
      expect(hasOpenCycle(sessChatId).open).toBe(false);
      expect(__cycleHardTimersForTest()).toEqual([]);

      // ⑤ 汇总卡：user_ended + 未验收链 verdict interrupted + 零问题包登记 +
      //    conclusion 文案（Task 2 语义）
      const summary = getCycleSummary(sessChatId, 1);
      expect(summary?.variant).toBe('user_ended');
      expect(summary?.verdicts).toEqual([
        { taskId: 'T-stop-a', outcome: 'interrupted', note: '已中断（用户停止）' },
        { taskId: 'T-stop-b', outcome: 'interrupted', note: '已中断（用户停止）' },
      ]);
      expect(summary?.conclusion).toContain('由用户停止');
      expect(listCycleEscalations(sessChatId, 1)).toEqual([]);

      // ⑧ 无未闭合周期 / 无活跃流 / 无在途链：二次 stopAll 幂等不抛、返回形状不变
      expect(svc.stopAll(sessChatId)).toEqual({ stoppedStreams: 0, cancelledChains: 0 });
    } finally {
      vi.useRealTimers();
    }
  }, 10_000);

  it('强杀幂等：abort 后 5s 内正常收尾 → 到期自查 no-op（零合成 end / 不二次 kill）', async () => {
    vi.useFakeTimers();
    try {
      // 队长 ephemeral 活跃流 + streaming 行（本用例无周期/无链——纯 ③ 强杀面）
      registerLane(sessChatId, {
        taskId: null,
        streamSessionId: 'ss-lead-2',
        assignmentId: 'inst-pm',
      });
      await pmRunner.executeTask({
        taskId: null,
        executionSessionId: sessChatId,
        body: '队长回合（正常收尾竞态）',
        streamSessionId: 'ss-lead-2',
      });
      insertMessage({
        sessionId: sessChatId,
        sender: 'agent-inst-pm',
        eventType: 'text',
        body: '',
        streamSessionId: 'ss-lead-2',
        status: 'streaming',
      });

      const r = svc.stopAll(sessChatId);
      expect(r).toEqual({ stoppedStreams: 1, cancelledChains: 0 });

      // abort 已即时下发（③ abortTasksBySession 命中队长流）
      const leadShell = pmRig.shells[0]!;
      expect(
        leadShell.sent.some((m) => m.type === 'abort' && m.streamSessionId === 'ss-lead-2'),
      ).toBe(true);

      // 5s 内正常收尾（竞态窗口）：子进程自发 end(stop)——先走 spawner 的 chunk
      // 落库路径（handleStreamChunk，生产 onChunk 同一消息面），再走 runner 的
      // message handler（ephemeral：end 即回收活跃表 + release）
      handleStreamChunk({ type: 'end', streamSessionId: 'ss-lead-2', finishReason: 'stop' });
      for (const h of [...leadShell.handlers]) {
        h({ type: 'end', streamSessionId: 'ss-lead-2', finishReason: 'stop' });
      }
      expect(getMessageByStreamSessionId('ss-lead-2')?.status).toBe('done');
      expect(activeCount(pmRunner)).toBe(0);
      expect(leadShell.kill).toHaveBeenCalledTimes(1); // 正常收尾自身的 release

      // 到期自查：活跃表已无记录 → no-op——零合成 end（行不被改写 aborted）、
      // 不二次 kill（armForceKill 幂等语义与 abortStream 现有 5s 兜底逐字同款）
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getMessageByStreamSessionId('ss-lead-2')?.status).toBe('done');
      expect(leadShell.kill).toHaveBeenCalledTimes(1);
      expect(activeCount(pmRunner)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fail-soft：单个 runner 的 abortTasksBySession 抛错只 warn——后续步骤照常（请求关闭/周期闭合/返回形状）', async () => {
    // 周期 + 链 + pending 请求 + 队长活跃流（经默认 svc 夹具派发）
    registerLane(sessChatId, {
      taskId: null,
      streamSessionId: 'ss-lead-3',
      assignmentId: 'inst-pm',
    });
    await pmRunner.executeTask({
      taskId: null,
      executionSessionId: sessChatId,
      body: '队长回合',
      streamSessionId: 'ss-lead-3',
    });
    await seedDispatch(svc, 'T-soft-a');
    const pending = insertHumanRequest({
      sessionId: sessChatId,
      taskId: null,
      kind: 'question',
      title: '停止前遗留提问',
      prompt: 'p',
    });

    // 第三 runner：abortTasksBySession 即抛（损坏 runner 面——③ 的 per-runner 捕获）
    const broken = {
      abortTasksBySession: () => {
        throw new Error('runner 已损坏');
      },
    } as unknown as AgentRunner;
    const svc2 = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner],
        ['inst-sub', subRunner],
        ['inst-broken', broken],
      ]),
    });

    // ③ 遇损不抛、不阻断——④⑤⑥ 照常执行
    const out = svc2.stopAll(sessChatId);
    expect(out).toEqual({ stoppedStreams: 2, cancelledChains: 1 });
    expect(dispatchRegistry.get('T-soft-a')?.status).toBe('cancelled');
    expect(getHumanRequest(pending.id)?.status).toBe('cancelled'); // ④ 照常
    expect(hasOpenCycle(sessChatId).open).toBe(false); // ⑤ 照常
    expect(getCycleSummary(sessChatId, 1)?.variant).toBe('user_ended');
  });
});

// ════════════════════════════════════════════════════════════════════════
// Task 6 / D14：会话停止是「不算例外」的止损——不投递、不补行（与三种单链
// 止损的分界线：单链止损落回执行并立即投递，见 dispatch-cancelled-receipt）
// ════════════════════════════════════════════════════════════════════════

describe('会话停止：不落回执行、不投递、不补行（D14 / 设计 §6.5）', () => {
  it('stopAll 取消在途链——零回执行、零叫起', async () => {
    // wake 回合的观察口：叫起经 PM runner.executeTask（turnKind='wake'）——
    // spy 先于 stopAll 挂上，任何意外叫起都会被抓到
    const pmExecSpy = vi.spyOn(pmRunner, 'executeTask');
    await seedDispatch(svc, 'T-stop-norc');
    // 前提自证：链确实在途（cancelBySession 的作用对象）
    expect(dispatchRegistry.get('T-stop-norc')?.status).toBe('in_flight');

    svc.stopAll(sessChatId);

    // ② 链已取消（registry 层），但 cancel 族不落回执行
    expect(dispatchRegistry.get('T-stop-norc')?.status).toBe('cancelled');
    const receipts = listMessagesBySession(sessChatId).filter(
      (r) =>
        r.taskId === 'T-stop-norc' &&
        r.sender === 'system' &&
        r.body.startsWith('【dispatch 回执自动送达】'),
    );
    expect(receipts).toHaveLength(0);
    // 不投递：零 wake 回合（停止之后主 agent 不被叫起）
    expect(pmExecSpy.mock.calls.some((c) => c[0]?.turnKind === 'wake')).toBe(false);
  });
});
