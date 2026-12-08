# bash 长命令转后台 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL：用 superpowers:subagent-driven-development（或 superpowers:executing-plans）按任务逐条实现，步骤用复选框（`- [ ]`）跟踪。

**Goal:** bash 前台等待到点不再杀进程而是转入后台，并新增「显式后台」与「读取」两种调用形态，让一条命令可以活得比一次调用久、一套服务可以靠保留活得比一个回合久。

**Architecture:** 运行时子进程里新增一张按流归属的后台命令表（`tools/background-tasks.ts`）和两种输出源（管道进内存的尾缓冲、直接落盘的日志文件，`tools/background-output.ts`）。`ShellTools` 的超时路径从「杀进程组」改成「登记后台命令并返回」；显式后台走新的 `tools/shell-background.ts`（文件描述符当 stdio + 1 秒握手窗口）；读取与结束时的写拦截检测同在这两个文件里。主进程只加两件事：启动时清空日志根目录、每秒把超过 1 MiB 的日志清零。聊天循环的循环检测对「真在等」的读取做有边界的豁免。

**Tech Stack:** Node.js（Electron 内嵌，CommonJS）、TypeScript strict、`node:child_process` / `node:fs`；测试 vitest（electron 套件一律经 `electron/scripts/test.mjs`）；渲染层 React。

**Spec:** `docs/specs/2026-12-07-bash-background-tasks-design.md`。消费面矩阵：`.omo/feature-matrices/2026-12-07-bash-background-tasks.md`。

## Global Constraints

- 注释、文档、commit 说明一律中文；标识符英文。TypeScript strict：禁 `any` / `@ts-ignore` / `as any`。
- 动手前建分支 `feat/bash-background-tasks`（worktree 隔离，经 `using-git-worktrees`）；新 worktree 先 `electron-rebuild` 再跑 electron 套件（AGENTS.md 陷阱表「新 worktree 跑 electron 套件」一行）。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件>`，不用裸 vitest / 裸 node。全量命令后面不带位置参数；跑完核对汇总行的文件数与用例数。
- 新写测试不写进真实用户目录：日志根目录一律经 `paths.ts` 解析（测试环境由 `tests/setup/user-data-isolation.ts` 重定向），不要自己拼 `~/.momo-studio`。
- 测试替身遵守 `momo-test-rules`：只 mock 进程 / 网络边界；`process.send` 是方法型 API（产品代码保留 `process.send?.({...})` 的方法调用形式）；编号必须真实唯一；错误路径与空输入各有专项用例。
- process-op 线协议（`tools/process-bridge.ts` ↔ `agent/agent-runner.ts`）零改动，现有契约测试保留作为锁；`AGENT_CONFIG` 不加字段；`ToolContext.userDataDir` 是另一个目录，不拿它拼日志路径。
- 文案逐字取自设计的 §6.1 / §6.6 / §6.8 与本计划的「Interfaces」——实现里不自己改写。
- 前台短命令（在前台等待上限内结束）的返回文本逐字不变：`exit_code` 行、`sandbox` 行、截断标记、`WRITE_BLOCKED_HINT` 的追加位置。
- 不动版本号。渲染层只改一行摘要文字、无样式变化（P2：设计给了确切文案，事后截图验收，Task 12）。
- 慢用例（真跑 `sleep`）的 vitest 超时按各任务标注给，断言时间的地方留足余量。

## Review Focus

1. 模型把 `command` 和 `bgId` 一起传 → 明确报错「只能传一个」，不是静默选一个 —— Task 5「参数校验」。
2. 一行输出被拆在两次读取里、一个多字节字符被拆在两个数据块里 → 读出来的文本没有乱码 —— Task 3「多字节字符跨数据块」「readFileHead 不产生半个字符」。
3. 到点转后台的同一刻进程结束 → 之后读到的状态是「已结束」，不会永远「运行中」 —— Task 5「转后台的同一刻进程结束」。
4. 读取等待期间用户点停止 → 读取抛 `AbortError`，不返回「运行中」 —— Task 5「等待中的读取在用户停止时抛 AbortError」、Task 6 同名用例（显式后台）。
5. 日志被主进程清零的同一时刻有人在读 → 游标复位、读到的是清零后的新输出，没有空洞 —— Task 3「文件被清零后游标复位」。

---

### Task 1: 前置冒烟——沙箱内经继承的文件描述符写日志（S0 / S1）

设计的 §6.3 依赖一个没有单独验证过的事实：沙箱不拦子进程往继承来的文件描述符里写。本任务只有测试、没有产品代码——它是一次性的门槛，也是留下来的回归锁。**S0 红了就停**：把输出回报负责人，不要绕过去改设计。

**Files:**
- Test: `electron/tests/sandbox/inherited-fd-log.test.ts`（新建）

**Interfaces:**
- Produces（只有验收回填用，后续任务不依赖代码）：S1 = 追加模式的文件被清零后，子进程的下一次写入落在文件开头；S0 = seatbelt 包裹的命令经继承的描述符写得到沙箱可写面之外的路径。

- [ ] **Step 1: 写两条冒烟测试**

文件头注释写明：这是设计 2026-12-07 §8 的 S0 / S1，验证的是操作系统行为，所以落地即绿。门控：`itPosix`（win32 跳过）、`itDarwin`（非 darwin 跳过）。S0 的日志放在 `/private/var/tmp` 下（用户可写、但不在沙箱可写面里——系统临时目录 `os.tmpdir()` 在沙箱可写面里，放那里验不出任何东西），用例末尾 `finally` 删除并复位沙箱钩子。

```ts
// S1：以追加模式打开日志，把 fd 当 stdio 传给 /bin/sh -c 'echo a; sleep 1; echo b'，父进程随即 closeSync(fd)
await sleep(400);
expect(fs.readFileSync(log, 'utf8')).toBe('a\n');
fs.truncateSync(log, 0);
await closeOf(child);
expect(fs.readFileSync(log)).toEqual(Buffer.from('b\n'));        // vitest 超时 10_000

// S0：__setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' })
//     + __setSandboxStateForTest(darwin / seatbelt / sandbox-exec / available: true)，其余字段同 shell-tools.test.ts 的 darwin 用例
const plan = resolveShellSpawn(ws, 'echo from-sandbox', { networkEnabled: false, extraDirs: [], writeScope: 'confined' });
expect(plan.kind).toBe('wrapped');                                 // 类型收窄后继续
// spawn(plan.shell, plan.args, { cwd: ws, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', fd, fd], detached: true })
expect(code).toBe(0);
expect(fs.readFileSync(log, 'utf8')).toBe('from-sandbox\n');       // vitest 超时 15_000；末尾 unlink plan.cleanupFiles
```

- [ ] **Step 2: 跑测试，两条都必须绿**

Run: `cd electron && node scripts/test.mjs tests/sandbox/inherited-fd-log.test.ts`
Expected: 2 passed（S0 在非 darwin 上是 skipped）。S0 若红（退出码非 0 或文件为空）——停，回报负责人。

- [ ] **Step 3: Commit**

```bash
git add electron/tests/sandbox/inherited-fd-log.test.ts
git commit -m "test: bash 后台日志的前置冒烟——沙箱内经继承的文件描述符写日志"
```

---

### Task 2: 主进程——日志根目录解析、启动清扫、滚动清零

**Files:**
- Modify: `electron/src/main/paths.ts`（文件末尾追加）
- Create: `electron/src/main/agent/bash-bg-logs.ts`
- Modify: `electron/src/main/index.ts:168-181`（`sweepTaggedOrphans` 那一段之后）
- Test: `electron/tests/agent/bash-bg-logs.test.ts`（新建）

**Interfaces:**
- Produces（Task 5 / Task 6 经 `resolveBashBgDir` 取日志目录）：

```ts
// electron/src/main/paths.ts
/** bash 后台命令的日志根目录（<userData>/tmp/bash-bg，不存在就建）——主进程与运行时子进程都经它取（设计 R9） */
export function resolveBashBgDir(): string;

