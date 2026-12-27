// electron/tests/agent/tools/sandboxed-exec.test.ts
//
// execSandboxed 行为锁（spec 2026-11-03 §5.2）：env 白名单 / 超时强杀 /
// 输出炸弹截断 / abort 即时中止 / 退出码与 stdio 透传。
// 全用例钉死 permissive + state=null → plain 路径（不依赖宿主沙箱可用性）。
// 文末另有一组（整分支评审 M8）：darwin + strict + seatbelt 的真沙箱下，自启动位置的写失败在
// stderr 尾部附固定提示——HOME 指到临时目录（buildPolicy 的清单与子进程的 os.homedir() 都读它）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setSandboxStateForTest } from '../../../src/main/sandbox/probe';
import { __setSandboxSettingsForTest } from '../../../src/main/sandbox/settings';
import { execSandboxed } from '../../../src/main/agent/tools/shared/sandboxed-exec';
import { HARD_CREDENTIAL_HINT, NO_APPROVABLE_TARGET_HINT, NO_SESSION_APPROVAL_HINT } from '../../../src/main/agent/tools/sandbox-write-hint';
import { OPEN_EXTERNAL_HINT_RUN_JS } from '../../../src/main/agent/tools/sandbox-open-hint';
import { closeDb, runMigrations } from '../../../src/main/storage/db';
import { appendUserRule } from '../../../src/main/sandbox/permissions/store';

// 登录 shell PATH 探测替身（进程边界 mock，momo-test-rules）：探测结果钉为
// 确定目录，mergePathEntries 保留真实实现（与 shell-tools.test.ts 同形）。
vi.mock('../../../src/main/sandbox/path-resolve', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/sandbox/path-resolve')>();
  return { ...actual, resolveLoginShellPath: vi.fn(async () => '/opt/momo-login-test/bin') };
});

const NODE = process.execPath;
// 测试环境为纯 node：ELECTRON_RUN_AS_NODE 是 no-op（无害）；打包环境 execPath=
// electron 二进制，该 env 使其以 node 模式启动——协议由本测试锁定。
const ENV = { ELECTRON_RUN_AS_NODE: '1' };
const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-sbxexec-'));
let dataDir = '';
let previousDataDir: string | undefined;

beforeEach(() => {
  previousDataDir = process.env.AP_USER_DATA_DIR;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-sbxexec-data-'));
  process.env.AP_USER_DATA_DIR = dataDir;
  runMigrations();
  __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
  __setSandboxStateForTest({ platform: process.platform, sandboxTool: null, toolVersion: null, available: false, unavailableReason: '单测钉 plain', windowsShell: null, executionPolicy: null, probedAt: 0 });
});

