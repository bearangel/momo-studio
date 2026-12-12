// electron/scripts/perf-seed.mjs
//
// 会话渲染性能测量夹具的种子脚本（spec 2026-12-12 §3.4 / 实施计划 Task 1）。
//
// 用法：node scripts/perf-seed.mjs [--user-data-dir <dir>]
//   缺省隔离目录 = 仓库根 .omo/tmp/perf-fixture（gitignored，不提交）。
//
// 产物：
//   - <dir>/state.db：workspace「性能夹具」+ 会话 A（300 顶层行，含 1 条巨型终态
//     消息 ~2900 事件，>2000 cap 走压缩快照路径）+ 会话 B（20 行小会话）
//   - <dir>/perf-fixture.json：{ workspaceId, sessionA, sessionB, giant }——
//     测量脚本（perf-measure.mjs）读它取 id
//
// 实现要点（与 dist 模块的契约）：
//   - 先设 process.env.AP_USER_DATA_DIR 再动态 import dist 模块——
//     resolveUserDataDir 在调用时读 env，顺序不能反（隔离红线，禁碰 ~/.momo-studio）
//   - workspace 行直接 SQL 插入（不走 workspace/crud 的建库函数——它带 git init
//     副作用）；会话经 createSession 泛化入口（无成员会话照常出现在列表）
//   - insertMessage 内部以 Date.now() 落 created_at——批量插入会撞同毫秒，
//     而翻页 / 归并全部以 created_at 严格比较排序，撞毫秒会破坏时间线：
//     插入后统一 UPDATE 摊开时间戳（每行 +1ms，与
//     tests/im/session-get-messages-cycle-backfill.test.ts 的夹具惯例同款）
//
// ABI 自举：better-sqlite3 只有 Electron ABI（149）这一份，宿主 Node（ABI 137）
// 加载不了原生模块。不在 Electron 进程里时，用 ELECTRON_RUN_AS_NODE=1 经
// Electron 二进制重跑自身（与 scripts/test.mjs 同一条线），用法保持
// `node scripts/perf-seed.mjs` 不变。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { assertSafeUserDataDir, statMtime, REAL_WAL_PATH, REAL_DB_PATH } from './perf-isolation.mjs';

if (!process.versions.electron) {
  const require = createRequire(import.meta.url);
  const electronBin = require('electron'); // electron 包导出二进制路径字符串
  const r = spawnSync(electronBin, [process.argv[1], ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit',
  });
  process.exit(r.status ?? 1);
}

// ---- 参数与目录 ----
const argv = process.argv.slice(2);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const userDir = path.resolve(
  repoRoot,
  argValue('--user-data-dir') ?? path.join('.omo', 'tmp', 'perf-fixture'),
);

// ---- 危险路径守卫（评审 fix-2）：必须在 rmSync 之前 ----
// --user-data-dir 指到 ~/.momo-studio（或其祖先——rmSync 会连真实库一起删；
// 或其后代——种库写进真实目录）即拒绝退出，不触碰任何文件。
assertSafeUserDataDir(userDir);

// ---- 隔离红线：真实库 WAL 修改时间前后各核对一次 ----
const walBefore = statMtime(REAL_WAL_PATH);
const dbBefore = statMtime(REAL_DB_PATH);
const log = (msg) => console.log(`[perf-seed] ${msg}`);

// 隔离核对挂 process exit 钩子（评审 fix-1）：原先只写在流程末尾的成功路径上，
// 中途任何抛错（导入失败 / 自检失败 / SQL 异常）都会跳过核对直接退出——而
// 「跑了一半失败」恰恰是最该查隔离的场景。线性 TLA 脚本不整体重排 try/finally，
// 挂 process.on('exit') 让未捕获异常 / 主动退出 / 正常走完三种路径都过同一道
// 核对（本脚本无子进程，先取 mtime 再退出，归因干净）。walBefore 上面已拍。
process.on('exit', () => {
  const walAfter = statMtime(REAL_WAL_PATH);
  const dbAfter = statMtime(REAL_DB_PATH);
  const untouched = walBefore === walAfter && dbBefore === dbAfter;
  log(`真实库 WAL 修改时间（前/后）：${walBefore} / ${walAfter}${untouched ? ' → 未变 ✓' : ' → ⚠️ 变了！'}`);
  if (!untouched) {
    console.error('[perf-seed] 隔离红线被触碰：~/.momo-studio 修改时间发生变化，请立即排查');
    process.exitCode = 1;
  }
});

