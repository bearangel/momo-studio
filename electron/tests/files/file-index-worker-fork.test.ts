// electron/tests/files/file-index-worker-fork.test.ts
//
// 后台文件索引子进程真实 fork 端到端集成测试（spec §4.2.1 / §4.2.4 & 附录 A R3）：
// 1. 真实 child_process.fork 启动编译产物 dist/main/files/index/file-index-worker.js →
//    worker-ready 握手 → 三子仓 ERP 真实目录建索引 → 跳字与路径段搜索命中且跳过忽略目录 →
//    notifyMutated 增删即时生效 → listFolderManifest 返回浅层优先目录清单 →
//    shutdown(1000) 干净退出且确认子进程已死无孤儿；
// 2. 模拟亿赛通密文 .gitignore + proxy 模式：direct 跳过、切 proxy 自动双缓冲重建并经
//    file-io:req 走主进程桩解密 → 忽略规则生效；
// 3. 打包门禁 G4 干载守卫（FILE_INDEX_WORKER_DRY_LOAD=1）：ELECTRON_RUN_AS_NODE=1 下
//    require(file-index-worker.js) 零挂起并输出 LOADED_OK。
//
// 前置：electron/dist 已构建（tsc 产物）。dist 缺失时按 runtime-boot-handshake-fork.test.ts 同口径 skip。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fork as nodeFork, spawnSync, type ForkOptions } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FileIndexManager,
  __setWorkerEntryPathForTest,
} from '../../src/main/files/index/file-index-manager';

const DIST_WORKER_ENTRY = path.join(
  __dirname,
  '../../dist/main/files/index/file-index-worker.js',
);
const hasDist = fs.existsSync(DIST_WORKER_ENTRY);

/** 真实亿赛通密文容器魔数头（与 cipher-detect.ts / ignore-rules.test.ts 同源） */
const CIPHER_HEAD = Buffer.from(
  '62142365DA00260100000001452D536166654E65740000004C4F434B',
  'hex',
);

