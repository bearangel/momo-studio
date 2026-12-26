// renderer/src/components/im/MessageList.test.tsx
//
// MessageList v1.4 过滤行为测试：dispatch / task_reply / 含 parent_stream_session_id
// 的 m.room.message 不应作为顶层独立消息渲染（已嵌套到 PM 气泡的 dispatch chip 内）。
// 用 vi.mock 把 MessageBubble 替换为暴露 eventType/body 的桩，store 用 selector 透传桩。
//
// Task 6 迁移（时间线虚拟化）：滚动容器换 react-virtuoso——① 渲染一律包
// VirtuosoMockContext（Task 1 判定③：裸渲染 0 行）；② Virtuoso 内部状态机
// 首挂载异步落行，渲染 helper 改 async（act 刷一轮微任务 / rAF 后行进 DOM）；
// ③ 原「发送即贴底」两条 scrollTo 断言（jsdom 驱不了虚拟滚动）迁移到
// MessageList.scroll-contract.test.tsx 的 followOutput / forceSticky 数据层锁。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, type RenderResult } from '@testing-library/react';
import { VirtuosoMockContext } from 'react-virtuoso';
import type { AgentDefinition, ImMessage, LaneStatus, MessageEventRow, SessionSummary, TaskRow } from '../../ipc/types';
import { useRunPanelStore } from '../../stores/run-panel.store';
import { useRightDockStore } from '../../stores/right-dock.store';
import { useAgentStore } from '../../stores/agent.store';
import { aggregateEvents } from '../../lib/stream-aggregator';

// vi.hoisted 保证 store 状态在 vi.mock 工厂注册前完成初始化（工厂内只定义函数，
// 实际 state 访问延迟到 render 期，但 hoisted 可规避 TS「used before declaration」告警）。
const { sessionState, taskState, laneState, streamState, legacyLockFlags, remoteNameFlags } = vi.hoisted(() => ({
  sessionState: {
    activeSessionId: 'sess-room' as string | null,
    sessions: [] as SessionSummary[],
    messagesBySession: new Map<string, ImMessage[]>(),
    loading: false,
    loadingOlderBySession: new Map<string, boolean>(),
    hasMoreBySession: new Map<string, boolean>(),
    loadOlder: () => Promise.resolve(),
    // 启动期排队占位（2026-11-13）：MessageList 新增 selector，缺字段会让组件崩
    pendingDispatchBySession: new Map<string, unknown>(),
  },
  // P3 泳道分组退役后 lane store 不再被 MessageList 订阅；task store 本体
  // 仍订阅（链集合对账 useTaskStore((s) => s.tasks)，MessageList.tsx「链集合
  // 对账」段）。
  // 两个 mock 保留的原因是锁 12 迁移用例（P4-R4 自 AgentStreamBubble.test 迁入）：
  // 其真实渲染链 MessageBubble → AgentStreamBubble → SubAgentEntry 仍订阅
  // useTaskStore / useLaneStore（链状态映射 + live 元信息），mock 走轻量桩
  // store 避免真实 store 拖入整条模块图
  taskState: { tasks: [] as TaskRow[] },
  laneState: { laneStatusByTask: new Map<string, LaneStatus>() },
  // 流式贴底 + 流式消息渲染依赖：流表可变（锁 12 迁移用例经 setState 注入历史流）
  streamState: { streams: new Map<string, unknown>() },
  // 锁 12 存量会话呈现（P4-R4 迁入）：该用例需真实渲染链（MessageBubble →
  // AgentStreamBubble → SubAgentEntry / SystemEventCard），其余用例维持
  // MessageBubble 桩（过滤断言锚在 data-testid="bubble"）——开关按用例放行
  legacyLockFlags: { useRealBubble: false },
  // 远端镜像行名字解析（任务 12）：该用例需真实 useBotNameMap / useRemoteSenderAvatar
  //（远端名字与头像的接线正是被测对象），其余用例维持空 Map 桩——开关按用例放行
  remoteNameFlags: { useRealNames: false },
}));

vi.mock('../../stores/session.store', () => ({
  useSessionStore: (selector: (s: typeof sessionState) => unknown) => selector(sessionState),
}));
vi.mock('../../stores/task.store', () => ({
  useTaskStore: Object.assign((selector: (s: typeof taskState) => unknown) => selector(taskState), {
    // 真实 AgentStreamBubble 以 getState 非响应式读取（锁 12 用例经真实
    // MessageBubble 渲染链触达）
    getState: () => taskState,
  }),
}));
vi.mock('../../stores/lane.store', () => ({
  useLaneStore: Object.assign((selector: (s: typeof laneState) => unknown) => selector(laneState), {
    getState: () => laneState,
  }),
}));
vi.mock('../../stores/stream.store', () => ({
  // mock 形状对齐真实 zustand store 接口：selector 访问 + subscribe（v2.2 起
  // MessageList 经 subscribe 做流式贴底，缺该方法会让本组件直接崩溃）+
  // getState/setState（真实 AgentStreamBubble 以 getState 读流表；锁 12 用例
  // 以 setState 注入历史聚合流）
  useStreamStore: Object.assign(
    (selector: (s: typeof streamState) => unknown) => selector(streamState),
    {
      subscribe: () => () => {},
      getState: () => streamState,
      setState: (partial: Partial<typeof streamState>) => {
        Object.assign(streamState, partial);
      },
    },
  ),
}));
vi.mock('../../lib/useBotNames', async () => {
  const actual = await vi.importActual<typeof import('../../lib/useBotNames')>('../../lib/useBotNames');
  return {
    // 远端镜像行名字解析用例（remoteNameFlags.useRealNames）走真实 hook——
    // 名字与头像的 store 接线正是被测对象；其余用例维持空 Map 桩（生产口径：
    // 历史会话用例成员表为空）
    useBotNameMap: () => (remoteNameFlags.useRealNames ? actual.useBotNameMap() : new Map()),
    // 锁 12 迁移用例经真实 AgentStreamBubble 消费（instanceId → agent 名解析）；
    // MessageList 本体不读——历史会话用例成员表为空，返回空 Map 即生产口径
    useAgentNameByInstance: () => new Map(),
    // MessageFrame / AgentReplyRow 的镜像头像解析（真实渲染链才触达）
    useRemoteSenderAvatar: (sender: string) =>
      remoteNameFlags.useRealNames ? actual.useRemoteSenderAvatar(sender) : null,
  };
});

// 桩 MessageBubble：渲染 body + data-event-type/data-msg-id，便于断言通过过滤的消息
// v2.0 A 子系统：改读 m.id / m.body（不再读 eventId / content.body）
// C3 T3：透传 cycleDelivered（data-cycle-delivered）——送达标记派生断言面
// 锁 12 迁移（P4-R4）：legacyLockFlags.useRealBubble=true 时透传真实组件——
// 该用例锁的正是真实渲染链（SubAgentEntry 委派段 / SystemEventCard 回执行）
vi.mock('./MessageBubble', async () => {
  const actual = await vi.importActual<typeof import('./MessageBubble')>('./MessageBubble');
  type BubbleProps = Parameters<typeof actual.MessageBubble>[0];
  const Stub = (props: BubbleProps) => (
    <div
      data-testid="bubble"
      data-event-type={props.message.eventType}
      data-msg-id={props.message.id}
      data-cycle-delivered={props.cycleDelivered ? '1' : undefined}
    >
      {props.message.body}
    </div>
  );
  return {
    MessageBubble: (props: BubbleProps) =>
      legacyLockFlags.useRealBubble ? <actual.MessageBubble {...props} /> : <Stub {...props} />,
  };
});

import { MessageList } from './MessageList';

/** 构造 ImMessage（默认普通 m.room.message）。v2.0 A 子系统：字段对齐 SQLite messages 表 row */
function makeMsg(overrides: Partial<ImMessage> & { id: string }): ImMessage {
  return {
    sessionId: 'sess-room',
    sender: '@bot:server',
    body: '',
    eventType: 'm.room.message',
    streamSessionId: null,
    parentStreamSessionId: null,
    segmentOf: null,
    segmentIndex: null,
    status: 'done',
    source: 'local',
    workspaceId: null,
    taskId: null,
    contextJson: null,
    createdAt: 0,
    updatedAt: 0,
    rowId: 1,
    ...overrides,
  };
}

