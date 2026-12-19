// electron/tests/agent/unconfigured-member-pullup.test.ts
//
// 未配置成员的冷启动出路——回归锁（隔离真机验收缺陷 D1 / D2，spec
// docs/specs/2026-12-15-member-session-model-override-design.md 附录 C R-P14）。
//
// 背景：成员配置与定义都没有模型的成员开机不初始化运行时（init-runtime 的既有口径，不改）。
// 修复前拉起链只认「成员配置 ?? 定义」，会话对它设了临时模型也拉不起来——抛「未配置
// modelProviderId」后放弃派发，失败气泡还说成「模型服务不可用（供应商已删除或密钥丢失）」。
// 锁什么：
//   A. 拉起链会话感知（buildMemberRuntimeOpts）：成员配置与定义都没有模型时，带了 sessionId 且
//      该会话对它有临时模型 → 按临时模型装配（密钥按临时模型的供应商解析）；其余情形逐字保持
//      原句——没带 sessionId / 该会话没有临时行 / 成员自己有配置（不走回落）/ 解析链读库抛错
//      （warn 后按「没有」处理）/ 解析链报出的不是会话临时这一层
//   A'. keepModel（池内重配置专用的「钉住的模型」，评审 Minor 8 / 裁定 46）：同样只在成员配置与
//      定义都没有模型时才用；sessionId 与 keepModel 同时给时会话临时优先、会话没有临时行才落到
//      keepModel；走同一条校验链；opts 带有效定义的供应商（modelProviderId）
//   B. 透传：会话 id 从拉起点一路带到重算链——ensureMemberRuntime（基础 / 团队作用域）与
//      task/resume.ts（任务的执行会话）。RouterService 四个自动拉起点（routeUserChat / 叫起 /
//      routeDispatch / 补位启动）的第三实参锁在各自既有用例里（断言改准）与
//      tests/agent/dispatch-provider-gate.test.ts「补位启动的自动拉起带会话 id」
//   C. 生产接线端到端（RouterService + ensureMemberRuntime + 真重算链 + 假子进程）：未配置成员的
//      会话里有临时模型 → 发消息即按需拉起、回合载荷带 model、会话里没有失败气泡；没有临时模型 →
//      失败气泡的标题指向真实原因；临时模型清掉之后再发消息 → 回合以明确错误收尾、不静默用
//      运行时里残留的旧底座（回合起点失败关闭的接线用例在 tests/agent/turn-model-override.test.ts）
//
// 保真度（momo-test-rules）：真库（迁移之后的真实 schema）+ 真解析链 + 真 buildMemberRuntimeOpts /
// ensureMemberRuntime / 注册表 / RouterService / resumeTask；密钥环装假实现（不触真实钥匙串）。
// 只替身进程边界：runtime-spawner（假子进程，存活语义同 tests/agent/runtime-registry.test.ts）、
// RouterService 懒启动。spawn-helpers 经 vi.mock(importOriginal) 包成透传 vi.fn——行为不变，只看入参。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));
// spawn-helpers 透传 spy：只为看 buildSpawnOpts 收到的有效定义与 resolveApiKey 收到的供应商
vi.mock('../../src/main/agent/spawn-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/spawn-helpers')>();
  return {
    ...actual,
    buildSpawnOpts: vi.fn(actual.buildSpawnOpts),
    resolveApiKey: vi.fn(actual.resolveApiKey),
  };
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  setKeychainImpl,
  __resetKeychainImplForTest,
  type KeychainImpl,
} from '../../src/main/storage/keychain';
import { addSessionMember } from '../../src/main/storage/sessions/repo';
import { listMessagesBySession } from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { insertTask } from '../../src/main/storage/tasks/repo';
import * as memberModel from '../../src/main/agent/member-model';
import { buildMemberRuntimeOpts } from '../../src/main/agent/member-runtime-opts';
import { ModelNotConfiguredError } from '../../src/main/agent/model-not-configured-error';
import { buildSpawnOpts, resolveApiKey } from '../../src/main/agent/spawn-helpers';
import { getAgentDefinition } from '../../src/main/agent/agent-queries';
import * as startChain from '../../src/main/agent/start-chain';
import { ensureMemberRuntime } from '../../src/main/agent/start-chain';
import {
  agentRunners,
  __clearRuntimeRegistryForTest,
} from '../../src/main/agent/runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from '../../src/main/agent/runtime-scope';
import { RouterService } from '../../src/main/agent/router-service';
import { spawnForAgent } from '../../src/main/agent/runtime-spawner';
import { __clearLaneForTest, getLaneOf, hasLaneClaim } from '../../src/main/agent/session-lane';
import { createCollabSession } from '../../src/main/im/session-ops';
import { resumeTask } from '../../src/main/task/resume';
import { logger } from '../../src/main/logger';
import { mkSpawnChild } from './availability-runtime-stubs';
import type { AgentRunner } from '../../src/main/agent/agent-runner';
import type { AgentRuntimeOpts } from '../../src/main/agent/runtime-config';

