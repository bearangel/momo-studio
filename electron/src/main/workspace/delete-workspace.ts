// electron/src/main/workspace/delete-workspace.ts
//
// 删除工作空间的三段编排：先停 → 再删 → 后收尾（设计
// docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.2 三段 / §5.8 失败语义）。
//
// 为什么要有它：`workspace/crud.ts` 的 `deleteWorkspace` 只是纯数据库的一段（单事务、按依赖顺序
// 拆掉归属该空间的每一行）。删之前不停，在跑的智能体会继续往没有外键的表里写、消息缓冲区会被
// 迟到的事件堵死；删之后不清，成员的密钥覆盖、hub 登记、磁盘快照目录、保留的后台服务都留在库外。
//
// 三段与各自的失败语义（设计 §5.8）：
//   ① 先停——运行时停不住 → **中止**（不进②；此时还没打墓碑、没进删行事务，工作空间的归属行都在。
//      多成员顺序停止时，排在前面、已经停住的成员保持停止态——中止不是「恢复到删除前」，
//      只是「不再往下删」，用户可以重新启动它（设计附录 C8 ②）；没停住的智能体会继续在被删的
//      空间里跑工具，比删不掉更糟）；其余步骤（停流 / 挂起清理 / MCP / 浏览器 / 排空）各自
//      warn 留痕、继续
//   ② 再删——单事务整体回滚，工作空间原样保留，抛中文错误；不丢弃缓冲事件、不进入 ③
//   ③ 后收尾——每一步独立 try/catch：各自 warn，不回滚、不阻塞
//
// 依赖方向：只被 `workspace/ipc.handlers.ts` 引入，没有任何模块反向 import 本文件（不落进
// `src/main` 既有的值导入环）。浏览器与 hub 经 `deps` 注入——hub 解绑不在这里 import `hub/index`
// 的组客户端，由 `ipc/index.ts` 装配时注入（「hub/index 与各 ipc.handlers 双向零 import」的既有
// 纪律）；浏览器句柄由 `main/index.ts` 注入；逐会话停流同样是注入的回调（解散会话同款，
// `RouterService.stopAll` 经 `ipc/index.ts` 装配）。
// 不在这里碰沙箱授权：会话级与工作空间级两把授权键都在拆除事务里（`storage/workspace-teardown`）。
import { getDb } from '../storage/db';
import { logger } from '../logger';
import { deleteWorkspace, getWorkspace } from './crud';
import { listWorkspaceMessageIds } from '../storage/workspace-teardown';
import { getMemberByInstanceId, listMembers } from '../agent/agent-queries';
import { isAgentRunning } from '../agent/runtime-status';
import { stopAgentRuntime } from '../agent/runtime-registry';
import { clearPendingCycleInject, clearPendingHumanAnswers } from '../agent/router-service';
import { stopAllMcpForWorkspace } from '../mcp/host-manager';
import {
  dropPendingEventsForMessages,
  flushEventBuffer,
  markSessionsDeleted,
} from '../agent/stream-relay';
import { deleteSecret } from '../storage/keychain';
import { removeJournalRoot } from '../journal/store';
import { killKeptProcessesForWorkspace } from '../sandbox/process-registry';

/**
 * 运行时停不住 → 删除中止（设计 §5.2 ①-1 / 附录 B · R2「停不住就不删」）。
 * 文案点名智能体并说明工作空间未删除；`instanceId` 是停不住的那个成员。
 */
export class WorkspaceStopFailedError extends Error {
  /** 停不住的成员实例 id */
  readonly instanceId: string;

  constructor(instanceId: string, agentName: string, options?: { cause?: unknown }) {
    super(`无法停止智能体「${agentName}」的运行，工作空间未删除`, options);
    this.name = 'WorkspaceStopFailedError';
    this.instanceId = instanceId;
  }
}

