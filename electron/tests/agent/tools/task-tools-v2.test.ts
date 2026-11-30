// electron/tests/agent/tools/task-tools-v2.test.ts
//
// 任务工具 v2（任务生命周期 v2 Task 14）——agent 工具面契约锁：
//   1) request_human(question+options)：返回 {requestId,status:'waiting'} + DB 请求行
//      （taskId/runId 绑会话活动任务与活动 run）+ 任务 waiting_human
//   2) request_human 无任务会话：task_id NULL 也能建（仅会话徽标），steps 序列化
//      payloadJson={manualAction:{steps}}
//   3) submit_task：任务 submitted + run submitted + 返回 {status:'submitted',runNo}
//   4) complete_task 别名：行为与 submit_task 一致（summary 缺省 ''，同返回）
//   5) 有未决 tool_gate 时 submit_task 人话拒绝（Review Focus #2 提交闸工具面）
//   6) fail_task：任务 failed + run failed（既有语义保持，走 failRun）
//   7) 描述断言：四工具 description 关键句锁文案防回退
//   8) runId 绑定策略：活动 run 不属于本会话 → taskId 照绑、runId null（不绑 run，
//      T11 review carry——run 收尾不顶替该请求）
//   9)–11) 服务端角色闸（派发链摘出任务看板 P2）：越权调用人话拒绝、零副作用；
//      角色内调用照常；fail_task 的失败回执信号只对本回合的任务置位
//
// 隔离：每 case 独立 tmp 目录 + closeDb（task-tools.test.ts 同形态）；真实 DB，
// 只经 TaskTools.execute 工具面驱动（不 mock lifecycle 服务——工具面就是薄封装）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertTask,
  getTask,
  transitionTaskStatus,
  type TaskRow,
} from '../../../src/main/storage/tasks/repo';
import { insertSession } from '../../../src/main/storage/sessions/repo';
import {
  getActiveRun,
  listRuns,
  type TaskRunRow,
} from '../../../src/main/storage/tasks/runs-repo';
import {
  getHumanRequest,
  insertHumanRequest,
  listByTask,
} from '../../../src/main/storage/tasks/human-requests-repo';
import { startRun } from '../../../src/main/task/lifecycle-runs';
import { TaskTools } from '../../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import {
  MECHANISM_TOOL_NAMES,
  isMechanismToolCallable,
  visibleMechanismTools,
  type RuntimeRole,
} from '../../../src/main/agent/runtime-roles';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-tools-v2-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/**
 * 执行间场景的 ctx——默认带「执行者」角色：下面的 request_human / submit_task /
 * fail_task 用例都是看板任务执行者在自己任务上的调用，生产里 runtime 每回合都会把
 * role 定型后透传（ToolContext.mechanismRoles），手造 ctx 必须反映同一真相。
 * 非执行者场景（如无任务会话里的队长代问）显式传角色。
 */
function seedCtx(sessionId: string, roles: RuntimeRole[] = ['executor']): ToolContext {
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
    // 执行者身份（绑卡按「被问的任务是否自己的看板任务」判——seedRunningTask 的任务指派给它）
    agentInstanceId: 'inst-exec',
  };
}

