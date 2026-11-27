// electron/tests/integration/task-reply-return-chain.test.ts
//
// Task 13 A 线：task_reply 回传全链路集成测试（2026-11-26 自主主 agent 改写）。
//
// 覆盖完整链路（全部真实组件，仅 mock LLM / 子进程壳 / process.send）：
//   PM 侧                                        SUB 侧
//   ─────────────────────────────────────────────────────────────────
//   executeDispatch（真实，§6.2 派出即返回）       runTaskChatLoop（真实）
//     → sendDispatchEvent → process.send            → LLM mock 返回文本
//       → internal-event-bridge（真实）              → dispatchContext 设置
//         → RouterService.routeEvent（真实）           → sendTaskReplyEvent
//           → routeDispatch                           → process.send
//             → subRunner.executeTask（真实）            → bridge → routeTaskReply
//               → SUB mock child 收 task-config            → 链 settle + 回执行落库
//                                                          → 投递队列（主 agent 在忙
//                                                            注入失败回落 → 叫起）
//                                                          → wakeLeader → PM child
//                                                            收 turnKind='wake' 回合
//
// 旧断言（dispatch promise resolve / notifyTaskReply 转发）随阻塞模型退役：
//   - executeDispatch 派出即返回确认 {taskId, subName}（§6.2），不再等待回执
//   - 主进程不再向主 agent runner 转发 task-reply（AL-R15 后半）——同一条回执
//     只经注入/叫起这一条通道到达主 agent
//
// 断言核心：回执 wire 形状正确（task_id / body / status / reply_to）+ 派发确认
// 立即返回 + 回执经投递队列把主 agent 叫起来（turnKind='wake' 回合到达 PM child）。

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { StreamDelta } from '../../src/main/agent/llm-provider';
import type { WorkspaceFS } from '../../src/main/files/workspace-fs';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 必须在 import runtime-entry 之前 mock llm-provider（vi.mock 会被 hoist）
vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: vi.fn(),
}));

import { createLLMProvider } from '../../src/main/agent/llm-provider';
import { runTaskChatLoop, type RuntimeContext } from '../../src/main/agent/runtime-entry';
import type { RuntimeConfig, TaskConfig } from '../../src/main/agent/runtime-config';
import { executeDispatch, handleTaskReply } from '../../src/main/agent/dispatch-wait';
import { runMigrations, getDb } from '../../src/main/storage/db';
import { addSessionMember } from '../../src/main/storage/sessions/repo';
import { AgentRunner } from '../../src/main/agent/agent-runner';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { RouterService } from '../../src/main/agent/router-service';
import {
  setBridgeRouter,
  handleChildMessage,
} from '../../src/main/agent/internal-event-bridge';
import { INTERNAL_EVENT_MSG } from '../../src/main/agent/internal-event';
import { TASK_REPLY_EVENT_TYPE } from '../../src/main/agent/dispatch';
import { buildToolRegistry } from '../../src/main/agent/tools';
import {
  __setMemoryProviderForTest,
  __resetMemoryProviderForTest,
  type MemoryProvider,
} from '../../src/main/memory';

// === MemoryProvider stub（runChatLoop 拉 conversation/task 上下文用） ===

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

// === 测试态 ===

/** process.send 捕获的内部事件（momo-internal-event 信封） */
const internalEvents: Array<{
  eventType: string;
  sessionId: string;
  sender: string;
  content: Record<string, unknown>;
}> = [];

/** mock 子进程壳：记录主进程发来的全部 IPC 消息 */
interface TestChild {
  child: ChildProcess;
  sent: Array<Record<string, unknown>>;
}

let dispatchAck: { taskId: string; subName: string } | null = null;
/** 全部派发确认（首条 = 用户回合的派发；后续 = 叫起回合触发的再派发） */
const dispatchAcks: Array<{ taskId: string; subName: string }> = [];
let dispatchError: Error | null = null;
/** 首条 dispatch 事件的 content（回执 wire 形状对账用——只记首条，叫起回合
 *  触发的二次派发不覆盖） */
