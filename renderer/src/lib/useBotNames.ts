// renderer/src/lib/useBotNames.ts
//
// bot agentUserId → 配置名称映射（members join definitions）。
// 所有展示 agent 身份的 IM 组件共用，确保一致显示配置名称而非 userId。
// 远端会话（任务 12，设计 §7.7）：映射同表登记镜像行 sender 的显示名
// （lib/remote-names 单源解析，remote.agents + 本地同 slug 成员名优先）——
// MessageList / RunPanel / TaskProgressButton 逐行 get() 不再各算一遍；
// 镜像头像（本地同 slug 成员的 iconEmoji）走 useRemoteSenderAvatar。
import { useMemo } from 'react';
import { useAgentStore } from '../stores/agent.store';
import { useSessionStore } from '../stores/session.store';
import { shortName } from '../components/im/avatars';
import { remoteAvatarEmoji, remoteDisplayName, type LocalMemberInfo } from './remote-names';
import type { SessionSummary } from '../ipc/types';

/** 激活会话的 remote 投影（本地会话恒 null）——镜像行解析的数据源之一。
 *  selector 用 ?. 兜底：会话清单未载入（store 初始态 / 轻量夹具）= 无远端语境 */
function useActiveSessionRemote(): SessionSummary['remote'] {
  return useSessionStore((s) =>
    s.activeSessionId === null ? null : s.sessions?.find((x) => x.id === s.activeSessionId)?.remote ?? null,
  );
}

export function useBotNameMap(): Map<string, string> {
  const members = useAgentStore((s) => s.members);
  const definitions = useAgentStore((s) => s.definitions);
  const remote = useActiveSessionRemote();
  return useMemo(() => {
    const defById = new Map(definitions.map((d) => [d.id, d]));
    const m = new Map<string, string>();
    for (const a of members) {
      const def = defById.get(a.agentDefinitionId);
      if (def) m.set(a.agentUserId, def.name);
    }
    // 远端会话：镜像行 sender 的显示名登记（设计 §7.7 名字解析，lib/remote-names
    // 单源）。投影器对 senderSlug 缺席的行写 name（remoteSenderOf），slug 与 name
    // 两种前缀形态都登记；operator 行键 = 对端节点 id。解析命中不了的标签
    // （unknown / agents 清单已变）不登记——消费方回落 shortName 剥前缀的标签。
    if (remote != null) {
      const localOfSlug = (slug: string): LocalMemberInfo | null => {
        for (const a of members) {
          const def = defById.get(a.agentDefinitionId);
          if (def !== undefined && def.slug === slug) return { name: def.name, iconEmoji: a.iconEmoji };
        }
        return null;
      };
      for (const agent of remote.agents) {
        const bySlug = remoteDisplayName(`remote-agent:${agent.slug}`, remote, localOfSlug);
        if (bySlug !== null) m.set(`remote-agent:${agent.slug}`, bySlug);
        if (agent.name !== '' && agent.name !== agent.slug) {
          const byName = remoteDisplayName(`remote-agent:${agent.name}`, remote, localOfSlug);
          if (byName !== null) m.set(`remote-agent:${agent.name}`, byName);
        }
      }
      if (remote.nodeId !== null) {
        const opName = remoteDisplayName(`remote-operator:${remote.nodeId}`, remote, localOfSlug);
        if (opName !== null) m.set(`remote-operator:${remote.nodeId}`, opName);
      }
      // unknown 形态登记（任务 13a 前置小项 ④）：投影器对「senderSlug 与 senderName
      // 都缺」的 agent 行写 remote-agent:unknown；绑定行还没有对端节点 id 时 operator
      // 行是 remote-operator:unknown——两种键都不在 agents / nodeId 的枚举里，上面的
      // 循环登记不到，头部会回落成剥前缀的英文 unknown（operator 行连节点名都丢）。
      // 解析命中用解析值（对端名字 / 节点名 ?? 节点短 id），agent 的 unknown 形态命中
      // 不了就登记字面 unknown（与既有回落同文，映射表成为唯一判据）。
      const unknownOperator = remoteDisplayName('remote-operator:unknown', remote, localOfSlug);
      if (unknownOperator !== null) m.set('remote-operator:unknown', unknownOperator);
      m.set('remote-agent:unknown', remoteDisplayName('remote-agent:unknown', remote, localOfSlug) ?? 'unknown');
    }
    return m;
  }, [members, definitions, remote]);
}

/**
 * 镜像行头像 emoji（任务 12，设计 §7.7 名字解析的头像半边）：
 * 'remote-agent:<x>' 的行命中 remote.agents 后取本地同 slug 成员的 iconEmoji
 * （本机认识的面孔优先）；对端独有智能体 / remote-operator 行 / 本地会话 → null，
 * 调用方（MessageFrame / AgentReplyRow）回落 avatarEmoji(sender) 的稳定哈希。
 * 数据源与 useBotNameMap 同源（激活会话的 remote 投影 + agent store），
 * 不让每个气泡各算一份本地表。
 */
export function useRemoteSenderAvatar(sender: string): string | null {
  const members = useAgentStore((s) => s.members);
  const definitions = useAgentStore((s) => s.definitions);
  const remote = useActiveSessionRemote();
  return useMemo(() => {
    if (remote == null) return null;
    const defById = new Map(definitions.map((d) => [d.id, d]));
    return remoteAvatarEmoji(sender, remote, (slug) => {
      for (const a of members) {
        const def = defById.get(a.agentDefinitionId);
        if (def !== undefined && def.slug === slug) return { name: def.name, iconEmoji: a.iconEmoji };
      }
      return null;
    });
  }, [sender, remote, members, definitions]);
}

/**
 * instanceId → 展示名（成员表 agentName——v2.2 起后端 JOIN 产出，无需
 * definitions 前置加载）。链卡头/泳道头名称源（UX rev2 ③）：任务的
 * assigneeAgentId = dispatch subAssignmentId = 成员 instanceId，直查本表。
 */
export function useAgentNameByInstance(): Map<string, string> {
  const members = useAgentStore((s) => s.members);
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const a of members) m.set(a.instanceId, a.agentName);
    return m;
  }, [members]);
}

/** userId → 配置名称（bot 优先取映射，回退 shortName） */
export function resolveBotName(
  userId: string,
  botNameMap: Map<string, string>,
): string {
  return botNameMap.get(userId) ?? shortName(userId);
}
