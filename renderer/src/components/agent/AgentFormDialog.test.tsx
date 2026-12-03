// renderer/src/components/agent/AgentFormDialog.test.tsx
//
// 双栏表单壳行为（840px 统一 agent 配置弹窗计划 Task 1）：
//   - 渲染 Dialog（role=dialog，可访问名 = title），left / right / footer 各归其容器
//   - 两栏容器类名契约（滚动防线）：min-h-0 + overflow-y-auto 防短窗下右栏被裁剪
//   - Esc 关闭透传 Dialog
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AgentFormDialog } from './AgentFormDialog';

describe('AgentFormDialog', () => {
  it('渲染 Dialog（role=dialog，可访问名 = title）并把 left / right / footer 放进各自容器', () => {
    render(
      <AgentFormDialog
        title="编辑成员"
        onClose={() => {}}
        left={<p>基本信息栏</p>}
        right={<p>能力面板栏</p>}
        footer={<button type="button">保存</button>}
      />,
    );
    expect(screen.getByRole('dialog', { name: '编辑成员' })).toBeInTheDocument();
    expect(screen.getByTestId('agent-form-left')).toHaveTextContent('基本信息栏');
    expect(screen.getByTestId('agent-form-right')).toHaveTextContent('能力面板栏');
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument();
  });

  it('两栏容器类名契约（滚动防线）', () => {
    render(
      <AgentFormDialog title="T" onClose={() => {}} left={<span>左</span>} right={<span>右</span>} />,
    );
    const cols = screen.getByTestId('agent-form-columns');
    for (const cls of ['flex-1', 'min-h-0', 'grid', 'grid-cols-[264px_minmax(0,1fr)]', 'grid-rows-[minmax(0,1fr)]', 'gap-5']) {
      expect(cols.className).toContain(cls);
    }
    expect(screen.getByTestId('agent-form-left').className).toContain('overflow-y-auto');
    expect(screen.getByTestId('agent-form-right').className).toContain('min-h-0');
  });

  it('Esc 关闭', () => {
    const onClose = vi.fn();
    render(
      <AgentFormDialog title="T" onClose={onClose} left={<span>左</span>} right={<span>右</span>} />,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
