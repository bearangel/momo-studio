// electron/tests/im/session-ops.test.ts
//
// session-ops（v2.0.0 P1 会话生命周期）纯 SQLite 操作测试。
// v25 Task 6 复核重写（spec 2026-08-31 §3.3/§4.4）：
//   - createSession 带 memberInstanceIds（session_members.instance_id）
//   - deleteSessionOp 级联清理（团队会话保护概念已退役，不再有禁删用例）
//   - getSessionsForWorkspace 过滤 + titleAuto 映射
//   - getSessionMembersInfo 三表 JOIN + is_leader 建会快照锁——
//     含「快照独立性」断言：workspace 默认 agent 指向非 leader 成员时
//     isLeader 仍按快照列，杜绝实现回退到「比 default_agent_instance_id」
// v25 Task 7 双流程（spec §4.4）：
//   - createQuickSession：默认 agent 直达（无默认 throw NoDefaultAgentError）
//   - createCollabSession：单 agent / 团队快照展开 + leader 标记 + title_auto 语义
//   - 团队后续变更不影响已建会话（快照铁律，spec §7 错误处理表「团队编辑」行）
//
// DB 隔离沿用 sessions-repo.test.ts 模式：
//   - process.env.AP_USER_DATA_DIR 指向临时目录
//   - runMigrations() 跑到 v25（workspace_agent_members/session_members.is_leader 存在）
//   - closeDb() 在 afterEach 复位单例；foreign_keys = ON
//   - FK 依赖链：workspaces → agent_definitions → workspace_agent_members
//   - is_leader 经生产 repo.addSessionMember 写入（不绕过生产路径裸拼快照位）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
// 2026-12-10 agent 唤醒可靠性（最终评审 I-1③）：router-service 模块整体 mock——
// 两个清队列钩子换成共享 spy，锁死 deleteSessionOp 必须接线清队列（删掉任一行
// 没有 DB 断言能红，只能在 spy 上翻红）。spy 必须放在 vi.hoisted：mock 工厂对
// 每个导入点各评估一次，工厂内现造的 vi.fn() 是不同实例，session-ops 内部调用
// 不会落到测试断言的那一个上；importOriginal 保住其余导出，本文件其余用例不受影响
const { clearInjectSpy, clearAnswersSpy } = vi.hoisted(() => ({
  clearInjectSpy: vi.fn<(id: string) => void>(),
  clearAnswersSpy: vi.fn<(id: string) => void>(),
}));
vi.mock('../../src/main/agent/router-service', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/agent/router-service')>();
  return {
    ...actual,
    clearPendingCycleInject: clearInjectSpy,
    clearPendingHumanAnswers: clearAnswersSpy,
  };
});
import {
  createSession,
  createQuickSession,
  createCollabSession,
  NoDefaultAgentError,
  renameSession,
  deleteSessionOp,
  getSessionsForWorkspace,
  getSessionMembersInfo,
  sessionMembersReadOnly,
  type SessionMemberInfo,
} from '../../src/main/im/session-ops';
import { createTeam, setLeader, addTeamMember, listTeams } from '../../src/main/agent/team';
import { AgentUnavailableError } from '../../src/main/agent/definition-availability';
import { setPluginEnabled } from '../../src/main/plugin/registry';
// 插件总闸用例的种子（文件末尾「会话类入口」一组）：插件行 / 启停行 / 定义 / 成员取 Task 1 夹具；
// 夹具的 seedMember 与本文件同名的既有 seed 形参不同（本文件的带 db 与 agentUserId），别名区分
import {
  AV,
  seedWorkspaces,
  seedProvider,
  seedPluginWithEnablement,
  seedPluginAgentDef,
  seedCustomDef,
  seedMember as seedGateMember,
} from '../agent/availability-fixture';

const tmpRoot = path.join(os.tmpdir(), `ap-session-ops-${Date.now()}`);

/** 用最小列写入 workspaces 行；defaultAgentInstanceId 缺省 null。仅本测试用。 */
function seedWorkspace(
  db: ReturnType<typeof getDb>,
  id: string,
  defaultAgentInstanceId: string | null = null,
): void {
  db.prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji,
        default_agent_instance_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, 'WS', '', '/tmp', 0, '@owner:s', '📁', defaultAgentInstanceId);
}

