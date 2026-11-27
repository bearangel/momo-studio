// electron/tests/agent/runtime-orchestration-tools.test.ts
//
// 编排工具面 + 注入 + 路由回归锁（设计 2026-11-24 §6.1/§6.9）：
// 后台派发族（dispatch_bg / dispatch_gather / dispatch_status / dispatch_cancel）
// 已退役，队长工具面只保留 dispatch_followup 与 wait_chains。
//
// 驱动方式（momo-test-rules 保真度）：
//   - dispatch-wait 只在「执行体边界」替换为 spy（executeFollowup）
//     ——执行体自身行为已由 dispatch-followup.test.ts / dispatch-wait.test.ts 用真实
//     实现锁定；本文件锁「接线」：工具名 → 执行体 + 实参形态。
//     getSessionDispatchScope 等其余导出保持真实实现（importOriginal 展开）。
//   - 注入面经真实 runChatLoop 驱动（mock 只落 LLM 边界 + process.send 拦截，
//     同 dispatch-parallel.test.ts 形态；会话边界走真实 DB seed）。
//
// 核心断言：
//   1. 注入面：leader 会话 LLM 首轮可见 2 个静态编排工具（dispatch_followup /
//      wait_chains）；单成员会话（非 leader 域）零注入
//   2. 路由透传：dispatch_followup → executeFollowup（派发不等待——第 6 参
//      subStream 缺省自生成、第 7 参 abort 保留位置，工具结果为确认文案）
//   3. 白名单同步：带 allowedTools 的 leader 可调编排工具（不被 permission 拒绝）
//   4. 提示词教学段：退役回归锁由 prompt-hints-dispatch.test.ts 独立锁定

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import type { LLMMessage, StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';

// 必须在 import runtime-entry 之前 mock（vi.mock 会被 hoist）。
// llm-provider：chatStream 预置轮次（与 dispatch-parallel.test.ts 同款）。
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

// dispatch-wait：执行体边界 spy（真实语义已在专项测试文件锁定，见文件头注释）。
// 追问确认文案直接引用导出的 followupAckText——不留第二份手抄来源（Task 8 评审
// 延后项：文案漂移时 spy 与真实实现同进退，不会出现「mock 说 A 生产说 B」）。
vi.mock('../../src/main/agent/dispatch-wait', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/dispatch-wait')>();
  return {
    ...actual,
    executeFollowup: vi.fn(
      async () => actual.followupAckText('T-1'),
    ),
  };
});

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import {
  doExecuteTool,
  runChatLoop,
  type RuntimeContext,
} from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';
import {
  executeFollowup,
  dispatchAckText,
  followupAckText,
  WAIT_CHAINS_LIMIT,
} from '../../src/main/agent/dispatch-wait';
import { getOrchestrationToolDefs } from '../../src/main/agent/builtin-tools';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === 公共构造（与 dispatch-parallel.test.ts 同款形态） ===

/** MemoryProvider stub：空对话 + 无 task（不落库） */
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

const sentChunks: unknown[] = [];

/** 构造 LLMToolCall */
function call(name: string, args: Record<string, unknown>): {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
} {
  return { id: 'call-x', name, arguments: args };
}

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-bot',
    agentUserId: '@bot:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws-1',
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

/** 多成员会话 leader + 两个子 agent（researcher / writer）——编排工具注入前提 */
function makeMainConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return makeConfig({
    isLeader: true,
    subAgents: [
      { slug: 'researcher', assignmentId: 'inst-researcher', name: '研究员', description: '查资料、读文档' },
      { slug: 'writer', assignmentId: 'inst-writer', description: '撰稿人' },
    ],
    ...overrides,
  });
}

