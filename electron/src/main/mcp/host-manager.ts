// electron/src/main/mcp/host-manager.ts
//
// workspace 级 MCP 进程池。包装 T4 的 McpClient（stdio）与 HttpMcpClient
// （streamable_http 远程），让同一 workspace 内的多个 agent 共用同一组 MCP
// 客户端实例，避免重复 spawn / 握手带来的资源浪费与开销。
//
// 设计要点：
//   - 池的 key = `${workspaceId}:${mcpName}`，天然隔离不同 workspace。
//   - getOrStartMcp 命中已连接的实例则直接复用；否则按 config.transport 分流
//     创建客户端（stdio 新起子进程并完成 initialize 握手；remote 发 HTTP 握手）。
//   - stopAllMcpForWorkspace 用于 workspace 销毁时统一回收该 workspace 的全部 MCP 实例。
//   - MCP server 定义持久化在 SQLite（mcp_definitions 表），通过 name 唯一索引读取。

import { McpClient } from './client';
import { HttpMcpClient, McpHttpError } from './http-client';
import { getDb } from '../storage/db';
import { expandMcpTemplate, mcpConfigHasPlaceholder } from './template-expand';
import { logger } from '../logger';
import { OAuthFailure } from '../oauth/types';
// T4 桥侧守卫：插件启停解析（叶子方向——registry 只依赖 fs/db/types，不回指 mcp/*，
// 无模块环；启用行缺失 = 停用的 scoped 语义与 spawn 侧 filterDisabledPluginMcps 同源）
import { isPluginEnabled } from '../plugin/registry';
import type {
  McpServerConfig,
  McpToolInfo,
  McpToolCallOutcome,
  RegisteredMcp,
  McpConfigSchema,
  McpEntryUpdateInput,
} from './types';

/** mcp_definitions 表的一行原始结构（getMcpConfig / listRegistered 读取时做类型断言用） */
interface McpDefinitionRow {
  id: string;
  name: string;
  version: string;
  transport: string;
  command: string;
  args: string;
  env: string;
  url: string | null;
  headers_json: string | null;
  cwd: string | null;
  config_schema: string;
  source: string;
  plugin_id?: string | null;
  installed_at: string;
  enabled: number;
  oauth_connection_id: string | null;
  oauth_env_var: string | null;
}

/** transport 合法值集合——白名单外的行值（历史脏数据/未知形态）一律回退 'stdio' */
const TRANSPORT_VALUES: ReadonlySet<string> = new Set(['stdio', 'streamable_http']);

function normalizeTransport(raw: string): 'stdio' | 'streamable_http' {
  return TRANSPORT_VALUES.has(raw) ? (raw as 'stdio' | 'streamable_http') : 'stdio';
}

/** headers_json 列解析：NULL/空串 → undefined；坏 JSON 或合法 JSON 但非
 *  plain object（数组/字符串/数字等）→ warn + undefined（脏数据不炸读取链路）。
 *  warn 不带原始值——该列可能含 Authorization token，不落日志。 */
function parseHeadersJson(
  raw: string | null,
  name: string,
): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      logger.warn('mcp_definitions.headers_json 非 JSON object，已忽略该列', { name });
      return undefined;
    }
    return parsed as Record<string, string>;
  } catch {
    logger.warn('mcp_definitions.headers_json 非法 JSON，已忽略该列', { name });
    return undefined;
  }
}

/** config_schema 列解析：NULL/空串/空对象 '{}'（NOT NULL DEFAULT 兜底值）→ undefined；
 *  坏 JSON 或合法 JSON 但非 plain object（数组/字符串/数字等）→ warn + undefined
 *  （脏数据不炸读取链路，与 parseHeadersJson 同模式）。 */
function parseConfigSchema(
  raw: string | null,
  name: string,
): McpConfigSchema | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      logger.warn('mcp_definitions.config_schema 非 JSON object，已忽略该列', { name });
      return undefined;
    }
    // '{}' = 无 schema（缺省兜底值，读取侧还原缺省语义）
    if (Object.keys(parsed).length === 0) return undefined;
    return parsed as McpConfigSchema;
  } catch {
    logger.warn('mcp_definitions.config_schema 非法 JSON，已忽略该列', { name });
    return undefined;
  }
}

