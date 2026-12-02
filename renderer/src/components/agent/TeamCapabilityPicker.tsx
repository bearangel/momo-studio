// renderer/src/components/agent/TeamCapabilityPicker.tsx
//
// 团队附加能力选择器（2026-12-01 团队作用域设计 §8）：「MCP / 技能」两个页签。
// 与 CapabilityTabs（成员/定义级能力，本地暂存 + 保存时提交）不同，本组件
// **写穿**：勾选即经 store 增删（team_capabilities 表），不做本地暂存、
// 不走「保存」按钮；受控 value 由调用方从 store.listTeamCapabilities 读回。
// 候选池照 CapabilityTabs.tsx 的做法拉 ipc.resource.list，只列
// installed && !pluginDisabled 项（slug 即 ref）。页签头样式沿用其写法。
// 已失效引用（技能被卸载 / MCP 被注销后残留的存量行，T5）不在候选池里——
// value.unresolved* 单列「已失效」组：可见、可移除；页签计数只数可解析已选。
// 失败（如 ref 已下线被人话拒绝）→ 行内错误文案，并调 onChanged() 重读
// 清单让勾选态回到真实值；请求进行中全部 checkbox / 移除按钮禁用（防连点乱序）。
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { IconButton } from '../ui/IconButton';
import type { ResourceItem, TeamCapabilities, TeamCapabilityType } from '../../ipc/types';

type Tab = Extract<TeamCapabilityType, 'mcp' | 'skill'>;

const TAB_LABELS: Record<Tab, string> = {
  mcp: 'MCP',
  skill: '技能',
};

const EMPTY_STATE: Record<Tab, string> = {
  mcp: '尚未注册任何 MCP',
  skill: '尚未安装任何技能',
};

export interface TeamCapabilityPickerProps {
  teamId: string;
  /** 当前能力清单（调用方从 store.listTeamCapabilities 读回后传入） */
  value: TeamCapabilities;
  /** 清单变化后的回调（增删成功后触发，调用方据此重读） */
  onChanged: () => Promise<void>;
}

