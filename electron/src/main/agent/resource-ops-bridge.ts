// electron/src/main/agent/resource-ops-bridge.ts
//
// resource-ops 桥（spec §6；确认门 spec 2026-11-12 §5.6/§7/§10；技能包安装通道 spec
// 2026-12-22 §6.4）。子进程侧 requestResourceOp 复刻 mcp-bridge 全部教训（id 配对 + per-op
// 超时 + process.send 方法调用式绑定铁律）；主进程侧 handleResourceOpMessage 供
// runtime-spawner 的子进程 message 路由调用——确认门在 executor 之前，
// 子进程对 required 档 op 无任何绕过路径。installSkill 另有一段「卡前阶段」：先下载扫描、
// 再弹确认卡（只对这个 op 生效，其余 op 的路径不变）。
import { randomUUID } from 'node:crypto';
import {
  executeResourceOp,
  prepareInstallSkill,
  RESOURCE_OP_NAMES,
  confirmTierForOp,
  buildConfirmPayload,
  validateCapabilityRefs,
  dropInstallPrep,
  stashInstallPrep,
  type InstallPrep,
  type OpContext,
  type ResourceOpDeps,
} from './resource-ops';
import { requestAgentOpConfirm } from './agent-op-confirm';
import { broadcastRuntimeChanged, broadcastSessionListChanged } from '../im/session-service';
import { broadcastResourceChanged } from '../resource/changed-emit';

const RESOURCE_OP_TIMEOUT_MS = 30_000;
/** 需确认 op 的子进程等待预算：主进程侧 CONFIRM_WAIT_MS（10min）+ 30s 余量 */
const CONFIRM_OP_WAIT_MS = 10 * 60_000 + 30_000;
/** installSkill 的子进程等待预算（技能包安装通道设计 2026-12-22 §6.4「等待预算」）：卡前下载
 *  10 分钟（主进程侧 fetchSkillArchive 的总上限，保证先于预算返回）+ 确认 10 分钟 + 安装
 *  5 分钟 + 30 秒余量——比其它确认档 op 多出下载与安装两段 */
export const INSTALL_OP_WAIT_MS = (10 + 10 + 5) * 60_000 + 30_000;

/** per-op 子进程等待预算（spec §7.2）：确认档 op 等用户裁决（10min30s），
 *  普通 op 维持 30s。档位判定与主进程确认门同源（confirmTierForOp 单源）；
 *  installSkill 单独一份（含卡前下载与安装） */
export function confirmWaitBudgetMs(op: string, args?: Record<string, unknown>): number {
  if (op === 'installSkill') return INSTALL_OP_WAIT_MS;
  return confirmTierForOp(op, args ?? {}) === 'required' ? CONFIRM_OP_WAIT_MS : RESOURCE_OP_TIMEOUT_MS;
}

/** 子进程侧：请求主进程执行一个 resource op。
 *  sessionId（可选）= 发起本次 op 的回合所在会话（spec 2026-12-15-member-session-model-override
 *  §5.3 #12）：只有 describeAgent 带（ResourceTools.execute 收窄到这一个 op），主进程据此让它报
 *  该成员在**本会话**的实际模型。它只当读取 session_model_overrides 的查找键，不是归属凭据——
 *  归属（workspaceId / callerInstanceId / background）仍一律取主进程的 spawn 闭包态。
 *  不带时消息形状与此前逐字相同。 */
export function requestResourceOp(
  op: string,
  args: Record<string, unknown>,
  sessionId?: string,
): Promise<unknown> {
  // 铁律：process.send 必须以方法调用形式调用（this=undefined 会炸——§8.4 教训）
  const send = (process as { send?: (m: unknown) => void }).send?.bind(process);
  if (typeof send !== 'function') {
    return Promise.reject(new Error('资源创建不可用：子进程未建立 IPC 通道'));
  }
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const budgetMs = confirmWaitBudgetMs(op, args);
    const timer = setTimeout(() => {
      process.off('message', handler);
      reject(new Error(`resource op ${op} 超时（${budgetMs / 1000}s）`));
    }, budgetMs);
    timer.unref?.();
    const handler = (msg: unknown): void => {
      const m = msg as { type?: string; id?: string; result?: unknown; error?: unknown };
      if (m?.type !== 'resource-op' || m.id !== id) return;
      process.off('message', handler);
      clearTimeout(timer);
      if (m.error !== undefined) reject(new Error(String(m.error)));
      else resolve(m.result ?? null);
    };
    process.on('message', handler);
    send({
      type: 'resource-op',
      id,
      op,
      args,
      ...(typeof sessionId === 'string' && sessionId ? { sessionId } : {}),
    });
  });
}

