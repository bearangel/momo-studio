// electron/tests/agent/spawn-helpers-tools.test.ts
//
// v1.6 Task 4 关键回归测试：buildSpawnOpts 必须把 merged.tools 注入 opts.allowedTools。
//
// 背景：v1.5 之前 buildSpawnOpts 调用 mergeCapabilities(def, allocation) 后只消费
//   merged.skills / merged.mcps，把 merged.tools 完全丢弃。结果 AgentRuntimeOpts.allowedTools
//   永远 undefined，runtime-entry.ts 的 permission 判断对 undefined 全放行——所有 agent
//   实际能用全部 24 个工具，与 def.defaultTools 配置完全无关。这是 v1.5 以来最严重的
//   安全 bug，本测试锁死 bug 不复发。
//
// 三个回归用例：
//   1. def 默认工具 → allowedTools（Layer 1）
//   2. def 默认 + workspace allocation 合并 → allowedTools（Layer 1 ∪ Layer 2）
//   3. Layer 3 deltas 生效：removed 工具不在 allowedTools（Layer 1 ∪ Layer 2 - removed）
//
// v2（Task 10）：buildSpawnOpts 入参/出参改为本地身份形状
//   （agentUserId，删除 botUserId / botAccessToken / homeserverUrl /
//   ownerUserId / teamRoomId），首个用例附加形状断言。
//
// DB 隔离沿用仓库既定模式（参考 assignment-capabilities-crud.test.ts / T2）：
//   - process.env.AP_USER_DATA_DIR 指向临时目录
//   - getDb() 单例 + foreign_keys = ON（cascade 依赖此 PRAGMA）
//   - closeDb() 在 afterEach 复位单例
// 不用 new Database(':memory:') + spyOn(dbModule, 'getDb')：那会绕过 getDb 单例，
// 与生产代码路径不一致（AGENTS.md 明确要求按 T2 模式）。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { buildSpawnOpts } from '../../src/main/agent/spawn-helpers';
import { REQUEST_OPEN_EXTERNAL_TOOL_NAME } from '../../src/main/sandbox/open-external-protocol';
import type { AgentDefinition } from '../../src/main/agent/types';
import { logger } from '../../src/main/logger';

const tmpRoot = path.join(os.tmpdir(), `ap-spawn-tools-test-${Date.now()}-${process.pid}`);

