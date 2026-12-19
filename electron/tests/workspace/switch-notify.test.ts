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
// 编排本身的行为锁在 delete-workspace.test.ts（协作者替身）；这里协作者全部真实，只锁「处理器把
// WorkspaceIpcOpts 的两个回调交给编排」这一跳：浏览器回调拿 wsId、hub 解绑拿本地绑定行上的 groupId。
describe('workspace:delete 接线（三段编排的注入回调）', () => {
  it('onWorkspaceDeleted / unbindHubGroup 经 WorkspaceIpcOpts 到达编排：前者拿 wsId、后者只拿该空间的绑定行', async () => {
    getDb()
      .prepare(`INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES ('g-1', 'ws-1', 0)`)
      .run();
    // 别的空间的绑定行（workspace_id 无外键，空间行可以不在）——不该被解绑
    getDb()
      .prepare(`INSERT INTO hub_group_bindings (group_id, workspace_id, updated_at) VALUES ('g-other', 'ws-9', 0)`)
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
    await __resetFileIndexManagerForTest();
  });

  // 装配处的两行注入没有单测装置（`ipc/index.ts` 注册全部通道、`main/index.ts` 是启动序列），
  // 用源码读取型锁（仓库先例：tests/agent/runner-lookup-lock.test.ts）：这两行掉了，处理器拿到的
  // deps 就是空的——hub 侧登记与浏览器视图 / stash 静默残留，而上面那条接线锁仍绿。
  // 正则容忍换行——只在「注入真的掉了 / 换了去处」时红，不因排版变化红。
  it('装配：ipc/index.ts 注入 groups.unbind、main/index.ts 注入 browserBoot.deleteWorkspace（源码读取型锁）', () => {
    const srcMain = path.resolve(__dirname, '../../src/main');
    const ipcIndex = fs.readFileSync(path.join(srcMain, 'ipc/index.ts'), 'utf8');
    const mainIndex = fs.readFileSync(path.join(srcMain, 'index.ts'), 'utf8');
    expect(ipcIndex).toMatch(
      /const hubGroups = createGroupClient\(\(method, payload, timeoutMs\) => hubRequest\(method, payload, timeoutMs\)\)/,
    );
    // 解绑回调注入在 workspace:* 处理器的注册调用里（经 hubRequest 的组客户端，不另起一份请求面）
    expect(ipcIndex).toMatch(
      /registerWorkspaceHandlers\(\{\s*\.\.\.opts,\s*unbindHubGroup: \(groupId\) => hubGroups\.unbind\(groupId\),?\s*\}\)/,
    );
    expect(mainIndex).toMatch(/onWorkspaceDeleted: \(wsId\) => browserBoot\.deleteWorkspace\(wsId\)/);
  });
});
