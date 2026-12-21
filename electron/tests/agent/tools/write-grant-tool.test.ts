// electron/tests/agent/tools/write-grant-tool.test.ts
// 文件写工具的写授权硬门控包装（spec hard-gate §7）：越界捕获 → 上报 → 等待三态 →
// covered 刷新 extra 根重执行。等待/桥均注入替身（非 fork 环境桥不可达——IPC 边界替身）。
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runWithWriteGrant,
  extractOutOfWsPath,
  __setWriteGrantToolForTest,
} from '../../../src/main/agent/tools/write-grant-tool';
import { AutostartWriteError } from '../../../src/main/files/workspace-fs';
import { PROTECTED_WRITE_HINT } from '../../../src/main/agent/tools/sandbox-write-hint';
import { formatWriteDeniedResult } from '../../../src/main/agent/tools/write-grant-wait';
import type { ToolContext } from '../../../src/main/agent/tools/types';

const capturedSends: Array<Record<string, unknown>> = [];
const realSend = process.send;

beforeEach(() => {
  capturedSends.length = 0;
  Object.defineProperty(process, 'send', {
    value: (msg: unknown): boolean => {
      capturedSends.push(msg as Record<string, unknown>);
      return true;
    },
    configurable: true,
  });
});
afterEach(() => {
  Object.defineProperty(process, 'send', { value: realSend, configurable: true });
  __setWriteGrantToolForTest(null);
});

/** 最小 ctx（helper 仅触达 streamSessionId/workspaceId/wsFs/abortSignal 四字段） */
function mkCtx(wsFs?: { setExtraRootDirs: (d: string[]) => void }): ToolContext {
  return {
    streamSessionId: 'ss-tool',
    workspaceId: 'ws-tool',
    wsFs: wsFs ?? { setExtraRootDirs: vi.fn() },
  } as unknown as ToolContext;
}

const OUTSIDE = path.join('/', 'tmp', 'outside-dir', 'My File.txt'); // 带空格路径

function throwOutOfWs(): never {
  throw new Error(`路径越界: ${OUTSIDE} 不在 workspace 内`);
}

describe('extractOutOfWsPath（§7 regex 契约）', () => {
  it('越界文案提取完整路径（含空格不截断）', () => {
    expect(extractOutOfWsPath(`路径越界: ${OUTSIDE} 不在 workspace 内`)).toBe(OUTSIDE);
  });
  it('符号链接逃逸文案提取', () => {
    expect(extractOutOfWsPath(`符号链接逃逸: ${OUTSIDE}`)).toBe(OUTSIDE);
  });
  it('非越界错误 → null', () => {
    expect(extractOutOfWsPath('文件不存在: /x')).toBeNull();
    expect(extractOutOfWsPath('未知工具: foo')).toBeNull();
  });
});

