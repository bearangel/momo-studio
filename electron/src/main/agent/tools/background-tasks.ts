// electron/src/main/agent/tools/background-tasks.ts
//
// bash 后台命令表：按流归属（键 = streamSessionId）的纯内存数据结构 + 判定函数。
// 消费方：shell-tools（到点转后台 / 显式后台 / 读取，往表里登记、查表）、
// runtime-entry（聊天循环的循环检测豁免，isExemptBgReadCall，设计 R13）、
// process-tools（保留与列出，markBgKeptByPgid / listBgCommands）、流收尾
// （takeBgCommands / disposeBgCommands）。
//
// 依赖约束：本模块会被运行时子进程的聊天循环 import——只允许 node:crypto /
// node:fs / node:path、./background-output 的类型与 ../../paths，不 import
// electron 与仓库里的其他重模块。进程线协议零改动，本模块不碰 AGENT_CONFIG。
//
// 编号单点生成（设计：bg- + 6 位十六进制，单点生成、沿线透传）：newBgId 用
// node:crypto 的随机字节——纯随机的 6 位十六进制在 1000 次内有约 3% 撞号概率，
// 会让「连续 1000 次无重复」的回归锁抖动，所以进程内记一个已发编号的集合，
// 撞号就重生成；集合只增，量级是本进程发出过的后台命令编号数，可忽略。

import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { resolveBashBgDir } from '../../paths';
import type { BgStream } from './background-output';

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
  /** 落成 ended 的时刻（已结束的运行时长取它，不随读取时刻增长；未结束为 null） */
  endedAt: number | null;
  out: BgStream;
  err: BgStream;
  kept: boolean;
  totalWaitedMs: number;
  readCount: number;
  emptyWaitStreak: number;
  lastRead: BgReadProgress | null;
  /** 结束时的写拦截检测是否已做过 */
  endedChecked: boolean;
  /** 打开外部应用未获同意的固定提示是否已附过（同一条命令只附一次） */
  openHintDelivered: boolean;
  /** 日志目录（explicit 模式；auto 模式 null） */
  logDir: string | null;
}

// ---- 表本体：模块级，按流归属；issuedBgIds 保证编号进程内不重复 ----

const table = new Map<string, BgCommand[]>();
const issuedBgIds = new Set<string>();

/** 后台命令编号：'bg-' + 6 位十六进制（node:crypto 随机字节；进程内保证不重复） */
export function newBgId(): string {
  let id = '';
  do {
    id = `bg-${randomBytes(3).toString('hex')}`;
  } while (issuedBgIds.has(id));
  issuedBgIds.add(id);
  return id;
}

/** 显式后台日志目录：<userData>/tmp/bash-bg/<编号>（根目录不存在就建，paths.ts 的解析函数） */
export function bgLogDir(bgId: string): string {
  return join(resolveBashBgDir(), bgId);
}

/**
 * 往表里登记一条后台命令：编号缺省现生成、运行态字段填缺省，登记后原样返回
 * （调用方直接改它上面的字段）。显式后台可自带编号（bgId）——它的日志目录在
 * 登记之前就已按编号独占创建、目录名必须等于编号：给定时先按 BG_ID_RE 校验
 * 格式（不合格抛中文错误——它会成为目录名，不能放任意字符串进来），并记入
 * 已发编号集合，保证 newBgId() 以后不再发出它。
 */
export function registerBgCommand(input: {
  streamSessionId: string;
  command: string;
  mode: BgMode;
  timeoutMs: number;
  pgid: number | null;
  sandboxTag: string;
  out: BgStream;
  err: BgStream;
  logDir?: string | null;
  /** 显式后台自带编号：日志目录已在登记前按它独占创建 */
  bgId?: string;
}): BgCommand {
  let bgId: string;
  if (input.bgId === undefined) {
    bgId = newBgId();
  } else {
    if (!BG_ID_RE.test(input.bgId)) {
      throw new Error(`后台命令编号不合法：${input.bgId}（编号是 bg- 加 6 位十六进制——它会成为日志目录名，不能放任意字符串进来）`);
    }
    issuedBgIds.add(input.bgId); // 这个编号已被目录占用，newBgId() 不再发出
    bgId = input.bgId;
  }
  const cmd: BgCommand = {
    bgId,
    streamSessionId: input.streamSessionId,
    command: input.command,
    mode: input.mode,
    timeoutMs: input.timeoutMs,
    pgid: input.pgid,
    sandboxTag: input.sandboxTag,
    startedAt: Date.now(),
    status: 'running',
    exitCode: null,
    endedAt: null,
    out: input.out,
    err: input.err,
    kept: false,
    totalWaitedMs: 0,
    readCount: 0,
    emptyWaitStreak: 0,
    lastRead: null,
    endedChecked: false,
    openHintDelivered: false,
    logDir: input.logDir ?? null,
  };
  const list = table.get(input.streamSessionId);
  if (list) list.push(cmd);
  else table.set(input.streamSessionId, [cmd]);
  return cmd;
}

