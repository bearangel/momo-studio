// electron/tests/im/session.ipc.handlers.test.ts
//
// 验证 session: 命名空间 IPC handler 的注册与委托（2.0.0 P1 Task 8；
// v25 Task 6 通道面更换：泛化 session:create 退役 → createQuick / createCollab；
// v25 Task 7：双流程逻辑下沉 session-ops，handler 收敛为纯委托）。
// 模式：vi.mock('electron') 捕获 ipcMain.handle 注册表，断言通道注册 +
// 转调 session-ops / session-service，参数透传正确。双流程行为（默认 agent /
// 团队快照 / title_auto / is_leader）由 session-ops.test.ts 对真实 DB 锁定。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fsSync from 'node:fs';
import path from 'node:path';

// 可变桩需 vi.hoisted 提前声明（vi.mock 工厂提升到 import 之前）
const {
  ipcHandlers,
  sessionOpsMocks,
  sessionServiceMocks,
  sessionsRepoMocks,
  messagesRepoMocks,
  eventsRepoMocks,
  compactionMocks,
  exporterMocks,
  agentCrudMocks,
  workspaceCrudMocks,
  tasksRepoMocks,
  remoteBindingsMocks,
  remoteSummaryMocks,
} = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const newSessionRow = {
    id: 'sess-new',
    workspaceId: 'ws-1',
    title: '新会话',
    titleAuto: true,
    kind: 'chat',
    settingsJson: null,
    createdAt: 1,
    updatedAt: 1,
    lastMessageAt: null,
  };
  // mock 返回面统一放宽到 unknown/unknown[]（momo-test-rules：mock 是边界，
  // 返回形态由各用例的 toEqual 全量锁负责；此处不需生产类型的窄化重复）
  return {
    ipcHandlers,
    sessionOpsMocks: {
      getSessionsForWorkspace: vi.fn<() => unknown[]>(() => []),
      createQuickSession: vi.fn<() => unknown>(() => ({ ...newSessionRow })),
      createCollabSession: vi.fn<() => unknown>(() => ({ ...newSessionRow })),
      updateEmptySessionTarget: vi.fn<() => unknown>(() => ({ ...newSessionRow })),
      renameSession: vi.fn<() => void>(() => undefined),
      deleteSessionOp: vi.fn<() => void>(() => undefined),
      getSessionMembersInfo: vi.fn<() => unknown[]>(() => []),
      // 2026-12-01 团队作用域：toSummary 的团队名点查（挂团会话才非 null）
      lookupTeamName: vi.fn<(teamId: string | null) => string | null>(() => null),
      lookupGroupName: vi.fn<(groupId: string | null) => string | null>(() => null),
    },
    sessionServiceMocks: {
      sendUserMessage: vi.fn(),
      handleSessionCommand: vi.fn(),
      // 终审修复 B2：session.ipc.handlers 从 session-service import maybeReconfigureBaseLeader
      //（createCollab / updateTarget 落成无团多人会话后的共享重配）——整模块替身要补齐
      // 这个导出，否则 handler 一进无团多成员路径就撞 vitest 的「no export defined」
      maybeReconfigureBaseLeader: vi.fn(),
    },
    // 远端会话 · 步 1 任务 6：绑定表与摘要投影是 DB 边界（真实 SQL 语义由
    // remote-session-summary.test.ts 对真实 SQLite 锁定，此处 mock 边界）
    remoteBindingsMocks: {
      isRemoteBoundSession: vi.fn<(sessionId: string) => boolean>(() => false),
      // 步 3：删除路径的「尽力 stop」读绑定行（非 null 且 !gone 才发 session.stop）
      getRemoteBinding: vi.fn<(sessionId: string) => unknown>(() => null),
    },
    remoteSummaryMocks: {
      remoteInfoOf: vi.fn<(sessionId: string) => unknown>(() => null),
    },
    sessionsRepoMocks: {
      getSession: vi.fn<() => unknown>(() => null),
    },
    messagesRepoMocks: {
      listMessagesBySession: vi.fn<() => unknown[]>(() => []),
      listRecentMessagesBySession: vi.fn<() => unknown[]>(() => []),
      listOlderMessages: vi.fn<() => unknown[]>(() => []),
      listMessagesByStreamSessionId: vi.fn<() => unknown[]>(() => []),
      // session:getMessageEvents 展开懒拉：按 messageId 点查消息行（默认不存在）
      getMessage: vi.fn<() => unknown>(() => null),
    },
    eventsRepoMocks: {
      listEventsByMessage: vi.fn<() => unknown[]>(() => []),
      // 事件裁剪（2026-09-25 C 方案）：getMessages/loadOlder 经 buildEventsByMessage
      // 走批量全量查询 + 压缩快照回填（mock 边界；投影/裁剪/压缩规则由
      // events-pruning.test.ts + event-compaction.test.ts 对真实 DB 锁定）
      listEventsForMessages: vi.fn<() => unknown>(() => new Map()),
      countEventsByMessage: vi.fn<() => unknown>(() => new Map()),
      // 生产端聚合快照（2026-12-27 Task 6）：coveredThroughSeq 取压缩前原始最大 seq
      maxEventSeqByMessage: vi.fn<() => unknown>(() => new Map()),
    },
    compactionMocks: {
      backfillCompactSnapshots: vi.fn<() => unknown>(() => new Map()),
    },
    exporterMocks: {
      formatRoomToMarkdown: vi.fn<(...args: unknown[]) => string>(() => '# 导出内容'),
      renderSubMessage: vi.fn<(...args: unknown[]) => string>(() => '**子消息**'),
    },
    agentCrudMocks: {
      listMembers: vi.fn<() => unknown[]>(() => []),
      getAgentDefinition: vi.fn<() => unknown>(() => null),
    },
    workspaceCrudMocks: {
      listWorkspaces: vi.fn<() => unknown[]>(() => []),
    },
    // 删除守卫是 session:delete 的 DB 边界（真实 SQL 语义由 session-delete-guard.test.ts
    // 对真实 SQLite 锁定，此处 mock 边界）；Task 17 spec §5.4
    tasksRepoMocks: {
      assertSessionDeletable: vi.fn<() => void>(() => undefined),
    },
  };
});

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// session-ops 整体打桩，但 NoDefaultAgentError 用真实类（错误形状保真——
// handler 错误传播测试抛真类，同时锁「op 模块导出该类」契约）
vi.mock('../../src/main/im/session-ops', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/im/session-ops')>();
  return {
    ...sessionOpsMocks,
    NoDefaultAgentError: actual.NoDefaultAgentError,
  };
});
vi.mock('../../src/main/im/session-service', () => sessionServiceMocks);
vi.mock('../../src/main/storage/sessions/repo', () => sessionsRepoMocks);
vi.mock('../../src/main/storage/messages/repo', () => messagesRepoMocks);
vi.mock('../../src/main/storage/messages/events-repo', () => eventsRepoMocks);
// C 方案：压缩快照模块是 getMessages 读路径的 DB 边界（真实规则由
// event-compaction.test.ts 对真实 SQLite 锁定，此处 mock 边界）。
// 回填是 DB 边界桩；纯函数 compactEventDeltas 保留真实实现（生产端聚合快照
// 管线复用同一压缩语义，见 2026-12-27 Task 6 设计 §G.2.13）。
vi.mock('../../src/main/storage/messages/event-compaction', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/main/storage/messages/event-compaction')>();
  return {
    ...actual,
    backfillCompactSnapshots: compactionMocks.backfillCompactSnapshots,
  };
});
vi.mock('../../src/main/im/markdown-exporter', () => exporterMocks);
vi.mock('../../src/main/agent/crud', () => agentCrudMocks);
vi.mock('../../src/main/workspace/crud', () => workspaceCrudMocks);
vi.mock('../../src/main/storage/tasks/repo', () => tasksRepoMocks);
vi.mock('../../src/main/storage/sessions/remote-bindings', () => remoteBindingsMocks);
vi.mock('../../src/main/im/remote-session-summary', () => remoteSummaryMocks);

import {
  registerSessionIpcHandlers,
  REMOTE_STOP_WAIT_MS,
  sanitizeMessageContext,
  setRemoteSessionHooks,
} from '../../src/main/im/session.ipc.handlers';
import { SESSION_ERROR_TEXT } from '../../src/main/hub/session-server';
import { SESSION_SEND_BODY_MAX } from '../../src/main/hub/session-wire';
import { NoDefaultAgentError } from '../../src/main/im/session-ops';
import { logger } from '../../src/main/logger';
import type { SessionRow } from '../../src/main/storage/sessions/repo';
import type { MessageRow } from '../../src/main/storage/messages/repo';

/** 复用的 SessionRow fixture */
const sessionRow: SessionRow = {
  id: 'sess-1',
  workspaceId: 'ws-1',
  title: '调试会话',
  titleAuto: false,
  kind: 'chat',
  settingsJson: null,
  createdAt: 1,
  updatedAt: 1,
  lastMessageAt: 123,
  pinnedAt: null,
  groupId: null,
  sessionType: null,
  teamId: null,
};

/** 复用的 MessageRow fixture（agent 消息，sender 为 bot userId） */
const msgRow: MessageRow = {
  id: 'msg-1',
  sessionId: 'sess-1',
  sender: '@bot.helper:home',
  eventType: 'm.room.message',
  body: '你好',
  streamSessionId: null,
  parentStreamSessionId: null,
  segmentOf: null,
  segmentIndex: null,
  status: 'done',
  source: 'local',
  workspaceId: 'ws-1',
  taskId: null,
  contextJson: null,
  createdAt: 100,
  updatedAt: 100,
  rowId: 7,
};

/** 截出从 `name(` 起按圆括号计数到闭合的整段调用文本；找不到 → 空串 */
function extractCallExpression(src: string, name: string): string {
  const at = src.indexOf(`${name}(`);
  if (at < 0) return '';
  const open = at + name.length;
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '(') depth += 1;
    else if (src[i] === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(at, i + 1);
    }
  }
  return '';
}

beforeEach(() => {
  ipcHandlers.clear();
  Object.values(sessionOpsMocks).forEach((m) => m.mockClear());
  Object.values(sessionServiceMocks).forEach((m) => m.mockClear());
  Object.values(sessionsRepoMocks).forEach((m) => m.mockClear());
  Object.values(messagesRepoMocks).forEach((m) => m.mockClear());
  Object.values(eventsRepoMocks).forEach((m) => m.mockClear());
  // maxEventSeqByMessage 只在终态快照分片内同步调用（流式快照直接取后读原始事件
  // 最大真实 seq）——once 队列会跨用例泄漏，这里显式 reset 回空 Map；
  // listEventsForMessages 需支持按入参条件返回（流式快照用例既查 fullIds=[] 又查
  // 流式快照原始事件），同样 reset 回默认空 Map 防止实现残留
  eventsRepoMocks.maxEventSeqByMessage.mockReset();
  eventsRepoMocks.maxEventSeqByMessage.mockReturnValue(new Map());
  eventsRepoMocks.listEventsForMessages.mockReset();
  eventsRepoMocks.listEventsForMessages.mockReturnValue(new Map());
  // once 队列会跨用例泄漏（mockClear 只清调用记录）——压缩快照 mock 全量 reset
  compactionMocks.backfillCompactSnapshots.mockReset();
  compactionMocks.backfillCompactSnapshots.mockReturnValue(new Map());
  Object.values(exporterMocks).forEach((m) => m.mockClear());
  Object.values(agentCrudMocks).forEach((m) => m.mockClear());
  Object.values(workspaceCrudMocks).forEach((m) => m.mockClear());
  Object.values(tasksRepoMocks).forEach((m) => m.mockClear());
  Object.values(remoteBindingsMocks).forEach((m) => m.mockClear());
  remoteBindingsMocks.isRemoteBoundSession.mockReset();
  remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => false);
  remoteBindingsMocks.getRemoteBinding.mockReset();
  remoteBindingsMocks.getRemoteBinding.mockImplementation(() => null);
  Object.values(remoteSummaryMocks).forEach((m) => m.mockClear());
  vi.mocked(logger.warn).mockClear();
  setRemoteSessionHooks(null);
  registerSessionIpcHandlers();
});

