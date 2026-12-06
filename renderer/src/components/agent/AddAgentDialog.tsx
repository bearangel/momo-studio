// renderer/src/components/agent/AddAgentDialog.tsx
//
// 添加已有 Agent 弹窗（Bug 3）：把全局 agent 定义（builtin + custom）加入当前
// 工作空间。后端链路（agent:addMember，同 ws 同 def UNIQUE 防重复）已存在，
// 本弹窗只做「全量列表 − 已加入」的选择 UI。
//
// - 行结构：iconEmoji + 名称 + source 徽标（系统预置/自定义）+ 描述 + 「加入」
// - 加入成功：store.addMember 追加 members → 列表响应式重算，该行消失
// - UNIQUE 竞态兜底：addMember 报错 → 行内 error + loadMembers 重同步
// - 插件总闸（2026-12-05 设计 R6）：本弹窗是选择类界面——所属插件在本工作空间停用的
//   智能体定义整行不列（既不是禁用行，也不带标记）；空态按可用定义判。
//
// 2026-10-22 Task 13（spec §6.3）：def 行 → AgentPickerCard——描述从单行 truncate
// 统一为两行合同（空「暂无说明」占位）+ def 级能力徽标（def 行无 instanceId，能力
// 恒为 def 级降级 defToEffectiveCaps，capabilityMode="default"，不触 IPC）+
// 展开手风琴（单开）。source 徽标与「加入」按钮移入 trailing 插槽。
import { useEffect, useMemo, useState } from 'react';
import { Bot } from 'lucide-react';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { EmptyState } from '../ui/EmptyState';
import { defToEffectiveCaps } from '../../lib/capability-helpers';
import { availableMembers } from '../../lib/member-status';
import type { AgentDefinition } from '../../ipc/types';
import { AgentPickerCard } from './AgentPickerCard';

interface Props {
  onClose: () => void;
}

export function AddAgentDialog({ onClose }: Props) {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const { definitions, members, loadDefinitions, loadMembers, addMember } = useAgentStore();
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Task 13：展开手风琴（每弹窗单开）
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    if (workspace) {
      // 定义清单是全量的（builtin + custom + 插件自带）；工作空间只决定每条定义的
      // unavailableReason 标注——不带它，停用插件的智能体会被当成可添加
      void loadDefinitions(workspace.id);
      void loadMembers(workspace.id);
    }
  }, [workspace, loadDefinitions, loadMembers]);

  // 已加入当前 ws 的定义集合 → 列表只显示「可添加」项
  const memberDefIds = useMemo(
    () => new Set(members.map((m) => m.agentDefinitionId)),
    [members],
  );
  // 可添加 = 可用（所属插件未在本工作空间停用）且未加入
  const availableDefs = availableMembers(definitions);
  const addableDefs = availableDefs.filter((d) => !memberDefIds.has(d.id));

  const toggleRowExpand = (key: string): void =>
    setExpandedId((cur) => (cur === key ? null : key));

  const handleAdd = async (def: AgentDefinition): Promise<void> => {
    if (!workspace) return;
    setJoiningId(def.id);
    setError(null);
    try {
      await addMember(workspace.id, def.id);
    } catch (err) {
      // UNIQUE 竞态（他处刚加入）→ 重同步成员列表 + 行内提示
      setError((err as Error).message);
      await loadMembers(workspace.id);
    } finally {
      setJoiningId(null);
    }
  };

  return (
    <Dialog open onClose={onClose} title="添加智能体到工作空间" width={448}>
      <div className="flex flex-col gap-2">
        {error && (
          <div className="text-status-error text-sm" role="alert">
            {error}
          </div>
        )}

        {/* 空态按可用定义判（两句都是既有文案）：可用定义为 0 → 目录里没有能用的；
            否则 → 能用的都已在工作空间里（没加入的定义属于已停用的插件） */}
        {addableDefs.length === 0 ? (
          availableDefs.length === 0 ? (
            <EmptyState
              icon={Bot}
              title="暂无可用智能体定义"
              description="可到「资源库」启用系统预置智能体，或新建智能体定义"
            />
          ) : (
            <EmptyState
              icon={Bot}
              title="所有智能体均已加入本工作空间"
              description="可到「资源库」新建智能体定义"
            />
          )
        ) : (
          <div className="flex flex-col gap-1.5 max-h-96 overflow-y-auto">
            {addableDefs.map((d) => (
              <AgentPickerCard
                key={d.id}
                name={d.name}
                iconEmoji={d.iconEmoji}
                description={d.description}
                capabilities={defToEffectiveCaps(d)}
                capabilityMode="default"
                expanded={expandedId === d.id}
                onToggleExpand={() => toggleRowExpand(d.id)}
                trailing={
                  <>
                    <span className="text-xs text-tertiary shrink-0">
                      {d.source === 'builtin' ? '系统预置' : d.source === 'plugin' ? '插件' : '自定义'}
                    </span>
                    <Button
                      size="sm"
                      onClick={() => void handleAdd(d)}
                      disabled={joiningId !== null}
                    >
                      {joiningId === d.id ? '加入中…' : '加入'}
                    </Button>
                  </>
                }
              />
            ))}
          </div>
        )}

        <div className="flex justify-end">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
