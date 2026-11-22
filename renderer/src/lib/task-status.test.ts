// renderer/src/lib/task-status.test.ts
// 任务状态统一映射测试：覆盖八状态 + tone 映射 + Badge 类同源三组断言
// + dispatch 五态映射 + TaskStatusKey 与 ipc TaskStatus 的类型层派生锁。
import { describe, expect, it } from 'vitest';
import type { TaskStatus } from '../ipc/types';
import {
  dispatchStatusStyle,
  PENDING_WRAP_UP_STYLE,
  taskStatusStyle,
  type TaskStatusKey,
} from './task-status';

// 类型层派生锁：TaskStatusKey 与 ipc TaskStatus 是同一类型
const _typeLock: TaskStatusKey = 'draft' as TaskStatus;
void _typeLock;

describe('task-status 统一状态映射', () => {
  it('八状态全覆盖且中文标签唯一', () => {
    const keys: TaskStatusKey[] = [
      'draft', 'pending', 'assigned', 'in_progress',
      'paused', 'completed', 'cancelled', 'failed',
    ];
    const labels = new Set<string>();
    for (const k of keys) {
      const s = taskStatusStyle(k);
      expect(s.label).toBeTruthy();
      expect(s.className).toBeTruthy();
      labels.add(s.label);
    }
    expect(labels.size).toBe(8);
  });

  it('语义 tone 映射（UX 波 2：列内零同色冲突）', () => {
    expect(taskStatusStyle('draft').tone).toBe('neutral');
    expect(taskStatusStyle('pending').tone).toBe('warning');
    expect(taskStatusStyle('assigned').tone).toBe('accent');
    expect(taskStatusStyle('in_progress').tone).toBe('accent');
    expect(taskStatusStyle('paused').tone).toBe('violet');
    expect(taskStatusStyle('completed').tone).toBe('success');
    expect(taskStatusStyle('cancelled').tone).toBe('neutral');
    expect(taskStatusStyle('failed').tone).toBe('error');
  });

  it('className 与 Badge tone 类完全同源（不另造调色板）', () => {
    expect(taskStatusStyle('failed').className).toContain('bg-status-error-tint');
    expect(taskStatusStyle('completed').className).toContain('bg-status-success-tint');
    expect(taskStatusStyle('in_progress').className).toContain('bg-surface-active');
  });

  it('session_queued：文案「排队中」+ warning tone（等待系与 pending 同色）', () => {
    const s = taskStatusStyle('session_queued');
    expect(s.label).toBe('排队中');
    expect(s.tone).toBe('warning');
  });

  // v2 生命周期二态终值（Task 21，预览 2026-11-13-task-lifecycle-board.html 定值清单 #6）：
  // waiting_human=warning（等待中·等人工系琥珀）、submitted=accent（待验收·验收系）
  it('waiting_human：文案「等待中」+ warning tone + warning tint 类同源', () => {
    const s = taskStatusStyle('waiting_human');
    expect(s.label).toBe('等待中');
    expect(s.tone).toBe('warning');
    expect(s.className).toContain('bg-status-warning-tint');
    expect(s.className).toContain('text-status-warning');
  });

  it('submitted：文案「待验收」+ accent tone + surface-active 类同源', () => {
    const s = taskStatusStyle('submitted');
    expect(s.label).toBe('待验收');
    expect(s.tone).toBe('accent');
    expect(s.className).toContain('bg-surface-active');
    expect(s.className).toContain('text-accent-600');
  });

  it('PENDING_WRAP_UP_STYLE：派生「待收尾」徽标复用 warning tone（spec §3.5，禁新造色）', () => {
    expect(PENDING_WRAP_UP_STYLE.label).toBe('待收尾');
    expect(PENDING_WRAP_UP_STYLE.tone).toBe('warning');
    expect(PENDING_WRAP_UP_STYLE.className).toContain('bg-status-warning-tint');
    expect(PENDING_WRAP_UP_STYLE.className).toContain('text-status-warning');
  });
});

