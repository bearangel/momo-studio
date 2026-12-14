// 供应商注册表 UI（P2 Task 6 两列重构，照 settings.html「模型服务」原型）：
// 左列 218px 供应商列表（名称 + 模型数徽标 + 默认 Star 标记 + Plus 创建入口）；
// 右列配置卡（名称/平台下拉/BaseURL/APIKey 留空不改/检查连接/保存）+ ProviderModelList 模型管理。
// defaultModel 字段已从 UI 移除（类型保留 deprecated，agent 定义快捷填充仍读旧列）。
// v2.1 P1：token 化 + emoji 清零 + 测试结果结构化状态（cn 驱动状态色）。
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Star, Plus, CircleAlert } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { cn } from '../../lib/cn';
import { useProviderStore } from '../../stores/provider.store';
import { MAX_CONCURRENCY_ERROR_TEXT, MAX_CONCURRENCY_PLACEHOLDER, isMaxConcurrencyError, toMaxConcurrencyInput } from '../../lib/provider-concurrency';
import { STREAM_IDLE_TIMEOUT_ERROR_TEXT, STREAM_IDLE_TIMEOUT_PLACEHOLDER, isStreamIdleTimeoutError, toStreamIdleTimeoutInput } from '../../lib/provider-timeout';
import { isChatKind } from '../../lib/model-kind';
import { Badge } from '../ui/Badge';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { ProviderDialog } from './ProviderDialog';
import { ProviderModelList } from './ProviderModelList';
import { Input } from '../ui/Input';
import type { ModelProvider, ProviderPlatform } from '../../ipc/types';