describe('session/ipc.handlers 注册', () => {
  it('注册全部 session: 通道（含 createQuick/createCollab，泛化 create 退役）', () => {
    const expected = [
      'session:list',
      'session:get',
      'session:createQuick',
      'session:createCollab',
      'session:createRemote',
      'session:rename',
      'session:delete',
      'session:send',
      'session:getMessages',
      'session:loadOlder',
      'session:getMessageEvents',
      'session:exportMessages',
      'session:setRemoteViewed',
    ];
    for (const ch of expected) expect(ipcHandlers.has(ch), ch).toBe(true);
    // 泛化 session:create 退役零残留锁（spec §5）
    expect(ipcHandlers.has('session:create')).toBe(false);
  });
});

describe('session:list handler', () => {
  it('委托 session-ops.getSessionsForWorkspace(workspaceId) 并原样回传', async () => {
    sessionOpsMocks.getSessionsForWorkspace.mockReturnValueOnce([{ id: 'sess-1' }]);
    const res = await ipcHandlers.get('session:list')!({} as never, 'ws-1');
    expect(sessionOpsMocks.getSessionsForWorkspace).toHaveBeenCalledWith('ws-1');
    expect(res).toEqual([{ id: 'sess-1' }]);
  });

  it('workspaceId 缺省时透传 undefined（全量会话）', async () => {
    await ipcHandlers.get('session:list')!({} as never, undefined);
    expect(sessionOpsMocks.getSessionsForWorkspace).toHaveBeenCalledWith(undefined);
  });
});

describe('session:get handler', () => {
  it('返回 { session, members }（getSession + getSessionMembersInfo）；vision 字段透传（多模态 spec §8）', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(sessionRow);
    sessionOpsMocks.getSessionMembersInfo.mockReturnValueOnce([
      { instanceId: 'inst-1', agentName: '小助手', isLeader: true, vision: true },
    ]);
    const res = await ipcHandlers.get('session:get')!({} as never, 'sess-1');
    expect(sessionsRepoMocks.getSession).toHaveBeenCalledWith('sess-1');
    expect(sessionOpsMocks.getSessionMembersInfo).toHaveBeenCalledWith('sess-1');
    expect(res).toEqual({
      session: sessionRow,
      members: [{ instanceId: 'inst-1', agentName: '小助手', isLeader: true, vision: true }],
    });
  });

  it('会话不存在时抛错（renderer 收到明确错误）', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(null);
    await expect(
      ipcHandlers.get('session:get')!({} as never, 'sess-404'),
    ).rejects.toThrow('会话不存在');
  });
});

describe('session:createQuick handler', () => {
  it('委托 session-ops.createQuickSession(workspaceId) 并返回 SessionSummary', async () => {
    sessionOpsMocks.createQuickSession.mockReturnValueOnce({
      ...sessionRow, id: 'sess-quick', title: '新会话', titleAuto: true, lastMessageAt: null,
    });
    sessionOpsMocks.getSessionMembersInfo.mockReturnValueOnce([
      { instanceId: 'inst-default', agentName: '默认Agent', iconEmoji: '🤖', isLeader: true, lastRunning: true, vision: false },
    ]);

    const res = await ipcHandlers.get('session:createQuick')!({} as never, 'ws-1');

    expect(sessionOpsMocks.createQuickSession).toHaveBeenCalledWith('ws-1');
    // 返回 SessionSummary（id/titleAuto/members 齐全——renderer 直接消费）
    // 四个 spec 2026-10-22 新字段全量锁：建会返回即未置顶/未分组，groupName 恒 null
    expect(res).toEqual({
      id: 'sess-quick',
      workspaceId: 'ws-1',
      title: '新会话',
      titleAuto: true,
      kind: 'chat',
      lastMessageAt: null,
      pinnedAt: null,
      groupId: null,
      groupName: null,
      sessionType: null,
      // 生命周期三字段（spec 2026-11-13-task-human-loop-lifecycle §5.4）：
      // 建会返回恒中性值（新会话不可能已有活跃任务关联）
      delegationRole: null,
      readOnly: false,
      taskId: null,
      // 团队归属（2026-12-01 团队作用域设计 §6.2）：建会时刻按 row.teamId 透传，
      // 团队名点查——mock 的 lookupTeamName 恒 null（快速会话 teamId 本就为 null）
      teamId: null,
      teamName: null,
      // 远端会话 · 步 1 任务 6：本地会话 remote 投影为 null
      remote: null,
      members: [
        { instanceId: 'inst-default', agentName: '默认Agent', iconEmoji: '🤖', isLeader: true, lastRunning: true, vision: false },
      ],
    });
  });

  it('无默认 agent：NoDefaultAgentError 原样传播（message 含 NO_DEFAULT_AGENT）', async () => {
    sessionOpsMocks.createQuickSession.mockImplementationOnce(() => {
      throw new NoDefaultAgentError('ws-1');
    });
    await expect(
      ipcHandlers.get('session:createQuick')!({} as never, 'ws-1'),
    ).rejects.toThrow('NO_DEFAULT_AGENT');
  });
});

describe('session:createCollab handler', () => {
  it('委托 createCollabSession(workspaceId, title, target) 并返回 SessionSummary', async () => {
    sessionOpsMocks.createCollabSession.mockReturnValueOnce({
      ...sessionRow, id: 'sess-collab', title: '规划评审', titleAuto: false, lastMessageAt: null,
    });

    const target = { type: 'agent' as const, instanceId: 'inst-7' };
    const res = await ipcHandlers.get('session:createCollab')!({} as never, 'ws-1', '规划评审', target);

    expect(sessionOpsMocks.createCollabSession).toHaveBeenCalledWith('ws-1', '规划评审', target);
    expect(res).toMatchObject({ id: 'sess-collab', title: '规划评审', titleAuto: false });
  });

  it('title undefined 归一为 null 透传（留空/占位判定收敛在 session-ops）', async () => {
    sessionOpsMocks.createCollabSession.mockReturnValueOnce({ ...sessionRow, lastMessageAt: null });
    const target = { type: 'team' as const, teamId: 'team-1' };

    await ipcHandlers.get('session:createCollab')!({} as never, 'ws-1', undefined, target);

    expect(sessionOpsMocks.createCollabSession).toHaveBeenCalledWith('ws-1', null, target);
  });

  it('session-ops 错误（如团队不存在）原样传播，零兜底吞错', async () => {
    sessionOpsMocks.createCollabSession.mockImplementationOnce(() => {
      throw new Error('团队不存在: team-404');
    });
    await expect(
      ipcHandlers.get('session:createCollab')!({} as never, 'ws-1', null, {
        type: 'team',
        teamId: 'team-404',
      }),
    ).rejects.toThrow('团队不存在');
  });
});

describe('session:createRemote handler（远端会话步 3）', () => {
  it('委托注入的 createRemote(input)（五参原样收进 input）并返回 SessionSummary', async () => {
    const createRemote = vi.fn<(input: unknown) => Promise<SessionRow>>(async () => ({
      ...sessionRow,
      id: 'sess-remote',
      title: '新会话',
      titleAuto: true,
    }));
    registerSessionIpcHandlers({ createRemote });

    const target = { type: 'agent' as const, instanceId: 'inst-7' };
    const res = await ipcHandlers.get('session:createRemote')!(
      {} as never,
      'ws-1',
      undefined,
      target,
      'node-b',
      'g-1',
    );

    expect(createRemote).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      title: undefined,
      target,
      nodeId: 'node-b',
      groupId: 'g-1',
    });
    expect(res).toMatchObject({ id: 'sess-remote', title: '新会话' });
  });

  it('createRemote 抛错（复核 / hub 失败的人话原话）原样传播', async () => {
    const createRemote = vi.fn<(input: unknown) => Promise<SessionRow>>(async () => {
      throw new Error('所选节点不在线');
    });
    registerSessionIpcHandlers({ createRemote });
    await expect(
      ipcHandlers.get('session:createRemote')!(
        {} as never,
        'ws-1',
        undefined,
        { type: 'agent', instanceId: 'inst-7' },
        'node-b',
        'g-1',
      ),
    ).rejects.toThrow('所选节点不在线');
  });

  it('未注入 createRemote（远端建会通道未装配）→ 人话拒绝', async () => {
    // beforeEach 已按无参注册：opts.createRemote 缺省
    await expect(
      ipcHandlers.get('session:createRemote')!(
        {} as never,
        'ws-1',
        undefined,
        { type: 'agent', instanceId: 'inst-7' },
        'node-b',
        'g-1',
      ),
    ).rejects.toThrow('远端会话通道未装配');
  });
});

describe('session:rename handler', () => {
  it('委托 session-ops.renameSession(id, title) 并回传 { ok: true }', async () => {
    const res = await ipcHandlers.get('session:rename')!({} as never, 'sess-1', '新名字');
    expect(sessionOpsMocks.renameSession).toHaveBeenCalledWith('sess-1', '新名字');
    expect(res).toEqual({ ok: true });
  });
});