/** doExecuteTool 路由测试用 ctx */
function makeRoutingCtx(abortSignal?: AbortSignal): RuntimeContext {
  const mockWsFs = {} as unknown as WorkspaceFS; // 编排分支不触文件系统
  return {
    wsFs: mockWsFs,
    skillRegistry: { list: () => [] } as unknown as RuntimeContext['skillRegistry'],
    tools: [],
    systemPrompt: '',
    workspaceId: 'ws-1',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: 'sess-exec',
    streamSessionId: 'ss-pm',
    sendStreamChunk: () => {},
    toolModules: [],
    ...(abortSignal ? { abortSignal } : {}),
  };
}

/** runChatLoop 测试用 ctx（与 dispatch-parallel.test.ts makeContext 同款） */
function makeLoopContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
  const mockWsFs = {
    readFile: vi.fn().mockResolvedValue(Buffer.from('mock file content')),
    writeFile: vi.fn().mockResolvedValue(undefined),
    listDir: vi.fn().mockResolvedValue([]),
    assertInWorkspace: (p: string) => path.resolve('/tmp/test', p),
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
    workspaceId: 'ws-1',
    workspaceDir: '/tmp/test',
    creatorUserId: '@owner:test',
    roomId: '!room:localhost',
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws-1',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: '!room:localhost',
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [] as string[], deniedTools: [] as string[] },
    }),
    ...overrides,
  };
}

/** mock chatStream——每次调用返回下一个预置 delta 序列 */
function mockProviderMultiRound(rounds: StreamDelta[][]): void {
  let callIndex = 0;
  vi.mocked(createLLMProvider).mockReturnValue({
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
      const deltas = rounds[callIndex] ?? rounds[rounds.length - 1]!;
      callIndex++;
      for (const d of deltas) yield d;
    }),
  });
}

/** 读取 chatStream 各轮调用参数（messages / tools） */
function chatStreamCalls(): Array<{ messages: LLMMessage[]; tools?: unknown }> {
  const provider = vi.mocked(createLLMProvider).mock.results[0]!.value as {
    chatStream: ReturnType<typeof vi.fn>;
  };
  return provider.chatStream.mock.calls.map((c) => ({
    messages: c[0] as LLMMessage[],
    tools: c[1] as unknown,
  }));
}

function clearExecutorMocks(): void {
  vi.mocked(executeFollowup).mockClear();
}

// === 派发确认文案逐字锁（设计 2026-11-26 §6.2——前序评审延后项补锁） ===

describe('派发确认文案逐字锁（设计 2026-11-26 §6.2）', () => {
  it('dispatchAckText 逐字等于 §6.2 固定文案', () => {
    expect(dispatchAckText('t-1', 'ui')).toBe(
      '已派出：t-1（ui）。结果回来后系统会自动通知你，你不必在这里等。该子 agent 提交后需要你验收（accept_task / reject_task）。',
    );
  });

  it('followupAckText 逐字等于 §6.2 追问句', () => {
    expect(followupAckText('t-1')).toBe('已发出追问：t-1。回复到达后系统会自动通知你。');
  });
});

// === Part 1：doExecuteTool 编排工具路由（执行体接线 + 实参形态） ===

describe('doExecuteTool 编排工具路由', () => {
  beforeEach(() => {
    sentChunks.length = 0;
    clearExecutorMocks();
  });

  it('dispatch_followup → executeFollowup(taskId, question, config, executionSessionId, pmStreamSessionId, undefined, abortSignal) 返回确认文案', async () => {
    const config = makeMainConfig();
    const ac = new AbortController();
    const out = await doExecuteTool(
      call('dispatch_followup', { taskId: 'T-1', question: '展开结论' }),
      makeRoutingCtx(ac.signal),
      config,
      undefined,
      'ss-pm',
      'sess-exec',
    );
    // 派发不等待（2026-11-26 §6.2）：工具结果即追问确认文案（回复不占用本回合）
    expect(out).toContain('已发出追问：T-1');
    expect(executeFollowup).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeFollowup).mock.calls[0]!.slice(0, 5)).toEqual([
      'T-1',
      '展开结论',
      config,
      'sess-exec',
      'ss-pm',
    ]);
    // 第 6 参 subStreamSessionId 缺省 undefined（执行体自生成——每轮新 chip 查找键）；
    // 第 7 参 abort 信号级联（停止按钮传导进等待，与 dispatch: 同款）
    expect(vi.mocked(executeFollowup).mock.calls[0]![5]).toBeUndefined();
    expect(vi.mocked(executeFollowup).mock.calls[0]![6]).toBe(ac.signal);
  });

  // === 错误路径（momo-test-rules：错误路径与空输入专项） ===

  it('dispatch_followup 缺 taskId → 明确报错', async () => {
    await expect(
      doExecuteTool(
        call('dispatch_followup', { question: 'q' }),
        makeRoutingCtx(),
        makeMainConfig(),
      ),
    ).rejects.toThrow('taskId');
    expect(executeFollowup).not.toHaveBeenCalled();
  });
});