/** 种一颗跑起来的任务（生产同构落态：assigned → in_progress + startRun 记账） */
function seedRunningTask(sessionId: string, bindRunToSession = true): { task: TaskRow; run: TaskRunRow } {
  const task = insertTask({
    workspaceId: 'ws1',
    title: '落地功能',
    creatorUserId: '@owner:home',
    assigneeAgentId: 'inst-exec', // 指派给执行者（ctx.agentInstanceId = 'inst-exec'）
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress', { executionSessionId: sessionId });
  const run = startRun(task.id, {
    trigger: 'initial',
    executionSessionId: bindRunToSession ? sessionId : null,
  });
  return { task, run };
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

describe('request_human', () => {
  const tools = new TaskTools();

  it('1) question+options：请求行落库（绑任务+run）+ 任务/run waiting_human', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间', kind: 'task_execution' }).id;
    const { task, run } = seedRunningTask(sess);

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        {
          kind: 'question',
          title: '确认方案',
          prompt: 'A 还是 B？',
          options: [
            { id: 'a', label: '方案A', description: '更快' },
            { id: 'b', label: '方案B' },
          ],
          deadlineMinutes: 30,
        },
        seedCtx(sess),
      ),
    );

    expect(out).toEqual({ requestId: expect.any(String), status: 'waiting' });
    const row = getHumanRequest(out.requestId)!;
    expect(row).not.toBeNull();
    expect(row.kind).toBe('question');
    expect(row.sessionId).toBe(sess);
    expect(row.taskId).toBe(task.id);
    expect(row.runId).toBe(run.id);
    expect(JSON.parse(row.optionsJson!)).toEqual([
      { id: 'a', label: '方案A', description: '更快' },
      { id: 'b', label: '方案B' },
    ]);
    expect(row.deadlineAt).not.toBeNull();
    expect(getTask(task.id)!.status).toBe('waiting_human');
    expect(getActiveRun(task.id)!.status).toBe('waiting_human');
  });

  it('2) 无任务会话：task_id NULL 也能建（仅会话徽标）；steps 序列化 payloadJson', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const steps = [
      { id: 's1', label: '重启依赖服务' },
      { id: 's2', label: '确认恢复' },
    ];

    // 无在跑任务的会话里调用 = 队长代问（执行者角色要求会话里有指派给本实例的在跑任务）
    const out = JSON.parse(
      await tools.execute(
        'request_human',
        {
          kind: 'manual_action',
          title: '请重启服务',
          prompt: '依赖的本地服务挂了，请手动重启后告诉我',
          steps,
        },
        seedCtx(sess, ['leader']),
      ),
    );

    expect(out).toEqual({ requestId: expect.any(String), status: 'waiting' });
    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBeNull();
    expect(row.runId).toBeNull();
    expect(JSON.parse(row.payloadJson!)).toEqual({ manualAction: { steps } });
    expect(row.timeoutPolicy).toBe('escalate');
  });

  it('8) runId 绑定策略：活动 run 不属于本会话 → taskId 照绑、runId null', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间2', kind: 'task_execution' }).id;
    // run 未携带 execution_session_id（旧链路 / 回填形态）→ 不视为本会话 run
    const { task } = seedRunningTask(sess, false);

    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '问一句', prompt: '参数用哪个？' },
        seedCtx(sess),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(task.id);
    expect(row.runId).toBeNull();
  });
});

describe('submit_task / complete_task 别名', () => {
  const tools = new TaskTools();

  it('3) submit_task：任务+run submitted + 返回 {status:"submitted",runNo}', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间3', kind: 'task_execution' }).id;
    const { task, run } = seedRunningTask(sess);

    const out = JSON.parse(
      await tools.execute(
        'submit_task',
        {
          taskId: task.id,
          summary: '登录页已实现',
          files: ['src/pages/Login.tsx'],
          artifacts: [{ label: '测试报告', value: '8/8 通过' }],
        },
        seedCtx(sess),
      ),
    );

    expect(out).toEqual({ status: 'submitted', runNo: run.runNo });
    expect(getTask(task.id)!.status).toBe('submitted');
    expect(getTask(task.id)!.submittedAt).not.toBeNull();
    const runs = listRuns(task.id);
    expect(runs[runs.length - 1]!.status).toBe('submitted');
    expect(JSON.parse(runs[runs.length - 1]!.deliverableJson!)).toEqual({
      summary: '登录页已实现',
      files: ['src/pages/Login.tsx'],
      artifacts: [{ label: '测试报告', value: '8/8 通过' }],
    });
    // 验收请求随提交生成（spec §6.5 两段式第一段）
    const acceptance = listByTask(task.id).find((r) => r.kind === 'acceptance');
    expect(acceptance).toBeDefined();
    expect(acceptance!.status).toBe('pending');
  });

  it('4) complete_task 别名：summary 缺省与 submit_task 同返回、同落态', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间4', kind: 'task_execution' }).id;
    const { task, run } = seedRunningTask(sess);

    const out = JSON.parse(
      await tools.execute('complete_task', { taskId: task.id }, seedCtx(sess)),
    );

    expect(out).toEqual({ status: 'submitted', runNo: run.runNo });
    expect(getTask(task.id)!.status).toBe('submitted');
  });

  it('5) 有未决 tool_gate 时 submit_task 返回人话错误（不落 submitted）', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间5', kind: 'task_execution' }).id;
    const { task, run } = seedRunningTask(sess);
    insertHumanRequest({
      sessionId: sess,
      taskId: task.id,
      runId: run.id,
      kind: 'tool_gate',
      title: '写授权',
      prompt: '请求写入 src/',
    });

    await expect(
      tools.execute('submit_task', { taskId: task.id, summary: '想直接交' }, seedCtx(sess)),
    ).rejects.toThrow(/未决人工请求/);
    expect(getTask(task.id)!.status).toBe('in_progress');
  });
});