/**
 * 成员定义夹具工厂（任务 13a 前置小项 ⑤，SessionLauncher.test 的 makeDef 同款）：
 * 全部必填字段给中性缺省，测试只覆写关心的字段——取代 `as never` 断言，
 * store 注入处不再需要任何类型断言。
 */
function makeDef(id: string, name: string, extra: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    name,
    slug: id,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: '',
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: '',
    ...extra,
  };
}

/** 把消息列表注入 mock store 后渲染 MessageList（MockContext + 等落行） */
async function renderWith(messages: ImMessage[]): Promise<void> {
  sessionState.messagesBySession = new Map([['sess-room', messages]]);
  await renderList();
}

/** 顶层渲染单元计数（Task 11 组化后）：回复组外框 + 独立行气泡桩 */
function topUnitCount(): number {
  return (
    document.querySelectorAll('[data-testid="reply-group-box"]').length +
    screen.queryAllByTestId('bubble').length
  );
}

/** Virtuoso 测试逃生口（Task 1 判定③）：视口 600px × 30px/行 = 20 行可见，
 *  覆盖本文件全部场景的行数（最大场景 ≤ 8 行）——行集全量进 DOM 供断言 */
const LIST_MOCK_VIEWPORT = { viewportHeight: 600, itemHeight: 30 };

/** 同步渲染（仅内部用——断言前须先 await 落行） */
function renderListSync(): RenderResult {
  return render(
    <VirtuosoMockContext.Provider value={LIST_MOCK_VIEWPORT}>
      <MessageList />
    </VirtuosoMockContext.Provider>,
  );
}

/** 等 Virtuoso 内部状态机落行（mock 模式实测需 ~4 个 rAF 轮——行才进 DOM，
 *  多轮尺寸 / 范围重算）。waitFor 的轮询由 RTL 的 asyncWrapper 管（裸嵌
 *  act 会与 Virtuoso 内部 act 重叠告警、破坏其状态机）。全过滤 / 零行场景
 *  恒零行——超时放行（空场景断言本来就是零行），非 act 嵌套形态 */
async function renderList(): Promise<RenderResult> {
  const view = renderListSync();
  await waitFor(
    () => {
      if (document.querySelectorAll('[data-ml-row]').length === 0) {
        throw new Error('行未挂载（虚拟列表状态机未落定）');
      }
    },
    { timeout: 300 },
  ).catch(() => undefined);
  return view;
}

beforeEach(() => {
  // 依赖态复位（防跨用例残留：锁 12 迁移用例的真实渲染链经 lane/task store
  // 读链状态——上一用例注入的链任务/实时状态不得泄漏到下一用例）
  taskState.tasks = [];
  laneState.laneStatusByTask = new Map();
  streamState.streams = new Map();
  // 加载态与激活会话复位：2026-12-09 回归锁会改写全局 loading / activeSessionId，
  // 不复位则泄漏到后续用例（store 是文件级单例）
  sessionState.activeSessionId = 'sess-room';
  sessionState.loading = false;
  sessionState.messagesBySession = new Map();
});

describe('MessageList v1.4 过滤', () => {
  it('过滤 io.momo-studio.dispatch 事件（不独立渲染）', async () => {
    await renderWith([
      makeMsg({ id: 'm1', body: '普通消息' }),
      makeMsg({
        id: 'm2',
        body: '委派内容',
        eventType: 'io.momo-studio.dispatch',
      }),
    ]);
    expect(screen.getByText('普通消息')).toBeInTheDocument();
    expect(screen.queryByText('委派内容')).not.toBeInTheDocument();
    // 顶层渲染单元恰 1（普通 agent 行成组；dispatch 行被过滤不占位）
    expect(topUnitCount()).toBe(1);
    // 被过滤行无锚点（第二道锁：同 sender 的被过滤行若漏出会并入同一外框，
    // 上面的计数分辨不出——锚点逐行在场才可分辨）
    expect(document.getElementById('msg-m2')).toBeNull();
  });

  it('过滤 io.momo-studio.task_reply 事件', async () => {
    await renderWith([
      makeMsg({ id: 'm1', body: '用户提问' }),
      makeMsg({
        id: 'm2',
        body: '回执内容',
        eventType: 'io.momo-studio.task_reply',
      }),
    ]);
    expect(screen.getByText('用户提问')).toBeInTheDocument();
    expect(screen.queryByText('回执内容')).not.toBeInTheDocument();
    expect(topUnitCount()).toBe(1);
    // 被过滤行无锚点（第二道锁，理由同上）
    expect(document.getElementById('msg-m2')).toBeNull();
  });

  it('过滤含 parentStreamSessionId 的 m.room.message', async () => {
    await renderWith([
      makeMsg({ id: 'm1', body: 'PM 回复' }),
      makeMsg({
        id: 'm2',
        body: '子 agent 嵌套回复',
        parentStreamSessionId: 'sess-1',
      }),
    ]);
    expect(screen.getByText('PM 回复')).toBeInTheDocument();
    // 子 agent 回复被过滤（应由 PM 气泡的 dispatch chip 承载，不独立渲染）
    expect(screen.queryByText('子 agent 嵌套回复')).not.toBeInTheDocument();
    expect(topUnitCount()).toBe(1);
    // 被过滤行无锚点（第二道锁，理由同上）
    expect(document.getElementById('msg-m2')).toBeNull();
  });

  it('普通消息 + 三类过滤事件混合 → 仅普通消息渲染', async () => {
    await renderWith([
      makeMsg({ id: 'm1', body: '第一条普通' }),
      makeMsg({
        id: 'm2',
        body: '委派',
        eventType: 'io.momo-studio.dispatch',
      }),
      makeMsg({
        id: 'm3',
        body: '回执',
        eventType: 'io.momo-studio.task_reply',
      }),
      makeMsg({
        id: 'm4',
        body: '子回复',
        parentStreamSessionId: 'sess-x',
      }),
      makeMsg({ id: 'm5', body: '第二条普通' }),
    ]);
    expect(screen.getByText('第一条普通')).toBeInTheDocument();
    expect(screen.getByText('第二条普通')).toBeInTheDocument();
    expect(screen.queryByText('委派')).not.toBeInTheDocument();
    expect(screen.queryByText('回执')).not.toBeInTheDocument();
    expect(screen.queryByText('子回复')).not.toBeInTheDocument();
    // 顶层渲染单元恰 1：两条普通行是同一 agent 的连续行，中间的被过滤行不
    // 打断分组 → 同框（过滤断言与分组断言各司其职）
    expect(topUnitCount()).toBe(1);
  });

  it('无 parentStreamSessionId 的普通 m.room.message 不被过滤', async () => {
    await renderWith([
      makeMsg({
        id: 'm1',
        body: '正常 agent 回复',
        streamSessionId: 'sess-9',
      }),
    ]);
    // 仅含 streamSessionId（非 parent_）的消息应正常渲染
    expect(screen.getByText('正常 agent 回复')).toBeInTheDocument();
    expect(topUnitCount()).toBe(1);
  });

  it('全部消息都被过滤时 → 渲染空（不报错，无顶层渲染单元）', async () => {
    await renderWith([
      makeMsg({
        id: 'm1',
        body: '委派',
        eventType: 'io.momo-studio.dispatch',
      }),
    ]);
    // Task 11 组化后的顶层渲染单元 = 回复组外框 + 独立行气泡桩；被过滤的行
    // 两者都不产生（计数断言在组化后依然有效，不空转）
    expect(document.querySelectorAll('[data-testid="reply-group-box"]')).toHaveLength(0);
    expect(screen.queryAllByTestId('bubble')).toHaveLength(0);
    expect(document.querySelectorAll('[id^="msg-"]')).toHaveLength(0);
    expect(screen.queryByText('委派')).not.toBeInTheDocument();
  });
});

// === 发送即贴底（2026-09-06 UI 修复 → Task 6 迁移） ===
// 契约：用户在上方浏览历史（isNearBottom=false）时，自己发送的消息追加
// （末尾 sender='owner' 且 id 新增）→ 无条件贴底并恢复跟随；追加的是
// agent 消息则维持原策略（不打断浏览）。
// Task 6：滚动容器换 react-virtuoso 后，本仓两条 scrollTo 侦听断言（依赖
// jsdom 滚动属性模拟——虚拟滚动条归 Virtuoso 内部管理，jsdom 驱不动）迁移到
// MessageList.scroll-contract.test.tsx 的数据层锁：
//   - 「浏览历史时发送自己的消息 → 强制贴底」→ forceSticky 置位 + followOutput(false)='auto' + 消费一次后清
//   - 「浏览历史时追加 agent 消息 → 不贴底」→ followOutput(false)=false（isAtBottom 分支）
// 贴底三条件的纯逻辑层锁另见 timeline-scroll.test.ts（followPolicy）。

