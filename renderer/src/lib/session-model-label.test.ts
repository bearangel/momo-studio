// renderer/src/lib/session-model-label.test.ts
//
// 会话成员「模型行」的三态判定与派生文案（spec 2026-12-15-member-session-model-override §9.3 / §9.4 / §9.6）：
//   - 三态：有临时 → temp；无临时、成员配置里有 → follow；都没有 → unconfigured
//   - 旧载荷兼容（§8）：sessionModel / configuredModel 缺键按 null 处理，不崩
//   - 模型名为空（null / 空串）一律按「没有」——任务 10 评审口径，三处显示面共用一个判定点
//   - 派生：当前生效的模型引用（浮层打勾 / 默认展开的供应商用）、「恢复默认（…）」行文案、主智能体选取
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  modelLineState,
  effectiveModelRef,
  resetLabelOf,
  resetTitleOf,
  leaderOf,
  modelLabelOf,
  NO_MODEL_LABEL,
} from './session-model-label';

const TEMP = { providerId: 'p-oai', modelName: 'gpt-5.2' };
const CONFIGURED = { providerId: 'p-glm', modelName: 'glm-4.7' };

describe('modelLineState 三态', () => {
  it('有临时模型 → temp（模型名取临时模型，不看配置）', () => {
    expect(modelLineState(TEMP, CONFIGURED)).toEqual({ kind: 'temp', modelName: 'gpt-5.2' });
  });

  it('无临时、成员配置里有模型 → follow', () => {
    expect(modelLineState(null, CONFIGURED)).toEqual({ kind: 'follow', modelName: 'glm-4.7' });
  });

  it('都没有 → unconfigured', () => {
    expect(modelLineState(null, null)).toEqual({ kind: 'unconfigured' });
  });

  it('旧载荷缺键（undefined）→ 按 null 处理：unconfigured / follow', () => {
    expect(modelLineState(undefined, undefined)).toEqual({ kind: 'unconfigured' });
    expect(modelLineState(undefined, CONFIGURED)).toEqual({ kind: 'follow', modelName: 'glm-4.7' });
    expect(modelLineState(TEMP, undefined)).toEqual({ kind: 'temp', modelName: 'gpt-5.2' });
  });

  it('模型名为空串一律按「没有」（任务 10 评审口径）：空串的临时不算临时、空串的配置不算配置', () => {
    // 临时是空串 → 退回看配置
    expect(modelLineState({ providerId: 'p-oai', modelName: '' }, CONFIGURED)).toEqual({
      kind: 'follow',
      modelName: 'glm-4.7',
    });
    // 两者都是空串 → 未配置
    expect(modelLineState({ providerId: 'p-oai', modelName: '' }, { providerId: 'p-glm', modelName: '' })).toEqual(
      { kind: 'unconfigured' },
    );
    // 配置是空串、有临时 → temp
    expect(modelLineState(TEMP, { providerId: 'p-glm', modelName: '' })).toEqual({
      kind: 'temp',
      modelName: 'gpt-5.2',
    });
  });
});

describe('effectiveModelRef（当前生效的模型引用：临时优先）', () => {
  it('有临时 → 临时；无临时有配置 → 配置（保留 providerId）', () => {
    expect(effectiveModelRef(TEMP, CONFIGURED)).toEqual(TEMP);
    expect(effectiveModelRef(null, CONFIGURED)).toEqual(CONFIGURED);
  });

  it('都没有（含旧载荷缺键、空串）→ null', () => {
    expect(effectiveModelRef(null, null)).toBeNull();
    expect(effectiveModelRef(undefined, undefined)).toBeNull();
    expect(effectiveModelRef({ providerId: 'p-oai', modelName: '' }, { providerId: 'p-glm', modelName: '' })).toBeNull();
  });
});

