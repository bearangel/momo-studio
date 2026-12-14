// electron/tests/files/workspace-file-index.test.ts
//
// 纯内存工作空间文件索引引擎 WorkspaceFileIndex 专项测试（spec §4.2.2–§4.2.4 & 附录 A R2/R3/R4）：
// 1. 三子仓 ERP 结构：跳字模糊、路径段匹配、嵌套 .gitignore 子树隔离、默认黑名单目录与 .git* 隐藏、同名普通文件不误伤；
// 2. rootOnly: true（空 @ 契约 R2）：冷启动未建完时立即返回过滤后的顶层目录与文件（indexing === false）；
// 3. 显式 dirPrefix + 含空格中文目录 + 尾 `/` + 多词 + R4 自由 `/` 排序 + 孤立 `/` 与全角空格/反斜杠（Review Focus #1 / #2）；
// 4. listFolderManifest：浅层优先清单、子目录尾 `/`、totalFiles / totalDirs、maxEntries 截断与边界路径；
// 5. 符号链接安全（目录环/逃逸不进入、文件收录）、maxEntries 触顶截断、坏权限跳过、密文 .gitignore 记账与解密；
// 6. 增量变更（notifyMutated）、fs.watch 真实防抖与 .gitignore 变更重建、>200 变更风暴双缓冲重建无空窗（Review Focus #3）、
//    stopWatcher / dispose 句柄清理、零 electron 依赖静态锁。
// 全部基于真实临时目录与真实 fs，零 fs mock。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_INDEX_ENTRIES,
  SCAN_CONCURRENCY,
  STALE_REFRESH_MS,
  WATCH_DEBOUNCE_MS,
  WATCH_REBUILD_THRESHOLD,
  WorkspaceFileIndex,
} from '../../src/main/files/index/workspace-file-index';

// 真实亿赛通密文容器魔数头（与 cipher-detect.test.ts / ignore-rules.test.ts 同源）
const CIPHER_HEAD = Buffer.from(
  '62142365DA00260100000001452D536166654E65740000004C4F434B',
  'hex',
);

let tmpDir: string;
const activeIndices: WorkspaceFileIndex[] = [];
const chmodRestorePaths: string[] = [];

/** 登记索引实例，确保 afterEach 必清理 watcher 与计时器，防止 vitest 句柄悬挂 */
function trackIndex(index: WorkspaceFileIndex): WorkspaceFileIndex {
  activeIndices.push(index);
  return index;
}

