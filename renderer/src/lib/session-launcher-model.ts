// renderer/src/lib/session-launcher-model.ts
//
// 统一会话发起器纯视图模型与克隆目标推导（spec 2026-12-14 §3.2 / §3.4 / §4.4，Task 2）：
//   - 严格遵守插件总闸硬规则（Review Focus #3）：选择类列表一律经 availableMembers 现算过滤，
//     停用插件的智能体、队长停用的团队、含停用成员的临时组合在全部分段与搜索池中隐藏；
//     因只做读时过滤不删存储，插件重新启用后自动恢复；
//   - 推荐页补齐逻辑：pinned + recent < 7 时顺延补齐不重复团队（至多 2 条）+ 智能体到 7 条；
//   - 跨类型模糊搜索（裁定 D3）：复用 fuzzyFilterRecords（名称 weight 2 fuzzy，描述 weight 1 substring），
//     并计算精确半开高亮区间 `[start, end)`，超 10 条截断并标记 truncated；
//   - deriveCloneTarget（Review Focus #5）：挂团走 team，无团严检原 leader 可用性，绝不静默换人。
import type {
  AgentDefinition,
  CollabTarget,
  SessionSummary,
  Team,
  WorkspaceAgentMember,
} from '../ipc/types';
import { availableMembers, isMemberOnline } from './member-status';
import { isRemoteSession } from './remote-session';
import {
  fuzzyFilterRecords,
  normalizeSearchText,
  tokenizeQuery,
  type MatchMode,
  type SearchField,
} from './fuzzy-match';
import { targetKeyOf, type LauncherPrefs, type LauncherPreset } from './session-launcher-prefs';

export interface ResolvedLauncherItem {
  key: string;
  preset: LauncherPreset;
  kind: 'agent' | 'team' | 'members';
  name: string;
  description: string;
  emojis: string[];
  online?: boolean;
  isDefault?: boolean;
  isPinned: boolean;
  usedAt?: number;
  memberCount?: number;
  leaderName?: string;
}

/** 推荐页首屏目标展示条数与团队补齐上限（spec §3.2） */
const RECOMMENDED_TARGET_COUNT = 7;
const MAX_RECOMMENDED_FILL_TEAMS = 2;

/** 搜索态最多直接展示条数（超出提示继续输入以缩小范围，spec §3.2） */
const MAX_SEARCH_RESULTS = 10;

/** 判定团队队长在当前工作空间是否可用 */
function resolveAvailableTeamLeader(
  team: Team,
  availMemberById: ReadonlyMap<string, WorkspaceAgentMember>,
): WorkspaceAgentMember | null {
  const leader = availMemberById.get(team.leaderInstanceId);
  if (!leader) return null;
  // 若 team.members 中也携带了 leader 快照且标记了不可用，以严格口径拒绝
  const teamLeaderEntry = team.members.find((m) => m.instanceId === team.leaderInstanceId);
  if (teamLeaderEntry && teamLeaderEntry.unavailableReason != null) return null;
  return leader;
}

/** 将单个可用智能体成员映射为发起器条目 */
function buildAgentItem(
  member: WorkspaceAgentMember,
  defById: ReadonlyMap<string, AgentDefinition>,
  defaultAgentInstanceId: string | null,
  pinnedKeys: ReadonlySet<string>,
  usedAtByKey: ReadonlyMap<string, number>,
): ResolvedLauncherItem {
  const preset: LauncherPreset = { kind: 'agent', instanceId: member.instanceId };
  const key = targetKeyOf(preset);
  const usedAt = usedAtByKey.get(key);
  return {
    key,
    preset,
    kind: 'agent',
    name: member.agentName,
    description: defById.get(member.agentDefinitionId)?.description ?? '',
    emojis: member.iconEmoji ? [member.iconEmoji] : [],
    online: isMemberOnline(member),
    isDefault: defaultAgentInstanceId !== null && member.instanceId === defaultAgentInstanceId,
    isPinned: pinnedKeys.has(key),
    ...(usedAt !== undefined ? { usedAt } : {}),
  };
}

