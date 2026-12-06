// renderer/src/lib/member-status.test.ts
//
// 成员在线态 helper（renderer/src/lib/member-status.ts——渲染层判「在线 / 不可用」的唯一入口，
// spec 2026-12-05-plugin-master-switch-agents R2）的行为锁，以及与主进程源码的契约锁。
//
// 背景：插件在工作空间里停用后，它自带的智能体成员被挂起但保留 lastRunning = true（那是用户的
// 在线意图，重新启用后原样恢复）——所以 lastRunning 不再等于「在线」：带 unavailableReason 的
// 成员一律不可用，无论 lastRunning。
//
// 契约锁读主进程源码比对、不 import 主进程模块：主进程依赖原生模块（better-sqlite3 / keytar），
// 渲染层测试环境加载不了（先例：resource-helpers.test.ts、turn-reconcile.test.ts）。
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  UNAVAILABLE_LABEL,
  availableMembers,
  isMemberOnline,
  memberStatus,
  sessionMembersReadOnly,
} from './member-status';
import type { MemberLike, MemberStatus } from './member-status';
import type { AgentUnavailableReason, SessionMemberInfo, WorkspaceAgentMember } from '../ipc/types';

const here = path.dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string => readFileSync(path.join(here, rel), 'utf-8');

/** 主进程源码路径（相对本文件）：类型定义、可用性判定的叶子模块、会话只读判定的单点 */
const MAIN_AGENT_TYPES = '../../../electron/src/main/agent/types.ts';
const MAIN_DEFINITION_AVAILABILITY = '../../../electron/src/main/agent/definition-availability.ts';
const MAIN_SESSION_OPS = '../../../electron/src/main/im/session-ops.ts';
const RENDERER_TYPES = '../ipc/types.d.ts';
const HELPER = './member-status.ts';

/** 不可用原因目前只有一种（AgentUnavailableReason 的全部取值） */
const REASON: AgentUnavailableReason = 'plugin_disabled';

/** lastRunning × unavailableReason（停用 / null / 缺键 undefined）的全组合 → 三态 */
const STATUS_TABLE: ReadonlyArray<{
  lastRunning: boolean;
  reason: AgentUnavailableReason | null | undefined;
  expected: MemberStatus;
}> = [
  // 被挂起的成员保留在线意图（lastRunning 仍是 true）——不可用优先，不能判成在线
  { lastRunning: true, reason: REASON, expected: 'unavailable' },
  { lastRunning: false, reason: REASON, expected: 'unavailable' },
  { lastRunning: true, reason: null, expected: 'online' },
  { lastRunning: true, reason: undefined, expected: 'online' }, // 旧载荷缺键 = 可用
  { lastRunning: false, reason: null, expected: 'offline' },
  { lastRunning: false, reason: undefined, expected: 'offline' },
];

/** 测试用的最小成员：MemberLike 之外多一个 instanceId（用来认人、断言顺序） */
interface TestMember extends MemberLike {
  instanceId: string;
}

/** 最小成员夹具：默认在线；传了原因即不可用 */
function mkMember(
  instanceId: string,
  unavailableReason?: AgentUnavailableReason | null,
  lastRunning = true,
): TestMember {
  return { instanceId, lastRunning, unavailableReason };
}

/** 成员清单行的完整载荷（WorkspaceAgentMember 全字段） */
function mkWorkspaceMember(
  instanceId: string,
  unavailableReason?: AgentUnavailableReason,
): WorkspaceAgentMember {
  return {
    instanceId,
    workspaceId: 'ws-1',
    agentDefinitionId: `def-${instanceId}`,
    agentUserId: `agent:${instanceId}`,
    agentName: `成员${instanceId}`,
    iconEmoji: '',
    hasApiKeyOverride: false,
    lastRunning: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    unavailableReason,
  };
}