/** 在该流的列表里按编号查（别的流查不到） */
export function findBgCommand(bgId: string, streamSessionId: string): BgCommand | undefined {
  return table.get(streamSessionId)?.find((cmd) => cmd.bgId === bgId);
}

/** 该流的全部命令（没有就空数组） */
export function listBgCommands(streamSessionId: string): BgCommand[] {
  return table.get(streamSessionId) ?? [];
}

/** 全部流的全部后台命令拍平返回新数组（不改动表；runtime 子进程 disconnect 收尾用） */
export function listAllBgCommands(): BgCommand[] {
  const out: BgCommand[] = [];
  for (const list of table.values()) {
    out.push(...list);
  }
  return out;
}

/** 取出并清空该流的后台命令（流收尾用）；别的流不受影响 */
export function takeBgCommands(streamSessionId: string): BgCommand[] {
  const list = table.get(streamSessionId);
  if (!list) return [];
  table.delete(streamSessionId);
  return list;
}

/**
 * 按进程组号跨所有流找（保留应答只带进程组号）：未结束的命中全部标 kept，返回
 * 第一个未结束的命中（auto 模式的保留提示用它判）。已结束的不标、不返回——已结束
 * 命令的 pgid 若在本回合内被新命令复用，标错对象会让新命令的日志目录在回合结束
 * 时被误删。
 */
export function markBgKeptByPgid(pgid: number): BgCommand | undefined {
  let first: BgCommand | undefined;
  for (const list of table.values()) {
    for (const cmd of list) {
      if (cmd.pgid !== pgid || cmd.status === 'ended') continue;
      cmd.kept = true;
      first ??= cmd;
    }
  }
  return first;
}

/** 读取的两道上限：先看累计等待预算，再看读取次数；都没到返回 null */
export function bgReadLimitReached(cmd: BgCommand): 'wait-budget' | 'read-count' | null {
  if (cmd.totalWaitedMs >= BG_WAIT_BUDGET_MS) return 'wait-budget';
  if (cmd.readCount >= BG_READ_COUNT_MAX) return 'read-count';
  return null;
}

/**
 * 循环检测的豁免谓词（设计 R13）：bash + bgId + waitMs>0 + 查得到命令 +
 * 未结束 + 未到上限 + 上次读取有进展或确实等过，全部成立才豁免——其余读取
 * （即时轮询、对已结束命令的读取、到上限之后的读取）照常进循环检测的签名窗口。
 */
export function isExemptBgReadCall(name: string, args: Record<string, unknown>, streamSessionId: string): boolean {
  if (name !== 'bash') return false;
  const bgId = args.bgId;
  if (typeof bgId !== 'string') return false;
  // 只豁免合法的读取形态：带多余参数（command / run_in_background / timeoutMs）
  // 的调用到 execute 必被拒绝、失败读取不更新 lastRead——若放行，之前某次读取
  // 留下的 progressed 会一直掩护这条畸形读取、绕过循环检测
  if (args.command !== undefined || args.run_in_background !== undefined || args.timeoutMs !== undefined) return false;
  const waitMs = args.waitMs;
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) return false;
  const cmd = findBgCommand(bgId, streamSessionId);
  if (!cmd) return false;
  if (cmd.status === 'ended') return false;
  if (bgReadLimitReached(cmd) !== null) return false;
  if (cmd.lastRead === null) return false;
  return cmd.lastRead.progressed || cmd.lastRead.waitedMs >= BG_PROGRESS_MIN_WAITED_MS;
}

/** 进程组里是否还有成员（POSIX：process.kill(-pgid, 0)；win32 恒 false） */
export function groupAlive(pgid: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'; // 组还在但无权发信号
  }
}

/** 状态短语：运行中（已运行 Ns） / 启动它的命令已退出（exit_code: N），其子进程仍在运行 / 已结束（exit_code: N，运行 Ns）。
 *  已结束的秒数取结束时刻（endedAt）——设计 §6.1 的「运行 Ns」指运行时长，不随读取时刻增长。 */
export function bgStatusLabel(cmd: BgCommand, now = Date.now()): string {
  const seconds = Math.floor(((cmd.status === 'ended' ? cmd.endedAt ?? now : now) - cmd.startedAt) / 1000);
  if (cmd.status === 'shell-exited') return `启动它的命令已退出（exit_code: ${cmd.exitCode}），其子进程仍在运行`;
  if (cmd.status === 'ended') return `已结束（exit_code: ${cmd.exitCode}，运行 ${seconds}s）`;
  return `运行中（已运行 ${seconds}s）`;
}

/** 流收尾：清表 + 删除未保留的显式后台日志目录；返回清掉的条数 */
export function disposeBgCommands(streamSessionId: string): number {
  const removed = takeBgCommands(streamSessionId);
  for (const cmd of removed) {
    if (cmd.logDir === null || cmd.kept) continue;
    try {
      rmSync(cmd.logDir, { recursive: true, force: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      try {
        process.stderr.write(`[bash 后台] 清理日志目录失败：${cmd.logDir}（${reason}）\n`);
      } catch {
        // stderr 自己也可能不可用（流已关等）——收尾路径不能再抛
      }
    }
  }
  return removed.length;
}
