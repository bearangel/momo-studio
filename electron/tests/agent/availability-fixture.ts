// electron/tests/agent/availability-fixture.ts
//
// 插件总闸的测试世界——共用夹具（计划 2026-12-05-plugin-master-switch-agents Task 1 建立，
// Task 3–T9 的主进程用例共用；设计 docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3）。
//
// setupAvailabilityWorld 种下的世界（每个用例一个全新的临时库）：
//   - 两个工作空间：ws-on（插件启用）/ ws-off（插件停用，落显式 enabled=0 行——与界面上
//     「停用」动作写的形状一致，走生产门面 setPluginEnabled）
//   - 一个插件 pg（plugins 行，经生产门面 upsertPlugin）；两个工作空间各一条启停行
//     （经生产门面 setPluginEnabled）
//   - 两个 agent 定义：plugin:pg:x（插件自带，名字 X）/ cust-y（自定义，名字 Y），模型都是 pid / m
//   - 三个成员：
//       inst-on   ∈ ws-on  插件智能体   → 可用
//       inst-off  ∈ ws-off 插件智能体   → 不可用（plugin_disabled）
//       inst-cust ∈ ws-off 自定义智能体 → 可用
//
// 用法：
//   beforeEach(() => { tmpRoot = setupAvailabilityWorld(); });
//   afterEach(() => { teardownAvailabilityWorld(tmpRoot); });
//
// 只往库里种行，不起任何运行时；要在别的文件的库里单种插件行 / 插件智能体时，用下面导出的
// seed 函数——seedPluginWithEnablement 写的是 ws-on / ws-off 的启停行，调它之前这两个工作空间
// 必须已在库里（plugin_enablements.workspace_id 有外键）。
//
// 测试文件有自己的工作空间 id 时（Task 7 起）：用 disablePluginIn(<该文件的 wsId>) 让插件 pg
// 在那个工作空间停用——不要求 ws-on / ws-off 在库里；之后要一个不可用的插件智能体成员，接着调
// seedPluginAgentDef() + seedMember(instanceId, <wsId>, AV.pluginDef)。
//
// 隔离口径（docs/dev/testing.md）：库一律落 AP_USER_DATA_DIR 指向的临时目录，经 paths.ts 的
// 解析函数取路径，不自己拼 ~/.momo-studio。本夹具不碰钥匙串（provider 行直 INSERT）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setPluginEnabled, upsertPlugin } from '../../src/main/plugin/registry';

/** 测试世界里的固定身份（id 都是字面量——失败信息里读得出是哪一个） */
export const AV = {
  pluginId: 'pg',
  wsOn: 'ws-on',
  wsOff: 'ws-off',
  pluginDef: 'plugin:pg:x',
  customDef: 'cust-y',
  instOn: 'inst-on',
  instOff: 'inst-off',
  instCust: 'inst-cust',
} as const;

/**
 * 建一个完整的测试世界，返回它的临时目录（调用方交给 teardownAvailabilityWorld）。
 * 设 env、跑迁移、种全部种子；库落在这个目录里，与用户真实库无关。
 */
export function setupAvailabilityWorld(): string {
  // 上个用例若没走到 teardown，连接还开着——先关掉，保证下面迁移落的是新目录里的新库
  closeDb();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-availability-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorkspaces([AV.wsOn, AV.wsOff]);
  seedProvider();
  seedPluginWithEnablement();
  seedPluginAgentDef();
  seedCustomDef();
  seedMember(AV.instOn, AV.wsOn, AV.pluginDef);
  seedMember(AV.instOff, AV.wsOff, AV.pluginDef);
  seedMember(AV.instCust, AV.wsOff, AV.customDef);
  return tmpRoot;
}

/** 拆掉测试世界：关库、删临时目录、清 env（关库幂等——用例里已经关过也无妨） */
export function teardownAvailabilityWorld(tmpRoot: string): void {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
}

