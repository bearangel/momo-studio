// electron/tests/agent/turn-reconstructor.test.ts
//
// turn-reconstructor 回归矩阵（v2.6.0 Task 1 · 断点续跑核心纯函数）。
//
// fixture 保真度（momo-test-rules / v2.5 C1 教训）：
//   - 真实 db（global-defaults 模式：tmp 目录 + AP_USER_DATA_DIR + runMigrations）
//   - 事件行尽量经真实生产落库链写入：__routeChunkToBufferForTest（stream-relay 的
//     chunk → MessageEventBuffer → message_events 路径），锁 chunk→event 落库形态；
//     steer 事件经真实落库链的场景 10–15（含 15b）、17 一律带 respond（设计 2026-12-16 R5 起
//     stream-relay 只落带 respond / receipt 的两类）——不带标记的历史行与带 receipt
//     的旧形态仍由手插行锁（场景 6 / 7 / 7b / 16），未知 kind / 非法 JSON 也用手插行
//     （列形状照抄 events-repo.insertEvent 的 SQL：id uuid / seq / event_type /
//     payload_json / created_at）
//   - 回合起始 user 消息行照抄 session-service.sendUserMessage 的 insertMessage
//     字段（sender='owner' / eventType='m.room.message' / body=正文）
//
// 九场景矩阵 + seq 乱序（plan Task 1 Step 1 全清单）。
//
// Task 13-D2b 补锁（L41）：回执行去重键（receiptIdentity 三元组）的回归锁——
// 同链同轮先 needs_input（被注入）后 cancelled（只落行）两行各呈现恰一次；
// 修复环 1 补 needs_input 回执行落行（生产恒落行）：收集侧 / 读侧任一侧键
// 退化（status 定格 completed）也各有红线。
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

// mock electron：stream-relay 的 BrowserWindow 推送在测试环境静默降级
//（同 stream-relay.test.ts 模式；turn-reconstructor 本身不依赖 electron）。
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import {
  __routeChunkToBufferForTest,
  __resetEventBufferForTest,
  __flushEventBufferForTest,
} from '../../src/main/agent/stream-relay';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertMessage, getMessageByStreamSessionId } from '../../src/main/storage/messages/repo';
import {
  setExpanderDeps,
  expandSkillsForHistory,
} from '../../src/main/im/context-expander';
import { renderTurnBody } from '../../src/main/agent/turn-context';
import { nextSeqForMessage } from '../../src/main/storage/messages/events-repo';
import * as eventsRepo from '../../src/main/storage/messages/events-repo';
import {
  rebuildTurn,
  rebuildSessionContext,
  INTERRUPTED_TOOL_RESULT,
} from '../../src/main/agent/turn-reconstructor';
import { buildReceiptMeta, type ReceiptStatus } from '../../src/main/agent/receipt-meta';

// === DB 测试夹具（global-defaults 模式） ===

const tmpRoot = path.join(os.tmpdir(), `ap-turn-rebuild-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __resetEventBufferForTest();
});

afterEach(() => {
  setExpanderDeps({});
  __resetEventBufferForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// === fixture 辅助：生产形状的消息行 / 事件行 ===

/** 会话内执行房间 id（值语义与 messages.session_id 一致） */
const SESSION_ID = 'sess-exec-1';
/** agent 本地身份（生产值形态：config.agentUserId，如 'agent-coder-a1b2c3'） */
const AGENT_SENDER = 'agent-coder-a1b2c3';

/**
 * 插入回合起始 user 消息行——字段照抄 session-service.sendUserMessage 的
 * insertMessage 调用（sender='owner' / eventType='m.room.message' / status 默认 done）。
 */
function insertOwnerMessage(sessionId: string, body: string): void {
  insertMessage({ sessionId, sender: 'owner', eventType: 'm.room.message', body });
}

/**
 * @技能跨回合重放夹具（spec 2026-12-24）：写真实 SKILL.md 文件（不 mock fs）——
 * slug='s'、frontmatter name='技能名'、正文='技能正文内容'。返回技能根目录供
 * setExpanderDeps({ skillRoots: [...] }) 注入（根目录落在每例重建的 tmpRoot 下，
 * 由顶层 afterEach 整目录清理）。
 */
function seedSkillFixture(): string {
  const skillsRoot = path.join(tmpRoot, 'skills');
  fs.mkdirSync(path.join(skillsRoot, 's'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsRoot, 's', 'SKILL.md'),
    '---\nname: 技能名\n---\n技能正文内容',
  );
  return skillsRoot;
}

/** 经真实生产链（routeChunkToBuffer）发 start chunk：INSERT 流行 + status_change 事件 */
function startStream(streamSessionId: string): void {
  __routeChunkToBufferForTest({
    type: 'start',
    streamSessionId,
    sessionId: SESSION_ID,
    senderAgentId: AGENT_SENDER,
  });
}

/** 取流行 id（start 落库后的 messages 行）——手插事件需要 message_id 关联 */
function streamMessageId(streamSessionId: string): string {
  const db = getDb();
  const row = db
    .prepare('SELECT id FROM messages WHERE stream_session_id = ?')
    .get(streamSessionId) as { id: string } | undefined;
  if (!row) throw new Error(`fixture：流行不存在 ${streamSessionId}`);
  return row.id;
}

/**
 * 手插事件行——列形状照抄 events-repo.insertEvent 的 SQL（生产落库列结构）。
 * 用于未知 kind / 非法 JSON，以及不带标记的历史形态的 steer 事件（场景 6 / 7 /
 * 7b / 16——锁读侧对历史行的兼容）。steer 事件自 2026-12-16 起经转发白名单落库
 * （只落带 respond / receipt 的两类），本文件经真实落库链发 steer chunk 的场景
 * 一律带 respond。
 */
function insertRawEvent(
  messageId: string,
  eventType: string,
  payloadJson: string,
  seq?: number,
): void {
  getDb()
    .prepare(
      `INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), messageId, seq ?? nextSeqForMessage(messageId), eventType, payloadJson, Date.now());
}

/**
 * 确定性毫秒错开（flake 根治，review Finding 7）：自旋等系统时钟越过 t。
 *
 * 根因（DB 层探针 300 次实测，污染次数 == 同毫秒次数，1:1 对应）：场景 1 的
 * 同步 seeding 全链（start/text/tool chunk + flush）耗时 <1ms，「后续 owner 行」
 * 约 80% 概率与流行落在同一毫秒——findTurnUserBody 的 `created_at <= 流行时刻`
 * 边界 + `rowid DESC` 让逻辑上更晚的后续行反超，污染回合起始 user 消息。
 * 生产语义正确（`<=` 是刻意的「同毫秒 kickoff 不丢」语义），fixture 侧把
 * 「逻辑上在流行之后」的行钉到严格更晚的毫秒即消除竞态（有界 ~1ms 自旋）。
 */
function waitMsPast(t: number): void {
  while (Date.now() <= t) {
    /* 自旋至下一毫秒 */
  }
}

/**
 * 流族末事件毫秒——rebuildSessionContext 族时间窗右端点（endTs）的同源口径：
 * 全部关联事件 createdAt 最大值，无事件回落流行 createdAt（与
 * rebuildStreamMessages 的 endTs 推导逐字对齐）。
 *
 * 【为什么必须有这个 helper】（Checks #12 复盘，2026-12-12）：rebuildSessionContext
 * 的「窗内 owner 行 = steer 行」剔除边界是 `createdAt <= 族 endTs`，而 endTs 取
 * **族末事件**毫秒——流行行与末事件可以差 1ms+（事件在 start 之后落库）。只等过
 * 流行行毫秒的后续 system 行仍可能与末事件同毫秒 → 落窗内被剔除 → 17b 在 CI
 * 全量（macOS job）概率性红。凡在 flush 之后插行、且依赖族窗不被剔除的场景，
 * 等待目标必须是本函数，不得用流行行 createdAt。
 */
function familyEndTsByStreamSessionId(streamSessionId: string): number {
  const row = getDb()
    .prepare(
      `SELECT MAX(e.created_at) AS ts
       FROM message_events e JOIN messages m ON e.message_id = m.id
       WHERE m.stream_session_id = ?`,
    )
    .get(streamSessionId) as { ts: number | null };
  if (row.ts !== null) return row.ts;
  return getMessageByStreamSessionId(streamSessionId)!.createdAt;
}

// === 九场景矩阵 ===

