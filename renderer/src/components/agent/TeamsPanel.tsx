// renderer/src/components/agent/TeamsPanel.tsx
// AgentsView Tab 2「团队」（spec §6.1）：当前 workspace 的团队卡片列表。
// 团队卡片 = icon + 名称 + Crown leader 标记 + 成员 chips + 编辑/删除。
// 「+ 新建团队」/「编辑」→ TeamDialog（Task 13 接线）；「删除」接线
// agent.store.deleteTeam（spec §7：仅删定义，已建会话快照无感）。
// v2.1 P3：token 全量语义化；👥 → Users lucide、👑 → Crown lucide（P2 先例）；
// leader chip 选中态 accent 形态（surface-active + accent-600/300）。
// 插件总闸（2026-12-05 设计 R6）：团队面板是管理面——所属插件在本工作空间停用的成员与队长保留。
// 2026-12-07 跟进（画法甲）：标记并进成员 chip——不可用成员的 chip 整块换成 warning 档、名字后接
// 「· 插件已停用」；可用成员 / 队长的 chip 样式不变；名字单行截断（title 给全名）。
import { useEffect, useState } from 'react';
import { Crown, MessageSquare, Users } from 'lucide-react';
import { useUiStore } from '../../stores/ui.store';
import { useAgentStore } from '../../stores/agent.store';
import { useSessionStore } from '../../stores/session.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { BADGE_TONE_CLASSES } from '../ui/Badge';
import { cn } from '../../lib/cn';
import { UNAVAILABLE_LABEL, memberStatus } from '../../lib/member-status';
import { TeamDialog } from './TeamDialog';
import type { Team, TeamCapabilities, WorkspaceAgentMember } from '../../ipc/types';

