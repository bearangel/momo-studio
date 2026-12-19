// electron/tests/agent/agent-queries-member-model.test.ts
//
// 成员清单载荷的模型字段（spec docs/specs/2026-12-15-member-session-model-override-design.md
// §5.3 读取点 #18 / §8 / §5.4）。锁什么：
//   - rowToMember 带出覆盖与生效模型：有成员配置 → modelOverride 非空、effectiveModel 取成员配置；
//     无成员配置 → modelOverride 为 null、effectiveModel 取定义；定义也没有模型 → 两者皆 null
//   - 契约：清单上的两个字段与解析链逐值一致（readMemberModelOverride / resolveMemberModel）
//     ——清单从一次 JOIN 的行列算，解析链按成员逐个查，两处规则不许漂移
//   - 四条产出路径都带得出：listMembers / getMemberByInstanceId / addMember 返回值 / 团队成员
//   - hasApiKeyOverride 只对当前生效模型的供应商为真（§5.4）；apiKeyOverrideProviderId 是覆盖密钥归属
//   - 跨 workspace 契约：渲染层类型（ipc/types.d.ts 是手抄镜像）与主进程两侧同型
//
// 夹具：AP_USER_DATA_DIR 指向临时目录 + runMigrations()（走 097 之后的真实迁移）+ getDb()
// 单例（范式同 member-model.test.ts）；成员配置与密钥归属用裸 SQL 造——写入路径是别的任务，
// 这里只造读取面的输入。本文件只读库，不碰钥匙串。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、行映射全部真实。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Database as DB } from 'better-sqlite3';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  listMembers,
  getMemberByInstanceId,
  rowToMember,
  type WorkspaceMemberRow,
} from '../../src/main/agent/agent-queries';
import { addMember } from '../../src/main/agent/crud';
import { createTeam, expandTeamMembers } from '../../src/main/agent/team';
import { readMemberModelOverride, resolveMemberModel } from '../../src/main/agent/member-model';
import type { MemberModelRef, WorkspaceAgentMember } from '../../src/main/agent/types';

const tmpRoot = path.join(os.tmpdir(), `ap-agent-queries-member-model-${process.pid}`);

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

// ─── 种子（裸 SQL）──────────────────────────────────────────────────────────

function seedWorkspace(db: DB, wsId: string): void {
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, 'WS', '', '/tmp/ws', 0, '@owner:s', '📁')`,
  ).run(wsId);
}

function seedDefinition(
  db: DB,
  defId: string,
  seed: { providerId: string | null; modelName: string; thinkingJson?: string | null },
): void {
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps, default_skills,
        source, description, icon_emoji, model_provider_id, model_name, task_driven, thinking_json)
     VALUES (?, ?, ?, '1', 'declarative', 'p', '[]', '[]', '[]', 'custom', 'd', '🤖', ?, ?, 1, ?)`,
  ).run(defId, defId.toUpperCase(), defId, seed.providerId, seed.modelName, seed.thinkingJson ?? null);
}

function seedMember(db: DB, instanceId: string, wsId: string, defId: string): void {
  db.prepare(
    `INSERT INTO workspace_agent_members
       (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
     VALUES (?, ?, ?, ?, 1)`,
  ).run(instanceId, wsId, defId, `agent-${instanceId}`);
}

