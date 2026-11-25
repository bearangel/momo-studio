// renderer/src/lib/relative-time.test.ts
//
// 相对时间格式锁（P4 评审修复：LaneBlock 组件删除后，其测试「live 推送时渲染
// 计数 + 相对时间」用例中的格式断言迁入本贴源测试，锁不丢）。
import { describe, it, expect } from 'vitest';
import { formatAgoLabel } from './relative-time';

describe('formatAgoLabel 相对时间格式', () => {
  const now = 1_000_000_000_000;

  it('不足 60 秒 → 「N 秒前」', () => {
    expect(formatAgoLabel(now, now)).toBe('0 秒前');
    expect(formatAgoLabel(now, now - 45_000)).toBe('45 秒前');
    expect(formatAgoLabel(now, now - 59_000)).toBe('59 秒前');
  });

  it('60 秒～不足 1 小时 → 「N 分钟前」（原 LaneBlock.test 格式锁：90s → 1 分钟前）', () => {
    expect(formatAgoLabel(now, now - 90_000)).toBe('1 分钟前');
    expect(formatAgoLabel(now, now - 3_599_000)).toBe('59 分钟前');
  });

  it('满 1 小时 → 「N 小时前」', () => {
    expect(formatAgoLabel(now, now - 3_600_000)).toBe('1 小时前');
    expect(formatAgoLabel(now, now - 7_200_000)).toBe('2 小时前');
  });

  it('时钟倒退（updatedAt 晚于 now）→ 钳制为 0 秒前', () => {
    expect(formatAgoLabel(now, now + 5_000)).toBe('0 秒前');
  });
});
