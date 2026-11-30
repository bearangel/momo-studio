// electron/tests/agent/runtime-role-tools.test.ts
//
// 派发链摘出任务看板 P2 Task 2（设计 docs/specs/2026-11-29-dispatch-chain-off-task-board-design.md
// §5.3 / D2）——协作机制工具「注入即授权、可见面逐轮按角色」回归锁：
//   - 启动白名单恒含五个机制工具（spawn-helpers 恒注入——白名单断言见
//     spawn-helpers-platform.test.ts / spawn-helpers-tools.test.ts）
//   - 启动可见面（buildRuntimeContext 的 ctx.tools）整体剔除机制工具
//   - 每轮可见面（runChatLoop 的 chatTools）按当时角色追加：角色 = Task 1 的
//     resolveRuntimeRoles（队长 / 子 agent / 执行者，可叠加）
//
// 驱动方式（momo-test-rules 保真度，同 adjudication-tool.test.ts 形态）：
//   - 真实 runChatLoop（回合级用例不走手写中间数据）+ mock LLM（进程 / 网络边界）
//   - 真实 buildRuntimeContext（启动可见面走生产链路：白名单过滤 + 机制剔除）
//   - 真实 buildToolRegistry（机制工具 defs 取自模块 getDefs()——不经 mock）
//   - 真实 DB（会话成员 / 任务 / run 种子走生产 repo + lifecycle-runs）
//   - chatStream 各轮收到的 tools 参数按名字集合断言
//
// 角色判定前置直接断言 Task 1 接口（hasActiveBoardTask / getSessionDispatchScope），
// 每条用例先锁前置状态再跑回合。
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import * as tasksRepo from '../../src/main/storage/tasks/repo';
import { getActiveRun } from '../../src/main/storage/tasks/runs-repo';
import { startRun, enterWaitingHuman, submitRun } from '../../src/main/task/lifecycle-runs';
import {
  hasActiveBoardTask,
  MECHANISM_TOOL_NAMES,
  subAgentRoundHint,
} from '../../src/main/agent/runtime-roles';
import { getSessionDispatchScope } from '../../src/main/agent/dispatch-wait';
import { TaskTools } from '../../src/main/agent/tools/task-tools';
import {
  buildRuntimeContext,
  runChatLoop,
  runTaskChatLoop,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';

// === 公共构造（adjudication-tool.test.ts / runtime-orchestration-tools.test.ts 同款形态） ===

const stubMemoryProvider: MemoryProvider = {
  getTaskContext: async () => null,
  getConversationContext: async () => ({ messages: [] }),
  getAgentContext: async () => ({ preferences: [], learnedPatterns: [] }),
  getUserContext: async () => ({ preferences: [] }),
  getWorkspaceContext: async () => null,
  getPinnedContext: async () => ({ hint: '', truncatedCount: 0, pinnedIds: [] }),
  searchMemories: async () => {
    throw new Error('测试 stub 不落库');
  },
  saveMemory: async () => {
    throw new Error('测试 stub 不落库');
  },
  deleteMemory: async () => {
    throw new Error('测试 stub 不落库');
  },
};

const tmpRoot = path.join(os.tmpdir(), `ap-role-tools-${Date.now()}-${process.pid}`);

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-solo',
    agentUserId: '@agent:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws-role',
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

/** 队长 config：多成员会话 + 两个子 agent（researcher / writer）命中会话成员 */
function makeLeaderConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({
    agentAssignmentId: 'inst-solo',
    isLeader: true,
    subAgents: [
      {
        slug: 'researcher',
        assignmentId: 'inst-researcher',
        name: '研究员',
        description: '查资料、读文档',
      },
      { slug: 'writer', assignmentId: 'inst-writer', description: '撰稿人' },
    ],
    ...overrides,
  });
}

/** 启动上下文走真实 buildRuntimeContext（生产链路：白名单过滤 + 机制剔除定型） */
async function makeContext(config: RuntimeConfig): Promise<RuntimeContext> {
  const ctx = await buildRuntimeContext(config);
  // runChatLoop 内部为每回合重挂 abortSignal（ctx 变体语义），启动面无需预设
  return ctx;
}

/** 种 workspace 行（buildRuntimeContext 读 owner_id） */
function seedWorkspace(): void {
  getDb()
    .prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws-role', 'T', '/tmp', '@owner:local')`,
    )
    .run();
}

