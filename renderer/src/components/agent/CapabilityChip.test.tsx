// renderer/src/components/agent/CapabilityChip.test.tsx
//
// 名牌原子件（agent 配置统一计划 Task 2，规格 §3.2.1）：
//   - <label> 包原生 checkbox：可访问名 = inputLabel、checked 反映状态、点击 / 键盘可切换
//   - 原生 checkbox 只做视觉隐藏（opacity-0 + 1px），不得被 display:none / hidden 移出无障碍树
//   - 只读（不传 onChange）与尺寸（md / sm）是两个正交维度（裁定 R-P1）
//   - 风险 / 例外标记：样式钩子类 + 悬停 title 文案
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CapabilityChip } from './CapabilityChip';

const noop = () => {};

/** 取名牌根节点（<label>）：按显示文本定位，只读态（无 checkbox）同样适用。 */
function chipOf(label: string): HTMLLabelElement {
  const el = screen.getByText(label).closest('label');
  if (!el) throw new Error(`未找到名牌「${label}」的 <label> 根节点`);
  return el;
}

/** 取名牌内的纯视觉子节点（勾选框盒子 / 徽标等无角色的节点）；缺失即失败。 */
function partOf(chip: HTMLElement, selector: string): HTMLElement {
  const el = chip.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`名牌内未找到 ${selector}`);
  return el;
}

