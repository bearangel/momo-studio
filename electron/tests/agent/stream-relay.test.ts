// electron/tests/agent/stream-relay.test.ts
//
// stream-relay 模块测试（Task 6：从 runtime-manager 平移出的流式 chunk 中继层）。
// 覆盖：
//   1. routeChunkToBuffer：StreamChunk → messages/message_events 落盘映射
//      （含 Task 6 字段迁移：start.sessionId / start.senderAgentId）
//   2. segment_boundary 分段场景（自 runtime-segment.test.ts 平移，字段同步迁移）
//   3. abortStreamBySessionId：注册反转（setAbortResolver 注入）的广播语义
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// I-1 回归锁的 mock 边界：只替换 events-repo 的 nextSeqForMessage（DB 边界），
// 默认透传真实实现（vi.fn 包原函数）——end/message_roll 分支「先刷盘再读库」的
// 失败信号锁需要让 flush 的算 seq 一步可控失败，聚合与落库路径保持真实。
vi.mock('../../src/main/storage/messages/events-repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/messages/events-repo')>();
  return { ...actual, nextSeqForMessage: vi.fn(actual.nextSeqForMessage) };
});

// electron API 假件：BrowserWindow.getAllWindows 返回可控假窗口。
// 回归锁（2.0.0 主机验收 P0-2）：start/segment_boundary INSERT 消息行后必须推
// session:message 给 renderer——否则 agent 流式气泡实时永远不出现，重启才可见。
// 注：vi.mock 只拦 transformed import、不拦 electron-access 内部的 raw require()，
// 故经 __setElectronApisForTest 显式注入（进程边界 DI）。
const mockSend = vi.fn();
import { __setElectronApisForTest } from '../../src/main/electron-access';

beforeAll(() => {
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
    ipcMain: { handle: vi.fn() },
  });
});

afterAll(() => {
  __setElectronApisForTest(null);
});

import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
  setAbortResolver,
  abortStreamBySessionId,
  finalizeStreamOnCrash,
  getEventBuffer,
} from '../../src/main/agent/stream-relay';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import {
  getMessageByStreamSessionId,
  listMessagesBySession,
} from '../../src/main/storage/messages/repo';
import {
  listEventsByMessage,
  nextSeqForMessage,
} from '../../src/main/storage/messages/events-repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { createWorkspace } from '../../src/main/workspace/crud';
import type { StreamChunk } from '../../src/main/agent/stream-chunk';

// === DB 测试夹具 ===

const tmpRoot = path.join(os.tmpdir(), `ap-relay-${Date.now()}`);

function setupDb(): void {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
}

function teardownDb(): void {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
}

// === routeChunkToBuffer：chunk → SQLite 映射 ===

