// renderer/src/components/im/MembersPanel.test.tsx
// MembersPanel 成员列表测试（v2.0 P1 Task 9：成员语义 SessionMemberInfo）：
//   - 在线/离线 badge 经 lib/member-status 三态判定（插件总闸 Task 14 前直接读 lastRunning）
//   - leader 成员显示 Leader 徽标（isLeader；v2.1 P2 Task 13 👑 emoji 改 lucide-react Crown）
//   - 成员图标与名称来自三表 JOIN（iconEmoji / agentName）
//   - 插件总闸（spec 2026-12-05 R10）：所属插件在本工作空间停用的成员被挂起但保留在侧栏
//     （管理面：保留并标），徽标换成「插件已停用」（Badge 的 warning 档）——不是在线 / 离线
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { SessionMemberInfo } from '../../ipc/types';

vi.mock('../../stores/session.store', () => ({
  useSessionStore: vi.fn((selector?: (s: { members: SessionMemberInfo[] }) => unknown) => {
    const state = { members: mockMembers };
    return selector ? selector(state) : state;
  }),
}));

import { MembersPanel } from './MembersPanel';

const mockMembers: SessionMemberInfo[] = [
  { instanceId: 'inst-online', agentName: '在线Agent', iconEmoji: '🤖', lastRunning: true, isLeader: false },
  { instanceId: 'inst-offline', agentName: '离线Agent', iconEmoji: '🧑‍💻', lastRunning: false, isLeader: false },
  { instanceId: 'inst-coord', agentName: '协调Agent', iconEmoji: '🦸', lastRunning: true, isLeader: true },
];

/** 类名按空白拆开排序后比对（与类名书写顺序无关） */
function classes(className: string): string[] {
  return className.split(/\s+/).filter((c) => c !== '').sort();
}

describe('MembersPanel 在线/离线标签', () => {
  it('运行中的成员显示"在线"标签', () => {
    render(<MembersPanel />);
    expect(screen.getByText('在线Agent')).toBeInTheDocument();
    // 在线Agent 与 协调Agent 都 lastRunning=true → 两个「在线」badge
    expect(screen.getAllByText('在线')).toHaveLength(2);
  });

  it('已停止的成员显示"离线"标签', () => {
    render(<MembersPanel />);
    expect(screen.getByText('离线Agent')).toBeInTheDocument();
    expect(screen.getAllByText('离线')).toHaveLength(1);
  });

  it('leader 成员（isLeader）显示 Leader 徽标（v2.1：lucide-react Crown 替代 👑 emoji）', () => {
    render(<MembersPanel />);
    expect(screen.getByText('协调Agent')).toBeInTheDocument();
    // v2.1 P2 Task 13：👑 emoji → lucide-react Crown SVG；徽标文案仅 "Leader"
    expect(screen.getByTestId('leader-badge')).toBeInTheDocument();
    expect(screen.getByText('Leader')).toBeInTheDocument();
  });

  it('成员图标使用 iconEmoji（空值回退 Bot 图标）', () => {
    render(<MembersPanel />);
    expect(screen.getByText('🧑‍💻')).toBeInTheDocument();
    expect(screen.getByText('🦸')).toBeInTheDocument();
  });

  it('显示成员数量标题', () => {
    render(<MembersPanel />);
    expect(screen.getByText(/成员（3）/)).toBeInTheDocument();
  });

  it('浮层定位为 absolute right-0（覆盖模式）', () => {
    const { container } = render(<MembersPanel />);
    const aside = container.querySelector('aside');
    expect(aside?.className).toContain('absolute');
    expect(aside?.className).toContain('right-0');
    expect(aside?.className).toContain('z-30');
  });
});

// ═══ 插件总闸（spec 2026-12-05-plugin-master-switch-agents R10）：会话成员侧栏是管理面 ═══
// 不可用成员保留在侧栏、徽标换成「插件已停用」。夹具的不可用成员 lastRunning 仍是 true
// （被挂起的成员保留在线意图，插件重新启用后原样恢复）——只读 lastRunning 会把它显示成「在线」。
describe('MembersPanel 不可用成员（插件总闸 R10：保留并标「插件已停用」）', () => {
  const baseline = [...mockMembers];

  afterEach(() => {
    mockMembers.splice(0, mockMembers.length, ...baseline);
  });

  /** 不可用成员夹具（默认是队长）：所属插件在本工作空间停用，lastRunning 保留 true */
  function unavailable(overrides: Partial<SessionMemberInfo> = {}): SessionMemberInfo {
    return {
      instanceId: 'inst-unavailable',
      agentName: '导航员',
      iconEmoji: '🧭',
      lastRunning: true,
      isLeader: true,
      unavailableReason: 'plugin_disabled',
      ...overrides,
    };
  }

  /** 成员行（按名字定位） */
  function rowOf(name: string): HTMLElement {
    return screen.getByText(name).closest('div') as HTMLElement;
  }

  it('不可用成员显示「插件已停用」而不是在线 / 离线；徽标带 warning 档类名、无图标', () => {
    mockMembers.push(unavailable());
    render(<MembersPanel />);

    const badge = screen.getByText('插件已停用');
    // 徽标（定值清单 §2 形状 B）= 既有布局类 + Badge 的 warning 档
    expect(classes(badge.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-status-warning-tint text-status-warning'),
    );
    // 无图标
    expect(badge.querySelector('svg')).toBeNull();

    // 这一行既不是「在线」也不是「离线」
    const row = rowOf('导航员');
    expect(within(row).queryByText('在线')).toBeNull();
    expect(within(row).queryByText('离线')).toBeNull();
    // 「在线」只剩基线里那两个可用成员（在线Agent、协调Agent）——不可用成员不计入
    expect(screen.getAllByText('在线')).toHaveLength(2);
    expect(screen.getAllByText('离线')).toHaveLength(1);
    expect(screen.getAllByText('插件已停用')).toHaveLength(1);
  });

  it('队长标识照旧：不可用的队长仍有 Leader 徽标（Crown），排在徽标左边', () => {
    mockMembers.push(unavailable());
    render(<MembersPanel />);

    const row = rowOf('导航员');
    const leader = within(row).getByTestId('leader-badge');
    expect(within(leader).getByText('Leader')).toBeInTheDocument();
    expect(leader.querySelector('svg')).not.toBeNull();
    // Leader 徽标在 DOM 里先于状态徽标（= 视觉上在它左边）
    const badge = within(row).getByText('插件已停用');
    expect(leader.compareDocumentPosition(badge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('可用的在线 / 离线成员与改前一致（文案与类名不变，不带「插件已停用」）', () => {
    mockMembers.push(unavailable());
    render(<MembersPanel />);

    // 基线里的可用成员：在线Agent（在线）、离线Agent（离线）——类名与改前逐字一致
    const online = within(rowOf('在线Agent')).getByText('在线');
    expect(classes(online.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-status-success/20 text-status-success'),
    );
    expect(within(rowOf('在线Agent')).queryByText('插件已停用')).toBeNull();

    const offline = within(rowOf('离线Agent')).getByText('离线');
    expect(classes(offline.className)).toEqual(
      classes('text-[10px] px-1.5 py-0.5 rounded shrink-0 bg-surface-3 text-tertiary'),
    );
    expect(within(rowOf('离线Agent')).queryByText('插件已停用')).toBeNull();
  });

  it('头部「成员（N）」仍数全部成员（含不可用）', () => {
    mockMembers.push(unavailable());
    render(<MembersPanel />);
    expect(screen.getByText(/成员（4）/)).toBeInTheDocument();
  });
});