describe('turn-reconstructor：九场景矩阵', async () => {
  it('1. 完整回合：user 起始 + assistant 文本 + 1 对 tool_call/tool_result + 后续文本', async () => {
    insertOwnerMessage(SESSION_ID, '帮我实现登录页');
    startStream('ss-full-1');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-full-1', delta: '正在分析需求' });
    __routeChunkToBufferForTest({
      type: 'tool_call',
      streamSessionId: 'ss-full-1',
      callId: 'c1',
      toolName: 'read_file',
      args: { path: 'src/login.ts' },
    });
    __routeChunkToBufferForTest({
      type: 'tool_result',
      streamSessionId: 'ss-full-1',
      callId: 'c1',
      toolName: 'read_file',
      result: '文件内容：export function LoginPage()',
      success: true,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-full-1', delta: '已完成' });
    __flushEventBufferForTest();
    // 后续 owner 行必须严格晚于流行毫秒（同毫秒会被 findTurnUserBody 的 <= 边界
    // + rowid DESC 反超——本测试的「不污染」意图才成立）
    waitMsPast(getMessageByStreamSessionId('ss-full-1')!.createdAt);
    insertOwnerMessage(SESSION_ID, '不该被误取的后续消息'); // 流行之后的 owner 行不得污染起始消息

    const turn = await rebuildTurn('ss-full-1');

    // 对齐 runChatLoop 自身组装形状（runtime-entry:841 单条 assistant 携带全轮 toolCalls，
    // tool 消息按 call 顺序逐条紧随）
    expect(turn.messages).toEqual([
      { role: 'user', content: '帮我实现登录页' },
      {
        role: 'assistant',
        content: '正在分析需求',
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/login.ts' } }],
      },
      { role: 'tool', content: '文件内容：export function LoginPage()', toolCallId: 'c1' },
      { role: 'assistant', content: '已完成' },
    ]);
    expect(turn.toolCallsUsed).toBe(1);
    expect(turn.steers).toEqual([]);
    expect(turn.degenerate).toBe(false);
  });

  it('2. 孤儿 tool_call（有 call 无 result，dispatch 形态 toolName 前缀）→ tool 消息 = 合成中断文案', async () => {
    insertOwnerMessage(SESSION_ID, '派个帮手去写登录页');
    startStream('ss-orphan-1');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-orphan-1', delta: '开始委派' });
    __routeChunkToBufferForTest({
      type: 'tool_call',
      streamSessionId: 'ss-orphan-1',
      callId: 'd1',
      toolName: 'dispatch:coder',
      args: { task: '写登录页' },
      isDispatch: true,
      subStreamSessionId: 'sub-ss-orphan-1',
      subAgentName: 'Coder',
    });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-orphan-1');

    expect(turn.messages).toEqual([
      { role: 'user', content: '派个帮手去写登录页' },
      {
        role: 'assistant',
        content: '开始委派',
        toolCalls: [{ id: 'd1', name: 'dispatch:coder', arguments: { task: '写登录页' } }],
      },
      { role: 'tool', content: INTERRUPTED_TOOL_RESULT, toolCallId: 'd1' },
    ]);
    expect(turn.toolCallsUsed).toBe(1); // 已发出的 tool_call 即计入预算消耗
    expect(turn.degenerate).toBe(false);
  });

  it('3. 半截 assistant 文本（text_delta 无 end）→ 收尾为完整 assistant 消息', async () => {
    insertOwnerMessage(SESSION_ID, '写个说明文档');
    startStream('ss-halftext-1');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-halftext-1', delta: '登录页已' });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-halftext-1', delta: '完成' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-halftext-1');

    expect(turn.messages).toEqual([
      { role: 'user', content: '写个说明文档' },
      { role: 'assistant', content: '登录页已完成' },
    ]);
    expect(turn.degenerate).toBe(false);
  });

  it('4. degenerate：仅 start + user，无任何 assistant 输出事件 → messages 仅 [user]', async () => {
    insertOwnerMessage(SESSION_ID, '开始分析');
    startStream('ss-degen-1');
    __flushEventBufferForTest(); // start 的 status_change 已落盘

    const turn = await rebuildTurn('ss-degen-1');

    expect(turn.messages).toEqual([{ role: 'user', content: '开始分析' }]);
    expect(turn.degenerate).toBe(true);
    expect(turn.toolCallsUsed).toBe(0);
    expect(turn.steers).toEqual([]);
  });

  it('5. assigned 无事件：查无流行 → 纯重派降级（messages=[]）', async () => {
    const turn = await rebuildTurn('ss-never-started');

    expect(turn.messages).toEqual([]);
    expect(turn.toolCallsUsed).toBe(0);
    expect(turn.steers).toEqual([]);
    expect(turn.degenerate).toBe(true);
  });

  it('6. steer 已 drain（steer 事件后有输出）→ 随 [用户中途补充] user 消息按位重建', async () => {
    insertOwnerMessage(SESSION_ID, '重构登录模块');
    startStream('ss-steer-drained');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-steer-drained', delta: '开始' });
    __routeChunkToBufferForTest({
      type: 'tool_call',
      streamSessionId: 'ss-steer-drained',
      callId: 'c1',
      toolName: 'grep',
      args: { pattern: 'LoginPage' },
    });
    __routeChunkToBufferForTest({
      type: 'tool_result',
      streamSessionId: 'ss-steer-drained',
      callId: 'c1',
      toolName: 'grep',
      result: '3 处命中',
      success: true,
    });
    __flushEventBufferForTest();
    // steer 事件行：手插的是不带标记的历史形态（只有 body）——锁读侧对历史行的
    // 兼容。steer 事件自 2026-12-16 起经转发白名单落库（只落带 respond / receipt
    // 的两类），经真实落库链的形态见场景 10 及其后
    insertRawEvent(streamMessageId('ss-steer-drained'), 'steer', JSON.stringify({ body: '优先处理样式问题' }));
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-steer-drained', delta: '收到，先处理样式' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-steer-drained');

    expect(turn.messages).toEqual([
      { role: 'user', content: '重构登录模块' },
      {
        role: 'assistant',
        content: '开始',
        toolCalls: [{ id: 'c1', name: 'grep', arguments: { pattern: 'LoginPage' } }],
      },
      { role: 'tool', content: '3 处命中', toolCallId: 'c1' },
      // 对齐 runtime-entry drain 形态（:706）：[用户中途补充] 前缀的 user 消息
      { role: 'user', content: '[用户中途补充] 优先处理样式问题' },
      { role: 'assistant', content: '收到，先处理样式' },
    ]);
    expect(turn.steers).toEqual([]);
    expect(turn.degenerate).toBe(false);
  });

  it('7. steer 未 drain（steer 事件在末尾之后无输出）→ 进 steers[] 数组', async () => {
    insertOwnerMessage(SESSION_ID, '继续优化');
    startStream('ss-steer-pending');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-steer-pending', delta: '工作中' });
    __flushEventBufferForTest();
    insertRawEvent(streamMessageId('ss-steer-pending'), 'steer', JSON.stringify({ body: '记得补测试' }));

    const turn = await rebuildTurn('ss-steer-pending');

    // steer 未消费：不重建 user 消息，进 steers[]（T4 随载荷重放进 pendingSteers）
    expect(turn.messages).toEqual([
      { role: 'user', content: '继续优化' },
      { role: 'assistant', content: '工作中' },
    ]);
    // Task 6 审查修复：steers[] 元素 = {body} 形状（原文 + 可选 context 元数据）
    expect(turn.steers).toEqual([{ body: '记得补测试' }]);
    expect(turn.degenerate).toBe(false);
  });

  it('7b. 带回执标记的 steer 事件未 drain → 重放项保留 receipt 标记（C10：续跑重放走回执分支）', async () => {
    insertOwnerMessage(SESSION_ID, '聚合收尾');
    startStream('ss-steer-receipt');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-steer-receipt', delta: '进行中' });
    __flushEventBufferForTest();
    // 回执注入事件（落库形状三键——stream-relay steer 分支的 payload；
    // 主进程下发回执但断点前未 drain——崩溃续跑的重放输入）
    insertRawEvent(
      streamMessageId('ss-steer-receipt'),
      'steer',
      JSON.stringify({
        body: '子任务结果：构建通过',
        receipt: { taskId: 't-r1', round: 1, status: 'completed' },
      }),
    );

    const turn = await rebuildTurn('ss-steer-receipt');

    // 未 drain → 进 steers[] 且保留 receipt 标记：续跑重放进 pendingSteers 后
    // 由 drain 走回执分支（贴回执标签 / 清在途 / 回已读），而非按
    // [用户中途补充] 重放（不确认、不清在途——历史里双份）
    expect(turn.steers).toEqual([
      { body: '子任务结果：构建通过', receipt: { taskId: 't-r1', round: 1, status: 'completed' } },
    ]);
    expect(turn.degenerate).toBe(false);
  });

  it('8. 未知事件类型（future_thing）→ 跳过不炸，其余事件正常聚合', async () => {
    insertOwnerMessage(SESSION_ID, '分析一下');
    startStream('ss-unknown-1');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-unknown-1', delta: 'A' });
    __flushEventBufferForTest();
    insertRawEvent(streamMessageId('ss-unknown-1'), 'future_thing', JSON.stringify({ whatever: 1 }));
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-unknown-1', delta: 'B' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-unknown-1');

    expect(turn.messages).toEqual([
      { role: 'user', content: '分析一下' },
      { role: 'assistant', content: 'AB' },
    ]);
    expect(turn.degenerate).toBe(false);
  });

  it('9a. 重建抛错（payload 非法 JSON → repo JSON.parse 抛）→ 降级 degenerate 全空', async () => {
    insertOwnerMessage(SESSION_ID, '会崩的流');
    startStream('ss-broken-1');
    __flushEventBufferForTest();
    insertRawEvent(streamMessageId('ss-broken-1'), 'text_delta', '{这不是合法JSON');

    const turn = await rebuildTurn('ss-broken-1');

    expect(turn).toEqual({ messages: [], toolCallsUsed: 0, steers: [], degenerate: true });
  });

  it('9b. 重建抛错（repo 查询异常 monkeypatch）→ 降级 degenerate 全空', async () => {
    insertOwnerMessage(SESSION_ID, '查询会炸');
    startStream('ss-broken-2');
    __flushEventBufferForTest();

    const spy = vi
      .spyOn(eventsRepo, 'listEventsByMessage')
      .mockImplementation(() => {
        throw new Error('repo 炸了');
      });
    try {
      const turn = await rebuildTurn('ss-broken-2');
      expect(turn).toEqual({ messages: [], toolCallsUsed: 0, steers: [], degenerate: true });
    } finally {
      spy.mockRestore();
    }
  });

  it('附. seq 乱序插入（先插 seq 大再插小）→ 按 seq 排序聚合', async () => {
    insertOwnerMessage(SESSION_ID, '乱序流');
    startStream('ss-unsorted-1');
    __flushEventBufferForTest(); // status_change 占 seq=0
    const mid = streamMessageId('ss-unsorted-1');
    // 插入顺序刻意乱序：seq=5 → seq=1 → seq=3；聚合必须按 seq 得 'Hello World'
    insertRawEvent(mid, 'text_delta', JSON.stringify({ delta: 'World' }), 5);
    insertRawEvent(mid, 'text_delta', JSON.stringify({ delta: 'Hello' }), 1);
    insertRawEvent(mid, 'text_delta', JSON.stringify({ delta: ' ' }), 3);

    const turn = await rebuildTurn('ss-unsorted-1');

    expect(turn.messages).toEqual([
      { role: 'user', content: '乱序流' },
      { role: 'assistant', content: 'Hello World' },
    ]);
  });

  // === T2 接线回归锁（v2.6.0 Task 2）：steer chunk 走真实生产链落库 ===
  //
  // 场景 10–17 经真实链发的 steer chunk 一律带 respond（用户插话）：设计
  // 2026-12-16 R5 起 stream-relay 的 steer 分支只落带 respond / receipt 的两类，
  // 裸 steer（排队提示 / 周期超时聚合等）到了主进程也不落。读取侧对不带标记的
  // 历史行的兼容仍由手插行锁（场景 16）。

  it('10. steer 真实落库链（routeChunkToBuffer → steer 事件）已 drain → 重建为 [用户中途补充] user 消息', async () => {
    // 区别于场景 6（手插事件行）：本场景使用 __routeChunkToBufferForTest 真实生产链
    // 发 steer chunk，锁「chunk → routeChunkToBuffer switch → event_type='steer' 落库」
    // 链形态正确（T2 接线前 routeChunkToBuffer 无 steer case，chunk 静默丢弃，
    // rebuildTurn 见不到 steer → 期望的 [用户中途补充] user 消息缺失 → 测试必红）。
    insertOwnerMessage(SESSION_ID, '继续重构');
    startStream('ss-t2-drained');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-t2-drained', delta: '分析中' });
    __routeChunkToBufferForTest({
      type: 'tool_call',
      streamSessionId: 'ss-t2-drained',
      callId: 'c1',
      toolName: 'read_file',
      args: { path: 'src/x.ts' },
    });
    __routeChunkToBufferForTest({
      type: 'tool_result',
      streamSessionId: 'ss-t2-drained',
      callId: 'c1',
      toolName: 'read_file',
      result: '...',
      success: true,
    });
    __flushEventBufferForTest();
    // 关键：steer chunk 走真实生产链（不是 insertRawEvent 手插）
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-t2-drained',
      body: '优先修这个',
      respond: true,
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-t2-drained', delta: '好的先修这个' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-t2-drained');

    expect(turn.messages).toEqual([
      { role: 'user', content: '继续重构' },
      {
        role: 'assistant',
        content: '分析中',
        toolCalls: [{ id: 'c1', name: 'read_file', arguments: { path: 'src/x.ts' } }],
      },
      { role: 'tool', content: '...', toolCallId: 'c1' },
      { role: 'user', content: '[用户中途补充] 优先修这个' },
      { role: 'assistant', content: '好的先修这个' },
    ]);
    expect(turn.steers).toEqual([]);
    expect(turn.degenerate).toBe(false);
  });

  it('11. steer 真实落库链（routeChunkToBuffer → steer 事件）未 drain → 进 steers[] 数组', async () => {
    // 区别于场景 7（手插事件行）：本场景使用真实生产链发 steer chunk。
    insertOwnerMessage(SESSION_ID, '继续优化');
    startStream('ss-t2-pending');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-t2-pending', delta: '工作中' });
    __flushEventBufferForTest();
    // 关键：steer chunk 走真实生产链——T2 接线前必红（chunk 静默丢弃，无事件入 DB）
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-t2-pending',
      body: '记得补测试',
      respond: true,
    });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-t2-pending');

    // steer 未消费：不重建 user 消息，进 steers[]（T4 随载荷重放进 pendingSteers）
    expect(turn.messages).toEqual([
      { role: 'user', content: '继续优化' },
      { role: 'assistant', content: '工作中' },
    ]);
    // Task 6 审查修复：steers[] 元素 = {body} 形状（原文 + 可选 context 元数据）
    expect(turn.steers).toEqual([{ body: '记得补测试', respond: true }]);
    expect(turn.degenerate).toBe(false);
  });

  it('12. 真实落库链：steer 事件行的 event_type 与 payload 字段形态', async () => {
    // 钉死 chunk → 事件落库形态（spec §2 + v2.5 C1 教训）：event_type='steer' / payload={body, respond?}。
    // 防路由把 payload 序列化错 / 字段名错位（落库后 shape 不匹配，rebuildTurn 全部退化为非 string body 跳过）。
    insertOwnerMessage(SESSION_ID, '形态校验');
    startStream('ss-t2-shape');
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-t2-shape',
      body: 'hello',
      respond: true,
    });
    __flushEventBufferForTest();

    const rows = getDb()
      .prepare(
        `SELECT event_type, payload_json FROM message_events
         WHERE message_id = ? ORDER BY seq ASC`,
      )
      .all(streamMessageId('ss-t2-shape')) as Array<{ event_type: string; payload_json: string }>;

    // status_change（start 落库）+ steer，顺序保证
    const steerRow = rows.find((r) => r.event_type === 'steer');
    expect(steerRow).toBeDefined();
    expect(steerRow?.event_type).toBe('steer');
    expect(JSON.parse(steerRow!.payload_json)).toEqual({ body: 'hello', respond: true });
  });

  // === Task 6 审查修复回归锁（v2.11）：steer 线协议原文 + context，展开收口消费点 ===
  // 缺陷：push 点包装令 steer 事件 payload.body = <user-context> 包装体 → 本重建器
  // drained 分支在每一后续回合的会话重建里重复注入 skill/文件展开（spec D2 破坏）。

  it('13. steer 带 context 已 drain → [用户中途补充] 经 renderTurnBody 重放展开（消费点渲染，非落库定型）', async () => {
    const ctx = { skills: [{ slug: 's', name: '技能名', body: '技能正文内容' }], files: [], images: [], droppedImages: [] };
    insertOwnerMessage(SESSION_ID, '继续重构');
    startStream('ss-ctx-drained');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ctx-drained', delta: '分析中' });
    __flushEventBufferForTest();
    // 线协议（修复后）：chunk body=原文 + context 元数据（修复前只可能是包装体
    // 或 context 被消费侧忽略——两形态都令下方展开断言红）
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-ctx-drained',
      body: '补充说明 Y',
      context: ctx,
      respond: true,
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ctx-drained', delta: '收到' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-ctx-drained');

    const supplement = turn.messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充]'),
    );
    expect(supplement).toBeDefined();
    expect(supplement!.content).toContain('<user-context>');
    expect(supplement!.content).toContain('技能正文内容');
    // 块在前正文在后（与 runtime-entry drain 注入语义一致）
    expect(supplement!.content.endsWith('补充说明 Y')).toBe(true);
    expect(turn.steers).toEqual([]);
  });

  it('14. steer 带 context 未 drain → steers[] 元素形状 {body, context, respond}（原文+元数据，非包装体）', async () => {
    const ctx = { skills: [], files: [{ path: 'src/a.ts', content: 'const a = 1;' }], images: [], droppedImages: [] };
    insertOwnerMessage(SESSION_ID, '继续优化');
    startStream('ss-ctx-pending');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ctx-pending', delta: '工作中' });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-ctx-pending',
      body: '记得补测试',
      context: ctx,
      respond: true,
    });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-ctx-pending');

    // resume 重放载荷形状锁：原文 + context 元数据（消费点渲染），绝无包装体字符串
    expect(turn.steers).toEqual([{ body: '记得补测试', context: ctx, respond: true }]);
  });

  it('15. steer 事件 payload 落库形态（带 context）：{body, context, respond}——context 经 stream-relay 透传', async () => {
    const ctx = { skills: [{ slug: 's', name: 'n', body: 'b' }], files: [], images: [], droppedImages: [] };
    insertOwnerMessage(SESSION_ID, '形态校验');
    startStream('ss-ctx-shape');
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-ctx-shape',
      body: 'hello',
      context: ctx,
      respond: true,
    });
    __flushEventBufferForTest();

    const rows = getDb()
      .prepare(
        `SELECT event_type, payload_json FROM message_events
         WHERE message_id = ? ORDER BY seq ASC`,
      )
      .all(streamMessageId('ss-ctx-shape')) as Array<{ event_type: string; payload_json: string }>;

    const steerRow = rows.find((r) => r.event_type === 'steer');
    expect(steerRow).toBeDefined();
    // body=原文 + context 元数据整体落库（摘掉 stream-relay 透传 → context 缺失必红）
    expect(JSON.parse(steerRow!.payload_json)).toEqual({ body: 'hello', context: ctx, respond: true });
  });

  it('15b. steer 带 respond 标记（真实落库链）未 drain → 事件 payload 与 steers[] 元素都透传 respond', async () => {
    // 用户插话回应义务（设计 2026-12-16 R1 / R5）：respond 标记经 stream-relay 落进
    // 事件 payload，再经 turn-reconstructor 重放进 steers[]——两跳都走真实生产链
    //（生产者真实产出 → 消费者直接消费，不经手插的中间数据）。
    insertOwnerMessage(SESSION_ID, '形态校验');
    startStream('ss-respond-shape');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-respond-shape', delta: '工作中' });
    __flushEventBufferForTest();
    // 其后无输出事件 → 未 drain
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-respond-shape',
      body: '先回答我',
      respond: true,
    });
    __flushEventBufferForTest();

    // 落库事件 payload：{ body, respond }（摘掉 stream-relay 的透传 → respond 缺失必红）
    const rows = getDb()
      .prepare(
        `SELECT event_type, payload_json FROM message_events
         WHERE message_id = ? ORDER BY seq ASC`,
      )
      .all(streamMessageId('ss-respond-shape')) as Array<{ event_type: string; payload_json: string }>;
    const steerRow = rows.find((r) => r.event_type === 'steer');
    expect(steerRow).toBeDefined();
    expect(JSON.parse(steerRow!.payload_json)).toEqual({ body: '先回答我', respond: true });

    // 重放项透传（摘掉 turn-reconstructor 的透传 → steers[0] 缺 respond 必红）
    const turn = await rebuildTurn('ss-respond-shape');
    expect(turn.steers[0]).toEqual({ body: '先回答我', respond: true });
  });

  it('16. 历史载荷兼容：steer 事件 payload 无 context 字段 → 渲染原样不包装', async () => {
    // 本特性未发布、无真实历史数据，但行为必须自洽：无 context 的 steer 事件
    // renderTurnBody(body, undefined) = 原样
    insertOwnerMessage(SESSION_ID, '历史流');
    startStream('ss-legacy-steer');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-legacy-steer', delta: '工作中' });
    __flushEventBufferForTest();
    insertRawEvent(streamMessageId('ss-legacy-steer'), 'steer', JSON.stringify({ body: '旧格式补充' }));
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-legacy-steer', delta: '收到' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-legacy-steer');

    const supplement = turn.messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充]'),
    );
    expect(supplement).toBeDefined();
    expect(supplement!.content).toBe('[用户中途补充] 旧格式补充');
    expect(supplement!.content).not.toContain('<user-context>');
  });

  // === 任务 2 回归锁（spec 2026-12-24）：steer context 按重建模式分流 ===
  // 2026-12-24 新语义：session 后续回合重建只重放 skills（按引用重展开，取当前
  // SKILL.md 内容）；files / images / folders / sessions 仍一次性。resume（断点
  // 续跑同回合）维持全量重放快照 context。

  it('17. 同一 seed 两模式对照：session 重建 steer 重放 skills、不重放 files；resume（rebuildTurn）同回合全量重放', async () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      const ctx = {
        skills: [{ slug: 's', name: '技能名', body: '旧快照正文' }],
        files: [{ path: 'a.ts', content: '文件内容X' }],
        images: [],
        droppedImages: [],
      };
      insertOwnerMessage(SESSION_ID, '继续重构');
      startStream('ss-ctx-r2');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ctx-r2', delta: '分析中' });
      __flushEventBufferForTest();
      __routeChunkToBufferForTest({
        type: 'steer',
        streamSessionId: 'ss-ctx-r2',
        body: '补充说明 Z',
        context: ctx,
        respond: true,
      });
      __flushEventBufferForTest();
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ctx-r2', delta: '收到' });
      __flushEventBufferForTest();

      // session 模式（后续回合重建，rebuildSessionContext）：skills 按引用重展开
      // 取当前 SKILL.md 正文（不是旧快照）；files 不重放
      const sess = rebuildSessionContext(SESSION_ID);
      const sessSupplement = sess.messages.find(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]'),
      );
      expect(sessSupplement).toBeDefined();
      expect(sessSupplement!.content).toContain('<user-context>');
      expect(sessSupplement!.content).toContain('<skill name="技能名">');
      expect(sessSupplement!.content).toContain('技能正文内容');
      expect(sessSupplement!.content).not.toContain('旧快照正文');
      expect(sessSupplement!.content).not.toContain('a.ts');
      expect(sessSupplement!.content.endsWith('补充说明 Z')).toBe(true);
      expect(sess.messages.some((m) => m.content.includes('<file '))).toBe(false);

      // resume 模式（同回合重放，rebuildTurn）：全量重放快照 context（skill 正文 +
      // files）；steer 仍收进 steers[]（此处已 drain，故为空）
      const turn = await rebuildTurn('ss-ctx-r2');
      const turnSupplement = turn.messages.find(
        (m) => m.role === 'user' && m.content.includes('[用户中途补充]'),
      );
      expect(turnSupplement).toBeDefined();
      expect(turnSupplement!.content).toContain('<user-context>');
      expect(turnSupplement!.content).toContain('旧快照正文');
      expect(turnSupplement!.content).toContain('a.ts');
      expect(turnSupplement!.content.endsWith('补充说明 Z')).toBe(true);
      expect(turn.steers).toEqual([]);
    } finally {
      setExpanderDeps({});
    }
  });

  // === A5（spec 2026-10-13 §5.4）：system 行经 sender→role 单点映射入 user 轮 ===

  it('17b. system 行（dispatch followup 追问行生产形态）→ 会话重建为 user 轮且正文原样', async () => {
    // 生产形态照抄 chain-writer.appendFollowupQuestionRow 的 insertMessage 调用：
    // sender='system' + parent_stream_session_id（PM 流 id）+ 自身无 streamSessionId。
    insertOwnerMessage(SESSION_ID, '派发子任务');
    // owner 行必须严格早于流行毫秒（同毫秒会落入族时间窗被 steer 去重剔除，
    // 同场景 1 的 waitMsPast 消竞态手法）
    waitMsPast(Date.now());
    startStream('ss-a5-agent');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-a5-agent', delta: '子任务完成' });
    __flushEventBufferForTest();
    // system 行必须严格晚于族时间窗右端（endTs = 族末事件毫秒，非流行行毫秒——
    // 事件在 start 之后落库，可晚流行行 1ms+；同毫秒会落入族时间窗被 steer
    // 去重剔除——Checks #12 CI 复盘，见 familyEndTsByStreamSessionId 注释）
    waitMsPast(familyEndTsByStreamSessionId('ss-a5-agent'));
    insertMessage({
      sessionId: SESSION_ID,
      sender: 'system',
      eventType: 'm.room.message',
      body: '【dispatch 回执】追问正文原样',
      taskId: 'T-a5',
      parentStreamSessionId: 'ss-pm-base',
    });

    const sess = rebuildSessionContext(SESSION_ID);

    // 修复前（owner-only 判定）：system 行在「parent 非空且非 owner」分支被跳过，
    // 重建序列缺失该 user 轮 → 红；修复后经 mapsToUserRole 映射为 user 轮 → 绿。
    expect(sess.messages).toEqual([
      { role: 'user', content: '派发子任务' },
      { role: 'assistant', content: '子任务完成' },
      { role: 'user', content: '【dispatch 回执】追问正文原样' },
    ]);
  });
});

