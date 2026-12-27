// renderer/src/components/im/SessionModelChip.test.tsx
//
// 会话头部模型芯片（spec 2026-12-15-member-session-model-override §9.3，定值 §10）：
//   - 芯片三态：未切换显示配置模型名；临时显示模型名 +「临时」+ ✕；成员未配置模型显示「未配置」
//     （旧载荷缺键同）；类名契约 max-w-[220px] shrink-[0.01]（根不写 min-w-*）/ 模型名网格轨道下限 16px / 图标 shrink-0 /
//     末尾隐形垫片（Review Focus 1，评审跟进各轮裁定）
//   - 单人会话选择即生效（[leader]）；多成员会话先切主智能体、再弹「同步到其他成员？」（方案甲）；
//     「同步到全部」= 其余成员 id；「仅主智能体」/ Esc / 关掉 = 不再调用
//   - ✕ 与浮层里的「恢复默认」= [leader] + null
//   - 主智能体 = 带 isLeader 的那个（没有则取第一个）；芯片显示的是主智能体的模型
//   - 数据刷新：切换后用 IPC 返回的清单更新 store.members；浮层打开时无条件后台重拉当前会话成员；
//     store.members 还是上一个会话的（切会话窗口）时按会话列表行的成员显示
//   - 失败：IPC 抛错 → toast 显示主进程原话，不弹同步窗
//   - 普通会话与本地任务执行会话（有主智能体、非只读）都渲染；只读会话 / 无成员的会话不渲染
//     （渲染位置的闸在 MiddlePanel，这里锁组件自身的闸；2026-12-24 起任务执行会话开放芯片）
//
// Mock 策略（momo-test-rules）：只 mock IPC 边界（window.api.session / provider）；session.store 的
// setModelOverride、Toast、浮层都走真实实现——断言落在 IPC 调用参数与真实 store 状态上。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ModelProvider, ProviderModel, SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { useSessionStore } from '../../stores/session.store';
import { useUiStore } from '../../stores/ui.store';
import { SessionModelChip } from './SessionModelChip';
import { SessionLauncher } from './SessionLauncher';
import { Toast, dismissToast } from '../ui/Toast';

const SESSION_ID = 'sess-1';
const OTHER_SESSION_ID = 'sess-2';

const getSession = vi.fn();
const setModelOverride = vi.fn();
const listProviders = vi.fn();
const listModels = vi.fn();

const CFG = { providerId: 'p-glm', modelName: 'glm-4.7' };
const TEMP = { providerId: 'p-oai', modelName: 'gpt-5.2' };

function mkMember(instanceId: string, agentName: string, extra: Partial<SessionMemberInfo> = {}): SessionMemberInfo {
  return {
    instanceId,
    agentName,
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: false,
    unavailableReason: null,
    sessionModel: null,
    configuredModel: null,
    ...extra,
  };
}

function mkSession(id: string, members: SessionMemberInfo[], extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    workspaceId: 'ws-1',
    title: `会话 ${id}`,
    titleAuto: false,
    kind: 'chat',
    lastMessageAt: null,
    pinnedAt: null,
    groupId: null,
    groupName: null,
    sessionType: 'quick',
    teamId: null,
    teamName: null,
    delegationRole: null,
    readOnly: false,
    taskId: null,
    members,
    ...extra,
  };
}

function mkProvider(id: string, name: string): ModelProvider {
  return {
    id,
    name,
    baseUrl: `https://${id}.example.com`,
    defaultModel: null,
    isDefault: false,
    createdAt: '',
    platform: 'openai',
    presetKey: null,
    maxConcurrency: null,
  };
}

function pm(providerId: string, modelId: string): ProviderModel {
  return {
    providerId,
    modelId,
    enabled: true,
    addedAt: 0,
    contextWindow: null,
    thinkingJson: null,
    reasoning: { kind: 'none' },
    effectiveWindow: null,
    vision: false,
    kind: 'chat',
    kindOverride: null,
    effectiveVision: false,
  };
}

const PROVIDERS: ModelProvider[] = [mkProvider('p-glm', '智谱 GLM'), mkProvider('p-oai', 'OpenAI')];
const MODELS: Record<string, ProviderModel[]> = {
  'p-glm': [pm('p-glm', 'glm-4.7')],
  'p-oai': [pm('p-oai', 'gpt-5.2')],
};

const LEADER = mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG });
const OTHERS = [
  mkMember('inst-2', 'Coder', { configuredModel: CFG }),
  mkMember('inst-3', 'Writer', { configuredModel: { providerId: 'p-ds', modelName: 'deepseek-chat' } }),
  mkMember('inst-4', 'Reviewer', {
    configuredModel: { providerId: 'p-ant', modelName: 'claude-sonnet-5' },
    sessionModel: { providerId: 'p-ant', modelName: 'claude-sonnet-5' },
  }),
];

/** 往 store 里放一个激活会话：列表行（含成员）与详情成员同源，和 selectSession 之后一致 */
function seed(members: SessionMemberInfo[], extra: Partial<SessionSummary> = {}): SessionSummary {
  const session = mkSession(SESSION_ID, members, extra);
  useSessionStore.setState({
    sessions: [session],
    activeSessionId: session.id,
    members: [...members],
    // store 记录「这份成员清单属于哪个会话」——和 selectSession → loadMembers 落地之后一致
    membersSessionId: session.id,
    error: null,
  });
  return session;
}

