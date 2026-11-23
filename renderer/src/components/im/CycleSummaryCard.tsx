// renderer/src/components/im/CycleSummaryCard.tsx
//
// 周期汇总卡（C3 T1，spec §8.4）：闭合周期的对话内终局呈现。
//   - 变体徽章：normal=绿勾「正常收尾」；user_ended/timeout/guard=warn tone
//     TriangleAlert + 对应副标题（用户结束/超时收尾/守卫升级闭合）
//   - verdicts 逐链行：accepted 绿 / rejected 红 / escalated 紫 + note
//   - questionBundleRef 在场 → 「本周期有 N 件事等你决定」提示行（N=escalated 数）
//   - conclusion 总结论原文
// 合并形态（锚点行 + 紧随汇总行）：anchorBody 在场时卡内先渲染锚点头
// （CycleAnchorHeader 复用——周期号 + 已闭合徽章 + 链群迷你点），数据两行保留。
// C4 affordance 修复：合并形态锚点头「在面板查看」接真交互（focusCycle 定位
// 面板对应周期分组——与 CycleAnchorRow 独立形态同款点击/键盘语义）。
import { ArrowUp, BellRing, Check, TriangleAlert, X } from 'lucide-react';
import type { LaneStatus, TaskRow } from '../../ipc/types';
import type { CycleAnchorBody, CycleSummaryBody, CycleVerdictOutcome } from '../../lib/cycle-rows';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { CycleAnchorHeader } from './CycleAnchorRow';

/** 变体副语义（与主进程 buildConclusion 文案同源取短label） */
const VARIANT_LABEL: Record<CycleSummaryBody['variant'], string> = {
  normal: '正常收尾',
  user_ended: '用户结束',
  timeout: '超时收尾',
  guard: '守卫升级闭合',
};

const VARIANT_SUBTITLE: Record<CycleSummaryBody['variant'], string> = {
  normal: '',
  user_ended: '由用户手动结束——未决链已升级人工',
  timeout: '硬超时强制收尾——部分结果聚合',
  guard: '守卫连续拦截 3 次——全部未决链登记问题包',
};

const VERDICT_ICON_CLASS: Record<CycleVerdictOutcome, string> = {
  accepted: 'text-status-success',
  rejected: 'text-status-error',
  escalated: 'text-status-violet',
};

function VerdictIcon({ outcome }: { outcome: CycleVerdictOutcome }) {
  const cls = VERDICT_ICON_CLASS[outcome];
  if (outcome === 'accepted') return <Check size={12} strokeWidth={1.75} aria-hidden className={cls} />;
  if (outcome === 'rejected') return <X size={12} strokeWidth={1.75} aria-hidden className={cls} />;
  return <ArrowUp size={12} strokeWidth={1.75} aria-hidden className={cls} />;
}

interface CycleSummaryCardProps {
  summary: CycleSummaryBody;
  /** 合并形态的锚点头载荷（独立汇总卡缺省——孤儿汇总行降级态） */
  anchorBody?: CycleAnchorBody | null;
  tasksById: Map<string, TaskRow>;
  laneStatusByTask: Map<string, LaneStatus>;
}

export function CycleSummaryCard({ summary, anchorBody, tasksById, laneStatusByTask }: CycleSummaryCardProps) {
  const focusCycle = useRunPanelStore((s) => s.focusCycle);
  const warn = summary.variant !== 'normal';
  const escalatedCount = summary.verdicts.filter((v) => v.outcome === 'escalated').length;
  return (
    <div className="my-2 rounded border border-subtle bg-surface-2" data-testid="cycle-summary-card">
      {anchorBody !== null && anchorBody !== undefined && (
        <div
          role="button"
          tabIndex={0}
          title="在运行面板中查看本周期"
          onClick={() => focusCycle(anchorBody.cycleNo)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') focusCycle(anchorBody.cycleNo);
          }}
          className="cursor-pointer border-b border-subtle px-2.5 py-2 transition-colors hover:bg-surface-3"
        >
          <CycleAnchorHeader anchorBody={anchorBody} tasksById={tasksById} laneStatusByTask={laneStatusByTask} />
        </div>
      )}
      <div className="space-y-2 px-2.5 py-2">
        <div className="flex items-center gap-2">
          <span
            data-testid="cycle-variant-badge"
            className={`inline-flex h-5 items-center gap-1 rounded px-2 text-xs font-medium ${
              warn ? 'bg-status-warning-tint text-status-warning' : 'bg-status-success-tint text-status-success'
            }`}
          >
            {warn ? (
              <TriangleAlert size={12} strokeWidth={1.75} aria-hidden />
            ) : (
              <Check size={12} strokeWidth={1.75} aria-hidden />
            )}
            周期 #{summary.cycleNo} {VARIANT_LABEL[summary.variant]}
          </span>
          {warn && (
            <span data-testid="cycle-variant-subtitle" className="min-w-0 truncate text-xs text-tertiary">
              {VARIANT_SUBTITLE[summary.variant]}
            </span>
          )}
        </div>
        {summary.verdicts.length > 0 && (
          <ul className="space-y-1">
            {summary.verdicts.map((v) => {
              const task = tasksById.get(v.taskId);
              return (
                <li
                  key={v.taskId}
                  data-testid={`verdict-${v.taskId}`}
                  className={`flex items-start gap-1.5 text-xs ${VERDICT_ICON_CLASS[v.outcome]}`}
                >
                  <span className="mt-0.5 shrink-0">
                    <VerdictIcon outcome={v.outcome} />
                  </span>
                  <span className="min-w-0">
                    <span className="font-mono">{v.taskId}</span>
                    {task !== undefined && <span className="ml-1 text-secondary">{task.title}</span>}
                    <span className="ml-1 text-tertiary">{v.note}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {summary.questionBundleRef !== undefined && escalatedCount > 0 && (
          <div
            data-testid="cycle-question-hint"
            className="flex items-center gap-1.5 rounded bg-status-warning-tint px-2 py-1 text-xs text-status-warning"
          >
            <BellRing size={12} strokeWidth={1.75} aria-hidden />
            本周期有 {escalatedCount} 件事等你决定
          </div>
        )}
        <p data-testid="cycle-conclusion" className="text-xs text-secondary">
          {summary.conclusion}
        </p>
      </div>
    </div>
  );
}
