// renderer/src/components/im/HumanRequestPanel.test.tsx
//
// 会话请求面板行为锁（Task 22，预览合同 .omo/previews/2026-11-13-task-lifecycle-session.html §1）：
//   1. 空态不渲染（无 pending → 面板整体不出现）
//   2. 四种 kind 卡渲染 + 答复流（tool_gate 三钮 / question 选项+补充 / manual_action
//      步骤+已完成|做不到 / acceptance 验收通过|打回返工）
//   3. acceptance 走 task.accept / task.reject，不走 human.answer（T16 契约）；
//      打回理由必填（空禁用）
//   4. 超时预警态（deadline < 5min）：「剩余 N 分钟」pill
//   5. 多卡堆叠：折叠头「等待中 N 项」+ 首卡展开 + 折叠行点击换卡
//   6. onChanged / runChanged 推送 → store 重拉 → 面板随真值更新
//
// mock 收窄在 IPC 边界（InFlightPanel 同款：换 window.api，经真实 ipc Proxy）；
// store 用真实 human.store（订阅/重拉链路保真）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { HumanRequestRow, TaskRow } from '../../ipc/types';
import { HumanRequestPanel } from './HumanRequestPanel';
import { useHumanStore } from '../../stores/human.store';
import { useTaskStore } from '../../stores/task.store';

const listMock = vi.fn();
const answerMock = vi.fn();
const attentionMock = vi.fn();
const humanOnChangedMock = vi.fn().mockReturnValue(() => {});
const acceptMock = vi.fn();
const rejectMock = vi.fn();
const continueMock = vi.fn();
const runChangedMock = vi.fn().mockReturnValue(() => {});

const mockApi = {
  human: {
    list: listMock,
    answer: answerMock,
    attention: attentionMock,
    onChanged: humanOnChangedMock,
  },
  task: {
    accept: acceptMock,
    reject: rejectMock,
    continue: continueMock,
    onTaskRunChanged: runChangedMock,
  },
};
(globalThis as unknown as { window: { api: typeof mockApi } }).window.api = mockApi;

/** 构造真实形状 HumanRequestRow（默认 2 分钟前创建、无 deadline） */
function makeRow(overrides: Partial<HumanRequestRow> = {}): HumanRequestRow {
  const now = Date.now();
  return {
    id: 'req-1',
    taskId: null,
    runId: null,
    sessionId: 'sess-1',
    delegationId: null,
    originNodeId: null,
    remoteId: null,
    kind: 'question',
    status: 'pending',
    title: '兼容性确认',
    prompt: '旧版 token 是否继续兼容？',
    payloadJson: null,
    optionsJson: null,
    assigneeNodeId: null,
    authorityJson: null,
    deadlineAt: null,
    timeoutPolicy: 'keep_waiting',
    lastRemindedAt: null,
    answerJson: null,
    answeredByNodeId: null,
    answeredAt: null,
    createdAt: now - 2 * 60_000,
    updatedAt: now - 2 * 60_000,
    canDecide: true,
    ...overrides,
  };
}

const TOOL_GATE_JSON = JSON.stringify({
  toolGate: {
    toolName: 'bash',
    command: 'psql -f migrations/0042_add_retry.sql',
    dirs: ['db/migrations', 'db/seeds'],
  },
});
const QUESTION_OPTS_JSON = JSON.stringify([
  { id: 'keep', label: '继续兼容旧 token', description: '保留 30 天过渡期' },
  { id: 'switch', label: '不兼容，直接切换' },
]);
const MANUAL_STEPS_JSON = JSON.stringify({
  manualAction: { steps: [{ id: 's1', label: '确认镜像已推送' }, { id: 's2', label: '执行滚动重启' }] },
});
const ACCEPTANCE_JSON = JSON.stringify({
  acceptance: {
    runNo: 2,
    summary: '回调重试改为幂等键 + 指数退避',
    files: ['src/payment/retry.ts', 'migrations/0042_add_retry.sql'],
    artifacts: [{ label: '测试结果', value: '12 项通过 · 0 失败' }],
  },
});

/** 挂载并冲刷首轮 loadPending promise */
async function mountPanel(
  sessionId = 'sess-1',
  props: { onAcceptanceFullscreenChange?: (v: boolean) => void } = {},
): Promise<void> {
  render(<HumanRequestPanel sessionId={sessionId} {...props} />);
  await act(async () => {});
}

/** 冲刷事件合并窗口（store REFETCH_COALESCE_MS=100ms）+ 重拉 promise */
async function flushRefresh(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  useHumanStore.getState().__resetForTest();
  useTaskStore.getState().reset();
  listMock.mockReset().mockResolvedValue([]);
  answerMock.mockReset().mockResolvedValue({ disposition: 'answered' });
  attentionMock.mockReset().mockResolvedValue({});
  humanOnChangedMock.mockClear();
  acceptMock.mockReset().mockResolvedValue({});
  rejectMock.mockReset().mockResolvedValue({});
  continueMock.mockReset().mockResolvedValue({});
  runChangedMock.mockClear();
});

afterEach(() => {
  useHumanStore.getState().__resetForTest();
  useTaskStore.getState().reset();
  vi.useRealTimers();
});

describe('HumanRequestPanel — 空态与挂载', () => {
  it('无 pending → 面板不渲染（height 0）', async () => {
    listMock.mockResolvedValue([]);
    const { container } = render(<HumanRequestPanel sessionId="sess-1" />);
    await act(async () => {});
    expect(container.querySelector('[data-testid="human-request-panel"]')).toBeNull();
    expect(container.textContent).toBe('');
  });

  it('挂载即拉取当前会话 pending（human.list 默认 pending 面）', async () => {
    listMock.mockResolvedValue([]);
    await mountPanel();
    expect(listMock).toHaveBeenCalledWith({ sessionId: 'sess-1' });
  });
});