export function TeamCapabilityPicker({ teamId, value, onChanged }: TeamCapabilityPickerProps) {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const { addTeamCapability, removeTeamCapability } = useAgentStore();
  const [tab, setTab] = useState<Tab>('mcp');
  const [mcps, setMcps] = useState<ResourceItem[]>([]);
  const [skills, setSkills] = useState<ResourceItem[]>([]);
  /** 请求进行中（写穿的单飞闸：全部 checkbox 禁用，防连点造成乱序） */
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 候选池：已注册 MCP + 已安装技能（仅展示用，不影响勾选态；plugin 源停用项不列）
  useEffect(() => {
    const wsId = workspace?.id;
    void ipc.resource
      .list({ type: 'mcp', workspaceId: wsId })
      .then((items) => setMcps(items.filter((i) => i.installed && !i.pluginDisabled)));
    void ipc.resource
      .list({ type: 'skill', workspaceId: wsId })
      .then((items) => setSkills(items.filter((i) => i.installed && !i.pluginDisabled)));
  }, [workspace?.id]);

  /** 勾选 = 加；取消 = 删（写穿）。失败 → 行内错误 + onChanged 重读回落勾选态 */
  async function toggle(type: TeamCapabilityType, slug: string, checked: boolean): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (checked) await addTeamCapability(teamId, type, slug);
      else await removeTeamCapability(teamId, type, slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // busy 闸门覆盖 onChanged 重读窗口（评审 I-3 顺手项）：重读完成前保持
      // 禁用——重读落定前连点会读到旧清单，勾选态乱序
      try {
        await onChanged();
      } finally {
        setBusy(false);
      }
    }
  }

  const items = tab === 'mcp' ? mcps : skills;
  const selected = tab === 'mcp' ? value.mcps : value.skills;
  // 已失效引用（技能被卸载 / MCP 被注销后残留）：DB 真相仍在 selected 里，
  // 但候选池列不出来 → 单独分组展示；页签计数的「已选」把它们排除（T5）
  const unresolved = tab === 'mcp'
    ? (value.unresolvedMcps ?? [])
    : (value.unresolvedSkills ?? []);

  /** 移除已失效引用（写穿）：失败 → 同一处行内错误 + onChanged 重读回落 */
  async function removeUnresolved(type: TeamCapabilityType, slug: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await removeTeamCapability(teamId, type, slug);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // 与 toggle 同款闸门：重读完成前保持禁用（防读到旧清单乱序）
      try {
        await onChanged();
      } finally {
        setBusy(false);
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {/* 顶部说明（设计 §8：能力只对从本团队发起的会话生效；生效时机如实提示） */}
      <div className="text-xs text-tertiary">
        团队附加能力只在从本团队发起的会话里生效；成员自身的配置不变。改动在该团队的空闲回合后生效。
      </div>

      {/* Tab 头（样式沿用 CapabilityTabs.tsx）；计数 = 可解析已选 / 候选（已失效排除在外，单独计组） */}
      <div className="flex gap-1 border-b border-subtle">
        {(['mcp', 'skill'] as const).map((t) => {
          const tabUnresolved = t === 'mcp'
            ? (value.unresolvedMcps ?? [])
            : (value.unresolvedSkills ?? []);
          const tabResolved = (t === 'mcp' ? value.mcps : value.skills)
            .filter((ref) => !tabUnresolved.includes(ref));
          const total = (t === 'mcp' ? mcps : skills).length;
          return (
            <button
              key={t}
              type="button"
              className={cn(
                'text-xs px-2.5 py-1 -mb-px border-b-2 transition-colors',
                tab === t
                  ? 'border-accent-500 text-accent-600 dark:text-accent-300'
                  : 'border-transparent text-secondary hover:text-primary',
              )}
              onClick={() => setTab(t)}
            >
              {TAB_LABELS[t]}
              <span
                className="ml-1 text-tertiary"
                title={`已选 ${tabResolved.length} / 候选 ${total}${tabUnresolved.length > 0 ? `；另有 ${tabUnresolved.length} 个已失效` : ''}`}
              >
                {tabResolved.length}/{total}
              </span>
            </button>
          );
        })}
      </div>

      {/* 候选列表（名称 + slug；slug 即 ref，勾选态按 value 判定） */}
      <div className="flex flex-col gap-1">
        {items.length === 0 ? (
          <div className="text-xs text-tertiary">
            {unresolved.length > 0
              ? `${EMPTY_STATE[tab]}；另有 ${unresolved.length} 个已失效引用`
              : EMPTY_STATE[tab]}
          </div>
        ) : (
          items.map((item) => {
            const checked = selected.includes(item.slug);
            return (
              <label key={item.slug} className="flex items-center gap-1 text-xs text-secondary">
                <input
                  type="checkbox"
                  aria-label={item.slug}
                  checked={checked}
                  disabled={busy}
                  onChange={(e) => void toggle(tab, item.slug, e.target.checked)}
                />
                {item.name}
                <span className="text-tertiary">({item.slug})</span>
              </label>
            );
          })
        )}

        {/* 已失效组：候选池列不出来的残留引用——可见 + 可移除（T5） */}
        {unresolved.length > 0 && (
          <div className="flex flex-col gap-1">
            <div className="text-xs text-status-warning">已失效（{unresolved.length}）</div>
            {unresolved.map((slug) => (
              <div key={slug} className="flex items-center gap-1.5 text-xs text-secondary">
                <span>{slug}</span>
                <span className="text-status-warning">已失效</span>
                <IconButton
                  aria-label={`移除已失效引用：${slug}`}
                  size="sm"
                  disabled={busy}
                  className="ml-auto text-tertiary hover:text-status-error"
                  onClick={() => void removeUnresolved(tab, slug)}
                >
                  <X size={16} strokeWidth={1.75} aria-hidden />
                </IconButton>
              </div>
            ))}
          </div>
        )}

        {/* 行内错误（写穿失败时展示；onChanged 已重读清单，勾选态回落真实值） */}
        {error && <div className="text-xs text-status-error">{error}</div>}
      </div>
    </div>
  );
}
