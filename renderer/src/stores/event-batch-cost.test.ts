// renderer/src/stores/event-batch-cost.test.ts
//
// 耗时比锁（设计 2026-12-25 §5 T4）：每批推送的处理耗时不随这条消息已累积的事件数增长。
// 背景：2026-12-25 生产卡顿——一条约 20 万事件的消息让每批耗时近 100 毫秒、主线程满载。
// 只隔离「历史长度」这一个变量：纯正文增量，段数与工具调用数都不随喂入增长。
//
// 灵敏度（2026-12-25 预检实测，6 万事件）：前段含 JIT 预热（约 0.05 ms，稳态约 0.017 ms），
// 所以 4 倍阈值对应的实际门槛是每批约 0.2 ms。每批多一个普通 for 循环的全量遍历（+0.43 ms）→ 比值约 7.6 倍，红；
// 每批多一次回调式全量遍历：几乎不做事的轻回调约 0.04 ms（约 1.2 倍）、读一个字段的约 0.07–0.16 ms（约 1.6–3.4 倍），都绿；
// 到 every / reduce 这一类（约 0.27–0.36 ms）才红（约 5–7 倍）——
// 回调式的全数组方法一律由 stream.store.test.ts 的全数组方法锁负责，不靠这把锁。
import { describe, it, expect, beforeEach } from 'vitest';
import { useSessionStore } from './session.store';
import { useStreamStore } from './stream.store';
import type { MessageEventRow } from '../ipc/types';

const BATCH = 30;
const DELTA = '这是一段用于计时的正文增量文字，长度接近真实输出的一个流式片段。';

function batchOf(messageId: string, fromSeq: number, alternate = false): MessageEventRow[] {
  return Array.from({ length: BATCH }, (_, i) => {
    const seq = fromSeq + i;
    return {
      id: `e-${messageId}-${seq}`,
      messageId,
      seq,
      eventType: alternate && seq % 2 === 0 ? 'thinking_delta' : 'text_delta',
      payload: { delta: DELTA },
      createdAt: seq,
    };
  });
}
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
function feed(messageId: string, batches: number, alternate = false): number[] {
  const perBatch: number[] = [];
  for (let b = 0; b < batches; b++) {
    const batch = batchOf(messageId, b * BATCH, alternate);
    const t0 = performance.now();
    useSessionStore.getState().onIncomingEventBatch(batch);
    useStreamStore.getState().applyEventBatch(batch);
    perBatch.push(performance.now() - t0);
  }
  return perBatch;
}

describe('每批处理耗时不随消息历史长度增长', () => {
  beforeEach(() => {
    useSessionStore.getState().reset();
    useStreamStore.getState().reset();
  });

  it('6 万条正文增量按 30 一批：后 20 批耗时的中位数不超过前 20 批中位数的 4 倍', () => {
    const perBatch = feed('m-cost', 2000);
    const first = median(perBatch.slice(0, 20));
    const last = median(perBatch.slice(-20));
    console.info(`[event-batch-cost] 前 20 批中位数 ${first.toFixed(4)} ms，后 20 批中位数 ${last.toFixed(4)} ms`);
    expect(useStreamStore.getState().streams.get('m-cost')!.text.length).toBe(2000 * BATCH * DELTA.length);
    expect(last).toBeLessThanOrEqual(first * 4);
  }, 60_000);

  it('逐事件交替形态（段数随事件数增长）：结果正确并记录耗时，不设比值断言', () => {
    const perBatch = feed('m-alt', 2000, true);
    console.info(
      `[event-batch-cost] 交替形态 前 20 批中位数 ${median(perBatch.slice(0, 20)).toFixed(4)} ms，` +
        `后 20 批中位数 ${median(perBatch.slice(-20)).toFixed(4)} ms`,
    );
    expect(useStreamStore.getState().streams.get('m-alt')!.segments.length).toBe(60_000);
    expect(perBatch).toHaveLength(2000);
  }, 60_000);
});
