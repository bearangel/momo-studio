// electron/tests/agent/adjudication-tool.test.ts
//
// P2 调度线性化 Task 1 + Task 3（spec 2026-11-22-dispatch-scheduling §5.1/§5.2/§5.3）
// ——子 agent 侧裁决协议 + 队长代问契约锁：
//   1) request_human gating：origin='dispatch' 任务执行者调用 → 人话拒绝并
//      引导 request_adjudication（决议②：dispatch 子任务禁止直连用户提问）
//   2) request_adjudication 置位 signalAdjudication → runTaskChatLoop 回合以
//      needs_input 收尾 + task_reply body 换装 adjudication 载荷（真实走
//      runTaskChatLoop，直调范式参照 runtime-task-driven.test.ts——不经手写
//      构造的中间数据，消费的是生产链路真实产出的事件信封）
//   3) origin='user' 任务不受 gating 影响：request_human 正常创建 human_requests
//      行（看板指派任务的执行 agent 仍可直接问发起用户——spec §5.1 判定依据
//      是 origin 而非「是否子 agent」）
//   4) 队长代问 schema 透传（Task 3）：relatedTaskId 显式绑链优先于会话活动
//      任务自动绑定（task_id 列）+ runId 不绑子 agent 的 run + contextNote 落
//      payloadJson；幻觉 ID 人话拒绝；不传两字段时行为与旧版逐字节一致；
//      relatedTaskId 指向已终态的链（派发链交回即完成后代问）→ 落会话级卡，
//      答复送达主 agent（整分支评审 F-R1，用例 4d）
//   5) fail_task 的回合级回执状态锁（派发链摘出任务看板 P1 设计稿 D12，Task 3
//      评审修复）：复用本文件的 runTaskChatLoop harness——回合内调过 fail_task
//      后回执按 failed 投递（终文非空也不再错报 completed），并断言真库落账
//   6) 循环检测终止的回合级回执状态锁（设计 2026-12-09 §3.2）：同一个 harness
//      ——回合被循环检测强制终止后回执按 failed 投递（终文非空也不再错报
//      completed），正文带那句终止说明
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  insertTask,
  getTask,
  transitionTaskStatus,
  updateTask,
  type TaskRow,
} from '../../src/main/storage/tasks/repo';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getHumanRequest } from '../../src/main/storage/tasks/human-requests-repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import {
  startRun,
  completeDispatchChain,
  answerHuman,
  setHumanAnswerDelivery,
  enterWaitingHuman,
  submitRun,
} from '../../src/main/task/lifecycle-runs';
import { TaskTools } from '../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../src/main/agent/tools/types';
import type { RuntimeRole } from '../../src/main/agent/runtime-roles';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runTaskChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig, TaskConfig } from '../../src/main/agent/runtime-config';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === 工具面（gating / 不受影响）测试的 DB 种子——task-tools-v2.test.ts 同形态 ===

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-adjudication-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/**
 * 执行间场景的 ctx——默认带「执行者」角色（看板任务执行者在自己任务上的调用）。
 * 服务端角色闸（派发链摘出任务看板 P2）按 ToolContext.mechanismRoles 放行，手造 ctx
 * 必须带该场景的真实角色：子 agent 场景传 ['sub_agent']、队长代问传 ['leader']。
 */
function seedCtx(sessionId: string, taskId?: string, roles: RuntimeRole[] = ['executor']): ToolContext {
  return {
    wsFs: {} as ToolContext['wsFs'],
    workspaceId: 'ws1',
    workspaceDir: '/tmp/ws1',
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'ss-1',
    roomId: sessionId,
    sendStreamChunk: () => undefined,
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: '@owner:home',
    mechanismRoles: new Set<RuntimeRole>(roles),
    ...(taskId !== undefined ? { taskId } : {}),
  };
}

/** 种一颗跑起来的任务（生产同构落态：assigned → in_progress + startRun 记账） */
function seedRunningTask(sessionId: string, origin: 'dispatch' | 'user'): TaskRow {
  const task = insertTask({
    workspaceId: 'ws1',
    title: '子任务',
    creatorUserId: '@owner:home',
    origin,
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress', { executionSessionId: sessionId });
  startRun(task.id, { trigger: 'initial', executionSessionId: sessionId });
  return task;
}

/** 种一个 agent 实例（`session_members` 的成员 id 有外键——加会话成员前必须先有实例行） */
function seedAgentInstance(inst: string): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', NULL, 'm', 1)`,
    )
    .run(inst, inst, inst);
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws1', ?, ?)`,
    )
    .run(inst, inst, `agent-${inst}`);
}

