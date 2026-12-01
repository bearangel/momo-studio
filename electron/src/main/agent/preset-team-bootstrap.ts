// electron/src/main/agent/preset-team-bootstrap.ts
//
// 预置团队启动自动预置（spec 2026-11-30-builtin-shanhai-team §7.2，修订 2026-12-01）。
//
// 取舍一句话：不加任何创建入口，团队以预置方式自动就位——renderer 团队面零改动，
// 团队卡片经 listTeams 原生出现。启动序列在 DB / 迁移就绪后（syncBuiltinPresetVersions 旁）
// 调 ensureShanhaiTeamsBootstrapped()，对每个工作空间：
//   1. 一次性 flag（kv_store，键 shanhaiPreset:<wsId>）已置 → 跳过
//   2. 模型绑定来源回退链：工作空间默认 agent 成员 def 的 modelProviderId/modelName →
//      全局默认聊天模型（getGlobalSettings().defaultChatModel，「设置 → 默认模型」；与
//      plugin/agent-sync resolveModelBinding 同款判定：provider 行须仍在，否则是悬空引用、
//      不可用）→ 都没有则本次跳过、不置 flag（下次启动重试）
//   3. assemblePresetTeam(ws, SHANHAI_ROSTER, bindings)：团队已存在（同名命中）或创建成功
//      → flag 置位；抛错 → 不置位（下次启动重试）
// 一次性语义：flag 置位后永不再跑——用户删团队 / 改名是他对工作空间的处置，系统不复活、
// 不纠缠。后建工作空间在下次启动经同一步骤就位。
// 不预启动 runtime：本步骤纯 DB 操作、不碰任何 runtime——新成员与用户自建团队的成员同待遇，
// 保持 addMember 的平台标准在线语义（last_running 列默认 1；控制器裁定 2026-12-01）：同一次
// 启动里稍后的 initTaskDrivenRuntime 按「在线」恢复它们，受常驻上限 / 空闲回收约束，不引入
// 特殊成本；在线标记是可见性语义（@ 提及菜单 / 在线徽标），不是本步骤的运行时承诺。
// 模型绑定：全员取来源绑定（成员 def 已启用者按编排层状态表保持既有绑定）。
//
// 容错（启动不容死）：本函数永不上抛——工作空间列表读失败 / 单个工作空间组装失败都只
// 记 warn、不拖累其余工作空间；index.ts 调用点另有外层 try/catch 双保险
// （syncBuiltinPresetVersions 同风格）。
// flag 读写先例：onboarding/status.ts——容错读（畸形值按未置处理；重跑经编排层同名幂等
// 收敛后被合法值覆盖）+ 幂等写（upsert）；值形状同为 JSON 字符串。
import { logger } from '../logger';
import { getDb } from '../storage/db';
import { getGlobalSettings } from '../settings/crud';
import { listWorkspaces } from '../workspace/crud';
import type { Workspace } from '../workspace/types';
import { getAgentDefinition, getMemberByInstanceId } from './agent-queries';
import { getProvider } from './provider-crud';
import { assemblePresetTeam, SHANHAI_ROSTER, type PresetTeamBinding } from './preset-team';

/** 一次性 flag 键前缀；完整键 = 前缀 + workspaceId */
export const SHANHAI_PRESET_FLAG_PREFIX = 'shanhaiPreset:';
/** flag 置位语义值；落库形状为 JSON 字符串（onboarding.status 同款） */
const FLAG_DONE = 'done';
const FLAG_DONE_VALUE = JSON.stringify(FLAG_DONE);

export function shanhaiPresetFlagKey(workspaceId: string): string {
  return `${SHANHAI_PRESET_FLAG_PREFIX}${workspaceId}`;
}

/** 读一次性 flag；无行 / 畸形值一律按未置处理（重跑安全：编排层同名幂等，收敛后覆盖为合法值） */
export function isShanhaiPresetDone(workspaceId: string): boolean {
  const row = getDb()
    .prepare('SELECT value FROM kv_store WHERE key = ?')
    .get(shanhaiPresetFlagKey(workspaceId)) as { value: string } | undefined;
  if (!row) return false;
  try {
    return JSON.parse(row.value) === FLAG_DONE;
  } catch {
    return false;
  }
}

/** 置一次性 flag；upsert 幂等（畸形旧值一并覆盖） */
function markShanhaiPresetDone(workspaceId: string): void {
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(shanhaiPresetFlagKey(workspaceId), FLAG_DONE_VALUE);
}

/** 绑定来源：provider + model 两元组（编排层 bindings 的载荷部分） */
interface BindingSource {
  modelProviderId: string;
  modelName: string;
}

/**
 * 绑定可用判定：两字段非空且 provider 行仍在。
 * ghost provider 必须在此挡下——若照绑，编排层预检会以「供应商不存在」抛错，
 * 每次启动都失败告警且 flag 永不置位。
 */
function usableBinding(
  providerId: string | null | undefined,
  modelName: string | null | undefined,
): BindingSource | null {
  const modelProviderId = providerId?.trim() ?? '';
  const name = modelName?.trim() ?? '';
  if (!modelProviderId || !name) return null;
  if (getProvider(modelProviderId) === null) return null;
  return { modelProviderId, modelName: name };
}

