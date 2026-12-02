// renderer/src/components/oauth/OAuthErrorBlock.tsx
//
// OAuth 多行错误块（预览 mcp-oauth-settings.html 候选 B 定值）：主进程 OAuth 失败消息
// 形如「首行结论\n逐条轨迹」，这里渲染成「图标 + 首行结论」强调 + 轨迹小字块——
// 默认只露 TRACE_COLLAPSED_LINES 行，超出给「展开全部（N 步）」/「收起」按钮；
// 无轨迹时不渲染轨迹块与按钮。消息换新（新一轮失败覆盖旧轨迹）时在渲染期复位为折叠
// （不用 useEffect——它在绘制后执行，展开态下换消息会先画出全展开再折叠，闪一帧）。
import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { cn } from '../../lib/cn';
import { splitOAuthMessage, TRACE_COLLAPSED_LINES } from '../../lib/mcp-oauth-draft';

interface Props {
  /** 主进程 OAuth 失败消息原文（首行结论 + \n 逐条轨迹） */
  message: string;
  /** 外部附加类（cn 合并，调用方调外距 / 宽度用） */
  className?: string;
}

export function OAuthErrorBlock({ message, className }: Props): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  // 换消息复位：React 官方「渲染期调整 state」写法——同一次渲染内同步改 state，
  // 不多画一帧（原 useEffect 版本在绘制后才复位，展开态下换消息闪一帧全展开）
  const [prevMessage, setPrevMessage] = useState(message);
  if (prevMessage !== message) {
    setPrevMessage(message);
    setExpanded(false);
  }

  // 空消息（含全空白）不渲染空壳红框。守卫放在全部 Hook 与渲染期调整之后：
  // 同一实例上 message 在空 ↔ 非空间切换时 Hook 数量保持稳定（Hooks 规则）
  if (message.trim() === '') return null;

  const { headline, trace } = splitOAuthMessage(message);

  // 折叠态裁切只在有「展开」按钮兜底时加（轨迹 > TRACE_COLLAPSED_LINES 行）——
  // ≤ 4 行时长行折行可能超上限，裁了没按钮可展；整块随折行增高显示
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
        <span data-testid="oauth-error-headline">{headline}</span>
      </div>
      {trace.length > 0 && (
        <div
          data-testid="oauth-error-trace"
          // 行高 1.6 是预览 .trace 定值（12px / 1.6 ≈ 19.2px/行）；折叠上限 89px
          // 恰容 4 行 + 上下 padding 12px（4 × 19.2 + 12 = 88.8）——长行换行超出仍由它裁
          className={cn(
            'whitespace-pre-wrap break-all rounded bg-surface-2 px-2 py-1.5 font-mono text-xs leading-[1.6] text-secondary',
            !expanded && collapsible && 'max-h-[89px] overflow-hidden',
          )}
        >
          {visibleTrace.join('\n')}
        </div>
      )}
      {collapsible && (
        <button
          type="button"
          aria-expanded={expanded}
          className="self-start text-[11px] text-accent-600 dark:text-accent-300"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起' : `展开全部（${trace.length} 步）`}
        </button>
      )}
    </div>
  );
}
