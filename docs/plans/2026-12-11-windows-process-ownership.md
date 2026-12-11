# Windows 进程归属 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 agent 在 Windows 上启动的进程可列出、可保留、可终止，并在回合结束、app 退出、下次启动时被回收——包括启动它的 shell 已经退出的进程。

**Architecture:** 主进程用一次 PowerShell 调用拍全进程快照（pid、父 pid、启动时刻、监听端口）；以 runtime 子进程上报的 shell 为根，按父 pid 链加创建时刻做归属判定；一个内存引擎持有根登记、观测表与落盘台账，三个进程工具、回合收割、退出清扫、启动清扫共用它。退出路径改为有预算的异步序列；runtime 子进程在 IPC 断开时自己收尾。POSIX 的 `ps` / `lsof` 实现一行不动，只在 `process-registry.ts` 的入口按「是否装了 Windows 引擎」分派。

**Tech Stack:** TypeScript strict（CommonJS 主进程）、Electron 44 / Node 24、vitest 3（electron 套件一律经 `node scripts/test.mjs` 跑在 Electron 二进制下）、better-sqlite3 的 `kv_store`、PowerShell（仅 Windows）。

**Spec:** `docs/specs/2026-12-11-windows-process-ownership-design.md`（实施期修订见其附录 A，R-P1–R-P4）；消费面矩阵 `.omo/feature-matrices/2026-12-11-windows-process-ownership.md`

## Global Constraints

- 基线 `main@b0bd9b2d`，分支 `fix/windows-process-ownership`。执行时经 using-git-worktrees 开分支；设计与本计划两份文档随第一个提交入库。
- 零新依赖：不引入原生模块，不引入 npm 包。
- 常量：容差 `IDENTITY_TOLERANCE_MS = 2000`；时钟余量 `CLOCK_SLACK_MS = 50`；快照超时 `WIN_SNAPSHOT_TIMEOUT_MS = 12000`；退出总预算 `QUIT_BUDGET_MS = 15000`、复核快照门槛 `WIN_SWEEP_VERIFY_MIN_REMAIN_MS = 6000`、等待插件服务 `PLUGIN_STOP_TIMEOUT_MS = 3000`；回合收割防抖 `REAP_DEBOUNCE_MS = 500`；击杀脚本超时 `KILL_SCRIPT_TIMEOUT_MS = 15000`；`EXIT_WAIT_MS = 3000`；`DISCONNECT_CLEANUP_BUDGET_MS = 3000`；子进程侧桥超时 `BRIDGE_TIMEOUT_MS` 从 15000 改为 30000。
- 不设宽限窗：任何归属规则都有明确上界，判不出就不杀（设计 D14）。快照失败不杀、不清登记表、明确报错（设计 D7）。
- 日志只记 pid 与镜像名，不记命令行（设计 D15）。
- 平台分叉只经显式参数或注入进入；测试不得 mock `process.platform`。Windows 分支在 macOS 上靠注入假引擎 / 假 runner 覆盖；真 PowerShell 只在 `describe.skipIf(process.platform !== 'win32')` 的文件里跑。
- 模块边界：`sandbox/win-*.ts`、`sandbox/proc-ledger.ts`、`quit-sequence.ts` 是主进程专属，不得进入 runtime 子进程的静态 import 图；子进程侧新模块只许 import `node:*` 与已有的子进程安全模块。
- POSIX 行为不变：`listRoundProcesses` / `keepRoundProcess` / `killRoundProcess` 的签名与实现体不动；`electron/tests/sandbox/process-registry.test.ts` 现有用例不改（附录 A R-P2）。
- 代码注释、文档、日志文案一律中文；TypeScript strict，禁 `any`、`@ts-ignore`；Conventional Commits；不动版本号（修复类）。
- electron 的测试命令一律 `cd electron && node scripts/test.mjs <文件>`，不要用裸 `vitest` / 裸 `node`。fork 级用例依赖 `electron/dist`，跑之前先 `cd electron && npx pnpm@9.0.0 build`。
- 每一把回归锁按 `momo-test-rules` 做鉴别力验证：先坐实盲区（红），修完转绿，再做变异证明（临时注释掉修复行，用例必须变红，然后还原）。
- electron 的 lint 只扫 `src/`：每个任务收尾时手工跑 `cd electron && npx eslint <本任务的测试文件>`。

## Review Focus

1. **PowerShell 输出带 BOM，或只有一个进程时数组被折叠成对象**——使用者会期望快照照常解析，而不是报「无法获取进程信息」。→ 任务 1。
2. **快照耗时超过子进程侧桥的超时**——使用者会期望工具给出真实结果，而不是先看到「进程管理 IPC 无响应」。→ 任务 6 的关系锁。
3. **按端口找的目标是 System（pid 4）或 http.sys**——使用者会期望一句明确的拒绝，而不是崩溃或沉默的「已终止 0 个」。→ 任务 6。
4. **`taskkill` 对提权进程失败（拒绝访问）**——使用者会期望失败被记录、根留在台账里下次再清，而不是被当作已回收。→ 任务 3。
5. **关机 / 注销时 Electron 不等 `before-quit` 的异步序列**——使用者会期望下次启动仍能回收。台账在登记时就落盘即可覆盖，不依赖退出清扫跑完。→ 任务 3。

---

### Task 1: 进程快照模块

**Files:**
- Create: `electron/src/main/sandbox/win-process-view.ts`
- Test: `electron/tests/sandbox/win-process-view.test.ts`

**Interfaces:**
- Produces（后续任务从这里取类型与快照器）：

```ts
export interface WinProcessRow { pid: number; ppid: number; startMs: number | null; name: string; command: string }
export interface WinSnapshot { takenAt: number; rows: Map<number, WinProcessRow>; listeners: Map<number, number[]> | null }
export type SnapshotRunner = (shell: string, args: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;
export class WinSnapshotError extends Error { code: 'timeout' | 'exit' | 'parse' }
export function buildSnapshotScript(): string
export function parseWinSnapshot(json: string, takenAt: number): WinSnapshot
export class WinProcessView {
  constructor(opts: { run: SnapshotRunner; shell: () => string; timeoutMs?: number; warn?: (message: string, meta: Record<string, unknown>) => void })
  snapshot(): Promise<WinSnapshot>   // 单飞；失败 reject WinSnapshotError，不缓存失败
}
export const defaultSnapshotRunner: SnapshotRunner
export const WIN_SNAPSHOT_TIMEOUT_MS = 12000
```

- [ ] **Step 1: 写失败测试** `electron/tests/sandbox/win-process-view.test.ts`

```ts
import { describe, it, expect, vi } from 'vitest';
import {
  buildSnapshotScript, parseWinSnapshot, WinProcessView, WinSnapshotError,
  defaultSnapshotRunner, WIN_SNAPSHOT_TIMEOUT_MS, type SnapshotRunner,
} from '../../src/main/sandbox/win-process-view';

const twoProcs = JSON.stringify({
  processes: [
    { pid: 10, ppid: 1, name: 'cmd.exe', cmd: 'cmd /c x', start: 1000 },
    { pid: 20, ppid: 10, name: 'java.exe', cmd: 'java -jar a.jar', start: null },
  ],
  listeners: [{ port: 8080, pid: 20 }, { port: 8080, pid: 21 }],
});

describe('parseWinSnapshot', () => {
  it('正常形状：进程表与监听表都解析出来，start 为 null 保持 null', () => {
    const s = parseWinSnapshot(twoProcs, 5000);
    expect(s.takenAt).toBe(5000);
    expect(s.rows.size).toBe(2);
    expect(s.rows.get(10)).toEqual({ pid: 10, ppid: 1, startMs: 1000, name: 'cmd.exe', command: 'cmd /c x' });
    expect(s.rows.get(20)?.startMs).toBeNull();
    expect(s.listeners?.get(8080)).toEqual([20, 21]);
  });
  it('带 BOM 的输出照常解析（Review Focus 1）', () => {
    expect(parseWinSnapshot('\ufeff' + twoProcs, 0).rows.size).toBe(2);
  });
  it('只有一个进程时数组被折叠成对象，也认（Review Focus 1）', () => {
    const one = JSON.stringify({ processes: { pid: 10, ppid: 1, name: 'a.exe', cmd: '', start: 1 }, listeners: null });
    expect(parseWinSnapshot(one, 0).rows.size).toBe(1);
  });
  it('listeners 为 null 保持 null——端口信息不可用与「没有监听」是两回事', () => {
    expect(parseWinSnapshot(twoProcs, 0).listeners?.size).toBe(1);
    const none = parseWinSnapshot(JSON.stringify({ processes: [{ pid: 1, ppid: 0, name: 'a', cmd: '', start: 1 }], listeners: [] }), 0);
    expect(none.listeners).not.toBeNull();
    expect(none.listeners?.size).toBe(0);
    expect(parseWinSnapshot(JSON.stringify({ processes: [{ pid: 1, ppid: 0, name: 'a', cmd: '', start: 1 }], listeners: null }), 0).listeners).toBeNull();
  });
  it('垃圾输出、缺进程表、进程表为空都抛 parse（空表在真机上不可能，当作没拿到）', () => {
    for (const bad of ['not json', '{}', JSON.stringify({ processes: [], listeners: [] })]) {
      expect(() => parseWinSnapshot(bad, 0)).toThrow(WinSnapshotError);
      expect(() => parseWinSnapshot(bad, 0)).toThrow(/快照/);
    }
  });
});

describe('buildSnapshotScript', () => {
  it('启动时刻取 Get-Process 的 StartTime 并换算成 epoch 毫秒，不用 CIM 的 CreationDate（D3）', () => {
    const s = buildSnapshotScript();
    expect(s).toContain('Get-CimInstance Win32_Process');
    expect(s).toContain('Get-Process');
    expect(s).toContain('StartTime');
    expect(s).toContain('ToUnixTimeMilliseconds');
    expect(s).not.toContain('CreationDate');
  });
  it('监听端口取不到时整体为 null；输出压缩 JSON', () => {
    const s = buildSnapshotScript();
    expect(s).toContain('Get-NetTCPConnection -State Listen');
    expect(s).toContain('ConvertTo-Json -Compress');
  });
});

describe('WinProcessView', () => {
  const mkView = (run: SnapshotRunner, timeoutMs = 1000) => new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs });

  it('单飞：并发两次只跑一次 PowerShell，拿到同一份快照', async () => {
    let calls = 0;
    const run: SnapshotRunner = async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return { code: 0, stdout: twoProcs, stderr: '' }; };
    const view = mkView(run);
    const [a, b] = await Promise.all([view.snapshot(), view.snapshot()]);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(a.rows.size).toBe(2);
  });
  it('失败抛对应 code，且不缓存：下一次重拍能成功', async () => {
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce({ code: 1, stdout: '', stderr: 'boom' })
      .mockResolvedValueOnce({ code: 0, stdout: twoProcs, stderr: '' });
    const view = mkView(run);
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect((await view.snapshot()).rows.size).toBe(2);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('超时（code 为 null）抛 timeout', async () => {
    const view = mkView(async () => ({ code: null, stdout: '', stderr: '' }));
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'timeout' });
  });
  it('连续失败只告警一次，成功后复位（设计 §5.9）', async () => {
    const warn = vi.fn();
    const fail = { code: 1, stdout: '', stderr: 'x' };
    const run = vi.fn<SnapshotRunner>()
      .mockResolvedValueOnce(fail).mockResolvedValueOnce(fail)
      .mockResolvedValueOnce({ code: 0, stdout: twoProcs, stderr: '' })
      .mockResolvedValueOnce(fail);
    const view = new WinProcessView({ run, shell: () => 'powershell.exe', timeoutMs: 1000, warn });
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect(warn).toHaveBeenCalledTimes(1);
    await view.snapshot();
    await expect(view.snapshot()).rejects.toMatchObject({ code: 'exit' });
    expect(warn).toHaveBeenCalledTimes(2);
  });
  it('把超时预算原样传给 runner；命令行是 -NoProfile -NonInteractive -Command <UTF-8 序言 + 脚本>', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue({ code: 0, stdout: twoProcs, stderr: '' });
    await new WinProcessView({ run, shell: () => 'pwsh.exe', timeoutMs: WIN_SNAPSHOT_TIMEOUT_MS }).snapshot();
    const [shell, args, timeoutMs] = run.mock.calls[0]!;
    expect(shell).toBe('pwsh.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('[Console]::OutputEncoding');
    expect(args[3]).toContain(buildSnapshotScript());
    expect(timeoutMs).toBe(WIN_SNAPSHOT_TIMEOUT_MS);
  });
  it('defaultSnapshotRunner：真实子进程的正常退出与非零退出', async () => {
    expect(await defaultSnapshotRunner(process.execPath, ['-e', "process.stdout.write('hi\\n')"], 10_000)).toMatchObject({ code: 0, stdout: 'hi\n' });
    expect(await defaultSnapshotRunner(process.execPath, ['-e', 'process.exit(3)'], 10_000)).toMatchObject({ code: 3 });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-view.test.ts`
Expected: FAIL，模块 `win-process-view` 不存在。

- [ ] **Step 3: 实现 `electron/src/main/sandbox/win-process-view.ts`**

- 调用形态：`shell -NoProfile -NonInteractive -Command buildWindowsCommandLine(buildSnapshotScript())`（`buildWindowsCommandLine` 取自 `./windows`，UTF-8 序言现成；不带 `-ExecutionPolicy Bypass`，与 `sandbox/index.ts` 现有的 Windows bash 工具同形——`-Command` 字符串不受执行策略约束，见文末执行期修订）。
- `parseWinSnapshot`：去 BOM → `JSON.parse` → 形状不对抛 `WinSnapshotError('parse')`；逐条容错（字段类型不对的进程行跳过）；`processes` 是对象时当作单元素。
- `WinProcessView.snapshot()`：有在途 Promise 就复用；否则 `run(shell, args, timeoutMs)`：`code === null` 抛 `timeout`，`code !== 0` 抛 `exit`（stderr 摘要进 message），再解析；成败都清在途。失败时经 `warn` 告警，连续失败只告警第一次、成功后复位；meta 只有 `code` 与 stderr 摘要。
- `defaultSnapshotRunner`：`execFile` 包 Promise，`windowsHide: true`、`encoding: 'utf8'`、`maxBuffer: 32 * 1024 * 1024`、`timeout: timeoutMs`；超时被杀时 `code` 为 `null`。
- PowerShell 脚本输出这个形状（`start` 取不到为 `null`；监听信息整体取不到 `listeners` 为 `null`）：