describe('session:delete handler', () => {
  it('委托 session-ops.deleteSessionOp(id) 并回传 { ok: true }', async () => {
    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-1');
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-1');
    expect(res).toEqual({ ok: true });
  });

  it('删除前先过活动任务守卫（assertSessionDeletable，spec §5.4）', async () => {
    await ipcHandlers.get('session:delete')!({} as never, 'sess-1');
    expect(tasksRepoMocks.assertSessionDeletable).toHaveBeenCalledTimes(1);
    expect(tasksRepoMocks.assertSessionDeletable).toHaveBeenCalledWith('sess-1');
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-1');
  });

  it('守卫抛错（活动任务关联）原样传播且不触达 deleteSessionOp', async () => {
    tasksRepoMocks.assertSessionDeletable.mockImplementationOnce(() => {
      throw new Error('任务进行中，请先取消或完结');
    });
    await expect(
      ipcHandlers.get('session:delete')!({} as never, 'sess-active'),
    ).rejects.toThrow('任务进行中，请先取消或完结');
    expect(sessionOpsMocks.deleteSessionOp).not.toHaveBeenCalled();
  });

  it('deleteSessionOp 抛错原样传播', async () => {
    sessionOpsMocks.deleteSessionOp.mockImplementationOnce(() => {
      throw new Error('解散失败');
    });
    await expect(
      ipcHandlers.get('session:delete')!({} as never, 'sess-x'),
    ).rejects.toThrow('解散失败');
  });

  // ── 2026-12-19 解散会话真正删数据（设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md
  // §5.4 / 附录 C2）：删前先停该会话的活跃流与在途链（RouterService.stopAll）。停流入口不在 im/ 里
  // 直接取，经 opts.stopSessionStreams 由 ipc/index.ts 装配时注入——im/ 不依赖
  // agent/router-bootstrap，不新增值导入环。

  it('删除前先停该会话的活跃流（stopSessionStreams），守卫拒绝时不停', async () => {
    const stopSessionStreams = vi.fn<(sessionId: string) => void>();
    registerSessionIpcHandlers({ stopSessionStreams });

    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-1');
    expect(res).toEqual({ ok: true });
    // 守卫 → 停流 → 删会话：停流一次、同一个会话 id、排在守卫之后与删会话之前
    expect(stopSessionStreams).toHaveBeenCalledTimes(1);
    expect(stopSessionStreams).toHaveBeenCalledWith('sess-1');
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-1');
    const guardAt = tasksRepoMocks.assertSessionDeletable.mock.invocationCallOrder[0]!;
    const stopAt = stopSessionStreams.mock.invocationCallOrder[0]!;
    const deleteAt = sessionOpsMocks.deleteSessionOp.mock.invocationCallOrder[0]!;
    expect(guardAt).toBeLessThan(stopAt);
    expect(stopAt).toBeLessThan(deleteAt);

    // 守卫拒绝：不停流、不删（有关联任务的会话连流都不碰）
    tasksRepoMocks.assertSessionDeletable.mockImplementationOnce(() => {
      throw new Error('任务进行中，请先取消或完结');
    });
    stopSessionStreams.mockClear();
    await expect(
      ipcHandlers.get('session:delete')!({} as never, 'sess-active'),
    ).rejects.toThrow('任务进行中，请先取消或完结');
    expect(stopSessionStreams).not.toHaveBeenCalled();
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledTimes(1);

    // 停不住就不删：停流抛错原样传播，不触达 deleteSessionOp
    stopSessionStreams.mockImplementationOnce(() => {
      throw new Error('停止失败');
    });
    await expect(
      ipcHandlers.get('session:delete')!({} as never, 'sess-stuck'),
    ).rejects.toThrow('停止失败');
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledTimes(1);
  });

  it('未注入 stopSessionStreams（RouterService 未启动的装配）照常删除', async () => {
    // beforeEach 已按无参注册：opts 缺省 = 没有停流入口，守卫与删除照旧
    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-1');
    expect(res).toEqual({ ok: true });
    expect(tasksRepoMocks.assertSessionDeletable).toHaveBeenCalledWith('sess-1');
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-1');
  });

  // ── 远端会话步 3（设计 docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.4，
  // 评审修复轮 1 裁定）：删除 direct 会话先**有界等待**引擎 stop 落定（上限
  // REMOTE_STOP_WAIT_MS，到点未落定照删）再删本地数据，只对 origin='direct' 的绑定做；
  // 拒绝静默吞掉。此前 fire-and-forget 的写法生产恒为空操作（同步删行让引擎预检在首个
  // await 后读到 null）。hooks.stop 经装配注入（ipc/index.ts 接引擎）。

  it('direct 绑定 → 删除先等 hooks.stop 落定再删（stop 先于 deleteSessionOp）', async () => {
    const stop = vi.fn<(sessionId: string) => Promise<void>>(async () => undefined);
    setRemoteSessionHooks({
      prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
      send: vi.fn<(sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>>(async () => ({})),
      setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
      stop,
    });
    remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => true);
    remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => ({
      sessionId: 'sess-remote',
      origin: 'direct',
      gone: false,
    }));

    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-remote');
    expect(res).toEqual({ ok: true });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledWith('sess-remote');
    // 有界等待：stop 落定之后才删（await 语义——stop 的调用先于删除登记）
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-remote');
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
      sessionOpsMocks.deleteSessionOp.mock.invocationCallOrder[0]!,
    );
    setRemoteSessionHooks(null);
  });

  it('origin=delegation 的跟踪会话 → 不发 session.stop、照删（删本地镜像不杀对端回合）', async () => {
    const stop = vi.fn<(sessionId: string) => Promise<void>>(async () => undefined);
    setRemoteSessionHooks({
      prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
      send: vi.fn<(sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>>(async () => ({})),
      setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
      stop,
    });
    remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => true);
    remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => ({
      sessionId: 'sess-delegation',
      origin: 'delegation',
      gone: false,
    }));

    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-delegation');
    expect(res).toEqual({ ok: true });
    expect(stop).not.toHaveBeenCalled();
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-delegation');
    setRemoteSessionHooks(null);
  });

  it('stop 永不落定 → 假计时器推进到上限后删除照常完成（评审 Critical 1 的有界等待锁）', async () => {
    vi.useFakeTimers();
    try {
      let releaseStop: (() => void) | null = null;
      const stop = vi.fn<(sessionId: string) => Promise<void>>(
        () =>
          new Promise<void>((resolve) => {
            releaseStop = resolve; // 永不调用——stop 挂起不落定
          }),
      );
      setRemoteSessionHooks({
        prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
        send: vi.fn<(sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>>(async () => ({})),
        setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
        stop,
      });
      remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => true);
      remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => ({
        sessionId: 'sess-remote',
        origin: 'direct',
        gone: false,
      }));

      const handler = ipcHandlers.get('session:delete')!({} as never, 'sess-remote') as Promise<unknown>;
      // 上限未到：删除还没走
      await vi.advanceTimersByTimeAsync(REMOTE_STOP_WAIT_MS - 1);
      expect(sessionOpsMocks.deleteSessionOp).not.toHaveBeenCalled();
      // 到上限：放行删除（尽力而为的边界——照删）
      await vi.advanceTimersByTimeAsync(1);
      await handler;
      expect(releaseStop).not.toBeNull();
      expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-remote');
      expect(stop).toHaveBeenCalledTimes(1);
      setRemoteSessionHooks(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop 拒绝 → 吞掉、照删（不冒 unhandled rejection、不中断删除）', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      setRemoteSessionHooks({
        prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
        send: vi.fn<(sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>>(async () => ({})),
        setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
        stop: vi.fn<(sessionId: string) => Promise<void>>(async () => {
          throw new Error('节点离线，恢复后可继续发送');
        }),
      });
      remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => true);
      remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => ({
        sessionId: 'sess-remote',
        origin: 'direct',
        gone: false,
      }));

      const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-remote');
      expect(res).toEqual({ ok: true });
      expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-remote');
      // 让拒绝路径的微任务走完（有界等待内部已吞——不得冒 unhandled rejection）
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      setRemoteSessionHooks(null);
    }
  });

  it('绑定行 gone（对端会话早没了）/ 无绑定行 → 不发 session.stop', async () => {
    const stop = vi.fn<(sessionId: string) => Promise<void>>(async () => undefined);
    setRemoteSessionHooks({
      prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => undefined),
      send: vi.fn<(sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>>(async () => ({})),
      setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
      stop,
    });
    remoteBindingsMocks.isRemoteBoundSession.mockImplementation(() => true);
    remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => ({
      sessionId: 'sess-remote',
      origin: 'direct',
      gone: true,
    }));
    await ipcHandlers.get('session:delete')!({} as never, 'sess-remote');
    expect(stop).not.toHaveBeenCalled();

    // 无绑定行（本机会话）
    remoteBindingsMocks.getRemoteBinding.mockImplementation((_sessionId: string) => null);
    await ipcHandlers.get('session:delete')!({} as never, 'sess-1');
    expect(stop).not.toHaveBeenCalled();
    setRemoteSessionHooks(null);
  });

  it('装配源码锁：ipc/index.ts 给 session:delete 注入停流回调（RouterService.stopAll），im/ 不直连 router-bootstrap', () => {
    // ipc/index.ts 没有测试入口（Electron 装配），照 journal/ipc.handlers.test.ts 的 boot 接线
    // 源码锁先例做源码扫描：停流回调那一行被无声删掉时此用例红——上面的用例只锁处理器
    // 认得这个入口，锁不住装配处真的注入了它。
    // 回调在两处注册调用的上方装配成一个常量（终审修复 D2：删除工作空间也经它逐会话停流），
    // 注入时写简写属性 `{ stopSessionStreams }`——所以这里查的是名字，不再是 `名字:`
    const ipcSrc = fsSync.readFileSync(path.join(__dirname, '../../src/main/ipc/index.ts'), 'utf-8');
    const defineAt = ipcSrc.indexOf('const stopSessionStreams = (sessionId: string): void => {');
    expect(defineAt).toBeGreaterThan(-1);
    const definition = ipcSrc.slice(defineAt, ipcSrc.indexOf('};', defineAt));
    expect(definition).toContain('getRouterService()?.stopAll(sessionId)');
    const callAt = ipcSrc.indexOf('registerSessionIpcHandlers({');
    expect(callAt).toBeGreaterThan(defineAt);
    const call = ipcSrc.slice(callAt, ipcSrc.indexOf('});', callAt));
    expect(call).toContain('stopSessionStreams');
    // 附录 C2：停流经装配注入，im/ 不依赖 agent/router-bootstrap（值导入环零新增）——只看导入
    // 语句的形态，注释里提到它不算
    const handlersSrc = fsSync.readFileSync(
      path.join(__dirname, '../../src/main/im/session.ipc.handlers.ts'),
      'utf-8',
    );
    expect(handlersSrc).not.toMatch(/(?:from|import)\s*\(?\s*['"][^'"]*router-bootstrap['"]/);
  });
});