describe('fail_task（v2 语义保持）', () => {
  it('6) 任务 failed + run failed + errorMessage 落账', async () => {
    const tools = new TaskTools();
    const sess = insertSession({ workspaceId: 'ws1', title: '执行间6', kind: 'task_execution' }).id;
    const { task } = seedRunningTask(sess);

    const out = JSON.parse(
      await tools.execute(
        'fail_task',
        { taskId: task.id, reason: '依赖服务持续不可用' },
        seedCtx(sess),
      ),
    );

    expect(out).toEqual({
      ok: true,
      taskId: task.id,
      status: 'failed',
      errorMessage: '依赖服务持续不可用',
    });
    expect(getTask(task.id)!.status).toBe('failed');
    expect(getTask(task.id)!.errorMessage).toBe('依赖服务持续不可用');
    expect(getActiveRun(task.id)).toBeNull();
    const runs = listRuns(task.id);
    expect(runs[runs.length - 1]!.status).toBe('failed');
  });
});

describe('7) 描述关键句锁（防文案回退）', () => {
  it('四工具 description 含回合纪律 / 提交语义关键句', () => {
    const defs = new TaskTools().getDefs();
    const desc = (name: string): string => {
      const d = defs.find((x) => x.name === name);
      if (!d) throw new Error(`工具 ${name} 不存在`);
      return d.description;
    };
    // request_human 回合纪律（Brief Step 3 锁句）
    expect(desc('request_human')).toContain('调用后立即结束本回合');
    expect(desc('request_human')).toContain('人答复后你会收到【人工答复】消息并继续');
    // submit_task 提交语义（Brief Step 3 锁句）
    expect(desc('submit_task')).toContain('提交后任务进入待验收状态');
    expect(desc('submit_task')).toContain('你没有完成权限，只有提交权限');
    // complete_task 别名声明
    expect(desc('complete_task')).toContain('已废弃别名——等价 submit_task');
    // fail_task 去向引导（角色化，评审 Minor M-2：对子 agent「改用 request_human / 告知用户取消」都不成立）
    expect(desc('fail_task')).toContain('执行看板任务时需要人帮助改用 request_human');
    expect(desc('fail_task')).toContain('子 agent 拿不定主意用 request_adjudication 呈报主 agent');
    // request_human 的绑定说明不再笼统说「自动绑定会话活动任务」（队长代问只对已停下等决定的链绑卡）
    expect(desc('request_human')).not.toContain('请求自动绑定当前会话的活动任务');
    expect(desc('request_human')).toContain('队长代问时只有被问的链已停下等决定才绑到它上面');
    // 回合收尾核对三选一已覆盖 request_human（与 turn-reconcile 文案联动）
    expect(desc('request_human')).toContain('kind: question=提问');
  });
});

// ══════════════════════════════════════════════════════════════════════════
// 9)–11) 服务端角色闸（派发链摘出任务看板 P2 Task 3）：机制工具的执行体按运行时
//     角色校验——可见面按角色过滤之外的第二层。越权调用一律抛人话、零副作用
//     （任何读库 / 落账之前）。角色来自 ToolContext.mechanismRoles（生产里由
//     runtime 每回合按角色定型后透传）。
// ══════════════════════════════════════════════════════════════════════════

/** 带角色的 ctx——角色必须是该场景的真实角色，不得塞全集迁就测试 */
function gateCtx(sessionId: string, roles: RuntimeRole[], extra: Partial<ToolContext> = {}): ToolContext {
  return { ...seedCtx(sessionId), mechanismRoles: new Set<RuntimeRole>(roles), ...extra };
}
function humanRequestCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM human_requests').get() as { n: number };
  return row.n;
}
function seedExecSession(title = '执行间-角色闸'): string {
  return insertSession({ workspaceId: 'ws1', title, kind: 'task_execution' }).id;
}

