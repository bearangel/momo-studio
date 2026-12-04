// renderer/src/components/resource-library/SkillCategoryField.tsx
//
// 技能分类控件（技能库界面优化 2026-12-04，预览第 4 节「分类控件」/ 规格 C12）：
// 文本框（ui/Input 原子件）+ 绝对定位候选下拉。纯受控——组件不持有分类状态、
// 不调任何 IPC：提交只经 onChange 上报，显示跟随 props.value；草稿（未 Enter 确认
// 的输入）只是编辑态，Esc / 失焦一律还原为 value。
// 下拉（预览定值合同）：项高 28px；首项「新建「<输入>」」（Plus 14px、选中态底色，
// 仅当输入非空且不在候选里时出现）；其后是已有分类（Folder 14px）。
// 键盘：输入即过滤候选（不区分大小写、子串匹配）；↑↓ 移动高亮（循环）；Enter 确认
// （高亮是候选取候选值，否则取输入的原样文本）；Esc 还原并收起。
// allowClear 为真且 value 非空时显示叉号（点击调 onClear，位于箭头左侧、间隔 4px）；
// 输入框右侧恒内嵌下拉箭头（ChevronDown 14px，同 ui/Select）——视觉提示，点击即聚焦
// 输入框展开下拉，不是独立的展开 / 收起开关；右侧内边距随之 32px / 44px（C4）。
import { useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { ChevronDown, Folder, Plus, X } from 'lucide-react';
import { cn } from '../../lib/cn';
import {
  SKILL_CATEGORY_UNCATEGORIZED,
  compareCategoryNames,
} from '../../lib/resource-helpers';
import { skillCategoryOf } from '../agent/capability-panel-model';
import { Input } from '../ui/Input';

interface Props {
  id?: string;
  /** 当前值（父层持有）；组件显示草稿（编辑中）或它 */
  value: string;
  onChange: (next: string) => void;
  /** 已有分类（调用方经 categoryCandidates 得到，已排序去重）；按传入顺序展示 */
  candidates: readonly string[];
  placeholder?: string;
  /** 为真且 value 非空时显示叉号 */
  allowClear?: boolean;
  /** 叉号点击回调（需配合 allowClear） */
  onClear?: () => void;
}

/** 下拉条目：新建（输入出落的新名字）或已有分类 */
interface DropdownEntry {
  kind: 'create' | 'existing';
  value: string;
}

const HINT = '从已有分类里选，或直接输入新名字（Enter 确认）';

/**
 * 分类候选：对传入资源的分类名（经 skillCategoryOf 归一）去重、剔除「未分类」、
 * 按 compareCategoryNames 排序（拉丁开头在前，CJK 之间按拼音）——不做「系统预置」
 * 置顶的特殊处理（那是列表分组 groupSkillsByCategory 的规则，候选里它就是普通一个名字）。
 */
export function categoryCandidates(items: Array<{ skillCategory?: string }>): string[] {
  const names = new Set<string>();
  for (const item of items) {
    const label = skillCategoryOf(item);
    if (label !== SKILL_CATEGORY_UNCATEGORIZED) names.add(label);
  }
  return [...names].sort(compareCategoryNames);
}

export function SkillCategoryField({
  id,
  value,
  onChange,
  candidates,
  placeholder,
  allowClear,
  onClear,
}: Props): JSX.Element {
  // 编辑草稿：null = 未在编辑（显示 value）；非 null = 显示草稿原文
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const query = draft ?? '';
  // 输入即过滤：不区分大小写、子串匹配；候选按传入顺序
  const filtered =
    query === ''
      ? candidates
      : candidates.filter((c) => c.toLowerCase().includes(query.toLowerCase()));
  const freshName = query.trim();
  // 新建项仅当输入非空且不在候选里（与已有分类精确同名就不算新建）
  const hasCreate = freshName !== '' && !candidates.includes(freshName);
  const entries: DropdownEntry[] = [
    ...(hasCreate ? [{ kind: 'create' as const, value: freshName }] : []),
    ...filtered.map((c) => ({ kind: 'existing' as const, value: c })),
  ];
  // 过滤把列表缩短时高亮钳到末项（新序列语义上已是另一份列表时由 reset 归零）
  const activeIdx = entries.length === 0 ? 0 : Math.min(highlight, entries.length - 1);

  const commit = (next: string): void => {
    onChange(next);
    setDraft(null);
    setOpen(false);
  };

  /** 还原为 value 并收起（Esc / 失焦共用） */
  const revert = (): void => {
    setDraft(null);
    setOpen(false);
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>): void => {
    setDraft(e.target.value);
    setOpen(true);
    setHighlight(0);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    // IME 组字期的 Enter / 方向键是输入法的事，不触发确认与移动
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!open || entries.length === 0) return;
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setHighlight((activeIdx + delta + entries.length) % entries.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (open && entries.length > 0) {
        const entry = entries[activeIdx];
        if (entry) commit(entry.value);
        return;
      }
      // 下拉不可用但有未确认的输入 → 取输入的原样文本（照任务书契约）
      if (draft !== null && draft.trim() !== '') commit(draft);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      revert();
    }
  };

  const clearable = allowClear === true && value !== '';

  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <Input
          ref={inputRef}
          id={id}
          value={draft ?? value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onFocus={() => {
            setOpen(true);
            setHighlight(0);
          }}
          onBlur={revert}
          placeholder={placeholder}
          autoComplete="off"
          // 右侧内边距随叉号有无切换（C4：无叉号 32px / 有叉号 44px，箭头恒占 24px）
          className={cn('w-full', clearable ? 'pr-11' : 'pr-8')}
        />
        {clearable && (
          <button
            type="button"
            aria-label="清除分类"
            // 叉号在箭头左侧：右缘 28px（right-7），与箭头左缘 24px 之间留 4px 间隔
            className="absolute right-7 top-1/2 -translate-y-1/2 text-tertiary hover:text-primary"
            // 按下不夺焦点：输入框不 blur、下拉不收，点击即清
            onMouseDown={(e) => e.preventDefault()}
            onClick={onClear}
          >
            <X size={14} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <span
          // 下拉箭头（C4 / 预览：14px、text-tertiary、右侧内嵌垂直居中，同 ui/Select）——
          // 视觉提示：点击等于聚焦输入框展开下拉，不是独立的展开 / 收起开关
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-tertiary"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => inputRef.current?.focus()}
        >
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
        </span>
        {open && entries.length > 0 && (
          <ul
            role="listbox"
            className="absolute left-0 right-0 top-full z-10 mt-1 rounded-md border border-strong bg-surface-1 p-1 shadow-2xl"
          >
            {entries.map((entry, i) => {
              const active = i === activeIdx;
              return (
                <li
                  key={`${entry.kind}:${entry.value}`}
                  role="option"
                  aria-selected={active}
                  className={cn(
                    'flex h-7 items-center gap-1.5 rounded px-2 text-[13px]',
                    active
                      ? 'bg-surface-active text-accent-600 dark:text-accent-300'
                      : 'text-primary hover:bg-surface-3',
                  )}
                  // 按下不夺焦点：click 才能落在仍处编辑态的控件上
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => commit(entry.value)}
                >
                  {entry.kind === 'create' ? (
                    <Plus size={14} strokeWidth={1.75} aria-hidden className="shrink-0" />
                  ) : (
                    <Folder size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
                  )}
                  {entry.kind === 'create' ? `新建「${entry.value}」` : entry.value}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <span className="text-xs text-tertiary">{HINT}</span>
    </div>
  );
}
