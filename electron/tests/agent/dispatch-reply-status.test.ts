// electron/tests/agent/dispatch-reply-status.test.ts
//
// 派发回执状态判定纯函数（设计稿 D12）测试：
//   - 判定表 6 行（adjudication → needs_input 优先；failed/aborted → failed；
//     hasFinalText → completed；兜底 → failed）
//   - 接线锁：runtime-entry 注入 signalTaskFailure 并经 resolveDispatchReplyStatus
//     取回执状态——摘掉接线该锁必红（状态静默回退旧语义不报错）
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { resolveDispatchReplyStatus } from '../../src/main/agent/dispatch-reply-status';

describe('resolveDispatchReplyStatus', () => {
  it.each([
    [
      { adjudication: true, failed: false, aborted: false, hasFinalText: true },
      'needs_input',
    ],
    [
      // 今天错报 completed 的那一行：回合内调过 fail_task（任务已落 failed），
      // 回执却因终文非空按 completed 投递——主 agent 收到「已完成」
      { adjudication: false, failed: true, aborted: false, hasFinalText: true },
      'failed',
    ],
    [
      { adjudication: false, failed: true, aborted: true, hasFinalText: false },
      'failed',
    ],
    [
      { adjudication: false, failed: false, aborted: true, hasFinalText: true },
      'failed',
    ],
    [
      { adjudication: false, failed: false, aborted: false, hasFinalText: true },
      'completed',
    ],
    [
      { adjudication: false, failed: false, aborted: false, hasFinalText: false },
      'failed',
    ],
  ] as const)('%o → %s', (input, expected) => {
    expect(resolveDispatchReplyStatus(input)).toBe(expected);
  });

  it('接线锁：runtime-entry 注入 signalTaskFailure 并经 resolveDispatchReplyStatus 取回执状态', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/agent/runtime-entry.ts'),
      'utf8',
    );
    expect(src).toMatch(/signalTaskFailure:/);
    expect(src).toMatch(/resolveDispatchReplyStatus\(\{/);
  });
});
