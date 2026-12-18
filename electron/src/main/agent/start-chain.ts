// electron/src/main/agent/start-chain.ts
//
// agent start 链共享入口（v25 Task 9，spec §4.6「目标成员离线时自动拉起」）。
// 把 ipc.handlers 的 agent:start 内联链（成员行 → def 校验 → apiKey 解析 →
// buildSpawnOpts → startAgentRuntime）抽为按 instanceId 可调用的函数，
// 供接待路由在 runner 缺失时自动拉起后派发（RouterServiceOpts.ensureRunner）。
//
// 与 agent:start handler 的差异：入参只有 instanceId（成员行自查 DB）；
// 校验失败（成员/def/provider/workspace 缺失）照常 throw，由调用方
// （RouterService.routeUserChat）catch 后 warn 放弃派发——消息发送链不中断。
//
// 2026-12-02 池内换芯设计 §3.2：AGENT_CONFIG 重算链已迁出为叶子模块
// member-runtime-opts.ts（T6）——ensureMemberRuntime（首次拉起）与
// runtime-registry.doReconfigureScope（配置变更池内重配置）静态 import 同一条
// 链，不复制；本模块不再承载重算函数，registry 也不再经由本模块取它。

import { agentRunners, startAgentRuntime } from './runtime-registry';
import { baseScope, runtimeKey, type RuntimeScope } from './runtime-scope';
import { buildMemberRuntimeOpts, type MemberRuntimeOptsContext } from './member-runtime-opts';
import { logger } from '../logger';

/**
 * 确保指定成员的 runtime 就绪（幂等：runner 已在 Map 时 no-op）。
 * 幂等守卫按运行键判定（runtimeKey(scope)：基础作用域键 = instanceId 本身，
 * 团队作用域键 = `${instanceId}@${teamId}`——团队作用域不误判基础作用域已就绪）。
 * 装配链与 agent:start handler 一致（buildMemberRuntimeOpts 共享链），
 * startAgentRuntime 内部会写 last_running=1（registerTaskDrivenRuntime），
 * 与用户手动 start 的运行态语义完全一致。
 *
 * opts.sessionId（可选，2026-12-17 验收缺陷修复波）：这次拉起所在的会话——原样交给重算链，
 * 未配置模型的成员据此按该会话的临时模型拉起（冷启动出路，spec 2026-12-15 附录 C R-P14）。
 * 不带时重算链的行为与此前逐字相同（未配置照旧抛错）。
 */
export async function ensureMemberRuntime(
  instanceId: string,
  scope: RuntimeScope = baseScope(instanceId),
  opts: MemberRuntimeOptsContext = {},
): Promise<void> {
  if (scope.instanceId !== instanceId) throw new Error('作用域与成员不一致');
  if (agentRunners.has(runtimeKey(scope))) return;

  await startAgentRuntime(await buildMemberRuntimeOpts(instanceId, scope.teamId, opts), scope);
  logger.info('接待路由自动拉起 agent runtime 完成', { instanceId });
}
