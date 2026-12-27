// electron/src/main/sandbox/ipc.handlers.ts
// sandbox 命名空间 IPC（spec §6.5）：状态/重探测/装 bwrap/关提示卡。
// 设置读写走既有 settings:getGlobal/updateGlobal（不新增通道）。
// 2026-09-13 修订 B：ask 信任门下线——sandbox:answerNetworkTrust 应答通道与
// sandbox:notice 推送通道一并移除（无生产者也无消费者）。
import { spawn } from 'node:child_process';
import { ipcMain } from 'electron';
import { getDb } from '../storage/db';
import { logger } from '../logger';
import {
  getSandboxState,
  reprobeSandbox,
  type SandboxProbeState,
  type CmdRunner,
} from './probe';
import { getSandboxSettings, type NetworkPolicy } from './settings';
import { detectPackageManager } from './windows';
import { grantWriteDirs, revokeWriteDir, listWorkspaceGrants } from './write-grant';
import { clearSessionOpenGrant, listSessionOpenGrants } from './open-grant';
import { getSession } from '../storage/sessions/repo';
import {
  clearPendingOnDeny,
  clearPendingOnGrant,
  handleToolGateAnswer,
} from './write-blocked-emit';
import { broadcastWriteGrantDenied } from '../agent/runtime-registry';
import { setToolGateHandler, setHumanAnswerDelivery } from '../task/lifecycle-runs';
import { deliverHumanAnswer } from '../task/human-answer-inject';
import type { SandboxMode, SandboxOpenExternalPolicy, SandboxWritePolicy } from './types';
import { resolvePermissionToolGate } from './permissions/service';

export interface SandboxInfo {
  state: SandboxProbeState | null;
  settings: {
    mode: SandboxMode;
    networkPolicy: NetworkPolicy;
    writePolicy: SandboxWritePolicy;
    /** 打开外部应用策略（2026-12-24 设计 §5.1）：request=需要时询问 / always=始终允许 */
    openExternalPolicy: SandboxOpenExternalPolicy;
  };
  installCommand: string | null;
  bwrapPromptDismissed: boolean;
  winPolicyPromptDismissed: boolean;
  /** net-off 拦截提示卡是否已关闭（v2.4.x：agent bash 命令被沙箱断网拦截时的引导卡） */
  netPromptDismissed: boolean;
}

const KV_BWRAP = 'sandbox_bwrap_prompt_dismissed';
const KV_WINPOLICY = 'sandbox_win_policy_prompt_dismissed';
const KV_NETOFF = 'sandbox_net_prompt_dismissed';

/**
 * dismissPrompt 的 kind → kv_store key 映射表。
 * 改用查表保证新加 kind 时编译期友好 + 隔离 case 隔离（双侧契约锁一致）。
 * 2026-10-03：toolchain 键随事件驱动授权卡退役（写拦截卡不再用一次性 KV flag）。
 */
const PROMPT_KV: Record<'bwrap' | 'winPolicy' | 'netOff', string> = {
  bwrap: KV_BWRAP,
  winPolicy: KV_WINPOLICY,
  netOff: KV_NETOFF,
};

function readKvFlag(key: string): boolean {
  const row = getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value === '1';
}

export function buildInfo(): SandboxInfo {
  return {
    state: getSandboxState(),
    settings: getSandboxSettings(),
    installCommand: detectPackageManager().installCommand,
    bwrapPromptDismissed: readKvFlag(KV_BWRAP),
    winPolicyPromptDismissed: readKvFlag(KV_WINPOLICY),
    netPromptDismissed: readKvFlag(KV_NETOFF),
  };
}

/**
 * 装包专用 runner：pkexec 含 polkit 密码弹窗 + 包下载，秒~分钟级——120s 超时（探测用的
 * defaultRunner 是 2s，语义不同不可复用——否则首启一键安装必然被 2s SIGKILL 杀掉）。
 * 形态照抄 probe.ts 的 defaultRunner（spawn + 超时 SIGKILL + 4KB 截断），仅超时改为 120_000。
 */