// 幂等：先清掉隔离目录再种（残留旧库会叠加数据；顺带清掉测量实例的 chromium
// profile，localStorage 等偏好归零，保证测量确定性）
fs.rmSync(userDir, { recursive: true, force: true });
fs.mkdirSync(userDir, { recursive: true });

// env 必须先于 dist 模块的动态 import（resolveUserDataDir 调用时读取）
process.env.AP_USER_DATA_DIR = userDir;

// dist 是 tsc 产物（CJS）：具名导出经 cjs-module-lexer 识别，兜底走 default
const loadDist = async (rel) => {
  const ns = await import(rel);
  return ns.default ?? ns;
};
const { runMigrations, getDb, closeDb } = await loadDist('../dist/main/storage/db.js');
const { createSession } = await loadDist('../dist/main/im/session-ops.js');
const { insertMessage } = await loadDist('../dist/main/storage/messages/repo.js');
const { insertEventBatch, nextSeqForMessage } = await loadDist(
  '../dist/main/storage/messages/events-repo.js',
);

runMigrations();
const db = getDb();

// ---- workspace 行（直插 SQL——不走 workspace/crud，避开 git init 副作用）----
const workspaceId = randomUUID();
db.prepare(
  `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
   VALUES (?, '性能夹具', '', ?, 0, 'owner', '')`,
).run(workspaceId, path.join(userDir, 'ws'));

// ---- 时间戳摊开（insertMessage 落 Date.now()，批量必撞同毫秒；见文件头注释）----
const tsUpdates = [];
const insertRow = (opts, ts) => {
  const row = insertMessage(opts);
  tsUpdates.push({ id: row.id, ts });
  return row;
};

// ---- 文案生成（长度按 brief 钉死：thinking ~120 字 / text ~200 字 / result ~200 字）----
const THINK_BASE =
  '正在分析当前模块的输入输出与依赖关系，核对上一轮工具结果的一致性，并规划下一步需要读取的文件范围与验证方式，避免遗漏关键路径。';
const thinkingText = (i) => {
  const prefix = `思考段 #${i + 1}：`;
  return prefix + THINK_BASE.repeat(3).slice(0, 120 - prefix.length);
};
const TEXT_BASE =
  '本段正文汇报阶段性进展。**已完成**：\n- 模块 A 的接口对齐与冒烟验证\n- 用例补齐，回归全绿\n\n**进行中**：\n- 集成联调与边界补测\n\n**风险**：外部依赖版本约束待确认，已列入跟踪清单，后续按计划推进并同步。';
const textDeltaText = (i) => {
  const prefix = `第 ${i + 1} 段正文。`;
  return prefix + TEXT_BASE.repeat(2).slice(0, 200 - prefix.length);
};
const RESULT_BASE =
  '命令执行完成，退出码 0。输出摘要：构建产物 12 个文件，无错误无警告；类型检查通过；测试 48 项全绿，耗时 1.8s。下一步将继续核对覆盖率与产物体积。';
const toolResultText = (i) =>
  `#${i + 1} ` + RESULT_BASE.repeat(2).slice(0, 200 - String(i + 1).length - 3);
const ownerBody = (i) =>
  `第 ${i + 1} 条用户消息：请继续推进标书第 ${Math.floor(i / 10) + 1} 章的内容，注意术语与前面章节保持一致，` +
  '引用的参数表要核对最新版本。完成后给出变更摘要，便于评审。'.repeat(2).slice(0, 260);
const agentBody = (i) =>
  `已按第 ${i + 1} 条要求推进：读取相关章节、比对参数表并更新草稿，` +
  '变更集中在术语统一与引用修订，详见下方执行记录。'.repeat(2).slice(0, 220);
const giantBody =
  '巨型回复（终态）：本条回复包含 580 次工具调用、500 段思考与多段正文，' +
  '完整过程见下方执行记录；汇总结论与产物清单见最后几段正文。'.repeat(2).slice(0, 300);

