// renderer/src/components/agent/UnavailableMemberTag.test.tsx
//
// 「插件已停用」行内标记（插件总闸 Task 13，设计裁定 R6）：预览定值清单
// （task-11-preview-values.md §0「插件已停用在各处的形状」）的形状 C，管理 / 展示面里
// 跟在名字右边的小标记。三处消费方：TeamsPanel（本任务）、BoardCard 与 TaskDetailPanel（Task 14）。
//
// 展示组件、无 props、不调 IPC：断言类名（逐字）与文案。
// 文案取自 lib/member-status 的 UNAVAILABLE_LABEL——常量与字面量渲染结果一模一样，行为测试
// 分不出来，「组件源码里不写这句字面量」只能读源码锁（先例 ResourceCard.test.tsx）。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UnavailableMemberTag } from './UnavailableMemberTag';

/** 形状 C 的类名（定值清单 §0，逐字） */
const SHAPE_C_CLASS =
  'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none text-status-warning bg-status-warning-tint';

describe('UnavailableMemberTag — 形状 C 行内标记', () => {
  it('渲染一个 span：文案「插件已停用」，类名是形状 C（逐字，warning 档）', () => {
    render(<UnavailableMemberTag />);
    const tag = screen.getByText('插件已停用');
    expect(tag.tagName).toBe('SPAN');
    expect(tag.getAttribute('class')).toBe(SHAPE_C_CLASS);
    // 文案就是全部内容：没有图标、没有子元素
    expect(tag.children).toHaveLength(0);
    // 标记本身没有 hover 态（定值清单 §0「不做的事」）
    expect(tag.getAttribute('class') ?? '').not.toMatch(/\bhover:/);
  });

  // 文案是常量还是字面量，渲染结果一模一样——只能读源码锁
  it('文案取自 UNAVAILABLE_LABEL（lib/member-status），组件源码里不写这句字面量（定值清单 §0）', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'UnavailableMemberTag.tsx'), 'utf-8');
    expect(src).toContain("import { UNAVAILABLE_LABEL } from '../../lib/member-status';");
    expect(src).toContain('{UNAVAILABLE_LABEL}</span>');
    expect(src).not.toContain('>插件已停用<');
  });
});
