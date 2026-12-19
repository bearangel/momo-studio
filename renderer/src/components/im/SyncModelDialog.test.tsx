// renderer/src/components/im/SyncModelDialog.test.tsx
//
// 「同步到其他成员？」弹窗（spec 2026-12-15-member-session-model-override §9.5，方案甲，定值 §10）：
//   - 是「追加」不是「确认」：关掉（Esc / 点遮罩）与「仅主智能体」都只是 onClose，绝不再触发同步
//   - 正文「已为主智能体 X 切换为 M。是否同步到其余 N 个成员？」+ 其余成员胶囊（已有临时模型的用强调色
//     并注明模型）+ 说明行「会覆盖它们各自单独设置的模型。」
//   - 按钮 ghost「仅主智能体」+ primary「同步到全部」；Dialog 宽 440
//   - 定值逐项落到类名；旧载荷缺键（sessionModel undefined）按没有临时模型处理
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SyncModelDialog, type SyncModelDialogProps } from './SyncModelDialog';

const MEMBERS: SyncModelDialogProps['members'][number][] = [
  { instanceId: 'inst-2', agentName: 'Coder', sessionModel: null },
  { instanceId: 'inst-3', agentName: 'Writer', sessionModel: null },
  {
    instanceId: 'inst-4',
    agentName: 'Reviewer',
    sessionModel: { providerId: 'p-ant', modelName: 'claude-sonnet-5' },
  },
];

function renderDialog(props: Partial<SyncModelDialogProps> = {}) {
  const onSyncAll = vi.fn();
  const onClose = vi.fn();
  render(
    <SyncModelDialog
      open
      leaderName="Momo"
      modelName="gpt-5.2"
      members={MEMBERS}
      onSyncAll={onSyncAll}
      onClose={onClose}
      {...props}
    />,
  );
  return { onSyncAll, onClose };
}

/** 类名按空白拆开排序 */
function classes(className: string | undefined): string[] {
  return (className ?? '').split(/\s+/).filter((c) => c !== '').sort();
}

function expectClasses(el: Element, expected: string): void {
  const own = new Set(classes(el.getAttribute('class') ?? undefined));
  for (const c of classes(expected)) {
    expect(own.has(c), `类名缺「${c}」（实际：${el.getAttribute('class')}）`).toBe(true);
  }
}

const dialog = (): HTMLElement => screen.getByRole('dialog', { name: '同步到其他成员？' });

