// electron/scripts/perf-measure.mjs
//
// 会话切回渲染性能的 CDP 测量脚本（spec 2026-12-12 §3.4；2026-12-13 时间线
// 虚拟化专项扩展——spec 2026-12-13 §2.5：LABELS 增 pre-c/post-c、报告输出
// DOM 行数双计数、超时按 2500 行量级放宽）。
//
// 用法：node scripts/perf-measure.mjs --label baseline|a1|a2|a3|final|pre-c|post-c|post-c-final|post-c-300 [--user-data-dir <dir>]
//   缺省隔离目录 = 仓库根 .omo/tmp/perf-fixture（须先跑 perf-seed.mjs 种子；
//   2500 行夹具下 prep 与未虚拟化渲染都慢，超时/静置常量已按量级放宽，见
//   CDP_TIMEOUT_MS / AWAY_SETTLE_MS / ACTION_SETTLE_MS）。
//   产物落 .omo/qa-reports/<label 对应目录>/<label>.json 与 <label>.md
//   （pre-c / post-c 系 → 2026-12-13-timeline-virtualization；旧 label 维持 P1 目录；
//   gitignored，不提交）。
//   报告含 DOM 行数计数（附录 A · C4a 锁口径）：pre-c 数 `[id^="msg-"]`（全部
//   顶层行锚点，未虚拟化 = 全量挂载）、post-c 数 `[data-ml-row]`（虚拟化行容器，
//   门禁 ≤ 60）——两个选择器每次读数都同时输出（pre-c 时后者恒 0、post-c 时
//   两者应同量级），锁的判定只认 [data-ml-row]。
//
// 形态（spec 附录 A1/A2）：
//   - 生产构建直启：spawn 隔离 Electron 实例（不带 VITE_DEV_SERVER_URL →
//     window.ts 走 loadFile 生产渲染层——StrictMode 在 dev 双挂载，量挂载成本无效）；
//     Chromium 开关必须在应用路径 '.' 之前（其后参数进 process.argv 不进 Chromium）。
//     --user-data-dir 指到隔离目录即与常驻实例分单实例锁键（Electron userData
//     跟 --user-data-dir），Chromium profile（renderer localStorage 等）一并隔离。
//   - 驱动面：window.__momoPerf（main.tsx 挂的 store 引用钩）+ window.api
//     （preload contextBridge 暴露的 IPC 面）；CDP 用 Node 24 全局 WebSocket，
//     极简客户端（自增 id → pending Map，Runtime.evaluate / Profiler.*）。
//
// ⚠️ 翻页前置的实现修订（Task 1 实测裁定，详见 task-1-report.md；Task 3 复核更新）：
//   brief Step 5 的页内循环 `while hasMore!==false loadOlder` 走不完 300 行——
//   当时 listOlderMessages 是 `created_at < beforeTs ORDER BY ASC LIMIT 30`，每批取
//   的是「全局最旧 30 条」而非「窗口上方 30 条」，循环第二批必空（hasMore=false），
//   实证止步于 ~80 行（node:sqlite 逐句仿真 + 真实 dist 模块双重复现）。全量
//   前置改走与真实用户「写标书期间实时累积出全量」同终态的路径：window.api.
//   session.loadOlder(A, 顶层哨兵复合游标, topRows+500) 一次取全量行 + 压缩快照事件
//   （拉取条数随夹具行数走：现行 = 夹具行数 + 500，2500 行夹具即 3000；300 行
//   时代写死 1000，属历史口径、非现行行为）
//   （与 selectSession/loadOlder 同一条 wire 裁剪链），hydrateFromEvents 灌 stream
//   store（同一函数），setState 注入 messagesBySession（复刻实时累积终态），
//   再 selectSession(A)。
//   Task 3（2026-12-13）复合游标落地：loadOlder 契约已是 (sessionId, before 复合
//   游标, count)、数据侧取「窗口上方紧邻 N 条」——翻页断流已修；prep 的「一次
//   取全量」形态由哨兵游标（created_at 未来值 + rowid MAX_SAFE_INTEGER）合法成立
//   （复合序大于一切真实行 → 窗口上方紧邻 topRows+500 条 = 全量），任务收尾时
//   已按此形状复跑 pre-c 验证（store 行数断言 + busyMs 量级核对）。
//   另一层修订：历史 wire 的 thinking 截断（2000 字预算 + marker）只对历史加载
//   生效，实时推送（stream-relay）不截断——「切回冻结」的正主是实时累积态的
//   500 段思考。巨型消息经 app 自己的按需通道（getMessageThinking）取全量游程、
//   expandThinking 换入（都是真实 store 动作），聚合终态与实时累积一致。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { assertSafeUserDataDir, statMtime, REAL_WAL_PATH, REAL_DB_PATH } from './perf-isolation.mjs';

