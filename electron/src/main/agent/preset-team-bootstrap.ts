// electron/src/main/agent/preset-team-bootstrap.ts
//
// 预置团队启动自动预置（spec 2026-11-30-builtin-shanhai-team §7.2，修订 2026-12-01）。
//
// 取舍一句话：不加任何创建入口，团队以预置方式自动就位——renderer 团队面零改动，
// 团队卡片经 listTeams 原生出现。触发面分两类（2026-12-01 用户裁定选 B 后定型；2026-12-25
// 补齐运行期就绪触发），全部共用同一个单工作空间入口 ensureShanhaiTeamForWorkspace：
//   ① 启动序列在 DB / 迁移就绪后（syncBuiltinPresetVersions 旁）调 ensureShanhaiTeamsBootstrapped()，
//      对每个工作空间跑一遍；
//   ② onboarding:applyPlan 落库成功后对**该工作空间**补跑一次、应答前 await 完成（Task 10，
//      新装首会话就位：首启时引导未完成、无绑定来源，①跳过；引导落库把选中的 agent 设为默认
//      后由 ②立即补上；await 而非 fire-and-forget——编排层逐成员 await 会让出事件循环，
//      renderer 应答后立刻 listTeams 不得扑空）；
//   ③ 运行期就绪触发（workspace-created / model-ready / default-agent / preset-enabled）：
//      经 ensureShanhaiTeamWhenReady / ensureShanhaiTeamsForReadyWorkspaces 包装调用。
//      门禁：onboarding pending 时直接跳过（引导步骤也会建空间，不能让预置提前打架）；
//      串行与单飞：模块级全局队列串行执行补位任务 + 同工作空间进行中任务复用；
//      刷新：outcome 为 created（确实建队 / 加成员）后广播 resource:changed。
// 对目标工作空间：
//   1. 一次性 flag（kv_store，键 shanhaiPreset:<wsId>）已置 → 跳过
//   2. 模型绑定来源回退链：工作空间默认 agent 成员的配置模型（成员配置 ?? 定义，经解析链
//      resolveMemberModel——spec 2026-12-15-member-session-model-override §5.3 #4）→
//      全局默认聊天模型（getGlobalSettings().defaultChatModel，「设置 → 默认模型」；与
//      plugin/agent-sync resolveModelBinding 同款判定：provider 行须仍在，否则是悬空引用、
//      不可用）→ 都没有则本次跳过、不置 flag（下次启动重试）
//   3. assemblePresetTeam(ws, SHANHAI_ROSTER, bindings)：团队已存在（同名命中）或创建成功
//      → flag 置位；抛错 → 不置位（下次启动重试）
// 一次性语义：flag 置位后永不再跑——用户删团队 / 改名是他对工作空间的处置，系统不复活、
// 不纠缠。后建工作空间在下次启动经同一步骤就位。
// 不预启动 runtime：本步骤纯 DB 操作、不碰任何 runtime——新成员与用户自建团队的成员同待遇，
// 保持 addMember 的平台标准在线语义（last_running 列默认 1；控制器裁定 2026-12-01）：触发面 ①
// 里同一次启动稍后的 initTaskDrivenRuntime 按「在线」恢复它们，受常驻上限 / 空闲回收约束，不
// 引入特殊成本；触发面 ② 落在启动之后、不经恢复集，新成员与用户中途手建团队的成员同待遇
// ——首条消息派发时由 RouterService.routeUserChat 的自动拉起（runner 缺失 → ensureRunner →
// ensureMemberRuntime）按需拉起。在线标记是可见性语义（@ 提及菜单 / 在线徽标），不是本步骤的
// 运行时承诺。
// 模型绑定：全员取来源绑定（成员 def 已启用者按编排层状态表保持既有绑定）。
//
// 容错（启动不容死、应答不容错）：单工作空间入口与启动入口都永不上抛——工作空间读取 / 列表
// 读失败 / 单个工作空间组装失败都只记 warn、不拖累其余工作空间；index.ts 调用点另有外层
// try/catch 双保险（syncBuiltinPresetVersions 同风格），applyPlan 处理器同样。
// flag 读写先例：onboarding/status.ts——容错读（畸形值按未置处理；重跑经编排层同名幂等
// 收敛后被合法值覆盖）+ 幂等写（upsert）；值形状同为 JSON 字符串。
import { logger } from '../logger';
import { getDb } from '../storage/db';
import { getGlobalSettings } from '../settings/crud';
import { getWorkspace, listWorkspaces } from '../workspace/crud';
import type { Workspace } from '../workspace/types';
import { readOnboardingStatus } from '../onboarding/status';
import { broadcastResourceChanged } from '../resource/changed-emit';
import { getMemberByInstanceId } from './agent-queries';
import { getProvider } from './provider-crud';
import { resolveMemberModel } from './member-model';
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

