// electron/src/main/agent/member-runtime-opts.ts
//
// AGENT_CONFIG 重算链（2026-12-02 池内换芯设计 §3.2）：成员行 → def → 成员配置模型压上去
// （applyMemberModel）→ workspace → resolveApiKey → buildSpawnOpts 的校验链（零 DB 写）。
// 首次拉起（start-chain.ensureMemberRuntime）与配置变更池内重配置
//（runtime-registry.doReconfigureScope）共用同一条链，不复制。
//
// 模型取成员生效模型（spec 2026-12-15-member-session-model-override §5.3 #1）：成员在本工作
// 空间自己配了模型时，定义的模型三字段换成成员配置的——定义没有模型、成员配了也算配上
//（下面的校验看的是有效定义）。没配时 applyMemberModel 原样返回同一个 def 对象，这一支
// 与改造前逐字相同。密钥按实际使用的供应商解析（§5.4）。
//
// 未配置成员的冷启动出路（同设计附录 C R-P14）：成员配置与定义都没有模型时，调用方带了
// sessionId 且该会话对它有临时模型 → 按临时模型装配（运行时的底座模型就是它；之后每一轮
// 照常按 task-config.model 下发）。只有会话临时这一层提供这条出路，且会话 id 必须由拉起点
// 显式透传——开机初始化不带会话，照旧抛「未配置」；重配置（doReconfigureScope）也不带会话，
// 常规重算抛「未配置」时由它以现有底座的模型为钉住的模型再算一次（见下一段与
// runtime-registry.ts）。其余情形逐字保持原句：没带会话 / 该会话没有临时行 / 解析链读库抛错
//（warn 留痕后按「没有」处理）。
//
// 钉住的模型（keepModel，评审 Minor 8 / 裁定 46，R-P14 ⑥）：池内重配置专用的第二个兜底。常规
// 重算只认「成员配置 ?? 定义」——成员配置与定义此刻都没有模型的池必抛「未配置」，此后所有池内
// 重配置都到不了它——技能、MCP、钩子、成员能力，不只是模型。走到这里的有两种池：靠会话临时
// 模型拉起的（成员配置与定义一直没有模型），和建模时成员 / 定义**曾有**模型、之后三层里都没有
// 模型了的（定点复审 Minor ②）。后一种的入口按界面上走不走得到排：成员配置恢复跟随而定义也
// 没有模型（成员编辑弹窗的「恢复跟随定义」）、marketplace 重装把定义模型置 null（同 id 的
// saveAgentDefinition upsert）；清空定义的模型不是界面路径（智能体配置弹窗要求非空、
// updateAgentDefinition 的入参类型不收 null）。doReconfigureScope 在常规重算抛「未配置」且该
// 作用域已有带供应商的配置时，以现有底座的模型为钉住的模型再算一次：其余配置按当前状态重算，
// 模型沿用底座的。两种池都一样安全（回合起点照旧轮级显带模型或失败关闭）；唯一差别在后一种
// 池——钉住的有效定义不带思维配置，底座原本带着定义 / 成员配置的思维配置，钉住后回落到模型级，
// 只在解析链抛错、不带 model 派发（R-P5）时可观测。
// 同样只在成员配置与定义都没有模型时才用；sessionId 与 keepModel 同时给时会话临时优先（会话
// 临时是用户此刻为这个会话挑的模型，钉住只是兜底）、该会话没有临时行才落到 keepModel。带
// keepModel 时走同一条校验链（密钥按钉住的供应商解析、供应商校验照旧）。底座模型仍然只是兜底：
// 轮级显带模型或失败关闭的保证在回合起点（AgentRunner.resolveTurnModelOverride），不在这里。
//
// 叶子纪律（T6 迁出）：本模块不得 import runtime-registry / start-chain / router-***——注册表侧
// 经静态 import 本模块取重算链（迁出前是「调用期动态 import start-chain」，迁移同时删除该
// 动态边与「物化次序」纪律）。静态依赖七个：storage/db、workspace/crud、agent-queries、
// member-model、spawn-helpers、logger、model-not-configured-error——后两个是 2026-12-18 验收
// 缺陷修复波加的（logger 本就在前五个的静态闭包里；错误类是零依赖叶子）。前五个依赖的静态
// 闭包（只算静态边，不含仅类型的 import 与动态 import）不触及注册表 / start-chain / router-*
// ——member-model 是解析链叶子，2026-12-16 加入时 depwalk 复核（242 文件 CLEAN，与加入前只差
// 它自己），静态 import 不引入新模块环。

import { getDb } from '../storage/db';
import { getWorkspace } from '../workspace/crud';
import { logger } from '../logger';
import { getAgentDefinition } from './agent-queries';
import { applyMemberModel, readMemberModelOverride, resolveTurnModel } from './member-model';
import { ModelNotConfiguredError } from './model-not-configured-error';
import { resolveApiKey, buildSpawnOpts } from './spawn-helpers';
import type { AgentDefinition, MemberModelRef } from './types';
import type { AgentRuntimeOpts } from './runtime-config';

