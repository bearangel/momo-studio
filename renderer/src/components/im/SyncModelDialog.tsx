// renderer/src/components/im/SyncModelDialog.tsx
//
// 「同步到其他成员？」弹窗（spec 2026-12-15-member-session-model-override §9.5，方案甲；定值见 §10）。
// 取舍一句话：「是追加不是确认——关掉或 Esc = 仅主智能体」。
//
// 多成员会话里从头部芯片选了模型之后：主智能体**已经**切换完成，本弹窗只问要不要把其余成员也切过去。
// 所以关闭（Esc / 点遮罩 /「仅主智能体」）与「同步到全部」是同一个 onSyncAll / onClose 的一对出口：
//   - 「同步到全部」→ onSyncAll（由调用方以其余成员 id 再调一次 setModelOverride；是否关闭、失败提示都在调用方）
//   - 其余任何关闭方式 → 只 onClose，绝不再触发同步
// 只有会话成员数 > 1 时由调用方打开（§9.5）。
//
// 纯展示件：Dialog 原子件（宽 440、Esc 在 capture 阶段只关本窗）+ 原子按钮（ghost / primary）。
import { Info, Users } from 'lucide-react';
import { cn } from '../../lib/cn';
import type { ModelRefLike } from '../../lib/session-model-label';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';

/** 弹窗里列出的一个成员（其余成员；SessionMemberInfo 结构上满足） */
export interface SyncMember {
  instanceId: string;
  agentName: string;
  /** 该成员在本会话的临时模型；null = 没有 */
  sessionModel: ModelRefLike | null;
}

export interface SyncModelDialogProps {
  open: boolean;
  /** 主智能体名（正文「已为主智能体 X 切换为 M」） */
  leaderName: string;
  /** 刚给主智能体切换到的模型名 */
  modelName: string;
  /** 其余成员（会话成员顺序，不含主智能体） */
  members: readonly SyncMember[];
  /** 「同步到全部」 */
  onSyncAll: () => void;
  /** 关闭：Esc / 点遮罩 /「仅主智能体」——都等于「仅主智能体」，不再触发同步 */
  onClose: () => void;
  /** 同步在途：两个按钮都禁用，避免重复提交 */
  syncing?: boolean;
}

const PILL_CLASS = 'inline-flex h-5 items-center rounded-full px-2 text-xs';

export function SyncModelDialog({
  open,
  leaderName,
  modelName,
  members,
  onSyncAll,
  onClose,
  syncing = false,
}: SyncModelDialogProps) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="同步到其他成员？"
      width={440}
      icon={<Users size={16} strokeWidth={1.75} className="shrink-0 text-tertiary" aria-hidden />}
      footer={
        <>
          <Button variant="ghost" disabled={syncing} onClick={onClose}>
            仅主智能体
          </Button>
          <Button variant="primary" disabled={syncing} onClick={onSyncAll}>
            同步到全部
          </Button>
        </>
      }
    >
      <div data-testid="sync-model-body">
        <p>
          已为主智能体 <b className="font-semibold text-primary">{leaderName}</b> 切换为{' '}
          <code className="font-mono text-xs">{modelName}</code>。是否同步到其余 {members.length} 个成员？
        </p>
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {members.map((m) => {
            // 临时模型按模型名判：缺键（旧载荷）/ null / 空串都当没有（任务 10 评审口径）
            const tempName = m.sessionModel?.modelName;
            const temp = tempName !== undefined && tempName !== '';
            return (
              <span
                key={m.instanceId}
                data-testid="sync-model-pill"
                data-temp={temp ? 'true' : 'false'}
                className={cn(
                  PILL_CLASS,
                  temp
                    ? 'bg-surface-active font-medium text-accent-600 dark:text-accent-300'
                    : 'bg-surface-3 text-secondary',
                )}
              >
                {temp ? `${m.agentName} · ${tempName ?? ''}（临时）` : m.agentName}
              </span>
            );
          })}
        </div>
        <p className="mt-2.5 flex items-center gap-1.5 text-xs text-tertiary">
          <Info size={12} strokeWidth={1.75} className="shrink-0" aria-hidden />
          会覆盖它们各自单独设置的模型。
        </p>
      </div>
    </Dialog>
  );
}
