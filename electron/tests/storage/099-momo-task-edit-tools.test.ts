// electron/tests/storage/099-momo-task-edit-tools.test.ts
//
// 迁移 099 回归锁：Momo（builtin + general-assistant）default_tools 整列替换为
// 66 项（098 的 64 项 + update_task / cancel_task，插在 create_task 之后）。
//
// 背景（agent 修改与取消看板任务，spec
// docs/specs/2026-12-24-agent-task-update-cancel-design.md §6）：agent 侧新增
// update_task（修改已有看板任务：改派 / 改字段 / 入队）与 cancel_task（取消已有看板任务），
// 内置 Momo 按 074/077/078/080/083/085/087/090/098 同式做「整列替换」（Momo 语义为替换
// 而非并入——catalog 全集为唯一真相源）。
//
// 覆盖：098 终态库上的真实升级路径（64 → 66，两工具紧跟 create_task）、
// 非目标行零改动、重复重放幂等、冻结名单与 ALL_BUILTIN_TOOLS 全集一致（含顺序——
// 顺序即落库顺序）且逐字等于「098 的 64 项 + update_task / cancel_task」、099 注册在迁移链中、
// YAML 与冻结名单一致且版本 2.7.0。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { load } from 'js-yaml';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、被测 SQL 全部真实。
// 不静音的话每条用例打印近百行「Applying migration」，淹没真正的失败信息。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { loadMigrations } from '../../src/main/storage/migrations';
import { ALL_BUILTIN_TOOLS } from '../../src/main/agent/tools/catalog';
import { MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/098_momo_install_skill_tool';
import {
  migration099,
  MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS,
} from '../../src/main/storage/migrations/099_momo_task_edit_tools';

const tmpRoot = path.join(os.tmpdir(), `ap-mig099-test-${Date.now()}-${process.pid}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

function insertDef(id: string, source: string, slug: string, refs: string[]): void {
  const defaultTools = JSON.stringify(refs.map((ref) => ({ kind: 'builtin', ref })));
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, slug, name, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, model_provider_id, model_name)
       VALUES (?, ?, ?, '1.0.0', 'declarative', '你是测试', ?, '[]', '[]', ?, NULL, 'glm-5.3')`,
    )
    .run(id, slug, id, defaultTools, source);
}

function readTools(id: string): Array<{ kind: string; ref: string }> {
  const row = getDb().prepare('SELECT default_tools FROM agent_definitions WHERE id = ?').get(id) as {
    default_tools: string;
  };
  return JSON.parse(row.default_tools) as Array<{ kind: string; ref: string }>;
}

function replay(): void {
  getDb().exec(migration099.sql);
}

describe('migration 099 Momo 看板任务修改 / 取消工具回填（64 → 66）', () => {
  it('用例 A：098 终态库上的 64 项全集升级为 66 项（顺序即冻结名单顺序，update_task / cancel_task 紧跟 create_task）', () => {
    // 真实升级路径：存量库 Momo 行处于 098 回填后的状态（64 项全集；099 之前无迁移再动
    // default_tools）
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS]);

    replay();

    const tools = readTools('momo');
    expect(tools).toHaveLength(66);
    expect(tools.every((t) => t.kind === 'builtin')).toBe(true);
    expect(tools.map((t) => t.ref)).toEqual([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]);
    // 新工具紧跟 create_task（同属「任务」，改 / 取消已有任务与建任务相邻）
    const updateIdx = tools.findIndex((t) => t.ref === 'update_task');
    expect(updateIdx).toBeGreaterThan(0);
    expect(tools[updateIdx - 1]!.ref).toBe('create_task');
    const cancelIdx = tools.findIndex((t) => t.ref === 'cancel_task');
    expect(cancelIdx).toBe(updateIdx + 1);
    // 整列替换而非并入：除多出的两项，其余 64 项与 098 名单逐项相同
    expect(
      tools.map((t) => t.ref).filter((ref) => ref !== 'update_task' && ref !== 'cancel_task'),
    ).toEqual([...MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS]);
  });

  it('用例 B：非目标行零改动（custom agent / 其它 builtin slug / 同 slug 的非 builtin 行）', () => {
    const customRefs = ['read_file', 'bash', 'create_task'];
    const otherBuiltinRefs = ['read_file', 'grep', 'list_workgroups'];
    const sameSlugCustomRefs = ['read_file', 'update_task'];
    insertDef('custom1', 'custom', 'my-agent', customRefs);
    insertDef('builtin2', 'builtin', 'other-builtin', otherBuiltinRefs);
    // WHERE 的两半各有一行钉着：slug 对得上但 source 不是 builtin 的行不动
    insertDef('custom2', 'custom', 'general-assistant', sameSlugCustomRefs);

    replay();

    expect(readTools('custom1').map((t) => t.ref)).toEqual(customRefs);
    expect(readTools('builtin2').map((t) => t.ref)).toEqual(otherBuiltinRefs);
    expect(readTools('custom2').map((t) => t.ref)).toEqual(sameSlugCustomRefs);
  });

  it('用例 C：重复重放幂等（结果不变）', () => {
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS]);
    replay();
    const first = readTools('momo');
    replay();
    expect(readTools('momo')).toEqual(first);
  });

  it('用例 D：冻结名单与 ALL_BUILTIN_TOOLS 全集一致（排序后严格相等，且顺序一致）', () => {
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS].sort()).toEqual([...ALL_BUILTIN_TOOLS].sort());
    // 冻结名单文档声称「顺序即落库顺序」——与 catalog 注册顺序（模块注册序）锁死
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]).toEqual([...ALL_BUILTIN_TOOLS]);
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).toHaveLength(66);
    expect(new Set(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).size).toBe(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS.length);
    // 迁移是不可变历史：每个迁移冻结自己的名单——099 的名单逐字等于 098 的 64 项 + update_task / cancel_task
    expect(
      MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS.filter((ref) => ref !== 'update_task' && ref !== 'cancel_task'),
    ).toEqual([...MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS]);
    const idx = MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS.indexOf('update_task');
    expect(idx).toBeGreaterThan(0);
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS[idx - 1]).toBe('create_task');
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS[idx + 1]).toBe('cancel_task');
  });

  it('用例 E：099 注册在迁移链中（末位哨兵已随迁移 100 移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions).toContain(99);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
  });

  it('用例 F：YAML 的 defaultTools 与冻结名单一致；版本 2.7.0（启动时按版本再同步内置预置）', () => {
    const file = path.resolve(__dirname, '../../resources/agents/general-assistant.yaml');
    const yaml = load(fs.readFileSync(file, 'utf8')) as {
      metadata: { version: string };
      spec: { defaultTools: Array<{ kind: string; ref: string }> };
    };
    expect(yaml.metadata.version).toBe('2.7.0');
    expect(yaml.spec.defaultTools.every((t) => t.kind === 'builtin')).toBe(true);
    expect(yaml.spec.defaultTools.map((t) => t.ref)).toEqual([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]);
  });
});
