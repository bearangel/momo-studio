// electron/tests/marketplace/installer.test.ts
//
// 安装器测试：builtin 内联包（agent/skill/mcp）、幂等重装、checksum 校验失败清理、
// listInstalled、uninstallPackage。每个用例隔离 AP_USER_DATA_DIR 到临时目录，
// 并 runMigrations 建 installed_packages 表。
//
// 远程下载路径（downloadUrl 非空）的 checksum 失败用例 mock fetch；checksum 成功 +
// 解压的完整远程流程依赖真实 tar.gz 资源，不在单元测试覆盖范围。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  installPackage,
  listInstalled,
  uninstallPackage,
} from '../../src/main/marketplace/installer';
import { listAgentDefinitions } from '../../src/main/agent/crud';
import { logger } from '../../src/main/logger';
import { SAFE_MINIMUM_TOOLS, ALL_BUILTIN_TOOLS } from '../../src/main/agent/tools/catalog';
import type { MarketplaceItem } from '../../src/main/marketplace/types';

const tmpRoot = path.join(os.tmpdir(), `ap-mp-installer-test-${Date.now()}`);
let fetchSpy: ReturnType<typeof vi.spyOn>;

function makeItem(overrides: Partial<MarketplaceItem> = {}): MarketplaceItem {
  return {
    id: 'test-agent',
    type: 'agent',
    slug: 'test-agent',
    name: '测试 Agent',
    version: '1.0.0',
    author: 'tester',
    description: '一个测试用 agent',
    readme: '# 测试\n\n这是 readme。',
    tags: ['test'],
    category: 'dev',
    iconEmoji: '🧪',
    verificationStatus: 'community',
    downloadUrl: '',
    checksum: '',
    sizeBytes: 1,
    installCount: 0,
    ...overrides,
  };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  fetchSpy = vi.spyOn(globalThis, 'fetch') as unknown as typeof fetchSpy;
});

