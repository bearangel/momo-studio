// electron/tests/im/session-service.test.ts
//
// session-service 测试（v2.0.0 P1 Task 7 建立；v25 Task 9 重写）。
// 覆盖 leader 接待路由改造后的目标解析与用户消息写入全链：
//   - resolveTarget：@ 有效成员直答 / 非 @ → is_leader=1 接待 / 无 leader → null /
//     失效成员（已移出 ws）过滤 / 单成员非 leader（泛化建会）→ null
//   - sendUserMessage 全链：messages INSERT（真实 SQLite）+ touchSessionLastMessage +
//     push session:message + P2P 广播（mock）+ 冲突检测（命中推送 / 失败不阻塞）+
//     路由派发 + readOnly 返回 + applyFirstMessageTitle 接线
//
// 隔离策略：
//   - DB：AP_USER_DATA_DIR 临时目录 + runMigrations + closeDb（v25 schema：
//     workspace_agent_members / workspaces.default_agent_instance_id）
//   - 命名接线走真实 session-naming（applyFirstMessageTitle 纯 DB 路径，无 LLM）
//   - router 经 setSessionRouter 注入满足 SessionRouter 结构的 spy 对象
//   - 推送窗口经 __setElectronApisForTest 注入假 BrowserWindow（getAllWindows
//     动态解析面）——与生产 stream-relay.pushSessionMessage 同一解析语义
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// logger mock：断言「router 缺席导致派发跳过」的 warn 留痕（防静默死路回归）
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember, getSession } from '../../src/main/storage/sessions/repo';
import { insertTask, getTask } from '../../src/main/storage/tasks/repo';
import { logger } from '../../src/main/logger';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import {
  __resetPendingDispatchesForTest,
  __pendingDispatchesForTest,
  resolveTarget,
  sendUserMessage,
  broadcastRuntimeChanged,
  broadcastSessionListChanged,
  setSessionRouter,
} from '../../src/main/im/session-service';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { setPluginEnabled } from '../../src/main/plugin/registry';
// 插件总闸用例的种子（文件末尾「发消息与只读判定」一组）：插件行 / 启停行 / 定义 / 成员取 Task 1 夹具；
// 夹具的 seedMember 与本文件同名的既有 seed 形参不同（本文件的带 db、工作空间固定 ws1），别名区分
import {
  AV,
  seedWorkspaces,
  seedProvider,
  seedPluginWithEnablement,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember as seedGateMember,
} from '../agent/availability-fixture';

const tmpRoot = path.join(os.tmpdir(), `ap-session-service-${Date.now()}`);

function seedWorkspace(db: ReturnType<typeof getDb>, id: string): void {
  db.prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji,
        default_agent_instance_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, 'WS', '', '/tmp', 0, '@owner:s', '📁', null);
}

function seedAgentDef(db: ReturnType<typeof getDb>, id: string, name: string): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, model_name, icon_emoji)
     VALUES (?, ?, ?, '1', 'p', 'm', '🤖')`,
  ).run(id, name, name.toLowerCase());
}

function seedMember(
  db: ReturnType<typeof getDb>,
  instanceId: string,
  defId: string,
  opts?: { lastRunning?: number },
): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws1', ?, ?, ?)`,
  ).run(instanceId, defId, `@${instanceId}:s`, opts?.lastRunning ?? 1);
}

/** 假窗口结构面（BrowserWindowLike 元素形状；send 为 mock 供断言） */
interface FakeWindow {
  isDestroyed(): boolean;
  webContents: { send: ReturnType<typeof vi.fn> };
}

function makeFakeWindow(): { win: FakeWindow; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  return { win: { isDestroyed: () => false, webContents: { send } }, send };
}

/**
 * 注入假 BrowserWindow 静态面（getAllWindows 动态解析）——生产推送目标的
 * 真实解析路径。销毁窗口工厂供错误路径用例复用。
 */
function installFakeWindows(wins: FakeWindow[]): void {
  __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => wins } });
}

function makeDestroyedWindow(): FakeWindow {
  return { isDestroyed: () => true, webContents: { send: vi.fn() } };
}