describe('9) 服务端角色闸：越权调用人话拒绝、零副作用', () => {
  const tools = new TaskTools();
  const SUBMIT_DENIED =
    'submit_task 仅在执行看板任务时可用——当前回合不需要提交：做完即结束回合，你的最后一条回复就是交回的结果';
  const HUMAN_DENIED =
    'dispatch 子任务不可直连用户提问——请改用 request_adjudication 把问题呈报队长裁决';
  const ADJ_DENIED =
    'request_adjudication 仅在 dispatch 子任务中可用（当前无队长裁决通道）。需要直接询问用户请改用 request_human';
  const FAIL_DENIED = 'fail_task 仅在执行任务时可用（看板任务或被派发的子任务）';
  const QUESTION = { kind: 'question', title: '问一句', prompt: '？' } as const;

  it('子 agent 调 submit_task：人话拒绝，任务与 run 原样', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('submit_task', { taskId: task.id, summary: '想直接交' }, gateCtx(sess, ['sub_agent'])),
    ).rejects.toThrow(SUBMIT_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
    expect(getActiveRun(task.id)!.status).toBe('running');
  });

  it('子 agent 调 complete_task（废弃别名）：同样拒绝', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('complete_task', { taskId: task.id }, gateCtx(sess, ['sub_agent'])),
    ).rejects.toThrow(SUBMIT_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
  });

  it('无角色（普通聊天）调 submit_task：拒绝', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('submit_task', { taskId: task.id, summary: 'x' }, gateCtx(sess, [])),
    ).rejects.toThrow(SUBMIT_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
  });

  it('队长调 submit_task：拒绝——队长不执行任务', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('submit_task', { taskId: task.id, summary: 'x' }, gateCtx(sess, ['leader'])),
    ).rejects.toThrow(SUBMIT_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
  });

  it('无角色（普通聊天）调 request_human：拒绝并指引「直接在回复里问用户」（评审 Minor M-1），不产生人工请求', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '单聊', kind: 'chat' }).id;
    await expect(
      tools.execute('request_human', { ...QUESTION }, gateCtx(sess, [])),
    ).rejects.toThrow(
      'request_human 仅在执行看板任务、或作为队长代问时可用——当前是普通对话，请直接在回复里向用户提问',
    );
    expect(humanRequestCount()).toBe(0);
  });

  it('无角色（普通聊天）调 fail_task：拒绝，任务原样', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('fail_task', { taskId: task.id, reason: 'r' }, gateCtx(sess, [])),
    ).rejects.toThrow(FAIL_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
    expect(getActiveRun(task.id)!.status).toBe('running');
  });

  it('执行者调 request_adjudication：拒绝，裁决信号不触发（闸先于 signalAdjudication 检查）', async () => {
    const sess = seedExecSession();
    const signalAdjudication = vi.fn();
    await expect(
      tools.execute(
        'request_adjudication',
        { title: '需裁决', prompt: 'A 还是 B' },
        gateCtx(sess, ['executor'], { signalAdjudication }),
      ),
    ).rejects.toThrow(ADJ_DENIED);
    expect(signalAdjudication).not.toHaveBeenCalled();
  });

  it('子 agent 在裁决通道已关闭的回合（无 signalAdjudication）调 request_adjudication：人话说明通道已关', async () => {
    const sess = seedExecSession();
    await expect(
      tools.execute('request_adjudication', { title: '需裁决', prompt: 'A 还是 B' }, gateCtx(sess, ['sub_agent'])),
    ).rejects.toThrow(
      '裁决通道已关闭：本链已向队长回报过失败（配额续跑轮不受理裁决）——请直接完成任务，或用 fail_task 说明无法完成的原因',
    );
  });

  it('子 agent 同时带执行者角色时调 request_human：仍拒绝（子 agent 不直连用户）', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    await expect(
      tools.execute('request_human', { ...QUESTION }, gateCtx(sess, ['sub_agent', 'executor'], { taskId: task.id })),
    ).rejects.toThrow(HUMAN_DENIED);
    expect(getTask(task.id)!.status).toBe('in_progress');
    expect(humanRequestCount()).toBe(0);
  });
});