describe('routeChunkToBuffer: chunk → SQLite 映射', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('start chunk 写入 messages 行（sessionId/senderAgentId 映射 session_id/sender）+ status_change event', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-map-1',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();

    const msg = getMessageByStreamSessionId('ss-map-1');
    expect(msg).not.toBeNull();
    // Task 6 字段迁移：chunk.sessionId → messages.session_id，
    // chunk.senderAgentId（值仍是 bot 的 Matrix userId）→ messages.sender
    expect(msg!.sessionId).toBe('!room:localhost');
    expect(msg!.sender).toBe('@bot:localhost');
    expect(msg!.status).toBe('streaming');

    const events = listEventsByMessage(msg!.id);
    const statusEvent = events.find((e) => e.eventType === 'status_change');
    expect(statusEvent).toBeDefined();
    expect(statusEvent!.payload.status).toBe('streaming');
  });

  it('start chunk 消息行带 workspace_id（经会话归属解析）；未知会话降级 NULL（回归锁：ChangesChip 依赖）', async () => {
    // 真实生产链：workspace（真实目录）→ session → start chunk → messages 行
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-relay-ws-'));
    try {
      const ws = await createWorkspace({ name: 'relay-ws', directoryPath: dir }, 'owner');
      const sess = insertSession({ workspaceId: ws.id, title: '回滚测试会话' });

      __routeChunkToBufferForTest({
        type: 'start',
        streamSessionId: 'ss-ws-1',
        sessionId: sess.id,
        senderAgentId: 'agent-coder-x',
      });
      __routeChunkToBufferForTest({
        type: 'start',
        streamSessionId: 'ss-ws-404',
        sessionId: 'no-such-session',
        senderAgentId: 'agent-coder-x',
      });
      __flushEventBufferForTest();

      const msg = getMessageByStreamSessionId('ss-ws-1');
      expect(msg!.workspaceId).toBe(ws.id);
      // 未知会话：不炸，降级 NULL（与旧行为一致）
      const orphan = getMessageByStreamSessionId('ss-ws-404');
      expect(orphan!.workspaceId).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('regression：start chunk INSERT 后推 session:message 给 renderer（实时气泡可见性）', () => {
    mockSend.mockClear();
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-push-1',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });

    const msg = getMessageByStreamSessionId('ss-push-1');
    expect(msg).not.toBeNull();
    expect(mockSend).toHaveBeenCalledWith('session:message', expect.objectContaining({ id: msg!.id, status: 'streaming' }));
  });

  it('thinking / text / todo_update chunk 追加对应 events（payload 正确）', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-map-2',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    const parent = getMessageByStreamSessionId('ss-map-2')!;

    __routeChunkToBufferForTest({ type: 'thinking', streamSessionId: 'ss-map-2', delta: '思考中' });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-map-2', delta: '正文' });
    __routeChunkToBufferForTest({
      type: 'todo_update',
      streamSessionId: 'ss-map-2',
      sessionId: '!room:localhost',
      todos: [{ id: 't1', subject: '任务A', status: 'in_progress', source: 'agent' }],
    });
    __flushEventBufferForTest();

    const events = listEventsByMessage(parent.id);
    expect(events.find((e) => e.eventType === 'thinking_delta')!.payload.delta).toBe('思考中');
    expect(events.find((e) => e.eventType === 'text_delta')!.payload.delta).toBe('正文');
    const todoEvent = events.find((e) => e.eventType === 'todo_update');
    expect(todoEvent).toBeDefined();
    expect(todoEvent!.payload.todos).toEqual([
      { id: 't1', subject: '任务A', status: 'in_progress', source: 'agent' },
    ]);
  });

  it('tool_call / tool_result chunk 按 callId 配对（tool_call_start / tool_call_result）', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-map-3',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    const parent = getMessageByStreamSessionId('ss-map-3')!;

    __routeChunkToBufferForTest({
      type: 'tool_call',
      streamSessionId: 'ss-map-3',
      callId: 'call-1',
      toolName: 'read_file',
      args: { path: 'a.ts' },
    });
    __routeChunkToBufferForTest({
      type: 'tool_result',
      streamSessionId: 'ss-map-3',
      callId: 'call-1',
      toolName: 'read_file',
      result: '内容',
      success: true,
    });
    __flushEventBufferForTest();

    const events = listEventsByMessage(parent.id);
    const start = events.find((e) => e.eventType === 'tool_call_start');
    expect(start).toBeDefined();
    expect(start!.payload.callId).toBe('call-1');
    expect(start!.payload.toolName).toBe('read_file');
    const result = events.find((e) => e.eventType === 'tool_call_result');
    expect(result).toBeDefined();
    expect(result!.payload.callId).toBe('call-1');
    expect(result!.payload.success).toBe(true);
  });

  it('end(stop) → messages.status=done + final event；end(interrupted) → aborted', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-map-4',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    const msg = getMessageByStreamSessionId('ss-map-4')!;

    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-map-4', finishReason: 'stop' });

    expect(getMessageByStreamSessionId('ss-map-4')!.status).toBe('done');
    const finalEvent = listEventsByMessage(msg.id).find((e) => e.eventType === 'final');
    expect(finalEvent).toBeDefined();
    expect(finalEvent!.payload.status).toBe('done');

    __routeChunkToBufferForTest({
      type: 'end',
      streamSessionId: 'ss-map-4',
      finishReason: 'interrupted',
    });
    expect(getMessageByStreamSessionId('ss-map-4')!.status).toBe('aborted');
  });

  it('minor-3 回归锁：end(budget_exhausted) → status=failed 且 final 事件携带中文错误文案', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-budget-1',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    const msg = getMessageByStreamSessionId('ss-budget-1')!;

    // runtime-entry 发 budget_exhausted 时不带 error 字段——文案由 relay 补齐
    __routeChunkToBufferForTest({
      type: 'end',
      streamSessionId: 'ss-budget-1',
      finishReason: 'budget_exhausted',
    });

    expect(getMessageByStreamSessionId('ss-budget-1')!.status).toBe('failed');
    const finalEvent = listEventsByMessage(msg.id).find((e) => e.eventType === 'final');
    expect(finalEvent).toBeDefined();
    expect(finalEvent!.payload.status).toBe('failed');
    expect(finalEvent!.payload.error).toBe('工具调用预算已耗尽');
  });
});