/** 与 MiddlePanel 同款取法：芯片的 session 取自 store 的激活会话列表行 */
function Harness(): ReactElement {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)) ?? null;
  return (
    <>
      {session && <SessionModelChip session={session} />}
      <Toast />
    </>
  );
}

/** 芯片 + 全局会话发起器同屏：发起器的接线与 MainLayout 相同（open 取自 ui.store） */
function ChipWithLauncher(): ReactElement {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)) ?? null;
  const sessionLauncher = useUiStore((s) => s.sessionLauncher);
  const closeSessionLauncher = useUiStore((s) => s.closeSessionLauncher);
  return (
    <>
      {session && <SessionModelChip session={session} />}
      <SessionLauncher
        open={sessionLauncher.open}
        anchorRect={sessionLauncher.anchorRect}
        targetGroupId={sessionLauncher.targetGroupId}
        targetGroupName={sessionLauncher.targetGroupName}
        onClose={closeSessionLauncher}
      />
      <Toast />
    </>
  );
}

/** 主进程 setModelOverride 的边界桩：返回更新后的会话成员清单（sessionModel 按入参落） */
function overrideReducer(sessionId: string, ids: string[], model: { providerId: string; modelName: string } | null) {
  expect(sessionId).toBe(SESSION_ID);
  return useSessionStore
    .getState()
    .members.map((m) => (ids.includes(m.instanceId) ? { ...m, sessionModel: model } : m));
}

beforeEach(() => {
  getSession.mockReset().mockImplementation(async () => ({
    session: {},
    members: [...useSessionStore.getState().members],
  }));
  setModelOverride.mockReset().mockImplementation(overrideReducer);
  listProviders.mockReset().mockResolvedValue(PROVIDERS);
  listModels.mockReset().mockImplementation(async (id: string) => MODELS[id] ?? []);
  (globalThis.window as unknown as { api: unknown }).api = {
    session: { get: getSession, setModelOverride },
    provider: { list: listProviders, listModels },
  };
  useSessionStore.getState().reset();
  dismissToast();
});

afterEach(() => {
  // 发起器是全局单例状态：上一条用例打开过就关掉，别让「发起器开着」漏进下一条（芯片见它开着就收浮层）
  useUiStore.getState().closeSessionLauncher();
  dismissToast();
});

const chip = (): HTMLElement => screen.getByTestId('session-model-chip');
const chipMain = (): HTMLElement => screen.getByTestId('session-model-chip-main');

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

/**
 * 打开浮层并点选一个模型。浮层默认展开当前模型所在的供应商；要选的在别的供应商时先点过去
 * （点击供应商立即切换右栏）。
 */
async function pickModel(modelId: string, providerId = 'p-oai'): Promise<void> {
  fireEvent.click(chipMain());
  const providerRow = await screen.findByTestId(`model-provider-${providerId}`);
  if (providerRow.getAttribute('aria-selected') !== 'true') fireEvent.click(providerRow);
  await screen.findByTestId(`model-option-${modelId}`);
  fireEvent.click(screen.getByTestId(`model-option-${modelId}`));
}

// ═══════════ 芯片三态与类名契约 ═══════════
describe('SessionModelChip · 芯片三态', () => {
  it('未切换：显示配置模型名，无「临时」、无 ✕，带下拉箭头；title 说明跟随配置', () => {
    seed([LEADER]);
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'follow');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
    expect(screen.queryByText('临时')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复默认模型' })).not.toBeInTheDocument();
    expect(chip().querySelector('svg.lucide-chevron-down')).toBeInTheDocument();
    expect(chip()).toHaveAttribute('title', '本会话模型：glm-4.7（跟随配置），点击切换');
  });

  it('临时：显示模型名 +「临时」+ ✕（可访问名「恢复默认模型」，title 写明恢复到哪个配置），无下拉箭头', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'temp');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2');
    expect(screen.getByText('临时')).toBeInTheDocument();
    const reset = screen.getByRole('button', { name: '恢复默认模型' });
    expect(reset).toHaveAttribute('title', '恢复默认（glm-4.7）');
    expect(chip().querySelector('svg.lucide-chevron-down')).toBeNull();
    expect(chip()).toHaveAttribute('title', '本会话模型：gpt-5.2（临时），点击切换');
  });

  it('芯片主体按钮自己带可访问名（aria-label 与根上的 title 同一句；临时态写明「临时」）——读屏软件落到按钮上听得到它是什么', () => {
    seed([LEADER]);
    const first = render(<Harness />);
    expect(chipMain()).toHaveAttribute('aria-label', '本会话模型：glm-4.7（跟随配置），点击切换');
    expect(screen.getByRole('button', { name: '本会话模型：glm-4.7（跟随配置），点击切换' })).toBe(chipMain());
    first.unmount();
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    expect(chipMain()).toHaveAttribute('aria-label', '本会话模型：gpt-5.2（临时），点击切换');
    expect(screen.getByRole('button', { name: '本会话模型：gpt-5.2（临时），点击切换' })).toBe(chipMain());
  });

  it('成员未配置模型：显示「未配置」，仍可点开浮层给它指定一个模型', async () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true })]);
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'unconfigured');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('未配置');
    expect(chip()).toHaveAttribute('title', '本会话模型：未配置，点击切换');
    fireEvent.click(chipMain());
    // 未配置 → 没有当前模型 → 右栏默认展开第一个供应商（智谱 GLM）
    await screen.findByTestId('model-option-glm-4.7');
    expect(screen.getByTestId('model-cascade-popover')).toBeInTheDocument();
    // 没有当前模型 → 没有带勾的行
    expect(screen.getByTestId('model-cascade-popover').querySelector('svg.lucide-check')).toBeNull();
  });

  it('旧载荷缺键（sessionModel / configuredModel 都是 undefined）→「未配置」，浮层可用，选了就调用', async () => {
    seed([
      {
        instanceId: 'inst-1',
        agentName: 'Momo',
        iconEmoji: '🤖',
        lastRunning: true,
        isLeader: true,
      },
    ]);
    render(<Harness />);
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('未配置');
    await pickModel('gpt-5.2');
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
    await waitFor(() => expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2'));
  });

  it('模型名是空串按「没有」（任务 10 评审口径）：空串的配置 → 未配置；空串的临时不算临时', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: { providerId: 'p-glm', modelName: '' } })]);
    const first = render(<Harness />);
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('未配置');
    first.unmount();
    seed([
      mkMember('inst-1', 'Momo', {
        isLeader: true,
        configuredModel: CFG,
        sessionModel: { providerId: 'p-oai', modelName: '' },
      }),
    ]);
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'follow');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
  });
});