const installRunner: CmdRunner = (cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 120_000);
    child.stdout?.on('data', (c: Buffer) => { if (out.length < 4096) out += c.toString('utf-8'); });
    child.stderr?.on('data', (c: Buffer) => { if (err.length < 4096) err += c.toString('utf-8'); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout: out, stderr: e.message }); });
  });

/**
 * pkexec 安装流（spec §6.3）：探测包管理器 → pkexec 装包。pkexec 缺失返回 ok:false。
 * 缺省 runner 用装包专用 installRunner（120s 超时，与 2s 探测语义分离）。
 * 签名保留可选注入参数——测试继续注入 fake runner。
 */
export async function installBwrapViaPkexec(
  runner: CmdRunner = installRunner,
): Promise<{ ok: boolean; output: string }> {
  const { manager } = detectPackageManager();
  if (!manager) {
    return { ok: false, output: '未识别的包管理器（支持 apt/dnf/pacman/zypper），请手动安装 bubblewrap' };
  }
  const installArgs =
    manager === 'apt' ? ['apt-get', 'install', '-y', 'bubblewrap']
    : manager === 'dnf' ? ['dnf', 'install', '-y', 'bubblewrap']
    : manager === 'pacman' ? ['pacman', '-S', '--noconfirm', 'bubblewrap']
    : ['zypper', '--non-interactive', 'install', 'bubblewrap'];
  const r = await runner('pkexec', installArgs);
  const ok = r.code === 0;
  logger.info('bwrap 安装流程结束', { manager, ok });
  return {
    ok,
    output: (r.stdout + '\n' + r.stderr).trim().slice(0, 2000) || (ok ? '安装成功' : '安装失败'),
  };
}

