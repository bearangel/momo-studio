// renderer/src/components/AgentOpConfirmCard.test.tsx
//
// 扩权确认卡测试（spec 2026-11-12 §7，P1 预览合同）：
//   - pending null 不渲染；receive → Tier A 居中卡（标题族 / 徽标 / 目标行）
//   - 变体 A：adds only（+ 行 status-success）；变体 B：+ / − 行 + riskNote 高亮
//   - 变体 C：updateProfile → 档案标题 + fieldChanges before 删除线 → after；
//     after-only（主进程构建侧恒省略 before）无箭头无删除线
//   - 成员目标的卡不再出现「确认后自动重启该成员」（2026-12-02 起改配置不停机）；
//     updateProfile 只带 model 时主进程把目标标成 member（2026-12-15 成员级模型配置）
//   - installSkill（2026-12-22 技能包安装通道）：目标也是 skill，标题「请求安装技能」（不带主语——
//     agentName 是来源地址）+ 来源行——按 op 与 updateSkill 的「请求更新技能 / 目标：技能「…」」区分
//   - Tier A：遮罩消费 ui/Dialog 的 OVERLAY_CLASS（关系锁）；点遮罩 / Esc 均不消散
//   - a11y：aria-modal + 挂载后焦点移入卡内（不做 focus trap）
//   - 双按钮 → store.reply → replyAgentOpConfirm；TTL 到点 interval 清扫
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AgentOpConfirmCard } from './AgentOpConfirmCard';
import { OVERLAY_CLASS } from './ui/Dialog';
import { useAgentOpConfirmStore } from '../stores/agent-op-confirm.store';
import { ipc } from '../ipc/client';
import type { AgentOpConfirmPayload } from '../ipc/types';

vi.mock('../ipc/client', () => ({
  ipc: { agent: { replyAgentOpConfirm: vi.fn(async () => ({ skipped: false })) } },
}));

const replyMock = vi.mocked(ipc.agent.replyAgentOpConfirm);

function payload(overrides?: Partial<AgentOpConfirmPayload>): AgentOpConfirmPayload {
  return {
    requestId: 'req-1',
    workspaceId: 'w1',
    requester: { agentName: 'Momo', op: 'updateCapabilities', toolName: 'update_agent_capabilities' },
    diff: {
      target: { kind: 'member', name: '翻译官', workspaceName: '当前工作空间' },
      scope: 'member',
      adds: [{ field: 'skills', ref: 'weather' }],
      removes: [],
    },
    expiresAt: Date.now() + 10 * 60_000,
    ...overrides,
  };
}

function push(p: AgentOpConfirmPayload): void {
  act(() => {
    useAgentOpConfirmStore.getState().receive(p);
  });
}

