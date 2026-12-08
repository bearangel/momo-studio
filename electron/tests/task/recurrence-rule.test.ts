// electron/tests/task/recurrence-rule.test.ts
//
// parseCron（设计 R2）：通行写法 / 归一幂等 / 非法输入人话报错的用例矩阵。
// 实现是零依赖叶子，同 commit 整文件镜像到 renderer（Task 9），用例矩阵两侧共用。
// 评审修复波（2026-12-07）：补齐 R2 点名的写法矩阵与全量幂等回归；别名表原型链
// （constructor / __proto__）与星期区间端点 7 的回归用例分别落在非法输入表与
// 「星期数值域 0–7」一节。
// Task 5（2026-12-07）：追加 ruleToBuilder / builderToRule（设计 R4）的双向映射
// 用例与 describeRecurrence（设计 R9、附录 A）的摘要对照表（逐字验收）。
// 修复环第 1 轮（2026-12-08）：规则网格判据收紧（小时连续、分钟等差、且
// 分钟个数 × 步长 = 60）；小时区间步长超出 1–23 的按固定时间点回读；只跑一次的
// 时间段直接写起始；自定义模式日与周同时受限写「或」；补兜底与分支回归锁。
import { describe, it, expect } from 'vitest';
import {
  builderToRule,
  describeRecurrence,
  emptyBuilderModel,
  nextCronRun,
  nextRecurrenceRuns,
  parseCron,
  parseRecurrenceRule,
  ruleToBuilder,
  validateRecurrenceRule,
} from '../../src/main/task/recurrence-rule';
import type { BuilderModel } from '../../src/main/task/recurrence-rule';