// ---- 参数 ----
const argv = process.argv.slice(2);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const LABELS = ['baseline', 'a1', 'a2', 'a3', 'final', 'pre-c', 'post-c', 'post-c-final', 'post-c-300'];
const label = argValue('--label');
if (!LABELS.includes(label)) {
  console.error(`用法：node scripts/perf-measure.mjs --label <${LABELS.join('|')}> [--user-data-dir <dir>]`);
  process.exit(1);
}
const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const userDir = path.resolve(
  repoRoot,
  argValue('--user-data-dir') ?? path.join('.omo', 'tmp', 'perf-fixture'),
);
// 报告目录随 label 走：pre-c / post-c 系落时间线虚拟化专项目录（spec 2026-12-13
// §2.5），旧 label 维持 P1 目录（历史复测可比）。post-c-final（Task 10 终测）
// 与 post-c-300（300 行量级对照——行数 8 倍成本不涨的 O(视口) 直接证明）是
// Task 3 裁定「后缀文件名保多轮双值」的落地：不覆盖中途趋势数字。
const reportDir = path.join(
  repoRoot,
  '.omo',
  'qa-reports',
  label.startsWith('pre-c') || label.startsWith('post-c')
    ? '2026-12-13-timeline-virtualization'
    : '2026-12-12-session-render-perf',
);
const jsonPath = path.join(reportDir, `${label}.json`);
const mdPath = path.join(reportDir, `${label}.md`);

// ---- 危险路径守卫（评审 fix-2）：--user-data-dir 指到 ~/.momo-studio 的本体/祖先/后代即拒绝 ----
// （测量不 rm，但会把 AP_USER_DATA_DIR 与 Chromium profile 指过去——指错等于在真实库上跑测量）
assertSafeUserDataDir(userDir);

const fixturePath = path.join(userDir, 'perf-fixture.json');
if (!fs.existsSync(fixturePath)) {
  console.error(`找不到种子清单 ${fixturePath}——先跑 node scripts/perf-seed.mjs`);
  process.exit(1);
}
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const A = fixture.sessionA.id;
const B = fixture.sessionB.id;
const GIANT = fixture.giant.messageId;

const log = (msg) => console.log(`[perf-measure:${label}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) =>
  Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} 超时（${ms}ms）`)), ms)),
  ]);

// ---- 超时 / 静置常量（2026-12-13 夹具加量至 2500 行后的量级放宽）----
// 原 P1 三处常量（CDP 30s / away 1s / 动作后 1.5s）在 300 行夹具下够用；2500 行
// 未虚拟化全量重挂的 busy 在秒级，prep（全量拉取 + ~2500 流 hydrate）也可能超
// 30s——放宽以「跑通且 busyMs 数字不截断」为准（Profiler.stop 前渲染必须落定，
// 否则 busyMs 只数到截断点；放宽值随报告 env.tuning 落盘备查）。
const CDP_TIMEOUT_MS = 120000; // 原 30000
const AWAY_SETTLE_MS = 3000; // 原 1000：切走侧卸载 2500 行也要在 Profiler.start 前落定
const ACTION_SETTLE_MS = 8000; // 原 1500：动作后静置——未虚拟化重挂 busy ~2s 量级 + 余量

// ---- 隔离红线：真实库修改时间前后各核对一次（核对本体在 finally——评审 fix-1）----
const walBefore = statMtime(REAL_WAL_PATH);
const dbBefore = statMtime(REAL_DB_PATH);

// ---- 构建产物前置检查（测量跑生产构建）----
const rendererIndex = path.join(repoRoot, 'renderer', 'dist', 'index.html');
const electronMain = path.join(repoRoot, 'electron', 'dist', 'main', 'index.js');
for (const p of [rendererIndex, electronMain]) {
  if (!fs.existsSync(p)) {
    console.error(`缺少构建产物 ${p}——先跑 npx pnpm@9.0.0 build`);
    process.exit(1);
  }
}

// ---- CDP 端口守卫：9223 已被占用说明上一个测量实例还活着——测它必得假数据 ----
try {
  const r = await withTimeout(fetch('http://127.0.0.1:9223/json/list'), 1500, '端口探测');
  if (r.ok) {
    console.error('端口 9223 已有 CDP 服务在监听（上一次测量的 Electron 未退干净）——先杀掉它再跑');
    process.exit(1);
  }
} catch {
  // 无监听 = 干净，继续
}

