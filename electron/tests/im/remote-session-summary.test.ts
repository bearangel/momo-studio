// electron/tests/im/remote-session-summary.test.ts
//
// 远端会话 · 步 1 任务 6：主节点会话摘要的 remote 投影与三处本机闸。
// 锁什么：
//   - remoteInfoOf：无绑定 → null；state（pending / live / gone）；agents 解析
//     （空 / 损坏 / 合法逐字段）；nodeName 经注入 provider（缺省 / 返回 null → null）；
//     groupId 等字段还原（节点直连路由空串）。
//   - 两处摘要构造（getSessionsForWorkspace 与 session:createCollab IPC 的 toSummary）
//     对同一个远端会话的 remote 与 readOnly 逐字段相同；readOnly 翻转
//     （绑定会话即使关联非终态 out 任务也为 false；未绑定 out 会话仍 true）。
//   - 三处闸 + 一处摘要：sendUserMessage / setSessionModelOverride /
//     session:updateTarget / session:command 对绑定会话各自的人话拒绝且零写入；
//     未绑定会话行为与改前相同；remoteOrigin:true（子节点应答器路径）不被拦。
//
// 保真度：真库（迁移之后的真实 schema）+ 真服务函数 + 真 handler（ipcMain.handle 捕获后
// 直接调用）+ 真推送链（假窗口）。只替身 electron / 日志 / runtime-registry 重配置入口。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { ipcHandlers, reconfigureSpies } = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  reconfigureSpies: {
    reconfigureMemberRuntime: vi.fn(async () => [] as string[]),
    reconfigureScopeRuntime: vi.fn(() => Promise.resolve(true)),
  },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  return { ...actual, ...reconfigureSpies };
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import {
  insertSession,
  listSessionMembers,
} from '../../src/main/storage/sessions/repo';
import { insertMessage, listMessagesBySession } from '../../src/main/storage/messages/repo';
import { insertTask, updateTask } from '../../src/main/storage/tasks/repo';
import {
  insertRemoteBinding,
  updateRemoteBinding,
} from '../../src/main/storage/sessions/remote-bindings';
import { upsertRemoteOwner } from '../../src/main/storage/sessions/remote-owners';
import {
  setSessionModelOverride,
  getSessionsForWorkspace,
  createCollabSession,
  type SessionSummary,
} from '../../src/main/im/session-ops';
import { sendUserMessage } from '../../src/main/im/session-service';
import { registerSessionIpcHandlers } from '../../src/main/im/session.ipc.handlers';
import {
  remoteInfoOf,
  setRemoteNodeNameProvider,
  type SessionRemoteInfo,
} from '../../src/main/im/remote-session-summary';
import { __setElectronApisForTest } from '../../src/main/electron-access';

const WS = 'ws-remote-summary';
const WS_NAME = '测试空间';
const NODE_ID = 'node-worker';
const PROVIDER_ID = 'prov-summary';
const MEMBER_MOMO = 'm-summary-momo';
const MEMBER_CODER = 'm-summary-coder';

let tmpRoot = '';

/** 捕获推送到 renderer 的 'session:message'（随落库实时推送的系统行） */
const pushed: Array<[string, unknown]> = [];

const secrets = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) {
    secrets.set(k, v);
  },
  async getSecret(k) {
    return secrets.get(k) ?? null;
  },
  async deleteSecret(k) {
    secrets.delete(k);
  },
};

function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, '', '/tmp/ws-summary', 0, '@owner:s', '📁')`,
  ).run(WS, WS_NAME);
  db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, 'openai', NULL, NULL)`,
  ).run(PROVIDER_ID, '测试供应商', 'https://prov.test/v1', `provider.${PROVIDER_ID}.api_key`);
  secrets.set(`provider.${PROVIDER_ID}.api_key`, 'k-test');

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, NULL)`,
  );
  seedDef.run('def-summary-momo', 'Momo', 'momo', PROVIDER_ID, 'glm-4.7');
  seedDef.run('def-summary-coder', 'Coder', 'coder', PROVIDER_ID, 'glm-4.7');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 0)`,
  );
  seedMember.run(MEMBER_MOMO, WS, 'def-summary-momo', 'agent-summary-momo');
  seedMember.run(MEMBER_CODER, WS, 'def-summary-coder', 'agent-summary-coder');
}

function newSession(title: string): string {
  return insertSession({ workspaceId: WS, title, kind: 'chat' }).id;
}