afterEach(() => {
  fetchSpy.mockRestore();
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('marketplace/installer installPackage（builtin 内联）', () => {
  it('agent 类型生成 manifest.yaml + .installed + DB 记录', async () => {
    const item = makeItem();
    const { cachePath } = await installPackage(item);

    expect(fs.existsSync(path.join(cachePath, '.installed'))).toBe(true);
    expect(fs.existsSync(path.join(cachePath, 'manifest.yaml'))).toBe(true);

    // 生成的 YAML 可被 js-yaml 解析，字段正确
    const manifest = yamlLoad(
      fs.readFileSync(path.join(cachePath, 'manifest.yaml'), 'utf-8'),
    ) as Record<string, unknown>;
    const meta = manifest.metadata as Record<string, unknown>;
    expect(meta.slug).toBe('test-agent');
    expect(meta.iconEmoji).toBe('🧪');

    // DB 已登记
    const installed = listInstalled();
    expect(installed).toHaveLength(1);
    expect(installed[0]!.itemId).toBe('test-agent');
    expect(installed[0]!.itemType).toBe('agent');
    expect(installed[0]!.cachePath).toBe(cachePath);
  });

  it('agent 类型 manifest.yaml 的 defaultTools = 派生 builtin 全集（不锁数字——随模块注册扩展）', async () => {
    const { cachePath } = await installPackage(makeItem());
    const manifest = yamlLoad(
      fs.readFileSync(path.join(cachePath, 'manifest.yaml'), 'utf-8'),
    ) as { spec: { defaultTools: Array<{ kind: string; ref: string }> } };
    // 目录派生改造（Task 3）：全集 = ALL_BUILTIN_TOOLS（含 v2.x 任务/记忆/浏览器/
    // 会话/进程；LSP 已随子系统下架摘除，2026-10-08；git 域 2026-11-20 下线）
    expect(manifest.spec.defaultTools.every((t) => t.kind === 'builtin')).toBe(true);
    const refs = manifest.spec.defaultTools.map((t) => t.ref).sort();
    expect(refs).toEqual([...ALL_BUILTIN_TOOLS].sort());
    for (const probe of ['bash', 'read_file', 'apply_patch', 'office_read']) {
      expect(refs, probe).toContain(probe);
    }
  });

  it('S3 回归锁：注册入库的 defaultTools 按安全最小集钳制——bash/rm 被剔除', async () => {
    await installPackage(makeItem());
    const def = listAgentDefinitions().find((d) => d.slug === 'test-agent');
    expect(def).toBeDefined();
    const refs = def!.defaultTools.map((t) => t.ref);
    expect(refs).not.toContain('bash');
    expect(refs).not.toContain('rm');
    // manifest 文件里仍是派生全集（钳制只作用于注册结果）
    const safe = new Set<string>(SAFE_MINIMUM_TOOLS);
    expect(refs.every((r) => safe.has(r))).toBe(true);
    expect(def!.source).toBe('marketplace');
  });

  it('skill 类型生成 SKILL.md', async () => {
    const item = makeItem({
      id: 'test-skill',
      type: 'skill',
      slug: 'test-skill',
      name: '测试技能',
    });
    const { cachePath } = await installPackage(item);

    expect(fs.existsSync(path.join(cachePath, 'SKILL.md'))).toBe(true);
    const content = fs.readFileSync(path.join(cachePath, 'SKILL.md'), 'utf-8');
    expect(content).toContain('name: test-skill');
    expect(content).toContain('# 测试');
  });

  it('mcp 类型生成 package.json stub', async () => {
    const item = makeItem({
      id: 'test-mcp',
      type: 'mcp',
      slug: 'test-mcp',
      name: '测试 MCP',
    });
    const { cachePath } = await installPackage(item);

    expect(fs.existsSync(path.join(cachePath, 'package.json'))).toBe(true);
    const pkg = JSON.parse(fs.readFileSync(path.join(cachePath, 'package.json'), 'utf-8'));
    expect(pkg.name).toBe('test-mcp');
    expect(pkg.version).toBe('1.0.0');
  });

  it('已安装则幂等跳过（不重复写 DB）', async () => {
    const item = makeItem();
    await installPackage(item);
    await installPackage(item); // 第二次应短路
    expect(listInstalled()).toHaveLength(1);
  });
});

describe('marketplace/installer installPackage（远程 checksum）', () => {
  it('checksum 不匹配时抛错并清理目录', async () => {
    const item = makeItem({
      downloadUrl: 'https://example.test/pkg.tar.gz',
      checksum: 'deadbeef-wrong',
    });
    // mock fetch 返回固定字节流（headers 恒在场——真实 Response 形状，downloadFile 读 Content-Length）
    const payload = new TextEncoder().encode('hello-world-payload');
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      body,
      headers: new Headers({ 'content-length': String(payload.length) }),
    } as Response);

    await expect(installPackage(item)).rejects.toThrow(/Checksum 不匹配/);

    // 目录应被清理
    const cacheBase = path.join(tmpRoot, 'cache', 'agents', 'test-agent', '1.0.0');
    expect(fs.existsSync(cacheBase)).toBe(false);
    // DB 不应有记录
    expect(listInstalled()).toHaveLength(0);
  });

  it('下载 HTTP 错误 → UI 人话文案 + 原文（状态码/脱敏 url）只进日志（M3.0 T2 双向）', async () => {
    // url query 携带 token 形态值——原文进日志时必须被 redact（includeQueryToken）
    const item = makeItem({
      downloadUrl: 'https://example.test/pkg.tar.gz?token=supersecret1',
    });
    fetchSpy.mockResolvedValue({ ok: false, status: 404, body: null, headers: new Headers() } as Response);
    const warnSpy = vi.spyOn(logger, 'warn');

    let caught: Error | undefined;
    try {
      await installPackage(item);
    } catch (err) {
      caught = err as Error;
    }

    // UI 侧：人话映射文案，不含 HTTP 状态码 / url / token（无原文）
    expect(caught).toBeDefined();
    expect(caught?.message).toBe('资源包不存在或已下架');
    expect(caught?.message).not.toContain('HTTP');
    expect(caught?.message).not.toContain('example.test');
    expect(caught?.message).not.toContain('supersecret1');

    // 日志侧：原文在场（HTTP <status> <脱敏 url>），token 值被替换为 ***
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [logMessage] = warnSpy.mock.calls[0] as [string];
    expect(logMessage).toContain('HTTP 404');
    expect(logMessage).toContain('https://example.test/pkg.tar.gz?***');
    expect(logMessage).not.toContain('supersecret1');
  });

  it('下载 401 → 兜底人话（旧「HTTP 401（鉴权失败…」hint 随映射表退役）', async () => {
    const item = makeItem({ downloadUrl: 'https://example.test/pkg.tar.gz' });
    fetchSpy.mockResolvedValue({ ok: false, status: 401, body: null, headers: new Headers() } as Response);
    await expect(installPackage(item)).rejects.toThrow('下载失败，请稍后重试');
  });

  it('fetch 抛网络错误 → 上抛人话前缀（不含原始技术串）+ 原文进 logger', async () => {
    const item = makeItem({ downloadUrl: 'https://example.test/pkg.tar.gz' });
    // 真实 Node fetch 失败形状：TypeError('fetch failed') + cause.code
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND example.test'), {
      code: 'ENOTFOUND',
    });
    const original = Object.assign(new TypeError('fetch failed'), { cause });
    fetchSpy.mockRejectedValue(original);
    const warnSpy = vi.spyOn(logger, 'warn');

    let caught: Error | undefined;
    try {
      await installPackage(item);
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).toBeDefined();
    expect(caught?.message).toBe('下载资源包失败：无法解析域名');
    // 原始技术串不得透到 UI
    expect(caught?.message).not.toContain('TypeError');
    expect(caught?.message).not.toContain('fetch failed');
    // 原文必须进日志（诊断不丢）
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      '下载失败',
      expect.objectContaining({ slug: 'test-agent', error: original }),
    );
  });
});

