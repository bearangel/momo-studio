// renderer/src/components/im/InputToolbar.tsx
//
// 输入框工具按钮组（2026-12-25 悬浮输入框，预览
// .omo/previews/2026-12-25-session-input-floating-v3.html）：
//   - 五个仅图标选择按钮（定序）：Agent / 技能 / 文件 / 会话 / 任务——点击经
//     bumpMentionTrigger(kind) 聚焦输入框并打开限定单组的选择菜单（菜单本体、
//     触发符插入、组过滤都在 MentionInput；此处只发信号）
//   - 悬停 / 键盘 focus 经现有 Tooltip 组件显示名称（不用原生 title 防双重提示）
//   - 无「成员」按钮：成员浮层入口由会话标题旁的对象 / 团队胶囊承担
//   - 创建任务按钮下线（CreateTaskButton 已删；创建入口保留在任务看板与消息流 chip）
//   - 按钮激活态：mentionScope === kind（菜单打开期间高亮，随菜单关闭解除）
//   - 「结束周期」按钮已退役（P2 停止切片，spec 2026-11-24 §8）：会话级
//     停止收敛输入框底行停止按钮，周期控制点不再出现在工具条
import {
  Bot,
  FileText,
  MessagesSquare,
  Pin,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '../../lib/cn';
import { useSessionStore, type MentionTriggerKind } from '../../stores/session.store';
import { Tooltip } from '../ui/Tooltip';

interface Props {
  /** 无选中会话时禁用（只读态由组件自身按 activeSessionReadOnly 禁用） */
  disabled: boolean;
}

/** 五个选择按钮（预览合同定序；图标与菜单组图标同源 GroupIcon） */
const SELECTORS: ReadonlyArray<{
  kind: MentionTriggerKind;
  label: string;
  title: string;
  Icon: LucideIcon;
}> = [
  { kind: 'agent', label: 'Agent', title: '选择要 @ 的 agent', Icon: Bot },
  { kind: 'skill', label: '技能', title: '选择技能', Icon: Zap },
  { kind: 'file', label: '文件', title: '引用文件 / 从电脑导入', Icon: FileText },
  { kind: 'session', label: '会话', title: '引用其他会话', Icon: MessagesSquare },
  { kind: 'task', label: '任务', title: '引用任务', Icon: Pin },
];

export function InputToolbar({ disabled }: Props) {
  const mentionScope = useSessionStore((s) => s.mentionScope);
  const readOnly = useSessionStore((s) => s.activeSessionReadOnly);
  const selDisabled = disabled || readOnly;

  const selButton = (active: boolean): string =>
    cn(
      'inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors',
      'disabled:cursor-not-allowed disabled:opacity-40',
      active
        ? 'bg-surface-active text-accent-600 dark:text-accent-300'
        : 'text-secondary hover:bg-surface-3 hover:text-primary',
    );

  return (
    <div className="inline-flex items-center gap-0.5">
      {SELECTORS.map(({ kind, label, title, Icon }) => (
        <Tooltip key={kind} content={title}>
          <button
            type="button"
            onClick={() => useSessionStore.getState().bumpMentionTrigger(kind)}
            disabled={selDisabled}
            aria-label={label}
            aria-pressed={mentionScope === kind}
            className={selButton(mentionScope === kind)}
          >
            <Icon size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}
