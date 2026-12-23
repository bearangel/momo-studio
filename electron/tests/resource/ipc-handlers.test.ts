// electron/tests/resource/ipc-handlers.test.ts
//
// Task 5 测试：resource IPC handlers 注册 + 4 通道路由。
// 重点验证 resource:delete 按 source+type 分流到对应底层删除函数。
//
// P3 Task 7 追加：resource:registerMcp（注册 custom mcp + 返回 ResourceItem）与
// resource:uploadSkill（转调 zip-uploader 返回 UploadedSkill[]）——注册面收敛到
// resource:* 命名空间（mcp:register / skill:uploadZip 退役）。
//
// P2 Task 4 追加：resource:registryList（hub provider 框架 IPC 面）。
// hub 模块整体 mock——provider 行为由 tests/resource/hub/* 单测覆盖。
// 2026-11-02 网络获取下线：registryProviders 通道删除（renderer 零消费死通道）、
// registryList 收敛 momo-hub 单源、marketplace/smithery 安装链用例随通道退役
//（smithery 存量卸载路由用例保留）。
//
// P2 Task 7 追加：resource:registerMcp 二态透传（remote 输入 transport/url 传给
// registerMcpDefinition）。真实 DB 全链往返由 register-mcp-remote-contract.test.ts
// 覆盖，本文件只锁 handler 的调用形状。
//
// P2.2 Task 6 追加：resource:getMcpConfig / resource:updateMcpConfig /
// resource:danglingMcpRefs 三通道（spec §4.1/§4.2/§4.3）。业务语义（三级降级 /
// compose 重组 / 悬空聚合）由 tests/resource/mcp-config.test.ts 真实 DB 覆盖，
// 本文件只锁 IPC 边界：通道注册、参数透传、返回保真、中文异常上抛、空入参防御。
//
// 技能包安装通道（2026-12-22）任务 2 追加：resource:uploadSkill 写入阶段部分失败
// （uploadSkillZip 抛 SkillInstallPartialError）→ 已有技能落盘时先广播一次
// resource:changed 再以同一 message 拒绝；零落盘与校验阶段整包拒绝不广播。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// mock electron 模块（ipcMain.handle 在测试环境不存在）。
// P2.3 Task 2：补 shell.openExternal spy——misc:openExternal 校验放行后的唯一副作用，
// 经 vi.hoisted 声明共享（同 smitheryList 先例，避免 mock 工厂提升导致 TDZ）。
const { shellOpenExternal, shellShowItemInFolder } = vi.hoisted(() => ({
  shellOpenExternal: vi.fn(),
  shellShowItemInFolder: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  shell: { openExternal: shellOpenExternal, showItemInFolder: shellShowItemInFolder },
  // T12：resource:install hub 分支经 hubInstallContext 读 app.getVersion()
  // （plugin 链 minAppVersion 闸）——边界 mock 仿真真实返回
  app: { getVersion: () => '2.1.0-test' },
}));

// mock library
vi.mock('../../src/main/resource/library', () => ({
  listResources: vi.fn(),
  resolveResourceById: vi.fn(),
}));

// mock 底层 delete/install
vi.mock('../../src/main/mcp/host-manager', () => ({
  deleteRegistered: vi.fn(),
  registerMcpDefinition: vi.fn(),
}));
vi.mock('../../src/main/skill/zip-uploader', () => ({
  deleteCustomSkill: vi.fn(),
  uploadSkillZip: vi.fn(),
}));

// 技能包安装通道（2026-12-22）任务 2：resource:uploadSkill 写入阶段部分失败时先广播一次
// resource:changed 再抛（设计 §6.2）——广播出口替身，断言调用事实（广播本身由
// resource/changed-emit 负责，无窗口可推时静默）。vi.mock 工厂会被提升到文件顶部——
// 共享替身须经 vi.hoisted 声明，避免 TDZ。
const { broadcastResourceChangedMock } = vi.hoisted(() => ({
  broadcastResourceChangedMock: vi.fn(),
}));
vi.mock('../../src/main/resource/changed-emit', () => ({
  RESOURCE_CHANGED_CHANNEL: 'resource:changed',
  broadcastResourceChanged: broadcastResourceChangedMock,
}));

// 技能库界面优化（2026-12-04）任务 6：三条技能通道的新依赖。目录定位 / 分类写入
// 的真实语义分别由 tests/skill/{locate,category}.test.ts 覆盖；内容读取用真实实现
// （纯文件系统叶子，无 DB/electron 依赖），降级形状才不是手写替身。本文件锁 IPC
// 边界：id 反解、中文错误文案、候选回退、参数透传与返回保真。
const { skillCategoryMock, skillLocateMock, skillCandidateMock, gitImportMocks } = vi.hoisted(
  () => ({
    skillCategoryMock: vi.fn(),
    skillLocateMock: vi.fn(),
    // 候选路径解析（评审 Important 2）：默认无候选——各用例按需给路径
    skillCandidateMock: vi.fn(() => null),
    gitImportMocks: {
      // 任务 6 起 importGitRepoSkills 带第二参分类——mock 以便断言透传形状
      importGitRepoSkills: vi.fn(),
      scanGitRepoSkills: vi.fn(),
    },
  }),
);
vi.mock('../../src/main/skill/category', () => ({ setSkillCategory: skillCategoryMock }));
vi.mock('../../src/main/skill/locate', () => ({
  locateSkillDir: skillLocateMock,
  resolveSkillDirCandidate: skillCandidateMock,
}));
vi.mock('../../src/main/skill/git-import', () => gitImportMocks);
vi.mock('../../src/main/agent/crud', () => ({
  deleteDefinition: vi.fn(),
  // P2.2 Task 5：卸载级联 helper——返回空名单（IPC 路由层只锁调用事实，
  // 真实级联语义由 tests/agent/crud-remove-mcp-refs.test.ts 真 DB 覆盖）
  removeMcpRefsFromAgents: vi.fn(() => []),
  // library-store-split：registryList builtin 分支直连 listMarketplaceResources →
  // fromCatalogItem 消费 listAgentDefinitions（builtin agent 启用态）——
  // mock 须提供该导出（空表仿真）
  listAgentDefinitions: vi.fn(() => []),
}));
// listInstalled 同因 fromCatalogItem 被消费（已装判定）——按用例覆写
const { installerListInstalled } = vi.hoisted(() => ({ installerListInstalled: vi.fn() }));
vi.mock('../../src/main/marketplace/installer', () => ({
  installPackage: vi.fn(),
  uninstallPackage: vi.fn(),
  listInstalled: installerListInstalled,
}));

// P2 Task 4：hub provider 注册表 mock（真实行为由 tests/resource/hub/* 覆盖）。
// 2026-11-02 网络获取下线后 HUB_PROVIDERS 仅 momo-hub——mock 单 provider 锁
// registryList 的透传委托面（smithery provider 已退役）。
// vi.mock 工厂会被提升到文件顶部——共享 spy 须经 vi.hoisted 声明，避免 TDZ。
const { hubProviderList } = vi.hoisted(() => ({
  hubProviderList: vi.fn(),
}));
vi.mock('../../src/main/resource/hub', () => ({
  HUB_PROVIDERS: [
    {
      key: 'hub', label: 'momo-hub', region: 'cn',
      types: ['agent', 'mcp', 'skill', 'plugin'],
      list: hubProviderList,
    },
  ],
}));

