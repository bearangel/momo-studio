// electron/tests/agent/turn-model-override.test.ts
//
// 会话临时模型按轮下发——主进程侧接线锁（spec
// docs/specs/2026-12-15-member-session-model-override-design.md §5.3 #6 / #7 / #8、§6.2–§6.5）。
// 锁什么：
//   - parseTurnModelOverride（接收侧形状守卫，D20 / R-P1）：合法载荷十个字段原样返回；任一字段
//     缺失或类型错整块拒收（null）；streamIdleTimeoutMs 合法的 0 不当缺省；对任何输入不抛错
//   - AgentRunner.executeTask 接线锁（§6.3 解析点只有一个）：会话对成员设了临时模型 →
//     task-config 载荷带 model 且十个字段齐全（都过得了 JSON 传输）；没有临时模型（含成员有
//     配置覆盖的情况）→ 载荷不带 model 键（旧形态零变化）；在跑回合不变（第一次 executeTask
//     之后才设置 → 第一次不带、第二次带）；解析链自身读库失败 → 不带 model 照常派发
//   - 派发（routeDispatch）与断点续跑（task/resume.ts）两个调用方的载荷同样带 model
//   - 临时模型不可用（§6.5）：供应商已删 / 密钥缺失 → 不发 task-config、合成 end(error)
//     文案逐字；即时对话回合落失败消息行 + final 事件；派发轮由调用方按「子 agent 未能启动」
//     落定链并投递回执
//   - 生产者侧的形状自检：组出的载荷过不了接收侧守卫（parseTurnModelOverride）→ 同样按
//     「不可用」收尾，不发 task-config
//   - routeUserChat 的收口（与拉起失败同口径）：用户手输消息的回合不可用时只留时间线里的
//     失败气泡、不向发送方上抛（上抛会让已落库的用户消息被恢复进输入框）；无残留车道 / 占道；
//     kickoff 轮与其余错误照旧上抛
//   - 成员三层都没有模型（回合起点的失败关闭，验收缺陷修复波 R-P14）：即时对话回合合成
//     start + end(error) 文案逐字、不发 task-config、routeUserChat 不上抛；派发轮 / 断点续跑轮
//     照旧上抛同一个错误类、不合成流；source !== 'session' 与解析抛错两支行为不变（上面的
//     「不带」与「解析链自身读库失败」用例即是那两支的锁）
//   - 视觉能力按实际模型（§5.3 #8）：resolveTargetVision 与 buildVisionHint 在
//     有会话临时 / 有成员覆盖 / 都没有三种输入下的取值，含派发附图的调用处
//   - 并发闸门认实际供应商（§6.4）：会话临时 / 成员配置在 prov-b 的链计入 prov-b 的上限、
//     不计入定义供应商的；在跑集合按登记值计、库口径不重复数；半截行跟随定义
//
// 夹具保真度（momo-test-rules）：真实 SQLite（AP_USER_DATA_DIR + runMigrations）+ 真实
// AgentRunner / WarmPool / RouterService / dispatchRegistry / dispatchGate / stream-relay
// 落库链；密钥环装假实现（不触真实钥匙串）。mock 只落在进程边界（child.send / electron
// 推送）与 vision 三级解析（spawn-helpers-vision.test.ts 已有专项锁）。
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

// stream-relay 的 BrowserWindow 推送在测试环境静默降级（cycle-turn-start.test.ts 同款）
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

// 静音日志（迁移链每条用例打印近百行）——同时留作降级分支的 warn 断言入口
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { addSessionMember } from '../../src/main/storage/sessions/repo';
import {
  getMessageByStreamSessionId,
  insertMessage,
  listMessagesBySession,
  updateMessageStatus,
} from '../../src/main/storage/messages/repo';
import { listEventsByMessage } from '../../src/main/storage/messages/events-repo';
import { getTask, insertTask } from '../../src/main/storage/tasks/repo';
import { startRun } from '../../src/main/task/lifecycle-runs';
import {
  parseTurnModelOverride,
  type AgentRuntimeOpts,
  type TurnModelOverride,
} from '../../src/main/agent/runtime-config';
import * as memberModel from '../../src/main/agent/member-model';
import * as spawnHelpers from '../../src/main/agent/spawn-helpers';
import * as streamRelay from '../../src/main/agent/stream-relay';
import { spawnForAgent, __setRuntimeEntryPathForTest } from '../../src/main/agent/runtime-spawner';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';
import { resolveAgentModelRef } from '../../src/main/agent/agent-model-ref';
import { AgentRunner, type TaskConfig as RunnerTaskConfig } from '../../src/main/agent/agent-runner';
import { TurnModelUnavailableError } from '../../src/main/agent/turn-model-unavailable-error';
import { WarmPool } from '../../src/main/agent/warm-pool';
import { RouterService } from '../../src/main/agent/router-service';
import {
  dispatchGate,
  __resetDispatchGateForTest,
} from '../../src/main/agent/dispatch-concurrency-gate';
import {
  dispatchRegistry,
  __resetDispatchRegistryForTest,
} from '../../src/main/agent/dispatch-registry';
import { __clearLaneForTest, getLaneOf, hasLaneClaim } from '../../src/main/agent/session-lane';
import { agentRunners, __clearRuntimeRegistryForTest } from '../../src/main/agent/runtime-registry';
import { setExpanderDeps } from '../../src/main/im/context-expander';
import { resumeTask } from '../../src/main/task/resume';
import { setJournalStore } from '../../src/main/journal/recorder';
import { createJournalStore } from '../../src/main/journal/store';
import { isThinkingRequest } from '../../src/main/llm/provider-presets';
import { logger } from '../../src/main/logger';
import { writeOkCompletion } from './fake-llm-sse';

// ─── 常量 ───────────────────────────────────────────────────────────────────

/** 设计 §6.2 的十个字段——TurnModelOverride 全部必填（R-P1） */
const TURN_MODEL_FIELDS = [
  'modelName',
  'modelBaseUrl',
  'modelPlatform',
  'llmApiKey',
  'thinking',
  'contextWindow',
  'outputTokens',
  'modelMaxTokensParam',
  'streamIdleTimeoutMs',
  'vision',
] as const;

/** §6.5 的文案模板（streamSessionId 无关；原因段 = 组包失败的错误原文） */
const UNAVAILABLE_TEXT = '请点会话头部的 ✕ 恢复默认，或重新选择。';

/** 一份形状合法的 model 块（十字段齐全）——造「缺字段」载荷的底稿 */
const SHAPE_VALID_TURN_MODEL: TurnModelOverride = {
  modelName: 'm-temp',
  modelBaseUrl: 'https://prov-c.test/v1',
  modelPlatform: 'openai',
  llmApiKey: 'key-c',
  thinking: { wire: 'effort', kind: 'none', mode: 'auto', effort: null },
  contextWindow: 0,
  outputTokens: 0,
  modelMaxTokensParam: 'max_tokens',
  streamIdleTimeoutMs: 600_000,
  vision: false,
};

const WS_ID = 'ws1';
const SESSION_MAIN = 's-1';
const SESSION_CONTROL = 's-2';
const SESSION_TEAM = 'team-sess';
/** 队长 inst-pm 与「三层都没有模型」的成员 inst-nomodel 的会话（回合起点失败关闭的用例专用） */
const SESSION_NO_MODEL = 's-nomodel';

// ─── 夹具 ───────────────────────────────────────────────────────────────────

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-turn-model-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
/** 真实目录（派发附图用例要从工作空间目录读图片文件） */
let wsDir = '';

/** 密钥环假实现的存储 */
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

interface ProviderSeed {
  platform?: 'openai' | 'anthropic';
  maxConcurrency?: number | null;
  /** 迁移 096：NULL=默认 600s，0=不限制 */
  streamIdleTimeoutSec?: number | null;
}

function seedProvider(id: string, seed: ProviderSeed = {}): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers
        (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key,
         stream_idle_timeout_sec, max_concurrency)
      VALUES (?, ?, ?, ?, NULL, 0, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      id,
      `https://${id}.test/v1`,
      `provider.${id}.api_key`,
      seed.platform ?? 'openai',
      seed.streamIdleTimeoutSec ?? null,
      seed.maxConcurrency ?? null,
    );
}

function seedModelRow(providerId: string, modelId: string, contextWindow: number | null): void {
  getDb()
    .prepare(
      `INSERT INTO provider_models (provider_id, model_id, enabled, added_at, context_window)
      VALUES (?, ?, 1, 1000, ?)`,
    )
    .run(providerId, modelId, contextWindow);
}

function seedDefinition(
  defId: string,
  name: string,
  modelName: string,
  providerId: string | null = 'prov-a',
): void {
  // 定义默认挂在 prov-a / openai 上——会话临时与成员配置换到别的供应商才看得出差别；
  // providerId 传 null = 定义没有模型（agent_definitions.model_provider_id 可空）
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
        (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
         source, description, icon_emoji, model_provider_id, model_name, task_driven)
      VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1)`,
    )
    .run(defId, name, defId, providerId, modelName);
}

function seedMember(instanceId: string, defId: string): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members
        (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
      VALUES (?, ?, ?, ?, 1)`,
    )
    .run(instanceId, WS_ID, defId, `agent-${instanceId}`);
}