describe('HumanRequestPanel — tool_gate 卡', () => {
  const row = (): HumanRequestRow =>
    makeRow({
      id: 'req-gate',
      kind: 'tool_gate',
      title: '写授权：psql -f migrations/0042_add_retry.sql',
      payloadJson: TOOL_GATE_JSON,
      timeoutPolicy: 'deny_and_wrap',
    });

  it('渲染命令块 / 目录 chips / 三钮，答后卡片随真值消失', async () => {
    listMock.mockResolvedValue([row()]);
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    expect(screen.getByText('$ psql -f migrations/0042_add_retry.sql')).toBeInTheDocument();
    expect(screen.getByText('db/migrations')).toBeInTheDocument();
    expect(screen.getByText('db/seeds')).toBeInTheDocument();
    expect(screen.getByText('bash 工具请求写入 2 个目录。')).toBeInTheDocument();

    // 允许本次 → decision:approve（无 scope 注记）
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '允许本次' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-gate', { decision: 'approve' }, undefined);
    // 答后立即重拉（store.answer → loadPending），卡片消失
    expect(screen.queryByRole('button', { name: '允许本次' })).not.toBeInTheDocument();
  });

  it('db-pro 路径脚本 gate（payload 无 script 全文）→ 渲染连接、元数据与 SQL 头部', async () => {
    const payload = JSON.stringify({
      db: {
        kind: 'script',
        connection: 'erp_dev',
        sql: [
          '-- 脚本文件：scripts/a.sql（3.2 MB · sha256 1a2b3c4d5e6f）',
          '-- 语句：2 · session×1 · insert×1',
          "SET @__script_no = 'S1';",
          'SELECT 1;',
        ].join('\n'),
        opClass: 'script',
        scriptPath: '/abs/ws/scripts/a.sql',
        workspaceDir: '/abs/ws',
        scriptFilePath: 'scripts/a.sql',
        scriptHash: 'a'.repeat(64),
        scriptSize: 1234,
        onError: 'abort',
        summary: {},
        scriptNo: 'S1',
      },
    });
    listMock.mockResolvedValue([
      makeRow({
        id: 'req-db-path',
        kind: 'tool_gate',
        title: '脚本执行：a.sql · erp_dev · 2 语句',
        payloadJson: payload,
      }),
    ]);
    await mountPanel();

    expect(screen.getByText(/script 写请求 · 连接 erp_dev/)).toBeInTheDocument();
    expect(screen.getByText(/-- 脚本文件：scripts\/a\.sql/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许本次' })).toBeInTheDocument();
  });

  it('允许本会话 → approve + text=scope:session 注记（答后重拉卡片消失）', async () => {
    const r = row();
    listMock.mockResolvedValueOnce([r]).mockResolvedValue([]);
    await mountPanel();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '允许本会话' }));
    });
    // scope 约定（plan T22 brief）：decision 恒 approve，会话级用 text 注记
    expect(answerMock).toHaveBeenCalledWith(
      'req-gate',
      { decision: 'approve', text: 'scope:session' },
      undefined,
    );
    expect(screen.queryByRole('button', { name: '允许本会话' })).not.toBeInTheDocument();
  });

  it('拒绝 → deny', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-gate', { decision: 'deny' }, undefined);
  });
});

describe('HumanRequestPanel — question 卡', () => {
  const submitBtn = (): HTMLElement => screen.getByRole('button', { name: '提交' });

  it('有选项默认一个都不选（不再替用户选首项）、提交禁用', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-q', kind: 'question', optionsJson: QUESTION_OPTS_JSON }),
    ]);
    await mountPanel();

    expect(screen.getByText('旧版 token 是否继续兼容？')).toBeInTheDocument();
    expect(screen.getByText('继续兼容旧 token')).toBeInTheDocument();
    expect(screen.getByText('保留 30 天过渡期')).toBeInTheDocument();
    // 默认无选中（aria-pressed 全 false）+ 提示行
    const keep = screen.getByRole('button', { name: /继续兼容旧 token/ });
    const sw = screen.getByRole('button', { name: /不兼容，直接切换/ });
    expect(keep).toHaveAttribute('aria-pressed', 'false');
    expect(sw).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('不选也可以——直接在下面写下你的答复')).toBeInTheDocument();
    expect(submitBtn()).toBeDisabled();
  });

  it('点选一项 → 提交带 selected；再点同一项 → 取消、回到禁用', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-q', kind: 'question', optionsJson: QUESTION_OPTS_JSON }),
    ]);
    await mountPanel();

    fireEvent.click(screen.getByText('不兼容，直接切换'));
    expect(submitBtn()).toBeEnabled();
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(answerMock).toHaveBeenCalledWith('req-q', { selected: ['switch'] }, undefined);

    answerMock.mockClear();
    fireEvent.click(screen.getByText('不兼容，直接切换'));
    expect(submitBtn()).toBeDisabled();
    expect(answerMock).not.toHaveBeenCalled();
  });

  it('已选后点「取消选择」→ 清空全部选择并回到禁用', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-q', kind: 'question', optionsJson: QUESTION_OPTS_JSON }),
    ]);
    await mountPanel();

    fireEvent.click(screen.getByText('继续兼容旧 token'));
    expect(screen.getByText(/已选 1 项/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消选择' }));

    expect(screen.getByText('不选也可以——直接在下面写下你的答复')).toBeInTheDocument();
    expect(submitBtn()).toBeDisabled();
  });

  it('有选项但只写文本 → 只带 text（用户自己的想法，不套选项）', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-q', kind: 'question', optionsJson: QUESTION_OPTS_JSON }),
    ]);
    await mountPanel();

    fireEvent.change(screen.getByLabelText('回答'), {
      target: { value: '三个服务都是我们自己的，直接切' },
    });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(answerMock).toHaveBeenCalledWith(
      'req-q',
      { text: '三个服务都是我们自己的，直接切' },
      undefined,
    );
  });

  it('多选（payloadJson.question.multiSelect）→ 勾两项 → selected 两项；清除全部回到禁用', async () => {
    listMock.mockResolvedValue([
      makeRow({
        id: 'req-multi',
        kind: 'question',
        optionsJson: QUESTION_OPTS_JSON,
        payloadJson: JSON.stringify({ question: { multiSelect: true } }),
      }),
    ]);
    await mountPanel();

    fireEvent.click(screen.getByText('继续兼容旧 token'));
    fireEvent.click(screen.getByText('不兼容，直接切换'));
    expect(screen.getByText(/已选 2 项/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(answerMock).toHaveBeenCalledWith('req-multi', { selected: ['keep', 'switch'] }, undefined);

    fireEvent.click(screen.getByRole('button', { name: '清除全部' }));
    expect(submitBtn()).toBeDisabled();
  });

  it('无选项 → 文本必填；填写后只带 text', async () => {
    listMock.mockResolvedValue([makeRow({ id: 'req-free', kind: 'question' })]);
    await mountPanel();

    expect(submitBtn()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('回答'), {
      target: { value: '直接切换，不用等产品' },
    });
    await act(async () => {
      fireEvent.click(submitBtn());
    });
    expect(answerMock).toHaveBeenCalledWith('req-free', { text: '直接切换，不用等产品' }, undefined);
  });
});

