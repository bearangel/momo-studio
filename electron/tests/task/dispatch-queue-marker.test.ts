// electron/tests/task/dispatch-queue-marker.test.ts
//
// 供应商并发闸门排队标记（routing_json 附加键 dispatchQueue）的纯函数契约
// （spec 2026-11-28-dispatch-provider-concurrency §5.6）：写入方是账本
// （ledgerEnqueueDispatch），读取方是 executor 拾取谓词与启动对账——跨边界
// 契约的形状锁（momo-boundary-rules 第 4 条：两端同 commit + 契约测试锁形状）。
// 重点：脏数据永不抛错（非法 JSON / 数组 / null / undefined 一律降级处理）、
// 与现有键合并保留、写入时删 quotaRetryCount（spec A2：先配额排队、后闸门
// 排队的链若残留双标记，会被 executor 误当配额续跑拾起）。
import { describe, it, expect } from 'vitest';
import {
  DISPATCH_QUEUE_MARKER,
  withDispatchQueueMarker,
  withoutDispatchQueueMarker,
  hasDispatchQueueMarker,
} from '../../src/main/task/dispatch-queue-marker';

function parse(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('DISPATCH_QUEUE_MARKER 常量', () => {
  it("键名为 'dispatchQueue'（executor 谓词与启动对账按此键 LIKE 识别——契约单点）", () => {
    expect(DISPATCH_QUEUE_MARKER).toBe('dispatchQueue');
  });
});

describe('withDispatchQueueMarker（写入标记 + 删 quotaRetryCount）', () => {
  it('null / undefined 原文：不抛错，标记正确写入', () => {
    expect(parse(withDispatchQueueMarker(null, 'prov-1', 1234))).toEqual({
      dispatchQueue: { providerId: 'prov-1', enqueuedAt: 1234 },
    });
    expect(parse(withDispatchQueueMarker(undefined, null, 5))).toEqual({
      dispatchQueue: { providerId: null, enqueuedAt: 5 },
    });
  });

  it('非法 JSON / 数组原文：按空对象处理写入标记，不抛错', () => {
    expect(parse(withDispatchQueueMarker('not-json{', 'prov-1', 1))).toEqual({
      dispatchQueue: { providerId: 'prov-1', enqueuedAt: 1 },
    });
    expect(parse(withDispatchQueueMarker('[1,2]', null, 2))).toEqual({
      dispatchQueue: { providerId: null, enqueuedAt: 2 },
    });
  });

  it('带其他键的原文：合并后其余键保留（与 hub 路由键共存、互不解析）', () => {
    const out = parse(
      withDispatchQueueMarker('{"routing":{"mode":"local"},"custom":"keep"}', 'prov-2', 9),
    );
    expect(out).toEqual({
      routing: { mode: 'local' },
      custom: 'keep',
      dispatchQueue: { providerId: 'prov-2', enqueuedAt: 9 },
    });
  });

  it('带旧 quotaRetryCount 的原文：写入标记后该键被删（A2——留着会被 executor 当配额续跑拾起）', () => {
    const out = parse(withDispatchQueueMarker('{"quotaRetryCount":2}', 'prov-1', 7));
    expect(out.dispatchQueue).toEqual({ providerId: 'prov-1', enqueuedAt: 7 });
    expect(out.quotaRetryCount).toBeUndefined();
  });
});

describe('withoutDispatchQueueMarker（去标记）', () => {
  it('null / undefined：返回 null（本来就是空——不产生 "{}" 写放大）', () => {
    expect(withoutDispatchQueueMarker(null)).toBeNull();
    expect(withoutDispatchQueueMarker(undefined)).toBeNull();
  });

  it('只有标记的原文：去掉后为空对象', () => {
    expect(withoutDispatchQueueMarker('{"dispatchQueue":{"providerId":"p","enqueuedAt":1}}')).toBe(
      '{}',
    );
  });

  it('标记与其他键并存：去掉标记后其余键原样保留', () => {
    expect(
      withoutDispatchQueueMarker(
        '{"quotaRetryCount":3,"custom":"keep","dispatchQueue":{"providerId":null,"enqueuedAt":1}}',
      ),
    ).toBe('{"quotaRetryCount":3,"custom":"keep"}');
  });

  it('原文非法 JSON / 数组 / 标量：原样返回，不抛错（不认识的数据不毁写）', () => {
    expect(withoutDispatchQueueMarker('not-json{')).toBe('not-json{');
    expect(withoutDispatchQueueMarker('[1,2]')).toBe('[1,2]');
    expect(withoutDispatchQueueMarker('"scalar"')).toBe('"scalar"');
    expect(() => withoutDispatchQueueMarker('not-json{')).not.toThrow();
  });

  it('无标记的普通信封：去标记为幂等 no-op（其余键不动）', () => {
    const out = withoutDispatchQueueMarker('{"quotaRetryCount":1}');
    expect(out).not.toBeNull();
    expect(parse(out!)).toEqual({ quotaRetryCount: 1 });
  });
});

describe('hasDispatchQueueMarker（出口清除 / followup 兜底的判定，按解析结果判断）', () => {
  it('带标记 → true；标记与其他键并存 → true', () => {
    expect(hasDispatchQueueMarker('{"dispatchQueue":{"providerId":"p","enqueuedAt":1}}')).toBe(true);
    expect(
      hasDispatchQueueMarker('{"hub":"x","dispatchQueue":{"providerId":null,"enqueuedAt":2}}'),
    ).toBe(true);
  });

  it('不带标记 → false（普通信封 / 空对象 / 只有其他键）', () => {
    expect(hasDispatchQueueMarker('{"hub":"x"}')).toBe(false);
    expect(hasDispatchQueueMarker('{"quotaRetryCount":1}')).toBe(false);
    expect(hasDispatchQueueMarker('{}')).toBe(false);
  });

  it('脏数据：非法 JSON / 数组 / null / undefined → false，不抛', () => {
    expect(hasDispatchQueueMarker('not-json{')).toBe(false);
    expect(hasDispatchQueueMarker('[1,2]')).toBe(false);
    expect(hasDispatchQueueMarker(null)).toBe(false);
    expect(hasDispatchQueueMarker(undefined)).toBe(false);
    expect(() => hasDispatchQueueMarker('not-json{')).not.toThrow();
  });

  it('值里出现 dispatchQueue 字样但不是键 → false（不用字符串包含——避免误判触发出口清除/兜底）', () => {
    expect(hasDispatchQueueMarker('{"note":"dispatchQueue"}')).toBe(false);
  });
});
