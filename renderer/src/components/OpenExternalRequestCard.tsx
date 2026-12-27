// renderer/src/components/OpenExternalRequestCard.tsx
//
// 「申请打开外部应用」卡片（2026-12-24 设计 §5.5 / 附录 C 预览定值；2026-12-27 四粒度）：
// 主进程 open-external:card 广播 → 队列 store（先进先出）→ 本卡渲染队首一张。
// 壳与纪律照 AgentOpConfirmCard：遮罩消费 ui/Dialog 的 OVERLAY_CLASS；role="alertdialog"、
// 挂载即聚焦、点遮罩 / Esc 均不消散（裁决必须显式：五按钮或 10 分钟超时主进程侧拒绝）；
// 每秒对表 expiresAt 清扫。
// 预览定值（.superpowers/sdd/2026-12-27-sandbox-permission-model-p1/preview-confirmed.md）：
// 卡宽 440 / 内边距 16 / 圆角 8 / 标题行 14px 600 + 徽标 11px / 来源行 12px /
// 内容框标签列 72px、值 13px / 范围说明 warning 底 + 35% 边框 + TriangleAlert 16px /
// 脚注 11px / 按钮右对齐间距 8px、高至少 32px、放不下可换行（拒绝 / 只这一次 / 本会话 /
// 本工作空间 / 永久，都不带图标）。一次性说明常驻；不可用粒度禁用并在按钮下方以 11px
// text-tertiary 说明（canSession / canWorkspace 与 scopes 共同决定可用性）。
import { useEffect, useRef } from 'react';
import { ExternalLink, MessageSquare, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useOpenExternalStore } from '../stores/open-external.store';
import { Button } from './ui/Button';
import { OVERLAY_CLASS } from './ui/Dialog';
import {
  OPEN_EXTERNAL_ONCE_NOTE,
  permissionUnavailableNote,
} from '../lib/permission-display';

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
  const scopes = head.scopes ?? (['once', 'session', 'workspace', 'forever'] as const);
  const hasSession = head.canSession && scopes.includes('session');
  const hasWorkspace = head.canWorkspace && scopes.includes('workspace');
  const unavailableNote = permissionUnavailableNote(hasSession, hasWorkspace);
  const disabledBtn =
    'disabled:border-subtle disabled:bg-surface-2 disabled:text-disabled disabled:opacity-100';
  const neutralBtn = 'min-h-8 border border-strong bg-surface-1 px-[10px] py-[6px] text-primary';
  const primaryBtn = 'min-h-8 px-[10px] py-[6px]';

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
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="ghost"
            className={neutralBtn}
            onClick={() => void reply('deny')}
          >
            拒绝
          </Button>
          <Button
            variant="primary"
            className={`${primaryBtn} ${disabledBtn}`}
            disabled={!scopes.includes('once')}
            onClick={() => void reply('once')}
          >
            只这一次
          </Button>
          <Button
            variant="ghost"
            className={`${neutralBtn} ${disabledBtn}`}
            disabled={!hasSession}
            onClick={() => void reply('session')}
          >
            本会话
          </Button>
          <Button
            variant="ghost"
            className={`${neutralBtn} ${disabledBtn}`}
            disabled={!hasWorkspace}
            onClick={() => void reply('workspace')}
          >
            本工作空间
          </Button>
          <Button
            variant="ghost"
            className={`${neutralBtn} ${disabledBtn}`}
            disabled={!scopes.includes('forever')}
            onClick={() => void reply('forever')}
          >
            永久
          </Button>
        </div>
        <div className="mt-2 text-[11px] leading-[1.6] text-tertiary">{OPEN_EXTERNAL_ONCE_NOTE}</div>
        {unavailableNote !== null && (
          <div className="mt-0.5 text-[11px] leading-[1.6] text-tertiary">{unavailableNote}</div>
        )}
      </div>
    </>
  );
}