/** mcp_definitions 行 → RegisteredMcp（getMcpConfig / listRegistered 共用映射，
 *  两处读回的二态语义保持一致）。 */
function rowToRegistered(row: McpDefinitionRow): RegisteredMcp {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    transport: normalizeTransport(row.transport),
    command: row.command,
    args: JSON.parse(row.args) as string[],
    env: (JSON.parse(row.env) as Record<string, string>) ?? {},
    url: row.url ?? undefined,
    headers: parseHeadersJson(row.headers_json, row.name),
    cwd: row.cwd ?? undefined,
    configSchema: parseConfigSchema(row.config_schema, row.name),
    source: row.source as RegisteredMcp['source'],
    pluginId: row.plugin_id ?? undefined,
    installedAt: row.installed_at,
    enabled: row.enabled !== 0,
    oauthConnectionId: row.oauth_connection_id ?? undefined,
    oauthEnvVar: row.oauth_env_var ?? undefined,
  };
}

/** 池内客户端联合类型。两种传输同表面（isConnected / connect / listTools /
 *  callTool / disconnect），仅 callTool 返回形态不同：stdio 返回 McpToolResult
 *  （由 callMcpTool 统一提取文本），remote 已返回提取后的 text 字符串。 */
type PooledMcpClient = McpClient | HttpMcpClient;

// 按 workspace 分组的 MCP 客户端池。
// 存 Promise 而非客户端实例：并发调用 getOrStartMcp 时共享同一个
// in-flight Promise，避免重复 spawn 同一个 MCP server。
// key = `${workspaceId}:${mcpName}`
const pool = new Map<string, Promise<PooledMcpClient>>();

function poolKey(workspaceId: string, mcpName: string): string {
  return `${workspaceId}:${mcpName}`;
}

/**
 * MCP 按需启动守卫（修复波 M5 抽取，原 getOrStartMcp 内联两段）：① 组⑤启停
 * 防线——禁用的 MCP 拒绝；② T4 插件守卫——停用插件（含启用行缺失的 scoped
 * 语义）来源的 MCP 拒绝。getOrStartMcp（仓库里 MCP 按需启动的唯一入口）与
 * callMcpTool / listMcpTools 的池 hit 分支共用：清池/驱逐是尽力回收，守卫兜底
 * 「启停后、清池前」的竞态窗口，池内残活连接不再绕过启停态。
 */
function assertMcpStartAllowed(workspaceId: string, config: McpServerConfig): void {
  // 组⑤启停防线：禁用的 MCP 拒绝拉起（覆盖 mcp:start / spawner 桥 / callTool 池
  // miss 重启全部路径——它们都以 DB 行 config 进入本函数）
  if (config.enabled === false) {
    throw new Error(`MCP ${config.name} 已禁用，请到资源库启用`);
  }
  // T4 插件守卫（池内换芯设计附录 A「停用插件的桥侧守卫未做」收口）：插件来源的
  // MCP 在该工作空间已停用（含启用行缺失的 scoped 语义）→ 拒绝拉起。本函数是仓库
  // 里 MCP 按需启动的唯一入口，三条路径全覆盖：① mcp:start IPC；② spawner 桥
  // （runtime-spawner 的 mcp:listTools / mcp:callTool 预启动）；③ callMcpTool 池
  // miss 重启——全部以 DB 行 config 进入这里。守卫之后，停用/重载改池内重配置
  // （不再停机重建）也依然封死「旧代际在跑回合带着停用插件的 mcpNames 快照经子
  // 进程按需拉起复活已停用 MCP」的路。非插件来源与启用插件的 MCP 行为不变。
  if (
    config.source === 'plugin' &&
    config.pluginId &&
    !isPluginEnabled(config.pluginId, workspaceId)
  ) {
    throw new Error(`MCP ${config.name} 所属插件在本工作空间已停用，请到插件页启用`);
  }
}

