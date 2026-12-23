// electron/tests/agent/resource-ops-bridge.test.ts
//
// resource-ops 桥主进程侧分支单测（spec 2026-11-09-resource-creation-skills §6；
// 确认门扩面 spec 2026-11-12 §5.6/§7/§10）。
// executor 注入 fake——纯函数化锁线协议（type/id 配对、error string 化、非本分支不消费）。
// 桥模块 import resource-ops → crud.ts 引入的 runtime 依赖在测试环境不可用，
// 与 resource-ops.test.ts 同款 mock。确认通道整体 mock（进程边界——BrowserWindow
// 广播不进单测）；allow/deny 以 fake 注入，桥内门控逻辑全真。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb } from '../../src/main/storage/db';
import {
  handleResourceOpMessage,
  notifyResourceOpSucceeded,
  MEMBER_AFFECTING_OPS,
  confirmWaitBudgetMs,
  memberAffecting,
  INSTALL_OP_WAIT_MS,
  type BridgeOpContext,
  type PreConfirm,
} from '../../src/main/agent/resource-ops-bridge';
import {
  confirmTierForOp,
  buildConfirmPayload,
  RESOURCE_OP_NAMES,
  installPrepCountForTest,
} from '../../src/main/agent/resource-ops';
import type { InstallPrep, OpContext } from '../../src/main/agent/resource-ops';
import type { SkillPlan } from '../../src/main/skill/archive-install';
import { getSkillsDir } from '../../src/main/skill/zip-uploader';
import { broadcastRuntimeChanged, broadcastSessionListChanged } from '../../src/main/im/session-service';
import { broadcastResourceChanged } from '../../src/main/resource/changed-emit';

// 确认通道 mock（momo-test-rules：只 mock 进程边界，桥逻辑全真）。hoisted 可变
// fake——每用例经 mockResolvedValueOnce 注入 allow/deny，免 doMock 动态重导入。
const confirmMock = vi.hoisted(() => ({ requestAgentOpConfirm: vi.fn() }));
vi.mock('../../src/main/agent/agent-op-confirm', () => ({
  requestAgentOpConfirm: confirmMock.requestAgentOpConfirm,
  resolvePendingByChildExit: vi.fn(),
}));

vi.mock('../../src/main/agent/runtime-status', () => ({
  isAgentRunning: vi.fn(() => false),
}));
vi.mock('../../src/main/agent/runtime-registry', () => ({
  stopAgentRuntime: vi.fn(),
  // resource-ops 引入 resource/mcp-config（updateMcp，Task 8）后模块图经
  // hub-install → delegation-runner 在顶层调用 broadcastWriteGrantDenied——
  // 本文件不测委派，桩掉即可
  broadcastWriteGrantDenied: vi.fn(),
}));
vi.mock('../../src/main/im/session-service', () => ({
  broadcastRuntimeChanged: vi.fn(),
  // 验收缺陷修复波（2026-12-18）：updateProfile 成功后叠加的一条——行为不变，只看有没有发
  broadcastSessionListChanged: vi.fn(),
}));
vi.mock('../../src/main/resource/changed-emit', () => ({
  broadcastResourceChanged: vi.fn(),
}));

