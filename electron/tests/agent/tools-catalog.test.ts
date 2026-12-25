// electron/tests/agent/tools-catalog.test.ts
// 目录派生契约（v2.x 单一真相源，spec §4.2）：
//   1. ALL_BUILTIN_TOOLS 覆盖注册中心全部模块工具（含 v2.x 新增的任务/记忆/浏览器/会话/进程/git_repos）
//   2. SAFE_MINIMUM_TOOLS = Tier 1（18 个，defaultOn 派生——1.10.1 +list_workgroups）
//   3. TOOL_CATEGORIES 并集 = ALL_BUILTIN_TOOLS 且无重复
//   4. 派生完备性：buildToolCatalog 每个条目都能在注册中心模块 defs 里找到（防手写残留）
import { describe, it, expect } from 'vitest';
import {
  ALL_BUILTIN_TOOLS,
  SAFE_MINIMUM_TOOLS,
  TOOL_CATEGORIES,
  buildToolCatalog,
  MECHANISM_TOOL_NAMES,
  selectableToolCatalog,
  toolCatalogPayload,
} from '../../src/main/agent/tools/catalog';
import {
  buildToolRegistry,
  platformModules,
  unconditionalModules,
} from '../../src/main/agent/tools/index';
import { REQUEST_OPEN_EXTERNAL_TOOL_NAME } from '../../src/main/sandbox/open-external-protocol';
import type { ToolContext } from '../../src/main/agent/tools/types';