// === segment_boundary 分段场景（自 runtime-segment.test.ts 平移） ===

describe('routeChunkToBuffer: segment_boundary 创建独立分段 message row', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('segment_boundary chunk 在 messages 表插入独立分段 row（segment_of/segment_index 正确）', () => {
    // 1. 先发 start chunk 建父 message
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-1',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    const parent = getMessageByStreamSessionId('ss-1');
    expect(parent).not.toBeNull();
    expect(parent!.sender).toBe('@bot:localhost');

    // 2. 发 segment_boundary chunk（模拟 task_complete 第 1 段）
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-1',
      segmentIndex: 1,
      segmentBody: '第一段内容',
      segmentStreamSessionId: 'ss-1#seg1',
    });
    __flushEventBufferForTest();

    // 3. messages 表应有 2 行（父 + 分段）
    const rows = listMessagesBySession('!room:localhost');
    expect(rows).toHaveLength(2);

    // 4. 分段 row 字段正确
    const seg = getMessageByStreamSessionId('ss-1#seg1');
    expect(seg).not.toBeNull();
    expect(seg!.segmentOf).toBe('ss-1');
    expect(seg!.segmentIndex).toBe(1);
    expect(seg!.body).toBe('第一段内容');
    expect(seg!.status).toBe('done');
    expect(seg!.sender).toBe('@bot:localhost');
    expect(seg!.sessionId).toBe('!room:localhost');

    // 5. regression：分段 row 也推 session:message（实时分段堆叠可见性）
    expect(mockSend).toHaveBeenCalledWith('session:message', expect.objectContaining({ id: seg!.id, segmentOf: 'ss-1' }));
  });

  it('多段分段：每段一条独立 row，segment_index 递增', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-2',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });

    // 第 1 段
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-2',
      segmentIndex: 1,
      segmentBody: '段一',
      segmentStreamSessionId: 'ss-2#seg1',
    });
    // 第 2 段
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-2',
      segmentIndex: 2,
      segmentBody: '段二',
      segmentStreamSessionId: 'ss-2#seg2',
    });
    __flushEventBufferForTest();

    const rows = listMessagesBySession('!room:localhost');
    // 父 + 2 段 = 3 行
    expect(rows).toHaveLength(3);

    const seg1 = getMessageByStreamSessionId('ss-2#seg1');
    expect(seg1!.segmentIndex).toBe(1);
    expect(seg1!.segmentOf).toBe('ss-2');
    const seg2 = getMessageByStreamSessionId('ss-2#seg2');
    expect(seg2!.segmentIndex).toBe(2);
    expect(seg2!.segmentOf).toBe('ss-2');
  });

  it('父 message 不存在时静默跳过（不抛错）', () => {
    // 不发 start chunk，直接发 segment_boundary —— 父 message 不存在
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-orphan',
      segmentIndex: 1,
      segmentBody: '孤儿段',
      segmentStreamSessionId: 'ss-orphan#seg1',
    });
    __flushEventBufferForTest();

    // 不应插入任何 row
    const rows = listMessagesBySession('!room:localhost');
    expect(rows).toHaveLength(0);
  });

  it('分段 row 关联一条 final event（携带 body）', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-3',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-3',
      segmentIndex: 1,
      segmentBody: '段内容',
      segmentStreamSessionId: 'ss-3#seg1',
    });
    __flushEventBufferForTest();

    const seg = getMessageByStreamSessionId('ss-3#seg1');
    const events = listEventsByMessage(seg!.id);
    expect(events.length).toBeGreaterThanOrEqual(1);
    const finalEvent = events.find((e) => e.eventType === 'final');
    expect(finalEvent).toBeDefined();
    expect(finalEvent!.payload.body).toBe('段内容');
  });

  it('segment_boundary 后父 message 的后续 events 仍关联父（路由不切换）', () => {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-4',
      sessionId: '!room:localhost',
      senderAgentId: '@bot:localhost',
    });
    // 分段
    __routeChunkToBufferForTest({
      type: 'segment_boundary',
      streamSessionId: 'ss-4',
      segmentIndex: 1,
      segmentBody: '段一',
      segmentStreamSessionId: 'ss-4#seg1',
    });
    // 分段后的 text chunk 仍用父 streamSessionId —— 应关联父 message
    __routeChunkToBufferForTest({
      type: 'text',
      streamSessionId: 'ss-4',
      delta: '继续输出',
    });
    __flushEventBufferForTest();

    const parent = getMessageByStreamSessionId('ss-4')!;
    const parentEvents = listEventsByMessage(parent.id);
    // status_change + text_delta（分段后的 text 关联父）
    const textEvent = parentEvents.find((e) => e.eventType === 'text_delta');
    expect(textEvent).toBeDefined();
    expect(textEvent!.payload.delta).toBe('继续输出');
  });
});