describe('10) 角色内的调用照常（既有行为不变）', () => {
  const tools = new TaskTools();
  const QUESTION = { kind: 'question', title: '确认方案', prompt: 'A 还是 B？' } as const;

  it('执行者调 submit_task：照常提交', async () => {
    const sess = seedExecSession();
    const { task, run } = seedRunningTask(sess);
    const out = JSON.parse(
      await tools.execute('submit_task', { taskId: task.id, summary: '已实现' }, gateCtx(sess, ['executor'])),
    );
    expect(out).toEqual({ status: 'submitted', runNo: run.runNo });
    expect(getTask(task.id)!.status).toBe('submitted');
  });

  it('执行者调 request_human：照常建请求并转等待', async () => {
    const sess = seedExecSession();
    const { task, run } = seedRunningTask(sess);
    const out = JSON.parse(await tools.execute('request_human', { ...QUESTION }, gateCtx(sess, ['executor'])));
    const row = getHumanRequest(out.requestId)!;
    expect(row.taskId).toBe(task.id);
    expect(row.runId).toBe(run.id);
    expect(getTask(task.id)!.status).toBe('waiting_human');
  });

  it('执行者调 fail_task：照常落失败', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    const out = JSON.parse(
      await tools.execute('fail_task', { taskId: task.id, reason: 'r' }, gateCtx(sess, ['executor'])),
    );
    expect(out).toMatchObject({ ok: true, status: 'failed' });
    expect(getTask(task.id)!.status).toBe('failed');
  });

  it('队长调 request_human：照常（无任务会话，落会话级）', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '多成员会话', kind: 'chat' }).id;
    const out = JSON.parse(await tools.execute('request_human', { ...QUESTION }, gateCtx(sess, ['leader'])));
    const row = getHumanRequest(out.requestId)!;
    expect(out.status).toBe('waiting');
    expect(row.taskId).toBeNull();
  });

  it('子 agent 调 request_adjudication：照常呈报队长（信号带载荷）', async () => {
    const sess = seedExecSession();
    const signalAdjudication = vi.fn();
    const out = JSON.parse(
      await tools.execute(
        'request_adjudication',
        { title: '需裁决', prompt: 'A 还是 B' },
        gateCtx(sess, ['sub_agent'], { signalAdjudication }),
      ),
    );
    expect(out.status).toBe('round_end_adjudication');
    expect(signalAdjudication).toHaveBeenCalledTimes(1);
    expect(signalAdjudication).toHaveBeenCalledWith({ title: '需裁决', prompt: 'A 还是 B' });
  });

  it('子 agent 调 fail_task：照常落失败', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    const out = JSON.parse(
      await tools.execute('fail_task', { taskId: task.id, reason: 'r' }, gateCtx(sess, ['sub_agent'])),
    );
    expect(out).toMatchObject({ ok: true, status: 'failed' });
    expect(getTask(task.id)!.status).toBe('failed');
  });
});

describe('11) fail_task 的失败回执信号只对本回合的任务置位（设计附录 D 的 T3-R2）', () => {
  const tools = new TaskTools();

  it('对另一条活动任务调 fail_task：那条任务落 failed，本回合的失败信号不置位', async () => {
    const sess = seedExecSession();
    const own = seedRunningTask(sess).task;
    const other = seedRunningTask(sess).task;
    const signalTaskFailure = vi.fn();
    await tools.execute(
      'fail_task',
      { taskId: other.id, reason: 'r' },
      gateCtx(sess, ['sub_agent'], { taskId: own.id, signalTaskFailure }),
    );
    expect(getTask(other.id)!.status).toBe('failed');
    expect(getTask(own.id)!.status).toBe('in_progress');
    expect(signalTaskFailure).not.toHaveBeenCalled();
  });

  it('对本回合的任务调 fail_task：信号置位一次', async () => {
    const sess = seedExecSession();
    const own = seedRunningTask(sess).task;
    const signalTaskFailure = vi.fn();
    await tools.execute(
      'fail_task',
      { taskId: own.id, reason: 'r' },
      gateCtx(sess, ['sub_agent'], { taskId: own.id, signalTaskFailure }),
    );
    expect(getTask(own.id)!.status).toBe('failed');
    expect(signalTaskFailure).toHaveBeenCalledTimes(1);
  });

  it('ctx 未带 taskId：落账照常，信号不置位', async () => {
    const sess = seedExecSession();
    const { task } = seedRunningTask(sess);
    const signalTaskFailure = vi.fn();
    await tools.execute('fail_task', { taskId: task.id, reason: 'r' }, gateCtx(sess, ['sub_agent'], { signalTaskFailure }));
    expect(getTask(task.id)!.status).toBe('failed');
    expect(signalTaskFailure).not.toHaveBeenCalled();
  });
});

