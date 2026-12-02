// renderer/src/components/oauth/OAuthErrorBlock.tsx
//
// OAuth 多行错误块（预览 mcp-oauth-settings.html 候选 B 定值）：主进程 OAuth 失败消息
// 形如「首行结论\n逐条轨迹」，这里渲染成「图标 + 首行结论」强调 + 轨迹小字块——
// 默认只露 TRACE_COLLAPSED_LINES 行，超出给「展开全部（N 步）」/「收起」按钮；
// 无轨迹时不渲染轨迹块与按钮。消息换新（新一轮失败覆盖旧轨迹）时展开态复位为折叠。
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { cn } from '../../lib/cn';
import { splitOAuthMessage, TRACE_COLLAPSED_LINES } from '../../lib/mcp-oauth-draft';

interface Props {
  /** 主进程 OAuth 失败消息原文（首行结论 + \n 逐条轨迹） */
  message: string;
  /** 外部附加类（cn 合并，调用方调外距 / 宽度用） */
  className?: string;
}

export function OAuthErrorBlock({ message, className }: Props): JSX.Element {
  const { headline, trace } = splitOAuthMessage(message);
  const [expanded, setExpanded] = useState(false);

  // 换了一条消息（新一轮失败的轨迹覆盖旧轨迹）后折叠回去，旧展开态不带给新消息
  useEffect(() => {
    setExpanded(false);
  }, [message]);

  const collapsible = trace.length > TRACE_COLLAPSED_LINES;
  const visibleTrace = expanded ? trace : trace.slice(0, TRACE_COLLAPSED_LINES);

  return (
    <div
      role="alert"
      className={cn(
        'flex flex-col gap-1.5 rounded-md border border-status-error bg-status-error-tint px-2.5 py-2',
        className,
      )}
    >
      <div className="flex items-start gap-1.5 text-[13px] text-status-error">
        <AlertTriangle size={14} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
        <span>{headline}</span>
      </div>
      {trace.length > 0 && (
        <div
          className={cn(
            'whitespace-pre-wrap break-all rounded bg-surface-2 px-2 py-1.5 font-mono text-xs text-secondary',
            !expanded && 'max-h-[84px] overflow-hidden',
          )}
        >
          {visibleTrace.join('\n')}
        </div>
      )}
      {collapsible && (
        <button
          type="button"
          className="self-start text-[11px] text-accent-600 dark:text-accent-300"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起' : `展开全部（${trace.length} 步）`}
        </button>
      )}
    </div>
  );
}