// === abortStreamBySessionId：注册反转（setAbortResolver） ===

describe('abortStreamBySessionId', () => {
  afterEach(() => {
    // 恢复未注入状态，避免污染其他用例
    setAbortResolver(null);
  });

  it('注入 resolver 后转发 streamSessionId 并返回 resolver 结果', () => {
    const resolver = vi.fn((id: string) => id === 'ss-live');
    setAbortResolver(resolver);

    expect(abortStreamBySessionId('ss-live')).toBe(true);
    expect(abortStreamBySessionId('ss-gone')).toBe(false);
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(resolver).toHaveBeenNthCalledWith(1, 'ss-live');
    expect(resolver).toHaveBeenNthCalledWith(2, 'ss-gone');
  });

  it('未注入 resolver 时返回 false 不抛错', () => {
    expect(() => abortStreamBySessionId('ss-any')).not.toThrow();
    expect(abortStreamBySessionId('ss-any')).toBe(false);
  });

  it('重复注入覆盖旧 resolver（后注册者生效）', () => {
    const first = vi.fn(() => true);
    const second = vi.fn(() => false);
    setAbortResolver(first);
    setAbortResolver(second);

    expect(abortStreamBySessionId('ss-x')).toBe(false);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('ss-x');
  });
});

// === end 终态回写 body（复制/导出契约修复） ===
//
// 根因（2026-09-06 bug 双案）：routeChunkToBuffer 生命周期里 agent 消息 body
// 恒为 ''（start 插空、text 只进 events、end 不回写）。显示侧靠 events 聚合
// 正常，复制按钮 / 会话导出读 messages.body 双双踩空（粘贴空串 / 导出正文为空）。
// 契约：end / 崩溃收尾时聚合 text_delta 回写 body + 推送更新行给 renderer。

describe('end 终态回写 body + 推送更新行', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
    mockSend.mockClear();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('end(stop) 聚合全部 text_delta 回写 messages.body 并置 done', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-1', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'thinking', streamSessionId: 'ss-body-1', delta: '内心独白' });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-1', delta: '你好' });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-1', delta: '，世界' });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-body-1', finishReason: 'stop' });

    const row = getMessageByStreamSessionId('ss-body-1')!;
    expect(row.status).toBe('done');
    // thinking 不得混入正文；text_delta 按 seq 顺序拼接
    expect(row.body).toBe('你好，世界');
  });

  it('end 后推送 session:message 更新行（body 非空、同 id）——否则 renderer 停留旧行', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-2', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-2', delta: '最终回复' });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-body-2', finishReason: 'stop' });

    const pushed = mockSend.mock.calls
      .filter((c) => c[0] === 'session:message')
      .map((c) => c[1] as { id: string; streamSessionId: string; body: string; status: string });
    const forThisStream = pushed.filter((p) => p.streamSessionId === 'ss-body-2');
    // start 落库推一次（body 空）+ end 更新推一次（body 已回写）
    expect(forThisStream.length).toBeGreaterThanOrEqual(2);
    const last = forThisStream[forThisStream.length - 1]!;
    expect(last.body).toBe('最终回复');
    expect(last.status).toBe('done');
  });

  it('end(interrupted) 中止流：已生成的部分文本回写 body、status=aborted', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-3', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-3', delta: '写到一半' });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-body-3', finishReason: 'interrupted' });

    const row = getMessageByStreamSessionId('ss-body-3')!;
    expect(row.status).toBe('aborted');
    expect(row.body).toBe('写到一半');
  });

  it('纯 thinking 流（无 text_delta）：body 保持空串，不报错', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-4', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'thinking', streamSessionId: 'ss-body-4', delta: '只思考' });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-body-4', finishReason: 'stop' });

    const row = getMessageByStreamSessionId('ss-body-4')!;
    expect(row.status).toBe('done');
    expect(row.body).toBe('');
  });

  it('finalizeStreamOnCrash：已落盘 text_delta 回写 body 并置 failed', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-5', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-5', delta: '崩溃前文本' });
    // 崩溃前 pending 已落盘（真实链路里 flush 窗口先于 child exit）
    __flushEventBufferForTest();

    finalizeStreamOnCrash('ss-body-5', 1);

    const row = getMessageByStreamSessionId('ss-body-5')!;
    expect(row.status).toBe('failed');
    expect(row.body).toBe('崩溃前文本');
  });

  it('flush 失败（算 seq 抛错）→ end 不标 done：消息留 streaming、pending 保留（回归锁：同步调用方按 flush() 返回值判定）', () => {
    // 根因（终审 I-1）：flush() 不再向外抛后，「先刷盘再读库 / 标 done」的同步路径
    // 若不看返回值，会在缺了 pending text_delta 的事件表上聚合出截断正文，把
    // messages.body 以 done 态落错——用户看不出异常。正确行为：flush 返回 false
    // 时 end 直接返回，消息留在 streaming，由 sweepStaleStreaming 标「进程中断」。
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-body-6', sessionId: 'r-body', senderAgentId: '@bot.x:home',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-body-6', delta: '没落盘的正文' });
    // mock 边界：只让算 seq 的 DB 读取失败一次（真实语义：表缺失 / 库锁定）
    vi.mocked(nextSeqForMessage).mockImplementationOnce(() => { throw new Error('no such table: message_events'); });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-body-6', finishReason: 'stop' });

    const row = getMessageByStreamSessionId('ss-body-6')!;
    // 关键断言：done 态的截断正文不得落库——消息留在 streaming，由 sweep 收口
    expect(row.status).toBe('streaming');
    expect(row.body).toBe('');
    // pending 保留待重试（start 的 status_change + text_delta 都没落盘）
    expect(getEventBuffer().pendingCount()).toBeGreaterThan(0);
  });
});

