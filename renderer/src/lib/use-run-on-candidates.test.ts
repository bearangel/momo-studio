// renderer/src/lib/use-run-on-candidates.test.ts
//
// 发起器「运行在」候选的测试（远端会话 · 步 3，设计 2026-12-30 §5.1）：
//   - filterRunOnCandidates 纯函数：版本门（自身 / hub 任一 < 1.16 或缺失 → []）、
//     组长组（非平行组且自己是组长）、成员面（在线 / protoVer ≥ 1.16 / allowsView !== false /
//     镜像登记命中）、按节点名排序——判定口径与主进程 session:createRemote 的九条复核同款
//     （electron/src/main/hub/remote-session-open.ts），清单陈旧时以发起失败的原话为准。
//   - useRunOnCandidates：挂载与 workspaceName 变化时现取三份快照（getStatus / mirrorRegistry /
//     groupList 短超时），先渲染空数组；任一份失败按该份缺省收敛空候选（不抛未处理拒绝）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HubGroupInfo, HubGroupMember, HubMirrorRegistryRow, HubStatus } from '../ipc/types';
import { filterRunOnCandidates, useRunOnCandidates, RUN_ON_REQUIRED_MINOR } from './use-run-on-candidates';

// ── 夹具 ──

function hubStatus(hubProtoVer: string | null, clientProtoVer: string | null = '1.16.0'): HubStatus {
  return {
    configured: true,
    state: 'online',
    hubUrl: 'http://hub',
    nodeName: '主节点',
    nodeId: 'node-self',
    lastError: null,
    lastErrorCode: null,
    hubProtoVer,
    ...(clientProtoVer !== null ? { clientProtoVer } : {}),
  };
}

function member(extra: Partial<HubGroupMember> & { nodeId: string; name: string }): HubGroupMember {
  return { online: true, protoVer: '1.16.0', ...extra };
}

function group(extra: Partial<HubGroupInfo> & { members: HubGroupMember[] }): HubGroupInfo {
  // mode 给基座值（终审修复 C5：组判定改 mode !== 'leader-follower'，缺省 / peer /
  // 异形值都不列——与主进程 B3 同口径）；peer 用例显式覆写
  return { groupId: 'g-1', groupName: '工作组', leaderNodeId: 'node-self', mode: 'leader-follower', ...extra };
}

function mirror(nodeId: string, workspaceName = '投标项目部', id = 1): HubMirrorRegistryRow {
  return { id, groupId: 'g-1', targetNodeId: nodeId, workspaceName, snapshotId: `snap-${id}`, mirroredAt: id };
}

const CANDIDATE_A = { nodeId: 'node-b', groupId: 'g-1', nodeName: '办公机' };
const CANDIDATE_B = { nodeId: 'node-c', groupId: 'g-1', nodeName: '家里台式机' };

/** 全满足的基准入参：组长组 + 两个满足全部条件的成员 + 镜像登记 */
function fullArgs(): Parameters<typeof filterRunOnCandidates>[0] {
  return {
    workspaceName: '投标项目部',
    groups: { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机' }), member({ nodeId: 'node-c', name: '家里台式机' })] })] },
    mirrors: [mirror('node-b', '投标项目部', 1), mirror('node-c', '投标项目部', 2)],
    status: hubStatus('1.16.0'),
    selfNodeId: 'node-self',
  };
}

// ── filterRunOnCandidates ──

describe('filterRunOnCandidates · 版本门', () => {
  it('自身协议 < 1.16 → []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), status: hubStatus('1.16.0', '1.15.0') })).toEqual([]);
  });

  it('hub 协议 < 1.16 → []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), status: hubStatus('1.15.0') })).toEqual([]);
  });

  it('自身协议缺失（旧主进程载荷不带 clientProtoVer）→ []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), status: hubStatus('1.16.0', null) })).toEqual([]);
  });

  it('hub 协议缺失（未连接 null）→ []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), status: hubStatus(null) })).toEqual([]);
  });

  it('status null（getStatus 失败）→ []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), status: null })).toEqual([]);
  });
});