describe('runWithWriteGrant（spec §7）', () => {
  it('op 成功 → 原样返回（零上报零等待）', async () => {
    const r = await runWithWriteGrant(mkCtx(), 'write_file', '/in/ws', async () => '文件已写入');
    expect(r).toBe('文件已写入');
    expect(capturedSends).toHaveLength(0);
  });

  it('非越界错误原样上抛（不进等待）', async () => {
    await expect(
      runWithWriteGrant(mkCtx(), 'write_file', '/x', async () => {
        throw new Error('文件不存在: /x');
      }),
    ).rejects.toThrow('文件不存在');
    expect(capturedSends).toHaveLength(0);
  });

  it('越界 → 上报 write-blocked-report（command=工具+路径）→ denied → 统一拒绝文案', async () => {
    __setWriteGrantToolForTest({ wait: async () => ({ kind: 'denied' as const }) });
    let calls = 0;
    const r = await runWithWriteGrant(mkCtx(), 'write_file', OUTSIDE, async () => {
      calls += 1;
      throwOutOfWs();
    });
    expect(calls).toBe(1); // denied 不重执行
    // dirs 形态取决于 normalizeGrantDirs 对不存在路径的上溯产物（/tmp → realpath）——锁前缀不锁值
    expect(r).toMatch(/^用户已拒绝授权（目录：.+）。请勿重试同一目标；如确需写入请与用户协商其他方案。$/);
    const report = capturedSends.find((m) => m.type === 'write-blocked-report') as
      | { dirs?: string[]; command?: string; streamSessionId?: string; workspaceId?: string }
      | undefined;
    expect(report).toBeDefined();
    expect(report?.streamSessionId).toBe('ss-tool');
    expect(report?.workspaceId).toBe('ws-tool');
    expect(report?.command).toBe(`write_file ${OUTSIDE}`);
  });

  it('越界 → covered → setExtraRootDirs(extraDirs 注入) → 重执行成功', async () => {
    const setExtra = vi.fn();
    __setWriteGrantToolForTest({
      net: async () => ({ netOn: false, extraDirs: ['/granted-root'], writePolicy: 'confined' }),
      wait: async () => ({ kind: 'covered' as const }),
    });
    let calls = 0;
    const r = await runWithWriteGrant(mkCtx({ setExtraRootDirs: setExtra }), 'write_file', OUTSIDE, async () => {
      calls += 1;
      if (calls === 1) throwOutOfWs();
      return '文件已写入';
    });
    expect(r).toBe('文件已写入');
    expect(calls).toBe(2);
    expect(setExtra).toHaveBeenCalledWith(['/granted-root']);
  });

  it('aborted → 抛 AbortError（穿透明既约定）', async () => {
    __setWriteGrantToolForTest({ wait: async () => ({ kind: 'aborted' as const }) });
    await expect(
      runWithWriteGrant(mkCtx(), 'write_file', OUTSIDE, async () => { throwOutOfWs(); }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('covered 后重执行仍越界（授权与目标不匹配）→ 轮次收敛：3 次等待后原始错误上抛（不无限循环）', async () => {
    __setWriteGrantToolForTest({
      net: async () => ({ netOn: false, extraDirs: [], writePolicy: 'confined' }),
      wait: async () => ({ kind: 'covered' as const }),
    });
    let calls = 0;
    await expect(
      runWithWriteGrant(mkCtx(), 'write_file', OUTSIDE, async () => {
        calls += 1;
        throwOutOfWs();
      }),
    ).rejects.toThrow('路径越界');
    expect(calls).toBe(4); // 3 轮等待 + 末轮重执行
  });
});

// === Task 4b（2026-12-21 裁定）：自启动位置没有授权卡出口（设计 §5.3）===
// 主路：WorkspaceFS 的写模式 assertInWorkspace 在写入之前抛类型化错误 AutostartWriteError，
// runWithWriteGrant 见到它直接回固定提示——不上报、不等待、不重执行。纯映射，不碰文件系统。
describe('runWithWriteGrant × AutostartWriteError（WorkspaceFS 写模式，Task 4b）', () => {
  it('自启动文件：不弹卡、不等待、不重执行，直接返回 PROTECTED_WRITE_HINT', async () => {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    let calls = 0;
    const r = await runWithWriteGrant(mkCtx(), 'write_file', '/h/.zshrc', async () => {
      calls += 1;
      throw new AutostartWriteError('/h/.zshrc');
    });
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0); // 不上报 write-blocked-report
    expect(calls).toBe(1); // 不重执行
  });

  it('LaunchAgents 目录形态同样不弹卡', async () => {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    let calls = 0;
    const r = await runWithWriteGrant(mkCtx(), 'write_file', '/h/Library/LaunchAgents/x.plist', async () => {
      calls += 1;
      throw new AutostartWriteError('/h/Library/LaunchAgents/x.plist');
    });
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(calls).toBe(1);
  });
});

// === Task 4b：越界分支里的同一判定——不是死代码 ===
// 文件工具在调写方法之前先有一道**读模式**的 assertInWorkspace（取 readTracker / 账本的键：
// file-tools 的 write_file / edit_file / mv、rm 经 toJournalRelPath、apply_patch 的路径校验循环），
// 未被 extra 根覆盖的自启动位置在那里就抛普通「路径越界」、到不了写模式的检查——所以提取出
// 越界路径之后还要判一次。相对路径按工作空间根解析（与 WorkspaceFS 同一基准）。
// HOME 指到临时目录：判定的归一会读文件系统，不依赖真实家目录里 .zshrc 的形态。
describe('runWithWriteGrant × 越界分支的自启动位置（读模式预检先抛普通越界的工具走这里）', () => {
  let origHome: string | undefined;
  let home: string;
  let wsDir: string;

  beforeAll(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wgt-home-')));
    wsDir = path.join(home, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    origHome = process.env.HOME;
    process.env.HOME = home; // 最后一步才改 env
  });
  afterAll(() => {
    try {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  function mkCtxWs(): ToolContext {
    return {
      streamSessionId: 'ss-tool',
      workspaceId: 'ws-tool',
      workspaceDir: wsDir,
      wsFs: { setExtraRootDirs: vi.fn() },
    } as unknown as ToolContext;
  }

  it('自启动文件（未被 extra 根覆盖）：读模式预检抛普通越界 → 仍回 PROTECTED_WRITE_HINT，不上报、不等待、不重执行', async () => {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    const target = path.join(home, '.zshrc');
    let calls = 0;
    const r = await runWithWriteGrant(mkCtxWs(), 'write_file', target, async () => {
      calls += 1;
      throw new Error(`路径越界: ${target} 不在 workspace 内`);
    });
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(calls).toBe(1);
  });

  it('LaunchAgents 目录形态（未被 extra 根覆盖）同样', async () => {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    const target = path.join(home, 'Library', 'LaunchAgents', 'x.plist');
    let calls = 0;
    const r = await runWithWriteGrant(mkCtxWs(), 'write_file', target, async () => {
      calls += 1;
      throw new Error(`路径越界: ${target} 不在 workspace 内`);
    });
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(calls).toBe(1);
  });

  // WorkspaceFS 报的是工具入参的原样路径（相对路径原样）——按工作空间根解析才判得成；
  // 按 process.cwd() 解析的话 ../.zshrc 落到别处、照常弹卡。
  it('相对路径 ../.zshrc：按工作空间根解析后同样判成自启动位置', async () => {
    const wait = vi.fn();
    __setWriteGrantToolForTest({ wait });
    let calls = 0;
    const r = await runWithWriteGrant(mkCtxWs(), 'write_file', '../.zshrc', async () => {
      calls += 1;
      throw new Error('路径越界: ../.zshrc 不在 workspace 内');
    });
    expect(r).toBe(PROTECTED_WRITE_HINT);
    expect(wait).not.toHaveBeenCalled();
    expect(capturedSends).toHaveLength(0);
    expect(calls).toBe(1);
  });

  it('普通越界路径行为不变：仍然弹卡等待授权', async () => {
    const wait = vi.fn(async () => ({ kind: 'denied' as const }));
    __setWriteGrantToolForTest({ wait });
    const target = path.join(home, 'Library', 'Caches', 'x');
    let calls = 0;
    const r = await runWithWriteGrant(mkCtxWs(), 'write_file', target, async () => {
      calls += 1;
      throw new Error(`路径越界: ${target} 不在 workspace 内`);
    });
    expect(r).toBe(formatWriteDeniedResult([path.join(home, 'Library')]));
    expect(wait).toHaveBeenCalledTimes(1);
    expect(calls).toBe(1); // denied 不重执行（既有语义）
    const report = capturedSends.find((m) => m.type === 'write-blocked-report');
    expect(report).toBeDefined();
    expect(report?.dirs).toEqual([path.join(home, 'Library')]);
  });
});
