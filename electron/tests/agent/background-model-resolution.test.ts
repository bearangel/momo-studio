// electron/tests/agent/background-model-resolution.test.ts
//
// 后台调用读成员配置模型、压缩摘要跟随会话临时（spec
// docs/specs/2026-12-15-member-session-model-override-design.md §5.3 #10 / #11、D7）。
// 锁什么：
//   - 会话命名与记忆提取（resolveSessionLlm）用**成员配置模型**（成员配置 ?? 定义），
//     **不认**会话临时模型——同一个成员同一次会话里临时切到别的模型，命名与记忆提取照旧
//   - 压缩摘要跟随**发起该回合的成员在本会话的实际模型**（会话临时 ?? 成员配置 ?? 定义）：
//     generateCompaction 按 (sessionId, instanceId) 解析；runtime-spawner 的压缩桥把发起压缩的
//     子进程所属成员传进去（tests/compaction/ipc-bridge.test.ts）；/compact 命令没有发起回合，
//     取会话接待成员
//   - 错误路径：成员三层都没有模型时压缩报「未配置可用模型服务」——别的成员的会话临时模型
//     不顶上；模型所在供应商已不存在、供应商密钥缺失同样报错（不静默换别的模型）
//
// 夹具：AP_USER_DATA_DIR 指向临时目录 + runMigrations()（真实迁移到 097）；密钥环装假实现
// （setKeychainImpl），不触真实钥匙串。只 mock 网络边界 createLLMProvider——解析链、成员 /
// 会话 / 临时模型的读取、密钥解析全部走真实实现。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（进程边界：控制台 / 日志文件）——库与写入路径全部真实
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { createLLMProviderMock, chatMock } = vi.hoisted(() => ({
  createLLMProviderMock: vi.fn(),
  chatMock: vi.fn(),
}));

vi.mock('../../src/main/agent/llm-provider', () => ({
  createLLMProvider: createLLMProviderMock,
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { insertMessage, listMessagesBySession } from '../../src/main/storage/messages/repo';
import {
  resolveSessionLlm,
  scheduleExtraction,
  __resetExtractionStateForTest,
} from '../../src/main/memory/extraction';
import { scheduleLlmTitle } from '../../src/main/im/session-naming';
import { generateCompaction } from '../../src/main/compaction/service';
import { handleSessionCommand } from '../../src/main/im/session-service';

const tmpRoot = path.join(os.tmpdir(), `ap-background-model-${process.pid}`);

/** 密钥环假实现（键形如 provider.<id>.api_key） */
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

/** createLLMProvider 首参里与模型选择有关的三项，外加解析出的密钥 */
interface ModelArg {
  provider: string;
  model: string;
  baseUrl: string;
  apiKey: string;
}

/** 第 callIndex + 1 次 createLLMProvider 调用的模型参数（0 起） */
function modelArg(callIndex = 0): ModelArg {
  const call = createLLMProviderMock.mock.calls[callIndex];
  if (!call) throw new Error(`createLLMProvider 未被调用第 ${callIndex + 1} 次`);
  const [model, apiKey] = call as unknown as [
    { provider?: string; model: string; baseUrl?: string },
    string,
  ];
  return { provider: model.provider ?? '', model: model.model, baseUrl: model.baseUrl ?? '', apiKey };
}

/** 让 chat 返回一段非空正文（摘要 / 标题 / 记忆提取的 JSON 都能过各自的后置校验） */
function chatReturns(content: string): void {
  chatMock.mockResolvedValue({ content, toolCalls: [], finishReason: 'stop' });
}

const WORKSPACE_ID = 'ws1';
/** 接待成员（会话 leader） */
const M_LEADER = 'm-leader';
/** 同会话的另一个成员 */
const M_PEER = 'm-peer';
/** 定义没有模型的成员 */
const M_BARE = 'm-bare';
/** beforeEach 内重建（insertSession 生成随机 id） */
let sessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
  sessionId = makeSession('测试会话', [
    { instanceId: M_LEADER, isLeader: true },
    { instanceId: M_PEER, isLeader: false },
  ]);
  createLLMProviderMock.mockReset();
  createLLMProviderMock.mockImplementation(() => ({ chat: chatMock }));
  chatMock.mockReset();
  chatReturns('{"memories":[]}');
  __resetExtractionStateForTest();
});

afterEach(() => {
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
  ).run(WORKSPACE_ID);

  const seedProvider = db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, 'openai', NULL, NULL)`,
  );
  seedProvider.run('prov-a', 'A', 'https://prov-a.test/v1', 'provider.prov-a.api_key');
  seedProvider.run('prov-b', 'B', 'https://prov-b.test/v1', 'provider.prov-b.api_key');
  seedProvider.run('prov-c', 'C', 'https://prov-c.test/v1', 'provider.prov-c.api_key');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  secrets.set('provider.prov-c.api_key', 'key-c');

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, NULL)`,
  );
  // def-a / def-a2：定义自带模型 m-a（prov-a）——同工作空间同定义只能有一个成员，
  // 两个成员各挂一个模型相同的定义；def-none：定义没有模型
  seedDef.run('def-a', 'A', 'def-a', 'prov-a', 'm-a');
  seedDef.run('def-a2', 'A2', 'def-a2', 'prov-a', 'm-a');
  seedDef.run('def-none', 'N', 'def-none', null, 'whatever');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 0)`,
  );
  seedMember.run(M_LEADER, WORKSPACE_ID, 'def-a', 'agent-leader');
  seedMember.run(M_PEER, WORKSPACE_ID, 'def-a2', 'agent-peer');
  seedMember.run(M_BARE, WORKSPACE_ID, 'def-none', 'agent-bare');
}

/** 建一个 chat 会话并写入成员（is_leader 是建会时的接待快照） */
function makeSession(
  title: string,
  members: ReadonlyArray<{ instanceId: string; isLeader: boolean }>,
): string {
  const row = insertSession({ workspaceId: WORKSPACE_ID, title, titleAuto: true, kind: 'chat' });
  for (const m of members) addSessionMember(row.id, m.instanceId, m.isLeader);
  return row.id;
}

/** 成员配置（workspace_agent_members 三列） */
function setMemberModel(instanceId: string, providerId: string, modelName: string): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET model_provider_id = ?, model_name = ?, thinking_json = NULL
        WHERE instance_id = ?`,
    )
    .run(providerId, modelName, instanceId);
}