/** 确认通道 child 键单源派生：请求侧（runtime-spawner）与 exit 清理侧
 *  （runtime-registry onExit）必须经本函数取同键，禁止各自拼装 */
export function childKeyFor(assignmentId: string, child: { pid?: number }): string {
  return `${assignmentId}:${child.pid ?? 'no-pid'}`;
}

/** 影响成员/团队可见性的 op——成功后额外广播既有 agent:runtimeChanged（MainLayout
 *  已监听）。§6.2 矩阵：updateCapabilities / updateProfile 改能力面与档案，
 *  成员编辑视图须刷新 */
export const MEMBER_AFFECTING_OPS = ['createAgent', 'addMember', 'createTeam', 'updateCapabilities', 'updateProfile'] as const;

/** memberAffecting 查询（广播矩阵 §6.2 单一入口） */
export function memberAffecting(op: string): boolean {
  return (MEMBER_AFFECTING_OPS as readonly string[]).includes(op);
}

/** 只读 op——成功后不触发任何刷新广播（list / listModels 高频且无状态变更；技能还
 *  强制「创建前先盘点」，无差别广播会让 renderer 三 store 每次白重拉；
 *  describeAgent 同为只读盘点入口，spec §6.2 零广播） */
const READ_ONLY_OPS: ReadonlySet<string> = new Set(['list', 'listModels', 'describeAgent']);

type OpExecutor = (
  op: string,
  args: unknown,
  workspaceId: string,
  deps: ResourceOpDeps | undefined,
  ctx: OpContext | undefined,
) => Promise<unknown>;

/** 主进程侧 op 上下文（spec 2026-11-12 §6/§7.3）——spawner 闭包注入：
 *  - background：后台链判定（fail-closed 依据），取主进程闭包态不取消息体
 *  - callerInstanceId：触发成员自身（restart=auto 自改检测）
 *  - childKey：确认通道 child 键（child 退出清理用，childKeyFor 单源派生；
 *    缺席时退化为不可清理键——10min 超时仍兜底收敛 */
export interface BridgeOpContext {
  background: boolean;
  callerInstanceId?: string;
  childKey?: string;
}

/** 卡前钩子（只对 installSkill 生效）：取归档 + 扫描 + 撞名校验 + 暂存，回确认卡的依据
 *  （InstallPrep）。抛错 → 桥原样回子进程、不弹卡。测试注入；缺省 = 生产钩子 prepareInstallSkill */
export type PreConfirm = (args: Record<string, unknown>, workspaceId: string) => Promise<unknown>;

/** 在途安装请求所在的子进程（键 = childKey）：同一子进程同时只允许一个，第二个直接回错 */
const installInFlight = new Set<string>();

/** installSkill 暂存键（暂存表的键约定：`${childKey}:${请求 id}`） */
function installStashKey(childKey: string, requestId: string): string {
  return `${childKey}:${requestId}`;
}

/**
 * 卡前结果的形状闸：不是一份完整的 InstallPrep 就当「没有」——桥按「确认载荷构建失败」
 * fail-closed（不暂存、不弹卡、不执行）。生产钩子的返回值是有类型的，这道闸只为注入的
 * 钩子兜底：半截对象若进了建卡，抛出的是 TypeError 而不是一条回给子进程的错误。
 * 查的是建卡与安装会读到的字段——过得了这道闸，后面就不会因形状再抛。
 */
function asInstallPrep(raw: unknown): InstallPrep | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const slugListOf = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
  const shaped =
    typeof r['source'] === 'string' &&
    typeof r['label'] === 'string' &&
    (r['origin'] === 'repo' || r['origin'] === 'zip') &&
    typeof r['archivePath'] === 'string' &&
    Array.isArray(r['plans']) &&
    r['plans'].every((p) => typeof (p as { slug?: unknown } | null)?.slug === 'string') &&
    slugListOf(r['overwrite']) &&
    slugListOf(r['unchanged']);
  return shaped ? (raw as InstallPrep) : null;
}

