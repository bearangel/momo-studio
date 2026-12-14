// electron/tests/task/task-search.test.ts
//
// Task 6 回归锁（统一搜索 spec 2026-12-13 §4.3）：
//   1. searchTasks 直查 SQLite 轻量列（SQL 只取 6 列并按 createdAt DESC 排好序、不调
//      deriveBlockedBy、无 500 行截断）：1,500 条真实 SQLite 任务下，跳字搜第 1,200 条老任务
//      精准命中首位且单次耗时 < 50ms；
//   2. 多词无序（开发 订单）、跨字段（T-0012 审批）、全半角归一、描述多词连续子串命中、
//      长描述抗跳字误报、短编号跳字（T-12 / 12）；
//   3. 字段权重（id 3.0 > title 2.0 > description 1.0）与平手按 createdAt DESC 排序；
//   4. 过滤守卫（statuses / origins / archived 三态 / workspaceId 隔离）；
//   5. 空/纯空白查询按 createdAt DESC 截取 limit（缺省 50、钳制 [1, 200]）与真实 totalMatched；
//   6. task:search IPC 通道校验（workspaceId 非空、枚举字段异形人话拒绝、limit 钳制）
//      与三端契约锁（preload ↔ main handler ↔ renderer types.d.ts）。
//
// mock 边界（momo-test-rules #5）：只 mock electron ipcMain.handle 注册捕获；
// SQLite 与迁移全程真实运行（AP_USER_DATA_DIR 隔离临时库），零 DB mock。
// 「某事不发生」的锁（不派生 blocked）都带对照——先证明 spy 截得到真实调用，再断言未调用。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

interface IpcHandler {
  (event: unknown, ...args: unknown[]): Promise<unknown> | unknown;
}

/** 用 hoisted 状态捕获 ipcMain.handle 注册的 handler 集合 */
const handlers = vi.hoisted(() => new Map<string, IpcHandler>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: IpcHandler): void => {
      handlers.set(channel, fn);
    },
  },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import * as dependenciesRepo from '../../src/main/storage/tasks/dependencies-repo';
import {
  listTasks,
  searchTasks,
  TASK_SEARCH_DEFAULT_LIMIT,
  TASK_SEARCH_MAX_LIMIT,
  type TaskOrigin,
  type TaskSearchHit as TaskSearchHitMain,
  type TaskSearchOpts as TaskSearchOptsMain,
  type TaskSearchResponse as TaskSearchResponseMain,
  type TaskStatus,
} from '../../src/main/storage/tasks/repo';
import { createGroup } from '../../src/main/storage/task-groups/repo';
import { registerTaskHandlers } from '../../src/main/task/ipc.handlers';
import type {
  TaskSearchHit as TaskSearchHitRenderer,
  TaskSearchOpts as TaskSearchOptsRenderer,
  TaskSearchResponse as TaskSearchResponseRenderer,
} from '../../../renderer/src/ipc/types';

/**
 * task:search 载荷形状的编译期锁（human-ipc.test.ts 同款）：主进程 repo 的三个类型与
 * renderer 的镜像契约必须在类型系统里完全相等——任一侧增删字段 / 改可选性而另一侧没跟，
 * `tsc -p tsconfig.test.json`（pnpm typecheck）即红。注意：类型锁在 typecheck 阶段生效，
 * vitest 不做类型检查。
 */
type Equal<A, B> = (<T>() => T extends A ? B : never) extends (<T>() => T extends B ? A : never)
  ? true
  : false;
const _optsShapeLock: Equal<TaskSearchOptsMain, TaskSearchOptsRenderer> = true;
const _hitShapeLock: Equal<TaskSearchHitMain, TaskSearchHitRenderer> = true;
const _responseShapeLock: Equal<TaskSearchResponseMain, TaskSearchResponseRenderer> = true;

interface SeedTaskRow {
  id: string;
  workspaceId?: string;
  title: string;
  description?: string;
  status?: TaskStatus;
  createdAt: number;
  groupId?: string | null;
  archivedAt?: number | null;
  origin?: TaskOrigin;
}

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-task-search-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

/** 单事务批量写入真实 tasks 表行（千级测试数据 + 精确控制 createdAt；不走 insertTask 的逐行事件派发） */
function seedTasks(rows: readonly SeedTaskRow[]): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO tasks (
      id, workspace_id, title, description, status,
      creator_user_id, created_at, updated_at, group_id, archived_at, origin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction((items: readonly SeedTaskRow[]) => {
    for (const r of items) {
      stmt.run(
        r.id,
        r.workspaceId ?? 'ws1',
        r.title,
        r.description ?? '',
        r.status ?? 'draft',
        'owner',
        r.createdAt,
        r.createdAt,
        r.groupId ?? null,
        r.archivedAt ?? null,
        r.origin ?? 'user',
      );
    }
  })(rows);
}

/**
 * 造 1,500 条真实任务：i 越小越新（T-001 最新）；第 1,200 条是带跳字标题的目标老任务。
 * 其余标题 / 描述互不相同但都不含「订单」「开发」的任何字，保证目标查询只命中一行。
 */
