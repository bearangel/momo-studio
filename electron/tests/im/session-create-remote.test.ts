// electron/tests/im/session-create-remote.test.ts
//
// session:createRemote 落库形状（远端会话步 3，设计 docs/specs/2026-12-30-remote-session-step2-step3
// §5.2 第 3/4/5 条）——真实 SQLite + 生产端口（createRemoteSessionOpenPorts），hub 层能力
// （status / hubRequest / 镜像登记）用替身：hubRequest 按 method 分流——group.list 回组清单、
// session.open 回建会话应答（连带锁住生产组客户端的接线）。
// 纯逻辑分支（复核九条 / 目标翻译 / 次序 / 错误路径）由 tests/hub/remote-session-open.test.ts
// 以内存替身锁定；本文件锁「生产端口绑到真实仓库后的行形状」：
//   - sessions 行 kind='chat'、无 session_members 行、session_type NULL、title_auto 按标题、
//     last_message_at 被 touch
//   - session_remote_bindings 行 origin='direct'、remote_session_id / node_id / 真组 group_id /
//     workspace_name / agents_json 非空
//   - hubRequest 的 session.open 超时 = 转发超时 15s + 传输余量 60s = 75000
//   - hubRequest reject → 零落库（sessions / session_remote_bindings 均无行）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { PROTOCOL_VERSION, RPC, type GroupInfo, type GroupListRes, type GroupMember } from '../../src/main/hub/protocol';
import { SESSION_RPC, type SessionOpenRes } from '../../src/main/hub/session-wire';
import { createRemoteSession } from '../../src/main/hub/remote-session-open';
import { createRemoteSessionOpenPorts } from '../../src/main/hub/remote-session-open-ports';
const tmpRoot = path.join(os.tmpdir(), `ap-session-create-remote-${Date.now()}`);

/** 用最小列写入 workspaces 行。仅本测试用。 */
function seedWorkspace(db: ReturnType<typeof getDb>, id: string, name: string): void {
  db.prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp', 0, '@owner:s', '📁')`,
  ).run(id, name);
}

