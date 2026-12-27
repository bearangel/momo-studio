// renderer/src/lib/session-type.test.ts
//
// 会话类型判定（spec 2026-10-22 §3.1）判定顺序回归锁：
// kind 优先 → sessionType 次之 → 成员数兜底（旧库防御）。
import { describe, it, expect } from 'vitest';
import { deriveSessionType, isRunPanelAvailable } from './session-type';
import type { SessionMemberInfo, SessionSummary } from '../ipc/types';

/** 按个数生成成员（判定只读 length，字段取合法最小值） */
function members(n: number): SessionMemberInfo[] {
  return Array.from({ length: n }, () => ({
    instanceId: 'i',
    agentName: 'a',
    iconEmoji: '',
    lastRunning: false,
    isLeader: false,
  }));
}

// mk：Partial<First arg of deriveSessionType>，保证透传后仍满足入参类型
const mk = (
  over: Partial<Parameters<typeof deriveSessionType>[0]>,
): Parameters<typeof deriveSessionType>[0] => ({
  kind: 'chat' as const,
  sessionType: null,
  members: members(1),
  ...over,
});

describe('deriveSessionType（spec §3.1 判定顺序）', () => {
  it('kind 优先：task_execution 恒任务', () => {
    expect(deriveSessionType(mk({ kind: 'task_execution' }))).toBe('task_execution');
  });

  it('kind 优先级高于 sessionType（即使 sessionType 已写值）', () => {
    expect(deriveSessionType(mk({ kind: 'task_execution', sessionType: 'quick' }))).toBe(
      'task_execution',
    );
  });

  it('sessionType 次之；NULL 兜底按成员数推断', () => {
    expect(deriveSessionType(mk({ sessionType: 'collab' }))).toBe('collab');
    expect(deriveSessionType(mk({ sessionType: 'quick', members: members(2) }))).toBe('quick');
    expect(deriveSessionType(mk({ sessionType: null, members: members(2) }))).toBe('collab');
    expect(deriveSessionType(mk({ sessionType: null }))).toBe('quick');
  });

  it('旧库防御：sessionType NULL 且成员为空数组 → 快速会话', () => {
    expect(deriveSessionType(mk({ sessionType: null, members: [] }))).toBe('quick');
  });

  it('SessionSummary 全量对象可直接传入（结构兼容锚点）', () => {
    const s: SessionSummary = {
      id: 's1',
      workspaceId: 'ws-1',
      title: 't',
      titleAuto: false,
      kind: 'chat',
      lastMessageAt: null,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: 'collab',
      delegationRole: null,
      readOnly: false,
      taskId: null,
      teamId: null,
      teamName: null,
      members: [],
    };
    expect(deriveSessionType(s)).toBe('collab');
  });
});

describe('isRunPanelAvailable（运行面板可得性：协作会话 + 协作型任务执行会话）', () => {
  it('协作会话（chat collab）→ 可得；快速会话 → 不可得', () => {
    expect(isRunPanelAvailable(mk({ sessionType: 'collab', members: members(2) }))).toBe(true);
    expect(isRunPanelAvailable(mk({ sessionType: 'quick', members: members(1) }))).toBe(false);
    // sessionType 说 quick 的普通会话不看成员数（维持 deriveSessionType 的判定）
    expect(isRunPanelAvailable(mk({ sessionType: 'quick', members: members(2) }))).toBe(false);
  });

  it('团队 / 多成员任务执行会话（kind=task_execution、team 快照多成员）→ 可得', () => {
    expect(
      isRunPanelAvailable(mk({ kind: 'task_execution', sessionType: null, members: members(4) })),
    ).toBe(true);
    // session_type 已写 collab 的进站团队外派会话也可得
    expect(
      isRunPanelAvailable(mk({ kind: 'task_execution', sessionType: 'collab', members: members(1) })),
    ).toBe(true);
  });

  it('单智能体任务执行会话 / 无成员的跟踪会话 → 不可得', () => {
    expect(
      isRunPanelAvailable(mk({ kind: 'task_execution', sessionType: null, members: members(1) })),
    ).toBe(false);
    expect(
      isRunPanelAvailable(mk({ kind: 'task_execution', sessionType: null, members: members(0) })),
    ).toBe(false);
    // 远端绑定会话（chat、无成员——反向锁，任务 12）：不因后续对 isRunPanelAvailable
    // 的放宽而拿到运行面板（远端会话没有本机周期与派发链）
    expect(isRunPanelAvailable(mk({ kind: 'chat', sessionType: null, members: members(0) }))).toBe(false);
  });
});