function newChatWithMember(title: string, instanceId = MEMBER_MOMO): string {
  return createCollabSession(WS, title, { type: 'agent', instanceId }).id;
}

function bind(
  sessionId: string,
  over?: Partial<Parameters<typeof insertRemoteBinding>[0]>,
): void {
  insertRemoteBinding({
    sessionId,
    origin: 'delegation',
    nodeId: NODE_ID,
    groupId: 'g-1',
    workspaceName: WS_NAME,
    ...over,
  });
}

/** 关联一条非终态 out 任务（tracking 态的输入） */
function attachOutTask(sessionId: string, status: 'in_progress' | 'completed' = 'in_progress'): void {
  const t = insertTask({
    workspaceId: WS,
    title: '外派任务',
    creatorUserId: '@owner:s',
    status,
    executionSessionId: sessionId,
  });
  updateTask(t.id, { delegationRole: 'out' });
}

function messageCount(sessionId: string): number {
  return (
    getDb().prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sessionId) as {
      n: number;
    }
  ).n;
}

function tempOverrideCount(sessionId: string): number {
  return (
    getDb()
      .prepare('SELECT COUNT(*) AS n FROM session_model_overrides WHERE session_id = ?')
      .get(sessionId) as { n: number }
  ).n;
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-remote-summary-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();

  pushed.length = 0;
  ipcHandlers.clear();
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [
        {
          isDestroyed: () => false,
          webContents: {
            send: (channel: string, ...args: unknown[]) => {
              pushed.push([channel, args[0]]);
            },
          },
        },
      ],
    },
  });
  registerSessionIpcHandlers();
});

