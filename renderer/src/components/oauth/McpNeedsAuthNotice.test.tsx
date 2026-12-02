// renderer/src/components/oauth/McpNeedsAuthNotice.test.tsx
//
// 「需要授权」横幅（预览 v2 区块 E / 兜底格）：基础文案「该服务器需要 OAuth 授权」+
// 可选 hint 追加（Task 9：401 兜底自动切到 OAuth 时提示「，已为你切到 OAuth」）；
// 「去授权」点击触发 onAuthorize。
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { McpNeedsAuthNotice } from './McpNeedsAuthNotice';

describe('McpNeedsAuthNotice — 可选 hint 追加（Task 9）', () => {
  it('无 hint：只有基础文案；点「去授权」触发 onAuthorize', () => {
    const onAuthorize = vi.fn();
    render(<McpNeedsAuthNotice onAuthorize={onAuthorize} />);
    expect(screen.getByText('该服务器需要 OAuth 授权')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '去授权' }));
    expect(onAuthorize).toHaveBeenCalledTimes(1);
  });

  it('带 hint：文案为基础 + hint 拼接（兜底态提示已切到 OAuth）', () => {
    render(<McpNeedsAuthNotice onAuthorize={() => {}} hint="，已为你切到 OAuth" />);
    expect(screen.getByText('该服务器需要 OAuth 授权，已为你切到 OAuth')).toBeInTheDocument();
    // hint 不是并排独立节点——就在基础文案同一行内
    expect(screen.queryByText('该服务器需要 OAuth 授权')).toBeNull();
  });
});
