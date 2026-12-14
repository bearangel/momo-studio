// electron/tests/files/file-index-manager.test.ts
//
// 后台文件索引宿主管理器 FileIndexManager 专项测试（spec §4.2.1 / §4.2.4 / §4.2.5 & 附录 A R3）：
// 1. 正常路由与同通道覆盖：searchNames 转发并返回 { hits, truncated, totalMatched, indexing }，
//    同 (workspaceId, channel) 新请求覆盖排队/在途旧请求，不同通道互不干扰；
// 2. LRU 与隔离：保留最近 2 个工作空间、切走即停 watcher（deactivate）、超限淘汰（dispose）、
//    disposeWorkspace 彻底清理；
// 3. 冷启等待：200ms 内就绪返回完整结果（indexing: false），超过 200ms 返回部分快照
//    （indexing: true）且构建完成后触发 onIndexReady(workspaceId)；rootOnly 不等待；
// 4. 熔断降级（Review Focus #5）：1 分钟内连崩 3 次自动熔断并降级到 WorkspaceFS.searchNamesWithMeta，
//    继续返回模糊跳词结果不抛错，超窗口不误熔断；
// 5. setFileIoMode('proxy') 同步通知 worker，收到 file-io:req 时按所属已注册工作空间做路径囚禁后
//    经 handleFileIoRequestMsg 回包 file-io:resp（越界 / symlink 逃逸 / 写操作一律 EBADREQ 拒绝）；
// 6. shutdown(1000) 正常关闭与超时 SIGKILL 强杀不悬挂；零 electron 静态依赖锁与 process.send 边界锁。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ForkOptions } from 'node:child_process';
import {
  COLD_WAIT_MS,
  FileIndexManager,
  MAX_CACHED_WORKSPACES,
  WORKER_CRASH_LIMIT,
  WORKER_CRASH_WINDOW_MS,
  __resetFileIndexManagerForTest,
  getFileIndexManager,
  type WorkerChildLike,
} from '../../src/main/files/index/file-index-manager';
import { createFileIndexWorkerController } from '../../src/main/files/index/file-index-worker';
import {
  isFolderManifestResult,
  type HostToWorkerMessage,
  type WorkerToHostMessage,
} from '../../src/main/files/index/file-index-protocol';
import { WorkspaceFileIndex } from '../../src/main/files/index/workspace-file-index';

type Listener = (...args: unknown[]) => void;

type WorkerChildEventMap = {
  message: (msg: unknown) => void;
  exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  error: (err: Error) => void;
};

/** 轻量级假子进程：仿真 ChildProcess 事件语义与收发队列 */
class FakeWorkerChild implements WorkerChildLike {
  readonly pid: number;
  connected = true;
  killed = false;
  exitCode: number | null = null;
  readonly sent: unknown[] = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(pid: number) {
    this.pid = pid;
  }

