// renderer/src/components/im/RunOnPicker.test.tsx
//
// 发起器「运行在」选择器的组件测试（远端会话 · 步 3，定值照已批准预览
// .omo/previews/2026-12-30-remote-session-run-on.html 的定值 9 / 11）：
//   - 默认按钮文案「运行在：本机」与 testid；点击展开菜单（本机 ✓ / 分组头 / 候选）
//   - 选「办公机」→ onChange 载荷、按钮进入选中态（border-subtle + bg-surface-active +
//     强调色 + 字重 500）、菜单关闭、焦点回触发按钮
//   - 再选「本机」→ onChange(null)；候选为空 → 菜单只有「本机」、无分组头
//   - 键盘可达（修复轮 1）：展开聚焦首项、↑↓ 循环、Esc / 选中后焦点回触发按钮、
//     点外收起不抢焦点；候选项 menuitemradio + aria-checked（当前项带 ✓）
//   - 提示行（定值 10，testid launcher-run-on-hint）在发起器面板布局里，由 SessionLauncher
//     渲染——出现在 SessionLauncher.test.tsx，不在本文件（组件边界）
import { describe, it, expect, vi } from 'vitest';
import { useState, type ReactElement } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { RunOnPicker, type RunOnPickerProps } from './RunOnPicker';
import type { RunOnCandidate } from '../../lib/use-run-on-candidates';

const OFFICE: RunOnCandidate = { nodeId: 'node-b', groupId: 'g-1', nodeName: '办公机' };
const HOME: RunOnCandidate = { nodeId: 'node-c', groupId: 'g-1', nodeName: '家里台式机' };
const CANDIDATES = [OFFICE, HOME];
const WS_NAME = '投标项目部';

function renderPicker(overrides: Partial<Parameters<typeof RunOnPicker>[0]> = {}): {
  onChange: ReturnType<typeof vi.fn>;
} {
  const onChange = vi.fn();
  render(
    <RunOnPicker
      candidates={CANDIDATES}
      workspaceName={WS_NAME}
      value={null}
      onChange={onChange}
      {...overrides}
    />,
  );
  return { onChange };
}

const menu = (): HTMLElement => screen.getByTestId('launcher-run-on-menu');
const button = (): HTMLElement => screen.getByTestId('launcher-run-on');

