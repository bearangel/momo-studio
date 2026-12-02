// electron/tests/agent/team-capabilities.test.ts
//
// 团队附加能力服务（2026-12-01 团队作用域设计 §6.1）：
//   - listTeamCapabilities：按类型分桶、升序稳定、无能力返回空数组
//   - addTeamCapability：团队不存在 / 技能未安装 / MCP 未注册 → 人话拒绝；重复添加幂等
//   - removeTeamCapability：存在即删；不存在幂等 no-op
//   - deleteTeam：能力随 FK 级联清空（服务层不插手）
//
// 夹具：真实迁移链 + 真实团队/成员（addMember）+ 技能行（skill_definitions，listInstalled
// 的 marketplace 源）+ MCP 行（mcp_definitions，listRegistered 的同步读源）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// listInstalled 计数替身（T6 懒初始化断言面）：缺省逐字透传真实现，新用例只看
// 「MCP-only 团队是否触发技能目录扫描」的调用次数。
const { listInstalledSpy } = vi.hoisted(() => ({
  listInstalledSpy: vi.fn(),
}));
vi.mock('../../src/main/skill/zip-uploader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/skill/zip-uploader')>();
  listInstalledSpy.mockImplementation(
    () => actual.listInstalled() as ReturnType<typeof actual.listInstalled>,
  );
  return {
    ...actual,
    listInstalled: listInstalledSpy as unknown as typeof actual.listInstalled,
  };
});
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { addMember } from '../../src/main/agent/crud';
import { createTeam, deleteTeam, listTeams } from '../../src/main/agent/team';
import { setPluginEnabled, upsertPlugin } from '../../src/main/plugin/registry';
import {
  addTeamCapability,
  listTeamCapabilities,
  removeTeamCapability,
} from '../../src/main/agent/team-capabilities';

const tmpRoot = path.join(os.tmpdir(), `ap-team-caps-${Date.now()}`);

let leaderId = '';
let memberId = '';
let teamId = '';