// === start 幂等化（v2.6.0 final review C1：resume 复用 streamSessionId） ===
//
// 历史全部 randomUUID 新流，无条件 INSERT 不会撞 ssi；resume 是首个跨子进程
// 重启复用 ssi 的流程——旧实现每次恢复 INSERT 一条 status='streaming' body=''
// 的僵尸行（无 end 引用 → 下次 boot 被 sweepStaleStreaming 标 failed+final
// 「进程中断」→ 会话历史永久幽灵气泡）。红绿变异记录：摘掉幂等化（恢复为
// 无条件 INSERT）→ 「行数 1」断言必红（实际 2 行僵尸）。

describe('start 幂等化（同 ssi 二次 start 续流行，不 INSERT）', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
    mockSend.mockClear();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('同一 ssi 二次 start：行数不增、复用同一行、第二次 status_change 已落且 seq 递增', () => {
    // 第一次 start（resume 前该行已被 flip 翻回 streaming——flip 已有独立锁，
    // 此处直接以真实 start 建立同形态：streaming 行 + ssi）
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-idem-1',
      sessionId: '!room:idem',
      senderAgentId: 'agent-resume-1f2e3d',
    });
    __flushEventBufferForTest();
    const first = getMessageByStreamSessionId('ss-idem-1')!;
    expect(first.status).toBe('streaming');

    // 第二次 start：resume 派发后子进程重发（同 ssi）
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-idem-1',
      sessionId: '!room:idem',
      senderAgentId: 'agent-resume-1f2e3d',
    });
    __flushEventBufferForTest();

    // 行数不变（红绿点：旧实现 +1 僵尸行）+ 复用同一行 id
    const rows = listMessagesBySession('!room:idem');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(first.id);

    // 第二次 status_change 已落复用行：共 2 条，seq 严格递增（事件续接不重排）
    const statusChanges = listEventsByMessage(first.id).filter(
      (e) => e.eventType === 'status_change',
    );
    expect(statusChanges).toHaveLength(2);
    expect(statusChanges[0]!.seq).toBeLessThan(statusChanges[1]!.seq);
    expect(statusChanges.every((e) => e.payload.status === 'streaming')).toBe(true);

    // 复用行再次推给 renderer（幂等路径也走 pushSessionMessage——实时可见性）
    const pushed = mockSend.mock.calls
      .filter((c) => c[0] === 'session:message')
      .map((c) => (c[1] as { id: string }).id);
    expect(pushed.filter((id) => id === first.id).length).toBe(2);
  });

  it('幂等续流端到端：二次 start 后 text/end 落复用行收尾（单行 done，body 聚合）', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-2', sessionId: '!room:idem', senderAgentId: 'agent-resume-1f2e3d',
    });
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-2', sessionId: '!room:idem', senderAgentId: 'agent-resume-1f2e3d',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-idem-2', delta: '续跑输出' });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-idem-2', finishReason: 'stop' });

    const rows = listMessagesBySession('!room:idem');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('done');
    expect(rows[0]!.body).toBe('续跑输出');
  });

  it('带 roll 的流族：start 用 base ssi 复用最新 #roll1 行（base 保持 done 不动）', () => {
    // 真实生产路径建 roll 族：base 行 + roll 换行终态化 base + #roll1 承接
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-r', sessionId: '!room:idem', senderAgentId: 'agent-pm-9a8b7c',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-idem-r', delta: '断点前' });
    __routeChunkToBufferForTest({ type: 'message_roll', streamSessionId: 'ss-idem-r' });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-idem-r', delta: '滚后' });
    __flushEventBufferForTest();

    // resume 派发后子进程以 base ssi 重发 start → 必须续流 #roll1（族内当前行）
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-r', sessionId: '!room:idem', senderAgentId: 'agent-pm-9a8b7c',
    });
    __flushEventBufferForTest();

    const rows = listMessagesBySession('!room:idem');
    expect(rows).toHaveLength(2); // base + #roll1，无新行
    const base = rows.find((m) => m.streamSessionId === 'ss-idem-r')!;
    const roll1 = rows.find((m) => m.streamSessionId === 'ss-idem-r#roll1')!;
    expect(base.status).toBe('done'); // 已被 roll 终态化——不被翻回
    expect(roll1.status).toBe('streaming'); // 当前行续流
    // #roll1 上共 2 条 status_change（roll 建行 + 幂等 start）
    const statusChanges = listEventsByMessage(roll1.id).filter(
      (e) => e.eventType === 'status_change',
    );
    expect(statusChanges).toHaveLength(2);
  });

  it('命中非 streaming 旧行（契约外形态）：warn 后按新流 INSERT 独立行，事件落新行', () => {
    // 真实路径造 done 旧行：start + end 收尾
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-d', sessionId: '!room:idem', senderAgentId: 'agent-coder-55cc11',
    });
    __routeChunkToBufferForTest({ type: 'end', streamSessionId: 'ss-idem-d', finishReason: 'stop' });
    __flushEventBufferForTest();
    expect(getMessageByStreamSessionId('ss-idem-d')!.status).toBe('done');

    // 同 ssi 再 start（正常 resume 不应出现——flip 先行；防御路径锁行为）
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-d', sessionId: '!room:idem', senderAgentId: 'agent-coder-55cc11',
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-idem-d', delta: '新流文本' });
    __flushEventBufferForTest();

    // warn 后按新流处理：done 旧行不动 + 新 streaming 行承接事件
    const rows = listMessagesBySession('!room:idem');
    expect(rows).toHaveLength(2);
    const doneRows = rows.filter((m) => m.status === 'done');
    const streamingRows = rows.filter((m) => m.status === 'streaming');
    expect(doneRows).toHaveLength(1);
    expect(streamingRows).toHaveLength(1);
    expect(
      listEventsByMessage(streamingRows[0]!.id).some(
        (e) => e.eventType === 'text_delta' && e.payload.delta === '新流文本',
      ),
    ).toBe(true);
  });

  it('未命中旧行：保持历史行为 INSERT 新行（首启动新流不受幂等化影响）', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-idem-fresh', sessionId: '!room:idem', senderAgentId: 'agent-coder-84b0e7',
    });
    __flushEventBufferForTest();

    const rows = listMessagesBySession('!room:idem');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('streaming');
    expect(rows[0]!.sender).toBe('agent-coder-84b0e7');
  });
});

