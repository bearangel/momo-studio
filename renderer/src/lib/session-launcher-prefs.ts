// renderer/src/lib/session-launcher-prefs.ts
//
// 统一会话发起器「常用置顶 / 最近使用」持久化（spec 2026-12-14 §4.4，Task 2）：
//   - 按工作空间隔离存储键 `momo.sessionLauncher.prefs.v1.<workspaceId>`，不新增 SQLite 迁移；
//   - 规范化键 TargetKey 是去重与匹配的唯一依据：
//       agent:<instanceId>
//       team:<teamId>
//       members:<leaderInstanceId>:<排序后的非 leader instanceIds 逗号拼接>
//   - 置顶上限 6 条（按置顶顺序，满 6 条不挤掉已有项），最近使用 LRU 封顶 5 条；
//   - 读时严格校验与 try/catch 容错，写失败静默（隐私模式 / 配额上限不阻塞交互）；
//   - 工作空间删除成功后清掉它的整把键（`clearLauncherPrefs`，由 `workspace.store.remove` 调用）。
import type { CollabTarget } from '../ipc/types';

export type LauncherPreset =
  | { kind: 'agent'; instanceId: string }
  | { kind: 'team'; teamId: string }
  | { kind: 'members'; instanceIds: string[]; leaderInstanceId: string };

export interface PinnedLauncherEntry {
  key: string;
  preset: LauncherPreset;
  pinnedAt: number;
}

export interface RecentLauncherEntry {
  key: string;
  preset: LauncherPreset;
  usedAt: number;
}

export interface LauncherPrefs {
  pinned: PinnedLauncherEntry[];
  recent: RecentLauncherEntry[];
}

/**
 * 工作空间现存对象 id 集合（含插件已停用的成员与团队，I-7）：
 * togglePinnedPreset 据此仅清理已彻底删除的孤立置顶，保留插件停用项以便重新启用后自动恢复。
 */
export interface LauncherLiveIds {
  memberIds: ReadonlySet<string>;
  teamIds: ReadonlySet<string>;
}

/** 常用置顶上限（spec §3.2 / §4.4） */
export const MAX_PINNED_PRESETS = 6;

/** 最近使用上限（spec §3.2 / §4.4） */
export const MAX_RECENT_PRESETS = 5;

const STORAGE_KEY_PREFIX = 'momo.sessionLauncher.prefs.v1.';

function storageKey(workspaceId: string): string {
  return `${STORAGE_KEY_PREFIX}${workspaceId}`;
}

function emptyPrefs(): LauncherPrefs {
  return { pinned: [], recent: [] };
}

/** 去重并规范化 members 列表（确保包含 leaderInstanceId） */
function normalizeMemberIds(instanceIds: readonly string[], leaderInstanceId: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of instanceIds) {
    if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (leaderInstanceId.length > 0 && !seen.has(leaderInstanceId)) {
    out.unshift(leaderInstanceId);
  }
  return out;
}

/** 深拷贝并规整 preset，避免外部修改数组引用污染存储态 */
function clonePreset(preset: LauncherPreset): LauncherPreset {
  if (preset.kind === 'agent') {
    return { kind: 'agent', instanceId: preset.instanceId };
  }
  if (preset.kind === 'team') {
    return { kind: 'team', teamId: preset.teamId };
  }
  return {
    kind: 'members',
    instanceIds: normalizeMemberIds(preset.instanceIds, preset.leaderInstanceId),
    leaderInstanceId: preset.leaderInstanceId,
  };
}

/** 生成目标规范化键（members 忽略非 leader 成员顺序、去重并区分不同 leader） */
export function targetKeyOf(preset: LauncherPreset): string {
  if (preset.kind === 'agent') return `agent:${preset.instanceId}`;
  if (preset.kind === 'team') return `team:${preset.teamId}`;
  const others = Array.from(
    new Set(preset.instanceIds.filter((id) => id !== preset.leaderInstanceId && id.length > 0)),
  ).sort();
  return `members:${preset.leaderInstanceId}:${others.join(',')}`;
}