/**
 * 启动或复用某 workspace 内指定 MCP server 的客户端实例。
 * 同一 workspace + 同一 mcpName 只持有一个客户端（进程/连接复用）。
 * 按 config.transport 分流：stdio（缺省）→ McpClient 子进程；
 * streamable_http → HttpMcpClient 远程连接。
 *
 * 并发防护：pool 存的是 in-flight Promise。多个调用同时到达时，第一个写入 Promise
 * 后其余调用 await 同一 Promise，只 spawn 一次。若已存在但已断开（子进程退出）或上次
 * 启动失败，则重新建立连接。
 */
export async function getOrStartMcp(
  workspaceId: string,
  config: McpServerConfig,
): Promise<PooledMcpClient> {
  assertMcpStartAllowed(workspaceId, config);
  const key = poolKey(workspaceId, config.name);
  const existing = pool.get(key);
  if (existing) {
    try {
      const client = await existing;
      if (client.isConnected) return client;
    } catch {
      // 上次启动失败，落到下方重新启动
    }
  }
  // in-flight Promise：并发调用共享，只 spawn 一次
  const promise = (async (): Promise<PooledMcpClient> => {
    // 引擎整合 T3（spec §4.3）：插件 MCP 模板 spawn 期按工作空间展开——
    // per-ws config 各自生效；展开后参数与池内旧实例不同（如用户改了
    // workspaceRoot）→ 先回收旧进程再起新，杜绝 stale root
    let effective = config;
    if (config.source === 'plugin' && config.pluginId && mcpConfigHasPlaceholder(config)) {
      const expanded = await expandMcpTemplate(config, workspaceId);
      effective = { ...config, ...expanded };
    }
    // OAuth 注入（spec §9.2）：解析器由 oauth 域注入；未绑定连接时零开销
    if (effective.oauthConnectionId && authResolver) {
      const withAuth = await authResolver(effective);
      if (withAuth) effective = withAuth;
    }
    const client =
      (effective.transport ?? 'stdio') === 'streamable_http'
        ? new HttpMcpClient(effective)
        : new McpClient(effective);
    // 401/403 → OAuth 语义错误（已绑定=连接失效；未绑定=提示可授权）
    try {
      await client.connect();
    } catch (err) {
      if (err instanceof McpHttpError && (err.status === 401 || err.status === 403)) {
        pool.delete(key);
        void client.disconnect().catch(() => undefined);
        if (effective.oauthConnectionId) {
          throw new OAuthFailure(
            'needs_reauth',
            `MCP ${config.name} 的授权已失效，请重新授权`,
            effective.oauthConnectionId,
            err.wwwAuthenticate ?? undefined,
          );
        }
        throw new OAuthFailure(
          'needs_reauth',
          `MCP ${config.name} 需要授权（HTTP ${err.status}）`,
          undefined,
          err.wwwAuthenticate ?? undefined,
        );
      }
      throw err;
    }
    logger.info('MCP server 已启动', { workspaceId, name: config.name });
    return client;
  })();
  pool.set(key, promise);
  return promise;
}

/** 列出某 workspace 内已启动 MCP server 暴露的工具。未启动会抛错。 */
export async function listMcpTools(workspaceId: string, mcpName: string): Promise<McpToolInfo[]> {
  const key = poolKey(workspaceId, mcpName);
  const promise = pool.get(key);
  if (!promise) throw new Error(`MCP ${mcpName} 未启动`);
  // 修复波 M5：池 hit 同样过启动守卫——停用/停插件后的池内残活连接不再绕过
  // 启停态（清池是尽力回收，守卫兜底竞态窗口）。DB 行已删则无从判起，照旧放行
  //（删除路径自有池驱逐；守卫不新增「删行未清池」的失败面）。
  const config = getMcpConfig(mcpName);
  if (config) assertMcpStartAllowed(workspaceId, config);
  const client = await promise;
  if (!client.isConnected) throw new Error(`MCP ${mcpName} 未启动`);
  return client.listTools();
}

