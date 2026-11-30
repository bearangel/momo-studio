// electron/tests/task/human-answer-shared.test.ts
//
// 【人工答复】正文构造（2026-11-30 问题卡单选/多选与自由作答）：
//   - 未选任何候选项、只写文本 → 「回答：…（未采用候选项）」——agent 不得再把
//     用户自己的想法当成某个候选项的补充说明
//   - 有选项但已选 → 维持「已选 + 附言」
//   - manual_action / tool_gate 的附言语义不变（completed / decision 仍在）
//   - hasQuestionOptions 决定是否追加「未采用候选项」后缀（无选项的问题不加）
import { describe, it, expect } from 'vitest';
import {
  humanAnswerBody,
  hasQuestionOptions,
} from '../../src/main/task/human-answer-shared';

describe('humanAnswerBody：未选任何候选项的自由作答', () => {
  it('只写文本 + 请求带过选项 → 回答 + 未采用候选项', () => {
    expect(humanAnswerBody('旧 token 是否兼容', { text: '直接切' }, { hasOptions: true })).toBe(
      '【人工答复】「旧 token 是否兼容」\n回答：直接切（未采用候选项）',
    );
  });

  it('只写文本 + 请求没有选项 → 回答，不追加后缀', () => {
    expect(humanAnswerBody('目标分支是哪个', { text: 'main' })).toBe(
      '【人工答复】「目标分支是哪个」\n回答：main',
    );
  });

  it('已选一项 + 附言 → 维持已选 + 附言（不改成回答）', () => {
    expect(
      humanAnswerBody('旧 token 是否兼容', { selected: ['keep'], text: '注意灰度' }, { hasOptions: true }),
    ).toBe('【人工答复】「旧 token 是否兼容」\n已选：keep\n附言：注意灰度');
  });

  it('已选多项 → 顿号连接', () => {
    expect(humanAnswerBody('检查项', { selected: ['lint', 'e2e'] }, { hasOptions: true })).toBe(
      '【人工答复】「检查项」\n已选：lint、e2e',
    );
  });
});

describe('humanAnswerBody：其他 kind 的附言语义不变', () => {
  it('manual_action（completed + text）→ 操作结果 + 附言', () => {
    const body = humanAnswerBody('执行迁移脚本', { completed: true, text: '已跑完，无报错' });
    expect(body).toContain('操作结果：已完成');
    expect(body).toContain('附言：已跑完，无报错');
    expect(body).not.toContain('回答：');
  });

  it('tool_gate（decision + text）→ 决定 + 附言', () => {
    const body = humanAnswerBody('允许写盘？', { decision: 'approve', text: '只此一次' });
    expect(body).toContain('决定：批准');
    expect(body).toContain('附言：只此一次');
    expect(body).not.toContain('回答：');
  });

  it('空答复 → 只有标题行', () => {
    expect(humanAnswerBody('确认一下', {})).toBe('【人工答复】「确认一下」');
  });

  it('超长文本仍截断到 500 字', () => {
    const body = humanAnswerBody('长答复', { text: 'x'.repeat(600) });
    expect(body.length).toBe(500);
  });
});

describe('hasQuestionOptions：options_json 是否含候选项', () => {
  it('null / 空数组 / 非法 JSON → false', () => {
    expect(hasQuestionOptions(null)).toBe(false);
    expect(hasQuestionOptions('')).toBe(false);
    expect(hasQuestionOptions('[]')).toBe(false);
    expect(hasQuestionOptions('{bad')).toBe(false);
    expect(hasQuestionOptions('{"id":"a"}')).toBe(false);
  });

  it('非空数组 → true', () => {
    expect(hasQuestionOptions(JSON.stringify([{ id: 'a', label: 'A' }]))).toBe(true);
  });
});