// ---- 普通消息的 8 事件（brief：各带 ~8 事件）----
const smallAgentEvents = (i) => [
  { eventType: 'segment_boundary', payload: {} },
  { eventType: 'thinking_delta', payload: { delta: thinkingText(i) } },
  {
    eventType: 'tool_call_start',
    payload: { callId: `call-small-${i}`, toolName: 'bash', args: { command: `npm test --silent # ${i}` } },
  },
  { eventType: 'tool_call_result', payload: { callId: `call-small-${i}`, result: toolResultText(i), success: true } },
  { eventType: 'segment_boundary', payload: {} },
  { eventType: 'text_delta', payload: { delta: textDeltaText(i) } },
  { eventType: 'text_delta', payload: { delta: textDeltaText(i + 1000) } },
  { eventType: 'final', payload: { status: 'done' } },
];

// ---- 巨型消息事件序列（目标 ~2900，>2000 cap 走压缩快照路径）----
// 交错形态（brief）：思考→工具→每 6 轮一段正文；read_file 按 3-5 连续段排
// （连段内部不插思考，喂 context-group 合并）；每段前 1 条 segment_boundary。
// 计数：580 工具对（400 bash + 180 read_file）+ 500 thinking + 96 text +
// 1176 boundary + 3 todo_update + 1 final = 2936。
function buildGiantEvents() {
  const evs = [];
  const push = (eventType, payload) => evs.push({ eventType, payload });

  // 45 个 read_file 连段（长度 3/4/5/4 循环，合计 180 个工具位）
  const readLens = [];
  for (let n = 0, k = 0; n < 180; k++) {
    const len = Math.min([3, 4, 5, 4][k % 4], 180 - n);
    readLens.push(len);
    n += len;
  }
  // 连段起点均匀铺在 580 个工具位上（间距 ~12.9 > 最大段长 5 → 互不重叠）
  const runStartAt = new Map();
  readLens.forEach((_, k) => runStartAt.set(Math.floor(((k + 0.5) * 580) / readLens.length), k));

  let thinkingBudget = 500;
  let thinkingNo = 0;
  let textNo = 0;
  let round = 0;
  let callNo = 0;
  const emitThinking = () => {
    if (thinkingBudget <= 0) return;
    push('segment_boundary', {});
    push('thinking_delta', { delta: thinkingText(thinkingNo++) });
    thinkingBudget--;
  };
  const todoPayload = () => ({
    todos: [
      { id: randomUUID(), subject: '梳理章节结构与术语基线', status: 'completed', source: 'user' },
      { id: randomUUID(), subject: '核对参数表引用与版本', status: 'in_progress', source: 'user' },
      { id: randomUUID(), subject: '生成变更摘要供评审', status: 'pending', source: 'agent' },
    ],
  });

  // todo / 正文按工具序号阈值排布（阈值队列：连段一轮跨多个位次也不跳号，恰额发出）
  const todoMarks = [150, 300, 450];
  const textMarks = Array.from({ length: 96 }, (_, i) => (i + 1) * 6); // 每 6 个工具位一段正文 → 96 段

  for (let beat = 0; beat < 580; ) {
    const runIdx = runStartAt.get(beat);
    const runLen = runIdx === undefined ? 1 : readLens[runIdx];
    emitThinking(); // 每轮一段思考（思考→工具）
    for (let j = 0; j < runLen; j++, beat++, callNo++) {
      push('segment_boundary', {});
      const callId = `call-${callNo}`;
      if (runIdx !== undefined) {
        push('tool_call_start', { callId, toolName: 'read_file', args: { path: `src/perf/mod_${callNo}.ts` } });
      } else {
        push('tool_call_start', { callId, toolName: 'bash', args: { command: `npm run build --silent # step ${callNo}` } });
      }
      push('tool_call_result', { callId, result: toolResultText(callNo), success: true });
    }
    round++;
    // 补位思考段：445 轮（400 bash 单段 + 45 read 连段）对 500 条预算每轮 1 段不够，
    // 每 8 轮补 1 段摊满（55 段；补在轮间，不插进 read_file 连段——连段保合并）
    if (round % 8 === 0) emitThinking();
    while (todoMarks.length > 0 && callNo >= todoMarks[0]) {
      push('todo_update', todoPayload());
      todoMarks.shift();
    }
    while (textMarks.length > 0 && callNo >= textMarks[0]) {
      push('segment_boundary', {});
      push('text_delta', { delta: textDeltaText(textNo++) });
      textMarks.shift();
    }
  }
  push('final', { status: 'done' });
  return evs;
}