/** 落成员配置三列（成员层思维配置留空 = null，跟随模型级） */
function setMemberOverride(
  instanceId: string,
  model: { providerId: string; modelName: string; thinkingJson?: string | null } | null,
): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET model_provider_id = ?, model_name = ?, thinking_json = ?
        WHERE instance_id = ?`,
    )
    .run(
      model?.providerId ?? null,
      model?.modelName ?? null,
      model?.thinkingJson ?? null,
      instanceId,
    );
}

/** 落覆盖密钥两列（标志 + 归属供应商）；按规则的终态直接造，不问钥匙串 */
function setKeyOverrideColumns(instanceId: string, flag: 0 | 1, providerId: string | null): void {
  getDb()
    .prepare(
      `UPDATE workspace_agent_members
          SET api_key_override = ?, api_key_override_provider_id = ?
        WHERE instance_id = ?`,
    )
    .run(flag, providerId, instanceId);
}

/** 定义上的思维配置（合法形状）；成员层留空时生效模型带的必须是 null，不是这一份 */
const DEF_THINKING = JSON.stringify({ mode: 'on', effort: 'high' });

/**
 * 基线夹具：工作空间 ws1；定义 def-a（prov-a / m-def-a，带思维配置）、def-b（prov-b / m-def-b）、
 * def-none（没有模型）；成员 m-plain 跟随 def-a、m-none 跟随 def-none。
 */
function seedBase(): void {
  const db = getDb();
  seedWorkspace(db, 'ws1');
  seedDefinition(db, 'def-a', { providerId: 'prov-a', modelName: 'm-def-a', thinkingJson: DEF_THINKING });
  seedDefinition(db, 'def-b', { providerId: 'prov-b', modelName: 'm-def-b' });
  seedDefinition(db, 'def-none', { providerId: null, modelName: 'whatever' });
  seedMember(db, 'm-plain', 'ws1', 'def-a');
  seedMember(db, 'm-none', 'ws1', 'def-none');
}

function memberOf(instanceId: string): WorkspaceAgentMember {
  const member = listMembers('ws1').find((m) => m.instanceId === instanceId);
  if (!member) throw new Error(`清单里没有成员: ${instanceId}`);
  return member;
}

/** 模型引用的三个值（解析链的结果多一个 source，比对时剥掉） */
function refOf(model: MemberModelRef | null | undefined) {
  if (!model) return null;
  return {
    providerId: model.providerId,
    modelName: model.modelName,
    thinkingJson: model.thinkingJson,
  };
}

// ─── rowToMember 带出覆盖与生效模型 ─────────────────────────────────────────

describe('rowToMember 带出覆盖与生效模型', () => {
  it('无成员配置 → modelOverride 为 null、effectiveModel 取定义（含定义的思维配置）', () => {
    expect(memberOf('m-plain')).toMatchObject({
      modelOverride: null,
      effectiveModel: { providerId: 'prov-a', modelName: 'm-def-a', thinkingJson: { mode: 'on', effort: 'high' } },
    });
  });

  it('有成员配置 → modelOverride 非空、effectiveModel 取成员配置（思维配置取成员层的，留空 = null，不继承定义的）', () => {
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member' });

    const member = memberOf('m-plain');
    expect(member.modelOverride).toEqual({ providerId: 'prov-b', modelName: 'm-member', thinkingJson: null });
    expect(member.effectiveModel).toEqual(member.modelOverride);
  });

  it('成员配置写了思维配置 → 两处都带成员层的那一份', () => {
    const thinking = JSON.stringify({ mode: 'off', effort: null });
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member', thinkingJson: thinking });

    expect(memberOf('m-plain').effectiveModel).toEqual({
      providerId: 'prov-b',
      modelName: 'm-member',
      thinkingJson: { mode: 'off', effort: null },
    });
  });

  it('定义与成员都没有模型 → 两个字段皆 null', () => {
    expect(memberOf('m-none')).toMatchObject({ modelOverride: null, effectiveModel: null });
  });

  it('半截配置行（只写了供应商）按没有配置处理 → 跟随定义；坏 JSON 的思维配置读回 null（不炸清单）', () => {
    const db = getDb();
    db.prepare(
      `UPDATE workspace_agent_members SET model_provider_id = 'prov-b', model_name = NULL
        WHERE instance_id = 'm-plain'`,
    ).run();
    expect(memberOf('m-plain')).toMatchObject({
      modelOverride: null,
      effectiveModel: { providerId: 'prov-a', modelName: 'm-def-a' },
    });

    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member', thinkingJson: '{不是 JSON' });
    expect(memberOf('m-plain')).toMatchObject({
      modelOverride: { providerId: 'prov-b', modelName: 'm-member', thinkingJson: null },
      effectiveModel: { providerId: 'prov-b', modelName: 'm-member', thinkingJson: null },
    });
  });

  it('契约：清单上的模型字段与解析链逐值一致（三种输入：成员配置 / 跟随定义 / 定义无模型）', () => {
    const check = (instanceId: string): void => {
      const member = memberOf(instanceId);
      expect(refOf(member.modelOverride)).toEqual(refOf(readMemberModelOverride(instanceId)));
      expect(refOf(member.effectiveModel)).toEqual(refOf(resolveMemberModel(instanceId)));
    };
    check('m-plain');
    check('m-none');
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member' });
    check('m-plain');
  });
});

// ─── 四条产出路径 ───────────────────────────────────────────────────────────

describe('成员载荷的四条产出路径都带得出模型字段', () => {
  it('getMemberByInstanceId 与清单同值，且带模型字段', () => {
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member' });
    expect(getMemberByInstanceId('m-plain')).toMatchObject({
      modelOverride: { providerId: 'prov-b', modelName: 'm-member', thinkingJson: null },
      effectiveModel: { providerId: 'prov-b', modelName: 'm-member', thinkingJson: null },
    });
    expect(getMemberByInstanceId('m-none')).toMatchObject({ modelOverride: null, effectiveModel: null });
    expect(getMemberByInstanceId('m-plain')).toEqual(memberOf('m-plain'));
    expect(getMemberByInstanceId('m-none')).toEqual(memberOf('m-none'));
  });

  it('addMember 的返回值即带模型字段（新成员进 store 时不显示「未配置」）', async () => {
    const added = await addMember('ws1', 'def-b', 'agent-new');
    expect(added).toMatchObject({
      modelOverride: null,
      effectiveModel: { providerId: 'prov-b', modelName: 'm-def-b', thinkingJson: null },
    });
  });

  it('团队成员展开（team.ts 复用 rowToMember）同样带得出', async () => {
    const added = await addMember('ws1', 'def-b', 'agent-new');
    setMemberOverride(added.instanceId, { providerId: 'prov-a', modelName: 'm-member' });
    const team = createTeam('ws1', '小队', '👥', ['m-plain', added.instanceId], 'm-plain');

    const byInstance = Object.fromEntries(expandTeamMembers(team.id).map((m) => [m.instanceId, m]));
    expect(byInstance['m-plain']).toEqual(memberOf('m-plain'));
    expect(byInstance[added.instanceId]).toEqual(memberOf(added.instanceId));
    expect(byInstance[added.instanceId]?.effectiveModel).toEqual({
      providerId: 'prov-a',
      modelName: 'm-member',
      thinkingJson: null,
    });
  });
});

// ─── hasApiKeyOverride 只对当前供应商为真 ───────────────────────────────────

describe('hasApiKeyOverride 只对当前生效模型的供应商为真（spec §5.4）', () => {
  it('覆盖密钥归属 prov-a、成员生效供应商 prov-b → false；相同 → true', () => {
    // 成员配置把生效供应商换到 prov-b，覆盖密钥是为 prov-a 录的
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member' });
    setKeyOverrideColumns('m-plain', 1, 'prov-a');
    expect(memberOf('m-plain')).toMatchObject({
      hasApiKeyOverride: false,
      apiKeyOverrideProviderId: 'prov-a',
    });

    // 生效供应商回到 prov-a（恢复跟随定义）→ 同一把覆盖密钥生效
    setMemberOverride('m-plain', null);
    expect(memberOf('m-plain')).toMatchObject({
      hasApiKeyOverride: true,
      apiKeyOverrideProviderId: 'prov-a',
    });

    // 另一种「相同」：覆盖密钥就是为成员配置的供应商录的
    setMemberOverride('m-plain', { providerId: 'prov-b', modelName: 'm-member' });
    setKeyOverrideColumns('m-plain', 1, 'prov-b');
    expect(memberOf('m-plain')).toMatchObject({
      hasApiKeyOverride: true,
      apiKeyOverrideProviderId: 'prov-b',
    });
  });

  it('没有覆盖密钥 → false、归属为 null（残留的归属列不冒充「有覆盖密钥」）', () => {
    expect(memberOf('m-plain')).toMatchObject({ hasApiKeyOverride: false, apiKeyOverrideProviderId: null });

    // 半截状态（标志 0 却留着归属）：只可能来自手工改库——按「没有覆盖密钥」报
    setKeyOverrideColumns('m-plain', 0, 'prov-a');
    expect(memberOf('m-plain')).toMatchObject({ hasApiKeyOverride: false, apiKeyOverrideProviderId: null });
  });

  it('存量未回填（标志 1、归属 NULL）→ 不生效：false、归属为 null；成员没有模型时同样 false', () => {
    setKeyOverrideColumns('m-plain', 1, null);
    expect(memberOf('m-plain')).toMatchObject({ hasApiKeyOverride: false, apiKeyOverrideProviderId: null });

    // 定义没有模型的成员：迁移回填不到归属；即便归属列有值也不等于「未配置」
    setKeyOverrideColumns('m-none', 1, null);
    expect(memberOf('m-none')).toMatchObject({ hasApiKeyOverride: false, apiKeyOverrideProviderId: null });
  });
});

// ─── 行映射的输入契约 ───────────────────────────────────────────────────────

describe('rowToMember 的输入契约', () => {
  /** 带全部列的最小合法行（SELECT wam.*, d.name … 的形状） */
  function fullRow(over: Partial<WorkspaceMemberRow> = {}): WorkspaceMemberRow {
    return {
      instance_id: 'i',
      workspace_id: 'ws1',
      agent_definition_id: 'def-a',
      agent_user_id: 'agent-i',
      api_key_override: 0,
      last_running: 1,
      created_at: '2026-12-16 00:00:00',
      model_provider_id: null,
      model_name: null,
      thinking_json: null,
      api_key_override_provider_id: null,
      def_model_provider_id: 'prov-a',
      def_model_name: 'm-def-a',
      def_thinking_json: null,
      ...over,
    };
  }

  it('列齐全的行映射出模型三字段（直接调用与读清单同一条路径）', () => {
    expect(rowToMember(fullRow())).toMatchObject({
      modelOverride: null,
      effectiveModel: { providerId: 'prov-a', modelName: 'm-def-a', thinkingJson: null },
      apiKeyOverrideProviderId: null,
      hasApiKeyOverride: false,
    });
  });

  it('行里缺定义的模型列（SELECT 漏了别名）→ 抛错，不静默算成「没有生效模型」', () => {
    const { def_model_provider_id: _dropped, ...withoutDef } = fullRow();
    expect(() => rowToMember(withoutDef as unknown as WorkspaceMemberRow)).toThrow(/定义的模型列/);
  });
});

// ─── 跨 workspace 契约 ──────────────────────────────────────────────────────

const read = (rel: string): string => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');

/** 切出 `export interface <名> {…}` 的正文（到第一个顶格 `}` 为止）；找不到返回 null */
function interfaceBody(src: string, name: string): string | null {
  return src.match(new RegExp(`^export interface ${name}\\b[^{\\n]*\\{([\\s\\S]*?)^\\}`, 'm'))?.[1] ?? null;
}

/**
 * 接口正文里某字段的声明行，归一成 `field?: <类型>;`（保留可选标记）。
 * 只认声明行——行首就是字段名，注释行里提到的不算。类型里的内联对象带分号
 * （`{ providerId: string; modelName: string }`），括号内的分号不是声明的结束。
 */
function fieldDecls(body: string, field: string): string[] {
  const decls: string[] = [];
  for (const line of body.split('\n')) {
    const m = line.match(new RegExp(`^[ \\t]*${field}(\\??)\\s*:\\s*(.*)$`));
    if (!m) continue;
    let depth = 0;
    let type = '';
    for (const ch of m[2] ?? '') {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      if (ch === ';' && depth === 0) break;
      type += ch;
    }
    decls.push(`${field}${m[1]}: ${type.trim()};`);
  }
  return decls;
}

describe('跨 workspace 契约：成员载荷的模型字段两侧同型（ipc/types.d.ts 是手抄镜像）', () => {
  const PAYLOADS = [
    { name: 'WorkspaceAgentMember', main: 'electron/src/main/agent/types.ts', fields: ['modelOverride', 'effectiveModel', 'apiKeyOverrideProviderId'] },
    { name: 'SessionMemberInfo', main: 'electron/src/main/im/session-ops.ts', fields: ['sessionModel', 'configuredModel'] },
  ] as const;

  it.each(PAYLOADS)('$name 的新字段两侧各恰好一处、字段名与值类型逐字一致', ({ name, main, fields }) => {
    const mainBody = interfaceBody(read(main), name);
    const rendererBody = interfaceBody(read('renderer/src/ipc/types.d.ts'), name);
    expect(mainBody, `${main} 里找不到 export interface ${name}`).not.toBeNull();
    expect(rendererBody, 'renderer/src/ipc/types.d.ts 里找不到 export interface ' + name).not.toBeNull();

    for (const field of fields) {
      const mainDecls = fieldDecls(mainBody ?? '', field);
      const rendererDecls = fieldDecls(rendererBody ?? '', field);
      expect(mainDecls, `${main} 的 ${name} 里应恰好一处 ${field} 声明`).toHaveLength(1);
      expect(rendererDecls, `ipc/types.d.ts 的 ${name} 里应恰好一处 ${field} 声明`).toHaveLength(1);
      // 可空且可选：null = 主进程算出的「没有」；缺键 = 旧载荷 / 存量夹具，界面按 null 消费（spec §13）
      expect(mainDecls[0]).toMatch(new RegExp(`^${field}\\?: .+ \\| null;$`));
      expect(rendererDecls[0]).toBe(mainDecls[0]);
    }
  });

  it('MemberModelRef 两侧三字段逐字一致', () => {
    const mainBody = interfaceBody(read('electron/src/main/agent/types.ts'), 'MemberModelRef');
    const rendererBody = interfaceBody(read('renderer/src/ipc/types.d.ts'), 'MemberModelRef');
    expect(mainBody).not.toBeNull();
    expect(rendererBody).not.toBeNull();
    for (const field of ['providerId', 'modelName', 'thinkingJson']) {
      expect(fieldDecls(mainBody ?? '', field)).toHaveLength(1);
      expect(fieldDecls(rendererBody ?? '', field)).toEqual(fieldDecls(mainBody ?? '', field));
    }
  });
});
