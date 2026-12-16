// electron/tests/im/session-model-notice.test.ts
//
// 消息流提示行的文案（spec docs/specs/2026-12-15-member-session-model-override-design.md §9.7）：
// 切换和恢复默认时各落一条系统行，文案由纯函数生成——这里逐字锁定三种句式：
//   - 切换，来源模型相同：「本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）」
//   - 切换，来源模型不同：「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」
//   - 恢复默认：「本会话模型已恢复默认（Momo、Coder）」
// 纯函数：不触库、不推送——落库与推送（insertModelNotice / pushModelNotice）的用例在
// tests/im/set-model-override.test.ts 里走真实库。
import { describe, it, expect } from 'vitest';
import {
  formatModelSwitchNotice,
  formatModelRestoreNotice,
} from '../../src/main/im/session-model-notice';

describe('formatModelSwitchNotice（切换提示）', () => {
  it('单成员：「本会话模型：glm-4.7 → gpt-5.2（Momo）」', () => {
    expect(formatModelSwitchNotice([{ name: 'Momo', from: 'glm-4.7', to: 'gpt-5.2' }])).toBe(
      '本会话模型：glm-4.7 → gpt-5.2（Momo）',
    );
  });

  it('多成员、来源模型相同：「本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）」', () => {
    expect(
      formatModelSwitchNotice([
        { name: 'Momo', from: 'glm-4.7', to: 'gpt-5.2' },
        { name: 'Coder', from: 'glm-4.7', to: 'gpt-5.2' },
      ]),
    ).toBe('本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）');
  });

  it('多成员、来源模型不同：「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」', () => {
    expect(
      formatModelSwitchNotice([
        { name: 'Momo', from: 'glm-4.7', to: 'gpt-5.2' },
        { name: 'Coder', from: 'deepseek-chat', to: 'gpt-5.2' },
      ]),
    ).toBe('本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2');
  });

  it('三个成员来源不全相同：逐成员写，顺序与入参一致', () => {
    expect(
      formatModelSwitchNotice([
        { name: 'Momo', from: 'glm-4.7', to: 'gpt-5.2' },
        { name: 'Coder', from: 'deepseek-chat', to: 'gpt-5.2' },
        { name: 'Reviewer', from: 'glm-4.7', to: 'gpt-5.2' },
      ]),
    ).toBe('本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2；Reviewer glm-4.7 → gpt-5.2');
  });

  it('成员各自切到不同模型：即使来源相同也逐成员写（括号句式只表示「都切到同一个模型」）', () => {
    expect(
      formatModelSwitchNotice([
        { name: 'Momo', from: 'glm-4.7', to: 'gpt-5.2' },
        { name: 'Coder', from: 'glm-4.7', to: 'deepseek-chat' },
      ]),
    ).toBe('本会话模型：Momo glm-4.7 → gpt-5.2；Coder glm-4.7 → deepseek-chat');
  });

  it('有成员原先没有模型（from 为 null）：逐成员写法里标「未配置」，不输出 null 字样', () => {
    expect(
      formatModelSwitchNotice([
        { name: 'Momo', from: null, to: 'gpt-5.2' },
        { name: 'Coder', from: 'glm-4.7', to: 'gpt-5.2' },
      ]),
    ).toBe('本会话模型：Momo 未配置 → gpt-5.2；Coder glm-4.7 → gpt-5.2');
    expect(formatModelSwitchNotice([{ name: 'Momo', from: null, to: 'gpt-5.2' }])).toBe(
      '本会话模型：Momo 未配置 → gpt-5.2',
    );
  });

  it('空清单 → 空串（没有切换就不该有提示行，调用方据此不落行）', () => {
    expect(formatModelSwitchNotice([])).toBe('');
  });
});

describe('formatModelRestoreNotice（恢复默认提示）', () => {
  it('「本会话模型已恢复默认（Momo、Coder）」', () => {
    expect(formatModelRestoreNotice(['Momo', 'Coder'])).toBe('本会话模型已恢复默认（Momo、Coder）');
  });

  it('单成员：「本会话模型已恢复默认（Momo）」', () => {
    expect(formatModelRestoreNotice(['Momo'])).toBe('本会话模型已恢复默认（Momo）');
  });

  it('空清单 → 空串', () => {
    expect(formatModelRestoreNotice([])).toBe('');
  });
});
