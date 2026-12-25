// electron/tests/agent/tools/agent-task-edit.test.ts
//
// agentUpdateTask 的单测（计划 2026-12-24 agent 修改与取消看板任务 Task 3）：
// 守卫 / 白名单 / 分档闸 / 六个基础字段。
// 隔离夹具照 tests/agent/tools/task-tools.test.ts：临时 AP_USER_DATA_DIR +
// runMigrations() + closeDb()；绝不写真实用户库。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import {
  insertTask,
  getTask,
  updateTask,
  type TaskRow,
} from '../../../src/main/storage/tasks/repo';
import { archiveGroup, createGroup } from '../../../src/main/storage/task-groups/repo';
import { listDependencyEdges } from '../../../src/main/storage/tasks/dependencies-repo';
import { setTaskRelations } from '../../../src/main/task/relations';
import { insertSession } from '../../../src/main/storage/sessions/repo';
import { createTeam } from '../../../src/main/agent/team';
import {
  AV,
  disablePluginIn,
  seedPluginAgentDef,
  seedMember,
} from '../availability-fixture';
import {
  agentCancelTask,
  agentUpdateTask,
} from '../../../src/main/agent/tools/agent-task-edit';
import * as executorMod from '../../../src/main/task/executor';
import * as lifecycleMod from '../../../src/main/task/lifecycle';

// 调度器通知断言：spy 模块导出（tsc→CJS 编译为属性访问，spy 生效；照 ipc-handlers.test.ts 先例）
const notifyExecutorSpy = vi.spyOn(executorMod, 'notifyExecutor');
// 取消单点断言：agentCancelTask 必须走 cancelTask（不直写 status；照 groups-ipc.test.ts 先例）
const cancelTaskSpy = vi.spyOn(lifecycleMod, 'cancelTask');

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-agent-task-edit-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

let groupId = '';

/** 种一个任务（缺省 ws1 / draft，其余按 over 展开） */
function seedTask(over: Partial<Parameters<typeof insertTask>[0]> = {}): TaskRow {
  return insertTask({
    workspaceId: 'ws1',
    title: '原标题',
    description: '原描述',
    creatorUserId: '@owner:home',
    ...over,
  });
}