function makeSpyRouter() {
  const routeUserChat = vi.fn().mockResolvedValue(undefined);
  // spy 只实现 SessionRouter 的 routeUserChat 面——注入点按结构性子集 cast（对齐
  // router-service.test.ts 的 dispatcher 注入先例）
  return { router: { routeUserChat } as unknown as Parameters<typeof setSessionRouter>[0], routeUserChat };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  __resetPendingDispatchesForTest();
  setSessionRouter(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('resolveTarget（leader 接待语义，spec §4.6 / D5）', () => {
  it('@ 有效成员 → 该成员直答（mention 顺序优先，非成员 mention 跳过）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, 'inst-a', true);
    addSessionMember(s.id, 'inst-b', false);

    expect(resolveTarget(s.id, ['inst-not-member', 'inst-b'])).toBe('inst-b');
    expect(resolveTarget(s.id, ['inst-b', 'inst-a'])).toBe('inst-b');
  });

  it('非 @ 消息 → is_leader=1 成员接待（多成员会话）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, 'inst-a', true);
    addSessionMember(s.id, 'inst-b', false);

    expect(resolveTarget(s.id, [])).toBe('inst-a');
  });

  it('无 leader 的多成员会话（历史会话）→ null（不派发任何 agent）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '历史会话' });
    addSessionMember(s.id, 'inst-a', false);
    addSessionMember(s.id, 'inst-b', false);

    expect(resolveTarget(s.id, [])).toBeNull();
  });

  it('单成员 is_leader=1（快速/单 agent 会话形状）→ 接待', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);

    expect(resolveTarget(s.id, [])).toBe('inst-a');
  });

  it('单成员 is_leader=0（泛化 createSession 建会）→ null（发言不触发派发）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '系统会话' });
    addSessionMember(s.id, 'inst-a', false);

    expect(resolveTarget(s.id, [])).toBeNull();
  });

  it('失效成员（已移出 ws，快照行级联清理）：@ 失效成员 → 回退 leader 接待', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, 'inst-a', true);
    addSessionMember(s.id, 'inst-b', false);

    // 生产失效路径：removeMember 删 workspace_agent_members 行 → session_members
    // 快照行由 FK ON DELETE CASCADE 级联清理（v25 schema）
    db.prepare('DELETE FROM workspace_agent_members WHERE instance_id = ?').run('inst-b');

    // @ 已移出成员 → mention 未命中 → leader 接待
    expect(resolveTarget(s.id, ['inst-b'])).toBe('inst-a');
    expect(resolveTarget(s.id, [])).toBe('inst-a');
  });

  it('leader 自身失效（已移出 ws）→ 非 @ 消息不派发', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, 'inst-a', true);
    db.prepare('DELETE FROM workspace_agent_members WHERE instance_id = ?').run('inst-a');

    expect(resolveTarget(s.id, [])).toBeNull();
  });
});