describe('parseCron（设计 R2）', () => {
  it('通行写法全部可解析', () => {
    expect(parseCron('0 8-18/2 * * 1-5')).toMatchObject({
      ok: true, fields: { minutes: [0], hours: [8, 10, 12, 14, 16, 18], daysOfMonth: null, months: null, daysOfWeek: [1, 2, 3, 4, 5] },
    });
    expect(parseCron('*/15 9,12 1,15 3-5 MON-FRI')).toEqual({
      ok: true,
      expression: '*/15 9,12 1,15 3-5 1-5',
      fields: { minutes: [0, 15, 30, 45], hours: [9, 12], daysOfMonth: [1, 15], months: [3, 4, 5], daysOfWeek: [1, 2, 3, 4, 5] },
    });
    expect(parseCron('0 0 * * 7')).toMatchObject({ ok: true, fields: { daysOfWeek: [0] } });
    expect(parseCron('  30   8  * * *  ')).toMatchObject({ ok: true, expression: '30 8 * * *' });
  });
  it('归一：列表排序去重、缩写转数字、7 转 0', () => {
    const once = parseCron('0,30,0 18,8-10 * * SUN,SAT');
    expect(once).toMatchObject({ ok: true, expression: '0,30 8-10,18 * * 0,6' });
  });
  it.each([
    ['0 9 * *', '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['0 9 L * *', '第 3 段（日）里有不支持的写法「L」'],
    ['0 9 W * *', '第 3 段（日）里有不支持的写法「W」'],
    ['0 9 1W * *', '第 3 段（日）里有不支持的写法「1W」'],
    ['0 9 ? * *', '第 3 段（日）里有不支持的写法「?」'],
    ['0 9 1#2 * *', '第 3 段（日）里有不支持的写法「1#2」'],
    ['* 9 MON * *', '第 3 段（日）里有不支持的写法「MON」'],
    ['* * DEC * *', '第 3 段（日）里有不支持的写法「DEC」'],
    ['* * * sat *', '第 4 段（月）里有不支持的写法「sat」'],
    ['* * * constructor *', '第 4 段（月）里有不支持的写法「constructor」'],
    ['* * * __proto__ *', '第 4 段（月）里有不支持的写法「__proto__」'],
    ['* * * * constructor', '第 5 段（星期）里有不支持的写法「constructor」'],
    ['* * * * __proto__', '第 5 段（星期）里有不支持的写法「__proto__」'],
    ['0 0 * * constructor-SUN', '第 5 段（星期）里有不支持的写法「constructor-SUN」'],
    ['0 25 * * *', '小时 25 超出 0–23'],
    ['* * * * 8', '星期 8 超出 0–7'],        // 星期段端点接受 0–7，报错范围与判定域同口径
    ['0 9 1-32 * *', '日的区间 1–32 超出 1–31'],
    ['* * * * 5-9', '星期的区间 5–9 超出 0–7'],
    ['* * * * SUN-8', '星期的区间 7–8 超出 0–7'],   // 越界检查先于首端点按 0 重试
    ['*/0 * * * *', '步长需大于 0'],
    ['0 9-17/0 * * *', '步长需大于 0'],
    ['*/1000000000000000000000 * * * *', '步长超出支持的范围'],
    ['0 22-9 * * *', '小时的区间 22–9 需从小到大'],
    ['* * * * FRI-MON', '星期的区间 5–1 需从小到大'],   // 首端点不是 7，不重试
  ])('非法输入 %s → 人话报错', (input, error) => {
    expect(parseCron(input)).toEqual({ ok: false, error });
  });
});

describe('parseCron（R2 写法矩阵——评审补齐）', () => {
  it('步长写法：星号步长 / a/n / 列表里的带步长区间', () => {
    expect(parseCron('*/10 0 * * *')).toMatchObject({ ok: true, fields: { minutes: [0, 10, 20, 30, 40, 50] } });
    expect(parseCron('50/10 0 * * *')).toMatchObject({ ok: true, expression: '50/10 0 * * *', fields: { minutes: [50] } });
    expect(parseCron('0 8-12/2,18 * * *')).toMatchObject({ ok: true, expression: '0 8-12/2,18 * * *', fields: { hours: [8, 10, 12, 18] } });
    expect(parseCron('0 12 * * 7/2')).toMatchObject({ ok: true, expression: '0 12 * * 0/2', fields: { daysOfWeek: [0, 2, 4, 6] } });
  });
  it('月份缩写与大小写不敏感（缩写转数字）', () => {
    expect(parseCron('* * * MAR-MAY *')).toMatchObject({ ok: true, expression: '* * * 3-5 *', fields: { months: [3, 4, 5] } });
    expect(parseCron('* * * MAY *')).toMatchObject({ ok: true, expression: '* * * 5 *', fields: { months: [5] } });
    expect(parseCron('30 8 * * sun')).toMatchObject({ ok: true, expression: '30 8 * * 0', fields: { daysOfWeek: [0] } });
    expect(parseCron('* * * * Sat')).toMatchObject({ ok: true, expression: '* * * * 6', fields: { daysOfWeek: [6] } });
  });
  it('分钟 / 小时裸 * 展开成全段；日 / 月 / 星期裸 * 记 null', () => {
    const allMinutes = Array.from({ length: 60 }, (_, i) => i);
    const allHours = Array.from({ length: 24 }, (_, i) => i);
    expect(parseCron('* * * * *')).toEqual({
      ok: true,
      expression: '* * * * *',
      fields: { minutes: allMinutes, hours: allHours, daysOfMonth: null, months: null, daysOfWeek: null },
    });
  });
  it('星期数值域 0–7：单值 7→0；区间端点 7 原样保留、展开值映射成 0', () => {
    expect(parseCron('0 12 * * 0-7')).toMatchObject({ ok: true, expression: '0 12 * * 0-7', fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    expect(parseCron('* * * * 6-7')).toMatchObject({ ok: true, expression: '* * * * 6-7', fields: { daysOfWeek: [0, 6] } });
    expect(parseCron('* * * * SAT-SUN')).toMatchObject({ ok: true, expression: '* * * * 6-7', fields: { daysOfWeek: [0, 6] } });
    expect(parseCron('* * * * MON-SUN')).toMatchObject({ ok: true, expression: '* * * * 1-7', fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    expect(parseCron('* * * * 5-7')).toMatchObject({ ok: true, expression: '* * * * 5-7', fields: { daysOfWeek: [0, 5, 6] } });
  });
  it('星期区间首端点为 7 且方向不对 → 按 0 重试一次（SUN-MON = 周日和周一）', () => {
    expect(parseCron('* * * * SUN-MON')).toMatchObject({ ok: true, expression: '* * * * 0-1', fields: { daysOfWeek: [0, 1] } });
    expect(parseCron('* * * * 7-1')).toMatchObject({ ok: true, expression: '* * * * 0-1', fields: { daysOfWeek: [0, 1] } });
    expect(parseCron('* * * * 7-6')).toMatchObject({ ok: true, expression: '* * * * 0-6', fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    expect(parseCron('* * * * 7-0')).toMatchObject({ ok: true, expression: '* * * * 0-0', fields: { daysOfWeek: [0] } });
    // 不触发重试时端点的 7 原样保留（既有裁定）
    expect(parseCron('* * * * 7-7')).toMatchObject({ ok: true, expression: '* * * * 7-7', fields: { daysOfWeek: [0] } });
    expect(parseCron('* * * * SAT-SUN')).toMatchObject({ ok: true, expression: '* * * * 6-7', fields: { daysOfWeek: [0, 6] } });
    expect(parseCron('* * * * MON-SUN')).toMatchObject({ ok: true, expression: '* * * * 1-7', fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
    expect(parseCron('* * * * 0-7')).toMatchObject({ ok: true, expression: '* * * * 0-7', fields: { daysOfWeek: [0, 1, 2, 3, 4, 5, 6] } });
  });
});

describe('parseCron 幂等（合法输入全量回归）', () => {
  it.each([
    '0 8-18/2 * * 1-5',
    '*/15 9,12 1,15 3-5 MON-FRI',
    '0,30,0 18,8-10 * * SUN,SAT',
    '0 12 * * 0-7',
    '* * * * 6-7',
    '* * * * SAT-SUN',
    '* * * * MON-SUN',
    '* * * * 5-7',
    '* * * * SUN-MON',
    '* * * * 7-1',
    '* * * * 7-6',
    '* * * * 7-0',
    '* * * * 7-7',
    '*/10 0 * * *',
    '50/10 0 * * *',
    '* * * MAR-MAY *',
    '* * * MAY *',
    '30 8 * * sun',
    '* * * * Sat',
    '0 0 * * 7',
    '  30   8  * * *  ',
    '5-5 8,9,10 * * *',
    '50/10 */3 * MAY sat',
    '0 8-12/2,18 * * *',
    '0 12 * * 7/2',
    '01,02 03-04/2 * * 7',
    '* * * * *',
  ])('归一结果再归一一次不变：%s', (input) => {
    const once = parseCron(input);
    expect(once.ok, input).toBe(true);
    if (once.ok) expect(parseCron(once.expression), input).toEqual(once);
  });
});

describe('nextCronRun / parseRecurrenceRule / nextRecurrenceRuns（设计 R3）', () => {
  const at = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();
  it('用户例子：周一 08:30 起算 → 当天 10:00；周一 19:30 起算 → 周二 08:00', () => {
    expect(nextCronRun(at(2026, 12, 7, 8, 30), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 7, 10));
    expect(nextCronRun(at(2026, 12, 7, 19, 30), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 8, 8));
  });
  it('严格晚于：恰在匹配时刻上起算 → 取下一个（周五 18:00 → 周一 08:00）', () => {
    expect(nextCronRun(at(2026, 12, 11, 18), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 14, 8));
  });
  it('跨周末、跨月、闰日', () => {
    expect(nextCronRun(at(2026, 12, 11, 10), '0 9 * * 1-5')).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun(at(2026, 2, 1), '0 9 31 * *')).toBe(at(2026, 3, 31, 9));
    expect(nextCronRun(at(2026, 3, 1), '0 0 29 2 *')).toBe(at(2028, 2, 29));
  });
  it('日与周同时受限取「或」；时刻 = 分钟集合 × 小时集合', () => {
    expect(nextCronRun(at(2026, 12, 7), '0 9 15 * 1')).toBe(at(2026, 12, 7, 9));      // 周一命中（不是 15 号）
    expect(nextCronRun(at(2026, 12, 7, 9, 1), '0 9 15 * 1')).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun(at(2026, 12, 7, 8, 1), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 8, 15));   // 起算点在首个分钟值之前
    expect(nextCronRun(at(2026, 12, 7, 8, 41), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 8, 45));  // 同小时内取后一个分钟值
    expect(nextCronRun(at(2026, 12, 7, 8, 46), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 12, 15));
  });
  it('每分钟的规则与 5 年无解', () => {
    expect(nextCronRun(at(2026, 12, 7, 8, 30), '* * * * *')).toBe(at(2026, 12, 7, 8, 31));
    expect(nextCronRun(at(2026, 1, 1), '0 0 31 2 *')).toBeNull();
    expect(nextCronRun(NaN, '0 9 * * *')).toBeNull(); // from 非有限数
  });
  it('nextRecurrenceRuns：cron 接连取几个；间隔从 from 起算；非法为空', () => {
    expect(nextRecurrenceRuns('cron:0 9 * * 1-5', at(2026, 12, 11, 10), 3))
      .toEqual([at(2026, 12, 14, 9), at(2026, 12, 15, 9), at(2026, 12, 16, 9)]);
    expect(nextRecurrenceRuns('every:30m', 1000, 2)).toEqual([1000 + 30 * 60_000, 1000 + 60 * 60_000]);
    expect(nextRecurrenceRuns('???', 1000, 2)).toEqual([]);
    // 控制会话点名的守卫：count 非正整数 / from 非有限数一律空数组
    expect(nextRecurrenceRuns('every:30m', 1000, 0)).toEqual([]);
    expect(nextRecurrenceRuns('every:30m', 1000, 1.5)).toEqual([]);
    expect(nextRecurrenceRuns('every:30m', 1000, NaN)).toEqual([]);
    expect(nextRecurrenceRuns('every:30m', NaN, 2)).toEqual([]);
  });
  it('parseRecurrenceRule：三族 + 旧编码换算', () => {
    expect(parseRecurrenceRule('every:30m')).toEqual({ family: 'interval', everyN: 30, unit: 'm' });
    expect(parseRecurrenceRule('cron:0 9 * * 1')).toEqual({ family: 'cron', expression: '0 9 * * 1' });
    expect(parseRecurrenceRule('daily@09:00')).toEqual({ family: 'cron', expression: '0 9 * * *' });
    expect(parseRecurrenceRule('daily@09:60')).toBeNull(); // 换算后分钟越界，由 parseCron 拒绝
    expect(parseRecurrenceRule('weekly@1,09:00')).toEqual({ family: 'cron', expression: '0 9 * * 1' });
    expect(parseRecurrenceRule(null)).toBeNull();
    expect(parseRecurrenceRule('???')).toBeNull();
    // 非字符串与「无法识别」同路径返回 null（模块承诺全程不抛错，入口先按类型挡下）
    expect(parseRecurrenceRule(42 as unknown as string)).toBeNull();
    expect(parseRecurrenceRule(3.14 as unknown as string)).toBeNull();
    expect(parseRecurrenceRule('weekly@7,09:00')).toBeNull(); // 星期只认 0–6（与旧实现同值域）
    // 间隔 / 步长非安全整数：写侧报人话、读侧判 null（两侧值域由同一份判定保持相等）
    expect(parseRecurrenceRule('every:1000000000000000000000m')).toBeNull();
    expect(parseRecurrenceRule('cron:*/1000000000000000000000 * * * *')).toBeNull();
    expect(parseRecurrenceRule('every:9007199254740991m')).toBeNull(); // 安全整数，但 × 单位毫秒超 Date 上限
  });
  it('夏令时：不存在的 02:30 顺延到 03:30，重复的 01:30 取先出现的一次（西四区）', () => {
    const prev = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const spring = nextCronRun(at(2026, 3, 8), '30 2 * * *')!;
      expect(new Date(spring).getUTCHours()).toBe(7);        // 03:30 EDT
      const autumn = nextCronRun(at(2026, 11, 1), '30 1 * * *')!;
      expect(new Date(autumn).getUTCHours()).toBe(5);        // 01:30 EDT（不是 06:30Z 的那一次）
    } finally {
      if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
    }
  });
  it('夏令时半小时换挡：钟面→时刻映射不单调，取严格晚于 from 的最小候选（豪勋爵岛）', () => {
    const prev = process.env.TZ;
    process.env.TZ = 'Australia/Lord_Howe';
    try {
      // 2026-10-04 02:00→02:30（+30min），钟面→时刻映射不单调：02:29（不存在）
      // 构造映射 15:59Z、02:30（存在）= 15:30Z。起算点取换挡前真实存在的
      // 01:59 std（15:29Z）——评审原拟的 02:25 落在缺口里，会被顺延成 15:55Z，
      // 已越过 15:30Z，「严格晚于 from」就轮不到 02:30 了。升序首个命中会返回
      // 15:59Z（02:59），最小候选才是 02:30。
      expect(nextCronRun(at(2026, 10, 4, 1, 59), '29,30 2 * * *')).toBe(new Date(2026, 9, 4, 2, 30).getTime());
    } finally {
      if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
    }
  });
});

const UNRECOGNIZED = '无法识别的循环规则：按时间点重复请写 5 段 cron 表达式（分 时 日 月 周），按间隔重复请写成 every:30m 这样的形式';

describe('validateRecurrenceRule（设计 R1 / R2 / R5）', () => {
  const NOW = new Date(2026, 0, 1).getTime();
  it('空白与缺省 → 不重复', () => {
    for (const v of [null, undefined, '', '   ']) expect(validateRecurrenceRule(v, NOW)).toEqual({ ok: true, rule: null });
  });
  it('三族都接受，并归一成应入库的形态', () => {
    expect(validateRecurrenceRule('every:30m', NOW)).toEqual({ ok: true, rule: 'every:30m' });
    expect(validateRecurrenceRule('0 8-18/2 * * 1-5', NOW)).toEqual({ ok: true, rule: 'cron:0 8-18/2 * * 1-5' });
    expect(validateRecurrenceRule('cron:0 9 * * MON-FRI', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * 1-5' });
    expect(validateRecurrenceRule('daily@09:00', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * *' });
    expect(validateRecurrenceRule('weekly@1,09:00', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * 1' });
  });
  it('归一后的串再校验一次不变；去前导零；先 trim 再匹配', () => {
    for (const input of ['every:30m', '0 8-18/2 * * 1-5', 'cron:0 9 * * MON-FRI', 'daily@09:00', 'weekly@1,09:00', 'every:00030m', '  every:2h  ']) {
      const once = validateRecurrenceRule(input, NOW);
      expect(once.ok && validateRecurrenceRule(once.rule, NOW)).toEqual(once);
    }
    expect(validateRecurrenceRule('every:00030m', NOW)).toEqual({ ok: true, rule: 'every:30m' });
  });
  it.each([
    ['每周一', UNRECOGNIZED],
    ['every:0m', '间隔需大于 0'],
    ['every:30x', UNRECOGNIZED],
    ['daily@25:00', '小时 25 超出 0–23'],
    ['0 0 31 2 *', '这条规则在未来 5 年内没有运行时间'],
    ['0 9 * *', '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['every:1000000000000000000000m', '间隔数值超出支持的范围'],
    ['every:9007199254740991m', '间隔数值超出支持的范围'],   // 是安全整数，但乘上单位毫秒数已超出 Date 的上限
    ['*/1000000000000000000000 * * * *', '步长超出支持的范围'],
    ['0 9 ? * *', '第 3 段（日）里有不支持的写法「?」'],
    ['0 9 1#2 * *', '第 3 段（日）里有不支持的写法「1#2」'],
    ['daily', UNRECOGNIZED],
    ['every 30m', UNRECOGNIZED],
    ['@daily', UNRECOGNIZED],
    [42, '循环规则需为字符串'],
  ])('非法输入 %s → 人话报错', (input, error) => {
    expect(validateRecurrenceRule(input, NOW)).toEqual({ ok: false, error });
  });
});

describe('ruleToBuilder / builderToRule（设计 R4）', () => {
  const userCase = 'cron:0 8-18/2 * * 1-5';
  it('用户例子：回读成「每周 + 工作日 + 时间段」，再生成回去是同一条', () => {
    const m = ruleToBuilder(userCase);
    expect(m).toMatchObject({ mode: 'weekly', weekdays: [1, 2, 3, 4, 5], timeKind: 'window', windowStart: '08:00', windowEveryHours: 2, windowEnd: '18:00' });
    expect(builderToRule(m)).toEqual({ ok: true, rule: userCase });
  });
  it.each([
    ['cron:0 9 * * *', { mode: 'daily', timeKind: 'points', hours: [9], minutes: [0] }],
    ['cron:0 9,12,18 * * *', { mode: 'daily', timeKind: 'points', hours: [9, 12, 18], minutes: [0] }],
    ['cron:30 8,10,12 * * 0,6', { mode: 'weekly', weekdays: [0, 6], timeKind: 'points' }],
    ['cron:0 9 1,15 * *', { mode: 'monthly', monthDays: [1, 15], timeKind: 'points' }],
    ['cron:0 0 1 1 *', { mode: 'custom', expression: '0 0 1 1 *' }],
    ['cron:0 8-18/24 * * *', { mode: 'daily', timeKind: 'points', hours: [8], minutes: [0] }],   // 步长超出 1–23，不回读成时间段
    ['cron:0 9 1 * 1', { mode: 'custom' }],                                       // 日与周同时受限
    ['daily@09:00', { mode: 'daily', timeKind: 'points', hours: [9], minutes: [0] }],   // 旧编码回填
    ['every:30m', { mode: 'interval', everyN: 30, unit: 'm' }],
    ['???', { mode: 'custom', expression: '???' }],                              // 库里的坏规则原样露出
  ])('回读 %s', (rule, expected) => {
    expect(ruleToBuilder(rule)).toMatchObject(expected);
  });
  it('非字符串入参不抛错：入口按空串兜底，与 null 同形（全程不抛错的承诺）', () => {
    expect(() => ruleToBuilder(42 as unknown as string)).not.toThrow();
    expect(ruleToBuilder(42 as unknown as string)).toEqual(ruleToBuilder(null));
  });
  it.each([
    'cron:0 9 * * *', 'cron:0 9,12,18 * * *', 'cron:0 9 * * 1-5', 'cron:0 9 1,15 * *',
    'cron:0,30 9,18 * * *', 'cron:30 8-17/2 * * 1-5', 'cron:0 8-18 * * *', 'every:2h',
  ])('生成 → 回读 → 再生成，逐形状稳定：%s', (rule) => {
    expect(builderToRule(ruleToBuilder(rule))).toEqual({ ok: true, rule });
  });
  it('模型级幂等：回读 → 生成 → 再回读，模型不变', () => {
    for (const rule of ['cron:0 9,12,18 * * *', 'cron:0 8-18/2 * * 1-5', 'cron:0 9 1,15 * *', 'cron:0 8-18/24 * * *', 'every:2h']) {
      const once = ruleToBuilder(rule);
      const again = builderToRule(once);
      expect(again.ok && ruleToBuilder(again.rule)).toEqual(once);
    }
  });
  it.each<[Partial<BuilderModel>, string]>([
    [{ mode: 'weekly' }, '请至少选择一个星期'],
    [{ mode: 'monthly' }, '请至少选择一个日期'],
    [{ mode: 'daily' }, '请至少选择一个小时'],
    [{ mode: 'daily', hours: [9] }, '请至少选择一个分钟'],
    [{ mode: 'daily', timeKind: 'window', windowStart: '08:00', windowEveryHours: 0, windowEnd: '18:00' }, '每隔的小时数需为 1–23 的整数'],
    [{ mode: 'daily', timeKind: 'window', windowStart: '08:30', windowEveryHours: 2, windowEnd: '08:00' }, '结束时间需晚于第一次运行'],
    [{ mode: 'custom', expression: '0 25 * * *' }, '小时 25 超出 0–23'],
    [{ mode: 'custom', expression: '' }, '请输入 cron 表达式（分 时 日 月 周）'],
  ])('不完整的模型报人话错误：%j', (patch, error) => {
    expect(builderToRule({ ...emptyBuilderModel('daily'), ...patch })).toEqual({ ok: false, error });
  });
  it('固定时间点是小时 × 分钟；时间段按截止线收口', () => {
    expect(builderToRule({ ...emptyBuilderModel('daily'), hours: [9, 18], minutes: [0, 30] })).toEqual({ ok: true, rule: 'cron:0,30 9,18 * * *' });
    expect(builderToRule({ ...emptyBuilderModel('daily'), timeKind: 'window', windowStart: '08:30', windowEveryHours: 2, windowEnd: '17:00' }))
      .toEqual({ ok: true, rule: 'cron:30 8-16/2 * * *' });       // 截止 17:00 早于 17:30 → 小时区间止于 16
  });
});

describe('describeRecurrence（设计 R9、附录 A）', () => {
  it.each([
    ['cron:0 9 * * *', '每天 09:00'],
    ['cron:0 9,12,18 * * *', '每天 09:00、12:00、18:00'],
    ['cron:0 8-18/2 * * 1-5', '周一到周五 08:00–18:00，每 2 小时运行'],
    ['cron:30 8-17/2 * * 1-5', '周一到周五 08:30–16:30，每 2 小时运行'],
    ['cron:0 8-18 * * *', '每天 08:00–18:00，每小时运行'],
    ['cron:0 8-9/2 * * *', '每天 08:00'],                                  // 只跑一次的时间段
    ['cron:0,20 9,10 * * *', '每天 09:00、09:20、10:00、10:20'],           // 分钟没铺满整小时，不是网格
    ['cron:10,40 9,10 * * *', '每天 09:10–10:40，每 30 分钟'],
    ['cron:0 8-18/24 * * *', '每天 08:00'],                                // 步长超出界面范围的区间按固定时间点回读
    ['cron:0 9 * * 0-6', '每天 09:00'],                                    // 全选 7 天
    ['cron:* * * * *', '每 1 分钟'],
    ['cron:0 9 1 * 1', '1 号或周一 09:00'],                                // 日与周同时受限，引擎取或
    ['cron:0 9 * * 0,6', '每周六、周日 09:00'],
    ['cron:0 9 1,15 * *', '每月 1 号、15 号 09:00'],
    ['cron:*/10 * * * *', '每 10 分钟'],
    ['cron:0,30 9-18 * * *', '每天 09:00–18:30，每 30 分钟'],
    ['cron:0 0 1 1 *', '1 月 1 号 00:00'],
    ['cron:15,45 8,12 * * 1-5', '周一到周五 08:15、08:45、12:15、12:45'],
    ['every:30m', '每 30 分钟'],                 // 与现状逐字一致（存量展示不变）
    ['daily@09:00', '每天 09:00'],
    ['weekly@1,09:00', '每周一 09:00'],
    ['???', '???'],
  ])('%s → %s', (rule, text) => {
    expect(describeRecurrence(rule)).toBe(text);
  });
});

describe('回归锁（修复环第 1 轮补充：兜底、错误分支、生成侧排序与「等 N 个时刻」）', () => {
  it('回读兜底：null 与空白 → once；带 cron: 前缀的坏规则原样露出', () => {
    expect(ruleToBuilder(null)).toEqual(emptyBuilderModel('once'));
    expect(ruleToBuilder('  ')).toEqual(emptyBuilderModel('once'));
    expect(ruleToBuilder('cron:0 25 * * *')).toMatchObject({ mode: 'custom', expression: '0 25 * * *' });
  });
  it('连续小时的固定时间点不判成时间段（小时段是列表不是区间）', () => {
    expect(ruleToBuilder('cron:0 9,10,11 * * *')).toMatchObject({ mode: 'daily', timeKind: 'points', hours: [9, 10, 11], minutes: [0] });
  });
  it.each<[Partial<BuilderModel>, string]>([
    [{ mode: 'interval', everyN: 0 }, '间隔需为大于 0 的整数'],
    [{ mode: 'interval', everyN: 1.5 }, '间隔需为大于 0 的整数'],
    [{ mode: 'daily', timeKind: 'window', windowStart: '8:0', windowEveryHours: 1, windowEnd: '18:00' }, '时间格式需为 HH:mm'],
    [{ mode: 'custom', expression: 'every:30m' }, '请输入 cron 表达式（分 时 日 月 周）'],
  ])('错误分支补锁：%j → %s', (patch, error) => {
    expect(builderToRule({ ...emptyBuilderModel('daily'), ...patch })).toEqual({ ok: false, error });
  });
  it('生成侧：日期与星期排序去重、连续段压缩', () => {
    expect(builderToRule({ ...emptyBuilderModel('monthly'), monthDays: [31, 1, 15], hours: [9], minutes: [0] })).toEqual({ ok: true, rule: 'cron:0 9 1,15,31 * *' });
    expect(builderToRule({ ...emptyBuilderModel('weekly'), weekdays: [4, 1, 3, 2, 5], hours: [9], minutes: [0] })).toEqual({ ok: true, rule: 'cron:0 9 * * 1-5' });
    expect(builderToRule({ ...emptyBuilderModel('weekly'), weekdays: [0, 1, 2, 3, 4, 5, 6], hours: [9], minutes: [0] })).toEqual({ ok: true, rule: 'cron:0 9 * * 0-6' });
  });
  it('摘要兜底与「等 N 个时刻」分支', () => {
    expect(describeRecurrence('cron:*/1 * * * *')).toBe('每 1 分钟');          // 星号步长的步长 1
    expect(describeRecurrence('cron:0 9 * * 0,1')).toBe('周日到周一 09:00');   // 跨周末循环段（两个值不带「每」）
    expect(describeRecurrence('cron:0 9 * * 6,0,1')).toBe('周六到周一 09:00'); // 跨周末循环段（三个值）
    expect(describeRecurrence('cron:0,5,15,30,45 9,10,11 * * *'))
      .toBe('每天 09:00、09:05、09:15、09:30、09:45、10:00 等 15 个时刻');     // 分钟不等差 → 超过 6 个报总数
  });
});