describe('SyncModelDialog · 内容与定值（§9.5 / §10）', () => {
  it('标题「同步到其他成员？」+ Users 图标；Dialog 宽 440', () => {
    renderDialog();
    const d = dialog();
    expect(d.style.width).toBe('440px');
    const heading = within(d).getByRole('heading', { name: '同步到其他成员？' });
    expectClasses(heading, 'text-sm font-semibold text-primary');
    const icon = d.querySelector('header svg.lucide-users') as Element;
    expect(icon).toHaveAttribute('width', '16');
    expect(icon).toHaveAttribute('height', '16');
    expectClasses(icon, 'shrink-0 text-tertiary');
  });

  it('正文：已为主智能体 Momo 切换为 gpt-5.2。是否同步到其余 3 个成员？（名字加粗主色、模型名等宽 12px）', () => {
    renderDialog();
    const body = screen.getByTestId('sync-model-body');
    expect(body.textContent).toContain('已为主智能体 Momo 切换为 gpt-5.2。是否同步到其余 3 个成员？');
    const leader = within(body).getByText('Momo');
    expectClasses(leader, 'font-semibold text-primary');
    const model = within(body).getByText('gpt-5.2');
    expect(model.tagName).toBe('CODE');
    expectClasses(model, 'font-mono text-xs');
  });

  it('其余成员逐个列出：没有临时模型的是中性胶囊，已有临时模型的用强调色并注明「名字 · 模型（临时）」', () => {
    renderDialog();
    const coder = screen.getByText('Coder');
    expectClasses(coder, 'inline-flex h-5 items-center rounded-full bg-surface-3 px-2 text-xs text-secondary');
    expect(screen.getByText('Writer')).toBeInTheDocument();
    const reviewer = screen.getByText('Reviewer · claude-sonnet-5（临时）');
    expectClasses(
      reviewer,
      'inline-flex h-5 items-center rounded-full bg-surface-active px-2 text-xs font-medium text-accent-600 dark:text-accent-300',
    );
    expect(classes(reviewer.getAttribute('class') ?? '')).not.toContain('bg-surface-3');
    // 胶囊行：可换行、间距 6px
    expectClasses(coder.parentElement as Element, 'flex flex-wrap gap-1.5');
  });

  it('说明行：Info 12px +「会覆盖它们各自单独设置的模型。」12px 三级色', () => {
    renderDialog();
    const note = screen.getByText('会覆盖它们各自单独设置的模型。');
    expect(note.tagName).toBe('P');
    expectClasses(note, 'mt-2.5 flex items-center gap-1.5 text-xs text-tertiary');
    const info = note.querySelector('svg.lucide-info') as Element;
    expect(info).toHaveAttribute('width', '12');
    expect(info).toHaveAttribute('height', '12');
    expectClasses(info, 'shrink-0');
  });

  it('页脚：ghost「仅主智能体」+ primary「同步到全部」', () => {
    renderDialog();
    const footer = dialog().querySelector('footer') as HTMLElement;
    const leaderOnly = within(footer).getByRole('button', { name: '仅主智能体' });
    const syncAll = within(footer).getByRole('button', { name: '同步到全部' });
    expectClasses(leaderOnly, 'text-secondary');
    expectClasses(syncAll, 'bg-accent-500 text-inverse');
    // 顺序：仅主智能体在前
    expect(leaderOnly.compareDocumentPosition(syncAll) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('open=false → 不渲染任何东西', () => {
    render(
      <SyncModelDialog
        open={false}
        leaderName="Momo"
        modelName="gpt-5.2"
        members={MEMBERS}
        onSyncAll={() => undefined}
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('旧载荷缺键（sessionModel undefined）→ 按没有临时模型处理（中性胶囊）', () => {
    renderDialog({
      members: [
        {
          instanceId: 'inst-9',
          agentName: '旧载荷成员',
          sessionModel: undefined as unknown as null,
        },
      ],
    });
    const pill = screen.getByText('旧载荷成员');
    expectClasses(pill, 'bg-surface-3 text-secondary');
    expect(screen.getByText(/是否同步到其余 1 个成员？/)).toBeInTheDocument();
  });
});

describe('SyncModelDialog · 两分支（追加不是确认）', () => {
  it('「同步到全部」→ onSyncAll 恰好一次；是否关闭由调用方决定（弹窗自己不调 onClose）', () => {
    const { onSyncAll, onClose } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: '同步到全部' }));
    expect(onSyncAll).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('「仅主智能体」→ 只 onClose，不再触发同步', () => {
    const { onSyncAll, onClose } = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: '仅主智能体' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSyncAll).not.toHaveBeenCalled();
  });

  it('Esc = 仅主智能体：只 onClose，不再触发同步', () => {
    const { onSyncAll, onClose } = renderDialog();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSyncAll).not.toHaveBeenCalled();
  });

  it('点遮罩关掉 = 仅主智能体：只 onClose，不再触发同步', () => {
    const { onSyncAll, onClose } = renderDialog();
    fireEvent.click(document.querySelector('.fixed.inset-0.z-50') as Element);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSyncAll).not.toHaveBeenCalled();
  });

  it('同步在途（syncing）→ 两个按钮都禁用，重复点击不重复触发', () => {
    const { onSyncAll } = renderDialog({ syncing: true });
    const syncAll = screen.getByRole('button', { name: '同步到全部' });
    const leaderOnly = screen.getByRole('button', { name: '仅主智能体' });
    expect(syncAll).toBeDisabled();
    expect(leaderOnly).toBeDisabled();
    fireEvent.click(syncAll);
    expect(onSyncAll).not.toHaveBeenCalled();
  });

  it('图标全部 strokeWidth 1.75、shrink-0', () => {
    renderDialog();
    const svgs = Array.from(dialog().querySelectorAll('svg'));
    expect(svgs).toHaveLength(2);
    for (const svg of svgs) {
      expect(svg.getAttribute('stroke-width')).toBe('1.75');
      expect(svg.getAttribute('class') ?? '').toContain('shrink-0');
    }
  });
});