describe('memberStatus（三态：unavailableReason 非空 → unavailable，否则按 lastRunning）', () => {
  it.each(STATUS_TABLE)(
    'lastRunning=$lastRunning, unavailableReason=$reason → $expected',
    ({ lastRunning, reason, expected }) => {
      expect(memberStatus({ lastRunning, unavailableReason: reason })).toBe(expected);
    },
  );

  it('载荷根本没有 unavailableReason 这个键（旧载荷）= 可用，按 lastRunning 判', () => {
    expect(memberStatus({ lastRunning: true })).toBe('online');
    expect(memberStatus({ lastRunning: false })).toBe('offline');
  });

  it('判定只看「非空」：原因值换成别的（将来新增一种原因）同样不可用', () => {
    const futureReason = 'another_reason' as AgentUnavailableReason;
    expect(memberStatus({ lastRunning: true, unavailableReason: futureReason })).toBe(
      'unavailable',
    );
    expect(isMemberOnline({ lastRunning: true, unavailableReason: futureReason })).toBe(false);
  });

  it('UNAVAILABLE_LABEL 是界面标记的约定文案', () => {
    expect(UNAVAILABLE_LABEL).toBe('插件已停用');
  });
});

describe('isMemberOnline（memberStatus(m) === online；挂起但保留在线意图的成员不算在线）', () => {
  it('可用且 lastRunning → true；离线、不可用 → false', () => {
    expect(isMemberOnline({ lastRunning: true })).toBe(true);
    expect(isMemberOnline({ lastRunning: true, unavailableReason: null })).toBe(true);
    expect(isMemberOnline({ lastRunning: false })).toBe(false);
    expect(isMemberOnline({ lastRunning: true, unavailableReason: REASON })).toBe(false);
    expect(isMemberOnline({ lastRunning: false, unavailableReason: REASON })).toBe(false);
  });

  it('与 memberStatus 逐项一致（全组合）', () => {
    for (const { lastRunning, reason } of STATUS_TABLE) {
      const m = { lastRunning, unavailableReason: reason };
      expect(isMemberOnline(m)).toBe(memberStatus(m) === 'online');
    }
  });
});

describe('availableMembers（只留可用的成员）', () => {
  it('剔除带 unavailableReason 的成员；顺序保持、元素是同一引用', () => {
    const a = mkMember('a');
    const b = mkMember('b', REASON);
    const c = mkMember('c', null);
    const out = availableMembers([a, b, c]);
    expect(out.map((m) => m.instanceId)).toEqual(['a', 'c']);
    expect(out[0]).toBe(a);
    expect(out[1]).toBe(c);
  });

  it('空表 → 空表；全不可用 → 空表', () => {
    expect(availableMembers([])).toEqual([]);
    expect(availableMembers([mkMember('a', REASON), mkMember('b', REASON)])).toEqual([]);
  });

  it('null 与缺键都算可用（旧载荷不因缺键被误剔）', () => {
    const explicitNull = mkMember('a', null);
    // 缺键：类型上仍声明了可选的 unavailableReason（与真实载荷一致），运行时没有这个键
    const missingKey: TestMember = { instanceId: 'b', lastRunning: true };
    expect(Object.hasOwn(missingKey, 'unavailableReason')).toBe(false);
    const out = availableMembers([explicitNull, missingKey]);
    expect(out.map((m) => m.instanceId)).toEqual(['a', 'b']);
  });

  it('不改入参', () => {
    const list = [mkMember('a'), mkMember('b', REASON)];
    availableMembers(list);
    expect(list).toHaveLength(2);
    expect(list[1]?.instanceId).toBe('b');
  });

  it('泛型保持：WorkspaceAgentMember[] 进、WorkspaceAgentMember[] 出（消费面直接拿到原类型）', () => {
    const out: WorkspaceAgentMember[] = availableMembers([
      mkWorkspaceMember('a', REASON),
      mkWorkspaceMember('b'),
    ]);
    expect(out.map((m) => m.agentName)).toEqual(['成员b']);
  });
});

describe('sessionMembersReadOnly（没有成员或每个成员都不可用 → 只读；与主进程同名判定同义）', () => {
  it('空 → 只读', () => {
    expect(sessionMembersReadOnly([])).toBe(true);
  });

  it('全不可用 → 只读（即使成员都保留着在线意图）', () => {
    const members = [mkMember('a', REASON), mkMember('b', REASON, false)];
    expect(sessionMembersReadOnly(members)).toBe(true);
    expect(sessionMembersReadOnly([mkMember('a', REASON)])).toBe(true);
  });

  it('有可用成员 → 不只读（可用成员离线也算可用）', () => {
    expect(sessionMembersReadOnly([mkMember('a', REASON), mkMember('b')])).toBe(false);
    expect(sessionMembersReadOnly([mkMember('a', REASON), mkMember('b', undefined, false)])).toBe(
      false,
    );
    expect(
      sessionMembersReadOnly([mkMember('a', REASON), mkMember('b', REASON), mkMember('c')]),
    ).toBe(false);
  });

  it('全可用 → 不只读；null 与缺键都算可用', () => {
    expect(sessionMembersReadOnly([mkMember('a')])).toBe(false);
    expect(sessionMembersReadOnly([mkMember('a', null)])).toBe(false);
  });
});