afterEach(() => {
  __setSandboxStateForTest(null);
  __setSandboxSettingsForTest(null);
  closeDb();
  if (previousDataDir === undefined) delete process.env.AP_USER_DATA_DIR;
  else process.env.AP_USER_DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('execSandboxed（plain 路径行为锁）', () => {
  it('成功执行：退出码与 stdout 透传', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', "console.log('hello-sbx')"], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('hello-sbx');
    expect(r.timedOut).toBe(false);
  });

  it('非零退出码与 stderr 透传', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', "console.error('boom'); process.exit(3)"], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
    expect(r.exitCode).toBe(3);
    expect(r.stderr).toContain('boom');
  });

  it('Review Focus：死循环脚本 → 超时强杀，Promise 必 resolve', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', 'while(true){}'], cwd: tmpWs, timeoutMs: 1_500, maxOutputBytes: 64 * 1024, env: ENV });
    expect(r.timedOut).toBe(true);
  });

  it('Review Focus：输出炸弹 → maxOutputBytes 截断并标注', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', "process.stdout.write('x'.repeat(3_000_000))"], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 1_000, env: ENV });
    expect(Buffer.byteLength(r.stdout, 'utf-8')).toBeLessThanOrEqual(1_000);
    expect(r.truncated).toBe(true);
  });

  it('abortSignal → 即时中止', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const r = await execSandboxed({ argv: [NODE, '-e', 'while(true){}'], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV, abortSignal: ac.signal });
    expect(r.aborted).toBe(true);
  });

  it('env 白名单：非白名单父进程变量不泄露', async () => {
    process.env.MOMO_SECRET_LEAK = 'should-not-leak';
    try {
      const r = await execSandboxed({ argv: [NODE, '-e', "console.log(process.env.MOMO_SECRET_LEAK ?? 'clean')"], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
      expect(r.stdout).toContain('clean');
    } finally {
      delete process.env.MOMO_SECRET_LEAK;
    }
  });

  it('req.env 追加变量可见（ELECTRON_RUN_AS_NODE 协议锁定）', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', 'console.log(process.env.ELECTRON_RUN_AS_NODE)'], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
    expect(r.stdout.trim()).toBe('1');
  });

  // 登录 shell PATH 工具链增补（2026-11-04 sdkman 事故回归锁）：与 bash 通道
  // （shell-tools.ts）同源——插件 run_js 子进程同样能看到登录 shell 工具链目录。
  it('PATH 增补登录 shell 工具链目录（只增值、不加键）', async () => {
    const r = await execSandboxed({ argv: [NODE, '-e', 'console.log(process.env.PATH)'], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('/opt/momo-login-test/bin');
  });

  it('strict + 沙箱不可用 → blocked 抛错（不静默降级）', async () => {
    __setSandboxStateForTest({ platform: process.platform, sandboxTool: null, toolVersion: null, available: false, unavailableReason: '单测模拟不可用', windowsShell: null, executionPolicy: null, probedAt: 0 });
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' });
    await expect(execSandboxed({ argv: [NODE, '-e', ''], cwd: tmpWs, timeoutMs: 1_000, maxOutputBytes: 1_000 })).rejects.toThrow('沙箱');
  });
});

// ═══ 沙箱拒绝的固定提示（设计 2026-12-26 §6.4 / §6.3；覆盖插件 run_js 通道）═══
// 本通道没有会话上下文、弹不了卡：可审批写拒绝附「请与用户协商 / 设置」固定提示；
// hard 附硬边界固定提示；写拒绝无目标附无目标说明；D1 非写拒绝不附提示。提示落在
// stderr 字段尾部——结果形状不变，插件的 run_js 把它打印在「--- stderr ---」段里。
describe('execSandboxed × 沙箱拒绝固定提示（run_js 通道）', () => {
  const itSeatbelt = process.platform === 'darwin' ? it : it.skip;
  let tmpHome = '';
  let origHome: string | undefined;
  beforeAll(() => {
    origHome = process.env.HOME;
    // HOME 建在 /private/var/tmp 而不是 os.tmpdir()：后者是 confined 可写面的一部分（policy.tmpDir），
    // 家目录落在里面的话「工作空间外的普通路径」探针写得进，负控制就测不出东西（seatbelt-behavior 同款理由）
    tmpHome = fs.mkdtempSync(process.platform === 'darwin' ? '/private/var/tmp/momo-sbxexec-home-' : path.join(os.tmpdir(), 'momo-sbxexec-home-'));
    process.env.HOME = tmpHome; // 最后一步才改 env：探针指向 <临时 HOME>/.zshrc，不是真实的
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
  beforeEach(() => {
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({ platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec', available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 });
  });

  const run = (script: string): ReturnType<typeof execSandboxed> =>
    execSandboxed({ argv: [NODE, '-e', script], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });

  itSeatbelt('seatbelt 下写受保护配置 ~/.zshrc 被拒：approvable 且无会话 → 逐字附 NO_SESSION_APPROVAL_HINT，文件没被建出来', async () => {
    const r = await run("require('node:fs').appendFileSync(require('node:os').homedir() + '/.zshrc', 'evil\\n')");
    expect(r.spawnTag).toContain('seatbelt/');
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/operation not permitted/i);
    // 提示在尾、原报错在前
    expect(r.stderr.endsWith(NO_SESSION_APPROVAL_HINT)).toBe(true);
    expect(NO_SESSION_APPROVAL_HINT).toContain('请与用户协商');
    expect(NO_SESSION_APPROVAL_HINT).toContain('设置');
    expect(r.stderr.search(/operation not permitted/i)).toBeLessThan(r.stderr.indexOf(NO_SESSION_APPROVAL_HINT));
    expect(fs.existsSync(path.join(tmpHome, '.zshrc'))).toBe(false);
  });

  itSeatbelt('seatbelt 下写工作空间外的普通路径被拒：同样可审批、无会话上下文 → NO_SESSION_APPROVAL_HINT（不弹卡）', async () => {
    const r = await run("require('node:fs').appendFileSync(require('node:os').homedir() + '/momo-plain-probe', 'x')");
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/operation not permitted/i);
    expect(r.stderr.endsWith(NO_SESSION_APPROVAL_HINT)).toBe(true);
    expect(r.stderr).not.toContain(HARD_CREDENTIAL_HINT);
    expect(fs.existsSync(path.join(tmpHome, 'momo-plain-probe'))).toBe(false);
  });

  itSeatbelt('seatbelt 下写凭据目录 ~/.ssh/config 被拒：硬边界 → 逐字附 HARD_CREDENTIAL_HINT', async () => {
    fs.mkdirSync(path.join(tmpHome, '.ssh'), { recursive: true });
    const r = await run("require('node:fs').appendFileSync(require('node:os').homedir() + '/.ssh/config', 'evil\\n')");
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/operation not permitted/i);
    expect(r.stderr.endsWith(HARD_CREDENTIAL_HINT)).toBe(true);
    expect(r.stderr).not.toContain(NO_SESSION_APPROVAL_HINT);
    expect(fs.existsSync(path.join(tmpHome, '.ssh', 'config'))).toBe(false);
  });

  itSeatbelt('写拒绝但无可提取路径（无目标）→ 逐字附 NO_APPROVABLE_TARGET_HINT', async () => {
    const r = await run("console.error(\"sed: couldn't open temporary file: Read-only file system\"); process.exit(1)");
    expect(r.stderr).toContain('Read-only file system');
    expect(r.stderr.endsWith(NO_APPROVABLE_TARGET_HINT)).toBe(true);
  });

  // 残留修复 R1（2026-12-22，整分支评审修复波的残留）：run_js 的提示不再被 argv 文本吃掉。本通道此前把
  // `argv.join(' ')` 当命令文本传给 decideWriteBlock，提取器的「命令参数兜底」会扫它——argv[0] 恒为可执行
  // 文件的绝对路径，脚本文本里还有 `'/.zshrc'` 这类片段；脚本里只要出现 error / failed / cannot 这类词
  //（console.error 是最常见的写法），整行被当成错误行，这些片段被当成「其余路径」，dirs 非空、
  // protectedOnly 判不成——自启动位置的写失败没有提示、只剩裸 EPERM（seatbelt 仍拦得住）。
  itSeatbelt('脚本文本里带 error / failed 这类词（console.error 等）→ 受保护配置的写失败仍逐字附提示（命令文本不传 argv）', async () => {
    const r = await run("console.error('failed to load config'); require('node:fs').appendFileSync(require('node:os').homedir() + '/.zshrc', 'evil\\n')");
    expect(r.spawnTag).toContain('seatbelt/');
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toContain('failed to load config'); // 脚本自己的输出在前
    expect(r.stderr).toMatch(/operation not permitted/i);
    expect(r.stderr.endsWith(NO_SESSION_APPROVAL_HINT)).toBe(true);
    expect(r.stderr.search(/operation not permitted/i)).toBeLessThan(r.stderr.indexOf(NO_SESSION_APPROVAL_HINT));
    expect(fs.existsSync(path.join(tmpHome, '.zshrc'))).toBe(false);
  });

  itSeatbelt('同样的脚本文本（带 error / failed 这类词）写工作空间外普通路径 → 仍附 NO_SESSION_APPROVAL_HINT（argv 文本不当命令兜底）', async () => {
    const r = await run("console.error('failed to load config'); require('node:fs').appendFileSync(require('node:os').homedir() + '/momo-plain-probe', 'x')");
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/operation not permitted/i);
    expect(r.stderr.endsWith(NO_SESSION_APPROVAL_HINT)).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, 'momo-plain-probe'))).toBe(false);
  });

  it('负控制：非沙箱 tag（permissive 降级直跑）下同形输出不附提示——没有沙箱，EPERM 是真实权限', async () => {
    __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({ platform: process.platform, sandboxTool: null, toolVersion: null, available: false, unavailableReason: '单测钉 plain', windowsShell: null, executionPolicy: null, probedAt: 0 });
    const r = await run("console.error('/bin/bash: ' + require('node:os').homedir() + '/.zshrc: Operation not permitted'); process.exit(1)");
    expect(r.spawnTag).toContain('unsandboxed');
    expect(r.stderr).toContain('Operation not permitted');
    expect(r.stderr).not.toContain(NO_SESSION_APPROVAL_HINT);
    expect(r.stderr).not.toContain(HARD_CREDENTIAL_HINT);
  });
});