// ── P2 队长代问关联面（spec 2026-11-22-dispatch-scheduling §5.3）──────────────

describe('HumanRequestPanel — 队长代问卡（任务 chip + contextNote 引用块）', () => {
  const CHAIN_NOTE = JSON.stringify({ contextNote: '队长加注：请结合下季度迁移计划答复' });

  /** task store 种子行（MentionInput.test.tsx makeTask 同形） */
  function makeTaskRow(overrides: Partial<TaskRow> & { id: string }): TaskRow {
    return {
      workspaceId: 'ws-1',
      title: '任务',
      description: '',
      status: 'in_progress',
      sourceSessionId: null,
      sourceMessageId: null,
      creatorUserId: 'owner',
      executionSessionId: null,
      assigneeAgentId: null,
      targetTeamId: null,
      targetSessionId: null,
      recurrenceParentId: null,
      priority: 0,
      scheduledAt: null,
      recurrenceRule: null,
      deadlineAt: null,
      queuePosition: null,
      runtimeInstanceId: null,
      estimatedTokens: null,
      actualTokens: null,
      toolCallsUsed: 0,
      errorMessage: null,
      sourceNodeId: null,
      createdAt: 0,
      updatedAt: 0,
      startedAt: null,
      completedAt: null,
      currentRunId: null,
      submittedAt: null,
      acceptedAt: null,
      delegationRole: null,
      autoAccept: false,
      groupId: null,
      pinnedAt: null,
      archivedAt: null,
      routing: { mode: 'local' }, delegationId: null, origin: 'dispatch', parentTaskId: null,
      recurrenceChainRoot: null,
      ...overrides,
    };
  }

  it('taskId + contextNote 在场 → prompt 上方渲染任务 chip（store 查标题）+ 队长加注引用块', async () => {
    useTaskStore.setState({ tasks: [makeTaskRow({ id: 'T-301', title: '实现登录模块' })] });
    listMock.mockResolvedValue([
      makeRow({
        id: 'req-relate',
        kind: 'question',
        taskId: 'T-301',
        prompt: '子 agent 问：旧版 token 是否继续兼容？',
        payloadJson: CHAIN_NOTE,
      }),
    ]);
    await mountPanel();

    // 任务 chip：task store 查到标题（点击跳任务入口后补——本任务至少显示 chip）
    const chip = screen.getByTestId('human-related-chip-req-relate');
    expect(chip).toHaveTextContent('关联任务 · 实现登录模块');
    // chip 在 prompt 上方（DOM 序先于问题正文）
    const prompt = screen.getByText('子 agent 问：旧版 token 是否继续兼容？');
    expect(chip.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 队长加注引用块
    expect(screen.getByTestId('human-related-note-req-relate')).toHaveTextContent(
      '队长加注：请结合下季度迁移计划答复',
    );
  });

  it('store 无该任务（未加载/截断）→ chip 降级显示裸任务 ID；无 contextNote → 不渲染引用块', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-bare', kind: 'question', taskId: 'T-404', payloadJson: null }),
    ]);
    await mountPanel();

    expect(screen.getByTestId('human-related-chip-req-bare')).toHaveTextContent(
      '关联任务 · T-404',
    );
    expect(screen.queryByTestId('human-related-note-req-bare')).not.toBeInTheDocument();
  });
});

describe('HumanRequestPanel — manual_action 卡', () => {
  const row = (): HumanRequestRow =>
    makeRow({
      id: 'req-m',
      kind: 'manual_action',
      prompt: '请在跳板机执行滚动重启，我没有生产环境权限。',
      payloadJson: MANUAL_STEPS_JSON,
      timeoutPolicy: 'escalate',
    });

  it('步骤 checklist 本地勾选 + 已完成 → answer {completed:true}', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    expect(screen.getByText('请在跳板机执行滚动重启，我没有生产环境权限。')).toBeInTheDocument();
    expect(screen.getByText('确认镜像已推送')).toBeInTheDocument();
    // 本地勾选第一步骤（不进答复载荷，纯跟踪态）
    fireEvent.click(screen.getByText('确认镜像已推送'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '已完成，继续' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-m', { completed: true }, undefined);
  });

  it('Q3：结果文本域默认展开；做不到 → answer {completed:false} 且结果文本随答复透传', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    // 结果文本域默认在场（Q3 主输入位——不再有「说明情况」开关按钮）
    const resultBox = screen.getByLabelText('执行结果 / 情况说明');
    expect(screen.queryByRole('button', { name: '说明情况' })).not.toBeInTheDocument();
    fireEvent.change(resultBox, { target: { value: '生产权限没批下来' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '我做不到 / 转交' }));
    });
    expect(answerMock).toHaveBeenCalledWith(
      'req-m',
      { completed: false, text: '生产权限没批下来' },
      undefined,
    );
  });

  it('Q1：卡体吸底结构——动作行独立于滚动内容区（提交行恒可见）', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();
    // 内容区滚动 + 动作区常驻（CardBody 骨架两区块）
    const card = screen.getByTestId('human-card-req-m');
    const scroller = card.querySelector('.overflow-y-auto');
    const actionBar = card.querySelector('.border-t');
    expect(scroller).not.toBeNull();
    expect(actionBar).not.toBeNull();
    // 动作区含主按钮（已完成，继续）
    expect(actionBar?.textContent).toContain('已完成，继续');
  });
});