describe('session:send handler', () => {
  it('委托 session-service.sendUserMessage({ sessionId, body, mentionedInstanceIds })', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', '你好', ['inst-1']);
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: '你好',
      mentionedInstanceIds: ['inst-1'],
    });
  });

  it('mentionedInstanceIds 缺省时传 undefined', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', '你好');
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: '你好',
      mentionedInstanceIds: undefined,
    });
  });

  // === v2.11 上下文护栏契约锁（审查 Important 补全）===
  // 契约：session:send 第 4 参 context 只在 skills/files 均为数组时透传；
  //       畸形载荷降级 undefined 不拒整条消息。
  it('合法 context（skills/files 均为数组） → 原样透传给 sendUserMessage', async () => {
    const ctx = { skills: [{ slug: 's', name: 'n' }], files: [{ path: 'a/b.ts' }] };
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, ctx);
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: 'hi',
      mentionedInstanceIds: undefined,
      context: ctx,
    });
  });

  it('空 context（skills:[], files:[]）→ 原样透传（不降级；合法空集）', async () => {
    const ctx = { skills: [], files: [] };
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, ctx);
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: 'hi',
      mentionedInstanceIds: undefined,
      context: ctx,
    });
  });

  it('畸形 context（null） → 降级为 undefined（不传 context 字段），消息不拒', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, null);
    const callArgs = sessionServiceMocks.sendUserMessage.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('context');
    expect(callArgs.body).toBe('hi');
  });

  it('畸形 context（skills 非数组） → 降级为 undefined', async () => {
    const bad = { skills: 'not-array', files: [] };
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, bad);
    const callArgs = sessionServiceMocks.sendUserMessage.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('context');
  });

  it('畸形 context（files 非数组） → 降级为 undefined', async () => {
    const bad = { skills: [], files: 42 };
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, bad);
    const callArgs = sessionServiceMocks.sendUserMessage.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('context');
  });

  it('畸形 context（字符串/数字等非对象） → 降级为 undefined', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, 'oops');
    const callArgs = sessionServiceMocks.sendUserMessage.mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('context');
  });

  it('畸形 context 不阻塞消息（消息正常入 sendUserMessage 路径）', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, { skills: null, files: [] });
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sessionServiceMocks.sendUserMessage.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-1',
      body: 'hi',
    });
  });

  // === I5 契约锁（终审修复）：元素级畸形剔除，保合法元素 ===
  // 缺陷：isMessageContextShape 只验 skills/files 是数组——畸形元素（如
  // skills:[123]）直达 expander 的 s.slug.includes / path.isAbsolute 抛
  // TypeError，routeUserChat 顶层 catch 吃掉 → 消息落库不派发且无反馈。
  it('I5：混合元素 context → 畸形元素剔除后透传（合法项保留，消息照常派发）', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, {
      skills: [123, null, { slug: 's', name: 'n' }, { slug: 'bad' }],
      files: [456, {}, { path: 'a/b.ts' }],
    });
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: 'hi',
      mentionedInstanceIds: undefined,
      context: {
        skills: [{ slug: 's', name: 'n' }],
        files: [{ path: 'a/b.ts' }],
      },
    });
  });

  it('I5：全部元素畸形 → 空集 context 透传（仍派发，不整体降级）', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', 'hi', undefined, {
      skills: [123],
      files: [456],
    });
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: 'hi',
      mentionedInstanceIds: undefined,
      context: { skills: [], files: [] },
    });
  });
});

/**
 * sanitizeMessageContext 契约锁（I5：外层形状 + 元素级校验双关）：
 *   - 外层：null / 非对象 / 缺 skills / 缺 files / 任一非数组 → undefined
 *   - 元素：skills 项需 {slug,name} 均 string、files 项需 {path:string}——
 *     畸形元素剔除保合法元素（expander 的 includes/isAbsolute 对非字符串
 *     元素会 TypeError，绝不能放行）
 *   - 外层 extra 字段不参与判断（透传宽容，未来扩展字段不破坏兼容）
 */
describe('sanitizeMessageContext 契约锁（I5 元素级）', () => {
  it('合法空集 { skills: [], files: [] } → 原样（合法空集不降级）', () => {
    expect(sanitizeMessageContext({ skills: [], files: [] })).toEqual({ skills: [], files: [] });
  });

  it('合法非空集 → 元素原样保留', () => {
    expect(
      sanitizeMessageContext({ skills: [{ slug: 's', name: 'n' }], files: [{ path: 'p' }] }),
    ).toEqual({ skills: [{ slug: 's', name: 'n' }], files: [{ path: 'p' }] });
  });

  it('混合 skills 元素：剔除非对象 / 数字 / null / 缺 name，保留 {slug,name} 完整项', () => {
    expect(
      sanitizeMessageContext({
        skills: [123, null, 'x', { slug: 'a' }, { name: 'b' }, { slug: 'c', name: 'C', extra: 1 }],
        files: [],
      }),
    ).toEqual({ skills: [{ slug: 'c', name: 'C', extra: 1 }], files: [] });
  });

  it('混合 files 元素：剔除非对象 / 数字 / 缺 path / path 非字符串', () => {
    expect(
      sanitizeMessageContext({
        skills: [],
        files: [456, null, {}, { path: 789 }, { path: 'ok.ts', extra: 2 }],
      }),
    ).toEqual({ skills: [], files: [{ path: 'ok.ts', extra: 2 }] });
  });

  it('null / undefined / 非对象（字符串/数字/布尔/数组） → undefined', () => {
    expect(sanitizeMessageContext(null)).toBeUndefined();
    expect(sanitizeMessageContext(undefined)).toBeUndefined();
    expect(sanitizeMessageContext('x')).toBeUndefined();
    expect(sanitizeMessageContext(42)).toBeUndefined();
    expect(sanitizeMessageContext(true)).toBeUndefined();
    expect(sanitizeMessageContext([])).toBeUndefined();
  });

  it('缺 skills / 缺 files / 任一非数组 → undefined', () => {
    expect(sanitizeMessageContext({ files: [] })).toBeUndefined();
    expect(sanitizeMessageContext({ skills: [] })).toBeUndefined();
    expect(sanitizeMessageContext({ skills: 'x', files: [] })).toBeUndefined();
    expect(sanitizeMessageContext({ skills: [], files: 42 })).toBeUndefined();
  });

  it('外层 extra 字段不参与判断（透传宽容）→ 外层字段原样', () => {
    expect(sanitizeMessageContext({ skills: [], files: [], extra: 1 })).toEqual({
      skills: [],
      files: [],
      extra: 1,
    });
  });

  // === 多模态 Task 5：images 可选字段（元素级过滤 + 上限 6，spec §6） ===

  it('合法 images（2 张）元素原样保留（含元素 extra 字段）', () => {
    expect(
      sanitizeMessageContext({
        skills: [],
        files: [],
        images: [
          { path: '.momo/assets/ab.png', w: 100, h: 50 },
          { path: 'pics/cd.jpg', w: 80, h: 60, extra: 3 },
        ],
      }),
    ).toEqual({
      skills: [],
      files: [],
      images: [
        { path: '.momo/assets/ab.png', w: 100, h: 50 },
        { path: 'pics/cd.jpg', w: 80, h: 60, extra: 3 },
      ],
    });
  });

  it('7 张合法 images 截断为前 6 张（单条消息上限）', () => {
    const images = Array.from({ length: 7 }, (_, i) => ({ path: `img${i}.png`, w: 1, h: 1 }));
    const r = sanitizeMessageContext({ skills: [], files: [], images });
    expect(r?.images).toHaveLength(6);
    expect(r?.images?.[5]).toEqual({ path: 'img5.png', w: 1, h: 1 });
  });

  it('畸形 images 元素剔除：空 path / w=0 / 负 h / 非整数 w / 非对象，合法项保留', () => {
    const r = sanitizeMessageContext({
      skills: [],
      files: [],
      images: [
        { path: '', w: 10, h: 10 },
        { path: 'a.png', w: 0, h: 10 },
        { path: 'b.png', w: 10, h: -1 },
        { path: 'c.png', w: 1.5, h: 10 },
        { path: 'd.png', w: 10 },
        42,
        null,
        { path: 'ok.png', w: 3, h: 4 },
      ],
    });
    expect(r?.images).toEqual([{ path: 'ok.png', w: 3, h: 4 }]);
  });

  it('images 非数组 → 字段剔除为缺省（不透传垃圾），skills/files 流不受影响', () => {
    expect(sanitizeMessageContext({ skills: [], files: [], images: 'x' })).toEqual({
      skills: [],
      files: [],
    });
    expect(sanitizeMessageContext({ skills: [{ slug: 's', name: 'n' }], files: [], images: 42 })).toEqual({
      skills: [{ slug: 's', name: 'n' }],
      files: [],
    });
  });

  it('images 缺省 → 保持缺省（旧客户端形状零变化）', () => {
    expect(sanitizeMessageContext({ skills: [], files: [] })).toEqual({ skills: [], files: [] });
  });
});

describe('sanitizeMessageContext sessions（跨会话引用）', () => {
  it('合法 sessions 保留；畸形元素剔除；sessionId 空串剔除', () => {
    const out = sanitizeMessageContext({
      skills: [],
      files: [],
      sessions: [
        { sessionId: 's1', title: '会话一' },
        { sessionId: '', title: '空 id' },
        { sessionId: 42, title: '坏 id' },
        { title: '缺 id' },
        null,
      ],
    });
    expect(out?.sessions).toEqual([{ sessionId: 's1', title: '会话一' }]);
  });

  it('sessions 非数组 → 字段剔除（spread 透传陷阱回归锁）', () => {
    const out = sanitizeMessageContext({ skills: [], files: [], sessions: 'garbage' });
    expect(out?.sessions).toBeUndefined();
    expect(out).toEqual({ skills: [], files: [] });
  });

  it('缺省 sessions → 不产生字段（旧载荷形状不变）', () => {
    const out = sanitizeMessageContext({ skills: [], files: [] });
    expect(out).toEqual({ skills: [], files: [] });
  });
});

describe('sanitizeMessageContext folders（文件夹引用）', () => {
  it('合法 folders 保留并剥除首尾空白与尾斜杠', () => {
    const out = sanitizeMessageContext({
      skills: [],
      files: [],
      folders: [
        { path: 'backend/erp-order' },
        { path: 'docs/specs/' },
        { path: '  frontend/src///  ' },
      ],
    });
    expect(out?.folders).toEqual([
      { path: 'backend/erp-order' },
      { path: 'docs/specs' },
      { path: 'frontend/src' },
    ]);
  });

  it('剔除空串 / 纯空白 / `.` / `./` / 根斜杠 / 非对象 / path 非字符串元素，保留合法项', () => {
    const out = sanitizeMessageContext({
      skills: [],
      files: [],
      folders: [
        { path: '' },
        { path: '   ' },
        { path: '/' },
        { path: '///' },
        { path: '.' },
        { path: './' },
        { path: 123 },
        {},
        null,
        'backend',
        42,
        { path: 'valid/dir/' },
      ],
    });
    expect(out?.folders).toEqual([{ path: 'valid/dir' }]);
  });

  it('超过 10 个合法 folders 时上限截断至 10', () => {
    const folders = Array.from({ length: 12 }, (_, i) => ({ path: `dir-${i}/` }));
    const out = sanitizeMessageContext({ skills: [], files: [], folders });
    expect(out?.folders).toHaveLength(10);
    expect(out?.folders?.[0]).toEqual({ path: 'dir-0' });
    expect(out?.folders?.[9]).toEqual({ path: 'dir-9' });
  });

  it('folders 非数组 → 字段剔除且不连累 skills/files（spread 透传陷阱回归锁）', () => {
    const out = sanitizeMessageContext({
      skills: [{ slug: 's', name: 'n' }],
      files: [{ path: 'a.ts' }],
      folders: 'garbage',
    });
    expect(out?.folders).toBeUndefined();
    expect(out).toEqual({
      skills: [{ slug: 's', name: 'n' }],
      files: [{ path: 'a.ts' }],
    });

    const outNum = sanitizeMessageContext({ skills: [], files: [], folders: 42 });
    expect(outNum).toEqual({ skills: [], files: [] });
  });

  it('缺省 folders → 不产生字段（旧载荷形状不变）', () => {
    const out = sanitizeMessageContext({ skills: [], files: [] });
    expect(out).toEqual({ skills: [], files: [] });
  });

  it('session:send handler 透传清洗后的 folders 到 sendUserMessage', async () => {
    await ipcHandlers.get('session:send')!({} as never, 'sess-1', '', undefined, {
      skills: [],
      files: [],
      folders: [{ path: 'backend/erp-order/' }, { path: '.' }, null],
    });
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: '',
      mentionedInstanceIds: undefined,
      context: {
        skills: [],
        files: [],
        folders: [{ path: 'backend/erp-order' }],
      },
    });
  });
});

