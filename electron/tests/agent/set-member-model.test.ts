// electron/tests/agent/set-member-model.test.ts
//
// 成员配置模型的写入 IPC agent:setMemberModel（spec
// docs/specs/2026-12-15-member-session-model-override-design.md §7.1）。锁什么：
//   - 设置：成员覆盖三列 = 入参，定义零写入；返回的成员带现算的 modelOverride / effectiveModel；
//     解析链读回来源 'member'
//   - 恢复（model: null）：三列清空，成员回到跟随定义
//   - 在线成员（last_running=1）写后触发 reconfigureMemberRuntime(instanceId)（池内重配置，
//     在跑回合不变）；离线成员不触发
//   - 校验：成员不存在 / 供应商不存在 / thinkingJson 坏形状 / 载荷形状不对 → 人话报错、
//     零写入、零重配置
//   - 写库前没有 await（回归锁，照 resource:setSkillCategory 的做法：调用 handler 后不 await
//     立即断言已写）——IPC 按到达顺序同步写，连续两次改的终值 = 最后一次
//   - 写后广播 session:listChanged（验收缺陷 D3，2026-12-17）：设置与恢复恰好一次、校验失败零次、
//     广播发生在写库之后且与写库同一个同步段——渲染层既有的处理器据此重拉会话列表与激活会话的
//     成员，会话头部的模型芯片与成员面板不切会话就显示新值
//   - 三处成对：主进程 handler / preload / 渲染层类型对同一通道的入参与返回形状一致
//
// 保真度（momo-test-rules）：真库（迁移之后的真实 schema）+ 真写入路径（member-model-store）
// + 真解析链 + 真 handler（ipcMain.handle 捕获后直接调用）。只替身进程 / OS 边界：electron
//（ipcMain）、runtime-spawner、RouterService 懒启动、runtime-registry 的重配置入口。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain } from 'electron';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
// 「随后刷新成员列表」的边界（spec §7.1）：agent:runtimeChanged 广播——行为不变，只看有没有发。
// 「让激活会话重拉成员」的边界（验收缺陷 D3，2026-12-17）：session:listChanged 广播——同样只看
// 有没有发、发了几次、发出那一刻库里是什么
const { broadcastRuntimeChangedSpy, broadcastSessionListChangedSpy } = vi.hoisted(() => ({
  broadcastRuntimeChangedSpy: vi.fn(),
  broadcastSessionListChangedSpy: vi.fn(),
}));
vi.mock('../../src/main/im/session-service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  broadcastRuntimeChanged: broadcastRuntimeChangedSpy,
  broadcastSessionListChanged: broadcastSessionListChangedSpy,
}));
// 只静音日志——迁移链、库、写入路径、解析链全部真实
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));
// 重配置边界替身：本文件只看「写后有没有按成员发起重配置」，不测生效面
//（返回形状对齐生产——失败的作用域键清单）
vi.mock('../../src/main/agent/runtime-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/runtime-registry')>();
  return { ...actual, reconfigureMemberRuntime: vi.fn(async () => [] as string[]) };
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { registerAgentHandlers } from '../../src/main/agent/ipc.handlers';
import { reconfigureMemberRuntime } from '../../src/main/agent/runtime-registry';
import { resolveMemberModel } from '../../src/main/agent/member-model';
import { getMemberByInstanceId } from '../../src/main/agent/agent-queries';
import { writeMemberModelOverride } from '../../src/main/agent/member-model-store';

const tmpRoot = path.join(os.tmpdir(), `ap-set-member-model-${process.pid}`);

/** 在线 / 离线两个成员（同工作空间同定义只能有一个成员，各挂一个定义） */
const M_OFFLINE = 'm-off';
const M_ONLINE = 'm-on';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedBase();
  vi.mocked(reconfigureMemberRuntime).mockClear();
  broadcastRuntimeChangedSpy.mockClear();
  // reset（不只是 clear）：上一条用例可能给广播桩装过「读当时库里的值」的实现
  broadcastSessionListChangedSpy.mockReset();
  vi.mocked(ipcMain.handle).mockClear();
  registerAgentHandlers();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 种子与夹具 ──────────────────────────────────────────────────────────────

function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run();
  const seedProvider = db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key, stream_idle_timeout_sec)
     VALUES (?, ?, ?, ?, NULL, 0, 'openai', NULL, NULL)`,
  );
  seedProvider.run('prov-a', 'A', 'https://prov-a.test/v1', 'provider.prov-a.api_key');
  seedProvider.run('prov-b', 'B', 'https://prov-b.test/v1', 'provider.prov-b.api_key');

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, NULL)`,
  );
  seedDef.run('def-a', 'A', 'def-a', 'prov-a', 'm-a');
  seedDef.run('def-a2', 'A2', 'def-a2', 'prov-a', 'm-a');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws1', ?, ?, ?)`,
  );
  seedMember.run(M_OFFLINE, 'def-a', 'agent-off', 0);
  seedMember.run(M_ONLINE, 'def-a2', 'agent-on', 1);
}

