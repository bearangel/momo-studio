// renderer/src/components/agent/AgentConfigDialog.tsx
//
// 统一智能体配置弹窗（agent 配置界面统一规格 §3.4）：AgentFormDialog 双栏壳（840px）。
// 三个模式共用一个联合入参：
//   - edit（本任务）：custom 定义的全量编辑——名称 / 图标 / 描述 / 标识符只读 /
//     模型 / 思维模式 / 提示词 + 能力面板（可勾选、带快速填充）；保存写 updateDefinition
//     全量字段（含 description）后 loadDefinitions 刷新并关闭。
//   - configure（本任务）：非 custom 定义（builtin / plugin / marketplace 已装）的模型配置——
//     身份 / 说明 / 提示词只读、能力面板只读，只有模型与思维模式可改；保存只写
//     { id, modelProviderId, modelName, thinkingJson }，成功后直接 onClose。
//     不再弹「需重启」：2026-12-02 池内配置代际起改配置不停机（裁定 R21）。
//   - create（Task 8）：类型先占位，运行期不接线。
//
// 能力面板：复用 Task 4/5 的 CapabilityPanel（面板自带页签 / 搜索 / 快速填充 / 只读态 /
// 插件分组）；插件勾选态 = 定义未禁名单（deniedMatch 反推），切换经 computeDeniedTools
// 换算定义级 deniedTools（语义原样自旧 DefinitionEditor）。
import { useId, useState } from 'react';
import { Smile } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { Button } from '../ui/Button';
import { EmojiPicker } from '../ui/EmojiPicker';
import { Input } from '../ui/Input';
import { AgentFormDialog, ReadOnlyField } from './AgentFormDialog';
import { CapabilityPanel } from './CapabilityPanel';
import { ProviderModelPicker } from './ProviderModelPicker';
import { ThinkingOverrideControl } from './ThinkingOverrideControl';
import { usePluginTools } from '../../lib/usePluginTools';
import {
  computeDeniedTools,
  defToCapabilities,
  deniedMatch,
  type Capabilities,
} from '../../lib/capability-helpers';
import type {
  AgentDefinition,
  BuiltinPresetPreview,
  ReasoningCapability,
  ThinkingConfig,
} from '../../ipc/types';

export type AgentConfigDialogProps =
  | {
      mode: 'create';
      source: 'agentView' | 'library';
      seed?: BuiltinPresetPreview;
      onClose: () => void;
      onSuccess?: () => void;
    }
  | { mode: 'edit'; def: AgentDefinition; onClose: () => void }
  | { mode: 'configure'; def: AgentDefinition; onClose: () => void };

export function AgentConfigDialog(props: AgentConfigDialogProps): JSX.Element {
  if (props.mode === 'create') {
    // create 分支由 Task 8 落地（联合类型先占位，当前无调用方）——误接线时立即暴露，
    // 而不是静默渲染一个半成品表单。
    throw new Error('AgentConfigDialog 的 create 模式尚未实现（Task 8）');
  }
  return <DefinitionConfigDialog mode={props.mode} def={props.def} onClose={props.onClose} />;
}

interface DefinitionConfigDialogProps {
  mode: 'edit' | 'configure';
  def: AgentDefinition;
  onClose: () => void;
}

