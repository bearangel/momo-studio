// renderer/src/lib/cycle-rows.ts
//
// 对话周期模型 C3 T1：周期行（cycle_anchor / cycle_summary）renderer 侧解析层。
// 载荷契约对齐 electron 写入端（cycle-state.ts / cycle-summary.ts）：
//   - 锚点行：sender='system'、event_type='cycle_anchor'、taskId 恒 null、
//     body=JSON {cycleNo, taskIds[], status:'open'|'closed'}
//   - 汇总行：sender='system'、event_type='cycle_summary'、taskId 恒 null、
//     body=JSON {cycleNo, variant, verdicts[], conclusion, questionBundleRef?}
// 解析是防御性的（主进程写入在另一进程，坏形状按 null 降级——与
// getCycleSummary「宁降级不造假」同纪律）；锚点 taskIds 混入非字符串条目时
// 过滤保留字符串（对齐写入端 parseAnchorBody 的数组过滤语义）。
import type { ImMessage } from '../ipc/types';

/** 锚点行 event_type（与主进程 insertCycleAnchor 写入值一致） */
export const CYCLE_ANCHOR_EVENT_TYPE = 'cycle_anchor';
/** 汇总行 event_type（与主进程 insertCycleSummary 写入值一致） */
export const CYCLE_SUMMARY_EVENT_TYPE = 'cycle_summary';

export type CycleAnchorStatus = 'open' | 'closed';
/** 汇总卡变体（闭合路径四值，对齐 electron CycleSummaryVariant） */
export type CycleSummaryVariant = 'normal' | 'user_ended' | 'timeout' | 'guard';
/** 逐链周期终态四值（spec §6.1 三态 + P2 停止第四值 interrupted——对齐 electron CycleVerdict.outcome） */
export type CycleVerdictOutcome = 'accepted' | 'rejected' | 'escalated' | 'interrupted';

export interface CycleVerdict {
  taskId: string;
  outcome: CycleVerdictOutcome;
  note: string;
}

export interface CycleAnchorBody {
  cycleNo: number;
  taskIds: string[];
  status: CycleAnchorStatus;
}

export interface CycleSummaryBody {
  cycleNo: number;
  variant: CycleSummaryVariant;
  verdicts: CycleVerdict[];
  conclusion: string;
  /** 本周期有升级链时 = 锚点行 rowid（问题包对账键；无升级链缺省） */
  questionBundleRef?: number;
}

const ANCHOR_STATUSES: CycleAnchorStatus[] = ['open', 'closed'];
const SUMMARY_VARIANTS: CycleSummaryVariant[] = ['normal', 'user_ended', 'timeout', 'guard'];
/** 四值枚举（P2 停止切片扩 interrupted；旧三值卡是子集，照旧通过 includes 校验） */
const VERDICT_OUTCOMES: CycleVerdictOutcome[] = ['accepted', 'rejected', 'escalated', 'interrupted'];

function parseJsonObject(body: string): Record<string, unknown> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  return raw as Record<string, unknown>;
}

/** 锚点行判定：事件类型 + sender=system 双条件 */
export function isCycleAnchorRow(msg: ImMessage): boolean {
  return msg.sender === 'system' && msg.eventType === CYCLE_ANCHOR_EVENT_TYPE;
}

/** 汇总行判定：事件类型 + sender=system 双条件 */
export function isCycleSummaryRow(msg: ImMessage): boolean {
  return msg.sender === 'system' && msg.eventType === CYCLE_SUMMARY_EVENT_TYPE;
}

/** 解析锚点行 body；形状不合法（缺字段/非 JSON/枚举外状态）→ null */
export function parseCycleAnchorBody(body: string): CycleAnchorBody | null {
  const r = parseJsonObject(body);
  if (r === null) return null;
  if (typeof r.cycleNo !== 'number') return null;
  if (typeof r.status !== 'string' || !ANCHOR_STATUSES.includes(r.status as CycleAnchorStatus)) return null;
  const taskIds = Array.isArray(r.taskIds)
    ? r.taskIds.filter((t): t is string => typeof t === 'string')
    : [];
  return { cycleNo: r.cycleNo, status: r.status as CycleAnchorStatus, taskIds };
}

/**
 * 解析汇总行 body。verdicts 逐条校验（taskId/note 字符串 + outcome 四值枚举——
 * P2 停止切片扩 interrupted，历史三值卡是子集照旧解析），部分损坏整卡
 * null——与 electron 读侧 getCycleSummary 同口径（过滤残条会从坏数据里
 * 捏造「看似合法」的卡，宁降级不造假）。
 */
