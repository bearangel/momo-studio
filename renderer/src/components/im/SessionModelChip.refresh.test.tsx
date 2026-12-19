// renderer/src/components/im/SessionModelChip.refresh.test.tsx
//
// 验收缺陷 D3（隔离真机验收 2026-12-17，T26）：成员配置在别处被改之后（智能体页的成员编辑弹窗 /
// 智能体配置弹窗改定义模型），仍处于激活态的会话里头部芯片停在旧的模型名，切一次会话才变；
// 期间下一轮实际用的是新模型——显示与实际不一致。
//
// 修复落在主进程：生效模型的写入点写后广播既有的 session:listChanged（渲染层零改动，机制与
// Ruling 38「删供应商清掉会话临时行后的那一次广播」同一个）。渲染层这一侧锁的是广播到达之后的
// 链路——真实 subscribeSessionChannels 的处理器重拉会话列表与激活会话的成员 → 真实
// SessionModelChip 与 im/MembersPanel 不切会话就显示新模型名；成员清单的归属守卫
// （membersSessionId）不变。
//
// Mock 策略（momo-test-rules）：只 mock IPC 边界（window.api）；session.store、订阅、组件全真。
// 「主进程写后广播」这一步由测试直接调用 onListChanged 注册的回调来模拟（主进程那一侧的
// 「写成功后恰好广播一次」锁在 electron/tests/agent/set-member-model.test.ts 等处）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { SessionMemberInfo, SessionSummary } from '../../ipc/types';
import { useSessionStore, subscribeSessionChannels } from '../../stores/session.store';
import { useAgentStore } from '../../stores/agent.store';
import { SessionModelChip } from './SessionModelChip';
import { MembersPanel } from './MembersPanel';
import { Toast, dismissToast } from '../ui/Toast';

const SESSION_ID = 'sess-1';
const WS_ID = 'ws-1';

/** 成员单独配置的模型（成员配置层）与定义上的模型（成员跟随定义时的生效模型） */
const MEMBER_MODEL = { providerId: 'p-oai', modelName: 'gpt-5.2' };
const DEF_MODEL = { providerId: 'p-glm', modelName: 'glm-4.7' };
const NEW_DEF_MODEL = { providerId: 'p-ds', modelName: 'deepseek-chat' };

const mockApi = {
  session: {
    list: vi.fn(),
    get: vi.fn(),
    onMessage: vi.fn().mockReturnValue(() => {}),
    onMessageEventBatch: vi.fn().mockReturnValue(() => {}),
    onListChanged: vi.fn().mockReturnValue(() => {}),
    onPendingDispatch: vi.fn().mockReturnValue(() => {}),
    pendingDispatches: vi.fn().mockResolvedValue([]),
  },
  agent: {
    listMembers: vi.fn().mockResolvedValue([]),
  },
  team: {
    list: vi.fn().mockResolvedValue([]),
  },
};

function mkLeader(configuredModel: SessionMemberInfo['configuredModel']): SessionMemberInfo {
  return {
    instanceId: 'inst-1',
    agentName: 'Momo',
    iconEmoji: '🤖',
    lastRunning: true,
    isLeader: true,
    unavailableReason: null,
    sessionModel: null,
    configuredModel,
  };
}

function mkSession(members: SessionMemberInfo[]): SessionSummary {
  return {
    id: SESSION_ID,
    workspaceId: WS_ID,
    title: '会话',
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
  };
}

/** 把一份成员清单同时落成会话列表行与详情成员（和 selectSession 之后一致），并设为激活会话 */
function seedActiveSession(members: SessionMemberInfo[]): void {
  useSessionStore.setState({
    currentWorkspaceId: WS_ID,
    sessions: [mkSession(members)],
    activeSessionId: SESSION_ID,
    members: [...members],
    membersSessionId: SESSION_ID,
    error: null,
  });
}

/** 与 MiddlePanel 同款取法：芯片的 session 取自 store 的激活会话列表行；成员面板读激活会话的成员 */
function Harness(): ReactElement {
  const session = useSessionStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)) ?? null;
  return (
    <>
      {session && <SessionModelChip session={session} />}
      {session && <MembersPanel />}
      <Toast />
    </>
  );
}

/** 主进程写库之后的状态：会话列表行与详情成员都报新的成员清单 */
function mainProcessNowReports(members: SessionMemberInfo[]): void {
  mockApi.session.list.mockResolvedValue([mkSession(members)]);
  mockApi.session.get.mockResolvedValue({ session: {}, members });
}

