// electron/tests/workspace/delete-workspace.test.ts
//
// 删除工作空间三段编排（先停 → 再删 → 后收尾）的行为锁——设计
// docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.2（三段）/ §5.8（失败语义）。
//
// 真实的部分：真实迁移库（AP_USER_DATA_DIR 隔离）、`workspace/crud.ts` 的 `deleteWorkspace`
// （含 `storage/workspace-teardown` 的单事务拆除与回滚）、`listMembers` / `getMemberByInstanceId` /
// `isAgentRunning`（在跑判定读的是成员行 `last_running`——夹具直接写这一列，不 mock）、
// 第 7 条经 `workspace/ipc.handlers.ts` 的真实处理器。
// 替身的部分（进程 / 网络 / 钥匙串 / 磁盘边界，各留 spy）：`stopAgentRuntime`、
// `stopAllMcpForWorkspace`、`deleteSecret`、`removeJournalRoot`、`killKeptProcessesForWorkspace`、
// 流中继的 `markSessionsDeleted` / `flushEventBuffer` / `dropPendingEventsForMessages`——都是
// 部分替身（`importOriginal` 保留其余导出为真实实现），每个模块只换编排调用的那一两个函数。
// `clearPendingCycleInject` / `clearPendingHumanAnswers` 用 spy 包装（真实实现是进程内 Map 删除）。
//
// 顺序断言的做法：每个替身的默认实现往 `h.calls` 追加一步 `{ step, wsExists }`——`wsExists` 是
// 调用当时工作空间行还在不在（同步查库）。于是不用包 `db.prepare` 就能把「删」放进序列：
// 停的各入口都排在删之前（行还在）、后收尾各步都排在删之后（行已没）。
//
// 装置提醒（沿用 Task 7 的发现）：`vi.spyOn` 包装 async 方法会屏蔽未处理 rejection，vitest 对
// 用例内的未处理 rejection 只在整轮末尾记一条、用例本身仍绿——所以「不该抛」的地方一律显式
// `await expect(...).resolves`，hub 解绑的 fire-and-forget 另挂 `unhandledRejection` 监听器兜。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

// electron 边界：ipcMain.handle 捕获（第 7 条经真实处理器调用；switch-notify.test.ts 同款装置）
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
  shell: { openPath: vi.fn(async () => '') },
}));