function seedLargeWorkspace(): { baseTime: number; groupId: string } {
  const baseTime = 1_700_000_000_000;
  // tasks.group_id 对 task_groups 有外键：目标任务的分组必须真实存在
  const group = createGroup({ workspaceId: 'ws1', name: '订单组' });
  const batch: SeedTaskRow[] = [];
  for (let i = 1; i <= 1500; i++) {
    const id = i < 1000 ? `T-${String(i).padStart(3, '0')}` : `T-${i}`;
    const isTarget = i === 1200;
    batch.push({
      id,
      title: isTarget ? '采购订单列表页开发' : `常规巡检项 ${i} 号维护`,
      description: isTarget
        ? '实现 ERP 采购子系统分页筛选与导出'
        : `第 ${i} 条日常运维与数据备份检查记录`,
      status: i % 3 === 0 ? 'assigned' : i % 2 === 0 ? 'pending' : 'draft',
      createdAt: baseTime - i * 1000,
      groupId: isTarget ? group.id : null,
    });
  }
  seedTasks(batch);
  return { baseTime, groupId: group.id };
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  const insertWs = getDb().prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
  );
  insertWs.run('ws1', 'Workspace 1', '/tmp/ws1', 'owner');
  insertWs.run('ws2', 'Workspace 2', '/tmp/ws2', 'owner');
  handlers.clear();
  registerTaskHandlers();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('searchTasks — 1,500 条真实 SQLite：超越 500 行窗口与性能', () => {
  it('跳字搜第 1,200 条老任务：精准命中且排第 1 位，单次耗时 < 50ms，不派生 blocked', () => {
    const { baseTime, groupId } = seedLargeWorkspace();

    // 对照 ①：目标确实落在旧 task:list「最新 500 条」窗口之外
    const recent500 = listTasks({ workspaceId: 'ws1', orderBy: 'created_at_desc', limit: 500 });
    expect(recent500).toHaveLength(500);
    expect(recent500.some((t) => t.id === 'T-1200')).toBe(false);

    // 对照 ②：spy 截得到 deriveBlockedBy 的真实调用（listTasks 会派生 blocked）——
    // 否则下面的 not.toHaveBeenCalled 是假绿
    const deriveSpy = vi.spyOn(dependenciesRepo, 'deriveBlockedBy');
    listTasks({ workspaceId: 'ws1', limit: 1 });
    expect(deriveSpy).toHaveBeenCalled();
    deriveSpy.mockClear();

    // 计时口径：取 7 次单次调用（首次含语句编译）的最小值——排除全量并行时的调度抖动
    // （计时用例负载偶红的先例见 AGENTS.md），最小值仍能抓住「每次调用都慢」的算法性回归
    const samples: number[] = [];
    let res: ReturnType<typeof searchTasks> | undefined;
    for (let i = 0; i < 7; i++) {
      const start = performance.now();
      res = searchTasks({ workspaceId: 'ws1', query: '订单开发' });
      samples.push(performance.now() - start);
    }

    expect(deriveSpy).not.toHaveBeenCalled();
    expect(res!.totalMatched).toBe(1);
    expect(res!.items).toHaveLength(1);
    expect(res!.items[0]).toEqual({
      id: 'T-1200',
      title: '采购订单列表页开发',
      status: 'assigned',
      createdAt: baseTime - 1200 * 1000,
      groupId,
    });
    // 轻量返回体：只有菜单用得到的 5 个字段（无 description / blocked / blockedBy 等重字段）
    expect(Object.keys(res!.items[0]!).sort()).toEqual([
      'createdAt',
      'groupId',
      'id',
      'status',
      'title',
    ]);
    expect(Math.min(...samples)).toBeLessThan(50);
  });

  it('最老的第 1,500 条任务搜得到（无 500 行截断）；全命中查询 totalMatched 为真实总数', () => {
    seedLargeWorkspace();

    const oldest = searchTasks({ workspaceId: 'ws1', query: '1500' });
    expect(oldest.totalMatched).toBe(1);
    expect(oldest.items.map((x) => x.id)).toEqual(['T-1500']);

    // 「巡检」命中除目标任务外的全部 1,499 条（T-1200 的标题不含「巡检」）：
    // items 按 limit 截取，totalMatched 仍是真实总数——与 SQL 直接计数这一独立预言对齐
    const routineCount = 1499;
    const sqlCount = (
      getDb()
        .prepare(`SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ? AND title LIKE '%巡检%'`)
        .get('ws1') as { n: number }
    ).n;
    expect(sqlCount).toBe(routineCount);

    const all = searchTasks({ workspaceId: 'ws1', query: '巡检' });
    expect(all.totalMatched).toBe(routineCount);
    expect(all.totalMatched).toBe(sqlCount);
    expect(all.items).toHaveLength(TASK_SEARCH_DEFAULT_LIMIT);
    expect(new Set(all.items.map((x) => x.id)).size).toBe(TASK_SEARCH_DEFAULT_LIMIT);
    for (const item of all.items) expect(item.title).toContain('巡检');

    const capped = searchTasks({ workspaceId: 'ws1', query: '巡检', limit: 5000 });
    expect(capped.totalMatched).toBe(routineCount);
    expect(capped.items).toHaveLength(TASK_SEARCH_MAX_LIMIT);
  });

  it('发出的 SQL 只取 6 个轻量列并按 createdAt DESC 排好序：无 SELECT *、无依赖表 JOIN、无固定 LIMIT', () => {
    seedLargeWorkspace();
    const prepareSpy = vi.spyOn(getDb(), 'prepare');

    searchTasks({
      workspaceId: 'ws1',
      query: '巡检',
      statuses: ['draft', 'pending'],
      origins: ['user'],
    });

    // 对照：spy 确实截到了这次检索发出的语句（恰好一条）
    const sqls = prepareSpy.mock.calls.map((call) => String(call[0]));
    expect(sqls).toHaveLength(1);
    const sql = sqls[0]!.replace(/\s+/g, ' ');
    expect(sql).toMatch(
      /^SELECT id, title, description, status, created_at, group_id FROM tasks WHERE workspace_id = \? /,
    );
    expect(sql).toContain('ORDER BY created_at DESC');
    expect(sql).not.toContain('*');
    expect(sql).not.toMatch(/\bJOIN\b/i);
    expect(sql).not.toMatch(/\bLIMIT\b/i);
    // 过滤值全部走占位符参数（不拼进 SQL 文本）
    expect(sql).not.toContain('draft');
    expect(prepareSpy.mock.results[0]!.value).toBeDefined();
  });

  it('工作空间下没有任务 / workspaceId 不存在 → 空结果不抛错', () => {
    seedTasks([{ id: 'T-001', title: '唯一任务', createdAt: 1000 }]);
    expect(searchTasks({ workspaceId: 'ws1', query: '不存在的关键词' })).toEqual({
      items: [],
      totalMatched: 0,
    });
    expect(searchTasks({ workspaceId: 'ws2', query: '唯一' })).toEqual({ items: [], totalMatched: 0 });
    expect(searchTasks({ workspaceId: 'ws-nope', query: '' })).toEqual({ items: [], totalMatched: 0 });
  });
});

