// renderer/src/components/task-board/RecurrenceField.test.tsx
//
// RecurrenceField 组件单测（循环规则 cron 化 · Task 11）：
//   - 不重复：只有分段控件，挂载即同步回传 { rule: null, error: null }
//   - 用户的例子：每周 · 工作日 · 时间段 08:00 每 2 小时到 18:00 → cron:0 8-18/2 * * 1-5；
//     预览 250ms 防抖只发一次、入参形状恰为 { rule }；Cron 表达式默认折叠
//   - 固定时间点：小时 × 分钟交叉，「运行时刻」由模型本地当场列出
//   - 旧编码 daily@ / weekly@ / every: 与库里坏规则的回填
//   - 本地校验错误走 role="alert"；预览通道报非法时显示它的人话
// 测试桩：ipc 是每次读 globalThis.window.api 的 Proxy（client.ts），经 test-setup 的
// 存取器安装——先备好 previewRecurrence 再给 window.api 赋值（不要整体替换 window）。
// 交互用 fireEvent（仓库未装 @testing-library/user-event，全仓惯例）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RecurrenceField } from './RecurrenceField';

const preview = vi.fn();
const T = (day: number, hour: number): number => new Date(2026, 11, day, hour).getTime();
const RULES: Record<string, { summary: string; nextRuns: number[] }> = {
  'cron:0 8-18/2 * * 1-5': {
    summary: '周一到周五 08:00–18:00，每 2 小时运行',
    nextRuns: [T(8, 8), T(8, 10), T(8, 12), T(8, 14), T(8, 16)],
  },
  'cron:0 9,18 * * *': { summary: '每天 09:00、18:00', nextRuns: [T(8, 9)] },
};

beforeEach(() => {
  preview.mockReset().mockImplementation(async ({ rule }: { rule: string }) => {
    const hit = RULES[rule];
    return hit
      ? { valid: true, error: null, summary: hit.summary, nextRuns: hit.nextRuns, expression: rule.slice(5) }
      : { valid: false, error: '无法预览', summary: null, expression: null, nextRuns: [] };
  });
  (globalThis as unknown as { window: { api: unknown } }).window.api = {
    task: { previewRecurrence: preview },
  };
});

describe('RecurrenceField', () => {
  it('不重复：只有分段控件', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    expect(screen.getByRole('radio', { name: '不重复' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText(/运行时刻：/)).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: null });
  });

  it('用户的例子：点出「每周 · 工作日 · 时间段 08:00 每 2 小时到 18:00」', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '每周' }));
    fireEvent.click(screen.getByRole('button', { name: '工作日' }));
    fireEvent.click(screen.getByLabelText('在时间段内重复'));
    fireEvent.change(screen.getByLabelText('起始时间'), { target: { value: '08:00' } }); // time / number 输入用 change
    fireEvent.change(screen.getByLabelText('每隔小时数'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '18:00' } });
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 8-18/2 * * 1-5', error: null });
    expect(await screen.findByText('周一到周五 08:00–18:00，每 2 小时运行')).toBeInTheDocument();
    expect(preview).toHaveBeenCalledTimes(1); // 防抖后只发一次
    expect(preview).toHaveBeenLastCalledWith({ rule: 'cron:0 8-18/2 * * 1-5' });
    expect(screen.getByText('Cron 表达式').closest('details')).toBeInTheDocument(); // 默认折叠
  });

  it('固定时间点是小时 × 分钟，并当场列出运行时刻', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '18 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9,18 * * *', error: null });
    expect(await screen.findByText('每天 09:00、18:00')).toBeInTheDocument();
    // V31 双色拆 span：定位「运行时刻：」所在行（closest('p')），toHaveTextContent 读整行 textContent
    expect(screen.getByText('运行时刻：').closest('p')).toHaveTextContent('运行时刻：09:00、18:00');
  });

  it.each<[string, string, string[]]>([
    ['daily@09:00', '每天', ['9 点', '0 分']],
    ['every:30m', '间隔', []],
    ['cron:0 9 * * 1-5', '每周', ['星期一', '星期二', '星期三', '星期四', '星期五']],
    ['cron:0 9 1,15 * *', '每月', ['1 日', '15 日']],
    ['cron:0 0 1 1 *', '自定义', []],
  ])('旧规则 %s 回填成「%s」', (value, mode, pressed) => {
    render(<RecurrenceField value={value} onChange={vi.fn()} />);
    expect(screen.getByRole('radio', { name: mode })).toHaveAttribute('aria-checked', 'true');
    for (const name of pressed) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
  });

  it('库里的坏规则：落进自定义模式、原样露出、传出「保存被禁」的信号', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="???" onChange={onChange} />);
    expect((screen.getByLabelText('Cron 表达式') as HTMLInputElement).value).toBe('???');
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: expect.stringContaining('无法识别的循环规则') });
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('自定义输入非法：就地报错，规则回传 null', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    fireEvent.change(screen.getByLabelText('Cron 表达式'), { target: { value: '0 25 * * *' } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('小时 25 超出 0–23'));
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '小时 25 超出 0–23' });
  });

  it('不完整的模型：选了「每周」还没选星期 → 报「请至少选择一个星期」', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '每周' }));
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '请至少选择一个星期' });
  });

  it('disabled：点分段选项不切换模式、也不多发 onChange', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} disabled />);
    expect(onChange).toHaveBeenCalledTimes(1); // 挂载那次照常回传初值
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: null });
    fireEvent.click(screen.getByRole('radio', { name: '每周' }));
    expect(onChange).toHaveBeenCalledTimes(1); // 点击没有产生新的回调
    expect(screen.getByRole('radio', { name: '不重复' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '每周' })).toHaveAttribute('aria-checked', 'false');
  });

  it('时刻很多时折叠：24 小时 × 分钟 00/30 → 只列前 12 个并写「等共 48 个时刻」', () => {
    render(<RecurrenceField value="cron:0,30 0-23 * * *" onChange={vi.fn()} />);
    expect(screen.getByText(/等共 48 个时刻/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(26); // 24 个小时 + 2 个分钟
  });

  it('预览通道报非法时显示它的人话', async () => {
    render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
    preview.mockResolvedValueOnce({ valid: false, error: '来自主进程的报错', summary: null, expression: null, nextRuns: [] });
    expect(await screen.findByRole('alert')).toHaveTextContent('来自主进程的报错');
  });
});