/** 看板任务（用户任务）跑起来；assignee = null 表示团队 / 会话目标——由会话队长接待执行 */
function seedBoardTask(sessionId: string, assignee: string | null): TaskRow {
  const task = insertTask({
    workspaceId: 'ws1',
    title: '看板任务',
    creatorUserId: '@owner:home',
    assigneeAgentId: assignee,
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress', { executionSessionId: sessionId });
  startRun(task.id, { trigger: 'initial', executionSessionId: sessionId });
  return task;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp/ws1', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('request_human 的服务端角色闸（派发链摘出任务看板 P2：子 agent 拒绝 / 执行者照常）', () => {
  const tools = new TaskTools();

  it('1) 子 agent（dispatch 任务）调用 → 人话拒绝并引导 request_adjudication', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'dispatch');

    await expect(
      tools.execute(
        'request_human',
        { kind: 'question', title: '问用户', prompt: '选哪个方案？' },
        seedCtx(sess, task.id, ['sub_agent']),
      ),
    ).rejects.toThrow(/request_adjudication/);

    // 拒绝零副作用：不落 human_requests 行、任务不转 waiting_human
    expect(getTask(task.id)!.status).toBe('in_progress');
  });

  it('3) origin=user 任务执行者调用 → 正常创建 human_requests 行（不受 gating 影响）', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'user');
    updateTask(task.id, { assigneeAgentId: 'inst-exec' }); // 执行者判据：任务指派给本实例

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '确认方案', prompt: 'A 还是 B？' },
        { ...seedCtx(sess, task.id), agentInstanceId: 'inst-exec' },
      ),
    );

    expect(out).toEqual({ requestId: expect.any(String), status: 'waiting' });
    const row = getHumanRequest(out.requestId)!;
    expect(row).not.toBeNull();
    expect(row.taskId).toBe(task.id);
    expect(row.kind).toBe('question');
    expect(getTask(task.id)!.status).toBe('waiting_human');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 4) 队长代问 schema 透传（Task 3，spec §5.3）
// ══════════════════════════════════════════════════════════════════════════