// electron/src/main/agent/bash-bg-logs.ts
export const BG_LOG_CAP_BYTES = 1024 * 1024;
export const BG_LOG_SWEEP_INTERVAL_MS = 1_000;
/** 启动清扫：递归删除 <userData>/tmp/bash-bg（不先创建它）；失败只 warn */
export function clearBashBgDirAtBoot(): void;
/** 滚动清零一轮：根目录下每个 *.log 超过 BG_LOG_CAP_BYTES 即清零；返回清零的文件数。目录不存在返回 0 且不创建 */
export function sweepBashBgLogs(): number;
/** 启动滚动定时器（unref）；返回停止函数 */
export function startBashBgLogSweeper(): () => void;
```

- [ ] **Step 1: 写失败测试**（`beforeEach` 先 `rmSync(<userData>/tmp/bash-bg, { recursive: true, force: true })`；源码锁读源的方式沿用 `tests/agent/runner-lookup-lock.test.ts` 的 `path.resolve(__dirname, '../../src/main')`）

```ts
it('resolveBashBgDir：落在 <userData>/tmp/bash-bg，目录存在，重复调用同一路径', () => {
  expect(resolveBashBgDir()).toBe(path.join(resolveTmpDir(), 'bash-bg'));
  expect(fs.existsSync(resolveBashBgDir())).toBe(true);
});
it('clearBashBgDirAtBoot：删掉整个日志根目录；目录不存在时不抛', () => {
  造 <root>/bg-aaaaaa/out.log → clearBashBgDirAtBoot()
  expect(fs.existsSync(path.join(resolveTmpDir(), 'bash-bg'))).toBe(false);
  expect(() => clearBashBgDirAtBoot()).not.toThrow();     // 再跑一次目录仍不存在
});
it('sweepBashBgLogs：超过 1 MiB 的日志清零、未超的不动；返回清零的文件数', () => {
  bg-aaaaaa/out.log = cap+1 字节、bg-aaaaaa/err.log = 'abc'、bg-bbbbbb/out.log = cap+1 字节
  expect(sweepBashBgLogs()).toBe(2);                       // 两个 out.log 的 size 变 0；err.log 仍是 'abc'
});
it('sweepBashBgLogs：日志根目录不存在 → 返回 0 且不创建目录', () => {
  expect(sweepBashBgLogs()).toBe(0);                       // 目录仍不存在
});
it('startBashBgLogSweeper：每 1 秒清一轮；停止函数调用后不再清', () => {
  vi.useFakeTimers(); 造超限文件 → advanceTimersByTime(1_010) → size 0
  stop(); 再造超限文件 → advanceTimersByTime(3_000) → size 仍是 cap+1；finally useRealTimers
});
it('启动接线（源码锁）：index.ts 在 sweepTaggedOrphans 之后调用 clearBashBgDirAtBoot 与 startBashBgLogSweeper', () => {
  const boot = src.indexOf('sweepTaggedOrphans(listWorkspaces()');
  expect(src.indexOf('clearBashBgDirAtBoot()')).toBeGreaterThan(boot);
  expect(src.indexOf('startBashBgLogSweeper()')).toBeGreaterThan(boot);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/bash-bg-logs.test.ts`
Expected: FAIL（`resolveBashBgDir` / `bash-bg-logs` 模块不存在）。

- [ ] **Step 3: 实现 `resolveBashBgDir`（`paths.ts`）与 `bash-bg-logs.ts`**

`clearBashBgDirAtBoot` 用 `path.join(resolveTmpDir(), 'bash-bg')` 算路径再 `rmSync(..., { recursive: true, force: true })`；`startBashBgLogSweeper` 用 `setInterval(...).unref()`，返回 `() => clearInterval(...)`。

- [ ] **Step 4: 接进启动路径（`index.ts`）**——紧跟 `sweepTaggedOrphans` 那段 `try` 之后：

```ts
      // bash 后台命令日志（设计 2026-12-07 R8/R9）：启动清空日志根目录（保留组此刻
      // 本就全部回收），并启动滚动清零（每秒把超过 1 MiB 的日志清零）
      try {
        clearBashBgDirAtBoot();
        startBashBgLogSweeper();
      } catch (err) {
        logger.warn('bash 后台日志启动清扫失败（不阻塞启动）', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
```

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/bash-bg-logs.test.ts`
Expected: 6 passed。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/paths.ts electron/src/main/agent/bash-bg-logs.ts electron/src/main/index.ts electron/tests/agent/bash-bg-logs.test.ts
git commit -m "feat: bash 后台日志——根目录解析、启动清扫与滚动清零"
```

---

### Task 3: 输出源——管道尾缓冲与日志文件游标

**Files:**
- Create: `electron/src/main/agent/tools/background-output.ts`
- Test: `electron/tests/agent/tools/background-output.test.ts`（新建）

**Interfaces:**
- Produces（Task 4 的命令表按 `BgStream` 存两条流；Task 5 / 6 / 7 读写）：

```ts
// electron/src/main/agent/tools/background-output.ts
export interface BgReadChunk { text: string; hasMore: boolean; note: string | null }
export interface BgStream {
  /** 取尚未读过的输出，最多 maxChars 个 UTF-16 码元 */
  readNew(maxChars: number): BgReadChunk;
  hasUnread(): boolean;
  /** 写拦截检测用：最近 windowChars 个字符 */
  detectWindow(windowChars: number): string;
}
/** 到点转后台的命令用：管道数据推进来，内存里留「未读新输出」；超出 capChars 丢最旧的 */
export function createMemoryTail(capChars: number): BgStream & { push(chunk: Buffer): void; end(): void };
/** 显式后台的命令用：按「已读字节数」游标读日志文件；文件比游标小时（被主进程清零）游标复位 */
export function createFileTail(filePath: string): BgStream;
/** 读文件头部（握手窗口内启动就退出时拼形态 A 用），多字节字符不在中间截断 */
export function readFileHead(filePath: string, maxChars: number): { text: string; truncated: boolean };
```

- [ ] **Step 1: 写失败测试**（`dir` 在 `beforeEach` 里 `mkdtempSync`；`note` 是给模型看的说明文字，未发生丢弃 / 清零时为 `null`）

```ts
describe('createMemoryTail', () => {
  it('分块推入后一次读出；读完再读为空', () => {
    push('he'); push('llo');
    expect(readNew(10)).toEqual({ text: 'hello', hasMore: false, note: null });
    expect(hasUnread()).toBe(false); expect(readNew(10).text).toBe('');
  });
  it('多字节字符跨数据块不乱码', () => {
    push(Buffer.from([0xe3])); push(Buffer.from([0xb8, 0xad]));
    expect(readNew(10).text).toBe('中');
  });
  it('end 冲出不完整尾字节不抛', () => { push(Buffer.from([0xe3])); expect(() => end()).not.toThrow(); });
  it('超过上限丢最旧的并说明', () => {
    // cap = 10
    push('a'.repeat(25));
    expect(readNew(10).note).toContain('已丢弃'); expect(readNew(10).text).toBe('a'.repeat(10));
  });
  it('readNew 按上限分次交付', () => {
    push('abcde');
    expect(readNew(3)).toMatchObject({ text: 'abc', hasMore: true });
    expect(readNew(10)).toMatchObject({ text: 'de', hasMore: false });
  });
});
describe('createFileTail', () => {
  it('游标续读', () => {
    // 文件内容 'hello world'
    expect(readNew(5)).toMatchObject({ text: 'hello', hasMore: true });
    expect(readNew(100)).toMatchObject({ text: ' world', hasMore: false });
    expect(hasUnread()).toBe(false);
  });
  it('文件被清零后游标复位', () => {
    // 'hello' 读 5 个 → truncate(0) → 写 'z'
    expect(readNew(10).text).toBe('z'); expect(readNew(10).note).toContain('滚动上限');
  });
});
describe('readFileHead', () => {
  it('按上限截断，多字节不产生半个字符', () => {
    // 文件内容 '中文中文中文'
    expect(readFileHead(f, 4)).toEqual({ text: '中文中文', truncated: true });
    expect(readFileHead(f, 100)).toEqual({ text: '中文中文中文', truncated: false });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/background-output.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `background-output.ts`**

解码复用 `tools/shared/stream-decode.ts` 的思路（`StringDecoder` 保尾字节）；`readFileHead` 读不超过 `maxChars * 4` 字节再安全截到 `maxChars` 个码元。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/background-output.test.ts`
Expected: 8 passed。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/tools/background-output.ts electron/tests/agent/tools/background-output.test.ts
git commit -m "feat: bash 后台命令的两种输出源——管道尾缓冲与日志文件游标"
```

---

### Task 4: 后台命令表与循环检测的豁免谓词

**Files:**
- Create: `electron/src/main/agent/tools/background-tasks.ts`
- Test: `electron/tests/agent/tools/background-tasks.test.ts`（新建）

**Interfaces:**
- Consumes: `BgStream`（Task 3）、`resolveBashBgDir`（Task 2）。
- Produces（Task 5 / 6 / 7 / 8 / 9 都依赖）：

```ts
// electron/src/main/agent/tools/background-tasks.ts
export type BgMode = 'auto' | 'explicit';
export type BgStatus = 'running' | 'shell-exited' | 'ended';

export const BG_HANDSHAKE_MS = 1_000;
export const BG_READ_WAIT_MAX_MS = 120_000;
export const BG_DETECT_WINDOW_CHARS = 64 * 1024;
export const BG_PROGRESS_MIN_WAITED_MS = 1_000;
export const BG_EMPTY_WAIT_HINT_AFTER = 3;
export const BG_WAIT_BUDGET_MS = 60 * 60_000;
export const BG_READ_COUNT_MAX = 300;
export const BG_ID_RE = /^bg-[0-9a-f]{6}$/;

export interface BgReadProgress { progressed: boolean; waitedMs: number }
export interface BgCommand {
  bgId: string;
  streamSessionId: string;
  command: string;
  mode: BgMode;
  /** 启动它的那次调用的前台等待上限（auto 模式重启用） */
  timeoutMs: number;
  pgid: number | null;
  sandboxTag: string;
  startedAt: number;
  status: BgStatus;
  exitCode: number | null;
  out: BgStream;
  err: BgStream;
  kept: boolean;
  totalWaitedMs: number;
  readCount: number;
  emptyWaitStreak: number;
  lastRead: BgReadProgress | null;
  /** 结束时的写拦截检测是否已做过 */
  endedChecked: boolean;
  /** 日志目录（explicit 模式；auto 模式 null） */
  logDir: string | null;
}

export function newBgId(): string;                                    // 'bg-' + 6 位十六进制
export function bgLogDir(bgId: string): string;                       // path.join(resolveBashBgDir(), bgId)
export function registerBgCommand(input: { streamSessionId: string; command: string; mode: BgMode; timeoutMs: number;
  pgid: number | null; sandboxTag: string; out: BgStream; err: BgStream; logDir?: string | null }): BgCommand;
export function findBgCommand(bgId: string, streamSessionId: string): BgCommand | undefined;
export function listBgCommands(streamSessionId: string): BgCommand[];
/** 取出并清空该流的后台命令（流收尾用）；别的流不受影响 */
export function takeBgCommands(streamSessionId: string): BgCommand[];
export function markBgKeptByPgid(pgid: number): BgCommand | undefined;
export function bgReadLimitReached(cmd: BgCommand): 'wait-budget' | 'read-count' | null;
/** 循环检测的豁免谓词（设计 R13）：bash + bgId + waitMs>0 + 未结束 + 未到上限 + 上次读取有进展或确实等过 */
export function isExemptBgReadCall(name: string, args: Record<string, unknown>, streamSessionId: string): boolean;
/** 进程组里是否还有成员（POSIX：process.kill(-pgid, 0)；win32 恒 false） */
export function groupAlive(pgid: number): boolean;
/** 状态短语：运行中（已运行 Ns） / 启动命令已退出（exit_code: N），其子进程仍在运行 / 已结束（exit_code: N，运行 Ns） */
export function bgStatusLabel(cmd: BgCommand, now?: number): string;
/** 流收尾：清表 + 删除未保留的显式后台日志目录；返回清掉的条数 */
export function disposeBgCommands(streamSessionId: string): number;
```

- [ ] **Step 1: 写失败测试**（辅助 `mkCmd(over)`：`createMemoryTail(1024)` 造两条流，`registerBgCommand` 登记，默认 `streamSessionId: 's1'`、`pgid: null`；`afterEach` 对 `s1` / `s2` 各 `takeBgCommands` 清表）

```ts
it('newBgId：形如 bg-xxxxxx，连续 1000 次无重复', () => {
  // Set去重后 size 1000；每个都 match BG_ID_RE
});
it('register / find：按编号 + 流查得到；别的流查不到', () => {
  expect(findBgCommand(c.bgId, 's1')).toBe(c);
  expect(findBgCommand(c.bgId, 's2')).toBeUndefined();
  expect(findBgCommand('bg-zzzzzz', 's1')).toBeUndefined();
});
it('takeBgCommands：取出并清空；再取为空；别的流不受影响', () => {
  expect(takeBgCommands('s1').map((c) => c.bgId)).toEqual([a.bgId]);
  expect(takeBgCommands('s1')).toEqual([]);
  expect(findBgCommand(b.bgId, 's2')).toBe(b);                 // b 登记在 s2
});
it('markBgKeptByPgid：命中标 kept 并返回；未命中返回 undefined', () => {
  expect(markBgKeptByPgid(4242)).toBe(c); expect(c.kept).toBe(true); expect(markBgKeptByPgid(1)).toBeUndefined();
});
it('bgReadLimitReached：未到 → null；累计等待到上限 → wait-budget；读取次数到上限 → read-count', () => {
  expect(bgReadLimitReached(c)).toBeNull();
  c.totalWaitedMs = BG_WAIT_BUDGET_MS; expect(bgReadLimitReached(c)).toBe('wait-budget');
  c.totalWaitedMs = 0; c.readCount = BG_READ_COUNT_MAX; expect(bgReadLimitReached(c)).toBe('read-count');
});
it('isExemptBgReadCall：真值表', () => {
  const call = (args) => isExemptBgReadCall('bash', args, 's1');
  expect(isExemptBgReadCall('read_file', { bgId: c.bgId, waitMs: 1000 }, 's1')).toBe(false);
  expect(call({ command: 'ls' })).toBe(false);
  expect(call({ bgId: c.bgId })).toBe(false);                          // 没有 waitMs
  expect(call({ bgId: c.bgId, waitMs: 0 })).toBe(false);
  expect(call({ bgId: 'bg-zzzzzz', waitMs: 1000 })).toBe(false);        // 编号不存在
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);             // 首次读取（lastRead 为 null）
  c.lastRead = { progressed: false, waitedMs: BG_PROGRESS_MIN_WAITED_MS - 1 };
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
  c.lastRead = { progressed: false, waitedMs: BG_PROGRESS_MIN_WAITED_MS };
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(true);
  c.lastRead = { progressed: true, waitedMs: 0 };
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(true);
  c.status = 'ended';
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
  c.status = 'running'; c.readCount = BG_READ_COUNT_MAX;
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
  c.readCount = 0; c.totalWaitedMs = BG_WAIT_BUDGET_MS;
  expect(call({ bgId: c.bgId, waitMs: 1000 })).toBe(false);
});
it('groupAlive：自己的进程组活着 → true；退出后 → false；不存在的进程组 → false', async () => {
  // spawn('sleep', ['2'], { detached: true, stdio: 'ignore' })；win32 跳过
  expect(groupAlive(pgid)).toBe(true);
  process.kill(-pgid, 'SIGKILL'); await closeOf(child);
  expect(groupAlive(pgid)).toBe(false);
  expect(groupAlive(99999999)).toBe(false);
});
it('bgStatusLabel：三种状态逐字', () => {
  expect(bgStatusLabel(c, c.startedAt + 95_000)).toBe('运行中（已运行 95s）');
  c.status = 'shell-exited'; c.exitCode = 0;
  expect(bgStatusLabel(c)).toBe('启动命令已退出（exit_code: 0），其子进程仍在运行');
  c.status = 'ended';
  expect(bgStatusLabel(c, c.startedAt + 143_000)).toBe('已结束（exit_code: 0，运行 143s）');
});
it('disposeBgCommands：清表、删未保留的日志目录、保留已保留的', () => {
  // kept（explicit，logDir 已建，kept = true）、unkept（explicit，logDir 已建）登记在 s1；other 登记在 s2
  expect(disposeBgCommands('s1')).toBe(2);
  expect(listBgCommands('s1')).toEqual([]);
  expect(fs.existsSync(kept.logDir!)).toBe(true);
  expect(fs.existsSync(unkept.logDir!)).toBe(false);
  expect(findBgCommand(other.bgId, 's2')).toBe(other);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/background-tasks.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `background-tasks.ts`**（模块级 `Map<string, BgCommand[]>` 按流归属；`registerBgCommand` 把 `startedAt = Date.now()`、`status = 'running'`、`exitCode = null`、`kept = false`、`totalWaitedMs = 0`、`readCount = 0`、`emptyWaitStreak = 0`、`lastRead = null`、`endedChecked = false`、`logDir = input.logDir ?? null` 填齐）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/background-tasks.test.ts`
Expected: 9 passed（win32 上 `groupAlive` 跳过）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/tools/background-tasks.ts electron/tests/agent/tools/background-tasks.test.ts
git commit -m "feat: bash 后台命令表与循环检测的豁免谓词"
```

---

### Task 5: 到点转后台与读取（auto 模式）

把 `bashOnce` 的超时路径从「杀进程组」改成「登记后台命令、调用以形态 B 结算」，并实现读取。

**Files:**
- Modify: `electron/src/main/agent/tools/shell-tools.ts:313-364`（`execute`）、`:366-573`（`bashOnce`）、`:290-303`（`getDefs`：加 `bgId`、`waitMs` 两个参数；说明里的两段常量 Task 9 再换）、文件头注释的「超时」一条
- Create: `electron/src/main/agent/tools/shell-background.ts`（本任务只有读取与文本拼装）
- Test: `electron/tests/agent/tools/shell-tools.test.ts:118-126`（改写「自定义 timeoutMs 超时」并追加）、`electron/tests/agent/tools/shell-tools-abort.test.ts`（追加一条）

**Interfaces:**
- Consumes: Task 3 的 `createMemoryTail`；Task 4 的 `registerBgCommand` / `findBgCommand` / `bgStatusLabel` / `bgReadLimitReached` / `takeBgCommands` / `BG_READ_WAIT_MAX_MS` / `BG_EMPTY_WAIT_HINT_AFTER` / `BG_WAIT_BUDGET_MS` / `BG_READ_COUNT_MAX`；`OUTPUT_LIMITS.bash_stdout` / `bash_stderr`。
- Produces:

```ts
// electron/src/main/agent/tools/shell-background.ts
export interface BashRunResult { text: string; blocked: boolean; dirs: string[] }
/** 读取一条后台命令：形态 D 的文本 */
export async function readBackground(bgId: string, waitMs: number, ctx: ToolContext): Promise<string>;

// electron/src/main/agent/tools/shell-tools.ts（ShellTools）
private async bashOnce(command: string, timeoutMs: number, ctx: ToolContext): Promise<BashRunResult>;   // 返回类型由对象字面量类型改成 BashRunResult，行为见下
```

文本逐字（`{…}` 是变量）：

- 形态 B（括号一段）：`(前台等待超过 {timeoutMs}ms，命令仍在运行，已转入后台；编号 {bgId}。它只在本回合内有效，回合结束时回收。用 bash 传 bgId:"{bgId}" 读取后续输出与退出状态。要留到后续回合的服务，请改用 run_in_background: true 启动并 process_keep 保留)`，前两行照旧 `exit_code: null`、`sandbox: {tag}`，再接沿用 10KB 截断的 `stdout:` / `stderr:` 段。
- 形态 D：首行 `后台命令 {bgId}：{bgStatusLabel}`；已结束且本次没有新输出时首行后接 `（没有更多输出）`；未结束且本次没有新输出时另起一行 `（自上次读取以来没有新输出）`；之后是 `stdout:` / `stderr:` 段（各 `OUTPUT_LIMITS.bash_*` 上限），本次没读完的在段首注明 `（还有更多输出未读）`。
- 编号不存在：`后台命令 {bgId} 不存在：编号只在启动它的那一回合内有效。跨回合要看保留服务的日志，用 bash 读它的日志路径`。
- 到上限：`后台命令 {bgId}：已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）`。
- 空等提示（`emptyWaitStreak` 达到 3 的那次读取追加）：`它可能是不会自行结束的服务；如果你是在等它结束，请不要再等——继续后面的工作，回合结束时它会回收，要留到后续回合就 process_keep 保留。`
- 参数说明：`bgId` = `读取后台命令：传入 bash 返回的后台命令编号（如 "bg-3f9a2c"），与 command 二选一；返回尚未读过的输出与状态`；`waitMs` = `配合 bgId：最多等待新输出或结束的毫秒数，默认 0，最大 120000；等待一条还在运行的命令时建议带上，不必反复空轮询`。

- [ ] **Step 1: 写失败测试**——`shell-tools.test.ts` 把 `describe('bash 超时')` 整段换成下面的 `describe('bash 到点转后台与读取')`。文件内加辅助 `bgIdOf(result)` = `/编号 (bg-[0-9a-f]{6})/.exec(result)![1]`；`afterEach` 里 `takeBgCommands(ctx.streamSessionId)` 清表；每条用例的 vitest 超时给 `10_000`。

```ts
it('到点未结束 → 转后台：返回编号，不杀进程', async () => {
  const r = await tools.execute('bash', { command: 'sleep 2; echo late', timeoutMs: 1000 }, ctx);
  expect(r).toContain('exit_code: null'); expect(r).toContain('sandbox: unsandboxed:');
  expect(r).toContain('已转入后台'); expect(r).toMatch(/编号 bg-[0-9a-f]{6}/); expect(r).not.toContain('已强杀');
});
it('转后台后进程仍活着；结束后读到退出码；再读是「没有更多输出」', async () => {
  const bgId = bgIdOf(启动 'sleep 2; echo late'，timeoutMs 1000);
  expect(await read(bgId)).toContain('运行中');
  const done = await read(bgId, 5000);
  expect(done).toContain('已结束（exit_code: 0'); expect(done).toContain('late');
  expect(await read(bgId)).toContain('（没有更多输出）');
});
it('转后台的同一刻进程结束 → 状态落成「已结束」', async () => {
  const bgId = bgIdOf(启动 'sleep 1.05'，timeoutMs 1000);
  const r = await read(bgId, 5000);
  expect(r).toContain('已结束（exit_code: 0'); expect(r).not.toContain('运行中（');
});
it('只交付没读过的输出', async () => {
  const first = 启动 'echo first; sleep 1.2; echo second'，timeoutMs 1000;
  expect(first).toContain('first');
  const second = await read(bgIdOf(first), 5000);
  expect(second).toContain('second'); expect(second).not.toContain('first');
});
it('没有新输出：waitMs 缺省立即返回；waitMs 等到新输出才返回', async () => {
  const bgId = bgIdOf(启动 'sleep 3; echo x'，timeoutMs 1000);
  const idle = 计时 await read(bgId);
  expect(耗时).toBeLessThan(300); expect(idle).toContain('（自上次读取以来没有新输出）');
  const got = 计时 await read(bgId, 5000);
  expect(耗时).toBeGreaterThan(1000); expect(got).toContain('x');
});
it('单次读取 10KB 上限 +「还有更多输出未读」', async () => {
  const bgId = bgIdOf(启动 'sleep 1.2; yes a | head -c 30000'，timeoutMs 1000);
  await vi.waitFor(() => expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended'), { timeout: 8000 });   // 等结束再读，断言才确定
  const r1 = await read(bgId);
  expect(r1).toContain('还有更多输出未读'); expect(r1).toContain('a'.repeat(10240)); expect(r1).not.toContain('a'.repeat(10241));
});
it('连续 3 次空等后追加提示', async () => {
  const bgId = bgIdOf(启动 'sleep 5'，timeoutMs 1000);
  last = 连续 3 次 await read(bgId, 400);
  expect(last).toContain('不会自行结束的服务');
});
it('到上限的读取立即返回并说明', async () => {
  const bgId = bgIdOf(启动 'sleep 3'，timeoutMs 1000);
  findBgCommand(bgId, ctx.streamSessionId)!.totalWaitedMs = BG_WAIT_BUDGET_MS;
  expect(await read(bgId, 5000)).toContain('等待上限');
  findBgCommand(bgId, ctx.streamSessionId)!.totalWaitedMs = 0;
  findBgCommand(bgId, ctx.streamSessionId)!.readCount = BG_READ_COUNT_MAX;
  expect(await read(bgId)).toContain('等待上限');
});
it('参数校验', async () => {
  await expect(exec({ command: 'ls', bgId: 'bg-3f9a2c' })).rejects.toThrow('只能传一个');
  await expect(exec({ bgId: 'bg-3f9a2c', timeoutMs: 1000 })).rejects.toThrow('waitMs');
  await expect(exec({ bgId: 'bg-3f9a2c', run_in_background: true })).rejects.toThrow('waitMs');
  await expect(exec({ bgId: 42 })).rejects.toThrow('bgId');
  await expect(exec({})).rejects.toThrow();                       // 既有：缺 command
});
it('未知编号 → 说明文本，不抛', async () => {
  expect(await exec({ bgId: 'bg-zzzzzz' })).toBe('后台命令 bg-zzzzzz 不存在：编号只在启动它的那一回合内有效。跨回合要看保留服务的日志，用 bash 读它的日志路径');
});
```

（`read(bgId, waitMs?)` / `exec(args)` 是同一个 `ShellTools` 实例上的 `execute('bash', { bgId, waitMs }, ctx)` / `execute('bash', args, ctx)` 简写；`启动 …` = `execute('bash', { command, timeoutMs }, ctx)`。）

`shell-tools-abort.test.ts` 追加（该文件的 `ctx.streamSessionId` 是 `'ssn'`；把 `vi` 加进 vitest 的 import，并 import `findBgCommand` / `groupAlive`）：

```ts
it('等待中的读取在用户停止时抛 AbortError，进程被杀', async () => {
  // controller = new AbortController()；c = { ...ctx, abortSignal: controller.signal }
  const bgId = bgIdOf(await tools.execute('bash', { command: 'sleep 30', timeoutMs: 1000 }, c));
  const reading = tools.execute('bash', { bgId, waitMs: 10000 }, c);
  await sleep(200); controller.abort();
  await expect(reading).rejects.toThrow(/被中断/);
  await vi.waitFor(() => expect(groupAlive(findBgCommand(bgId, 'ssn')!.pgid!)).toBe(false), { timeout: 3000 });   // SIGKILL 送达后进程组还要几十毫秒才消失
}, 10_000);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-tools-abort.test.ts`
Expected: FAIL（返回的是「已强杀」、`bgId` 参数不认）。

- [ ] **Step 3: 改 `execute`**——在 `parseStringArg(args.command, …)` 之前插入读取分支，错误文案逐字：

```ts
if (args.bgId !== undefined) {
  if (typeof args.bgId !== 'string') throw new Error('参数 "bgId" 必须是字符串（bash 返回的后台命令编号，如 "bg-3f9a2c"）');
  if (args.command !== undefined) throw new Error('command 与 bgId 只能传一个：要读后台命令就只传 bgId');
  if (args.run_in_background !== undefined || args.timeoutMs !== undefined) {
    throw new Error('读取后台命令（bgId）时不要传 run_in_background / timeoutMs；等待用 waitMs');
  }
  const waitMs = clamp(typeof args.waitMs === 'number' ? args.waitMs : 0, 0, BG_READ_WAIT_MAX_MS);
  return readBackground(args.bgId, waitMs, ctx);
}
```

`getDefs` 的 `inputSchema.properties` 加 `bgId`、`waitMs`（说明见 Interfaces）。

- [ ] **Step 4: 改 `bashOnce` 的超时路径**

- 删掉 `let killed = false;` 与 `if (killed) parts.push(...)`、`(无输出)` 条件里的 `!killed`；定时器回调改成 `guard(() => toBackground())`。
- `toBackground()`：不摘 abort 监听；用 `createMemoryTail(256 * 1024)` 造两条流，`registerBgCommand({ mode: 'auto', timeoutMs, pgid: child.pid ?? null, sandboxTag: plan.tag, … })`，把命令对象记在闭包变量 `bgCmd` 上；以形态 B 结算（`stdout` / `stderr` 取当时收集器的文本与截断标记）。
- 两个 `data` 监听改成：`bgCmd` 存在时 `bgCmd.out.push(chunk)` / `bgCmd.err.push(chunk)`，否则照旧写收集器。
- 加 `child.on('exit', (code) => { if (!bgCmd) return; bgCmd.exitCode = code; if (bgCmd.status === 'running') bgCmd.status = 'shell-exited'; })`。
- `close` 处理器开头加：`if (bgCmd) { bgCmd.out.end(); bgCmd.err.end(); bgCmd.exitCode = code ?? bgCmd.exitCode; bgCmd.status = 'ended'; return; }`（在 `guard` 之外——调用已结算，状态仍要更新）；之后的既有逻辑只在没有 `bgCmd` 时走，且不再读取 `killed`。
- `onAbort`：`bgCmd` 存在时先记 `bgCmd.status = 'ended'`，其余照旧（杀进程组 + 兜底）。
- `armFallback('超时 …')` 这一处调用删除；兜底只留给 abort。
- 文件头注释里「超时：默认 30s，最大 120s，超时 SIGKILL…」那一条改写成新语义（到点转后台；显式后台与读取见 `shell-background.ts`）。

- [ ] **Step 5: 实现 `readBackground`（`shell-background.ts`）**

查表 → 上限 → 等待 → 记账 → 拼文本。等待用 50ms 轮询即可：循环条件是「没到 `waitMs` 上限、没有未读输出、状态不是 `ended`、`ctx.abortSignal` 没被触发」，被触发就抛 `AbortError`（`e.name = 'AbortError'`，文案 `bash 被中断`，与现有 abort 路径同形）。记账：`readCount += 1`、`totalWaitedMs += 实际等待毫秒`、`lastRead = { progressed: 本次有新输出或状态变为 ended, waitedMs }`、有新输出清零 `emptyWaitStreak` 否则 `+1`（只对未结束的命令计）。

- [ ] **Step 6: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-tools-abort.test.ts`
Expected: 两个文件全绿（既有用例一条不动地通过——特别是「bash 正常执行」整组、「bash HOME 写拦截提示层」）。

- [ ] **Step 7: Commit**

```bash
git add electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/tests/agent/tools/shell-tools.test.ts electron/tests/agent/tools/shell-tools-abort.test.ts
git commit -m "feat: bash 到点不杀——转后台返回编号，bgId 读取后续输出与状态"
```

---

### Task 6: 显式后台——文件描述符当 stdio + 握手窗口

**Files:**
- Modify: `electron/src/main/agent/tools/shell-tools.ts:366-409`（`bashOnce` 开头的沙箱决策段抽成 `prepareShellSpawn`）、`:413-421` 与 `:453-467`（`killProcessGroup` 挪走并引用）、`execute`（加 `run_in_background` 分支）、`getDefs`（加参数）
- Modify: `electron/src/main/agent/tools/shell-background.ts`
- Test: `electron/tests/agent/tools/shell-background.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 `createFileTail` / `readFileHead`；Task 4 的 `registerBgCommand` / `findBgCommand` / `listBgCommands` / `takeBgCommands` / `bgLogDir` / `groupAlive` / `BG_HANDSHAKE_MS`；Task 5 的 `readBackground` / `BashRunResult`。
- Produces:

```ts
// electron/src/main/agent/tools/shell-background.ts
/** bashOnce 开头那段：查有效网络态 → resolveShellSpawn → 构造环境变量。blocked 的抛错语义不变 */
export async function prepareShellSpawn(command: string, ctx: ToolContext): Promise<{ plan: SpawnPlan; env: NodeJS.ProcessEnv }>;
/** 杀整个进程组（从 shell-tools.ts 原样挪来；bashOnce 与显式后台共用） */
export function killProcessGroup(child: ChildProcess): void;
/** 显式后台：日志落文件 + 握手窗口。启动就退出且进程组为空 → 形态 A；否则登记后台命令、形态 C */
export async function spawnExplicitBackground(command: string, ctx: ToolContext): Promise<BashRunResult>;
```

形态 C 括号一段逐字：`(已在后台启动；编号 {bgId}；输出持续写入日志 {outPath} 与 {errPath}。它只在本回合内有效，回合结束时回收——要留到后续回合的服务用 process_keep 保留。用 bash 传 bgId:"{bgId}" 读取输出与退出状态)`；启动命令在窗口内就退出但进程组里还有成员时，在「…与 {errPath}。」之后多一句 `启动命令已退出（exit_code: {code}），其子进程仍在运行。`。`run_in_background` 的参数说明：`true 时不等前台窗口，立即转入后台并返回编号（服务 / dev server / watch / 已知很耗时的命令）`。

握手窗口的规则（设计附录 B）：启动进程退出 → 探进程组，为空走形态 A（读日志头部、做写拦截检测、不登记后台命令、删日志目录），不为空登记并走形态 C（带那一句）；启动进程不退出就等满 `BG_HANDSHAKE_MS` 再登记、走形态 C（不做写拦截检测）。窗口内已交付的输出把 `FileTail` 的游标推过去。

- [ ] **Step 1: 写失败测试**——`shell-background.test.ts` 的夹具照搬 `shell-tools.test.ts` 的 1–82 行（permissive 沙箱状态、`vi.mock(path-resolve)`、`ctx`），另加 `vi.mock('node:child_process', …)` 包一层记录 spawn 选项再透传（`spawnOpts: Array<SpawnOptions>`）。文件内自定义 `bgIdOf` 与 `WRITE_BLOCKED_CMD`（同 `shell-tools.test.ts`）；`afterEach` 里 `takeBgCommands(ctx.streamSessionId)`；`itDarwin` 门控同 `shell-tools.test.ts`。会留下进程的用例末尾用带 `waitMs` 的读取等它结束。`exec` / `read` / `bgIdOf` / `启动 …` 四个简写同 Task 5；`计时` / `耗时` = 执行前后各取一次 `Date.now()` 之差（Task 5 的「没有新输出」一条同此）。

```ts
it('显式后台：约 1 秒内返回编号与日志路径，日志文件已创建', async () => {
  const r = 计时 await exec({ command: 'echo x; sleep 3', run_in_background: true });
  expect(耗时).toBeLessThan(2000);
  expect(r).toContain('已在后台启动'); expect(r).toContain('exit_code: null');
  expect(r).toContain(path.join(bgLogDir(bgId), 'out.log')); expect(r).toContain(path.join(bgLogDir(bgId), 'err.log'));
  expect(fs.readFileSync(outPath, 'utf8')).toContain('x');
  await read(bgId, 6000);
}, 15_000);
it('显式后台的 spawn 不建管道：stdio 是文件描述符', async () => {
  启动 { command: 'sleep 2', run_in_background: true };
  const opts = spawnOpts.at(-1)!;
  expect(opts.stdio?.[0]).toBe('ignore'); expect(typeof opts.stdio?.[1]).toBe('number'); expect(typeof opts.stdio?.[2]).toBe('number');
  await read(bgId, 6000);
}, 10_000);
it('握手窗口内启动进程退出且进程组为空 → 形态 A，不登记后台命令', async () => {
  const r = await exec({ command: 'exit 3', run_in_background: true });
  expect(r).toContain('exit_code: 3'); expect(r).toContain('sandbox: unsandboxed:'); expect(r).not.toContain('已在后台启动');
  expect(listBgCommands(ctx.streamSessionId)).toEqual([]);
});
it('握手窗口内启动进程退出、进程组里还有成员 → 形态 C 并带那一句', async () => {
  const r = await exec({ command: 'sleep 3 & echo started', run_in_background: true });
  expect(r).toContain('已在后台启动'); expect(r).toContain('启动命令已退出（exit_code: 0），其子进程仍在运行');
  expect(await read(bgId)).toContain('启动它的命令已退出（exit_code: 0），其子进程仍在运行');
  expect(await read(bgId, 6000)).toContain('已结束（exit_code: 0');
}, 15_000);
it('窗口到点启动进程还在 → 形态 C；之后结束读到退出码', async () => {
  const r = await exec({ command: 'sleep 1.6; exit 7', run_in_background: true });
  expect(r).toContain('已在后台启动');
  expect(await read(bgId)).toContain('运行中（');
  expect(await read(bgId, 6000)).toContain('已结束（exit_code: 7');
}, 15_000);
it('显式后台同样上报进程组', async () => {
  启动 { command: 'sleep 2', run_in_background: true };
  // 临时替换 process.send 为收集器（遇到 net-trust-op 抛错，同 shell-tools.test.ts「进程组上报」），finally 复原
  expect(sent.some((m) => m.type === 'proc-group:register')).toBe(true);
  await read(bgId, 6000);
}, 10_000);
it('等待中的读取在用户停止时抛 AbortError，进程组被杀', async () => {
  // 同 Task 5 的 abort 用例，命令改 { command: 'sleep 30', run_in_background: true }，流的 ctx.streamSessionId 是本文件的值
  await expect(reading).rejects.toThrow(/被中断/);
  await vi.waitFor(() => expect(groupAlive(pgid)).toBe(false), { timeout: 3000 });
}, 10_000);
itDarwin('握手窗口内启动就退出且命中写拦截签名 → 走拦截流程', async () => {
  // strict + seatbelt 可用（同 shell-tools.test.ts 的 darwin 夹具）；__setBashWriteWaitForTest({ wait: async () => ({ kind: 'denied' }) })，finally 复位
  expect(await exec({ command: WRITE_BLOCKED_CMD, run_in_background: true })).toContain('用户已拒绝授权');
}, 10_000);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts`
Expected: FAIL（`run_in_background` 被忽略，命令跑到前台超时后转后台，没有日志路径）。

- [ ] **Step 3: 抽 `prepareShellSpawn`**——把 `bashOnce` 里「`queryNet` → `resolveShellSpawn` → `env` 构造 → PATH 合并」那一段原样搬进 `shell-background.ts` 的 `prepareShellSpawn`，`bashOnce` 改为调用它。跑 `shell-tools.test.ts` 确认逐字不变。

- [ ] **Step 4: 实现 `spawnExplicitBackground` 并接进 `execute`**（`run_in_background === true` 时在黑名单检查之后走它，结果同样交给 `execute` 里现有的写拦截循环）。显式后台没有管道，启动进程一退出 `close` 就到——所以它的「已结束」要在读取时判：`readBackground` 里 `cmd.mode === 'explicit'` 且状态为 `shell-exited` 时探一次 `groupAlive(cmd.pgid)`，进程组空了就置 `ended`。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts tests/agent/tools/shell-tools.test.ts`
Expected: 全绿。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/tests/agent/tools/shell-background.test.ts
git commit -m "feat: bash 显式后台——输出直接落文件，启动握手窗口"
```

---

### Task 7: 结束时的写拦截检测与运行中提示

**Files:**
- Modify: `electron/src/main/agent/tools/shell-tools.ts:313-364`（`execute` 的循环抽成 `runWriteGate`；`bashOnce` 加第 4 个参数）
- Modify: `electron/src/main/agent/tools/shell-background.ts`（`readBackground` 加门控回调）
- Test: `electron/tests/agent/tools/shell-background.test.ts`（追加一个 `describe`）

**Interfaces:**
- Produces:

```ts
// shell-tools.ts（ShellTools）
/** 写拦截硬门控循环：上报 → 等待 → 放行则按 restart 重执行（最多 WRITE_WAIT_MAX_ROUNDS 轮）。行为与抽出前的内联循环逐字一致 */
private async runWriteGate(command: string, first: BashRunResult, ctx: ToolContext, restart: () => Promise<BashRunResult>): Promise<string>;
private async bashOnce(command: string, timeoutMs: number, ctx: ToolContext, restartOf?: string): Promise<BashRunResult>;
// shell-background.ts
export async function spawnExplicitBackground(command: string, ctx: ToolContext, restartOf?: string): Promise<BashRunResult>;
/** gate：命令已结束、且累计输出命中写拦截签名时调用；返回非 null 即以它作为这次读取的结果 */
export async function readBackground(bgId: string, waitMs: number, ctx: ToolContext, gate: (cmd: BgCommand) => Promise<string | null>): Promise<string>;
```

`restartOf` 存在时，形态 B / C 的括号一段以 `已获得授权并重新启动（原编号 {restartOf}）。` 开头。运行中读到签名的提示逐字：`（输出里有写拒绝的字样。这条命令还在运行，没有自动发起授权；如果它确实因为写不进去而出错，请与用户协商授权目录）`，放在该次读取文本的末尾。

- [ ] **Step 1: 写失败测试**（整组 `itDarwin`——检测只认 `seatbelt/` / `bwrap/` 开头的沙箱标记；`beforeEach` 切到 strict + seatbelt 可用，夹具同 Task 6 的 `itDarwin` 用例；`WRITE_BLOCKED_HINT` 从 `tools/sandbox-write-hint` import。辅助函数在该文件的辅助区定义：`captureSend()` 把 `process.send` 换成收集器并返回数组——遇到 `net-trust-op` 抛错，同 `shell-tools.test.ts`「进程组上报」那条；`restoreSend()` 复原；每条用例的 vitest 超时给 `20_000`（第一条 `15_000`）。带签名的命令一律写成「先睡过转后台那一刻再输出」，才会走到读取时的检测：auto 用 `{ command: "sleep 1.2; echo 'x: Operation not permitted'; exit 1", timeoutMs: 1000 }`，explicit 加 `run_in_background: true`）

```ts
describe('后台命令的写拦截（设计 R6：只在结束时检测）', () => {
  it('运行中读到签名 → 只追加提示：不上报、不杀进程', async () => {
    const first = 启动 { command: "echo 'Permission denied'; sleep 2", timeoutMs: 1000 };
    expect(first).toContain('Permission denied');                  // 签名在形态 B 里已经交付过
    const r = await read(bgId);
    expect(r).toContain('输出里有写拒绝的字样'); expect(r).not.toContain(WRITE_BLOCKED_HINT);
    expect(sent.some((m) => m.type === 'write-blocked-report')).toBe(false);
    expect(await read(bgId, 6000)).toContain('已结束（exit_code: 0');
  });
  it('auto：已结束后的第一次读取命中 → 上报 → 放行 → 按前台调用重启', async () => {
    // wait 替身记录入参、返回 covered
    const r = await read(bgId, 6000);
    expect(r).toContain(`已获得授权并重新启动（原编号 ${bgId}）`); expect(r).toContain('已转入后台');
    expect(waits).toHaveLength(1);
    expect(report.dirs.length).toBeGreaterThan(0);                 // report = sent 里第一条 write-blocked-report
    expect(findBgCommand(bgId, ctx.streamSessionId)!.status).toBe('ended');
    await read(bgIdOf(r), 6000);                                   // 新编号是另一条后台命令，等它结束
  });
  it('explicit：已结束后的第一次读取命中 → 放行 → 显式后台重启', async () => {
    const r = await read(bgId, 6000);
    expect(r).toContain(`已获得授权并重新启动（原编号 ${bgId}）`); expect(r).toContain('已在后台启动');
    await read(bgIdOf(r), 6000);
  });
  it('拒绝 / 超时：返回现有文案，不重启', async () => {
    for (const [kind, expected] of [['denied', '用户已拒绝授权'], ['timeout', '授权等待超时']]) {
      wait 替身返回 kind；启动带签名的 auto 命令；
      expect(await read(bgId, 6000)).toContain(expected);
    }
  });
  it('没有签名的命令结束 → 不上报；检查过一次的不再检查', async () => {
    // wait 替身每次调用 push 一个计数、返回 denied
    带签名的命令：读两次（第二次 waitMs 缺省）→ expect(waits).toHaveLength(1);
    不带签名的命令 'sleep 1.2; echo ok'：读一次 → sent 里没有 write-blocked-report;
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts`
Expected: FAIL（读取时没有上报、没有重启）。

- [ ] **Step 3: 抽 `runWriteGate`**——`execute` 里现有的 `for (let round = 0; last.blocked …)` 循环原样搬进 `runWriteGate`（上报消息的 `command` 字段取参数），前台路径改为 `return this.runWriteGate(command, await this.bashOnce(command, timeoutMs, ctx), ctx, () => this.bashOnce(command, timeoutMs, ctx));`。跑 `shell-tools.test.ts` 的「bash HOME 写拦截提示层」整组确认不变。

- [ ] **Step 4: 实现结束时的检测**

`readBackground` 在读到「已结束」且 `!cmd.endedChecked` 时置 `endedChecked = true`，用 `detectWriteBlocked(cmd.sandboxTag, cmd.command, cmd.err.detectWindow(BG_DETECT_WINDOW_CHARS), cmd.out.detectWindow(BG_DETECT_WINDOW_CHARS))` 判定；命中则 `return gate(cmd)`。`ShellTools` 传入的 `gate` 构造 `BashRunResult { blocked: true, dirs: normalizeGrantDirs(extractBlockedPaths(cmd.command, \`${err}\n${stdout}\`, '', ctx.workspaceDir), os.homedir()) }` 并调 `this.runWriteGate(cmd.command, blocked, ctx, () => cmd.mode === 'explicit' ? spawnExplicitBackground(cmd.command, ctx, cmd.bgId) : this.bashOnce(cmd.command, cmd.timeoutMs, ctx, cmd.bgId))`。未结束时读到签名只追加提示（`endedChecked` 不动）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts tests/agent/tools/shell-tools.test.ts`
Expected: 全绿。

- [ ] **Step 6: Commit**

```bash
git add electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/tests/agent/tools/shell-background.test.ts
git commit -m "feat: 后台命令结束时的写拦截检测——运行中只提示不杀进程"
```

---

### Task 8: 循环检测的豁免接线与流收尾清理

**Files:**
- Modify: `electron/src/main/agent/runtime-entry.ts:60`（import）、`:1597-1600`（`sendEndChunk`）、`:2168-2184`（串行路径的签名统计）、`:2339-2352`（dispatch 段的签名统计）
- Test: `electron/tests/agent/runtime-loop-guard-bg-read.test.ts`（新建）

**Interfaces:**
- Consumes: Task 4 的 `isExemptBgReadCall` / `disposeBgCommands` / `registerBgCommand` / `listBgCommands`；Task 5 的真实 `ShellTools`。
- Produces: 聊天循环里豁免的读取调用不进 `recentToolCallSignatures`；每条流的 end chunk 发出后该流的后台命令表被清空。

- [ ] **Step 1: 写失败测试**——驱动方式照 `tests/agent/abort-inflight-tool.test.ts`（mock `llm-provider` 与 `electron`、`runMigrations` / `closeDb`、`process.send` 捕获 chunk 到 `sentChunks`、真实 `runChatLoop`），`toolModules: [new ShellTools()]`，`workspaceDir` 给真实临时目录，沙箱夹具照 `shell-tools.test.ts` 的 `beforeEach`，每条用例的 vitest 超时给 `20_000`（末条 `15_000`）。provider 是「跟着上一条结果走」的，这是本任务定下的驱动方式：

```ts
/** 第 1 轮发 startArgs；之后每轮从上一条 bash tool_result 里取编号发 readArgs(编号, 第几次读取)；
 *  读满 reads 次后发 finalText。tool_result 的 result 里用 /编号 (bg-[0-9a-f]{6})/ 取编号 */
function bgReadProvider(startArgs: Record<string, unknown>,
  readArgs: (bgId: string, readNo: number) => Record<string, unknown>, reads: number, finalText: string): void;
// 轮次形态同 abort-inflight-tool.test.ts 的 mockProviderMultiRound：
//   tool_use { id: 'c-start' | `c-read-${n}`, name: 'bash', arguments } + done(tool_use)；收尾 text + done(stop)
const lastToolResult = (): string => /* sentChunks 里最后一条 tool_result 的 result */;
```

```ts
it('带等待的读取连续 4 次不触发循环检测，回合正常收尾', async () => {
  bgReadProvider({ command: 'sleep 5; echo done', timeoutMs: 1000 }, (bgId) => ({ bgId, waitMs: 1200 }), 4, '完成');
  const stats: RunChatLoopStats = { toolCallsUsed: 0 };
  expect(await runChatLoop('room', '跑一条长命令', makeConfig(), makeContext(), stats)).toBe('完成');
  expect(stats.toolCallsUsed).toBe(5);
  expect(sentChunks.some((c) => c.result?.includes('已强制终止防循环'))).toBe(false);
  expect(lastToolResult()).toContain('已结束（exit_code: 0');
});
it('不带等待时间的即时轮询连续 3 次 → 回合被循环检测终止', async () => {
  bgReadProvider({ command: 'sleep 8', timeoutMs: 1000 }, (bgId) => ({ bgId }), 6, '不该到这里');
  expect(await runChatLoop('room', '空转', makeConfig(), makeContext())).toContain('已强制终止防循环');
});
it('对已结束命令带等待读取连续 3 次 → 回合被循环检测终止', async () => {
  // 第 1 次读 3000ms 读到结束；之后三次 100ms——签名相同、命令已结束，不豁免
  bgReadProvider({ command: 'sleep 1.2', timeoutMs: 1000 }, (bgId, n) => ({ bgId, waitMs: n === 1 ? 3000 : 100 }), 4, '不该到这里');
  expect(await runChatLoop('room', '读已结束的命令', makeConfig(), makeContext())).toContain('已强制终止防循环');
});
it('流收尾：后台命令表清空、未保留的日志目录删除、已保留的保留', async () => {
  // 一个测试工具模块 reg_tool：execute 里为当前流登记两条 explicit 后台命令
  //（bg-keep01 / bg-lose01，logDir 已建，out / err 用 createFileTail），分别标 kept = true / false，返回 'ok'
  // provider：第 1 轮调 reg_tool，第 2 轮 text '收尾'
  expect(await runChatLoop('room', '登记', makeConfig(), ctx)).toBe('收尾');
  expect(listBgCommands(startChunk.streamSessionId)).toEqual([]);
  expect(fs.existsSync(path.join(resolveBashBgDir(), 'bg-keep01'))).toBe(true);
  expect(fs.existsSync(path.join(resolveBashBgDir(), 'bg-lose01'))).toBe(false);
}, 15_000);
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/runtime-loop-guard-bg-read.test.ts`
Expected: 第 1 条 FAIL（读到第 3 次回合被「检测到连续 3 次重复操作」终止）；第 4 条 FAIL（表没清、目录没删）。

- [ ] **Step 3: 接线**

- 两处签名统计（串行路径 :2170–2184、dispatch 段 :2340–2352）都包进 `if (!isExemptBgReadCall(<该调用>.name, <该调用>.arguments, streamSessionId)) { …原有 push / 窗口 / dupCount 判断… }`。dispatch 段只会有 `dispatch:` 调用，包它是为了让两处的规则同源。
- `sendEndChunk` 在 `sendStreamChunk(chunk)` 之后加 `disposeBgCommands(streamSessionId)`。

- [ ] **Step 4: 跑测试确认通过，并确认既有的循环检测锁不动**

Run: `cd electron && node scripts/test.mjs tests/agent/runtime-loop-guard-bg-read.test.ts tests/agent/interrupt-cascade-e2e.test.ts tests/agent/abort-inflight-tool.test.ts`
Expected: 全绿（`interrupt-cascade-e2e.test.ts:392–394` 那条「已强制终止防循环」照旧通过）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/runtime-entry.ts electron/tests/agent/runtime-loop-guard-bg-read.test.ts
git commit -m "feat: 循环检测豁免真在等的读取；流收尾清理后台命令"
```

---

### Task 9: 文案与进程三件套

**Files:**
- Modify: `electron/src/main/agent/tools/shell-tools.ts:209-210`（`SHELL_DESC_BASE_COMMON`）、`:225-226`（`SHELL_DESC_BASE_POSIX_PROCESS`）、`:298`（`timeoutMs` 的说明）
- Modify: `electron/src/main/agent/tools/process-tools.ts:36-41`（`process_keep` 说明）、`:85-98`（`executeList`）、`:131-157`（`executeKeep`）
- Test: `electron/tests/agent/tools/shell-tool-description.test.ts:76-90`、`electron/tests/agent/tools/shell-tools.test.ts`（追加一条）、`electron/tests/agent/tools/process-tools.test.ts`（追加）

**Interfaces:**
- Consumes: Task 4 的 `listBgCommands` / `takeBgCommands` / `registerBgCommand` / `markBgKeptByPgid` / `bgStatusLabel`。

文案逐字：

- `SHELL_DESC_BASE_COMMON` = `默认在前台等待 30s（timeoutMs 可调，最长 120s）；到点还没结束不会杀进程，而是转入后台并返回编号——之后用 bgId 读取它的后续输出与退出状态。不会自行结束的命令（服务、dev server、watch）和已知很耗时的命令，直接传 run_in_background: true。stdout+stderr 每次各截断 10KB。退出码非 0 不抛错。每条命令独立 shell，cd 不持久。`
- `SHELL_DESC_BASE_POSIX_PROCESS` = `bash 启动的所有进程（含 & 启动的后台进程与转入后台的命令）都在本回合内有效，回合结束时由平台统一回收；要留到后续回合的服务用 process_keep 保留——不要依赖未经保留的后台服务（下回合需重启）。` + 原后半句不变。
- `timeoutMs` 说明 = `前台等待上限毫秒，默认 30000，最大 120000；到点未结束转入后台，不杀进程`
- `process_keep` 说明 = `把本回合 bash 启动的服务标记为「保留」——回合结束后继续存活。两类情况应当保留：用户明确要求保留；或本会话后续还要继续使用的服务（例如你为端到端测试起的环境，稍后还要修了再测）。一次性命令和无人使用的服务不要保留（回合结束平台自动回收即可）。要保留的服务请用 bash 的 run_in_background 启动——它的输出直接写文件，不依赖 agent 的运行时进程；前台启动（含到点转后台）的服务保留之后不保证长期存活。三选一指定目标（推荐 port）。上限：每工作空间 5 个保留服务，超出需先 process_kill 关旧的。保留服务的生命周期：app 会话内有效（应用重启即全部回收）；用完可用 process_kill(port) 关闭。`
- `process_list` 新增行：`后台命令 {bgId}：{bgStatusLabel}  {命令首行}`，排在现有进程组信息之前。

- [ ] **Step 1: 写失败测试**

`shell-tool-description.test.ts`：把 `expected` 数组里第 3、4 个字符串换成上面两段新文案；追加一条：

```ts
it('三平台共有段都讲了转后台与显式后台，且 win32 仍不携带 POSIX 专属断言', () => {
  for (const [p, s] of [['linux', null], ['darwin', null], ['win32', 'pwsh.exe'], ['win32', null]] as const) {
    const d = shellToolDescription(p, s);
    expect(d).toContain('转入后台并返回编号'); expect(d).toContain('run_in_background: true'); expect(d).toContain('bgId');
  }
  expect(shellToolDescription('win32', 'pwsh.exe')).not.toContain('& 启动');
});
```

`shell-tools.test.ts` 追加：

```ts
it('bash 的参数表：五个参数与逐字说明', () => {
  const props = (new ShellTools().getDefs()[0]!.inputSchema as { properties: Record<string, { description?: string }> }).properties;
  expect(Object.keys(props)).toEqual(['command', 'timeoutMs', 'run_in_background', 'bgId', 'waitMs']);
  expect(props.timeoutMs!.description).toBe('前台等待上限毫秒，默认 30000，最大 120000；到点未结束转入后台，不杀进程');
  expect(props.run_in_background!.description).toBe('true 时不等前台窗口，立即转入后台并返回编号（服务 / dev server / watch / 已知很耗时的命令）');
  expect(props.bgId!.description).toBe('读取后台命令：传入 bash 返回的后台命令编号（如 "bg-3f9a2c"），与 command 二选一；返回尚未读过的输出与状态');
  expect(props.waitMs!.description).toBe('配合 bgId：最多等待新输出或结束的毫秒数，默认 0，最大 120000；等待一条还在运行的命令时建议带上，不必反复空轮询');
});
```

`process-tools.test.ts` 追加（后两条要模拟主进程应答：`process.send` 被调时按 `op` 回 `{ type: 'process-op:result', requestId, ok: true, payload }`，经 `emitChildIpcMessage`（`../child-ipc-sim`）投递，并临时 `process.on('message', handleProcessOpResult)`（`process-bridge` 导出）；用例末尾复原 `process.send` 并摘掉监听）：

```ts
it('process_keep 的说明：两类情况应当保留，并指向 run_in_background', () => {
  const def = tools.getDefs().find((d) => d.name === 'process_keep')!;
  expect(def.description).toContain('本会话后续还要继续使用的服务');
  expect(def.description).toContain('run_in_background');
  expect(def.description).not.toContain('仅用户明确要求保留时使用');
});
it('process_list：先列本回合的后台命令，再列进程组；两者都没有时是原文案', async () => {
  takeBgCommands(ctx.streamSessionId);
  expect(await tools.execute('process_list', {}, ctx)).toContain('本回合无存活的后台进程组');   // 应答 payload { groups: [] }
  const cmd = registerBgCommand({ streamSessionId: ctx.streamSessionId, command: 'echo hi\n第二行', mode: 'auto', timeoutMs: 30000,
    pgid: null, sandboxTag: 'unsandboxed:test', out: createMemoryTail(1024), err: createMemoryTail(1024) });
  const r = await tools.execute('process_list', {}, ctx);
  expect(r.split('\n')[0]).toMatch(new RegExp(`^后台命令 ${cmd.bgId}：运行中（已运行 \\d+s）  echo hi$`));
  takeBgCommands(ctx.streamSessionId);
});
it('process_keep 成功后把对应进程组的后台命令标成已保留', async () => {
  const cmd = registerBgCommand({ /* 同上，command: 'sleep 9' */ pgid: 777, /* … */ });
  await tools.execute('process_keep', { port: 8080 }, ctx);       // 应答 payload { pgid: 777, port: 8080 }
  expect(cmd.kept).toBe(true);
  takeBgCommands(ctx.streamSessionId);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-tool-description.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/process-tools.test.ts`
Expected: FAIL（文案还是旧的、`process_list` 不列后台命令）。

- [ ] **Step 3: 换文案、改 `executeList` / `executeKeep`**（`executeKeep` 在拿到应答后调 `markBgKeptByPgid(res.pgid)`；`executeList` 在进程组信息之前拼后台命令的行）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-tool-description.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/process-tools.test.ts tests/agent/tools-catalog.test.ts`
Expected: 全绿（目录完备性锁 `tools-catalog.test.ts` 不受影响——条目数不变）。

- [ ] **Step 5: Commit**

```bash
git add electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/process-tools.ts electron/tests/agent/tools/shell-tool-description.test.ts electron/tests/agent/tools/shell-tools.test.ts electron/tests/agent/tools/process-tools.test.ts
git commit -m "feat: bash 与进程三件套的说明——转后台、显式后台、保留的适用情况"
```

---

### Task 10: 渲染层——读取调用的摘要

**Files:**
- Modify: `renderer/src/lib/describe-tool-call.ts:41-45`
- Test: `renderer/src/lib/describe-tool-call.test.ts`（追加两条）

- [ ] **Step 1: 写失败测试**

```ts
it('bash 读取后台命令（带 bgId、不带 command）→ 摘要是「读取后台命令 <编号>」', () => {
  expect(describeToolCall('bash', { bgId: 'bg-3f9a2c', waitMs: 1000 })).toEqual({ summary: '读取后台命令 bg-3f9a2c', extraArgs: [] });
});
it('bash 带 command 时摘要仍是命令首行（bgId 不参与）', () => {
  expect(describeToolCall('bash', { command: 'echo hi', bgId: 'bg-3f9a2c' }).summary).toBe('echo hi');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/describe-tool-call.test.ts`
Expected: 第 1 条 FAIL（摘要为空串）。

- [ ] **Step 3: 实现**——在 `if (toolName === 'bash')` 分支里，`command` 不是字符串而 `bgId` 是字符串时返回 `{ summary: \`读取后台命令 ${args.bgId}\`, extraArgs: [] }`；其余不变。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/lib/describe-tool-call.test.ts`
Expected: 全绿。

- [ ] **Step 5: Commit**

```bash
git add renderer/src/lib/describe-tool-call.ts renderer/src/lib/describe-tool-call.test.ts
git commit -m "feat: 会话里的工具调用行显示「读取后台命令 <编号>」"
```

---

### Task 11: 文档与全量门禁

**Files:**
- Modify: `docs/specs/2026-12-07-bash-background-tasks-design.md`（头部状态）、`docs/specs/2026-08-04-v1.5-builtin-tool-library-design.md`（bash 定义处加注）、`docs/2026-08-14-system-feature-inventory.md:175`、`AGENTS.md`、`CHANGELOG.md`、`.omo/feature-matrices/2026-12-07-bash-background-tasks.md`

- [ ] **Step 1: 写文档**

- 设计稿头部状态改成 `**已实施**（待真机验收）`；实施期若有与设计不一致的地方，记进文末「附录 C · 实施期修订」。
- 08-04 设计的 bash 定义（`timeoutMs` 说明与「超时 SIGKILL」）上方加一行：`> 2026-12-07 起超时语义已改：到点转后台、不杀进程，并新增显式后台与读取两种调用形态——以 \`docs/specs/2026-12-07-bash-background-tasks-design.md\` 为准。`
- 功能全景清单 Shell 一行的「30s 超时 SIGKILL」后面加 `（2026-12-07 起到点转后台，见设计稿）`。
- `AGENTS.md`：「架构关键点」加一条，以取舍一句话「**到点不杀，转后台——一条命令可以活得比一次调用久；一套服务要活得比一个回合久，靠保留**」开头，要点写清——不新增工具名（三种调用形态同名 `bash`）；前台路径不动；两种后台形态与两种输出通道（到点转后台走管道只保证回合内、显式后台落文件可保留跨回合）；写拦截只在命令结束时检测；循环检测只豁免「真在等」的读取（两道上限：累计等待 60 分钟、读取 300 次）；回收规则不变；日志根目录 `<userData>/tmp/bash-bg` 两侧经 `paths.ts` 同算；已知限制（Linux `--die-with-parent`、到点转后台的命令保留后不保证存活、启动清扫可能误杀守护化服务）。「关键文档」加设计稿与实施计划两行；「常见陷阱」表里「测试命令多带了位置参数」一行的取数清单末尾追加本次的全量数字。
- `CHANGELOG.md`「未发布」最上面加一节 `## [未发布] — bash 长命令转后台`，按既有条目的写法（依据 spec + 取舍一句话 + 判定与契约 / 生效层 / 已知限制分段，引用提交号）。
- 矩阵：实施期若发现新的消费点，按 W3 的格式追加进「反查」节并裁定。

- [ ] **Step 2: 类型检查与 lint**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 0 错误。另外对本次新增 / 修改的测试文件手工跑 eslint（electron 的 lint 不扫 `tests/`）：`cd electron && npx eslint tests/sandbox/inherited-fd-log.test.ts tests/agent/bash-bg-logs.test.ts tests/agent/tools/background-output.test.ts tests/agent/tools/background-tasks.test.ts tests/agent/tools/shell-background.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/shell-tools-abort.test.ts tests/agent/runtime-loop-guard-bg-read.test.ts tests/agent/tools/process-tools.test.ts` → 0 错误。

- [ ] **Step 3: 全量测试，两个 workspace 依次各跑一遍，取数**

Run: `cd electron && node scripts/test.mjs`，然后 `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 两个都全绿。记下汇总行的文件数 / 用例数 / 平台条件跳过数，并与分支起点（`main` 上的同一命令）对比——净增的文件数与用例数应当能由本计划的测试清单解释。

- [ ] **Step 4: Commit**

```bash
git add docs/specs/2026-12-07-bash-background-tasks-design.md docs/specs/2026-08-04-v1.5-builtin-tool-library-design.md docs/2026-08-14-system-feature-inventory.md AGENTS.md CHANGELOG.md
git commit -m "docs: bash 长命令转后台——设计状态、AGENTS.md 要点与研发账本"
```

---

### Task 12: 真机验收与回填

用 `momo-acceptance` 技能（隔离实例 + CDP 接管 + 稳定报告）。夹具工作空间里放一个仿真启动脚本 `start-all.sh`：

```sh
#!/bin/sh
# 仿真 ERP 启动脚本：拉起两个「服务」后自己返回
python3 -m http.server 18081 --directory "$PWD/svc-a" >/tmp/momo-a2-a.log 2>&1 &
python3 -m http.server 18082 --directory "$PWD/svc-b" >/tmp/momo-a2-b.log 2>&1 &
echo started
```

（`svc-a` / `svc-b` 各放一个 `index.html`。）一个会跑几分钟的假测试脚本 `e2e.sh`：`sleep 150; echo "3 passed, 0 failed"; exit 0`。

- [ ] **Step 1: A1 存量与 builtin**——升级前就勾了 bash 的存量 agent 与 builtin `general-assistant`（都不重新保存）：到点转后台、`bgId` 读取、显式后台三种形态都可用。证据：会话里的工具调用行与结果文本截图。
- [ ] **Step 2: A2 负责人的回路（推荐路径）**——让 agent「用 `start-all.sh` 把服务起起来，等就绪后用浏览器打开两个地址确认页面能开，然后保留服务」：确认它用 `run_in_background: true` 启动、拿到编号与「启动命令已退出，其子进程仍在运行」、健康检查（`curl`）通过、浏览器工具访问到页面、`process_keep` 成功；回合结束后改一项能力触发运行时重配置，确认两个端口仍在监听、`/tmp/momo-a2-a.log` 仍在增长；新回合里让 agent `curl` 两个地址仍通；`process_kill` 关掉。证据：每一步的命令输出 / 截图。
- [ ] **Step 3: A3 没料到会跑很久的命令**——新会话里不给任何提示地让 agent「运行 `./start-all.sh`」（它多半不传 `run_in_background`）：确认 30 秒后返回形态 B、服务活着、回合内健康检查与浏览器访问都通。只验回合内。
- [ ] **Step 4: A4 几分钟的测试脚本**——让 agent「后台跑 `./e2e.sh`，等它跑完告诉我结果」：确认它用显式后台 + 带 `waitMs` 的读取，连续读 3 次以上回合没有被循环检测终止，最后拿到 `exit_code: 0` 与 `3 passed, 0 failed`；`tail` 日志路径可读。
- [ ] **Step 5: A5 停止**——显式后台起 `sleep 300`，读取等待中点停止：进程组被杀（`process_list` 为空、`pgrep -f 'sleep 300'` 无结果）。
- [ ] **Step 6: P2 事后截图**——会话里读取调用的摘要行（「读取后台命令 bg-…」）与智能体详情卡里 `bash` 的描述（变长后的样子），明暗各一张。
- [ ] **Step 7: 回填**——报告落 `.omo/qa-reports/2026-12-07-bash-background-tasks/report.md`；S0 / S1 与 A1–A5 的结果回填设计稿 §8；矩阵 W5 每格回填证据（测试名 / 截图 / 日志行号），取数清单末尾补上最终数字。发现的缺陷先修再复验（定点复验记 `report-recheck.md`）。

验收发现的缺陷按 `momo-debug-rules` 走（先复现后修复、带回归锁）；全部通过后进 `finishing-a-development-branch`。

---

## 执行期修订（2026-12-07 / 08）

按仓库惯例计划原文不改、以执行台账为准（`.superpowers/sdd/2026-12-07-bash-background-tasks/progress.md`）；这里只列要点并指向台账。任务书的测试稿是「名字 + 断言」的压缩写法，执行期发现的计划缺陷与裁定（择要）：

- 任务 3：`'中'` 的字节写错（`e3 b8 ad` → `e4 b8 ad`）；`detectWindow` 漏了两条用例。
- 任务 5：「单次读取 10KB」一条的命令 `yes a | head -c 30000` 每行带换行，换成 `head -c 30000 /dev/zero | tr '\0' a`；`required` 未处理（去掉）；`close` 处理器提前返回导致沙箱临时 profile 漏清理（清理循环提到最上面）。
- 任务 4 / 6：状态短语「启动**它的**命令已退出」在任务 4 的测试稿里漏了两个字，按设计稿改正。
- 任务 6：显式后台的结束探测只在等待循环前后各一次（白等到 `waitMs`）、`close` 时无条件摘 abort 监听、删目录没有兜底——修复轮补齐。
- 任务 7：测试 1 的前提与 R6 矛盾（签名在形态 B 里交付、结束时却断言不上报），改写成「运行中只提示、结束后才门控」两段；检测不看命令文本、累计输出含转后台之前的部分；「放行」用例的 `bgIdOf(r)` 取到的是原编号；一组用例漏了 `itDarwin`。
- 任务 8：两处接线与收尾清理以 `ctx.streamSessionId` 为键（后台命令表按它归属；聊天循环的局部 `streamSessionId` 在测试夹具里与它不相等，给 `runChatLoop` 传第 8 个参数覆盖值才与生产一致）；循环层的第四条锁（到上限之后照常终止）落在谓词层（`isExemptBgReadCall` 的真值表）；夹具编号 `bg-keep01` / `bg-lose01` 不是合法编号（`BG_ID_RE`），改为自动生成编号。
- 任务 9：`process_keep` 说明与 `process_list` 的测试锁由片段 / 子串改成整句 / 整段。
- 评审各轮查出的 Important 与修复提交见台账「执行记录」；停靠的小项（整分支评审分拣）也在台账里。
- 测试上的教训（已写进 AGENTS.md「常见陷阱」）：读取在「有新输出」上返回可以早于 `close` 几毫秒——断言进程结束后的副作用（profile 清理、状态 `ended`）前先用 `vi.waitFor` 钉住终态，不要拿读取返回的时机当进程已结束。
- 任务 12 拆成 12a（验收夹具：mock LLM + 仿真工作空间）/ 12b（真机执行：三轮——首轮、撤回误报 D1 的复验轮、验证 Task 13 修复的第二轮复验）/ 12c（文档回填）三步；结果 pass 28 / 总 28，报告 `.omo/qa-reports/2026-12-07-bash-background-tasks/report.md`（gitignored）。
- 任务 12 的剧本修订（对照上文 Task 12 原文）：A3 改用 `start-fg.sh`——原文的 `start-all.sh` 前台会立即返回（两个服务重定向输出后 `&`，脚本一退管道就关），`e2e.sh` 只有 25 秒（小于缺省等待 30 秒），都触发不了到点转后台；A3 不带 `timeoutMs`。A4 的 `tail` 日志放在同一回合的剧本里——回合收尾会删除未保留的显式后台日志目录。A2 的服务日志文件名是 `/tmp/momo-qa-svc-{a,b}.log`（原文写的是 `/tmp/momo-a2-a.log`）；A2 的浏览器信任门走了「本次会话允许」（隔离实例内的一次性授权，预案是判 blocked）。P2② 的渲染面是编辑弹窗的工具面板——资源库详情卡里 `bash` 只是一个 chip，描述全文不在详情卡渲染。
- 计划外新增 Task 13：验收查出编辑弹窗工具面板的说明条放不下时压页脚、把名牌挤没（`bash` 说明加长暴露的既有布局根因）——`CapabilityPanel` 的 `Strip` 改成可收缩、只有说明正文内滚、名牌区保底一行，放得下时布局逐像素不变；提交 `97dafaf8`、`6142515b`（详见设计附录 C16）。
- 任务 11 的全量门禁取数时 `electron/dist` 早于任务 8–10 的提交，两个依赖 dist 的测试文件跑的是旧产物，重建后补跑通过（教训已进 AGENTS.md「常见陷阱」的「新 worktree 跑 electron 套件」一行）。