describe('resetLabelOf（浮层「恢复默认」行文案）', () => {
  it('成员配置里有模型 →「恢复默认（跟随配置 X）」', () => {
    expect(resetLabelOf(CONFIGURED)).toBe('恢复默认（跟随配置 glm-4.7）');
  });

  it('成员未配置模型（null / 缺键 / 空串）→ 说明配置里没有模型，不输出「null」或空括号', () => {
    expect(resetLabelOf(null)).toBe('恢复默认（配置里没有模型）');
    expect(resetLabelOf(undefined)).toBe('恢复默认（配置里没有模型）');
    expect(resetLabelOf({ providerId: 'p-glm', modelName: '' })).toBe('恢复默认（配置里没有模型）');
  });
});

describe('resetTitleOf（芯片 ✕ 的 title；评审跟进：不再对 resetLabelOf 的结果做字符串手术）', () => {
  it('成员配置里有模型 →「恢复默认（X）」（没有「跟随配置」字样）', () => {
    expect(resetTitleOf(CONFIGURED)).toBe('恢复默认（glm-4.7）');
  });

  it('成员未配置模型 → 与浮层那一行同一句「恢复默认（配置里没有模型）」', () => {
    expect(resetTitleOf(null)).toBe('恢复默认（配置里没有模型）');
    expect(resetTitleOf({ providerId: 'p-glm', modelName: '' })).toBe('恢复默认（配置里没有模型）');
  });

  it('模型名里恰好含「跟随配置」四个字也不会被误删（逐字保留模型名）', () => {
    expect(resetTitleOf({ providerId: 'p-x', modelName: '跟随配置 2' })).toBe('恢复默认（跟随配置 2）');
    expect(resetLabelOf({ providerId: 'p-x', modelName: '跟随配置 2' })).toBe('恢复默认（跟随配置 跟随配置 2）');
  });
});

describe('leaderOf（主智能体选取：带 isLeader 的那个；没有 isLeader 时取第一个）', () => {
  const a = { instanceId: 'a', isLeader: false };
  const b = { instanceId: 'b', isLeader: true };
  const c = { instanceId: 'c', isLeader: false };

  it('有 isLeader → 取它（不按顺序）', () => {
    expect(leaderOf([a, b, c])?.instanceId).toBe('b');
    expect(leaderOf([c, a, b])?.instanceId).toBe('b');
  });

  it('没有 isLeader → 第一个成员；空清单 → null', () => {
    expect(leaderOf([a, c])?.instanceId).toBe('a');
    expect(leaderOf([])).toBeNull();
  });
});

describe('NO_MODEL_LABEL', () => {
  it('占位文案是「未配置」', () => {
    expect(NO_MODEL_LABEL).toBe('未配置');
  });
});

describe('modelLabelOf（成员生效 / 配置模型的显示名，单一口径）', () => {
  it('模型名非空 → 模型名；空串 / null / 缺键 / 模型名缺键 →「未配置」', () => {
    expect(modelLabelOf(CONFIGURED)).toBe('glm-4.7');
    expect(modelLabelOf({ providerId: 'p-glm', modelName: '' })).toBe(NO_MODEL_LABEL);
    expect(modelLabelOf(null)).toBe(NO_MODEL_LABEL);
    expect(modelLabelOf(undefined)).toBe(NO_MODEL_LABEL);
    // 模型名缺键（旧载荷 / 手工构造的残缺对象）
    const missingName: Partial<typeof CONFIGURED> = { providerId: 'p-glm' };
    expect(modelLabelOf(missingName as typeof CONFIGURED)).toBe(NO_MODEL_LABEL);
  });

  it('「未配置」的常量只在本模块一份：组件里不再自带 NO_MODEL_LABEL，也不写 `?.modelName ?? \'未配置\'`（空串会渲染成空白）', () => {
    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(abs);
        else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
          const src = fs.readFileSync(abs, 'utf8');
          if (/const\s+NO_MODEL_LABEL\s*=/.test(src) || /modelName\s*\?\?\s*['"]未配置['"]/.test(src)) {
            offenders.push(path.relative(root, abs));
          }
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
