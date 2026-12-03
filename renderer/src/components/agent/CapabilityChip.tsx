// renderer/src/components/agent/CapabilityChip.tsx
//
// 名牌原子件（agent 配置统一计划 Task 2，规格 §3.2.1）：<label> 包原生 <input type="checkbox">。
// 原生 checkbox 只做视觉隐藏（opacity-0 + 1px），留在无障碍树里——
// getByRole('checkbox', { name }) / fireEvent.click / Tab + Space 照常可用，
// 既有按名字取 checkbox 的测试只换布局查询、不换语义。
// 键盘焦点环画在整块名牌上（has-[:focus-visible]），规格同全局 :focus-visible。
//
// 两个正交维度（裁定 R-P1）：
//   - 只读（不传 onChange）只管外观：无勾选框、边框透明、bg-surface-2、text-primary；
//   - size 只管尺寸：md（缺省）= 28 高 / 13px（面板），sm = 22 高 / 12px（详情卡）。
import { Check, TriangleAlert } from 'lucide-react';
import { cn } from '../../lib/cn';

export interface CapabilityChipProps {
  /** 中文名（名牌正文） */
  label: string;
  /** 原生 checkbox 的 aria-label，如「读取文件（read_file）」 */
  inputLabel: string;
  checked: boolean;
  /** 缺省 = 只读：不渲染 checkbox */
  onChange?: (next: boolean) => void;
  disabled?: boolean;
  /** 高危说明（尾部 TriangleAlert，并拼进 title） */
  riskNote?: string;
  /** override 模式的例外标记：added = 右上「+」徽标；removed = 虚线边 + 三级文字 */
  marker?: 'added' | 'removed';
  /**
   * 悬停全文；缺省 = inputLabel。风险与标记说明由本组件按固定格式跟在后面：
   * 「{title ?? inputLabel} · 风险：{riskNote} · {标记说明}」——调用方不要自己重复拼这两段。
   */
  title?: string;
  /** md = 28 高 / 13px（面板，缺省）；sm = 22 高 / 12px（详情卡） */
  size?: 'md' | 'sm';
}

/** 尺寸只由 size 决定（chip-md / chip-sm 是查询钩子类，不带样式） */
const SIZE_CLASSES: Record<NonNullable<CapabilityChipProps['size']>, string> = {
  md: 'chip-md h-7 text-[13px]',
  sm: 'chip-sm h-[22px] text-xs',
};

/** 例外标记的悬停说明（文案逐字取自任务书） */
const MARKER_NOTE: Record<NonNullable<CapabilityChipProps['marker']>, string> = {
  added: '本成员追加',
  removed: '默认启用，已在此移除',
};

/**
 * 键盘焦点环（裁定 R-P9）：与 globals.css 的全局 :focus-visible 同一规格——
 * 2px 实线 focus 色、外偏 2px。原生 checkbox 是 opacity-0，它自己那份全局焦点环看不见，
 * 所以焦点落在它里面时（has-[:focus-visible]）把环画在整块名牌上；鼠标点击不触发 focus-visible，
 * 与全局策略一致。Tailwind 3.4 的 outline 只给 outline-style，2px 宽度必须另给 outline-2。
 * 导出给面板的组头全选框共用（同样包着一个视觉隐藏的原生 checkbox），不要各复制一份。
 */
export const FOCUS_RING_CLASSES =
  'has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus has-[:focus-visible]:outline-offset-2';

export function CapabilityChip({
  label,
  inputLabel,
  checked,
  onChange,
  disabled,
  riskNote,
  marker,
  title,
  size = 'md',
}: CapabilityChipProps): JSX.Element {
  const editable = onChange !== undefined;
  const notes = [riskNote && `风险：${riskNote}`, marker && MARKER_NOTE[marker]].filter(Boolean);
  return (
    <label
      data-marker={marker}
      title={[title ?? inputLabel, ...notes].join(' · ')}
      className={cn(
        // relative：勾选框与右上「+」徽标的定位上下文。
        // leading-none 必须排在尺寸类之后：twMerge 把「字号类」视作覆盖此前的行高类，
        // 写在前面会被静默丢弃
        'chip relative inline-flex items-center gap-1 rounded whitespace-nowrap',
        FOCUS_RING_CLASSES,
        SIZE_CLASSES[size],
        'leading-none',
        editable
          ? cn(
              'cursor-pointer select-none border px-[9px] pl-1.5',
              checked
                ? 'border-accent-300 bg-surface-active text-accent-600 dark:text-accent-300'
                : 'border-strong text-secondary',
            )
          : // 只读：边框透明占位（预览 .chip.ro{border-color:transparent}）——视觉无边框，
            // 盒模型与可编辑态一致
            'chip-ro border border-transparent bg-surface-2 px-2 text-primary',
        marker === 'removed' && 'marker-removed border-dashed text-tertiary',
        marker === 'added' && 'marker-added',
      )}
    >
      {onChange && (
        <input
          type="checkbox"
          aria-label={inputLabel}
          checked={checked}
          disabled={disabled}
          className="pointer-events-none absolute h-px w-px opacity-0"
          onChange={(e) => onChange(e.target.checked)}
        />
      )}
      {onChange && (
        <span
          aria-hidden
          className={cn(
            'box inline-flex h-3 w-3 shrink-0 items-center justify-center rounded-[3px] border',
            checked ? 'border-accent-500 bg-accent-500 text-inverse' : 'border-strong',
          )}
        >
          {checked && <Check size={10} strokeWidth={2.5} />}
        </span>
      )}
      <span>{label}</span>
      {riskNote && (
        <TriangleAlert size={12} strokeWidth={1.75} aria-hidden className="text-status-warning" />
      )}
      {marker === 'added' && (
        // 右上 12px 圆形徽标；ring = 预览的 1.5px 底色描边，把徽标从名牌边角里衬出来
        <i
          aria-hidden
          className="marker-plus absolute -right-1.5 -top-1.5 flex h-3 w-3 items-center justify-center rounded-full bg-accent-500 text-[10px] font-bold not-italic leading-none text-inverse ring-[1.5px] ring-canvas"
        >
          +
        </i>
      )}
    </label>
  );
}