// 确认门用例会触发 buildConfirmPayload 的容忍式 DB 查询（workspace 名 / agent
// 目标解析）——无 AP_USER_DATA_DIR 时 getDb 会落到 ~/.momo-studio 建库（副作用
// 出测试沙箱）。钉到临时目录；容忍路径在「无表」上降级，无需跑迁移。
const tmpRoot = path.join(os.tmpdir(), `ap-bridge-confirm-${Date.now()}`);
beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  confirmMock.requestAgentOpConfirm.mockReset();
});
afterEach(() => {
  closeDb();
  delete process.env.AP_USER_DATA_DIR;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('handleResourceOpMessage（主进程侧分支）', () => {
  it('type=resource-op 且 id 配对：成功回 result', async () => {
    const send = vi.fn();
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r1', op: 'list', args: { type: 'teams' } },
      'ws-1',
      send,
      async (op, args, wsId) => ({ op, args, wsId }), // 注入 fake executeResourceOp
    );
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r1', result: expect.anything() }));
  });

  it('执行失败回 error（string 化——非 Error 抛出物不许误判成功）', async () => {
    const send = vi.fn();
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r2', op: 'createTeam', args: {} },
      'ws-1',
      send,
      async () => { throw '裸字符串错误'; },
    );
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r2', error: '裸字符串错误' }));
  });

  it('非 resource-op 消息返回 false（不消费）', async () => {
    const send = vi.fn();
    const consumed = await handleResourceOpMessage({ type: 'mcp:listTools', id: 'x' }, 'ws-1', send, async () => null);
    expect(consumed).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('list 成功不广播刷新（只读 op——技能「创建前先盘点」高频触发，不得引发 renderer 重拉）', async () => {
    vi.mocked(broadcastResourceChanged).mockClear();
    vi.mocked(broadcastRuntimeChanged).mockClear();
    const send = vi.fn();
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-list', op: 'list', args: {} },
      'ws-1',
      send,
      async () => ({ agents: [] }),
    );
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r-list' }));
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
    expect(broadcastRuntimeChanged).not.toHaveBeenCalled();
  });

  it('写 op 成功广播 resource:changed（member 类额外广播 runtimeChanged）', async () => {
    vi.mocked(broadcastResourceChanged).mockClear();
    vi.mocked(broadcastRuntimeChanged).mockClear();
    const send = vi.fn();
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-cs', op: 'createSkill', args: {} },
      'ws-1',
      send,
      async () => ({ slug: 's' }),
    );
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
    expect(broadcastRuntimeChanged).not.toHaveBeenCalled();

    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-ct', op: 'createTeam', args: {} },
      'ws-1',
      send,
      async () => ({ teamId: 't' }),
    );
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(2);
    expect(broadcastRuntimeChanged).toHaveBeenCalledTimes(1);

    // MEMBER_AFFECTING_OPS = createAgent | addMember | createTeam | updateCapabilities | updateProfile（语义固定）
    expect(MEMBER_AFFECTING_OPS).toContain('createTeam');
  });

  // 消息体的 sessionId（spec 2026-12-15-member-session-model-override §5.3 #12）：发起本次 op 的
  // 回合所在会话，并入传给 executor 的 ctx——describeAgent 据此报成员在本会话的实际模型。
  describe('sessionId（发起 op 的回合所在会话）', () => {
    // 形参表写全五参：用例要按下标读第 5 个实参（ctx）
    const executor = vi.fn(
      async (
        _op: string,
        _args: unknown,
        _wsId: string,
        _deps: unknown,
        _ctx: unknown,
      ): Promise<null> => null,
    );
    const send = vi.fn();
    const bridgeCtx = { background: false, callerInstanceId: 'me', childKey: 'me:1' };

    beforeEach(() => {
      executor.mockClear();
      send.mockClear();
    });

    it('消息带字符串 sessionId → 并入 ctx，其余三件套原样保留', async () => {
      await handleResourceOpMessage(
        { type: 'resource-op', id: 'r-s1', op: 'describeAgent', args: { agent: 'x' }, sessionId: 'sess-1' },
        'ws-1',
        send,
        executor,
        bridgeCtx,
      );
      expect(executor).toHaveBeenCalledWith('describeAgent', { agent: 'x' }, 'ws-1', undefined, {
        background: false,
        callerInstanceId: 'me',
        childKey: 'me:1',
        sessionId: 'sess-1',
      });
    });

    it('ctx.background=true 时并入会话后仍是 true（后台链标记不被抹掉）', async () => {
      await handleResourceOpMessage(
        { type: 'resource-op', id: 'r-s3', op: 'list', args: {}, sessionId: 'sess-1' },
        'ws-1',
        send,
        executor,
        { ...bridgeCtx, background: true },
      );
      expect(executor.mock.calls[0]![4]).toMatchObject({ background: true, sessionId: 'sess-1' });
    });

    it('ctx 缺席时只带会话：background 恒 false、callerInstanceId 缺省', async () => {
      await handleResourceOpMessage(
        { type: 'resource-op', id: 'r-s2', op: 'describeAgent', args: {}, sessionId: 'sess-1' },
        'ws-1',
        send,
        executor,
      );
      expect(executor).toHaveBeenCalledWith('describeAgent', {}, 'ws-1', undefined, {
        background: false,
        callerInstanceId: undefined,
        sessionId: 'sess-1',
      });
    });

    it('不带 / 非字符串 / 空串 → 不动 ctx：原对象透传（旧消息形状零变化）', async () => {
      const shapes: Array<Record<string, unknown>> = [
        { type: 'resource-op', id: 'a', op: 'describeAgent', args: {} },
        { type: 'resource-op', id: 'b', op: 'describeAgent', args: {}, sessionId: 42 },
        { type: 'resource-op', id: 'c', op: 'describeAgent', args: {}, sessionId: '' },
      ];
      for (const m of shapes) {
        executor.mockClear();
        await handleResourceOpMessage(m, 'ws-1', send, executor, bridgeCtx);
        const ctxArg = executor.mock.calls[0]![4] as { sessionId?: unknown } | undefined;
        expect(ctxArg).toBe(bridgeCtx);
        expect(ctxArg).not.toHaveProperty('sessionId');
      }
      // 调用方自己也没给 ctx：仍然是 undefined
      executor.mockClear();
      await handleResourceOpMessage({ type: 'resource-op', id: 'd', op: 'list', args: {} }, 'ws-1', send, executor);
      expect(executor.mock.calls[0]![4]).toBeUndefined();
    });
  });
});