// ─── 固定身份（失败信息里读得出是哪一个）──────────────────────────────────────

const WS_ID = 'ws1';
/** 未配置成员：定义 def-nomodel 没有模型，成员也没有配置 */
const INST_NM = 'm-nm';
/** 对照成员：定义 def-1 在 prov-a / m-def 上 */
const INST_CFG = 'm-1';
/** 与未配置成员的单人会话（基础作用域） */
const SESS_NM = 's-nm';
/** 同一成员的另一个会话——临时模型只属于设了它的那个会话 */
const SESS_OTHER = 's-other';
const TEAM_ID = 'team-1';
/** 未配置成员的会话临时模型（anthropic 供应商——与定义的 openai 平台看得出差别） */
const TEMP_B = { providerId: 'prov-b', modelName: 'm-temp' };
/** 未配置时抛出的原句（两处抛点 message 逐字不变——这里全等比对） */
const NOT_CONFIGURED_MESSAGE = 'agent 定义「无模型助手」未配置 modelProviderId，请到 Agent 库配置';
/** 命中回落时的留痕（设计 R-P14） */
const PULLED_UP_BY_SESSION_LOG = '成员未配置模型，按会话临时模型拉起运行时';
/** 解析链读库失败时的留痕 */
const SESSION_MODEL_READ_FAILED_LOG = '读取会话临时模型失败，未配置成员按「没有临时模型」处理';
/** D2：未配置模型的失败气泡标题（逐字） */
const NOT_CONFIGURED_TITLE =
  '智能体未能启动：该智能体没有配置模型。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发';

const tmpRoot = path.join(os.tmpdir(), `ap-unconfigured-pullup-${Date.now()}-${process.pid}`);
let wsDir = '';
/** 挂团会话 id（createCollabSession 生成） */
let teamSessionId = '';