let lastDispatchContent: { task_id: string } | null = null;

const TEAM_SESSION = '!team:reply-chain';

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-inst-pm',
    systemPrompt: 'You are the PM.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws-1',
    role: 'main',
    subAgents: [{ slug: 'worker', assignmentId: 'inst-sub', description: '执行者' }],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: 10,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

function makeContext(overrides: Partial<RuntimeContext> = {}): RuntimeContext {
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
    creatorUserId: '@owner:test',
    tools: [],
    systemPrompt: 'You are a helpful assistant.',
    workspaceId: 'ws-1',
    workspaceDir: '/tmp/test',
    roomId: TEAM_SESSION,
    streamSessionId: 'test-session',
    sendStreamChunk: () => {},
    toolModules: buildToolRegistry({
      wsFs: mockWsFs,
      workspaceId: 'ws-1',
      workspaceDir: '/tmp/test',
      creatorUserId: '@owner:test',
      skillRegistry: mockSkillRegistry,
      streamSessionId: 'test-session',
      roomId: TEAM_SESSION,
      sendStreamChunk: () => {},
      permissionConfig: { allowedTools: [], deniedTools: [] },
    }),
    ...overrides,
  };
}

/** 构造 mock 子进程：send() 收到 task-config 时执行测试编排逻辑 */
function mkPmChild(pmConfig: RuntimeConfig): TestChild {
  const sent: Array<Record<string, unknown>> = [];
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  const child = {
    pid: 4201,
    on: vi.fn((event: string, h: (...args: unknown[]) => void) => {
      handlers[event] = h;
    }),
    off: vi.fn(),
    connected: true,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      const m = msg as { type?: string };
      if (m.type === 'task-config') {
        // 模拟 PM runtime：LLM 选中 dispatch:worker 工具 → 真实 executeDispatch
        // （executionSessionId = TEAM_SESSION——会话边界校验按它查成员快照）。
        // 派发不等待（§6.2）：确认对象立即返回，不产生阻塞等待
        void executeDispatch('worker', '写报告', pmConfig, 'pm-stream-1', undefined, TEAM_SESSION)
          .then((r) => {
            dispatchAck = r;
            dispatchAcks.push(r);
          })
          .catch((e: unknown) => {
            dispatchError = e instanceof Error ? e : new Error(String(e));
          });
      }
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

function mkSubChild(subConfig: RuntimeConfig, subCtx: RuntimeContext): TestChild {
  const sent: Array<Record<string, unknown>> = [];
  const child = {
    pid: 4202,
    on: vi.fn(),
    off: vi.fn(),
    connected: true,
    kill: vi.fn(),
    send: vi.fn((msg: unknown): boolean => {
      sent.push(msg as Record<string, unknown>);
      const m = msg as { type?: string };
      if (m.type === 'task-config') {
        // 模拟 SUB runtime：真实 runTaskChatLoop 跑 dispatch 任务
        void runTaskChatLoop(msg as TaskConfig, subConfig, subCtx);
      }
      return true;
    }),
  } as unknown as ChildProcess;
  return { child, sent };
}

// v2.2 起 executeTask 内 resolveMaxToolCalls 会触达 DB——测试环境指向临时目录，
// 避免在默认用户目录（~/.momo-studio）创建空 state.db。未迁移空库上
// getSessionSettings 抛 no-such-table，由 executeTask 的 try/catch 回退，
// 不影响本文件的链路断言。
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-reply-chain-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
fs.mkdirSync(tmpRoot, { recursive: true });
process.env.AP_USER_DATA_DIR = tmpRoot;

// executeDispatch 会话边界校验（2026-09-07 修复）需真实 session_members 行：
// 跑 migrations + seed ws-1 / agent 链 / 会话 TEAM_SESSION（PM leader + SUB 成员）。
// TEAM_SESSION 是固定 id（裸 INSERT；insertSession 自生成 uuid 无法指定）。
runMigrations();
{
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws-1', 'T', '/tmp', '@o')`).run();
  for (const inst of ['inst-pm', 'inst-sub']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws-1', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at)
     VALUES (?, 'ws-1', '链路', 0, 'chat', NULL, ?, ?)`,
  ).run(TEAM_SESSION, Date.now(), Date.now());
  addSessionMember(TEAM_SESSION, 'inst-pm', true);
  addSessionMember(TEAM_SESSION, 'inst-sub', false);
}

describe('task_reply 回传全链路（PM dispatch 即返回 → SUB 执行 → 回执 → 叫起回合）', () => {
  let exitSpy: MockInstance<typeof process.exit>;
  const originalSend = process.send;
  let pmChildRef: TestChild | null = null;

  beforeEach(() => {
    internalEvents.length = 0;
    dispatchAck = null;
    dispatchAcks.length = 0;
    dispatchError = null;
    lastDispatchContent = null;
    pmChildRef = null;
    vi.mocked(createLLMProvider).mockReset();
    __setMemoryProviderForTest(stubMemoryProvider);

    // LLM mock：单轮纯文本回复（SUB 的最终答案）
    vi.mocked(createLLMProvider).mockReturnValue({
      chat: vi.fn(),
      chatStream: vi.fn(async function* (): AsyncGenerator<StreamDelta> {
        yield { type: 'text', content: '报告完成' };
        yield { type: 'done', finishReason: 'stop' };
      }),
    });

    // process.send：内部事件经真实 bridge 路由；callback 形式兼容 sendTaskEndAndExit
    // 哨兵置位（sendInternalEvent 仅在 MOMO_RUNTIME_CHILD=1 时发送——见 internal-event.ts）
    process.env.MOMO_RUNTIME_CHILD = '1';
    process.send = ((
      msg: unknown,
      callback?: (err: Error | null) => void,
    ): boolean => {
      const m = msg as { type?: string };
      if (m?.type === INTERNAL_EVENT_MSG) {
        internalEvents.push(msg as typeof internalEvents[number]);
        // 真实内部事件桥 → RouterService.routeEvent
        handleChildMessage(msg);
        const evt = msg as { eventType?: string; content?: { task_id?: string } };
        // 只记首条 dispatch（叫起回合的二次派发不覆盖——回执 wire 对账基准）
        if (
          evt.eventType === 'io.momo-studio.dispatch' &&
          evt.content?.task_id &&
          lastDispatchContent === null
        ) {
          lastDispatchContent = { task_id: evt.content.task_id };
        }
      }
      if (callback) callback(null);
      return true;
    }) as NonNullable<typeof process.send>;

    // mock process.exit：runTaskChatLoop 完成后会 exit(0)，不能真正退出测试进程
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    process.send = originalSend;
    delete process.env.MOMO_RUNTIME_CHILD;
    __resetMemoryProviderForTest();
    exitSpy.mockRestore();
    setBridgeRouter(null);
    // 兜底清理 pending 等待（wait_chains 类等待若悬挂，防计时器残留；
    // executeDispatch 派发不等待后通常无在册等待——miss 路径零副作用）
    if (lastDispatchContent) {
      handleTaskReply({
        task_id: lastDispatchContent.task_id,
        status: 'failed',
        body: '测试清理',
      });
    }
  });

  it('sub 完成 → task_reply 经 RouterService 落链落行 → 回执叫起主 agent（wake 回合到达）', async () => {
    // ── 组装：真实 RouterService + 真实 AgentRunner × 2（PM + SUB） ──
    const pmConfig = makeConfig();
    const subConfig = makeConfig({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      role: 'sub',
      subAgents: [],
    });

    const pmChild = mkPmChild(pmConfig);
    const subChild = mkSubChild(subConfig, makeContext({ roomId: TEAM_SESSION }));
    pmChildRef = pmChild;

    const pmRunner = new AgentRunner({
      agentAssignmentId: 'inst-pm',
      agentUserId: 'agent-inst-pm',
      workspaceId: 'ws-1',
      warmPool: new WarmPool({ spawn: vi.fn().mockResolvedValue(pmChild.child) }),
    });
    const subRunner = new AgentRunner({
      agentAssignmentId: 'inst-sub',
      agentUserId: 'agent-inst-sub',
      workspaceId: 'ws-1',
      warmPool: new WarmPool({ spawn: vi.fn().mockResolvedValue(subChild.child) }),
    });

    const routerService = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner],
        ['inst-sub', subRunner],
      ]),
      dispatcher: { tryPickup: vi.fn() } as never,
    });
    setBridgeRouter(routerService);

    // ── 触发：用户消息 → PM 开跑 ephemeral chat（真实 executeTask） ──
    await pmRunner.executeTask({
      taskId: null,
      executionSessionId: TEAM_SESSION,
      body: '帮我写报告',
      streamSessionId: 'pm-stream-1',
    });

    // ── 断言 1：SUB 发出了 task_reply 内部事件（RED：永不出现 → 超时失败） ──
    await vi.waitFor(
      () => {
        expect(
          internalEvents.some((e) => e.eventType === TASK_REPLY_EVENT_TYPE),
        ).toBe(true);
      },
      { timeout: 2000 },
    );

    // v2.9：SUB 首条回执是首拍心跳（in_progress）——终态断言按 completed 过滤
    const replyEvt = internalEvents.find(
      (e) =>
        e.eventType === TASK_REPLY_EVENT_TYPE &&
        (e.content as { status?: string }).status === 'completed',
    )!;
    expect(replyEvt).toBeDefined();
    expect(replyEvt.content.task_id).toBe(lastDispatchContent?.task_id);
    expect(replyEvt.content.status).toBe('completed');
    expect(replyEvt.content.body).toBe('报告完成');
    expect(replyEvt.content.reply_to).toBe('inst-pm');

    // ── 断言 2（§6.2 派出即返回）：dispatch 确认对象立即返回——不再等待回执。
    //    断言首条（用户回合的派发）；后续条目属叫起回合的再派发，不在本断言面 ──
    await vi.waitFor(
      () => {
        expect(dispatchAcks.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 2000 },
    );
    expect(dispatchError).toBeNull();
    expect(dispatchAcks[0]).toEqual({ taskId: lastDispatchContent!.task_id, subName: 'worker' });

    // ── 断言 3（结果必达，§6.4→§6.7）：回执经投递队列把主 agent 叫起来——
    //    PM child 收到 turnKind='wake' 的叫起回合（触发语以【子 agent 结果已返回】
    //    开头、按清单行列出链与状态；不双送回执正文） ──
    await vi.waitFor(
      () => {
        expect(
          pmChild.sent.some(
            (m) =>
              m.type === 'task-config' &&
              (m as { turnKind?: string }).turnKind === 'wake',
          ),
        ).toBe(true);
      },
      { timeout: 4000 },
    );
    const wakeCfg = pmChild.sent.find(
      (m) => m.type === 'task-config' && (m as { turnKind?: string }).turnKind === 'wake',
    ) as { body?: string };
    expect(String(wakeCfg.body).startsWith('【子 agent 结果已返回】')).toBe(true);
    expect(String(wakeCfg.body)).toContain('- ' + lastDispatchContent!.task_id + '（已完成）：报告完成');
    expect(String(wakeCfg.body)).not.toContain('--- 回执正文 ---');

    // ── 断言 4（转发退役，AL-R15 后半）：主进程不再向主 agent 转发 task-reply——
    //    同一条回执只经注入/叫起这一条通道到达主 agent ──
    expect(pmChild.sent.some((m) => m.type === 'task-reply')).toBe(false);
  });
});
