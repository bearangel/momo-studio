// renderer/src/components/oauth/OAuthErrorBlock.test.tsx
//
// OAuth 多行错误块测试（预览 mcp-oauth-settings.html 候选 B 契约）：首行结论 +
// 轨迹小字块——折叠时只渲染前 TRACE_COLLAPSED_LINES 行（第 5 行起不在文档）、
// 点「展开全部（N 步）」后全露且按钮变「收起」；无轨迹时无轨迹块与按钮；
// 换了一条消息后展开态复位为折叠（回归锁）。
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { OAuthErrorBlock } from './OAuthErrorBlock';

describe('OAuthErrorBlock（预览候选 B：多行错误块）', () => {
  it('无换行：只有首行，带 role=alert，无轨迹块与按钮', () => {
    render(<OAuthErrorBlock message="只有一句" />);
    expect(screen.getByRole('alert')).toHaveTextContent('只有一句');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('有换行：首行与轨迹都渲染；轨迹 ≤ 4 行无折叠按钮', () => {
    // JSX 字符串属性不处理反斜杠转义——多行消息必须走 JS 表达式传真实换行
    render(<OAuthErrorBlock message={'结论\n步骤一\n步骤二'} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('结论');
    expect(alert).toHaveTextContent('步骤一');
    expect(alert).toHaveTextContent('步骤二');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('轨迹超过 4 行：默认只露 4 行，点「展开全部（6 步）」后全露、按钮变「收起」', () => {
    const message = ['结论', '轨迹一', '轨迹二', '轨迹三', '轨迹四', '轨迹五', '轨迹六'].join('\n');
    render(<OAuthErrorBlock message={message} />);
    const alert = screen.getByRole('alert');
    // 折叠态：前 4 行在文档，第 5 行起不在（只渲染，不是 CSS 隐藏）
    expect(alert).toHaveTextContent('轨迹四');
    expect(alert).not.toHaveTextContent('轨迹五');
    expect(alert).not.toHaveTextContent('轨迹六');
    fireEvent.click(screen.getByRole('button', { name: '展开全部（6 步）' }));
    // 展开态：全露，按钮变「收起」
    expect(alert).toHaveTextContent('轨迹五');
    expect(alert).toHaveTextContent('轨迹六');
    expect(screen.getByRole('button', { name: '收起' })).toBeTruthy();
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

  it('换了一条消息又折叠回去：展开态在 message 变化后复位为折叠', () => {
    const first = ['结论', '轨迹一', '轨迹二', '轨迹三', '轨迹四', '轨迹五', '轨迹六'].join('\n');
    const { rerender } = render(<OAuthErrorBlock message={first} />);
    fireEvent.click(screen.getByRole('button', { name: '展开全部（6 步）' }));
    expect(screen.getByRole('alert')).toHaveTextContent('轨迹六');
    // 新一轮失败覆盖旧轨迹：展开态复位，旧轨迹不再出现，且新轨迹 ≤ 4 行无按钮
    rerender(<OAuthErrorBlock message="新结论\n新轨迹一\n新轨迹二" />);
    expect(screen.getByRole('alert')).toHaveTextContent('新结论');
    expect(screen.queryByText('轨迹六')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