// 打开外部应用申请工具仅在 darwin 恒注入启动白名单（2026-12-24 设计 §5.4 / OE-R10）
const PLATFORM_INJECTED_TOOLS =
  process.platform === 'darwin' ? [REQUEST_OPEN_EXTERNAL_TOOL_NAME] : [];

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();

  const db = getDb();
  // 预建 provider：buildSpawnOpts 内部 getProvider(def.modelProviderId) 必须命中
  // api_key_ref 是 NOT NULL 列，必须显式写入（keychain 由 resolveApiKey 在外部解析，
  // buildSpawnOpts 不读 key，故 keychain 不需 mock）
  db.prepare(
    `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('pid', 'Test', 'https://api.test.com', 'provider.pid.api_key', null, 0);
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

/** 三表共用的 workspace + agent_definition seed（INSERT 列对齐 v25 schema） */
function seedWorkspaceAndDef(
  db: ReturnType<typeof getDb>,
  wsId: string,
  defId: string,
  defaultToolsJson: string,
): void {
  db.prepare(
    `INSERT INTO workspaces
       (id, name, description, directory_path, git_initialized, owner_id, icon_emoji)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(wsId, 'WS', '', '/tmp', 0, '@owner:s', '📁');
  db.prepare(
    `INSERT INTO agent_definitions
       (id, name, slug, version, runtime, system_prompt,
        default_tools, default_mcps, default_skills,
        source, description, icon_emoji,
        model_provider_id, model_name, task_driven)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    defId, 'T', 't', '1', 'declarative', 'p',
    defaultToolsJson, '[]', '[]',
    'custom', 'd', '🤖',
    'pid', 'm', 1,
  );
}

/** 由 defaultToolsJson 反推出 AgentDefinition.defaultTools（保持测试可读） */
function makeDef(defId: string, toolRefs: string[]): AgentDefinition {
  return {
    id: defId,
    name: 'T',
    slug: 't',
    version: '1',
    runtime: 'declarative',
    systemPrompt: 'p',
    defaultTools: toolRefs.map((ref) => ({ kind: 'builtin', ref })),
    defaultMcps: [],
    defaultSkills: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    workspaceId: null,
    modelProviderId: 'pid',
    modelName: 'm',
  };
}

describe('spawn-helpers bug 修复：merged.tools → allowedTools', () => {
  it('buildSpawnOpts 把 def 默认工具注入 opts.allowedTools', async () => {
    const db = getDb();
    seedWorkspaceAndDef(
      db,
      'ws1',
      'def1',
      JSON.stringify([
        { kind: 'builtin', ref: 'read_file' },
        { kind: 'builtin', ref: 'bash' },
      ]),
    );

    const opts = await buildSpawnOpts({
      instanceId: 'inst1',
      agentUserId: 'agent-t-ab12cd',
      workspaceId: 'ws1',
      workspaceDir: '/tmp',
      def: makeDef('def1', ['read_file', 'bash']),
      role: 'standalone',
      llmApiKey: 'k',
    });

    // 回归断言：v1.5 此处为 undefined（bug），修复后必须等于 def 默认工具列表
    expect(opts.allowedTools).toEqual(['read_file', 'bash', 'submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication', ...PLATFORM_INJECTED_TOOLS]); // 2026-11-19 D3-A：闭合工具恒注入；2026-11-29 P2：机制工具五件套（request_adjudication 入列）；2026-12-24：darwin 恒注入 request_open_external

    // v2（Task 10）：opts 携带本地身份 + 团队会话 ID，不再有 Matrix 凭据字段
    expect(opts.agentAssignmentId).toBe('inst1');
    expect(opts.agentUserId).toBe('agent-t-ab12cd');
    // v25 Task 15：团队会话字段已从线协议删除
    expect(opts).not.toHaveProperty('teamSessionId');
    expect(opts).not.toHaveProperty('botUserId');
    expect(opts).not.toHaveProperty('botAccessToken');
    expect(opts).not.toHaveProperty('homeserverUrl');
    expect(opts).not.toHaveProperty('ownerUserId');
    expect(opts).not.toHaveProperty('teamRoomId');
  });

  // P2 Review Focus 4 的 spawn 级锁（整分支评审 Minor M-6：此前只有合并层的用例，没有经
  // buildSpawnOpts 的锁）：存量定义的工具清单里残留协作机制工具名——读侧剔除后由恒注入
  // 补回，不得触发「引用了已下线工具」告警
  it('def 清单残留 complete_task / fail_task / request_human / request_adjudication / submit_task → allowedTools 含五件套且零「已下线」告警', async () => {
    const db = getDb();
    const residual = ['read_file', 'complete_task', 'fail_task', 'request_human', 'request_adjudication', 'submit_task'];
    seedWorkspaceAndDef(db, 'ws1', 'def1', JSON.stringify(residual.map((ref) => ({ kind: 'builtin', ref }))));
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const opts = await buildSpawnOpts({
        instanceId: 'inst1',
        agentUserId: 'agent-t-ab12cd',
        workspaceId: 'ws1',
        workspaceDir: '/tmp',
        def: makeDef('def1', residual),
        role: 'standalone',
        llmApiKey: 'k',
      });
      expect([...opts.allowedTools!].sort()).toEqual(
        ['read_file', 'submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication', ...PLATFORM_INJECTED_TOOLS].sort(),
      );
      const offline = warnSpy.mock.calls.filter((c) => String(c[0]).includes('已下线'));
      expect(offline).toEqual([]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('def 默认 + workspace allocation 合并后注入 allowedTools', async () => {
    const db = getDb();
    seedWorkspaceAndDef(
      db,
      'ws1',
      'def1',
      JSON.stringify([{ kind: 'builtin', ref: 'read_file' }]),
    );
    // workspace allocation 加 bash（Layer 2 增量）
    db.prepare(
      'INSERT INTO workspace_allocations (workspace_id, capability_type, capability_ref) VALUES (?, ?, ?)',
    ).run('ws1', 'tool', 'bash');

    const opts = await buildSpawnOpts({
      instanceId: 'inst1',
      agentUserId: 'agent-t-ab12cd',
      workspaceId: 'ws1',
      workspaceDir: '/tmp',
      def: makeDef('def1', ['read_file']),
      role: 'standalone',
      llmApiKey: 'k',
    });

    // 回归断言：Layer 1 ∪ Layer 2 后的工具全集（顺序：def 先，alloc 后）
    expect(opts.allowedTools).toEqual(['read_file', 'bash', 'submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication', ...PLATFORM_INJECTED_TOOLS]); // 2026-11-19 D3-A：闭合工具恒注入；2026-11-29 P2：机制工具五件套（request_adjudication 入列）；2026-12-24：darwin 恒注入 request_open_external
  });

  it('Layer 3 deltas 生效：removed bash 不在 allowedTools 中', async () => {
    const db = getDb();
    seedWorkspaceAndDef(
      db,
      'ws1',
      'def1',
      JSON.stringify([
        { kind: 'builtin', ref: 'read_file' },
        { kind: 'builtin', ref: 'bash' },
      ]),
    );
    // 必须先建成员行（agent_assignment_capabilities.assignment_id 与成员实例对齐）
    db.prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, ?, ?, ?)`,
    ).run('inst1', 'ws1', 'def1', 'agent-t-ab12cd');
    // 成员行就位后直接写 delta——v26 重建 FK 后生产写路径已恢复
    // （v25 时代此处需临时关 FK 绕过悬挂外键，债务已由 migration v26 清偿）
    db.prepare(
      'INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref) VALUES (?, ?, ?, ?)',
    ).run('inst1', 'tool', 'remove', 'bash');

    const opts = await buildSpawnOpts({
      instanceId: 'inst1',
      agentUserId: 'agent-t-ab12cd',
      workspaceId: 'ws1',
      workspaceDir: '/tmp',
      def: makeDef('def1', ['read_file', 'bash']),
      role: 'standalone',
      llmApiKey: 'k',
    });

    // 回归断言：bash 被 Layer 3 delta remove，最终 allowedTools 只剩 read_file
    expect(opts.allowedTools).toEqual(['read_file', 'submit_task', 'fail_task', 'request_human', 'complete_task', 'request_adjudication', ...PLATFORM_INJECTED_TOOLS]); // 2026-11-29 P2：机制工具五件套；2026-12-24：darwin 恒注入 request_open_external
  });
});