// === I1 回归锁（终审修复）：resume 主消息 context 重放——与 steer 语义对称 ===
// 缺陷：中断回合重建时 steer 的 context 有展开（expandSteerContext: true），
// 但首条用户消息的 skill/文件 context 永久丢失（findTurnUserBody 只 SELECT body）
// ——同一重建内不对称，模型续跑缺上下文。锁四态：有 context 重放 / 无 context
// 原样（存量 1-17 即是该态的回归锁）/ 空 body+context 重放为块 / 空 body 无
// context 跳过（M3，对齐发送侧 titleSource 回退）+ 损坏 context_json 降级原文。

describe('rebuildTurn 主消息 context 重放（I1 + M3）', async () => {
  // 真实临时 workspace（momo-test-rules：不 mock fs，expander 读真实文件）
  let wsDir: string;

  beforeAll(() => {
    wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-ctx-'));
    fs.writeFileSync(path.join(wsDir, 'notes.md'), '会议纪要内容');
  });

  afterAll(() => {
    setExpanderDeps({});
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  /** 插带 context_json 的 owner 行（字段对齐 sendUserMessage 落库形态） */
  function insertOwnerMessageWithCtx(
    body: string,
    contextJson: string | null,
    workspaceId = 'ws-x',
  ): void {
    insertMessage({
      sessionId: SESSION_ID,
      sender: 'owner',
      eventType: 'm.room.message',
      body,
      contextJson,
      workspaceId,
    });
  }

  it('18. 首条 user 消息带 context → resume 重建重放 <user-context>（块在前正文在后）', async () => {
    setExpanderDeps({ skillRoots: [], workspaceDir: () => wsDir });
    try {
      insertOwnerMessageWithCtx(
        '检查纪要',
        JSON.stringify({ skills: [], files: [{ path: 'notes.md' }] }),
      );
      startStream('ss-userctx-1');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userctx-1', delta: '分析中' });
      __flushEventBufferForTest();

      const turn = await rebuildTurn('ss-userctx-1');

      // 修复前：findTurnUserBody 只取 body → 首条 user 仅 '检查纪要'，无展开块 → 红
      expect(turn.messages[0]!.role).toBe('user');
      expect(turn.messages[0]!.content).toContain('<user-context>');
      expect(turn.messages[0]!.content).toContain('会议纪要内容');
      expect(turn.messages[0]!.content.endsWith('检查纪要')).toBe(true);
      expect(turn.degenerate).toBe(false);
    } finally {
      setExpanderDeps({});
    }
  });

  it('19. M3：空 body 且无 context → 跳过该条 user 消息（不产空 user 前导）', async () => {
    insertOwnerMessage(SESSION_ID, ''); // 空 body、context_json=NULL
    startStream('ss-emptybody');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-emptybody', delta: '已经在分析' });
    __flushEventBufferForTest();

    const turn = await rebuildTurn('ss-emptybody');

    // 修复前：userBody='' !== null 照样 append → 首条是空 user 消息 → 红
    expect(turn.messages[0]).toEqual({ role: 'assistant', content: '已经在分析' });
    expect(turn.messages.some((m) => m.role === 'user')).toBe(false);
    expect(turn.degenerate).toBe(false);
  });

  it('20. 空 body + context → 首条 user 消息即 <user-context> 块（纯上下文回合）', async () => {
    setExpanderDeps({ skillRoots: [], workspaceDir: () => wsDir });
    try {
      insertOwnerMessageWithCtx('', JSON.stringify({ skills: [], files: [{ path: 'notes.md' }] }));
      startStream('ss-userctx-2');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userctx-2', delta: '工作中' });
      __flushEventBufferForTest();

      const turn = await rebuildTurn('ss-userctx-2');

      expect(turn.messages[0]!.role).toBe('user');
      expect(turn.messages[0]!.content).toContain('<user-context>');
      expect(turn.messages[0]!.content).toContain('会议纪要内容');
    } finally {
      setExpanderDeps({});
    }
  });

  it('21. context_json 损坏 / 形状非法 → 防御降级为原文（不抛错、不吞正文）', async () => {
    insertOwnerMessageWithCtx('正常正文', '{"skills": [ broken');
    startStream('ss-userctx-bad1');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userctx-bad1', delta: 'A' });
    __flushEventBufferForTest();
    const t1 = await rebuildTurn('ss-userctx-bad1');
    expect(t1.messages[0]).toEqual({ role: 'user', content: '正常正文' });

    // 形状非法（skills 非数组）：JSON 合法但不过形状校验 → 同款降级
    insertOwnerMessageWithCtx('形状坏', JSON.stringify({ skills: 'nope', files: [] }));
    startStream('ss-userctx-bad2');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userctx-bad2', delta: 'B' });
    __flushEventBufferForTest();
    const t2 = await rebuildTurn('ss-userctx-bad2');
    expect(t2.messages[0]).toEqual({ role: 'user', content: '形状坏' });
  });

  // === 多模态（Task 9 D2，spec §9 断点续跑）：resume 重放保留 context_json.images ===
  // rebuildTurn 读图附到重建段首条 user 消息（vision 门控在 runtime 子进程侧，
  // 此处只锁「载荷保留」）。旧载荷（无 images 字段 / images 形状非法）不变。
  it('22. 首条 user 消息 context_json.images → resume 重建段携带 base64（断点消息 = 当前轮）', async () => {
    const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-img-'));
    try {
      fs.writeFileSync(path.join(imgDir, 'shot.png'), Buffer.from([7]));
      setExpanderDeps({ skillRoots: [], workspaceDir: () => imgDir });
      insertOwnerMessageWithCtx(
        '看图说话',
        JSON.stringify({ skills: [], files: [], images: [{ path: 'shot.png', w: 640, h: 480 }] }),
      );
      startStream('ss-userimg-1');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userimg-1', delta: '分析中' });
      __flushEventBufferForTest();

      const turn = await rebuildTurn('ss-userimg-1');

      expect(turn.messages[0]!.role).toBe('user');
      expect(turn.messages[0]!.images).toHaveLength(1);
      expect(turn.messages[0]!.images![0]).toMatchObject({
        mime: 'image/png',
        w: 640,
        h: 480,
        path: 'shot.png',
      });
      expect(turn.messages[0]!.images![0]!.base64).toBe(Buffer.from([7]).toString('base64'));
      // 正文保持 renderTurnBody 形态（无 images 时正文不受染）
      expect(turn.messages[0]!.content).toBe('看图说话');
    } finally {
      setExpanderDeps({});
      fs.rmSync(imgDir, { recursive: true, force: true });
    }
  });

  it('23. 旧载荷兼容：无 images 字段 / images 元素畸形 → 首条 user 无 images（逐字节不变）', async () => {
    insertOwnerMessageWithCtx('旧消息', JSON.stringify({ skills: [], files: [] }));
    startStream('ss-userimg-old');
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userimg-old', delta: 'ok' });
    __flushEventBufferForTest();
    const t1 = await rebuildTurn('ss-userimg-old');
    expect(t1.messages[0]).toEqual({ role: 'user', content: '旧消息' });

    // images 存在但元素畸形（w 非正数）→ 视为无图（parseContextJson 形状校验，
    // 与 renderer parseMessageContext 同规则）
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-imgbad-'));
    try {
      setExpanderDeps({ skillRoots: [], workspaceDir: () => badDir });
      insertOwnerMessageWithCtx(
        '畸形图',
        JSON.stringify({ skills: [], files: [], images: [{ path: 'x.png', w: 0, h: 10 }] }),
      );
      startStream('ss-userimg-bad');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userimg-bad', delta: 'B' });
      __flushEventBufferForTest();
      const t2 = await rebuildTurn('ss-userimg-bad');
      expect(t2.messages[0]).toEqual({ role: 'user', content: '畸形图' });
    } finally {
      setExpanderDeps({});
      fs.rmSync(badDir, { recursive: true, force: true });
    }
  });

  // === 文件夹引用与跨会话引用（spec 2026-12-13 §4.4.2，Review Focus #4）：
  //     parseContextJson 保留 folders 与 sessions，畸形字段独立降级不连累 skills/files/images ===
  it('24. 首条 user 消息 context_json 含 folders 与 sessions → resume 重放包含 <folder> 与 <session> 块', async () => {
    const ctxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-folder-'));
    try {
      fs.mkdirSync(path.join(ctxDir, 'backend/erp-order'), { recursive: true });
      fs.writeFileSync(
        path.join(ctxDir, 'backend/erp-order/OrderController.java'),
        'class OrderController {}',
      );
      setExpanderDeps({
        skillRoots: [],
        workspaceDir: () => ctxDir,
        sessionMeta: (id) =>
          id === 'sess-ref-1'
            ? {
                workspaceId: 'ws-x',
                title: '订单讨论',
                kind: 'chat',
                lastMessageAt: 1700000000000,
                memberNames: ['开发助手'],
                messageCount: 5,
              }
            : null,
      });

      insertOwnerMessageWithCtx(
        '继续排查订单接口',
        JSON.stringify({
          skills: [],
          files: [],
          folders: [{ path: 'backend/erp-order' }],
          sessions: [{ sessionId: 'sess-ref-1', title: '订单讨论' }],
        }),
      );
      startStream('ss-userfolder-1');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userfolder-1', delta: '正在排查' });
      __flushEventBufferForTest();

      const turn = await rebuildTurn('ss-userfolder-1');

      expect(turn.degenerate).toBe(false);
      expect(turn.messages[0]!.role).toBe('user');
      expect(turn.messages[0]!.content).toContain('<user-context>');
      expect(turn.messages[0]!.content).toContain('<folder path="backend/erp-order" files="1" dirs="0">');
      expect(turn.messages[0]!.content).toContain('- OrderController.java');
      expect(turn.messages[0]!.content).toContain('<session id="sess-ref-1" title="订单讨论">');
      expect(turn.messages[0]!.content).toContain('read_session');
      expect(turn.messages[0]!.content.endsWith('继续排查订单接口')).toBe(true);

      // 空 body 仅含 folders 时同样保留为首条 user 消息（不被 M3 误判为空上下文跳过）
      insertOwnerMessageWithCtx(
        '',
        JSON.stringify({
          skills: [],
          files: [],
          folders: [{ path: 'backend/erp-order' }],
        }),
      );
      startStream('ss-userfolder-only');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-userfolder-only', delta: '收到目录' });
      __flushEventBufferForTest();

      const folderOnly = await rebuildTurn('ss-userfolder-only');
      expect(folderOnly.messages[0]!.role).toBe('user');
      expect(folderOnly.messages[0]!.content).toContain('<folder path="backend/erp-order"');
    } finally {
      setExpanderDeps({});
      fs.rmSync(ctxDir, { recursive: true, force: true });
    }
  });

  it('25. 损坏的 folders / sessions 被安全忽略，不连累合法 skills / files / images；历史无 folders 字段照常重放', async () => {
    const ctxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-folderbad-'));
    const skillRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-skill-'));
    try {
      fs.writeFileSync(path.join(ctxDir, 'notes.md'), '会议纪要内容');
      fs.writeFileSync(path.join(ctxDir, 'shot.png'), Buffer.from([9]));
      fs.mkdirSync(path.join(ctxDir, 'backend/erp-order'), { recursive: true });
      fs.writeFileSync(path.join(ctxDir, 'backend/erp-order/index.ts'), 'export {};');
      fs.mkdirSync(path.join(skillRoot, 'my-skill'), { recursive: true });
      fs.writeFileSync(path.join(skillRoot, 'my-skill/SKILL.md'), '---\nname: 审查规范\n---\n按清单逐项检查');

      setExpanderDeps({
        skillRoots: [skillRoot],
        workspaceDir: () => ctxDir,
        sessionMeta: (id) =>
          id === 'sess-ref-1'
            ? {
                workspaceId: 'ws-x',
                title: '订单讨论',
                kind: 'chat',
                lastMessageAt: 1700000000000,
                memberNames: ['开发助手'],
                messageCount: 3,
              }
            : null,
      });

      // 场景 A：folders 非数组 → 忽略 folders，合法 skills + files 照常重放
      insertOwnerMessageWithCtx(
        '场景A',
        JSON.stringify({
          skills: [{ slug: 'my-skill', name: '审查规范' }],
          files: [{ path: 'notes.md' }],
          folders: 'not-an-array',
        }),
      );
      startStream('ss-folder-bad-nonarr');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-folder-bad-nonarr', delta: 'A' });
      __flushEventBufferForTest();

      const tA = await rebuildTurn('ss-folder-bad-nonarr');
      expect(tA.messages[0]!.content).toContain('<skill name="审查规范">');
      expect(tA.messages[0]!.content).toContain('按清单逐项检查');
      expect(tA.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tA.messages[0]!.content).toContain('会议纪要内容');
      expect(tA.messages[0]!.content).not.toContain('<folder');

      // 场景 B：folders 元素缺 path 或空白 path → 忽略 folders，合法 files + sessions 照常重放
      insertOwnerMessageWithCtx(
        '场景B',
        JSON.stringify({
          skills: [],
          files: [{ path: 'notes.md' }],
          folders: [{ path: 'backend/erp-order' }, { missingPath: true }],
          sessions: [{ sessionId: 'sess-ref-1', title: '订单讨论' }],
        }),
      );
      startStream('ss-folder-bad-elem');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-folder-bad-elem', delta: 'B' });
      __flushEventBufferForTest();

      const tB = await rebuildTurn('ss-folder-bad-elem');
      expect(tB.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tB.messages[0]!.content).toContain('<session id="sess-ref-1" title="订单讨论">');
      expect(tB.messages[0]!.content).not.toContain('<folder');

      // 场景 B2：folders 元素 path 仅空白或元素为 null → 同样忽略 folders，保留合法 files
      insertOwnerMessageWithCtx(
        '场景B2',
        JSON.stringify({
          skills: [],
          files: [{ path: 'notes.md' }],
          folders: [{ path: '   ' }],
        }),
      );
      startStream('ss-folder-bad-blank');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-folder-bad-blank', delta: 'B2' });
      __flushEventBufferForTest();

      const tB2 = await rebuildTurn('ss-folder-bad-blank');
      expect(tB2.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tB2.messages[0]!.content).not.toContain('<folder');

      insertOwnerMessageWithCtx(
        '场景B3',
        JSON.stringify({
          skills: [],
          files: [{ path: 'notes.md' }],
          folders: [null],
        }),
      );
      startStream('ss-folder-bad-null');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-folder-bad-null', delta: 'B3' });
      __flushEventBufferForTest();

      const tB3 = await rebuildTurn('ss-folder-bad-null');
      expect(tB3.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tB3.messages[0]!.content).not.toContain('<folder');

      // 场景 C：sessions 损坏（空白 sessionId）→ 忽略 sessions，合法 folders + files + images 照常重放
      insertOwnerMessageWithCtx(
        '场景C',
        JSON.stringify({
          skills: [],
          files: [{ path: 'notes.md' }],
          folders: [{ path: 'backend/erp-order' }],
          images: [{ path: 'shot.png', w: 120, h: 90 }],
          sessions: [{ sessionId: '   ', title: '损坏会话' }],
        }),
      );
      startStream('ss-session-bad-elem');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-session-bad-elem', delta: 'C' });
      __flushEventBufferForTest();

      const tC = await rebuildTurn('ss-session-bad-elem');
      expect(tC.messages[0]!.content).toContain('<folder path="backend/erp-order"');
      expect(tC.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tC.messages[0]!.content).not.toContain('<session');
      expect(tC.messages[0]!.images).toHaveLength(1);
      expect(tC.messages[0]!.images![0]!.path).toBe('shot.png');

      // 场景 D：历史消息无 folders / sessions 字段 → 照常重放
      insertOwnerMessageWithCtx(
        '历史消息',
        JSON.stringify({ skills: [], files: [{ path: 'notes.md' }] }),
      );
      startStream('ss-folder-legacy');
      __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-folder-legacy', delta: 'D' });
      __flushEventBufferForTest();

      const tD = await rebuildTurn('ss-folder-legacy');
      expect(tD.messages[0]!.content).toContain('<file path="notes.md">');
      expect(tD.messages[0]!.content).toContain('会议纪要内容');
      expect(tD.messages[0]!.content).not.toContain('<folder');
      expect(tD.messages[0]!.content).not.toContain('<session');
    } finally {
      setExpanderDeps({});
      fs.rmSync(ctxDir, { recursive: true, force: true });
      fs.rmSync(skillRoot, { recursive: true, force: true });
    }
  });

  // === @技能跨回合重放（spec 2026-12-24 §4.2 / §6 不变量 1–3）：owner 行与 steer 行 ===
  // session 后续回合重建时，owner 行 context_json.skills 按引用重新展开（当前
  // SKILL.md 内容）并渲染回 user 正文；其余引用（files / folders / images /
  // sessions）仍一次性不重放。窗口外 / 压缩游标之前的行在过滤阶段出局、不重放。

  it('26. owner 行 context_json.skills → 会话重建按引用重放（与 live 同形）', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      insertOwnerMessageWithCtx(
        '帮我做 X',
        JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [] }),
      );
      const ctx = rebuildSessionContext(SESSION_ID);
      expect(ctx.messages[0]).toEqual({
        role: 'user',
        content: renderTurnBody('帮我做 X', {
          skills: expandSkillsForHistory([{ slug: 's', name: '技能名' }]),
          files: [],
          images: [],
          droppedImages: [],
        }),
      });
      expect(ctx.messages[0]!.content).toContain('<user-context>');
      expect(ctx.messages[0]!.content).toContain('<skill name="技能名">');
      expect(ctx.messages[0]!.content).toContain('技能正文内容');
      expect(ctx.messages[0]!.content.endsWith('帮我做 X')).toBe(true);
    } finally {
      setExpanderDeps({});
    }
  });

  it('27. owner 行 skills+files → 只重放 skills，files 不重放', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      insertOwnerMessageWithCtx(
        '帮我做 X',
        JSON.stringify({
          skills: [{ slug: 's', name: '技能名' }],
          files: [{ path: 'a.ts' }],
        }),
      );
      const ctx = rebuildSessionContext(SESSION_ID);
      const content = ctx.messages[0]!.content;
      expect(content).toContain('<skill name="技能名">');
      expect(content).toContain('技能正文内容');
      expect(content).not.toContain('a.ts');
      expect(content).not.toContain('<file');
    } finally {
      setExpanderDeps({});
    }
  });

  it('28. owner 行仅 files（skills 为空）→ 逐字不变（不变量 1）', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      insertOwnerMessageWithCtx(
        '帮我做 X',
        JSON.stringify({ skills: [], files: [{ path: 'a.ts' }] }),
      );
      const ctx = rebuildSessionContext(SESSION_ID);
      expect(ctx.messages[0]).toEqual({ role: 'user', content: '帮我做 X' });
    } finally {
      setExpanderDeps({});
    }
  });

  it('29. owner 行引用的技能缺失 → 重放保留 [skill 已不可用] 占位（不变量 5）', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      insertOwnerMessageWithCtx(
        '帮我做 X',
        JSON.stringify({ skills: [{ slug: 'ghost', name: '幽灵' }], files: [] }),
      );
      const ctx = rebuildSessionContext(SESSION_ID);
      expect(ctx.messages[0]!.content).toContain('<user-context>');
      expect(ctx.messages[0]!.content).toContain('[skill 已不可用]');
    } finally {
      setExpanderDeps({});
    }
  });

  it('30. 同一技能两行 owner 行 → 逐行重放、内容一致', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      const ctxJson = JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [] });
      insertOwnerMessageWithCtx('第一行', ctxJson);
      insertOwnerMessageWithCtx('第二行', ctxJson);
      const ctx = rebuildSessionContext(SESSION_ID);
      const users = ctx.messages.filter((m) => m.role === 'user');
      expect(users).toHaveLength(2);
      expect(users[0]!.content).toContain('技能正文内容');
      expect(users[1]!.content).toContain('技能正文内容');
      expect(users[0]!.content.endsWith('第一行')).toBe(true);
      expect(users[1]!.content.endsWith('第二行')).toBe(true);
    } finally {
      setExpanderDeps({});
    }
  });

  it('31. 窗口边界：limitTurns=1 → 窗口外更早的 @技能行整行出局、不重放（不变量 3）', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      const ctxJson = JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [] });
      insertOwnerMessageWithCtx('第一行', ctxJson);
      insertOwnerMessageWithCtx('第二行', ctxJson);
      const ctx = rebuildSessionContext(SESSION_ID, { limitTurns: 1 });
      expect(ctx.messages).toHaveLength(1);
      expect(ctx.messages[0]!.content).toContain('技能正文内容');
      expect(ctx.messages[0]!.content.endsWith('第二行')).toBe(true);
      expect(ctx.messages[0]!.content).not.toContain('第一行');
    } finally {
      setExpanderDeps({});
    }
  });

  it('32. 压缩游标：游标之前的 @技能行不重放，游标之后的照常重放；摘要头在场（不变量 3）', () => {
    const skillsRoot = seedSkillFixture();
    setExpanderDeps({ skillRoots: [skillsRoot] });
    try {
      // session_compactions 有 FK → sessions（照其它会话重建用例的前置 seed）
      getDb()
        .prepare(
          `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
           VALUES ('ws-skill-replay', 'WS', '', '/tmp', 0, '@owner:s', 'x')`,
        )
        .run();
      getDb()
        .prepare(
          `INSERT INTO sessions (id, workspace_id, title, kind, created_at, updated_at)
           VALUES (?, 'ws-skill-replay', 't', 'chat', 1000, 1000)`,
        )
        .run(SESSION_ID);
      const ctxJson = JSON.stringify({ skills: [{ slug: 's', name: '技能名' }], files: [] });
      insertOwnerMessageWithCtx('第一行', ctxJson);
      insertOwnerMessageWithCtx('第二行', ctxJson);
      // 钉确定性时刻：第一行在游标前（1000），第二行在游标后（3000）
      getDb()
        .prepare(
          `UPDATE messages SET created_at = CASE body WHEN '第一行' THEN 1000 ELSE 3000 END
           WHERE session_id = ? AND sender = 'owner'`,
        )
        .run(SESSION_ID);
      getDb()
        .prepare(
          `INSERT INTO session_compactions (session_id, summary, covered_until, updated_at)
           VALUES (?, '旧摘要', 2000, 2000)`,
        )
        .run(SESSION_ID);

      const ctx = rebuildSessionContext(SESSION_ID);
      expect(ctx.messages[0]!.content).toContain('[此前对话压缩摘要]');
      expect(ctx.messages[0]!.content).toContain('旧摘要');
      // 第一行在游标前整行出局 → 它的技能正文不得出现（仅第二行重放一次）
      expect(ctx.messages.some((m) => m.content.includes('第一行'))).toBe(false);
      const replays = ctx.messages.filter((m) => m.content.includes('技能正文内容'));
      expect(replays).toHaveLength(1);
      expect(replays[0]!.content.endsWith('第二行')).toBe(true);
    } finally {
      setExpanderDeps({});
    }
  });

  it('33. steer 带 context 但仅 files（skills 为空）→ 会话重建仍原文（不重放 files）', () => {
    insertOwnerMessage(SESSION_ID, '继续');
    startStream('ss-ctx-files-only');
    __routeChunkToBufferForTest({
      type: 'text',
      streamSessionId: 'ss-ctx-files-only',
      delta: '分析中',
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'steer',
      streamSessionId: 'ss-ctx-files-only',
      body: '补充',
      context: {
        skills: [],
        files: [{ path: 'a.ts', content: 'x' }],
        images: [],
        droppedImages: [],
      },
      respond: true,
    });
    __flushEventBufferForTest();
    __routeChunkToBufferForTest({
      type: 'text',
      streamSessionId: 'ss-ctx-files-only',
      delta: '收到',
    });
    __flushEventBufferForTest();

    const ctx = rebuildSessionContext(SESSION_ID);
    const supplement = ctx.messages.find(
      (m) => m.role === 'user' && m.content.includes('[用户中途补充]'),
    );
    expect(supplement).toBeDefined();
    expect(supplement!.content).toBe('[用户中途补充] 补充');
  });
});

