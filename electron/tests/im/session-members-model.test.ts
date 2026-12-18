// electron/tests/im/session-members-model.test.ts
//
// 会话成员载荷（SessionMemberInfo）的模型字段与视觉能力（spec
// docs/specs/2026-12-15-member-session-model-override-design.md §5.3 读取点 #9 / §8）。锁什么：
//   - 会话成员带临时与配置模型：设了临时 → sessionModel 非空、configuredModel 是成员配置
//     （成员覆盖 ?? 定义）；没设 → sessionModel 为 null；定义与成员都没有模型 → configuredModel 为 null
//   - 会话成员的 vision 按实际模型算：临时模型与配置模型的视觉能力位不同 → 取临时模型的；
//     成员配置换了模型也认（此前按定义的模型算）；别的会话不受影响
//   - 契约：与解析链逐值一致（resolveTurnModel 的会话层 / resolveMemberModel）
//
// 夹具：AP_USER_DATA_DIR 指向临时目录 + runMigrations()（走 097 之后的真实迁移）；会话与
// session_members 经生产 repo 写入，成员配置 / 会话临时模型用裸 SQL 造（写入路径是别的任务）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、解析全部真实。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession, addSessionMember } from '../../src/main/storage/sessions/repo';
import { getSessionMembersInfo, type SessionMemberInfo } from '../../src/main/im/session-ops';
import { resolveMemberModel, resolveTurnModel } from '../../src/main/agent/member-model';

const tmpRoot = path.join(os.tmpdir(), `ap-session-members-model-${process.pid}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedBase();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── 种子 ───────────────────────────────────────────────────────────────────

const PV = 'pv';
/** 配置模型：vision=0；临时模型：vision=1 */
const MODEL_CFG = 'm-cfg';
const MODEL_TEMP = 'm-temp';
/** 另一个 vision=1 的模型，给成员配置用 */
const MODEL_MEMBER_VIS = 'm-member-vis';

function seedBase(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run();
  db.prepare(
    `INSERT INTO model_providers
       (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key)
     VALUES (?, 'PV', 'https://api.test.com', 'ref', NULL, 0, 'openai', NULL)`,
  ).run(PV);
  const seedModel = db.prepare(
    `INSERT INTO provider_models (provider_id, model_id, enabled, added_at, vision) VALUES (?, ?, 1, 1, ?)`,
  );
  seedModel.run(PV, MODEL_CFG, 0);
  seedModel.run(PV, MODEL_TEMP, 1);
  seedModel.run(PV, MODEL_MEMBER_VIS, 1);

  const seedDef = db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, '1', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1)`,
  );
  seedDef.run('def-cfg', 'Cfg', 'cfg', PV, MODEL_CFG);
  // 同 ws 同 def 唯一（v25 约束）——第二个成员要另一条定义，模型与 def-cfg 相同
  seedDef.run('def-cfg2', 'Cfg2', 'cfg2', PV, MODEL_CFG);
  seedDef.run('def-none', 'None', 'none', null, 'whatever');

  const seedMember = db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, 'ws1', ?, ?, 1)`,
  );
  // m-follow：跟随定义（pv / m-cfg）；m-over：下面落成员配置（pv / m-member-vis）；m-none：定义没有模型
  seedMember.run('m-follow', 'def-cfg', 'agent-follow');
  seedMember.run('m-over', 'def-cfg2', 'agent-over');
  seedMember.run('m-none', 'def-none', 'agent-none');
  setMemberOverride('m-over', { providerId: PV, modelName: MODEL_MEMBER_VIS });
}

/** 落成员配置三列（成员层思维配置留空 = null，跟随模型级） */
function setMemberOverride(
  instanceId: string,
  model: { providerId: string; modelName: string } | null,
): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET model_provider_id = ?, model_name = ?, thinking_json = NULL
        WHERE instance_id = ?`,
    )
    .run(model?.providerId ?? null, model?.modelName ?? null, instanceId);
}