describe('request_human 队长代问扩展（relatedTaskId / contextNote）', () => {
  const tools = new TaskTools();

  it('4a) relatedTaskId 指向已停下等决定（waiting_human）的链 → task_id 列绑链 + payloadJson.contextNote 落库 + runId 不绑', async () => {
    // 队长会话（无活动任务）+ 子 agent 的 dispatch 链任务（在别的会话跑着）
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const subSess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const chain = seedRunningTask(subSess, 'dispatch');
    // 链已停下等决定（裁决请求让链进入 waiting_human）——队长只对这种链绑卡；
    // 在跑的链不绑（见 4e），否则链会被「假装挂起」而子 agent 并没停
    enterWaitingHuman(chain.id);
    expect(getTask(chain.id)!.status).toBe('waiting_human');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        {
          kind: 'question',
          title: '代问：接口口径',
          prompt: '子 agent 问：旧版 token 是否继续兼容？',
          relatedTaskId: chain.id,
          contextNote: '队长加注：请结合下季度迁移计划答复',
        },
        seedCtx(leaderSess, undefined, ['leader']), // 队长无任务上下文（taskId undefined——代问天然可用）
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row).not.toBeNull();
    // 显式 relatedTaskId 指向已停下等决定的链 → 落 task_id 列（用户卡片任务 chip 的数据源）
    expect(row.taskId).toBe(chain.id);
    // runId 恒不绑——链任务的活动 run 属子 agent 执行会话，绑上会被其 run 收尾顶替
    expect(row.runId).toBeNull();
    expect(row.sessionId).toBe(leaderSess);
    // contextNote 落 payloadJson（与 manualAction.steps 键空间并列）
    expect(JSON.parse(row.payloadJson!)).toEqual({
      contextNote: '队长加注：请结合下季度迁移计划答复',
    });
  });

  it('4b) 幻觉 relatedTaskId → 人话拒绝，零副作用', async () => {
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    await expect(
      tools.execute(
        'request_human',
        { kind: 'question', title: '代问', prompt: '？', relatedTaskId: 'T-404' },
        seedCtx(leaderSess, undefined, ['leader']),
      ),
    ).rejects.toThrow(/不存在/);
  });

  it('4d) relatedTaskId 指向已交回（终态）的链 → 落会话级卡（task_id / run_id 均 NULL），答复送达主 agent', async () => {
    // 整分支评审 Important 1（F-R1）：派发链交回即完成（2026-11-29 设计）后队长
    // 仍可对这条链代问——旧实现对显式 relatedTaskId 不看终态，问题卡落在已终态
    // 的任务上，answerHuman 的 live 判定为假、答复被静默吞掉（卡片却显示已答复）。
    // 修复：终态任务不再持有问题卡——落会话级，答复因 task_id 为空而恒 live
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const subSess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const chain = seedRunningTask(subSess, 'dispatch');
    completeDispatchChain(chain.id, { summary: '已交回' }); // 生产路径：交回即完成
    expect(getTask(chain.id)!.status).toBe('completed');

    // 投递桩 = 进程边界（deliverHumanAnswer → RouterService）；落库与判定全走真实实现
    const delivered: Array<{ sessionId: string; body: string }> = [];
    setHumanAnswerDelivery((sessionId, body) => {
      delivered.push({ sessionId, body });
    });
    try {
      const out = JSON.parse(
        await tools.execute(
          'request_human',
          {
            kind: 'question',
            title: '代问：接口口径',
            prompt: '子 agent 问：旧版 token 是否继续兼容？',
            relatedTaskId: chain.id,
            contextNote: '队长加注：请结合下季度迁移计划答复',
          },
          seedCtx(leaderSess, undefined, ['leader']),
        ),
      );
      const row = getHumanRequest(out.requestId)!;
      expect(row).not.toBeNull();
      const res = answerHuman(row.id, { text: '继续兼容，下季度再迁' }, 'user:local');

      // 用户可见症状先行：答复送达主 agent（修复前 delivered 为空——答复被吞）
      expect(delivered).toEqual([
        { sessionId: leaderSess, body: expect.stringContaining('回答：继续兼容，下季度再迁') },
      ]);
      expect(res).toEqual({ disposition: 'answered' });
      expect(getHumanRequest(row.id)!.status).toBe('answered');
      // 成因：终态链不绑卡——会话级落行（修复前 task_id = chain.id）
      expect(row.taskId).toBeNull();
      expect(row.runId).toBeNull();
      expect(row.sessionId).toBe(leaderSess);
      // 终态任务不被转回等待（会话级卡不 enterWaitingHuman）
      expect(getTask(chain.id)!.status).toBe('completed');
      // contextNote 照旧落 payloadJson
      expect(JSON.parse(row.payloadJson!)).toEqual({
        contextNote: '队长加注：请结合下季度迁移计划答复',
      });
    } finally {
      setHumanAnswerDelivery(null);
    }
  });

  it('4c) 两字段缺席 → 与旧版行为一致（会话活动任务自动绑定 + payloadJson 保持旧形状）', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'user');
    updateTask(task.id, { assigneeAgentId: 'inst-exec' }); // 执行者判据：任务指派给本实例

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        {
          kind: 'manual_action',
          title: '请操作',
          prompt: '请去生产环境重启服务',
          steps: [{ id: 's1', label: '确认镜像' }],
        },
        { ...seedCtx(sess, task.id, ['executor']), agentInstanceId: 'inst-exec' }, // 执行者对自己任务提问
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(task.id); // 自动绑定不受影响
    expect(row.runId).not.toBeNull(); // 本会话活动 run 照常绑定
    // 旧形状：payloadJson 仅 manualAction（contextNote 缺席不产生空键）
    expect(JSON.parse(row.payloadJson!)).toEqual({
      manualAction: { steps: [{ id: 's1', label: '确认镜像' }] },
    });
  });

  // ── 主 agent 代问的绑卡规则（派发链摘出任务看板 P2 Task 6 / Ruling P2-R6 的收尾）──
  // 只有被问的链**已停下等决定**（waiting_human / paused）才绑卡；在跑或已终态的链落
  // 会话级。绑在跑的链会把它「假装挂起」：行转 waiting_human 而子 agent 并没停，其后
  // 的完成回执被「run 等待中」闸吞掉，用户答复后 run 翻回 running 却没有子 agent 在跑。
  it('4e) relatedTaskId 指向在跑的链 → 落会话级卡；链不被挂起，随后交回照常完成', async () => {
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const chain = seedRunningTask(leaderSess, 'dispatch'); // 派发链的执行会话就是队长的会话
    expect(getTask(chain.id)!.status).toBe('in_progress');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问：接口口径', prompt: '子 agent 问：旧版 token 是否继续兼容？', relatedTaskId: chain.id },
        seedCtx(leaderSess, undefined, ['leader']),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(row.sessionId).toBe(leaderSess);
    // 链没被挂起
    expect(getTask(chain.id)!.status).toBe('in_progress');
    expect(getActiveRun(chain.id)!.status).toBe('running');
    // 随后链交回：照常落定（修复前这里会被「run 正在等待人工答复，不能落定」拒掉）
    await submitRun(chain.id, { summary: '已交回' });
    expect(getTask(chain.id)!.status).toBe('completed');
  });

  it('4f) relatedTaskId 指向已停下等决定（waiting_human）的链（同会话）→ 绑定该链与它的活动运行', async () => {
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const chain = seedRunningTask(leaderSess, 'dispatch');
    enterWaitingHuman(chain.id);
    const run = getActiveRun(chain.id)!;
    expect(run.status).toBe('waiting_human');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问：接口口径', prompt: '？', relatedTaskId: chain.id },
        seedCtx(leaderSess, undefined, ['leader']),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    // 任务 chip 保留；被问链 = 会话最新活动任务 → 绑其活动运行（AL-R36）
    expect(row.taskId).toBe(chain.id);
    expect(row.runId).toBe(run.id);
  });

  it('4g) 不带 relatedTaskId、会话里只有在跑的派发链 → 落会话级卡（不自动绑在跑的链）', async () => {
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const chain = seedRunningTask(leaderSess, 'dispatch');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问', prompt: '？' },
        seedCtx(leaderSess, undefined, ['leader']),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(getTask(chain.id)!.status).toBe('in_progress');
  });

  it('4h) 不带 relatedTaskId、会话里的链已停下等决定 → 自动绑定它', async () => {
    const leaderSess = insertSession({ workspaceId: 'ws1', title: '队长会话' }).id;
    const chain = seedRunningTask(leaderSess, 'dispatch');
    enterWaitingHuman(chain.id);

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问', prompt: '？' },
        seedCtx(leaderSess, undefined, ['leader']),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(chain.id);
    expect(row.runId).toBe(getActiveRun(chain.id)!.id);
  });

  // ── 整分支评审 I-1：「队长 + 执行者」叠加（团队目标看板任务的预期形态——未指派 + 队长接待）
  // 与「执行者自动绑定」两种情形下，上一版规则失效：按「调用者带执行者角色」判绑卡，会让
  // 队长对在跑的链代问时把链挂起（僵尸链）；执行者的自动绑定会落到会话里更新的在跑链上。
  // 规则改为按**被问的任务**判：只有「调用者自己的看板任务」或「已停下等决定的任务」才绑卡。
  it('4i) 队长同时是执行者、不带 relatedTaskId 代问 → 绑自己的看板任务，不碰在跑的链；链随后交回照常完成', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '团队执行会话', kind: 'task_execution' }).id;
    seedAgentInstance('inst-leader');
    addSessionMember(sess, 'inst-leader', true);
    const board = seedBoardTask(sess, null); // 团队目标：无指派人，队长接待执行
    const chain = seedRunningTask(sess, 'dispatch'); // 更晚创建的在跑链
    expect(getTask(board.id)!.status).toBe('in_progress');
    expect(getTask(chain.id)!.status).toBe('in_progress');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问', prompt: '？' },
        { ...seedCtx(sess, undefined, ['leader', 'executor']), agentInstanceId: 'inst-leader' },
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(board.id);
    // 链没被挂起；生产路径交回即完成（修复前：卡绑到链、链转 waiting_human、完成回执被吞）
    expect(getTask(chain.id)!.status).toBe('in_progress');
    await completeDispatchChain(chain.id, { summary: '已交回' });
    expect(getTask(chain.id)!.status).toBe('completed');
  });

  it('4j) 队长同时是执行者、relatedTaskId 指向在跑的链 → 落会话级；链不被挂起、随后交回照常完成', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '团队执行会话', kind: 'task_execution' }).id;
    seedAgentInstance('inst-leader');
    addSessionMember(sess, 'inst-leader', true);
    seedBoardTask(sess, null);
    const chain = seedRunningTask(sess, 'dispatch');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '代问', prompt: '？', relatedTaskId: chain.id },
        { ...seedCtx(sess, undefined, ['leader', 'executor']), agentInstanceId: 'inst-leader' },
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(row.sessionId).toBe(sess);
    expect(getTask(chain.id)!.status).toBe('in_progress');
    await completeDispatchChain(chain.id, { summary: '已交回' });
    expect(getTask(chain.id)!.status).toBe('completed');
  });

  it('4k) 纯执行者（任务指派给本实例）、会话里有更新的在跑链、不带 relatedTaskId → 绑自己的看板任务，不绑链', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const board = seedBoardTask(sess, 'inst-exec');
    const chain = seedRunningTask(sess, 'dispatch');

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '确认方案', prompt: 'A 还是 B？' },
        { ...seedCtx(sess, board.id, ['executor']), agentInstanceId: 'inst-exec' },
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(board.id);
    expect(row.runId).toBe(getActiveRun(board.id)!.id);
    expect(getTask(chain.id)!.status).toBe('in_progress');
  });
});

