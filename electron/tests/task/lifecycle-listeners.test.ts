// electron/tests/task/lifecycle-listeners.test.ts
//
// 托盘信号监听口（spec 2026-12-29-system-tray §5.2.1 #1/#2 / §5.2.3）：lifecycle-runs
// 的 human:changed / task:runChanged 两路监听口——既有 sink（渲染层推送）语义一字
// 不变，监听器在 sink 之后逐个收到；每个监听器单独隔离异常，绝不向外抛。
// 库夹具沿用 human-ipc.test.ts（临时目录 + 真实 SQLite 迁移）；mock 只落在
// electron 边界——本文件不触 IPC，既有 sink 用 spy 直注（setHumanChangedSink /
// setTaskRunChangedSink）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import {
  emitHumanChanged,
  emitRunChanged,
  setHumanChangedSink,
  setTaskRunChangedSink,
  addHumanChangedListener,
  addTaskRunChangedListener,
  __clearLifecycleListenersForTest,
  type HumanChangedEvent,
} from '../../src/main/task/lifecycle-runs';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-lifecycle-listeners-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp', '@owner:home');
});

afterEach(() => {
  // 监听器集与 sink 容器是模块级状态——逐例还原，防跨文件泄漏
  setHumanChangedSink(null);
  setTaskRunChangedSink(null);
  __clearLifecycleListenersForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('addHumanChangedListener（spec §5.2.1 #1）', () => {
  it('addHumanChangedListener 收到 insert 事件；退订后不再收到', () => {
    const sink = vi.fn();
    const listener = vi.fn();
    setHumanChangedSink(sink);
    const unsub = addHumanChangedListener(listener);
    const e: HumanChangedEvent = { sessionId: 's1', requestId: 'r1', kind: 'inserted' };
    emitHumanChanged(e);
    // 监听器收到同一事件；既有 sink 照常收到（语义不变）
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(e);
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith(e);
    // 退订：监听器不再收到，sink 语义不变
    unsub();
    emitHumanChanged({ sessionId: 's1', kind: 'answered' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('监听器抛错时既有 sink 照常收到、emitHumanChanged 不抛', () => {
    const sink = vi.fn();
    const bad = vi.fn(() => {
      throw new Error('监听器坏了');
    });
    const good = vi.fn();
    setHumanChangedSink(sink);
    addHumanChangedListener(bad);
    addHumanChangedListener(good);
    expect(() => emitHumanChanged({ sessionId: 's1', kind: 'inserted' })).not.toThrow();
    expect(sink).toHaveBeenCalledTimes(1); // 既有 sink 不受监听器异常影响
    expect(good).toHaveBeenCalledTimes(1); // 抛错的监听器不拖累其它监听器
  });

  it('__clearLifecycleListenersForTest 清空后不再收到', () => {
    const listener = vi.fn();
    addHumanChangedListener(listener);
    emitHumanChanged({ sessionId: 's1', kind: 'inserted' });
    expect(listener).toHaveBeenCalledTimes(1);
    __clearLifecycleListenersForTest();
    emitHumanChanged({ sessionId: 's1', kind: 'inserted' });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('addTaskRunChangedListener（spec §5.2.1 #2）', () => {
  it('addTaskRunChangedListener 收到 failed 事件；退订后不再收到', () => {
    const sink = vi.fn();
    const listener = vi.fn();
    setTaskRunChangedSink(sink);
    const unsub = addTaskRunChangedListener(listener);
    emitRunChanged('t1', 'r1', 'failed');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ taskId: 't1', runId: 'r1', status: 'failed' });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledWith({ taskId: 't1', runId: 'r1', status: 'failed' });
    unsub();
    emitRunChanged('t1', 'r1', 'running');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledTimes(2);
  });

  it('监听器抛错时既有 sink 照常收到、emitRunChanged 不抛', () => {
    const sink = vi.fn();
    const bad = vi.fn(() => {
      throw new Error('监听器坏了');
    });
    const good = vi.fn();
    setTaskRunChangedSink(sink);
    addTaskRunChangedListener(bad);
    addTaskRunChangedListener(good);
    expect(() => emitRunChanged('t1', 'r1', 'submitted')).not.toThrow();
    expect(sink).toHaveBeenCalledTimes(1);
    expect(good).toHaveBeenCalledTimes(1);
  });

  it('__clearLifecycleListenersForTest 清空后不再收到', () => {
    const listener = vi.fn();
    addTaskRunChangedListener(listener);
    emitRunChanged('t1', 'r1', 'failed');
    expect(listener).toHaveBeenCalledTimes(1);
    __clearLifecycleListenersForTest();
    emitRunChanged('t1', 'r1', 'failed');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