/** 取一次调用的错误文案（没抛返回「未抛错」哨兵字符串，便于 toBe 全等断言） */
async function errorMessageOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return '__NO_ERROR__';
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const db = getDb();
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`).run(
    'ws1',
    'Test1',
    '/tmp/ws1',
    '@owner:home',
  );
  db.prepare(`INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`).run(
    'ws2',
    'Test2',
    '/tmp/ws2',
    '@owner:home',
  );
  // 成员 / 分组照 brief 夹具种上：本任务不改指派与分组，但后续任务沿用这份夹具
  db.prepare(
    `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name)
     VALUES (?, ?, ?, '1', 'p', 'm')`,
  ).run('def1', 'def1', 'def1');
  db.prepare(
    `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
     VALUES (?, ?, ?, ?)`,
  ).run('inst1', 'ws1', 'def1', '@inst1:s');
  groupId = createGroup({ workspaceId: 'ws1', name: '开发组' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
  notifyExecutorSpy.mockClear();
  cancelTaskSpy.mockClear();
});

describe('agentUpdateTask：守卫与白名单', () => {
  it('任务不存在 → 抛「任务 T-999 不存在——先用 list_tasks 查真实 ID」', async () => {
    const msg = await errorMessageOf(
      agentUpdateTask({ taskId: 'T-999', workspaceId: 'ws1', patch: { title: '新标题' } }),
    );
    expect(msg).toBe('任务 T-999 不存在——先用 list_tasks 查真实 ID');
  });

  it('任务属于别的工作空间 → 抛「该任务不属于当前工作空间，不能修改」', async () => {
    const t = seedTask({ workspaceId: 'ws2' });
    const msg = await errorMessageOf(
      agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
    );
    expect(msg).toBe('该任务不属于当前工作空间，不能修改');
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  it('派发链簿记行（origin=dispatch）→ 沿用 assertNotDispatchRow 的文案，零写入', async () => {
    const t = seedTask({ origin: 'dispatch' });
    const msg = await errorMessageOf(
      agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
    );
    expect(msg).toBe('派发链由会话链管理，不可从任务接口编辑/移动/置顶');
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  it('已归档任务 → 抛「任务已归档，请先在看板恢复」', async () => {
    const t = seedTask({ archivedAt: Date.now() });
    const msg = await errorMessageOf(
      agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
    );
    expect(msg).toBe('任务已归档，请先在看板恢复');
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  it('跨节点行（routing 非本机 / delegationId 非空 / delegationRole 非空 / status=pending）→ 抛「跨节点任务不支持修改，请到看板处理」', async () => {
    const copy = '跨节点任务不支持修改，请到看板处理';
    const routed = seedTask({ routing: { mode: 'group', groupId: 'wg1' } });
    expect(
      await errorMessageOf(
        agentUpdateTask({ taskId: routed.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
      ),
    ).toBe(copy);
    expect(getTask(routed.id)!.title).toBe('原标题');

    const delegated = seedTask({ delegationId: 'del-1' });
    expect(
      await errorMessageOf(
        agentUpdateTask({ taskId: delegated.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
      ),
    ).toBe(copy);
    expect(getTask(delegated.id)!.title).toBe('原标题');

    const role = seedTask();
    updateTask(role.id, { delegationRole: 'in' });
    expect(
      await errorMessageOf(
        agentUpdateTask({ taskId: role.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
      ),
    ).toBe(copy);
    expect(getTask(role.id)!.title).toBe('原标题');

    const pending = seedTask({ status: 'pending' });
    expect(
      await errorMessageOf(
        agentUpdateTask({ taskId: pending.id, workspaceId: 'ws1', patch: { title: '新标题' } }),
      ),
    ).toBe(copy);
    expect(getTask(pending.id)!.title).toBe('原标题');
  });

  it('status / acceptancePolicy / autoAccept / routing / 未知键 → 各自人话拒绝，整笔零写入', async () => {
    const t = seedTask();
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { status: 'cancelled', title: '不该落' },
        '状态不能直接改：给草稿指派对象即入队，撤回请用 cancel_task',
      ],
      [{ acceptancePolicy: 'auto', title: '不该落' }, '验收方式创建后不可改'],
      [{ autoAccept: true, title: '不该落' }, '验收方式创建后不可改'],
      [{ routing: { mode: 'local' }, title: '不该落' }, '执行位置不可改'],
      [{ foo: 1, bar: 2, title: '不该落' }, '不支持修改字段：foo、bar'],
    ];
    for (const [patch, expected] of cases) {
      const msg = await errorMessageOf(agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch }));
      expect(msg).toBe(expected);
      const row = getTask(t.id)!;
      expect(row.title).toBe('原标题');
      expect(row.status).toBe('draft');
    }
  });
});

describe('agentUpdateTask：分档闸（Q-1：排队中全字段可改）', () => {
  it('draft / assigned：六个基础字段都能改', async () => {
    for (const status of ['draft', 'assigned'] as const) {
      const t = seedTask({ status });
      const res = await agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: {
          title: `${status} 新标题`,
          description: `${status} 新描述`,
          priority: 10,
          deadlineAt: 1_800_000_000_000,
          scheduledAt: 1_800_000_100_000,
          recurrenceRule: '0 9 * * *',
        },
      });
      const row = getTask(t.id)!;
      expect(row.title).toBe(`${status} 新标题`);
      expect(row.description).toBe(`${status} 新描述`);
      expect(row.priority).toBe(10);
      expect(row.deadlineAt).toBe(1_800_000_000_000);
      expect(row.scheduledAt).toBe(1_800_000_100_000);
      expect(row.recurrenceRule).toBe('cron:0 9 * * *');
      expect(row.status).toBe(status);
      expect(res).toEqual({
        id: t.id,
        title: `${status} 新标题`,
        status,
        assigneeAgentId: null,
        targetTeamId: null,
        targetSessionId: null,
        priority: 10,
        scheduledAt: 1_800_000_100_000,
        deadlineAt: 1_800_000_000_000,
        recurrenceRule: 'cron:0 9 * * *',
        groupId: null,
        queued: false,
        // Task 6 起规则非空带 schedule 回显（精确时刻表见「入队」describe 的假时钟锁）
        schedule: expect.objectContaining({
          summary: '每天 09:00',
          nextRuns: expect.any(Array),
        }),
      });
    }
  });

  it('in_progress：改 title / priority / deadlineAt 成功；改 description → 拒且文案含「只能改标题、优先级、截止时间」与出路（插话 / 先取消）', async () => {
    const t = seedTask({ status: 'in_progress' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { title: '进行中的新标题', priority: 7, deadlineAt: null },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('进行中的新标题');
    expect(row.priority).toBe(7);
    expect(row.deadlineAt).toBeNull();
    expect(res.status).toBe('in_progress');

    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { description: '不该落' },
      }),
    );
    expect(msg).toBe(
      '任务已开工（in_progress），只能改标题、优先级、截止时间；description 改不了。' +
        '补充要求请在会话里直接说（插话）；要换人先取消再新建',
    );
    expect(getTask(t.id)!.description).toBe('原描述');
    expect(getTask(t.id)!.title).toBe('进行中的新标题');
  });

  it('session_queued / waiting_human / paused：同 in_progress（各一条）', async () => {
    for (const status of ['session_queued', 'waiting_human', 'paused'] as const) {
      const t = seedTask({ status });
      await agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { title: `${status} 新标题`, priority: 4, deadlineAt: 1_800_000_200_000 },
      });
      const row = getTask(t.id)!;
      expect(row.title).toBe(`${status} 新标题`);
      expect(row.priority).toBe(4);
      expect(row.deadlineAt).toBe(1_800_000_200_000);

      const msg = await errorMessageOf(
        agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { description: '不该落' } }),
      );
      expect(msg).toBe(
        `任务已开工（${status}），只能改标题、优先级、截止时间；description 改不了。` +
          '补充要求请在会话里直接说（插话）；要换人先取消再新建',
      );
      expect(getTask(t.id)!.description).toBe('原描述');
    }
  });

  it('submitted：任何键都拒「任务待验收，修改由用户在看板上处理」', async () => {
    const t = seedTask({ status: 'submitted' });
    for (const patch of [{ title: '不该落' }, { priority: 1 }, { deadlineAt: null }]) {
      const msg = await errorMessageOf(agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch }));
      expect(msg).toBe('任务待验收，修改由用户在看板上处理');
    }
    const row = getTask(t.id)!;
    expect(row.title).toBe('原标题');
    expect(row.priority).toBe(0);
  });

  it('completed / failed / cancelled：任何键都拒「任务已结束（…），不能再修改」', async () => {
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      const t = seedTask({ status });
      const msg = await errorMessageOf(
        agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { title: '不该落' } }),
      );
      expect(msg).toBe(`任务已结束（${status}），不能再修改`);
      expect(getTask(t.id)!.title).toBe('原标题');
    }
  });
});

describe('agentUpdateTask：基础字段', () => {
  it('改 title / description / priority(10 也通过) / deadlineAt(null 清空) / scheduledAt → 行上生效、返回体字段一致', async () => {
    const t = seedTask({
      priority: 3,
      deadlineAt: 1_700_000_000_000,
      scheduledAt: 1_700_000_100_000,
    });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: {
        title: '新标题',
        description: '新描述',
        priority: 10,
        deadlineAt: null,
        scheduledAt: 1_900_000_000_000,
      },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('新标题');
    expect(row.description).toBe('新描述');
    expect(row.priority).toBe(10);
    expect(row.deadlineAt).toBeNull();
    expect(row.scheduledAt).toBe(1_900_000_000_000);
    expect(res).toEqual({
      id: t.id,
      title: '新标题',
      status: 'draft',
      assigneeAgentId: null,
      targetTeamId: null,
      targetSessionId: null,
      priority: 10,
      scheduledAt: 1_900_000_000_000,
      deadlineAt: null,
      recurrenceRule: null,
      groupId: null,
      queued: false,
    });
  });

  it('只带出现过的键：未传字段保持原值', async () => {
    const t = seedTask({
      description: '保留描述',
      priority: 5,
      deadlineAt: 123,
      scheduledAt: 456,
    });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { title: '只改标题' },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('只改标题');
    expect(row.description).toBe('保留描述');
    expect(row.priority).toBe(5);
    expect(row.deadlineAt).toBe(123);
    expect(row.scheduledAt).toBe(456);
    expect(res.title).toBe('只改标题');
    expect(res.priority).toBe(5);
  });

  it('title 空白 → 「标题不能为空」；priority 非整数 → 拒；整笔零写入', async () => {
    const t = seedTask({ title: '原标题', description: '原描述', priority: 2 });
    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '   ', description: '不该落' },
        }),
      ),
    ).toBe('标题不能为空');
    expect(getTask(t.id)!.title).toBe('原标题');
    expect(getTask(t.id)!.description).toBe('原描述');

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: 123, description: '不该落' },
        }),
      ),
    ).toBe('标题不能为空');
    expect(getTask(t.id)!.title).toBe('原标题');
    expect(getTask(t.id)!.description).toBe('原描述');

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', priority: 1.5 },
        }),
      ),
    ).toBe('priority 必须是整数');
    expect(getTask(t.id)!.title).toBe('原标题');
    expect(getTask(t.id)!.priority).toBe(2);

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', priority: '5' },
        }),
      ),
    ).toBe('priority 必须是整数');
    expect(getTask(t.id)!.title).toBe('原标题');
  });

  it('description 非字符串 / deadlineAt / scheduledAt 既非 null 也非有限数字 → 拒，整笔零写入', async () => {
    const t = seedTask({ title: '原标题', description: '原描述' });
    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', description: 123 },
        }),
      ),
    ).toBe('description 必须是字符串');

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', deadlineAt: 'tomorrow' },
        }),
      ),
    ).toBe('deadlineAt 必须是 null 或有限数字');

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', scheduledAt: Number.NaN },
        }),
      ),
    ).toBe('scheduledAt 必须是 null 或有限数字');

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', scheduledAt: Number.POSITIVE_INFINITY },
        }),
      ),
    ).toBe('scheduledAt 必须是 null 或有限数字');

    const row = getTask(t.id)!;
    expect(row.title).toBe('原标题');
    expect(row.description).toBe('原描述');
    expect(row.deadlineAt).toBeNull();
    expect(row.scheduledAt).toBeNull();
  });

  it('recurrenceRule 非法 → 拒「循环规则无效：…」零写入；合法裸 cron 归一成 cron: 串入库', async () => {
    const t = seedTask({ title: '原标题', recurrenceRule: null });
    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', recurrenceRule: '0 25 * * *' },
        }),
      ),
    ).toBe('循环规则无效：小时 25 超出 0–23');
    expect(getTask(t.id)!.title).toBe('原标题');
    expect(getTask(t.id)!.recurrenceRule).toBeNull();

    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { recurrenceRule: '0 9 * * *' },
    });
    expect(getTask(t.id)!.recurrenceRule).toBe('cron:0 9 * * *');
    expect(res.recurrenceRule).toBe('cron:0 9 * * *');

    const cleared = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { recurrenceRule: null },
    });
    expect(getTask(t.id)!.recurrenceRule).toBeNull();
    expect(cleared.recurrenceRule).toBeNull();
  });

});

describe('agentUpdateTask：指派对象', () => {
  // 本 describe 的附加世界（外层 beforeEach 已种 ws1 / ws2 / ws1 成员 inst1 / ws1 分组）：
  //   - ws2：定义 def2 + 成员 inst2 + 会话 ws2SessionId（跨工作空间归属测试用）
  //   - ws1：第二个成员 inst3（建队至少 2 人）、团队 teamId、会话 ws1SessionId（候选清单用）
  let teamId = '';
  let ws1SessionId = '';
  let ws2SessionId = '';

  beforeEach(() => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run('def2', 'def2', 'def2');
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run('inst2', 'ws2', 'def2', '@inst2:s');
    db.prepare(
      `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run('def3', 'def3', 'def3');
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run('inst3', 'ws1', 'def3', '@inst3:s');
    ws2SessionId = insertSession({ workspaceId: 'ws2', title: '别的空间的会话', kind: 'chat' }).id;
    ws1SessionId = insertSession({ workspaceId: 'ws1', title: '本空间会话', kind: 'chat' }).id;
    teamId = createTeam('ws1', '开发队', '👥', ['inst1', 'inst3'], 'inst1').id;
  });

  /** 在 ws1 停用插件 pg，并种下它自带的智能体 X（成员 inst-pg；沿用 reception 夹具做法） */
  function seedDisabledPluginAgent(): void {
    disablePluginIn('ws1');
    seedPluginAgentDef();
    seedMember('inst-pg', 'ws1', AV.pluginDef);
  }

  it('草稿指派 agent → 三列只有 assigneeAgentId，其余清空（替换语义）', async () => {
    const t = seedTask();
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: 'inst1' },
    });
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBe('inst1');
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
    // Task 6 起草稿带指派键即入队（原断言为 draft，按设计 §6 第 7 步改准）
    expect(row.status).toBe('assigned');
    expect(res.assigneeAgentId).toBe('inst1');
    expect(res.targetTeamId).toBeNull();
    expect(res.targetSessionId).toBeNull();
    expect(res.queued).toBe(true);
  });

  it('已有 targetTeamId 的任务改派 agent → 团队列被清空', async () => {
    const t = seedTask({ targetTeamId: teamId });
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: 'inst1' },
    });
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBe('inst1');
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
  });

  it('传 assigneeAgentId: null 清空草稿的指派 → 三列全 null、仍为 draft', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1' });
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: null },
    });
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBeNull();
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
    expect(row.status).toBe('draft');
  });

  it('assigned 任务清空指派 → 拒「排队的任务不能取消指派；要撤回请取消任务」，零写入', async () => {
    const t = seedTask({ status: 'assigned', assigneeAgentId: 'inst1' });
    for (const value of [null, ''] as const) {
      const msg = await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { assigneeAgentId: value, title: '不该落' },
        }),
      );
      expect(msg).toBe('排队的任务不能取消指派；要撤回请取消任务');
      const row = getTask(t.id)!;
      expect(row.assigneeAgentId).toBe('inst1');
      expect(row.status).toBe('assigned');
      expect(row.title).toBe('原标题');
    }
  });

  it('已开工档带指派键 → 先被分档闸拒（轮不到清空 / 指派校验）', async () => {
    const t = seedTask({ status: 'in_progress', assigneeAgentId: 'inst1' });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { assigneeAgentId: null },
      }),
    );
    expect(msg).toBe(
      '任务已开工（in_progress），只能改标题、优先级、截止时间；assigneeAgentId 改不了。' +
        '补充要求请在会话里直接说（插话）；要换人先取消再新建',
    );
    expect(getTask(t.id)!.assigneeAgentId).toBe('inst1');
  });

  it('不存在的 assigneeAgentId → 拒，文案含「指派 agent 已不在工作空间」与「可指派的对象」及一个真实候选', async () => {
    const t = seedTask();
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { assigneeAgentId: 'ghost01' },
      }),
    );
    const lines = msg.split('\n');
    expect(lines[0]).toBe('指派 agent 已不在工作空间: ghost01');
    expect(lines).toHaveLength(2);
    const candidates = lines[1] ?? '';
    expect(candidates.startsWith('可指派的对象（agent / 团队 / 会话）：')).toBe(true);
    // 一个真实候选（agent 名称（instanceId））与团队 / 会话条目，；连接
    expect(candidates).toContain('def1（inst1）');
    expect(candidates).toContain(`开发队（${teamId}）`);
    expect(candidates).toContain(`本空间会话（${ws1SessionId}）`);
    expect(candidates).toContain('；');
    // 零写入
    expect(getTask(t.id)!.assigneeAgentId).toBeNull();
  });

  it('别的空间的成员 id / 别的空间的 targetSessionId → 拒（候选清单不含它们）', async () => {
    const t = seedTask();
    const memberMsg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { assigneeAgentId: 'inst2' },
      }),
    );
    const memberLines = memberMsg.split('\n');
    expect(memberLines[0]).toBe('指派 agent 已不在工作空间: inst2');
    const memberCandidates = memberLines[1] ?? '';
    expect(memberCandidates.startsWith('可指派的对象（agent / 团队 / 会话）：')).toBe(true);
    expect(memberCandidates).not.toContain('def2（inst2）');
    expect(memberCandidates).toContain('def1（inst1）');

    const sessionMsg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { targetSessionId: ws2SessionId },
      }),
    );
    const sessionLines = sessionMsg.split('\n');
    expect(sessionLines[0]).toBe(
      `目标会话不属于本工作空间: ${ws2SessionId.slice(0, 12)}`,
    );
    const sessionCandidates = sessionLines[1] ?? '';
    expect(sessionCandidates.startsWith('可指派的对象（agent / 团队 / 会话）：')).toBe(true);
    expect(sessionCandidates).not.toContain('别的空间的会话');
    expect(sessionCandidates).not.toContain(ws2SessionId);

    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBeNull();
    expect(row.targetSessionId).toBeNull();
  });

  it('目标团队属于别的空间 → 拒「目标团队不属于本工作空间」+ 候选清单，零写入', async () => {
    const foreignTeamId = 'foreign-team-1234567890';
    getDb()
      .prepare(
        `INSERT INTO teams (id, workspace_id, name, leader_instance_id) VALUES (?, 'ws2', ?, 'inst2')`,
      )
      .run(foreignTeamId, '别的空间的团队');
    const t = seedTask({ title: '原标题' });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { targetTeamId: foreignTeamId, title: '不该落' },
      }),
    );
    const lines = msg.split('\n');
    expect(lines[0]).toBe(`目标团队不属于本工作空间: ${foreignTeamId.slice(0, 12)}`);
    expect(lines).toHaveLength(2);
    const candidates = lines[1] ?? '';
    expect(candidates.startsWith('可指派的对象（agent / 团队 / 会话）：')).toBe(true);
    expect(candidates).toContain(`开发队（${teamId}）`);
    expect(candidates).not.toContain('别的空间的团队');
    expect(candidates).not.toContain(foreignTeamId);
    const row = getTask(t.id)!;
    expect(row.targetTeamId).toBeNull();
    expect(row.title).toBe('原标题');
  });

  it('指派键同时给两个非空值 → 拒「三选一」，零写入（不是 SQLite 触发器文案）', async () => {
    const t = seedTask({ title: '原标题' });
    for (const patch of [
      { assigneeAgentId: 'inst1', targetTeamId: teamId, title: '不该落' },
      { targetTeamId: teamId, targetSessionId: ws1SessionId, title: '不该落' },
      { assigneeAgentId: 'inst1', targetSessionId: ws1SessionId, title: '不该落' },
    ]) {
      const msg = await errorMessageOf(
        agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch }),
      );
      expect(msg).toBe(
        '指派对象只能指定一个：assigneeAgentId / targetTeamId / targetSessionId 三选一',
      );
      expect(msg).not.toContain('任务委派目标三列');
      const row = getTask(t.id)!;
      expect(row.assigneeAgentId).toBeNull();
      expect(row.targetTeamId).toBeNull();
      expect(row.targetSessionId).toBeNull();
      expect(row.title).toBe('原标题');
    }
  });

  it('目标会话不存在 → 拒「目标会话不存在」', async () => {
    const t = seedTask();
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { targetSessionId: 'sess-nope' },
      }),
    );
    expect(msg.split('\n')[0]).toBe('目标会话不存在: sess-nope');
    expect(msg).toContain('可指派的对象（agent / 团队 / 会话）：');
    expect(getTask(t.id)!.targetSessionId).toBeNull();
  });

  it('停用插件所属的智能体（沿用 reception 夹具做法）→ 拒「指派的智能体「…」所属插件在本工作空间已停用」', async () => {
    seedDisabledPluginAgent();
    const t = seedTask();
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { assigneeAgentId: 'inst-pg' },
      }),
    );
    expect(msg).toBe('指派的智能体「X」所属插件在本工作空间已停用');
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBeNull();
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
  });

  it('原样回传不变的指派对象（与现值相同）不触发可用性校验（存量已停用成员的任务可保存其它字段）', async () => {
    seedDisabledPluginAgent();
    const t = seedTask({
      status: 'assigned',
      assigneeAgentId: 'inst-pg',
      title: '原标题',
    });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { title: '改标题', assigneeAgentId: 'inst-pg' },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('改标题');
    expect(row.assigneeAgentId).toBe('inst-pg');
    expect(res.title).toBe('改标题');
    expect(res.assigneeAgentId).toBe('inst-pg');
  });

  it('空串指派键按 null 归一', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1' });
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: '' },
    });
    const row = getTask(t.id)!;
    expect(row.assigneeAgentId).toBeNull();
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
    expect(row.status).toBe('draft');

    // 空串 targetTeamId 同样归一为 null，并按替换语义清掉其它两列
    const t2 = seedTask({ targetTeamId: teamId });
    await agentUpdateTask({
      taskId: t2.id,
      workspaceId: 'ws1',
      patch: { targetTeamId: '' },
    });
    const row2 = getTask(t2.id)!;
    expect(row2.assigneeAgentId).toBeNull();
    expect(row2.targetTeamId).toBeNull();
    expect(row2.targetSessionId).toBeNull();
  });

  it('三个指派键都没传 → 指派列原样不动', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1' });
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { title: '只改标题' },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('只改标题');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
  });

  it('草稿指派团队 / 会话 → 对应列生效、其余清空', async () => {
    const t = seedTask();
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { targetTeamId: teamId },
    });
    expect(getTask(t.id)!.targetTeamId).toBe(teamId);
    expect(getTask(t.id)!.assigneeAgentId).toBeNull();

    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { targetSessionId: ws1SessionId },
    });
    const row = getTask(t.id)!;
    expect(row.targetSessionId).toBe(ws1SessionId);
    expect(row.targetTeamId).toBeNull();
    expect(row.assigneeAgentId).toBeNull();
  });

  it('指派对象类型非字符串非 null → 拒「指派对象必须是字符串或 null」，零写入', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1' });
    for (const value of [123, true, {}, ['inst1']] as unknown[]) {
      const msg = await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { assigneeAgentId: value, title: '不该落' },
        }),
      );
      expect(msg).toBe('指派对象必须是字符串或 null');
      const row = getTask(t.id)!;
      expect(row.assigneeAgentId).toBe('inst1');
      expect(row.title).toBe('原标题');
    }
  });
});