describe('sendUserMessage 全链', () => {
  it('完整链路：INSERT → touch → push session:message → P2P 广播 → 路由到 leader → 返回 readOnly=false', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);

    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const result = await sendUserMessage({ sessionId: s.id, body: '你好' });
    expect(result).toEqual({ readOnly: false });

    const rows = db.prepare('SELECT * FROM messages WHERE session_id = ?').all(s.id) as Array<{
      id: string; sender: string; event_type: string; body: string;
      workspace_id: string; source: string; status: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sender).toBe('owner');
    expect(rows[0]?.event_type).toBe('m.room.message');
    expect(rows[0]?.body).toBe('你好');
    expect(rows[0]?.workspace_id).toBe('ws1');
    expect(rows[0]?.source).toBe('local');
    expect(rows[0]?.status).toBe('done');

    const after = db
      .prepare('SELECT last_message_at FROM sessions WHERE id = ?')
      .get(s.id) as { last_message_at: number | null };
    expect(after.last_message_at).not.toBeNull();

    expect(send).toHaveBeenCalledWith(
      'session:message',
      expect.objectContaining({ id: rows[0]?.id, sessionId: s.id, sender: 'owner', body: '你好' }),
    );


    expect(routeUserChat).toHaveBeenCalledTimes(1);
    expect(routeUserChat).toHaveBeenCalledWith({
      sessionId: s.id,
      assignmentId: 'inst-a',
      body: '你好',
      // v2.3 车道透传链（spec §4.4）：手输消息两字段取默认值
      systemKickoff: false,
      sourceTaskId: null,
    });
  });

  it('mention 命中时按 mention 路由（多成员会话，leader 不插嘴）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, 'inst-a', true);
    addSessionMember(s.id, 'inst-b', false);

    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({ sessionId: s.id, body: '交给 b 做', mentionedInstanceIds: ['inst-b'] });

    expect(routeUserChat).toHaveBeenCalledWith({
      sessionId: s.id,
      assignmentId: 'inst-b',
      body: '交给 b 做',
      // v2.3 车道透传链（spec §4.4）：手输消息两字段取默认值
      systemKickoff: false,
      sourceTaskId: null,
    });
  });

  it('无 leader 多成员（无目标）→ 不调 router，消息仍落库，readOnly=false', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedAgentDef(db, 'def-b', 'B');
    seedMember(db, 'inst-a', 'def-a');
    seedMember(db, 'inst-b', 'def-b');
    const s = insertSession({ workspaceId: 'ws1', title: '历史会话' });
    addSessionMember(s.id, 'inst-a', false);
    addSessionMember(s.id, 'inst-b', false);

    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const result = await sendUserMessage({ sessionId: s.id, body: '没人接' });

    expect(routeUserChat).not.toHaveBeenCalled();
    expect(result).toEqual({ readOnly: false });
    const rows = db.prepare('SELECT id FROM messages WHERE session_id = ?').all(s.id) as unknown[];
    expect(rows).toHaveLength(1);
  });

  it('全部成员失效 → 消息仅落库不派发，返回 readOnly=true', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '孤儿会话' });
    addSessionMember(s.id, 'inst-a', true);
    db.prepare('DELETE FROM workspace_agent_members WHERE instance_id = ?').run('inst-a');

    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const result = await sendUserMessage({ sessionId: s.id, body: '只读' });

    expect(result).toEqual({ readOnly: true });
    expect(routeUserChat).not.toHaveBeenCalled();
    const rows = db.prepare('SELECT id FROM messages WHERE session_id = ?').all(s.id) as unknown[];
    expect(rows).toHaveLength(1);
  });

  it('首条用户消息接线 applyFirstMessageTitle：占位标题截断为前 20 字', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({ sessionId: s.id, body: '帮我写一个登录页面，要求支持手机号验证码登录' });

    const after = getSession(s.id)!;
    expect(after.title).toBe('帮我写一个登录页面，要求支持手机号验证码');
    expect(after.titleAuto).toBe(true);
  });

  it('非占位标题（用户已命名）→ 首条消息不改标题', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '我的会话', titleAuto: false });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({ sessionId: s.id, body: '保持标题' });

    expect(getSession(s.id)!.title).toBe('我的会话');
  });

  it('无 router（未注入）→ 不抛错且消息仍落库，router 缺席留 warn 痕', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);

    await expect(sendUserMessage({ sessionId: s.id, body: '静默' })).resolves.toEqual({ readOnly: false });

    const rows = db.prepare('SELECT id FROM messages WHERE session_id = ?').all(s.id) as unknown[];
    expect(rows).toHaveLength(1);
    // 目标已解析但 router 缺席 → 入队补偿（2026-11-13）：消息不再静默丢弃，
    // 而是进待派发队列 + 推 renderer 占位态，等 RouterService 就绪后 flush。
    expect(__pendingDispatchesForTest()).toHaveLength(1);
    expect(__pendingDispatchesForTest()[0]).toMatchObject({
      sessionId: s.id,
      assignmentId: 'inst-a',
    });
  });

  it('会话不存在 → 抛错（含 sessionId）', async () => {
    seedWorkspace(getDb(), 'ws1');
    await expect(sendUserMessage({ sessionId: 'no-such-session', body: 'x' })).rejects.toThrow(
      /会话不存在/,
    );
  });

  it('冲突命中 → 推 im:conflict 给 renderer（载荷含 newTaskId/currentTaskId）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);

    insertTask({ id: 'T-1', workspaceId: 'ws1', title: '进行中', creatorUserId: '@owner:s', status: 'in_progress', executionSessionId: s.id });
    insertTask({ id: 'T-2', workspaceId: 'ws1', title: '被提及', creatorUserId: '@owner:s', status: 'pending' });

    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({ sessionId: s.id, body: '请改为处理 #T-2' });

    expect(send).toHaveBeenCalledWith(
      'im:conflict',
      expect.objectContaining({ newTaskId: 'T-2', currentTaskId: 'T-1' }),
    );
  });

  it('冲突检测失败（tasks 表被删）不阻塞：消息仍落库且路由完成', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);
    db.exec('DROP TABLE tasks');

    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    await expect(sendUserMessage({ sessionId: s.id, body: '照常工作' })).resolves.toEqual({ readOnly: false });

    const rows = db.prepare('SELECT id FROM messages WHERE session_id = ?').all(s.id) as unknown[];
    expect(rows).toHaveLength(1);
    expect(routeUserChat).toHaveBeenCalledTimes(1);
  });

  // I1 契约：executor 注入的 kickoff 系统消息跳过冲突检测与 #T 激活。
  // kickoff 正文天然含 #T 任务 id（【任务启动】#T-xxx）——不跳过时必然误触发
  // 「会话内 in_progress + mention 其他任务」冲突弹窗与把被提及任务拉到本会话。
  it('systemKickoff：跳过冲突检测与 #T 激活，消息仍落库且路由保留', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '执行会话' });
    addSessionMember(s.id, 'inst-a', true);

    // T-900：本会话正在执行的任务（execution room = s）
    insertTask({ id: 'T-900', workspaceId: 'ws1', title: '运行中', description: '背景见 #T-005', creatorUserId: '@owner:s', status: 'in_progress', executionSessionId: s.id });
    // T-999 / T-005：正文与描述里被提及的可激活 pending 任务
    insertTask({ id: 'T-999', workspaceId: 'ws1', title: '被正文提及', creatorUserId: '@owner:s', status: 'pending' });
    insertTask({ id: 'T-005', workspaceId: 'ws1', title: '被描述提及', creatorUserId: '@owner:s', status: 'pending' });

    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    // kickoff 消息体（buildKickoffBody 产物形状：正文含 #T-999，描述含 #T-005；
    // #T mention 正则要求前后空白——用空格分隔，不用中文逗号）
    const body = '【任务启动】#T-900 · 运行中\n\n背景任务见 #T-999 详细描述含 #T-005';
    const result = await sendUserMessage({ sessionId: s.id, body, systemKickoff: true });

    // 消息正常落库 + 会话不因系统消息判只读
    expect(result).toEqual({ readOnly: false });
    const rows = db.prepare('SELECT body FROM messages WHERE session_id = ?').all(s.id) as Array<{ body: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.body).toBe(body);

    // 无冲突推送（若无 systemKickoff，此消息必触发 im:conflict）
    expect(send).not.toHaveBeenCalledWith('im:conflict', expect.anything());

    // 两个被提及任务均未被激活：status 不变 + 目标列未被改写到本会话
    expect(getTask('T-999')!.status).toBe('pending');
    expect(getTask('T-999')!.targetSessionId).toBeNull();
    expect(getTask('T-005')!.status).toBe('pending');
    expect(getTask('T-005')!.targetSessionId).toBeNull();

    expect(routeUserChat).toHaveBeenCalledTimes(1);
  });

  // kickoff 行 task_id 落库（2026-09-30 定位修复）：sourceTaskId 是 executor
  // 放行链唯一携带者——落库后 renderer locateTaskExecution 才有 T-xxx 锚点。
  // 对照组锁死：用户手输（无 sourceTaskId）恒 null，行为不变。
  it('sourceTaskId 落 messages.task_id；用户手输消息 task_id 恒 null', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '执行会话' });
    addSessionMember(s.id, 'inst-a', true);
    setSessionRouter(makeSpyRouter().router);

    await sendUserMessage({
      sessionId: s.id,
      body: '【任务启动】#T-900',
      systemKickoff: true,
      sourceTaskId: 'T-900',
    });
    await sendUserMessage({ sessionId: s.id, body: '用户手输' });

    const rows = db
      .prepare('SELECT task_id FROM messages WHERE session_id = ? ORDER BY rowid')
      .all(s.id) as Array<{ task_id: string | null }>;
    expect(rows).toHaveLength(2);
    expect(rows[0]?.task_id).toBe('T-900');
    expect(rows[1]?.task_id).toBeNull();
  });

  it('messageId 给定 → 落库行 id 等于它', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);
    setSessionRouter(makeSpyRouter().router);

    const messageId = '11111111-2222-4333-8444-555555555555';
    await sendUserMessage({ sessionId: s.id, body: '带指定 id', messageId });

    const row = db
      .prepare('SELECT id, body FROM messages WHERE session_id = ?')
      .get(s.id) as { id: string; body: string } | undefined;
    expect(row).toEqual({ id: messageId, body: '带指定 id' });
  });

  it('remoteOrigin:true 且正文含 #T-001：跳过冲突检测与 #T 激活、行 source=hub、路由照常发生', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);

    insertTask({ id: 'T-900', workspaceId: 'ws1', title: '运行中', creatorUserId: '@owner:s', status: 'in_progress', executionSessionId: s.id });
    insertTask({ id: 'T-001', workspaceId: 'ws1', title: '被提及', creatorUserId: '@owner:s', status: 'pending' });

    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const body = '请继续处理 #T-001 的收尾';
    await expect(
      sendUserMessage({ sessionId: s.id, body, remoteOrigin: true }),
    ).resolves.toEqual({ readOnly: false });

    // 冲突检测未命中：不推 im:conflict
    expect(send).not.toHaveBeenCalledWith('im:conflict', expect.anything());
    // #T 激活未执行：被提及任务原样留在 pending、未绑定到本会话
    expect(getTask('T-001')!.status).toBe('pending');
    expect(getTask('T-001')!.targetSessionId).toBeNull();
    // 行 source='hub'、正文原样
    const row = db
      .prepare('SELECT sender, source, body FROM messages WHERE session_id = ?')
      .get(s.id) as { sender: string; source: string; body: string } | undefined;
    expect(row).toEqual({ sender: 'owner', source: 'hub', body });
    // 路由照常
    expect(routeUserChat).toHaveBeenCalledTimes(1);
    expect(routeUserChat).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: s.id, assignmentId: 'inst-a', body }),
    );
  });

  // 对照组（同一 seed 不带 systemKickoff）：冲突推送与激活钩子正常生效——
  // 锁死 systemKickoff 只关掉两个钩子，而非全局副作用
  it('对照组：同消息不带 systemKickoff → 冲突推送 + 两任务被激活到本会话', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '执行会话' });
    addSessionMember(s.id, 'inst-a', true);

    insertTask({ id: 'T-900', workspaceId: 'ws1', title: '运行中', creatorUserId: '@owner:s', status: 'in_progress', executionSessionId: s.id });
    insertTask({ id: 'T-999', workspaceId: 'ws1', title: '被正文提及', creatorUserId: '@owner:s', status: 'pending' });
    insertTask({ id: 'T-005', workspaceId: 'ws1', title: '被描述提及', creatorUserId: '@owner:s', status: 'pending' });

    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router } = makeSpyRouter();
    setSessionRouter(router);

    const body = '【任务启动】#T-900 · 运行中\n\n背景任务见 #T-999 详细描述含 #T-005';
    await sendUserMessage({ sessionId: s.id, body });

    expect(send).toHaveBeenCalledWith('im:conflict', expect.objectContaining({ newTaskId: 'T-999' }));
    // 双驱动修复后激活语义：并发有余 → 就地 in_progress（执行房间=本会话）
    expect(getTask('T-999')!.status).toBe('in_progress');
    expect(getTask('T-999')!.targetSessionId).toBe(s.id);
    expect(getTask('T-005')!.status).toBe('in_progress');
    expect(getTask('T-005')!.targetSessionId).toBe(s.id);
  });

  // === v2.11 输入框上下文：空正文时命名回退到 skill/file + context_json 落库契约锁（审查 Important 补全）===
  // 契约：body='' + context.skills 非空 → applyFirstMessageTitle 截断占位标题为
  //       skills[0].name（TRUNCATE_LIMIT=20 字）；context 完整 JSON.stringify 落 messages.context_json。
  //       body='' + 仅 context.files → title 为 files[0].path 的 basename。
  it('空正文 + context.skills[0].name → 占位标题截断为 skill 名（≤20 字）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    // 占位标题 + title_auto=1（spec D4：applyFirstMessageTitle 守卫条件之一）
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '',
      context: { skills: [{ slug: 'code-reviewer', name: '代码审查' }], files: [] },
    });

    // 1. 占位标题被截断为 skill 名（≤20 字直接保留）
    const after = getSession(s.id)!;
    expect(after.title).toBe('代码审查');
    expect(after.titleAuto).toBe(true);

    // 2. context 完整落库 messages.context_json（可解析回原对象 + 含 slug）
    const row = db
      .prepare('SELECT context_json FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(s.id) as { context_json: string | null };
    expect(row.context_json).not.toBeNull();
    const parsed = JSON.parse(row.context_json!);
    expect(parsed.skills[0].slug).toBe('code-reviewer');
    expect(parsed.skills[0].name).toBe('代码审查');
    expect(parsed.files).toEqual([]);
  });

  it('空正文 + 仅 context.files（无 skills） → 占位标题截断为文件 basename', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '',
      context: { skills: [], files: [{ path: 'src/components/Button.tsx' }] },
    });

    // 占位标题被截断为文件 basename（split('/').pop() = 'Button.tsx'）
    expect(getSession(s.id)!.title).toBe('Button.tsx');

    // context 同样落库
    const row = db
      .prepare('SELECT context_json FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(s.id) as { context_json: string | null };
    expect(row.context_json).not.toBeNull();
    const parsed = JSON.parse(row.context_json!);
    expect(parsed.files[0].path).toBe('src/components/Button.tsx');
  });

  it('空正文 + 仅 context.folders（无 skills/files） → 占位标题回退为文件夹末段名', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '',
      context: { skills: [], files: [], folders: [{ path: 'backend/erp-order' }] },
    });

    expect(getSession(s.id)!.title).toBe('erp-order');

    const row = db
      .prepare('SELECT context_json FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(s.id) as { context_json: string | null };
    expect(row.context_json).not.toBeNull();
    const parsed = JSON.parse(row.context_json!);
    expect(parsed.folders[0].path).toBe('backend/erp-order');
  });

  it('空正文 + context.folders 带尾斜杠 → 占位标题仍取末段名且 files 优先于 folders', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s1 = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    const s2 = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s1.id, 'inst-a', true);
    addSessionMember(s2.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s1.id,
      body: '',
      context: { skills: [], files: [], folders: [{ path: 'docs/design/' }] },
    });
    expect(getSession(s1.id)!.title).toBe('design');

    await sendUserMessage({
      sessionId: s2.id,
      body: '',
      context: {
        skills: [],
        files: [{ path: 'src/index.ts' }],
        folders: [{ path: 'docs/design' }],
      },
    });
    expect(getSession(s2.id)!.title).toBe('index.ts');
  });

  it('空正文 + context 全空（skills:[], files:[]） → titleSource 为空串 → 不改占位', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '',
      context: { skills: [], files: [] },
    });

    // titleSource 走「空串分支」 → applyFirstMessageTitle 内部 truncateForTitle 返回空 → 不写
    expect(getSession(s.id)!.title).toBe('新会话');
  });

  it('非占位标题（title_auto=0） + 空正文 + context.skills → 用户命名不被覆盖', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    // 用户已命名（title_auto=0）——applyFirstMessageTitle 守卫拦截
    const s = insertSession({ workspaceId: 'ws1', title: '我的会话', titleAuto: false });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '',
      context: { skills: [{ slug: 's', name: '代码审查' }], files: [] },
    });

    expect(getSession(s.id)!.title).toBe('我的会话');
  });

  it('有正文 + context → titleSource 用 body（context 不参与命名）；context 仍落库', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, 'inst-a', true);

    const { router } = makeSpyRouter();
    setSessionRouter(router);

    await sendUserMessage({
      sessionId: s.id,
      body: '帮我审查这段代码',
      context: { skills: [{ slug: 's', name: '代码审查' }], files: [] },
    });

    // body 非空 → titleSource = body（不取 skill 名）
    expect(getSession(s.id)!.title).toBe('帮我审查这段代码');

    // context 仍落库
    const row = db
      .prepare('SELECT context_json FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(s.id) as { context_json: string | null };
    expect(row.context_json).not.toBeNull();
  });
});

