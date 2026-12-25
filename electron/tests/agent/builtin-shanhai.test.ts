// electron/tests/agent/builtin-shanhai.test.ts
//
// 山海小队三名 builtin 预置契约锁（spec 2026-11-30-builtin-shanhai-team §4/§5/§9）：
//   1. 三份 YAML 过真 parser（readBuiltinManifestBySlug——启用链同一解析器）：
//      slug/name/iconEmoji 非空、版本 1.0.0
//   2. defaultTools 与设计稿 §4 的 34 件清单排序后逐项全等
//   3. 三成员 ref 列表互为全等（统一工具面——差异轴是档位与姿态，不是能力域）
//   4. 与 MECHANISM_TOOL_NAMES 零交集（机制工具按运行时角色注入，不进 defaultTools）
//   5. defaultSkills / defaultMcps 为空数组（内置资源极简化路线，纪律内联进 systemPrompt）
//   6. catalog 内联项 ↔ YAML 目录 slug 对应锁（既有测试只锁了 skills，agent 项无锁
//      ——评审补 2026-11-30）：type 'agent'、downloadUrl ''（builtin 内联）、official
//   7. general-assistant 2.5.0 带队纪律增补（spec §5.4，2026-12-01）：manifest 版本
//      与带队协作段在场、存量行再同步保用户配置、被派发时段原样保留
//
// 目录 setUp 镜像 builtin.test.ts：setBuiltinAgentsDir 指向仓库 electron/resources/agents
//（引用一致性锁对仓库真 YAML 生效，不进 tmp 沙盒）。既有六条（上列 1–6）与第 7 条的 manifest
// 两条全是纯读、不落库；只有 Momo「再同步保配置」组落 AP_USER_DATA_DIR 隔离的 tmp 库
//（runMigrations，镜像 builtin-resync.test.ts）。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb } from '../../src/main/storage/db';
import { getAgentDefinition, saveAgentDefinition } from '../../src/main/agent/crud';
import {
  readBuiltinManifestBySlug,
  setBuiltinAgentsDir,
  syncBuiltinPresetVersions,
} from '../../src/main/agent/builtin';
import { MECHANISM_TOOL_NAMES } from '../../src/main/agent/tools/catalog-entry';
import { fetchCatalog } from '../../src/main/marketplace/client';
import type { AgentDefinition } from '../../src/main/agent/types';

// 真身仓库资源目录（与 builtin.test.ts 同一数据源）
const AGENTS_DIR = path.resolve(__dirname, '../../resources/agents');

// 34 件统一通用能力面，spec §4 逐件
//（读 5 / 写 5 / 补丁终端 2 / 进程 3 / 网络 1 / 规划 1 / 浏览器 12 / office 读 3 / 记忆 2）
const EXPECTED_TOOLS = [
  'read_file', 'list_files', 'exists', 'grep', 'glob',
  'write_file', 'edit_file', 'mkdir', 'mv', 'rm',
  'apply_patch', 'bash',
  'process_list', 'process_keep', 'process_kill',
  'webfetch', 'todowrite',
  'browser_navigate', 'browser_snapshot', 'browser_screenshot', 'browser_click',
  'browser_type', 'browser_press_key', 'browser_hover', 'browser_scroll',
  'browser_evaluate', 'browser_console_messages', 'browser_tabs', 'browser_close',
  'office_read', 'office_read_cells', 'office_copy',
  'memory_save', 'memory_search',
];

const SLUGS = ['zouwu', 'yinglong', 'kaiming'];

beforeEach(() => {
  setBuiltinAgentsDir(AGENTS_DIR);
});

afterEach(() => {
  setBuiltinAgentsDir(null);
});

describe('山海小队 builtin YAML — 解析与统一工具面（spec §4/§5）', () => {
  it('三份 YAML 过真 parser：slug/name/iconEmoji 非空、版本 1.0.0', () => {
    for (const slug of SLUGS) {
      const { def } = readBuiltinManifestBySlug(slug);
      expect(def.slug, `${slug}.yaml 的 metadata.slug 为空`).toBe(slug);
      expect(def.name, `${slug} 的 metadata.name 为空`).toBeTruthy();
      expect(def.iconEmoji, `${slug} 的 metadata.iconEmoji 为空`).toBeTruthy();
      expect(def.version, `${slug} 版本应为 1.0.0`).toBe('1.0.0');
    }
  });

  it('每份 defaultTools 的 ref 列表与 §4 的 34 件清单排序后逐项全等', () => {
    for (const slug of SLUGS) {
      const { def } = readBuiltinManifestBySlug(slug);
      const refs = def.defaultTools.map((t) => t.ref).sort();
      expect(refs, `${slug} 工具面与设计稿 §4 不符`).toEqual([...EXPECTED_TOOLS].sort());
    }
  });

  it('三成员 ref 列表互为全等（统一工具面）', () => {
    const [zouwuRefs, yinglongRefs, kaimingRefs] = SLUGS.map((slug) =>
      readBuiltinManifestBySlug(slug).def.defaultTools.map((t) => t.ref).sort(),
    );
    expect(yinglongRefs, '应龙与驺吾工具面不一致').toEqual(zouwuRefs);
    expect(kaimingRefs, '开明与驺吾工具面不一致').toEqual(zouwuRefs);
  });

  it('与 MECHANISM_TOOL_NAMES 零交集（机制工具按运行时角色注入，不进 defaultTools）', () => {
    for (const slug of SLUGS) {
      const { def } = readBuiltinManifestBySlug(slug);
      const hits = def.defaultTools.map((t) => t.ref).filter((ref) => MECHANISM_TOOL_NAMES.has(ref));
      expect(hits, `${slug} 混入机制工具: ${hits.join(', ')}`).toEqual([]);
    }
  });

  it('defaultSkills / defaultMcps 为空数组（内置资源极简化，纪律内联进 systemPrompt）', () => {
    for (const slug of SLUGS) {
      const { def } = readBuiltinManifestBySlug(slug);
      expect(def.defaultSkills, `${slug} 不应挂技能册`).toEqual([]);
      expect(def.defaultMcps, `${slug} 不应挂 MCP`).toEqual([]);
    }
  });
});