describe('searchTasks — 多词无序、跨字段、描述子串与防跳字噪音', () => {
  beforeEach(() => {
    seedTasks([
      {
        id: 'T-0012',
        title: '供应商入驻审批流程优化',
        description: '接入风控校验规则',
        createdAt: 1000,
      },
      {
        id: 'T-0013',
        title: '采购订单列表页开发',
        description: '前端表单联动与分页',
        createdAt: 2000,
      },
      {
        id: 'T-0014',
        title: '其他无关任务',
        description: '仅包含审批但不含目标编号',
        createdAt: 3000,
      },
    ]);
  });

  it('多词无序（开发 订单 与 订单 开发 等价）', () => {
    const a = searchTasks({ workspaceId: 'ws1', query: '开发 订单' });
    const b = searchTasks({ workspaceId: 'ws1', query: '订单 开发' });
    expect(a.items.map((x) => x.id)).toEqual(['T-0013']);
    expect(b.items.map((x) => x.id)).toEqual(['T-0013']);
    expect(a.totalMatched).toBe(1);
  });

  it('跨字段：编号命中 id、关键词命中标题（T-0012 审批）', () => {
    const crossField = searchTasks({ workspaceId: 'ws1', query: 'T-0012 审批' });
    expect(crossField.items.map((x) => x.id)).toEqual(['T-0012']);
    expect(crossField.totalMatched).toBe(1);
  });

  it('短编号跳字（T-12 / 12）靠 id 字段的跳字模糊命中；全角字符与全角空格归一', () => {
    // 仅 id 能命中（三个标题 / 描述都不含数字）——id 字段若退化成连续子串则 0 命中
    expect(searchTasks({ workspaceId: 'ws1', query: 'T-12' }).items.map((x) => x.id)).toEqual([
      'T-0012',
    ]);
    expect(searchTasks({ workspaceId: 'ws1', query: '12' }).items.map((x) => x.id)).toEqual([
      'T-0012',
    ]);
    expect(searchTasks({ workspaceId: 'ws1', query: 'T-0012' }).items.map((x) => x.id)).toEqual([
      'T-0012',
    ]);

    const fullWidth = searchTasks({ workspaceId: 'ws1', query: 'Ｔ－１２　审批' });
    expect(fullWidth.items.map((x) => x.id)).toEqual(['T-0012']);
  });

  it('description 支持多词连续子串命中，但长描述不因跳字误报', () => {
    seedTasks([
      {
        id: 'T-0101',
        title: '常规工单',
        description: '需要对接 ERP 接口并完成库存盘点自动化校验',
        createdAt: 1000,
      },
      {
        id: 'T-0102',
        title: '季度例会纪要',
        description:
          '第一段回顾采购业务背景与合规要求，中间省略数百字详细讨论，最后一段汇总服务器部署方案',
        createdAt: 2000,
      },
      {
        id: 'T-0103',
        title: '采购部署方案',
        description: '简短说明',
        createdAt: 3000,
      },
    ]);

    // 描述中多词无序、各词连续子串 → 命中（标题 / id 都不含这两个词，只能靠描述）
    const descMultiWord = searchTasks({ workspaceId: 'ws1', query: '盘点 接口' });
    expect(descMultiWord.items.map((x) => x.id)).toEqual(['T-0101']);
    expect(descMultiWord.totalMatched).toBe(1);

    // 跳字词「采购方案」：只命中标题（跳字模糊）；长描述里的「采购…方案」不连续，绝不误报
    const noSkipInDesc = searchTasks({ workspaceId: 'ws1', query: '采购方案' });
    expect(noSkipInDesc.items.map((x) => x.id)).toEqual(['T-0103']);
    expect(noSkipInDesc.totalMatched).toBe(1);
  });

  it('任一词元在所有字段都未命中 → 整条淘汰（词间 AND）', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '审批 不存在的词' });
    expect(res).toEqual({ items: [], totalMatched: 0 });
  });
});