/** 来源 ①：工作空间默认 agent 成员的 def 绑定 */
function fromWorkspaceDefault(workspace: Workspace): BindingSource | null {
  if (!workspace.defaultAgentInstanceId) return null;
  const member = getMemberByInstanceId(workspace.defaultAgentInstanceId);
  // 成员行缺失 / 跨 ws 脏数据 → 该档不可用（default_agent_instance_id 有 FK，理论不可达）
  if (!member || member.workspaceId !== workspace.id) return null;
  const def = getAgentDefinition(member.agentDefinitionId);
  if (!def) return null;
  return usableBinding(def.modelProviderId, def.modelName);
}

/** 来源 ②：全局默认聊天模型（设置 → 默认模型） */
function fromGlobalDefault(): BindingSource | null {
  const ref = getGlobalSettings().defaultChatModel;
  if (!ref) return null;
  return usableBinding(ref.providerId, ref.modelId);
}

/** 绑定来源回退链：ws 默认 agent → 全局默认聊天模型 → null（本次跳过、不置 flag） */
function resolvePresetBindingSource(workspace: Workspace): BindingSource | null {
  return fromWorkspaceDefault(workspace) ?? fromGlobalDefault();
}

/** 单工作空间的处置结果（汇总的分类键；failed 由调用方的 catch 记） */
type WorkspaceOutcome = 'created' | 'existing' | 'alreadyDone' | 'noBinding';

/** 一次启动预置的汇总（值为工作空间 id；返回给调用方，便于日志与单测断言） */
export interface ShanhaiBootstrapSummary {
  /** 本次新建团队 */
  created: string[];
  /** 同名团队命中——只置 flag */
  existing: string[];
  /** flag 已置、跳过 */
  alreadyDone: string[];
  /** 无模型绑定来源、本次跳过（flag 未置，下次启动重试） */
  noBinding: string[];
  /** 组装 / 置位失败（flag 未置，下次启动重试） */
  failed: string[];
}

function emptySummary(): ShanhaiBootstrapSummary {
  return { created: [], existing: [], alreadyDone: [], noBinding: [], failed: [] };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 单工作空间的预置步骤（flag 检查 → 绑定来源 → 组装 → 置位）。
 * 抛错原样上抛，由调用方按工作空间隔离记 warn。
 */
async function bootstrapWorkspace(workspace: Workspace): Promise<WorkspaceOutcome> {
  const workspaceId = workspace.id;
  if (isShanhaiPresetDone(workspaceId)) return 'alreadyDone';

  const source = resolvePresetBindingSource(workspace);
  if (!source) {
    logger.info('预置团队启动预置：无模型绑定来源，本次跳过（下次启动重试）', {
      name: SHANHAI_ROSTER.name,
      workspaceId,
    });
    return 'noBinding';
  }

  // 全员取同一来源绑定：已启用的 def 由编排层状态表保持既有绑定，不消费这里的值
  const bindings: PresetTeamBinding[] = SHANHAI_ROSTER.memberSlugs.map((slug) => ({ slug, ...source }));
  const result = await assemblePresetTeam(workspaceId, SHANHAI_ROSTER, bindings);
  // 团队已就位（本次创建 / 同名命中）→ 置 flag。置位严格在组装成功之后：组装抛错走 catch、不置位
  markShanhaiPresetDone(workspaceId);
  return result.created ? 'created' : 'existing';
}

/**
 * 启动自动预置入口（index.ts 启动序列调用）。永不上抛：任何失败只记 warn、不置 flag，
 * 下次启动重试；单个工作空间失败不拖累其余工作空间。
 */
export async function ensureShanhaiTeamsBootstrapped(): Promise<ShanhaiBootstrapSummary> {
  const summary = emptySummary();
  let workspaces: Workspace[];
  try {
    workspaces = listWorkspaces();
  } catch (err) {
    logger.warn('预置团队启动预置：工作空间列表读取失败（下次启动重试）', {
      error: errorMessage(err),
    });
    return summary;
  }

  for (const workspace of workspaces) {
    try {
      const outcome = await bootstrapWorkspace(workspace);
      summary[outcome].push(workspace.id);
    } catch (err) {
      // 组装 / 置位任一失败：不置位重试。置位本身失败时团队已在库——重跑经同名命中收敛后补置
      summary.failed.push(workspace.id);
      logger.warn('预置团队启动预置失败（下次启动重试）', {
        name: SHANHAI_ROSTER.name,
        workspaceId: workspace.id,
        error: errorMessage(err),
      });
    }
  }

  if (summary.created.length + summary.existing.length + summary.failed.length > 0) {
    logger.info('预置团队启动预置完成', {
      name: SHANHAI_ROSTER.name,
      created: summary.created.length,
      existing: summary.existing.length,
      alreadyDone: summary.alreadyDone.length,
      noBinding: summary.noBinding.length,
      failed: summary.failed.length,
    });
  }
  return summary;
}