/** 将队长可用的团队映射为发起器条目（不可用非队长成员不泄露进描述/头像/人数） */
function buildTeamItem(
  team: Team,
  leader: WorkspaceAgentMember,
  availMemberById: ReadonlyMap<string, WorkspaceAgentMember>,
  pinnedKeys: ReadonlySet<string>,
  usedAtByKey: ReadonlyMap<string, number>,
): ResolvedLauncherItem {
  const preset: LauncherPreset = { kind: 'team', teamId: team.id };
  const key = targetKeyOf(preset);
  const usedAt = usedAtByKey.get(key);

  // 只纳入当前工作空间可用成员（队长置首，其余保持原序）
  const effectiveMembers: WorkspaceAgentMember[] = [leader];
  const seen = new Set<string>([leader.instanceId]);
  for (const m of team.members) {
    if (seen.has(m.instanceId)) continue;
    if (m.unavailableReason != null) continue;
    const wsMember = availMemberById.get(m.instanceId);
    if (!wsMember) continue;
    seen.add(m.instanceId);
    effectiveMembers.push(wsMember);
  }

  const emojis = team.iconEmoji
    ? [team.iconEmoji]
    : effectiveMembers
        .slice(0, 2)
        .map((m) => m.iconEmoji)
        .filter((e) => e.length > 0);

  return {
    key,
    preset,
    kind: 'team',
    name: team.name,
    description: effectiveMembers.map((m) => m.agentName).join('、'),
    emojis,
    isPinned: pinnedKeys.has(key),
    ...(usedAt !== undefined ? { usedAt } : {}),
    memberCount: effectiveMembers.length,
    leaderName: leader.agentName,
  };
}

/** 将一条持久化预设现算解析为展示条目；任一依赖目标不可用或已删除返回 null（读时隐藏） */
function resolvePresetItem(
  preset: LauncherPreset,
  opts: {
    isPinned: boolean;
    usedAt?: number;
    agentItemById: ReadonlyMap<string, ResolvedLauncherItem>;
    teamItemById: ReadonlyMap<string, ResolvedLauncherItem>;
    availMemberById: ReadonlyMap<string, WorkspaceAgentMember>;
  },
): ResolvedLauncherItem | null {
  if (preset.kind === 'agent') {
    const base = opts.agentItemById.get(preset.instanceId);
    if (!base) return null;
    return {
      ...base,
      isPinned: opts.isPinned,
      ...(opts.usedAt !== undefined ? { usedAt: opts.usedAt } : {}),
    };
  }

  if (preset.kind === 'team') {
    const base = opts.teamItemById.get(preset.teamId);
    if (!base) return null;
    return {
      ...base,
      isPinned: opts.isPinned,
      ...(opts.usedAt !== undefined ? { usedAt: opts.usedAt } : {}),
    };
  }

  // members：任一成员不可用即整体隐藏（不悄悄剔人后冒充原组合，spec §4.4）
  const leader = opts.availMemberById.get(preset.leaderInstanceId);
  if (!leader) return null;

  const orderedMembers: WorkspaceAgentMember[] = [leader];
  const seen = new Set<string>([leader.instanceId]);
  for (const id of preset.instanceIds) {
    if (seen.has(id)) continue;
    const member = opts.availMemberById.get(id);
    if (!member) return null;
    seen.add(id);
    orderedMembers.push(member);
  }

  const key = targetKeyOf(preset);
  const emojis = orderedMembers
    .slice(0, 2)
    .map((m) => m.iconEmoji)
    .filter((e) => e.length > 0);

  return {
    key,
    preset,
    kind: 'members',
    name: orderedMembers.map((m) => m.agentName).join(' + '),
    description: `主 Agent：${leader.agentName}`,
    emojis,
    isPinned: opts.isPinned,
    ...(opts.usedAt !== undefined ? { usedAt: opts.usedAt } : {}),
    memberCount: orderedMembers.length,
    leaderName: leader.agentName,
  };
}

