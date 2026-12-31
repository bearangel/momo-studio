// renderer/src/lib/use-run-on-candidates.ts
//
// 发起器「运行在」的候选过滤与数据源（远端会话 · 步 3，设计
// docs/specs/2026-12-30-remote-session-step2-step3-design.md §5.1）：
//   - filterRunOnCandidates 纯函数：版本门（自身 / hub 任一 < 1.16 或缺失 → 空）与
//     显式在线判定（C5）、组长组（mode !== 'leader-follower' 不列〔C5 与主进程 B3 同口径〕
//     且自己是组长）、成员面（在线 ∧ protoVer ≥ 1.16 ∧ allowsView !== false ∧
//     镜像登记命中当前工作空间），按节点名排序——判定口径与主进程 session:createRemote
//     的复核同款（electron/src/main/hub/remote-session-open.ts 的 checkRemoteOpenPreconditions），
//     清单陈旧时以发起失败的原话为准（已知限制，设计 §9）。
//   - useRunOnCandidates：挂载（入参非 null）与 workspaceName 变化时现取三份快照
//     （getStatus / mirrorRegistry / groupList 短超时），先渲染空数组；任一份失败按该份
//     缺省收敛空候选，不抛未处理拒绝。
//
// 为什么挂载现取而不读 useHubStore：同 use-remote-session-hub 的先例——hub 状态 store 只由
// 工作组 / 设置 / 看板视图初始化，会话视图不碰；发起器要的是打开那一刻的候选，现取为准。
// SessionLauncher 在关闭 / switch 模式下传 null（不取数、不订阅），发起器不开就不发请求。
import { useEffect, useState } from 'react';
import { ipc } from '../ipc/client';
import type { HubGroupListResult, HubMirrorRegistryRow, HubStatus } from '../ipc/types';
import { hubSupportsMinor } from './hub-capability';
import { groupListWithTimeout } from './hub-snapshot';

/**
 * 「运行在」要求的最低协议 minor（协议 1.16 的 session.open 面；与主进程
 * remote-session-open.ts 的 SESSION_OPEN_REQUIRED_MINOR 同值——渲染层不能 import
 * electron 侧模块，两侧各持一份，由 use-run-on-candidates.test.ts 的「版本门槛同值锁」
 * 读两份源码把字面量钉在一起（照 lib/remote-session.test.ts 整分支终审修复波 S13 的
 * 先例）。对手只留 session.open 的门槛——步 2 干预三方法的
 * SESSION_INTERVENTIONS_REQUIRED_MINOR 是另一条特性的门槛，不耦在一起（终审修复 C9）。
 */
export const RUN_ON_REQUIRED_MINOR = 16;

/** 「运行在」的一个候选节点（提交时带 nodeId + groupId 给 session:createRemote 复核） */
export interface RunOnCandidate {
  nodeId: string;
  groupId: string;
  nodeName: string;
}

export interface FilterRunOnCandidatesArgs {
  workspaceName: string;
  /** 组清单快照；null = 拉取失败 / 超时（按无候选） */
  groups: HubGroupListResult | null;
  /** 镜像登记行（hub:mirrorRegistry 按 workspaceName 过滤后的全量） */
  mirrors: HubMirrorRegistryRow[];
  /** hub 状态快照；null = getStatus 失败 */
  status: HubStatus | null;
  /** 本机在 hub 上的节点 id（getStatus.nodeId）；null = 未知 */
  selfNodeId: string | null;
}

/** 节点名排序（确定性比较，不依赖运行环境 ICU——节点名只是展示序） */
function compareNodeName(a: RunOnCandidate, b: RunOnCandidate): number {
  if (a.nodeName !== b.nodeName) return a.nodeName < b.nodeName ? -1 : 1;
  // 同名不同节点的理论形态：按 nodeId 稳定排序，不抖动
  if (a.nodeId !== b.nodeId) return a.nodeId < b.nodeId ? -1 : 1;
  return 0;
}

/**
 * 「运行在」候选过滤（纯函数）：
 *   1. 版本门——自身（clientProtoVer）或 hub（hubProtoVer）任一 < 1.16 或缺失 → []、
 *      状态非 online → []（终审修复 C5：显式在线判定）
 *     （pin 未升的窗口里 hub 对 session.open 回 unsupported_method，候选就不能列——设计 §5.1）；
 *   2. 组长组——组 mode !== 'leader-follower' 不列（终审修复 C5——与主进程 B3 同口径；
 *      mode 缺省 / 异形值不列）且 leaderNodeId === 自己；
 *   3. 成员面——在线 ∧ protoVer ≥ 1.16（缺失 = 版本未知，与主进程复核 nodeTooOld 同拒）∧
 *      allowsView !== false（「允许本组查看」关闭拒；hub 1.16 才下发，缺省键 = 不拒）∧
 *      镜像登记里 (targetNodeId, workspaceName) 命中。
 * 输出按 nodeName 升序（同节点名按 nodeId 稳定）。
 */
