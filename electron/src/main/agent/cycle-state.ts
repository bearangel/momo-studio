// electron/src/main/agent/cycle-state.ts
//
// 对话周期模型 C1 Task 1：周期数据地基（spec §4 周期状态机 / §10 数据模型）。
// 周期 = messages 表原生承载，零新表零新列：
//   - 锚点行：sender='system'、event_type='cycle_anchor'、taskId=NULL、
//     body=JSON {cycleNo, taskIds, status:'open'|'closed'}
//   - cycleNo 会话内从 1 递增（spec §4「周期号派生」），派生自既有锚点
//     body 的 MAX(cycleNo)+1（Task 2 修正——删除残缺行不回收号段）
// 查询范式沿用 dispatch-wait 的 messages 会话键过滤（session_id + 精确列匹配）。
//
// 消费方（C1 各任务）：routeUserChat 周期开启判定（Task 1 接入）、派发时落锚点
// （Task 2）、队长常驻判定（Task 4）、endCycle 闭合（Task 5）；C2 汇总卡 /
// C3 渲染层续用同一行。
//
// 实时推送契约（验收 P0 修复）：锚点行是周期呈现的活数据（status 翻转 / taskIds
// 追加链都依赖它实时可见）——只落库不推送时，live 打开的会话永远收不到锚点行，
// renderer cycleSession=false 退回 P3 泳道模式、运行面板空。三个写路径
// （insert / append / update）落库后一律经 pushSessionMessage 推送全行；
// renderer receiveMessage 按 id 去重且同 id 原位替换，重推改写后的行即正确刷新。
// 2.0.0 P0-2「写了库不推送」同款契约事故的回归面。
import { getDb } from '../storage/db';
import {
  insertMessage,
  updateMessageStatus,
  getMessage,
  type MessageRow,
} from '../storage/messages/repo';
import { pushSessionMessage } from './stream-relay';
import { logger } from '../logger';

/** 锚点行 body JSON 载荷形状 */
interface CycleAnchorBody {
  cycleNo: number;
  taskIds: string[];
  status: 'open' | 'closed';
}

/** hasOpenCycle 返回：open=是否有未闭合周期；有锚点行时附 cycleNo 与行 rowid */
export interface CycleProbe {
  open: boolean;
  cycleNo?: number;
  /** 最新锚点行的 SQLite rowid（messages.id 为 UUID 文本，数字行标识用 rowid） */
  anchorRowId?: number;
}

/** 锚点行定位键：会话内唯一（cycleNo 由 insertCycleAnchor 递增派生） */
interface AnchorHit {
  rowId: string;
  body: CycleAnchorBody;
}

/** 解析锚点行 body；形状不合法（缺字段/非 JSON/枚举外状态）→ null */
function parseAnchorBody(body: string): CycleAnchorBody | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.cycleNo !== 'number') return null;
  if (r.status !== 'open' && r.status !== 'closed') return null;
  return {
    cycleNo: r.cycleNo,
    status: r.status,
    taskIds: Array.isArray(r.taskIds)
      ? r.taskIds.filter((t): t is string => typeof t === 'string')
      : [],
  };
}

/**
 * 按 (sessionId, cycleNo) 定位锚点行。cycleNo 在 body JSON 里（非独立列），
 * 候选行取该会话全部锚点后解析匹配——每会话锚点数为个位到十位数，全量扫描
 * 无压力。未命中 → null。
 */
function findAnchor(sessionId: string, cycleNo: number): AnchorHit | null {
  const rows = getDb()
    .prepare(
      `SELECT id, body FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(sessionId) as { id: string; body: string }[];
  for (const row of rows) {
    const parsed = parseAnchorBody(row.body);
    if (parsed && parsed.cycleNo === cycleNo) return { rowId: row.id, body: parsed };
  }
  return null;
}

/**
 * 周期行实时推送（fire-safe，与 pushSessionMessage 本体纪律一致：失败 warn
 * 不抛——行维护失败不阻断派发/闭合主链路）。锚点行三写路径（insert / append /
 * update）与汇总卡产卡共用（汇总卡是周期呈现的组成部分，同一实时推送契约）。
 */
export function pushCycleRow(row: MessageRow): void {
  try {
    pushSessionMessage(row);
  } catch (err) {
    logger.warn('周期行推送失败（落库已完成，不影响周期主链路）', {
      sessionId: row.sessionId,
      messageId: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 落一条周期锚点行（状态 open）。cycleNo = 同会话既有锚点 body 的
 * MAX(cycleNo) + 1（C1 Task 2 修正：原 COUNT+1 在锚点行被删除后会复用
 * 已占号——json_extract 读侧取最大值，删除残缺行不回收号段）。
 * 锚点行无 taskId（周期属会话维度，不挂任务链）；落库经 repo insertMessage，
 * 落库后推送全行（实时推送契约见模块头注释）。
 * @returns 新周期的 cycleNo
 */
export function insertCycleAnchor(sessionId: string, taskIds: string[]): number {
  const db = getDb();
  const { n } = db
    .prepare(
      `SELECT COALESCE(MAX(json_extract(body, '$.cycleNo')), 0) + 1 AS n FROM messages
       WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'`,
    )
    .get(sessionId) as { n: number };
  const cycleNo = n;
  const row = insertMessage({
    sessionId,
    sender: 'system',
    eventType: 'cycle_anchor',
    body: JSON.stringify({ cycleNo, taskIds, status: 'open' }),
  });
  pushCycleRow(row);
  return cycleNo;
}

