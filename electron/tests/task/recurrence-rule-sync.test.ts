// electron/tests/task/recurrence-rule-sync.test.ts
// 镜像同步锁（先例 board-columns-sync.test.ts）：renderer/src/lib/recurrence-rule.ts 是
// electron/src/main/task/recurrence-rule.ts 的整文件复制（仅头注释不同）。两道锁：
// ① 去掉行首 // 注释行后源码逐字相同（缩进注释、行尾注释、JSDoc 都参与比对）——
// 任何单边改动立刻红；② 同一张用例表跑两侧实现结果相同。
// 路径解析照 runner-lookup-lock.test.ts 的写法（path.resolve(__dirname, …) + readFileSync）。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import * as main from '../../src/main/task/recurrence-rule';
import * as renderer from '../../../renderer/src/lib/recurrence-rule';

const stripComments = (rel: string): string =>
  fs.readFileSync(path.resolve(__dirname, rel), 'utf8').split('\n').filter((l) => !l.startsWith('//')).join('\n').trim();

describe('recurrence-rule 镜像同步（electron ↔ renderer）', () => {
  it('导出名单一致，去掉行首 // 注释行后源码逐字相同', () => {
    expect(Object.keys(renderer).sort()).toEqual(Object.keys(main).sort());
    expect(stripComments('../../../renderer/src/lib/recurrence-rule.ts')).toBe(stripComments('../../src/main/task/recurrence-rule.ts'));
  });
  const RULES: Array<string | null> = [
    null,
    'every:30m',
    'daily@09:00',
    'weekly@1,09:00',
    'cron:0 9 * * *',
    'cron:0 8-18/2 * * 1-5',
    'cron:0 0 1 1 *',
    'cron:0 9 1 * *',      // 每月模式
    '???',
    '0 9 * * *',           // 裸输入（写入口三分支之一）
    '*/10 * * * *',
    'every:0m',            // 间隔越界
    'cron:99 9 * * *',     // cron 越界
  ];
  it('同一张用例表：校验 / 摘要 / 回读 / 推算 四个面结果相同', () => {
    for (const rule of RULES) {
      const text = rule ?? '';
      expect(renderer.validateRecurrenceRule(rule)).toEqual(main.validateRecurrenceRule(rule));
      expect(renderer.describeRecurrence(text)).toBe(main.describeRecurrence(text));
      expect(renderer.ruleToBuilder(rule)).toEqual(main.ruleToBuilder(rule));
      expect(renderer.nextRecurrenceRuns(text, 1_700_000_000_000, 3)).toEqual(main.nextRecurrenceRuns(text, 1_700_000_000_000, 3));
    }
  });
  it('builderToRule：同一组界面模型两侧结果相同', () => {
    // 按入参形状（BuilderModel）构造：间隔 / 每周固定时间点 / 每天时间段各一个。
    // 两侧各用本侧模块的 emptyBuilderModel 构造，连默认值的漂移也一并盖上
    const makeModels = (empty: typeof main.emptyBuilderModel): Array<main.BuilderModel> => [
      { ...empty('interval'), everyN: 30, unit: 'm' },
      { ...empty('weekly'), weekdays: [1, 3, 5], hours: [9], minutes: [0] },
      { ...empty('daily'), timeKind: 'window', windowStart: '08:00', windowEveryHours: 2, windowEnd: '18:00' },
    ];
    const mainModels = makeModels(main.emptyBuilderModel);
    const rendererModels = makeModels(renderer.emptyBuilderModel);
    for (let i = 0; i < mainModels.length; i += 1) {
      expect(renderer.builderToRule(rendererModels[i]!)).toEqual(main.builderToRule(mainModels[i]!));
    }
  });
});