/** 在临时目录内写文件（自动建父目录） */
function put(relPath: string, content: string | Buffer = ''): string {
  const abs = path.join(tmpDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** 构造可手动放行的延迟门，用于在真实 fs 扫描中确定性观测冷启动与双缓冲中间态 */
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

/** 搭建典型三子仓 ERP 工作空间夹具 */
function setupErpWorkspace(): void {
  // 根级文件与忽略规则
  put('.gitignore', '*.root-tmp\nignored-root-dir/\n');
  put('README.md', '# ERP Monorepo');
  put('root-cache.root-tmp', 'tmp');
  put('ignored-root-dir/secret.txt', 'secret');
  put('.git/HEAD', 'ref: refs/heads/main\n');
  put('.gitmodules', '');
  put('.github/workflows/ci.yml', 'name: ci');

  // 子仓 1：frontend
  put('frontend/.gitignore', 'gen/\n');
  put('frontend/src/App.tsx', 'export default function App() {}');
  put('frontend/gen/api-client.ts', 'generated');
  put('frontend/node_modules/react/index.js', 'module.exports = {}');
  put('frontend/dist/bundle.js', 'compiled');
  // 与黑名单目录同名的普通文件，不得误伤
  put('frontend/logs', 'plain file named logs');

  // 子仓 2：backend
  put('backend/.gitignore', '*.class\n');
  put('backend/src/OrderService.java', 'class OrderService {}');
  put('backend/src/OrderController.java', 'class OrderController {}');
  put('backend/src/OrderService.class', 'bytecode');
  // backend 下的 gen/ 不应受 frontend/.gitignore 的 gen/ 影响
  put('backend/gen/CodeGen.java', 'class CodeGen {}');
  put('backend/target/classes/App.class', 'bytecode');
  put('backend/logs/app.log', 'log line');

  // 子仓 3：需求文档（含中文与空格目录）
  put('需求文档/ERP 二期/采购单审批接口.md', '# 采购单审批接口');
  put('需求文档/ERP 二期/库存盘点说明.md', '# 库存盘点说明');
  put('需求文档/ERP 二期/子模块/采购审批流程图.png', 'png');
  put('需求文档/一期归档/采购单旧版.md', '# 旧版');
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ws-index-'));
  activeIndices.length = 0;
  chmodRestorePaths.length = 0;
});

afterEach(() => {
  for (const idx of activeIndices) {
    idx.dispose();
  }
  activeIndices.length = 0;
  for (let i = chmodRestorePaths.length - 1; i >= 0; i--) {
    const p = chmodRestorePaths[i]!;
    try {
      fs.chmodSync(p, 0o700);
    } catch {
      // 忽略已删除路径
    }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('WorkspaceFileIndex 导出常量与基础生命周期', () => {
  it('导出常量符合设计契约', () => {
    expect(MAX_INDEX_ENTRIES).toBe(500_000);
    expect(SCAN_CONCURRENCY).toBe(16);
    expect(WATCH_DEBOUNCE_MS).toBe(300);
    expect(WATCH_REBUILD_THRESHOLD).toBe(200);
    expect(STALE_REFRESH_MS).toBe(30_000);
  });

  it('start 前后状态正确且触发 onReady 回调一次（回调内 isReady=true 且 isIndexing=false）', async () => {
    put('a.ts');
    let readyInsideCallback = false;
    let indexingInsideCallback = true;
    const onReady = vi.fn(() => {
      readyInsideCallback = index.isReady();
      indexingInsideCallback = index.isIndexing();
    });
    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, { enableWatch: false, onReady }),
    );
    expect(index.isReady()).toBe(false);
    expect(index.isIndexing()).toBe(false);

    await index.start();
    expect(index.isReady()).toBe(true);
    expect(index.isIndexing()).toBe(false);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(readyInsideCallback).toBe(true);
    expect(indexingInsideCallback).toBe(false);

    // 幂等重复 start 不重复触发 onReady
    await index.start();
    expect(onReady).toHaveBeenCalledTimes(1);
  });
});

describe('1. 三子仓 ERP 结构：跳字模糊、路径段与多层忽略规则', () => {
  it('命中中文跳字与跨路径段缩写，且彻底过滤 .git*、默认黑名单目录与各子仓 .gitignore', async () => {
    setupErpWorkspace();
    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();

    // 跳字搜中文
    const cnRes = await index.search('采购审批');
    expect(cnRes.indexing).toBe(false);
    expect(cnRes.truncated).toBe(false);
    expect(cnRes.hits.map((h) => h.path)).toContain('需求文档/ERP 二期/采购单审批接口.md');
    expect(cnRes.totalMatched).toBeGreaterThanOrEqual(2);

    // 路径段跳字搜 be/ordsvc
    const javaRes = await index.search('be/ordsvc');
    expect(javaRes.truncated).toBe(false);
    expect(javaRes.hits[0]).toEqual({
      path: 'backend/src/OrderService.java',
      isDirectory: false,
    });

    // 全量检查：所有被忽略目录、.git* 与规则匹配文件均不在索引中
    const allRes = await index.search('', { limit: 500 });
    expect(allRes.truncated).toBe(false);
    const allPaths = allRes.hits.map((h) => h.path);

    // 应被排除的项
    expect(allPaths.some((p) => p.startsWith('.git/') || p === '.git' || p === '.gitmodules')).toBe(
      false,
    );
    expect(allPaths.some((p) => p.endsWith('.gitignore'))).toBe(false);
    expect(allPaths.some((p) => p.includes('node_modules'))).toBe(false);
    expect(allPaths.some((p) => p.includes('frontend/dist'))).toBe(false);
    expect(allPaths.some((p) => p.includes('frontend/gen'))).toBe(false);
    expect(allPaths.some((p) => p.includes('backend/target'))).toBe(false);
    expect(allPaths.some((p) => p.includes('backend/logs'))).toBe(false);
    expect(allPaths.some((p) => p.endsWith('.class'))).toBe(false);
    expect(allPaths.some((p) => p.endsWith('.root-tmp'))).toBe(false);
    expect(allPaths.some((p) => p.includes('ignored-root-dir'))).toBe(false);

    // 应保留的项（含 .github、子仓隔离后的 backend/gen、同名普通文件 frontend/logs）
    expect(allPaths).toContain('.github/workflows/ci.yml');
    expect(allPaths).toContain('backend/gen/CodeGen.java');
    expect(allPaths).toContain('frontend/logs');
    expect(allPaths).toContain('frontend/src/App.tsx');
  });
});

describe('2. rootOnly: true（空 @ 契约 R2）与冷启动部分快照', () => {
  it('冷启动未建完时 rootOnly: true 立即返回过滤后的顶层目录与文件（indexing === false）', async () => {
    setupErpWorkspace();
    // 额外在根目录放 node_modules / target 验证顶层过滤
    put('node_modules/pkg/index.js', '');
    put('target/out.jar', '');
    // 用一个加密 .gitignore 把首次全盘扫描确定性挂起在子目录上
    put('backend/slow-gate/.gitignore', CIPHER_HEAD);
    const gateEntered = createDeferred<void>();
    const gateRelease = createDeferred<Buffer | null>();

    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async () => {
            gateEntered.resolve();
            return gateRelease.promise;
          },
        },
      }),
    );

    // 未 start() 时即可用 rootOnly 毫秒直出
    const beforeStart = await index.search('', { rootOnly: true, limit: 8 });
    expect(beforeStart.indexing).toBe(false);
    expect(beforeStart.truncated).toBe(false);
    const beforePaths = beforeStart.hits.map((h) => h.path);
    expect(beforePaths).toContain('frontend');
    expect(beforePaths).toContain('backend');
    expect(beforePaths).toContain('需求文档');
    expect(beforePaths).toContain('README.md');
    expect(beforePaths).not.toContain('node_modules');
    expect(beforePaths).not.toContain('target');
    expect(beforePaths).not.toContain('ignored-root-dir');
    expect(beforePaths).not.toContain('root-cache.root-tmp');
    expect(beforePaths).not.toContain('.git');
    expect(beforePaths).not.toContain('.gitignore');
    // 全部为顶层（不含 '/'），且目录排在文件之前
    expect(beforeStart.hits.every((h) => !h.path.includes('/'))).toBe(true);
    const firstFileIdx = beforeStart.hits.findIndex((h) => !h.isDirectory);
    const lastDirIdx = beforeStart.hits.map((h) => h.isDirectory).lastIndexOf(true);
    expect(lastDirIdx).toBeLessThan(firstFileIdx);

    // 启动全盘扫描并停在 slow-gate
    const startPromise = index.start();
    await gateEntered.promise;
    expect(index.isReady()).toBe(false);
    expect(index.isIndexing()).toBe(true);

    // 冷启动构建中途调用 rootOnly：仍立即返回完整顶层且 indexing === false
    const duringRootOnly = await index.search('', { rootOnly: true, limit: 8 });
    expect(duringRootOnly.indexing).toBe(false);
    expect(duringRootOnly.hits.map((h) => h.path)).toEqual(beforePaths);

    // 冷启动构建中途调用常规 search：对已扫出部分快照提供即时检索且 indexing === true
    const partial = await index.search('README');
    expect(partial.indexing).toBe(true);
    expect(partial.hits.some((h) => h.path === 'README.md')).toBe(true);

    // 放行完成首次扫描
    gateRelease.resolve(Buffer.from('*.tmp\n', 'utf-8'));
    await startPromise;
    expect(index.isReady()).toBe(true);
    expect(index.isIndexing()).toBe(false);

    // 就绪后 rootOnly 走内存 depth === 0 切片，结果一致
    const afterReady = await index.search('', { rootOnly: true, limit: 8 });
    expect(afterReady.indexing).toBe(false);
    expect(afterReady.hits.map((h) => h.path)).toEqual(beforePaths);
  });
});