export function registerSandboxIpc(): void {
  // Task 13：写授权卡答复接线——answerHuman 的 tool_gate 分派（面板 / sweeper
  // 答复）→ 授权/拒绝原语。注册在主进程 IPC 装配点：write-blocked-emit 为子进程
  // 可达模块，不可顶层依赖 lifecycle-runs（runtime-child-electron-isolation 隔离锁）
  setToolGateHandler((rowId, answer) => resolvePermissionToolGate(rowId, answer) || handleToolGateAnswer(rowId, answer));
  // Task 14：question / manual_action 答复注入接线——answerHuman 的【人工答复】
  // 系统消息 + 会话投递（P1 Task 10：经 routeUserChat 注入分流，不再无条件开新
  // 回合）。lifecycle-runs 不可顶层依赖 human-answer-inject（重运行时
  // 网经 starter→tools 链成环，setToolGateHandler 同款注入器解法），此处装配注册
  setHumanAnswerDelivery(deliverHumanAnswer);
  ipcMain.handle('sandbox:getState', () => buildInfo());
  ipcMain.handle('sandbox:reprobe', async () => {
    await reprobeSandbox();
    return buildInfo();
  });
  ipcMain.handle('sandbox:installBwrap', () => installBwrapViaPkexec());
  ipcMain.handle('sandbox:dismissPrompt', (_e, kind: 'bwrap' | 'winPolicy' | 'netOff') => {
    const key = PROMPT_KV[kind];
    getDb()
      .prepare(
        `INSERT INTO kv_store (key, value, updated_at) VALUES (?, '1', datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')`,
      )
      .run(key);
  });
  /**
   * 通用写授权（spec 2026-10-03 §6.3）：授权卡三按钮的两档写入通道。scope 键控
   * KV 两键（session=单个聊天会话持久 / workspace=工作空间持久）；dirs 为卡上
   * 展示的归一目录（显示即所授）。载荷形状逐字段校验——防 scope 越界 / 空键
   * 串写其他实体。
   * 恢复路径唯一化（硬门控修订）：不注入【授权完成】唤醒消息——等待中的工具
   * 调用经等待循环 ≤2s 轮询 covered 原地重执行；旧注入与原地重执行并发会经
   * steer 诱发双重重试。载荷残留 resumeSessionId 一律忽略（契约已废弃）。
   */
  ipcMain.handle('sandbox:grantWrite', (_e, arg: unknown) => {
    const a = arg as { scope?: unknown; key?: unknown; dirs?: unknown };
    if (a.scope !== 'session' && a.scope !== 'workspace') throw new Error('scope 非法');
    if (typeof a.key !== 'string' || a.key === '') throw new Error('key 缺失');
    if (!Array.isArray(a.dirs) || a.dirs.some((d) => typeof d !== 'string')) throw new Error('dirs 非法');
    grantWriteDirs(a.scope, a.key, a.dirs);
    clearPendingOnGrant(a.scope, a.key, a.dirs as string[]);
    logger.info('写授权已授予', { scope: a.scope, key: a.key, count: a.dirs.length });
  });

  /**
   * 写授权拒绝（spec hard-gate §4.3）：卡「拒绝」/「X 关闭」→ 广播解除等待中的
   * 工具调用。无状态转发（匹配在子进程侧）；载荷校验风格照 grantWrite。
   */
  ipcMain.handle('sandbox:denyWrite', (_e, arg: unknown) => {
    handleDenyWrite(arg, broadcastWriteGrantDenied);
    // M2.1 T11：未决登记同步清除（sessionWaiting 信号恢复 false）
    const a = arg as { sessionId?: unknown; dirs?: unknown };
    if (Array.isArray(a.dirs) && a.dirs.every((d) => typeof d === 'string')) {
      const sid = typeof a.sessionId === 'string' ? a.sessionId : null;
      clearPendingOnDeny(sid, a.dirs as string[]);
    }
  });

  /** 设置页「已授权目录」列表（spec §8） */
  ipcMain.handle('sandbox:listWriteGrants', () => listWorkspaceGrants());

  /** 撤销单条（spec §8 设置页「已授权目录」） */
  ipcMain.handle('sandbox:revokeWrite', (_e, arg: unknown) => {
    const a = arg as { scope?: unknown; key?: unknown; dir?: unknown };
    if (a.scope !== 'session' && a.scope !== 'workspace') throw new Error('scope 非法');
    if (typeof a.key !== 'string' || a.key === '') throw new Error('key 缺失');
    if (typeof a.dir !== 'string') throw new Error('dir 缺失');
    revokeWriteDir(a.scope, a.key, a.dir);
    logger.info('写授权已撤销', { scope: a.scope, key: a.key });
  });

  /** 设置页「已允许的会话」列表（2026-12-24 打开外部应用设计 §5.6）：带会话标题，会话已不存在为 null */
  ipcMain.handle('sandbox:listOpenGrants', () =>
    listSessionOpenGrants().map((g) => ({
      sessionId: g.sessionId,
      title: getSession(g.sessionId)?.title ?? null,
      grantedAt: g.grantedAt,
    })),
  );

  /** 撤销某会话的「打开外部应用」授权（设计 §5.6；载荷形状校验照 revokeWrite） */
  ipcMain.handle('sandbox:revokeOpenGrant', (_e, arg: unknown) => {
    const a = (arg ?? {}) as { sessionId?: unknown };
    if (typeof a.sessionId !== 'string' || a.sessionId === '') throw new Error('sessionId 缺失');
    clearSessionOpenGrant(a.sessionId);
    logger.info('打开外部应用会话授权已撤销', { sessionId: a.sessionId });
  });
  logger.info('Sandbox IPC handlers 已注册');
}

/** sandbox:denyWrite 载荷处理（纯函数——ipcMain 壳的测试面） */
export function handleDenyWrite(
  arg: unknown,
  broadcast: (dirs: string[]) => void,
): void {
  const a = arg as { sessionId?: unknown; dirs?: unknown };
  if (a.sessionId !== null && typeof a.sessionId !== 'string') throw new Error('sessionId 非法');
  if (!Array.isArray(a.dirs) || a.dirs.some((d) => typeof d !== 'string')) throw new Error('dirs 非法');
  broadcast(a.dirs as string[]);
  logger.info('写授权已拒绝（广播解除等待）', { sessionId: a.sessionId, count: (a.dirs as string[]).length });
}