// === runTaskChatLoop 集成（spec §5.2 回合信号 → needs_input 回执） ===
// 直调范式参照 runtime-task-driven.test.ts：mock llm-provider、process.send
// 捕获内部事件信封、真实 buildToolRegistry（工具面不经 mock）。

const sentChunks: unknown[] = [];
const sentIpc: unknown[] = [];

const stubMemoryProvider: MemoryProvider = {
  getTaskContext: async () => null,
  getConversationContext: async () => ({ messages: [] }),
  getAgentContext: async () => ({ preferences: [], learnedPatterns: [] }),
  getUserContext: async () => ({ preferences: [] }),
  getWorkspaceContext: async () => null,
  getPinnedContext: async () => ({ hint: '', truncatedCount: 0, pinnedIds: [] }),
  searchMemories: async () => { throw new Error('测试 stub 不落库'); },
  saveMemory: async () => { throw new Error('测试 stub 不落库'); },
  deleteMemory: async () => { throw new Error('测试 stub 不落库'); },
};

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-sub',
    agentUserId: '@sub:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws1',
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
    ...overrides,
  };
}

function makeContext(): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
  } as unknown as WorkspaceFS;
  const mockSkillRegistry = {
    list: () => [],
    getIndex: () => '',
  } as unknown as RuntimeContext['skillRegistry'];
  return {
    wsFs: mockWsFs,
    skillRegistry: mockSkillRegistry,
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    workspaceId: 'ws1',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:home',
    roomId: '!room:localhost',
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws1',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:home',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: '!room:localhost',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
  };
}

