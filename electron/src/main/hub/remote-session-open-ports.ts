// electron/src/main/hub/remote-session-open-ports.ts
//
// 远端会话步 3 的生产端口装配（session:createRemote 的 CreateRemoteOpenPorts 实现，
// 设计 docs/specs/2026-12-30-remote-session-step2-step3 §5.2）：纯逻辑
// hub/remote-session-open.ts 的 IO 面绑到真库仓库函数与本地查询。
//
// 边界纪律（与 remote-session-engine-ports.ts 同款）：
//   - 不 import hub/index——hub 层能力（状态 / hubRequest / 镜像登记表）由装配点
//     （ipc/index.ts）传入；本模块只被装配根与测试引用，不得被任何导入环成员 import
//     （它引用 im/session-service——主进程大环成员）。
//   - 不 import electron。
//   - 落库面：会话行走仓库 insertSession（kind='chat'、无成员、session_type NULL——
//     非经 im/session-ops 的建会编排：那条路会展开成员与协作语义，远端会话的本地
//     行只是个空 chat 壳），绑定行走 insertRemoteBinding 直调（不经
//     hub/tracking-session.ts 的 ensureRemoteBinding——它写死 kind='task_execution'
//     与 origin='delegation'）。
import { getMemberByInstanceId, listMembers } from '../agent/agent-queries';
import { listTeams } from '../agent/team';
import { broadcastSessionListChanged } from '../im/session-service';
import { getDb } from '../storage/db';
import { identityOfInstance } from '../storage/sessions/member-identity';
import { insertRemoteBinding, updateRemoteBinding } from '../storage/sessions/remote-bindings';
import { insertSession, touchSessionLastMessage } from '../storage/sessions/repo';
import { listWorkspaces } from '../workspace/crud';
import { createGroupClient } from './groups';
import type { MirrorRegistryRow } from './mirror-registry';
import { PROTOCOL_VERSION } from './protocol';
import type { CreateRemoteOpenPorts, RemoteOpenStatus } from './remote-session-open';

/** hub 层能力（装配点传入——hub/index.ts 的同款函数） */
export interface RemoteOpenHubCaps {
  status(): RemoteOpenStatus;
  hubRequest<T>(method: string, payload: unknown, timeoutMs?: number): Promise<T>;
  mirrorRegistry(workspaceName?: string): MirrorRegistryRow[];
}

export function createRemoteSessionOpenPorts(hub: RemoteOpenHubCaps): CreateRemoteOpenPorts {
  // 组清单客户端（与 hub/dispatch-ports.ts / remote-session-engine-ports.ts 同形：
  // 绑定注入的 hubRequest，不 import hub/index）
  const groups = createGroupClient(
    <T>(method: string, payload: unknown, timeoutMs?: number): Promise<T> =>
      hub.hubRequest(method, payload, timeoutMs) as Promise<T>,
  );
  return {
    status: () => hub.status(),
    listGroups: () => groups.list(),
    mirrorRegistry: (workspaceName) => hub.mirrorRegistry(workspaceName),
    workspaceById: (workspaceId) => listWorkspaces().find((w) => w.id === workspaceId) ?? null,
    identityOfInstance: (instanceId) => identityOfInstance(instanceId),
    getMemberByInstanceId: (instanceId) => {
      const member = getMemberByInstanceId(instanceId);
      return member === null ? null : { agentName: member.agentName };
    },
    // 终审修复 B10：成员归属校验的名单（expandMembersPayload 的 listMembers 端口——
    // getMemberByInstanceId 只按 instance_id 全局查、不看工作空间）
    listMembers: (workspaceId) => listMembers(workspaceId),
    // 团队快照展开（与 hub/dispatch-ports.ts 的 getTeamSnapshot 同一取法：name=agentName、
    // leader 按定义的 leaderInstanceId 判——外派 team 段名单与镜像按名对齐同口径）
    getTeamSnapshot: (workspaceId, teamId) => {
      const team = listTeams(workspaceId).find((t) => t.id === teamId);
      if (!team) return null;
      return {
        name: team.name,
        members: team.members.map((m) => ({
          agentName: m.agentName,
          isLeader: m.instanceId === team.leaderInstanceId,
        })),
      };
    },
    hubRequest: (method, payload, timeoutMs) => hub.hubRequest(method, payload, timeoutMs),
    // 单事务（评审 Important 3）：hub 成功后的四步本地写入同成同败——生产绑 better-sqlite3
    // 的 db.transaction（fn 抛错整体回滚并原样上抛），先例 im/session-ops.ts 的
    // updateEmptySessionTarget / deleteSessionOp
    transaction: <T>(fn: () => T): T => getDb().transaction(fn)(),
    insertSession: (input) => insertSession(input),
    insertRemoteBinding: (input) => insertRemoteBinding(input),
    updateRemoteBinding: (sessionId, patch) => updateRemoteBinding(sessionId, patch),
    touchSessionLastMessage: (sessionId) => touchSessionLastMessage(sessionId),
    broadcastSessionListChanged: () => broadcastSessionListChanged(),
    protocolVersion: () => PROTOCOL_VERSION,
    // session.open 的 studio 侧请求超时 = SESSION_CONTROL_RPC_TIMEOUT_MS（协议转发超时
    // 15 秒 + 传输余量 60 秒），纯逻辑直接 import 引擎常量（终审修复 B6——此前经
    // controlForwardTimeoutMs 端口在此第二份推导，已删）
  };
}
