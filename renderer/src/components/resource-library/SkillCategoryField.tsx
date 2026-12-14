// renderer/src/components/resource-library/SkillCategoryField.tsx
//
// 技能分类控件（技能库界面优化 2026-12-04，预览第 4 节「分类控件」/ 规格 C12）：
// 文本框（ui/Input 原子件）+ 绝对定位候选下拉。纯受控——组件不持有分类状态、
// 不调任何 IPC：提交只经 onChange 上报，显示跟随 props.value；草稿（未确认的输入）
// 是编辑态，Esc 显式还原为 value。
// 下拉（预览定值合同）：项高 28px；首项「新建「<输入>」」（Plus 14px、选中态底色，
// 仅当输入非空且不在候选里时出现）；其后是已有分类（Folder 14px）。
// 键盘：输入即过滤候选（不区分大小写、子串匹配）；↑↓ 移动高亮（循环，收起时先重开，
// 重开时高亮落当前值所在项——见下方 G2 说明）；Enter 确认（高亮是候选取候选值，否则
// 取输入的原样文本；展开时无高亮项则只收起、不改分类；提交值等于当前 value 时不进
// 父层——与失焦提交同口径）；Esc 显式还原并收起。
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
// 组字失焦（D1 修复轮，2026-12-05 真机验收）：仍在组字中、或组字「刚结束」→ 不提交、
// 还原。失焦时 Chromium 先把组字文本落成明文（compositionend 在 blur 之前、同一任务
// 里），组字结束记一个「刚结束」标记、下一个宏任务清掉（setTimeout(…, 0)，卸载时清
// 定时器）——blur 时标记还在 = 这次组字是失焦逼出来的，用户没确认过，拼音不得提交
// 成分类。用户自己确认过的组字（选词上屏之后再去点别处）失焦发生在后续任务里，标记
// 已清，照常提交上屏后的文本；用输入法打拉丁字母（Enter 原样上屏）后失焦同理。
// 候选项（D2 修复轮）：文字单行截断（省略号）+ title 全名，行高保持 28px（C12），
// 图标 shrink-0 不被挤压——「新建「…」」项与已有分类项同处理。
// allowClear 为真且 value 非空时显示叉号（12px，C4，位于箭头左侧、间隔 4px）：点击
// 调 onClear 并清草稿、高亮置回「跟随 value」——叉号清掉的是值不是输入，父层回写
// 新值后按新值派生、清空即无高亮（M1 微调轮，与「无输入的 Enter 不改分类」同口径）。
// 输入框右侧恒内嵌下拉箭头（ChevronDown 14px，同 ui/Select）
// ——视觉提示，点击即聚焦输入框展开下拉，不是独立的展开 / 收起开关；右侧内边距随之
// 32px / 44px。
// 提示行（R-F2，2026-12-05 验收反馈）：默认「选已有分类，或输入新分类」；宿主自带
// 占位提示时传 hideHint，默认提示行不渲染、只留占位一句——hideHint 不吞超长警示
// （超长时提示行仍在、内容换警示文案）。
// 超长即时提示（规格 §6.3）：有草稿时按草稿、无草稿时按 value（trim 后按码点计，
// G3——超长默认值如 Git 导入的仓库名也要有即时提示）超 SKILL_CATEGORY_MAX_CODE_POINTS
// （镜像主进程上限 40）时提示换「分类名最多 40 个字符」。提交拦截只对未确认的草稿：
// 超长草稿 Enter / 点候选不提交、草稿保留；失焦照常提交（拦截交给主进程唯一校验点
// 与详情面板的渲染层兜底）；无草稿时超长 value 不拦换选（点候选 / Enter 提交的是
// 候选值，本来就是合法名字）。
// 展开高亮（G2，补充轮裁定；M2 微调轮改为持续派生）：无草稿且未导航（聚焦 / 点箭头 /
// 收起后按 ↓ / ↑ 重开 / 叉号清值后）时，高亮恒等于 value 在当前候选里的位置；value
// 不在候选里（空值、「未分类」或任何不在候选的名字——候选恒不含「未分类」）→ 无
// 高亮。没有高亮项的 Enter 只收起（草稿为空时输入框回到 value）、不调 onChange——
// 详情面板即时生效，一次没输入的 Enter 不得改掉分类。候选在展开期间变化（后台
// resource:changed 重拉 / 父层回写 value）后按新候选派生、不钳位（M2）。方向键从
// 「无高亮」出发：↓ 到首项、↑ 到末项，之后循环移动照旧（移动后落显式位置）。有草稿
// （未确认输入）时与输入态同语义、高亮归零。
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { ChevronDown, Folder, Plus, X } from 'lucide-react';
import { cn } from '../../lib/cn';
import { registerEscapeConsumer } from '../../lib/escape-consumers';
import { fuzzyFilterRecords, type SearchField } from '../../lib/fuzzy-match';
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
  /** 宿主自带占位提示时设它——只留一句不重复；超长警示不受影响 */
  hideHint?: boolean;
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