beforeEach(() => {
  useAgentOpConfirmStore.getState().__resetForTest();
  replyMock.mockReset();
  replyMock.mockResolvedValue({ skipped: false });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AgentOpConfirmCard 显隐与标题族', () => {
  it('pending null 不渲染；receive → 弹卡', () => {
    render(<AgentOpConfirmCard />);
    expect(screen.queryByTestId('agent-op-confirm-card')).not.toBeInTheDocument();
    push(payload());
    expect(screen.getByTestId('agent-op-confirm-card')).toBeInTheDocument();
  });

  it('变体 A：能力标题 + 需确认徽标 + 目标行（member 级）+ meta 只有请求码与超时', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    expect(screen.getByRole('alertdialog', { name: 'Momo 请求变更智能体能力' })).toBeInTheDocument();
    expect(screen.getByText('需确认')).toBeInTheDocument();
    expect(
      screen.getByText('目标：成员「翻译官」 @ 当前工作空间（member 级，仅此实例）'),
    ).toBeInTheDocument();
    // 2026-12-02 起改配置不停机（池内重配置）：成员目标的卡不再追加「确认后自动重启该成员」
    // ——那句早已不成立；主进程载荷也不带「立即生效 / 延后生效」，所以不另写一句生效说明
    expect(screen.getByText('请求 #req-1 · 10 分钟内未处置将自动拒绝')).toBeInTheDocument();
    expect(screen.queryByText(/自动重启/)).not.toBeInTheDocument();
  });

  // 成员级模型配置（2026-12-15 spec §7.3）：update_profile 只带 model 时主进程把目标标成
  // member——卡片的成员目标行照常画「成员 @ 工作空间（member 级，仅此实例）」
  it('updateProfile 只带 model（成员目标）→ 成员目标行 + 字段变更，meta 无「自动重启」', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'Momo', op: 'updateProfile', toolName: 'update_agent_profile' },
        diff: {
          target: { kind: 'member', name: '周报助手', workspaceName: '当前工作空间' },
          adds: [],
          removes: [],
          fieldChanges: [{ field: 'model', after: 'prov-gpt / gpt-5.2' }],
        },
      }),
    );
    expect(screen.getByRole('alertdialog', { name: 'Momo 请求编辑智能体档案' })).toBeInTheDocument();
    expect(screen.getByText('目标：成员「周报助手」 @ 当前工作空间（member 级，仅此实例）')).toBeInTheDocument();
    expect(screen.getByText('字段变更')).toBeInTheDocument();
    expect(screen.getByText('prov-gpt / gpt-5.2')).toBeInTheDocument();
    expect(screen.getByText('请求 #req-1 · 10 分钟内未处置将自动拒绝')).toBeInTheDocument();
    expect(screen.queryByText(/自动重启/)).not.toBeInTheDocument();
  });

  it('变体 C：updateProfile → 档案标题；definition 目标行无 @ 工作空间、meta 无重启段', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'Momo', op: 'updateProfile', toolName: 'update_agent_profile' },
        diff: {
          target: { kind: 'definition', name: '周报助手' },
          adds: [],
          removes: [],
          fieldChanges: [{ field: 'model', before: 'GLM-4.7-Flash', after: 'Claude Sonnet 4.5' }],
        },
      }),
    );
    expect(screen.getByRole('alertdialog', { name: 'Momo 请求编辑智能体档案' })).toBeInTheDocument();
    expect(screen.getByText('目标：定义「周报助手」（definition 级，全部工作空间生效）')).toBeInTheDocument();
    expect(screen.getByText(/请求 #req-1 · 10 分钟内未处置将自动拒绝/)).toBeInTheDocument();
    expect(screen.queryByText(/自动重启/)).not.toBeInTheDocument();
  });

  it('skill / mcp 目标 → 更新技能 / 更新 MCP 标题', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'weather-skill', op: 'updateSkill', toolName: 'update_skill' },
        diff: { target: { kind: 'skill', name: 'weather' }, adds: [], removes: [] },
      }),
    );
    expect(screen.getByRole('alertdialog', { name: 'weather-skill 请求更新技能' })).toBeInTheDocument();

    push(
      payload({
        requestId: 'req-2',
        requester: { agentName: 'search-mcp', op: 'updateMcp', toolName: 'update_mcp' },
        diff: { target: { kind: 'mcp', name: 'search' }, adds: [], removes: [] },
      }),
    );
    expect(screen.getByRole('alertdialog', { name: 'search-mcp 请求更新 MCP' })).toBeInTheDocument();
  });

  // 技能包安装通道（spec 2026-12-22 §6.4）：installSkill 的目标也是 skill，但它是「装一个现成的包」
  // 而不是「改一个已装的技能」——标题与目标行按 op 区分。载荷照主进程 buildConfirmPayload('installSkill')
  // 的产出形状（构建侧由 resource-ops / resource-ops-bridge 测试锁）：照 updateSkill 的既有做法，agentName
  // 一栏放的是这次操作的对象——这里是来源（url 原文或 zipPath 绝对路径），拼进标题不成话，所以标题
  // 不带主语、来源放在目标行（2026-12-23 裁定）；fieldChanges 只在给了分类时列 category（来源不再
  // 在这里重复出现）
  it('installSkill 给了分类 → 标题恰为「请求安装技能」（不拼地址）、来源行、「+ 技能 <slug>」行、字段变更区只有中文标签的「分类」一行、风险说明在场', () => {
    const SOURCE = 'https://github.com/octo/office-skills';
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: SOURCE, op: 'installSkill', toolName: 'install_skill' },
        diff: {
          target: { kind: 'skill', name: SOURCE },
          adds: [{ field: 'skills', ref: 'ppt-master' }],
          removes: [],
          fieldChanges: [{ field: 'category', after: '办公' }],
        },
        riskNote: '将安装第三方技能（含指令与脚本）到本机；将覆盖已装技能：deck-builder',
      }),
    );
    // 标题不带主语——agentName 是来源地址 / 路径，拼上去成「<地址> 请求安装技能」
    expect(screen.getByRole('alertdialog', { name: '请求安装技能' })).toBeInTheDocument();
    expect(screen.getByText('请求安装技能')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog', { name: `${SOURCE} 请求安装技能` })).not.toBeInTheDocument();
    // 目标行是来源——不是 updateSkill 那句「目标：技能「…」」（改动前 target.kind === 'skill' 一律走它）
    expect(screen.getByText(`来源：${SOURCE}`)).toBeInTheDocument();
    expect(screen.queryByText(`目标：技能「${SOURCE}」`)).not.toBeInTheDocument();
    // 来源只在来源行里出现：地址不单独占一行（字段变更区不再列 source）
    expect(screen.queryByText(SOURCE)).not.toBeInTheDocument();
    // 「+ 技能 <slug>」行走既有渲染：加号 success 色、字段标签「技能」、将安装的 slug
    expect(screen.getByText('变更内容')).toBeInTheDocument();
    expect(screen.getByText('+')).toHaveClass('text-status-success');
    expect(screen.getByText('技能')).toBeInTheDocument();
    expect(screen.getByText('ppt-master')).toBeInTheDocument();
    // 字段变更区：标签是中文「分类」而不是键名 category，且只有这一行
    const rows = screen.getByText('字段变更').parentElement!.querySelectorAll('.grid');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent('分类');
    expect(rows[0]).toHaveTextContent('办公');
    expect(screen.queryByText('category')).not.toBeInTheDocument();
    expect(screen.queryByText('source')).not.toBeInTheDocument();
    // 风险说明在场（恒确认的理由：安装第三方技能 = 把它的指令与脚本写到本机）
    expect(
      screen.getByText('将安装第三方技能（含指令与脚本）到本机；将覆盖已装技能：deck-builder'),
    ).toBeInTheDocument();
  });

  // 分类是可选的（不要求 agent 为分类打断安装）——没给分类时主进程不列 fieldChanges，卡上没有字段变更区
  it('installSkill 没给分类 → 没有「字段变更」区（来源只在来源行出现）', () => {
    const SOURCE = 'https://github.com/octo/office-skills';
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: SOURCE, op: 'installSkill', toolName: 'install_skill' },
        diff: { target: { kind: 'skill', name: SOURCE }, adds: [{ field: 'skills', ref: 'ppt-master' }], removes: [] },
        riskNote: '将安装第三方技能（含指令与脚本）到本机',
      }),
    );
    expect(screen.getByRole('alertdialog', { name: '请求安装技能' })).toBeInTheDocument();
    expect(screen.getByText(`来源：${SOURCE}`)).toBeInTheDocument();
    expect(screen.queryByText('字段变更')).not.toBeInTheDocument();
    expect(screen.queryByText(SOURCE)).not.toBeInTheDocument();
  });

  // 终审修复波（2026-12-23）——I3 与验收缺陷 D2 / R39 / R44。jsdom 量不了布局，这里锁类名契约；
  // 修复效果由真机截图验收（40 个技能的载荷 + 192 字的本地路径）。
  //   - D2：来源行的 span 在 flex 行里、没有 min-w-0 就收缩不到内容的最小宽度以下，break-all 加了也不生效
  //     （两个字必须一起有）——长本地路径折成 4 行、超出卡边 21.6px。
  //   - I3：卡片容器没有 max-h / 滚动，多技能包（一个仓 20–100 个技能）的卡高过视口，「允许 / 拒绝」
  //     够不着（层不滚动、遮罩不消散）。整卡可滚：放得下时逐像素不变（max-h 只封顶、不出滚动条）。
  const LONG_LOCAL_PATH =
    '/Users/someone-with-a-long-name/Downloads/a-very-long-directory-name/another-long-one/and-more/skill-packages/ppt-master-skill-v8.0.0.zip';

  it('来源行的 span 同时有 min-w-0 与 break-all（长本地路径在卡内折行，不出卡边）', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: LONG_LOCAL_PATH, op: 'installSkill', toolName: 'install_skill' },
        diff: { target: { kind: 'skill', name: LONG_LOCAL_PATH }, adds: [{ field: 'skills', ref: 'ppt-master' }], removes: [] },
        riskNote: '将安装第三方技能（含指令与脚本）到本机',
      }),
    );
    const source = screen.getByText(`来源：${LONG_LOCAL_PATH}`);
    expect(source.tagName).toBe('SPAN');
    expect(source).toHaveClass('min-w-0');
    expect(source).toHaveClass('break-all');
    // 它所在的行是 flex（图标 + 文字）——min-w-0 正是为 flex 项的收缩而加
    expect(source.parentElement).toHaveClass('flex');
    expect(source.parentElement).toHaveClass('items-center');
  });

  it('卡片容器同时有 max-h-[calc(100vh-2rem)] 与 overflow-y-auto（多技能包高过视口时整卡可滚，按钮滚得到）', () => {
    const adds = Array.from({ length: 40 }, (_, i) => ({ field: 'skills' as const, ref: `skill-${String(i).padStart(2, '0')}` }));
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'https://github.com/octo/skill-pack', op: 'installSkill', toolName: 'install_skill' },
        diff: { target: { kind: 'skill', name: 'https://github.com/octo/skill-pack' }, adds, removes: [] },
        riskNote: '将安装第三方技能（含指令与脚本）到本机',
      }),
    );
    const card = screen.getByRole('alertdialog');
    expect(card).toHaveClass('max-h-[calc(100vh-2rem)]');
    expect(card).toHaveClass('overflow-y-auto');
    // 载荷自检：40 行都在卡里，按钮是卡的直接子孙（滚动容器 = 卡自己，按钮跟着滚得到）
    expect(screen.getAllByText('+')).toHaveLength(40);
    expect(card).toContainElement(screen.getByRole('button', { name: '允许' }));
    expect(card).toContainElement(screen.getByRole('button', { name: '拒绝' }));
    // 既有的定值不动：卡宽 440、视口宽上限（预览合同）
    expect(card).toHaveClass('w-[440px]');
    expect(card).toHaveClass('max-w-[calc(100vw-2rem)]');
  });

  it('目标行 workspaceName 缺席 → 回退「当前工作空间」', () => {
    render(<AgentOpConfirmCard />);
    push(payload({ diff: { ...payload().diff, target: { kind: 'member', name: '翻译官' } } }));
    expect(screen.getByText(/@ 当前工作空间/)).toBeInTheDocument();
  });
});