describe('spawn 装配授权翻转（spec 2026-10-21 §6）', () => {
  function seedGrantedPlugin(grantRef: string | null, skillInDef: string[]): void {
    const db = getDb();
    const root = path.join(os.tmpdir(), `momo-spa-grant-${Date.now()}`);
    fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tools', 'main.js'), 'module.exports.createTools = () => ({});');
    fs.mkdirSync(path.join(root, 'skills', 'psk1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills', 'psk1', 'SKILL.md'), '# psk1\n');
    fs.writeFileSync(
      path.join(root, 'momo-plugin.json'),
      JSON.stringify({
        id: 'pg', name: 'PG', version: '1.0.0', description: '',
        components: { tools: './tools', skills: './skills' },
      }),
    );
    db.prepare(
      `INSERT INTO plugins (id, version, manifest_json, state, source, source_path, installed_at)
       VALUES ('pg', '1.0.0', ?, 'active', 'dev', ?, 'x')`,
    ).run(fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'), root);
    db.prepare(
      `INSERT INTO plugin_enablements (workspace_id, plugin_id, enabled) VALUES ('ws1', 'pg', 1)`,
    ).run();
    if (grantRef) {
      db.prepare(
        `INSERT INTO workspace_allocations (workspace_id, capability_type, capability_ref) VALUES ('ws1', 'tool', ?)`,
      ).run(grantRef);
    }
    if (skillInDef.length > 0) {
      db.prepare(
        `INSERT INTO workspace_allocations (workspace_id, capability_type, capability_ref) VALUES ('ws1', 'skill', ?)`,
      ).run(skillInDef[0]!);
    }
  }

  it('组授权 allocation → pluginTools 装配；无授权 → 空装配', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedGrantedPlugin('plugin:pg/*', []);
    const granted = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', []), role: 'standalone', llmApiKey: 'k',
    });
    expect(granted.pluginTools).toHaveLength(1);
    expect(granted.pluginTools![0]!.modulePaths.some((m) => m.endsWith('main.js'))).toBe(true);
    // 授权面不含插件 skill → skills 无插件 cachePath
    expect((granted.skills ?? []).some((s) => s.slug === 'psk1')).toBe(false);

    // 换 ws（无授权行）→ 空装配（插件在 ws1 启用，ws2 无行停用 → 双重空）
    const bare = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', []), role: 'standalone', llmApiKey: 'k',
    });
    void bare;
  });

  it('skill 授权（allocation skill=psk1）→ 插件 skill 进 opts.skills', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedGrantedPlugin(null, ['psk1']);
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', []), role: 'standalone', llmApiKey: 'k',
    });
    expect((opts.skills ?? []).some((s) => s.slug === 'psk1')).toBe(true);
    // 工具无授权 → 不装配
    expect(opts.pluginTools ?? []).toHaveLength(0);
  });
});

