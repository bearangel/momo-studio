// M5.3 委派建会端口真 DB 回归锁——wireDelegationRunnerPorts 的 createDelegatedSession
// 多成员/单成员两形态 + resolveAgentInstanceByNameProduct 按名解析。
// 与 delegation-ports.test 的差别：session-ops 不 mock（建会 SQL 形状是本文件的
// 被测面——session_members 行、is_leader 快照位、kind 落值）；仍只 mock 进程边界
// （electron / session-service / router-bootstrap / logger）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../src/main/im/session-service', () => ({
  sendUserMessage: vi.fn(async () => undefined),
  broadcastSessionListChanged: vi.fn(),
  // 终审修复 B2：createDelegatedSession 建会后还要做无团多成员 leader 基础作用域重配
  //（与两个 IPC handler、子节点 session.open 同口径）；本文件整模块替身，判定面
  //（多成员才调）由 session-update-target.test.ts 的共享函数锁把守，这里只锁调用接线
  maybeReconfigureBaseLeader: vi.fn(),
}));
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: vi.fn(() => null),
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { createWorkspace } from '../../src/main/workspace/crud';
import { addMember, saveAgentDefinition } from '../../src/main/agent/crud';
import type { AgentDefinition } from '../../src/main/agent/types';
import { wireDelegationRunnerPorts, resolveAgentInstanceByNameProduct } from '../../src/main/hub/delegation-ports';
import { broadcastSessionListChanged, maybeReconfigureBaseLeader } from '../../src/main/im/session-service';
// logger 模块在本文件被整模块替身（顶部 vi.mock）——导入拿到的是替身对象，收尾兜底
// 用例（复审后小项 ①）用它断言恰一条 warn
import { logger } from '../../src/main/logger';

let tmpRoot = '';
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-delegation-session-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
});

function makeDef(name: string): AgentDefinition {
  return {
    id: `def-${name}`,
    name,
    slug: name.toLowerCase(),
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: `你是 ${name}`,
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: 'glm-5.3',
  };
}

async function seedWorkspace(name: string, agentNames: string[]): Promise<string> {
  const ws = await createWorkspace(
    { name, directoryPath: path.join(tmpRoot, `wsdir-${randomUUID().slice(0, 8)}`) },
    'owner',
  );
  for (const n of agentNames) {
    saveAgentDefinition(makeDef(n));
    await addMember(ws.id, `def-${n}`, `@${n}:localhost`);
  }
  return ws.id;
}

function ports() {
  return wireDelegationRunnerPorts({
    clientGetter: () => null,
    selfNodeId: () => null,
    settings: () => ({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 }),
  });
}

interface SessionMemberRow {
  instance_id: string;
  is_leader: number;
}

function sessionMembers(sessionId: string): SessionMemberRow[] {
  return getDb()
    .prepare('SELECT instance_id, is_leader FROM session_members WHERE session_id = ? ORDER BY rowid ASC')
    .all(sessionId) as SessionMemberRow[];
}

function sessionKind(sessionId: string): string {
  const row = getDb()
    .prepare('SELECT kind FROM sessions WHERE id = ?')
    .get(sessionId) as { kind: string };
  return row.kind;
}

describe('resolveAgentInstanceByNameProduct（M5.3 按名解析）', () => {
  it('按 agentName 匹配目标 ws 成员表；异空间同名成员不串台；无匹配 → null', async () => {
    const wsA = await seedWorkspace('ws-a', ['PM', 'Coder']);
    const wsB = await seedWorkspace('ws-b', ['PM']);

    const pmA = resolveAgentInstanceByNameProduct(wsA, 'PM');
    const coderA = resolveAgentInstanceByNameProduct(wsA, 'Coder');
    const pmB = resolveAgentInstanceByNameProduct(wsB, 'PM');
    expect(pmA).toBeTruthy();
    expect(coderA).toBeTruthy();
    expect(pmA).not.toBe(coderA);
    // 同名成员跨空间是不同实例（按目标 ws 成员表隔离，不串台）
    expect(pmB).toBeTruthy();
    expect(pmB).not.toBe(pmA);
    expect(resolveAgentInstanceByNameProduct(wsA, 'QA')).toBeNull();
    // 大小写敏感（精确匹配口径与镜像按名对齐一致）
    expect(resolveAgentInstanceByNameProduct(wsA, 'pm')).toBeNull();
  });
});

describe('createDelegatedSession 单 agent 委派会话 kind（2026-11-19 实机回归）', () => {
  it('单 agent 委派 → 建 task_execution 会话（此前漏传 kind → chat，执行 agent 无任务上下文、两段式验收永不发生）', async () => {
    const wsId = await seedWorkspace('ws-kind', ['Solo']);
    const solo = resolveAgentInstanceByNameProduct(wsId, 'Solo')!;
    const sid = ports().createDelegatedSession({
      workspaceId: wsId,
      title: '帮我写作选题',
      memberInstanceId: solo,
    });
    const row = getDb().prepare('SELECT kind FROM sessions WHERE id = ?').get(sid) as { kind: string };
    expect(row.kind).toBe('task_execution');
  });
});