/**
 * 调用某 workspace 内已启动 MCP server 的指定工具。
 * 返回 McpToolCallOutcome { text, isError }——text 是 content 中 text 段拼接结果
 * （\n 连接），isError 透传 MCP 规范的失败标位。isError 用于：
 *   - 子进程 runtime-entry 决定 tool_call_result chunk success 字段（审计红线）
 *   - UI / 账本区分失败调用与成功调用
 *
 * 两端 client 统一返回原始 McpToolResult——提取逻辑收敛在本函数一处。
 * P2 修复：池未启动时惰性填充（与 spawner 桥 ensureMcpStarted 同款），原
 * 行为是「未启动抛错」——直接调用方（renderer IPC handler / 测试）不需要
 * 预先 listTools 触发。
 */
export async function callMcpTool(
  workspaceId: string,
  mcpName: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<McpToolCallOutcome> {
  const key = poolKey(workspaceId, mcpName);
  let promise = pool.get(key);
  if (!promise) {
    const config = getMcpConfig(mcpName);
    if (!config) throw new Error(`MCP ${mcpName} 未注册`);
    promise = getOrStartMcp(workspaceId, config);
    pool.set(key, promise);
  } else {
    // 修复波 M5：池 hit 同样过启动守卫（listMcpTools 同款——残活连接不绕过
    // 启停态；行已删则照旧放行，见 listMcpTools 注释）
    const config = getMcpConfig(mcpName);
    if (config) assertMcpStartAllowed(workspaceId, config);
  }
  const client = await promise;
  if (!client.isConnected) throw new Error(`MCP ${mcpName} 未启动`);
  const result = await client.callTool(toolName, args);
  return {
    text: (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n'),
    isError: result.isError === true,
  };
}

/** 停止并移除某 workspace 内的指定 MCP server 实例。未启动则静默跳过。 */
/** 按 server 名回收全部工作空间的池实例（引擎整合 T3：插件 config 变更后，
 *  模板展开参数随配置变化——setConfig 联动调用，杜绝复用 stale 参数旧进程。
 *  名下无实例时 no-op。 */
export function invalidateMcpByName(mcpName: string): void {
  for (const key of [...pool.keys()]) {
    if (!key.endsWith(`:${mcpName}`)) continue;
    const entry = pool.get(key);
    pool.delete(key);
    if (!entry) continue;
    void entry
      .then((client) => client.disconnect())
      .catch(() => undefined); // 启动失败/已退出的 promise await 会抛错，忽略
  }
}

export async function stopMcp(workspaceId: string, mcpName: string): Promise<void> {
  const key = poolKey(workspaceId, mcpName);
  const promise = pool.get(key);
  pool.delete(key);
  if (!promise) return;
  // 先从池中删除，再 await disconnect；启动失败/已退出的 promise await 会抛错，忽略
  try {
    const client = await promise;
    await client.disconnect();
  } catch {
    // 启动失败或进程已退出，无需 disconnect
  }
}

/**
 * 停止某 workspace 名下的全部 MCP server 实例。
 * workspace 销毁时调用，确保子进程不会泄漏。
 * 并发 disconnect 各实例以加快回收；单实例失败不影响其余。
 */
export async function stopAllMcpForWorkspace(workspaceId: string): Promise<void> {
  const toStop: string[] = [];
  for (const key of pool.keys()) {
    if (key.startsWith(`${workspaceId}:`)) toStop.push(key);
  }
  // 先收集并删除全部 key，再并发 await+disconnect（避免边遍历边改 Map）
  const promises = toStop.map((key) => {
    const p = pool.get(key);
    pool.delete(key);
    return p;
  });
  await Promise.all(
    promises.map(async (p) => {
      if (!p) return;
      try {
        const client = await p;
        await client.disconnect();
      } catch {
        // 启动失败或进程已退出，忽略
      }
    }),
  );
}

/**
 * P2.2：按名字驱逐全部 workspace 的池连接（编辑生效用；下回合 getOrStartMcp
 * 用库里的新定义重建连接）。与 stopAllMcpForWorkspace 的差别：按 mcpName 跨
 * workspace 匹配（编辑是全局定义变更，所有 workspace 的旧连接一律失效）。
 * 并发 disconnect 各实例；启动失败态（rejected promise）或 disconnect 失败
 * 吞掉——驱逐是尽力回收，不阻塞编辑主流程。
 */
export async function evictMcpByName(name: string): Promise<void> {
  const keys = [...pool.keys()].filter((k) => k.endsWith(`:${name}`));
  // 先收集并删除全部 key，再并发 await+disconnect（避免边遍历边改 Map）
  const promises = keys.map((k) => {
    const p = pool.get(k);
    pool.delete(k);
    return p;
  });
  await Promise.all(
    promises.map(async (p) => {
      if (!p) return;
      try {
        const client = await p;
        await client.disconnect();
      } catch {
        // 启动失败或进程已退出，无需 disconnect
      }
    }),
  );
}

/** 从 SQLite 读取已注册的 MCP server 定义（按 name 查找）。不存在返回 null。 */
export function getMcpConfig(mcpName: string): McpServerConfig | null {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT id, name, version, transport, command, args, env, url, headers_json, cwd, config_schema, source, plugin_id, installed_at, enabled, oauth_connection_id, oauth_env_var FROM mcp_definitions WHERE name = ?',
    )
    .get(mcpName) as McpDefinitionRow | undefined;
  if (!row) return null;
  return rowToRegistered(row);
}

/**
 * 远程 MCP url 允许的 scheme：https（推荐）与 http（自建/本地测试场景）。
 * http 的凭证明文风险由 renderer 表单/导入弹窗告警提示，主进程不阻断；
 * 其余 scheme（ftp://、空串、缺 url）一律拒绝。注册/编辑链共用本单点。
 */
export function isAllowedRemoteUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

/**
 * 注册（或覆盖）一条 MCP server 定义到 SQLite。二态：
 *   - stdio（缺省）：command/args/env 启动子进程
 *   - streamable_http：url（http/https，见 isAllowedRemoteUrl）+ headers
 *     远程连接，command 写空串占位（DB 列 NOT NULL，migration 038 不重建表），
 *     url/headers_json 仅 remote 形态落值。
 * name 唯一冲突时整体替换。source 缺省按 'marketplace' 写入（与 DB 列默认值一致），
 * installed_at 由 DB 默认值填充。覆盖同名行时保留 oauth_client_json（用户级 OAuth 设置）；
 * 同一个插件的覆盖（保存配置 / 重载 / 更新插件后的重新同步）额外保留 OAuth 绑定两列
 * （oauth_connection_id / oauth_env_var）与启停开关（enabled）；其它覆盖安装维持现状
 * （migration 053：enabled 回默认 1；绑定两列沿用既有行为回 NULL）。
 */
export function registerMcpDefinition(config: McpServerConfig): void {
  const transport = config.transport ?? 'stdio';
  if (transport === 'streamable_http' && !isAllowedRemoteUrl(config.url ?? '')) {
    throw new Error(`远程 MCP ${config.name} 注册失败：url 必须以 http:// 或 https:// 开头`);
  }
  const db = getDb();
  // INSERT OR REPLACE 是整行替换：oauth_client_json 无条件读出旧行原值写回（没有旧行写
  // NULL）；三列用户级状态（oauth_connection_id / oauth_env_var / enabled）仅在旧行与新
  // 配置是同一个插件（plugin_id 相同）时原值写回——保存插件配置 / 重载 / 更新插件后的
  // 重新同步不冲掉用户状态；不同插件同名 MCP 的覆盖不继承前任的绑定与启停；其它覆盖
  // 安装维持现状（migration 053：enabled 回默认 1；绑定两列沿用既有行为回 NULL）。
  const prev = db
    .prepare(
      'SELECT oauth_client_json, oauth_connection_id, oauth_env_var, enabled, source, plugin_id FROM mcp_definitions WHERE name = ?',
    )
    .get(config.name) as
    | {
        oauth_client_json: string | null;
        oauth_connection_id: string | null;
        oauth_env_var: string | null;
        enabled: number;
        source: string;
        plugin_id: string | null;
      }
    | undefined;
  const keepUserState =
    config.source === 'plugin' &&
    prev?.source === 'plugin' &&
    prev.plugin_id === (config.pluginId ?? null);
  db.prepare(
    `INSERT OR REPLACE INTO mcp_definitions
       (id, name, version, transport, command, args, env, source, url, headers_json, cwd, config_schema, plugin_id, oauth_client_json, oauth_connection_id, oauth_env_var, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    config.id,
    config.name,
    config.version,
    transport,
    transport === 'streamable_http' && !config.command ? '' : config.command,
    JSON.stringify(config.args),
    JSON.stringify(config.env ?? {}),
    config.source ?? 'marketplace',
    transport === 'streamable_http' ? (config.url ?? null) : null,
    transport === 'streamable_http' ? JSON.stringify(config.headers ?? {}) : null,
    config.cwd ?? null,
    JSON.stringify(config.configSchema ?? {}),
    config.pluginId ?? null,
    prev?.oauth_client_json ?? null,
    keepUserState ? (prev?.oauth_connection_id ?? null) : null,
    keepUserState ? (prev?.oauth_env_var ?? null) : null,
    keepUserState ? (prev?.enabled ?? 1) : 1,
  );
  logger.info('MCP 定义已注册', {
    name: config.name,
    transport,
    source: config.source ?? 'marketplace',
  });
}

/**
 * P2.2：编辑已装远程 MCP 定义（专用 UPDATE——保 id/installed_at，不走
 * INSERT OR REPLACE 换行；Task 4 resource 层编辑服务消费）。仅限
 * streamable_http 条目；url scheme 校验与注册同构（isAllowedRemoteUrl）；configSchema
 * 缺省时保留原列值（表单未动 schema 就不覆盖）。
 */
export function updateRemoteMcpDefinition(
  name: string,
  url: string,
  headers: Record<string, string>,
  configSchema?: McpConfigSchema,
): void {
  if (!isAllowedRemoteUrl(url)) {
    throw new Error(`远程 MCP ${name} 配置更新失败：url 必须以 http:// 或 https:// 开头`);
  }
  const db = getDb();
  const row = db
    .prepare('SELECT transport, config_schema FROM mcp_definitions WHERE name = ?')
    .get(name) as { transport: string; config_schema: string } | undefined;
  if (!row) throw new Error(`MCP ${name} 未注册`);
  if (normalizeTransport(row.transport) !== 'streamable_http') {
    throw new Error(`MCP ${name} 不是远程条目，不支持配置编辑`);
  }
  const schemaJson =
    configSchema !== undefined ? JSON.stringify(configSchema) : row.config_schema || '{}';
  db.prepare(
    'UPDATE mcp_definitions SET url = ?, headers_json = ?, config_schema = ? WHERE name = ?',
  ).run(url, JSON.stringify(headers), schemaJson, name);
  logger.info('MCP 定义配置已更新', { name }); // 不打 url/headers（含 key）
}

/**
 * P2.5：全字段编辑 UPDATE（保 id/source/installed_at/config_schema——与
 * registerMcpDefinition 的 INSERT OR REPLACE 整行覆盖语义不同）。字段组装/
 * url scheme 校验与注册同构（isAllowedRemoteUrl）；池驱逐由服务层（mcp-config.updateMcpEntry）负责。
 */
export function updateMcpEntryDefinition(
  name: string,
  config: McpEntryUpdateInput,
): boolean {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT id, transport, command, args, env, url, headers_json, cwd FROM mcp_definitions WHERE name = ?',
    )
    .get(name) as
    | {
        id: string;
        transport: string;
        command: string;
        args: string;
        env: string;
        url: string | null;
        headers_json: string | null;
        cwd: string | null;
      }
    | undefined;
  if (!row) throw new Error(`MCP ${name} 未注册`);
  const transport = config.transport ?? 'stdio';
  if (transport === 'streamable_http' && !isAllowedRemoteUrl(config.url ?? '')) {
    throw new Error(`远程 MCP ${name} 更新失败：url 必须以 http:// 或 https:// 开头`);
  }
  // 与 UPDATE 写入值同构的规范化元组（比对口径 = 写入口径，杜绝归一化漂移）
  const command = transport === 'streamable_http' && !config.command ? '' : config.command;
  const args = JSON.stringify(config.args ?? []);
  const env = JSON.stringify(config.env ?? {});
  const url = transport === 'streamable_http' ? (config.url ?? null) : null;
  const headersJson = transport === 'streamable_http' ? JSON.stringify(config.headers ?? {}) : null;
  const cwd = config.cwd ?? null;
  // 连接相关字段未变 → 告知服务层跳过池驱逐（保存即秒回池内活实例，
  // 不付 DNS+TLS+握手 1-2s 重连；version 不影响连接，不参与比对）
  const connectionUnchanged =
    row.transport === transport &&
    row.command === command &&
    row.args === args &&
    row.env === env &&
    row.url === url &&
    row.headers_json === headersJson &&
    row.cwd === cwd;
  db.prepare(
    `UPDATE mcp_definitions SET version = ?, transport = ?, command = ?, args = ?, env = ?, url = ?, headers_json = ?, cwd = ? WHERE name = ?`,
  ).run(
    config.version ?? '1.0.0',
    transport,
    command,
    args,
    env,
    url,
    headersJson,
    cwd,
    name,
  );
  logger.info('MCP 定义已编辑', { name, transport, connectionUnchanged }); // 不打 url/headers（含 key）
  return !connectionUnchanged;
}