function makeTaskConfig(overrides: Partial<TaskConfig> = {}): TaskConfig {
  return {
    type: 'task-config',
    taskId: null,
    executionSessionId: '!room:localhost',
    body: 'hi',
    streamSessionId: 'task-session-001',
    ...overrides,
  };
}

describe('request_adjudication → runTaskChatLoop needs_input 回执（spec §5.2）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    sentIpc.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    process.send = ((
      msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      const m = msg as { type?: string };
      if (m.type && ['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end'].includes(m.type)) {
        sentChunks.push(msg);
      } else {
        sentIpc.push(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    exitSpy.mockRestore();
  });

  /** 从 sentIpc 里找 task_reply 内部事件信封（按 status 过滤——心跳是 in_progress） */
  function findReplyEvent(status?: string):
    | { eventType: string; content: Record<string, unknown> }
    | undefined {
    return sentIpc.find(
      (m) =>
        (m as { type?: string }).type === 'momo-internal-event' &&
        (m as { eventType?: string }).eventType === 'io.momo-studio.task_reply' &&
        (status === undefined ||
          (m as { content?: { status?: string } }).content?.status === status),
    ) as
      | { eventType: string; content: Record<string, unknown> }
      | undefined;
  }

  it('2) 回合内调用 request_adjudication → task_reply status=needs_input + body 携带 adjudication 载荷', async () => {
    // 两轮 LLM：第一轮产出 request_adjudication 工具调用；工具执行后第二轮收尾
    let llmRound = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        llmRound += 1;
        if (llmRound === 1) {
          yield {
            type: 'tool_use',
            toolCall: {
              id: 'call-adjud-1',
              name: 'request_adjudication',
              arguments: {
                title: '接口选型裁决',
                prompt: '方案 A 快但有技术债，方案 B 稳但多两天，请裁决',
                options: [
                  { id: 'a', label: '方案A', description: '更快' },
                  { id: 'b', label: '方案B' },
                ],
              },
            },
          };
          yield { type: 'done', finishReason: 'tool_use' };
        } else {
          yield { type: 'text', content: '已呈报队长，等待裁决' };
          yield { type: 'done', finishReason: 'stop' };
        }
      }),
    });

    await runTaskChatLoop(
      makeTaskConfig({
        taskId: 'task-adjud-1',
        streamSessionId: 'sub-sess-adjud',
        dispatchContext: { fromAssignmentId: 'inst-pm', task_id: 'task-adjud-1' },
      }),
      makeConfig(),
      makeContext(),
    );

    const evt = findReplyEvent('needs_input');
    expect(evt).toBeDefined();
    expect(evt!.eventType).toBe('io.momo-studio.task_reply');
    expect(evt!.content.task_id).toBe('task-adjud-1');
    expect(evt!.content.status).toBe('needs_input');
    expect(evt!.content.reply_to).toBe('inst-pm');
    // body 是 adjudication 载荷 JSON（不是 finalText——needs_input 场景换装）
    const body = JSON.parse(evt!.content.body as string) as {
      adjudication: { title: string; prompt: string; options: Array<{ id: string; label: string; description?: string }> };
    };
    expect(body.adjudication).toEqual({
      title: '接口选型裁决',
      prompt: '方案 A 快但有技术债，方案 B 稳但多两天，请裁决',
      options: [
        { id: 'a', label: '方案A', description: '更快' },
        { id: 'b', label: '方案B' },
      ],
    });
    // 工具真实执行过（tool_result 成功，status=round_end_adjudication）
    const toolResult = sentChunks.find(
      (c) => (c as StreamChunk).type === 'tool_result',
    ) as unknown as { toolName: string; success: boolean; result: string };
    expect(toolResult.toolName).toBe('request_adjudication');
    expect(toolResult.success).toBe(true);
    expect(JSON.parse(toolResult.result)).toEqual({
      status: 'round_end_adjudication',
      note: expect.stringContaining('队长'),
    });
  });

  it('2b) 对照组：无裁决信号时维持既有回执语义（completed + body=finalText）', async () => {
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        yield { type: 'text', content: '报告完成' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    await runTaskChatLoop(
      makeTaskConfig({
        taskId: 'task-adjud-2',
        streamSessionId: 'sub-sess-adjud-2',
        dispatchContext: { fromAssignmentId: 'inst-pm', task_id: 'task-adjud-2' },
      }),
      makeConfig(),
      makeContext(),
    );

    const evt = findReplyEvent('completed');
    expect(evt).toBeDefined();
    expect(evt!.content.status).toBe('completed');
    expect(evt!.content.body).toBe('报告完成');
  });

  it('2c) 非 dispatch 场景误用：ctx 无 signalAdjudication 回调 → 人话错误引导 request_human', async () => {
    // origin=user 任务（无 dispatchContext → runTaskChatLoop 不注入回调），直调工具面
    const sess = insertSession({ workspaceId: 'ws1', title: '用户任务执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'user');
    const tools = new TaskTools();

    await expect(
      tools.execute(
        'request_adjudication',
        { title: '问一句', prompt: '怎么选？' },
        seedCtx(sess, task.id),
      ),
    ).rejects.toThrow(/request_human/);
  });

  it('2d) 配额续跑轮（裁决通道已关闭）：幻觉调用 request_adjudication → 人话说明通道已关，回执不落 needs_input', async () => {
    // 续跑轮的 dispatchContext 由 resumeTask 补齐并带 adjudicationClosed（配额失败当轮的
    // failed 回执已把链在队长侧落定）。工具此时不可见，但模型仍可能编出来调用——
    // 执行体必须给准确的说明，且回执按终文判 completed：若落 needs_input，链会停在
    // waiting_human 而队长永远不会被叫起
    let llmRound = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        llmRound += 1;
        if (llmRound === 1) {
          yield {
            type: 'tool_use',
            toolCall: {
              id: 'call-adjud-closed',
              name: 'request_adjudication',
              arguments: { title: '选型裁决', prompt: '方案 A 还是 B' },
            },
          };
          yield { type: 'done', finishReason: 'tool_use' };
        } else {
          yield { type: 'text', content: '按方案 A 做完了' };
          yield { type: 'done', finishReason: 'stop' };
        }
      }),
    });

    await runTaskChatLoop(
      makeTaskConfig({
        taskId: 'task-adjud-resumed',
        streamSessionId: 'sub-sess-adjud-resumed',
        dispatchContext: {
          fromAssignmentId: 'inst-pm',
          task_id: 'task-adjud-resumed',
          adjudicationClosed: true,
        },
      }),
      makeConfig(),
      makeContext(),
    );

    const toolResult = sentChunks.find(
      (c) => (c as StreamChunk).type === 'tool_result',
    ) as unknown as { toolName: string; success: boolean; result: string };
    expect(toolResult.toolName).toBe('request_adjudication');
    expect(toolResult.success).toBe(false);
    expect(toolResult.result).toContain('裁决通道已关闭');
    expect(findReplyEvent('needs_input')).toBeUndefined();
    expect(findReplyEvent('completed')).toBeDefined();
  });
});

