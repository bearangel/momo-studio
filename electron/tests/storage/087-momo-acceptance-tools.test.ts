// electron/tests/storage/087-momo-acceptance-tools.test.ts
//
// 迁移 087 回归锁：Momo（builtin + general-assistant）default_tools 整列替换为
// 65 项全集（085 的 62 项 + P2 裁决/验收三工具：request_adjudication /
// accept_task / reject_task，spec 2026-11-22-dispatch-scheduling §5.2/§5.4——
// request_adjudication 随 Task 1 落工具面但漏配迁移，本迁移一并补齐）。
// 覆盖：085 后真实升级路径（62 → 65）、替换而非并入、非目标行零改动、
// 重复重放幂等、冻结名单与 ALL_BUILTIN_TOOLS 全集一致（含顺序——顺序即落库顺序）。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { loadMigrations } from '../../src/main/storage/migrations';
import { ALL_BUILTIN_TOOLS } from '../../src/main/agent/tools/catalog';
import { MOMO_V25_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/085_momo_git_tools_removal';
import {
  migration087,
  MOMO_P2_ALL_BUILTIN_TOOL_REFS,
} from '../../src/main/storage/migrations/087_momo_acceptance_tools';
// 冻结名单断言已随迁移 099（Momo 看板任务修改 / 取消工具回填，64 → 66，update_task / cancel_task）改指：
// 用例 D 的「与 ALL_BUILTIN_TOOLS 全集一致」改指 099 冻结名单（经 098：Momo 技能包安装工具回填，
// 63 → 64；经 090：Momo 验收工具删除，65 → 63，派发链摘出任务看板 P2）；本文件 65 项名单与 SQL
// 保持冻结——用例 A-C 仍锁 087 自身行为
import { MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/099_momo_task_edit_tools';

const tmpRoot = path.join(os.tmpdir(), `ap-mig087-test-${Date.now()}-${process.pid}`);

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
  getDb().exec(migration087.sql);
}

describe('migration 087 Momo 裁决/验收三工具回填（62 → 65）', () => {
  it('用例 A：085 后的 62 项全集升级为 65 项（顺序即冻结名单顺序，三新工具在列）', () => {
    // 真实升级路径：存量库 Momo 行处于 085 回填后的状态（62 项全集）
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_V25_ALL_BUILTIN_TOOL_REFS]);

    replay();

    const tools = readTools('momo');
    expect(tools).toHaveLength(65);
    expect(tools.every((t) => t.kind === 'builtin')).toBe(true);
    expect(tools.map((t) => t.ref)).toEqual([...MOMO_P2_ALL_BUILTIN_TOOL_REFS]);
    // 三新工具全部在列（request_adjudication 为 Task 1 漏配补齐）
    for (const ref of ['request_adjudication', 'accept_task', 'reject_task']) {
      expect(tools.some((t) => t.ref === ref)).toBe(true);
    }
  });

  it('用例 B：非目标行零改动（custom agent / 其它 builtin slug）', () => {
    const customRefs = ['read_file', 'bash'];
    const otherBuiltinRefs = ['read_file', 'grep', 'list_workgroups'];
    insertDef('custom1', 'custom', 'my-agent', customRefs);
    insertDef('builtin2', 'builtin', 'other-builtin', otherBuiltinRefs);

    replay();

    expect(readTools('custom1').map((t) => t.ref)).toEqual(customRefs);
    expect(readTools('builtin2').map((t) => t.ref)).toEqual(otherBuiltinRefs);
  });

  it('用例 C：重复重放幂等（结果不变）', () => {
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_V25_ALL_BUILTIN_TOOL_REFS]);
    replay();
    const first = readTools('momo');
    replay();
    expect(readTools('momo')).toEqual(first);
  });

  it('用例 D：冻结名单与 ALL_BUILTIN_TOOLS 全集一致（排序后严格相等，且顺序一致；名单已随 099 移交）', () => {
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS].sort()).toEqual([...ALL_BUILTIN_TOOLS].sort());
    // 冻结名单文档声称「顺序即落库顺序」——与 catalog 注册顺序（模块注册序）锁死
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]).toEqual([...ALL_BUILTIN_TOOLS]);
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).toHaveLength(66);
    expect(new Set(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).size).toBe(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS.length);
  });

  it('用例 E：087 注册在迁移链中（末位哨兵随 088 落地移交其测试，070→080→082→083→084→085→086 先例）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions).toContain(87);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
  });
});
