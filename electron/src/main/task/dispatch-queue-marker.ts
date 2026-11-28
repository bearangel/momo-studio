// electron/src/main/task/dispatch-queue-marker.ts
//
// 供应商并发闸门排队标记（spec 2026-11-28-dispatch-provider-concurrency §5.6）：
// tasks.routing_json 里的附加键 dispatchQueue: { providerId, enqueuedAt }。
// 跨边界契约：写入方是账本（dispatch-task-ledger.ledgerEnqueueDispatch），读取方
// 是 executor 的拾取谓词（LIKE '%"dispatchQueue"%'）与启动对账——两端同 commit、
// 形状由 tests/task/dispatch-queue-marker.test.ts 锁死（momo-boundary-rules 第 4 条）。
//
// 独立叶子模块的原因：账本（dispatch-task-ledger.ts）与生命周期服务
// （lifecycle-runs.ts 的 startRunFromQueue 去标记）两侧共用——放进任何一侧都会
// 成 import 环。本模块不 import 任何东西；脏数据永不抛错（损坏的 routing_json
// 不阻断排队投影 / 启动投影，与 quota-resume.ts 信封读法同纪律）。

/** routing_json 里排队标记的键名（executor 谓词与启动对账按此键 LIKE 识别） */
export const DISPATCH_QUEUE_MARKER = 'dispatchQueue';

/** 排队标记载荷：providerId 为 null 表示供应商解析失败（闸门侧不限流形态）；enqueuedAt=入队时刻 ms */
interface DispatchQueueMarker {
  providerId: string | null;
  enqueuedAt: number;
}

/** 原文解析为键值对象（null / undefined / 非法 JSON / 数组 / 标量 → 空对象，永不抛） */
function readObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 原文非法——按空对象处理（quota-resume mergeRetryCount 同款纪律）
  }
  return {};
}

/**
 * 把排队标记合并进 routing_json 原文（保留对象上其余键，含 hub 路由键），
 * 并删掉 quotaRetryCount 键——留着会被 executor 当配额续跑拾起（spec §5.6 A2：
 * 先配额排队、后闸门排队的链，排队权必须归闸门），返回 JSON 字符串。
 */
export function withDispatchQueueMarker(
  raw: string | null | undefined,
  providerId: string | null,
  enqueuedAt: number,
): string {
  const base = readObject(raw);
  delete base.quotaRetryCount;
  const marker: DispatchQueueMarker = { providerId, enqueuedAt };
  return JSON.stringify({ ...base, [DISPATCH_QUEUE_MARKER]: marker });
}

/**
 * 行上是否带排队标记（按解析结果判断——是 JSON 对象且**有自己的 dispatchQueue 键**；
 * 不做字符串包含，值里的字面出现不算）。脏数据（null / undefined / 非法 JSON /
 * 数组 / 标量）→ false，不抛。
 * 消费方：账本的出口清除（对账 / 判死 / 取消）与 followup 复活兜底。
 */
export function hasDispatchQueueMarker(raw: string | null | undefined): boolean {
  return Object.prototype.hasOwnProperty.call(readObject(raw), DISPATCH_QUEUE_MARKER);
}

/**
 * 去掉排队标记（保留其余键）。原文为空（null / undefined）→ 返回 null（本来就是
 * 空，不产生 "{}" 写放大）；否则返回 JSON 字符串。原文不是 JSON 对象（非法 JSON /
 * 数组 / 标量）→ 原样返回，不抛、不毁写。
 */
export function withoutDispatchQueueMarker(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return raw;
    }
    const base = parsed as Record<string, unknown>;
    delete base[DISPATCH_QUEUE_MARKER];
    return JSON.stringify(base);
  } catch {
    return raw;
  }
}
