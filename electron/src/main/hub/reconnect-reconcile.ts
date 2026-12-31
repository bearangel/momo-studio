// electron/src/main/hub/reconnect-reconcile.ts
//
// 任务生命周期 v2 P2 S7：断线重连对账幂等收敛（spec 2026-11-13 §8.6——
// S3/S4/S5 事件消费的断连窗口补偿；onEvent 只在 online 后触发，错过的
// interventionAnswered / intervention / submitted 无事件补偿，重连拉取兜底）。
//
//   ── worker 侧（阶段一）──
//   task.interventions {}（缺省=本节点相关全部）→ status='answered' 的记录
//   经 handleInterventionAnswered（S3 同一函数）应用答复——interventionId 即
//   本地 human_requests.id（S2 桥单点生成约定），幂等由行状态守卫（已非
//   pending 静默丢弃）。发起方角色的记录在本地无同 id 行，天然落空。
//
//   ── worker 侧（阶段 1.5：终态对账）──
//   hub 不重放事件——断线期发起方 accept/reject 错过即无事件补偿：accepted-miss
//   → worker 行永滞 submitted；rejected-miss → 跨节点死锁（hub 已 run_no+1 等
//   resubmit，本地 run 仍占活动位且 executor 不放行）。本地 submitted 承接行 ×
//   单次 task.list 全量账本（客户端过滤 targetNodeId，listInterruptedDelegations
//   同款模式）按委派 id 对行：
//   - hub done → handleTaskAccepted（S4 同一函数）补收 accepted-miss
//   - hub running 且 runNo 超前本地活动 run → handleTaskRejected（S4 同一函数，
//     理由降级文案——协议 TaskRecord 不携带 reason）补收 rejected-miss
//   - hub submitted 且 runNo==本地 / hub 无该记录 → no-op（在途正常 / 账本权威 warn）
//
//   ── 发起方侧 ──
//   逐本机非终态 'out' 行调 task.interventions {taskId}（投影不带委派 id——
//   本地行枚举补上下文）：
//   - pending 且无镜像行 → handleTaskInterventionMirror（S5 同一函数）补
//     镜像 + 里程碑，幂等键 UNIQUE(origin_node_id, remote_id)
//   - answered 且本地镜像行 pending → tryAnswer 收敛行状态（**不注入不
//     唤醒**——唤醒发生在 worker 侧；发起方只更新行状态供面板收敛）
//
//   ── submitted 漏事件补收 ──
//   task.list {status:'submitted'} → 逐条 handleTaskSubmittedMirror（S5 同一
//   函数）：run 懒建 + 行态直写 + acceptance 镜像行（remote_id=
//   `${delegationId}#${runNo}` 幂等键）；镜像行已存在即整单跳过。
//
//   ── 会话键镜像对账（阶段四，远端会话步 2，设计 §6.4）──
//   自身版本预检先于枚举（session.interventions 是协议 1.16 的方法——自身过旧时整个
//   阶段四跳过，D6 不变量「自身协议过旧时 session.* 一个都不发」）。此后按
//   session_remote_bindings（两种 origin）逐绑定行调 session.interventions
//   {groupId, sessionId}：hub 仍 pending 的干预 → handleSessionInterventionMirror
//   补镜像（UNIQUE(origin_node_id, remote_id) 幂等）；本地 pending 镜像行不在
//   hub 清单 → markExpired（对端已答 / 已超时——清单只回 pending）。gone /
//   remoteSessionId null / nodeId null 的绑定行不请求（filter 三条件同口径）；
//   单绑定失败只 debug 跳过、不清算本地行。
//
// 全程失败容忍：任一 RPC 失败 logger.warn 继续，绝不向上抛（装配点
// hub/index onStateChange(online) fire-and-forget——与 handleOnline 并列，
// 对账故障不得阻塞重连主链）。
//
// A2（F4 RPC 放大收敛）：①镜像 workstation 解析结果按 nodeId 轮内缓存
// （per-pass 作用域——不得跨轮复用，陈旧 workstation 会污染镜像行 remote 段）；
// ②阶段 2 的 per-row task.interventions 拉取按 delegationId 分组合并单次
// （同 delegation 多行形态免逐行重复 RPC，失败同样按 delegation 记忆跳过同行）。
import { logger } from '../logger';
import type { HubClient } from './client';
import { TASK_RPC, protocolSupports, PROTOCOL_VERSION, type InterventionRecord, type TaskRecord } from './protocol';
import { SESSION_INTERVENTIONS_REQUIRED_MINOR, SESSION_RPC } from './session-wire';
import { getDb } from '../storage/db';
import { getTask } from '../storage/tasks/repo';
import { getActiveRun } from '../storage/tasks/runs-repo';
import { isTerminal } from '../storage/tasks/state-machine';
import {
  findRemoteMirrorRequest,
  listPendingBySession,
  markExpired,
  tryAnswer,
} from '../storage/tasks/human-requests-repo';
import { listRemoteBindings } from '../storage/sessions/remote-bindings';
import { emitHumanChanged } from '../task/lifecycle-runs';
import { handleSessionInterventionMirror } from './session-intervention-mirror';
import {
  handleInterventionAnswered,
  handleTaskAccepted,
  handleTaskInterventionMirror,
  handleTaskRejected,
  handleTaskSubmittedMirror,
  outRowWorkerNodeId,
  type OriginMirrorPorts,
  type WorkerTerminalConsumePorts,
} from './remote-intervene-bridge';

