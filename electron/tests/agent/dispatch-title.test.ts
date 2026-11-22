// electron/tests/agent/dispatch-title.test.ts
//
// dispatch 短标题契约（P3 spec §6.2）：
//   1. 工具 schema：dispatch:<slug> / dispatch_bg:<slug> 均声明可选 title
//   2. 线协议：buildDispatchMessage / parseDispatchEvent title 透传（缺省不携带字段）
//   3. 账本落库：task.title = title ?? 截断(body)（带/缺省/空白三向，fresh 与
//      followup 权威复位两路）
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

vi.mock('../../src/main/memory/extraction', () => ({
  scheduleExtraction: vi.fn(),
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { ledgerInsertDispatch } from '../../src/main/agent/dispatch-task-ledger';
import { buildDispatchMessage, parseDispatchEvent } from '../../src/main/agent/dispatch';
import { getDispatchToolDefs, getOrchestrationToolDefs } from '../../src/main/agent/builtin-tools';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-dispatch-title-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let sessionId = '';

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
        default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
     VALUES ('inst-sub', 'sub', 'sub', '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
  ).run();
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES ('inst-sub', 'ws', 'inst-sub', 'agent-sub')`,
  ).run();
  sessionId = insertSession({ workspaceId: 'ws', title: '标题', kind: 'chat' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('dispatch 工具 schema：title 可选声明', () => {
  const subs = [{ slug: 'coder', assignmentId: 'inst-sub', description: '码手' }];

  it('dispatch:<slug> 与 dispatch_bg:<slug> 均含 title 属性（非必填）', () => {
    const defs = [...getDispatchToolDefs(subs), ...getOrchestrationToolDefs(subs)];
    const dispatchDef = defs.find((d) => d.name === 'dispatch:coder');
    const bgDef = defs.find((d) => d.name === 'dispatch_bg:coder');
    expect(dispatchDef?.inputSchema.required).toEqual(['task']);
    expect(bgDef?.inputSchema.required).toEqual(['task']);
    const props = dispatchDef?.inputSchema.properties as Record<string, unknown>;
    const bgProps = bgDef?.inputSchema.properties as Record<string, unknown>;
    expect(props['title']).toBeDefined();
    expect(bgProps['title']).toBeDefined();
  });
});

describe('dispatch 线协议：title 透传', () => {
  it('buildDispatchMessage 带 title → content.title 携带；缺省 → 字段缺席', () => {
    const withTitle = buildDispatchMessage({
      body: '简报正文',
      fromAssignmentId: 'pm',
      toAssignmentId: 'sub',
      title: '登录重构',
    });
    expect(withTitle.content.title).toBe('登录重构');

    const without = buildDispatchMessage({
      body: '简报正文',
      fromAssignmentId: 'pm',
      toAssignmentId: 'sub',
    });
    expect('title' in without.content).toBe(false);
  });

  it('parseDispatchEvent：string title 保留；非 string 按缺席丢弃（不连带拒整条）', () => {
    const base = {
      body: 'b',
      task_id: 't-1',
      dispatch_from: 'pm',
      dispatch_to: 'sub',
    };
    expect(parseDispatchEvent({ ...base, title: '短标题' })?.title).toBe('短标题');
    const dropped = parseDispatchEvent({ ...base, title: 123 });
    expect(dropped).not.toBeNull();
    expect('title' in (dropped ?? {})).toBe(false);
  });
});

describe('ledgerInsertDispatch：task.title = title ?? 截断(body)', () => {
  const input = (taskId: string, body: string, title?: string) => ({
    taskId,
    body,
    pmAssignmentId: 'inst-pm',
    subAssignmentId: 'inst-sub',
    sessionId,
    ...(title !== undefined ? { title } : {}),
  });

  it('带 title → task.title 即短标题（fresh 落库；>20 字硬截——UI 展示上限）', () => {
    ledgerInsertDispatch(input('T-t1', '很长的任务简报，包含目标、边界与验收标准', '登录重构'));
    expect(getTask('T-t1')?.title).toBe('登录重构');

    const longTitle = '这是一个超过二十字的泳道短标题用来锁定硬截断行为';
    ledgerInsertDispatch(input('T-t1b', '简报全文仍在 body', longTitle));
    expect(getTask('T-t1b')?.title).toBe(longTitle.slice(0, 20));
  });

  it('缺省 title → task.title 截断 body（80 字上限）', () => {
    const body = '甲'.repeat(120);
    ledgerInsertDispatch(input('T-t2', body));
    expect(getTask('T-t2')?.title).toBe('甲'.repeat(80));

    ledgerInsertDispatch(input('T-t3', '短简报'));
    expect(getTask('T-t3')?.title).toBe('短简报');
  });

  it('空白 title 视为缺席（回退截断 body）', () => {
    ledgerInsertDispatch(input('T-t4', '真实简报', '   '));
    expect(getTask('T-t4')?.title).toBe('真实简报');
  });

  it('followup 链复用（权威复位）→ title 同样取 title ?? 截断(body)', () => {
    ledgerInsertDispatch(input('T-t5', '首轮简报', '首轮标题'));
    // 第二轮复用（同 taskId，registry 复用路径）：不带 title → 回退截断新简报
    ledgerInsertDispatch(input('T-t5', '第二轮追问简报'));
    const t = getTask('T-t5');
    expect(t?.status).toBe('in_progress');
    expect(t?.title).toBe('第二轮追问简报');

    // 第三轮复用带新 title → 短标题更新
    ledgerInsertDispatch(input('T-t5', '第三轮简报', '三轮短标题'));
    expect(getTask('T-t5')?.title).toBe('三轮短标题');
  });
});