describe('session:getMessages handler', () => {
  it('返回 messages + 每条消息的 eventsByMessage（最近窗口走批量全量查询）', async () => {
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    eventsRepoMocks.listEventsForMessages.mockReturnValueOnce(
      new Map([['msg-1', [{ id: 'evt-1', messageId: 'msg-1', seq: 1 }]]]),
    );
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 1]]));
    const res = await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1');
    expect(messagesRepoMocks.listRecentMessagesBySession).toHaveBeenCalledWith('sess-1', 50);
    expect(eventsRepoMocks.listEventsForMessages).toHaveBeenCalledWith(['msg-1']);
    expect(res).toEqual({
      messages: [msgRow],
      eventsByMessage: { 'msg-1': [{ id: 'evt-1', messageId: 'msg-1', seq: 1 }] },
    });
  });

  it('更早/巨型消息经压缩快照回填为生产端快照（backfillCompactSnapshots 批量）', async () => {
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    // 单消息但事件数超 cap（巨型路径）→ msg-1 走生产端聚合快照（不进 eventsByMessage）
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 99999]]));
    eventsRepoMocks.maxEventSeqByMessage.mockReturnValueOnce(new Map([['msg-1', 99999]]));
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([[
        'msg-1',
        [{
          id: 'evt-c', messageId: 'msg-1', seq: 0,
          eventType: 'text_delta', payload: { delta: '压缩正文' }, createdAt: 1700000000000,
        }],
      ]]),
    );
    const res = await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1') as {
      messages: unknown[];
      eventsByMessage: Record<string, unknown>;
      streamSnapshots: Record<
        string,
        { coveredThroughSeq: number; firstCreatedAt: number | null; state: { segs: Array<{ kind: string; text?: string }> } }
      >;
    };
    expect(compactionMocks.backfillCompactSnapshots).toHaveBeenCalledWith(['msg-1']);
    expect(res.messages).toEqual([msgRow]);
    expect(res.eventsByMessage).toEqual({});
    const snap = res.streamSnapshots['msg-1'];
    expect(snap).toBeDefined();
    // coveredThroughSeq 取压缩前原始最大 seq（MAX(seq) 分组查询），不是压缩后锚点
    expect(snap!.coveredThroughSeq).toBe(99999);
    expect(snap!.firstCreatedAt).toBe(1700000000000);
    expect(snap!.state.segs.some((s) => s.kind === 'text' && s.text === '压缩正文')).toBe(true);
    expect(eventsRepoMocks.maxEventSeqByMessage).toHaveBeenCalledWith(['msg-1']);
  });

  // === I2 契约锁：getMessages / loadOlder 的 steer 事件 egress 剥离 context ===
  // DB 侧（events-repo 直读）保留 context 供 resume 重建；wire 侧（renderer
  // 拉历史）不得携带 ExpandedContext 全文。此处 events-repo 是 mock（边界），
  // 投影本身走真实 event-projection 模块（momo-test-rules：mock 收窄 IO 边界）。
  it('I2：getMessages 返回的 steer 事件无 context 字段（wire 投影剥离）', async () => {
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    eventsRepoMocks.listEventsForMessages.mockReturnValueOnce(
      new Map([
        [
          'msg-1',
          [
            {
              id: 'evt-steer',
              messageId: 'msg-1',
              seq: 2,
              eventType: 'steer',
              payload: { body: '补充', context: { skills: [{ slug: 's', name: 'n', body: '全文' }], files: [] } },
            },
            { id: 'evt-text', messageId: 'msg-1', seq: 3, eventType: 'text_delta', payload: { delta: 'x' } },
          ],
        ],
      ]),
    );
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 2]]));
    const res = await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1');
    const events = (res as { eventsByMessage: Record<string, Array<{ eventType: string; payload: Record<string, unknown> }>> }).eventsByMessage['msg-1']!;
    const steer = events.find((e) => e.eventType === 'steer');
    expect(steer).toBeDefined();
    expect(steer!.payload.body).toBe('补充');
    // 修复前：withEvents 原样回传 → context 全文回流 renderer → 红
    expect(steer!.payload).not.toHaveProperty('context');
    // 非 steer 事件不受投影影响
    expect(events.find((e) => e.eventType === 'text_delta')!.payload).toEqual({ delta: 'x' });
  });

  it('I2：loadOlder 同款剥离（两处 egress 共用投影，防漂移）', async () => {
    messagesRepoMocks.listOlderMessages.mockReturnValueOnce([msgRow]);
    // loadOlder 全量窗口恒 0 → steer 事件经压缩快照批量回填返回
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([
        [
          'msg-1',
          [
            {
              id: 'evt-steer-2',
              messageId: 'msg-1',
              seq: 1,
              eventType: 'steer',
              payload: { body: 'b', context: { skills: [], files: [{ path: 'a', content: 'c' }] } },
            },
          ],
        ],
      ]),
    );
    const res = await ipcHandlers.get('session:loadOlder')!({} as never, 'sess-1', { createdAt: 500, rowId: 100 }, 30);
    const events = (res as { eventsByMessage: Record<string, Array<{ eventType: string; payload: Record<string, unknown> }>> }).eventsByMessage['msg-1']!;
    expect(events[0]!.payload).not.toHaveProperty('context');
    expect(events[0]!.payload).toEqual({ body: 'b' });
  });
});

describe('session:loadOlder handler', () => {
  it('委托 listOlderMessages(sessionId, before 复合游标, count) 并回传 hasMore；压缩快照（fullRecentCount=0）', async () => {
    messagesRepoMocks.listOlderMessages.mockReturnValueOnce([msgRow, msgRow, msgRow]);
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([['msg-1', [{ id: 'evt-1', messageId: 'msg-1', seq: 1, eventType: 'final', payload: {} }]]]),
    );
    const res = await ipcHandlers.get('session:loadOlder')!({} as never, 'sess-1', { createdAt: 500, rowId: 100 }, 3);
    // 复合游标透传（Task 3：before = { createdAt, rowId }——游标形状是契约面）
    expect(messagesRepoMocks.listOlderMessages).toHaveBeenCalledWith('sess-1', { createdAt: 500, rowId: 100 }, 3);
    // 翻页语义：全量事件查询入参恒空（翻页消息不走全量路径——快照承载）——
    // 真实实现对空入参早退，mock 侧以「调用参数为空数组」锁定该语义
    expect(eventsRepoMocks.listEventsForMessages).toHaveBeenCalledWith([]);
    expect(res).toEqual({
      messages: [msgRow, msgRow, msgRow],
      eventsByMessage: { 'msg-1': [{ id: 'evt-1', messageId: 'msg-1', seq: 1, eventType: 'final', payload: {} }] },
      hasMore: true, // 满批 → 可能还有更早的
    });
  });

  it('count 缺省时默认 50（页大小与首拉一致）；未满批 hasMore=false；零事件消息省略 key', async () => {
    messagesRepoMocks.listOlderMessages.mockReturnValueOnce([msgRow]);
    const res = await ipcHandlers.get('session:loadOlder')!({} as never, 'sess-1', { createdAt: 500, rowId: 100 });
    expect(messagesRepoMocks.listOlderMessages).toHaveBeenCalledWith('sess-1', { createdAt: 500, rowId: 100 }, 50);
    expect(res).toEqual({
      messages: [msgRow],
      eventsByMessage: {},
      hasMore: false,
    });
  });

  it('before 形状非法（数字旧形态 / 缺 rowId）→ 中文错误，不触库', async () => {
    await expect(
      ipcHandlers.get('session:loadOlder')!({} as never, 'sess-1', 500 as never),
    ).rejects.toThrow('session:loadOlder 参数非法');
    await expect(
      ipcHandlers.get('session:loadOlder')!({} as never, 'sess-1', { createdAt: 500 } as never),
    ).rejects.toThrow('session:loadOlder 参数非法');
    expect(messagesRepoMocks.listOlderMessages).not.toHaveBeenCalled();
  });
});

// === P0-1 / P0-2（2026-10-14 会话切换延迟修复）契约锁 ===
// P0-1：初始加载只取最近 INITIAL_MESSAGES_RECENT（50）条——此前 ASC+LIMIT 1000
//       全量拉取是切换延迟主因，>1000 条会话还会拿到「最早 1000 条」（潜伏 bug）。
// P0-2：thinking 全量按需拉取通道——wire 截断的展开侧数据源。
describe('session:getMessages 初始窗口 + session:getMessageThinking（P0-1/P0-2）', () => {
  it('P0-1：getMessages 委托 listRecentMessagesBySession(sessionId, 50)——不再全量 ASC 拉取；周期行补查走 eventTypes 有界过滤', async () => {
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map());
    await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1');
    expect(messagesRepoMocks.listRecentMessagesBySession).toHaveBeenCalledWith('sess-1', 50);
    // 验收 P0 修复：窗口补齐只查有界周期行（cycle_anchor/cycle_summary），
    // 不得出现无过滤的裸调（P0-1「全量 ASC 拉取」锁语义保持）
    expect(messagesRepoMocks.listMessagesBySession).toHaveBeenCalledTimes(1);
    expect(messagesRepoMocks.listMessagesBySession).toHaveBeenCalledWith('sess-1', {
      eventTypes: ['cycle_anchor', 'cycle_summary'],
    });
  });

  it('P0-2：getMessageThinking 快照优先——只回 thinking 游程（seq 升序），其余事件剔除', () => {
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([
        [
          'msg-big',
          [
            { id: 'e0', messageId: 'msg-big', seq: 0, eventType: 'thinking_delta', payload: { delta: '第一段思考' } },
            { id: 'e1', messageId: 'msg-big', seq: 1, eventType: 'text_delta', payload: { delta: '正文' } },
            { id: 'e2', messageId: 'msg-big', seq: 2, eventType: 'thinking_delta', payload: { delta: '第二段思考' } },
            { id: 'e3', messageId: 'msg-big', seq: 3, eventType: 'final', payload: { status: 'done' } },
          ],
        ],
      ]),
    );
    const res = ipcHandlers.get('session:getMessageThinking')!({} as never, 'msg-big') as {
      runs: Array<{ seq: number; delta: string }>;
    };
    expect(res).toEqual({
      runs: [
        { seq: 0, delta: '第一段思考' },
        { seq: 2, delta: '第二段思考' },
      ],
    });
    expect(eventsRepoMocks.listEventsByMessage).not.toHaveBeenCalled();
  });

  it('P0-2：无快照时回退 listEventsByMessage 原始事件流', () => {
    // backfill 无该消息条目（Map 空）→ get 返回 undefined → 触发回退
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(new Map());
    eventsRepoMocks.listEventsByMessage.mockReturnValueOnce([
      { id: 'r0', messageId: 'msg-raw', seq: 0, eventType: 'thinking_delta', payload: { delta: '原始思考' } },
    ]);
    const res = ipcHandlers.get('session:getMessageThinking')!({} as never, 'msg-raw') as {
      runs: Array<{ seq: number; delta: string }>;
    };
    expect(res.runs).toEqual([{ seq: 0, delta: '原始思考' }]);
  });

  it('P0-2：非 string messageId 拒绝（错误路径）', () => {
    expect(() => ipcHandlers.get('session:getMessageThinking')!({} as never, 123)).toThrow('参数非法');
  });
});