describe('AgentOpConfirmCard diff 渲染（预览合同定值）', () => {
  it('变体 A：adds only——+ 行 status-success + 字段中文标签', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    expect(screen.getByText('变更内容')).toBeInTheDocument();
    expect(screen.getByText('weather')).toBeInTheDocument();
    const sign = screen.getByText('+');
    expect(sign).toHaveClass('text-status-success');
    expect(sign).toHaveClass('font-bold');
    expect(screen.getByText('技能')).toHaveClass('text-secondary');
  });

  it('变体 B：+ 行 success / − 行 error + riskNote 高亮带', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        diff: {
          target: { kind: 'member', name: '爬虫助手', workspaceName: '产品调研空间' },
          scope: 'member',
          adds: [
            { field: 'tools', ref: 'bash' },
            { field: 'tools', ref: 'browser_navigate' },
          ],
          removes: [{ field: 'tools', ref: 'webfetch' }],
        },
        riskNote: '将授予新工具（扩权）',
      }),
    );
    const signs = screen.getAllByText('+');
    expect(signs).toHaveLength(2);
    for (const s of signs) expect(s).toHaveClass('text-status-success');
    const minus = screen.getByText('−');
    expect(minus).toHaveClass('text-status-error');
    expect(screen.getAllByText('工具')).toHaveLength(3);
    expect(screen.getByText('webfetch')).toBeInTheDocument();
    expect(screen.getByText('将授予新工具（扩权）')).toBeInTheDocument();
  });

  it('变体 C：fieldChanges before 删除线 → after；字段键映射中文标签', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'Momo', op: 'updateProfile', toolName: 'update_agent_profile' },
        diff: {
          target: { kind: 'definition', name: '周报助手' },
          adds: [],
          removes: [],
          fieldChanges: [
            { field: 'model', before: 'GLM-4.7-Flash', after: 'Claude Sonnet 4.5' },
            { field: 'description', before: '每周五生成周报草稿', after: '每周五生成周报草稿并发送邮件摘要' },
          ],
        },
      }),
    );
    expect(screen.getByText('字段变更')).toBeInTheDocument();
    expect(screen.getByText('模型')).toBeInTheDocument();
    expect(screen.getByText('描述')).toBeInTheDocument();
    const old1 = screen.getByText('GLM-4.7-Flash');
    expect(old1).toHaveClass('line-through');
    expect(screen.getAllByText('→')).toHaveLength(2);
    expect(screen.getByText('Claude Sonnet 4.5')).toBeInTheDocument();
    expect(screen.queryByText('变更内容')).not.toBeInTheDocument();
  });

  it('after-only fieldChanges（主进程恒省略 before）→ 无删除线无箭头', () => {
    render(<AgentOpConfirmCard />);
    push(
      payload({
        requester: { agentName: 'Momo', op: 'updateProfile', toolName: 'update_agent_profile' },
        diff: {
          target: { kind: 'definition', name: '周报助手' },
          adds: [],
          removes: [],
          fieldChanges: [{ field: 'model', after: 'glm-4.7 / glm-4.7-flash' }],
        },
      }),
    );
    expect(screen.getByText('glm-4.7 / glm-4.7-flash')).toBeInTheDocument();
    expect(screen.queryByText('→')).not.toBeInTheDocument();
    expect(document.querySelector('.line-through')).toBeNull();
  });

  it('空 diff（adds/removes/fieldChanges 全空）→ 不渲染 diff 框', () => {
    render(<AgentOpConfirmCard />);
    push(payload({ diff: { target: { kind: 'skill', name: 'weather' }, adds: [], removes: [] } }));
    expect(screen.queryByText('变更内容')).not.toBeInTheDocument();
    expect(screen.queryByText('字段变更')).not.toBeInTheDocument();
  });
});