/** 写入一条 agent_definitions 行。仅本测试用。 */
function seedAgentDef(
  db: ReturnType<typeof getDb>,
  id: string,
  name: string,
  iconEmoji: string,
): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, model_name, icon_emoji)
     VALUES (?, ?, ?, '1', 'p', 'm', ?)`,
  ).run(id, name, name.toLowerCase(), iconEmoji);
}

/** 写入一条 workspace_agent_members 行（v25 成员制：无 role/parent/enabled）。 */
function seedMember(
  db: ReturnType<typeof getDb>,
  instanceId: string,
  workspaceId: string,
  defId: string,
  agentUserId: string,
  lastRunning: 0 | 1,
): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(instanceId, workspaceId, defId, agentUserId, lastRunning);
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('session-ops', () => {
  it('createSession 写入 sessions 行 + 全部 memberInstanceIds 入会话（titleAuto 默认 false）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'A', '🤖');
    seedAgentDef(db, 'def2', 'B', '🤖');
    // v25 约束：同 ws 同 def 唯一（idx_wam_unique）→ 两成员各用不同 def
    seedMember(db, 'inst1', 'ws1', 'def1', '@bot:s', 1);
    seedMember(db, 'inst2', 'ws1', 'def2', '@bot2:s', 1);

    const row = createSession({
      workspaceId: 'ws1',
      title: '团队讨论',
      memberInstanceIds: ['inst1', 'inst2'],
    });

    expect(row.workspaceId).toBe('ws1');
    expect(row.title).toBe('团队讨论');
    expect(row.kind).toBe('chat');
    expect(row.titleAuto).toBe(false);

    // session_members 已落库（v25 列名 instance_id）
    const memberRows = db
      .prepare('SELECT instance_id FROM session_members WHERE session_id = ? ORDER BY added_at ASC')
      .all(row.id) as Array<{ instance_id: string }>;
    expect(memberRows.map((m) => m.instance_id)).toEqual(['inst1', 'inst2']);
  });

  it('createSession 不指定 memberInstanceIds 视为空成员（不下异常）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    const row = createSession({ workspaceId: 'ws1', title: '空会话' });
    const memberRows = db
      .prepare('SELECT instance_id FROM session_members WHERE session_id = ?')
      .all(row.id) as Array<{ instance_id: string }>;
    expect(memberRows).toEqual([]);
  });

  it('createSession 支持显式 kind=task_execution', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    const row = createSession({
      workspaceId: 'ws1',
      title: '执行任务',
      memberInstanceIds: [],
      kind: 'task_execution',
    });
    expect(row.kind).toBe('task_execution');
  });

  it('renameSession 改 title', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    const row = insertSession({ workspaceId: 'ws1', title: '旧' });
    renameSession(row.id, '新');
    const after = db.prepare('SELECT title FROM sessions WHERE id = ?').get(row.id) as { title: string };
    expect(after.title).toBe('新');
  });

  it('createSession 原子性：成员含不存在 instance_id → 抛错且 sessions 表无残留', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'A', '🤖');
    seedMember(db, 'inst1', 'ws1', 'def1', '@bot:s', 1);
    // 'inst-nope' 不存在 → session_members.instance_id FK 触发异常
    expect(() =>
      createSession({
        workspaceId: 'ws1',
        title: '将失败',
        memberInstanceIds: ['inst1', 'inst-nope'],
      }),
    ).toThrow();

    // 整笔回滚：sessions 表无残留
    const sessionRows = db.prepare('SELECT id FROM sessions').all() as Array<{ id: string }>;
    expect(sessionRows).toEqual([]);
    const memberRows = db.prepare('SELECT instance_id FROM session_members').all() as unknown[];
    expect(memberRows).toEqual([]);
  });

  it('deleteSessionOp 正常删除；cascade 清空 session_members', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'A', '🤖');
    seedMember(db, 'inst1', 'ws1', 'def1', '@bot:s', 1);
    const row = insertSession({ workspaceId: 'ws1', title: 'a' });
    addSessionMember(row.id, 'inst1');

    deleteSessionOp(row.id);
    expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get(row.id)).toBeUndefined();
    expect(
      (db.prepare('SELECT instance_id FROM session_members WHERE session_id = ?').all(row.id) as unknown[])
        .length,
    ).toBe(0);
  });

  it('deleteSessionOp 清人工答复排队与周期注入窗口（接线锁）', () => {
    // 2026-12-10 agent 唤醒可靠性（最终评审 I-1③）：deleteSessionOp 在删会话前
    // 必须清周期注入合批窗口与人工答复排队——两条钩子是模块级内存态，删掉接线
    // 行不会有任何 DB 断言变红，只能靠 spy 锁（mock 装置见文件顶部）。
    const db = getDb();
    seedWorkspace(db, 'ws1');
    const row = insertSession({ workspaceId: 'ws1', title: 'to-delete' });
    clearInjectSpy.mockClear();
    clearAnswersSpy.mockClear();

    deleteSessionOp(row.id);

    expect(clearInjectSpy).toHaveBeenCalledTimes(1);
    expect(clearInjectSpy).toHaveBeenCalledWith(row.id);
    expect(clearAnswersSpy).toHaveBeenCalledTimes(1);
    expect(clearAnswersSpy).toHaveBeenCalledWith(row.id);
    // 会话行照常删除（清队列不减损既有删除行为）
    expect(db.prepare('SELECT id FROM sessions WHERE id = ?').get(row.id)).toBeUndefined();
  });

  it('getSessionsForWorkspace 按 workspace 过滤 + titleAuto 映射；无参返全部', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedWorkspace(db, 'ws-other');

    insertSession({ workspaceId: 'ws1', title: 'a' });
    const autoRow = insertSession({ workspaceId: 'ws1', title: 'b' });
    db.prepare('UPDATE sessions SET title_auto = 1 WHERE id = ?').run(autoRow.id);
    insertSession({ workspaceId: 'ws-other', title: 'c' });

    const list1 = getSessionsForWorkspace('ws1');
    expect(list1).toHaveLength(2);
    expect(list1.every((s) => s.workspaceId === 'ws1')).toBe(true);
    // title_auto 快照列 → summary.titleAuto 布尔映射
    const autoSummary = list1.find((s) => s.id === autoRow.id);
    expect(autoSummary?.titleAuto).toBe(true);
    expect(list1.find((s) => s.title === 'a')?.titleAuto).toBe(false);

    const list2 = getSessionsForWorkspace('ws-other');
    expect(list2).toHaveLength(1);
    expect(list2[0]?.title).toBe('c');

    // 不传参 → 全部 ws
    const listAll = getSessionsForWorkspace();
    expect(listAll.length).toBeGreaterThanOrEqual(3);

    // 未知 ws → 空数组
    expect(getSessionsForWorkspace('ws-nope')).toEqual([]);
  });

  it('getSessionMembersInfo 三表 JOIN：字段齐全、按 added_at 升序、isLeader 读建会快照', () => {
    const db = getDb();
    // 先建 workspace（default 为 NULL——default_agent_instance_id 有 FK，须成员存在后回填）
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'Alpha', '🦊');
    seedAgentDef(db, 'def2', 'Beta', '🐼');
    seedMember(db, 'inst-leader', 'ws1', 'def1', '@leader:s', 1);   // leader，在线
    seedMember(db, 'inst-member', 'ws1', 'def2', '@member:s', 0);   // 非 leader，已停止
    // 快照独立性伏笔：workspace 默认 agent 指向「非 leader」成员 inst-member
    db.prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?')
      .run('inst-member', 'ws1');

    const row = insertSession({ workspaceId: 'ws1', title: 'a' });
    // is_leader 经生产 repo 写入（1/0 两行各一）
    addSessionMember(row.id, 'inst-member', false);  // 先加 member
    addSessionMember(row.id, 'inst-leader', true);   // 后加 leader
    // 注：added_at 同毫秒可能相同 → 显式拉开时间戳（v25 列名 instance_id）
    const setAddedAt = db.prepare(
      'UPDATE session_members SET added_at = ? WHERE session_id = ? AND instance_id = ?',
    );
    setAddedAt.run(1000, row.id, 'inst-member');
    setAddedAt.run(2000, row.id, 'inst-leader');

    const info = getSessionMembersInfo(row.id);
    expect(info).toHaveLength(2);

    // added_at ASC：member 在前；契约九字段逐一断言（vision：def 未配置 provider → false；
    // unavailableReason：非插件定义恒 null——2026-12-05 插件总闸 §3.2 新增，键恒在；
    // sessionModel / configuredModel：没设会话临时模型 → null，def 未配置模型 → null——
    // 2026-12-15 成员级模型配置 §8 新增，键恒在）
    expect(info[0]).toEqual({
      instanceId: 'inst-member',
      agentName: 'Beta',
      iconEmoji: '🐼',
      lastRunning: false,
      isLeader: false,
      vision: false,
      unavailableReason: null,
      sessionModel: null,
      configuredModel: null,
    });
    expect(info[1]).toEqual({
      instanceId: 'inst-leader',
      agentName: 'Alpha',
      iconEmoji: '🦊',
      lastRunning: true,
      isLeader: true,
      vision: false,
      unavailableReason: null,
      sessionModel: null,
      configuredModel: null,
    });

    // 快照独立性锁：默认 agent 指向 inst-member，但其 isLeader 仍按快照 = false；
    // 若实现回退到「比 default_agent_instance_id」，此处两断言同时翻红
    expect(info[0]?.isLeader).toBe(false);
    expect(info[1]?.isLeader).toBe(true);
  });

  it('getSessionMembersInfo 无成员返回空数组（不抛错）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    const row = insertSession({ workspaceId: 'ws1', title: 'empty' });
    expect(getSessionMembersInfo(row.id)).toEqual([]);
  });

  it('getSessionMembersInfo vision：按实际使用的模型同源 resolve（没设成员配置 / 会话临时时即 def 的 provider, model；spec §8）', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    // def-v：预设 vision=true 模型（行缺省 → 预设命中）；def-off：同行显式 0 覆盖；
    // def-plain：未配置 provider（model_provider_id NULL）→ false
    db.prepare(
      `INSERT INTO model_providers
         (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key)
       VALUES ('pv', 'PV', 'https://api.test.com', 'ref', NULL, 0, 'openai', 'openai')`,
    ).run();
    db.prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at, vision)
       VALUES ('pv', 'gpt-4o', 1, 1, 0)`,
    ).run();
    const seedDefWithModel = (id: string, providerId: string | null, modelName: string): void => {
      db.prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, system_prompt, model_name, icon_emoji, model_provider_id)
         VALUES (?, ?, ?, '1', 'p', ?, '🤖', ?)`,
      ).run(id, id, id.toLowerCase(), modelName, providerId);
    };
    seedDefWithModel('def-v', 'pv', 'gpt-5.2');
    seedDefWithModel('def-off', 'pv', 'gpt-4o');
    seedDefWithModel('def-plain', null, 'whatever');
    seedMember(db, 'inst-v', 'ws1', 'def-v', '@v:s', 1);
    seedMember(db, 'inst-off', 'ws1', 'def-off', '@off:s', 1);
    seedMember(db, 'inst-plain', 'ws1', 'def-plain', '@plain:s', 0);

    const row = insertSession({ workspaceId: 'ws1', title: 'vision' });
    addSessionMember(row.id, 'inst-v');
    addSessionMember(row.id, 'inst-off');
    addSessionMember(row.id, 'inst-plain');

    const visionByInstance = Object.fromEntries(
      getSessionMembersInfo(row.id).map((m) => [m.instanceId, m.vision]),
    );
    expect(visionByInstance).toEqual({
      'inst-v': true,   // 预设 vision=true，行缺省 → 预设命中
      'inst-off': false, // DB 行 vision=0 显式覆盖 preset true
      'inst-plain': false, // 未配置 provider → false
    });
  });
});

describe('createQuickSession（spec §4.4）', () => {
  it('有默认 agent：单成员 is_leader=1、title=新会话、title_auto=1', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1'); // default_agent_instance_id 有 FK，须先有成员再回填
    seedAgentDef(db, 'def1', 'Alpha', '🦊');
    seedMember(db, 'inst-default', 'ws1', 'def1', '@default:s', 1);
    db.prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?')
      .run('inst-default', 'ws1');

    const row = createQuickSession('ws1');

    expect(row.workspaceId).toBe('ws1');
    expect(row.title).toBe('新会话');
    expect(row.titleAuto).toBe(true);
    expect(row.kind).toBe('chat');

    // 生产读路径断言：唯一成员即默认 agent，且 is_leader 快照 = 1
    const members = getSessionMembersInfo(row.id);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ instanceId: 'inst-default', isLeader: true });
  });

  it('无默认 agent：throw NoDefaultAgentError（code + message 双契约），零建会副作用', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1'); // default 缺省 null

    let caught: unknown;
    try {
      createQuickSession('ws1');
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(NoDefaultAgentError);
    expect((caught as NoDefaultAgentError).code).toBe('NO_DEFAULT_AGENT');
    // IPC 序列化只保留 message——renderer 靠 message 子串识别（types.d.ts 契约）
    expect((caught as Error).message).toContain('NO_DEFAULT_AGENT');

    expect(db.prepare('SELECT id FROM sessions').all()).toEqual([]);
  });

  it('workspace 不存在：抛明确错误，零建会副作用', () => {
    const db = getDb();
    expect(() => createQuickSession('ws-nope')).toThrow('未找到 workspace');
    expect(db.prepare('SELECT id FROM sessions').all()).toEqual([]);
  });
});

describe('createCollabSession（spec §4.4）', () => {
  function seedSoloWs(): void {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'Alpha', '🦊');
    seedMember(db, 'inst7', 'ws1', 'def1', '@alpha:s', 1);
  }

  it('单 agent 目标：单成员 is_leader=1；实名 title → title_auto=0', () => {
    seedSoloWs();

    const row = createCollabSession('ws1', '规划评审', { type: 'agent', instanceId: 'inst7' });

    expect(row.title).toBe('规划评审');
    expect(row.titleAuto).toBe(false);
    expect(row.kind).toBe('chat');
    const members = getSessionMembersInfo(row.id);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ instanceId: 'inst7', isLeader: true });
  });

  it('title 空/空白视为留空：占位标题 + title_auto=1（与实名差异锁）', () => {
    seedSoloWs();

    for (const emptyTitle of [null, '', '   ']) {
      const row = createCollabSession('ws1', emptyTitle, { type: 'agent', instanceId: 'inst7' });
      expect(row.title).toBe('新会话');
      expect(row.titleAuto).toBe(true);
    }
  });

  it('团队目标：快照展开全部成员，leader 成员 is_leader=1、其余 0', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'Leader', '👑');
    seedAgentDef(db, 'def2', 'Beta', '🐼');
    seedAgentDef(db, 'def3', 'Gamma', '🦊');
    seedMember(db, 'inst-leader', 'ws1', 'def1', '@leader:s', 1);
    seedMember(db, 'inst-a', 'ws1', 'def2', '@beta:s', 1);
    seedMember(db, 'inst-b', 'ws1', 'def3', '@gamma:s', 0); // 建会后才入队（快照外）
    const team = createTeam('ws1', '攻坚组', '👥', ['inst-leader', 'inst-a'], 'inst-leader');

    const row = createCollabSession('ws1', null, { type: 'team', teamId: team.id });

    expect(row.title).toBe('新会话');
    expect(row.titleAuto).toBe(true);
    const members = getSessionMembersInfo(row.id);
    expect(members.map((m) => m.instanceId).sort()).toEqual(['inst-a', 'inst-leader']);
    expect(members.find((m) => m.instanceId === 'inst-leader')?.isLeader).toBe(true);
    expect(members.find((m) => m.instanceId === 'inst-a')?.isLeader).toBe(false);
  });

  it('快照铁律：建会后团队换 leader / 加成员，已建会话 members 不变', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    seedAgentDef(db, 'def1', 'Leader', '👑');
    seedAgentDef(db, 'def2', 'Beta', '🐼');
    seedAgentDef(db, 'def3', 'Gamma', '🦊');
    seedMember(db, 'inst-leader', 'ws1', 'def1', '@leader:s', 1);
    seedMember(db, 'inst-a', 'ws1', 'def2', '@beta:s', 1);
    seedMember(db, 'inst-b', 'ws1', 'def3', '@gamma:s', 0);
    const team = createTeam('ws1', '攻坚组', '👥', ['inst-leader', 'inst-a'], 'inst-leader');

    const row = createCollabSession('ws1', '协作', { type: 'team', teamId: team.id });

    // 生产团队服务改团队（不是裸 UPDATE team_members）
    setLeader(team.id, 'inst-a');
    addTeamMember(team.id, 'inst-b');

    // 前提锁：团队确实变了
    const teamAfter = listTeams('ws1').find((t) => t.id === team.id);
    expect(teamAfter?.leaderInstanceId).toBe('inst-a');
    expect(teamAfter?.members.map((m) => m.instanceId).sort()).toEqual(['inst-a', 'inst-b', 'inst-leader']);

    // 已建会话快照不变：成员集不含 inst-b；is_leader 仍指向建会时 leader
    const members = getSessionMembersInfo(row.id);
    expect(members.map((m) => m.instanceId).sort()).toEqual(['inst-a', 'inst-leader']);
    expect(members.find((m) => m.instanceId === 'inst-leader')?.isLeader).toBe(true);
    expect(members.find((m) => m.instanceId === 'inst-a')?.isLeader).toBe(false);
  });

  it('团队不存在：抛明确错误，零建会副作用', () => {
    const db = getDb();
    seedWorkspace(db, 'ws1');
    expect(() =>
      createCollabSession('ws1', null, { type: 'team', teamId: 'team-404' }),
    ).toThrow('团队不存在');
    expect(db.prepare('SELECT id FROM sessions').all()).toEqual([]);
  });

  it('workspace 不存在：抛明确错误', () => {
    expect(() =>
      createCollabSession('ws-nope', null, { type: 'agent', instanceId: 'inst7' }),
    ).toThrow('未找到 workspace');
  });
});

// === 插件总闸：会话类入口（计划 2026-12-05-plugin-master-switch-agents Task 5；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.3(a)(b)、R10 / R11）===
// 回归锁：所属插件在本工作空间已停用的插件智能体——
//   - createCollabSession：agent 目标 → 拒绝；members 目标含不可用成员（不论是否主 agent）→
//     整笔拒绝（R11：不悄悄剔除）；team 目标队长不可用 → 拒绝，非队长不可用 → 剔除后建。
//     文案全等，拒绝零建会副作用（sessions / session_members 都没有行）
//   - createQuickSession：默认智能体不可用 → NoDefaultAgentError（与未设置同一出口，走现有引导）
//   - sessionMembersReadOnly：空 / 全不可用 → true；有可用成员 → false
//   - 反向对照：插件启用后同一个智能体照常建会（防「判定恒不可用」式误伤）
// 世界：本文件的 ws1 + 夹具（availability-fixture）的插件行 / 启停行 / 定义 / 成员；插件 pg 在 ws1 停用。
describe('会话类入口对不可用的插件智能体（2026-12-05 插件总闸）', () => {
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

  /** 取一次调用抛出的错误（没抛返回 undefined）——错误类型与文案全等分开断言用 */
  function errorOf(call: () => unknown): unknown {
    try {
      call();
      return undefined;
    } catch (e) {
      return e;
    }
  }

  /** 拒绝的零副作用面：sessions 与 session_members 都没有行 */
  function expectNoSessionRows(): void {
    const db = getDb();
    expect(db.prepare('SELECT id FROM sessions').all()).toEqual([]);
    expect(db.prepare('SELECT session_id FROM session_members').all()).toEqual([]);
  }

  it('协作会话 agent 目标不可用 → 拒绝，不建会话', () => {
    seedPluginGateWorld();

    const err = errorOf(() => createCollabSession('ws1', '不可用', { type: 'agent', instanceId: X }));

    // toThrow(字符串) 只做子串匹配——文案逐字在这里做全等
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('「X」所属插件在本工作空间已停用，不能作为会话成员');
    expectNoSessionRows();

    // 对照：插件启用后同一个目标照常建会
    setPluginEnabled(AV.pluginId, 'ws1', true);
    const row = createCollabSession('ws1', '可用', { type: 'agent', instanceId: X });
    expect(getSessionMembersInfo(row.id)).toMatchObject([
      { instanceId: X, isLeader: true, unavailableReason: null },
    ]);
  });

  it('agent 目标的成员行不在：照旧被外键拦下（不是插件那句），零建会副作用', () => {
    seedPluginGateWorld();

    // 这条分支的存在性一直由外键兜底——闸只管「成员行在但不可用」，不改既有报错
    const err = errorOf(() => createCollabSession('ws1', null, { type: 'agent', instanceId: 'inst-nope' }));
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/FOREIGN KEY constraint failed/);
    expect(err).not.toBeInstanceOf(AgentUnavailableError);
    expectNoSessionRows();
  });

  it('协作会话 members 目标含不可用成员 → 整笔拒绝', () => {
    seedPluginGateWorld();
    // 第二个插件智能体 Z（同属停用插件 pg）——锁「名字取第一个不可用的成员」
    const Z = 'inst-z';
    seedPluginAgentDef('plugin:pg:z', 'Z');
    seedGateMember(Z, 'ws1', 'plugin:pg:z');

    // 非队长成员不可用（主 agent Y 可用）→ 整笔拒绝，不是剔除后建（R11）
    const err = errorOf(() =>
      createCollabSession('ws1', null, { type: 'members', instanceIds: [Y, X, Z], leaderInstanceId: Y }),
    );
    expect(err).toBeInstanceOf(AgentUnavailableError);
    // X 与 Z 都不可用：名字取所选成员里第一个不可用的
    expect((err as Error).message).toBe('「X」所属插件在本工作空间已停用，不能作为会话成员');

    // 主 agent 不可用 → 同样拒绝
    const errLeader = errorOf(() =>
      createCollabSession('ws1', null, { type: 'members', instanceIds: [X, Y], leaderInstanceId: X }),
    );
    expect(errLeader).toBeInstanceOf(AgentUnavailableError);
    expect((errLeader as Error).message).toBe('「X」所属插件在本工作空间已停用，不能作为会话成员');

    // 所选次序反过来：第一个不可用的是 Z
    const errZ = errorOf(() =>
      createCollabSession('ws1', null, { type: 'members', instanceIds: [Z, X, Y], leaderInstanceId: Y }),
    );
    expect((errZ as Error).message).toBe('「Z」所属插件在本工作空间已停用，不能作为会话成员');

    // 三次都零建会副作用
    expectNoSessionRows();
  });

  it('协作会话 team 目标：队长不可用 → 拒绝；非队长不可用 → 剔除后建', () => {
    seedPluginGateWorld();

    // 队长 X 不可用 → 拒绝（团队那句，T = 团队名）
    const ledByX = createTeam('ws1', '甲队', '👥', [X, Y], X);
    const err = errorOf(() => createCollabSession('ws1', null, { type: 'team', teamId: ledByX.id }));
    expect(err).toBeInstanceOf(AgentUnavailableError);
    expect((err as Error).message).toBe('团队「甲队」的队长所属插件在本工作空间已停用，无法创建会话');
    expectNoSessionRows();

    // 队长 Y 可用、非队长 X 不可用 → 剔除 X 后建：会话成员只有队长
    const ledByY = createTeam('ws1', '乙队', '👥', [Y, X], Y);
    const row = createCollabSession('ws1', '乙队会话', { type: 'team', teamId: ledByY.id });
    const members = getSessionMembersInfo(row.id);
    expect(members.map((m) => m.instanceId)).toEqual([Y]);
    expect(members[0]).toMatchObject({ isLeader: true, unavailableReason: null });
    // 会话照常挂团队；团队自身的成员关系不动（只剔除会话成员，不改团队）
    expect(row.teamId).toBe(ledByY.id);
    const teamAfter = listTeams('ws1').find((t) => t.id === ledByY.id);
    expect(teamAfter?.members.map((m) => m.instanceId).sort()).toEqual([X, Y].sort());
  });

  it('快速会话：默认智能体不可用 → NoDefaultAgentError', () => {
    seedPluginGateWorld();
    getDb().prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(X, 'ws1');

    const err = errorOf(() => createQuickSession('ws1'));
    expect(err).toBeInstanceOf(NoDefaultAgentError);
    // 与「未设置默认智能体」同一出口：code 与 message 子串契约不变（renderer 据此走引导弹窗）
    expect((err as NoDefaultAgentError).code).toBe('NO_DEFAULT_AGENT');
    expect((err as Error).message).toContain('NO_DEFAULT_AGENT');
    expectNoSessionRows();

    // 对照：插件启用后同一个默认智能体照常建快速会话
    setPluginEnabled(AV.pluginId, 'ws1', true);
    const row = createQuickSession('ws1');
    expect(getSessionMembersInfo(row.id)).toMatchObject([{ instanceId: X, isLeader: true }]);
  });

  it('sessionMembersReadOnly：空 → true；全不可用 → true；有可用成员 → false', () => {
    /** 最小合法成员行；over 覆写个别字段 */
    const member = (over: Partial<SessionMemberInfo> = {}): SessionMemberInfo => ({
      instanceId: 'i',
      agentName: 'A',
      iconEmoji: '',
      lastRunning: true,
      isLeader: false,
      vision: false,
      unavailableReason: null,
      ...over,
    });
    const off = { unavailableReason: 'plugin_disabled' } as const;

    // 空（成员全部失效，既有只读源）→ true
    expect(sessionMembersReadOnly([])).toBe(true);
    // 全不可用 → true
    expect(sessionMembersReadOnly([member(off)])).toBe(true);
    expect(sessionMembersReadOnly([member(off), member({ instanceId: 'j', ...off })])).toBe(true);
    // 有可用成员 → false（可用的排第几、是不是队长都一样）
    expect(sessionMembersReadOnly([member()])).toBe(false);
    expect(sessionMembersReadOnly([member(off), member({ instanceId: 'j' })])).toBe(false);
    expect(sessionMembersReadOnly([member({ instanceId: 'j', isLeader: true }), member(off)])).toBe(false);
    // 旧载荷 / 存量夹具不带该键：缺省 = 可用
    const legacy: SessionMemberInfo = {
      instanceId: 'l', agentName: 'L', iconEmoji: '', lastRunning: false, isLeader: true, vision: false,
    };
    expect(sessionMembersReadOnly([legacy])).toBe(false);
  });

  it('sessionMembersReadOnly 接真库成员：成员全部不可用的会话只读，插件启用后解除', () => {
    seedPluginGateWorld();
    // 泛化入口建的会话不过闸——拿来放一个只有不可用成员的会话
    const onlyX = createSession({ workspaceId: 'ws1', title: '只有 X', memberInstanceIds: [X] });
    const withY = createSession({ workspaceId: 'ws1', title: '带 Y', memberInstanceIds: [X, Y] });

    // 前提自检：X 不可用、Y 可用（判定每次现算，取自 getSessionMembersInfo）
    expect(getSessionMembersInfo(onlyX.id).map((m) => m.unavailableReason)).toEqual(['plugin_disabled']);
    expect(getSessionMembersInfo(withY.id).map((m) => m.unavailableReason)).toEqual(['plugin_disabled', null]);

    expect(sessionMembersReadOnly(getSessionMembersInfo(onlyX.id))).toBe(true);
    expect(sessionMembersReadOnly(getSessionMembersInfo(withY.id))).toBe(false);

    // 启用插件：同一个会话不再只读
    setPluginEnabled(AV.pluginId, 'ws1', true);
    expect(sessionMembersReadOnly(getSessionMembersInfo(onlyX.id))).toBe(false);
  });
});
