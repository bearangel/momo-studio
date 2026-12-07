// renderer/src/components/agent/UnavailableMemberTag.test.tsx
//
// 「插件已停用」行内标记（插件总闸 Task 13，设计裁定 R6）：预览定值清单
// （task-11-preview-values.md §0「插件已停用在各处的形状」）的形状 C，管理 / 展示面里
// 跟在名字右边的小标记。消费方两处：BoardCard 与 TaskDetailPanel（TeamsPanel 自 2026-12-07 起把标记
// 并进了成员 chip，不再用它）。
//
// 展示组件、无 props、不调 IPC：断言类名（逐字）与文案。
// 文案取自 lib/member-status 的 UNAVAILABLE_LABEL——常量与字面量渲染结果一模一样，行为测试
// 分不出来，「组件源码里不写这句字面量」只能读源码锁（先例 ResourceCard.test.tsx）。
// 状态色同理（整分支评审修复波）：类名 = cn(布局类, BADGE_TONE_CLASSES.warning)——定值清单 §0
// 要求「不在组件里重造状态色映射」。类的集合与改前的字面量相同；cn 走 tailwind-merge，拼出来的串
// 在先后次序上与原字面量不同（底色类挪到文字色之前），逐字断言按新的串更新。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UnavailableMemberTag } from './UnavailableMemberTag';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { cn } from '../../lib/cn';

/** 形状 C 的布局类（定值清单 §0，逐字）——状态色另由 BADGE_TONE_CLASSES.warning 给 */
const SHAPE_C_LAYOUT =
  'inline-flex items-center whitespace-nowrap shrink-0 rounded px-1 py-[3px] text-[11px] leading-none';

/** 形状 C 的完整类名（定值清单 §0；状态色两类的先后次序随 cn 的输出） */
const SHAPE_C_CLASS = `${SHAPE_C_LAYOUT} bg-status-warning-tint text-status-warning`;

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

  // 状态色引的是常量还是抄的字面量，渲染结果也分不出来（两类的次序恰好相反的那一点差异不能依赖）
  // ——动态断言锁引用关系，读源码锁「没有副本」
  it('状态色引徽章同源常量：类名 === cn(布局类, BADGE_TONE_CLASSES.warning)；组件源码里不写这对状态色字面量', () => {
    render(<UnavailableMemberTag />);
    const tag = screen.getByText('插件已停用');
    expect(tag.className).toBe(cn(SHAPE_C_LAYOUT, BADGE_TONE_CLASSES.warning));
    // 徽章的 warning 档改了，这里自动跟随（实现若手抄副本，上一行即红）
    expect(tag.className).toContain(BADGE_TONE_CLASSES.warning);
    expect(tag.className.split(/\s+/).filter(Boolean).sort()).toEqual(
      SHAPE_C_CLASS.split(/\s+/).filter(Boolean).sort(),
    );

    const src = fs.readFileSync(path.resolve(__dirname, 'UnavailableMemberTag.tsx'), 'utf-8');
    expect(src).toContain("import { BADGE_TONE_CLASSES } from '../ui/Badge';");
    expect(src).toContain('BADGE_TONE_CLASSES.warning,');
    expect(src).not.toContain('bg-status-warning-tint');
    expect(src).not.toContain('text-status-warning');
  });
});