interface MemberRow {
  workspace_id: string;
  agent_definition_id: string;
  agent_user_id: string;
}

/**
 * 重算链的可选上下文。两个兜底都只在成员配置与定义都没有模型时才用；缺省 = 都不带，行为与
 * 此前逐字相同。
 */
export interface MemberRuntimeOptsContext {
  /** 这次拉起所在的会话：未配置模型的成员据此按该会话的临时模型拉起（冷启动出路，拉起点透传） */
  sessionId?: string;
  /**
   * 池内重配置专用的「钉住的模型」= 该作用域现有底座的供应商与模型名（doReconfigureScope 传）。
   * 只带供应商与模型名：思维配置跟随模型级——靠会话临时模型拉起的底座本来就是这个口径（会话临时行
   * 的 thinking_json 恒为 NULL）；成员 / 定义曾有模型的池，钉住后底座的思维配置回落到模型级（只在
   * 解析链抛错、不带 model 派发〔R-P5〕时可观测）。opts 上留存的也是已解析的请求形态、还原不成配置
   */
  keepModel?: Pick<MemberModelRef, 'providerId' | 'modelName'>;
}

/**
 * 未配置成员的冷启动出路：按会话的临时模型给出「有效定义」；不适用返回 null。
 *   - 带了会话 id 才查（调用方没有会话上下文时无从查起）
 *   - 只认解析链报出的**会话临时**这一层（source === 'session'）——走到这里时成员配置与定义
 *     两层都是空的，解析链若报出这两层，只能是供应商 id 为空串的脏数据，不拿来装配
 *   - 解析链读库抛错：warn 留痕后按「没有临时模型」处理（不让读库故障把「未配置」包装成
 *     别的错误——这里的结论不因降级而改变）。日志不带密钥
 */
function sessionModelDefOf(
  def: AgentDefinition,
  instanceId: string,
  sessionId: string | undefined,
): AgentDefinition | null {
  if (sessionId === undefined) return null;
  let sessionModel: ReturnType<typeof resolveTurnModel>;
  try {
    sessionModel = resolveTurnModel(sessionId, instanceId);
  } catch (err) {
    logger.warn('读取会话临时模型失败，未配置成员按「没有临时模型」处理', {
      instanceId,
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  if (sessionModel === null || sessionModel.source !== 'session') return null;
  logger.info('成员未配置模型，按会话临时模型拉起运行时', { instanceId, sessionId });
  return applyMemberModel(def, sessionModel);
}

/** 成员行 → def → 成员配置模型压上去 → workspace → resolveApiKey → buildSpawnOpts 的
 *  校验链（零 DB 写）。def / provider / workspace 缺失照常 throw，由调用方
 *  （ensureMemberRuntime → RouterService / doReconfigureScope → warn）各自处置。 */
export async function buildMemberRuntimeOpts(
  instanceId: string,
  teamId: string | null,
  opts: MemberRuntimeOptsContext = {},
): Promise<AgentRuntimeOpts> {
  const row = getDb()
    .prepare(
      'SELECT workspace_id, agent_definition_id, agent_user_id FROM workspace_agent_members WHERE instance_id = ?',
    )
    .get(instanceId) as MemberRow | undefined;
  if (!row) throw new Error(`未找到 agent 成员: ${instanceId}`);

  const def = getAgentDefinition(row.agent_definition_id);
  if (!def) throw new Error(`未找到 agent 定义: ${row.agent_definition_id}`);
  let effectiveDef = applyMemberModel(def, readMemberModelOverride(instanceId));
  if (!effectiveDef.modelProviderId) {
    // 两个兜底（见模块头注），会话临时优先：成员配置与定义都没有模型时，先看本会话有没有给它
    // 临时模型（冷启动出路），没有再看有没有钉住的模型（池内重配置）
    const bySession = sessionModelDefOf(def, instanceId, opts.sessionId);
    if (bySession !== null) effectiveDef = bySession;
    else if (opts.keepModel !== undefined) {
      effectiveDef = applyMemberModel(def, { ...opts.keepModel, thinkingJson: null });
    }
  }
  if (!effectiveDef.modelProviderId) {
    throw new ModelNotConfiguredError(
      `agent 定义「${effectiveDef.name}」未配置 modelProviderId，请到 Agent 库配置`,
    );
  }

  const workspace = getWorkspace(row.workspace_id);
  if (!workspace) throw new Error(`未找到 workspace: ${row.workspace_id}`);

  // 密钥按实际使用的供应商解析（spec 2026-12-15 §5.4）：成员配置换到别的供应商时，
  // 为原供应商录的覆盖密钥不生效
  const llmApiKey = await resolveApiKey(instanceId, effectiveDef.modelProviderId);
  return buildSpawnOpts({
    instanceId,
    agentUserId: row.agent_user_id,
    workspaceId: row.workspace_id,
    workspaceDir: workspace.directoryPath,
    def: effectiveDef,
    llmApiKey,
    teamId,
  });
}