// P2 Task 5：hub 安装/卸载模块 mock（真实链路由 tests/resource/hub-install.test.ts
// 以真实 DB + fetch 桩覆盖；本文件只测 IPC 路由分支）。
// P2.1 Task 5：bundle-import（DXT/MCPB 本地包导入）——真实行为由
// tests/mcp/bundle-import.test.ts 以真实 DB + AdmZip 全量覆盖；本文件仅测
// IPC handler 的转调与 delete 分支路由。
const { hubInstallMocks } = vi.hoisted(() => ({
  hubInstallMocks: {
    uninstallHubMcp: vi.fn(),
    listHubInstalledResources: vi.fn(() => []),
    // M1 Task 10：momo-hub 第五源安装/卸载（真实链路由 tests/resource/
    // hub-install.e2e.test.ts 以真 mock hub + 真归档覆盖；本文件只锁 IPC 路由）
    installHubPackage: vi.fn(async () => ({ cachePath: '/tmp/hub-cache' })),
    uninstallHubPackage: vi.fn(),
  },
}));
vi.mock('../../src/main/resource/hub-install', () => hubInstallMocks);
vi.mock('../../src/main/mcp/bundle-import', () => ({
  parseMcpBundle: vi.fn(),
  importMcpBundle: vi.fn(),
  uninstallMcpBundle: vi.fn(),
  isBundleInstalled: vi.fn(() => false),
  resolveBundleCommand: vi.fn(),
}));

// P2.2 Task 6：MCP 配置编辑/悬空引用服务 mock（真实链路由 tests/resource/
// mcp-config.test.ts 以真实 DB 覆盖；本文件只锁 IPC 透传形状）
const { mcpConfigMocks } = vi.hoisted(() => ({
  mcpConfigMocks: {
    getMcpConfigView: vi.fn(),
    updateRemoteMcpConfig: vi.fn(),
    listDanglingMcpRefs: vi.fn((): unknown[] => []),
  },
}));
vi.mock('../../src/main/resource/mcp-config', () => mcpConfigMocks);

// mock fetchCatalog：library 模块被整体 mock 后主链不消费——但 resource/custom
// 等真实传递模块可能间接触达，保持本地化直读语义的最小桩（零网络）。
vi.mock('../../src/main/marketplace/client', () => ({
  fetchCatalog: vi.fn(async () => ({
    version: '1.0',
    updatedAt: '2026-11-02',
    items: [],
  })),
}));