/** CollabTarget → LauncherPreset（去重后仅 1 名成员的 members 归一为 agent，与主进程单人归 quick 同口径） */
export function presetFromTarget(target: CollabTarget): LauncherPreset {
  if (target.type === 'agent') {
    return { kind: 'agent', instanceId: target.instanceId };
  }
  if (target.type === 'team') {
    return { kind: 'team', teamId: target.teamId };
  }
  const ids = normalizeMemberIds(target.instanceIds, target.leaderInstanceId);
  if (ids.length === 1) {
    return { kind: 'agent', instanceId: ids[0]! };
  }
  return {
    kind: 'members',
    instanceIds: ids,
    leaderInstanceId: target.leaderInstanceId,
  };
}

/** LauncherPreset → CollabTarget */
export function targetFromPreset(preset: LauncherPreset): CollabTarget {
  if (preset.kind === 'agent') {
    return { type: 'agent', instanceId: preset.instanceId };
  }
  if (preset.kind === 'team') {
    return { type: 'team', teamId: preset.teamId };
  }
  return {
    type: 'members',
    instanceIds: [...preset.instanceIds],
    leaderInstanceId: preset.leaderInstanceId,
  };
}

/** 校验并反序列化单条 preset（字段非法返回 null） */
function parsePreset(raw: unknown): LauncherPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'agent') {
    if (typeof obj.instanceId !== 'string' || obj.instanceId.trim().length === 0) return null;
    return { kind: 'agent', instanceId: obj.instanceId };
  }
  if (obj.kind === 'team') {
    if (typeof obj.teamId !== 'string' || obj.teamId.trim().length === 0) return null;
    return { kind: 'team', teamId: obj.teamId };
  }
  if (obj.kind === 'members') {
    if (typeof obj.leaderInstanceId !== 'string' || obj.leaderInstanceId.trim().length === 0) {
      return null;
    }
    if (!Array.isArray(obj.instanceIds)) return null;
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const item of obj.instanceIds) {
      if (typeof item !== 'string' || item.trim().length === 0) return null;
      if (!seen.has(item)) {
        seen.add(item);
        ids.push(item);
      }
    }
    // leader 必须落在 instanceIds 中，避免畸形数据
    if (ids.length === 0 || !seen.has(obj.leaderInstanceId)) return null;
    return { kind: 'members', instanceIds: ids, leaderInstanceId: obj.leaderInstanceId };
  }
  return null;
}

/** 读取指定工作空间的发起器偏好；JSON 损坏或字段异常时安全回落 */
export function loadLauncherPrefs(workspaceId: string): LauncherPrefs {
  if (!workspaceId) return emptyPrefs();
  try {
    const raw = localStorage.getItem(storageKey(workspaceId));
    if (!raw) return emptyPrefs();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyPrefs();
    const rec = parsed as Record<string, unknown>;

    const pinned: PinnedLauncherEntry[] = [];
    const seenPinned = new Set<string>();
    if (Array.isArray(rec.pinned)) {
      for (const item of rec.pinned) {
        if (pinned.length >= MAX_PINNED_PRESETS) break;
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const preset = parsePreset(entry.preset);
        if (!preset) continue;
        if (typeof entry.pinnedAt !== 'number' || !Number.isFinite(entry.pinnedAt)) continue;
        const key = targetKeyOf(preset);
        if (seenPinned.has(key)) continue;
        seenPinned.add(key);
        pinned.push({ key, preset, pinnedAt: entry.pinnedAt });
      }
    }

    const recent: RecentLauncherEntry[] = [];
    const seenRecent = new Set<string>();
    if (Array.isArray(rec.recent)) {
      for (const item of rec.recent) {
        if (recent.length >= MAX_RECENT_PRESETS) break;
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const preset = parsePreset(entry.preset);
        if (!preset) continue;
        if (typeof entry.usedAt !== 'number' || !Number.isFinite(entry.usedAt)) continue;
        const key = targetKeyOf(preset);
        if (seenRecent.has(key)) continue;
        seenRecent.add(key);
        recent.push({ key, preset, usedAt: entry.usedAt });
      }
    }

    return { pinned, recent };
  } catch {
    return emptyPrefs();
  }
}