// ══ D18 回归锁（spec 2026-11-26-autonomous-leader-continuous-reply §6.3/§9 先复现再修清单）══
// 今天的回执行带独立流 id，rebuildSessionContext 把它当「无输出流族」整族丢弃——
// 回执永不进入主 agent 后续回合的历史（11-24 设计的「进队长下一回合的历史」实际
// 未成立）。修复在写侧（persistChainReceipt 落行不再带流 id），读侧「带流 id 的
// 系统行不当用户轮」规则不变；本用例锁定回执行行形状确实作为用户轮重建在场。

describe('回执行进入会话重建上下文（D18）', () => {
  /**
   * 回执行行形状夹具——照抄 persistChainReceipt 落库形态（D18 修复后）：
   * sender='system' + taskId + context_json 结构化标记，**不带 streamSessionId**
   * （修复前带独立流 id，被本重建器当「无输出流族」整族丢弃——先红后绿的
   * 回归锁：红版夹具带 randomUUID() 流 id 时本用例失败，见任务报告）。
   */
  function insertReceiptRow(sessionId: string, taskId: string, body: string): void {
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body,
      taskId,
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId, round: 1, status: 'completed' }),
    });
  }

  it('回执行作为用户轮进入后续回合的重建上下文', () => {
    insertReceiptRow(
      'sess-r',
      't-9',
      '【dispatch 回执自动送达】任务链 t-9（第 1 轮）已完成。--- 回执正文 ---\n结果 A\n--- 回执结束 ---',
    );
    const ctx = rebuildSessionContext('sess-r', { limitTurns: 20, excludeTrailingOwnerRow: false });
    expect(ctx.messages).toContainEqual({
      role: 'user',
      content: expect.stringContaining('结果 A'),
    });
  });
});