```json
{ "processes": [ { "pid": 1, "ppid": 1, "name": "a.exe", "cmd": "...", "start": 1700000000000 } ], "listeners": [ { "port": 8080, "pid": 1 } ] }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-view.test.ts && npx eslint tests/sandbox/win-process-view.test.ts`
Expected: PASS，eslint 零报错。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/win-process-view.ts electron/tests/sandbox/win-process-view.test.ts
git commit -m "fix: Windows 进程快照模块（PowerShell 单次调用、单飞、失败不当作空）"
```

---

### Task 2: 归属判定纯函数

**Files:**
- Create: `electron/src/main/sandbox/win-process-ownership.ts`（本任务只写类型、常量与四个纯函数；引擎在任务 3 追加到同一文件）
- Test: `electron/tests/sandbox/win-process-ownership.test.ts`

**Interfaces:**
- Consumes: 任务 1 的 `WinSnapshot`、`WinProcessRow`。
- Produces:

```ts
export interface RootRecord { pid: number; spawnCalledAt: number | null; spawnedAt: number; exitedAt: number | null; lastSeenAt: number | null; streamSessionId: string; kept: boolean }   // spawnCalledAt = 调用 spawn() 之前；旧子进程没报则 null
export interface ObservedRecord { pid: number; ppid: number; startMs: number; name: string; rootPid: number; rootSpawnedAt: number; lastSeenAt: number }
export type RootKey = string   // `${pid}:${spawnedAt}`
export function rootKeyOf(pid: number, spawnedAt: number): RootKey
export interface Attribution { rootOf: Map<number, RootKey>; members: Map<RootKey, number[]> }
export const IDENTITY_TOLERANCE_MS = 2000
export const CLOCK_SLACK_MS = 50   // 因果方向的计量余量：进程创建不会晚于 spawn 返回、子进程不会早于父进程、子进程不会晚于父进程的退出上报（附录 A R-P5）
export function attribute(snapshot: WinSnapshot, roots: readonly RootRecord[], observed: readonly ObservedRecord[]): Attribution
export function pickKillTargets(attribution: Attribution, snapshot: WinSnapshot, keys: readonly RootKey[]): number[]
export function refresh(snapshot: WinSnapshot, roots: readonly RootRecord[], observed: readonly ObservedRecord[]): { roots: RootRecord[]; observed: ObservedRecord[]; attribution: Attribution }
```

- [ ] **Step 1: 写失败测试** `electron/tests/sandbox/win-process-ownership.test.ts`

```ts
import { describe, it, expect } from 'vitest';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import { attribute, pickKillTargets, refresh, rootKeyOf, IDENTITY_TOLERANCE_MS, CLOCK_SLACK_MS, type RootRecord, type ObservedRecord } from '../../src/main/sandbox/win-process-ownership';

const row = (pid: number, ppid: number, startMs: number | null): WinProcessRow => ({ pid, ppid, startMs, name: `p${pid}.exe`, command: `cmd-${pid}` });
const snap = (takenAt: number, rows: WinProcessRow[]): WinSnapshot => ({ takenAt, rows: new Map(rows.map((r) => [r.pid, r])), listeners: null });
const root = (pid: number, spawnedAt: number, over: Partial<RootRecord> = {}): RootRecord => ({ pid, spawnCalledAt: spawnedAt, spawnedAt, exitedAt: null, lastSeenAt: null, streamSessionId: 's1', kept: false, ...over });   // 缺省当作 spawn 立刻返回
const K = (pid: number, spawnedAt: number) => rootKeyOf(pid, spawnedAt);
/** 实录形态：shell 100 已退出并上报，留下 cmd 500 → Maven 的 java 600 → 网关的 java 700 */
const liveCase = () => ({
  root: root(100, 1000, { exitedAt: 1500 }),
  snap: snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000)]),
});