describe('SessionModelChip · 类名契约（设计 §10 + Review Focus 1：标题不能被挤没）', () => {
  // 控制者裁定（评审跟进第五轮，候选辛）：标题先让位、芯片后收缩，下限由各状态的固定项自动得出——
  //   芯片根 shrink-[0.01]、不写任何 min-w-*：收缩份额压到约 0.3%，标题（flex-shrink 1）先吸收超约束；
  //   根上不写 min-width 时下限 = 芯片的内容最小宽度；模型名外套一条最小 16px 的网格轨道（见「模型名网格轨道」一组），
  //   这个下限才是「固定项 + 16」而不是模型名全文宽度（第四轮实测：不套轨道时芯片一行都让不动）
  //   芯片末尾的隐形垫片吸收芯片的前 4px 收缩（见下一组用例），所以轻微超约束时模型名不出省略号
  it('默认态：inline-flex h-6 items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 text-xs text-secondary + max-w-[220px] shrink-[0.01]，根上没有任何 min-w-*；模型名 truncate；图标 shrink-0', () => {
    seed([LEADER]);
    render(<Harness />);
    const el = chip();
    expectClasses(
      el,
      'inline-flex h-6 max-w-[220px] shrink-[0.01] items-center gap-1.5 rounded-md border border-subtle bg-surface-2 px-2 text-xs text-secondary',
    );
    // 根上不能有 shrink-0（那样标题被挤没了芯片也不让），不能按比例收缩（shrink-1）；
    // 也不能写任何 min-w-*：写死下限会把自然宽度不足的芯片撑宽（第三轮的 min-w-[128px]），
    // 写 min-w-0 会让芯片被压到内容以下、内部溢出边框（第四轮的候选丁）
    expect(el).not.toHaveClass('shrink-0');
    expect(el).not.toHaveClass('shrink-1');
    expect(classes(el.getAttribute('class') ?? '').some((c) => c.startsWith('min-w-'))).toBe(false);
    expectClasses(screen.getByTestId('session-model-chip-name'), 'min-w-0 truncate');
    const cpu = el.querySelector('svg.lucide-cpu') as Element;
    expectClasses(cpu, 'shrink-0 text-tertiary');
    expect(cpu).toHaveAttribute('width', '12');
    const chevron = el.querySelector('svg.lucide-chevron-down') as Element;
    expectClasses(chevron, 'shrink-0 text-tertiary');
    expect(chevron).toHaveAttribute('width', '12');
  });

  it('临时态：border-accent-500/40 bg-surface-active font-medium text-accent-600 dark:text-accent-300；根同样是 max-w-[220px] shrink-[0.01]、没有任何 min-w-*；「临时」标记与 ✕ 的定值（两者 shrink-0 保持可见）', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    const el = chip();
    expectClasses(el, 'max-w-[220px] shrink-[0.01]');
    expect(el).not.toHaveClass('shrink-0');
    expect(classes(el.getAttribute('class') ?? '').some((c) => c.startsWith('min-w-'))).toBe(false);
    // 芯片收缩时让位的是模型名（min-w-0 truncate），标记与 ✕ 不被压缩
    expectClasses(screen.getByTestId('session-model-chip-name'), 'min-w-0 truncate');
    expectClasses(screen.getByText('临时'), 'shrink-0');
    // 经 cn（twMerge）合并：默认态的类被临时态顶掉，不残留（否则谁赢取决于 CSS 顺序）
    expect(classes(el.getAttribute('class') ?? '')).not.toContain('border-subtle');
    expect(classes(el.getAttribute('class') ?? '')).not.toContain('bg-surface-2');
    expect(classes(el.getAttribute('class') ?? '')).not.toContain('text-secondary');
    const tag = screen.getByText('临时');
    expectClasses(tag, 'inline-flex h-4 shrink-0 items-center rounded border border-accent-500/35 bg-canvas px-1 text-[10px] font-medium');
    const reset = screen.getByRole('button', { name: '恢复默认模型' });
    expectClasses(reset, '-ml-0.5 -mr-1 shrink-0 rounded p-0.5 text-tertiary hover:bg-surface-3 hover:text-primary');
    const x = reset.querySelector('svg.lucide-x') as Element;
    expect(x).toHaveAttribute('width', '12');
    expectClasses(x, 'shrink-0');
  });

  it('三态里芯片里的图标全部 strokeWidth 1.75、shrink-0', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    const svgs = Array.from(chip().querySelectorAll('svg'));
    expect(svgs.length).toBeGreaterThanOrEqual(2);
    for (const svg of svgs) {
      expect(svg.getAttribute('stroke-width')).toBe('1.75');
      expect(svg.getAttribute('class') ?? '').toContain('shrink-0');
    }
  });
});