/** 对账依赖（唯一 mock 面：hub client；DB 面生产直连真实库——S3-S5 同款纪律） */
export interface ReconnectReconcileDeps {
  client: HubClient;
  /** S4 worker 终态消费端口（阶段 1.5 复用 handleTaskAccepted/Rejected——与 hub/index onEvent 事件面同源装配） */
  consumePorts: WorkerTerminalConsumePorts;
  /** A2：发起方镜像 workstation 解析端口（hub/index 装配 mirrorWorkstationOf；
   *  轮内经 nodeId 缓存包装。缺席（测试直调）→ 镜像行不带 remote 段，既有形状） */
  mirrorPorts?: OriginMirrorPorts;
}

/** 打回补收降级理由（协议 TaskRecord 不携带 reason——真实打回理由只在发起方会话里程碑） */
const RECONCILE_REJECT_REASON = '发起方已打回（断线补收，理由见发起方会话）';

/** answered 记录应用（S3 同语义；answer 缺席按空对象消费——协议保证在场，防御降级） */
function applyAnsweredRecord(rec: InterventionRecord): void {
  handleInterventionAnswered({
    interventionId: rec.interventionId,
    answer: rec.answer ?? {},
    answeredBy: rec.answeredBy ?? 'hub',
  });
}

/** 发起方镜像行 answered 收敛：tryAnswer 原子门闩幂等 + human:changed 推送；不注入不唤醒 */
function convergeMirrorAnswered(rec: InterventionRecord, workerNodeId: string): void {
  const mirror = findRemoteMirrorRequest(workerNodeId, rec.interventionId);
  if (mirror === null || mirror.status !== 'pending') return;
  const res = tryAnswer(
    mirror.id,
    JSON.stringify(rec.answer ?? {}),
    `remote:${rec.answeredBy ?? 'worker'}`,
  );
  if (res.ok) {
    emitHumanChanged({ sessionId: mirror.sessionId, requestId: mirror.id, kind: 'answered' });
    logger.info('重连对账：发起方镜像行已随远端答复收敛（不注入）', {
      interventionId: rec.interventionId,
      requestId: mirror.id,
      sessionId: mirror.sessionId,
    });
  }
}

/**
 * 重连对账单点（hub/index onStateChange(online) 装配，fire-and-forget）。
 * 四个阶段各自失败容忍（warn 继续），全函数不抛。
 */