/** 会话临时模型（session_model_overrides 一行） */
function setSessionModel(
  sid: string,
  instanceId: string,
  providerId: string,
  modelName: string,
): void {
  getDb()
    .prepare(
      `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
       VALUES (?, ?, ?, ?)`,
    )
    .run(sid, instanceId, providerId, modelName);
}

/** 给会话放两轮「用户 → 助手」对话（/compact 需要最近一轮之外还有更早历史） */
function seedTwoRounds(sid: string): void {
  let seq = 0;
  const put = (sender: string, body: string): void => {
    seq += 1;
    const row = insertMessage({ sessionId: sid, sender, eventType: 'm.room.message', body });
    // created_at 同毫秒排序不保证：显式拉开时间戳
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(1_000 + seq, row.id);
  };
  put('owner', '第一轮问题');
  put('agent-leader', '第一轮回答');
  put('owner', '第二轮问题');
  put('agent-leader', '第二轮回答');
}

// ─── 命名与记忆提取：成员配置模型，不认会话临时 ─────────────────────────────

describe('命名与记忆提取用成员配置、不认会话临时（spec §5.3 #10）', () => {
  it('成员配置 m-b、会话临时 m-c → resolveSessionLlm 用成员配置 m-b（端点与密钥也是 m-b 所在供应商的）', async () => {
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');

    const llm = await resolveSessionLlm(sessionId);

    expect(llm).not.toBeNull();
    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-b',
      baseUrl: 'https://prov-b.test/v1',
      apiKey: 'key-b',
    });
  });

  it('没有成员配置 → 用定义的模型 m-a（会话临时 m-c 仍不认）', async () => {
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');

    const llm = await resolveSessionLlm(sessionId);

    expect(llm).not.toBeNull();
    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-a',
      baseUrl: 'https://prov-a.test/v1',
      apiKey: 'key-a',
    });
  });

  it('接待成员有会话临时模型、但成员三层都没有模型（定义无模型、无成员配置）→ null，不调 LLM', async () => {
    const bare = makeSession('裸会话', [{ instanceId: M_BARE, isLeader: true }]);
    setSessionModel(bare, M_BARE, 'prov-c', 'm-c');

    const llm = await resolveSessionLlm(bare);

    expect(llm).toBeNull();
    expect(createLLMProviderMock).not.toHaveBeenCalled();
  });

  it('会话命名（scheduleLlmTitle）同样用成员配置 m-b，不认会话临时 m-c', async () => {
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');
    insertMessage({ sessionId, sender: 'owner', eventType: 'm.room.message', body: '帮我写个登录页' });
    chatReturns('登录页实现');

    scheduleLlmTitle(sessionId);
    await vi.waitFor(() => {
      expect(createLLMProviderMock).toHaveBeenCalledTimes(1);
    });

    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-b',
      baseUrl: 'https://prov-b.test/v1',
      apiKey: 'key-b',
    });
  });

  it('记忆提取（scheduleExtraction 的 LLM 调用）用成员配置 m-b，不认会话临时 m-c', async () => {
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');
    seedTwoRounds(sessionId);

    scheduleExtraction(sessionId);
    await vi.waitFor(() => {
      expect(createLLMProviderMock).toHaveBeenCalledTimes(1);
    });

    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-b',
      baseUrl: 'https://prov-b.test/v1',
      apiKey: 'key-b',
    });
  });
});

// ─── 压缩摘要：跟随发起成员在本会话的实际模型 ───────────────────────────────