// ---- 会话 A（300 顶层行）----
// 构成：146 owner + 147 普通 agent（含末尾 1 行）+ 1 巨型（第 299 行，其后留 1 行，
// 模拟「切回贴底时巨幅内容在视野内」）+ 6 周期行（3 锚点 + 3 汇总）。
// 注：brief 的 150/149 与「300 顶层行 + 6 周期行 + 巨型居第 ~299 行 + 之后留 1-2 行」
// 不能同时成立（150+149+1+6=306）；按硬约束（总数 300 / 巨型位次 / 巨型后留行）
// 收敛为 146/147，量级不变。
const sessionA = createSession({ workspaceId, title: '性能夹具会话 A（巨型）', memberInstanceIds: [] });
const cycleSpec = (kind, cycleNo) => {
  if (kind === 'anchor') {
    return {
      sender: 'system',
      eventType: 'cycle_anchor',
      body: JSON.stringify({ cycleNo, taskIds: [`T-perf-${cycleNo}-1`, `T-perf-${cycleNo}-2`], status: 'closed' }),
    };
  }
  return {
    sender: 'system',
    eventType: 'cycle_summary',
    body: JSON.stringify({
      cycleNo,
      variant: 'normal',
      verdicts: [
        { taskId: `T-perf-${cycleNo}-1`, outcome: 'accepted', note: '交付物核对通过，已合入草稿。' },
        { taskId: `T-perf-${cycleNo}-2`, outcome: 'escalated', note: '参数版本存疑，升级人工确认。' },
      ],
      conclusion: `周期 #${cycleNo} 收口：两项交付，一项通过、一项升级，等待用户裁决后进入下一周期。`,
    }),
  };
};

const cycleAt = new Map([
  [40, ['anchor', 1]],
  [41, ['summary', 1]],
  [140, ['anchor', 2]],
  [141, ['summary', 2]],
  [240, ['anchor', 3]],
  [241, ['summary', 3]],
]);
const GIANT_IDX = 298;
const TOP_ROWS = 300;
const baseA = Date.now() - (TOP_ROWS + 10) * 1000;
let giantRow = null;
let giantEventCount = 0;
let ownerCount = 0;
let agentCount = 0;
let cycleCount = 0;
{
  let filler = 0; // 非周期槽位的交替计数（0=owner，1=agent）
  for (let idx = 0; idx < TOP_ROWS; idx++) {
    const ts = baseA + idx * 1000;
    const cyc = cycleAt.get(idx);
    if (cyc) {
      insertRow({ sessionId: sessionA.id, ...cycleSpec(cyc[0], cyc[1]), status: 'done' }, ts);
      cycleCount++;
      continue;
    }
    if (idx === GIANT_IDX) {
      giantRow = insertRow(
        {
          sessionId: sessionA.id,
          sender: 'perf-agent',
          eventType: 'm.room.message',
          body: giantBody,
          streamSessionId: 's-perf-giant',
          status: 'done',
        },
        ts,
      );
      continue;
    }
    if (idx === TOP_ROWS - 1) {
      // 末尾行固定为普通 agent 行（巨型行之后留 1 行）
      insertRow(
        {
          sessionId: sessionA.id,
          sender: 'perf-agent',
          eventType: 'm.room.message',
          body: agentBody(idx),
          streamSessionId: `s-perf-${idx}`,
          status: 'done',
        },
        ts,
      );
      agentCount++;
      continue;
    }
    if (filler % 2 === 0) {
      insertRow(
        { sessionId: sessionA.id, sender: 'owner', eventType: 'm.room.message', body: ownerBody(idx), status: 'done' },
        ts,
      );
      ownerCount++;
    } else {
      insertRow(
        {
          sessionId: sessionA.id,
          sender: 'perf-agent',
          eventType: 'm.room.message',
          body: agentBody(idx),
          streamSessionId: `s-perf-${idx}`,
          status: 'done',
        },
        ts,
      );
      agentCount++;
    }
    filler++;
  }
  // 巨型消息事件（单事务批量插入；seq 从 nextSeqForMessage 起点自增）
  const giantEvents = buildGiantEvents();
  const seq0 = nextSeqForMessage(giantRow.id);
  insertEventBatch(
    giantEvents.map((e, i) => ({
      messageId: giantRow.id,
      seq: seq0 + i,
      eventType: e.eventType,
      payload: e.payload,
    })),
  );
  giantEventCount = giantEvents.length;

  // 普通消息事件（8 事件/条，与巨型行同款 seq 起点）
  {
    // 重新扫一遍已插入的普通 agent 行（按 streamSessionId 前缀 s-perf- 识别，排除巨型流）
    const rows = db
      .prepare(
        `SELECT id, stream_session_id FROM messages
         WHERE session_id = ? AND stream_session_id LIKE 's-perf-%' AND stream_session_id != 's-perf-giant'`,
      )
      .all(sessionA.id);
    rows.forEach((r, i) => {
      const evs = smallAgentEvents(i);
      const start = nextSeqForMessage(r.id);
      insertEventBatch(evs.map((e, j) => ({ messageId: r.id, seq: start + j, eventType: e.eventType, payload: e.payload })));
    });
  }
}