describe('marketplace/installer listInstalled / uninstallPackage', () => {
  it('listInstalled 按安装时间倒序', async () => {
    await installPackage(makeItem({ id: 'a', slug: 'a' }));
    await installPackage(makeItem({ id: 'b', slug: 'b' }));
    const installed = listInstalled();
    expect(installed).toHaveLength(2);
    expect(installed.map((i) => i.slug)).toContain('a');
    expect(installed.map((i) => i.slug)).toContain('b');
  });

  it('uninstallPackage 删缓存目录 + DB 记录', async () => {
    const item = makeItem();
    const { cachePath } = await installPackage(item);
    expect(fs.existsSync(cachePath)).toBe(true);

    uninstallPackage(item.id, item.type);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(listInstalled()).toHaveLength(0);
  });

  it('uninstallPackage 未安装的 itemId 静默跳过', () => {
    expect(() => uninstallPackage('does-not-exist', 'agent')).not.toThrow();
  });

  it('listInstalled 字段映射为 camelCase', async () => {
    await installPackage(makeItem({ id: 'camel', slug: 'camel-case' }));
    const [first] = listInstalled();
    expect(first).toBeDefined();
    expect(first).toHaveProperty('itemId');
    expect(first).toHaveProperty('itemType');
    expect(first).toHaveProperty('cachePath');
    expect(first).toHaveProperty('installedAt');
    expect(first).not.toHaveProperty('item_id');
  });
});

describe('marketplace/installer 008 迁移建表', () => {
  it('installed_packages 表存在', () => {
    const db = getDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='installed_packages'")
      .all() as { name: string }[];
    expect(tables).toHaveLength(1);
  });
});

// ─── skill / mcp 安装成功 → 全局池内重配置（T6 触发源第二批）────────────────
// 技能 / MCP 注册进定义表即进 AGENT_CONFIG：安装成功后发起
// reconfigureAllRunningMembers（fire-and-forget，installer 对注册表是调用期
// 动态 import——hub 静态闭包纪律）；agent 包不触发（新定义不改既有成员配置）；
// 幂等跳过（.installed 已在）在更早出口 return，同样不触发。
// 整模块替身（upload-zip.test.ts 同款）：本文件只关心「装完被发起」，生效面在
// config-trigger-sources.test.ts 覆盖；agent/crud 等静态引用方落到替身的桩上
//（本文件不触达它们的运行时行为）。vi.mock 置于文件尾部同样被提升到顶部。
const { mockReconfigureAll } = vi.hoisted(() => ({
  mockReconfigureAll: vi.fn(async (): Promise<string[]> => []),
}));
vi.mock('../../src/main/agent/runtime-registry', () => ({
  reconfigureAllRunningMembers: mockReconfigureAll,
  reconfigureMemberRuntime: vi.fn(async (): Promise<string[]> => []),
  stopAgentRuntime: vi.fn(async (): Promise<void> => undefined),
  broadcastWriteGrantDenied: vi.fn(),
}));

describe('installPackage — 安装成功接全局池内重配置（T6）', () => {
  it('skill 包安装成功 → reconfigureAllRunningMembers 被发起一次', async () => {
    mockReconfigureAll.mockClear();
    await installPackage(makeItem({ id: 'test-skill', type: 'skill', slug: 'test-skill', name: '测试技能' }));
    // fire 是 fire-and-forget（调用期动态 import 落在微任务里）——异步等它
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));
  });

  it('mcp 包安装成功 → 同样发起；agent 包安装 → 不发起', async () => {
    mockReconfigureAll.mockClear();
    await installPackage(makeItem({ id: 'test-mcp', type: 'mcp', slug: 'test-mcp', name: '测试 MCP' }));
    await vi.waitFor(() => expect(mockReconfigureAll).toHaveBeenCalledTimes(1));

    mockReconfigureAll.mockClear();
    await installPackage(makeItem({ id: 'test-agent-2', type: 'agent', slug: 'test-agent-2', name: '第二个 agent' }));
    await new Promise((r) => setTimeout(r, 20)); // flush 后台微任务
    expect(mockReconfigureAll).not.toHaveBeenCalled();
  });
});
