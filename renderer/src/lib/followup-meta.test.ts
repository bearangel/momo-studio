// renderer/src/lib/followup-meta.test.ts
//
// 链内追问行判定（写侧单源：appendFollowupQuestionRow）的形状锁：
// system + taskId + parentStreamSessionId 才是追问；回执行/交接行 parent 恒空，
// 里程碑为顶层，owner / agent 行不是系统行。
import { describe, it, expect } from 'vitest';
import type { ImMessage } from '../ipc/types';
import { isFollowupQuestionRow } from './followup-meta';

function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'ses-1', sender: 'system', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: null, taskId: null, contextJson: null,
    createdAt: 0, updatedAt: 0, rowId: 1, ...overrides,
  };
}

describe('isFollowupQuestionRow', () => {
  it('system + taskId + parentStreamSessionId → 追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'f1', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '把结论展开成表格',
    }))).toBe(true);
  });

  it('回执行（parent 为空）不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'r1', taskId: 'T-1', body: '【dispatch 回执自动送达】任务链 T-1（第 1 轮）已完成。',
      contextJson: JSON.stringify({ kind: 'receipt', taskId: 'T-1', round: 1, status: 'completed' }),
    }))).toBe(false);
  });

  it('里程碑（parent 为空）/ owner / agent 行都不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'm1', taskId: 'T-1', body: '【需裁决】子 agent 在等一个裁决。',
    }))).toBe(false);
    expect(isFollowupQuestionRow(makeMsg({
      id: 'u1', sender: 'owner', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '用户消息',
    }))).toBe(false);
    expect(isFollowupQuestionRow(makeMsg({
      id: 'a1', sender: 'agent-sub', taskId: 'T-1', parentStreamSessionId: 's-pm', body: '子 agent 输出',
    }))).toBe(false);
  });

  it('taskId 为空不是追问行', () => {
    expect(isFollowupQuestionRow(makeMsg({
      id: 'x1', parentStreamSessionId: 's-pm', body: '无链系统行',
    }))).toBe(false);
  });
});