function persistLauncherPrefs(workspaceId: string, prefs: LauncherPrefs): void {
  if (!workspaceId) return;
  try {
    localStorage.setItem(storageKey(workspaceId), JSON.stringify(prefs));
  } catch {
    // localStorage 不可用（隐私模式 / 配额）不阻塞交互
  }
}

/**
 * 清掉指定工作空间的整把偏好键（工作空间删除成功后由 `workspace.store.remove` 调用，
 * 设计 docs/specs/2026-12-19-workspace-delete-teardown-design.md §5.7）。
 * 尽力而为：键不存在时本就是 no-op；localStorage 不可用时只留痕（console.warn）、不向上抛
 * ——偏好清理发生在删除已经成功之后，不能把它报成一次失败的删除。
 */
export function clearLauncherPrefs(workspaceId: string): void {
  const key = storageKey(workspaceId);
  try {
    localStorage.removeItem(key);
  } catch (error) {
    // localStorage 不可用（隐私模式 / 安全上下文拒绝）：孤儿偏好键无害，不向上抛；
    // 留痕与另两把键的清理函数同一句文案（三把键的清理由 workspace.store.remove 依次调用）
    console.warn('清理工作空间本地偏好失败', { workspaceId, key, error });
  }
}

/** 记录最近使用（LRU 置顶、同键去重提升、封顶 MAX_RECENT_PRESETS=5） */
export function recordRecentPreset(
  workspaceId: string,
  preset: LauncherPreset,
  now: number = Date.now(),
): LauncherPrefs {
  const cur = loadLauncherPrefs(workspaceId);
  const normalized = clonePreset(preset);
  const key = targetKeyOf(normalized);
  const nextRecent: RecentLauncherEntry[] = [
    { key, preset: normalized, usedAt: now },
    ...cur.recent.filter((entry) => entry.key !== key),
  ].slice(0, MAX_RECENT_PRESETS);

  const next: LauncherPrefs = { pinned: cur.pinned, recent: nextRecent };
  persistLauncherPrefs(workspaceId, next);
  return next;
}

/** 判定置顶条目引用的对象是否仍存在于工作空间中（含已停用插件对象） */
function isPresetAlive(preset: LauncherPreset, liveIds: LauncherLiveIds): boolean {
  if (preset.kind === 'agent') {
    return liveIds.memberIds.has(preset.instanceId);
  }
  if (preset.kind === 'team') {
    return liveIds.teamIds.has(preset.teamId);
  }
  return (
    liveIds.memberIds.has(preset.leaderInstanceId) &&
    preset.instanceIds.every((id) => liveIds.memberIds.has(id))
  );
}

/** 切换置顶状态（上限 6 条，满额拒绝且不挤掉已有项；取消置顶立即释放槽位；传 liveIds 时先清理已删孤立置顶） */
export function togglePinnedPreset(
  workspaceId: string,
  preset: LauncherPreset,
  now: number = Date.now(),
  liveIds?: LauncherLiveIds,
): { prefs: LauncherPrefs; pinned: boolean; limitReached: boolean } {
  const cur = loadLauncherPrefs(workspaceId);
  const normalized = clonePreset(preset);
  const key = targetKeyOf(normalized);

  if (cur.pinned.some((entry) => entry.key === key)) {
    const next: LauncherPrefs = {
      pinned: cur.pinned.filter((entry) => entry.key !== key),
      recent: cur.recent,
    };
    persistLauncherPrefs(workspaceId, next);
    return { prefs: next, pinned: false, limitReached: false };
  }

  const livePinned = liveIds
    ? cur.pinned.filter((entry) => isPresetAlive(entry.preset, liveIds))
    : cur.pinned;

  if (livePinned.length >= MAX_PINNED_PRESETS) {
    return { prefs: cur, pinned: false, limitReached: true };
  }

  const next: LauncherPrefs = {
    pinned: [...livePinned, { key, preset: normalized, pinnedAt: now }],
    recent: cur.recent,
  };
  persistLauncherPrefs(workspaceId, next);
  return { prefs: next, pinned: true, limitReached: false };
}
