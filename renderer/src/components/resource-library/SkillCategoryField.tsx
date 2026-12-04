// renderer/src/components/resource-library/SkillCategoryField.tsx
//
// 技能分类控件（技能库界面优化 2026-12-04，预览第 4 节「分类控件」/ 规格 C12）：
// 文本框（ui/Input 原子件）+ 绝对定位候选下拉。纯受控——组件不持有分类状态、
// 不调任何 IPC：提交只经 onChange 上报，显示跟随 props.value；草稿（未确认的输入）
// 是编辑态，Esc 显式还原为 value。
// 下拉（预览定值合同）：项高 28px；首项「新建「<输入>」」（Plus 14px、选中态底色，
// 仅当输入非空且不在候选里时出现）；其后是已有分类（Folder 14px）。
// 键盘：输入即过滤候选（不区分大小写、子串匹配）；↑↓ 移动高亮（循环，收起时先重开）；
// Enter 确认（高亮是候选取候选值，否则取输入的原样文本）；Esc 显式还原并收起。
// 弹窗宿主（任务 14b）：下拉展开期间经 lib/escape-consumers 登记 Esc 消费——宿主
// ui/Dialog 的 capture 监听在关弹窗之前先问登记表，故 Esc 只收下拉并还原草稿、
// 不关弹窗；登记与挂载顺序无关（Git 导入弹窗的分类字段在 review 阶段才出现，晚于
// Dialog 挂载同样成立）。组字期（isComposing）的 Esc 什么都不做，交输入法处理。
// 非弹窗宿主（技能详情面板）仍走本组件 handleKeyDown 的 Esc 分支。
// disabled（任务 14b）：输入框禁用；箭头 / 叉号 / 候选的点击处理器首行早退（零
// 副作用）、叉号带 disabled 属性；不渲染下拉（即使 open 仍为真）；不登记 Esc 消费；
// disabled 由假变真时走既有 revert()（收起 + 草稿还原），不引入第三种状态。
// 失焦：草稿（trim 后）非空且不同于 value → 提交，否则还原——「输入分类 → 直接点
// 创建」是主路径，失焦还原会静默丢输入；超长草稿失焦照常提交（拦截交给主进程唯一
// 校验点）；窗口失活（document.hasFocus() 为 false）的失焦既不提交也不还原、草稿
// 保留——点到别的窗口不等于确认（判据用 hasFocus，Chromium 里页内点击的
// relatedTarget 也可能是 null，按它判会把页内点击误当失活）。
// allowClear 为真且 value 非空时显示叉号（12px，C4；点击调 onClear 并清草稿、高亮归零，
// 位于箭头左侧、间隔 4px）；输入框右侧恒内嵌下拉箭头（ChevronDown 14px，同 ui/Select）
// ——视觉提示，点击即聚焦输入框展开下拉，不是独立的展开 / 收起开关；右侧内边距随之
// 32px / 44px。
// 超长即时提示（规格 §6.3）：草稿按码点计超 SKILL_CATEGORY_MAX_CODE_POINTS（镜像主进程
// 上限 40）时提示换「分类名最多 40 个字符」（warning 色），Enter / 点候选不提交、草稿保留。
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChevronDown, Folder, Plus, X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { registerEscapeConsumer } from '../../lib/escape-consumers';
import {
  SKILL_CATEGORY_MAX_CODE_POINTS,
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
  /** 禁用（如上传弹窗的上传锁定期）：输入框不可输，点击处理器零副作用，下拉不渲染 */
  disabled?: boolean;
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
  disabled = false,
}: Props): JSX.Element {
  // 编辑草稿：null = 未在编辑（显示 value）；非 null = 显示草稿原文
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 组件根（Esc 消费登记的判定范围：事件目标落在根内才算这个控件的事）
  const rootRef = useRef<HTMLDivElement | null>(null);

  const query = draft ?? '';
  // 输入即过滤：不区分大小写、子串匹配；候选按传入顺序
  const filtered =
    query === ''
      ? candidates
      : candidates.filter((c) => c.toLowerCase().includes(query.toLowerCase()));
  const freshName = query.trim();
  // 超长即时提示（规格 §6.3，镜像主进程 category-rules 的上限）：草稿按码点计超上限时
  // 提示换超长文案，Enter / 点候选 / 失焦都不提交（不把非法值送进父层），草稿保留
  const overLimit = [...freshName].length > SKILL_CATEGORY_MAX_CODE_POINTS;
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

  /**
   * 还原为 value 并收起（Esc / 失焦还原 / disabled 生效三处共用）。
   * useCallback 只依赖两个 setter（恒稳定）：弹窗 Esc 协作的登记 effect 与键盘
   * 处理器共用同一个引用，登记不随渲染抖动（react-hooks/exhaustive-deps）。
   */
  const revert = useCallback((): void => {
    setDraft(null);
    setOpen(false);
  }, []);

  // disabled 由假变真：收起下拉并还原草稿（复用 revert，不引入第三种状态）。
  // 挂载即 disabled 的首跑是空操作（草稿本就为 null、下拉未展开）
  useEffect(() => {
    if (disabled) revert();
  }, [disabled, revert]);

  // 弹窗 Esc 协作（任务 14b）：下拉正在显示时登记 Esc 消费，收起（或禁用）即撤。
  // 宿主 ui/Dialog 的 capture 监听在关弹窗之前先问登记表，事件目标落在本根内
  // → 只收下拉并还原草稿、弹窗不关；组字期（isComposing）的 Esc 是输入法的事，
  // 消费函数什么都不做（草稿与下拉都保留）。登记表查询发生在事件时刻，与挂载
  // 顺序无关——控件晚于 Dialog 挂载同样成立。
  // escConsumable 先算成布尔再进依赖：entries 每渲染都是新数组，直接引用会抖动重挂
  const escConsumable = open && entries.length > 0 && !disabled;
  useEffect(() => {
    if (!escConsumable) return;
    const root = rootRef.current;
    if (root === null) return;
    return registerEscapeConsumer(root, (e) => {
      if (e instanceof KeyboardEvent && e.isComposing) return;
      revert();
    });
  }, [escConsumable, revert]);

  /**
   * 失焦：草稿（trim 后）非空且不同于 value → 提交，否则还原。
   * 「输入分类 → 直接点创建」是主路径——失焦还原会静默丢弃用户输入，所以提交；
   * 超长草稿也照常提交（复审裁定）：拦截交给主进程唯一校验点 normalizeSkillCategory，
   * 中文错误用户看得见、能改。Enter / 点候选的超长拦截不变（裁定 B）。
   * 窗口失活（document.hasFocus() 为 false）的失焦：既不提交也不还原，保留草稿——
   * 点到别的窗口不等于确认。判据用 hasFocus 而不是 relatedTarget：Chromium 实测点
   * 禁用按钮 / 段落文字 / 页内空白时 blur 的 relatedTarget 也是 null（hasFocus 仍 true），
   * 按 relatedTarget 判会把「先点标题文字再点创建」的页内点击当失活、分类静默丢失。
   */
  const handleBlur = (): void => {
    if (!document.hasFocus()) return;
    if (draft !== null) {
      const trimmed = draft.trim();
      if (trimmed !== '' && trimmed !== value) onChange(trimmed);
    }
    revert();
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>): void => {
    setDraft(e.target.value);
    setOpen(true);
    setHighlight(0);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
    // IME 组字期的 Enter / 方向键是输入法的事，不触发确认与移动
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (entries.length === 0) return;
      // 已聚焦但下拉收起（Esc / Enter 之后）：↓ / ↑ 先重新展开，不移动
      if (!open) {
        e.preventDefault();
        setOpen(true);
        setHighlight(0);
        return;
      }
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setHighlight((activeIdx + delta + entries.length) % entries.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (overLimit) return; // 超长：不提交（高亮候选也一样），保留草稿让提示在场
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
    <div ref={rootRef} className="flex flex-col gap-1">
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
          onBlur={handleBlur}
          placeholder={placeholder}
          autoComplete="off"
          disabled={disabled}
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
            disabled={disabled}
            onClick={() => {
              if (disabled) return; // 禁用期零副作用
              // 草稿一并清掉：清完列表换成全部候选，高亮归零（与「换了一份列表就归零」一致），
              // 否则残留高亮位上的项会被下一次 Enter 提交
              setDraft(null);
              setHighlight(0);
              onClear?.();
            }}
          >
            <X size={12} strokeWidth={1.75} aria-hidden />
          </button>
        )}
        <span
          // 下拉箭头（C4 / 预览：14px、text-tertiary、右侧内嵌垂直居中，同 ui/Select）——
          // 视觉提示：点击等于聚焦输入框展开下拉，不是独立的展开 / 收起开关。
          // Esc / Enter 收起后输入框仍有焦点，再 focus() 不触发 onFocus——这里显式重开
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-tertiary"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            if (disabled) return; // 禁用期零副作用（禁用输入框也不可聚焦）
            inputRef.current?.focus();
            setOpen(true);
            setHighlight(0);
          }}
        >
          <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
        </span>
        {open && entries.length > 0 && !disabled && (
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
                  // 按下不夺焦点：click 才能落在仍处编辑态的控件上；超长时不提交（草稿保留让提示在场）
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (disabled) return; // 禁用期零副作用（下拉此时本就不渲染，纵深防御）
                    if (overLimit) return;
                    commit(entry.value);
                  }}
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
      <span className={cn('text-xs', overLimit ? 'text-status-warning' : 'text-tertiary')}>
        {overLimit ? `分类名最多 ${SKILL_CATEGORY_MAX_CODE_POINTS} 个字符` : HINT}
      </span>
    </div>
  );
}
