// electron/tests/sandbox/process-registry.test.ts
//
// 沙箱进程组生命周期契约锁（2026-09-25 立项）：
//   1. 登记 → 收割：真进程组全灭（SIGKILL）、条目清除、幂等
//   2. 空组探测跳过（pgid 复用缓解——不盲杀）
//   3. 子进程上报消息形状门（registerFromChildMsg）
//   4. 存量清扫：带 MOMO_STUDIO_AGENT=1 的孤儿被杀、无标记进程存活、自家进程树排除
//
// 时序注：SIGKILL 送达后目标需经 libuv 收尸才从 kill(pid,0) 消失——
// 「已死」断言一律走 vi.waitFor 轮询（事件循环转起来才收尸，同步阻塞不会）。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  registerProcessGroup,
  reapProcessGroups,
  registerFromChildMsg,
  sweepTaggedOrphans,
  sweepRoundEscapes,
  listRoundProcesses,
  killRoundProcess,
  keepRoundProcess,
  killKeptProcessesForWorkspace,
  __registeredForTest,
  __keptForTest,
  __clearRegistryForTest,
  __readCwdsForTest,
} from '../../src/main/sandbox/process-registry';

const spawned: ChildProcess[] = [];

/** 起一个 60s 睡眠进程（可注入 env、可 detached 成组长）——用例结束统一兜底杀 */
function mkSleeper(opts?: { env?: Record<string, string>; detached?: boolean }): ChildProcess {
  const child = spawn('sleep', ['60'], {
    stdio: 'ignore',
    detached: opts?.detached ?? true,
    env: opts?.env,
  });
  spawned.push(child);
  return child;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 进程级探针（sweep 用例专用）：sweep 制造的孤儿经非 detached 中间 bash，
 * sleep 继承的是本测试进程组——组探针恒假阴性，必须探进程本身。
 */
function procAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcGone(pid: number): Promise<void> {
  // 预算 10s（P4 B4 体检：满载并发下 SIGKILL 后 launchd 收尸 + 事件循环轮询
  // 曾超 3s 窗——Task 1 首跑实录）。条件轮询语义不变：真漏杀仍会红。
  await vi.waitFor(
    () => {
      expect(procAlive(pid)).toBe(false);
    },
    { timeout: 10_000, interval: 50 },
  );
}

async function waitForGone(pid: number): Promise<void> {
  await vi.waitFor(
    () => {
      expect(groupAlive(pid)).toBe(false);
    },
    { timeout: 10_000, interval: 50 },
  );
}

/** 双叉孤儿沉降探针：等 sleep 真正 reparent 到 ppid=1（bash 已退出）再继续
 *  ——固定 300/400ms 沉降 sleep 在满载下不够，清扫会因 ppid≠1 漏扫猎物
 *  （P4 B4 复现实录）。确定性条件替代固定窗。 */
function ppidOf(pid: number): number {
  const out = spawnSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf-8' });
  // 夹具快速失败（B2）：pid 已退出时 ps status=1 且 stdout 为空——Number('')
  // === 0 恒不等于 1，旧写法会把夹具意外死亡拖成轮询满 10s 的假超时。
  // status 非 0 或输出为空 → 直接抛错红掉（vi.waitFor 对回调抛错只会重试，
  // 故快速失败必须放在 waitForOrphaned 的条件轮询之内、断言之外）
  if (out.status !== 0 || out.stdout === null || out.stdout.trim() === '') {
    throw new Error(
      `ppid 探针失败（pid=${pid} 已退出或 ps 异常）：status=${out.status} stdout=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr)}`,
    );
  }
  return Number(out.stdout.trim());
}

async function waitForOrphaned(pid: number): Promise<void> {
  // 条件轮询（不走 vi.waitFor：ppidOf 的快速失败抛错会被 waitFor 吞成重试，
  // 快速失败就失去意义）；预算/间隔与文件内其它探针同款
  const deadline = Date.now() + 10_000;
  for (;;) {
    const ppid = ppidOf(pid);
    if (ppid === 1) return;
    if (Date.now() > deadline) {
      throw new Error(`pid=${pid} 10s 内未孤儿化（ppid=${ppid}）`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeEach(() => {
  __clearRegistryForTest();
});

afterEach(() => {
  for (const c of spawned) {
    try {
      if (c.pid) process.kill(-c.pid, 'SIGKILL');
    } catch {
      // 组已灭
    }
  }
  spawned.length = 0;
  __clearRegistryForTest();
});

describe('registerProcessGroup / reapProcessGroups', () => {
  it('登记 → 收割：进程组全灭 + 条目清除 + 二次收割幂等 no-op', async () => {
    const child = mkSleeper({ detached: true });
    expect(child.pid).toBeTypeOf('number');
    const pgid = child.pid!;

    registerProcessGroup('ss-x', pgid);
    expect(__registeredForTest().get('ss-x')).toEqual(new Set([pgid]));

    // detached spawn：child.pid 即 pgid，进程组存活
    expect(groupAlive(pgid)).toBe(true);

    reapProcessGroups('ss-x');
    await waitForGone(pgid);
    // 条目已清
    expect(__registeredForTest().has('ss-x')).toBe(false);
    // 幂等
    expect(() => reapProcessGroups('ss-x')).not.toThrow();
  });

  it('同回合多组登记，一次收割全灭', async () => {
    const a = mkSleeper({ detached: true });
    const b = mkSleeper({ detached: true });
    registerProcessGroup('ss-multi', a.pid!);
    registerProcessGroup('ss-multi', b.pid!);

    reapProcessGroups('ss-multi');
    await waitForGone(a.pid!);
    await waitForGone(b.pid!);
  });

  it('空组（已退出的组长）跳过不抛（pgid 复用缓解路径）', () => {
    const child = spawn('sleep', ['0'], { stdio: 'ignore', detached: true });
    child.unref();
    // 轮询等它退出（自然退出同样需收尸窗口）
    return vi
      .waitFor(
        () => {
          expect(groupAlive(child.pid!)).toBe(false);
        },
        { timeout: 10_000, interval: 50 },
      )
      .then(() => {
        registerProcessGroup('ss-dead', child.pid!);
        expect(() => reapProcessGroups('ss-dead')).not.toThrow();
      });
  });
});

describe('registerFromChildMsg（runtime 子进程上报形状门）', () => {
  it('合法载荷登记；非法形状返回 false 不登记', () => {
    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 'ss-1', pgid: 4242 })).toBe(true);
    expect(__registeredForTest().get('ss-1')).toEqual(new Set([4242]));

    expect(registerFromChildMsg({ type: 'proc-group:register', streamSessionId: 'ss-2', pgid: 'x' })).toBe(false);
    expect(registerFromChildMsg({ type: 'other' })).toBe(false);
    expect(registerFromChildMsg(null)).toBe(false);
    expect(__registeredForTest().has('ss-2')).toBe(false);
  });
});

describe('sweepTaggedOrphans（boot 存量清扫）', () => {
  it('孤儿（ppid=1）cwd ∈ workspace 目录被杀；目录外孤儿存活', async () => {
    const wsDir = `/tmp/ap-sweep-ws-${Date.now()}`;
    fs.mkdirSync(wsDir, { recursive: true });
    try {
      // 双叉孤儿：中间 bash 回显 sleep pid 后立即退出 → sleep reparent 到 ppid=1，cwd 继承
      const inWs = spawn('bash', ['-c', 'sleep 60 & echo $!'], { stdio: ['ignore', 'pipe', 'ignore'], cwd: wsDir });
      const outWs = spawn('bash', ['-c', 'sleep 60 & echo $!'], { stdio: ['ignore', 'pipe', 'ignore'], cwd: os.tmpdir() });
      const readPid = (c: ChildProcess): Promise<number> =>
        new Promise((resolve) => {
          let buf = '';
          c.stdout!.on('data', (d: Buffer) => {
            buf += d.toString();
          });
          c.on('exit', () => resolve(Number(buf.trim())));
        });
      const [pidIn, pidOut] = await Promise.all([readPid(inWs), readPid(outWs)]);
      spawned.push({ pid: pidIn } as ChildProcess, { pid: pidOut } as ChildProcess);
      // 确定性沉降：两只 sleep 真正 reparent 到 ppid=1 才开扫（固定 300ms 在
      // 满载下不够——ppid≠1 时清扫漏扫，waitForProcGone 假超时）
      await waitForOrphaned(pidIn);
      await waitForOrphaned(pidOut);

      const res = sweepTaggedOrphans([wsDir]);
      expect(res.scanned).toBeGreaterThan(0);
      await waitForProcGone(pidIn);
      // 目录外孤儿不受影响
      expect(procAlive(pidOut)).toBe(true);
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'Linux：环境带 MOMO_STUDIO_AGENT=1 的孤儿被杀（/proc 精确指纹）',
    async () => {
      const tagged = mkSleeper({ env: { ...process.env, MOMO_STUDIO_AGENT: '1' }, detached: true });
      tagged.unref();
      const res = sweepTaggedOrphans([]);
      expect(res.scanned).toBeGreaterThan(0);
      await waitForGone(tagged.pid!);
    },
  );
});

describe('sweepRoundEscapes（回合逃逸清扫——时间窗语义）', () => {
  function mkOrphan(cwd: string): Promise<number> {
    const b = spawn('bash', ['-c', 'sleep 60 & echo $!'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      cwd,
    });
    return new Promise((resolve) => {
      let buf = '';
      b.stdout!.on('data', (d: Buffer) => {
        buf += d.toString();
      });
      b.on('exit', () => resolve(Number(buf.trim())));
    });
  }

  it('窗内（回合开始后启动）孤儿被杀；窗前启动的历史孤儿豁免', async () => {
    const wsDir = `/tmp/ap-escape-ws-${Date.now()}`;
    fs.mkdirSync(wsDir, { recursive: true });
    try {
      // 历史孤儿：窗前启动（间隔须大于实现侧 1.5s 的 lstart 秒级精度余量）
      const stale = await mkOrphan(wsDir);
      await waitForOrphaned(stale); // 确定性沉降：真正孤儿化后再计窗（防漏扫假红）
      await new Promise((r) => setTimeout(r, 3000));

      // 回合窗口锚点 + 窗内逃逸孤儿（100ms 保证 fresh 的 lstart 严格晚于锚点）
      const roundStart = Date.now();
      await new Promise((r) => setTimeout(r, 100));
      const fresh = await mkOrphan(wsDir);
      spawned.push({ pid: stale } as ChildProcess, { pid: fresh } as ChildProcess);
      await waitForOrphaned(fresh); // 确定性沉降替代固定 400ms（满载下 ppid≠1 漏扫）

      const res = sweepRoundEscapes([wsDir], roundStart);
      expect(res.scanned).toBeGreaterThan(0);
      await waitForProcGone(fresh); // 窗内：杀
      expect(procAlive(stale)).toBe(true); // 窗前：历史孤儿是 boot 清扫的地盘，不误杀
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

// 回合进程管理（E-A，2026-09-25）：process_list / process_kill 的主进程侧支撑——
// 真进程锁「列表成员清点 / 端口授权击杀 / 越权拒绝」三语义
describe('listRoundProcesses / killRoundProcess（回合进程管理）', () => {
  it('list：登记组的存活成员清点；全灭组出清登记', async () => {
    const child = mkSleeper({ detached: true });
    registerProcessGroup('ss-mgmt', child.pid!);
    const list = listRoundProcesses('ss-mgmt');
    expect(list).toHaveLength(1);
    expect(list[0]!.pgid).toBe(child.pid!);
    expect(list[0]!.members.some((mem) => mem.pid === child.pid && mem.command.includes('sleep'))).toBe(true);

    // 全灭后：列表为空 + 登记出清
    reapProcessGroups('ss-mgmt');
    await waitForGone(child.pid!);
    expect(listRoundProcesses('ss-mgmt')).toEqual([]);
    expect(__registeredForTest().has('ss-mgmt')).toBe(false);
  });

  it('kill by port：授权组内的监听进程被整组击杀', async () => {
    const PORT = 18923 + Math.floor(Math.random() * 100);
    // 组长 python http.server（真实监听端口；与 bash 工具同款 detached 组长形态）
    const server = spawn('python3', ['-m', 'http.server', String(PORT)], {
      stdio: 'ignore',
      detached: true,
      cwd: os.tmpdir(),
    });
    spawned.push(server);
    registerProcessGroup('ss-port', server.pid!);
    // 等监听就绪（预算 10s——P4 B4 体检：满载下 python3 冷启 + lsof 轮询曾超 5s）
    await vi.waitFor(
      () => {
        const check = spawn('lsof', [`-tiTCP:${PORT}`, '-sTCP:LISTEN']);
        return new Promise<void>((resolve, reject) => {
          check.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('no listener'))));
        });
      },
      { timeout: 10_000, interval: 100 },
    );

    const res = killRoundProcess('ss-port', { port: PORT });
    expect(res.killedGroups).toBe(1);
    expect(res.refused).toEqual([]);
    await waitForGone(server.pid!);
  });

  it('越权拒绝：未登记进程的 pid / 端口不被杀', async () => {
    const outsider = mkSleeper({ detached: true }); // 未登记
    const mine = mkSleeper({ detached: true });
    registerProcessGroup('ss-authz', mine.pid!);

    const res = killRoundProcess('ss-authz', { pid: outsider.pid! });
    expect(res.killedGroups).toBe(0);
    expect(res.refused.length).toBe(1);
    expect(res.refused[0]).toContain('不属于本回合');
    expect(groupAlive(outsider.pid!)).toBe(true); // 越权目标毫发无损

    // pgid 直杀未登记组同理拒绝
    const res2 = killRoundProcess('ss-authz', { pgid: outsider.pid! });
    expect(res2.killedGroups).toBe(0);
    expect(groupAlive(outsider.pid!)).toBe(true);
  });
});

// readCwds 回归锁（Task 6 评审修复）：lsof 部分失败不整块丢弃。
// 实测（darwin）：lsof 块内混入已退出 pid 时 exit=1，但 stdout 仍输出
// 可读 pid 的 cwd——若实现把非零退出当整块失败，块内活 pid 的 cwd 一并
// 丢失 → 清扫静默漏杀（单进程零负载即可触发，非并发专属）。
// darwin-only：部分失败 exit 1 + stdout 部分输出是 darwin lsof 的实证
// 语义（Linux lsof 对已退出 pid 走 stderr 警告路径，行为未验证不锁定）。
describe.skipIf(process.platform !== 'darwin')('readCwds（lsof 部分失败回归锁）', () => {
  it('活 pid 与已退出 pid 同块：活 pid 的 cwd 必须解析出来', async () => {
    // 已退出 pid：短命进程自然退出并收尸（procAlive 探测确认——若尚未
    // 退出则块内全活 exit=0，测不到部分失败路径）
    const dying = spawn('sleep', ['0.05'], { stdio: 'ignore' });
    const deadPid = dying.pid!;
    await vi.waitFor(
      () => {
        expect(procAlive(deadPid)).toBe(false);
      },
      { timeout: 10_000, interval: 50 },
    );

    // 活 pid：60s 睡眠（afterEach 兜底杀）；cwd 继承测试进程，必为绝对路径
    const live = mkSleeper({ detached: true });

    const cwds = __readCwdsForTest([live.pid!, deadPid]);
    const cwd = cwds.get(live.pid!);
    expect(cwd).toBeTypeOf('string');
    expect(cwd!.startsWith('/')).toBe(true);
    // 已退出 pid 读不到 cwd——按原语义跳过（不在返回表）
    expect(cwds.has(deadPid)).toBe(false);
  });
});

// process_keep（2026-09-26）：用户保留语义四件套——豁免收割/跨回合可关/上限/逃逸补扫豁免
describe('keepRoundProcess（用户保留服务）', () => {
  it('keep 后豁免回合收割与逃逸补扫：服务跨回合存活，且后续同 workspace 回合可 kill', async () => {
    // 清扫目标目录按用例隔离（P4 B4 复现修复：曾以共享 os.tmpdir() 为补扫
    // 目标 + 60s 宽窗——并行 fork 互猎他 fork 的 tmpdir 孤儿夹具 → 假红）
    const sweepDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-keep-sweep-'));
    try {
      // 孤儿组长形态（与 bash 工具同款 detached）：中间 bash 退出 → sleep 孤儿化
      // （ppid=1）仍留组内——逃逸补扫的真实猎物形态
      const leader = spawn('bash', ['-c', 'sleep 60 & echo $!'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
        cwd: sweepDir,
      });
      const orphanPid = await new Promise<number>((resolve) => {
        let buf = '';
        leader.stdout!.on('data', (d: Buffer) => {
          buf += d.toString();
        });
        leader.on('exit', () => resolve(Number(buf.trim())));
      });
      spawned.push({ pid: leader.pid } as ChildProcess);
      await waitForOrphaned(orphanPid); // 确定性沉降替代固定 300ms

      // 对照组（B1）：同目录同形态但未 keep 的孤儿——补扫必须扫掉它。
      // 无对照时「豁免断言」是空转 vacuous（清扫整体失效照样通过）：
      // 对照组红 = 清扫侧真故障（如 readCwds 解析、孤儿识别断链）
      const ctrl = spawn('bash', ['-c', 'sleep 60 & echo $!'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
        cwd: sweepDir,
      });
      const ctrlPid = await new Promise<number>((resolve) => {
        let buf = '';
        ctrl.stdout!.on('data', (d: Buffer) => {
          buf += d.toString();
        });
        ctrl.on('exit', () => resolve(Number(buf.trim())));
      });
      spawned.push({ pid: ctrl.pid } as ChildProcess);
      await waitForOrphaned(ctrlPid);

      registerProcessGroup('ss-keep-1', leader.pid!);
      const kept = keepRoundProcess('ss-keep-1', 'ws-keep', { pgid: leader.pid! });
      expect(kept).toMatchObject({ ok: true, pgid: leader.pid! });

      // 回合收割不再命中（已移出回合表）
      reapProcessGroups('ss-keep-1');
      expect(procAlive(orphanPid)).toBe(true);

      // 逃逸补扫豁免（孤儿成员的组在保留表——不是逃逸者）；孤立目录保证本扫
      // 只见本用例夹具，未 keep 的对照组被扫掉证明清扫真实命中（豁免非空转）
      sweepRoundEscapes([sweepDir], Date.now() - 60_000);
      expect(procAlive(orphanPid)).toBe(true);
      await waitForProcGone(ctrlPid); // 对照：未 keep 孤儿被扫掉

      // 后续「别的回合」按 workspace 授权可关（整组击杀）
      const res = killRoundProcess('ss-keep-2', { pgid: leader.pid! }, 'ws-keep');
      expect(res.killedGroups).toBe(1);
      await waitForProcGone(orphanPid);
    } finally {
      fs.rmSync(sweepDir, { recursive: true, force: true });
    }
  });

  it('跨 workspace 越权拒绝：别的 workspace 的回合杀不了保留组', async () => {
    const server = mkSleeper({ detached: true });
    registerProcessGroup('ss-keep-3', server.pid!);
    keepRoundProcess('ss-keep-3', 'ws-mine', { pgid: server.pid! });

    const res = killRoundProcess('ss-other', { pgid: server.pid! }, 'ws-not-mine');
    expect(res.killedGroups).toBe(0);
    expect(res.refused[0]).toContain('不属于');
    expect(groupAlive(server.pid!)).toBe(true);
  });

  it('上限：每 workspace 超过 5 个保留拒绝（防泄漏堆积）', () => {
    for (let i = 0; i < 6; i += 1) {
      const s = mkSleeper({ detached: true });
      registerProcessGroup(`ss-cap-${i}`, s.pid!);
      const r = keepRoundProcess(`ss-cap-${i}`, 'ws-cap', { pgid: s.pid! });
      if (i < 5) {
        expect(r.ok).toBe(true);
      } else {
        expect(r).toMatchObject({ ok: false });
        if (!r.ok) expect(r.error).toContain('上限');
      }
    }
  });

  it('keep 目标越权：非本回合进程拒绝', () => {
    const outsider = mkSleeper({ detached: true });
    const r = keepRoundProcess('ss-none', 'ws-x', { pgid: outsider.pid! });
    expect(r).toMatchObject({ ok: false });
    // 空回合同样拒绝
    const r2 = keepRoundProcess('ss-empty', 'ws-x', { port: 1234 });
    expect(r2).toMatchObject({ ok: false });
  });

  it('list 带 workspaceId：保留组带 kept/port 标记展示', () => {
    const s = mkSleeper({ detached: true });
    registerProcessGroup('ss-keep-list', s.pid!);
    keepRoundProcess('ss-keep-list', 'ws-show', { pgid: s.pid!, port: 9999 });
    const list = listRoundProcesses('ss-other-round', 'ws-show');
    expect(list.some((g) => g.pgid === s.pid! && g.kept === true && g.port === 9999)).toBe(true);
  });

  // 工作空间删除的后收尾（设计 2026-12-19 U5）：被删空间保留的服务一并结束——
  // 平台不再跟踪它们，留着是没人管的孤儿进程。真进程锁「只结束本空间 / 没有时 no-op」
  // 与两条错误路径（已退出 / 结束不掉）。
  it('killKeptProcessesForWorkspace：只结束指定工作空间的保留进程，别的空间的还活着', async () => {
    const victim = mkSleeper({ detached: true });
    const survivor = mkSleeper({ detached: true });
    registerProcessGroup('ss-ws-del', victim.pid!);
    registerProcessGroup('ss-ws-stay', survivor.pid!);
    expect(keepRoundProcess('ss-ws-del', 'ws-del', { pgid: victim.pid! })).toMatchObject({ ok: true, pgid: victim.pid! });
    expect(keepRoundProcess('ss-ws-stay', 'ws-stay', { pgid: survivor.pid! })).toMatchObject({
      ok: true,
      pgid: survivor.pid!,
    });
    expect(__keptForTest().size).toBe(2);

    expect(await killKeptProcessesForWorkspace('ws-del')).toEqual({ killed: 1, errors: [] });

    // SIGKILL 送达后要等 libuv 收尸才从 kill(pid,0) 消失——vi.waitFor 钉住终态再断言
    await vi.waitFor(
      () => {
        expect(() => process.kill(victim.pid!, 0)).toThrow();
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(() => process.kill(survivor.pid!, 0)).not.toThrow();
    // 保留表：被删空间的条目出清；另一空间的保留条目原样留着（它的后续回合仍可按它授权关闭）
    expect(__keptForTest().has(victim.pid!)).toBe(false);
    expect(__keptForTest().get(survivor.pid!)?.workspaceId).toBe('ws-stay');
  });

  it('killKeptProcessesForWorkspace：该空间没有保留服务 → { killed: 0, errors: [] }，保留表不变', async () => {
    const s = mkSleeper({ detached: true });
    registerProcessGroup('ss-ws-none', s.pid!);
    expect(keepRoundProcess('ss-ws-none', 'ws-has', { pgid: s.pid! })).toMatchObject({ ok: true });
    const before = __keptForTest();
    expect(before.size).toBe(1);

    expect(await killKeptProcessesForWorkspace('ws-empty')).toEqual({ killed: 0, errors: [] });

    expect(__keptForTest()).toEqual(before);
    expect(groupAlive(s.pid!)).toBe(true);
  });

  it('killKeptProcessesForWorkspace：保留的服务已自行退出 → 不算击杀，保留条目照样出清', async () => {
    const exited = spawn('sleep', ['0'], { stdio: 'ignore', detached: true });
    exited.unref();
    const pgid = exited.pid!;
    // 等组真正消亡（已收尸）——组还在时 SIGKILL 会成功，测不到「已退出」分支
    await waitForGone(pgid);
    registerProcessGroup('ss-ws-gone', pgid);
    expect(keepRoundProcess('ss-ws-gone', 'ws-gone', { pgid })).toMatchObject({ ok: true });
    expect(__keptForTest().has(pgid)).toBe(true);

    expect(await killKeptProcessesForWorkspace('ws-gone')).toEqual({ killed: 0, errors: [] });

    expect(__keptForTest().has(pgid)).toBe(false);
  });

  it('killKeptProcessesForWorkspace：结束不掉（EPERM）→ 不计击杀、errors 逐条报出，保留条目同样出清', async () => {
    const stuck = mkSleeper({ detached: true });
    registerProcessGroup('ss-ws-eperm', stuck.pid!);
    expect(keepRoundProcess('ss-ws-eperm', 'ws-eperm', { pgid: stuck.pid! })).toMatchObject({ ok: true });
    // 只拦「对这个组发 SIGKILL」这一处（进程真实存活、只是假装杀不动）；其余信号 0 探测照常透传
    const realKill = process.kill.bind(process);
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === -stuck.pid! && signal === 'SIGKILL') {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      }
      return realKill(pid, signal);
    });
    try {
      const res = await killKeptProcessesForWorkspace('ws-eperm');
      expect(res.killed).toBe(0);
      expect(res.errors).toHaveLength(1);
      expect(res.errors[0]).toContain(String(stuck.pid));
      // 条目照样出清（被删空间不再有人按它授权）；进程还在——调用方拿 errors 去 warn 留痕
      expect(__keptForTest().has(stuck.pid!)).toBe(false);
      expect(groupAlive(stuck.pid!)).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });
});