// ══ 回执行去重规则改定（spec 2026-11-26 §6.3 去重口径 / §6.8 忙时注入；
// 修订 AL-R40 + 13-D1c 修复环 Important 2）══
// 旧行为：时间窗内的 owner 行一律跳过（既有 steer 行去重）——回执行落库时刻
// 落在回合窗内时被整条跳过，而忙时注入只发生在「主 agent 在忙」的回合；空闲期
// 落行的回执行若被后续回合的族窗口盖住也会丢。现行规则（turn-reconstructor.ts
// owner 行算键处）：回执行（带回执结构化标记的用户行）——会话里存在同键
// （taskId + 轮次 + 状态，receiptIdentity 三元组）的回执注入事件就跳过（忙时
// 注入已呈现一次），**不限时间窗**（撞车叫起下回执行先落库、注入落在之后的
// 回合，窗外不命中会让它在后续上下文里出现两次）；经叫起送达的回执没有注入
// 事件，仍从回执行呈现（D18 回执行不丢）。

describe('回执行去重：存在同键（taskId + 轮次 + 状态）注入事件即跳过——不限时间窗', () => {
  /** 本 describe 用独立会话（不与九场景矩阵的 SESSION_ID 互相污染） */
  const SESS_D = 'sess-d';

  /** 参数化 startStream（独立会话 + 独立流 id） */
  function startStreamOn(sessionId: string, ssi: string): void {
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: ssi,
      sessionId,
      senderAgentId: AGENT_SENDER,
    });
  }

  /** 把某行的 created_at 钉到指定毫秒（确定性时间窗，替代自旋等钟） */
  function pinRowCreatedAt(sessionId: string, where: string, ts: number): void {
    getDb()
      .prepare(`UPDATE messages SET created_at = ? WHERE session_id = ? AND ${where}`)
      .run(ts, sessionId);
  }

  /**
   * seed 一族：owner 行 + agent 流族（单条 text 正文）——返回族时间窗
   * [startTs, endTs]。owner 行钉到窗前（防同毫秒边界反跳污染断言）。
   */
  function seedFamily(
    sessionId: string,
    ssi: string,
    text: string,
  ): { startTs: number; endTs: number } {
    insertOwnerMessage(sessionId, '发起任务');
    startStreamOn(sessionId, ssi);
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: ssi, delta: text });
    __flushEventBufferForTest();
    const base = getMessageByStreamSessionId(ssi)!;
    const endRow = getDb()
      .prepare('SELECT MAX(created_at) AS m FROM message_events WHERE message_id = ?')
      .get(base.id) as { m: number | null };
    const startTs = base.createdAt;
    const endTs = Math.max(endRow.m ?? startTs, startTs);
    pinRowCreatedAt(sessionId, "sender = 'owner'", startTs - 10);
    return { startTs, endTs };
  }

  /** 回执行行（D18 修复后形态：system + 结构化标记 + 无流 id），created_at 钉到 ts。
   *  status 缺省 completed（L41：同链同轮异状态的用例传别的状态） */
  function insertReceiptRowAt(
    sessionId: string,
    taskId: string,
    round: number,
    body: string,
    ts: number,
    status: ReceiptStatus = 'completed',
  ): void {
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body,
      taskId,
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId, round, status }),
    });
    pinRowCreatedAt(sessionId, `task_id = '${taskId}' AND sender = 'system'`, ts);
  }

  /** 族内 steer 注入事件（receipt 载荷——落库形状见 stream-relay steer 分支） */
  function appendSteerEvent(
    ssi: string,
    payload: { body: string; receipt: { taskId: string; round: number; status: string } },
  ): void {
    insertRawEvent(streamMessageId(ssi), 'steer', JSON.stringify(payload));
  }

  function rebuild(sessId: string): ReturnType<typeof rebuildSessionContext> {
    return rebuildSessionContext(sessId, { limitTurns: 20, excludeTrailingOwnerRow: false });
  }

  it('窗内落行的回执行：存在同键注入事件即去重（判定不限窗——本例恰在窗内），否则保留', () => {
    const family = seedFamily(SESS_D, 'ss-d-1', '正文');
    const rowTs = family.startTs; // 窗内（>= startTs 且 <= endTs，边界为闭区间）
    insertReceiptRowAt(
      SESS_D,
      't-5',
      1,
      '【dispatch 回执自动送达】任务链 t-5（第 1 轮）已完成。--- 回执正文 ---\n回执全文\n--- 回执结束 ---',
      rowTs,
    );
    // 无同键注入事件：回执行保留用户轮形态（经叫起送达的回执没有注入事件，
    // 落库行是唯一呈现形态——D18）
    expect(
      rebuild(SESS_D).messages.some((m) => m.role === 'user' && m.content.includes('t-5')),
    ).toBe(true);

    // 同键注入事件进入族内：回执行去重（注入侧已呈现一次），注入行按状态贴标签
    appendSteerEvent('ss-d-1', {
      body: '回执全文',
      receipt: { taskId: 't-5', round: 1, status: 'completed' },
    });
    const ctx = rebuild(SESS_D);
    expect(
      ctx.messages.filter(
        (m) => m.role === 'user' && (m.content.includes('t-5') || m.content.includes('回执全文')),
      ),
    ).toHaveLength(1);
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] 回执全文' });
  });

  // ── L1（Task 13）：注入行标签逐格锁（§6.8 标签分流） ──
  // 既有用例只锁了 completed（→ 已返回）与无 receipt（→ 中途补充）两格；
  // needs_input / cancelled（以及 failed）的标签此前无锁——标签分流改坏
  // （needs_input 误归「已返回」/ 终态格漏字）本表即红。

  it.each([
    ['completed', '[子 agent 已返回] '],
    ['failed', '[子 agent 已返回] '],
    ['needs_input', '[子 agent 请求裁决] '],
    ['cancelled', '[子 agent 已返回] '],
  ] as const)('注入行标签逐格：%s 回执 → 标签「%s」', (status, label) => {
    const ssi = `ss-l1-${status}`;
    seedFamily(SESS_D, ssi, '正文');
    appendSteerEvent(ssi, {
      body: `回执-${status}`,
      receipt: { taskId: `t-l1-${status}`, round: 1, status },
    });
    expect(rebuild(SESS_D).messages).toContainEqual({
      role: 'user',
      content: `${label}回执-${status}`,
    });
  });

  // ── L2（Task 13）：同键去重的反例格——键 = receiptIdentity 三元组
  // （taskId + 轮次 + 状态）；本组两例各自只动一维（taskId / 轮次，状态
  // 相同），任一不同都不算同键，回执行不得被吞 ──

  it('去重键反例①：异 taskId 的注入事件不吞回执行（两行都在）', () => {
    const family = seedFamily(SESS_D, 'ss-l2-a', '正文');
    // 回执行 t-l2a（第 1 轮）落行窗内；族内注入事件是另一条链 t-l2b 的回执
    insertReceiptRowAt(SESS_D, 't-l2a', 1, '回执正文 甲', family.startTs);
    appendSteerEvent('ss-l2-a', {
      body: '注入正文 乙',
      receipt: { taskId: 't-l2b', round: 1, status: 'completed' },
    });
    const ctx = rebuild(SESS_D);
    // 去重键含 taskId：异链注入（taskId 不同、轮次与状态相同）不算同键——回执行保留
    expect(ctx.messages).toContainEqual({
      role: 'user',
      content: expect.stringContaining('回执正文 甲'),
    });
    // 注入行本身也按标签呈现（不被「保留的回执行」顶掉）
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] 注入正文 乙' });
  });

  it('去重键反例②：同 taskId 异轮次的注入事件不吞回执行（两行都在）', () => {
    const family = seedFamily(SESS_D, 'ss-l2-c', '正文');
    // 回执行 t-l2c 第 1 轮落行窗内；族内注入事件是同链第 2 轮的回执
    insertReceiptRowAt(SESS_D, 't-l2c', 1, '回执正文 第一轮', family.startTs);
    appendSteerEvent('ss-l2-c', {
      body: '注入正文 第二轮',
      receipt: { taskId: 't-l2c', round: 2, status: 'completed' },
    });
    const ctx = rebuild(SESS_D);
    // 去重键含轮次：taskId 与状态相同、轮次不同（1 ≠ 2）不算同键——第 1 轮回执行保留
    expect(ctx.messages).toContainEqual({
      role: 'user',
      content: expect.stringContaining('回执正文 第一轮'),
    });
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] 注入正文 第二轮' });
  });

  // ── L32（Task 13）：同键去重的正例格——读侧（owner 行算键处）与
  // 收集侧（rebuildStreamMessages 收集 receiptSteerKeys）键须同构。上面的
  // 反例只覆盖收集侧；读侧单独丢轮次（键的轮次维定格成 1）时「第 2 轮
  // 回执行 + 同链同轮第 2 轮注入」不去重、回执双份呈现，且既有用例全绿
  // ——本正例把该变异变成红线 ──

  it('去重正例：同链同轮（第 2 轮）回执行 + 同键第 2 轮注入事件 → 去重只剩注入行', () => {
    const family = seedFamily(SESS_D, 'ss-l32', '正文');
    // 第 2 轮回执行落行窗内；族内注入事件是同链同轮（第 2 轮）的回执——
    // 同键 receiptIdentity(t-l32, 2, completed)，忙时注入已呈现一次，落库行必须被读侧去重吞掉
    insertReceiptRowAt(SESS_D, 't-l32', 2, '回执正文 第二轮', family.startTs);
    // F45（Task 13）前置自证（同文件旧用例的两步写法）：注入事件缺席时第 2
    // 轮回执行照常呈现恰一次——否则「解析器拒绝 round > 1 → 注入事件与去重
    // 键双双缺席 → 回执行被既有 steer 行去重整条吞掉，只剩注入行」与「去重
    // 只剩注入行」殊途同归，本文件全绿
    expect(
      rebuild(SESS_D).messages.filter((m) => m.role === 'user' && m.content.includes('第二轮')),
    ).toHaveLength(1);
    appendSteerEvent('ss-l32', {
      body: '注入正文 第二轮',
      receipt: { taskId: 't-l32', round: 2, status: 'completed' },
    });
    const ctx = rebuild(SESS_D);
    // 恰一次呈现：只剩注入行（读侧丢轮次的变异下，回执行键的轮次维定格成 1，
    // 与注入事件键的轮次 2 不匹配 → 落库行复活成双份，本断言红）
    expect(
      ctx.messages.filter((m) => m.role === 'user' && m.content.includes('第二轮')),
    ).toHaveLength(1);
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 已返回] 注入正文 第二轮' });
  });

  // ── L41（13-D1c 复审 Minor N1）：去重键含状态（receiptIdentity 三元组的
  // 状态维）。同链同轮先 needs_input（被注入）后 cancelled（只落行、未被注入）
  // 是两条回执——两类回执行都落行（生产里 needs_input 的回执行恒落行，
  // settle 落行与注入呈现是两条独立面），事件顺序按生产（行先落、注入事件
  // 后到）。needs_input 行是「单侧键退化」的判别点：收集侧 / 读侧任一侧把
  // status 定格 completed 都会让它躲过同键注入的吞并而复活（needs_input 行
  // 断言红）；两侧同时退回二元时 cancelled 行被注入键命中吞掉（cancelled
  // 行断言红）——三个变异各有独立红线。

  it('去重键含状态：同链同轮 needs_input 注入 + cancelled 只落行 → 两行各呈现恰一次', () => {
    const family = seedFamily(SESS_D, 'ss-l41', '正文');
    // 两类回执行落行（同链同轮；cancelled 未被注入、needs_input 的呈现由
    // 注入承担）——顺序按生产：settle 落行在前、注入事件在后
    insertReceiptRowAt(SESS_D, 't-l41', 1, '回执正文 已取消', family.startTs, 'cancelled');
    insertReceiptRowAt(SESS_D, 't-l41', 1, '回执正文 需裁决', family.startTs, 'needs_input');
    // 前置自证（同文件两步写法）：注入事件缺席时 cancelled 回执行照常呈现
    // 恰一次——否则「解析器拒收 → 键双双缺席 → 行被既有 steer 行去重吞掉」
    // 与「去重」殊途同归，本文件全绿
    expect(
      rebuild(SESS_D).messages.filter((m) => m.role === 'user' && m.content.includes('已取消')),
    ).toHaveLength(1);
    // 同链同轮 needs_input 的注入事件进入族内
    appendSteerEvent('ss-l41', {
      body: '注入正文 裁决',
      receipt: { taskId: 't-l41', round: 1, status: 'needs_input' },
    });
    const ctx = rebuild(SESS_D);
    // needs_input 注入行恰一次（裁决标签呈现）
    expect(ctx.messages).toContainEqual({ role: 'user', content: '[子 agent 请求裁决] 注入正文 裁决' });
    // needs_input 回执行被同键（三元组）注入吞掉——不再以回执行形态出现；
    // 只退收集侧 / 只退读侧（status 定格 completed）的变异下该行复活，本断言红
    expect(
      ctx.messages.filter((m) => m.role === 'user' && m.content.includes('回执正文 需裁决')),
    ).toHaveLength(0);
    // cancelled 回执行不被 needs_input 的注入误跳（键含状态）——之后回合的
    // 上下文里仍恰一次；两侧同时退回二元时该行被注入键命中吞掉，本断言红
    expect(
      ctx.messages.filter((m) => m.role === 'user' && m.content.includes('已取消')),
    ).toHaveLength(1);
  });
});