/** 写入一条 agent_definitions 行（slug = 名字小写）。仅本测试用。 */
function seedAgentDef(db: ReturnType<typeof getDb>, id: string, name: string): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, model_name)
     VALUES (?, ?, ?, '1', 'p', 'm')`,
  ).run(id, name, name.toLowerCase());
}

/** 写入一条 workspace_agent_members 行（v25 成员制）。仅本测试用。 */
function seedMember(
  db: ReturnType<typeof getDb>,
  instanceId: string,
  workspaceId: string,
  defId: string,
): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(instanceId, workspaceId, defId, '@bot:s');
}

/** 组内成员（协议 GroupMember + 1.16 面的 allowsView——pin 未升前协议包没有该键，
 *  替身按「升 pin 后的线协议形状」给；复核视图读窄投影，这里只是组清单的输入） */
type StubGroupMember = GroupMember & { allowsView?: boolean };

/** 组清单（组内 node-a = 组长自己、node-b = 目标节点，均在线、1.16） */
const GROUPS: GroupListRes & { groups: Array<GroupInfo & { members: StubGroupMember[] }> } = {
  groups: [
    {
      groupId: 'g-1',
      groupName: '山海小队',
      // mode 给基座值（终审修复 B3：组判定改 mode !== 'leader-follower'，缺省 / peer 不列）
      mode: 'leader-follower',
      leaderNodeId: 'node-a',
      members: [
        { nodeId: 'node-a', name: '本机', online: true, protoVer: '1.16.0' },
        { nodeId: 'node-b', name: '工作站', online: true, protoVer: '1.16.0', allowsView: true },
      ],
    },
  ],
};

/** session.open 的成功应答（子节点建会成功后经 hub 透传的形状） */
const OPEN_RES: SessionOpenRes = {
  session: {
    sessionId: 'rs-1',
    title: '新会话',
    agents: [{ slug: 'general-assistant', name: '通用助手', isLeader: true, modelName: null }],
  },
};

/** 生产端口 + hub 替身：status / hubRequest / 镜像登记按 method 分流，其余绑真库。
 *  protocolVersion 覆写为 1.16.0：生产端口返回协议包常量（pin 未升时是 1.15.0），
 *  复核会以「当前版本不支持…」收口——那是 pin 窗口的正确行为（单测按形参覆盖），
 *  本文件锁的是版本门满足后（pin 升级后）的落库形状，所以替身里把自身版本抬过门槛。
 *  hubRequest 走「raw mock + 泛型适配器」两件套（vi.fn 会把泛型实现放宽成非泛型 Mock，
 *  塞不进 RemoteOpenHubCaps 的 `<T>… => Promise<T>` 签名；断言对着 raw mock）。 */
function makePorts(opts: {
  openReject?: Error;
} = {}) {
  const hubRequest = vi.fn(
    async (method: string, _payload: unknown, _timeoutMs?: number): Promise<unknown> => {
      if (method === RPC.group.list) return GROUPS;
      if (method === SESSION_RPC.open) {
        if (opts.openReject !== undefined) throw opts.openReject;
        return OPEN_RES;
      }
      throw new Error(`意外请求: ${method}`);
    },
  );
  const ports = {
    ...createRemoteSessionOpenPorts({
      status: () => ({ state: 'online', hubProtoVer: '1.16.0', clientProtoVer: PROTOCOL_VERSION, nodeId: 'node-a' }),
      hubRequest: <T>(method: string, payload: unknown, timeoutMs?: number): Promise<T> =>
        hubRequest(method, payload, timeoutMs) as Promise<T>,
      mirrorRegistry: (workspaceName?: string) =>
        workspaceName === '真实空间'
          ? [{ id: 1, groupId: 'g-1', targetNodeId: 'node-b', workspaceName: '真实空间', snapshotId: 's1', mirroredAt: 1 }]
          : [],
    }),
    protocolVersion: () => '1.16.0',
  };
  return { ports, hubRequest };
}

describe('session:createRemote 落库形状（真实库 + 生产端口）', () => {
  // DB 隔离沿用 session-ops.test.ts 模式：AP_USER_DATA_DIR 指向临时目录 + runMigrations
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

  it('无标题：sessions 行 chat / 无成员 / session_type NULL / title_auto=1；绑定行 direct / rs-1 / agents_json 非空；超时 75000', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports, hubRequest } = makePorts();
    const row = await createRemoteSession(
      { workspaceId: 'ws1', title: undefined, target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );

    // sessions 行：chat、占位标题、title_auto、session_type NULL、touch 过
    const sessRow = getDb()
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(row.id) as {
      kind: string;
      title: string;
      title_auto: number;
      session_type: string | null;
      last_message_at: number | null;
      workspace_id: string;
    };
    expect(sessRow.workspace_id).toBe('ws1');
    expect(sessRow.kind).toBe('chat');
    expect(sessRow.title).toBe('新会话');
    expect(sessRow.title_auto).toBe(1);
    expect(sessRow.session_type).toBeNull();
    expect(sessRow.last_message_at).not.toBeNull();

    // 无成员行（列表按快速会话归类）
    const memberCount = getDb()
      .prepare('SELECT COUNT(*) AS n FROM session_members WHERE session_id = ?')
      .get(row.id) as { n: number };
    expect(memberCount.n).toBe(0);

    // 绑定行：direct + 对端会话 id + 真组 id + 工作空间名 + 成员快照
    const binding = getDb()
      .prepare('SELECT * FROM session_remote_bindings WHERE session_id = ?')
      .get(row.id) as {
      origin: string;
      remote_session_id: string | null;
      node_id: string | null;
      group_id: string;
      workspace_name: string;
      agents_json: string | null;
      gone: number;
    };
    expect(binding.origin).toBe('direct');
    expect(binding.remote_session_id).toBe('rs-1');
    expect(binding.node_id).toBe('node-b');
    // group_id 是 NOT NULL 列且步 3 恒写真组 id（引擎按 === '' 当「没有组」——不能写成空串）
    expect(binding.group_id).toBe('g-1');
    expect(binding.workspace_name).toBe('真实空间');
    expect(binding.gone).toBe(0);
    expect(binding.agents_json).not.toBeNull();
    const agents = JSON.parse(binding.agents_json!) as Array<{ slug: string; isLeader: boolean }>;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ slug: 'general-assistant', isLeader: true });

    // session.open 的请求与超时（转发超时 15s + 传输余量 60s）
    expect(hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({
        groupId: 'g-1',
        targetNodeId: 'node-b',
        workspaceName: '真实空间',
        target: { agentSlug: 'general-assistant' },
      }),
      75_000,
    );
  });

  it('有标题：title_auto=0、载荷带 title 键', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports, hubRequest } = makePorts();
    const row = await createRemoteSession(
      { workspaceId: 'ws1', title: '投标', target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
      ports,
    );

    const sessRow = getDb().prepare('SELECT title, title_auto FROM sessions WHERE id = ?').get(row.id) as {
      title: string;
      title_auto: number;
    };
    expect(sessRow.title).toBe('投标');
    expect(sessRow.title_auto).toBe(0);
    expect(hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({ title: '投标' }),
      expect.any(Number),
    );
  });

  it('members 目标：agentName 取自真实成员行（getMemberByInstanceId 生产接线）', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'Alpha');
    seedAgentDef(db, 'def2', 'Beta');
    seedMember(db, 'inst1', 'ws1', 'def1');
    seedMember(db, 'inst2', 'ws1', 'def2');

    const { ports, hubRequest } = makePorts();
    await createRemoteSession(
      {
        workspaceId: 'ws1',
        title: undefined,
        target: { type: 'members', instanceIds: ['inst1', 'inst2'], leaderInstanceId: 'inst2' },
        nodeId: 'node-b',
        groupId: 'g-1',
      },
      ports,
    );
    expect(hubRequest).toHaveBeenCalledWith(
      SESSION_RPC.open,
      expect.objectContaining({
        target: {
          team: {
            members: [
              { name: 'Alpha', isLeader: false },
              { name: 'Beta', isLeader: true },
            ],
          },
        },
      }),
      expect.any(Number),
    );
  });

  it('hubRequest reject（session.open 失败）→ 零落库：sessions / session_remote_bindings 均无行', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports } = makePorts({ openReject: new Error('对端建会失败：工作空间不存在') });
    await expect(
      createRemoteSession(
        { workspaceId: 'ws1', title: undefined, target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
        ports,
      ),
    ).rejects.toThrow('对端建会失败：工作空间不存在');

    const sessCount = getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    const bindCount = getDb().prepare('SELECT COUNT(*) AS n FROM session_remote_bindings').get() as { n: number };
    expect(sessCount.n).toBe(0);
    expect(bindCount.n).toBe(0);
  });

  // ── 评审 Important 3：hub 成功后的四步本地写入包进单事务——任一步抛错整体回滚，
  // 不留半写的会话行（此前 insertRemoteBinding 抛会留下一条无绑定的空 chat 行）。──

  it('落库中途失败（insertRemoteBinding 抛）→ 单事务回滚：sessions / session_remote_bindings 零行、错误上抛', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports } = makePorts();
    const fail = (): never => {
      throw new Error('落库在 insertRemoteBinding 阶段失败');
    };
    const failingPorts = { ...ports, insertRemoteBinding: fail };
    await expect(
      createRemoteSession(
        { workspaceId: 'ws1', title: undefined, target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
        failingPorts,
      ),
    ).rejects.toThrow('落库在 insertRemoteBinding 阶段失败');

    const sessCount = getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    const bindCount = getDb().prepare('SELECT COUNT(*) AS n FROM session_remote_bindings').get() as { n: number };
    expect(sessCount.n).toBe(0);
    expect(bindCount.n).toBe(0);
  });

  it('落库中途失败（updateRemoteBinding 抛）→ 单事务回滚：sessions / session_remote_bindings 零行、错误上抛', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports } = makePorts();
    const fail = (): never => {
      throw new Error('落库在 updateRemoteBinding 阶段失败');
    };
    const failingPorts = { ...ports, updateRemoteBinding: fail };
    await expect(
      createRemoteSession(
        { workspaceId: 'ws1', title: undefined, target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
        failingPorts,
      ),
    ).rejects.toThrow('落库在 updateRemoteBinding 阶段失败');

    const sessCount = getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    const bindCount = getDb().prepare('SELECT COUNT(*) AS n FROM session_remote_bindings').get() as { n: number };
    expect(sessCount.n).toBe(0);
    expect(bindCount.n).toBe(0);
  });

  it('落库中途失败（touchSessionLastMessage 抛）→ 单事务回滚：sessions / session_remote_bindings 零行、错误上抛', async () => {
    const db = getDb();
    seedWorkspace(db, 'ws1', '真实空间');
    seedAgentDef(db, 'def1', 'General-Assistant');
    seedMember(db, 'inst1', 'ws1', 'def1');

    const { ports } = makePorts();
    const fail = (): never => {
      throw new Error('落库在 touchSessionLastMessage 阶段失败');
    };
    const failingPorts = { ...ports, touchSessionLastMessage: fail };
    await expect(
      createRemoteSession(
        { workspaceId: 'ws1', title: undefined, target: { type: 'agent', instanceId: 'inst1' }, nodeId: 'node-b', groupId: 'g-1' },
        failingPorts,
      ),
    ).rejects.toThrow('落库在 touchSessionLastMessage 阶段失败');

    const sessCount = getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n: number };
    const bindCount = getDb().prepare('SELECT COUNT(*) AS n FROM session_remote_bindings').get() as { n: number };
    expect(sessCount.n).toBe(0);
    expect(bindCount.n).toBe(0);
  });
});