// === 推送窗口解析回归锁（2026-11-04 主机 P0）===
// 复现：macOS 红绿灯关窗（窗口 #1 销毁，darwin 下 app 存活）→ dock 重新激活走
// app.on('activate') 重建窗口 #2。旧实现经 setSessionMainWindow 注入的模块级
// 引用永远停在窗口 #1：pushMessageRow 判 isDestroyed 后静默丢弃——用户消息
// 落库但 renderer 永不显示；同期 agent 消息行走 stream-relay 的
// BrowserWindow.getAllWindows()[0] 动态解析，正常显示。「同一通道两种窗口
// 解析」即契约漂移，本组用例锁死四通道全部按当前窗口动态解析。
describe('推送窗口解析（窗口销毁重建后不断链）', () => {
  it('窗口重建后 sendUserMessage 的 session:message 推到当前窗口（owner 消息实时可见）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);
    setSessionRouter(makeSpyRouter().router);

    // 旧窗口已销毁摘除（getAllWindows 只含重建后的新窗口）
    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);

    await sendUserMessage({ sessionId: s.id, body: '重建后的第一条' });

    const row = db
      .prepare('SELECT id FROM messages WHERE session_id = ?')
      .get(s.id) as { id: string };
    expect(send).toHaveBeenCalledWith(
      'session:message',
      expect.objectContaining({ id: row.id, sessionId: s.id, sender: 'owner', body: '重建后的第一条' }),
    );
  });

  it('broadcastRuntimeChanged / broadcastSessionListChanged 推到当前窗口', () => {
    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);

    broadcastRuntimeChanged();
    broadcastSessionListChanged();

    expect(send).toHaveBeenCalledWith('agent:runtimeChanged');
    expect(send).toHaveBeenCalledWith('session:listChanged');
  });

  it('getAllWindows 首窗口已销毁 → 静默跳过不抛错（消息仍落库）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def-a', 'A');
    seedMember(db, 'inst-a', 'def-a');
    const s = insertSession({ workspaceId: 'ws1', title: '快速会话' });
    addSessionMember(s.id, 'inst-a', true);
    setSessionRouter(makeSpyRouter().router);

    const destroyed = makeDestroyedWindow();
    installFakeWindows([destroyed]);

    await expect(
      sendUserMessage({ sessionId: s.id, body: '无窗口可达' }),
    ).resolves.toEqual({ readOnly: false });
    expect(destroyed.webContents.send).not.toHaveBeenCalled();
    const rows = db.prepare('SELECT id FROM messages WHERE session_id = ?').all(s.id) as unknown[];
    expect(rows).toHaveLength(1);
  });
});