describe('session:exportMessages handler', () => {
  it('按 instanceId 反查 botName 后走 markdown-exporter，返回 { filename, content }', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(sessionRow);
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    workspaceCrudMocks.listWorkspaces.mockReturnValueOnce([{ id: 'ws-1' }]);
    agentCrudMocks.listMembers.mockReturnValueOnce([
      { instanceId: 'inst-1', agentDefinitionId: 'def-1', agentUserId: '@bot.helper:home' },
    ]);
    agentCrudMocks.getAgentDefinition.mockReturnValueOnce({ name: '小助手' });

    const res = (await ipcHandlers.get('session:exportMessages')!({} as never, 'sess-1', 50)) as {
      filename: string;
      content: string;
    };

    // 1. 「最近 N 条」语义：走 listRecentMessagesBySession（非 ASC+LIMIT 的最早 N 条）
    expect(messagesRepoMocks.listRecentMessagesBySession).toHaveBeenCalledWith('sess-1', 50);
    // 2. 导出器收到 botName 已注入的消息 + 会话标题作为 roomName
    expect(exporterMocks.formatRoomToMarkdown).toHaveBeenCalledWith(
      [expect.objectContaining({ botName: '小助手', roomId: 'sess-1' })],
      expect.objectContaining({ roomName: '调试会话', roomId: 'sess-1', requestedLimit: 50, actualCount: 1 }),
    );
    // 3. 返回 filename 前缀 + 导出器产物
    expect(res.filename.startsWith('momo-session-')).toBe(true);
    expect(res.content).toBe('# 导出内容');
  });

  it('会话不存在时用 sessionId 兜底 roomName（filename 仍可生成）', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(null);
    messagesRepoMocks.listMessagesBySession.mockReturnValueOnce([]);

    const res = (await ipcHandlers.get('session:exportMessages')!({} as never, 'sess-404', 50)) as {
      filename: string;
    };
    expect(exporterMocks.formatRoomToMarkdown).toHaveBeenCalledWith(
      [],
      expect.objectContaining({ roomName: 'sess-404', roomId: 'sess-404' }),
    );
    expect(res.filename.startsWith('momo-session-')).toBe(true);
  });
});

// === 导出与显示侧对齐（2026-09-06 bug：导出消息与显示不一致） ===
// 对齐语义与 renderer MessageList.tsx 一致：
//   1. 过滤 io.momo.studio.dispatch / task_reply / parentStreamSessionId 非空的顶层条目
//   2. 分段快照行（segmentOf 非空）一律剔除，父消息是唯一导出主体
//      （2026-09-08 显示侧修复后语义：events 全挂父 messageId，旧「分段替换父」
//      会让长流压缩后的导出只剩摘要快照、全文与富信息全部丢失）
describe('session:exportMessages 导出/显示对齐', () => {
  /** 构造 MessageRow fixture 的简写 */
  function row(over: Partial<typeof msgRow> & { id: string }): typeof msgRow {
    return { ...msgRow, ...over };
  }

  it('过滤 dispatch / task_reply / 子 agent 顶层条目（与 MessageList 显示一致）', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(sessionRow);
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([
      row({ id: 'u1', sender: 'owner', body: '用户消息', createdAt: 100 }),
      row({ id: 'd1', eventType: 'io.momo.studio.dispatch', body: '派发', createdAt: 110 }),
      row({ id: 't1', eventType: 'io.momo.studio.task_reply', body: '回执', createdAt: 120 }),
      row({ id: 's1', parentStreamSessionId: 'ss-parent', body: '子 agent 回复', createdAt: 130 }),
      row({ id: 'a1', body: 'agent 回复正文', createdAt: 140 }),
    ]);

    await ipcHandlers.get('session:exportMessages')!({} as never, 'sess-1', 50);

    const exported = exporterMocks.formatRoomToMarkdown.mock.calls[0]![0] as Array<{ id: string; eventId: string }>;
    expect(exported.map((m) => m.eventId)).toEqual(['u1', 'a1']);
  });

  it('分段快照行剔除，父消息是唯一导出主体（富信息从父行 events 重建）', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(sessionRow);
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([
      row({ id: 'u0', sender: 'owner', body: '问', createdAt: 100 }),
      row({ id: 'parent', streamSessionId: 'ss-p', body: '第一段第二段全文', createdAt: 200 }),
      row({ id: 'seg1', segmentOf: 'ss-p', segmentIndex: 1, streamSessionId: 'ss-p#seg1', body: '第一段', createdAt: 210 }),
      row({ id: 'seg2', segmentOf: 'ss-p', segmentIndex: 2, streamSessionId: 'ss-p#seg2', body: '第二段', createdAt: 220 }),
      row({ id: 'u9', sender: 'owner', body: '答', createdAt: 300 }),
    ]);

    await ipcHandlers.get('session:exportMessages')!({} as never, 'sess-1', 50);

    const exported = exporterMocks.formatRoomToMarkdown.mock.calls[0]![0] as Array<{ id: string; eventId: string }>;
    // 父消息直出（2026-09-08 显示语义），分段快照行不导出
    expect(exported.map((m) => m.eventId)).toEqual(['u0', 'parent', 'u9']);
  });

  it('孤儿分段（父消息不在取数窗口内）同样剔除——快照无独立价值，对齐显示', async () => {
    sessionsRepoMocks.getSession.mockReturnValueOnce(sessionRow);
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([
      row({ id: 'u0', sender: 'owner', body: '问', createdAt: 100 }),
      row({ id: 'oseg', segmentOf: 'ss-gone', segmentIndex: 1, streamSessionId: 'ss-gone#seg1', body: '孤儿段产出', createdAt: 150 }),
    ]);

    await ipcHandlers.get('session:exportMessages')!({} as never, 'sess-1', 50);

    const exported = exporterMocks.formatRoomToMarkdown.mock.calls[0]![0] as Array<{ id: string; eventId: string }>;
    expect(exported.map((m) => m.eventId)).toEqual(['u0']);
  });
});

describe('session:getMessageToolResults（wire 截断第二刀）', () => {
  it('快照优先——只回带 result 字符串的 tool_call_result（dispatch 回执自然过滤）', () => {
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([
        [
          'msg-tools',
          [
            { id: 't0', messageId: 'msg-tools', seq: 0, eventType: 'tool_call_result', payload: { callId: 'c1', result: '全量结果A' } },
            { id: 't1', messageId: 'msg-tools', seq: 1, eventType: 'text_delta', payload: { delta: '正文' } },
            { id: 't2', messageId: 'msg-tools', seq: 2, eventType: 'tool_call_result', payload: { callId: 'c2', subStatus: 'completed' } },
            { id: 't3', messageId: 'msg-tools', seq: 3, eventType: 'tool_call_result', payload: { callId: 'c3', result: '全量结果B' } },
          ],
        ],
      ]),
    );
    const res = ipcHandlers.get('session:getMessageToolResults')!({} as never, 'msg-tools') as {
      results: Array<{ seq: number; callId: string; result: string }>;
    };
    expect(res).toEqual({
      results: [
        { seq: 0, callId: 'c1', result: '全量结果A' },
        { seq: 3, callId: 'c3', result: '全量结果B' },
      ],
    });
    expect(eventsRepoMocks.listEventsByMessage).not.toHaveBeenCalled();
  });

  it('无快照回退 listEventsByMessage；非 string messageId 拒绝', () => {
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(new Map());
    eventsRepoMocks.listEventsByMessage.mockReturnValueOnce([
      { id: 'r0', messageId: 'msg-raw2', seq: 0, eventType: 'tool_call_result', payload: { callId: 'k1', result: '原始结果' } },
    ]);
    const res = ipcHandlers.get('session:getMessageToolResults')!({} as never, 'msg-raw2') as {
      results: Array<{ seq: number; callId: string; result: string }>;
    };
    expect(res.results).toEqual([{ seq: 0, callId: 'k1', result: '原始结果' }]);
    expect(() => ipcHandlers.get('session:getMessageToolResults')!({} as never, null)).toThrow('参数非法');
  });
});

describe('session:getMessageEvents（展开懒拉通道，2026-12-27 Task 6）', () => {
  it('参数非字符串 / 空串 → 中文错误，不触库', async () => {
    const handler = ipcHandlers.get('session:getMessageEvents')!;
    await expect(handler({} as never, 123)).rejects.toThrow(
      'session:getMessageEvents 参数非法：需要 (messageId: string)',
    );
    await expect(handler({} as never, '')).rejects.toThrow(
      'session:getMessageEvents 参数非法：需要 (messageId: string)',
    );
    await expect(handler({} as never, null)).rejects.toThrow(
      'session:getMessageEvents 参数非法：需要 (messageId: string)',
    );
    expect(messagesRepoMocks.getMessage).not.toHaveBeenCalled();
    expect(eventsRepoMocks.countEventsByMessage).not.toHaveBeenCalled();
  });

  it('消息不存在 → 抛「消息不存在：<id>」', async () => {
    messagesRepoMocks.getMessage.mockReturnValueOnce(null);
    await expect(
      ipcHandlers.get('session:getMessageEvents')!({} as never, 'msg-404'),
    ).rejects.toThrow('消息不存在：msg-404');
    expect(messagesRepoMocks.getMessage).toHaveBeenCalledWith('msg-404');
    expect(eventsRepoMocks.countEventsByMessage).not.toHaveBeenCalled();
  });

  it('有效小消息走旧事件路径：返回投影后的 wire 事件（buildEventsByMessage([message], { fullRecentCount: 1 })）', async () => {
    messagesRepoMocks.getMessage.mockReturnValueOnce(msgRow);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 2]]));
    eventsRepoMocks.listEventsForMessages.mockReturnValueOnce(
      new Map([[
        'msg-1',
        [
          {
            id: 'evt-steer', messageId: 'msg-1', seq: 0, eventType: 'steer',
            payload: { body: '补充', context: { skills: [{ slug: 's', name: 'n', body: '全文' }], files: [] } },
            createdAt: 1,
          },
          {
            id: 'evt-text', messageId: 'msg-1', seq: 1, eventType: 'text_delta',
            payload: { delta: 'x' }, createdAt: 2,
          },
        ],
      ]]),
    );
    const res = await ipcHandlers.get('session:getMessageEvents')!({} as never, 'msg-1');
    expect(messagesRepoMocks.getMessage).toHaveBeenCalledWith('msg-1');
    expect(eventsRepoMocks.listEventsForMessages).toHaveBeenCalledWith(['msg-1']);
    // steer 的 context 全文被 wire 投影剥离，形状与旧 eventsByMessage 一致
    expect(res).toEqual({
      events: [
        { id: 'evt-steer', messageId: 'msg-1', seq: 0, eventType: 'steer', payload: { body: '补充' }, createdAt: 1 },
        { id: 'evt-text', messageId: 'msg-1', seq: 1, eventType: 'text_delta', payload: { delta: 'x' }, createdAt: 2 },
      ],
    });
  });

  it('巨型终端消息走压缩快照 + 截断（不返回快照状态）', async () => {
    messagesRepoMocks.getMessage.mockReturnValueOnce(msgRow);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 99999]]));
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([[
        'msg-1',
        [
          { id: 'e0', messageId: 'msg-1', seq: 0, eventType: 'thinking_delta', payload: { delta: '思'.repeat(3000) }, createdAt: 1 },
          {
            id: 'e1', messageId: 'msg-1', seq: 1, eventType: 'tool_call_result',
            payload: { callId: 'c1', result: 'A'.repeat(5000), success: true }, createdAt: 2,
          },
          { id: 'e2', messageId: 'msg-1', seq: 2, eventType: 'final', payload: { status: 'done' }, createdAt: 3 },
        ],
      ]]),
    );
    const res = await ipcHandlers.get('session:getMessageEvents')!({} as never, 'msg-1') as {
      events: Array<{ eventType: string; seq: number; payload: Record<string, unknown> }>;
    };
    expect(compactionMocks.backfillCompactSnapshots).toHaveBeenCalledWith(['msg-1']);
    const thinking = res.events.find((e) => e.eventType === 'thinking_delta')!;
    expect(thinking.payload.delta).toBe('思'.repeat(2000));
    const marker = res.events.find((e) => e.eventType === 'thinking_truncated');
    expect(marker?.payload.fullChars).toBe(3000);
    const tool = res.events.find((e) => e.eventType === 'tool_call_result')!;
    expect(tool.payload.result).toHaveLength(800);
    expect(tool.payload.truncated).toBe(true);
    expect(tool.payload.fullLength).toBe(5000);
    expect(res.events.some((e) => e.eventType === 'final')).toBe(true);
    expect(res).not.toHaveProperty('streamSnapshots');
  });

  // 整分支终审修复波 S8：直落行走这条通道应得空数组——owner / system 行只有一条 direct_body
  //（只为远端通道服务，主节点经 session.events 复制时靠它取行正文；验收缺陷 D3），本机展开
  // 懒拉不该把它带回渲染层（聚合器对它没有分支，带回去就是空气泡 +「处理中」）。
  // handler 内部调 buildEventsByMessage：批量的 wire 投影把它整条剔除、投影后为空。
  it('owner 行只有一条 direct_body → 应答 events 为空数组（不含 direct_body、不含正文）', async () => {
    const ownerRow: MessageRow = { ...msgRow, sender: 'owner', body: '任务书正文' };
    messagesRepoMocks.getMessage.mockReturnValueOnce(ownerRow);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 1]]));
    eventsRepoMocks.listEventsForMessages.mockReturnValueOnce(
      new Map([[
        'msg-1',
        [
          {
            id: 'evt-direct', messageId: 'msg-1', seq: 0, eventType: 'direct_body',
            payload: { body: '任务书正文' }, createdAt: 1,
          },
        ],
      ]]),
    );
    const res = await ipcHandlers.get('session:getMessageEvents')!({} as never, 'msg-1');
    expect(res).toEqual({ events: [] });
    expect(JSON.stringify(res)).not.toContain('direct_body');
    expect(JSON.stringify(res)).not.toContain('任务书正文');
  });
});

