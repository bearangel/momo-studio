// renderer/src/lib/remote-names.ts
//
// 镜像行发送者的显示解析（远端会话 · 步 1 任务 12，设计 §7.7「名字解析」）。
// 主进程投影器（electron/src/main/hub/remote-session-replicator.ts 的 remoteSenderOf）
// 把对端消息头命名空间化成两类 sender：
//   - agent 行：'remote-agent:<senderSlug ?? senderName ?? unknown>'
//   - 对端本机操作者行：'remote-operator:<nodeId ?? unknown>'
// 显示名与头像在这里单源解析——时间线（AgentReplyRow / MessageFrame）、任务进度条
// （TaskProgressButton 经 resolveBotName → useBotNameMap）共用，不各写一份。
//
// 解析规则（设计 §7.7）：
//   - 名字：先在 remote.agents 里按 slug、再按 name 匹配；命中后本地成员表里有同
//     slug 成员则用本地的名字（本机认识的成员名字优先于对端给的），否则用对端 name；
//     都不命中 → null（调用方回落 shortName——avatars.ts 对镜像前缀剥标签）
//   - 头像：命中后取本地同 slug 成员的 iconEmoji（本机认识的面孔优先）；本地没有
//     同 slug 成员 → null（调用方回落 avatarEmoji 的稳定哈希）
//   - operator 行：显示名 = remote.nodeName ?? shortNodeId(nodeId)；没有本地面孔
import type { AgentDefinition, SessionSummary, WorkspaceAgentMember } from '../ipc/types';
import { shortNodeId } from './remote-session';

/** 镜像 agent 行 sender 前缀（与 replicator 写入侧同串，剥前缀的 shortName 同约定） */
const AGENT_PREFIX = 'remote-agent:';
/** 对端本机操作者行 sender 前缀 */
const OPERATOR_PREFIX = 'remote-operator:';

/** 本地同 slug 成员的展示信息（localNameOfSlug 注入点的返回形状） */
export interface LocalMemberInfo {
  name: string;
  iconEmoji: string;
}

/**
 * 「本机同 slug 成员的展示信息」解析器的单源工厂（任务 13a 修复波小项 12——
 * useBotNameMap / useRemoteSenderAvatar / MembersPanel 远端分支三份闭包收敛成一份）。
 * 取法以 useBotNames 的为准：**按成员行迭代**，成员的定义 slug 命中即返回
 * { name: 定义名, iconEmoji: 成员 emoji }——多成员同 slug（不该发生：同工作空间
 * 同定义唯一）时取成员表序靠前的那位；MembersPanel 原来的取法是先按 slug 找定义
 * 再按定义找成员，收敛后行为对齐本工厂。
 */
export function makeLocalOfSlug(
  members: ReadonlyArray<WorkspaceAgentMember>,
  definitions: ReadonlyArray<AgentDefinition>,
): (slug: string) => LocalMemberInfo | null {
  const defById = new Map(definitions.map((d) => [d.id, d]));
  return (slug: string): LocalMemberInfo | null => {
    for (const member of members) {
      const def = defById.get(member.agentDefinitionId);
      if (def !== undefined && def.slug === slug) {
        return { name: def.name, iconEmoji: member.iconEmoji };
      }
    }
    return null;
  };
}

/** 是否镜像行发送者（remote-agent: / remote-operator: 前缀） */
export function isRemoteSender(sender: string): boolean {
  return sender.startsWith(AGENT_PREFIX) || sender.startsWith(OPERATOR_PREFIX);
}

/** 'remote-agent:<x>' 的标签段（slug / name / unknown 原样，空段 → null）；非 agent 行 → null */
function remoteAgentLabel(sender: string): string | null {
  if (!sender.startsWith(AGENT_PREFIX)) return null;
  const label = sender.slice(AGENT_PREFIX.length);
  return label === '' ? null : label;
}

/** agents 里先按 slug、再按 name 匹配（replicator 对 senderSlug 缺席的行写 name） */
function matchRemoteAgent(
  label: string,
  remote: NonNullable<SessionSummary['remote']>,
): { slug: string; name: string } | null {
  const agents = remote.agents;
  return agents.find((a) => a.slug === label) ?? agents.find((a) => a.name === label) ?? null;
}

/**
 * 镜像行显示名（设计 §7.7 名字解析单源）：
 *   - 'remote-agent:<x>'：agents 按 slug 再按 name 匹配；命中后本地同 slug 成员名
 *     优先，否则对端 name；都不命中 → null
 *   - 'remote-operator:<nodeId>'：remote.nodeName ?? shortNodeId(nodeId)
 *   - remote 为 null（本地会话）或非镜像行 → null
 */
export function remoteDisplayName(
  sender: string,
  remote: SessionSummary['remote'],
  localNameOfSlug?: (slug: string) => LocalMemberInfo | null,
): string | null {
  if (remote == null) return null;
  if (sender.startsWith(OPERATOR_PREFIX)) {
    const nodeId = sender.slice(OPERATOR_PREFIX.length);
    if (nodeId === '') return null;
    return remote.nodeName ?? shortNodeId(nodeId);
  }
  const label = remoteAgentLabel(sender);
  if (label === null) return null;
  const agent = matchRemoteAgent(label, remote);
  if (agent === null) return null;
  const local = localNameOfSlug?.(agent.slug) ?? null;
  return local?.name || agent.name;
}

/**
 * 镜像 agent 行头像 emoji（设计 §7.7 的头像半边）：命中 agents 后取本地同 slug
 * 成员的 iconEmoji；本地没有同 slug 成员（对端独有智能体 / agents 清单已变）或
 * operator 行或本地会话 → null，调用方回落 avatarEmoji(sender) 的稳定哈希。
 */
export function remoteAvatarEmoji(
  sender: string,
  remote: SessionSummary['remote'],
  localNameOfSlug?: (slug: string) => LocalMemberInfo | null,
): string | null {
  if (remote == null) return null;
  const label = remoteAgentLabel(sender);
  if (label === null) return null;
  const agent = matchRemoteAgent(label, remote);
  if (agent === null) return null;
  return localNameOfSlug?.(agent.slug)?.iconEmoji || null;
}