describe('catalog 内联项 ↔ YAML 目录 slug 对应锁（评审补 2026-11-30）', () => {
  it('fetchCatalog 含 agent-zouwu / agent-yinglong / agent-kaiming 三项：type/slug/downloadUrl/verificationStatus', async () => {
    const catalog = await fetchCatalog();
    for (const slug of SLUGS) {
      const item = catalog.items.find((i) => i.id === `agent-${slug}`);
      expect(item, `catalog 缺内联项 agent-${slug}`).toBeDefined();
      expect(item!.type, `agent-${slug} type 应为 agent`).toBe('agent');
      expect(item!.slug, `agent-${slug} slug 与 YAML 目录不一致`).toBe(slug);
      expect(item!.downloadUrl, `agent-${slug} 应为 builtin 内联（downloadUrl 空）`).toBe('');
      expect(item!.verificationStatus, `agent-${slug} 应为 official`).toBe('official');
    }
  });
});

describe('general-assistant 2.5.0 带队纪律增补（spec §5.4）', () => {
  it('manifest：version 跟随 YAML 当前值（2.7.0），systemPrompt 含「带队协作」段与四条路由关键词', () => {
    const { def } = readBuiltinManifestBySlug('general-assistant');
    // 带队纪律增补落在 2.5.0；版本断言跟随 YAML 当前值（2026-12-24 起为 2.7.0：看板任务修改 / 取消
    // 把 update_task / cancel_task 加进默认工具，spec 2026-12-24-agent-task-update-cancel-design §6）
    expect(def.version, 'general-assistant 版本应为 2.7.0').toBe('2.7.0');
    expect(def.systemPrompt, 'systemPrompt 缺「带队协作」段头').toContain(
      '带队协作（协作会话中你是队长时）：',
    );
    // 四条路由规则在场：驺吾批量 / 应龙攻坚 / 开明复核 / 直答闸门
    for (const kw of ['驺吾', '应龙', '开明', '不派发']) {
      expect(def.systemPrompt, `带队协作段缺路由关键词 ${kw}`).toContain(kw);
    }
  });

  it('既有「被派发时（团队成员）」段原样保留（增补不替换）', () => {
    const { def } = readBuiltinManifestBySlug('general-assistant');
    expect(def.systemPrompt, '「被派发时（团队成员）」段头缺失').toContain('被派发时（团队成员）：');
    expect(def.systemPrompt, 'task_reply 回传纪律行缺失').toContain(
      '- 结果通过 task_reply 回传：结论 + 关键出处 + 文件路径',
    );
  });

  describe('再同步保配置（存量行升级到 YAML 当前版本 2.7.0，镜像 builtin-resync.test.ts）', () => {
    const resyncRoot = path.join(os.tmpdir(), `ap-shanhai-resync-${Date.now()}`);

    /** 种子：模拟 2.4.0 存量行——用户已配模型 + thinkingJson + deniedTools（升级不得清空）。 */
    function seedLegacyRow(): void {
      const { def: parsed } = readBuiltinManifestBySlug('general-assistant');
      const legacy: AgentDefinition = {
        ...parsed,
        id: 'builtin-general-assistant',
        version: '2.4.0',
        modelProviderId: 'A',
        modelName: 'X',
        thinkingJson: { mode: 'off', effort: null },
        deniedTools: ['plugin:foo/*'],
        systemPrompt: '旧版 Momo 提示词（无带队协作段）',
        source: 'builtin',
      };
      saveAgentDefinition(legacy);
    }

    beforeEach(() => {
      // 用户数据隔离：测试库落 tmp（docs/dev/testing.md），不碰真实库
      fs.mkdirSync(resyncRoot, { recursive: true });
      process.env.AP_USER_DATA_DIR = resyncRoot;
      runMigrations();
    });

    afterEach(() => {
      closeDb();
      fs.rmSync(resyncRoot, { recursive: true, force: true });
      delete process.env.AP_USER_DATA_DIR;
    });

    it('2.4.0 存量行升级到 2.7.0：带队协作段到达，用户配置原值保留', () => {
      seedLegacyRow();

      syncBuiltinPresetVersions();

      const def = getAgentDefinition('builtin-general-assistant')!;
      // 版本跟随 YAML 当前值（2026-12-24 起为 2.7.0；带队协作段增补落在 2.5.0）
      expect(def.version).toBe('2.7.0');
      expect(def.systemPrompt, '再同步后 prompt 缺带队协作段').toContain(
        '带队协作（协作会话中你是队长时）：',
      );
      // 用户模型配置不被 YAML 覆盖
      expect(def.modelProviderId).toBe('A');
      expect(def.modelName).toBe('X');
      expect(def.thinkingJson).toEqual({ mode: 'off', effort: null });
      // deniedTools 原样保留（YAML 无此字段，同步取 DB 行现值）
      expect(def.deniedTools).toEqual(['plugin:foo/*']);
    });
  });
});
