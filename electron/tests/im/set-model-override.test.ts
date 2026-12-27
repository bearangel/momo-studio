// electron/tests/im/set-model-override.test.ts
//
// 会话临时模型的写入（spec docs/specs/2026-12-15-member-session-model-override-design.md
// §7.2 / §9.7 / §12）。锁什么：
//   - session:setModelOverride（服务函数 setSessionModelOverride，单事务）：切换落行、恢复默认删行、
//     「选了与该成员配置相同的模型 = 清除临时行」；每次变更落系统行（文案走 §9.7 的纯函数）
//     并随落库推送；返回更新后的会话成员清单；不触发任何重配置
//   - 校验：会话不存在 / 只读（委派跟踪）会话 / 非会话成员 / 空 instanceIds /
//     供应商不存在 → 报错且零写入、无系统行（2026-12-24 起本地任务执行会话不再被拒，见专门用例）
//   - 空会话换对象（updateEmptySessionTarget）：被换出成员的临时行清掉，换入成员没有，
//     留下来的成员保留自己的；只清本会话的
//   - 删供应商（deleteProvider）：只有会话临时模型引用 → 自动清除后放行，受影响会话各落一条
//     「已恢复默认」行；定义 / 成员配置的引用照旧阻断、零写入
//   - 三处成对：主进程 handler / preload / 渲染层类型
//
// 保真度（momo-test-rules）：真库（迁移之后的真实 schema）+ 真服务函数 + 真 handler（ipcMain.handle
// 捕获后直接调用）+ 真推送链（经 __setElectronApisForTest 注入假窗口，捕获 'session:message'）。
// 只替身进程 / OS 边界：electron、日志、runtime-registry 的重配置入口（本批不该被调到）。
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
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertRemoteBinding } from '../../src/main/storage/sessions/remote-bindings';
import { insertMessage, listMessagesBySession, type MessageRow } from '../../src/main/storage/messages/repo';
import { insertTask, updateTask } from '../../src/main/storage/tasks/repo';
import {
  createCollabSession,
  updateEmptySessionTarget,
  setSessionModelOverride,
  getSessionsForWorkspace,
} from '../../src/main/im/session-ops';
import { registerSessionIpcHandlers } from '../../src/main/im/session.ipc.handlers';
import { deleteProvider, getProvider } from '../../src/main/agent/provider-crud';
import { resolveTurnModel } from '../../src/main/agent/member-model';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import type { SessionMemberInfo } from '../../src/main/im/session-ops';

const tmpRoot = path.join(os.tmpdir(), `ap-set-model-override-${process.pid}`);

const WS = 'ws-mo';
const PROV_GLM = 'prov-glm';
const PROV_GPT = 'prov-gpt';
const PROV_DS = 'prov-ds';
/** 接待成员（主智能体） */
const M_MOMO = 'm-momo';
const M_CODER = 'm-coder';
/** 定义没有模型的三号成员 */
const M_REVIEWER = 'm-reviewer';
/** 不在主会话里的成员 */
const M_OUTSIDER = 'm-outsider';

/** beforeEach 内重建（insertSession / createCollabSession 生成随机 id） */
let sid = '';
let execSid = '';
let roSid = '';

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

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();

  pushed.length = 0;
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

  // 主会话：Momo（接待）+ Coder + Reviewer
  sid = createCollabSession(WS, '主会话', {
    type: 'members',
    instanceIds: [M_MOMO, M_CODER, M_REVIEWER],
    leaderInstanceId: M_MOMO,
  }).id;
  orderMembers(sid, [M_MOMO, M_CODER, M_REVIEWER]);
  // 主会话里有一轮对话：提示行只在会话已有消息时落（空会话不落，见下方专门用例）
  insertMessage({ sessionId: sid, sender: 'owner', eventType: 'm.room.message', body: '帮我看看这个报错' });
  // 任务执行会话
  execSid = insertSession({ workspaceId: WS, title: '执行会话', kind: 'task_execution' }).id;
  addSessionMember(execSid, M_MOMO, true);
  // 只读（委派跟踪）会话：最新非终态任务的 delegation_role = 'out'
  roSid = createCollabSession(WS, '跟踪会话', { type: 'agent', instanceId: M_MOMO }).id;
  const task = insertTask({
    workspaceId: WS,
    title: '外派任务',
    creatorUserId: '@owner:s',
    executionSessionId: roSid,
    status: 'in_progress',
  });
  updateTask(task.id, { delegationRole: 'out' });

  ipcHandlers.clear();
  for (const spy of Object.values(reconfigureSpies)) spy.mockClear();
  registerSessionIpcHandlers();
});