/** 编排的注入依赖（装配处：`ipc/index.ts` 注入 hub 解绑、`main/index.ts` 注入浏览器收口） */
export interface DeleteWorkspaceDeps {
  /**
   * 「先停」一段的浏览器收口（设计 §5.2 ①-4）：被删的是活跃空间则放行等待中的 agent 工具调用并
   * 销毁视图；丢弃它的标签页 stash；尽力清它的分区数据。同步回调；抛错只 warn、继续。
   */
  onWorkspaceDeleted?: (workspaceId: string) => void;
  /**
   * 「后收尾」一段的 hub 组解绑（设计 §5.2 ③-2）：本地绑定行已随拆除事务删掉，这里让 hub 侧
   * 不再认为该组绑着这个空间。fire-and-forget——删除主流程不等网络；失败只 warn。
   */
  unbindHubGroup?: (groupId: string) => Promise<unknown>;
  /**
   * 「先停」一段的逐会话停流（设计 §5.2 ①-2，与解散会话同款）：停掉该会话的活跃流与在途链
   * （`RouterService.stopAll`，由 `ipc/index.ts` 装配注入——这里不 import `agent/router-bootstrap`）。
   * 不停的话，在跑的流与周期看门狗会在删行之后往已删会话里写孤儿行（汇总行等不经流中继的直写）。
   * 同步回调；每个会话各自 try/catch，抛错只 warn、继续（设计 §5.8 ①）。
   */
  stopSessionStreams?: (sessionId: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 「先停」里失败只留痕的同步步骤：抛错 warn、继续（设计 §5.8） */
function tryStep(workspaceId: string, what: string, step: () => void): void {
  try {
    step();
  } catch (err) {
    logger.warn(`删除工作空间：${what}失败（不阻塞删除）`, {
      workspaceId,
      error: errorMessage(err),
    });
  }
}

/** 同 `tryStep`，给会 await 的步骤（MCP 连接停止） */
async function tryStepAsync(
  workspaceId: string,
  what: string,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (err) {
    logger.warn(`删除工作空间：${what}失败（不阻塞删除）`, {
      workspaceId,
      error: errorMessage(err),
    });
  }
}

/**
 * ② 再删：删行之前读出该空间的消息 id，然后单事务删行。
 * 抛错（读或删）一律包成 `删除工作空间失败：<原因>` 往外抛——此时一行未删、工作空间原样保留，
 * 调用方不进入后收尾、也不丢弃任何缓冲事件（设计 §5.8）。
 * 返回读出来的消息 id，供事务提交之后丢弃缓冲区里的残留事件。
 */
function deleteWorkspaceRows(workspaceId: string): string[] {
  try {
    const messageIds = listWorkspaceMessageIds(workspaceId);
    deleteWorkspace(workspaceId);
    return messageIds;
  } catch (err) {
    throw new Error(`删除工作空间失败：${errorMessage(err)}`, { cause: err });
  }
}

/**
 * 删除一个工作空间：先停运行时与连接，再在一个事务里删掉归属它的全部数据库行，最后清掉库外残留。
 *
 * - 工作空间不存在：幂等成功——没有可停、可删、可收尾的东西，任何停止入口与后收尾都不调。
 * - ① 任一在跑的成员停不住：抛 `WorkspaceStopFailedError`，工作空间原样保留。
 * - ② 删行失败：抛 `删除工作空间失败：<原因>`，整体回滚。
 * - ③ 的失败只 warn（钥匙串 / hub / 快照目录 / 保留的后台服务都是尽力而为）。
 *
 * 停不掉的智能体比删不掉更糟，所以「先停」里只有运行时停止是硬失败；其余步骤失败只留痕——
 * 迟到的流事件另有两层常驻防护（流中继的会话墓碑 + 缓冲区落盘遇外键失败时剪掉已删消息的事件）。
 */
export async function deleteWorkspaceFully(
  workspaceId: string,
  deps: DeleteWorkspaceDeps = {},
): Promise<void> {
  if (getWorkspace(workspaceId) === null) {
    logger.info('工作空间不存在，删除按幂等成功处理', { workspaceId });
    return;
  }

  // 读（事务之前）：这几样删完行就查不到了——会话行在第 8 步删、成员行随工作空间行级联、
  // 绑定行在第 12 步删。全部同步读，读完才进第一个 await
  const db = getDb();
  const sessionIds = (
    db.prepare('SELECT id FROM sessions WHERE workspace_id = ?').all(workspaceId) as Array<{ id: string }>
  ).map((row) => row.id);
  const keyOverrideInstanceIds = (
    db
      .prepare('SELECT instance_id FROM workspace_agent_members WHERE workspace_id = ? AND api_key_override = 1')
      .all(workspaceId) as Array<{ instance_id: string }>
  ).map((row) => row.instance_id);
  const hubGroupIds = (
    db
      .prepare('SELECT group_id FROM hub_group_bindings WHERE workspace_id = ?')
      .all(workspaceId) as Array<{ group_id: string }>
  ).map((row) => row.group_id);
  const runningMembers = listMembers(workspaceId).filter((member) => isAgentRunning(member.instanceId));

  // ── ① 先停 ───────────────────────────────────────────────────────────────
  // 1. 在跑的成员逐个停：在途链落定回执、名下在跑任务暂停、销毁全部作用域。停不住 → 中止
  for (const member of runningMembers) {
    try {
      await stopAgentRuntime(
        { kind: 'member', instanceId: member.instanceId },
        { by: 'user', cause: '删除工作空间' },
      );
    } catch (err) {
      throw new WorkspaceStopFailedError(
        member.instanceId,
        getMemberByInstanceId(member.instanceId)?.agentName ?? member.instanceId,
        { cause: err },
      );
    }
  }
  // 2. 逐会话停活跃流与在途链（解散会话同款，回调经装配注入）：每个会话各自兜底，停不住只 warn。
  //    不停的话，删行之后在跑的流与周期看门狗会往已删会话里写孤儿行
  const stopSessionStreams = deps.stopSessionStreams;
  if (stopSessionStreams !== undefined) {
    for (const sessionId of sessionIds) {
      tryStep(workspaceId, `停止会话 ${sessionId} 的活跃流`, () => stopSessionStreams(sessionId));
    }
  }
  // 3. 会话级挂起态（解散会话同款）
  for (const sessionId of sessionIds) {
    tryStep(workspaceId, `清理会话 ${sessionId} 挂起的周期注入`, () => clearPendingCycleInject(sessionId));
    tryStep(workspaceId, `清理会话 ${sessionId} 挂起的人工答复`, () => clearPendingHumanAnswers(sessionId));
  }
  // 4. MCP 连接（MCP 进程不是数据库写入方，失败不阻塞）
  await tryStepAsync(workspaceId, '停止 MCP 连接', () => stopAllMcpForWorkspace(workspaceId));
  // 5. 浏览器：放行驻留等待、销毁视图、丢 stash、尽力清分区数据
  const onWorkspaceDeleted = deps.onWorkspaceDeleted;
  if (onWorkspaceDeleted !== undefined) {
    tryStep(workspaceId, '浏览器收口', () => onWorkspaceDeleted(workspaceId));
  }
  // 6. 打墓碑：此后迟到的流事件在流中继入口被丢弃
  markSessionsDeleted(sessionIds);
  // 7. 排空：让已停的流的事件随消息一起被删，少走一遍缓冲自愈（整理步骤，失败不阻塞）
  let flushed = true;
  try {
    flushed = flushEventBuffer();
  } catch (err) {
    logger.warn('删除工作空间：事件缓冲区排空失败（不阻塞删除）', {
      workspaceId,
      error: errorMessage(err),
    });
  }
  if (!flushed) {
    logger.warn('删除工作空间：事件缓冲区排空未完成（保留的待重试项由删除后的丢弃与缓冲自愈兜底）', {
      workspaceId,
    });
  }

  // ── ② 再删 ───────────────────────────────────────────────────────────────
  const messageIds = deleteWorkspaceRows(workspaceId);
  // 事务提交之后才丢弃：兜住打墓碑之前已在 pending 里的残留（删除失败时不会走到这里）
  tryStep(workspaceId, '丢弃缓冲区里已删消息的残留事件', () => {
    dropPendingEventsForMessages(messageIds);
  });

  // ── ③ 后收尾（每一步独立 try/catch：各自 warn，不回滚、不阻塞）────────────
  // 1. 钥匙串：有密钥覆盖的成员逐个删（按删行之前读出的清单）
  let keychainDeleted = 0;
  for (const instanceId of keyOverrideInstanceIds) {
    try {
      await deleteSecret(`agent.${instanceId}.api_key_override`);
      keychainDeleted += 1;
    } catch (err) {
      logger.warn('删除工作空间：清理成员密钥覆盖失败（孤儿密钥无引用风险，不阻塞删除）', {
        workspaceId,
        instanceId,
        error: errorMessage(err),
      });
    }
  }
  // 2. hub 解绑：fire-and-forget，删除主流程不等网络。同步抛与异步拒绝都只 warn
  let hubUnbinds = 0;
  const unbindHubGroup = deps.unbindHubGroup;
  if (unbindHubGroup !== undefined) {
    const warnUnbind = (groupId: string, err: unknown): void => {
      logger.warn('删除工作空间：hub 组解绑失败（本地绑定行已删，hub 侧残留可在组面板再解一次）', {
        workspaceId,
        groupId,
        error: errorMessage(err),
      });
    };
    for (const groupId of hubGroupIds) {
      try {
        void unbindHubGroup(groupId).catch((err: unknown) => warnUnbind(groupId, err));
        hubUnbinds += 1;
      } catch (err) {
        warnUnbind(groupId, err);
      }
    }
  }
  // 3. 变更日志快照目录
  let journalRemoved = false;
  try {
    journalRemoved = removeJournalRoot(workspaceId);
  } catch (err) {
    logger.warn('删除工作空间：变更日志快照目录删除失败（不阻塞删除）', {
      workspaceId,
      error: errorMessage(err),
    });
  }
  // 4. 保留的后台服务：放在事务之后——删除失败时不动它们
  let keptKilled = 0;
  let keptErrors: string[] = [];
  try {
    const result = await killKeptProcessesForWorkspace(workspaceId);
    keptKilled = result.killed;
    keptErrors = result.errors;
  } catch (err) {
    logger.warn('删除工作空间：结束保留的后台服务失败（不阻塞删除）', {
      workspaceId,
      error: errorMessage(err),
    });
  }
  if (keptErrors.length > 0) {
    logger.warn('删除工作空间：部分保留的后台服务没能结束', { workspaceId, errors: keptErrors });
  }

  logger.info('工作空间删除完成（三段编排）', {
    workspaceId,
    stoppedMembers: runningMembers.length,
    sessions: sessionIds.length,
    keychainDeleted,
    hubUnbinds,
    journalRemoved,
    keptKilled,
    keptErrors: keptErrors.length,
  });
}