/** edit / configure 的共用实现（状态在挂载时从 def 定格；弹窗随打开目标重挂载） */
function DefinitionConfigDialog({ mode, def, onClose }: DefinitionConfigDialogProps): JSX.Element {
  const isConfigure = mode === 'configure';
  const activeWorkspaceId = useWorkspaceStore((s) => s.activeWorkspaceId);
  const loadDefinitions = useAgentStore((s) => s.loadDefinitions);
  const { data: pluginTools } = usePluginTools(activeWorkspaceId);

  const [name, setName] = useState(def.name);
  const [description, setDescription] = useState(def.description);
  const [prompt, setPrompt] = useState(def.systemPrompt);
  const [iconEmoji, setIconEmoji] = useState(def.iconEmoji);
  const [providerId, setProviderId] = useState(def.modelProviderId ?? '');
  const [modelName, setModelName] = useState(def.modelName);
  const [modelCapability, setModelCapability] = useState<ReasoningCapability | null>(null);
  const [thinkingJson, setThinkingJson] = useState<ThinkingConfig | null>(def.thinkingJson ?? null);
  const [deniedTools, setDeniedTools] = useState<string[]>(def.deniedTools ?? []);
  const [capabilities, setCapabilities] = useState<Capabilities>(() => defToCapabilities(def));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const promptId = useId();

  const pluginToolList = pluginTools ?? [];
  // 定义级插件勾选态 = 插件候选 − 已禁名单（黑名单优先，spec §6）
  const pluginChecked = pluginToolList
    .map((t) => t.fullName)
    .filter((n) => !deniedMatch(n, deniedTools));
  const handlePluginToggle = (changed: string, on: boolean): void => {
    // 定义级语义保留（spec §6 黑名单优先）：changed 为组模式或精确名，
    // 组模式需按插件展开——从串反解 pluginId
    const pid = changed.slice('plugin:'.length).split('/')[0] ?? '';
    setDeniedTools((prev) =>
      computeDeniedTools(
        prev,
        pid,
        pluginToolList.filter((t) => t.pluginId === pid).map((t) => t.fullName),
        changed,
        on,
      ),
    );
  };

  async function handleSave(): Promise<void> {
    if (isConfigure) {
      if (!providerId || !modelName.trim()) {
        setError('模型供应商和模型名不能为空');
        return;
      }
      setSaving(true);
      setError(null);
      try {
        // 配置模式只写模型三字段（身份 / 能力归定义与插件生命周期）——不传 default* / deniedTools
        await ipc.agent.updateDefinition({
          id: def.id,
          modelProviderId: providerId,
          modelName: modelName.trim(),
          thinkingJson,
        });
        onClose();
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setSaving(false);
      }
      return;
    }

    if (!name.trim() || !prompt.trim()) {
      setError('名称和系统提示词不能为空');
      return;
    }
    if (!providerId || !modelName.trim()) {
      setError('模型供应商和模型名不能为空');
      return;
    }
    // 空工具集守卫（终审 Finding 1）：空数组非 nullish，会穿透后端 SAFE_MINIMUM 兜底，
    // 运行时空 allowedTools 反而放行全部工具。create / edit 统一文案（裁定 R-P4）。
    if (capabilities.tools.length === 0) {
      setError('至少勾选一个工具，或点「标准」快速填充');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const input: Parameters<typeof ipc.agent.updateDefinition>[0] = {
        id: def.id,
        name: name.trim(),
        description: description.trim(),
        systemPrompt: prompt.trim(),
        iconEmoji,
        modelProviderId: providerId,
        modelName: modelName.trim(),
        thinkingJson,
        deniedTools,
        defaultTools: capabilities.tools.map((ref) => ({ kind: 'builtin' as const, ref })),
        defaultMcps: capabilities.mcps.map((ref) => ({ kind: 'mcp' as const, ref })),
        defaultSkills: capabilities.skills.map((ref) => ({ kind: 'skill' as const, ref })),
      };
      await ipc.agent.updateDefinition(input);
      await loadDefinitions(activeWorkspaceId ?? undefined);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const title = isConfigure ? `配置智能体：${def.iconEmoji} ${def.name}` : '编辑智能体定义';

  const modelFields = (
    <>
      <ProviderModelPicker
        providerId={providerId}
        modelId={modelName}
        onProviderChange={setProviderId}
        onModelChange={(id) => {
          setModelName(id);
          // 换模型即重置覆盖，防旧模型档位残留（含换供应商联动清空）
          setThinkingJson(null);
        }}
        onModelInfo={(m) => setModelCapability(m?.reasoning ?? null)}
      />
      <ThinkingOverrideControl
        capability={modelCapability}
        value={thinkingJson}
        onChange={setThinkingJson}
      />
    </>
  );

  return (
    <AgentFormDialog
      title={title}
      onClose={onClose}
      left={
        isConfigure ? (
          <>
            <div className="flex items-start gap-2">
              {/* 图标 emoji 为用户数据（iconEmoji 字段值照渲染，豁免禁 emoji 规则）；
                  配置模式不改图标——与编辑模式的 EmojiPicker 同一 40px 方框，但不是按钮 */}
              <span
                aria-hidden
                title="图标"
                className="inline-flex h-10 w-10 shrink-0 cursor-default items-center justify-center rounded-md border border-subtle bg-surface-2 text-[17px] leading-none text-tertiary"
              >
                {def.iconEmoji || <Smile size={16} strokeWidth={1.75} />}
              </span>
              <div className="min-w-0 flex-1">
                <ReadOnlyField label="名称" value={def.name} testId="ro-name" />
              </div>
            </div>
            <ReadOnlyField label="标识符" value={def.slug} testId="ro-slug" />
            <ReadOnlyField label="描述" value={def.description} testId="ro-desc" />
            {modelFields}
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <label htmlFor={promptId} className="text-sm leading-[21px] text-secondary">
                系统提示词
              </label>
              <textarea
                id={promptId}
                readOnly
                value={def.systemPrompt}
                rows={8}
                className="min-h-[150px] flex-1 resize-y rounded-md border border-subtle bg-surface-2 px-3 py-2 text-[13px] leading-[19.5px] text-secondary"
              />
            </div>
          </>
        ) : (
          <>
            <div className="flex items-end gap-2">
              <EmojiPicker variant="square" label="图标" value={iconEmoji} onChange={setIconEmoji} />
              <div className="min-w-0 flex-1">
                <Input label="名称" value={name} onChange={(e) => setName(e.target.value)} placeholder="如：代码审查员" />
              </div>
            </div>
            <Input label="标识符 (slug)" value={def.slug} readOnly />
            <Input
              label="描述"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="一句话说明这个智能体做什么"
            />
            {modelFields}
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <label htmlFor={promptId} className="text-sm leading-[21px] text-secondary">
                系统提示词
              </label>
              <textarea
                id={promptId}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="你是一名资深审查员..."
                rows={8}
                className="min-h-[150px] flex-1 resize-y rounded-md border border-subtle bg-surface-2 px-3 py-2 text-[13px] leading-[19.5px] text-primary focus:border-focus focus:outline-none"
              />
            </div>
          </>
        )
      }
      right={
        <CapabilityPanel
          mode={isConfigure ? 'readonly' : 'edit'}
          // 快速填充只在编辑（相对定义的绝对集合）；配置模式只读，不传
          quickFill={!isConfigure}
          value={capabilities}
          onChange={setCapabilities}
          workspaceId={activeWorkspaceId ?? undefined}
          pluginTools={pluginToolList}
          pluginChecked={pluginChecked}
          onPluginToggle={handlePluginToggle}
        />
      }
      footer={
        <>
          {error && <span className="mr-auto self-center text-sm text-status-error">{error}</span>}
          <Button variant="ghost" type="button" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="button" onClick={() => void handleSave()} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </Button>
        </>
      }
    />
  );
}
