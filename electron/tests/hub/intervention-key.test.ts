// electron/tests/hub/intervention-key.test.ts
//
// 会话键分流的「可用任务键」判据回归锁（远端会话 · 步 2，设计 2026-12-30 §6.1）：
// hasUsableTaskKey = delegationId 非空 ∧ status ∈ 在途五态（assigned / session_queued /
// in_progress / waiting_human / paused）。submitted（待验收）与终态一律归会话键——
// hub task.intervene 的受理集只覆盖在途态，对 submitted 与终态回 conflict。
// 纯函数零依赖：无 DB、无 mock（momo-test-rules #5——业务逻辑用真实实现）。
import { describe, expect, it } from 'vitest';
import { hasUsableTaskKey } from '../../src/main/hub/intervention-key';

describe('hasUsableTaskKey（会话键分流的可用任务键判据）', () => {
  it('在途五态 + delegationId 非空 → true（任务键可用，走既有 task.intervene）', () => {
    for (const status of ['assigned', 'session_queued', 'in_progress', 'waiting_human', 'paused']) {
      expect(hasUsableTaskKey({ delegationId: 'dl-1', status })).toBe(true);
    }
  });

  it('submitted（待验收）与三终态 → false（归会话键）', () => {
    for (const status of ['submitted', 'completed', 'failed', 'cancelled']) {
      expect(hasUsableTaskKey({ delegationId: 'dl-1', status })).toBe(false);
    }
  });

  it('未入队的非终态（draft / pending）→ false（hub 未受理，归会话键）', () => {
    expect(hasUsableTaskKey({ delegationId: 'dl-1', status: 'draft' })).toBe(false);
    expect(hasUsableTaskKey({ delegationId: 'dl-1', status: 'pending' })).toBe(false);
  });

  it('delegationId null / task null → false（错误路径与空输入专项）', () => {
    expect(hasUsableTaskKey({ delegationId: null, status: 'in_progress' })).toBe(false);
    expect(hasUsableTaskKey(null)).toBe(false);
  });
});