// ---- 会话 B（20 行小会话）----
const sessionB = createSession({ workspaceId, title: '性能夹具会话 B（小型）', memberInstanceIds: [] });
const B_ROWS = 20;
const baseB = Date.now() - (B_ROWS + 10) * 1000;
for (let i = 0; i < B_ROWS; i++) {
  const ts = baseB + i * 1000;
  if (i % 2 === 0) {
    insertRow(
      { sessionId: sessionB.id, sender: 'owner', eventType: 'm.room.message', body: ownerBody(i), status: 'done' },
      ts,
    );
  } else {
    const row = insertRow(
      {
        sessionId: sessionB.id,
        sender: 'perf-agent',
        eventType: 'm.room.message',
        body: agentBody(i),
        streamSessionId: `s-perf-b-${i}`,
        status: 'done',
      },
      ts,
    );
    const evs = [
      { eventType: 'segment_boundary', payload: {} },
      { eventType: 'thinking_delta', payload: { delta: thinkingText(i) } },
      { eventType: 'text_delta', payload: { delta: textDeltaText(i + 500) } },
      { eventType: 'final', payload: { status: 'done' } },
    ];
    const start = nextSeqForMessage(row.id);
    insertEventBatch(evs.map((e, j) => ({ messageId: row.id, seq: start + j, eventType: e.eventType, payload: e.payload })));
  }
}

// ---- 时间戳摊开 + 会话 last_message_at ----
{
  const applyTs = db.transaction((rows) => {
    const stmt = db.prepare('UPDATE messages SET created_at = ?, updated_at = ? WHERE id = ?');
    for (const r of rows) stmt.run(r.ts, r.ts, r.id);
  });
  applyTs(tsUpdates);
  const lastA = db
    .prepare('SELECT created_at AS ts FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionA.id);
  const lastB = db
    .prepare('SELECT created_at AS ts FROM messages WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(sessionB.id);
  const upd = db.prepare('UPDATE sessions SET last_message_at = ? WHERE id = ?');
  upd.run(lastA.ts, sessionA.id);
  upd.run(lastB.ts, sessionB.id);
}

// ---- 自检 + 清单 + 收尾 ----
const countOf = (sid) =>
  db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sid).n;
const rowsA = countOf(sessionA.id);
const rowsB = countOf(sessionB.id);
if (rowsA !== TOP_ROWS) throw new Error(`会话 A 行数自检失败：${rowsA} ≠ ${TOP_ROWS}`);
if (rowsB !== B_ROWS) throw new Error(`会话 B 行数自检失败：${rowsB} ≠ ${B_ROWS}`);
if (!(giantEventCount > 2000)) throw new Error(`巨型事件数未过 2000 cap：${giantEventCount}`);

const manifest = {
  workspaceId,
  sessionA: { id: sessionA.id, topRows: rowsA },
  sessionB: { id: sessionB.id, topRows: rowsB },
  giant: { messageId: giantRow.id, eventCount: giantEventCount },
};
fs.writeFileSync(path.join(userDir, 'perf-fixture.json'), JSON.stringify(manifest, null, 2));

closeDb();

// 成功路径计数（隔离核对在顶部注册的 exit 钩子里——成功与失败同一道）
log(`隔离目录：${userDir}`);
log(`会话 A 顶层行：${rowsA}（owner ${ownerCount} / 普通 agent ${agentCount} / 巨型 1 / 周期 ${cycleCount}）`);
log(`巨型消息事件：${giantEventCount}（> 2000 走压缩快照路径 ✓）`);
log(`会话 B 行：${rowsB}`);
log(`清单写入 ${path.join(userDir, 'perf-fixture.json')}`);