describe('fail_task 的回合级回执状态锁（设计稿 D12）', () => {
  // 与上方裁决 describe 共用模块级 harness（makeConfig / makeContext /
  // makeTaskConfig / stubMemoryProvider / sentIpc），此处只重复装 hook：
  // process.send 捕获 + 内存桩 + exit 兜底。与直调 TaskTools 的用例不同，
  // 本用例走真实 runTaskChatLoop（经 doExecuteTool 的 toolCtx 组装）——
  // 信号注入（runCtx）与传播（toolCtx）任一行被拆，回执都会错报 completed，
  // 用例即红（修复锁：先红后绿证据见 task-3 修复报告）。
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    sentIpc.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    process.send = ((
      msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      const m = msg as { type?: string };
      if (m.type && ['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end'].includes(m.type)) {
        sentChunks.push(msg);
      } else {
        sentIpc.push(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    exitSpy.mockRestore();
  });

  /** 从 sentIpc 里找 task_reply 内部事件信封（按 status 过滤——心跳是 in_progress） */
  function findReplyEvent(status?: string):
    | { eventType: string; content: Record<string, unknown> }
    | undefined {
    return sentIpc.find(
      (m) =>
        (m as { type?: string }).type === 'momo-internal-event' &&
        (m as { eventType?: string }).eventType === 'io.momo-studio.task_reply' &&
        (status === undefined ||
          (m as { content?: { status?: string } }).content?.status === status),
    ) as
      | { eventType: string; content: Record<string, unknown> }
      | undefined;
  }

  it('回合内调用 fail_task（次轮仍有终文）→ task_reply status=failed，不再错报 completed', async () => {
    // 真库 + 活动 run：fail_task 走 lifecycle failRun（run 与任务一并落 failed）
    const sess = insertSession({ workspaceId: 'ws1', title: '失败链执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'dispatch');

    // 两轮 LLM：第一轮产出 fail_task 工具调用；工具执行后第二轮产出非空终文
    // ——终文非空正是缺陷路径：修复前该形态回执错报 completed
    let llmRound = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        llmRound += 1;
        if (llmRound === 1) {
          yield {
            type: 'tool_use',
            toolCall: {
              id: 'call-fail-1',
              name: 'fail_task',
              arguments: { taskId: task.id, reason: '依赖服务持续不可用' },
            },
          };
          yield { type: 'done', finishReason: 'tool_use' };
        } else {
          yield { type: 'text', content: '已放弃改造方案，任务失败收尾' };
          yield { type: 'done', finishReason: 'stop' };
        }
      }),
    });

    await runTaskChatLoop(
      makeTaskConfig({
        taskId: task.id,
        streamSessionId: 'sub-sess-fail',
        dispatchContext: { fromAssignmentId: 'inst-pm', task_id: task.id },
      }),
      makeConfig(),
      makeContext(),
    );

    // 回执按失败投递
    const evt = findReplyEvent('failed');
    expect(evt).toBeDefined();
    expect(evt!.eventType).toBe('io.momo-studio.task_reply');
    expect(evt!.content.task_id).toBe(task.id);
    expect(evt!.content.status).toBe('failed');
    expect(evt!.content.reply_to).toBe('inst-pm');
    // 不存在 completed 回执（缺陷行为正是这一条）
    expect(findReplyEvent('completed')).toBeUndefined();
    // body 是终文原样（失败状态不换装 body；短文本不触发落盘摘要）
    expect(evt!.content.body).toBe('已放弃改造方案，任务失败收尾');
    // 工具真实执行过（tool_result 成功）+ 真库落账：任务与 run 均 failed
    const toolResult = sentChunks.find(
      (c) => (c as StreamChunk).type === 'tool_result',
    ) as unknown as { toolName: string; success: boolean };
    expect(toolResult.toolName).toBe('fail_task');
    expect(toolResult.success).toBe(true);
    expect(getTask(task.id)!.status).toBe('failed');
    expect(getTask(task.id)!.errorMessage).toBe('依赖服务持续不可用');
  });
});