// === I2 契约锁（终审修复）：steer 事件 egress 投影剥离 context，DB 保留 ===
//
// 缺陷：steer chunk 的 payload.context（ExpandedContext 全文：skill 正文 +
// 文件内容）随 event-buffer flush 整体 webContents.send 回流 renderer——
// 体积放大 + 暴露面扩大。契约（momo-boundary-rules：wire 协议变更两端同锁）：
//   - wire（session:message_event_batch）：steer 事件 payload 无 context 字段
//   - DB（message_events.payload_json）：context 原样保留（resume 重建重放依赖）

describe('I2：steer 事件 egress 投影（wire 剥离 context / DB 保留）', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
    mockSend.mockClear();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('flush 推送的 steer 事件无 context 字段；DB 行 payload 仍有（resume 重放依赖）', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-egress-1', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    const ctx = { skills: [{ slug: 's', name: 'n', body: '技能正文' }], files: [{ path: 'a.ts', content: '文件内容' }], images: [], droppedImages: [] };
    // 带 respond（用户插话）：R5 起落库闸门只放行带 respond / receipt 的 steer（见文末选择性用例）
    __routeChunkToBufferForTest({
      type: 'steer', streamSessionId: 'ss-egress-1', body: '补充', context: ctx, respond: true,
    });
    mockSend.mockClear();
    __flushEventBufferForTest();

    // 修复前：wire steer payload 含 context 全文 → toHaveProperty 红
    const batches = mockSend.mock.calls
      .filter((c) => c[0] === 'session:message_event_batch')
      .map((c) => c[1] as Array<{ eventType: string; payload: Record<string, unknown> }>);
    const steerEvents = batches.flat().filter((e) => e.eventType === 'steer');
    expect(steerEvents).toHaveLength(1);
    expect(steerEvents[0]!.payload.body).toBe('补充');
    expect(steerEvents[0]!.payload).not.toHaveProperty('context');

    // DB 行保留 context（I1 resume / turn-reconstructor 直读重放的单一真相源）
    const msg = getMessageByStreamSessionId('ss-egress-1')!;
    const dbSteer = listEventsByMessage(msg.id).find((e) => e.eventType === 'steer');
    expect(dbSteer).toBeDefined();
    expect(dbSteer!.payload.context).toEqual(ctx);
  });

  it('无 context 的 steer 事件原样透传（不克隆不变形状）', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-egress-2', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({ type: 'steer', streamSessionId: 'ss-egress-2', body: '纯文本补充', respond: true });
    mockSend.mockClear();
    __flushEventBufferForTest();

    const batches = mockSend.mock.calls
      .filter((c) => c[0] === 'session:message_event_batch')
      .map((c) => c[1] as Array<{ eventType: string; payload: Record<string, unknown> }>);
    const steer = batches.flat().find((e) => e.eventType === 'steer');
    expect(steer).toBeDefined();
    expect(steer!.payload).toEqual({ body: '纯文本补充', respond: true });
  });
});

