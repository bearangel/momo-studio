// electron/src/main/agent/team-capabilities.ts
//
// 团队附加能力服务（2026-12-01 团队作用域设计 §6.1）。
//
// 团队挂的技能 / MCP 存 team_capabilities（迁移 094）。这张表只解决「团队有什么」；
// 「什么时候生效」由运行时作用域决定（runtime-scope.ts）：能力只在从该团队建立的
// 会话里进入 AGENT_CONFIG。
//
// 校验口径：写入前必须能在本机解析到该能力——技能要已安装（zip-uploader 物化目录）、
// MCP 要已注册（mcp_definitions）。与 resource-ops 的 createSkill / createMcp 前置
// 校验同源，避免团队里挂上永远解析不到的死引用。
//
// 依赖方向：本模块不 import runtime-registry / team.ts 的服务面（防成环与职责混淆）；
// 「能力变更后让活作用域换芯」由 IPC 层在写成功后调用 runtime 侧登记。
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { listInstalled } from '../skill/zip-uploader';
import { listRegistered } from '../mcp/host-manager';
import { isPluginEnabled } from '../plugin/registry';

/** 团队能力类型（本期只有技能与 MCP；表上有 CHECK 兜底） */
export type TeamCapabilityType = 'skill' | 'mcp';

/** 某团队的能力清单（按类型分桶；无能力时返回空数组而非 null） */
export interface TeamCapabilities {
  skills: string[];
  mcps: string[];
  /**
   * 已下线的引用（技能未安装 / MCP 未注册 / 插件在本 workspace 停用的插件 MCP）——
   * 仍计入上面两数组（DB 真相），界面据此单独分组展示「已失效 / 不可用」并允许移除
   * （T5：引用不可见则永远清不掉）。
   */
  unresolvedSkills: string[];
  unresolvedMcps: string[];
}

interface CapabilityRow {
  capability_type: string;
  capability_ref: string;
}

/** 团队是否存在（与本文件同层的最小校验，避免为了一个 EXISTS 反向依赖 team.ts 的导出面） */
function teamExists(teamId: string): boolean {
  return (
    getDb().prepare('SELECT 1 FROM teams WHERE id = ?').get(teamId) !== undefined
  );
}

/** ref 是否在本机可解析（技能已安装 / MCP 已注册）——与 addTeamCapability 的写入校验同源 */
function isCapabilityResolvable(type: TeamCapabilityType, ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (type === 'skill') {
    return listInstalled().some((s) => s.slug === trimmed);
  }
  return listRegistered().some((m) => m.name === trimmed);
}

/**
 * 读取某团队的附加能力（技能按 slug、MCP 按注册名，均升序稳定）。
 * 已失效引用单列 unresolved*（DB 真相仍计入 skills / mcps），判定三来源：
 *   - 技能未安装（不在 listInstalled）
 *   - MCP 未注册（不在 listRegistered）
 *   - MCP 已注册但插件在本 workspace 停用（形态 A，评审 Important 1）：
 *     listRegistered 是全表读不看插件启停，而运行时 getOrStartMcp 拒拉、
 *     候选池滤掉 pluginDisabled——按 RegisteredMcp.pluginId +
 *     isPluginEnabled(pluginId, team.workspace_id) 归入 unresolvedMcps，
 *     让 TeamsPanel 徽标与 picker 的「不可用」口径一致
 * 可解析性判定与 addTeamCapability 写入校验同源（isCapabilityResolvable；
 * 写入侧不校验插件启停——停用可再启，不是永久死引用）。解析域在此一次性
 * 拉齐成 Set/Map、不逐行重扫：本函数是热路径（spawn-helpers.ts buildSpawnOpts
 * 每次派发都来读），逐行全量扫是无谓放大。
 */
export function listTeamCapabilities(teamId: string): TeamCapabilities {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT capability_type, capability_ref FROM team_capabilities
       WHERE team_id = ? ORDER BY capability_type ASC, capability_ref ASC`,
    )
    .all(teamId) as CapabilityRow[];
  const result: TeamCapabilities = { skills: [], mcps: [], unresolvedSkills: [], unresolvedMcps: [] };
  if (rows.length === 0) return result;
  // 懒初始化（T6 测试卫生轮，T5 评审遗留）：解析域按行内实际类型拉齐——MCP-only
  // 团队不触发 listInstalled 的技能目录 fs 扫描、skill-only 团队不做 listRegistered
  // 的全表读。判定面不变：没有对应类型的行，就没有需要判定的 ref。
  const hasSkillRows = rows.some((r) => r.capability_type === 'skill');
  const hasMcpRows = rows.some((r) => r.capability_type === 'mcp');
  const installedSlugs = hasSkillRows ? new Set(listInstalled().map((s) => s.slug)) : null;
  const registeredByName = hasMcpRows ? new Map(listRegistered().map((m) => [m.name, m])) : null;
  const workspaceId = (
    db.prepare('SELECT workspace_id FROM teams WHERE id = ?').get(teamId) as
      { workspace_id: string } | undefined
  )?.workspace_id ?? null;
  for (const row of rows) {
    const ref = row.capability_ref.trim();
    if (row.capability_type === 'skill') {
      result.skills.push(row.capability_ref);
      if (installedSlugs && !installedSlugs.has(ref)) result.unresolvedSkills.push(row.capability_ref);
    } else if (row.capability_type === 'mcp') {
      result.mcps.push(row.capability_ref);
      const registered = registeredByName?.get(ref);
      const pluginDisabled =
        registered?.pluginId != null &&
        workspaceId != null &&
        !isPluginEnabled(registered.pluginId, workspaceId);
      if (registered == null || pluginDisabled) {
        result.unresolvedMcps.push(row.capability_ref);
      }
    }
  }
  return result;
}

/** 团队能力落库的合法性校验：ref 必须在本机可解析（技能已安装 / MCP 已注册） */
function assertCapabilityResolvable(type: TeamCapabilityType, ref: string): void {
  const trimmed = ref.trim();
  if (!trimmed) throw new Error(type === 'skill' ? '技能名不能为空' : 'MCP 名不能为空');
  if (isCapabilityResolvable(type, trimmed)) return;
  throw new Error(
    type === 'skill'
      ? `技能未安装: ${trimmed}（请先在资源库安装该技能）`
      : `MCP 未注册: ${trimmed}（请先在资源库注册该 MCP）`,
  );
}

/**
 * 给团队加一条能力。重复添加幂等（PK 冲突静默跳过）。
 * 校验顺序：团队存在 → ref 可解析 → 插行。
 */
export function addTeamCapability(
  teamId: string,
  type: TeamCapabilityType,
  ref: string,
): void {
  if (!teamExists(teamId)) throw new Error(`团队不存在: ${teamId}`);
  const trimmed = ref.trim();
  assertCapabilityResolvable(type, trimmed);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO team_capabilities (team_id, capability_type, capability_ref, added_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(teamId, type, trimmed, Date.now());
  logger.info('团队能力已添加', { teamId, type, ref: trimmed });
}

/** 移除团队的一条能力。团队 / 能力不存在时幂等 no-op（对齐 removeTeamMember 先例）。 */
export function removeTeamCapability(
  teamId: string,
  type: TeamCapabilityType,
  ref: string,
): void {
  getDb()
    .prepare(
      'DELETE FROM team_capabilities WHERE team_id = ? AND capability_type = ? AND capability_ref = ?',
    )
    .run(teamId, type, ref.trim());
  logger.info('团队能力已移除', { teamId, type, ref: ref.trim() });
}
