// renderer/src/lib/locate-message.test.ts
//
// 定位链路测试（G2 + 2026-12-13 时间线虚拟化 Task 7）：分页循环 / 悬空降级 /
// 执行会话锚点 / 桥接线（已注册走桥、未注册降级、查表 miss 布尔透传）。
// store 用真实模块 + setState 覆写动作（selectSession/loadOlder 为 spy）；
// 定位终段经 timeline-scroll-bridge——桥用真实模块 + 注册假 API（momo-test-rules
// mock 收窄：只断言「调用参数 + 返回布尔」；scrollToIndex / flash 行为面由
// MessageList.scroll-contract.test.tsx 锁，Task 6）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useSessionStore } from '../stores/session.store';
import { useUiStore } from '../stores/ui.store';
import {
  locateMessage,
  locateTaskExecution,
  revealMessage,
  isTopLevelMessage,
  isLaneMilestoneRow,
} from './locate-message';
import {
  registerTimelineScroll,
  unregisterTimelineScroll,
  getTimelineScroll,
  type TimelineScrollApi,
} from './timeline-scroll-bridge';
import type { ImMessage } from '../ipc/types';

function makeMsg(overrides: Partial<ImMessage> = {}): ImMessage {
  return {
    id: 'm-1', sessionId: 'ses-1', sender: 'owner', body: '', eventType: 'm.room.message',
    streamSessionId: null, parentStreamSessionId: null, segmentOf: null, segmentIndex: null,
    status: 'done', source: 'local', workspaceId: 'ws-1', taskId: null, contextJson: null,
    createdAt: 1, updatedAt: 1, rowId: 1, ...overrides,
  };
}

/** 桥替身的 scrollToMessage mock 类型（fakeBridge 回传给用例做调用断言） */
type ScrollToMessageMock = ReturnType<typeof vi.fn<(messageId: string) => Promise<boolean>>>;

/**
 * 注册假桥（虚拟化定位流替身）：revealMessage 只消费布尔——返回 scrollToMessage
 * mock 供用例断言调用参数。afterEach 统一注销防跨用例泄漏（桥是模块级单例）。
 */
function fakeBridge(returns: boolean): ScrollToMessageMock {
  const scrollToMessage = vi.fn<(messageId: string) => Promise<boolean>>();
  scrollToMessage.mockResolvedValue(returns);
  registerTimelineScroll({ scrollToMessage } satisfies TimelineScrollApi);
  return scrollToMessage;
}