describe('生产端快照 coveredThroughSeq 读序锁（2026-12-27 Task 6 修复轮 1）', () => {
  it('流式巨型：陈旧的 maxEventSeqByMessage 不压低 coveredThroughSeq——取后读原始事件最大真实 seq', async () => {
    const streamingRow: MessageRow = { ...msgRow, status: 'streaming' };
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([streamingRow]);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 99999]]));
    // 函数开头早读的 MAX(seq) 是陈旧值 3（真实已写到 seq 5）
    eventsRepoMocks.maxEventSeqByMessage.mockReturnValueOnce(new Map([['msg-1', 3]]));
    const rawEvents = [
      { id: 'e0', messageId: 'msg-1', seq: 0, eventType: 'text_delta', payload: { delta: '甲' }, createdAt: 1 },
      { id: 'e1', messageId: 'msg-1', seq: 1, eventType: 'thinking_delta', payload: { delta: '思' }, createdAt: 2 },
      { id: 'e2', messageId: 'msg-1', seq: 2, eventType: 'thinking_delta', payload: { delta: '考' }, createdAt: 3 },
      { id: 'e3', messageId: 'msg-1', seq: 3, eventType: 'thinking_delta', payload: { delta: '持' }, createdAt: 4 },
      { id: 'e4', messageId: 'msg-1', seq: 4, eventType: 'thinking_delta', payload: { delta: '续' }, createdAt: 5 },
      { id: 'e5', messageId: 'msg-1', seq: 5, eventType: 'thinking_delta', payload: { delta: '写' }, createdAt: 6 },
    ];
    // fullIds 为空（快照消息不进 eventsByMessage）时返回空；流式快照原始事件直读返回 events
    eventsRepoMocks.listEventsForMessages.mockImplementation((...args: unknown[]) => {
      const ids = args[0] as string[];
      return ids.includes('msg-1') ? new Map([['msg-1', rawEvents]]) : new Map();
    });
    const res = await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1') as {
      eventsByMessage: Record<string, unknown>;
      streamSnapshots: Record<string, { coveredThroughSeq: number; state: { text: string } }>;
    };
    expect(res.eventsByMessage['msg-1']).toBeUndefined();
    // 快照实际折叠到 seq 5（末尾 thinking 游程压缩锚点只有 seq 1）
    expect(res.streamSnapshots['msg-1']!.coveredThroughSeq).toBe(5);
    expect(res.streamSnapshots['msg-1']!.state.text).toBe('甲');
  });

  it('终态巨型：同步段读到的 MAX(seq) 陈旧时仍不低于快照实际覆盖 seq（压缩快照末事件更晚）', async () => {
    messagesRepoMocks.listRecentMessagesBySession.mockReturnValueOnce([msgRow]);
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map([['msg-1', 99999]]));
    eventsRepoMocks.maxEventSeqByMessage.mockReturnValueOnce(new Map([['msg-1', 3]]));
    compactionMocks.backfillCompactSnapshots.mockReturnValueOnce(
      new Map([[
        'msg-1',
        [
          {
            id: 'e0', messageId: 'msg-1', seq: 0, eventType: 'tool_call_start',
            payload: { callId: 'c1', toolName: 'bash', args: {} }, createdAt: 10,
          },
          { id: 'e5', messageId: 'msg-1', seq: 5, eventType: 'final', payload: { status: 'done' }, createdAt: 50 },
        ],
      ]]),
    );
    const res = await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1') as {
      eventsByMessage: Record<string, unknown>;
      streamSnapshots: Record<string, { coveredThroughSeq: number }>;
    };
    expect(res.eventsByMessage['msg-1']).toBeUndefined();
    expect(res.streamSnapshots['msg-1']!.coveredThroughSeq).toBe(5);
    expect(eventsRepoMocks.maxEventSeqByMessage).toHaveBeenCalledWith(['msg-1']);
  });
});

// ─── 远端会话 · 步 1 任务 6：toSummary 的 remote 投影与 updateTarget / command 闸 ───

describe('远端会话：updateTarget / command 闸与 toSummary.remote', () => {
  it('session:updateTarget：绑定会话抛「远端会话不能更换对象」，不触达 updateEmptySessionTarget', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValueOnce(true);

    await expect(
      ipcHandlers.get('session:updateTarget')!({} as never, 'sess-remote', {
        type: 'agent',
        instanceId: 'inst-1',
      }),
    ).rejects.toThrow('远端会话不能更换对象');
    expect(remoteBindingsMocks.isRemoteBoundSession).toHaveBeenCalledWith('sess-remote');
    expect(sessionOpsMocks.updateEmptySessionTarget).not.toHaveBeenCalled();
  });

  it('session:updateTarget：未绑定会话照常委托 updateEmptySessionTarget 并返回 SessionSummary', async () => {
    sessionOpsMocks.updateEmptySessionTarget.mockReturnValueOnce({ ...sessionRow, id: 'sess-target' });

    const res = await ipcHandlers.get('session:updateTarget')!({} as never, 'sess-target', {
      type: 'agent',
      instanceId: 'inst-1',
    });

    expect(sessionOpsMocks.updateEmptySessionTarget).toHaveBeenCalledWith('sess-target', {
      type: 'agent',
      instanceId: 'inst-1',
    });
    expect(res).toMatchObject({ id: 'sess-target', remote: null });
  });

  it('session:command：绑定会话抛「远端会话不支持斜杠命令」，不触达 handleSessionCommand', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValueOnce(true);

    await expect(
      ipcHandlers.get('session:command')!({} as never, 'sess-remote', 'compact'),
    ).rejects.toThrow('远端会话不支持斜杠命令');
    expect(remoteBindingsMocks.isRemoteBoundSession).toHaveBeenCalledWith('sess-remote');
    expect(sessionServiceMocks.handleSessionCommand).not.toHaveBeenCalled();
  });

  it('session:command：未绑定会话照常委托 handleSessionCommand', async () => {
    sessionServiceMocks.handleSessionCommand.mockResolvedValueOnce({ ok: true, message: '已压缩' });

    const res = await ipcHandlers.get('session:command')!({} as never, 'sess-1', 'compact');

    expect(sessionServiceMocks.handleSessionCommand).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      command: 'compact',
    });
    expect(res).toEqual({ ok: true, message: '已压缩' });
  });

  it('toSummary 带 remote 投影：remoteInfoOf 返回非空时照带（与 getSessionsForWorkspace 同源）', async () => {
    const remote = {
      origin: 'delegation' as const,
      groupId: 'g-1',
      nodeId: 'node-w',
      nodeName: '研发工作站',
      workspaceName: 'WS',
      state: 'live' as const,
      agents: [{ slug: 'momo', name: 'Momo', isLeader: true, modelName: 'glm-4.7' }],
    };
    remoteSummaryMocks.remoteInfoOf.mockReturnValueOnce(remote);
    sessionOpsMocks.createQuickSession.mockReturnValueOnce({ ...sessionRow, id: 'sess-remote-q' });

    const res = await ipcHandlers.get('session:createQuick')!({} as never, 'ws-1');

    expect(remoteSummaryMocks.remoteInfoOf).toHaveBeenCalledWith('sess-remote-q');
    expect(res).toMatchObject({ remote });
  });

  it('nodeName provider 装配锁：数据源是 hubGetPresenceNodes()，按 nodeId 找、取 nodeName', () => {
    const ipcSrc = fsSync.readFileSync(
      path.join(__dirname, '../../src/main/ipc/index.ts'),
      'utf-8',
    );
    const call = extractCallExpression(ipcSrc, 'setRemoteNodeNameProvider');
    expect(call).not.toBe('');
    expect(call).toContain('hubGetPresenceNodes()');
    expect(call).toContain('.find(');
    expect(call).toContain('nodeId');
    expect(call).toContain('.nodeName');
  });
});

// ─── 远端会话 · 步 1 任务 9：发送 / 读取 / 解散 / 急停 / 观看登记的远端分支 ───

function makeRemoteHooks() {
  return {
    prepare: vi.fn<(sessionId: string) => Promise<void>>(async () => {}),
    send: vi.fn<
      (sessionId: string, body: string) => Promise<{ mode?: 'turn' | 'steer' }>
    >(async () => ({})),
    setViewed: vi.fn<(sessionId: string, viewed: boolean) => void>(),
  };
}