/** 密钥环假实现的存储（provider.<id>.api_key / agent.<instanceId>.api_key_override） */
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
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  // 透传 spy 只清调用记录、不动实现（vitest 不自动清，上一条用例的调用会漏进 toHaveBeenCalledWith）
  vi.mocked(buildSpawnOpts).mockClear();
  vi.mocked(resolveApiKey).mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: { assignmentId: string }) => ({
    child: mkSpawnChild(),
    assignmentId: opts.assignmentId,
    spawnedAt: Date.now(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  __clearRuntimeRegistryForTest();
  __clearLaneForTest();
  __resetKeychainImplForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── 种子（裸 SQL）──────────────────────────────────────────────────────────

function seedProvider(db: DB, id: string, platform: 'openai' | 'anthropic'): void {
  db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, NULL)`,
  ).run(id, id, `https://${id}.test/v1`, `provider.${id}.api_key`, platform);
}

function seedDefinition(db: DB, defId: string, name: string, providerId: string | null, modelName: string): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1)`,
  ).run(defId, name, defId, providerId, modelName);
}

function seedMember(db: DB, instanceId: string, defId: string): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(instanceId, WS_ID, defId, `agent-${instanceId}`);
}

/** 单成员会话（基础作用域）——成员即主智能体 */
function seedSingleSession(db: DB, sessionId: string, instanceId: string): void {
  db.prepare(
    `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
     VALUES (?, ?, ?, 0, 'chat', 1, 1, 'quick')`,
  ).run(sessionId, WS_ID, `会话 ${sessionId}`);
  addSessionMember(sessionId, instanceId, true);
}

/**
 * 基线夹具：工作空间 ws1；供应商 prov-a（openai，key-a）/ prov-b（anthropic，key-b）；
 * 定义 def-nomodel「无模型助手」（没有模型）/ def-1「Momo」（prov-a / m-def）；
 * 成员 m-nm（未配置）/ m-1（对照）；会话 s-nm / s-other（都是 m-nm 的单人会话）+ 挂团会话
 * （团队 team-1：m-1 队长、m-nm 成员）。
 */
function seedBase(): void {
  const db = getDb();
  wsDir = path.join(tmpRoot, 'ws1');
  fs.mkdirSync(wsDir, { recursive: true });
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', ?, 0, '@owner:s', '📁')`,
  ).run(WS_ID, wsDir);
  seedProvider(db, 'prov-a', 'openai');
  seedProvider(db, 'prov-b', 'anthropic');
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  seedDefinition(db, 'def-nomodel', '无模型助手', null, 'm-x');
  seedDefinition(db, 'def-1', 'Momo', 'prov-a', 'm-def');
  seedMember(db, INST_NM, 'def-nomodel');
  seedMember(db, INST_CFG, 'def-1');
  seedSingleSession(db, SESS_NM, INST_NM);
  seedSingleSession(db, SESS_OTHER, INST_NM);

  db.prepare(
    `INSERT INTO teams (id, workspace_id, name, icon_emoji, leader_instance_id)
     VALUES (?, ?, '山海小队', '⛰️', ?)`,
  ).run(TEAM_ID, WS_ID, INST_CFG);
  for (const [at, instanceId] of [[1, INST_CFG], [2, INST_NM]] as const) {
    db.prepare(`INSERT INTO team_members (team_id, instance_id, added_at) VALUES (?, ?, ?)`).run(
      TEAM_ID,
      instanceId,
      at,
    );
  }
  // 真实建会路径（生产入口）：挂团会话的成员来自团队
  teamSessionId = createCollabSession(WS_ID, '挂团会话', { type: 'team', teamId: TEAM_ID }).id;
}

/** 落会话临时模型行（写入路径 IPC 是任务 8，这里按规则的终态直接造） */
function setSessionOverride(sessionId: string, model: typeof TEMP_B | null): void {
  getDb()
    .prepare('DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?')
    .run(sessionId, INST_NM);
  if (model === null) return;
  getDb()
    .prepare(
      `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name, thinking_json)
       VALUES (?, ?, ?, ?, NULL)`,
    )
    .run(sessionId, INST_NM, model.providerId, model.modelName);
}