describe('结构兼容：两类载荷（WorkspaceAgentMember / SessionMemberInfo）可直接传入', () => {
  const member = mkWorkspaceMember('a', REASON);
  const sessionMember: SessionMemberInfo = {
    instanceId: 's-1',
    agentName: '乙',
    iconEmoji: '',
    lastRunning: true,
    isLeader: true,
  };

  it('成员清单行与会话成员行都满足 MemberLike', () => {
    expect(memberStatus(member)).toBe('unavailable');
    expect(memberStatus(sessionMember)).toBe('online');
    expect(isMemberOnline(sessionMember)).toBe(true);
    expect(availableMembers([member, sessionMember]).map((m) => m.instanceId)).toEqual(['s-1']);
    expect(sessionMembersReadOnly([member, sessionMember])).toBe(false);
    expect(sessionMembersReadOnly([member])).toBe(true);
  });
});

describe('契约：与主进程源码对齐（读源码比对，不 import 主进程模块）', () => {
  it('契约：unavailableReason 在主进程与渲染层类型里同名同形', () => {
    const main = readSource(MAIN_AGENT_TYPES);
    const renderer = readSource(RENDERER_TYPES);
    for (const src of [main, renderer])
      expect(src).toMatch(/unavailableReason\?: AgentUnavailableReason \| null/);
  });

  it('契约：AgentUnavailableReason 的字面量两边一致（手抄的第二份，防漂移）', () => {
    const extract = (src: string): string | null =>
      src.match(/^export type AgentUnavailableReason = (.+);$/m)?.[1] ?? null;
    const mainLiteral = extract(readSource(MAIN_DEFINITION_AVAILABILITY));
    const rendererLiteral = extract(readSource(RENDERER_TYPES));
    expect(mainLiteral, '主进程 definition-availability.ts 抽不到字面量').not.toBeNull();
    expect(rendererLiteral, '渲染层 ipc/types.d.ts 抽不到字面量').not.toBeNull();
    expect(mainLiteral).toBe(rendererLiteral);
    // 字面量自锁：两边一起漂移时上面的镜像锁不会红，这里钉住约定值（同 resource-helpers.test.ts）
    expect(mainLiteral).toBe("'plugin_disabled'");
  });

  it('契约：主进程 sessionMembersReadOnly 与本 helper 同义（读主进程源码）', () => {
    const src = readSource(MAIN_SESSION_OPS);
    expect(src).toMatch(/export function sessionMembersReadOnly\([^)]*\): boolean/);
    expect(src).toMatch(/unavailableReason/);
  });

  it('契约：两边的 sessionMembersReadOnly 是同一个 return 表达式（只比对空白以外的每个字符）', () => {
    // 抽「函数体以 return 开头」的返回表达式，必须恰好抽到一处——零处说明主进程那边的函数体
    // 不再是这个形状（return 之前多了一道判断、签名改了等），此时上面的底线断言可能照样绿，这里必须红
    const RETURN_EXPR =
      /export function sessionMembersReadOnly\([^)]*\)\s*:\s*boolean\s*\{\s*return\s+([^;]+);/g;
    const extract = (src: string): string[] =>
      [...src.matchAll(RETURN_EXPR)].map((m) => m[1] ?? '');
    const normalize = (expr: string): string => expr.replace(/\s+/g, ' ').trim();
    const mainExprs = extract(readSource(MAIN_SESSION_OPS));
    const helperExprs = extract(readSource(HELPER));
    expect(mainExprs, '主进程 sessionMembersReadOnly 应抽到恰好一处 return 表达式').toHaveLength(1);
    expect(helperExprs, '渲染层 sessionMembersReadOnly 应抽到恰好一处 return 表达式').toHaveLength(
      1,
    );
    expect(normalize(mainExprs[0] ?? '')).toBe(normalize(helperExprs[0] ?? ''));
  });
});
