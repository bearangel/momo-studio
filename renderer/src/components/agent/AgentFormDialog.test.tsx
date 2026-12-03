// renderer/src/components/agent/AgentFormDialog.test.tsx
//
// 双栏表单壳行为（1000px 统一 agent 配置弹窗计划 Task 1；宽度 2026-12-03 由 840 调到 1000）：
//   - 渲染 Dialog（role=dialog，可访问名 = title），left / right / footer 各归其容器
//   - 两栏容器类名契约（滚动防线）：壳只保证行高可收缩，右栏滚动区由面板内容自带
//   - Esc 关闭透传 Dialog
//   - ReadOnlyField（Task 6 引入，裁定 R-P3）：只读文本行，成员编辑 / 配置预置共用
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AgentFormDialog, ReadOnlyField } from './AgentFormDialog';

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

  it('弹窗宽度定值 1000px（2026-12-03 用户裁定：目录 148 放不下插件分组名，弹窗与目录一起加宽）', () => {
    render(
      <AgentFormDialog title="T" onClose={() => {}} left={<span>左</span>} right={<span>右</span>} />,
    );
    expect(screen.getByRole('dialog', { name: 'T' })).toHaveStyle({ width: '1000px' });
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

describe('ReadOnlyField', () => {
  it('渲染 label 与只读值文本，testId 落在值上；不渲染任何输入控件（纯展示）', () => {
    render(<ReadOnlyField label="名称" value="代码审查员" testId="ro-name" />);
    expect(screen.getByText('名称')).toBeInTheDocument();
    expect(screen.getByTestId('ro-name')).toHaveTextContent('代码审查员');
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
  });

  it('样式契约（jsdom 算不了字号）：label 14px 次级文字；值 13px 主文字、上下 9.5px 内边距', () => {
    render(<ReadOnlyField label="标识符" value="code-reviewer" testId="ro-slug" />);
    expect(screen.getByText('标识符')).toHaveClass('text-sm', 'text-secondary');
    expect(screen.getByTestId('ro-slug')).toHaveClass('text-[13px]', 'text-primary', 'py-[9.5px]');
  });

  it('testId 缺省不渲染 data-testid 属性', () => {
    render(<ReadOnlyField label="描述" value="一句话说明" />);
    expect(screen.getByText('一句话说明')).not.toHaveAttribute('data-testid');
  });
});