describe('tools/catalog 派生常量', () => {
  it('ALL_BUILTIN_TOOLS 覆盖全部模块工具（含任务/记忆/浏览器/会话/进程；git 域 2026-11-20 下线）', () => {
    for (const name of unconditionalModules().flatMap((m) => m.getDefs().map((d) => d.name))) {
      expect(ALL_BUILTIN_TOOLS).toContain(name);
    }
    for (const name of ['bash', 'apply_patch', 'office_read',
      'read_task', 'memory_search', 'browser_navigate', 'list_sessions', 'process_list']) {
      expect(ALL_BUILTIN_TOOLS).toContain(name);
    }
    expect(new Set(ALL_BUILTIN_TOOLS).size).toBe(ALL_BUILTIN_TOOLS.length);
  });

  it('ALL_BUILTIN_TOOLS 不含 accept_task / reject_task（验收只属于用户任务，由验收卡承接——派发链摘出任务看板 P2）', () => {
    expect(ALL_BUILTIN_TOOLS).not.toContain('accept_task');
    expect(ALL_BUILTIN_TOOLS).not.toContain('reject_task');
    // update_task / cancel_task（2026-12-24 agent 修改与取消看板任务）：两个能力工具进全集
    expect(ALL_BUILTIN_TOOLS).toContain('update_task');
    expect(ALL_BUILTIN_TOOLS).toContain('cancel_task');
    expect(ALL_BUILTIN_TOOLS).toHaveLength(66);
  });

  // 打开外部应用申请工具（2026-12-24 设计 §5.4，评审修订 R1）：独立登记，不进目录全集
  it('request_open_external 不在 ALL_BUILTIN_TOOLS 与 selectableToolCatalog；注册表 = 无条件模块 + 平台模块（平台模块目录条目为空）', () => {
    expect(ALL_BUILTIN_TOOLS).toHaveLength(66);
    expect(ALL_BUILTIN_TOOLS).not.toContain(REQUEST_OPEN_EXTERNAL_TOOL_NAME);
    expect(selectableToolCatalog().map((e) => e.name)).not.toContain(
      REQUEST_OPEN_EXTERNAL_TOOL_NAME,
    );
    const platform = platformModules();
    expect(platform.flatMap((m) => m.getCatalog())).toEqual([]);
    const registry = buildToolRegistry({} as unknown as ToolContext);
    const expected = [...unconditionalModules(), ...platform];
    expect(registry.map((m) => m.constructor.name)).toEqual(expected.map((m) => m.constructor.name));
    if (process.platform === 'darwin') {
      expect(platform).toHaveLength(1);
      expect(registry.flatMap((m) => m.getDefs()).map((d) => d.name)).toContain(
        REQUEST_OPEN_EXTERNAL_TOOL_NAME,
      );
    } else {
      expect(platform).toEqual([]);
    }
  });

  it('SAFE_MINIMUM_TOOLS = Tier 1 共 18 个（只读 14 + 文件写 4，不含 rm/bash）', () => {
    expect(SAFE_MINIMUM_TOOLS).toHaveLength(18);
    for (const banned of ['rm', 'bash', 'apply_patch', 'git_commit', 'webfetch', 'office_read']) {
      expect(SAFE_MINIMUM_TOOLS).not.toContain(banned);
    }
    for (const t of SAFE_MINIMUM_TOOLS) {
      expect(ALL_BUILTIN_TOOLS).toContain(t);
    }
  });

  it('TOOL_CATEGORIES 并集 = ALL_BUILTIN_TOOLS 且无重复', () => {
    const all = TOOL_CATEGORIES.flatMap((c) => c.tools);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual([...ALL_BUILTIN_TOOLS].sort());
  });

  it('buildToolCatalog 完备：条目数 = 模块 defs，每条目有 meta', () => {
    const entries = buildToolCatalog();
    const registryNames = unconditionalModules().flatMap((m) => m.getDefs().map((d) => d.name));
    expect(entries.map((e) => e.name).sort()).toEqual([...registryNames].sort());
    for (const e of entries) {
      expect(e.category.length).toBeGreaterThan(0);
      expect(typeof e.defaultOn).toBe('boolean');
    }
  });

  // ── 目录分层（派发链摘出任务看板 P2 §5.3）：协作机制工具不进编辑器勾选列表 ──
  it('五个机制工具标 mechanism，其余全部 capability；MECHANISM_TOOL_NAMES 恰为这五个', () => {
    const catalog = buildToolCatalog();
    const mechanism = catalog.filter((e) => e.tier === 'mechanism').map((e) => e.name).sort();
    expect(mechanism).toEqual([
      'complete_task',
      'fail_task',
      'request_adjudication',
      'request_human',
      'submit_task',
    ]);
    // 名单（叶子模块声明）与目录层字段双向锁死
    expect([...MECHANISM_TOOL_NAMES].sort()).toEqual(mechanism);
    expect(catalog.every((e) => e.tier === 'capability' || e.tier === 'mechanism')).toBe(true);
  });

  it('selectableToolCatalog() 不含机制工具；ALL_BUILTIN_TOOLS 仍含它们（注册表全集不变）', () => {
    const selectable = selectableToolCatalog().map((e) => e.name);
    expect(selectable).toHaveLength(ALL_BUILTIN_TOOLS.length - MECHANISM_TOOL_NAMES.size);
    for (const name of MECHANISM_TOOL_NAMES) {
      expect(selectable).not.toContain(name);
      expect(ALL_BUILTIN_TOOLS).toContain(name);
    }
  });

  it('create_task 的显示名为「在看板上建任务」（勾选列表里与「可派发成员」合并为一项）', () => {
    expect(buildToolCatalog().find((e) => e.name === 'create_task')?.displayName).toBe('在看板上建任务');
  });

  // ── IPC 载荷（R-P33）：目录 + 只读机制工具名单，供 renderer 的「未识别」判定排除 ──
  it('toolCatalogPayload()：tools 与 selectableToolCatalog 同形，mechanismTools = 五个机制工具', () => {
    const payload = toolCatalogPayload();
    expect(payload.tools.map((e) => e.name)).toEqual(selectableToolCatalog().map((e) => e.name));
    expect([...payload.mechanismTools].sort()).toEqual([...MECHANISM_TOOL_NAMES].sort());
    for (const name of payload.mechanismTools) {
      expect(payload.tools.map((e) => e.name)).not.toContain(name);
    }
  });
});