beforeEach(() => {
  // 最小 window.api 桩：session.store 顶层 import ipc client（Proxy 透传），
  // store 动作已被 setState 覆写不会真正触达 IPC——此桩仅保 import 期安全
  (globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api = {};
  useUiStore.setState({ setActiveView: vi.fn() } as never);
  // loadOlderError 复位：错误路径用例经 spy 写入后跨用例残留会污染后续循环判定
  useSessionStore.setState({ loadOlderError: null } as never);
});

afterEach(() => {
  // 桥残留清理（用例失败未注销时防泄漏到下一用例——桥未注册态有专测）
  const api = getTimelineScroll();
  if (api !== null) unregisterTimelineScroll(api);
});

describe('locateMessage', () => {
  it('已激活会话 + 消息已加载 → 直接定位（经桥 scrollToMessage + 切 im 视图）', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg()]]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    const scrollToMessage = fakeBridge(true);
    const r = await locateMessage('ses-1', 'm-1');
    expect(r).toBe('located');
    expect(scrollToMessage).toHaveBeenCalledWith('m-1');
    expect(useUiStore.getState().setActiveView).toHaveBeenCalledWith('im');
  });

  it('未激活会话 → 先 selectSession 再定位', async () => {
    useSessionStore.setState({
      activeSessionId: null,
      messagesBySession: new Map([['ses-1', [makeMsg()]]]),
      selectSession: vi.fn().mockImplementation(async () => {
        useSessionStore.setState({ activeSessionId: 'ses-1' } as never);
      }),
      loadOlder: vi.fn(),
    } as never);
    const scrollToMessage = fakeBridge(true);
    const r = await locateMessage('ses-1', 'm-1');
    expect(r).toBe('located');
    expect(useSessionStore.getState().selectSession).toHaveBeenCalledWith('ses-1');
    expect(scrollToMessage).toHaveBeenCalledWith('m-1');
  });

  it('消息不在已加载窗口 → loadOlder 循环直到命中', async () => {
    let olderLoaded = false;
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg({ id: 'm-new' })]]]),
      hasMoreBySession: new Map([['ses-1', true]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn().mockImplementation(async () => {
        if (olderLoaded) return;
        olderLoaded = true;
        useSessionStore.setState({
          messagesBySession: new Map([['ses-1', [makeMsg(), makeMsg({ id: 'm-new' })]]]),
        } as never);
      }),
    } as never);
    const scrollToMessage = fakeBridge(true);
    const r = await locateMessage('ses-1', 'm-1');
    expect(r).toBe('located');
    expect(useSessionStore.getState().loadOlder).toHaveBeenCalled();
    expect(scrollToMessage).toHaveBeenCalledWith('m-1');
  });

  it('到底仍未见（悬空 sourceMessageId）→ toast + message-missing（撤回降级路径）', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg({ id: 'm-other' })]]]),
      hasMoreBySession: new Map([['ses-1', false]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    const r = await locateMessage('ses-1', 'm-gone');
    expect(r).toBe('message-missing');
  });

  it('messageId null → 只切会话返回 entered', async () => {
    useSessionStore.setState({
      activeSessionId: null,
      messagesBySession: new Map(),
      // 真实语义对齐：selectSession 成功必写 messagesBySession key（空数组也写），
      // 否则会命中 ensureSession 的吞错 post-check
      selectSession: vi.fn().mockImplementation(async () => {
        useSessionStore.setState({
          activeSessionId: 'ses-1',
          messagesBySession: new Map([['ses-1', []]]),
        } as never);
      }),
      loadOlder: vi.fn(),
    } as never);
    expect(await locateMessage('ses-1', null)).toBe('entered');
  });

  it('selectSession reject → toast 吞错并返回 message-missing', async () => {
    useSessionStore.setState({
      activeSessionId: null,
      messagesBySession: new Map(),
      selectSession: vi.fn().mockRejectedValue(new Error('IPC 断开')),
      loadOlder: vi.fn(),
    } as never);
    expect(await locateMessage('ses-1', 'm-1')).toBe('message-missing');
  });

  it('selectSession 吞错（resolve 但不写 messagesBySession key，生产行为）→ post-check 降级 message-missing，不进翻页循环', async () => {
    const loadOlder = vi.fn();
    useSessionStore.setState({
      activeSessionId: null,
      messagesBySession: new Map(),
      // 模拟真实 selectSession 吞错：getMessages 失败只 set({error})，
      // 不 reject 也不写 messagesBySession key（session.store.ts:257-259）
      selectSession: vi.fn().mockImplementation(async () => {
        useSessionStore.setState({ activeSessionId: 'ses-1' } as never);
      }),
      loadOlder,
      // 显式置 true：防前序用例残留 false 让循环被 hasMore 短路（污染假绿）——
      // post-check 必须在「有更多历史」的前提下仍然拦住
      hasMoreBySession: new Map([['ses-1', true]]),
    } as never);
    expect(await locateMessage('ses-1', 'm-1')).toBe('message-missing');
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it('loadOlder 持续失败（store 吞错 set loadOlderError，hasMore 恒 true）→ 本轮即如实中止，不空转 50 批', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg({ id: 'm-other' })]]]),
      hasMoreBySession: new Map([['ses-1', true]]),
      selectSession: vi.fn(),
      // 模拟真实 loadOlder catch 行为：set loadOlderError，不动 hasMoreBySession
      loadOlder: vi.fn().mockImplementation(async () => {
        useSessionStore.setState({ loadOlderError: '加载更早消息失败：boom' } as never);
      }),
    } as never);
    expect(await locateMessage('ses-1', 'm-gone')).toBe('message-missing');
    expect(useSessionStore.getState().loadOlder).toHaveBeenCalledTimes(1);
  });

  it('无进展守卫（空消息列表 + hasMore 恒 true + loadOlder no-op）→ 首轮 break 降级，不自旋', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      // selectSession 成功写入空数组（空会话），loadOlder 空列表守卫即刻 return
      messagesBySession: new Map([['ses-1', []]]),
      hasMoreBySession: new Map([['ses-1', true]]),
      loadOlderError: null,
      selectSession: vi.fn(),
      loadOlder: vi.fn().mockResolvedValue(undefined),
    } as never);
    expect(await locateMessage('ses-1', 'm-gone')).toBe('message-missing');
    expect(useSessionStore.getState().loadOlder).toHaveBeenCalledTimes(1);
  });
});