// === 回执注入标记落库形状锁（设计 2026-11-26 §6.8 数据契约） ===
//
// 摘掉 stream-relay steer 分支的 receipt 透传不会让 runtime 例试例红——历史
// 重建会静默退回 [用户中途补充] 标签且同键去重失效，此后每回合回执行与注入
// 行双份呈现。本锁（boundary-rules：数据契约字段补形状锁）断言 DB payload 的
// receipt 三键（taskId / round / status），与 context 的 DB 保留锁（上方 I2
// 先例）同型。

describe('回执 steer 事件落库带 receipt 标记（DB 形状锁）', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('injectKind=receipt 的 drain 事件：payload.receipt 三键（taskId / round / status）落库', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-receipt-db-1', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-receipt-db-1',
      body: '回执全文',
      receipt: { taskId: 't-7', round: 2, status: 'needs_input' },
    });
    __flushEventBufferForTest();

    const msg = getMessageByStreamSessionId('ss-receipt-db-1')!;
    const dbSteer = listEventsByMessage(msg.id).find((e) => e.eventType === 'steer');
    expect(dbSteer).toBeDefined();
    // 三键精确形状：多键（如 toolCallsUsed）少键（透传断裂）都红
    expect(dbSteer!.payload.receipt).toEqual({ taskId: 't-7', round: 2, status: 'needs_input' });
  });

  it('普通用户补充 steer：payload 无 receipt 字段（线协议零变化）', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-receipt-db-2', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    // 用户插话带 respond（R1）：不带 receipt——回执标记只随回执注入走
    __routeChunkToBufferForTest({ type: 'steer', streamSessionId: 'ss-receipt-db-2', body: '用户插话', respond: true });
    __flushEventBufferForTest();

    const msg = getMessageByStreamSessionId('ss-receipt-db-2')!;
    const dbSteer = listEventsByMessage(msg.id).find((e) => e.eventType === 'steer');
    expect(dbSteer).toBeDefined();
    expect(dbSteer!.payload).toEqual({ body: '用户插话', respond: true });
  });
});

// === steer 落库选择性（设计 2026-12-16 用户插话回应义务 R5） ===
//
// 背景：runtime-spawner 的转发白名单补了 'steer' 之后，所有 steer chunk 都能到
// 主进程。会话重建会把 steer 事件之后有输出的事件渲染成用户轮——排队提示、重复
// 派发拒绝提示、周期超时聚合、裁决材料这些裸 steer 是系统的耳语，不该进后续
// 上下文。落库侧只认两类：带 respond 的（用户插话）与带 receipt 的（回执注入）。
// 本组锁 routeChunkToBuffer steer 分支的闸门，建流方式同上方 ss-egress-1 用例。