/**
 * 主进程侧消息分支：消费 type='resource-op' 的子进程消息。
 * workspaceId 取自 per-child spawn 上下文（调用方闭包）——消息内 workspaceId 一律忽略。
 * 确认门（spec §7）：required 档 op 先经 requestAgentOpConfirm 裁决——后台链
 * fail-closed 不弹卡直接拒；拒绝/超时回错误不执行。返回是否消费（false = 交还
 * 其它分支）。可注入 executor 供测试。
 *
 * 消息体里的 sessionId（可选，spec 2026-12-15-member-session-model-override §5.3 #12）=
 * 发起本次 op 的回合所在会话，并入传给 executor 的 ctx：只有它是字符串时才动 ctx
 * （不带时 ctx 原样透传——旧消息形状与不带的调用零变化）。它只是读取会话临时模型的
 * 查找键；归属三件套（background / callerInstanceId / childKey）仍全部取自调用方闭包。
 *
 * 卡前阶段（技能包安装通道设计 2026-12-22 §6.4，只对 installSkill 生效；其余 op 走下面的
 * 分支，路径不变）：同一子进程同时只允许一个在途的安装请求（设计 §8「同一子进程串行」
 * ——第二个直接回错，不进卡前阶段、不下载）；请求落定后的出口只有这里的一个 finally：
 * 解除在途标记，并把卡前阶段暂存的归档丢掉——同意且执行完（含执行抛错）、拒绝、确认超时、
 * 子进程退出（经 resolvePendingByChildExit 按拒绝收敛）、载荷构建失败，全部从这里过。
 * preConfirm 可注入供测试（缺省 = 生产钩子 prepareInstallSkill）。
 */
export async function handleResourceOpMessage(
  msg: unknown,
  workspaceId: string,
  childSend: (m: unknown) => void,
  executor: OpExecutor = executeResourceOp,
  ctx?: BridgeOpContext,
  preConfirm: PreConfirm = prepareInstallSkill,
): Promise<boolean> {
  const peek = msg as { type?: unknown; id?: unknown; op?: unknown };
  if (peek?.type !== 'resource-op' || typeof peek.id !== 'string' || peek.op !== 'installSkill') {
    return dispatchResourceOp(msg, workspaceId, childSend, executor, ctx, preConfirm);
  }
  const childKey = ctx?.childKey ?? 'no-child-key';
  if (installInFlight.has(childKey)) {
    childSend({
      type: 'resource-op', id: peek.id,
      // 在途的请求可能还在卡前下载 / 扫描（未弹卡），也可能在等确认或在执行——说「在进行」
      error: '已有一个安装请求在进行，请等它结束后再试',
    });
    return true;
  }
  installInFlight.add(childKey);
  try {
    return await dispatchResourceOp(msg, workspaceId, childSend, executor, ctx, preConfirm);
  } finally {
    installInFlight.delete(childKey);
    dropInstallPrep(installStashKey(childKey, peek.id));
  }
}