import { ipcMain } from 'electron';
import { registerResourceHandlers } from '../../src/main/resource/ipc.handlers';
import { listResources, resolveResourceById } from '../../src/main/resource/library';
import { deleteRegistered, registerMcpDefinition } from '../../src/main/mcp/host-manager';
import { deleteCustomSkill, uploadSkillZip } from '../../src/main/skill/zip-uploader';
// SkillInstallPartialError 用真实类：handler 以 instanceof 认它，替身拒绝时必须是同一个类
import { SkillInstallPartialError } from '../../src/main/skill/archive-install';
import { logger } from '../../src/main/logger';
import { setSkillCategory } from '../../src/main/skill/category';
import { locateSkillDir, resolveSkillDirCandidate } from '../../src/main/skill/locate';
import { importGitRepoSkills } from '../../src/main/skill/git-import';
import {
  parseMcpBundle,
  importMcpBundle,
  uninstallMcpBundle,
  isBundleInstalled,
} from '../../src/main/mcp/bundle-import';
import { deleteDefinition, removeMcpRefsFromAgents } from '../../src/main/agent/crud';
import { setBuiltinAgentsDir } from '../../src/main/agent/builtin';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('registerResourceHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerResourceHandlers();
  });

  it('注册 6 个 IPC 通道', () => {
    const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(channels).toEqual(
      expect.arrayContaining([
        'resource:list',
        'resource:getDetail',
        'resource:install',
        'resource:delete',
        'resource:registerMcp',
        'resource:uploadSkill',
        // P2.1 Task 5：DXT/MCPB 本地包两阶段导入通道
        'resource:parseMcpBundle',
        'resource:importMcpBundle',
        // 网络获取下线回归锁：安装/浏览通道面不再回潮
        'resource:registryList',
      ]),
    );
    // 死通道与 smithery 二段通道已删除（2026-11-02 网络获取下线）
    expect(channels).not.toContain('resource:installSmitheryRemote');
    expect(channels).not.toContain('resource:registryProviders');
  });

  it('resource:list 调 listResources(filter)', async () => {
    (listResources as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const listCall = calls.find((c: unknown[]) => c[0] === 'resource:list');
    const handler = listCall![1] as (evt: unknown, filter: unknown) => Promise<unknown>;
    await handler({}, { type: 'mcp' });
    expect(listResources).toHaveBeenCalledWith({ type: 'mcp' });
  });

  it('resource:delete custom-mcp-* 路由到 deleteRegistered', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'custom-mcp-github',
      type: 'mcp',
      source: 'custom',
      slug: 'github',
      removable: true,
      name: 'github',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await handler({}, 'custom-mcp-github');
    expect(deleteRegistered).toHaveBeenCalledWith('github');
    // P2.2 Task 5：直删断面删行成功后级联清理 agent 引用
    expect(removeMcpRefsFromAgents).toHaveBeenCalledWith('github');
  });

  it('resource:delete builtin-* 抛错（不可移除）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'builtin-agent-pm',
      source: 'builtin',
      removable: false,
      name: 'PM',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await expect(handler({}, 'builtin-agent-pm')).rejects.toThrow(/系统预置不可移除/);
  });

  it('resource:delete custom-skill-* 路由到 deleteCustomSkill', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'custom-skill-xlsx',
      type: 'skill',
      source: 'custom',
      slug: 'xlsx',
      removable: true,
      name: 'xlsx',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await handler({}, 'custom-skill-xlsx');
    expect(deleteCustomSkill).toHaveBeenCalledWith('xlsx');
  });

  it('resource:delete custom-agent-* 路由到 deleteDefinition', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'custom-agent-uuid1',
      type: 'agent',
      source: 'custom',
      slug: 'uuid1',
      removable: true,
      name: 'my agent',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await handler({}, 'custom-agent-uuid1');
    expect(deleteDefinition).toHaveBeenCalledWith('uuid1');
  });

  it('resource:registerMcp 转调 registerMcpDefinition（source=custom，id/version 主进程补全）', async () => {
    const item = {
      id: 'custom-mcp-github',
      type: 'mcp',
      source: 'custom',
      slug: 'github',
      name: 'github',
      description: '自定义 MCP（npx）',
      installed: true,
      installable: false,
      removable: true,
    };
    (listResources as ReturnType<typeof vi.fn>).mockResolvedValueOnce([item]);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const registerCall = calls.find((c: unknown[]) => c[0] === 'resource:registerMcp');
    const handler = registerCall![1] as (
      evt: unknown,
      config: { name: string; command: string; args?: string[]; env?: Record<string, string> },
    ) => Promise<unknown>;
    const result = await handler({}, {
      name: 'github',
      command: 'npx',
      args: ['-y', 'server.js'],
      env: { API_KEY: 'secret' },
    });
    expect(registerMcpDefinition).toHaveBeenCalledTimes(1);
    const config = (registerMcpDefinition as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(config).toMatchObject({
      name: 'github',
      command: 'npx',
      args: ['-y', 'server.js'],
      env: { API_KEY: 'secret' },
      source: 'custom',
    });
    // stdio 路径不受二态扩展污染：不传 transport/url 时两字段不落入注册配置
    expect(config.transport).toBeUndefined();
    expect(config.url).toBeUndefined();
    expect(typeof config.id).toBe('string');
    expect((config.id as string).length).toBeGreaterThan(0);
    expect(typeof config.version).toBe('string');
    expect((config.version as string).length).toBeGreaterThan(0);
    expect(result).toBe(item);
  });

  it('resource:registerMcp remote 输入透传 transport/url（command 空串占位）', async () => {
    const item = {
      id: 'custom-mcp-weather',
      type: 'mcp',
      source: 'custom',
      slug: 'weather',
      name: 'weather',
      description: '自定义 MCP（）',
      installed: true,
      installable: false,
      removable: true,
    };
    (listResources as ReturnType<typeof vi.fn>).mockResolvedValueOnce([item]);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const registerCall = calls.find((c: unknown[]) => c[0] === 'resource:registerMcp');
    const handler = registerCall![1] as (
      evt: unknown,
      config: {
        name: string;
        command: string;
        transport?: 'stdio' | 'streamable_http';
        url?: string;
      },
    ) => Promise<unknown>;
    const result = await handler({}, {
      name: 'weather',
      command: '',
      transport: 'streamable_http',
      url: 'https://mcp.example.com/sse',
    });
    expect(registerMcpDefinition).toHaveBeenCalledTimes(1);
    const config = (registerMcpDefinition as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(config).toMatchObject({
      name: 'weather',
      command: '',
      transport: 'streamable_http',
      url: 'https://mcp.example.com/sse',
      source: 'custom',
    });
    expect(result).toBe(item);
  });

  it('resource:registerMcp 用 filter={type:mcp, source:custom} 从 custom 映射取回条目', async () => {
    (listResources as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const registerCall = calls.find((c: unknown[]) => c[0] === 'resource:registerMcp');
    const handler = registerCall![1] as (
      evt: unknown,
      config: { name: string; command: string },
    ) => Promise<unknown>;
    await expect(handler({}, { name: 'gone', command: 'c' })).rejects.toThrow(/gone/);
    expect(listResources).toHaveBeenCalledWith({ type: 'mcp', source: 'custom' });
  });

  it('resource:uploadSkill 转调 uploadSkillZip（Uint8Array 转 Buffer）并返回 UploadedSkill[]', async () => {
    const uploaded = [{ slug: 'demo', name: 'Demo', description: '示例 skill' }];
    (uploadSkillZip as ReturnType<typeof vi.fn>).mockResolvedValueOnce(uploaded);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const uploadCall = calls.find((c: unknown[]) => c[0] === 'resource:uploadSkill');
    const handler = uploadCall![1] as (
      evt: unknown,
      data: Uint8Array,
      filename: string,
    ) => Promise<unknown>;
    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const result = await handler({}, bytes, 'demo.zip');
    expect(uploadSkillZip).toHaveBeenCalledTimes(1);
    const [buf, filename] = (uploadSkillZip as ReturnType<typeof vi.fn>).mock.calls[0] as [
      Buffer,
      string,
    ];
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.equals(Buffer.from(bytes))).toBe(true);
    expect(filename).toBe('demo.zip');
    expect(result).toBe(uploaded);
  });

  it('注册 registryList 通道', () => {
    const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0],
    );
    expect(channels).toEqual(
      expect.arrayContaining(['resource:registryList']),
    );
  });

  it('resource:registryList hub 分支委托 provider.list（query / page / opts 透传 + hasMore 透出）', async () => {
    hubProviderList.mockResolvedValueOnce({ entries: [], degraded: false, hasMore: true });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const listCall = calls.find((c: unknown[]) => c[0] === 'resource:registryList');
    const handler = listCall![1] as (
      evt: unknown,
      providerKey: string,
      type: string,
      query?: string,
      page?: number,
      opts?: { fresh?: boolean },
    ) => Promise<unknown>;
    const result = await handler({}, 'hub', 'mcp', 'weather', 2, { fresh: true });
    expect(hubProviderList).toHaveBeenCalledWith('mcp', 'weather', 2, { fresh: true });
    expect(result).toEqual({ entries: [], degraded: false, hasMore: true });
  });

  it('resource:registryList 未知 provider 抛错（builtin/smithery 已随网络获取下线退役）', async () => {
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const listCall = calls.find((c: unknown[]) => c[0] === 'resource:registryList');
    const handler = listCall![1] as (
      evt: unknown,
      providerKey: string,
      type: string,
    ) => Promise<unknown>;
    await expect(handler({}, 'mcphub', 'mcp')).rejects.toThrow(/未知 registry provider/);
  });

  it('resource:install hub 分支（M1 Task 10）：hub 源条目 → installHubPackage(type, slug, ctx)', async () => {
    // hub 目录项已在 library（未装项也在目录面——marketplace 同款口径）
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'hub-agent-hub-e2e-agent',
      type: 'agent',
      source: 'hub',
      slug: 'hub-e2e-agent',
      name: '演示 Agent',
      installable: true,
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await handler({}, 'hub-agent-hub-e2e-agent');
    // T12：第三参安装上下文（appVersion 必带；workspaceId 无活动工作区时 undefined）
    expect(hubInstallMocks.installHubPackage).toHaveBeenCalledWith('agent', 'hub-e2e-agent', {
      appVersion: '2.1.0-test',
      workspaceId: undefined,
    });
  });

  it('resource:install 已装 hub 项（installable=false）→ 放行 installHubPackage（D6：更新=同 slug 重装新版本）', async () => {
    // D6「更新」死路回归锁：renderer 更新按钮与安装按钮同走 resource:install，
    // 已装 hub 项 installable 恒 false（fromCatalogItem / 兜底行口径）——守卫
    // 不得拦截 hub 分支（更新语义 = 重装目录新版本，全链 e2e 见
    // hub-update-install.e2e.test.ts）
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'hub-agent-hub-e2e-agent',
      type: 'agent',
      source: 'hub',
      slug: 'hub-e2e-agent',
      name: '演示 Agent',
      installed: true,
      installable: false,
      removable: true,
      version: '1.0.0',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await expect(handler({}, 'hub-agent-hub-e2e-agent')).resolves.toBeDefined();
    expect(hubInstallMocks.installHubPackage).toHaveBeenCalledWith('agent', 'hub-e2e-agent', {
      appVersion: '2.1.0-test',
      workspaceId: undefined,
    });
  });

  it('resource:install marketplace 已装项（installable=false）→ 守卫仍拦「不可安装」（D6 既有保护回归锁）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'marketplace-agent-installed',
      type: 'agent',
      source: 'marketplace',
      slug: 'installed-agent',
      name: '已装市场 Agent',
      installed: true,
      installable: false,
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await expect(handler({}, 'marketplace-agent-installed')).rejects.toThrow(/不可安装/);
    expect(hubInstallMocks.installHubPackage).not.toHaveBeenCalled();
  });

  it('resource:install smithery 已装项（installable=false）→ 守卫仍拦（hub 放行不外溢到 smithery）', async () => {
    // listHubInstalledResources 恒置 installable=false——smithery 已装重装由
    // 守卫拦截的既有契约（ipc.handlers 注释明示），D6 hub 前置不得改变该面
    //（存量 smithery 行仍经 library 映射出现——安装链退役后守卫即终防线）
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'smithery-mcp-weather',
      type: 'mcp',
      source: 'smithery',
      slug: 'weather',
      name: 'weather',
      installed: true,
      installable: false,
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await expect(handler({}, 'smithery-mcp-weather')).rejects.toThrow(/不可安装/);
    expect(hubInstallMocks.installHubPackage).not.toHaveBeenCalled();
  });

  it('resource:install hub 分支：hub 离线（library 查不到）→ 仍按 id 反解进安装链（plugin 同链）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await handler({}, 'hub-skill-hub-e2e-skill');
    expect(hubInstallMocks.installHubPackage).toHaveBeenCalledWith('skill', 'hub-e2e-skill', {
      appVersion: '2.1.0-test',
      workspaceId: undefined,
    });
    // T12：plugin 类型不再被 id 反解分支拦截（T9 第三处过滤解开）
    await handler({}, 'hub-plugin-hub-e2e-plugin');
    expect(hubInstallMocks.installHubPackage).toHaveBeenCalledWith('plugin', 'hub-e2e-plugin', {
      appVersion: '2.1.0-test',
      workspaceId: undefined,
    });
  });

  it('resource:install 非 hub 源仍抛「不支持 install 操作」（marketplace/smithery 安装链已退役）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'custom-agent-uuid1',
      type: 'agent',
      source: 'custom',
      slug: 'uuid1',
      name: 'my agent',
      installable: true,
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const installCall = calls.find((c: unknown[]) => c[0] === 'resource:install');
    const handler = installCall![1] as (evt: unknown, id: string) => Promise<unknown>;
    await expect(handler({}, 'custom-agent-uuid1')).rejects.toThrow(/不支持 install 操作/);
  });

  it('resource:delete hub-* 路由到 uninstallHubPackage（slug → `hub:` 前缀寻址）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'hub-skill-hub-e2e-skill',
      type: 'skill',
      source: 'hub',
      slug: 'hub-e2e-skill',
      removable: true,
      name: '演示技能',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await handler({}, 'hub-skill-hub-e2e-skill');
    expect(hubInstallMocks.uninstallHubPackage).toHaveBeenCalledWith('skill', 'hub-e2e-skill');
  });

  // ── smithery 安装/needsConfig 两态用例组（P2.1 Task 3，共 9 例）已随
  //    2026-11-02 网络获取下线退役——installSmitheryEntry / installSmitheryRemote
  //    通道与详情拉取链不复存在；下方保留存量行的本地卸载路由用例 ──

  it('resource:delete smithery 条目路由到 uninstallHubMcp（switch 前提前 return）', async () => {
    (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: 'smithery-mcp-@owner/weather',
      type: 'mcp',
      source: 'smithery',
      slug: '@owner/weather',
      removable: true,
      name: 'weather',
    });
    const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
    const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
    const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
    await handler({}, 'smithery-mcp-@owner/weather');
    expect(hubInstallMocks.uninstallHubMcp).toHaveBeenCalledWith('smithery', '@owner/weather');
  });

  // P2.1 Task 5：DXT/MCPB 本地包两阶段导入 handler 契约 + delete custom+mcp 分支路由
  describe('P2.1 Task 5 DXT/MCPB 本地包', () => {
    it('resource:parseMcpBundle 转调 parseMcpBundle（Uint8Array → Buffer）', async () => {
      const preview = {
        name: 'demo',
        displayName: 'Demo',
        version: '1.0.0',
        description: 'd',
        serverType: 'node' as const,
        commandPreview: 'node x.js',
        userConfigSchema: {},
        tempId: 'tid-1',
      };
      (parseMcpBundle as ReturnType<typeof vi.fn>).mockReturnValueOnce(preview);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const parseCall = calls.find((c: unknown[]) => c[0] === 'resource:parseMcpBundle');
      const handler = parseCall![1] as (
        evt: unknown,
        data: Uint8Array,
        filename: string,
      ) => Promise<unknown>;
      const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
      const result = await handler({}, bytes, 'demo.mcpb');
      expect(parseMcpBundle).toHaveBeenCalledTimes(1);
      const [buf, filename] = (parseMcpBundle as ReturnType<typeof vi.fn>).mock.calls[0] as [
        Buffer,
        string,
      ];
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.equals(Buffer.from(bytes))).toBe(true);
      expect(filename).toBe('demo.mcpb');
      expect(result).toBe(preview);
    });

    it('resource:importMcpBundle 转调 importMcpBundle（Uint8Array → Buffer + userConfig 透传）', async () => {
      const item = {
        id: 'custom-mcp-demo',
        type: 'mcp',
        source: 'custom',
        slug: 'demo',
        name: 'Demo',
        description: 'd',
        installed: true,
        installable: false,
        removable: true,
      };
      (importMcpBundle as ReturnType<typeof vi.fn>).mockReturnValueOnce(item);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const importCall = calls.find((c: unknown[]) => c[0] === 'resource:importMcpBundle');
      const handler = importCall![1] as (
        evt: unknown,
        data: Uint8Array,
        filename: string,
        userConfig: Record<string, string>,
      ) => Promise<unknown>;
      const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
      const userConfig = { apiKey: 'k1' };
      const result = await handler({}, bytes, 'demo.mcpb', userConfig);
      expect(importMcpBundle).toHaveBeenCalledTimes(1);
      const [buf, filename, cfg] = (importMcpBundle as ReturnType<typeof vi.fn>).mock.calls[0] as [
        Buffer,
        string,
        Record<string, string>,
      ];
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(buf.equals(Buffer.from(bytes))).toBe(true);
      expect(filename).toBe('demo.mcpb');
      expect(cfg).toBe(userConfig);
      expect(result).toBe(item);
    });

    it('resource:delete custom-mcp bundle 条目路由到 uninstallMcpBundle（不调 deleteRegistered）', async () => {
      (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: 'custom-mcp-demo-bundle',
        type: 'mcp',
        source: 'custom',
        slug: 'demo-bundle',
        removable: true,
        name: 'Demo Bundle',
      });
      (isBundleInstalled as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
      const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
      await handler({}, 'custom-mcp-demo-bundle');
      expect(isBundleInstalled).toHaveBeenCalledWith('demo-bundle');
      expect(uninstallMcpBundle).toHaveBeenCalledWith('demo-bundle');
      expect(deleteRegistered).not.toHaveBeenCalled();
      // 级联在 uninstallMcpBundle 内部（真实链路），IPC 层不重复挂——防双重级联
      expect(removeMcpRefsFromAgents).not.toHaveBeenCalled();
    });

    it('resource:delete custom-mcp 非 bundle 条目维持原 deleteRegistered（路由判据 isBundleInstalled=false）', async () => {
      (resolveResourceById as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        id: 'custom-mcp-plain',
        type: 'mcp',
        source: 'custom',
        slug: 'plain',
        removable: true,
        name: 'plain',
      });
      // isBundleInstalled 默认返回 false（mock 工厂）→ deleteRegistered 路径
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const deleteCall = calls.find((c: unknown[]) => c[0] === 'resource:delete');
      const handler = deleteCall![1] as (evt: unknown, id: string) => Promise<void>;
      await handler({}, 'custom-mcp-plain');
      expect(isBundleInstalled).toHaveBeenCalledWith('plain');
      expect(uninstallMcpBundle).not.toHaveBeenCalled();
      expect(deleteRegistered).toHaveBeenCalledWith('plain');
      // P2.2 Task 5：非 bundle 直删断面同样级联清理 agent 引用
      expect(removeMcpRefsFromAgents).toHaveBeenCalledWith('plain');
    });
  });

  // P2.2 Task 6：MCP 配置编辑 / 悬空引用三通道（spec §4.1/§4.2/§4.3）。
  // McpConfigView 契约关键字段在透传用例中深锁（bare=true 时 schema 缺省、
  // schema 模式 values/url 形状）——renderer types.d.ts 镜像消费同一形状。
  describe('P2.2 Task 6 MCP 配置编辑 / 悬空引用', () => {
    it('注册 getMcpConfig / updateMcpConfig / danglingMcpRefs 三通道', () => {
      const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0],
      );
      expect(channels).toEqual(
        expect.arrayContaining([
          'resource:getMcpConfig',
          'resource:updateMcpConfig',
          'resource:danglingMcpRefs',
        ]),
      );
    });

    it('resource:getMcpConfig 透传 name 并保真返回 view（bare 模式 schema 键缺省）', async () => {
      const view = {
        name: '@owner/context7',
        transport: 'streamable_http' as const,
        bare: true,
        values: {},
        url: 'https://ctx.example.com/mcp?key=k1',
        headers: { Authorization: 'Bearer k1' },
      };
      mcpConfigMocks.getMcpConfigView.mockResolvedValueOnce(view);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const configCall = calls.find((c: unknown[]) => c[0] === 'resource:getMcpConfig');
      const handler = configCall![1] as (evt: unknown, name: string) => Promise<unknown>;
      const result = await handler({}, '@owner/context7');
      expect(mcpConfigMocks.getMcpConfigView).toHaveBeenCalledWith('@owner/context7');
      expect(result).toEqual(view);
      // 契约锁（spec §4.1）：bare=true 时 schema 缺省——renderer 镜像 schema?:
      // 与 electron 端同形，编辑弹窗按 bare 分支渲染
      expect('schema' in (result as Record<string, unknown>)).toBe(false);
    });

    it('resource:getMcpConfig schema 模式 view 保真透传（schema/values/url 关键字段）', async () => {
      const view = {
        name: 'brave',
        transport: 'streamable_http' as const,
        bare: false,
        schema: {
          required: ['apiKey'],
          properties: { apiKey: { title: 'API Key', 'x-from': 'header' as const } },
        },
        values: { apiKey: 'k9' },
        url: 'https://brave.run.tools?projectId=p1',
        headers: {},
      };
      mcpConfigMocks.getMcpConfigView.mockResolvedValueOnce(view);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const configCall = calls.find((c: unknown[]) => c[0] === 'resource:getMcpConfig');
      const handler = configCall![1] as (evt: unknown, name: string) => Promise<unknown>;
      const result = await handler({}, 'brave');
      expect(mcpConfigMocks.getMcpConfigView).toHaveBeenCalledWith('brave');
      expect(result).toEqual(view);
    });

    it('resource:getMcpConfig name 空串 / 缺省 → 中文错误且不调服务', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const configCall = calls.find((c: unknown[]) => c[0] === 'resource:getMcpConfig');
      const handler = configCall![1] as (evt: unknown, name: string) => Promise<unknown>;
      await expect(handler({}, '')).rejects.toThrow(/MCP 名不能为空/);
      await expect(handler({}, undefined as unknown as string)).rejects.toThrow(/MCP 名不能为空/);
      expect(mcpConfigMocks.getMcpConfigView).not.toHaveBeenCalled();
    });

    it('resource:getMcpConfig 服务层中文错误原样上抛（不吞不改）', async () => {
      mcpConfigMocks.getMcpConfigView.mockRejectedValueOnce(
        new Error('MCP gone 未注册'),
      );
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const configCall = calls.find((c: unknown[]) => c[0] === 'resource:getMcpConfig');
      const handler = configCall![1] as (evt: unknown, name: string) => Promise<unknown>;
      await expect(handler({}, 'gone')).rejects.toThrow(/MCP gone 未注册/);
    });

    it('resource:updateMcpConfig 透传 name + input（headers 仅裸模式、schema 可选——IPC 层不判模式）', async () => {
      mcpConfigMocks.updateRemoteMcpConfig.mockResolvedValueOnce(undefined);
      const input = {
        url: 'https://brave.run.tools',
        config: { apiKey: 'k2' },
        headers: { 'X-Custom': 'y' },
        schema: { properties: { apiKey: { 'x-from': 'header' as const } } },
      };
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const updateCall = calls.find((c: unknown[]) => c[0] === 'resource:updateMcpConfig');
      const handler = updateCall![1] as (
        evt: unknown,
        name: string,
        input: unknown,
      ) => Promise<unknown>;
      const result = await handler({}, 'brave', input);
      expect(mcpConfigMocks.updateRemoteMcpConfig).toHaveBeenCalledWith('brave', input);
      expect(result).toBeUndefined();
    });

    it('resource:updateMcpConfig name 空串 / 缺省 → 中文错误且不调服务', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const updateCall = calls.find((c: unknown[]) => c[0] === 'resource:updateMcpConfig');
      const handler = updateCall![1] as (
        evt: unknown,
        name: string,
        input: unknown,
      ) => Promise<unknown>;
      await expect(handler({}, '', { url: 'https://x', config: {} })).rejects.toThrow(
        /MCP 名不能为空/,
      );
      await expect(
        handler({}, undefined as unknown as string, { url: 'https://x', config: {} }),
      ).rejects.toThrow(/MCP 名不能为空/);
      expect(mcpConfigMocks.updateRemoteMcpConfig).not.toHaveBeenCalled();
    });

    it('resource:updateMcpConfig 服务层中文错误原样上抛（url scheme 防线文案）', async () => {
      mcpConfigMocks.updateRemoteMcpConfig.mockRejectedValueOnce(
        new Error('远程 MCP brave 配置更新失败：url 必须以 http:// 或 https:// 开头'),
      );
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const updateCall = calls.find((c: unknown[]) => c[0] === 'resource:updateMcpConfig');
      const handler = updateCall![1] as (
        evt: unknown,
        name: string,
        input: unknown,
      ) => Promise<unknown>;
      await expect(handler({}, 'brave', { url: 'ftp://insecure', config: {} })).rejects.toThrow(
        /必须以 http:\/\/ 或 https:\/\//,
      );
    });

    it('resource:danglingMcpRefs 透传返回扫描结果（refName + agents 聚合形状）', async () => {
      const refs = [
        {
          refName: 'filesystem',
          agents: [
            { definitionId: 'uuid-1', name: 'coder' },
            { definitionId: 'uuid-2', name: 'requirement-analyst' },
          ],
        },
      ];
      mcpConfigMocks.listDanglingMcpRefs.mockReturnValueOnce(refs);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const danglingCall = calls.find((c: unknown[]) => c[0] === 'resource:danglingMcpRefs');
      const handler = danglingCall![1] as () => Promise<unknown>;
      const result = await handler();
      expect(result).toEqual(refs);
    });

    it('resource:danglingMcpRefs 空结果透传（卡片静默不显示）', async () => {
      mcpConfigMocks.listDanglingMcpRefs.mockReturnValueOnce([]);
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const danglingCall = calls.find((c: unknown[]) => c[0] === 'resource:danglingMcpRefs');
      const handler = danglingCall![1] as () => Promise<unknown>;
      const result = await handler();
      expect(result).toEqual([]);
    });
  });

  // P2.3 Task 2（spec 2026-09-23 §5/§6/§7）：预置清单只读 + 外链打开两通道。
  // listBuiltinPresets 不 mock 解析链——默认目录解析 electron/resources/agents 下
  // 真 YAML，锁「真产物」契约（slug/name/emoji 均为生产消费字段）；openExternal
  // 用 shell spy 锁校验门（放行才触达 shell，拒绝路径 shell 必须零调用）。
  // 2026-11-02 内置资源极简化：预置目录仅剩 general-assistant（Momo）一个真 YAML。
  // 2026-11-30 山海小队：增 zouwu / yinglong / kaiming 三名成员预置
  //（spec 2026-11-30-builtin-shanhai-team；清单按 slug 字典序返回）。
  describe('P2.3 Task 2 预置清单 + 外链打开', () => {
    it('注册 resource:listBuiltinPresets / misc:openExternal 通道', () => {
      const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0],
      );
      expect(channels).toEqual(
        expect.arrayContaining(['resource:listBuiltinPresets', 'misc:openExternal']),
      );
    });

    it("resource:listBuiltinPresets('agent') 返回 4 个真 YAML 预置（Momo + 山海小队三名成员）", async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const presetCall = calls.find((c: unknown[]) => c[0] === 'resource:listBuiltinPresets');
      const handler = presetCall![1] as (evt: unknown, type: string) => Promise<unknown>;
      const presets = (await handler({}, 'agent')) as Array<{
        slug: string;
        name: string;
        description: string;
        iconEmoji: string;
      }>;
      expect(presets.map((p) => p.slug)).toEqual([
        'general-assistant',
        'kaiming',
        'yinglong',
        'zouwu',
      ]);
      // 每条都是生产消费字段：四字段全为非空字符串（清单卡片直接渲染）
      for (const p of presets) {
        expect(typeof p.slug).toBe('string');
        expect(p.slug.length).toBeGreaterThan(0);
        expect(typeof p.name).toBe('string');
        expect(p.name.length).toBeGreaterThan(0);
        expect(typeof p.description).toBe('string');
        expect(p.description.length).toBeGreaterThan(0);
        expect(typeof p.iconEmoji).toBe('string');
        expect(p.iconEmoji.length).toBeGreaterThan(0);
      }
      const momo = presets.find((p) => p.slug === 'general-assistant');
      expect(momo).toMatchObject({ name: 'Momo', iconEmoji: '🐾' });
    });

    it("resource:listBuiltinPresets('mcp') / ('skill') 返回空数组（当前预置仅 agent）", async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const presetCall = calls.find((c: unknown[]) => c[0] === 'resource:listBuiltinPresets');
      const handler = presetCall![1] as (evt: unknown, type: string) => Promise<unknown>;
      expect(await handler({}, 'mcp')).toEqual([]);
      expect(await handler({}, 'skill')).toEqual([]);
    });

    it('resource:listBuiltinPresets 非法 type → 中文错误', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const presetCall = calls.find((c: unknown[]) => c[0] === 'resource:listBuiltinPresets');
      const handler = presetCall![1] as (evt: unknown, type: unknown) => Promise<unknown>;
      await expect(handler({}, 'plugin')).rejects.toThrow(/资源类型非法/);
      await expect(handler({}, undefined)).rejects.toThrow(/资源类型非法/);
    });

    it('misc:openExternal https 链接放行 → shell.openExternal 原样透传', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const openCall = calls.find((c: unknown[]) => c[0] === 'misc:openExternal');
      const handler = openCall![1] as (evt: unknown, url: string) => Promise<void>;
      await handler({}, 'https://smithery.io/');
      expect(shellOpenExternal).toHaveBeenCalledWith('https://smithery.io/');
      expect(shellOpenExternal).toHaveBeenCalledTimes(1);
    });

    // 2026-11-10 OAuth Task 1：口径改为 https 任意 + http 仅回环。
    // 非回环 http 明文传 token → 必须拒绝（此用例锁拒绝面）。
    it('misc:openExternal 非回环 http → 中文拒绝且 shell 不被调', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const openCall = calls.find((c: unknown[]) => c[0] === 'misc:openExternal');
      const handler = openCall![1] as (evt: unknown, url: string) => Promise<void>;
      await expect(handler({}, 'http://insecure.example.com/')).rejects.toThrow(/https/);
      await expect(handler({}, 'http://192.168.1.5:8080/')).rejects.toThrow(/https/);
      expect(shellOpenExternal).not.toHaveBeenCalled();
    });

    it('misc:openExternal 本机回环 http（OAuth 回调授权页）→ 放行透传', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const openCall = calls.find((c: unknown[]) => c[0] === 'misc:openExternal');
      const handler = openCall![1] as (evt: unknown, url: string) => Promise<void>;
      await handler({}, 'http://127.0.0.1:51789/callback');
      await handler({}, 'http://localhost:8080/authorize');
      expect(shellOpenExternal).toHaveBeenCalledWith('http://127.0.0.1:51789/callback');
      expect(shellOpenExternal).toHaveBeenCalledWith('http://localhost:8080/authorize');
      expect(shellOpenExternal).toHaveBeenCalledTimes(2);
    });

    it('misc:openExternal 空串 → 中文拒绝且 shell 不被调', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const openCall = calls.find((c: unknown[]) => c[0] === 'misc:openExternal');
      const handler = openCall![1] as (evt: unknown, url: string) => Promise<void>;
      await expect(handler({}, '')).rejects.toThrow(/链接不能为空/);
      expect(shellOpenExternal).not.toHaveBeenCalled();
    });

    it('misc:openExternal 非字符串入参 → 中文拒绝且 shell 不被调', async () => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const openCall = calls.find((c: unknown[]) => c[0] === 'misc:openExternal');
      const handler = openCall![1] as (evt: unknown, url: unknown) => Promise<void>;
      await expect(handler({}, undefined)).rejects.toThrow(/链接不能为空/);
      await expect(handler({}, 12345)).rejects.toThrow(/链接不能为空/);
      expect(shellOpenExternal).not.toHaveBeenCalled();
    });
  });

  // P2.3 Task 3 顺手补 Task 2 审查 Minor-1：listBuiltinPresets 两条错误路径。
  // agent/builtin 在本文件未 mock——真解析链经 setBuiltinAgentsDir 钩子切到
  // 临时目录（momo-test-rules：不硬造 mock，钩子可达就走真实实现）。
  describe('P2.3 Task 2 审查 Minor-1：listBuiltinPresets 错误路径', () => {
    const tmpRoot = path.join(os.tmpdir(), `ap-preset-err-${Date.now()}-${process.pid}`);

    afterEach(() => {
      // 恢复默认目录（electron/resources/agents），避免污染同文件真 YAML 用例
      setBuiltinAgentsDir(null);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const getPresetHandler = (): ((evt: unknown, type: string) => Promise<unknown>) => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const presetCall = calls.find((c: unknown[]) => c[0] === 'resource:listBuiltinPresets');
      return presetCall![1] as (evt: unknown, type: string) => Promise<unknown>;
    };

    it('目录缺失 → reject 中文错误含「不存在」', async () => {
      setBuiltinAgentsDir(path.join(tmpRoot, 'does-not-exist'));
      await expect(getPresetHandler()({}, 'agent')).rejects.toThrow(/不存在/);
    });

    it('坏 YAML 文件 → 该条跳过、其余正常返回，整体不抛', async () => {
      const agentDir = path.join(tmpRoot, 'agents');
      fs.mkdirSync(agentDir, { recursive: true });
      // 一个合法 manifest（slug 决定清单条目）+ 一个必然解析失败的坏文件
      fs.writeFileSync(
        path.join(agentDir, 'good-one.yaml'),
        [
          'apiVersion: v1',
          'kind: AgentDefinition',
          'metadata:',
          '  name: 预置甲',
          '  slug: good-one',
          '  version: 1.0.0',
          'spec:',
          '  type: standalone',
          '  runtime: declarative',
          '  declarative:',
          '    systemPrompt: "你是预置甲"',
          '    model:',
          '      provider: openai',
          '      model: gpt-4o',
        ].join('\n'),
        'utf-8',
      );
      fs.writeFileSync(path.join(agentDir, 'zz-broken.yaml'), 'metadata: [unclosed\n', 'utf-8');
      setBuiltinAgentsDir(agentDir);

      const presets = (await getPresetHandler()({}, 'agent')) as Array<{ slug: string }>;
      expect(presets.map((p) => p.slug)).toEqual(['good-one']);
    });
  });

  // 技能库界面优化（2026-12-04）任务 6：三条技能通道 + 两个创建入口的可选分类。
  // 三条新通道共用同一套 id 反解与目录定位；本组只锁 IPC 边界（非技能 id 拒绝、
  // 定位不到的中文错误、服务函数入参形状与返回保真），业务语义由 skill 单测覆盖。
  describe('任务 6：技能分类 / 内容 / 定位三通道', () => {
    const getHandler = (channel: string) => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const call = calls.find((c: unknown[]) => c[0] === channel);
      expect(call, `未注册 ${channel}`).toBeDefined();
      return call![1] as (evt: unknown, ...args: unknown[]) => Promise<unknown>;
    };

    it('注册 setSkillCategory / getSkillContent / revealSkillInFolder 三条通道', () => {
      const channels = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.map(
        (c: unknown[]) => c[0],
      );
      expect(channels).toEqual(
        expect.arrayContaining([
          'resource:setSkillCategory',
          'resource:getSkillContent',
          'resource:revealSkillInFolder',
        ]),
      );
    });

    it('setSkillCategory：非技能类型的 id 被拒，且不触达目录定位与分类写入', async () => {
      const handler = getHandler('resource:setSkillCategory');
      await expect(handler({}, 'custom-mcp-github', '办公')).rejects.toThrow(/仅技能支持此操作/);
      await expect(handler({}, 'not-a-resource-id', null)).rejects.toThrow(/仅技能支持此操作/);
      // 运行期防类型：非字符串入参也走中文拒绝，不落到 id.match 的 TypeError
      await expect(handler({}, 12345, null)).rejects.toThrow(/仅技能支持此操作/);
      expect(locateSkillDir).not.toHaveBeenCalled();
      expect(setSkillCategory).not.toHaveBeenCalled();
    });

    it('setSkillCategory：技能 id 透传 (source, slug, category)，null 原样透传表示清除', async () => {
      const handler = getHandler('resource:setSkillCategory');
      await handler({}, 'hub-skill-xlsx', '办公');
      expect(setSkillCategory).toHaveBeenCalledWith('hub', 'xlsx', '办公');
      await handler({}, 'custom-skill-xlsx', null);
      expect(setSkillCategory).toHaveBeenCalledWith('custom', 'xlsx', null);
    });

    // F5 修复波（裁定 L163 依赖的前提锁）：handler 在写库前没有任何 await——
    // IPC 按到达顺序同步写，连续两次改分类的终值 = 最后一次。锁法：调用 handler
    // 后刻意不 await，立刻断言 setSkillCategory 已被调（写库前若有人插入 await，
    // 本用例即红）。
    it('写前同步：handler 被调用后 setSkillCategory 同步已执行（调用后不 await 立即断言）', async () => {
      const handler = getHandler('resource:setSkillCategory');
      const pending = handler({}, 'custom-skill-sync-lock', '同步');
      expect(setSkillCategory).toHaveBeenCalledTimes(1);
      expect(setSkillCategory).toHaveBeenCalledWith('custom', 'sync-lock', '同步');
      await pending;
    });

    it('getSkillContent：非技能 id / 定位与候选都拿不到 → 中文错误', async () => {
      const handler = getHandler('resource:getSkillContent');
      await expect(handler({}, 'custom-agent-uuid1')).rejects.toThrow(/仅技能支持此操作/);
      (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
      (resolveSkillDirCandidate as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
      await expect(handler({}, 'custom-skill-gone')).rejects.toThrow(/技能目录不存在/);
    });

    it('getSkillContent：定位到目录 → 返回真实内容与附属文件清单', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ipc-skill-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'SKILL.md'),
          '---\nname: xlsx\ndescription: 表格\nversion: 1.2.3\n---\n正文\n',
          'utf-8',
        );
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'x', 'utf-8');
        (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce(dir);
        const result = (await getHandler('resource:getSkillContent')(
          {},
          'custom-skill-xlsx',
        )) as {
          dir: string;
          dirExists: boolean;
          body: string;
          frontmatter: { name: string } | null;
          files: Array<{ path: string; size: number }>;
        };
        expect(locateSkillDir).toHaveBeenCalledWith('custom', 'xlsx');
        expect(result.dir).toBe(dir);
        expect(result.dirExists).toBe(true);
        expect(result.frontmatter?.name).toBe('xlsx');
        expect(result.body).toBe('正文\n');
        expect(result.files).toEqual([{ path: 'notes.txt', size: 1 }]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // 评审 Important 2：目录被删后仍要给详情面板一个可显示的路径（ResourceItem 没有
    // 安装路径字段），由候选解析给出、readSkillContent 按「目录不在」降级，不抛。
    it('getSkillContent：hub 技能候选路径（cache_path）指向不存在的目录 → dirExists:false 空内容，不抛', async () => {
      const candidate = path.join(os.tmpdir(), `momo-skill-missing-${process.pid}`, '1.0.0');
      (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
      (resolveSkillDirCandidate as ReturnType<typeof vi.fn>).mockReturnValueOnce(candidate);
      const result = await getHandler('resource:getSkillContent')({}, 'hub-skill-gone');
      expect(resolveSkillDirCandidate).toHaveBeenCalledWith('hub', 'gone');
      expect(result).toEqual({
        dir: candidate,
        dirExists: false,
        skillMd: '',
        body: '',
        frontmatter: null,
        files: [],
        truncated: false,
        filesTruncated: false,
      });
    });

    // 「目录在但缺 SKILL.md」那一格：定位失败、候选给路径，内容按缺 SKILL.md 降级
    it('getSkillContent：候选目录在但缺 SKILL.md → dirExists:true 且其余为空，不抛', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ipc-skill-empty-'));
      try {
        (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
        (resolveSkillDirCandidate as ReturnType<typeof vi.fn>).mockReturnValueOnce(dir);
        const result = await getHandler('resource:getSkillContent')({}, 'custom-skill-empty');
        expect(result).toEqual({
          dir,
          dirExists: true,
          skillMd: '',
          body: '',
          frontmatter: null,
          files: [],
          truncated: false,
          filesTruncated: false,
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('revealSkillInFolder：定位到目录 → showItemInFolder 选中 SKILL.md，返回 { ok: true }', async () => {
      (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce('/skills/xlsx');
      const result = await getHandler('resource:revealSkillInFolder')({}, 'custom-skill-xlsx');
      // 评审 Important 1：路径由 path.join 拼，Windows 上分隔符是 \，不能写 POSIX 字面量
      expect(shellShowItemInFolder).toHaveBeenCalledWith(path.join('/skills/xlsx', 'SKILL.md'));
      expect(result).toEqual({ ok: true });
    });

    it('revealSkillInFolder：非技能 id / 定位不到 → 中文错误且不调 showItemInFolder', async () => {
      const handler = getHandler('resource:revealSkillInFolder');
      await expect(handler({}, 'custom-mcp-github')).rejects.toThrow(/仅技能支持此操作/);
      (locateSkillDir as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
      await expect(handler({}, 'custom-skill-gone')).rejects.toThrow(/技能目录不存在/);
      expect(shellShowItemInFolder).not.toHaveBeenCalled();
    });

    it('uploadSkill / importGitRepoSkills 把可选分类参数透传给服务函数', async () => {
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
      const upload = getHandler('resource:uploadSkill');
      await upload({}, new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'demo.zip', '办公');
      const [buf, filename, category] = (uploadSkillZip as ReturnType<typeof vi.fn>).mock
        .calls[0] as [Buffer, string, string | undefined];
      expect(Buffer.isBuffer(buf)).toBe(true);
      expect(filename).toBe('demo.zip');
      expect(category).toBe('办公');

      gitImportMocks.importGitRepoSkills.mockResolvedValueOnce({ imported: [], failures: [] });
      const result = await getHandler('resource:importGitRepoSkills')({}, 'imp-1', '效率');
      // 裁定 3：第二参是分类，调用服务函数时 deps 固定为空对象
      expect(importGitRepoSkills).toHaveBeenCalledWith('imp-1', {}, '效率');
      expect(result).toEqual({ imported: [], failures: [] });
    });
  });

  // 技能包安装通道（2026-12-22）任务 2：uploadSkillZip 改异步、handler 加 await；写入阶段
  // 部分失败时 uploadSkillZip 抛 SkillInstallPartialError——返回形状 UploadedSkill[] 装不下
  // failures，设计 §6.2：已有技能落盘就先广播一次 resource:changed 让列表把它们刷出来，
  // 再把那条「已装 + 失败」的消息原样交给人；一个都没装成时盘上什么都没变，不广播。
  describe('任务 2：resource:uploadSkill — 写入阶段部分失败', () => {
    const getHandler = (channel: string) => {
      const calls = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls;
      const call = calls.find((c: unknown[]) => c[0] === channel);
      expect(call, `未注册 ${channel}`).toBeDefined();
      return call![1] as (evt: unknown, ...args: unknown[]) => Promise<unknown>;
    };
    const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    /** 安装核返回形状里「已落盘的一个技能」 */
    const installed = (slug: string) => ({
      slug, name: slug, description: '', dir: `/skills/${slug}`, files: 1, bytes: 1,
      topLevel: ['SKILL.md'], outcome: 'installed' as const,
    });

    it('uploadSkillZip 以 SkillInstallPartialError 拒绝（已有技能落盘）→ 先广播一次，再以同一 message 拒绝', async () => {
      const partial = new SkillInstallPartialError({
        imported: [installed('a-ok'), installed('b-ok')],
        failures: [{ slug: 'c-bad', reason: '磁盘满' }],
      });
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockRejectedValueOnce(partial);
      // 次序：广播发生在 handler 的 promise 拒绝之前（then 的 onRejected 是微任务，晚于同步的广播）
      const order: string[] = [];
      broadcastResourceChangedMock.mockImplementationOnce(() => {
        order.push('broadcast');
      });
      const handler = getHandler('resource:uploadSkill');
      const rejection = handler({}, ZIP_BYTES, 'batch.zip').then(
        () => 'resolved',
        (err: Error) => {
          order.push(`rejected:${err.message}`);
          throw err;
        },
      );
      await expect(rejection).rejects.toThrow(partial.message);
      expect(partial.message).toContain('失败：c-bad（磁盘满）');
      expect(order).toEqual(['broadcast', `rejected:${partial.message}`]);
    });

    it('一个都没装成的 SkillInstallPartialError → 以同一 message 拒绝，但不广播（盘上什么都没变）', async () => {
      const partial = new SkillInstallPartialError({
        imported: [],
        failures: [{ slug: 'lone', reason: '磁盘满' }],
      });
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockRejectedValueOnce(partial);
      // 「同一 message」要按对象断言：rejects.toThrow(字符串) 是子串匹配，handler 把消息改写成
      // 「上传失败：<原消息>」也照样过
      const caught = await getHandler('resource:uploadSkill')({}, ZIP_BYTES, 'lone.zip').then(
        () => null,
        (err: Error) => err,
      );
      expect(caught).toBe(partial);
      expect(broadcastResourceChangedMock).not.toHaveBeenCalled();
    });

    // 终审修复波 E2（台账 L128 / M6）：广播没有兜底——broadcastResourceChanged 对正在销毁的窗口 send 会抛，
    // 抛出的会是它而不是 SkillInstallPartialError，而这条消息是用户得知「部分失败」的唯一渠道
    it('广播自己抛错（窗口正在销毁）→ 仍以同一个错误对象拒绝；广播的异常只留一条告警', async () => {
      const partial = new SkillInstallPartialError({
        imported: [installed('a-ok')],
        failures: [{ slug: 'c-bad', reason: '磁盘满' }],
      });
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockRejectedValueOnce(partial);
      broadcastResourceChangedMock.mockImplementationOnce(() => {
        throw new Error('Object has been destroyed');
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const caught = await getHandler('resource:uploadSkill')({}, ZIP_BYTES, 'batch.zip').then(
          () => null,
          (err: Error) => err,
        );
        expect(caught).toBe(partial);
        // 断言要在还原之前做：mockRestore 会清空 mock.calls
        const broadcastWarns = warn.mock.calls.filter((c) => String(c[0]).includes('resource:changed'));
        expect(broadcastWarns).toHaveLength(1);
        expect(JSON.stringify(broadcastWarns[0])).toContain('Object has been destroyed');
      } finally {
        warn.mockRestore();
      }
    });

    // 同处条件偏宽（L129）：imported 含幂等跳过项——全是跳过 + 一条写失败时盘上什么都没变，不广播
    it('全是幂等跳过 + 一条写失败 → imported 非空但没有技能落盘：不广播，仍以同一 message 拒绝', async () => {
      const partial = new SkillInstallPartialError({
        imported: [{ ...installed('same'), outcome: 'skipped' }],
        failures: [{ slug: 'w-bad', reason: 'EACCES: permission denied' }],
      });
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockRejectedValueOnce(partial);
      const caught = await getHandler('resource:uploadSkill')({}, ZIP_BYTES, 'batch.zip').then(
        () => null,
        (err: Error) => err,
      );
      expect(caught).toBe(partial);
      expect(broadcastResourceChangedMock).not.toHaveBeenCalled();
    });

    it('校验阶段的普通错误（整包拒绝、零写入）→ 原样拒绝、不广播', async () => {
      const plain = new Error('插件 superpowers 已提供技能 brainstorming，无需导入副本');
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockRejectedValueOnce(plain);
      const caught = await getHandler('resource:uploadSkill')({}, ZIP_BYTES, 'x.zip').then(
        () => null,
        (err: Error) => err,
      );
      // 同一个错误对象原样上抛（同上，按对象断言）
      expect(caught).toBe(plain);
      expect(broadcastResourceChangedMock).not.toHaveBeenCalled();
    });

    it('替身正常 resolve → 返回原样透传、不广播（列表由 renderer 经 onSuccess 重拉）', async () => {
      const uploaded = [{ slug: 'demo', name: 'Demo', description: '示例 skill' }];
      (uploadSkillZip as ReturnType<typeof vi.fn>).mockResolvedValueOnce(uploaded);
      const result = await getHandler('resource:uploadSkill')({}, ZIP_BYTES, 'demo.zip', '办公');
      expect(result).toBe(uploaded);
      expect(broadcastResourceChangedMock).not.toHaveBeenCalled();
    });
  });
});
