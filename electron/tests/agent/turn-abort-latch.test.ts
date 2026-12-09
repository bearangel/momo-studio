// electron/tests/agent/turn-abort-latch.test.ts
//
// 2026-12-09 mcp-session-recovery · 乙（设计 R16 / G4）：回合起点的停止闩。
//
// 为什么需要它：回合起点的「补做失败的 MCP 工具发现」最长等 30 秒（服务器
// 挂起不响应），而处理 abort 的监听器在 runChatLoop 内部才注册——这段等待里
// 点停止会丢消息、落到主进程 5 秒强杀，常驻进程上并发的其它回合一起被杀。
//
// 闩只认「type === 'abort' 且 streamSessionId 等于本流」的消息，匹配纪律与
// runChatLoop 内部的 abortListener 一致；等待结束由调用方 detach 摘除。
//
//   L1 装上 / 摘除：监听器数量加一、detach 后回到原数；本流 abort → 信号中止
//   L2 不误触发：别的流、别的消息类型；detach 之后再来的 abort 也不再触发
//
// 纯单元：不碰 DB / LLM / MCP，消息经 child-ipc-sim 逐监听直投（forks 池下
// 不能 process.emit('message', …)）。
import { describe, it, expect } from 'vitest';
import { createTurnAbortLatch } from '../../src/main/agent/turn-abort-latch';
import { emitChildIpcMessage } from './child-ipc-sim';

describe('createTurnAbortLatch（回合起点的停止闩）', () => {
  it('L1：装上时监听器加一、detach 后回到原数；本流的 abort 让信号中止', () => {
    const before = process.listeners('message').length;

    const latch = createTurnAbortLatch('s1');
    expect(process.listeners('message').length).toBe(before + 1);
    expect(latch.signal.aborted).toBe(false);

    emitChildIpcMessage({ type: 'abort', streamSessionId: 's1' });
    expect(latch.signal.aborted).toBe(true);

    latch.detach();
    expect(process.listeners('message').length).toBe(before);
  });

  it('L2：别的流、别的类型都不触发；detach 之后再投本流 abort 也不触发', () => {
    const latch = createTurnAbortLatch('s1');

    emitChildIpcMessage({ type: 'abort', streamSessionId: 's2' });
    expect(latch.signal.aborted).toBe(false);

    emitChildIpcMessage({ type: 'steer', streamSessionId: 's1', body: '补充' });
    expect(latch.signal.aborted).toBe(false);

    latch.detach();
    emitChildIpcMessage({ type: 'abort', streamSessionId: 's1' });
    expect(latch.signal.aborted).toBe(false);
  });
});
