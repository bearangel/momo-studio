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

  it('60 秒整 → 「1 分钟前」（分钟档下沿：floor 归档先于取整，不落「60 秒前」）', () => {
    expect(formatAgoLabel(now, now - 60_000)).toBe('1 分钟前');
  });

  it('非整秒输入 → 毫秒先 floor（秒/小时两档——四舍五入会翻档）', () => {
    // 45.5s：floor = 45 → 「45 秒前」；round 会给 46 →「46 秒前」（翻档）
    expect(formatAgoLabel(now, now - 45_500)).toBe('45 秒前');
    // 7199.5s：floor = 7199 → 小时档 1；round 到 7200 会给「2 小时前」（翻档）
    expect(formatAgoLabel(now, now - 7_199_500)).toBe('1 小时前');
  });

  it('满 1 小时 → 「N 小时前」', () => {
    expect(formatAgoLabel(now, now - 3_600_000)).toBe('1 小时前');
    expect(formatAgoLabel(now, now - 7_200_000)).toBe('2 小时前');
  });

  it('时钟倒退（updatedAt 晚于 now）→ 钳制为 0 秒前', () => {
    expect(formatAgoLabel(now, now + 5_000)).toBe('0 秒前');
  });
});