describe('dispatchStatusStyle', () => {
  it('五状态 tone 映射：queued=neutral/executing=warning/completed=success/failed=error/aborted=warning', () => {
    expect(dispatchStatusStyle('queued').tone).toBe('neutral');
    expect(dispatchStatusStyle('executing').tone).toBe('warning');
    expect(dispatchStatusStyle('completed').tone).toBe('success');
    expect(dispatchStatusStyle('failed').tone).toBe('error');
    expect(dispatchStatusStyle('aborted').tone).toBe('warning');
  });
  it('className 与 Badge tone 同源', () => {
    expect(dispatchStatusStyle('failed').className).toContain('bg-status-error-tint');
    expect(dispatchStatusStyle('executing').className).toContain('bg-status-warning-tint');
  });
});


// ────────────────────────────────────────────────────────────────────────────
// P3 泳道 phase（spec 2026-11-22-dispatch-scheduling-linearization §6.3）：
// lanePhaseStyle 文案/tone 映射 + deriveLanePhase 三源合成权威度。
import type { TaskRow } from '../ipc/types';
import { lanePhaseStyle, deriveLanePhase } from './task-status';

function mkTask(status: TaskStatus): Pick<TaskRow, 'status'> {
  return { status };
}

describe('lanePhaseStyle（P3 泳道徽标）', () => {
  it('六 phase 文案映射：active=执行中/waiting_leader=等待裁决/waiting_human=等待答复/standby=暂停/queued=排队/terminal=终态', () => {
    expect(lanePhaseStyle('active').label).toBe('执行中');
    expect(lanePhaseStyle('waiting_leader').label).toBe('等待裁决');
    expect(lanePhaseStyle('waiting_human').label).toBe('等待答复');
    expect(lanePhaseStyle('standby').label).toBe('暂停');
    expect(lanePhaseStyle('queued').label).toBe('排队');
    expect(lanePhaseStyle('terminal').label).toBe('终态');
  });

  it('tone 与 Badge 类同源：等待系琥珀、活跃 accent、暂停 violet、排队 neutral', () => {
    expect(lanePhaseStyle('waiting_leader').className).toContain('bg-status-warning-tint');
    expect(lanePhaseStyle('waiting_human').tone).toBe('warning');
    expect(lanePhaseStyle('active').className).toContain('bg-surface-active');
    expect(lanePhaseStyle('standby').className).toContain('bg-status-violet-tint');
    expect(lanePhaseStyle('queued').tone).toBe('neutral');
  });
});

describe('deriveLanePhase（三源合成权威度）', () => {
  it('task 现值终态 > live 推送——终局翻转无 lane-status 挂点，live 可能陈旧', () => {
    expect(deriveLanePhase(mkTask('completed'), { phase: 'waiting_leader' })).toBe('terminal');
    expect(deriveLanePhase(mkTask('failed'), { phase: 'active' })).toBe('terminal');
  });

  it('非终态 task：live 推送优先（在途链实时 phase）', () => {
    expect(deriveLanePhase(mkTask('in_progress'), { phase: 'waiting_human' })).toBe('waiting_human');
  });

  it('无 live：按 task 状态推导（submitted→waiting_leader 验收权归队长口径）', () => {
    expect(deriveLanePhase(mkTask('in_progress'), undefined)).toBe('active');
    expect(deriveLanePhase(mkTask('submitted'), undefined)).toBe('waiting_leader');
    expect(deriveLanePhase(mkTask('paused'), undefined)).toBe('standby');
    expect(deriveLanePhase(mkTask('assigned'), undefined)).toBe('queued');
    expect(deriveLanePhase(mkTask('waiting_human'), undefined)).toBe('waiting_human');
  });

  it('task 与 live 双缺 → queued 兜底', () => {
    expect(deriveLanePhase(undefined, undefined)).toBe('queued');
  });
});