export function ProviderSettings() {
  const { providers, loading, loadProviders, deleteProvider, setDefault } = useProviderStore();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [modelCounts, setModelCounts] = useState<Record<string, number>>({});
  // 模型行增删后自增：配置卡的「检查连接」用它重读 chat 候选（无 chat 模型时禁用按钮）
  const [modelsRevision, setModelsRevision] = useState(0);

  const refreshCounts = useCallback(async (): Promise<void> => {
    const list = useProviderStore.getState().providers;
    const entries = await Promise.all(
      list.map(async (p) => [p.id, (await ipc.provider.listModels(p.id)).length] as const),
    );
    setModelCounts(Object.fromEntries(entries));
  }, []);

  useEffect(() => {
    void (async () => {
      await loadProviders();
      await refreshCounts();
    })();
  }, [loadProviders, refreshCounts]);

  // 加载完成后自动选中默认（或首个）供应商，右列直接可编辑
  useEffect(() => {
    if (selectedId || providers.length === 0) return;
    const first = providers.find((p) => p.isDefault) ?? providers[0];
    if (first) setSelectedId(first.id);
  }, [providers, selectedId]);

  const selected = providers.find((p) => p.id === selectedId) ?? null;

  const handleCreated = async (created: ModelProvider): Promise<void> => {
    await loadProviders();
    await refreshCounts();
    setSelectedId(created.id);
  };

  const handleDeleted = async (target: ModelProvider): Promise<void> => {
    try {
      await deleteProvider(target.id);
    } catch (err) {
      // D3 阻断（供应商被智能体引用）等删除失败必须可见——与保存失败同通道
      alert(`删除失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    setSelectedId(null);
    await refreshCounts();
  };

  const handleSetDefault = async (target: ModelProvider): Promise<void> => {
    await setDefault(target.id);
    await loadProviders();
  };

  return (
    <div className="flex gap-4 items-stretch">
      <aside style={{ width: '218px' }} className="shrink-0 flex flex-col rounded-lg border border-subtle bg-surface-1 overflow-hidden self-start">
        <div className="flex items-center justify-between px-3 py-2 border-b border-subtle">
          <span className="text-xs text-secondary">{loading ? '加载中…' : `供应商（${providers.length}）`}</span>
          <button type="button" onClick={() => setDialogOpen(true)} aria-label="添加供应商" title="添加供应商"
            className="flex items-center justify-center text-xs px-1.5 rounded border border-subtle text-secondary hover:bg-surface-3">
            <Plus size={12} strokeWidth={1.75} aria-hidden />
          </button>
        </div>
        <div className="flex-1 overflow-auto p-1.5 flex flex-col gap-1">
          {!loading && providers.length === 0 && (
            <p className="text-xs text-tertiary px-1.5 py-1">暂无供应商。点击右上角「添加供应商」创建（如 GLM / DeepSeek / OpenAI）。</p>
          )}
          {providers.map((p) => (
            <button key={p.id} type="button" onClick={() => setSelectedId(p.id)}
              className={cn('text-left text-sm px-2 py-1.5 rounded flex items-center gap-1.5 min-w-0',
                selectedId === p.id ? 'bg-surface-active text-accent-600 dark:text-accent-300' : 'text-secondary hover:bg-surface-3')}>
              {p.isDefault && (
                <span title="默认供应商" className="shrink-0 text-accent-500">
                  <Star size={12} strokeWidth={1.75} aria-hidden fill="currentColor" />
                </span>
              )}
              <span className="truncate flex-1">{p.name}</span>
              {/* D7：从未通过「检查连接」验证的供应商挂 warning 徽标（风险可见，不禁保存） */}
              {!p.lastVerifiedAt && (
                <Badge tone="warning" className="shrink-0" aria-label="未验证">
                  <CircleAlert size={12} strokeWidth={1.75} aria-hidden />
                  未验证
                </Badge>
              )}
              <span className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-surface-2 text-secondary" title="模型数">
                {modelCounts[p.id] ?? 0}
              </span>
            </button>
          ))}
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col gap-4">
        {selected ? (
          <>
            <ProviderConfigCard
              key={selected.id}
              provider={selected}
              modelsRevision={modelsRevision}
              onSaved={() => void loadProviders()}
              onDeleted={() => void handleDeleted(selected)}
              onSetDefault={() => void handleSetDefault(selected)}
            />
            <ProviderModelList
              providerId={selected.id}
              onChanged={() => {
                void refreshCounts();
                setModelsRevision((v) => v + 1);
              }}
            />
          </>
        ) : (
          <div className="border border-dashed border-subtle rounded-lg p-8 text-sm text-tertiary flex items-center justify-center">
            从左侧选择一个供应商查看配置，或点击「添加供应商」创建。
          </div>
        )}
      </div>

      <ProviderDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onSaved={(created) => void handleCreated(created)}
      />
    </div>
  );
}

/** 供应商配置卡内「失焦即存」数字文本框的状态与提交逻辑（并发上限与流空闲超时共用） */
function useBlurNumericField(options: {
  stored: number | null;
  parse: (raw: string) => number | null;
  isValidationError: (err: unknown) => boolean;
  validationErrorText: string;
  onCommit: (next: number | null) => Promise<void>;
}) {
  const { stored, parse, isValidationError, validationErrorText, onCommit } = options;
  const formatStored = (val: number | null): string => (val == null ? '' : String(val));
  const [raw, setRaw] = useState(() => formatStored(stored));
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const editSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    // React 18 StrictMode 会双重执行 effect/cleanup，挂载体显式置回 true
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleChange = (value: string): void => {
    editSeq.current += 1;
    setRaw(value);
    setError(null);
  };

  const handleSave = async (): Promise<void> => {
    if (saving.current) return;
    const next = parse(raw);
    if (next === stored) {
      // 同值短路：先把多余空白等未规整输入还原为规范显示，再跳过 IPC
      setRaw(formatStored(stored));
      return;
    }
    saving.current = true;
    const seq = editSeq.current;
    try {
      await onCommit(next);
      if (mountedRef.current && editSeq.current === seq) {
        setRaw(formatStored(next));
        setError(null);
      }
    } catch (err) {
      if (mountedRef.current && editSeq.current === seq) {
        // 没存上：输入框回到库里的值
        setRaw(formatStored(stored));
        if (isValidationError(err)) setError(validationErrorText);
        else alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      saving.current = false;
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    // 输入法组字中按 Enter 用于上屏，不触发失焦提交
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      e.currentTarget.blur();
    }
  };

  return { raw, error, handleChange, handleSave, handleKeyDown };
}

/** 右列配置卡：编辑选中供应商的名称/平台/BaseURL/APIKey（留空不改） */
function ProviderConfigCard({ provider, modelsRevision, onSaved, onDeleted, onSetDefault }: {
  provider: ModelProvider;
  /** 模型行变更修订号：变化即重读 chat 候选（检查连接只看会话模型，见 handleTest） */
  modelsRevision: number;
  onSaved: () => void;
  onDeleted: () => void;
  onSetDefault: () => void;
}) {
  const { updateProvider } = useProviderStore();
  const [name, setName] = useState(provider.name);
  const [platform, setPlatform] = useState<ProviderPlatform>(provider.platform);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string; warning?: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // 检查连接的候选模型：testConnection 打 POST /chat/completions（纯 chat 用途点），
  // 候选必须是首个启用的 chat 模型——embedding / rerank 打过去必然 400，
  // 供应商会永远停在「未验证」且错误文案不指向模型选错（终审 #1）。
  const [chatModel, setChatModel] = useState<
    { status: 'loading' } | { status: 'ready'; modelId: string | null }
  >({ status: 'loading' });
  // 并发上限与流空闲超时：独立于表单，失焦即存（只送各自字段，不影响未保存表单草稿）
  const maxConcurrencyField = useBlurNumericField({
    stored: provider.maxConcurrency ?? null,
    parse: toMaxConcurrencyInput,
    isValidationError: isMaxConcurrencyError,
    validationErrorText: MAX_CONCURRENCY_ERROR_TEXT,
    onCommit: (next) => updateProvider({ id: provider.id, maxConcurrency: next }),
  });
  const streamIdleTimeoutField = useBlurNumericField({
    stored: provider.streamIdleTimeoutSec ?? null,
    parse: toStreamIdleTimeoutInput,
    isValidationError: isStreamIdleTimeoutError,
    validationErrorText: STREAM_IDLE_TIMEOUT_ERROR_TEXT,
    onCommit: (next) => updateProvider({ id: provider.id, streamIdleTimeoutSec: next }),
  });

  // 读模型列表定「检查连接」候选：首个 enabled ∧ kind=chat（kind 缺省按 chat 处理）
  useEffect(() => {
    let alive = true;
    setChatModel({ status: 'loading' });
    void ipc.provider
      .listModels(provider.id)
      .then((list) => {
        if (!alive) return;
        const first = list.find((m) => m.enabled && isChatKind(m.kind));
        setChatModel({ status: 'ready', modelId: first?.modelId ?? null });
      })
      .catch(() => {
        // 读列表失败不阻断检查连接：候选留空 → 按钮禁用 + 说明（不猜默认模型）
        if (alive) setChatModel({ status: 'ready', modelId: null });
      });
    return () => {
      alive = false;
    };
  }, [provider.id, modelsRevision]);

  const handleTest = async (): Promise<void> => {
    if (chatModel.status !== 'ready' || !chatModel.modelId) return;
    setTesting(true);
    setTestResult(null);
    try {
      // apiKey 留空 = 不修改：测试连接回退到 keychain 已存密钥
      const key = apiKey || (await ipc.provider.getApiKey(provider.id)) || '';
      const r = await ipc.provider.testConnection({
        baseUrl,
        apiKey: key,
        model: chatModel.modelId,
        providerId: provider.id,
      });
      setTestResult(r.ok ? { ok: true, text: '连接成功', warning: r.warning } : { ok: false, text: r.error ?? '连接失败', warning: r.warning });
      if (r.ok) {
        // D6：验证成功回写 last_verified_at 后刷新列表——「未验证」徽标即时消除
        // （loadProviders 未解构进本卡作用域——store 直取，语义同构）
        await useProviderStore.getState().loadProviders();
      }
    } catch (e) {
      setTestResult({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setSaving(true);
    try {
      await updateProvider({
        id: provider.id, name, baseUrl, platform,
        ...(apiKey ? { apiKey } : {}),
      });
      onSaved();
    } catch (err) {
      alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (): void => {
    setConfirmingDelete(true);
  };

  return (
    <div className="rounded-lg border border-subtle bg-surface-1 p-4 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm text-primary">供应商配置</h3>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onSetDefault} disabled={provider.isDefault}
            className="inline-flex items-center gap-1 text-xs text-secondary hover:text-primary disabled:opacity-40">
            <Star size={12} strokeWidth={1.75} aria-hidden /> 设为默认
          </button>
          <button type="button" onClick={handleDelete}
            className="text-xs text-status-error hover:text-status-error">删除</button>
        </div>
      </div>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        <label className="text-xs text-secondary">名称
          <input value={name} onChange={(e) => setName(e.target.value)} required
            className="mt-1 w-full rounded border border-subtle bg-surface-2 px-2 py-1 text-sm text-primary" />
        </label>
        <label className="text-xs text-secondary">平台
          <select value={platform} onChange={(e) => setPlatform(e.target.value as ProviderPlatform)}
            className="mt-1 w-full rounded border border-subtle bg-surface-2 px-2 py-1 text-sm text-primary">
            <option value="openai">OpenAI 兼容</option>
            <option value="anthropic">Anthropic</option>
          </select>
        </label>
        <label className="text-xs text-secondary">Base URL
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required placeholder="https://open.bigmodel.cn/api/coding/paas/v4"
            className="mt-1 w-full rounded border border-subtle bg-surface-2 px-2 py-1 text-sm text-primary" />
        </label>
        <label className="text-xs text-secondary">API Key（留空不修改）
          <input type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="••••••••"
            className="mt-1 w-full rounded border border-subtle bg-surface-2 px-2 py-1 text-sm text-primary" />
        </label>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => void handleTest()}
            disabled={testing || chatModel.status !== 'ready' || !chatModel.modelId}
            title={
              chatModel.status === 'ready' && !chatModel.modelId
                ? '该供应商暂无启用的对话模型——检查连接需要会话模型'
                : undefined
            }
            className="text-xs px-2 py-1 rounded border border-subtle text-secondary hover:bg-surface-3 disabled:opacity-50"
          >
            {testing ? '检查中…' : '检查连接'}
          </button>
          {chatModel.status === 'ready' && !chatModel.modelId && (
            <span className="text-xs text-tertiary">
              该供应商暂无启用的对话模型——请先在下方模型列表添加或启用会话模型
            </span>
          )}
          {testResult && (
            <span className="flex flex-col">
              <span className={cn('text-xs', testResult.ok ? 'text-status-success' : 'text-status-error')}>
                {testResult.text}
              </span>
              {testResult.warning && (
                <span className="text-xs text-status-warning">{testResult.warning}</span>
              )}
            </span>
          )}
          <span className="flex-1" />
          <button type="submit" disabled={saving}
            className="text-xs px-3 py-1 rounded bg-accent-500 text-inverse disabled:opacity-50">
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>

      {confirmingDelete && (
        <ConfirmDialog
          title="删除供应商"
          message={`确定删除供应商「${provider.name}」？\n若有智能体正在使用该供应商，删除将被阻止并提示。`}
          confirmLabel="删除"
          onConfirm={() => onDeleted()}
          onClose={() => setConfirmingDelete(false)}
        />
      )}

      {/* 并发上限：独立于表单，失焦即存（不属于 form，点「保存」不会提交它） */}
      <div className="border-t border-subtle pt-3 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-[13px] text-primary">并发上限</div>
            <p className="text-xs text-tertiary">同时执行的派发子任务数上限，超出时自动排队。0 = 不限制，留空 = 3</p>
          </div>
          <Input
            aria-label="并发上限"
            type="text"
            inputMode="numeric"
            placeholder={MAX_CONCURRENCY_PLACEHOLDER}
            className="w-24"
            value={maxConcurrencyField.raw}
            onChange={(e) => maxConcurrencyField.handleChange(e.target.value)}
            onBlur={() => void maxConcurrencyField.handleSave()}
            onKeyDown={maxConcurrencyField.handleKeyDown}
          />
        </div>
        {maxConcurrencyField.error !== null && (
          <p className="text-xs text-status-error" role="alert">{maxConcurrencyField.error}</p>
        )}
      </div>

      {/* 流空闲超时（秒）：独立于表单，失焦即存（不属于 form，点「保存」不会提交它） */}
      <div className="border-t border-subtle pt-3 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-[13px] text-primary">流空闲超时（秒）</div>
            <p className="text-xs text-tertiary">模型响应允许的最长静默等待时长（含响应头与流中断）。0 = 对话回合不限制，留空 = 600</p>
          </div>
          <Input
            aria-label="流空闲超时（秒）"
            type="text"
            inputMode="numeric"
            placeholder={STREAM_IDLE_TIMEOUT_PLACEHOLDER}
            className="w-28"
            value={streamIdleTimeoutField.raw}
            onChange={(e) => streamIdleTimeoutField.handleChange(e.target.value)}
            onBlur={() => void streamIdleTimeoutField.handleSave()}
            onKeyDown={streamIdleTimeoutField.handleKeyDown}
          />
        </div>
        {streamIdleTimeoutField.error !== null && (
          <p className="text-xs text-status-error" role="alert">{streamIdleTimeoutField.error}</p>
        )}
      </div>
    </div>
  );
}