// ═══════════ 隐形垫片（控制者裁定 D‴，第三轮）═══════════
// 弹性布局的负空间按「收缩系数 × 基准尺寸」分摊、没有阈值：没有垫片时头部哪怕只超约束 0.1px，
// 模型名就会被截成省略号（真 Chromium 实测，task-11-12-evidence/task12-round2-measure.md）。
// 垫片宽 4px、收缩系数极大，芯片的前 4px 收缩由它吸收；-ml-2.5（−10px）抵消它与前一项的 6px 间距
// 和自身 4px 宽度——净占位 0，外观不变。
describe('SessionModelChip · 隐形垫片（D‴：吸收芯片的前 4px 收缩）', () => {
  const SLACK_CLASSES = 'w-1 min-w-0 shrink-[10000] -ml-2.5';
  const slack = (): HTMLElement => screen.getByTestId('session-model-chip-slack');

  it('垫片是芯片的最后一个子元素：aria-hidden、空元素（不进可访问树、不占内容）', () => {
    seed([LEADER]);
    render(<Harness />);
    const s = slack();
    expect(chip().lastElementChild).toBe(s);
    expect(s.tagName).toBe('SPAN');
    expect(s).toHaveAttribute('aria-hidden', 'true');
    expect(s.children).toHaveLength(0);
    expect(s.textContent).toBe('');
  });

  it('临时态同样在末尾（✕ 之后）', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    const s = slack();
    expect(chip().lastElementChild).toBe(s);
    expect(s.previousElementSibling).toBe(screen.getByRole('button', { name: '恢复默认模型' }));
  });

  it('定值（类名全集，多一个少一个都不过）：w-1（4px）· min-w-0 · shrink-[10000] · -ml-2.5（−10px）', () => {
    seed([LEADER]);
    render(<Harness />);
    expectClasses(slack(), SLACK_CLASSES);
    expect(classes(slack().getAttribute('class') ?? '')).toEqual(classes(SLACK_CLASSES));
  });
});

// ═══════════ 模型名网格轨道（控制者裁定候选辛，评审跟进第五轮；下限 16px 为 Ruling 41）═══════════
// 不换行文字的最小宽度就是全文宽度：模型名直接放在按钮里时，芯片根（不写 min-w-*，下限取内容最小宽度）的下限
// 等于芯片的自然宽，一行都让不动（第四轮实测，task-11-12-evidence/task12-round4-measure.md）。
// 给模型名套一条 grid-template-columns: minmax(16px, auto) 的轨道后，模型名元素的最小宽度才是 16px、最大宽度
// 仍是全文，芯片的下限于是由各状态的固定项自动得出（未切换约 70px、临时态约 104px）。
// 下限从 40px 降到 16px（终审修复波 R2）：40px 会把模型名窄于 40px 的芯片撑宽——「未配置」90 → 94、
// 「gpt-5」85.8 → 94、「o3」68.6 → 94，所有列宽下都发生；16px 下只有极短的名字（如「o3」）还会被撑宽约 1.4px，
// 其余模型名的自然宽回到与 shrink-0 基线逐值相同（task-11-12-evidence/task12-xin16-measure.md）。
describe('SessionModelChip · 模型名网格轨道（候选辛：下限由各状态的固定项自动得出）', () => {
  const TRACK_CLASSES = 'grid grid-cols-[minmax(16px,auto)]';
  const track = (): HTMLElement => {
    const parent = screen.getByTestId('session-model-chip-name').parentElement;
    if (!(parent instanceof HTMLElement)) throw new Error('模型名外面没有包裹层');
    return parent;
  };

  it('模型名的父元素是一条网格轨道：类名全集 grid · grid-cols-[minmax(16px,auto)]（多一个少一个都不过）', () => {
    seed([LEADER]);
    render(<Harness />);
    expect(track().tagName).toBe('SPAN');
    expectClasses(track(), TRACK_CLASSES);
    expect(classes(track().getAttribute('class') ?? '')).toEqual(classes(TRACK_CLASSES));
  });

  it('轨道里只有模型名这一个子元素；不加 aria-hidden（里面是可读文字，不能从可访问树里拿掉）', () => {
    seed([LEADER]);
    render(<Harness />);
    const t = track();
    expect(t.children).toHaveLength(1);
    expect(t.firstElementChild).toBe(screen.getByTestId('session-model-chip-name'));
    expect(t.hasAttribute('aria-hidden')).toBe(false);
  });

  it('轨道是芯片主体按钮的子元素，夹在图标与下拉箭头之间', () => {
    seed([LEADER]);
    render(<Harness />);
    const t = track();
    expect(t.parentElement).toBe(chipMain());
    expect(t.previousElementSibling).toBe(chip().querySelector('svg.lucide-cpu'));
    expect(t.nextElementSibling).toBe(chip().querySelector('svg.lucide-chevron-down'));
  });

  it('临时态同样套着（没有下拉箭头时轨道是按钮的最后一个子元素）', () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    const t = track();
    expectClasses(t, TRACK_CLASSES);
    expect(t.parentElement).toBe(chipMain());
    expect(t.nextElementSibling).toBe(null);
  });
});

