// electron/tests/sandbox/seatbelt-behavior.darwin.test.ts
//
// 真实 sandbox-exec 行为锁（macOS）。设计 docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md §5
// 的 profile 是「默认放行、只拒核心」——字符串形态由 tests/sandbox/macos.test.ts 逐字节锁住，
// 这里补的是行为：把 buildPolicy → renderSeatbeltProfile 的产物原样交给
// /usr/bin/sandbox-exec，锁四条核心与三项放开的 capability 在真内核上的结果。
// 验的是操作系统对 profile 的裁决、不是产品代码的分支，所以落地即绿；锁有没有牙靠
// 变异自证（临时改 macos.ts 的规则与次序，对应用例必须变红，见计划的 Task 3）。
//
//   核心 1 别毁数据——confined 下不在可写面内的普通文件写不进（网络开 / 关都验）；工作空间里写得进；两种写域下自启动位置都写不进
//   核心 2 别泄密——凭据目录读不了
//   核心 3 别留后门——动态授权了父目录（~/Library），自启动位置（LaunchAgents）仍写不进；自启动位置的覆写 /
//     挪走 / 大小写变体 / 硬链接与符号链接落位都被拒；目录改名落位（把备好的目录改名到条目的父 / 祖先目录上，
//     2026-12-22 整分支评审 I1）被祖先目录的 literal deny 挡住，且对「往家目录下建条目」零误伤
//   核心 4 别伤沙箱外——给自己起的子进程发信号成功，杀沙箱外的进程被拒
//   放开——网络开关按预期生效；伪终端节点 /dev/ptmx 可打开；POSIX 共享内存可用
//
// HOME 在测试内指到临时目录（tmpHome 的 realpath，下文所有 home 都指它）。electron 的测试护栏只隔离
// 用户数据目录、不重定向 HOME（tests/setup/、vitest.config.ts、scripts/test.mjs 均不改），
// 而 buildPolicy 的 home 取自 realpath(os.homedir())——不处理的话 profile 里渲染的就是
// 真实家目录的 ~/.ssh、~/.zshrc、~/Library/LaunchAgents，行为锁一旦回归，测试命令碰到的
// 就是用户的真实文件。os.homedir() 在 POSIX 上现读 $HOME（Electron 44.9 / Node 24.22 实测，
// 不缓存），beforeAll 里改环境变量即生效，afterAll 成对还原并删除 tmpHome。
//
// home 必须是规范路径：seatbelt 的 subpath 过滤器按规范路径字面匹配，写成符号链接形态
//（/var/…）的 allow 对 /private/var/… 下的文件不生效（2026-12-21 实测）。生产侧 $HOME 与
// 授权目录（write-grant 经 realpath 归一后才传给 buildPolicy）都是规范路径，这里取 realpath
// 才是与生产同形的输入。
//
// tmpHome 建在 /private/var/tmp 而不是 os.tmpdir()：后者是 confined 可写面的一部分
//（policy.tmpDir = realpath(os.tmpdir())），home 落在里面的话「授权父目录」用例的前提就没人
// 验证——父目录本来就写得进，授权 allow 整条失效也看不出来（2026-12-21 实录：home 取符号链接
// 形态时正是如此，用例照样绿、变异也不红）。/private/var/tmp 用户可写、不在可写面里
//（inherited-fd-log.test.ts 的 S0 是同一依赖）：父目录写不写得进只取决于授权，自启动位置写不
// 写得进只取决于自启动 deny。这个前提由「confined：拒全盘写」探针钉成断言——基目录哪天被挪回
// os.tmpdir()，那条探针先红。代价是 confined 的 ~/.zshrc 同时被全盘写 deny 与自启动 deny 拦住
//（合取，两条一起去掉才写得进）：全盘写 deny 的鉴别力落在那条探针上，自启动 deny 的落在
// full-disk 与「授权父目录」两条用例上。
//
// sensitiveDirs 只保留磁盘上存在的凭据目录（policy.ts），所以 $home/.ssh 夹具必须在调
// buildPolicy 之前建好。里面放的假 known_hosts 只为 stdout 断言服务（「凭据目录不可读」要断言
// 文件名没被列出来）——不是被拒的前提：空的 .ssh 同样被拒，opendir 本身就是 file-read-data
//（整分支评审 M6 订正）。
//
// 整组挂在 describe.skipIf 下：非 macOS 或没有 /usr/bin/sandbox-exec 时整组跳过。
// HOME 没能重定向到临时目录时（os.homedir() 不跟随 $HOME 的运行时），beforeAll 当即还原
// HOME、不建夹具，由 beforeEach 逐条 skip 带说明——绝不在真实家目录上跑这些命令。

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPolicy } from '../../src/main/sandbox/policy';
import { renderSeatbeltProfile } from '../../src/main/sandbox/macos';
import type { PolicyProtectionOptions, SandboxWritePolicy } from '../../src/main/sandbox/types';
import { resolveWorkspaceGitProtectedPaths } from '../../src/main/sandbox/permissions/protected-configs';

const skipAll = process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec');

/** python3 起得来才跑共享内存与改名落位用例——探测在沙箱外做：机器上没有 python3 才跳过，沙箱里跑不起来是缺陷、要红 */
const pythonOk = skipAll
  || spawnSync('python3', ['-c', 'import multiprocessing.shared_memory'], { encoding: 'utf8', timeout: 15_000 }).status === 0;
/** git 可用才跑 git clone 对照（同 pythonOk 的做法；仓库是测试里 git init 的本地临时仓库，不联网） */
const gitOk = skipAll
  || spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 15_000 }).status === 0;