describe('循环检测终止的回合级回执状态锁（设计 2026-12-09 §3.2）', () => {
  // 与上方 fail_task describe 同形态：共用模块级 harness（makeConfig /
  // makeContext / makeTaskConfig / stubMemoryProvider / sentIpc），此处重复装
  // hook。走真实 runTaskChatLoop（mock LLM）：循环检测在 runChatLoop 内终止
  // 回合并置 stats.loopTerminated，回执判定必须据此落 failed——否则被掐断的
  // 子 agent 会向队长报「已完成」。
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;

  beforeEach(() => {
    sentChunks.length = 0;
    sentIpc.length = 0;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    process.send = ((
      msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      const m = msg as { type?: string };
      if (m.type && ['start', 'thinking', 'text', 'tool_call', 'tool_result', 'end'].includes(m.type)) {
        sentChunks.push(msg);
      } else {
        sentIpc.push(msg);
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    exitSpy.mockRestore();
  });

  /** 从 sentIpc 里找 task_reply 内部事件信封（按 status 过滤——心跳是 in_progress） */
  function findReplyEvent(status?: string):
    | { eventType: string; content: Record<string, unknown> }
    | undefined {
    return sentIpc.find(
      (m) =>
        (m as { type?: string }).type === 'momo-internal-event' &&
        (m as { eventType?: string }).eventType === 'io.momo-studio.task_reply' &&
        (status === undefined ||
          (m as { content?: { status?: string } }).content?.status === status),
    ) as
      | { eventType: string; content: Record<string, unknown> }
      | undefined;
  }

  it('回合被循环检测强制终止（终文非空）→ task_reply status=failed、正文带终止说明，不再错报 completed', async () => {
    // 真库 + 活动 run：与生产派发链同形态
    const sess = insertSession({ workspaceId: 'ws1', title: '循环终止执行间', kind: 'task_execution' }).id;
    const task = seedRunningTask(sess, 'dispatch');

    // 三轮 LLM：每轮都发**完全相同**的一条无副作用工具调用（list_sessions：
    // 只读，不写库、不发 chunk），toolCall.id 每轮不同、name 与 arguments 相同
    // ——第 1、2 轮执行，第 3 轮在第 3 次执行前被循环检测强制终止。终文即那句
    // 终止说明（非空）——正是缺陷路径：此前按终文非空错报 completed。
    let llmRound = 0;
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        llmRound += 1;
        yield {
          type: 'tool_use',
          toolCall: {
            id: `call-loop-${llmRound}`,
            name: 'list_sessions',
            arguments: {},
          },
        };
        yield { type: 'done', finishReason: 'tool_use' };
      }),
    });

    await runTaskChatLoop(
      makeTaskConfig({
        taskId: task.id,
        streamSessionId: 'sub-sess-loop-guard',
        dispatchContext: { fromAssignmentId: 'inst-pm', task_id: task.id },
      }),
      makeConfig(),
      makeContext(),
    );

    // 回合确实被循环检测终止（前置条件——防用例在别处失败时误判）
    const endChunk = sentChunks.find((c) => (c as StreamChunk).type === 'end') as unknown as {
      finishReason: string;
      error?: string;
    };
    expect(endChunk.finishReason).toBe('error');
    expect(endChunk.error).toContain('回合已强制终止（防循环保护）');

    // 前两轮的 list_sessions 真实执行成功（恰两条、success=true）——证明终止发生在
    // 第 3 次执行之前，被终止前的两轮不是空转（回合级回执锁的前提事实）
    const listSessionResults = sentChunks.filter(
      (c) =>
        (c as StreamChunk).type === 'tool_result' &&
        (c as { toolName?: string }).toolName === 'list_sessions',
    ) as Array<{ success?: boolean }>;
    expect(listSessionResults).toHaveLength(2);
    for (const r of listSessionResults) {
      expect(r.success).toBe(true);
    }

    // 回执按失败投递
    const evt = findReplyEvent('failed');
    expect(evt).toBeDefined();
    expect(evt!.eventType).toBe('io.momo-studio.task_reply');
    expect(evt!.content.task_id).toBe(task.id);
    expect(evt!.content.status).toBe('failed');
    expect(evt!.content.reply_to).toBe('inst-pm');
    // 正文带那句终止说明（三个出口共用同一句文案）
    expect(evt!.content.body as string).toContain('回合已强制终止（防循环保护）');
    // 不再错报 completed（缺陷行为正是这一条）
    expect(findReplyEvent('completed')).toBeUndefined();
  });
});
