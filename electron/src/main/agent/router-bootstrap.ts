// electron/src/main/agent/router-bootstrap.ts
//
// RouterService lazy 启动器——v2 修复：从启动时单例改为 lazy 单例。
//
// 问题背景：原 initTaskDrivenRuntime 是唯一创建 RouterService 的位置，
// app 启动时若无 runner（用户主动 stop 过所有 agent / 新用户首次启动），
// RouterService 永远 null，sync-manager.ts 的 if(routerService) 整段
// 跳过 → 所有 m.room.message 静默丢弃 → agent 不回复任何消息。
//
// 解决：抽取 ensureRouterService() 幂等 lazy init。第一次 runner 注册时
// （由 ensureTaskDrivenRuntime 末尾调用）启动 RouterService；后续调用 no-op。
//
// 与 runtime-registry / init-runtime 的依赖：
//   - 不直接 import runtime-registry（避免循环）
//   - agentRunners 通过参数传入
//   - 由调用方（ensureTaskDrivenRuntime / initTaskDrivenRuntime）动态 import 本模块
//
// v2.0.1（spec §9 范围裁定）：TaskDispatcher 的 pickup 链路已砍除（留 2.1）。
// RouterService 的三条现役路由（routeUserChat / routeDispatch / routeTaskReply）
// 均直接派发 runner，不经过 dispatcher——本模块不再构造 TaskDispatcher，
// 也不再把 providerBuckets 传入（buckets 只为 dispatcher 的限流检查存在）。

import {
  RouterService,
  setRunnerIdleHandler,
  setAgentStopHandler,
  setTaskUserActionHandler,
} from './router-service';
import { setBridgeRouter } from './internal-event-bridge';
import { setSessionRouter, flushPendingDispatches } from '../im/session-service';
import { setFinalListener } from './stream-relay';
import { onLeaderFinal } from '../im/session-naming';
import { ensureMemberRuntime } from './start-chain';
import { logger } from '../logger';
import type { AgentRunner } from './agent-runner';

/** 模块级单例（lazy 启动后非空） */
let currentRouterService: RouterService | null = null;

/**
 * 幂等 lazy 启动 RouterService。
 *
 * - 已启动（currentRouterService 非 null）→ no-op
 * - 首次调用 → 创建 RouterService（注入 ensureRunner 自动拉起）并完成全套
 *   接线：setBridgeRouter（内部事件桥）、setSessionRouter、setFinalListener、
 *   启动期排队补偿（flushPendingDispatches）、setRunnerIdleHandler（空闲边沿
 *   → onPmIdle）、setAgentStopHandler、setTaskUserActionHandler
 *
 * Task 9 修复：零 runner（runners.size === 0）也创建——router 携带 ensureRunner
 * 自动拉起能力，「用户停掉全部 agent 后重启」的 boot 状态恰恰最需要它在位。
 *
 * v2（P1 Task 5）：RouterService 注入方式改为内部事件桥（setBridgeRouter）——
 * runtime 子进程的 dispatch/task_reply 经 child IPC 直达 routeEvent，
 * 不再绕道 Matrix /sync。sync-manager 的 setRouterService 导出保留
 * （阶段三 Task 12 删除），router-bootstrap 不再调用它。
 *
 * @param runners agentRunners Map 引用（后续新增 runner 自动可见，因 RouterService 持有 Map 引用）
 */
export async function ensureRouterService(
  runners: Map<string, AgentRunner>,
): Promise<void> {
  if (currentRouterService) return;  // 已启动

  // Task 9 接线：ensureRunner = start 链（runner 缺失时自动拉起后派发，spec §4.6）；
  // final 监听 = 接待 agent 首次 final → LLM 异步命名（spec §4.5）
  currentRouterService = new RouterService({ runners, ensureRunner: ensureMemberRuntime });
  currentRouterService.start();
  setBridgeRouter(currentRouterService);
  setSessionRouter(currentRouterService);
  // 启动期排队补偿（2026-11-13 P0 补强）：RouterService 就绪意味着「用户消息
  // 终于能派发」——把预热池 boot 窗口内入队的消息按序补派发（占位气泡随之消失）。
  // 不 await：boot 路径不能被消息派发阻塞；失败在 flush 内部逐条 warn。
  void flushPendingDispatches().catch((err: unknown) => {
    logger.warn('启动期消息补派发异常', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  setFinalListener(onLeaderFinal);
  // v2.9 事件驱动 dispatch：runner 空闲边沿 → 队长空闲处理（onPmIdle：leader
  // 门 → 预算耗尽挂起 → 未确认回执空闲重投 → 人工答复排队项叫起（R-P6/R-P9，
  // 2026-12-10）→ 正常收尾的闭合判定；C21 改准——旧「PM 空闲快照 + 未消费回执
  // 落行」的补投机器已随投递队列退役，forcedExit / finishReason 自此承载挂起与
  // 闭合判定，不再有落行补投）
  setRunnerIdleHandler((assignmentId, forcedExit, roundStartedAt, sessionId, finishReason) =>
    currentRouterService?.onPmIdle(
      // AL-R22：sessionId = 结束回合的 executionSessionId——空闲边沿按会话生效
      sessionId,
      assignmentId,
      forcedExit,
      roundStartedAt,
      finishReason,
    ),
  );
  // 停止 agent runtime → 该子 agent 名下在途链以真实原因落终态 + 投递回执
  //（2026-11-04 事故 A 面——防 sweepDead 把停止误判成心跳超时死亡；
  // AL-R21：触发源沿线透传，系统触发的重启如实归因；
  // D9：作用域过滤参数（null=基础 / teamId=该团队）原样透传；undefined（成员级）
  // 不转发第三参——成员级调用形状与改动前逐字节一致）
  setAgentStopHandler((instanceId, trigger, teamFilter) => {
    if (teamFilter === undefined) {
      currentRouterService?.settleChainsOnAgentStop(instanceId, trigger);
    } else {
      currentRouterService?.settleChainsOnAgentStop(instanceId, trigger, teamFilter);
    }
  });
  // 任务级用户取消/暂停 → 该任务名下在途链以真实原因落终态 + 投递回执
  //（W4 残留缺口——同构防 sweepDead 把任务级中断误判成心跳超时死亡）
  setTaskUserActionHandler((taskId, action) =>
    currentRouterService?.settleChainForTaskUserAction(taskId, action),
  );
  logger.info('RouterService lazy 启动', { runnerCount: runners.size });
}

/**
 * 读取当前 RouterService 单例（三级中断 IPC 等消费方 invoke 时刻解析用，
 * spec 2026-10-13 §7.2——IPC 注册先于 router lazy 启动，不能在注册时绑定）。
 * lazy 启动前 / destroy 后返回 null——调用方自行降级（无 router = 无在途流/链）。
 */
export function getRouterService(): RouterService | null {
  return currentRouterService;
}

/**
 * 销毁 RouterService（before-quit 时调用）。
 * 反向清理：setBridgeRouter(null) + 释放模块引用。
 * 已 null 时 no-op。
 */
export function destroyRouterService(): void {
  if (!currentRouterService) return;
  setBridgeRouter(null);
  setSessionRouter(null);
  setFinalListener(null);
  setRunnerIdleHandler(null);
  setAgentStopHandler(null);
  setTaskUserActionHandler(null);
  currentRouterService.stop();
  currentRouterService = null;
  logger.info('RouterService 已销毁');
}

/** 测试用：重置模块状态（清 currentRouterService，不调 bridge） */
export function __resetRouterServiceForTest(): void {
  currentRouterService = null;
}