describe('3. 显式 dirPrefix + 含空格目录 + 尾 / + 多词 + R4 跨仓排序（Review Focus #1 / #2）', () => {
  it('支持显式 dirPrefix 多词、尾 / 目录钻入、docs/order 跨仓排序与边界查询不抛错', async () => {
    setupErpWorkspace();
    put('docs/order.md', '# root docs');
    put('backend/docs/order-api.md', '# backend docs');
    put('需求文档/ERP 二期/审批说明.md', '# 审批说明');

    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();

    // 显式 dirPrefix + 含空格中文目录 + 空格多词
    const scoped = await index.search('采购 审批', { dirPrefix: '需求文档/ERP 二期' });
    expect(scoped.hits.length).toBeGreaterThanOrEqual(2);
    expect(scoped.hits.every((h) => h.path.startsWith('需求文档/ERP 二期/'))).toBe(true);
    expect(scoped.hits.map((h) => h.path)).toContain('需求文档/ERP 二期/采购单审批接口.md');
    expect(scoped.hits.map((h) => h.path)).not.toContain('需求文档/一期归档/采购单旧版.md');

    // 尾 `/` 钻入含空格目录：只返回后代，不含目录自身
    const trailing = await index.search('需求文档/ERP 二期/');
    expect(trailing.hits.length).toBeGreaterThanOrEqual(4);
    expect(trailing.hits.every((h) => h.path.startsWith('需求文档/ERP 二期/'))).toBe(true);
    expect(trailing.hits.some((h) => h.path === '需求文档/ERP 二期')).toBe(false);

    // R4：docs/order 自由输入时根 docs/order.md 排第 1，子仓 backend/docs/order-api.md 仍命中
    const crossRepo = await index.search('docs/order');
    expect(crossRepo.hits[0]).toEqual({ path: 'docs/order.md', isDirectory: false });
    expect(crossRepo.hits.map((h) => h.path)).toContain('backend/docs/order-api.md');

    // Review Focus #1：孤立 `/` 返回空不抛错
    const slashOnly = await index.search('/');
    expect(slashOnly).toEqual({
      hits: [],
      truncated: false,
      totalMatched: 0,
      indexing: false,
    });

    // Review Focus #1：全角空格视作空白、Windows 反斜杠归一为 `/`
    const fullwidthBlank = await index.search('　', { limit: 10 });
    expect(fullwidthBlank.hits).toHaveLength(10);
    const backslashRes = await index.search('backend\\src\\ordsvc');
    expect(backslashRes.hits[0]).toEqual({
      path: 'backend/src/OrderService.java',
      isDirectory: false,
    });
  });
});

describe('4. listFolderManifest 目录清单提取', () => {
  it('返回相对目标文件夹的浅层优先清单（子目录带尾 /）、精确计数与 maxEntries 截断', async () => {
    setupErpWorkspace();
    put('empty-dir/.keep', '');
    fs.unlinkSync(path.join(tmpDir, 'empty-dir/.keep'));

    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    // 未就绪时返回 null，交由调用方走磁盘兜底
    expect(index.listFolderManifest('需求文档/ERP 二期', 200)).toBeNull();

    await index.start();

    const full = index.listFolderManifest('需求文档/ERP 二期', 200);
    expect(full).not.toBeNull();
    expect(full!.truncated).toBe(false);
    expect(full!.totalDirs).toBe(1); // 子模块
    expect(full!.totalFiles).toBe(3); // 采购单审批接口.md、库存盘点说明.md、子模块/采购审批流程图.png
    // 浅层优先且同层目录带尾 `/` 排在文件之前，深层子项排在最后
    expect(full!.entries[0]).toBe('子模块/');
    expect(full!.entries[3]).toBe('子模块/采购审批流程图.png');
    // 同层中文文件名顺序随运行环境 locale 的 Intl.Collator 而定，显式与同配置 Collator 对齐
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    const expectedSameDepthFiles = ['采购单审批接口.md', '库存盘点说明.md'].sort((a, b) =>
      collator.compare(a, b),
    );
    expect(full!.entries.slice(1, 3)).toEqual(expectedSameDepthFiles);

    // 兼容带尾 `/` 的入参
    const withSlash = index.listFolderManifest('需求文档/ERP 二期/', 200);
    expect(withSlash).toEqual(full);

    // 超过 maxEntries 时截断并保留准确总数
    const capped = index.listFolderManifest('需求文档/ERP 二期', 2);
    expect(capped).not.toBeNull();
    expect(capped!.entries).toHaveLength(2);
    expect(capped!.entries[0]).toBe('子模块/');
    expect(capped!.totalDirs).toBe(1);
    expect(capped!.totalFiles).toBe(3);
    expect(capped!.truncated).toBe(true);

    // 空目录返回空清单（非 null）
    const emptyRes = index.listFolderManifest('empty-dir', 200);
    expect(emptyRes).toEqual({
      entries: [],
      totalFiles: 0,
      totalDirs: 0,
      truncated: false,
    });

    // 不存在目录、普通文件、越界路径均返回 null
    expect(index.listFolderManifest('non-existent', 200)).toBeNull();
    expect(index.listFolderManifest('README.md', 200)).toBeNull();
    expect(index.listFolderManifest('../outside', 200)).toBeNull();
  });
});