describe('searchTasks — 权重排序与平手 createdAt DESC', () => {
  it('精确命中：id（3.0）> 标题（2.0）> 描述（1.0），不受创建时间倒序干扰', () => {
    seedTasks([
      { id: 'T-0088', title: '完全不相关的任务标题', description: '无关描述', createdAt: 1000 },
      { id: 'T-0200', title: 'T-0088', description: '无关描述', createdAt: 2000 },
      { id: 'T-0300', title: '普通任务', description: 'T-0088', createdAt: 3000 },
    ]);

    const res = searchTasks({ workspaceId: 'ws1', query: 'T-0088' });
    expect(res.totalMatched).toBe(3);
    expect(res.items.map((x) => x.id)).toEqual(['T-0088', 'T-0200', 'T-0300']);
  });

  it('同档连续子串：仍是 id > 标题 > 描述（每行只有一个字段能命中）', () => {
    seedTasks([
      { id: 'T-0088', title: '甲', description: '', createdAt: 1000 },
      { id: 'T-0100', title: '报告88汇总', description: '', createdAt: 2000 },
      { id: 'T-0200', title: '普通任务', description: '编号88记录', createdAt: 3000 },
    ]);

    const res = searchTasks({ workspaceId: 'ws1', query: '88' });
    expect(res.totalMatched).toBe(3);
    expect(res.items.map((x) => x.id)).toEqual(['T-0088', 'T-0100', 'T-0200']);
  });

  it('得分相同时严格按 createdAt DESC（与入库先后、rowid 无关）', () => {
    // 入库顺序（rowid 升序）= T-001（最旧）→ T-002（最新）→ T-003（居中）：期望序
    // T-002 → T-003 → T-001 既不是 rowid 升序（漏排序时 SQLite 的自然序）也不是其逆序
    seedTasks([
      { id: 'T-001', title: '季度财务复盘', createdAt: 1000 },
      { id: 'T-002', title: '季度财务复盘', createdAt: 9000 },
      { id: 'T-003', title: '季度财务复盘', createdAt: 5000 },
    ]);

    const keyword = searchTasks({ workspaceId: 'ws1', query: '季度财务复盘' });
    expect(keyword.totalMatched).toBe(3);
    expect(keyword.items.map((x) => x.id)).toEqual(['T-002', 'T-003', 'T-001']);

    // limit 截断也按同一序：只留最新的两条
    const limited = searchTasks({ workspaceId: 'ws1', query: '季度财务复盘', limit: 2 });
    expect(limited.items.map((x) => x.id)).toEqual(['T-002', 'T-003']);
    expect(limited.totalMatched).toBe(3);
  });

  it('createdAt 也相同（同一毫秒创建）：后入库的排前（入库先后倒序），空查询 / 全排 / 有界堆三条路径同序', () => {
    // 6 行同刻同标题：limit 50 走引擎的全排路径，limit 1（6 > 1×4）走有界堆路径
    seedTasks(
      Array.from({ length: 6 }, (_, idx) => ({
        id: `T-00${idx + 1}`,
        title: '同时创建任务',
        description: `第 ${idx + 1} 条入库`,
        createdAt: 7000,
      })),
    );
    const descByInsert = ['T-006', 'T-005', 'T-004', 'T-003', 'T-002', 'T-001'];

    const keyword = searchTasks({ workspaceId: 'ws1', query: '同时创建任务' });
    expect(keyword.items.map((x) => x.id)).toEqual(descByInsert);

    const empty = searchTasks({ workspaceId: 'ws1', query: '' });
    expect(empty.items.map((x) => x.id)).toEqual(descByInsert);

    const heapTop1 = searchTasks({ workspaceId: 'ws1', query: '同时创建任务', limit: 1 });
    expect(heapTop1.items.map((x) => x.id)).toEqual(['T-006']);
    expect(heapTop1.totalMatched).toBe(6);

    // limit 3（6 行未超过 3×4）仍走全排路径再截取——与堆路径同序
    const top3 = searchTasks({ workspaceId: 'ws1', query: '同时创建任务', limit: 3 });
    expect(top3.items.map((x) => x.id)).toEqual(['T-006', 'T-005', 'T-004']);
    expect(top3.totalMatched).toBe(6);
  });
});