/**
 * v1.6：列出所有已注册 MCP（含 source 区分），按 installed_at 倒序（最新优先）。
 * DB 列 source / installed_at / transport 均为 NOT NULL DEFAULT，故返回项这三个字段必填。
 */
export function listRegistered(): RegisteredMcp[] {
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT id, name, version, transport, command, args, env, url, headers_json, cwd, config_schema, source, plugin_id, installed_at, enabled, oauth_connection_id, oauth_env_var FROM mcp_definitions ORDER BY installed_at DESC',
    )
    .all() as McpDefinitionRow[];
  return rows.map(rowToRegistered);
}

/**
 * 组⑤：启停开关写库（仅 UPDATE enabled 列；池驱逐由资源层服务编排——
 * host-manager 不做副作用编排，与 updateMcpEntryDefinition 同分层）。
 * 未注册抛中文错（调用方直接透传给 renderer）。
 */
export function setMcpEnabledDefinition(mcpName: string, enabled: boolean): void {
  const db = getDb();
  const info = db
    .prepare('UPDATE mcp_definitions SET enabled = ? WHERE name = ?')
    .run(enabled ? 1 : 0, mcpName);
  if (info.changes === 0) throw new Error(`MCP ${mcpName} 未注册`);
  logger.info('MCP 启停已更新', { name: mcpName, enabled });
}