describe('HumanRequestPanel — acceptance 卡（三动作裁决）', () => {
  const row = (over: Partial<HumanRequestRow> = {}): HumanRequestRow =>
    makeRow({
      id: 'req-acc',
      taskId: 'T-0100',
      kind: 'acceptance',
      title: '第 1 轮交付',
      payloadJson: ACCEPTANCE_JSON,
      ...over,
    });

  it('卡头显示轮次（提交验收 · 第 1 轮交付），跨节点不再靠任务号区分', async () => {
    listMock.mockResolvedValue([row()]);
    await mountPanel();
    expect(screen.getByText(/提交验收 · 第 1 轮交付/)).toBeInTheDocument();
  });

  it('交付说明走 Markdown：字面量 ** 不再出现；文件/产物分段呈现', async () => {
    listMock.mockResolvedValue([
      row({ payloadJson: ACCEPTANCE_JSON.replace('回调重试改为幂等键 + 指数退避', '**幂等键** + 指数退避') }),
    ]);
    await mountPanel();
    expect(screen.queryByText(/\*\*幂等键\*\*/)).not.toBeInTheDocument();
    expect(screen.getByText('幂等键')).toBeInTheDocument();
    expect(screen.getByText('src/payment/retry.ts')).toBeInTheDocument();
    expect(screen.getByText('测试结果：12 项通过 · 0 失败')).toBeInTheDocument();
  });

  it('继续：展开必填要求，空禁用；填后调 task.continue', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    const confirm = screen.getByRole('button', { name: '发送要求并继续' });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText('下一步要求'), { target: { value: '按主题一写正文' } });
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(continueMock).toHaveBeenCalledWith('T-0100', '按主题一写正文');
  });

  it('完成：二次确认后才调 task.accept', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(acceptMock).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确认完成' }));
    });
    expect(acceptMock).toHaveBeenCalledWith('T-0100');
  });

  it('驳回：展开理由必填；填后调 task.reject 且不触 human.answer', async () => {
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel();

    fireEvent.click(screen.getByRole('button', { name: '驳回' }));
    const confirm = screen.getByRole('button', { name: '确认驳回' });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText('驳回理由'), { target: { value: '边界场景缺失' } });
    await act(async () => {
      fireEvent.click(confirm);
    });
    expect(rejectMock).toHaveBeenCalledWith('T-0100', '边界场景缺失');
    expect(answerMock).not.toHaveBeenCalled();
  });

  it('执行方（canDecide=false）→ 只读卡：等待发起方裁决、零按钮零输入', async () => {
    listMock.mockResolvedValue([row({ canDecide: false, originNodeId: 'node-a' })]);
    await mountPanel();

    expect(screen.getByText(/等待发起方裁决/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '继续' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '完成' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('驳回理由')).not.toBeInTheDocument();
  });

  it('长交付：交付内容独立滚动、动作行在滚动区之外（方案 B 吸底）', async () => {
    listMock.mockResolvedValue([row({ payloadJson: ACCEPTANCE_JSON })]);
    await mountPanel();

    const scroll = screen.getByTestId('acceptance-scroll');
    expect(scroll.className).toContain('overflow-y-auto');
    const continueBtn = screen.getByRole('button', { name: '继续' });
    expect(scroll.contains(continueBtn)).toBe(false);
    expect(screen.getByTestId('acceptance-footer').contains(continueBtn)).toBe(true);
  });

  it('满屏态：交付说明不再折叠（无「展开全文」/无行数截断）', async () => {
    const longPayload = JSON.stringify({
      acceptance: { runNo: 1, summary: '长交付说明'.repeat(220), files: [], artifacts: [] },
    });
    listMock.mockResolvedValue([row({ payloadJson: longPayload })]);
    await mountPanel('sess-1');
    expect(screen.getByRole('button', { name: '展开全文' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '满屏查看' }));
    expect(screen.queryByRole('button', { name: '展开全文' })).not.toBeInTheDocument();
  });

  it('满屏按钮：点开 → 回调 true + 变「还原」；Esc 退出回调 false', async () => {
    const spy = vi.fn();
    listMock.mockResolvedValue([row()]);
    await mountPanel('sess-1', { onAcceptanceFullscreenChange: spy });

    fireEvent.click(screen.getByRole('button', { name: '满屏查看' }));
    expect(spy).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: '还原' })).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(spy).toHaveBeenLastCalledWith(false);
    expect(screen.getByRole('button', { name: '满屏查看' })).toBeInTheDocument();
  });

  it('满屏态下完成裁决 → 满屏自动复位（防留空面板）', async () => {
    const spy = vi.fn();
    listMock.mockResolvedValueOnce([row()]).mockResolvedValue([]);
    await mountPanel('sess-1', { onAcceptanceFullscreenChange: spy });

    fireEvent.click(screen.getByRole('button', { name: '满屏查看' }));
    expect(spy).toHaveBeenLastCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确认完成' }));
    });
    expect(spy).toHaveBeenLastCalledWith(false);
  });

  it('镜像行 remote.truncated → 交付内容截断警示', async () => {
    const payload = { ...(JSON.parse(ACCEPTANCE_JSON) as Record<string, unknown>), remote: { truncated: true } };
    listMock.mockResolvedValue([
      row({ id: 'req-trunc', originNodeId: 'node-b', payloadJson: JSON.stringify(payload) }),
    ]);
    await mountPanel();

    expect(screen.getByText(/交付内容经旧版通道截断/)).toBeInTheDocument();
  });
});

describe('HumanRequestPanel — 超时预警态', () => {
  it('deadline 剩余 < 5 分钟 → 「剩余 N 分钟」pill + 超时策略行', async () => {
    listMock.mockResolvedValue([
      makeRow({
        id: 'req-warn',
        kind: 'tool_gate',
        payloadJson: TOOL_GATE_JSON,
        timeoutPolicy: 'deny_and_wrap',
        deadlineAt: Date.now() + 2 * 60_000,
      }),
    ]);
    await mountPanel();

    expect(screen.getByText('剩余 2 分钟')).toBeInTheDocument();
    expect(
      screen.getByText('超时策略：工具门到期默认「拒绝并让 agent 收尾」，不算 failed。'),
    ).toBeInTheDocument();
    // 未决态描述行不出现（预警态互换）
    expect(screen.queryByText('bash 工具请求写入 2 个目录。')).not.toBeInTheDocument();
  });

  it('deadline 远（≥5 分钟）→ 常规「等待 N 分钟」meta，无剩余 pill', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-calm', kind: 'question', deadlineAt: Date.now() + 20 * 60_000 }),
    ]);
    await mountPanel();
    expect(screen.queryByText(/剩余 \d+ 分钟/)).not.toBeInTheDocument();
    expect(screen.getByText('提问 · 等待 2 分钟')).toBeInTheDocument();
  });
});