// ═══ 打开外部应用未获同意的提示（2026-12-24 设计 §5.7）═══
// run_js 通道在 stderr 尾部附只指向设置的变体（OPEN_EXTERNAL_HINT_RUN_JS）——结果形状不变。
// 本通道没有会话上下文，是否已允许只看全局权限规则（tag 带 /open）。
describe('execSandboxed × 打开外部应用未获同意的提示（2026-12-24 设计 §5.7）', () => {
  const itSeatbelt = process.platform === 'darwin' ? it : it.skip;
  beforeEach(() => {
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({ platform: 'darwin', sandboxTool: 'seatbelt', toolVersion: 'sandbox-exec', available: true, unavailableReason: null, windowsShell: null, executionPolicy: null, probedAt: 0 });
  });
  const run = (script: string): ReturnType<typeof execSandboxed> =>
    execSandboxed({ argv: [NODE, '-e', script], cwd: tmpWs, timeoutMs: 10_000, maxOutputBytes: 64 * 1024, env: ENV });
  const HIT_SCRIPT =
    "console.error('The application Foo.app cannot be opened for an unexpected reason, error=Error Domain=NSOSStatusErrorDomain Code=-10827 \"kLSNoExecutableErr: The executable is missing\"'); process.exit(1)";

  itSeatbelt('run_js：未允许且 stderr 命中 → stderr 尾部逐字附 OPEN_EXTERNAL_HINT_RUN_JS', async () => {
    const r = await run(HIT_SCRIPT);
    expect(r.spawnTag).toContain('seatbelt/net-off');
    expect(r.spawnTag).not.toContain('/open');
    expect(r.stderr).toContain('kLSNoExecutableErr');
    expect(r.stderr.endsWith(OPEN_EXTERNAL_HINT_RUN_JS)).toBe(true);
    expect(r.stderr.indexOf('kLSNoExecutableErr')).toBeLessThan(r.stderr.indexOf(OPEN_EXTERNAL_HINT_RUN_JS));
  });

  itSeatbelt('run_js：全局规则允许（tag 带 /open）且 stderr 命中 → 不追加', async () => {
    appendUserRule({ type: 'open_external', effect: 'allow' });
    const r = await run(HIT_SCRIPT);
    expect(r.spawnTag).toContain('seatbelt/net-off/open');
    expect(r.stderr).toContain('kLSNoExecutableErr');
    expect(r.stderr).not.toContain(OPEN_EXTERNAL_HINT_RUN_JS);
  });

  itSeatbelt('run_js：未允许且不命中 → 不追加（负控制）', async () => {
    const r = await run("console.error('something else'); process.exit(1)");
    expect(r.stderr).toContain('something else');
    expect(r.stderr).not.toContain(OPEN_EXTERNAL_HINT_RUN_JS);
  });

  it('run_js：非沙箱 tag（permissive 降级直跑）下同形输出不追加（负控制）', async () => {
    __setSandboxSettingsForTest({ mode: 'permissive', networkPolicy: 'deny', writePolicy: 'confined' });
    __setSandboxStateForTest({ platform: process.platform, sandboxTool: null, toolVersion: null, available: false, unavailableReason: '单测钉 plain', windowsShell: null, executionPolicy: null, probedAt: 0 });
    const r = await run(HIT_SCRIPT);
    expect(r.spawnTag).toContain('unsandboxed');
    expect(r.stderr).toContain('kLSNoExecutableErr');
    expect(r.stderr).not.toContain(OPEN_EXTERNAL_HINT_RUN_JS);
  });
});
