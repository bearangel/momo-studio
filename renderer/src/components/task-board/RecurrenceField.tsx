// renderer/src/components/task-board/RecurrenceField.tsx
//
// 循环规则设置组件（循环规则 cron 化 · 设计 R4，Task 11）：按频率切换的六段式——
// 不重复 / 间隔 / 每天 / 每周 / 每月 / 自定义，下方共用同一块人话摘要（三选一的
// 收尾槽位：格式提示 / 报错行 / 摘要块，定值 V40）。
//
// 受控契约（Task 12 的弹窗依赖此形状）：props.value 即规则串，只在挂载时读取
// （挂载瞬间用一个 ref 承接原文——此后父组件换引用不影响回传；弹窗每次打开都会
// 重新挂载）；挂载即回调一次，之后规则串或错误串变化时由 onChange 回传
// { rule, error }——不完整或非法时 rule 为 null、error 带人话（文案全部来自规则
// 模块镜像，组件不另写）。用户还没动过任何控件时，cron 族的回传取**挂载时的
// 原文**（D2，2026-12-07 真机验收——摘要块与看板卡片同一句，不动规则直接保存不
// 改写库里原文）；旧编码照旧回传归一后的串。「接下来几次」的日期推算只在主进程做
// （设计 R7）：规则合法时以 250ms 防抖调 task:previewRecurrence 刷新摘要块，迟到
// 响应按规则串比对丢弃；规则变为空或不完整时摘要块立即清掉，不留上一次的。
// 「运行时刻」一行由模型本地算出（选中小时 × 选中分钟，按时间先后；超 12 个折叠
// 并缀总数）。
// 视觉定值照获批预览清单 V05–V43（.superpowers/sdd/2026-12-07-cron-recurrence/
// preview-values.md），类名逐条照抄；实现提醒见 task-10-report.md 第 7 节
// （分段控件外层 items-start、「其他分钟」回车 preventDefault、时间框 88px 下限、
// 摘要与运行时刻的单元素文本结构）。
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, CircleAlert } from 'lucide-react';
import { CopyButton } from '../ui/CopyButton';
import { Input } from '../ui/Input';
import { Segmented, type SegmentedOption } from '../ui/Segmented';
import { Select } from '../ui/Select';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import { formatHHmm } from '../../lib/time';
import {
  builderToRule,
  ruleToBuilder,
  type BuilderMode,
  type BuilderModel,
  type RecurrenceUnit,
} from '../../lib/recurrence-rule';
import type { RecurrencePreview } from '../../ipc/types';

/** 预览防抖：规则停 250ms 才发（任务书 Step 3） */
const PREVIEW_DEBOUNCE_MS = 250;
/** 「运行时刻」折叠阈值：超过 12 个只列前 12 个并缀总数（定值 V33） */
const RUN_TIMES_FOLD = 12;
/** 分钟快捷按钮（定值 V19）；「其他分钟」加进来的按数值顺序插进本行 */
const QUICK_MINUTES = [0, 15, 30, 45];

// —— 类名常量（定值 V09–V43，逐条照获批预览清单抄，见 preview-values.md）——
/** 行网格（V09）：左标签列 28px */
const ROW_GRID = 'grid grid-cols-[28px_minmax(0,1fr)] items-start gap-x-2 gap-y-2';
/** 行标签（V10）；「时间」行取 20px 行高以对齐单选首行 */
const ROW_LABEL = 'text-xs leading-6 text-secondary';
const ROW_LABEL_RADIO = 'text-xs leading-5 text-secondary';
/** 切换按钮（V11–V13、V15）：四类同一套 */
const BTN_BASE =
  'inline-flex h-6 shrink-0 cursor-pointer select-none items-center justify-center whitespace-nowrap rounded border text-xs font-medium leading-none transition-colors disabled:cursor-not-allowed disabled:opacity-50';