// ═══════════ 选择即生效 / 同步弹窗 ═══════════
describe('SessionModelChip · 单人会话：选择即生效', () => {
  it('选模型 → setModelOverride(sessionId, [member], model)；不弹窗；浮层关闭；芯片变临时态（store.members 取自返回值）', async () => {
    seed([LEADER]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    await waitFor(() => expect(chip()).toHaveAttribute('data-state', 'temp'));
    // 回包落地之后再看一次：单人会话不弹同步窗（弹窗是在主智能体切换成功之后才异步出现的）
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('同步到其他成员？')).not.toBeInTheDocument();
    expect(useSessionStore.getState().members[0]?.sessionModel).toEqual(TEMP);
    expect(useSessionStore.getState().sessions[0]?.members[0]?.sessionModel).toEqual(TEMP);
  });

  it('打开浮层时无条件后台重拉一次当前会话成员（先渲染缓存、异步对齐）；落点 =（芯片左缘，芯片底 + 4px）——锚是整块芯片', async () => {
    seed([LEADER]);
    render(<Harness />);
    expect(getSession).not.toHaveBeenCalled();
    const main = chipMain();
    const root = chip();
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const zero = { x: 0, y: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) };
      // 芯片根：高 24 的矩形（左侧有 8px 内边距，所以主体按钮的左缘比芯片左缘靠右 8px）
      if (this === root) return { ...zero, top: 40, bottom: 64, left: 120, right: 218 } as unknown as DOMRect;
      if (this === main) return { ...zero, top: 44, bottom: 60, left: 128, right: 210 } as unknown as DOMRect;
      return zero as unknown as DOMRect;
    });
    try {
      fireEvent.click(main);
      expect(getSession).toHaveBeenCalledWith(SESSION_ID);
      await screen.findByTestId('model-option-glm-4.7');
      const popover = screen.getByTestId('model-cascade-popover');
      expect(popover).toHaveAttribute('data-align', 'left');
      // 头部落点（与确认过的预览一致：.rel 包的是整块芯片）：左缘 = 芯片左缘 120，顶部 = 芯片底 64 + 4
      expect(popover.style.left).toBe('120px');
      expect(popover.style.top).toBe('68px');
    } finally {
      rectSpy.mockRestore();
    }
  });

  it('浮层里选的就是当前生效的模型 → 照常调用（与配置相同 = 清除，由主进程判定）', async () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    // 临时态：当前生效 gpt-5.2（OpenAI）→ 浮层默认展开 OpenAI、gpt-5.2 带勾
    fireEvent.click(chipMain());
    await screen.findByTestId('model-option-gpt-5.2');
    expect(screen.getByTestId('model-provider-p-oai')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('model-option-gpt-5.2').querySelector('svg.lucide-check')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('model-option-gpt-5.2'));
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
  });

  it('IPC 失败 → toast 显示主进程原话，不弹同步窗，芯片保持原态', async () => {
    setModelOverride.mockRejectedValueOnce(new Error('只读会话（委派跟踪）不支持切换模型'));
    seed([LEADER]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    expect(await screen.findByRole('status')).toHaveTextContent('切换模型失败：只读会话（委派跟踪）不支持切换模型');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(chip()).toHaveAttribute('data-state', 'follow');
  });
});