describe('searchTasks — 过滤守卫（statuses / origins / archived / workspace 隔离）', () => {
  // 八行标题都以「目标」开头；活跃的三行（T-001/002/003）标题同为 6 字——得分相同，
  // 结果序即平手规则 createdAt DESC（T-003 → T-001）。已归档的 T-007 与他仓的 T-008
  // 不参与排序比较
  beforeEach(() => {
    seedTasks([
      { id: 'T-001', title: '目标草稿任务', status: 'draft', origin: 'user', createdAt: 1000 },
      { id: 'T-002', title: '目标待排任务', status: 'pending', origin: 'peer_draft', createdAt: 2000 },
      { id: 'T-003', title: '目标指派任务', status: 'assigned', origin: 'user', createdAt: 3000 },
      { id: 'T-004', title: '目标进行中任务', status: 'in_progress', origin: 'user', createdAt: 4000 },
      { id: 'T-005', title: '目标已完成任务', status: 'completed', origin: 'user', createdAt: 5000 },
      { id: 'T-006', title: '目标派发链任务', status: 'assigned', origin: 'dispatch', createdAt: 6000 },
      {
        id: 'T-007',
        title: '目标已归档任务',
        status: 'draft',
        origin: 'user',
        createdAt: 7000,
        archivedAt: 7500,
      },
      {
        id: 'T-008',
        workspaceId: 'ws2',
        title: '目标他仓任务',
        status: 'draft',
        origin: 'user',
        createdAt: 8000,
      },
    ]);
  });

  it('`#` 引用菜单口径：statuses + origins + archived=exclude 时绝不返回进行中 / 已完成 / 派发链 / 已归档 / 他仓任务', () => {
    const res = searchTasks({
      workspaceId: 'ws1',
      query: '目标',
      statuses: ['draft', 'pending', 'assigned'],
      origins: ['user', 'peer_draft'],
      archived: 'exclude',
    });

    // 精确列表 = 排除的完整断言：T-004（进行中）/ T-005（已完成）/ T-006（派发链）/
    // T-007（已归档）/ T-008（他仓）一个都不在
    expect(res.totalMatched).toBe(3);
    expect(res.items.map((x) => x.id)).toEqual(['T-003', 'T-002', 'T-001']);
  });

  it('只传 statuses 不传 origins：状态过滤照常生效', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '目标', statuses: ['in_progress'] });
    expect(res.items.map((x) => x.id)).toEqual(['T-004']);
  });

  it('只传 origins 不传 statuses：来源过滤照常生效（含只看派发链）', () => {
    const dispatchOnly = searchTasks({ workspaceId: 'ws1', query: '目标', origins: ['dispatch'] });
    expect(dispatchOnly.items.map((x) => x.id)).toEqual(['T-006']);

    const noDispatch = searchTasks({ workspaceId: 'ws1', query: '目标', origins: ['user', 'peer_draft'] });
    expect(noDispatch.items.map((x) => x.id)).not.toContain('T-006');
    // 活跃的 user / peer_draft 行共 5 条（T-001 … T-005；第 6 条活跃行是派发链 T-006）
    expect(noDispatch.totalMatched).toBe(5);
    expect(noDispatch.items.map((x) => x.id).sort()).toEqual(['T-001', 'T-002', 'T-003', 'T-004', 'T-005']);
  });

  it('origins 缺省 = 不过滤来源：派发链会随结果带出（排除派发链是调用方的责任）', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '目标' });
    expect(res.totalMatched).toBe(6);
    expect(res.items.map((x) => x.id)).toContain('T-006');
  });

  it('archived 三态：缺省排除归档、only 仅回归档、all 全量返回', () => {
    const def = searchTasks({ workspaceId: 'ws1', query: '目标' });
    expect(def.items.some((x) => x.id === 'T-007')).toBe(false);
    expect(def.totalMatched).toBe(6);

    const onlyArchived = searchTasks({ workspaceId: 'ws1', query: '目标', archived: 'only' });
    expect(onlyArchived.items.map((x) => x.id)).toEqual(['T-007']);
    expect(onlyArchived.totalMatched).toBe(1);

    const all = searchTasks({ workspaceId: 'ws1', query: '目标', archived: 'all' });
    expect(all.totalMatched).toBe(7);
    expect(all.items.map((x) => x.id)).toContain('T-007');
    // 他仓任务在任何归档模式下都不出现
    for (const archived of ['exclude', 'only', 'all'] as const) {
      const res = searchTasks({ workspaceId: 'ws1', query: '目标', archived });
      expect(res.items.some((x) => x.id === 'T-008')).toBe(false);
    }
  });

  it('空查询同样受过滤守卫约束（打开菜单即查也不会带出派发链 / 归档 / 他仓）', () => {
    const res = searchTasks({
      workspaceId: 'ws1',
      query: '',
      statuses: ['draft', 'pending', 'assigned'],
      origins: ['user', 'peer_draft'],
    });
    expect(res.items.map((x) => x.id)).toEqual(['T-003', 'T-002', 'T-001']);
    expect(res.totalMatched).toBe(3);
  });

  it('statuses / origins 传空数组 = 不过滤（不构造非法 SQL）', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '目标', statuses: [], origins: [] });
    expect(res.totalMatched).toBe(6);
  });
});