/** 落成员配置（只写供应商与模型名两列——思维配置留空） */
function setMemberOverride(providerId: string, modelName: string): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members SET model_provider_id = ?, model_name = ?, thinking_json = NULL
        WHERE instance_id = ?`,
    )
    .run(providerId, modelName, INST_NM);
}

/** buildSpawnOpts 最近一次收到的入参（透传 spy） */
function lastSpawnInput() {
  const calls = vi.mocked(buildSpawnOpts).mock.calls;
  const input = calls.at(-1)?.[0];
  if (!input) throw new Error('buildSpawnOpts 没被调用');
  return input;
}

/** logger.info / logger.warn 里消息全等的调用（参数原样返回，便于断言留痕语境与「不带多余键」） */
function logCallsWith(level: 'info' | 'warn', message: string): unknown[][] {
  return vi.mocked(logger[level]).mock.calls.filter(([msg]) => msg === message);
}

/** 调函数并取它抛出的错误（没抛返回 undefined）——断言类型与文案用 */
async function errorOf(call: unknown): Promise<unknown> {
  return Promise.resolve(call).then(
    () => undefined,
    (err: unknown) => err,
  );
}

/** 假子进程（带可读的 send / on 记录）：端到端用例要看它收到的 task-config、并替它发回合结束 */
interface FakeChild extends ChildProcess {
  send: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
}

function mkChild(): FakeChild {
  return mkSpawnChild() as unknown as FakeChild;
}

/**
 * 把 runtime-spawner 的桩装填成「每次拉起返回一个新的假子进程」，全部落进 children
 * （回合结束后池会再预热 / 下一回合可能再取进程——按次分开放，才看得出哪一轮发过 task-config）
 */
function armSpawnCapturingChildren(): FakeChild[] {
  const children: FakeChild[] = [];
  vi.mocked(spawnForAgent).mockImplementation(async (opts: { assignmentId: string }) => {
    const child = mkChild();
    children.push(child);
    return { child, assignmentId: opts.assignmentId, spawnedAt: Date.now() };
  });
  return children;
}

/** 子进程收到的全部 task-config 载荷（按发送顺序） */
function taskConfigPayloads(child: FakeChild): Array<Record<string, unknown>> {
  return child.send.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((m) => m !== null && typeof m === 'object' && m.type === 'task-config');
}

/** 一批子进程收到的 task-config 总数 */
function taskConfigCount(children: FakeChild[]): number {
  return children.reduce((n, child) => n + taskConfigPayloads(child).length, 0);
}

/** 收到某条流的 task-config 的那个子进程（池里还有别的预热进程——回合落在哪一个上由池决定） */
function childRunning(children: FakeChild[], streamSessionId: string): FakeChild {
  const child = children.find((c) =>
    taskConfigPayloads(c).some((p) => p.streamSessionId === streamSessionId),
  );
  if (!child) throw new Error(`没有子进程收到 ${streamSessionId} 的 task-config`);
  return child;
}

/** 替假子进程发回合结束（子进程 → 主进程的 end chunk；主进程据此收尾车道与活跃表） */
function emitEnd(child: FakeChild, streamSessionId: string): void {
  const call = child.on.mock.calls.find(([event]) => event === 'message');
  if (!call) throw new Error('子进程上没有注册 message 处理器');
  (call[1] as (msg: unknown) => void)({ type: 'end', streamSessionId, finishReason: 'stop' });
}

/** 某会话里接待者失败气泡的 final 事件 error（没有失败行返回 undefined） */
function failureBubbleOf(sessionId: string): string | undefined {
  const row = listMessagesBySession(sessionId).find(
    (m) => m.sender === `agent-${INST_NM}` && m.status === 'failed',
  );
  if (!row) return undefined;
  const final = listEventsByMessage(row.id).find((e) => e.eventType === 'final');
  return (final?.payload as { error?: string } | undefined)?.error;
}

/** 生产接线同款（router-bootstrap：runners + ensureRunner = ensureMemberRuntime） */
function mkRouterService(): RouterService {
  return new RouterService({ runners: agentRunners, ensureRunner: ensureMemberRuntime });
}

// ══════════════════════════════════════════════════════════════════════════════
// A. 拉起链会话感知（buildMemberRuntimeOpts）
// ══════════════════════════════════════════════════════════════════════════════

describe('拉起链会话感知：未配置成员按会话临时模型拉起（buildMemberRuntimeOpts）', () => {
  it('未配置成员 + 本会话有临时行 + 带 sessionId → 运行时配置是临时模型的供应商与模型，密钥按它的供应商解析；留痕只带 instanceId / sessionId', async () => {
    setSessionOverride(SESS_NM, TEMP_B);

    const opts = await buildMemberRuntimeOpts(INST_NM, null, { sessionId: SESS_NM });

    expect(opts.modelName).toBe('m-temp');
    expect(opts.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(opts.modelPlatform).toBe('anthropic');
    expect(opts.llmApiKey).toBe('key-b');
    // 密钥按实际使用的供应商解析（spec §5.4）
    expect(resolveApiKey).toHaveBeenCalledWith(INST_NM, 'prov-b');
    // buildSpawnOpts 收到的是「有效定义」：模型三字段换成会话临时模型的（思维配置留空 = 跟随模型级），其余原样
    const raw = getAgentDefinition('def-nomodel')!;
    expect(lastSpawnInput().def).toEqual({
      ...raw,
      modelProviderId: 'prov-b',
      modelName: 'm-temp',
      thinkingJson: null,
    });
    // 留痕不带密钥：第二参恰好是 { instanceId, sessionId }
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([
      [PULLED_UP_BY_SESSION_LOG, { instanceId: INST_NM, sessionId: SESS_NM }],
    ]);
  });

  it('没带 sessionId → 抛原句（会话有临时行也不认——会话 id 只由拉起点显式透传），不进密钥解析与校验', async () => {
    setSessionOverride(SESS_NM, TEMP_B);

    await expect(buildMemberRuntimeOpts(INST_NM, null)).rejects.toThrow(NOT_CONFIGURED_MESSAGE);

    expect(resolveApiKey).not.toHaveBeenCalled();
    expect(buildSpawnOpts).not.toHaveBeenCalled();
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
  });

  it('带了 sessionId 但该会话没有临时行 → 抛原句（同一成员在别的会话里的临时模型不算）', async () => {
    setSessionOverride(SESS_OTHER, TEMP_B);

    await expect(buildMemberRuntimeOpts(INST_NM, null, { sessionId: SESS_NM })).rejects.toThrow(
      NOT_CONFIGURED_MESSAGE,
    );

    expect(buildSpawnOpts).not.toHaveBeenCalled();
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
  });

  it('成员自己有配置时不走这条回落（行为不变）：成员配置压过会话临时模型', async () => {
    setMemberOverride('prov-a', 'm-member');
    setSessionOverride(SESS_NM, TEMP_B);

    const opts = await buildMemberRuntimeOpts(INST_NM, null, { sessionId: SESS_NM });

    expect(opts.modelName).toBe('m-member');
    expect(opts.modelBaseUrl).toBe('https://prov-a.test/v1');
    expect(opts.modelPlatform).toBe('openai');
    expect(resolveApiKey).toHaveBeenCalledWith(INST_NM, 'prov-a');
    expect(lastSpawnInput().def.modelName).toBe('m-member');
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
  });

  // ─── keepModel：池内重配置专用的「钉住的模型」（裁定 46）────────────────────
  // 靠会话临时模型拉起的池，成员配置与定义都没有模型——池内重配置（doReconfigureScope 不带会话）
  // 常规重算必抛「未配置」。以现有底座的模型为钉住的模型再算一次，让能力 / 技能 / MCP / 钩子的变更
  // 到达这类池；底座模型仍然只是兜底（轮级显带模型或失败关闭的保证在回合起点，不在这里）。

  it('keepModel：成员配置与定义都没有模型 → 按钉住的模型装配，走同一条校验链；密钥按钉住的供应商解析；不是冷启动出路那条日志', async () => {
    const opts = await buildMemberRuntimeOpts(INST_NM, null, {
      keepModel: { providerId: 'prov-b', modelName: 'm-pinned' },
    });

    expect(opts.modelName).toBe('m-pinned');
    expect(opts.modelBaseUrl).toBe('https://prov-b.test/v1');
    expect(opts.modelPlatform).toBe('anthropic');
    expect(opts.llmApiKey).toBe('key-b');
    // opts 带有效定义的供应商（主进程侧元数据：池内重配置钉住底座模型时要靠它，子进程不消费）
    expect(opts.modelProviderId).toBe('prov-b');
    expect(resolveApiKey).toHaveBeenCalledWith(INST_NM, 'prov-b');
    // buildSpawnOpts 收到的有效定义：模型三字段换成钉住的（思维配置留空 = 跟随模型级），其余原样
    const raw = getAgentDefinition('def-nomodel')!;
    expect(lastSpawnInput().def).toEqual({
      ...raw,
      modelProviderId: 'prov-b',
      modelName: 'm-pinned',
      thinkingJson: null,
    });
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
  });

  it('keepModel 对「成员自己有配置」与「定义有模型」都不生效（只在成员配置与定义都没有模型时才用）；这两种池的 opts 也带有效定义的供应商', async () => {
    setMemberOverride('prov-a', 'm-member');

    const byMember = await buildMemberRuntimeOpts(INST_NM, null, {
      keepModel: { providerId: 'prov-b', modelName: 'm-pinned' },
    });
    expect(byMember.modelName).toBe('m-member');
    expect(byMember.modelProviderId).toBe('prov-a');

    // 对照：定义有模型的普通成员
    const byDef = await buildMemberRuntimeOpts(INST_CFG, null, {
      keepModel: { providerId: 'prov-b', modelName: 'm-pinned' },
    });
    expect(byDef.modelName).toBe('m-def');
    expect(byDef.modelProviderId).toBe('prov-a');
    expect(byDef.llmApiKey).toBe('key-a');
  });

  it('sessionId 与 keepModel 同时给：会话有临时模型时会话临时优先；该会话没有临时行时才落到 keepModel', async () => {
    setSessionOverride(SESS_NM, TEMP_B);

    const bySession = await buildMemberRuntimeOpts(INST_NM, null, {
      sessionId: SESS_NM,
      keepModel: { providerId: 'prov-a', modelName: 'm-pinned' },
    });
    expect(bySession.modelName).toBe('m-temp');
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([
      [PULLED_UP_BY_SESSION_LOG, { instanceId: INST_NM, sessionId: SESS_NM }],
    ]);

    // 同一成员的另一个会话（没有临时行）：会话临时查不到 → 钉住的模型兜底
    const byKeep = await buildMemberRuntimeOpts(INST_NM, null, {
      sessionId: SESS_OTHER,
      keepModel: { providerId: 'prov-a', modelName: 'm-pinned' },
    });
    expect(byKeep.modelName).toBe('m-pinned');
    expect(byKeep.modelProviderId).toBe('prov-a');
    expect(resolveApiKey).toHaveBeenLastCalledWith(INST_NM, 'prov-a');
  });

  it('解析链读库抛错 → 抛原句且有 warn（按「没有临时模型」处理，不把读库故障包装成别的错误）', async () => {
    setSessionOverride(SESS_NM, TEMP_B);
    vi.spyOn(memberModel, 'resolveTurnModel').mockImplementationOnce(() => {
      throw new Error('模拟读库失败');
    });

    const err = await errorOf(buildMemberRuntimeOpts(INST_NM, null, { sessionId: SESS_NM }));

    expect(err).toBeInstanceOf(ModelNotConfiguredError);
    expect((err as Error).message).toBe(NOT_CONFIGURED_MESSAGE);
    expect(logCallsWith('warn', SESSION_MODEL_READ_FAILED_LOG)).toEqual([
      [SESSION_MODEL_READ_FAILED_LOG, { instanceId: INST_NM, sessionId: SESS_NM, error: '模拟读库失败' }],
    ]);
    expect(buildSpawnOpts).not.toHaveBeenCalled();
  });

  it('解析链报出的不是会话临时这一层（脏数据：定义的供应商是空串）→ 不采用、不留「按会话临时模型拉起」的痕，仍抛原句', async () => {
    getDb().prepare(`UPDATE agent_definitions SET model_provider_id = '' WHERE id = 'def-nomodel'`).run();

    await expect(buildMemberRuntimeOpts(INST_NM, null, { sessionId: SESS_NM })).rejects.toThrow(
      NOT_CONFIGURED_MESSAGE,
    );

    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
    expect(buildSpawnOpts).not.toHaveBeenCalled();
  });

  it('抛出的是 ModelNotConfiguredError 本身、message 全等原句（失败气泡按这个类型换标题）', async () => {
    const err = await errorOf(buildMemberRuntimeOpts(INST_NM, null));

    expect(err).toBeInstanceOf(ModelNotConfiguredError);
    expect(err).toBeInstanceOf(Error);
    // toThrow(字符串) 只做子串匹配——前后多出字也过，所以文案在这里做全等
    expect((err as Error).message).toBe(NOT_CONFIGURED_MESSAGE);
    expect((err as Error).name).toBe('ModelNotConfiguredError');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// B. 透传：会话 id 从拉起点带到重算链
// ══════════════════════════════════════════════════════════════════════════════

describe('透传：会话 id 从拉起点一路带到重算链', () => {
  it('ensureMemberRuntime(基础作用域, { sessionId }) → 未配置成员按该会话的临时模型装配并注册运行时', async () => {
    setSessionOverride(SESS_NM, TEMP_B);

    await ensureMemberRuntime(INST_NM, baseScope(INST_NM), { sessionId: SESS_NM });

    const input = lastSpawnInput();
    expect(input.def.modelProviderId).toBe('prov-b');
    expect(input.def.modelName).toBe('m-temp');
    expect(input.teamId).toBeNull();
    // 真注册表里落下了基础作用域的运行时（键 = instanceId）
    expect(agentRunners.has(INST_NM)).toBe(true);
  });

  it('ensureMemberRuntime(团队作用域, { sessionId }) → 团队作用域的运行时同样按该会话的临时模型装配，teamId 原样', async () => {
    const teamScope: RuntimeScope = { instanceId: INST_NM, teamId: TEAM_ID };
    setSessionOverride(teamSessionId, TEMP_B);

    await ensureMemberRuntime(INST_NM, teamScope, { sessionId: teamSessionId });

    const input = lastSpawnInput();
    expect(input.teamId).toBe(TEAM_ID);
    expect(input.def.modelProviderId).toBe('prov-b');
    expect(input.def.modelName).toBe('m-temp');
    expect(agentRunners.has(runtimeKey(teamScope))).toBe(true);
  });

  it('不传 opts（既有调用形状）→ 未配置成员照旧抛原句，即使某个会话里有它的临时模型', async () => {
    setSessionOverride(SESS_NM, TEMP_B);

    await expect(ensureMemberRuntime(INST_NM)).rejects.toThrow(NOT_CONFIGURED_MESSAGE);
    await expect(ensureMemberRuntime(INST_NM, baseScope(INST_NM))).rejects.toThrow(NOT_CONFIGURED_MESSAGE);

    expect(agentRunners.has(INST_NM)).toBe(false);
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([]);
  });

  it('task/resume.ts：断点续跑拉起运行时时带上任务的执行会话（ensureMemberRuntime 收到第三实参）', async () => {
    insertTask({
      id: 'T-RESUME-NM',
      workspaceId: WS_ID,
      title: '续跑任务',
      description: '描述',
      creatorUserId: 'owner',
      status: 'in_progress',
      assigneeAgentId: INST_NM,
      executionSessionId: SESS_NM,
    });
    // start 链效果仿真（进程边界）：拉起 = 向真实注册表写入 fake runner
    const fakeRunner = {
      executeTask: vi.fn().mockResolvedValue({ streamSessionId: 'ss-resume-nm' }),
      abortTasksBySession: vi.fn(() => 0),
    } as unknown as AgentRunner;
    const spy = vi
      .spyOn(startChain, 'ensureMemberRuntime')
      .mockImplementation(async (instanceId: string, scope?: RuntimeScope) => {
        agentRunners.set(runtimeKey(scope ?? baseScope(instanceId)), fakeRunner);
      });

    try {
      await resumeTask('T-RESUME-NM');

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(INST_NM, baseScope(INST_NM), { sessionId: SESS_NM });
      // 续跑轮照常派发到拉起来的 runner
      expect(fakeRunner.executeTask).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// C. 生产接线端到端（验收 T8 / T23）
// ══════════════════════════════════════════════════════════════════════════════

describe('生产接线：未配置成员的会话发消息（运行时不在位）', () => {
  it('本会话有临时模型 → 发消息即按需拉起：子进程拿到临时模型的配置，回合载荷带 model，会话里没有失败气泡', async () => {
    setSessionOverride(SESS_NM, TEMP_B);
    const children = armSpawnCapturingChildren();
    const svc = mkRouterService();

    // 不抛：用户消息已落库，发送链路不因拉起失败而失败
    await expect(
      svc.routeUserChat({ sessionId: SESS_NM, assignmentId: INST_NM, body: '你好', streamSessionId: 'ss-pull-temp' }),
    ).resolves.toBeUndefined();

    // 拉起时交给子进程的 AGENT_CONFIG 是临时模型的（供应商、端点、平台、密钥）——池预热的与
    // 回合取用的每一个子进程拿到的都是同一份
    const spawned = vi.mocked(spawnForAgent).mock.calls.map(([opts]) => opts);
    expect(spawned.length).toBeGreaterThanOrEqual(1);
    for (const opts of spawned) {
      const runtimeConfig: AgentRuntimeOpts = opts.runtimeConfig;
      expect(runtimeConfig.modelName).toBe('m-temp');
      expect(runtimeConfig.modelBaseUrl).toBe('https://prov-b.test/v1');
      expect(runtimeConfig.modelPlatform).toBe('anthropic');
      expect(runtimeConfig.llmApiKey).toBe('key-b');
    }
    // 回合照常派发：子进程收到这一轮的 task-config（恰好一份），模型块是同一个临时模型
    const payloads = children.flatMap(taskConfigPayloads);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      type: 'task-config',
      executionSessionId: SESS_NM,
      streamSessionId: 'ss-pull-temp',
      body: '你好',
    });
    expect((payloads[0]!.model as { modelName: string; llmApiKey: string }).modelName).toBe('m-temp');
    expect((payloads[0]!.model as { llmApiKey: string }).llmApiKey).toBe('key-b');
    // 会话里没有失败气泡；运行时已在册、车道登记在册
    expect(listMessagesBySession(SESS_NM)).toEqual([]);
    expect(agentRunners.has(INST_NM)).toBe(true);
    expect(getLaneOf(SESS_NM, INST_NM)?.streamSessionId).toBe('ss-pull-temp');
    expect(logCallsWith('info', PULLED_UP_BY_SESSION_LOG)).toEqual([
      [PULLED_UP_BY_SESSION_LOG, { instanceId: INST_NM, sessionId: SESS_NM }],
    ]);
  });

  it('本会话没有临时模型 → 拉起失败气泡的标题指向真实原因（未配置模型）、details 段是原话；运行时没被拉起', async () => {
    const svc = mkRouterService();

    await expect(
      svc.routeUserChat({ sessionId: SESS_NM, assignmentId: INST_NM, body: '你好', streamSessionId: 'ss-pull-none' }),
    ).resolves.toBeUndefined();

    expect(failureBubbleOf(SESS_NM)).toBe(`${NOT_CONFIGURED_TITLE}\n||details||\n${NOT_CONFIGURED_MESSAGE}`);
    expect(spawnForAgent).not.toHaveBeenCalled();
    expect(agentRunners.has(INST_NM)).toBe(false);
  });

  it('靠临时模型拉起来之后临时模型被清掉 → 再发消息以明确错误收尾：子进程收不到新的 task-config（不静默用残留的旧底座），气泡是回合起点的那句', async () => {
    setSessionOverride(SESS_NM, TEMP_B);
    const children = armSpawnCapturingChildren();
    const svc = mkRouterService();
    await svc.routeUserChat({ sessionId: SESS_NM, assignmentId: INST_NM, body: '第一轮', streamSessionId: 'ss-on' });
    expect(taskConfigCount(children)).toBe(1);
    // 第一轮正常收尾（子进程发 end）——车道随之清掉，第二轮才会走新回合
    emitEnd(childRunning(children, 'ss-on'), 'ss-on');
    expect(getLaneOf(SESS_NM, INST_NM)).toBeNull();

    // 清掉临时模型（恢复默认）：成员回到「三层都没有模型」，运行时仍在位
    setSessionOverride(SESS_NM, null);
    await expect(
      svc.routeUserChat({ sessionId: SESS_NM, assignmentId: INST_NM, body: '第二轮', streamSessionId: 'ss-off' }),
    ).resolves.toBeUndefined();

    // 第二轮没有下发 task-config：解析先于取运行时，失败关闭在取运行时之前
    expect(taskConfigCount(children)).toBe(1);
    const bubble = failureBubbleOf(SESS_NM);
    expect(bubble).toBe(
      '该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发。',
    );
    // 会话没被卡住：没有残留车道 / 占道
    expect(hasLaneClaim(SESS_NM, INST_NM)).toBe(false);
  });
});
