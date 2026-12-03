// renderer/src/components/agent/EnablePresetDialog.tsx
//
// 预设 agent 启用弹窗（spec 2026-09-22 资源库预设 agent 启用与 LLM 配置）。
//
// 只剩启用模式：启用即配——enablePreset IPC 一步完成 def 入库 + 模型写入
// +（可选）加入当前工作空间 + 设为默认会话 agent；两个 checkbox 仅此弹窗渲染。
// 原「编辑模式（配置已启用 def）」已迁到统一弹窗 AgentConfigDialog 的 configure 模式
// （agent 配置界面统一计划 Task 7）：身份 / 能力只读、只有模型可改，不再走本组件。
//
// 预填链：从全局默认模型 defaultChatModel（供应商仍存在时），其次按
// builtinSuggestions 的 suggestedPlatform 预选首个匹配平台的供应商。
import { useEffect, useState, type FormEvent } from 'react';
import { ipc } from '../../ipc/client';
import { useAgentStore } from '../../stores/agent.store';
import { useWorkspaceStore } from '../../stores/workspace.store';
import { useProviderStore } from '../../stores/provider.store';
import { useResourceStore } from '../../stores/resource.store';
import { Button } from '../ui/Button';
import { Checkbox } from '../ui/Checkbox';
import { Dialog } from '../ui/Dialog';
import { ProviderModelPicker } from './ProviderModelPicker';
import { ThinkingOverrideControl } from './ThinkingOverrideControl';
import type { ReasoningCapability, ThinkingConfig } from '../../ipc/types';

interface Props {
  /** 预设 slug（enable 模式必填） */
  slug: string;
  /** 展示名（标题） */
  name: string;
  onClose: () => void;
}

export function EnablePresetDialog({ slug, name, onClose }: Props) {
  const workspace = useWorkspaceStore((s) => s.getActive());
  const providers = useProviderStore((s) => s.providers);
  const loadProviders = useProviderStore((s) => s.loadProviders);
  const builtinSuggestions = useAgentStore((s) => s.builtinSuggestions);
  const loadBuiltinSuggestions = useAgentStore((s) => s.loadBuiltinSuggestions);

  const [providerId, setProviderId] = useState('');
  const [modelName, setModelName] = useState('');
  const [modelCapability, setModelCapability] = useState<ReasoningCapability | null>(null);
  const [thinkingJson, setThinkingJson] = useState<ThinkingConfig | null>(null);
  const [join, setJoin] = useState(true);
  const [setAsDefault, setSetAsDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void loadProviders();
    void loadBuiltinSuggestions();
  }, [loadProviders, loadBuiltinSuggestions]);

  // 预填①：全局默认模型（供应商仍存在）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const g = await ipc.settings.getGlobal();
        if (cancelled) return;
        const ref = g.defaultChatModel;
        if (ref && ref.providerId && ref.modelId) {
          setProviderId(ref.providerId);
          setModelName(ref.modelId);
        }
      } catch {
        // 预填失败静默——用户手选
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 预填②：defaultChatModel 未命中时，按 suggestedPlatform 预选首个匹配供应商
  useEffect(() => {
    if (providerId) return;
    const suggestion = builtinSuggestions[`builtin-${slug}`];
    if (!suggestion?.suggestedPlatform) return;
    const hit = providers.find((p) => p.platform === suggestion.suggestedPlatform);
    if (hit) setProviderId(hit.id);
  }, [providerId, providers, builtinSuggestions, slug]);

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (!providerId || !modelName.trim()) {
      setError('请选择模型供应商与模型');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await ipc.agent.enablePreset({
        slug,
        modelProviderId: providerId,
        modelName: modelName.trim(),
        thinkingJson,
        ...(join && workspace ? { joinWorkspaceId: workspace.id, setAsDefault } : {}),
      });
      // D4：勾「设为默认」会写 workspaces.default_agent_instance_id——立即重载
      // workspace store，快速会话入口即刻生效，不再重复弹默认 agent 选择器
      await useWorkspaceStore.getState().load();
      // D13：启用成功反馈（带「去会话」CTA；🐾 是文案内容的一部分）
      useResourceStore.setState({
        installNotice: {
          text: `🐾 ${name} 已启用并加入当前工作空间，可开始快速会话。`,
          actionView: 'im',
        },
      });
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={`启用预设智能体：${name}`} width={448}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <div className="text-xs text-tertiary">
          启用将把预设写入全局定义并配置模型；勾选加入后立即可在会话中使用。
        </div>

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

        <div className="border-t border-subtle pt-3 flex flex-col gap-2">
          <Checkbox
            label="加入当前工作空间"
            checked={!!workspace && join}
            disabled={!workspace}
            onChange={(e) => setJoin(e.target.checked)}
          />
          {!workspace && (
            <div className="text-xs text-tertiary ml-6">无激活工作空间——仅启用全局定义</div>
          )}
          {join && workspace && (
            <Checkbox
              label="设为默认会话智能体"
              checked={setAsDefault}
              onChange={(e) => setSetAsDefault(e.target.checked)}
            />
          )}
        </div>

        {error && <div className="text-status-error text-sm">{error}</div>}
        <div className="flex gap-2 justify-end">
          <Button variant="ghost" type="button" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? '保存中…' : '启用'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