/** 种工作空间行（只写 NOT NULL 的四列；directory_path 只是个不会落盘的占位路径） */
export function seedWorkspaces(ids: readonly string[]): void {
  const insert = getDb().prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)`,
  );
  const root = process.env.AP_USER_DATA_DIR ?? os.tmpdir();
  for (const id of ids) {
    insert.run(id, `WS-${id}`, path.join(root, id), '@owner:availability');
  }
}

/**
 * 种供应商行 pid（buildSpawnOpts 经 getProvider(def.modelProviderId) 必须命中）。
 * 直 INSERT 不走 createProvider——后者写钥匙串；api_key_ref 是 NOT NULL 列，必须显式给
 * （写法照 tests/agent/spawn-helpers-tools.test.ts）。
 */
export function seedProvider(): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers (id, name, base_url, api_key_ref, default_model, is_default)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('pid', 'Test', 'https://api.test.com', 'provider.pid.api_key', null, 0);
}

/**
 * 种插件 pg 与它的两条启停行：ws-on 启用、ws-off 停用。
 * 前置：ws-on / ws-off 的工作空间行已在库里（启停表对工作空间有外键）。
 */
export function seedPluginWithEnablement(): void {
  upsertPluginPg();
  setPluginEnabled(AV.pluginId, AV.wsOn, true);
  setPluginEnabled(AV.pluginId, AV.wsOff, false);
}

/**
 * 让插件 pg 在 workspaceId 停用（落显式 enabled=0 行，走生产门面 setPluginEnabled）——
 * 给「测试文件有自己的工作空间 id」的用例用，不动 ws-on / ws-off。
 * 前置：workspaceId 的工作空间行已在库里（启停表对工作空间有外键）。
 * 插件行不在时先落（启停表对 plugins 也有外键——只调 setPluginEnabled 不够）；已在则原样覆写。
 */
export function disablePluginIn(workspaceId: string): void {
  upsertPluginPg();
  setPluginEnabled(AV.pluginId, workspaceId, false);
}

/** 插件 pg 的注册行（经生产门面 upsertPlugin；重复调用只是覆写同一行） */
function upsertPluginPg(): void {
  upsertPlugin({
    id: AV.pluginId,
    version: '1.0.0',
    manifestJson: '{}',
    state: 'active',
    source: 'zip',
    sourcePath: null,
    installedAt: new Date().toISOString(),
  });
}

/** 种插件自带的 agent 定义（source='plugin'，模型 pid / m）；缺省 AV.pluginDef、名字 X */
export function seedPluginAgentDef(defId: string = AV.pluginDef, name: string = 'X'): void {
  insertAgentDef(defId, name, 'plugin');
}

/** 种自定义 agent 定义（source='custom'，模型 pid / m）；缺省 AV.customDef、名字 Y */
export function seedCustomDef(defId: string = AV.customDef, name: string = 'Y'): void {
  insertAgentDef(defId, name, 'custom');
}

/**
 * 种成员行。lastRunning 缺省 1——与列默认（last_running DEFAULT 1）及既有夹具
 * （tests/im/session-service.test.ts 的 seedMember）同一口径；要「从未启动」显式传 0。
 * agent_user_id 取生产形状 agent-<…>（agent-<slug>-<随机后缀> 的定值版），按 instanceId 派生保证唯一。
 */
export function seedMember(
  instanceId: string,
  wsId: string,
  defId: string,
  lastRunning?: number,
): void {
  getDb()
    .prepare(
      `INSERT INTO workspace_agent_members
         (instance_id, workspace_id, agent_definition_id, agent_user_id, last_running)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(instanceId, wsId, defId, `agent-${instanceId}`, lastRunning ?? 1);
}

/** agent_definitions 的 NOT NULL 列：id / name / slug / version / system_prompt / model_name；
 *  source 列虽有默认值仍显式写——来源是判定与清单排序的依据，不靠默认。 */
function insertAgentDef(defId: string, name: string, source: 'plugin' | 'custom'): void {
  getDb()
    .prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, system_prompt, model_name, source, model_provider_id)
       VALUES (?, ?, ?, '1', 'p', 'm', ?, 'pid')`,
    )
    .run(defId, name, name.toLowerCase(), source);
}