describe('AgentOpConfirmCard Tier A 阻断形态（spec 2026-09-15 §4.2）', () => {
  it('遮罩 class 消费 ui/Dialog 的 OVERLAY_CLASS（关系锁——Dialog 遮罩变更时本卡同源跟随）', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    expect(screen.getByTestId('agent-op-confirm-overlay').className).toBe(OVERLAY_CLASS);
    // 关系锁底线：常量仍是全屏遮罩形态（fixed inset-0 + 遮罩底色），防空串/错串静默通过
    expect(OVERLAY_CLASS).toContain('fixed');
    expect(OVERLAY_CLASS).toContain('inset-0');
  });

  it('a11y：aria-modal + 挂载后焦点移入卡内（T12④——不做 focus trap，BrowserTrustNotice 范式对齐）', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    const card = screen.getByTestId('agent-op-confirm-card');
    expect(card).toHaveAttribute('aria-modal', 'true');
    expect(card).toHaveFocus();
  });

  it('点击遮罩不消散——裁决必须显式', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    fireEvent.click(screen.getByTestId('agent-op-confirm-overlay'));
    expect(screen.getByTestId('agent-op-confirm-card')).toBeInTheDocument();
  });

  it('Esc 不关闭', () => {
    render(<AgentOpConfirmCard />);
    push(payload());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('agent-op-confirm-card')).toBeInTheDocument();
  });
});