/** 成员行的模型配置三列（断言写入终态） */
function memberRow(instanceId: string): {
  model_provider_id: string | null;
  model_name: string | null;
  thinking_json: string | null;
} {
  return getDb()
    .prepare(
      'SELECT model_provider_id, model_name, thinking_json FROM workspace_agent_members WHERE instance_id = ?',
    )
    .get(instanceId) as {
    model_provider_id: string | null;
    model_name: string | null;
    thinking_json: string | null;
  };
}

/** 两条定义的模型字段（锁「定义零写入」） */
function definitionRows(): Array<{
  id: string;
  model_provider_id: string | null;
  model_name: string;
  thinking_json: string | null;
}> {
  return getDb()
    .prepare('SELECT id, model_provider_id, model_name, thinking_json FROM agent_definitions ORDER BY id')
    .all() as Array<{
    id: string;
    model_provider_id: string | null;
    model_name: string;
    thinking_json: string | null;
  }>;
}

function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    ([registered]) => registered === channel,
  );
  if (!call) throw new Error(`没有注册 ${channel} 的 handler`);
  return call[1] as (...args: unknown[]) => unknown;
}

const setMemberModel = (input: unknown): Promise<unknown> =>
  Promise.resolve(handlerOf('agent:setMemberModel')(null, input));

const MODEL_B = { providerId: 'prov-b', modelName: 'm-b', thinkingJson: null };

// ─── 设置与恢复 ──────────────────────────────────────────────────────────────

describe('agent:setMemberModel 设置与恢复', () => {
  it('设置：成员覆盖三列 = 入参，定义零写入；返回的成员带现算的 modelOverride / effectiveModel', async () => {
    const defBefore = definitionRows();

    const r = (await setMemberModel({
      instanceId: M_OFFLINE,
      model: { ...MODEL_B, thinkingJson: { mode: 'on', effort: 'high' } },
    })) as ReturnType<typeof getMemberByInstanceId>;

    expect(memberRow(M_OFFLINE)).toEqual({
      model_provider_id: 'prov-b',
      model_name: 'm-b',
      thinking_json: '{"mode":"on","effort":"high"}',
    });
    expect(definitionRows()).toEqual(defBefore);
    expect(r).toMatchObject({
      instanceId: M_OFFLINE,
      modelOverride: { providerId: 'prov-b', modelName: 'm-b', thinkingJson: { mode: 'on', effort: 'high' } },
      effectiveModel: { providerId: 'prov-b', modelName: 'm-b', thinkingJson: { mode: 'on', effort: 'high' } },
    });
    // 解析链读回：来源是成员配置；别的成员不受影响
    expect(resolveMemberModel(M_OFFLINE)).toEqual({
      source: 'member',
      providerId: 'prov-b',
      modelName: 'm-b',
      thinkingJson: { mode: 'on', effort: 'high' },
    });
    expect(resolveMemberModel(M_ONLINE)).toMatchObject({ source: 'definition', modelName: 'm-a' });
  });

  it('thinkingJson 留空（null）→ 写 NULL（跟随模型级，不继承定义的思维配置）', async () => {
    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: 'prov-b', model_name: 'm-b', thinking_json: null });
    expect(resolveMemberModel(M_OFFLINE)).toMatchObject({ source: 'member', thinkingJson: null });
  });

  it('在线成员（last_running=1）写后触发 reconfigureMemberRuntime(instanceId)；离线成员不触发', async () => {
    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });
    expect(reconfigureMemberRuntime).not.toHaveBeenCalled();

    await setMemberModel({ instanceId: M_ONLINE, model: MODEL_B });
    expect(reconfigureMemberRuntime).toHaveBeenCalledTimes(1);
    expect(reconfigureMemberRuntime).toHaveBeenCalledWith(M_ONLINE);

    // 恢复默认同样：在线才触发
    vi.mocked(reconfigureMemberRuntime).mockClear();
    await setMemberModel({ instanceId: M_ONLINE, model: null });
    expect(reconfigureMemberRuntime).toHaveBeenCalledTimes(1);
    expect(reconfigureMemberRuntime).toHaveBeenCalledWith(M_ONLINE);
  });

  it('model: null 清除：三列回 NULL，成员回到跟随定义', async () => {
    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });
    expect(memberRow(M_OFFLINE).model_name).toBe('m-b');

    const r = (await setMemberModel({ instanceId: M_OFFLINE, model: null })) as ReturnType<
      typeof getMemberByInstanceId
    >;

    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: null, model_name: null, thinking_json: null });
    expect(r).toMatchObject({
      modelOverride: null,
      effectiveModel: { providerId: 'prov-a', modelName: 'm-a' },
    });
    expect(resolveMemberModel(M_OFFLINE)).toMatchObject({ source: 'definition', modelName: 'm-a' });
  });

  it('写成功后广播 agent:runtimeChanged（成员列表刷新）；离线成员同样广播；校验失败不广播', async () => {
    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });
    expect(broadcastRuntimeChangedSpy).toHaveBeenCalledTimes(1);

    await setMemberModel({ instanceId: M_ONLINE, model: null });
    expect(broadcastRuntimeChangedSpy).toHaveBeenCalledTimes(2);

    await expect(setMemberModel({ instanceId: 'no-such-member', model: MODEL_B })).rejects.toThrow('成员不存在');
    expect(broadcastRuntimeChangedSpy).toHaveBeenCalledTimes(2);
  });

  it('连续两次设置：终值 = 最后一次（同步写，不乱序）', async () => {
    const handler = handlerOf('agent:setMemberModel');
    const first = handler(null, { instanceId: M_OFFLINE, model: MODEL_B });
    const second = handler(null, { instanceId: M_OFFLINE, model: null });
    await Promise.all([first, second]);
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: null, model_name: null, thinking_json: null });
  });
});

