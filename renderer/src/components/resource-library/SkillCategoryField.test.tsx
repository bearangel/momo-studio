// renderer/src/components/resource-library/SkillCategoryField.test.tsx
//
// 分类控件（技能库界面优化 2026-12-04，预览第 4 节 / 规格 C12）：
//   - categoryCandidates：经 skillCategoryOf 取名、去重、剔「未分类」、纯按名称排序
//     （zh-Hans；「系统预置」不置顶——置顶是列表分组 groupSkillsByCategory 的规则）
//   - 控件：纯受控（不持有分类状态、不调任何 IPC），文本框 + 绝对定位候选下拉
//     输入即过滤（不区分大小写、子串）；首项「新建「<输入>」」仅当输入非空且不在候选里；
//     ↑↓ 移动高亮（循环，收起时先重开）；Enter 确认（高亮是候选取候选值，否则取输入
//     原样文本；展开时无高亮项——value 不在候选里——Enter 只收起不改分类，见文末
//     「展开高亮与无高亮 Enter」describe）；Esc 显式还原并收起；失焦（页内）按草稿
//     提交或还原——「输入分类 → 直接点创建」是主路径；窗口失活（document.hasFocus()
//     为 false）的失焦不提交
//     不还原、草稿保留——点到别的窗口不等于确认；超长（>40 码点）即时提示、Enter 与
//     点候选不提交；allowClear 且 value 非空时点叉号清草稿调 onClear。
//   - 「页内失焦」用例一律先 act(() => input.focus()) 真实聚焦再 fireEvent.blur——
//     jsdom 24 的 document.hasFocus() 读 _lastFocusedElement，fireEvent.focus 不置位。
import { afterEach, describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { SkillCategoryField, categoryCandidates } from './SkillCategoryField';
import { Dialog } from '../ui/Dialog';

const CANDIDATES = ['数据库', 'superpowers', 'Office Pro'];
const HINT = '选已有分类，或输入新分类';
const OVER_LIMIT_HINT = '分类名最多 40 个字符';

interface FieldProps {
  value?: string;
  candidates?: string[];
  placeholder?: string;
  allowClear?: boolean;
  hideHint?: boolean;
  onChange?: (next: string) => void;
  onClear?: () => void;
}

/** 渲染控件并返回 spy 与输入框（fireEvent.change 不聚焦，键盘用例先 fireEvent.focus） */
function renderField(props: FieldProps = {}) {
  const onChange = props.onChange ?? vi.fn();
  const onClear = props.onClear ?? vi.fn();
  const view = render(
    <SkillCategoryField
      value={props.value ?? ''}
      onChange={onChange}
      candidates={props.candidates ?? CANDIDATES}
      placeholder={props.placeholder}
      allowClear={props.allowClear}
      hideHint={props.hideHint}
      onClear={onClear}
    />,
  );
  const input = screen.getByRole('textbox') as HTMLInputElement;
  return { onChange, onClear, input, container: view.container };
}

/** 取当前下拉全部选项 */
function options(): HTMLElement[] {
  return screen.getAllByRole('option');
}

/** 输入框右侧的下拉箭头（视觉提示：点击=聚焦输入框） */
function arrowOf(container: HTMLElement): SVGSVGElement | null {
  return container.querySelector<SVGSVGElement>('svg.lucide-chevron-down');
}

/**
 * 受控父层夹具：父层真实响应 onChange / onClear（清空）——仿真对话框里的真实用法，
 * 用于「点叉号后输入框为空」这类需要父层跟着变的用例。
 */
function ControlledHarness({ onClear }: { onClear: () => void }) {
  const [value, setValue] = useState('数据库');
  return (
    <SkillCategoryField
      value={value}
      onChange={setValue}
      candidates={CANDIDATES}
      allowClear
      onClear={() => {
        onClear();
        setValue('');
      }}
    />
  );
}

/**
 * Dialog 宿主夹具（任务 14b）：真实的 ui/Dialog 做宿主（不手写仿真监听），值由
 * 父层持有。showField 控制分类字段是否在树里（仿真 Git 导入 review 阶段才挂载的
 * 形态——控件晚于 Dialog 出现）；disabled 透传给字段。
 */
function DialogHost({
  onClose,
  showField = true,
  disabled = false,
}: {
  onClose: () => void;
  showField?: boolean;
  disabled?: boolean;
}) {
  const [value, setValue] = useState('数据库');
  return (
    <Dialog open onClose={onClose} title="宿主弹窗">
      {showField && (
        <SkillCategoryField value={value} onChange={setValue} candidates={CANDIDATES} disabled={disabled} />
      )}
    </Dialog>
  );
}

describe('categoryCandidates', () => {
  afterEach(() => {
    // 兜底恢复 vi.spyOn(document, 'hasFocus') 等 spy，防用例中途断言失败时泄漏到后续用例
    vi.restoreAllMocks();
  });

  it('去重、剔「未分类」、纯按名称排序（系统预置不置顶）', () => {
    expect(
      categoryCandidates([
        { skillCategory: '数据库' },
        { skillCategory: ' 数据库 ' }, // trim 后同名 → 去重
        { skillCategory: 'superpowers' },
        { skillCategory: '未分类' }, // 剔除
        { skillCategory: '系统预置' }, // 保留，但不置顶（按名称落位）
        {}, // 缺字段 → 未分类 → 剔除
        { skillCategory: '   ' }, // 纯空白 → 未分类 → 剔除
      ]),
    ).toEqual(['superpowers', '数据库', '系统预置']);
    expect(categoryCandidates([])).toEqual([]);
    // 全是未分类 → 空
    expect(categoryCandidates([{}, { skillCategory: '未分类' }])).toEqual([]);
  });
});

describe('SkillCategoryField', () => {
  it('初始渲染：输入框显示 value、提示文案在、下拉未展开', () => {
    const { input } = renderField({ value: '数据库' });
    expect(input.value).toBe('数据库');
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('placeholder 透传到输入框', () => {
    const { input } = renderField({ placeholder: '例如：数据库' });
    expect(input.placeholder).toBe('例如：数据库');
  });

  it('聚焦展开候选（全部候选按传入顺序）；输入为空时无「新建」项', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    expect(screen.getByRole('listbox')).toBeTruthy();
    const labels = options().map((o) => o.textContent);
    expect(labels).toEqual(['数据库', 'superpowers', 'Office Pro']);
    expect(screen.queryByText(/新建/)).toBeNull();
  });

  it('输入即过滤候选（不区分大小写、子串匹配）', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'POWER' } });
    const labels = options().map((o) => o.textContent);
    expect(labels).toContain('superpowers');
    expect(labels).not.toContain('数据库');
    expect(labels).not.toContain('Office Pro');
  });

  it('输入支持跳词与无序多词过滤候选，并按相关度排序（空输入保原序）', () => {
    const { input } = renderField({
      candidates: ['数据库迁移工具', 'Office Pro 文档', '数具'],
    });
    fireEvent.focus(input);
    expect(options().map((o) => o.textContent)).toEqual(['数据库迁移工具', 'Office Pro 文档', '数具']);

    // 跳词：「数具」精确命中「数具」排在跳词命中「数据库迁移工具」之前
    fireEvent.change(input, { target: { value: '数具' } });
    expect(options().map((o) => o.textContent)).toEqual(['数具', '数据库迁移工具']);

    // 无序多词：「pro office」命中「Office Pro 文档」（首项为新建项）
    fireEvent.change(input, { target: { value: 'pro office' } });
    expect(options().map((o) => o.textContent)).toEqual(['新建「pro office」', 'Office Pro 文档']);
  });

  it('首项「新建「<输入>」」仅当输入非空且不在候选里；输入恰为候选名时不出现', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'brand new' } });
    expect(options()[0]!.textContent).toBe('新建「brand new」');
    // 输入恰为候选名（trim 后）→ 无新建项，过滤后列出自身
    fireEvent.change(input, { target: { value: '数据库' } });
    expect(screen.queryByText(/新建/)).toBeNull();
    expect(options().map((o) => o.textContent)).toEqual(['数据库']);
  });

  it('展开且无输入 + value 为空（不在候选里）→ 无任何高亮项（aria-selected 全 false）', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    expect(options().every((o) => o.getAttribute('aria-selected') !== 'true')).toBe(true);
  });

  it('value 为空（弹窗宿主的形态）→ 聚焦展开直接 Enter：onChange 不被调、只收起、输入框仍显示 value', () => {
    const { input, onChange } = renderField({ value: '' });
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('');
  });

  it('Enter 确认：高亮是「新建」时取输入的原样文本', () => {
    const { input, onChange } = renderField({});
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'brand new' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('brand new');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('↑↓ 移动高亮（无高亮时 ↑ 直接到末项；之后循环照旧：↓ 到末项后回首项）', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    // ↑ 从「无高亮」（value 为空不在候选）直接到末项（2）
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options()[2]!.getAttribute('aria-selected')).toBe('true');
    // ↓ 两步：2 → 0 → 1
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('false');
  });

  it('↑↓ 移动后 Enter 取当前高亮的候选值', () => {
    const onChange = vi.fn();
    const { input } = renderField({ onChange });
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // 无高亮 → 首项（数据库）
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('数据库');
  });

  it('Esc：还原为 value 并收起下拉，不触发 onChange；Esc 后失焦也不提交', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    expect(input.value).toBe('dat');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('数据库');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    // Esc 后失焦（草稿已被 Esc 清掉）：仍不提交、输入框是 value
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('数据库');
  });

  it('Esc 收起后输入框仍有焦点：按 ↓ / 点箭头都重新展开（选完想改选的高频路径）', () => {
    const { input, container } = renderField({});
    // 真实焦点（act + input.focus()）：jsdom 里 fireEvent.focus 不改 activeElement，
    // 那样箭头里的 focus() 会真的派发 focus 事件、把「展开」的功劳记到 onFocus 头上——
    // 箭头退化为只 focus() 时本用例必须红（变异已验证）
    act(() => {
      input.focus();
    });
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    // ↓ 重新展开（此时已聚焦，再 focus() 不会触发 onFocus——必须由 ↓ 自己展开）
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('listbox')).toBeTruthy();
    // 再 Esc 收起，点箭头同样重新展开
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    const arrow = arrowOf(container)!.parentElement!;
    fireEvent.mouseDown(arrow); // 不夺焦点
    fireEvent.click(arrow);
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('编辑中点叉号：草稿被清、onClear 被调、输入框随父层回空、高亮置无 → 直接 Enter 不提交（↓ 后 Enter 才提交首项）', () => {
    const onClear = vi.fn();
    render(<ControlledHarness onClear={onClear} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    // 输入 'o'（两项候选 + 新建）→ ↓ 把高亮移到第 1 项 → 点叉号
    fireEvent.change(input, { target: { value: 'o' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('button', { name: '清除分类' }));
    expect(onClear).toHaveBeenCalledTimes(1);
    // 父层清空 value、草稿也已清 → 输入框为空
    expect(input.value).toBe('');
    // 叉号后高亮置「无」（M1 微调轮）：清掉的是值不是输入——不得残留旧高亮位，
    // 也不落首项（值已回空，与「无输入的 Enter 不改分类」同口径）
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    // 直接 Enter：无高亮 → 只收起、不提交（输入框仍是空值）
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('');
    // ↓ 重开（无草稿 → 无高亮），再 ↓ 从无高亮到首项，此时 Enter 才提交首项
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // 重开，不移动
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.value).toBe('数据库'); // 父层回写
    expect(screen.queryByText(/新建「/)).toBeNull();
  });

  it('失焦提交：草稿（trim 后）非空且不同于 value → onChange(trim 后的草稿)；提交后再失焦不重复提交', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '  爬虫  ' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('爬虫');
    // 草稿已清、父层未更新（夹具不回写）→ 显示回落 props.value
    expect(input.value).toBe('数据库');
    expect(screen.queryByRole('listbox')).toBeNull();
    // 草稿已清，之后的失焦不再提交
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('失焦还原：草稿为空 → 不提交、输入框回到 value；再次失焦仍不提交', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('数据库');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('失焦还原：草稿 trim 后等于 value → 不提交、输入框回到 value；再次失焦仍不提交', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: ' 数据库 ' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('数据库');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('失焦时草稿超长照常提交（复审裁定：拦截交给主进程唯一校验点）→ onChange(trim)', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('a'.repeat(41));
  });

  it('页内点到不可聚焦处（relatedTarget null 但 hasFocus true）→ 照常提交（回归锁）', () => {
    // Chromium 实测：点禁用按钮 / 段落文字 / 页内空白时 blur 的 relatedTarget 为 null，
    // 但 document.hasFocus() 仍 true——必须走页内提交，否则分类静默丢失
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus(); // jsdom 真实聚焦 → document.hasFocus() true
    });
    fireEvent.change(input, { target: { value: '爬虫' } });
    fireEvent.blur(input); // 不带 relatedTarget
    expect(document.hasFocus()).toBe(true); // 用例前提：仍是页内失焦语义
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('爬虫');
    expect(input.value).toBe('数据库'); // 草稿清、显示回落 props.value
  });

  it('窗口失活（document.hasFocus() false）的失焦：不提交、不还原、草稿保留（点到别的窗口不等于确认）', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('dat'); // 草稿保留
    hasFocusSpy.mockRestore();
    // 回到窗口（重新聚焦）后草稿仍在、下拉照常可用
    fireEvent.focus(input);
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('dat'); // 之前的草稿仍可确认
  });

  it('点候选项：onChange(候选值) 并收起', () => {
    const { input, onChange } = renderField({});
    fireEvent.focus(input);
    fireEvent.click(screen.getByText('superpowers'));
    expect(onChange).toHaveBeenCalledWith('superpowers');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('纯受控：提交经 onChange 上报，输入框显示跟随 props.value（父层不更新则回显旧值）', () => {
    const { input, onChange } = renderField({ value: '' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'dat' } });
    fireEvent.keyDown(input, { key: 'Enter' }); // 高亮「新建」→ onChange('dat')
    expect(onChange).toHaveBeenCalledWith('dat');
    expect(input.value).toBe(''); // 草稿清空、显示回落 props.value
  });

  it('IME 组字期：isComposing 的 Enter / ↑↓ / Esc 不提交、不移动、不还原', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'o' } }); // 拼音组字中的半截输入（两项候选 + 新建）
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('o'); // 没提交
    expect(screen.getByRole('listbox')).toBeTruthy(); // 也没收起
    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true'); // 高亮没动
    expect(options()[1]!.getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input.value).toBe('o'); // 没还原
    expect(onChange).not.toHaveBeenCalled();
  });

  it('三处 mousedown preventDefault：叉号 / 箭头 / 候选项按下不夺焦点', () => {
    const { container, input } = renderField({ value: '数据库', allowClear: true });
    fireEvent.focus(input);
    const targets = [
      ['叉号', screen.getByRole('button', { name: '清除分类' })],
      ['箭头', arrowOf(container)!.parentElement!],
      ['候选项', screen.getByText('superpowers')],
    ] as const;
    for (const [name, el] of targets) {
      // 可取消的 mousedown：真浏览器里若不 preventDefault，输入框 blur → 列表在 click 前卸载，鼠标选择整体失效
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      el.dispatchEvent(down);
      expect(down.defaultPrevented, `${name} 的 mousedown 应被 preventDefault`).toBe(true);
    }
  });

  it('超长即时提示：草稿超 40 码点 → 提示换超长文案，Enter / 点候选都不提交、草稿保留', () => {
    // 夹具带一个超长候选（组件信任调用方），超长草稿是它的子串 → 下拉里确有候选项可点
    const { input, onChange } = renderField({ candidates: ['superpowers', 'x'.repeat(45)] });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'x'.repeat(41) } });
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('x'.repeat(41)); // 草稿保留
    fireEvent.click(screen.getByText('x'.repeat(45))); // 点候选项也不提交
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('x'.repeat(41));
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy(); // 提示仍在场
  });

  it('超长按码点计而非 UTF-16 单元：21 个 emoji（42 单元 / 21 码点）不算超长', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '😀'.repeat(21) } });
    expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('降到 40 码点 → 提示恢复原文案', () => {
    const { input } = renderField({});
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
    fireEvent.change(input, { target: { value: 'a'.repeat(40) } });
    expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
    expect(screen.getByText(HINT)).toBeTruthy();
  });

  it('allowClear 且 value 非空 → 叉号与下拉箭头同时渲染，点叉号调 onClear（不调 onChange）', () => {
    const { container, onClear, onChange } = renderField({ value: '数据库', allowClear: true });
    const clearBtn = screen.getByRole('button', { name: '清除分类' });
    // 叉号定值：C4 明写 12px（箭头才是 14px）
    const clearSvg = clearBtn.querySelector('svg.lucide-x');
    expect(clearSvg).toBeTruthy();
    expect(clearSvg!.getAttribute('width')).toBe('12');
    expect(clearSvg!.getAttribute('stroke-width')).toBe('1.75');
    // 下拉箭头恒在（C4：叉号与箭头并排，箭头在右）；定值 14px / stroke 1.75
    const arrow = arrowOf(container);
    expect(arrow).toBeTruthy();
    expect(arrow!.getAttribute('width')).toBe('14');
    expect(arrow!.getAttribute('stroke-width')).toBe('1.75');
    fireEvent.click(clearBtn);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('allowClear 缺省 → 无叉号、只有箭头（即使 value 非空）', () => {
    const { container } = renderField({ value: '数据库' });
    expect(screen.queryByRole('button', { name: '清除分类' })).toBeNull();
    expect(arrowOf(container)).toBeTruthy();
  });

  it('value 为空 → 即使 allowClear 也无叉号；箭头仍在', () => {
    const { container } = renderField({ value: '', allowClear: true });
    expect(screen.queryByRole('button', { name: '清除分类' })).toBeNull();
    expect(arrowOf(container)).toBeTruthy();
  });

  it('点箭头 = 聚焦输入框并展开下拉（视觉提示，不是独立开关）', () => {
    const { container, input } = renderField({});
    expect(screen.queryByRole('listbox')).toBeNull();
    const arrow = arrowOf(container)!.parentElement!;
    fireEvent.mouseDown(arrow); // 不夺焦点
    fireEvent.click(arrow);
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  // ── R-F2（2026-12-05 验收反馈）：宿主弹窗自带占位提示时只留一句 ──────────
  // 经 renderField 走（覆盖 FieldProps→组件的 hideHint 透传本身）
  it('hideHint：默认提示行不渲染；输入与候选下拉照常', () => {
    const { input } = renderField({ hideHint: true });
    expect(screen.queryByText(HINT)).toBeNull();
    fireEvent.focus(input);
    expect(options().map((o) => o.textContent)).toEqual(CANDIDATES);
    // 输入照常过滤（hideHint 不影响输入路径）：「数据」过滤出命中的候选；
    // 输入非空且不在候选里 → 「新建」项照常在首（输入路径整体不受 hideHint 影响）
    fireEvent.change(input, { target: { value: '数据' } });
    expect(options().map((o) => o.textContent)).toEqual(['新建「数据」', '数据库']);
  });

  it('hideHint 不吞超长提示：草稿超 40 码点出现超长文案，降回后提示行消失', () => {
    render(<SkillCategoryField value="" onChange={vi.fn()} candidates={CANDIDATES} hideHint />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'a'.repeat(41) } });
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
    fireEvent.change(input, { target: { value: 'ok' } });
    expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
    // 降回后提示行整行消失（hideHint 在，不回落默认文案）
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

// ── G2 修复波 + 补充轮裁定：展开时高亮落当前值；无高亮项的 Enter 不改分类 ──────
// 此前展开（聚焦 / 点箭头 / 收起后按 ↓ / ↑ 重开）一律高亮归零——详情面板即时生效，
// 首项 ≠ 当前值时一次没输入的 Enter 就把分类改掉。修法：无草稿展开时高亮落到等于
// 当前 value 的候选项；value 不在候选里（空值、「未分类」或任何不在候选的名字）→
// 不高亮任何项，没有高亮项的 Enter 只收起（草稿为空时输入框回到 value）、不改分类；
// 方向键从「无高亮」出发 ↓ 到首项、↑ 到末项；输入照旧把高亮归零。
describe('SkillCategoryField — 展开高亮与无高亮 Enter（G2 修复波 + 补充轮）', () => {
  it('聚焦展开：高亮落在等于当前 value 的候选项上', () => {
    const { input } = renderField({ value: 'superpowers' });
    fireEvent.focus(input);
    const labels = options().map((o) => o.textContent);
    const valueIdx = labels.indexOf('superpowers');
    expect(valueIdx).toBeGreaterThan(0); // 用例前提：当前值不在首项
    expect(options()[valueIdx]!.getAttribute('aria-selected')).toBe('true');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('false');
  });

  it('点箭头重开：高亮同样落在当前值所在项', () => {
    const { container, input } = renderField({ value: 'Office Pro' });
    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: 'Escape' }); // 收起
    expect(screen.queryByRole('listbox')).toBeNull();
    const arrow = arrowOf(container)!.parentElement!;
    fireEvent.mouseDown(arrow);
    fireEvent.click(arrow);
    expect(options().map((o) => o.textContent)).toContain('Office Pro');
    expect(
      options().find((o) => o.textContent === 'Office Pro')!.getAttribute('aria-selected'),
    ).toBe('true');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('false');
  });

  it('收起后按 ↓ 重开：高亮落在当前值所在项（不再是首项）', () => {
    const { input } = renderField({ value: 'Office Pro' });
    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // 重开，不移动
    expect(
      options().find((o) => o.textContent === 'Office Pro')!.getAttribute('aria-selected'),
    ).toBe('true');
  });

  it('value 为空 → 无任何高亮项（空值不在候选里）', () => {
    const { input } = renderField({ value: '' });
    fireEvent.focus(input);
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
  });

  it('value 为「未分类」（候选恒不含它）→ 聚焦展开无高亮 → 直接 Enter：不提交、只收起、输入框仍显示 value', () => {
    const { input, onChange } = renderField({ value: '未分类' });
    fireEvent.focus(input);
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('未分类');
  });

  it('无高亮时方向键：↓ → 高亮首项（Enter 提交首项）；收起重开后 ↑ → 高亮末项（Enter 提交末项）', () => {
    const { input, onChange } = renderField({ value: '不在候选的分类' });
    fireEvent.focus(input);
    // 前提：value 不在候选里 → 展开后无高亮
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('数据库');
    // 无高亮的 Enter 只收起（草稿为空，输入框回到 value）；再按 ↓ 重开——
    // 重开同样无高亮（value 仍不在候选），↑ 直接到末项
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // 重开，不移动
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options()[2]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledWith('Office Pro');
  });

  it('聚焦后直接 Enter：高亮=当前值 → onChange 不被调、只收起（详情面板即时生效，没输入的 Enter 不得改分类）', () => {
    const { input, onChange } = renderField({ value: 'superpowers' });
    act(() => {
      input.focus();
    });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('高亮落当前值后，↓ 一次移到下一项、Enter 提交下一项（键盘导航不受影响）', () => {
    const { input, onChange } = renderField({ value: 'superpowers' });
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' }); // 从 superpowers 移到 Office Pro
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('Office Pro');
  });

  it('有草稿时（窗口失活后重聚焦）展开仍高亮首项——草稿是未确认输入，按输入态语义走', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    fireEvent.blur(input); // 窗口失活：草稿保留
    hasFocusSpy.mockRestore();
    fireEvent.focus(input); // 重聚焦：草稿在场 → 高亮归零（create 项在首）
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('dat'); // 草稿确认语义不变
  });
});

// ── G3 修复波（Minor 13）：超长提示把 value 算进去 ───────────────────────────
// 无草稿（用户还没输入）时超长判定只看草稿，超长默认值（Git 导入的仓库名可到
// 100 字符）没有任何即时提示。修法：提示行口径 = 有草稿看草稿、无草稿看 value
// （trim 后按码点）；提交拦截口径不变（仍只拦未确认的草稿——无草稿时点候选 /
// Enter 换选与改动前一致，不被 value 的超长拦住）。
describe('SkillCategoryField — 超长提示算上 value（G3 修复波）', () => {
  it('无草稿 + value 超长 → 提示行显示超长文案', () => {
    renderField({ value: 'x'.repeat(45) });
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('无草稿 + value 正常 → 提示行正常文案', () => {
    renderField({ value: '数据库' });
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
  });

  it('value 超长在编辑后由草稿接管：输入短草稿提示恢复正常（口径跟草稿走）', () => {
    const { input } = renderField({ value: 'x'.repeat(45) });
    expect(screen.getByText(OVER_LIMIT_HINT)).toBeTruthy();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'dat' } });
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByText(OVER_LIMIT_HINT)).toBeNull();
  });

  it('其余行为不变：无草稿 + value 超长时点候选照常提交（换选是用户的正路）', () => {
    const { input, onChange } = renderField({ value: 'x'.repeat(45) });
    fireEvent.focus(input);
    fireEvent.click(screen.getByText('superpowers'));
    expect(onChange).toHaveBeenCalledWith('superpowers');
    expect(screen.queryByRole('listbox')).toBeNull();
  });
});

// ── 任务 14b：弹窗 Esc 协作与 disabled ────────────────────────────────────
// 用真实的 ui/Dialog 做宿主（不手写仿真 Dialog 监听）：Dialog 的 window capture
// 监听在关弹窗之前先问 lib/escape-consumers 登记表，下拉展开期间控件登记消费
// ——Esc 只收下拉并还原草稿、不关弹窗；登记与挂载顺序无关（Git 导入弹窗的分类
// 字段在 review 阶段才出现，晚于 Dialog）。
describe('SkillCategoryField — 弹窗 Esc 协作与 disabled（任务 14b）', () => {
  it('Dialog 里下拉展开时按 Esc：只收下拉（草稿还原为 value）、onClose 不被调；收起后再按 Esc 才关弹窗（恰好一次）', () => {
    const onClose = vi.fn();
    render(<DialogHost onClose={onClose} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus(); // 真实聚焦（fireEvent.focus 不改 activeElement）→ 下拉展开
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(input.value).toBe('dat');
    // 第一次 Esc：登记的消费函数收下拉 + 还原草稿，弹窗不关
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('数据库');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    // 第二次 Esc：下拉已收起（登记已撤）→ 照常归 Dialog，关弹窗
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('控件晚于 Dialog 挂载（Git 导入 review 阶段形态）：rerender 后才出现，Esc 协作同样成立', () => {
    const onClose = vi.fn();
    const view = render(<DialogHost onClose={onClose} showField={false} />);
    view.rerender(<DialogHost onClose={onClose} showField />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('数据库');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Dialog 里组字期（isComposing）的 Esc：消费函数什么都不做——草稿与下拉保留、弹窗不关', () => {
    const onClose = vi.fn();
    render(<DialogHost onClose={onClose} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input.value).toBe('dat'); // 草稿保留
    expect(screen.getByRole('listbox')).toBeTruthy(); // 下拉未收
    expect(onClose).not.toHaveBeenCalled(); // 弹窗未关（Dialog 让位，输入法处理组字）
  });

  it('Dialog 里下拉未展开时按 Esc：没登记消费 → 照常关弹窗', () => {
    const onClose = vi.fn();
    render(<DialogHost onClose={onClose} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    // 不聚焦输入框：下拉未展开、无登记
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('disabled：输入框禁用、点箭头不展开、有 value 时叉号也禁用（点击不调 onClear）', () => {
    const onClear = vi.fn();
    const onChange = vi.fn();
    const { container } = render(
      <SkillCategoryField value="数据库" onChange={onChange} candidates={CANDIDATES} allowClear onClear={onClear} disabled />,
    );
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input).toBeDisabled();
    // 点箭头不展开（首行早退：不聚焦、不 setOpen）
    const arrow = arrowOf(container)!.parentElement!;
    fireEvent.mouseDown(arrow);
    fireEvent.click(arrow);
    expect(screen.queryByRole('listbox')).toBeNull();
    // 叉号带 disabled 属性，点击零副作用
    const clearBtn = screen.getByRole('button', { name: '清除分类' });
    expect(clearBtn).toBeDisabled();
    fireEvent.click(clearBtn);
    expect(onClear).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('disabled 变真：已展开的下拉收起、草稿还原（既有 revert，不引入第三种状态）', () => {
    const view = render(<SkillCategoryField value="数据库" onChange={vi.fn()} candidates={CANDIDATES} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    act(() => {
      input.focus();
    });
    fireEvent.change(input, { target: { value: 'dat' } });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(input.value).toBe('dat');
    view.rerender(<SkillCategoryField value="数据库" onChange={vi.fn()} candidates={CANDIDATES} disabled />);
    expect(screen.queryByRole('listbox')).toBeNull(); // 下拉收起
    expect(input.value).toBe('数据库'); // 草稿还原
    expect(input).toBeDisabled();
  });

  it('disabled 期间在 Dialog 里按 Esc：没登记消费 → 照常关弹窗', () => {
    const onClose = vi.fn();
    render(<DialogHost onClose={onClose} disabled />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// ── M2 微调轮：无草稿时高亮始终跟随 value ──────────────────────────────────
// 此前展开时高亮一次性写入 state：展开期间 candidates 变化（后台 resource:changed
// 重拉、父层回写）后 Math.min 把高亮钳到别的候选上，Enter 提交的就不再是 value。
// 修法：无草稿且未导航时高亮按当前候选派生（value 位置，不在则无高亮）；显式位置
// 只在输入归零与方向键移动后存在。
describe('SkillCategoryField — 无草稿高亮跟随 value（M2 微调轮）', () => {
  it('展开期间候选变化（父层重拉）：value 从候选里消失 → 高亮跟随消失 → Enter 只收起不提交', () => {
    const onChange = vi.fn();
    const view = render(
      <SkillCategoryField value="数据库" onChange={onChange} candidates={CANDIDATES} />,
    );
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.focus(input);
    expect(options().find((o) => o.textContent === '数据库')!.getAttribute('aria-selected')).toBe(
      'true',
    );
    // 重拉后「数据库」分类没了（父层传入更短的候选，value 本身不动）
    view.rerender(
      <SkillCategoryField value="数据库" onChange={onChange} candidates={['superpowers']} />,
    );
    expect(options().some((o) => o.getAttribute('aria-selected') === 'true')).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('数据库'); // 输入框回到 value
  });

  it('展开期间候选变化：value 仍在候选里但位置后移 → 高亮跟着挪到 value 的新位置', () => {
    const view = render(
      <SkillCategoryField
        value="数据库"
        onChange={vi.fn()}
        candidates={['数据库', 'superpowers', 'Office Pro']}
      />,
    );
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.focus(input);
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true');
    // 重拉后候选重排，value 挪到末位——高亮跟随，不留在首项
    view.rerender(
      <SkillCategoryField
        value="数据库"
        onChange={vi.fn()}
        candidates={['superpowers', 'Office Pro', '数据库']}
      />,
    );
    expect(options()[2]!.getAttribute('aria-selected')).toBe('true');
    expect(options()[0]!.getAttribute('aria-selected')).toBe('false');
    // 导航不受影响：↓ 从 value 的新位置往下走
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()[0]!.getAttribute('aria-selected')).toBe('true'); // 末项循环回首项
  });
});

// ── D1 修复轮（2026-12-05 真机验收 P2）：组字未确认时失焦，拼音不得提交成分类 ──
// 真机证据 69-t22-ime-events.json：失焦时 Chromium 先把组字文本落成明文
//（compositionend 在 blur 之前、同一任务里），随后「失焦即提交」把 shujuku 当
// 分类提交落库。修法合同：组字结束记「刚结束」标记、下一宏任务清除；失焦时仍在
// 组字中或标记还在 → 不提交、还原。用户自己确认过的组字（compositionend 之后
// 过了宏任务才失焦）照常提交。值经 fireEvent.change 进草稿（组字期的 input 事件
// 同形），composition 事件用 testing-library 的 compositionStart / compositionEnd。
describe('SkillCategoryField — 组字失焦不提交（D1 修复轮）', () => {
  it('组字中 → compositionend → 同一任务内 blur（Chromium 形态）：拼音不提交、还原为 value、下拉收起', async () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'shujuku' } }); // 组字文本经 input 进草稿
    expect(input.value).toBe('shujuku');
    expect(screen.getByRole('listbox')).toBeTruthy(); // 前提：草稿已展开下拉
    // 失焦逼出 compositionend：与 blur 同一任务（真机事件顺序）
    fireEvent.compositionEnd(input);
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled(); // shujuku 不得成为分类
    expect(input.value).toBe('数据库'); // 还原为 value
    expect(screen.queryByRole('listbox')).toBeNull(); // 下拉收起
    // 还原之后过宏任务（「刚结束」标记清掉）→ 重新输入再失焦：照常提交——守卫只挡
    // 当次，不误伤后续正常输入（N5：原尾部断言在此处空转，重写成有牙形态）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.change(input, { target: { value: '爬虫' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('爬虫');
  });

  it('用户确认过的组字（compositionend 之后过了一个宏任务再失焦）：照常提交上屏文本', async () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'shujuku' } });
    fireEvent.compositionEnd(input); // 选词 / 回车上屏 = 用户确认
    // 过一个宏任务：「刚结束」标记已清——这次失焦是用户的后续动作，不是逼出组字结束
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('shujuku');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('组字中直接 blur（无 compositionend 的形态）：不提交、还原；此后正常输入照常提交（组字态不滞留，N2）', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'shujuku' } });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('数据库');
    expect(screen.queryByRole('listbox')).toBeNull();
    // 组字态不得滞留（N2）：守卫还原后正常输入 → 失焦照常提交——isComposingRef
    // 若在守卫里不复位，这里的提交会被堵掉（先红后绿锁住 N2 的复位行为）
    fireEvent.change(input, { target: { value: '爬虫' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('爬虫');
  });

  it('守卫先后：窗口失活时即便组字态在场也先走失活分支——草稿保留、不还原（合同第 4 条，N4）', () => {
    const { input, onChange } = renderField({ value: '数据库' });
    act(() => {
      input.focus();
    });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: 'shujuku' } });
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    fireEvent.blur(input);
    hasFocusSpy.mockRestore();
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('shujuku'); // 草稿保留（守卫换序会走 revert → 回 value，此处即红）
    expect(screen.getByRole('listbox')).toBeTruthy(); // 下拉也未收
  });

  it('卸载后定时器不泄漏：组字刚结束即卸载，排着的宏任务定时器被清掉（N3：getTimerCount 归零）', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const view = render(<SkillCategoryField value="数据库" onChange={onChange} candidates={CANDIDATES} />);
      const input = screen.getByRole('textbox') as HTMLInputElement;
      act(() => {
        input.focus();
      });
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: 'shujuku' } });
      // 环境里可能有别的定时器（RTL / React 排的），取基线做相对断言
      const baseline = vi.getTimerCount();
      fireEvent.compositionEnd(input); // 「刚结束」定时器已排
      expect(vi.getTimerCount()).toBe(baseline + 1); // 前提：我们的定时器确实在册
      view.unmount(); // 卸载应清掉定时器
      expect(vi.getTimerCount()).toBe(baseline); // 有牙：删掉卸载清理（clearTimeout effect）此断言即红
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── D2 修复轮（2026-12-05 真机验收 P3）：超长候选名单行截断 ──────────────────
// 真机证据 65-c12-dropdown-detail-panel-dark-closeup.png：该行 li 高 28px、
// scrollHeight 34px、文字两行。类名契约：文字 span 单行截断（省略号）+ title 全名，
// 新建项与已有分类项都处理，图标不被挤压，行高保持 h-7（C12）。
describe('SkillCategoryField — 候选项单行截断（D2 修复轮）', () => {
  it('超长候选行：文字 span 带 min-w-0 truncate + title 全名（新建项与已有项），行高保持 h-7、图标 shrink-0', () => {
    const long = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'; // 30 码点
    const { input } = renderField({ value: '', candidates: ['数据库', long] });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '一' } }); // 有草稿 → 首项「新建」+ 命中的已有分类
    const items = options();
    // 前提：新建项与超长已有分类项都在场
    expect(items.some((o) => o.textContent!.startsWith('新建「'))).toBe(true);
    expect(items.some((o) => o.textContent === long)).toBe(true);
    // 行高保持 28px（C12）；图标不被挤压
    for (const item of items) {
      expect(item.classList.contains('h-7'), `候选项「${item.textContent}」应保持 h-7`).toBe(true);
      expect(item.querySelector('svg')?.classList.contains('shrink-0')).toBe(true);
    }
    // 文字 span 单行截断 + title 全名（截断的是 span，不是 li 的整行文本）
    for (const item of items) {
      const text = item.querySelector('span.min-w-0.truncate');
      expect(text, `候选项「${item.textContent}」应有截断 span`).not.toBeNull();
      expect(text!.getAttribute('title')).toBe(item.textContent); // 悬停见全名
    }
  });
});