function seedSession(sessionId: string, members: Array<[string, boolean]>): void {
  getDb()
    .prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at, session_type)
      VALUES (?, ?, '测试会话', 0, 'chat', 1, 1, 'quick')`,
    )
    .run(sessionId, WS_ID);
  for (const [instanceId, isLeader] of members) addSessionMember(sessionId, instanceId, isLeader);
}

interface RawModelColumns {
  providerId: string;
  modelName: string;
}

/** 落 / 清会话临时模型行（写入路径 IPC 是任务 8，这里按规则的终态直接造） */
function setSessionOverride(
  sessionId: string,
  instanceId: string,
  model: RawModelColumns | null,
): void {
  if (model === null) {
    getDb()
      .prepare('DELETE FROM session_model_overrides WHERE session_id = ? AND instance_id = ?')
      .run(sessionId, instanceId);
    return;
  }
  getDb()
    .prepare(
      `INSERT INTO session_model_overrides (session_id, instance_id, model_provider_id, model_name)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (session_id, instance_id) DO UPDATE SET
        model_provider_id = excluded.model_provider_id,
        model_name = excluded.model_name`,
    )
    .run(sessionId, instanceId, model.providerId, model.modelName);
}

/** 落成员配置（只写供应商与模型名两列——思维配置留空） */
function setMemberOverride(instanceId: string, model: RawModelColumns | null): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
         SET model_provider_id = ?, model_name = ?
       WHERE instance_id = ?`,
    )
    .run(model?.providerId ?? null, model?.modelName ?? null, instanceId);
}

/**
 * 基线夹具：工作空间（真实目录）+ 三个供应商 + 定义 / 成员 / 三个会话。
 *   prov-a：openai，默认上限（3）、默认流空闲超时（NULL → 600000）——定义都挂在它上面
 *   prov-b：anthropic，上限 1、流空闲超时 0（不限制）——闸门与「0 照发」的观察点
 *   prov-c：openai，流空闲超时 30 秒；provider_models 里有 m-temp（窗口 200000）
 */
function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', ?, 0, '@owner:s', '📁')`,
  ).run(WS_ID, wsDir);
  seedProvider('prov-a');
  seedProvider('prov-b', { platform: 'anthropic', maxConcurrency: 1, streamIdleTimeoutSec: 0 });
  seedProvider('prov-c', { streamIdleTimeoutSec: 30 });
  secrets.set('provider.prov-a.api_key', 'key-a');
  secrets.set('provider.prov-b.api_key', 'key-b');
  secrets.set('provider.prov-c.api_key', 'key-c');
  seedModelRow('prov-c', 'm-temp', 200_000);

  seedDefinition('def-1', '助手', 'm-def');
  seedDefinition('def-pm', '队长', 'pm-model');
  seedDefinition('def-sub', '执行者', 'm-sub');
  seedDefinition('def-seer', '千里眼', 'plain-model');
  seedDefinition('def-plain', '老实人', 'plain-model');
  seedDefinition('def-eagle', '大鹏', 'glm-4.6v');
  // 定义没有模型的成员（成员配置也为空）——三层皆空的唯一来源
  seedDefinition('def-nomodel', '未配置', 'm-x', null);
  seedMember('m-1', 'def-1');
  seedMember('inst-pm', 'def-pm');
  seedMember('inst-sub', 'def-sub');
  seedMember('inst-seer', 'def-seer');
  seedMember('inst-plain', 'def-plain');
  seedMember('inst-eagle', 'def-eagle');
  seedMember('inst-nomodel', 'def-nomodel');

  seedSession(SESSION_MAIN, [['m-1', true]]);
  seedSession(SESSION_CONTROL, [['m-1', true]]);
  seedSession(SESSION_TEAM, [
    ['inst-pm', true],
    ['inst-sub', false],
    ['inst-seer', false],
    ['inst-plain', false],
    ['inst-eagle', false],
  ]);
  seedSession(SESSION_NO_MODEL, [
    ['inst-pm', true],
    ['inst-nomodel', false],
  ]);
}

beforeAll(() => {
  wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-model-ws-'));
  // 上下文展开：不扫技能目录；工作空间目录指向真实临时目录（router-vision-hint.test.ts 把它
  // 置空是为了不依赖文件系统——这里派发附图的用例要从目录里读到图片文件）
  setExpanderDeps({ skillRoots: [], workspaceDir: (workspaceId) => (workspaceId === WS_ID ? wsDir : null) });
});

afterAll(() => {
  setExpanderDeps({});
  fs.rmSync(wsDir, { recursive: true, force: true });
});

let activeSvc: RouterService | undefined;

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
  seedBase();
  streamRelay.__resetEventBufferForTest();
  __clearLaneForTest();
  __resetDispatchRegistryForTest();
  __resetDispatchGateForTest();
  __clearRuntimeRegistryForTest();
  setJournalStore(createJournalStore(getDb()));
});

afterEach(() => {
  activeSvc?.stop();
  activeSvc = undefined;
  setJournalStore(null);
  __clearLaneForTest();
  __resetDispatchRegistryForTest();
  __resetDispatchGateForTest();
  __clearRuntimeRegistryForTest();
  streamRelay.__resetEventBufferForTest();
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  secrets.clear();
});

// ─── 子进程 / runner 假件（进程边界） ────────────────────────────────────────

type MockChild = ChildProcess & {
  send: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  off: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
};