describe('steer 落库选择性：只落带 respond（用户插话）与带 receipt（回执）的两类（R5）', () => {
  beforeEach(() => {
    setupDb();
    __resetEventBufferForTest();
  });

  afterEach(() => {
    __resetEventBufferForTest();
    teardownDb();
  });

  it('带 respond 的 steer（用户插话）→ message_events 多一行 steer，payload.respond === true', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-r5-respond', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    const msg = getMessageByStreamSessionId('ss-r5-respond')!;
    const before = listEventsByMessage(msg.id).length;

    __routeChunkToBufferForTest({
      type: 'steer', streamSessionId: 'ss-r5-respond', body: '现在起了哪些服务？', respond: true,
    });
    __flushEventBufferForTest();

    const events = listEventsByMessage(msg.id);
    expect(events).toHaveLength(before + 1);
    const steerRows = events.filter((e) => e.eventType === 'steer');
    expect(steerRows).toHaveLength(1);
    expect(steerRows[0]!.payload).toEqual({ body: '现在起了哪些服务？', respond: true });
  });

  it('不带 respond / receipt 的裸 steer（排队提示 / 周期超时聚合等）→ 不新增事件行', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-r5-bare', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    const msg = getMessageByStreamSessionId('ss-r5-bare')!;
    const before = listEventsByMessage(msg.id).length;

    __routeChunkToBufferForTest({
      type: 'steer', streamSessionId: 'ss-r5-bare', body: '请聚合收尾',
    });
    __flushEventBufferForTest();

    // 行数不变：裸 steer 到了主进程也不落（闸门缺失时裸 steer 照落——摘掉闸门本条必红）
    const events = listEventsByMessage(msg.id);
    expect(events).toHaveLength(before);
    expect(events.some((e) => e.eventType === 'steer')).toBe(false);
  });

  it('带 receipt 的 steer（回执注入）→ 新增一行，payload.receipt 在', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-r5-receipt', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    const msg = getMessageByStreamSessionId('ss-r5-receipt')!;
    const before = listEventsByMessage(msg.id).length;

    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-r5-receipt',
      body: '回执全文',
      receipt: { taskId: 't-9', round: 1, status: 'completed' },
    });
    __flushEventBufferForTest();

    const events = listEventsByMessage(msg.id);
    expect(events).toHaveLength(before + 1);
    const steerRows = events.filter((e) => e.eventType === 'steer');
    expect(steerRows).toHaveLength(1);
    // 闸门不得误伤回执项：不带 respond 的回执照落，receipt 三键原样在
    expect(steerRows[0]!.payload).toEqual({
      body: '回执全文',
      receipt: { taskId: 't-9', round: 1, status: 'completed' },
    });
  });

  it('闸与 payload 展开同一判断：receipt 是契约外的 null（falsy 但非 undefined）→ 闸放行，payload 原样带 receipt 键', () => {
    __routeChunkToBufferForTest({
      type: 'start', streamSessionId: 'ss-r5-null-receipt', sessionId: '!room:e', senderAgentId: '@bot:localhost',
    });
    __flushEventBufferForTest();
    const msg = getMessageByStreamSessionId('ss-r5-null-receipt')!;
    const before = listEventsByMessage(msg.id).length;

    // 线协议是 JSON，契约外的 null 到得了主进程（类型上不合法，按线协议原样投递）。
    // 闸门按 `receipt === undefined` 判：null 放行、照回执项落库；payload 展开若按
    // 真值判断会悄悄把键丢掉，落成一条没有 receipt 的普通 steer——同一个值在闸门
    // 与展开处得到两种结论。改前本条红：payload 是 { body }（receipt 键消失）
    __routeChunkToBufferForTest({
      type: 'steer', streamSessionId: 'ss-r5-null-receipt', body: '回执全文', receipt: null,
    } as unknown as StreamChunk);
    __flushEventBufferForTest();

    const events = listEventsByMessage(msg.id);
    expect(events).toHaveLength(before + 1);
    const steerRows = events.filter((e) => e.eventType === 'steer');
    expect(steerRows).toHaveLength(1);
    // 闸放行的 receipt 原样进 payload（重建侧 parseSteerReceiptMeta 对非对象回 null，
    // 按 [用户中途补充] 处理——与键缺失等价，差别只在落库形状）
    expect(steerRows[0]!.payload).toEqual({ body: '回执全文', receipt: null });
  });
});