describe('resource-ops-bridge 确认门（spec §7/§10）', () => {
  const executor = vi.fn(async (op: string) => ({ ok: op }));
  const send = vi.fn();

  beforeEach(() => {
    // 共享 fake 跨用例清账（momo-test-rules：断言「未调用」前必须清历史）
    executor.mockClear();
    send.mockClear();
  });

  it('确认档位矩阵：describeAgent=none / updateProfile·updateSkill·updateMcp·installSkill=required / updateCapabilities 按 add 与 scope 判', () => {
    expect(confirmTierForOp('describeAgent', {})).toBe('none');
    expect(confirmTierForOp('updateProfile', {})).toBe('required');
    expect(confirmTierForOp('updateSkill', {})).toBe('required');
    expect(confirmTierForOp('updateMcp', {})).toBe('required');
    // 安装第三方技能包恒确认（2026-12-22 技能包安装通道 §6.4）——卡在下载与扫描之后弹，档位不变
    expect(confirmTierForOp('installSkill', {})).toBe('required');
    expect(confirmTierForOp('updateCapabilities', { add: { skills: ['x'] } })).toBe('required');
    expect(confirmTierForOp('updateCapabilities', { scope: 'definition', remove: { tools: ['bash'] } })).toBe('required');
    expect(confirmTierForOp('updateCapabilities', { remove: { tools: ['bash'] } })).toBe('none'); // 纯减权免确认
    expect(confirmTierForOp('createAgent', {})).toBe('none'); // 既有 create 零变化
  });

  it('需确认 op：用户允许 → executor 执行且 ctx 透传（5 参）', async () => {
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    const m = { type: 'resource-op', id: 'r1', op: 'updateProfile', args: { agent: 'x' } };
    await handleResourceOpMessage(m, 'ws-1', send, executor, { background: false, callerInstanceId: 'me' });
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith('updateProfile', expect.anything(), 'ws-1', undefined, { background: false, callerInstanceId: 'me' });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r1', result: { ok: 'updateProfile' } }));
  });

  it('用户拒绝 → executor 不执行，错误文案回子进程', async () => {
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: false, reason: '用户在确认卡上拒绝了本次变更' });
    await handleResourceOpMessage({ type: 'resource-op', id: 'r2', op: 'updateMcp', args: {} }, 'ws-1', send, executor, { background: false });
    expect(executor).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r2', error: expect.stringContaining('拒绝') }));
  });

  it('后台链 fail-closed：background=true 的需确认 op 立即拒绝、不弹卡（spec §7.3）', async () => {
    await handleResourceOpMessage({ type: 'resource-op', id: 'r3', op: 'updateProfile', args: {} }, 'ws-1', send, executor, { background: true });
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('后台') }));
  });

  it('background 取自 ctx 闭包而非消息体（Review Focus ⑤）', async () => {
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r4', op: 'updateProfile', args: {}, background: false }, // 消息体伪造 false
      'ws-1', send, executor, { background: true });
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('后台') }));
  });

  it('免确认 op 直通：describeAgent 不触碰确认通道', async () => {
    await handleResourceOpMessage({ type: 'resource-op', id: 'r5', op: 'describeAgent', args: {} }, 'ws-1', send, executor, { background: false });
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(executor).toHaveBeenCalled();
  });

  it('per-op 超时：需确认 op 子进程等待 10min30s，普通 op 维持 30s；installSkill 单独一份预算（下载 + 确认 + 安装）', () => {
    expect(confirmWaitBudgetMs('updateProfile')).toBe(10 * 60_000 + 30_000);
    expect(confirmWaitBudgetMs('updateCapabilities', { add: { skills: ['x'] } })).toBe(10 * 60_000 + 30_000);
    expect(confirmWaitBudgetMs('updateCapabilities', { remove: { tools: ['bash'] } })).toBe(30_000);
    expect(confirmWaitBudgetMs('describeAgent')).toBe(30_000);
    expect(confirmWaitBudgetMs('createAgent')).toBe(30_000);
    // 下载 10 分钟 + 确认 10 分钟 + 安装 5 分钟 + 30 秒余量（技能包安装通道 §6.4「等待预算」）
    expect(confirmWaitBudgetMs('installSkill')).toBe((10 + 10 + 5) * 60_000 + 30_000);
    expect(confirmWaitBudgetMs('installSkill')).toBe(INSTALL_OP_WAIT_MS);
  });

  it('广播矩阵：updateCapabilities → resource:changed + runtimeChanged；updateSkill → 仅 resource:changed；describeAgent → 零广播', () => {
    expect(memberAffecting('updateCapabilities')).toBe(true);
    expect(memberAffecting('updateProfile')).toBe(true);
    expect(memberAffecting('updateSkill')).toBe(false);
    expect(memberAffecting('describeAgent')).toBe(false);

    // describeAgent 只读：成功后不触发任何刷新广播（spec §6.2 矩阵）
    vi.mocked(broadcastResourceChanged).mockClear();
    vi.mocked(broadcastRuntimeChanged).mockClear();
    notifyResourceOpSucceeded('describeAgent');
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
    expect(broadcastRuntimeChanged).not.toHaveBeenCalled();
  });

  it('updateCapabilities 幽灵 ref：确认门前置校验——不弹卡不执行，错误含非法项回子进程（F3）', async () => {
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-ghost', op: 'updateCapabilities', args: { agent: 'x', add: { skills: ['ghost-skill'] } } },
      'ws-1', send, executor, { background: false },
    );
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'r-ghost',
      error: expect.stringContaining('skill=ghost-skill'),
    }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'r-ghost',
      error: expect.stringContaining('非法引用'),
    }));
  });

  it('updateCapabilities 合法 ref：前置校验通过——卡照常弹且 executor 执行（F3）', async () => {
    // 种子 custom skill（.sha256 标记 = listInstalled 识别前提——resource-ops.test 同款手法）
    const dir = getSkillsDir();
    fs.mkdirSync(`${dir}/weather`, { recursive: true });
    fs.writeFileSync(`${dir}/weather/SKILL.md`, '---\nname: weather\ndescription: d\n---\nb');
    fs.writeFileSync(`${dir}/weather/.sha256`, 'seed');
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-ok', op: 'updateCapabilities', args: { agent: 'x', add: { skills: ['weather'] } } },
      'ws-1', send, executor, { background: false },
    );
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(1);
    expect(executor).toHaveBeenCalledWith('updateCapabilities', expect.anything(), 'ws-1', undefined, { background: false });
  });

  it('updateCapabilities 形状歪输入（add 非对象）：前置校验同口径先验，不弹卡', async () => {
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-shape', op: 'updateCapabilities', args: { agent: 'x', scope: 'definition', add: 'not-an-object' } },
      'ws-1', send, executor, { background: false },
    );
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'r-shape',
      error: expect.stringContaining('add'),
    }));
  });

  it('确认通道异常（requestAgentOpConfirm reject）→ 按拒绝收敛回子进程，文案含「确认通道异常」（F3 T10②）', async () => {
    confirmMock.requestAgentOpConfirm.mockRejectedValueOnce(new Error('ipc 崩了'));
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-crash', op: 'updateProfile', args: {} },
      'ws-1', send, executor, { background: false },
    );
    expect(executor).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'resource-op', id: 'r-crash',
      error: expect.stringContaining('确认通道异常'),
    }));
  });

  it('buildConfirmPayload：updateCapabilities 结构化 diff（riskNote 拼接扩权与定义提示）', () => {
    const p = buildConfirmPayload('updateCapabilities', {
      agent: 'ghost-agent', scope: 'definition',
      add: { tools: ['bash'] }, remove: { skills: ['old'] },
    }, 'ws-1');
    expect(p).not.toBeNull();
    expect(p!.requester.op).toBe('updateCapabilities');
    expect(p!.requester.toolName).toBe('update_agent_capabilities');
    expect(p!.diff.target.kind).toBe('definition');
    expect(p!.diff.adds).toEqual([{ field: 'tools', ref: 'bash' }]);
    expect(p!.diff.removes).toEqual([{ field: 'skills', ref: 'old' }]);
    expect(p!.riskNote).toContain('扩权');
    expect(p!.riskNote).toContain('全局生效');
  });

  it('buildConfirmPayload：免确认 op 返回 null', () => {
    expect(buildConfirmPayload('describeAgent', {}, 'ws-1')).toBeNull();
    expect(buildConfirmPayload('createAgent', {}, 'ws-1')).toBeNull();
  });
});