export async function reconcileOnReconnect(deps: ReconnectReconcileDeps): Promise<void> {
  // A2（F4）：workstation 解析轮内缓存（per-pass Map——不跨轮，见文件头注）；
  // 键复合 nodeId+groupId（A3-4 按组精确——同节点跨组绑定不同不串组）；
  // 失败亦缓存 null（桥侧 catch 降级 null——同轮不重试，下轮重连重查）
  const workstationCache = new Map<string, string | null>();
  const resolveWorkstation = deps.mirrorPorts?.workstationOf;
  const mirrorPorts: OriginMirrorPorts | undefined =
    resolveWorkstation === undefined
      ? undefined
      : {
          workstationOf: async (nodeId: string, groupId?: string): Promise<string | null> => {
            const key = `${nodeId}#${groupId ?? ''}`;
            const hit = workstationCache.get(key);
            if (hit !== undefined) return hit;
            const value = await resolveWorkstation(nodeId, groupId);
            workstationCache.set(key, value);
            return value;
          },
        };

  // ── 阶段一：worker 侧——断线期远端代答补应用 ──
  try {
    const res = await deps.client.request<{ interventions: InterventionRecord[] }>(
      TASK_RPC.interventions,
      {},
    );
    for (const rec of res.interventions ?? []) {
      if (rec.status === 'answered') applyAnsweredRecord(rec);
    }
  } catch (err) {
    logger.warn('重连对账：task.interventions 拉取失败（下次重连再对账）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ── 阶段 1.5：worker 侧终态对账（断线期 accepted/rejected 补收）──
  // 枚举本地 submitted 承接行（worker 视角沿 findTaskByDelegationId 同口径：
  // 'in' 承接 + peer-draft NULL 承接形——判向兜底在 handler 内 isWorkerExecution）。
  const submittedInRows = (() => {
    try {
      return getDb()
        .prepare(
          `SELECT id, delegation_id FROM tasks
           WHERE status = 'submitted' AND delegation_id IS NOT NULL
             AND (delegation_role = 'in' OR delegation_role IS NULL)`,
        )
        .all() as Array<{ id: string; delegation_id: string }>;
    } catch (err) {
      logger.warn('重连对账：worker submitted 行枚举失败（跳过终态对账，下次重连再对账）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  })();
  if (submittedInRows.length > 0) {
    try {
      const list = await deps.client.request<{ tasks: TaskRecord[] }>(TASK_RPC.list, {});
      const me = deps.consumePorts.selfNodeId();
      const hubByTaskId = new Map(
        (list.tasks ?? [])
          .filter((t) => me === null || t.targetNodeId === me)
          .map((t) => [t.taskId, t] as const),
      );
      for (const row of submittedInRows) {
        const rec = hubByTaskId.get(row.delegation_id);
        if (rec === undefined) {
          logger.warn('重连对账：hub 账本无此委派记录（罕见，账本权威——本地不动，下次重连再对账）', {
            taskId: row.id,
            delegationId: row.delegation_id,
          });
          continue;
        }
        const hubRunNo = rec.runNo ?? 1;
        try {
          if (rec.status === 'done') {
            await handleTaskAccepted({ taskId: rec.taskId, runNo: hubRunNo }, deps.consumePorts);
          } else if (rec.status === 'running') {
            // hub 打回即 run_no+1 转回 running 待 resubmit——runNo 超前本地活动
            // run 即打回已发生；未超前属在途正常（提交上报丢失归 S2 桥域，此处不收）
            const active = getActiveRun(row.id);
            const rejectedWhileAway = active === null ? hubRunNo > 1 : hubRunNo > active.runNo;
            if (rejectedWhileAway) {
              await handleTaskRejected(
                { taskId: rec.taskId, runNo: hubRunNo, reason: RECONCILE_REJECT_REASON },
                deps.consumePorts,
              );
            }
          }
          // hub submitted（在途正常）与其余中间态：no-op（终态补收只认 done / 超前 running）
        } catch (err) {
          logger.warn('重连对账：worker 终态补收失败（该行跳过，下次重连再对账）', {
            taskId: row.id,
            delegationId: row.delegation_id,
            hubStatus: rec.status,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      logger.warn('重连对账：worker 终态对账 task.list 拉取失败（下次重连再对账）', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── 阶段二：发起方侧——断线期 worker 干预补镜像 / answered 镜像行收敛 ──
  const outRows = (() => {
    try {
      return getDb()
        .prepare(
          `SELECT id, delegation_id FROM tasks
           WHERE delegation_role = 'out' AND delegation_id IS NOT NULL`,
        )
        .all() as Array<{ id: string; delegation_id: string }>;
    } catch (err) {
      logger.warn('重连对账：外派行枚举失败（跳过发起方阶段，下次重连再对账）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  })();
  // A2（F4）：同 delegation 多行合并单次拉取（null=已失败——同行直接跳过，
  // 不重复 RPC，下次重连对账再收）
  const interventionsByDelegation = new Map<string, InterventionRecord[] | null>();
  for (const row of outRows) {
    const task = getTask(row.id);
    if (task === null || isTerminal(task.status)) continue;
    let records: InterventionRecord[] | null;
    if (interventionsByDelegation.has(row.delegation_id)) {
      records = interventionsByDelegation.get(row.delegation_id)!;
      if (records === null) continue;
    } else {
      try {
        const res = await deps.client.request<{ interventions: InterventionRecord[] }>(
          TASK_RPC.interventions,
          { taskId: row.delegation_id },
        );
        records = res.interventions ?? [];
        interventionsByDelegation.set(row.delegation_id, records);
      } catch (err) {
        logger.warn('重连对账：外派干预拉取失败（该任务跳过，下次重连再对账）', {
          taskId: row.id,
          delegationId: row.delegation_id,
          error: err instanceof Error ? err.message : String(err),
        });
        interventionsByDelegation.set(row.delegation_id, null);
        continue;
      }
    }
    const workerNodeId = outRowWorkerNodeId(task);
    for (const rec of records) {
      // S7 评审 Minor：镜像应用总语义在消费函数内部，此处再包一层防
      // convergeMirrorAnswered 的 repo 调用抛错打断整行/整轮对账
      try {
        if (rec.status === 'pending') {
          // A2：await 串行镜像应用——轮内 workstation 缓存命中依赖前序落定；
          // 亦消除并发 UNIQUE 幂等窗口（消费函数 total 语义，await 不抛）
          await handleTaskInterventionMirror({ taskId: row.delegation_id, intervention: rec }, mirrorPorts);
        } else if (rec.status === 'answered' && workerNodeId !== null) {
          convergeMirrorAnswered(rec, workerNodeId);
        }
      } catch (err) {
        logger.warn('重连对账：发起方镜像应用失败（该记录跳过，下次重连再对账）', {
          taskId: row.id,
          delegationId: row.delegation_id,
          interventionId: rec.interventionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // ── 阶段三：submitted 漏事件补收（S5 镜像语义；幂等键同款）──
  try {
    const list = await deps.client.request<{ tasks: TaskRecord[] }>(TASK_RPC.list, {
      status: 'submitted',
    });
    for (const t of list.tasks ?? []) {
      // A2：await 串行（同上——缓存命中 + UNIQUE 幂等窗口）
      await handleTaskSubmittedMirror({ taskId: t.taskId, runNo: t.runNo ?? 1 }, mirrorPorts);
    }
  } catch (err) {
    logger.warn('重连对账：task.list submitted 拉取失败（下次重连再对账）', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  // ── 阶段四：会话键镜像对账（远端会话步 2，设计 §6.4，任务 B4）──
  // 自身版本预检（与引擎 ownSupportsSessionRpc 同源——都读协议包的 PROTOCOL_VERSION，
  // 验收缺陷 D6 的不变量「自身协议过旧时 session.* 一个都不发」）：session.interventions
  // 是协议 1.16 的方法，自身过旧时整个阶段四跳过（零请求）——重连对账不因它发出版本外的
  // 请求。
  // ⚠️ 约束：下方的早退 `return` 依赖「阶段四是本函数的末段」——预检放行后阶段四一路
  // 跑到函数收尾、不会再有别的阶段。今后在阶段四之后追加新阶段时，这里必须改成条件块
  // （把阶段四包进 `if`），否则新阶段会被本次跳过一并吞掉。
  if (!protocolSupports(PROTOCOL_VERSION, SESSION_INTERVENTIONS_REQUIRED_MINOR)) {
    // 留痕用 info（生产日志级别——窗口期自身过旧时跳过不该静默无痕），消息写明自身
    // 版本与所需 minor（排障一眼可判：是 pin 没升而不是对端 / hub 出问题）。
    logger.info(
      `重连对账：自身协议版本 ${PROTOCOL_VERSION} 不支持 session.interventions`
      + `（需 1.${SESSION_INTERVENTIONS_REQUIRED_MINOR}+，跳过会话键镜像对账）`,
      {
        ownProtoVer: PROTOCOL_VERSION,
        requiredMinor: SESSION_INTERVENTIONS_REQUIRED_MINOR,
      },
    );
    return;
  }
  // 按绑定行（两种 origin）枚举，逐绑定向 hub 拉取该远端会话仍 pending 的干预请求：
  //   - pending → handleSessionInterventionMirror 补镜像（幂等键
  //     UNIQUE(origin_node_id, remote_id)，重复事件零重复行）
  //   - 本地该绑定的 pending 镜像行不在 hub 清单里 → markExpired（对端已答 /
  //     已超时——session.interventions 只回 pending）
  // 节点在线不做前置闸：session.interventions 在 hub 本地处理、不转发（离线节点的
  // pending 清单照样可拉，onHubOnline 晚于 online 也不依赖它）；单绑定 RPC 失败只
  // debug 跳过（不清算本地行——清单拿不到时无法判对端已答）。失败容忍：该阶段
  // 整体不抛（与阶段一~三同口径——装配点 fire-and-forget）。
  const remoteBindings = (() => {
    try {
      return listRemoteBindings().filter(
        (b) => !b.gone && b.remoteSessionId !== null && b.nodeId !== null,
      );
    } catch (err) {
      logger.warn('重连对账：远端会话绑定行枚举失败（跳过会话键对账，下次重连再对账）', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  })();
  for (const binding of remoteBindings) {
    const remoteSessionId = binding.remoteSessionId;
    if (remoteSessionId === null) continue; // 收窄（filter 已保证，防御）
    let records: InterventionRecord[];
    try {
      const res = await deps.client.request<{ interventions: InterventionRecord[] }>(
        SESSION_RPC.interventions,
        { groupId: binding.groupId, sessionId: remoteSessionId },
      );
      records = res.interventions ?? [];
    } catch (err) {
      logger.debug('重连对账：session.interventions 拉取失败（该绑定跳过，下次重连再对账）', {
        sessionId: binding.sessionId,
        remoteSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    const pendingIds = new Set<string>();
    for (const rec of records) {
      // session.interventions 契约只回 pending（防御过滤——非 pending 不镜像不清算）
      if (rec.status !== 'pending') continue;
      pendingIds.add(rec.interventionId);
      try {
        // await 串行（阶段二同口径——消费函数 total 语义，此处再包一层防
        // repo 调用抛错打断整轮对账）
        await handleSessionInterventionMirror({
          sessionId: remoteSessionId,
          intervention: rec,
        });
      } catch (err) {
        logger.warn('重连对账：会话键干预镜像应用失败（该记录跳过，下次重连再对账）', {
          sessionId: binding.sessionId,
          remoteSessionId,
          interventionId: rec.interventionId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    try {
      const staleRows = listPendingBySession(binding.sessionId).filter(
        (r) =>
          r.remoteSessionRef === remoteSessionId &&
          r.remoteId !== null &&
          !pendingIds.has(r.remoteId),
      );
      for (const row of staleRows) {
        // 过期清算同样推 human:changed（渲染层只靠推送重拉——漏推的卡在重连后继续
        // 显示待答、点它只得 stale；与 sweeper 的 expired 推送、convergeMirrorAnswered
        // 的 answered 推送同口径）。markExpired 返回 0 = 已被并发处置，不推。
        if (markExpired(row.id) > 0) {
          emitHumanChanged({ sessionId: row.sessionId, requestId: row.id, kind: 'expired' });
        }
      }
    } catch (err) {
      logger.warn('重连对账：会话键镜像行过期清算失败（该绑定跳过，下次重连再对账）', {
        sessionId: binding.sessionId,
        remoteSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