// ─── 写后让激活会话重拉成员（验收缺陷 D3）───────────────────────────────────

describe('agent:setMemberModel 写后广播 session:listChanged（验收缺陷 D3：激活会话的头部芯片不切会话就刷新）', () => {
  it('设置与恢复都恰好广播一次；校验失败（成员不存在 / 供应商不存在）零广播', async () => {
    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });
    expect(broadcastSessionListChangedSpy).toHaveBeenCalledTimes(1);

    await setMemberModel({ instanceId: M_ONLINE, model: null });
    expect(broadcastSessionListChangedSpy).toHaveBeenCalledTimes(2);

    await expect(setMemberModel({ instanceId: 'no-such-member', model: MODEL_B })).rejects.toThrow('成员不存在');
    await expect(
      setMemberModel({ instanceId: M_OFFLINE, model: { providerId: 'prov-gone', modelName: 'm-x', thinkingJson: null } }),
    ).rejects.toThrow('供应商不存在');
    expect(broadcastSessionListChangedSpy).toHaveBeenCalledTimes(2);
  });

  it('广播发生在写库之后：广播被调用的那一刻成员行已是新值（渲染层据此重拉，读到的就是它）', async () => {
    const rowsAtBroadcast: unknown[] = [];
    broadcastSessionListChangedSpy.mockImplementation(() => {
      rowsAtBroadcast.push(memberRow(M_OFFLINE));
    });

    await setMemberModel({ instanceId: M_OFFLINE, model: MODEL_B });

    expect(rowsAtBroadcast).toEqual([{ model_provider_id: 'prov-b', model_name: 'm-b', thinking_json: null }]);
  });
});

// ─── 校验 ────────────────────────────────────────────────────────────────────

describe('agent:setMemberModel 校验（人话报错、零写入、零重配置）', () => {
  const expectUntouched = (): void => {
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: null, model_name: null, thinking_json: null });
    expect(memberRow(M_ONLINE)).toEqual({ model_provider_id: null, model_name: null, thinking_json: null });
    expect(reconfigureMemberRuntime).not.toHaveBeenCalled();
  };

  it('成员不存在 → 报错带 instanceId', async () => {
    await expect(setMemberModel({ instanceId: 'no-such-member', model: MODEL_B })).rejects.toThrow(
      '成员不存在: no-such-member',
    );
    expectUntouched();
  });

  it('供应商不存在 → 报错带供应商 id（成员覆盖照旧写定义的「友好报错优于 FK 中止」口径）', async () => {
    await expect(
      setMemberModel({ instanceId: M_OFFLINE, model: { providerId: 'prov-gone', modelName: 'm-x', thinkingJson: null } }),
    ).rejects.toThrow('供应商不存在: prov-gone');
    expectUntouched();
  });

  it('thinkingJson 坏形状 → 报错指出合法形状', async () => {
    await expect(
      setMemberModel({
        instanceId: M_OFFLINE,
        // 运行时形状错（类型上写不出——IPC 载荷不可信，这里故意绕过类型）
        model: { providerId: 'prov-b', modelName: 'm-b', thinkingJson: { mode: 'ultra' } as never },
      }),
    ).rejects.toThrow('thinkingJson 形状非法');
    expectUntouched();
  });

  it('载荷形状不对（model 非对象 / 缺模型名 / instanceId 非字符串 / 缺 model 键）→ 报错', async () => {
    for (const bad of [
      { instanceId: M_OFFLINE, model: 'prov-b' },
      { instanceId: M_OFFLINE, model: { providerId: 'prov-b' } },
      { instanceId: M_OFFLINE, model: { providerId: 'prov-b', modelName: '' } },
      { instanceId: '', model: MODEL_B },
      { model: MODEL_B },
      { instanceId: M_OFFLINE },
      null,
    ]) {
      await expect(setMemberModel(bad)).rejects.toThrow();
    }
    expectUntouched();
  });
});