describe('12) 可见面与角色闸同源（评审 Minor M-5：可见即可调、不可见即拒）', () => {
  const subsets: RuntimeRole[][] = [
    [],
    ['leader'],
    ['sub_agent'],
    ['executor'],
    ['leader', 'sub_agent'],
    ['leader', 'executor'],
    ['sub_agent', 'executor'],
    ['leader', 'sub_agent', 'executor'],
  ];

  it.each(subsets.map((r) => [r] as const))('角色 %j：闸的放行判定 = 可见机制工具（complete_task 为废弃别名，执行者可调但不可见）', (roles) => {
    const set = new Set(roles);
    const visible = visibleMechanismTools(set, { adjudicationClosed: false });
    for (const name of MECHANISM_TOOL_NAMES) {
      const callable = isMechanismToolCallable(name, set);
      if (name === 'complete_task') {
        expect(callable).toBe(set.has('executor'));
        continue;
      }
      expect(visible.includes(name), `${name} 可见`).toBe(callable);
    }
    // 抽样核对真实闸：角色为空时任何机制工具都拒；子 agent + 执行者时 request_human 拒
    expect(isMechanismToolCallable('submit_task', new Set())).toBe(false);
    expect(isMechanismToolCallable('request_human', new Set(['sub_agent', 'executor']))).toBe(false);
    expect(isMechanismToolCallable('request_adjudication', new Set(['sub_agent', 'executor']))).toBe(true);
  });
});

// ── 问题卡单选 / 多选 / 自由作答（2026-11-30）────────────────────────────────
//
// 多选标记随 payloadJson.question.multiSelect 落库（零迁移；hub payload 自由形状
// 自然透传远端镜像卡）。三处交叉校验保证畸形调用零副作用：必须 question、必须有
// options、必须是布尔值。
describe('request_human：multiSelect（问题卡多选）', () => {
  const tools = new TaskTools();

  it('multiSelect=true → payloadJson.question.multiSelect，options 原样', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const options = [
      { id: 'lint', label: '静态检查' },
      { id: 'e2e', label: '端到端' },
    ];
    const out = JSON.parse(
      await tools.execute(
        'request_human',
        { kind: 'question', title: '跑哪些检查', prompt: '可多选', options, multiSelect: true },
        seedCtx(sess, ['leader']),
      ),
    );

    const row = getHumanRequest(out.requestId)!;
    expect(JSON.parse(row.payloadJson!)).toEqual({ question: { multiSelect: true } });
    expect(JSON.parse(row.optionsJson!)).toEqual(options);
  });

  it('未声明 multiSelect → payloadJson 无 question 键（存量单选语义）', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const out = JSON.parse(
      await tools.execute(
        'request_human',
        {
          kind: 'question',
          title: '选一个',
          prompt: '单选',
          options: [{ id: 'a', label: 'A' }],
        },
        seedCtx(sess, ['leader']),
      ),
    );
    expect(getHumanRequest(out.requestId)!.payloadJson).toBeNull();
  });

  it('multiSelect 但没有 options → 人话报错、零写入', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const before = humanRequestCount();
    await expect(
      tools.execute(
        'request_human',
        { kind: 'question', title: 't', prompt: 'p', multiSelect: true },
        seedCtx(sess, ['leader']),
      ),
    ).rejects.toThrow(/multiSelect/);
    expect(humanRequestCount()).toBe(before);
  });

  it('multiSelect 用于 manual_action → 报错、零写入', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const before = humanRequestCount();
    await expect(
      tools.execute(
        'request_human',
        {
          kind: 'manual_action',
          title: 't',
          prompt: 'p',
          steps: [{ id: 's1', label: '做点什么' }],
          multiSelect: true,
        },
        seedCtx(sess, ['leader']),
      ),
    ).rejects.toThrow(/multiSelect/);
    expect(humanRequestCount()).toBe(before);
  });

  it('multiSelect 非布尔 → 报错、零写入', async () => {
    const sess = insertSession({ workspaceId: 'ws1', title: '快速会话', kind: 'chat' }).id;
    const before = humanRequestCount();
    await expect(
      tools.execute(
        'request_human',
        {
          kind: 'question',
          title: 't',
          prompt: 'p',
          options: [{ id: 'a', label: 'A' }],
          multiSelect: 'yes',
        },
        seedCtx(sess, ['leader']),
      ),
    ).rejects.toThrow(/multiSelect/);
    expect(humanRequestCount()).toBe(before);
  });
});