function mkMockChild(): MockChild {
  return {
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(() => true),
    kill: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as MockChild;
}

/** 真实 AgentRunner + 真实 WarmPool（spawn 边界 fake 化——cycle-turn-start.test.ts 同款） */
async function mkRunner(instanceId: string): Promise<{ runner: AgentRunner; child: MockChild }> {
  const child = mkMockChild();
  const warmPool = new WarmPool({ spawn: vi.fn().mockResolvedValue(child) });
  await warmPool.warm(instanceId);
  return {
    runner: new AgentRunner({
      agentAssignmentId: instanceId,
      agentUserId: `agent-${instanceId}`,
      workspaceId: WS_ID,
      warmPool,
    }),
    child,
  };
}

/** child.send 调用记录里的全部 task-config 载荷（按发送顺序） */
function taskConfigPayloads(child: MockChild): Array<Record<string, unknown>> {
  return child.send.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .filter((m) => m !== null && typeof m === 'object' && m.type === 'task-config');
}

/** 结构子集 mock runner（router-service.test.ts 范式）——只 mock 进程边界 */
function mkCaptureRunner(): { runner: AgentRunner; executeTask: ReturnType<typeof vi.fn> } {
  const executeTask = vi.fn(async (t: RunnerTaskConfig): Promise<{ streamSessionId: string }> => ({
    streamSessionId: t.streamSessionId,
  }));
  const runner = {
    executeTask,
    steer: vi.fn().mockReturnValue(true),
    abortTasksBySession: vi.fn(() => 0),
  } as unknown as AgentRunner;
  return { runner, executeTask };
}

/** 经真实 routeEvent 路由一条 dispatch（队长 inst-pm → 目标 to，默认 inst-sub；缺省在团队会话里） */
async function routeDispatch(
  svc: RouterService,
  taskId: string,
  to = 'inst-sub',
  roomId: string = SESSION_TEAM,
): Promise<void> {
  await svc.routeEvent(
    {
      getType: () => 'io.momo-studio.dispatch',
      getContent: () => ({
        body: `子任务 ${taskId} 的简报`,
        task_id: taskId,
        dispatch_from: 'inst-pm',
        dispatch_to: to,
        sub_stream_session_id: `ss-sub-${taskId}`,
        tool_stream_session_id: `ss-pm-${taskId}`,
      }),
      getSender: () => 'agent-inst-pm',
      getRoomId: () => roomId,
    },
    'owner',
    null,
    to,
  );
}

/** 队长侧的结构 mock（派发路由需要它在位：sender 反查 + 排队提示的 steer 目标） */
function pmRunner(): AgentRunner {
  return {
    executeTask: vi.fn(),
    steer: vi.fn(() => true),
    abortTasksBySession: vi.fn(() => 0),
  } as unknown as AgentRunner;
}

/** 某条链的回执行（「【dispatch 回执自动送达】」开头的系统行）；缺省查团队会话 */
function receiptBodies(taskId: string, sessionId: string = SESSION_TEAM): string[] {
  return listMessagesBySession(sessionId)
    .filter((r) => r.taskId === taskId && r.body.includes('【dispatch 回执自动送达】'))
    .map((r) => r.body);
}

// ══════════════════════════════════════════════════════════════════════════════
// parseTurnModelOverride（接收侧形状守卫）
// ══════════════════════════════════════════════════════════════════════════════

/** 去掉一个键的副本（造「缺字段」的载荷） */
function withoutKey<T extends object, K extends keyof T>(obj: T, key: K): Omit<T, K> {
  const copy: Partial<Record<keyof T, unknown>> = { ...obj };
  delete copy[key];
  return copy as Omit<T, K>;
}

describe('parseTurnModelOverride：十个字段全必填，任一缺失或类型错整块拒收', () => {
  const valid: TurnModelOverride = {
    modelName: 'm-temp',
    modelBaseUrl: 'https://prov-b.test/v1',
    modelPlatform: 'anthropic',
    llmApiKey: 'key-b',
    thinking: { wire: 'anthropic-budget', kind: 'effort', mode: 'on', effort: 'high' },
    contextWindow: 200_000,
    outputTokens: 8192,
    modelMaxTokensParam: 'max_tokens',
    streamIdleTimeoutMs: 0,
    vision: false,
  };

  it('合法载荷原样返回（十个字段、不多不少）', () => {
    const parsed = parseTurnModelOverride(valid);
    expect(parsed).toEqual(valid);
    expect(Object.keys(parsed ?? {}).sort()).toEqual([...TURN_MODEL_FIELDS].sort());
    // 块外的多余键不透传
    const withExtra = parseTurnModelOverride({ ...valid, stray: 'x' });
    expect(withExtra).toEqual(valid);
    expect(Object.hasOwn(withExtra ?? {}, 'stray')).toBe(false);
  });

  it('缺 llmApiKey、modelPlatform 为 foo、contextWindow 为字符串 → 各自 null（整块拒绝，不做部分采用）', () => {
    expect(parseTurnModelOverride(withoutKey(valid, 'llmApiKey'))).toBeNull();
    expect(parseTurnModelOverride({ ...valid, modelPlatform: 'foo' })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, contextWindow: '200000' })).toBeNull();
  });

  it('其余字段缺失或类型错同样 null：thinking 坏形状 / vision 非布尔 / maxTokensParam 非法 / 三个数值为负或非有限', () => {
    expect(parseTurnModelOverride({ ...valid, thinking: { mode: 'auto' } })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, thinking: undefined })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, vision: 'true' })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, modelMaxTokensParam: 'max_output_tokens' })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, contextWindow: -1 })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, outputTokens: Number.NaN })).toBeNull();
    expect(parseTurnModelOverride({ ...valid, streamIdleTimeoutMs: Number.POSITIVE_INFINITY })).toBeNull();
  });

  it('只查缺字段与类型错：空串按类型合法放行（与 AGENT_CONFIG 的 parseConfig 同口径——本地供应商的空密钥是合法值）', () => {
    expect(parseTurnModelOverride({ ...valid, modelName: '' })).toEqual({ ...valid, modelName: '' });
    expect(parseTurnModelOverride({ ...valid, llmApiKey: '' })).toEqual({ ...valid, llmApiKey: '' });
  });

  it('streamIdleTimeoutMs 恒在且合法的 0 不当缺省；缺了它才拒收（R-P1）', () => {
    expect(parseTurnModelOverride({ ...valid, streamIdleTimeoutMs: 0 })?.streamIdleTimeoutMs).toBe(0);
    expect(parseTurnModelOverride({ ...valid, streamIdleTimeoutMs: 600_000 })?.streamIdleTimeoutMs).toBe(
      600_000,
    );
    expect(parseTurnModelOverride(withoutKey(valid, 'streamIdleTimeoutMs'))).toBeNull();
    expect(parseTurnModelOverride(withoutKey(valid, 'vision'))).toBeNull();
  });

  it('非对象输入一律 null、不抛错（null / 字符串 / 数组 / undefined）', () => {
    for (const raw of [null, undefined, 'model', 42, [], [{ ...valid }], true]) {
      expect(() => parseTurnModelOverride(raw)).not.toThrow();
      expect(parseTurnModelOverride(raw)).toBeNull();
    }
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// AgentRunner.executeTask 接线锁
// ══════════════════════════════════════════════════════════════════════════════

describe('AgentRunner.executeTask 接线锁（解析点只有一个，spec §6.3）', () => {
  it('带临时：会话对成员设了临时模型 → task-config 载荷带 model、十个字段齐全、modelName 是临时模型', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
      streamSessionId: 'ss-with-1',
    });

    const payload = taskConfigPayloads(child)[0];
    expect(payload).toBeDefined();
    // 旧字段原样
    expect(payload).toMatchObject({
      type: 'task-config',
      taskId: null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
      streamSessionId: 'ss-with-1',
      mentions: [],
    });
    const model = payload!.model as TurnModelOverride;
    expect(Object.keys(model).sort()).toEqual([...TURN_MODEL_FIELDS].sort());
    expect(model).toMatchObject({
      modelName: 'm-temp',
      modelBaseUrl: 'https://prov-c.test/v1',
      modelPlatform: 'openai',
      llmApiKey: 'key-c',
      contextWindow: 200_000,
      modelMaxTokensParam: 'max_tokens',
      // prov-c 的流空闲超时设了 30 秒——恒发实际供应商的有效值
      streamIdleTimeoutMs: 30_000,
      vision: false,
    });
    expect(typeof model.outputTokens).toBe('number');
    expect(isThinkingRequest(model.thinking)).toBe(true);
    expect(model.thinking.mode).toBe('auto');
    // 十个字段都过得了 JSON 传输（R-P1：值为 undefined 的键会被丢掉，接收侧会沿用原供应商的旧值）
    expect(JSON.parse(JSON.stringify(model))).toEqual(model);
  });

  it('不带：没有临时模型 → 载荷不带 model 键（旧形态零变化）', async () => {
    const { runner, child } = await mkRunner('m-1');

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
      streamSessionId: 'ss-plain-1',
    });

    const payload = taskConfigPayloads(child)[0];
    expect(payload).toBeDefined();
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
    expect(payload).not.toHaveProperty('model');
  });

  it('不带（成员有配置覆盖）：成员配置经拉起链进 AGENT_CONFIG，不按轮下发 → 载荷仍不带 model 键', async () => {
    setMemberOverride('m-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
      streamSessionId: 'ss-member-1',
    });

    const payload = taskConfigPayloads(child)[0];
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
  });

  it('不带（别的会话）：临时模型只对设了它的会话生效，同一成员在别的会话里载荷不带 model', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_CONTROL,
      body: '你好',
      streamSessionId: 'ss-other-sess',
    });

    expect(Object.hasOwn(taskConfigPayloads(child)[0]!, 'model')).toBe(false);
  });

  it('在跑回合不变：第一次 executeTask 之后才设置临时模型 → 第一次的载荷不带 model，第二次带', async () => {
    const { runner, child } = await mkRunner('m-1');
    const task = {
      taskId: null as string | null,
      executionSessionId: SESSION_MAIN,
      body: '继续',
    };

    await runner.executeTask({ ...task, streamSessionId: 'ss-before' });
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    await runner.executeTask({ ...task, streamSessionId: 'ss-after' });

    const [before, after] = taskConfigPayloads(child);
    expect(before!.streamSessionId).toBe('ss-before');
    expect(Object.hasOwn(before!, 'model')).toBe(false);
    expect(after!.streamSessionId).toBe('ss-after');
    expect((after!.model as TurnModelOverride).modelName).toBe('m-temp');
  });

  it('清掉临时模型后的下一回合回到旧形态（载荷不带 model）', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');
    const task = {
      taskId: null as string | null,
      executionSessionId: SESSION_MAIN,
      body: '继续',
    };

    await runner.executeTask({ ...task, streamSessionId: 'ss-on' });
    setSessionOverride(SESSION_MAIN, 'm-1', null);
    await runner.executeTask({ ...task, streamSessionId: 'ss-off' });

    const [on, off] = taskConfigPayloads(child);
    expect(Object.hasOwn(on!, 'model')).toBe(true);
    expect(Object.hasOwn(off!, 'model')).toBe(false);
  });

  it('解析链自身读库失败（有没有临时模型不可判）→ 本回合不带 model 照常派发，并留一条 warn', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');
    vi.spyOn(memberModel, 'resolveTurnModel').mockImplementationOnce(() => {
      throw new Error('模拟读库失败');
    });

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
      streamSessionId: 'ss-db-down',
    });

    const payload = taskConfigPayloads(child)[0];
    expect(payload).toBeDefined();
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
    expect(vi.mocked(logger.warn).mock.calls.some((c) => String(c[0]).includes('会话临时模型解析失败'))).toBe(
      true,
    );
  });

  it('生产者侧的形状自检：组出的载荷过不了接收侧守卫（这里少一个字段）→ 按「不可用」收尾，不发 task-config', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');
    // 只替换组包这一环（解析链、守卫、落库全真实）：产出一个接收侧会整块拒收的载荷
    vi.spyOn(memberModel, 'buildTurnModelOverride').mockResolvedValueOnce(
      withoutKey(SHAPE_VALID_TURN_MODEL, 'streamIdleTimeoutMs') as never,
    );

    await expect(
      runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_MAIN,
        body: '你好',
        streamSessionId: 'ss-shape',
      }),
    ).rejects.toThrow(
      `本会话临时模型 m-temp 不可用：模型载荷未通过接收侧形状守卫（十个字段须齐全且类型正确）。${UNAVAILABLE_TEXT}`,
    );
    expect(taskConfigPayloads(child)).toEqual([]);
    expect(getMessageByStreamSessionId('ss-shape')?.status).toBe('failed');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 派发与续跑两个调用方
// ══════════════════════════════════════════════════════════════════════════════