/** 子串出现次数（「恰好一次」类断言用）。 */
function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe('CapabilityChip', () => {
  it('渲染中文名 + 原生 checkbox（可访问名 = inputLabel，checked 反映状态）', () => {
    const { rerender } = render(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={noop} />,
    );
    expect(screen.getByText('读取文件')).toBeInTheDocument();
    const cb = screen.getByRole('checkbox', { name: '读取文件（read_file）' });
    expect(cb).toBeInstanceOf(HTMLInputElement);
    expect(cb).toHaveAttribute('type', 'checkbox');
    expect(cb).toBeChecked();

    rerender(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked={false}
        onChange={noop}
      />,
    );
    expect(screen.getByRole('checkbox', { name: '读取文件（read_file）' })).not.toBeChecked();
  });

  it('点击 → onChange(true / false)', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked={false}
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '读取文件（read_file）' }));
    expect(onChange).toHaveBeenLastCalledWith(true);

    rerender(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '读取文件（read_file）' }));
    expect(onChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('键盘可达：checkbox 不被 display:none / hidden 移出无障碍树（class 不含 hidden），input.click() 能切换', () => {
    const onChange = vi.fn();
    render(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked={false}
        onChange={onChange}
      />,
    );
    const cb = screen.getByRole('checkbox', { name: '读取文件（read_file）' });
    // jsdom 不套用样式表，Tailwind 的 hidden 类查不出来——只能锁 class 字符串
    expect(cb.className).not.toContain('hidden');
    expect(cb).not.toHaveAttribute('hidden');
    // 可聚焦：Tab 能落到名牌（tabIndex 不为 -1）
    expect(cb.tabIndex).toBe(0);

    cb.click();
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('键盘焦点环（R-P9；jsdom 算不了 :focus-visible，这里只锁类名）：名牌带 has-[:focus-visible] 描边环，原生 checkbox 的 class 不变', () => {
    render(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={noop} />,
    );
    // 焦点环画在整块名牌上，与 globals.css 的全局 :focus-visible 同一规格：
    // 2px 实线 focus 色、外偏 2px。原生 checkbox 是 opacity-0，它自己那份全局焦点环看不见。
    // 按 token 精确匹配——toContain('…:outline') 会被 '…:outline-2' 的子串蒙混过去
    expect(chipOf('读取文件')).toHaveClass(
      'has-[:focus-visible]:outline',
      'has-[:focus-visible]:outline-2',
      'has-[:focus-visible]:outline-focus',
      'has-[:focus-visible]:outline-offset-2',
    );
    // 视觉隐藏方式不动：checkbox 仍留在无障碍树
    expect(screen.getByRole('checkbox', { name: '读取文件（read_file）' }).className).toBe(
      'pointer-events-none absolute h-px w-px opacity-0',
    );
  });

  it('不传 onChange = 只读：无 checkbox 角色，文本在场，带 chip-ro 类', () => {
    render(<CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('读取文件')).toBeInTheDocument();

    const chip = chipOf('读取文件');
    expect(chip).toHaveClass('chip', 'chip-ro');
    // 只读外观：无勾选框、视觉无边框（透明占位，盒模型与可编辑态一致）、bg-surface-2 + text-primary
    expect(chip.querySelector('input')).toBeNull();
    expect(chip.querySelector('.box')).toBeNull();
    expect(chip).toHaveClass('border-transparent', 'bg-surface-2', 'text-primary', 'px-2');
    expect(chip).not.toHaveClass('border-strong', 'pl-1.5', 'cursor-pointer');
  });

  it('disabled：checkbox disabled，点击不触发 onChange', () => {
    const onChange = vi.fn();
    render(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked={false}
        onChange={onChange}
        disabled
      />,
    );
    expect(screen.getByRole('checkbox', { name: '读取文件（read_file）' })).toBeDisabled();
    // 点的是名牌正文（用户实际的点击落点——原生 checkbox 只有 1px 且 pointer-events:none），
    // 经 label 激活到被禁用的 checkbox 上应当落空。不要改成 fireEvent.click(checkbox)：
    // 那是把合成事件直接派发到禁用元素上，绕过了浏览器 / jsdom 对禁用控件的点击拦截，
    // 用户做不到这种点击，测出来的红是假红
    fireEvent.click(screen.getByText('读取文件'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('checkbox', { name: '读取文件（read_file）' })).not.toBeChecked();
  });

  it('riskNote：title 含风险文案，且渲染一个 aria-hidden 的 svg', () => {
    const { container } = render(
      <CapabilityChip
        label="终端命令"
        inputLabel="终端命令（bash）"
        checked={false}
        onChange={noop}
        riskNote="任意代码执行"
      />,
    );
    expect(chipOf('终端命令').title).toContain('任意代码执行');
    // 未勾选时没有勾选标记，唯一的 svg 就是风险图标
    const icons = container.querySelectorAll('svg[aria-hidden="true"]');
    expect(icons).toHaveLength(1);
    expect(icons[0]).toHaveClass('text-status-warning');
  });

  it("marker='added'：带 marker-added 类，title 含「本成员追加」", () => {
    render(
      <CapabilityChip
        label="删除记忆"
        inputLabel="删除记忆（memory_forget）"
        checked
        onChange={noop}
        marker="added"
      />,
    );
    const chip = chipOf('删除记忆');
    expect(chip).toHaveClass('marker-added');
    expect(chip).toHaveAttribute('data-marker', 'added');
    expect(chip.title).toContain('本成员追加');
    // 右上「+」徽标在场（纯视觉，aria-hidden）
    expect(screen.getByText('+')).toHaveClass('marker-plus');
    expect(screen.getByText('+')).toHaveAttribute('aria-hidden', 'true');
  });

  it("marker='removed'：带 marker-removed 类（虚线边），title 含「默认启用，已在此移除」", () => {
    render(
      <CapabilityChip
        label="保存记忆"
        inputLabel="保存记忆（memory_save）"
        checked={false}
        onChange={noop}
        marker="removed"
      />,
    );
    const chip = chipOf('保存记忆');
    expect(chip).toHaveClass('marker-removed', 'border-dashed', 'text-tertiary');
    expect(chip).toHaveAttribute('data-marker', 'removed');
    expect(chip.title).toContain('默认启用，已在此移除');
    // 已移除不渲染「+」徽标
    expect(screen.queryByText('+')).toBeNull();
  });

  it("size 缺省 chip-md；size='sm' → chip-sm", () => {
    const { rerender } = render(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={noop} />,
    );
    expect(chipOf('读取文件')).toHaveClass('chip-md', 'h-7', 'text-[13px]');
    expect(chipOf('读取文件')).not.toHaveClass('chip-sm', 'h-[22px]', 'text-xs');

    rerender(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked
        onChange={noop}
        size="sm"
      />,
    );
    expect(chipOf('读取文件')).toHaveClass('chip-sm', 'h-[22px]', 'text-xs');
    expect(chipOf('读取文件')).not.toHaveClass('chip-md', 'h-7', 'text-[13px]');
  });

  it('只读与尺寸正交（R-P1）：面板只读态用缺省 md（28 高 / 13px），sm 才是 22 高 / 12px', () => {
    const { rerender } = render(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked />,
    );
    expect(chipOf('读取文件')).toHaveClass('chip-ro', 'chip-md', 'h-7', 'text-[13px]');
    expect(chipOf('读取文件')).not.toHaveClass('h-[22px]', 'text-xs');

    rerender(<CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked size="sm" />);
    expect(chipOf('读取文件')).toHaveClass('chip-ro', 'chip-sm', 'h-[22px]', 'text-xs');
  });

  it('title：缺省 = inputLabel；显式传入时作悬停文案开头，风险 / 标记说明跟在后面', () => {
    const { rerender } = render(
      <CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={noop} />,
    );
    expect(chipOf('读取文件').title).toBe('读取文件（read_file）');

    // 伴随行只有调用方知道，由调用方经 title 传入；风险与标记说明由组件跟着拼在后面
    rerender(
      <CapabilityChip
        label="在看板上建任务"
        inputLabel="在看板上建任务（create_task）"
        checked
        onChange={noop}
        title="在看板上建任务（create_task） · 伴随：可派发成员（list_delegation_targets）"
        riskNote="任务板状态变更"
        marker="added"
      />,
    );
    expect(chipOf('在看板上建任务').title).toBe(
      '在看板上建任务（create_task） · 伴随：可派发成员（list_delegation_targets） · 风险：任务板状态变更 · 本成员追加',
    );
  });

  it('title 拼装（R-P8）：显式 title 作开头，风险与标记说明各追加一次', () => {
    const explicit = '在看板上建任务（create_task） · 伴随：可派发成员（list_delegation_targets）';
    render(
      <CapabilityChip
        label="在看板上建任务"
        inputLabel="在看板上建任务（create_task）"
        checked
        onChange={noop}
        title={explicit}
        riskNote="任务板状态变更"
        marker="added"
      />,
    );
    const title = chipOf('在看板上建任务').title;
    expect(title.startsWith(explicit)).toBe(true);
    // 各恰好一次：说明由组件负责追加，调用方不要自己再拼进 title
    expect(occurrences(title, '风险：任务板状态变更')).toBe(1);
    expect(occurrences(title, '本成员追加')).toBe(1);
    expect(title).toBe(`${explicit} · 风险：任务板状态变更 · 本成员追加`);
  });

  it('已选 / 未选样式类（按预览定值）', () => {
    const { rerender } = render(
      <CapabilityChip
        label="读取文件"
        inputLabel="读取文件（read_file）"
        checked={false}
        onChange={noop}
      />,
    );
    const unchecked = chipOf('读取文件');
    // 基线（leading-none 排在尺寸类之后才不会被 twMerge 丢掉——这里锁它确实在场）
    expect(unchecked).toHaveClass(
      'inline-flex',
      'items-center',
      'gap-1',
      'rounded',
      'leading-none',
      'whitespace-nowrap',
    );
    expect(unchecked).toHaveClass(
      'cursor-pointer',
      'select-none',
      'px-[9px]',
      'pl-1.5',
      'border',
      'border-strong',
      'text-secondary',
    );
    expect(unchecked).not.toHaveClass('bg-surface-active', 'border-accent-300');
    const uncheckedBox = partOf(unchecked, '.box');
    expect(uncheckedBox).toHaveAttribute('aria-hidden', 'true');
    expect(uncheckedBox).toHaveClass('h-3', 'w-3', 'rounded-[3px]', 'border', 'border-strong');
    expect(uncheckedBox.querySelector('svg')).toBeNull();

    rerender(<CapabilityChip label="读取文件" inputLabel="读取文件（read_file）" checked onChange={noop} />);
    const checked = chipOf('读取文件');
    expect(checked).toHaveClass(
      'border-accent-300',
      'bg-surface-active',
      'text-accent-600',
      'dark:text-accent-300',
    );
    expect(checked).not.toHaveClass('border-strong', 'text-secondary');
    // 勾选标记是纯视觉（盒子 aria-hidden，状态由原生 checkbox 表达）
    const checkedBox = partOf(checked, '.box');
    expect(checkedBox).toHaveClass('border-accent-500', 'bg-accent-500', 'text-inverse');
    expect(checkedBox.querySelector('svg')).not.toBeNull();
  });
});