describe('HumanRequestPanel — 多卡堆叠态', () => {
  const gateRow = makeRow({
    id: 'req-a',
    kind: 'tool_gate',
    payloadJson: TOOL_GATE_JSON,
    deadlineAt: Date.now() + 60_000,
  });
  const questionRow = makeRow({
    id: 'req-b',
    kind: 'question',
    title: '登录回归 · 兼容性确认',
    optionsJson: QUESTION_OPTS_JSON,
    createdAt: Date.now() - 8 * 60_000,
  });

  it('两卡 → 折叠头「等待中 2 项」+ 首卡展开 + 次卡折叠行；点击折叠行换卡', async () => {
    listMock.mockResolvedValue([gateRow, questionRow]);
    await mountPanel();

    expect(screen.getByTestId('human-stack-head').textContent).toContain('等待中 2 项');
    expect(screen.getByTestId('human-stack-head').textContent).toContain('最早 1 分钟后超时预警');
    // 首卡（tool_gate）展开，次卡（question）为折叠行
    expect(screen.getByTestId('human-card-req-a')).toBeInTheDocument();
    expect(screen.getByTestId('human-collapsed-req-b')).toBeInTheDocument();
    expect(screen.getByTestId('human-collapsed-req-b').textContent).toContain('登录回归 · 兼容性确认');

    await act(async () => {
      fireEvent.click(screen.getByTestId('human-collapsed-req-b'));
    });
    expect(screen.getByTestId('human-card-req-b')).toBeInTheDocument();
    expect(screen.getByTestId('human-collapsed-req-a')).toBeInTheDocument();
  });

  it('单卡 → 无折叠头', async () => {
    listMock.mockResolvedValue([questionRow]);
    await mountPanel();
    expect(screen.queryByTestId('human-stack-head')).toBeNull();
  });

  it('同 kind 换卡状态隔离：两张 question 切换不串选中/草稿（KindCard key 锁）', async () => {
    const rowA = makeRow({
      id: 'req-qa',
      kind: 'question',
      optionsJson: JSON.stringify([
        { id: 'opt-a1', label: 'A 选项一' },
        { id: 'opt-a2', label: 'A 选项二' },
      ]),
    });
    const rowB = makeRow({
      id: 'req-qb',
      kind: 'question',
      prompt: 'B 的问题正文',
      optionsJson: JSON.stringify([{ id: 'opt-b1', label: 'B 选项一' }]),
    });
    listMock.mockResolvedValue([rowA, rowB]);
    await mountPanel();

    // A 展开（首卡）：选 A 的第二项 + 草稿
    fireEvent.click(screen.getByText('A 选项二'));
    fireEvent.change(screen.getByLabelText('回答'), {
      target: { value: 'A 的草稿' },
    });

    // 切到 B（同 kind 折叠行换卡——缺 key 时 QuestionBody 实例复用、状态串卡）
    await act(async () => {
      fireEvent.click(screen.getByTestId('human-collapsed-req-qb'));
    });

    // B 全新实例：草稿为空、一个都没选、A 的选项不在场
    expect(screen.getByLabelText('回答')).toHaveValue('');
    expect(screen.getByRole('button', { name: /B 选项一/ })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('A 选项二')).not.toBeInTheDocument();

    // 显式选 B 的选项后提交 → 载荷只含 B 自己的选项 id（缺 key 时会串成 opt-a2）
    fireEvent.click(screen.getByText('B 选项一'));
    fireEvent.change(screen.getByLabelText('回答'), {
      target: { value: 'B 的说明' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-qb', { selected: ['opt-b1'], text: 'B 的说明' }, undefined);
    expect(answerMock).not.toHaveBeenCalledWith(expect.stringContaining('req-q'), expect.objectContaining({ selected: ['opt-a2'] }), undefined);
  });
});

describe('HumanRequestPanel — 推送刷新', () => {
  it('human.onChanged(answered) → 合并重拉 → 卡片随真值消失', async () => {
    const r = makeRow({ id: 'req-push', kind: 'question' });
    listMock.mockResolvedValueOnce([r]).mockResolvedValue([]);
    await mountPanel();
    expect(screen.getByText('旧版 token 是否继续兼容？')).toBeInTheDocument();

    const onChanged = humanOnChangedMock.mock.calls[0]![0];
    await act(async () => {
      onChanged({ sessionId: 'sess-1', requestId: 'req-push', kind: 'answered' });
    });
    await flushRefresh();

    expect(screen.queryByText('旧版 token 是否继续兼容？')).not.toBeInTheDocument();
  });

  it('task.onTaskRunChanged → 兜底重拉（T16 carry：supersede/cancel 无 human:changed）', async () => {
    const r = makeRow({ id: 'req-run', kind: 'question' });
    listMock.mockResolvedValueOnce([r]).mockResolvedValue([]);
    await mountPanel();

    const onRunChanged = runChangedMock.mock.calls[0]![0];
    await act(async () => {
      onRunChanged({ taskId: 'T-1', runId: 'run-1', status: 'cancelled' });
    });
    await flushRefresh();

    expect(screen.queryByText('旧版 token 是否继续兼容？')).not.toBeInTheDocument();
  });
});

// ── P2 S6 镜像行（CONTRACT 2026-11-14-tracking #1–#5/#12）──────────────────

describe('HumanRequestPanel — S6 镜像行（远端来源 / 代答提示 / peer 中性卡）', () => {
  const mirrorRow = (overrides: Partial<HumanRequestRow> = {}): HumanRequestRow =>
    makeRow({
      id: 'req-mir',
      taskId: 'T-101',
      delegationId: 'dl-9',
      originNodeId: 'node-b',
      originNodeName: '研发工作站',
      remoteId: 'iv-9',
      kind: 'question',
      optionsJson: QUESTION_OPTS_JSON,
      ...overrides,
    });

  it('远端来源徽标「来自 研发工作站」+ 代答提示行「代答后 … 原地继续」（CONTRACT #1–#3）', async () => {
    listMock.mockResolvedValue([mirrorRow()]);
    await mountPanel();

    expect(screen.getByText('来自 研发工作站')).toBeInTheDocument();
    expect(screen.getByText('代答后 研发工作站 原地继续')).toBeInTheDocument();
    // 代答仍走 human.answer 通道（主进程路由 hub task.answer）
    fireEvent.click(screen.getByText('继续兼容旧 token'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-mir', { selected: ['keep'] }, undefined);
  });

  it('节点名缺席 → 文案降级「远端节点」（presence 快照无此节点）', async () => {
    listMock.mockResolvedValue([mirrorRow({ originNodeName: null })]);
    await mountPanel();

    expect(screen.getByText('来自 远端节点')).toBeInTheDocument();
    expect(screen.getByText('代答后 远端节点 原地继续')).toBeInTheDocument();
  });

  // ── S9（A4，S6 Important-1 清偿）：工作站段（payload remote.workstation）──

  it('工作站段在场 → 徽标全形态「来自 研发工作站 · dev-ws」（CONTRACT #1）', async () => {
    listMock.mockResolvedValue([
      mirrorRow({ payloadJson: JSON.stringify({ remote: { workstation: 'dev-ws' } }) }),
    ]);
    await mountPanel();

    expect(screen.getByText('来自 研发工作站 · dev-ws')).toBeInTheDocument();
    expect(screen.queryByText('来自 研发工作站')).not.toBeInTheDocument();
  });

  it('acceptance 镜像：remote 段与 acceptance 段同 payload 并列（互不挤占）', async () => {
    const payload = JSON.parse(ACCEPTANCE_JSON) as Record<string, unknown>;
    payload['remote'] = { workstation: 'dev-ws' };
    listMock.mockResolvedValue([
      mirrorRow({ id: 'req-acc-ws', kind: 'acceptance', payloadJson: JSON.stringify(payload), taskId: 'T-101' }),
    ]);
    await mountPanel();

    expect(screen.getByText('来自 研发工作站 · dev-ws')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument();
  });

  it('remote 段畸形（workstation 非串/空串）→ 降级仅节点名（既有行为）', async () => {
    listMock.mockResolvedValue([
      mirrorRow({ payloadJson: JSON.stringify({ remote: { workstation: 42 } }) }),
    ]);
    await mountPanel();

    expect(screen.getByText('来自 研发工作站')).toBeInTheDocument();
  });

  it('peer 镜像干预行 → 中性卡：无任何操作钮、无代答入口（CONTRACT #4/#5）', async () => {
    listMock.mockResolvedValue([mirrorRow({ id: 'req-peer', peerMirror: true })]);
    await mountPanel();

    expect(screen.getByText('执行方等待人工处理 · 无需你操作')).toBeInTheDocument();
    expect(screen.getByText('平行组不转发人工请求，请在执行节点处理')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
    expect(screen.getByTestId('human-peer-neutral-req-peer')).toBeInTheDocument();
  });

  it('peer 镜像 acceptance 行 → 不替换中性卡（平行组发起方保留验收权）', async () => {
    listMock.mockResolvedValue([
      mirrorRow({ id: 'req-acc-peer', kind: 'acceptance', peerMirror: true, payloadJson: ACCEPTANCE_JSON, taskId: 'T-101' }),
    ]);
    await mountPanel();

    expect(screen.queryByTestId('human-peer-neutral-req-acc-peer')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument();
  });

  it('镜像 acceptance：why 注走 hub 送回变体 + remoteWarning 人话呈现（CONTRACT #12）', async () => {
    listMock.mockResolvedValueOnce([
      mirrorRow({ id: 'req-acc', kind: 'acceptance', payloadJson: ACCEPTANCE_JSON, taskId: 'T-101' }),
    ]).mockResolvedValue([]);
    acceptMock.mockResolvedValue({
      remoteWarning: '远端验收通知失败：连接已重置（本地已验收，执行节点将在重连后对账）',
    });
    await mountPanel();

    expect(screen.getByText('来自 研发工作站')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '确认完成' }));
    });
    expect(acceptMock).toHaveBeenCalledWith('T-101');
    expect(
      screen.getByText('远端验收通知失败：连接已重置（本地已验收，执行节点将在重连后对账）'),
    ).toBeInTheDocument();
  });

  it('代答发送失败（对端离线）→ 人话错误行呈现（面板 toast 出口）', async () => {
    listMock.mockResolvedValue([mirrorRow({ id: 'req-err' })]);
    answerMock.mockRejectedValue(new Error('代答发送失败：hub 未连接，请先在设置中接入 momo-hub'));
    await mountPanel();

    fireEvent.click(screen.getByText('继续兼容旧 token'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '提交' }));
    });
    expect(
      screen.getByText('代答发送失败：hub 未连接，请先在设置中接入 momo-hub'),
    ).toBeInTheDocument();
    // 行保持 pending：卡片仍在（可重试）
    expect(screen.getByRole('button', { name: '提交' })).toBeInTheDocument();
  });

  it('折叠行远端变体：行内「（来自 研发工作站）」后缀，不加徽标（CONTRACT #2）', async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'req-first', kind: 'tool_gate', payloadJson: TOOL_GATE_JSON }),
      mirrorRow({ id: 'req-collapsed' }),
    ]);
    await mountPanel();

    const collapsed = screen.getByTestId('human-collapsed-req-collapsed');
    expect(collapsed).toHaveTextContent('（来自 研发工作站）');
  });
});