function put(root: string, relPath: string, content: string | Buffer = ''): string {
  const abs = path.join(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** 探测指定 PID 是否仍存活（kill(pid, 0) 返回 ESRCH 即已彻底退出） */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe.skipIf(!hasDist)('file-index-worker 真实 fork 端到端集成', () => {
  let tmpRoot: string;
  const managers: FileIndexManager[] = [];

  function track(mgr: FileIndexManager): FileIndexManager {
    managers.push(mgr);
    return mgr;
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-file-idx-fork-'));
    __setWorkerEntryPathForTest(DIST_WORKER_ENTRY);
  });

  afterEach(async () => {
    while (managers.length > 0) {
      const m = managers.pop()!;
      await m.shutdown(1500);
    }
    __setWorkerEntryPathForTest(null);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('1. 真实 fork 启动 → 三仓索引与跳字搜索 → notifyMutated 即时生效 → listFolderManifest → shutdown 无孤儿退出', async () => {
    // 搭建典型三子仓 ERP 目录
    put(tmpRoot, '.gitignore', '*.root-ignored\n');
    put(tmpRoot, 'README.md', '# ERP');
    put(tmpRoot, 'noise.root-ignored', 'ignore me');
    put(tmpRoot, '.git/HEAD', 'ref: refs/heads/main\n');
    put(tmpRoot, '.github/workflows/ci.yml', 'name: ci');

    put(tmpRoot, 'frontend/.gitignore', 'gen/\n');
    put(tmpRoot, 'frontend/src/App.tsx', 'export function App() {}');
    put(tmpRoot, 'frontend/gen/api.ts', 'generated');
    put(tmpRoot, 'frontend/node_modules/react/index.js', 'module.exports = {}');

    put(tmpRoot, 'backend/.gitignore', '*.class\n');
    put(tmpRoot, 'backend/pom.xml', '<project/>');
    put(tmpRoot, 'backend/src/OrderService.java', 'class OrderService {}');
    put(tmpRoot, 'backend/src/OrderService.class', 'bytecode');
    put(tmpRoot, 'backend/target/compiled.jar', 'jar');
    put(tmpRoot, 'backend/logs/app.log', 'log');

    put(tmpRoot, '需求文档/ERP 二期/采购单审批接口.md', '# 采购审批');

    // 包装真实 nodeFork 以观测真实子进程 PID 与 exit 事件
    let spawnedPid: number | undefined;
    let exited = false;
    const mgr = track(
      new FileIndexManager({
        forkImpl: (entryPath: string, args: readonly string[], opts: ForkOptions) => {
          const child = nodeFork(entryPath, args, opts);
          spawnedPid = child.pid;
          child.once('exit', () => {
            exited = true;
          });
          return child;
        },
      }),
    );

    const readyWs: string[] = [];
    mgr.onIndexReady((wsId) => readyWs.push(wsId));

    mgr.activateWorkspace('ws-erp', tmpRoot);
    await vi.waitFor(() => expect(readyWs).toEqual(['ws-erp']), { timeout: 10_000 });
    expect(spawnedPid).toBeGreaterThan(0);

    // 跳字搜中文需求文档
    const cnRes = await mgr.searchNames('ws-erp', tmpRoot, '采购审批', { channel: 'mention' });
    expect(cnRes.indexing).toBe(false);
    expect(cnRes.truncated).toBe(false);
    expect(cnRes.hits.map((h) => h.path)).toEqual(['需求文档/ERP 二期/采购单审批接口.md']);
    expect(cnRes.totalMatched).toBe(1);

    // 路径段跳字搜后端 Java
    const beRes = await mgr.searchNames('ws-erp', tmpRoot, 'be/ordsvc', { channel: 'mention' });
    expect(beRes.hits.map((h) => h.path)).toEqual(['backend/src/OrderService.java']);
    expect(beRes.totalMatched).toBe(1);

    // 忽略目录、.gitignore 产物与 .git/ 不得出现，.github 保留
    const allRes = await mgr.searchNames('ws-erp', tmpRoot, '', { limit: 200, channel: 'fileTree' });
    const allPaths = allRes.hits.map((h) => h.path);
    expect(allPaths).toContain('.github/workflows/ci.yml');
    expect(allPaths).not.toContain('noise.root-ignored');
    expect(allPaths).not.toContain('frontend/gen/api.ts');
    expect(allPaths).not.toContain('frontend/node_modules/react/index.js');
    expect(allPaths).not.toContain('backend/src/OrderService.class');
    expect(allPaths).not.toContain('backend/target/compiled.jar');
    expect(allPaths).not.toContain('backend/logs/app.log');
    expect(allPaths.some((p) => p === '.git' || p.startsWith('.git/'))).toBe(false);

    // notifyMutated 新增文件即时生效
    put(tmpRoot, 'backend/src/InvoiceHelper.java', 'class InvoiceHelper {}');
    mgr.notifyMutated('ws-erp', ['backend/src/InvoiceHelper.java']);
    const addedRes = await mgr.searchNames('ws-erp', tmpRoot, 'invh', { channel: 'mention' });
    expect(addedRes.hits.map((h) => h.path)).toEqual(['backend/src/InvoiceHelper.java']);

    // notifyMutated 删除文件即时生效
    fs.unlinkSync(path.join(tmpRoot, 'backend/src/InvoiceHelper.java'));
    mgr.notifyMutated('ws-erp', ['backend/src/InvoiceHelper.java']);
    const removedRes = await mgr.searchNames('ws-erp', tmpRoot, 'invh', { channel: 'mention' });
    expect(removedRes.hits).toEqual([]);

    // listFolderManifest 返回浅层优先目录清单（子目录带尾 /，排除被忽略文件与目录）
    const manifest = await mgr.listFolderManifest('ws-erp', 'backend', 100);
    expect(manifest).not.toBeNull();
    expect(manifest!.truncated).toBe(false);
    expect(manifest!.entries).toEqual(['src/', 'pom.xml', 'src/OrderService.java']);
    expect(manifest!.totalDirs).toBe(1);
    expect(manifest!.totalFiles).toBe(2);

    // shutdown 干净退出并无孤儿进程残留
    await mgr.shutdown(2000);
    expect(exited).toBe(true);
    await vi.waitFor(() => expect(isPidAlive(spawnedPid!)).toBe(false), { timeout: 3000 });
  }, 30_000);

  it('2. 密文 .gitignore + proxy 模式：worker 发 file-io:req 经主进程桩解密，忽略规则生效', async () => {
    const gitignoreAbs = put(tmpRoot, '.gitignore', CIPHER_HEAD);
    put(tmpRoot, 'secret-ignored.gen', 'should be hidden after decrypt');
    put(tmpRoot, 'visible-app.ts', 'export const ok = true;');

    const realGitignore = fs.realpathSync(gitignoreAbs);
    const decryptedPaths: string[] = [];

    const mgr = track(
      new FileIndexManager({
        fileIoService: {
          readFile: async (p: string) => {
            decryptedPaths.push(p);
            if (fs.realpathSync(p) === realGitignore) {
              return Buffer.from('*.gen\n', 'utf-8');
            }
            return fs.promises.readFile(p);
          },
          writeFile: async () => undefined,
          readFiles: async (ps: string[]) => Promise.all(ps.map((p) => fs.promises.readFile(p))),
        },
      }),
    );

    // 阶段 A：direct 模式下密文 .gitignore 静默跳过（不发 file-io:req），*.gen 暂未被忽略
    const readyEvents: string[] = [];
    mgr.onIndexReady((wsId) => readyEvents.push(wsId));
    mgr.activateWorkspace('ws-cipher', tmpRoot);
    await vi.waitFor(() => expect(readyEvents).toContain('ws-cipher'), { timeout: 10_000 });

    const beforeProxy = await mgr.searchNames('ws-cipher', tmpRoot, 'secret-ignored');
    expect(beforeProxy.hits.map((h) => h.path)).toEqual(['secret-ignored.gen']);
    expect(decryptedPaths).toHaveLength(0);

    // 阶段 B：切换 proxy 模式 → worker 检测到此前跳过过密文 .gitignore，自动双缓冲重建并桥接解密
    mgr.setFileIoMode('proxy');
    await vi.waitFor(
      async () => {
        const res = await mgr.searchNames('ws-cipher', tmpRoot, 'secret-ignored');
        expect(res.hits).toEqual([]);
      },
      { timeout: 10_000 },
    );

    expect(decryptedPaths.length).toBeGreaterThanOrEqual(1);
    const visibleRes = await mgr.searchNames('ws-cipher', tmpRoot, 'visible-app');
    expect(visibleRes.hits.map((h) => h.path)).toEqual(['visible-app.ts']);
  }, 30_000);

  it('2b. 初始即为 proxy 模式启动时，首次建索引直接通过环境变量继承 proxy 并解密密文 .gitignore', async () => {
    const gitignoreAbs = put(tmpRoot, '.gitignore', CIPHER_HEAD);
    put(tmpRoot, 'hidden.secret', 'secret');
    put(tmpRoot, 'keep-me.ts', 'export const k = 1;');

    const realGitignore = fs.realpathSync(gitignoreAbs);
    const mgr = track(
      new FileIndexManager({
        fileIoService: {
          readFile: async (p: string) => {
            if (fs.realpathSync(p) === realGitignore) {
              return Buffer.from('*.secret\n', 'utf-8');
            }
            return fs.promises.readFile(p);
          },
          writeFile: async () => undefined,
          readFiles: async (ps: string[]) => Promise.all(ps.map((p) => fs.promises.readFile(p))),
        },
      }),
    );

    // 在首次 activateWorkspace / fork 前就设定 proxy 模式
    mgr.setFileIoMode('proxy');
    const readyEvents: string[] = [];
    mgr.onIndexReady((wsId) => readyEvents.push(wsId));
    mgr.activateWorkspace('ws-init-proxy', tmpRoot);
    await vi.waitFor(() => expect(readyEvents).toContain('ws-init-proxy'), { timeout: 10_000 });

    const hiddenRes = await mgr.searchNames('ws-init-proxy', tmpRoot, 'hidden');
    expect(hiddenRes.hits).toEqual([]);
    const keepRes = await mgr.searchNames('ws-init-proxy', tmpRoot, 'keep-me');
    expect(keepRes.hits.map((h) => h.path)).toEqual(['keep-me.ts']);
  }, 30_000);

  it('3. 打包 G4 干载守卫（FILE_INDEX_WORKER_DRY_LOAD=1）：require 后零挂起退出并输出 LOADED_OK', () => {
    const r = spawnSync(
      process.execPath,
      [
        '-e',
        'require(process.argv[process.argv.length - 1]); console.log("LOADED_OK");',
        DIST_WORKER_ENTRY,
      ],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          FILE_INDEX_WORKER_DRY_LOAD: '1',
        },
      },
    );
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('LOADED_OK');

    // 直接作为主脚本以干载模式运行同样立即退出、不挂起事件循环
    const rDirect = spawnSync(process.execPath, [DIST_WORKER_ENTRY], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        FILE_INDEX_WORKER_DRY_LOAD: '1',
      },
    });
    expect(rDirect.error).toBeUndefined();
    expect(rDirect.status).toBe(0);
  });
});