afterEach(() => {
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── 种子与夹具 ──────────────────────────────────────────────────────────────

function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run(WS);
  const seedProvider = db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, 'openai', NULL, NULL)`,
  );
  seedProvider.run(PROV_GLM, '智谱', 'https://glm.test/v1', `provider.${PROV_GLM}.api_key`);
  seedProvider.run(PROV_GPT, 'OpenAI', 'https://gpt.test/v1', `provider.${PROV_GPT}.api_key`);
  seedProvider.run(PROV_DS, 'DeepSeek', 'https://ds.test/v1', `provider.${PROV_DS}.api_key`);
  secrets.set(`provider.${PROV_GLM}.api_key`, 'k-glm');
  secrets.set(`provider.${PROV_GPT}.api_key`, 'k-gpt');
  secrets.set(`provider.${PROV_DS}.api_key`, 'k-ds');

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, NULL)`,
  );
  seedDef.run('def-momo', 'Momo', 'momo', PROV_GLM, 'glm-4.7');
  seedDef.run('def-coder', 'Coder', 'coder', PROV_DS, 'deepseek-chat');
  seedDef.run('def-reviewer', 'Reviewer', 'reviewer', null, 'whatever');
  seedDef.run('def-outsider', 'Outsider', 'outsider', PROV_GLM, 'glm-4.7');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 0)`,
  );
  seedMember.run(M_MOMO, WS, 'def-momo', 'agent-momo');
  seedMember.run(M_CODER, WS, 'def-coder', 'agent-coder');
  seedMember.run(M_REVIEWER, WS, 'def-reviewer', 'agent-reviewer');
  seedMember.run(M_OUTSIDER, WS, 'def-outsider', 'agent-outsider');
}

/**
 * 显式拉开 session_members.added_at：建会是同一时间戳批量写入，排序是平局（顺序由 SQLite 定）。
 * 提示行里的成员名按会话成员顺序——这里把它钉成与入参一致，断言才能逐字比对。
 */
function orderMembers(sessionId: string, instanceIds: readonly string[]): void {
  const stmt = getDb().prepare('UPDATE session_members SET added_at = ? WHERE session_id = ? AND instance_id = ?');
  instanceIds.forEach((instanceId, index) => stmt.run(1_000 + index, sessionId, instanceId));
}

/** 会话里的全部系统行正文（按时间序） */
function systemBodies(sessionId: string): string[] {
  return listMessagesBySession(sessionId)
    .filter((m) => m.sender === 'system')
    .map((m) => m.body);
}

/** 某会话某成员的临时模型行；没有 → undefined */
function tempRow(sessionId: string, instanceId: string): { model_provider_id: string; model_name: string } | undefined {
  return getDb()
    .prepare(
      'SELECT model_provider_id, model_name FROM session_model_overrides WHERE session_id = ? AND instance_id = ?',
    )
    .get(sessionId, instanceId) as { model_provider_id: string; model_name: string } | undefined;
}

/** 推给 renderer 的 'session:listChanged' 次数（删供应商清掉会话临时行后的刷新广播） */
function listChangedCount(): number {
  return pushed.filter(([channel]) => channel === 'session:listChanged').length;
}

/** 推给 renderer 的 'session:message' 载荷（系统行） */
function pushedMessageRows(): MessageRow[] {
  return pushed.filter(([channel]) => channel === 'session:message').map(([, row]) => row as MessageRow);
}

function tempRowsOf(sessionId: string): Array<{ instance_id: string; model_provider_id: string; model_name: string }> {
  return getDb()
    .prepare(
      'SELECT instance_id, model_provider_id, model_name FROM session_model_overrides WHERE session_id = ? ORDER BY instance_id',
    )
    .all(sessionId) as Array<{ instance_id: string; model_provider_id: string; model_name: string }>;
}

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const fn = ipcHandlers.get(channel);
  if (!fn) throw new Error(`没有注册 ${channel} 的 handler`);
  return fn;
}

const GPT = { providerId: PROV_GPT, modelName: 'gpt-5.2' };

function expectNoNotice(sessionId: string): void {
  expect(systemBodies(sessionId)).toEqual([]);
  expect(pushed).toEqual([]);
}

// ─── setSessionModelOverride ─────────────────────────────────────────────────

describe('setModelOverride 切换', () => {
  it('单成员：落一行；返回清单里该成员 sessionModel 非空、configuredModel 不变；落一条系统行并推送', () => {
    const members = setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });

    expect(tempRowsOf(sid)).toEqual([{ instance_id: M_MOMO, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' }]);
    const byId = new Map(members.map((m) => [m.instanceId, m]));
    expect(byId.get(M_MOMO)).toMatchObject({
      sessionModel: { providerId: PROV_GPT, modelName: 'gpt-5.2' },
      configuredModel: { providerId: PROV_GLM, modelName: 'glm-4.7' },
    });
    expect(byId.get(M_CODER)).toMatchObject({
      sessionModel: null,
      configuredModel: { providerId: PROV_DS, modelName: 'deepseek-chat' },
    });
    // 返回的是整份会话成员清单（会话成员顺序）
    expect(members.map((m) => m.instanceId)).toEqual([M_MOMO, M_CODER, M_REVIEWER]);

    expect(systemBodies(sid)).toEqual(['本会话模型：glm-4.7 → gpt-5.2（Momo）']);
    expect(pushed).toEqual([['session:message', expect.objectContaining({ sessionId: sid, sender: 'system', body: '本会话模型：glm-4.7 → gpt-5.2（Momo）' })]]);
    // 解析链：这一轮起该成员在本会话用临时模型；别的会话不受影响
    expect(resolveTurnModel(sid, M_MOMO)).toMatchObject({ source: 'session', modelName: 'gpt-5.2' });
    expect(resolveTurnModel(roSid, M_MOMO)).toMatchObject({ source: 'definition', modelName: 'glm-4.7' });
  });

  it('同步到全部：三个成员一次落三行；来源不同时文案逐成员（没有模型的成员标「未配置」）', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO, M_CODER, M_REVIEWER], model: GPT });

    expect(tempRowsOf(sid)).toEqual([
      { instance_id: M_CODER, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' },
      { instance_id: M_MOMO, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' },
      { instance_id: M_REVIEWER, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' },
    ]);
    expect(systemBodies(sid)).toEqual([
      '本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2；Reviewer 未配置 → gpt-5.2',
    ]);
    expect(pushed).toHaveLength(1);
  });

  it('来源模型相同的多个成员走括号句式', () => {
    // Momo 与 Outsider 同模型——但 Outsider 不在本会话；换一个两名同源成员的会话
    const s2 = createCollabSession(WS, '同源会话', {
      type: 'members',
      instanceIds: [M_MOMO, M_OUTSIDER],
      leaderInstanceId: M_MOMO,
    }).id;
    orderMembers(s2, [M_MOMO, M_OUTSIDER]);
    insertMessage({ sessionId: s2, sender: 'owner', eventType: 'm.room.message', body: '你好' });
    // 入参顺序故意反过来：提示行按会话成员顺序，不按入参顺序
    setSessionModelOverride({ sessionId: s2, instanceIds: [M_OUTSIDER, M_MOMO], model: GPT });
    expect(systemBodies(s2)).toEqual(['本会话模型：glm-4.7 → gpt-5.2（Momo、Outsider）']);
  });

  it('已切过一次再切：行是覆盖不是两行；提示行记的是上一次的临时模型', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: { providerId: PROV_DS, modelName: 'deepseek-chat' } });

    expect(tempRowsOf(sid)).toEqual([{ instance_id: M_MOMO, model_provider_id: PROV_DS, model_name: 'deepseek-chat' }]);
    expect(systemBodies(sid)).toEqual([
      '本会话模型：glm-4.7 → gpt-5.2（Momo）',
      '本会话模型：gpt-5.2 → deepseek-chat（Momo）',
    ]);
  });

  it('选的就是当前的临时模型（无变化）→ 不落系统行、不推送', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    pushed.length = 0;

    const members = setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });

    expect(tempRowsOf(sid)).toHaveLength(1);
    expect(systemBodies(sid)).toEqual(['本会话模型：glm-4.7 → gpt-5.2（Momo）']);
    expect(pushed).toEqual([]);
    expect(members.find((m) => m.instanceId === M_MOMO)?.sessionModel).toEqual(GPT);
  });

  it('空会话（还没有任何消息）切换：不落系统行、不推送——落了它就不再是空会话，换对象会被拒', () => {
    const empty = createCollabSession(WS, '空会话', { type: 'agent', instanceId: M_CODER }).id;

    setSessionModelOverride({ sessionId: empty, instanceIds: [M_CODER], model: GPT });

    expect(tempRow(empty, M_CODER)).toEqual({ model_provider_id: PROV_GPT, model_name: 'gpt-5.2' });
    expect(systemBodies(empty)).toEqual([]);
    expect(pushed).toEqual([]);
    // 仍是空会话：换对象照常，被换出成员的临时行随成员替换清掉
    updateEmptySessionTarget(empty, { type: 'agent', instanceId: M_MOMO });
    expect(tempRowsOf(empty)).toEqual([]);
  });

  it('会话一旦有消息（哪怕只是一条用户消息）：切换照常落系统行', () => {
    const s = createCollabSession(WS, '有消息的会话', { type: 'agent', instanceId: M_CODER }).id;
    insertMessage({ sessionId: s, sender: 'owner', eventType: 'm.room.message', body: '你好' });

    setSessionModelOverride({ sessionId: s, instanceIds: [M_CODER], model: GPT });

    expect(systemBodies(s)).toEqual(['本会话模型：deepseek-chat → gpt-5.2（Coder）']);
  });

  it('切换不触发任何重配置（下一轮自然生效）', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: null });
    expect(reconfigureSpies.reconfigureMemberRuntime).not.toHaveBeenCalled();
    expect(reconfigureSpies.reconfigureScopeRuntime).not.toHaveBeenCalled();
  });

  // 2026-12-24 负责人反馈：任务委派生成的执行会话（kind=task_execution）也要能临时切模型
  it('本地任务执行会话：允许切换与清除——落临时行 / 系统行，解析链生效，不触发重配置', () => {
    insertMessage({ sessionId: execSid, sender: 'owner', eventType: 'm.room.message', body: '任务简报' });

    const members = setSessionModelOverride({ sessionId: execSid, instanceIds: [M_MOMO], model: GPT });
    expect(tempRowsOf(execSid)).toEqual([
      { instance_id: M_MOMO, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' },
    ]);
    expect(members.map((m) => m.instanceId)).toEqual([M_MOMO]);
    expect(members[0]).toMatchObject({
      sessionModel: { providerId: PROV_GPT, modelName: 'gpt-5.2' },
      configuredModel: { providerId: PROV_GLM, modelName: 'glm-4.7' },
    });
    expect(systemBodies(execSid)).toEqual(['本会话模型：glm-4.7 → gpt-5.2（Momo）']);
    expect(pushed).toEqual([
      ['session:message', expect.objectContaining({ sessionId: execSid, sender: 'system', body: '本会话模型：glm-4.7 → gpt-5.2（Momo）' })],
    ]);
    expect(resolveTurnModel(execSid, M_MOMO)).toMatchObject({ source: 'session', modelName: 'gpt-5.2' });
    expect(Object.values(reconfigureSpies).every((spy) => spy.mock.calls.length === 0)).toBe(true);

    setSessionModelOverride({ sessionId: execSid, instanceIds: [M_MOMO], model: null });
    expect(tempRowsOf(execSid)).toEqual([]);
    expect(resolveTurnModel(execSid, M_MOMO)).toMatchObject({ source: 'definition', modelName: 'glm-4.7' });
    expect(systemBodies(execSid)).toEqual([
      '本会话模型：glm-4.7 → gpt-5.2（Momo）',
      '本会话模型已恢复默认（Momo）',
    ]);
  });
});

describe('选了与配置相同的模型等于清除', () => {
  it('该成员已有临时行、配置模型即所选 → 行被删、落「已恢复默认」行（不落切换行）', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: GPT });
    expect(tempRow(sid, M_CODER)).toBeDefined();
    pushed.length = 0;

    const members = setSessionModelOverride({
      sessionId: sid,
      instanceIds: [M_CODER],
      model: { providerId: PROV_DS, modelName: 'deepseek-chat' },
    });

    expect(tempRow(sid, M_CODER)).toBeUndefined();
    expect(systemBodies(sid)).toEqual(['本会话模型：deepseek-chat → gpt-5.2（Coder）', '本会话模型已恢复默认（Coder）']);
    expect(pushed).toEqual([
      ['session:message', expect.objectContaining({ body: '本会话模型已恢复默认（Coder）' })],
    ]);
    expect(members.find((m) => m.instanceId === M_CODER)).toMatchObject({
      sessionModel: null,
      configuredModel: { providerId: PROV_DS, modelName: 'deepseek-chat' },
    });
  });

  it('成员配置后来改成与临时行相同：再选它 → 这一行成了多余的，照样清掉并记「已恢复默认」', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: GPT });
    // 成员配置改成 gpt-5.2（成员编辑弹窗保存）
    getDb()
      .prepare(`UPDATE workspace_agent_members SET model_provider_id = ?, model_name = 'gpt-5.2' WHERE instance_id = ?`)
      .run(PROV_GPT, M_CODER);
    pushed.length = 0;

    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: GPT });

    expect(tempRow(sid, M_CODER)).toBeUndefined();
    expect(systemBodies(sid).slice(-1)).toEqual(['本会话模型已恢复默认（Coder）']);
  });

  it('成员本来就在默认上（没有临时行）又选了配置模型 → 零写入、无系统行', () => {
    setSessionModelOverride({
      sessionId: sid,
      instanceIds: [M_MOMO],
      model: { providerId: PROV_GLM, modelName: 'glm-4.7' },
    });
    expect(tempRowsOf(sid)).toEqual([]);
    expectNoNotice(sid);
  });

  it('同步到全部时有的成员切换、有的回到默认：切换行与恢复行各一条', () => {
    // 先把 Coder 切走，再给全员选 Coder 的配置模型
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: GPT });
    pushed.length = 0;

    setSessionModelOverride({
      sessionId: sid,
      instanceIds: [M_MOMO, M_CODER],
      model: { providerId: PROV_DS, modelName: 'deepseek-chat' },
    });

    expect(tempRowsOf(sid)).toEqual([{ instance_id: M_MOMO, model_provider_id: PROV_DS, model_name: 'deepseek-chat' }]);
    expect(systemBodies(sid).slice(-2)).toEqual([
      '本会话模型：glm-4.7 → deepseek-chat（Momo）',
      '本会话模型已恢复默认（Coder）',
    ]);
  });
});

describe('恢复默认（model: null）', () => {
  it('删行；文案「本会话模型已恢复默认（Momo、Coder）」；没有临时行的成员不出现在文案里', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO, M_CODER], model: GPT });
    pushed.length = 0;

    const members = setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER, M_MOMO, M_REVIEWER], model: null });

    expect(tempRowsOf(sid)).toEqual([]);
    // 顺序按会话成员顺序（不是 instanceIds 的顺序）
    expect(systemBodies(sid).slice(-1)).toEqual(['本会话模型已恢复默认（Momo、Coder）']);
    expect(pushed).toEqual([['session:message', expect.objectContaining({ body: '本会话模型已恢复默认（Momo、Coder）' })]]);
    expect(members.map((m) => m.sessionModel)).toEqual([null, null, null]);
  });

  it('清除时供应商不需要存在（只要求会话与成员匹配）：供应商已被删的残留临时行照样清得掉', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    getDb().prepare('DELETE FROM model_providers WHERE id = ?').run(PROV_GPT);
    pushed.length = 0;

    const members = setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: null });

    expect(tempRowsOf(sid)).toEqual([]);
    expect(members.find((m) => m.instanceId === M_MOMO)?.sessionModel).toBeNull();
    expect(systemBodies(sid).slice(-1)).toEqual(['本会话模型已恢复默认（Momo）']);
  });

  it('全都没有临时行 → 零写入、无系统行', () => {
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: null });
    expect(tempRowsOf(sid)).toEqual([]);
    expectNoNotice(sid);
  });
});

describe('setModelOverride 校验（报错且零写入、无系统行）', () => {
  const cases: Array<[string, () => unknown, RegExp]> = [
    ['只读（委派跟踪）会话', () => setSessionModelOverride({ sessionId: roSid, instanceIds: [M_MOMO], model: GPT }), /只读会话/],
    ['只读会话的清除同样拒绝', () => setSessionModelOverride({ sessionId: roSid, instanceIds: [M_MOMO], model: null }), /只读会话/],
    ['非会话成员', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_OUTSIDER], model: GPT }), /成员不在本会话中/],
    ['清单里混了一个非成员 → 一个都不写', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO, M_OUTSIDER], model: GPT }), /成员不在本会话中/],
    ['空 instanceIds', () => setSessionModelOverride({ sessionId: sid, instanceIds: [], model: GPT }), /至少选择一个成员/],
    ['供应商不存在', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: { providerId: 'prov-gone', modelName: 'm' } }), /供应商不存在/],
    ['会话不存在', () => setSessionModelOverride({ sessionId: 'no-such-session', instanceIds: [M_MOMO], model: GPT }), /会话不存在/],
    // 载荷形状先验（IPC 载荷不可信，与 agent:setMemberModel 同款）：人话报错，不是裸 TypeError
    // 或「会话不存在: undefined」
    ['sessionId 缺失', () => setSessionModelOverride({ sessionId: undefined as never, instanceIds: [M_MOMO], model: GPT }), /入参格式不正确.*sessionId 须为非空字符串/],
    ['sessionId 空串', () => setSessionModelOverride({ sessionId: '', instanceIds: [M_MOMO], model: GPT }), /sessionId 须为非空字符串/],
    ['sessionId 不是字符串', () => setSessionModelOverride({ sessionId: 42 as never, instanceIds: [M_MOMO], model: GPT }), /sessionId 须为非空字符串/],
    ['instanceIds 不是数组', () => setSessionModelOverride({ sessionId: sid, instanceIds: 'm-momo' as never, model: GPT }), /instanceIds 须为成员 id 数组/],
    ['instanceIds 里有非字符串', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO, 42] as never, model: GPT }), /instanceIds 须为成员 id 数组/],
    ['model 缺失（undefined）', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: undefined as never }), /入参格式不正确.*缺 model（null = 恢复默认）/],
    ['model 非对象', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: 'prov-gpt' as never }), /model 须为 \{ providerId, modelName \} 对象或 null/],
    ['model 是数组', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: [PROV_GPT] as never }), /model 须为 \{ providerId, modelName \} 对象或 null/],
    ['model 缺模型名', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: { providerId: PROV_GPT } as never }), /model\.modelName 须为非空字符串/],
    ['model 供应商 id 空串', () => setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: { providerId: '', modelName: 'gpt-5.2' } }), /model\.providerId 须为非空字符串/],
  ];

  for (const [label, run, pattern] of cases) {
    it(`${label} → ${pattern}`, () => {
      expect(run).toThrow(pattern);
      expect(tempRowsOf(sid)).toEqual([]);
      expect(tempRowsOf(execSid)).toEqual([]);
      expect(tempRowsOf(roSid)).toEqual([]);
      expectNoNotice(sid);
      expectNoNotice(execSid);
      expectNoNotice(roSid);
    });
  }

  it('只读口径与列表一致：带外派任务的会话在 getSessionsForWorkspace 里也是 readOnly', () => {
    const summaries = getSessionsForWorkspace(WS);
    expect(summaries.find((s) => s.id === roSid)?.readOnly).toBe(true);
    expect(summaries.find((s) => s.id === sid)?.readOnly).toBe(false);
  });

  it('远端绑定会话：切模型抛远端文案、零写入（即使无 out 任务）', () => {
    const remote = createCollabSession(WS, '远端会话', { type: 'agent', instanceId: M_MOMO }).id;
    insertRemoteBinding({
      sessionId: remote,
      origin: 'delegation',
      nodeId: 'node-w',
      groupId: 'g-1',
      workspaceName: 'WS',
    });

    expect(() =>
      setSessionModelOverride({ sessionId: remote, instanceIds: [M_MOMO], model: GPT }),
    ).toThrow('远端会话的模型由对端配置决定，不能切换');
    expect(tempRowsOf(remote)).toEqual([]);
    expect(systemBodies(remote)).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it('远端绑定会话同时关联非终态 out 任务：抛远端文案（而不是旧的只读委派跟踪文案）；列表 readOnly=false', () => {
    const remote = createCollabSession(WS, '远端跟踪会话', { type: 'agent', instanceId: M_MOMO }).id;
    insertRemoteBinding({
      sessionId: remote,
      origin: 'delegation',
      nodeId: 'node-w',
      groupId: 'g-1',
      workspaceName: 'WS',
    });
    const task = insertTask({
      workspaceId: WS,
      title: '外派任务',
      creatorUserId: '@owner:s',
      executionSessionId: remote,
      status: 'in_progress',
    });
    updateTask(task.id, { delegationRole: 'out' });

    expect(() =>
      setSessionModelOverride({ sessionId: remote, instanceIds: [M_MOMO], model: GPT }),
    ).toThrow('远端会话的模型由对端配置决定，不能切换');
    expect(tempRowsOf(remote)).toEqual([]);
    expect(systemBodies(remote)).toEqual([]);
    expect(pushed).toEqual([]);

    const summary = getSessionsForWorkspace(WS).find((s) => s.id === remote)!;
    expect(summary.readOnly).toBe(false);
    expect(summary.remote).not.toBeNull();
  });
});

// ─── IPC 接线 ────────────────────────────────────────────────────────────────

describe('session:setModelOverride handler', () => {
  it('三个位置参数原样交给服务并返回会话成员清单', async () => {
    const r = (await handlerOf('session:setModelOverride')(null, sid, [M_MOMO], GPT)) as SessionMemberInfo[];

    expect(tempRow(sid, M_MOMO)).toEqual({ model_provider_id: PROV_GPT, model_name: 'gpt-5.2' });
    expect(r.find((m) => m.instanceId === M_MOMO)?.sessionModel).toEqual(GPT);
  });

  it('服务报错原样抛给 renderer（Electron IPC 只保 message）', async () => {
    await expect(handlerOf('session:setModelOverride')(null, sid, [], GPT)).rejects.toThrow('至少选择一个成员');
  });

  it('载荷形状不对 → 抛的是人话 Error（不是裸 TypeError）', async () => {
    let caught: unknown;
    try {
      await handlerOf('session:setModelOverride')(null, sid, [M_MOMO], undefined);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(TypeError);
    expect((caught as Error).message).toContain('缺 model（null = 恢复默认）');
    expect(tempRowsOf(sid)).toEqual([]);
  });
});

// ─── 空会话换对象清临时 ──────────────────────────────────────────────────────

describe('空会话换对象清临时', () => {
  it('被换出成员的临时行消失，换入成员没有，留下来的成员保留自己的', () => {
    const empty = createCollabSession(WS, '空会话', {
      type: 'members',
      instanceIds: [M_MOMO, M_CODER],
      leaderInstanceId: M_MOMO,
    }).id;
    setSessionModelOverride({ sessionId: empty, instanceIds: [M_MOMO, M_CODER], model: GPT });
    expect(tempRowsOf(empty)).toHaveLength(2);

    // Momo 换成 Outsider；Coder 留下并成为主智能体
    updateEmptySessionTarget(empty, {
      type: 'members',
      instanceIds: [M_OUTSIDER, M_CODER],
      leaderInstanceId: M_CODER,
    });

    expect(tempRowsOf(empty)).toEqual([{ instance_id: M_CODER, model_provider_id: PROV_GPT, model_name: 'gpt-5.2' }]);
  });

  it('全员换成另一个成员：原成员的临时行全部清掉；只清本会话的（同一成员在别的会话的临时行不动）', () => {
    const empty = createCollabSession(WS, '空会话', {
      type: 'members',
      instanceIds: [M_MOMO, M_CODER],
      leaderInstanceId: M_MOMO,
    }).id;
    setSessionModelOverride({ sessionId: empty, instanceIds: [M_MOMO, M_CODER], model: GPT });
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: { providerId: PROV_DS, modelName: 'deepseek-r1' } });

    updateEmptySessionTarget(empty, { type: 'agent', instanceId: M_OUTSIDER });

    expect(tempRowsOf(empty)).toEqual([]);
    // 主会话里 Coder 的临时行原样保留
    expect(tempRow(sid, M_CODER)).toEqual({ model_provider_id: PROV_DS, model_name: 'deepseek-r1' });
  });
});

// ─── 删供应商清会话临时 ──────────────────────────────────────────────────────

describe('删供应商清会话临时', () => {
  it('只有会话临时引用 → 删除成功；临时行被清；受影响会话各落一条「已恢复默认」行并推送；密钥照删', async () => {
    const other = createCollabSession(WS, '另一个会话', { type: 'agent', instanceId: M_CODER }).id;
    insertMessage({ sessionId: other, sender: 'owner', eventType: 'm.room.message', body: '你好' });
    // 主会话里故意按与会话成员顺序相反的次序设置（Coder 先、Momo 后）——提示行里的成员名
    // 必须按会话成员顺序（Momo、Coder），不是行的写入顺序
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_CODER], model: GPT });
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    setSessionModelOverride({ sessionId: other, instanceIds: [M_CODER], model: GPT });
    pushed.length = 0;

    await deleteProvider(PROV_GPT);

    expect(getProvider(PROV_GPT)).toBeNull();
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM session_model_overrides WHERE model_provider_id = ?').get(PROV_GPT)).toEqual({ n: 0 });
    expect(secrets.has(`provider.${PROV_GPT}.api_key`)).toBe(false);
    expect(systemBodies(sid).slice(-1)).toEqual(['本会话模型已恢复默认（Momo、Coder）']);
    expect(systemBodies(other).slice(-1)).toEqual(['本会话模型已恢复默认（Coder）']);
    // 两个会话各推一条（会话先后由创建时间定——同毫秒创建时顺序不定，这里只比内容）
    const pushedBodies = pushedMessageRows().map((row) => row.body).sort();
    expect(pushedBodies).toEqual(['本会话模型已恢复默认（Coder）', '本会话模型已恢复默认（Momo、Coder）'].sort());
    // 会话列表刷新广播：一次删除只广播一次（不是每个会话一次）
    expect(listChangedCount()).toBe(1);
  });

  it('空会话上的临时行被清时不落系统行（落了就不再是空会话）', async () => {
    const empty = createCollabSession(WS, '空会话', { type: 'agent', instanceId: M_CODER }).id;
    setSessionModelOverride({ sessionId: empty, instanceIds: [M_CODER], model: GPT });

    await deleteProvider(PROV_GPT);

    expect(tempRowsOf(empty)).toEqual([]);
    expect(systemBodies(empty)).toEqual([]);
  });

  it('只有空会话引用 → 删除成功、临时行被清、广播一次 session:listChanged（空会话没有系统行可推，不广播头部芯片与成员面板就一直停在旧值）', async () => {
    const empty = createCollabSession(WS, '空会话', { type: 'agent', instanceId: M_CODER }).id;
    setSessionModelOverride({ sessionId: empty, instanceIds: [M_CODER], model: GPT });
    pushed.length = 0;

    await deleteProvider(PROV_GPT);

    expect(getProvider(PROV_GPT)).toBeNull();
    expect(tempRowsOf(empty)).toEqual([]);
    // 成员回到配置模型（Coder 的定义模型在别的供应商）——界面要靠这次广播重拉才看得到
    expect(resolveTurnModel(empty, M_CODER)).toEqual({
      source: 'definition', providerId: PROV_DS, modelName: 'deepseek-chat', thinkingJson: null,
    });
    expect(systemBodies(empty)).toEqual([]);
    expect(listChangedCount()).toBe(1);
    expect(pushedMessageRows()).toEqual([]);
  });

  it('没有任何引用 → 照旧删除，不落系统行', async () => {
    await deleteProvider(PROV_GPT);
    expect(getProvider(PROV_GPT)).toBeNull();
    expectNoNotice(sid);
    // 没清任何会话临时行 → 不广播
    expect(listChangedCount()).toBe(0);
  });

  it('定义或成员配置仍引用 → 照旧阻断、零写入：供应商在、临时行不动、无系统行', async () => {
    // 成员配置引用 prov-gpt
    getDb()
      .prepare(`UPDATE workspace_agent_members SET model_provider_id = ?, model_name = 'gpt-5.2' WHERE instance_id = ?`)
      .run(PROV_GPT, M_CODER);
    setSessionModelOverride({ sessionId: sid, instanceIds: [M_MOMO], model: GPT });
    const bodiesBefore = systemBodies(sid);
    pushed.length = 0;

    await expect(deleteProvider(PROV_GPT)).rejects.toThrow('供应商正在被 1 个工作空间成员单独使用：Coder（工作空间「WS」）');

    expect(getProvider(PROV_GPT)).not.toBeNull();
    expect(tempRow(sid, M_MOMO)).toEqual({ model_provider_id: PROV_GPT, model_name: 'gpt-5.2' });
    expect(systemBodies(sid)).toEqual(bodiesBefore); // 没有新的系统行
    expect(pushed).toEqual([]);
  });

  it('定义与临时同时引用 → 阻断；文案只列阻断方，不再让用户「先去恢复默认模型」；临时行与供应商都不动', async () => {
    // 给 prov-glm 也造一条会话临时引用（Coder 的配置在别的供应商，这是一次真切换）
    setSessionModelOverride({
      sessionId: sid,
      instanceIds: [M_CODER],
      model: { providerId: PROV_GLM, modelName: 'glm-4.6' },
    });
    pushed.length = 0;

    await expect(deleteProvider(PROV_GLM)).rejects.toThrow('供应商正在被 2 个智能体使用：Momo、Outsider。');
    await expect(deleteProvider(PROV_GLM)).rejects.not.toThrow('用作临时模型');

    expect(getProvider(PROV_GLM)).not.toBeNull();
    expect(tempRow(sid, M_CODER)).toEqual({ model_provider_id: PROV_GLM, model_name: 'glm-4.6' });
    expect(systemBodies(sid).slice(-1)).toEqual(['本会话模型：deepseek-chat → glm-4.6（Coder）']);
    expect(pushed).toEqual([]);
  });
});

// ─── 三处成对契约 ────────────────────────────────────────────────────────────

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');

describe('session:setModelOverride 三处成对', () => {
  it('主进程 handler：三个位置参数 (sessionId, instanceIds, model)', () => {
    const src = read('electron/src/main/im/session.ipc.handlers.ts');
    const match = src.match(/ipcMain\.handle\(\s*'session:setModelOverride'\s*,\s*async \(([^)]*)\)/);
    expect(match, '主进程源码里没有 session:setModelOverride 的 handler').not.toBeNull();
    expect(match![1]!.split(',').map((d) => d.trim())).toEqual([
      '_evt',
      'sessionId: string',
      'instanceIds: string[]',
      'model: SessionModelRef | null',
    ]);
  });

  it('preload：同序透传三个实参', () => {
    const src = read('electron/src/preload/index.ts');
    expect(src).toMatch(
      /setModelOverride: \(sessionId: string, instanceIds: string\[\], model: SessionModelRef \| null\) =>\s*invoke\('session:setModelOverride', sessionId, instanceIds, model\)/,
    );
  });

  it('渲染层类型：入参三参同序，返回 SessionMemberInfo[]', () => {
    const src = read('renderer/src/ipc/types.d.ts');
    expect(src).toMatch(
      /setModelOverride\(\s*sessionId: string,\s*instanceIds: string\[\],\s*model: SessionModelRef \| null,?\s*\): Promise<SessionMemberInfo\[\]>;/,
    );
  });
});