describe('attribute（O1–O6）', () => {
  it('O1 活根：进程创建落在「调用 spawn 之后、spawn 返回之后一会儿」属于；早于调用 spawn（上一位持有者的后代）或晚于返回超过时钟余量（pid 已被别的进程占用）不属于', () => {
    const key = K(100, 1000);
    const r = root(100, 1000, { spawnCalledAt: 700 });   // 这次 spawn 300ms 才返回
    expect(attribute(snap(5000, [row(100, 1, 700)]), [r], []).members.get(key)).toEqual([100]);
    expect(attribute(snap(5000, [row(100, 1, 1000 + CLOCK_SLACK_MS)]), [r], []).members.get(key)).toEqual([100]);
    expect(attribute(snap(5000, [row(100, 1, 1000 + CLOCK_SLACK_MS + 1)]), [r], []).rootOf.size).toBe(0);
    expect(attribute(snap(5000, [row(100, 1, 700 - CLOCK_SLACK_MS - 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O1 没报 spawnCalledAt（旧子进程）时下侧退回 spawnedAt − T', () => {
    const r = root(100, 1000, { spawnCalledAt: null });
    expect(attribute(snap(5000, [row(100, 1, 1000 - IDENTITY_TOLERANCE_MS)]), [r], []).rootOf.get(100)).toBeDefined();
    expect(attribute(snap(5000, [row(100, 1, 1000 - IDENTITY_TOLERANCE_MS - 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O1 快照开拍早于根的登记时，同 pid 的那一行不属于它——可能是上一位持有者（设计 §5.4 前提）', () => {
    // 快照 900 开拍，根 1000 才登记：那一行的启动时刻 800 落在窗口里也不认；换一张开拍不早于登记的快照就认
    expect(attribute(snap(900, [row(100, 1, 800)]), [root(100, 1000, { spawnCalledAt: 700 })], []).rootOf.size).toBe(0);
    expect(attribute(snap(1000, [row(100, 1, 800)]), [root(100, 1000, { spawnCalledAt: 700 })], []).rootOf.get(100)).toBeDefined();
    expect(attribute(snap(900, [row(500, 100, 800)]), [root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500 })], []).rootOf.size).toBe(0);
  });
  it('O2 活父链：子进程创建早于父进程超过时钟余量不属于（这个 pid 曾被别人占着）', () => {
    expect(attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1000 - CLOCK_SLACK_MS - 1)]), [root(100, 1000)], []).rootOf.has(500)).toBe(false);
  });
  it('O2 + O3 实录形态：死根的直接子进程与它的整条活链都属于同一个根', () => {
    const { root: r, snap: s } = liveCase();
    const a = attribute(s, [r], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([500, 600, 700]);
    expect(a.rootOf.get(700)).toBe(K(100, 1000));
  });
  it('O3 退出已上报的根：子进程创建晚于 exitedAt + 时钟余量不属于（pid 复用）；余量之内属于', () => {
    const { root: r } = liveCase();
    expect(attribute(snap(5000, [row(500, 100, r.exitedAt! + CLOCK_SLACK_MS)]), [r], []).rootOf.get(500)).toBeDefined();
    expect(attribute(snap(5000, [row(500, 100, r.exitedAt! + CLOCK_SLACK_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O3 死根的直接子进程早于「调用 spawn」不属于——那是上一位 pid 持有者留下的孤儿（设计 R-P9）', () => {
    const r = root(100, 1000, { spawnCalledAt: 990, exitedAt: 1500 });
    expect(attribute(snap(5000, [row(500, 100, 990 - CLOCK_SLACK_MS - 1)]), [r], []).rootOf.size).toBe(0);
    expect(attribute(snap(5000, [row(500, 100, 990 - CLOCK_SLACK_MS)]), [r], []).rootOf.get(500)).toBeDefined();
  });
  it('死根窗口的持有者闸（设计 R-P10）：子进程出生比现持有者早得多照旧按窗口认；分不清是现持有者的还是上一位的就谁也不认；晚于现持有者的不是这个根的', () => {
    const jia = root(100, 1000, { lastSeenAt: 2400 });   // 最后一次见到是 2400，之后 pid 100 被无关进程复用
    const at = (start: number) => attribute(snap(9000, [row(100, 1, 2500), row(500, 100, start)]), [jia], []).rootOf.get(500);
    expect(at(2500 - CLOCK_SLACK_MS - 1)).toBeDefined();   // 落在 O5 窗口 [950, 4400] 里，又是现持有者启动之前出生的
    expect(at(2500 - CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS + 1)).toBeUndefined();
  });
  it('持有者闸不截断活根的子树（设计 R-P10）：现持有者是活根的进程时它的子进程归活根，只有分不清的那一段谁也不认', () => {
    const jia = root(100, 1000, { lastSeenAt: 2400 });
    const yi = root(200, 500, { streamSessionId: 's2' });
    const at = (start: number) => attribute(snap(9000, [row(200, 1, 500), row(100, 200, 2500), row(500, 100, start)]), [jia, yi], []).rootOf.get(500);
    expect(at(2500 + CLOCK_SLACK_MS)).toBeUndefined();
    expect(at(2500 + CLOCK_SLACK_MS + 1)).toBe(K(200, 500));
  });
  it('自己那一行有争议的根，这一拍不取死根窗口（设计 R-P10）：带退出上报的一方不得单方面认走另一方的子进程', () => {
    // 100 那一行甲、乙的 O1 都成立。500 是甲（已保留）在 920 生下的服务，乙的 O3 窗口 [830, 1100] 罩得住它——不认
    const jia = root(100, 940, { spawnCalledAt: 880, kept: true });
    const yi = root(100, 1000, { spawnCalledAt: 880, exitedAt: 1050, streamSessionId: 's2' });
    const s = snap(1020, [row(100, 1, 980), row(500, 100, 920)]);
    expect(attribute(s, [jia, yi], []).rootOf.size).toBe(0);
    // 只登记乙时也只认得出 100 那一行：500 出生得比它早，不在它的活链上
    expect(attribute(s, [yi], []).members.get(K(100, 1000))?.sort()).toEqual([100]);
  });
  it('同上：上一位持有者（用户进程）留下的孤儿同样不被争议的一方认走', () => {
    const jia = root(100, 1000, { spawnCalledAt: 700, exitedAt: 1500 });
    const yi = root(100, 1040, { spawnCalledAt: 980, streamSessionId: 's2' });
    expect(attribute(snap(9000, [row(100, 1, 1000), row(500, 100, 800)]), [jia, yi], []).rootOf.size).toBe(0);
  });
  it('这个 pid 现在的持有者是根自己的后代（凭身份记录认回）时死根窗口照常：早于它出生的直接子进程不漏认（设计 R-P10）', () => {
    // 根 100 → cmd 500；根退出后 pid 100 被根的孙进程复用（2000 启动），上一拍已凭身份记录认下
    const { root: r } = liveCase();
    const seen: ObservedRecord[] = [{ pid: 100, ppid: 500, startMs: 2000, name: 'cmd.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    const a = attribute(snap(9000, [row(100, 500, 2000), row(500, 100, 1200)]), [r], seen);
    expect(a.rootOf.get(500)).toBe(K(100, 1000));
    expect(a.rootOf.get(100)).toBe(K(100, 1000));
  });
  it('O5 退出未上报、但根曾被快照见到：以 lastSeenAt 为上界', () => {
    const r = root(100, 1000, { lastSeenAt: 4000 });
    expect(attribute(snap(5000, [row(500, 100, 3900)]), [r], []).rootOf.get(500)).toBeDefined();
    expect(attribute(snap(5000, [row(500, 100, 4000 + IDENTITY_TOLERANCE_MS + 1)]), [r], []).rootOf.size).toBe(0);
  });
  it('O6 退出未上报又从没被见到的根：不认任何子进程', () => {
    expect(attribute(snap(5000, [row(500, 100, 1200)]), [root(100, 1000)], []).rootOf.size).toBe(0);
  });
  it('O4 精确身份：父进程已退出、链已断，凭身份记录仍属于原根；同 pid 不同启动时刻不属于', () => {
    const { root: r } = liveCase();
    const seen: ObservedRecord[] = [{ pid: 700, ppid: 600, startMs: 2000, name: 'java.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    expect(attribute(snap(9000, [row(700, 600, 2000)]), [r], seen).rootOf.get(700)).toBe(K(100, 1000));
    expect(attribute(snap(9000, [row(700, 600, 8000)]), [r], seen).rootOf.size).toBe(0);
  });
  it('O6 已退出的中间进程：链下进程没有身份记录就不认（L3）', () => {
    // 根 100 → cmd 500（已退出）→ java 600；600 的父进程不在快照里，也没有身份记录
    expect(attribute(snap(5000, [row(600, 500, 1300)]), [root(100, 1000, { exitedAt: 1500 })], []).rootOf.size).toBe(0);
  });
  it('startMs 缺失的进程不参与判定', () => {
    expect(attribute(snap(5000, [row(100, 1, 1000), row(500, 100, null)]), [root(100, 1000)], []).rootOf.has(500)).toBe(false);
  });
  it('两个根的闭包不串', () => {
    const a = attribute(snap(5000, [row(100, 1, 1000), row(500, 100, 1100), row(200, 1, 1000), row(800, 200, 1100)]), [root(100, 1000), root(200, 1000, { streamSessionId: 's2' })], []);
    expect(a.members.get(K(100, 1000))?.sort()).toEqual([100, 500]);
    expect(a.members.get(K(200, 1000))?.sort()).toEqual([200, 800]);
  });
});

describe('pickKillTargets', () => {
  it('只选父进程不在闭包里的进程：活链取顶端，断链的孤儿各自入选', () => {
    const { root: r } = liveCase();
    const extra: ObservedRecord[] = [{ pid: 800, ppid: 999, startMs: 2100, name: 'java.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 5000 }];
    const s = snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000), row(800, 999, 2100)]);
    expect(pickKillTargets(attribute(s, [r], extra), s, [K(100, 1000)]).sort()).toEqual([500, 800]);
  });
});

describe('refresh（设计 §5.5）', () => {
  it('根与观测项的 lastSeenAt 刷新；不在快照里的观测项被清掉、根保留', () => {
    const { snap: s } = liveCase();
    const first = refresh(s, [root(100, 1000, { exitedAt: 1500 })], []);
    const stale: ObservedRecord = { pid: 999, ppid: 100, startMs: 1, name: 'x', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 1 };
    const second = refresh(snap(9500, [...s.rows.values()]), [root(100, 1000)], [...first.observed, stale]);
    expect(second.observed.map((o) => o.pid).sort()).toEqual([500, 600, 700]);
    expect(second.observed.every((o) => o.lastSeenAt === 9500)).toBe(true);
    expect(second.roots.map((x) => x.pid)).toEqual([100]);
  });
  it('活根的 lastSeenAt 记为快照时刻', () => {
    const out = refresh(snap(7000, [row(100, 1, 1000)]), [root(100, 1000)], []);
    expect(out.roots[0]?.lastSeenAt).toBe(7000);
    expect(out.attribution.rootOf.get(100)).toBe(K(100, 1000));
  });
  it('新认出的进程写入观测表；之后链断了，凭身份记录仍能找回', () => {
    const intact = snap(9000, [row(500, 100, 1200), row(600, 500, 1300), row(700, 600, 2000)]);
    const first = refresh(intact, [root(100, 1000, { exitedAt: 1500 })], []);
    expect(first.observed.map((o) => o.pid).sort()).toEqual([500, 600, 700]);
    const second = refresh(snap(20000, [row(700, 600, 2000)]), first.roots, first.observed);
    expect(second.attribution.rootOf.get(700)).toBe(K(100, 1000));
    expect(second.observed.map((o) => o.pid)).toEqual([700]);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-ownership.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现四个纯函数**（`electron/src/main/sandbox/win-process-ownership.ts`）

- 前提：根只参与「开拍不早于它登记」的快照的判定——`snapshot.takenAt ≥ S.spawnedAt`，否则它的任何规则都不认（设计 §5.4 前提、附录 A R-P7）。
- `attribute`：先按 O4 认领有身份记录的行；再对每个根判 O1（活着），否则取直接子进程窗口（O3 取 `exitedAt`、O5 取 `lastSeenAt`，都没有就不认，O6）；然后沿活链扩张 O2，迭代到不动点。余量是**单向**的（设计 §5.4、附录 A R-P5、R-P9）。「下侧」= `S.spawnCalledAt − CLOCK_SLACK_MS`，没报时 = `S.spawnedAt − IDENTITY_TOLERANCE_MS`。O1 是 `[下侧, S.spawnedAt + CLOCK_SLACK_MS]`；O2 是 `P.startMs ≥ Q.startMs − CLOCK_SLACK_MS`；O3 是 `[下侧, S.exitedAt + CLOCK_SLACK_MS]`；O5 是 `[下侧, S.lastSeenAt + IDENTITY_TOLERANCE_MS]`。两个根同时命中同一行时都不认（附录 A R-P6）。没赢下自己那一行的根才取窗口。「自己那一行」指按 O1 对得上的那一行：赢下了就不取窗口（直接子进程全由 O2 从那一行扩张）；有争议（两个以上的根都对得上）也不取窗口。取窗口时先看这个 pid 此刻在快照里的持有者 H：子进程出生晚于 `H.startMs + CLOCK_SLACK_MS` 的不是这个根的；早于 `H.startMs − CLOCK_SLACK_MS` 的照窗口认；两者之间且落在窗口里的是争议，谁也不认（附录 A R-P10）。
- `pickKillTargets`：并集里 `ppid` 不是并集内另一个 pid 的进程。
- `refresh`：步骤 1 刷新存活（根：活着才刷 `lastSeenAt`，不删；观测项：不在快照里的删掉）；步骤 2 `attribute`；步骤 3 把新认出的活进程补进观测表（`rootPid` / `rootSpawnedAt` 取所属根，`lastSeenAt = snapshot.takenAt`）。返回新数组，不改入参。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-ownership.test.ts && npx eslint tests/sandbox/win-process-ownership.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/win-process-ownership.ts electron/tests/sandbox/win-process-ownership.test.ts
git commit -m "fix: Windows 进程归属判定（父 pid 链 + 创建时刻，判不出就不认）"
```

---

### Task 3: 台账、核对身份的击杀器与引擎

**Files:**
- Create: `electron/src/main/sandbox/proc-ledger.ts`
- Create: `electron/src/main/sandbox/win-taskkill.ts`
- Modify: `electron/src/main/sandbox/win-process-view.ts`（`snapshot` 支持 `{ fresh?: boolean }`，与引擎的 `refresh({ fresh: true })` 对齐）
- Modify: `electron/src/main/sandbox/win-process-ownership.ts`（补 `pickKillTargets` 父子因果核对 + 追加引擎与默认工厂）
- Test: `electron/tests/sandbox/proc-ledger.test.ts`、`electron/tests/sandbox/win-taskkill.test.ts`、`electron/tests/sandbox/win-process-ownership.test.ts`（追加）、`electron/tests/sandbox/win-process-view.test.ts`（追加 `snapshot({ fresh: true })` 行为锁）

**Interfaces:**
- Consumes: 任务 2 的类型与 `refresh` / `pickKillTargets`；任务 1 的 `WinProcessView`、`defaultSnapshotRunner`、`SnapshotRunner`。
- Produces:

```ts
// proc-ledger.ts
export interface ProcLedger { version: 1; roots: RootRecord[]; observed: ObservedRecord[] }
export const PROC_LEDGER_KEY = 'proc_ledger'
export function loadProcLedger(): ProcLedger            // 损坏 / 缺表 / 任何异常 → 空台账 + warn，不抛
export function saveProcLedger(l: ProcLedger): void     // 异常只 warn，不抛

// win-taskkill.ts —— 核对身份后再杀；树杀逐跳核对因果（设计 D18、附录 A R-P8、R-P11）
export type KillTargetStatus = 'gone' | 'reused' | 'kill'
export interface KillTarget { pid: number; startMs: number }
export interface KillOutcome { pid: number; ok: boolean; status?: KillTargetStatus; error?: string; killed?: number }   // status = 脚本核对结果（附录 A R-P11）；killed = 连同后代一共杀了几个
export const KILL_SCRIPT_TIMEOUT_MS = 15000
export const EXIT_WAIT_MS = 3000
export function buildKillScript(targets: readonly KillTarget[]): string                     // 空目标返回空串
export function parseKillResult(json: string, targets: readonly KillTarget[]): KillOutcome[]
export function createTaskKillKiller(deps: { run: SnapshotRunner; shell: () => string; isAlive: (pid: number) => boolean; timeoutMs?: number; exitWaitMs?: number }): (targets: readonly KillTarget[]) => Promise<KillOutcome[]>

// win-process-ownership.ts（追加）
export type SweepReason = 'round-end' | 'quit' | 'boot' | 'kill'
export interface SweepReport { reason: SweepReason; roots: number; attributed: number; killed: number; failed: number; error?: string; ms: number }
export interface EngineDeps {
  view: { snapshot(opts?: { fresh?: boolean }): Promise<WinSnapshot> };
  ledger: { load(): ProcLedger; save(l: ProcLedger): void };
  kill: (targets: readonly KillTarget[]) => Promise<KillOutcome[]>;
  reapDebounceMs?: number;   // 缺省 500
  now?: () => number;        // 缺省 Date.now
  log?: (level: 'info' | 'warn', message: string, meta: Record<string, unknown>) => void;
}
export const REAP_DEBOUNCE_MS = 500
export class OwnershipEngine {
  constructor(deps: EngineDeps)                                   // 构造时 ledger.load()
  register(input: { pid: number; spawnedAt: number; spawnCalledAt?: number | null; streamSessionId: string }): void   // spawnCalledAt 缺省 null
  markExited(pid: number, exitedAt: number): boolean              // 改该 pid 最新的根
  setKept(pid: number, kept: boolean): boolean
  forgetRoot(pid: number): void                                  // 连同它的观测项
  keyOfPid(pid: number): RootKey | null                           // 该 pid 最新的根
  rootsOfStream(streamSessionId: string): RootRecord[]
  hasRoots(): boolean
  refresh(opts?: { fresh?: boolean }): Promise<{ snapshot: WinSnapshot; attribution: Attribution }>   // 单飞；fresh: true 不复用在途快照、另起一张
  killRoots(keys: readonly RootKey[]): Promise<{ targets: KillTarget[]; outcomes: KillOutcome[] }>   // 用最近一次 refresh 的结果
  reapRound(streamSessionId: string): void                        // 防抖 + 合并；全局清扫进行中 no-op
  sweep(reason: Exclude<SweepReason, 'round-end'>, keys?: readonly RootKey[]): Promise<SweepReport>   // keys 缺省 = 全部根
}
export function createDefaultOwnershipEngine(): OwnershipEngine    // 真 view + kv 台账 + 核对身份的击杀器
```

- [ ] **Step 1: 写失败测试**

`electron/tests/sandbox/proc-ledger.test.ts`：

```ts
import { describe, it, expect, afterEach } from 'vitest';
import { runMigrations, getDb, closeDb } from '../../src/main/storage/db';
import { loadProcLedger, saveProcLedger, PROC_LEDGER_KEY } from '../../src/main/sandbox/proc-ledger';

describe('proc-ledger（kv_store）', () => {
  afterEach(() => closeDb());

  it('库未初始化（没有 kv_store 表）读台账得到空，不抛', () => {
    expect(loadProcLedger()).toEqual({ version: 1, roots: [], observed: [] });
  });
  it('保存后读回一致', () => {
    runMigrations();
    const l = { version: 1 as const, roots: [{ pid: 42, spawnCalledAt: 990, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's', kept: false }], observed: [] };
    saveProcLedger(l);
    expect(loadProcLedger()).toEqual(l);
  });
  it('坏 JSON 按空处理', () => {
    runMigrations();
    getDb().prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(PROC_LEDGER_KEY, '{oops');
    expect(loadProcLedger()).toEqual({ version: 1, roots: [], observed: [] });
  });
});
```

`electron/tests/sandbox/win-taskkill.test.ts`：

```ts
import { describe, it, expect, vi } from 'vitest';
import { buildKillScript, parseKillResult, createTaskKillKiller, KILL_SCRIPT_TIMEOUT_MS, EXIT_WAIT_MS } from '../../src/main/sandbox/win-taskkill';
import type { SnapshotRunner } from '../../src/main/sandbox/win-process-view';

const T = [{ pid: 11, startMs: 1000 }, { pid: 22, startMs: 2000 }];

describe('buildKillScript', () => {
  it('把目标（pid + 启动时刻）嵌进脚本；核对启动时刻之后才动手；树杀逐跳看父子因果，不用 taskkill /T 的盲走（D18）', () => {
    const s = buildKillScript(T);
    expect(s).toContain('[{"pid":11,"startMs":1000},{"pid":22,"startMs":2000}]');
    expect(s).toContain('Get-Process');
    expect(s).toContain('StartTime');
    expect(s).toContain('Win32_Process');
    expect(s).toContain('taskkill.exe /PID');
    expect(s).not.toMatch(/taskkill\.exe[^\n]*\/T/);
  });
  it('空目标返回空串——调用方据此不发 PowerShell', () => {
    expect(buildKillScript([])).toBe('');
  });
});

describe('parseKillResult', () => {
  it('gone / reused 都算成功（目标已不在，或 pid 现在是别的进程——不动它）；kill 看 kills 里的结果，跳过的后代未动手不计入 killed', () => {
    const json = JSON.stringify({
      states: [{ pid: 11, status: 'reused' }, { pid: 22, status: 'kill' }],
      kills: [{ pid: 22, ok: true }, { pid: 33, ok: true }, { pid: 44, ok: false, error: 'exit 128' }],
      skipped: [55],
    });
    expect(parseKillResult(json, T)).toEqual([
      { pid: 11, ok: true, status: 'reused' },
      { pid: 22, ok: false, status: 'kill', error: 'exit 128', killed: 2 },
    ]);
  });
  it('三个键只有一个元素、被折叠成对象时也认；垃圾输出抛错', () => {
    const one = JSON.stringify({ states: { pid: 11, status: 'gone' }, kills: [], skipped: [] });
    expect(parseKillResult(one, [{ pid: 11, startMs: 1 }])).toEqual([{ pid: 11, ok: true, status: 'gone' }]);
    expect(() => parseKillResult('nope', T)).toThrow();
  });
});

describe('createTaskKillKiller', () => {
  const okJson = JSON.stringify({ states: [{ pid: 11, status: 'kill' }], kills: [{ pid: 11, ok: true }], skipped: [] });

  it('一次 PowerShell 调用处理全部目标：-NoProfile -NonInteractive -Command <序言 + 脚本>，带超时', async () => {
    const run = vi.fn<SnapshotRunner>().mockResolvedValue({ code: 0, stdout: okJson, stderr: '' });
    const k = createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => false });
    expect(await k([{ pid: 11, startMs: 1000 }])).toEqual([{ pid: 11, ok: true, status: 'kill', killed: 1 }]);
    expect(run).toHaveBeenCalledTimes(1);
    const [shell, args, timeoutMs] = run.mock.calls[0]!;
    expect(shell).toBe('powershell.exe');
    expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(args[3]).toContain('[{"pid":11,"startMs":1000}]');
    expect(args[3]).toContain('[Console]::OutputEncoding');
    expect(timeoutMs).toBe(KILL_SCRIPT_TIMEOUT_MS);
  });
  it('空目标不发 PowerShell', async () => {
    const run = vi.fn<SnapshotRunner>();
    expect(await createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => false })([])).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it('PowerShell 失败（非零退出 / 超时 / 输出解析不了）→ 全部目标记失败并带原因，不算已回收（Review Focus 4）', async () => {
    const failures = [
      { code: 128, stdout: '', stderr: '拒绝访问' },
      { code: null, stdout: '', stderr: '' },
      { code: 0, stdout: 'garbage', stderr: '' },
    ];
    for (const ret of failures) {
      const k = createTaskKillKiller({ run: async () => ret, shell: () => 'powershell.exe', isAlive: () => true });
      const [r] = await k([{ pid: 11, startMs: 1000 }]);
      expect(r?.ok).toBe(false);
      expect(r?.error).toBeTruthy();
    }
  });
  it('脚本说杀了、对方却还活着：等到 EXIT_WAIT_MS 仍活则记失败', async () => {
    vi.useFakeTimers();
    try {
      const run: SnapshotRunner = async () => ({ code: 0, stdout: okJson, stderr: '' });
      const k = createTaskKillKiller({ run, shell: () => 'powershell.exe', isAlive: () => true, exitWaitMs: EXIT_WAIT_MS });
      const p = k([{ pid: 11, startMs: 1000 }]);
      await vi.advanceTimersByTimeAsync(EXIT_WAIT_MS + 200);
      const [r] = await p;
      expect(r?.ok).toBe(false);
      expect(r?.error).toMatch(/仍存活/);
    } finally {
      vi.useRealTimers();
    }
  });
});
```

`electron/tests/sandbox/win-process-ownership.test.ts` 追加（文件头补 import：`vi`、`OwnershipEngine` / `EngineDeps`、`ProcLedger`、`KillTarget`）：

```ts
/** 假引擎依赖：脚本化快照、记录击杀、内存台账 */
function mkDeps(first: WinSnapshot, opts: { killFails?: boolean } = {}) {
  const store: { ledger: ProcLedger } = { ledger: { version: 1, roots: [], observed: [] } };
  const kill = vi.fn(async (targets: readonly KillTarget[]) => targets.map((t) => ({ pid: t.pid, ok: !opts.killFails, ...(opts.killFails ? { error: '拒绝访问' } : {}) })));
  const logs: Array<{ level: string; message: string; meta: Record<string, unknown> }> = [];
  let next: Promise<WinSnapshot> = Promise.resolve(first);
  const deps: EngineDeps = {
    view: { snapshot: () => next },
    ledger: { load: () => structuredClone(store.ledger), save: (l) => { store.ledger = structuredClone(l); } },
    kill,
    reapDebounceMs: 10,
    log: (level, message, meta) => { logs.push({ level, message, meta }); },
  };
  return { deps, kill, logs, store, setNext: (s: WinSnapshot | Error) => { next = s instanceof Error ? Promise.reject(s) : Promise.resolve(s); } };
}
const deadRootCase = () => ({ root: root(100, 1000, { exitedAt: 1500 }), snap: snap(9000, [row(500, 100, 1200)]) });
const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe('OwnershipEngine', () => {
  it('register 即落盘（崩溃后下次启动能凭台账回收，Review Focus 5）；markExited 更新退出时刻并落盘', () => {
    const { deps } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    expect(deps.ledger.load().roots.map((r) => [r.pid, r.exitedAt])).toEqual([[100, null]]);
    e.markExited(100, 1500);
    expect(deps.ledger.load().roots[0]?.exitedAt).toBe(1500);
    expect(e.keyOfPid(100)).toBe(K(100, 1000));
  });

  it('refresh 单飞：并发两次只拍一次；失败后不缓存', async () => {
    const { deps, setNext } = mkDeps(snap(9000, [row(100, 1, 1000)]));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    await Promise.all([e.refresh(), e.refresh()]);
    expect(spy).toHaveBeenCalledTimes(1);
    setNext(new Error('PowerShell 不可用'));
    await expect(e.refresh()).rejects.toThrow('PowerShell 不可用');
    setNext(snap(9000, []));
    await expect(e.refresh()).resolves.toBeDefined();
  });

  it("refresh({ fresh: true }) 不复用在途快照——工具每次都看新拍的一张", async () => {
    const { deps } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    await Promise.all([e.refresh(), e.refresh({ fresh: true })]);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("sweep：范围内有根登记晚于这张快照的开拍时刻 → 再拍一张，新根这一拍就能被认出并回收", async () => {
    // 第一张 9000 开拍，根 300 于 9500 才登记，里面没有它；第二张 9900 才看得到
    const first = snap(9000, [row(100, 1, 1000)]);
    const second = snap(9900, [row(100, 1, 1000), row(300, 1, 9500)]);
    const { deps, kill } = mkDeps(first);
    vi.spyOn(deps.view, 'snapshot').mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.register({ pid: 300, spawnedAt: 9500, streamSessionId: 's1' });
    expect(await e.sweep('quit')).toMatchObject({ attributed: 2, killed: 2, failed: 0 });
    expect(kill).toHaveBeenCalledWith([{ pid: 100, startMs: 1000 }, { pid: 300, startMs: 9500 }]);
    expect(deps.ledger.load().roots).toEqual([]);
  });

  it('sweep：快照失败时不击杀，根与观测项留在台账，报告带 error', async () => {
    const { deps, kill, setNext } = mkDeps(snap(9000, []));
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);
    setNext(new Error('超时'));
    const r = await e.sweep('boot');
    expect(r).toMatchObject({ reason: 'boot', killed: 0, failed: 0 });
    expect(r.error).toContain('超时');
    expect(kill).not.toHaveBeenCalled();
    expect(deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
  });

  it('sweep：击杀目标带着身份（pid + 启动时刻）；成功 → 根与观测项出清；失败 → 根留在台账，failed 计数', async () => {
    const ok = mkDeps(deadRootCase().snap);
    const e1 = new OwnershipEngine(ok.deps);
    e1.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e1.markExited(100, 1500);
    expect(await e1.sweep('quit')).toMatchObject({ roots: 1, attributed: 1, killed: 1, failed: 0 });
    expect(ok.kill).toHaveBeenCalledWith([{ pid: 500, startMs: 1200 }]);
    expect(ok.deps.ledger.load()).toEqual({ version: 1, roots: [], observed: [] });

    const bad = mkDeps(deadRootCase().snap, { killFails: true });
    const e2 = new OwnershipEngine(bad.deps);
    e2.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e2.markExited(100, 1500);
    expect(await e2.sweep('quit')).toMatchObject({ killed: 0, failed: 1 });
    expect(bad.deps.ledger.load().roots.map((x) => x.pid)).toEqual([100]);
    expect(bad.deps.ledger.load().observed.map((x) => x.pid)).toEqual([500]);
  });

  it('sweep 日志只含 pid、镜像名与计数，不含命令行（D15）', async () => {
    const base = deadRootCase().snap;
    const secret = { ...base, rows: new Map([[500, { ...row(500, 100, 1200), command: 'SECRET-PASSWORD-XYZ' }]]) };
    const { deps, logs } = mkDeps(secret);
    const e = new OwnershipEngine(deps);
    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    e.markExited(100, 1500);
    await e.sweep('quit');
    const line = logs.find((l) => l.message === 'win-process-sweep');
    expect(line).toBeDefined();
    expect(JSON.stringify(line?.meta)).not.toContain('SECRET-PASSWORD-XYZ');
    expect(Object.keys(line?.meta ?? {}).sort()).toEqual(['attributed', 'error', 'failed', 'killed', 'ms', 'reason', 'roots']);
  });

  it('reapRound：本回合没有未保留的根时不拍快照；有则防抖后只清本回合的根，别的回合与保留的根不动', async () => {
    const { deps, kill } = mkDeps(snap(9000, [row(100, 1, 1000), row(200, 1, 1000), row(300, 1, 1000)]));
    const e = new OwnershipEngine(deps);
    const spy = vi.spyOn(deps.view, 'snapshot');
    e.reapRound('none');
    await flush();
    expect(spy).not.toHaveBeenCalled();

    e.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });   // 本回合、未保留
    e.register({ pid: 200, spawnedAt: 1000, streamSessionId: 's2' });   // 别的回合
    e.register({ pid: 300, spawnedAt: 1000, streamSessionId: 's1' });   // 本回合、保留
    e.setKept(300, true);
    e.reapRound('s1');
    await flush();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill.mock.calls[0]?.[0]).toEqual([{ pid: 100, startMs: 1000 }]);
    expect(deps.ledger.load().roots.map((x) => x.pid).sort()).toEqual([200, 300]);
  });

  it('boot 清扫从台账恢复：上一轮登记的根与观测项能被认出并清除', async () => {
    const first = mkDeps(snap(9000, [row(500, 100, 1200), row(700, 500, 2000)]));
    const a = new OwnershipEngine(first.deps);
    a.register({ pid: 100, spawnedAt: 1000, streamSessionId: 's1' });
    a.markExited(100, 1500);
    await a.refresh();                         // 见过 500 与 700，写进台账
    const persisted = first.deps.ledger.load();
    expect(persisted.observed.map((o) => o.pid).sort()).toEqual([500, 700]);

    const second = mkDeps(snap(60000, [row(700, 500, 2000)]));   // 500 已退出，链断
    second.deps.ledger.load = () => structuredClone(persisted);
    const b = new OwnershipEngine(second.deps);
    expect(await b.sweep('boot')).toMatchObject({ killed: 1 });
    expect(second.kill).toHaveBeenCalledWith([{ pid: 700, startMs: 2000 }]);
    expect(second.deps.ledger.load().roots).toEqual([]);
  });
});
```

- [ ] **Step 2: 跑三个测试文件确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/proc-ledger.test.ts tests/sandbox/win-taskkill.test.ts tests/sandbox/win-process-ownership.test.ts`
Expected: FAIL（两个模块不存在；`OwnershipEngine` 未导出）。

- [ ] **Step 3: 实现 `proc-ledger.ts` 与 `win-taskkill.ts`**

- `proc-ledger.ts`：`getDb()` 取连接，`SELECT value FROM kv_store WHERE key = ?` 与 `INSERT … ON CONFLICT(key) DO UPDATE`（写法照 `settings/crud.ts:106,156`）。全部包在 try/catch 里，异常 warn。只做类型导入：`import type { RootRecord, ObservedRecord } from './win-process-ownership'`。
- `win-taskkill.ts`：
  - `buildKillScript(targets)` 把只含安全整数的 `JSON.stringify(targets)` 用单引号嵌进脚本（空目标返回空串），并经 `./windows` 的 `buildWindowsCommandLine` 包 UTF-8 序言。
  - `createTaskKillKiller`：空目标直接返回 `[]`；否则一次 `run(shell, ['-NoProfile', '-NonInteractive', '-Command', 脚本], KILL_SCRIPT_TIMEOUT_MS)`，`code !== 0`（含 `null`）或解析失败 → 每个目标 `{ ok: false, error }`；成功 → `parseKillResult`，再只对 `ok` 且确实动了手（`status === 'kill'`，非 `gone` / `reused`——`reused` 时该 pid 正归别的进程活着，绝不能当成「仍存活」）的目标每 100ms 轮询 `isAlive` 到 `exitWaitMs`，仍活则改记 `{ ok: false, error: '仍存活' }`。
  - `parseKillResult`：去 BOM、`JSON.parse`；`states` / `kills` / `skipped` 三个键是数组或单个对象都认；`status` 为 `gone` / `reused` → `{ pid, ok: true, status }`；`kill` → `{ pid, ok, status: 'kill', ...(error ? { error } : {}), killed }`，取 `kills` 里归属该目标的全部条目（条目带 `root` 字段时按 `root` 归属；不带 `root` 时目标自身按 `pid` 归属、其余后代仅在只有一个 `kill` 目标时归该目标，多 `kill` 目标且后代无 `root` 则抛错），全员 `ok: true` 才算目标 `ok: true`、否则 `error` 取首条失败错误，`killed` = 该目标名下实际杀掉（`ok: true`）的进程数（`skipped` 是读不到启动时刻而未动手的后代，不计入 `killed`）；缺条目或垃圾输出抛错。
  - 击杀脚本的语义（**参考草稿，语法未经真机验证，由任务 10 兜底**；实现时可调整写法，语义不能变）：

```powershell
$ErrorActionPreference = 'Stop'
$targets = @(('<JSON.stringify(targets)>' | ConvertFrom-Json))
$start = @{}
$gp = @(Get-Process -ErrorAction SilentlyContinue)
if ($gp.Count -eq 0) { throw 'Get-Process 没有返回任何进程' }
foreach ($p in $gp) {
  try { $start[([long]$p.Id)] = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } catch {}
}
$children = @{}
foreach ($c in Get-CimInstance Win32_Process) {
  $k = [long]$c.ParentProcessId
  if (-not $children.ContainsKey($k)) { $children[$k] = New-Object System.Collections.ArrayList }
  [void]$children[$k].Add([long]$c.ProcessId)
}
$states = New-Object System.Collections.ArrayList
$kills = New-Object System.Collections.ArrayList
$skipped = New-Object System.Collections.ArrayList
$queue = New-Object System.Collections.Queue
$seen = @{}
foreach ($t in $targets) {
  $targetPid = [long]$t.pid
  $targetStart = [long]$t.startMs
  $s = $start[$targetPid]
  if ($null -eq $s) { [void]$states.Add([ordered]@{ pid = $targetPid; status = 'gone' }); continue }
  if ([long]$s -ne $targetStart) { [void]$states.Add([ordered]@{ pid = $targetPid; status = 'reused' }); continue }
  [void]$states.Add([ordered]@{ pid = $targetPid; status = 'kill' })
  $queue.Enqueue(@{ root = $targetPid; pid = $targetPid; start = $targetStart })
}
while ($queue.Count -gt 0) {
  $n = $queue.Dequeue()
  if ($seen.ContainsKey($n.pid)) { continue }
  $seen[$n.pid] = $true
  $err = $null
  try {
    & taskkill.exe /PID $n.pid /F 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { $err = "exit $LASTEXITCODE" }
  } catch { $err = $_.Exception.Message }
  [void]$kills.Add([ordered]@{ root = $n.root; pid = $n.pid; ok = ($null -eq $err); error = $err })
  $kids = $children[$n.pid]
  if ($null -ne $kids) {
    foreach ($c in $kids) {
      if ($seen.ContainsKey($c)) { continue }
      $cs = $start[$c]
      if ($null -eq $cs) { [void]$skipped.Add($c); continue }
      if ([long]$cs -ge ([long]$n.start - 50)) { $queue.Enqueue(@{ root = $n.root; pid = $c; start = [long]$cs }) }
    }
  }
}
[ordered]@{ states = @($states); kills = @($kills); skipped = @($skipped) } | ConvertTo-Json -Compress -Depth 4
exit 0
```

  注意：`$PID` 是 PowerShell 的只读自动变量，循环变量不要叫 `$pid`。

- [ ] **Step 4: 实现 `OwnershipEngine` 与 `createDefaultOwnershipEngine`**

- 内部状态：`roots`、`observed`、在途快照 Promise、最近一次 `refresh` 的结果、防抖计时器与待清根集合、全局清扫（quit / boot）进行标志。每次状态变化后 `ledger.save`。
- `win-process-view.ts`：`WinProcessView.snapshot(opts?: { fresh?: boolean })`——`fresh: true` 时绕过 `this.inFlight` 直接拍一张，不覆盖也不复用在途快照；缺省行为不变。
- `pickKillTargets`（补任务 2 评审 Minor #3）：跳过「父进程在闭包里」的成员时额外核对父子因果（`parent.startMs !== null && row.startMs >= parent.startMs - CLOCK_SLACK_MS`），与 R-P8 逐跳核对因果的树杀对齐，避免同闭包内有复用父 pid 的新进程时漏选旧子进程。
- `refresh(opts)`：调用 `deps.view.snapshot(opts)`（`fresh: true` 时绕过引擎和视图两层的在途单飞，真正另起一张）；成功后若 `snapshot.takenAt` 不早于已应用的最新开拍时刻，用任务 2 的 `refresh` 替换当前 `this.roots` / `this.observed`（注意不要用 `await` 前的旧副本覆盖期间新登记的根）并落盘；若早于已应用的新快照（并发乱序返回），只对当前状态算一份归属返回，不倒退状态与 `lastSeenAt`；失败清在途后原样抛出。
- `sweep(reason, keys?)`：`reason === 'boot' && keys === undefined` 时在入口先冻结本次清扫的根键集（启动清扫是异步的，绝不能把启动后新登记的活命令纳入清扫并击杀）；随后 `refresh`（失败 → 报告带 `error` 返回，不动状态）→ 范围内有根的 `spawnedAt` 晚于这张快照的开拍时刻时再拍一张 `refresh({ fresh: true })`（在途快照可能早于刚登记的根；整个 sweep 至多两张快照）→ 取范围内 `spawnedAt <= snapshot.takenAt` 的根（仍晚于第二次开拍的新根不参与本次结算，留在台账）→ `pickKillTargets` → `kill`（目标带 `{ pid, startMs }`）→ 逐根按 `RootKey`（不要按裸 `pid`，防止误删同 pid 的新根）结算：该根每个存活成员 `m` 对应的覆盖目标 `t` 须 `ok === true`，且当 `t !== m`（`m` 依赖 `t` 的树杀覆盖）时 `status` 不得为 `gone` / `reused`（否则顶端在快照到击杀之间自行退出 / 被复用导致子树未被杀，须保留该根与观测项交由下拍按 O4 补杀，设计 R-P11）；全部满足（或零成员）才从台账移出该根与观测项。`killed` 计数：`status` 为 `gone` / `reused` 计 `0`，其余 `o.killed ?? (o.ok ? 1 : 0)`。计 `ms`，打一条 `win-process-sweep`，meta 恰好是 `reason / roots / attributed / killed / failed / ms / error` 七个键（无错误时 `error` 键也要显式存在，值为 `undefined`）。`reason: 'boot'` 结束后若已无根，台账清成空。`quit` / `boot` 进行期间取消待跑的防抖计时器并抑制新的 `reapRound`。
- `reapRound(stream)`：取该回合 `kept === false` 的根；没有就直接返回；有则并进待清集合并（重）武装防抖计时器，到点 `sweep('round-end', keys)`，错误只记日志。全局清扫进行中时不排。
- `killRoots(keys)`：直接用最近一次 `refresh` 的结果算目标并击杀；还没有成功的快照时先 `await this.refresh()`。
- `createDefaultOwnershipEngine()`：`new WinProcessView({ run: defaultSnapshotRunner, shell: () => getSandboxState()?.windowsShell ?? 'powershell.exe' })` + kv 台账 + `createTaskKillKiller({ run: defaultSnapshotRunner, shell: 同上, isAlive })`；`isAlive` 用 `process.kill(pid, 0)` 探测；日志走 `../logger`。

- [ ] **Step 5: 跑测试确认通过 + 变异证明**

Run: `cd electron && node scripts/test.mjs tests/sandbox/proc-ledger.test.ts tests/sandbox/win-taskkill.test.ts tests/sandbox/win-process-ownership.test.ts && npx eslint tests/sandbox/proc-ledger.test.ts tests/sandbox/win-taskkill.test.ts tests/sandbox/win-process-ownership.test.ts`
Expected: PASS。
变异证明：把 `sweep` 里「`refresh` 失败就直接返回、不击杀」的守卫去掉，`sweep：快照失败时不击杀` 必须变红；把 `buildKillScript` 里的 `/F` 改成 `/F /T`，`win-taskkill` 的第一个用例必须变红；还原后都转绿。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/sandbox/win-process-view.ts electron/src/main/sandbox/proc-ledger.ts electron/src/main/sandbox/win-taskkill.ts electron/src/main/sandbox/win-process-ownership.ts electron/tests/sandbox/win-process-view.test.ts electron/tests/sandbox/proc-ledger.test.ts electron/tests/sandbox/win-taskkill.test.ts electron/tests/sandbox/win-process-ownership.test.ts
git commit -m "fix: Windows 进程归属引擎（kv 台账、核对身份的击杀器、单飞快照、回合防抖清扫）"
```

---

### Task 4: 线协议——登记带启动时刻、新增退出上报

**Files:**
- Create: `electron/src/main/agent/tools/proc-group-report.ts`（子进程侧，零重依赖）
- Modify: `electron/src/main/agent/tools/shell-tools.ts:402-404`（登记）、`:475`（exit 处理处上报）
- Modify: `electron/src/main/agent/tools/shell-background.ts:340-342`（登记）、`:358-362`（exit 处理处上报）
- Modify: `electron/src/main/sandbox/process-registry.ts:108-115`（`registerFromChildMsg`）
- Test: `electron/tests/agent/tools/proc-group-report.test.ts`（新建）、`electron/tests/sandbox/win-process-registry.test.ts`（新建）

**Interfaces:**
- Consumes: 任务 3 的 `OwnershipEngine`。
- Produces:

```ts
// proc-group-report.ts
export function reportProcGroupRegister(streamSessionId: string, pid: number, spawnCalledAt: number): void   // 发 { type:'proc-group:register', streamSessionId, pgid: pid, spawnCalledAt, spawnedAt: Date.now() }
export function reportProcGroupExit(streamSessionId: string, pid: number): void       // 发 { type:'proc-group:exit', streamSessionId, pgid: pid, exitedAt: Date.now() }
// process-registry.ts
export function __setWinEngineForTest(engine: OwnershipEngine | null): void
export function winEngine(): OwnershipEngine | null   // win32 上惰性建默认引擎；非 win32 只回测试注入的
```

- [ ] **Step 1: 写失败测试**

`electron/tests/agent/tools/proc-group-report.test.ts`：

```ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import { reportProcGroupRegister, reportProcGroupExit } from '../../../src/main/agent/tools/proc-group-report';

type SendFn = (message: unknown) => boolean;
/** 与 tests/setup/forks-ipc-guard.ts 同一种写法：属性替换收集上行消息 */
function stubSend(fn: SendFn): void { (process as { send?: SendFn }).send = fn; }
function restoreSend(): void { (process as { send?: SendFn }).send = undefined; }

describe('proc-group 上报（runtime 子进程 → 主进程）', () => {
  afterEach(restoreSend);

  it('登记消息带 spawnedAt；退出消息带 exitedAt；pid 原样放在 pgid 字段', () => {
    const send = vi.fn<SendFn>(() => true);
    stubSend(send);
    reportProcGroupRegister('s1', 4242, 1000);
    reportProcGroupExit('s1', 4242);
    const [reg, exit] = send.mock.calls.map((c) => c[0]) as Array<Record<string, unknown>>;
    expect(reg).toMatchObject({ type: 'proc-group:register', streamSessionId: 's1', pgid: 4242 });
    expect(reg?.spawnCalledAt).toBe(1000);
    expect(typeof reg?.spawnedAt).toBe('number');
    expect(exit).toMatchObject({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 4242 });
    expect(typeof exit?.exitedAt).toBe('number');
  });

  it('没有 IPC 通道（单测 / 直跑）时静默 no-op', () => {
    expect(() => reportProcGroupRegister('s1', 1, 1000)).not.toThrow();
    expect(() => reportProcGroupExit('s1', 1)).not.toThrow();
  });
});
```

`electron/tests/sandbox/win-process-registry.test.ts`（本任务写文件头、夹具、登记消费与两端契约；任务 5–7 往同一文件追加）：

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { WinProcessRow, WinSnapshot } from '../../src/main/sandbox/win-process-view';
import type { OwnershipEngine } from '../../src/main/sandbox/win-process-ownership';
import { registerFromChildMsg, __registeredForTest, __clearRegistryForTest, __setWinEngineForTest } from '../../src/main/sandbox/process-registry';

/** 进程边界桩：reapProcessGroups 等处的 spawn 不许真起进程（任务 5 起断言它没被调用） */
vi.mock('node:child_process', async (orig) => ({ ...(await orig<typeof import('node:child_process')>()), spawn: vi.fn() }));

const row = (pid: number, ppid: number, startMs: number | null): WinProcessRow => ({ pid, ppid, startMs, name: `p${pid}.exe`, command: `cmd-${pid}` });
const snap = (takenAt: number, rows: WinProcessRow[], listeners?: Map<number, number[]>): WinSnapshot => ({ takenAt, rows: new Map(rows.map((r) => [r.pid, r])), listeners: listeners ?? null });

/** 假引擎：只记录调用；sweep 返回一份零计数报告 */
const fakeEngine = () => ({
  register: vi.fn(), markExited: vi.fn(() => true), setKept: vi.fn(() => true), forgetRoot: vi.fn(),
  keyOfPid: vi.fn((pid: number) => `${pid}:1000`), rootsOfStream: vi.fn(() => []), hasRoots: vi.fn(() => false),
  refresh: vi.fn(), killRoots: vi.fn(), reapRound: vi.fn(),
  sweep: vi.fn(async (reason: string) => ({ reason, roots: 0, attributed: 0, killed: 0, failed: 0, ms: 0 })),
});
type FakeEngine = ReturnType<typeof fakeEngine>;

beforeEach(() => { __clearRegistryForTest(); });
afterEach(() => { __setWinEngineForTest(null); });

describe('registerFromChildMsg（Windows 引擎在场）', () => {
  it('登记：登记表与引擎各记一份，spawnedAt 原样透传', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnCalledAt: 990, spawnedAt: 1000 })).toBe(true);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
    expect(eng.register).toHaveBeenCalledWith({ pid: 42, spawnedAt: 1000, spawnCalledAt: 990, streamSessionId: 's1' });
  });
  it('登记缺 spawnCalledAt / spawnedAt（旧子进程）时：前者按 null、后者按当前时刻补，不丢登记', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    const before = Date.now();
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42 })).toBe(true);
    expect(eng.register).toHaveBeenCalledWith(expect.objectContaining({ pid: 42, streamSessionId: 's1', spawnCalledAt: null, spawnedAt: expect.any(Number) }));
    const at = (eng.register.mock.calls[0] as unknown as [{ spawnedAt: number }])[0].spawnedAt;
    expect(at).toBeGreaterThanOrEqual(before);
  });
  it('退出上报：转给引擎；非法形状返回 false 且不动引擎', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 42, exitedAt: 1500 })).toBe(true);
    expect(eng.markExited).toHaveBeenCalledWith(42, 1500);
    expect(registerFromChildMsg({ type: 'proc-group:exit', streamSessionId: 's1', pgid: 'x', exitedAt: 1500 })).toBe(false);
    expect(eng.markExited).toHaveBeenCalledTimes(1);
  });
});

describe('两端契约（源码读取型锁）', () => {
  const src = (p: string) => fs.readFileSync(path.resolve(__dirname, '../../src/main', p), 'utf8');
  it('两个 spawn 点都经同一个上报模块发登记与退出，不手写消息', () => {
    for (const f of ['agent/tools/shell-tools.ts', 'agent/tools/shell-background.ts']) {
      expect(src(f)).toContain('reportProcGroupRegister(');
      expect(src(f)).toContain('reportProcGroupExit(');
      expect(src(f)).not.toContain("type: 'proc-group:register'");
    }
    const report = src('agent/tools/proc-group-report.ts');
    expect(report).toContain("type: 'proc-group:register'");
    expect(report).toContain("type: 'proc-group:exit'");
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/proc-group-report.test.ts tests/sandbox/win-process-registry.test.ts`
Expected: FAIL（上报模块不存在；`__setWinEngineForTest` 未导出）。

- [ ] **Step 3: 实现上报模块并改两个生产点**

- 新建 `proc-group-report.ts`（只依赖 `node:*`；没有 `process.send` 时静默）。两个 spawn 点在调用 `spawn()` 之前先记下 `const spawnCalledAt = Date.now()`，`spawn()` 返回后立刻 `reportProcGroupRegister(ctx.streamSessionId, child.pid, spawnCalledAt)`（`child.pid` 为 `undefined` 时不上报），在各自的 `child.on('exit', …)` 回调开头 `reportProcGroupExit(ctx.streamSessionId, child.pid)`。其余逻辑（后台命令登记、结果文本）不动。

- [ ] **Step 4: 实现消费端**（`process-registry.ts`）

- 新增 `winEngine()` 与 `__setWinEngineForTest`：测试注入优先；`process.platform === 'win32'` 且未注入时惰性调用 `createDefaultOwnershipEngine()`；其余返回 `null`。
- `registerFromChildMsg`：认 `proc-group:register`（原逻辑 + 可选的 `spawnCalledAt` 与 `spawnedAt`，前者缺省 `null`）与 `proc-group:exit`（新增）；引擎在场时各转一次。两种消息都返回 `true`（已消费），形状不符返回 `false`。

- [ ] **Step 5: 跑测试确认通过，并确认 POSIX 用例一行未改**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/proc-group-report.test.ts tests/sandbox/win-process-registry.test.ts tests/sandbox/process-registry.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-background.test.ts && npx eslint tests/agent/tools/proc-group-report.test.ts tests/sandbox/win-process-registry.test.ts && git diff --stat -- electron/tests/sandbox/process-registry.test.ts`
Expected: PASS；`git diff --stat` 无输出。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/agent/tools/proc-group-report.ts electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/src/main/sandbox/process-registry.ts electron/tests/agent/tools/proc-group-report.test.ts electron/tests/sandbox/win-process-registry.test.ts
git commit -m "fix: 进程登记带启动时刻、新增退出上报（runtime 子进程 → 主进程）"
```

---

### Task 5: 回合收割接引擎

**Files:**
- Modify: `electron/src/main/sandbox/process-registry.ts:76-102`（`reapProcessGroups`）
- Test: `electron/tests/sandbox/win-process-registry.test.ts`（追加）

**Interfaces:**
- Consumes: 任务 3 的 `OwnershipEngine.reapRound`；任务 4 的 `winEngine()`。
- Produces: `reapProcessGroups` 签名不变；引擎在场时把本回合的登记交给引擎，函数同步返回、清扫后台完成。

- [ ] **Step 1: 写失败测试**（追加到 `win-process-registry.test.ts`；文件头补 `import { spawn } from 'node:child_process'` 与 `reapProcessGroups`）

```ts
describe('reapProcessGroups（Windows 引擎在场）', () => {
  it('登记表出清并交给引擎；不再无快照地 spawn taskkill（回归锁 R3）', () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    vi.mocked(spawn).mockClear();
    reapProcessGroups('s1');
    expect(__registeredForTest().has('s1')).toBe(false);
    expect(eng.reapRound).toHaveBeenCalledWith('s1');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('引擎不在场时走原来的路径，登记表照样出清', () => {
    registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
    reapProcessGroups('s1');
    expect(__registeredForTest().has('s1')).toBe(false);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts`
Expected: FAIL——`eng.reapRound` 未被调用。

- [ ] **Step 3: 改 `reapProcessGroups`**

- 取出并删掉该回合的登记集（与现状一致）；`winEngine()` 在场 → `win.reapRound(streamSessionId)` 后直接返回。
- 删掉原来的 `if (process.platform === 'win32') { spawn('taskkill', …) }` 分支；POSIX 分支不动。

- [ ] **Step 4: 跑测试确认通过 + 变异证明**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts tests/sandbox/process-registry.test.ts`
Expected: PASS。
变异证明：把 `win.reapRound(streamSessionId)` 一行注释掉再跑，第一个用例必须变红；还原后确认转绿。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/process-registry.ts electron/tests/sandbox/win-process-registry.test.ts
git commit -m "fix: Windows 回合收割改走归属引擎，不再无快照地 taskkill"
```

---

### Task 6: 三个进程工具接引擎

**Files:**
- Modify: `electron/src/main/sandbox/win-process-ownership.ts`（追加 `WinProcessToolError`）
- Modify: `electron/src/main/sandbox/process-registry.ts`（追加三个异步函数、`__clearRegistryForTest` 同步清 `keptGroups`；`listRoundProcesses` 等原 POSIX 函数不动）
- Modify: `electron/src/main/agent/agent-runner.ts:697-724`（`routeProcessOpToChild` 分派并将 `kill` 零击杀报错转成 `{ ok: false, error }`）
- Modify: `electron/src/main/agent/tools/process-bridge.ts:29,42-45`（导出 `BRIDGE_TIMEOUT_MS = 30_000`，`ProcessKillPayload` 增可选 `error?: string`）
- Modify: `electron/src/main/agent/tools/process-tools.ts:130-134`（部分击杀且带 `res.error` 时透出错误行）
- Test: `electron/tests/sandbox/win-process-registry.test.ts`（追加）、`electron/tests/agent/process-bridge-timeout.test.ts`（新建）

**Interfaces:**
- Consumes: 任务 3 的 `refresh` / `killRoots` / `setKept` / `forgetRoot` / `keyOfPid`；任务 2 的 `attribute` / `rootKeyOf`；`process-registry` 内部的 `groupsByStream`、`keptGroups`、`RoundProcessInfo`、`KillRoundResult`。
- Produces:

```ts
// win-process-ownership.ts
export class WinProcessToolError extends Error {}   // message 即给模型看的中文说明

// process-registry.ts（异步；入参与 POSIX 版一一对应）
export async function listRoundProcessesWin(streamSessionId: string, workspaceId?: string): Promise<RoundProcessInfo[]>
export async function keepRoundProcessWin(streamSessionId: string, workspaceId: string, target: { pgid?: number; pid?: number; port?: number }): Promise<{ ok: true; pgid: number; port?: number } | { ok: false; error: string }>
export async function killRoundProcessWin(streamSessionId: string, target: { pgid?: number; pid?: number; port?: number }, workspaceId?: string): Promise<KillRoundResult>
```

- [ ] **Step 1: 写失败测试**（追加到 `win-process-registry.test.ts`；文件头补 import：`attribute`、`rootKeyOf`，以及三个 `*Win` 函数）

```ts
/** 工具夹具：登记一个根 42（启动于 1000、退出于 1500），引擎的 refresh 返回对给定快照的归属结果 */
function toolEngine(snapshot: WinSnapshot | Error) {
  const eng = fakeEngine();
  const rootRec = { pid: 42, spawnCalledAt: 1000, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };
  const attribution = snapshot instanceof Error ? null : attribute(snapshot, [rootRec], []);
  eng.refresh.mockImplementation(async () => {
    if (snapshot instanceof Error || attribution === null) throw snapshot;
    return { snapshot, attribution };
  });
  eng.keyOfPid.mockImplementation((pid: number) => (pid === 42 ? rootKeyOf(42, 1000) : null));
  __setWinEngineForTest(eng as unknown as OwnershipEngine);
  registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 's1', pgid: 42, spawnedAt: 1000 });
  return eng;
}
const NO_DESCENDANTS = snap(9000, []);

describe('三个进程工具（Windows 引擎在场）', () => {
  it('list：快照失败时不清登记表，抛「无法获取进程信息」而不是「不属于本回合」（回归锁 R3）', async () => {
    toolEngine(new Error('超时'));
    await expect(listRoundProcessesWin('s1', 'ws')).rejects.toThrow(/无法获取进程信息.*超时/);
    expect(__registeredForTest().get('s1')?.has(42)).toBe(true);
  });

  it('list：列出存活成员（实录形态）；成员齐全的组不出清', async () => {
    const eng = toolEngine(snap(9000, [row(500, 42, 1200), row(600, 500, 1300)]));
    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([
      { pgid: 42, members: [{ pid: 500, command: 'cmd-500' }, { pid: 600, command: 'cmd-600' }] },
    ]);
    expect(eng.forgetRoot).not.toHaveBeenCalled();
  });

  it('list：零成员的组出清登记并忘根（快照成功才算「全灭」）', async () => {
    const eng = toolEngine(NO_DESCENDANTS);
    expect(await listRoundProcessesWin('s1', 'ws')).toEqual([]);
    expect(__registeredForTest().has('s1')).toBe(false);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
  });

  it('kill by port：按端口找到根，击杀闭包顶端；killedGroups 按实际击杀计', async () => {
    const eng = toolEngine(snap(9000, [row(500, 42, 1200), row(600, 500, 1300)], new Map([[8080, [600]]])));
    eng.killRoots.mockResolvedValue({ targets: [{ pid: 500, startMs: 1200 }], outcomes: [{ pid: 500, ok: true }] });
    expect(await killRoundProcessWin('s1', { port: 8080 })).toEqual({ killedGroups: 1, refused: [] });
    expect(eng.killRoots).toHaveBeenCalledWith([rootKeyOf(42, 1000)]);
    expect(eng.forgetRoot).toHaveBeenCalledWith(42);
  });

  it('kill：快照拿不到时不击杀、不回报击杀（回归锁 R3）', async () => {
    const eng = toolEngine(new Error('超时'));
    expect(await killRoundProcessWin('s1', { pid: 500 })).toEqual({ killedGroups: 0, refused: [], error: '无法获取进程信息（超时）' });
    expect(eng.killRoots).not.toHaveBeenCalled();
  });

  it('kill：目标已经不在了——零击杀、出清登记，不谎报', async () => {
    const eng = toolEngine(NO_DESCENDANTS);
    expect(await killRoundProcessWin('s1', { pgid: 42 })).toEqual({ killedGroups: 0, refused: [] });
    expect(eng.killRoots).not.toHaveBeenCalled();
    expect(__registeredForTest().has('s1')).toBe(false);
  });

  it('kill：监听端口属于不可归属的进程（如 System，pid 4）时明确拒绝，不崩溃（Review Focus 3）', async () => {
    toolEngine(snap(9000, [row(4, 4, 1)], new Map([[8080, [4]]])));
    const r = await killRoundProcessWin('s1', { port: 8080 });
    expect(r.killedGroups).toBe(0);
    expect(r.refused).toEqual(['端口 8080 的监听进程不属于本回合进程或本工作空间保留服务']);
  });

  it('keep by port：监听进程属于本回合的根 → 成功并标 kept；keep by pgid 免快照', async () => {
    const byPort = toolEngine(snap(9000, [row(600, 42, 1300)], new Map([[8080, [600]]])));
    expect(await keepRoundProcessWin('s1', 'ws', { port: 8080 })).toEqual({ ok: true, pgid: 42, port: 8080 });
    expect(byPort.setKept).toHaveBeenCalledWith(42, true);

    __clearRegistryForTest();
    const byPgid = toolEngine(NO_DESCENDANTS);
    expect(await keepRoundProcessWin('s1', 'ws', { pgid: 42 })).toEqual({ ok: true, pgid: 42 });
    expect(byPgid.refresh).not.toHaveBeenCalled();
  });

  it('越权：别的 workspace 的保留组杀不了', async () => {
    toolEngine(NO_DESCENDANTS);
    await keepRoundProcessWin('s1', 'ws', { pgid: 42 });
    const r = await killRoundProcessWin('s1', { pgid: 42 }, 'ws2');
    expect(r.killedGroups).toBe(0);
    expect(r.refused).toHaveLength(1);
  });
});
```

`electron/tests/agent/process-bridge-timeout.test.ts`：

```ts
import { describe, it, expect } from 'vitest';
import { BRIDGE_TIMEOUT_MS } from '../../src/main/agent/tools/process-bridge';
import { WIN_SNAPSHOT_TIMEOUT_MS } from '../../src/main/sandbox/win-process-view';
import { KILL_SCRIPT_TIMEOUT_MS, EXIT_WAIT_MS } from '../../src/main/sandbox/win-taskkill';

describe('process-bridge 超时（关系锁，附录 A R-P1）', () => {
  it('子进程侧等待 ≥ 主进程侧快照 + 击杀 + 等退出之和', () => {
    expect(BRIDGE_TIMEOUT_MS).toBeGreaterThanOrEqual(WIN_SNAPSHOT_TIMEOUT_MS + KILL_SCRIPT_TIMEOUT_MS + EXIT_WAIT_MS);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts tests/agent/process-bridge-timeout.test.ts`
Expected: FAIL（三个 `*Win` 函数未导出；`BRIDGE_TIMEOUT_MS` 仍是 15000）。

- [ ] **Step 3: 实现**

- 三个函数需要快照时一律 `refresh({ fresh: true })`——工具是模型发起的即时查询，不能共用到一张开拍早于目标登记的在途快照（否则刚起的进程这一拍列不出来，被误报成「不属于本回合」）。
- `listRoundProcessesWin`：`refresh({ fresh: true })`（失败抛 `WinProcessToolError('无法获取进程信息（…）')`）→ 对本回合登记的每个 pid 与本 workspace 的保留组各出一行（`members` 取归属结果里属于该根的存活进程，带命令行；保留组带 `kept: true` 与 `port`）→ 零成员的出清登记表 / 保留表并 `forgetRoot`。
- `killRoundProcessWin`：按 `pgid` / `pid` / `port` 解析出授权的根（`pgid` 直接查登记表与保留表；`pid` 查归属；`port` 先查监听表再查归属；注意 `listeners === null` 报 `无法获取进程信息（端口监听信息不可用）`，目标行 `startMs === null` 或监听 pid 不在进程表且无其他授权监听匹配时报 `无法获取进程信息（…）` 而非「不属于本回合」）→ 根在归属结果里没有存活成员时不调 `killRoots`，直接出清登记（零击杀）；否则 `killRoots` → `killedGroups` 按「发出了击杀的根」计 → 击杀全部成功且按 R-P11 确认无「覆盖活后代的顶端目标回报 `gone`/`reused`」的根出清登记并 `forgetRoot`（未清完的根保留登记并带出 `error`）。快照或 `killRoots` 失败 → `{ killedGroups: 0, refused, error: '无法获取进程信息（…）' }`。授权口径与 POSIX 版一致：本回合登记 ∪ 同 workspace 保留组；不可归属的监听进程的拒绝文案见测试。
- `keepRoundProcessWin`：`pgid` 路径不拍快照（与 POSIX 版相同）；`pid` / `port` 路径先 `refresh({ fresh: true })`（快照失败 / `listeners === null` / 目标行 `startMs === null` 返回 `{ ok: false, error: '无法获取进程信息（…）' }`）。成功后登记表 → 保留表、`setKept(pid, true)`；上限与越权文案沿用 POSIX 版的现成字符串。
- `routeProcessOpToChild`：三处改成 `winEngine() ? await xxxWin(…) : xxx(…)`；`kill` 分支若 `res.error && res.killedGroups === 0` 则 `outcome = { ok: false, error: res.error }`（否则 `process-tools.ts` 会把报错吞成「已终止 0 个进程组」），部分击杀带 `res.error` 时透传给 `process-tools.ts` 输出错误行。
- `export const BRIDGE_TIMEOUT_MS = 30_000`。`__clearRegistryForTest()` 同步 `keptGroups.clear()` 防单测跨用例污染。

- [ ] **Step 4: 跑测试确认通过 + 变异证明**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts tests/agent/process-bridge-timeout.test.ts tests/sandbox/process-registry.test.ts tests/agent/agent-runner.test.ts && npx eslint tests/sandbox/win-process-registry.test.ts tests/agent/process-bridge-timeout.test.ts`
Expected: PASS。
变异证明：把 `listRoundProcessesWin` 里「快照失败不清表」的保护去掉（失败时也执行出清），`list：快照失败时不清登记表` 必须变红；还原。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/win-process-ownership.ts electron/src/main/sandbox/process-registry.ts electron/src/main/agent/agent-runner.ts electron/src/main/agent/tools/process-bridge.ts electron/tests/sandbox/win-process-registry.test.ts electron/tests/agent/process-bridge-timeout.test.ts
git commit -m "fix: Windows 上接通 process_list / process_keep / process_kill（按端口、pid、pgid）"
```

---

### Task 7: 启动清扫

**Files:**
- Modify: `electron/src/main/sandbox/process-registry.ts:368-369`（`sweepTaggedOrphans` 开头）
- Test: `electron/tests/sandbox/win-process-registry.test.ts`（追加）

**Interfaces:**
- Consumes: `winEngine().sweep('boot')`。
- Produces: `sweepTaggedOrphans` 签名与返回形状不变；引擎在场时异步发起启动清扫，同步返回 `{ scanned: 0, killed: 0 }`（结果由引擎自己记日志）。

- [ ] **Step 1: 写失败测试**（追加；文件头补 `sweepTaggedOrphans`）

```ts
describe('sweepTaggedOrphans（Windows 引擎在场）', () => {
  it('引擎在场：异步发起 boot 清扫并返回零计数，不抛', async () => {
    const eng = fakeEngine();
    __setWinEngineForTest(eng as unknown as OwnershipEngine);
    expect(sweepTaggedOrphans(['/tmp/ws'])).toEqual({ scanned: 0, killed: 0 });
    await vi.waitFor(() => expect(eng.sweep).toHaveBeenCalledWith('boot'));
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts`
Expected: FAIL——在 macOS 上现状走 POSIX 路径（跑了真的 `ps`），`eng.sweep` 未被调用。

- [ ] **Step 3: 改 `sweepTaggedOrphans` 开头**

- 在原来的 `if (process.platform === 'win32') return …` **之前**加：引擎在场 → `void win.sweep('boot').catch(() => undefined)`，返回 `{ scanned: 0, killed: 0 }`。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-registry.test.ts tests/sandbox/process-registry.test.ts`
Expected: PASS（POSIX 的三个 `sweepTaggedOrphans` 用例不受影响）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/process-registry.ts electron/tests/sandbox/win-process-registry.test.ts
git commit -m "fix: Windows 启动清扫改走归属引擎（按台账回收上一轮残留）"
```

---

### Task 8: 退出序列

**Files:**
- Create: `electron/src/main/quit-sequence.ts`
- Modify: `electron/src/main/files/file-io/index.ts:48-62`（导出 `closeFileIoForQuit`）
- Modify: `electron/src/main/index.ts:348-357`（`before-quit` 接线）
- Test: `electron/tests/quit-sequence.test.ts`（新建）；核对 `electron/tests/single-instance.test.ts`

**Interfaces:**
- Consumes: 任务 3 的 `OwnershipEngine.sweep('quit')`（经 `winEngine()`）。
- Produces:

```ts
export interface QuitStep { name: string; run: () => Promise<void>; timeoutMs?: number }
export interface QuitSequenceReport { completed: string[]; timedOut: string[]; skipped: string[]; exceededBudget: boolean; totalMs: number }
export const QUIT_BUDGET_MS = 15000
export const PLUGIN_STOP_TIMEOUT_MS = 3000
export const WIN_SWEEP_VERIFY_MIN_REMAIN_MS = 6000
export async function runQuitSequence(steps: QuitStep[], opts: { budgetMs: number; now?: () => number }): Promise<QuitSequenceReport>   // 永不 reject
export interface QuitHandlerDeps { run: () => Promise<QuitSequenceReport>; quit: () => void; exitNow: () => void }
export function createQuitHandler(deps: QuitHandlerDeps): (event: { preventDefault(): void }) => void
export function winSweepTwice(engine: OwnershipEngine, opts: { budgetMs: number; thresholdMs?: number; now?: () => number }): Promise<SweepReport>
// file-io/index.ts
export function closeFileIoForQuit(): void   // 关 worker + 清单例；will-quit 与预算回退共用
```

- [ ] **Step 1: 写失败测试** `electron/tests/quit-sequence.test.ts`

```ts
import { describe, it, expect, vi, afterEach } from 'vitest';
import { runQuitSequence, createQuitHandler, winSweepTwice, type QuitStep, type QuitSequenceReport } from '../../src/main/quit-sequence';
import type { OwnershipEngine, SweepReport } from '../../src/main/sandbox/win-process-ownership';

afterEach(() => vi.useRealTimers());

/** 造一个耗时 ms 的步骤（计时器走假计时器） */
const slow = (name: string, ms: number, timeoutMs?: number): QuitStep => ({ name, timeoutMs, run: () => new Promise<void>((r) => setTimeout(r, ms)) });
/** 推进假计时器后取报告——runQuitSequence 的每一步都要靠它走完 */
async function run(steps: QuitStep[], budgetMs: number, advanceMs = 10_000): Promise<QuitSequenceReport> {
  vi.useFakeTimers();
  const p = runQuitSequence(steps, { budgetMs });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return p;
}

describe('runQuitSequence', () => {
  it('全部完成：completed 依序三步，不超预算', async () => {
    const r = await run([slow('a', 10), slow('b', 10), slow('c', 10)], 1000);
    expect(r.completed).toEqual(['a', 'b', 'c']);
    expect(r.exceededBudget).toBe(false);
  });
  it('某步超时：记入 timedOut，后续步照常执行，超预算', async () => {
    const r = await run([slow('a', 10), slow('b', 500, 50), slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['a', 'c'], timedOut: ['b'], skipped: [], exceededBudget: true });
  });
  it('预算耗尽：正在跑的步超时、剩下的步不启动进 skipped', async () => {
    // a 用 400；b 没有自己的上限 → 只受剩余预算（600）约束；预算到点时 b 没跑完，c 不启动
    const r = await run([slow('a', 400), slow('b', 700), slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['a'], timedOut: ['b'], skipped: ['c'], exceededBudget: true });
  });
  it('步骤抛错视同超时：记录后继续，序列不中断', async () => {
    const boom: QuitStep = { name: 'boom', run: () => Promise.reject(new Error('x')) };
    const r = await run([boom, slow('c', 10)], 1000);
    expect(r).toMatchObject({ completed: ['c'], timedOut: ['boom'], exceededBudget: true });
  });
  it('空步骤表：立即完成', async () => {
    const r = await run([], 1000);
    expect(r).toMatchObject({ completed: [], exceededBudget: false });
  });
});

describe('createQuitHandler（before-quit 的三态：idle / running / done）', () => {
  function mk(report: Partial<QuitSequenceReport> = {}) {
    const deps = { run: vi.fn(async (): Promise<QuitSequenceReport> => ({ completed: [], timedOut: [], skipped: [], exceededBudget: false, totalMs: 0, ...report })), quit: vi.fn(), exitNow: vi.fn() };
    return { deps, handler: createQuitHandler(deps) };
  }
  const ev = () => ({ preventDefault: vi.fn() });

  it('首次触发：preventDefault 并启动序列；完成后 quit，exitNow 不调', async () => {
    const { deps, handler } = mk();
    const e = ev();
    handler(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    expect(deps.exitNow).not.toHaveBeenCalled();
  });
  it('序列进行中再次触发：吞掉——也 preventDefault，但不重复启动', async () => {
    const { deps, handler } = mk();
    handler(ev());
    const second = ev();
    handler(second);
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    expect(deps.run).toHaveBeenCalledTimes(1);
  });
  it('序列完成后再次触发：不 preventDefault（放行，走完整退出流程）', async () => {
    const { deps, handler } = mk();
    handler(ev());
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
    const again = ev();
    handler(again);
    expect(again.preventDefault).not.toHaveBeenCalled();
  });
  it('超预算：exitNow 被调一次，quit 不调', async () => {
    const { deps, handler } = mk({ exceededBudget: true });
    handler(ev());
    await vi.waitFor(() => expect(deps.exitNow).toHaveBeenCalledTimes(1));
    expect(deps.quit).not.toHaveBeenCalled();
  });
  it('run 抛错（防御）：仍然 quit，不许卡死不退出', async () => {
    const deps = { run: vi.fn(async () => { throw new Error('x'); }), quit: vi.fn(), exitNow: vi.fn() };
    createQuitHandler(deps)(ev());
    await vi.waitFor(() => expect(deps.quit).toHaveBeenCalledTimes(1));
  });
});

describe('winSweepTwice（退出的第 3 步）', () => {
  const report: SweepReport = { reason: 'quit', roots: 0, attributed: 0, killed: 0, failed: 0, ms: 0 };
  function mkEngine() {
    return { sweep: vi.fn(async () => report) } as unknown as OwnershipEngine;
  }
  it('第一次之后剩余仍 ≥ 6000ms → 再复核一次，返回第二次的报告', async () => {
    const eng = mkEngine();
    await winSweepTwice(eng, { budgetMs: 15000, now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(1000) });
    expect(eng.sweep).toHaveBeenCalledTimes(2);
  });
  it('剩余不足 6000ms → 只扫一次', async () => {
    const eng = mkEngine();
    await winSweepTwice(eng, { budgetMs: 15000, now: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(10000) });
    expect(eng.sweep).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/quit-sequence.test.ts`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 `quit-sequence.ts`**

- `runQuitSequence`：逐步执行，每步 `Promise.race([step.run(), 计时器])`，计时器取 `min(step.timeoutMs ?? 剩余, 剩余)`；超时或抛错的步记入 `timedOut`（带 warn 日志）后继续；剩余 ≤ 0 时后面的步直接进 `skipped`；`exceededBudget = timedOut.length > 0 || skipped.length > 0`。任何情况下都 resolve；计时器 `unref()`。
- `createQuitHandler`：idle → `preventDefault()` 并启动序列，`finally` 后进 done；running → 只 `preventDefault()`；done → 什么都不做。序列完成：`exceededBudget` → `exitNow()`，否则 `quit()`；`run` 抛错 → `quit()`。
- `winSweepTwice`：`t0 = now()`；`r1 = await engine.sweep('quit')`；`budgetMs − (now() − t0) ≥ thresholdMs` 则返回第二次 `sweep('quit')` 的报告，否则返回 `r1`。

- [ ] **Step 4: 接线**

- `file-io/index.ts`：把 `will-quit` 回调里的两行抽成 `closeFileIoForQuit()`，回调改调它。
- `index.ts`：`before-quit` 的同步处理器换成 `createQuitHandler({ run, quit: () => app.quit(), exitNow: () => { closeFileIoForQuit(); app.exit(0); } })`。`run` 里的步骤按序：
  1. `stop-runtimes`（无独立上限，受剩余预算约束）：现有的同步调用原样保留——先发出 `stopAllPluginServices().catch(() => undefined)` 存下 Promise（不等待），再 `destroyAllTaskDrivenRuntimes()`、`destroyRouterService()`、`stopTaskRuntime()`、`stopHub()`、`stopOAuthLifecycle()`。
  2. `plugin-services`（`timeoutMs: PLUGIN_STOP_TIMEOUT_MS`）：等第 1 步存下的 Promise。
  3. `win-sweep`（仅 `winEngine()` 在场时加入）：`winSweepTwice(win, { budgetMs: QUIT_BUDGET_MS })` 后返回 `void`。
- 核对 `browser/boot.ts:138` 的 `before-quit → manager.disposeAll()`：序列完成后会再触发一次 `before-quit`，它要跑第二遍。读码确认幂等；不幂等就在序列第 1 步里显式调用一次并解绑那监听，同时补一条单测锁住「第二次 `before-quit` 不再销毁第二遍」。

- [ ] **Step 5: 跑测试确认通过，并核对 `single-instance`**

Run: `cd electron && node scripts/test.mjs tests/quit-sequence.test.ts tests/single-instance.test.ts tests/files/file-io/index.test.ts && npx eslint tests/quit-sequence.test.ts`
Expected: PASS。`tests/single-instance.test.ts` 用 `vi.mock` 桩掉 `index.ts` 的全部 boot 依赖——如果因为 `index.ts` 新增的 import 而变红，按该文件既有写法把 `files/file-io` 加进 mock 清单，不改断言。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/quit-sequence.ts electron/src/main/files/file-io/index.ts electron/src/main/index.ts electron/tests/quit-sequence.test.ts electron/tests/single-instance.test.ts
git commit -m "fix: 退出改为有预算的异步序列，Windows 退出时清扫 agent 启动的全部进程"
```

---

### Task 9: runtime 子进程在 IPC 断开时收尾退出

**Files:**
- Create: `electron/src/main/agent/tools/disconnect-exit.ts`（子进程侧）
- Modify: `electron/src/main/agent/tools/background-tasks.ts:148-159`（新增 `listAllBgCommands`）
- Modify: `electron/src/main/agent/tools/shell-background.ts:201-215`（新增 `killProcessGroupSync`）
- Modify: `electron/src/main/agent/runtime-entry.ts:641-656`（`main()` 里注册 `disconnect`）
- Test: `electron/tests/agent/disconnect-exit.test.ts`（新建）、`electron/tests/agent/runtime-disconnect-exit-fork.test.ts`（新建）

**Interfaces:**
- Produces:

```ts
// background-tasks.ts
export function listAllBgCommands(): BgCommand[]          // 全部流的命令（不动表）
// shell-background.ts
export function killProcessGroupSync(pid: number, timeoutMs: number): void   // POSIX：kill(-pid, 'SIGKILL')，失败降级杀 pid；win32：spawnSync taskkill /PID /T /F（带 timeout）
// disconnect-exit.ts
export const DISCONNECT_CLEANUP_BUDGET_MS = 3000
export interface DisconnectExitDeps { listAll: () => Array<{ pgid: number | null }>; killByPid: (pid: number) => void; exit: (code: number) => void; now?: () => number }
export function createDisconnectHandler(deps: DisconnectExitDeps): () => void
```

- [ ] **Step 1: 写失败测试**

`electron/tests/agent/disconnect-exit.test.ts`：

```ts
import { describe, it, expect, vi } from 'vitest';
import { createDisconnectHandler, DISCONNECT_CLEANUP_BUDGET_MS } from '../../src/main/agent/tools/disconnect-exit';

describe('createDisconnectHandler（主进程没了）', () => {
  it('先杀掉自己登记的全部后台命令（跳过没有 pid 的），再退出；杀的过程抛错也不挡退出', () => {
    const killByPid = vi.fn((pid: number) => { if (pid === 7) throw new Error('已退出'); });
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [{ pgid: 5 }, { pgid: null }, { pgid: 7 }], killByPid, exit })();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([5, 7]);
    expect(exit).toHaveBeenCalledWith(0);
  });
  it('没有后台命令时直接退出', () => {
    const killByPid = vi.fn();
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [], killByPid, exit })();
    expect(killByPid).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });
  it('总预算用完后不再杀，直接退出', () => {
    let t = 0;
    const killByPid = vi.fn(() => { t += DISCONNECT_CLEANUP_BUDGET_MS; });
    const exit = vi.fn();
    createDisconnectHandler({ listAll: () => [{ pgid: 1 }, { pgid: 2 }, { pgid: 3 }], killByPid, exit, now: () => t })();
    expect(killByPid.mock.calls.map((c) => c[0])).toEqual([1]);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
```

`electron/tests/agent/runtime-disconnect-exit-fork.test.ts`（fork 级，依赖 `electron/dist`；夹具照 `tests/agent/runtime-boot-handshake-fork.test.ts`：临时 `AP_USER_DATA_DIR` + `runMigrations`、`__setRuntimeEntryPathForTest(DIST_ENTRY)`、最小 `AgentRuntimeOpts` 与本地回一帧合法补全的 LLM 端点）：

```ts
const DIST_ENTRY = path.join(__dirname, '../../dist/main/agent/runtime-entry.js');
describe.skipIf(!fs.existsSync(DIST_ENTRY))('runtime 子进程在 IPC 断开后退出（真实 fork dist 产物）', () => {
  it('主进程断开 IPC 通道后，子进程在 5 秒内以 0 退出', async () => {
    const rt = await spawnForAgent({ assignmentId: 'a1', runtimeConfig: opts, onExit: () => undefined, onChunk: () => undefined });
    const exited = new Promise<number | null>((resolve) => rt.child.once('exit', (code) => resolve(code)));
    rt.child.disconnect();
    await expect(exited).resolves.toBe(0);   // vitest 默认 5 秒超时即失败
  }, 8000);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && npx pnpm@9.0.0 build && node scripts/test.mjs tests/agent/disconnect-exit.test.ts tests/agent/runtime-disconnect-exit-fork.test.ts`
Expected: FAIL（单元测试：模块不存在；fork 测试：`disconnect` 之后子进程不退出，用例超时）。

- [ ] **Step 3: 实现**

- `listAllBgCommands`：遍历模块级的流表，拍平返回。
- `killProcessGroupSync`：见 Interfaces；`killProcessGroup(child)` 保持不动。
- `createDisconnectHandler`：按 `now()` 计总耗时，超过 `DISCONNECT_CLEANUP_BUDGET_MS` 就不再杀；每个 pid 的 `killByPid` 包 try/catch；最后 `exit(0)`。
- `runtime-entry.ts` 的 `main()`：在 `if (hasChildIpcChannel()) { … }` 块里注册 `process.on('disconnect', createDisconnectHandler({ listAll: listAllBgCommands, killByPid: (pid) => killProcessGroupSync(pid, DISCONNECT_CLEANUP_BUDGET_MS), exit: (code) => process.exit(code) }))`。注释写明：主进程被强杀或崩溃时自己收尾，保留的服务也收（设计 D11）。

- [ ] **Step 4: 跑测试确认通过 + 变异证明**

Run: `cd electron && node scripts/test.mjs tests/agent/disconnect-exit.test.ts tests/agent/runtime-disconnect-exit-fork.test.ts tests/agent/runtime-boot-handshake-fork.test.ts tests/agent/tools/background-tasks.test.ts tests/agent/tools/shell-background.test.ts && npx eslint tests/agent/disconnect-exit.test.ts tests/agent/runtime-disconnect-exit-fork.test.ts`
Expected: PASS。
变异证明：注释掉 `main()` 里注册 `disconnect` 的那一行，重新 build 后 fork 用例必须变红；还原后确认转绿。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/tools/disconnect-exit.ts electron/src/main/agent/tools/background-tasks.ts electron/src/main/agent/tools/shell-background.ts electron/src/main/agent/runtime-entry.ts electron/tests/agent/disconnect-exit.test.ts electron/tests/agent/runtime-disconnect-exit-fork.test.ts
git commit -m "fix: runtime 子进程在 IPC 断开时收掉自己的后台命令并退出"
```

---

### Task 10: 真 PowerShell 的平台集成测试

**Files:**
- Test: `electron/tests/sandbox/win-process-view.win32.test.ts`（新建；整文件 `describe.skipIf(process.platform !== 'win32')`，在 macOS 上整组跳过）

**Interfaces:**
- Consumes: 任务 1 的 `WinProcessView` / `defaultSnapshotRunner` / `parseWinSnapshot`；任务 2 的 `attribute`；任务 3 的 `createTaskKillKiller`（目标带 pid + 启动时刻）。

- [ ] **Step 1: 写测试**

```ts
import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { WinProcessView, defaultSnapshotRunner } from '../../src/main/sandbox/win-process-view';
import { attribute, IDENTITY_TOLERANCE_MS, type RootRecord } from '../../src/main/sandbox/win-process-ownership';
import { createTaskKillKiller } from '../../src/main/sandbox/win-taskkill';
import { detectWindowsShell } from '../../src/main/sandbox/windows';
import type { CmdRunner } from '../../src/main/sandbox/probe';

const runner: CmdRunner = (cmd, args) => defaultSnapshotRunner(cmd, args, 10_000);
const shellOf = (): Promise<string> => detectWindowsShell(runner);
/** 起一个 PowerShell 跑完给定命令就退出——PowerShell 启动要几百毫秒到几秒，不能用 spawnSync */
const spawnBridge = (shell: string, command: string): ChildProcess =>
  spawn(shell, ['-NoProfile', '-NonInteractive', '-Command', command], { stdio: 'ignore', windowsHide: true });
const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const leftover: number[] = [];
afterEach(() => { for (const pid of leftover) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); leftover.length = 0; });

describe.skipIf(process.platform !== 'win32')('真 PowerShell（Windows CI 上才跑）', () => {
  it('快照里有当前进程，启动时刻合理、命令行非空', async () => {
    const shell = await shellOf();
    const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
    const me = (await view.snapshot()).rows.get(process.pid);
    expect(me).toBeDefined();
    expect(me?.startMs).not.toBeNull();
    expect(me!.startMs!).toBeLessThanOrEqual(Date.now());
    expect(me!.startMs!).toBeGreaterThan(Date.now() - 3_600_000);
    expect(me?.name?.toLowerCase()).toMatch(/^(electron|node|momo).*\.exe$/);
  }, 60_000);
  it('监听端口表能查到本测试起的 TCP 监听', async () => {
    const srv = http.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const port = (srv.address() as { port: number }).port;
      const shell = await shellOf();
      const s = await new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell }).snapshot();
      expect(s.listeners).not.toBeNull();
      expect(s.listeners!.get(port)).toContain(process.pid);
    } finally { await new Promise<void>((r) => srv.close(() => r())); }
  }, 60_000);
  it('实录形态：shell 退出后留下的后代能被认出并杀掉', async () => {
    const shell = await shellOf();
    const startedAt = Date.now();
    // 让 PowerShell 起一个会活一分钟的 ping 再自己退出——ping 的父进程就是这个 PowerShell
    const child = spawnBridge(shell, "Start-Process ping -ArgumentList '-n 60 127.0.0.1' -WindowStyle Hidden");
    await new Promise((r) => child.once('exit', r));
    const exitedAt = Date.now();
    const view = new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell });
    const s = await view.snapshot();
    const ping = [...s.rows.values()].find((p) => p.ppid === child.pid);
    expect(ping).toBeDefined();
    leftover.push(ping!.pid);
    // 调用与返回都夹在 startedAt 与 exitedAt 之间：spawnCalledAt 取前者，spawnedAt 取后者（根已退出，只走 O3）
    const rootRec: RootRecord = { pid: child.pid!, spawnCalledAt: startedAt, spawnedAt: exitedAt, exitedAt, lastSeenAt: null, streamSessionId: 's', kept: false };
    const a = attribute(s, [rootRec], []);
    expect(a.rootOf.get(ping!.pid)).toBeDefined();
    const [out] = await createTaskKillKiller({ run: defaultSnapshotRunner, shell: () => shell, isAlive })([{ pid: ping!.pid, startMs: ping!.startMs! }]);
    expect(out).toMatchObject({ pid: ping!.pid, ok: true, status: 'kill' });
    expect(isAlive(ping!.pid)).toBe(false);
  }, 60_000);

  it('击杀前核对身份：启动时刻对不上的目标不动（拿本测试进程自己的 pid 冒充目标）', async () => {
    const shell = await shellOf();
    const [out] = await createTaskKillKiller({ run: defaultSnapshotRunner, shell: () => shell, isAlive })([{ pid: process.pid, startMs: 1 }]);
    expect(out).toMatchObject({ pid: process.pid, ok: true, status: 'reused' });   // 目标已不在或 pid 已被别的进程占用：没有东西可杀，也不去杀
    expect(isAlive(process.pid)).toBe(true);
  }, 60_000);

  it('L3 形态：中间启动器一闪而过，它拉起的进程不被认领（回归锁）', async () => {
    const shell = await shellOf();
    const startedAt = Date.now();
    const child = spawnBridge(shell, 'cmd /c start /b ping -n 60 127.0.0.1');
    await new Promise((r) => child.once('exit', r));
    const s = await new WinProcessView({ run: defaultSnapshotRunner, shell: () => shell }).snapshot();
    const ping = [...s.rows.values()].find((p) => p.name.toLowerCase() === 'ping.exe' && (p.startMs ?? 0) >= startedAt - IDENTITY_TOLERANCE_MS);
    expect(ping).toBeDefined();                 // 服务确实被甩出去了
    leftover.push(ping!.pid);
    expect(ping?.ppid).not.toBe(child.pid);     // 父进程是那个一闪而过的 cmd，不是登记的 shell
    const rootRec: RootRecord = { pid: child.pid!, spawnCalledAt: startedAt, spawnedAt: startedAt, exitedAt: Date.now(), lastSeenAt: null, streamSessionId: 's', kept: false };
    expect(attribute(s, [rootRec], []).rootOf.has(ping!.pid)).toBe(false);
  }, 60_000);
});
```

另补以下 Windows 真机未验证点断言（来自任务 1 与任务 3 评审指针，同一文件内追加在 `describe.skipIf(process.platform !== 'win32')` 下）：
- **PS 5.1 / PS 7 原始 JSON 与 System（pid 4）**：直接经 `defaultSnapshotRunner` 跑 `buildWindowsCommandLine(buildSnapshotScript())`（覆盖 `powershell.exe`，若 `pwsh.exe` 可用也覆盖），断言原始输出可 `JSON.parse`、`Array.isArray(raw.processes)` 为 true、输出字节数小于 `10 * 1024 * 1024`（`maxBuffer`）、`rows.get(4)?.startMs === null`（若存在 pid 4 System 进程）；并在同一用例里各计时 3 次（含冷启动）验证单次耗时小于 `WIN_SNAPSHOT_TIMEOUT_MS`。
- **新进程启动时刻与本机时钟对齐（非 UTC 时区核验）**：现起一个子进程，校验快照里该进程的 `startMs` 与启动前后的 `Date.now()` 偏差在 `IDENTITY_TOLERANCE_MS` 内（若 CIM/StartTime 时区错位会差数小时直接爆红）。
- **真实失败 stderr**：跑一条确定非零退出的脚本（如 `throw 'boom'`），校验 `WinProcessView` 抛出 `WinSnapshotError('exit', ...)` 且错误消息不含 `#< CLIXML` 残片。
- **多目标击杀（PS 5.1 `@((...))` 实测，任务 3 Critical #1 兜底）**：对 `powershell.exe`（及可用的 `pwsh.exe`）单次 `createTaskKillKiller` 调用同时传入 2 个及以上目标（如 2 个现起的 `ping` + 1 个拿 `process.pid` 冒充的 `startMs: 1` 假目标），断言一次调用精准杀掉两个 `ping`（`status: 'kill', ok: true`）且 `process.pid` 报 `status: 'reused', ok: true` 并保持存活。

- [ ] **Step 2: 在 macOS 上确认整组跳过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-view.win32.test.ts && npx eslint tests/sandbox/win-process-view.win32.test.ts`
Expected: 全部用例 skipped，汇总行记下 skipped 数；eslint 零报错。

- [ ] **Step 3: Windows 上实跑**

本机是 macOS 时由 Windows CI 代跑：推分支后看 Checks 工作流的 Windows 单测步（注意它目前是 `continue-on-error`，红了不会阻塞合并，必须人工看结果）。有 Windows 机器时本地跑：

Run: `cd electron && node scripts/test.mjs tests/sandbox/win-process-view.win32.test.ts`
Expected: 5 个用例 PASS。

- [ ] **Step 4: 提交**

```bash
git add electron/tests/sandbox/win-process-view.win32.test.ts
git commit -m "test: Windows 真 PowerShell 的进程快照与归属集成测试"
```

---

### Task 11: 文档、矩阵回填与全量门禁

**Files:**
- Modify: `AGENTS.md`、`CHANGELOG.md`、`docs/specs/2026-12-07-bash-background-tasks-design.md`（§9）、`docs/specs/2026-09-12-windows-platform-design.md`、`.omo/feature-matrices/2026-12-11-windows-process-ownership.md`（W5）

- [ ] **Step 1: 文档**

- `AGENTS.md`：动笔前先 `git status` 确认没有别的会话的在途修改（它常被并行编辑）；只追加、不改写既有行。四处：①「项目概述」加一条本次分支的条目（分支名、设计与其附录 A、计划、矩阵路径、Windows 真机验收待负责人执行）；②「架构关键点」加一条「Windows 进程归属」——取舍一句话「登记的 shell 是根，按父 pid 链加创建时刻认后代，判不出就不杀」，列四个消费点、台账、退出序列、`disconnect` 收尾，并写明反目标（按镜像名杀进程、快照失败当空结果、日志记命令行、给归属规则加宽限窗）；③「常见陷阱」加一行：Windows 上 `ps` / `lsof` 不存在，平台专属命令只能经 `process-registry` 的引擎分派进入；④「关键文档」加设计与计划两行。
- `CHANGELOG.md`「未发布」小节顶部加一条：问题现象、改了什么、已知限制 L3–L10 各一句、升级后第一次需手工清残留。
- 两份现行设计就地加注：bash 后台设计 §9 的「Windows 探不了进程组」后补「主进程侧自 2026-12-11 起由归属引擎解决，见 `2026-12-11-windows-process-ownership-design.md`」；Windows 平台化设计的进程回收小节同法。
- 矩阵 W5：26 行逐格回填证据（测试名 / 日志行）。

- [ ] **Step 2: 全量门禁（两个 workspace 依次各跑一遍）**

Run:
```bash
npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
cd electron && npx pnpm@9.0.0 build && node scripts/test.mjs
cd renderer && npx pnpm@9.0.0 vitest run
```
Expected: 全绿。把两个汇总行的文件数与用例数记到 `.superpowers/sdd/2026-12-11-windows-process-ownership/progress.md`，与 `AGENTS.md` 陷阱表里最新一条基线比较：renderer 应不变；electron 的文件数与用例数净增应当等于本计划新增的测试。

- [ ] **Step 3: 核对隔离与构建产物**

Run: `ls -la ~/.momo-studio/state.db-wal 2>/dev/null; git status --short`
Expected: 跑测试前后 `state.db-wal` 的修改时间不变（夹具没有写进用户真实库）；`git status` 里没有不该提交的产物。

- [ ] **Step 4: 提交**

```bash
git add AGENTS.md CHANGELOG.md docs/specs/2026-12-07-bash-background-tasks-design.md docs/specs/2026-09-12-windows-platform-design.md
git commit -m "docs: Windows 进程归属——设计加注、AGENTS 要点与陷阱、CHANGELOG"
```

- [ ] **Step 5: 交接说明**

在 SDD 台账里写下给负责人的交接：Windows 真机验收清单见设计 §8.4（S1–S7）；本批没有动版本号；`.omo/feature-matrices/2026-12-11-windows-process-ownership.md` 已回填（目录 gitignored，在 worktree 里执行时收尾拷回主检出）。

## 执行期修订（以 SDD 台账 `.superpowers/sdd/2026-12-11-windows-process-ownership/progress.md` 为准）

- 任务 1：调用形态不带 `-ExecutionPolicy Bypass`（原 Step 3 写错，以 Step 1 的测试为准）。
- 任务 2：归属规则 O1 / O2 / O3 的余量改为单向，新增常量 `CLOCK_SLACK_MS = 50`；两个根同时命中同一行时都不认（设计附录 A 的 R-P5、R-P6）。
- 执行顺序：任务 10 提前到任务 3 之后执行（它只依赖任务 1–3），其余顺序不变。
- 任务 2：根只参与「开拍不早于它登记」的快照的判定（设计 §5.4 前提、R-P7）；任务书的 O1 / O2 用例改用开拍不早于登记的快照，并新增一条前提用例。
- 任务 3：击杀器改为「核对身份 + 逐跳核对因果的树杀」，一次 PowerShell 调用完成，不用 `taskkill /T`（设计 §5.6、D18、R-P8）；`KillTarget { pid, startMs }` 取代裸 pid，`TASKKILL_TIMEOUT_MS` 改为 `KILL_SCRIPT_TIMEOUT_MS = 15000`；任务 6 的关系锁与任务 10 的击杀用例随之调整。
- 任务 2：另四条用例（O3、O5、两条 O6）的快照同样改成开拍不早于登记（第一轮订正只改了四条，漏了这四条）。
- 任务 3 / 6：`refresh({ fresh: true })`——工具不共用早于目标登记的在途快照；`sweep` 遇到晚于快照开拍才登记的根再拍一张（至多两张）。
- 任务 2 / 3 / 4：直接子进程窗口的下侧改用「调用 `spawn()` 之前」的时刻 `spawnCalledAt`（设计 R-P9）；`RootRecord` 多一个字段，`proc-group:register` 多报一个时刻，引擎的 `register` 入参多一个可选项。
- 任务 2：死根窗口加持有者闸、自己那一行有争议的根不取窗口（设计 R-P10，任务 2 修复环第 1 轮的复审发现）；任务书新增五条用例。
- 任务 3 派单前预检修订：①`WinProcessView.snapshot` 支持 `{ fresh?: boolean }` 使 `refresh({ fresh: true })` 在生产里真正绕过两层单飞；②订正击杀脚本草稿笔误（`$t.startMs`、单引号 JSON、`[long]` 键、`Get-Process` 空表防呆、`root` 归账）与 `parseKillResult` 说明矛盾（`skipped` 未动手杀，不计入 `killed`）；③并入任务 2 评审 Minor #3（`pickKillTargets` 核对父子因果）。
- 任务 3 评审修订（R-P11）：①PS 5.1 多目标解析改 `@(('...' | ConvertFrom-Json))` 避开嵌套数组崩溃；②`sweep('boot')` 入口冻结初始根键集，避免误杀启动后新起命令；③`KillOutcome` 新增可选 `status?: 'gone' | 'reused' | 'kill'`，顶端目标覆盖活后代却回报 `gone` / `reused` 时引擎保留根与 `observed` 留给下拍（如 `winSweepTwice`）按 O4 补杀，同时 `SweepReport.killed` 对 `gone` / `reused` 计 0。
- 任务 10 派单前修订：订正 `WinProcessView` / `createTaskKillKiller` 的 `shell: () => string` 签名与 60s 用例超时；补齐任务 1 评审与任务 3 评审要求的真机断言（原始 JSON / System pid 4 / 双 shell 计时与字节数 / 非 UTC 时区启动时刻比对 / 真实失败 stderr 无 CLIXML / PS 5.1 多目标混合击杀）。
- 任务 6 派单前预检修订：①封堵 `killRoundProcessWin` 报错吞掉缺口：`routeProcessOpToChild` 对 `res.error && res.killedGroups === 0` 返回 `{ ok: false, error: res.error }`，`ProcessKillPayload` 与 `process-tools.ts` 补可选 `error` 行；②带入任务 1 评审指针（`startMs === null` / `listeners === null` / 监听表晚于进程表报「无法获取进程信息」而非「不属于本回合」）与任务 3 R-P11 指针（顶端覆盖活后代却 `gone`/`reused` 不 `forgetRoot`）；③`__clearRegistryForTest` 同步清空 `keptGroups` 防测试串台；④`BRIDGE_TIMEOUT_MS` 显式导出。