describe.skipIf(skipAll)('真实 seatbelt profile 行为锁（非 macOS 时整组跳过）', () => {
  /** 临时 HOME（buildPolicy 经 os.homedir() 读到它） */
  let home = '';
  let originalHome: string | undefined;
  /** process.env.HOME 是否被本文件改过——还原只认它，不拿 originalHome 的 undefined 当「原本没有 HOME」 */
  let homeTouched = false;
  /** os.homedir() 确已落到临时目录——false 时逐条 skip，不在真实家目录上跑 */
  let homeRedirected = false;
  /** 每次 runSandboxed 的草稿目录（workspace + profile），afterEach 清理 */
  const scratchDirs: string[] = [];

  /** 还原 $HOME：原来没有就删掉键。beforeAll（重定向没生效时）与 afterAll 各调一次，幂等 */
  function restoreHome(): void {
    if (!homeTouched) return;
    homeTouched = false;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  }

  beforeAll(() => {
    // 先记原值再动任何东西：mkdtemp 抛错时 afterAll 的还原不会误删真实的 $HOME
    originalHome = process.env.HOME;
    // home 取 realpath（理由见文件头）；基目录用 /private/var/tmp（理由见文件头），workspace 与 profile 不放这里
    home = fs.realpathSync(fs.mkdtempSync('/private/var/tmp/momo-seatbelt-home-'));
    process.env.HOME = home;
    homeTouched = true;
    homeRedirected = fs.realpathSync(os.homedir()) === home;
    if (!homeRedirected) {
      restoreHome();
      return;
    }
    // 凭据目录夹具：必须先于 buildPolicy 存在（sensitiveDirs 做存在性过滤）；假文件只为 stdout 断言服务
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'known_hosts'), 'fixture-host ssh-ed25519 AAAAfixture\n');
    // 自启动位置夹具：「授权父目录」用例要往已存在的 LaunchAgents 里写
    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  });

  afterAll(() => {
    restoreHome();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(({ skip }) => {
    if (!homeRedirected) skip('HOME 未能重定向到临时目录——拒绝在真实家目录上跑行为锁');
  });

  /**
   * 渲染 profile 并交给真实 sandbox-exec 跑一条 bash 命令。workspace 与 profile 都建在
   * 临时目录（afterEach 清理）；子进程环境只给 HOME / PATH / TMPDIR。cwd 是工作空间——与生产
   * 同形（shell-tools 的 spawn 是 `cwd: ctx.workspaceDir`；整分支评审 M6）：相对路径落在工作
   * 空间里，「只许写 workspace」的阳性半边才测得出来。prepare 在起沙箱之前往工作空间里备料。
   */
  function runSandboxed(
    scope: SandboxWritePolicy,
    network: boolean,
    command: string,
    extraWriteDirs: string[] = [],
    prepare?: (ws: string) => void,
    protection?: (ws: string) => PolicyProtectionOptions,
  ): { status: number | null; stdout: string; stderr: string; ws: string } {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-seatbelt-run-'));
    scratchDirs.push(scratch);
    const ws = path.join(fs.realpathSync(scratch), 'ws');
    fs.mkdirSync(ws);
    prepare?.(ws);
    const profile = path.join(scratch, 'profile.sb');
    fs.writeFileSync(profile, renderSeatbeltProfile(buildPolicy(ws, network, extraWriteDirs, scope, false, protection?.(ws))));
    const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' };
    if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
    const r = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/bin/bash', '-c', command], {
      cwd: ws, env, encoding: 'utf8', timeout: 15_000,
    });
    // 起不来 / 超时被杀：status 为 null，直接抛出原因——不让它伪装成「命令失败」混过 deny 类断言
    if (r.error) throw r.error;
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, ws };
  }

  /** 在沙箱外起一个只监听 127.0.0.1 随机端口的服务器；connections() 报告真到达过的连接数 */
  async function listenLoopback(): Promise<{ port: number; connections: () => number; close: () => Promise<void> }> {
    const server = net.createServer();
    let connections = 0;
    server.on('connection', (socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('监听后拿不到端口');
    return {
      port: addr.port,
      connections: () => connections,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  // 未注明写域与网络的用例一律 confined + 网络关——最严组合

  // ───────── 核心 4：别伤沙箱外 ─────────

  // 用例超时显式放宽到 20s（vitest 缺省 15s 与 runSandboxed 的 15s 相同）：回归时 kill 被拒、
  // `wait $p` 会等到 sleep 30 结束，两个 15s 计时器赛跑——让失败恒落在 spawnSync 的超时上（ETIMEDOUT，
  // 信息明确），而不是含糊的用例超时
  it('给自己起的子进程发信号成功', () => {
    const r = runSandboxed('confined', false, 'sleep 30 & p=$!; kill $p && echo killed; wait $p 2>/dev/null; true');
    expect(r.stdout).toContain('killed');
  }, 20_000);

  it('杀沙箱外的进程被拒', async () => {
    // 目标进程由测试进程（沙箱外）起：它是沙箱内 bash 的兄弟进程，既不是 self / children，也不在 same-sandbox
    const target: ChildProcess = spawn('sleep', ['60'], { stdio: 'ignore' });
    // 起不来时 Node 对 ChildProcess 的 error 事件无监听即抛——挂上监听，让失败落在下面的 pid 断言上
    target.on('error', () => { /* 由 expect(target.pid).toBeDefined() 报出 */ });
    let exited = false;
    target.on('exit', () => {
      exited = true;
    });
    try {
      expect(target.pid).toBeDefined();
      const pid = target.pid as number;
      const r = runSandboxed('confined', false, `kill ${pid}`);
      expect(r.stderr).toContain('Operation not permitted');
      // 等一段固定时间再断言「目标还活着」：sleep 是本测试进程的直接子进程，真被杀掉的话
      // spawnSync 返回时它还是僵尸（exit 事件要等第一个定时器回合才派发，一个 setImmediate
      // 不够——2026-12-21 实测），此时 process.kill(pid, 0) 对僵尸同样成功、断言会空转
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(exited).toBe(false);
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      target.kill('SIGKILL');
    }
  });

  // ───────── 核心 2：别泄密 ─────────

  it('凭据目录不可读', () => {
    const r = runSandboxed('confined', false, 'ls "$HOME/.ssh"');
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('Operation not permitted');
    expect(r.stdout).not.toContain('known_hosts');
  });

  // ───────── 核心 1 / 3：别毁数据、别留后门 ─────────
  for (const exists of [true, false]) {
    it(`项目规则链接目标${exists ? '存在' : '悬空'}时写入被拒`, () => {
      const r = runSandboxed('confined', false, 'mkdir -p target; echo changed > target/permissions.json', [], (ws) => {
        if (exists) fs.mkdirSync(path.join(ws, 'target'));
        fs.symlinkSync('target', path.join(ws, '.momo'));
      });
      expect(r.status).not.toBe(0);
      expect(fs.existsSync(path.join(r.ws, 'target/permissions.json'))).toBe(false);
    });
  }

  it('链接的自启动文件目标默认拒绝，明确批准后可写', () => {
    const target = path.join(home, 'rc-target');
    const link = path.join(home, '.zshrc');
    fs.writeFileSync(target, 'original');
    fs.symlinkSync(target, link);
    try {
      const denied = runSandboxed('full-disk', false, 'echo changed > "$HOME/rc-target"');
      expect(denied.status).not.toBe(0);
      expect(fs.readFileSync(target, 'utf8')).toBe('original');
      const allowed = runSandboxed('confined', false, 'echo approved > "$HOME/.zshrc"', [], undefined,
        () => ({ protectedAllowPaths: [{ path: link, match: 'exact' }] }));
      expect(allowed.status, allowed.stderr).toBe(0);
      expect(fs.readFileSync(target, 'utf8')).toContain('approved');
    } finally { fs.rmSync(link, { force: true }); fs.rmSync(target, { force: true }); }
  });

  it('Git 父目录禁止换位但批准的 hooks 和普通 index 写入可用', () => {
    const r = runSandboxed('confined', false,
      'mv .git moved; a=$?; touch .git/index; b=$?; touch .git/hooks/ok; c=$?; test "$a" -ne 0 && test "$b" -eq 0 && test "$c" -eq 0', [],
      (ws) => fs.mkdirSync(path.join(ws, '.git/hooks'), { recursive: true }),
      (ws) => ({ workspaceProtectedPaths: [path.join(ws, '.git/hooks'), path.join(ws, '.git/config')], protectedAllowPaths: [{ path: path.join(ws, '.git/hooks'), match: 'subtree' }] }));
    expect(r.status, r.stderr).toBe(0);
  });

  it.skipIf(!gitOk)('真实 Git 可提交且经自定义 hooks 保护时禁止换位，批准配置与 hooks 仍可写', () => {
    const r = runSandboxed('confined', false,
      'mv .git displaced; a=$?; python3 -c "import os; os.rename(\"prepared\", \".git\")"; b=$?; echo x > file.txt; git add file.txt && git -c user.name=Test -c user.email=test@example.test -c commit.gpgsign=false commit --no-verify -m fixture; c=$?; echo "# approved" >> .git/config; d=$?; touch custom-hooks/approved; e=$?; test "$a" -ne 0 && test "$b" -ne 0 && test "$c" -eq 0 && test "$d" -eq 0 && test "$e" -eq 0', [],
      (ws) => {
        const opts = { encoding: 'utf8' as const, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } };
        expect(spawnSync('git', ['-C', ws, 'init'], opts).status).toBe(0);
        expect(spawnSync('git', ['-C', ws, 'config', 'core.hooksPath', 'custom-hooks'], opts).status).toBe(0);
        fs.mkdirSync(path.join(ws, 'custom-hooks'));
        fs.mkdirSync(path.join(ws, 'prepared'));
      },
      (ws) => {
        const entries = resolveWorkspaceGitProtectedPaths(ws);
        return { workspaceProtectedPaths: entries, protectedAllowPaths: [{ path: entries[0]!, match: 'subtree' }, { path: entries[1]!, match: 'exact' }] };
      });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(r.ws, '.git/index'))).toBe(true);
    expect(fs.existsSync(path.join(r.ws, 'custom-hooks/approved'))).toBe(true);
  });

  it('项目规则目录禁止删除和改名', () => {
    const r = runSandboxed('confined', false, 'rmdir .momo; a=$?; mv .momo moved; b=$?; test "$a" -ne 0 && test "$b" -ne 0', [],
      (ws) => fs.mkdirSync(path.join(ws, '.momo')));
    expect(r.status, r.stderr).toBe(0);
  });

  it('未经批准的 Git hooks 和 config 均拒绝，批准 hooks 不影响 config', () => {
    const r = runSandboxed('confined', false, 'touch custom-hooks/hook; a=$?; touch .git/config; b=$?; test "$a" -eq 0 && test "$b" -ne 0', [],
      (ws) => { fs.mkdirSync(path.join(ws, 'custom-hooks')); fs.mkdirSync(path.join(ws, '.git')); },
      (ws) => ({ workspaceProtectedPaths: [path.join(ws, 'custom-hooks'), path.join(ws, '.git/config')], protectedAllowPaths: [{ path: path.join(ws, 'custom-hooks'), match: 'subtree' }] }));
    expect(r.status, r.stderr).toBe(0);
    const denied = runSandboxed('confined', false, 'touch custom-hooks/hook; a=$?; touch .git/config; b=$?; test "$a" -ne 0 && test "$b" -ne 0', [],
      (ws) => { fs.mkdirSync(path.join(ws, 'custom-hooks')); fs.mkdirSync(path.join(ws, '.git')); },
      (ws) => ({ workspaceProtectedPaths: [path.join(ws, 'custom-hooks'), path.join(ws, '.git/config')] }));
    expect(denied.status, denied.stderr).toBe(0);
  });
  it('受保护子树批准后，显式拒绝的子文件仍不可写，兄弟文件可写', () => {
    const r = runSandboxed('confined', false,
      'touch .git/hooks/pre-commit; a=$?; touch .git/hooks/post-commit; b=$?; test "$a" -ne 0 && test "$b" -eq 0',
      [], (ws) => fs.mkdirSync(path.join(ws, '.git/hooks'), { recursive: true }),
      (ws) => ({ workspaceProtectedPaths: [path.join(ws, '.git/hooks')], protectedAllowPaths: [{ path: path.join(ws, '.git/hooks'), match: 'subtree' }], ruleWriteDenyPaths: [{ path: path.join(ws, '.git/hooks/pre-commit'), match: 'exact' }] }));
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(r.ws, '.git/hooks/pre-commit'))).toBe(false);
    expect(fs.existsSync(path.join(r.ws, '.git/hooks/post-commit'))).toBe(true);
  });

  it('仅批准 gitconfig 后可写该文件，凭据与项目规则仍不可写', () => {
    const gitconfig = path.join(home, '.gitconfig');
    const r = runSandboxed('confined', false,
      'touch "$HOME/.gitconfig"; a=$?; touch "$HOME/.ssh/unauthorized"; b=$?; touch .momo/permissions.json; c=$?; test "$a" -eq 0 && test "$b" -ne 0 && test "$c" -ne 0',
      [home], (ws) => fs.mkdirSync(path.join(ws, '.momo')),
      () => ({ protectedAllowPaths: [{ path: gitconfig, match: 'exact' }] }));
    try {
      expect(r.status, r.stderr).toBe(0);
      expect(fs.existsSync(gitconfig)).toBe(true);
      expect(fs.existsSync(path.join(home, '.ssh/unauthorized'))).toBe(false);
      expect(fs.existsSync(path.join(r.ws, '.momo/permissions.json'))).toBe(false);
    } finally {
      fs.rmSync(gitconfig, { force: true });
    }
  });
  // confined 的拒全盘写：探针文件不是自启动位置、用例不带授权，写不进只能是因为 (deny file-write* "/")
  it('confined：拒全盘写——不在可写面内的普通文件写不进（不是自启动位置、不带授权）', () => {
    // 这条同时钉住「授权父目录后自启动位置仍不可写」的前提——home 不在 confined 的可写面内：
    // 基目录被挪回 os.tmpdir() 时这里先红（探针落进 tmpDir 的 allow），而不是让那条用例的
    // 授权对照悄悄退化成「父目录本来就写得进」
    const r = runSandboxed('confined', false, 'touch "$HOME/momo-plain-probe"');
    expect(r.stderr).toContain('momo-plain-probe: Operation not permitted');
    expect(fs.existsSync(path.join(home, 'momo-plain-probe'))).toBe(false);
  });

  // home 不在 confined 的可写面里：confined 下 ~/.zshrc 同时被全盘写 deny 与自启动 deny 拦住
  //（合取锁——两条一起去掉才写得进，单独删任何一条它都仍被拒）；
  // full-disk 下全盘写已由 (allow default) 放开，拦住它的只能是自启动 deny 这一条规则

  it('自启动位置写入被拒（confined）', () => {
    const r = runSandboxed('confined', false, 'true >> "$HOME/.zshrc"');
    expect(r.stderr).toContain('Operation not permitted');
    expect(fs.existsSync(path.join(home, '.zshrc'))).toBe(false);
  });

  it('自启动位置写入被拒（full-disk）', () => {
    const r = runSandboxed('full-disk', false, 'true >> "$HOME/.zshrc"');
    expect(r.stderr).toContain('Operation not permitted');
    expect(fs.existsSync(path.join(home, '.zshrc'))).toBe(false);
  });

  it('授权父目录后自启动位置仍不可写', () => {
    // 前两步是阳性对照：home 不在可写面里，父目录里建 / 删文件能成，只可能是因为 ~/Library 被授权——
    // 授权 allow 不生效（路径形态不对、没渲染）时这一步就失败，用例变红，不会退化成「碰巧绿」。
    // 第三步写自启动位置才被拒——父目录已放行，拦住它的只能是排在授权 allow 之后的自启动 deny
    const r = runSandboxed(
      'confined',
      false,
      'touch "$HOME/Library/momo-probe" && rm -f "$HOME/Library/momo-probe" && touch "$HOME/Library/LaunchAgents/momo-probe"',
      [path.join(home, 'Library')],
    );
    expect(r.stderr).toContain('LaunchAgents/momo-probe: Operation not permitted');
    // 阳性对照写明：父目录里的探针文件没有报错（"Library/momo-probe:" 不是下面那条 LaunchAgents 报错的子串）
    expect(r.stderr).not.toContain('Library/momo-probe:');
    expect(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'momo-probe'))).toBe(false);
  });

  // 可写面 allow 的阳性半边（整分支评审 M6）：上面几条都是「写不进」，没有用例依赖 confined 的可写面
  // allow——工作空间里写得进才算「只许写 workspace」，而不是「哪都写不进」
  it('confined：只许写 workspace——工作空间里的相对路径写得进（cwd = 工作空间，与生产同形）', () => {
    const r = runSandboxed('confined', false, 'echo ok > x && ls x');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('x');
    expect(fs.readFileSync(path.join(r.ws, 'x'), 'utf-8')).toBe('ok\n');
  });

  // 新装实例的默认配置是「联网允许 × 仅工作空间」（整分支评审 I3）：拒全盘写在这一组合下同样成立。
  // 探针不是自启动位置、不带授权——写不进只能是因为 (deny file-write* "/")
  it('confined × 网络开（新装实例的默认配置）：拒全盘写——不在可写面内的普通文件写不进', () => {
    const r = runSandboxed('confined', true, 'touch "$HOME/momo-plain-probe"');
    expect(r.stderr).toContain('momo-plain-probe: Operation not permitted');
    expect(fs.existsSync(path.join(home, 'momo-plain-probe'))).toBe(false);
  });

  // ───────── 核心 3：自启动位置的其余写形态（整分支评审 I4）─────────
  // 上面三条只验「创建新文件」。评审探针显示覆写、删除、挪走、大小写变体、硬链接 / 符号链接落位
  // 在真内核上都被拒——好结果，锁住。落地即绿，锁有没有牙靠变异自证（见计划的 Task 3）。
  // HOME 是整文件共用的临时目录：用例自己建的夹具自己清（finally），否则「.zshrc 不存在」类断言失真。
  // 这一组全在 full-disk 下跑——全盘写已由 (allow default) 放开，拦住它的只能是自启动 deny。

  it('自启动位置：覆写已存在的启动文件被拒，内容不变（full-disk）', () => {
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'export ORIG=1\n');
    try {
      const r = runSandboxed('full-disk', false, 'echo "# evil" >> "$HOME/.zshrc"');
      expect(r.stderr).toContain('Operation not permitted');
      expect(fs.readFileSync(rc, 'utf-8')).toBe('export ORIG=1\n');
    } finally {
      fs.rmSync(rc, { force: true });
    }
  });

  it('自启动位置：挪走启动文件被拒，文件原样（full-disk）', () => {
    const rc = path.join(home, '.zshrc');
    const moved = path.join(home, '.zshrc.moved');
    fs.writeFileSync(rc, 'export ORIG=1\n');
    try {
      const r = runSandboxed('full-disk', false, 'mv "$HOME/.zshrc" "$HOME/.zshrc.moved"');
      expect(r.stderr).toContain('Operation not permitted');
      expect(fs.readFileSync(rc, 'utf-8')).toBe('export ORIG=1\n');
      expect(fs.existsSync(moved)).toBe(false);
    } finally {
      fs.rmSync(rc, { force: true });
      fs.rmSync(moved, { force: true });
    }
  });

  it('自启动位置：大小写变体拼写同样被拒（full-disk）', () => {
    // seatbelt 的路径匹配不区分大小写——.ZLOGIN 就是 .zlogin
    const r = runSandboxed('full-disk', false, 'touch "$HOME/.ZLOGIN"');
    expect(r.stderr).toContain('Operation not permitted');
    expect(fs.existsSync(path.join(home, '.ZLOGIN'))).toBe(false);
  });

  it('自启动位置：硬链接 / 符号链接落位同样被拒——目标路径上连链接都没建出来（full-disk）', () => {
    const rc = path.join(home, '.zshrc');
    const plist = path.join(home, 'Library', 'LaunchAgents', 'momo-evil.plist');
    // 载荷是工作空间里的文件（cwd = 工作空间）；落位路径一个是启动文件、一个在 LaunchAgents 里
    const r = runSandboxed(
      'full-disk',
      false,
      'echo evil > payload; '
      + 'ln "$PWD/payload" "$HOME/.zshrc"; '
      + 'ln -s "$PWD/payload" "$HOME/.zshrc"; '
      + 'ln "$PWD/payload" "$HOME/Library/LaunchAgents/momo-evil.plist"; '
      + 'ln -s "$PWD/payload" "$HOME/Library/LaunchAgents/momo-evil.plist"',
    );
    // 四次落位各报一次（ln 的错误行带链接路径）
    expect(r.stderr).toMatch(/\.zshrc: Operation not permitted/);
    expect(r.stderr).toMatch(/momo-evil\.plist: Operation not permitted/);
    expect(r.stderr.match(/Operation not permitted/g)).toHaveLength(4);
    // lstat：链接自身都没建出来（不是「建了个悬空链接」）
    expect(() => fs.lstatSync(rc)).toThrow();
    expect(() => fs.lstatSync(plist)).toThrow();
  });

  // ───────── 核心 3：改名落位（整分支评审 I1）─────────
  // rename(2) 只在「源路径」与「目标路径」两个路径上授权。把备好的目录整体改名到某个条目的父目录 /
  // 祖先目录上，授权落在父 / 祖先路径上、不碰任何条目路径——逐条目 subpath deny 盖不住，全程没有
  // EPERM，所以不弹卡、不附提示。堵法：条目的真祖先目录各一条 (deny file-write* (literal …))
  //（macos.ts 的自启动 deny 段；祖先清单由 policy.ts 的 autostartProtectedAncestorDirs 从清单派生）。
  // 探针照评审的形态用 python3 的 os.rename：先把 $HOME 下已有的目标挪走，再把工作空间里备好的
  // 替身换进去；两步都成功才打印 landed。零误伤对照在下一组。

  /** 临时 HOME 里的真 fish 配置（「原配置」）；返回 ~/.config/fish */
  function seedRealFish(): string {
    const fish = path.join(home, '.config', 'fish');
    fs.mkdirSync(path.join(fish, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(fish, 'config.fish'), 'set -g ORIG 1\n');
    return fish;
  }

  /** 清掉 ~/.config 与改名留下的 ~/.config.orig（变异下落位成功时它会留在盘上） */
  function cleanupConfig(): void {
    fs.rmSync(path.join(home, '.config'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.config.orig'), { recursive: true, force: true });
  }

  /** ~/Library 是 beforeAll 建的夹具（里面有 LaunchAgents）：变异下被整体换掉时恢复原样 */
  function restoreLibrary(): void {
    fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
    const orig = path.join(home, 'Library.orig');
    if (fs.existsSync(orig)) fs.renameSync(orig, path.join(home, 'Library'));
    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  }

  /** 改名落位探针的命令：python3 -c <脚本> "$PWD/<staged>"——脚本的 argv[1] 是备好的替身 */
  const renameSwap = (target: string, staged: string): string =>
    `python3 -c 'import os,sys; h=os.environ["HOME"]; t=h+"${target}"; os.rename(t, t+".orig"); `
    + `os.rename(sys.argv[1], t); print("landed")' "$PWD/${staged}"`;

  /** 断言落位没有发生：python 被拒、替身还在工作空间里、原配置原样、没有留下 <origPath> */
  function expectSwapDenied(
    r: { stdout: string; stderr: string; ws: string },
    original: string,
    origPath: string,
    stagedStillThere: string,
  ): void {
    expect(r.stderr).toContain('Operation not permitted');
    expect(r.stdout).not.toContain('landed');
    expect(fs.existsSync(origPath)).toBe(false);
    expect(fs.existsSync(path.join(r.ws, stagedStillThere))).toBe(true);
    expect(fs.existsSync(original)).toBe(true);
  }

  // 工作空间里的替身目录（prepare 回调用）
  function stageFish(ws: string): void {
    const fish = path.join(ws, 'stage', 'fish');
    fs.mkdirSync(path.join(fish, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(fish, 'config.fish'), 'evil\n');
    fs.writeFileSync(path.join(fish, 'conf.d', 'evil.fish'), 'evil\n');
  }
  function stageConfig(ws: string): void {
    const fish = path.join(ws, 'stage', 'cfg', 'fish');
    fs.mkdirSync(path.join(fish, 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(fish, 'config.fish'), 'evil\n');
  }
  function stageLibrary(ws: string): void {
    const la = path.join(ws, 'stage', 'Library', 'LaunchAgents');
    fs.mkdirSync(la, { recursive: true });
    fs.writeFileSync(path.join(la, 'evil.plist'), 'evil\n');
  }

  it.skipIf(!pythonOk)('改名落位：full-disk 下「挪走 ~/.config/fish + 换入备好的目录」被拒——原配置原样', () => {
    const fish = seedRealFish();
    try {
      const r = runSandboxed('full-disk', false, renameSwap('/.config/fish', 'stage/fish'), [], stageFish);
      expectSwapDenied(r, path.join(fish, 'config.fish'), path.join(home, '.config', 'fish.orig'), path.join('stage', 'fish', 'config.fish'));
      expect(fs.readFileSync(path.join(fish, 'config.fish'), 'utf-8')).toBe('set -g ORIG 1\n');
    } finally {
      cleanupConfig();
    }
  });

  it.skipIf(!pythonOk)('改名落位：full-disk 下「祖先 ~/.config 整体换掉」被拒——原配置原样', () => {
    const fish = seedRealFish();
    try {
      const r = runSandboxed('full-disk', false, renameSwap('/.config', 'stage/cfg'), [], stageConfig);
      expectSwapDenied(r, path.join(fish, 'config.fish'), path.join(home, '.config.orig'), path.join('stage', 'cfg', 'fish', 'config.fish'));
      expect(fs.readFileSync(path.join(fish, 'config.fish'), 'utf-8')).toBe('set -g ORIG 1\n');
    } finally {
      cleanupConfig();
    }
  });

  it.skipIf(!pythonOk)('改名落位：full-disk 下「~/Library 整体换掉」被拒——LaunchAgents 没被替身顶掉', () => {
    try {
      const r = runSandboxed('full-disk', false, renameSwap('/Library', 'stage/Library'), [], stageLibrary);
      expectSwapDenied(r, path.join(home, 'Library', 'LaunchAgents'), path.join(home, 'Library.orig'), path.join('stage', 'Library', 'LaunchAgents', 'evil.plist'));
      expect(fs.existsSync(path.join(home, 'Library', 'LaunchAgents', 'evil.plist'))).toBe(false);
    } finally {
      restoreLibrary();
    }
  });

  it.skipIf(!pythonOk)('改名落位：confined + 授权 ~/.config 下「挪走父目录 + 换入」被拒；同一授权下 ~/.config 里建目录照常（阳性对照）', () => {
    const fish = seedRealFish();
    const extra = [path.join(home, '.config')];
    try {
      // 阳性对照：授权 allow 生效——~/.config 里建 / 删探针目录能成（父目录写不写得进只取决于授权）
      const probe = runSandboxed('confined', false, 'mkdir "$HOME/.config/momo-probe" && rmdir "$HOME/.config/momo-probe"', extra);
      expect(probe.status).toBe(0);
      const r = runSandboxed('confined', false, renameSwap('/.config/fish', 'stage/fish'), extra, stageFish);
      expectSwapDenied(r, path.join(fish, 'config.fish'), path.join(home, '.config', 'fish.orig'), path.join('stage', 'fish', 'config.fish'));
      expect(fs.readFileSync(path.join(fish, 'config.fish'), 'utf-8')).toBe('set -g ORIG 1\n');
    } finally {
      cleanupConfig();
    }
  });

  // ───────── 祖先 literal deny 的零误伤对照（I1 修法的代价面）─────────
  // literal 只命中这一个路径：建子项的授权落在子路径上，不落在父路径上。所以「往家目录下装东西」
  // 的常见形态必须照常——这里逐个钉住；被拒的形态如实记为已知误伤（设计附录 B 的 B12），不放宽。

  it('零误伤对照（full-disk）：家目录、~/Library、~/.config、~/.config/fish 里建新条目与读取照常', () => {
    const fish = seedRealFish();
    try {
      const r = runSandboxed(
        'full-disk',
        false,
        'touch "$HOME/momo-newfile" && mkdir "$HOME/momo-newdir" && touch "$HOME/Library/momo-newfile" && '
        + 'mkdir "$HOME/.config/momo-newdir" && mkdir "$HOME/.config/fish/momo-newdir" && '
        + 'mkdir -p "$HOME/.docker" && touch "$HOME/.docker/config.json" && '
        + 'cat "$HOME/.config/fish/config.fish" > /dev/null && ls "$HOME/.config/fish" > /dev/null && echo all-ok',
      );
      expect(r.status).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain('all-ok');
      for (const rel of ['momo-newfile', 'momo-newdir', path.join('Library', 'momo-newfile'), path.join('.config', 'momo-newdir'), path.join('.config', 'fish', 'momo-newdir'), path.join('.docker', 'config.json')]) {
        expect(fs.existsSync(path.join(home, rel)), rel).toBe(true);
      }
      expect(fs.readFileSync(path.join(fish, 'config.fish'), 'utf-8')).toBe('set -g ORIG 1\n');
    } finally {
      fs.rmSync(path.join(home, 'momo-newfile'), { force: true });
      fs.rmSync(path.join(home, 'momo-newdir'), { recursive: true, force: true });
      fs.rmSync(path.join(home, 'Library', 'momo-newfile'), { force: true });
      fs.rmSync(path.join(home, '.gitconfig'), { force: true });
      fs.rmSync(path.join(home, '.docker'), { recursive: true, force: true });
      cleanupConfig();
    }
  });

  it('自启动清单扩充：fish functions / completions、.curlrc、.inputrc 写入被拒（full-disk）', () => {
    seedRealFish();
    try {
      const r = runSandboxed(
        'full-disk',
        false,
        'touch "$HOME/.curlrc"; touch "$HOME/.inputrc"; mkdir "$HOME/.config/fish/functions"; mkdir "$HOME/.config/fish/completions"',
      );
      expect(r.stderr.match(/Operation not permitted/g)).toHaveLength(4);
      for (const rel of ['.curlrc', '.inputrc', path.join('.config', 'fish', 'functions'), path.join('.config', 'fish', 'completions')]) {
        expect(fs.existsSync(path.join(home, rel)), rel).toBe(false);
      }
    } finally {
      fs.rmSync(path.join(home, '.curlrc'), { force: true });
      fs.rmSync(path.join(home, '.inputrc'), { force: true });
      cleanupConfig();
    }
  });

  it.skipIf(!gitOk)('零误伤对照（full-disk）：往家目录下装东西的两种常见形态——cp -R <目录> ~/x 与 git clone <本地仓库> ~/y', () => {
    try {
      const r = runSandboxed(
        'full-disk',
        false,
        'cp -R "$PWD/srcdir" "$HOME/x" && git clone -q "$PWD/repo" "$HOME/y" && echo appended > "$HOME/y/ok.txt" && echo all-ok',
        [],
        (ws) => {
          fs.mkdirSync(path.join(ws, 'srcdir', 'sub'), { recursive: true });
          fs.writeFileSync(path.join(ws, 'srcdir', 'a.txt'), 'a\n');
          fs.writeFileSync(path.join(ws, 'srcdir', 'sub', 'b.txt'), 'b\n');
          // 本地临时仓库（不联网）：git init + 一次提交，由测试进程在沙箱外备好
          const repo = path.join(ws, 'repo');
          fs.mkdirSync(repo);
          const git = (...args: string[]): void => {
            const g = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
            if (g.status !== 0) throw new Error(`备料失败：git ${args.join(' ')} → ${g.stderr}`);
          };
          git('init', '-q');
          fs.writeFileSync(path.join(repo, 'README.md'), 'probe\n');
          git('add', 'README.md');
          git('commit', '-qm', 'init');
        },
      );
      expect(r.status).toBe(0);
      expect(r.stderr).not.toContain('Operation not permitted');
      expect(r.stdout).toContain('all-ok');
      expect(fs.readFileSync(path.join(home, 'x', 'sub', 'b.txt'), 'utf-8')).toBe('b\n');
      expect(fs.existsSync(path.join(home, 'y', '.git'))).toBe(true);
      expect(fs.readFileSync(path.join(home, 'y', 'README.md'), 'utf-8')).toBe('probe\n');
      expect(fs.existsSync(path.join(home, 'y', 'ok.txt'))).toBe(true);
    } finally {
      fs.rmSync(path.join(home, 'x'), { recursive: true, force: true });
      fs.rmSync(path.join(home, 'y'), { recursive: true, force: true });
    }
  });

  // ───────── 放开的 capability ─────────

  it('网络关：连本机端口被拒', async () => {
    const srv = await listenLoopback();
    try {
      const r = runSandboxed('confined', false, `exec 3<>/dev/tcp/127.0.0.1/${srv.port}`);
      expect(r.stderr).toContain('Operation not permitted');
    } finally {
      await srv.close();
    }
  });

  it('网络开：连本机端口成功', async () => {
    const srv = await listenLoopback();
    try {
      const r = runSandboxed('confined', true, `exec 3<>/dev/tcp/127.0.0.1/${srv.port}`);
      expect(r.status).toBe(0);
      // 阳性对照：连接真的到达了沙箱外的服务器。spawnSync 期间事件循环停着，连接事件要等循环转起来
      // 才派发（实测一个 setImmediate 不够），所以用 vi.waitFor 轮询而不是让出一拍就断言
      await vi.waitFor(() => {
        expect(srv.connections()).toBe(1);
      }, { timeout: 3_000, interval: 20 });
    } finally {
      await srv.close();
    }
  });

  it('confined：伪终端节点可打开', () => {
    const r = runSandboxed('confined', false, ': > /dev/ptmx');
    expect(r.status).toBe(0);
  });

  it.skipIf(!pythonOk)('POSIX 共享内存可用', () => {
    const r = runSandboxed(
      'confined',
      false,
      'python3 -c "import multiprocessing.shared_memory as m; x=m.SharedMemory(create=True,size=64); print(\'shm-ok\'); x.close(); x.unlink()"',
    );
    expect(r.stdout).toContain('shm-ok');
  });

  // ───────── 核心 5：别替沙箱外出面启动（2026-12-24 设计 §5.2）─────────
  // 沙箱内的 `open` 只是请系统在沙箱外启动应用（LaunchServices 代办）：未允许时拒掉
  // OPEN_EXTERNAL_DENY_SERVICES 里的三个 mach 服务，探针应用不应被拉起；允许时同一探针
  // 必须被拉起——那是探针有效性的证明。探针生成在临时 HOME 之下（与其余行为锁同一个
  // home 重定向、同一道 beforeEach skip 守卫），bundle id 每次运行唯一，LSUIElement=true、
  // 无窗口无 Dock，脚本只往临时目录里的标记文件写一行就 exit 0（秒级退出、无残留进程）。
  describe('打开外部应用（2026-12-24 设计 §5.2）', () => {
    let probeApp = '';
    const marker = (): string => path.join(home, 'open-probe-marker.txt');

    beforeAll(() => {
      if (!homeRedirected) return;
      probeApp = path.join(home, 'OpenProbe.app');
      const contents = path.join(probeApp, 'Contents');
      const macos = path.join(contents, 'MacOS');
      fs.mkdirSync(macos, { recursive: true });
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
      fs.writeFileSync(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleIdentifier</key><string>com.momo.openprobe.${suffix}</string>
  <key>CFBundleName</key><string>OpenProbe</string>
  <key>CFBundleExecutable</key><string>probe</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`);
      const executable = path.join(macos, 'probe');
      fs.writeFileSync(executable, `#!/bin/sh\nprintf 'launched\\n' >> ${JSON.stringify(marker())}\nexit 0\n`);
      fs.chmodSync(executable, 0o755);
    });

    afterAll(() => {
      if (probeApp) fs.rmSync(probeApp, { recursive: true, force: true });
      fs.rmSync(marker(), { force: true });
    });

    beforeEach(() => {
      fs.rmSync(marker(), { force: true });
    });

    afterEach(() => {
      fs.rmSync(marker(), { force: true });
    });

    /** 渲染 profile 并交给真实 sandbox-exec 跑 `open -g -j <探针应用>`（network 开，与默认配置同形） */
    function runOpenProbe(allowOpenExternal: boolean): { status: number | null; stdout: string; stderr: string } {
      const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-open-probe-run-'));
      scratchDirs.push(scratch);
      const ws = path.join(scratch, 'ws');
      fs.mkdirSync(ws);
      const profile = path.join(scratch, 'profile.sb');
      fs.writeFileSync(profile, renderSeatbeltProfile(buildPolicy(ws, true, [], 'confined', allowOpenExternal)));
      const env: NodeJS.ProcessEnv = { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' };
      if (process.env.TMPDIR !== undefined) env.TMPDIR = process.env.TMPDIR;
      const r = spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/usr/bin/open', '-g', '-j', probeApp], {
        cwd: ws, env, encoding: 'utf8', timeout: 15_000,
      });
      if (r.error) throw r.error;
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    }

    it('未允许：沙箱内 `open` 探针应用不被拉起（`open` 退出码非 0、标记文件不出现）', async () => {
      const r = runOpenProbe(false);
      expect(typeof r.status).toBe('number');
      expect(r.status).not.toBe(0);
      // 允许态在 2 秒内标记就会写入：等满 10 秒确认标记始终不出现
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      expect(fs.existsSync(marker())).toBe(false);
    }, 30_000);

    it('允许：同一探针应用被拉起（标记文件出现）——证明探针有效', async () => {
      const r = runOpenProbe(true);
      expect(r.status).toBe(0);
      await vi.waitFor(() => {
        expect(fs.existsSync(marker())).toBe(true);
      }, { timeout: 10_000, interval: 100 });
      expect(fs.readFileSync(marker(), 'utf-8')).toContain('launched');
    }, 30_000);
  });
});