/**
 * v1.6：删除已注册 MCP（按 name）。marketplace 装的不可删——提示用户走卸载按钮
 * （卸载会同步清理缓存目录与 installed_packages 记录，单纯删 mcp_definitions 行会留下孤儿）。
 * 不存在的 name 静默跳过（幂等）。
 */
export function deleteRegistered(name: string): void {
  const db = getDb();
  const row = db.prepare('SELECT source FROM mcp_definitions WHERE name = ?').get(name) as
    | { source: string }
    | undefined;
  if (!row) return;
  if (row.source === 'marketplace') {
    throw new Error(
      `MCP ${name} 是 marketplace 安装的，请用卸载按钮移除（卸载会同步清理缓存目录）`,
    );
  }
  // 删除统一走 deleteMcpDefinitionRow（marketplace 守卫留在本函数；删除钩子由它触发）
  deleteMcpDefinitionRow(name);
  logger.info('MCP 定义已删除', { name });
}

/**
 * OAuth 认证解析器（setter 反接，spec §9.2）。
 * host-manager 不 import oauth 业务模块——由 oauth/adapters/mcp.wireMcpOAuth()
 * 在 boot 时注入，避免 mcp ↔ oauth 循环依赖。
 */
type McpAuthResolver = (config: McpServerConfig) => Promise<McpServerConfig | null>;