describe('agentUpdateTask：分组与关系', () => {
  it('改 groupId 为合法组 → 生效；null 清空；不存在 / 别的空间 / 已归档组 → 拒、零写入', async () => {
    const t = seedTask({ title: '原标题' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { groupId, title: '改了标题' },
    });
    expect(getTask(t.id)!.groupId).toBe(groupId);
    expect(getTask(t.id)!.title).toBe('改了标题');
    expect(res.groupId).toBe(groupId);

    // null 清空分组
    const cleared = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { groupId: null },
    });
    expect(getTask(t.id)!.groupId).toBeNull();
    expect(cleared.groupId).toBeNull();

    // 不存在
    const missing = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { groupId: 'G-999', title: '不该落' },
      }),
    );
    expect(missing).toBe('任务分组 G-999 不存在');

    // 别的工作空间的分组
    const otherGroup = createGroup({ workspaceId: 'ws2', name: '别的空间的组' });
    const crossWs = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { groupId: otherGroup.id, title: '不该落' },
      }),
    );
    expect(crossWs).toBe(`任务分组 ${otherGroup.id} 不属于当前工作空间，拒绝跨工作空间落组`);

    // 已归档的分组
    const archivedGroup = createGroup({ workspaceId: 'ws1', name: '旧组' });
    archiveGroup(archivedGroup.id);
    const archived = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { groupId: archivedGroup.id, title: '不该落' },
      }),
    );
    expect(archived).toBe(
      `任务分组 ${archivedGroup.id} 已归档，不可作为新建任务的目标分组`,
    );

    // 三种拒绝均零写入（分组仍为 null、标题仍为上一次合法值）
    const row = getTask(t.id)!;
    expect(row.groupId).toBeNull();
    expect(row.title).toBe('改了标题');
  });

  it('dependsOn 全量替换 → 生效；依赖不存在 → 拒「依赖任务 T-999 不存在」；非字符串数组 → 拒', async () => {
    const a = seedTask({ title: 'A' });
    const b = seedTask({ title: 'B' });
    const t = seedTask({ title: 'T' });

    await agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { dependsOn: [a.id] } });
    expect(listDependencyEdges()).toEqual([{ from: t.id, to: a.id }]);

    // 全量替换：[a] → [b]
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { dependsOn: [b.id] },
    });
    expect(listDependencyEdges()).toEqual([{ from: t.id, to: b.id }]);
    expect(res.id).toBe(t.id);

    // [] 全量替换为空（清空依赖）
    await agentUpdateTask({ taskId: t.id, workspaceId: 'ws1', patch: { dependsOn: [] } });
    expect(listDependencyEdges()).toEqual([]);

    // 依赖不存在 → 拒、零写入
    const missing = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { dependsOn: ['T-999'], title: '不该落' },
      }),
    );
    expect(missing).toBe('依赖任务 T-999 不存在');
    expect(getTask(t.id)!.title).toBe('T');
    expect(listDependencyEdges()).toEqual([]);

    // 非字符串数组 → 拒、零写入
    for (const value of ['x', [1], {}, null] as unknown[]) {
      const msg = await errorMessageOf(
        agentUpdateTask({
          taskId: t.id,
          workspaceId: 'ws1',
          patch: { dependsOn: value, title: '不该落' },
        }),
      );
      expect(msg).toBe('dependsOn 必须是字符串数组');
      expect(getTask(t.id)!.title).toBe('T');
    }
  });

  it('同笔补丁「改标题 + 加一条成环的依赖」→ 抛「存在依赖环：…」且标题也没被改（回滚）', async () => {
    const a = seedTask({ title: '原标题' });
    const b = seedTask({ title: 'B' });
    // 既有边 B → A；再给 A 加依赖 B 即两点环
    setTaskRelations({ taskId: b.id, dependsOn: [a.id] });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: a.id,
        workspaceId: 'ws1',
        patch: { title: '不该落', dependsOn: [b.id] },
      }),
    );
    expect(msg).toMatch(
      new RegExp(`^存在依赖环：(${a.id} → ${b.id} → ${a.id}|${b.id} → ${a.id} → ${b.id})$`),
    );
    expect(getTask(a.id)!.title).toBe('原标题');
    expect(listDependencyEdges()).toEqual([{ from: b.id, to: a.id }]);
  });

  it('同笔补丁「改标题 + 自依赖」→ 拒「任务不能依赖自身」且标题未改', async () => {
    const t = seedTask({ title: '原标题' });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { title: '不该落', dependsOn: [t.id] },
      }),
    );
    expect(msg).toBe('任务不能依赖自身');
    expect(getTask(t.id)!.title).toBe('原标题');
    expect(listDependencyEdges()).toEqual([]);
  });

  it('parentTaskId 设为存在任务 → 生效；null 清空；设为自身 / 不存在 → 拒、零写入', async () => {
    const parent = seedTask({ title: '父任务' });
    const t = seedTask({ title: '原标题' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { parentTaskId: parent.id, title: '新标题' },
    });
    expect(getTask(t.id)!.parentTaskId).toBe(parent.id);
    expect(getTask(t.id)!.title).toBe('新标题');
    expect(res.id).toBe(t.id);

    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { parentTaskId: null },
    });
    expect(getTask(t.id)!.parentTaskId).toBeNull();

    const self = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { title: '不该落', parentTaskId: t.id },
      }),
    );
    expect(self).toBe('父任务不能是任务自身');

    const missing = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { title: '不该落', parentTaskId: 'T-999' },
      }),
    );
    expect(missing).toBe('父任务 T-999 不存在');

    const row = getTask(t.id)!;
    expect(row.title).toBe('新标题');
    expect(row.parentTaskId).toBeNull();
  });

  it('同笔补丁「改标题 + 改分组 + 自依赖」→ 分组与标题一并回滚（整笔不落）', async () => {
    const t = seedTask({ title: '原标题' });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { title: '不该落', groupId, dependsOn: [t.id] },
      }),
    );
    expect(msg).toBe('任务不能依赖自身');
    const row = getTask(t.id)!;
    expect(row.title).toBe('原标题');
    expect(row.groupId).toBeNull();
    expect(listDependencyEdges()).toEqual([]);
  });

  it('关系与分组已写后 applyTaskUpdate 抛错（非法 recurrenceRule）→ 边表与分组一并回滚（整笔不落）', async () => {
    const a = seedTask({ title: 'A' });
    const t = seedTask({ title: '原标题' });
    const msg = await errorMessageOf(
      agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { dependsOn: [a.id], groupId, recurrenceRule: '0 25 * * *' },
      }),
    );
    expect(msg).toBe('循环规则无效：小时 25 超出 0–23');
    // 事务内 setTaskRelations 与 updateTask(groupId) 先写成功，applyTaskUpdate 的循环
    // 规则校验随后抛错——外层事务必须把已写的依赖边与分组一并回滚（去事务即失败）
    expect(listDependencyEdges()).toEqual([]);
    const row = getTask(t.id)!;
    expect(row.groupId).toBeNull();
    expect(row.recurrenceRule).toBeNull();
    expect(row.title).toBe('原标题');
  });

  it('groupId / parentTaskId 非 null 且非空字符串 → 拒、零写入', async () => {
    const t = seedTask({ title: '原标题' });
    for (const value of ['', '   ', 123, true, {}] as unknown[]) {
      expect(
        await errorMessageOf(
          agentUpdateTask({
            taskId: t.id,
            workspaceId: 'ws1',
            patch: { groupId: value, title: '不该落' },
          }),
        ),
      ).toBe('groupId 必须是 null 或非空字符串');
      expect(
        await errorMessageOf(
          agentUpdateTask({
            taskId: t.id,
            workspaceId: 'ws1',
            patch: { parentTaskId: value, title: '不该落' },
          }),
        ),
      ).toBe('parentTaskId 必须是 null 或非空字符串');
    }
    const row = getTask(t.id)!;
    expect(row.title).toBe('原标题');
    expect(row.groupId).toBeNull();
    expect(row.parentTaskId).toBeNull();
  });

  it('关系被触碰且提交成功 → 事务提交后通知调度器一次；仅改分组 → 不通知', async () => {
    const a = seedTask({ title: 'A' });
    const t = seedTask({ title: 'T' });
    notifyExecutorSpy.mockClear();

    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { dependsOn: [a.id] },
    });
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);

    notifyExecutorSpy.mockClear();
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { parentTaskId: a.id },
    });
    expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);

    notifyExecutorSpy.mockClear();
    await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { groupId },
    });
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('关系写入失败回滚（成环 / 自依赖，即使同笔带字段修改）→ 不通知调度器', async () => {
    const a = seedTask({ title: '原标题' });
    const b = seedTask({ title: 'B' });
    setTaskRelations({ taskId: b.id, dependsOn: [a.id] });
    notifyExecutorSpy.mockClear();

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: a.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', dependsOn: [b.id] },
        }),
      ),
    ).toMatch(/^存在依赖环：/);
    expect(notifyExecutorSpy).not.toHaveBeenCalled();

    expect(
      await errorMessageOf(
        agentUpdateTask({
          taskId: a.id,
          workspaceId: 'ws1',
          patch: { title: '不该落', dependsOn: [a.id] },
        }),
      ),
    ).toBe('任务不能依赖自身');
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });
});