beforeEach(async () => {
  listInstalledSpy.mockClear();
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws1', 'WS一', '', '/tmp', 0, '@owner:s', '📁')`,
  ).run();
  for (const [defId, slug] of [['def1', 'a'], ['def2', 'b']] as const) {
    db.prepare(
      `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run(defId, defId.toUpperCase(), slug);
  }
  leaderId = (await addMember('ws1', 'def1', 'agent-leader-x')).instanceId;
  memberId = (await addMember('ws1', 'def2', 'agent-member-x')).instanceId;
  teamId = createTeam('ws1', '山海小队', '⛰️', [leaderId, memberId], leaderId).id;

  // 技能 marketplace 源：listInstalled 读 skill_definitions
  db.prepare(
    `INSERT INTO skill_definitions (id, name, slug, version, description, cache_path)
     VALUES ('sk1', 'Code Review', 'code-review', '1.0.0', '代码审查', '/tmp/skills/code-review')`,
  ).run();
  // MCP 已注册源：listRegistered 读 mcp_definitions
  db.prepare(
    `INSERT INTO mcp_definitions (id, name, version, transport, command)
     VALUES ('mcp1', 'github', '1.0.0', 'stdio', 'npx')`,
  ).run();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('团队附加能力', () => {
  it('新增技能与 MCP 后按类型分桶读回', () => {
    addTeamCapability(teamId, 'skill', 'code-review');
    addTeamCapability(teamId, 'mcp', 'github');
    expect(listTeamCapabilities(teamId)).toEqual({
      skills: ['code-review'],
      mcps: ['github'],
      unresolvedSkills: [],
      unresolvedMcps: [],
    });
  });

  it('无能力的团队返回空数组（不是 null）', () => {
    expect(listTeamCapabilities(teamId)).toEqual({
      skills: [],
      mcps: [],
      unresolvedSkills: [],
      unresolvedMcps: [],
    });
  });

  it('listTeamCapabilities 标注已下线引用：unresolved* 与可解析引用正确区分', () => {
    // 已下线的引用只能直插（addTeamCapability 的可解析性校验会当场拒绝）——
    // 模拟「技能后来被卸载 / MCP 后来被注销」残留的存量行
    addTeamCapability(teamId, 'skill', 'code-review');
    addTeamCapability(teamId, 'mcp', 'github');
    const db = getDb();
    db.prepare(
      `INSERT INTO team_capabilities (team_id, capability_type, capability_ref, added_at)
       VALUES (?, 'skill', 'dead-skill', ?), (?, 'mcp', 'dead-mcp', ?)`,
    ).run(teamId, Date.now(), teamId, Date.now());

    // DB 真相不变：全部引用仍计入 skills / mcps（升序稳定）；下线的单列 unresolved*
    expect(listTeamCapabilities(teamId)).toEqual({
      skills: ['code-review', 'dead-skill'],
      mcps: ['dead-mcp', 'github'],
      unresolvedSkills: ['dead-skill'],
      unresolvedMcps: ['dead-mcp'],
    });
  });

  it('插件 MCP 在本 workspace 停用 → 归入 unresolvedMcps（形态 A）；启用后恢复', () => {
    // 评审 Important 1：插件停用后 listRegistered 仍读得到该 MCP（全表读不看
    // 插件启停），但运行时拒拉、候选池滤掉——按 pluginId + isPluginEnabled
    // 归入 unresolved，让 TeamsPanel 徽标与 picker 口径一致
    const db = getDb();
    db.prepare(
      `INSERT INTO mcp_definitions (id, name, version, transport, command, source, plugin_id)
       VALUES ('mcp-plug', 'plug-mcp', '1.0.0', 'stdio', 'npx', 'plugin', 'plug-1')`,
    ).run();
    // 写入侧不校验插件启停（停用可再启，不是永久死引用；口径不变）——挂载成功
    addTeamCapability(teamId, 'mcp', 'plug-mcp');
    // plugin_enablements 无行 = 停用（scoped 语义，registry.ts isPluginEnabled）
    expect(listTeamCapabilities(teamId).mcps).toEqual(['plug-mcp']); // DB 真相不变
    expect(listTeamCapabilities(teamId).unresolvedMcps).toEqual(['plug-mcp']);
    // 启用插件（真表真函数）→ 恢复可解析
    upsertPlugin({
      id: 'plug-1', version: '1.0.0', manifestJson: '{}', state: 'active',
      source: 'zip', sourcePath: null, installedAt: new Date().toISOString(),
    });
    setPluginEnabled('plug-1', 'ws1', true);
    expect(listTeamCapabilities(teamId).unresolvedMcps).toEqual([]);
  });

  it('团队不存在：拒绝并给出人话', () => {
    expect(() => addTeamCapability('team-nope', 'skill', 'code-review')).toThrow(/团队不存在/);
  });

  it('技能未安装：拒绝并指路资源库', () => {
    expect(() => addTeamCapability(teamId, 'skill', 'nope-skill')).toThrow(/技能未安装/);
    expect(listTeamCapabilities(teamId).skills).toEqual([]);
  });

  it('MCP 未注册：拒绝并指路资源库', () => {
    expect(() => addTeamCapability(teamId, 'mcp', 'nope-mcp')).toThrow(/MCP 未注册/);
  });

  it('重复添加幂等（不重复插行、不报错）', () => {
    addTeamCapability(teamId, 'skill', 'code-review');
    addTeamCapability(teamId, 'skill', 'code-review');
    expect(listTeamCapabilities(teamId).skills).toEqual(['code-review']);
  });

  it('移除后不再出现；移除不存在的能力是 no-op', () => {
    addTeamCapability(teamId, 'mcp', 'github');
    removeTeamCapability(teamId, 'mcp', 'github');
    expect(listTeamCapabilities(teamId).mcps).toEqual([]);
    expect(() => removeTeamCapability(teamId, 'mcp', 'github')).not.toThrow();
  });

  it('删团队：能力随级联一起清空', () => {
    addTeamCapability(teamId, 'skill', 'code-review');
    deleteTeam(teamId);
    expect(listTeams('ws1')).toEqual([]);
    const n = getDb().prepare('SELECT COUNT(*) AS n FROM team_capabilities').get() as { n: number };
    expect(n.n).toBe(0);
  });
});

// ─── 懒初始化（T6）：解析域按行内实际类型拉齐 ──────────────────────────────
describe('listTeamCapabilities 懒初始化（T6）', () => {
  it('MCP-only 团队不触发 listInstalled 的技能目录扫描', () => {
    addTeamCapability(teamId, 'mcp', 'github');
    listInstalledSpy.mockClear();

    const caps = listTeamCapabilities(teamId);
    expect(caps.mcps).toEqual(['github']);
    expect(caps.unresolvedMcps).toEqual([]);
    expect(listInstalledSpy).not.toHaveBeenCalled();
  });

  it('挂技能行的团队照常扫描（判定面不变）', () => {
    addTeamCapability(teamId, 'skill', 'code-review');
    addTeamCapability(teamId, 'mcp', 'github');
    listInstalledSpy.mockClear();

    const caps = listTeamCapabilities(teamId);
    expect(caps.skills).toEqual(['code-review']);
    expect(caps.unresolvedSkills).toEqual([]);
    expect(listInstalledSpy).toHaveBeenCalled();
  });
});