describe('5. 符号链接安全、maxEntries 上限、权限异常与密文 .gitignore', () => {
  it('符号链接目录绝不递归进入（防环防逃逸），符号链接文件按普通条目收录', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-outside-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'secret-outside.txt'), 'secret');
      put('real/inside.txt', 'ok');
      // 指向工作空间根的目录环
      fs.symlinkSync(tmpDir, path.join(tmpDir, 'loop-dir'), 'dir');
      // 指向工作空间外部的目录逃逸链接
      fs.symlinkSync(outsideDir, path.join(tmpDir, 'escape-dir'), 'dir');
      // 指向工作空间内普通文件的符号链接
      fs.symlinkSync(
        path.join(tmpDir, 'real/inside.txt'),
        path.join(tmpDir, 'link-inside.txt'),
        'file',
      );

      const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
      await index.start();

      const insideHits = await index.search('inside');
      expect(insideHits.hits.map((h) => h.path).sort()).toEqual([
        'link-inside.txt',
        'real/inside.txt',
      ]);
      const outsideHits = await index.search('secret-outside');
      expect(outsideHits.hits).toEqual([]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('maxEntries 触顶时安全停止并置 truncated === true', async () => {
    for (let i = 0; i < 20; i++) {
      put(`file-${String(i).padStart(2, '0')}.ts`, '');
    }
    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, { maxEntries: 5, enableWatch: false }),
    );
    await index.start();

    const res = await index.search('', { limit: 100 });
    expect(res.hits).toHaveLength(5);
    expect(res.totalMatched).toBe(5);
    expect(res.truncated).toBe(true);
  });

  it('遇到无权限子目录跳过该目录，不中断其余目录扫描', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return;
    }
    put('blocked/hidden.ts', '');
    put('accessible/visible.ts', '');
    const blockedAbs = path.join(tmpDir, 'blocked');
    fs.chmodSync(blockedAbs, 0o000);
    chmodRestorePaths.push(blockedAbs);

    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();

    const visible = await index.search('visible');
    expect(visible.hits).toEqual([{ path: 'accessible/visible.ts', isDirectory: false }]);
    const hidden = await index.search('hidden');
    expect(hidden.hits).toEqual([]);
  });

  it('直读命中密文 .gitignore 时记账 hasSkippedEncryptedGitignore 而不中断，配置解密后生效并清零标记', async () => {
    put('.gitignore', CIPHER_HEAD);
    put('secret.enc', 'cipher');
    put('normal.ts', 'plain');

    // direct（无解密回调）：跳过 .gitignore，记录 hasSkippedEncryptedGitignore() === true
    const directIdx = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await directIdx.start();
    expect(directIdx.hasSkippedEncryptedGitignore()).toBe(true);
    expect((await directIdx.search('secret')).hits).toHaveLength(1);
    expect((await directIdx.search('normal')).hits).toHaveLength(1);

    // proxy（有解密回调返回明文）：规则生效，hasSkippedEncryptedGitignore() === false
    const proxyIdx = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async () => Buffer.from('*.enc\n', 'utf-8'),
        },
      }),
    );
    await proxyIdx.start();
    expect(proxyIdx.hasSkippedEncryptedGitignore()).toBe(false);
    expect((await proxyIdx.search('secret')).hits).toEqual([]);
    expect((await proxyIdx.search('normal')).hits).toHaveLength(1);
  });
});

