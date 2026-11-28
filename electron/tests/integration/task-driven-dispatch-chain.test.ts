// electron/tests/integration/task-driven-dispatch-chain.test.ts
//
// I4 修复：验证 task-driven 模式的完整 dispatch 链路。
//
// 与 task-driven-e2e.test.ts 的区别：
//   e2e 测试验证的是"数据层"（INSERT message + append chunk → 聚合正确性）。
//   本测试验证的是"dispatch 链路"：
//     Matrix event → RouterService.routeEvent → AgentRunner.executeTask 被调用
//
// 覆盖核心链路（2026-11-26 自主主 agent 改写：task-reply 转发通道已退役——
// 主进程不再向主 agent runner 转发 task-reply（AL-R15 后半），回执统一走
// deliverReceipt：链落定 + 回执行即时落库（D11）+ 投递队列；本文件锁定：
//   1. m.room.message + directTargetAssignmentId → routeUserChat → executeTask
//   2. m.room.message + directTargetAssignmentId=null → 不派发（验证 guard）
//   3. dispatch event → routeDispatch → executeTask（含 dispatchContext）
//   4. task_reply 终态 → 链 settle + 回执行落库；notifyTaskReply 零调用（退役锁）
//   5. task_reply 心跳 → registry.heartbeat 续命；progress_pct 不再透传（转发面退役）
//   6. task_reply 旧格式（无 reply_to）→ 链目标子 agent 本人回执照常消费（B2 按
//      sender 反查，不按 reply_to）；同样零转发
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import { RouterService } from '../../src/main/agent/router-service';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { hasReceiptRow } from '../../src/main/storage/messages/repo';