const HINT = '选已有分类，或输入新分类';

/** 技能分类候选模糊匹配字段配置（spec 2026-12-13 §4.5.2） */
const CATEGORY_SEARCH_FIELDS = (c: string): SearchField[] => [
  { text: c, weight: 1, mode: 'fuzzy' },
];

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
  hideHint = false,
  allowClear,
  onClear,
  disabled = false,
}: Props): JSX.Element {
  // 编辑草稿：null = 未在编辑（显示 value）；非 null = 显示草稿原文
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // 下拉高亮：null = 跟随 value（无草稿且未导航的默认态——展开 / 叉号清值后按当前
  // 候选派生，候选变化即跟随，M2）；数字 = 显式位置（输入归零 / 方向键移动后）
  const [highlight, setHighlight] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 组件根（Esc 消费登记的判定范围：事件目标落在根内才算这个控件的事）
  const rootRef = useRef<HTMLDivElement | null>(null);
  // 组字跟踪（D1 修复轮；不参与渲染，用 ref 不用 state）：isComposingRef = 输入法
  // 组字进行中；justEndedRef = 组字「刚结束」标记（下一个宏任务清掉，卸载时清
  // 定时器）——失焦逼出来的 compositionend 与 blur 同任务，blur 时标记还在即视为
  // 未确认（见 handleBlur）
  const isComposingRef = useRef(false);
  const justEndedRef = useRef(false);
  const compositionTimerRef = useRef<number | null>(null);

  const query = draft ?? '';
  // 输入即过滤：空/纯空白保持传入顺序，非空走统一模糊跳词与无序多词打分（spec 2026-12-13 §4.5.2）
  const filtered =
    query.trim() === ''
      ? candidates
      : fuzzyFilterRecords(candidates, query, CATEGORY_SEARCH_FIELDS).items;
  const freshName = query.trim();
  // 超长即时提示（规格 §6.3，镜像主进程 category-rules 的上限）：有草稿看草稿、
  // 无草稿看 value（trim 后按码点计，G3——超长默认值也要有即时提示）
  const shownName = draft !== null ? freshName : value.trim();
  const overLimit = [...shownName].length > SKILL_CATEGORY_MAX_CODE_POINTS;
  // 提交拦截只对未确认的草稿（G1 注释勘正：失焦对超长草稿照常提交，拦截交给
  // 主进程唯一校验点与详情面板的渲染层兜底；无草稿时点候选 / Enter 换选提交的是
  // 候选值，不被 value 的超长拦住）
  const draftOverLimit = draft !== null && overLimit;
  // 新建项仅当输入非空且不在候选里（与已有分类精确同名就不算新建）
  const hasCreate = freshName !== '' && !candidates.includes(freshName);
  const entries: DropdownEntry[] = [
    ...(hasCreate ? [{ kind: 'create' as const, value: freshName }] : []),
    ...filtered.map((c) => ({ kind: 'existing' as const, value: c })),
  ];
  // 无草稿且未导航（highlight === null）：高亮跟随 value 在当前候选里的位置（不在
  // 则 -1）——候选在展开期间变化（父层重拉 / 叉号清值回写）后按新候选派生、不钳位
  // （M2）；显式数字位置只在输入归零与方向键移动后存在，钳到末项的老规矩只对它生效
  const activeIdx =
    draft === null && highlight === null
      ? entries.findIndex((e) => e.kind === 'existing' && e.value === value)
      : highlight === null
        ? 0
        : entries.length === 0
          ? 0
          : Math.min(highlight, entries.length - 1);

  const commit = (next: string): void => {
    // 与失焦提交同口径：next 等于当前 value 时不进父层（G2——详情面板即时生效，
    // 聚焦后直接 Enter 落在高亮=当前值上，一次没输入的 Enter 不得触发写库）
    if (next !== value) onChange(next);
    setDraft(null);
    setOpen(false);
    // 提交后回到「跟随 value」——下次展开按（可能已被父层回写的）新值派生
    setHighlight(null);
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

  // 「刚结束」标记的宏任务定时器：卸载即清（防泄漏）
  useEffect(() => {
    return () => {
      if (compositionTimerRef.current !== null) {
        clearTimeout(compositionTimerRef.current);
        compositionTimerRef.current = null;
      }
    };
  }, []);

  // 组字跟踪（D1 修复轮）：compositionstart → 组字中（上一轮的「刚结束」标记作废）；
  // compositionend → 组字结束 + 记「刚结束」标记，下一个宏任务清掉。用户确认组字
  // （选词 / Enter 上屏）后到失焦之间隔了宏任务，标记已清、照常提交；失焦逼出的
  // compositionend 与 blur 同任务，标记还在 → 不提交。
  const handleCompositionStart = (): void => {
    isComposingRef.current = true;
    justEndedRef.current = false;
  };

  const handleCompositionEnd = (): void => {
    isComposingRef.current = false;
    justEndedRef.current = true;
    if (compositionTimerRef.current !== null) clearTimeout(compositionTimerRef.current);
    compositionTimerRef.current = window.setTimeout(() => {
      justEndedRef.current = false;
      compositionTimerRef.current = null;
    }, 0);
  };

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
   * 组字未确认（D1 修复轮）：仍在组字中、或「刚结束」标记还在（= 这次 compositionend
   * 是失焦逼出来的，用户没有确认过）→ 不提交，走还原（草稿回 value、下拉收起）。
   */
  const handleBlur = (): void => {
    if (!document.hasFocus()) return;
    if (isComposingRef.current || justEndedRef.current) {
      // 组字态不活着走出失焦（N2）：「组字中直接 blur、无 compositionend」的形态下
      // 不复位，会把之后所有页内失焦堵成不提交。Chromium 上失焦必先发 compositionend，
      // 该形态当下不可达，此处是健壮性兜底；「刚结束」标记随宏任务自清，不用管
      isComposingRef.current = false;
      revert();
      return;
    }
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
      // 已聚焦但下拉收起（Esc / Enter 之后）：↓ / ↑ 先重新展开，不移动——
      // 无草稿时高亮跟随 value（与聚焦 / 点箭头一致，G2）
      if (!open) {
        e.preventDefault();
        setOpen(true);
        setHighlight(draft === null ? null : 0);
        return;
      }
      e.preventDefault();
      // 从「无高亮」出发（G2 补充轮裁定）：↓ 到首项、↑ 到末项；之后循环移动照旧
      if (activeIdx === -1) {
        setHighlight(e.key === 'ArrowDown' ? 0 : entries.length - 1);
        return;
      }
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      setHighlight((activeIdx + delta + entries.length) % entries.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (draftOverLimit) return; // 超长草稿：不提交（高亮候选也一样），保留草稿让提示在场
      if (open && entries.length > 0) {
        const entry = entries[activeIdx];
        // 无高亮项（value 不在候选里的展开态）：只收起（草稿为空时输入框回到
        // value）、不调 onChange——一次没输入的 Enter 不得改掉分类（G2 补充轮裁定）
        if (!entry) {
          revert();
          return;
        }
        commit(entry.value);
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
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onFocus={() => {
            setOpen(true);
            // 无草稿展开：高亮跟随 value（G2）；有草稿（窗口失活后重聚焦）
            // 是未确认输入，按输入态语义归零
            setHighlight(draft === null ? null : 0);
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
              // 草稿一并清掉；高亮置回「跟随 value」（M1 微调轮）：叉号清掉的是值
              // 不是输入——不得残留旧高亮位，父层回写新值后按新值派生（清空 →
              // 无高亮），直接 Enter 不会选中任何候选
              setDraft(null);
              setHighlight(null);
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
            // 与聚焦同口径：无草稿跟随 value（G2），有草稿归零
            setHighlight(draft === null ? null : 0);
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
              // D2 修复轮：超长候选名文字单行截断（省略号 + title 全名），图标 shrink-0 不被挤压；
              // 「新建「…」」项与已有分类项同处理（title = 完整显示文案）
              const label = entry.kind === 'create' ? `新建「${entry.value}」` : entry.value;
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
                  // 按下不夺焦点：click 才能落在仍处编辑态的控件上；超长草稿不提交（草稿保留让提示在场）
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (disabled) return; // 禁用期零副作用（下拉此时本就不渲染，纵深防御）
                    if (draftOverLimit) return;
                    commit(entry.value);
                  }}
                >
                  {entry.kind === 'create' ? (
                    <Plus size={14} strokeWidth={1.75} aria-hidden className="shrink-0" />
                  ) : (
                    <Folder size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
                  )}
                  <span className="min-w-0 truncate" title={label}>
                    {label}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {(!hideHint || overLimit) && (
        <span className={cn('text-xs', overLimit ? 'text-status-warning' : 'text-tertiary')}>
          {overLimit ? `分类名最多 ${SKILL_CATEGORY_MAX_CODE_POINTS} 个字符` : HINT}
        </span>
      )}
    </div>
  );
}