// db-pro db 载荷渲染（spec 2026-11-17 §7-2）
describe('HumanRequestPanel — tool_gate db 载荷卡', () => {
  const DB_GATE_JSON = JSON.stringify({
    db: { connection: 'conn1', sql: 'UPDATE orders SET status = 1 WHERE id = 42', opClass: 'DML' },
  });
  const dbRow = (): HumanRequestRow =>
    makeRow({
      id: 'req-db',
      kind: 'tool_gate',
      title: '数据库写请求（DML）',
      payloadJson: DB_GATE_JSON,
    });

  it('渲染连接名与 SQL 命令块，无「允许本会话」按钮（数据写不可逆，spec §5.2②）', async () => {
    listMock.mockResolvedValueOnce([dbRow()]).mockResolvedValue([dbRow()]);
    await mountPanel();

    expect(screen.getByText('DML 写请求 · 连接 conn1')).toBeInTheDocument();
    expect(screen.getByText('$ UPDATE orders SET status = 1 WHERE id = 42')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '允许本会话' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许本次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
  });

  it('批准 → answer({decision:"approve"})，无 scope 注记', async () => {
    listMock.mockResolvedValueOnce([dbRow()]).mockResolvedValue([]);
    await mountPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '允许本次' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-db', { decision: 'approve' }, undefined);
  });

  it('拒绝 → deny', async () => {
    listMock.mockResolvedValueOnce([dbRow()]).mockResolvedValue([]);
    await mountPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-db', { decision: 'deny' }, undefined);
  });
});


// ── 2026-12-27 沙箱权限模型 P1：新版四粒度工具门卡（预览已确认）────────────────
describe('HumanRequestPanel — 权限申请四粒度工具门卡（Phase 1）', () => {
  const shell = (): Promise<void> => act(async () => {});

  function permissionPayload(
    partial: {
      resource?: Record<string, unknown>;
      scopes?: string[];
      toolName?: string;
      command?: string;
      dirs?: string[];
    } = {},
  ): Record<string, unknown> {
    const resource = {
      kind: 'file_write',
      targets: [
        { display: '/Users/lin/.zshrc', canonical: '/Users/lin/.zshrc', match: 'exact' },
      ],
      ...(partial.resource ?? {}),
    };
    const targets = Array.isArray(resource.targets)
      ? (resource.targets as Array<{ display?: string }>)
      : [];
    return {
      toolGate: {
        toolName: partial.toolName ?? 'write_file',
        command: partial.command ?? '/Users/lin/.zshrc',
        dirs: partial.dirs ?? targets.map((t) => t.display ?? ''),
      },
      permission: {
        requestId: 'perm-1',
        version: 1,
        resource,
        scopes: partial.scopes ?? ['once', 'session', 'workspace', 'forever'],
        expiresAt: Date.now() + 10 * 60_000,
      },
    };
  }

  function permissionRow(payload: Record<string, unknown>, overrides: Partial<HumanRequestRow> = {}): HumanRequestRow {
    return makeRow({
      id: 'req-perm',
      kind: 'tool_gate',
      title: '写授权：/Users/lin/.zshrc',
      payloadJson: JSON.stringify(payload),
      timeoutPolicy: 'deny_and_wrap',
      ...overrides,
    });
  }

  it('渲染资源类型 / 规范路径 / 可折叠 diff / 五按钮顺序；点击只这一次传 scope', async () => {
    const payload = permissionPayload({
      resource: {
        kind: 'file_write',
        targets: [{ display: '/Users/lin/.zshrc', canonical: '/Users/lin/.zshrc', match: 'exact' }],
        diff: {
          text: '- export PATH="$HOME/bin:$PATH"\n+ export PATH="$HOME/.local/bin:$PATH"\n  # 本地开发环境',
          truncated: false,
        },
      },
    });
    listMock.mockResolvedValueOnce([permissionRow(payload)]).mockResolvedValue([]);
    await mountPanel();

    expect(screen.getByText('资源类型')).toBeInTheDocument();
    expect(screen.getByText('文件写入')).toBeInTheDocument();
    expect(screen.getByText('规范路径')).toBeInTheDocument();
    const path = screen.getByText('/Users/lin/.zshrc');
    expect(path).toHaveClass('font-mono');
    expect(path).toHaveClass('break-all');

    // diff 折叠区默认展开：减号行 error token、加号行 success token
    expect(screen.getByText('文件变更')).toBeInTheDocument();
    expect(screen.getByText('已展开')).toBeInTheDocument();
    const del = screen.getByText('- export PATH="$HOME/bin:$PATH"');
    const add = screen.getByText('+ export PATH="$HOME/.local/bin:$PATH"');
    expect(del).toHaveClass('text-status-error');
    expect(add).toHaveClass('text-status-success');
    // 折叠与展开
    fireEvent.click(screen.getByText('文件变更'));
    expect(screen.getByText('已折叠')).toBeInTheDocument();
    expect(screen.queryByText('- export PATH="$HOME/bin:$PATH"')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('文件变更'));
    expect(screen.getByText('已展开')).toBeInTheDocument();
    expect(screen.getByText('- export PATH="$HOME/bin:$PATH"')).toBeInTheDocument();

    // 五按钮顺序与无图标（预览定值）
    const buttons = screen.getAllByRole('button').filter((b) =>
      ['拒绝', '只这一次', '本会话', '本工作空间', '永久'].includes(b.textContent ?? ''),
    );
    expect(buttons.map((b) => b.textContent)).toEqual([
      '拒绝',
      '只这一次',
      '本会话',
      '本工作空间',
      '永久',
    ]);
    for (const b of buttons) expect(b.querySelector('svg')).toBeNull();

    // 只这一次 → approve + scope:'once'（不用旧 text 注记）
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '只这一次' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-perm', { decision: 'approve', scope: 'once' }, undefined);
  });

  it.each([
    ['本会话', 'session'],
    ['本工作空间', 'workspace'],
    ['永久', 'forever'],
  ] as const)('点击「%s」→ human.answer 带 scope:%s', async (label, scope) => {
    listMock
      .mockResolvedValueOnce([permissionRow(permissionPayload())])
      .mockResolvedValue([]);
    await mountPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-perm', { decision: 'approve', scope }, undefined);
  });

  it('点击拒绝 → {decision:"deny"}', async () => {
    listMock
      .mockResolvedValueOnce([permissionRow(permissionPayload())])
      .mockResolvedValue([]);
    await mountPanel();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    });
    expect(answerMock).toHaveBeenCalledWith('req-perm', { decision: 'deny' }, undefined);
  });

  it('bash 多目标：类型标签带 bash、规范路径计数 + 多条规范路径 + 命令块', async () => {
    const payload = permissionPayload({
      toolName: 'bash',
      command: 'rsync -av --delete ./dist/ \\\n  "$HOME/Documents/客户交付/"',
      resource: {
        kind: 'file_write',
        targets: [
          {
            display: '/Users/lin/Documents/客户交付/最终版本',
            canonical: '/Users/lin/Documents/客户交付/最终版本',
            match: 'subtree',
          },
          {
            display: '/Users/lin/Downloads/图纸与附件',
            canonical: '/Users/lin/Downloads/图纸与附件',
            match: 'subtree',
          },
        ],
        command: 'rsync -av --delete ./dist/ \\\n  "$HOME/Documents/客户交付/"',
      },
    });
    listMock.mockResolvedValue([permissionRow(payload)]);
    await mountPanel();

    expect(screen.getByText('工作空间外写入 · bash')).toBeInTheDocument();
    expect(screen.getByText('规范路径 · 2 个目录')).toBeInTheDocument();
    expect(screen.getByText('/Users/lin/Documents/客户交付/最终版本')).toBeInTheDocument();
    expect(screen.getByText('/Users/lin/Downloads/图纸与附件')).toBeInTheDocument();
    expect(screen.getByText('命令')).toBeInTheDocument();
    expect(screen.getByText(/^\$ rsync -av --delete/)).toBeInTheDocument();
  });

  it('diff 截断标记可见（truncated:true）', async () => {
    const payload = permissionPayload({
      resource: {
        kind: 'file_write',
        targets: [{ display: '/Users/lin/.zshrc', canonical: '/Users/lin/.zshrc', match: 'exact' }],
        diff: { text: '+ export FOO=1', truncated: true },
      },
    });
    listMock.mockResolvedValue([permissionRow(payload)]);
    await mountPanel();
    expect(screen.getByText(/已截断/)).toBeInTheDocument();
  });

  it('不可用粒度：禁用按钮 + 行下 11px text-tertiary 说明（两者同时不可用用合并文案）', async () => {
    const payload = permissionPayload({
      toolName: 'write_file',
      scopes: ['once', 'forever'],
      resource: {
        kind: 'file_write',
        targets: [
          {
            display: '/Users/lin/Documents/客户交付/项目成果/最终报告.pdf',
            canonical: '/Users/lin/Documents/客户交付/项目成果/最终报告.pdf',
            match: 'exact',
          },
        ],
      },
    });
    listMock.mockResolvedValue([permissionRow(payload)]);
    await mountPanel();

    // 无 diff 的 write_file → 二进制占位说明可见
    expect(screen.getByText('二进制文件，无法展示文本差异。')).toBeInTheDocument();

    expect(screen.getByRole('button', { name: '只这一次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '本会话' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '本工作空间' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '永久' })).toBeEnabled();

    const note = screen.getByText('无法确定会话或工作空间，因此对应范围不可用。');
    expect(note).toHaveClass('text-[11px]');
    expect(note).toHaveClass('text-tertiary');

    fireEvent.click(screen.getByRole('button', { name: '本会话' }));
    expect(answerMock).not.toHaveBeenCalled();
  });

  it('仅本会话不可用 / 仅本工作空间不可用 → 分别显示对应说明', async () => {
    listMock
      .mockResolvedValueOnce([permissionRow(permissionPayload({ scopes: ['once', 'workspace', 'forever'] }))])
      .mockResolvedValue([]);
    const { unmount } = render(<HumanRequestPanel sessionId="sess-1" />);
    await shell();
    expect(screen.getByRole('button', { name: '本会话' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '本工作空间' })).toBeEnabled();
    expect(screen.getByText('无法确定这条命令属于哪个会话')).toBeInTheDocument();
    unmount();

    listMock.mockResolvedValue([permissionRow(permissionPayload({ scopes: ['once', 'session', 'forever'] }))]);
    render(<HumanRequestPanel sessionId="sess-1" />);
    await shell();
    expect(screen.getByRole('button', { name: '本工作空间' })).toBeDisabled();
    expect(screen.getByText('无法确定这条命令属于哪个工作空间')).toBeInTheDocument();
  });

  it('permission 载荷畸形 → 回落 legacy toolGate 两按钮；旧两按钮行为不变', async () => {
    const payload = JSON.stringify({
      toolGate: { toolName: 'bash', command: 'mkdir -p out', dirs: ['/ws/out'] },
      permission: { requestId: 42, resource: null, scopes: ['once'] },
    });
    listMock.mockResolvedValue([permissionRow(JSON.parse(payload) as Record<string, unknown>)]);
    await mountPanel();
    expect(screen.getByRole('button', { name: '允许本次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许本会话' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '只这一次' })).not.toBeInTheDocument();
  });
});

// 2026-11-19 本机任务执行会话：excludeKinds 排除验收卡（裁决归看板 TaskDetailPanel），
// 执行交互类（tool_gate/question/manual_action）照常呈现。
describe('excludeKinds（本机任务会话排除验收卡）', () => {
  it("excludeKinds=['acceptance'] → 验收卡不出现、question 照常", async () => {
    listMock.mockResolvedValue([
      makeRow({ id: 'r-acc', kind: 'acceptance', title: '交付验收' }),
      makeRow({ id: 'r-q', kind: 'question', title: '需要确认口径' }),
    ]);
    render(<HumanRequestPanel sessionId="sess-x" excludeKinds={['acceptance']} />);
    await act(async () => {}); // fake timers 下冲刷 store 重拉链
    // question 卡在（question 卡头恒为 KIND_META 文案「需要你确认」，title 仅 acceptance 显示）
    expect(screen.getByTestId('human-request-panel')).toBeInTheDocument();
    expect(screen.getAllByText(/需要你确认/).length).toBeGreaterThan(0);
    // 验收卡面（标题 + 决策按钮）不出现
    expect(screen.queryByText(/交付验收/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '验收通过' })).not.toBeInTheDocument();
  });

  it('仅剩被排除的卡 → 面板整体不渲染（等同空态）', async () => {
    listMock.mockResolvedValue([makeRow({ id: 'r-acc2', kind: 'acceptance', title: '交付验收' })]);
    const { container } = render(<HumanRequestPanel sessionId="sess-y" excludeKinds={['acceptance']} />);
    await act(async () => {});
    expect(listMock).toHaveBeenCalled();
    expect(container.firstChild).toBeNull();
  });
});
