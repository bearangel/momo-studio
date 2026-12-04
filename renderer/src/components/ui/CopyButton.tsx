// renderer/src/components/ui/CopyButton.tsx
//
// 复制小按钮（消息级复制用）：复制源文 + 2s「已复制」反馈；
// onMouseDown preventDefault 防止点击清掉用户文本选区（opencode 同款细节）。
// iconOnly（技能详情「复制路径」，预览 C5 定值）：只渲染 14px 图标、不显示文字，
// 可访问名走 label（aria-label + title），复制反馈只翻图标（Copy → Check）。
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { cn } from '../../lib/cn';

interface Props {
  text: string;
  className?: string;
  label?: string;
  /** 为真时只渲染 14px 图标（无文字、无描边底），复制反馈同样只翻图标 */
  iconOnly?: boolean;
}

export function CopyButton({ text, className, label = '复制', iconOnly = false }: Props) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async (): Promise<void> => {
    // 同步翻状态——用户点击立即看到「已复制」反馈
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 受限上下文回退：临时 textarea 离屏隐藏 + 选中后 execCommand('copy')
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      try {
        ta.focus();
        ta.select();
        document.execCommand('copy');
      } finally {
        ta.remove();
      }
    }
  };

  return (
    <button
      type="button"
      aria-label={label}
      title={iconOnly ? label : undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        void handleCopy();
      }}
      className={cn(
        'inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded border border-subtle px-1.5 font-sans text-[11px] text-tertiary transition-opacity',
        // 图标态：去掉文字底（描边 / 内边距 / 固定高），尺寸交给 14px 图标本身
        iconOnly && 'h-auto w-auto border-0 bg-transparent p-0 hover:text-primary',
        className,
      )}
    >
      {copied ? (
        <Check size={iconOnly ? 14 : 11} strokeWidth={1.75} aria-hidden />
      ) : (
        <Copy size={iconOnly ? 14 : 11} strokeWidth={1.75} aria-hidden />
      )}
      {!iconOnly && (copied ? '已复制' : label)}
    </button>
  );
}
