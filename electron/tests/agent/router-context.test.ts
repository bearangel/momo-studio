// electron/tests/agent/router-context.test.ts
//
// 接线锁（momo-boundary-rules 第 4 条）：context 从 routeUserChat 注入 TaskConfig 与
// steer 分支——摘掉任何一跳的透传该锁必红。
//
// 保真度约定（momo-test-rules）：
//   - Mock 收窄到 runner 边界（结构子集，as never 构造）；路由/车道/expander 走真实实现
//   - setExpanderDeps 清空 skill 根 + workspace 目录解析——expander 走纯降级路径
//     （skill → '[skill 已不可用]' 占位、文件 → content=null），断言不依赖环境
//   - 车道（session-lane）是模块级内存态：beforeEach 清空防跨用例污染
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// mock electron：周期锚点写入触发 pushSessionMessage 时在测试环境静默降级
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: vi.fn() } }],
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

import {
  RouterService,
  INJECT_DEBOUNCE_MS,
  __resetCycleInjectForTest,
} from '../../src/main/agent/router-service';
import type { ExpandedContext } from '../../src/main/agent/runtime-config';
import { insertCycleAnchor } from '../../src/main/agent/cycle-state';
import { registerLane, __clearLaneForTest } from '../../src/main/agent/session-lane';
import { setExpanderDeps } from '../../src/main/im/context-expander';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';

function mkRunner(opts?: { steerResult?: boolean; alive?: boolean }) {
  return {
    executeTask: vi.fn().mockResolvedValue(undefined),
    steer: vi.fn().mockReturnValue(opts?.steerResult ?? true),
    abortStream: vi.fn(),
    notifyTaskReply: vi.fn(),
    ...(opts?.alive !== undefined ? { hasActiveForSession: vi.fn().mockReturnValue(opts.alive) } : {}),
  };
}

beforeAll(() => {
  setExpanderDeps({ skillRoots: [], workspaceDir: () => null });
});

afterAll(() => {
  setExpanderDeps({});
});

beforeEach(() => {
  __clearLaneForTest();
});

describe('routeUserChat context 接线', () => {
  it('executeTask 路径：TaskConfig 携带展开后的 ExpandedContext', async () => {
    const runner = mkRunner();
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    const ctx = { skills: [{ slug: 's', name: 'n' }], files: [] };
    await svc.routeUserChat({ sessionId: 's1', assignmentId: 'a1', body: 'hi', context: ctx });
    const task = runner.executeTask.mock.calls[0]![0];
    expect(task.context).toBeDefined();
    expect(task.context.skills[0]!.slug).toBe('s');
    expect(task.context.skills[0]!.body).toBe('[skill 已不可用]'); // 测试环境无 skill 根 → 降级占位
  });

  it('steer 路径：展开后 context 作为第 3 参下发', async () => {
    const runner = mkRunner();
    // 占道：先注册车道，再触发 steer 分流（kickoff=false 保持手输语义）
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    const ctx = { skills: [], files: [{ path: 'a.ts' }] };
    registerLane('s2', { taskId: null, streamSessionId: 'str-1', assignmentId: 'a1' }, { kickoff: false });
    await svc.routeUserChat({ sessionId: 's2', assignmentId: 'a1', body: '补充', context: ctx });
    // 2026-12-16 用户插话回应义务（R1）：a 步 steer 六参——第 6 参带 respond、
    // 第 4 / 5 参缺省
    expect(runner.steer).toHaveBeenCalledWith(
      'str-1',
      '补充',
      expect.objectContaining({ files: expect.any(Array) }),
      undefined,
      undefined,
      { respond: true },
    );
  });

  it('无 context 时 TaskConfig.context 为 undefined（向后兼容）', async () => {
    const runner = mkRunner();
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    await svc.routeUserChat({ sessionId: 's3', assignmentId: 'a1', body: 'hi' });
    const task = runner.executeTask.mock.calls[0]![0];
    expect(task.context).toBeUndefined();
  });
});