describe('agentUpdateTask：入队', () => {
  // 第二个可指派成员 inst3（改派用；外层 beforeEach 已种 ws1 / def1 / inst1 / 分组）
  beforeEach(() => {
    const db = getDb();
    db.prepare(
      `INSERT INTO agent_definitions (id, slug, name, version, system_prompt, model_name)
       VALUES (?, ?, ?, '1', 'p', 'm')`,
    ).run('def3', 'def3', 'def3');
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run('inst3', 'ws1', 'def3', '@inst3:s');
  });

  it('草稿 + 指派键 → status=assigned、queued=true', async () => {
    const t = seedTask();
    notifyExecutorSpy.mockClear();
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: 'inst1' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('assigned');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(res.status).toBe('assigned');
    expect(res.queued).toBe(true);
    expect(res.note).toBeUndefined();
    // 入队经 executeMove → enqueueTask，调度器被叫到
    expect(notifyExecutorSpy).toHaveBeenCalled();
  });

  it('草稿 + 只改 title（无指派键、不带 queue）→ 仍有指派的草稿也不被放出去：status=draft、queued=false', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { title: '只改标题' },
    });
    const row = getTask(t.id)!;
    expect(row.title).toBe('只改标题');
    expect(row.status).toBe('draft');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(res.status).toBe('draft');
    expect(res.queued).toBe(false);
    expect(res.note).toBeUndefined();
  });

  it('草稿（已有指派）+ queue:true 只改 title → 入队（status=assigned）', async () => {
    const t = seedTask({ assigneeAgentId: 'inst1', title: '原标题' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      queue: true,
      patch: { title: '新标题' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('assigned');
    expect(row.title).toBe('新标题');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(res.status).toBe('assigned');
    expect(res.queued).toBe(true);
    expect(res.note).toBeUndefined();
  });

  it('草稿 + 指派键 + queue:false → 仍为 draft、queued=false', async () => {
    const t = seedTask();
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      queue: false,
      patch: { assigneeAgentId: 'inst1', title: '指派但不入队' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('draft');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(row.title).toBe('指派但不入队');
    expect(res.status).toBe('draft');
    expect(res.queued).toBe(false);
    expect(res.note).toBeUndefined();
  });

  it('草稿带 cron 规则（scheduledAt 为空）+ 指派 → 入队且 scheduledAt 对齐到下一个时间点（同 executeMove）', async () => {
    const MONDAY_EVENING = new Date(2026, 11, 7, 19, 30).getTime();
    const t = seedTask({ recurrenceRule: 'cron:0 8-18/2 * * 1-5', scheduledAt: null });
    vi.useFakeTimers();
    vi.setSystemTime(MONDAY_EVENING);
    try {
      const res = await agentUpdateTask({
        taskId: t.id,
        workspaceId: 'ws1',
        patch: { assigneeAgentId: 'inst1' },
      });
      const expected = new Date(2026, 11, 8, 8, 0).getTime();
      const row = getTask(t.id)!;
      expect(row.status).toBe('assigned');
      expect(row.scheduledAt).toBe(expected);
      expect(res.status).toBe('assigned');
      expect(res.scheduledAt).toBe(expected);
      expect(res.queued).toBe(true);
      // schedule 回显从对齐后的 scheduledAt 起算（不是从「现在」起算）
      expect(res.schedule).toEqual({
        summary: '周一到周五 08:00–18:00，每 2 小时运行',
        nextRuns: ['2026-12-08 08:00', '2026-12-08 10:00', '2026-12-08 12:00'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('草稿 + queue:true 但无指派对象 → 不入队、queued=false、note 说明缺指派对象', async () => {
    const t = seedTask({ title: '原标题' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      queue: true,
      patch: { title: '只改标题' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('draft');
    expect(row.title).toBe('只改标题');
    expect(row.assigneeAgentId).toBeNull();
    expect(row.targetTeamId).toBeNull();
    expect(row.targetSessionId).toBeNull();
    expect(res.status).toBe('draft');
    expect(res.queued).toBe(false);
    expect(res.note).toBe(
      '任务未设置指派对象，无法入队；请同时指定 assigneeAgentId / targetTeamId / targetSessionId',
    );
  });

  it('草稿带未完成依赖 + 指派 → 留在 draft、queued=false、note 含「依赖未完成」与依赖 id', async () => {
    const dep = seedTask({ title: '未完成的前置' }); // draft = 未完成
    const t = seedTask();
    setTaskRelations({ taskId: t.id, dependsOn: [dep.id] });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: 'inst1' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('draft');
    expect(row.assigneeAgentId).toBe('inst1');
    expect(res.status).toBe('draft');
    expect(res.queued).toBe(false);
    expect(res.note).toBe(
      `依赖未完成（${dep.id}），任务仍在草稿；依赖完成后需再次调用或到看板入队`,
    );
    expect(res.note).toContain('依赖未完成');
    expect(res.note).toContain(dep.id);
  });

  it('assigned 任务改派 → 仍为 assigned、queued=false（不重复入队）', async () => {
    const t = seedTask({ status: 'assigned', assigneeAgentId: 'inst1' });
    const res = await agentUpdateTask({
      taskId: t.id,
      workspaceId: 'ws1',
      patch: { assigneeAgentId: 'inst3' },
    });
    const row = getTask(t.id)!;
    expect(row.status).toBe('assigned');
    expect(row.assigneeAgentId).toBe('inst3');
    expect(res.status).toBe('assigned');
    expect(res.queued).toBe(false);
    expect(res.note).toBeUndefined();
  });

  it('返回体带 schedule 回显（规则非空时），不带时为 undefined', async () => {
    const without = seedTask();
    const resWithout = await agentUpdateTask({
      taskId: without.id,
      workspaceId: 'ws1',
      patch: { title: '无规则' },
    });
    expect(resWithout.recurrenceRule).toBeNull();
    expect(resWithout.schedule).toBeUndefined();

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
    try {
      const withRule = seedTask();
      const res = await agentUpdateTask({
        taskId: withRule.id,
        workspaceId: 'ws1',
        patch: { recurrenceRule: '0 9 * * *' },
      });
      expect(res.recurrenceRule).toBe('cron:0 9 * * *');
      expect(res.schedule).toEqual({
        summary: '每天 09:00',
        nextRuns: ['2026-12-08 09:00', '2026-12-09 09:00', '2026-12-10 09:00'],
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('agentCancelTask', () => {
  it('draft / assigned 取消 → status=cancelled，返回 { id, status: cancelled }', async () => {
    for (const status of ['draft', 'assigned'] as const) {
      const t = seedTask({ status });
      notifyExecutorSpy.mockClear();
      cancelTaskSpy.mockClear();
      const res = await agentCancelTask({ taskId: t.id, workspaceId: 'ws1' });
      expect(res).toEqual({ id: t.id, status: 'cancelled' });
      expect(getTask(t.id)!.status).toBe('cancelled');
      expect(cancelTaskSpy).toHaveBeenCalledWith(t.id);
      expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('in_progress（及同档 session_queued / waiting_human / paused）取消 → status=cancelled（走 cancelTask）', async () => {
    for (const status of ['in_progress', 'session_queued', 'waiting_human', 'paused'] as const) {
      const t = seedTask({ status });
      notifyExecutorSpy.mockClear();
      cancelTaskSpy.mockClear();
      const res = await agentCancelTask({ taskId: t.id, workspaceId: 'ws1', roomId: 'room-1' });
      expect(res).toEqual({ id: t.id, status: 'cancelled' });
      expect(getTask(t.id)!.status).toBe('cancelled');
      expect(cancelTaskSpy).toHaveBeenCalledTimes(1);
      expect(cancelTaskSpy).toHaveBeenCalledWith(t.id);
      expect(notifyExecutorSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('submitted 拒「待验收」；completed / failed / cancelled 拒「已结束」，零写入不通知调度器', async () => {
    const submitted = seedTask({ status: 'submitted' });
    const submittedMsg = await errorMessageOf(
      agentCancelTask({ taskId: submitted.id, workspaceId: 'ws1' }),
    );
    expect(submittedMsg).toBe('任务待验收，不能由 agent 取消——请用户在看板通过或打回');
    expect(getTask(submitted.id)!.status).toBe('submitted');

    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      const t = seedTask({ status });
      const msg = await errorMessageOf(agentCancelTask({ taskId: t.id, workspaceId: 'ws1' }));
      expect(msg).toBe(`任务已结束（${status}），不能取消`);
      expect(getTask(t.id)!.status).toBe(status);
    }
    expect(cancelTaskSpy).not.toHaveBeenCalled();
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('派发链簿记行 / 跨节点行 / pending 拒；别的空间拒；不存在拒，零写入', async () => {
    // 不存在
    expect(
      await errorMessageOf(agentCancelTask({ taskId: 'T-999', workspaceId: 'ws1' })),
    ).toBe('任务 T-999 不存在——先用 list_tasks 查真实 ID');

    // 别的工作空间（取消路径文案是「不能取消」，与 update_task 的「不能修改」区分）
    const otherWs = seedTask({ workspaceId: 'ws2' });
    expect(
      await errorMessageOf(agentCancelTask({ taskId: otherWs.id, workspaceId: 'ws1' })),
    ).toBe('该任务不属于当前工作空间，不能取消');
    expect(getTask(otherWs.id)!.status).toBe('draft');

    // 派发链簿记行
    const dispatch = seedTask({ origin: 'dispatch' });
    expect(
      await errorMessageOf(agentCancelTask({ taskId: dispatch.id, workspaceId: 'ws1' })),
    ).toBe('派发链由会话链管理，不可从任务接口编辑/移动/置顶');
    expect(getTask(dispatch.id)!.status).toBe('draft');

    // 跨节点 / 待派发（routing 非本机 / delegationId 非空 / delegationRole 非空 / status=pending）
    const copy = '跨节点任务不支持取消，请到看板处理';
    const routed = seedTask({ routing: { mode: 'group', groupId: 'wg1' } });
    expect(
      await errorMessageOf(agentCancelTask({ taskId: routed.id, workspaceId: 'ws1' })),
    ).toBe(copy);
    expect(getTask(routed.id)!.status).toBe('draft');

    const delegated = seedTask({ delegationId: 'del-1' });
    expect(
      await errorMessageOf(agentCancelTask({ taskId: delegated.id, workspaceId: 'ws1' })),
    ).toBe(copy);
    expect(getTask(delegated.id)!.status).toBe('draft');

    const role = seedTask();
    updateTask(role.id, { delegationRole: 'in' });
    expect(await errorMessageOf(agentCancelTask({ taskId: role.id, workspaceId: 'ws1' }))).toBe(
      copy,
    );
    expect(getTask(role.id)!.status).toBe('draft');

    const pending = seedTask({ status: 'pending' });
    expect(
      await errorMessageOf(agentCancelTask({ taskId: pending.id, workspaceId: 'ws1' })),
    ).toBe(copy);
    expect(getTask(pending.id)!.status).toBe('pending');

    expect(cancelTaskSpy).not.toHaveBeenCalled();
    expect(notifyExecutorSpy).not.toHaveBeenCalled();
  });

  it('已归档任务不设归档闸（与界面 task:cancel 一致）→ 仍可取消', async () => {
    const t = seedTask({ archivedAt: Date.now() });
    const res = await agentCancelTask({ taskId: t.id, workspaceId: 'ws1' });
    expect(res).toEqual({ id: t.id, status: 'cancelled' });
    expect(getTask(t.id)!.status).toBe('cancelled');
  });
});