// ---- 启动隔离 Electron 实例（生产渲染层）----
// 直启 Electron 二进制（scripts/test.mjs 同款 createRequire 解析）而非经 npx：
// 实测（2026-12-12 首跑）npx 包装层收到 SIGTERM 不会转发给 Electron，测量收尾
// 杀 npx 时 Electron 整树成孤儿、占着 9223——直启让 child 即 Electron 主进程，
// SIGTERM 走 app 退出序列带走全部 helper。
const require = createRequire(import.meta.url);
const electronBin = require('electron'); // electron 包导出二进制路径字符串
const chromiumDir = path.join(userDir, 'chromium');
const childEnv = { ...process.env, AP_USER_DATA_DIR: userDir };
delete childEnv.VITE_DEV_SERVER_URL; // 不带 → window.ts loadFile 走生产渲染层
delete childEnv.ELECTRON_RUN_AS_NODE;
const child = spawn(
  electronBin,
  ['--user-data-dir=' + chromiumDir, '--remote-debugging-port=9223', '.'],
  { cwd: path.join(repoRoot, 'electron'), env: childEnv, stdio: 'inherit' },
);
let exited = false;
child.on('exit', (code, signal) => {
  exited = true;
  if (!done) {
    log(`Electron 子进程提前退出：code=${code} signal=${signal}（单实例锁？先确认无其它实例占用隔离目录）`);
  }
});
let done = false;

// ---- 极简 CDP 客户端（Node 24 全局 WebSocket）----
class Cdp {
  constructor(url) {
    this.pending = new Map();
    this.nextId = 0;
    this.ws = new WebSocket(url);
    this.open = new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res());
      this.ws.addEventListener('error', (e) => rej(new Error(`CDP WebSocket 连接失败：${e.message ?? e}`)));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result);
      }
      // 事件消息（Profiler/Console 等）本测量不消费，忽略
    });
  }
  async send(method, params = {}) {
    await this.open;
    const id = ++this.nextId;
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.ws.send(JSON.stringify({ id, method, params }));
    return withTimeout(p, CDP_TIMEOUT_MS, `CDP ${method}`);
  }
  async evaluate(expression, { awaitPromise = false } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`页面求值失败：${d.text}${d.exception?.description ? ' ' + d.exception.description : ''}`);
    }
    return r.result?.value;
  }
  close() {
    try {
      this.ws.close();
    } catch {
      // 已断开则忽略
    }
  }
}

/** 取 page target 的 webSocketDebuggerUrl（轮询 /json/list） */
async function findPageTarget() {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (exited) throw new Error('Electron 子进程已退出（单实例锁或启动失败）');
    try {
      const list = await (await withTimeout(fetch('http://127.0.0.1:9223/json/list'), 2000, 'target 轮询')).json();
      const page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // 端口未就绪，继续轮询
    }
    await sleep(500);
  }
  throw new Error('60s 内未等到 page target（CDP 9223）');
}

// ---- 轮询等页面就绪（__momoPerf 由生产构建带上）----
async function waitForHook(cdp) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const ok = await cdp
      .evaluate('!!(window.__momoPerf && window.__momoPerf.session && window.api && window.api.session)')
      .catch(() => false);
    if (ok === true) return;
    await sleep(500);
  }
  throw new Error('30s 内未等到 window.__momoPerf / window.api（构建未含钩子？重跑 pnpm build）');
}

// ---- 动作执行与读数 ----
/**
 * 跑一遍动作：切走 → 静置 → Profiler.start → mark+动作+rAF 首帧 → 2×rAF + 静置
 * → 读 longtask（start > mark）与首帧 → Profiler.stop → DOM 行数双计数。
 * actionExpr：页内表达式（含 window.__mark 赋值与动作本体、调度首帧 rAF）。
 */
async function runOnce(cdp, awayExpr, actionExpr, actionLabel) {
  await cdp.evaluate(awayExpr, { awaitPromise: true });
  await sleep(AWAY_SETTLE_MS); // 静置（切走侧的卸载在采样窗前落定）
  await cdp.send('Profiler.start'); // mark 前开采样（构成分析）
  await cdp.evaluate(actionExpr, { awaitPromise: true });
  await cdp
    .evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))', {
      awaitPromise: true,
    })
    .catch(() => {}); // rAF 被节流时跳过（首帧记 null）
  await sleep(ACTION_SETTLE_MS);
  const metrics = await cdp.evaluate(
    `(() => {
      const lt = window.__lt.filter((e) => e.start > window.__mark);
      return {
        longest: lt.length ? Math.max(...lt.map((e) => e.dur)) : 0,
        total: lt.reduce((s, e) => s + e.dur, 0),
        count: lt.length,
        firstFrame: window.__fff != null ? window.__fff - window.__mark : null,
      };
    })()`,
  );
  const profile = await cdp.send('Profiler.stop');
  // DOM 行数计数（附录 A · C4a 锁口径，busyMs 同一静置点之后）：放在
  // Profiler.stop 之后——evaluate 自身也是主线程工作，混进采样窗会虚增 busyMs。
  // 两个选择器都数（见文件头注释）；pre-c 时 mlRows 恒 0，post-c 时两者同量级。
  const domRows = await cdp.evaluate(
    `(() => ({
      msgRows: document.querySelectorAll('[id^="msg-"]').length,
      mlRows: document.querySelectorAll('[data-ml-row]').length,
    }))()`,
  );
  metrics.domMsgRows = domRows.msgRows;
  metrics.domMlRows = domRows.mlRows;
  return { metrics, profile: profile?.profile, actionLabel };
}