describe('压缩摘要跟随会话临时模型（spec §5.3 #11、D7）', () => {
  it('成员配置 m-b、会话临时 m-c → generateCompaction 用会话临时 m-c', async () => {
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');
    chatReturns('结构化摘要');

    const r = await generateCompaction({
      sessionId,
      conversation: '[用户]: 你好',
      instanceId: M_LEADER,
    });

    expect(r.summary).toBe('结构化摘要');
    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-c',
      baseUrl: 'https://prov-c.test/v1',
      apiKey: 'key-c',
    });
  });

  it('没有会话临时 → 用成员配置 m-b；成员配置也没有 → 用定义的 m-a', async () => {
    chatReturns('结构化摘要');
    setMemberModel(M_LEADER, 'prov-b', 'm-b');

    await generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_LEADER });
    expect(modelArg(0)).toMatchObject({ model: 'm-b', apiKey: 'key-b' });

    getDb()
      .prepare(
        `UPDATE workspace_agent_members SET model_provider_id = NULL, model_name = NULL WHERE instance_id = ?`,
      )
      .run(M_LEADER);
    await generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_LEADER });
    expect(modelArg(1)).toMatchObject({ model: 'm-a', apiKey: 'key-a' });
  });

  it('按发起压缩的成员解析：临时模型只在 m-peer 上，m-leader 发起的压缩不跟着换', async () => {
    chatReturns('结构化摘要');
    setSessionModel(sessionId, M_PEER, 'prov-c', 'm-c');

    await generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_PEER });
    expect(modelArg(0)).toMatchObject({ model: 'm-c', apiKey: 'key-c' });

    await generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_LEADER });
    expect(modelArg(1)).toMatchObject({ model: 'm-a', apiKey: 'key-a' });
  });

  it('发起成员三层都没有模型 → 报「未配置可用模型服务」；同会话别的成员的临时模型不顶上', async () => {
    const mixed = makeSession('混合会话', [
      { instanceId: M_BARE, isLeader: true },
      { instanceId: M_PEER, isLeader: false },
    ]);
    setSessionModel(mixed, M_PEER, 'prov-c', 'm-c');

    await expect(
      generateCompaction({ sessionId: mixed, conversation: '[用户]: 你好', instanceId: M_BARE }),
    ).rejects.toThrow('未配置可用模型服务');
    expect(createLLMProviderMock).not.toHaveBeenCalled();
  });

  it('会话临时模型的供应商已不存在（ghost provider）→ 报错，不静默回落到成员配置', async () => {
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-gone', 'm-gone');

    await expect(
      generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_LEADER }),
    ).rejects.toThrow('未配置可用模型服务');
    expect(createLLMProviderMock).not.toHaveBeenCalled();
  });

  it('会话临时模型所在供应商的密钥缺失 → 报错，不把成员为别的供应商录的覆盖密钥发过去', async () => {
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');
    secrets.delete('provider.prov-c.api_key');
    // 成员的覆盖密钥绑定在 prov-a 上（spec §5.4）——不能发给 prov-c
    getDb()
      .prepare(
        `UPDATE workspace_agent_members
            SET api_key_override = 1, api_key_override_provider_id = 'prov-a'
          WHERE instance_id = ?`,
      )
      .run(M_LEADER);
    secrets.set(`agent.${M_LEADER}.api_key_override`, 'override-key-for-a');

    await expect(
      generateCompaction({ sessionId, conversation: '[用户]: 你好', instanceId: M_LEADER }),
    ).rejects.toThrow('未配置可用模型服务');
    expect(createLLMProviderMock).not.toHaveBeenCalled();
  });
});

describe('/compact 命令：没有发起回合，取会话接待成员在本会话的实际模型', () => {
  it('接待成员有会话临时 m-c → 压缩用 m-c', async () => {
    seedTwoRounds(sessionId);
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    setSessionModel(sessionId, M_LEADER, 'prov-c', 'm-c');
    chatReturns('命令路径摘要');

    const r = await handleSessionCommand({ sessionId, command: 'compact' });

    expect(r.ok).toBe(true);
    expect(modelArg()).toEqual({
      provider: 'openai',
      model: 'm-c',
      baseUrl: 'https://prov-c.test/v1',
      apiKey: 'key-c',
    });
    // 摘要确实由本次压缩产出并落进确认行
    const bodies = listMessagesBySession(sessionId).map((m) => m.body);
    expect(bodies.some((b) => b.includes('命令路径摘要'))).toBe(true);
  });

  it('接待成员没有会话临时 → 用成员配置 m-b', async () => {
    seedTwoRounds(sessionId);
    setMemberModel(M_LEADER, 'prov-b', 'm-b');
    chatReturns('命令路径摘要');

    await handleSessionCommand({ sessionId, command: 'compact' });

    expect(modelArg()).toMatchObject({ model: 'm-b', apiKey: 'key-b' });
  });
});