  on<K extends keyof WorkerChildEventMap>(event: K, listener: WorkerChildEventMap[K]): this;
  on(event: string, listener: Listener): this;
  on(event: string, listener: (...args: never[]) => void): this {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener as Listener);
    this.listeners.set(event, arr);
    return this;
  }

  once<K extends keyof WorkerChildEventMap>(event: K, listener: WorkerChildEventMap[K]): this;
  once(event: string, listener: Listener): this;
  once(event: string, listener: (...args: never[]) => void): this {
    const wrapped: Listener = (...args: unknown[]) => {
      this.off(event, wrapped);
      (listener as Listener)(...args);
    };
    return this.on(event, wrapped);
  }

  off(event: string, listener: Listener): this {
    const arr = this.listeners.get(event);
    if (!arr) return this;
    this.listeners.set(
      event,
      arr.filter((fn) => fn !== listener),
    );
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    const arr = this.listeners.get(event);
    if (!arr) return;
    for (const fn of [...arr]) {
      fn(...args);
    }
  }

  send(message: unknown): boolean {
    if (!this.connected) {
      throw new Error('IPC channel closed');
    }
    this.sent.push(message);
    return true;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }

  simulateExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.connected = false;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }

  simulateMessage(msg: unknown): void {
    this.emit('message', msg);
  }
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function put(root: string, relPath: string, content: string | Buffer = ''): string {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

describe('FileIndexManager', () => {
  let tmpRoot: string;
  const managers: FileIndexManager[] = [];

  function track(mgr: FileIndexManager): FileIndexManager {
    managers.push(mgr);
    return mgr;
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-fim-unit-'));
  });

  afterEach(async () => {
    // 先恢复真实定时器再等待收尾：用例中途失败时仍在途的 shutdown 定时器若留在假时钟下，
    // 下面的 shutdown(200) 永不落定，会把真实失败掩蔽成 afterEach 超时
    vi.useRealTimers();
    while (managers.length > 0) {
      const m = managers.pop()!;
      await m.shutdown(200);
    }
    await __resetFileIndexManagerForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('导出常量契约与单例复位行为', async () => {
    expect(MAX_CACHED_WORKSPACES).toBe(2);
    expect(COLD_WAIT_MS).toBe(200);
    expect(WORKER_CRASH_LIMIT).toBe(3);
    expect(WORKER_CRASH_WINDOW_MS).toBe(60_000);

    const a = getFileIndexManager();
    const b = getFileIndexManager();
    expect(a).toBe(b);
    await __resetFileIndexManagerForTest();
    const c = getFileIndexManager();
    expect(c).not.toBe(a);
  });

  it('1. 正常路由转发 searchNames，且同通道 (workspaceId, channel) 新请求覆盖排队旧请求', async () => {
    const children: FakeWorkerChild[] = [];
    const forkSpy = vi.fn((_entry: string, _args: readonly string[], _opts: ForkOptions) => {
      const child = new FakeWorkerChild(1000 + children.length);
      children.push(child);
      return child;
    });

    const mgr = track(new FileIndexManager({ forkImpl: forkSpy }));
    const wsDir = path.join(tmpRoot, 'ws1');
    fs.mkdirSync(wsDir, { recursive: true });

    // 启动中连发两条同通道请求 + 一条独立通道请求（尚未收到 worker-ready）
    mgr.activateWorkspace('ws-1', wsDir);
    const pOldMention = mgr.searchNames('ws-1', wsDir, 'old', {
      limit: 20,
      channel: 'mention',
      dirPrefix: 'src',
    });
    const pNewMention = mgr.searchNames('ws-1', wsDir, 'new', {
      limit: 50,
      channel: 'mention',
      dirPrefix: 'src',
    });
    const pFileTree = mgr.searchNames('ws-1', wsDir, 'tree', {
      limit: 100,
      channel: 'fileTree',
    });

    expect(forkSpy).toHaveBeenCalledTimes(1);
    const child = children[0]!;

    // 被覆盖的旧请求应安全落定（不悬挂、不抛错）
    const oldRes = await pOldMention;
    expect(oldRes).toEqual({ hits: [], truncated: false, totalMatched: 0, indexing: false });

    // 放行 worker-ready
    child.simulateMessage({ type: 'worker-ready' } satisfies WorkerToHostMessage);

    // 等待微任务刷新，检查发送给 worker 的搜索消息：old 已被跳过，仅发送 new 与 tree
    await vi.waitFor(() => {
      const searches = child.sent.filter(
        (m): m is Extract<HostToWorkerMessage, { type: 'search' }> =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'search',
      );
      expect(searches).toHaveLength(2);
    });

    const searchMsgs = child.sent.filter(
      (m): m is Extract<HostToWorkerMessage, { type: 'search' }> =>
        typeof m === 'object' && m !== null && (m as { type?: string }).type === 'search',
    );
    const newMsg = searchMsgs.find((m) => m.channel === 'mention')!;
    const treeMsg = searchMsgs.find((m) => m.channel === 'fileTree')!;

    expect(newMsg.query).toBe('new');
    expect(newMsg.limit).toBe(50);
    expect(newMsg.dirPrefix).toBe('src');
    expect(treeMsg.query).toBe('tree');
    expect(treeMsg.limit).toBe(100);

    // 回包验证完整字段透传
    child.simulateMessage({
      type: 'search-result',
      requestId: newMsg.requestId,
      ok: true,
      result: {
        hits: [{ path: 'src/new.ts', isDirectory: false }],
        truncated: false,
        totalMatched: 7,
        indexing: false,
      },
    } satisfies WorkerToHostMessage);
    child.simulateMessage({
      type: 'search-result',
      requestId: treeMsg.requestId,
      ok: true,
      result: {
        hits: [{ path: 'docs/tree.md', isDirectory: false }],
        truncated: true,
        totalMatched: 205,
        indexing: false,
      },
    } satisfies WorkerToHostMessage);

    await expect(pNewMention).resolves.toEqual({
      hits: [{ path: 'src/new.ts', isDirectory: false }],
      truncated: false,
      totalMatched: 7,
      indexing: false,
    });
    await expect(pFileTree).resolves.toEqual({
      hits: [{ path: 'docs/tree.md', isDirectory: false }],
      truncated: true,
      totalMatched: 205,
      indexing: false,
    });

    // 在途覆盖：worker 已收到 reqA，未回包时又发同通道 reqB → reqA 被覆盖安全落定，reqB 正常拿到结果
    const pInFlightA = mgr.searchNames('ws-1', wsDir, 'alpha', { channel: 'mention' });
    const pInFlightB = mgr.searchNames('ws-1', wsDir, 'beta', { channel: 'mention' });
    await expect(pInFlightA).resolves.toEqual({
      hits: [],
      truncated: false,
      totalMatched: 0,
      indexing: false,
    });

    const latestMentionMsg = child.sent
      .filter(
        (m): m is Extract<HostToWorkerMessage, { type: 'search' }> =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'search',
      )
      .find((m) => m.query === 'beta')!;
    expect(latestMentionMsg).toBeDefined();

    child.simulateMessage({
      type: 'search-result',
      requestId: latestMentionMsg.requestId,
      ok: true,
      result: {
        hits: [{ path: 'src/beta.ts', isDirectory: false }],
        truncated: false,
        totalMatched: 1,
        indexing: false,
      },
    } satisfies WorkerToHostMessage);
    await expect(pInFlightB).resolves.toEqual({
      hits: [{ path: 'src/beta.ts', isDirectory: false }],
      truncated: false,
      totalMatched: 1,
      indexing: false,
    });
  });

  it('2. LRU 缓存上限 2：切走旧工作空间立即停 watcher，第 3 个淘汰最旧者，disposeWorkspace 清理状态', async () => {
    const children: FakeWorkerChild[] = [];
    const mgr = track(
      new FileIndexManager({
        forkImpl: () => {
          const c = new FakeWorkerChild(2000 + children.length);
          children.push(c);
          return c;
        },
      }),
    );

    const d1 = path.join(tmpRoot, 'ws1');
    const d2 = path.join(tmpRoot, 'ws2');
    const d3 = path.join(tmpRoot, 'ws3');
    fs.mkdirSync(d1, { recursive: true });
    fs.mkdirSync(d2, { recursive: true });
    fs.mkdirSync(d3, { recursive: true });

    // 激活 ws-1 并就绪 worker
    mgr.activateWorkspace('ws-1', d1);
    const child = children[0]!;
    child.simulateMessage({ type: 'worker-ready' } satisfies WorkerToHostMessage);

    await vi.waitFor(() => {
      expect(child.sent).toContainEqual({
        type: 'activate',
        workspaceId: 'ws-1',
        rootDir: path.resolve(d1),
      });
    });

    child.sent.length = 0;

    // 切到 ws-2：应立即停 ws-1 的 watcher（deactivate），不 dispose ws-1
    mgr.activateWorkspace('ws-2', d2);
    expect(child.sent).toEqual([
      { type: 'deactivate', workspaceId: 'ws-1' },
      { type: 'activate', workspaceId: 'ws-2', rootDir: path.resolve(d2) },
    ]);

    child.sent.length = 0;

    // 切到 ws-3：应立即停 ws-2 的 watcher（deactivate），并按 LRU 淘汰 ws-1（dispose）
    mgr.activateWorkspace('ws-3', d3);
    expect(child.sent).toEqual([
      { type: 'deactivate', workspaceId: 'ws-2' },
      { type: 'dispose', workspaceId: 'ws-1' },
      { type: 'activate', workspaceId: 'ws-3', rootDir: path.resolve(d3) },
    ]);

    child.sent.length = 0;

    // 切回已缓存的 ws-2：停 ws-3 的 watcher，直接重激活 ws-2（不触发淘汰）
    mgr.activateWorkspace('ws-2', d2);
    expect(child.sent).toEqual([
      { type: 'deactivate', workspaceId: 'ws-3' },
      { type: 'activate', workspaceId: 'ws-2', rootDir: path.resolve(d2) },
    ]);

    child.sent.length = 0;

    // disposeWorkspace('ws-2')：通知 worker 销毁并清理状态，随后 listFolderManifest 直接返回 null
    mgr.disposeWorkspace('ws-2');
    expect(child.sent).toEqual([{ type: 'dispose', workspaceId: 'ws-2' }]);
    await expect(mgr.listFolderManifest('ws-2', 'src', 50)).resolves.toBeNull();
  });

  it('3. 冷启等待：200ms 内就绪直返完整结果（indexing: false）；超时返回部分快照（indexing: true）并触发 onIndexReady', async () => {
    const wsFast = path.join(tmpRoot, 'ws-fast');
    const wsSlow = path.join(tmpRoot, 'ws-slow');
    put(wsFast, 'src/fast-target.ts', 'export const a = 1;');
    put(wsSlow, 'a-early/early-file.ts', 'early');
    put(wsSlow, 'b-slow/.gitignore', '62142365DA00260100000001452D536166654E65740000004C4F434B');
    put(wsSlow, 'b-slow/late-file.ts', 'late');

    // 用真实的密文头触发 slow 目录读取进入可控延迟门，精确仿真超过 200ms 的冷启动扫描
    const cipherHead = Buffer.from(
      '62142365DA00260100000001452D536166654E65740000004C4F434B',
      'hex',
    );
    put(wsSlow, 'b-slow/.gitignore', cipherHead);
    const slowGateEntered = createDeferred<void>();
    const slowGateRelease = createDeferred<Buffer | null>();

    // 用真实 FileIndexWorkerController 接在内存双工 FakeWorkerChild 上，验证真实 200ms 冷启竞态
    const mgr = track(
      new FileIndexManager({
        coldWaitMs: COLD_WAIT_MS,
        forkImpl: (_entry, _args, _opts) => {
          const child = new FakeWorkerChild(3001);
          const controller = createFileIndexWorkerController({
            initialFileIoMode: 'proxy',
            send: (msg) => {
              queueMicrotask(() => child.simulateMessage(msg));
            },
            readFileViaBridge: async (absPath) => {
              if (absPath.includes('b-slow')) {
                slowGateEntered.resolve();
                const res = await slowGateRelease.promise;
                if (res === null) throw new Error('skipped');
                return res;
              }
              return Buffer.from('', 'utf-8');
            },
            createIndex: (rootDir, opts) =>
              new WorkspaceFileIndex(rootDir, {
                ...opts,
                enableWatch: false,
              }),
            exit: () => {
              child.simulateExit(0, null);
            },
          });

          const origSend = child.send.bind(child);
          child.send = (msg: unknown) => {
            origSend(msg);
            queueMicrotask(() => controller.handleMessage(msg));
            return true;
          };

          queueMicrotask(() => child.simulateMessage({ type: 'worker-ready' }));
          return child;
        },
      }),
    );

    const readyEvents: string[] = [];
    const unsubscribe = mgr.onIndexReady((wsId) => {
      readyEvents.push(wsId);
    });

    // 场景 A：快仓在 200ms 内完成扫描 → 直接返回完整结果（indexing: false）
    mgr.activateWorkspace('ws-fast', wsFast);
    const fastRes = await mgr.searchNames('ws-fast', wsFast, 'fasttgt', { channel: 'mention' });
    expect(fastRes.indexing).toBe(false);
    expect(fastRes.hits.map((h) => h.path)).toEqual(['src/fast-target.ts']);
    expect(fastRes.totalMatched).toBe(1);
    await vi.waitFor(() => expect(readyEvents).toContain('ws-fast'));

    // 场景 B：慢仓卡在超过 200ms 的首次扫描 → 冷启等待超时后返回部分快照（indexing: true）
    mgr.activateWorkspace('ws-slow', wsSlow);
    await slowGateEntered.promise;

    // rootOnly: true 不等待 200ms，立即返回根层结果且 indexing: false
    const t0 = Date.now();
    const rootRes = await mgr.searchNames('ws-slow', wsSlow, '', {
      rootOnly: true,
      limit: 8,
      channel: 'root',
    });
    expect(Date.now() - t0).toBeLessThan(150);
    expect(rootRes.indexing).toBe(false);
    expect(rootRes.hits.map((h) => h.path)).toContain('a-early');
    expect(rootRes.hits.map((h) => h.path)).toContain('b-slow');

    // 常规搜索等待最多 200ms 后返回当前部分快照（indexing: true）
    const partialRes = await mgr.searchNames('ws-slow', wsSlow, 'early', { channel: 'mention' });
    expect(partialRes.indexing).toBe(true);
    expect(partialRes.hits.map((h) => h.path)).toContain('a-early/early-file.ts');
    expect(readyEvents).not.toContain('ws-slow');

    // 放行慢目录扫描 → 触发 onIndexReady('ws-slow')，再查变为完整就绪结果（indexing: false）
    slowGateRelease.resolve(Buffer.from('*.ignored\n', 'utf-8'));
    await vi.waitFor(() => expect(readyEvents).toContain('ws-slow'));

    const fullRes = await mgr.searchNames('ws-slow', wsSlow, 'late', { channel: 'mention' });
    expect(fullRes.indexing).toBe(false);
    expect(fullRes.hits.map((h) => h.path)).toEqual(['b-slow/late-file.ts']);

    // 取消订阅后不再收到事件
    unsubscribe();
    expect(readyEvents).toEqual(['ws-fast', 'ws-slow']);
  });

  it('4. 熔断降级（Review Focus #5）：1 分钟内连崩 3 次自动熔断并降级到 WorkspaceFS.searchNamesWithMeta，仍支持模糊跳词', async () => {
    const wsDir = path.join(tmpRoot, 'ws-fallback');
    put(wsDir, '.gitignore', '*.bak\n');
    put(wsDir, 'backend/src/OrderService.java', 'class OrderService {}');
    put(wsDir, 'backend/target/OrderService.class', 'bytecode');
    put(wsDir, 'backend/src/OrderService.bak', 'backup');
    put(wsDir, '需求文档/ERP 二期/采购单审批接口.md', '# spec');

    let fakeNow = 1_000_000;
    const children: FakeWorkerChild[] = [];
    const forkSpy = vi.fn(() => {
      const child = new FakeWorkerChild(4000 + children.length);
      children.push(child);
      // 模拟每次 fork 后立即在握手期崩溃（或请求期崩溃）
      queueMicrotask(() => {
        if (children.length <= 2) {
          // 前 2 次：先 ready，再在收到 search 时崩溃
          child.simulateMessage({ type: 'worker-ready' });
        } else {
          // 第 3 次：握手完成前直接异常退出
          child.simulateExit(1, null);
        }
      });
      const origSend = child.send.bind(child);
      child.send = (msg: unknown) => {
        origSend(msg);
        if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'search') {
          queueMicrotask(() => child.simulateExit(1, null));
        }
        return true;
      };
      return child;
    });

    const mgr = track(
      new FileIndexManager({
        forkImpl: forkSpy,
        now: () => fakeNow,
      }),
    );

    // 崩溃 1、2、3 全部在 60s 窗口内：每次搜索均自动降级且不抛错
    const r1 = await mgr.searchNames('ws-fb', wsDir, 'ordsvc', { channel: 'mention' });
    expect(r1.hits.map((h) => h.path)).toEqual(['backend/src/OrderService.java']);
    expect(r1.totalMatched).toBe(1);
    expect(r1.indexing).toBe(false);

    fakeNow += 5_000;
    const r2 = await mgr.searchNames('ws-fb', wsDir, '采购审批', { channel: 'mention' });
    expect(r2.hits.map((h) => h.path)).toEqual(['需求文档/ERP 二期/采购单审批接口.md']);
    expect(r2.totalMatched).toBe(1);

    fakeNow += 5_000;
    const r3 = await mgr.searchNames('ws-fb', wsDir, 'ordsvc', { channel: 'mention' });
    expect(r3.hits.map((h) => h.path)).toEqual(['backend/src/OrderService.java']);
    expect(forkSpy).toHaveBeenCalledTimes(3);
    expect(mgr.isCircuitBroken()).toBe(true);

    // 第 4 次及后续调用：已熔断，不再 fork 子进程，直走 WorkspaceFS.searchNamesWithMeta
    fakeNow += 1_000;
    const r4 = await mgr.searchNames('ws-fb', wsDir, 'be/ordsvc', { channel: 'mention' });
    expect(forkSpy).toHaveBeenCalledTimes(3);
    expect(r4.hits.map((h) => h.path)).toEqual(['backend/src/OrderService.java']);
    expect(r4.totalMatched).toBe(1);
    expect(r4.truncated).toBe(false);
    expect(r4.indexing).toBe(false);

    // 熔断态 listFolderManifest 返回 null 且不 fork
    await expect(mgr.listFolderManifest('ws-fb', 'backend', 50)).resolves.toBeNull();
    expect(forkSpy).toHaveBeenCalledTimes(3);
  });

  it('4b. 崩溃间隔超过 60s 滑窗时不误触发熔断', async () => {
    const wsDir = path.join(tmpRoot, 'ws-window');
    put(wsDir, 'a.ts', '');

    let fakeNow = 2_000_000;
    const children: FakeWorkerChild[] = [];
    const forkSpy = vi.fn(() => {
      const child = new FakeWorkerChild(4500 + children.length);
      children.push(child);
      queueMicrotask(() => child.simulateExit(1, null));
      return child;
    });

    const mgr = track(
      new FileIndexManager({
        forkImpl: forkSpy,
        now: () => fakeNow,
      }),
    );

    await mgr.searchNames('ws-w', wsDir, 'a');
    fakeNow += 30_000;
    await mgr.searchNames('ws-w', wsDir, 'a');
    // 跳过 40s，第 1 次崩溃已落出 60s 滑窗（仅剩 2 次），不应熔断
    fakeNow += 40_000;
    await mgr.searchNames('ws-w', wsDir, 'a');

    expect(forkSpy).toHaveBeenCalledTimes(3);
    expect(mgr.isCircuitBroken()).toBe(false);

    // 下一次请求仍会尝试重启（第 4 次 fork），若再崩才凑齐窗口内 3 次并熔断
    fakeNow += 1_000;
    await mgr.searchNames('ws-w', wsDir, 'a');
    expect(forkSpy).toHaveBeenCalledTimes(4);
    expect(mgr.isCircuitBroken()).toBe(true);
  });

  it('4c. 瞬态降级主进程 BFS 在途时，同通道新请求路由到 worker 立即中止旧降级 signal（异通道不受影响）', async () => {
    const wsDir = path.join(tmpRoot, 'ws-abort-fb');
    put(wsDir, 'src/OrderService.ts', 'export class OrderService {}');

    const children: FakeWorkerChild[] = [];
    let forkCount = 0;
    const fallbackSignals = new Map<string, AbortSignal>();
    const fallbackResolvers = new Map<string, () => void>();

    const mgr = track(
      new FileIndexManager({
        forkImpl: () => {
          forkCount++;
          const child = new FakeWorkerChild(4800 + forkCount);
          children.push(child);
          if (forkCount === 1) {
            // 第 1 次 worker 瞬态崩溃 → 触发单次主进程降级扫描（未达 3 次不熔断）
            queueMicrotask(() => child.simulateExit(1, null));
          } else {
            // 第 2 次 worker 正常就绪并响应搜索
            const origSend = child.send.bind(child);
            child.send = (msg: unknown) => {
              origSend(msg);
              if (typeof msg === 'object' && msg !== null) {
                const m = msg as { type?: string; requestId?: string };
                if (m.type === 'search' && typeof m.requestId === 'string') {
                  queueMicrotask(() => {
                    child.simulateMessage({
                      type: 'search-result',
                      requestId: m.requestId,
                      ok: true,
                      result: {
                        hits: [{ path: 'src/OrderService.ts', isDirectory: false }],
                        truncated: false,
                        totalMatched: 1,
                        indexing: false,
                      },
                    });
                  });
                }
              }
              return true;
            };
            queueMicrotask(() => child.simulateMessage({ type: 'worker-ready' }));
          }
          return child;
        },
        fallbackSearch: (_root, query, _opts, signal) => {
          if (signal) fallbackSignals.set(query, signal);
          return new Promise((resolve) => {
            fallbackResolvers.set(query, () =>
              resolve({
                hits: [{ path: `stale-${query}.ts`, isDirectory: false }],
                truncated: false,
                totalMatched: 1,
                indexing: false,
              }),
            );
          });
        },
      }),
    );

    // 1. mention 通道请求进入瞬态降级 BFS 并挂起
    const pMentionFallback = mgr.searchNames('ws-ab', wsDir, 'first', { channel: 'mention' });
    await vi.waitFor(() => expect(fallbackSignals.has('first')).toBe(true));
    const firstSignal = fallbackSignals.get('first')!;
    expect(firstSignal.aborted).toBe(false);
    expect(mgr.isCircuitBroken()).toBe(false);

    // 2. 异通道 fileTree 请求不中止 mention 通道的降级 signal
    const pOtherChannel = mgr.searchNames('ws-ab', wsDir, 'other', { channel: 'fileTree' });
    const otherRes = await pOtherChannel;
    expect(otherRes.hits.map((h) => h.path)).toEqual(['src/OrderService.ts']);
    expect(firstSignal.aborted).toBe(false);

    // 3. 同通道 mention 新请求直接路由到已就绪的 worker → 必须立刻 abort 在途的 mention 降级 signal
    const pMentionFresh = mgr.searchNames('ws-ab', wsDir, 'second', { channel: 'mention' });
    expect(firstSignal.aborted).toBe(true);

    // 放行旧降级 Promise：应被序号门控丢弃返回空结果，新请求正常返回 worker 命中
    fallbackResolvers.get('first')?.();
    const [staleRes, freshRes] = await Promise.all([pMentionFallback, pMentionFresh]);
    expect(staleRes.hits).toEqual([]);
    expect(freshRes.hits.map((h) => h.path)).toEqual(['src/OrderService.ts']);
  });

  it('5. setFileIoMode("proxy") 同步通知 worker，file-io:req 严格按所属已注册工作空间囚禁校验', async () => {
    const wsDir = path.join(tmpRoot, 'ws-sec');
    const outsideDir = path.join(tmpRoot, 'outside-sec');
    const insideFile = put(wsDir, '.gitignore', 'ignored.tmp\n');
    const outsideFile = put(outsideDir, 'secret.txt', 'top-secret');
    const escapeLink = path.join(wsDir, 'escape-link');
    fs.symlinkSync(outsideFile, escapeLink);

    const readFileSpy = vi.fn(async (p: string) => Buffer.from(`decrypted:${path.basename(p)}`));
    const writeFileSpy = vi.fn(async () => undefined);
    const readFilesSpy = vi.fn(async (ps: string[]) => ps.map(() => Buffer.from('many')));

    const children: FakeWorkerChild[] = [];
    const forkOptsSeen: ForkOptions[] = [];
    const mgr = track(
      new FileIndexManager({
        forkImpl: (_entry, _args, opts) => {
          forkOptsSeen.push(opts);
          const child = new FakeWorkerChild(5000 + children.length);
          children.push(child);
          return child;
        },
        fileIoService: {
          readFile: readFileSpy,
          writeFile: writeFileSpy,
          readFiles: readFilesSpy,
        },
      }),
    );

    mgr.activateWorkspace('ws-sec', wsDir);
    const child = children[0]!;
    child.simulateMessage({ type: 'worker-ready' } satisfies WorkerToHostMessage);

    // 切换为 proxy 模式，同步通知已存活 worker
    mgr.setFileIoMode('proxy');
    expect(child.sent).toContainEqual({ type: 'set-file-io-mode', mode: 'proxy' });

    child.sent.length = 0;

    // 5a. 合法工作空间内路径（含 realpath 形态）→ 放行调 fileIoService 并回包 file-io:resp
    const realInsideFile = fs.realpathSync(insideFile);
    child.simulateMessage({
      type: 'file-io:req',
      requestId: 'req-ok',
      op: 'read',
      path: realInsideFile,
    });
    await vi.waitFor(() => {
      expect(child.sent).toContainEqual(
        expect.objectContaining({
          type: 'file-io:resp',
          requestId: 'req-ok',
          ok: true,
        }),
      );
    });
    const okResp = child.sent.find(
      (m) => typeof m === 'object' && m !== null && (m as { requestId?: string }).requestId === 'req-ok',
    ) as { dataBase64: string };
    expect(Buffer.from(okResp.dataBase64, 'base64').toString('utf-8')).toBe('decrypted:.gitignore');
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 5b. 越界路径（不在任何已注册工作空间内）→ 直接 EBADREQ，绝不触碰 fileIoService
    child.simulateMessage({
      type: 'file-io:req',
      requestId: 'req-outside',
      op: 'read',
      path: outsideFile,
    });
    await vi.waitFor(() => {
      expect(child.sent).toContainEqual(
        expect.objectContaining({
          type: 'file-io:resp',
          requestId: 'req-outside',
          ok: false,
          error: expect.objectContaining({ code: 'EBADREQ' }),
        }),
      );
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 5c. 工作空间内符号链接指向工作空间外（M1 防线）→ EBADREQ，绝不触碰 fileIoService
    child.simulateMessage({
      type: 'file-io:req',
      requestId: 'req-symlink',
      op: 'read',
      path: escapeLink,
    });
    await vi.waitFor(() => {
      expect(child.sent).toContainEqual(
        expect.objectContaining({
          type: 'file-io:resp',
          requestId: 'req-symlink',
          ok: false,
          error: expect.objectContaining({ code: 'EBADREQ' }),
        }),
      );
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 5d. 只读索引子进程发起 write 请求 → EBADREQ，绝不触碰 writeFile
    child.simulateMessage({
      type: 'file-io:req',
      requestId: 'req-write',
      op: 'write',
      path: insideFile,
      dataBase64: Buffer.from('evil').toString('base64'),
    });
    await vi.waitFor(() => {
      expect(child.sent).toContainEqual(
        expect.objectContaining({
          type: 'file-io:resp',
          requestId: 'req-write',
          ok: false,
          error: expect.objectContaining({ code: 'EBADREQ' }),
        }),
      );
    });
    expect(writeFileSpy).not.toHaveBeenCalled();

    // 5e. 销毁工作空间后再次读取原路径 → 无宿主归属，直接 EBADREQ
    mgr.disposeWorkspace('ws-sec');
    child.simulateMessage({
      type: 'file-io:req',
      requestId: 'req-after-dispose',
      op: 'read',
      path: realInsideFile,
    });
    await vi.waitFor(() => {
      expect(child.sent).toContainEqual(
        expect.objectContaining({
          type: 'file-io:resp',
          requestId: 'req-after-dispose',
          ok: false,
          error: expect.objectContaining({ code: 'EBADREQ' }),
        }),
      );
    });
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });

  it('6. shutdown(1000)：正常退出不发 SIGKILL，超时无响应时发 SIGKILL 绝不悬挂', async () => {
    // 6a. 正常响应 shutdown 退出
    const normalChildren: FakeWorkerChild[] = [];
    const mgrNormal = track(
      new FileIndexManager({
        forkImpl: () => {
          const child = new FakeWorkerChild(6001);
          normalChildren.push(child);
          const origSend = child.send.bind(child);
          child.send = (msg: unknown) => {
            origSend(msg);
            if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'shutdown') {
              queueMicrotask(() => child.simulateExit(0, null));
            }
            return true;
          };
          return child;
        },
      }),
    );

    const d = path.join(tmpRoot, 'ws-shut');
    fs.mkdirSync(d, { recursive: true });
    mgrNormal.activateWorkspace('ws-shut', d);
    normalChildren[0]!.simulateMessage({ type: 'worker-ready' });

    await mgrNormal.shutdown(1000);
    expect(normalChildren[0]!.sent).toContainEqual({ type: 'shutdown' });
    expect(normalChildren[0]!.killSignals).toEqual([]);
    // 正常退出后 finish() 已清空 shuttingDownChild，后续 forceKill() 应为幂等 no-op
    mgrNormal.forceKill();
    expect(normalChildren[0]!.killSignals).toEqual([]);

    // 6b. 挂死子进程忽略 shutdown → 超时后 SIGKILL 且 shutdown 按时 resolve
    vi.useFakeTimers();
    const hungChildren: FakeWorkerChild[] = [];
    const mgrHung = track(
      new FileIndexManager({
        forkImpl: () => {
          const child = new FakeWorkerChild(6002);
          hungChildren.push(child);
          return child;
        },
      }),
    );

    mgrHung.activateWorkspace('ws-hung', d);
    hungChildren[0]!.simulateMessage({ type: 'worker-ready' });

    let resolved = false;
    const shutPromise = mgrHung.shutdown(1000).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(resolved).toBe(false);
    expect(hungChildren[0]!.killSignals).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await shutPromise;
    expect(resolved).toBe(true);
    expect(hungChildren[0]!.killSignals).toEqual(['SIGKILL']);
  });

  it('6b. shutdown(1000) 在途时调用同步 forceKill()：立即 SIGKILL 正在退出的子进程、清定时器并落定 shutdown Promise', async () => {
    vi.useFakeTimers();
    const children: FakeWorkerChild[] = [];
    const mgr = track(
      new FileIndexManager({
        forkImpl: () => {
          const child = new FakeWorkerChild(6003);
          children.push(child);
          return child;
        },
      }),
    );

    const d = path.join(tmpRoot, 'ws-shut-force');
    fs.mkdirSync(d, { recursive: true });
    mgr.activateWorkspace('ws-shut-force', d);
    const child = children[0]!;
    child.simulateMessage({ type: 'worker-ready' });

    // 启动 shutdown(1000)：子进程忽略 shutdown 消息尚未退出，尚在 1000ms 等待窗口内
    let shutdownSettled = false;
    const shutPromise = mgr.shutdown(1000).then(() => {
      shutdownSettled = true;
    });

    await vi.advanceTimersByTimeAsync(200);
    expect(shutdownSettled).toBe(false);
    expect(child.sent).toContainEqual({ type: 'shutdown' });
    expect(child.killSignals).toEqual([]);

    // 模拟 quit-sequence 总预算先于 shutdown(1000) 到期，exitNow 同步调用 forceKill()
    mgr.forceKill();
    expect(child.killSignals).toEqual(['SIGKILL']);

    // shutdown Promise 应已立即落定（无需再等剩余 800ms），且原定时器已清理不触发第二次 SIGKILL
    await shutPromise;
    expect(shutdownSettled).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    expect(child.killSignals).toEqual(['SIGKILL']);

    // 幂等再调 forceKill() 不再重复发 SIGKILL
    mgr.forceKill();
    expect(child.killSignals).toEqual(['SIGKILL']);
  });

  it('7. 握手超时强杀不重复记崩溃；畸形回包安全降级；陈旧子进程迟到 file-io:req 被丢弃；forceKill 同步收尾', async () => {
    const wsDir = path.join(tmpRoot, 'ws-edge');
    const insideFile = put(wsDir, 'src/OrderCtrl.ts', 'export class OrderCtrl {}');

    // 7a. 握手超时：强杀后即便紧跟着触发 exit，也只记 1 次崩溃
    vi.useFakeTimers();
    const timeoutChildren: FakeWorkerChild[] = [];
    const fakeNow = 5_000_000;
    const mgrTimeout = track(
      new FileIndexManager({
        readyTimeoutMs: 100,
        now: () => fakeNow,
        forkImpl: () => {
          const child = new FakeWorkerChild(7000 + timeoutChildren.length);
          timeoutChildren.push(child);
          const origKill = child.kill.bind(child);
          child.kill = (sig) => {
            origKill(sig);
            // 模拟 OS 收到 SIGKILL 后异步触发 exit
            queueMicrotask(() => child.simulateExit(null, 'SIGKILL'));
            return true;
          };
          return child;
        },
      }),
    );

    const pTimeoutSearch = mgrTimeout.searchNames('ws-to', wsDir, 'ordctrl');
    await vi.advanceTimersByTimeAsync(100);
    const timeoutRes = await pTimeoutSearch;
    expect(timeoutChildren[0]!.killSignals).toEqual(['SIGKILL']);
    expect(timeoutRes.hits.map((h) => h.path)).toEqual(['src/OrderCtrl.ts']);
    // 1 次超时仅记 1 次崩溃，不应误熔断（crashLimit = 3）
    expect(mgrTimeout.isCircuitBroken()).toBe(false);

    vi.useRealTimers();

    // 7b. worker 返回畸形 search-result 载荷 → 触发形状校验降级，不把脏数据透传给调用方
    const malformedChildren: FakeWorkerChild[] = [];
    const readFileSpy = vi.fn(async () => Buffer.from('should-not-read'));
    const mgrMalformed = track(
      new FileIndexManager({
        fileIoService: {
          readFile: readFileSpy,
          writeFile: async () => undefined,
          readFiles: async () => [],
        },
        forkImpl: () => {
          const child = new FakeWorkerChild(7100 + malformedChildren.length);
          malformedChildren.push(child);
          return child;
        },
      }),
    );

    mgrMalformed.activateWorkspace('ws-edge', wsDir);
    const badChild = malformedChildren[0]!;
    badChild.simulateMessage({ type: 'worker-ready' });

    const pBad = mgrMalformed.searchNames('ws-edge', wsDir, 'ordctrl');
    await vi.waitFor(() => {
      expect(
        badChild.sent.some(
          (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'search',
        ),
      ).toBe(true);
    });
    const sentSearch = badChild.sent.find(
      (m) => typeof m === 'object' && m !== null && (m as { type?: string }).type === 'search',
    ) as { requestId: string };
    // 故意发送损坏的 result（hits 非数组）
    badChild.simulateMessage({
      type: 'search-result',
      requestId: sentSearch.requestId,
      ok: true,
      result: { hits: 'corrupted', truncated: false },
    });
    const fallbackFromBad = await pBad;
    expect(fallbackFromBad.hits.map((h) => h.path)).toEqual(['src/OrderCtrl.ts']);
    expect(fallbackFromBad.totalMatched).toBe(1);

    // 7c. forceKill 同步强杀后，陈旧子进程迟到的 file-io:req 绝不触碰 fileIoService
    mgrMalformed.forceKill();
    expect(badChild.killSignals).toEqual(['SIGKILL']);
    badChild.simulateMessage({
      type: 'file-io:req',
      requestId: 'stale-req',
      op: 'read',
      path: insideFile,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(readFileSpy).not.toHaveBeenCalled();
  });
});

describe('worker 隔离与协议边界静态锁', () => {
  it('isFolderManifestResult 校验 totalFiles / totalDirs 有限数，拒绝 NaN 与 Infinity', () => {
    expect(
      isFolderManifestResult({
        entries: ['src/', 'index.ts'],
        totalFiles: 1,
        totalDirs: 1,
        truncated: false,
      }),
    ).toBe(true);
    expect(
      isFolderManifestResult({
        entries: [],
        totalFiles: Number.NaN,
        totalDirs: 0,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isFolderManifestResult({
        entries: [],
        totalFiles: Number.POSITIVE_INFINITY,
        totalDirs: 0,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isFolderManifestResult({
        entries: [],
        totalFiles: 0,
        totalDirs: Number.NaN,
        truncated: false,
      }),
    ).toBe(false);
    expect(
      isFolderManifestResult({
        entries: [],
        totalFiles: 0,
        totalDirs: Number.NEGATIVE_INFINITY,
        truncated: false,
      }),
    ).toBe(false);
  });

  const SRC_MAIN = path.resolve(__dirname, '../../src/main');

  function resolveRelative(fromFile: string, spec: string): string | null {
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  function collectReachable(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const src = fs.readFileSync(file, 'utf-8');
      const specRe = /(?:from\s+|require\(\s*)['"](\.[^'"]+)['"]/g;
      let m: RegExpExecArray | null;
      while ((m = specRe.exec(src)) !== null) {
        const spec = m[1];
        if (!spec) continue;
        const next = resolveRelative(file, spec);
        if (next && !seen.has(next)) queue.push(next);
      }
    }
    return [...seen];
  }

  it('file-index-protocol.ts、file-index-worker.ts（含全部静态可达图）与 file-index-manager.ts 零 electron 依赖', () => {
    const workerEntry = path.join(SRC_MAIN, 'files/index/file-index-worker.ts');
    const protocolFile = path.join(SRC_MAIN, 'files/index/file-index-protocol.ts');
    const managerFile = path.join(SRC_MAIN, 'files/index/file-index-manager.ts');

    const workerGraph = collectReachable(workerEntry);
    expect(workerGraph.length).toBeGreaterThanOrEqual(4);

    const filesToCheck = new Set([...workerGraph, protocolFile, managerFile]);
    const offenders: string[] = [];

    for (const file of filesToCheck) {
      const code = fs
        .readFileSync(file, 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      if (/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)|import\(\s*['"]electron['"]\s*\)/.test(code)) {
        offenders.push(path.relative(SRC_MAIN, file));
      }
    }

    expect(offenders).toEqual([]);
  });

  it('file-index-worker.ts 严禁解构 process.send（2.0.0 P0-1 this 绑定防线）且包含干载守卫', () => {
    const workerSrc = fs.readFileSync(
      path.join(SRC_MAIN, 'files/index/file-index-worker.ts'),
      'utf-8',
    );
    expect(workerSrc).not.toMatch(/const\s*\{[^}]*\bsend\b[^}]*\}\s*=\s*process/);
    expect(workerSrc).not.toMatch(/const\s+\w+\s*=\s*process\.send\b/);
    expect(workerSrc).toContain('FILE_INDEX_WORKER_DRY_LOAD');
  });
});