const BTN_OFF = 'border-strong text-secondary hover:bg-surface-3 hover:text-primary';
const BTN_ON = 'border-accent-300 bg-surface-active text-accent-600 dark:text-accent-300';
/** 快捷按钮「工作日」「周末」（V17）：动作按钮，不带选中态 */
const QUICK_BTN =
  'ml-2 inline-flex h-6 shrink-0 cursor-pointer items-center rounded px-1.5 text-xs font-medium leading-none text-accent-600 transition-colors hover:bg-surface-active dark:text-accent-300';
/** 紧凑输入框（V25）：高 28px；时间框 88px 是实测下限（84px 时钟表图标压住末位） */
const COMPACT_BASE =
  'rounded-md border border-subtle bg-surface-2 py-0 text-[13px] text-primary focus:border-focus focus:outline-none';
const TIME_INPUT = `h-7 w-[88px] px-2 ${COMPACT_BASE}`;
const HOUR_STEP_INPUT = `h-7 w-12 px-2 text-center ${COMPACT_BASE}`;
const INTERVAL_INPUT = `h-7 w-14 px-2 text-center ${COMPACT_BASE}`;
/** 「其他分钟」小输入（V20）：24px 高、36px 宽 */
const OTHER_MINUTE_INPUT =
  'h-6 w-9 rounded-md border border-subtle bg-surface-2 px-1.5 py-0 text-center text-xs text-primary focus:border-focus focus:outline-none';
/** 间隔单位下拉覆盖（V26，压掉 Select 原子件的 w-full / py-2 / pl-3 / pr-8） */
const UNIT_SELECT =
  'h-7 w-24 appearance-none rounded-md border border-subtle bg-surface-2 py-0 pl-2.5 pr-7 text-[13px] text-primary focus:border-focus focus:outline-none';
/** 单选文案（V23）与句子里的字（V24） */
const RADIO_LABEL = 'flex cursor-pointer items-center gap-1.5 text-[13px] leading-5 text-primary';
const SENTENCE = 'text-[13px] leading-5 text-primary';
/** 摘要块（V35–V39） */
const SUMMARY_BOX = 'rounded-md border border-subtle bg-surface-2 px-3 py-2';
const SUMMARY_LINE = 'break-words text-[13px] font-medium leading-5 text-primary';
const NEXT_LINE = 'mt-1 break-words text-xs leading-4 text-secondary';
const DETAILS_SUMMARY =
  'flex cursor-pointer select-none list-none items-center gap-1 rounded text-xs leading-4 text-tertiary transition-colors hover:text-primary [&::-webkit-details-marker]:hidden';
const CRON_CODE =
  'whitespace-nowrap rounded border border-subtle bg-surface-1 px-2 py-1 font-mono text-xs leading-4 text-secondary';
/** 提示与报错（V41 / V42） */
const HINT_LINE = 'text-xs leading-4 text-tertiary';
const ALERT_LINE = 'flex items-start gap-1 text-xs leading-4 text-status-error';

/** 星期按钮（V16）：显示单字、可访问名全称；值 = cron 星期段（0 = 周日），按周一到周日排 */
const WEEKDAY_BUTTONS: Array<{ value: number; text: string; name: string }> = [
  { value: 1, text: '一', name: '星期一' },
  { value: 2, text: '二', name: '星期二' },
  { value: 3, text: '三', name: '星期三' },
  { value: 4, text: '四', name: '星期四' },
  { value: 5, text: '五', name: '星期五' },
  { value: 6, text: '六', name: '星期六' },
  { value: 0, text: '日', name: '星期日' },
];

/** 每月日期 1–31（V21） */
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** 小时 0–23（V18：6 列 × 4 行） */
const HOURS = Array.from({ length: 24 }, (_, i) => i);

const MODE_OPTIONS: Array<SegmentedOption<BuilderMode>> = [
  { value: 'once', label: '不重复' },
  { value: 'interval', label: '间隔' },
  { value: 'daily', label: '每天' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'custom', label: '自定义' },
];

