// renderer/src/components/im/MessageFrame.test.tsx
// MessageFrame 共享消息外壳的渲染行为测试。
// 纯组件，不依赖 store / IPC，无需 vi.mock。
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MessageFrame } from './MessageFrame';

const SENDER = '@coder:local';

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