// ══ 人工答复行进历史（终审 N2 修复波）══
// 既有骨架判定 `mapsToUser && !row.streamSessionId` 才把一行当 user 单位——而
// 答复行（human-answer-inject.ts 落库形状）是 sender='system' + eventType=
// 'human_answer' + **带流 id**，被当「无输出流族」整行丢弃：答复回合看不到它
// 前面的回执行（被 excludeTrailingOwnerRow 当「当前轮输入」剔掉的正是答复行
// 修后归位——它就是当前轮输入），之后任何回合也看不到答复文本。修法（一行）：
// `mapsToUser && (!row.streamSessionId || row.eventType === 'human_answer')`。
// 修后行为：新回合路径上答复行是时序最后的 owner 单位（被
// excludeTrailingOwnerRow 剔除），它前面的回执行留下；后续回合答复行作为
// 用户轮呈现一次；忙时注入路径上答复行落在流族窗内、被既有规则当 steer 行
// 跳过，由 steer 事件呈现一次。
// 三例的修前表现：前两例修前红（修法生效的证据）；第三例「忙时注入」修前即绿
// ——它是**行为锁**（锁「修法不得破坏窗内的 steer 行去重」），不承担修前红。
//
// 已知残留（终审核实，不构成本修法的回归面，注释留档）：
//   ① 8 秒合批窗口跨越回合收尾时，答复行既在窗内又没有 steer 事件——后续
//      回合里不出现（改前也是如此）；
//   ② 答复行从此占一个「近 2 轮图片重发」窗口位（它的 context_json 无
//      MessageContext / 回执 / 交接标记，展平步按普通 owner 行入窗）。