/**
 * 来源 ①：工作空间默认 agent 成员的配置模型（成员配置 ?? 定义）。
 * 默认成员在本工作空间单独配了模型时取它配置的——团队跟的是这个成员实际在用的模型；
 * 配置不可用（定义没有模型且成员没配 / 指向已删的供应商）时该档不可用，交给回退链。
 */
function fromWorkspaceDefault(workspace: Workspace): BindingSource | null {
  if (!workspace.defaultAgentInstanceId) return null;
  const member = getMemberByInstanceId(workspace.defaultAgentInstanceId);
  // 成员行缺失 / 跨 ws 脏数据 → 该档不可用（default_agent_instance_id 有 FK，理论不可达）
  if (!member || member.workspaceId !== workspace.id) return null;
  const model = resolveMemberModel(member.instanceId);
  if (!model) return null;
  return usableBinding(model.providerId, model.modelName);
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

/**
 * 单工作空间的处置结果（汇总的分类键）
 */
type WorkspaceOutcome = 'created' | 'existing' | 'alreadyDone' | 'noBinding';

/** 运行期就绪触发来源（仅在引导完成 / 跳过之后生效） */
export type ShanhaiReadyTrigger =
  | 'workspace-created'
  | 'model-ready'
  | 'default-agent'
  | 'preset-enabled';

/** 触发来源（只进日志语境，不影响步骤本体） */
export type ShanhaiEnsureTrigger = 'startup' | 'onboarding' | ShanhaiReadyTrigger;

/**
 * 单工作空间入口的处置结果（启动循环按它分类汇总）：
 * - failed：组装 / 置位失败（入口已记 warn、未置 flag，下次启动重试）
 * - null：工作空间已不存在（引导落库后、补跑前被删的竞态）——无事可做、不置位
 */
export type ShanhaiEnsureOutcome = WorkspaceOutcome | 'failed' | null;

/** 触发来源的日志标签（只进日志，便于区分「首启跳过后引导补跑就位」与「启动就位」） */
const TRIGGER_LABEL: Record<ShanhaiEnsureTrigger, string> = {
  startup: '启动预置',
  onboarding: '引导后补跑',
  'workspace-created': '建空间预置',
  'model-ready': '默认模型就绪预置',
  'default-agent': '默认智能体就绪预置',
  'preset-enabled': '预设启用后就位',
};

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
 * 单工作空间的预置步骤本体（flag 检查 → 绑定来源 → 组装 → 置位）。
 * 抛错原样上抛——只被 ensureShanhaiTeamForWorkspace 调用，由它按工作空间隔离记 warn。
 * trigger 只进日志语境（「启动预置」/「引导后补跑」），不影响步骤本体。
 */
async function bootstrapWorkspace(
  workspace: Workspace,
  trigger: ShanhaiEnsureTrigger,
): Promise<WorkspaceOutcome> {
  const workspaceId = workspace.id;
  if (isShanhaiPresetDone(workspaceId)) return 'alreadyDone';

  const source = resolvePresetBindingSource(workspace);
  if (!source) {
    logger.info(`预置团队${TRIGGER_LABEL[trigger]}：无模型绑定来源，本次跳过（下次启动重试）`, {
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
 * 单工作空间预置入口——两个触发面共用的唯一步骤入口（spec §7.2）：
 *   ① 启动序列：ensureShanhaiTeamsBootstrapped 对每个工作空间调它（trigger 'startup'）
 *   ② 引导后置：onboarding:applyPlan 落库成功后对该工作空间调一次（trigger 'onboarding'），
 *      应答前 await 完成——renderer 收到应答时团队已可查
 *   trigger 必填、无默认值：调用方必须自报触发面——漏传即编译红，不让日志语境静默落错面
 *
 * 为什么要有 ②：新装用户首启时引导未完成、无模型绑定来源，启动预置跳过——团队原本要到第二次
 * 启动才就位；引导落库把选中的 agent 设为该工作空间默认（绑定来源①就位）后立即补跑一次，
 * 首会话内即就位。
 *
 * 永不上抛（调用方 ② 在 applyPlan 的应答路径上应答前 await 它）：工作空间读取 / 组装 / 置位
 * 任一失败只记 warn、不置 flag（下次启动重试）并返回 'failed'；工作空间已不存在返回 null。
 * 一次性语义与启动路径同一个 flag——启动时再跑只会命中 alreadyDone，不会重复建队。
 * 返回值供启动循环分类汇总；调用方 ② 忽略即可。
 */
export async function ensureShanhaiTeamForWorkspace(
  workspaceId: string,
  trigger: ShanhaiEnsureTrigger,
): Promise<ShanhaiEnsureOutcome> {
  try {
    const workspace = getWorkspace(workspaceId);
    // 工作空间已不存在（引导落库后、补跑前被删的竞态）：无事可做、不置位、不算失败
    if (!workspace) return null;
    const outcome = await bootstrapWorkspace(workspace, trigger);
    if (outcome === 'created' || outcome === 'existing') {
      logger.info(`预置团队${TRIGGER_LABEL[trigger]}就位`, {
        name: SHANHAI_ROSTER.name,
        workspaceId,
        outcome,
      });
    }
    return outcome;
  } catch (err) {
    // 组装 / 置位任一失败：不置位重试。置位本身失败时团队已在库——重跑经同名命中收敛后补置
    logger.warn(`预置团队${TRIGGER_LABEL[trigger]}失败（下次启动重试）`, {
      name: SHANHAI_ROSTER.name,
      workspaceId,
      error: errorMessage(err),
    });
    return 'failed';
  }
}

/**
 * 启动自动预置入口（index.ts 启动序列调用，触发面 ①）。永不上抛：任何失败只记 warn、
 * 不置 flag，下次启动重试；单个工作空间失败不拖累其余工作空间。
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
    // 单工作空间入口永不上抛（失败已记 warn 并返回 'failed'）；此处 catch 是双保险——
    // 入口若被改坏上抛，仍不得拖累其余工作空间
    let outcome: ShanhaiEnsureOutcome;
    try {
      outcome = await ensureShanhaiTeamForWorkspace(workspace.id, 'startup');
    } catch (err) {
      outcome = 'failed';
      logger.warn('预置团队启动预置失败（下次启动重试）', {
        name: SHANHAI_ROSTER.name,
        workspaceId: workspace.id,
        error: errorMessage(err),
      });
    }
    // null（工作空间在列表读取后被删）不计入任何一类
    if (outcome === 'failed') summary.failed.push(workspace.id);
    else if (outcome !== null) summary[outcome].push(workspace.id);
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

/**
 * 运行期就绪触发的全局串行队列：同一时刻只跑一个补位任务，避免不同工作空间并发写同一批
 * 全局 builtin-* 定义互相覆盖模型绑定。队列链上吞掉拒绝，保证队列不断。
 */
let readyQueue: Promise<void> = Promise.resolve();

/** 同一工作空间的进行中任务（单飞复用）：后来者等待并拿到同一个结果，避免队列里排两次无谓任务 */
const readyInFlight = new Map<string, Promise<ShanhaiEnsureOutcome | null>>();

/** 运行期触发门禁：引导未完成（pending）直接跳过；读取异常只 warn、按不通过处理（永不上抛） */
function isReadyGateOpen(workspaceId: string, trigger: ShanhaiReadyTrigger): boolean {
  try {
    return readOnboardingStatus() !== 'pending';
  } catch (err) {
    logger.warn(`预置团队${TRIGGER_LABEL[trigger]}：引导状态读取失败，本次跳过`, {
      name: SHANHAI_ROSTER.name,
      workspaceId,
      error: errorMessage(err),
    });
    return false;
  }
}

/** 就位（created）后广播 resource:changed 通知界面刷新；广播失败只 warn，不影响处置结果 */
function broadcastCreated(workspaceId: string, trigger: ShanhaiReadyTrigger): void {
  try {
    broadcastResourceChanged();
  } catch (err) {
    logger.warn(`预置团队${TRIGGER_LABEL[trigger]}：资源刷新广播失败`, {
      name: SHANHAI_ROSTER.name,
      workspaceId,
      error: errorMessage(err),
    });
  }
}

/**
 * 运行期就绪触发的单工作空间入口：引导未完成跳过 → 同 ws 单飞 → 全局串行队列 → 补位；
 * outcome 为 created 时广播 resource:changed。永不上抛（任何异常只 warn、返回 null）。
 */
export async function ensureShanhaiTeamWhenReady(
  workspaceId: string,
  trigger: ShanhaiReadyTrigger,
): Promise<ShanhaiEnsureOutcome | null> {
  if (!isReadyGateOpen(workspaceId, trigger)) return null;
  const inFlight = readyInFlight.get(workspaceId);
  if (inFlight) return inFlight;

  const task: Promise<ShanhaiEnsureOutcome | null> = readyQueue.then(
    async (): Promise<ShanhaiEnsureOutcome | null> => {
      try {
        const outcome = await ensureShanhaiTeamForWorkspace(workspaceId, trigger);
        if (outcome === 'created') broadcastCreated(workspaceId, trigger);
        return outcome;
      } catch (err) {
        logger.warn(`预置团队${TRIGGER_LABEL[trigger]}：运行期就绪预置异常`, {
          name: SHANHAI_ROSTER.name,
          workspaceId,
          error: errorMessage(err),
        });
        return null;
      } finally {
        // 仅当映射仍指向本次任务时才清理（防清理掉同 ws 后续任务）
        if (readyInFlight.get(workspaceId) === task) readyInFlight.delete(workspaceId);
      }
    },
  );
  readyInFlight.set(workspaceId, task);
  readyQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/**
 * 运行期就绪触发的全量入口：先过引导门禁，再按 listWorkspaces() 顺序对每个工作空间
 * 逐个就位（经单工作空间入口，复用门禁 / 串行 / 单飞 / 广播）。永不上抛。
 */
export async function ensureShanhaiTeamsForReadyWorkspaces(trigger: ShanhaiReadyTrigger): Promise<void> {
  try {
    if (readOnboardingStatus() === 'pending') return;
  } catch (err) {
    logger.warn(`预置团队${TRIGGER_LABEL[trigger]}：引导状态读取失败，本次跳过`, {
      name: SHANHAI_ROSTER.name,
      error: errorMessage(err),
    });
    return;
  }
  let workspaces: Workspace[];
  try {
    workspaces = listWorkspaces();
  } catch (err) {
    logger.warn(`预置团队${TRIGGER_LABEL[trigger]}：工作空间列表读取失败`, {
      error: errorMessage(err),
    });
    return;
  }
  for (const workspace of workspaces) {
    await ensureShanhaiTeamWhenReady(workspace.id, trigger);
  }
}