/** handleResourceOpMessage 的消息分支本体（白名单 → 判档 → 确认门 → executor） */
async function dispatchResourceOp(
  msg: unknown,
  workspaceId: string,
  childSend: (m: unknown) => void,
  executor: OpExecutor,
  ctx: BridgeOpContext | undefined,
  preConfirm: PreConfirm,
): Promise<boolean> {
  const m = msg as { type?: string; id?: unknown; op?: unknown; args?: unknown; sessionId?: unknown };
  if (m?.type !== 'resource-op' || typeof m.id !== 'string') return false;
  const op = typeof m.op === 'string' ? m.op : '';
  if (!(RESOURCE_OP_NAMES as readonly string[]).includes(op)) {
    childSend({ type: 'resource-op', id: m.id, error: `未知 resource op: ${op}` });
    return true;
  }
  const args = (m.args ?? {}) as Record<string, unknown>;
  const sessionId = typeof m.sessionId === 'string' && m.sessionId ? m.sessionId : undefined;
  // 展开调用方的 ctx（保留 childKey 等本桥自己的字段），只补 sessionId；background 缺省归 false
  const opCtx: OpContext | undefined =
    sessionId === undefined ? ctx : { ...ctx, background: ctx?.background === true, sessionId };
  // installSkill 的卡前结果（确认卡的依据；用户同意后随 ctx 交给 executor）。其余 op 恒为 undefined
  let installPrep: InstallPrep | undefined;
  if (confirmTierForOp(op, args) === 'required') {
    if (ctx?.background) {
      childSend({
        type: 'resource-op', id: m.id,
        error: '后台任务链中没有确认人在场。能力变更请在工作空间会话中直接提出，由你本人确认。',
      });
      return true;
    }
    // ref 校验前置（F3）：updateCapabilities 是唯一携带可校验引用的确认档 op——
    // 幽灵 ref 直接回错不弹卡（用户不为注定失败的变更做裁决）；op 内保留同一
    // 校验纵深防御（validateCapabilityRefs 单一真相源）
    if (op === 'updateCapabilities') {
      try {
        await validateCapabilityRefs(args['add'], args['remove'], workspaceId);
      } catch (err) {
        childSend({ type: 'resource-op', id: m.id, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
    }
    if (op === 'installSkill') {
      // 卡前阶段：先下载扫描再弹卡（上面两道闸——判档、后台链——都排在下载之前）。钩子抛错
      //（白名单外 / 路径不存在 / 下载失败 / 包里没有技能 / 撞名……）原样回子进程：不弹卡、不执行
      let raw: unknown;
      try {
        raw = await preConfirm(args, workspaceId);
      } catch (err) {
        childSend({ type: 'resource-op', id: m.id, error: err instanceof Error ? err.message : String(err) });
        return true;
      }
      const prep = asInstallPrep(raw);
      if (prep !== null) {
        installPrep = prep;
        stashInstallPrep(installStashKey(ctx?.childKey ?? 'no-child-key', m.id), prep);
      }
    }
    const payload = buildConfirmPayload(op, args, workspaceId, installPrep);
    if (!payload) {
      // 档位与载荷构建不一致（不可达防御）/ installSkill 没有可列的卡前结果：fail-closed 拒绝而非放行
      childSend({ type: 'resource-op', id: m.id, error: `确认载荷构建失败: ${op}` });
      return true;
    }
    try {
      const outcome = await requestAgentOpConfirm(payload, ctx?.childKey ?? 'no-child-key');
      if (!outcome.allowed) {
        childSend({
          type: 'resource-op', id: m.id,
          error: `用户拒绝了本次变更${outcome.reason ? `：${outcome.reason}` : ''}`,
        });
        return true;
      }
    } catch (err) {
      // 确认通道异常（理论路径）：按拒绝收敛回子进程，杜绝 unhandledRejection
      childSend({
        type: 'resource-op', id: m.id,
        error: `确认通道异常，已拒绝：${err instanceof Error ? err.message : String(err)}`,
      });
      return true;
    }
  }
  // installSkill：卡前暂存随 ctx 交给 executor（OpContext.installPrep，op 读它落盘）；其余 op 的
  // ctx 原对象透传不变
  const execCtx: OpContext | undefined =
    installPrep === undefined ? opCtx : { ...opCtx, background: opCtx?.background === true, installPrep };
  try {
    // 测试注入点不得来自不可信输入：deps 恒 undefined（仅测试注入），ctx 透传
    const result = await executor(op, args, workspaceId, undefined, execCtx);
    notifyResourceOpSucceeded(op);
    childSend({ type: 'resource-op', id: m.id, result: result ?? null });
  } catch (err) {
    // 收敛任意 throwable 为文本（裸 string rejection 会误判成功——mcp 桥 throwableText 同款）
    childSend({ type: 'resource-op', id: m.id, error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}

/** op 成功后的刷新广播：只读 op（list / listModels / describeAgent）不广播；
 *  写 op 恒发 resource:changed，member 类叠加 agent:runtimeChanged；
 *  updateProfile 另叠加 session:listChanged——成员档案变了（update_profile 的 model 落成员配置，
 *  名称等定义级字段也会改会话成员清单上的显示名），激活会话里会话头部的模型芯片与成员面板读的
 *  就是这份清单，让界面重拉（验收缺陷修复波，2026-12-18；与 agent:setMemberModel /
 *  agent:updateDefinition / 删供应商清临时行是同一条通道，渲染层既有的处理器） */
export function notifyResourceOpSucceeded(op: string): void {
  if (READ_ONLY_OPS.has(op)) return;
  broadcastResourceChanged();
  if (memberAffecting(op)) {
    broadcastRuntimeChanged();
  }
  if (op === 'updateProfile') broadcastSessionListChanged();
}