describe('locateTaskExecution', () => {
  it('锚点 = 已加载消息中 taskId 命中的最后一条顶层消息', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([
        ['ses-exec', [
          makeMsg({ id: 'm-t1', taskId: 'task-1', sender: 'agent' }),
          makeMsg({ id: 'm-t2', taskId: 'task-1', sender: 'agent' }),
        ]],
      ]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    const scrollToMessage = fakeBridge(true);
    const r = await locateTaskExecution('task-1', 'ses-exec');
    expect(r).toBe('located');
    // 锚点取最新一条（m-t2），不是首条
    expect(scrollToMessage).toHaveBeenCalledWith('m-t2');
  });

  it('锚点在首屏窗口之外 → loadOlder 翻页直到命中（kickoff 行语义）', async () => {
    let olderLoaded = false;
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([['ses-exec', [makeMsg({ id: 'm-new' })]]]),
      hasMoreBySession: new Map([['ses-exec', true]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn().mockImplementation(async () => {
        if (olderLoaded) return;
        olderLoaded = true;
        useSessionStore.setState({
          messagesBySession: new Map([
            ['ses-exec', [makeMsg({ id: 'm-kick', taskId: 'task-1' }), makeMsg({ id: 'm-new' })]],
          ]),
        } as never);
      }),
    } as never);
    const scrollToMessage = fakeBridge(true);
    const r = await locateTaskExecution('task-1', 'ses-exec');
    expect(r).toBe('located');
    expect(useSessionStore.getState().loadOlder).toHaveBeenCalledTimes(1);
    expect(scrollToMessage).toHaveBeenCalledWith('m-kick');
  });

  it('翻页穷尽无锚点（撤回 / 旧任务）→ 切 im 视图 + toast 说明，返回 entered', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([['ses-exec', [makeMsg({ id: 'm-x' })]]]),
      hasMoreBySession: new Map([['ses-exec', false]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    const r = await locateTaskExecution('task-1', 'ses-exec');
    expect(r).toBe('entered');
    expect(useUiStore.getState().setActiveView).toHaveBeenCalledWith('im');
    expect(useSessionStore.getState().loadOlder).not.toHaveBeenCalled();
  });

  it('loadOlder 持续失败（store 吞错 set loadOlderError）→ 如实降级 message-missing', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([['ses-exec', [makeMsg({ id: 'm-x' })]]]),
      hasMoreBySession: new Map([['ses-exec', true]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn().mockImplementation(async () => {
        useSessionStore.setState({ loadOlderError: '加载更早消息失败：boom' } as never);
      }),
    } as never);
    expect(await locateTaskExecution('task-1', 'ses-exec')).toBe('message-missing');
    expect(useSessionStore.getState().loadOlder).toHaveBeenCalledTimes(1);
  });

  // 2026-12-13 Task 3：翻页数据侧修复（复合游标 + 窗口取数）后，总量恰为页
  // 整数倍的会话翻到头的末批是**空批 + hasMore=false**——无进展守卫若不让位
  // 给权威到底，会把「到底未见」误报成「加载失败」（entered 变 message-missing）
  it('到底空批（总量恰为页整数倍：末批 0 行 + hasMore=false）→ exhausted 口径 entered，不误报加载失败', async () => {
    // 100 行 / 页 50：已载入最新 50；两次翻页——第 1 次满批（+50，hasMore 仍
    // true），第 2 次空批（0 行，hasMore=false——服务端权威到底）
    const rows = Array.from({ length: 100 }, (_, i) => makeMsg({ id: `m-${i}`, createdAt: i + 1, rowId: i + 1 }));
    let calls = 0;
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([['ses-exec', rows.slice(50)]]),
      hasMoreBySession: new Map([['ses-exec', true]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn().mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          useSessionStore.setState({
            messagesBySession: new Map([['ses-exec', rows]]),
            hasMoreBySession: new Map([['ses-exec', true]]),
          } as never);
        } else {
          // 末批为空、长度不增长——但 hasMore=false 是权威到底（非 no-op 自旋）
          useSessionStore.setState({
            hasMoreBySession: new Map([['ses-exec', false]]),
          } as never);
        }
      }),
    } as never);
    expect(await locateTaskExecution('task-none', 'ses-exec')).toBe('entered');
    expect(calls).toBe(2);
  });

  it('命中行是非顶层（task_reply 被过滤）→ 翻页穷尽后 entered + toast（不误报失败）', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-exec',
      messagesBySession: new Map([
        ['ses-exec', [makeMsg({ id: 'm-tr', taskId: 'task-1', eventType: 'io.momo-studio.task_reply' })]],
      ]),
      hasMoreBySession: new Map([['ses-exec', false]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    expect(await locateTaskExecution('task-1', 'ses-exec')).toBe('entered');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Task 7（2026-12-13 时间线虚拟化 §2.2 末行 + 附录 A · C2）：revealMessage 的
// 定位终段改虚拟化定位流——双 rAF 等桥注册 → getTimelineScroll()?.scrollToMessage。
// 桥未注册（非 im 视图竞态 / 极早时序）与 scrollToMessage 返回 false（查表
// miss / 行未及挂载）都落 false——降级口径与改前一致（调用方落 entered）。
describe('revealMessage 虚拟化定位流（桥接线）', () => {
  it('桥已注册 → 切 im 视图 + 双 rAF 后走桥（scrollToMessage 消费 + 布尔透传）', async () => {
    const scrollToMessage = fakeBridge(true);
    await expect(revealMessage('m-1')).resolves.toBe(true);
    expect(useUiStore.getState().setActiveView).toHaveBeenCalledWith('im');
    expect(scrollToMessage).toHaveBeenCalledTimes(1);
    expect(scrollToMessage).toHaveBeenCalledWith('m-1');
  });

  it('桥未注册（非 im 视图竞态 / 极早时序）→ false（降级口径——调用方落 entered）', async () => {
    await expect(revealMessage('m-1')).resolves.toBe(false);
  });

  it('桥返回 false（查表 miss / 行未及挂载）→ 透传 false，locateMessage 落 entered（降级语义不变）', async () => {
    useSessionStore.setState({
      activeSessionId: 'ses-1',
      messagesBySession: new Map([['ses-1', [makeMsg()]]]),
      selectSession: vi.fn(),
      loadOlder: vi.fn(),
    } as never);
    const scrollToMessage = fakeBridge(false);
    expect(await locateMessage('ses-1', 'm-1')).toBe('entered');
    expect(scrollToMessage).toHaveBeenCalledWith('m-1');
  });
});

describe('isTopLevelMessage', () => {
  it('dispatch / task_reply / 嵌套行 / 分段行 → false；普通行 → true', () => {
    expect(isTopLevelMessage(makeMsg())).toBe(true);
    expect(isTopLevelMessage(makeMsg({ eventType: 'io.momo-studio.dispatch' }))).toBe(false);
    expect(isTopLevelMessage(makeMsg({ eventType: 'io.momo-studio.task_reply' }))).toBe(false);
    expect(isTopLevelMessage(makeMsg({ parentStreamSessionId: 's-1' }))).toBe(false);
    expect(isTopLevelMessage(makeMsg({ segmentOf: 'm-0' }))).toBe(false);
  });

  // spec §5.3-1：system 行（dispatch 回执）是顶层可见行——MessageList 过滤
  // 口径不得把系统事件卡滤掉（与 SystemEventCard 接线的契约锁）。
  // P3 泳道后该锁收窄为「无链判定语境」：谓词缺席（定位链路）时回执行仍顶层，
  // MessageList 渲染语境经谓词归组（见下组用例）。
  it('system 行放行顶层渲染（spec §5.3 契约锁——无谓词语境）', () => {
    expect(isTopLevelMessage(makeMsg({ sender: 'system', parentStreamSessionId: null, segmentOf: null, eventType: 'm.room.message' }))).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// P3 泳道顶层口径（spec 2026-11-22-dispatch-scheduling-linearization §6.2）：
// 过程行（回执行前缀 + taskId 命中 dispatch 链）→ 非顶层；里程碑行保持顶层。
describe('isTopLevelMessage 泳道口径', () => {
  const receiptBody = '【dispatch 回执自动送达】任务链 T-1（第 1 轮）已完成（工具调用 3 次）。';
  const isChain = (id: string) => id === 'T-chain-1';

  it('回执行（system + taskId 命中链）+ 谓词 → 非顶层（归泳道）', () => {
    expect(
      isTopLevelMessage(
        makeMsg({ sender: 'system', taskId: 'T-chain-1', body: receiptBody }),
        isChain,
      ),
    ).toBe(false);
  });

  it('回执行 taskId 未命中链（origin=user / 存量归档）→ 维持顶层平铺（兼容）', () => {
    expect(
      isTopLevelMessage(
        makeMsg({ sender: 'system', taskId: 'T-user-9', body: receiptBody }),
        isChain,
      ),
    ).toBe(true);
  });

  it('非 system 行带 taskId（kickoff T-xxx）不受谓词影响 → 顶层（locateTaskExecution 锚点契约）', () => {
    expect(
      isTopLevelMessage(makeMsg({ sender: 'owner', taskId: 'T-chain-1', body: '开工' }), isChain),
    ).toBe(true);
  });

  it('里程碑行（三种前缀）无视谓词 → 顶层', () => {
    for (const prefix of ['【需裁决】', '【待验收】', '【任务链中断】']) {
      expect(
        isTopLevelMessage(
          makeMsg({ sender: 'system', taskId: 'T-chain-1', body: `${prefix}任务链 T-chain-1 ……` }),
          isChain,
        ),
      ).toBe(true);
    }
  });

  it('isLaneMilestoneRow：sender=system + 三前缀命中；agent 行/其他前缀不命中', () => {
    expect(isLaneMilestoneRow(makeMsg({ sender: 'system', body: '【需裁决】x' }))).toBe(true);
    expect(isLaneMilestoneRow(makeMsg({ sender: 'system', body: '【待验收】x' }))).toBe(true);
    expect(isLaneMilestoneRow(makeMsg({ sender: 'system', body: '【任务链中断】x' }))).toBe(true);
    expect(isLaneMilestoneRow(makeMsg({ sender: 'agent-a', body: '【需裁决】x' }))).toBe(false);
    expect(isLaneMilestoneRow(makeMsg({ sender: 'system', body: '【dispatch 回执自动送达】x' }))).toBe(false);
    // 裁决超时催办带「·超时提醒」后缀，非里程碑前缀精确匹配（保持顶层的过程行外类）
    expect(isLaneMilestoneRow(makeMsg({ sender: 'system', body: '【需裁决·超时提醒】x' }))).toBe(false);
  });

  it('历史兼容：存量交接行（【待验收】前缀）仍按里程碑行识别——带或不带 handoff 标记都命中', () => {
    // 【待验收】前缀仅存量历史行可达（acceptance 直投通道已退役——locate-message.ts
    // LANE_MILESTONE_PREFIXES 注释）；其归属判定只靠 body 前缀，不依赖 context_json
    // 的 handoff 标记——旧库里两种形态（带 AL-R23 标记 / 无标记）都必须保持里程碑行。
    const body = '【待验收】任务链 t-1 已交回结果，等待验收。';
    const withMeta = makeMsg({
      sender: 'system',
      taskId: 't-1',
      body,
      contextJson: '{"kind":"handoff","taskId":"t-1","state":"submitted"}',
    });
    expect(isLaneMilestoneRow(withMeta)).toBe(true);
    const withoutMeta = makeMsg({ sender: 'system', taskId: 't-1', body, contextJson: null });
    expect(isLaneMilestoneRow(withoutMeta)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// C3 T1 周期行顶层口径（spec 2026-11-22-conversation-cycle-model §8.2）：
// cycle_anchor / cycle_summary 是会话级顶层行（taskId 恒 null，不进泳道）。
// 显式判定分支锁语义——防未来泳道白名单口径演化误收周期行。
describe('isTopLevelMessage 周期行口径（C3）', () => {
  it('cycle_anchor / cycle_summary 事件行 → 顶层（不进泳道）', () => {
    expect(
      isTopLevelMessage(
        makeMsg({ sender: 'system', eventType: 'cycle_anchor', body: '{"cycleNo":1,"taskIds":[],"status":"open"}' }),
      ),
    ).toBe(true);
    expect(
      isTopLevelMessage(
        makeMsg({ sender: 'system', eventType: 'cycle_summary', body: '{"cycleNo":1}' }),
      ),
    ).toBe(true);
  });

  it('周期行不受链谓词影响（taskId 恒 null——即使误挂 taskId 也保顶层）', () => {
    expect(
      isTopLevelMessage(
        makeMsg({
          sender: 'system',
          eventType: 'cycle_anchor',
          taskId: 'T-chain-1',
          body: '{"cycleNo":1,"taskIds":["T-chain-1"],"status":"open"}',
        }),
        (id) => id === 'T-chain-1',
      ),
    ).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 回执行进对话流（spec 2026-11-26-autonomous-leader-continuous-reply §7.8）：
// 带合法结构化标记（contextJson kind=receipt）的回执行从此是顶层行、进对话流；
// 没有标记的旧回执行维持今天的泳道口径（不进对话流，只在运行面板可见）。
describe('isTopLevelMessage 回执行标记口径', () => {
  const receiptBody = '【dispatch 回执自动送达】任务链 t-1（第 1 轮）已完成。';
  const metaOf = (taskId: string): string =>
    JSON.stringify({ kind: 'receipt', taskId, round: 1, status: 'completed' });
  const receiptWithMeta = (taskId: string): ImMessage =>
    makeMsg({ sender: 'system', taskId, body: receiptBody, contextJson: metaOf(taskId) });
  const legacyReceipt = (taskId: string): ImMessage =>
    makeMsg({ sender: 'system', taskId, body: receiptBody, contextJson: null });

  it('带标记的回执行是顶层行；无标记的旧回执行不是', () => {
    expect(isTopLevelMessage(receiptWithMeta('t-1'), () => true)).toBe(true);
    expect(isTopLevelMessage(legacyReceipt('t-1'), () => true)).toBe(false);
  });

  it('无谓词语境（定位链路）下带标记回执行同样顶层（与旧回执行口径一致——定位行为零漂移）', () => {
    expect(isTopLevelMessage(receiptWithMeta('t-1'))).toBe(true);
    expect(isTopLevelMessage(legacyReceipt('t-1'))).toBe(true);
  });
});
