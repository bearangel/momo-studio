// electron/src/main/agent/tools/shell-background.ts
//
// bash 后台命令的读取（形态 D）：bash 传 bgId / waitMs 读一条已登记后台命令的
// 新输出与状态。登记端在别处——到点转后台的登记在 shell-tools.ts（超时路径），
// 显式后台的登记见设计 §6.3；本模块只管「查表 → 上限 → 等待 → 记账 → 拼文本」。
//
// 读取契约（background-output.ts）：「有没有新输出」一律问 BgStream.hasUnread()，
// 不拿「读出来是空串」当没有未读；readNew 的 maxChars 必须 ≥ 2（本模块用
// OUTPUT_LIMITS.bash_stdout / bash_stderr，均 10240）。等待期间的 abort 抛
// AbortError（与 bashOnce 现有 abort 路径同形），其余情况返回文本、不抛错。

import type { ToolContext } from './types';
import type { BgReadChunk } from './background-output';
import { OUTPUT_LIMITS } from './shared/output-truncate';
import {
  bgReadLimitReached,
  bgStatusLabel,
  findBgCommand,
  BG_EMPTY_WAIT_HINT_AFTER,
  type BgCommand,
} from './background-tasks';

/** bash 一次执行（前台或形态 B 结算）的结果：text 给模型，blocked 供写拦截等待循环 */
export interface BashRunResult { text: string; blocked: boolean; dirs: string[] }

/** 等待轮询间隔（毫秒）：新输出 / 结束 / abort 的探测节奏 */
const BG_READ_POLL_MS = 50;

/** 空等提示（emptyWaitStreak 计满阈值的那次读取追加在文本末尾） */
const EMPTY_WAIT_HINT =
  '它可能是不会自行结束的服务；如果你是在等它结束，请不要再等——继续后面的工作，回合结束时它会回收，要留到后续回合就 process_keep 保留。';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 读取一条后台命令：形态 D 的文本。
 * 编号不存在、到读取上限都是说明文本（不抛）；只有等待期间的 abort 抛 AbortError。
 */
export async function readBackground(bgId: string, waitMs: number, ctx: ToolContext): Promise<string> {
  const cmd = findBgCommand(bgId, ctx.streamSessionId);
  if (!cmd) {
    return `后台命令 ${bgId} 不存在：编号只在启动它的那一回合内有效。跨回合要看保留服务的日志，用 bash 读它的日志路径`;
  }
  const limit = bgReadLimitReached(cmd);
  if (limit !== null) {
    return `后台命令 ${bgId}：已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）`;
  }

  // 等待：直到 waitMs 用尽 / 任一条流有未读输出 / 命令结束 / abort。abort 在
  // 循环外统一抛出——与 bashOnce 的 abort 路径同形（chat loop 据此跳出整个循环）。
  const waitStart = Date.now();
  while (
    Date.now() - waitStart < waitMs
    && !cmd.out.hasUnread()
    && !cmd.err.hasUnread()
    && cmd.status !== 'ended'
    && ctx.abortSignal?.aborted !== true
  ) {
    await sleep(BG_READ_POLL_MS);
  }
  if (ctx.abortSignal?.aborted) {
    const e = new Error('bash 被中断');
    e.name = 'AbortError';
    throw e;
  }
  const waitedMs = Date.now() - waitStart;

  // 取新输出（readNew 消费未读区）→ 记账。progressed = 有新输出或命令已结束；
  // 空等计数只对未结束的命令累计（已结束的没有「等它出活」一说）。
  const outChunk = cmd.out.readNew(OUTPUT_LIMITS.bash_stdout);
  const errChunk = cmd.err.readNew(OUTPUT_LIMITS.bash_stderr);
  const hasNewOutput = outChunk.text.length > 0 || errChunk.text.length > 0;
  cmd.readCount += 1;
  cmd.totalWaitedMs += waitedMs;
  const progressed = hasNewOutput || cmd.status === 'ended';
  cmd.lastRead = { progressed, waitedMs };
  if (cmd.status !== 'ended') {
    cmd.emptyWaitStreak = progressed ? 0 : cmd.emptyWaitStreak + 1;
  }
  return assembleBgReadText(bgId, cmd, hasNewOutput, outChunk, errChunk);
}

/** 形态 D 的状态行：已结束且无新输出在行尾接「（没有更多输出）」；未结束且无新输出另起一行 */
function bgStatusLine(bgId: string, cmd: BgCommand, hasNewOutput: boolean): string {
  const label = bgStatusLabel(cmd);
  if (hasNewOutput) return `后台命令 ${bgId}：${label}`;
  if (cmd.status === 'ended') return `后台命令 ${bgId}：${label}（没有更多输出）`;
  return `后台命令 ${bgId}：${label}\n（自上次读取以来没有新输出）`;
}

/** 形态 D 的一段流输出：段首注明「还有更多输出未读」与丢弃说明（note 只随有内容的读取交付） */
function bgStreamSection(title: 'stdout' | 'stderr', chunk: BgReadChunk): string | null {
  if (chunk.text.length === 0) return null;
  const head = `${chunk.hasMore ? '（还有更多输出未读）' : ''}${chunk.note ?? ''}`;
  return `${title}:\n${head}${chunk.text}`;
}

/** 拼形态 D 文本：状态行 + stdout / stderr 段 +（计满阈值的）空等提示，段间空行 */
function assembleBgReadText(bgId: string, cmd: BgCommand, hasNewOutput: boolean, outChunk: BgReadChunk, errChunk: BgReadChunk): string {
  const parts: string[] = [bgStatusLine(bgId, cmd, hasNewOutput)];
  const outSection = bgStreamSection('stdout', outChunk);
  if (outSection) parts.push(outSection);
  const errSection = bgStreamSection('stderr', errChunk);
  if (errSection) parts.push(errSection);
  if (cmd.status !== 'ended' && cmd.emptyWaitStreak >= BG_EMPTY_WAIT_HINT_AFTER) {
    parts.push(EMPTY_WAIT_HINT);
  }
  return parts.join('\n\n');
}
