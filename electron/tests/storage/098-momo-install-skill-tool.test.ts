// electron/tests/storage/098-momo-install-skill-tool.test.ts
//
// 迁移 098 回归锁：Momo（builtin + general-assistant）default_tools 整列替换为
// 64 项（090 的 63 项 + install_skill，插在 create_skill 之后）。
//
// 背景（技能包安装通道与自带文件可达性，spec
// docs/specs/2026-12-22-skill-external-install-and-bundled-files-design.md §6.4）：
// agent 侧新增 install_skill（安装别人做好的技能包），内置 Momo 按
// 074/077/078/080/083/085/087/090 同式做「整列替换」（Momo 语义为替换而非并入——
// catalog 全集为唯一真相源）。
//
// 覆盖：097 终态库上的真实升级路径（63 → 64，install_skill 紧跟 create_skill）、
// 非目标行零改动、重复重放幂等、冻结名单与 ALL_BUILTIN_TOOLS 全集一致（含顺序——
// 顺序即落库顺序）且逐字等于「090 的 63 项 + install_skill」、098 注册在迁移链中、
// YAML 与最新冻结名单一致且版本 2.7.0（末位哨兵已随迁移 100 移交）。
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
import { MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/090_momo_remove_acceptance_tools';
import {
  migration098,
  MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS,
} from '../../src/main/storage/migrations/098_momo_install_skill_tool';
// 冻结名单断言已随迁移 099（Momo 看板任务修改 / 取消工具回填，64 → 66，update_task / cancel_task）改指：
// 用例 D 的「与 ALL_BUILTIN_TOOLS 全集一致」与用例 F 的 YAML 一致性改指 099 冻结名单；用例 E 的
// 末位哨兵改指迁移 100（远端会话绑定表与登记表，不增删工具）；
// 本文件 64 项名单与 SQL 保持冻结——用例 A-C 仍锁 098 自身行为
import { MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/099_momo_task_edit_tools';

const tmpRoot = path.join(os.tmpdir(), `ap-mig098-test-${Date.now()}-${process.pid}`);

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
  getDb().exec(migration098.sql);
}

describe('migration 098 Momo 技能包安装工具回填（63 → 64）', () => {
  it('用例 A：097 终态库上的 63 项全集升级为 64 项（顺序即冻结名单顺序，install_skill 紧跟 create_skill）', () => {
    // 真实升级路径：存量库 Momo 行处于 090 回填后的状态（63 项全集；091-097 没有迁移再动
    // default_tools）
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS]);

    replay();

    const tools = readTools('momo');
    expect(tools).toHaveLength(64);
    expect(tools.every((t) => t.kind === 'builtin')).toBe(true);
    expect(tools.map((t) => t.ref)).toEqual([...MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS]);
    // 新工具紧跟 create_skill（同属「资源创建」，装现成的包与起草新技能相邻）
    const idx = tools.findIndex((t) => t.ref === 'install_skill');
    expect(idx).toBeGreaterThan(0);
    expect(tools[idx - 1]!.ref).toBe('create_skill');
    // 整列替换而非并入：除多出的一项，其余 63 项与 090 名单逐项相同
    expect(tools.map((t) => t.ref).filter((ref) => ref !== 'install_skill')).toEqual([
      ...MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS,
    ]);
  });

  it('用例 B：非目标行零改动（custom agent / 其它 builtin slug / 同 slug 的非 builtin 行）', () => {
    const customRefs = ['read_file', 'bash', 'create_skill'];
    const otherBuiltinRefs = ['read_file', 'grep', 'list_workgroups'];
    const sameSlugCustomRefs = ['read_file', 'install_skill'];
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
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS]);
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
    // 迁移是不可变历史：每个迁移冻结自己的名单——098 的名单逐字等于 090 的 63 项 + install_skill
    expect(MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS.filter((ref) => ref !== 'install_skill')).toEqual([
      ...MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS,
    ]);
    const idx = MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS.indexOf('install_skill');
    expect(idx).toBeGreaterThan(0);
    expect(MOMO_INSTALL_SKILL_ALL_BUILTIN_TOOL_REFS[idx - 1]).toBe('create_skill');
  });

  it('用例 E：098 注册在迁移链中（末位哨兵随迁移 100 落地移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions).toContain(98);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
  });

  it('用例 F：YAML 的 defaultTools 与最新冻结名单一致；版本 2.7.0（启动时按版本再同步内置预置）', () => {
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