export function parseCycleSummaryBody(body: string): CycleSummaryBody | null {
  const r = parseJsonObject(body);
  if (r === null) return null;
  if (typeof r.cycleNo !== 'number') return null;
  if (typeof r.variant !== 'string' || !SUMMARY_VARIANTS.includes(r.variant as CycleSummaryVariant)) {
    return null;
  }
  if (typeof r.conclusion !== 'string' || !Array.isArray(r.verdicts)) return null;
  const verdictsOk = (r.verdicts as unknown[]).every((v) => {
    if (typeof v !== 'object' || v === null) return false;
    const e = v as Record<string, unknown>;
    return (
      typeof e.taskId === 'string' &&
      typeof e.outcome === 'string' &&
      VERDICT_OUTCOMES.includes(e.outcome as CycleVerdictOutcome) &&
      typeof e.note === 'string'
    );
  });
  if (!verdictsOk) return null;
  return {
    cycleNo: r.cycleNo,
    variant: r.variant as CycleSummaryVariant,
    verdicts: r.verdicts as CycleVerdict[],
    conclusion: r.conclusion,
    ...(typeof r.questionBundleRef === 'number' ? { questionBundleRef: r.questionBundleRef } : {}),
  };
}

/** 会话周期索引条目：同 cycleNo 的锚点行与汇总行配对（任一侧可缺） */
export interface CycleIndexEntry {
  anchor: ImMessage | null;
  anchorBody: CycleAnchorBody | null;
  summary: ImMessage | null;
  summaryBody: CycleSummaryBody | null;
}

export type CycleIndex = Map<number, CycleIndexEntry>;

/**
 * 单次线性扫描构造会话周期索引（MessageList 渲染分组 / RunPanel 周期分组
 * 共用）。坏载荷行不入索引（渲染层按普通 system 行降级平铺，不吞可见性）。
 */
export function buildCycleIndex(messages: readonly ImMessage[]): CycleIndex {
  const index: CycleIndex = new Map();
  const entryOf = (cycleNo: number): CycleIndexEntry => {
    let entry = index.get(cycleNo);
    if (entry === undefined) {
      entry = { anchor: null, anchorBody: null, summary: null, summaryBody: null };
      index.set(cycleNo, entry);
    }
    return entry;
  };
  for (const m of messages) {
    if (isCycleAnchorRow(m)) {
      const body = parseCycleAnchorBody(m.body);
      if (body === null) continue;
      const entry = entryOf(body.cycleNo);
      // 同号多锚点（数据异常）：保留首条——写入端 cycleNo 会话内自增唯一
      if (entry.anchor === null) {
        entry.anchor = m;
        entry.anchorBody = body;
      }
    } else if (isCycleSummaryRow(m)) {
      const body = parseCycleSummaryBody(m.body);
      if (body === null) continue;
      const entry = entryOf(body.cycleNo);
      if (entry.summary === null) {
        entry.summary = m;
        entry.summaryBody = body;
      }
    }
  }
  // 剔除双侧皆空的条目（防御：entryOf 只在合法载荷时创建，此行兜底）
  for (const [no, entry] of index) {
    if (entry.anchor === null && entry.summary === null) index.delete(no);
  }
  return index;
}

/** 会话是否为周期会话（存在合法锚点行——泳道降级隐藏 / 面板挂载的判定键） */
export function hasCycleAnchors(messages: readonly ImMessage[]): boolean {
  return messages.some((m) => isCycleAnchorRow(m) && parseCycleAnchorBody(m.body) !== null);
}

/**
 * 会话当前是否存在未闭合周期（C3 T3 输入区周期语义 / 结束周期按钮显隐 /
 * 徽标运行中的 renderer 侧同源判定）。锚点闭合是原行改写（open→closed 同一
 * 行 body 更新），单会话至多一个 open 周期——任一锚点行 status='open' 即进行中。
 */
export function hasOpenCycle(messages: readonly ImMessage[]): boolean {
  return messages.some(
    (m) => isCycleAnchorRow(m) && parseCycleAnchorBody(m.body)?.status === 'open',
  );
}

/**
 * 链 → 所属周期号查找表（P3 spec 2026-11-24-single-turn-response §9.3 条目
 * 定位的 cycleNo 键）：锚点行 taskIds → cycleNo。从 MessageList 的同构局部
 * 表抽成共享纯函数——后写胜语义（同序遍历 + 逐 map.set）与抽走前逐字等价
 * （同 taskId 异常重复于两周期时后周期覆盖）。未分组链不在表中，消费方按
 * miss 走未分组兜底（cycleNo = null）。
 */
export function buildChainCycleNoMap(cycleIndex: CycleIndex): Map<string, number> {
  const map = new Map<string, number>();
  for (const [cycleNo, entry] of cycleIndex) {
    if (entry.anchorBody === null) continue;
    for (const id of entry.anchorBody.taskIds) map.set(id, cycleNo);
  }
  return map;
}