afterEach(() => {
  setRemoteNodeNameProvider(null);
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── remoteInfoOf ────────────────────────────────────────────────────────────

describe('remoteInfoOf：会话摘要的远端投影', () => {
  it('无绑定 → null', () => {
    const sid = newSession('本地会话');
    expect(remoteInfoOf(sid)).toBeNull();
    expect(remoteInfoOf('不存在的会话')).toBeNull();
  });

  it('state：remoteSessionId 空 → pending；有值 → live；gone 优先 → gone', () => {
    const pending = newSession('待定位');
    bind(pending);
    expect(remoteInfoOf(pending)?.state).toBe('pending');

    const emptyStr = newSession('空串对端 id');
    bind(emptyStr);
    updateRemoteBinding(emptyStr, { remoteSessionId: '' });
    expect(remoteInfoOf(emptyStr)?.state).toBe('pending');

    const live = newSession('已定位');
    bind(live);
    updateRemoteBinding(live, { remoteSessionId: 'remote-1' });
    expect(remoteInfoOf(live)?.state).toBe('live');

    const gone = newSession('对端已删');
    bind(gone);
    updateRemoteBinding(gone, { remoteSessionId: 'remote-2', gone: true });
    expect(remoteInfoOf(gone)?.state).toBe('gone');

    const gonePending = newSession('对端已删且未定位');
    bind(gonePending);
    updateRemoteBinding(gonePending, { gone: true });
    expect(remoteInfoOf(gonePending)?.state).toBe('gone');
  });

  it('agents：null / [] / 损坏 JSON / 非数组 → []；合法 JSON 逐字段还原', () => {
    const sid = newSession('agents');
    bind(sid);
    expect(remoteInfoOf(sid)?.agents).toEqual([]);

    updateRemoteBinding(sid, { agentsJson: '[]' });
    expect(remoteInfoOf(sid)?.agents).toEqual([]);

    updateRemoteBinding(sid, { agentsJson: '{损坏' });
    expect(remoteInfoOf(sid)?.agents).toEqual([]);

    updateRemoteBinding(sid, { agentsJson: '{"slug":"x"}' });
    expect(remoteInfoOf(sid)?.agents).toEqual([]);

    const agents = [
      { slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5.2' },
      { slug: 'worker', name: '组员', isLeader: false, modelName: null },
    ];
    updateRemoteBinding(sid, { agentsJson: JSON.stringify(agents) });
    expect(remoteInfoOf(sid)?.agents).toEqual(agents);
  });

  it('nodeName 取自注入 provider；provider 为 null 或返回 null → null；nodeId 为空不调用', () => {
    const sid = newSession('节点名');
    bind(sid);

    const seen: string[] = [];
    setRemoteNodeNameProvider((nodeId) => {
      seen.push(nodeId);
      return nodeId === NODE_ID ? '研发工作站' : null;
    });
    expect(remoteInfoOf(sid)?.nodeName).toBe('研发工作站');
    expect(seen).toEqual([NODE_ID]);

    setRemoteNodeNameProvider(() => null);
    expect(remoteInfoOf(sid)?.nodeName).toBeNull();

    setRemoteNodeNameProvider(null);
    expect(remoteInfoOf(sid)?.nodeName).toBeNull();

    const noNode = newSession('无节点');
    bind(noNode, { nodeId: null });
    let called = 0;
    setRemoteNodeNameProvider((nodeId) => {
      called += 1;
      return nodeId;
    });
    expect(remoteInfoOf(noNode)?.nodeName).toBeNull();
    expect(called).toBe(0);
  });

  it('groupId 等于绑定行的 group_id；节点直连路由为空串；其余字段还原', () => {
    const sid = newSession('字段还原');
    bind(sid, {
      origin: 'delegation',
      nodeId: NODE_ID,
      groupId: 'g-42',
      workspaceName: '投标项目部',
    });
    updateRemoteBinding(sid, { remoteSessionId: 'remote-42' });
    expect(remoteInfoOf(sid)).toEqual({
      origin: 'delegation',
      groupId: 'g-42',
      nodeId: NODE_ID,
      nodeName: null,
      workspaceName: '投标项目部',
      state: 'live',
      agents: [],
    });

    const direct = newSession('节点直连');
    bind(direct, { origin: 'direct', groupId: '', workspaceName: '投标项目部' });
    const info = remoteInfoOf(direct);
    expect(info?.origin).toBe('direct');
    expect(info?.groupId).toBe('');
  });
});

// ─── 摘要构造契约 / readOnly 翻转 ──────────────────────────────────────────────

describe('会话摘要的 remote 与 readOnly', () => {
  it('getSessionsForWorkspace 与 session:createCollab IPC 对同一远端会话的 remote / readOnly 逐字段相同', async () => {
    setRemoteNodeNameProvider((nodeId) => (nodeId === NODE_ID ? '研发工作站' : null));
    const sessionOps = await import('../../src/main/im/session-ops');
    const actualCreate = sessionOps.createCollabSession;
    const spy = vi.spyOn(sessionOps, 'createCollabSession').mockImplementation((wsId, title, target, opts) => {
      const row = actualCreate(wsId, title, target, opts);
      insertRemoteBinding({
        sessionId: row.id,
        origin: 'delegation',
        nodeId: NODE_ID,
        groupId: 'g-1',
        workspaceName: WS_NAME,
      });
      updateRemoteBinding(row.id, {
        remoteSessionId: 'remote-contract',
        agentsJson: JSON.stringify([
          { slug: 'momo', name: 'Momo', isLeader: true, modelName: 'glm-4.7' },
        ]),
      });
      return row;
    });
    try {
      const created = (await ipcHandlers.get('session:createCollab')!({} as never, WS, '远端会话', {
        type: 'agent',
        instanceId: MEMBER_MOMO,
      })) as SessionSummary;
      const listed = getSessionsForWorkspace(WS).find((s) => s.id === created.id)!;

      const expectedRemote: SessionRemoteInfo = {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: NODE_ID,
        nodeName: '研发工作站',
        workspaceName: WS_NAME,
        state: 'live',
        agents: [{ slug: 'momo', name: 'Momo', isLeader: true, modelName: 'glm-4.7' }],
      };
      expect(created.remote).toEqual(expectedRemote);
      expect(listed.remote).toEqual(created.remote);
      expect(listed.readOnly).toBe(created.readOnly);
      expect(created.readOnly).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('readOnly 翻转：绑定会话关联非终态 out 任务仍为 false；未绑定 out 会话仍为 true', () => {
    const bound = newSession('绑定跟踪会话');
    const unbound = newSession('未绑定跟踪会话');
    bind(bound);
    attachOutTask(bound);
    attachOutTask(unbound);

    const list = getSessionsForWorkspace(WS);
    const boundSummary = list.find((s) => s.id === bound)!;
    const unboundSummary = list.find((s) => s.id === unbound)!;
    expect(boundSummary.remote).not.toBeNull();
    expect(boundSummary.readOnly).toBe(false);
    expect(unboundSummary.remote).toBeNull();
    expect(unboundSummary.readOnly).toBe(true);
  });

  it('本地会话摘要 remote 为 null', () => {
    const sid = newSession('普通会话');
    const summary = getSessionsForWorkspace(WS).find((s) => s.id === sid)!;
    expect(summary.remote).toBeNull();
    expect(summary.readOnly).toBe(false);
  });

  it('getSessionsForWorkspace 批量投影：绑定清单恰调一次、单行查询零次，三条摘要的 remote 逐字段正确', async () => {
    const boundA = newSession('绑定 A');
    const boundB = newSession('绑定 B');
    const plain = newSession('未绑定');
    bind(boundA, { origin: 'delegation', groupId: 'g-a', nodeId: 'node-a', workspaceName: '空间 A' });
    updateRemoteBinding(boundA, {
      remoteSessionId: 'remote-a',
      agentsJson: JSON.stringify([
        { slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5.2' },
      ]),
    });
    bind(boundB, { origin: 'direct', groupId: '', nodeId: null, workspaceName: '空间 B' });
    updateRemoteBinding(boundB, { gone: true });
    setRemoteNodeNameProvider((nodeId) => (nodeId === 'node-a' ? '节点 A' : null));

    const bindingsRepo = await import('../../src/main/storage/sessions/remote-bindings');
    const listSpy = vi.spyOn(bindingsRepo, 'listRemoteBindings');
    const getSpy = vi.spyOn(bindingsRepo, 'getRemoteBinding');
    try {
      const summaries = getSessionsForWorkspace(WS);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(getSpy).not.toHaveBeenCalled();

      const byId = new Map(summaries.map((s) => [s.id, s]));
      expect(byId.get(boundA)!.remote).toEqual({
        origin: 'delegation',
        groupId: 'g-a',
        nodeId: 'node-a',
        nodeName: '节点 A',
        workspaceName: '空间 A',
        state: 'live',
        agents: [{ slug: 'leader', name: '队长', isLeader: true, modelName: 'gpt-5.2' }],
      });
      expect(byId.get(boundB)!.remote).toEqual({
        origin: 'direct',
        groupId: '',
        nodeId: null,
        nodeName: null,
        workspaceName: '空间 B',
        state: 'gone',
        agents: [],
      });
      expect(byId.get(plain)!.remote).toBeNull();
    } finally {
      listSpy.mockRestore();
      getSpy.mockRestore();
    }
  });
});

// ─── 四处本机闸 ──────────────────────────────────────────────────────────────

describe('远端绑定会话的本机闸', () => {
  it('sendUserMessage：绑定会话（即使有非终态 out 任务）抛「远端会话不能在本机发送」，零写入', async () => {
    const sid = newChatWithMember('远端会话');
    bind(sid);
    attachOutTask(sid);

    await expect(sendUserMessage({ sessionId: sid, body: '你好' })).rejects.toThrow(
      '远端会话不能在本机发送',
    );
    expect(messageCount(sid)).toBe(0);
    expect(pushed).toEqual([]);
  });

  it('sendUserMessage：未绑定 out 会话保持旧闸文案（行为与改前相同）', async () => {
    const sid = newChatWithMember('未绑定跟踪会话');
    attachOutTask(sid);

    await expect(sendUserMessage({ sessionId: sid, body: '你好' })).rejects.toThrow(
      '只读跟踪会话：操作经请求面板进行',
    );
    expect(messageCount(sid)).toBe(0);
  });

  it('sendUserMessage：未绑定普通会话照常发送并落库', async () => {
    const sid = newSession('普通会话');
    await expect(sendUserMessage({ sessionId: sid, body: '普通消息' })).resolves.toEqual({
      readOnly: true,
    });
    expect(messageCount(sid)).toBe(1);
  });

  it('setSessionModelOverride：绑定会话抛「远端会话的模型由对端配置决定，不能切换」，零写入', () => {
    const sid = newChatWithMember('远端模型会话');
    bind(sid);
    attachOutTask(sid);

    expect(() =>
      setSessionModelOverride({
        sessionId: sid,
        instanceIds: [MEMBER_MOMO],
        model: { providerId: PROVIDER_ID, modelName: 'glm-4.7' },
      }),
    ).toThrow('远端会话的模型由对端配置决定，不能切换');
    expect(tempOverrideCount(sid)).toBe(0);
    expect(messageCount(sid)).toBe(0);
    expect(pushed).toEqual([]);
  });

  it('setSessionModelOverride：未绑定 out 会话保持旧只读文案；未绑定普通会话照常切换', () => {
    const unboundOut = newChatWithMember('未绑定跟踪会话');
    attachOutTask(unboundOut);
    expect(() =>
      setSessionModelOverride({
        sessionId: unboundOut,
        instanceIds: [MEMBER_MOMO],
        model: { providerId: PROVIDER_ID, modelName: 'glm-4.7' },
      }),
    ).toThrow('只读会话（委派跟踪）不支持切换模型');
    expect(tempOverrideCount(unboundOut)).toBe(0);

    const normal = newChatWithMember('普通会话');
    insertMessage({ sessionId: normal, sender: 'owner', eventType: 'm.room.message', body: '你好' });
    setSessionModelOverride({
      sessionId: normal,
      instanceIds: [MEMBER_MOMO],
      model: { providerId: PROVIDER_ID, modelName: 'glm-4.8' },
    });
    expect(tempOverrideCount(normal)).toBe(1);
  });

  it('session:updateTarget：绑定会话抛「远端会话不能更换对象」，零写入', async () => {
    const sid = newChatWithMember('远端换对象');
    bind(sid);
    const before = listSessionMembers(sid);

    await expect(
      ipcHandlers.get('session:updateTarget')!({} as never, sid, {
        type: 'members',
        instanceIds: [MEMBER_MOMO, MEMBER_CODER],
        leaderInstanceId: MEMBER_CODER,
      }),
    ).rejects.toThrow('远端会话不能更换对象');
    expect(listSessionMembers(sid)).toEqual(before);
  });

  it('session:updateTarget：未绑定空会话照常换对象（行为与改前相同，remote 为 null）', async () => {
    const sid = newChatWithMember('普通空会话');
    const summary = (await ipcHandlers.get('session:updateTarget')!({} as never, sid, {
      type: 'members',
      instanceIds: [MEMBER_MOMO, MEMBER_CODER],
      leaderInstanceId: MEMBER_CODER,
    })) as SessionSummary;

    expect(summary.remote).toBeNull();
    expect(summary.readOnly).toBe(false);
    expect(listSessionMembers(sid).map((m) => m.instanceId).sort()).toEqual(
      [MEMBER_MOMO, MEMBER_CODER].sort(),
    );
  });

  it('session:command：绑定会话抛「远端会话不支持斜杠命令」，零写入', async () => {
    const sid = newChatWithMember('远端命令');
    bind(sid);
    insertMessage({ sessionId: sid, sender: 'owner', eventType: 'm.room.message', body: '已有消息' });

    await expect(
      ipcHandlers.get('session:command')!({} as never, sid, 'compact'),
    ).rejects.toThrow('远端会话不支持斜杠命令');
    expect(messageCount(sid)).toBe(1);
    const compactions = getDb()
      .prepare('SELECT COUNT(*) AS n FROM session_compactions WHERE session_id = ?')
      .get(sid) as { n: number };
    expect(compactions.n).toBe(0);
  });

  it('session:command：未绑定会话行为与改前相同（未知命令仍报未知命令）', async () => {
    const sid = newChatWithMember('普通会话');
    await expect(
      ipcHandlers.get('session:command')!({} as never, sid, 'nonexistent'),
    ).rejects.toThrow('未知命令: /nonexistent');
  });

  it('remoteOrigin:true（子节点应答器路径）：登记会话不被拦，照常发送落库', async () => {
    const sid = newSession('登记会话');
    upsertRemoteOwner({ sessionId: sid, ownerNodeId: 'node-main', groupId: 'g-1' });

    await expect(
      sendUserMessage({
        sessionId: sid,
        body: '远端来的消息',
        messageId: 'msg-remote-origin-1',
        remoteOrigin: true,
      }),
    ).resolves.toEqual({ readOnly: true });

    const rows = listMessagesBySession(sid);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'msg-remote-origin-1',
      sender: 'owner',
      source: 'hub',
      body: '远端来的消息',
    });
  });

  it('remoteOrigin:true 不能绕过绑定会话的发送闸：抛「远端会话不能在本机发送」，消息零落库', async () => {
    const sid = newChatWithMember('绑定会话');
    bind(sid);

    await expect(
      sendUserMessage({
        sessionId: sid,
        body: '伪造远端来源',
        messageId: 'msg-bound-remote-origin',
        remoteOrigin: true,
      }),
    ).rejects.toThrow('远端会话不能在本机发送');
    expect(messageCount(sid)).toBe(0);
    expect(pushed).toEqual([]);
  });
});