describe('searchTasks — 空查询与 limit 钳制 [1, 200]（缺省 50）', () => {
  /**
   * 夹具 250 条，按编号升序入库；时间交错——偶数号任务比所有奇数号新，同为偶（奇）数时
   * 编号大的更新。于是 createdAt DESC 序（250, 248, …, 2, 249, …, 1）既不等于入库序
   * （rowid 升序，漏写 ORDER BY 时 SQLite 的自然扫描序）也不等于其逆序。
   */
  const rows: SeedTaskRow[] = Array.from({ length: 250 }, (_, idx) => {
    const n = idx + 1;
    return {
      id: `T-${String(n).padStart(3, '0')}`,
      title: `任务 ${n}`,
      createdAt: 100_000 + (n % 2 === 0 ? 1000 + n : n) * 10,
    };
  });
  /** 期望序的独立预言：测试内用普通 JS 排序得出，不经 SQL ORDER BY 与打分引擎 */
  const expectedDescIds = rows.slice().sort((a, b) => b.createdAt - a.createdAt).map((r) => r.id);

  beforeEach(() => {
    seedTasks(rows);
  });

  it('空查询按 createdAt DESC 截取（缺省 50 条），totalMatched 为真实总数 250', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '' });
    expect(res.totalMatched).toBe(250);
    expect(res.items).toHaveLength(TASK_SEARCH_DEFAULT_LIMIT);
    expect(res.items.map((x) => x.id)).toEqual(expectedDescIds.slice(0, TASK_SEARCH_DEFAULT_LIMIT));
    expect(res.items[0]!.id).toBe('T-250');
    expect(res.items[1]!.id).toBe('T-248');
    expect(res.items.map((x) => x.createdAt)).toEqual(
      res.items.map((x) => x.createdAt).sort((a, b) => b - a),
    );
  });

  it('纯空白（含全角空格 / 制表）视为空查询，并按 limit 截断与钳制 [1, 200]', () => {
    const wsOnly = searchTasks({ workspaceId: 'ws1', query: '   　\t ', limit: 12 });
    expect(wsOnly.totalMatched).toBe(250);
    expect(wsOnly.items).toHaveLength(12);
    expect(wsOnly.items.map((x) => x.id)).toEqual(expectedDescIds.slice(0, 12));

    const overMax = searchTasks({ workspaceId: 'ws1', query: '', limit: 999 });
    expect(overMax.totalMatched).toBe(250);
    expect(overMax.items).toHaveLength(TASK_SEARCH_MAX_LIMIT);
    expect(overMax.items.map((x) => x.id)).toEqual(expectedDescIds.slice(0, TASK_SEARCH_MAX_LIMIT));

    const atMax = searchTasks({ workspaceId: 'ws1', query: '', limit: 200 });
    expect(atMax.items).toHaveLength(200);

    // 非正数钳到下界 1（不是「不截断」也不是「0 条」）
    const zero = searchTasks({ workspaceId: 'ws1', query: '', limit: 0 });
    expect(zero.items).toHaveLength(1);
    expect(zero.items.map((x) => x.id)).toEqual(expectedDescIds.slice(0, 1));
    const negative = searchTasks({ workspaceId: 'ws1', query: '', limit: -25 });
    expect(negative.items).toHaveLength(1);
    expect(negative.totalMatched).toBe(250);

    // 有限小数取 floor 后钳制
    const decimal = searchTasks({ workspaceId: 'ws1', query: '', limit: 3.9 });
    expect(decimal.items).toHaveLength(3);
    const tiny = searchTasks({ workspaceId: 'ws1', query: '', limit: 0.5 });
    expect(tiny.items).toHaveLength(1);

    // 非数字 / NaN / Infinity 回落缺省 50
    for (const badLimit of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = searchTasks({ workspaceId: 'ws1', query: '', limit: badLimit });
      expect(res.items).toHaveLength(TASK_SEARCH_DEFAULT_LIMIT);
      expect(res.totalMatched).toBe(250);
    }
  });

  it('limit 同样作用于关键词查询的 items，但不影响 totalMatched', () => {
    const res = searchTasks({ workspaceId: 'ws1', query: '任务', limit: 7 });
    expect(res.items).toHaveLength(7);
    expect(res.totalMatched).toBe(250);
  });
});