// ── 验收缺陷修复波（2026-12-18）同机制：update_profile 改了成员生效模型 → 广播会话列表 ──
// update_profile 的 model 块落在成员配置（spec 2026-12-15 §7.3）。激活会话里会话头部的模型芯片与
// 成员面板读的是会话成员清单——主进程在 op 成功后叠加一次既有的 session:listChanged，渲染层既有
// 的处理器据此重拉（与 agent:setMemberModel / agent:updateDefinition / 删供应商同一条通道）。
describe('updateProfile 成功后广播会话列表（验收缺陷 D3 同机制）', () => {
  const executor = vi.fn(async (op: string) => ({ ok: op }));
  const send = vi.fn();

  beforeEach(() => {
    // 共享 fake 跨用例清账（momo-test-rules：断言「未调用」前必须清历史）——三个广播桩都要清
    executor.mockClear();
    send.mockClear();
    vi.mocked(broadcastSessionListChanged).mockClear();
    vi.mocked(broadcastRuntimeChanged).mockClear();
    vi.mocked(broadcastResourceChanged).mockClear();
  });

  it('带 model 的 updateProfile 经确认门放行、执行成功 → session:listChanged 恰好广播一次', async () => {
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-model', op: 'updateProfile', args: { agent: 'x', model: { providerId: 'p', modelName: 'm' } } },
      'ws-1', send, executor, { background: false },
    );
    expect(executor).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'resource-op', id: 'r-model', result: { ok: 'updateProfile' } }));
    expect(vi.mocked(broadcastSessionListChanged)).toHaveBeenCalledTimes(1);
  });

  it('用户拒绝 / 执行抛错 → 不广播；只读 op 与其它 member 类 op 不发这一条', async () => {
    // 拒绝：executor 不执行
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: false, reason: '用户在确认卡上拒绝了本次变更' });
    await handleResourceOpMessage({ type: 'resource-op', id: 'r-deny', op: 'updateProfile', args: {} }, 'ws-1', send, executor, { background: false });
    expect(executor).not.toHaveBeenCalled();
    expect(vi.mocked(broadcastSessionListChanged)).not.toHaveBeenCalled();

    // 执行抛错：错误回子进程，不广播
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    await handleResourceOpMessage({ type: 'resource-op', id: 'r-fail', op: 'updateProfile', args: {} }, 'ws-1', send, async () => { throw new Error('供应商不存在: p'); }, { background: false });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'r-fail', error: '供应商不存在: p' }));
    expect(vi.mocked(broadcastSessionListChanged)).not.toHaveBeenCalled();

    // 其它 op：member 类的 createTeam 只发 resource:changed + runtimeChanged；只读的 list 零广播
    await handleResourceOpMessage({ type: 'resource-op', id: 'r-team', op: 'createTeam', args: {} }, 'ws-1', send, executor);
    expect(vi.mocked(broadcastRuntimeChanged)).toHaveBeenCalledTimes(1);
    await handleResourceOpMessage({ type: 'resource-op', id: 'r-list', op: 'list', args: {} }, 'ws-1', send, executor);
    expect(vi.mocked(broadcastSessionListChanged)).not.toHaveBeenCalled();
  });

  it('广播矩阵单点：notifyResourceOpSucceeded——updateProfile 发 session:listChanged；updateCapabilities / createTeam / updateSkill / describeAgent 不发', () => {
    vi.mocked(broadcastSessionListChanged).mockClear();
    notifyResourceOpSucceeded('updateProfile');
    expect(vi.mocked(broadcastSessionListChanged)).toHaveBeenCalledTimes(1);

    for (const op of ['updateCapabilities', 'createTeam', 'addMember', 'createAgent', 'updateSkill', 'describeAgent']) {
      vi.mocked(broadcastSessionListChanged).mockClear();
      notifyResourceOpSucceeded(op);
      expect(vi.mocked(broadcastSessionListChanged), op).not.toHaveBeenCalled();
    }
  });
});

