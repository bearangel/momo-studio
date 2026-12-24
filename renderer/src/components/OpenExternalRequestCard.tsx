// renderer/src/components/OpenExternalRequestCard.tsx
//
// 「申请打开外部应用」卡片（2026-12-24 设计 §5.5 / 附录 C 预览定值）：
// 主进程 open-external:card 广播 → 队列 store（先进先出）→ 本卡渲染队首一张。
// 壳与纪律照 AgentOpConfirmCard：遮罩消费 ui/Dialog 的 OVERLAY_CLASS；role="alertdialog"、
// 挂载即聚焦、点遮罩 / Esc 均不消散（裁决必须显式：三按钮或 10 分钟超时主进程侧拒绝）；
// 每秒对表 expiresAt 清扫。
// 定值清单（.superpowers/sdd/2026-12-24-sandbox-open-external-consent/preview-values.md）：
// 卡宽 440 / 内边距 16 / 圆角 8 / 标题行 14px 600 + 徽标 11px / 来源行 12px /
// 内容框标签列 72px、值 13px / 范围说明 warning 底 + 35% 边框 + TriangleAlert 16px /
// 脚注 11px / 按钮右对齐间距 8px（拒绝 · 本会话允许 · 永久允许，都不带图标）。
// 附录 C 取值：图标 ExternalLink 16px（标题行）/ MessageSquare 13px（来源行）；「想打开」
// 折行用 break-words（与 min-w-0 同在）；sessionTitle 为 null 时来源行只显示 agent 名；
// canSession=false 时「本会话允许」禁用、按钮下方常驻一行小字（不用悬停提示）。
import { useEffect, useRef } from 'react';
import { ExternalLink, MessageSquare, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useOpenExternalStore } from '../stores/open-external.store';
import { Button } from './ui/Button';
import { OVERLAY_CLASS } from './ui/Dialog';

const SCOPE_NOTE =
  '允许后，agent 的命令可以让系统打开应用、文件和网址——这相当于允许它在沙箱外运行程序。';

export function OpenExternalRequestCard() {
  const head = useOpenExternalStore((s) => s.queue[0] ?? null);
  const reply = useOpenExternalStore((s) => s.reply);
  const queuedAfter = useOpenExternalStore((s) => Math.max(s.queue.length - 1, 0));
  const cardRef = useRef<HTMLDivElement>(null);

  // TTL 清扫（write-grant F3 / 扩权确认卡同款）：有申请在等时每秒对表 expiresAt
  const visible = head !== null;
  useEffect(() => {
    if (!visible) return;
    const t = setInterval(() => useOpenExternalStore.getState().dismissExpired(), 1000);
    return () => clearInterval(t);
  }, [visible]);

  // a11y：卡挂载（含队列换到下一张）即把焦点移入卡内（容器 tabIndex=-1 可编程聚焦，
  // Dialog 同款范式）；不做完整 focus trap
  const headId = head?.requestId ?? null;
  useEffect(() => {
    if (visible) cardRef.current?.focus();
  }, [visible, headId]);

  if (!head) return null;

  const sourceLine = head.sessionTitle === null ? head.agentName : `${head.agentName} · ${head.sessionTitle}`;

  return (
    <>
      {/* 遮罩：与 ui/Dialog 同款（OVERLAY_CLASS 单一真相源）；点击不消散——裁决必须显式 */}
      <div data-testid="open-external-card-overlay" className={OVERLAY_CLASS} aria-hidden />
      <div
        ref={cardRef}
        role="alertdialog"
        aria-modal="true"
        aria-label="申请打开外部应用"
        tabIndex={-1}
        data-testid="open-external-request-card"
        className="pointer-events-auto absolute left-0 top-0 z-50 w-[440px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-2rem)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-lg border border-subtle bg-canvas p-4 shadow-2xl outline-none"
      >
        <div className="mb-0.5 flex items-center gap-2">
          <ExternalLink
            size={16}
            strokeWidth={1.75}
            className="flex-none text-accent-600 dark:text-accent-300"
            aria-hidden
          />
          <div className="flex-1 text-sm font-semibold text-primary">申请打开外部应用</div>
          <span className="inline-flex items-center gap-1 rounded bg-surface-active px-2 py-0.5 text-[11px] text-accent-600 dark:text-accent-300">
            <ShieldCheck size={11} strokeWidth={1.75} aria-hidden />需确认
          </span>
        </div>
        <div className="mt-1.5 mb-3 flex items-center gap-1.5 text-xs text-secondary">
          <MessageSquare size={13} strokeWidth={1.75} className="flex-none" aria-hidden />
          {/* 会话标题可能很长：flex 项要 min-w-0 才收缩得到内容最小宽度以下，break-all 才生效 */}
          <span className="min-w-0 break-all">{sourceLine}</span>
        </div>
        <div className="mb-2.5 rounded-md border border-subtle bg-surface-1 px-3 py-2.5">
          <div className="grid grid-cols-[72px_1fr] items-baseline gap-2 py-[3px] text-[13px]">
            <span className="text-xs text-secondary">想打开</span>
            {/* 附录 C 第 7 条：值列 break-words 折行；min-w-0 与它同在才收缩得到内容最小宽度以下 */}
            <span className="min-w-0 break-words text-primary">{head.target}</span>
          </div>
          {head.reason ? (
            <div className="grid grid-cols-[72px_1fr] items-baseline gap-2 py-[3px] text-[13px]">
              <span className="text-xs text-secondary">理由</span>
              <span className="min-w-0 break-words text-primary">{head.reason}</span>
            </div>
          ) : null}
        </div>
        <div className="mb-3 flex items-start gap-2 rounded-md border border-status-warning/35 bg-status-warning-tint px-2.5 py-2">
          <TriangleAlert
            size={16}
            strokeWidth={1.75}
            className="mt-px flex-none text-status-warning"
            aria-hidden
          />
          <span className="text-xs font-medium text-status-warning">{SCOPE_NOTE}</span>
        </div>
        <div className="mt-0.5 mb-3 text-[11px] text-tertiary">
          <div>{`请求 #${head.requestId.slice(0, 8)} · 10 分钟内未处置将自动拒绝`}</div>
          {queuedAfter > 0 && <div>{`后面还有 ${queuedAfter} 项申请`}</div>}
        </div>
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            className="border border-subtle bg-surface-2 px-4 py-1.5 text-primary"
            onClick={() => void reply('deny')}
          >
            拒绝
          </Button>
          <Button
            variant="primary"
            className="px-4 py-1.5"
            disabled={!head.canSession}
            onClick={() => void reply('session')}
          >
            本会话允许
          </Button>
          <Button
            variant="secondary"
            className="px-4 py-1.5"
            onClick={() => void reply('always')}
          >
            永久允许
          </Button>
        </div>
        {!head.canSession && (
          <div className="mt-1.5 text-[11px] text-tertiary">
            无法确定这条命令属于哪个会话
          </div>
        )}
      </div>
    </>
  );
}