// ─── 写前同步（回归锁） ──────────────────────────────────────────────────────

describe('写库前没有 await（回归锁）', () => {
  it('handler 被调用后不 await，成员行已写入——写库前若有人插入 await 本用例即红', () => {
    const pending = handlerOf('agent:setMemberModel')(null, { instanceId: M_OFFLINE, model: MODEL_B });
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: 'prov-b', model_name: 'm-b', thinking_json: null });
    return Promise.resolve(pending);
  });

  it('写后广播同样是同步发出的：handler 被调用后不 await，广播已经发出一次——写库与广播之间若插入 await 本用例即红', () => {
    const pending = handlerOf('agent:setMemberModel')(null, { instanceId: M_OFFLINE, model: MODEL_B });
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: 'prov-b', model_name: 'm-b', thinking_json: null });
    expect(broadcastSessionListChangedSpy).toHaveBeenCalledTimes(1);
    return Promise.resolve(pending);
  });
});

// ─── 写入模块自身（handler 之外的写入方也走它） ─────────────────────────────

describe('writeMemberModelOverride（写入模块自身）', () => {
  it('成员行不存在 → 抛「成员不存在」（UPDATE 命中 0 行不是写成功）', () => {
    expect(() => writeMemberModelOverride('no-such-member', MODEL_B)).toThrow('成员不存在: no-such-member');
    expect(() => writeMemberModelOverride('no-such-member', null)).toThrow('成员不存在: no-such-member');
  });

  it('设置 → 清除：三列恒同时写 / 同时清，不留半截行', () => {
    writeMemberModelOverride(M_OFFLINE, { ...MODEL_B, thinkingJson: { mode: 'off', effort: null } });
    expect(memberRow(M_OFFLINE)).toEqual({
      model_provider_id: 'prov-b',
      model_name: 'm-b',
      thinking_json: '{"mode":"off","effort":null}',
    });
    writeMemberModelOverride(M_OFFLINE, null);
    expect(memberRow(M_OFFLINE)).toEqual({ model_provider_id: null, model_name: null, thinking_json: null });
  });

  it('thinkingJson 坏形状 → 抛错且零写入（已配置的值保持不变）', () => {
    writeMemberModelOverride(M_OFFLINE, MODEL_B);
    const before = memberRow(M_OFFLINE);
    expect(() =>
      writeMemberModelOverride(M_OFFLINE, {
        providerId: 'prov-b',
        modelName: 'm-b',
        // 类型上写不出的坏形状（运行时载荷不可信）
        thinkingJson: { mode: 'on' } as never,
      }),
    ).toThrow('thinkingJson 形状非法');
    expect(memberRow(M_OFFLINE)).toEqual(before);
  });
});

// ─── 三处成对契约 ────────────────────────────────────────────────────────────

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');

describe('agent:setMemberModel 三处成对', () => {
  it('主进程 handler 注册了通道且只有一个入参（整个 input 对象，不拆散）', () => {
    const src = read('electron/src/main/agent/ipc.handlers.ts');
    expect(src).toMatch(/ipcMain\.handle\(\s*'agent:setMemberModel'\s*,\s*async \(_evt, input\b/);
  });

  it('preload：setMemberModel 把 input 原样透传给同一通道', () => {
    const src = read('electron/src/preload/index.ts');
    expect(src).toMatch(/setMemberModel:\s*\(input[^)]*\)\s*=>\s*invoke\('agent:setMemberModel', input\)/);
  });

  it('渲染层类型：入参 SetMemberModelInput = { instanceId, model: MemberModelRef | null }，返回 WorkspaceAgentMember', () => {
    const src = read('renderer/src/ipc/types.d.ts');
    expect(src).toMatch(/setMemberModel\(input: SetMemberModelInput\): Promise<WorkspaceAgentMember>;/);
    expect(src).toMatch(
      /export interface SetMemberModelInput \{\s*instanceId: string;\s*model: MemberModelRef \| null;\s*\}/,
    );
  });
});
