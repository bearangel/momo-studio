// electron/src/main/agent/tools/write-grant-tool.ts
// 文件写工具的写授权硬门控包装（spec 2026-10-03 hard-gate §7）：WorkspaceFS
// 越界异常 → 上报弹卡（复用 write-blocked-report 通道）→ 无限等待三态出口 →
// covered 刷新 extra 根后重执行。bash 不走本 helper（shell-tools 自带轮次循环
// ——其检测在结果文本侧）。
// 自启动位置例外（2026-12-19 设计 §5.3；Task 4b）：授权卡放不开它，见到就返回固定提示——
// 不弹卡、不等待、不重执行。只有一条路（2026-12-21 裁定 1）：WorkspaceFS 的写模式抛
// AutostartWriteError——工具的写意图预检（write_file / edit_file / mv / rm / apply_patch）或写方法
// 本身；下面的 catch 见到就回提示，越界分支只管普通越界。
import os from 'node:os';
import { normalizeGrantDirs, isDirCovered, PROTECTED_WRITE_HINT } from './sandbox-write-hint';
import { AutostartWriteError, AUTOSTART_WRITE_DENIED_PREFIX } from '../../files/workspace-fs';
import { requestEffectiveNetwork } from './net-trust-bridge';
import { formatWriteDeniedResult, formatWriteTimeoutResult } from './write-grant-wait';
import type { ToolContext } from './types';

/**
 * 自启动位置拒写的辨认（2026-12-21 裁定 2）：按类型，或按文案前缀。apply_patch 的执行体会把 op
 * 阶段的错误包成普通 Error（「apply_patch 失败，已回滚（…）: <原文>」）——类型认不出、文案还在，
 * 所以两种都认。前缀是契约（AUTOSTART_WRITE_DENIED_PREFIX，逐字锁在 tests/files/workspace-fs.test.ts）。
 */
function isAutostartWriteDenied(err: unknown): boolean {
  if (err instanceof AutostartWriteError) return true;
  return err instanceof Error && err.message.includes(AUTOSTART_WRITE_DENIED_PREFIX);
}

/** WorkspaceFS 越界异常文案（文案锁见 workspace-fs.test.ts——本 regex 是其消费契约；
 *  贪婪 .+ 以固定后缀「 不在 workspace 内」为锚——路径可含空格，\S+ 会截断） */
const OUT_OF_WS = /路径越界: (.+) 不在 workspace 内/;
const SYMLINK_ESCAPE = /符号链接逃逸: (.+)/;

/** 轮次上限（spec §7：与 bash WRITE_WAIT_MAX_ROUNDS 同值——mv 双路径/patch 多根收敛） */
const WRITE_TOOL_MAX_ROUNDS = 3;

/** 旧文件工具过渡期等待出口（Task 9 将替换为统一文件权限闸；不再订阅 write-grant-denied 广播） */
type LegacyWriteWaitOutcome = { kind: 'covered' } | { kind: 'denied' } | { kind: 'aborted' } | { kind: 'timeout' };
interface LegacyWaitOpts {
  dirs: string[];
  isCovered: () => Promise<boolean>;
  tickMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}
const LEGACY_WAIT_TICK_MS = 2_000;
const LEGACY_WAIT_TIMEOUT_MS = 10 * 60_000;
function legacySleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(timer); resolve(); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
async function legacyWaitForWriteGrant(opts: LegacyWaitOpts): Promise<LegacyWriteWaitOutcome> {
  // 非 fork 环境（无主进程可应答）短路为拒绝收敛（与旧语义一致）
  if (typeof process.send !== 'function') return { kind: 'denied' };
  const tick = opts.tickMs ?? LEGACY_WAIT_TICK_MS;
  const deadline = Date.now() + (opts.timeoutMs ?? LEGACY_WAIT_TIMEOUT_MS);
  for (;;) {
    if (opts.signal?.aborted) return { kind: 'aborted' };
    if (await opts.isCovered()) return { kind: 'covered' };
    await legacySleep(tick, opts.signal);
    if (opts.signal?.aborted) return { kind: 'aborted' };
    if (Date.now() >= deadline) return { kind: 'timeout' };
  }
}
type WaitFn = (opts: LegacyWaitOpts) => Promise<LegacyWriteWaitOutcome>;
type NetQueryFn = typeof requestEffectiveNetwork;
let waitOverride: WaitFn | null = null;
let netOverride: NetQueryFn | null = null;
export function __setWriteGrantToolForTest(o: { wait?: WaitFn; net?: NetQueryFn } | null): void {
  waitOverride = o?.wait ?? null;
  netOverride = o?.net ?? null;
}

