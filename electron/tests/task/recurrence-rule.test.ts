// electron/tests/task/recurrence-rule.test.ts
//
// parseCron（设计 R2）：通行写法 / 归一幂等 / 非法输入人话报错的用例矩阵。
// 实现是零依赖叶子，同 commit 整文件镜像到 renderer（Task 9），用例矩阵两侧共用。
import { describe, it, expect } from 'vitest';
import { parseCron } from '../../src/main/task/recurrence-rule';

describe('parseCron（设计 R2）', () => {
  it('通行写法全部可解析', () => {
    expect(parseCron('0 8-18/2 * * 1-5')).toMatchObject({
      ok: true, fields: { minutes: [0], hours: [8, 10, 12, 14, 16, 18], daysOfMonth: null, months: null, daysOfWeek: [1, 2, 3, 4, 5] },
    });
    expect(parseCron('*/15 9,12 1,15 3-5 MON-FRI').ok).toBe(true);
    expect(parseCron('0 0 * * 7')).toMatchObject({ ok: true, fields: { daysOfWeek: [0] } });
    expect(parseCron('  30   8  * * *  ')).toMatchObject({ ok: true, expression: '30 8 * * *' });
  });
  it('归一：列表排序去重、缩写转数字、7 转 0，且幂等', () => {
    const once = parseCron('0,30,0 18,8-10 * * SUN,SAT');
    expect(once).toMatchObject({ ok: true, expression: '0,30 8-10,18 * * 0,6' });
    expect(once.ok && parseCron(once.expression)).toEqual(once);
  });
  it.each([
    ['0 9 * *', '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['0 9 L * *', '第 3 段（日）里有不支持的写法「L」'],
    ['0 25 * * *', '小时 25 超出 0–23'],
    ['0 9 1-32 * *', '日的区间 1–32 超出 1–31'],
    ['*/0 * * * *', '步长需大于 0'],
    ['0 22-9 * * *', '小时的区间 22–9 需从小到大'],
  ])('非法输入 %s → 人话报错', (input, error) => {
    expect(parseCron(input)).toEqual({ ok: false, error });
  });
});
