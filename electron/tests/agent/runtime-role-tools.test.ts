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
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { LLMMessage } from '../../src/main/agent/llm-provider';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertTask, transitionTaskStatus } from '../../src/main/storage/tasks/repo';
import { startRun, enterWaitingHuman, submitRun } from '../../src/main/task/lifecycle-runs';
import { hasActiveBoardTask, MECHANISM_TOOL_NAMES } from '../../src/main/agent/runtime-roles';
import { getSessionDispatchScope } from '../../src/main/agent/dispatch-wait';
import {
  buildRuntimeContext,
  runChatLoop,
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

/** 种一颗跑起来的看板任务（生产同构落态：assigned → in_progress + startRun 记账） */
function seedRunningBoardTask(sessionId: string): string {
  const task = insertTask({
    workspaceId: 'ws-role',
    title: '看板任务',
    creatorUserId: '@owner:local',
    origin: 'user',
  });
  transitionTaskStatus(task.id, 'assigned');
  transitionTaskStatus(task.id, 'in_progress', { executionSessionId: sessionId });
  startRun(task.id, { trigger: 'initial', executionSessionId: sessionId });
  return task.id;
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
    // 前置：执行者探针为真（任务 in_progress + run running）
    expect(hasActiveBoardTask(soloSess)).toBe(true);

    const config = makeConfig();
    await runChatLoop(soloSess, '开工', config, await makeContext(config));

    const names = chatStreamToolNames()[0]!;
    expect(names).toContain('submit_task');
    expect(names).toContain('fail_task');
    expect(names).toContain('request_human');
    expect(names).not.toContain('request_adjudication');
    expect(names).not.toContain('complete_task');
    expect(taskId).toBeTruthy();
  });

  it('执行者的人工答复后回合与被叫起回合：工具集与开场回合相同', async () => {
    const taskId = seedRunningBoardTask(soloSess);
    const config = makeConfig();
    const ctx = await makeContext(config);
    await runChatLoop(soloSess, '开场', config, ctx);
    const kickoffNames = chatStreamToolNames()[0]!;

    // 人工答复后：run 转 waiting_human（等人语义），回合不带 hostTaskId / taskId
    enterWaitingHuman(taskId);
    expect(hasActiveBoardTask(soloSess)).toBe(true); // waiting_human 仍算在跑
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
    expect(hasActiveBoardTask(soloSess)).toBe(false);

    await runChatLoop(soloSess, '交回后闲聊', config, ctx);
    const names = chatStreamToolNames()[0]!;
    for (const t of MECHANISM_TOOL_NAMES) {
      expect(names, `不应含 ${t}`).not.toContain(t);
    }
  });

  it('单成员会话的普通聊天：五个机制工具一个都没有', async () => {
    // 前置：无在跑任务（非执行者）且非 leader 域（编排 / 派发工具同样不注入）
    expect(hasActiveBoardTask(soloSess)).toBe(false);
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
  });

  it('队长 + 执行者（多成员会话里执行看板任务）：两套并集', async () => {
    // 队长会话自己挂着一条在跑的看板任务（origin=user，非派发链）
    seedRunningBoardTask(leaderSess);
    const config = makeLeaderConfig();
    // 前置：两角色判定同时为真
    expect(hasActiveBoardTask(leaderSess)).toBe(true);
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
});