// R2（安全复审）fail-closed 身份校验 fixture：dispatch 事件 sender '@pm:home'
// 反查 inst-pm === dispatch_from；会话 '!room:home' 真实存在于 workspace ws。
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-td-dispatch-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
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
    ).run(inst, inst, inst === 'inst-pm' ? '@pm:home' : '@sub:home');
  }
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, settings_json, created_at, updated_at)
     VALUES ('!room:home', 'ws', 'T', 0, 'chat', NULL, ?, ?)`,
  ).run(Date.now(), Date.now());
  __resetDispatchRegistryForTest();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function mkMockEvent(
  type: string,
  content: Record<string, unknown>,
  sender = '@user:home',
  roomId = '!room:home',
) {
  return {
    getType: () => type,
    getContent: () => content,
    getSender: () => sender,
    getRoomId: () => roomId,
    getId: () => `$evt-${Math.random()}:home`,
    getTs: () => Date.now(),
    isRedacted: () => false,
  } as never;
}

describe('task-driven dispatch chain（Matrix event → RouterService → AgentRunner）', () => {
  it('m.room.message + directTarget → executeTask 被调用（C1 核心链路）', async () => {
    const mockRunner = {
      executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-1' }),
      notifyTaskReply: vi.fn(),
    };
    const runners = new Map<string, AgentRunner>([['inst-pm', mockRunner as unknown as AgentRunner]]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent('m.room.message', { body: '你好，帮我做事' }),
      '@user:home',
      '!room:home',
      'inst-pm',
    );

    expect(mockRunner.executeTask).toHaveBeenCalledTimes(1);
    expect(mockRunner.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: null,
        body: '你好，帮我做事',
        executionSessionId: '!room:home',
      }),
    );
  });

  it('m.room.message + directTarget=null → executeTask 不被调用（验证 guard）', async () => {
    const mockRunner = {
      executeTask: vi.fn(),
      notifyTaskReply: vi.fn(),
    };
    const runners = new Map<string, AgentRunner>([['inst-pm', mockRunner as unknown as AgentRunner]]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent('m.room.message', { body: '这条消息不会被派发' }),
      '@user:home',
      null,
    );

    expect(mockRunner.executeTask).not.toHaveBeenCalled();
  });

  it('dispatch event → routeDispatch → executeTask（含 dispatchContext）', async () => {
    const mockRunner = {
      executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-dispatch' }),
      notifyTaskReply: vi.fn(),
    };
    const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.dispatch',
        {
          body: '写登录页',
          task_id: 'task-dispatch-1',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        },
        '@pm:home',
      ),
      'inst-pm',
      '!room:home',
      'inst-sub',
    );

    expect(mockRunner.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-dispatch-1',
        body: '写登录页',
        dispatchContext: expect.objectContaining({
          fromAssignmentId: 'inst-pm',
          task_id: 'task-dispatch-1',
        }),
      }),
    );
  });

  it('task_reply 终态 → 链 settle + 回执行落库；不再向 runner 转发（notifyTaskReply 退役）', async () => {
    // 2026-11-26 自主主 agent（AL-R15 后半）：主进程不再向主 agent runner 转发
    // task-reply——回执统一走 deliverReceipt（链落定 + 回执行即时落库 + 投递
    // 队列）。本锁钉住新消费面与退役面：settle/落行照常，notifyTaskReply 恒零。
    // 链目标子 agent（inst-sub）必须在 runners 内——建链经 routeDispatch 派发；
    // pmRunner 即 reply_to 的目标（旧语义会收到转发）——零调用即退役锁
    const pmRunner = {
      executeTask: vi.fn(),
      notifyTaskReply: vi.fn(),
    };
    const subRunner = {
      executeTask: vi.fn(),
      notifyTaskReply: vi.fn(),
    };
    const runners = new Map<string, AgentRunner>([
      ['inst-pm', pmRunner as unknown as AgentRunner],
      ['inst-sub', subRunner as unknown as AgentRunner],
]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    // 建链：dispatch 事件 → routeDispatch → 注册表 in_flight
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.dispatch',
        {
          body: '写登录页',
          task_id: 'task-reply-1',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        },
        '@pm:home',
      ),
      'inst-pm',
      '!room:home',
      'inst-sub',
    );
    expect(dispatchRegistry.get('task-reply-1')?.status).toBe('in_flight');

    // 子 agent 终态回执（链目标本人）：settle + 回执行落库；零转发
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '完成',
          task_id: 'task-reply-1',
          status: 'completed',
          reply_to: 'inst-pm',
        },
        '@sub:home',
      ),
      'inst-sub',
      null,
    );
    expect(dispatchRegistry.get('task-reply-1')?.status).toBe('done');
    expect(dispatchRegistry.get('task-reply-1')?.outcome).toBe('completed');
    expect(hasReceiptRow('!room:home', 'task-reply-1')).toBe(true);
    expect(pmRunner.notifyTaskReply).not.toHaveBeenCalled();
    expect(subRunner.notifyTaskReply).not.toHaveBeenCalled();

    // B2（R2 fail-closed）：非链目标子 agent 的回执被忽略——伪造终态不得翻转链
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '伪造失败',
          task_id: 'task-reply-1',
          status: 'failed',
        },
        '@pm:home',
      ),
      'inst-pm',
      null,
    );
    expect(dispatchRegistry.get('task-reply-1')?.status).toBe('done');
    expect(dispatchRegistry.get('task-reply-1')?.outcome).toBe('completed');
  });

  it('task_reply 心跳（in_progress）→ registry 续命；progress_pct 不再透传（转发面退役）', async () => {
    // 旧锁（P4 测试补强⑤）钉的是 snake→camel 转发映射——转发通道退役后该映射
    // 无消费点。新锁：心跳照常续命（in_progress 分支），progress_pct 等字段不
    // 产生任何 runner 侧副作用，且心跳不落回执行（D11 只对终态落行）
    const pmRunner = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const runners = new Map<string, AgentRunner>([
      ['inst-pm', pmRunner as unknown as AgentRunner],
      ['inst-sub', { executeTask: vi.fn(), notifyTaskReply: vi.fn() } as unknown as AgentRunner],
    ]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.dispatch',
        {
          body: '长任务',
          task_id: 't-progress',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        },
        '@pm:home',
      ),
      'inst-pm',
      '!room:home',
      'inst-sub',
    );
    expect(dispatchRegistry.get('t-progress')?.status).toBe('in_flight');

    // 心跳：in_progress → registry.heartbeat 续命；零转发、零回执行。
    // 续命的咬合断言：heartbeat 推进 lastHeartbeatAt（心跳判死的计时基准——
    // 删掉 heartbeat 调用后时间戳停在 register 时刻，此断言变红）。真实 5ms
    // 间隔保证两次 Date.now() 必然推进（本文件用真实时钟）
    const beforeHeartbeat = dispatchRegistry.get('t-progress')!.lastHeartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '子任务运行中',
          task_id: 't-progress',
          status: 'in_progress',
          progress_pct: 35,
          tool_calls_used: 7,
          reply_to: 'inst-pm',
        },
        '@sub:home',
      ),
      'inst-sub',
      null,
    );
    expect(dispatchRegistry.get('t-progress')?.status).toBe('in_flight');
    expect(dispatchRegistry.get('t-progress')!.lastHeartbeatAt).toBeGreaterThan(beforeHeartbeat);
    expect(hasReceiptRow('!room:home', 't-progress')).toBe(false);
    expect(pmRunner.notifyTaskReply).not.toHaveBeenCalled();

    // 坏形状 progress_pct（字符串）→ 心跳照常消费（in_progress 分支只读
    // task_id/status——载荷宽进，不因附加字段类型翻脸）
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '坏形状心跳',
          task_id: 't-progress',
          status: 'in_progress',
          progress_pct: '90%',
          reply_to: 'inst-pm',
        },
        '@sub:home',
      ),
      'inst-sub',
      null,
    );
    expect(dispatchRegistry.get('t-progress')?.status).toBe('in_flight');
    expect(pmRunner.notifyTaskReply).not.toHaveBeenCalled();
  });

  it('task_reply 旧格式（无 reply_to）→ 链目标子 agent 本人回执照常消费，零广播转发', async () => {
    // 旧语义「无 reply_to 广播所有 runner」随转发通道退役。B2 身份门按 sender
    // 反查（≠ reply_to）——链目标本人回执无 reply_to 也消费；任何 runner 都
    // 不再收到 notifyTaskReply
    const r1 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const r2 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const runners = new Map<string, AgentRunner>([
      ['inst-pm', r1 as unknown as AgentRunner],
      ['inst-sub', r2 as unknown as AgentRunner],
]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.dispatch',
        {
          body: '旧格式链任务',
          task_id: 'task-old',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        },
        '@pm:home',
      ),
      'inst-pm',
      '!room:home',
      'inst-sub',
    );
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '旧格式回执',
          task_id: 'task-old',
          status: 'completed',
        },
        '@sub:home',
      ),
      '@sub:home',
      null,
    );
    expect(dispatchRegistry.get('task-old')?.status).toBe('done');
    expect(hasReceiptRow('!room:home', 'task-old')).toBe(true);
    expect(r1.notifyTaskReply).not.toHaveBeenCalled();
    expect(r2.notifyTaskReply).not.toHaveBeenCalled();
  });
});
