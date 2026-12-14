// renderer/src/lib/session-launcher-prefs.test.ts
//
// 发起器「常用置顶 / 最近使用」持久化单测（spec 2026-12-14 §4.4，Task 2）：
//   - targetKeyOf 规范化键：members 忽略非 leader 顺序、区分不同 leader
//   - presetFromTarget / targetFromPreset 互转
//   - recordRecentPreset LRU 置顶且封顶 5 条
//   - togglePinnedPreset 置顶上限 6 条（第 7 条不挤掉已有项、limitReached=true），取消置顶立即释放槽位
//   - 损坏 JSON / 非法结构安全回落空表；不同 workspaceId 键隔离
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  MAX_PINNED_PRESETS,
  MAX_RECENT_PRESETS,
  targetKeyOf,
  presetFromTarget,
  targetFromPreset,
  loadLauncherPrefs,
  recordRecentPreset,
  togglePinnedPreset,
  type LauncherPreset,
} from './session-launcher-prefs';

const STORAGE_PREFIX = 'momo.sessionLauncher.prefs.v1.';

describe('session-launcher-prefs', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe('targetKeyOf 与 target/preset 互转', () => {
    it('agent / team 规范化键格式正确', () => {
      expect(targetKeyOf({ kind: 'agent', instanceId: 'inst-1' })).toBe('agent:inst-1');
      expect(targetKeyOf({ kind: 'team', teamId: 'team-1' })).toBe('team:team-1');
    });

    it('members 忽略非 leader 成员顺序、去重重复 id，且区分不同 leader', () => {
      const key1 = targetKeyOf({
        kind: 'members',
        instanceIds: ['inst-a', 'inst-c', 'inst-b'],
        leaderInstanceId: 'inst-a',
      });
      const key2 = targetKeyOf({
        kind: 'members',
        instanceIds: ['inst-b', 'inst-a', 'inst-c', 'inst-b'],
        leaderInstanceId: 'inst-a',
      });
      const keyDifferentLeader = targetKeyOf({
        kind: 'members',
        instanceIds: ['inst-a', 'inst-b', 'inst-c'],
        leaderInstanceId: 'inst-b',
      });

      expect(key1).toBe('members:inst-a:inst-b,inst-c');
      expect(key2).toBe(key1);
      expect(keyDifferentLeader).toBe('members:inst-b:inst-a,inst-c');
      expect(keyDifferentLeader).not.toBe(key1);
    });

    it('presetFromTarget 与 targetFromPreset 正确互转（单元素 members 归一为 agent）', () => {
      expect(presetFromTarget({ type: 'agent', instanceId: 'inst-1' })).toEqual({
        kind: 'agent',
        instanceId: 'inst-1',
      });
      expect(presetFromTarget({ type: 'team', teamId: 'team-1' })).toEqual({
        kind: 'team',
        teamId: 'team-1',
      });
      expect(
        presetFromTarget({
          type: 'members',
          instanceIds: ['inst-1', 'inst-2'],
          leaderInstanceId: 'inst-1',
        }),
      ).toEqual({
        kind: 'members',
        instanceIds: ['inst-1', 'inst-2'],
        leaderInstanceId: 'inst-1',
      });
      // 去重后仅 1 名成员时归一为单 agent（与主进程 single-member → quick 同口径）
      expect(
        presetFromTarget({
          type: 'members',
          instanceIds: ['inst-1', 'inst-1'],
          leaderInstanceId: 'inst-1',
        }),
      ).toEqual({
        kind: 'agent',
        instanceId: 'inst-1',
      });

      expect(targetFromPreset({ kind: 'agent', instanceId: 'inst-1' })).toEqual({
        type: 'agent',
        instanceId: 'inst-1',
      });
      expect(targetFromPreset({ kind: 'team', teamId: 'team-1' })).toEqual({
        type: 'team',
        teamId: 'team-1',
      });
      expect(
        targetFromPreset({
          kind: 'members',
          instanceIds: ['inst-1', 'inst-2'],
          leaderInstanceId: 'inst-1',
        }),
      ).toEqual({
        type: 'members',
        instanceIds: ['inst-1', 'inst-2'],
        leaderInstanceId: 'inst-1',
      });
    });
  });

  describe('recordRecentPreset（LRU 置顶 + 封顶 5 条）', () => {
    it('按最近使用时间置顶、同键去重提升、超过 5 条淘汰最旧', () => {
      expect(MAX_RECENT_PRESETS).toBe(5);
      for (let i = 1; i <= 6; i++) {
        recordRecentPreset('ws-1', { kind: 'agent', instanceId: `a${i}` }, i * 1000);
      }
      const after6 = loadLauncherPrefs('ws-1');
      expect(after6.recent.map((r) => r.key)).toEqual([
        'agent:a6',
        'agent:a5',
        'agent:a4',
        'agent:a3',
        'agent:a2',
      ]);
      expect(after6.recent).toHaveLength(5);

      // 再次使用已在列表中的 a3 → 提升至第 1 位，更新时间，不产生重复
      const bumped = recordRecentPreset('ws-1', { kind: 'agent', instanceId: 'a3' }, 9999);
      expect(bumped.recent.map((r) => r.key)).toEqual([
        'agent:a3',
        'agent:a6',
        'agent:a5',
        'agent:a4',
        'agent:a2',
      ]);
      expect(bumped.recent[0]!.usedAt).toBe(9999);
    });

    it('members 组合不同非 leader 顺序视为同一键并 LRU 置顶', () => {
      recordRecentPreset(
        'ws-1',
        { kind: 'members', instanceIds: ['a', 'b', 'c'], leaderInstanceId: 'a' },
        100,
      );
      recordRecentPreset('ws-1', { kind: 'team', teamId: 't1' }, 200);
      const next = recordRecentPreset(
        'ws-1',
        { kind: 'members', instanceIds: ['c', 'a', 'b'], leaderInstanceId: 'a' },
        300,
      );
      expect(next.recent).toHaveLength(2);
      expect(next.recent[0]!.key).toBe('members:a:b,c');
      expect(next.recent[0]!.usedAt).toBe(300);
    });
  });

  describe('togglePinnedPreset（置顶上限 6 条 + 取消释放槽位）', () => {
    it('最多置顶 6 条；第 7 条返回 limitReached=true 且不挤掉已有项；取消置顶立即释放槽位', () => {
      expect(MAX_PINNED_PRESETS).toBe(6);
      const presets: LauncherPreset[] = Array.from({ length: 7 }, (_, idx) => ({
        kind: 'agent',
        instanceId: `a${idx + 1}`,
      }));

      for (let i = 0; i < 6; i++) {
        const res = togglePinnedPreset('ws-1', presets[i]!, (i + 1) * 100);
        expect(res.pinned).toBe(true);
        expect(res.limitReached).toBe(false);
      }

      // 第 7 条被拒绝，前 6 条保持不变且按置顶顺序排列
      const seventh = togglePinnedPreset('ws-1', presets[6]!, 700);
      expect(seventh.pinned).toBe(false);
      expect(seventh.limitReached).toBe(true);
      expect(seventh.prefs.pinned.map((p) => p.key)).toEqual([
        'agent:a1',
        'agent:a2',
        'agent:a3',
        'agent:a4',
        'agent:a5',
        'agent:a6',
      ]);

      // 取消置顶 a3 → 释放槽位
      const unpinned = togglePinnedPreset('ws-1', presets[2]!, 800);
      expect(unpinned.pinned).toBe(false);
      expect(unpinned.limitReached).toBe(false);
      expect(unpinned.prefs.pinned.map((p) => p.key)).toEqual([
        'agent:a1',
        'agent:a2',
        'agent:a4',
        'agent:a5',
        'agent:a6',
      ]);

      // 此时第 7 条可成功置顶
      const retry = togglePinnedPreset('ws-1', presets[6]!, 900);
      expect(retry.pinned).toBe(true);
      expect(retry.limitReached).toBe(false);
      expect(retry.prefs.pinned.map((p) => p.key)).toEqual([
        'agent:a1',
        'agent:a2',
        'agent:a4',
        'agent:a5',
        'agent:a6',
        'agent:a7',
      ]);
    });

    it('传入 liveIds 时清理已彻底删除的孤立置顶（含 agent / team / 缺员 members），释放槽位使新置顶成功（I-7）', () => {
      // 先占满 6 个槽位：2 个被删智能体、2 个被删团队、2 个缺员临时组合
      togglePinnedPreset('ws-1', { kind: 'agent', instanceId: 'gone-a1' }, 10);
      togglePinnedPreset('ws-1', { kind: 'agent', instanceId: 'gone-a2' }, 20);
      togglePinnedPreset('ws-1', { kind: 'team', teamId: 'gone-t1' }, 30);
      togglePinnedPreset('ws-1', { kind: 'team', teamId: 'gone-t2' }, 40);
      togglePinnedPreset(
        'ws-1',
        { kind: 'members', instanceIds: ['alive-1', 'gone-m1'], leaderInstanceId: 'alive-1' },
        50,
      );
      togglePinnedPreset(
        'ws-1',
        { kind: 'members', instanceIds: ['gone-m2', 'alive-1'], leaderInstanceId: 'gone-m2' },
        60,
      );
      expect(loadLauncherPrefs('ws-1').pinned).toHaveLength(6);

      // 传入工作空间现存对象集（仅包含 alive-1 / alive-2 与 team-alive）
      const res = togglePinnedPreset(
        'ws-1',
        { kind: 'agent', instanceId: 'alive-1' },
        70,
        {
          memberIds: new Set(['alive-1', 'alive-2']),
          teamIds: new Set(['team-alive']),
        },
      );

      expect(res.pinned).toBe(true);
      expect(res.limitReached).toBe(false);
      expect(res.prefs.pinned.map((p) => p.key)).toEqual(['agent:alive-1']);
      expect(loadLauncherPrefs('ws-1').pinned.map((p) => p.key)).toEqual(['agent:alive-1']);
    });

    it('传入 liveIds 时保留仍存在但插件已停用的 6 条置顶，满额仍拒且不丢置顶以便重启用自动恢复（I-7）', () => {
      const disabledIds = ['off-1', 'off-2', 'off-3', 'off-4', 'off-5', 'off-6'];
      for (let i = 0; i < disabledIds.length; i++) {
        togglePinnedPreset('ws-1', { kind: 'agent', instanceId: disabledIds[i]! }, (i + 1) * 10);
      }

      // liveIds 包含工作空间全量现存成员（含插件停用项）
      const res = togglePinnedPreset(
        'ws-1',
        { kind: 'agent', instanceId: 'alive-7' },
        700,
        {
          memberIds: new Set([...disabledIds, 'alive-7']),
          teamIds: new Set(),
        },
      );

      expect(res.pinned).toBe(false);
      expect(res.limitReached).toBe(true);
      expect(res.prefs.pinned.map((p) => p.key)).toEqual(disabledIds.map((id) => `agent:${id}`));
      expect(loadLauncherPrefs('ws-1').pinned.map((p) => p.key)).toEqual(
        disabledIds.map((id) => `agent:${id}`),
      );
    });
  });

  describe('容错与工作空间隔离', () => {
    it('损坏 JSON 或非法结构安全回落空表，不抛错', () => {
      localStorage.setItem(`${STORAGE_PREFIX}ws-bad`, '{not-json');
      expect(loadLauncherPrefs('ws-bad')).toEqual({ pinned: [], recent: [] });

      localStorage.setItem(`${STORAGE_PREFIX}ws-null`, 'null');
      expect(loadLauncherPrefs('ws-null')).toEqual({ pinned: [], recent: [] });

      localStorage.setItem(
        `${STORAGE_PREFIX}ws-dirty`,
        JSON.stringify({
          pinned: [
            { key: 'agent:ok', preset: { kind: 'agent', instanceId: 'ok' }, pinnedAt: 10 },
            { key: 'bad', preset: { kind: 'agent', instanceId: '' }, pinnedAt: 20 },
            { key: 'bad2', preset: { kind: 'unknown' }, pinnedAt: 30 },
            { key: 'bad3', preset: { kind: 'members', instanceIds: ['a'], leaderInstanceId: 'x' }, pinnedAt: 40 },
            'not-an-object',
          ],
          recent: 'not-an-array',
        }),
      );
      const cleaned = loadLauncherPrefs('ws-dirty');
      expect(cleaned.pinned).toHaveLength(1);
      expect(cleaned.pinned[0]!.key).toBe('agent:ok');
      expect(cleaned.recent).toEqual([]);
    });

    it('不同 workspaceId 持久化完全隔离', () => {
      recordRecentPreset('ws-a', { kind: 'agent', instanceId: 'inst-a' }, 100);
      togglePinnedPreset('ws-b', { kind: 'team', teamId: 'team-b' }, 200);

      expect(loadLauncherPrefs('ws-a')).toEqual({
        pinned: [],
        recent: [{ key: 'agent:inst-a', preset: { kind: 'agent', instanceId: 'inst-a' }, usedAt: 100 }],
      });
      expect(loadLauncherPrefs('ws-b')).toEqual({
        pinned: [{ key: 'team:team-b', preset: { kind: 'team', teamId: 'team-b' }, pinnedAt: 200 }],
        recent: [],
      });
    });

    it('localStorage 写失败静默，不中断调用方', () => {
      const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota exceeded');
      });
      expect(() =>
        recordRecentPreset('ws-1', { kind: 'agent', instanceId: 'a1' }, 100),
      ).not.toThrow();
      expect(() =>
        togglePinnedPreset('ws-1', { kind: 'agent', instanceId: 'a1' }, 100),
      ).not.toThrow();
      spy.mockRestore();
    });
  });
});