describe('派发与续跑路径也带（executeTask 的五个调用方共用同一解析点）', () => {
  it('routeDispatch → 子 agent 的 task-config 载荷带 model（该会话对该成员的临时模型）', async () => {
    setSessionOverride(SESSION_TEAM, 'inst-sub', { providerId: 'prov-b', modelName: 'm-temp' });
    const sub = await mkRunner('inst-sub');
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner()],
        ['inst-sub', sub.runner],
      ]),
    });
    activeSvc = svc;

    await routeDispatch(svc, 't-dispatch-1');

    const payload = taskConfigPayloads(sub.child)[0];
    expect(payload).toBeDefined();
    expect(payload).toMatchObject({
      type: 'task-config',
      taskId: 't-dispatch-1',
      executionSessionId: SESSION_TEAM,
      dispatchContext: { fromAssignmentId: 'inst-pm', task_id: 't-dispatch-1' },
    });
    const model = payload!.model as TurnModelOverride;
    expect(Object.keys(model).sort()).toEqual([...TURN_MODEL_FIELDS].sort());
    expect(model).toMatchObject({
      modelName: 'm-temp',
      modelBaseUrl: 'https://prov-b.test/v1',
      modelPlatform: 'anthropic',
      llmApiKey: 'key-b',
      // prov-b 的流空闲超时是 0（不限制）——合法的 0 照发
      streamIdleTimeoutMs: 0,
    });
  });

  it('task/resume.ts 的断点续跑轮同样带 model（重启后临时模型仍在）', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    // in_progress 任务 + 断点流（App 崩溃后被 sweep 收尾的形态——tests/task/resume.test.ts 同款）
    insertTask({
      id: 'T-RESUME',
      workspaceId: WS_ID,
      title: '续跑任务',
      description: '描述',
      creatorUserId: 'owner',
      status: 'in_progress',
      assigneeAgentId: 'm-1',
      executionSessionId: SESSION_MAIN,
    });
    insertMessage({
      sessionId: SESSION_MAIN,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '原 user 指令',
      status: 'done',
    });
    streamRelay.__routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-resume',
      sessionId: SESSION_MAIN,
      senderAgentId: 'agent-m-1',
      taskId: 'T-RESUME',
    });
    streamRelay.__routeChunkToBufferForTest({
      type: 'text',
      streamSessionId: 'ss-resume',
      delta: '完成一半',
    });
    streamRelay.__flushEventBufferForTest();
    updateMessageStatus(getMessageByStreamSessionId('ss-resume')!.id, 'failed');
    const { runner, child } = await mkRunner('m-1');
    agentRunners.set('m-1', runner);

    await resumeTask('T-RESUME');

    const payload = taskConfigPayloads(child)[0];
    expect(payload).toBeDefined();
    expect(payload).toMatchObject({ taskId: 'T-RESUME', executionSessionId: SESSION_MAIN });
    expect(payload!.resume).toBeDefined();
    expect((payload!.model as TurnModelOverride).modelName).toBe('m-temp');
    expect((payload!.model as TurnModelOverride).llmApiKey).toBe('key-c');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 临时模型不可用（§6.5）
// ══════════════════════════════════════════════════════════════════════════════

describe('临时模型不可用：回合以错误收尾，不静默回落到配置模型（spec §6.5）', () => {
  it('供应商已删（即时对话）→ 不发 task-config；合成 end(error) 文案逐字；失败消息行 + final 事件落库；runner 无在跑回合', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-gone', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');
    const chunkSpy = vi.spyOn(streamRelay, 'handleStreamChunk');
    const expected = `本会话临时模型 m-temp 不可用：供应商不存在: prov-gone。${UNAVAILABLE_TEXT}`;

    await expect(
      runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_MAIN,
        body: '你好',
        streamSessionId: 'ss-unavailable',
      }),
    ).rejects.toThrow(expected);

    // 不发送 task-config（子进程不会起回合）
    expect(taskConfigPayloads(child)).toEqual([]);
    expect(child.send).not.toHaveBeenCalled();
    // 合成的流：start（建行）→ end(error)
    const chunks = chunkSpy.mock.calls.map((c) => c[0]);
    expect(chunks.map((c) => c.type)).toEqual(['start', 'end']);
    expect(chunks[1]).toEqual({
      type: 'end',
      streamSessionId: 'ss-unavailable',
      finishReason: 'error',
      error: expected,
    });
    // 落库：失败行 + 一条 final（renderer 以既有 StreamErrorBox 渲染——事件形状与运行时失败一致）
    const row = getMessageByStreamSessionId('ss-unavailable');
    expect(row).not.toBeNull();
    expect(row!.status).toBe('failed');
    expect(row!.sessionId).toBe(SESSION_MAIN);
    expect(row!.sender).toBe('agent-m-1');
    const finals = listEventsByMessage(row!.id).filter((e) => e.eventType === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload).toMatchObject({ status: 'failed', error: expected });
    // 解析先于取运行时：没有活跃回合、没有占着的热进程
    expect(runner.activeTaskCount()).toBe(0);
    expect(runner.busy).toBe(false);
  });

  it('密钥缺失 → 同样以错误收尾，原因段是组包失败的错误原文', async () => {
    // 供应商行在、密钥环里没有它的 key
    seedProvider('prov-nokey');
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-nokey', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');

    await expect(
      runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_MAIN,
        body: '你好',
        streamSessionId: 'ss-nokey',
      }),
    ).rejects.toThrow(
      `本会话临时模型 m-temp 不可用：供应商 API key 丢失，请检查设置 → 供应商（providerId=prov-nokey）。${UNAVAILABLE_TEXT}`,
    );
    expect(taskConfigPayloads(child)).toEqual([]);
    const row = getMessageByStreamSessionId('ss-nokey');
    expect(row!.status).toBe('failed');
  });

  it('派发轮不可用 → 不发 task-config、不合成子流；调用方按「子 agent 未能启动」落定链并投递回执（原因 = 同一句文案）', async () => {
    setSessionOverride(SESSION_TEAM, 'inst-sub', { providerId: 'prov-gone', modelName: 'm-temp' });
    const sub = await mkRunner('inst-sub');
    const chunkSpy = vi.spyOn(streamRelay, 'handleStreamChunk');
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner()],
        ['inst-sub', sub.runner],
      ]),
    });
    svc.start();
    activeSvc = svc;
    const expected = `本会话临时模型 m-temp 不可用：供应商不存在: prov-gone。${UNAVAILABLE_TEXT}`;

    await routeDispatch(svc, 't-unavail');

    expect(taskConfigPayloads(sub.child)).toEqual([]);
    // 派发子流没有别的展示面需要主进程自产终态——与「runner 不可用」同口径：不合成流
    expect(chunkSpy).not.toHaveBeenCalled();
    // 链以 failed 落定、账本行 failed（原因逐字）、回执已投递
    expect(dispatchRegistry.get('t-unavail')?.status).not.toBe('in_flight');
    expect(getTask('t-unavail')?.status).toBe('failed');
    expect(getTask('t-unavail')?.errorMessage).toContain(expected);
    const receipts = receiptBodies('t-unavail');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toContain('子 agent 未能启动，任务未执行。原因：' + expected);
  });

  it('不可用只影响设了临时模型的那一轮：清掉之后同一 runner 照常派发', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-gone', modelName: 'm-temp' });
    const { runner, child } = await mkRunner('m-1');
    const task = {
      taskId: null as string | null,
      executionSessionId: SESSION_MAIN,
      body: '你好',
    };

    await expect(runner.executeTask({ ...task, streamSessionId: 'ss-bad' })).rejects.toThrow(
      UNAVAILABLE_TEXT,
    );
    setSessionOverride(SESSION_MAIN, 'm-1', null);
    await runner.executeTask({ ...task, streamSessionId: 'ss-good' });

    const payloads = taskConfigPayloads(child);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.streamSessionId).toBe('ss-good');
    expect(Object.hasOwn(payloads[0]!, 'model')).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// routeUserChat 的收口：即时对话回合不可用时只写气泡、不向发送方上抛
// ══════════════════════════════════════════════════════════════════════════════

