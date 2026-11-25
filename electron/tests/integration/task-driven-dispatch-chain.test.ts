// electron/tests/integration/task-driven-dispatch-chain.test.ts
//
// I4 修复：验证 task-driven 模式的完整 dispatch 链路。
//
// 与 task-driven-e2e.test.ts 的区别：
//   e2e 测试验证的是"数据层"（INSERT message + append chunk → 聚合正确性）。
//   本测试验证的是"dispatch 链路"：
//     Matrix event → RouterService.routeEvent → AgentRunner.executeTask 被调用
//
// 覆盖 C1 修复后的核心链路：
//   1. m.room.message + directTargetAssignmentId → routeUserChat → executeTask
//   2. m.room.message + directTargetAssignmentId=null → 不派发（验证 guard）
//   3. dispatch event → routeDispatch → executeTask（含 dispatchContext）
//   4. task_reply + reply_to → 精确路由 → notifyTaskReply
//   5. task_reply 无 reply_to → 广播 → 所有 runner 收到 notifyTaskReply
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import { RouterService } from '../../src/main/agent/router-service';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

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

  it('task_reply + reply_to → 精确路由到 PM runner（不广播）', async () => {
    const pmRunner = {
      executeTask: vi.fn(),
      notifyTaskReply: vi.fn(),
    };
    const otherRunner = {
      executeTask: vi.fn(),
      notifyTaskReply: vi.fn(),
    };
    const runners = new Map<string, AgentRunner>([
      ['inst-pm', pmRunner as unknown as AgentRunner],
      ['inst-other', otherRunner as unknown as AgentRunner],
]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '完成',
          task_id: 'task-reply-1',
          status: 'completed',
          reply_to: 'inst-pm',
        },
        'inst-sub',
      ),
      'inst-sub',
      null,
    );

    expect(pmRunner.notifyTaskReply).toHaveBeenCalledTimes(1);
    expect(otherRunner.notifyTaskReply).not.toHaveBeenCalled();
  });

  it('task_reply progress_pct → notifyTaskReply progressPct 透传；非数值剔除（P4 测试补强⑤）', async () => {
    // 心跳链路的中间一段：runtime 产出 progress_pct（生成端
    // dispatch-heartbeat.test.ts 锁）→ routeTaskReply snake→camel 映射 →
    // runner.notifyTaskReply → child.send task-reply 原样携带。本锁钉住映射段
    // ——漏映射会让队长侧心跳进度条静默消失（in_progress 不入缓存，无从兜底）
    const pmRunner = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const runners = new Map<string, AgentRunner>([
      ['inst-pm', pmRunner as unknown as AgentRunner],
    ]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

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
        'inst-sub',
      ),
      'inst-sub',
      null,
    );
    expect(pmRunner.notifyTaskReply).toHaveBeenCalledTimes(1);
    expect(pmRunner.notifyTaskReply).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 't-progress',
        status: 'in_progress',
        progressPct: 35,
        toolCallsUsed: 7,
      }),
    );

    // 形状 gate：progress_pct 非 number（如字符串）→ 不透传 progressPct 字段
    await svc.routeEvent(
      mkMockEvent(
        'io.momo-studio.task_reply',
        {
          body: '坏形状心跳',
          task_id: 't-progress-bad',
          status: 'in_progress',
          progress_pct: '90%',
          reply_to: 'inst-pm',
        },
        'inst-sub',
      ),
      'inst-sub',
      null,
    );
    const bad = pmRunner.notifyTaskReply.mock.calls[1]![0] as Record<string, unknown>;
    expect(bad.progressPct).toBeUndefined();
  });

  it('task_reply 无 reply_to → 广播所有 runner（向后兼容）', async () => {
    const r1 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const r2 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
    const runners = new Map<string, AgentRunner>([
      ['inst-1', r1 as unknown as AgentRunner],
      ['inst-2', r2 as unknown as AgentRunner],
]);
    const svc = new RouterService({
      runners,
      dispatcher: { tryPickup: vi.fn() } as never,
    });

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

    expect(r1.notifyTaskReply).toHaveBeenCalledTimes(1);
    expect(r2.notifyTaskReply).toHaveBeenCalledTimes(1);
  });
});