// === Part 2：工具面 defs（纯函数单元） ===

describe('getOrchestrationToolDefs 工具面（设计 2026-11-24 §6.1）', () => {
  const subs = [
    { slug: 'researcher', assignmentId: 'inst-r', name: '研究员', description: '查资料、读文档' },
    { slug: 'writer', assignmentId: 'inst-w', description: '撰稿人' },
  ];

  it('编排工具只剩 dispatch_followup 与 wait_chains', () => {
    const names = getOrchestrationToolDefs(subs).map((d) => d.name).sort();
    expect(names).toEqual(['dispatch_followup', 'wait_chains']);
  });

  it('schema 形状：followup {taskId, question} 必填 / wait_chains {taskIds} 必填', () => {
    const byName = new Map(getOrchestrationToolDefs(subs).map((d) => [d.name, d]));
    const fu = byName.get('dispatch_followup')!;
    const fuSchema = fu.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(fuSchema.properties).sort()).toEqual(['question', 'taskId']);
    expect(fuSchema.required).toEqual(['taskId', 'question']);

    const wait = byName.get('wait_chains')!;
    const waitSchema = wait.inputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(Object.keys(waitSchema.properties)).toEqual(['taskIds']);
    expect(waitSchema.required).toEqual(['taskIds']);
  });

  it('L19：wait_chains 的 taskIds 参数说明逐字（模型可见文本——三要点钉死）', () => {
    // taskIds 的 description 是模型可见文本（inputSchema 进 LLM 工具定义）：
    // 取值来源（被中断等待回填的 pendingChains / 叫起正文「仍在执行」清单）
    // 与上限（最多 8 条）此前没有锁——文案漂移（如上限改动不同步教学、来源
    // 描述失实）即静默进模型上下文。变异改 builtin-tools.ts 该 description
    // → 本条红。
    const byName = new Map(getOrchestrationToolDefs(subs).map((d) => [d.name, d]));
    const waitSchema = byName.get('wait_chains')!.inputSchema as {
      properties: Record<string, { description?: string }>;
    };
    expect(waitSchema.properties.taskIds?.description).toBe(
      '要等待的任务链 taskId 列表（取自被中断等待回填的 pendingChains，或叫起正文里「仍在执行」列出的链，最多 8 条）',
    );
    // 修复环 1：文案里的上限绑到实现来源（WAIT_CHAINS_LIMIT）——上限常量
    // 改动而文案不同步时，逐字锁照绿、本条红（「最多 8 条」漂成「最多 10 条」）
    expect(waitSchema.properties.taskIds?.description).toContain(
      `最多 ${WAIT_CHAINS_LIMIT} 条`,
    );
  });

  it('描述采用不等待口径（followup 立即返回 / wait_chains 可选阻塞，无回合结束守卫）', () => {
    const text = getOrchestrationToolDefs(subs)
      .map((d) => d.description)
      .join('\n');
    expect(text).toContain('对已有链追问、下达裁决或返工要求');
    expect(text).toContain('发出后立即返回');
    expect(text).toContain('回复到达后系统会自动通知你');
    expect(text).toContain('可选。在本次回复里阻塞等待指定链的结果');
    expect(text).toContain('已出结果的链立即返回');
    // 旧阻塞口径与已退役的守卫说法不再出现
    expect(text).not.toContain('挂起');
    expect(text).not.toContain('回合结束守卫');
    // 后台派发族已退役——描述不含任何 bg/gather 教学
    expect(text).not.toContain('dispatch_bg');
    expect(text).not.toContain('gather');
  });
});

