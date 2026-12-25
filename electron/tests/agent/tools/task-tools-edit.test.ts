// electron/tests/agent/tools/task-tools-edit.test.ts
//
// update_task / cancel_task 两个能力工具的注册与工具层执行分支测试
// （计划 2026-12-24 agent 修改与取消看板任务 Task 9）。
//
// 设计要点：
//   - 目录元数据：两个工具在列（getDefs 紧跟 create_task）、displayName
//     「修改任务」/「取消任务」、tier=capability、defaultOn=false、带风险提示。
//   - execute（单测环境非 fork，走本地入口动态 import agent-task-edit）：
//     改了真落库；未挂靠警示按本轮有无 source=user 待办挂靠判定（与 create_task 同款：
//     无挂靠才带 warning）。
//   - 测试隔离：临时 AP_USER_DATA_DIR + runMigrations() + closeDb()；绝不写真实用户库。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import { insertTask, getTask } from '../../../src/main/storage/tasks/repo';
import { TaskTools } from '../../../src/main/agent/tools/task-tools';
import type { ToolContext } from '../../../src/main/agent/tools/types';
import { SIDEEFFECT_UNLINKED_WARNING } from '../../../src/main/agent/tools/shared/mandate-warning';
import { __setTodosForTest } from '../../../src/main/agent/tools/todo-tools';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-tools-edit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  getDb()
    .prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`)
    .run('ws1', 'Test', '/tmp/ws1', '@owner:home');
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 构造工具上下文（只填任务工具用到的字段；其余按 ToolContext 形状占位） */
function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    wsFs: {} as ToolContext['wsFs'],
    workspaceId: 'ws1',
    workspaceDir: '/tmp/ws1',
    skillRegistry: {} as ToolContext['skillRegistry'],
    streamSessionId: 'ss-unlinked',
    roomId: 'room-1',
    sendStreamChunk: () => undefined,
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: '@owner:home',
    ...over,
  };
}

describe('update_task / cancel_task 的注册与目录元数据', () => {
  it('handles / getCatalog：两个工具在列，displayName 修改任务 / 取消任务，tier=capability，defaultOn=false', () => {
    const tools = new TaskTools();
    expect(tools.handles('update_task')).toBe(true);
    expect(tools.handles('cancel_task')).toBe(true);

    const catalog = tools.getCatalog();
    const cases: Array<[string, string]> = [
      ['update_task', '修改任务'],
      ['cancel_task', '取消任务'],
    ];
    for (const [name, displayName] of cases) {
      const entry = catalog.find((e) => e.name === name);
      expect(entry).toBeDefined();
      expect(entry!.displayName).toBe(displayName);
      expect(entry!.category).toBe('任务');
      expect(entry!.tier).toBe('capability');
      expect(entry!.defaultOn).toBe(false);
      expect(entry!.riskNote).toBe('任务板状态变更');
    }

    // 定义顺序：两个新定义紧跟 create_task（顺序进目录、进 099 冻结名单）
    const names = tools.getDefs().map((d) => d.name);
    const createIdx = names.indexOf('create_task');
    expect(names[createIdx + 1]).toBe('update_task');
    expect(names[createIdx + 2]).toBe('cancel_task');
  });

  it('工具描述覆盖必讲要点：create_task 补 D9 指引，update_task / cancel_task 讲清 queue、分档与禁区', () => {
    const tools = new TaskTools();
    const defs = new Map(tools.getDefs().map((d) => [d.name, d.description]));
    expect(defs.get('create_task')).toContain(
      '已有任务要改指派对象或内容（或要取消）用 update_task / cancel_task，不要用 create_task 重复创建。',
    );
    const updateDesc = defs.get('update_task');
    expect(updateDesc).toBeDefined();
    for (const phrase of [
      '不要用 create_task 重复创建',
      'queue',
      'true',
      'false',
      '未开工',
      '已开工',
      '待验收',
      '已结束',
      '验收方式',
      '执行位置',
      '取消原任务再新建',
    ]) {
      expect(updateDesc).toContain(phrase);
    }
    const cancelDesc = defs.get('cancel_task');
    expect(cancelDesc).toBeDefined();
    for (const phrase of ['中断执行', 'submitted', '不能由 agent 取消']) {
      expect(cancelDesc).toContain(phrase);
    }
  });
});

describe('update_task / cancel_task 的 execute 分支（非 fork 走本地入口）', () => {
  it('execute update_task（非 fork 走本地入口）：改 title 生效；无挂靠时返回带 warning=SIDEEFFECT_UNLINKED_WARNING，有挂靠时无 warning', async () => {
    const tools = new TaskTools();
    const t = insertTask({ workspaceId: 'ws1', title: '原标题', creatorUserId: '@owner:home' });

    // 无挂靠：附带未挂靠警示（原文全等）
    const raw = await tools.execute(
      'update_task',
      { taskId: t.id, title: '新标题' },
      ctx({ streamSessionId: 'ss-unlinked' }),
    );
    const res = JSON.parse(raw) as {
      id: string;
      title: string;
      status: string;
      queued: boolean;
      warning?: string;
    };
    expect(res.id).toBe(t.id);
    expect(res.title).toBe('新标题');
    expect(res.queued).toBe(false);
    expect(res.warning).toBe(SIDEEFFECT_UNLINKED_WARNING);
    expect(getTask(t.id)!.title).toBe('新标题');

    // 有挂靠：不附 warning
    __setTodosForTest('ss-linked', [
      { id: 'todo-1', subject: '用户要求的修改', status: 'in_progress', source: 'user' },
    ]);
    try {
      const raw2 = await tools.execute(
        'update_task',
        { taskId: t.id, title: '再改一次' },
        ctx({ streamSessionId: 'ss-linked' }),
      );
      const res2 = JSON.parse(raw2) as { title: string; warning?: string };
      expect(res2.title).toBe('再改一次');
      expect('warning' in res2).toBe(false);
      expect(getTask(t.id)!.title).toBe('再改一次');
    } finally {
      __setTodosForTest('ss-linked', []);
    }
  });

  it('execute update_task：queue 非布尔 → 抛「queue 必须是布尔值」', async () => {
    const tools = new TaskTools();
    const t = insertTask({ workspaceId: 'ws1', title: '原标题', creatorUserId: '@owner:home' });
    await expect(
      tools.execute('update_task', { taskId: t.id, title: '不应生效', queue: 'yes' }, ctx()),
    ).rejects.toThrow('queue 必须是布尔值');
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  it('execute cancel_task：取消成功返回 { id, status } 且同样附未挂靠警示', async () => {
    const tools = new TaskTools();
    const t = insertTask({ workspaceId: 'ws1', title: '待取消', creatorUserId: '@owner:home' });
    const raw = await tools.execute('cancel_task', { taskId: t.id }, ctx());
    expect(JSON.parse(raw)).toEqual({
      id: t.id,
      status: 'cancelled',
      warning: SIDEEFFECT_UNLINKED_WARNING,
    });
    expect(getTask(t.id)!.status).toBe('cancelled');
  });
});