/** 按 functionName 聚合 hitCount（url 记样本，辅助定位模块） */
function mergeProfile(acc, profile) {
  for (const node of profile?.nodes ?? []) {
    const fn = node.callFrame?.functionName || '(anonymous)';
    const url = node.callFrame?.url || '';
    const hits = node.hitCount ?? 0;
    if (hits === 0) continue;
    const cur = acc.get(fn) ?? { hitCount: 0, urls: new Set() };
    cur.hitCount += hits;
    if (url) cur.urls.add(url);
    acc.set(fn, cur);
  }
}

const topOf = (acc, n = 15) => {
  const total = [...acc.values()].reduce((s, v) => s + v.hitCount, 0);
  return {
    totalHits: total,
    rows: [...acc.entries()]
      .sort((a, b) => b[1].hitCount - a[1].hitCount)
      .slice(0, n)
      .map(([fn, v]) => ({
        functionName: fn,
        hitCount: v.hitCount,
        pct: total > 0 ? Math.round((v.hitCount / total) * 1000) / 10 : 0,
        urls: [...v.urls].slice(0, 3),
      })),
  };
};

const median3 = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Profiler 采样间隔（ms）——busyMs = 非空闲采样命中 × 间隔 */
const SAMPLING_INTERVAL_MS = 0.5;

/** 单次 profile 的主线程繁忙命中（剔除 (idle)/(program) 伪帧；GC 算真实开销保留） */
const busyHitsOf = (profile) => {
  let s = 0;
  for (const node of profile?.nodes ?? []) {
    const fn = node.callFrame?.functionName || '(anonymous)';
    if (fn === '(idle)' || fn === '(program)') continue;
    s += node.hitCount ?? 0;
  }
  return s;
};

const fmt = (v) => (v == null ? 'n/a' : `${Math.round(v)}ms`);