/** 渲染并返回 rerender（供消息追加场景；MockContext 包裹） */
async function renderForRerender(messages: ImMessage[]): Promise<RenderResult> {
  sessionState.messagesBySession = new Map([['sess-room', messages]]);
  return await renderList();
}

/** 重渲染注入新消息列表（保持 Provider 包裹 + 等落行） */
async function rerenderWith(rerender: RenderResult['rerender'], messages: ImMessage[]): Promise<void> {
  sessionState.messagesBySession = new Map([['sess-room', messages]]);
  rerender(
    <VirtuosoMockContext.Provider value={LIST_MOCK_VIEWPORT}>
      <MessageList />
    </VirtuosoMockContext.Provider>,
  );
  await waitFor(
    () => {
      if (document.querySelectorAll('[data-ml-row]').length === 0) {
        throw new Error('行未挂载（虚拟列表状态机未落定）');
      }
    },
    { timeout: 300 },
  ).catch(() => undefined);
}

/** 消息追加后 rerender 并等落行（贴底断言迁移后留作追加场景的通用 helper） */
async function rerenderScene(
  view: RenderResult,
  messages: ImMessage[],
): Promise<void> {
  await rerenderWith(view.rerender, messages);
}

// ────────────────────────────────────────────────────────────────────────────
// 2026-09-08 主机 bug 回归锁：task_complete 分段行到达后 thinking/工具调用丢失
//
// 根因（v1.7.4 → v2.0 契约漂移）：groupBySegment 把父消息替换出渲染列表，
// 而 v2.0 的 thinking/tool_call/dispatch events 全挂父 messageId——分段行只是
// body 文本快照（仅一个 final{body} 事件），渲染为静态纯文本气泡。首个分段
// 到达瞬间 UI「刷新」塌缩，父消息富信息在实时/切回/重启三路全部不可见。
//
// 新契约：分段行（segmentOf 非空）不独立渲染（与 dispatch/task_reply 同列
// 过滤）——父消息是唯一显示主体（end 时 body=全部 text_delta 聚合，
// AgentStreamBubble 渲染完整 events 时间线，内容无损）。
describe('MessageList v2.0 分段行渲染契约（富信息不丢）', () => {
  it('分段行（segmentOf 非空）不独立渲染，父消息保持渲染', async () => {
    await renderWith([
      makeMsg({ id: 'u1', body: '帮我委派任务', sender: 'owner' }),
      makeMsg({
        id: 'parent-1',
        body: '完整正文（end 时 aggregateTextDeltas 全量回写）',
        streamSessionId: 'stream-S',
      }),
      makeMsg({
        id: 'seg-1',
        body: '第一段快照',
        streamSessionId: 'stream-S#seg1',
        segmentOf: 'stream-S',
        segmentIndex: 1,
      }),
      makeMsg({
        id: 'seg-2',
        body: '第二段快照',
        streamSessionId: 'stream-S#seg2',
        segmentOf: 'stream-S',
        segmentIndex: 2,
      }),
    ]);
    // 父消息必须渲染（它承载全部 events 富信息——thinking/工具调用/dispatch）
    expect(screen.getByText('完整正文（end 时 aggregateTextDeltas 全量回写）')).toBeInTheDocument();
    // 分段行是 body 快照冗余，不独立渲染
    expect(screen.queryByText('第一段快照')).not.toBeInTheDocument();
    expect(screen.queryByText('第二段快照')).not.toBeInTheDocument();
    // 顶层渲染单元恰 2：用户消息桩 + 父消息组
    expect(topUnitCount()).toBe(2);
  });

  it('孤儿分段行（父消息不在当前列表）同样不渲染（数据异常走数据修复，UI 不兜底）', async () => {
    await renderWith([
      makeMsg({ id: 'm1', body: '普通消息' }),
      makeMsg({
        id: 'seg-orphan',
        body: '孤儿分段',
        segmentOf: 'stream-gone',
        segmentIndex: 1,
      }),
    ]);
    expect(screen.getByText('普通消息')).toBeInTheDocument();
    expect(screen.queryByText('孤儿分段')).not.toBeInTheDocument();
    expect(topUnitCount()).toBe(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2026-11-22 P3：【进度分段】折叠分组退役（lane-status 实时通道取代，spec §6.3）。
// 存量分段行（sender='system' 的旧进度行）按 SystemEventCard/普通 system 气泡
// 平铺兼容，不回填不折叠——与 dispatch 回执行同一路径。
describe('MessageList 存量进度分段行平铺兼容（P3 退役后）', () => {
  /** 旧生产模板拼 body（主进程 maybeEmitProgressSegment 已删，字面量仅为存量数据形状） */
  function progressBody(label: string, toolCalls: number, changes: number): string {
    return `【进度分段】子任务 ${label} 进行中 · 工具调用累计 ${toolCalls} 次 · 文件变更累计 ${changes} 处`;
  }

  it('存量进度行随普通消息平铺渲染（不折叠、不过滤）', async () => {
    await renderWith([
      makeMsg({ id: 'n1', body: '首条普通' }),
      makeMsg({ id: 'p1', sender: 'system', body: progressBody('阶段一', 1, 0) }),
      makeMsg({ id: 'p2', sender: 'system', body: progressBody('阶段二', 4, 2) }),
      makeMsg({ id: 'n2', body: '尾条普通' }),
    ]);
    // 全部 4 条顶层可见（旧折叠卡曾把 p1/p2 收敛为单卡）；agent 普通行成组
    // 呈现（Task 11），顶层可见性与锚点不变
    expect(screen.getByText('首条普通')).toBeInTheDocument();
    expect(screen.getByText(progressBody('阶段一', 1, 0))).toBeInTheDocument();
    expect(screen.getByText(progressBody('阶段二', 4, 2))).toBeInTheDocument();
    expect(screen.getByText('尾条普通')).toBeInTheDocument();
    // 每行独立锚点（折叠时代非首行无锚点）
    expect(document.getElementById('msg-p1')).not.toBeNull();
    expect(document.getElementById('msg-p2')).not.toBeNull();
    expect(document.getElementById('msg-n1')).not.toBeNull();
    expect(document.getElementById('msg-n2')).not.toBeNull();
  });
});


// ────────────────────────────────────────────────────────────────────────────
// P3 泳道分组（spec 2026-11-22-dispatch-scheduling-linearization §6.2）：
// 里程碑留顶层（带链入口 chip）、回执行/子 agent 行归泳道、无 taskId 平铺。
describe('MessageList 泳道分组', () => {
  /** origin='dispatch' 簿记行（链 id = task id，两 ID 空间对账口径） */
  function makeDispatchTask(id: string, title: string): TaskRow {
    return {
      id,
      workspaceId: 'ws-1',
      title,
      description: '',
      status: 'in_progress',
      sourceSessionId: 'sess-room',
      sourceMessageId: null,
      creatorUserId: 'agent:pm',
      executionSessionId: null,
      assigneeAgentId: null,
      targetTeamId: null,
      targetSessionId: null,
      recurrenceParentId: null,
      recurrenceChainRoot: null,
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
      routing: { mode: 'local' },
      delegationId: null,
      origin: 'dispatch',
      parentTaskId: null,
    };
  }

  const RECEIPT_BODY = '【dispatch 回执自动送达】任务链 T-chain-1（第 1 轮）已完成（工具调用 3 次）。';

  async function renderLaneScene(messages: ImMessage[], tasks: TaskRow[]): Promise<void> {
    taskState.tasks = tasks;
    sessionState.messagesBySession = new Map([['sess-room', messages]]);
    await renderList();
  }

  it('UX rev2 bg 裁定修订：链活动会话——回执行/子 agent 行不进对话流（泳道退役，呈现进面板）', async () => {
    await renderLaneScene(
      [
        makeMsg({ id: 'u1', sender: 'owner', body: '帮我委派实现登录页' }),
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
        makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-chain-1', body: RECEIPT_BODY }),
        makeMsg({ id: 'u2', sender: 'owner', body: '后续追问' }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    // 顶层只剩 2 条用户消息；回执行/子 agent 行不独立渲染（面板链卡承载）
    expect(screen.getAllByTestId('bubble')).toHaveLength(2);
    expect(screen.queryByText(RECEIPT_BODY)).not.toBeInTheDocument();
    expect(screen.queryByText('子 agent 中间产出')).not.toBeInTheDocument();
    // 对话流内联泳道退役（P4 清场：LaneBlock 分支已删——泳道分组谓词蕴含
    // panelMode，分支对任意数据结构不可达）
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
  });

  it('UX rev2 bg 裁定修订：链内行展开交互退役（泳道不可达；面板链卡展开另有 RunPanel 套件）', async () => {
    await renderLaneScene(
      [
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
        makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-chain-1', body: RECEIPT_BODY }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    // 无泳道可展开：链消息全部不进对话流（进面板）
    expect(screen.queryByText(RECEIPT_BODY)).not.toBeInTheDocument();
    expect(screen.queryByTestId('lane-toggle')).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('bubble')).toHaveLength(0);
  });

  it('UX rev2 bg 裁定修订：里程碑行保持顶层 + 链入口 chip「在面板查看」（focusChain 定位）', async () => {
    // jsdom 未实现 scrollIntoView——enterPanelChain 的滚动需桩
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await renderLaneScene(
      [
        makeMsg({ id: 'adj-1', sender: 'system', taskId: 'T-chain-1', body: '【需裁决】任务链 T-chain-1（第 1 轮）：样式取舍' }),
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 产出' }),
        makeMsg({ id: 'acc-1', sender: 'system', taskId: 'T-chain-1', body: '【待验收】任务链 T-chain-1（交付验收）' }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    // 两条里程碑均为顶层可见行（不被链吞掉）
    expect(screen.getByText(/【需裁决】/)).toBeInTheDocument();
    expect(screen.getByText(/【待验收】/)).toBeInTheDocument();
    // 子 agent 过程行不进对话流（进面板）
    expect(screen.queryByText('子 agent 产出')).not.toBeInTheDocument();
    // 链入口 chip：改「在面板查看」，点击 → focusChain（cycleNo=null 未分组兜底组）
    const chips = screen.getAllByTitle('实现登录页');
    expect(chips.length).toBeGreaterThanOrEqual(2);
    fireEvent.click(chips[0]!);
    expect(useRunPanelStore.getState().focus).toMatchObject({ targetTaskId: 'T-chain-1', cycleNo: null });
  });

  it('无 taskId 系统行 / taskId 未命中 dispatch 链 → 平铺兼容（不归泳道）', async () => {
    await renderLaneScene(
      [
        makeMsg({ id: 'legacy-1', sender: 'system', body: '【进度分段】子任务 阶段一 进行中（存量旧行）' }),
        makeMsg({ id: 'rc-unknown', sender: 'system', taskId: 'T-gone', body: '【dispatch 回执自动送达】任务链 T-gone（链簿记行不在 store——归档/500 窗口外）' }),
        makeMsg({ id: 'kick-1', sender: 'owner', taskId: 'T-user-1', body: '任务板 kickoff 行（origin=user 不归泳道）' }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')], // 现行链但消息流无其行
    );
    expect(screen.getAllByTestId('bubble')).toHaveLength(3);
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
  });

  it('UX rev2 bg 裁定修订：lane-status 实时值的呈现面在面板链卡（泳道头退役；RunPanel 套件已锁 phase/counts）', async () => {
    // 不种 laneStatusByTask：MessageList（含桩气泡路径）不订阅 lane store，
    // 种了也不被读（空前提）；live 值的真实呈现由 RunPanel/RunChainCard 套件锁
    await renderLaneScene(
      [makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 产出' })],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    // 对话流零泳道元素；链消息不进对话流
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
    expect(screen.queryByText('子 agent 产出')).not.toBeInTheDocument();
  });

  // ── 终审 C2：rows 循环白名单口径统一 ────────────────────────────────────────
  // 黑名单降级曾把链命中的全部非里程碑行埋进泳道——【配额受限自动续跑】
  // （quota-resume insertQuotaResumeNotice 高频）、【需裁决·超时提醒】与用户
  // 兜底行（run-orphan-sweeper，spec §5.5 明文顶层）全部折叠隐藏。修复后链
  // 分支消费 isTopLevelMessage 单源口径：仅过程行（回执行前缀）/子 agent 流
  // 行归泳道。body 字面量与生产端模板对齐（勿复制口径——口径单源在
  // locate-message，此处只锁渲染面）。
  it('链命中的用户兜底系统行保持顶层：配额续跑 / 裁决超时提醒 / 用户兜底行（终审 C2）', async () => {
    await renderLaneScene(
      [
        makeMsg({
          id: 'qr-1',
          sender: 'system',
          taskId: 'T-chain-1',
          body: '【配额受限自动续跑】任务 #T-chain-1 · 实现登录页 因模型配额上限暂停，将于 14:30 自动续跑（第 1/3 次）。',
        }),
        makeMsg({
          id: 'sw-1',
          sender: 'system',
          taskId: 'T-chain-1',
          body: '【需裁决·超时提醒】任务链 T-chain-1（第 2 轮）等待裁决已超 30 分钟——请队长尽快拍板并以 dispatch_followup(T-chain-1) 下达决定续作',
        }),
        makeMsg({
          id: 'sw-2',
          sender: 'system',
          taskId: 'T-chain-1',
          body: '链 T-chain-1 等待队长裁决超时（第 2 轮，已超 30 分钟）——队长未响应裁决请求，请用户留意介入（催促队长或在任务卡手动处理）',
        }),
        makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-chain-1', body: RECEIPT_BODY }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    // 三条用户兜底行顶层可见（曾被链分支黑名单折叠隐藏）
    expect(screen.getByText(/【配额受限自动续跑】/)).toBeInTheDocument();
    expect(screen.getByText(/【需裁决·超时提醒】/)).toBeInTheDocument();
    expect(screen.getByText(/等待队长裁决超时/)).toBeInTheDocument();
    // 对照组：过程行（回执行）不占顶层（进面板）；泳道退役
    expect(screen.queryByText(RECEIPT_BODY)).not.toBeInTheDocument();
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
  });

  it('UX rev2 bg 裁定修订：子 agent 流行 / 委派事件行均不进对话流（呈现进面板）', async () => {
    await renderLaneScene(
      [
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
        makeMsg({ id: 'd-1', eventType: 'io.momo-studio.dispatch', taskId: 'T-chain-1', body: '委派事件行' }),
      ],
      [makeDispatchTask('T-chain-1', '实现登录页')],
    );
    expect(screen.queryByText('子 agent 中间产出')).not.toBeInTheDocument();
    expect(screen.queryByText('委派事件行')).not.toBeInTheDocument();
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
  });

  // ── 终审 C1 修订（UX rev2 bg 裁定）：空 task store → 补行落地 → 呈现转面板 ──
  // store 层已锁 receiveLaneStatus → ipc.task.get 补行 → 行落 store；此处锁
  // 「tasks 就位 → 链行剔除谓词命中（taskId 命中 dispatch 簿记行）→ 过程行
  // 退出对话流」的渲染转移（panelMode 谓词已随 LaneBlock 退役）。
  it('空 task store（回执行顶层兼容）→ 补行落地重渲染 → 过程行退出对话流（进面板）', async () => {
    const messages = [
      makeMsg({ id: 'u1', sender: 'owner', body: '帮我委派实现登录页' }),
      makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-live-1', body: '【dispatch 回执自动送达】任务链 T-live-1（第 1 轮）已完成（工具调用 3 次）。' }),
    ];
    sessionState.messagesBySession = new Map([['sess-room', messages]]);
    taskState.tasks = [];
    const view = await renderList();

    // 补行前：链簿记行缺席 → 回执行按顶层兼容平铺
    expect(screen.getByText(/【dispatch 回执自动送达】/)).toBeInTheDocument();

    // 补行落地（lane-status 触发 ipc.task.get → tasks 就位，store 层已锁）
    taskState.tasks = [makeDispatchTask('T-live-1', '实现登录页')];
    rerenderScene(view, messages);

    expect(screen.queryByText(/【dispatch 回执自动送达】/)).not.toBeInTheDocument();
    expect(screen.getAllByTestId('bubble')).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// C3 T1 周期行渲染（spec 2026-11-22-conversation-cycle-model §8.2/§8.4）：
// 锚点行顶层单行卡；锚点 + 同号汇总合并呈现（锚点头 + 汇总体，数据两行保留）；
// 周期会话过程行不进对话流（面板承载——降级隐藏裁定见 C3 报告）。
describe('MessageList 周期行渲染（C3）', () => {
  function makeDispatchTaskLite(id: string, title: string): TaskRow {
    return {
      id,
      workspaceId: 'ws-1',
      title,
      description: '',
      status: 'in_progress',
      sourceSessionId: 'sess-room',
      sourceMessageId: null,
      creatorUserId: 'agent:pm',
      executionSessionId: null,
      assigneeAgentId: null,
      targetTeamId: null,
      targetSessionId: null,
      recurrenceParentId: null,
      recurrenceChainRoot: null,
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
      routing: { mode: 'local' },
      delegationId: null,
      origin: 'dispatch',
      parentTaskId: null,
    };
  }

  function anchorMsg(id: string, cycleNo: number, taskIds: string[], status: 'open' | 'closed'): ImMessage {
    return makeMsg({ id, sender: 'system', eventType: 'cycle_anchor', body: JSON.stringify({ cycleNo, taskIds, status }) });
  }

  function summaryMsg(id: string, cycleNo: number, variant: string): ImMessage {
    return makeMsg({
      id,
      sender: 'system',
      eventType: 'cycle_summary',
      body: JSON.stringify({
        cycleNo,
        variant,
        verdicts: [{ taskId: 'T-a', outcome: 'accepted', note: '验收通过' }],
        conclusion: `周期 #${cycleNo} 正常收尾`,
      }),
    });
  }

  async function renderCycleScene(messages: ImMessage[], tasks: TaskRow[]): Promise<void> {
    taskState.tasks = tasks;
    sessionState.messagesBySession = new Map([['sess-room', messages]]);
    await renderList();
  }

  it('UX rev2 ①方案 B：进行中周期——锚点行不渲染（对话流零周期行）', async () => {
    await renderCycleScene(
      [
        makeMsg({ id: 'u1', sender: 'owner', body: '帮我排期实现' }),
        anchorMsg('an-1', 1, ['T-a'], 'open'),
        makeMsg({ id: 'm1', sender: 'owner', body: '周期内的用户消息' }),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页')],
    );
    expect(screen.queryByTestId('cycle-anchor-row')).not.toBeInTheDocument();
    expect(screen.queryByText(/周期 #1/)).not.toBeInTheDocument();
    // 锚点行不是普通气泡（方案 B = 跳过，不降级平铺）
    expect(screen.queryAllByTestId('bubble')).toHaveLength(2);
  });

  it('UX rev2 bg 裁定修订（验收 1-3 实录）：bg 多链会话（无锚点）→ 泳道隐藏进面板 + 子 agent 过程行不进对话流 + 里程碑 chip「在面板查看」', async () => {
    window.HTMLElement.prototype.scrollIntoView = () => {};
    await renderCycleScene(
      [
        makeMsg({ id: 'u1', sender: 'owner', body: '做检查' }),
        makeMsg({ id: 'adj-1', sender: 'system', taskId: 'T-bg1', body: '【需裁决】任务链 T-bg1（第 1 轮）：样式取舍' }),
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-bg1', parentStreamSessionId: 's-pm', body: '审查中' }),
      ],
      [makeDispatchTaskLite('T-bg1', 'A 包审查')],
    );
    // 泳道降级隐藏（无锚点但有多链——呈现进面板）
    expect(screen.queryByTestId('lane-T-bg1')).not.toBeInTheDocument();
    expect(screen.queryByText('审查中')).not.toBeInTheDocument();
    // 里程碑 chip 改「在面板查看」（focusChain 定位到未分组兜底组）
    expect(screen.getByTitle('在面板查看')).toBeInTheDocument();
    expect(screen.queryByTitle('展开任务泳道')).toBeNull();
  });

  it('UX rev2 ①方案 B：闭合周期——锚点行与汇总卡均不渲染', async () => {    await renderCycleScene(
      [
        makeMsg({ id: 'u1', sender: 'owner', body: '帮我排期实现' }),
        anchorMsg('an-2', 2, ['T-a'], 'closed'),
        summaryMsg('sm-2', 2, 'normal'),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页')],
    );
    expect(screen.queryByText(/周期 #2/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('verdict-T-a')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cycle-conclusion')).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('bubble')).toHaveLength(1);
  });

  it('UX rev2 ①方案 B：孤儿汇总行（锚点不在窗口）同样不渲染（信息全在面板）', async () => {
    await renderCycleScene(
      [summaryMsg('sm-9', 9, 'user_ended')],
      [],
    );
    expect(screen.queryByTestId('cycle-conclusion')).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('bubble')).toHaveLength(0);
  });

  it('坏载荷周期行 → 按普通 system 行平铺降级（不吞可见性、不抛错）', async () => {
    await renderCycleScene(
      [
        makeMsg({ id: 'bad-a', sender: 'system', eventType: 'cycle_anchor', body: 'not-json' }),
        makeMsg({ id: 'bad-s', sender: 'system', eventType: 'cycle_summary', body: '{"cycleNo":1}' }),
      ],
      [],
    );
    expect(screen.getAllByTestId('bubble')).toHaveLength(2);
  });

  // ── C3 T2 泳道降级裁定：周期会话对话流不再内联泳道，过程全进面板 ────────────
  it('周期会话：过程行/子 agent 行不进对话流（内联泳道降级隐藏）；里程碑行保持顶层', async () => {
    await renderCycleScene(
      [
        anchorMsg('an-1', 1, ['T-a'], 'open'),
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-a', parentStreamSessionId: 's-pm', body: '子 agent 中间产出' }),
        makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-a', body: '【dispatch 回执自动送达】任务链 T-a（第 1 轮）已完成（工具调用 3 次）。' }),
        makeMsg({ id: 'adj-1', sender: 'system', taskId: 'T-a', body: '【需裁决】任务链 T-a：样式取舍' }),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页')],
    );
    // 无内联泳道块；过程行不占顶层
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
    expect(screen.queryByText('子 agent 中间产出')).not.toBeInTheDocument();
    expect(screen.queryByText(/【dispatch 回执自动送达】/)).not.toBeInTheDocument();
    // 里程碑行（决策记录）保持顶层
    expect(screen.getByText(/【需裁决】/)).toBeInTheDocument();
  });

  it('UX rev2 bg 裁定修订：旧会话（无周期行但有多链）——泳道进面板（原 P3「零变化」裁定经验收 1-3 实录推翻）', async () => {
    await renderCycleScene(
      [
        makeMsg({ id: 'u1', sender: 'owner', body: '帮我委派实现登录页' }),
        makeMsg({ id: 'rc-1', sender: 'system', taskId: 'T-chain-1', body: '【dispatch 回执自动送达】任务链 T-chain-1（第 1 轮）已完成（工具调用 3 次）。' }),
      ],
      [makeDispatchTaskLite('T-chain-1', '实现登录页')],
    );
    // 链消息不进对话流；泳道退役（呈现进面板未分组兜底组）
    expect(screen.queryByTestId(/lane-.*/)).not.toBeInTheDocument();
    expect(screen.getAllByTestId('bubble')).toHaveLength(1);
  });

  // ── C3 T3 周期内送达标记：open 周期后的用户消息带 cycleDelivered ──────────
  it('open 周期内用户消息带送达标记；agent 消息 / 闭合周期后 / 周期外不带', async () => {
    await renderCycleScene(
      [
        // 周期外用户消息（锚点之前）——不带标记
        makeMsg({ id: 'u0', sender: 'owner', body: '开工前的话' }),
        anchorMsg('an-1', 1, ['T-a'], 'open'),
        // open 周期内的用户消息——带标记（已送达队长）
        makeMsg({ id: 'u1', sender: 'owner', body: '补充：用 shadcn 风格' }),
        // 周期内 agent 消息——不带（标记只描述用户输入的注入去向）
        makeMsg({ id: 'a1', sender: 'agent-coder', body: '收到' }),
        // 闭合周期（锚点原行改写）后——周期已结束，历史用户消息标记随之消失
        anchorMsg('an-2', 2, ['T-a'], 'closed'),
        makeMsg({ id: 'u2', sender: 'owner', body: '下一轮问题' }),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页')],
    );
    const deliveredOf = (id: string): string | null =>
      document.querySelector(`[data-msg-id="${id}"]`)?.getAttribute('data-cycle-delivered') ?? null;
    expect(deliveredOf('u0')).toBeNull();
    expect(deliveredOf('u1')).toBe('1');
    expect(deliveredOf('a1')).toBeNull();
    expect(deliveredOf('u2')).toBeNull();
  });

  // ── C4 里程碑 chip 双语境：周期会话「在面板查看」/ 非周期保持展开泳道 ────────
  it('周期会话：里程碑 chip 改「在面板查看」——点击 → focusChain 链级定位（周期分组号）', async () => {
    window.HTMLElement.prototype.scrollIntoView = () => {};
    useRightDockStore.setState({ collapsed: true, activeTab: 'browser', touchedSession: null });
    useRunPanelStore.setState({ focus: null });
    await renderCycleScene(
      [
        anchorMsg('an-1', 1, ['T-a'], 'open'),
        makeMsg({ id: 'adj-1', sender: 'system', taskId: 'T-a', body: '【需裁决】任务链 T-a（第 1 轮）：样式取舍' }),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页')],
    );
    // 提示语切换：不再声称展开（周期会话无内联泳道——死交互修复）
    expect(screen.getByTitle('在面板查看')).toBeInTheDocument();
    expect(screen.queryByTitle('展开任务泳道')).toBeNull();
    fireEvent.click(screen.getByTitle('实现登录页'));
    // 链级定位请求：目标链 + 所属周期分组 + reveal run（UX rev2 ④：展开
    // Dock + 切运行 tab——折叠语义归 right-dock.store）
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: 1,
      targetTaskId: 'T-a',
      seq: expect.any(Number),
    });
    expect(useRightDockStore.getState().collapsed).toBe(false);
    expect(useRightDockStore.getState().activeTab).toBe('run');
    useRunPanelStore.getState().clearFocus();
  });

  it('周期会话：链不在任何锚点下（bg 链里程碑）→ focusChain 落未分组兜底组（cycleNo=null）', async () => {
    await renderCycleScene(
      [
        anchorMsg('an-1', 1, ['T-a'], 'open'),
        makeMsg({ id: 'adj-bg', sender: 'system', taskId: 'T-bg', body: '【需裁决】任务链 T-bg：后台链裁决' }),
      ],
      [makeDispatchTaskLite('T-a', '实现登录页'), makeDispatchTaskLite('T-bg', '后台链')],
    );
    fireEvent.click(screen.getByTitle('后台链'));
    expect(useRunPanelStore.getState().focus).toEqual({
      cycleNo: null,
      targetTaskId: 'T-bg',
      seq: expect.any(Number),
    });
    useRunPanelStore.getState().clearFocus();
  });

  it('UX rev2 bg 裁定修订：无锚点多链会话——chip 同样「在面板查看」（原 P3 展开泳道行为推翻；不写周期定位而落未分组兜底组）', async () => {
    window.HTMLElement.prototype.scrollIntoView = () => {};
    useRunPanelStore.setState({ focus: null });
    await renderCycleScene(
      [
        makeMsg({ id: 'adj-1', sender: 'system', taskId: 'T-chain-1', body: '【需裁决】任务链 T-chain-1（第 1 轮）：样式取舍' }),
        makeMsg({ id: 'sub-1', sender: 'agent-sub', taskId: 'T-chain-1', parentStreamSessionId: 's-pm', body: '子 agent 产出' }),
      ],
      [makeDispatchTaskLite('T-chain-1', '实现登录页')],
    );
    expect(screen.getByTitle('在面板查看')).toBeInTheDocument();
    fireEvent.click(screen.getAllByTitle('实现登录页')[0]!);
    // 链级定位：目标链 + cycleNo=null（未分组兜底组——无锚点会话的链归属）
    expect(useRunPanelStore.getState().focus).toMatchObject({ targetTaskId: 'T-chain-1', cycleNo: null });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Task 11 回复组呈现（spec 2026-11-26-autonomous-leader-continuous-reply §7.1/
// §7.7/§7.8 + AL-R29）：连续 agent 行与回执行同框；用户消息断开；旧会话单回合
// 呈现不变；无组回执行走回执行组件；交接行打断外框并带链入口 chip。
describe('MessageList 回复组呈现（Task 11）', () => {
  /** origin='dispatch' 簿记行 lite 版（链集合对账——泳道 describe 内同形状 helper 的最小副本） */
  function makeDispatchTask(id: string, title: string): TaskRow {
    return {
      id,
      workspaceId: 'ws-1',
      title,
      description: '',
      status: 'in_progress',
      sourceSessionId: 'sess-room',
      sourceMessageId: null,
      creatorUserId: 'agent:pm',
      executionSessionId: null,
      assigneeAgentId: null,
      targetTeamId: null,
      targetSessionId: null,
      recurrenceParentId: null,
      recurrenceChainRoot: null,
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
      routing: { mode: 'local' },
      delegationId: null,
      origin: 'dispatch',
      parentTaskId: null,
    };
  }

  /** 带结构化标记的回执行（isReceiptRow 命中 → 归入当前组） */
  function receiptMsg(id: string, taskId: string): ImMessage {
    return makeMsg({
      id,
      sender: 'system',
      taskId,
      body: `【dispatch 回执自动送达】任务链 ${taskId}（第 1 轮）已完成。`,
      contextJson: JSON.stringify({ kind: 'receipt', taskId, round: 1, status: 'completed' }),
    });
  }

  /** 交接行（【待验收】前缀 + handoff 标记——不是回执行，打断分组 §7.5） */
  function handoffMsg(id: string, taskId: string): ImMessage {
    return makeMsg({
      id,
      sender: 'system',
      taskId,
      body: `【待验收】任务链 ${taskId}（交付验收）：子 agent 已提交交付，等待验收。`,
      contextJson: JSON.stringify({ kind: 'handoff', taskId, state: 'submitted' }),
    });
  }

  const boxOf = (): number => document.querySelectorAll('[data-testid="reply-group-box"]').length;

  it('连续 agent 行与回执行同框（组内保原序：正文 < 回执 < 正文）', async () => {
    await renderWith([
      makeMsg({ id: 'a1', sender: 'agent-x', body: '第一段回应' }),
      receiptMsg('r1', 'T-g1'),
      makeMsg({ id: 'a2', sender: 'agent-x', body: '第二段回应' }),
    ]);
    expect(boxOf()).toBe(1);
    // 行级渲染后组框拆为片段：保原序断言移到 flat 行序（flat 序 = 原组内序）
    const text = document.body.textContent!;
    expect(text.indexOf('第一段回应')).toBeLessThan(text.indexOf('已返回'));
    expect(text.indexOf('已返回')).toBeLessThan(text.indexOf('第二段回应'));
    // 回执行组件在场（不再是通用系统卡）
    expect(screen.getByText('已返回')).toBeInTheDocument();
    // 锚点逐行保留（行级化后锚点在行容器上）
    expect(document.getElementById('msg-r1')).not.toBeNull();
    // 行级渲染结构（Task 5）：3 个行容器、组边界锚在、状态行随末行
    const rowEls = document.querySelectorAll('[data-ml-row]');
    expect(rowEls).toHaveLength(3);
    expect(rowEls[0]!.hasAttribute('data-group-first')).toBe(true);
    expect(rowEls[2]!.hasAttribute('data-group-last')).toBe(true);
    expect(rowEls[2]!.contains(document.querySelector('[data-testid="reply-group-status"]')!)).toBe(true);
  });

  it('用户消息断开外框（前后 agent 行分属两组）', async () => {
    await renderWith([
      makeMsg({ id: 'a1', sender: 'agent-x', body: '第一段回应' }),
      makeMsg({ id: 'u1', sender: 'owner', body: '插话' }),
      makeMsg({ id: 'a2', sender: 'agent-x', body: '第二段回应' }),
    ]);
    expect(boxOf()).toBe(2);
  });

  it('旧会话的单回合呈现为一个回复组（§7.8 同规则渲染、无迁移——外框是用户的明确选择）', async () => {
    await renderWith([
      makeMsg({ id: 'u1', sender: 'owner', body: '问题' }),
      makeMsg({ id: 'a1', sender: 'agent-x', body: '回答' }),
    ]);
    // 单回合 = 一个组（恰一个外框），正文在场
    expect(document.querySelectorAll('[data-testid="reply-group-box"]')).toHaveLength(1);
    expect(screen.getByText('回答')).toBeInTheDocument();
  });

  it('会话开头就是一条回执行（前面没有 agent 行）→ 对话流里出现的是回执行组件（AL-R29）', async () => {
    await renderWith([receiptMsg('r1', 'T-g2')]);
    // 用回执行组件作为单独的行渲染：状态词在场
    expect(screen.getByText('已返回')).toBeInTheDocument();
    // 不套外框、不单独成组
    expect(boxOf()).toBe(0);
  });

  /**
   * C-1 全链路种子（生产时序，复审核实）：主 agent 行 = 流 start 落库（1000，
   * 早）；周期锚点 = 第一次派发落库（2000）；子消息行 = 子流 start 落库（3000）。
   * 派出本周期链的组，其主 agent 行必然早于锚点。
   */
  function seedProdTimingScene(mainStatus: 'done' | 'streaming'): ImMessage {
    const mainRow = makeMsg({
      id: 'm-main', sender: 'agent-x', streamSessionId: 'pm-1',
      body: mainStatus === 'done' ? '派出去了，我收工等结果。' : '派出去了，我继续干活。',
      createdAt: 1000,
    });
    const anchor = makeMsg({
      id: 'an-1', sender: 'system', eventType: 'cycle_anchor', createdAt: 2000,
      body: JSON.stringify({ cycleNo: 1, taskIds: ['T-1', 'T-2'], status: 'open' }),
    });
    const child1 = makeMsg({ id: 'm-c1', sender: 'agent-sub', streamSessionId: 'ss-1', parentStreamSessionId: 'pm-1', taskId: 'T-1', createdAt: 3000 });
    const child2 = makeMsg({ id: 'm-c2', sender: 'agent-sub', streamSessionId: 'ss-2', parentStreamSessionId: 'pm-1', taskId: 'T-2', createdAt: 3000 });
    sessionState.messagesBySession = new Map([['sess-room', [mainRow, anchor, child1, child2]]]);
    const dispatches = [
      { callId: 'd1', toolName: 'dispatch:研究员', subStreamSessionId: 'ss-1', subAgentName: '研究员', task: '', status: 'dispatched' as const },
      { callId: 'd2', toolName: 'dispatch:码农', subStreamSessionId: 'ss-2', subAgentName: '码农', task: '', status: 'dispatched' as const },
    ];
    // 组内行的流（组行渲染走真实 AgentReplyRow——mock store 经 getState 读流表）。
    // 1 次工具：流式文案的计数段要求族计数 > 0（既有文案规则），否则降级纯
    // 「处理中」、在途段不出现
    streamState.streams = new Map([
      [
        mainRow.id,
        {
          thinking: '', text: mainRow.body, todos: [],
          toolCalls: [{ callId: 'c1', toolName: 'read_file', args: {}, result: 'ok', success: true }],
          dispatches,
          status: mainStatus, events: [], messageId: mainRow.id, startedAt: 0,
          segments: dispatches.map((d) => ({ kind: 'dispatch' as const, ...d })),
        },
      ],
    ]);
    const taskOf = (id: string): TaskRow => ({
      ...makeDispatchTask(id, id === 'T-1' ? '研究员链' : '码农链'),
      status: 'in_progress',
    });
    taskState.tasks = [taskOf('T-1'), taskOf('T-2')];
    laneState.laneStatusByTask = new Map([
      ['T-1', { sessionId: 'sess-room', toolCalls: 0, fileChanges: 0, phase: 'active' as const, updatedAt: 0, taskId: 'T-1' }],
      ['T-2', { sessionId: 'sess-room', toolCalls: 0, fileChanges: 0, phase: 'active' as const, updatedAt: 0, taskId: 'T-2' }],
    ]);
    return mainRow;
  }

  it('C-1 全链路 1：主行早于锚点、已收工、派发命中两链 → 等待 2（经真实 MessageList，生产时序）', async () => {
    seedProdTimingScene('done');
    await renderList();
    expect(document.querySelectorAll('[data-testid="reply-group-box"]')).toHaveLength(1);
    const status = document.querySelector('[data-testid="reply-group-status"]');
    expect(status).not.toBeNull();
    expect(status).toHaveTextContent('等待 2 个子 agent 返回');
    expect(status!.textContent).not.toContain('已结束');
  });

  it('C-1 全链路 2：同一组、主行仍在输出 → 流式文案含 2 个子任务在途（周期外门不压流式）', async () => {
    seedProdTimingScene('streaming');
    await renderList();
    expect(document.querySelectorAll('[data-testid="reply-group-box"]')).toHaveLength(1);
    const status = document.querySelector('[data-testid="reply-group-status"]');
    expect(status).not.toBeNull();
    expect(status).toHaveTextContent('处理中');
    expect(status).toHaveTextContent('2 个子任务在途');
    expect(status!.textContent).not.toContain('已结束');
  });

  it('交接行打断外框并带链入口 chip（§7.5：沿用里程碑行顶层渲染）', async () => {
    window.HTMLElement.prototype.scrollIntoView = () => {};
    taskState.tasks = [makeDispatchTask('T-h1', '实现登录页')];
    await renderWith([
      makeMsg({ id: 'a1', sender: 'agent-x', body: '第一段回应' }),
      handoffMsg('h1', 'T-h1'),
      makeMsg({ id: 'a2', sender: 'agent-x', body: '第二段回应' }),
    ]);
    // 交接行打断：前后两组 + 交接行顶层
    expect(boxOf()).toBe(2);
    expect(screen.getByText(/【待验收】任务链 T-h1/)).toBeInTheDocument();
    // 链入口 chip：点击 → focusChain（沿用里程碑路径）
    fireEvent.click(screen.getByTitle('实现登录页'));
    expect(useRunPanelStore.getState().focus).toMatchObject({ targetTaskId: 'T-h1' });
  });
});


describe('MessageList — 锁 12 存量会话呈现（§9.5：delegated 段 + 旧系统行）', () => {
  // 真实 MessageBubble 渲染链放行（describe 级开关——其余用例维持桩）
  beforeEach(() => {
    legacyLockFlags.useRealBubble = true;
    // ChangesChip 挂载即懒查 journal（本用例 workspaceId=null 不会触发——桩兜底）
    (globalThis as unknown as { window: { api: unknown } }).window.api = {
      journal: { list: vi.fn().mockResolvedValue([]) },
    };
  });

  afterEach(() => {
    legacyLockFlags.useRealBubble = false;
    delete (globalThis as unknown as { window: { api?: unknown } }).window.api;
    // session 态复位（B3）：本组用例改写 activeSessionId / messagesBySession，
    // 而 session store 是文件级单例——不复位则泄漏到后续用例（迁移初期靠
    // 用例恰好排在文件末尾掩盖，顺序不是保障）
    sessionState.activeSessionId = 'sess-room';
    sessionState.messagesBySession = new Map();
  });

  it('含 delegated 段与旧系统行的历史会话（归档：无任务行）渲染不崩溃，旧行原样保留', async () => {
    const sessionId = '!history:server';
    const oldMsg = makeMsg({
      id: 'm-hist',
      sessionId,
      sender: '@bot:server',
      body: '旧回合正文',
      status: 'done',
      streamSessionId: 'pm-old',
    });
    // 旧【dispatch 回执自动送达】过程行（P1 生产格式——SystemEventCard 首行结构化解析）
    const receiptRow = makeMsg({
      id: 'm-receipt',
      sessionId,
      sender: 'system',
      taskId: 'T-old',
      body: '【dispatch 回执自动送达】任务链 T-old（第 2 轮）已完成（工具调用 3 次）。\n登录页断言已补齐。',
    });
    // 旧【待验收】里程碑行
    const acceptRow = makeMsg({
      id: 'm-accept',
      sessionId,
      sender: 'system',
      taskId: 'T-old',
      body: '【待验收】任务链 T-old 已提交，等待验收',
    });
    sessionState.activeSessionId = sessionId;
    sessionState.messagesBySession = new Map([[sessionId, [oldMsg, receiptRow, acceptRow]]]);

    // 历史流经真实聚合器重建（生产者→消费者契约，momo-test-rules 铁律 4）：
    // 旧 bg 委派（dispatch_bg:*）在流终态仍未收割 → delegated（仅历史数据）
    const events: MessageEventRow[] = [
      {
        id: 'e1',
        messageId: 'm-hist',
        seq: 1,
        eventType: 'tool_call_start',
        payload: {
          callId: 'b1',
          toolName: 'dispatch_bg:coder',
          args: { task: '后台复核登录页断言' },
          isDispatch: true,
          subStreamSessionId: 'ss-old',
          subAgentName: 'coder',
        },
        createdAt: 1,
      },
      { id: 'e2', messageId: 'm-hist', seq: 2, eventType: 'text_delta', payload: { text: '旧回合正文' }, createdAt: 2 },
      { id: 'e3', messageId: 'm-hist', seq: 3, eventType: 'final', payload: { status: 'done' }, createdAt: 3 },
    ];
    const historical = aggregateEvents(events);
    expect(historical.dispatches[0]!.status).toBe('delegated');
    streamState.streams = new Map([
      ['m-hist', { ...historical, messageId: 'm-hist', startedAt: 1 }],
    ]);

    // 第一层：历史会话整体渲染不抛错（归档无任务行：反查 miss → 回落段状态）
    await renderList();

    // delegated → 「已派出」：Send 图标 + 中性行（§9.2 回落表；label 不进 DOM，
    // §9.1 行形态五段无状态文字位——按图标 + toneCls 断言）
    const sendIcon = document.querySelector('svg.lucide-send');
    expect(sendIcon).not.toBeNull();
    const entryRow = sendIcon!.closest('button')!;
    expect(entryRow.className).toContain('bg-surface-3 text-secondary');
    expect(entryRow.textContent).toContain('coder');

    // 旧系统行原样保留：回执行走既有结构化摘要，【待验收】行按正文前缀呈现
    expect(screen.getByText('子任务回执 · 已完成 · 第 2 轮 · 工具调用 3 次')).toBeInTheDocument();
    expect(screen.getByText(/【待验收】任务链 T-old 已提交，等待验收/)).toBeInTheDocument();
    // 回执行 body 数据面完整（展开可见原文——P3 未改写/未吞并旧系统行）
    fireEvent.click(screen.getByText('子任务回执 · 已完成 · 第 2 轮 · 工具调用 3 次'));
    expect(screen.getByText(/【dispatch 回执自动送达】任务链 T-old（第 2 轮）已完成/)).toBeInTheDocument();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2026-12-09 发送后白屏回归锁：会话列表刷新（全局 loading=true）不得卸载
// 已渲染的消息时间线。根因：handleSend 发送后 await loadSessions()，loadSessions
// 把全局 loading 置真；MessageList 曾把「列表刷新」误当成「当前会话消息加载」。
describe('MessageList 加载态与时间线生命周期', () => {
  it('后台会话列表刷新（loading=true）时已渲染的消息时间线不被卸载', async () => {
    const view = await renderForRerender([makeMsg({ id: 'keep-1', body: '长任务回复' })]);
    expect(screen.getByText('长任务回复')).toBeInTheDocument();

    // 模拟 handleSend → loadSessions：loading 置真，messages 引用不变
    sessionState.loading = true;
    await rerenderScene(view, [makeMsg({ id: 'keep-1', body: '长任务回复' })]);

    expect(screen.getByText('长任务回复')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });

  it('当前会话无消息缓存且 loading=true → 仍显示「加载中…」', async () => {
    sessionState.messagesBySession = new Map();
    sessionState.loading = true;
    renderListSync();
    expect(screen.getByText('加载中…')).toBeInTheDocument();
  });

  it('已加载的空会话遇到后台刷新 → 显示「暂无消息」，不退回「加载中…」', async () => {
    sessionState.messagesBySession = new Map([['sess-room', []]]);
    sessionState.loading = true;
    renderListSync();
    expect(screen.getByText('暂无消息')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });

  it('未选择会话时「未选择会话」优先于加载态', async () => {
    sessionState.activeSessionId = null;
    sessionState.loading = true;
    renderListSync();
    expect(screen.getByText('未选择会话')).toBeInTheDocument();
    expect(screen.queryByText('加载中…')).not.toBeInTheDocument();
  });
});

// ── 远端镜像行名字与头像解析（任务 12，设计 §7.7）─────────────────────────
// 镜像行 sender（remote-agent: / remote-operator:）的显示名经 useBotNameMap 的
// 远端登记（lib/remote-names 单源），头像经 useRemoteSenderAvatar 取本地同 slug
// 成员的 iconEmoji。用例走真实 hook（remoteNameFlags 放行）——接线正是被测对象。
describe('MessageList — 远端镜像行名字与头像解析（任务 12）', () => {
  const remoteSummary = {
    id: 'sess-room',
    workspaceId: 'ws-1',
    title: '远端会话',
    kind: 'chat',
    sessionType: null,
    members: [],
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: 'n1',
      nodeName: '办公机',
      workspaceName: '投标项目部',
      state: 'live',
      agents: [
        { slug: 'architect', name: '架构师', isLeader: true, modelName: null },
        { slug: 'researcher', name: '研究员', isLeader: false, modelName: null },
      ],
    },
  } as unknown as SessionSummary;

  // 本地定义 / 成员的名字与对端给的 name（「架构师」）刻意不同——「本地名优先」
  // 失效（回落对端名）时下面的断言会红（任务 13a 前置小项 ③）
  const architectDef = makeDef('def-1', '本地架构师', { slug: 'architect', iconEmoji: '🧭' });

  beforeEach(() => {
    remoteNameFlags.useRealNames = true;
    sessionState.sessions = [remoteSummary];
    useAgentStore.setState({
      definitions: [architectDef],
      members: [
        {
          instanceId: 'inst-1', workspaceId: 'ws-1', agentDefinitionId: 'def-1',
          agentUserId: '@architect:local', agentName: '本地架构师', iconEmoji: '🧭',
          hasApiKeyOverride: false, lastRunning: true, createdAt: '',
        },
      ],
    });
  });

  afterEach(() => {
    remoteNameFlags.useRealNames = false;
    // 先卸载再复位 store：组件还挂载时 setState 会让 zustand 订阅者在测试外重渲染
    cleanup();
    sessionState.sessions = [];
    useAgentStore.setState({ members: [], definitions: [] });
  });

  it('remote-agent:<slug> 行头部显示本地同 slug 成员的名字；头像取本地成员的 iconEmoji', async () => {
    await renderWith([makeMsg({ id: 'm-1', sender: 'remote-agent:architect', body: '远端回复甲' })]);
    // 本地名与对端 name 刻意不同（本地「本地架构师」对对端「架构师」——任务 13a
    // 前置小项 ③，「本地名优先」失效时这条断言会红）；对端给的 name 不出现在行头
    expect(screen.getByText('本地架构师')).toBeInTheDocument();
    expect(screen.queryByText('架构师')).not.toBeInTheDocument();
    const row = screen.getByText('本地架构师').closest('[data-ml-row]')!;
    expect(row.querySelector('.w-8')?.textContent).toBe('🧭');
  });

  it('本地没有同 slug 成员（对端独有智能体）→ 用对端 name，头像回落稳定哈希', async () => {
    await renderWith([makeMsg({ id: 'm-1', sender: 'remote-agent:researcher', body: '远端回复乙' })]);
    expect(screen.getByText('研究员')).toBeInTheDocument();
    const row = screen.getByText('研究员').closest('[data-ml-row]')!;
    const avatar = row.querySelector('.w-8')?.textContent ?? '';
    expect(avatar).not.toBe('');
    expect(avatar).not.toBe('🧭');
  });

  it('remote-operator:<nodeId> 行显示节点名（remote.nodeName）', async () => {
    await renderWith([makeMsg({ id: 'm-1', sender: 'remote-operator:n1', body: '对端操作者消息' })]);
    expect(screen.getByText('办公机')).toBeInTheDocument();
  });
});