describe('filterRunOnCandidates · 组长组', () => {
  it('非本机组长的组 → 不列', () => {
    const args = fullArgs();
    args.groups = {
      groups: [group({ leaderNodeId: 'node-other', members: [member({ nodeId: 'node-b', name: '办公机' })] })],
    };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  it('平行组（mode = peer）→ 不列', () => {
    const args = fullArgs();
    args.groups = {
      groups: [group({ mode: 'peer', members: [member({ nodeId: 'node-b', name: '办公机' })] })],
    };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  // 终审修复 C5：组判定与主进程 B3 同口径（mode !== 'leader-follower' 不列）——
  // mode 缺省（旧 hub 不回该字段）不再兜底列出
  it('mode 缺省（旧 hub 不回）→ 不列（C5 与主进程 B3 同口径）', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), groups: { groups: [group({ mode: undefined, members: [member({ nodeId: 'node-b', name: '办公机' })] })] } })).toEqual([]);
  });
});

describe('filterRunOnCandidates · 成员面（离线 / 版本 / 查看开关 / 镜像各不列）', () => {
  it('成员离线 → 不列', () => {
    const args = fullArgs();
    args.groups = { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机', online: false })] })] };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  it('成员 protoVer 1.15 → 不列', () => {
    const args = fullArgs();
    args.groups = { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机', protoVer: '1.15.0' })] })] };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  it('成员 protoVer 缺失（版本未知）→ 不列（与主进程复核 nodeTooOld 同口径）', () => {
    const args = fullArgs();
    args.groups = { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机', protoVer: undefined })] })] };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  it('成员 allowsView: false（关闭「允许本组查看」）→ 不列', () => {
    const args = fullArgs();
    args.groups = { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机', allowsView: false })] })] };
    expect(filterRunOnCandidates(args)).toEqual([]);
  });

  it('成员未镜像当前工作空间 → 不列（镜像登记是别的工作空间 / 没有该节点都算）', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), mirrors: [mirror('node-x', '投标项目部', 1)] })).toEqual([]);
    expect(filterRunOnCandidates({ ...fullArgs(), mirrors: [mirror('node-b', '别的空间', 1)] })).toEqual([]);
  });

  it('正向对照：allowsView 缺省（旧 hub 不回键 = 不拒）→ 列出', () => {
    const args = fullArgs();
    args.groups = { groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机', allowsView: undefined })] })] };
    expect(filterRunOnCandidates(args)).toEqual([CANDIDATE_A]);
  });
});

describe('filterRunOnCandidates · 全满足与排序', () => {
  it('全满足 → 按节点名排序（入参乱序也按名字出）', () => {
    const args = fullArgs();
    args.groups = {
      groups: [group({ members: [member({ nodeId: 'node-c', name: '家里台式机' }), member({ nodeId: 'node-b', name: '办公机' })] })],
    };
    expect(filterRunOnCandidates(args)).toEqual([CANDIDATE_A, CANDIDATE_B]);
  });

  it('同名成员按 nodeId 稳定排序（理论形态：同名节点不抖动）', () => {
    const args = fullArgs();
    args.groups = {
      groups: [
        group({
          groupId: 'g-2',
          members: [
            member({ nodeId: 'node-z', name: '办公机' }),
            member({ nodeId: 'node-a', name: '办公机' }),
          ],
        }),
      ],
    };
    args.mirrors = [mirror('node-z', '投标项目部', 1), mirror('node-a', '投标项目部', 2)];
    expect(filterRunOnCandidates(args)).toEqual([
      { nodeId: 'node-a', groupId: 'g-2', nodeName: '办公机' },
      { nodeId: 'node-z', groupId: 'g-2', nodeName: '办公机' },
    ]);
  });

  it('groups null（组清单拉不到 / 超时）→ []', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), groups: null })).toEqual([]);
  });

  it('selfNodeId null → []（无组能命中组长）', () => {
    expect(filterRunOnCandidates({ ...fullArgs(), selfNodeId: null })).toEqual([]);
  });
});

// ── useRunOnCandidates ──

const mockApi = {
  hub: {
    getStatus: vi.fn(),
    mirrorRegistry: vi.fn(),
    groupList: vi.fn(),
  },
};

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 组齐两候选的组清单应答 */
function groupsWithCandidates(): { groups: HubGroupInfo[] } {
  return {
    groups: [group({ members: [member({ nodeId: 'node-b', name: '办公机' }), member({ nodeId: 'node-c', name: '家里台式机' })] })],
  };
}