// === Part 3：runChatLoop 注入面（真实会话边界 DB seed） ===

describe('runChatLoop 注入面', () => {
  const originalSend = process.send;
  /** seed 会话的真实 id（runChatLoop 以它为 roomId = executionSessionId） */
  let leaderSessId = '';
  let soloSessId = '';

  beforeEach(() => {
    sentChunks.length = 0;
    clearExecutorMocks();
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);
    // 会话边界判定（getSessionDispatchScope）需真实 session_members 行：
    // seed ws + agent 链 + leader 双成员会话 + 单成员会话（非 leader 域）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-orch-tools-'));
    process.env.AP_USER_DATA_DIR = tmp;
    runMigrations();
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
    ).run();
    for (const inst of ['inst-bot', 'inst-researcher', 'inst-writer']) {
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
    const leader = insertSession({ workspaceId: 'ws', title: 'orch-leader' });
    addSessionMember(leader.id, 'inst-bot', true);
    addSessionMember(leader.id, 'inst-researcher', false);
    addSessionMember(leader.id, 'inst-writer', false);
    leaderSessId = leader.id;
    const solo = insertSession({ workspaceId: 'ws', title: 'orch-solo' });
    addSessionMember(solo.id, 'inst-bot', true);
    soloSessId = solo.id;

    process.send = ((msg: unknown): boolean => {
      sentChunks.push(msg);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    __resetMemoryProviderForTest();
    closeDb();
    fs.rmSync(process.env.AP_USER_DATA_DIR ?? '', { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('leader 会话 → LLM 首轮可见 2 个编排工具（dispatch_followup + wait_chains）+ system prompt 含工作方式', async () => {
    mockProviderMultiRound([[{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]]);
    await runChatLoop(leaderSessId, '查', makeMainConfig(), makeLoopContext());

    const names = (chatStreamCalls()[0]!.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('dispatch_followup');
    expect(names).toContain('wait_chains');
    // 后台派发族已退役——不再注入
    expect(names.some((n) => n.startsWith('dispatch_bg:'))).toBe(false);
    expect(names).not.toContain('dispatch_gather');
    expect(names).not.toContain('dispatch_status');
    expect(names).not.toContain('dispatch_cancel');
    // 既有 dispatch:<slug> 同门注入不受影响
    expect(names).toContain('dispatch:researcher');
    expect(names).toContain('dispatch:writer');
    // system prompt 教学段（staticSystem 含 dispatchHint——§6.10 不等待口径）
    const sys = chatStreamCalls()[0]!.messages[0]!.content;
    expect(sys).toContain('工作方式');
  });

  it('单成员会话（非 leader 域）→ 编排工具零注入', async () => {
    mockProviderMultiRound([[{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]]);
    await runChatLoop(soloSessId, '查', makeMainConfig(), makeLoopContext());

    const names = (chatStreamCalls()[0]!.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names.some((n) => n.startsWith('dispatch:'))).toBe(false);
    expect(names).not.toContain('dispatch_followup');
    expect(names).not.toContain('wait_chains');
  });

  it('subAgents∩会话成员=空（sessionSubs=[]）→ 编排工具零注入 + 教学段不出现（注入门统一 length 判定，T7 Minor）', async () => {
    // 场景：多成员会话且自己是 leader，但 subAgents 快照成员无一在会话内——
    // getSessionDispatchScope 走 filter 空交集返回 [] 而非 null。
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES ('inst-outsider', 'inst-outsider', 'inst-outsider', '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES ('inst-outsider', 'ws', 'inst-outsider', 'agent-inst-outsider')`,
    ).run();
    const disjoint = insertSession({ workspaceId: 'ws', title: 'orch-disjoint' });
    addSessionMember(disjoint.id, 'inst-bot', true);
    addSessionMember(disjoint.id, 'inst-outsider', false);

    mockProviderMultiRound([[{ type: 'text', content: 'ok' }, { type: 'done', finishReason: 'stop' }]]);
    await runChatLoop(disjoint.id, '查', makeMainConfig(), makeLoopContext());

    const first = chatStreamCalls()[0]!;
    const names = (first.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names.some((n) => n.startsWith('dispatch:'))).toBe(false);
    expect(names).not.toContain('dispatch_followup');
    expect(names).not.toContain('wait_chains');
    // 门一致性另一半：isLeader=false → dispatchHint 空串（system 无教学段）
    expect(first.messages[0]!.content).not.toContain('工作方式');
  });

  it('allowedTools 白名单同步——带白名单的 leader 可调编排工具（不被 permission 拒绝）', async () => {
    const cF = { id: 'cF', name: 'dispatch_followup', arguments: { taskId: 'T-1', question: 'q' } };
    mockProviderMultiRound([
      [
        { type: 'tool_use', toolCall: cF },
        { type: 'done', finishReason: 'tool_use' },
      ],
      [{ type: 'text', content: '完成' }, { type: 'done', finishReason: 'stop' }],
    ]);
    await runChatLoop(
      leaderSessId,
      '追问',
      makeMainConfig({ allowedTools: ['read_file'] }),
      makeLoopContext(),
    );

    // 未同步白名单时 assertToolAllowed 会先抛「不在允许列表中」，执行体零调用
    expect(executeFollowup).toHaveBeenCalledTimes(1);
    expect(vi.mocked(executeFollowup).mock.calls[0]![0]).toBe('T-1');
  });

  it('dispatch: 派发分支确认文案（真实 doExecuteTool + executeDispatch）：name 优先、缺 name 回落 slug、任务号 = 派发事件 task_id', async () => {
    // researcher 带 name『研究员』、writer 不带 name——同一配置锁两分支。
    // 真实链路：doExecuteTool → executeDispatch → dispatchOnce →
    // buildDispatchMessage（taskId 单点生成）→ 内部事件桥（process.send 拦截）
    const cR = { id: 'cR', name: 'dispatch:researcher', arguments: { task: '调研' } };
    const cW = { id: 'cW', name: 'dispatch:writer', arguments: { task: '撰稿' } };
    const ackR = await doExecuteTool(
      cR,
      makeLoopContext(),
      makeMainConfig(),
      undefined,
      undefined,
      leaderSessId,
    );
    const ackW = await doExecuteTool(
      cW,
      makeLoopContext(),
      makeMainConfig(),
      undefined,
      undefined,
      leaderSessId,
    );
    // 从拦截的内部事件取真实派发的 task_id（与确认文案同源比对）
    const dispatchEvents = sentChunks.filter(
      (c) =>
        (c as { type?: string }).type === 'momo-internal-event' &&
        (c as { eventType?: string }).eventType === 'io.momo-studio.dispatch',
    ) as Array<{ content?: { task_id?: string; dispatch_to?: string } }>;
    const taskIdOf = (to: string): string | undefined =>
      dispatchEvents.find((e) => e.content?.dispatch_to === to)?.content?.task_id;
    const rId = taskIdOf('inst-researcher');
    const wId = taskIdOf('inst-writer');
    expect(rId).toBeDefined();
    expect(wId).toBeDefined();
    // name 优先：researcher 带 name『研究员』；返回值逐字等于 dispatchAckText
    expect(ackR).toBe(dispatchAckText(rId!, '研究员'));
    // 缺 name 回落 slug：writer 无 name 字段
    expect(ackW).toBe(dispatchAckText(wId!, 'writer'));
  });
});