describe('AgentOpConfirmCard 回执与超时', () => {
  it('拒绝 → replyAgentOpConfirm(requestId, false) + 卡消散', async () => {
    render(<AgentOpConfirmCard />);
    push(payload({ requestId: 'req-deny' }));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith('req-deny', false));
    await waitFor(() => expect(screen.queryByTestId('agent-op-confirm-card')).not.toBeInTheDocument());
  });

  it('允许 → replyAgentOpConfirm(requestId, true) + 卡消散', async () => {
    render(<AgentOpConfirmCard />);
    push(payload({ requestId: 'req-allow' }));
    fireEvent.click(screen.getByRole('button', { name: '允许' }));
    await waitFor(() => expect(replyMock).toHaveBeenCalledWith('req-allow', true));
    await waitFor(() => expect(screen.queryByTestId('agent-op-confirm-card')).not.toBeInTheDocument());
  });

  it('TTL：expiresAt 到点 interval 清扫（10 分钟超时自动拒绝主进程兜底）', () => {
    vi.useFakeTimers();
    render(<AgentOpConfirmCard />);
    push(payload({ expiresAt: Date.now() + 1500 }));
    expect(screen.getByTestId('agent-op-confirm-card')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.queryByTestId('agent-op-confirm-card')).not.toBeInTheDocument();
  });
});
