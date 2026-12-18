// electron/tests/agent/router-service.test.ts
//
// RouterService 测试——task-driven 架构的消息路由中心。
// 覆盖核心路由：
//   1. routeUserChat：plain 参数入口，直接派发 ephemeral chat task → AgentRunner.executeTask
//   2. routeEvent：按 Matrix event 类型分流
//      - m.room.message → routeUserChat（内部）→ executeTask
//      - io.momo-studio.dispatch → routeDispatch → executeTask（含 dispatchContext）
//      - io.momo-studio.task_reply → 通知正在执行的 PM runtime → AgentRunner.notifyTaskReply
//
// AgentRunner / TaskDispatcher 用 mock（与 agent-runner.test.ts 同模式，避免真实子进程）。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RouterService } from '../../src/main/agent/router-service';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { ModelNotConfiguredError } from '../../src/main/agent/model-not-configured-error';
import { __resetDispatchRegistryForTest } from '../../src/main/agent/dispatch-registry';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import type { AgentRunner } from '../../src/main/agent/agent-runner';

// v2.9：dispatch 链注册表是模块级单例（生命周期=主进程）——按用例复位，
// 防止固定 taskId 跨用例残留 in_flight 触发 routeDispatch 的重复轮拒绝。
// R2（安全复审）：routeDispatch 对 sender 三态校验（ok/degrade/reject）——
// dispatch 用例需真实身份 fixture（会话 + workspace 成员），sender '@pm:home'
// 反查 inst-pm 与 dispatch_from 一致；DB 不可用用例（无 fixture 的其余测试）
// 走 degrade 放行不受影响。
const tmpRoot = path.join(
  os.tmpdir(),
  `ap-router-svc-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

/**
 * 构造 mock Matrix event——只暴露 RouterService.routeEvent 用到的方法。
 * 与真实 matrix-js-sdk MatrixEvent 的子集形状一致。
 */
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
    getId: () => '$evt:home',
    getTs: () => Date.now(),
    isRedacted: () => false,
  } as never;
}

describe('RouterService', () => {
  describe('routeUserChat（plain 参数入口）', () => {
    it('routeUserChat 直接派发 ephemeral task 到目标 runner（不经过 event 形状）', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-plain' }) };
      const runners = new Map<string, AgentRunner>([['inst-pm', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeUserChat({
        sessionId: '!room:home',
        assignmentId: 'inst-pm',
        body: '你好',
      });

      expect(mockRunner.executeTask).toHaveBeenCalledTimes(1);
      const calledWith = mockRunner.executeTask.mock.calls[0]![0];
      expect(calledWith.taskId).toBeNull();
      expect(calledWith.executionSessionId).toBe('!room:home');
      expect(calledWith.body).toBe('你好');
      // 未传 streamSessionId → 自动生成 UUID
      expect(typeof calledWith.streamSessionId).toBe('string');
      expect(calledWith.streamSessionId.length).toBeGreaterThan(0);
    });

    it('routeUserChat 传入 streamSessionId 时尊重入参（不重写）', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-x' }) };
      const runners = new Map<string, AgentRunner>([['inst-pm', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeUserChat({
        sessionId: '!room:home',
        assignmentId: 'inst-pm',
        body: '继续',
        streamSessionId: 'ss-explicit',
      });

      expect(mockRunner.executeTask).toHaveBeenCalledWith(
        expect.objectContaining({ streamSessionId: 'ss-explicit' }),
      );
    });

    it('routeUserChat runner 不存在时静默跳过（不抛错）', async () => {
      const mockRunner = { executeTask: vi.fn() };
      const runners = new Map<string, AgentRunner>();
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await expect(
        svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'ghost', body: 'hi' }),
      ).resolves.toBeUndefined();
      expect(mockRunner.executeTask).not.toHaveBeenCalled();
    });
  });

  // D2（走查 2026-10-12）：spawn 失败不再静默——复刻 finalizeStreamOnCrash 落库
  // 契约（failed 消息行 + final{status:'failed',error} 事件），renderer 经既有
  // StreamErrorBox 渲染。锁四态：成员存在写气泡 / 无 runner 写气泡 / 身份反查
  // 落空保持 warn-only / 标题按错误类型分流（总闸、未配置模型各有对应的标题，
  // 其余错误逐字不变——真机验收 D2 的修复，2026-12-18）。
  describe('routeUserChat spawn 失败 → 错误气泡（D2）', () => {
    function readAgentErrorRow(): {
      row: { id: string; status: string; workspace_id: string; stream_session_id: string; body: string } | undefined;
      finalPayload: { status: string; error: string } | undefined;
    } {
      const row = getDb()
        .prepare(
          "SELECT id, status, workspace_id, stream_session_id, body FROM messages WHERE session_id = '!room:home' AND sender = '@pm:home'",
        )
        .get() as { id: string; status: string; workspace_id: string; stream_session_id: string; body: string } | undefined;
      if (!row) return { row: undefined, finalPayload: undefined };
      const ev = getDb()
        .prepare("SELECT payload_json FROM message_events WHERE message_id = ? AND event_type = 'final'")
        .get(row.id) as { payload_json: string } | undefined;
      return { row, finalPayload: ev ? (JSON.parse(ev.payload_json) as { status: string; error: string }) : undefined };
    }

    it('自动拉起失败（成员存在）→ 写 failed 消息行 + final 错误事件', async () => {
      const runners = new Map<string, AgentRunner>();
      const ensureRunner = vi.fn().mockRejectedValue(new Error('供应商 API key 丢失，请检查设置 → 供应商'));
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never, ensureRunner });

      await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'inst-pm', body: '你好' });

      const { row, finalPayload } = readAgentErrorRow();
      expect(row).toBeDefined();
      expect(row!.status).toBe('failed');
      expect(row!.workspace_id).toBe('ws');
      expect(row!.stream_session_id).toBeTruthy();
      expect(row!.body).toBe('');
      expect(finalPayload).toBeDefined();
      expect(finalPayload!.status).toBe('failed');
      expect(finalPayload!.error).toContain('智能体未能启动');
      expect(finalPayload!.error).toContain('\n||details||\n');
      expect(finalPayload!.error).toContain('供应商 API key 丢失');
      // 总闸错误换标题后（2026-12-05 插件总闸覆盖插件智能体 Task 3）：其它错误的标题与正文逐字不变
      expect(finalPayload!.error).toBe('智能体未能启动：模型服务不可用（供应商已删除或密钥丢失）。请到 设置 → 模型服务 检查配置后重发\n||details||\n供应商 API key 丢失，请检查设置 → 供应商');
    });

    it('总闸错误（AgentUnavailableError）→ 气泡标题换成「智能体未能启动：所属插件在本工作空间已停用」', async () => {
      const gate = new AgentUnavailableError('无法启动「X」：所属插件在本工作空间已停用');
      const svc = new RouterService({ runners: new Map(), dispatcher: { tryPickup: vi.fn() } as never,
        ensureRunner: vi.fn().mockRejectedValue(gate) });
      await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'inst-pm', body: 'hi' });
      expect(readAgentErrorRow().finalPayload!.error)
        .toBe(`智能体未能启动：所属插件在本工作空间已停用\n||details||\n${gate.message}`);
    });

    it('未配置模型错误（ModelNotConfiguredError）→ 气泡标题指向真实原因，不再说「模型服务不可用」；details 段是主进程原话', async () => {
      // 验收 D2 的修复（2026-12-18）：成员配置与定义都没有模型时拉起抛的就是这个类型——此前一律落进
      // 「供应商已删除或密钥丢失」那个标题，把用户引向设置 → 模型服务，而那里查不出问题
      const notConfigured = new ModelNotConfiguredError(
        'agent 定义「无模型助手」未配置 modelProviderId，请到 Agent 库配置',
      );
      const svc = new RouterService({ runners: new Map(), dispatcher: { tryPickup: vi.fn() } as never,
        ensureRunner: vi.fn().mockRejectedValue(notConfigured) });
      await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'inst-pm', body: 'hi' });
      expect(readAgentErrorRow().finalPayload!.error)
        .toBe('智能体未能启动：该智能体没有配置模型。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发\n||details||\nagent 定义「无模型助手」未配置 modelProviderId，请到 Agent 库配置');
    });

    it('无 runner 且无 ensureRunner（成员存在）→ 同样写错误气泡', async () => {
      const runners = new Map<string, AgentRunner>();
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'inst-pm', body: 'hi' });

      const { row, finalPayload } = readAgentErrorRow();
      expect(row).toBeDefined();
      expect(row!.status).toBe('failed');
      expect(finalPayload!.error).toContain('runner 未找到');
    });

    it('成员身份反查落空（assignment 不在 workspace_agent_members）→ 保持静默不写行', async () => {
      const runners = new Map<string, AgentRunner>();
      const ensureRunner = vi.fn().mockRejectedValue(new Error('拉起失败'));
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never, ensureRunner });

      await svc.routeUserChat({ sessionId: '!room:home', assignmentId: 'ghost', body: 'hi' });

      const { row } = readAgentErrorRow();
      expect(row).toBeUndefined();
      const count = getDb()
        .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = '!room:home'")
        .get() as { n: number };
      expect(count.n).toBe(0);
    });
  });

  describe('routeEvent（按 Matrix event 类型分流）', () => {
    it('m.room.message → 路由到目标 agent → executeTask', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-1' }) };
      const runners = new Map<string, AgentRunner>([['inst1', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('m.room.message', { body: 'hello', 'm.mentions': {} }),
        '@user:home',
        '!room:home',
        'inst1',
      );

      expect(mockRunner.executeTask).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: null,
          body: 'hello',
        }),
      );
    });

    it('dispatch event → 路由到子 agent → executeTask（dispatchContext）', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-2' }) };
      const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.dispatch', {
          body: '写登录页',
          task_id: 'task-123',
          // v2（Task 10）：dispatch_from / dispatch_to 的值是 assignmentId（本地身份路由键）
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        }, '@pm:home'),
        'inst-pm',
        '!room:home',
        'inst-sub',
      );

      expect(mockRunner.executeTask).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task-123',
          dispatchContext: expect.objectContaining({ fromAssignmentId: 'inst-pm' }),
        }),
      );
    });

    it('regression（P0-7）：dispatch 带 sub_stream_session_id → task.streamSessionId 用它（chip 查找键一致）', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-sub' }) };
      const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.dispatch', {
          body: '画图',
          task_id: 'task-456',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
          sub_stream_session_id: 'ss-pre-gen',
          tool_stream_session_id: 'ss-pm-cur',
        }, '@pm:home'),
        'inst-pm',
        '!room:home',
        'inst-sub',
      );

      const called = mockRunner.executeTask.mock.calls[0]![0] as {
        streamSessionId: string;
        dispatchContext: { tool_stream_session_id?: string };
      };
      // 子 agent 消息行的 streamSessionId === PM chunk 的 subStreamSessionId（嵌套查找键）
      expect(called.streamSessionId).toBe('ss-pre-gen');
      // parentStreamSessionId 来源 = PM 自身流 id
      expect(called.dispatchContext.tool_stream_session_id).toBe('ss-pm-cur');
    });

    it('dispatch 无 sub_stream_session_id（旧消息兼容）→ 自动生成 UUID', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-x' }) };
      const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.dispatch', {
          body: '旧消息',
          task_id: 'task-789',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        }, '@pm:home'),
        'inst-pm',
        '!room:home',
        'inst-sub',
      );

      const called = mockRunner.executeTask.mock.calls[0]![0] as { streamSessionId: string };
      expect(typeof called.streamSessionId).toBe('string');
      expect(called.streamSessionId.length).toBeGreaterThan(0);
    });

    it('task_reply → 不再转发 notifyTaskReply（AL-R15：回执只经投递队列，同一条回执不双通道）', async () => {
      const mockRunner = {
        executeTask: vi.fn(),
        notifyTaskReply: vi.fn(),
      };
      const runners = new Map<string, AgentRunner>([['inst-pm', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.task_reply', {
          body: '完成',
          task_id: 'task-123',
          status: 'completed',
        }),
        '@sub:home',
        '!room:home',
        'inst-pm',
      );

      // 转发通道退役（2026-11-26 Step 5）：子进程靠回执注入解除 wait_chains
      // 等待，转发 + 注入会双份呈现——回执只经 deliverReceipt 投递
      expect(mockRunner.notifyTaskReply).not.toHaveBeenCalled();
    });

    it('dispatch 未传 directTargetAssignmentId 时 dispatch_to（assignmentId）直接定位 runner', async () => {
      const mockRunner = { executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-3' }) };
      const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.dispatch', {
          body: '写测试',
          task_id: 'task-456',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-sub',
        }, '@pm:home'),
        'inst-pm',
        null,
      );

      // dispatch_to 值即 runners key——无需反查，直接派发
      expect(mockRunner.executeTask).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: 'task-456',
          dispatchContext: expect.objectContaining({ fromAssignmentId: 'inst-pm' }),
        }),
      );
    });

    it('dispatch 自解析失败（dispatch_to 不是已知 assignmentId）时不派发', async () => {
      const mockRunner = { executeTask: vi.fn() };
      const runners = new Map<string, AgentRunner>([['inst-sub', mockRunner as unknown as AgentRunner]]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.dispatch', {
          body: '写测试',
          task_id: 'task-789',
          dispatch_from: 'inst-pm',
          dispatch_to: 'inst-unknown',
        }, '@pm:home'),
        'inst-pm',
        null,
      );

      expect(mockRunner.executeTask).not.toHaveBeenCalled();
    });

    it('task_reply 带 reply_to 也不再经 notifyTaskReply 路由（转发通道整体退役）', async () => {
      const pmRunner = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
      const otherRunner = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
      const runners = new Map<string, AgentRunner>([
        ['inst-pm', pmRunner as unknown as AgentRunner],
        ['inst-other', otherRunner as unknown as AgentRunner],
      ]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.task_reply', {
          body: '完成',
          task_id: 'task-123',
          status: 'completed',
          reply_to: 'inst-pm',
        }),
        'inst-sub',
        '!room:home',
      );

      expect(pmRunner.notifyTaskReply).not.toHaveBeenCalled();
      expect(otherRunner.notifyTaskReply).not.toHaveBeenCalled();
    });

    it('task_reply 无 reply_to 时也不广播 notifyTaskReply（广播兜底随转发通道退役）', async () => {
      const r1 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
      const r2 = { executeTask: vi.fn(), notifyTaskReply: vi.fn() };
      const runners = new Map<string, AgentRunner>([
        ['inst-1', r1 as unknown as AgentRunner],
        ['inst-2', r2 as unknown as AgentRunner],
]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.task_reply', {
          body: '完成',
          task_id: 'task-old',
          status: 'completed',
        }),
        '@sub:home',
        null,
      );

      expect(r1.notifyTaskReply).not.toHaveBeenCalled();
      expect(r2.notifyTaskReply).not.toHaveBeenCalled();
    });
  });

  describe('routeAbortDispatch（abort_dispatch 级联传播）', () => {
    it('abort_dispatch → 广播 abortStream 到全部 runner（以 sub_stream_session_id 精确中断）', async () => {
      // 广播语义与 notifyTaskReply 一致：各 runner 的 activeTasks 活跃表自然过滤，
      // 只有持有该子流的 runner 真正下发 abort IPC——此处验证"全部收到广播"。
      const r1 = { executeTask: vi.fn(), notifyTaskReply: vi.fn(), abortStream: vi.fn() };
      const r2 = { executeTask: vi.fn(), notifyTaskReply: vi.fn(), abortStream: vi.fn() };
      const runners = new Map<string, AgentRunner>([
        ['inst-pm', r1 as unknown as AgentRunner],
        ['inst-sub', r2 as unknown as AgentRunner],
]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.abort_dispatch', {
          task_id: 'task-123',
          sub_stream_session_id: 'sub-sess-abc',
        }),
        'inst-pm',
        '!room:home',
      );

      expect(r1.abortStream).toHaveBeenCalledTimes(1);
      expect(r1.abortStream).toHaveBeenCalledWith('sub-sess-abc');
      expect(r2.abortStream).toHaveBeenCalledTimes(1);
      expect(r2.abortStream).toHaveBeenCalledWith('sub-sess-abc');
      // 级联中断不应触发任何新 task 派发
      expect(r1.executeTask).not.toHaveBeenCalled();
      expect(r2.executeTask).not.toHaveBeenCalled();
    });

    it('abort_dispatch 缺 sub_stream_session_id → 不调任何 runner 的 abortStream', async () => {
      const r1 = { executeTask: vi.fn(), notifyTaskReply: vi.fn(), abortStream: vi.fn() };
      const r2 = { executeTask: vi.fn(), notifyTaskReply: vi.fn(), abortStream: vi.fn() };
      const runners = new Map<string, AgentRunner>([
        ['inst-1', r1 as unknown as AgentRunner],
        ['inst-2', r2 as unknown as AgentRunner],
]);
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await svc.routeEvent(
        mkMockEvent('io.momo-studio.abort_dispatch', {
          task_id: 'task-456',
        }),
        'inst-pm',
        '!room:home',
      );

      expect(r1.abortStream).not.toHaveBeenCalled();
      expect(r2.abortStream).not.toHaveBeenCalled();
    });

    it('abort_dispatch 无 runner 时 no-op 不抛错（目标不存在仅 warn）', async () => {
      const runners = new Map<string, AgentRunner>();
      const svc = new RouterService({ runners, dispatcher: { tryPickup: vi.fn() } as never });

      await expect(
        svc.routeEvent(
          mkMockEvent('io.momo-studio.abort_dispatch', {
            task_id: 'task-789',
            sub_stream_session_id: 'sub-sess-gone',
          }),
          'inst-pm',
          '!room:home',
        ),
      ).resolves.toBeUndefined();
    });
  });
});