/** 现算发起器全部展示集合（常用 / 最近 / 推荐补齐 / 团队 / 智能体 / 搜索池 / 未加入定义） */
export function resolveLauncherCollections(input: {
  members: WorkspaceAgentMember[];
  teams: Team[];
  definitions: AgentDefinition[];
  defaultAgentInstanceId: string | null;
  prefs: LauncherPrefs;
}): {
  pinned: ResolvedLauncherItem[];
  recent: ResolvedLauncherItem[];
  recommendedFillTeams: ResolvedLauncherItem[];
  recommendedFillAgents: ResolvedLauncherItem[];
  teams: ResolvedLauncherItem[];
  agents: ResolvedLauncherItem[];
  searchablePool: ResolvedLauncherItem[];
  notJoinedDefs: AgentDefinition[];
} {
  const { members, teams, definitions, defaultAgentInstanceId, prefs } = input;

  // 仅保留当前工作空间可用的成员（插件总闸硬规则）
  const availMembers = availableMembers(members);
  const availMemberById = new Map<string, WorkspaceAgentMember>(
    availMembers.map((m) => [m.instanceId, m]),
  );
  const defById = new Map<string, AgentDefinition>(definitions.map((d) => [d.id, d]));

  const pinnedKeys = new Set<string>(prefs.pinned.map((p) => targetKeyOf(p.preset)));
  const usedAtByKey = new Map<string, number>(
    prefs.recent.map((r) => [targetKeyOf(r.preset), r.usedAt]),
  );

  // 未加入本工作空间的可用定义（「已加入」按全部成员判，避免把插件停用的已加入成员误算为未加入）
  const joinedDefIds = new Set<string>(members.map((m) => m.agentDefinitionId));
  const notJoinedDefs = availableMembers(definitions).filter((d) => !joinedDefIds.has(d.id));

  // 智能体列表：默认智能体排首位，其余保持原成员序
  const orderedMembers =
    defaultAgentInstanceId !== null && availMemberById.has(defaultAgentInstanceId)
      ? [
          availMemberById.get(defaultAgentInstanceId)!,
          ...availMembers.filter((m) => m.instanceId !== defaultAgentInstanceId),
        ]
      : availMembers;

  const agentItems: ResolvedLauncherItem[] = orderedMembers.map((m) =>
    buildAgentItem(m, defById, defaultAgentInstanceId, pinnedKeys, usedAtByKey),
  );
  const agentItemById = new Map<string, ResolvedLauncherItem>(
    agentItems.map((item) => [
      (item.preset as { kind: 'agent'; instanceId: string }).instanceId,
      item,
    ]),
  );

  // 团队列表：队长不可用则隐藏，非队长不可用时团队仍可用
  const teamItems: ResolvedLauncherItem[] = [];
  const teamItemById = new Map<string, ResolvedLauncherItem>();
  for (const team of teams) {
    const leader = resolveAvailableTeamLeader(team, availMemberById);
    if (!leader) continue;
    const item = buildTeamItem(team, leader, availMemberById, pinnedKeys, usedAtByKey);
    teamItems.push(item);
    teamItemById.set(team.id, item);
  }

  // 区块 A：常用置顶（读时过滤不可用项，保持置顶顺序）
  const pinned: ResolvedLauncherItem[] = [];
  const resolvedPinnedKeys = new Set<string>();
  for (const entry of prefs.pinned) {
    const entryKey = targetKeyOf(entry.preset);
    const item = resolvePresetItem(entry.preset, {
      isPinned: true,
      usedAt: usedAtByKey.get(entryKey),
      agentItemById,
      teamItemById,
      availMemberById,
    });
    if (!item || resolvedPinnedKeys.has(item.key)) continue;
    resolvedPinnedKeys.add(item.key);
    pinned.push(item);
  }

  // 区块 B：最近使用（自动去重已在常用中的同键条目 + 读时过滤不可用项）
  const recent: ResolvedLauncherItem[] = [];
  const resolvedRecentKeys = new Set<string>();
  for (const entry of prefs.recent) {
    const entryKey = targetKeyOf(entry.preset);
    if (resolvedPinnedKeys.has(entryKey)) continue;
    const item = resolvePresetItem(entry.preset, {
      isPinned: false,
      usedAt: entry.usedAt,
      agentItemById,
      teamItemById,
      availMemberById,
    });
    if (!item || resolvedPinnedKeys.has(item.key) || resolvedRecentKeys.has(item.key)) continue;
    resolvedRecentKeys.add(item.key);
    recent.push(item);
  }

  // 推荐页顺延补齐：pinned + recent < 7 时补不重复团队（至多 2 条）与智能体至总计 7 条
  const recommendedFillTeams: ResolvedLauncherItem[] = [];
  const recommendedFillAgents: ResolvedLauncherItem[] = [];
  let remaining = RECOMMENDED_TARGET_COUNT - (pinned.length + recent.length);
  if (remaining > 0) {
    const shownKeys = new Set<string>([...resolvedPinnedKeys, ...resolvedRecentKeys]);
    for (const t of teamItems) {
      if (recommendedFillTeams.length >= MAX_RECOMMENDED_FILL_TEAMS || remaining <= 0) break;
      if (shownKeys.has(t.key)) continue;
      recommendedFillTeams.push(t);
      shownKeys.add(t.key);
      remaining -= 1;
    }
    for (const a of agentItems) {
      if (remaining <= 0) break;
      if (shownKeys.has(a.key)) continue;
      recommendedFillAgents.push(a);
      shownKeys.add(a.key);
      remaining -= 1;
    }
  }

  // 搜索池并集（裁定 D3）：全部可用团队 + 全部可用智能体 + 常用/最近中的有效 members 组合（按键去重）
  const searchablePool: ResolvedLauncherItem[] = [];
  const poolKeys = new Set<string>();
  const pushUnique = (item: ResolvedLauncherItem): void => {
    if (poolKeys.has(item.key)) return;
    poolKeys.add(item.key);
    searchablePool.push(item);
  };
  for (const t of teamItems) pushUnique(t);
  for (const a of agentItems) pushUnique(a);
  for (const p of pinned) {
    if (p.kind === 'members') pushUnique(p);
  }
  for (const r of recent) {
    if (r.kind === 'members') pushUnique(r);
  }

  return {
    pinned,
    recent,
    recommendedFillTeams,
    recommendedFillAgents,
    teams: teamItems,
    agents: agentItems,
    searchablePool,
    notJoinedDefs,
  };
}

