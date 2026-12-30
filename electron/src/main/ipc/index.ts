// electron/src/main/ipc/index.ts
import { BrowserWindow } from 'electron';
import { logger } from '../logger';
import { registerSystemHandlers } from './system.handlers';
import { registerWorkspaceHandlers } from '../workspace/ipc.handlers';
import { registerFileHandlers } from '../files/ipc.handlers';
// FileIo 主进程单例 boot（spec 2026-11-11 §5.8）：默认内容通道同步 + will-quit 回收
import { initFileIo } from '../files/file-io';
// fileIo:* IPC（spec 2026-11-11 §5.6 设置面板数据面）：getState / probe 两通道
import { registerFileIoHandlers } from '../files/file-io/ipc.handlers';
import { registerAssetHandlers } from '../files/asset-ipc';
import { registerAssetReadHandlers } from '../files/asset-read-ipc';
import { registerAgentHandlers } from '../agent/ipc.handlers';
// 三级中断三通道（spec 2026-10-13 §7.2 + P2 停止切片 §8 收敛）：RouterService 级联 + registry 在途查询
import { registerInterruptIpc } from '../agent/interrupt-ipc';
import { getRouterService } from '../agent/router-bootstrap';
// P2-D Task D1：listInFlight 数据面（registry 在途链 → 视图 + 子 agent 名解析）
import { listInFlightViews } from '../agent/inflight-view';
import { registerSessionIpcHandlers, setRemoteSessionHooks } from '../im/session.ipc.handlers';
import { setRemoteNodeNameProvider } from '../im/remote-session-summary';
import { isRemoteBoundSession } from '../storage/sessions/remote-bindings';
// 会话分组/置顶七通道（spec 2026-10-22 §7）：sessionGroup CRUD +
// session:setPinned / session:moveToGroup（后者与分组校验同址）
import { registerSessionGroupIpcHandlers } from '../im/session-group.ipc.handlers';
import { registerMcpHandlers } from '../mcp/ipc.handlers';
import { registerAllocationHandlers } from '../workspace/ipc.handlers';
import { registerAuditHandlers } from '../audit/ipc.handlers';
import { registerProviderHandlers } from '../agent/provider-ipc';
// OAuth 模块（spec 2026-11-10）：连接管理九通道 + 授权/列表两推送
import { registerOAuthHandlers } from '../oauth/ipc.handlers';
import { registerSettingsIpc } from '../settings/ipc.handlers';
import { registerSandboxIpc } from '../sandbox/ipc.handlers';
// 打开外部应用申请答复通道（2026-12-24 设计 §5.5）：open-external:reply
import { registerOpenExternalIpc } from '../sandbox/open-external';
import { registerPermissionIpc } from '../sandbox/permissions/service';
import { registerMemoryIpc } from '../memory/ipc.handlers';
import { registerJournalIpc } from '../journal/ipc.handlers';
import { registerResourceHandlers } from '../resource/ipc.handlers';
// 会话内能力管理——扩权确认通道（spec §7）：agent-op-confirm:reply 裁决回传
import { registerAgentOpConfirmHandlers } from '../agent/agent-op-confirm';
import { registerPluginHandlers } from '../plugin/ipc.handlers';
import { registerTaskHandlers } from '../task/ipc.handlers';
// 任务生命周期 v2（Task 16）：human 命名空间 + 推送 sink + sweeper 定时器装配
import { registerHumanIpc } from '../task/human.ipc.handlers';
import { registerTaskGroupHandlers } from '../task/groups.ipc.handlers';
import { registerDialogHandlers } from './dialog.handlers';
import { registerWindowIpc } from '../window-ipc';
// M0 节点互联（spec 2026-10-23）：hub 连接管理四通道 + 两推送
import { registerHubIpc } from '../hub/ipc.handlers';
// P2 S6 跨节点路由端口装配：hub 请求面注入 task 域（镜像代答 / 远端验收通知）
// ——hub/index 与 task/ipc.handlers 双向零 import（setMirrorAnswerForwarder 等
// setter 注入，setSessionRouter / setRemoteInterveneSink 同款纪律）。
// A3/F3：presence 快照同款注入（human.ipc.handlers 原 hub/index 顶层 import 清除）
// 远端会话步 3（设计 2026-12-30 §5.2）：hubGetStatus / hubListMirrorRegistry 是
// session:createRemote 生产端口的 hub 层能力——端口模块不 import hub/index
import {
  hubGetPresenceNodes,
  hubGetStatus,
  hubListMirrorRegistry,
  hubRequest,
  remoteSessionEngine,
} from '../hub/index';
import { createRemoteSession } from '../hub/remote-session-open';
import { createRemoteSessionOpenPorts } from '../hub/remote-session-open-ports';
// 工作空间删除后的 hub 组解绑（设计 2026-12-19-workspace-delete-teardown §5.2 ③-2）：组客户端
// 在此装配注入 workspace/ipc.handlers——与 hub/ipc.handlers 同款工厂形态，workspace/ 不 import hub/index
import { createGroupClient } from '../hub/groups';
import { TASK_RPC } from '../hub/protocol';
import { TASK_CONTINUE_WIRE } from '../hub/delegation-wire';
import { SESSION_RPC, type InterventionAnswerWire, type SessionAnswerReq, type SessionAnswerRes } from '../hub/session-wire';
import { setMirrorAnswerForwarder, setPresenceNodesProvider, setSessionAnswerForwarder } from '../task/human.ipc.handlers';
import type { HumanAnswerInput } from '../task/human-answer-shared';
import { setRemoteTerminalForwarder, setSteerForwarder, setContinueForwarder } from '../task/ipc.handlers';
// 新装引导（spec 2026-10-10）：status / 方案生成 / 方案应用 / 完成标记
import { registerOnboardingHandlers } from '../onboarding/ipc.handlers';
import type { WorkspaceIpcOpts } from '../workspace/ipc.handlers';