let authResolver: McpAuthResolver | null = null;

export function setMcpAuthResolver(resolver: McpAuthResolver | null): void {
  authResolver = resolver;
}

/**
 * MCP 定义删除钩子（setter 反接，依赖方向同 setMcpAuthResolver）。
 * host-manager 不 import oauth 业务模块——由 oauth/adapters/mcp.wireMcpOAuth()
 * 在 boot 时注入（删除 mcp_definitions 行时清理该 MCP 的 OAuth 派生数据，
 * 如密钥环里的 client_secret），避免 mcp ↔ oauth 循环依赖。
 */
type McpDefinitionDeleteHook = (mcpName: string) => void;

let mcpDefinitionDeleteHook: McpDefinitionDeleteHook | null = null;

export function setMcpDefinitionDeleteHook(hook: ((mcpName: string) => void) | null): void {
  mcpDefinitionDeleteHook = hook;
}

/** 读 MCP 的 OAuth 设置块原文（oauth_client_json 列；NULL = 未设置）。名称不存在同样返回 null。 */
export function getMcpOAuthClientConfigJson(name: string): string | null {
  const row = getDb()
    .prepare('SELECT oauth_client_json FROM mcp_definitions WHERE name = ?')
    .get(name) as { oauth_client_json: string | null } | undefined;
  return row?.oauth_client_json ?? null;
}