/**
 * 计算字段命中高亮区间（半开 `[start, end)`，按升序合并重叠与相邻片段）。
 * 与 fuzzy-match.ts 的打分策略保持一致：优先连续子串，fuzzy 模式下未中连续子串则走
 * fzf 双遍反向收紧子序列窗口；substring 模式只标连续子串。
 */
function computeMatchRanges(
  text: string,
  tokens: readonly string[],
  mode: MatchMode,
): Array<[number, number]> {
  if (text.length === 0 || tokens.length === 0) return [];
  const norm = normalizeSearchText(text);
  const maxLen = text.length;
  const intervals: Array<[number, number]> = [];

  for (const token of tokens) {
    if (token.length === 0) continue;
    const subIdx = norm.indexOf(token);
    if (subIdx !== -1) {
      const start = Math.min(subIdx, maxLen);
      const end = Math.min(subIdx + token.length, maxLen);
      if (end > start) intervals.push([start, end]);
      continue;
    }

    if (mode !== 'fuzzy') continue;

    // 前向扫描定位最靠前子序列终点
    let pos = norm.indexOf(token.charAt(0));
    if (pos === -1) continue;
    const firstMatch = pos;
    let matchedAll = true;
    for (let ti = 1; ti < token.length; ti++) {
      pos = norm.indexOf(token.charAt(ti), pos + 1);
      if (pos === -1) {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) continue;
    const lastMatch = pos;

    // 反向收紧得到最紧密的命中字符位置集合
    let bti = token.length - 1;
    for (let ni = lastMatch; ni >= firstMatch && bti >= 0; ni--) {
      if (norm.charCodeAt(ni) === token.charCodeAt(bti)) {
        if (ni < maxLen) intervals.push([ni, ni + 1]);
        bti -= 1;
      }
    }
  }

  if (intervals.length <= 1) return intervals;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i]!;
    const prev = merged[merged.length - 1]!;
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

const LAUNCHER_SEARCH_FIELDS = (item: ResolvedLauncherItem): readonly SearchField[] => [
  { text: item.name, weight: 2, mode: 'fuzzy' },
  { text: item.description, weight: 1, mode: 'substring' },
];

/** 跨类型模糊搜索（名称 weight 2 fuzzy + 描述 weight 1 substring，最多展示 10 条） */
export function searchLauncherItems(
  pool: ResolvedLauncherItem[],
  query: string,
): {
  items: Array<{
    item: ResolvedLauncherItem;
    nameRanges: Array<[number, number]>;
    descRanges: Array<[number, number]>;
  }>;
  totalMatched: number;
  truncated: boolean;
} {
  const tokens = tokenizeQuery(normalizeSearchText(query));
  const filtered = fuzzyFilterRecords(pool, query, LAUNCHER_SEARCH_FIELDS, {
    limit: MAX_SEARCH_RESULTS,
  });

  const items = filtered.items.map((item) => ({
    item,
    nameRanges: computeMatchRanges(item.name, tokens, 'fuzzy'),
    descRanges: computeMatchRanges(item.description, tokens, 'substring'),
  }));

  return {
    items,
    totalMatched: filtered.totalMatched,
    truncated: filtered.totalMatched > items.length,
  };
}

/**
 * 从存量会话推导「用相同成员新开会话」的目标与归组（spec §3.4，Review Focus #5）：
 *   - task_execution 会话一律拒绝；
 *   - 挂团会话（teamId !== null）：团队存在且队长可用 → `{ type: 'team', teamId }`，否则报错；
 *   - 无团会话：必须存在原 isLeader 且仍在当前工作空间可用，绝不静默替换主智能体。
 */
export function deriveCloneTarget(
  session: SessionSummary,
  members: WorkspaceAgentMember[],
  teams: Team[],
): { ok: true; target: CollabTarget; groupId: string | null } | { ok: false; error: string } {
  if (session.kind === 'task_execution') {
    return { ok: false, error: '任务执行会话不支持用相同成员新开会话' };
  }

  // 远端绑定会话（任务 12，设计 §7.7）：成员在对端节点，本机没有可复制的班底。
  // 列表右键菜单已隐藏该项，这里是 store 入口的兜底（主进程建会闸之外的第二道）
  if (isRemoteSession(session)) {
    return { ok: false, error: '远端会话不支持用相同成员新开会话' };
  }

  const availMemberById = new Map<string, WorkspaceAgentMember>(
    availableMembers(members).map((m) => [m.instanceId, m]),
  );

  // 挂团会话：直接按原团队新建（自动享有最新团队成员与附加能力）
  if (session.teamId !== null) {
    const team = teams.find((t) => t.id === session.teamId);
    if (!team) {
      return { ok: false, error: '原会话所属团队已不存在，无法按原团队新开会话' };
    }
    const leader = resolveAvailableTeamLeader(team, availMemberById);
    if (!leader) {
      const leaderDisabled = members.some(
        (m) => m.instanceId === team.leaderInstanceId && m.unavailableReason != null,
      );
      return {
        ok: false,
        error: leaderDisabled
          ? '团队队长所属插件在本工作空间已停用，无法新开会话'
          : '团队队长已移出工作空间或不可用，无法新开会话',
      };
    }
    return {
      ok: true,
      target: { type: 'team', teamId: team.id },
      groupId: session.groupId,
    };
  }

  // 无团会话：严检原 leader 仍在场且可用，绝不静默换人
  if (session.members.length === 0) {
    return { ok: false, error: '原会话无可用成员，无法用相同成员新开会话' };
  }

  const origLeader = session.members.find((m) => m.isLeader);
  if (!origLeader) {
    return { ok: false, error: '原会话主智能体已移出或不可用，无法用相同成员新开会话' };
  }

  if (origLeader.unavailableReason != null || !availMemberById.has(origLeader.instanceId)) {
    const leaderDisabled =
      origLeader.unavailableReason != null ||
      members.some((m) => m.instanceId === origLeader.instanceId && m.unavailableReason != null);
    return {
      ok: false,
      error: leaderDisabled
        ? '原会话主智能体所属插件在本工作空间已停用，无法新开会话'
        : '原会话主智能体已移出工作空间或不可用，无法新开会话',
    };
  }

  const validIds: string[] = [];
  const seen = new Set<string>();
  for (const m of session.members) {
    if (seen.has(m.instanceId)) continue;
    if (m.unavailableReason != null) continue;
    if (!availMemberById.has(m.instanceId)) continue;
    seen.add(m.instanceId);
    validIds.push(m.instanceId);
  }

  if (validIds.length === 1) {
    return {
      ok: true,
      target: { type: 'agent', instanceId: validIds[0]! },
      groupId: session.groupId,
    };
  }

  return {
    ok: true,
    target: {
      type: 'members',
      instanceIds: validIds,
      leaderInstanceId: origLeader.instanceId,
    },
    groupId: session.groupId,
  };
}