describe('useRunOnCandidates', () => {
  beforeEach(() => {
    (globalThis.window as unknown as { api: unknown }).api = mockApi;
    mockApi.hub.getStatus.mockReset();
    mockApi.hub.mirrorRegistry.mockReset();
    mockApi.hub.groupList.mockReset();
    // 缺省全满足世界
    mockApi.hub.getStatus.mockResolvedValue(hubStatus('1.16.0'));
    // 终审修复 C1：handler 返回就是数组（真实形状；此前夹具给 { mirrors } 包装——
    // 旧 hook 读 .mirrors 拿到它，新 hook 直读数组）
    mockApi.hub.mirrorRegistry.mockResolvedValue([
      mirror('node-b', '投标项目部', 1),
      mirror('node-c', '投标项目部', 2),
    ]);
    mockApi.hub.groupList.mockResolvedValue(groupsWithCandidates());
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('挂载即拉三份：先渲染空数组，落定后给出排序候选且 loaded 翻真', async () => {
    const { result } = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));

    // 首帧：先渲染空数组（裁定——不显示骨架、不显示「加载中」）
    expect(result.current.candidates).toEqual([]);
    expect(result.current.loaded).toBe(false);

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.getStatus).toHaveBeenCalledTimes(1);
    expect(mockApi.hub.mirrorRegistry).toHaveBeenCalledWith({ workspaceName: '投标项目部' });
    expect(mockApi.hub.groupList).toHaveBeenCalledTimes(1);
    expect(result.current.candidates).toEqual([CANDIDATE_A, CANDIDATE_B]);
  });

  // ── 终审修复 C1（= 验收 D1）：hub:mirrorRegistry 的真实形状是数组 ──
  // 上一条用例按真实形状造形（数组 → 候选可达）；本条反向用例证明 hook 读的是
  // 顶层数组而不是 .mirrors——旧声明形状（{ mirrors } 包装）现在按「缺省空」收敛，
  // 不再被读成候选。两条合起来双向判别：hook 改回读 .mirrors → 上一条红；
  // hook 同时容两种形状 → 本条红。

  it('C1 反向：旧声明形状（{ mirrors } 包装）不再被读成候选——按该份缺省收敛空', async () => {
    mockApi.hub.mirrorRegistry.mockResolvedValue({
      mirrors: [mirror('node-b', '投标项目部', 1), mirror('node-c', '投标项目部', 2)],
    } as unknown as HubMirrorRegistryRow[]);
    const { result } = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.candidates).toEqual([]);
  });

  // ── 终审修复 C10：状态不过版本门即短路——hook 不再发 mirrorRegistry / groupList ──
  // （pin 未升的窗口期里每开一次发起器，2 秒短超时的 groupList 都挂满 2 秒——
  // 版本门不过时候选必然为空，这两个往返白费）

  it('C10 短路：clientProtoVer 过旧 → getStatus 之后 mirrorRegistry / groupList 零调用', async () => {
    mockApi.hub.getStatus.mockResolvedValue(hubStatus('1.16.0', '1.15.0'));
    const { result } = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.mirrorRegistry).not.toHaveBeenCalled();
    expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    expect(result.current.candidates).toEqual([]);
  });

  it('C10 短路：hub 协议过旧 → 同样零调用；版本达标世界才发（对照）', async () => {
    // 过旧世界
    mockApi.hub.getStatus.mockResolvedValue(hubStatus('1.15.0'));
    const a = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));
    await waitFor(() => {
      expect(a.result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.mirrorRegistry).not.toHaveBeenCalled();
    expect(mockApi.hub.groupList).not.toHaveBeenCalled();

    // 对照：版本达标世界照发两份（短路不误伤正常路径）——getStatus 先恢复达标值
    //（mockResolvedValue 是常驻替身，不清掉的话对照 hook 也拿到过旧值）
    mockApi.hub.getStatus.mockResolvedValue(hubStatus('1.16.0'));
    const b = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));
    await waitFor(() => {
      expect(b.result.current.loaded).toBe(true);
    });
    expect(mockApi.hub.mirrorRegistry).toHaveBeenCalledTimes(1);
    expect(mockApi.hub.groupList).toHaveBeenCalledTimes(1);
  });

  it('workspaceName 变化 → 重拉（mirrorRegistry 带新名），旧结果被作废不写入', async () => {
    // 第一次 groupList 悬着（慢），先切 workspaceName 再让旧结果到达
    const slowGroups = deferred<{ groups: HubGroupInfo[] }>();
    mockApi.hub.groupList.mockImplementationOnce(() => slowGroups.promise);

    const { result, rerender } = renderHook(({ name }: { name: string | null }) => useRunOnCandidates('ws-1', name), {
      initialProps: { name: '投标项目部' },
    });

    rerender({ name: '别的空间' });
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    // 新世界的候选（mirrorRegistry 第二次带新名；组清单是新世界的数据）
    expect(mockApi.hub.mirrorRegistry).toHaveBeenNthCalledWith(1, { workspaceName: '投标项目部' });
    expect(mockApi.hub.mirrorRegistry).toHaveBeenNthCalledWith(2, { workspaceName: '别的空间' });

    // 旧世界的 groupList 此时才到达：世代已作废，不得覆盖新世界的结果
    act(() => {
      slowGroups.resolve(groupsWithCandidates());
    });
    await waitFor(() => {
      expect(mockApi.hub.groupList).toHaveBeenCalledTimes(2);
    });
    expect(result.current.candidates).toEqual([]);
  });

  it('三份快照任一失败 → 收敛空候选且 loaded 翻真（无未处理拒绝）', async () => {
    mockApi.hub.getStatus.mockRejectedValue(new Error('hub 未连接'));
    mockApi.hub.mirrorRegistry.mockRejectedValue(new Error('读不到登记'));
    mockApi.hub.groupList.mockRejectedValue(new Error('hub 未连接'));

    const { result } = renderHook(() => useRunOnCandidates('ws-1', '投标项目部'));
    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.candidates).toEqual([]);
  });

  it('workspaceId / workspaceName 为 null（发起器关闭 / switch 模式）→ 不发任何请求', async () => {
    const { result } = renderHook(() => useRunOnCandidates(null, null));
    await act(async () => {});
    expect(mockApi.hub.getStatus).not.toHaveBeenCalled();
    expect(mockApi.hub.mirrorRegistry).not.toHaveBeenCalled();
    expect(mockApi.hub.groupList).not.toHaveBeenCalled();
    expect(result.current.candidates).toEqual([]);
    expect(result.current.loaded).toBe(false);
  });
});

