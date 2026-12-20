// tests/workspace/switch-notify.test.ts
//
// workspace:switch 通道测试（v2.7 McpBrowser Task 10）。
//
// 捕获方式：mock electron.ipcMain.handle 存入 Map，直调真实生产 handler
// （set-coordinator-restart.test.ts 同款约定）。回调 onWorkspaceSwitched 用 spy
// 注入——锁「拿 wsId + directoryPath 调回调」与「ws 不存在抛错」两分支。
// 其余走真实：真 SQLite + 真 workspace/crud.getWorkspace。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

// 钥匙串边界（AGENTS.md「测试写进真实钥匙串」）：本文件的 workspace:delete 用例跑真实编排，后收尾
// 会经门面的 deleteSecret 清成员的密钥覆盖。这里把 deleteSecret 换成 spy（其余导出照旧真实）——
// 夹具里哪天多一个 api_key_override = 1 的成员，也到不了真实钥匙串
const keychain = vi.hoisted(() => ({ deleteSecret: vi.fn(async () => undefined) }));

vi.mock('../../src/main/storage/keychain', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSecret: keychain.deleteSecret,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { registerWorkspaceHandlers } from '../../src/main/workspace/ipc.handlers';
import { getWorkspace } from '../../src/main/workspace/crud';
import { wirePluginEventSources } from '../../src/main/plugin/event-sources';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(os.tmpdir(), `ap-ws-switch-${Date.now()}-${process.pid}`);
const onSwitched = vi.fn();

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb().prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES ('ws-1', 'WS', '', '/tmp/ws-dir-1', 0, '@owner:s', '📁')`,
  ).run();
  handlers.clear();
  onSwitched.mockClear();
  keychain.deleteSecret.mockClear();
  registerWorkspaceHandlers({ onWorkspaceSwitched: onSwitched });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('workspace:switch handler', () => {
  it('存在的 ws → 以 (wsId, directoryPath) 调注入回调', async () => {
    const handler = handlers.get('workspace:switch');
    expect(handler).toBeTypeOf('function');
    const res = (await handler?.({} as never, 'ws-1')) as { ok: boolean };
    expect(res).toEqual({ ok: true });
    expect(onSwitched).toHaveBeenCalledTimes(1);
    expect(onSwitched).toHaveBeenCalledWith('ws-1', '/tmp/ws-dir-1');
  });

  it('ws 不存在 → 抛中文错误且回调零调用', () => {
    const handler = handlers.get('workspace:switch');
    // handler 是同步函数：Electron 会把 throw 转为 renderer 侧 rejected promise
    expect(() => handler?.({} as never, 'ws-404')).toThrow(/不存在/);
    expect(onSwitched).not.toHaveBeenCalled();
  });

  it('未注入回调时 no-op 不抛错（注册面默认形态）', () => {
    handlers.clear();
    registerWorkspaceHandlers();
    const handler = handlers.get('workspace:switch');
    expect(handler?.({} as never, 'ws-1')).toEqual({ ok: true });
  });
});

// ── 工作空间维度 v1.1（spec 2026-10-17 §5.2/§4.2）：活动工作区单点 + 删除清理 ──
import { getActiveWorkspaceId } from '../../src/main/workspace/ipc.handlers';
import { resolvePluginDataDir } from '../../src/main/paths';
import {
  getFileIndexManager,
  __resetFileIndexManagerForTest,
} from '../../src/main/files/index/file-index-manager';
import * as deleteWorkspaceModule from '../../src/main/workspace/delete-workspace';
import * as pluginConfigStore from '../../src/main/plugin/config-store';
import * as pluginServiceManager from '../../src/main/plugin/service-manager';

describe('活动工作区单点（插件面消费）', () => {
  it('switch 后为该 ws；deleteWorkspacePluginConfig 随删除清理 config.<wsId>.json', async () => {
    // tracker 为模块级单例（本文件早前用例可能已 switch 过 ws-1）——只锁写入语义不锁初值
    // 预置某插件的 ws-1 层配置文件
    fs.mkdirSync(resolvePluginDataDir('cg'), { recursive: true });
    fs.writeFileSync(
      `${resolvePluginDataDir('cg')}/config.ws-1.json`,
      JSON.stringify({ workspaceRoot: '/x' }),
    );
    const switchHandler = handlers.get('workspace:switch');
    await switchHandler?.({} as never, 'ws-1');
    expect(getActiveWorkspaceId()).toBe('ws-1');
    const deleteHandler = handlers.get('workspace:delete');
    await deleteHandler?.({} as never, 'ws-1');
    expect(fs.existsSync(`${resolvePluginDataDir('cg')}/config.ws-1.json`)).toBe(false);
  });
});

// ── workspaceClosed 插件事件 payload（2026-10-17 spec §4.5：reason 显式化）──
describe('workspace:delete 插件事件', () => {
  afterEach(() => {
    // 断开 spy 接线，避免污染同文件其它用例（生产启动序列会重新注入真实 bus）
    wirePluginEventSources({} as never, () => undefined);
  });

  it('删除工作区 → 恰好一次 workspaceClosed { workspaceId, reason: deleted } 且释放文件索引', async () => {
    const emitSpy = vi.fn();
    const disposeSpy = vi.spyOn(getFileIndexManager(), 'disposeWorkspace');
    wirePluginEventSources({} as never, emitSpy);
    const deleteHandler = handlers.get('workspace:delete');
    expect(deleteHandler).toBeTypeOf('function');
    await deleteHandler?.({} as never, 'ws-1');
    expect(emitSpy).toHaveBeenCalledTimes(1);
    expect(emitSpy).toHaveBeenCalledWith('workspaceClosed', { workspaceId: 'ws-1', reason: 'deleted' });
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledWith('ws-1');
    disposeSpy.mockRestore();
    await __resetFileIndexManagerForTest();
  });
});

// ── workspace:delete 接线（设计 2026-12-19-workspace-delete-teardown §5.2）：三段编排的注入回调 ──
// 编排本身的行为锁在 delete-workspace.test.ts（协作者替身）；这里协作者全部真实，锁两件只有经
// 真实处理器才看得出的事：① 删除请求指向不存在的工作空间时入口幂等（Review Focus 1）；
// ② 处理器把 WorkspaceIpcOpts 的两个回调交给编排——浏览器回调拿 wsId、hub 解绑拿本地绑定行上的 groupId。
describe('workspace:delete 接线（三段编排的注入回调）', () => {
  afterEach(async () => {
    // 断开 spy 接线、还原模块 / 实例上的 spy，避免污染同文件其它用例（生产启动序列会重新注入真实 bus）
    wirePluginEventSources({} as never, () => undefined);
    vi.restoreAllMocks();
    await __resetFileIndexManagerForTest();
  });

  // Review Focus 1（评审裁定 A）：幂等要在**请求层**成立。编排自己对不存在的 id 是零动作，但处理器
  // 若在此之后仍无条件走保留的四步收尾，重复 / 迟到的删除请求就会为一个不存在的空间调停止入口、
  // 发 workspaceClosed——所以处理器入口先判存在。
  it('删除不存在的工作空间：处理器入口幂等返回——不进编排、保留的四步收尾一步不走、活动 id 不动', async () => {
    // 先让 ws-1 成为活动空间：下面断言「活动 id 不动」才有内容
    await handlers.get('workspace:switch')?.({} as never, 'ws-1');
    expect(getActiveWorkspaceId()).toBe('ws-1');
    const emitSpy = vi.fn();
    wirePluginEventSources({} as never, emitSpy);
    const orchestrationSpy = vi.spyOn(deleteWorkspaceModule, 'deleteWorkspaceFully');
    const disposeSpy = vi.spyOn(getFileIndexManager(), 'disposeWorkspace');
    const pluginConfigSpy = vi.spyOn(pluginConfigStore, 'deleteWorkspacePluginConfig');
    const pluginServiceSpy = vi.spyOn(pluginServiceManager, 'stopAllWorkspaceInstances');
    const deleteHandler = handlers.get('workspace:delete');
    expect(deleteHandler).toBeTypeOf('function');

    await expect(Promise.resolve(deleteHandler?.({} as never, 'ws-404'))).resolves.toBeUndefined();

    // 五个计数一次比对：红了能一眼看全处理器为这个不存在的空间多走了哪几步
    expect({
      orchestrationCalls: orchestrationSpy.mock.calls.length,
      fileIndexDisposals: disposeSpy.mock.calls.length,
      pluginConfigCleanups: pluginConfigSpy.mock.calls.length,
      pluginServiceStops: pluginServiceSpy.mock.calls.length,
      workspaceClosedEvents: emitSpy.mock.calls.filter(([event]) => event === 'workspaceClosed').length,
    }).toEqual({
      orchestrationCalls: 0,
      fileIndexDisposals: 0,
      pluginConfigCleanups: 0,
      pluginServiceStops: 0,
      workspaceClosedEvents: 0,
    });
    expect(getActiveWorkspaceId()).toBe('ws-1');
    expect(getWorkspace('ws-1')).not.toBeNull();
  });

  it('onWorkspaceDeleted / unbindHubGroup 经 WorkspaceIpcOpts 到达编排：前者拿 wsId、后者只拿该空间的绑定行', async () => {
    getDb()
      .prepare(`INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES ('g-1', 'ws-1', 0)`)
      .run();
    // 别的空间的绑定行（workspace_id 无外键，空间行可以不在）——不该被解绑
    getDb()
      .prepare(`INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES ('g-other', 'ws-9', 0)`)
      .run();
    // 一个带密钥覆盖、没在跑的成员：后收尾的钥匙串一步被真走到——必须落在文件头的 deleteSecret spy 上
    getDb()
      .prepare(
        `INSERT INTO agent_definitions
           (id, name, slug, version, system_prompt, model_name, source, model_provider_id)
         VALUES ('def-wiring', '接线', 'slug-def-wiring', '1', 'p', 'm', 'custom', NULL)`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO workspace_agent_members
           (instance_id, workspace_id, agent_definition_id, agent_user_id, api_key_override, last_running)
         VALUES ('inst-wiring', 'ws-1', 'def-wiring', 'agent-inst-wiring', 1, 0)`,
      )
      .run();
    const onDeleted = vi.fn();
    const unbind = vi.fn(async () => ({ ok: true }));
    handlers.clear();
    registerWorkspaceHandlers({ onWorkspaceDeleted: onDeleted, unbindHubGroup: unbind });
    const deleteHandler = handlers.get('workspace:delete');
    expect(deleteHandler).toBeTypeOf('function');

    await expect(Promise.resolve(deleteHandler?.({} as never, 'ws-1'))).resolves.toBeUndefined();

    expect(getWorkspace('ws-1')).toBeNull();
    expect(onDeleted).toHaveBeenCalledTimes(1);
    expect(onDeleted).toHaveBeenCalledWith('ws-1');
    expect(unbind).toHaveBeenCalledTimes(1);
    expect(unbind).toHaveBeenCalledWith('g-1');
    // 钥匙串：按删行之前读到的清单删这一个成员的覆盖密钥——落在 spy 上，不是真实钥匙串
    expect(keychain.deleteSecret).toHaveBeenCalledTimes(1);
    expect(keychain.deleteSecret).toHaveBeenCalledWith('agent.inst-wiring.api_key_override');
    await __resetFileIndexManagerForTest();
  });

  // 装配处的两行注入没有单测装置（`ipc/index.ts` 注册全部通道、`main/index.ts` 是启动序列），
  // 用源码读取型锁（仓库先例：tests/agent/runner-lookup-lock.test.ts）：这两行掉了，处理器拿到的
  // deps 就是空的——hub 侧登记与浏览器视图 / stash 静默残留，而上面那条接线锁仍绿。
  // 正则容忍换行——只在「注入真的掉了 / 换了去处」时红，不因排版变化红。
  it('装配：ipc/index.ts 注入 groups.unbind 与停流回调（两处注册同一个）、main/index.ts 注入 browserBoot.deleteWorkspace（源码读取型锁）', () => {
    const srcMain = path.resolve(__dirname, '../../src/main');
    const ipcIndex = fs.readFileSync(path.join(srcMain, 'ipc/index.ts'), 'utf8');
    const mainIndex = fs.readFileSync(path.join(srcMain, 'index.ts'), 'utf8');
    expect(ipcIndex).toMatch(
      /const hubGroups = createGroupClient\(\(method, payload, timeoutMs\) => hubRequest\(method, payload, timeoutMs\)\)/,
    );
    // 解绑回调注入在 workspace:* 处理器的注册调用里（经 hubRequest 的组客户端，不另起一份请求面）；
    // 停流回调（RouterService.stopAll）也在这一处注入——删除工作空间逐会话停流（终审修复 D2）。
    // 正则容忍换行——只在「注入真的掉了 / 换了去处」时红，不因排版变化红
    expect(ipcIndex).toMatch(
      /registerWorkspaceHandlers\(\{\s*\.\.\.opts,\s*unbindHubGroup: \(groupId\) => hubGroups\.unbind\(groupId\),\s*stopSessionStreams,?\s*\}\)/,
    );
    // 两处注册拿到的是同一个回调：在注册调用上方装配成一个常量，经 getRouterService 解析单例
    const defineAt = ipcIndex.indexOf('const stopSessionStreams = (sessionId: string): void => {');
    expect(defineAt).toBeGreaterThan(-1);
    const definition = ipcIndex.slice(defineAt, ipcIndex.indexOf('};', defineAt));
    expect(definition).toContain('getRouterService()?.stopAll(sessionId)');
    const workspaceCallAt = ipcIndex.indexOf('registerWorkspaceHandlers({');
    const sessionCallAt = ipcIndex.indexOf('registerSessionIpcHandlers({');
    expect(workspaceCallAt).toBeGreaterThan(defineAt);
    expect(sessionCallAt).toBeGreaterThan(defineAt);
    expect(ipcIndex.slice(sessionCallAt, ipcIndex.indexOf('});', sessionCallAt))).toContain('stopSessionStreams');
    expect(mainIndex).toMatch(/onWorkspaceDeleted: \(wsId\) => browserBoot\.deleteWorkspace\(wsId\)/);
  });

  // 整分支评审 M48（终审修复 D1）：行已不可逆地删掉之后的保留步骤若抛错，处理器此前会以「行已删」
  // reject（renderer 报删除失败而空间其实没了），并且后两步被跳过。协作者全部真实、spy 只让指定
  // 的那一步失败；每一轮都断言四步全走到、删除以成功收场、留一条点名那一步的 warn。
  it('删行之后的保留步骤逐步兜底：任一步失败都不报成删除失败、其余步骤照走、各留一条 warn', async () => {
    // 每个场景自己 spy 并让指定的那一步失败；之后对同一方法再 vi.spyOn 拿到的是同一个 mock（复用），
    // 用它读调用记录
    const scenarios: Array<{ name: string; breakStep: () => void; expectedWarn: RegExp }> = [
      {
        name: '文件索引释放抛错',
        breakStep: () => {
          vi.spyOn(getFileIndexManager(), 'disposeWorkspace').mockImplementation(() => {
            throw new Error('索引释放失败');
          });
        },
        expectedWarn: /释放文件索引失败/,
      },
      {
        name: '插件服务停止被拒',
        breakStep: () => {
          vi.spyOn(pluginServiceManager, 'stopAllWorkspaceInstances').mockRejectedValue(new Error('插件服务拒绝停止'));
        },
        expectedWarn: /停止插件服务失败/,
      },
    ];
    for (const { name, breakStep, expectedWarn } of scenarios) {
      handlers.clear();
      registerWorkspaceHandlers({});
      const emitSpy = vi.fn();
      wirePluginEventSources({} as never, emitSpy);
      // 每轮重新装（上一轮末尾 restoreAllMocks 把它还原了）
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      breakStep();
      const disposeSpy = vi.spyOn(getFileIndexManager(), 'disposeWorkspace');
      const stopServicesSpy = vi.spyOn(pluginServiceManager, 'stopAllWorkspaceInstances');
      // 先让 ws-1 成为活动空间：删除成功后活动 id 置空（发生在保留步骤之前，设计附录 C8 ④）
      await handlers.get('workspace:switch')?.({} as never, 'ws-1');
      const deleteHandler = handlers.get('workspace:delete');
      expect(deleteHandler).toBeTypeOf('function');

      await expect(Promise.resolve(deleteHandler?.({} as never, 'ws-1')), name).resolves.toBeUndefined();

      expect(getWorkspace('ws-1'), name).toBeNull();
      expect(getActiveWorkspaceId(), name).toBeNull();
      // 三步都走到了（失败的那一步也被调用过、抛错被接住）；workspaceClosed 照发
      expect(disposeSpy, name).toHaveBeenCalledWith('ws-1');
      expect(stopServicesSpy, name).toHaveBeenCalledWith('ws-1');
      expect(emitSpy, name).toHaveBeenCalledWith('workspaceClosed', { workspaceId: 'ws-1', reason: 'deleted' });
      // warn 点名失败的那一步（异步拒绝的 warn 在微任务里落：让一拍再读）
      await new Promise<void>((resolve) => setImmediate(resolve));
      const warnings = warnSpy.mock.calls.map((c) => [String(c[0]), c[1]]);
      expect(
        warnings,
        name,
      ).toEqual(
        expect.arrayContaining([
          [expect.stringMatching(expectedWarn), expect.objectContaining({ workspaceId: 'ws-1', error: expect.stringMatching(/失败|拒绝/) })],
        ]),
      );

      // 下一轮重新种 ws-1；断开 spy 接线，别让它漏到同文件的其它用例
      getDb()
        .prepare(
          `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
           VALUES ('ws-1', 'WS', '', '/tmp/ws-dir-1', 0, '@owner:s', '📁')`,
        )
        .run();
      vi.restoreAllMocks();
      wirePluginEventSources({} as never, () => undefined);
      await __resetFileIndexManagerForTest();
    }
  });
});