describe('SessionModelChip · 多成员会话：先切主智能体、再弹「同步到其他成员？」（方案甲）', () => {
  it('选模型 → 先以 [leader] 调用；弹窗出现，正文含「已为主智能体 Momo 切换为 gpt-5.2」；此时还没碰其余成员', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(dialog.textContent).toContain('已为主智能体 Momo 切换为 gpt-5.2');
    expect(dialog.textContent).toContain('是否同步到其余 3 个成员？');
    // 主智能体已切（芯片即时反映），其余成员还没动
    expect(chip()).toHaveAttribute('data-state', 'temp');
    expect(useSessionStore.getState().members[1]?.sessionModel).toBeNull();
  });

  it('「同步到全部」→ 以其余成员 id 调用；弹窗关闭；其余成员全部变为该模型', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    await screen.findByRole('dialog', { name: '同步到其他成员？' });
    fireEvent.click(screen.getByRole('button', { name: '同步到全部' }));
    await waitFor(() => expect(setModelOverride).toHaveBeenCalledTimes(2));
    expect(setModelOverride).toHaveBeenLastCalledWith(SESSION_ID, ['inst-2', 'inst-3', 'inst-4'], TEMP);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(useSessionStore.getState().members.map((m) => m.sessionModel)).toEqual([TEMP, TEMP, TEMP, TEMP]);
  });

  it('「仅主智能体」→ 不再调用，弹窗关闭', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    await screen.findByRole('dialog', { name: '同步到其他成员？' });
    fireEvent.click(screen.getByRole('button', { name: '仅主智能体' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().members[1]?.sessionModel).toBeNull();
  });

  it('Esc 关掉弹窗 = 仅主智能体 → 不再调用', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    await screen.findByRole('dialog', { name: '同步到其他成员？' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(setModelOverride).toHaveBeenCalledTimes(1);
  });

  it('同步弹窗里已有临时模型的成员用强调色并注明模型（Reviewer · claude-sonnet-5（临时））', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(within(dialog).getByText('Reviewer · claude-sonnet-5（临时）')).toBeInTheDocument();
    expect(within(dialog).getByText('Coder')).toBeInTheDocument();
    expect(within(dialog).queryByText('Momo · gpt-5.2（临时）')).not.toBeInTheDocument();
  });

  it('「同步到全部」失败 → toast 主进程原话、弹窗关闭、不重试', async () => {
    seed([LEADER, ...OTHERS]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    await screen.findByRole('dialog', { name: '同步到其他成员？' });
    // 主智能体那一次已成功；让「同步到全部」这一次失败
    setModelOverride.mockRejectedValueOnce(new Error('成员不在本会话中: inst-4'));
    fireEvent.click(screen.getByRole('button', { name: '同步到全部' }));
    expect(await screen.findByRole('status')).toHaveTextContent('切换模型失败：成员不在本会话中: inst-4');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(setModelOverride).toHaveBeenCalledTimes(2);
  });

  it('恰好两个成员也弹（成员数 > 1）；主智能体不在列表首位时仍以它为对象', async () => {
    seed([OTHERS[0]!, LEADER]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(dialog.textContent).toContain('是否同步到其余 1 个成员？');
    // 弹窗里写的是主智能体的名字，不是列表第一个成员（Coder）的
    expect(dialog.textContent).toContain('已为主智能体 Momo 切换为 gpt-5.2');
    expect(dialog.textContent).not.toContain('已为主智能体 Coder');
  });

  it('没有人标 isLeader → 取第一个成员为主智能体', async () => {
    seed([mkMember('inst-9', '甲', { configuredModel: CFG }), mkMember('inst-8', '乙', { configuredModel: CFG })]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-9'], TEMP);
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(dialog.textContent).toContain('已为主智能体 甲 切换为 gpt-5.2');
  });

  it('其余成员里有不可用的（插件已停用）：不列入受影响成员、不计入「其余 N 个」、不参与「同步到全部」（控制者裁定）', async () => {
    seed([LEADER, OTHERS[0]!, { ...OTHERS[1]!, unavailableReason: 'plugin_disabled' }, OTHERS[2]!]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(dialog.textContent).toContain('是否同步到其余 2 个成员？');
    expect(within(dialog).queryByText('Writer')).not.toBeInTheDocument();
    expect(within(dialog).getByText('Coder')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '同步到全部' }));
    await waitFor(() => expect(setModelOverride).toHaveBeenCalledTimes(2));
    expect(setModelOverride).toHaveBeenLastCalledWith(SESSION_ID, ['inst-2', 'inst-4'], TEMP);
  });

  it('其余成员全是不可用的 → 不弹同步窗（只切了主智能体）', async () => {
    seed([
      LEADER,
      { ...OTHERS[0]!, unavailableReason: 'plugin_disabled' },
      { ...OTHERS[1]!, unavailableReason: 'plugin_disabled' },
    ]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    await waitFor(() => expect(chip()).toHaveAttribute('data-state', 'temp'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], TEMP);
  });

  it('旧载荷缺键的 unavailableReason（undefined）= 可用，照常列入', async () => {
    const legacy = { instanceId: 'inst-5', agentName: '旧载荷成员', iconEmoji: '', lastRunning: true, isLeader: false };
    seed([LEADER, legacy]);
    render(<Harness />);
    await pickModel('gpt-5.2');
    const dialog = await screen.findByRole('dialog', { name: '同步到其他成员？' });
    expect(within(dialog).getByText('旧载荷成员')).toBeInTheDocument();
  });
});

// ═══════════ 恢复默认 ═══════════
describe('SessionModelChip · 恢复默认', () => {
  it('✕ → 以 [member] + null 调用；不开浮层、不弹同步窗；芯片回到跟随配置', async () => {
    seed([LEADER, ...OTHERS]);
    useSessionStore.setState({
      members: [{ ...LEADER, sessionModel: TEMP }, ...OTHERS],
    });
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'temp');
    fireEvent.click(screen.getByRole('button', { name: '恢复默认模型' }));
    await waitFor(() => expect(chip()).toHaveAttribute('data-state', 'follow'));
    expect(setModelOverride).toHaveBeenCalledTimes(1);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], null);
    expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('浮层里的「恢复默认（跟随配置 glm-4.7）」行：有临时时可点 → [member] + null；未切换时置灰', async () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]);
    render(<Harness />);
    fireEvent.click(chipMain());
    const reset = await screen.findByTestId('model-cascade-reset');
    expect(reset).toHaveTextContent('恢复默认（跟随配置 glm-4.7）');
    expect(reset).not.toBeDisabled();
    fireEvent.click(reset);
    expect(setModelOverride).toHaveBeenCalledWith(SESSION_ID, ['inst-1'], null);
    expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument();
  });

  it('未切换时「恢复默认」行置灰，点了不调用', async () => {
    seed([LEADER]);
    render(<Harness />);
    fireEvent.click(chipMain());
    const reset = await screen.findByTestId('model-cascade-reset');
    expect(reset).toBeDisabled();
    fireEvent.click(reset);
    expect(setModelOverride).not.toHaveBeenCalled();
  });

  it('成员没有配置模型时的恢复默认文案说明配置里没有模型', async () => {
    seed([mkMember('inst-1', 'Momo', { isLeader: true, sessionModel: TEMP })]);
    render(<Harness />);
    expect(screen.getByRole('button', { name: '恢复默认模型' })).toHaveAttribute(
      'title',
      '恢复默认（配置里没有模型）',
    );
    fireEvent.click(chipMain());
    expect(await screen.findByTestId('model-cascade-reset')).toHaveTextContent('恢复默认（配置里没有模型）');
  });
});