describe('createDelegatedSession 会话列表广播（外派会话实时可见）', () => {
  beforeEach(() => {
    vi.mocked(broadcastSessionListChanged).mockClear();
  });

  it('单 agent 建会 → 广播 session:listChanged（否则停留 IM 视图看不到新会话，切走再切回才出现）', async () => {
    const wsId = await seedWorkspace('ws-bcast', ['Solo']);
    const solo = resolveAgentInstanceByNameProduct(wsId, 'Solo')!;
    ports().createDelegatedSession({
      workspaceId: wsId,
      title: '单 agent 外派',
      memberInstanceId: solo,
    });
    expect(broadcastSessionListChanged).toHaveBeenCalledTimes(1);
  });

  it('多成员建会 → 广播 session:listChanged（团队外派同口径）', async () => {
    const wsId = await seedWorkspace('ws-bcast-t', ['L', 'M']);
    const ids = ['L', 'M'].map((n) => resolveAgentInstanceByNameProduct(wsId, n)!);
    ports().createDelegatedSession({
      workspaceId: wsId,
      title: '团队外派',
      members: ids.map((id, i) => ({ instanceId: id, isLeader: i === 0 })),
    });
    expect(broadcastSessionListChanged).toHaveBeenCalledTimes(1);
  });

  it('建会抛错（成员越集等）→ 不广播', async () => {
    const wsId = await seedWorkspace('ws-bcast-x', ['Solo']);
    expect(() =>
      ports().createDelegatedSession({
        workspaceId: wsId,
        title: '坏成员',
        memberInstanceId: 'no-such-instance',
      }),
    ).toThrow();
    expect(broadcastSessionListChanged).not.toHaveBeenCalled();
  });

  // 终审修复 B2：建会收尾第二步——无团多成员 leader 基础作用域重配（此前 M5.3
  // 缺这一步，leader 池热起时队长整个会话生命周期拿不到派发面）
  it('单 agent 与多成员建会 → 都调 maybeReconfigureBaseLeader（多成员判定在函数内部）；建会抛错 → 不调', async () => {
    const wsId = await seedWorkspace('ws-bcast-b2', ['Solo', 'L', 'M']);
    vi.mocked(maybeReconfigureBaseLeader).mockClear();
    const solo = resolveAgentInstanceByNameProduct(wsId, 'Solo')!;
    ports().createDelegatedSession({
      workspaceId: wsId,
      title: '单 agent 外派',
      memberInstanceId: solo,
    });
    expect(maybeReconfigureBaseLeader).toHaveBeenCalledTimes(1);
    const ids = ['L', 'M'].map((n) => resolveAgentInstanceByNameProduct(wsId, n)!);
    ports().createDelegatedSession({
      workspaceId: wsId,
      title: '团队外派',
      members: ids.map((id, i) => ({ instanceId: id, isLeader: i === 0 })),
    });
    expect(maybeReconfigureBaseLeader).toHaveBeenCalledTimes(2);

    vi.mocked(maybeReconfigureBaseLeader).mockClear();
    vi.mocked(broadcastSessionListChanged).mockClear();
    expect(() =>
      ports().createDelegatedSession({
        workspaceId: wsId,
        title: '坏成员',
        memberInstanceId: 'no-such-instance',
      }),
    ).toThrow();
    expect(maybeReconfigureBaseLeader).not.toHaveBeenCalled();
    expect(broadcastSessionListChanged).not.toHaveBeenCalled();
  });

  // 复审后小项 ①：收尾重配各自兜底——会话已建、广播已发，重配抛错再上抛会让本次
  // 委派整体失败（执行方把委派重来一遍、再建一个会话）。失败只留一条 warn、建会生效。
  it('maybeReconfigureBaseLeader 抛错 → createDelegatedSession 照常返回（会话已建）+ 恰一条 warn', async () => {
    const wsId = await seedWorkspace('ws-b2-guard', ['Solo']);
    const solo = resolveAgentInstanceByNameProduct(wsId, 'Solo')!;
    vi.mocked(maybeReconfigureBaseLeader).mockImplementationOnce(() => {
      throw new Error('reconfigure boom');
    });
    vi.mocked(logger.warn).mockClear();

    const sid = ports().createDelegatedSession({
      workspaceId: wsId,
      title: '重配抛错外派',
      memberInstanceId: solo,
    });
    expect(sessionKind(sid)).toBe('task_execution');
    expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.stringContaining('重配'),
      expect.objectContaining({ sessionId: sid }),
    );
  });
});

describe('createDelegatedSession 多成员版（M5.3 团队外派建会）', () => {
  it('members 在场 → kind=task_execution 多成员会话：成员全入 session_members、恰 leader is_leader=1', async () => {
    const wsId = await seedWorkspace('ws-a', ['PM', 'Coder', 'QA']);
    const ids = ['PM', 'Coder', 'QA'].map((n) => resolveAgentInstanceByNameProduct(wsId, n)!);
    const [pm, coder, qa] = [ids[0]!, ids[1]!, ids[2]!];

    const sessionId = ports().createDelegatedSession({
      workspaceId: wsId,
      title: '团队任务书',
      members: [
        { instanceId: coder, isLeader: false },
        { instanceId: pm, isLeader: true },
        { instanceId: qa, isLeader: false },
      ],
    });

    expect(sessionKind(sessionId)).toBe('task_execution');
    expect(sessionMembers(sessionId)).toEqual([
      { instance_id: coder, is_leader: 0 },
      { instance_id: pm, is_leader: 1 },
      { instance_id: qa, is_leader: 0 },
    ]);
  });

  it('members 缺省（单 agent 路径）→ kind=task_execution 单成员 is_leader=1（2026-11-19 语义变更：与团队分支对齐——chat 形态下执行 agent 无任务上下文，两段式验收永不发生）', async () => {
    const wsId = await seedWorkspace('ws-a', ['Coder']);
    const coder = resolveAgentInstanceByNameProduct(wsId, 'Coder')!;

    const sessionId = ports().createDelegatedSession({
      workspaceId: wsId,
      title: '单 agent 任务书',
      memberInstanceId: coder,
    });

    expect(sessionKind(sessionId)).toBe('task_execution');
    expect(sessionMembers(sessionId)).toEqual([{ instance_id: coder, is_leader: 1 }]);
  });
});