/** 从错误消息提取越界路径；非越界错误返回 null */
export function extractOutOfWsPath(errorMessage: string): string | null {
  const m = OUT_OF_WS.exec(errorMessage) ?? SYMLINK_ESCAPE.exec(errorMessage);
  return m?.[1] ?? null;
}

export async function runWithWriteGrant<T>(
  ctx: ToolContext,
  toolName: string,
  pathArg: string,
  op: () => Promise<T>,
): Promise<T | string> {
  const queryNet = netOverride ?? requestEffectiveNetwork;
  const doWait = waitOverride ?? legacyWaitForWriteGrant;
  for (let round = 0; round < WRITE_TOOL_MAX_ROUNDS; round += 1) {
    let rawPath: string | null = null;
    try {
      return await op();
    } catch (err) {
      // 自启动位置（设计 §5.3）：WorkspaceFS 写模式抛的类型化错误（或被包了一层的同文案）——
      // 授权卡放不开它，直接回提示
      if (isAutostartWriteDenied(err)) return PROTECTED_WRITE_HINT;
      const msg = err instanceof Error ? err.message : String(err);
      rawPath = extractOutOfWsPath(msg);
      if (rawPath === null) throw err; // 非越界错误不进门控
    }
    // 走到这里的一定是普通的越界路径：自启动位置已在上面被 catch 接住（工具的写意图预检与
    // WorkspaceFS 的写方法都是写模式，未被 extra 根覆盖时也抛类型化错误）——越界分支不再判。
    const dirs = normalizeGrantDirs([rawPath], os.homedir());
    // 哨兵门（internal-event.ts hasChildIpcChannel 同源）：宿主/测试进程不发
    if (process.env.MOMO_RUNTIME_CHILD === '1') {
      process.send?.({
        type: 'write-blocked-report',
        streamSessionId: ctx.streamSessionId,
        workspaceId: ctx.workspaceId,
        dirs,
        command: `${toolName} ${pathArg}`.slice(0, 200),
      });
    }
    const wait = await doWait({
      dirs,
      signal: ctx.abortSignal,
      isCovered: async () => {
        try {
          const eff = await queryNet(ctx.streamSessionId, ctx.workspaceId);
          // P1-3：子路径包含（授权父目录覆盖其下路径，与 OS 沙箱 subpath 语义对齐）
          return dirs.some((d) => isDirCovered(d, eff.extraDirs));
        } catch {
          return false;
        }
      },
    });
    if (wait.kind === 'aborted') {
      const e = new Error(`${toolName} 被中断`);
      e.name = 'AbortError';
      throw e;
    }
    if (wait.kind === 'denied') return formatWriteDeniedResult(dirs);
    if (wait.kind === 'timeout') return formatWriteTimeoutResult(dirs);
    // covered：刷新 extra 根（三层合成）→ 循环头重执行
    try {
      const eff = await queryNet(ctx.streamSessionId, ctx.workspaceId);
      ctx.wsFs.setExtraRootDirs(eff.extraDirs);
    } catch {
      // 刷新失败不阻断——下一轮越界会再走本 helper
    }
  }
  return await op(); // 末轮重执行：再越界则原始错误上抛（LLM 换方案或重发工具调用）
}