describe('task:search IPC 通道校验', () => {
  it('注册 task:search 通道：正常查询返回 TaskSearchResponse，limit 在边界钳制', async () => {
    seedTasks(
      Array.from({ length: 220 }, (_, i) => ({
        id: `T-${String(i + 1).padStart(3, '0')}`,
        title: `联调任务 ${i + 1}`,
        createdAt: 1000 + i,
      })),
    );

    const handler = handlers.get('task:search');
    expect(handler).toBeDefined();

    const capped = (await handler!(null, {
      workspaceId: 'ws1',
      query: '联调',
      limit: 500,
    })) as TaskSearchResponseMain;
    expect(capped.totalMatched).toBe(220);
    expect(capped.items).toHaveLength(TASK_SEARCH_MAX_LIMIT);

    const minClamped = (await handler!(null, {
      workspaceId: 'ws1',
      query: '联调',
      limit: 0,
    })) as TaskSearchResponseMain;
    expect(minClamped.items).toHaveLength(1);

    const invalidLimitFallback = (await handler!(null, {
      workspaceId: 'ws1',
      query: '联调',
      limit: 'not-a-number',
    })) as TaskSearchResponseMain;
    expect(invalidLimitFallback.items).toHaveLength(TASK_SEARCH_DEFAULT_LIMIT);

    // 入参对象不被改写（验证产出规范形态的新对象）
    const input = { workspaceId: 'ws1', query: '联调', limit: 3 };
    await handler!(null, input);
    expect(input).toEqual({ workspaceId: 'ws1', query: '联调', limit: 3 });
  });

  it('IPC 结果与直接调用 searchTasks 一致（通道只做验证 + 转调）', async () => {
    seedTasks([
      { id: 'T-001', title: '采购订单列表页开发', createdAt: 1000 },
      { id: 'T-002', title: '无关任务', createdAt: 2000 },
    ]);
    const handler = handlers.get('task:search')!;
    const viaIpc = (await handler!(null, {
      workspaceId: 'ws1',
      query: '订单开发',
      statuses: ['draft'],
      origins: ['user'],
      archived: 'exclude',
      limit: 10,
    })) as TaskSearchResponseMain;
    expect(viaIpc).toEqual(
      searchTasks({
        workspaceId: 'ws1',
        query: '订单开发',
        statuses: ['draft'],
        origins: ['user'],
        archived: 'exclude',
        limit: 10,
      }),
    );
    expect(viaIpc.items.map((x) => x.id)).toEqual(['T-001']);
  });

  it('缺失 / 空串 / 纯空白 / 非字符串 workspaceId，以及非对象入参 → 中文报错拒绝', async () => {
    const handler = handlers.get('task:search')!;
    const cases: unknown[] = [
      null,
      undefined,
      'ws1',
      42,
      [],
      { query: 'abc' },
      { workspaceId: '', query: 'abc' },
      { workspaceId: '   ', query: 'abc' },
      { workspaceId: '\t\n', query: '' },
      { workspaceId: 123, query: 'abc' },
      { workspaceId: null, query: 'abc' },
    ];
    for (const input of cases) {
      await expect(handler(null, input), `入参 ${JSON.stringify(input)}`).rejects.toThrow(
        /[\u4e00-\u9fa5]/,
      );
    }
    await expect(handler(null, null)).rejects.toThrow('入参对象');
    await expect(handler(null, { query: 'abc' })).rejects.toThrow('workspaceId');
    await expect(handler(null, { workspaceId: '   ', query: 'abc' })).rejects.toThrow(
      /workspaceId（非空字符串）/,
    );
  });

  it('校验失败的报错不回显调用方传入的原值（错误会经 IPC 回到渲染层 / 日志）', async () => {
    const handler = handlers.get('task:search')!;
    const err = await Promise.resolve(
      handler(null, {
        workspaceId: 'ws1',
        query: 'SECRET-QUERY-VALUE',
        archived: 'SECRET-ARCHIVED-VALUE',
      }),
    ).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    expect(err).toContain('archived');
    expect(err).not.toContain('SECRET-');
  });

  it('statuses / origins 非数组或含非法值、archived 非三态、query 非字符串 → 中文报错拒绝（不静默放宽）', async () => {
    seedTasks([
      { id: 'T-001', title: '活跃任务', status: 'draft', createdAt: 1000 },
      { id: 'T-002', title: '归档任务', status: 'draft', createdAt: 2000, archivedAt: 2500 },
    ]);
    const handler = handlers.get('task:search')!;

    const badInputs: unknown[] = [
      { workspaceId: 'ws1', query: '任务', statuses: 'draft' },
      { workspaceId: 'ws1', query: '任务', statuses: ['draft', 'bogus'] },
      { workspaceId: 'ws1', query: '任务', statuses: [1] },
      { workspaceId: 'ws1', query: '任务', statuses: { 0: 'draft' } },
      { workspaceId: 'ws1', query: '任务', origins: 'user' },
      { workspaceId: 'ws1', query: '任务', origins: ['user', 'dispatched'] },
      { workspaceId: 'ws1', query: '任务', archived: 'bogus' },
      { workspaceId: 'ws1', query: '任务', archived: true },
      { workspaceId: 'ws1', query: 123 },
      { workspaceId: 'ws1', query: { $ne: null } },
    ];
    for (const input of badInputs) {
      await expect(handler(null, input), `入参 ${JSON.stringify(input)}`).rejects.toThrow(
        /[\u4e00-\u9fa5]/,
      );
    }
    await expect(handler(null, { workspaceId: 'ws1', query: '任务', archived: 'bogus' })).rejects.toThrow(
      "archived 只能是 'exclude' / 'only' / 'all'",
    );
    await expect(handler(null, { workspaceId: 'ws1', query: '任务', statuses: 'draft' })).rejects.toThrow(
      'statuses 必须是任务状态数组',
    );
    await expect(handler(null, { workspaceId: 'ws1', query: '任务', origins: ['ghost'] })).rejects.toThrow(
      'origins 含非法任务来源',
    );
  });

  it('query 缺省 / null 视为空查询；archived 缺省排除归档行（不泄露已归档）', async () => {
    seedTasks([
      { id: 'T-001', title: '活跃任务', createdAt: 1000 },
      { id: 'T-002', title: '归档任务', createdAt: 2000, archivedAt: 2500 },
    ]);
    const handler = handlers.get('task:search')!;

    for (const extra of [{}, { query: null }, { query: undefined }, { archived: null }]) {
      const res = (await handler(null, { workspaceId: 'ws1', ...extra })) as TaskSearchResponseMain;
      expect(res.totalMatched).toBe(1);
      expect(res.items.map((x) => x.id)).toEqual(['T-001']);
    }
  });

  it('repo 层同样验证（内部调用方绕过 IPC 传异形也拿到人话错误，而非 TypeError）', () => {
    expect(() => searchTasks({ workspaceId: '', query: 'x' })).toThrow('workspaceId');
    expect(() =>
      searchTasks({ workspaceId: 'ws1', query: 'x', archived: 'whatever' as 'exclude' }),
    ).toThrow('archived');
    expect(() =>
      searchTasks({ workspaceId: 'ws1', query: 'x', statuses: 'draft' as unknown as TaskStatus[] }),
    ).toThrow('statuses');
  });
});