const h = vi.hoisted(() => ({
  /** 调用序：每次协作入口被调时追加一步；wsExists = 调用当时工作空间行还在不在 */
  calls: [] as Array<{ step: string; wsExists: boolean }>,
  stopAgentRuntime: vi.fn(),
  stopAllMcpForWorkspace: vi.fn(),
  deleteSecret: vi.fn(),
  removeJournalRoot: vi.fn(),
  killKeptProcessesForWorkspace: vi.fn(),
  markSessionsDeleted: vi.fn(),
  flushEventBuffer: vi.fn(),
  dropPendingEventsForMessages: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../src/main/logger', () => ({ logger: h.logger, default: h.logger }));

// 六个协作者：部分替身，只换编排调用的那一个（组）函数
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  stopAgentRuntime: h.stopAgentRuntime,
}));
vi.mock('../../src/main/mcp/host-manager', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  stopAllMcpForWorkspace: h.stopAllMcpForWorkspace,
}));
vi.mock('../../src/main/storage/keychain', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSecret: h.deleteSecret,
}));
vi.mock('../../src/main/journal/store', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  removeJournalRoot: h.removeJournalRoot,
}));
vi.mock('../../src/main/sandbox/process-registry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  killKeptProcessesForWorkspace: h.killKeptProcessesForWorkspace,
}));
vi.mock('../../src/main/agent/stream-relay', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  markSessionsDeleted: h.markSessionsDeleted,
  flushEventBuffer: h.flushEventBuffer,
  dropPendingEventsForMessages: h.dropPendingEventsForMessages,
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { insertSession, insertSessionGroup } from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { insertMemory } from '../../src/main/storage/memories/repo';
import { getWorkspace } from '../../src/main/workspace/crud';
import * as routerService from '../../src/main/agent/router-service';
import {
  deleteWorkspaceFully,
  WorkspaceStopFailedError,
} from '../../src/main/workspace/delete-workspace';
import {
  getActiveWorkspaceId,
  registerWorkspaceHandlers,
} from '../../src/main/workspace/ipc.handlers';
import { __resetFileIndexManagerForTest } from '../../src/main/files/index/file-index-manager';
import { addPermissionGrant, listWorkspaceGrants } from '../../src/main/sandbox/permissions/store';
import { __resetPermissionServiceForTest, getOpenExternalPending, registerOpenExternalPending } from '../../src/main/sandbox/permissions/service';

const WS = 'ws-del';
const tmpRoot = path.join(os.tmpdir(), `ap-ws-delete-${Date.now()}-${process.pid}`);

/** 编排的两个注入回调（第 1 / 5 条的默认实现往调用序里记标签） */
const onDeleted = vi.fn();
const unbind = vi.fn();

/** 协作替身的默认实现：记一步调用序 + 给最小合法返回值 */
function installDefaults(): void {
  h.stopAgentRuntime.mockImplementation(async (target: { instanceId: string }) => {
    mark(`stop:${target.instanceId}`);
  });
  h.stopAllMcpForWorkspace.mockImplementation(async (workspaceId: string) => {
    mark(`mcp:${workspaceId}`);
  });
  h.deleteSecret.mockImplementation(async (key: string) => {
    mark(`keychain:${key}`);
  });
  h.removeJournalRoot.mockImplementation((workspaceId: string) => {
    mark(`journal:${workspaceId}`);
    return true;
  });
  h.killKeptProcessesForWorkspace.mockImplementation(async (workspaceId: string) => {
    mark(`killKept:${workspaceId}`);
    return { killed: 0, errors: [] };
  });
  h.markSessionsDeleted.mockImplementation((sessionIds: readonly string[]) => {
    mark(`tombstone:${sessionIds.join(',')}`);
  });
  h.flushEventBuffer.mockImplementation(() => {
    mark('flush');
    return true;
  });
  h.dropPendingEventsForMessages.mockImplementation(() => {
    mark('drop');
    return 0;
  });
  onDeleted.mockImplementation((workspaceId: string) => {
    mark(`browser:${workspaceId}`);
  });
  unbind.mockImplementation(async (groupId: string) => {
    mark(`hubUnbind:${groupId}`);
    return { ok: true };
  });
}

const ALL_ENTRY_SPIES = [
  h.stopAgentRuntime,
  h.stopAllMcpForWorkspace,
  h.markSessionsDeleted,
  h.flushEventBuffer,
  h.dropPendingEventsForMessages,
  h.deleteSecret,
  h.removeJournalRoot,
  h.killKeptProcessesForWorkspace,
  onDeleted,
  unbind,
];

/** 记一步调用序（wsExists 同步查库） */
function mark(step: string): void {
  h.calls.push({ step, wsExists: workspaceRowExists(WS) });
}

function workspaceRowExists(id: string): boolean {
  return getDb().prepare('SELECT 1 AS one FROM workspaces WHERE id = ?').get(id) !== undefined;
}

function count(sql: string, ...params: unknown[]): number {
  return (getDb().prepare(sql).get(...params) as { n: number }).n;
}

/** 记忆按词检索（主表行没了之后索引里的词删不掉，只能按词看） */
function memoryMatches(word: string): number {
  return count('SELECT COUNT(*) AS n FROM memories_fts WHERE memories_fts MATCH ?', word);
}

// ── 夹具（只写 NOT NULL 列；写法照 tests/agent/availability-fixture.ts）──────────

function seedWorkspace(id: string, name: string): void {
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run(id, name, path.join(tmpRoot, id), '@owner:delete');
}

function seedAgentDef(defId: string, name: string): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, system_prompt, model_name, source, model_provider_id)
       VALUES (?, ?, ?, '1', 'p', 'm', 'custom', NULL)`,
    )
    .run(defId, name, `slug-${defId}`);
}

/** 种成员行；lastRunning 就是 isAgentRunning 的读源（列默认 1），override = api_key_override */
function seedMember(
  instanceId: string,
  wsId: string,
  defId: string,
  opts: { running: 0 | 1; override: 0 | 1 },
): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id, api_key_override, last_running)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(instanceId, wsId, defId, `agent-${instanceId}`, opts.override, opts.running);
}

function seedBinding(groupId: string, wsId: string): void {
  getDb()
    .prepare(`INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES (?, ?, 0)`)
    .run(groupId, wsId);
}

/** 取 promise 的 rejection（没抛返回 undefined）——断言错误类型与字段用 */
async function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => undefined,
    (err: unknown) => err,
  );
}

/** 经捕获的 handler 调通道（Electron 把 handler 的 throw / reject 转成 renderer 侧 rejection） */
function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`通道未注册: ${channel}`);
  return Promise.resolve(fn({} as never, ...args));
}

let clearPendingCycleSpy: ReturnType<typeof vi.spyOn>;
let clearPendingHumanSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  closeDb(); // 上个用例若没走到 afterEach，连接还开着——先关，保证迁移落的是新目录里的新库
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorkspace(WS, '被删的空间');
  seedAgentDef('def-jia', '甲');
  seedAgentDef('def-yi', '乙');
  seedAgentDef('def-bing', '丙');

  h.calls.length = 0;
  for (const spy of ALL_ENTRY_SPIES) spy.mockReset();
  for (const log of [h.logger.info, h.logger.warn, h.logger.error, h.logger.debug]) log.mockClear();
  installDefaults();
  // 挂起清理的两个入口：spy 包装记调用序（真实实现是进程内 Map 删除，这里不保留）
  clearPendingCycleSpy = vi
    .spyOn(routerService, 'clearPendingCycleInject')
    .mockImplementation((sessionId: string) => {
      mark(`clearPendingCycle:${sessionId}`);
    });
  clearPendingHumanSpy = vi
    .spyOn(routerService, 'clearPendingHumanAnswers')
    .mockImplementation((sessionId: string) => {
      mark(`clearPendingHuman:${sessionId}`);
    });

  handlers.clear();
  registerWorkspaceHandlers({ onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await __resetFileIndexManagerForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('deleteWorkspaceFully（三段编排）', () => {
  it('删除工作空间清掉该空间无会话的 open_external 在途申请与工作空间授权键（不落孤儿授权）', async () => {
    const send = vi.fn();
    try {
      registerOpenExternalPending({
        requestId: 'req-ws-delete',
        childKey: 'c-ws',
        workspaceId: WS,
        sessionId: null,
        payload: {
          requestId: 'req-ws-delete',
          agentName: '甲',
          sessionTitle: null,
          target: '打开 Safari',
          canSession: false,
          canWorkspace: true,
          scopes: ['workspace', 'forever'],
          expiresAt: Date.now() + 600_000,
        },
        send,
        onTimeout: vi.fn(),
      });
      addPermissionGrant('workspace', WS, { effect: 'allow', resource: { kind: 'open_external' } });
      expect(listWorkspaceGrants(WS)).toHaveLength(1);
      await expect(
        deleteWorkspaceFully(WS, { onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind }),
      ).resolves.toBeUndefined();
      expect(getOpenExternalPending('req-ws-delete')).toBeUndefined();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'req-ws-delete',
          outcome: expect.objectContaining({ ok: false, reason: 'bad-request' }),
        }),
      );
      expect(listWorkspaceGrants(WS)).toEqual([]);
      expect(count('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?', `permission_grant_workspace_${WS}`)).toBe(0);
    } finally {
      __resetPermissionServiceForTest();
    }
  });

  it('三段顺序：停（运行时 → 挂起清理 → MCP → 浏览器 → 墓碑 → 排空；本场景未注入停流回调）→ 删 → 后收尾；工作空间行没了', async () => {
    seedMember('inst-run', WS, 'def-jia', { running: 1, override: 0 }); // 在跑——要停
    seedMember('inst-idle', WS, 'def-yi', { running: 0, override: 0 }); // 没在跑——不停
    seedMember('inst-key', WS, 'def-bing', { running: 0, override: 1 }); // 有密钥覆盖
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    const message = insertMessage({
      sessionId: session.id,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '你好',
      workspaceId: WS,
    });
    seedBinding('g-1', WS);

    await expect(
      deleteWorkspaceFully(WS, { onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind }),
    ).resolves.toBeUndefined();

    // 调用序逐项对上；前 7 步工作空间行还在（都在删之前），后 5 步行已没（都在删之后）
    expect(h.calls).toEqual([
      { step: 'stop:inst-run', wsExists: true },
      { step: `clearPendingCycle:${session.id}`, wsExists: true },
      { step: `clearPendingHuman:${session.id}`, wsExists: true },
      { step: `mcp:${WS}`, wsExists: true },
      { step: `browser:${WS}`, wsExists: true },
      { step: `tombstone:${session.id}`, wsExists: true },
      { step: 'flush', wsExists: true },
      { step: 'drop', wsExists: false }, // ← 事务提交之后的第一个动作
      { step: 'keychain:agent.inst-key.api_key_override', wsExists: false },
      { step: 'hubUnbind:g-1', wsExists: false },
      { step: `journal:${WS}`, wsExists: false },
      { step: `killKept:${WS}`, wsExists: false },
    ]);
    // 停的只有在跑的成员，触发源如实（用户动作 + 原因）
    expect(h.stopAgentRuntime).toHaveBeenCalledTimes(1);
    expect(h.stopAgentRuntime).toHaveBeenCalledWith(
      { kind: 'member', instanceId: 'inst-run' },
      { by: 'user', cause: '删除工作空间' },
    );
    // 读在事务之前：墓碑拿会话 id、丢弃拿消息 id（删完行就查不到了）
    expect(h.markSessionsDeleted).toHaveBeenCalledWith([session.id]);
    expect(h.dropPendingEventsForMessages).toHaveBeenCalledWith([message.id]);

    expect(getWorkspace(WS)).toBeNull();
    expect(count('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?', WS)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM sessions WHERE workspace_id = ?', WS)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM messages WHERE id = ?', message.id)).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM hub_group_bindings WHERE workspace_id = ?', WS)).toBe(0);
  });

  it('运行时停不住 → 中止：不删、不打墓碑、不进后收尾，错误点名智能体', async () => {
    seedMember('inst-run', WS, 'def-jia', { running: 1, override: 1 });
    seedMember('inst-idle', WS, 'def-yi', { running: 0, override: 0 });
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    insertMessage({ sessionId: session.id, sender: 'owner', eventType: 'm.room.message', body: '在', workspaceId: WS });
    seedBinding('g-1', WS);
    h.stopAgentRuntime.mockRejectedValueOnce(new Error('子进程拒绝退出'));

    const promise = deleteWorkspaceFully(WS, { onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind });
    await expect(promise).rejects.toThrow(/无法停止智能体/);
    const err = await errorOf(promise);
    expect(err).toBeInstanceOf(WorkspaceStopFailedError);
    expect((err as WorkspaceStopFailedError).instanceId).toBe('inst-run');
    expect((err as WorkspaceStopFailedError).name).toBe('WorkspaceStopFailedError');
    expect((err as Error).message).toBe('无法停止智能体「甲」的运行，工作空间未删除');

    // 中止后工作空间的归属行都在（设计 §5.8 ①：不打墓碑、不进删行事务）。这里只有**一个**在跑的成员、
    // 且停流替身不碰成员行，所以它看着「仍是在跑」——多成员顺序停止时，前面已经停住的成员保持停止态
    // （设计附录 C8 ②），中止不是「恢复到删除前」；那一种形态见下面「多成员中止」用例
    expect(getWorkspace(WS)?.name).toBe('被删的空间');
    expect(count('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE instance_id = ? AND last_running = 1', 'inst-run')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', session.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM hub_group_bindings WHERE group_id = ?', 'g-1')).toBe(1);
    // 只试了在跑的那一个成员，停不住就停手
    expect(h.stopAgentRuntime).toHaveBeenCalledTimes(1);
    expect(h.stopAgentRuntime).toHaveBeenCalledWith(
      { kind: 'member', instanceId: 'inst-run' },
      { by: 'user', cause: '删除工作空间' },
    );
    // 没打墓碑、没停别的、没进后收尾
    for (const spy of [
      clearPendingCycleSpy,
      clearPendingHumanSpy,
      h.stopAllMcpForWorkspace,
      onDeleted,
      h.markSessionsDeleted,
      h.flushEventBuffer,
      h.dropPendingEventsForMessages,
      h.deleteSecret,
      unbind,
      h.removeJournalRoot,
      h.killKeptProcessesForWorkspace,
    ]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  // 设计附录 C8 ②（整分支评审 M42）：多成员顺序停止时，后面的成员停不住而中止——前面的已经停了，
  // 保持停止态（不再被碰；用户可以重新启动它）。中止不是「恢复到删除前」，只是「不再往下删」。
  it('多成员中止：前面的成员已停住就保持停止态——不再被碰、不打墓碑、不进后收尾；错误点名停不住的那一个', async () => {
    seedMember('inst-first', WS, 'def-jia', { running: 1, override: 0 });
    seedMember('inst-second', WS, 'def-yi', { running: 1, override: 0 });
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    // 第二个成员停不住（替身不碰成员行——「已停住」在这里只体现为：第一个成员的停止确实发生过）
    h.stopAgentRuntime.mockImplementation(async (target: { instanceId: string }) => {
      mark(`stop:${target.instanceId}`);
      if (target.instanceId === 'inst-second') throw new Error('子进程拒绝退出');
    });

    const promise = deleteWorkspaceFully(WS);
    await expect(promise).rejects.toThrow(/无法停止智能体「乙」/);

    // 顺序停止：第一个真停过一次、第二个试过即止；之后没有任何碰第一个成员的入口
    expect(h.calls.map((c) => c.step)).toEqual(['stop:inst-first', 'stop:inst-second']);
    expect(h.calls.every((c) => c.wsExists)).toBe(true);
    // 工作空间的归属行都在；没打墓碑、没进后收尾
    expect(getWorkspace(WS)?.name).toBe('被删的空间');
    expect(count('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE workspace_id = ?', WS)).toBe(2);
    expect(count('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', session.id)).toBe(1);
    for (const spy of [h.markSessionsDeleted, h.flushEventBuffer, h.dropPendingEventsForMessages, h.deleteSecret, h.removeJournalRoot, h.killKeptProcessesForWorkspace]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  // 终审修复 D2（整分支评审）：删除工作空间此前不停活跃流（解散会话路径会停）——删行之后在跑的流与
  // 周期看门狗会往已删会话里写孤儿汇总行。停流回调经装配注入（ipc/index.ts 给两条路径同一个回调）。
  it('逐会话停流（stopSessionStreams，经装配注入）：每个会话各一次、排在它的挂起清理与打墓碑之前；回调抛错只 warn、不阻塞', async () => {
    const s1 = insertSession({ workspaceId: WS, title: '会话一' });
    const s2 = insertSession({ workspaceId: WS, title: '会话二' });
    const stopSessionStreams = vi.fn((sessionId: string) => {
      mark(`stopStreams:${sessionId}`);
    });

    await expect(deleteWorkspaceFully(WS, { stopSessionStreams })).resolves.toBeUndefined();

    // 每个会话各一次、拿的是会话 id；都发生在删之前
    expect(stopSessionStreams.mock.calls.map((c) => c[0]).sort()).toEqual([s1.id, s2.id].sort());
    expect(stopSessionStreams).toHaveBeenCalledTimes(2);
    const stopSteps = h.calls.filter((c) => c.step.startsWith('stopStreams:'));
    expect(stopSteps).toHaveLength(2);
    expect(stopSteps.every((c) => c.wsExists)).toBe(true);
    // 每个会话：停流排在它的挂起清理之前，也排在打墓碑之前（墓碑一次打完两个会话）
    const tombstoneAt = h.markSessionsDeleted.mock.invocationCallOrder[0]!;
    for (const id of [s1.id, s2.id]) {
      const stopAt = stopSessionStreams.mock.invocationCallOrder[stopSessionStreams.mock.calls.findIndex((c) => c[0] === id)]!;
      const pendingAt = clearPendingCycleSpy.mock.invocationCallOrder[clearPendingCycleSpy.mock.calls.findIndex((c) => c[0] === id)]!;
      expect(stopAt, `会话 ${id}：停流应早于挂起清理`).toBeLessThan(pendingAt);
      expect(stopAt, `会话 ${id}：停流应早于打墓碑`).toBeLessThan(tombstoneAt);
    }
    expect(h.markSessionsDeleted).toHaveBeenCalledTimes(1);
    // 墓碑一次打完两个会话（顺序随库里的读取顺序，不锁）
    const tombstoned = h.markSessionsDeleted.mock.calls[0]?.[0] as readonly string[];
    expect([...tombstoned].sort()).toEqual([s1.id, s2.id].sort());
    expect(getWorkspace(WS)).toBeNull();

    // 回调抛错：只 warn、不阻塞——另一个会话照停，墓碑照打，删除照常完成
    seedWorkspace('ws-stop2', '停不住的空间');
    const s3 = insertSession({ workspaceId: 'ws-stop2', title: '会话三' });
    const s4 = insertSession({ workspaceId: 'ws-stop2', title: '会话四' });
    const throwing = vi.fn((sessionId: string) => {
      if (sessionId === s3.id) throw new Error('RouterService 停不住');
    });

    await expect(deleteWorkspaceFully('ws-stop2', { stopSessionStreams: throwing })).resolves.toBeUndefined();

    expect(throwing.mock.calls.map((c) => c[0]).sort()).toEqual([s3.id, s4.id].sort());
    expect(getWorkspace('ws-stop2')).toBeNull();
    const warnings = h.logger.warn.mock.calls.map((c) => [String(c[0]), c[1]]);
    expect(warnings).toEqual(
      expect.arrayContaining([
        [expect.stringMatching(/停止会话 .* 的活跃流失败/), expect.objectContaining({ workspaceId: 'ws-stop2', error: 'RouterService 停不住' })],
      ]),
    );
    // 没有会话的工作空间：不调停流回调
    seedWorkspace('ws-stop3', '没有会话的空间');
    await expect(deleteWorkspaceFully('ws-stop3', { stopSessionStreams: throwing })).resolves.toBeUndefined();
    expect(throwing).toHaveBeenCalledTimes(2);
  });

  it('删除失败 → 工作空间原样、不丢弃缓冲事件、不进后收尾，错误带中文前缀', async () => {
    seedMember('inst-key', WS, 'def-bing', { running: 0, override: 1 });
    const group = insertSessionGroup(WS, '分组A');
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    getDb().prepare('UPDATE sessions SET group_id = ? WHERE id = ?').run(group.id, session.id);
    insertMessage({ sessionId: session.id, sender: 'owner', eventType: 'm.room.message', body: '在', workspaceId: WS });
    insertMemory({ scope: 'workspace', workspaceId: WS, kind: 'knowledge', content: '空间知识 zzzdel', source: 'agent' });
    seedBinding('g-1', WS);
    expect(memoryMatches('zzzdel')).toBe(1);

    // 事务内第 10 步（DELETE FROM workspaces）抛错——前 9 步已执行，靠回滚复原
    const db = getDb();
    const realPrepare = db.prepare.bind(db);
    const seen: string[] = [];
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      seen.push(sql);
      if (sql.includes('DELETE FROM workspaces')) throw new Error('SQLITE_FULL: 模拟磁盘已满');
      return realPrepare(sql);
    }) as unknown as typeof db.prepare);

    const promise = deleteWorkspaceFully(WS, { onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind });
    await expect(promise).rejects.toThrow(/^删除工作空间失败：/);
    const err = await errorOf(promise);
    expect(err).not.toBeInstanceOf(WorkspaceStopFailedError);
    expect((err as Error).message).toBe('删除工作空间失败：SQLITE_FULL: 模拟磁盘已满');
    prepareSpy.mockRestore();

    // 确实走到了事务深处才失败（记忆、消息、会话的删行语句都已发出）
    expect(seen.some((sql) => sql.includes('DELETE FROM workspaces'))).toBe(true);
    expect(seen.findIndex((sql) => sql.includes('DELETE FROM messages'))).toBeGreaterThanOrEqual(0);
    expect(
      seen.findIndex((sql) => sql.includes('DELETE FROM messages')),
    ).toBeLessThan(seen.findIndex((sql) => sql.includes('DELETE FROM workspaces')));
    // 整体回滚：工作空间连同分组 / 会话 / 消息 / 记忆（索引按词仍命中）/ 成员 / 绑定原样保留
    expect(getWorkspace(WS)?.name).toBe('被删的空间');
    expect(count('SELECT COUNT(*) AS n FROM session_groups WHERE workspace_id = ?', WS)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM sessions WHERE id = ?', session.id)).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?', session.id)).toBe(1);
    expect(memoryMatches('zzzdel')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE instance_id = ?', 'inst-key')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM hub_group_bindings WHERE group_id = ?', 'g-1')).toBe(1);
    // 先停照常做过（墓碑已打——设计 §5.8：② 失败后墓碑不撤）
    expect(h.markSessionsDeleted).toHaveBeenCalledWith([session.id]);
    expect(h.stopAllMcpForWorkspace).toHaveBeenCalledWith(WS);
    expect(onDeleted).toHaveBeenCalledWith(WS);
    // 不丢弃缓冲事件、不进后收尾
    for (const spy of [h.dropPendingEventsForMessages, h.deleteSecret, unbind, h.removeJournalRoot, h.killKeptProcessesForWorkspace]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('MCP / 浏览器收尾抛错不阻塞删除', async () => {
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    h.stopAllMcpForWorkspace.mockRejectedValueOnce(new Error('MCP 进程拒绝退出'));
    const throwingBrowser = vi.fn(() => {
      throw new Error('视图销毁失败');
    });

    await expect(
      deleteWorkspaceFully(WS, { onWorkspaceDeleted: throwingBrowser, unbindHubGroup: unbind }),
    ).resolves.toBeUndefined();

    expect(getWorkspace(WS)).toBeNull();
    expect(throwingBrowser).toHaveBeenCalledWith(WS);
    // 抛错之后各步照走：墓碑、丢弃、后收尾
    expect(h.markSessionsDeleted).toHaveBeenCalledWith([session.id]);
    expect(h.dropPendingEventsForMessages).toHaveBeenCalledTimes(1);
    expect(h.removeJournalRoot).toHaveBeenCalledWith(WS);
    expect(h.killKeptProcessesForWorkspace).toHaveBeenCalledWith(WS);
    // warn 留痕
    const warnings = h.logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warnings).toEqual(expect.arrayContaining([expect.stringMatching(/MCP/), expect.stringMatching(/浏览器/)]));
  });

  it('挂起清理 / 排空抛错不阻塞删除（设计 §5.8：「先停」的其余步骤 warn 留痕、继续）', async () => {
    const session = insertSession({ workspaceId: WS, title: '会话一' });
    clearPendingCycleSpy.mockImplementationOnce(() => {
      throw new Error('注入缓冲清理失败');
    });
    h.flushEventBuffer.mockImplementationOnce(() => {
      throw new Error('缓冲区落盘失败');
    });

    await expect(deleteWorkspaceFully(WS)).resolves.toBeUndefined();

    expect(getWorkspace(WS)).toBeNull();
    // 一步抛错不跳过同会话的下一步
    expect(clearPendingHumanSpy).toHaveBeenCalledWith(session.id);
    expect(h.markSessionsDeleted).toHaveBeenCalledWith([session.id]);
    expect(h.dropPendingEventsForMessages).toHaveBeenCalledTimes(1);
    expect(h.removeJournalRoot).toHaveBeenCalledWith(WS);
    const warnings = h.logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/挂起/), expect.stringMatching(/排空/)]),
    );
  });

  it('后收尾：钥匙串只删有密钥覆盖的成员；hub 解绑按绑定行；快照目录与保留服务各处理一次；都发生在删除之后', async () => {
    seedWorkspace('ws-other', '别的空间');
    seedMember('inst-a', WS, 'def-jia', { running: 1, override: 1 });
    seedMember('inst-b', WS, 'def-yi', { running: 0, override: 0 });
    seedMember('inst-c', WS, 'def-bing', { running: 0, override: 1 });
    seedMember('inst-other', 'ws-other', 'def-jia', { running: 0, override: 1 });
    seedBinding('g-1', WS);
    seedBinding('g-2', WS);
    seedBinding('g-other', 'ws-other');

    await expect(deleteWorkspaceFully(WS, { unbindHubGroup: unbind })).resolves.toBeUndefined();

    // 钥匙串：只有 a / c（api_key_override = 1），键名是 agent.<instanceId>.api_key_override
    expect(h.deleteSecret.mock.calls.map((c) => c[0]).sort()).toEqual([
      'agent.inst-a.api_key_override',
      'agent.inst-c.api_key_override',
    ]);
    // hub：按该空间的绑定行逐组解绑，别的空间的绑定不动
    expect(unbind.mock.calls.map((c) => c[0]).sort()).toEqual(['g-1', 'g-2']);
    // 快照目录与保留服务各一次、都带工作空间 id
    expect(h.removeJournalRoot).toHaveBeenCalledTimes(1);
    expect(h.removeJournalRoot).toHaveBeenCalledWith(WS);
    expect(h.killKeptProcessesForWorkspace).toHaveBeenCalledTimes(1);
    expect(h.killKeptProcessesForWorkspace).toHaveBeenCalledWith(WS);
    // 都发生在删除之后（4 个成员密钥里的 2 个 + 2 个组 + 目录 + 服务 = 6 步，行都已没）
    const post = h.calls.filter((c) => /^(keychain|hubUnbind|journal|killKept)/.test(c.step));
    expect(post).toHaveLength(6);
    expect(post.filter((c) => c.wsExists).map((c) => c.step)).toEqual([]);
    // 别的空间原样
    expect(getWorkspace('ws-other')?.name).toBe('别的空间');
    expect(count('SELECT COUNT(*) AS n FROM workspace_agent_members WHERE instance_id = ?', 'inst-other')).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM hub_group_bindings WHERE group_id = ?', 'g-other')).toBe(1);
    // 结尾一条 info
    expect(h.logger.info).toHaveBeenCalledWith(
      expect.stringMatching(/工作空间删除完成/),
      expect.objectContaining({ workspaceId: WS }),
    );
  });

  it('hub 解绑失败 / 挂起都不阻塞后收尾：只 warn、不留未处理 rejection、不等网络', async () => {
    seedBinding('g-1', WS);
    seedBinding('g-2', WS);
    seedBinding('g-3', WS); // 网络一直不回——删除主流程不能被它牵连
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    let raceTimer: NodeJS.Timeout | undefined;
    try {
      unbind.mockImplementation((groupId: string) => {
        mark(`hubUnbind:${groupId}`);
        if (groupId === 'g-1') throw new Error('未连接 hub'); // 同步抛
        if (groupId === 'g-2') return Promise.reject(new Error('hub 返回 forbidden')); // 异步拒绝
        return new Promise<{ ok: boolean }>(() => undefined); // 永不落定
      });

      // fire-and-forget：g-3 永不落定，编排若 await 它就永远到不了 resolve——用限时赛跑把「挂住」
      // 变成一条红断言，而不是让用例卡死
      const outcome = await Promise.race([
        deleteWorkspaceFully(WS, { unbindHubGroup: unbind }).then(
          () => 'resolved' as const,
          () => 'rejected' as const,
        ),
        new Promise<'timeout'>((resolve) => {
          raceTimer = setTimeout(() => resolve('timeout'), 5000);
        }),
      ]);
      expect(outcome).toBe('resolved');
      // 让微任务队列走完：真有没接住的 rejection，这一轮之后会触发 unhandledRejection
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      if (raceTimer !== undefined) clearTimeout(raceTimer);
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
    expect(getWorkspace(WS)).toBeNull();
    expect(unbind.mock.calls.map((c) => c[0]).sort()).toEqual(['g-1', 'g-2', 'g-3']);
    // 解绑排在后面的后收尾照走
    expect(h.calls.map((c) => c.step)).toEqual(
      expect.arrayContaining(['hubUnbind:g-3', `journal:${WS}`, `killKept:${WS}`]),
    );
    expect(h.calls.findIndex((c) => c.step === 'hubUnbind:g-3')).toBeLessThan(
      h.calls.findIndex((c) => c.step === `journal:${WS}`),
    );
    // 同步抛与异步拒绝各一条 warn；挂起的那组没有结论、不记
    expect(h.logger.warn.mock.calls.filter((c) => String(c[0]).includes('hub'))).toHaveLength(2);
  });

  it('后收尾各步各自失败不互相阻塞：钥匙串 / 快照目录 / 保留服务抛错都只 warn', async () => {
    seedMember('inst-a', WS, 'def-jia', { running: 0, override: 1 });
    seedMember('inst-c', WS, 'def-bing', { running: 0, override: 1 });
    h.deleteSecret.mockImplementation(async (key: string) => {
      mark(`keychain:${key}`);
      if (key.includes('inst-a')) throw new Error('钥匙串被锁');
    });
    h.removeJournalRoot.mockImplementation(() => {
      throw new Error('目录被占用');
    });
    h.killKeptProcessesForWorkspace.mockRejectedValueOnce(new Error('快照失败'));

    await expect(deleteWorkspaceFully(WS)).resolves.toBeUndefined();

    expect(getWorkspace(WS)).toBeNull();
    // 第一个成员的密钥删不掉，不跳过第二个
    expect(h.deleteSecret.mock.calls.map((c) => c[0]).sort()).toEqual([
      'agent.inst-a.api_key_override',
      'agent.inst-c.api_key_override',
    ]);
    const warnings = h.logger.warn.mock.calls.map((c) => String(c[0]));
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/密钥/),
        expect.stringMatching(/快照/),
        expect.stringMatching(/保留/),
      ]),
    );
  });

  it('删除不存在的工作空间：幂等成功，不调任何停止入口与后收尾', async () => {
    await expect(
      deleteWorkspaceFully('ws-nope', { onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind }),
    ).resolves.toBeUndefined();

    expect(h.calls).toEqual([]);
    for (const spy of [...ALL_ENTRY_SPIES, clearPendingCycleSpy, clearPendingHumanSpy]) {
      expect(spy).not.toHaveBeenCalled();
    }
    // 库里别的东西没被碰
    expect(getWorkspace(WS)?.name).toBe('被删的空间');
  });

  it('被删的是当前活动空间：currentActiveWorkspaceId 置空', async () => {
    seedWorkspace('ws-other', '别的空间');
    seedBinding('g-1', WS);
    await invoke('workspace:switch', WS);
    expect(getActiveWorkspaceId()).toBe(WS);

    // 删的是别的空间：活动 id 不动
    await expect(invoke('workspace:delete', 'ws-other')).resolves.toBeUndefined();
    expect(getActiveWorkspaceId()).toBe(WS);

    // 删除失败（运行时停不住）：空间还在，活动 id 也还在——置空只发生在删除成功之后
    seedMember('inst-run', WS, 'def-jia', { running: 1, override: 0 });
    h.stopAgentRuntime.mockRejectedValueOnce(new Error('子进程拒绝退出'));
    await expect(invoke('workspace:delete', WS)).rejects.toThrow(/无法停止智能体/);
    expect(getActiveWorkspaceId()).toBe(WS);
    expect(getWorkspace(WS)).not.toBeNull();

    // 删的是当前活动空间：置空
    await expect(invoke('workspace:delete', WS)).resolves.toBeUndefined();
    expect(getActiveWorkspaceId()).toBeNull();
    expect(getWorkspace(WS)).toBeNull();
    // 接线：WorkspaceIpcOpts 的两个注入回调经处理器到达编排（浏览器回调拿 wsId、解绑拿绑定行上的 groupId）。
    // 中止的那一次在「停」的第一步就退出，没走到浏览器——所以是两次而不是三次
    expect(onDeleted.mock.calls.map((c) => c[0])).toEqual(['ws-other', WS]);
    expect(unbind).toHaveBeenCalledWith('g-1');
    expect(unbind).toHaveBeenCalledTimes(1);
    expect(h.killKeptProcessesForWorkspace.mock.calls.map((c) => c[0])).toEqual(['ws-other', WS]);
  });
});