/** 落 / 清会话临时模型行（主键 session_id + instance_id） */
function setSessionOverride(
  sessionId: string,
  instanceId: string,
  model: { providerId: string; modelName: string } | null,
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

/** 建会话并加入成员（is_leader 经生产 repo 写入；第一个成员是主智能体） */
function makeSession(sessionId: string, instanceIds: string[]): string {
  const row = insertSession({ workspaceId: 'ws1', title: sessionId });
  instanceIds.forEach((instanceId, i) => addSessionMember(row.id, instanceId, i === 0));
  return row.id;
}

/** 成员 → 会话成员载荷（断言用；顺序按加入顺序，这里按 id 取） */
function byInstance(sessionId: string): Record<string, SessionMemberInfo> {
  return Object.fromEntries(getSessionMembersInfo(sessionId).map((m) => [m.instanceId, m]));
}

/** 模型引用的两个值（解析链的结果多带 source / thinkingJson，比对时只取载荷带的两项） */
function refOf(model: { providerId: string; modelName: string } | null | undefined) {
  return model ? { providerId: model.providerId, modelName: model.modelName } : null;
}

// ─── 会话成员带临时与配置模型 ───────────────────────────────────────────────

describe('会话成员带临时与配置模型', () => {
  it('设了临时 → sessionModel 非空、configuredModel 是成员配置（成员覆盖 ?? 定义）', () => {
    const sid = makeSession('s-1', ['m-follow', 'm-over', 'm-none']);
    setSessionOverride(sid, 'm-follow', { providerId: PV, modelName: MODEL_TEMP });
    setSessionOverride(sid, 'm-over', { providerId: PV, modelName: MODEL_TEMP });
    setSessionOverride(sid, 'm-none', { providerId: PV, modelName: MODEL_TEMP });

    const members = byInstance(sid);
    // 跟随定义的成员：配置模型 = 定义的
    expect(members['m-follow']).toMatchObject({
      sessionModel: { providerId: PV, modelName: MODEL_TEMP },
      configuredModel: { providerId: PV, modelName: MODEL_CFG },
    });
    // 有成员配置的成员：配置模型 = 成员配置的，不是定义的
    expect(members['m-over']).toMatchObject({
      sessionModel: { providerId: PV, modelName: MODEL_TEMP },
      configuredModel: { providerId: PV, modelName: MODEL_MEMBER_VIS },
    });
    // 定义与成员都没有模型：临时模型正是给它临时指定一个模型的出路——配置模型仍是 null
    expect(members['m-none']).toMatchObject({
      sessionModel: { providerId: PV, modelName: MODEL_TEMP },
      configuredModel: null,
    });
  });

  it('没设 → sessionModel 为 null、configuredModel 是成员配置；定义与成员都没有模型 → 两者皆 null', () => {
    const sid = makeSession('s-1', ['m-follow', 'm-over', 'm-none']);
    const members = byInstance(sid);
    expect(members['m-follow']).toMatchObject({
      sessionModel: null,
      configuredModel: { providerId: PV, modelName: MODEL_CFG },
    });
    expect(members['m-over']).toMatchObject({
      sessionModel: null,
      configuredModel: { providerId: PV, modelName: MODEL_MEMBER_VIS },
    });
    expect(members['m-none']).toMatchObject({ sessionModel: null, configuredModel: null });
  });

  it('临时模型只属于那个会话；清除后回落', () => {
    const s1 = makeSession('s-1', ['m-follow']);
    const s2 = makeSession('s-2', ['m-follow']);
    setSessionOverride(s1, 'm-follow', { providerId: PV, modelName: MODEL_TEMP });

    expect(byInstance(s1)['m-follow']?.sessionModel).toEqual({ providerId: PV, modelName: MODEL_TEMP });
    expect(byInstance(s2)['m-follow']?.sessionModel).toBeNull();

    setSessionOverride(s1, 'm-follow', null);
    expect(byInstance(s1)['m-follow']?.sessionModel).toBeNull();
  });

  it('契约：与解析链逐值一致（resolveTurnModel 的会话层 / resolveMemberModel）', () => {
    const sid = makeSession('s-1', ['m-follow', 'm-over', 'm-none']);
    setSessionOverride(sid, 'm-over', { providerId: PV, modelName: MODEL_TEMP });

    for (const m of getSessionMembersInfo(sid)) {
      const turn = resolveTurnModel(sid, m.instanceId);
      const expectedSession = turn?.source === 'session' ? refOf(turn) : null;
      expect(m.sessionModel, `sessionModel of ${m.instanceId}`).toEqual(expectedSession);
      expect(m.configuredModel, `configuredModel of ${m.instanceId}`).toEqual(refOf(resolveMemberModel(m.instanceId)));
    }
  });
});

// ─── vision 按实际模型算 ────────────────────────────────────────────────────

describe('会话成员的 vision 按实际模型算', () => {
  it('临时模型与配置模型的视觉能力位不同 → 取临时模型的（两个方向）；成员配置换了模型也认', () => {
    const sid = makeSession('s-1', ['m-follow', 'm-over']);

    // 没设临时：按各自的配置模型算——m-follow 的定义模型 vision=0；m-over 的成员配置模型 vision=1
    // （此前按定义的模型算，m-over 会被算成 false）
    expect(byInstance(sid)['m-follow']?.vision).toBe(false);
    expect(byInstance(sid)['m-over']?.vision).toBe(true);

    // m-follow：配置 vision=0 → 临时 vision=1，取临时的
    setSessionOverride(sid, 'm-follow', { providerId: PV, modelName: MODEL_TEMP });
    // m-over：配置 vision=1 → 临时 vision=0，取临时的
    setSessionOverride(sid, 'm-over', { providerId: PV, modelName: MODEL_CFG });
    const members = byInstance(sid);
    expect(members['m-follow']?.vision).toBe(true);
    expect(members['m-over']?.vision).toBe(false);
  });

  it('定义没有模型的成员 vision 恒 false；设了临时模型后按临时模型算', () => {
    const sid = makeSession('s-1', ['m-none']);
    expect(byInstance(sid)['m-none']?.vision).toBe(false);

    setSessionOverride(sid, 'm-none', { providerId: PV, modelName: MODEL_TEMP });
    expect(byInstance(sid)['m-none']?.vision).toBe(true);
  });

  it('别的会话的临时模型不影响本会话', () => {
    const s1 = makeSession('s-1', ['m-follow']);
    const s2 = makeSession('s-2', ['m-follow']);
    setSessionOverride(s1, 'm-follow', { providerId: PV, modelName: MODEL_TEMP });
    expect(byInstance(s1)['m-follow']?.vision).toBe(true);
    expect(byInstance(s2)['m-follow']?.vision).toBe(false);
  });
});
