// electron/tests/agent/dispatch-reply-status.test.ts
//
// 派发回执状态判定纯函数（设计稿 D12）测试：
//   - 判定表（adjudication → needs_input 优先；failed/aborted/terminated → failed；
//     hasFinalText → completed；兜底 → failed；同回合既裁决又失败取 needs_input）
//   - 接线锁（正则）：只锁 runtime-entry 的【传播点】——
//     `ctx.signalTaskFailure ? { signalTaskFailure: … } : {}` 这一行展开形态
//     （剥行注释后匹配——删掉或注释掉传播点该锁都必红）。【注入点】
//     （runCtx 组装处的 signalTaskFailure 回调）由回合级行为用例兜住——
//     见 tests/agent/adjudication-tool.test.ts「fail_task 的回合级回执状态锁」：
//     真实 runTaskChatLoop + mock LLM 产出 fail_task，断言 task_reply
//     status=failed（人为拆掉注入或传播任一行，该用例都会红在回执
//     错报 completed 上）。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { resolveDispatchReplyStatus } from '../../src/main/agent/dispatch-reply-status';

describe('resolveDispatchReplyStatus', () => {
  it.each([
    [
      { adjudication: true, failed: false, aborted: false, terminated: false, hasFinalText: true },
      'needs_input',
    ],
    [
      // 同回合既裁决又失败：裁决优先（裁决通道优先于失败通道）
      { adjudication: true, failed: true, aborted: false, terminated: false, hasFinalText: true },
      'needs_input',
    ],
    [
      // 今天错报 completed 的那一行：回合内调过 fail_task（任务已落 failed），
      // 回执却因终文非空按 completed 投递——主 agent 收到「已完成」
      { adjudication: false, failed: true, aborted: false, terminated: false, hasFinalText: true },
      'failed',
    ],
    [
      { adjudication: false, failed: true, aborted: true, terminated: false, hasFinalText: false },
      'failed',
    ],
    [
      { adjudication: false, failed: false, aborted: true, terminated: false, hasFinalText: true },
      'failed',
    ],
    [
      // 2026-12-09 循环检测：回合被强制终止、终文非空——此前按终文非空错报 completed
      { adjudication: false, failed: false, aborted: false, terminated: true, hasFinalText: true },
      'failed',
    ],
    [
      // 同回合既裁决又被循环检测终止：裁决优先（裁决通道优先于失败通道）
      { adjudication: true, failed: false, aborted: false, terminated: true, hasFinalText: true },
      'needs_input',
    ],
    [
      { adjudication: false, failed: false, aborted: false, terminated: false, hasFinalText: true },
      'completed',
    ],
    [
      { adjudication: false, failed: false, aborted: false, terminated: false, hasFinalText: false },
      'failed',
    ],
  ] as const)('%o → %s', (input, expected) => {
    expect(resolveDispatchReplyStatus(input)).toBe(expected);
  });

  it('接线锁：runtime-entry 把 ctx.signalTaskFailure 透传进工具 ctx，并经 resolveDispatchReplyStatus 取回执状态', () => {
    // 先剥行注释再匹配（write-path-consolidation 同法）：注释掉的传播行
    // 不算接线——否则「注释掉临时禁用」能骗过正则（拆线验证实录见修复报告）
    const src = stripLineComments(
      fs.readFileSync(path.resolve(__dirname, '../../src/main/agent/runtime-entry.ts'), 'utf8'),
    );
    // 传播点专属形态：doExecuteTool 组装 toolCtx 处的条件展开——写宽了
    // （如只匹配 signalTaskFailure:）会被注入行单独满足，删传播点照样绿
    expect(src).toMatch(
      /ctx\.signalTaskFailure \? \{ signalTaskFailure: ctx\.signalTaskFailure \} : \{\}/,
    );
    expect(src).toMatch(/resolveDispatchReplyStatus\(\{/);
  });
});

/** 剥掉行注释（// 至行尾）——注释掉的接线行不算锁的命中对象 */
function stripLineComments(src: string): string {
  return src
    .split('\n')
    .map((line) => {
      const idx = line.indexOf('//');
      return idx >= 0 ? line.slice(0, idx) : line;
    })
    .join('\n');
}
