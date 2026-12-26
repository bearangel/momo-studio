// electron/tests/storage/migration-090-momo-remove-acceptance-tools.test.ts
//
// 迁移 090 回归锁：Momo（builtin + general-assistant）default_tools 整列替换为
// 63 项（087 的 65 项 − accept_task / reject_task）。
//
// 背景（派发链摘出任务看板 P2，spec 2026-11-29-dispatch-chain-off-task-board
// §5.3 / 用户裁定 U7）：验收只存在于用户任务上，由用户的验收卡与 hub 的
// task.accept / task.reject 承接；agent 侧的 accept_task / reject_task 删除——
// 「回执提示…时由队长调用」那条路随「交回即完成」（P1）消亡，两工具对任何链都
// 不可达。按 074/077/078/080/083/085/087 同式做「整列替换」（Momo 语义为替换，
// catalog 全集为唯一真相源）。
//
// 覆盖：089 终态库上的真实升级路径（65 → 63）、替换而非并入、非目标行零改动、
// 重复重放幂等、冻结名单与 ALL_BUILTIN_TOOLS 全集一致（含顺序——顺序即落库顺序）、
// 末位哨兵（已随迁移 100 移交）、YAML 与冻结名单一致。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { load } from 'js-yaml';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { loadMigrations } from '../../src/main/storage/migrations';
import { ALL_BUILTIN_TOOLS } from '../../src/main/agent/tools/catalog';
import { MOMO_P2_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/087_momo_acceptance_tools';
import {
  migration090,
  MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS,
} from '../../src/main/storage/migrations/090_momo_remove_acceptance_tools';
// 冻结名单断言已随迁移 099（Momo 看板任务修改 / 取消工具回填，64 → 66，update_task / cancel_task）改指：
// 用例 D 的「与 ALL_BUILTIN_TOOLS 全集一致」与用例 F 的 YAML 一致性改指 099 冻结名单（经 098：
// Momo 技能包安装工具回填，63 → 64，技能包安装通道）；用例 E 的末位哨兵改指迁移 100（远端会话绑定表与
// 登记表，不增删工具）；本文件 63 项名单与 SQL 保持冻结——用例 A-C 仍锁 090 自身行为
import { MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS } from '../../src/main/storage/migrations/099_momo_task_edit_tools';

const tmpRoot = path.join(os.tmpdir(), `ap-mig090-test-${Date.now()}-${process.pid}`);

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
  getDb().exec(migration090.sql);
}

describe('migration 090 Momo 验收工具删除回填（65 → 63）', () => {
  it('用例 A：089 终态库上的 65 项全集缩减为 63 项（顺序即冻结名单顺序，两工具清掉）', () => {
    // 真实升级路径：存量库 Momo 行处于 087 回填后的状态（65 项全集，090 之前无迁移再动它）
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_P2_ALL_BUILTIN_TOOL_REFS]);

    replay();

    const tools = readTools('momo');
    expect(tools).toHaveLength(63);
    expect(tools.every((t) => t.kind === 'builtin')).toBe(true);
    expect(tools.map((t) => t.ref)).toEqual([...MOMO_OFF_BOARD_ALL_BUILTIN_TOOL_REFS]);
    // 替换而非并入：两工具的旧引用不保留
    expect(tools.some((t) => t.ref === 'accept_task' || t.ref === 'reject_task')).toBe(false);
  });

  it('用例 B：非目标行零改动（custom agent / 其它 builtin slug）', () => {
    const customRefs = ['read_file', 'bash', 'accept_task'];
    const otherBuiltinRefs = ['read_file', 'grep', 'list_workgroups'];
    insertDef('custom1', 'custom', 'my-agent', customRefs);
    insertDef('builtin2', 'builtin', 'other-builtin', otherBuiltinRefs);

    replay();

    expect(readTools('custom1').map((t) => t.ref)).toEqual(customRefs);
    expect(readTools('builtin2').map((t) => t.ref)).toEqual(otherBuiltinRefs);
  });

  it('用例 C：重复重放幂等（结果不变）', () => {
    insertDef('momo', 'builtin', 'general-assistant', [...MOMO_P2_ALL_BUILTIN_TOOL_REFS]);
    replay();
    const first = readTools('momo');
    replay();
    expect(readTools('momo')).toEqual(first);
  });

  it('用例 D：冻结名单与 ALL_BUILTIN_TOOLS 全集一致（排序后严格相等，且顺序一致；名单已随 099 移交）', () => {
    // 末位哨兵随最新迁移移交：087（62 → 65）→ 090（Momo 验收工具删除，65 → 63，派发链摘出任务看板 P2）
    // → 098（Momo 技能包安装工具回填，63 → 64，技能包安装通道）
    // → 099（Momo 看板任务修改 / 取消工具回填，64 → 66，update_task / cancel_task）。
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS].sort()).toEqual([...ALL_BUILTIN_TOOLS].sort());
    // 冻结名单文档声称「顺序即落库顺序」——与 catalog 注册顺序（模块注册序）锁死
    expect([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]).toEqual([...ALL_BUILTIN_TOOLS]);
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).toHaveLength(66);
    expect(new Set(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).size).toBe(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS.length);
    // 090 的删除不被后续迁移带回
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).not.toContain('accept_task');
    expect(MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS).not.toContain('reject_task');
  });

  it('用例 E：090 注册为顺延迁移（末位哨兵随迁移 100 落地移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(100); // 末位哨兵随迁移 100（远端会话绑定表与登记表）落地移交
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
    expect(yaml.spec.defaultTools.map((t) => t.ref)).toEqual([...MOMO_TASK_EDIT_ALL_BUILTIN_TOOL_REFS]);
  });
});