/** 取最近一次注册的 session:listChanged 回调（模拟主进程在写入成功后推送） */
function pushListChanged(): void {
  const calls = mockApi.session.onListChanged.mock.calls;
  const callback = calls[calls.length - 1]![0] as () => void;
  callback();
}

const chipName = (): HTMLElement => screen.getByTestId('session-model-chip-name');
const panelModelLine = (): HTMLElement => screen.getByTestId('member-model-control');

beforeEach(() => {
  // 只换 api 槽、保留 jsdom window 其余成员（整体替换 globalThis.window 会砸掉同 worker 后续
  // 测试文件的 jsdom 全局——session.store.test.ts 的做法）
  (globalThis.window as unknown as Record<string, unknown>).api = mockApi;
  useSessionStore.getState().reset();
  useAgentStore.setState({ members: [], teams: [], loading: false, error: null });
  mockApi.session.list.mockReset();
  mockApi.session.get.mockReset();
  mockApi.session.onListChanged.mockClear();
  mockApi.agent.listMembers.mockClear();
  mockApi.team.list.mockClear();
  dismissToast();
});

afterEach(() => {
  dismissToast();
});

describe('成员生效模型在别处被改 → 激活会话里的头部芯片与成员面板不切会话就显示新值（验收 D3）', () => {
  it('验收复现路径：成员从「单独设置」恢复为跟随定义 → session:listChanged 到达后芯片与面板第二行都变成定义的模型', async () => {
    // 界面停在成员单独配置的模型上
    seedActiveSession([mkLeader(MEMBER_MODEL)]);
    mainProcessNowReports([mkLeader(MEMBER_MODEL)]);
    const off = subscribeSessionChannels();
    render(<Harness />);
    expect(chipName()).toHaveTextContent('gpt-5.2');
    expect(panelModelLine()).toHaveTextContent('gpt-5.2');

    // 主进程：成员配置被清掉（恢复跟随定义）、写后广播一次；库里现在是定义的模型
    mainProcessNowReports([mkLeader(DEF_MODEL)]);
    pushListChanged();

    // 不切会话：激活会话没变，芯片与成员面板第二行都是新模型名
    await waitFor(() => expect(chipName()).toHaveTextContent('glm-4.7'));
    expect(panelModelLine()).toHaveTextContent('glm-4.7');
    expect(useSessionStore.getState().activeSessionId).toBe(SESSION_ID);
    // 重拉的是激活会话的成员；清单归属守卫不变（回包记的是本会话）
    expect(mockApi.session.get).toHaveBeenCalledTimes(1);
    expect(mockApi.session.get).toHaveBeenCalledWith(SESSION_ID);
    expect(useSessionStore.getState().membersSessionId).toBe(SESSION_ID);
    // 会话列表也重拉了：列表行上的成员报的是新模型
    expect(useSessionStore.getState().sessions[0]!.members[0]!.configuredModel).toEqual(DEF_MODEL);
    off();
  });

  it('同机制的另一个写入点：跟随定义的成员，定义模型被改 → 芯片与面板第二行跟着变', async () => {
    seedActiveSession([mkLeader(DEF_MODEL)]);
    mainProcessNowReports([mkLeader(DEF_MODEL)]);
    const off = subscribeSessionChannels();
    render(<Harness />);
    expect(chipName()).toHaveTextContent('glm-4.7');

    mainProcessNowReports([mkLeader(NEW_DEF_MODEL)]);
    pushListChanged();

    await waitFor(() => expect(chipName()).toHaveTextContent('deepseek-chat'));
    expect(panelModelLine()).toHaveTextContent('deepseek-chat');
    expect(useSessionStore.getState().activeSessionId).toBe(SESSION_ID);
    off();
  });

  it('没有广播就没有重拉：芯片停在旧值（上一条的刷新确实来自 session:listChanged，不是渲染自带的）', async () => {
    seedActiveSession([mkLeader(MEMBER_MODEL)]);
    mainProcessNowReports([mkLeader(DEF_MODEL)]);
    const off = subscribeSessionChannels();
    render(<Harness />);

    // 主进程数据已变，但推送还没到——界面不做任何重拉
    await Promise.resolve();
    expect(mockApi.session.get).not.toHaveBeenCalled();
    expect(mockApi.session.list).not.toHaveBeenCalled();
    expect(chipName()).toHaveTextContent('gpt-5.2');
    expect(panelModelLine()).toHaveTextContent('gpt-5.2');
    off();
  });
});