// ═══════════ 主智能体 / 数据来源 ═══════════
describe('SessionModelChip · 显示的是主智能体的模型', () => {
  it('成员各有模型：芯片显示主智能体的，不显示第一个成员的', () => {
    seed([
      mkMember('inst-2', 'Coder', { sessionModel: { providerId: 'p-ds', modelName: 'deepseek-chat' } }),
      LEADER,
    ]);
    render(<Harness />);
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
    expect(chip()).toHaveAttribute('data-state', 'follow');
  });

  it('切会话的窗口里（store.members 还是上一个会话的）→ 按会话列表行的成员显示，不把上一个会话的模型画出来', () => {
    const bLeader = mkMember('inst-b', '乙', { isLeader: true, configuredModel: { providerId: 'p-ds', modelName: 'deepseek-chat' } });
    useSessionStore.setState({
      sessions: [mkSession(SESSION_ID, [mkMember('inst-a', '甲', { isLeader: true })]), mkSession(OTHER_SESSION_ID, [bLeader])],
      activeSessionId: OTHER_SESSION_ID,
      // 详情成员还停在上一个会话（主智能体带临时模型），store 记着它属于上一个会话
      members: [mkMember('inst-a', '甲', { isLeader: true, sessionModel: TEMP })],
      membersSessionId: SESSION_ID,
    });
    render(<Harness />);
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('deepseek-chat');
    expect(chip()).toHaveAttribute('data-state', 'follow');
    expect(screen.queryByText('临时')).not.toBeInTheDocument();
  });

  it('两个会话含同一实例：旧会话给这个实例设了临时模型 → 切过去的一瞬，新会话的芯片不显示旧会话的「临时」', () => {
    // 同一个实例 inst-1 在两个会话里：会话一里它是临时 gpt-5.2，会话二里跟随配置
    useSessionStore.setState({
      sessions: [
        mkSession(SESSION_ID, [mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })]),
        mkSession(OTHER_SESSION_ID, [mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG })]),
      ],
      activeSessionId: OTHER_SESSION_ID,
      // 详情成员还是会话一的（同一个实例、带临时模型），且 store 记着它属于会话一
      members: [mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })],
      membersSessionId: SESSION_ID,
    });
    render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'follow');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
    expect(screen.queryByText('临时')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '恢复默认模型' })).not.toBeInTheDocument();
  });

  it('成员清单归属对上之后才读它：会话二的清单落地（membersSessionId 跟着换）→ 芯片改读 store 里这一份', () => {
    useSessionStore.setState({
      sessions: [
        mkSession(OTHER_SESSION_ID, [mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG })]),
      ],
      activeSessionId: OTHER_SESSION_ID,
      members: [mkMember('inst-9', '甲', { isLeader: true, sessionModel: TEMP })],
      membersSessionId: SESSION_ID,
    });
    const { rerender } = render(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'follow');
    // 列表行里还是旧的，store 里已是新的（会话二给 inst-1 设过临时模型）——归属对上，以 store 为准
    act(() => {
      useSessionStore.setState({
        members: [mkMember('inst-1', 'Momo', { isLeader: true, configuredModel: CFG, sessionModel: TEMP })],
        membersSessionId: OTHER_SESSION_ID,
      });
    });
    rerender(<Harness />);
    expect(chip()).toHaveAttribute('data-state', 'temp');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2');
  });

  it('会话没有任何成员 → 不渲染芯片', () => {
    seed([]);
    useSessionStore.setState({ members: [] });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });

  it('切到别的会话：芯片随之换、已打开的浮层收起', async () => {
    const bLeader = mkMember('inst-b', '乙', { isLeader: true, configuredModel: { providerId: 'p-ds', modelName: 'deepseek-chat' } });
    useSessionStore.setState({
      sessions: [mkSession(SESSION_ID, [LEADER]), mkSession(OTHER_SESSION_ID, [bLeader])],
      activeSessionId: SESSION_ID,
      members: [LEADER],
      membersSessionId: SESSION_ID,
    });
    render(<Harness />);
    fireEvent.click(chipMain());
    await screen.findByTestId('model-option-glm-4.7');
    act(() => {
      useSessionStore.setState({ activeSessionId: OTHER_SESSION_ID, members: [bLeader], membersSessionId: OTHER_SESSION_ID });
    });
    expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument();
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('deepseek-chat');
  });

  it('全局新建会话发起器打开时收起模型浮层（避免双浮层叠放，同对象胶囊 I-2）', async () => {
    seed([LEADER]);
    render(<Harness />);
    fireEvent.click(chipMain());
    await screen.findByTestId('model-option-glm-4.7');
    act(() => {
      useUiStore.getState().openSessionLauncher({ anchorRect: null });
    });
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
  });

  it('发起器打开、模型浮层随之收起时：焦点留在发起器的搜索框，不被浮层关闭时的「还给触发件」抢回芯片', async () => {
    seed([LEADER]);
    render(<ChipWithLauncher />);
    // 真实鼠标点按钮的顺序：按钮先拿到焦点、click 再打开——浮层记下的「触发件」才是芯片按钮
    chipMain().focus();
    fireEvent.click(chipMain());
    await screen.findByTestId('model-option-glm-4.7');
    // ⌘N 的入口：MainLayout 调 openSessionLauncher，发起器在 effect 里聚焦搜索框，芯片随后才收起浮层
    act(() => {
      useUiStore.getState().openSessionLauncher({ anchorRect: null });
    });
    await waitFor(() => expect(screen.queryByTestId('model-cascade-popover')).not.toBeInTheDocument());
    const search = screen.getByRole('textbox', { name: '搜索智能体、团队或最近使用的组合' });
    // 发起器确实聚焦了搜索框（否则下面的断言是空转）
    expect(screen.getByTestId('session-launcher')).toBeInTheDocument();
    expect(document.activeElement).toBe(search);
    expect(document.activeElement).not.toBe(chipMain());
  });
});

