// electron/tests/agent/dispatch-wait.test.ts
//
// executeDispatch 会话路由测试。
// 回归锁（P0-8）：派单内部事件必须发往 PM 当前执行的会话（用户发消息的会话），
// 而非 runtime 配置的 teamSessionId——否则子 agent 消息行落在团队会话，
// 用户所在会话的 dispatch chip 反查不到子流，展开区永远为空
// （用户在普通会话中测试时复现；容器 harness sess-chat 复现实证）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import * as dispatchWaitMod from '../../src/main/agent/dispatch-wait';
import { executeDispatch } from '../../src/main/agent/dispatch-wait';
import { INTERNAL_EVENT_MSG, type InternalEventMsg } from '../../src/main/agent/internal-event';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-wait-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const sentEvents: InternalEventMsg[] = [];
const originalSend = process.send;
/** beforeEach seed 的会话 id（insertSession 自生成 uuid，测试体经此引用） */
let sessChatId = '';

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-pm',
    agentUserId: 'agent-pm-01',
    systemPrompt: 'x',
    modelName: 'm',
    llmApiKey: 'k',
    workspaceDir: '/tmp',
    workspaceId: 'ws',
    role: 'main',
    subAgents: [{ slug: 'ui', assignmentId: 'inst-sub', description: 'UI' }],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: false,
    devMode: false,
    maxToolCalls: -1,
    contextWindow: 0,
    outputTokens: 0,
    ...overrides,
  };
}

describe('executeDispatch 会话路由（P0-8）', () => {
  beforeEach(() => {
    // 会话边界校验（2026-09-07 修复）要求真实 session_members 行：
    // seed ws + agent 链 + 会话 sess-chat（inst-pm leader + 两成员）
    fs.mkdirSync(tmpRoot, { recursive: true });
    process.env.AP_USER_DATA_DIR = tmpRoot;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`).run();
    for (const inst of ['inst-pm', 'inst-sub', 'inst-worker']) {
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
    const sess = insertSession({ workspaceId: 'ws', title: 'chat' });
    addSessionMember(sess.id, 'inst-pm', true);
    addSessionMember(sess.id, 'inst-sub', false);
    addSessionMember(sess.id, 'inst-worker', false);
    sessChatId = sess.id;

    sentEvents.length = 0;
    process.send = ((msg: unknown): boolean => {
      const m = msg as InternalEventMsg;
      if (m?.type === INTERNAL_EVENT_MSG) sentEvents.push(m);
      return true;
    }) as NonNullable<typeof process.send>;
  });

  afterEach(() => {
    process.send = originalSend;
    closeDb();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('dispatch 事件发往当前执行会话（executionSessionId），而非 config.teamSessionId', async () => {
    const controller = new AbortController();
    const p = executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId, controller.signal).catch(() => null);
    controller.abort();
    await p;

    const dispatchEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(dispatchEvt).toBeDefined();
    expect(dispatchEvt!.sessionId).toBe(sessChatId);
    expect(dispatchEvt!.sessionId).not.toBe('sess-team');
    // P0-7 字段同步携带
    expect(dispatchEvt!.content.sub_stream_session_id).toBe('ss-sub');
    expect(dispatchEvt!.content.tool_stream_session_id).toBe('ss-pm');
  });

  it('abort_dispatch 事件同样发往当前执行会话', async () => {
    const controller = new AbortController();
    const p = executeDispatch('ui', '任务', makeConfig(), 'ss-sub', 'ss-pm', sessChatId, controller.signal).catch(() => null);
    controller.abort();
    await p;

    const abortEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.abort_dispatch');
    expect(abortEvt).toBeDefined();
    expect(abortEvt!.sessionId).toBe(sessChatId);
  });

  it('minor-10 回归锁：reply 到达 settle 后再触发 abort → 不再发 abort_dispatch / 无 unhandledRejection', async () => {
    const controller = new AbortController();
    const config = makeConfig({
      role: 'main',
      subAgents: [{ slug: 'worker', assignmentId: 'inst-worker', description: '执行者' }],
    });

    const p = executeDispatch('worker', '干活', config, 'ss-sub', 'ss-pm', sessChatId, controller.signal);

    // 从 sentEvents 取 dispatch 的 task_id
    const dispatchEvt = sentEvents.find((e) => e.eventType === 'io.momo-studio.dispatch');
    expect(dispatchEvt).toBeDefined();

    // 模拟子 agent 完成 reply
    const { handleTaskReplyIpc } = await import('../../src/main/agent/dispatch-wait');
    handleTaskReplyIpc({
      type: 'task-reply',
      reply: { taskId: (dispatchEvt as unknown as { content: { task_id: string } }).content.task_id, status: 'completed', body: 'ok' },
    });
    await p; // promise 已 settle

    // settle 后再触发 abort——旧实现因 listener 未清理会再次触发 onAbort 发出
    // abort_dispatch 给不存在的子 agent
    const abortCountBefore = sentEvents.filter((e) => e.eventType === 'io.momo-studio.abort_dispatch').length;
    controller.abort();
    // 给事件循环一帧时间让（不应触发的）handler 跑完
    await new Promise((r) => setTimeout(r, 5));
    const abortCountAfter = sentEvents.filter((e) => e.eventType === 'io.momo-studio.abort_dispatch').length;
    expect(abortCountAfter).toBe(abortCountBefore); // 关键断言：settle 后不再发
  });
});

describe('模块导出面不含 bg 派发族（P4 清场退役锁）', () => {
  it('dispatch-wait 导出不含 executeDispatchBg / executeGather / bgHandles / gatherWaiters / __resetBgStateForTest', () => {
    // P4 清场（spec §14 切片 4）删除了后台派发执行体族（dispatch_bg /
    // dispatch_gather 及其 bg 句柄表、gather 等待者、测试复位逃生门）——
    // 本文件只剩同步 dispatch / followup / wait_chains 三条等待路径。
    // 导出面锁防回潮：任何一名重新出现在 Object.keys 即红。
    const exportedKeys = Object.keys(dispatchWaitMod);
    for (const banned of [
      'executeDispatchBg',
      'executeGather',
      'bgHandles',
      'gatherWaiters',
      '__resetBgStateForTest',
    ]) {
      expect(exportedKeys).not.toContain(banned);
    }
  });
});
