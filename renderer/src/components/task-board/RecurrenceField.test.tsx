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
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RecurrenceField } from './RecurrenceField';
import type { RecurrencePreview } from '../../ipc/types';

const preview = vi.fn();
const T = (day: number, hour: number): number => new Date(2026, 11, day, hour).getTime();
const RULES: Record<string, { summary: string; nextRuns: number[] }> = {
  'cron:0 8-18/2 * * 1-5': {
    summary: '周一到周五 08:00–18:00，每 2 小时运行',
    nextRuns: [T(8, 8), T(8, 10), T(8, 12), T(8, 14), T(8, 16)],
  },
  'cron:0 9,18 * * *': { summary: '每天 09:00、18:00', nextRuns: [T(8, 9)] },
  'cron:*/10 * * * *': { summary: '每 10 分钟', nextRuns: [T(8, 8), T(8, 10), T(8, 12), T(8, 14), T(8, 16)] },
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
    expect(preview).not.toHaveBeenCalled(); // 防抖：最后一次改动之后的同步时刻还没发（即时调用的实现在这里就红）
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(1)); // 停 250ms 后恰好发一次
    expect(preview).toHaveBeenLastCalledWith({ rule: 'cron:0 8-18/2 * * 1-5' });
    expect(await screen.findByText('周一到周五 08:00–18:00，每 2 小时运行')).toBeInTheDocument();
    const details = screen.getByText('Cron 表达式').closest('details');
    expect(details).toBeInTheDocument();
    expect(details).not.toHaveAttribute('open'); // 默认折叠
  });

  // 2026-12-09 修复 F5（真机验收 P3）：「每天 + 固定时间点」24 个小时全选、分钟选 0 和 30
  // 时，界面生成的表达式把小时逐个列举（约 60 字符），而表达式那一行 whitespace-nowrap——
  // 长串横向撑出摘要块。修法：表达式外面套一层可横向滚动、宽度受约束的容器（字号、颜色、
  // 内边距、等宽字体都不变）；生成器本轮不改（连续小时写成区间是另一件事）。
  it('长 Cron 表达式在摘要块内横向滚动（外层可滚动容器 + 复制按钮不参与收缩）', async () => {
    const longExpr =
      '0,30 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *';
    preview.mockImplementation(async () => ({
      valid: true,
      error: null,
      summary: '每天 00:00、00:30 …等共 48 个时刻',
      nextRuns: [],
      expression: longExpr,
    }));
    render(<RecurrenceField value="cron:0,30 0-23 * * *" onChange={vi.fn()} />);
    const code = await screen.findByText(longExpr);
    // 表达式被一层可横向滚动的容器包住：宽度不超过摘要块（min-w-0 才有得收缩）
    const scroller = code.parentElement!;
    expect(scroller).toHaveClass('min-w-0', 'max-w-full', 'overflow-x-auto');
    // 外层行容器同样可收缩；对齐保持 items-center（修复环回改：短表达式下复制按钮
    // 与代码块垂直居中，外观与改前一致；长表达式在层内滚动不受影响）
    const row = scroller.parentElement!;
    expect(row).toHaveClass('flex', 'min-w-0', 'items-center', 'gap-1.5');
    expect(within(row).getByRole('button', { name: '复制 Cron 表达式' })).toHaveClass('shrink-0');
    // 表达式本体保持单行（滚动发生在容器里，不是折行）
    expect(code).toHaveClass('whitespace-nowrap');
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
    // V31 双色拆 span：定位「运行时刻：」所在行（closest('p')），首尾锚定正则断言整行文本
    expect(screen.getByText('运行时刻：').closest('p')).toHaveTextContent(/^运行时刻：09:00、18:00$/);
  });

  it('交叉语义：两个分钟 × 两个小时按时刻先后列出（锁「分钟优先」的错实现）', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '每天' }));
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '18 点' }));
    fireEvent.click(screen.getByRole('button', { name: '0 分' }));
    fireEvent.click(screen.getByRole('button', { name: '15 分' }));
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0,15 9,18 * * *', error: null });
    // 小时 × 分钟交叉出 4 个时刻，按时间先后（分钟优先的错实现会排成 09:00、18:00、09:15、18:15）
    expect(screen.getByText('运行时刻：').closest('p')).toHaveTextContent(/^运行时刻：09:00、09:15、18:00、18:15$/);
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

  it('旧规则 every:30m 回填：间隔数值框是 30、单位是分钟（锁间隔字段回填）', () => {
    render(<RecurrenceField value="every:30m" onChange={vi.fn()} />);
    expect((screen.getByLabelText('间隔数值') as HTMLInputElement).value).toBe('30');
    expect((screen.getByLabelText('单位') as HTMLSelectElement).value).toBe('m');
  });

  it('旧规则 cron:0 0 1 1 * 回填：自定义输入框的值就是表达式原文（锁自定义回填）', () => {
    render(<RecurrenceField value="cron:0 0 1 1 *" onChange={vi.fn()} />);
    expect((screen.getByLabelText('Cron 表达式') as HTMLInputElement).value).toBe('0 0 1 1 *');
  });

  it('旧规则 cron:0 8-18/2 * * 1-5 回读成时间段：每周 + 起始 08:00 每 2 到 18:00（锁时间段回读）', () => {
    render(<RecurrenceField value="cron:0 8-18/2 * * 1-5" onChange={vi.fn()} />);
    expect(screen.getByRole('radio', { name: '每周' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('在时间段内重复')).toBeChecked();
    expect((screen.getByLabelText('起始时间') as HTMLInputElement).value).toBe('08:00');
    expect((screen.getByLabelText('每隔小时数') as HTMLInputElement).value).toBe('2');
    expect((screen.getByLabelText('结束时间') as HTMLInputElement).value).toBe('18:00');
    for (const name of ['星期一', '星期二', '星期三', '星期四', '星期五']) {
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    }
  });

  it('库里的坏规则：落进自定义模式、原样露出、传出「保存被禁」的信号', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="???" onChange={onChange} />);
    expect((screen.getByLabelText('Cron 表达式') as HTMLInputElement).value).toBe('???');
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: expect.stringContaining('无法识别的循环规则') });
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('自定义输入为空：中性格式提示、无 alert，error 仍回传（锁「空输入不出红字」）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('分 时 日 月 周，用空格分开')).toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '请输入 cron 表达式（分 时 日 月 周）' });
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

  it('其他分钟输入 20 回车：20 分按钮按数值顺序加入并按下、草稿清空（锁合法提交路径）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:0,30 9 * * *" onChange={onChange} />);
    const other = screen.getByLabelText('其他分钟');
    fireEvent.change(other, { target: { value: '20' } });
    fireEvent.keyDown(other, { key: 'Enter' });
    expect((other as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: '20 分' })).toHaveAttribute('aria-pressed', 'true');
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0,20,30 9 * * *', error: null });
  });

  it('其他分钟输入 99 失焦：草稿清空、分钟选择不变（锁非法草稿清空）', () => {
    render(<RecurrenceField value="cron:0,30 9 * * *" onChange={vi.fn()} />);
    const other = screen.getByLabelText('其他分钟');
    fireEvent.change(other, { target: { value: '99' } });
    fireEvent.blur(other);
    expect((other as HTMLInputElement).value).toBe('');
    expect(screen.getByRole('button', { name: '0 分' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '30 分' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '15 分' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: '45 分' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: '99 分' })).toBeNull();
  });

  it('时刻很多时折叠：48 个时刻只列前 12 个（锁折叠截断），后缀与按下态按钮计数', () => {
    render(<RecurrenceField value="cron:0,30 0-23 * * *" onChange={vi.fn()} />);
    expect(screen.getByText(/等共 48 个时刻/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(26); // 24 个小时 + 2 个分钟
    // 行内 HH:MM 形式的时刻恰好 12 个（把 48 个全列出来的错实现在这里就红）
    const line = screen.getByText('运行时刻：').closest('p');
    const times = line?.textContent?.match(/\d{2}:\d{2}/g) ?? [];
    expect(times).toHaveLength(12);
    expect(times[0]).toBe('00:00');
    expect(times[11]).toBe('05:30');
  });

  it('预览通道报非法时显示它的人话', async () => {
    render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
    preview.mockResolvedValueOnce({ valid: false, error: '来自主进程的报错', summary: null, expression: null, nextRuns: [] });
    expect(await screen.findByRole('alert')).toHaveTextContent('来自主进程的报错');
  });

  it('迟到响应丢弃：规则 A 的预览后到，摘要仍是 B 的（锁响应按规则串比对）', async () => {
    let resolveA!: (data: RecurrencePreview) => void;
    const pendingA = new Promise<RecurrencePreview>((resolve) => {
      resolveA = resolve;
    });
    preview.mockImplementation(async ({ rule }: { rule: string }) => {
      if (rule === 'cron:0 9 * * *') return pendingA; // 规则 A 的响应挂起，时机由用例控制
      return { valid: true, error: null, summary: '每天 18:00', nextRuns: [T(9, 18)], expression: '0 18 * * *' };
    });
    render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
    await waitFor(() => expect(preview).toHaveBeenCalledWith({ rule: 'cron:0 9 * * *' })); // A 的请求已发出
    // 换成规则 B：取消 9 点、选 18 点 → cron:0 18 * * *
    fireEvent.click(screen.getByRole('button', { name: '9 点' }));
    fireEvent.click(screen.getByRole('button', { name: '18 点' }));
    expect(await screen.findByText('每天 18:00')).toBeInTheDocument(); // B 的摘要已回来
    // A 的响应此刻才返回，带着 A 独有的摘要——必须被丢弃，页面不得出现 A 的内容
    await act(async () => {
      resolveA({ valid: true, error: null, summary: '每天 09:00', nextRuns: [T(9, 9)], expression: '0 9 * * *' });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText('每天 09:00')).toBeNull();
    expect(screen.getByText('每天 18:00')).toBeInTheDocument();
  });

  // ── D2（设计 R9「同一句」，2026-12-07 真机验收）：用户没动过模型时回传原文 ──
  // 库里手写的 cron:*/10 * * * * 挂载时回读成「每天 + 固定时间点」模型，旧实现按
  // 模型重新生成回传展开串（30 个数字），摘要与看板卡片不是同一句、不动规则直接
  // 保存还会改写库里的表达式。未动过任何控件 → cron 族回传原文；动过之后才按
  // 模型重新生成。
  it('库里手写 cron:*/10 * * * *：未动过任何控件 → 回传原文，摘要按原文（与卡片同一句）', async () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:*/10 * * * *" onChange={onChange} />);
    // 模式照常回读成「每天 + 固定时间点」（回读面不因回传原文而变）
    expect(screen.getByRole('radio', { name: '每天' })).toHaveAttribute('aria-checked', 'true');
    // 回传的是原文，不是按模型重新生成的展开串（旧实现在这里红）
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:*/10 * * * *', error: null });
    // 预览按原文请求 → 摘要 = describeRecurrence(原文) = 看板卡片那句
    await waitFor(() => expect(preview).toHaveBeenCalledWith({ rule: 'cron:*/10 * * * *' }));
    expect(await screen.findByText('每 10 分钟')).toBeInTheDocument();
  });

  it('动过控件之后回传按模型重新生成：取消 23 点 → 分钟与小时都是集合形态的展开串', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:*/10 * * * *" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '23 点' })); // 取消 23 点
    expect(onChange).toHaveBeenLastCalledWith({
      rule: 'cron:0,10,20,30,40,50 0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22 * * *',
      error: null,
    });
  });

  it('旧编码 daily@09:00 未动过：首次回传仍是归一后的 cron（不动规则直接保存即归一入库，现状不变）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="daily@09:00" onChange={onChange} />);
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9 * * *', error: null });
  });

  // 契约：value 只在挂载时读——原文回传经 initialValueRef 承接挂载瞬间的值，
  // 父组件（TaskDetailPanel 5 秒轮询）换新引用时摘要与回传都不跟
  it('挂载后父组件换 value 引用：回传与摘要仍按挂载时的原文（initialValueRef）', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<RecurrenceField value="cron:0 9 * * *" onChange={onChange} />);
    await waitFor(() => expect(preview).toHaveBeenCalledWith({ rule: 'cron:0 9 * * *' }));
    rerender(<RecurrenceField value="cron:0 18 * * *" onChange={onChange} />);
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9 * * *', error: null });
    expect(preview).not.toHaveBeenCalledWith({ rule: 'cron:0 18 * * *' });
  });

  it('原文是 cron 族但校验不过（cron:99 99 * * *）：rule 为 null、带人话错误（原文回传的守卫）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:99 99 * * *" onChange={onChange} />);
    expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '分钟 99 超出 0–59' });
  });

  it('「其他分钟」留空失焦：不置位、不改写表达式（挂载原文照旧回传）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:0 9 * * 1,2,3,4,5" onChange={onChange} />);
    fireEvent.blur(screen.getByLabelText('其他分钟'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9 * * 1,2,3,4,5', error: null });
  });

  it('其他分钟输入 12.5：不是 0–59 的整数，不加入、草稿仍清空（R-P13）', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:0,30 9 * * *" onChange={onChange} />);
    const other = screen.getByLabelText('其他分钟');
    fireEvent.change(other, { target: { value: '12.5' } });
    fireEvent.blur(other);
    expect((other as HTMLInputElement).value).toBe('');
    expect(screen.queryByRole('button', { name: '12 分' })).toBeNull();
    expect(screen.queryByRole('button', { name: /12\.5/ })).toBeNull();
  });

  // 无效操作也算「动过」是任务书允许的接受行为（patchModel 首行置位，无内容比较）：
  // 已全选时再点「工作日」（模型内容不变）→ 回传从原文切到生成的规范串
  it('无效操作也算「动过」：已全选时点「工作日」→ 回传从原文切到生成的规范串', () => {
    const onChange = vi.fn();
    render(<RecurrenceField value="cron:0 9 * * 1,2,3,4,5" onChange={onChange} />);
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9 * * 1,2,3,4,5', error: null });
    fireEvent.click(screen.getByRole('button', { name: '工作日' }));
    expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9 * * 1-5', error: null });
  });

  // ── D3（2026-12-07 真机验收，预览定值 V37）：「接下来」按天成组 ──
  // 「接下来」一行折行时，日期与其首个时刻不得被拆到两行——同一天的「日期 +
  // 它的时刻」整组包进一个不折行的内联块，折行只发生在组与组之间（「；」之后）。
  // 日期、时刻、分隔符、字号、颜色都不变，只动结构。
  describe('「接下来」按天成组（D3）', () => {
    /** 本地时区的某天某时刻（2026-12-08 周二 / 12-09 周三） */
    const at = (day: number, hour: number, minute: number): number =>
      new Date(2026, 11, day, hour, minute).getTime();
    const mockRuns = (runs: number[]): void => {
      preview.mockImplementation(async () => ({
        valid: true,
        error: null,
        summary: '每天 09:00',
        expression: '0 9 * * *',
        nextRuns: runs,
      }));
    };

    it('5 次落在同一天：日期与它的全部时刻在一个 whitespace-nowrap 的组元素里', async () => {
      mockRuns([at(9, 9, 0), at(9, 9, 10), at(9, 9, 20), at(9, 9, 30), at(9, 9, 40)]);
      render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
      await screen.findByText('接下来：');
      // 组元素：以日期开头的那个 span 必须带走全部时刻（旧实现日期单独成 span
      // 只包住日期，整组文本断言在这里红）
      const group = screen.getByText(/^12-09 周三/);
      expect(group).toHaveClass('whitespace-nowrap');
      expect(group.textContent).toBe('12-09 周三 09:00、09:10、09:20、09:30、09:40');
    });

    it('5 次跨两天：两个组，分隔符仍在组间，各组带走自己的时刻', async () => {
      mockRuns([at(8, 9, 0), at(8, 9, 30), at(9, 9, 0), at(9, 9, 30), at(9, 9, 40)]);
      render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
      await screen.findByText('接下来：');
      const groups = screen.getAllByText(/^(12-08 周二|12-09 周三)/);
      expect(groups).toHaveLength(2);
      expect(groups[0]).toHaveClass('whitespace-nowrap');
      expect(groups[1]).toHaveClass('whitespace-nowrap');
      expect(groups[0]!.textContent).toBe('12-08 周二 09:00、09:30');
      expect(groups[1]!.textContent).toBe('12-09 周三 09:00、09:30、09:40');
      const line = screen.getByText('接下来：').closest('p');
      expect(line!.textContent).toBe('接下来：12-08 周二 09:00、09:30；12-09 周三 09:00、09:30、09:40');
    });
  });
});