export function filterRunOnCandidates(args: FilterRunOnCandidatesArgs): RunOnCandidate[] {
  const { workspaceName, groups, mirrors, status, selfNodeId } = args;
  // 版本门：status null = 状态读不到；clientProtoVer undefined = 旧主进程载荷缺字段
  if (status === null) return [];
  // 在线判定显式化（终审修复 C5）：state 缺省按离线处理——此前的「不判 online」会让
  // 陈旧快照里的非在线状态也参与过滤
  if (status.state !== 'online') return [];
  if (
    status.clientProtoVer === undefined ||
    !hubSupportsMinor(status.clientProtoVer, RUN_ON_REQUIRED_MINOR)
  ) {
    return [];
  }
  if (status.hubProtoVer === null || !hubSupportsMinor(status.hubProtoVer, RUN_ON_REQUIRED_MINOR)) {
    return [];
  }
  if (selfNodeId === null) return [];
  if (groups === null) return [];

  // 镜像登记按工作空间过滤后取节点集合（hub:mirrorRegistry 的 workspaceName 过滤是
  // 可选的，这里再按当前空间收一次，登记表任何来源都不串空间）
  const mirroredNodeIds = new Set(
    mirrors.filter((m) => m.workspaceName === workspaceName).map((m) => m.targetNodeId),
  );

  const out: RunOnCandidate[] = [];
  for (const group of groups.groups) {
    // 组长组：只列 leader-follower（终审修复 C5——与主进程 B3 同口径；mode 缺省
    // / 异形值不列，旧 hub 不回 mode 时不给发起远端会话）
    if (group.mode !== 'leader-follower') continue;
    if (group.leaderNodeId !== selfNodeId) continue;
    for (const member of group.members) {
      if (member.online !== true) continue;
      if (
        member.protoVer === undefined ||
        !hubSupportsMinor(member.protoVer, RUN_ON_REQUIRED_MINOR)
      ) {
        continue;
      }
      // 「允许本组查看」关闭 → 不能在其上新建远端会话（建得成也看不见，Builder Check 3）
      if (member.allowsView === false) continue;
      if (!mirroredNodeIds.has(member.nodeId)) continue;
      out.push({ nodeId: member.nodeId, groupId: group.groupId, nodeName: member.name });
    }
  }
  return out.sort(compareNodeName);
}

/** hook 的快照态：loaded = 本轮取数已落定（成功或失败都算落定） */
export interface RunOnCandidatesState {
  candidates: RunOnCandidate[];
  loaded: boolean;
}

const IDLE_STATE: RunOnCandidatesState = { candidates: [], loaded: false };

/**
 * 「运行在」候选快照：入参非 null（发起器打开且 create 模式）时现取三份快照——
 * getStatus / mirrorRegistry 先到，groupList 走 hub-snapshot 的 2 秒短超时；
 * 先渲染空数组（裁定：加载中不显示骨架、不显示「加载中」——短超时后自然落定）。
 * 任一份失败按该份缺省：候选收敛空（菜单只有「本机」），loaded 照常翻真。
 * 入参为 null（发起器关闭 / switch 模式）时不发任何请求、状态回到空。
 */
export function useRunOnCandidates(
  workspaceId: string | null,
  workspaceName: string | null,
): RunOnCandidatesState {
  const [state, setState] = useState<RunOnCandidatesState>(IDLE_STATE);

  useEffect(() => {
    if (workspaceId === null || workspaceName === null) {
      setState(IDLE_STATE);
      return undefined;
    }
    let cancelled = false;
    setState(IDLE_STATE);

    const load = async (): Promise<void> => {
      let status: HubStatus | null = null;
      let mirrors: HubMirrorRegistryRow[] = [];
      let groups: HubGroupListResult | null = null;
      try {
        status = await ipc.hub.getStatus();
      } catch {
        // 状态读不到：自身节点与协议版本未知 → 空候选
      }
      // 终审修复 C10：状态不过版本门即短路——mirrorRegistry / groupList 两个往返都不发
      // （自身 clientProtoVer 缺失或过旧、hub hubProtoVer 缺失或过旧时候选必然为空，
      // 这两个请求白费；短超时 2 秒的 groupList 在旧窗口期每开一次发起器都挂满 2 秒）
      const versionGatePassed =
        status !== null &&
        status.clientProtoVer !== undefined &&
        hubSupportsMinor(status.clientProtoVer, RUN_ON_REQUIRED_MINOR) &&
        status.hubProtoVer !== null &&
        hubSupportsMinor(status.hubProtoVer, RUN_ON_REQUIRED_MINOR);
      if (versionGatePassed) {
        try {
          // 终审修复 C1（= 验收 D1）：handler 返回就是数组（此前声明 { mirrors } 包装，
          // 读 .mirrors 得 undefined → TypeError 被 catch 吞成空——「运行在」候选恒空）
          mirrors = await ipc.hub.mirrorRegistry({ workspaceName });
        } catch {
          // 登记表读不到：按无镜像 → 空候选
        }
        try {
          // 组清单是 hub WS 往返：2 秒短超时，失败 / 超时按无候选（hub-snapshot 单源）
          groups = await groupListWithTimeout();
        } catch {
          groups = null;
        }
      }
      if (cancelled) return;
      setState({
        candidates: filterRunOnCandidates({
          workspaceName,
          groups,
          mirrors,
          status,
          selfNodeId: status?.nodeId ?? null,
        }),
        loaded: true,
      });
    };

    void load().catch(() => {
      // 兜底：任一未预期异常（如测试桩缺 hub 命名空间）按无候选落定，不冒未处理拒绝
      if (!cancelled) setState({ candidates: [], loaded: true });
    });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, workspaceName]);

  return state;
}