describe('task:search 三端契约锁（preload ↔ main handler ↔ renderer types.d.ts）', () => {
  function read(rel: string): string {
    return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
  }

  /** preload 里 task.search 行经 invoke 调用的通道字面量（从源码现取，不手抄） */
  function preloadChannel(): string {
    const src = read('electron/src/preload/index.ts');
    const match = src.match(/\n\s+search\s*:\s*\(opts\)\s*=>\s*invoke<TaskSearchResponse>\(\s*'([^']+)'/);
    if (!match) throw new Error('preload 源码里没有 task.search 的 invoke 调用');
    return match[1]!;
  }

  /** 主进程里回调体调用 searchTasks( 的那个 ipcMain.handle 注册的通道字面量（从源码现取） */
  function mainChannel(): string {
    const src = read('electron/src/main/task/ipc.handlers.ts');
    const callAt = src.indexOf('searchTasks(');
    if (callAt < 0) throw new Error('主进程源码里没有 searchTasks 的调用');
    const handleAt = src.lastIndexOf('ipcMain.handle(', callAt);
    if (handleAt < 0) throw new Error('searchTasks 调用之前没有 ipcMain.handle 注册');
    const match = src.slice(handleAt, callAt).match(/ipcMain\.handle\(\s*'([^']+)'/);
    if (!match) throw new Error('主进程源码里没有该 handler 的通道字面量');
    return match[1]!;
  }

  it('preload 调用的通道字面量是设计定的 task:search，主进程注册的是同一个串', () => {
    expect(preloadChannel()).toBe('task:search');
    expect(mainChannel()).toBe(preloadChannel());
  });

  it('preload 的返回类型取自 renderer 镜像契约（不手写内联类型），入参以单对象透传', () => {
    const preloadSrc = read('electron/src/preload/index.ts');
    expect(preloadSrc).toMatch(
      /import type \{[^}]*\bTaskSearchResponse\b[^}]*\} from '\.\.\/\.\.\/\.\.\/renderer\/src\/ipc\/types';/,
    );
    expect(preloadSrc).toMatch(/search\s*:\s*\(opts\)\s*=>\s*invoke<TaskSearchResponse>\(\s*'task:search'\s*,\s*opts\s*\)/);
  });

  it('renderer 类型面声明了三个镜像类型与 search 方法（Promise——调用处须 await）', () => {
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain('export interface TaskSearchOpts');
    expect(types).toContain('export interface TaskSearchHit');
    expect(types).toContain('export interface TaskSearchResponse');
    expect(types).toContain('search(opts: TaskSearchOpts): Promise<TaskSearchResponse>;');
  });
});