/** 种 agent_definitions + workspace_agent_members（session_members 的 FK 前置） */
function seedAgentInstances(): void {
  const db = getDb();
  for (const inst of ['inst-solo', 'inst-researcher', 'inst-writer']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws-role', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
}

/** 种一颗跑起来的看板任务（生产同构落态：assigned → in_progress + startRun 记账）。
 * 指派人缺省 inst-solo（生产形态：任务指派给执行会话里的本 agent——startTask
 * 新房路径 assignee 即成员并标 leader）；团队目标形态传 assigneeAgentId: null。 */
function seedRunningBoardTask(
  sessionId: string,
  opts: { assigneeAgentId?: string | null } = {},
): string {
  const task = insertTask({
    workspaceId: 'ws-role',
    title: '看板任务',
    creatorUserId: '@owner:local',
    origin: 'user',
    assigneeAgentId: opts.assigneeAgentId === undefined ? 'inst-solo' : opts.assigneeAgentId,
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress', { executionSessionId: sessionId });
  startRun(task.id, { trigger: 'initial', executionSessionId: sessionId });
  return task.id;
}

/** 读取 chatStream 各次调用收到的系统提示（messages[0].content） */
function chatStreamSystemPrompts(): string[] {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map((c) =>
    String((c[0] as Array<{ role: string; content: string }>)[0]?.content),
  );
}

/** 读取 chatStream 各轮调用收到的 tools 参数（按名字投影） */
function chatStreamToolNames(): string[][] {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map(
    (c) => ((c[1] ?? []) as Array<{ name: string }>).map((t) => t.name),
  );
}

describe('协作机制工具每轮可见面（P2 §5.3 / D2）', () => {
  const originalSend = process.send;
  let soloSess = '';
  let leaderSess = '';

  beforeEach(() => {
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    seedWorkspace();
    seedAgentInstances();
    // 单成员会话（非 leader 域）：solo 只有自己的 agent
    const solo = insertSession({ workspaceId: 'ws-role', title: '单成员' });
    addSessionMember(solo.id, 'inst-solo', true);
    soloSess = solo.id;
    // 多成员 leader 会话：inst-solo 是 leader + 两个子 agent
    const leader = insertSession({ workspaceId: 'ws-role', title: '队长会话' });
    addSessionMember(leader.id, 'inst-solo', true);
    addSessionMember(leader.id, 'inst-researcher', false);
    addSessionMember(leader.id, 'inst-writer', false);
    leaderSess = leader.id;

    // mock LLM：单轮纯文本收尾（本文件只看 tools 参数，不看回执语义）
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        yield { type: 'text', content: 'ok' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    // 进程边界：chunk 上行走测试收集器（MOMO_RUNTIME_CHILD 哨兵由 vitest config 置位）
    process.send = ((): boolean => true) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('子 agent 回合：见 request_adjudication / fail_task，不见 submit_task / request_human', async () => {
    // 前置：会话无在跑看板任务——sub_agent 角色只来自 dispatchContext
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(false);
    const config = makeConfig({ chainTaskId: 'T-chain-1' });
    await runChatLoop(soloSess, '子任务正文', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    expect(names).toContain('request_adjudication');
    expect(names).toContain('fail_task');
    expect(names).not.toContain('submit_task');
    expect(names).not.toContain('request_human');
    // 废弃别名对任何角色都不可见
    expect(names).not.toContain('complete_task');
  });

  it('执行者回合（看板任务开场）：见 submit_task / fail_task / request_human，不见 request_adjudication', async () => {
    const taskId = seedRunningBoardTask(soloSess);
    // 前置：执行者探针为真（任务指派给本实例 + in_progress + run running）
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(true);

    // 生产 kickoff 同构：router-service 把来源任务织入 hostTaskId（taskId 通道保持 null）
    const config = makeConfig({ hostTaskId: taskId });
    await runChatLoop(soloSess, '开工', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    expect(names).toContain('submit_task');
    expect(names).toContain('fail_task');
    expect(names).toContain('request_human');
    expect(names).not.toContain('request_adjudication');
    expect(names).not.toContain('complete_task');
  });

  it('执行者的人工答复后回合与被叫起回合：工具集与开场回合相同', async () => {
    const taskId = seedRunningBoardTask(soloSess);
    const config = makeConfig();
    const ctx = await makeContext(config);
    await runChatLoop(soloSess, '开场', config, ctx);
    const kickoffNames = chatStreamToolNames()[0]!;

    // 人工答复后：run 转 waiting_human（等人语义），回合不带 hostTaskId / taskId
    enterWaitingHuman(taskId);
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(true); // waiting_human 仍算在跑
    await runChatLoop(soloSess, '答复后继续', config, ctx);
    const afterAnswerNames = chatStreamToolNames()[1]!;
    expect(afterAnswerNames.sort()).toEqual([...kickoffNames].sort());

    // 被叫起回合（turnKind='wake'）：同一工具面（历史重建差异不影响可见面）
    await runChatLoop(
      soloSess,
      '叫起续跑',
      config,
      ctx,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'wake',
    );
    const wakeNames = chatStreamToolNames()[2]!;
    expect(wakeNames.sort()).toEqual([...kickoffNames].sort());
    // 且仍是执行者三件套（不是子 agent 的裁决面）
    expect(wakeNames).toContain('submit_task');
    expect(wakeNames).not.toContain('request_adjudication');
  });

  it('看板任务提交后同一会话的普通回合：不再有提交 / 提问工具', async () => {
    const taskId = seedRunningBoardTask(soloSess);
    const config = makeConfig();
    const ctx = await makeContext(config);

    // 看板任务两段式验收：submitRun 后 run → submitted（submitted 不算在跑——
    // runtime-roles.ts 的口径：交回待验收的会话不再有提交 / 提问工具）
    await submitRun(taskId, { summary: '已交付' });
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(false);

    await runChatLoop(soloSess, '交回后闲聊', config, ctx);
    const names = chatStreamToolNames()[0]!;
    for (const t of MECHANISM_TOOL_NAMES) {
      expect(names, `不应含 ${t}`).not.toContain(t);
    }
  });

  it('单成员会话的普通聊天：五个机制工具一个都没有', async () => {
    // 前置：无在跑任务（非执行者）且非 leader 域（编排 / 派发工具同样不注入）
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(false);
    expect(getSessionDispatchScope(soloSess, makeConfig())).toBeNull();

    const config = makeConfig();
    await runChatLoop(soloSess, '普通聊天', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    for (const t of MECHANISM_TOOL_NAMES) {
      expect(names, `不应含 ${t}`).not.toContain(t);
    }
    // 启动可见面剔除生效的对照：非机制工具照常可见
    expect(names).toContain('read_file');
  });

  it('队长会话：见 dispatch:* / dispatch_followup / wait_chains / request_human', async () => {
    const config = makeLeaderConfig();
    // 前置：会话边界判定非空（leader + 成员命中）
    const scope = getSessionDispatchScope(leaderSess, config);
    expect(scope?.map((s) => s.assignmentId)).toEqual(['inst-researcher', 'inst-writer']);

    await runChatLoop(leaderSess, '推进', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    expect(names).toContain('dispatch:researcher');
    expect(names).toContain('dispatch_followup');
    expect(names).toContain('wait_chains');
    expect(names).toContain('request_human'); // leader 唯一机制工具
    expect(names).not.toContain('submit_task');
    expect(names).not.toContain('fail_task');
    expect(names).not.toContain('request_adjudication');
    // 废弃别名对任何角色都不可见
    expect(names).not.toContain('complete_task');
  });

  it('deniedTools 含机制工具 → 该角色可见面不含它（禁用面照旧）', async () => {
    const taskId = seedRunningBoardTask(soloSess);
    // 前置：执行者探针为真——可见面缺 request_human 只能来自 deniedTools，不是没角色
    expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(true);

    const config = makeConfig({ deniedTools: ['request_human'], hostTaskId: taskId });
    await runChatLoop(soloSess, '执行但禁用了提问', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    // 其余机制工具照常按角色可见（白名单不再适用——注入即授权）
    expect(names).toContain('submit_task');
    expect(names).toContain('fail_task');
    // denied 的机制工具恢复隐藏（评审 Minor 2 / P2-R10：改前它们是被隐藏的）
    expect(names).not.toContain('request_human');
  });

  it('队长 + 执行者（多成员会话里执行看板任务）：两套并集', async () => {
    // 队长会话自己挂着一条在跑的看板任务（origin=user，非派发链）——
    // 夹具：任务指派给队长实例（执行者=队长，P2-R6 执行者级判据）
    seedRunningBoardTask(leaderSess);
    const config = makeLeaderConfig();
    // 前置：两角色判定同时为真（指派人匹配 + 会话边界命中）
    expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-solo' })).toBe(true);
    expect(getSessionDispatchScope(leaderSess, config)).not.toBeNull();

    await runChatLoop(leaderSess, '边带队边干活', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    // leader 套：派发 + 编排
    expect(names).toContain('dispatch:researcher');
    expect(names).toContain('dispatch_followup');
    expect(names).toContain('wait_chains');
    // executor 套（并集后 fail_task 与 leader 的 request_human 共存）
    expect(names).toContain('submit_task');
    expect(names).toContain('fail_task');
    expect(names).toContain('request_human');
    // 子 agent 裁决工具不属于这两角色
    expect(names).not.toContain('request_adjudication');
    expect(names).not.toContain('complete_task');
  });

  it('团队执行会话里被派出的成员 → 只有子 agent 一套（含 request_adjudication / fail_task，不含 submit_task / request_human）', async () => {
    // 团队目标形态（设计 §5.4 表第 168 行直接落地）：任务行无指派人，执行会话 =
    // 团队快照（队长 inst-solo + 成员）；成员研究员被队长派出跑链（带 dispatchContext）
    seedRunningBoardTask(leaderSess, { assigneeAgentId: null });
    // 前置：任务确实在跑（队长视角探针为真），但研究员既非指派人也非队长——执行者探针 false
    expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-solo' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-researcher' })).toBe(false);
    const config = makeConfig({ agentAssignmentId: 'inst-researcher', chainTaskId: 'T-chain-team-1' });
    expect(getSessionDispatchScope(leaderSess, config)).toBeNull(); // 研究员非队长——无派发面

    await runChatLoop(leaderSess, '队长派我查资料', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    // 子 agent 一套
    expect(names).toContain('request_adjudication');
    expect(names).toContain('fail_task');
    // 执行者套与废弃别名都不可见——「会话里挂着团队任务」不再把被派出的成员判成执行者
    expect(names).not.toContain('submit_task');
    expect(names).not.toContain('request_human');
    expect(names).not.toContain('complete_task');
    // 队长的派发工具同样不注入
    expect(names).not.toContain('dispatch:researcher');
  });

  it('同会话的非指派成员单聊 → 五个机制工具都没有', async () => {
    // 会话挂着一条在跑的看板任务，但指派给队长——非指派成员普通聊天不该看到任何机制工具
    seedRunningBoardTask(leaderSess);
    // 前置对照：任务在跑且队长是执行者；writer 非指派、非队长——探针 false
    expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-solo' })).toBe(true);
    expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-writer' })).toBe(false);
    const config = makeConfig({ agentAssignmentId: 'inst-writer' });
    expect(getSessionDispatchScope(leaderSess, config)).toBeNull();

    await runChatLoop(leaderSess, '非指派成员普通聊天', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    for (const t of MECHANISM_TOOL_NAMES) {
      expect(names, `不应含 ${t}`).not.toContain(t);
    }
    // 对照：非机制工具照常可见
    expect(names).toContain('read_file');
  });

  // ═══ 对接面回归锁（评审 Important 2）═══
  // dispatchContext → chainTaskId 的织入（runTaskChatLoop）与 toolCtx.mechanismRoles
  // 的透传（doExecuteTool）必须经真实 runTaskChatLoop 锁定——本文件其余用例把
  // buildRuntimeContext 产物直接传 runChatLoop、chainTaskId 是手设的，锁不住这两处
  // 织入；若有人日后在 runChatLoop 里改成先 {...ctx} 再传工具，现有用例照绿而
  // Task 3 的服务端闸读不到角色。断言对象 = spyOn 包住真实实现后读取的
  // doExecuteTool 组装产物（ToolContext），不替换实现。
  describe('角色透传与派发上下文织入的对接面锁（经真实 runTaskChatLoop）', () => {
    let exitSpy: MockInstance<typeof process.exit>;
    let executeSpy: MockInstance<TaskTools['execute']>;

    beforeEach(() => {
      // runTaskChatLoop 错误路径会走 process.exit（正常回合不触——防御性同 adjudication 形态）
      exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      // spyOn 默认保留真实实现——只记录调用参数，机制工具照常真实执行
      executeSpy = vi.spyOn(TaskTools.prototype, 'execute');
    });

    afterEach(() => {
      exitSpy.mockRestore();
      executeSpy.mockRestore();
    });

    it('带 dispatchContext 的回合：机制工具实际收到的 ctx.mechanismRoles = 子 agent', async () => {
      // 前置：会话无在跑看板任务（sub_agent 角色只来自派发上下文，不掺执行者）
      expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(false);

      let llmRound = 0;
      vi.mocked(createLLMProvider).mockReturnValue({
        chat: vi.fn(),
        chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
          llmRound += 1;
          if (llmRound === 1) {
            yield {
              type: 'tool_use',
              toolCall: {
                id: 'call-adjud-wire',
                name: 'request_adjudication',
                arguments: { title: '接口选型裁决', prompt: '方案 A 快但有债，方案 B 稳但慢' },
              },
            };
            yield { type: 'done', finishReason: 'tool_use' };
          } else {
            yield { type: 'text', content: '已呈报队长' };
            yield { type: 'done', finishReason: 'stop' };
          }
        }),
      });

      const config = makeConfig();
      await runTaskChatLoop(
        {
          type: 'task-config',
          taskId: 'T-chain-wire-1',
          executionSessionId: soloSess,
          body: '子任务正文',
          streamSessionId: 'sub-wire-1',
          dispatchContext: { fromAssignmentId: 'inst-solo', task_id: 'T-chain-wire-1' },
        },
        config,
        await makeContext(config),
      );

      const call = executeSpy.mock.calls.find((c) => c[0] === 'request_adjudication');
      expect(call, '机制工具应经真实链路被调用').toBeDefined();
      // doExecuteTool 组装的 toolCtx——Task 3 服务端闸消费的那个对象
      expect([...(call![2].mechanismRoles ?? [])]).toEqual(['sub_agent']);
    });

    it('看板任务开场形态的回合（taskId=null + hostTaskId）：机制工具实际收到的 ctx.mechanismRoles = 执行者', async () => {
      // 夹具按执行者级新语义：任务指派给本 runtime 的实例（身份 = config.agentAssignmentId）
      const taskId = seedRunningBoardTask(soloSess);
      expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(true);

      let llmRound = 0;
      vi.mocked(createLLMProvider).mockReturnValue({
        chat: vi.fn(),
        chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
          llmRound += 1;
          if (llmRound === 1) {
            yield {
              type: 'tool_use',
              toolCall: {
                id: 'call-submit-wire',
                name: 'submit_task',
                arguments: { taskId, summary: '交付物已就绪' },
              },
            };
            yield { type: 'done', finishReason: 'tool_use' };
          } else {
            yield { type: 'text', content: '已交付' };
            yield { type: 'done', finishReason: 'stop' };
          }
        }),
      });

      const config = makeConfig();
      await runTaskChatLoop(
        {
          // TaskConfig 形态照生产 kickoff（router-service.ts:805-821）：taskId=null
          //（非 null 会触发 agent-runner 的 task-driven 生命周期语义），来源任务
          // 经 hostTaskId 织入
          type: 'task-config',
          taskId: null,
          hostTaskId: taskId,
          executionSessionId: soloSess,
          body: '开工',
          streamSessionId: 'kick-wire-1',
        },
        config,
        await makeContext(config),
      );

      const call = executeSpy.mock.calls.find((c) => c[0] === 'submit_task');
      expect(call, '机制工具应经真实链路被调用').toBeDefined();
      expect([...(call![2].mechanismRoles ?? [])]).toEqual(['executor']);
      // 工具真实执行过：执行者身份真实（指派人对上才拿得到 executor 角色），
      // 提交经真实 lifecycle 落账（run → submitted）
      expect(getActiveRun(taskId)!.status).toBe('submitted');
    });

    it('配额续跑形态的回合（dispatchContext + resume 载荷并存）：子 agent 角色不变，但裁决通道已关闭——request_adjudication 不可见', async () => {
      // 前置：会话无在跑看板任务——sub_agent 角色只来自派发上下文，不掺执行者
      expect(hasActiveBoardTask({ sessionId: soloSess, agentInstanceId: 'inst-solo' })).toBe(false);

      // 形态照配额续跑链的 cfg（resumeTask 派发上下文补齐后）：taskId 非空 +
      // dispatchContext（adjudicationClosed——配额失败当轮的 failed 回执已把链在
      // 队长侧落定，续跑轮的裁决请求无人受理）+ resume 载荷
      const config = makeConfig();
      await runTaskChatLoop(
        {
          type: 'task-config',
          taskId: 'T-chain-resume-1',
          executionSessionId: soloSess,
          body: '子任务正文（配额续跑）',
          streamSessionId: 'sub-resume-1',
          dispatchContext: {
            fromAssignmentId: 'inst-solo',
            task_id: 'T-chain-resume-1',
            adjudicationClosed: true,
          },
          resume: {
            messages: [
              { role: 'user', content: '子任务正文' },
              { role: 'assistant', content: '做到一半：资料已查完，还差整理' },
            ],
            toolCallsUsed: 2,
            steers: [],
            degenerate: false,
          },
        },
        config,
        await makeContext(config),
      );

      const names = chatStreamToolNames()[0]!;
      // 子 agent 角色不因 resume 载荷漂移：fail_task 仍在（报告失败的通道保留）
      expect(names).toContain('fail_task');
      // 裁决通道已关闭：不向模型展示 request_adjudication（可见即能用）
      expect(names).not.toContain('request_adjudication');
      expect(names).not.toContain('submit_task');
      expect(names).not.toContain('request_human');
      // 废弃别名对任何角色都不可见
      expect(names).not.toContain('complete_task');
    });

    it('派发回合的系统提示带子 agent 尾部；普通回合不带', async () => {
      // 普通回合（单成员会话）
      const config = makeConfig();
      await runChatLoop(soloSess, '普通聊天', config, await makeContext(config));
      // 派发回合
      await runTaskChatLoop(
        {
          type: 'task-config',
          taskId: 'T-chain-prompt-1',
          executionSessionId: soloSess,
          body: '子任务正文',
          streamSessionId: 'sub-prompt-1',
          dispatchContext: { fromAssignmentId: 'inst-solo', task_id: 'T-chain-prompt-1' },
        },
        config,
        await makeContext(config),
      );

      const prompts = chatStreamSystemPrompts();
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain('你正作为子 agent');
      expect(prompts[1]).toContain(subAgentRoundHint(false));
    });

    // 评审 Minor M-4：看板任务的开场回合带可信的 hostTaskId（路由层由 sourceTaskId 织入）——
    // 即使执行者探针读库失败，开场回合也必须是执行者：否则 agent 提交不了任务、行一直 in_progress
    it('开场回合带 hostTaskId：探针读库失败也仍是执行者（提交 / 失败 / 提问工具照常可见）', async () => {
      const probeSpy = vi.spyOn(tasksRepo, 'listTasks').mockImplementation(() => {
        throw new Error('读库炸了（DB 边界打桩）');
      });
      try {
        const config = makeConfig();
        await runTaskChatLoop(
          {
            type: 'task-config',
            taskId: null, // 看板任务开场回合是 ephemeral 回合（router-service 的 kickoff 形状）
            hostTaskId: 'T-board-kickoff-1',
            executionSessionId: soloSess,
            body: '任务书',
            streamSessionId: 'kickoff-1',
          },
          config,
          await makeContext(config),
        );
        const names = chatStreamToolNames()[0]!;
        expect(names).toContain('submit_task');
        expect(names).toContain('fail_task');
        expect(names).toContain('request_human');
      } finally {
        probeSpy.mockRestore();
      }
    });

    // 评审 Minor M-3：子 agent 不直连用户（P2-R12），闸对它一律拒——那就别摆出来（可见即能用）
    it('子 agent + 执行者叠加：request_human 不可见（其余两套工具照常）', async () => {
      // 前置：研究员的派发回合落在队长会话（它不是队长），而该会话里恰有一条指派给它的在跑看板任务
      seedRunningBoardTask(leaderSess, { assigneeAgentId: 'inst-researcher' });
      expect(hasActiveBoardTask({ sessionId: leaderSess, agentInstanceId: 'inst-researcher' })).toBe(true);
      expect(getSessionDispatchScope(leaderSess, makeConfig({ agentAssignmentId: 'inst-researcher' }))).toBeNull();

      const config = makeConfig({ agentAssignmentId: 'inst-researcher' });
      await runTaskChatLoop(
        {
          type: 'task-config',
          taskId: 'T-chain-dual-1',
          executionSessionId: leaderSess,
          body: '子任务正文',
          streamSessionId: 'sub-dual-1',
          dispatchContext: { fromAssignmentId: 'inst-solo', task_id: 'T-chain-dual-1' },
        },
        config,
        await makeContext(config),
      );

      const names = chatStreamToolNames()[0]!;
      // 子 agent 一套
      expect(names).toContain('request_adjudication');
      expect(names).toContain('fail_task');
      // 执行者一套里除 request_human 外照常（它确实在执行自己的看板任务）
      expect(names).toContain('submit_task');
      expect(names).not.toContain('request_human');
    });
  });
});