describe('RunOnPicker · 默认态与菜单展开', () => {
  it('默认按钮文案「运行在：本机」、testid launcher-run-on、未展开时无菜单', () => {
    renderPicker();
    const btn = button();
    expect(btn).toHaveTextContent('运行在：本机');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
  });

  it('点击展开菜单：首项「本机」带 ✓（menuitemradio aria-checked）、分组头「子节点 · 已镜像「投标项目部」」、候选两项', async () => {
    renderPicker();
    fireEvent.click(button());

    const m = menu();
    expect(m).toHaveAttribute('role', 'menu');
    const localItem = within(m).getByRole('menuitemradio', { name: '本机' });
    expect(localItem).toHaveAttribute('aria-checked', 'true');
    // 「本机」项右侧有 Check（强调色勾）——lucide 图标带 lucide-check 类名
    expect(localItem.querySelector('.lucide-check')).not.toBeNull();
    // 展开即聚焦首项（键盘可达：↑↓ 从「本机」开始循环）
    expect(document.activeElement).toBe(localItem);

    expect(within(m).getByText('子节点 · 已镜像「投标项目部」')).toBeInTheDocument();
    const office = within(m).getByRole('menuitemradio', { name: '办公机' });
    const home = within(m).getByRole('menuitemradio', { name: '家里台式机' });
    expect(office).toBeInTheDocument();
    expect(home).toBeInTheDocument();
    // 未选中时候选项不带勾、aria-checked=false（选中态的勾在「选中态」describe 锁）
    expect(office).toHaveAttribute('aria-checked', 'false');
    expect(home).toHaveAttribute('aria-checked', 'false');
    expect(office.querySelector('.lucide-check')).toBeNull();
    expect(home.querySelector('.lucide-check')).toBeNull();
  });

  it('↑↓ 在菜单项间循环移动焦点（末项 ↓ 回首项、首项 ↑ 到末项）', () => {
    renderPicker();
    fireEvent.click(button());
    const m = menu();
    const localItem = within(m).getByRole('menuitemradio', { name: '本机' });
    const office = within(m).getByRole('menuitemradio', { name: '办公机' });
    const home = within(m).getByRole('menuitemradio', { name: '家里台式机' });
    // 展开已在首项（本机）
    expect(document.activeElement).toBe(localItem);

    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(office);
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(home);
    // 末项 ↓ 循环回首项
    fireEvent.keyDown(document.body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(localItem);

    // 首项 ↑ 循环到末项
    fireEvent.keyDown(document.body, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(home);
  });

  it('Esc 收起菜单后焦点回到触发按钮（不落到 body）', () => {
    renderPicker();
    fireEvent.click(button());
    expect(menu()).toBeInTheDocument();
    // 展开时焦点在首项（菜单项）上
    expect(document.activeElement).not.toBe(button());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(button());
  });

  it('点外部收起菜单（菜单开着再点按钮只切回收起）；点外收起不抢走页面焦点', () => {
    renderPicker();
    fireEvent.click(button());
    expect(menu()).toBeInTheDocument();
    // 菜单开着再点按钮：toggle 只切回收起（不是保持展开）
    fireEvent.click(button());
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    // 收起状态下点外不影响
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    // 按钮再点一次 = 重新展开（toggle 语义未被外点破坏）
    fireEvent.click(button());
    expect(menu()).toBeInTheDocument();

    // 点外收起不抢焦点：焦点先落在菜单外的元素上，外点收起后仍在那儿
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    try {
      outside.focus();
      fireEvent.mouseDown(document.body);
      expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });
});

describe('RunOnPicker · 选择与选中态', () => {
  /**
   * 有状态夹具：与 SessionLauncher 的真实消费同形——选中值由父级持有并回传 value
   * （选择器是受控组件，选完的文案与选中态由父级重渲染驱动）；
   * onValueChange 旁路记录 onChange 载荷供断言。
   */
  function StatefulPicker(
    props: Omit<RunOnPickerProps, 'value' | 'onChange'> & {
      onValueChange?: (v: RunOnCandidate | null) => void;
    },
  ): ReactElement {
    const { onValueChange, ...rest } = props;
    const [value, setValue] = useState<RunOnCandidate | null>(null);
    return (
      <RunOnPicker
        {...rest}
        value={value}
        onChange={(v) => {
          setValue(v);
          onValueChange?.(v);
        }}
      />
    );
  }

  function renderStateful(
    overrides: Partial<Omit<RunOnPickerProps, 'value' | 'onChange'>> = {},
  ): { onValueChange: ReturnType<typeof vi.fn> } {
    const onValueChange = vi.fn();
    render(
      <StatefulPicker candidates={CANDIDATES} workspaceName={WS_NAME} onValueChange={onValueChange} {...overrides} />,
    );
    return { onValueChange };
  }

  it('选「办公机」→ onChange({nodeId, groupId, nodeName})、按钮进入选中态、菜单关闭', () => {
    const { onValueChange } = renderStateful();
    fireEvent.click(button());
    fireEvent.click(within(menu()).getByRole('menuitemradio', { name: '办公机' }));

    // onChange 载荷（StatefulPicker 的回传与 SessionLauncher 的消费同一条通道）
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange).toHaveBeenCalledWith(OFFICE);
    // 菜单已收起
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    // 选完焦点回触发按钮（键盘流不丢焦点）
    expect(document.activeElement).toBe(button());

    // 选中态按钮：文案换节点名 + 定值 9 的选中样式（border-subtle + bg-surface-active +
    // text-accent-600 + 字重 500）；本地无菜单时 border-focus 不在
    const btn = button();
    expect(btn).toHaveTextContent('运行在：办公机');
    for (const cls of ['border-subtle', 'bg-surface-active', 'font-medium', 'text-accent-600']) {
      expect(btn.className, `选中态缺「${cls}」`).toContain(cls);
    }
    expect(btn.className).not.toContain('border-focus');
  });

  it('选中态下展开菜单再选「本机」→ onChange(null)、按钮回到默认文案', () => {
    const { onValueChange } = renderStateful();
    // 先选「办公机」进入选中态
    fireEvent.click(button());
    fireEvent.click(within(menu()).getByRole('menuitemradio', { name: '办公机' }));
    expect(button()).toHaveTextContent('运行在：办公机');

    // 再展开菜单选「本机」
    fireEvent.click(button());
    fireEvent.click(within(menu()).getByRole('menuitemradio', { name: '本机' }));

    expect(onValueChange).toHaveBeenLastCalledWith(null);
    expect(button()).toHaveTextContent('运行在：本机');
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
  });

  it('选中态下展开菜单 → 当前候选 aria-checked=true 带 ✓、本机 aria-checked=false 无勾（② 选中态标记）', () => {
    renderStateful();
    // 选「办公机」进入选中态
    fireEvent.click(button());
    fireEvent.click(within(menu()).getByRole('menuitemradio', { name: '办公机' }));
    expect(button()).toHaveTextContent('运行在：办公机');

    // 再开菜单：当前项是「办公机」（勾在它右侧），「本机」失去勾
    fireEvent.click(button());
    const m = menu();
    const office = within(m).getByRole('menuitemradio', { name: '办公机' });
    expect(office).toHaveAttribute('aria-checked', 'true');
    expect(office.querySelector('.lucide-check')).not.toBeNull();
    const localItem = within(m).getByRole('menuitemradio', { name: '本机' });
    expect(localItem).toHaveAttribute('aria-checked', 'false');
    expect(localItem.querySelector('.lucide-check')).toBeNull();
  });

  it('菜单开着时按 Esc 只收菜单（不冒泡到 window 级监听——发起器的全局 Esc 不关面板）', () => {
    renderPicker();
    fireEvent.click(button());
    expect(menu()).toBeInTheDocument();
    const windowHandler = vi.fn();
    window.addEventListener('keydown', windowHandler);
    try {
      fireEvent.keyDown(document.body, { key: 'Escape' });
    } finally {
      window.removeEventListener('keydown', windowHandler);
    }
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
    // stopPropagation 生效：window 级监听（SessionLauncher 全局 Esc 处理器同位）未被调用
    expect(windowHandler).not.toHaveBeenCalled();
  });
});

describe('RunOnPicker · 候选为空', () => {
  it('候选为空 → 菜单只有「本机」、无分组头', () => {
    renderPicker({ candidates: [] });
    fireEvent.click(button());

    const m = menu();
    expect(within(m).getByRole('menuitemradio', { name: '本机' })).toBeInTheDocument();
    expect(within(m).queryByText(/已镜像/)).not.toBeInTheDocument();
    expect(within(m).queryByText('办公机')).not.toBeInTheDocument();
    // 按 role 数：整个菜单只有「本机」一个 menuitemradio
    expect(within(m).queryAllByRole('menuitemradio')).toHaveLength(1);
  });
});

describe('RunOnPicker · disabled', () => {
  it('disabled 时按钮禁用、点击不展开', () => {
    renderPicker({ disabled: true });
    const btn = button();
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(screen.queryByTestId('launcher-run-on-menu')).not.toBeInTheDocument();
  });
});