// 组管理客户端（绑定 hubRequest；纯函数集，无状态）——只供工作空间删除链路解绑 hub 组
const hubGroups = createGroupClient((method, payload, timeoutMs) => hubRequest(method, payload, timeoutMs));

/**
 * HumanAnswerInput → InterventionAnswerWire 收敛映射（协议 1.16 的 answer 段单源）
 * ——任务键 task.answer 与会话键 session.answer 两条转发器共用：
 *   - decision：'deny' | 'reject' → 'deny'，其余已定义值 → 'approve'（既有行为）；
 *   - reason 非空并入 text（换行拼接——既有行为）；
 *   - scope（代答粒度，仅 tool_gate 有意义，设计 §6.3）：只在四个字面量内才带，
 *     'bogus' 等异形值丢键不报错——hub 与子节点两道解析白名单同口径；缺省不带键。
 * 导出面仅测试（forwarder 工厂在 registerIpcHandlers 内装配，无法直调）。
 */
export function toInterventionAnswer(answer: HumanAnswerInput): InterventionAnswerWire {
  const decision =
    answer.decision === 'deny' || answer.decision === 'reject'
      ? 'deny'
      : answer.decision !== undefined
        ? 'approve'
        : undefined;
  const text =
    answer.reason !== undefined && answer.reason !== ''
      ? [answer.text, answer.reason].filter((s) => s !== undefined && s !== '').join('\n')
      : answer.text;
  const scope =
    answer.scope === 'once' ||
    answer.scope === 'session' ||
    answer.scope === 'workspace' ||
    answer.scope === 'forever'
      ? answer.scope
      : undefined;
  return {
    ...(decision !== undefined ? { decision } : {}),
    ...(text !== undefined && text !== '' ? { text } : {}),
    ...(answer.selected !== undefined ? { selected: answer.selected } : {}),
    ...(answer.completed !== undefined ? { completed: answer.completed } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

/**
 * 注册全部 IPC handlers（app ready 后调用一次）。
 * opts 透传 workspace:* 的跨子系统回调（v2.7 T10 workspace:switch → 浏览器子系统；
 * 工作空间删除的浏览器收口），hub 组解绑回调在这里装配后一并注入；停流回调（RouterService.stopAll）
 * 在这里装配一份，注入两处——解散会话（session:*）与删除工作空间（workspace:*，逐会话停流），
 * im/ 与 workspace/ 都不直连 router-bootstrap。
 */
export function registerIpcHandlers(opts: WorkspaceIpcOpts = {}): void {
  logger.info('Registering IPC handlers');
  registerSystemHandlers();
  // 解散会话 / 删除工作空间前停活跃流与在途链（设计 2026-12-19-workspace-delete-teardown §5.4 /
  // 附录 C2、终审修复 D2）：停流回调在这里装配，注入两处——im/ 与 workspace/ 都不依赖
  // agent/router-bootstrap。同样注册先于 RouterService lazy 启动，invoke 时刻经 getRouterService
  // 解析单例（未启动 = 无在途流 / 链）
  const stopSessionStreams = (sessionId: string): void => {
    getRouterService()?.stopAll(sessionId);
  };
  registerWorkspaceHandlers({ ...opts, unbindHubGroup: (groupId) => hubGroups.unbind(groupId), stopSessionStreams });
  registerFileHandlers();
  initFileIo();
  registerFileIoHandlers();
  // 2026-09-26 多模态：asset:saveImage（粘贴/拖入降采样图片内容寻址落盘，spec §5）
  registerAssetHandlers();
  // 2026-09-26 多模态：asset:readDataUrl（气泡缩略图读图，spec §10；与 saveImage 同址接线）
  registerAssetReadHandlers();
  registerAgentHandlers();
  // 三级中断三通道（spec 2026-10-13 §7.2 + P2 停止切片 §8 收敛）：注册先于
  // RouterService lazy 启动（main/index.ts 中 initTaskDrivenRuntime 在
  // registerIpcHandlers 之后），故 stopAll / cancelChain 于 invoke 时刻经
  // getRouterService 解析单例——未启动 = 无在途流/链，幂等空结果（与
  // abortStreamBySessionId 未注入 resolver 返回 false 同语义）。listInFlight
  // 走 inflight-view 真实现（P2-D Task D1）：registry 在途链 + 主进程解析
  // 子 agent 展示名（成员已删/DB 异常降级 null）。回合级 agent:abortTurn
  // 与周期中止 cycle:end 已随 P2 停止切片退役（急停收敛 session:stopAll）。
  registerInterruptIpc({
    stopAll: (sessionId) =>
      getRouterService()?.stopAll(sessionId) ?? { stoppedStreams: 0, cancelledChains: 0 },
    cancelChain: (arg) => getRouterService()?.cancelChain(arg) ?? { status: 'not_found' },
    listInFlight: listInFlightViews,
    // 远端会话急停：绑定会话走 session.stop，不碰本机 RouterService（裁定：依赖注入、不 import im/）
    remoteStop: (sessionId) => remoteSessionEngine().stop(sessionId),
    isRemoteSession: isRemoteBoundSession,
  });
  // 解散会话用同一个停流回调（注入见上方 registerWorkspaceHandlers 处的注释）
  // 远端会话步 3（设计 2026-12-30 §5.2）：session:createRemote 的生产端口在这里装配——
  // hub 层能力（状态 / hubRequest / 镜像登记）闭包传入，端口模块不 import hub/index；
  // 端口全是无状态函数引用，构造一次复用，复核 → 翻译 → session.open → 落库的顺序
  // 在 createRemoteSession 单点
  const remoteOpenPorts = createRemoteSessionOpenPorts({
    status: () => hubGetStatus(),
    // hub/index 的 hubRequest 与端口签名同形（<T>(method, payload, timeoutMs?) => Promise<T>）
    // ——直接传函数引用，泛型 T 原样透传
    hubRequest,
    mirrorRegistry: (workspaceName) => hubListMirrorRegistry(workspaceName),
  });
  registerSessionIpcHandlers({
    stopSessionStreams,
    createRemote: (input) => createRemoteSession(input, remoteOpenPorts),
  });
  // 会话分组/置顶七通道（spec 2026-10-22 §7）
  registerSessionGroupIpcHandlers();
  registerMcpHandlers();
  registerAllocationHandlers();
  registerAuditHandlers();
  registerProviderHandlers();
  registerOAuthHandlers();
  registerSettingsIpc();
  registerSandboxIpc();
  registerPermissionIpc();
  registerOpenExternalIpc();
  registerMemoryIpc();
  // v2.5：变更账本通道（journal/ipc.handlers.ts）——list / revert / scan / 组合回滚
  registerJournalIpc();
  registerResourceHandlers();
  // 扩权确认通道（spec §7）：reply 裁决回传单一通道
  registerAgentOpConfirmHandlers();
  // 插件系统 P1（spec 2026-10-15）：installZip / installDevDir / setEnabled / uninstall
  registerPluginHandlers();
  registerTaskHandlers();
  // 任务生命周期 v2（Task 16）：human:list/answer/attention + human:changed /
  // task:runChanged 推送 + boot 孤儿回收 + 60s 超时 sweeper（内部幂等）
  registerHumanIpc();
  // 看板重构 Task 7：taskGroup 命名空间（组 CRUD + 归档级联 + abort 补偿）
  registerTaskGroupHandlers();
  registerDialogHandlers();
  // 新装引导（spec 2026-10-10）
  registerOnboardingHandlers();
  // M0 节点互联（spec 2026-10-23）：hub 连接管理四通道 + 两推送
  registerHubIpc();
  // P2 S6：跨节点代答 / 远端验收通知转发器接线（hubRequest 错误语义单点——
  // 未连接人话 / hub 原文 / 超时）。task.answer 顶层 decision 为协议旧兼容
  // 必填（interventionId 在场时 hub 只消费 answer 段）；HumanAnswerInput 的
  // accept/reject 决策与 reason 字段按协议 InterventionAnswer 收敛映射。
  // 远端会话步 2（设计 §6.3）：两条转发器的 answer 段共用 toInterventionAnswer
  // 单源（scope 粒度只在四个字面量内才带）。
  setMirrorAnswerForwarder(async ({ delegationId, remoteId, answer }) => {
    const interventionAnswer = toInterventionAnswer(answer);
    return (
      await hubRequest<{ disposition: 'granted' | 'denied' | 'stale' | 'answered' }>(
        TASK_RPC.answer,
        {
          taskId: delegationId,
          decision: interventionAnswer.decision ?? 'approve',
          interventionId: remoteId,
          answer: interventionAnswer,
        },
        undefined,
      )
    ).disposition;
  });
  // 远端会话步 2：会话键镜像行代答转发（session.answer，hub first-wins 落账后给
  // 执行节点发 session.interventionAnswered；应答 delivered=false = 执行节点离线，
  // 行仍落 answered、子节点重连后补答——不作为错误）。scope 粒度经
  // toInterventionAnswer 与任务键同源透传。
  setSessionAnswerForwarder(async ({ groupId, targetNodeId, remoteSessionRef, remoteId, answer }) => {
    const res = await hubRequest<SessionAnswerRes>(
      SESSION_RPC.answer,
      {
        groupId,
        targetNodeId,
        sessionId: remoteSessionRef,
        interventionId: remoteId,
        answer: toInterventionAnswer(answer),
      } satisfies SessionAnswerReq,
      undefined,
    );
    return res.disposition;
  });
  // A3/F3：presence 快照注入（originNodeName 名解析数据源——hub 域单点）
  setPresenceNodesProvider(hubGetPresenceNodes);
  // 远端会话 · 步 1 任务 6：会话摘要 remote 投影的节点名 provider（im/ 不 import hub/index）
  setRemoteNodeNameProvider(
    (nodeId) => hubGetPresenceNodes().find((n) => n.nodeId === nodeId)?.nodeName ?? null,
  );
  // 远端会话 · 步 1 任务 9：会话 IPC 的远端分支绑到引擎（im/ 不 import hub/index）
  // 步 3（设计 §5.4）：stop 挂到引擎的 session.stop——删除 direct 会话的「尽力 stop」用
  setRemoteSessionHooks({
    prepare: (sessionId) => remoteSessionEngine().prepare(sessionId),
    send: (sessionId, body) => remoteSessionEngine().send(sessionId, body),
    setViewed: (sessionId, viewed) => remoteSessionEngine().onViewed(sessionId, viewed),
    stop: (sessionId) => remoteSessionEngine().stop(sessionId),
  });
  setRemoteTerminalForwarder(async ({ delegationId, outcome, reason }) => {
    await hubRequest(
      outcome === 'accepted' ? TASK_RPC.accept : TASK_RPC.reject,
      outcome === 'accepted' ? { taskId: delegationId } : { taskId: delegationId, reason },
      undefined,
    );
  });
  // P3 S3：发起方补充指令转发接线（hubRequest 错误语义单点——未连接人话 / hub
  // 原文 / 超时；node_offline 映射在 task:steer handler，RpcRemoteError.code 经
  // rejection 原样到达）。协议 1.12（TASK_STEER_REQUIRED_MINOR）以下 hub 由
  // unsupported_method 人话拒——可读降级，无需本地预检
  setSteerForwarder(async ({ delegationId, message }) => {
    await hubRequest(TASK_RPC.steer, { taskId: delegationId, message }, undefined);
  });
  // 1.14.0 验收继续转发（DEC-16 远端先行）：hub 错误码经 RpcRemoteError.code
  // 原样到达，humanizeContinueError 在 handler 映射人话
  setContinueForwarder(async ({ delegationId, requirement }) => {
    await hubRequest(TASK_CONTINUE_WIRE, { taskId: delegationId, requirement }, undefined);
  });
  // 窗口控制（自绘 titlebar）——注册先于窗口创建，getWin 每次调用时懒查首个窗口
  registerWindowIpc(() => BrowserWindow.getAllWindows()[0] ?? null);
}