// ---- 主流程 ----
let cdp = null;
// 评审 fix-1：隔离核对与报告落盘都在 finally——mainOk 标记主流程是否走完
// （报告只在成功时写：失败跑没有完整数据，写一半反而误导）
let mainOk = false;
let reportData = null;
try {
  const targetUrl = await findPageTarget();
  log(`page target: ${targetUrl}`);
  cdp = new Cdp(targetUrl);
  await cdp.open;
  await sleep(5000); // 就绪等待（app boot：迁移 / 子系统 / 首帧）
  await waitForHook(cdp);
  log('__momoPerf / window.api 就绪');

  // 全量前置（修订版，见文件头注释）：实时累积态复刻——
  //   1) loadOlder 一次取全量行 + wire 事件（与 selectSession/loadOlder 同一条裁剪链）
  //      ——Task 3 复合游标形态：顶层哨兵游标（created_at 未来值 + rowid 顶值），
  //      窗口上方紧邻 topRows+500 条 = 全量
  //   2) 逐消息 hydrateFromEvents（历史路径同一函数）
  //   3) 巨型消息走 app 自己的按需展开通道：getMessageThinking 取全量思考游程 →
  //      expandThinking 换入（wire 截断只留 2000 字预览，实时推送不截断——
  //      「切回冻结」的正主是实时累积态的 500 段思考）
  //   4) setState 注入 messagesBySession（行序即时间序，复刻实时累积终态）
  //   5) selectSession(A)：store 已有 → 不走 IPC → 纯渲染路径
  // 全量拉取条数（见 prep 表达式内注释）：夹具行数 + 500
  const prepLoadCount = fixture.sessionA.topRows + 500;
  const prep = await cdp.evaluate(
    `(async () => {
      const A = ${JSON.stringify(A)};
      const GIANT = ${JSON.stringify(GIANT)};
      const { session, stream } = window.__momoPerf;
      try {
        // 全量拉取条数随夹具行数走（300 行时代写死 1000；须 ≥ topRows 才能
        // 一次取全量——取不满则 store 行数断言失败）
        const res = await window.api.session.loadOlder(
          A,
          { createdAt: Date.now() + 86400000, rowId: Number.MAX_SAFE_INTEGER },
          ${prepLoadCount},
        );
        if (!Array.isArray(res.messages) || res.messages.length === 0) {
          throw new Error('loadOlder 返回形状异常');
        }
        const bodyById = new Map(res.messages.map((m) => [m.id, m.body]));
        let hydrated = 0;
        for (const [msgId, evs] of Object.entries(res.eventsByMessage)) {
          stream.getState().hydrateFromEvents(msgId, evs, bodyById.get(msgId));
          hydrated += 1;
        }
        // 巨型消息：历史 wire 的 thinking 截断（2000 字预算）与实时累积态不一致，
        // 经按需通道取全量游程后用 app 自己的 expandThinking 换入
        const think = await window.api.session.getMessageThinking(GIANT);
        const runs = Array.isArray(think && think.runs) ? think.runs : [];
        if (runs.length > 0) {
          stream.getState().expandThinking(GIANT, runs, bodyById.get(GIANT));
        }
        // 注入 store：复刻「写标书期间实时累积出全量」的用户真实 store 终态
        session.setState((s) => {
          const msgMap = new Map(s.messagesBySession).set(A, res.messages);
          const evMap = new Map(s.eventsByMessage);
          for (const [msgId, evs] of Object.entries(res.eventsByMessage)) evMap.set(msgId, evs);
          const moreMap = new Map(s.hasMoreBySession).set(A, false);
          return { messagesBySession: msgMap, eventsByMessage: evMap, hasMoreBySession: moreMap };
        });
        const giantStream = stream.getState().streams.get(GIANT);
        return {
          ok: true,
          messages: res.messages.length,
          hydrated,
          giantWireEvents: (res.eventsByMessage[GIANT] ?? []).length,
          giantThinkingRuns: runs.length,
          giantSegments: giantStream ? giantStream.segments.length : null,
        };
      } catch (err) {
        return { ok: false, error: String(err && err.message ? err.message : err) };
      }
    })()`,
    { awaitPromise: true },
  );
  if (!prep || prep.ok !== true) {
    throw new Error(`测量前置失败：${prep ? prep.error : '无返回'}`);
  }
  log(
    `全量前置：${prep.messages} 行 / ${prep.hydrated} 条流灌入 / 巨型 wire ${prep.giantWireEvents} 事件（思考 ${prep.giantThinkingRuns} 游程展开）/ 巨型段数 ${prep.giantSegments}`,
  );

  // selectSession(A)：store 已有 → 不走 IPC → 纯渲染路径；等 3s 静置首渲染
  await cdp.evaluate(`window.__momoPerf.session.getState().selectSession(${JSON.stringify(A)})`, {
    awaitPromise: true,
  });
  await sleep(3000);
  const n = await cdp.evaluate(
    `window.__momoPerf.session.getState().messagesBySession.get(${JSON.stringify(A)}).length`,
  );
  if (n !== fixture.sessionA.topRows) {
    throw new Error(`前置断言失败：messagesBySession=${n} ≠ 种子 topRows=${fixture.sessionA.topRows}`);
  }
  log(`selectSession(A) 完成，store 行数 = ${n} ✓`);

  // longtask 采集器（页内一次性安装）
  await cdp.evaluate(
    `window.__lt = [];
     new PerformanceObserver((l) => {
       for (const e of l.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration });
     }).observe({ entryTypes: ['longtask'] });`,
  );

  // Profiler 采样粒度（须在 stop 状态设置，对后续 start 生效）
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 500 });

  const RUNS = 3;
  const actions = {
    // 视图切换：tasks → im（MiddlePanel 按 activeView 分发，IM 面板卸载重挂）
    viewSwitch: {
      away: `window.__momoPerf.ui.getState().setActiveView('tasks'); 'ok'`,
      action: `(() => {
        window.__mark = performance.now();
        window.__fff = null;
        window.__momoPerf.ui.getState().setActiveView('im');
        requestAnimationFrame((t) => { window.__fff = t; });
        return 'ok';
      })()`,
      label: '视图切换（tasks → im）',
    },
    // 会话切换：B → A（MessageList 换 messages 数组，全部行重挂）
    sessionSwitch: {
      away: `(async () => {
        await window.__momoPerf.session.getState().selectSession(${JSON.stringify(B)});
        return 'ok';
      })()`,
      action: `(async () => {
        window.__mark = performance.now();
        window.__fff = null;
        requestAnimationFrame((t) => { window.__fff = t; });
        const p = window.__momoPerf.session.getState().selectSession(${JSON.stringify(A)});
        await p;
        return 'ok';
      })()`,
      label: '会话切换（B → A）',
    },
  };

  const results = {};
  for (const [key, spec] of Object.entries(actions)) {
    const runs = [];
    const acc = new Map();
    for (let i = 0; i < RUNS; i++) {
      const { metrics, profile } = await runOnce(cdp, spec.away, spec.action, spec.label);
      mergeProfile(acc, profile);
      metrics.busyMs = busyHitsOf(profile) * SAMPLING_INTERVAL_MS;
      runs.push(metrics);
      log(
        `${spec.label} 第 ${i + 1}/${RUNS} 遍：最长 ${fmt(metrics.longest)} / 总和 ${fmt(metrics.total)} / ${metrics.count} 条 / 首帧 ${fmt(metrics.firstFrame)} / 主线程繁忙 ${fmt(metrics.busyMs)} / DOM 行 msg-${metrics.domMsgRows} ml-row-${metrics.domMlRows}`,
      );
    }
    results[key] = {
      label: spec.label,
      runs,
      median: {
        longest: median3(runs.map((r) => r.longest)),
        total: median3(runs.map((r) => r.total)),
        count: median3(runs.map((r) => r.count)),
        firstFrame: median3(runs.map((r) => r.firstFrame ?? 0)),
        busyMs: median3(runs.map((r) => r.busyMs)),
        domMsgRows: median3(runs.map((r) => r.domMsgRows)),
        domMlRows: median3(runs.map((r) => r.domMlRows)),
      },
      profile: topOf(acc),
    };
  }

  // ---- DOM 行数锁口径（附录 A · C4a：切回落定点 [data-ml-row] ≤ 60）----
  // pre-c 未虚拟化：无 data-ml-row 行（计数恒 0）——锁不适用（applicable=false）；
  // post-c 起判定 pass。计数本身两选择器都已在每遍读数里输出，这里只落中位数汇总。
  const domLock = {
    selector: '[data-ml-row]',
    limit: 60,
    medianMlRows: {
      viewSwitch: results.viewSwitch.median.domMlRows,
      sessionSwitch: results.sessionSwitch.median.domMlRows,
    },
    medianMsgRows: {
      viewSwitch: results.viewSwitch.median.domMsgRows,
      sessionSwitch: results.sessionSwitch.median.domMsgRows,
    },
    applicable:
      results.viewSwitch.median.domMlRows > 0 || results.sessionSwitch.median.domMlRows > 0,
  };
  const maxMedianMlRows = Math.max(domLock.medianMlRows.viewSwitch, domLock.medianMlRows.sessionSwitch);
  domLock.pass = domLock.applicable ? maxMedianMlRows <= domLock.limit : false;
  if (domLock.applicable) {
    log(`DOM 行数锁：[data-ml-row] 中位数最大 ${maxMedianMlRows}（≤ ${domLock.limit}）——${domLock.pass ? '✓' : '⚠️ 超限'}`);
  } else {
    log('DOM 行数锁：未适用（未虚拟化——[data-ml-row] 计数恒 0；post-c 起判定）');
  }

  // ---- Sanity（spec 附录 A4：mac 只承担构成分析与相对复测；参考值 300ms）----
  const maxMedian = Math.max(results.viewSwitch.median.longest, results.sessionSwitch.median.longest);
  const sanity = {
    thresholdMs: 300,
    maxMedianLongestMs: maxMedian,
    busyMs: {
      viewSwitch: results.viewSwitch.median.busyMs,
      sessionSwitch: results.sessionSwitch.median.busyMs,
    },
    pass: maxMedian >= 300,
  };
  if (!sanity.pass) {
    log(
      `⚠️ Sanity：最长任务中位数 ${fmt(maxMedian)} < 300ms（主线程繁忙 ${fmt(results.viewSwitch.median.busyMs)} / ${fmt(results.sessionSwitch.median.busyMs)}）——mac 复现不了量级，夹具需加量（不得悄悄改门禁口径），如实上报`,
    );
  } else {
    log(`Sanity 通过：最长任务中位数 ${fmt(maxMedian)} ≥ 300ms`);
  }

  // （评审 fix-1）隔离核对与报告落盘挪 finally：核对要在失败路径也跑（先取
  // mtime 再杀进程，归因干净），报告只在主流程成功时写（失败跑没有完整数据）
  reportData = {
    label,
    createdAt: new Date().toISOString(),
    env: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      build: 'production（pnpm build 产物直启，无 VITE_DEV_SERVER_URL）',
      // 2500 行量级的放宽值（原 P1：CDP 30s / away 1s / 动作后 1.5s / 拉取 1000）
      tuning: {
        cdpTimeoutMs: CDP_TIMEOUT_MS,
        awaySettleMs: AWAY_SETTLE_MS,
        actionSettleMs: ACTION_SETTLE_MS,
        prepLoadCount,
      },
    },
    fixture: {
      userDir,
      sessionATopRows: fixture.sessionA.topRows,
      sessionBRows: fixture.sessionB.topRows,
      giantEventCount: fixture.giant.eventCount,
      giantWireEvents: prep.giantWireEvents,
      giantThinkingRuns: prep.giantThinkingRuns,
      giantSegments: prep.giantSegments,
      // 同毫秒对明细（种子 manifest 原样转记：行位 / message id / rowid /
      // createdAt——Task 3 复合游标回归锁的输入）
      sameMsPairs: fixture.sameMsPairs ?? null,
      prepNote: `实时累积态复刻：window.api.session.loadOlder(A, 顶层哨兵复合游标, ${prepLoadCount}) 取全量行 + wire 事件 → hydrateFromEvents → 巨型经 getMessageThinking + expandThinking 换入全量思考游程（wire 截断与实时态不一致，见脚本头注释）→ setState 注入`,
    },
    actions: results,
    sanity,
    domLock,
  };
  mainOk = true;
} finally {
  // ---- 隔离核对（评审 fix-1）：成功与失败路径同一道，且先取 mtime 再杀进程 ----
  // 原先核对写在 try 成功末端——CDP 超时 / 前置断言失败 / prep 抛错都会跳过核对
  // 直接进 finally 杀进程；而「Electron 已启动、跑了一半然后失败」恰恰是最该查
  // 隔离的场景（本仓库有「测试夹具写进用户真实库」的 P0 历史）。先取 mtime：
  // 进程退出自身可能触发真实库写，先拍快照归因才干净。
  const walAfter = statMtime(REAL_WAL_PATH);
  const dbAfter = statMtime(REAL_DB_PATH);
  const untouched = walBefore === walAfter && dbBefore === dbAfter;

  if (mainOk && reportData) {
    reportData.isolation = {
      realWalPath: REAL_WAL_PATH,
      walMtimeBefore: walBefore,
      walMtimeAfter: walAfter,
      dbMtimeBefore: dbBefore,
      dbMtimeAfter: dbAfter,
      untouched,
    };
    // 报告写盘包 try/catch（评审 fix 2-③）：写盘抛错（磁盘满 / 权限 / 路径撞目录）
    // 若逸出 finally 会把杀进程与隔离结论一起吞掉——Electron 孤儿复发、exitCode=1
    // 丢失。此处只降级为 warn + exitCode=1，流程继续走隔离核对日志与杀进程。
    try {
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(jsonPath, JSON.stringify(reportData, null, 2));

    // ---- Markdown 报告 ----
      const md = [];
      md.push(`# 会话切回渲染性能测量（${reportData.label}）`);
      md.push('');
      md.push(`- 日期：${reportData.createdAt}`);
      md.push(`- 机器：${reportData.env.platform}/${reportData.env.arch}（Node ${reportData.env.node}）`);
      md.push(`- 构建：${reportData.env.build}`);
      md.push(
        `- 量级放宽（夹具加量至 ${reportData.fixture.sessionATopRows} 行）：CDP 超时 ${reportData.env.tuning.cdpTimeoutMs}ms / 切走静置 ${reportData.env.tuning.awaySettleMs}ms / 动作后静置 ${reportData.env.tuning.actionSettleMs}ms / 全量拉取 ${reportData.env.tuning.prepLoadCount} 条（原 P1 依次为 30000 / 1000 / 1500 / 1000）`,
      );
      md.push(
        `- 夹具：会话 A ${reportData.fixture.sessionATopRows} 行（巨型消息 ${reportData.fixture.giantEventCount} 事件 → wire 压缩快照 ${reportData.fixture.giantWireEvents} 事件，思考 ${reportData.fixture.giantThinkingRuns} 游程按需展开后聚合 ${reportData.fixture.giantSegments} 段）/ 会话 B ${reportData.fixture.sessionBRows} 行 / 同毫秒对 ${
          reportData.fixture.sameMsPairs
            ? `${reportData.fixture.sameMsPairs.length} 对（明细见 json 的 fixture.sameMsPairs）`
            : '无（旧夹具）'
        }`,
      );
      md.push(`- 全量前置：${reportData.fixture.prepNote}`);
      md.push('');
      for (const r of Object.values(reportData.actions)) {
        md.push(`## ${r.label}`);
        md.push('');
        md.push('| 遍 | 最长任务 | 长任务总和 | 条数 | 首帧 | 主线程繁忙 | DOM 行（msg-） | DOM 行（ml-row） |');
        md.push('|---|---|---|---|---|---|---|---|');
        r.runs.forEach((m, i) => {
          md.push(
            `| ${i + 1} | ${fmt(m.longest)} | ${fmt(m.total)} | ${m.count} | ${fmt(m.firstFrame)} | ${fmt(m.busyMs)} | ${m.domMsgRows} | ${m.domMlRows} |`,
          );
        });
        md.push(
          `| **中位数** | **${fmt(r.median.longest)}** | **${fmt(r.median.total)}** | **${r.median.count}** | **${fmt(r.median.firstFrame)}** | **${fmt(r.median.busyMs)}** | **${r.median.domMsgRows}** | **${r.median.domMlRows}** |`,
        );
        md.push('');
        md.push('### 构成（Profiler 聚合，top 15）');
        md.push('');
        md.push('| # | 函数 | 采样命中 | 占比 | 文件（样本） |');
        md.push('|---|---|---|---|---|');
        r.profile.rows.forEach((row, i) => {
          md.push(
            `| ${i + 1} | \`${row.functionName}\` | ${row.hitCount} | ${row.pct}% | ${row.urls.map((u) => path.basename(u)).join(', ') || '-'} |`,
          );
        });
        md.push(`| | 合计 | ${r.profile.totalHits} | 100% | |`);
        md.push('');
      }
      md.push('## Sanity');
      md.push('');
      md.push(
        `- 最长任务中位数 ${fmt(reportData.sanity.maxMedianLongestMs)}（阈值 ${reportData.sanity.thresholdMs}ms）——${reportData.sanity.pass ? '✓ 达到量级' : '⚠️ 未达（如实上报）'}`,
      );
      md.push(
        `- 主线程繁忙中位数：视图切换 ${fmt(reportData.sanity.busyMs.viewSwitch)} / 会话切换 ${fmt(reportData.sanity.busyMs.sessionSwitch)}（Profiler 非空闲采样 × ${SAMPLING_INTERVAL_MS}ms；长任务为 0 时（React 并发切片把挂载成本切成 <50ms 片）作为总量对比口径）`,
      );
      md.push('');
      md.push('## DOM 行数（附录 A · C4a 锁口径）');
      md.push('');
      md.push(
        `- 切回落定点计数中位数：\`[id^="msg-"]\` 视图切换 ${reportData.domLock.medianMsgRows.viewSwitch} / 会话切换 ${reportData.domLock.medianMsgRows.sessionSwitch}；\`[data-ml-row]\` 视图切换 ${reportData.domLock.medianMlRows.viewSwitch} / 会话切换 ${reportData.domLock.medianMlRows.sessionSwitch}`,
      );
      md.push(
        reportData.domLock.applicable
          ? `- DOM 锁（\`[data-ml-row] ≤ ${reportData.domLock.limit}\`）：${reportData.domLock.pass ? '✓ 通过' : '⚠️ 超限'}`
          : `- DOM 锁（\`[data-ml-row] ≤ ${reportData.domLock.limit}\`）：未适用——未虚拟化（无 data-ml-row 行，计数恒 0；post-c 起判定）`,
      );
      md.push('');
      md.push('## 隔离核对');
      md.push('');
      md.push(
        `- ~/.momo-studio/state.db-wal 修改时间：前 ${walBefore} / 后 ${walAfter}${untouched ? ' → 未变 ✓' : ' → ⚠️ 变了'}`,
      );
      md.push('');
      fs.writeFileSync(mdPath, md.join('\n'));
      log(`报告落盘：${jsonPath} / ${mdPath}`);
    } catch (err) {
      // 写盘失败降级：数据已在内存、隔离结论照常打印、进程照常杀——报告是产物，
      // 不是红线；丢了报告不该连隔离核对与收尾一起丢（评审 fix 2-③ 的核心诉求）
      console.error(`[perf-measure] 报告写盘失败：${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  }

  log(`隔离核对：~/.momo-studio 修改时间${untouched ? '未变 ✓' : '⚠️ 变了'}`);
  if (!untouched) {
    console.error('[perf-measure] 隔离红线被触碰：~/.momo-studio 修改时间发生变化，请立即排查');
    process.exitCode = 1;
  }
  // 收尾杀进程是有意的——置位让 exit 监听不再误报「提前退出」
  done = true;
  if (cdp) cdp.close();
  if (!exited) {
    child.kill('SIGTERM');
    await new Promise((r) => {
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        r();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(t);
        r();
      });
    });
  }
  exited = true;
}