/** 「接下来」一行的星期名（0 = 周日，本地时区） */
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/** 两位补零：9 → '09' */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * 「接下来」一行（定值 V37）：「MM-DD 周X HH:mm」，同一天的时刻并在一个日期后
 * （「、」连），不同的天用「；」分隔。同一天的「日期 + 它的时刻」整组包进一个
 * 不折行的内联块（D3，2026-12-07 真机验收：折行只发生在组与组之间——旧实现
 * 只给日期和每个时刻各自 nowrap，日期与其首个时刻仍会被折到两行）；分隔符、
 * 字号、颜色、间距不动。
 */
function formatNextRuns(runs: number[]): ReactNode {
  const groups: Array<{ key: string; times: string[] }> = [];
  for (const ts of runs) {
    const d = new Date(ts);
    const key = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${WEEKDAY_NAMES[d.getDay()] ?? ''}`;
    const time = formatHHmm(ts);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.key === key) last.times.push(time);
    else groups.push({ key, times: [time] });
  }
  return groups.map((group, groupIdx) => (
    <Fragment key={group.key}>
      {groupIdx > 0 ? '；' : null}
      <span className="whitespace-nowrap">
        {group.key}{' '}
        {group.times.map((time, timeIdx) => (
          <Fragment key={`${group.key}-${time}`}>
            {timeIdx > 0 ? '、' : null}
            {time}
          </Fragment>
        ))}
      </span>
    </Fragment>
  ));
}

/** 报错行（定值 V42）：CircleAlert 12px + 状态红，与 ProviderModelPicker 的行内告警同款 */
function AlertLine({ text }: { text: string }): JSX.Element {
  return (
    <p role="alert" className={ALERT_LINE}>
      <CircleAlert size={12} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
      <span>{text}</span>
    </p>
  );
}

/** 切换按钮（V11–V13、V15）：小时 / 分钟 / 星期 / 日期同一套；label 缺省时用文字内容作可访问名 */
function ToggleButton({
  pressed,
  label,
  onClick,
  disabled,
  className,
  children,
}: {
  pressed: boolean;
  label?: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(BTN_BASE, pressed ? BTN_ON : BTN_OFF, className)}
    >
      {children}
    </button>
  );
}

export interface RecurrenceFieldProps {
  /** 规则串本身（真相）；null = 不重复。只在挂载时读取——实现用 initialValueRef 承接挂载瞬间的值，此后父组件换引用不跟 */
  value: string | null;
  /** 规则串或错误串变化时回调（两者都没变不重发；挂载那次照发）：rule = 此刻应保存的规则（不完整或非法时为 null），error = 就地错误（无错为 null） */
  onChange: (next: { rule: string | null; error: string | null }) => void;
  disabled?: boolean;
}

export function RecurrenceField({ value, onChange, disabled = false }: RecurrenceFieldProps): JSX.Element {
  // 建模只在挂载时做一次（value 是弹窗打开那一刻的规则）；原文回传同样只认
  // 挂载瞬间的值——父组件（详情面板 5 秒轮询）换新引用时不跟（契约：只在挂载时读）
  const initialValueRef = useRef(value);
  const [model, setModel] = useState<BuilderModel>(() => ruleToBuilder(initialValueRef.current));
  // 「其他分钟」的草稿（V20：回车或失焦才提交成按钮）
  const [otherMinuteDraft, setOtherMinuteDraft] = useState('');
  // 预览结果连同它对应的规则串一起存——迟到响应按规则串比对丢弃（任务书 Step 3）
  const [previewState, setPreviewState] = useState<{ rule: string; data: RecurrencePreview } | null>(null);
  // 「用户动过任何控件」的单向闩（D2，2026-12-07 真机验收）：patchModel 是全部
  // 交互入口（切换按钮、单选、输入、模式切换、「其他分钟」提交）的单点，在这里
  // 置位。不用「当前模型与初始模型深比较」判——时间段的等价形态判不全，且每次
  // 渲染深比较成本高
  const touchedRef = useRef(false);

  // 模型 → 规则串（每次渲染现算；写路径校验与报错文案全部来自规则模块镜像）。
  // D2（设计 R9「同一句」）：用户还没动过任何控件时，cron 族的回传取**原文**——
  // 库里手写的 `cron:*/10 * * * *` 不在挂载时被按模型重新生成的展开串改写（摘要
  // 块随原文走，与看板卡片同一句；不动规则直接保存也不改写库里原文）。旧编码与
  // 坏规则保持现状：旧编码回传归一后的串（不动规则直接保存即归一入库，设计 §7
  // 第 5 条）；坏规则模型校验不过，照旧落 { rule: null, error }。用户一旦动过
  // 任何控件，回传一律按模型重新生成——此时表达式变成规范形态是预期的
  const validation = builderToRule(model);
  const modelRule = validation.ok ? validation.rule : null;
  const error = validation.ok ? null : validation.error;
  const rule =
    !touchedRef.current && initialValueRef.current !== null && initialValueRef.current.startsWith('cron:') && modelRule !== null
      ? initialValueRef.current
      : modelRule;

  // 父组件每次渲染可能传新函数——onChange 经 ref 取最新引用，不进依赖数组
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  // 迟到响应比对用的「组件当前规则串」（ref 恒指最新渲染的值）
  const ruleRef = useRef(rule);
  ruleRef.current = rule;

  // onChange 回传：按「规则串 + 错误串」的变化触发；effect 同步发出，挂载那次也要发
  //（弹窗靠它拿到初值；两处测试用例在 render() 返回后同步断言）
  useEffect(() => {
    onChangeRef.current({ rule, error });
  }, [rule, error]);

  // 预览（设计 R7）：规则合法才发，250ms 防抖；响应到达时规则已变 → 丢弃。
  // 规则变为空或不完整 → 立即清掉摘要块，不留上一次的
  useEffect(() => {
    if (rule === null) {
      setPreviewState(null);
      return;
    }
    const target = rule;
    const timer = setTimeout(() => {
      void ipc.task
        .previewRecurrence({ rule: target })
        .then((data) => {
          if (ruleRef.current === target) setPreviewState({ rule: target, data });
        })
        .catch(() => {
          // 通道级失败（业务报错走返回值、不经 rejection）：行为不变——放弃本次刷新，
          // 留一条告警带规则串方便排查（评审后补测 #3）
          console.warn(`[RecurrenceField] 循环规则预览请求失败，放弃本次刷新：${target}`);
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [rule]);

  const patchModel = (partial: Partial<BuilderModel>): void => {
    // D2：任何控件交互之后（含无效操作——已全选时点「工作日」、重复提交一个已选
    // 分钟，模型内容不变也置位），回传一律按模型重新生成：于是回传从挂载原文切到
    // 生成的规范串。任务书允许的接受行为，不另做「是否真的变了」的判定
    touchedRef.current = true;
    setModel((prev) => ({ ...prev, ...partial }));
  };
  const toggleValue = (values: number[], v: number): number[] =>
    values.includes(v) ? values.filter((x) => x !== v) : [...values, v];

  // 「其他分钟」提交（V20）：合法数值按数值顺序加入本行；回车必须 preventDefault——
  // 组件在 <form> 里，回车会触发表单隐式提交（出稿提醒）。
  // 值不是 0–59 的整数 → 不加入，但草稿仍要清空：控件是 max=59 的 number 输入，
  // 留着非法草稿会被弹窗 <form> 的约束校验拦下弹原生气泡，而字段自己的报错行是空的（评审后补测 #2）
  const commitOtherMinute = (): void => {
    // Number() 而非 parseInt：`12.5` 不是 0–59 的整数，不加入（R-P13）；空草稿
    // （Number('') = 0）也不加入——只收用户真的键入的整数
    const draft = otherMinuteDraft.trim();
    const parsed = draft === '' ? Number.NaN : Number(draft);
    setOtherMinuteDraft('');
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 59) return;
    patchModel({ minutes: [...new Set([...model.minutes, parsed])] });
  };

  const isCronMode = model.mode === 'daily' || model.mode === 'weekly' || model.mode === 'monthly';
  const points = model.timeKind === 'points';

  // 「运行时刻」（V32）：选中小时 × 选中分钟，按时间先后；超 12 个折叠并缀总数（V33）
  const hoursSorted = [...new Set(model.hours)].sort((a, b) => a - b);
  const minutesSorted = [...new Set(model.minutes)].sort((a, b) => a - b);
  const runTimes: string[] = [];
  for (const hour of hoursSorted) {
    for (const minute of minutesSorted) runTimes.push(`${pad2(hour)}:${pad2(minute)}`);
  }
  const runTimesText =
    runTimes.length > RUN_TIMES_FOLD
      ? `${runTimes.slice(0, RUN_TIMES_FOLD).join('、')} 等共 ${runTimes.length} 个时刻`
      : runTimes.join('、');

  // 分钟行展示的按钮：快捷四个 + 已选中的「其他」分钟，按数值顺序（V20）
  const shownMinutes = [...new Set([...QUICK_MINUTES, ...model.minutes])].sort((a, b) => a - b);

  const customEmpty = model.mode === 'custom' && model.expression.trim() === '';
  const customBad = model.mode === 'custom' && model.expression.trim() !== '' && error !== null;

  // 组件末尾的三选一（V40）：格式提示（自定义且输入为空）/ 报错行（不合法或不完整）/
  // 摘要块（合法——只认当前规则串的预览响应，未回来前维持空）
  let slot: ReactNode = null;
  const previewForRule =
    previewState !== null && rule !== null && previewState.rule === rule ? previewState.data : null;
  if (customEmpty) {
    slot = (
      <p className={HINT_LINE}>分 时 日 月 周，用空格分开</p>
    );
  } else if (error !== null) {
    slot = <AlertLine text={error} />;
  } else if (previewForRule !== null && previewForRule.valid && previewForRule.summary !== null) {
    slot = (
      <div className={SUMMARY_BOX}>
        <p className={SUMMARY_LINE}>{previewForRule.summary}</p>
        {previewForRule.expression !== null && (
          <>
            {previewForRule.nextRuns.length > 0 && (
              <p className={NEXT_LINE}>
                <span className="text-tertiary">接下来：</span>
                {formatNextRuns(previewForRule.nextRuns)}
              </p>
            )}
            <details className="group mt-1">
              <summary className={DETAILS_SUMMARY}>
                <ChevronRight
                  size={12}
                  strokeWidth={1.75}
                  aria-hidden
                  className="shrink-0 transition-transform group-open:rotate-90"
                />
                <span>Cron 表达式</span>
              </summary>
              {/* 表达式行（F5，2026-12-09）：界面生成的表达式会把小时逐个列举（24 小时
                  全选约 60 字符），外层必须可收缩、长串在容器里横向滚动，不撑出摘要块。
                  对齐沿用 items-center（修复环回改：短表达式下复制按钮与代码块垂直居中对齐，
                  外观与改前一致；长表达式在层内滚动不受影响）。
                  字号 / 颜色 / 内边距 / 等宽字体都在 CRON_CODE 里，原样不动 */}
              <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
                <div className="min-w-0 max-w-full overflow-x-auto">
                  <code className={CRON_CODE}>{previewForRule.expression}</code>
                </div>
                <CopyButton iconOnly label="复制 Cron 表达式" text={previewForRule.expression} />
              </div>
            </details>
          </>
        )}
      </div>
    );
  } else if (previewForRule !== null && !previewForRule.valid && previewForRule.error !== null) {
    slot = <AlertLine text={previewForRule.error} />;
  }

  const timeKindName = useId();

  return (
    <div className="flex flex-col gap-2" aria-disabled={disabled || undefined}>
      {/* 字段名 + 分段控件（V05）：外层必须 items-start——不带时分段控件会被纵向 flex 拉到满宽 */}
      <div className="flex flex-col gap-1 items-start">
        <span className="text-sm text-secondary">循环规则</span>
        <Segmented
          aria-label="循环规则"
          options={MODE_OPTIONS}
          value={model.mode}
          /* disabled 时空操作：pointer-events-none 只挡鼠标，键盘（Tab 聚焦到选项后按
             Enter / 空格 / 方向键）仍会触发原子件的 onChange——模式必须改不了才名实相符 */
          onChange={disabled ? () => undefined : (mode) => patchModel({ mode })}
          className={disabled ? 'pointer-events-none opacity-50' : undefined}
        />
        {/* 已知限制（不改 Segmented 原子件——不在本任务文件清单）：disabled 时选项按钮
            仍可 Tab 聚焦，只是切换不生效。留给真机验收时看 */}
      </div>

      {model.mode === 'interval' && (
        <div className="flex flex-col gap-1">
          {/* 「每 [N] [单位]」（V28） + 说明行「从上一轮完成后起算」 */}
          <div className={cn('flex items-center gap-1.5', SENTENCE)}>
            每
            <input
              type="number"
              aria-label="间隔数值"
              min={1}
              value={model.everyN}
              onChange={(e) => patchModel({ everyN: Number.parseInt(e.target.value, 10) || 0 })}
              disabled={disabled}
              className={INTERVAL_INPUT}
            />
            <Select
              aria-label="单位"
              value={model.unit}
              onChange={(e) => patchModel({ unit: e.target.value as RecurrenceUnit })}
              disabled={disabled}
              className={UNIT_SELECT}
            >
              <option value="m">分钟</option>
              <option value="h">小时</option>
              <option value="d">天</option>
            </Select>
          </div>
          <p className={HINT_LINE}>从上一轮完成后起算</p>
        </div>
      )}

      {isCronMode && (
        <div className={ROW_GRID}>
          {model.mode === 'weekly' && (
            <>
              <span className={ROW_LABEL}>星期</span>
              <div className="flex items-center gap-1">
                {WEEKDAY_BUTTONS.map((btn) => (
                  <ToggleButton
                    key={btn.value}
                    pressed={model.weekdays.includes(btn.value)}
                    label={btn.name}
                    onClick={() => patchModel({ weekdays: toggleValue(model.weekdays, btn.value) })}
                    disabled={disabled}
                    className="w-6"
                  >
                    {btn.text}
                  </ToggleButton>
                ))}
                {/* 快捷动作（V17）：工作日 = 周一到周五；周末 = 只周六周日；不带选中态 */}
                <button
                  type="button"
                  onClick={() => patchModel({ weekdays: [1, 2, 3, 4, 5] })}
                  disabled={disabled}
                  className={QUICK_BTN}
                >
                  工作日
                </button>
                <button
                  type="button"
                  onClick={() => patchModel({ weekdays: [0, 6] })}
                  disabled={disabled}
                  className={QUICK_BTN}
                >
                  周末
                </button>
              </div>
            </>
          )}

          {model.mode === 'monthly' && (
            <>
              <span className={ROW_LABEL}>日期</span>
              <div className="grid grid-cols-7 gap-1">
                {MONTH_DAYS.map((day) => (
                  <ToggleButton
                    key={day}
                    pressed={model.monthDays.includes(day)}
                    label={`${day} 日`}
                    onClick={() => patchModel({ monthDays: toggleValue(model.monthDays, day) })}
                    disabled={disabled}
                  >
                    {day}
                  </ToggleButton>
                ))}
                {/* 日期提示（V22）：31 号右侧的 4 格正好放下这句 */}
                <span className="col-span-4 self-center whitespace-nowrap pl-2 text-xs text-tertiary">
                  小月里没有的日期当月跳过
                </span>
              </div>
            </>
          )}

          {/* 时间方式（V23 / V29）：两个单选固定在上，选中那种的控件统一放下面 */}
          <span className={ROW_LABEL_RADIO}>时间</span>
          <div className="flex flex-col">
            <div className="flex flex-col gap-0.5">
              <label className={RADIO_LABEL}>
                <input
                  type="radio"
                  name={timeKindName}
                  checked={points}
                  onChange={() => patchModel({ timeKind: 'points' })}
                  disabled={disabled}
                />
                在固定时间点运行
              </label>
              <label className={RADIO_LABEL}>
                <input
                  type="radio"
                  name={timeKindName}
                  checked={!points}
                  onChange={() => patchModel({ timeKind: 'window' })}
                  disabled={disabled}
                />
                在时间段内重复
              </label>
            </div>
            {!points && (
              /* 时间段行（V24）：「从 [起始] 每 [N] 小时 到 [结束]」，单选下方 6px */
              <div className={cn('mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1', SENTENCE)}>
                从
                <input
                  type="time"
                  aria-label="起始时间"
                  value={model.windowStart}
                  onChange={(e) => patchModel({ windowStart: e.target.value })}
                  disabled={disabled}
                  className={TIME_INPUT}
                />
                每
                <input
                  type="number"
                  aria-label="每隔小时数"
                  min={1}
                  max={23}
                  value={model.windowEveryHours}
                  onChange={(e) => patchModel({ windowEveryHours: Number.parseInt(e.target.value, 10) || 0 })}
                  disabled={disabled}
                  className={HOUR_STEP_INPUT}
                />
                小时 到
                <input
                  type="time"
                  aria-label="结束时间"
                  value={model.windowEnd}
                  onChange={(e) => patchModel({ windowEnd: e.target.value })}
                  disabled={disabled}
                  className={TIME_INPUT}
                />
              </div>
            )}
          </div>

          {points && (
            <>
              <span className={ROW_LABEL}>小时</span>
              <div className="grid grid-cols-6 gap-1">
                {HOURS.map((hour) => (
                  <ToggleButton
                    key={hour}
                    pressed={model.hours.includes(hour)}
                    onClick={() => patchModel({ hours: toggleValue(model.hours, hour) })}
                    disabled={disabled}
                    className="w-full"
                  >
                    {hour} 点
                  </ToggleButton>
                ))}
              </div>
            </>
          )}

          {points && (
            <>
              <span className={ROW_LABEL}>分钟</span>
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-1">
                  {shownMinutes.map((minute) => (
                    <ToggleButton
                      key={minute}
                      pressed={model.minutes.includes(minute)}
                      onClick={() => patchModel({ minutes: toggleValue(model.minutes, minute) })}
                      disabled={disabled}
                      className="px-2"
                    >
                      {minute} 分
                    </ToggleButton>
                  ))}
                  {/* 「其他 [ ] 分」（V20）：回车或失焦提交成按钮；回车 preventDefault 防表单隐式提交 */}
                  <span className="ml-1 inline-flex items-center gap-1 text-xs text-secondary">
                    其他
                    <input
                      type="number"
                      aria-label="其他分钟"
                      min={0}
                      max={59}
                      value={otherMinuteDraft}
                      onChange={(e) => setOtherMinuteDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          commitOtherMinute();
                        }
                      }}
                      onBlur={commitOtherMinute}
                      disabled={disabled}
                      className={OTHER_MINUTE_INPUT}
                    />
                    分
                  </span>
                </div>
                {/* 「运行时刻」+ 交叉说明（V31 / V34）：小时或分钟一个都没选时两行都不显示。
                    双色照 V31（「运行时刻：」tertiary、时刻 secondary，行容器 text-xs leading-4）；
                    行内文字拆进了 span，用例经 closest('p') + toHaveTextContent 断言整行 */}
                {hoursSorted.length > 0 && minutesSorted.length > 0 && (
                  <>
                    <p className="text-xs leading-4">
                      <span className="text-tertiary">运行时刻：</span>
                      <span className="text-secondary">{runTimesText}</span>
                    </p>
                    <p className={HINT_LINE}>每个选中的小时都会在选中的每个分钟各运行一次</p>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {model.mode === 'custom' && (
        /* 自定义输入（V30）：占位文字 + aria-label（不用可见 label——「Cron 表达式」
           四个字要留给摘要块的折叠行做 getByText 唯一匹配，出稿提醒）；非法时红边 */
        <Input
          aria-label="Cron 表达式"
          spellCheck={false}
          placeholder="0 9 * * 1-5"
          value={model.expression}
          onChange={(e) => patchModel({ expression: e.target.value })}
          disabled={disabled}
          aria-invalid={customBad ? true : undefined}
          className="w-full font-mono aria-[invalid=true]:border-status-error"
        />
      )}

      {slot}
    </div>
  );
}