describe('远端会话：session:send 远端分支', () => {
  it('绑定会话 → 不调 sendUserMessage、调 hooks.send，返回 { readOnly:false }', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValueOnce(true);
    const hooks = makeRemoteHooks();
    hooks.send.mockResolvedValueOnce({ mode: 'steer' });
    setRemoteSessionHooks(hooks);

    const res = await ipcHandlers.get('session:send')!(
      {} as never,
      'sess-remote',
      '你好',
      ['inst-1'],
    );

    expect(res).toEqual({ readOnly: false });
    expect(hooks.send).toHaveBeenCalledWith('sess-remote', '你好');
    expect(sessionServiceMocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('绑定会话带 context（任意非空对象）→ 抛不支持引用，不调 hooks.send（空对象不算引用）', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await expect(
      ipcHandlers.get('session:send')!({} as never, 'sess-remote', '看文件', undefined, {
        anything: 1,
      }),
    ).rejects.toThrow('远端会话暂不支持引用，请只发文字');
    expect(hooks.send).not.toHaveBeenCalled();
    expect(sessionServiceMocks.sendUserMessage).not.toHaveBeenCalled();

    const res = await ipcHandlers.get('session:send')!(
      {} as never,
      'sess-remote',
      '纯文字',
      undefined,
      {},
    );
    expect(res).toEqual({ readOnly: false });
    expect(hooks.send).toHaveBeenCalledWith('sess-remote', '纯文字');
  });

  it('未绑定会话 → 仍走 sendUserMessage（行为不变）、不调 hooks', async () => {
    sessionServiceMocks.sendUserMessage.mockResolvedValueOnce({ readOnly: false });
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    const res = await ipcHandlers.get('session:send')!({} as never, 'sess-1', '你好');

    expect(res).toEqual({ readOnly: false });
    expect(sessionServiceMocks.sendUserMessage).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      body: '你好',
      mentionedInstanceIds: undefined,
    });
    expect(hooks.send).not.toHaveBeenCalled();
  });

  // 终审修复波 F6：正文校验单点（hub/session-wire 的 validateSessionSendBody）——主节点在
  // 发 RPC 之前本机拒绝，不再让空白 / 超限的正文白跑一次 RPC、把子节点的原话显示在输入框上方
  it('绑定会话正文非法（全空白 / 超 32 KiB / 汉字按 UTF-8 字节超限）→ 本机人话拒绝、与子节点应答器同文；不调 hooks.send（零 RPC、零落库）', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await expect(
      ipcHandlers.get('session:send')!({} as never, 'sess-remote', '  \n\t '),
    ).rejects.toThrow(SESSION_ERROR_TEXT.bodyInvalid);
    await expect(
      ipcHandlers.get('session:send')!({} as never, 'sess-remote', 'a'.repeat(SESSION_SEND_BODY_MAX + 1)),
    ).rejects.toThrow(SESSION_ERROR_TEXT.bodyTooLarge);
    // 上限按 UTF-8 字节：10923 个汉字 = 32769 字节
    await expect(
      ipcHandlers.get('session:send')!({} as never, 'sess-remote', '汉'.repeat(10923)),
    ).rejects.toThrow(SESSION_ERROR_TEXT.bodyTooLarge);
    expect(hooks.send).not.toHaveBeenCalled();
    expect(sessionServiceMocks.sendUserMessage).not.toHaveBeenCalled();

    // 合法正文（上限处：32768 个 ASCII）→ 照常走 hooks.send
    const atMax = 'a'.repeat(SESSION_SEND_BODY_MAX);
    const res = await ipcHandlers.get('session:send')!({} as never, 'sess-remote', atMax);
    expect(res).toEqual({ readOnly: false });
    expect(hooks.send).toHaveBeenCalledTimes(1);
    expect(hooks.send).toHaveBeenCalledWith('sess-remote', atMax);
  });

  it('绑定会话正文非法先于「通道未装配」报错（输入校验不依赖装配状态）', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    setRemoteSessionHooks(null);
    await expect(
      ipcHandlers.get('session:send')!({} as never, 'sess-remote', '   '),
    ).rejects.toThrow(SESSION_ERROR_TEXT.bodyInvalid);
  });
});

describe('远端会话：session:getMessages / loadOlder 远端分支', () => {
  it('绑定会话 getMessages → 先 await hooks.prepare 再读本地', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValueOnce(true);
    const hooks = makeRemoteHooks();
    const order: string[] = [];
    hooks.prepare.mockImplementation(async () => {
      order.push('prepare');
    });
    messagesRepoMocks.listRecentMessagesBySession.mockImplementationOnce(() => {
      order.push('read');
      return [msgRow];
    });
    eventsRepoMocks.countEventsByMessage.mockReturnValueOnce(new Map());
    setRemoteSessionHooks(hooks);

    await ipcHandlers.get('session:getMessages')!({} as never, 'sess-remote');

    expect(hooks.prepare).toHaveBeenCalledWith('sess-remote');
    expect(order).toEqual(['prepare', 'read']);
  });

  it('未绑定会话 getMessages → 不调 hooks.prepare', async () => {
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await ipcHandlers.get('session:getMessages')!({} as never, 'sess-1');

    expect(hooks.prepare).not.toHaveBeenCalled();
  });

  it('绑定会话 loadOlder → 只翻本地行、不调任何 hook；本地翻完回空页', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);
    messagesRepoMocks.listOlderMessages.mockReturnValueOnce([]);

    const res = await ipcHandlers.get('session:loadOlder')!(
      {} as never,
      'sess-remote',
      { createdAt: 500, rowId: 100 },
      50,
    );

    expect(messagesRepoMocks.listOlderMessages).toHaveBeenCalledWith(
      'sess-remote',
      { createdAt: 500, rowId: 100 },
      50,
    );
    expect(res).toEqual({ messages: [], eventsByMessage: {}, hasMore: false });
    expect(hooks.prepare).not.toHaveBeenCalled();
    expect(hooks.send).not.toHaveBeenCalled();
    expect(hooks.setViewed).not.toHaveBeenCalled();
  });
});

describe('远端会话：session:delete 退订与装配', () => {
  it('绑定会话 delete → 先 setViewed(false)、再停流、再删行', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    const hooks = makeRemoteHooks();
    const stopSessionStreams = vi.fn<(sessionId: string) => void>();
    const order: string[] = [];
    hooks.setViewed.mockImplementation(() => {
      order.push('setViewed');
    });
    stopSessionStreams.mockImplementation(() => {
      order.push('stopStreams');
    });
    sessionOpsMocks.deleteSessionOp.mockImplementation(() => {
      order.push('delete');
    });
    setRemoteSessionHooks(hooks);
    registerSessionIpcHandlers({ stopSessionStreams });

    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-remote');

    expect(res).toEqual({ ok: true });
    expect(hooks.setViewed).toHaveBeenCalledWith('sess-remote', false);
    expect(order).toEqual(['setViewed', 'stopStreams', 'delete']);
  });

  it('绑定会话 delete：setViewed 抛错只 warn、不挡删除', async () => {
    remoteBindingsMocks.isRemoteBoundSession.mockReturnValue(true);
    const hooks = makeRemoteHooks();
    hooks.setViewed.mockImplementation(() => {
      throw new Error('退订失败');
    });
    setRemoteSessionHooks(hooks);

    const res = await ipcHandlers.get('session:delete')!({} as never, 'sess-remote');

    expect(res).toEqual({ ok: true });
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-remote');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ sessionId: 'sess-remote', error: '退订失败' }),
    );
  });

  it('未绑定会话 delete → 不调 hooks', async () => {
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await ipcHandlers.get('session:delete')!({} as never, 'sess-1');

    expect(hooks.setViewed).not.toHaveBeenCalled();
    expect(sessionOpsMocks.deleteSessionOp).toHaveBeenCalledWith('sess-1');
  });

  it('session:setRemoteViewed → hooks.setViewed(sessionId, viewed)', async () => {
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await ipcHandlers.get('session:setRemoteViewed')!({} as never, 's1', true);
    await ipcHandlers.get('session:setRemoteViewed')!({} as never, 's1', false);

    expect(hooks.setViewed).toHaveBeenNthCalledWith(1, 's1', true);
    expect(hooks.setViewed).toHaveBeenNthCalledWith(2, 's1', false);
  });

  it('session:setRemoteViewed 参数非法 → 抛错且不调 hooks', async () => {
    const hooks = makeRemoteHooks();
    setRemoteSessionHooks(hooks);

    await expect(
      ipcHandlers.get('session:setRemoteViewed')!({} as never, '', true),
    ).rejects.toThrow('session:setRemoteViewed 参数非法');
    await expect(
      ipcHandlers.get('session:setRemoteViewed')!({} as never, 42 as never, true),
    ).rejects.toThrow('session:setRemoteViewed 参数非法');
    await expect(
      ipcHandlers.get('session:setRemoteViewed')!({} as never, 's1', 'yes' as never),
    ).rejects.toThrow('session:setRemoteViewed 参数非法');
    expect(hooks.setViewed).not.toHaveBeenCalled();
  });

  it('session:setRemoteViewed 钩子未装配 → 抛「远端会话通道未装配」', async () => {
    setRemoteSessionHooks(null);
    await expect(
      ipcHandlers.get('session:setRemoteViewed')!({} as never, 's1', true),
    ).rejects.toThrow('远端会话通道未装配');
  });

  it('装配源码锁：ipc/index.ts 装 setRemoteSessionHooks（绑 remoteSessionEngine 方法）与急停远端依赖', () => {
    const ipcSrc = fsSync.readFileSync(
      path.join(__dirname, '../../src/main/ipc/index.ts'),
      'utf-8',
    );
    const hooksCall = extractCallExpression(ipcSrc, 'setRemoteSessionHooks');
    expect(hooksCall).not.toBe('');
    expect(hooksCall).toContain('remoteSessionEngine()');
    expect(hooksCall).toContain('.prepare(');
    expect(hooksCall).toContain('.send(');
    // 步 3（设计 2026-12-30 §5.4）：删除 direct 会话的「尽力 stop」经 hooks 接引擎的
    // session.stop——此前步 1 只留急停（registerInterruptIpc 的 remoteStop），
    // hooks 不带 stop 的旧裁定被步 3 取代（远端 stop 与急停并存、消费面不同）
    expect(hooksCall).toContain('.onViewed(');
    expect(hooksCall).toContain('stop: (sessionId) => remoteSessionEngine().stop(sessionId)');

    const interruptCall = extractCallExpression(ipcSrc, 'registerInterruptIpc');
    expect(interruptCall).not.toBe('');
    expect(interruptCall).toContain('remoteStop');
    expect(interruptCall).toContain('remoteSessionEngine()');
    expect(interruptCall).toContain('.stop(');
    expect(interruptCall).toContain('isRemoteSession');
    expect(interruptCall).toContain('isRemoteBoundSession');

    // 裁定：interrupt-ipc 不 import im/*（远端停止走依赖注入）
    const interruptSrc = fsSync.readFileSync(
      path.join(__dirname, '../../src/main/agent/interrupt-ipc.ts'),
      'utf-8',
    );
    expect(interruptSrc).not.toMatch(/\bfrom\s*['"][^'"]*\/im\//);
  });
});