describe('SessionModelChip · 组件自身的闸（渲染位置的闸在 MiddlePanel）', () => {
  it('本地任务执行会话（有主智能体、非只读）→ 渲染芯片（显示主智能体的配置模型）', () => {
    seed([LEADER], { kind: 'task_execution', sessionType: null });
    render(<Harness />);
    expect(screen.getByTestId('session-model-chip')).toBeInTheDocument();
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('glm-4.7');
  });

  it('任务执行会话但没有任何成员 → null（没有可切换的对象）', () => {
    seed([], { kind: 'task_execution', sessionType: null, readOnly: true, delegationRole: 'out' });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });

  it('只读（委派跟踪）会话 → null', () => {
    seed([LEADER], { readOnly: true, delegationRole: 'out' });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });
});

// ── 远端绑定会话的只读芯片（远端会话 · 步 1 任务 11，设计 §9 第 3 项）──────────
// 文案取 remote.agents 里 isLeader 那位的 modelName；无按钮无下拉箭头（不可切换）；
// agents 为空或主智能体 modelName 为 null → 不渲染。渲染在既有 readOnly / leader
// 早退之前——远端会话 members 是本地镜像（通常为空），leaderOf 落空。
describe('SessionModelChip · 远端绑定会话的只读芯片（任务 11，设计 §9 第 3 项）', () => {
  type RemoteAgent = { slug: string; name: string; isLeader: boolean; modelName: string | null };

  function makeRemoteSession(agents: RemoteAgent[]): SessionSummary {
    return mkSession('sess-remote', [], {
      kind: 'task_execution',
      delegationRole: 'out',
      readOnly: false,
      taskId: 'T-9',
      remote: {
        origin: 'delegation',
        groupId: 'g-1',
        nodeId: 'node-abcd1234',
        nodeName: '办公机',
        workspaceName: '投标项目部',
        state: 'live',
        agents,
      },
    });
  }

  it('渲染只读芯片：文案 = 对端主智能体的 modelName，无 session-model-chip-main 按钮、无下拉箭头', () => {
    useSessionStore.setState({
      sessions: [
        makeRemoteSession([
          { slug: 'pm-agent', name: '项目经理', isLeader: false, modelName: 'glm-4.7' },
          { slug: 'lead-agent', name: '主理人', isLeader: true, modelName: 'gpt-5.2' },
        ]),
      ],
      activeSessionId: 'sess-remote',
    });
    render(<Harness />);
    expect(chip()).toHaveTextContent('gpt-5.2');
    expect(screen.getByTestId('session-model-chip-name')).toHaveTextContent('gpt-5.2');
    // 只读：无主体按钮（下拉箭头只存在于主体按钮内）、无临时标记与 ✕
    expect(screen.queryByTestId('session-model-chip-main')).not.toBeInTheDocument();
    expect(chip().querySelectorAll('button')).toHaveLength(0);
    expect(screen.queryByLabelText('恢复默认模型')).not.toBeInTheDocument();
    // 定值：高 24 / max-w 220 / 圆角 6 / border-subtle / bg-surface-2（与本地芯片同源）
    expect(chip().className).toContain('h-6');
    expect(chip().className).toContain('max-w-[220px]');
    expect(chip().className).toContain('rounded-md');
    expect(chip().className).toContain('border-subtle');
    expect(chip().className).toContain('bg-surface-2');
  });

  it('agents 为空 → 不渲染', () => {
    useSessionStore.setState({
      sessions: [makeRemoteSession([])],
      activeSessionId: 'sess-remote',
    });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });

  it('主智能体 modelName 为 null → 不渲染', () => {
    useSessionStore.setState({
      sessions: [
        makeRemoteSession([{ slug: 'lead-agent', name: '主理人', isLeader: true, modelName: null }]),
      ],
      activeSessionId: 'sess-remote',
    });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });

  it('主智能体 modelName 是空串 → 同样不渲染（空串按「没有」，任务 10 评审口径；评审小项 ⑧）', () => {
    useSessionStore.setState({
      sessions: [
        makeRemoteSession([{ slug: 'lead-agent', name: '主理人', isLeader: true, modelName: '' }]),
      ],
      activeSessionId: 'sess-remote',
    });
    render(<Harness />);
    expect(screen.queryByTestId('session-model-chip')).not.toBeInTheDocument();
  });
});
