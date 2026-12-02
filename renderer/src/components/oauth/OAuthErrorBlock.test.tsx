// renderer/src/components/oauth/OAuthErrorBlock.test.tsx
//
// OAuth 多行错误块测试（预览 mcp-oauth-settings.html 候选 B 契约）：首行结论 +
// 轨迹小字块——折叠只露前 TRACE_COLLAPSED_LINES 行，且只在有「展开」按钮兜底时才裁切
// （≤ 4 行的长行折行可能超上限，裁了没按钮可展）；展开 / 收起双向、恰好 4 行边界、
// 空消息不渲染、换一条消息复位折叠（回归锁）。多行消息一律 join('\n') 走 JS 表达式
// 传入——JSX 字符串属性不处理反斜杠转义，字面 \n 会让用例错着通过（2026-12-02 实录）。
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { OAuthErrorBlock } from './OAuthErrorBlock';

// 首行结论 + 6 条轨迹的样本消息——join 出真实换行
const SIX_LINES = ['结论', '轨迹一', '轨迹二', '轨迹三', '轨迹四', '轨迹五', '轨迹六'].join('\n');

describe('OAuthErrorBlock（预览候选 B：多行错误块）', () => {
  it('无换行：只有首行，带 role=alert，无轨迹块与按钮', () => {
    render(<OAuthErrorBlock message="只有一句" />);
    expect(screen.getByRole('alert')).toHaveTextContent('只有一句');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('oauth-error-trace')).toBeNull();
  });

  it('有换行：首行 span 精确为「结论」（不含轨迹）、轨迹块含各步；≤ 4 行无折叠按钮', () => {
    render(<OAuthErrorBlock message={'结论\n步骤一\n步骤二'} />);
    // 字面 \n 混进首行时 headline span 会含整串文本，精确断言即失败——锁「走到了轨迹分支」
    expect(screen.getByTestId('oauth-error-headline')).toHaveTextContent(/^结论$/);
    const trace = screen.getByTestId('oauth-error-trace');
    expect(trace).toHaveTextContent('步骤一');
    expect(trace).toHaveTextContent('步骤二');
    expect(trace).not.toHaveTextContent('结论');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('轨迹超过 4 行：折叠态带裁切类、只露 4 行；点「展开全部（6 步）」全露、按钮变「收起」', () => {
    render(<OAuthErrorBlock message={SIX_LINES} />);
    const trace = screen.getByTestId('oauth-error-trace');
    // 折叠且有按钮兜底 → max-h + overflow-hidden 在
    expect(trace).toHaveClass('max-h-[89px]');
    expect(trace).toHaveClass('overflow-hidden');
    expect(trace).not.toHaveTextContent('轨迹五');
    fireEvent.click(screen.getByRole('button', { name: '展开全部（6 步）' }));
    // 展开态：全露、裁切类去掉
    expect(trace).toHaveTextContent('轨迹五');
    expect(trace).toHaveTextContent('轨迹六');
    expect(trace).not.toHaveClass('max-h-[89px]');
    expect(trace).not.toHaveClass('overflow-hidden');
    expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('点「收起」回到折叠：第 5 行消失、文案回「展开全部（6 步）」、aria-expanded=false', () => {
    render(<OAuthErrorBlock message={SIX_LINES} />);
    fireEvent.click(screen.getByRole('button', { name: '展开全部（6 步）' }));
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.getByTestId('oauth-error-trace')).not.toHaveTextContent('轨迹五');
    expect(screen.getByRole('button', { name: '展开全部（6 步）' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull();
  });

  it('恰好 4 行轨迹：整块显示不裁切（无 max-h 类）、无按钮（没有展开兜底）', () => {
    const message = ['结论', '轨迹一', '轨迹二', '轨迹三', '轨迹四'].join('\n');
    render(<OAuthErrorBlock message={message} />);
    const trace = screen.getByTestId('oauth-error-trace');
    expect(trace).toHaveTextContent('轨迹四');
    // ≤ 4 行不裁——whitespace-pre-wrap 下长行折行会超上限，裁了没按钮可展，整块随折行增高
    expect(trace).not.toHaveClass('max-h-[89px]');
    expect(trace).not.toHaveClass('overflow-hidden');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('空消息 / 全空白消息 → 不渲染 alert（空输入专项）', () => {
    const { rerender } = render(<OAuthErrorBlock message="" />);
    expect(screen.queryByRole('alert')).toBeNull();
    rerender(<OAuthErrorBlock message={'   \n   '} />);
    expect(screen.queryByRole('alert')).toBeNull();
    // 空与非空在同一实例上往返（消息清空 ↔ 新失败到达），Hook 数量须稳定不炸
    rerender(<OAuthErrorBlock message="回到有内容" />);
    expect(screen.getByRole('alert')).toHaveTextContent('回到有内容');
  });

  it('换了一条消息又折叠回去：展开态在 message 变化后复位为折叠（新消息同样 6 行轨迹）', () => {
    // 新消息也用 6 行轨迹——若新消息无折叠态，复位断言与「删掉复位逻辑」不可区分（无鉴别力）
    const second = ['新结论', '新一', '新二', '新三', '新四', '新五', '新六'].join('\n');
    const { rerender } = render(<OAuthErrorBlock message={SIX_LINES} />);
    fireEvent.click(screen.getByRole('button', { name: '展开全部（6 步）' }));
    expect(screen.getByTestId('oauth-error-trace')).toHaveTextContent('轨迹六');
    rerender(<OAuthErrorBlock message={second} />);
    // 复位为折叠：只露前 4 行（第 5 行起不在文档）、旧内容清干净、按钮文案是「展开」不是「收起」
    const trace = screen.getByTestId('oauth-error-trace');
    expect(screen.getByTestId('oauth-error-headline')).toHaveTextContent('新结论');
    expect(trace).toHaveTextContent('新四');
    expect(trace).not.toHaveTextContent('新五');
    expect(trace).not.toHaveTextContent('新六');
    expect(trace).not.toHaveTextContent('轨迹');
    expect(screen.getByRole('button', { name: '展开全部（6 步）' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '收起' })).toBeNull();
  });
});