export function TeamsPanel() {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const createCollabSession = useSessionStore((s) => s.createCollabSession);
  const setActiveView = useUiStore((s) => s.setActiveView);
  const { teams, loadTeams, deleteTeam, listTeamCapabilities } = useAgentStore();
  const [createOpen, setCreateOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState<Team | null>(null);
  // 团队附加能力徽标（2026-12-01 团队作用域设计 §8）：按团队读回清单，
  // 失败按空处理（徽标是辅助信息，不弹错）
  const [caps, setCaps] = useState<Record<string, TeamCapabilities>>({});

  useEffect(() => {
    if (workspace) void loadTeams(workspace.id);
  }, [workspace, loadTeams]);

  // 挂载与 teams 变化时逐队读回能力清单（写入 caps 表；teams 刷新后重读）
  useEffect(() => {
    let cancelled = false;
    for (const team of teams) {
      void listTeamCapabilities(team.id)
        .then((c) => {
          if (!cancelled) setCaps((cur) => ({ ...cur, [team.id]: c }));
        })
        .catch(() => {
          // 读失败按无能力处理（不渲染徽标行）
        });
    }
    return () => {
      cancelled = true;
    };
  }, [teams, listTeamCapabilities]);

  // v2.2：agentName 由后端 JOIN definitions 产出（loadMembersByTeam 数据面），不依赖 defMap
  const memberLabel = (member: WorkspaceAgentMember): string => member.agentName;

  const handleStartSession = async (team: Team): Promise<void> => {
    if (!workspace) return;
    const ok = await createCollabSession(workspace.id, undefined, {
      type: 'team',
      teamId: team.id,
    });
    if (ok) {
      setActiveView('im');
    } else {
      const err = useSessionStore.getState().error;
      if (err) alert(err);
    }
  };

  const handleDelete = async (team: Team): Promise<void> => {
    // 解散后果如实呈现（评审 I-4，2026-12-01 设计 §6.3）：从该团队建立的会话
    // 失去团队附加能力（sessions.team_id 置 NULL、回落基础作用域）；该队作用域
    // 的运行时被停 → 进行中的回合被中止，名下任务转 paused（可恢复）
    if (
      !confirm(
        `确定删除团队「${team.name}」？从该团队建立的会话将失去团队附加能力，进行中的回合会被中止（任务转为暂停，可恢复）。`,
      )
    ) {
      return;
    }
    await deleteTeam(team.id);
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-4 py-3 flex items-center gap-2 border-b border-subtle shrink-0">
        <span className="inline-flex items-center gap-1.5 text-lg font-semibold">
          <Users size={16} strokeWidth={1.75} aria-hidden />
          团队
        </span>
        <div className="ml-auto flex gap-2">
          <Button type="button" onClick={() => setCreateOpen(true)}>
            + 新建团队
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-auto p-4 space-y-3">
        {teams.map((team) => {
          // 能力摘要行（§8）：两类都为 0 不渲染；任一类为 0 省略那一段。
          // T5：不可用引用（技能被卸载 / MCP 被注销 / 插件在本 workspace 停用后
          // 残留）不计入徽标——它们不生效或暂不生效，只在 TeamCapabilityPicker
          // 的「不可用」组里可见可移除；全部失效时整行不渲染（避免「+2 技能」
          // 里有一条根本不生效）。
          const teamCaps = caps[team.id];
          const capParts: string[] = [];
          if (teamCaps) {
            const resolvedSkills = teamCaps.skills.length - (teamCaps.unresolvedSkills?.length ?? 0);
            const resolvedMcps = teamCaps.mcps.length - (teamCaps.unresolvedMcps?.length ?? 0);
            if (resolvedSkills > 0) capParts.push(`+${resolvedSkills} 技能`);
            if (resolvedMcps > 0) capParts.push(`+${resolvedMcps} MCP`);
          }
          const leader = team.members.find((m) => m.instanceId === team.leaderInstanceId);
          const leaderUnavailable = leader !== undefined && memberStatus(leader) === 'unavailable';
          return (
            <div
              key={team.id}
              className="rounded-lg border border-subtle bg-surface-1 p-3"
              data-team-id={team.id}
            >
              <div className="flex items-center gap-2">
                <span className="text-lg">{team.iconEmoji}</span>
                <span className="font-medium truncate">{team.name}</span>
                <div className="ml-auto flex items-center gap-1.5 shrink-0">
                  {workspace && (
                    <button
                      type="button"
                      disabled={leaderUnavailable}
                      title={
                        leaderUnavailable
                          ? '团队队长所属插件在本工作空间已停用，无法发起会话'
                          : undefined
                      }
                      onClick={() => void handleStartSession(team)}
                      className={cn(
                        'inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium transition-colors',
                        leaderUnavailable
                          ? 'cursor-not-allowed bg-surface-2 text-disabled opacity-60'
                          : 'bg-surface-active text-accent-600 hover:opacity-90 dark:text-accent-300',
                      )}
                    >
                      <MessageSquare size={11} strokeWidth={1.75} className="shrink-0" aria-hidden />
                      发起会话
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setEditingTeam(team)}
                    className="text-xs text-secondary hover:text-primary"
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(team)}
                    className="text-xs text-secondary hover:text-status-error"
                  >
                    删除
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 mt-2">
                {team.members.map((m) => {
                  const isLeader = m.instanceId === team.leaderInstanceId;
                  // 不可用（所属插件在本工作空间停用）的成员与队长：chip 整块换成 warning 档、名字后接标签——
                  // 一个成员只有一个 chip（2026-12-07 画法甲，负责人定）。队长保留皇冠，皇冠随字色。
                  // min-w-0 / max-w-full + 名字 truncate：长名字在 chip 里截断（title 给全名），不撑破成员行
                  const unavailable = memberStatus(m) === 'unavailable';
                  return (
                    <span
                      key={m.instanceId}
                      title={isLeader ? '团队 leader' : undefined}
                      className={cn(
                        'inline-flex min-w-0 max-w-full items-center gap-1 text-xs px-2 py-0.5 rounded border',
                        unavailable
                          ? 'border-status-warning/30'
                          : isLeader
                            ? 'border-accent-500/40 bg-surface-active text-accent-600 dark:text-accent-300'
                            : 'border-subtle bg-surface-2 text-secondary',
                        unavailable && BADGE_TONE_CLASSES.warning,
                      )}
                    >
                      {isLeader && (
                        <Crown
                          size={11}
                          strokeWidth={1.75}
                          aria-hidden
                          className={unavailable ? 'shrink-0' : 'shrink-0 text-accent-500'}
                        />
                      )}
                      <span className="truncate" title={memberLabel(m)}>
                        {memberLabel(m)}
                      </span>
                      {unavailable && (
                        <span className="shrink-0 whitespace-nowrap">{`· ${UNAVAILABLE_LABEL}`}</span>
                      )}
                    </span>
                  );
                })}
                {team.members.length === 0 && (
                  <span className="text-xs text-disabled">（无成员）</span>
                )}
              </div>
              {/* 能力摘要（成员行下方）：「+N 技能 · +M MCP」，辅助信息 */}
              {capParts.length > 0 && (
                <div className="mt-2 text-xs text-tertiary">{capParts.join(' · ')}</div>
              )}
            </div>
          );
        })}

        {teams.length === 0 && (
          <EmptyState
            icon={Users}
            title="暂无团队"
            description="点击右上角「+ 新建团队」组建协作团队"
          />
        )}
      </div>

      {createOpen && <TeamDialog onClose={() => setCreateOpen(false)} />}
      {editingTeam && <TeamDialog editing={editingTeam} onClose={() => setEditingTeam(null)} />}
    </div>
  );
}