describe('人工答复行进历史（终审 N2 修复波）', () => {
  const SESS_ANS = 'sess-answer';
  /** 基准毫秒（确定性时序——真实钟远大于该值，族内事件 createdAt 恒在窗内） */
  const BASE = 1_700_000_000_000;

  function pinCreatedAt(sessionId: string, where: string, ts: number): void {
    getDb()
      .prepare(`UPDATE messages SET created_at = ? WHERE session_id = ? AND ${where}`)
      .run(ts, sessionId);
  }

  /**
   * 把某流的族内事件（status_change / text_delta，挂在 agent 流行行上）钉到
   * 指定毫秒。messages 行 pin 不覆盖 message_events.created_at——族窗的
   * endTs 取族内事件时刻，不钉会把窗拉到真实钟（远大于 BASE 域），让答复
   * 行误入窗内走忙时注入路径的窗内去重。
   */
  function pinEventsCreatedAt(ssi: string, ts: number): void {
    getDb()
      .prepare(
        `UPDATE message_events SET created_at = ? WHERE message_id IN
         (SELECT id FROM messages WHERE stream_session_id = ? AND sender LIKE 'agent-%')`,
      )
      .run(ts, ssi);
  }

  /** 答复行（human-answer-inject.ts:45-53 落库形状：system + human_answer + 带流 id） */
  function insertAnswerRow(sessionId: string, ssi: string, body: string, ts: number): void {
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'human_answer',
      body,
      streamSessionId: ssi,
    });
    pinCreatedAt(sessionId, `stream_session_id = '${ssi}'`, ts);
  }

  /** 回执行（D18 修复后形态：system + 结构化标记 + 无流 id），钉到 ts */
  function insertReceiptRow(
    sessionId: string,
    taskId: string,
    body: string,
    ts: number,
  ): void {
    insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'm.room.message',
      body,
      taskId,
      contextJson: buildReceiptMeta({ kind: 'receipt', taskId, round: 1, status: 'needs_input' }),
    });
    pinCreatedAt(sessionId, `task_id = '${taskId}' AND sender = 'system'`, ts);
  }

  it('答复回合（excludeTrailingOwnerRow）保留它前面的回执行——裁决材料不再被当「当前轮输入」剔掉', () => {
    const RECEIPT_BODY =
      '【dispatch 回执自动送达】任务链 t-ans（第 1 轮）待你裁决。--- 回执正文 ---\n【需裁决】任务链 t-ans（第 1 轮）：二选一\n--- 裁决问题 ---\n用 A 还是 B？\n--- 结束 ---';
    const ANSWER_BODY = '【人工答复】「子 agent 请求裁决：二选一」\n已选：opt-b';
    const answerSsi = 'ss-answer-row';

    // 行序：owner → 队长流族 → 回执行（裁决材料）→ 答复行（带流 id）→ 答复回合流族
    insertOwnerMessage(SESS_ANS, '帮我做 P3');
    pinCreatedAt(SESS_ANS, "sender = 'owner'", BASE);
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-ans-pm',
      sessionId: SESS_ANS,
      senderAgentId: AGENT_SENDER,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ans-pm', delta: '已派出，等结果' });
    __flushEventBufferForTest();
    pinCreatedAt(SESS_ANS, "stream_session_id = 'ss-ans-pm'", BASE + 10);
    pinEventsCreatedAt('ss-ans-pm', BASE + 15);
    insertReceiptRow(SESS_ANS, 't-ans', RECEIPT_BODY, BASE + 20);
    insertAnswerRow(SESS_ANS, answerSsi, ANSWER_BODY, BASE + 30);
    // 答复回合流族：回落新回合路径 start chunk 与答复行共享流 id（第二行）
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: answerSsi,
      sessionId: SESS_ANS,
      senderAgentId: AGENT_SENDER,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: answerSsi, delta: '好的，按 B 下达' });
    __flushEventBufferForTest();
    pinCreatedAt(SESS_ANS, `stream_session_id = '${answerSsi}' AND sender LIKE 'agent-%'`, BASE + 40);
    pinEventsCreatedAt(answerSsi, BASE + 45);

    // 答复回合（新回合路径）：答复行是当前轮输入（turnMessages 已含）被剔；
    // 它前面的回执行（裁决材料）留在上下文——修前答复行不认账（整行被当
    // 流族丢弃），时序最后的 owner 单位是回执行、被当「当前轮输入」剔掉，
    // 裁决材料在答复回合里丢失
    const answerTurn = rebuildSessionContext(SESS_ANS, { excludeTrailingOwnerRow: true });
    const answerText = answerTurn.messages.map((m) => m.content).join('\n<<<>>>\n');
    expect(answerText).not.toContain(ANSWER_BODY);
    expect(answerText).toContain('裁决问题');
  });

  it('后续回合：答复文本作为用户轮恰一次（修前答复行被当流族整行丢弃）', () => {
    const RECEIPT_BODY =
      '【dispatch 回执自动送达】任务链 t-ans2（第 1 轮）待你裁决。--- 回执正文 ---\n【需裁决】任务链 t-ans2（第 1 轮）：二选一\n--- 裁决问题 ---\n用 A 还是 B？\n--- 结束 ---';
    const ANSWER_BODY = '【人工答复】「子 agent 请求裁决：二选一」\n已选：opt-b';
    const answerSsi = 'ss-answer-row-b';

    insertOwnerMessage(SESS_ANS, '帮我做 P3');
    pinCreatedAt(SESS_ANS, "sender = 'owner'", BASE);
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-ans-pm-b',
      sessionId: SESS_ANS,
      senderAgentId: AGENT_SENDER,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ans-pm-b', delta: '已派出，等结果' });
    __flushEventBufferForTest();
    pinCreatedAt(SESS_ANS, "stream_session_id = 'ss-ans-pm-b'", BASE + 10);
    pinEventsCreatedAt('ss-ans-pm-b', BASE + 15);
    insertReceiptRow(SESS_ANS, 't-ans2', RECEIPT_BODY, BASE + 20);
    insertAnswerRow(SESS_ANS, answerSsi, ANSWER_BODY, BASE + 30);
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: answerSsi,
      sessionId: SESS_ANS,
      senderAgentId: AGENT_SENDER,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: answerSsi, delta: '好的，按 B 下达' });
    __flushEventBufferForTest();
    pinCreatedAt(SESS_ANS, `stream_session_id = '${answerSsi}' AND sender LIKE 'agent-%'`, BASE + 40);
    pinEventsCreatedAt(answerSsi, BASE + 45);

    // 后续任一回合（无选项）：裁决材料仍在（夹具有效对照）+ 答复文本作为
    // user 消息恰一条
    const later = rebuildSessionContext(SESS_ANS);
    const laterText = later.messages.map((m) => m.content).join('\n<<<>>>\n');
    expect(laterText).toContain('裁决问题');
    expect(
      later.messages.filter((m) => m.role === 'user' && m.content === ANSWER_BODY),
    ).toHaveLength(1);
  });

  it('忙时注入：答复行落在流族窗内且有 steer 事件 → 行被跳过，注入呈现恰一次〔行为锁：修前即绿〕', () => {
    const ANSWER_BODY_2 = '【人工答复】「要不要改用方案 B」\n确认改用 B';
    const answerSsi2 = 'ss-answer-row-2';

    // 行序：owner → 队长在跑流族 → 答复行（落库时刻在族窗内——忙时注入路径）
    insertOwnerMessage(SESS_ANS, '发起任务');
    pinCreatedAt(SESS_ANS, "sender = 'owner'", BASE);
    __routeChunkToBufferForTest({
      type: 'start',
      streamSessionId: 'ss-ans-inj',
      sessionId: SESS_ANS,
      senderAgentId: AGENT_SENDER,
    });
    __routeChunkToBufferForTest({ type: 'text', streamSessionId: 'ss-ans-inj', delta: '工作中' });
    __flushEventBufferForTest();
    pinCreatedAt(SESS_ANS, "stream_session_id = 'ss-ans-inj'", BASE + 10);
    // 族末事件钉到 BASE+50：答复行（BASE+20）落在族窗 [BASE+10, BASE+50] 内
    // ——忙时注入路径的窗内去重形态（生产时序：答复先落库、回合还在跑）
    pinEventsCreatedAt('ss-ans-inj', BASE + 50);
    insertAnswerRow(SESS_ANS, answerSsi2, ANSWER_BODY_2, BASE + 20);
    // 忙时注入：steer 事件落在队长流行族内（routeUserChat 注入分流的生产形态
    // ——payload = {body: 答复正文}，无 receipt 标记）
    insertRawEvent(streamMessageId('ss-ans-inj'), 'steer', JSON.stringify({ body: ANSWER_BODY_2 }));

    const ctx = rebuildSessionContext(SESS_ANS);
    // steer 注入恰一次（[用户中途补充] 呈现）
    expect(ctx.messages).toContainEqual({ role: 'user', content: `[用户中途补充] ${ANSWER_BODY_2}` });
    // 答复行不再以独立 user 行复活（窗内规则跳过——防双渲染）
    expect(
      ctx.messages.filter((m) => m.role === 'user' && m.content === ANSWER_BODY_2),
    ).toHaveLength(0);
  });
});