describe('6. 增量变更、fs.watch 与风暴双缓冲重建（Review Focus #3）', () => {
  it('notifyMutated 支持单文件增删、子目录补扫与删除、同名普通文件 logs 不误丢', async () => {
    put('.gitignore', '*.ignored\n');
    put('init.ts', '');

    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();

    // 新增文件立即可搜
    put('new-file.ts', 'export const x = 1;');
    await index.notifyMutated(['new-file.ts']);
    expect((await index.search('new-file')).hits).toEqual([
      { path: 'new-file.ts', isDirectory: false },
    ]);

    // 删除后立即消失
    fs.unlinkSync(path.join(tmpDir, 'new-file.ts'));
    await index.notifyMutated(['new-file.ts']);
    expect((await index.search('new-file')).hits).toEqual([]);

    // 与默认黑名单目录同名的普通文件 logs 不被误伤
    put('logs', 'plain file');
    await index.notifyMutated(['logs']);
    expect((await index.search('logs')).hits).toEqual([{ path: 'logs', isDirectory: false }]);

    // 被 .gitignore 忽略的新文件不进入索引
    put('drop.ignored', '');
    await index.notifyMutated(['drop.ignored']);
    expect((await index.search('drop')).hits).toEqual([]);

    // 新增子目录（含嵌套文件）经 notifyMutated 补扫其下全部内容
    put('new-module/sub/feature.ts', '');
    put('new-module/readme.md', '');
    await index.notifyMutated(['new-module']);
    const modHits = await index.search('new-module');
    expect(modHits.hits.map((h) => h.path).sort()).toEqual([
      'new-module',
      'new-module/readme.md',
      'new-module/sub',
      'new-module/sub/feature.ts',
    ]);

    // 删除整个子目录后目录与全部后代一并清除
    fs.rmSync(path.join(tmpDir, 'new-module'), { recursive: true, force: true });
    await index.notifyMutated(['new-module']);
    expect((await index.search('new-module')).hits).toEqual([]);
    expect((await index.search('feature')).hits).toEqual([]);
  });

  it('一次注入 >200 条变更触发双缓冲重建：重建期间旧索引零空窗，完成后原子切换新索引', async () => {
    put('legacy-file.ts', 'old');
    put('gate-dir/.gitignore', CIPHER_HEAD);

    let blockRebuild = false;
    const rebuildEntered = createDeferred<void>();
    const rebuildRelease = createDeferred<Buffer | null>();

    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async () => {
            if (!blockRebuild) {
              return Buffer.from('*.skip\n', 'utf-8');
            }
            rebuildEntered.resolve();
            return rebuildRelease.promise;
          },
        },
      }),
    );
    await index.start();
    expect((await index.search('legacy-file')).hits).toEqual([
      { path: 'legacy-file.ts', isDirectory: false },
    ]);

    // 磁盘上删除旧文件并创建 205 个新文件，开启重建挂起门
    fs.unlinkSync(path.join(tmpDir, 'legacy-file.ts'));
    const stormPaths: string[] = ['legacy-file.ts'];
    for (let i = 0; i < WATCH_REBUILD_THRESHOLD + 5; i++) {
      const rel = `storm/item-${String(i).padStart(3, '0')}.ts`;
      put(rel, '');
      stormPaths.push(rel);
    }
    blockRebuild = true;

    // 注入 >200 条变更触发双缓冲重建（不先 await，观测中间态）
    const rebuildPromise = index.notifyMutated(stormPaths);
    await rebuildEntered.promise;

    // 重建期间：isReady 保持 true、isIndexing 为 true，search 立刻命中旧索引无空窗且 indexing === false
    expect(index.isReady()).toBe(true);
    expect(index.isIndexing()).toBe(true);
    const duringOld = await index.search('legacy-file');
    expect(duringOld.indexing).toBe(false);
    expect(duringOld.hits).toEqual([{ path: 'legacy-file.ts', isDirectory: false }]);
    const duringNew = await index.search('item-204');
    expect(duringNew.hits).toEqual([]);

    // 放行重建，完成后原子切换至新索引
    rebuildRelease.resolve(Buffer.from('*.skip\n', 'utf-8'));
    await rebuildPromise;

    expect(index.isReady()).toBe(true);
    expect(index.isIndexing()).toBe(false);
    expect((await index.search('legacy-file')).hits).toEqual([]);
    expect((await index.search('item-204')).hits).toEqual([
      { path: 'storm/item-204.ts', isDirectory: false },
    ]);
  });

  it('enableWatch: true 外部写入真实文件与修改 .gitignore 经防抖进入索引，stopWatcher/dispose 彻底停用', async () => {
    put('base.ts', '');
    put('watch-target.tmp', 'initially visible');

    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: true }));
    await index.start();
    expect((await index.search('watch-target')).hits).toHaveLength(1);

    // macOS libuv FSEventStreamStart 在后台 CFRunLoop 线程异步挂接，极小夹具 start()
    // 耗时 <1ms，高并发临时目录压测下需短暂等待流就绪再模拟外部写入
    await new Promise((r) => setTimeout(r, 120));

    // 外部写入新文件（含与黑名单目录同名的普通文件 build），经防抖自动进入索引
    put('external-created.ts', 'hello');
    put('build', 'regular file named build');
    await vi.waitFor(
      async () => {
        const res = await index.search('external-created');
        expect(res.hits).toEqual([{ path: 'external-created.ts', isDirectory: false }]);
      },
      { timeout: 5000, interval: 50 },
    );
    await vi.waitFor(
      async () => {
        const res = await index.search('build');
        expect(res.hits).toEqual([{ path: 'build', isDirectory: false }]);
      },
      { timeout: 5000, interval: 50 },
    );

    // 外部写入根 .gitignore 忽略 *.tmp：必须先于 hasAlwaysIgnoredPathSegment 识别，触发双缓冲重建
    put('.gitignore', '*.tmp\n');
    await vi.waitFor(
      async () => {
        const res = await index.search('watch-target');
        expect(res.hits).toEqual([]);
      },
      { timeout: 5000, interval: 50 },
    );

    // stopWatcher 后外部写入不再自动进入索引，且仍保留旧内存索引可查
    index.stopWatcher();
    put('after-stop-watcher.ts', '');
    await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 150));
    expect((await index.search('after-stop-watcher')).hits).toEqual([]);
    expect((await index.search('external-created')).hits).toHaveLength(1);

    // dispose 后彻底释放状态且不再抛错
    index.dispose();
    expect(index.isReady()).toBe(false);
    expect(index.isIndexing()).toBe(false);
    expect(index.listFolderManifest('.', 10)).toBeNull();
    expect(await index.search('external-created')).toEqual({
      hits: [],
      truncated: false,
      totalMatched: 0,
      indexing: false,
    });
  }, 15_000);

  it('notifyMutated 收到 .gitignore 变更触发全量重建；不存在的根目录安全降级不抛错', async () => {
    put('keep.ts', '');
    put('drop.log', '');
    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();
    expect((await index.search('drop')).hits).toHaveLength(1);

    // 写入 .gitignore 并通过 notifyMutated 通知，须触发全量重建使规则生效
    put('.gitignore', '*.log\n');
    await index.notifyMutated(['.gitignore']);
    expect((await index.search('drop')).hits).toEqual([]);
    expect((await index.search('keep')).hits).toHaveLength(1);

    // 不存在的根目录：mountWatcher 优雅降级、扫描安全完成为空索引不抛错
    const warnCalls: string[] = [];
    const missingIdx = trackIndex(
      new WorkspaceFileIndex(path.join(tmpDir, 'does-not-exist'), {
        enableWatch: true,
        ignoreHooks: {
          logWarn: (msg) => warnCalls.push(msg),
        },
      }),
    );
    await missingIdx.start();
    expect(missingIdx.isReady()).toBe(true);
    expect(warnCalls.length).toBeGreaterThanOrEqual(1);
    expect(await missingIdx.search('anything')).toEqual({
      hits: [],
      truncated: false,
      totalMatched: 0,
      indexing: false,
    });
  });

  it('fs.watch 运行期报错优雅降级并在超过 STALE_REFRESH_MS 后通过 search 后台静默双缓冲刷新', async () => {
    put('initial.ts', '');
    const warnCalls: string[] = [];
    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: true,
        ignoreHooks: {
          logWarn: (msg) => warnCalls.push(msg),
        },
      }),
    );
    await index.start();

    // 模拟 Linux inotify ENOSPC 运行期 error 事件，触发真实 error 监听器降级
    const watcher = index['watcher'];
    expect(watcher).not.toBeNull();
    watcher!.emit('error', Object.assign(new Error('ENOSPC: limit reached'), { code: 'ENOSPC' }));
    expect(index['watcher']).toBeNull();
    expect(warnCalls.length).toBeGreaterThanOrEqual(1);

    // 降级后外部写入新文件，未超 STALE_REFRESH_MS 不触发后台重扫
    put('stale-refreshed.ts', 'fresh');
    const beforeStale = await index.search('stale-refreshed');
    expect(beforeStale.hits).toEqual([]);
    expect(index.isIndexing()).toBe(false);

    // 模拟时间推进超过 STALE_REFRESH_MS：search 先秒回旧索引，同时后台触发双缓冲重建
    const futureNow = Date.now() + STALE_REFRESH_MS + 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
    try {
      const immediate = await index.search('initial');
      expect(immediate.indexing).toBe(false);
      expect(immediate.hits).toEqual([{ path: 'initial.ts', isDirectory: false }]);

      await vi.waitFor(
        async () => {
          const refreshed = await index.search('stale-refreshed');
          expect(refreshed.hits).toEqual([{ path: 'stale-refreshed.ts', isDirectory: false }]);
        },
        { timeout: 5000, interval: 50 },
      );
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('7. 增量安全与状态一致性回归锁（符号链接祖先 / 双缓冲串行提交 / 一致性缺口）', () => {
  it('notifyMutated 不得穿透符号链接目录祖先，绝不逃逸收录外部文件或进入目录环', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-outside-mut-'));
    try {
      fs.writeFileSync(path.join(outsideDir, 'secret-outside.txt'), 'secret');
      fs.mkdirSync(path.join(outsideDir, 'outside-sub'), { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'outside-sub/nested-secret.txt'), 'nested');

      put('real/inside.txt', 'ok');
      fs.symlinkSync(outsideDir, path.join(tmpDir, 'escape-dir'), 'dir');
      fs.symlinkSync(tmpDir, path.join(tmpDir, 'loop-dir'), 'dir');

      const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
      await index.start();

      // 初始状态：符号链接按非目录条目收录，外部与环内内容均不在索引
      expect((await index.search('escape-dir')).hits).toEqual([
        { path: 'escape-dir', isDirectory: false },
      ]);

      // 经增量通知尝试穿透符号链接祖先（外部文件、外部子目录、自环目录）
      await index.notifyMutated([
        'escape-dir/secret-outside.txt',
        'escape-dir/outside-sub',
        'loop-dir/real',
      ]);

      expect((await index.search('secret-outside')).hits).toEqual([]);
      expect((await index.search('nested-secret')).hits).toEqual([]);
      expect((await index.search('outside-sub')).hits).toEqual([]);
      expect((await index.search('loop-dir/real')).hits).toEqual([]);
      // escape-dir 自身不得被篡改为 isDirectory: true
      expect((await index.search('escape-dir')).hits).toEqual([
        { path: 'escape-dir', isDirectory: false },
      ]);
      // real/inside.txt 仍只存在一条合法记录
      expect((await index.search('inside')).hits).toEqual([
        { path: 'real/inside.txt', isDirectory: false },
      ]);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('双缓冲提交与 mutationChain 严格串行：早先启动的慢增量变更不得回写新提交缓冲', async () => {
    put('keep.ts', '');
    put('stale.tmp', '');
    put('dir-slow/.gitignore', CIPHER_HEAD);
    put('dir-slow/child.ts', '');

    let gateSlowMutation = false;
    let slowGateHit = false;
    const slowMutationEntered = createDeferred<void>();
    const slowMutationRelease = createDeferred<Buffer | null>();

    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async (absPath) => {
            if (gateSlowMutation && !slowGateHit && absPath.includes('dir-slow')) {
              slowGateHit = true;
              slowMutationEntered.resolve();
              return slowMutationRelease.promise;
            }
            return Buffer.from('*.never\n', 'utf-8');
          },
        },
      }),
    );
    await index.start();
    expect((await index.search('child')).hits).toEqual([
      { path: 'dir-slow/child.ts', isDirectory: false },
    ]);

    // 1. 重建开始前先启动一个慢增量变更，停在 dir-slow 子树扫描的 await 上
    gateSlowMutation = true;
    const slowMutationPromise = index.notifyMutated(['dir-slow']);
    await slowMutationEntered.promise;

    // 2. 磁盘删除 dir-slow/child.ts 并写入根 .gitignore 忽略 *.tmp，随后触发全量双缓冲重建
    //    （注意：重建的 dir-slow 扫描立刻放行，因此其 runBfsScan 会早于慢增量变更完成）
    fs.unlinkSync(path.join(tmpDir, 'dir-slow/child.ts'));
    put('.gitignore', '*.tmp\n');
    const rebuildPromise = index.notifyMutated(['.gitignore']);

    // 等待一小段时间确保重建的 runBfsScan 已完成并排队在 mutationChain 上等待慢增量结束
    await new Promise((r) => setTimeout(r, 40));

    // 3. 放行旧增量任务，等待两者全部结束
    slowMutationRelease.resolve(Buffer.from('*.never\n', 'utf-8'));
    await Promise.all([slowMutationPromise, rebuildPromise]);

    // 断言：重建结果晚于旧增量任务在 mutationChain 上提交，已删除文件绝不复活且新规则生效
    expect((await index.search('child')).hits).toEqual([]);
    expect((await index.search('stale')).hits).toEqual([]);
    expect((await index.search('keep')).hits).toEqual([{ path: 'keep.ts', isDirectory: false }]);
  });

  it('提交重放期间抵达的新增量变更不得泄漏滞留在 inFlightMutations 中', async () => {
    put('gate-dir/.gitignore', CIPHER_HEAD);
    put('replay-dir/.gitignore', CIPHER_HEAD);
    put('base.ts', '');

    let phase: 'init' | 'rebuild' | 'commit-replay' = 'init';
    const rebuildEntered = createDeferred<void>();
    const rebuildRelease = createDeferred<Buffer | null>();
    const replayEntered = createDeferred<void>();
    const replayRelease = createDeferred<Buffer | null>();

    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async (absPath) => {
            if (phase === 'rebuild' && absPath.includes('gate-dir')) {
              rebuildEntered.resolve();
              return rebuildRelease.promise;
            }
            if (phase === 'commit-replay' && absPath.includes('replay-dir')) {
              // 仅阻塞提交阶段重放的 replay-dir 扫描
              replayEntered.resolve();
              return replayRelease.promise;
            }
            return Buffer.from('*.never\n', 'utf-8');
          },
        },
      }),
    );
    await index.start();

    // 1. 开启双缓冲重建并挂起在 gate-dir（此时 replay-dir 已被本轮 BFS 扫完）
    phase = 'rebuild';
    const stormPaths = Array.from({ length: WATCH_REBUILD_THRESHOLD + 2 }, (_, i) => `s${i}.ts`);
    const rebuildPromise = index.notifyMutated(stormPaths);
    await rebuildEntered.promise;

    // 2. 重建途中写入 replay-dir/added.ts 并通知，先落在旧缓冲并记入 inFlightMutations
    put('replay-dir/added.ts', '');
    await index.notifyMutated(['replay-dir']);

    // 3. 切入 commit-replay 拦截并放行 rebuild，使其精确停在提交重放窗口内
    phase = 'commit-replay';
    rebuildRelease.resolve(Buffer.from('*.never\n', 'utf-8'));
    await replayEntered.promise;

    // 4. 在提交重放窗口内抵达新的增量变更
    put('late-during-replay.ts', '');
    const latePromise = index.notifyMutated(['late-during-replay.ts']);

    // 5. 放行重放并等待全部落定
    replayRelease.resolve(Buffer.from('*.never\n', 'utf-8'));
    await Promise.all([rebuildPromise, latePromise]);

    // 断言：inFlightMutations 必须彻底清零（零泄漏），且 late-during-replay.ts 已正确收录
    expect(index['inFlightMutations'].size).toBe(0);
    expect((await index.search('late-during-replay')).hits).toEqual([
      { path: 'late-during-replay.ts', isDirectory: false },
    ]);
    expect((await index.search('replay-dir/added')).hits).toEqual([
      { path: 'replay-dir/added.ts', isDirectory: false },
    ]);
  });

  it('watch 命中既有目录时，普通文件被替换为目录须补扫其全部子孙', async () => {
    put('parent/module-a', 'originally a file');
    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();

    expect((await index.search('module-a')).hits).toEqual([
      { path: 'parent/module-a', isDirectory: false },
    ]);

    // 磁盘上把普通文件 parent/module-a 替换为包含深层子项的目录
    fs.unlinkSync(path.join(tmpDir, 'parent/module-a'));
    put('parent/module-a/child.ts', '');
    put('parent/module-a/nested/deep.ts', '');

    // 直接触发 watch 路径对既有目录 parent 的单层核对（覆盖 syncExistingDirDirectChildren 的 file→dir 分支）
    await index['applyIncrementalMutations'](['parent'], 'watch');

    expect((await index.search('parent/module-a')).hits.map((h) => h.path).sort()).toEqual([
      'parent/module-a',
      'parent/module-a/child.ts',
      'parent/module-a/nested',
      'parent/module-a/nested/deep.ts',
    ]);
    const dirHit = (await index.search('parent/module-a')).hits.find(
      (h) => h.path === 'parent/module-a',
    );
    expect(dirHit?.isDirectory).toBe(true);
  });

  it('同批先写入 upserts 后被删除或目录变文件时，不得在合并阶段复活已删条目', async () => {
    put('sub/victim.ts', '');
    put('sub/gate/.gitignore', CIPHER_HEAD);

    let deleteDuringSubScan = false;
    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async () => {
            if (deleteDuringSubScan) {
              deleteDuringSubScan = false;
              // sub 的 BFS 已收录 sub/victim.ts 后、同一批处理到第二项 sub/victim.ts 前删除它
              fs.rmSync(path.join(tmpDir, 'sub/victim.ts'), { force: true });
            }
            return Buffer.from('*.never\n', 'utf-8');
          },
        },
      }),
    );
    await index.start();

    deleteDuringSubScan = true;
    await index.notifyMutated(['sub', 'sub/victim.ts']);
    expect((await index.search('victim')).hits).toEqual([]);

    // 同一批先扫描 dir2（写入 dir2/inner.ts 到 upserts），后 dir2 变为同名普通文件
    put('dir2/inner.ts', '');
    put('dir2/gate2/.gitignore', CIPHER_HEAD);
    await index.notifyMutated(['dir2']);
    expect((await index.search('inner')).hits).toEqual([
      { path: 'dir2/inner.ts', isDirectory: false },
    ]);

    let replaceDirWithFile = false;
    const index2 = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          readEncryptedFallback: async (absPath) => {
            if (replaceDirWithFile && absPath.includes('gate2')) {
              replaceDirWithFile = false;
              fs.rmSync(path.join(tmpDir, 'dir2'), { recursive: true, force: true });
              put('dir2', 'now a plain file');
            }
            return Buffer.from('*.never\n', 'utf-8');
          },
        },
      }),
    );
    await index2.start();
    replaceDirWithFile = true;
    // 同批：先处理 dir2/inner.ts（会把 dir2 与 dir2/inner.ts 写入 upserts），但这里通过
    // 先处理 ['dir2', 'dir2/inner.ts'] 或先扫描 ['dir2/gate2', 'dir2'] 验证目录变文件清理 upserts 子孙
    await index2.notifyMutated(['dir2/gate2', 'dir2']);
    expect((await index2.search('dir2')).hits).toEqual([{ path: 'dir2', isDirectory: false }]);
    expect((await index2.search('gate2')).hits).toEqual([]);
    expect((await index2.search('inner')).hits).toEqual([]);
  });

  it('增量补扫新增子目录（notify 与 watch 路径）命中密文 .gitignore 时须同步 hasSkippedEncryptedGitignore', async () => {
    put('plain.ts', '');
    const index = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await index.start();
    expect(index.hasSkippedEncryptedGitignore()).toBe(false);

    // 路径 A：notifyMutated 补扫新增含密文 .gitignore 的子目录
    put('enc-notify/.gitignore', CIPHER_HEAD);
    put('enc-notify/a.ts', '');
    await index.notifyMutated(['enc-notify']);
    expect(index.hasSkippedEncryptedGitignore()).toBe(true);

    // 路径 B：watch 单层核对既有目录时发现含密文 .gitignore 的新子目录
    put('parent/keep.ts', '');
    const indexWatch = trackIndex(new WorkspaceFileIndex(tmpDir, { enableWatch: false }));
    await indexWatch.start();
    // 清理 enc-notify 使 indexWatch 初始无密文跳过
    fs.rmSync(path.join(tmpDir, 'enc-notify'), { recursive: true, force: true });
    await indexWatch.notifyMutated(['.gitignore']);
    expect(indexWatch.hasSkippedEncryptedGitignore()).toBe(false);

    put('parent/enc-child/.gitignore', CIPHER_HEAD);
    put('parent/enc-child/b.ts', '');
    await indexWatch['applyIncrementalMutations'](['parent'], 'watch');
    expect(indexWatch.hasSkippedEncryptedGitignore()).toBe(true);
  });

  it('dispose() 立即清空在途 activeScanPromise，且销毁后触发 degradeWatcher 不写告警也不变更状态', async () => {
    put('gate/.gitignore', CIPHER_HEAD);
    put('gate/a.ts', '');

    const scanEntered = createDeferred<void>();
    const scanRelease = createDeferred<Buffer | null>();
    const logWarn = vi.fn();

    const index = trackIndex(
      new WorkspaceFileIndex(tmpDir, {
        enableWatch: false,
        ignoreHooks: {
          logWarn,
          readEncryptedFallback: async () => {
            scanEntered.resolve();
            return scanRelease.promise;
          },
        },
      }),
    );

    const startPromise = index.start();
    await scanEntered.promise;
    expect(index['activeScanPromise']).not.toBeNull();

    // 扫描仍在途时 dispose()：立即清空 activeScanPromise，避免泄漏 Promise 引用
    index.dispose();
    expect(index['activeScanPromise']).toBeNull();

    // 销毁后即便有迟到 watcher error 回调触达 degradeWatcher，也不应记 warn 或改 watchDegraded
    logWarn.mockClear();
    index['degradeWatcher'](new Error('late watcher error'));
    expect(logWarn).not.toHaveBeenCalled();
    expect(index['watchDegraded']).toBe(false);

    scanRelease.resolve(null);
    await startPromise;
  });
});

describe('worker 隔离约束：零 electron 运行期依赖', () => {
  it('workspace-file-index.ts 与 workspace-fs.ts 源码均不引入 electron', () => {
    const idxSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/files/index/workspace-file-index.ts'),
      'utf-8',
    );
    const fsSrc = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/files/workspace-fs.ts'),
      'utf-8',
    );
    expect(idxSrc).not.toMatch(/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/);
    expect(fsSrc).not.toMatch(/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/);
  });
});