// ── installSkill 的卡前阶段（技能包安装通道设计 2026-12-22 §6.4）──
// 卡在下载与扫描之后弹：桥在判档、后台链 fail-closed 之后先调卡前钩子（preConfirm，生产 =
// prepareInstallSkill），钩子的结果暂存之后才建卡——注定失败的请求（钩子抛错 / 载荷构建失败）
// 不弹卡。暂存在取到之后的全部出口删除：同意（执行完，含执行抛错）、拒绝、确认超时、
// 子进程退出（确认通道按拒绝收敛，同一个出口）、载荷构建失败。本组的钩子与 executor 都是
// 替身（钩子本体的语义在 resource-ops.test.ts）；确认通道替身沿用本文件既有做法。
describe('installSkill 的卡前阶段', () => {
  // 形参表写全五参：用例要按下标读第 5 个实参（ctx）
  const executor = vi.fn(
    async (_op: string, _args: unknown, _wsId: string, _deps: unknown, _ctx: unknown): Promise<unknown> => ({ ok: 'installSkill' }),
  );
  const send = vi.fn();
  // 每条用例一个子进程键、暂存条数按相对值断言：模块级的在途标记与暂存表没有测试后门，上一条
  // 用例若中途失败（请求还挂着、暂存没丢），这样也不会把后面同键的用例连带带红
  let childSeq = 0;
  let childKey = '';
  let bridgeCtx: BridgeOpContext;
  let stashBase = 0;
  const SOURCE = 'https://github.com/octo/skills';
  const args = { url: SOURCE };
  const plan = (slug: string): SkillPlan => ({
    slug, name: slug, description: '', dirPrefix: `skills/${slug}/`, fileCount: 1, bytes: 1, hash: `h-${slug}`,
  });
  /** 卡前钩子的结果：archivePath 指向 tmpRoot 下一个真实文件（暂存删除的断言面）；executor 是替身，摘要不参与比对 */
  let prepSeq = 0;
  const makePrep = (over: Partial<InstallPrep> = {}): InstallPrep => {
    const archivePath = path.join(tmpRoot, `skill-install-fake-${++prepSeq}.zip`);
    fs.writeFileSync(archivePath, 'zip');
    return {
      source: SOURCE, label: 'skills', origin: 'repo', archivePath, archiveSha256: '0'.repeat(64),
      plans: [plan('ppt-master')], overwrite: [], unchanged: [], ...over,
    };
  };
  const request = (id: string, preConfirm: PreConfirm, ctx: BridgeOpContext = bridgeCtx): Promise<boolean> =>
    handleResourceOpMessage({ type: 'resource-op', id, op: 'installSkill', args }, 'ws-1', send, executor, ctx, preConfirm);
  /** 回给子进程的那条消息（按请求 id 配对） */
  const sentFor = (id: string): Record<string, unknown> => {
    const m = send.mock.calls.map((c) => c[0] as Record<string, unknown>).find((x) => x['id'] === id);
    if (!m) throw new Error(`没有回给子进程 id=${id} 的消息`);
    return m;
  };
  /** 让确认通道挂起到测试裁决：entered 在卡弹出（通道被调用）时落定 */
  function pendingConfirm(): { entered: Promise<void>; settle: (outcome: { allowed: boolean; reason: string }) => void } {
    let settle!: (outcome: { allowed: boolean; reason: string }) => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    confirmMock.requestAgentOpConfirm.mockImplementationOnce(() => {
      markEntered();
      return new Promise((resolve) => { settle = resolve; });
    });
    return { entered, settle: (outcome) => settle(outcome) };
  }
  const DENIED = { allowed: false, reason: '用户在确认卡上拒绝了本次变更' };

  beforeEach(() => {
    executor.mockClear();
    send.mockClear();
    childKey = `me:${++childSeq}`;
    bridgeCtx = { background: false, callerInstanceId: 'me', childKey };
    stashBase = installPrepCountForTest();
  });

  it('白名单与档位同在：installSkill 在 RESOURCE_OP_NAMES 里且恒确认——没有「免确认直通」的窗口', () => {
    expect(RESOURCE_OP_NAMES).toContain('installSkill');
    expect(confirmTierForOp('installSkill', {})).toBe('required');
    expect(INSTALL_OP_WAIT_MS).toBe((10 + 10 + 5) * 60_000 + 30_000);
  });

  it('卡未获同意前 executor 绝不执行；同意 → executor 第 5 参 ctx.installPrep 就是卡前钩子的结果，执行后暂存清空', async () => {
    const prep = makePrep({ overwrite: ['ppt-master'] });
    const preConfirm = vi.fn(async (): Promise<InstallPrep> => prep);
    const confirm = pendingConfirm();

    const done = handleResourceOpMessage(
      { type: 'resource-op', id: 'r-allow', op: 'installSkill', args, sessionId: 'sess-1' }, 'ws-1', send, executor, bridgeCtx, preConfirm,
    );
    await confirm.entered; // 卡前阶段已过、卡已弹出
    expect(preConfirm).toHaveBeenCalledWith(args, 'ws-1');
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(1);
    // 弹给渲染层的确认卡：列出将安装的技能与将覆盖的技能
    expect(confirmMock.requestAgentOpConfirm.mock.calls[0]![0]).toMatchObject({
      workspaceId: 'ws-1',
      requester: { agentName: SOURCE, op: 'installSkill', toolName: 'install_skill' },
      diff: {
        target: { kind: 'skill', name: SOURCE },
        adds: [{ field: 'skills', ref: 'ppt-master' }],
        removes: [],
      },
      riskNote: '将安装第三方技能（含指令与脚本）到本机；将覆盖已装技能：ppt-master',
    });
    // 未经同意：绝不执行；暂存（表里 1 项 + 文件在）等裁决
    expect(executor).not.toHaveBeenCalled();
    expect(installPrepCountForTest()).toBe(stashBase + 1);
    expect(fs.existsSync(prep.archivePath)).toBe(true);

    confirm.settle({ allowed: true, reason: '' });
    await done;
    expect(executor).toHaveBeenCalledTimes(1);
    const ctxArg = executor.mock.calls[0]![4] as OpContext;
    // 消息带的 sessionId 与卡前暂存并存在同一个 ctx 上（两个扩展互不抹掉），归属三件套原样
    expect(ctxArg).toMatchObject({ background: false, callerInstanceId: 'me', childKey, sessionId: 'sess-1' });
    expect(ctxArg.installPrep).toBe(prep);
    expect(send).toHaveBeenCalledWith({ type: 'resource-op', id: 'r-allow', result: { ok: 'installSkill' } });
    expect(installPrepCountForTest()).toBe(stashBase);
    expect(fs.existsSync(prep.archivePath)).toBe(false);
  });

  it('卡前阶段先于确认卡：preConfirm 抛错 → 不弹卡、错误原样回子进程、不执行、无暂存', async () => {
    const preConfirm = vi.fn(async (): Promise<InstallPrep> => {
      throw new Error('zip 文件不存在：/nope.zip');
    });
    await request('r-pre', preConfirm);
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-pre')).toEqual({ type: 'resource-op', id: 'r-pre', error: 'zip 文件不存在：/nope.zip' });
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  // 终审修复波 E9（台账 L160）：在途闸的释放缺一条直接断言——钩子抛错之后同一子进程的下一个请求能进。
  // 上一条只证了「抛错不弹卡」；在途标记若没在 finally 里解除，下一个请求会被直接回「已有一个安装请求在进行」
  it('在途闸在钩子抛错后解除：同一子进程两连发——第一个的钩子抛错，第二个照常进入卡前阶段、照常弹卡', async () => {
    const failing = vi.fn(async (): Promise<InstallPrep> => {
      throw new Error('zip 文件不存在：/nope.zip');
    });
    await request('r-relay-1', failing);
    expect(sentFor('r-relay-1')['error']).toBe('zip 文件不存在：/nope.zip');

    const confirm = pendingConfirm();
    const ok = vi.fn(async () => makePrep());
    const done = request('r-relay-2', ok);
    await confirm.entered;
    // 第二个请求没有被在途闸挡下：钩子被调、卡弹出来了、没有任何回错
    expect(ok).toHaveBeenCalledTimes(1);
    expect(send.mock.calls.map((c) => (c[0] as Record<string, unknown>)['id'])).not.toContain('r-relay-2');
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(1);
    confirm.settle({ allowed: true, reason: '' });
    await done;
    expect(executor).toHaveBeenCalledTimes(1);
  });

  it('卡前结果不成形（钩子替身回了 undefined / 半截对象）→ 按「确认载荷构建失败」fail-closed：不弹卡、不执行、不暂存', async () => {
    for (const bad of [undefined, {}, { source: 'x' }]) {
      send.mockClear();
      await request('r-bad', async () => bad as unknown as InstallPrep);
      expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
      expect(executor).not.toHaveBeenCalled();
      expect(sentFor('r-bad')).toEqual({ type: 'resource-op', id: 'r-bad', error: '确认载荷构建失败: installSkill' });
    }
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('拒绝 → executor 不执行、暂存文件已删、暂存表为空', async () => {
    const prep = makePrep();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce(DENIED);
    await request('r-deny', async () => prep);
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-deny')['error']).toBe(`用户拒绝了本次变更：${DENIED.reason}`);
    expect(fs.existsSync(prep.archivePath)).toBe(false);
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('确认超时 → executor 不执行、暂存文件已删', async () => {
    const prep = makePrep();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: false, reason: '确认超时（10 分钟未处置），已拒绝' });
    await request('r-timeout', async () => prep);
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-timeout')['error']).toContain('确认超时');
    expect(fs.existsSync(prep.archivePath)).toBe(false);
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('子进程退出（确认通道按拒绝收敛）/ 确认通道异常 → 同一个出口：不执行、暂存文件已删', async () => {
    const exited = makePrep();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: false, reason: '请求方运行时已退出，确认取消' });
    await request('r-exit', async () => exited);
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-exit')['error']).toContain('运行时已退出');
    expect(fs.existsSync(exited.archivePath)).toBe(false);

    const crashed = makePrep();
    confirmMock.requestAgentOpConfirm.mockRejectedValueOnce(new Error('ipc 崩了'));
    await request('r-crash', async () => crashed);
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-crash')['error']).toContain('确认通道异常');
    expect(fs.existsSync(crashed.archivePath)).toBe(false);
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('执行抛错 → 错误回子进程、暂存照样清空（表与文件）', async () => {
    const prep = makePrep();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-throw', op: 'installSkill', args }, 'ws-1', send,
      async () => { throw new Error('不是有效的压缩包'); }, bridgeCtx, async () => prep,
    );
    expect(sentFor('r-throw')).toEqual({ type: 'resource-op', id: 'r-throw', error: '不是有效的压缩包' });
    expect(fs.existsSync(prep.archivePath)).toBe(false);
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('后台链 fail-closed：preConfirm 不被调用（下载之前就拒）、不弹卡、不执行', async () => {
    const preConfirm = vi.fn(async (): Promise<InstallPrep> => makePrep());
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-bg', op: 'installSkill', args }, 'ws-1', send, executor,
      { ...bridgeCtx, background: true }, preConfirm,
    );
    expect(preConfirm).not.toHaveBeenCalled();
    expect(confirmMock.requestAgentOpConfirm).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    expect(sentFor('r-bg')['error']).toContain('后台');
    // background 取自 ctx 闭包，不取消息体
    await handleResourceOpMessage(
      { type: 'resource-op', id: 'r-bg2', op: 'installSkill', args, background: false }, 'ws-1', send, executor,
      { ...bridgeCtx, background: true }, preConfirm,
    );
    expect(preConfirm).not.toHaveBeenCalled();
    expect(sentFor('r-bg2')['error']).toContain('后台');
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('同一子进程已有在途请求 → 第二个直接回错「已有一个安装请求在进行」；别的子进程不受影响；落定后解除', async () => {
    const first = makePrep();
    let release!: (prep: InstallPrep) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const preConfirm = vi.fn((): Promise<InstallPrep> => {
      markStarted();
      return new Promise<InstallPrep>((resolve) => { release = resolve; });
    });
    const confirm = pendingConfirm();
    const done = request('r-1', preConfirm);
    await started; // 第一个请求的卡前阶段挂起中（下载 / 扫描还没完）

    await request('r-2', preConfirm);
    expect(sentFor('r-2')['error']).toContain('已有一个安装请求在进行');
    expect(preConfirm).toHaveBeenCalledTimes(1);
    expect(executor).not.toHaveBeenCalled();

    release(first);
    await confirm.entered; // 第一个请求的卡弹出来了，等用户裁决
    expect(installPrepCountForTest()).toBe(stashBase + 1);
    // 等裁决期间也算在途（同一子进程串行，设计 §8）：再来一个照旧回错
    await request('r-2b', preConfirm);
    expect(sentFor('r-2b')['error']).toContain('已有一个安装请求在进行');
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(1);
    // 别的子进程各算各的：它的卡照常弹
    const other = makePrep();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce(DENIED);
    await request('r-other', async () => other, { ...bridgeCtx, childKey: `other:${childSeq}` });
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(other.archivePath)).toBe(false);

    confirm.settle({ allowed: true, reason: '' });
    await done;
    expect(executor).toHaveBeenCalledTimes(1);
    expect((executor.mock.calls[0]![4] as OpContext).installPrep).toBe(first);
    expect(installPrepCountForTest()).toBe(stashBase);
    // 落定后在途标记解除：同一子进程的下一个请求照常进入卡前阶段、照常弹卡
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce(DENIED);
    await request('r-3', async () => makePrep());
    expect(sentFor('r-3')['error']).toContain('用户拒绝了本次变更');
    expect(confirmMock.requestAgentOpConfirm).toHaveBeenCalledTimes(3);
  });

  it('其它 op 不经卡前阶段：updateSkill / updateCapabilities / createSkill / list 的 preConfirm 不被调用，ctx 原对象透传', async () => {
    const preConfirm = vi.fn(async (): Promise<InstallPrep> => {
      throw new Error('不该被调用');
    });
    confirmMock.requestAgentOpConfirm.mockResolvedValue({ allowed: true, reason: '' });
    const cases: Array<[string, Record<string, unknown>]> = [
      ['updateSkill', { slug: 'x', skillMd: '---\nname: x\ndescription: d\n---\nb' }],
      ['updateCapabilities', { agent: 'x', remove: { tools: ['bash'] } }],
      ['createSkill', {}],
      ['list', {}],
    ];
    for (const [op, a] of cases) {
      executor.mockClear();
      await handleResourceOpMessage({ type: 'resource-op', id: `r-${op}`, op, args: a }, 'ws-1', send, executor, bridgeCtx, preConfirm);
      expect(preConfirm, op).not.toHaveBeenCalled();
      expect(executor, op).toHaveBeenCalledTimes(1);
      expect(executor.mock.calls[0]![4], op).toBe(bridgeCtx);
      expect(executor.mock.calls[0]![4], op).not.toHaveProperty('installPrep');
    }
    expect(installPrepCountForTest()).toBe(stashBase);
  });

  it('确认载荷：diff.adds 逐个列出技能、target 是来源、riskNote 按覆盖 / 跳过拼接；没有 prep → null', () => {
    // 手搓的 prep 只进载荷构建（不走到 opInstallSkill）；archiveSha256 是执行阶段比对用的，这里给个占位值
    const base = {
      source: SOURCE,
      label: 'skills',
      origin: 'repo' as const,
      archivePath: '/tmp/skill-install-x.zip',
      archiveSha256: '0'.repeat(64),
    };
    // 没有卡前结果（不经卡前阶段就建卡）→ null，桥按「确认载荷构建失败」fail-closed
    expect(buildConfirmPayload('installSkill', { url: SOURCE }, 'ws-1')).toBeNull();

    const fresh = buildConfirmPayload('installSkill', { url: SOURCE, category: '  数据库  ' }, 'ws-1', {
      ...base, plans: [plan('a'), plan('b')], overwrite: [], unchanged: [],
    })!;
    expect(fresh.requester).toEqual({ agentName: SOURCE, op: 'installSkill', toolName: 'install_skill' });
    expect(fresh.diff.target).toEqual({ kind: 'skill', name: SOURCE });
    expect(fresh.diff.adds).toEqual([{ field: 'skills', ref: 'a' }, { field: 'skills', ref: 'b' }]);
    expect(fresh.diff.removes).toEqual([]);
    // 字段变更只列有才列的分类（2026-12-23 裁定）：来源已在 target——卡上的来源行——不再在这里重复
    expect(fresh.diff.fieldChanges).toEqual([{ field: 'category', after: '数据库' }]);
    expect(fresh.riskNote).toBe('将安装第三方技能（含指令与脚本）到本机');

    const over = buildConfirmPayload('installSkill', { url: SOURCE }, 'ws-1', {
      ...base, plans: [plan('a'), plan('b')], overwrite: ['a', 'b'], unchanged: [],
    })!;
    // 没给分类就没有字段变更：键整个不出现（照 updateProfile / updateMcp 分支的写法），也不拿来源凑一行
    expect(over.diff).not.toHaveProperty('fieldChanges');
    expect(over.riskNote).toBe('将安装第三方技能（含指令与脚本）到本机；将覆盖已装技能：a、b');

    const same = buildConfirmPayload('installSkill', { zipPath: '/x/skills.zip' }, 'ws-1', {
      ...base, source: '/x/skills.zip', plans: [plan('a')], overwrite: [], unchanged: ['a'],
    })!;
    expect(same.diff.target).toEqual({ kind: 'skill', name: '/x/skills.zip' });
    expect(same.riskNote).toBe('将安装第三方技能（含指令与脚本）到本机；内容与已装版本相同，将跳过');
  });

  it('成功后照常广播 resource:changed（写 op，不是 member 类）', async () => {
    vi.mocked(broadcastResourceChanged).mockClear();
    vi.mocked(broadcastRuntimeChanged).mockClear();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce({ allowed: true, reason: '' });
    await request('r-broadcast', async () => makePrep());
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
    expect(broadcastRuntimeChanged).not.toHaveBeenCalled();
    // 拒绝的请求没有写入：不广播
    vi.mocked(broadcastResourceChanged).mockClear();
    confirmMock.requestAgentOpConfirm.mockResolvedValueOnce(DENIED);
    await request('r-broadcast-deny', async () => makePrep());
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });
});