/**
 * 同周期追加链（C1 Task 2）：把新派发的链 id 追加进锚点行 taskIds。
 * 幂等——taskId 已在集合 / 目标锚点行不存在（未知 cycleNo / 会话）→
 * warn + no-op 不抛（锚点维护失败不阻断派发链路）。改写后重查该行并推送
 * （推的是落库后的最新行，renderer 同 id 原位替换）。
 */
export function appendCycleTask(sessionId: string, cycleNo: number, taskId: string): void {
  const hit = findAnchor(sessionId, cycleNo);
  if (!hit) {
    logger.warn('appendCycleTask 目标锚点行不存在，跳过', { sessionId, cycleNo, taskId });
    return;
  }
  if (hit.body.taskIds.includes(taskId)) return;
  updateMessageStatus(
    hit.rowId,
    'done',
    JSON.stringify({ ...hit.body, taskIds: [...hit.body.taskIds, taskId] }),
  );
  const updated = getMessage(hit.rowId);
  if (updated) pushCycleRow(updated);
}

/**
 * 会话是否有未闭合周期：查该会话最新锚点行的 status。
 * 查询/解析失败一律 return {open:false}——宁可少周期不可断会话（用户消息
 * 正常派发新回合，绝不因周期判定抛错阻断会话链路）。
 */
export function hasOpenCycle(sessionId: string): CycleProbe {
  try {
    const row = getDb()
      .prepare(
        `SELECT rowid AS anchor_row_id, body FROM messages
         WHERE session_id = ? AND sender = 'system' AND event_type = 'cycle_anchor'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(sessionId) as { anchor_row_id: number; body: string } | undefined;
    if (!row) return { open: false };
    const parsed = parseAnchorBody(row.body);
    if (!parsed) {
      logger.warn('hasOpenCycle 锚点行载荷解析失败，按无周期处理', { sessionId });
      return { open: false };
    }
    return {
      open: parsed.status === 'open',
      cycleNo: parsed.cycleNo,
      anchorRowId: row.anchor_row_id,
    };
  } catch (err) {
    logger.warn('hasOpenCycle 查询失败，按无周期处理（宁少周期不可断会话）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
    return { open: false };
  }
}

/**
 * 翻转锚点行状态（C2 周期闭合用，C1 先交付接口+测试）。幂等：
 *   - 目标行不存在（未知 cycleNo / 会话）→ warn + no-op，不抛
 *   - 载荷已是目标状态 → no-op（不改行）
 *   - 状态翻转 → 重写 body JSON（保留 cycleNo / taskIds），经 repo 落库；
 *     改写后重查该行并推送（status 翻转是周期呈现的关键实时信号）
 */
export function updateCycleAnchorStatus(
  sessionId: string,
  cycleNo: number,
  status: 'open' | 'closed',
): void {
  const hit = findAnchor(sessionId, cycleNo);
  if (!hit) {
    logger.warn('updateCycleAnchorStatus 目标锚点行不存在，跳过', { sessionId, cycleNo, status });
    return;
  }
  if (hit.body.status === status) return;
  updateMessageStatus(hit.rowId, 'done', JSON.stringify({ ...hit.body, status }));
  const updated = getMessage(hit.rowId);
  if (updated) pushCycleRow(updated);
}

/**
 * 读取指定周期的任务链集合（锚点行 payload）。行不存在 / 载荷不合法 → []
 * （空集是安全值：消费方按「无链可收割」处理，不抛错）。
 */
export function cycleTaskIds(sessionId: string, cycleNo: number): string[] {
  const hit = findAnchor(sessionId, cycleNo);
  return hit ? hit.body.taskIds : [];
}

/**
 * 该主 agent（会话 leader）名下有未闭合周期的会话清单（空闲边沿闭合判定的
 * 遍历输入——设计 2026-11-26 §6.6「onPmIdle 对该主 agent 名下每个未闭合周期
 * 的会话依次执行」）。leader 归属按 session_members.is_leader 快照判定（与
 * RouterService.isSessionLeader 同源口径）；逐会话 hasOpenCycle 复核。
 * 查询 / 复核失败按「无会话」处理（闭合判定是收尾增强，绝不阻断空闲边沿——
 * 宁少周期不可断会话同纪律）。
 */
export function listOpenCycleSessionsForLeader(assignmentId: string): string[] {
  let rows: Array<{ session_id: string }>;
  try {
    rows = getDb()
      .prepare(
        'SELECT session_id FROM session_members WHERE instance_id = ? AND is_leader = 1',
      )
      .all(assignmentId) as Array<{ session_id: string }>;
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const row of rows) {
    try {
      if (hasOpenCycle(row.session_id).open) out.push(row.session_id);
    } catch {
      // 单会话复核失败不影响其余会话（fire-safe）
    }
  }
  return out;
}
