// renderer/src/components/im/MessageFrame.test.tsx
// MessageFrame 共享消息外壳的渲染行为测试。
// 主体不依赖 IPC（无需 vi.mock）；远端镜像头像用例读真实 session/agent store
//（setState 种入 + afterEach 复位）。
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import type { AgentDefinition, SessionSummary } from '../../ipc/types';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import { MessageFrame } from './MessageFrame';

const SENDER = '@coder:local';

/**
 * 成员定义夹具工厂（任务 13a 前置小项 ⑤，SessionLauncher.test 的 makeDef 同款）：
 * 全部必填字段给中性缺省，测试只覆写关心的字段——取代 `as never[]` 断言，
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

describe('MessageFrame', () => {
  it('非自己消息时显示 senderName', () => {
    render(
      <MessageFrame sender={SENDER} isSelf={false} senderName="coder-bot">
        <span>正文</span>
      </MessageFrame>,
    );
    expect(screen.getByText('coder-bot')).toBeInTheDocument();
    expect(screen.getByText('正文')).toBeInTheDocument();
  });

  it('senderName 缺失时回退到 shortName（@coder:local → coder）', () => {
    render(
      <MessageFrame sender={SENDER} isSelf={false}>
        <span>正文</span>
      </MessageFrame>,
    );
    expect(screen.getByText('coder')).toBeInTheDocument();
  });

  it('自己消息（isSelf）时不显示名字', () => {
    render(
      <MessageFrame sender={SENDER} isSelf={true} senderName="coder-bot">
        <span>正文</span>
      </MessageFrame>,
    );
    expect(screen.queryByText('coder-bot')).not.toBeInTheDocument();
  });

  it('bubbleClassName 应用到内层气泡 div', () => {
    render(
      <MessageFrame sender={SENDER} isSelf={false} bubbleClassName="border-status-violet/40 bg-status-violet-tint">
        <span data-testid="child">x</span>
      </MessageFrame>,
    );
    const bubble = screen.getByTestId('child').parentElement;
    expect(bubble?.className).toContain('border-status-violet/40');
    expect(bubble?.className).toContain('rounded-lg');
  });

  it('渲染 children', () => {
    render(
      <MessageFrame sender={SENDER} isSelf={false}>
        <span data-testid="child">子内容</span>
      </MessageFrame>,
    );
    expect(screen.getByTestId('child')).toBeInTheDocument();
  });
});

describe('MessageFrame — 时间戳（v2.1）', () => {
  const TS = new Date('2026-09-06T14:32:00').getTime(); // 本地时区构造，断言同源

  it('非自己消息：名字行旁显示 HH:mm', () => {
    render(
      <MessageFrame sender="@bot:server" isSelf={false} senderName="coder" timestamp={TS}>
        <span>body</span>
      </MessageFrame>,
    );
    expect(screen.getByText('14:32')).toBeInTheDocument();
  });

  it('自己消息：气泡下方右对齐显示时间', () => {
    render(
      <MessageFrame sender="@owner:server" isSelf={true} timestamp={TS}>
        <span>body</span>
      </MessageFrame>,
    );
    expect(screen.getByText('14:32')).toBeInTheDocument();
  });

  it('不传 timestamp 不渲染时间', () => {
    render(
      <MessageFrame sender="@bot:server" isSelf={false}>
        <span>body</span>
      </MessageFrame>,
    );
    expect(screen.queryByText(/\d{2}:\d{2}/)).not.toBeInTheDocument();
  });
});

// === 紧凑形态（2026-11-30：运行面板链卡展开体）===
describe('MessageFrame compact（链卡展开体）', () => {
  it('无头像、无名字/时间行、无气泡底色——正文 12px', () => {
    render(
      <MessageFrame sender="@agent:x" isSelf={false} senderName="代码评审员" timestamp={Date.now()} compact>
        <p>中间产出</p>
      </MessageFrame>,
    );
    expect(screen.getByText('中间产出')).toBeInTheDocument();
    // 身份行与时间不渲染（链卡头已给）
    expect(screen.queryByText('代码评审员')).not.toBeInTheDocument();
    // 头像容器（32px 圆）不存在
    const root = screen.getByText('中间产出').closest('div.min-w-0');
    expect(root).not.toBeNull();
    expect(root!.querySelector('.w-8')).toBeNull();
    expect(root!.className).toContain('text-xs');
  });

  it('非 compact 仍渲染身份行（既有行为不回归）', () => {
    render(
      <MessageFrame sender="@agent:x" isSelf={false} senderName="代码评审员">
        <p>正文</p>
      </MessageFrame>,
    );
    expect(screen.getByText('代码评审员')).toBeInTheDocument();
  });
});

// === 远端镜像行头像（任务 12，设计 §7.7 名字解析的头像半边）===
describe('MessageFrame — 远端镜像发送者头像', () => {
  const remoteSummary = {
    id: 'sess-remote',
    workspaceId: 'ws-1',
    title: 'r',
    kind: 'chat',
    members: [],
    remote: {
      origin: 'delegation',
      groupId: 'g-1',
      nodeId: 'node-abcd1234',
      nodeName: '办公机',
      workspaceName: '投标项目部',
      state: 'live',
      agents: [{ slug: 'architect', name: '架构师', isLeader: true, modelName: null }],
    },
  } as unknown as SessionSummary;

  afterEach(() => {
    // 先卸载再复位 store：组件还挂载时 setState 会让 zustand 订阅者在测试外重渲染
    cleanup();
    useAgentStore.setState({ members: [], definitions: [] });
    useSessionStore.setState({ sessions: [], activeSessionId: null });
  });

  it('镜像 agent 行：本地有同 slug 成员 → 头像取本地成员的 iconEmoji', () => {
    useAgentStore.setState({
      definitions: [makeDef('def-1', '本地架构师', { slug: 'architect', iconEmoji: '🧭' })],
      members: [
        { instanceId: 'inst-1', workspaceId: 'ws-1', agentDefinitionId: 'def-1', agentUserId: '@a:local', agentName: '本地架构师', iconEmoji: '🧭', hasApiKeyOverride: false, lastRunning: true, createdAt: '' },
      ],
    });
    useSessionStore.setState({ sessions: [remoteSummary], activeSessionId: 'sess-remote' });
    render(
      <MessageFrame sender="remote-agent:architect" isSelf={false} senderName="架构师">
        <span>正文</span>
      </MessageFrame>,
    );
    expect(screen.getByText('🧭')).toBeInTheDocument();
  });

  it('镜像 agent 行：本地没有同 slug 成员（对端独有智能体）→ 回落 avatarEmoji 稳定哈希（非 emoji 数据）', () => {
    useSessionStore.setState({ sessions: [remoteSummary], activeSessionId: 'sess-remote' });
    render(
      <MessageFrame sender="remote-agent:researcher" isSelf={false} senderName="研究员">
        <span>正文</span>
      </MessageFrame>,
    );
    // 哈希头像落在内置表情集内、且不是本地成员的 emoji
    const avatar = screen.getByText('研究员').parentElement?.parentElement?.querySelector('.w-8');
    expect(avatar).not.toBeNull();
    expect(avatar!.textContent).not.toBe('🧭');
    expect(avatar!.textContent).not.toBe('');
  });

  it('本地会话（remote 缺）或非镜像发送者 → 稳定哈希头像（行为不变）', () => {
    render(
      <MessageFrame sender="@coder:local" isSelf={false}>
        <span>正文</span>
      </MessageFrame>,
    );
    expect(screen.getByText('coder')).toBeInTheDocument();
    const avatar = screen.getByText('coder').parentElement?.parentElement?.querySelector('.w-8');
    expect(avatar).not.toBeNull();
    expect(avatar!.textContent).not.toBe('');
  });
});