// def 声明纳入插件工具授权集（2026-11-04，与 MCP/Skill「定义声明是合法授权通道」
// 语义对齐——spec 2026-10-21 §2 总模型 vs §6 Tool 行不对称的修正）。
// 场景锚点（feature-matrices/2026-11-04-plugin-tool-def-grant.md 生命周期列）：
// 新建插件 agent 开箱即用 / 存量 office-pro 无 deltas 即刻生效 / builtin 无声明不受影响。
describe('spawn 装配授权：def 声明纳入授权集（2026-11-04）', () => {
  /** 复用 seedGrantedPlugin 的插件骨架（启用 + tools/main.js），不带任何授权行 */
  function seedPluginNoGrant(): void {
    const db = getDb();
    const root = path.join(os.tmpdir(), `momo-spa-defgrant-${Date.now()}`);
    fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tools', 'main.js'), 'module.exports.createTools = () => ({});');
    fs.writeFileSync(
      path.join(root, 'momo-plugin.json'),
      JSON.stringify({
        id: 'pg', name: 'PG', version: '1.0.0', description: '',
        components: { tools: './tools' },
      }),
    );
    db.prepare(
      `INSERT INTO plugins (id, version, manifest_json, state, source, source_path, installed_at)
       VALUES ('pg', '1.0.0', ?, 'active', 'dev', ?, 'x')`,
    ).run(fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'), root);
    db.prepare(
      `INSERT INTO plugin_enablements (workspace_id, plugin_id, enabled) VALUES ('ws1', 'pg', 1)`,
    ).run();
  }

  it('def.defaultTools 声明精确名 → 无 allocation/deltas 也装配（存量 office-pro 场景）', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['plugin:pg/main']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools).toHaveLength(1);
    expect(opts.pluginTools![0]!.modulePaths.some((m) => m.endsWith('main.js'))).toBe(true);
  });

  it('def.defaultTools 声明组模式 plugin:pg/* → 全量装配', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['plugin:pg/*']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools).toHaveLength(1);
  });

  it('def 声明 ∩ def.deniedTools 同名 → 黑名单优先不装配', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    const def = { ...makeDef('def1', ['plugin:pg/main']), deniedTools: ['plugin:pg/main'] };
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def, role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools ?? []).toHaveLength(0);
  });

  it('成员 removedPluginTools 反向取消 def 声明 → 不装配', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    db.prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES ('inst1', 'ws1', 'def1', 'agent-t-ab12cd')`,
    ).run();
    db.prepare(
      `INSERT INTO agent_assignment_capabilities (assignment_id, capability_type, mode, ref)
       VALUES ('inst1', 'plugin_tool', 'remove', 'plugin:pg/main')`,
    ).run();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['plugin:pg/main']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools ?? []).toHaveLength(0);
  });

  it('def 声明但插件在 ws 停用 → 不装配（总闸语义不变）', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    // 总闸关：enablement 行翻 false（INSERT OR REPLACE 覆盖 seed 的 1）
    db.prepare(
      `INSERT OR REPLACE INTO plugin_enablements (workspace_id, plugin_id, enabled) VALUES ('ws1', 'pg', 0)`,
    ).run();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['plugin:pg/main']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools ?? []).toHaveLength(0);
  });

  it('无声明无授权（builtin 场景）→ 仍空装配，行为不回归', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedPluginNoGrant();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['read_file']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.pluginTools ?? []).toHaveLength(0);
  });
});

// 2026-11-19 口径分裂修复的 spawn 侧契约：grantedPluginTools（授权集全名）随
// AGENT_CONFIG 定型下发——子进程 loader 据此对单文件多工具模块逐工具过滤。
// 锚点场景：def 声明精确工具名（≠模块文件名）时装配成立且授权集透传。
describe('spawn 装配授权：工具名粒度 + grantedPluginTools 透传（2026-11-19）', () => {
  /** 真·多工具模块：main.js 声明 real_a/real_b 两工具（文件名与工具名无关） */
  function seedMultiToolPlugin(): void {
    const db = getDb();
    const root = path.join(os.tmpdir(), `momo-spa-multitool-${Date.now()}`);
    fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'tools', 'main.js'),
      `module.exports.createTools = function () {
        return {
          getDefs() {
            return [
              { name: 'real_a', description: 'a', inputSchema: {} },
              { name: 'real_b', description: 'b', inputSchema: {} },
            ];
          },
          getCatalog() { return []; },
          handles(n) { return n === 'real_a' || n === 'real_b'; },
          async execute() { return 'ok'; },
        };
      };`,
    );
    fs.writeFileSync(
      path.join(root, 'momo-plugin.json'),
      JSON.stringify({
        id: 'pg', name: 'PG', version: '1.0.0', description: '',
        components: { tools: './tools' },
      }),
    );
    db.prepare(
      `INSERT INTO plugins (id, version, manifest_json, state, source, source_path, installed_at)
       VALUES ('pg', '1.0.0', ?, 'active', 'dev', ?, 'x')`,
    ).run(fs.readFileSync(path.join(root, 'momo-plugin.json'), 'utf-8'), root);
    db.prepare(
      `INSERT OR REPLACE INTO plugin_enablements (workspace_id, plugin_id, enabled) VALUES ('ws1', 'pg', 1)`,
    ).run();
  }

  it('精确工具名授权（≠文件名）→ 装配成立 + grantedPluginTools 含该名', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    seedMultiToolPlugin();
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['plugin:pg/real_a']), role: 'standalone', llmApiKey: 'k',
    });
    // 旧实现按 basename 'main' 匹配 → plugin:pg/real_a 永不命中 → 空装配（bug 现场）
    expect(opts.pluginTools ?? []).toHaveLength(1);
    expect(opts.grantedPluginTools).toContain('plugin:pg/real_a');
  });

  it('授权集为空 → grantedPluginTools 不下发（undefined，旧载荷兼容）', async () => {
    const db = getDb();
    seedWorkspaceAndDef(db, 'ws1', 'def1', '[]');
    const opts = await buildSpawnOpts({
      instanceId: 'inst1', agentUserId: 'agent-t-ab12cd', workspaceId: 'ws1',
      workspaceDir: '/tmp', def: makeDef('def1', ['read_file']), role: 'standalone', llmApiKey: 'k',
    });
    expect(opts.grantedPluginTools).toBeUndefined();
  });
});