describe('与主进程的版本门槛同值锁（源码读取型，照 lib/remote-session.test.ts S13 先例）', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const read = (rel: string): string => readFileSync(path.join(here, rel), 'utf8');

  // RUN_ON_REQUIRED_MINOR 与主进程 session.open 的门槛常量同值。一边升了另一边不跟，就是
  // 「渲染层列得出候选、主进程复核拒绝」（或反过来）。读两份源码的字面量比对（正则 ^ 锚
  // 行首——终审修复 C9：不锚时注释 / 字符串里的同形字面量也会命中，锁会打到错误的对手上），
  // 并核对与导入值一致（防「源码里一个数、导出的是另一个」的改法）。对手只留
  // SESSION_OPEN_REQUIRED_MINOR——步 2 的 SESSION_INTERVENTIONS_REQUIRED_MINOR 是另一条
  // 特性的门槛，不耦在一起（C9）。
  it('RUN_ON_REQUIRED_MINOR 与主进程 SESSION_OPEN_REQUIRED_MINOR 是同一个数字', () => {
    const openSrc = read('../../../electron/src/main/hub/remote-session-open.ts');
    const openMatch = /^export const SESSION_OPEN_REQUIRED_MINOR = (\d+);/m.exec(openSrc);
    expect(openMatch, 'remote-session-open.ts 里找不到 SESSION_OPEN_REQUIRED_MINOR 的字面量').not.toBeNull();
    const ownSrc = readFileSync(path.join(here, 'use-run-on-candidates.ts'), 'utf8');
    const ownMatch = /^export const RUN_ON_REQUIRED_MINOR = (\d+);/m.exec(ownSrc);
    expect(ownMatch, 'use-run-on-candidates.ts 里找不到 RUN_ON_REQUIRED_MINOR 的字面量').not.toBeNull();
    expect(Number(ownMatch![1])).toBe(Number(openMatch![1]));
    // 与导入值一致
    expect(RUN_ON_REQUIRED_MINOR).toBe(Number(openMatch![1]));
  });
});