describe('周期合批合并 ExpandedContext（folders / sessions 透传）', () => {
  let tmpDbDir: string;
  let wsDir: string;
  let sessId: string;

  beforeEach(() => {
    vi.useFakeTimers();
    closeDb();
    tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-router-ctx-db-'));
    wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-router-ctx-ws-'));
    fs.mkdirSync(path.join(wsDir, 'dir-a'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'dir-b'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'dir-a/a.ts'), 'export const a = 1;');
    fs.writeFileSync(path.join(wsDir, 'dir-b/b.ts'), 'export const b = 2;');
    fs.writeFileSync(path.join(wsDir, 'root-1.ts'), 'export const r1 = 1;');
    fs.writeFileSync(path.join(wsDir, 'root-2.ts'), 'export const r2 = 2;');

    process.env.AP_USER_DATA_DIR = tmpDbDir;
    runMigrations();
    const db = getDb();
    db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws-1', 'T', ?, '@o')`).run(
      wsDir,
    );
    const sess = insertSession({ workspaceId: 'ws-1', title: 'cycle-ctx' });
    sessId = sess.id;
    insertCycleAnchor(sessId, []);

    __resetCycleInjectForTest();
    __clearLaneForTest();
    setExpanderDeps({
      skillRoots: [],
      workspaceDir: () => wsDir,
      sessionMeta: (id) => {
        if (id === 'ref-s1') {
          return {
            workspaceId: 'ws-1',
            title: '需求讨论',
            kind: 'chat',
            lastMessageAt: 1700000000000,
            memberNames: ['助手A'],
            messageCount: 4,
          };
        }
        if (id === 'ref-s2') {
          return {
            workspaceId: 'ws-1',
            title: '联调记录',
            kind: 'chat',
            lastMessageAt: 1700000001000,
            memberNames: ['助手B'],
            messageCount: 6,
          };
        }
        return null;
      },
    });
  });

  afterEach(() => {
    __resetCycleInjectForTest();
    __clearLaneForTest();
    vi.useRealTimers();
    closeDb();
    delete process.env.AP_USER_DATA_DIR;
    setExpanderDeps({ skillRoots: [], workspaceDir: () => null });
    fs.rmSync(tmpDbDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  });

  it('合批窗口内合并两条带不同 folders 与 sessions 的消息 → steer 载荷两份均保留', async () => {
    const runner = mkRunner({ steerResult: true, alive: true });
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    registerLane(sessId, { taskId: null, streamSessionId: 'ss-cycle-1', assignmentId: 'a1' });

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '先看目录A和需求讨论',
      context: {
        skills: [],
        files: [],
        folders: [{ path: 'dir-a' }],
        sessions: [{ sessionId: 'ref-s1', title: '需求讨论' }],
      },
    });
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '再看目录B和联调记录',
      context: {
        skills: [],
        files: [],
        folders: [{ path: 'dir-b' }],
        sessions: [{ sessionId: 'ref-s2', title: '联调记录' }],
      },
    });

    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    expect(runner.steer).toHaveBeenCalledTimes(1);
    const [streamId, body, merged, kind] = runner.steer.mock.calls[0] as [
      string,
      string,
      ExpandedContext | undefined,
      string,
    ];
    // 合批注入的 steer 形状（2026-12-16 R1，调用点矩阵第 4 行）：user_note +
    // 无 cycleEnded + 第 6 参带 respond
    expect(runner.steer).toHaveBeenCalledWith(
      'ss-cycle-1',
      body,
      merged,
      'user_note',
      undefined,
      { respond: true },
    );
    expect(streamId).toBe('ss-cycle-1');
    expect(kind).toBe('user_note');
    expect(body).toContain('先看目录A和需求讨论');
    expect(body).toContain('再看目录B和联调记录');
    expect(merged).toBeDefined();
    expect(merged!.folders?.map((f) => f.path)).toEqual(['dir-a', 'dir-b']);
    expect(merged!.folders?.[0]!.entries).toEqual(['a.ts']);
    expect(merged!.folders?.[1]!.entries).toEqual(['b.ts']);
    expect(merged!.sessions?.map((s) => s.sessionId)).toEqual(['ref-s1', 'ref-s2']);
    expect(merged!.sessions?.map((s) => s.title)).toEqual(['需求讨论', '联调记录']);
  });

  it('合批窗口到期 steer 失败回落派发新回合 → TaskConfig.context 同样保留合并后的 folders 与 sessions', async () => {
    const runner = mkRunner({ steerResult: false, alive: true });
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    registerLane(sessId, { taskId: null, streamSessionId: 'ss-cycle-fallback', assignmentId: 'a1' });

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '消息一',
      context: {
        skills: [],
        files: [],
        folders: [{ path: 'dir-a' }],
      },
    });
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '消息二',
      context: {
        skills: [],
        files: [],
        folders: [{ path: 'dir-b' }],
        sessions: [{ sessionId: 'ref-s2', title: '联调记录' }],
      },
    });

    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    expect(runner.steer).toHaveBeenCalledTimes(1);
    expect(runner.executeTask).toHaveBeenCalledTimes(1);
    const task = runner.executeTask.mock.calls[0]![0] as { context?: ExpandedContext };
    expect(task.context?.folders?.map((f) => f.path)).toEqual(['dir-a', 'dir-b']);
    expect(task.context?.sessions?.map((s) => s.sessionId)).toEqual(['ref-s2']);
  });

  it('合批窗口内合并两条无 folders/sessions 的消息 → 不携带空数组字段（与原形状兼容）', async () => {
    const runner = mkRunner({ steerResult: true, alive: true });
    const svc = new RouterService({
      runners: new Map([['a1', runner as never]]),
    } as never);
    registerLane(sessId, { taskId: null, streamSessionId: 'ss-cycle-nofolder', assignmentId: 'a1' });

    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '文件一',
      context: { skills: [], files: [{ path: 'root-1.ts' }] },
    });
    await svc.routeUserChat({
      sessionId: sessId,
      assignmentId: 'a1',
      body: '文件二',
      context: { skills: [], files: [{ path: 'root-2.ts' }] },
    });

    await vi.advanceTimersByTimeAsync(INJECT_DEBOUNCE_MS);

    expect(runner.steer).toHaveBeenCalledTimes(1);
    const merged = runner.steer.mock.calls[0]![2] as ExpandedContext | undefined;
    expect(merged).toBeDefined();
    expect(merged!.files.map((f) => f.path)).toEqual(['root-1.ts', 'root-2.ts']);
    expect(merged!.folders).toBeUndefined();
    expect(merged!.sessions).toBeUndefined();
  });
});