describe('routeUserChat 收口：即时对话回合不可用时只写气泡、不向发送方上抛（与拉起失败同口径）', () => {
  /** 不可用的原因（供应商已删）在会话里设上临时模型 */
  function setUnavailable(): void {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-gone', modelName: 'm-temp' });
  }

  it('用户手输消息：routeUserChat 正常 resolve；失败行在会话里；无残留车道 / 占道；runner 无在跑回合；不发 task-config', async () => {
    setUnavailable();
    const { runner, child } = await mkRunner('m-1');
    const svc = new RouterService({ runners: new Map([['m-1', runner]]) });
    activeSvc = svc;

    // 不上抛——用户消息已落库，上抛会让 session:send 拒绝、renderer 把正文恢复进输入框
    await expect(
      svc.routeUserChat({
        sessionId: SESSION_MAIN,
        assignmentId: 'm-1',
        body: '你好',
        streamSessionId: 'ss-route-unavail',
      }),
    ).resolves.toBeUndefined();

    // 失败提示只此一处：会话里的失败行 + final 事件
    expect(taskConfigPayloads(child)).toEqual([]);
    const row = getMessageByStreamSessionId('ss-route-unavail');
    expect(row?.status).toBe('failed');
    expect(row?.sessionId).toBe(SESSION_MAIN);
    const final = listEventsByMessage(row!.id).find((e) => e.eventType === 'final');
    expect(final?.payload).toMatchObject({
      status: 'failed',
      error: `本会话临时模型 m-temp 不可用：供应商不存在: prov-gone。${UNAVAILABLE_TEXT}`,
    });
    // 车道干净：没登记车道（登记只在成功路径）、占道已释放；runner 没有在跑回合
    expect(getLaneOf(SESSION_MAIN, 'm-1')).toBeNull();
    expect(hasLaneClaim(SESSION_MAIN, 'm-1')).toBe(false);
    expect(runner.activeTaskCount()).toBe(0);

    // 会话没被卡住：清掉临时模型后同一会话的下一条消息照常派发（载荷不带 model、车道登记）
    setSessionOverride(SESSION_MAIN, 'm-1', null);
    await svc.routeUserChat({
      sessionId: SESSION_MAIN,
      assignmentId: 'm-1',
      body: '修好了再试',
      streamSessionId: 'ss-route-ok',
    });
    const payload = taskConfigPayloads(child)[0];
    expect(payload?.streamSessionId).toBe('ss-route-ok');
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
    expect(getLaneOf(SESSION_MAIN, 'm-1')?.streamSessionId).toBe('ss-route-ok');
  });

  it('kickoff 轮保持上抛（executor 据此把任务转 failed）；失败气泡照常合成', async () => {
    setUnavailable();
    const { runner, child } = await mkRunner('m-1');
    const svc = new RouterService({ runners: new Map([['m-1', runner]]) });
    activeSvc = svc;

    const kickoff = svc.routeUserChat({
      sessionId: SESSION_MAIN,
      assignmentId: 'm-1',
      body: '【任务启动】做点事',
      systemKickoff: true,
      sourceTaskId: 'T-KICK',
      streamSessionId: 'ss-kick-unavail',
    });
    // 既是类型化错误（路由层的收口靠它辨认），文案也与其它回合形态同一句
    await expect(kickoff).rejects.toThrow(TurnModelUnavailableError);
    await expect(kickoff).rejects.toThrow(
      `本会话临时模型 m-temp 不可用：供应商不存在: prov-gone。${UNAVAILABLE_TEXT}`,
    );
    expect(taskConfigPayloads(child)).toEqual([]);
    expect(getMessageByStreamSessionId('ss-kick-unavail')?.status).toBe('failed');
    expect(hasLaneClaim(SESSION_MAIN, 'm-1')).toBe(false);
  });

  it('别的错误照旧上抛（收口只认 TurnModelUnavailableError）', async () => {
    // 运行时拉不起来（spawn 抛错）——不是临时模型的问题，失败语义不变
    const warmPool = new WarmPool({ spawn: vi.fn().mockRejectedValue(new Error('模拟运行时拉起失败')) });
    const runner = new AgentRunner({
      agentAssignmentId: 'm-1',
      agentUserId: 'agent-m-1',
      workspaceId: WS_ID,
      warmPool,
    });
    const svc = new RouterService({ runners: new Map([['m-1', runner]]) });
    activeSvc = svc;

    await expect(
      svc.routeUserChat({
        sessionId: SESSION_MAIN,
        assignmentId: 'm-1',
        body: '你好',
        streamSessionId: 'ss-spawn-fail',
      }),
    ).rejects.toThrow('模拟运行时拉起失败');
    expect(hasLaneClaim(SESSION_MAIN, 'm-1')).toBe(false);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 成员三层都没有模型：回合以明确错误收尾（回合起点的失败关闭，验收缺陷修复波 R-P14）
//
// 未配置成员可以靠会话临时模型被拉起来（拉起链会话感知），运行时的底座模型就是那个临时模型。
// 临时模型清掉之后这一轮若照旧「不带 model」派发，子进程会静默用底座上的旧临时模型——所以
// 解析链回 null（三层皆空）时这一轮必须以明确错误收尾。两路可见性与「临时模型不可用」同一条。
// ══════════════════════════════════════════════════════════════════════════════

/** 回合起点失败关闭的文案（逐字） */
const NO_MODEL_TURN_TEXT =
  '该智能体没有配置模型，本轮未启动。请点会话头部的模型芯片为本次会话选择模型，或到智能体页编辑成员设置模型后重发。';

describe('成员三层都没有模型：回合以明确错误收尾，不静默用运行时里的底座（spec 附录 C R-P14）', () => {
  it('即时对话回合 → 不发 task-config；合成 start + end(error) 文案逐字；失败消息行 + final 事件落库；runner 无在跑回合', async () => {
    const { runner, child } = await mkRunner('inst-nomodel');
    const chunkSpy = vi.spyOn(streamRelay, 'handleStreamChunk');

    await expect(
      runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_NO_MODEL,
        body: '你好',
        streamSessionId: 'ss-nomodel',
      }),
    ).rejects.toThrow(NO_MODEL_TURN_TEXT);

    // 子进程不会起回合：一个 task-config 都没有发
    expect(taskConfigPayloads(child)).toEqual([]);
    expect(child.send).not.toHaveBeenCalled();
    // 合成的流：start（建行）→ end(error)
    const chunks = chunkSpy.mock.calls.map((c) => c[0]);
    expect(chunks.map((c) => c.type)).toEqual(['start', 'end']);
    expect(chunks[0]).toEqual({
      type: 'start',
      streamSessionId: 'ss-nomodel',
      sessionId: SESSION_NO_MODEL,
      senderAgentId: 'agent-inst-nomodel',
    });
    expect(chunks[1]).toEqual({
      type: 'end',
      streamSessionId: 'ss-nomodel',
      finishReason: 'error',
      error: NO_MODEL_TURN_TEXT,
    });
    // 落库：失败行 + 一条 final（renderer 以既有错误框渲染）
    const row = getMessageByStreamSessionId('ss-nomodel');
    expect(row?.status).toBe('failed');
    const finals = listEventsByMessage(row!.id).filter((e) => e.eventType === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload).toMatchObject({ status: 'failed', error: NO_MODEL_TURN_TEXT });
    // 解析先于取运行时：没有活跃回合、没有占着的热进程
    expect(runner.activeTaskCount()).toBe(0);
    expect(runner.busy).toBe(false);
  });

  it('抛出的是 TurnModelUnavailableError（调用方按它收口——不新增错误类）', async () => {
    const { runner } = await mkRunner('inst-nomodel');

    const err = await runner
      .executeTask({
        taskId: null,
        executionSessionId: SESSION_NO_MODEL,
        body: '你好',
        streamSessionId: 'ss-nomodel-type',
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(err).toBeInstanceOf(TurnModelUnavailableError);
    expect((err as Error).message).toBe(NO_MODEL_TURN_TEXT);
  });

  it('用户手输消息：routeUserChat 不上抛（与临时模型不可用同一条收口）；车道干净；之后给成员配上模型，同一会话照常派发', async () => {
    const { runner, child } = await mkRunner('inst-nomodel');
    const svc = new RouterService({ runners: new Map([['inst-nomodel', runner]]) });
    activeSvc = svc;

    await expect(
      svc.routeUserChat({
        sessionId: SESSION_NO_MODEL,
        assignmentId: 'inst-nomodel',
        body: '你好',
        streamSessionId: 'ss-route-nomodel',
      }),
    ).resolves.toBeUndefined();

    // 失败提示只此一处：会话里的失败行 + final 事件
    expect(taskConfigPayloads(child)).toEqual([]);
    const row = getMessageByStreamSessionId('ss-route-nomodel');
    expect(row?.status).toBe('failed');
    expect(listEventsByMessage(row!.id).find((e) => e.eventType === 'final')?.payload).toMatchObject({
      status: 'failed',
      error: NO_MODEL_TURN_TEXT,
    });
    // 车道干净：没登记车道（登记只在成功路径）、占道已释放；runner 没有在跑回合
    expect(getLaneOf(SESSION_NO_MODEL, 'inst-nomodel')).toBeNull();
    expect(hasLaneClaim(SESSION_NO_MODEL, 'inst-nomodel')).toBe(false);
    expect(runner.activeTaskCount()).toBe(0);

    // kickoff 轮不在收口范围：照旧上抛（executor 据此把任务转 failed）
    await expect(
      svc.routeUserChat({
        sessionId: SESSION_NO_MODEL,
        assignmentId: 'inst-nomodel',
        body: '【任务启动】做点事',
        systemKickoff: true,
        sourceTaskId: 'T-KICK-NOMODEL',
        streamSessionId: 'ss-kick-nomodel',
      }),
    ).rejects.toThrow(TurnModelUnavailableError);
    expect(getMessageByStreamSessionId('ss-kick-nomodel')?.status).toBe('failed');

    // 会话没被卡住：成员配上模型后（source 变成 'member'，不走失败关闭），下一条消息照常派发——
    // 成员配置在 AGENT_CONFIG 那一层，载荷不带 model
    setMemberOverride('inst-nomodel', { providerId: 'prov-c', modelName: 'm-member' });
    await svc.routeUserChat({
      sessionId: SESSION_NO_MODEL,
      assignmentId: 'inst-nomodel',
      body: '配好了再试',
      streamSessionId: 'ss-route-ok',
    });
    const payload = taskConfigPayloads(child)[0];
    expect(payload?.streamSessionId).toBe('ss-route-ok');
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
    expect(getLaneOf(SESSION_NO_MODEL, 'inst-nomodel')?.streamSessionId).toBe('ss-route-ok');
  });

  it('派发轮 → 不发 task-config、不合成子流；同一个错误类上抛，链以 failed 落定、回执原因即这句文案', async () => {
    const sub = await mkRunner('inst-nomodel');
    const chunkSpy = vi.spyOn(streamRelay, 'handleStreamChunk');
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner()],
        ['inst-nomodel', sub.runner],
      ]),
    });
    svc.start();
    activeSvc = svc;

    await routeDispatch(svc, 't-nomodel', 'inst-nomodel', SESSION_NO_MODEL);

    expect(taskConfigPayloads(sub.child)).toEqual([]);
    // 派发子流没有别的展示面需要主进程自产终态——与「runner 不可用」同口径：不合成流
    expect(chunkSpy).not.toHaveBeenCalled();
    // 链以 failed 落定、账本行 failed（原因逐字）、回执已投递
    expect(dispatchRegistry.get('t-nomodel')?.status).not.toBe('in_flight');
    expect(getTask('t-nomodel')?.status).toBe('failed');
    expect(getTask('t-nomodel')?.errorMessage).toContain(NO_MODEL_TURN_TEXT);
    const receipts = receiptBodies('t-nomodel', SESSION_NO_MODEL);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toContain('子 agent 未能启动，任务未执行。原因：' + NO_MODEL_TURN_TEXT);
  });

  it('断点续跑轮 → 不发 task-config、不合成流；resumeTask 上抛同一个错误类，断点行回滚、车道清掉', async () => {
    // in_progress 任务 + 断点流（App 崩溃后被 sweep 收尾的形态——上方续跑用例同款）
    insertTask({
      id: 'T-RESUME-NOMODEL',
      workspaceId: WS_ID,
      title: '续跑任务',
      description: '描述',
      creatorUserId: 'owner',
      status: 'in_progress',
      assigneeAgentId: 'inst-nomodel',
      executionSessionId: SESSION_NO_MODEL,
    });
    insertMessage({
      sessionId: SESSION_NO_MODEL,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '原 user 指令',
      status: 'done',
    });
    streamRelay.__routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-resume-nomodel',
      sessionId: SESSION_NO_MODEL,
      senderAgentId: 'agent-inst-nomodel',
      taskId: 'T-RESUME-NOMODEL',
    });
    streamRelay.__routeChunkToBufferForTest({
      type: 'text',
      streamSessionId: 'ss-resume-nomodel',
      delta: '完成一半',
    });
    streamRelay.__flushEventBufferForTest();
    updateMessageStatus(getMessageByStreamSessionId('ss-resume-nomodel')!.id, 'failed');
    const { runner, child } = await mkRunner('inst-nomodel');
    agentRunners.set('inst-nomodel', runner);
    const chunkSpy = vi.spyOn(streamRelay, 'handleStreamChunk');

    const err = await resumeTask('T-RESUME-NOMODEL').then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(TurnModelUnavailableError);
    expect((err as Error).message).toBe(NO_MODEL_TURN_TEXT);
    expect(taskConfigPayloads(child)).toEqual([]);
    // 任务轮（taskId 非空）不合成流——失败由调用方的回滚路径呈现
    expect(chunkSpy).not.toHaveBeenCalled();
    // 调用方的回滚路径不变：断点行退回 failed（原因带文案）、车道清掉
    const row = getMessageByStreamSessionId('ss-resume-nomodel');
    expect(row?.status).toBe('failed');
    expect(listEventsByMessage(row!.id).find((e) => e.eventType === 'final')?.payload).toMatchObject({
      status: 'failed',
      error: `恢复派发失败：${NO_MODEL_TURN_TEXT}`,
    });
    expect(getLaneOf(SESSION_NO_MODEL, 'inst-nomodel')).toBeNull();
  });

  it('成员行不在的 runner（解析链同样回 null）不在此列：不带 model 照常派发（既有行为）', async () => {
    // 「三层皆空」说的是成员在、却没有模型；成员行不存在是另一回事（被移出的成员留下的运行时、
    // 不经成员表构造的夹具）——整仓几十条 AgentRunner 用例是这种形态，它们锁的就是这一支
    const { runner, child } = await mkRunner('inst-not-a-member');

    await runner.executeTask({
      taskId: null,
      executionSessionId: SESSION_NO_MODEL,
      body: '你好',
      streamSessionId: 'ss-not-a-member',
    });

    const payload = taskConfigPayloads(child)[0];
    expect(payload?.streamSessionId).toBe('ss-not-a-member');
    expect(Object.hasOwn(payload!, 'model')).toBe(false);
    expect(getMessageByStreamSessionId('ss-not-a-member')).toBeNull();
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 视觉能力按实际模型（§5.3 #8）
// ══════════════════════════════════════════════════════════════════════════════

describe('视觉能力按实际模型（会话临时 ?? 成员配置 ?? 定义）', () => {
  const ctxWithImage = { skills: [], files: [], images: [{ path: 'shot.png', w: 10, h: 10 }] };

  /** 三级解析已有专项锁（spawn-helpers-vision.test.ts）——这里只认模型名 */
  function installVisionMock() {
    return vi
      .spyOn(spawnHelpers, 'resolveVisionCapability')
      .mockImplementation((_providerId: string, modelId: string) => modelId === 'glm-4.6v');
  }
  let visionSpy: ReturnType<typeof installVisionMock>;

  beforeEach(() => {
    visionSpy = installVisionMock();
  });

  /** 接待者 m-1 在 SESSION_MAIN 收一条带图消息，取 TaskConfig.vision */
  async function visionOfReceiver(): Promise<boolean | undefined> {
    __clearLaneForTest();
    visionSpy.mockClear();
    const pm = mkCaptureRunner();
    const svc = new RouterService({ runners: new Map([['m-1', pm.runner]]) });
    await svc.routeUserChat({
      sessionId: SESSION_MAIN,
      assignmentId: 'm-1',
      body: '看图',
      context: ctxWithImage,
      streamSessionId: `ss-vision-${Math.random().toString(36).slice(2)}`,
    });
    const task = pm.executeTask.mock.calls[0]![0] as RunnerTaskConfig;
    return task.vision;
  }

  it('resolveTargetVision：有会话临时 → 按临时模型算', async () => {
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    expect(await visionOfReceiver()).toBe(true);
    expect(visionSpy).toHaveBeenCalledWith('prov-c', 'glm-4.6v');
  });

  it('resolveTargetVision：有成员覆盖、无会话临时 → 按成员配置算', async () => {
    setMemberOverride('m-1', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    expect(await visionOfReceiver()).toBe(true);
    expect(visionSpy).toHaveBeenCalledWith('prov-c', 'glm-4.6v');
  });

  it('resolveTargetVision：都没有 → 按定义算（现状）', async () => {
    expect(await visionOfReceiver()).toBe(false);
    expect(visionSpy).toHaveBeenCalledWith('prov-a', 'm-def');
  });

  it('会话临时压过成员配置：成员配置是视觉模型、会话临时不是 → 按临时模型算（false）', async () => {
    setMemberOverride('m-1', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-b', modelName: 'm-temp' });
    expect(await visionOfReceiver()).toBe(false);
    expect(visionSpy).toHaveBeenCalledWith('prov-b', 'm-temp');
  });

  /** 取 TaskConfig.visionHint；成员顺序按 added_at——同毫秒入会的成员次序不稳定，按名字的码点排序后比 */
  async function hintOfLeader(): Promise<unknown> {
    __clearLaneForTest();
    visionSpy.mockClear();
    const pm = mkCaptureRunner();
    const svc = new RouterService({ runners: new Map([['inst-pm', pm.runner]]) });
    await svc.routeUserChat({
      sessionId: SESSION_TEAM,
      assignmentId: 'inst-pm',
      body: '看图',
      context: ctxWithImage,
      streamSessionId: `ss-hint-${Math.random().toString(36).slice(2)}`,
    });
    const hint = (pm.executeTask.mock.calls[0]![0] as RunnerTaskConfig).visionHint;
    return hint && { members: [...hint.members].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
  }

  it('buildVisionHint：有会话临时 → 可视觉成员按各自的临时模型列，model 是临时模型名', async () => {
    setSessionOverride(SESSION_TEAM, 'inst-seer', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    // 对照：大鹏的定义就是视觉模型——两名都可视觉
    expect(await hintOfLeader()).toEqual({
      members: [
        { name: '千里眼', model: 'glm-4.6v' },
        { name: '大鹏', model: 'glm-4.6v' },
      ],
    });
    // 千里眼那一列确实是按临时模型（prov-c / glm-4.6v）算的，不是按它的定义（plain-model）
    expect(visionSpy).toHaveBeenCalledWith('prov-c', 'glm-4.6v');
  });

  it('buildVisionHint：有成员覆盖、无会话临时 → 按成员配置列', async () => {
    setMemberOverride('inst-seer', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    expect(await hintOfLeader()).toEqual({
      members: [
        { name: '千里眼', model: 'glm-4.6v' },
        { name: '大鹏', model: 'glm-4.6v' },
      ],
    });
  });

  it('buildVisionHint：都没有 → 按定义列（现状）；成员配置是视觉、会话临时换成了非视觉 → 不再列它', async () => {
    expect(await hintOfLeader()).toEqual({ members: [{ name: '大鹏', model: 'glm-4.6v' }] });

    setMemberOverride('inst-seer', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    setSessionOverride(SESSION_TEAM, 'inst-seer', { providerId: 'prov-b', modelName: 'm-temp' });
    expect(await hintOfLeader()).toEqual({ members: [{ name: '大鹏', model: 'glm-4.6v' }] });
  });

  it('接待者本人有会话临时（视觉模型）→ 不附 visionHint', async () => {
    setSessionOverride(SESSION_TEAM, 'inst-pm', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    expect(await hintOfLeader()).toBeUndefined();
    expect(visionSpy).toHaveBeenCalledWith('prov-c', 'glm-4.6v');
  });

  it('派发附图的调用处：子 agent 的会话临时模型可视觉 → 近 2 轮图片随 task-config 下发，vision 位为 true', async () => {
    fs.writeFileSync(path.join(wsDir, 'a.png'), Buffer.from('a.png'));
    const row = insertMessage({
      sessionId: SESSION_TEAM,
      sender: 'owner',
      eventType: 'm.room.message',
      body: '看这张图',
      workspaceId: WS_ID,
      contextJson: JSON.stringify({
        skills: [],
        files: [],
        images: [{ path: 'a.png', w: 100, h: 80 }],
      }),
    });
    getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(Date.now(), row.id);
    // 目标 inst-sub 的定义 m-sub 非视觉；会话临时换到视觉模型
    setSessionOverride(SESSION_TEAM, 'inst-sub', { providerId: 'prov-c', modelName: 'glm-4.6v' });
    const sub = await mkRunner('inst-sub');
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner()],
        ['inst-sub', sub.runner],
      ]),
    });
    activeSvc = svc;

    await routeDispatch(svc, 't-img');

    const payload = taskConfigPayloads(sub.child)[0];
    expect(payload).toBeDefined();
    expect(payload!.vision).toBe(true);
    const images = (payload!.context as { images: Array<{ path: string }> }).images;
    expect(images.map((i) => i.path)).toEqual(['a.png']);
    // 本轮的模型块与 vision 位同源（同一临时模型）
    expect((payload!.model as TurnModelOverride).modelName).toBe('glm-4.6v');
    expect((payload!.model as TurnModelOverride).vision).toBe(true);
    expect(visionSpy).toHaveBeenCalledWith('prov-c', 'glm-4.6v');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 并发闸门认实际供应商（§6.4）
// ══════════════════════════════════════════════════════════════════════════════

describe('并发闸门认实际供应商（spec §6.4）', () => {
  async function dispatchTwo(): Promise<{ sub: Awaited<ReturnType<typeof mkRunner>> }> {
    const sub = await mkRunner('inst-sub');
    const svc = new RouterService({
      runners: new Map([
        ['inst-pm', pmRunner()],
        ['inst-sub', sub.runner],
      ]),
    });
    activeSvc = svc;
    await routeDispatch(svc, 'g-1');
    await routeDispatch(svc, 'g-2');
    return { sub };
  }

  it('会话临时在 prov-b（上限 1）的链计入 prov-b：第二条排队在 prov-b，不排在定义供应商 prov-a', async () => {
    setSessionOverride(SESSION_TEAM, 'inst-sub', { providerId: 'prov-b', modelName: 'm-temp' });
    const { sub } = await dispatchTwo();

    // 放行时按 resolveTurnModel 认的是会话临时的供应商
    expect(dispatchGate.isRunning('g-1')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-b')).toEqual(['g-2']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    // 在跑数按登记值计：prov-b 1（满）、prov-a 0——g-1 的库行按成员配置 ?? 定义归在 prov-a，
    // 但它已在闸门在跑集合里（记在 prov-b），并集口径下库这边不再数它一次
    expect(dispatchGate.effectiveRunning('prov-b')).toBe(1);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(0);
    // 库口径的原值不变（成员配置 ?? 定义）：闸门的排除集合才是修正量
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(1);
    expect(dispatchGate.countActiveDispatchRounds('prov-b')).toBe(0);
    // 两条链的模型块都是临时模型（排队的那条补位时用的也是派发那一刻的载荷）
    expect((taskConfigPayloads(sub.child)[0]!.model as TurnModelOverride).modelName).toBe('m-temp');
  });

  it('成员配置在 prov-b 的链计入 prov-b 的上限，不计入定义供应商的；这种回合不带 model 块', async () => {
    setMemberOverride('inst-sub', { providerId: 'prov-b', modelName: 'm-member' });
    const { sub } = await dispatchTwo();

    expect(dispatchGate.queuedTaskIds('prov-b')).toEqual(['g-2']);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.effectiveRunning('prov-b')).toBe(1);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(0);
    // 库口径认成员配置：g-1 的行归在 prov-b
    expect(dispatchGate.countActiveDispatchRounds('prov-b')).toBe(1);
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(0);
    // 成员配置经拉起链进 AGENT_CONFIG——不按轮下发
    expect(Object.hasOwn(taskConfigPayloads(sub.child)[0]!, 'model')).toBe(false);
  });

  it('都没有 → 按定义的供应商计（现状）', async () => {
    await dispatchTwo();

    // prov-a 默认上限 3：两条都直接放行
    expect(dispatchGate.isRunning('g-1')).toBe(true);
    expect(dispatchGate.isRunning('g-2')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-a')).toEqual([]);
    expect(dispatchGate.effectiveRunning('prov-a')).toBe(2);
  });

  it('半截行（只写了一列）跟随定义：与解析链「两列皆非空才算成员配置」同口径，闸门与库口径都不认到 prov-b', async () => {
    getDb()
      .prepare(
        `UPDATE workspace_agent_members SET model_provider_id = 'prov-b', model_name = NULL
          WHERE instance_id = 'inst-sub'`,
      )
      .run();
    // 另一种半截：只有模型名
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
          (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
           source, description, icon_emoji, model_provider_id, model_name, task_driven)
         VALUES ('def-half', '半截', 'def-half', '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖',
                 'prov-a', 'm-half', 1)`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
          (instance_id, workspace_id, agent_definition_id, agent_user_id, model_provider_id, model_name)
         VALUES ('inst-half', ?, 'def-half', 'agent-inst-half', NULL, 'm-stray')`,
      )
      .run(WS_ID);

    expect(resolveAgentModelRef('inst-sub')).toEqual({ providerId: 'prov-a', modelName: 'm-sub' });
    expect(resolveAgentModelRef('inst-half')).toEqual({ providerId: 'prov-a', modelName: 'm-half' });
    expect(memberModel.resolveMemberModel('inst-sub')).toMatchObject({
      source: 'definition',
      providerId: 'prov-a',
      modelName: 'm-sub',
    });

    // 闸门放行认定义的供应商 prov-a（prov-b 上限 1，若误认 prov-b 第二条会排队）
    await dispatchTwo();
    expect(dispatchGate.isRunning('g-2')).toBe(true);
    expect(dispatchGate.queuedTaskIds('prov-b')).toEqual([]);

    // 库口径同样跟随定义：一条不经闸门的在跑轮（仅库口径）归在 prov-a
    insertTask({
      id: 'g-half-db',
      workspaceId: WS_ID,
      title: '半截行的在跑轮',
      creatorUserId: 'agent:inst-pm',
      origin: 'dispatch',
      status: 'in_progress',
      assigneeAgentId: 'inst-half',
      executionSessionId: SESSION_TEAM,
    });
    startRun('g-half-db');
    expect(dispatchGate.countActiveDispatchRounds('prov-a')).toBe(3);
    expect(dispatchGate.countActiveDispatchRounds('prov-b')).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// 跨进程契约（真实 fork dist 产物；boundary-rules 第 4 条：生产者真实产出 → 消费者直接消费）
//
// 上面几组用 mock 子进程锁主进程发出的载荷形状、在进程内调 runTaskChatLoop 锁接收侧的
// 合并——两端各自都对不等于链路对：这里 fork 真实编译产物的 runtime-entry.js，task-config
// 经真实父子 IPC（JSON 序列化）送达，子进程用真实 createLLMProvider 把模型请求发到本地
// HTTP 端点——端点收到哪个模型名、哪把密钥，就是「这一轮实际用的模型」的唯一物证。
// 前置：electron/dist 已构建（跑之前先 npx pnpm@9.0.0 build）；dist 缺失时 skip。
// ══════════════════════════════════════════════════════════════════════════════

const DIST_ENTRY = path.join(__dirname, '../../dist/main/agent/runtime-entry.js');
const hasDist = fs.existsSync(DIST_ENTRY);

/** 本地 LLM 端点收到的一次请求（OpenAI 兼容 chat/completions） */
interface LlmHit {
  url: string | undefined;
  authorization: string | undefined;
  model: string | undefined;
}

/** 起一个本地 LLM 端点：记录请求的模型名与鉴权头，回一帧合法补全（回合正常收尾） */
function startCaptureLlm(hits: LlmHit[]): Promise<{ close: () => Promise<void>; port: number }> {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      let model: string | undefined;
      try {
        const parsed = JSON.parse(raw) as { model?: unknown };
        model = typeof parsed.model === 'string' ? parsed.model : undefined;
      } catch {
        // 非 JSON 请求体（不是补全请求）——照常应答，只是没有模型名可记
      }
      hits.push({ url: req.url, authorization: req.headers.authorization, model });
      writeOkCompletion(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('LLM 测试端点地址解析失败');
      resolve({
        port: addr.port,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

/** 轮询到条件成立（超时抛中文错误，附已有线索） */
async function waitFor(
  pred: () => boolean,
  label: string,
  clue: () => string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (pred()) return;
    if (Date.now() > deadline) throw new Error(`等待「${label}」超时（${timeoutMs / 1000}s）。${clue()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDist)('跨进程契约（真实 fork dist 产物）：task-config.model 两端形状', () => {
  let serverA: { close: () => Promise<void>; port: number } | null = null;
  let serverB: { close: () => Promise<void>; port: number } | null = null;
  const hitsA: LlmHit[] = [];
  const hitsB: LlmHit[] = [];

  beforeEach(() => {
    __setRuntimeEntryPathForTest(DIST_ENTRY);
    hitsA.length = 0;
    hitsB.length = 0;
  });

  afterEach(async () => {
    __setRuntimeEntryPathForTest(null);
    await serverA?.close().catch(() => undefined);
    await serverB?.close().catch(() => undefined);
    serverA = null;
    serverB = null;
  });

  /** 端点 A = AGENT_CONFIG（定义的模型 m-def / prov-a）；端点 B = 会话临时模型（m-temp / prov-c） */
  async function startTwoEndpoints(): Promise<void> {
    serverA = await startCaptureLlm(hitsA);
    serverB = await startCaptureLlm(hitsB);
    getDb()
      .prepare('UPDATE model_providers SET base_url = ? WHERE id = ?')
      .run(`http://127.0.0.1:${serverA.port}/v1`, 'prov-a');
    getDb()
      .prepare('UPDATE model_providers SET base_url = ? WHERE id = ?')
      .run(`http://127.0.0.1:${serverB.port}/v1`, 'prov-c');
  }

  /** AGENT_CONFIG：成员 m-1 的配置模型（定义 def-1：prov-a / m-def，密钥 key-a） */
  function runtimeConfig(): AgentRuntimeOpts {
    if (!serverA) throw new Error('端点未启动');
    return {
      instanceId: 'm-1',
      workspaceId: WS_ID,
      workspaceDir: wsDir,
      agentAssignmentId: 'm-1',
      agentUserId: 'agent-m-1',
      systemPrompt: '契约测试',
      modelName: 'm-def',
      modelBaseUrl: `http://127.0.0.1:${serverA.port}/v1`,
      modelPlatform: 'openai',
      llmApiKey: 'key-a',
      contextWindow: 0,
      outputTokens: 0,
    };
  }

  it('真实 AgentRunner.executeTask：带会话临时模型的回合，子进程把模型请求发到临时模型的端点、带临时模型的密钥；同一成员在没设临时模型的会话里仍用 AGENT_CONFIG 的模型', async () => {
    await startTwoEndpoints();
    // 生产接线同款：WarmPool 的 spawn 闭包 fork 真实 runtime-entry（runtime-registry 的写法）
    const warmPool = new WarmPool({
      spawn: async (agentId) =>
        (
          await spawnForAgent({
            assignmentId: agentId,
            runtimeConfig: runtimeConfig(),
            onChunk: (chunk) => streamRelay.handleStreamChunk(chunk),
            onExit: () => {},
          })
        ).child,
    });
    const runner = new AgentRunner({
      agentAssignmentId: 'm-1',
      agentUserId: 'agent-m-1',
      workspaceId: WS_ID,
      warmPool,
    });
    setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
    const clue = () =>
      `端点 A（配置模型）收到 ${hitsA.map((h) => h.model).join(',') || '无'}；` +
      `端点 B（临时模型）收到 ${hitsB.map((h) => h.model).join(',') || '无'}`;

    try {
      // ① 设了临时模型的会话
      await runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_MAIN,
        body: '用临时模型回答',
        streamSessionId: 'ss-fork-temp',
      });
      await waitFor(() => hitsB.length > 0, '临时模型端点收到请求', clue);
      // 唯一物证：模型名是临时模型、密钥是临时模型供应商的
      expect(hitsB[0]!.model).toBe('m-temp');
      expect(hitsB[0]!.url).toBe('/v1/chat/completions');
      expect(hitsB[0]!.authorization).toBe('Bearer key-c');
      // 回合走完整条链：子进程的 end chunk 回到主进程，消息行落终态
      await waitFor(
        () => getMessageByStreamSessionId('ss-fork-temp')?.status === 'done',
        '临时模型回合落终态',
        () => `${clue()}；消息行状态 ${getMessageByStreamSessionId('ss-fork-temp')?.status ?? '无'}`,
      );
      // 配置模型的端点一次都没被请求——不是「回落」出来的结果
      expect(hitsA).toHaveLength(0);

      // ② 同一成员、没设临时模型的会话：仍是 AGENT_CONFIG 的模型
      await runner.executeTask({
        taskId: null,
        executionSessionId: SESSION_CONTROL,
        body: '用配置模型回答',
        streamSessionId: 'ss-fork-config',
      });
      await waitFor(() => hitsA.length > 0, '配置模型端点收到请求', clue);
      expect(hitsA[0]!.model).toBe('m-def');
      expect(hitsA[0]!.authorization).toBe('Bearer key-a');
      await waitFor(
        () => getMessageByStreamSessionId('ss-fork-config')?.status === 'done',
        '配置模型回合落终态',
        () => `${clue()}；消息行状态 ${getMessageByStreamSessionId('ss-fork-config')?.status ?? '无'}`,
      );
      // 临时模型的端点没有多出请求（两轮各用各的模型）
      expect(hitsB).toHaveLength(1);
    } finally {
      runner.destroy();
      warmPool.destroyAll();
    }
  }, 60_000);

  it('坏 model 块经真实 IPC 送达（D20）：子进程不退出、回合照常结束并回落 AGENT_CONFIG 的模型；同一子进程接着跑下一个回合', async () => {
    await startTwoEndpoints();
    const chunks: StreamChunk[] = [];
    const exits: Array<number | null> = [];
    const runtime = await spawnForAgent({
      assignmentId: 'm-1',
      runtimeConfig: runtimeConfig(),
      onChunk: (c) => chunks.push(c),
      onExit: (code) => exits.push(code),
    });
    const child: ChildProcess = runtime.child;
    const clue = () =>
      `已收到 chunk：${chunks.map((c) => c.type).join(',') || '无'}；退出码：${exits.join(',') || '无'}`;

    try {
      // 坏块①：缺字段；坏块②：类型错——都经真实 IPC（JSON）送达
      const badBlocks: unknown[] = [
        { modelName: 'm-temp', modelBaseUrl: 'x' },
        { ...withoutKey(TEMP_MODEL_FOR_FORK, 'contextWindow'), contextWindow: '200000' },
      ];
      for (const [i, model] of badBlocks.entries()) {
        child.send({
          type: 'task-config',
          taskId: null,
          executionSessionId: SESSION_MAIN,
          body: '坏块回合',
          streamSessionId: `ss-fork-bad-${i}`,
          model,
        });
      }
      // 两轮都落到配置模型的端点、各自正常收尾
      await waitFor(() => hitsA.length >= 2, '两轮坏块回合都请求了配置模型', clue);
      expect(hitsA.map((h) => h.model)).toEqual(['m-def', 'm-def']);
      expect(hitsB).toHaveLength(0);
      await waitFor(
        () =>
          chunks.filter((c) => c.type === 'end' && c.finishReason === 'stop').length >= 2,
        '两轮坏块回合都以 end(stop) 收尾',
        clue,
      );
      expect(exits).toHaveLength(0);

      // 同一个子进程接着跑一个带合法临时模型的回合——进程没被坏块带走
      setSessionOverride(SESSION_MAIN, 'm-1', { providerId: 'prov-c', modelName: 'm-temp' });
      if (!serverB) throw new Error('端点未启动');
      child.send({
        type: 'task-config',
        taskId: null,
        executionSessionId: SESSION_MAIN,
        body: '合法块回合',
        streamSessionId: 'ss-fork-good',
        model: { ...TEMP_MODEL_FOR_FORK, modelBaseUrl: `http://127.0.0.1:${serverB.port}/v1` },
      });
      await waitFor(() => hitsB.length > 0, '合法块的回请求了临时模型', clue);
      expect(hitsB[0]!.model).toBe('m-temp');
      expect(exits).toHaveLength(0);
    } finally {
      try {
        child.kill();
      } catch {
        // 已退出
      }
    }
  }, 60_000);
});

/**
 * fork 契约用例里合法的 model 块的十个字段取值（端点地址由用例按临时模型供应商的本地端点
 * 现算后覆盖 modelBaseUrl）——测试直接发给子进程，不经主进程的 executeTask 组包
 */
const TEMP_MODEL_FOR_FORK: TurnModelOverride = {
  modelName: 'm-temp',
  modelBaseUrl: '',
  modelPlatform: 'openai',
  llmApiKey: 'key-c',
  thinking: { wire: 'effort', kind: 'none', mode: 'auto', effort: null },
  contextWindow: 0,
  outputTokens: 0,
  modelMaxTokensParam: 'max_tokens',
  streamIdleTimeoutMs: 600_000,
  vision: false,
};