// === 插件总闸：发消息与只读判定（计划 2026-12-05-plugin-master-switch-agents Task 5；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(d)，R10）===
// 回归锁：目标（既有 pickRoutingTarget 在全成员里选出的那个）所属插件在本工作空间已停用时——
//   - 用户消息：不落库、抛 AgentUnavailableError；目标是队长带「主 agent 」前缀，@ 到的非队长成员不带
//   - 系统 kickoff：不派发、不抛，消息照常落库（warn 留痕）——只是兜底，启动 / 恢复在入口拒绝（R20）
//   - 无队长会话（目标本来就选不出）：行为不变——落库、不派发、不抛
//   - readOnly：成员全部不可用 → true
// 世界：本文件的 ws1 + 夹具（availability-fixture）的插件行 / 启停行 / 定义 / 成员；插件 pg 在 ws1 停用。
describe('插件总闸：发消息与只读判定（2026-12-05 R10）', () => {
  /** inst-x：插件 pg 自带的智能体 X（ws1 里不可用）；inst-y：自定义智能体 Y（可用） */
  const X = 'inst-x';
  const Y = 'inst-y';

  /**
   * 种世界：本文件的 ws1 + 插件 pg（在 ws1 停用）+ 插件智能体定义 X / 自定义定义 Y + 两个成员。
   * 夹具的 seedPluginWithEnablement 固定写 ws-on / ws-off 的启停行（对工作空间有外键），
   * 所以先把这两个工作空间种进来，再用生产门面 setPluginEnabled 让插件在 ws1 停用。
   */
  function seedPluginGateWorld(): void {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedWorkspaces([AV.wsOn, AV.wsOff]);
    seedProvider();
    seedPluginWithEnablement();
    setPluginEnabled(AV.pluginId, 'ws1', false);
    seedPluginAgentDef(AV.pluginDef, 'X');
    seedCustomDef(AV.customDef, 'Y');
    seedGateMember(X, 'ws1', AV.pluginDef);
    seedGateMember(Y, 'ws1', AV.customDef);
  }

  /** 取一次 sendUserMessage 抛出的错误（没抛返回 undefined）——错误类型与文案全等分开断言用 */
  async function errorOf(call: Promise<unknown>): Promise<unknown> {
    return call.then(
      () => undefined,
      (e: unknown) => e,
    );
  }

  /** 会话里已落库的消息正文（rowid 序） */
  function messageBodies(sessionId: string): string[] {
    return (
      getDb().prepare('SELECT body FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId) as Array<{
        body: string;
      }>
    ).map((r) => r.body);
  }

  it('发给不可用队长的用户消息：不落库、抛错（文案带「主 agent」）', async () => {
    seedPluginGateWorld();
    const s = insertSession({ workspaceId: 'ws1', title: '新会话', titleAuto: true });
    addSessionMember(s.id, X, true);
    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const err = await errorOf(sendUserMessage({ sessionId: s.id, body: '你好' }));

    // toThrow(字符串) 只做子串匹配——文案逐字在这里做全等
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(
      '主 agent「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员',
    );
    // 零副作用：消息行没落、没推 renderer、没入启动期补派发队列、没派发、标题与时间戳没动
    expect(messageBodies(s.id)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    expect(__pendingDispatchesForTest()).toEqual([]);
    expect(routeUserChat).not.toHaveBeenCalled();
    expect(getSession(s.id)).toMatchObject({ title: '新会话', titleAuto: true, lastMessageAt: null });
  });

  it('@ 不可用的非队长成员而队长可用：只拒这一条（文案不带「主 agent」）；不 @ 时队长照常派发', async () => {
    seedPluginGateWorld();
    const s = insertSession({ workspaceId: 'ws1', title: '团队会话' });
    addSessionMember(s.id, Y, true); // 队长 Y（可用）
    addSessionMember(s.id, X, false); // 成员 X（所属插件已停用）
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    // 不 @：队长接待，照常落库派发
    await expect(sendUserMessage({ sessionId: s.id, body: '你好' })).resolves.toEqual({ readOnly: false });
    expect(routeUserChat).toHaveBeenCalledTimes(1);
    expect(routeUserChat).toHaveBeenCalledWith(expect.objectContaining({ assignmentId: Y, body: '你好' }));

    // @ X：只拒这一条——不落库、不派发；上一条不受影响
    const err = await errorOf(
      sendUserMessage({ sessionId: s.id, body: '交给 X 做', mentionedInstanceIds: [X] }),
    );
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(
      '「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员',
    );
    expect(messageBodies(s.id)).toEqual(['你好']);
    expect(routeUserChat).toHaveBeenCalledTimes(1);

    // 对照：启用插件后同一个会话里 @ X 照常派发（判定每次现算）
    setPluginEnabled(AV.pluginId, 'ws1', true);
    await expect(
      sendUserMessage({ sessionId: s.id, body: '再交给 X', mentionedInstanceIds: [X] }),
    ).resolves.toEqual({ readOnly: false });
    expect(routeUserChat).toHaveBeenCalledTimes(2);
    expect(routeUserChat).toHaveBeenLastCalledWith(expect.objectContaining({ assignmentId: X }));
    expect(messageBodies(s.id)).toEqual(['你好', '再交给 X']);
  });

  it('系统 kickoff 目标不可用：不派发不抛，消息照常落库', async () => {
    seedPluginGateWorld();
    // 任务执行会话的常见形状：唯一成员是队长（执行者），所属插件已停用
    const s = insertSession({ workspaceId: 'ws1', title: '执行会话' });
    addSessionMember(s.id, X, true);
    const { win, send } = makeFakeWindow();
    installFakeWindows([win]);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);
    vi.mocked(logger.warn).mockClear();

    const body = '【任务启动】#T-900 · 运行中';
    const result = await sendUserMessage({
      sessionId: s.id,
      body,
      systemKickoff: true,
      sourceTaskId: 'T-900',
    });

    // 不派发：router 没被调、也没进启动期补派发队列
    expect(routeUserChat).not.toHaveBeenCalled();
    expect(__pendingDispatchesForTest()).toEqual([]);
    // 不抛；唯一成员不可用 → 会话只读
    expect(result).toEqual({ readOnly: true });
    // 消息照常落库（kickoff 行带任务 id）并推给 renderer
    expect(
      getDb()
        .prepare('SELECT body, task_id FROM messages WHERE session_id = ?')
        .all(s.id),
    ).toEqual([{ body, task_id: 'T-900' }]);
    expect(send).toHaveBeenCalledWith('session:message', expect.objectContaining({ sessionId: s.id, body }));
    // 留痕
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('不可用'),
      expect.objectContaining({ sessionId: s.id, target: X }),
    );
  });

  it('无队长会话：行为不变——落库、不派发、不抛', async () => {
    seedPluginGateWorld();
    // 泛化入口建的会话：成员都不是队长（选不出目标）；其中 X 不可用
    const s = insertSession({ workspaceId: 'ws1', title: '系统会话' });
    addSessionMember(s.id, Y, false);
    addSessionMember(s.id, X, false);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    // 不 @：目标本来就选不出 → 落库、不派发、不抛（有不可用成员也不拒）
    await expect(sendUserMessage({ sessionId: s.id, body: '没人接待' })).resolves.toEqual({ readOnly: false });
    expect(messageBodies(s.id)).toEqual(['没人接待']);
    expect(routeUserChat).not.toHaveBeenCalled();
  });

  it('无队长会话 @ 不可用的成员：目标选得出 → 照「发消息」那句拒绝（非队长，不带前缀）', async () => {
    seedPluginGateWorld();
    const s = insertSession({ workspaceId: 'ws1', title: '系统会话' });
    addSessionMember(s.id, Y, false);
    addSessionMember(s.id, X, false);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    const err = await errorOf(
      sendUserMessage({ sessionId: s.id, body: '交给 X 做', mentionedInstanceIds: [X] }),
    );
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe(
      '「X」所属插件在本工作空间已停用——启用插件后再发送，或 @ 一位可用成员',
    );
    expect(messageBodies(s.id)).toEqual([]);
    expect(routeUserChat).not.toHaveBeenCalled();
  });

  it('readOnly 返回值：成员全不可用 → true', async () => {
    seedPluginGateWorld();
    // 第二个插件智能体 Z（同属停用插件 pg）；无队长会话（选不出目标）+ 成员全部不可用
    seedPluginAgentDef('plugin:pg:z', 'Z');
    seedGateMember('inst-z', 'ws1', 'plugin:pg:z');
    const s = insertSession({ workspaceId: 'ws1', title: '历史会话' });
    addSessionMember(s.id, X, false);
    addSessionMember(s.id, 'inst-z', false);
    const { router, routeUserChat } = makeSpyRouter();
    setSessionRouter(router);

    // 成员都在（members 非空——不是既有的「全部失效」），但全部不可用 → 只读；消息照常落库不派发
    await expect(sendUserMessage({ sessionId: s.id, body: '只读' })).resolves.toEqual({ readOnly: true });
    expect(messageBodies(s.id)).toEqual(['只读']);
    expect(routeUserChat).not.toHaveBeenCalled();

    // 对照：启用插件后同一个会话不再只读（判定每次现算）
    setPluginEnabled(AV.pluginId, 'ws1', true);
    await expect(sendUserMessage({ sessionId: s.id, body: '恢复' })).resolves.toEqual({ readOnly: false });
  });
});
