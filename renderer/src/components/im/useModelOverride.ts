// renderer/src/components/im/useModelOverride.ts
//
// 会话临时模型的写入 + 失败提示（spec 2026-12-15-member-session-model-override §7.2 / §9.3 / §9.6）
// ——会话头部芯片（SessionModelChip）与会话成员面板（im/MembersPanel）共用（评审跟进：原先两处逐字重复）。
//
//   - apply：调 store.setModelOverride（IPC 成功后由它用回包更新 members）；成功返回 true
//   - 失败：返回 false，并把主进程的中文原话经 toast 显示——文案的唯一出处是 modelOverrideFailureText
//     （「切换模型失败：…」/「恢复默认失败：…」），两处调用方逐字一致
//   - pending：有写入在途（两次重叠时以仍在途的为准）——调用方据此禁用会重复提交的按钮
import { useCallback, useState } from 'react';
import type { ModelRefLike } from '../../lib/session-model-label';
import { useSessionStore } from '../../stores/session.store';
import { showToast } from '../ui/Toast';

/** 写入失败时 toast 的文案（model 为 null = 恢复默认）；error 缺失或为空串 →「未知错误」，不留空冒号 */
export function modelOverrideFailureText(model: ModelRefLike | null, error: string | null | undefined): string {
  const action = model === null ? '恢复默认' : '切换模型';
  return `${action}失败：${error || '未知错误'}`;
}

export interface ModelOverrideApply {
  /** 写入：成功 true；失败 false（已弹 toast） */
  apply: (sessionId: string, instanceIds: string[], model: ModelRefLike | null) => Promise<boolean>;
  /** 有写入在途 */
  pending: boolean;
}

export function useModelOverride(): ModelOverrideApply {
  const setModelOverride = useSessionStore((s) => s.setModelOverride);
  const [pendingCount, setPendingCount] = useState(0);

  const apply = useCallback(
    async (sessionId: string, instanceIds: string[], model: ModelRefLike | null): Promise<boolean> => {
      setPendingCount((n) => n + 1);
      let ok = false;
      try {
        ok = await setModelOverride(sessionId, instanceIds, model);
      } finally {
        setPendingCount((n) => n - 1);
      }
      if (!ok) showToast(modelOverrideFailureText(model, useSessionStore.getState().error));
      return ok;
    },
    [setModelOverride],
  );

  return { apply, pending: pendingCount > 0 };
}
