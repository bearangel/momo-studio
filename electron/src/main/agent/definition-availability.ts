// electron/src/main/agent/definition-availability.ts
//
// 插件智能体可用性判定（计划 2026-12-05-plugin-master-switch-agents Task 1；设计
// docs/specs/2026-12-05-plugin-master-switch-agents-design.md §3.2 契约 / §3.4 判定）。
//
// 取舍一句话：「插件在工作空间里停用 = 它自带的智能体在这个工作空间不可用，每次现算、
// 不落第二份状态」。
//
// 设计要点：
//   - 主进程里「插件智能体在这个工作空间能不能用」只在本模块判：读 plugin_enablements
//     （经 plugin/registry 的 isPluginEnabled——启停的唯一读口），不缓存、不加列。
//     行映射（agent-queries）、会话成员（im/session-ops）、各动作入口都从这里取判定，
//     不另写一份
//   - 依据是定义 id 的形状：插件 agent 的 id 由 plugin/agent-sync 落成 plugin:<pluginId>:<slug>
//     （插件 id 的白名单不含冒号，取第二段无歧义）。不以 plugin: 开头的定义
//     （builtin / custom / marketplace）恒可用，且**不触库**
//   - 以 plugin: 开头但插件对不上（插件已卸载、解析不出插件 id）同样算不可用——
//     isPluginEnabled 查不到启停行就是停用。宁可拒之过严，不给「前缀像插件、插件却对不上」
//     的定义留绕过总闸的缝
//   - memberUnavailableReason 是按成员实例判的入口：成员行不存在 → null；成员表不存在
//     （只出现在没跑迁移的测试库）→ null；其余读库错误照常抛。库本身打不开时「表在不在」
//     无从判断，按真实故障抛出（先例：runtime-roles.ts 的 tasksTablePresent）
//   - 叶子模块：只依赖 plugin/registry 与 storage/db，不得反向依赖 agent 域的其他模块
//     （agent-queries 要从这里取判定来映射成员行）
import { isPluginEnabled } from '../plugin/registry';
import { getDb } from '../storage/db';

/** 智能体不可用的原因。目前只有一种：所属插件在本工作空间已停用。 */
export type AgentUnavailableReason = 'plugin_disabled';

/** 拉起一个不可用的智能体时抛出；调用方按 message 提示用户，按 reason 分流。 */
export class AgentUnavailableError extends Error {
  readonly reason: 'plugin_disabled';

  constructor(message: string) {
    super(message);
    this.name = 'AgentUnavailableError';
    this.reason = 'plugin_disabled';
  }
}

/** 插件 agent 定义 id 的前缀（落库形状见 plugin/agent-sync.ts） */
const PLUGIN_DEF_PREFIX = 'plugin:';

/**
 * 定义所属的插件 id；非插件定义返回 null。
 * 以 plugin: 开头就算插件定义——后面解析不出插件 id 时返回空串（而不是 null），
 * 让它继续走停用判定、被判不可用。
 */
export function pluginIdOfAgentDef(defId: string): string | null {
  if (!defId.startsWith(PLUGIN_DEF_PREFIX)) return null;
  return defId.split(':')[1] ?? '';
}

/**
 * 定义在该工作空间是否可用：可用返回 null，不可用返回原因。
 * 非插件定义恒可用且不触库；插件定义每次现读启停表。
 */
export function agentUnavailableReason(defId: string, workspaceId: string): AgentUnavailableReason | null {
  const pluginId = pluginIdOfAgentDef(defId);
  if (pluginId === null) return null;
  return isPluginEnabled(pluginId, workspaceId) ? null : 'plugin_disabled';
}

/**
 * 按成员实例判可用性（成员行带着定义 id 与所在工作空间）：成员行不存在返回 null，
 * 成员表不存在（没跑迁移的测试库）也返回 null，其余读库错误照常抛。
 * 直接查成员表而不经 agent-queries 的 getMemberByInstanceId——那个模块反过来依赖本模块
 * 来映射成员行，且它 JOIN agent_definitions，定义行缺失时查不到成员。
 */
export function memberUnavailableReason(instanceId: string): AgentUnavailableReason | null {
  try {
    const row = getDb()
      .prepare('SELECT agent_definition_id, workspace_id FROM workspace_agent_members WHERE instance_id = ?')
      .get(instanceId) as { agent_definition_id: string; workspace_id: string } | undefined;
    if (row === undefined) return null;
    return agentUnavailableReason(row.agent_definition_id, row.workspace_id);
  } catch (err) {
    // 成员表不存在只出现在没跑迁移的测试环境——静默返回 null；生产里迁移先于一切读库，
    // 读库失败一律原样抛出，不吞
    if (!membersTablePresent()) return null;
    throw err;
  }
}

/**
 * 拉起前的断言：定义在该工作空间不可用就抛 AgentUnavailableError，可用则什么都不做。
 * displayName 是给用户看的名字（一般是 agent 定义的名字）；缺省写「该智能体」。
 */
export function assertAgentDefAvailable(defId: string, workspaceId: string, displayName?: string): void {
  if (agentUnavailableReason(defId, workspaceId) === null) return;
  throw new AgentUnavailableError(`无法启动「${displayName ?? '该智能体'}」：所属插件在本工作空间已停用`);
}

/** 成员表是否存在（sqlite_master 元数据）。库本身打不开（getDb 抛错）时无从判断——返回 true：
 *  「表不存在的静默」只认 sqlite_master 明确说没有表；库打不开在生产里只会是真实故障，要抛出 */
function membersTablePresent(): boolean {
  try {
    return (
      getDb()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_agent_members'")
        .get() !== undefined
    );
  } catch {
    return true;
  }
}