/** 写 MCP 的 OAuth 设置块原文（整块替换；json=null 即清除）。未注册抛中文错（调用方直接透传给 renderer）。 */
export function setMcpOAuthClientConfigJson(name: string, json: string | null): void {
  const info = getDb()
    .prepare('UPDATE mcp_definitions SET oauth_client_json = ? WHERE name = ?')
    .run(json, name);
  if (info.changes === 0) throw new Error(`MCP ${name} 未注册`);
  logger.info('MCP OAuth 设置已更新', { name, set: json !== null }); // 不打 json（内容不落日志）
}

/**
 * 删 mcp_definitions 行（marketplace 守卫不在本函数——插件行 source='plugin'
 * 也要能删，守卫由 deleteRegistered 负责）。删除统一走这里：行存在（changes > 0）
 * 时同步调用删除钩子，钩子异常只 warn 不让删除失败；名称不存在静默跳过（幂等）。
 */
export function deleteMcpDefinitionRow(name: string): void {
  const info = getDb().prepare('DELETE FROM mcp_definitions WHERE name = ?').run(name);
  if (info.changes === 0) return;
  if (!mcpDefinitionDeleteHook) return;
  try {
    mcpDefinitionDeleteHook(name);
  } catch (err) {
    logger.warn('MCP 定义删除钩子执行失败（已忽略）', {
      name,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 写 OAuth 绑定（仅 UPDATE 两列；连接状态校验由 OAuth 服务层负责） */
export function setMcpOAuthBinding(
  mcpName: string,
  connectionId: string | null,
  envVar: string | null,
): void {
  const info = getDb()
    .prepare('UPDATE mcp_definitions SET oauth_connection_id = ?, oauth_env_var = ? WHERE name = ?')
    .run(connectionId, envVar, mcpName);
  if (info.changes === 0) throw new Error(`MCP ${mcpName} 未注册`);
  logger.info('MCP OAuth 绑定已更新', { name: mcpName, bound: connectionId !== null });
}

/** 按连接扇出驱逐：同一连接可能被多个 MCP、多个 workspace 引用 */
export async function evictMcpsByConnection(connectionId: string): Promise<string[]> {
  const rows = getDb()
    .prepare('SELECT name FROM mcp_definitions WHERE oauth_connection_id = ?')
    .all(connectionId) as Array<{ name: string }>;
  const names = rows.map((r) => r.name);
  await Promise.all(names.map((name) => evictMcpByName(name)));
  return names;
}
